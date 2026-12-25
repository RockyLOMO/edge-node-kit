/**
 * 动态英语语音拼接计划器（Doc 37 §7 + 用户批准补充项 #5）。
 *
 * 设计约束：
 * - 优先复用语音目录中已有的 `num-0`..`num-100` 数字片段与短语块，绝不为金额组合做笛卡尔积预生成；
 * - 语音片段序列（clips）与双语字幕（en / zh）由同一套结构化参数严格同步派生；
 * - 支持 0..9999 自然英语数词语法（含 1/5/21/100/101/999/1000）及单复数、面额连字符一致（one-star coin / coins）；
 * - 所有新增短语块均通过 DYNAMIC_SPEECH_FRAGMENTS 统一登记到语音目录，规模近似 O(数字词 + 面额词 + 句框)。
 */

const ONES = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

/** 0..9999 转规范英文数词（不念出分组逗号，百/千位自然带 and） */
export function numberToEnglishWords(raw) {
  const n = Math.max(0, Math.min(9999, Math.floor(Number(raw) || 0)));
  if (n < 20) return ONES[n];
  if (n < 100) {
    const t = Math.floor(n / 10);
    const o = n % 10;
    return o === 0 ? TENS[t] : `${TENS[t]}-${ONES[o]}`;
  }
  if (n < 1000) {
    const h = Math.floor(n / 100);
    const rem = n % 100;
    return rem === 0 ? `${ONES[h]} hundred` : `${ONES[h]} hundred and ${numberToEnglishWords(rem)}`;
  }
  const th = Math.floor(n / 1000);
  const rem = n % 1000;
  if (rem === 0) return `${ONES[th]} thousand`;
  if (rem < 100) return `${ONES[th]} thousand and ${numberToEnglishWords(rem)}`;
  return `${ONES[th]} thousand ${numberToEnglishWords(rem)}`;
}

/** 0..9999 转物理音频片段 ID 序列（0..100 直接复用已有 num-0..num-100，>100 组合 hundred/thousand/and） */
export function numberToClipIds(raw) {
  const n = Math.max(0, Math.min(9999, Math.floor(Number(raw) || 0)));
  if (n <= 100) return [`num-${n}`];
  const clips = [];
  let rem = n;
  if (rem >= 1000) {
    const th = Math.floor(rem / 1000);
    clips.push(`num-${th}`, 'dyn-thousand');
    rem %= 1000;
    if (rem > 0 && rem < 100) {
      clips.push('fr-and');
    }
  }
  if (rem >= 100) {
    const h = Math.floor(rem / 100);
    clips.push(`num-${h}`, 'dyn-hundred');
    rem %= 100;
    if (rem > 0) {
      clips.push('fr-and');
    }
  }
  if (rem > 0) {
    clips.push(`num-${rem}`);
  }
  return clips;
}

/** 货币面额语音短语定义（单复数与连字符严格对齐） */
export const DENOM_SPEECH_META = {
  coin_1: {
    singularClip: 'dyn-denom-coin-1-sg',
    pluralClip: 'dyn-denom-coin-1-pl',
    singularEn: 'one-star coin',
    pluralEn: 'one-star coins',
    zh: '1 币硬币',
  },
  coin_2: {
    singularClip: 'dyn-denom-coin-2-sg',
    pluralClip: 'dyn-denom-coin-2-pl',
    singularEn: 'two-star coin',
    pluralEn: 'two-star coins',
    zh: '2 币硬币',
  },
  coin_5: {
    singularClip: 'dyn-denom-coin-5-sg',
    pluralClip: 'dyn-denom-coin-5-pl',
    singularEn: 'five-star coin',
    pluralEn: 'five-star coins',
    zh: '5 币硬币',
  },
  bill_5: {
    singularClip: 'dyn-denom-bill-5-sg',
    pluralClip: 'dyn-denom-bill-5-pl',
    singularEn: 'five-star banknote',
    pluralEn: 'five-star banknotes',
    zh: '5 币纸币',
  },
  bill_10: {
    singularClip: 'dyn-denom-bill-10-sg',
    pluralClip: 'dyn-denom-bill-10-pl',
    singularEn: 'ten-star banknote',
    pluralEn: 'ten-star banknotes',
    zh: '10 币纸币',
  },
  bill_20: {
    singularClip: 'dyn-denom-bill-20-sg',
    pluralClip: 'dyn-denom-bill-20-pl',
    singularEn: 'twenty-star banknote',
    pluralEn: 'twenty-star banknotes',
    zh: '20 币纸币',
  },
  bill_50: {
    singularClip: 'dyn-denom-bill-50-sg',
    pluralClip: 'dyn-denom-bill-50-pl',
    singularEn: 'fifty-star banknote',
    pluralEn: 'fifty-star banknotes',
    zh: '50 币纸币',
  },
};

/** 所有需要登记进语音目录的动态短语块（与 num-0..100 一起构成完整动态拼接池） */
export const DYNAMIC_SPEECH_FRAGMENTS = [
  { id: 'dyn-hundred', text: 'hundred', tier: 2 },
  { id: 'dyn-thousand', text: 'thousand', tier: 2 },
  { id: 'dyn-star-coin-sg', text: 'star coin.', tier: 2 },
  { id: 'dyn-star-coin-pl', text: 'star coins.', tier: 2 },
  { id: 'dyn-in-interest', text: 'in interest.', tier: 2 },
  // 兑换句框
  { id: 'dyn-exchange-intro', text: "I'd like to exchange", tier: 2 },
  { id: 'dyn-exchange-for', text: 'for', tier: 2 },
  { id: 'dyn-change-intro', text: 'Can I change', tier: 2 },
  { id: 'dyn-change-into', text: 'into', tier: 2 },
  { id: 'dyn-please-end', text: 'please?', tier: 2 },
  // 金额/存钱/利息句框
  { id: 'dyn-have-intro', text: 'I have', tier: 2 },
  { id: 'dyn-deposit-intro', text: "I'd like to deposit", tier: 2 },
  { id: 'dyn-withdraw-intro', text: "I'd like to withdraw", tier: 2 },
  { id: 'dyn-interest-intro', text: 'Your interest is', tier: 2 },
  { id: 'dyn-earned-intro', text: "You've earned", tier: 2 },
  { id: 'dyn-balance-intro', text: 'Your bank savings are', tier: 2 },
  { id: 'dyn-allowance-intro', text: 'Here is your daily pocket money of', tier: 2 },
  // 叫号句框
  { id: 'dyn-number-intro', text: 'Number', tier: 2 },
  { id: 'dyn-queue-turn-intro', text: "It's number", tier: 2 },
  { id: 'dyn-queue-turn-end', text: 'now, please come to the counter.', tier: 2 },
  // 7 种面额单复数
  ...Object.values(DENOM_SPEECH_META).flatMap((m) => [
    { id: m.singularClip, text: m.singularEn, tier: 2 },
    { id: m.pluralClip, text: m.pluralEn, tier: 2 },
  ]),
];

/** 银行兑换动态语音计划：同一参数生成 clips + en + zh */
export function planExchangeSpeech(fromCount, fromDenomId, toCount, toDenomId, variant = 'exchange') {
  const fromMeta = DENOM_SPEECH_META[fromDenomId] ?? DENOM_SPEECH_META.coin_1;
  const toMeta = DENOM_SPEECH_META[toDenomId] ?? DENOM_SPEECH_META.bill_5;
  const fc = Math.max(1, Math.min(9999, Math.floor(fromCount)));
  const tc = Math.max(1, Math.min(9999, Math.floor(toCount)));
  const fromWords = numberToEnglishWords(fc);
  const toWords = numberToEnglishWords(tc);
  const fromUnitEn = fc === 1 ? fromMeta.singularEn : fromMeta.pluralEn;
  const toUnitEn = tc === 1 ? toMeta.singularEn : toMeta.pluralEn;
  const fromUnitClip = fc === 1 ? fromMeta.singularClip : fromMeta.pluralClip;
  const toUnitClip = tc === 1 ? toMeta.singularClip : toMeta.pluralClip;

  if (variant === 'change') {
    return {
      clips: [
        'dyn-change-intro',
        ...numberToClipIds(fc),
        fromUnitClip,
        'dyn-change-into',
        ...numberToClipIds(tc),
        toUnitClip,
        'dyn-please-end',
      ],
      en: `Can I change ${fromWords} ${fromUnitEn} into ${toWords} ${toUnitEn}, please?`,
      zh: `请问可以把 ${fc} 个${fromMeta.zh}换成 ${tc} 个${toMeta.zh}吗？`,
    };
  }

  return {
    clips: [
      'dyn-exchange-intro',
      ...numberToClipIds(fc),
      fromUnitClip,
      'dyn-exchange-for',
      ...numberToClipIds(tc),
      toUnitClip,
    ],
    en: `I'd like to exchange ${fromWords} ${fromUnitEn} for ${toWords} ${toUnitEn}.`,
    zh: `我想把 ${fc} 个${fromMeta.zh}换成 ${tc} 个${toMeta.zh}。`,
  };
}

/** 金额/存钱/取钱/利息/零花钱动态语音计划 */
export function planAmountSpeech(kind, coins) {
  const amount = Math.max(0, Math.min(9999, Math.floor(coins)));
  const words = numberToEnglishWords(amount);
  const unitEn = amount === 1 ? 'star coin' : 'star coins';
  const unitClip = amount === 1 ? 'dyn-star-coin-sg' : 'dyn-star-coin-pl';
  const numClips = numberToClipIds(amount);

  switch (kind) {
    case 'deposit':
      return {
        clips: ['dyn-deposit-intro', ...numClips, unitClip],
        en: `I'd like to deposit ${words} ${unitEn}.`,
        zh: `我想存入 ${amount} 个星光币。`,
      };
    case 'withdraw':
      return {
        clips: ['dyn-withdraw-intro', ...numClips, unitClip],
        en: `I'd like to withdraw ${words} ${unitEn}.`,
        zh: `我想取出 ${amount} 个星光币。`,
      };
    case 'interest':
      return {
        clips: ['dyn-interest-intro', ...numClips, unitClip],
        en: `Your interest is ${words} ${unitEn}.`,
        zh: `你的可领利息是 ${amount} 个星光币。`,
      };
    case 'earned_interest':
      return {
        clips: ['dyn-earned-intro', ...numClips, unitClip, 'dyn-in-interest'],
        en: `You've earned ${words} ${unitEn} in interest.`,
        zh: `你赚到了 ${amount} 个星光币利息。`,
      };
    case 'balance':
      return {
        clips: ['dyn-balance-intro', ...numClips, unitClip],
        en: `Your bank savings are ${words} ${unitEn}.`,
        zh: `你的银行储蓄本金共有 ${amount} 个星光币。`,
      };
    case 'allowance':
      return {
        clips: ['dyn-allowance-intro', ...numClips, unitClip],
        en: `Here is your daily pocket money of ${words} ${unitEn}.`,
        zh: `这是今天的 ${amount} 个星光币零花钱。`,
      };
    default:
      return {
        clips: ['dyn-have-intro', ...numClips, unitClip],
        en: `I have ${words} ${unitEn}.`,
        zh: `我有 ${amount} 个星光币。`,
      };
  }
}

/** 银行叫号动态语音计划 */
export function planQueueCallSpeech(ticketNum, variant = 'please') {
  const n = Math.max(1, Math.min(999, Math.floor(ticketNum)));
  const words = numberToEnglishWords(n);
  if (variant === 'turn') {
    return {
      clips: ['dyn-queue-turn-intro', ...numberToClipIds(n), 'dyn-queue-turn-end'],
      en: `It's number ${words} now, please come to the counter.`,
      zh: `现在轮到 ${n} 号，请到柜台办理。`,
    };
  }
  return {
    clips: ['dyn-number-intro', ...numberToClipIds(n), 'fr-wish-please-dot'],
    en: `Number ${words}, please.`,
    zh: `请 ${n} 号顾客到柜台。`,
  };
}
