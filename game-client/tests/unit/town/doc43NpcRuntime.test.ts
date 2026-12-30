import { MARKET_EXTENTS, MARKET_GATE_OPENINGS } from '../../../src/core/scene/supermarket/marketLayout';
/**
 * 43 号 A1：居民运行时 R01–R09（借调校验、真实时间、实际位置、门禁身份、路线端点、有界缓存、查询不阻塞、座位、跨日）。
 * 全部用注入的时间与位置，不需要真的等到某个时刻；写完代码不等于验证，测试结果以实际运行输出为准。
 */
import { describe, expect, it } from 'vitest';
import { BANK_ANCHORS, BANK_DIRECTED_GATES } from '../../../src/core/scene/bank/bankSceneDef';
import { BUS_COMPANY_PORTALS } from '../../../src/core/scene/bus_company/busCompanySceneDef';
import { BUS_DEPOT_SEED } from '../../../src/core/scene/bus_company/busContracts';
import { TOWN_PORTAL_THRESHOLD_LIFT } from '../../../src/core/scene/town/townSceneDef';
import { BEAUTY_PORTALS } from '../../../src/core/scene/hair_salon/beautyMap';
import { MARKET_ANCHORS, MARKET_DIRECTED_GATES, MARKET_SCENE_DEF, MARKET_STATIONS } from '../../../src/core/scene/supermarket/marketCatalog';
import {
  auditPortalAnchors,
  auditPortalGraph,
  checkGates,
  clearPortalTransition,
  consumePortalArrival,
  CORE_MAP_REGISTRY,
  evaluateDirectedGate,
  findPairedPortal,
  mapEntityRegistryOf,
  npcGateContext,
  pointInForbiddenStaffRegion,
  portalReturnTargetOf,
  preparePortalTransition,
  registryAnchorPoint,
  resetGateState,
  setGateOpen,
  type ActorPassProfile,
  type DirectedGateDef,
  type MapBounds,
} from '../../../src/core/scene/mapRegistry';
import { TOWN_BUILDINGS, buildingBaseY, townBuildingById } from '../../../src/core/scene/town/townLayout';
import { createActorMotion, stepActorMotion } from '../../../src/core/scene/movement/actorMovement';
import { build2DNavGrid, type Vec2 } from '../../../src/core/home/roomNav';
import {
  APARTMENT_STAGGER_SEC,
  compileSchedule,
  planAnchorWalk,
  portalRoute,
  resetRouteCaches,
  routeCacheSize,
  setRouteCacheLimit,
  SIT_SEC,
  worldRoutePlanner,
} from '../../../src/core/scene/actor/npcRuntime';
import { scheduleOf, type NpcSchedule } from '../../../src/core/scene/actor/npcSchedules';
import { RouteGraph, routeRemainder } from '../../../src/core/scene/navigation/routeGraph';
import { anchorIdsOf, anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import { parseVisitorId, WorldNpcService, type LeaseRequest } from '../../../src/ui/scene/actor/worldNpcs';

/** 小镇当地 2026-12-09（周三）某一分钟的 UTC 毫秒 */
const at = (minute: number, dayOffset = 0): number => Date.UTC(2026, 11, 9 + dayOffset, 0, minute) - 8 * 3600_000;
const MARKET_BOUNDS: MapBounds = { minX: 0, maxX: MARKET_EXTENTS.width, minY: MARKET_EXTENTS.minY, maxY: MARKET_EXTENTS.height };
const BANK_BOUNDS: MapBounds = { minX: 64, maxX: 1556, minY: 196, maxY: 342 };

const pt = (mapId: string, anchorId: string): Vec2 => {
  const p = anchorPoint(mapId, anchorId);
  if (!p) throw new Error(`unknown anchor ${mapId}:${anchorId}`);
  return { x: p.x, y: p.y };
};
const gatesOf = (mapId: string): readonly DirectedGateDef[] => (mapId === 'supermarket' ? MARKET_DIRECTED_GATES : BANK_DIRECTED_GATES);
const boundsOf = (mapId: string): MapBounds => (mapId === 'supermarket' ? MARKET_BOUNDS : BANK_BOUNDS);

/** 这条折线对该身份全程合法：每一段都过得了门禁，且没有踏进进不去的员工区 */
function expectLegal(mapId: string, profile: ActorPassProfile, pts: readonly Vec2[]): void {
  const gates = gatesOf(mapId);
  const ctx = npcGateContext(profile);
  let prev = pts[0];
  for (const next of pts.slice(1)) {
    expect(checkGates(gates, prev, [next], ctx), `${mapId} ${profile} 段 (${prev.x},${prev.y})→(${next.x},${next.y})`).toBeNull();
    const steps = Math.max(1, Math.ceil(Math.hypot(next.x - prev.x, next.y - prev.y) / 10));
    for (let i = 0; i <= steps; i++) {
      const x = prev.x + ((next.x - prev.x) * i) / steps;
      const y = prev.y + ((next.y - prev.y) * i) / steps;
      expect(pointInForbiddenStaffRegion(gates, { x, y }, boundsOf(mapId), profile), `${mapId} ${profile} 踏进员工区 (${x},${y})`).toBe(false);
    }
    prev = next;
  }
}

/** 线段 a→b 是否真的穿过某道门禁线（不看门开没开） */
function crosses(gate: DirectedGateDef, a: Vec2, b: Vec2): boolean {
  const a0 = gate.axis === 'x' ? a.x : a.y;
  const a1 = gate.axis === 'x' ? b.x : b.y;
  if (!((a0 < gate.linePos && a1 >= gate.linePos) || (a0 >= gate.linePos && a1 < gate.linePos))) return false;
  const t = a1 === a0 ? 0 : (gate.linePos - a0) / (a1 - a0);
  const cross = gate.axis === 'x' ? a.y + (b.y - a.y) * t : a.x + (b.x - a.x) * t;
  return cross >= gate.spanMin && cross <= gate.spanMax;
}

describe('43 号 R04：通行身份与有向门禁（规划、平滑、到达同一份规则）', () => {
  it('超市：顾客进不了员工区、不逆单向闸；员工可以走员工通道', () => {
    const plan = (to: string, profile: ActorPassProfile) => worldRoutePlanner.plan('supermarket', pt('supermarket', 'm_gate'), pt('supermarket', to), profile);
    // 收银台在营业区：顾客走得到
    const toCheckout = plan('m_leo_work', 'npc_pedestrian');
    expect(toCheckout).not.toBeNull();
    expectLegal('supermarket', 'npc_pedestrian', toCheckout!.pts);
    // 仓库 / 理货位在员工区：顾客到不了（不伪到达）
    expect(plan('m_stock_work', 'npc_pedestrian')).toBeNull();
    expect(plan('m_rack', 'npc_pedestrian')).toBeNull();
    // 员工走得到
    const staff = plan('m_stock_work', 'market_staff');
    expect(staff).not.toBeNull();
    expectLegal('supermarket', 'market_staff', staff!.pts);
    // 顾客的其它站点全程合法
    for (const id of ['m_produce', 'm_grocery', 'm_meat', 'm_seafood', 'm_dairy', 'm_queue_2', 'm_pickup', 'm_cart_return', 'm_exit_out']) {
      const route = plan(id, 'npc_pedestrian');
      expect(route, id).not.toBeNull();
      expectLegal('supermarket', 'npc_pedestrian', route!.pts);
    }
    const toCart = worldRoutePlanner.plan('supermarket', pt('supermarket', 'm_entry_in'), pt('supermarket', 'm_cart_rack'), 'npc_pedestrian');
    expect(toCart).not.toBeNull();
    expectLegal('supermarket', 'npc_pedestrian', toCart!.pts);
    // 从购物区回入口：不能倒着穿单向入口闸
    const back = worldRoutePlanner.plan('supermarket', pt('supermarket', 'm_produce'), pt('supermarket', 'm_entry_in'), 'npc_pedestrian');
    expect(back).toBeNull();
  });

  it('银行：来客进不了柜员后台通道，职员可以', () => {
    const entry = pt('bank', 'b_entry_in');
    expect(worldRoutePlanner.plan('bank', entry, pt('bank', 'b_teller_work_1'), 'npc_pedestrian')).toBeNull();
    expect(worldRoutePlanner.plan('bank', entry, pt('bank', 'b_staff_rest_1'), 'npc_pedestrian')).toBeNull();
    const teller = worldRoutePlanner.plan('bank', entry, pt('bank', 'b_teller_work_1'), 'bank_staff');
    expect(teller).not.toBeNull();
    expectLegal('bank', 'bank_staff', teller!.pts);
    for (const id of ['b_kiosk', 'b_visitor_queue_1', 'b_visitor_counter_1', 'b_bench_1_approach', 'b_exit_out']) {
      const route = worldRoutePlanner.plan('bank', entry, pt('bank', id), 'npc_pedestrian');
      expect(route, id).not.toBeNull();
      expectLegal('bank', 'npc_pedestrian', route!.pts);
    }
  });

  it('门禁线按线段的真实交点判定：交点落在门宽内就拦，哪怕线段中点在门外', () => {
    const entryGate = MARKET_DIRECTED_GATES.find((g) => g.id === 'gate_one_way_entry')!;
    // 线段在 x=448 与闸机相交时 y=284，线段中点 y=200 在闸机之外。
    expect(evaluateDirectedGate(entryGate, { x: 416, y: 340 }, { x: 576, y: 60 }, { actorKind: 'player' })).toMatchObject({ allowed: false, code: 'NEED_CART' });
    // 交点真的在门外：放行
    expect(evaluateDirectedGate(entryGate, { x: 416, y: 380 }, { x: 480, y: 420 }, { actorKind: 'player', hasCart: true })).toEqual({ allowed: true });
  });

  it('门禁状态变化：关闭后入口与购物区隔离，重新打开后恢复原路线', () => {
    resetRouteCaches();
    resetGateState();
    const entryGate = MARKET_DIRECTED_GATES.find((g) => g.id === 'gate_one_way_entry')!;
    const open = planAnchorWalk('supermarket', 'm_entry_in', 'm_produce')!;
    expect(open).not.toBeNull();
    expect(open.pts.some((point, index) => index > 0 && crosses(entryGate, open.pts[index - 1], point))).toBe(true);
    setGateOpen('gate_one_way_entry', false);
    // 玩家也过不去
    expect(evaluateDirectedGate(entryGate, MARKET_GATE_OPENINGS.gate_one_way_entry.before, MARKET_GATE_OPENINGS.gate_one_way_entry.after, { actorKind: 'player', hasCart: true })).toMatchObject({ allowed: false, code: 'GATE_CLOSED' });
    expect(planAnchorWalk('supermarket', 'm_entry_in', 'm_produce')).toBeNull();
    setGateOpen('gate_one_way_entry', true);
    expect(planAnchorWalk('supermarket', 'm_entry_in', 'm_produce')!.length).toBeCloseTo(open.length, 6);
    resetGateState();
  });
});

describe('43 号 R05：路线端点（同格也要真能走；到不了就失败，不伪到达）', () => {
  const grid = (blocked: Array<{ x: number; y: number; width: number; height: number }> = []) =>
    build2DNavGrid({ originX: 0, originY: 0, cols: 30, rows: 30, cellSize: 20, defaultWalkable: true, blockedRects: blocked });

  it('同一格里的两点：有真实位移，沿路线推进后精确到达目标', () => {
    const nav = grid();
    const graph = new RouteGraph({ grid: nav });
    const route = graph.plan({ x: 101, y: 101 }, { x: 114, y: 114 });
    expect(route).not.toBeNull();
    expect(route!.pts[0]).toEqual({ x: 101, y: 101 });
    expect(route!.pts[route!.pts.length - 1]).toEqual({ x: 114, y: 114 });
    expect(route!.length).toBeGreaterThan(18);
    // 推进时带上同一张导航格：不带网格的 stepActorMotion 会按室内小屋的地板范围夹坐标
    const motion = createActorMotion({ x: 101, y: 101 });
    motion.path = route!.pts.slice(1);
    let arrived = false;
    for (let i = 0; i < 40 && !arrived; i++) arrived = stepActorMotion(motion, 50, { walkSpeed: 100, grid: nav }).arrived;
    expect(arrived).toBe(true);
    expect(motion.x).toBeCloseTo(114, 9);
    expect(motion.y).toBeCloseTo(114, 9);
  });

  it('终点被障碍挡着 / 贴着障碍走不到：返回不可达，不把最近的格子当作到达', () => {
    const graph = new RouteGraph({ grid: grid([{ x: 200, y: 200, width: 20, height: 20 }]) });
    // 目标在障碍格里
    expect(graph.plan({ x: 101, y: 101 }, { x: 214, y: 214 })).toBeNull();
    // 目标在自己的格子里、只是挨着一格障碍：从北侧进得去就是进得去——精确走到目标本身，不是停在最近的格子
    const beside = graph.plan({ x: 101, y: 101 }, { x: 205, y: 197 });
    expect(beside).not.toBeNull();
    expect(beside!.pts[beside!.pts.length - 1]).toEqual({ x: 205, y: 197 });
    // 离障碍远一点的同格目标：精确到达
    const ok = graph.plan({ x: 101, y: 101 }, { x: 190, y: 186 });
    expect(ok).not.toBeNull();
    expect(ok!.pts[ok!.pts.length - 1]).toEqual({ x: 190, y: 186 });
    // 目标在一格宽的通道里、离侧墙不到 6（侧面余量不够）：哪个方向都挤不进去，到不了就是到不了
    const lane = new RouteGraph({ grid: grid([{ x: 180, y: 60, width: 20, height: 120 }, { x: 220, y: 60, width: 20, height: 120 }]) });
    expect(lane.plan({ x: 101, y: 101 }, { x: 203, y: 120 })).toBeNull();
    expect(lane.plan({ x: 101, y: 101 }, { x: 217, y: 120 })).toBeNull();
    // 站在通道正中（两侧各留 7）：精确到达
    const mid = lane.plan({ x: 101, y: 101 }, { x: 210, y: 120 });
    expect(mid).not.toBeNull();
    expect(mid!.pts[mid!.pts.length - 1]).toEqual({ x: 210, y: 120 });
  });

  it('长路线的末点就是目标本身，途中只经过可站格', () => {
    const graph = new RouteGraph({ grid: grid([{ x: 260, y: 0, width: 20, height: 440 }]) });
    const route = graph.plan({ x: 10, y: 10 }, { x: 590, y: 590 });
    expect(route).not.toBeNull();
    expect(route!.pts[route!.pts.length - 1]).toEqual({ x: 590, y: 590 });
    for (const p of route!.pts) expect(graph.isStandable(p), `(${p.x},${p.y})`).toBe(true);
    // 两端不连通（目标在墙里）：失败
    expect(graph.plan({ x: 10, y: 10 }, { x: 270, y: 300 })).toBeNull();
  });

  it('被叫住后沿原路线剩下的拐点继续', () => {
    const pts = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 200, y: 100 }];
    expect(routeRemainder(pts, 50, { x: 50, y: 0 })).toEqual([{ x: 100, y: 0 }, { x: 100, y: 100 }, { x: 200, y: 100 }]);
    expect(routeRemainder(pts, 150, { x: 100, y: 50 })).toEqual([{ x: 100, y: 100 }, { x: 200, y: 100 }]);
    expect(routeRemainder(pts, 300, { x: 200, y: 100 })).toEqual([]);
  });
});

describe('43 号 R06：路线缓存（按身份 / 版本区分，有界，失败结果随版本失效）', () => {
  it('同一对锚点两种身份互不串用；门禁或网格版本一变就重新规划', () => {
    resetRouteCaches();
    resetGateState();
    let calls = 0;
    const counting = {
      id: 'counting',
      plan: (mapId: string, from: Vec2, to: Vec2, profile?: ActorPassProfile) => {
        calls++;
        return worldRoutePlanner.plan(mapId, from, to, profile);
      },
    };
    expect(planAnchorWalk('supermarket', 'm_gate', 'm_stock_work', 'npc_pedestrian', counting)).toBeNull();
    expect(planAnchorWalk('supermarket', 'm_gate', 'm_stock_work', 'market_staff', counting)).not.toBeNull();
    expect(calls).toBe(2);
    // 再问一遍：都命中缓存（「走不到」这个结果也缓存）
    expect(planAnchorWalk('supermarket', 'm_gate', 'm_stock_work', 'npc_pedestrian', counting)).toBeNull();
    expect(planAnchorWalk('supermarket', 'm_gate', 'm_stock_work', 'market_staff', counting)).not.toBeNull();
    expect(calls).toBe(2);
    // 换规划器：缓存域不同
    expect(planAnchorWalk('supermarket', 'm_gate', 'm_stock_work', 'market_staff', { id: 'other', plan: worldRoutePlanner.plan })).not.toBeNull();
    expect(planAnchorWalk('supermarket', 'm_gate', 'm_stock_work', 'market_staff', counting)).not.toBeNull();
    expect(calls).toBe(2);
    // 门禁版本变了：重新规划
    setGateOpen('gate_warehouse', false);
    expect(planAnchorWalk('supermarket', 'm_gate', 'm_stock_work', 'npc_pedestrian', counting)).toBeNull();
    expect(calls).toBe(3);
    setGateOpen('gate_warehouse', true);
    expect(planAnchorWalk('supermarket', 'm_gate', 'm_stock_work', 'market_staff', counting)).not.toBeNull();
    expect(calls).toBe(4);
    // 网格版本变了：全部作废
    resetRouteCaches();
    expect(routeCacheSize()).toBe(0);
    expect(planAnchorWalk('supermarket', 'm_gate', 'm_stock_work', 'market_staff', counting)).not.toBeNull();
    expect(calls).toBe(5);
    resetGateState();
  });

  it('缓存有界：超过上限后淘汰最久没用的那条', () => {
    resetRouteCaches();
    setRouteCacheLimit(8);
    const ids = anchorIdsOf('town');
    expect(ids.length).toBeGreaterThan(20);
    for (let i = 0; i + 1 < 16; i++) planAnchorWalk('town', ids[i], ids[i + 1]);
    expect(routeCacheSize()).toBeLessThanOrEqual(8);
    // 被淘汰的路线再问一次：结果仍然正确
    expect(planAnchorWalk('town', ids[0], ids[1])).toEqual(planAnchorWalk('town', ids[0], ids[1]));
    setRouteCacheLimit(2048);
    resetRouteCaches();
  });
});

describe('43 号 R07：编译预算（查询不阻塞；显式预热有界）', () => {
  it('100 人名册：预热按预算分批就绪，没编好之前查询返回 null 而不是偷偷同步编译', () => {
    const claire = scheduleOf('claire')!;
    const crowd: NpcSchedule[] = Array.from({ length: 100 }, (_, i) => ({
      ...claire,
      npcId: `resident_${i}`,
      entries: claire.entries.map((e) => ({ ...e, id: `${e.id}_${i}` })),
    }));
    const svc = new WorldNpcService(crowd);
    const first = svc.prewarm(svc.residentIds, 8);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(100);
    const last = svc.residentIds[99];
    expect(svc.timelineOf(last)).toBeNull();
    expect(svc.placement(last, at(9 * 60))).toBeNull();
    expect(svc.schedulePlacement(last, at(9 * 60))).toBeNull();
    expect(svc.stats().compiled).toBe(first);
    expect(svc.ready).toBe(false);
    for (let round = 0; round < 400 && !svc.ready; round++) svc.prewarm(svc.residentIds, 8);
    expect(svc.ready).toBe(true);
    for (const id of svc.residentIds) expect(svc.placement(id, at(9 * 60)), id).not.toBeNull();
    expect(svc.compileWarnings).toEqual([]);
  });
});

describe('43 号 R01–R03：借调校验、真实到位、跨图走真实门户', () => {
  const marketView = { mapId: 'supermarket', player: { x: -9999, y: -9999 } };
  const townView = { mapId: 'town', player: { x: -9999, y: -9999 } };

  it('R01：错误的借调整笔拒绝、状态不变；正确的借调真实走回岗位，到位之后才算在岗', () => {
    const svc = new WorldNpcService();
    svc.prewarm(['leo', 'lin']);
    const t0 = at(11 * 60 + 55);
    const before = svc.placement('leo', t0)!;
    expect(before.mapId).toBe('supermarket');
    expect(before.leg.kind === 'act' && before.leg.at.anchorId).toBe('m_staff_rest_2');
    // 错误：目标锚点写成了小镇地图（那里没有 m_leo_work）
    const wrong = svc.startLease('leo', { owner: 'supermarket', final: 'stay', stops: [{ mapId: 'town', anchorId: 'm_leo_work', activity: 'work', facing: 'down' }] }, t0);
    expect(wrong).toEqual({ ok: false, code: 'UNKNOWN_ANCHOR', detail: 'town:m_leo_work' });
    // 越权：银行借不走超市职员；未知的人
    expect(svc.startLease('leo', { owner: 'bank', final: 'stay', stops: [{ mapId: 'bank', anchorId: 'b_teller_work_1', activity: 'work' }] }, t0)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(svc.startLease('nobody', { owner: 'supermarket', final: 'stay', stops: [{ mapId: 'supermarket', anchorId: 'm_entry_in', activity: 'leave' }] }, t0)).toMatchObject({ ok: false, code: 'UNKNOWN_NPC' });
    // 顾客身份到不了员工区
    expect(svc.startLease('lin', { owner: 'supermarket', final: 'stay', stops: [{ mapId: 'supermarket', anchorId: 'm_stock_work', activity: 'work' }] }, t0)).toMatchObject({ ok: false, code: 'UNREACHABLE' });
    for (let t = t0; t <= t0 + 20_000; t += 100) svc.tick(t, 100, marketView);
    const unchanged = svc.placement('leo', t0 + 20_000)!;
    expect(unchanged.mapId).toBe('supermarket');
    expect(unchanged.x).toBeCloseTo(before.x, 6);
    expect(unchanged.y).toBeCloseTo(before.y, 6);
    expect(svc.hasLease('leo', t0 + 20_000)).toBe(false);
    expect(svc.stats().actuals).toBe(0);

    // 正确：从休息位走回收银台
    const t1 = t0 + 20_000;
    const ok: LeaseRequest = { owner: 'supermarket', final: 'stay', stops: [{ mapId: 'supermarket', anchorId: 'm_leo_work', activity: 'work', facing: 'down' }] };
    expect(svc.startLease('leo', ok, t1)).toMatchObject({ ok: true });
    expect(svc.hasLease('leo', t1)).toBe(true);
    expect(svc.leaseArrived('leo', t1)).toBe(false);
    let prev = svc.placement('leo', t1)!;
    expect(prev.kind).toBe('walk');
    let arrivedAt: number | null = null;
    let maxStep = 0;
    for (let t = t1 + 100; t <= t1 + 60_000 && arrivedAt === null; t += 100) {
      svc.tick(t, 100, marketView);
      const p = svc.placement('leo', t)!;
      maxStep = Math.max(maxStep, Math.hypot(p.x - prev.x, p.y - prev.y));
      prev = p;
      if (p.kind === 'act' && p.leg.kind === 'act' && p.leg.at.anchorId === 'm_leo_work') arrivedAt = t;
    }
    expect(arrivedAt).not.toBeNull();
    // 真的走了几秒（不是瞬移），每帧位移不超过步速 × 帧长
    expect(arrivedAt! - t1).toBeGreaterThan(2000);
    expect(maxStep).toBeLessThanOrEqual(96 * 0.1 + 1e-6);
    expect(svc.leaseArrived('leo', arrivedAt!)).toBe(true);
    const post = pt('supermarket', 'm_leo_work');
    expect(prev.x).toBeCloseTo(post.x, 6);
    expect(prev.y).toBeCloseTo(post.y, 6);
    // 交还给日程：班表的下一段在岗时间（12:10）到了才交还，之后原地不动
    let releaseAt: number | null = null;
    for (let t = arrivedAt! + 100; t <= at(12 * 60 + 30) && releaseAt === null; t += 100) {
      svc.tick(t, 100, marketView);
      const scheduled = svc.schedulePlacement('leo', t);
      if (scheduled?.leg.kind === 'act' && scheduled.leg.at.anchorId === 'm_leo_work') releaseAt = t;
    }
    expect(releaseAt).not.toBeNull();
    svc.endLease('leo');
    for (let t = releaseAt! + 100; t <= releaseAt! + 5000; t += 100) svc.tick(t, 100, marketView);
    const after = svc.placement('leo', releaseAt! + 5000)!;
    expect(svc.hasLease('leo', releaseAt! + 5000)).toBe(false);
    expect(after.kind).toBe('act');
    expect(after.leg.kind === 'act' && after.leg.at.anchorId).toBe('m_leo_work');
    expect(after.x).toBeCloseTo(post.x, 6);
  });

  it('R03：借调跨图走真实门户（走到门口淡出、对面淡入），不瞬移不克隆；结束后从实际位置走回此刻的日程', () => {
    const svc = new WorldNpcService();
    svc.prewarm(['lin']);
    const t0 = at(10 * 60 + 30);
    const seat = pt('town', 'market_bench_w_seat_2');
    const start = svc.placement('lin', t0)!;
    expect(start.mapId).toBe('town');
    expect(start.x).toBeCloseTo(seat.x, 6);
    const res = svc.startLease('lin', {
      owner: 'supermarket',
      final: 'stay',
      stops: [
        { mapId: 'supermarket', anchorId: 'm_entry_in', activity: 'leave', facing: 'right' },
        { mapId: 'supermarket', anchorId: 'm_queue_2', activity: 'queue', facing: 'right' },
      ],
    }, t0);
    expect(res).toMatchObject({ ok: true });
    const townDoor = pt('town', 'door_supermarket');
    const entryIn = pt('supermarket', 'm_entry_in');
    let prev = start;
    let sawTownWalk = false;
    let fadedOutAtDoor = false;
    let fadedInAtEntry = false;
    let maxStep = 0;
    let arrivedAt: number | null = null;
    for (let t = t0 + 100; t <= t0 + 180_000 && arrivedAt === null; t += 100) {
      svc.tick(t, 100, prev.mapId === 'town' ? townView : marketView);
      const p = svc.placement('lin', t)!;
      if (p.kind === 'offstage') {
        prev = p;
        continue;
      }
      if (p.mapId === prev.mapId && p.kind !== 'fade' && prev.kind !== 'fade') maxStep = Math.max(maxStep, Math.hypot(p.x - prev.x, p.y - prev.y));
      if (p.mapId === 'town' && p.kind === 'walk') sawTownWalk = true;
      if (p.kind === 'fade' && p.leg.kind === 'fade' && p.leg.dir === 'out' && p.mapId === 'town' && Math.hypot(p.x - townDoor.x, p.y - townDoor.y) < 1e-6) fadedOutAtDoor = true;
      if (p.kind === 'fade' && p.leg.kind === 'fade' && p.leg.dir === 'in' && p.mapId === 'supermarket' && Math.hypot(p.x - entryIn.x, p.y - entryIn.y) < 1e-6) fadedInAtEntry = true;
      prev = p;
      if (p.kind === 'act' && p.leg.kind === 'act' && p.leg.at.anchorId === 'm_queue_2') arrivedAt = t;
    }
    expect(arrivedAt).not.toBeNull();
    expect(sawTownWalk).toBe(true);
    expect(fadedOutAtDoor).toBe(true);
    expect(fadedInAtEntry).toBe(true);
    expect(maxStep).toBeLessThanOrEqual(88 * 0.1 + 1e-6);
    // 班表上她仍在小镇（不会克隆出第二个世界实体）
    expect(svc.schedulePlacement('lin', arrivedAt!)!.mapId).toBe('town');

    // 工单结束：续借调走出口（还车停 3 秒 → 出口淡出）
    const exit = svc.extendLease('lin', {
      owner: 'supermarket',
      final: 'leave',
      stops: [
        { mapId: 'supermarket', anchorId: 'm_cart_return', activity: 'leave', dwell: 3, facing: 'up' },
        { mapId: 'supermarket', anchorId: 'm_exit_out', activity: 'leave', facing: 'right' },
      ],
    }, arrivedAt!);
    expect(exit).toMatchObject({ ok: true });
    let restedAtCart = 0;
    let hiddenAt: number | null = null;
    for (let t = arrivedAt! + 100; t <= arrivedAt! + 120_000 && hiddenAt === null; t += 100) {
      svc.tick(t, 100, marketView);
      const p = svc.placement('lin', t)!;
      if (p.kind === 'act' && p.leg.kind === 'act' && p.leg.at.anchorId === 'm_cart_return') restedAtCart++;
      if (p.kind === 'offstage') hiddenAt = t;
    }
    expect(restedAtCart).toBeGreaterThanOrEqual(25);
    expect(hiddenAt).not.toBeNull();
    expect(svc.hasLease('lin', hiddenAt!)).toBe(false);

    // 交还日程：从出口走真实门户回小镇，再走到午休长椅坐下
    const exitDoor = pt('town', 'door_supermarket_exit');
    let fadedInAtExit = false;
    let backAt: number | null = null;
    let t = hiddenAt!;
    for (; t <= hiddenAt! + 120_000 && backAt === null; t += 100) {
      svc.tick(t, 100, marketView);
      const p = svc.placement('lin', t)!;
      if (p.kind === 'fade' && p.leg.kind === 'fade' && p.leg.dir === 'in' && p.mapId === 'town' && Math.hypot(p.x - exitDoor.x, p.y - exitDoor.y) < 1e-6) fadedInAtExit = true;
      // 坐稳（落座那段 sit 走完之后的 act 段），不是刚走到椅前站位开始落座
      if (p.kind === 'act' && p.leg.kind === 'act' && p.seat?.benchId === 'market_bench_w' && p.seat.seat === 2) backAt = t;
    }
    expect(fadedInAtExit).toBe(true);
    expect(backAt).not.toBeNull();
    const back = svc.placement('lin', backAt!)!;
    expect(back.mapId).toBe('town');
    expect(back.x).toBeCloseTo(seat.x, 6);
    expect(back.y).toBeCloseTo(seat.y, 6);
  });

  it('跨图门户序列：同图为空、超市到银行经小镇、银行到小屋经 home_meal_in、未知地图返回 null', () => {
    expect(portalRoute('town', 'town')).toEqual([]);
    expect(portalRoute('town', 'supermarket')?.map((p) => p.id)).toEqual(['market_in']);
    expect(portalRoute('supermarket', 'bank')?.map((p) => p.id)).toEqual(['market_out', 'bank_in']);
    expect(portalRoute('bank', 'home')?.map((p) => p.id)).toEqual(['bank_out', 'home_meal_in']);
    expect(portalRoute('bank', 'nowhere_demo')).toBeNull();
  });
});

describe('43 号 R08：座位与门口用真实锚点（显示位置 = 实际位置）', () => {
  it('两人占满长椅（玩家坐 1 座、居民坐 2 座），第三位站到 fallback；玩家起身后也不跳上座位', () => {
    const svc = new WorldNpcService();
    svc.prewarm(['claire', 'brown']);
    const t = at(12 * 60 + 30);
    let playerOnSeat1 = true;
    svc.setSeatTakenProvider((benchId, seat) => playerOnSeat1 && benchId === 'plaza_bench_w' && seat === 1);
    const fallback = pt('town', 't_mayor');
    const seat2 = pt('town', 'plaza_bench_w_seat_2');
    const claire = svc.placement('claire', t)!;
    expect(claire.seat).toBeUndefined();
    expect(claire.x).toBeCloseTo(fallback.x, 6);
    expect(claire.y).toBeCloseTo(fallback.y, 6);
    const brown = svc.placement('brown', t)!;
    expect(brown.seat).toMatchObject({ benchId: 'plaza_bench_w', seat: 2 });
    expect(brown.x).toBeCloseTo(seat2.x, 6);
    expect(brown.y).toBeCloseTo(seat2.y, 6);
    // 玩家起身：Claire 这一段已经判定为改站 fallback，不会从站位突然跳上座位
    playerOnSeat1 = false;
    const still = svc.placement('claire', t + 1000)!;
    expect(still.seat).toBeUndefined();
    expect(still.x).toBeCloseTo(fallback.x, 6);
    // 傍晚的下一段入座：座位空着，正常落座
    expect(svc.placement('claire', at(18 * 60 + 30))!.seat).toMatchObject({ benchId: 'plaza_bench_e', seat: 2 });
  });

  it('三位居民抢同一个座位：先到先得，后到的站 fallback；被叫住后恢复也只是走到 fallback', () => {
    const claire = scheduleOf('claire')!;
    const crowd: NpcSchedule[] = ['a', 'b', 'c'].map((k) => ({
      ...claire,
      npcId: `claire_${k}`,
      entries: claire.entries.map((e) => ({ ...e, id: `${e.id}_${k}` })),
    }));
    const svc = new WorldNpcService(crowd);
    // 查询不触发编译（R07）：注入的名册要先显式预热
    svc.prewarm(['claire_a', 'claire_b', 'claire_c']);
    const t = at(12 * 60 + 30);
    const seat1 = pt('town', 'plaza_bench_w_seat_1');
    const fallback = pt('town', 't_mayor');
    const a = svc.placement('claire_a', t)!;
    const b = svc.placement('claire_b', t)!;
    const c = svc.placement('claire_c', t)!;
    expect(a.seat).toMatchObject({ benchId: 'plaza_bench_w', seat: 1 });
    expect(a.x).toBeCloseTo(seat1.x, 6);
    for (const p of [b, c]) {
      expect(p.seat).toBeUndefined();
      expect(p.x).toBeCloseTo(fallback.x, 6);
      expect(p.y).toBeCloseTo(fallback.y, 6);
    }
    // 第三位被叫住再恢复：实际位置仍在 fallback，没有只影响显示的偏移
    svc.pause('claire_c', 'hail', t + 8000, t);
    svc.tick(t + 50, 50, { mapId: 'town', player: { x: -9999, y: -9999 } });
    svc.resume('claire_c', 'hail');
    for (let now = t + 100; now <= t + 20_000; now += 50) svc.tick(now, 50, { mapId: 'town', player: { x: -9999, y: -9999 } });
    const actual = svc.placement('claire_c', t + 20_000)!;
    expect(actual.seat).toBeUndefined();
    expect(actual.x).toBeCloseTo(fallback.x, 6);
    expect(actual.y).toBeCloseTo(fallback.y, 6);
    // 落座过渡是一段 sit（0.35 秒），不是瞬移
    expect(SIT_SEC).toBeGreaterThan(0);
  });
});

describe('43 号 R09 / §14.2：跨午夜、来客按日、公寓错峰、编译问题结构化', () => {
  it('跨午夜：没有累积时间偏移；来客按日期换一批', () => {
    const svc = new WorldNpcService();
    svc.prewarm(['leo']);
    const late = at(23 * 60 + 59) + 30_000;
    const midnight = at(0, 1) + 30_000;
    expect(svc.schedulePlacement('leo', late)!.kind).toBe('offstage');
    expect(svc.schedulePlacement('leo', midnight)!.kind).toBe('offstage');
    svc.pause('leo', 'hail', late + 8000, late);
    svc.tick(midnight, 1000);
    expect(svc.pauseReason('leo')).toBeNull();
    expect(svc.placement('leo', midnight)!.kind).toBe('offstage');
    const ids = svc.visitorsNow('bank', at(10 * 60, 1));
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.every((id) => parseVisitorId(id)?.dateKey === '2026-12-10')).toBe(true);
  });

  it('公寓 14 户出门错峰：单元号（homeUnitNo）决定延后秒数；unitId 恒为 home_<npcId>，不参与错峰', () => {
    expect(APARTMENT_STAGGER_SEC).toEqual({ '101': -60, '102': 0, '103': 60, '201': 0, '202': 0, '203': 0, '301': -60, '302': 0, '401': 0, '402': 0, '403': 0, '501': 0, '502': 0, '503': 0 });
    const claire = scheduleOf('claire')!;
    const base = compileSchedule(claire);
    const firstWalk = base.legs.find((l) => l.kind === 'walk')!;
    const late = compileSchedule({ ...claire, homeUnitId: 'home_claire', homeUnitNo: '103' });
    expect(late.homeUnitId).toBe('home_claire');
    expect(late.legs.find((l) => l.kind === 'walk')!.start).toBeCloseTo(firstWalk.start + 60, 6);
    expect(late.warnings).toEqual([]);
    // 43-A4 更正：错峰按单元号，不按 unitId（43 号 §14.2）——unitId 写成别的数字不改变出门时刻
    const byUnitId = compileSchedule({ ...claire, homeUnitId: '203' });
    expect(byUnitId.legs.find((l) => l.kind === 'walk')!.start).toBeCloseTo(firstWalk.start, 6);
  });

  it('编译问题有结构化代码：未知家 / 未知站点 / 迟到 / 走不到', () => {
    const claire = scheduleOf('claire')!;
    const badHome = compileSchedule({ ...claire, homeExit: 'no_such_door' });
    expect(badHome.issues.map((i) => i.code)).toContain('UNKNOWN_HOME');
    const badStop = compileSchedule({ ...claire, entries: [{ id: 'x', start: 600, stops: [{ at: 'no_such_anchor', activity: 'rest' }], noteEn: '', noteZh: '' }] });
    expect(badStop.issues.map((i) => i.code)).toContain('UNRESOLVED_STOP');
    const late = compileSchedule({
      ...claire,
      entries: [
        { id: 'a', start: 600, stops: [{ at: 't_mayor', activity: 'greet' }], noteEn: '', noteZh: '' },
        { id: 'b', start: 600, stops: [{ at: 'door_petpark', activity: 'observe' }], noteEn: '', noteZh: '' },
      ],
    });
    expect(late.issues.map((i) => i.code)).toContain('LATE');
    // 走不到（普通行人到不了超市员工区）：如实报告，不瞬移
    const probe = (to: string) =>
      compileSchedule({
        npcId: 'probe',
        homeExit: '',
        walkSpeed: 90,
        entries: [{ id: 'v', start: 600, stops: [{ at: 'm_entry_in', map: 'supermarket', activity: 'leave' }, { at: to, activity: 'browse' }], noteEn: '', noteZh: '' }],
      });
    expect(probe('m_stock_work').issues.map((i) => i.code)).toContain('NO_ROUTE');
    expect(probe('m_produce').warnings).toEqual([]);
  });
});

// ───────────────────── 57 号 R6：门户 / 返回目标从实体几何注册表读，手工表只做登记来源 ─────────────────────

/** 注册表锚点引用（与 mapRegistry 的 fromRegistry 同一种写法，测试里不依赖那个 helper 以便两边互证） */
const ref = (instanceId: string, anchorId: string) => ({ registry: true as const, instanceId, anchorId });
const pt2 = (x: number, y: number) => ({ x, y });

describe('57 号 R6：成对门户的门前站位 / 门槛从各地图的实体几何注册表读出来，与手工表（登记来源）逐个相等', () => {
  it('五张有装配清单的地图各有自己的实体几何注册表（第一次用到才建）；小屋的注册表随布局重建，不在这里', () => {
    for (const mapId of ['supermarket', 'bank', 'bus_company', 'hair_salon', 'town']) {
      const registry = mapEntityRegistryOf(mapId);
      expect(registry, mapId).toBeDefined();
      expect(registry!.queryMapAnchors(mapId).length, mapId).toBeGreaterThan(0);
      expect(mapEntityRegistryOf(mapId), mapId).toBe(registry);
    }
    expect(mapEntityRegistryOf('home')).toBeUndefined();
    expect(mapEntityRegistryOf('nowhere_demo')).toBeUndefined();
  });

  it('超市：站位 / 门槛 = MARKET_SCENE_DEF.portals 的 approachAnchor / thresholdAnchor（注册表 supermarket:entrance_door / exit_door 的 approach / portal 锚点）；入口站位 = 进店落点那一点', () => {
    const [entrance, exit] = MARKET_SCENE_DEF.portals;
    const entry = findPairedPortal('supermarket', 'market_entry_door')!;
    const exitDoor = findPairedPortal('supermarket', 'market_exit_door')!;
    expect(entry.threshold).toEqual(entrance.thresholdAnchor);
    expect(entry.threshold).toEqual(registryAnchorPoint('supermarket', ref('supermarket:entrance_door', 'portal')));
    // 入口站位：57 号 R6 起绑注册表（门户的 approachAnchor = MARKET_ANCHORS.entranceSpawn），不再手写成 entranceSpawn 再往门里 16；
    // 和进店落点同一个点（银行入口一直如此：进入超市 / 银行的落点在门内，与场景自己的入口站位是同一个点）
    expect(entry.approach).toEqual(entrance.approachAnchor);
    expect(entry.approach).toEqual(registryAnchorPoint('supermarket', ref('supermarket:entrance_door', 'approach')));
    expect(entry.approach).toEqual(pt2(MARKET_ANCHORS.entranceSpawn.x, MARKET_ANCHORS.entranceSpawn.y));
    expect(entry.arrival.point).toEqual(entry.approach);
    const exitStation = MARKET_STATIONS.find((s) => s.id === 'exit_door')!;
    expect(exitDoor.approach).toEqual(pt2(exitStation.standX, exitStation.standY));
    expect(exitDoor.approach).toEqual(exit.approachAnchor);
    expect(exitDoor.approach).toEqual(registryAnchorPoint('supermarket', ref('supermarket:exit_door', 'approach')));
    expect(exitDoor.threshold).toEqual(exit.thresholdAnchor);
    expect(exitDoor.threshold).toEqual(registryAnchorPoint('supermarket', ref('supermarket:exit_door', 'portal')));
  });

  it('银行：站位 = BANK_ANCHORS 的 approachX/Y、门槛 = 门洞在墙基线上的位置（注册表 bank:entrance_door / exit_door）；进店落点就是注册表里的门前站位', () => {
    for (const [portalId, door] of [
      ['bank_entry_door', BANK_ANCHORS.entranceDoor],
      ['bank_exit_door', BANK_ANCHORS.exitDoor],
    ] as const) {
      const portal = findPairedPortal('bank', portalId)!;
      expect(portal.approach, portalId).toEqual(pt2(door.approachX, door.approachY));
      expect(portal.approach, portalId).toEqual(registryAnchorPoint('bank', ref(`bank:${door.id}`, 'approach')));
      expect(portal.threshold, portalId).toEqual(pt2(door.x, door.y));
      expect(portal.threshold, portalId).toEqual(registryAnchorPoint('bank', ref(`bank:${door.id}`, 'portal')));
    }
    // 合法出生：从小镇进银行的落点 = 入口门的注册表站位
    const arrival = preparePortalTransition('char_r6_bank', 'town', 'town_to_bank')!;
    expect(arrival.point).toEqual(registryAnchorPoint('bank', ref('bank:entrance_door', 'approach')));
    expect(consumePortalArrival('char_r6_bank', 'bank')!.point).toEqual(arrival.point);
    clearPortalTransition();
  });

  it('公交公司：站位 / 门槛都从注册表读（bus_entry / exit_to_depot 的 approach / portal 锚点 = BUS_COMPANY_PORTALS 的 approach / threshold）', () => {
    const entry = findPairedPortal('bus_company', BUS_COMPANY_PORTALS.entry.id)!;
    const exit = findPairedPortal('bus_company', BUS_COMPANY_PORTALS.entry.exitId)!;
    const depot = findPairedPortal('bus_company', BUS_COMPANY_PORTALS.depot.id)!;
    for (const portal of [entry, exit]) {
      expect(portal.approach).toEqual(BUS_COMPANY_PORTALS.entry.approach);
      expect(portal.approach).toEqual(registryAnchorPoint('bus_company', ref('bus_company:bus_entry', 'approach')));
      expect(portal.threshold).toEqual(BUS_COMPANY_PORTALS.entry.threshold);
      expect(portal.threshold).toEqual(registryAnchorPoint('bus_company', ref('bus_company:bus_entry', 'portal')));
    }
    expect(depot.approach).toEqual(BUS_COMPANY_PORTALS.depot.approach);
    expect(depot.approach).toEqual(registryAnchorPoint('bus_company', ref('bus_company:exit_to_depot', 'approach')));
    expect(depot.threshold).toEqual(BUS_COMPANY_PORTALS.depot.threshold);
    expect(depot.threshold).toEqual(registryAnchorPoint('bus_company', ref('bus_company:exit_to_depot', 'portal')));
  });

  it('美容院：站位 = customerStand（= BEAUTY_PORTALS 的 approach）、门槛 = BEAUTY_PORTALS 的 threshold（注册表 hair_salon:entry_door / exit_door）', () => {
    const entry = findPairedPortal('hair_salon', BEAUTY_PORTALS.entry.id)!;
    const exit = findPairedPortal('hair_salon', BEAUTY_PORTALS.exit.id)!;
    expect(entry.approach).toEqual(BEAUTY_PORTALS.entry.approach);
    expect(entry.threshold).toEqual(BEAUTY_PORTALS.entry.threshold);
    expect(entry.approach).toEqual(registryAnchorPoint('hair_salon', ref('hair_salon:entry_door', 'approach')));
    expect(entry.threshold).toEqual(registryAnchorPoint('hair_salon', ref('hair_salon:entry_door', 'portal')));
    expect(exit.approach).toEqual(BEAUTY_PORTALS.exit.approach);
    expect(exit.threshold).toEqual(BEAUTY_PORTALS.exit.threshold);
    expect(exit.approach).toEqual(registryAnchorPoint('hair_salon', ref('hair_salon:exit_door', 'approach')));
    expect(exit.threshold).toEqual(registryAnchorPoint('hair_salon', ref('hair_salon:exit_door', 'portal')));
  });

  it('小镇：主门站位 = 建筑门前的 doorY（townDoorAnchors 的 door_<id>）、门槛 = 门洞（door_<id> 的 portal 锚点，墙基线上 8）；出口门的站位 / 门槛也从注册表读（door_<id>_exit）', () => {
    const cases: ReadonlyArray<readonly [portalId: string, buildingId: string, exit: boolean]> = [
      ['town_to_home', 'home', false],
      ['town_to_supermarket_entry', 'supermarket', false],
      ['town_to_supermarket_exit', 'supermarket', true],
      ['town_to_bank', 'bank', false],
      [BUS_COMPANY_PORTALS.entry.townPortalId, 'bus_company', false],
      ['town_to_boutique', 'boutique', false],
      ['town_to_hair_salon', 'hair_salon', false],
    ];
    for (const [portalId, buildingId, exit] of cases) {
      const b = townBuildingById(buildingId)!;
      const door = exit ? b.exitDoor! : b.door;
      const portal = findPairedPortal('town', portalId)!;
      // 门槛：门洞在墙基线上 8（DoorSpec 的 x；主门 / 出口门都是）——43 / 48 号起成对门户一直在用的那个点，57 号 M3 把它登记成实体的 portal 锚点
      expect(portal.threshold, portalId).toEqual(pt2(door.x, buildingBaseY(b) - TOWN_PORTAL_THRESHOLD_LIFT));
      expect(portal.threshold, portalId).toEqual(registryAnchorPoint('town', ref(`town:bld_${buildingId}`, `door_${buildingId}${exit ? '_exit' : ''}`)));
      // 门前站位：主门 / 出口门都从注册表读（door / door_exit 锚点 = townDoorAnchors 的 door_<id> / door_<id>_exit）
      expect(portal.approach, portalId).toEqual(exit ? pt2(b.exitDoorX!, b.exitDoorY!) : pt2(b.door.x, b.doorY));
      expect(portal.approach, portalId).toEqual(registryAnchorPoint('town', ref(`town:bld_${buildingId}`, exit ? 'door_exit' : 'door')));
    }
    // 全部 26 栋建筑的外门都在注册表里登记了门槛（townSceneDef 从 TOWN_BUILDINGS 的门登记），有室内地图 / 住宅门的那几栋就是上面的成对门户
    for (const b of TOWN_BUILDINGS) {
      for (const door of b.doors) {
        expect(registryAnchorPoint('town', ref(`town:bld_${b.id}`, door.id)), `${b.id}:${door.id}`).toEqual(pt2(door.spec.x, buildingBaseY(b) - TOWN_PORTAL_THRESHOLD_LIFT));
      }
    }
  });

  it('小镇车库门：站位 / 门槛从注册表的车库门洞实体读（town:depot_gate），和 48 号 BUS_DEPOT_SEED 派生的那组点是同一组数', () => {
    const depot = findPairedPortal('town', BUS_COMPANY_PORTALS.depot.townPortalId)!;
    // 车库车辆出入口往场里 60 是站位，再往里 12 是门槛（48 号 §3.1；BUS_COMPANY_SCENE_DEF 里室内那扇门的 thresholdAnchor 是同一个点）
    const gate = { x: BUS_DEPOT_SEED.gate.x, y: BUS_DEPOT_SEED.gate.y - 60 };
    expect(depot.approach).toEqual(gate);
    expect(depot.approach).toEqual(registryAnchorPoint('town', ref('town:depot_gate', 'approach')));
    expect(depot.threshold).toEqual({ x: gate.x, y: gate.y - 12 });
    expect(depot.threshold).toEqual(registryAnchorPoint('town', ref('town:depot_gate', 'portal')));
    expect(depot.arrival.point).toEqual(gate);
  });

  it('小屋：实体注册表随家具布局重建、不登记门，前门的站位 / 门槛仍是手写的（43 / 38 号的值不变）', () => {
    const front = findPairedPortal('home', 'home_front_door')!;
    expect(front.approach).toEqual(pt2(720, 186));
    expect(front.threshold).toEqual(pt2(720, 146));
    expect(front.arrival.point).toEqual(pt2(720, 204));
  });
});

describe('57 号 R6：门户端点审计与成对返回目标', () => {
  it('auditPortalAnchors：绑定了注册表的端点都读得到；只剩小屋前门的 2 个端点是手写的（小屋的注册表随布局重建；57 号 R6 在那里登记后在本清单绑上）', () => {
    const audit = auditPortalAnchors();
    expect(audit.ok).toBe(true);
    expect(audit.errors).toEqual([]);
    expect(audit.resolved).toBe(36);
    expect([...audit.unbound].sort()).toEqual(
      [
        'home:home_front_door.approach',
        'home:home_front_door.threshold',
      ].sort(),
    );
    // 门户图审计（双向匹配、无断链）仍然干净，并一并核对了绑定
    expect(auditPortalGraph()).toEqual({ ok: true, errors: [] });
  });

  it('portalReturnTargetOf：从室内任一门离开的返回目标 = 对面成对门户的落点（银行 / 公交 / 美容院与场景手写的同一个点）；美容院不再把立面左下角当门口', () => {
    const bankBack = findPairedPortal('town', 'town_to_bank')!;
    expect(portalReturnTargetOf('bank', 'bank_exit_door')).toEqual({ returnScene: 'town', buildingId: 'bank', x: bankBack.arrival.point.x, y: bankBack.arrival.point.y, zoneId: bankBack.arrival.zoneId });
    // 与 scenes/bank.ts 手写的那一份（arrivalTown.point / arrivalTown.zoneId）逐字段相同
    expect(portalReturnTargetOf('bank', 'bank_exit_door')).toMatchObject({ returnScene: 'town', buildingId: 'bank', zoneId: townBuildingById('bank')!.district });
    const busBack = findPairedPortal('town', BUS_COMPANY_PORTALS.entry.townPortalId)!;
    expect(portalReturnTargetOf('bus_company', BUS_COMPANY_PORTALS.entry.exitId)).toEqual({ returnScene: 'town', buildingId: 'bus_company', x: busBack.arrival.point.x, y: busBack.arrival.point.y, zoneId: busBack.arrival.zoneId });
    // 美容院：hairSalon.ts 手写成 { x: 1290, y: 405, zoneId: 'home_lane' }——那是立面左下角 (b.x, 墙基线)，不是门；成对门户给的是门口 (door.x, 墙基 + 62)
    const salon = townBuildingById('hair_salon')!;
    const salonBack = portalReturnTargetOf('hair_salon', BEAUTY_PORTALS.entry.id)!;
    expect(salonBack).toEqual({ returnScene: 'town', buildingId: 'hair_salon', x: salon.door.x, y: buildingBaseY(salon) + 62, zoneId: 'home_lane' });
    expect(salonBack).not.toEqual({ returnScene: 'town', buildingId: 'hair_salon', x: salon.x, y: buildingBaseY(salon), zoneId: 'home_lane' });
    // 没有这扇门 / 对面没有成对门户：null（调用方按没有处理，不写死坐标）
    expect(portalReturnTargetOf('home', 'no_such_door')).toBeNull();
    expect(portalReturnTargetOf('nowhere', 'x')).toBeNull();
  });

  it('R6 不改既有规则：各地图的分区导航布局（二维四角 / 线性底角）与门户的配对、到达落点原样不变；注册表读出来的是副本', () => {
    expect(CORE_MAP_REGISTRY.map((m) => [m.id, m.axes, m.navLayout])).toEqual([
      ['home', 'x', 'bottomCorners'],
      ['supermarket', 'xy', 'bottomCorners'],
      ['bank', 'x', 'bottomCorners'],
      ['bus_company', 'xy', 'fourCorners'],
      ['town', 'xy', 'fourCorners'],
      ['boutique', 'xy', 'fourCorners'],
      ['hair_salon', 'xy', 'fourCorners'],
    ]);
    // 到达落点（合法出生）没有被 R6 改动：进超市 / 回小镇仍落在原处
    expect(findPairedPortal('supermarket', 'market_entry_door')!.arrival.point).toEqual(MARKET_ANCHORS.entranceSpawn);
    const market = townBuildingById('supermarket')!;
    expect(findPairedPortal('town', 'town_to_supermarket_entry')!.arrival).toMatchObject({ point: pt2(market.door.x, buildingBaseY(market) + 62), facing: 'down', zoneId: market.district });
    // 读出来的坐标是副本：改它不会污染注册表
    const point = registryAnchorPoint('bank', ref('bank:entrance_door', 'approach'))!;
    point.x = -1;
    expect(registryAnchorPoint('bank', ref('bank:entrance_door', 'approach'))).toEqual(pt2(BANK_ANCHORS.entranceDoor.approachX, BANK_ANCHORS.entranceDoor.approachY));
    expect(findPairedPortal('bank', 'bank_entry_door')!.approach).toEqual(pt2(BANK_ANCHORS.entranceDoor.approachX, BANK_ANCHORS.entranceDoor.approachY));
  });
});
