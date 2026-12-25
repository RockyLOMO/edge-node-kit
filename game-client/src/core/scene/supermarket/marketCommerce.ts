/**
 * 星光超市商业规则、权威报价、稳定订单会话与严格打工校验（Doc 36 §16.3 / §18.4 / M9）。
 *
 * 零 DOM 依赖，同时供超市 UI、core/rules.ts 与单测共用：
 * - OfferDef / CartLine / Quote / OrderSession 统一建模；
 * - orderId 在订单会话创建时生成一次，重试或重开收银台复用同一 orderId，杜绝重复扣币或重复发工资；
 * - 权威报价严格从 SUPERMARKET_ITEMS / content.raw.items.roomThemes / furniture 重新计算，
 *   绝不轻信前端传来的价格或篡改总价；
 * - 打工模式 validateWorkOrderPicked 强制校验每一项 SKU 数量已真实拣齐且无飞行中转移，
 *   彻底根除旧版 supermarket.ts 中“漏拿或未拣齐就能直接打开打工结账”的缺陷。
 */
import type { Content } from '../../content';
import type { Rng } from '../../rng';
import { makeId } from '../../rng';
import { SUPERMARKET_ITEMS, type SupermarketItemDef } from '../../inventory/shopCatalog';
import { resolveFashionMaterial } from '../../inventory/inventory';
import { fashionMaterialPrice, type FashionMaterialPriceOverrides } from '../../../../../shared/actor/fashionDesign';
import { MAX_PER_SKU } from './marketCartRules';
import { MARKET_SHELF_CAPACITY } from './marketNpcWork';
import { isStockCount, stockDeficit } from '../../interaction/stockTransfer';
import { formatSkuRequestVariants } from '../voice/speechGroups.mjs';

export type SupermarketGoodKind = 'pantry' | 'theme' | 'furniture' | 'material';

export interface OfferDef {
  readonly id: string;
  readonly kind: SupermarketGoodKind;
  readonly en: string;
  readonly zh: string;
  readonly unitPrice: number;
  readonly maxQty: number;
  readonly icon?: string;
}

export interface CartLine {
  readonly id: string;
  readonly kind: SupermarketGoodKind;
  readonly qty: number;
}

export interface PricedCartLine extends CartLine {
  readonly en: string;
  readonly zh: string;
  readonly unitPrice: number;
  readonly lineTotal: number;
  readonly icon?: string;
}

export interface SupermarketQuote {
  readonly ok: boolean;
  readonly error?: 'EMPTY_CART' | 'UNKNOWN_GOOD' | 'INVALID_QTY' | 'ALREADY_OWNED';
  readonly badId?: string;
  readonly lines: readonly PricedCartLine[];
  readonly subtotal: number;
  readonly total: number;
}

export interface SupermarketOrderSession {
  readonly orderId: string;
  readonly mode: 'customer' | 'work';
  readonly createdAt: number;
  readonly lines: readonly PricedCartLine[];
  readonly total: number;
  readonly settled: boolean;
}

export interface WorkOrderLine {
  readonly item: SupermarketItemDef;
  readonly qty: number;
  /** 语法完全正确的分段英语句（由 speechGroups.mjs 权威生成，绝无 tomatos/fishs/milks） */
  readonly requestEn: string;
  readonly requestZh: string;
}

export interface SupermarketWorkOrder {
  readonly orderId: string;
  readonly npcId: 'claire' | 'anna' | 'lily' | 'ethan';
  readonly customerEn: string;
  readonly customerZh: string;
  readonly items: readonly WorkOrderLine[];
  readonly spokenLines: readonly string[];
  readonly total: number;
}

export interface WorkPickValidation {
  readonly complete: boolean;
  readonly reason?: 'in_flight' | 'incomplete';
  readonly missing: readonly { skuId: string; en: string; zh: string; need: number; have: number }[];
}

export const SUPERMARKET_CUSTOMERS = [
  { npcId: 'claire', en: 'Mayor Claire', zh: '克莱尔镇长' },
  { npcId: 'anna', en: 'Anna', zh: '安娜姐姐' },
  { npcId: 'lily', en: 'Miss Lily', zh: '莉莉姐姐' },
  { npcId: 'ethan', en: 'Ethan', zh: '小枫哥哥' },
] as const;

const PANTRY_MAP = new Map<string, SupermarketItemDef>(SUPERMARKET_ITEMS.map((it) => [it.id, it]));

/** 从权威目录查找超市可售商品定义（生鲜 / 全屋主题 / 小屋家具） */
export function resolveSupermarketOffer(
  kind: SupermarketGoodKind,
  id: string,
  content?: Content,
  materialPrices?: FashionMaterialPriceOverrides,
): OfferDef | null {
  if (kind === 'material') {
    const item = resolveFashionMaterial(id);
    return item ? { kind, id, en:item.en, zh:item.zh, icon:item.icon,
      unitPrice:fashionMaterialPrice(item.id, materialPrices), maxQty:MAX_PER_SKU } : null;
  }
  if (kind === 'pantry') {
    const it = PANTRY_MAP.get(id);
    if (!it) return null;
    return {
      id: it.id,
      kind: 'pantry',
      en: it.en,
      zh: it.zh,
      unitPrice: it.price,
      maxQty: MAX_PER_SKU,
      icon: it.icon,
    };
  }
  if (!content) return null;
  if (kind === 'theme') {
    const theme = content.raw.items.roomThemes.find((t) => t.id === id);
    if (!theme) return null;
    const prettyEn = theme.id
      .split('_')
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    return {
      id: theme.id,
      kind: 'theme',
      en: `${prettyEn} Theme`,
      zh: theme.name,
      unitPrice: theme.price,
      maxQty: 1,
      icon: '🎨',
    };
  }
  if (kind === 'furniture') {
    const furn = content.raw.items.furniture.find((f) => f.id === id);
    if (!furn) return null;
    return {
      id: furn.id,
      kind: 'furniture',
      en: furn.en,
      zh: furn.name,
      unitPrice: furn.price,
      maxQty: 1,
      icon: '🛋️',
    };
  }
  return null;
}

/**
 * 权威重算购物车报价（本地可信计算，合并同款数量，校验合法上限与已拥有拦截）。
 * 同样被 core/rules.ts 的 checkoutPurchase 在 scene === 'supermarket' 时复用校验！
 */
export function computeSupermarketQuote(
  rawLines: readonly CartLine[],
  opts: { content?: Content; ownedThemes?: readonly string[]; materialPrices?: FashionMaterialPriceOverrides } = {},
): SupermarketQuote {
  if (!rawLines.length) {
    return { ok: false, error: 'EMPTY_CART', lines: [], subtotal: 0, total: 0 };
  }
  const merged = new Map<string, { kind: SupermarketGoodKind; id: string; qty: number }>();
  for (const line of rawLines) {
    if (!Number.isInteger(line.qty) || line.qty <= 0) {
      return { ok: false, error: 'INVALID_QTY', badId: line.id, lines: [], subtotal: 0, total: 0 };
    }
    const key = `${line.kind}:${line.id}`;
    const prev = merged.get(key);
    if (prev) prev.qty += line.qty;
    else merged.set(key, { kind: line.kind, id: line.id, qty: line.qty });
  }

  const ownedThemeSet = new Set(opts.ownedThemes ?? []);
  const priced: PricedCartLine[] = [];
  let subtotal = 0;

  for (const entry of merged.values()) {
    const offer = resolveSupermarketOffer(entry.kind, entry.id, opts.content, opts.materialPrices);
    if (!offer) {
      return { ok: false, error: 'UNKNOWN_GOOD', badId: entry.id, lines: [], subtotal: 0, total: 0 };
    }
    if (entry.qty > offer.maxQty) {
      return { ok: false, error: 'INVALID_QTY', badId: entry.id, lines: [], subtotal: 0, total: 0 };
    }
    if (entry.kind === 'theme' && ownedThemeSet.has(entry.id)) {
      return { ok: false, error: 'ALREADY_OWNED', badId: entry.id, lines: [], subtotal: 0, total: 0 };
    }
    const lineTotal = offer.unitPrice * entry.qty;
    subtotal += lineTotal;
    priced.push({
      id: offer.id,
      kind: offer.kind,
      en: offer.en,
      zh: offer.zh,
      unitPrice: offer.unitPrice,
      qty: entry.qty,
      lineTotal,
      icon: offer.icon,
    });
  }

  return { ok: true, lines: priced, subtotal, total: subtotal };
}

/** 创建稳定的订单会话（orderId 只在创建时生成一次，重试复用不重复扣款） */
export function createOrderSession(
  mode: 'customer' | 'work',
  lines: readonly PricedCartLine[],
  orderId = makeId(mode === 'work' ? 'sm-work' : 'sm-buy'),
): SupermarketOrderSession {
  const total = lines.reduce((sum, l) => sum + l.lineTotal, 0);
  return {
    orderId,
    mode,
    createdAt: Date.now(),
    lines,
    total,
    settled: false,
  };
}

/** 构建打工模式顾客订单：避免与路人 NPC 重名、生成语法自然的分段英语请求句、绑定稳定 orderId */
export function createSupermarketWorkOrder(
  level: 1 | 2 | 3,
  rng: Rng,
  excludeNpcIds: readonly string[] = [],
  orderId = makeId('sm-work'),
): SupermarketWorkOrder {
  const candidates = SUPERMARKET_CUSTOMERS.filter((c) => !excludeNpcIds.includes(c.npcId));
  const customer = rng.pick(candidates.length ? [...candidates] : [...SUPERMARKET_CUSTOMERS]);
  const pool = rng.shuffle([...SUPERMARKET_ITEMS]);
  const count = level === 1 ? 2 : 3;
  const items: WorkOrderLine[] = pool.slice(0, count).map((item, idx) => {
    const qty = level === 1 ? 1 : level === 2 ? (idx === 0 ? 2 : 1) : idx === 0 ? 3 : 2;
    const variants = formatSkuRequestVariants(item.id, qty);
    const pickedVar = variants[idx % variants.length] ?? variants[0];
    return {
      item,
      qty,
      requestEn: pickedVar.en,
      requestZh: pickedVar.zh,
    };
  });
  const total = items.reduce((sum, x) => sum + x.item.price * x.qty, 0);
  return {
    orderId,
    npcId: customer.npcId,
    customerEn: customer.en,
    customerZh: customer.zh,
    items,
    spokenLines: items.map((x) => x.requestEn),
    total,
  };
}

// ───────────────────── M6b / M6c：补货 3 档难度任务生成与库存严格守恒 ─────────────────────

export type SupermarketJobType = 'shopping_assistant' | 'stock_clerk' | 'cashier';

export interface RestockTaskLine {
  readonly skuId: string;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly currentShelf: number;
  readonly targetShelf: number;
  readonly neededQty: number;
}

export interface SupermarketRestockTask {
  readonly taskId: string;
  readonly difficulty: 1 | 2 | 3;
  readonly tierLabelEn: string;
  readonly tierLabelZh: string;
  readonly lines: readonly RestockTaskLine[];
  readonly totalNeeded: number;
  readonly suggestTrolley: boolean;
  readonly maxHandCarry: number;
  readonly maxTrolleyCarry: number;
}

export const RESTOCK_MAX_HAND_CARRY = 3;
export const RESTOCK_MAX_TROLLEY_CARRY = 8;

function realShelfStockSnapshot(shelfStocks: Readonly<Record<string, number>>): ReadonlyMap<string, number> | null {
  const snapshot = new Map<string, number>();
  for (const item of SUPERMARKET_ITEMS) {
    if (!Object.hasOwn(shelfStocks, item.id)) continue;
    const value = shelfStocks[item.id];
    if (!isStockCount(value)) return null;
    snapshot.set(item.id, value);
  }
  return snapshot.size > 0 ? snapshot : null;
}

/** 真实仓库可出量：传了仓库记录时，缺键 / 非法 / 负值都算 0（不虚构货）；没传仓库记录则不设上限（只按货架缺口） */
function realWarehouseAmount(warehouseStocks: Readonly<Record<string, number>> | undefined, sku: string): number {
  if (!warehouseStocks) return Number.POSITIVE_INFINITY;
  if (!Object.hasOwn(warehouseStocks, sku)) return 0;
  const value = warehouseStocks[sku];
  return isStockCount(value) ? value : 0;
}

/**
 * M6c §15.8 / T50：补货员 3 档难度任务生成器（挂接 math_restock 掌握度）：
 * - Easy (L1): 1–2 SKU，每项需补 1–3 件，明示直接补货数量；
 * - Normal (L2): 2–3 SKU，每项展示当前库存 vs 目标库存，需心算差值 2–5 件；
 * - Hard (L3): 3–4 SKU，每项需补 3–8 件，总量超过双手上限，引导使用仓库补货手推车分趟完成。
 *
 * 66 号实景库存：传入有效的真实货架 stocks 时，不再随机编造需求，而是按每个 SKU 的真实缺口
 * （MARKET_SHELF_CAPACITY - currentShelf）生成清单：满架 / 零缺口的 SKU 不进单；传了 warehouseStocks
 * 时需求量再按仓库真实可出量封顶（不足就不列或只列能拿到的量）；绝不改写传入的 stock 记录。
 * 全部满架 / 仓库无货时返回空清单（lines=[]），由会话层拒绝提交空单。
 * 没传有效 stocks（空记录或旧测试 / 教育出题）时保持原来的三档随机生成契约。
 */
export function createRestockTask(
  difficulty: 1 | 2 | 3,
  rng: Rng,
  shelfStocks: Readonly<Record<string, number>> = {},
  taskId = makeId('restock'),
  warehouseStocks?: Readonly<Record<string, number>>,
): SupermarketRestockTask {
  const realStocks = realShelfStockSnapshot(shelfStocks);
  let lines: RestockTaskLine[];
  if (realStocks) {
    lines = [];
    for (const it of SUPERMARKET_ITEMS) {
      const currentShelf = realStocks.get(it.id);
      if (currentShelf === undefined) continue;
      const deficit = stockDeficit(currentShelf, MARKET_SHELF_CAPACITY);
      if (deficit <= 0) continue;
      const available = realWarehouseAmount(warehouseStocks, it.id);
      const neededQty = Math.min(deficit, available);
      if (!Number.isFinite(neededQty) || neededQty <= 0) continue;
      lines.push({
        skuId: it.id,
        en: it.en,
        zh: it.zh,
        icon: it.icon,
        currentShelf,
        targetShelf: currentShelf + neededQty,
        neededQty,
      });
    }
  } else {
    const pool = rng.shuffle([...SUPERMARKET_ITEMS]);
    const skuCount = difficulty === 1 ? (rng.next() < 0.5 ? 1 : 2) : difficulty === 2 ? (rng.next() < 0.5 ? 2 : 3) : (rng.next() < 0.5 ? 3 : 4);
    const chosen = pool.slice(0, skuCount);

    lines = chosen.map((it) => {
      const rawShelf = shelfStocks[it.id];
      const currentShelf = isStockCount(rawShelf)
        ? Math.min(4, rawShelf)
        : difficulty === 1
          ? 1
          : Math.floor(rng.next() * 3) + 1;
      const neededQty =
        difficulty === 1
          ? Math.floor(rng.next() * 3) + 1 // 1..3
          : difficulty === 2
            ? Math.floor(rng.next() * 4) + 2 // 2..5
            : Math.floor(rng.next() * 6) + 3; // 3..8
      return {
        skuId: it.id,
        en: it.en,
        zh: it.zh,
        icon: it.icon,
        currentShelf,
        targetShelf: currentShelf + neededQty,
        neededQty,
      };
    });
  }

  const totalNeeded = lines.reduce((s, l) => s + l.neededQty, 0);
  const labels = {
    1: { en: 'Easy Restock', zh: '简单补货' },
    2: { en: 'Standard Restock', zh: '标准差值补货' },
    3: { en: 'Pro Trolley Restock', zh: '进阶多趟补货' },
  }[difficulty];

  return {
    taskId,
    difficulty,
    tierLabelEn: labels.en,
    tierLabelZh: labels.zh,
    lines,
    totalNeeded,
    suggestTrolley: totalNeeded > RESTOCK_MAX_HAND_CARRY,
    maxHandCarry: RESTOCK_MAX_HAND_CARRY,
    maxTrolleyCarry: RESTOCK_MAX_TROLLEY_CARRY,
  };
}

/** 补货库存严格守恒校验器：仓库源库存 + 搬运在途 + 货架已补 === 初始总量 */
export function verifyRestockConservation(
  warehouseStock: Readonly<Record<string, number>>,
  carriedStock: Readonly<Record<string, number>>,
  shelfStock: Readonly<Record<string, number>>,
  expectedTotals: Readonly<Record<string, number>>,
): boolean {
  for (const [skuId, expected] of Object.entries(expectedTotals)) {
    const actual = (warehouseStock[skuId] ?? 0) + (carriedStock[skuId] ?? 0) + (shelfStock[skuId] ?? 0);
    if (actual !== expected) return false;
  }
  return true;
}

/** 严格域层校验：只有所有需求商品数量全部真实拣齐且无飞行中转移，才允许进入打工结账 */
export function validateWorkOrderPicked(
  order: SupermarketWorkOrder | null,
  picked: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  hasInFlightTransfer = false,
): WorkPickValidation {
  if (!order || order.items.length === 0) {
    return { complete: false, reason: 'incomplete', missing: [] };
  }
  if (hasInFlightTransfer) {
    return { complete: false, reason: 'in_flight', missing: [] };
  }
  const getHave = (id: string): number =>
    picked instanceof Map ? (picked.get(id) ?? 0) : ((picked as Record<string, number>)[id] ?? 0);

  const missing: { skuId: string; en: string; zh: string; need: number; have: number }[] = [];
  for (const line of order.items) {
    const have = getHave(line.item.id);
    if (have < line.qty) {
      missing.push({
        skuId: line.item.id,
        en: line.item.en,
        zh: line.item.zh,
        need: line.qty,
        have,
      });
    }
  }
  if (missing.length > 0) {
    return { complete: false, reason: 'incomplete', missing };
  }
  return { complete: true, missing: [] };
}
