/**
 * 数学任务模板：生成、校验、提示数据。
 * 生成器保证：数值在范围内、减法非负、平均分能整除、找零可用 1/5/10/20/50 元组合出来、
 * 图形演示里的数量与题目一致。全部为整数运算，不出现浮点误差。
 * P1 新增两个模板（对口苏教版一、二年级「认识图形」「厘米和米」）：
 * - shape：图形分类数一数（长方形、正方形、三角形、圆形），难度 2 数两种图形的和；
 * - measure：用直尺量丝带，6–18 厘米，难度 2 从不是 0 的刻度开始量。
 */
import type { MathInput, MathTemplateId, MathTask, MathTopic, ShapeKind } from '../types';
import { SHAPE_KINDS } from '../types';
import type { Rng } from '../rng';
import { bouquetSequence, plateMathAnswer, plateMathRound, type PlateMathKind } from './playActivities';
import type { Tier } from '../types';
import { clockFaceText } from '../voice/clock.mjs';

export const DENOMINATIONS = [1, 5, 10, 20, 50] as const;
const MAX_ANSWER = 99;

export interface MathContext {
  /** 订单里的商品名（用于把题目和真实订单对上） */
  names?: string[];
  /** 订单里的单价 */
  prices?: number[];
  /** 订单数量（乘法题） */
  qty?: number;
}

export function clampLevel(level: number): number {
  return Math.max(0, Math.min(2, Math.trunc(level) || 0));
}

/** 给定面额能否恰好凑出 amount（完全背包可行性） */
export function canMakeAmount(amount: number): boolean {
  if (!Number.isInteger(amount) || amount < 0) return false;
  const reach = new Array<boolean>(amount + 1).fill(false);
  reach[0] = true;
  for (let s = 1; s <= amount; s++) {
    for (const d of DENOMINATIONS) {
      if (d <= s && reach[s - d]) {
        reach[s] = true;
        break;
      }
    }
  }
  return reach[amount];
}

const TOPIC_OF: Record<MathTemplateId, MathTopic> = {
  add20: 'add',
  change: 'sub',
  mul: 'mul',
  share: 'div',
  count: 'count',
  add100: 'add',
  shape: 'shape',
  measure: 'measure',
  compare: 'compare',
  sub: 'sub',
  pattern: 'pattern',
  time: 'time',
};
const LABEL_OF: Record<MathTemplateId, string> = {
  add20: '20 以内进位加法（凑十法）',
  change: '人民币找零',
  mul: '表内乘法',
  share: '平均分',
  count: '20 以内数一数',
  add100: '百以内加法',
  shape: '认识图形（分类数一数）',
  measure: '厘米测量（用直尺量）',
  compare: '比较数量',
  sub: '分餐减法',
  pattern: '花束规律',
  time: '认识钟面',
};

/** 模板的中文知识点名称（报告里用） */
export function mathLabel(templateId: string): string {
  return LABEL_OF[templateId as MathTemplateId] ?? templateId;
}

export const SHAPE_ZH: Record<ShapeKind, string> = { rectangle: '长方形', square: '正方形', triangle: '三角形', circle: '圆形' };
/** 直尺最长到多少厘米 */
export const RULER_MAX = 20;

function totalLabel(a: string, b: string, p1: number, p2: number): string {
  return `${a} ${p1} 元，${b} ${p2} 元，一共需要多少元？`;
}

function pickPair(
  rng: Rng,
  prices: number[] | undefined,
  range: [number, number, number, number],
  ok: (a: number, b: number) => boolean,
): [number, number] {
  const [aMin, aMax, bMin, bMax] = range;
  if (prices && prices.length >= 2 && ok(prices[0], prices[1])) return [prices[0], prices[1]];
  for (let i = 0; i < 200; i++) {
    const a = rng.int(aMin, aMax);
    const b = rng.int(bMin, bMax);
    if (ok(a, b)) return [a, b];
  }
  throw new Error('MATH_GEN_NO_PAIR');
}

function genAdd20(rng: Rng, level: number, ctx: MathContext): MathTask {
  const hi = [15, 18, 20][level];
  const [p1, p2] = pickPair(rng, ctx.prices, [5, 9, 5, 9], (a, b) => a + b > 10 && a + b <= hi);
  const a = Math.max(p1, p2);
  const b = Math.min(p1, p2);
  const need = 10 - a;
  const rem = b - need;
  const names = ctx.names ?? [];
  const n1 = names[0] ?? '草莓蛋糕';
  const n2 = names[1] ?? '珍珠奶茶';
  const question = `${n1} ${p1} 元 + ${n2} ${p2} 元，一共需要多少元？`;
  return {
    templateId: 'add20',
    level,
    topic: 'add',
    label: LABEL_OF.add20,
    question,
    speech: `${n1}${p1}元，${n2}${p2}元，一共多少钱呢？`,
    answer: p1 + p2,
    answerLabel: '一共需要',
    input: ['money', 'keypad'],
    hint: { kind: 'make10', a, b, need, rem },
  };
}

function genChange(rng: Rng, level: number, ctx: MathContext): MathTask {
  const [lo, hi] = [
    [4, 9],
    [11, 18],
    [21, 45],
  ][level];
  const paidFor = (t: number): number => (t <= 9 ? 10 : t <= 19 ? 20 : t <= 49 ? 50 : 0);
  const ctxTotal = ctx.prices?.reduce((s, p) => s + p, 0) ?? 0;
  const useCtx = !!ctx.prices?.length && ctxTotal >= lo && ctxTotal <= hi && paidFor(ctxTotal) > 0;
  const total = useCtx ? ctxTotal : rng.int(lo, hi);
  const paid = paidFor(total);
  const change = paid - total;
  const names = ctx.names ?? [];
  const prices = ctx.prices ?? [];
  const multi = useCtx && names.length === prices.length && prices.length > 1;
  const what = multi
    ? names.map((n, i) => `${n} ${prices[i]} 元`).join(' + ')
    : `${useCtx ? names[0] ?? '甜品' : '甜品'} ${total} 元`;
  const question = `${what}，客人付了 ${paid} 元，应该找零多少元？`;
  return {
    templateId: 'change',
    level,
    topic: 'sub',
    label: LABEL_OF.change,
    question,
    speech: `一共${total}元，客人付了${paid}元，应该找零多少呢？`,
    answer: change,
    answerLabel: '应该找零',
    input: ['money', 'keypad'],
    hint: { kind: 'change', paid, total, change },
  };
}

function genMul(rng: Rng, level: number, ctx: MathContext): MathTask {
  const [qmin, qmax, umax] = [
    [2, 3, 4],
    [2, 5, 6],
    [2, 9, 9],
  ][level];
  const fromOrder = ctx.prices?.[0] ?? 0;
  const unit = fromOrder >= 2 && fromOrder <= umax ? fromOrder : rng.int(2, umax);
  const qty = ctx.qty && ctx.qty >= qmin && ctx.qty <= qmax ? ctx.qty : rng.int(qmin, qmax);
  const name = ctx.names?.[0] ?? '马卡龙';
  return {
    templateId: 'mul',
    level,
    topic: 'mul',
    label: LABEL_OF.mul,
    question: `${qty} 份${name}，每份 ${unit} 元，一共需要多少元？`,
    speech: `${qty}份${name}，每份${unit}元，一共多少钱呢？`,
    answer: qty * unit,
    answerLabel: '一共需要',
    input: ['money', 'keypad'],
    hint: { kind: 'mul', qty, unit },
  };
}

function genShare(rng: Rng, level: number): MathTask {
  const [kmin, kmax, qmin, qmax] = [
    [2, 3, 1, 3],
    [2, 4, 2, 5],
    [3, 6, 3, 9],
  ][level];
  const groups = rng.int(kmin, kmax);
  const each = rng.int(qmin, qmax);
  const total = groups * each;
  return {
    templateId: 'share',
    level,
    topic: 'div',
    label: LABEL_OF.share,
    question: `把 ${total} 颗糖果平均分给 ${groups} 只小猫，每只小猫分到几颗？`,
    speech: `${total}颗糖果，平均分给${groups}只小猫，每只分到几颗呢？`,
    answer: each,
    answerLabel: '每只分到',
    input: ['keypad'],
    hint: { kind: 'share', total, groups, each },
  };
}

function genCount(rng: Rng, level: number): MathTask {
  const hi = [12, 15, 18][level];
  const have = rng.int(5, 9);
  const need = rng.int(Math.max(have + 3, 11), hi);
  const add = need - have;
  const question = `盘子里已经有 ${have} 颗草莓，做蛋糕需要 ${need} 颗，还要再放几颗？`;
  return {
    templateId: 'count',
    level,
    topic: 'count',
    label: LABEL_OF.count,
    question,
    speech: `盘子里有${have}颗草莓，一共需要${need}颗，还要再放几颗呢？`,
    answer: add,
    answerLabel: '还要再放',
    input: ['objects', 'keypad'],
    hint: { kind: 'count', have, need, add },
  };
}

function genAdd100(rng: Rng, level: number, ctx: MathContext): MathTask {
  const noCarry = level === 0;
  const ok = (a: number, b: number) =>
    a >= 10 && b >= 10 && a <= 49 && b <= 49 && a + b <= 98 && (!noCarry || (a % 10) + (b % 10) < 10);
  const [p1, p2] = pickPair(rng, ctx.prices, [10, 49, 10, 49], ok);
  const names = ctx.names ?? [];
  const n1 = names[0] ?? '发卡';
  const n2 = names[1] ?? '手链';
  const question = totalLabel(n1, n2, p1, p2);
  return {
    templateId: 'add100',
    level,
    topic: 'add',
    label: LABEL_OF.add100,
    question,
    speech: `${n1}${p1}元，${n2}${p2}元，一共多少钱呢？`,
    answer: p1 + p2,
    answerLabel: '一共需要',
    input: ['money', 'keypad'],
    hint: { kind: 'add100', a: p1, b: p2 },
  };
}

/** 把 total 拆成四种图形各自的数量，每种至少 least 个 */
function splitShapes(rng: Rng, total: number, least: number): Record<ShapeKind, number> {
  const counts = { rectangle: least, square: least, triangle: least, circle: least } as Record<ShapeKind, number>;
  for (let i = counts.rectangle + counts.square + counts.triangle + counts.circle; i < total; i++) counts[rng.pick(SHAPE_KINDS)] += 1;
  return counts;
}

/**
 * 图形分类数一数：难度 0 有 6–10 个图形，难度 1 有 11–18 个，难度 2 问两种图形一共有几个（和不小于 10）。
 * 四种图形都有，数量各不相同也不固定；难度 2 里两种的和凑不到 10 时，从别的图形那里挪几个过来。
 */
function genShape(rng: Rng, level: number): MathTask {
  const total = level === 0 ? rng.int(6, 10) : level === 1 ? rng.int(11, 18) : rng.int(14, 18);
  const counts = splitShapes(rng, total, level === 0 ? 1 : 2);
  let ask: ShapeKind[] = [rng.pick(SHAPE_KINDS)];
  if (level === 2) {
    const others = rng.shuffle(SHAPE_KINDS.filter((kind) => kind !== ask[0]));
    const partner = others.find((kind) => counts[kind] + counts[ask[0]] >= 10) ?? others.sort((a, b) => counts[b] - counts[a])[0];
    ask = rng.chance(0.5) ? [ask[0], partner] : [partner, ask[0]];
    while (counts[ask[0]] + counts[ask[1]] < 10) {
      const donor = SHAPE_KINDS.find((kind) => !ask.includes(kind) && counts[kind] > 2);
      if (!donor) break;
      counts[donor] -= 1;
      counts[ask[rng.int(0, 1)]] += 1;
    }
  } else {
    // 要数的那一种至少有 2 块：只有 1 块就不值得数了。不够的话从最多的那一种那里挪一块过来
    const biggest = SHAPE_KINDS.filter((kind) => kind !== ask[0]).sort((a, b) => counts[b] - counts[a])[0];
    if (counts[ask[0]] < 2) {
      counts[biggest] -= 1;
      counts[ask[0]] += 1;
    }
  }
  const answer = ask.reduce((n, kind) => n + counts[kind], 0);
  const names = ask.map((kind) => SHAPE_ZH[kind]);
  const both = names.length === 2 ? `${names[0]}和${names[1]}一共有` : `${names[0]}有`;
  return {
    templateId: 'shape',
    level,
    topic: 'shape',
    label: LABEL_OF.shape,
    question: `烤盘上的图形小饼干里，${both}几块？`,
    speech: `烤盘上的图形小饼干里，${both}几块呢？`,
    answer,
    answerLabel: both,
    input: ['shapes', 'keypad'],
    unit: '块',
    hint: { kind: 'shape', shapes: rng.shuffle(SHAPE_KINDS.flatMap((kind) => Array(counts[kind]).fill(kind))), ask, counts },
  };
}

/** 厘米测量：难度 0 量 6–12 厘米，难度 1 量 10–18 厘米，都从 0 刻度开始；难度 2 从 2–5 的刻度开始量 8–16 厘米（尺子断了） */
function genMeasure(rng: Rng, level: number): MathTask {
  const start = level === 2 ? rng.int(2, 5) : 0;
  const length = level === 0 ? rng.int(6, 12) : level === 1 ? rng.int(10, 18) : rng.int(8, Math.min(16, RULER_MAX - start));
  const end = start + length;
  return {
    templateId: 'measure',
    level,
    topic: 'measure',
    label: LABEL_OF.measure,
    question: '给礼盒系上一根丝带，用直尺量一量：这根丝带长多少厘米？',
    speech: '用直尺量一量，这根丝带长多少厘米呢？',
    answer: length,
    answerLabel: '丝带长',
    input: ['ruler', 'keypad'],
    unit: '厘米',
    hint: { kind: 'measure', start, end, length },
  };
}

/**
 * 生成一道题；level 会被限制在 0–2。
 * 43 号 H21：这四个活动模板现在也会进收银台，所以各自写明作答方式（原来是空数组，收银台读 input[0] 会读不到）：
 * 钟面题从几张钟面里选（clocks），规律题照着补花（flowers），盘子数学用两盘点心（plates）。
 */
function genActivity(templateId: 'compare' | 'sub' | 'pattern' | 'time', rng: Rng, level: number): MathTask {
  const tier = (level + 1) as Tier;
  const input: MathInput[] = templateId === 'time' ? ['clocks'] : templateId === 'pattern' ? ['flowers'] : ['plates'];
  const common = { templateId, level, topic: TOPIC_OF[templateId], label: LABEL_OF[templateId], input };
  if (templateId === 'time') {
    const hour = rng.int(1, 12);
    const minute = level === 0 ? 0 : level === 1 ? rng.pick([0, 30]) : rng.pick([5, 10, 15, 20, 25, 35, 40, 45, 50, 55]);
    const question = '哪张钟面表示这个时间？';
    return { ...common, question, speech: question, answer: (hour % 12) * 60 + minute, answerLabel: '时刻', hint: { kind: 'time', hour, minute } };
  }
  if (templateId === 'pattern') {
    const { target, cue } = bouquetSequence(tier, rng);
    const question = '照着前面的花，继续摆出规律。';
    return { ...common, question, speech: question, answer: target.length - cue, answerLabel: '还缺几朵', hint: { kind: 'pattern', flowers: target, cue } };
  }
  const counts = plateMathRound(templateId, tier, rng);
  const question = templateId === 'compare' ? '哪盘更多，还是一样多？' : `分走 ${counts[1]} 份后还剩多少份？`;
  return { ...common, question, speech: question, answer: activityPlateAnswer(templateId, counts), answerLabel: templateId === 'compare' ? '比较结果' : '剩余', hint: { kind: templateId, counts } };
}

function activityPlateAnswer(kind: PlateMathKind, counts: [number, number]): number {
  const answer = plateMathAnswer(kind, counts);
  return kind === 'compare' ? answer + 1 : answer;
}

/** 收银台念的英文题干（43 号 H18：收银台和内容审计共用这一份，不在界面里另抄一遍） */
export function cashierInstruction(task: MathTask): string {
  const hint = task.hint;
  switch (hint.kind) {
    case 'change': return `The customer paid ${hint.paid}. The price is ${hint.total}. How much change?`;
    case 'share': return `Share ${hint.total} treats among ${hint.groups} friends. How many does each friend get?`;
    case 'count': return `You have ${hint.have} treats. You need ${hint.need}. How many more?`;
    case 'add100': case 'make10': return `What is ${hint.a} plus ${hint.b}?`;
    case 'mul': return `There are ${hint.qty} treats. Each costs ${hint.unit} coins. How much altogether?`;
    case 'shape': return `Count the ${hint.ask.join(' and ')} shapes.`;
    case 'measure': return 'How many centimeters long is the ribbon?';
    // 盘子数学、钟面这两句和「数一数盘子」「茶会时间」里念的是同一句（语音目录里已经登记）
    case 'compare': return 'Which plate has more, or are they the same?';
    case 'sub': return `What is ${hint.counts[0]} minus ${hint.counts[1]}?`;
    case 'pattern': return 'Look at the flower pattern. What comes next?';
    case 'time': return `Which clock shows ${clockFaceText(task.answer)}?`;
  }
}

export function generateMathTask(templateId: MathTemplateId, rng: Rng, level: number, ctx: MathContext = {}): MathTask {
  const lv = clampLevel(level);
  switch (templateId) {
    case 'add20':
      return genAdd20(rng, lv, ctx);
    case 'change':
      return genChange(rng, lv, ctx);
    case 'mul':
      return genMul(rng, lv, ctx);
    case 'share':
      return genShare(rng, lv);
    case 'count':
      return genCount(rng, lv);
    case 'add100':
      return genAdd100(rng, lv, ctx);
    case 'shape':
      return genShape(rng, lv);
    case 'measure':
      return genMeasure(rng, lv);
    case 'compare':
    case 'sub':
    case 'pattern':
    case 'time':
      return genActivity(templateId, rng, lv);
  }
}

/** 校验一道题是否合法；返回问题列表（空数组表示合法） */
export function validateMathTask(task: MathTask): string[] {
  const errors: string[] = [];
  const bad = (m: string) => errors.push(m);
  const { answer, hint } = task;
  if (!Number.isInteger(answer) || answer < 0) bad('答案必须是非负整数');
  if (answer > (task.templateId === 'time' ? 719 : MAX_ANSWER)) bad('答案超出范围');
  if (!Number.isInteger(task.level) || task.level < 0 || task.level > 2) bad('难度档无效');
  if (TOPIC_OF[task.templateId] !== task.topic) bad('知识点与模板不符');
  if (task.input.includes('money') && !canMakeAmount(answer)) bad('面额无法凑出答案');

  switch (hint.kind) {
    case 'make10': {
      const { a, b, need, rem } = hint;
      if (a + b !== answer || need !== 10 - a || rem !== b - need) bad('凑十法数据不一致');
      if (!(a < 10 && b < 10 && a + b > 10 && a + b <= 20 && rem >= 1)) bad('凑十法数据超出范围');
      if (task.level === 0 && a + b > 15) bad('难度 0 的和过大');
      if (task.level === 1 && a + b > 18) bad('难度 1 的和过大');
      break;
    }
    case 'change': {
      const { paid, total, change } = hint;
      if (paid - total !== change || change !== answer) bad('找零数据不一致');
      if (change <= 0) bad('找零必须大于 0');
      if (!(DENOMINATIONS as readonly number[]).includes(paid)) bad('付的钱不是可用面额');
      if (!canMakeAmount(total)) bad('商品总价无法用面额凑出');
      const [lo, hi] = [
        [4, 9],
        [11, 18],
        [21, 45],
      ][task.level];
      if (total < lo || total > hi) bad('找零总价超出难度范围');
      break;
    }
    case 'mul': {
      const { qty, unit } = hint;
      if (qty * unit !== answer) bad('乘法数据不一致');
      if (qty < 2 || unit < 2 || unit > 9 || answer > 81) bad('乘法数据超出范围');
      if (task.level === 0 && (qty > 3 || unit > 4)) bad('难度 0 的乘法过大');
      if (task.level === 1 && (qty > 5 || unit > 6)) bad('难度 1 的乘法过大');
      break;
    }
    case 'share': {
      const { total, groups, each } = hint;
      if (total % groups !== 0 || total / groups !== each || each !== answer) bad('平均分数据不一致');
      if (groups < 2 || each < 1 || each > 9 || total > 54) bad('平均分数据超出范围');
      break;
    }
    case 'count': {
      const { have, need, add } = hint;
      if (have + add !== need || add !== answer) bad('数一数数据不一致');
      if (have < 1 || need > 20 || add < 1) bad('数一数数据超出范围');
      if (task.level === 0 && need > 12) bad('难度 0 的数量过大');
      if (task.level === 1 && need > 15) bad('难度 1 的数量过大');
      break;
    }
    case 'add100': {
      const { a, b } = hint;
      if (a + b !== answer || a < 10 || b < 10 || answer > 100) bad('百以内加法数据不一致');
      if (task.level === 0 && (a % 10) + (b % 10) >= 10) bad('难度 0 不应出现进位');
      break;
    }
    case 'shape': {
      const { shapes, ask, counts } = hint;
      for (const kind of SHAPE_KINDS) if (!Number.isInteger(counts[kind]) || counts[kind] < 0) bad(`图形数量必须是非负整数：${kind}`);
      const total = SHAPE_KINDS.reduce((n, kind) => n + counts[kind], 0);
      if (shapes.length !== total) bad('图形排列和数量不一致');
      if (shapes.some((kind) => !SHAPE_KINDS.includes(kind))) bad('出现了不认识的图形');
      if (ask.length < 1 || ask.length > 2 || new Set(ask).size !== ask.length || ask.some((kind) => !SHAPE_KINDS.includes(kind))) bad('要数的图形不对');
      if (ask.reduce((n, kind) => n + counts[kind], 0) !== answer) bad('图形分类数据不一致');
      if (task.level === 0 && (total < 6 || total > 10)) bad('难度 0 应有 6–10 个图形');
      if (task.level >= 1 && (total < 11 || total > 18)) bad('这一档应有 11–18 个图形');
      if ((task.level === 2) !== (ask.length === 2)) bad('只有难度 2 数两种图形');
      if (task.level === 2 && answer < 10) bad('难度 2 两种图形的和应不小于 10');
      if (task.level < 2 && counts[ask[0]] < 2) bad('要数的那一种图形至少要有 2 个');
      if (task.input.includes('money')) bad('图形题不该用纸币作答');
      break;
    }
    case 'measure': {
      const { start, end, length } = hint;
      if (end - start !== length || length !== answer) bad('测量数据不一致');
      if (length < 6 || length > 18 || start < 0 || end > RULER_MAX) bad('长度超出范围');
      if (task.level < 2 && start !== 0) bad('难度 0、1 应从 0 刻度开始量');
      if (task.level === 2 && start === 0) bad('难度 2 应从不是 0 的刻度开始量');
      if (task.level === 0 && length > 12) bad('难度 0 的丝带过长');
      if (task.level === 1 && length < 10) bad('难度 1 的丝带过短');
      if (task.input.includes('money')) bad('测量题不该用纸币作答');
      break;
    }
    case 'compare':
    case 'sub': {
      const max = task.level === 0 ? 10 : task.level === 1 ? 20 : hint.kind === 'compare' ? 39 : 99;
      if (hint.counts.some((count) => !Number.isInteger(count) || count < 1 || count > max)) bad('餐盘数量超出难度范围');
      if (answer !== activityPlateAnswer(hint.kind, hint.counts)) bad('餐盘数量与答案不一致');
      break;
    }
    case 'pattern': {
      const period = hint.flowers.findIndex((flower, index) => index > 0 && flower === hint.flowers[0]);
      const repeating = [1, 2, 3].some((size) => hint.flowers.every((flower, i) => flower === hint.flowers[i % size]));
      if (period < 1 || !repeating || hint.cue < 2 || hint.flowers.length - hint.cue !== answer || answer < 1 || hint.flowers.length > 6) bad('花束规律无效');
      break;
    }
    case 'time': {
      const { hour, minute } = hint;
      if (!Number.isInteger(hour) || hour < 1 || hour > 12 || answer !== (hour % 12) * 60 + minute || minute < 0 || minute > 55 || minute % 5 !== 0) bad('钟面时间无效');
      if ((task.level === 0 && minute !== 0) || (task.level === 1 && minute !== 0 && minute !== 30)) bad('钟面时间超出难度');
      break;
    }
  }
  return errors;
}
