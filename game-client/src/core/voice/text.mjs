/**
 * 文本规范化、片段 id、文本哈希：语音目录、生成脚本和单测共用的几个纯函数（和拆分前的 voice-catalog.mjs 完全一致）。
 * 纯 ESM，不 import 任何东西：浏览器运行时和 Node 脚本共用。
 */
const WS = /\s+/g;

/** 去首尾空白、空白统一成单个空格、转小写。只用于「按文本查片段」；判断一段音频要不要重做用的是生成账本里的 SHA-256 */
export function normalizeText(text) {
  return String(text ?? '').replace(WS, ' ').trim().toLowerCase();
}

/** 片段 id：normalizeText 后把 /[^a-z0-9_-]+/g 换成 -，再去掉结尾的 -（"ice cream" → ice-cream）。历史片段和 scripts/spoken-list.mjs、Content.clipKey 用的是同一套规则 */
export function clipId(text) {
  return normalizeText(text).replace(/[^a-z0-9_-]+/g, '-').replace(/-$/, '');
}

/** 朗读文本的哈希（FNV-1a 32 位，和 core/rng.ts 的 hashSeed 同一算法）。素材清单的 hash 字段用它；设备缓存按它判断片段有没有变 */
export function textHash(text) {
  const s = normalizeText(text);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** 物理片段 id（= 文件名）的上限：历史最长的一段是 83 个字符，留一点余量 */
export const MAX_CLIP_ID = 100;
const CLIP_ID_RE = /^[a-z0-9_-]+$/;
/** Windows 把这些名字留给设备，不能当文件名（aux.mp3 建不出来） */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/** 物理片段 id 是否合法：小写字母、数字、- _，长度合适，不是 Windows 的保留设备名。不合法就抛错 */
export function checkClipId(id, text) {
  if (typeof id !== 'string' || !CLIP_ID_RE.test(id)) throw new Error(`voice-catalog: 片段 id 不合法：${id}（${text}）`);
  if (id.length > MAX_CLIP_ID) throw new Error(`voice-catalog: 片段 id 太长（超过 ${MAX_CLIP_ID} 个字符，Windows 路径放不下）：${id}`);
  if (WINDOWS_RESERVED.test(id)) throw new Error(`voice-catalog: 片段 id 是 Windows 的保留设备名，不能当文件名：${id}（${text}）`);
}
