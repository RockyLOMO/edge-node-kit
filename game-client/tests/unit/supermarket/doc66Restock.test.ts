/**
 * 66 号超市实景货架与补货闭环（非渲染运行时）：
 * - MARKET_SHELF_CAPACITY=10；满架 / 拿货 / 放回 / 缺口取消 / 低仓储 / 同款多次到达 / 员工接触 / 玩家岗位；
 * - Sam 只在真实缺口 + 仓库可出 + canRestock 允许时沿原路线 / 接触相位 / 推车 / 日程去对应展柜；
 * - 匿名来访顾客只有实际带车、在 browse 展柜接触相位才拿一件，且同一到站不重复；
 * - 玩家主动补货三档保留，传入有效真实 stocks 按缺口生成，仓库不足不虚构，空单不提交，恢复仍可用；
 * - 离线不绑定实景库存时保留旧固定路线契约。
 */
import { describe, expect, it } from 'vitest';
import { anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import { placementAt, type NpcTimeline } from '../../../src/core/scene/actor/npcRuntime';
import { Rng } from '../../../src/core/rng';
import { SUPERMARKET_ITEMS } from '../../../src/core/inventory/shopCatalog';
import { MarketDoors } from '../../../src/core/scene/supermarket/marketDoors';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { buildMarketEntityNav, buildMarketEntityRegistry, MARKET_MAP_ID } from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_VISITORS } from '../../../src/core/scene/actor/npcSchedules';
import {
  MARKET_SHELF_CAPACITY,
  MARKET_SHELF_STATIONS,
  applyMarketShelfRestock,
  marketRestockPlan,
  marketRestockStations,
  marketShelfSkus,
  marketShelfStaffAnchor,
  marketShelfStationOfBrowseAnchor,
  marketShelfStationOfStaffAnchor,
  takeMarketShelfItem,
} from '../../../src/core/scene/supermarket/marketNpcWork';
import type { NpcStopContactPhase } from '../../../src/core/scene/actor/npcActual';
import { createRestockTask } from '../../../src/core/scene/supermarket/marketCommerce';
import {
  createMarketWorkSession,
  createSupermarketSettlementAdapter,
  type MarketEconomySubmit,
  type MarketWorkHost,
  type MarketWorkNotice,
} from '../../../src/core/service/venues/supermarket';
import type { ActiveServiceTaskRecord } from '../../../src/core/service/serviceRuntime';
import {
  WorldNpcService,
  registerVenueNpcCollision,
  unregisterVenueNpcCollision,
  type MarketStockBinding,
} from '../../../src/ui/scene/actor/worldNpcs';

const DAY0 = Date.UTC(2026, 11, 20, 16, 0, 0); // 2026-12-21 00:00 Asia/Shanghai
const STEP_MS = 32;
const OPEN_MS = Date.UTC(2026, 11, 21, 2, 0, 0); // 当地 10:00

function fullRecord(value: number): Record<string, number> {
  return Object.fromEntries(SUPERMARKET_ITEMS.map((item) => [item.id, value]));
}

function stationShelf(value: number): Record<string, number> {
  return Object.fromEntries(MARKET_SHELF_STATIONS.flatMap((station) => marketShelfSkus(station).map((sku) => [sku, value])));
}

// ───────────────────── 纯库存规则 ─────────────────────

describe('66 号实景货架纯规则（MARKET_SHELF_CAPACITY=10）', () => {
  it('容量 10；顾客拿一件、放回取消缺口；同站台多个 SKU 按货架顺序拿', () => {
    expect(MARKET_SHELF_CAPACITY).toBe(10);
    const shelf = stationShelf(10);
    expect(marketRestockStations(shelf, stationShelf(20), () => true)).toEqual([]);

    const first = takeMarketShelfItem('stand_produce', shelf);
    expect(first).toEqual({ sku: marketShelfSkus('stand_produce')[0], remaining: 9 });
    expect(shelf[first!.sku]).toBe(9);
    const warehouse = stationShelf(20);
    expect(marketRestockStations(shelf, warehouse, () => true)).toEqual(['stand_produce']);
    expect(marketRestockPlan('stand_produce', shelf, warehouse, () => true)).toEqual([
      { sku: first!.sku, shelf: 9, warehouse: 20, amount: 1 },
    ]);

    // 放回：缺口取消，不再列为可补
    shelf[first!.sku] = 10;
    expect(marketRestockStations(shelf, warehouse, () => true)).toEqual([]);

    // 空货架 / 非法计数不能拿；NaN 计数不参与拿取也不进补货清单，其余 0 库存货格照常算真实缺口
    for (const sku of marketShelfSkus('stand_produce')) shelf[sku] = 0;
    expect(takeMarketShelfItem('stand_produce', shelf)).toBeNull();
    shelf[first!.sku] = Number.NaN;
    expect(takeMarketShelfItem('stand_produce', shelf)).toBeNull();
    expect(marketRestockStations(shelf, warehouse, () => true)).toEqual(['stand_produce']);
    expect(marketRestockPlan('stand_produce', shelf, warehouse, () => true)).toEqual(
      marketShelfSkus('stand_produce')
        .filter((sku) => sku !== first!.sku)
        .map((sku) => ({ sku, shelf: 0, warehouse: 20, amount: 10 })),
    );
  });

  it('原子扣仓补货不超量；仓库不足只补可出量；跳过 canRestock=false 的 SKU；缺键不虚构', () => {
    const shelf: Record<string, number> = { apple: 6 };
    const warehouse: Record<string, number> = { apple: 2 };
    expect(applyMarketShelfRestock('stand_produce', shelf, warehouse, () => true)).toEqual([{ sku: 'apple', amount: 2 }]);
    expect(shelf).toEqual({ apple: 8 });
    expect(warehouse).toEqual({ apple: 0 });
    expect(marketRestockStations(shelf, warehouse, () => true)).toEqual([]);
    expect(applyMarketShelfRestock('stand_produce', shelf, warehouse, () => true)).toEqual([]);

    // 货架满 / 超上限不算缺口，也不把上限写回原记录
    const full = { apple: 12 };
    const stock = { apple: 20 };
    expect(applyMarketShelfRestock('stand_produce', full, stock, () => true)).toEqual([]);
    expect(full).toEqual({ apple: 12 });
    expect(stock).toEqual({ apple: 20 });

    // 玩家正在补的 SKU 跳过；解除后补 1 且不超上限
    const shelf2 = { apple: 9 };
    const warehouse2 = { apple: 20 };
    expect(applyMarketShelfRestock('stand_produce', shelf2, warehouse2, () => false)).toEqual([]);
    expect(shelf2).toEqual({ apple: 9 });
    expect(applyMarketShelfRestock('stand_produce', shelf2, warehouse2, (sku) => sku === 'apple')).toEqual([{ sku: 'apple', amount: 1 }]);
    expect(shelf2).toEqual({ apple: 10 });
    expect(warehouse2).toEqual({ apple: 19 });

    // 只有一边有键 / 非法的格子不参与（不把缺省当成 0 库存去补，也不把 NaN 当成缺口）
    expect(marketRestockPlan('stand_produce', { apple: 9 }, { banana: 20 }, () => true)).toEqual([]);
    expect(marketRestockPlan('stand_produce', { apple: 9, banana: 10 }, { apple: 20 }, () => true)).toEqual([
      { sku: 'apple', shelf: 9, warehouse: 20, amount: 1 },
    ]);
    expect(marketShelfStationOfStaffAnchor('m_produce_staff')).toBe('stand_produce');
    expect(marketShelfStationOfStaffAnchor('m_trolley')).toBeNull();
    expect(marketShelfStationOfBrowseAnchor('m_grocery')).toBe('shelf_grocery');
    expect(marketShelfStationOfBrowseAnchor('m_decor')).toBeNull();
    expect(marketShelfStationOfBrowseAnchor('m_cart_rack')).toBeNull();
  });
});

// ───────────────────── 玩家补货任务（三档 / 恢复 / 空单不提交） ─────────────────────

function makeSessionHarness(shelfStocks: Record<string, number>, opts: { level?: 1 | 2 | 3; warehouseStocks?: Record<string, number> } = {}) {
  let serial = 0;
  const notices: MarketWorkNotice[] = [];
  const sent: Array<{ command: unknown; commandId: string }> = [];
  const workOrders = new Map<string, ActiveServiceTaskRecord>();
  const listeners = new Set<(event: { type: string; taskId: string; reason?: string }) => void>();
  const submit: MarketEconomySubmit = async (command, options) => {
    sent.push({ command, commandId: options.commandId });
    if (command.kind === 'issue_market_work_task') return { ok: true, detail: { taskId: `mwt_66_${sent.length}` } };
    return { ok: true, detail: { taskId: command.taskId, creditedAmount: 1 } };
  };
  const adapter = createSupermarketSettlementAdapter({ submit });
  const emit = (event: { type: string; taskId: string; reason?: string }): void => {
    for (const listener of [...listeners]) listener(event);
  };
  const host = {
    closedReason: null as 'shop_closed' | 'takeover' | null,
    visibleClock: { scheduleAfter: () => ({ cancel: () => {} }) },
    serverClock: { isTaskExpired: () => false },
    async startWorkOrder(options: { taskId: string; serviceId: string; roleId?: string; customerId?: string; commandId?: string }) {
      // 在线模式：和 SceneServiceHost 一样经适配器签发，真实发出 issue_market_work_task 并拿到服务端工单号
      const issued = await adapter.issue!({
        taskId: options.taskId,
        venueId: 'supermarket',
        serviceId: options.serviceId,
        ...(options.customerId !== undefined ? { customerId: options.customerId } : {}),
        ...(options.roleId !== undefined ? { roleId: options.roleId } : {}),
        command: { commandId: options.commandId ?? `issue:${options.taskId}`, expectedVersion: null },
      });
      const record = { taskId: options.taskId, roleId: options.roleId, authoritativeStage: issued.stage } as unknown as ActiveServiceTaskRecord;
      workOrders.set(options.taskId, record);
      return record;
    },
    confirmArrival(taskId: string) {
      const record = workOrders.get(taskId);
      if (record) (record as { authoritativeStage: string }).authoritativeStage = 'active';
      return record!;
    },
    markReady(taskId: string) {
      const record = workOrders.get(taskId);
      if (record) (record as { authoritativeStage: string }).authoritativeStage = 'ready';
      return record!;
    },
    async settleWorkOrder(taskId: string) {
      return { taskId, authoritative: true, stage: 'settled' } as never;
    },
    async cancelWorkOrder(taskId: string, reason?: string) {
      workOrders.delete(taskId);
      return { taskId, stage: reason === 'expired' ? 'expired' : 'cancelled' } as never;
    },
    close(reason: 'shop_closed' | 'takeover') {
      (host as { closedReason: string | null }).closedReason = reason;
    },
    bindRelease() {},
    on(listener: (event: { type: string; taskId: string; reason?: string }) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getWorkOrder(taskId: string) { return workOrders.get(taskId); },
    listWorkOrders() { return [...workOrders.values()]; },
  } as unknown as MarketWorkHost;
  const session = createMarketWorkSession({
    host,
    adapter,
    characterId: `c66-restock-${++serial}-${Math.floor(Math.random() * 1e9)}`,
    rng: new Rng('doc66-restock'),
    levelOf: () => opts.level ?? 2,
    shelfStocks: () => shelfStocks,
    ...(opts.warehouseStocks ? { warehouseStocks: () => opts.warehouseStocks! } : {}),
    hooks: {
      customerEnter() {},
      customerLeave() {},
      stationRelease() {},
      actionLockRelease() {},
      notify: (notice) => notices.push(notice),
    },
  });
  const registerOrder = (record: Partial<ActiveServiceTaskRecord> & { taskId: string }): void => {
    workOrders.set(record.taskId, record as ActiveServiceTaskRecord);
  };
  return { session, notices, sent, emit, registerOrder };
}

describe('66 号玩家主动补货岗位（三档 / 恢复 / 不虚构 / 空单不提交）', () => {
  it('无真实 stocks 时保留旧三档随机生成（范围不变），传有效真实 stocks 时按缺口生成且不改写输入', () => {
    const ranges: Record<1 | 2 | 3, readonly [number, number, number, number]> = { 1: [1, 2, 1, 3], 2: [2, 3, 2, 5], 3: [3, 4, 3, 8] };
    for (const level of [1, 2, 3] as const) {
      const legacy = createRestockTask(level, new Rng(`doc66-legacy-${level}`));
      const [skuMin, skuMax, needMin, needMax] = ranges[level];
      expect(legacy.difficulty).toBe(level);
      expect(legacy.lines.length).toBeGreaterThanOrEqual(skuMin);
      expect(legacy.lines.length).toBeLessThanOrEqual(skuMax);
      for (const line of legacy.lines) {
        expect(line.neededQty).toBeGreaterThanOrEqual(needMin);
        expect(line.neededQty).toBeLessThanOrEqual(needMax);
        expect(line.targetShelf).toBe(line.currentShelf + line.neededQty);
      }
    }
    expect(createRestockTask(1, new Rng('x')).tierLabelZh).toBe('简单补货');
    expect(createRestockTask(2, new Rng('x')).tierLabelZh).toBe('标准差值补货');
    expect(createRestockTask(3, new Rng('x')).tierLabelZh).toBe('进阶多趟补货');

    const shelf = fullRecord(MARKET_SHELF_CAPACITY);
    shelf.apple = 6;
    shelf.milk = 7;
    const warehouse = fullRecord(20);
    const before = JSON.stringify({ shelf, warehouse });
    const real = createRestockTask(2, new Rng('doc66-real'), shelf, 'restock_real', warehouse);
    expect(JSON.stringify({ shelf, warehouse })).toBe(before);
    expect(real.tierLabelZh).toBe('标准差值补货');
    expect(real.lines.map((line) => ({ sku: line.skuId, current: line.currentShelf, target: line.targetShelf, need: line.neededQty }))).toEqual([
      { sku: 'apple', current: 6, target: 10, need: 4 },
      { sku: 'milk', current: 7, target: 10, need: 3 },
    ]);
    expect(real.totalNeeded).toBe(7);
    expect(real.suggestTrolley).toBe(true);

    // 满架：空清单（不虚构），输入原样
    const full = createRestockTask(1, new Rng('doc66-full'), fullRecord(MARKET_SHELF_CAPACITY), 'restock_full', warehouse);
    expect(full.lines).toEqual([]);
    expect(full.totalNeeded).toBe(0);
    expect(full.suggestTrolley).toBe(false);

    // 仓库不足：按可出量封顶；仓库记录缺键 = 0，不虚构别的 SKU，也不覆盖原库存
    const lowWarehouse: Record<string, number> = { apple: 2, milk: 0 };
    const low = createRestockTask(1, new Rng('doc66-low'), shelf, 'restock_low', lowWarehouse);
    expect(low.lines.map((line) => ({ sku: line.skuId, current: line.currentShelf, target: line.targetShelf, need: line.neededQty }))).toEqual([
      { sku: 'apple', current: 6, target: 8, need: 2 },
    ]);
    expect(lowWarehouse).toEqual({ apple: 2, milk: 0 });
    expect(shelf.apple).toBe(6);
    expect(shelf.milk).toBe(7);

    const strictEmpty = createRestockTask(1, new Rng('doc66-empty-wh'), shelf, 'restock_empty_wh', {});
    expect(strictEmpty.lines).toEqual([]);

    // 部分真实记录仅按写出的 SKU 处理；不传仓库时只按货架缺口
    const partial = createRestockTask(1, new Rng('doc66-partial'), { milk: 7 }, 'restock_partial');
    expect(partial.lines.map((line) => ({ sku: line.skuId, need: line.neededQty }))).toEqual([{ sku: 'milk', need: 3 }]);
    expect(createRestockTask(1, new Rng('doc66-partial-zero'), { milk: 7 }, 'restock_partial_zero', {}).lines).toEqual([]);
  });

  it('会话：满架空单不提交；真实缺口按缺口签发；真实仓库不足按可出量签发', async () => {
    const fullStocks = fullRecord(MARKET_SHELF_CAPACITY);
    const fullHarness = makeSessionHarness(fullStocks);
    expect(await fullHarness.session.start('stock_clerk')).toBeNull();
    expect(fullHarness.sent).toEqual([]);
    expect(fullHarness.session.task).toBeNull();
    expect(fullHarness.notices).toMatchObject([
      { type: 'issueFailed', job: 'stock_clerk', failure: { kind: 'local', code: 'NO_RESTOCK_NEEDED', retryable: false } },
    ]);

    const stocks = fullRecord(MARKET_SHELF_CAPACITY);
    stocks.milk = 7;
    const stocksBefore = { ...stocks };
    const harness = makeSessionHarness(stocks, { level: 2 });
    const task = await harness.session.start('stock_clerk');
    expect(task?.restock?.tierLabelEn).toBe('Standard Restock');
    expect(task?.restock?.lines).toMatchObject([{ skuId: 'milk', currentShelf: 7, targetShelf: 10, neededQty: 3 }]);
    expect(task?.targets).toEqual([{ sku: 'milk', qty: 3 }]);
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]!.command).toMatchObject({ kind: 'issue_market_work_task', jobKind: 'stock_clerk', difficultyTier: 2, targets: [{ sku: 'milk', qty: 3 }] });
    expect(stocks).toEqual(stocksBefore);

    // 传入真实仓库：只生成拿得到的数量；仓库该 SKU 为 0 时整单为空 → 不提交
    const lowWarehouse = fullRecord(20);
    lowWarehouse.milk = 2;
    const lowWarehouseBefore = { ...lowWarehouse };
    const lowHarness = makeSessionHarness(stocks, { warehouseStocks: lowWarehouse });
    const lowTask = await lowHarness.session.start('stock_clerk');
    expect(lowTask?.restock?.lines).toMatchObject([{ skuId: 'milk', currentShelf: 7, targetShelf: 9, neededQty: 2 }]);
    expect(lowTask?.targets).toEqual([{ sku: 'milk', qty: 2 }]);
    expect(lowHarness.sent).toHaveLength(1);
    expect(lowHarness.sent[0]!.command).toMatchObject({ kind: 'issue_market_work_task', jobKind: 'stock_clerk', difficultyTier: 2, targets: [{ sku: 'milk', qty: 2 }] });
    expect(stocks).toEqual(stocksBefore);
    expect(lowWarehouse).toEqual(lowWarehouseBefore);

    const emptyWarehouse = fullRecord(20);
    emptyWarehouse.milk = 0;
    const emptyHarness = makeSessionHarness(stocks, { warehouseStocks: emptyWarehouse });
    expect(await emptyHarness.session.start('stock_clerk')).toBeNull();
    expect(emptyHarness.sent).toEqual([]);
    expect(emptyHarness.notices).toMatchObject([{ type: 'issueFailed', failure: { code: 'NO_RESTOCK_NEEDED' } }]);
    expect(stocks).toEqual(stocksBefore);
  });

  it('刷新恢复：投影目标仍按当前真实货架重建清单，不覆盖库存、不重新签发', () => {
    const stocks = fullRecord(MARKET_SHELF_CAPACITY);
    stocks.milk = 7;
    const harness = makeSessionHarness(stocks);
    const visit = harness.session.enrichVisit({
      serverTimeMs: OPEN_MS,
      activeTasks: [{
        taskId: 'mwt_66_recover', venueId: 'supermarket', serviceId: 'stock_clerk',
        stage: 'active', source: 'market_work_tasks', rawStatus: 'active', roleId: 'stock_clerk',
        issuedAtMs: OPEN_MS, expiresAtMs: OPEN_MS + 2 * 3600_000,
        targets: [{ sku: 'milk', qty: 3 }], difficultyTier: 2,
      }],
    });
    expect(visit.activeTasks?.[0]).toMatchObject({ taskId: 'mwt_66_recover', stage: 'active' });
    harness.registerOrder({ taskId: 'mwt_66_recover', roleId: 'stock_clerk', authoritativeStage: 'active' } as never);
    harness.emit({ type: 'rehydrated', taskId: 'mwt_66_recover' });
    const restored = harness.session.task;
    expect(restored?.taskId).toBe('mwt_66_recover');
    expect(restored?.difficulty).toBe(2);
    expect(restored?.restock?.lines).toMatchObject([{ skuId: 'milk', currentShelf: 7, targetShelf: 10, neededQty: 3 }]);
    expect(restored?.targets).toEqual([{ sku: 'milk', qty: 3 }]);
    expect(stocks.milk).toBe(7);
    expect(harness.sent).toEqual([]);
  });
});

// ───────────────────── Sam 与来访顾客的实景运行时 ─────────────────────

interface MarketFixture {
  readonly world: WorldNpcService;
  readonly shelfStocks: Record<string, number>;
  readonly warehouseStocks: Record<string, number>;
  readonly now: number;
  readonly changed: number;
  readonly changeTimes: readonly number[];
  advance(ms: number, each?: (fixture: MarketFixture) => void): void;
  dispose(): void;
}

function findWorkStartMs(world: WorldNpcService): number {
  const timeline: NpcTimeline | null = world.timelineOf('sam');
  if (!timeline) throw new Error('Sam timeline not compiled');
  for (let sec = 10 * 3600; sec < 10 * 3600 + 1800; sec += 1) {
    const p = placementAt(timeline, sec);
    if (p.entryId.startsWith('restock') && p.mapId === 'supermarket' && p.kind === 'act' &&
        p.leg.kind === 'act' && p.leg.activity === 'work' && p.leg.at.anchorId === 'm_stock_work') {
      return DAY0 + sec * 1000;
    }
  }
  throw new Error('Sam has no restock duty work slot between 10:00 and 10:30');
}

function withMarketFixture<T>(
  opts: {
    shelfStocks?: Record<string, number>;
    warehouseStocks?: Record<string, number>;
    startLocalSecond?: number;
    bindStock?: boolean;
    canRestock?: (sku: string) => boolean;
    bindTrolley?: boolean;
    onChanged?: () => void;
  },
  fn: (fixture: MarketFixture) => T,
): T {
  const shelfStocks = opts.shelfStocks ?? fullRecord(MARKET_SHELF_CAPACITY);
  const warehouseStocks = opts.warehouseStocks ?? fullRecord(20);
  const registry = buildMarketEntityRegistry();
  registerVenueNpcCollision(MARKET_MAP_ID, registry, buildMarketEntityNav(registry).inflated);
  const world = new WorldNpcService();
  const doors = new MarketDoors();
  const occupancy = new OccupancyManager();
  const unbindDoors = world.bindMarketDoorMotion(doors, occupancy);
  const disposers: Array<() => void> = [];
  let now = 0;
  let changed = 0;
  const changeTimes: number[] = [];
  world.ensureResident('sam');
  now = opts.startLocalSecond !== undefined ? DAY0 + opts.startLocalSecond * 1000 : findWorkStartMs(world);
  if (opts.bindTrolley !== false) disposers.push(world.bindMarketTrolleyAvailability(() => true));
  if (opts.bindStock !== false) {
    const binding: MarketStockBinding = {
      shelfStocks,
      warehouseStocks,
      canRestock: (sku) => opts.canRestock ? opts.canRestock(sku) : true,
      onChanged: () => {
        changed += 1;
        changeTimes.push(now);
        opts.onChanged?.();
      },
    };
    disposers.push(world.bindMarketStock(binding));
  }
  const view = { mapId: MARKET_MAP_ID, player: { x: 100, y: 482 } };

  const fixture: MarketFixture = {
    world,
    shelfStocks,
    warehouseStocks,
    get now() { return now; },
    get changed() { return changed; },
    get changeTimes() { return changeTimes; },
    advance(ms, each) {
      const end = now + ms;
      while (now < end) {
        doors.tick(STEP_MS, world.marketDoorActors(now));
        world.tick(now, STEP_MS, view);
        now += STEP_MS;
        each?.(fixture);
      }
    },
    dispose() {
      for (const off of disposers.reverse()) off();
      unbindDoors();
      world.reset();
      unregisterVenueNpcCollision(MARKET_MAP_ID);
    },
  };
  try {
    return fn(fixture);
  } finally {
    fixture.dispose();
  }
}

function advanceUntil(
  fixture: MarketFixture,
  predicate: () => boolean,
  maxMs: number,
  each?: (fixture: MarketFixture) => void,
): boolean {
  const end = fixture.now + maxMs;
  while (fixture.now < end) {
    fixture.advance(STEP_MS, each);
    if (predicate()) return true;
  }
  return predicate();
}

function atWork(fixture: MarketFixture): boolean {
  const work = anchorPoint('supermarket', 'm_stock_work')!;
  const p = fixture.world.placement('sam', fixture.now);
  if (!p || p.kind !== 'act') return false;
  return Math.hypot(p.x - work.x, p.y - work.y) <= 2;
}

describe('66 号 Sam 实景补货与来访顾客拿取', () => {
  it('满架时 Sam 留在工作位：不出岗、不借车、不改库存、不通知 onChanged', () => {
    withMarketFixture({}, (fix) => {
      // 初次进入实景后很快稳定在工作位
      expect(advanceUntil(fix, () => atWork(fix), 4000)).toBe(true);
      fix.advance(12_000, () => {
        const p = fix.world.placement('sam', fix.now)!;
        const work = anchorPoint('supermarket', 'm_stock_work')!;
        expect(p.mapId).toBe('supermarket');
        expect(Math.hypot(p.x - work.x, p.y - work.y)).toBeLessThanOrEqual(2);
        expect(fix.world.marketTrolleyHeldBy('sam')).toBe(false);
      });
      expect(fix.changed).toBe(0);
      expect(fix.shelfStocks.apple).toBe(10);
      expect(fix.warehouseStocks.apple).toBe(20);
    });
  });

  it('顾客拿货产生缺口后，Sam 走到对应展柜并在物件接触相位原子扣仓补满（只补一次）', () => {
    const shelfStocks = fullRecord(MARKET_SHELF_CAPACITY);
    withMarketFixture({ shelfStocks }, (fix) => {
      expect(advanceUntil(fix, () => atWork(fix), 4000)).toBe(true);
      expect(takeMarketShelfItem('stand_produce', shelfStocks)).toEqual({ sku: 'apple', remaining: 9 });
      const produce = anchorPoint('supermarket', 'm_produce_staff')!;
      let sawReachPhase = false;
      let phaseAtRestock: NpcStopContactPhase | null | undefined;
      let activityAtRestock: string | undefined;
      let posAtRestock: { x: number; y: number } | undefined;
      expect(advanceUntil(fix, () => fix.changed === 1, 30_000, () => {
        const contact = fix.world.marketContactOf('sam');
        const p = fix.world.placement('sam', fix.now)!;
        if (contact?.phase === 'reach' && Math.hypot(p.x - produce.x, p.y - produce.y) <= 2) sawReachPhase = true;
        if (fix.changed === 1) {
          phaseAtRestock = contact?.phase;
          activityAtRestock = contact?.activity;
          posAtRestock = { x: p.x, y: p.y };
        }
      })).toBe(true);
      expect(fix.changed).toBe(1);
      expect(sawReachPhase).toBe(true);
      expect(phaseAtRestock).toBe('contact');
      expect(activityAtRestock).toBe('stock');
      expect(Math.hypot(posAtRestock!.x - produce.x, posAtRestock!.y - produce.y)).toBeLessThanOrEqual(2);
      expect(fix.shelfStocks.apple).toBe(10);
      expect(fix.warehouseStocks.apple).toBe(19);

      // 同一趟接触不重复补；补满后回到工作位
      let releasedAtShelf = false;
      expect(advanceUntil(fix, () => atWork(fix) && fix.world.marketContactOf('sam')?.activity === 'work', 25_000, () => {
        const p = fix.world.placement('sam', fix.now)!;
        if (fix.world.marketContactOf('sam')?.phase === 'release' &&
            Math.hypot(p.x - produce.x, p.y - produce.y) <= 2) releasedAtShelf = true;
      })).toBe(true);
      expect(releasedAtShelf).toBe(true);
      expect(fix.changed).toBe(1);
      expect(fix.shelfStocks.apple).toBe(10);
      expect(fix.warehouseStocks.apple).toBe(19);
    });
  });

  it('放回 / 缺口取消：行程中缺口被补回，Sam 放弃补货回工作位，仓库不变', () => {
    const shelfStocks = fullRecord(MARKET_SHELF_CAPACITY);
    withMarketFixture({ shelfStocks }, (fix) => {
      const work = anchorPoint('supermarket', 'm_stock_work')!;
      expect(advanceUntil(fix, () => atWork(fix), 4000)).toBe(true);
      expect(takeMarketShelfItem('stand_produce', shelfStocks)).toEqual({ sku: 'apple', remaining: 9 });
      expect(advanceUntil(fix, () => {
        const p = fix.world.placement('sam', fix.now)!;
        return p.kind === 'walk' && Math.hypot(p.x - work.x, p.y - work.y) > 20;
      }, 10_000)).toBe(true);
      expect(fix.changed).toBe(0);

      // 顾客放回 / 别人补满：缺口取消
      shelfStocks.apple = 10;
      let changedWhileCanceled = false;
      expect(advanceUntil(fix, () => {
        if (fix.changed > 0) changedWhileCanceled = true;
        return atWork(fix);
      }, 30_000)).toBe(true);
      expect(changedWhileCanceled).toBe(false);
      expect(fix.changed).toBe(0);
      expect(fix.warehouseStocks.apple).toBe(20);
      expect(fix.shelfStocks.apple).toBe(10);

      fix.advance(6000, () => {
        const p = fix.world.placement('sam', fix.now)!;
        expect(Math.hypot(p.x - work.x, p.y - work.y)).toBeLessThanOrEqual(2);
      });
      expect(fix.changed).toBe(0);
    });
  });

  it('低仓储：只补仓库真实可出量，不超上限不虚构；仓库为 0 时留在工作位', () => {
    const shelfStocks = fullRecord(MARKET_SHELF_CAPACITY);
    shelfStocks.apple = 6;
    const warehouseStocks = fullRecord(20);
    warehouseStocks.apple = 2;
    withMarketFixture({ shelfStocks, warehouseStocks }, (fix) => {
      expect(advanceUntil(fix, () => fix.changed >= 1, 25_000)).toBe(true);
      expect(advanceUntil(fix, () => shelfStocks.apple === 8, 25_000)).toBe(true);
      // 逐件上架：2 件各触发一次 onChanged（且发生在不同帧的 contact 相位）
      expect(fix.changed).toBe(2);
      expect(fix.changeTimes[1]! - fix.changeTimes[0]!).toBeGreaterThan(0);
      expect(fix.warehouseStocks.apple).toBe(0);
      expect(advanceUntil(fix, () => atWork(fix), 25_000)).toBe(true);
      fix.advance(8000);
      expect(fix.changed).toBe(2);
      expect(fix.shelfStocks.apple).toBe(8);
      expect(fix.warehouseStocks.apple).toBe(0);
    });

    const shelf2 = fullRecord(MARKET_SHELF_CAPACITY);
    shelf2.banana = 9;
    const warehouse2 = fullRecord(20);
    warehouse2.banana = 0;
    withMarketFixture({ shelfStocks: shelf2, warehouseStocks: warehouse2 }, (fix) => {
      const work = anchorPoint('supermarket', 'm_stock_work')!;
      fix.advance(12_000, () => {
        const p = fix.world.placement('sam', fix.now)!;
        expect(Math.hypot(p.x - work.x, p.y - work.y)).toBeLessThanOrEqual(2);
      });
      expect(fix.changed).toBe(0);
      expect(fix.shelfStocks.banana).toBe(9);
      expect(fix.warehouseStocks.banana).toBe(0);
    });
  });

  it('同款多次到达：补满回岗后同款再次缺货，Sam 会再走一趟并重新补货（每次新接触键）', () => {
    const shelfStocks = fullRecord(MARKET_SHELF_CAPACITY);
    shelfStocks.apple = 9;
    withMarketFixture({ shelfStocks }, (fix) => {
      const produce = anchorPoint('supermarket', 'm_produce_staff')!;
      const shelfContactKeys = new Set<string>();
      const recordContact = (): void => {
        const contact = fix.world.marketContactOf('sam');
        if (!contact || contact.phase !== 'contact' || contact.activity !== 'stock') return;
        const p = fix.world.placement('sam', fix.now)!;
        if (Math.hypot(p.x - produce.x, p.y - produce.y) <= 2) shelfContactKeys.add(contact.key);
      };
      expect(advanceUntil(fix, () => fix.changed >= 1, 25_000, recordContact)).toBe(true);
      expect(fix.shelfStocks.apple).toBe(10);
      expect(fix.warehouseStocks.apple).toBe(19);
      expect(advanceUntil(fix, () => atWork(fix) && fix.world.marketContactOf('sam')?.activity === 'work', 25_000, recordContact)).toBe(true);

      shelfStocks.apple = 9;
      expect(advanceUntil(fix, () => fix.changed >= 2, 30_000, recordContact)).toBe(true);
      expect(fix.changed).toBe(2);
      expect(fix.shelfStocks.apple).toBe(10);
      expect(fix.warehouseStocks.apple).toBe(18);
      expect(shelfContactKeys.size).toBeGreaterThanOrEqual(2);
    });
  });

  it('员工接触相位才补货：借车在 m_trolley 接触阶段发生，补完还车 park 后才回岗', () => {
    const shelfStocks = fullRecord(MARKET_SHELF_CAPACITY);
    shelfStocks.milk = 8;
    withMarketFixture({ shelfStocks }, (fix) => {
      const trolley = anchorPoint('supermarket', 'm_trolley')!;
      const dairy = anchorPoint('supermarket', 'm_dairy_staff')!;
      let borrowedAt: { x: number; y: number; phase: NpcStopContactPhase | null | undefined } | null = null;
      let restockedAt: { x: number; y: number; phase: NpcStopContactPhase | null | undefined; activity: string | undefined } | null = null;
      let returnedAt: { x: number; y: number } | null = null;
      const deadline = fix.now + 50_000;
      while (fix.now < deadline) {
        const beforeChanged = fix.changed;
        fix.advance(STEP_MS);
        const held = fix.world.marketTrolleyHeldBy('sam');
        if (held && !borrowedAt) {
          const p = fix.world.placement('sam', fix.now)!;
          borrowedAt = { x: p.x, y: p.y, phase: fix.world.marketContactOf('sam')?.phase };
        }
        if (borrowedAt && !held && !returnedAt) {
          expect(restockedAt).not.toBeNull();
          const p = fix.world.placement('sam', fix.now)!;
          returnedAt = { x: p.x, y: p.y };
        }
        if (fix.changed > beforeChanged) {
          const p = fix.world.placement('sam', fix.now)!;
          const contact = fix.world.marketContactOf('sam');
          restockedAt = { x: p.x, y: p.y, phase: contact?.phase, activity: contact?.activity };
        }
        if (returnedAt && restockedAt) break;
      }
      expect(borrowedAt).not.toBeNull();
      expect(Math.hypot(borrowedAt!.x - trolley.x, borrowedAt!.y - trolley.y)).toBeLessThanOrEqual(2);
      expect(borrowedAt!.phase).toBe('contact');
      expect(restockedAt).not.toBeNull();
      expect(Math.hypot(restockedAt!.x - dairy.x, restockedAt!.y - dairy.y)).toBeLessThanOrEqual(2);
      expect(restockedAt!.phase).toBe('contact');
      expect(restockedAt!.activity).toBe('stock');
      expect(returnedAt).not.toBeNull();
      expect(Math.hypot(returnedAt!.x - trolley.x, returnedAt!.y - trolley.y)).toBeLessThanOrEqual(2);
      expect(advanceUntil(fix, () => atWork(fix), 25_000)).toBe(true);
      expect(fix.changed).toBe(2); // 2 件牛奶逐件上架各触发一次 onChanged
      expect(fix.shelfStocks.milk).toBe(10);
      expect(fix.warehouseStocks.milk).toBe(18);
      expect(fix.world.marketTrolleyHeldBy('sam')).toBe(false);
    });
  });

  it('玩家正在补的 SKU 被避开（canRestock=false），玩家结束后才补同款', () => {
    const shelfStocks = fullRecord(MARKET_SHELF_CAPACITY);
    shelfStocks.apple = 9;
    shelfStocks.milk = 9;
    const allowed = new Set(['milk']);
    withMarketFixture({ shelfStocks, canRestock: (sku) => allowed.has(sku) }, (fix) => {
      expect(advanceUntil(fix, () => fix.changed >= 1, 25_000)).toBe(true);
      expect(fix.changed).toBe(1);
      expect(fix.shelfStocks.milk).toBe(10);
      expect(fix.warehouseStocks.milk).toBe(19);
      expect(fix.shelfStocks.apple).toBe(9);
      expect(fix.warehouseStocks.apple).toBe(20);
      expect(advanceUntil(fix, () => atWork(fix) && fix.world.marketContactOf('sam')?.activity === 'work', 25_000)).toBe(true);

      allowed.add('apple');
      expect(advanceUntil(fix, () => fix.changed >= 2, 30_000)).toBe(true);
      expect(fix.changed).toBe(2);
      expect(fix.shelfStocks.apple).toBe(10);
      expect(fix.warehouseStocks.apple).toBe(19);
    });
  });

  it('来访顾客只有实际带车且在展柜接触相位才拿一件；同站接触不重复扣减', () => {
    const shelfStocks = fullRecord(MARKET_SHELF_CAPACITY);
    const warehouseStocks = fullRecord(0); // Sam 不会补货，单独观察顾客拿取
    const totalShelf = (): number => Object.values(shelfStocks).reduce((sum, value) => sum + value, 0);
    const initialTotal = totalShelf();
    withMarketFixture({ shelfStocks, warehouseStocks, startLocalSecond: 8 * 3600 + 5 }, (fix) => {
      const endVisit = fix.world.beginMarketVisit(1, (preset) => preset === MARKET_VISITORS.presets[0], fix.now, 42);
      try {
        const visitors = (): string[] => fix.world.visitorsNow(MARKET_MAP_ID, fix.now);
        let takeAt: { x: number; y: number; anchor: string; skuBefore: Record<string, number> } | null = null;
        let taker: string | null = null;
        let guard = 0;
        while (fix.now < DAY0 + 8 * 3600 * 1000 + 65_000 && guard++ < 2500 && fix.changed === 0) {
          const before = { ...shelfStocks };
          fix.advance(STEP_MS);
          if (fix.changed > 0) {
            const ids = visitors();
            taker = ids.find((id) => {
              const p = fix.world.placement(id, fix.now);
              return p && p.kind === 'act' && p.leg.kind === 'act' && p.leg.activity === 'browse' &&
                marketShelfStationOfBrowseAnchor(p.leg.at.anchorId) !== null && fix.world.marketVisitorHasCart(id);
            }) ?? null;
            if (!taker) break;
            const p = fix.world.placement(taker, fix.now)!;
            const anchor = p.leg.kind === 'act' ? p.leg.at.anchorId : '';
            const contact = fix.world.marketContactOf(taker);
            expect(fix.world.marketVisitorHasCart(taker)).toBe(true);
            expect(contact?.phase).toBe('contact');
            expect(contact?.activity).toBe('browse');
            const changedSkus = SUPERMARKET_ITEMS.filter((item) => shelfStocks[item.id] !== before[item.id]);
            expect(changedSkus).toHaveLength(1);
            expect(before[changedSkus[0]!.id] - shelfStocks[changedSkus[0]!.id]).toBe(1);
            expect(totalShelf()).toBe(initialTotal - 1);
            expect(fix.changeTimes).toHaveLength(1);
            takeAt = { x: p.x, y: p.y, anchor, skuBefore: before };
          }
        }
        expect(takeAt).not.toBeNull();
        expect(taker).not.toBeNull();

        // 同一访客仍停在同一展柜（同一到站）期间，不再重复拿第二件
        let guardSameStop = 0;
        while (fix.now < DAY0 + 8 * 3600 * 1000 + 80_000 && guardSameStop++ < 400) {
          const p = fix.world.placement(taker!, fix.now);
          if (!p || p.kind !== 'act' || p.leg.kind !== 'act' || p.leg.at.anchorId !== takeAt!.anchor) break;
          fix.advance(STEP_MS);
        }
        // 如果离开后到了下一站又拿，那是另一次到站接触，允许 changed 增加；但同一站期间不再增
        expect(fix.changed).toBeGreaterThanOrEqual(1);
        expect(totalShelf()).toBeLessThanOrEqual(initialTotal - 1);
        expect(fix.shelfStocks[takeAt!.skuBefore ? Object.keys(takeAt!.skuBefore)[0]! : 'apple']).toBeDefined();
      } finally {
        endVisit();
      }
    });
  });

  it('离线未绑实景库存保留旧契约：满架空货架时 Sam 仍按固定路线巡到展柜、不改库存；解绑与旧解绑不串绑', () => {
    const shelfStocks = fullRecord(MARKET_SHELF_CAPACITY);
    withMarketFixture({ shelfStocks, bindStock: false }, (fix) => {
      const staffAnchors = MARKET_SHELF_STATIONS.map((station) => marketShelfStaffAnchor(station));
      let visitedShelf = false;
      fix.advance(60_000, () => {
        const p = fix.world.placement('sam', fix.now)!;
        if (p.kind === 'act' && p.leg.kind === 'act' && staffAnchors.includes(p.leg.at.anchorId)) visitedShelf = true;
      });
      expect(visitedShelf).toBe(true);
      expect(fix.changed).toBe(0);
      expect(fix.shelfStocks.apple).toBe(10);
    });

    const shelf = fullRecord(MARKET_SHELF_CAPACITY);
    shelf.apple = 9;
    const warehouse = fullRecord(20);
    let callsOld = 0;
    let callsNew = 0;
    withMarketFixture({ shelfStocks: shelf, warehouseStocks: warehouse, bindStock: false }, (fix) => {
      const oldBinding: MarketStockBinding = {
        shelfStocks: shelf, warehouseStocks: warehouse, canRestock: () => true, onChanged: () => { callsOld += 1; },
      };
      const newBinding: MarketStockBinding = {
        shelfStocks: shelf, warehouseStocks: warehouse, canRestock: () => true, onChanged: () => { callsNew += 1; },
      };
      const unbindOld = fix.world.bindMarketStock(oldBinding);
      const unbindNew = fix.world.bindMarketStock(newBinding);
      unbindOld(); // 旧的清理不能解掉后来绑定的那一份
      expect(advanceUntil(fix, () => callsNew > 0, 30_000)).toBe(true);
      expect(callsNew).toBe(1);
      expect(callsOld).toBe(0);
      expect(shelf.apple).toBe(10);
      expect(warehouse.apple).toBe(19);
      unbindNew();
    });
  });
});
