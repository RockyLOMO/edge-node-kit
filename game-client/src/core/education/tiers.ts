/**
 * 难度星级（P1）：三档各自的数学出题范围、名字和奖励。
 * 场景只负责显示和让孩子选档位；「这一档出什么题」写在这里，「发多少星星币」写在 economy.json 的 tierRewards 里。
 *
 *   ★ 轻松单    1 个目标            20 以内数一数、简单凑十加、10 元内找零、10 以内比一比 / 减一减（盘子数学）
 *   ★★ 进阶单   2 个目标            20 元 / 50 元找零、百以内加法、表内乘法（2–6）、规律花束、整点 / 半点（钟面）
 *   ★★★ 派对大单 3 个目标（或更多活）  乘法大单（2–9）、平均分、图形分类、厘米测量、规律花束、几时几分（钟面）
 *
 * 43 号 H21：盘子数学（compare / sub）、规律（pattern）、钟面（time）四个模板按权重接进订单难度池。
 * 它们只在家长课程范围为「两个年级都学」时出现（一年级的范围里没有钟面，二年级的范围里没有盘子数学）；
 * 星级和奖励不变。
 */
import type { Content } from '../content';
import type { MathTemplateId, RewardRange, SettingsRecord, Tier } from '../types';
import { CASHIER_MATH_TEMPLATE_IDS } from '../types';
import { templatesForCurriculum } from './learning';

export interface TierMath {
  /** 这一档会出到的数学模板和各自的权重 */
  weights: Partial<Record<MathTemplateId, number>>;
  /** 难度档的下限：比如三星单的乘法一律是 2–9 的大单 */
  floor: Partial<Record<MathTemplateId, number>>;
  /** 难度档的上限：比如一星单的凑十加不超过 15 */
  cap: Partial<Record<MathTemplateId, number>>;
}

export const TIER_MATH: Record<Tier, TierMath> = {
  1: { weights: { add20: 3, change: 3, count: 2, compare: 2, sub: 1 }, floor: {}, cap: { add20: 0, change: 0, count: 0, compare: 0, sub: 0 } },
  2: { weights: { change: 3, add100: 3, mul: 2, pattern: 2, time: 1 }, floor: { change: 1 }, cap: { add100: 1, mul: 1, pattern: 1, time: 1 } },
  3: { weights: { mul: 3, share: 2, shape: 2, measure: 2, pattern: 1, time: 2 }, floor: { mul: 2, share: 2, time: 2 }, cap: {} },
};

export const TIER_NAME: Record<Tier, string> = { 1: '轻松单', 2: '进阶单', 3: '派对大单' };

export const tierStars = (tier: Tier): string => '★'.repeat(tier);
export const tierLabel = (tier: Tier): string => `${tierStars(tier)} ${TIER_NAME[tier]}`;

export function isTier(value: unknown): value is Tier {
  return value === 1 || value === 2 || value === 3;
}

/** 一个任务模板的难度星级；没写的按 1 星算 */
export function tierOf(content: Content, templateId: string): Tier {
  const tier = content.templates.get(templateId)?.tier;
  return isTier(tier) ? tier : 1;
}

export function tierReward(content: Content, tier: Tier): RewardRange {
  return content.raw.economy.tierRewards[tier];
}

/** 「5–8 币」「6 币」 */
export function rewardText(range: RewardRange): string {
  return range.coins[0] === range.coins[1] ? `${range.coins[0]} 币` : `${range.coins[0]}–${range.coins[1]} 币`;
}

/** 这一档里，按家长设置的课程范围筛出来的数学模板和权重 */
export function tierPool(tier: Tier, curriculum: SettingsRecord['curriculum']): Array<[MathTemplateId, number]> {
  const allowed = templatesForCurriculum(curriculum);
  const pool = (Object.entries(TIER_MATH[tier].weights) as Array<[MathTemplateId, number]>).filter(([id, weight]) => weight > 0 && allowed.includes(id));
  // 家长选的范围和这一档完全没有交集时（现在的内容不会出现），退回到课程范围内能出的题
  return pool.length ? pool : allowed.filter((id) => id !== 'count' && CASHIER_MATH_TEMPLATE_IDS.includes(id)).map((id) => [id, 1] as [MathTemplateId, number]);
}

/** 孩子当前的难度档，限制在这一档模板允许的范围里 */
export function tierLevel(tier: Tier, templateId: MathTemplateId, level: number): number {
  const { floor, cap } = TIER_MATH[tier];
  let out = Math.max(0, Math.min(2, Math.trunc(level) || 0));
  if (floor[templateId] !== undefined) out = Math.max(out, floor[templateId]!);
  if (cap[templateId] !== undefined) out = Math.min(out, cap[templateId]!);
  return Math.max(0, Math.min(2, out));
}
