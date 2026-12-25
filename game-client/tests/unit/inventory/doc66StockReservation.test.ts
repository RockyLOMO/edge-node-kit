/**
 * 66 号公共临时货位预留（core/interaction/stockTransfer.ts::createStockReservation）：
 * - 只记录本实例 / 当前场景实际取走的数量，按 owner+sku 记账；
 * - take 校验 owner / 数量 / 库存，takeStock 成功后才同步调用 accept；
 * - 拒绝或抛错立即归还本次量（抛错原样保留），只有接纳才记账；
 * - 不同工单隔离、不超取、release 幂等退本次量（满架溢出至仓库）、commit 成功清账不退货。
 */
import { describe, expect, it } from 'vitest';
import {
  createDisplayStock,
  createStockReservation,
  restockStock,
} from '../../../src/core/interaction/stockTransfer';

const CAPACITY = 10;

function makeStock(sku = 'apple', shelf = CAPACITY, warehouse = 20) {
  return createDisplayStock([sku], shelf, warehouse);
}

describe('66 号公共临时货位预留：take 校验与拒绝 / 抛错归还', () => {
  it('非法 owner / 非法数量 / 缺失 SKU / 超量均拒绝，且不调用 accept、不改库存', () => {
    const stock = makeStock('apple', 5, 20);
    const reservation = createStockReservation(stock, CAPACITY);
    let acceptCalls = 0;
    const accept = (): boolean => {
      acceptCalls += 1;
      return true;
    };
    expect(reservation.take('', 'apple', 1, accept)).toBe(false);
    expect(reservation.take(42 as unknown as string, 'apple', 1, accept)).toBe(false);
    expect(reservation.take(null as unknown as string, 'apple', 1, accept)).toBe(false);
    for (const badQty of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(reservation.take('order-a', 'apple', badQty, accept)).toBe(false);
    }
    expect(reservation.take('order-a', 'missing', 1, accept)).toBe(false);
    expect(reservation.take('order-a', '', 1, accept)).toBe(false);
    expect(reservation.take('order-a', 'apple', 6, accept)).toBe(false);
    expect(acceptCalls).toBe(0);
    expect(stock.shelfStocks).toEqual({ apple: 5 });
    expect(stock.warehouseStocks).toEqual({ apple: 20 });
    reservation.release('order-a');
    reservation.commit('order-a');
    expect(stock.shelfStocks).toEqual({ apple: 5 });
  });

  it('先扣货再同步 accept；拒绝与抛错都立即归还且不留账，抛错原样抛出', () => {
    const stock = makeStock('apple', 6, 20);
    const reservation = createStockReservation(stock, CAPACITY);
    let shelfDuringAccept = -1;
    expect(reservation.take('order-a', 'apple', 2, () => {
      shelfDuringAccept = stock.shelfStocks.apple;
      return true;
    })).toBe(true);
    expect(shelfDuringAccept).toBe(4);
    expect(stock.shelfStocks.apple).toBe(4);

    // 返回 false 拒绝：本次 3 件立刻回货架，不留账
    let rejectedCalls = 0;
    expect(reservation.take('order-b', 'apple', 3, () => {
      rejectedCalls += 1;
      return false;
    })).toBe(false);
    expect(rejectedCalls).toBe(1);
    expect(stock.shelfStocks.apple).toBe(4);
    expect(stock.warehouseStocks.apple).toBe(20);

    // 抛错：立刻归还本次量，并原样抛出错误对象
    const boom = new Error('pick failed');
    let caught: unknown;
    try {
      reservation.take('order-c', 'apple', 3, () => {
        throw boom;
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(boom);
    expect(stock.shelfStocks.apple).toBe(4);
    expect(stock.warehouseStocks.apple).toBe(20);

    // 只有 order-a 的 2 件被记录：release 只退 2 件
    reservation.release('order-a');
    expect(stock.shelfStocks.apple).toBe(6);
    expect(stock.warehouseStocks.apple).toBe(20);
  });
});

describe('66 号公共临时货位预留：工单隔离与不超取', () => {
  it('不同工单按 owner+sku 独立累计；释放或提交只影响本工单', () => {
    const stock = createDisplayStock(['apple', 'milk'], CAPACITY, 20);
    const reservation = createStockReservation(stock, CAPACITY);

    expect(reservation.take('order-a', 'apple', 2, () => true)).toBe(true);
    expect(reservation.take('order-a', 'apple', 1, () => true)).toBe(true);
    expect(reservation.take('order-a', 'milk', 3, () => true)).toBe(true);
    expect(reservation.take('order-b', 'apple', 4, () => true)).toBe(true);
    expect(stock.shelfStocks).toEqual({ apple: 3, milk: 7 });

    // 提交 order-b：清账不退货，重复提交 / 再释放都不退
    reservation.commit('order-b');
    reservation.commit('order-b');
    reservation.release('order-b');
    expect(stock.shelfStocks).toEqual({ apple: 3, milk: 7 });
    expect(stock.warehouseStocks).toEqual({ apple: 20, milk: 20 });

    // 释放 order-a：只退 order-a 的 apple 3 + milk 3
    reservation.release('order-a');
    expect(stock.shelfStocks).toEqual({ apple: 6, milk: 10 });
    expect(stock.warehouseStocks).toEqual({ apple: 20, milk: 20 });

    // order-a 后续新预留独立再记账
    expect(reservation.take('order-a', 'apple', 1, () => true)).toBe(true);
    reservation.commit('order-a');
    reservation.release('order-a');
    expect(stock.shelfStocks).toEqual({ apple: 5, milk: 10 });
  });

  it('不超取：累计取用不能超过货架真实余量，失败不消耗也不调 accept', () => {
    const stock = makeStock('apple', 5, 20);
    const reservation = createStockReservation(stock, CAPACITY);
    expect(reservation.take('order-a', 'apple', 3, () => true)).toBe(true);
    let acceptCalls = 0;
    expect(reservation.take('order-a', 'apple', 3, () => {
      acceptCalls += 1;
      return true;
    })).toBe(false);
    expect(acceptCalls).toBe(0);
    expect(stock.shelfStocks.apple).toBe(2);
    expect(reservation.take('order-a', 'apple', 2, () => true)).toBe(true);
    expect(stock.shelfStocks.apple).toBe(0);
    expect(reservation.take('order-a', 'apple', 1, () => true)).toBe(false);
    expect(stock.shelfStocks.apple).toBe(0);
    reservation.release('order-a');
    expect(stock.shelfStocks.apple).toBe(5);
    expect(stock.warehouseStocks.apple).toBe(20);
  });
});

describe('66 号公共临时货位预留：重复释放 / 补满后归还 / 成功后不退货', () => {
  it('补满后释放：本次量溢出至仓库；重复释放幂等，未知工单无副作用，总量守恒', () => {
    const stock = makeStock('apple', CAPACITY, 20);
    const reservation = createStockReservation(stock, CAPACITY);
    expect(reservation.take('order-a', 'apple', 4, () => true)).toBe(true);
    expect(stock.shelfStocks.apple).toBe(6);
    expect(restockStock(stock.shelfStocks, stock.warehouseStocks, 'apple', CAPACITY)).toBe(4);
    expect(stock.shelfStocks.apple).toBe(10);
    expect(stock.warehouseStocks.apple).toBe(16);

    reservation.release('order-a');
    expect(stock.shelfStocks.apple).toBe(10);
    expect(stock.warehouseStocks.apple).toBe(20);
    expect(stock.shelfStocks.apple + stock.warehouseStocks.apple).toBe(30);
    reservation.release('order-a');
    expect(stock.shelfStocks.apple).toBe(10);
    expect(stock.warehouseStocks.apple).toBe(20);

    // 部分空位：先上架补缺口，超容量部分溢出至仓库
    const partial = makeStock('apple', CAPACITY, 20);
    const partialReservation = createStockReservation(partial, CAPACITY);
    expect(partialReservation.take('order-b', 'apple', 5, () => true)).toBe(true);
    expect(partial.shelfStocks.apple).toBe(5);
    partial.shelfStocks.apple = 8; // 外部补货到 8，余 2 空位
    partial.warehouseStocks.apple = 17; // 与预留 5 件合计 30
    partialReservation.release('order-b');
    expect(partial.shelfStocks.apple).toBe(10);
    expect(partial.warehouseStocks.apple).toBe(20);
    partialReservation.release('order-b');
    expect(partial.shelfStocks.apple).toBe(10);
    expect(partial.warehouseStocks.apple).toBe(20);
    partialReservation.release('unknown');
    partialReservation.commit('unknown');
    expect(partial.shelfStocks.apple).toBe(10);
    expect(partial.warehouseStocks.apple).toBe(20);
  });

  it('成功后不退货：commit 清账不改变已取走库存，之后 release 无效', () => {
    const stock = makeStock('apple', CAPACITY, 20);
    const reservation = createStockReservation(stock, CAPACITY);
    expect(reservation.take('order-a', 'apple', 3, () => true)).toBe(true);
    expect(reservation.take('order-b', 'apple', 2, () => true)).toBe(true);
    expect(stock.shelfStocks.apple).toBe(5);

    reservation.commit('order-a');
    expect(stock.shelfStocks.apple).toBe(5);
    expect(stock.warehouseStocks.apple).toBe(20);
    reservation.release('order-a');
    expect(stock.shelfStocks.apple).toBe(5);
    expect(stock.warehouseStocks.apple).toBe(20);

    // 其他工单记录不被清除
    reservation.release('order-b');
    expect(stock.shelfStocks.apple).toBe(7);
    expect(stock.warehouseStocks.apple).toBe(20);

    // 重复提交 / 未知工单提交无副作用
    reservation.commit('order-a');
    reservation.commit('missing');
    reservation.commit('');
    expect(stock.shelfStocks.apple).toBe(7);

    // 同一工单提交后再次预留，只记录与释放新量
    expect(reservation.take('order-a', 'apple', 3, () => true)).toBe(true);
    reservation.commit('order-a');
    reservation.release('order-a');
    expect(stock.shelfStocks.apple).toBe(4);
    expect(stock.warehouseStocks.apple).toBe(20);
  });
});
