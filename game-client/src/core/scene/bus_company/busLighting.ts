/**
 * 48 号 §8 / §11.8：公交车灯与公园景观灯的纯时间规则（零 DOM、零计时器）。
 *
 * - 全部灯按同一个世界真实时钟（当地分钟数）取状态，和 worldClock 的 computeLighting 并行：
 *   路灯 / 窗灯那条曲线原封不动，这里只补公交与公园景观灯；
 * - 行车灯：18:00 前 off，18:00–19:00 dusk（渐亮），19:00–06:00 night（全亮），06:00 起 off；
 *   入库（parked / ready）的车一律熄火 off，夜间只留车库安全灯（.tw-depot-glow，和路灯同一条曲线）；
 * - 刹车灯跟 braking、门灯跟 doorOpen，和行车灯互不相干（白天也亮）：三者在 renderBusInner 里各画各的，
 *   这里只给出「这次的车灯档位」和「要不要重画车身」的判断；
 * - 公园景观灯：白天 0，18:00→19:00 线性渐亮，19:00 起全亮，00:00–06:00 调暗（parkLate = 1：
 *   蘑菇灯 / 星星灯 / 树上串灯 35%，喷泉灯 / 荷花灯 30%，系数在 styles/bus.css），06:00 关；
 * - 亮度量化成 20 档：场景只在变化键（busLightingKey）变了的时候才写 CSS 变量。
 * 光晕本身是复用的 radialGradient + 低透明度叠加，全仓没有 feGaussianBlur（iPad 性能红线）。
 */
import type { BusPhase } from './busContracts';
import type { WeatherCondition } from '../../../../../shared/weather/weather';

/** 车灯档位：off = 白天 / 入库熄火；dusk = 18:00 后渐亮；night = 19:00–06:00 全亮（与 renderers/busArt 的 BusLights 同形） */
export type BusLightMode = 'off' | 'dusk' | 'night';

/** 公园灯的种类（与灯光层里 data-park-kind 的取值一致） */
export type ParkLampKind = 'mushroom' | 'star' | 'tree_string' | 'fountain' | 'lotus';

export interface BusLightingState {
  /** 行驶中车辆的前 / 尾灯档位 */
  readonly lights: BusLightMode;
  /** 公园景观灯亮度 0..1（已量化成 20 档）：白天 0，18:00→19:00 渐亮，19:00 起全亮，06:00 关 */
  readonly park: number;
  /** 凌晨调暗系数 0..1：00:00–06:00 为 1，其余为 0 */
  readonly parkLate: number;
}

/** 灯光边界（当地分钟数）：区间统一为 [start, end) */
const BUS_LIGHTS_ON_MINUTE = 18 * 60;
const BUS_LIGHTS_FULL_MINUTE = 19 * 60;
const LIGHTS_OFF_MINUTE = 6 * 60;
/** 亮度量化档数（与 worldClock 的 lightStep 同一档位：黄昏一小时里每 3 分钟才变一档） */
const LIGHT_STEPS = 20;

const DAY: BusLightingState = Object.freeze({ lights: 'off', park: 0, parkLate: 0 });
/** 50 号 §9：白天雨雪雾强度 ≥1 时，行驶中的公交开行车灯（入库仍灭，公园灯只看真实天黑） */
const DAY_WEATHER_LIGHT: BusLightingState = Object.freeze({ lights: 'dusk', park: 0, parkLate: 0 });
const DAY_WEATHER_HEAVY: BusLightingState = Object.freeze({ lights: 'night', park: 0, parkLate: 0 });
const NIGHT: BusLightingState = Object.freeze({ lights: 'night', park: 1, parkLate: 0 });
const LATE_NIGHT: BusLightingState = Object.freeze({ lights: 'night', park: 1, parkLate: 1 });

/** 50 号 §9：这个天气要不要白天开行车灯（雨 / 雪 / 雨夹雪 / 雾且强度 ≥ 1） */
export function weatherNeedsBusLights(weather: WeatherCondition | null | undefined): BusLightMode {
  if (!weather || weather.intensity < 1) return 'off';
  const ph = weather.phenomenon;
  if (ph !== 'rain' && ph !== 'snow' && ph !== 'sleet' && ph !== 'fog') return 'off';
  return weather.intensity >= 2 ? 'night' : 'dusk';
}

/** 当地分钟数 + 有效天气 → 公交车灯与公园灯的状态；不在边界上返回同一份冻结对象（场景按引用比较，不每帧造新对象） */
export function busLightingAt(minuteOfDay: number, weather?: WeatherCondition | null): BusLightingState {
  const m = ((minuteOfDay % 1440) + 1440) % 1440;
  // 06:00–18:00：公园灯全关；公交行车灯晴阴关，雨雪雾（强度 ≥ 1）亮
  if (m >= LIGHTS_OFF_MINUTE && m < BUS_LIGHTS_ON_MINUTE) {
    const w = weatherNeedsBusLights(weather);
    return w === 'night' ? DAY_WEATHER_HEAVY : w === 'dusk' ? DAY_WEATHER_LIGHT : DAY;
  }
  // 00:00–06:00：车灯全亮，景观灯调暗
  if (m < LIGHTS_OFF_MINUTE) return LATE_NIGHT;
  // 18:00–19:00：车灯 dusk（中大雨雪雾时直接全亮），景观灯线性渐亮
  if (m < BUS_LIGHTS_FULL_MINUTE) {
    const t = (m - BUS_LIGHTS_ON_MINUTE) / (BUS_LIGHTS_FULL_MINUTE - BUS_LIGHTS_ON_MINUTE);
    const lights: BusLightMode = weatherNeedsBusLights(weather) === 'night' ? 'night' : 'dusk';
    return { lights, park: Math.round(t * LIGHT_STEPS) / LIGHT_STEPS, parkLate: 0 };
  }
  // 19:00–24:00：全亮
  return NIGHT;
}

/** 某一辆车此刻的行车灯档位：入库（parked / ready）一律熄火，其余跟时间 */
export function busLightsForPhase(phase: BusPhase, lights: BusLightMode): BusLightMode {
  return phase === 'parked' || phase === 'ready' ? 'off' : lights;
}

/** 一辆车的车身美术参数（renderBusInner 的三个会变的选项）→ 缓存键；三项各占一位，互不影响 */
export function busArtKey(doorOpen: boolean, braking: boolean, lights: BusLightMode): string {
  return `${doorOpen ? 'd' : '-'}${braking ? 'b' : '-'}${lights}`;
}

/** 灯光的变化键：不变就不写 DOM（dusk 渐亮的一小时里每 3 分钟才变一档；天气开关灯也进键） */
export function busLightingKey(minuteOfDay: number, weather?: WeatherCondition | null): string {
  const s = busLightingAt(minuteOfDay, weather);
  return `${s.lights}|${Math.round(s.park * LIGHT_STEPS)}|${s.parkLate}`;
}

/**
 * 某盏公园灯的实际亮度（与 styles/bus.css 的 calc 同一个式子，单测据此钉住「凌晨 30%–35%」）：
 * 蘑菇灯 / 星星灯 / 树上串灯凌晨降到 35%，喷泉灯 / 荷花灯降到 30%。
 */
export function parkLampBrightness(state: BusLightingState, kind: ParkLampKind): number {
  const dim = kind === 'fountain' || kind === 'lotus' ? 0.7 : 0.65;
  return state.park * (1 - state.parkLate * dim);
}
