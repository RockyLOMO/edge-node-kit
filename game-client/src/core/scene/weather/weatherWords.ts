/**
 * 50 号 §7–§9：天气相关的英文——窗外报天气、天气仙女的话、可以祈愿的 9 种天气的名字。
 * 界面上显示的和朗读的是同一份（tests/unit/voiceCatalog.test.ts 把这里的每一句和语音目录对拍）。
 */
import type { WeatherCondition } from '../../../../../shared/weather/weather';
import type { WeatherWishOption } from '../../../../../shared/weather/weatherWish';

export interface WeatherPhrase {
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
}

/** 这一刻的天气怎么说（窗外点一下、天气仙女面板、手机共用） */
export function weatherPhraseFor(condition: WeatherCondition | null | undefined): WeatherPhrase {
  switch (condition?.phenomenon) {
    case 'clear':
      return { en: 'It is sunny today!', zh: '今天是晴天，暖暖的阳光～', icon: '☀️' };
    case 'cloudy':
      return { en: 'It is cloudy today.', zh: '今天阴天，云朵把太阳藏起来了～', icon: '☁️' };
    case 'rain':
      return condition.intensity >= 3
        ? { en: 'It is raining hard!', zh: '雨下得好大呀！', icon: '⛈️' }
        : condition.intensity === 2
          ? { en: 'It is rainy! Listen to the rain.', zh: '外面在下雨啦，听听雨声～', icon: '🌧️' }
          : { en: 'It is raining a little.', zh: '外面在下小雨呢～', icon: '🌦️' };
    case 'snow':
      return condition.intensity >= 3
        ? { en: 'It is snowing hard!', zh: '雪下得好大呀！', icon: '☃️' }
        : condition.intensity === 2
          ? { en: 'It is snowy! Look at the snow.', zh: '下雪啦！看窗外飘雪花～', icon: '❄️' }
          : { en: 'It is snowing a little.', zh: '外面在下小雪呢～', icon: '🌨️' };
    case 'sleet':
      return { en: 'It is sleeting today.', zh: '外面雨夹雪～', icon: '🌨️' };
    case 'fog':
      return { en: 'It is foggy today.', zh: '今天有雾，白茫茫一片～', icon: '🌫️' };
    default:
      return { en: "I don't know the weather yet.", zh: '还不知道外面的天气呢～', icon: '🌡️' };
  }
}

/** 有效天气在画面上的名字：房间 SVG 的 class（is-sunny / is-rainy…）、data-weather 都用它 */
export type WeatherKind = 'sunny' | 'cloudy' | 'rainy' | 'snowy' | 'sleet' | 'foggy' | 'unknown';

export function weatherKindOf(condition: WeatherCondition | null | undefined): WeatherKind {
  switch (condition?.phenomenon) {
    case 'clear':
      return 'sunny';
    case 'cloudy':
      return 'cloudy';
    case 'rain':
      return 'rainy';
    case 'snow':
      return 'snowy';
    case 'sleet':
      return 'sleet';
    case 'fog':
      return 'foggy';
    default:
      return 'unknown';
  }
}

/** 天气仙女面板上会朗读的词（仙女自己说的话在 speechGroups.mjs 的 wf_* 句组里） */
export const FAIRY_WORDS = {
  fairy: 'Weather Fairy',
  magic: 'Magic Weather',
  real: 'Real Weather',
  start: 'Start Wish',
  end: 'End Magic',
} as const;

/** 面板上一种可选天气的英文说法（Sunny / Light Rain / Heavy Snow…），朗读用 */
export function wishWordOf(option: WeatherWishOption): string {
  return option.en;
}
