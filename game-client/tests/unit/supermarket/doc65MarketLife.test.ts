import { MARKET_DIVIDER_WALLS, MARKET_GATE_OPENINGS, MARKET_NPC_STANDS } from '../../../src/core/scene/supermarket/marketLayout';
import { buildMarketEntityNav, buildMarketEntityRegistry, MARKET_MAP_ID } from '../../../src/core/scene/supermarket/marketCatalog';
import { NPC_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { AUTO_DOOR_DEFAULTS } from '../../../src/core/scene/interaction/autoDoor';
import { isSegmentClear } from '../../../src/core/scene/navigation/collision';
import { describe, expect, it } from 'vitest';
import { marketVisitorStops, marketVisitorTalk, planMarketVisit } from '../../../src/core/scene/supermarket/marketVisitorPlan';
import { compileSchedule, npcActorId, npcSegmentAllowed, placementAt } from '../../../src/core/scene/actor/npcRuntime';
import { MARKET_SHELF_CAPACITY, MarketTrolleyLease, MARKET_YIELD_DISTANCE, MARKET_YIELD_LOOK_AHEAD, marketShelfSkus, marketShouldYield } from '../../../src/core/scene/supermarket/marketNpcWork';
import { createDisplayStock } from '../../../src/core/interaction/stockTransfer';
import { advanceNpcContact } from '../../../src/core/scene/actor/npcActual';
import { findYieldRoute, routeBlockingDirection } from '../../../src/core/scene/navigation/actorRoutes';
import type { Vec2 } from '../../../src/core/home/roomNav';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { MarketDoors } from '../../../src/core/scene/supermarket/marketDoors';
import { RESIDENT_SCHEDULES } from '../../../src/core/scene/actor/npcSchedules';
import { MARKET_MORNING as openWall, startShoppers, walkShopperUntil } from './marketShopperFixture';
import { parseVisitorId, registerVenueNpcCollision, unregisterVenueNpcCollision, visitorId, WorldNpcService } from '../../../src/ui/scene/actor/worldNpcs';

const OPEN = 8 * 60 * 60;
const CLOSE = 21 * 60 * 60;
const visitInput = { dayKey: '2026-12-21', seconds: 10 * 60 * 60, visitSeq: 1, salt: 42, capacity: 3 };

describe('超市实名来访', () => {
  it('入店随机流可用固定盐回放，首人路线与上一组不同，第二人从另一排开始', () => {
    const first = planMarketVisit(visitInput);
    expect(planMarketVisit(visitInput)).toEqual(first);
    let previous = first;
    for (let visitSeq = 2; visitSeq <= 120; visitSeq++) {
      const plan = planMarketVisit({ ...visitInput, visitSeq, previous });
      expect(plan.visitors.length).toBeGreaterThanOrEqual(1);
      expect(plan.visitors.length).toBeLessThanOrEqual(3);
      expect(plan.visitors.map((v) => v.slot)).toEqual(plan.visitors.map((_, index) => index));
      expect(plan.visitors[0].routeId).not.toBe(previous.visitors[0].routeId);
      if (plan.visitors[1]) expect(plan.visitors[0].routeId === 'V2').not.toBe(plan.visitors[1].routeId === 'V2');
      for (const visitor of plan.visitors) {
        expect(visitor.stops.every((stop) => stop.dwell! >= 5 && stop.dwell! <= 10)).toBe(true);
        expect(marketVisitorStops(visitor).map((stop) => stop.at)).not.toContain('m_queue_2');
      }
      previous = plan;
    }
  });

  it('开店前和最后一分钟不新增，临近打烊只派一位，资源缺失缩小访客池', () => {
    expect(planMarketVisit({ ...visitInput, seconds: OPEN - 1 }).visitors).toEqual([]);
    expect(planMarketVisit({ ...visitInput, seconds: OPEN }).visitors.length).toBeGreaterThan(0);
    expect(planMarketVisit({ ...visitInput, seconds: CLOSE - 60 }).visitors).toEqual([]);
    const closing = planMarketVisit({ ...visitInput, seconds: CLOSE - 61 });
    expect(closing.visitors).toHaveLength(1);
    expect(closing.visitors[0].stops).toHaveLength(1);
    expect(planMarketVisit({ ...visitInput, capacity: 0 }).visitors).toEqual([]);
    expect(planMarketVisit({ ...visitInput, capacity: 1 }).visitors).toHaveLength(1);
  });

  it('普通访客需自己的放行许可，收银只允许向东过线', () => {
    const { before: beforeCheckout, after: afterCheckout } = MARKET_GATE_OPENINGS.gate_checkout_exit;
    expect(npcSegmentAllowed('supermarket', 'npc_pedestrian', beforeCheckout, afterCheckout, false)).toBe(false);
    expect(npcSegmentAllowed('supermarket', 'npc_pedestrian', beforeCheckout, afterCheckout, true)).toBe(true);
    expect(npcSegmentAllowed('supermarket', 'npc_pedestrian', afterCheckout, beforeCheckout, true)).toBe(false);
  });

  it('实际到店访客绕围栏走购物动线，仅在入口门打开后穿过门洞', () => {
    const dt = 32;
    const entry = MARKET_GATE_OPENINGS.gate_one_way_entry;
    const doors = new MarketDoors();
    const registry = buildMarketEntityRegistry();
    const wallIds = new Set(MARKET_DIVIDER_WALLS.map(wall => `supermarket:wall:${wall.id}`));
    const walls = registry.queryMapColliders(MARKET_MAP_ID).filter(collider => wallIds.has(collider.instanceId));
    expect(walls).toHaveLength(MARKET_DIVIDER_WALLS.length);
    for (const wall of MARKET_DIVIDER_WALLS) {
      const y = wall.y + wall.height / 2;
      expect(isSegmentClear({ x: wall.x - 30, y }, { x: wall.x + wall.width + 30, y }, NPC_FOOTPRINT, walls), wall.id).toBe(false);
    }
    registerVenueNpcCollision(MARKET_MAP_ID, registry, buildMarketEntityNav(registry).inflated);
    const { world, end } = startShoppers();
    const unbind = world.bindMarketDoorMotion(doors, new OccupancyManager());
    const view = { mapId: MARKET_MAP_ID, player: { x: 100, y: 482 } };
    try {
      world.tick(openWall, dt, view);
      const [id] = world.visitorsNow(MARKET_MAP_ID, openWall);
      expect(id).toBe('rue');
      expect(world.placement(id, openWall)?.mapId).toBe('town');
      const now = walkShopperUntil(world, doors, openWall + dt, view, (at) => world.placement(id, at)?.mapId === MARKET_MAP_ID);
      const initial = world.placement(id!, now)!;
      expect(initial).toMatchObject(MARKET_NPC_STANDS.m_entry_in);
      expect(doors.openness('gate_one_way_entry')).toBe(0);

      let previous = { x: initial.x, y: initial.y };
      let distance = 0;
      let visitedRack = false;
      let sawClosedApproach = false;
      let crossed = false;
      for (let t = dt; t <= 16_000; t += dt) {
        const at = now + t;
        const actors = world.marketDoorActors(at);
        const wasClosed = doors.openness('gate_one_way_entry') === 0;
        doors.tick(dt, actors);
        const actor = actors.find(candidate => candidate.id === npcActorId(id!));
        if (actor && previous.x < entry.linePos) {
          expect(actor.allowed('gate_checkout_exit', 1)).toBe(false);
        }
        const openness = doors.openness('gate_one_way_entry');
        world.tick(at, dt, view);
        const pose = world.placement(id!, at)!;
        const point = { x: pose.x, y: pose.y };
        distance += Math.hypot(point.x - previous.x, point.y - previous.y);
        expect(isSegmentClear(previous, point, NPC_FOOTPRINT, walls)).toBe(true);
        const stand = MARKET_NPC_STANDS.m_cart_rack;
        if (Math.hypot(point.x - stand.x, point.y - stand.y) <= NPC_FOOTPRINT.radius) visitedRack = true;
        if (wasClosed && actor && previous.x < entry.linePos && actor.path.some(node => node.x > entry.linePos)) {
          // 以车头到门的感应距离采样关闭态。脚点进入旧窗口时，推车可能早已触发开门。
          const frontReach = 'forwardReach' in actor && typeof actor.forwardReach === 'number' ? actor.forwardReach : 0;
          const sensorDistance = AUTO_DOOR_DEFAULTS.sensor + AUTO_DOOR_DEFAULTS.lead * actor.speed / 100;
          if (entry.linePos - previous.x <= frontReach + sensorDistance) sawClosedApproach = true;
        }
        if (previous.x < entry.linePos && point.x >= entry.linePos) {
          const fraction = (entry.linePos - previous.x) / (point.x - previous.x);
          const y = previous.y + fraction * (point.y - previous.y);
          expect(visitedRack).toBe(true);
          expect(y).toBeGreaterThanOrEqual(entry.spanMin + NPC_FOOTPRINT.radius);
          expect(y).toBeLessThanOrEqual(entry.spanMax - NPC_FOOTPRINT.radius);
          expect(openness).toBeGreaterThanOrEqual(AUTO_DOOR_DEFAULTS.passableAt);
          expect(doors.blocks(npcActorId(id!), previous, point, NPC_FOOTPRINT.radius)).toBe(false);
          crossed = true;
        }
        previous = point;
        if (crossed && point.x >= entry.after.x - NPC_FOOTPRINT.radius) break;
      }
      expect(distance).toBeGreaterThan(entry.linePos - initial.x);
      expect(sawClosedApproach).toBe(true);
      expect(crossed).toBe(true);
      expect(previous.x).toBeGreaterThanOrEqual(entry.after.x - NPC_FOOTPRINT.radius);
    } finally {
      end();
      unbind();
      unregisterVenueNpcCollision(MARKET_MAP_ID);
    }
  });

  it('只有注册匿名客流可解析与编排，超市只认识实名顾客', () => {
    expect(parseVisitorId(visitorId('bank', '2026-12-21', 630))).toEqual({ mapId: 'bank', dateKey: '2026-12-21', minute: 630 });
    const world = new WorldNpcService();
    for (const id of ['visitor:supermarket:2026-12-21:600', 'visitor:supermarket:2026-12-21:600:2:1:3']) {
      expect(parseVisitorId(id)).toBeNull();
      expect(world.ensureVisitor(id)).toBeNull();
    }
    expect(marketVisitorTalk('queue').en).toBe('I’m in line.');
    expect(marketVisitorTalk('browse', 'm_produce').en).toBe('I’m picking fruit.');
    expect(marketVisitorTalk().en).toBe('I’m shopping.');
  });

  it('重复进店轮换人选，旧回调不能清除新购物路线，离店保留同一居民的日程与位置', () => {
    const { world, roster, end: leave } = startShoppers({ ids: ['lin', 'rue', 'finn'] });
    const point = { mapId: 'supermarket', player: { x: 100, y: 100 } };
    world.tick(openWall, 16, point);
    const first = world.visitorsNow('supermarket', openWall);
    expect(first.length).toBeGreaterThan(0);
    const original = world.timelineOf(first[0]);
    const leaveAgain = world.beginMarketVisit(1, roster, openWall + 100);
    leave();
    world.tick(openWall + 100, 16, point);
    const second = world.visitorsNow('supermarket', openWall + 100);
    expect(second.length).toBeGreaterThan(0);
    expect(first).not.toContain(second[0]);
    expect(world.marketRouteOf(second[0])).toMatch(/^V[234]$/);
    expect(world.marketRouteOf(first[0])).toBeUndefined();
    expect(world.timelineOf(first[0])).toBe(original);
    const position = world.placement(second[0], openWall + 100);
    leaveAgain();
    expect(world.visitorsNow('supermarket', openWall + 100)).toEqual([]);
    expect(world.placement(second[0], openWall + 100)).toMatchObject({ x: position!.x, y: position!.y, mapId: position!.mapId });
    expect(world.stats().visitorsCached).toBe(0);
    world.reset();
    expect(world.stats().actuals).toBe(0);
  });
});

describe('65 号超市实际动作与短预约', () => {
  it('到位后按 20/60/20 推进，新动作开始时清除旧相位，收手后不重复', () => {
    let action = advanceNpcContact(undefined, 'wipe:1', 'clean', 1000, 16);
    expect(action).toMatchObject({ elapsedMs: 0, phase: 'reach' });
    action = advanceNpcContact(action, action.key, 'clean', 1000, 199);
    expect(action.phase).toBe('reach');
    action = advanceNpcContact(action, action.key, 'clean', 1000, 1);
    expect(action.phase).toBe('contact');
    action = advanceNpcContact(action, action.key, 'clean', 1000, 600);
    expect(action.phase).toBe('release');
    action = advanceNpcContact(action, action.key, 'clean', 1000, 200);
    expect(action.phase).toBeNull();
    expect(advanceNpcContact(action, action.key, 'clean', 1000, 500)).toBe(action);
    expect(advanceNpcContact(action, 'wipe:2', 'clean', 1000, 200)).toMatchObject({ elapsedMs: 0, phase: 'reach' });
  });

  it('同一毫秒重复推进同一停站不重复累加接触时间，下一帧时间戳前进后照常推进', () => {
    // 复用现有来访顾客实景 fixture：带车顾客到 m_produce 展柜停站，接触相位经 marketContactOf 可读
    const stock = createDisplayStock(marketShelfSkus('stand_produce'), MARKET_SHELF_CAPACITY, 20);
    const { world, end } = startShoppers();
    const doors = new MarketDoors();
    const unbind = world.bindMarketDoorMotion(doors, new OccupancyManager());
    const unbindStock = world.bindMarketStock({
      shelfStocks: stock.shelfStocks,
      warehouseStocks: stock.warehouseStocks,
      canRestock: () => true,
      onChanged: () => {},
    });
    const view = { mapId: 'supermarket', player: { x: 100, y: 482 } };
    try {
      const id = 'rue';
      const now = walkShopperUntil(world, doors, openWall, view, (at) => {
        const leg = world.placement(id, at)?.leg;
        return leg?.kind === 'act' && leg.at.anchorId === 'm_produce' && world.marketContactOf(id)?.phase === 'reach';
      });
      expect(world.marketVisitorHasCart(id)).toBe(true);
      const first = world.marketContactOf(id);
      expect(first).toMatchObject({ elapsedMs: 0, phase: 'reach' });

      // 同一时间戳再推进一帧：stepNpcActual 已跳过移动，接触时间不能被重复累加
      world.tick(now, 16, view);
      expect(world.marketContactOf(id)).toMatchObject({ key: first!.key, elapsedMs: 0, phase: 'reach' });

      // 下一帧时间戳前进：恢复按 dt 推进
      world.tick(now + 16, 16, view);
      expect(world.marketContactOf(id)).toMatchObject({ key: first!.key, elapsedMs: 16, phase: 'reach' });
    } finally {
      end();
      unbindStock();
      unbind();
    }
  });

  it('推车超过返程预算改为手提箱，20 次召回都等实际停车才释放', () => {
    const trolley = new MarketTrolleyLease();
    expect(trolley.borrow('sam', true, 200, 94)).toBe(false);
    expect(trolley.borrow('sam', false, 565, 94)).toBe(false);
    for (let i = 0; i < 20; i++) {
      expect(trolley.borrow('sam', false, 564, 94)).toBe(true);
      expect(trolley.borrow('mia', false, 80, 92)).toBe(false);
      expect(trolley.requestForPlayer()).toBe(false);
      expect(trolley.needsReturn()).toBe(true);
      expect(trolley.park('sam', false)).toBe(false);
      expect(trolley.park('mia', true)).toBe(false);
      expect(trolley.holder()).toBe('sam');
      expect(trolley.park('sam', true)).toBe(true);
      expect(trolley.requestForPlayer()).toBe(true);
    }
  });

  it('移出挡住苹果接近的通道，横向退也挡路，优先走出真实折线', () => {
    const { x, y } = MARKET_NPC_STANDS.m_produce;
    const player = { x: x + 69, y };
    const route = [{ x: x - 136, y }];
    const contact = { x, y };
    const blocking = (point: Vec2) => routeBlockingDirection(point, player, route, MARKET_YIELD_DISTANCE, MARKET_YIELD_LOOK_AHEAD);
    expect(blocking(contact)).toEqual({ x: -1, y: 0 });
    expect(blocking({ x: x - 54, y })).toBeDefined();
    expect(blocking({ x, y: y - 54 })).toBeUndefined();

    const { world, end } = startShoppers();
    const doors = new MarketDoors();
    const unbind = world.bindMarketDoorMotion(doors, new OccupancyManager());
    const view = { mapId: 'supermarket', player, playerRoute: route };
    // 先记录未发出行走意图时的起点，再让玩家的前瞻路线进入该站。
    const id = 'rue';
    const now = walkShopperUntil(world, doors, openWall, { mapId: view.mapId, player }, (at) => {
      const leg = world.placement(id, at)?.leg;
      return leg?.kind === 'act' && leg.at.anchorId === 'm_produce';
    });
    expect(world.placement(id, now)).toMatchObject(contact);
    for (let t = 16; t <= 960; t += 16) world.tick(now + t, 16, view);
    const sidestep = world.placement(id, now + 960)!;
    expect(Math.abs(sidestep.y - contact.y)).toBeGreaterThanOrEqual(36);
    expect(blocking(sidestep)).toBeUndefined();
    expect(player).toEqual({ x: x + 69, y });
    end();
    unbind();
  });

  it('让行需要实际停留和 1.5 秒的近距离，20 次卸载释放原访客所有预约', () => {
    expect(marketShouldYield(100, 1599, true)).toBe(false);
    expect(marketShouldYield(100, 1600, false)).toBe(false);
    expect(marketShouldYield(100, 1600, true)).toBe(true);
    const occupancy = new OccupancyManager();
    const view = { mapId: 'supermarket', player: { x: 100, y: 482 } };
    for (let cycle = 0; cycle < 20; cycle++) {
      const at = openWall + cycle * 500;
      const { world, end, pool } = startShoppers({ now: at });
      const doors = new MarketDoors();
      const unbind = world.bindMarketDoorMotion(doors, occupancy);
      const now = walkShopperUntil(world, doors, at, view, () => occupancy.count() > 0 && pool.hasHeld('rue'));
      expect(world.visitorsNow('supermarket', now)).toEqual(['rue']);
      expect(occupancy.count()).toBeGreaterThan(0);
      end();
      expect(occupancy.count()).toBe(0);
      expect(pool.snapshot()).toMatchObject({ inUseCount: 0, returnCount: 1 });
      expect(world.visitorsNow('supermarket', now)).toEqual([]);
      unbind();
      world.reset();
      expect(world.stats()).toMatchObject({ visitorsCached: 0, actuals: 0 });
    }
  });
});

describe('65 号超市营业空档', () => {
  it('营业空档重复同一路线，三位员工在 10:07 后 180 秒都有出岗和返岗', () => {
    // 固定几何距离让本例只审日程与重复片段，实际墙门路线由几何回归覆盖。
    const planner = {
      id: 'schedule-test',
      plan: (_map: string, from: { x: number; y: number }, to: { x: number; y: number }) => ({
        pts: [from, to], length: Math.hypot(to.x - from.x, to.y - from.y),
      }),
    };
    for (const id of ['leo', 'sam', 'mia']) {
      const schedule = RESIDENT_SCHEDULES.find(({ npcId }) => npcId === id)!;
      const timeline = compileSchedule(schedule, { planner });
      expect(timeline.idleCircuit?.period).toBeGreaterThan(0);
      const outcomes = Array.from({ length: 181 }, (_, i) => placementAt(timeline, (10 * 60 + 7) * 60 + i));
      expect(outcomes.some((p) => p.kind === 'walk' && p.mapId === 'supermarket')).toBe(true);
      expect(outcomes.some((p) => p.kind === 'act' && p.leg.kind === 'act' &&
        p.leg.at.anchorId === schedule.idleCircuit!.stops[0].at)).toBe(true);
    }
  });

  it('整日按真实布局编排，员工在开店时均在场，闭店后走出，实名来客不占工单队位', () => {
    const placement = new Map(['leo', 'mia', 'sam', 'lin'].map((id) => {
      const schedule = RESIDENT_SCHEDULES.find(({ npcId }) => npcId === id)!;
      return [id, compileSchedule(schedule)] as const;
    }));
    for (const worker of ['leo', 'mia', 'sam']) {
      const timeline = placement.get(worker)!;
      expect(placementAt(timeline, OPEN).mapId, worker).toBe('supermarket');
      expect(placementAt(timeline, CLOSE + 60).mapId, worker).not.toBe('supermarket');
    }
    const shopper = placement.get('lin')!;
    for (let minute = 0; minute < 1440; minute++) {
      const p = placementAt(shopper, minute * 60);
      if (p.leg.kind === 'act') expect(p.leg.at.anchorId).not.toBe('m_queue_2');
    }
    expect(placementAt(shopper, (9 * 60 + 10) * 60).mapId).toBe('supermarket');
    expect(placementAt(shopper, (9 * 60 + 17) * 60).mapId).not.toBe('supermarket');
  });
});

describe('66 号公共路线让路几何', () => {
  const CLEARANCE = 36;
  const LOOK_AHEAD = 210;
  const OFFSET = 54;
  const MAX_LENGTH = 72;
  const base = {
    position: { x: 0, y: 0 },
    player: { x: -100, y: 0 },
    route: [] as Vec2[],
    clearance: CLEARANCE,
    lookAhead: LOOK_AHEAD,
    offset: OFFSET,
    maxLength: MAX_LENGTH,
  };

  it('零长线段跳过且不消耗前瞻，角色与玩家重合时仍能选出垂向让路点', () => {
    expect(routeBlockingDirection({ x: 0, y: 10 }, { x: 0, y: 0 }, [{ x: 0, y: 0 }], CLEARANCE, LOOK_AHEAD)).toBeUndefined();
    expect(routeBlockingDirection({ x: 0, y: 10 }, { x: 0, y: 0 }, [{ x: 0, y: 0 }, { x: 100, y: 0 }], CLEARANCE, LOOK_AHEAD))
      .toEqual({ x: 1, y: 0 });
    expect(routeBlockingDirection(
      { x: 60, y: 80 },
      { x: 0, y: 0 },
      [{ x: 50, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 100 }],
      CLEARANCE,
      LOOK_AHEAD,
    )).toEqual({ x: 0, y: 1 });
    expect(routeBlockingDirection({ x: 10, y: 0 }, { x: 0, y: 0 }, [], CLEARANCE, LOOK_AHEAD)).toBeUndefined();

    const tried: Vec2[] = [];
    const found = findYieldRoute({
      ...base,
      position: { x: 0, y: 0 },
      player: { x: 0, y: 0 },
      occupied: (point) => {
        tried.push(point);
        return false;
      },
      plan: (point) => ({ pts: [point], length: OFFSET }),
    });
    expect(found?.point).toEqual({ x: 0, y: OFFSET });
    expect(tried).toEqual([{ x: 0, y: OFFSET }]);
  });

  it('前探距离截断路线投影，超过前瞻的路线段不再算挡路', () => {
    expect(routeBlockingDirection({ x: 20, y: 10 }, { x: 0, y: 0 }, [{ x: 100, y: 0 }], CLEARANCE, 50)).toEqual({ x: 1, y: 0 });
    expect(routeBlockingDirection({ x: 100, y: 0 }, { x: 0, y: 0 }, [{ x: 100, y: 0 }], CLEARANCE, 50)).toBeUndefined();

    const path = [{ x: 40, y: 0 }, { x: 40, y: 100 }];
    expect(routeBlockingDirection({ x: 40, y: 40 }, { x: 0, y: 0 }, path, CLEARANCE, 50)).toEqual({ x: 0, y: 1 });
    expect(routeBlockingDirection({ x: 40, y: 70 }, { x: 0, y: 0 }, path, CLEARANCE, 50)).toBeUndefined();

    expect(routeBlockingDirection({ x: 10, y: 0 }, { x: 0, y: 0 }, [{ x: 100, y: 0 }], CLEARANCE, 0)).toEqual({ x: 1, y: 0 });
    expect(routeBlockingDirection({ x: 50, y: 0 }, { x: 0, y: 0 }, [{ x: 100, y: 0 }], CLEARANCE, 0)).toBeUndefined();
  });

  it('占用、挡路、不可达与绕远都被过滤，候选按垂向正反再同向反向尝试', () => {
    const pick = (rejected: readonly string[]) => {
      const tried: string[] = [];
      const found = findYieldRoute({
        ...base,
        occupied: (point) => {
          const key = `${point.x},${point.y}`;
          tried.push(key);
          return rejected.includes(key);
        },
        plan: (point) => ({ pts: [point], length: OFFSET }),
      });
      return { found, tried };
    };
    const first = pick(['0,54']);
    expect(first.found?.point).toEqual({ x: 0, y: -OFFSET });
    expect(first.tried).toEqual(['0,54', '0,-54']);
    expect(pick(['0,54', '0,-54']).found?.point).toEqual({ x: OFFSET, y: 0 });
    expect(pick(['0,54', '0,-54', '54,0']).found?.point).toEqual({ x: -OFFSET, y: 0 });
    expect(pick(['0,54', '0,-54', '54,0', '-54,0']).found).toBeUndefined();

    // 垂向都被占用后，同向 / 反向候选仍在玩家路线上（挡路）→ 全部拒绝
    expect(findYieldRoute({
      ...base,
      route: [{ x: 100, y: 0 }],
      occupied: (point) => point.y !== 0,
      plan: (point) => ({ pts: [point], length: OFFSET }),
    })).toBeUndefined();

    const planCalls: string[] = [];
    const found = findYieldRoute({
      ...base,
      occupied: () => false,
      plan: (point) => {
        const key = `${point.x},${point.y}`;
        planCalls.push(key);
        if (key === '0,54') return null;
        if (key === '0,-54') return undefined;
        if (key === '54,0') return { pts: [point], length: MAX_LENGTH + 0.01 };
        return { pts: [point], length: MAX_LENGTH };
      },
    });
    expect(planCalls).toEqual(['0,54', '0,-54', '54,0', '-54,0']);
    expect(found).toEqual({ point: { x: -OFFSET, y: 0 }, path: { pts: [{ x: -OFFSET, y: 0 }], length: MAX_LENGTH } });
    expect(findYieldRoute({ ...base, occupied: () => false, plan: () => null as { pts: Vec2[]; length: number } | null })).toBeUndefined();
  });

  it('侧移：优先垂向离开玩家路线，保留规划路线对象原型', () => {
    class PlannedPath {
      constructor(readonly pts: Vec2[], readonly length: number) {}
      isPlanned(): boolean {
        return true;
      }
    }
    const { x, y } = MARKET_NPC_STANDS.m_produce;
    const player = { x: x + 69, y };
    const route = [{ x: x - 136, y }];
    const heading = routeBlockingDirection({ x, y }, player, route, MARKET_YIELD_DISTANCE, MARKET_YIELD_LOOK_AHEAD);
    expect(heading).toEqual({ x: -1, y: 0 });
    const planned: PlannedPath[] = [];
    const options = {
      position: { x, y },
      player,
      route,
      clearance: MARKET_YIELD_DISTANCE,
      lookAhead: MARKET_YIELD_LOOK_AHEAD,
      offset: MARKET_YIELD_DISTANCE * 1.5,
      maxLength: MARKET_YIELD_DISTANCE * 2,
      occupied: () => false,
      plan: (point: Vec2) => {
        const path = new PlannedPath([{ x, y }, point], Math.hypot(point.x - x, point.y - y));
        planned.push(path);
        return path;
      },
    };
    const found = findYieldRoute({ ...options, heading });
    expect(found?.point).toEqual({ x, y: y - 54 });
    expect(planned).toHaveLength(1);
    expect(found!.path).toBe(planned[0]);
    expect(found!.path).toBeInstanceOf(PlannedPath);
    expect(found!.path.isPlanned()).toBe(true);
    expect(routeBlockingDirection(found!.point, player, route, MARKET_YIELD_DISTANCE, MARKET_YIELD_LOOK_AHEAD)).toBeUndefined();

    // 没有 heading 时从玩家指向角色的方向推出同一垂向
    expect(findYieldRoute(options)?.point).toEqual({ x, y: y - 54 });
  });
});
