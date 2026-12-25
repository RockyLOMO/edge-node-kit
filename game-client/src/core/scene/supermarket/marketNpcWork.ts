import { MARKET_SHELF_ROWS } from './marketLayout';
import { SEWING_DRAWER } from '../../inventory/shopCatalog';
import {
  isStockCount,
  restockStock,
  stockRestockable,
  stockShortage,
  takeFirstAvailableStock,
  transferStock,
} from '../../interaction/stockTransfer';
import type { NpcActivityId, ScheduleStop } from '../actor/npcSchedules';

/** 66 号：每个 SKU 的实物展陈上限。货架 10 件、仓库独立计数，顾客拿走一件才产生缺口。 */
export const MARKET_SHELF_CAPACITY = 10;

/** 带实物展陈的五个货架站台（与 MARKET_SHELF_ROWS 一致；顺序沿用补货路线：生鲜 → 粮油 → 肉蛋 → 海鲜 → 乳品）。 */
export type MarketShelfStationId = 'stand_produce' | 'shelf_grocery' | 'fridge_meat' | 'freezer_seafood' | 'fridge_dairy';

export const MARKET_SHELF_STATIONS: readonly MarketShelfStationId[] = [
  'stand_produce',
  'shelf_grocery',
  'fridge_meat',
  'freezer_seafood',
  'fridge_dairy',
];

const SHELF_ANCHORS: Readonly<Record<MarketShelfStationId, { readonly staff: string; readonly browse: string }>> = {
  stand_produce: { staff: 'm_produce_staff', browse: 'm_produce' },
  shelf_grocery: { staff: 'm_grocery_staff', browse: 'm_grocery' },
  fridge_meat: { staff: 'm_meat_staff', browse: 'm_meat' },
  freezer_seafood: { staff: 'm_seafood_staff', browse: 'm_seafood' },
  fridge_dairy: { staff: 'm_dairy_staff', browse: 'm_dairy' },
};

/** 各站台的 SKU 顺序从同一张货架表派生（不另抄一份商品清单；新增 flour 等槽位自动跟上）。 */
const SHELF_SKUS: Readonly<Record<MarketShelfStationId, readonly string[]>> = (() => {
  const out = {} as Record<MarketShelfStationId, readonly string[]>;
  const rows = MARKET_SHELF_ROWS as Partial<Record<MarketShelfStationId, readonly { readonly slots: readonly string[] }[]>>;
  for (const station of MARKET_SHELF_STATIONS) out[station] = (rows[station] ?? []).flatMap((row) => [...row.slots]);
  out[SEWING_DRAWER.station] = [...out[SEWING_DRAWER.station], ...SEWING_DRAWER.items.map(item => item.id)];
  return out;
})();

const STATION_BY_STAFF_ANCHOR = new Map<string, MarketShelfStationId>(
  MARKET_SHELF_STATIONS.map((station) => [SHELF_ANCHORS[station].staff, station]),
);
const STATION_BY_BROWSE_ANCHOR = new Map<string, MarketShelfStationId>(
  MARKET_SHELF_STATIONS.map((station) => [SHELF_ANCHORS[station].browse, station]),
);

export function marketShelfSkus(station: MarketShelfStationId): readonly string[] {
  return SHELF_SKUS[station];
}

export function marketShelfStaffAnchor(station: MarketShelfStationId): string {
  return SHELF_ANCHORS[station].staff;
}

/** shelf 停站时长（毫秒）：前 20% reach，20%–80% contact 内按节奏逐件摆上货架 */
export const MARKET_CLERK_SHELF_DURATION_MS = 3200;
/** 两件上架之间的间隔毫秒：在 contact 相位内均匀逐件上架 */
export const MARKET_CLERK_PLACE_INTERVAL_MS = 520;

/** 66 号超市员工补货四个停站阶段的配置：锚点、活动、停站毫秒数（shelf 阶段按站台取员工锚点，不写死） */
const MARKET_RESTOCK_STOP_CONFIG: Readonly<Record<'work' | 'rack' | 'trolley' | 'shelf', {
  readonly at: string | null;
  readonly activity: NpcActivityId;
  readonly durationMs: number;
}>> = {
  work: { at: 'm_stock_work', activity: 'work', durationMs: 20_000 },
  rack: { at: 'm_rack', activity: 'stock', durationMs: 1600 },
  trolley: { at: 'm_trolley', activity: 'stock', durationMs: 1600 },
  shelf: { at: null, activity: 'stock', durationMs: MARKET_CLERK_SHELF_DURATION_MS },
};

/**
 * 超市员工补货的配置化停站（单一口径：锚点 / 活动 / 停站毫秒数由这张表决定）。
 * shelf 阶段必须给站台，取其员工锚点；缺 stationId 直接抛错，不默默回退到工作位。
 */
export function marketRestockStop(
  phase: 'work' | 'rack' | 'trolley' | 'shelf',
  stationId?: MarketShelfStationId,
): ScheduleStop & { durationMs: number } {
  const config = MARKET_RESTOCK_STOP_CONFIG[phase];
  if (phase === 'shelf') {
    if (!stationId) throw new Error('marketRestockStop: shelf phase requires stationId');
    return { at: marketShelfStaffAnchor(stationId), activity: config.activity, durationMs: config.durationMs };
  }
  if (!config.at) throw new Error(`marketRestockStop: missing anchor for phase "${phase}"`);
  return { at: config.at, activity: config.activity, durationMs: config.durationMs };
}

export function marketShelfBrowseAnchor(station: MarketShelfStationId): string {
  return SHELF_ANCHORS[station].browse;
}

/** 员工补货站位锚点 → 站台；不是货架员工位返回 null */
export function marketShelfStationOfStaffAnchor(anchorId: string): MarketShelfStationId | null {
  return STATION_BY_STAFF_ANCHOR.get(anchorId) ?? null;
}

/** 顾客逛货架站位锚点 → 站台；不是实物展陈货架（含入口车架 / 家居展台）返回 null */
export function marketShelfStationOfBrowseAnchor(anchorId: string): MarketShelfStationId | null {
  return STATION_BY_BROWSE_ANCHOR.get(anchorId) ?? null;
}

export interface MarketRestockPlanLine {
  readonly sku: string;
  readonly shelf: number;
  readonly warehouse: number;
  readonly amount: number;
}

/**
 * 某站台此刻可补的清单（纯函数，只读；缺口与限量转移走公共 stockTransfer 规则）：
 * - 只认货架表里有的 SKU，且 shelfStocks 必须自己拥有这个键并是有效计数（缺省 / 非法 = 没有可操作数据，不补）；
 * - 货架已满或超过上限 = 没有缺口；正数缺口按 MARKET_SHELF_CAPACITY 封顶；
 * - 仓库不足时只补仓库真实可出的数量（amount = min(缺口, 仓库)），不虚构货；
 * - canRestock 返回 false（玩家正在补的 SKU / 被挡住）跳过。
 */
export function marketRestockPlan(
  station: MarketShelfStationId,
  shelfStocks: Readonly<Record<string, number>>,
  warehouseStocks: Readonly<Record<string, number>>,
  canRestock?: (sku: string) => boolean,
  capacity: number = MARKET_SHELF_CAPACITY,
): readonly MarketRestockPlanLine[] {
  const lines: MarketRestockPlanLine[] = [];
  for (const sku of SHELF_SKUS[station]) {
    if (!Object.hasOwn(shelfStocks, sku) || !Object.hasOwn(warehouseStocks, sku)) continue;
    const shelf = shelfStocks[sku];
    const warehouse = warehouseStocks[sku];
    if (!isStockCount(shelf) || !isStockCount(warehouse)) continue;
    if (stockShortage(shelfStocks, sku, capacity) <= 0) continue;
    if (canRestock && !canRestock(sku)) continue;
    const amount = stockRestockable(shelfStocks, warehouseStocks, sku, capacity);
    if (amount <= 0) continue;
    lines.push({ sku, shelf, warehouse, amount });
  }
  return lines;
}

/** 有真实缺口且仓库可出（至少 1 件）的站台，顺序固定为补货路线顺序 */
export function marketRestockStations(
  shelfStocks: Readonly<Record<string, number>>,
  warehouseStocks: Readonly<Record<string, number>>,
  canRestock?: (sku: string) => boolean,
  capacity: number = MARKET_SHELF_CAPACITY,
): readonly MarketShelfStationId[] {
  return MARKET_SHELF_STATIONS.filter((station) =>
    marketRestockPlan(station, shelfStocks, warehouseStocks, canRestock, capacity).length > 0);
}

/**
 * 到位后重检并原子补货：按调用这一刻的库存重算缺口与可出库量，同一同步调用里扣仓 + 上架，不超上限；
 * 原地改传入的真实记录（shelfStocks / warehouseStocks 必须是场景的同一对象），返回真正生效的条目。
 */
export function applyMarketShelfRestock(
  station: MarketShelfStationId,
  shelfStocks: Record<string, number>,
  warehouseStocks: Record<string, number>,
  canRestock?: (sku: string) => boolean,
  capacity: number = MARKET_SHELF_CAPACITY,
): readonly { readonly sku: string; readonly amount: number }[] {
  const plan = marketRestockPlan(station, shelfStocks, warehouseStocks, canRestock, capacity);
  const applied: { sku: string; amount: number }[] = [];
  for (const line of plan) {
    const amount = restockStock(shelfStocks, warehouseStocks, line.sku, capacity);
    if (amount <= 0) continue;
    applied.push({ sku: line.sku, amount });
  }
  return applied;
}

/**
 * 顾客在实物展柜拿取一件：只从指定站台里第一个有真实库存的 SKU 扣 1（货架顺序稳定），
 * 库存为 0 / 无有效计数的格子不碰。返回拿到的 SKU 与剩余量；没有可拿的返回 null。
 */
export function takeMarketShelfItem(
  station: MarketShelfStationId,
  shelfStocks: Record<string, number>,
): { readonly sku: string; readonly remaining: number } | null {
  return takeFirstAvailableStock(SHELF_SKUS[station], shelfStocks, 1);
}
export const MARKET_TROLLEY_RETURN_LIMIT_SECONDS = 6;
/** 员工拉着装满 SKU 的补货行程允许借车的往返预算（秒）：覆盖到生鲜、粮油、肉蛋、乳品各排展柜 */
export const MARKET_TROLLEY_RESTOCK_LIMIT_SECONDS = 24;
export const MARKET_YIELD_DISTANCE = 36;
export const MARKET_YIELD_LOOK_AHEAD = 210;
export const MARKET_YIELD_DELAY_MS = 1500;
export const MARKET_YIELD_RETRY_MS = 8000;

export function marketShouldYield(sinceMs: number, nowMs: number, nearby: boolean): boolean {
  return nearby && nowMs - sinceMs >= MARKET_YIELD_DELAY_MS;
}

export function canBorrowMarketTrolley(
  returnLength: number,
  walkSpeed: number,
  limitSeconds: number = MARKET_TROLLEY_RETURN_LIMIT_SECONDS,
): boolean {
  return walkSpeed > 0 && Number.isFinite(returnLength) && returnLength >= 0 &&
    returnLength / walkSpeed <= limitSeconds;
}

// ───────────────────── 员工具体 SKU 载具（不拿纸箱冒充商品） ─────────────────────

/** 员工单次补货一车 / 一手最多装载的件数（保证 shelf 接触相位内能逐件放完） */
export const MARKET_CLERK_LOAD_CAPACITY = 4;

const ALL_STOCK_SKUS: readonly string[] = MARKET_SHELF_STATIONS.flatMap(station => SHELF_SKUS[station]);

/** 员工载具（推车篮 / 手提筐）库存记录：预先登记全部 SKU 键为 0，直接走公共 transferStock 原子流转。 */
export function createClerkCargo(): Record<string, number> {
  const load: Record<string, number> = {};
  for (const sku of ALL_STOCK_SKUS) load[sku] = 0;
  return load;
}

export function clerkCargoUnits(load: Readonly<Record<string, number>>): number {
  let sum = 0;
  for (const sku of ALL_STOCK_SKUS) {
    const v = load[sku];
    if (isStockCount(v)) sum += v;
  }
  return sum;
}

/** 把载具里的 SKU 展开成商品 id 列表（供人物美术在推车上 / 手里画真实商品）。 */
export function expandClerkCargoSkus(load: Readonly<Record<string, number>>, limit = 8): string[] {
  const out: string[] = [];
  for (const sku of ALL_STOCK_SKUS) {
    const v = load[sku];
    if (!isStockCount(v) || v <= 0) continue;
    for (let i = 0; i < v && out.length < limit; i++) out.push(sku);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 在仓库货架（rack 停站）为某目标展柜装货：只按 marketRestockPlan 的真实缺口与仓库可出量，
 * 用公共 transferStock 从 warehouseStocks 逐件扣到 load，不超 maxUnits、不虚构。
 */
export function loadClerkCargoFromWarehouse(
  station: MarketShelfStationId,
  load: Record<string, number>,
  shelfStocks: Readonly<Record<string, number>>,
  warehouseStocks: Record<string, number>,
  maxUnits: number = MARKET_CLERK_LOAD_CAPACITY,
  canRestock?: (sku: string) => boolean,
): { sku: string; amount: number }[] {
  const loaded: { sku: string; amount: number }[] = [];
  if (!isStockCount(maxUnits) || maxUnits <= 0) return loaded;
  let total = clerkCargoUnits(load);
  for (const line of marketRestockPlan(station, shelfStocks, warehouseStocks, canRestock)) {
    let moved = 0;
    for (let i = 0; i < line.amount && total < maxUnits; i++) {
      if (!transferStock(warehouseStocks, load, line.sku, 1)) break;
      moved += 1;
      total += 1;
    }
    if (moved > 0) loaded.push({ sku: line.sku, amount: moved });
    if (total >= maxUnits) break;
  }
  return loaded;
}

/** 逐件上架：按货架顺序从 load 里挑一件仍有缺口且允许补的 SKU 放到 shelfStocks（不超容量），返回放上的 SKU。 */
export function placeOneClerkCargoItem(
  station: MarketShelfStationId,
  load: Record<string, number>,
  shelfStocks: Record<string, number>,
  capacity: number = MARKET_SHELF_CAPACITY,
  canRestock?: (sku: string) => boolean,
): string | null {
  for (const sku of SHELF_SKUS[station]) {
    const have = load[sku];
    if (!isStockCount(have) || have <= 0) continue;
    if (canRestock && !canRestock(sku)) continue;
    if (stockShortage(shelfStocks, sku, capacity) <= 0) continue;
    if (transferStock(load, shelfStocks, sku, 1)) return sku;
  }
  return null;
}

/**
 * 对账并退回多余 / 剩余载具货：station 有值时按该货架当前仍缺的量保留 load 中对应 SKU，
 * 其余（货架已被别人补满 / 玩家接手 / 换展柜前的余货）全部用 transferStock 退回 warehouseStocks；station 省略时全部退回。返回退回件数。
 */
export function returnClerkCargoToWarehouse(
  station: MarketShelfStationId | undefined,
  load: Record<string, number>,
  shelfStocks: Readonly<Record<string, number>>,
  warehouseStocks: Record<string, number>,
  capacity: number = MARKET_SHELF_CAPACITY,
): number {
  let returned = 0;
  for (const sku of ALL_STOCK_SKUS) {
    const have = load[sku];
    if (!isStockCount(have) || have <= 0) continue;
    const neededOnShelf = station && SHELF_SKUS[station].includes(sku)
      ? Math.min(have, stockShortage(shelfStocks, sku, capacity))
      : 0;
    const toReturn = have - neededOnShelf;
    for (let i = 0; i < toReturn; i++) {
      if (!transferStock(load, warehouseStocks, sku, 1)) break;
      returned += 1;
    }
  }
  return returned;
}

/**
 * 员工停站接触手势（纯规则）：推车搬运购物车、手持具体 SKU 货物、推车行驶、release 阶段一律不画纸箱 hold_box。
 * 购物车动作键前缀 clerk:cart_ 直接豁免 hold_box，从源头杜绝「推完车瞬间手上变快递包裹」。
 */
export function marketNpcContactGesture(
  contact: { readonly key?: string; readonly phase: string | null; readonly activity: string } | undefined,
  carryingCargo: boolean,
  holdingVehicle: boolean,
  motionEnabled = true,
  workGesture?: 'scan' | 'point',
): string | undefined {
  if (!motionEnabled || holdingVehicle || !contact?.phase || contact.phase === 'release') return undefined;
  if (contact.key?.startsWith('clerk:cart_')) return undefined;
  if (contact.phase === 'reach') return 'point';
  if (carryingCargo && contact.activity === 'stock') return undefined;
  if (contact.activity === 'stock') return 'hold_box';
  if (contact.activity === 'clean') return 'point';
  if (contact.activity === 'work' && workGesture) return workGesture;
  return 'point';
}

/** Scene-local owner. Parked stock and the two physical carriers cannot overlap. */
export class MarketTrolleyLease {
  private borrower: string | null = null;
  private returning = false;

  holder(): string | null { return this.borrower; }
  needsReturn(): boolean { return this.returning; }

  borrow(actorId: string, playerHasTrolley: boolean, returnLength: number, walkSpeed: number, limitSeconds: number = MARKET_TROLLEY_RETURN_LIMIT_SECONDS): boolean {
    if (this.borrower || playerHasTrolley || !canBorrowMarketTrolley(returnLength, walkSpeed, limitSeconds)) return false;
    this.borrower = actorId;
    return true;
  }

  requestForPlayer(): boolean {
    if (!this.borrower) return true;
    this.returning = true;
    return false;
  }

  park(actorId: string, arrived: boolean): boolean {
    if (!arrived || this.borrower !== actorId) return false;
    this.reset();
    return true;
  }

  reset(): void {
    this.borrower = null;
    this.returning = false;
  }
}
