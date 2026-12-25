import phrases from '../src/core/voice/spoken-phrases.mjs';

// 游戏里会用语音读出来的英文片段：词表里的单词 + 所有衣服饰品和家具的英文名。
// 每个片段在三套声音里各有一个音频文件，文件名是 key（空格等换成 -，例如 "ice cream" → ice-cream）。
// 生成音频（gen-voice.mjs）、素材清单（gen-manifest.mjs）和游戏运行时的 Content.clipKey() 用的是同一套规则（单测会核对）。
// 英语句子是运行时拼出来的，组合太多，不在这里，仍由设备自带的语音朗读。
const fileKey = (text) => text.trim().replace(/[^a-z0-9_-]+/gi, '-');

/** content 是 public/content 里的 items 和 skills 两个文件解析后的对象。同一段英文只留第一个来源 */
export function spokenEntries(content) {
  const entries = [];
  const seen = new Set();
  const add = (text, key, source) => {
    const normalized = text.trim().toLowerCase();
    if (!text.trim() || seen.has(normalized)) return;
    seen.add(normalized);
    entries.push({ key, text: text.trim(), source });
  };
  for (const word of content.skills.words) add(word.en, fileKey(word.id), 'word');
  for (const item of content.items.items) add(item.en ?? '', fileKey(item.en ?? item.id), 'item');
  for (const furniture of content.items.furniture) add(furniture.en ?? '', fileKey(furniture.en ?? furniture.id), 'furniture');
  for (const phrase of phrases) add(phrase, fileKey(phrase.toLowerCase()).replace(/-$/, ''), 'phrase');
  return entries;
}
