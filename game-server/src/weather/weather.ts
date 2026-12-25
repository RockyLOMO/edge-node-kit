/**
 * 服务端真实天气代理：上游是家庭中枢的 `GET /api/weather`，做法和 xiaofan-home-android 的 WeatherRepository 对齐。
 *
 * - 客户端带 `?city=` → 按城市名原样查（中枢内置 10 城精确匹配，其余由中枢解析），缓存按城市分开；
 * - 不带城市（50 号 §3：默认什么都不传就是按访问者的公网 IP 定位）：
 *   - `WEATHER_FORWARD_CLIENT_IP=on` 且从可信的反代链（`TRUST_PROXY`）拿到了访问者的公网 IP → 请求不带城市，
 *     把这个地址放在 `X-Forwarded-For` 里交给中枢（中枢只认它的入口 Nginx 转来的地址）；缓存按地址的
 *     HMAC 指纹分开（密钥只在内存里，重启就换），绝不共用一个「默认」缓存；
 *   - 否则拿不到可信地址（内网、没配反代、没开转发）→ 老实标成 fallback，显示 `WEATHER_DEFAULT_CITY`
 *     （没配就交给中枢的默认城市），不冒充「你所在的城市」；
 * - 不碰经纬度、不落盘任何位置信息：日志、存档、响应里都没有 IP；
 * - 20 分钟缓存 + 同键并发请求合并 + 单账号限流，缓存有条数上限，保护没有缓存的上游；
 * - 上游异常如实返回 503 `WEATHER_UNAVAILABLE`，绝不伪造晴天；`WEATHER_UPSTREAM=off` 时直接 503（测试环境用它隔离外网）；
 * - `WEATHER_UPSTREAM=fixture`（只给端到端测试用，生产不开）：不连上游，返回一份固定的天气，用例用
 *   `POST /weather/fixture` 切换现象和强度；这个接口只在夹具模式里存在；
 * - 另给游戏环境一份归一化实况（`normalizedCurrent`：现象、强度、温度、有效性），规则在 shared/weather/weather.ts。
 */
import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WeatherDto, WeatherForecastDayDto, WeatherLocationMode } from '../../../shared/protocol.ts';
import type { NormalizedWeatherDto, WeatherIntensity, WeatherPhenomenon } from '../../../shared/weather/weather.ts';
import { hourlyValidAtMs, normalizeWeatherText, shanghaiHourOf } from '../../../shared/weather/weather.ts';
import type { Auth } from '../auth/auth.ts';
import { AppError } from '../errors.ts';
import { readHubConfig } from '../phone/hub.ts';

export const WEATHER_UPSTREAM_PATH = '/api/weather';
export const WEATHER_CACHE_TTL_MS = 20 * 60 * 1000;
export const WEATHER_STALE_MAX_MS = 60 * 60 * 1000;
export const WEATHER_UPSTREAM_TIMEOUT_MS = 12_000;
export const WEATHER_CITY_MAX_CHARS = 24;
/** 缓存最多留这么多条（手选的城市 + 自动定位的地址指纹 + 兜底），满了从最久没用的那条开始扔 */
export const WEATHER_CACHE_MAX_ENTRIES = 512;
/** 城市名：汉字、字母、数字、空格和间隔号；再长再花哨的输入不往上游送 */
const CITY_RE = /^[一-鿿A-Za-z0-9·\s]{1,24}$/;

interface UpstreamHour {
  hourLabel?: string;
  temperature?: number;
  precipProbability?: number | null;
  weatherText?: string;
  precip?: boolean;
}

interface UpstreamWeatherData {
  city?: string;
  date?: string;
  weatherCode?: number;
  weatherText?: string;
  currentTemperature?: number | null;
  currentWeatherText?: string | null;
  temperatureMin?: number;
  temperatureMax?: number;
  precipitationProbability?: number | null;
  precipitationSummary?: string | null;
  /** 当前降水量（上游实况字段；时间窗口没有核实过，只透传） */
  currentPrecipitation?: number | null;
  pm25?: number | null;
  pm25Level?: string | null;
  source?: string;
  /** 今天从当前小时到 23 点的逐小时预报 */
  hourly?: UpstreamHour[];
}

interface UpstreamWeatherResponse {
  code?: number;
  msg?: string | null;
  data?: UpstreamWeatherData;
}

export type WeatherFetcher = (
  url: string,
  timeoutMs: number,
  headers?: Readonly<Record<string, string>>,
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface WeatherServiceOptions {
  readonly nowMs?: () => number;
  readonly fetcher?: WeatherFetcher;
  /** 上游基地址；不传 = 家庭中枢的地址（和聊天用的是同一个） */
  readonly baseUrl?: string;
  /** 拿不到可信的访问 IP 时（fallback）显示哪个城市；不传 / 空 = 交给中枢的默认城市。50 号起它不再抢在自动定位前面 */
  readonly defaultCity?: string | null;
  /** true = 把可信的访问者公网 IP 转给中枢做定位；不传 = 读 `WEATHER_FORWARD_CLIENT_IP`，`on` / `true` 视为 true */
  readonly forwardClientIp?: boolean;
  /** 给访问 IP 算缓存指纹的密钥（只给测试传；默认每次启动随机一个，只放在内存里） */
  readonly ipFingerprintSecret?: string;
  readonly cacheMaxEntries?: number;
  readonly cacheTtlMs?: number;
  readonly maxRequestsPerMinute?: number;
  /** false = 不连上游，直接 503（测试环境隔离外网）；不传 = 读 `WEATHER_UPSTREAM`，`off` 视为 false */
  readonly upstreamEnabled?: boolean;
  /** true = 夹具模式：不连上游，返回一份固定的天气（端到端测试用）；不传 = 读 `WEATHER_UPSTREAM`，`fixture` 视为 true */
  readonly fixture?: boolean;
}

/** 夹具条件：端到端用例通过 POST /weather/fixture 设定 */
export interface WeatherFixture {
  readonly phenomenon: WeatherPhenomenon;
  readonly intensity: WeatherIntensity;
  readonly temperatureC: number | null;
  readonly city: string;
}

const FIXTURE_DEFAULT: WeatherFixture = { phenomenon: 'clear', intensity: 0, temperatureC: 20, city: '测试城市' };

/** 夹具天气的中文字（和归一化规则反过来，保证 normalizeWeatherText(text) 得回同一个现象和强度） */
export function fixtureWeatherText(phenomenon: WeatherPhenomenon, intensity: number): string {
  if (phenomenon === 'rain') return ['', '小雨', '中雨', '大雨'][intensity] ?? '雨';
  if (phenomenon === 'snow') return ['', '小雪', '中雪', '大雪'][intensity] ?? '雪';
  if (phenomenon === 'fog') return ['', '雾', '浓雾', '强浓雾'][intensity] ?? '雾';
  return ({ clear: '晴', cloudy: '阴', sleet: '雨夹雪', unknown: '未知' } as Record<string, string>)[phenomenon] ?? '未知';
}

/** 中文天气文字 → 简洁自然英语（供星光手机双语展示） */
export function weatherTextToEn(zh: string | null | undefined): string {
  const s = (zh ?? '').trim();
  if (!s) return 'Unknown';
  if (s.includes('雷')) return 'Thunderstorm';
  if (s.includes('暴雨')) return 'Heavy Rain';
  if (s.includes('大雨')) return 'Heavy Rain';
  if (s.includes('中雨')) return 'Moderate Rain';
  if (s.includes('小雨') || s.includes('阵雨')) return 'Light Rain';
  if (s.includes('雨夹雪')) return 'Sleet';
  if (s.includes('雨')) return 'Rainy';
  if (s.includes('雪')) return 'Snowy';
  if (s.includes('雾') || s.includes('霾')) return 'Foggy';
  if (s.includes('多云')) return 'Partly Cloudy';
  if (s.includes('阴')) return 'Cloudy';
  if (s.includes('晴')) return 'Sunny';
  if (s.includes('风')) return 'Windy';
  return 'Fair';
}

const finiteOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const finiteOr = (v: unknown, fallback: number): number => finiteOrNull(v) ?? fallback;

async function defaultFetchWeather(
  url: string,
  timeoutMs: number,
  headers?: Readonly<Record<string, string>>,
): Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> {
  const res = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return {
    ok: res.ok,
    status: res.status,
    json: () => res.json(),
  };
}

interface CacheEntry {
  readonly dto: WeatherDto;
  readonly expiresAtMs: number;
  readonly staleUntilMs: number;
}

const unavailable = (message: string): AppError => new AppError('WEATHER_UNAVAILABLE', 503, message);

/** IPv4 私网 / 本机 / 保留网段：这些地址不能拿去定位 */
const V4_NOT_PUBLIC: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const v4ToInt = (ip: string): number =>
  ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;

function inV4Net(value: number, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((value & mask) >>> 0) === ((v4ToInt(base) & mask) >>> 0);
}

/**
 * 访问地址是不是可以拿去定位的公网地址；是就返回规范写法，不是返回 null。
 * 内网、本机、链路本地、运营商级 NAT、组播，以及 IPv6 里映射出来的这些 IPv4 都不算。
 */
export function publicIpOf(raw: string | null | undefined): string | null {
  const ip = (raw ?? '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
  if (!ip) return null;
  const kind = isIP(ip);
  if (kind === 4) {
    if (ip.split('.').some((part) => part.length > 1 && part.startsWith('0'))) return null;
    const value = v4ToInt(ip);
    return V4_NOT_PUBLIC.some(([base, bits]) => inV4Net(value, base, bits)) || value === 0xffffffff ? null : ip;
  }
  if (kind !== 6) return null;
  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return null;
  const first = Number.parseInt(lower.split(':')[0] || '0', 16);
  // fc00::/7（唯一本地）、fe80::/10（链路本地）、ff00::/8（组播）、2001:db8::/32（文档用）
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return null;
  if (lower.startsWith('2001:db8:')) return null;
  return lower;
}

export class WeatherService {
  private readonly nowMs: () => number;
  private readonly fetcher: WeatherFetcher;
  private readonly baseUrl: string;
  private readonly defaultCity: string | null;
  private readonly forwardClientIp: boolean;
  private readonly fingerprintSecret: string;
  private readonly cacheMaxEntries: number;
  private readonly cacheTtlMs: number;
  private readonly maxReqPerMin: number;
  private readonly upstreamEnabled: boolean;
  private readonly fixtureMode: boolean;
  private fixture: WeatherFixture = FIXTURE_DEFAULT;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<WeatherDto>>();
  private readonly rateWindow = new Map<string, number[]>();

  constructor(opts: WeatherServiceOptions = {}) {
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.fetcher = opts.fetcher ?? defaultFetchWeather;
    this.baseUrl = (opts.baseUrl ?? readHubConfig().baseUrl).replace(/\/+$/, '');
    this.defaultCity = opts.defaultCity !== undefined ? opts.defaultCity : (process.env.WEATHER_DEFAULT_CITY ?? '').trim() || null;
    this.forwardClientIp = opts.forwardClientIp ?? /^(on|true|1)$/i.test((process.env.WEATHER_FORWARD_CLIENT_IP ?? '').trim());
    this.fingerprintSecret = opts.ipFingerprintSecret ?? randomBytes(32).toString('hex');
    this.cacheMaxEntries = opts.cacheMaxEntries ?? WEATHER_CACHE_MAX_ENTRIES;
    this.cacheTtlMs = opts.cacheTtlMs ?? WEATHER_CACHE_TTL_MS;
    this.maxReqPerMin = opts.maxRequestsPerMinute ?? 12;
    this.upstreamEnabled = opts.upstreamEnabled ?? process.env.WEATHER_UPSTREAM !== 'off';
    this.fixtureMode = opts.fixture ?? process.env.WEATHER_UPSTREAM === 'fixture';
  }

  get fixtureEnabled(): boolean {
    return this.fixtureMode;
  }

  /** 服务端的现在（夹具接口回显给客户端校准时钟用） */
  get now(): number {
    return this.nowMs();
  }

  get currentFixture(): Readonly<WeatherFixture> {
    return this.fixture;
  }

  /** 夹具模式：换一份固定的天气（默认晴 20℃）。不是夹具模式时什么都不做 */
  setFixture(fixture: WeatherFixture): void {
    if (this.fixtureMode) this.fixture = fixture;
  }

  /** 夹具模式下的天气：和真实上游走同一份归一化与字段，只是来源写 fixture */
  private fixtureDto(): WeatherDto {
    const f = this.fixture;
    const text = fixtureWeatherText(f.phenomenon, f.intensity);
    const now = this.nowMs();
    const date = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
    const temp = f.temperatureC;
    return {
      normalizedCurrent: { phenomenon: f.phenomenon, intensity: f.intensity, temperatureC: temp, precipMm: null, validAt: now, confidence: 'observed', provider: 'fixture' },
      city: f.city,
      updatedAt: new Date(now).toISOString(),
      source: 'fixture',
      stale: false,
      locationMode: 'manual',
      current: {
        temperature: temp,
        weatherText: text,
        weatherEn: weatherTextToEn(text),
        temperatureMin: temp === null ? 0 : temp - 3,
        temperatureMax: temp === null ? 0 : temp + 3,
        precipitationProbability: f.phenomenon === 'rain' || f.phenomenon === 'snow' || f.phenomenon === 'sleet' ? 80 : 0,
        precipitationSummary: null,
        pm25: null,
        pm25Level: null,
      },
      forecast: [
        { date, dayOffset: 0, weatherCode: 0, weatherText: text, weatherEn: weatherTextToEn(text), temperatureMin: temp === null ? 0 : temp - 3, temperatureMax: temp === null ? 0 : temp + 3, precipitationProbability: null },
      ],
      hourly: [],
    };
  }

  private checkRateLimit(userId: string): void {
    const now = this.nowMs();
    const cutoff = now - 60_000;
    const prev = (this.rateWindow.get(userId) ?? []).filter((t) => t > cutoff);
    if (prev.length >= this.maxReqPerMin) {
      throw new AppError('RATE_LIMITED', 429, '天气查询太频繁啦，过一会儿再刷新吧');
    }
    prev.push(now);
    this.rateWindow.set(userId, prev);
  }

  /** 玩家给的城市名；空 = 没选（用默认城市）；格式不对直接 400，不往上游送 */
  private normalizeCity(city: string | undefined): string | null {
    const name = (city ?? '').trim();
    if (!name) return null;
    if (name.length > WEATHER_CITY_MAX_CHARS || !CITY_RE.test(name)) {
      throw new AppError('VALIDATION_FAILED', 400, '城市名只能是 24 个以内的汉字、字母或数字');
    }
    return name;
  }

  /** 访问 IP 在缓存里的名字：HMAC 指纹，不出现地址本身；密钥只在内存里，重启就换 */
  private fingerprint(ip: string): string {
    return createHmac('sha256', this.fingerprintSecret).update(ip).digest('base64url').slice(0, 22);
  }

  /** 缓存有条数上限：满了先扔过期 / 最久没用的（命中时重新放到最后，所以最前面那条最久没用） */
  private cacheSet(key: string, entry: CacheEntry): void {
    this.cache.delete(key);
    if (this.cache.size >= this.cacheMaxEntries) {
      const now = this.nowMs();
      for (const [k, v] of this.cache) {
        if (v.staleUntilMs <= now) this.cache.delete(k);
      }
      while (this.cache.size >= this.cacheMaxEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
    }
    this.cache.set(key, entry);
  }

  private async querySingleDay(city: string | null, dayOffset: number, forwardIp: string | null): Promise<UpstreamWeatherData> {
    const url = new URL(`${this.baseUrl}${WEATHER_UPSTREAM_PATH}`);
    if (city) url.searchParams.set('city', city);
    url.searchParams.set('dayOffset', String(dayOffset));

    let res: { ok: boolean; status: number; json: () => Promise<unknown> };
    try {
      res = await this.fetcher(url.toString(), WEATHER_UPSTREAM_TIMEOUT_MS, forwardIp ? { 'x-forwarded-for': forwardIp } : undefined);
    } catch {
      throw unavailable('暂时连不上天气服务，请稍后重试');
    }
    if (!res.ok) {
      throw unavailable('天气服务暂时不可用，请稍后重试');
    }
    let body: UpstreamWeatherResponse;
    try {
      body = (await res.json()) as UpstreamWeatherResponse;
    } catch {
      throw unavailable('天气数据解析失败，请稍后重试');
    }
    if (!body || body.code !== 1 || !body.data || typeof body.data !== 'object') {
      throw unavailable(body?.msg || '天气服务暂时返回异常，请稍后重试');
    }
    return body.data;
  }

  private async fetchForecastFor(city: string | null, forwardIp: string | null): Promise<WeatherDto> {
    // 当天必查，未来 3 天（dayOffset 1..3）并行查询；任一天失败不影响当天，但当天失败直接报错绝不伪造
    const today = await this.querySingleDay(city, 0, forwardIp);
    const futureResults = await Promise.allSettled([1, 2, 3].map((offset) => this.querySingleDay(city, offset, forwardIp)));

    const forecast: WeatherForecastDayDto[] = [];
    const pushDay = (d: UpstreamWeatherData, offset: number) => {
      const zh = String(d.weatherText ?? d.currentWeatherText ?? '未知');
      forecast.push({
        date: String(d.date ?? ''),
        dayOffset: offset,
        weatherCode: Number.isFinite(d.weatherCode) ? Math.trunc(d.weatherCode!) : 0,
        weatherText: zh,
        weatherEn: weatherTextToEn(zh),
        temperatureMin: finiteOr(d.temperatureMin, 0),
        temperatureMax: finiteOr(d.temperatureMax, 0),
        precipitationProbability: finiteOrNull(d.precipitationProbability) === null ? null : Math.round(d.precipitationProbability!),
      });
    };
    pushDay(today, 0);
    futureResults.forEach((r, idx) => {
      if (r.status === 'fulfilled') pushDay(r.value, idx + 1);
    });

    const currentZh = String(today.currentWeatherText ?? today.weatherText ?? '未知');
    const provider = String(today.source || 'cloud-weather');
    const now = this.nowMs();
    const currentTemperature = finiteOrNull(today.currentTemperature);
    const currentPrecipitation = finiteOrNull(today.currentPrecipitation);
    // 50 号 §3.3：实况只认中枢的「当前天气」文字（当天预报是「小雨」、当前是「雾」时显示雾）。
    // 没有实况文字就取当前这一小时（Asia/Shanghai）的预报并标明是预报；都没有就是 unknown，不默认当晴
    let normalizedCurrent: NormalizedWeatherDto = { phenomenon: 'unknown', intensity: 0, temperatureC: currentTemperature, precipMm: currentPrecipitation, validAt: now, confidence: 'unknown', provider };
    if (String(today.currentWeatherText ?? '').trim()) {
      normalizedCurrent = { ...normalizeWeatherText(today.currentWeatherText), temperatureC: currentTemperature, precipMm: currentPrecipitation, validAt: now, confidence: 'observed', provider };
    } else {
      const hourNow = shanghaiHourOf(now);
      const hour = (Array.isArray(today.hourly) ? today.hourly : []).find((h) => h && typeof h === 'object' && Number.parseInt(String(h.hourLabel ?? ''), 10) === hourNow);
      if (hour && String(hour.weatherText ?? '').trim()) {
        normalizedCurrent = {
          ...normalizeWeatherText(hour.weatherText),
          temperatureC: finiteOrNull(hour.temperature),
          precipMm: null,
          validAt: hourlyValidAtMs(today.date, hour.hourLabel) ?? now,
          confidence: 'hourlyForecast',
          provider,
        };
      }
    }
    return {
      normalizedCurrent,
      city: String(today.city || city || '默认城市'),
      updatedAt: new Date(this.nowMs()).toISOString(),
      source: String(today.source || 'cloud-weather'),
      stale: false,
      current: {
        temperature: finiteOrNull(today.currentTemperature),
        weatherText: currentZh,
        weatherEn: weatherTextToEn(currentZh),
        temperatureMin: finiteOr(today.temperatureMin, 0),
        temperatureMax: finiteOr(today.temperatureMax, 0),
        precipitationProbability: finiteOrNull(today.precipitationProbability) === null ? null : Math.round(today.precipitationProbability!),
        precipitationSummary: typeof today.precipitationSummary === 'string' && today.precipitationSummary ? today.precipitationSummary : null,
        pm25: finiteOrNull(today.pm25),
        pm25Level: typeof today.pm25Level === 'string' && today.pm25Level ? today.pm25Level : null,
      },
      forecast,
      hourly: (Array.isArray(today.hourly) ? today.hourly : [])
        .filter((h) => h && typeof h === 'object')
        .slice(0, 24)
        .map((h) => {
          const zh = String(h.weatherText ?? '未知');
          return {
            hourLabel: String(h.hourLabel ?? '').slice(0, 4),
            temperature: finiteOr(h.temperature, 0),
            precipProbability: finiteOrNull(h.precipProbability) === null ? null : Math.round(h.precipProbability!),
            weatherText: zh,
            weatherEn: weatherTextToEn(zh),
            precip: h.precip === true,
            normalized: normalizeWeatherText(h.weatherText),
            validAt: hourlyValidAtMs(today.date, h.hourLabel),
          };
        }),
    };
  }

  /**
   * 查天气：带了城市名就查这座城市；没带就按访问者的公网 IP（要服务端配了可信反代并开了转发，见文件头），
   * 都没有就显示兜底城市。`clientIp` 只能来自请求对象（`request.ip`，由 `TRUST_PROXY` 决定信不信转发头），
   * 绝不从请求体或查询参数里取。
   */
  async getWeather(userId: string, requestedCity?: string, clientIp?: string | null): Promise<WeatherDto> {
    if (this.fixtureMode) return this.fixtureDto();
    this.checkRateLimit(userId);
    if (!this.upstreamEnabled) throw unavailable('天气服务在当前环境已关闭');
    const picked = this.normalizeCity(requestedCity);
    const clientIpPublic = picked || !this.forwardClientIp ? null : publicIpOf(clientIp);
    const mode: WeatherLocationMode = picked ? 'manual' : clientIpPublic ? 'auto' : 'fallback';
    // 手选的城市按名字分开；自动定位按地址指纹分开；兜底大家共用一座城市，共用一份缓存
    const key = picked ? `city:${picked}` : clientIpPublic ? `auto:${this.fingerprint(clientIpPublic)}` : `fallback:${this.defaultCity ?? ''}`;
    const city = mode === 'manual' ? picked : mode === 'fallback' ? this.defaultCity : null;
    const forwardIp = mode === 'auto' ? clientIpPublic : null;
    const now = this.nowMs();

    const cached = this.cache.get(key);
    if (cached && cached.expiresAtMs > now) {
      this.cacheSet(key, cached);
      return cached.dto;
    }

    const existingFlight = this.inflight.get(key);
    if (existingFlight) {
      return existingFlight;
    }

    const flight = this.fetchForecastFor(city, forwardIp)
      .then((dto) => {
        const doneAt = this.nowMs();
        const located = { ...dto, locationMode: mode };
        this.cacheSet(key, {
          dto: located,
          expiresAtMs: doneAt + this.cacheTtlMs,
          staleUntilMs: doneAt + WEATHER_STALE_MAX_MS,
        });
        return located;
      })
      .catch((err) => {
        // 若存在仍在宽限期内的旧缓存，诚实标记 stale: true 返回；否则抛出 WEATHER_UNAVAILABLE，绝不伪造天气
        const staleEntry = this.cache.get(key);
        if (staleEntry && staleEntry.staleUntilMs > this.nowMs()) {
          return { ...staleEntry.dto, stale: true };
        }
        throw err;
      })
      .finally(() => {
        this.inflight.delete(key);
      });

    this.inflight.set(key, flight);
    return flight;
  }
}

export function weatherRoutes(app: FastifyInstance, auth: Auth, weather: WeatherService): void {
  app.get('/weather', async (request: FastifyRequest) => {
    const session = auth.require(request);
    const city = (request.query as { city?: string }).city;
    // request.ip 只有在配了 TRUST_PROXY 时才采信 X-Forwarded-For；否则就是对端的地址（内网 / 本机），不会当公网 IP
    return weather.getWeather(session.userId, city, request.ip);
  });
  // 夹具模式才有：端到端用例把天气换成指定的现象和强度（现象必须是 7 种之一；雨雪雾强度 1..3，其余为 0）
  if (weather.fixtureEnabled) {
    app.post('/weather/fixture', async (request: FastifyRequest) => {
      auth.require(request);
      const body = (request.body ?? {}) as { phenomenon?: unknown; intensity?: unknown; temperatureC?: unknown; city?: unknown };
      const phenomena: readonly string[] = ['clear', 'cloudy', 'rain', 'snow', 'sleet', 'fog', 'unknown'];
      const phenomenon = body.phenomenon;
      const intensity = body.intensity;
      if (typeof phenomenon !== 'string' || !phenomena.includes(phenomenon) || typeof intensity !== 'number' || !Number.isInteger(intensity) || intensity < 0 || intensity > 3) {
        throw new AppError('VALIDATION_FAILED', 400, '夹具天气不正确：现象是 7 种之一，强度是 0..3');
      }
      const wet = phenomenon === 'rain' || phenomenon === 'snow' || phenomenon === 'sleet' || phenomenon === 'fog';
      if (wet ? intensity < 1 : intensity !== 0) throw new AppError('VALIDATION_FAILED', 400, wet ? '雨、雪、雾的强度是 1..3' : '晴、阴、未知的强度是 0');
      const temperatureC = typeof body.temperatureC === 'number' && Number.isFinite(body.temperatureC) ? Math.round(body.temperatureC * 10) / 10 : null;
      const city = typeof body.city === 'string' && body.city.trim() ? body.city.trim().slice(0, WEATHER_CITY_MAX_CHARS) : weather.currentFixture.city;
      const fixture: WeatherFixture = { phenomenon: phenomenon as WeatherPhenomenon, intensity: intensity as WeatherIntensity, temperatureC, city };
      weather.setFixture(fixture);
      return { ok: true, serverTimeMs: weather.now, ...fixture };
    });
  }
}
