/**
 * 50 号 §7–§9：天气英语。小屋、院子、小镇都看同一份天气，所以单列一个场景模块 weather：
 * - now：窗外报天气的句子（晴 / 阴 / 小中大雨 / 小中大雪 / 雨夹雪 / 雾 / 还不知道）；
 * - fairy：天气仙女面板上的词（Weather Fairy / Magic Weather / Start Wish…）；
 *   仙女自己说的话是 speechGroups.mjs 里的句组（wf_greet / wf_start / wf_end…），由 home 场景登记；
 * - option：可以祈愿的 9 种天气的名字（Sunny / Cloudy 是词表里已有的词，沿用那两条，不在这里重复登记）。
 * 文本与 core/scene/weatherWords.ts 里实际朗读的字符串同源（tests/unit/voiceCatalog.test.ts 对拍）。
 */
export function registerWeather(r) {
  const now = r.scope('weather', 'now');
  for (const [key, text] of [
    ['clear', 'It is sunny today!'],
    ['cloudy', 'It is cloudy today.'],
    ['rain-light', 'It is raining a little.'],
    ['rain-moderate', 'It is rainy! Listen to the rain.'],
    ['rain-heavy', 'It is raining hard!'],
    ['snow-light', 'It is snowing a little.'],
    ['snow-moderate', 'It is snowy! Look at the snow.'],
    ['snow-heavy', 'It is snowing hard!'],
    ['sleet', 'It is sleeting today.'],
    ['fog', 'It is foggy today.'],
    ['unknown', "I don't know the weather yet."],
  ]) {
    now.say(key, text, { category: 'weather' });
  }
  const fairy = r.scope('weather', 'fairy');
  for (const [key, text] of [
    ['weather-fairy', 'Weather Fairy'],
    ['magic-weather', 'Magic Weather'],
    ['real-weather', 'Real Weather'],
    ['start-wish', 'Start Wish'],
    ['end-magic', 'End Magic'],
  ]) {
    fairy.say(key, text, { category: 'weather' });
  }
  const option = r.scope('weather', 'option');
  for (const [key, text] of [
    ['rain-light', 'Light Rain'],
    ['rain-moderate', 'Moderate Rain'],
    ['rain-heavy', 'Heavy Rain'],
    ['snow-light', 'Light Snow'],
    ['snow-moderate', 'Moderate Snow'],
    ['snow-heavy', 'Heavy Snow'],
    ['foggy', 'Foggy'],
  ]) {
    option.say(key, text, { category: 'weather' });
  }
}
