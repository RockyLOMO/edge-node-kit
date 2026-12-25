/**
 * 运行时的拼句规则（src/core/voice/planner.mjs）：一段英文不在目录里时，按规则用片段拼出来。
 * 纯 ESM，只 import 同目录的纯模块。
 */
import { normalizeText } from './text.mjs';
import { REWARD_PREFIXES } from './tables.mjs';

/** 片段规则里出现的数字：0..100，不带前导零 */
const NUM = '(0|[1-9]\\d{0,2})';
const inRange = (digits) => {
  const n = Number(digits);
  return n >= 0 && n <= 100 ? n : null;
};
const escapeRe = (text) => normalizeText(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const REWARD_PREFIX_RE = REWARD_PREFIXES.map(escapeRe).join('|');
/** 一组候选名字拼成正则里的「或」：长的排前面，免得短的名字先匹配上把后面截断 */
const altOf = (texts) => {
  const list = [...new Set(texts.map((text) => normalizeText(text)).filter(Boolean))].sort((a, b) => (b.length - a.length) || (a < b ? -1 : a > b ? 1 : 0));
  return list.map(escapeRe).join('|');
};

/**
 * 只用到数字和句框的规则（都锚定在整段规范化文本上，只用目录里真实存在的片段 id）。
 * 数字超出 0..100、带前导零、或者句子里有别的东西时都不匹配，交给系统 TTS。
 */
const FRAGMENT_RULES = [
  // 点击物件复用已录制的短句框和独立物品名。只接受目录中的名词，任一片段缺失整句拒绝。
  {
    re: /^look at my ([^.!?]+)!$/,
    build: (m, catalog) => {
      const item = catalog.sentenceByText.get(m[1]);
      return item ? ['fr-wish-look-at-my', item.id] : null;
    },
  },
  {
    re: /^you found it! ([^.!?]+)\.$/,
    build: (m, catalog) => {
      const item = catalog.sentenceByText.get(m[1]);
      return item ? ['you-found-it', item.id] : null;
    },
  },
  {
    // What is 12 plus 3?  /  What is 20 minus 5?
    re: new RegExp(`^what is ${NUM} (plus|minus) ${NUM}\\?$`),
    build: (m) => {
      const a = inRange(m[1]);
      const b = inRange(m[3]);
      if (a === null || b === null) return null;
      return ['fr-what-is', `num-${a}`, m[2] === 'plus' ? 'op-plus' : 'op-minus', `num-${b}-q`];
    },
  },
  {
    // You earned 6 coins.
    re: new RegExp(`^you earned ${NUM} coins\\.$`),
    build: (m) => {
      const n = inRange(m[1]);
      return n === null ? null : ['fr-you-earned', `num-${n}`, 'fr-coins'];
    },
  },
  {
    // Task complete! You earned 6 coins.（奖励弹窗：标题 + 星星币）
    re: new RegExp(`^(${REWARD_PREFIX_RE}) you earned ${NUM} coins\\.$`),
    build: (m, catalog) => {
      const n = inRange(m[2]);
      if (n === null) return null;
      const prefix = catalog.sentenceByText.get(m[1]);
      return prefix ? [prefix.id, 'fr-you-earned', `num-${n}`, 'fr-coins'] : null;
    },
  },
];

/**
 * 美妆间多件心愿用的表：salon.mjs 登记好句框和「冠词 + 物品名」片段，把物品名单留给这里（voice/shared.wish），
 * 等全部登记完再按内容解析成片段 id——这样 salon.mjs 不必排在登记物品名的模块后面。
 */
function wishTable(catalog) {
  const source = catalog.shared.wish;
  const wish = { items: [], units: [], bare: new Map(), plain: new Map(), comma: new Map(), bang: new Map(), bangBare: new Map(), ask: new Map(), frames: source.frames };
  for (const piece of source.items) {
    const bareNorm = normalizeText(piece.en);
    const unitNorm = normalizeText(piece.unit);
    // 物品那一条（词表 / 物品名）由内容模块登记；这里按内容找到它
    const bare = catalog.sentenceByText.get(bareNorm);
    if (!bare) throw new Error(`voice-catalog: 多件心愿用到的物品名不在目录里：${piece.en}`);
    wish.items.push(piece.en);
    wish.units.push(piece.unit);
    wish.bare.set(bareNorm, bare.id);
    wish.plain.set(unitNorm, piece.plain ?? bare.id);
    wish.comma.set(unitNorm, piece.comma);
    if (piece.bangBare) {
      wish.bangBare.set(bareNorm, piece.bangBare);
      wish.ask.set(bareNorm, piece.ask);
    }
    if (piece.bang) wish.bang.set(unitNorm, piece.bang);
    else if (piece.bangBare) wish.bang.set(unitNorm, piece.bangBare);
  }
  return wish;
}

/** 甜品屋点单用的表：份数、句框，以及目录里有的甜品名和顶料名 */
function orderTable(catalog) {
  const source = catalog.shared.order;
  return {
    foods: source.foods.filter((en) => catalog.sentenceByText.has(normalizeText(en))),
    toppings: source.toppings.filter((en) => catalog.sentenceByText.has(normalizeText(en))),
    qty: source.qty,
    with: source.with,
    please: source.please,
  };
}

/**
 * 要用到内容（物品名、食谱名、顶料名）才能拼出来的片段规则：正则里的名字都是目录里真实存在的，
 * 所以规则是精确的——文本里出现任何别的词都不会匹配，也就不会拼出半句话。
 * 多件心愿：句型（core/english.ts 的 want2 / lookat / wouldlike / party / canhave / dress_party / want3 / party3）
 * 里写死的词做句框，物品槽用「冠词 + 物品名」（结尾标点跟着最后一件走）。
 */
/** 美容院打工三岗位 L1/L2/L3 学习提示表：句框、洗护动词和目录里确实存在的名词短语 */
function beautyTable(catalog) {
  const source = catalog.shared.beauty;
  if (!source) return null;
  const { frames, verbsMid, verbsEnd } = source;
  if (!Object.values(frames).every((id) => catalog.byId.has(id))) return null;
  const phrases = new Map();
  for (const rawPhrase of source.phrases) {
    const norm = normalizeText(rawPhrase);
    const hit = catalog.sentenceByText.get(norm) ?? catalog.fragmentByText.get(norm);
    if (hit) phrases.set(norm, hit.id);
  }
  if (!phrases.size) return null;
  return { frames, verbsMid, verbsEnd, phrases };
}

function beautyRulesFor(catalog) {
  const beauty = beautyTable(catalog);
  if (!beauty) return [];
  const f = beauty.frames;
  const verbMidAlt = altOf([...beauty.verbsMid.keys()]);
  const verbEndAlt = altOf([...beauty.verbsEnd.keys()]);
  const phraseAlt = altOf([...beauty.phrases.keys()]);
  return [
    {
      // Please wash my hair and blow-dry it.
      re: new RegExp(`^please (${verbMidAlt}) and (${verbEndAlt})$`),
      build: (m) => [f.please, beauty.verbsMid.get(m[1]), f.and, beauty.verbsEnd.get(m[2])],
    },
    {
      // Please wash my hair first, then condition it and blow-dry it.
      re: new RegExp(`^please (${verbMidAlt}) first, then (${verbMidAlt}) and (${verbEndAlt})$`),
      build: (m) => [f.please, beauty.verbsMid.get(m[1]), f.firstThen, beauty.verbsMid.get(m[2]), f.and, beauty.verbsEnd.get(m[3])],
    },
    {
      // I'd like a ponytail, please. / I want pink lips, please.
      re: new RegExp(`^(i'd like|i want) (${phraseAlt})(, please\\.|\\.)$`),
      build: (m) => [
        m[1] === "i'd like" ? f.idLike : f.iWant,
        beauty.phrases.get(m[2]),
        ...(m[3] === ', please.' ? [f.commaPlease] : []),
      ],
    },
    {
      // Please wash my hair first, then give me curly hair.
      re: new RegExp(`^please wash my hair first, then give me (${phraseAlt})\\.$`),
      build: (m) => [f.washFirstThenGive, beauty.phrases.get(m[1])],
    },
    {
      // I'd like curly hair and pink hair, please. / I'd like red lips and blue eyeshadow.
      re: new RegExp(`^i'd like (${phraseAlt}) and (${phraseAlt})(, please\\.|\\.)$`),
      build: (m) => [
        f.idLike,
        beauty.phrases.get(m[1]),
        f.and,
        beauty.phrases.get(m[2]),
        ...(m[3] === ', please.' ? [f.commaPlease] : []),
      ],
    },
    {
      // Please wash my hair first. Then give me curly hair and pink hair.
      re: new RegExp(`^please wash my hair first\\. then give me (${phraseAlt}) and (${phraseAlt})\\.$`),
      build: (m) => [f.washFirstDotThenGive, beauty.phrases.get(m[1]), f.and, beauty.phrases.get(m[2])],
    },
    {
      // I'd like pink lips, peach blush and gold eyeshadow, please.
      re: new RegExp(`^i'd like (${phraseAlt}), (${phraseAlt}) and (${phraseAlt})(, please\\.|\\.)$`),
      build: (m) => [
        f.idLike,
        beauty.phrases.get(m[1]),
        beauty.phrases.get(m[2]),
        f.and,
        beauty.phrases.get(m[3]),
        ...(m[4] === ', please.' ? [f.commaPlease] : []),
      ],
    },
  ];
}

function fragmentRulesFor(catalog) {
  const rules = beautyRulesFor(catalog);
  // 只用了部分场景模块建出来的目录（比如测试里的空目录）没有这两张表：相应的拼句规则也就不存在
  if (!catalog.shared.wish || !catalog.shared.order) return rules;
  const wish = wishTable(catalog);
  const order = orderTable(catalog);
  catalog.wish = wish;
  catalog.order = order;
  const itemAlt = altOf(wish.items);
  const unitAlt = altOf(wish.units);
  const foodAlt = altOf(order.foods);
  const toppingAlt = altOf(order.toppings);
  const f = wish.frames;
  /** 一份甜品：「3 servings of strawberry cake with cream and a candle」——4 个捕获组 */
  const top = `(?:${toppingAlt})`;
  const orderUnit = `([1-9]) (serving|servings) of (${foodAlt})((?: with ${top}(?: and ${top})*)?)`;
  return [
    ...rules,
    // ── 美妆间：两件 ──
    {
      // Please give me a pink dress and a gold crown!
      re: new RegExp(`^please give me (${unitAlt}) and (${unitAlt})!$`),
      build: (m) => [f.giveMe, wish.plain.get(m[1]), f.and, wish.bang.get(m[2])],
    },
    {
      // Look at my pink dress and my gold crown!（两个空都不带冠词）
      re: new RegExp(`^look at my (${itemAlt}) and my (${itemAlt})!$`),
      build: (m) => [f.lookAtMy, wish.bare.get(m[1]), f.andMy, wish.bangBare.get(m[2])],
    },
    {
      // I would like a pink dress and a gold crown, please.
      re: new RegExp(`^i would like (${unitAlt}) and (${unitAlt}), please\\.$`),
      build: (m) => [f.wouldLike, wish.plain.get(m[1]), f.and, wish.comma.get(m[2]), f.pleaseDot],
    },
    {
      // Put on a pink dress and a gold crown for the party!（两个空都不带冠词）
      re: new RegExp(`^put on (${itemAlt}) and (${itemAlt}) for the party!$`),
      build: (m) => [f.putOn, wish.bare.get(m[1]), f.and, wish.bare.get(m[2]), f.forTheParty],
    },
    {
      // Can I have a pink dress and a gold crown?（两个空都不带冠词）
      re: new RegExp(`^can i have (${itemAlt}) and (${itemAlt})\\?$`),
      build: (m) => [f.canIHave, wish.bare.get(m[1]), f.and, wish.ask.get(m[2])],
    },
    {
      // I want a pink dress and a gold crown for the garden party!
      re: new RegExp(`^i want (${unitAlt}) and (${unitAlt}) for the garden party!$`),
      build: (m) => [f.iWant, wish.plain.get(m[1]), f.and, wish.plain.get(m[2]), f.forTheGardenParty],
    },
    // ── 美妆间：三件 ──
    {
      // Please give me a pink dress, a gold crown and a pink bow!
      re: new RegExp(`^please give me (${unitAlt}), (${unitAlt}) and (${unitAlt})!$`),
      build: (m) => [f.giveMe, wish.comma.get(m[1]), wish.plain.get(m[2]), f.and, wish.bang.get(m[3])],
    },
    {
      // For the party I want a pink dress, a gold crown and a pink bow!
      re: new RegExp(`^for the party i want (${unitAlt}), (${unitAlt}) and (${unitAlt})!$`),
      build: (m) => [f.partyIWant, wish.comma.get(m[1]), wish.plain.get(m[2]), f.and, wish.bang.get(m[3])],
    },
    // ── 甜品屋：一到三份，每份 1–9 份、可加顶料 ──
    {
      // Can I have 1 serving of strawberry cake and 2 servings of waffle, please?
      re: new RegExp(`^can i have ${orderUnit}(?: and ${orderUnit})?(?: and ${orderUnit})?, please\\?$`),
      build: (m) => {
        const ids = [f.canIHave];
        for (let k = 0; k < 3; k++) {
          const at = 1 + k * 4;
          const qty = m[at];
          if (qty === undefined) break;
          // 「1 servings」这种读起来是错的：语法不对就不给计划，交给系统 TTS
          if (m[at + 1] !== (qty === '1' ? 'serving' : 'servings')) return null;
          if (k > 0) ids.push(f.and);
          const unit = order.qty.get(qty);
          const food = catalog.sentenceByText.get(m[at + 2]);
          if (!unit || !food) return null;
          ids.push(unit, food.id);
          const tops = m[at + 3];
          if (tops) {
            ids.push(order.with);
            const names = tops.slice(' with '.length).split(' and ');
            for (let i = 0; i < names.length; i++) {
              if (i) ids.push(f.and);
              const topping = catalog.sentenceByText.get(names[i]);
              if (!topping) return null;
              ids.push(topping.id);
            }
          }
        }
        ids.push(order.please);
        return ids;
      },
    },
  ];
}

/** 建出 plan(text)：这段文本要播哪些片段（按顺序）；没有计划就返回 null，调用方退回系统 TTS。整句优先，其次才是拼句 */
export function createPlanner(catalog) {
  const rules = [...FRAGMENT_RULES, ...fragmentRulesFor(catalog)];
  return (text) => {
    const norm = normalizeText(text);
    if (!norm) return null;
    const sentence = catalog.sentenceByText.get(norm);
    if (sentence) return [sentence.id];
    for (const rule of rules) {
      const match = rule.re.exec(norm);
      if (!match) continue;
      const ids = rule.build(match, catalog);
      // 规则只允许用目录里真实存在的片段；有一个不存在就整句放弃，不播一半
      if (ids && ids.every((id) => catalog.byId.has(id))) return ids;
    }
    return null;
  };
}
