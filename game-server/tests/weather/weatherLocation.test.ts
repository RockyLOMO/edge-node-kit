/**
 * 50 号 §3（M1）：真实天气的可信自动定位、缓存隔离和归一化。
 *
 * - 归一化只认天气文字，长词优先；认不出是 unknown，不默认当晴；
 * - 访问地址只从请求对象来，只有公网地址才拿去定位；内网、本机、映射出来的内网 IPv4 都不算；
 * - 开了转发：请求不带城市、带 X-Forwarded-For，缓存按地址的 HMAC 指纹分开，两个地址绝不共用一份；
 * - 没开转发或拿不到公网地址：老实标 fallback，显示兜底城市，不冒充自动定位；
 * - 客户端自己伪造的 X-Forwarded-For 在没配 TRUST_PROXY 时不起作用。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CSRF_HEADER, CSRF_VALUE, type WeatherDto } from '../../../shared/protocol.ts';
import { hourlyValidAtMs, isPrecipitation, normalizeWeatherText, shanghaiHourOf } from '../../../shared/weather/weather.ts';
import { WeatherService, WEATHER_CACHE_MAX_ENTRIES, publicIpOf, type WeatherFetcher } from '../../src/weather/weather.ts';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDb } from '../../src/db.ts';

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

/** 起一个只带天气的接口 + 一个登录好的用户；trustProxy 决定服不信 X-Forwarded-For */
async function signedIn(trustProxy: string | false): Promise<{ app: FastifyInstance; headers: Record<string, string>; seen: Seen[] }> {
  const db = openDb(':memory:');
  const h = hub();
  const app = await buildApp({
    config: { ...loadConfig(), trustProxy },
    db,
    weatherOptions: { fetcher: h.fetcher, upstreamEnabled: true, forwardClientIp: true, defaultCity: '苏州', ipFingerprintSecret: 's' },
  });
  apps.push(app);
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    headers: { [CSRF_HEADER]: CSRF_VALUE },
    payload: { username: `w50_${apps.length}`, password: 'password123' },
  });
  expect(reg.statusCode).toBe(201);
  const cookie = reg.cookies[0];
  return { app, headers: { cookie: `${cookie.name}=${cookie.value}`, [CSRF_HEADER]: CSRF_VALUE }, seen: h.seen };
}

const ok = (over: Record<string, unknown> = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({
    code: 1,
    msg: null,
    data: {
      city: '上海',
      date: '2026-12-11',
      weatherCode: 301,
      weatherText: '小雨',
      currentTemperature: 10,
      currentWeatherText: '阴',
      temperatureMin: 8,
      temperatureMax: 13,
      precipitationProbability: 60,
      currentPrecipitation: 0,
      precipType: '雨',
      source: 'qweather',
      hourly: [
        { hourLabel: '8', temperature: 9, precipProbability: 20, weatherText: '小雨', precip: false },
        { hourLabel: '9', temperature: 10, precipProbability: 10, weatherText: '雾', precip: false },
      ],
      ...over,
    },
  }),
});

interface Seen {
  city: string | null;
  dayOffset: string;
  forward?: string;
}

/** 一次上游应答 */
type Reply = Awaited<ReturnType<WeatherFetcher>>;

/** 记下每一次上游请求：URL 里的城市 / 天数，和转发的地址 */
function hub(reply: () => Reply = ok): { fetcher: WeatherFetcher; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetcher: WeatherFetcher = async (url, _timeout, headers) => {
    const u = new URL(url);
    seen.push({ city: u.searchParams.get('city'), dayOffset: u.searchParams.get('dayOffset') ?? '', forward: headers?.['x-forwarded-for'] });
    return reply();
  };
  return { fetcher, seen };
}

const service = (fetcher: WeatherFetcher, over: Partial<ConstructorParameters<typeof WeatherService>[0]> = {}): WeatherService =>
  new WeatherService({
    nowMs: () => Date.parse('2026-12-11T02:00:00.000Z'),
    fetcher,
    baseUrl: 'http://hub.test',
    upstreamEnabled: true,
    ipFingerprintSecret: 'test-secret',
    defaultCity: null,
    ...over,
  });

describe('50 号 §3.3：天气文字归一化（shared/weather/weather.ts）', () => {
  it('九种天气 + 雨夹雪 + 雷阵雨都认；长词优先，大暴雨不是小雨、雨夹雪不是雨', () => {
    const cases: Array<[string, string, number]> = [
      ['晴', 'clear', 0],
      ['多云', 'cloudy', 0],
      ['阴', 'cloudy', 0],
      ['小雨', 'rain', 1],
      ['毛毛雨', 'rain', 1],
      ['阵雨', 'rain', 1],
      ['中雨', 'rain', 2],
      ['大雨', 'rain', 3],
      ['暴雨', 'rain', 3],
      ['大暴雨', 'rain', 3],
      ['小雪', 'snow', 1],
      ['中雪', 'snow', 2],
      ['大雪', 'snow', 3],
      ['暴雪', 'snow', 3],
      ['雨夹雪', 'sleet', 1],
      ['雾', 'fog', 1],
      ['浓雾', 'fog', 2],
      ['特强浓雾', 'fog', 3],
      ['雷阵雨', 'rain', 2],
      ['晴转多云', 'clear', 0], // 此刻是晴，接下来才转多云
      ['多云转晴', 'cloudy', 0],
      ['小雨转中雨', 'rain', 1],
      ['中雨转小雨', 'rain', 2],
      ['Light Rain', 'rain', 1],
      ['Sunny转Clear', 'clear', 0],
    ];
    for (const [text, phenomenon, intensity] of cases) {
      expect(normalizeWeatherText(text), text).toEqual({ phenomenon, intensity });
    }
  });

  it('认不出的文字和空文字是 unknown（不默认当晴）；会让人避雨的是雨、雪、雨夹雪', () => {
    for (const text of ['', '  ', null, undefined, '熱帯夜', '未知', '风']) {
      expect(normalizeWeatherText(text), String(text)).toEqual({ phenomenon: 'unknown', intensity: 0 });
    }
    expect(isPrecipitation(normalizeWeatherText('小雨'))).toBe(true);
    expect(isPrecipitation(normalizeWeatherText('大雪'))).toBe(true);
    expect(isPrecipitation(normalizeWeatherText('雨夹雪'))).toBe(true);
    for (const text of ['晴', '阴', '浓雾', '未知']) expect(isPrecipitation(normalizeWeatherText(text)), text).toBe(false);
  });

  it('小时预报的有效时刻：中枢的小时是 Asia/Shanghai 的小时数（不补零）', () => {
    expect(hourlyValidAtMs('2026-12-11', '8')).toBe(Date.UTC(2026, 11, 11, 0, 0, 0));
    expect(hourlyValidAtMs('2026-12-11', '23')).toBe(Date.UTC(2026, 11, 11, 15, 0, 0));
    expect(hourlyValidAtMs('2026-12-11', '08')).toBe(Date.UTC(2026, 11, 11, 0, 0, 0));
    expect(hourlyValidAtMs('2026-12-11', '24')).toBeNull();
    expect(hourlyValidAtMs('2026-12-11', '')).toBeNull();
    expect(hourlyValidAtMs('今天', '8')).toBeNull();
    expect(shanghaiHourOf(Date.UTC(2026, 11, 11, 16, 30))).toBe(0); // 北京时间次日 0 点半
    expect(shanghaiHourOf(Date.UTC(2026, 11, 11, 1, 10))).toBe(9);
  });
});

describe('50 号 §3：哪些地址能拿去定位', () => {
  it('公网 IPv4 / IPv6 可以；内网、本机、链路本地、运营商级 NAT、组播和它们映射出来的 IPv6 都不行', () => {
    expect(publicIpOf('180.108.234.255')).toBe('180.108.234.255');
    expect(publicIpOf('::ffff:180.108.234.255'), 'IPv4 映射的 IPv6 按里面的 IPv4 算').toBe('180.108.234.255');
    expect(publicIpOf('2409:8a00:1:2::3')).toBe('2409:8a00:1:2::3');
    for (const ip of [
      '127.0.0.1',
      '::1',
      '::',
      '10.1.2.3',
      '172.16.0.9',
      '172.31.255.1',
      '192.168.31.4',
      '169.254.10.1',
      '100.64.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '0.0.0.0',
      '::ffff:192.168.31.4',
      'fc00::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '',
      'not-an-ip',
      '180.108.234',
      null,
      undefined,
    ]) {
      expect(publicIpOf(ip), String(ip)).toBeNull();
    }
  });
});

describe('50 号 §3.1–3.2：可信自动定位、缓存隔离、兜底', () => {
  it('玩家选了城市：原样交给中枢，不带转发地址，缓存按城市分开', async () => {
    const { fetcher, seen } = hub();
    const svc = service(fetcher, { forwardClientIp: true, defaultCity: '苏州' });
    const dto = await svc.getWeather('u1', '乌鲁木齐', '8.8.4.8');
    expect(dto).toMatchObject({ city: '上海', locationMode: 'manual' });
    expect(seen).toHaveLength(4);
    expect(seen.every((q) => q.city === '乌鲁木齐' && q.forward === undefined)).toBe(true);
    expect([...new Set(seen.map((q) => q.dayOffset))].sort()).toEqual(['0', '1', '2', '3']);
  });

  it('开了转发并拿到公网地址：不带城市、把地址转给中枢；不同的地址各查各的，同一个地址 20 分钟内走缓存', async () => {
    const { fetcher, seen } = hub();
    const svc = service(fetcher, { forwardClientIp: true, defaultCity: '苏州' });
    const a = await svc.getWeather('u1', undefined, '8.8.4.8');
    expect(a).toMatchObject({ locationMode: 'auto' });
    expect(seen).toHaveLength(4);
    expect(seen.every((q) => q.city === null && q.forward === '8.8.4.8'), '兜底城市不抢在自动定位前面').toBe(true);
    // 同一个地址再问：命中缓存，上游不再被调用；IPv4 映射写法也算同一个地址
    const again = await svc.getWeather('u2', undefined, '::ffff:8.8.4.8');
    expect(again.locationMode).toBe('auto');
    expect(seen).toHaveLength(4);
    // 换一个地址：另起一轮，不会把上一个人的天气给他
    const b = await svc.getWeather('u3', undefined, '1.1.1.1');
    expect(b.locationMode).toBe('auto');
    expect(seen).toHaveLength(8);
    expect(seen.slice(4).every((q) => q.forward === '1.1.1.1')).toBe(true);
    // JSON 里没有出现地址本身
    expect(JSON.stringify([a, b])).not.toMatch(/8\.8\.4\.8|1\.1\.1\.1/);
  });

  it('没开转发（默认）：拿不到可信地址就老实标 fallback，不转地址；兜底城市只是显示用的', async () => {
    const { fetcher, seen } = hub();
    const svc = service(fetcher, { defaultCity: '苏州' });
    const dto = await svc.getWeather('u1', undefined, '8.8.4.8');
    expect(dto.locationMode).toBe('fallback');
    expect(seen.every((q) => q.city === '苏州' && q.forward === undefined)).toBe(true);
    // 没配兜底城市：什么都不带，交给中枢自己的默认城市
    const bare = hub();
    const none = await service(bare.fetcher).getWeather('u1', undefined, '8.8.4.8');
    expect(none.locationMode).toBe('fallback');
    expect(bare.seen.every((q) => q.city === null && q.forward === undefined)).toBe(true);
  });

  it('开了转发但地址不是公网（内网 / 本机 / 空）：同样 fallback，不把内网地址转出去', async () => {
    for (const ip of ['192.168.31.20', '127.0.0.1', null, undefined, '']) {
      const { fetcher, seen } = hub();
      const dto = await service(fetcher, { forwardClientIp: true, defaultCity: '苏州' }).getWeather('u1', undefined, ip);
      expect(dto.locationMode, String(ip)).toBe('fallback');
      expect(seen.every((q) => q.forward === undefined && q.city === '苏州'), String(ip)).toBe(true);
    }
  });

  it('上游失败：60 分钟内给同一来源的旧数据并标 stale；模式不变', async () => {
    let fail = false;
    let now = Date.parse('2026-12-11T02:00:00.000Z');
    const { fetcher, seen } = hub(() => (fail ? { ok: false, status: 500, json: async () => ({}) } : ok()));
    const svc = new WeatherService({ nowMs: () => now, fetcher, baseUrl: 'http://hub.test', upstreamEnabled: true, forwardClientIp: true, ipFingerprintSecret: 's' });
    await svc.getWeather('u1', undefined, '8.8.4.8');
    fail = true;
    now += 25 * 60_000;
    const stale = await svc.getWeather('u1', undefined, '8.8.4.8');
    expect(stale).toMatchObject({ stale: true, locationMode: 'auto' });
    // 当天那一次失败就直接报错，未来三天不再查：一共 4 + 1 次
    expect(seen).toHaveLength(5);
  });

  it('缓存有条数上限：满了从最久没用的开始扔，默认 512 条', async () => {
    expect(WEATHER_CACHE_MAX_ENTRIES).toBe(512);
    const { fetcher, seen } = hub();
    const svc = service(fetcher, { cacheMaxEntries: 2 });
    const ask = async (city: string): Promise<WeatherDto> => svc.getWeather('u', city, undefined);
    await ask('北京'); // 4 次上游
    await ask('上海'); // 8
    await ask('北京'); // 命中缓存，8；北京成了最近用过的
    await ask('广州'); // 12；放不下三份，扔掉最久没用的上海
    expect(seen).toHaveLength(12);
    await ask('上海'); // 16：被扔了，重新查；这回扔的是北京
    expect(seen).toHaveLength(16);
    await ask('广州'); // 还是 16：广州还在缓存里
    expect(seen).toHaveLength(16);
    await ask('北京'); // 20：北京刚才被扔了
    expect(seen).toHaveLength(20);
  });
});

describe('50 号 §3.1：接口这一层——地址只认请求对象，客户端自己填的不算', () => {
  it('没配 TRUST_PROXY：客户端带来的 X-Forwarded-For 一律不信，按 fallback 处理', async () => {
    const { app, headers, seen } = await signedIn(false);
    const res = await app.inject({ method: 'GET', url: '/api/v1/weather', headers: { ...headers, 'x-forwarded-for': '8.8.4.8' } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as WeatherDto).locationMode).toBe('fallback');
    expect(seen.every((q) => q.forward === undefined && q.city === '苏州')).toBe(true);
  });

  it('配了 TRUST_PROXY=loopback：由可信反代带来的公网地址才拿去定位并转给中枢；内网地址、查询参数里的 ip 都不算', async () => {
    const first = await signedIn('loopback');
    const spoofParam = await first.app.inject({ method: 'GET', url: '/api/v1/weather?ip=8.8.4.8', headers: first.headers });
    expect((spoofParam.json() as WeatherDto).locationMode, '查询参数里的 ip 不看').toBe('fallback');

    const second = await signedIn('loopback');
    const lan = await second.app.inject({ method: 'GET', url: '/api/v1/weather', headers: { ...second.headers, 'x-forwarded-for': '192.168.31.9' } });
    expect((lan.json() as WeatherDto).locationMode, '内网地址不能定位').toBe('fallback');

    const third = await signedIn('loopback');
    const auto = await third.app.inject({ method: 'GET', url: '/api/v1/weather', headers: { ...third.headers, 'x-forwarded-for': '8.8.4.8' } });
    expect(auto.statusCode).toBe(200);
    const dto = auto.json() as WeatherDto;
    expect(dto.locationMode).toBe('auto');
    expect(third.seen.every((q) => q.city === null && q.forward === '8.8.4.8')).toBe(true);
    expect(JSON.stringify(dto)).not.toContain('8.8.4.8');
  });
});

describe('50 号 §3.3：给游戏环境的归一化实况', () => {
  it('实况只认「当前天气」：当天小雨、当前雾、当前 0 毫米 → 雾（1 级、观测），不是雨；温度缺失就是 null', async () => {
    const { fetcher } = hub(() =>
      ok({ currentWeatherText: '雾', weatherText: '小雨', currentPrecipitation: 0, precipType: '雨', currentTemperature: null }),
    );
    const dto = await service(fetcher).getWeather('u1', '北京');
    expect(dto.normalizedCurrent).toEqual({ phenomenon: 'fog', intensity: 1, temperatureC: null, precipMm: 0, validAt: Date.parse('2026-12-11T02:00:00.000Z'), confidence: 'observed', provider: 'qweather' });
    // 手机上原来那几个字段照旧
    expect(dto.current.weatherEn).toBe('Foggy');
    expect(dto.current.temperature).toBeNull();
  });

  it('没有实况文字：取当前这一小时（北京时间）的预报并标 hourlyForecast；连预报也没有就是 unknown', async () => {
    // 02:00 UTC = 北京时间 10 点：小时表里没有 10 点 → unknown
    const none = await service(hub(() => ok({ currentWeatherText: null })).fetcher).getWeather('u1', '北京');
    expect(none.normalizedCurrent).toMatchObject({ phenomenon: 'unknown', intensity: 0, confidence: 'unknown', temperatureC: 10 });
    // 时钟拨到 01:10 UTC = 北京时间 9 点，小时表里有 9 点的「雾」
    const { fetcher } = hub(() => ok({ currentWeatherText: null }));
    const svc = new WeatherService({ nowMs: () => Date.parse('2026-12-11T01:10:00.000Z'), fetcher, baseUrl: 'http://hub.test', upstreamEnabled: true });
    const dto = await svc.getWeather('u1', '北京');
    expect(dto.normalizedCurrent).toMatchObject({ phenomenon: 'fog', intensity: 1, confidence: 'hourlyForecast', temperatureC: 10 });
    expect(dto.normalizedCurrent?.validAt).toBe(Date.UTC(2026, 11, 11, 1, 0, 0));
  });

  it('逐小时预报每一条都带归一化结果和有效时刻', async () => {
    const dto: WeatherDto = await service(hub().fetcher).getWeather('u1', '北京');
    expect(dto.hourly).toHaveLength(2);
    expect(dto.hourly.map((h) => [h.normalized?.phenomenon, h.normalized?.intensity, h.validAt])).toEqual([
      ['rain', 1, Date.UTC(2026, 11, 11, 0, 0, 0)],
      ['fog', 1, Date.UTC(2026, 11, 11, 1, 0, 0)],
    ]);
  });
});
