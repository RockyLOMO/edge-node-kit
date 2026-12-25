/**
 * 场景临时库存（实物展柜 / 仓库 / 手里的搬运量）的公共纯规则（非权威，零 DOM、零存档依赖）。
 *
 * 超市、厨房及后续需要实物展柜的场景共用这一套安全计数与货位流转规则，玩家与 NPC 同样调用：
 * - 计数只认非负安全整数，缺失 / 非法格子不参与计算，也不把缺省值当成已有库存；
 * - 写入前先完整校验（含结果不超安全整数），失败不写任何一格，保持原子；
 * - 货位转移、补货、拿取与归还都不丢货、不产生负数；
 * - 这里只处理场景临时展示库存，真实权威资产 / 服务端库存仍由各自权威规则与命令处理，不复用也不改写。
 */

/** 可变库存记录：SKU → 非负安全整数件数 */
export type StockRecord = Record<string, number>;
/** 只读库存记录（用于查询缺口与可出量） */
export type ReadonlyStockRecord = Readonly<Record<string, number>>;

/** 一个展柜的货架与后方仓库初始库存 */
export interface DisplayStock {
  readonly shelfStocks: Record<string, number>;
  readonly warehouseStocks: Record<string, number>;
}

/** 有效的真实库存计数：非负安全整数。无效 / 缺失的格子一律不参与转移，不把缺省值当成库存。 */
export function isStockCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hasStockKey(record: ReadonlyStockRecord, sku: string): boolean {
  return typeof sku === 'string' && sku.length > 0 && Object.hasOwn(record, sku);
}

// Track only observed records, so returning to the same count cannot revive an obsolete gesture.
const revisions = new WeakMap<StockRecord, Map<string, number>>();

export function stockRevision(record: StockRecord, sku: string): number {
  let observed = revisions.get(record);
  if (!observed) revisions.set(record, observed = new Map());
  if (!observed.has(sku) && hasStockKey(record, sku)) observed.set(sku, 0);
  return observed.get(sku) ?? 0;
}

function writeStockCount(record: StockRecord, sku: string, value: number): void {
  const observed = revisions.get(record);
  if (observed?.has(sku) && record[sku] !== value) observed.set(sku, observed.get(sku)! + 1);
  // defineProperty 避免 "__proto__" 之类的键改写原型而不是写计数
  Object.defineProperty(record, sku, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * 按 SKU 列表建立一份独立的展柜初始库存：每格货架 capacity、仓库 reserve。
 * 非法容量 / 备货（非安全整数或负数）按 0 处理，保证不产生负数；重复与空 SKU 跳过。
 */
export function createDisplayStock(
  skus: readonly string[],
  capacity: number,
  reserve: number,
): { shelfStocks: Record<string, number>; warehouseStocks: Record<string, number> } {
  const shelfLevel = isStockCount(capacity) ? capacity : 0;
  const warehouseLevel = isStockCount(reserve) ? reserve : 0;
  const shelfStocks: Record<string, number> = {};
  const warehouseStocks: Record<string, number> = {};
  for (const sku of skus) {
    if (typeof sku !== 'string' || sku.length === 0 || Object.hasOwn(shelfStocks, sku)) continue;
    writeStockCount(shelfStocks, sku, shelfLevel);
    writeStockCount(warehouseStocks, sku, warehouseLevel);
  }
  return { shelfStocks, warehouseStocks };
}

/**
 * 按量扣减（取货 / 消耗）：qty 必须是正安全整数，格子有效且足量才一次性扣完并返回 true。
 * 任何一项不满足（含余量不足、非法计数、缺键）都返回 false 且原记录一字不改，不会部分扣减或变负。
 */
export function takeStock(stock: Record<string, number>, sku: string, qty: number): boolean {
  if (!Number.isSafeInteger(qty) || qty <= 0) return false;
  if (!hasStockKey(stock, sku)) return false;
  const current = stock[sku];
  if (!isStockCount(current) || current < qty) return false;
  writeStockCount(stock, sku, current - qty);
  return true;
}

/**
 * 归还商品：先放进货架直到 capacity，放不下的溢出部分退回仓库；返回真正上架的件数。
 * count 必须是正安全整数、capacity 必须是安全非负整数、货架与仓库都拥有该 SKU 且计数有效；
 * 任一项非法（含结果超安全整数）都拒绝并返回 0，两个记录都不写，不丢货、不变负。
 * 货架原本已超过 capacity 时不回写压低它，全部归还量进仓库。
 */
export function returnStock(
  shelf: Record<string, number>,
  warehouse: Record<string, number>,
  sku: string,
  count: number,
  capacity: number,
): number {
  if (!Number.isSafeInteger(count) || count <= 0) return 0;
  if (!isStockCount(capacity)) return 0;
  if (!hasStockKey(shelf, sku) || !hasStockKey(warehouse, sku)) return 0;
  const shelfNow = shelf[sku];
  const warehouseNow = warehouse[sku];
  if (!isStockCount(shelfNow) || !isStockCount(warehouseNow)) return 0;
  const placed = Math.min(count, Math.max(0, capacity - shelfNow));
  const overflow = count - placed;
  const nextShelf = shelfNow + placed;
  const nextWarehouse = warehouseNow + overflow;
  if (!Number.isSafeInteger(nextShelf) || !Number.isSafeInteger(nextWarehouse)) return 0;
  writeStockCount(shelf, sku, nextShelf);
  writeStockCount(warehouse, sku, nextWarehouse);
  return placed;
}

/** 单个当前货架量相对上限的缺口；非法计数 / 非法容量按没有缺口（0）处理，不产生负数。 */
export function stockDeficit(currentShelf: number, capacity: number): number {
  if (!isStockCount(currentShelf) || !isStockCount(capacity)) return 0;
  return Math.max(0, capacity - currentShelf);
}

/** 记录里某个 SKU 的货架缺口；缺键或非法计数不补（返回 0）。 */
export function stockShortage(stock: ReadonlyStockRecord, sku: string, capacity: number): number {
  if (!hasStockKey(stock, sku)) return 0;
  return stockDeficit(stock[sku], capacity);
}

/**
 * 限量转移的可转数量：货架缺口与仓库真实可出量取较小值。
 * 缺键 / 非法计数 / 已满 / 无货都返回 0，只读不改任何记录。
 */
export function stockRestockable(
  shelf: ReadonlyStockRecord,
  warehouse: ReadonlyStockRecord,
  sku: string,
  capacity: number,
): number {
  if (!hasStockKey(shelf, sku) || !hasStockKey(warehouse, sku)) return 0;
  const shelfNow = shelf[sku];
  const warehouseNow = warehouse[sku];
  if (!isStockCount(shelfNow) || !isStockCount(warehouseNow)) return 0;
  const deficit = stockDeficit(shelfNow, capacity);
  if (deficit <= 0) return 0;
  return Math.min(deficit, warehouseNow);
}

/**
 * 从仓库限量补货到货架（同一同步调用里原子扣仓 + 上架，不超上限、不虚构），返回实际转移件数。
 * 缺键 / 非法计数 / 无缺口 / 仓库无货都返回 0 且不写任何一格。
 */
export function restockStock(
  shelf: Record<string, number>,
  warehouse: Record<string, number>,
  sku: string,
  capacity: number,
): number {
  if (!hasStockKey(shelf, sku) || !hasStockKey(warehouse, sku)) return 0;
  const shelfNow = shelf[sku];
  const warehouseNow = warehouse[sku];
  if (!isStockCount(shelfNow) || !isStockCount(warehouseNow) || !isStockCount(capacity)) return 0;
  const amount = Math.min(stockDeficit(shelfNow, capacity), warehouseNow);
  if (amount <= 0) return 0;
  const nextShelf = shelfNow + amount;
  const nextWarehouse = warehouseNow - amount;
  if (!Number.isSafeInteger(nextShelf) || !Number.isSafeInteger(nextWarehouse)) return 0;
  writeStockCount(shelf, sku, nextShelf);
  writeStockCount(warehouse, sku, nextWarehouse);
  return amount;
}

/**
 * 货位间精确转移：qty 必须是正安全整数，来源足量且目标有效才一次性扣加并返回 true；
 * 失败返回 false 且两个记录都不写（不部分转移、不产生负数、不溢出成非安全整数）。
 */
export function transferStock(
  from: Record<string, number>,
  to: Record<string, number>,
  sku: string,
  qty: number,
): boolean {
  if (!Number.isSafeInteger(qty) || qty <= 0) return false;
  if (!hasStockKey(from, sku) || !hasStockKey(to, sku)) return false;
  const source = from[sku];
  const target = to[sku];
  if (!isStockCount(source) || !isStockCount(target) || source < qty) return false;
  const nextTarget = target + qty;
  if (!Number.isSafeInteger(nextTarget)) return false;
  writeStockCount(from, sku, source - qty);
  writeStockCount(to, sku, nextTarget);
  return true;
}

/**
 * 按给定 SKU 顺序从第一个有足够真实库存的格子扣 qty（默认 1），返回 SKU 与剩余量；没有则返回 null。
 * 0 / 缺键 / 非法计数的格子跳过，不部分扣减。
 */
export function takeFirstAvailableStock(
  skus: readonly string[],
  stock: Record<string, number>,
  qty = 1,
): { readonly sku: string; readonly remaining: number } | null {
  if (!Number.isSafeInteger(qty) || qty <= 0) return null;
  for (const sku of skus) {
    if (!hasStockKey(stock, sku)) continue;
    const current = stock[sku];
    if (!isStockCount(current) || current < qty) continue;
    if (!takeStock(stock, sku, qty)) continue;
    return { sku, remaining: stock[sku] };
  }
  return null;
}

/** 按工单预留的场景库存句柄：取货与工单进度同进同退，结算确认，取消 / 过期退回货架。 */
export interface StockReservation {
  /**
   * 为某个工单取走 qty 件：先按 takeStock 从货架原子扣减，再调用 attempt 记工单进度；
   * attempt 返回 false 或抛错时立刻按 returnStock 规则退回（多余退仓）并返回 false（抛错继续抛出）。
   */
  take(taskId: string, sku: string, qty: number, attempt?: () => boolean): boolean;
  /** 工单成功结算：确认已取走的货归工单，不再退回，只清预留记录。 */
  commit(taskId: string): void;
  /** 工单取消 / 过期 / 接管：把该工单已取的货按 returnStock 规则退回货架，放不下的退仓，不丢货。 */
  release(taskId: string): void;
}

/**
 * 在一份展柜库存（通常是 createDisplayStock 的结果）上建立按工单的临时预留：
 * 玩家帮顾客取货等动作先真正扣货架，工单没成时再把货安全退回；全部走公共 takeStock / returnStock。
 * 只处理场景临时库存，不涉及真实权威资产。
 */
export function createStockReservation(stock: DisplayStock, capacity: number): StockReservation {
  const reservedByTask = new Map<string, Map<string, number>>();
  const canReserve = (sku: string): boolean => {
    if (!hasStockKey(stock.shelfStocks, sku) || !hasStockKey(stock.warehouseStocks, sku)) return false;
    return isStockCount(stock.shelfStocks[sku]) && isStockCount(stock.warehouseStocks[sku]);
  };
  return {
    take(taskId, sku, qty, attempt) {
      if (typeof taskId !== 'string' || taskId.length === 0) return false;
      if (!Number.isSafeInteger(qty) || qty <= 0) return false;
      if (!isStockCount(capacity)) return false;
      if (!canReserve(sku)) return false;
      const alreadyReserved = reservedByTask.get(taskId)?.get(sku) ?? 0;
      if (!Number.isSafeInteger(alreadyReserved + qty)) return false;
      if (!takeStock(stock.shelfStocks, sku, qty)) return false;
      let accepted = true;
      if (attempt) {
        try {
          accepted = attempt() === true;
        } catch (error) {
          returnStock(stock.shelfStocks, stock.warehouseStocks, sku, qty, capacity);
          throw error;
        }
      }
      if (!accepted) {
        returnStock(stock.shelfStocks, stock.warehouseStocks, sku, qty, capacity);
        return false;
      }
      let bySku = reservedByTask.get(taskId);
      if (!bySku) {
        bySku = new Map<string, number>();
        reservedByTask.set(taskId, bySku);
      }
      bySku.set(sku, (bySku.get(sku) ?? 0) + qty);
      return true;
    },
    commit(taskId) {
      reservedByTask.delete(taskId);
    },
    release(taskId) {
      const bySku = reservedByTask.get(taskId);
      if (!bySku) return;
      reservedByTask.delete(taskId);
      for (const [sku, qty] of bySku) {
        returnStock(stock.shelfStocks, stock.warehouseStocks, sku, qty, capacity);
      }
    },
  };
}
