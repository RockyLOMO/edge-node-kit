/**
 * 挂钟报时 / 茶会钟面的英文说法和逻辑语音 id（src/core/voice/clock.mjs）的类型声明。
 * 纯 ESM、零 import：运行时和语音目录共用。
 */
/** 挂钟报时的英文：整点读 o'clock，不到十分钟读 oh 几分。hour 1..12，minute 0..59 */
export function wallClockText(hour: number, minute: number): string;
/** 逻辑语音 id 里「场景-功能」之后的那一段：answer-01-10 */
export function wallClockKey(hour: number, minute: number): string;
/** 挂钟报时的逻辑语音 id，例如 home-wall-clock-answer-01-10 */
export function wallClockSpeechId(hour: number, minute: number): string;
/** 挂钟报时的物理片段 id（历史文件名），例如 wall-clock-1-10；整点是 wall-clock-1-00 */
export function wallClockClipId(hour: number, minute: number): string;
/** 钟面上的时间：minutes 是 12 点起过去的分钟数（0..719），写成 1:05、12:00 */
export function clockFaceText(minutes: number): string;
export function teaClockQuestion(minutes: number): string;
export function teaClockAnswer(minutes: number): string;
/** 逻辑语音 id 里「场景-功能」之后的那一段：question-01-10 或 answer-01-10 */
export function teaClockKey(part: 'question' | 'answer', minutes: number): string;
/** 茶会时间的逻辑语音 id：garden-tea-clock-question-01-10 或 garden-tea-clock-answer-01-10 */
export function teaClockSpeechId(part: 'question' | 'answer', minutes: number): string;
