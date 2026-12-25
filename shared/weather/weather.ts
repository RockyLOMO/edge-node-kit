/**
 * 50 号 §3.3：天气归一化——服务端给游戏环境用，客户端给界面用，两边同一张表。
 *
 * 上游（家庭中枢）回的是天气文字（和风 / open-meteo 由中枢统一成中文，海外城市可能是当地文字），天气编码
 * 跨数据源不同，所以现象和强度只认明确的文字，按「长词优先」匹配；认不出的记 unknown，不默认当晴天。
 * 全天降水概率、未来两小时最大降水都不是实时强度，这里不用。
 */
export type WeatherPhenomenon = 'clear' | 'cloudy' | 'rain' | 'snow' | 'sleet' | 'fog' | 'unknown';
export type WeatherIntensity = 0 | 1 | 2 | 3;
/** observed = 实况文字；hourlyForecast = 没有实况，取了当前这一小时的预报；unknown = 都没有 */
export type WeatherConfidence = 'observed' | 'hourlyForecast' | 'unknown';

export interface WeatherCondition {
  readonly phenomenon: WeatherPhenomenon;
  /** 0 = 不下雨雪（晴 / 阴 / 未知）；雨雪 1 小、2 中、3 大；雾 1 轻、2 浓、3 特强 */
  readonly intensity: WeatherIntensity;
}

export interface NormalizedWeatherDto extends WeatherCondition {
  readonly temperatureC: number | null;
  /** 上游给的当前降水量（毫米）。它的时间窗口没有核实过，只透传，不拿来定强度 */
  readonly precipMm: number | null;
  /** 这份数据有效的时刻（UTC 毫秒）；实况没有观测时刻，记的是取到它的那一刻 */
  readonly validAt: number | null;
  readonly confidence: WeatherConfidence;
  readonly provider: string;
}

type Rule = readonly [phenomenon: WeatherPhenomenon, intensity: WeatherIntensity, pattern: RegExp];

/**
 * 从上往下第一条对上的算数：先长词后短词，「大暴雨」不会被「小雨」接走，「雨夹雪」不会被当成雨或雪。
 * 雷阵雨默认 2、强对流默认 3（只是天气，不做伤害）；阵雨 / 阵雪没有等级时算小。
 */
const RULES: readonly Rule[] = [
  ['sleet', 1, /雨夹雪|冻雨/],
  ['rain', 3, /特大暴雨|大暴雨|暴雨|大雨|强降雨|强对流|强雷暴/],
  ['rain', 2, /雷阵雨|雷暴|中雨/],
  ['rain', 1, /小雨|毛毛雨|细雨|阵雨|零星|雨/],
  ['snow', 3, /暴雪|大雪/],
  ['snow', 2, /中雪/],
  ['snow', 1, /小雪|阵雪|米雪|雪/],
  ['fog', 3, /特强浓雾/],
  ['fog', 2, /强浓雾|浓雾|大雾/],
  ['fog', 1, /雾|霾/],
  ['cloudy', 0, /多云|阴/],
  ['clear', 0, /晴/],
  // 中枢对部分海外城市回英文（洛杉矶 Sunny转Clear 这种），常见的也认
  ['sleet', 1, /sleet|freezing rain/i],
  ['rain', 3, /heavy (rain|shower)|downpour|torrential/i],
  ['rain', 2, /moderate (rain|shower)|thunderstorm/i],
  ['rain', 1, /rain|shower|drizzle/i],
  ['snow', 3, /heavy snow/i],
  ['snow', 2, /moderate snow/i],
  ['snow', 1, /snow|flurr/i],
  ['fog', 2, /dense fog|heavy (fog|mist)/i],
  ['fog', 1, /fog|mist|haze/i],
  ['cloudy', 0, /cloudy|overcast/i],
  ['clear', 0, /sunny|clear/i],
];

const UNKNOWN: WeatherCondition = { phenomenon: 'unknown', intensity: 0 };

/**
 * 天气文字 → 现象和强度；空文字、认不出的文字都是 unknown。
 * 一句话里有好几个词时（「小雨转中雨」「晴转多云」）以最前面那个为准——它是此刻的天气，后面的是接下来要转成的。
 * 同一个位置上长词优先：「大暴雨」里「大暴雨」从第 0 个字开始，比第 1 个字开始的「暴雨」长。
 */
export function normalizeWeatherText(text: string | null | undefined): WeatherCondition {
  const s = (text ?? '').trim();
  if (!s) return UNKNOWN;
  let best: { at: number; length: number; rule: Rule } | null = null;
  for (const rule of RULES) {
    const m = rule[2].exec(s);
    if (!m || m.index === undefined) continue;
    const at = m.index;
    const length = m[0].length;
    if (!best || at < best.at || (at === best.at && length > best.length)) best = { at, length, rule };
  }
  return best ? { phenomenon: best.rule[0], intensity: best.rule[1] } : UNKNOWN;
}

/** 会让人和动物想避一避的天气：雨、雪、雨夹雪（任何强度） */
export function isPrecipitation(condition: WeatherCondition): boolean {
  return condition.phenomenon === 'rain' || condition.phenomenon === 'snow' || condition.phenomenon === 'sleet';
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * 小时预报的有效时刻（UTC 毫秒）。中枢的小时是「那一天」（`date`，yyyy-MM-dd）在 Asia/Shanghai 的小时数
 * （没有补零，"8" 就是 8 点），没有夏令时。日期或小时读不出来返回 null。
 */
export function hourlyValidAtMs(date: string | null | undefined, hourLabel: string | null | undefined): number | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec((date ?? '').trim());
  const hour = Number.parseInt((hourLabel ?? '').trim(), 10);
  if (!d || !Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  const ms = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), hour, 0, 0) - SHANGHAI_OFFSET_MS;
  return Number.isFinite(ms) ? ms : null;
}

/** 某一时刻（UTC 毫秒）在 Asia/Shanghai 是几点（0..23）；用来在小时预报里找「现在这一小时」 */
export function shanghaiHourOf(ms: number): number {
  return new Date(ms + SHANGHAI_OFFSET_MS).getUTCHours();
}
