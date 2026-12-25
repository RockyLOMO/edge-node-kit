/**
 * 散客订单快照与花束订单辅助（与 game-client/src/core/service/walkInOrders.ts、
 * game-client/src/core/home/garden.ts 的纯校验/口径一致）。
 */
import type { GameContent } from './content.ts';
import { FLOWER_IDS, MATH_TEMPLATE_IDS, isFlowerId, contentItem } from './content.ts';
import { hashSeed } from './rng.ts';
import type { AnyRecord } from './state.ts';

export const MAX_RECENT_ORDER_SIGNATURES = 5;
export const MAX_ORDER_ITEMS = 3;
const MAX_SIGNATURE_LENGTH = 96;
const ORDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isOrderId(value: unknown): value is string {
  return typeof value === 'string' && ORDER_ID_RE.test(value);
}

export function orderSignature(items: readonly { recipe: string; qty: number; toppings: string[] }[], mathTemplate: string): string {
  const text = `${mathTemplate}|${items
    .map((item) => `${item.recipe}x${item.qty}${item.toppings.length ? `+${[...item.toppings].sort().join('.')}` : ''}`)
    .join(',')}`;
  return text.length <= MAX_SIGNATURE_LENGTH ? text : `${mathTemplate}|${hashSeed(text).toString(36)}`;
}

export function appendOrderSignature(recent: readonly string[] | undefined, signature: string): string[] {
  return [...(recent ?? []).filter((entry) => entry !== signature), signature].slice(-MAX_RECENT_ORDER_SIGNATURES);
}

export function walkInOrderProblem(order: AnyRecord | null | undefined, content: GameContent): string | null {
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
    for (const topping of item.toppings) if (!content.toppings.includes(topping)) return 'ORDER_TOPPINGS';
  }
  if (!(MATH_TEMPLATE_IDS as readonly string[]).includes(order.mathTemplate)) return 'ORDER_TEMPLATE';
  if (!Number.isInteger(order.seed) || order.seed < 0 || order.seed > 4_294_967_295) return 'ORDER_SEED';
  if (order.tier !== 1 && order.tier !== 2 && order.tier !== 3) return 'ORDER_TIER';
  if (!Number.isInteger(order.level) || order.level < 0 || order.level > 2) return 'ORDER_LEVEL';
  if (order.phase !== 'cook' && order.phase !== 'choose' && order.phase !== 'math') return 'ORDER_PHASE';
  if (!Number.isInteger(order.completedSteps) || order.completedSteps < 0 || order.completedSteps > order.items.length) return 'ORDER_STEPS';
  if (typeof order.createdAt !== 'number' || !Number.isFinite(order.createdAt) || order.createdAt < 0) return 'ORDER_CREATED';
  return null;
}

export function cleanWalkInOrder(order: AnyRecord, now: number): AnyRecord {
  return {
    orderId: String(order.orderId),
    source: 'walkin',
    npcId: String(order.npcId),
    items: (order.items as AnyRecord[]).map((item) => ({
      recipe: String(item.recipe),
      qty: Number(item.qty),
      toppings: Array.isArray(item.toppings) ? item.toppings.map(String) : [],
    })),
    mathTemplate: String(order.mathTemplate),
    seed: Number(order.seed),
    tier: order.tier,
    level: Number(order.level),
    phase: order.phase,
    completedSteps: Number(order.completedSteps),
    commandId: String(order.orderId),
    // 服务端时间覆盖客户端时间，避免用客户端时间污染快照。
    createdAt: Math.max(0, Math.trunc(now)),
  };
}

export function defaultGarden(characterId: string): AnyRecord {
  return {
    characterId,
    plots: Array.from({ length: 4 }, (_, id) => ({ id, flower: null, stage: 0 })),
    flowers: Object.fromEntries(FLOWER_IDS.map((id) => [id, 0])),
    bouquets: 0,
  };
}

export function normalizeGardenRecord(save: AnyRecord): AnyRecord {
  const characterId = String(save.profile.characterId);
  if (!save.garden || typeof save.garden !== 'object' || Array.isArray(save.garden)) {
    save.garden = defaultGarden(characterId);
  }
  const garden = save.garden as AnyRecord;
  garden.characterId = characterId;
  if (!Array.isArray(garden.plots)) garden.plots = defaultGarden(characterId).plots;
  if (!garden.flowers || typeof garden.flowers !== 'object' || Array.isArray(garden.flowers)) garden.flowers = {};
  for (const id of FLOWER_IDS) {
    const n = Number(garden.flowers[id]);
    garden.flowers[id] = Number.isFinite(n) ? Math.max(0, Math.min(999, Math.trunc(n))) : 0;
  }
  const bouquets = Number(garden.bouquets);
  garden.bouquets = Number.isFinite(bouquets) ? Math.max(0, Math.min(1_000_000_000, Math.trunc(bouquets))) : 0;
  return garden;
}

export function validToppingList(content: GameContent, toppings: unknown): string[] | null {
  if (!Array.isArray(toppings) || toppings.length > 8) return null;
  if (new Set(toppings).size !== toppings.length) return null;
  if (!toppings.every((topping) => typeof topping === 'string' && content.toppings.includes(topping))) return null;
  return [...toppings];
}

export function validFlowerStock(save: AnyRecord): Record<string, number> {
  const garden = normalizeGardenRecord(save);
  return garden.flowers as Record<string, number>;
}

export function resolveRecipe(content: GameContent, id: unknown): AnyRecord | undefined {
  return typeof id === 'string' ? content.recipes.get(id) : undefined;
}

export function resolveFlowerUsed(used: unknown): Record<string, number> | null {
  if (!used || typeof used !== 'object' || Array.isArray(used)) return null;
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(used as AnyRecord)) {
    if (!isFlowerId(key)) return null;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 999) return null;
    out[key] = value;
  }
  return out;
}

export function itemWordsSkillIds(content: GameContent, itemId: string): string[] {
  const item = contentItem(content, itemId);
  if (!item || !Array.isArray(item.words)) return [];
  return item.words.filter((word: unknown): word is string => typeof word === 'string' && content.words.has(word)).map((word: string) => `en.word.${word}`);
}
