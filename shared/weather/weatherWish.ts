/**
 * 50 号 §8：天气仙女的祈愿——9 种可选天气、每天 2 次、每次 30 分钟，按小镇日界（Asia/Shanghai）重置次数。
 * 服务端（次数和进行中的祈愿是权威）和客户端（许愿池面板、环境积分）共用这一份选项和日界，两边不各写一套。
 * 祈愿只改游戏里的有效天气和宠物行为，没有经济奖励、不收费、不写钱包。
 */
import type { WeatherCondition, WeatherIntensity, WeatherPhenomenon } from './weather.ts';

// 这份文件服务端是用 Node 直接加载的（不编译、只去掉类型），所以除了类型以外不能 import 别的 shared 文件：
// `./x.js` 在运行时找不到（磁盘上只有 x.ts），`./x.ts` 游戏那边的类型检查又不让写。用到的东西写在下面。

/** 一次祈愿持续多久（真实时间） */
export const WEATHER_WISH_DURATION_MS = 30 * 60_000;
/** 每个角色每天（小镇日界）最多祈愿几次 */
export const WEATHER_WISH_PER_DAY = 2;
/** 服务端给每个角色留几座城市的环境记录（雪 / 湿 / 积水），超出从最久没更新的那座开始扔 */
export const WEATHER_ENVIRONMENT_CITY_LIMIT = 4;
/** 今天的次数记录和祈愿回执保留多久（过了就清理；跨午夜还在进行的祈愿按它自己的到期时间为准） */
export const WEATHER_WISH_RETENTION_MS = 7 * 24 * 3600_000;

/** 可以祈愿的现象（雨夹雪是真实天气才会出现的，不单独许愿） */
export type WishPhenomenon = Extract<WeatherPhenomenon, 'clear' | 'cloudy' | 'rain' | 'snow' | 'fog'>;

export interface WeatherWishOption {
  readonly phenomenon: WishPhenomenon;
  readonly intensity: WeatherIntensity;
  /** 面板上的英文 / 中文名 */
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
}

/** 面板上的 9 项，顺序固定：晴、阴、小 / 中 / 大雨、小 / 中 / 大雪、雾 */
export const WEATHER_WISH_OPTIONS: readonly WeatherWishOption[] = [
  { phenomenon: 'clear', intensity: 0, en: 'Sunny', zh: '晴', icon: '☀️' },
  { phenomenon: 'cloudy', intensity: 0, en: 'Cloudy', zh: '阴', icon: '☁️' },
  { phenomenon: 'rain', intensity: 1, en: 'Light Rain', zh: '小雨', icon: '🌦️' },
  { phenomenon: 'rain', intensity: 2, en: 'Moderate Rain', zh: '中雨', icon: '🌧️' },
  { phenomenon: 'rain', intensity: 3, en: 'Heavy Rain', zh: '大雨', icon: '⛈️' },
  { phenomenon: 'snow', intensity: 1, en: 'Light Snow', zh: '小雪', icon: '🌨️' },
  { phenomenon: 'snow', intensity: 2, en: 'Moderate Snow', zh: '中雪', icon: '❄️' },
  { phenomenon: 'snow', intensity: 3, en: 'Heavy Snow', zh: '大雪', icon: '☃️' },
  { phenomenon: 'fog', intensity: 1, en: 'Foggy', zh: '雾', icon: '🌫️' },
];

/** 这个「现象 + 强度」是不是 9 项里的一项；不是返回 null（服务端据此拒绝乱传的强度） */
export function weatherWishOption(phenomenon: unknown, intensity: unknown): WeatherWishOption | null {
  if (typeof phenomenon !== 'string' || typeof intensity !== 'number' || !Number.isInteger(intensity)) return null;
  return WEATHER_WISH_OPTIONS.find((o) => o.phenomenon === phenomenon && o.intensity === intensity) ?? null;
}

/**
 * 选的这一项和此刻的有效天气是不是同一种天气（面板把它置灰并提示「现在已经是这个天气啦，不消耗次数」）。
 * 晴 / 阴 / 雾只看现象（雾不分轻重），雨和雪要强度也一样。
 */
export function isSameWeatherWish(option: WeatherWishOption, condition: WeatherCondition | null | undefined): boolean {
  if (!condition) return false;
  if (option.phenomenon !== condition.phenomenon) return false;
  if (option.phenomenon === 'rain' || option.phenomenon === 'snow') return option.intensity === condition.intensity;
  return true;
}

/**
 * 小镇当地（Asia/Shanghai，固定 UTC+8、没有夏令时）自然日 YYYY-MM-DD：祈愿次数按它重置。
 * 和 server/src/phone/phone.ts 的 shanghaiDayKey、游戏里世界时钟的 dateKey 是同一个日子。
 */
export function townDayKey(nowMs: number): string {
  const shifted = new Date(nowMs + 8 * 3600_000);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`;
}

/** 城市在存档里的键：城市名去掉首尾空白；没城市名就是空串（不知道是哪座城市时不冒充） */
export function weatherCityKey(city: string | null | undefined): string {
  return (city ?? '').trim().slice(0, 64);
}
