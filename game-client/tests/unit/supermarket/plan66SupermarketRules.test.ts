/**
 * 66 号超市 Bug 修复纯规则回归：
 * - 图2：所有在职雇员（采购帮手 / 补货员 / 收银员）禁止借、推顾客购物车，补货手推车仅限补货岗位；
 * - 推车区：员工一次只推 1 辆，不批量入账；车架槽位固定、不跳位不自动增车；
 * - 补货：真实从仓库装 SKU、逐件上架、余货回仓守恒、具体 SKU 列表可供手持 / 推车展示；
 * - 男女分卫：双门、性别门禁文案、隔墙、站位与门洞净空（半径 8 / 11 / 18）。
 */
import { describe, expect, it } from 'vitest';
import { MarketCartPool, MARKET_TOTAL_CARTS } from '../../../src/core/scene/supermarket/marketCartPool';
import { CART_DOCK_IDS, rackSlotWorldGround, MARKET_RACK_CAPACITY } from '../../../src/core/scene/supermarket/marketCartSlots';
import { MARKET_GATE_OPENINGS, MARKET_LAYOUT_WALLS, MARKET_STATION_LAYOUT, MARKET_CART_PARKED_RECT } from '../../../src/core/scene/supermarket/marketLayout';
import {
  MARKET_DIRECTED_GATES,
  MARKET_MAP_ID,
  MARKET_STATIONS,
  buildMarketEntityRegistry,
} from '../../../src/core/scene/supermarket/marketCatalog';
import { canOccupy, circleFootprint, sweepMove } from '../../../src/core/scene/navigation/collision';
import { evaluateDirectedGate, judgeDirectedGate } from '../../../src/core/scene/mapRegistry';
import { SUPERMARKET_ITEMS } from '../../../src/core/inventory/shopCatalog';
import type { Vec2 } from '../../../src/core/home/roomNav';
import { stockRevision, takeStock, returnStock } from '../../../src/core/interaction/stockTransfer';
import { transferShelfToCart } from '../../../src/core/scene/supermarket/marketCartRules';
import type { CountedCartLine } from '../../../src/core/scene/interaction/containerTransfer';

const registry = buildMarketEntityRegistry();
const colliders = registry.queryMapColliders(MARKET_MAP_ID);

function fullStocks(value: number): Record<string, number> {
  return Object.fromEntries(SUPERMARKET_ITEMS.map(item => [item.id, value]));
}

describe('图2：雇员推车校验纯规则', () => {
  async function rules() {
    return (await import('../../../src/core/scene/supermarket/marketCartRules')) as unknown as {
      canPlayerBorrowShoppingCart(s: { role: 'customer' | 'employee'; hasCart: boolean; cartPickupActive?: boolean }): { ok: boolean; code?: string; messageEn?: string; messageZh?: string };
      canPlayerPushShoppingCart(role: 'customer' | 'employee', hasCart: boolean, cartParked: boolean): boolean;
      canPlayerUseRestockTrolley(s: { role: 'customer' | 'employee'; job: string | null }): { ok: boolean; code?: string; messageZh?: string };
    };
  }

  it('顾客可借车与推车，雇员（不论岗位）一律拒绝借车和推车', async () => {
    const r = await rules();
    expect(r.canPlayerBorrowShoppingCart({ role: 'customer', hasCart: false }).ok).toBe(true);
    for (const job of ['shopping_assistant', 'stock_clerk', 'cashier', null]) {
      const verdict = r.canPlayerBorrowShoppingCart({ role: 'employee', hasCart: false });
      expect(verdict.ok, `employee borrowing cart while ${job}`).toBe(false);
      if (!verdict.ok) {
        expect(verdict.messageEn).toBeTruthy();
        expect(verdict.messageZh).toBeTruthy();
      }
      expect(r.canPlayerPushShoppingCart('employee', true, false), `employee pushing cart ${job}`).toBe(false);
      expect(r.canPlayerPushShoppingCart('employee', true, true)).toBe(false);
    }
    expect(r.canPlayerPushShoppingCart('customer', true, false)).toBe(true);
    expect(r.canPlayerPushShoppingCart('customer', true, true)).toBe(false);
  });

  it('已有车 / 借车途中重复借车拒绝；补货手推车仅限补货理货员岗位', async () => {
    const r = await rules();
    expect(r.canPlayerBorrowShoppingCart({ role: 'customer', hasCart: true }).ok).toBe(false);
    expect(r.canPlayerBorrowShoppingCart({ role: 'customer', hasCart: false, cartPickupActive: true }).ok).toBe(false);

    expect(r.canPlayerUseRestockTrolley({ role: 'employee', job: 'stock_clerk' }).ok).toBe(true);
    for (const job of ['shopping_assistant', 'cashier', null]) {
      expect(r.canPlayerUseRestockTrolley({ role: 'employee', job }).ok, `trolley for ${job}`).toBe(false);
    }
    expect(r.canPlayerUseRestockTrolley({ role: 'customer', job: null }).ok).toBe(false);
  });
});

describe('点击与长按拖放共用的货架转移', () => {
  const item = SUPERMARKET_ITEMS.find(s => s.id === 'apple')!;
  const state = () => {
    const pool = new MarketCartPool();
    pool.borrowFromRack('player');
    const shelf = fullStocks(10);
    const cart = new Map<string, CountedCartLine>();
    const current = { role: 'customer' as const, loanId: pool.loanId('player'), parked: false, open: true, busy: false, shelf, cart };
    const request = (sku = item) => ({ item: sku, loanId: current.loanId, stockVersion: stockRevision(shelf, sku.id) });
    return { pool, current, request };
  };

  it('货位取走又补回同一数字、还车后再借、错车、无车、打烊、工作状态与处理中均拒绝', () => {
    const { pool, current, request } = state();
    const stale = request();
    takeStock(current.shelf, item.id, 1);
    returnStock(current.shelf, fullStocks(0), item.id, 1, 10);
    expect(transferShelfToCart(stale, 1, current)).toEqual({ ok: false, reason: 'changed' });
    pool.returnDirectlyToRack('player');
    pool.borrowFromRack('player');
    pool.borrowFromRack('guest');
    for (const override of [
      { loanId: undefined }, { loanId: pool.loanId('player') }, { loanId: pool.loanId('guest') },
      { parked: true }, { open: false }, { busy: true }, { role: 'employee' as const },
    ]) {
      expect(transferShelfToCart(request(), 1, { ...current, ...override }).ok).toBe(false);
      expect(current.cart.size).toBe(0);
      expect(current.shelf[item.id]).toBe(10);
    }
    const sold = request();
    expect(takeStock(current.shelf, item.id, 10)).toBe(true);
    expect(transferShelfToCart(sold, 1, current)).toEqual({ ok: false, reason: 'empty' });
    expect(current.cart.size).toBe(0);
    expect(current.shelf[item.id]).toBe(0);
  });

  it('单品 4→5、全车 23→24 均只能加一次，重复释放与超量不扣库存', () => {
    for (const fullCart of [true, false]) {
      const { current, request } = state();
      for (const [index, sku] of [item, ...SUPERMARKET_ITEMS.filter(s => s !== item).slice(0, fullCart ? 4 : 0)].entries()) {
        const start = transferShelfToCart(request(sku), index === 0 || index === 4 ? 4 : 5, current);
        if (!start.ok) throw new Error(start.reason);
        current.cart = start.lines;
      }
      const qty = () => [...current.cart.values()].reduce((n, line) => n + line.qty, 0);
      expect(qty()).toBe(fullCart ? 23 : 4);
      const intent = request();
      const result = transferShelfToCart(intent, 1, current);
      if (!result.ok) throw new Error(result.reason);
      current.cart = result.lines;
      expect(transferShelfToCart(intent, 1, current).ok).toBe(false);
      expect(transferShelfToCart(request(), 1, current)).toEqual({ ok: false, reason: 'full' });
      if (fullCart) {
        const other = SUPERMARKET_ITEMS.find(s => !current.cart.has(`pantry:${s.id}`))!;
        expect(transferShelfToCart(request(other), 1, current)).toEqual({ ok: false, reason: 'full' });
        expect(current.shelf[other.id]).toBe(10);
      }
      expect(current.shelf[item.id]).toBe(5);
      expect(qty()).toBe(fullCart ? 24 : 5);
    }
  });
});

describe('推车区：单辆守恒池与固定槽位', () => {
  it('员工一次只从回收区拿 1 辆，每次只推 1 辆进车架，池子严格守恒', () => {
    const pool = new MarketCartPool(MARKET_TOTAL_CARTS);
    for (const id of ['a', 'b', 'c']) pool.borrowFromRack(id);
    for (const id of ['a', 'b', 'c']) expect(pool.depositToReturn(id)).toBe(true);
    expect(pool.returnCount).toBe(3);

    const firstPick = pool.staffPickFromReturn('sam') as unknown as number | boolean;
    expect(firstPick === true || firstPick === 1, 'one cart picked').toBe(true);
    expect(pool.carryingCount('sam')).toBe(1);
    expect(pool.returnCount).toBe(2);
    // 已经推着一辆车时不能再拿第二辆
    expect(pool.staffPickFromReturn('sam')).toBeFalsy();
    expect(pool.carryingCount('sam')).toBe(1);

    const deposited = (pool as unknown as { staffDepositOneToRack(id: string): boolean }).staffDepositOneToRack('sam');
    expect(deposited).toBe(true);
    expect(pool.carryingCount('sam')).toBe(0);
    const snap = pool.snapshot();
    expect(snap.rackCount + snap.returnCount + snap.inUseCount + snap.staffCarryingCount).toBe(MARKET_TOTAL_CARTS);
    expect(pool.staffDepositOneToRack('sam')).toBe(false);
  });

  it('车架槽位固定间距：增车时已有车辆位置不变，补位平滑不跳变', async () => {
    const slots = (await import('../../../src/core/scene/supermarket/marketCartSlots')) as unknown as {
      rackSlotLocalX(slotFromFront: number): number;
      stepRackSlotPositions(previousX: readonly number[], targetCount: number, dtMs: number): number[];
    };
    const x2 = [0, 1].map(i => slots.rackSlotLocalX(i));
    const x5 = [0, 1, 2, 3, 4].map(i => slots.rackSlotLocalX(i));
    expect(x5.slice(0, 2)).toEqual(x2); // 已有槽位坐标不随总数量改变
    expect(slots.rackSlotLocalX(0)).toBeLessThan(slots.rackSlotLocalX(1));

    // 后车平滑滑入空槽：第一步只走一小段，单调逼近、不越过目标、不停留在半路
    const start = [x2[0], x2[0]];
    const targetX1 = slots.rackSlotLocalX(1);
    let pos = start;
    let prev = pos[1];
    let movedFirstStep = 0;
    for (let f = 0; f < 90; f++) {
      pos = slots.stepRackSlotPositions(pos, 2, 16.67);
      if (f === 0) movedFirstStep = Math.abs(pos[1] - start[1]);
      expect(pos[1]).toBeLessThanOrEqual(targetX1 + 1e-6);
      expect(pos[1]).toBeGreaterThanOrEqual(prev - 1e-6);
      prev = pos[1];
    }
    expect(movedFirstStep).toBeGreaterThan(0.1);
    expect(movedFirstStep).toBeLessThan(Math.abs(targetX1 - start[1]) * 0.2);
    expect(Math.abs(pos[1] - targetX1)).toBeLessThan(0.2);
  });

  it('推车贴地平滑缓动：平滑起步与停稳，不走抛物线、不缩放', async () => {
    const glide = (await import('../../../src/core/scene/supermarket/cartGlide')) as unknown as {
      cartGlidePoint(from: Vec2, to: Vec2, elapsedMs: number, durationMs: number): { x: number; y: number; done: boolean };
    };
    const from = { x: 300, y: 350 }, to = { x: 420, y: 350 };
    const p0 = glide.cartGlidePoint(from, to, 0, 500);
    const p25 = glide.cartGlidePoint(from, to, 125, 500);
    const p50 = glide.cartGlidePoint(from, to, 250, 500);
    const p75 = glide.cartGlidePoint(from, to, 375, 500);
    const pEnd = glide.cartGlidePoint(from, to, 500, 500);
    expect(p0).toMatchObject({ x: 300, y: 350, done: false });
    expect(p25.x).toBeGreaterThan(300);
    expect(p25.x).toBeLessThan(345); // 平滑起步（慢于线性）
    expect(p50.x).toBeCloseTo(360, 4);
    expect(p75.x).toBeGreaterThan(375);
    expect(pEnd).toMatchObject({ x: 420, y: 350, done: true });
  });
});

describe('补货展示具体 SKU：仓库装货、逐件上架与回仓守恒', () => {
  async function work() {
    return (await import('../../../src/core/scene/supermarket/marketNpcWork')) as unknown as {
      MARKET_CLERK_LOAD_CAPACITY: number;
      createClerkCargo(): Record<string, number>;
      loadClerkCargoFromWarehouse(station: 'stand_produce' | 'shelf_grocery' | 'fridge_dairy', load: Record<string, number>, shelf: Readonly<Record<string, number>>, warehouse: Record<string, number>, maxUnits: number, canRestock?: (sku: string) => boolean): { sku: string; amount: number }[];
      placeOneClerkCargoItem(station: 'stand_produce' | 'shelf_grocery' | 'fridge_dairy', load: Record<string, number>, shelf: Record<string, number>, capacity?: number, canRestock?: (sku: string) => boolean): string | null;
      returnClerkCargoToWarehouse(station: 'stand_produce' | 'shelf_grocery' | 'fridge_dairy' | undefined, load: Record<string, number>, shelf: Readonly<Record<string, number>>, warehouse: Record<string, number>, capacity?: number): number;
    };
  }

  it('从仓库真实扣货装到员工载具，逐件放上货架，余货退回仓库且库存总量守恒', async () => {
    const w = await work();
    expect(w.MARKET_CLERK_LOAD_CAPACITY).toBeGreaterThanOrEqual(3);
    const shelf = fullStocks(10);
    shelf.milk = 7;
    shelf.cheese = 9;
    const warehouse = fullStocks(20);
    const load = w.createClerkCargo();
    const totalStock = () =>
      Object.values(shelf).reduce((a, b) => a + b, 0) +
      Object.values(warehouse).reduce((a, b) => a + b, 0) +
      Object.values(load).reduce((a, b) => a + b, 0);
    const before = totalStock();

    const loaded = w.loadClerkCargoFromWarehouse('fridge_dairy', load, shelf, warehouse, w.MARKET_CLERK_LOAD_CAPACITY, () => true);
    const loadedUnits = loaded.reduce((sum, l) => sum + l.amount, 0);
    expect(loadedUnits).toBe(4); // milk 3 + cheese 1
    expect(loaded.find(l => l.sku === 'milk')?.amount).toBe(3);
    expect(warehouse.milk).toBe(17); // 已真实从仓库扣出，不在两手之间凭空变货
    expect(totalStock()).toBe(before);

    // 逐件上架：每次只放 1 件到目标货架
    expect(w.placeOneClerkCargoItem('fridge_dairy', load, shelf)).toBe('milk');
    expect(shelf.milk).toBe(8);
    expect(totalStock()).toBe(before);

    // 货架被别人补满后，余货能退回仓库而不凭空消失
    shelf.milk = 10;
    shelf.cheese = 10;
    const beforeReturnTotal = totalStock();
    const returned = w.returnClerkCargoToWarehouse('fridge_dairy', load, shelf, warehouse);
    expect(returned).toBe(3); // load 还剩 milk 2 + cheese 1 = 3 件全部退回
    expect(totalStock()).toBe(beforeReturnTotal);
  });

  it('余货退回量按剩余缺口精确计算，不重复虚增仓库', async () => {
    const w = await work();
    const shelf = fullStocks(10);
    shelf.milk = 8;
    const warehouse = fullStocks(20);
    const load = w.createClerkCargo();
    w.loadClerkCargoFromWarehouse('fridge_dairy', load, shelf, warehouse, 6, () => true);
    expect(load.milk).toBe(2);
    // 货架被补到 9：还剩 1 缺口，多出的 1 件退回仓库
    shelf.milk = 9;
    const returned = w.returnClerkCargoToWarehouse('fridge_dairy', load, shelf, warehouse);
    expect(returned).toBe(1);
    expect(load.milk).toBe(1);
    expect(warehouse.milk).toBe(19);
  });
});

describe('卫生间男女分离：双门、性别门禁与空间安全', () => {
  it('北门墙上有男左女右两扇卫生间门，中间有隔墙，门内 before/after 可直线通行（半径 8/11/18）', () => {
    const men = MARKET_GATE_OPENINGS.gate_restroom_men as (typeof MARKET_GATE_OPENINGS)['gate_restroom_men'] | undefined;
    const women = MARKET_GATE_OPENINGS.gate_restroom_women as (typeof MARKET_GATE_OPENINGS)['gate_restroom_women'] | undefined;
    expect(men, 'men door missing').toBeTruthy();
    expect(women, 'women door missing').toBeTruthy();
    if (!men || !women) return;
    expect(men.spanMin).toBeLessThan(women.spanMin);
    expect(men.axis).toBe('y');
    expect(women.axis).toBe('y');
    expect(men.spanMax).toBeLessThan(women.spanMin);

    const walls = MARKET_LAYOUT_WALLS.map(w => ({ id: w.id, x: w.x, y: w.y, w: w.width, h: w.height }));
    const partition = walls.find(w => w.y < -120 && w.x > men.spanMax && w.x < women.spanMin && w.x > 2080 && w.x < 2200);
    expect(partition, 'center partition wall between men and women halves').toBeTruthy();
    if (!partition) return;
    expect(partition.h).toBeGreaterThan(200);

    for (const gate of [men, women]) {
      for (const radius of [8, 11, 18]) {
        const fp = circleFootprint(radius, 'player');
        expect(canOccupy(gate.before, fp, colliders), `${radius} before`).toBe(true);
        expect(canOccupy(gate.after, fp, colliders), `${radius} after`).toBe(true);
        const delta = { x: gate.after.x - gate.before.x, y: gate.after.y - gate.before.y };
        const sweep = sweepMove(gate.before, delta, fp, colliders);
        expect(sweep.blocked, `${radius} sweep`).toBe(false);
        expect(Math.hypot(sweep.pos.x - gate.after.x, sweep.pos.y - gate.after.y)).toBeLessThan(0.01);
        expect(canOccupy(gate.petWait, circleFootprint(radius, 'pet'), colliders), `${radius} petWait`).toBe(true);
      }
    }
  });

  it('性别门禁：女孩进不了男卫、男孩进不了女卫（带双语提示），本性别与离开方向放行，宠物门外等待', () => {
    const menGate = MARKET_DIRECTED_GATES.find(g => g.id === 'gate_restroom_men');
    const womenGate = MARKET_DIRECTED_GATES.find(g => g.id === 'gate_restroom_women');
    expect(menGate, 'men gate missing').toBeTruthy();
    expect(womenGate, 'women gate missing').toBeTruthy();
    if (!menGate || !womenGate) return;

    for (const gate of [menGate, womenGate]) {
      const ownGender = gate.id === 'gate_restroom_men' ? 'men' : 'women';
      const wrongGender = ownGender === 'men' ? 'women' : 'men';
      const opening = MARKET_GATE_OPENINGS[gate.id as keyof typeof MARKET_GATE_OPENINGS];
      const enterFrom = opening.after, enterTo = opening.before;
      const deny = judgeDirectedGate(gate, -1, { actorKind: 'player', playerGender: wrongGender });
      expect(deny.allowed, `${wrongGender} entering ${gate.id}`).toBe(false);
      expect(deny.code).toBe('RESTROOM_GENDER');
      expect(deny.messageEn).toBeTruthy();
      expect(deny.messageZh).toBeTruthy();

      expect(judgeDirectedGate(gate, -1, { actorKind: 'player', playerGender: ownGender }).allowed).toBe(true);
      // 员工不能因为 staff 身份混进异性卫生间
      expect(judgeDirectedGate(gate, -1, { actorKind: 'player', role: 'employee', playerGender: wrongGender }).allowed).toBe(false);
      // 门开着时也能判定（evaluate 走 checkPathGates 同一条路径）
      expect(evaluateDirectedGate(gate, enterFrom, enterTo, { actorKind: 'player', playerGender: wrongGender }).allowed).toBe(false);
      // 从里面离开不受性别拦截
      expect(judgeDirectedGate(gate, 1, { actorKind: 'player', playerGender: wrongGender }).allowed).toBe(true);
      // 宠物禁止入内，给本门 petWait
      const pet = judgeDirectedGate(gate, -1, { actorKind: 'pet' });
      expect(pet).toMatchObject({ allowed: false, code: 'PET_WAIT_OUTSIDE', petWaitAnchor: gate.petWaitAnchor });
    }
  });

  it('男女卫生间内所有站台站位对半径 8 / 11 / 18 都可站立', () => {
    const rrStations = MARKET_STATIONS.filter(s => s.id.includes('restroom'));
    expect(rrStations.length).toBe(8);
    for (const st of rrStations) {
      for (const radius of [8, 11, 18]) {
        expect(canOccupy({ x: st.standX, y: st.standY }, circleFootprint(radius, 'player'), colliders), `${st.id} r=${radius}`).toBe(true);
      }
    }
    // 两张独立子图各有两只马桶
    const menToilets = rrStations.filter(s => s.id.startsWith('restroom_toilet_m'));
    const womenToilets = rrStations.filter(s => s.id.startsWith('restroom_toilet_w'));
    expect(menToilets.length).toBe(2);
    expect(womenToilets.length).toBe(2);
    expect(Math.max(...menToilets.map(s => s.x))).toBeLessThan(Math.min(...womenToilets.map(s => s.x)));
    // 马桶都在内部靠顶部（北墙侧），站姿在马桶南侧接近
    for (const t of [...menToilets, ...womenToilets]) {
      expect(t.y).toBeLessThan(0);
      expect(t.standY).toBeGreaterThan(t.y);
    }
  });
});

describe('购物车架的左右进出与占地', () => {
  it.each(CART_DOCK_IDS)('%s 玩家停在下方、第一辆靠左、七个位置都在同一车轨内', id => {
    const { at, floor, stand } = MARKET_STATION_LAYOUT[id];
    const left = at.x + floor.x;
    expect(stand.y).toBeGreaterThan(at.y);
    expect(stand.x).toBeLessThan(left);
    expect(canOccupy(stand, circleFootprint(18, 'player'), colliders)).toBe(true);
    const slots = Array.from({ length: MARKET_RACK_CAPACITY }, (_, i) => rackSlotWorldGround(id, i));
    expect(slots[0].x).toBeGreaterThan(left);
    expect(slots.at(-1)!.x + 150 * .33).toBeLessThan(left + floor.width);
    for (const [index, slot] of slots.entries()) {
      expect(slot.y).toBe(at.y);
      if (index) expect(slot.x).toBeGreaterThan(slots[index - 1].x);
    }
  });
  it('结算还车架与门洞、餐饮停车位各有独立空间', () => {
    const { at, floor, stand } = MARKET_STATION_LAYOUT.cart_return;
    const gate = MARKET_GATE_OPENINGS.gate_checkout_exit;
    expect(at.x + floor.x).toBeGreaterThan(gate.after.x + 18);
    expect(stand.x).toBeGreaterThan(gate.linePos + 18);
    expect(at.x + floor.x + floor.width).toBeLessThan(MARKET_CART_PARKED_RECT.x - 36);
    expect(stand.y - 18).toBeGreaterThan(gate.spanMin);
    expect(stand.y + 18).toBeLessThan(gate.spanMax);
  });
});
