/**
 * 50 号 §9：户外天气的画面计划——雨雪的粒子预算、雾和晨雾的透明度。纯逻辑、零 DOM。
 * 粒子池在 ui/scene/weatherLayer.ts；小屋（只落在院子里）和小镇（整个画面）共用这一份预算。
 *
 * - 雨 40 / 80 / 160（小 / 中 / 大），雪 30 / 60 / 120，雨夹雪两样各取一部分、合计不超过 160；
 * - 雾：地面渐变雾层，透明度 0.12 / 0.25 / 0.40；
 * - 晨雾是游戏氛围，不是预报：当地 04:00 渐入、05:00–06:30 最浓（0.12，地面够湿 0.18）、07:00 退净；
 *   大雨大雪时没有晨雾，真实气象的雾取更强的那个，不叠在一起；
 * - 系统「减少动态效果」或家长关了动效：粒子数减半，雾不变。
 */
import type { WeatherCondition } from '../../../../../shared/weather/weather';

export interface ParticleBudget {
  readonly count: number;
  /** 雨 = 线长（逻辑像素），雪 = 半径（逻辑像素） */
  readonly size: number;
  /** 雨 = 下落速度（逻辑像素 / 秒），雪 = 下落速度 */
  readonly speed: number;
  readonly opacity: number;
}

export interface WeatherFxPlan {
  readonly rain: ParticleBudget | null;
  readonly snow: ParticleBudget | null;
  /** 真实气象的雾：地面渐变雾层的透明度 */
  readonly fog: number;
  /** 晨雾的透明度 */
  readonly morningFog: number;
  /** 此刻画面上的粒子总数（雨滴 + 雪花） */
  readonly particles: number;
  /** 变化键：没变就不用碰 DOM */
  readonly key: string;
}

/** 视口里雨滴类粒子的总上限（含窗景） */
export const WEATHER_PARTICLE_BUDGET = 160;

const RAIN: readonly ParticleBudget[] = [
  { count: 40, size: 9, speed: 180, opacity: 0.3 },
  { count: 80, size: 13, speed: 240, opacity: 0.45 },
  { count: 160, size: 18, speed: 320, opacity: 0.6 },
];
const SNOW: readonly ParticleBudget[] = [
  { count: 30, size: 1.6, speed: 25, opacity: 0.55 },
  { count: 60, size: 2.3, speed: 40, opacity: 0.7 },
  { count: 120, size: 3, speed: 55, opacity: 0.85 },
];
const FOG_OPACITY = [0, 0.12, 0.25, 0.4] as const;
/** 雨夹雪：雨滴取雨预算的 60%、雪花取雪预算的 50%（合计 39 / 78 / 156） */
const SLEET_RAIN_SHARE = 0.6;
const SLEET_SNOW_SHARE = 0.5;

/** 晨雾：当地 04:00 渐入，05:00–06:30 最浓，07:00 退净 */
export const MORNING_FOG = { startMinute: 4 * 60, peakMinute: 5 * 60, fadeMinute: Math.round(6.5 * 60), endMinute: 7 * 60, peak: 0.12, peakWet: 0.18, wetThreshold: 40 } as const;

/** 当地这一分钟晨雾的透明度（0..0.18）；大雨大雪（强度 ≥ 2）时没有 */
export function morningFogAt(minuteOfDay: number, wet = 0, condition: WeatherCondition | null | undefined = null): number {
  const m = ((minuteOfDay % 1440) + 1440) % 1440;
  const kind = condition?.phenomenon;
  if (kind === 'rain' || kind === 'snow' || kind === 'sleet') {
    if ((condition?.intensity ?? 0) >= 2) return 0;
    // 小雨小雪时晨雾减半
    const peak = (wet >= MORNING_FOG.wetThreshold ? MORNING_FOG.peakWet : MORNING_FOG.peak) * 0.5;
    return curve(m, peak);
  }
  return curve(m, wet >= MORNING_FOG.wetThreshold ? MORNING_FOG.peakWet : MORNING_FOG.peak);
}

const curve = (m: number, peak: number): number => {
  if (m < MORNING_FOG.startMinute || m >= MORNING_FOG.endMinute) return 0;
  if (m < MORNING_FOG.peakMinute) return (peak * (m - MORNING_FOG.startMinute)) / (MORNING_FOG.peakMinute - MORNING_FOG.startMinute);
  if (m <= MORNING_FOG.fadeMinute) return peak;
  return (peak * (MORNING_FOG.endMinute - m)) / (MORNING_FOG.endMinute - MORNING_FOG.fadeMinute);
};

/** 这一刻户外该画什么 */
export function weatherFxPlan(
  condition: WeatherCondition | null | undefined,
  opts: { readonly minuteOfDay: number; readonly wet?: number; readonly reducedMotion?: boolean } = { minuteOfDay: 0 },
): WeatherFxPlan {
  const kind = condition?.phenomenon ?? 'unknown';
  const n = Math.max(0, Math.min(3, condition?.intensity ?? 0));
  const thin = opts.reducedMotion === true;
  const scale = (b: ParticleBudget, share = 1): ParticleBudget => {
    const raw = b.count * share * (thin ? 0.5 : 1);
    return { ...b, count: Math.max(1, thin ? Math.round(raw / 4) * 4 : Math.round(raw)) };
  };
  let rain: ParticleBudget | null = null;
  let snow: ParticleBudget | null = null;
  const idx = Math.max(1, n) - 1;
  if (kind === 'rain' && n >= 1) rain = scale(RAIN[idx]!);
  else if (kind === 'snow' && n >= 1) snow = scale(SNOW[idx]!);
  else if (kind === 'sleet' && n >= 1) {
    rain = scale(RAIN[idx]!, SLEET_RAIN_SHARE);
    snow = scale(SNOW[idx]!, SLEET_SNOW_SHARE);
  }
  const fog = kind === 'fog' ? FOG_OPACITY[Math.max(1, n)] ?? FOG_OPACITY[1] : 0;
  // 真实气象的雾更强时不再叠晨雾
  const morningRaw = morningFogAt(opts.minuteOfDay, opts.wet ?? 0, condition);
  const morningFog = fog >= morningRaw ? 0 : morningRaw;
  const round3 = (v: number): number => Math.round(v * 1000) / 1000;
  const particles = (rain?.count ?? 0) + (snow?.count ?? 0);
  return {
    rain,
    snow,
    fog,
    morningFog: round3(morningFog),
    particles,
    key: `${rain?.count ?? 0}r${rain?.speed ?? 0}|${snow?.count ?? 0}s${snow?.speed ?? 0}|${round3(fog)}|${round3(morningFog)}`,
  };
}
