/**
 * 66 号场景临时库存公共纯规则（core/interaction/stockTransfer.ts）：
 * 满架 / 余量 / 溢出 / 无效计数 / 不丢 / 无负数 / 原子扣减 / 限量转移；
 * 超市业务配置（marketNpcWork / marketCommerce）真实复用同一套规则，不触碰真实权威经济服务。
 */
import { describe, expect, it } from 'vitest';
import {
  createDisplayStock,
  createStockReservation,
  isStockCount,
  restockStock,
  returnStock,
  stockDeficit,
  stockRestockable,
  stockShortage,
  takeFirstAvailableStock,
  takeStock,
  transferStock,
} from '../../../src/core/interaction/stockTransfer';
import {
  MARKET_SHELF_CAPACITY,
  applyMarketShelfRestock,
  marketRestockPlan,
  marketShelfSkus,
  takeMarketShelfItem,
} from '../../../src/core/scene/supermarket/marketNpcWork';
import { createRestockTask } from '../../../src/core/scene/supermarket/marketCommerce';
import { Rng } from '../../../src/core/rng';

describe('66 号公共场景库存规则：createDisplayStock / 安全计数', () => {
  it('按 SKU 建独立货架与仓库记录，重复/空 SKU 跳过，非法容量归零不产生负数', () => {
    const stock = createDisplayStock(['apple', 'milk'], 10, 20);
    expect(stock).toEqual({
      shelfStocks: { apple: 10, milk: 10 },
      warehouseStocks: { apple: 20, milk: 20 },
    });
    stock.shelfStocks.apple = 3;
    expect(stock.warehouseStocks.apple).toBe(20);
    expect(createDisplayStock(['apple', 'milk'], 10, 20).shelfStocks.apple).toBe(10);

    expect(createDisplayStock(['apple', 'apple', ''], 4, 2)).toEqual({
      shelfStocks: { apple: 4 },
      warehouseStocks: { apple: 2 },
    });
    expect(Object.keys(createDisplayStock([], 10, 20).shelfStocks)).toEqual([]);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = createDisplayStock(['apple'], bad, bad);
      expect(invalid.shelfStocks.apple).toBe(0);
      expect(invalid.warehouseStocks.apple).toBe(0);
    }
    const proto = createDisplayStock(['__proto__'], 1, 2);
    expect(Object.hasOwn(proto.shelfStocks, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(proto.shelfStocks)).toBe(Object.prototype);
    expect(proto.shelfStocks['__proto__']).toBe(1);
    expect(proto.warehouseStocks['__proto__']).toBe(2);
  });

  it('安全计数只认非负安全整数，非法计数不被库存业务规则当成库存', () => {
    for (const value of [0, 1, 10, Number.MAX_SAFE_INTEGER]) expect(isStockCount(value)).toBe(true);
    for (const value of [-1, 1.5, NaN, Infinity, -Infinity, '1', null, undefined, {}, Number.MAX_SAFE_INTEGER + 1]) {
      expect(isStockCount(value)).toBe(false);
    }
    expect(isStockCount(-0)).toBe(true);
    expect(isStockCount(Number.MIN_SAFE_INTEGER)).toBe(false);
    expect(isStockCount(Number.MIN_VALUE)).toBe(false);
    expect(isStockCount(true)).toBe(false);
    expect(isStockCount([])).toBe(false);

    // 原规则继续复用：非法计数不被业务当成库存（非法容量 / 备货归零、非法货架量不产生缺口、补货计划跳过）
    expect(createDisplayStock(['apple'], Number.MAX_SAFE_INTEGER + 1, -1)).toEqual({
      shelfStocks: { apple: 0 },
      warehouseStocks: { apple: 0 },
    });
    expect(stockShortage({ apple: -1 }, 'apple', 10)).toBe(0);
    const skus = marketShelfSkus('shelf_grocery');
    const first = skus[0]!;
    expect(marketRestockPlan('shelf_grocery', { [first]: -1 }, { [first]: 5 })).toEqual([]);
    expect(marketRestockPlan('shelf_grocery', { [first]: 7 }, { [first]: 2.5 })).toEqual([]);
  });
});

describe('66 号公共场景库存规则：takeStock 原子扣减', () => {
  it('满架 / 余量：足量才扣，按量扣后余量正确、扣到 0 不为负', () => {
    const stock = { apple: 10 };
    expect(takeStock(stock, 'apple', 4)).toBe(true);
    expect(stock).toEqual({ apple: 6 });
    expect(takeStock(stock, 'apple', 6)).toBe(true);
    expect(stock).toEqual({ apple: 0 });
    expect(takeStock(stock, 'apple', 1)).toBe(false);
    expect(stock).toEqual({ apple: 0 });
  });

  it('不足、非法数量、缺失 / 非法格子全部拒绝且一字不改，不部分扣减', () => {
    const stock: Record<string, number> = { apple: 3, nan: Number.NaN, frac: 2.5, inf: Infinity };
    const snapshot = { ...stock };
    expect(takeStock(stock, 'apple', 4)).toBe(false);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(takeStock(stock, 'apple', bad)).toBe(false);
    }
    expect(takeStock(stock, 'missing', 1)).toBe(false);
    for (const sku of ['nan', 'frac', 'inf']) expect(takeStock(stock, sku, 1)).toBe(false);
    expect(stock).toEqual(snapshot);
    expect(Object.hasOwn(stock, 'missing')).toBe(false);
    expect(stock.apple).toBe(3);
  });
});

describe('66 号公共场景库存规则：returnStock 归还溢出退仓', () => {
  it('满架全退仓、余量优先上架并退溢出、空架超量只上到上限、总量不丢', () => {
    const fullShelf = { apple: 10 };
    const fullWh = { apple: 5 };
    expect(returnStock(fullShelf, fullWh, 'apple', 4, 10)).toBe(0);
    expect(fullShelf).toEqual({ apple: 10 });
    expect(fullWh).toEqual({ apple: 9 });
    expect(fullShelf.apple + fullWh.apple).toBe(10 + 5 + 4);

    const shelf = { apple: 8 };
    const wh = { apple: 3 };
    expect(returnStock(shelf, wh, 'apple', 5, 10)).toBe(2);
    expect(shelf).toEqual({ apple: 10 });
    expect(wh).toEqual({ apple: 6 });
    expect(shelf.apple + wh.apple).toBe(8 + 3 + 5);

    const emptyShelf = { apple: 0 };
    const emptyWh = { apple: 0 };
    expect(returnStock(emptyShelf, emptyWh, 'apple', 13, 10)).toBe(10);
    expect(emptyShelf).toEqual({ apple: 10 });
    expect(emptyWh).toEqual({ apple: 3 });
    expect(emptyShelf.apple + emptyWh.apple).toBe(13);

    const shelf2 = { apple: 6 };
    const wh2 = { apple: 4 };
    expect(returnStock(shelf2, wh2, 'apple', 2, 10)).toBe(2);
    expect(shelf2).toEqual({ apple: 8 });
    expect(wh2).toEqual({ apple: 4 });

    // 货架原本超过上限：不压低货架，归还量全进仓库，货不丢也不为负
    const overShelf = { apple: 12 };
    const overWh = { apple: 1 };
    expect(returnStock(overShelf, overWh, 'apple', 4, 10)).toBe(0);
    expect(overShelf).toEqual({ apple: 12 });
    expect(overWh).toEqual({ apple: 5 });
    expect(overShelf.apple + overWh.apple).toBe(12 + 1 + 4);

    // 容量 0：全部退仓
    const zeroShelf = { apple: 0 };
    const zeroWh = { apple: 0 };
    expect(returnStock(zeroShelf, zeroWh, 'apple', 3, 0)).toBe(0);
    expect(zeroShelf).toEqual({ apple: 0 });
    expect(zeroWh).toEqual({ apple: 3 });
  });

  it('无效计数 / 缺键 / 非法容量 / 结果不安全一律拒绝不写', () => {
    const cases: Array<{
      shelf: Record<string, number>;
      wh: Record<string, number>;
      count: number;
      capacity: number;
    }> = [
      { shelf: { apple: 8 }, wh: { apple: 2 }, count: 0, capacity: 10 },
      { shelf: { apple: 8 }, wh: { apple: 2 }, count: -1, capacity: 10 },
      { shelf: { apple: 8 }, wh: { apple: 2 }, count: 1.5, capacity: 10 },
      { shelf: { apple: 8 }, wh: { apple: 2 }, count: Number.NaN, capacity: 10 },
      { shelf: { apple: 8 }, wh: { apple: 2 }, count: Number.POSITIVE_INFINITY, capacity: 10 },
      { shelf: { apple: 8 }, wh: { apple: 2 }, count: 1, capacity: -1 },
      { shelf: { apple: 8 }, wh: { apple: 2 }, count: 1, capacity: 10.5 },
      { shelf: { apple: 8 }, wh: { apple: 2 }, count: 1, capacity: Number.NaN },
      { shelf: { apple: Number.NaN }, wh: { apple: 2 }, count: 1, capacity: 10 },
      { shelf: { apple: -1 }, wh: { apple: 2 }, count: 1, capacity: 10 },
      { shelf: { apple: 8 }, wh: { apple: -1 }, count: 1, capacity: 10 },
      { shelf: { apple: 8 }, wh: { apple: 2.5 }, count: 1, capacity: 10 },
      // 仓库计数加上溢出会超过安全整数：两格都不写
      { shelf: { apple: 10 }, wh: { apple: Number.MAX_SAFE_INTEGER }, count: 1, capacity: 10 },
    ];
    for (const c of cases) {
      const shelfBefore = { ...c.shelf };
      const whBefore = { ...c.wh };
      expect(returnStock(c.shelf, c.wh, 'apple', c.count, c.capacity)).toBe(0);
      expect(c.shelf).toEqual(shelfBefore);
      expect(c.wh).toEqual(whBefore);
    }

    const shelf = { apple: 8 };
    const warehouse = { banana: 2 };
    expect(returnStock(shelf, warehouse, 'apple', 1, 10)).toBe(0);
    expect(shelf).toEqual({ apple: 8 });
    expect(warehouse).toEqual({ banana: 2 });
    expect(Object.hasOwn(warehouse, 'apple')).toBe(false);

    const shelfOnly: Record<string, number> = { apple: 8 };
    const warehouseWithSku: Record<string, number> = { apple: 2 };
    expect(returnStock(shelfOnly, warehouseWithSku, 'milk', 1, 10)).toBe(0);
    expect(shelfOnly).toEqual({ apple: 8 });
    expect(warehouseWithSku).toEqual({ apple: 2 });
    expect(Object.hasOwn(shelfOnly, 'milk')).toBe(false);
  });

  it('拿取后归还往返守恒，无负数', () => {
    const stock = createDisplayStock(['apple'], 10, 20);
    expect(takeStock(stock.shelfStocks, 'apple', 4)).toBe(true);
    expect(stock.shelfStocks.apple).toBe(6);
    expect(returnStock(stock.shelfStocks, stock.warehouseStocks, 'apple', 4, 10)).toBe(4);
    expect(stock.shelfStocks.apple).toBe(10);
    expect(stock.warehouseStocks.apple).toBe(20);
    expect(stock.shelfStocks.apple + stock.warehouseStocks.apple).toBe(30);
  });
});

describe('66 号公共场景库存规则：缺口与限量货位转移', () => {
  it('缺口与可补量只读，非法 / 缺键 / 满架 / 仓库不足都安全', () => {
    expect(stockDeficit(7, 10)).toBe(3);
    expect(stockDeficit(10, 10)).toBe(0);
    expect(stockDeficit(12, 10)).toBe(0);
    expect(stockDeficit(Number.NaN, 10)).toBe(0);
    expect(stockDeficit(7, -1)).toBe(0);
    expect(stockDeficit(7, 10.5)).toBe(0);

    expect(stockShortage({ apple: 7 }, 'apple', 10)).toBe(3);
    expect(stockShortage({ apple: 10 }, 'apple', 10)).toBe(0);
    expect(stockShortage({ apple: 7 }, 'milk', 10)).toBe(0);
    expect(stockShortage({ apple: Number.NaN }, 'apple', 10)).toBe(0);

    expect(stockRestockable({ apple: 7 }, { apple: 2 }, 'apple', 10)).toBe(2);
    expect(stockRestockable({ apple: 7 }, { apple: 20 }, 'apple', 10)).toBe(3);
    expect(stockRestockable({ apple: 10 }, { apple: 20 }, 'apple', 10)).toBe(0);
    expect(stockRestockable({ apple: 7 }, { apple: 0 }, 'apple', 10)).toBe(0);
    expect(stockRestockable({ apple: 7 }, { banana: 20 }, 'apple', 10)).toBe(0);
    expect(stockRestockable({ apple: 7 }, { apple: Number.NaN }, 'apple', 10)).toBe(0);
    const shelf = { apple: 7 };
    const warehouse = { apple: 2 };
    stockRestockable(shelf, warehouse, 'apple', 10);
    expect(shelf).toEqual({ apple: 7 });
    expect(warehouse).toEqual({ apple: 2 });
  });

  it('restockStock 原子限量上架且守恒；非法 / 缺键 / 满架不写', () => {
    const shelf = { apple: 7 };
    const warehouse = { apple: 2 };
    expect(restockStock(shelf, warehouse, 'apple', 10)).toBe(2);
    expect(shelf).toEqual({ apple: 9 });
    expect(warehouse).toEqual({ apple: 0 });
    expect(shelf.apple + warehouse.apple).toBe(9);
    expect(restockStock(shelf, warehouse, 'apple', 10)).toBe(0);
    expect(shelf).toEqual({ apple: 9 });
    expect(warehouse).toEqual({ apple: 0 });

    const full = { apple: 10 };
    const stock = { apple: 20 };
    expect(restockStock(full, stock, 'apple', 10)).toBe(0);
    expect(full).toEqual({ apple: 10 });
    expect(stock).toEqual({ apple: 20 });

    const missingShelf = { apple: 7 };
    const missingWh = { banana: 20 };
    expect(restockStock(missingShelf, missingWh, 'apple', 10)).toBe(0);
    expect(missingShelf).toEqual({ apple: 7 });
    expect(missingWh).toEqual({ banana: 20 });

    const badShelf = { apple: Number.NaN };
    const goodWh = { apple: 20 };
    expect(restockStock(badShelf, goodWh, 'apple', 10)).toBe(0);
    expect(Number.isNaN(badShelf.apple)).toBe(true);
    expect(goodWh).toEqual({ apple: 20 });

    const goodShelf = { apple: 7 };
    const badWh = { apple: -1 };
    expect(restockStock(goodShelf, badWh, 'apple', 10)).toBe(0);
    expect(goodShelf).toEqual({ apple: 7 });
    expect(badWh).toEqual({ apple: -1 });
    expect(restockStock(goodShelf, goodWh, 'apple', -1)).toBe(0);
    expect(goodShelf).toEqual({ apple: 7 });
    expect(goodWh).toEqual({ apple: 20 });
  });

  it('transferStock 精确转移全有或全无，不丢货不溢出', () => {
    const a = { apple: 8 };
    const b = { apple: 2 };
    expect(transferStock(a, b, 'apple', 5)).toBe(true);
    expect(a).toEqual({ apple: 3 });
    expect(b).toEqual({ apple: 7 });
    expect(a.apple + b.apple).toBe(10);
    expect(transferStock(a, b, 'apple', 4)).toBe(false);
    expect(a).toEqual({ apple: 3 });
    expect(b).toEqual({ apple: 7 });
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity]) {
      expect(transferStock(a, b, 'apple', bad)).toBe(false);
    }
    expect(transferStock(a, b, 'milk', 1)).toBe(false);
    expect(transferStock(a, { apple: -1 }, 'apple', 1)).toBe(false);
    expect(a).toEqual({ apple: 3 });
    expect(b).toEqual({ apple: 7 });

    const src = { apple: 2 };
    const big = { apple: Number.MAX_SAFE_INTEGER };
    expect(transferStock(src, big, 'apple', 1)).toBe(false);
    expect(src).toEqual({ apple: 2 });
    expect(big).toEqual({ apple: Number.MAX_SAFE_INTEGER });
  });

  it('takeFirstAvailableStock 按 SKU 顺序跳过 0 / 非法 / 不足，原子扣减返回余量', () => {
    const stock: Record<string, number> = { a: 0, b: Number.NaN, c: 5, d: 1 };
    expect(takeFirstAvailableStock(['a', 'b', 'c', 'd'], stock, 2)).toEqual({ sku: 'c', remaining: 3 });
    expect(stock).toEqual({ a: 0, b: Number.NaN, c: 3, d: 1 });
    expect(takeFirstAvailableStock(['a', 'b', 'd'], stock, 2)).toBeNull();
    expect(stock.d).toBe(1);
    expect(takeFirstAvailableStock(['d'], stock, 1)).toEqual({ sku: 'd', remaining: 0 });
    expect(takeFirstAvailableStock(['d'], stock, 0)).toBeNull();
    expect(takeFirstAvailableStock(['d'], stock, 1.5)).toBeNull();
    expect(stock).toEqual({ a: 0, b: Number.NaN, c: 3, d: 0 });
  });
});

describe('66 号公共场景库存规则：createStockReservation 工单预留', () => {
  it('取货回调成功才扣减并记预留；回调失败 / 异常 / 不足 / 非法都不丢货', () => {
    const stock = createDisplayStock(['apple'], 10, 20);
    const reservation = createStockReservation(stock, 10);

    let calls = 0;
    expect(reservation.take('task-1', 'apple', 3, () => { calls += 1; return true; })).toBe(true);
    expect(calls).toBe(1);
    expect(stock.shelfStocks.apple).toBe(7);
    expect(stock.warehouseStocks.apple).toBe(20);

    // 回调拒绝：扣掉的货立刻退回，不记预留
    expect(reservation.take('task-2', 'apple', 2, () => false)).toBe(false);
    expect(stock.shelfStocks.apple).toBe(7);
    expect(stock.warehouseStocks.apple).toBe(20);

    // 回调抛错：同样先退货再抛出
    expect(() => reservation.take('task-3', 'apple', 2, () => { throw new Error('pick failed'); })).toThrow('pick failed');
    expect(stock.shelfStocks.apple).toBe(7);
    expect(stock.warehouseStocks.apple).toBe(20);

    // 库存不足 / 非法数量 / 非法任务 id：不调用回调、不扣减
    let deniedCalls = 0;
    const deny = () => { deniedCalls += 1; return true; };
    expect(reservation.take('task-4', 'apple', 8, deny)).toBe(false);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(reservation.take('task-4', 'apple', bad, deny)).toBe(false);
    }
    expect(reservation.take('', 'apple', 1, deny)).toBe(false);
    expect(reservation.take('task-4', 'milk', 1, deny)).toBe(false);
    expect(deniedCalls).toBe(0);
    expect(stock.shelfStocks.apple).toBe(7);
    expect(stock.warehouseStocks.apple).toBe(20);
  });

  it('release 退回已取货（满架溢出入仓、可重复调用不双退）；commit 确认取走不再退回', () => {
    const stock = createDisplayStock(['apple'], 10, 20);
    const reservation = createStockReservation(stock, 10);

    expect(reservation.take('task-a', 'apple', 4)).toBe(true);
    expect(stock.shelfStocks.apple).toBe(6);
    expect(stock.warehouseStocks.apple).toBe(20);
    reservation.release('task-a');
    expect(stock.shelfStocks.apple).toBe(10);
    expect(stock.warehouseStocks.apple).toBe(20);
    reservation.release('task-a');
    expect(stock.shelfStocks.apple).toBe(10);
    expect(stock.warehouseStocks.apple).toBe(20);

    // 取走后再被别人补满货架：释放时放不下，溢出的 4 件退仓，总量守恒不丢
    expect(reservation.take('task-b', 'apple', 4)).toBe(true);
    expect(stock.shelfStocks.apple).toBe(6);
    expect(restockStock(stock.shelfStocks, stock.warehouseStocks, 'apple', 10)).toBe(4);
    expect(stock.shelfStocks.apple).toBe(10);
    expect(stock.warehouseStocks.apple).toBe(16);
    reservation.release('task-b');
    expect(stock.shelfStocks.apple).toBe(10);
    expect(stock.warehouseStocks.apple).toBe(20);
    expect(stock.shelfStocks.apple + stock.warehouseStocks.apple).toBe(30);

    // commit：货归工单，不再回退；之后 release 不补回
    expect(reservation.take('task-c', 'apple', 4)).toBe(true);
    expect(stock.shelfStocks.apple).toBe(6);
    reservation.commit('task-c');
    reservation.release('task-c');
    expect(stock.shelfStocks.apple).toBe(6);
    expect(stock.warehouseStocks.apple).toBe(20);

    // 同一工单多个 SKU 取货后一次释放
    const multi = createDisplayStock(['apple', 'milk'], 10, 20);
    const multiReservation = createStockReservation(multi, 10);
    expect(multiReservation.take('task-d', 'apple', 2)).toBe(true);
    expect(multiReservation.take('task-d', 'milk', 3)).toBe(true);
    expect(multi.shelfStocks).toEqual({ apple: 8, milk: 7 });
    multiReservation.release('task-d');
    expect(multi.shelfStocks).toEqual({ apple: 10, milk: 10 });
    expect(multi.warehouseStocks).toEqual({ apple: 20, milk: 20 });
  });
});

describe('66 号超市业务配置真实复用公共库存规则', () => {
  it('站台用 createDisplayStock 初始化；顾客拿取、员工补货、玩家归还同一规则且守恒', () => {
    const skus = marketShelfSkus('shelf_grocery');
    const first = skus[0]!;
    const stock = createDisplayStock(skus, MARKET_SHELF_CAPACITY, 20);
    expect(stock.shelfStocks[first]).toBe(10);
    expect(stock.warehouseStocks[first]).toBe(20);

    expect(takeMarketShelfItem('shelf_grocery', stock.shelfStocks)).toEqual({ sku: first, remaining: 9 });
    expect(takeStock(stock.shelfStocks, first, 2)).toBe(true);
    expect(stock.shelfStocks[first]).toBe(7);
    expect(marketRestockPlan('shelf_grocery', stock.shelfStocks, stock.warehouseStocks, () => true)).toEqual([
      { sku: first, shelf: 7, warehouse: 20, amount: 3 },
    ]);
    expect(applyMarketShelfRestock('shelf_grocery', stock.shelfStocks, stock.warehouseStocks, () => true)).toEqual([
      { sku: first, amount: 3 },
    ]);
    expect(stock.shelfStocks[first]).toBe(10);
    expect(stock.warehouseStocks[first]).toBe(17);

    expect(returnStock(stock.shelfStocks, stock.warehouseStocks, first, 4, MARKET_SHELF_CAPACITY)).toBe(0);
    expect(stock.shelfStocks[first]).toBe(10);
    expect(stock.warehouseStocks[first]).toBe(21);
    expect(takeStock(stock.shelfStocks, first, 2)).toBe(true);
    expect(returnStock(stock.shelfStocks, stock.warehouseStocks, first, 5, MARKET_SHELF_CAPACITY)).toBe(2);
    expect(stock.shelfStocks[first]).toBe(10);
    expect(stock.warehouseStocks[first]).toBe(24);
    // 初始 30；先拿 1+2、再拿 2 = 5；归还 4+5 = 9 → 30 - 5 + 9 = 34
    expect(stock.shelfStocks[first] + stock.warehouseStocks[first]).toBe(34);
  });

  it('玩家补货任务 createRestockTask 读取公共计数与缺口，不改写传入库存', () => {
    const skus = marketShelfSkus('shelf_grocery');
    const first = skus[0]!;
    const stock = createDisplayStock(skus, MARKET_SHELF_CAPACITY, 20);
    expect(takeStock(stock.shelfStocks, first, 4)).toBe(true);
    const before = JSON.stringify(stock);
    const task = createRestockTask(2, new Rng('doc66-stock-transfer'), stock.shelfStocks, 'restock_transfer', stock.warehouseStocks);
    expect(task.lines).toEqual([{
      skuId: first,
      en: expect.any(String),
      zh: expect.any(String),
      icon: expect.any(String),
      currentShelf: 6,
      targetShelf: 10,
      neededQty: 4,
    }]);
    expect(task.totalNeeded).toBe(4);
    expect(JSON.stringify(stock)).toBe(before);
  });
});
