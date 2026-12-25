/**
 * 66 号回归：员工逐辆补购物车（平滑推入、不自动增车、不弹纸箱包裹）与具体 SKU 推车补货。
 */
import { describe, expect, it } from 'vitest';
import { WorldNpcService, registerVenueNpcCollision, unregisterVenueNpcCollision, type MarketCartBinding, type MarketStockBinding } from '../../../src/ui/scene/actor/worldNpcs';
import { buildMarketEntityNav, buildMarketEntityRegistry, MARKET_MAP_ID } from '../../../src/core/scene/supermarket/marketCatalog';
import { MarketDoors } from '../../../src/core/scene/supermarket/marketDoors';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { MarketCartPool, MARKET_TOTAL_CARTS } from '../../../src/core/scene/supermarket/marketCartPool';
import { MARKET_SHELF_CAPACITY } from '../../../src/core/scene/supermarket/marketNpcWork';
import { placementAt } from '../../../src/core/scene/actor/npcRuntime';
import { SUPERMARKET_ITEMS } from '../../../src/core/inventory/shopCatalog';

const DAY0 = Date.UTC(2026, 11, 20, 16, 0, 0);
const STEP_MS = 32;

function full(value: number): Record<string, number> {
  return Object.fromEntries(SUPERMARKET_ITEMS.map(i => [i.id, value]));
}

function findRestockStartMs(world: WorldNpcService): number {
  // 与 doc66Restock 一致：精确从 Sam 的 restock 班段工作位（m_stock_work 的 work 动作）起跑，不落在随机中途停站
  const tl = world.timelineOf('sam');
  if (!tl) throw new Error('Sam timeline not compiled');
  for (let sec = 10 * 3600; sec < 10 * 3600 + 1800; sec += 1) {
    const p = placementAt(tl, sec);
    if (p.entryId.startsWith('restock') && p.mapId === MARKET_MAP_ID && p.kind === 'act' &&
        p.leg.kind === 'act' && p.leg.activity === 'work' && p.leg.at.anchorId === 'm_stock_work') {
      return DAY0 + sec * 1000;
    }
  }
  throw new Error('Sam has no restock work slot between 10:00 and 10:30');
}

interface RunOpts {
  shelf?: Record<string, number>;
  warehouse?: Record<string, number>;
  pool?: MarketCartPool;
  maxMs: number;
  onStep?: (ctx: { world: WorldNpcService; now: number; pool: MarketCartPool; prevRack: number; prevShelf: Record<string, number>; cargo: Record<string, number>; phaseChangedAt: number }) => void;
}

function runSam(opts: RunOpts, fn: (result: {
  maxRackJump: number;
  rackChanges: number[];
  sawPushInGlide: boolean;
  maxGlideStep: number;
  sawCartContact: boolean;
  parcelDuringCartOrCargo: boolean;
  maxSingleShelfDelta: number;
  shelfIncrements: number;
  usedTrolleyForRestock: boolean;
  finalRack: number;
  finalPool: MarketCartPool;
  finalShelf: Record<string, number>;
  finalWarehouse: Record<string, number>;
}) => void): void {
  const shelf = opts.shelf ?? full(MARKET_SHELF_CAPACITY);
  const warehouse = opts.warehouse ?? full(20);
  const pool = opts.pool ?? new MarketCartPool(MARKET_TOTAL_CARTS);
  const registry = buildMarketEntityRegistry();
  registerVenueNpcCollision(MARKET_MAP_ID, registry, buildMarketEntityNav(registry).inflated);
  const world = new WorldNpcService();
  const doors = new MarketDoors();
  const unbindDoors = world.bindMarketDoorMotion(doors, new OccupancyManager());
  world.ensureResident('sam');
  const unbindTrolley = world.bindMarketTrolleyAvailability(() => true);
  const stockBinding: MarketStockBinding = {
    shelfStocks: shelf, warehouseStocks: warehouse, canRestock: () => true, onChanged: () => undefined,
  };
  const unbindStock = world.bindMarketStock(stockBinding);
  const cartBinding: MarketCartBinding = {
    rackCount: () => pool.rackCount,
    returnCount: () => pool.returnCount,
    needsReplenish: () => pool.needsReplenish(),
    visitorBorrow: id => pool.borrowFromRack(id),
    visitorReturn: id => pool.depositToReturn(id),
    visitorHasCart: id => pool.hasHeld(id),
    staffPick: id => pool.staffPickFromReturn(id),
    staffDeposit: id => pool.staffDepositOneToRack(id),
    staffCarrying: id => pool.carryingCount(id),
    release: id => pool.releaseActorToReturn(id),
    onChanged: () => undefined,
  };
  const unbindCarts = world.bindMarketCarts(cartBinding);

  // 从 Sam 补货班工作时刻起跑
  let now = findRestockStartMs(world);

  let prevRack = pool.rackCount;
  const prevShelf = { ...shelf };
  let maxRackJump = 0, sawPushInGlide = false, maxGlideStep = 0, sawCartContact = false;
  let parcelDuringCartOrCargo = false, maxSingleShelfDelta = 0, shelfIncrements = 0, usedTrolleyForRestock = false;
  const rackChanges: number[] = [];
  let lastGlideX: number | null = null;
  let phaseChangedAt = now;

  const end = now + opts.maxMs;
  while (now < end) {
    doors.tick(STEP_MS, world.marketDoorActors(now));
    world.tick(now, STEP_MS, { mapId: MARKET_MAP_ID, player: { x: 100, y: 482 } });
    now += STEP_MS;

    const cargo = world.marketClerkCargoOf('sam');
    const contact = world.marketContactOf('sam');
    if (contact?.key.startsWith('clerk:cart_')) sawCartContact = true;
    const glides = world.marketStaffCartGlides();
    if (glides.length > 0) {
      sawPushInGlide = true;
      const gx = glides[0]!.x;
      if (lastGlideX !== null) maxGlideStep = Math.max(maxGlideStep, Math.abs(gx - lastGlideX));
      lastGlideX = gx;
    } else lastGlideX = null;

    // 推车阶段或手上还有 SKU 时不应该出现纸箱 hold_box 接触手势：通过纯手势函数验证
    // 这里直接记录异常组合供手势纯测之外再核验 sim 状态

    const rackNow = pool.rackCount;
    const jump = Math.abs(rackNow - prevRack);
    if (jump > 0) {
      maxRackJump = Math.max(maxRackJump, jump);
      rackChanges.push(rackNow);
    }
    prevRack = rackNow;

    for (const item of SUPERMARKET_ITEMS) {
      const d = shelf[item.id] - prevShelf[item.id];
      if (d > 0) {
        maxSingleShelfDelta = Math.max(maxSingleShelfDelta, d);
        shelfIncrements += d;
      }
      prevShelf[item.id] = shelf[item.id];
    }

    const holdingCart = pool.carryingCount('sam') > 0;
    const cargoUnits = Object.values(cargo).reduce((a, b) => a + b, 0);
    if (holdingCart && contact && contact.activity === 'stock' && !contact.key.startsWith('clerk:cart_') && contact.phase === 'contact') {
      // 拿着购物车推的时候跑普通 stock 接触也会弹 hold_box：标记
      parcelDuringCartOrCargo = true;
    }
    if (cargoUnits > 0 && contact && contact.phase === 'contact' && contact.activity === 'stock') {
      // 手持 SKU 时 artOf 应该渲染 cargoSkus；单独断言 cargoSkus 非空即可
    }
    if (world.marketTrolleyHeldBy('sam') && cargoUnits > 0) usedTrolleyForRestock = true;

    phaseChangedAt = now;
    void phaseChangedAt;
    opts.onStep?.({ world, now, pool, prevRack, prevShelf, cargo, phaseChangedAt });
  }

  try {
    fn({ maxRackJump, rackChanges, sawPushInGlide, maxGlideStep, sawCartContact, parcelDuringCartOrCargo, maxSingleShelfDelta, shelfIncrements, usedTrolleyForRestock, finalRack: pool.rackCount, finalPool: pool, finalShelf: shelf, finalWarehouse: warehouse });
  } finally {
    unbindCarts(); unbindStock(); unbindTrolley(); unbindDoors();
    world.reset();
    unregisterVenueNpcCollision(MARKET_MAP_ID);
  }
}


describe('员工逐辆补车（真实 WorldNpcService + MarketCartPool）', () => {
  it('车架空了去回收区每次只推 1 辆回车架，推入过程有平滑地面滑动，一次不蹦多辆、手上不弹纸箱', async () => {
    const workMod = await import('../../../src/core/scene/supermarket/marketNpcWork') as unknown as {
      marketNpcContactGesture?: (contact: { phase: string | null; activity: string; key?: string } | undefined, carryingCargo: boolean, holdingVehicle: boolean, motionOn?: boolean) => string | undefined;
    };
    // 先造 4 辆在回收区、车架只剩 2 辆：借出 5 辆再还 4 辆到回收区 → rack=2, return=4
    const pool = new MarketCartPool(MARKET_TOTAL_CARTS);
    for (const id of ['v1', 'v2', 'v3', 'v4', 'v5']) pool.borrowFromRack(id);
    for (const id of ['v1', 'v2', 'v3', 'v4']) pool.depositToReturn(id);
    expect(pool.rackCount).toBe(2);
    expect(pool.returnCount).toBe(4);
    const initialConserved = pool.snapshot().rackCount + pool.snapshot().returnCount + pool.snapshot().inUseCount + pool.snapshot().staffCarryingCount;
    expect(initialConserved).toBe(MARKET_TOTAL_CARTS);

    runSam({ pool, maxMs: 90_000 }, (res) => {
      expect(res.sawCartContact, 'staff walked to collect carts').toBe(true);
      expect(res.maxRackJump, 'rack cart count jumped by >1 at once (auto multi-spawn!)').toBeLessThanOrEqual(1);
      expect(res.sawPushInGlide, 'no smooth push-in glide observed').toBe(true);
      expect(res.maxGlideStep, 'glide moved in big teleport steps').toBeLessThan(20);
      expect(res.finalRack).toBeGreaterThan(2);
      expect(res.finalPool.snapshot().rackCount + res.finalPool.snapshot().returnCount + res.finalPool.snapshot().inUseCount + res.finalPool.snapshot().staffCarryingCount).toBe(MARKET_TOTAL_CARTS);
      expect(res.parcelDuringCartOrCargo).toBe(false);
    });

    expect(workMod.marketNpcContactGesture, 'pure gesture helper exported').toBeTypeOf('function');
    if (workMod.marketNpcContactGesture) {
      expect(workMod.marketNpcContactGesture({ phase: 'contact', activity: 'stock', key: 'clerk:cart_deliver:3' }, false, false)).not.toBe('hold_box');
      expect(workMod.marketNpcContactGesture({ phase: 'contact', activity: 'stock', key: 'clerk:shelf:2' }, true, false)).not.toBe('hold_box');
    }
  });

  it('货架也有缺口时低车+回收区待补仍优先逐辆补车（不被货架补货无限抢占，135s 内真实 +1 推进车架）', () => {
    // 线上真实情形：卖场货架常年有顾客买出的缺口（stations.length > 0），车架 rack=2、回收区 return=4。
    // 以前 work / goRestockOrIdle 只在 rack===0 或货架全满时才去收车，导致回收车越堆越多、车架不补。
    const shelf = full(MARKET_SHELF_CAPACITY);
    shelf.apple = 4; // produce 缺口 6
    shelf.milk = 3;  // dairy 缺口 7
    const warehouse = full(20);
    const pool = new MarketCartPool(MARKET_TOTAL_CARTS);
    for (const id of ['v1', 'v2', 'v3', 'v4', 'v5']) pool.borrowFromRack(id);
    for (const id of ['v1', 'v2', 'v3', 'v4']) pool.depositToReturn(id);
    expect(pool.rackCount).toBe(2);
    expect(pool.returnCount).toBe(4);
    expect(pool.needsReplenish()).toBe(true);

    let prev = pool.rackCount;
    let t0: number | null = null;
    let firstIncreaseAtMs: number | null = null;
    let lastIncreaseAtMs: number | null = null;
    const increases: number[] = [];
    runSam({ pool, shelf, warehouse, maxMs: 135_000, onStep: ({ now, pool: p }) => {
      if (t0 === null) t0 = now;
      if (p.rackCount > prev) {
        increases.push(p.rackCount - prev);
        if (firstIncreaseAtMs === null) firstIncreaseAtMs = now - t0;
        lastIncreaseAtMs = now - t0;
      }
      prev = p.rackCount;
    } }, (res) => {
      expect(firstIncreaseAtMs, '货架有缺口时也应尽快去回收区补第一辆车（而不是先补货架拖到 >60s）').not.toBeNull();
      expect(firstIncreaseAtMs!).toBeLessThanOrEqual(60_000);
      // 67 车架改为左侧前头车、与回收区共用落点后单车往返略增（实测最后一辆约 120.8s），仍须在 135s 窗口内完成至少 2 辆
      expect(lastIncreaseAtMs!).toBeLessThanOrEqual(130_000);
      expect(increases.length, '135s 内至少补入 2 辆车').toBeGreaterThanOrEqual(2);
      expect(res.maxRackJump, '每次只能 +1 辆推进车架，绝不自动多辆蹦出').toBeLessThanOrEqual(1);
      expect(res.sawPushInGlide).toBe(true);
      expect(res.parcelDuringCartOrCargo, '员工推车搬运/推入过程手上不弹快递纸箱').toBe(false);
      expect(res.finalRack).toBeGreaterThan(2);
      expect(res.finalPool.snapshot().rackCount + res.finalPool.snapshot().returnCount + res.finalPool.snapshot().inUseCount + res.finalPool.snapshot().staffCarryingCount).toBe(MARKET_TOTAL_CARTS);
    });
  });
});

describe('员工补货展示具体 SKU 并用推车', () => {
  it('去仓库装真实 SKU 货物、可用推车推到远处货架、在 contact 相位逐件上架（每次货架只 +1）且货物清空', async () => {
    const shelf = full(MARKET_SHELF_CAPACITY);
    shelf.apple = 7; // produce 缺 3
    shelf.milk = 6;  // dairy 缺 4（远处冷柜，以前 6s 预算从不借推车）
    const warehouse = full(20);
    const shelfBeforeTotal = Object.values(shelf).reduce((a, b) => a + b, 0);
    const whBeforeTotal = Object.values(warehouse).reduce((a, b) => a + b, 0);

    let sawCargoSkus = false;
    let cargoNonEmptyDuringTrolley = false;
    runSam({ shelf, warehouse, maxMs: 150_000, onStep: ({ world, cargo }) => {
      const units = Object.values(cargo).reduce((a, b) => a + b, 0);
      if (units > 0) sawCargoSkus = true;
      if (units > 0 && world.marketTrolleyHeldBy('sam')) cargoNonEmptyDuringTrolley = true;
    } }, (res) => {
      expect(sawCargoSkus, 'clerk loaded real SKU cargo from warehouse').toBe(true);
      expect(cargoNonEmptyDuringTrolley || res.usedTrolleyForRestock, 'clerk did not push loaded trolley to shelf').toBe(true);
      expect(res.maxSingleShelfDelta, 'shelf SKU jumped by more than 1 in a step (batch teleport restock)').toBe(1);
      expect(res.shelfIncrements).toBe(7); // 3 个 apple + 4 个 milk 全部逐件上架
      expect(shelf.apple).toBe(10);
      expect(shelf.milk).toBe(10);
      const shelfAfterTotal = Object.values(shelf).reduce((a, b) => a + b, 0);
      const whAfterTotal = Object.values(res.finalWarehouse).reduce((a, b) => a + b, 0);
      expect(shelfAfterTotal - shelfBeforeTotal).toBe(7);
      expect(whBeforeTotal - whAfterTotal).toBe(7);
      void res.finalShelf;
    });
  });
});

describe('员工补货车占用时不饿死逐辆补购物车（线上活轨迹回归）', () => {
  it('玩家请求补货车后，载货理货员先归还，余货回库且库存守恒', () => {
    const shelf = full(MARKET_SHELF_CAPACITY);
    shelf.milk = 3;
    const warehouse = full(20);
    let requested = false;
    let parked = false;
    runSam({ shelf, warehouse, maxMs: 120_000, onStep: ({ world, cargo }) => {
      if (!requested && world.marketTrolleyHeldBy('sam') && cargo.milk > 0) {
        expect(world.requestMarketTrolley()).toBe(false);
        requested = true;
      } else if (requested && !parked && !world.marketTrolleyHeldBy('sam')) {
        expect(world.requestMarketTrolley()).toBe(true);
        expect(cargo.milk ?? 0).toBe(0);
        expect(shelf.milk).toBe(3);
        expect(warehouse.milk).toBe(20);
        parked = true;
      }
    } }, () => {
      expect(requested).toBe(true);
      expect(parked).toBe(true);
    });
  });

  it('Sam 已借补货手推车补货架途中出现缺车：归还手推车后去回收区逐辆推车入架，不被货架缺口无限拖住', () => {
    const shelf = full(MARKET_SHELF_CAPACITY);
    // 多个货架长期有缺口（模拟营业中顾客不断购买），让「货架全满」短期不会自然发生
    shelf.apple = 4; shelf.banana = 4; shelf.milk = 4; shelf.sausage = 4; shelf.egg = 5;
    const warehouse = full(20);
    const pool = new MarketCartPool(MARKET_TOTAL_CARTS);
    // 初始 rack=6, return=1（needsReplenish 为 false），Sam 会先去借手推车补货架
    pool.borrowFromRack('visitor_a');
    pool.depositToReturn('visitor_a');
    expect(pool.rackCount).toBe(6);
    expect(pool.returnCount).toBe(1);
    expect(pool.needsReplenish()).toBe(false);

    let injectedShortage = false;
    let shortageStartMs = 0;
    let t0: number | null = null;
    const increases: { from: number; to: number; atMs: number }[] = [];
    let prevRack = pool.rackCount;
    let sawTrolleyDuringShelf = false;

    runSam({ pool, shelf, warehouse, maxMs: 150_000, onStep: ({ world, now, pool: p }) => {
      if (t0 === null) t0 = now;
      if (world.marketTrolleyHeldBy('sam')) sawTrolleyDuringShelf = true;
      // 在 Sam 已经借到手推车补货架之后，两名顾客先后借车并还到回收区：制造 rack=2, return=3 的真实低车场景
      if (!injectedShortage && world.marketTrolleyHeldBy('sam') && now - t0 >= 10_000) {
        p.borrowFromRack('visitor_b'); p.borrowFromRack('visitor_c'); p.borrowFromRack('visitor_d');
        p.depositToReturn('visitor_b'); p.depositToReturn('visitor_c'); p.depositToReturn('visitor_d');
        injectedShortage = true;
        shortageStartMs = now;
        prevRack = p.rackCount;
      }
      if (injectedShortage && p.rackCount > prevRack) {
        increases.push({ from: prevRack, to: p.rackCount, atMs: now - shortageStartMs });
      }
      prevRack = p.rackCount;
    } }, (res) => {
      expect(injectedShortage, 'Sam should borrow trolley for shelf restock before carts run low').toBe(true);
      expect(sawTrolleyDuringShelf).toBe(true);
      expect(increases.length, '缺车发生后 135s 内 Sam 至少补回 2 辆车（不被手推车/货架补货无限拖住）').toBeGreaterThanOrEqual(2);
      const within135 = increases.filter(j => j.atMs <= 135_000);
      expect(within135.length, `135s 内补车次数（首次=${increases[0]?.atMs}ms）`).toBeGreaterThanOrEqual(2);
      expect(within135[0]!.atMs, '首辆补车应在缺车后 75s 内推进车架').toBeLessThanOrEqual(75_000);
      for (const j of increases) expect(j.to - j.from).toBe(1);
      expect(res.sawPushInGlide).toBe(true);
      expect(res.parcelDuringCartOrCargo).toBe(false);
      expect(res.finalPool.snapshot().rackCount + res.finalPool.snapshot().returnCount + res.finalPool.snapshot().inUseCount + res.finalPool.snapshot().staffCarryingCount).toBe(MARKET_TOTAL_CARTS);
    });
  });
});
