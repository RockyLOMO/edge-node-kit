/**
 * 41 号方案：统一现实世界时钟与昼夜灯光（纯逻辑，零 DOM 依赖）。
 *
 * - 小镇时间 = 现实 UTC 时刻在统一小镇时区（shared/clock/worldSchedule.ts）上的投影，1 现实分钟 = 1 小镇分钟；
 * - 在线时以服务器时间锚点 + 单调时钟估算 serverNow，登录 / 恢复网络 / 页面重新可见时校准；
 *   离线时用最后可信锚点或本机时间安全恢复日程，仅作展示层估算，绝不用于授权经济、工资、领取、计息或营业；
 * - 灯光由当地分钟数的纯函数计算，午夜不重置路灯：18:00 起渐亮，00:00–06:00 持续全亮，06:00 关闭；
 * - 服务端世界时间与真实时间分别投影。开发预览仅在无服务端覆盖时生效。
 */
import { localDateTime, localMinuteOfDay, parseMinuteOfDay, TOWN_TIME_ZONE } from '../../../../../shared/clock/worldSchedule';

import { observeClock, resolveClock, type ClockObservation, type WorldClockSnapshot } from '../../../../../shared/gm/gmClock';
import { DEFAULT_GAME_SETTINGS } from '../../../../../shared/gm/gameSettings';

export type LightingPhase = 'late_night' | 'dawn' | 'day' | 'dusk' | 'night';

export interface LightingState {
  readonly phase: LightingPhase;
  /** 0 = 白天，1 = 最暗；供环境色层透明度使用 */
  readonly darkness: number;
  /** 公共路灯 / 广场照明亮度 0..1（00:00–06:00 持续为 1，06:00 关闭） */
  readonly streetLamp: number;
  /** 室内灯需要点亮的环境系数：入夜后为 1，白天为 0（乘以各建筑的营业 / 住宅窗灯表） */
  readonly interior: number;
  /** 住宅窗灯 0..1：18:00–22:00 全亮，之后部分熄灭，白天熄灭 */
  readonly homeWindow: number;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** 深夜环境强度（比傍晚夜景更安静一点） */
export const NIGHT_DARKNESS = 0.74;
export const LATE_NIGHT_DARKNESS = 0.84;

/** 当地分钟数 → 灯光状态。区间统一为 [start, end)。 */
export function computeLighting(minuteOfDay: number): LightingState {
  const m = ((minuteOfDay % 1440) + 1440) % 1440;
  if (m >= 360 && m < 420) {
    // 06:00–07:00 晨光渐亮；06:00 关闭夜灯
    const t = (m - 360) / 60;
    return { phase: 'dawn', darkness: lerp(LATE_NIGHT_DARKNESS, 0, t), streetLamp: 0, homeWindow: lerp(0.35, 0, t), interior: lerp(1, 0, Math.min(1, t * 1.6)) };
  }
  if (m >= 420 && m < 1080) {
    return { phase: 'day', darkness: 0, streetLamp: 0, homeWindow: 0, interior: 0 };
  }
  if (m >= 1080 && m < 1140) {
    // 18:00–19:00 黄昏：环境渐暗，路灯开始点亮并逐渐增强
    const t = (m - 1080) / 60;
    return { phase: 'dusk', darkness: NIGHT_DARKNESS * t, streetLamp: t, homeWindow: 1, interior: Math.min(1, t * 2.5) };
  }
  if (m >= 1140) {
    // 19:00–24:00 暖灯夜景
    return { phase: 'night', darkness: NIGHT_DARKNESS, streetLamp: 1, homeWindow: m >= 1320 ? 0.35 : 1, interior: 1 };
  }
  // 00:00–06:00 深夜：全部公共必要路灯持续亮到 06:00
  return { phase: 'late_night', darkness: LATE_NIGHT_DARKNESS, streetLamp: 1, homeWindow: 0.35, interior: 1 };
}

/** 把 0..1 的连续亮度量化成 20 档，黄昏一小时里每 3 分钟才需要更新一次 DOM */
export function lightStep(value: number): number {
  return Math.round(clamp01(value) * 20);
}

/** 灯光状态的变化键：不变就不写 DOM */
export function lightingKey(minuteOfDay: number): string {
  const s = computeLighting(minuteOfDay);
  return `${s.phase}|${lightStep(s.darkness)}|${lightStep(s.streetLamp)}|${lightStep(s.homeWindow)}`;
}

export interface WorldClock {
  now(): number;
}

const monotonicNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

export class WorldClockService implements WorldClock {
  private anchorServerMs = 0;
  private anchorMono = 0;
  private floorMs = 0;
  private sample: WorldClockSnapshot | null = null;
  private sampleMono = 0;
  private devBaseMs: number | null = null;
  private devMono = 0;
  private notifyKey = '';
  private lastWorldMs: number | undefined;
  private readonly listeners = new Set<(nowMs: number, previousMs: number) => void>();

  constructor(private readonly monotonic = monotonicNow, private readonly deviceNow = Date.now) {}

  calibrate(serverTimeMs: number): void {
    if (!Number.isFinite(serverTimeMs) || serverTimeMs <= 0 || serverTimeMs < this.anchorServerMs) return;
    if (!this.anchorServerMs) this.floorMs = 0;
    this.anchorServerMs = serverTimeMs;
    this.anchorMono = this.monotonic();
  }

  lastAnchoredServerMs(): number | null {
    return this.anchorServerMs || null;
  }

  get source(): 'server' | 'device' {
    return this.anchorServerMs ? 'server' : 'device';
  }

  realNow(): number {
    const ms = this.anchorServerMs
      ? this.anchorServerMs + Math.max(0, this.monotonic() - this.anchorMono)
      : this.deviceNow();
    this.floorMs = Math.max(this.floorMs, ms);
    return this.floorMs;
  }

  private effective() {
    return this.sample ? resolveClock(Math.floor(this.realNow()), this.sample.global, this.sample.self) : null;
  }

  get settingsRevision(): number { return this.sample?.settingsRevision ?? 0; }

  get settings() {
    return this.sample?.settings ?? DEFAULT_GAME_SETTINGS;
  }

  observation(): ClockObservation | undefined {
    return this.sample ? observeClock(this.sample, this.realNow()) : undefined;
  }

  get syncing(): boolean {
    return this.syncFreshForMs() <= 0;
  }

  syncFreshForMs(): number {
    return this.sample ? Math.max(0, 15_000 - (this.monotonic() - this.sampleMono)) : 0;
  }

  get devClockActive(): boolean {
    return this.devBaseMs !== null && (this.effective()?.effectiveScope ?? 'real') === 'real';
  }

  /** Session changes discard all observations, including any in-flight account responses. */
  resetSession(): void {
    this.sample = null;
    this.sampleMono = 0;
    this.anchorServerMs = 0;
    this.floorMs = 0;
    this.now();
  }

  accept(snapshot: WorldClockSnapshot): boolean {
    const prev = this.sample;
    if (!Number.isSafeInteger(snapshot.serverTimeMs) || snapshot.serverTimeMs <= 0 ||
      (prev && (snapshot.serverTimeMs < prev.serverTimeMs || snapshot.global.revision < prev.global.revision ||
        snapshot.settingsRevision < prev.settingsRevision ||
        (snapshot.self && prev.self && snapshot.self.revision < prev.self.revision)))) return false;
    // A future local device time must not prevent the first authenticated sample from establishing authority.
    if (!this.anchorServerMs) this.floorMs = 0;
    this.calibrate(snapshot.serverTimeMs);
    this.sample = snapshot;
    this.sampleMono = this.monotonic();
    this.now();
    return true;
  }

  setDevClock(minuteOfDay: number | null): void {
    this.devBaseMs = minuteOfDay === null ? null :
      this.realNow() + (minuteOfDay - localMinuteOfDay(this.realNow())) * 60_000;
    this.devMono = this.monotonic();
    this.notifyKey = '';
    this.now();
  }

  onClockChange(listener: (nowMs: number, previousMs: number) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  now(): number {
    const effective = this.effective();
    const scope = effective?.effectiveScope ?? 'real';
    const useDev = scope === 'real' && this.devBaseMs !== null;
    const time = useDev && this.devBaseMs !== null
      ? this.devBaseMs + Math.max(0, this.monotonic() - this.devMono)
      : effective?.worldTimeMs ?? this.realNow();
    const activeRevision = scope === 'self' ? this.sample?.self?.revision : scope === 'global' ? this.sample?.global.revision : 0;
    const key = (useDev ? 'dev' : scope) + ':' + activeRevision + ':' + (this.sample?.settingsRevision ?? 0);
    const previous = this.lastWorldMs ?? time;
    this.lastWorldMs = time;
    if (key !== this.notifyKey) {
      this.notifyKey = key;
      for (const listener of this.listeners) listener(time, previous);
    }
    return time;
  }
}

/** 全局唯一现实时钟实例（HUD、手机、实体钟、NPC 日程与灯光共用同一投影） */
export const worldClock = new WorldClockService();

/** 解析 ?devClock=HH:mm；非法值返回 null */
export function parseDevClockParam(raw: string | null | undefined): number | null {
  if (!raw) return null;
  return parseMinuteOfDay(raw);
}

export interface LocalDayTime {
  readonly dayKey: string;
  /** 当地当日流逝秒数（含毫秒小数，0..86400） */
  readonly seconds: number;
  readonly weekday: number;
}

/**
 * 同一秒内的投影结果一样（日期、星期、时分秒都不变）。一帧里居民时间线、营业、灯光、来客会来问几十次，
 * 每次都走 Intl.formatToParts；按「UTC 秒 + 时区」记一份，一秒只真正算一次，毫秒那部分每次现加。
 * 开发机无头 Chrome 实测（白天 11 位居民在镇上）：每帧脚本 p50 1.6 → 1.3 ms，p95 没有稳定变化。
 */
let secondCache: { key: number; zone: string; dayKey: string; weekday: number; baseSeconds: number } | null = null;

/** 当地当日时间：日键 + 连续秒数（日程、灯光、访客窗口共用这一个投影） */
export function localDaySeconds(nowMs: number = worldClock.now(), timeZone: string = TOWN_TIME_ZONE): LocalDayTime {
  const key = Math.floor(nowMs / 1000);
  const hit = secondCache?.zone === timeZone && secondCache.key === key ? secondCache : null;
  const fraction = (Math.max(0, nowMs) % 1000) / 1000;
  if (hit) return { dayKey: hit.dayKey, seconds: hit.baseSeconds + fraction, weekday: hit.weekday };
  const local = localDateTime(nowMs, timeZone);
  const baseSeconds = local.hour * 3600 + local.minute * 60 + local.second;
  secondCache = { key, zone: timeZone, dayKey: local.dateKey, weekday: local.weekday, baseSeconds };
  return { dayKey: local.dateKey, seconds: baseSeconds + fraction, weekday: local.weekday };
}

export interface WorldTimeView {
  readonly nowMs: number;
  readonly dateKey: string;
  readonly weekday: number;
  readonly minuteOfDay: number;
  readonly lighting: LightingState;
}

export function worldTimeView(nowMs: number = worldClock.now(), timeZone: string = TOWN_TIME_ZONE): WorldTimeView {
  const local = localDateTime(nowMs, timeZone);
  return {
    nowMs,
    dateKey: local.dateKey,
    weekday: local.weekday,
    minuteOfDay: local.minuteOfDay,
    lighting: computeLighting(local.minuteOfDay),
  };
}
