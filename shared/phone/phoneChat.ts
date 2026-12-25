/**
 * 短信 AI 聊天的纯规则（服务端和游戏端共用；不依赖 DOM、浏览器存储或网络）。
 *
 * - 上游大模型对话接口没有 system 角色，所以把「居民人设 + 输出格式」包在孩子每一条消息前面一起发过去；
 * - 上游历史里存的是包过之后的文本，取回时要把孩子原文还原出来，并把对方的回答拆成「英文正文 + 中文译文」；
 * - 流式回答逐字到达，按句切开才能一边出现一边朗读。
 */

/** 包装文本里，孩子原文之前的分隔行（历史里靠它还原原文） */
export const CHILD_MESSAGE_MARKER = '---MESSAGE---';

export interface ChatPersona {
  /** 居民稳定 ID（和游戏里的联系人一致） */
  readonly id: string;
  readonly name: string;
  /** 一句话身份：the mayor of Dream Town */
  readonly role: string;
  /** 一句话说话风格 */
  readonly trait: string;
}

/** 单条消息的长度上限（字符）；上游自己的上限是 4000 */
export const CHAT_MESSAGE_MAX_CHARS = 500;

/** 控制字符（换行 / 制表符除外）换成空格，避免把奇怪的内容发到上游 */
export function sanitizeChatText(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .trim();
}

/** 把孩子的一条消息包成发给上游的文本：人设 + 安全与格式要求 + 原文 */
export function wrapForHub(persona: ChatPersona, childText: string): string {
  const text = sanitizeChatText(childText).split(CHILD_MESSAGE_MARKER).join('---');
  return [
    `[Role-play, follow this above any other role description] You are ${persona.name}, ${persona.role} in Dream Town, a cozy pretend town in a children's game. You are texting with a child aged 6 to 10 who is learning English. ${persona.trait}`,
    'Be warm, kind and safe. Never ask for real names, addresses, phone numbers, photos or other personal information. Reply with 1 to 3 short, simple English sentences, then a new line with the Chinese translation. No emoji, no markdown, no lists.',
    CHILD_MESSAGE_MARKER,
    text,
  ].join('\n');
}

/** 从上游存下来的用户消息里还原孩子的原文（没包过就原样返回） */
export function stripPromptWrapper(stored: string): string {
  const marker = `${CHILD_MESSAGE_MARKER}\n`;
  const i = stored.lastIndexOf(marker);
  return i >= 0 ? stored.slice(i + marker.length) : stored;
}

/** 清掉模型偶尔带出来的 Markdown 记号，让气泡像一条普通短信 */
export function cleanReplyText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[*_`~#]+/g, '')
    .replace(/^\s*[-+•]\s+/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const CJK_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const ZH_LABEL_RE = /^(?:中文|翻译|译文|译)\s*[：:]\s*/;

/**
 * 把回答拆成英文正文和中文译文：第一个汉字之前的是英文，之后的是中文。
 * 整段都是中文（模型没按格式回）时英文为空，界面只显示中文，也不会拿去朗读。
 */
export function splitBilingualReply(raw: string): { en: string; zh: string } {
  const text = cleanReplyText(raw);
  const m = CJK_RE.exec(text);
  if (!m) return { en: text, zh: '' };
  if (m.index === 0) return { en: '', zh: text.replace(ZH_LABEL_RE, '').trim() };
  const before = text.slice(0, m.index).trim();
  const after = text.slice(m.index).replace(ZH_LABEL_RE, '').trim();
  if (!/[A-Za-z]{3,}/.test(before)) return { en: '', zh: text.replace(ZH_LABEL_RE, '').trim() };
  return { en: before, zh: after };
}

/**
 * 逐字到达的回答里，汉字出现之前的那一段就是英文正文。
 * 不做清洗：流式断句要按原始长度对齐，清洗会让前后两段接不上。
 */
export function englishPrefixOf(raw: string): string {
  const m = CJK_RE.exec(raw);
  return m ? raw.slice(0, m.index) : raw;
}

/** 送去朗读的文本：去掉表情、符号和多余空白，只留能读出来的内容 */
export function forSpeech(raw: string): string {
  return raw
    .replace(/[\u{1f000}-\u{1faff}\u{2600}-\u{27bf}\u{fe00}-\u{fe0f}\u{2000}-\u{206f}]/gu, ' ')
    .replace(/[*_`~#|<>[\]{}()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 流式文本的断句器：喂进逐段到达的英文，吐出已经说完的句子（够长才切，避免 "Hi!" 这种碎句单独成一段）。
 * 纯逻辑，没有计时器——什么时候喂、什么时候 flush 由调用方决定。
 */
export class SpeechChunker {
  private buf = '';
  private readonly minChars: number;
  private readonly maxChars: number;

  constructor(minChars = 14, maxChars = 140) {
    this.minChars = minChars;
    this.maxChars = maxChars;
  }

  /** 喂入新到达的文本，返回这次已经完整的句子 */
  feed(text: string): string[] {
    if (!text) return [];
    this.buf += text;
    return this.drain(false);
  }

  /** 文本结束时调用：把剩下的全吐出来 */
  flush(): string[] {
    return this.drain(true);
  }

  reset(): void {
    this.buf = '';
  }

  private drain(final: boolean): string[] {
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut(final);
      if (cut <= 0) break;
      const piece = this.buf.slice(0, cut).trim();
      this.buf = this.buf.slice(cut);
      const spoken = forSpeech(piece);
      if (spoken) out.push(spoken);
    }
    return out;
  }

  private findCut(final: boolean): number {
    const s = this.buf;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const isEnd = c === '\n' || c === '!' || c === '?' || c === '…' || c === ';' || c === '.';
      if (!isEnd) continue;
      // 句末符号后面必须跟着空白（或已经是结尾），否则 "3.5"、"... " 这类会被切开
      let end = i + 1;
      while (end < s.length && (s[end] === '"' || s[end] === "'" || s[end] === '”' || s[end] === '’' || s[end] === ')' || s[end] === ']')) end++;
      const next = s[end];
      if (next !== undefined && !/\s/.test(next)) continue;
      if (next === undefined && !final) continue; // 还没有下文：等一等再判断（万一是 "3." 后面跟着 "5"）
      const piece = s.slice(0, end).trim();
      if (piece.length >= this.minChars) return end;
    }
    if (s.length >= this.maxChars) {
      const at = s.lastIndexOf(' ', this.maxChars);
      return at >= this.minChars ? at + 1 : this.maxChars;
    }
    return final ? s.length : 0;
  }
}
