/**
 * 散客订单快照（43 号 H11）：纯规则，甜品屋场景和规则核心共用这一份。
 *
 * - 订单先生成快照、落盘，再展示；刷新后恢复成同一单（同一张订单号、同一份甜品、同一道结账题）。
 * - 订单号就是完成时的 commandId：同一张单只发一次奖励，刷新不能刷收入。
 * - 最近做过的订单留签名（最多 5 条）；出新单时避开最近 3 条，候选都不行时稳定降级。
 */
import type { Content } from '../content';
import { hashSeed } from '../rng';
import type { ActiveOrder, MathTemplateId, WalkInOrderItem } from '../types';
import { MATH_TEMPLATE_IDS } from '../types';

export const MAX_RECENT_ORDER_SIGNATURES = 5;
/** 出新单时避开最近几条签名 */
export const RECENT_ORDER_AVOID = 3;
export const MAX_ORDER_ITEMS = 3;
/** 签名在存档里的长度上限（shared/save/save-schema.ts 的 recentOrderSignatures 每条最多 96 个字符） */
const MAX_SIGNATURE_LENGTH = 96;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 订单签名：结账练习 + 每份甜品的食谱、份数和顶料。签名相同 = 同一种订单（顾客是谁不算）。
 * 太长时改用稳定哈希，保证存得进存档。
 */
export function orderSignature(items: readonly WalkInOrderItem[], mathTemplate: MathTemplateId): string {
  const text = `${mathTemplate}|${items
    .map((item) => `${item.recipe}x${item.qty}${item.toppings.length ? `+${[...item.toppings].sort().join('.')}` : ''}`)
    .join(',')}`;
  return text.length <= MAX_SIGNATURE_LENGTH ? text : `${mathTemplate}|${hashSeed(text).toString(36)}`;
}

/** 订单号的格式（也是完成订单时的 commandId） */
export const isOrderId = (value: unknown): value is string => typeof value === 'string' && ID_RE.test(value);

/** 快照哪里不合法；合法返回 null。规则核心接单时用它，不合法的直接拒绝 */
export function walkInOrderProblem(order: ActiveOrder | null | undefined, content: Content): string | null {
  if (!order || typeof order !== 'object') return 'NO_ORDER';
  if (!isOrderId(order.orderId) || order.commandId !== order.orderId) return 'ORDER_ID';
  if (order.source !== 'walkin') return 'ORDER_SOURCE';
  if (typeof order.npcId !== 'string' || !content.npcs.has(order.npcId)) return 'ORDER_NPC';
  if (!Array.isArray(order.items) || !order.items.length || order.items.length > MAX_ORDER_ITEMS) return 'ORDER_ITEMS';
  for (const item of order.items) {
    if (!item || typeof item !== 'object') return 'ORDER_ITEM';
    if (!content.recipes.has(item.recipe)) return 'ORDER_RECIPE';
    if (!Number.isInteger(item.qty) || item.qty < 1 || item.qty > 9) return 'ORDER_QTY';
    if (!Array.isArray(item.toppings) || item.toppings.length > 8) return 'ORDER_TOPPINGS';
    if (new Set(item.toppings).size !== item.toppings.length) return 'ORDER_TOPPINGS';
    for (const topping of item.toppings) if (!content.raw.recipes.toppings.includes(topping)) return 'ORDER_TOPPINGS';
  }
  if (!(MATH_TEMPLATE_IDS as readonly string[]).includes(order.mathTemplate)) return 'ORDER_TEMPLATE';
  if (!Number.isInteger(order.seed) || order.seed < 0 || order.seed > 4_294_967_295) return 'ORDER_SEED';
  if (order.tier !== 1 && order.tier !== 2 && order.tier !== 3) return 'ORDER_TIER';
  if (!Number.isInteger(order.level) || order.level < 0 || order.level > 2) return 'ORDER_LEVEL';
  if (order.phase !== 'cook' && order.phase !== 'choose' && order.phase !== 'math') return 'ORDER_PHASE';
  if (!Number.isInteger(order.completedSteps) || order.completedSteps < 0 || order.completedSteps > order.items.length) return 'ORDER_STEPS';
  return null;
}

/** 只保留存档里认识的字段（防止读进来的快照带上多余字段，上传云端时被逐字段校验拒绝） */
export function cleanWalkInOrder(order: ActiveOrder): ActiveOrder {
  return {
    orderId: order.orderId,
    source: 'walkin',
    npcId: order.npcId,
    items: order.items.map((item) => ({ recipe: item.recipe, qty: item.qty, toppings: [...item.toppings] })),
    mathTemplate: order.mathTemplate,
    seed: order.seed,
    tier: order.tier,
    level: order.level,
    phase: order.phase,
    completedSteps: order.completedSteps,
    commandId: order.commandId,
    createdAt: order.createdAt,
  };
}

/** 追加一条签名：同一种订单只留最新的一条，最新的在最后，最多 5 条 */
export function appendOrderSignature(recent: readonly string[] | undefined, signature: string): string[] {
  return [...(recent ?? []).filter((entry) => entry !== signature), signature].slice(-MAX_RECENT_ORDER_SIGNATURES);
}

/**
 * 从候选里挑一个不重复的订单：按顺序找第一个签名不在最近 3 条里的。
 * 候选都重复时（比如只学会了一种甜品）稳定降级到第一个候选——每次给出的仍是同一个结果。
 */
export function pickFreshOrder<T>(candidates: readonly T[], recent: readonly string[], signatureOf: (candidate: T) => string): T {
  const avoid = new Set(recent.slice(-RECENT_ORDER_AVOID));
  return candidates.find((candidate) => !avoid.has(signatureOf(candidate))) ?? candidates[0];
}
