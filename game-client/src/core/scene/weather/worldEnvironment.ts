/**
 * 50 号 §7：户外环境记忆（积雪 / 湿润 / 积水）的确定性积分——纯规则，零 DOM、零网络。
 *
 * - 只有一份状态：每个角色、每座城市一份 `EnvironmentState`（0..100 的三个数 + 更新时刻），不按树、按房子存；
 * - 每一段按「有效天气」（祈愿覆盖，否则真实天气）和温度推进，顺序固定：先积雪、再湿润、再积水；
 * - 在线每 60 秒推一次；离线回来把这段时间按已知片段切开再推（单步不超过 15 分钟，长间隔有上限，不会循环到没完）；
 * - 时钟往回拨不动、同一个时刻重复推进结果不变；
 * - 这里的「积雪」是游戏里的覆盖程度，不是真实雪深。
 */
import { isPrecipitation, type WeatherCondition, type WeatherConfidence } from '../../../../../shared/weather/weather';
import { WEATHER_WISH_PER_DAY, townDayKey, weatherCityKey } from '../../../../../shared/weather/weatherWish';
import { computeLighting, worldClock } from '../clock/worldClock';

export interface SurfaceMemory {
  /** 积雪覆盖 0..100 */
  snow: number;
  /** 地面湿润 0..100 */
  wet: number;
  /** 积水 0..100（不会超过湿润） */
  puddle: number;
}

export interface EnvironmentState extends SurfaceMemory {
  readonly version: 1;
  /** 城市键（天气来源的城市身份；换城市换一份记忆，不把苏州的雪带到广州） */
  readonly cityKey: string;
  /** 上次推进到的时刻（UTC 毫秒） */
  readonly updatedAt: number;
  /** 最后一次可信的天气和温度：离线太久时按它们保守融化 / 变干 */
  readonly lastCondition: WeatherCondition | null;
  readonly lastTemperatureC: number | null;
}

/** 一段时间里的有效天气 */
export interface EnvironmentSegment {
  readonly condition: WeatherCondition;
  readonly temperatureC: number | null;
  /** 这一段有多长（小时），必须大于 0 */
  readonly hours: number;
  /** 白天（真实世界时钟的 day 段，小镇时区 07:00–18:00）：晴天白天融雪快、蒸发强 */
  readonly daylight: boolean;
  /**
   * 这一段的天气是确实知道的（实况 / 有效祈愿），还是离线太久以后的保守估算。
   * 估算段不新增雨雪，只融化、变干。
   */
  readonly known: boolean;
}

/** 速率表（点 / 小时）。数值是施工默认值，实测后可以调，原则不变 */
export const ENV_RATES = {
  /** 降雪积累：小 / 中 / 大 */
  snowGain: { 1: 8, 2: 18, 3: 32 } as const,
  /** 雨的湿润输入：小 / 中 / 大 */
  rainGain: { 1: 12, 2: 25, 3: 45 } as const,
  /** 积水输入（下雨且地面已经够湿）：小 / 中 / 大 */
  puddleGain: { 1: 2, 2: 8, 3: 18 } as const,
  /** 融雪：气温 ≤0、0..3、3..8、>8 */
  meltByTemp: [0.2, 1.5, 2.5, 4.0] as const,
  /** 没有气温时的融雪 */
  meltUnknownTemp: 0.6,
  /** 晴天白天融雪更快 */
  clearMeltFactor: 1.15,
  /** 下雨时融雪更快（气温 > 0） */
  rainMeltFactor: 1.35,
  /** 蒸发：晴白天且 >8°、晴白天、阴 / 雾 / 雪的白天、夜里、气温 ≤0、天气或气温未知 */
  evap: { clearWarm: 8, clear: 5, dull: 3, night: 2, cold: 0.5, unknown: 2 } as const,
  /** 一直在下雨时蒸发很慢 */
  rainEvapFactor: 0.35,
  /** 排水：晴、阴 / 雾、夜、下雨、气温 ≤0 */
  drain: { clear: 6, dull: 3, night: 2, rain: 1, cold: 0.5 } as const,
  /** 地面要多湿才开始积水 */
  puddleWetThreshold: 60,
  /** 融化的雪：一部分让地面更湿、一部分进积水（按融化量的比例） */
  meltToWet: 0.65,
  meltToPuddle: 0.2,
  /** 雨夹雪：一半算雪、一半算雨 */
  sleetShare: 0.5,
  /** 单步最长 15 分钟 */
  maxStepHours: 0.25,
  /** 一次最多往前推 30 天（再久雪和湿气也早就没了） */
  maxAdvanceHours: 720,
} as const;

const clamp100 = (v: number): number => (v < 0 ? 0 : v > 100 ? 100 : v);
const rateOf = (table: { readonly 1: number; readonly 2: number; readonly 3: number }, intensity: number): number =>
  intensity >= 3 ? table[3] : intensity >= 2 ? table[2] : intensity >= 1 ? table[1] : 0;

const raining = (c: WeatherCondition): boolean => c.phenomenon === 'rain' || c.phenomenon === 'sleet';

/** 融雪速率（点 / 小时）。没有气温时 0.6，并且不再按晴 / 雨调整 */
export function meltRate(seg: EnvironmentSegment): number {
  const t = seg.temperatureC;
  if (t === null || !Number.isFinite(t)) return ENV_RATES.meltUnknownTemp;
  const base = t <= 0 ? ENV_RATES.meltByTemp[0] : t <= 3 ? ENV_RATES.meltByTemp[1] : t <= 8 ? ENV_RATES.meltByTemp[2] : ENV_RATES.meltByTemp[3];
  if (t <= 0) return base;
  if (raining(seg.condition)) return base * ENV_RATES.rainMeltFactor;
  if (seg.condition.phenomenon === 'clear' && seg.daylight) return base * ENV_RATES.clearMeltFactor;
  return base;
}

/** 蒸发速率（点 / 小时） */
export function evapRate(seg: EnvironmentSegment): number {
  const { evap } = ENV_RATES;
  const t = seg.temperatureC;
  const kind = seg.condition.phenomenon;
  if (t === null || !Number.isFinite(t) || kind === 'unknown') return evap.unknown;
  if (t <= 0) return evap.cold;
  const base = !seg.daylight ? evap.night : kind === 'clear' ? (t > 8 ? evap.clearWarm : evap.clear) : evap.dull;
  return raining(seg.condition) ? base * ENV_RATES.rainEvapFactor : base;
}

/** 排水速率（点 / 小时） */
export function drainRate(seg: EnvironmentSegment): number {
  const { drain } = ENV_RATES;
  const t = seg.temperatureC;
  if (t !== null && Number.isFinite(t) && t <= 0) return drain.cold;
  if (raining(seg.condition)) return drain.rain;
  if (!seg.daylight || seg.condition.phenomenon === 'unknown') return drain.night;
  return seg.condition.phenomenon === 'clear' ? drain.clear : drain.dull;
}

/** 推进一步（调用方保证 hours ≤ 15 分钟）：先积雪、再湿润、再积水 */
export function stepSurfaceMemory(memory: SurfaceMemory, seg: EnvironmentSegment): SurfaceMemory {
  const dt = seg.hours;
  const kind = seg.condition.phenomenon;
  const n = seg.condition.intensity;
  const snowing = seg.known && kind === 'snow';
  const sleeting = seg.known && kind === 'sleet';
  const rainNow = seg.known && kind === 'rain';
  // 雨夹雪一半算雪、一半算雨
  const snowGain = snowing ? rateOf(ENV_RATES.snowGain, n) : sleeting ? rateOf(ENV_RATES.snowGain, n) * ENV_RATES.sleetShare : 0;
  const rainGain = rainNow ? rateOf(ENV_RATES.rainGain, n) : sleeting ? rateOf(ENV_RATES.rainGain, n) * ENV_RATES.sleetShare : 0;

  // 1) 积雪：先加（封顶 100），再融化
  const addSnow = Math.min(100 - memory.snow, snowGain * dt);
  const melt = Math.min(memory.snow + addSnow, meltRate(seg) * dt);
  const snow = clamp100(memory.snow + addSnow - melt);

  // 2) 湿润：下雨变湿、融雪变湿、蒸发变干
  const wet = clamp100(memory.wet + rainGain * dt + ENV_RATES.meltToWet * melt - evapRate(seg) * dt);

  // 3) 积水：地面够湿才积，融雪也添一点，同时排水；不会超过湿润，干地上不会凭空积水
  const puddleIn = rainNow && wet >= ENV_RATES.puddleWetThreshold ? rateOf(ENV_RATES.puddleGain, n) * dt : 0;
  const puddle = clamp100(Math.min(memory.puddle + puddleIn + ENV_RATES.meltToPuddle * melt - drainRate(seg) * dt, wet));

  return { snow, wet, puddle };
}

const roundTo = (v: number, digits = 4): number => {
  const k = 10 ** digits;
  return Math.round(v * k) / k;
};

/** 推进任意时长：内部按 15 分钟切片。结果和一次次调用 stepSurfaceMemory 完全一样（确定性、无浮点漂移累积到看得见的程度） */
export function advanceSurfaceMemory(memory: SurfaceMemory, seg: EnvironmentSegment): SurfaceMemory {
  let m: SurfaceMemory = { snow: clamp100(memory.snow), wet: clamp100(memory.wet), puddle: clamp100(memory.puddle) };
  let left = Math.max(0, Math.min(seg.hours, ENV_RATES.maxAdvanceHours));
  if (left <= 0) return m;
  for (;;) {
    const h = Math.min(left, ENV_RATES.maxStepHours);
    m = stepSurfaceMemory(m, { ...seg, hours: h });
    left -= h;
    if (left <= 1e-9) break;
    // 固定小数位，避免 0.1 + 0.1 + 0.1 这类误差让「切法不同」的结果差一点点
    m = { snow: roundTo(m.snow), wet: roundTo(m.wet), puddle: roundTo(m.puddle) };
  }
  return { snow: roundTo(m.snow), wet: roundTo(m.wet), puddle: roundTo(m.puddle) };
}

export function emptyEnvironment(cityKey: string, updatedAt: number): EnvironmentState {
  return { version: 1, cityKey, updatedAt, snow: 0, wet: 0, puddle: 0, lastCondition: null, lastTemperatureC: null };
}

/**
 * 按时间线把环境从 `state.updatedAt` 推到 `segments` 的末尾。时间线必须是连续的、从 state.updatedAt 起；
 * 时钟往回拨（时间线总长 ≤ 0）原样返回，不倒流。
 */
export function advanceEnvironment(state: EnvironmentState, segments: readonly EnvironmentSegment[]): EnvironmentState {
  let hours = 0;
  for (const seg of segments) hours += Math.max(0, Number.isFinite(seg.hours) ? seg.hours : 0);
  if (hours <= 0) return state;
  let m: SurfaceMemory = state;
  for (const seg of segments) {
    if (!(seg.hours > 0)) continue;
    m = advanceSurfaceMemory(m, seg);
  }
  const last = [...segments].reverse().find((seg) => seg.known) ?? null;
  return {
    version: 1,
    cityKey: state.cityKey,
    updatedAt: state.updatedAt + Math.round(Math.min(hours, ENV_RATES.maxAdvanceHours) * 3_600_000),
    ...m,
    lastCondition: last?.condition ?? state.lastCondition,
    lastTemperatureC: last?.temperatureC ?? state.lastTemperatureC,
  };
}

/** 视觉档位：雪 0..4（没有 / 零星白斑 / 薄层 / 明显覆盖 / 厚层），湿 0..3（干 / 轻微变暗 / 明显湿润 / 反光），积水 0..2 */
export function surfaceLevels(memory: SurfaceMemory): { snow: 0 | 1 | 2 | 3 | 4; wet: 0 | 1 | 2 | 3; puddle: 0 | 1 | 2 } {
  return {
    snow: memory.snow >= 75 ? 4 : memory.snow >= 45 ? 3 : memory.snow >= 15 ? 2 : memory.snow > 1 ? 1 : 0,
    wet: memory.wet >= 60 ? 3 : memory.wet >= 20 ? 2 : memory.wet > 2 ? 1 : 0,
    puddle: memory.puddle >= 35 ? 2 : memory.puddle > 5 ? 1 : 0,
  };
}

/** 给渲染层的数值：量化到 5%，没跨档就不更新（环境每分钟才推一次，画面不必每分钟都重画） */
export function surfaceVisualKey(memory: SurfaceMemory): string {
  const q = (v: number): number => Math.round(v / 5);
  return `${q(memory.snow)}:${q(memory.wet)}:${q(memory.puddle)}`;
}

/** 小镇时区（ Asia/Shanghai ）当地分钟数 */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
export function minuteOfDayShanghai(nowMs: number): number {
  const d = new Date(nowMs + SHANGHAI_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** 白天 = 当地 07:00–17:00（和 41 号世界时钟的 day 段一致） */
export function isDaylight(nowMs: number): boolean {
  return computeLighting(minuteOfDayShanghai(nowMs)).phase === 'day';
}

/** 宠物愿意自己出门溜达的时段：当地 07:00–18:00 */
export function isOutdoorTime(nowMs: number): boolean {
  const m = minuteOfDayShanghai(nowMs);
  return m >= 420 && m < 1080;
}

/** 天气适不适合出门：不下雨雪、不是浓雾、不算极冷（< 0℃，可配置） */
export function isWeatherWelcoming(condition: WeatherCondition | null | undefined, temperatureC: number | null, coldBelowC = 0): boolean {
  if (!condition) return false;
  if (isPrecipitation(condition)) return false;
  if (condition.phenomenon === 'fog' && condition.intensity >= 2) return false;
  if (condition.phenomenon === 'unknown') return false;
  return temperatureC === null || temperatureC >= coldBelowC;
}

/** 50 号 §6.1：是否属于需要躲避的恶劣天气（雨 / 雪 / 雨夹雪 / 浓雾 / 极冷）；未知天气不算恶劣，只是不主动出门 */
export function isWeatherHarsh(condition: WeatherCondition | null | undefined, temperatureC: number | null, coldBelowC = 0): boolean {
  if (!condition || condition.phenomenon === 'unknown') return false;
  if (isPrecipitation(condition)) return true;
  if (condition.phenomenon === 'fog' && condition.intensity >= 2) return true;
  return temperatureC !== null && temperatureC < coldBelowC;
}

// ───────────────────── 运行期状态：一个角色一份（纯逻辑；网络、定时器、界面都在外面接） ─────────────────────


/** 一份真实实况最长认为还有效多久：过了还没有新的，就当不知道（不新增雨雪，只保守融化 / 变干） */
export const REAL_WEATHER_VALID_MS = 60 * 60_000;
/** 天气不知道以后，最后一次可信的温度还能用多久；再久就按「没有气温」算（融雪 0.6、蒸发 2） */
export const UNKNOWN_TEMPERATURE_WINDOW_MS = 72 * 3600_000;

export const UNKNOWN_CONDITION: WeatherCondition = { phenomenon: 'unknown', intensity: 0 };

/** 真实天气的一份快照（手机天气和游戏环境共用同一次请求） */
export interface RealWeather {
  readonly condition: WeatherCondition;
  readonly temperatureC: number | null;
  readonly city: string;
  /** 城市键；不知道是哪座城市时是空串 */
  readonly cityKey: string;
  readonly locationMode: 'auto' | 'manual' | 'fallback';
  readonly confidence: WeatherConfidence;
  /** 这份数据自己的时刻（上游没有给就是收到它的时刻） */
  readonly observedAt: number;
  /** 收到它的时刻 */
  readonly fetchedAt: number;
  /** 上游已经连不上、这是最后一份旧数据 */
  readonly stale: boolean;
  /** 到这一刻为止它还算数 */
  readonly validUntil: number;
}

/** 进行中的祈愿（服务端权威；离线时继续已确认的这一条到它到期） */
export interface ActiveWish {
  readonly wishId: string;
  readonly condition: WeatherCondition;
  readonly startedAt: number;
  readonly expiresAt: number;
}

/** 存起来的一份环境（本机缓存和服务端各存一份，取更新的那个） */
export interface EnvironmentCheckpoint extends SurfaceMemory {
  readonly cityKey: string;
  readonly updatedAt: number;
  readonly lastCondition: WeatherCondition | null;
  readonly lastTemperatureC: number | null;
}

export interface EnvironmentSnapshot {
  readonly now: number;
  readonly real: RealWeather | null;
  /** 真实天气此刻还有效（60 分钟内拿到过） */
  readonly realKnown: boolean;
  readonly wish: ActiveWish | null;
  /** 祈愿正在生效 */
  readonly magic: boolean;
  /** 有效天气：祈愿优先，否则真实天气，都不知道就是 unknown */
  readonly effective: WeatherCondition;
  /** 有效温度：祈愿下雪时按「真实温度和 0 里低的那个」，暖天气里雪也积得起来；手机上仍显示真实温度 */
  readonly effectiveTemperatureC: number | null;
  readonly memory: SurfaceMemory;
  readonly levels: ReturnType<typeof surfaceLevels>;
  /** 今天（小镇日界）用掉几次、每天几次 */
  readonly usedToday: number;
  readonly perDay: number;
  /** 画面要换了吗：天气、是不是魔法天气、雪 / 湿 / 积水跨了档 */
  readonly key: string;
}

/** 有效天气的一段时间：从 from 到 to（null = 还开着） */
interface Span {
  readonly from: number;
  readonly to: number | null;
  readonly condition: WeatherCondition;
  readonly temperatureC: number | null;
  /** 这一段到什么时候为止是确实知道的（祈愿到期、实况过期）；null = 一直不知道 */
  readonly until: number | null;
}

const sameCondition = (a: WeatherCondition, b: WeatherCondition): boolean => a.phenomenon === b.phenomenon && a.intensity === b.intensity;

/** Asia/Shanghai 固定 UTC+8：当地一天里的第几毫秒 */
const SHANGHAI_DAY_MS = 8 * 3600_000;
const dayMsOf = (ms: number): number => (((ms + SHANGHAI_DAY_MS) % 86_400_000) + 86_400_000) % 86_400_000;
const DAY_START_MS = 7 * 3600_000;
const DAY_END_MS = 18 * 3600_000;

/**
 * 把 [from, to) 按白天 / 夜里切开（当地 07:00、18:00 是界）。同一段里的 daylight 才是一个固定的值，
 * 融雪和蒸发在白天和夜里不一样；离线十几个小时回来也只多切几刀。
 */
function daylightCuts(from: number, to: number): Array<{ a: number; b: number; daylight: boolean }> {
  const out: Array<{ a: number; b: number; daylight: boolean }> = [];
  let a = from;
  while (a < to) {
    const d = dayMsOf(a);
    const daylight = d >= DAY_START_MS && d < DAY_END_MS;
    // 下一个界：白天等 18:00，夜里等到明天的 07:00
    const nextEdge = daylight ? DAY_END_MS - d : d < DAY_START_MS ? DAY_START_MS - d : 86_400_000 - d + DAY_START_MS;
    const b = Math.min(to, a + nextEdge);
    out.push({ a, b, daylight });
    a = b;
  }
  return out;
}

/**
 * 一个角色的天气环境：真实天气 + 祈愿 + 雪 / 湿 / 积水，按时间线积分。
 * - 别人只管把新的事实告诉它（setReal / setWish / setQuota），它记下「哪段时间是什么天气」；
 * - advanceTo(now) 把记忆从上次推进到 now：按有效天气、祈愿截止、实况有效期、昼夜切成小段，每段不超过 15 分钟；
 * - 时钟往回拨不动；同一个时刻重复推进结果不变；
 * - 一座城市一份记忆：换城市先把旧的存起来、再取新城市的那份，不把苏州的雪带到广州。
 */
export class WorldEnvironmentService {
  private readonly clock: () => number;
  private state: EnvironmentState | null = null;
  private real: RealWeather | null = null;
  private wish: ActiveWish | null = null;
  private usedToday = 0;
  private perDay: number = WEATHER_WISH_PER_DAY;
  /** 已经走完的时间段（还没推进到它们之后）；推进过的就扔 */
  private spans: Span[] = [];
  private openSpan: Span | null = null;
  private lastKnownAt: number | null = null;
  /** 最后一段确实知道的天气当时的温度（和 lastKnownAt 配对） */
  private lastKnownTemperatureC: number | null = null;
  private lastKey = '';
  private readonly checkpoints = new Map<string, EnvironmentState>();
  /** 哪些城市的记忆比上次存的时候新（该报上去了） */
  private readonly dirty = new Set<string>();
  private readonly listeners = new Set<(snap: EnvironmentSnapshot) => void>();

  constructor(clock: () => number = () => 0) {
    this.clock = clock;
  }

  subscribe(fn: (snap: EnvironmentSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** 现在有没有打开的角色 */
  get active(): boolean {
    return this.state !== null;
  }

  /** 打开一个角色：给出已经存过的各座城市的环境（服务端的那份和本机的那份取更新的） */
  open(saved: readonly EnvironmentCheckpoint[]): void {
    this.close();
    for (const cp of saved) if (cp.cityKey && cp.updatedAt > (this.checkpoints.get(cp.cityKey)?.updatedAt ?? -1)) this.checkpoints.set(cp.cityKey, toState(cp));
    this.state = null;
    this.spans = [];
    this.openSpan = null;
  }

  /** 又拿到几座城市存过的环境（服务端那份晚到）：比手头新的才换；正好是当前城市就接着用 */
  merge(saved: readonly EnvironmentCheckpoint[]): void {
    for (const cp of saved) {
      if (!cp.cityKey) continue;
      const mine = this.checkpoints.get(cp.cityKey) ?? (this.state?.cityKey === cp.cityKey ? this.state : undefined);
      if (mine && mine.updatedAt >= cp.updatedAt) continue;
      const next = toState(cp);
      this.checkpoints.set(cp.cityKey, next);
      if (this.state?.cityKey === cp.cityKey) {
        this.state = next;
        this.spans = [];
        this.openSpan = null;
        this.lastKnownAt = next.lastCondition ? next.updatedAt : null;
        this.lastKnownTemperatureC = next.lastTemperatureC;
        this.reopen(next.updatedAt);
      }
    }
  }

  close(): void {
    this.state = null;
    this.real = null;
    this.wish = null;
    this.usedToday = 0;
    this.perDay = WEATHER_WISH_PER_DAY;
    this.spans = [];
    this.openSpan = null;
    this.lastKnownAt = null;
    this.lastKnownTemperatureC = null;
    this.lastKey = '';
    this.checkpoints.clear();
    this.dirty.clear();
  }

  /** 服务端说的：今天用掉几次、每次多久之外，进行中的是哪一条（null = 没有） */
  setQuota(quota: { usedToday: number; perDay: number; wish: ActiveWish | null }): void {
    const now = this.clock();
    this.usedToday = Number.isFinite(quota.usedToday) ? Math.max(0, Math.trunc(quota.usedToday)) : 0;
    this.perDay = quota.perDay > 0 ? Math.trunc(quota.perDay) : WEATHER_WISH_PER_DAY;
    this.setWish(quota.wish, now);
    this.emit();
  }

  setWish(wish: ActiveWish | null, at: number = this.clock()): void {
    if (wish && this.wish && wish.wishId === this.wish.wishId && wish.expiresAt === this.wish.expiresAt) return;
    this.wish = wish && wish.expiresAt > at ? wish : null;
    this.reopen(at);
    this.emit();
  }

  /** 新的一份真实天气（20 分钟一次；手机上临时查别的城市不走这里） */
  setReal(real: RealWeather, at: number = this.clock()): void {
    this.real = real;
    const key = real.cityKey || weatherCityKey(real.city);
    if (key && (!this.state || key !== this.state.cityKey)) {
      // 第一份天气，或者换城市：旧城市的那份先记着（它还要报上去），再拿这座城市已有的那份；没有就从零开始积
      if (this.state) {
        this.checkpoints.set(this.state.cityKey, this.state);
        this.markDirty(this.state.cityKey);
      }
      this.state = this.checkpoints.get(key) ?? emptyEnvironment(key, at);
      this.spans = [];
      this.openSpan = null;
      this.lastKnownAt = this.state.lastCondition ? this.state.updatedAt : null;
      this.lastKnownTemperatureC = this.state.lastTemperatureC;
      this.markDirty(key);
    }
    this.reopen(at);
    this.emit();
  }

  /** 把记忆推进到 now；画面要换的时候通知订阅者。返回是否推进了 */
  advanceTo(now: number = this.clock()): boolean {
    const state = this.state;
    if (!state || !(now > state.updatedAt)) return false;
    const end = Math.min(now, state.updatedAt + ENV_RATES.maxAdvanceHours * 3_600_000);
    const segments: EnvironmentSegment[] = [];
    let cursor = state.updatedAt;
    let guard = 0;
    while (cursor < end) {
      if (++guard > 20_000) break;
      const span = this.spanAt(cursor);
      const stop = Math.min(end, span.until ?? end, span.to ?? end);
      const known = span.condition.phenomenon !== 'unknown';
      for (const cut of daylightCuts(cursor, stop)) {
        // 天气不知道、但最后一次可信温度还能用的那 72 小时到了头：在这一刻切开，之后按「没有气温」算
        const windowEnd = known || this.lastKnownAt === null ? null : this.lastKnownAt + UNKNOWN_TEMPERATURE_WINDOW_MS;
        const parts = windowEnd !== null && cut.a < windowEnd && cut.b > windowEnd ? [[cut.a, windowEnd], [windowEnd, cut.b]] : [[cut.a, cut.b]];
        for (const [a, b] of parts) {
          segments.push({
            condition: span.condition,
            temperatureC: known ? span.temperatureC : this.unknownTemperatureAt(a),
            hours: (b - a) / 3_600_000,
            daylight: cut.daylight,
            known,
          });
        }
        if (known) {
          this.lastKnownAt = cut.b;
          this.lastKnownTemperatureC = span.temperatureC;
        }
      }
      cursor = stop;
      if (stop >= end) break;
      // 这一段到头了（祈愿到期 / 实况过期）：从这一刻起换下一段
      this.reopen(stop);
    }
    this.state = advanceEnvironment(state, segments);
    this.spans = this.spans.filter((s) => s.to === null || s.to > this.state!.updatedAt);
    if (this.state.cityKey) this.markDirty(this.state.cityKey);
    this.emit();
    return true;
  }

  /** 现在这一刻的样子（给界面、宠物策略、渲染层） */
  get snapshot(): EnvironmentSnapshot {
    const now = this.clock();
    const state = this.state;
    const wish = this.wish && this.wish.expiresAt > now ? this.wish : null;
    const realKnown = Boolean(this.real && this.real.validUntil > now);
    const realTemp = realKnown ? this.real!.temperatureC : null;
    const effective = wish ? wish.condition : realKnown ? this.real!.condition : UNKNOWN_CONDITION;
    const effectiveTemperatureC = wish
      ? wish.condition.phenomenon === 'snow'
        ? realTemp === null ? null : Math.min(realTemp, 0)
        : realTemp
      : realTemp;
    const memory: SurfaceMemory = state ? { snow: state.snow, wet: state.wet, puddle: state.puddle } : { snow: 0, wet: 0, puddle: 0 };
    return {
      now,
      real: this.real,
      realKnown,
      wish,
      magic: wish !== null,
      effective,
      effectiveTemperatureC,
      memory,
      levels: surfaceLevels(memory),
      usedToday: this.usedToday,
      perDay: this.perDay,
      key: `${effective.phenomenon}${effective.intensity}|${wish ? wish.wishId : '-'}|${surfaceVisualKey(memory)}`,
    };
  }

  /** 当前城市的一份检查点；没有打开的角色或不知道城市时是 null */
  checkpoint(): EnvironmentCheckpoint | null {
    const s = this.state;
    return s && s.cityKey ? toCheckpoint(s) : null;
  }

  /** 比上次存的时候新的城市（本机缓存和服务端各存一次以后调 saved） */
  dirtyCheckpoints(): EnvironmentCheckpoint[] {
    return [...this.dirty].map((k) => this.checkpoints.get(k) ?? (this.state?.cityKey === k ? this.state : undefined)).filter((s): s is EnvironmentState => Boolean(s)).map(toCheckpoint);
  }

  saved(cityKey: string, confirmedUpdatedAt?: number): void {
    if (confirmedUpdatedAt !== undefined) {
      const current = this.checkpoints.get(cityKey) ?? (this.state?.cityKey === cityKey ? this.state : undefined);
      if (current && current.updatedAt > confirmedUpdatedAt) return;
    }
    this.dirty.delete(cityKey);
  }

  /** 今天（小镇日界）的日键 */
  get dayKey(): string {
    return townDayKey(this.clock());
  }

  // ───────────────────── 内部 ─────────────────────

  private markDirty(cityKey: string): void {
    this.dirty.add(cityKey);
  }

  /** 天气不知道的那一段时间用哪个温度：最后一次可信温度还能用 72 小时，再久就不猜 */
  private unknownTemperatureAt(at: number): number | null {
    if (this.lastKnownAt === null) return null;
    return at - this.lastKnownAt < UNKNOWN_TEMPERATURE_WINDOW_MS ? this.lastKnownTemperatureC : null;
  }

  /** t 这一刻的有效天气（祈愿 → 真实 → 不知道），以及它到什么时候为止 */
  private effectiveAt(t: number): Span {
    const wish = this.wish && this.wish.expiresAt > t ? this.wish : null;
    const real = this.real && this.real.validUntil > t ? this.real : null;
    const temp = real ? real.temperatureC : null;
    if (wish) {
      return { from: t, to: null, condition: wish.condition, temperatureC: wish.condition.phenomenon === 'snow' ? (temp === null ? null : Math.min(temp, 0)) : temp, until: wish.expiresAt };
    }
    if (real) return { from: t, to: null, condition: real.condition, temperatureC: temp, until: this.real!.validUntil };
    return { from: t, to: null, condition: UNKNOWN_CONDITION, temperatureC: null, until: null };
  }

  /**
   * t 这一刻记着的那一段：已经走完的段里找，再找开着的那一段；
   * 都不在（拿到第一份天气之前、两次记录之间的空档）就是「不知道」，到下一段记着的那一段开始为止
   */
  private spanAt(t: number): Span {
    for (const s of this.spans) if (t >= s.from && s.to !== null && t < s.to) return s;
    const open = this.openSpan;
    if (open && t >= open.from) {
      // 开着的这一段已经到头（祈愿到期、实况过期）：从它到头的那一刻换成下一段
      if (open.until !== null && t >= open.until) {
        this.reopen(open.until);
        return this.spanAt(t);
      }
      return open;
    }
    const nextStart = this.spans.find((s) => s.from > t)?.from ?? (open ? open.from : null);
    return { from: t, to: null, condition: UNKNOWN_CONDITION, temperatureC: null, until: nextStart };
  }

  /** 从 at 起有效天气可能变了：旧的一段在 at 收口，开一段新的。at 比已经推进到的时刻还早就从推进到的时刻算 */
  private reopen(at: number): void {
    if (!this.state) return;
    const cur = this.openSpan;
    const start = Math.max(at, this.state.updatedAt);
    const next = this.effectiveAt(start);
    if (cur && cur.from <= start && sameCondition(cur.condition, next.condition) && cur.temperatureC === next.temperatureC && cur.until === next.until) return;
    if (cur && cur.from <= start && start > cur.from) this.spans.push({ ...cur, to: start });
    this.openSpan = { ...next, from: start };
  }

  private emit(): void {
    const snap = this.snapshot;
    if (snap.key === this.lastKey) return;
    this.lastKey = snap.key;
    for (const fn of [...this.listeners]) fn(snap);
  }
}

const toCheckpoint = (s: EnvironmentState): EnvironmentCheckpoint => ({
  cityKey: s.cityKey,
  updatedAt: s.updatedAt,
  snow: s.snow,
  wet: s.wet,
  puddle: s.puddle,
  lastCondition: s.lastCondition,
  lastTemperatureC: s.lastTemperatureC,
});

const toState = (cp: EnvironmentCheckpoint): EnvironmentState => ({
  version: 1,
  cityKey: cp.cityKey,
  updatedAt: cp.updatedAt,
  snow: clamp100(cp.snow),
  wet: clamp100(cp.wet),
  puddle: Math.min(clamp100(cp.wet), clamp100(cp.puddle)),
  lastCondition: cp.lastCondition ?? null,
  lastTemperatureC: cp.lastTemperatureC ?? null,
});

/** 当前城市 */
export function currentCityOf(snap: EnvironmentSnapshot): string {
  return snap.real?.city ?? '';
}

/** 全局唯一的一份（跟着统一现实时钟走）；进角色时由 weatherEnvironment.ts 打开 */
export const worldEnvironment = new WorldEnvironmentService(() => worldClock.realNow());
