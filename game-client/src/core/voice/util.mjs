/**
 * 语音目录里读内容 JSON 用的小工具。
 */
export const arr = (v) => (Array.isArray(v) ? v : []);
export const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
export const str = (v) => (typeof v === 'string' ? v : '');

/** 声音包里的文件名规则（scripts/spoken-list.mjs / Content.voiceKeyOf）：不是字母数字和 - _ 的连续字符换成 - */
export const voiceKeyOf = (id) => id.replace(/[^a-z0-9_-]+/gi, '-');

/** 内容里的 id（物品、食谱、主题……）转成逻辑语音 id 里能用的写法：小写，其余字符换成 -，去掉首尾的 -。词表里有 "you're welcome" 这样的 id */
export const keyOf = (id) => id.toLowerCase().replace(/[^a-z0-9_]+/g, '-').replace(/^-+|-+$/g, '');

/** 一行英文的关键词，给固定文案当逻辑语音 id 的语义部分（"Well done!" → well-done、"Find Objects" → find-objects） */
export const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
