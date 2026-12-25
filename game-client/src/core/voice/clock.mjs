/**
 * 挂钟报时和茶会钟面的英文说法、逻辑语音 id、物理片段 id。
 * 小屋的挂钟（activities/roomEditor.ts）、茶会时间（activities/teaClock.ts）和语音目录（voice/home.mjs、voice/garden.mjs）
 * 共用这一份，不再各写一遍。纯 ESM，不 import 任何东西。
 *
 * 同一个时刻两种活动的读法不同，是两段不同的音频：
 *   挂钟 1:10 → "It is 1 10."（wall-clock-1-10）；茶会 1:10 → "It is 1:10."（it-is-1-10）。
 * 它们按文本生成的 id 会撞车，所以运行时按逻辑语音 id 点播，不按文本查。
 */
const pad = (n) => String(n).padStart(2, '0');

/** 逻辑参数的写法：时-分，01..12、00..59（例如 01-10） */
const clockKey = (hour, minute) => `${pad(hour)}-${pad(minute)}`;

/** 挂钟报时的英文：整点读 o'clock，不到十分钟读 oh 几分，其余直接读几点几分。hour 1..12，minute 0..59 */
export function wallClockText(hour, minute) {
  if (minute === 0) return `It is ${hour} o'clock!`;
  return `It is ${hour} ${minute < 10 ? `oh ${minute}` : minute}.`;
}

/** 逻辑语音 id 里「场景-功能」之后的那一段：answer-01-10 */
export const wallClockKey = (hour, minute) => `answer-${clockKey(hour, minute)}`;

/** 挂钟报时的逻辑语音 id：home-wall-clock-answer-01-10 */
export const wallClockSpeechId = (hour, minute) => `home-wall-clock-${wallClockKey(hour, minute)}`;

/** 挂钟报时的物理片段 id（历史文件名，保持原格式）：wall-clock-1-10，整点是 wall-clock-1-00 */
export const wallClockClipId = (hour, minute) => `wall-clock-${hour}-${pad(minute)}`;

/** 钟面上的时间：minutes 是 12 点起过去的分钟数（0..719），写成 1:05、12:00 这样 */
export function clockFaceText(minutes) {
  return `${Math.floor(minutes / 60) || 12}:${pad(minutes % 60)}`;
}

/** 茶会时间的问句和答句 */
export function teaClockQuestion(minutes) {
  return `Which clock shows ${clockFaceText(minutes)}?`;
}
export function teaClockAnswer(minutes) {
  return `It is ${clockFaceText(minutes)}.`;
}

/** 逻辑语音 id 里「场景-功能」之后的那一段：question-01-10 或 answer-01-10 */
export const teaClockKey = (part, minutes) => `${part}-${clockKey(Math.floor(minutes / 60) || 12, minutes % 60)}`;

/** 茶会时间的逻辑语音 id：garden-tea-clock-question-01-10 或 garden-tea-clock-answer-01-10 */
export const teaClockSpeechId = (part, minutes) => `garden-tea-clock-${teaClockKey(part, minutes)}`;
