/**
 * 57 号 §4.3 / §4.4 / §4.5（Lane B）：一条移动代码路径——NPC 碰实体、动态角色层、让路、宠物跟随的重规划、无假到达、步态表。
 *
 * 场景全是真实实体几何（entityGeometry 的局部定义 + EntityGeometryRegistry 的实例变换）和 build2DNavGrid 的导航格：
 * - NPC 走向树干（圆 r 7）/ 荷花池（椭圆）：停住或贴着滑过去，零穿透；路上没实体时位置逐帧和没登记碰撞时完全一样；
 *   时间线的路线过实体几何：挡了就绕，没挡原样不动；budgeted 的半截路不当路；小镇真实的树干实例也挡得住；
 * - 窄门洞：被玩家挡住的宠物让路（门洞里立刻、开阔地顶满 300ms）并穿过去；玩家永远不让；
 * - PetFollower：setGrid 复核、顶住重规划 / 放弃 / 主人挪了立刻再试；
 * - 动态层不碰 geometryRevision；同一毫秒同一角色不推进第二次；停住 / 顶住的角色零动态层更新；
 * - 无假到达：薄玻璃对面的目标不算到了，玻璃里的目标（点到了实体上）照旧算；
 * - gaitCompat 兼容表：推车禁蹦跳、偏好保留、还车恢复；拖拽走同一个入口（WALK_PHASE_RATE、真实 frameTravel / trace）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { build2DNavGrid, type NavGrid, type NavRect2D, type Vec2 } from '../../../src/core/home/roomNav';
import type { GeometryDef, ResolvedCollider, ResolvedWorldShape } from '../../../src/core/scene/navigation/entityGeometry';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { DOORWAY_DEADLOCK_MS, circleVsShape, collisionCounters, createActorFootprint, resetCollisionCounters, sweepQueryBounds, type ActorFootprint } from '../../../src/core/scene/navigation/collision';
import { NPC_FOOTPRINT, PET_FOOTPRINT, PLAYER_FOOTPRINT, PUSHING_PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import {
  PET_FOLLOWER_STALL_RETRY_MS,
  PlayerWalker,
  PetFollower,
  REPLAN_DEBOUNCE_MS,
  WALK_PHASE_RATE,
  createActorMotion,
  stepActorMotion,
  stepDraggedMotion,
  type MotionCollisionContext,
} from '../../../src/core/scene/movement/actorMovement';
import { PET_STUCK_GIVEUP_MS } from '../../../src/core/actor/petAi';
import { GAIT_COMPAT, effectiveGait, gaitAllowed, gaitConstraintOf, isFixedHandsAction, type MoveAction } from '../../../src/core/scene/movement/gaitCompat';
import { MoveSession } from '../../../src/core/scene/movement/movementIntent';
import { ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { currentGateRevision } from '../../../src/core/scene/mapRegistry';
import {
  clearNpcCollision,
  graphOf,
  npcActorId,
  registerNpcCollision,
  resetRouteCaches,
  setNpcFineRouteOptions,
  worldRoutePlanner,
  type RoutePlanner,
} from '../../../src/core/scene/actor/npcRuntime';
import { setDestination, stepNpcActual, type ActualEnv, type NpcActual, type NpcDestination } from '../../../src/core/scene/actor/npcActual';
import { TOWN_TREE_TRUNK_DEF_ID, buildTownEntityRegistry } from '../../../src/core/scene/town/townSceneDef';
import { anchorIdsOf, anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import { isSegmentClear } from '../../../src/core/scene/navigation/collision';
import { buildEntityNavGrid } from '../../../src/core/scene/navigation/entityNav';

const MAP = 't57_avoid';
const DT = 16;
/** 主角 / NPC 人形 11、小伙伴 8：共用型号 */
const HERO = createActorFootprint(PLAYER_FOOTPRINT.radius, PLAYER_FOOTPRINT.radius, 'player');
const NPC = createActorFootprint(NPC_FOOTPRINT.radius, NPC_FOOTPRINT.radius, 'npc');
const PET = createActorFootprint(PET_FOOTPRINT.radius, PET_FOOTPRINT.radius, 'pet');

function lab(blocked: readonly NavRect2D[] = [], cols = 60, rows = 40): NavGrid {
  return build2DNavGrid({ originX: 0, originY: 0, cols, rows, cellSize: 20, defaultWalkable: true, blockedRects: blocked });
}

/** 1×1 的实心盒子：实例用 scale 表示宽高（和真实家具定义走同一条解析链） */
const BOX_DEF: GeometryDef = {
  defId: 't57b_box',
  assetId: 't57b_box',
  origin: 'ground-anchor',
  colliders: [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: 1, h: 1 }, group: 'test', blocks: ['player', 'npc', 'pet'] }],
  placement: [{ kind: 'rect', cx: 0, cy: 0, w: 1, h: 1 }],
  anchors: [],
  depthOffset: 0,
};
/** 单位圆：实例 scale = 半径（树干 r 7） */
const DISC_DEF: GeometryDef = {
  defId: 't57b_disc',
  assetId: 't57b_disc',
  origin: 'ground-anchor',
  colliders: [{ id: 'body', mode: 'solid', shape: { kind: 'circle', cx: 0, cy: 0, r: 1 }, group: 'test', blocks: ['player', 'npc', 'pet'] }],
  placement: [{ kind: 'circle', cx: 0, cy: 0, r: 1 }],
  anchors: [],
  depthOffset: 0,
};
/** 单位椭圆：实例 scale = (rx, ry)（荷花池） */
const POND_DEF: GeometryDef = {
  defId: 't57b_pond',
  assetId: 't57b_pond',
  origin: 'ground-anchor',
  colliders: [{ id: 'basin', mode: 'solid', shape: { kind: 'ellipse', cx: 0, cy: 0, rx: 1, ry: 1 }, group: 'water', blocks: ['player', 'npc', 'pet'] }],
  placement: [{ kind: 'ellipse', cx: 0, cy: 0, rx: 1, ry: 1 }],
  anchors: [],
  depthOffset: 0,
};

function registryWith(...defs: GeometryDef[]): EntityGeometryRegistry {
  const registry = new EntityGeometryRegistry();
  for (const d of [BOX_DEF, DISC_DEF, POND_DEF, ...defs]) registry.registerDefinition(d);
  return registry;
}
const put = (registry: EntityGeometryRegistry, instanceId: string, defId: string, x: number, y: number, sx = 1, sy = 1): readonly ResolvedCollider[] =>
  registry.registerInstance({ instanceId, defId, mapId: MAP, transform: { x, y, rotation: 0, scaleX: sx, scaleY: sy } }).colliders;

/** 脚印圆和所有 solid 碰撞体的最大重叠深度（≤ 0.1 世界单位算无穿透） */
function penetration(pos: Vec2, footprint: ActorFootprint, colliders: readonly ResolvedCollider[]): number {
  let worst = 0;
  for (const c of colliders) {
    if (c.mode !== 'solid' || !(c.blocks.includes(footprint.layer) || c.blocks.includes('*'))) continue;
    const hit = circleVsShape(pos, footprint.radius, c.shape);
    if (hit.overlapping && hit.depth > worst) worst = hit.depth;
  }
  return worst;
}
const penetrationOf = (pos: Vec2, footprint: ActorFootprint, shape: ResolvedWorldShape): number => {
  const hit = circleVsShape(pos, footprint.radius, shape);
  return hit.overlapping ? hit.depth : 0;
};

/** 两个点之间的直线规划器：路线不受网格约束（用来把 NPC 的腿直接引到实体上） */
const linePlanner: RoutePlanner = {
  id: 'line',
  plan: (_mapId, from, to) => ({ pts: [{ x: from.x, y: from.y }, { x: to.x, y: to.y }], length: Math.hypot(to.x - from.x, to.y - from.y) }),
};

const env = (nowMs: number, dtMs: number, planner: RoutePlanner = linePlanner): ActualEnv => ({ nowMs, dtMs, speed: 120, planner, player: null });

/** 一位站在 at、要去 dest 的居民的实际状态（present，还没到） */
function npcGoing(npcId: string, at: Vec2, dest: Vec2): NpcActual {
  const final: NpcDestination = { key: `${npcId}:goal`, mapId: MAP, x: dest.x, y: dest.y, anchorId: `${npcId}:goal`, facing: 'down', activity: 'wait', then: 'stay' };
  const a: NpcActual = {
    npcId,
    mapId: MAP,
    motion: createActorMotion(at),
    stage: 'present',
    alpha: 1,
    fadeLeftMs: 0,
    hiddenAt: null,
    portalTo: null,
    dest: final,
    route: [{ mapId: MAP, x: dest.x, y: dest.y, facing: 'down', final }],
    activity: 'wait',
    seat: null,
    seatPos: null,
    sitK: 0,
    walking: false,
    stuck: null,
    retryAtMs: 0,
    gateRev: currentGateRevision(),
    arrived: false,
    waitingForDoor: false,
    arrivals: 0,
    lastTickMs: 0,
    steppedAtMs: null,
    stallMs: 0,
    stalledReplanned: false,
    collision: null,
    collisionSource: undefined,
  };
  setDestination(a, final, env(0, 0));
  return a;
}

describe('57 号 §4.3：NPC 碰实体几何', () => {
  let registry: EntityGeometryRegistry;
  beforeEach(() => {
    resetCollisionCounters();
    registry = registryWith();
    registerNpcCollision(MAP, registry, lab());
  });
  afterEach(() => {
    clearNpcCollision(MAP);
    resetRouteCaches();
    setNpcFineRouteOptions({});
  });

  it('57 Lane B: NPC 走向树干（圆 r 7）：停在树干外面（零穿透）、记停点、顶住 100ms 重规划、满 600ms 停下等一会儿再试，不永远顶着推', () => {
    const [trunk] = put(registry, 'trunk', DISC_DEF.defId, 400, 300, 7, 7);
    const a = npcGoing('npc_tree', { x: 200, y: 300 }, { x: 600, y: 300 });
    expect(a.motion.path).toEqual([{ x: 600, y: 300 }]);
    const stopX = 400 - 7 - NPC.radius - 0.01;
    let now = 0;
    let worst = 0;
    let replannedAt = -1;
    let gaveUpAt = -1;
    let firstStop: number | null = null;
    let frames = 0;
    for (let i = 0; i < 400 && gaveUpAt < 0; i++, frames = i + 1) {
      now += DT;
      stepNpcActual(a, env(now, DT));
      worst = Math.max(worst, penetrationOf(a.motion, NPC, trunk!.shape));
      const info = a.motion.traceInfo!;
      if (firstStop === null && info.points.some((p) => p.kind === 'stop')) firstStop = i;
      if (a.stalledReplanned && replannedAt < 0) replannedAt = i;
      if (a.stuck && gaveUpAt < 0) gaveUpAt = i;
    }
    expect(worst, '最大穿透深度').toBeLessThanOrEqual(0.1);
    expect(a.motion.x, '停在树干外面：树干半径 + 人形半径').toBeCloseTo(stopX, 1);
    expect(a.motion.y).toBeCloseTo(300, 6);
    expect(firstStop, '碰到树干的那一帧就记了停点').toBeGreaterThan(0);
    expect(a.motion.traceInfo!.points.some((p) => p.kind === 'stop' && Math.abs(p.x - stopX) < 0.5)).toBe(true);
    expect(a.motion.traceInfo!.hitInstanceIds).toContain('trunk');
    expect(replannedAt, '顶住满 REPLAN_DEBOUNCE_MS 重规划了一次').toBeGreaterThan(firstStop!);
    expect(replannedAt - firstStop!).toBeGreaterThanOrEqual(Math.floor(REPLAN_DEBOUNCE_MS / DT) - 1);
    expect(gaveUpAt, '重规划后还挤不动，满 PET_STUCK_GIVEUP_MS 停下').toBeGreaterThan(replannedAt);
    expect(gaveUpAt - firstStop!).toBeLessThanOrEqual(Math.ceil(PET_STUCK_GIVEUP_MS / DT) + 1);
    expect(a.stuck).toMatch(/^blocked by entity/);
    expect(a.motion.path).toEqual([]);
    expect(a.walking).toBe(false);
    expect(a.arrived, '没到就是没到').toBe(false);
    // 停下以后不再动；RETRY_MS（2000）以后再试一次（路线还是直线，照样被树干挡住，但不会穿过去）
    const held = { x: a.motion.x, y: a.motion.y };
    for (let i = 0; i < 100; i++) {
      now += DT;
      stepNpcActual(a, env(now, DT));
    }
    expect([a.motion.x, a.motion.y]).toEqual([held.x, held.y]);
    for (let i = 0; i < 40; i++) {
      now += DT;
      stepNpcActual(a, env(now, DT));
      worst = Math.max(worst, penetrationOf(a.motion, NPC, trunk!.shape));
    }
    expect(now, '已经过了 RETRY_MS').toBeGreaterThan(2000 + frames * DT);
    expect(a.stuck, '隔一会儿重新规划').toBeNull();
    expect(worst).toBeLessThanOrEqual(0.1);
  });

  it('57 Lane B: NPC 斜着擦过荷花池（椭圆）：贴着池沿滑过去照样走到，全程零穿透，记滑点', () => {
    const [pond] = put(registry, 'pond', POND_DEF.defId, 700, 300, 60, 30);
    // 从 (480, 230) 到 (920, 306)：在 x = 700 处离池心 32——椭圆上沿在 270，人形半径 11 压进去 → 接触 → 沿椭圆边滑过去
    const a = npcGoing('npc_pond', { x: 480, y: 230 }, { x: 920, y: 306 });
    let now = 0;
    let worst = 0;
    let slides = 0;
    let stops = 0;
    for (let i = 0; i < 500 && !a.arrived; i++) {
      now += DT;
      stepNpcActual(a, env(now, DT));
      worst = Math.max(worst, penetrationOf(a.motion, NPC, pond!.shape));
      slides += a.motion.traceInfo!.points.filter((p) => p.kind === 'slide').length;
      stops += a.motion.traceInfo!.points.filter((p) => p.kind === 'stop').length;
    }
    expect(a.arrived, '绕过池沿照常到了').toBe(true);
    expect([a.motion.x, a.motion.y]).toEqual([920, 306]);
    expect(worst, '最大穿透深度').toBeLessThanOrEqual(0.1);
    expect(slides, '贴着池沿滑过的那几帧记了滑点').toBeGreaterThan(0);
    expect(stops, '一直在往前，没有被挡停').toBe(0);
    expect(a.stuck).toBeNull();
  });

  it('57 Lane B: 路上没有实体：登记不登记碰撞，NPC 每一帧的位置逐个一样（无阻挡的路线不改）；被别的角色挡住时重规划原因是 actor', () => {
    // 对照：同一张网格、注册表里一个实体都没有
    const plain = npcGoing('npc_free', { x: 100, y: 100 }, { x: 700, y: 100 });
    registerNpcCollision(MAP, registryWith(), lab());
    let now = 0;
    const without: string[] = [];
    for (let i = 0; i < 500 && !plain.arrived; i++) {
      now += DT;
      stepNpcActual(plain, env(now, DT));
      without.push(`${plain.motion.x.toPrecision(15)},${plain.motion.y.toPrecision(15)}`);
    }
    expect(plain.arrived).toBe(true);
    registerNpcCollision(MAP, registry, lab());
    const withCtx = npcGoing('npc_free', { x: 100, y: 100 }, { x: 700, y: 100 });
    now = 0;
    const withCollision: string[] = [];
    for (let i = 0; i < 500 && !withCtx.arrived; i++) {
      now += DT;
      stepNpcActual(withCtx, env(now, DT));
      withCollision.push(`${withCtx.motion.x.toPrecision(15)},${withCtx.motion.y.toPrecision(15)}`);
    }
    expect(withCollision).toEqual(without);
    expect(withCtx.arrived).toBe(true);
    expect(withCtx.motion.traceInfo!.replanReason).toBeNull();

    // 站着不动的玩家挡在路中间（动态层里的硬碰撞体）：NPC 顶住，原因记 actor；门洞里立刻让路、开阔地顶满 300ms 才让
    registry.upsertActor({ id: 'player', mapId: MAP, footprint: HERO, pos: { x: 400, y: 100 } });
    const blocked = npcGoing('npc_push', { x: 100, y: 100 }, { x: 700, y: 100 });
    now = 0;
    let yieldedAt = -1;
    let blockedMsAtYield = -1;
    let actorReason = 0;
    for (let i = 0; i < 300; i++) {
      now += DT;
      stepNpcActual(blocked, env(now, DT));
      if (blocked.motion.traceInfo!.replanReason === 'actor') actorReason++;
      if (yieldedAt < 0 && blocked.motion.traceInfo!.yieldTo === 'player') {
        yieldedAt = i;
        blockedMsAtYield = registry.getActor(npcActorId('npc_push'))!.blockedMs;
      }
    }
    expect(actorReason, '顶住的重规划原因是 actor，不是 entity').toBeGreaterThan(0);
    expect(yieldedAt, '开阔地：顶满 DOORWAY_DEADLOCK_MS 才让路').toBeGreaterThan(0);
    expect(blockedMsAtYield).toBeGreaterThanOrEqual(DOORWAY_DEADLOCK_MS);
    expect(registry.getActor(npcActorId('npc_push'))!.priority).toBeLessThan(registry.getActor('player')!.priority);
  });

  it('57 Lane B: 时间线的路线过实体几何：挡了就在细格上绕过去（每一段都不碰实体），没挡原样不动；budgeted 的半截路不当路', () => {
    const town = buildTownEntityRegistry();
    // 小镇真实的两个锚点（居民日程走的那条路）：取第一对路线图能规划的相邻锚点
    const ids = anchorIdsOf('town');
    let from: Vec2 | null = null;
    let to: Vec2 | null = null;
    for (let i = 0; i + 1 < ids.length && !from; i++) {
      const a = anchorPoint('town', ids[i]!);
      const b = anchorPoint('town', ids[i + 1]!);
      if (a && b && graphOf('town')?.plan(a, b)) {
        from = { x: a.x, y: a.y };
        to = { x: b.x, y: b.y };
      }
    }
    expect(from).not.toBeNull();
    const before = worldRoutePlanner.plan('town', from!, to!, 'npc_pedestrian');
    expect(before, '小镇这两点之间有路').not.toBeNull();
    const colliders = town.queryMapColliders('town');
    const clearBefore = before!.pts.every((p, i) => i === 0 || isSegmentClear(before!.pts[i - 1]!, p, NPC_FOOTPRINT, colliders));
    registerNpcCollision('town', town);
    try {
      const after = worldRoutePlanner.plan('town', from!, to!, 'npc_pedestrian');
      expect(after).not.toBeNull();
      const townColliders = town.queryMapColliders('town', {
        minX: Math.min(from!.x, to!.x) - 400, minY: Math.min(from!.y, to!.y) - 400, maxX: Math.max(from!.x, to!.x) + 400, maxY: Math.max(from!.y, to!.y) + 400,
      });
      for (let i = 1; i < after!.pts.length; i++) {
        expect(isSegmentClear(after!.pts[i - 1]!, after!.pts[i]!, NPC_FOOTPRINT, townColliders), `segment ${i}`).toBe(true);
      }
      if (clearBefore) expect(after!.pts, '没被实体挡的路线一个点都不改').toEqual(before!.pts);
      // 在这条路中间放一棵树（圆 r 7 的实体）：路线必须绕开它；每一段仍然不碰实体
      const mid = before!.pts[Math.floor(before!.pts.length / 2)]!;
      const blocked = buildTownEntityRegistry();
      blocked.registerDefinition(DISC_DEF);
      blocked.registerInstance({ instanceId: 't57b_road_tree', defId: DISC_DEF.defId, mapId: 'town', transform: { x: mid.x, y: mid.y, rotation: 0, scaleX: 7, scaleY: 7 } });
      registerNpcCollision('town', blocked);
      const around = worldRoutePlanner.plan('town', from!, to!, 'npc_pedestrian');
      expect(around, '绕得过去').not.toBeNull();
      expect(around!.pts).not.toEqual(before!.pts);
      const all = blocked.queryMapColliders('town');
      for (let i = 1; i < around!.pts.length; i++) {
        expect(isSegmentClear(around!.pts[i - 1]!, around!.pts[i]!, NPC_FOOTPRINT, all), `around segment ${i}`).toBe(true);
      }
      // 预算用完只给半截（budgeted）：不是路——如实报无路，绝不拿半截当找到的路线
      setNpcFineRouteOptions({ maxExpansions: 1 });
      expect(worldRoutePlanner.plan('town', from!, to!, 'npc_pedestrian')).toBeNull();
    } finally {
      clearNpcCollision('town');
    }
  });

  it('57 Lane B: 小镇真实的树干实例也挡得住居民：穿过树干中心的路线停住或绕过去，零穿透', () => {
    const town = buildTownEntityRegistry();
    const trunk = town.listInstances('town').find((i) => i.defId === TOWN_TREE_TRUNK_DEF_ID)!;
    const cx = trunk.transform.x;
    const cy = trunk.transform.y - 1;
    registerNpcCollision('town', town);
    try {
      const a = npcGoing('npc_town_tree', { x: cx - 120, y: cy }, { x: cx + 120, y: cy });
      a.mapId = 'town';
      a.route[0] = { ...a.route[0]!, mapId: 'town' };
      a.dest = { ...a.dest!, mapId: 'town' };
      let now = 0;
      let worst = 0;
      const trunkShape = town.getResolved(trunk.instanceId)!.colliders[0]!.shape;
      for (let i = 0; i < 400; i++) {
        now += DT;
        stepNpcActual(a, env(now, DT));
        worst = Math.max(worst, penetration(a.motion, NPC, town.queryMapColliders('town', sweepQueryBounds(a.motion, { x: 0, y: 0 }, NPC))));
      }
      expect(worst, '树和它所在的花坛都没穿过去').toBeLessThanOrEqual(0.1);
      expect(circleVsShape(a.motion, NPC.radius, trunkShape).overlapping, '终点不在树干里').toBe(false);
      // 要么停在树前（被挡放弃），要么贴着花坛 / 树干滑过去到了对面：都是真实的停 / 绕，不是直线穿过去
      const stoppedBefore = a.stuck !== null && a.motion.x < cx;
      const passedAround = a.arrived && a.motion.x > cx;
      expect(stoppedBefore || passedAround, `x=${a.motion.x.toFixed(1)} stuck=${a.stuck}`).toBe(true);
      if (passedAround) expect(a.motion.x).toBeCloseTo(cx + 120, 5);
    } finally {
      clearNpcCollision('town');
    }
  });
});

describe('57 号 §4.5：动态角色层与窄门洞让路', () => {
  let registry: EntityGeometryRegistry;
  beforeEach(() => {
    resetCollisionCounters();
    registry = registryWith();
  });

  /** 一扇一格宽的门洞：x 390..410 的墙，中间 y 288..312 的缝（主角 22 刚好过；两个人并排放不下） */
  const doorway = (): readonly ResolvedCollider[] => [
    ...put(registry, 'wall_n', BOX_DEF.defId, 400, 194, 20, 188),
    ...put(registry, 'wall_s', BOX_DEF.defId, 400, 406, 20, 188),
  ];

  it.each([false, true])('57 Lane B: 地面走跑只点一次，路上的角色稍后让开仍能继续原路线（forceRun=%s）', forceRun => {
    let now = 0;
    const failed: Vec2[] = [];
    const walker = new PlayerWalker({ x: 100, y: 300 }, {
      grid: lab(), session: new MoveSession(() => now), hooks: { onUnreachable: pt => failed.push(pt) },
    });
    walker.setCollisionContext({ registry, mapId: MAP, footprint: HERO, actorId: 'player' });
    const blocker = { x: 190, y: 300 };
    registry.upsertActor({ id: 'companion', mapId: MAP, footprint: PET, pos: blocker });
    const goal = { x: 500, y: 300 };
    expect(walker.moveTo(goal, { forceRun })).toBe('walking');
    let blockedAt: number | undefined;
    let released = false;
    let minDistance = Infinity;
    for (; now < 10000 && walker.walking; now += DT) {
      walker.tick(DT);
      if (walker.motion.traceInfo?.hitInstanceIds.includes('companion')) blockedAt ??= now;
      if (!released) {
        minDistance = Math.min(minDistance, Math.hypot(walker.pos.x - blocker.x, walker.pos.y - blocker.y));
        if (blockedAt !== undefined && now - blockedAt >= 1200) {
          registry.moveActor('companion', { x: blocker.x, y: blocker.y + 56 });
          released = true;
        }
      }
    }
    expect(released).toBe(true);
    expect(minDistance).toBeGreaterThanOrEqual(HERO.radius + PET.radius - 0.01);
    expect(failed).toEqual([]);
    expect(walker.pos).toEqual(goal);
  });

  it('57 Lane B: 小伙伴仅在实际挡住玩家时中断自由地面动作，沿扫掠让开', () => {
    const grid = lab();
    const walker = new PlayerWalker({ x: 100, y: 300 }, { grid });
    walker.setCollisionContext({ registry, mapId: MAP, footprint: HERO, actorId: 'player' });
    const pet = new PetFollower({ x: 190, y: 300 }, { grid, species: 'rabbit', random: () => 0.75 });
    pet.setCollisionContext({ registry, mapId: MAP, footprint: PET, actorId: 'companion' });
    for (let i = 0; i < 60; i++) pet.tick(DT, walker.pos, 1);
    expect(pet.action).toBe('rabbit_ears');
    const goal = { x: 300, y: 300 };
    walker.moveTo(goal);
    let interrupted = false;
    for (let i = 0; i < 300 && walker.walking; i++) {
      walker.tick(DT);
      const pushed = (registry.getActor('player')?.blockedMs ?? 0) > 0;
      pet.tick(DT, walker.pos, 1);
      if (!interrupted && !pet.action) {
        expect(pushed).toBe(true);
        expect(pet.motion.x).toBeGreaterThan(190);
        interrupted = true;
      }
    }
    expect(interrupted).toBe(true);
    expect(walker.pos).toEqual(goal);
  });

  it.each(['cancel', 'replace'])('57 Lane B: 等待让路时 %s，旧接近动作立即失效', action => {
    const walker = new PlayerWalker({ x: 100, y: 300 }, { grid: lab() });
    walker.setCollisionContext({ registry, mapId: MAP, footprint: HERO, actorId: 'player' });
    registry.upsertActor({ id: 'guard', mapId: MAP, footprint: NPC, pos: { x: 175, y: 300 } });
    const events: string[] = [];
    walker.moveTo({ x: 500, y: 300 }, {
      onArrive: () => events.push('old'), onCancel: () => events.push('cancel'), onUnreachable: () => events.push('failed'),
    });
    for (let i = 0; i < 75; i++) walker.tick(DT);
    expect(walker.motion.traceInfo?.replanReason).toBe('actor');
    const at = walker.pos;
    const next = { x: 50, y: 300 };
    if (action === 'cancel') walker.cancel();
    else walker.moveTo(next, { onArrive: () => events.push('new') });
    expect(events).toEqual(['cancel']);
    registry.moveActor('guard', { x: 175, y: 390 });
    for (let i = 0; i < 200; i++) walker.tick(DT);
    expect(events).toEqual(action === 'cancel' ? ['cancel'] : ['cancel', 'new']);
    expect(walker.pos).toEqual(action === 'cancel' ? at : next);
  });

  it('57 Lane B: 门洞里被玩家挡住的宠物立刻让路并从玩家身边挤过去；玩家永远不让宠物', () => {
    doorway();
    const playerAt = { x: 400, y: 300 };
    registry.upsertActor({ id: 'player', mapId: MAP, footprint: HERO, pos: playerAt });
    const pet = new PetFollower({ x: 300, y: 300 }, { grid: lab(), distance: 42, settle: 6, speed: 150 });
    pet.setCollisionContext({ registry, mapId: MAP, footprint: PET, actorId: 'pet' });
    expect(registry.geometryRevision(MAP), '登记角色不递增几何版本').toBe(2);
    let yieldedAt = -1;
    let inNarrowAtYield = false;
    let worst = 0;
    const playerShape = { kind: 'circle' as const, cx: playerAt.x, cy: playerAt.y, r: HERO.radius };
    for (let i = 0; i < 400; i++) {
      pet.tick(DT, playerAt, -1);
      const info = pet.motion.traceInfo!;
      if (yieldedAt < 0 && info.yieldTo === 'player') {
        yieldedAt = i;
        inNarrowAtYield = info.inNarrowPassage;
      }
      worst = Math.max(worst, penetrationOf(pet.motion, PET, playerShape));
    }
    expect(yieldedAt, '被玩家挡住就让路').toBeGreaterThan(0);
    expect(inNarrowAtYield, '门洞里：不用顶满 300ms').toBe(true);
    expect(registry.getActor('pet')!.blockedMs).toBeLessThan(DOORWAY_DEADLOCK_MS);
    expect(pet.motion.x, '从玩家身边挤过去到了主人另一侧').toBeGreaterThan(410 + PET.radius);
    expect(Math.hypot(pet.motion.x - 442, pet.motion.y - 310)).toBeLessThan(14);
    // 让路期间放行的是玩家这一个碰撞体；墙照旧挡着：全程没穿墙
    const walls = registry.queryMapColliders(MAP).filter((c) => c.group === 'test');
    expect(penetration(pet.motion, PET, walls)).toBeLessThanOrEqual(0.1);
    expect(worst, '放行期间和玩家的重叠只会在穿过的一瞬间，不是穿透进墙').toBeLessThan(HERO.radius + PET.radius);
    expect(registry.getActor('pet')!.blockedMs, '过去了就不再被挡').toBe(0);

    // 反过来：玩家走向站在路中间的 NPC——玩家是最高优先级，永远不让；挤不动如实报去不了，不穿过对方
    const standing = { x: 400, y: 300 };
    registry.upsertActor({ id: 'npc:guard', mapId: MAP, footprint: NPC, pos: standing });
    const walker = new PlayerWalker({ x: 100, y: 300 }, { grid: lab() });
    walker.setCollisionContext({ registry, mapId: MAP, footprint: HERO, actorId: 'player' });
    const log = { arrive: 0, unreachable: 0 };
    walker.moveTo({ x: 700, y: 300 }, { onArrive: () => void (log.arrive += 1), onUnreachable: () => void (log.unreachable += 1) });
    let yieldFrames = 0;
    let playerWorst = 0;
    let blockedMsMax = 0;
    for (let i = 0; i < 400 && walker.walking; i++) {
      walker.tick(DT);
      if (walker.motion.traceInfo!.yieldTo !== null) yieldFrames++;
      blockedMsMax = Math.max(blockedMsMax, registry.getActor('player')!.blockedMs);
      playerWorst = Math.max(playerWorst, penetrationOf(walker.pos, HERO, { kind: 'circle', cx: standing.x, cy: standing.y, r: NPC.radius }));
    }
    expect(walker.walking, '不会永远顶着推').toBe(false);
    expect(yieldFrames, '玩家一帧都不让').toBe(0);
    expect(blockedMsMax, '玩家的被挡时长照实累计').toBeGreaterThan(DOORWAY_DEADLOCK_MS);
    expect(log.arrive).toBe(0);
    expect(log.unreachable).toBe(1);
    expect(playerWorst).toBeLessThanOrEqual(0.1);
    expect(walker.motion.traceInfo!.replanReason).toBe('actor');
  });

  it('57 Lane B: 开阔地里玩家走向站着做事的路人：被挤的是路人——它顺着接触法线让开，玩家走过去；两个人都停住以后动态层零更新', () => {
    registerNpcCollision(MAP, registry, lab());
    try {
      const npc = npcGoing('npc_stand', { x: 400, y: 300 }, { x: 400, y: 300 });
      let now = 0;
      stepNpcActual(npc, env((now += DT), DT));
      expect(npc.arrived, '站在自己的站上').toBe(true);
      expect(registry.getActor(npcActorId('npc_stand')), '到场的人物在动态层里').toBeDefined();
      const walker = new PlayerWalker({ x: 100, y: 300 }, { grid: lab() });
      walker.setCollisionContext({ registry, mapId: MAP, footprint: HERO, actorId: 'player' });
      let arrived = 0;
      const end: string[] = [];
      walker.moveTo({ x: 500, y: 300 }, { onArrive: () => void (arrived += 1), onUnreachable: () => void end.push('unreachable'), onCancel: () => void end.push('cancel') });
      expect(end).toEqual([]);
      let worst = 0;
      let aside = 0;
      let updatesPerFrame = 0;
      for (let i = 0; i < 600 && walker.walking; i++) {
        walker.tick(DT);
        resetCollisionCounters();
        stepNpcActual(npc, env((now += DT), DT));
        updatesPerFrame = Math.max(updatesPerFrame, collisionCounters.dynamicIndexUpdates);
        if (Math.hypot(npc.motion.x - 400, npc.motion.y - 300) > 20) aside++;
        worst = Math.max(worst, penetrationOf(npc.motion, NPC, { kind: 'circle', cx: walker.pos.x, cy: walker.pos.y, r: HERO.radius }));
      }
      expect(arrived, '玩家到了').toBe(1);
      expect(aside, '路人确实让开了（往上 / 往下挪了）').toBeGreaterThan(0);
      expect(worst, '没有被玩家压进身位里').toBeLessThanOrEqual(0.1);
      expect(updatesPerFrame, '路人一帧最多重排一次动态层').toBeLessThanOrEqual(1);
      // 两个人都停住：动态层零更新、零扫掠
      // 路人让开的那一步走完（一步的路线，几帧）
      for (let i = 0; i < 20 && npc.motion.path.length > 0; i++) stepNpcActual(npc, env((now += DT), DT));
      resetCollisionCounters();
      for (let i = 0; i < 20; i++) {
        walker.tick(DT);
        stepNpcActual(npc, env((now += DT), DT));
      }
      expect(collisionCounters.dynamicIndexUpdates, '停住的角色零多余物理').toBe(0);
      expect(collisionCounters.sweeps).toBe(0);
    } finally {
      clearNpcCollision(MAP);
    }
  });

  it('57 Lane B: 动态层从不递增 geometryRevision；登记实体才递增；同一毫秒同一角色不推进第二次', () => {
    const rev0 = registry.geometryRevision(MAP);
    registry.upsertActor({ id: 'player', mapId: MAP, footprint: HERO, pos: { x: 100, y: 100 } });
    for (let i = 0; i < 50; i++) registry.moveActor('player', { x: 100 + i, y: 100 });
    registry.removeActor('player');
    expect(registry.geometryRevision(MAP)).toBe(rev0);
    put(registry, 'sofa', BOX_DEF.defId, 300, 300, 80, 40);
    expect(registry.geometryRevision(MAP)).toBe(rev0 + 1);
    // 同一毫秒调两次 stepNpcActual：第二次不推进（位置不变）
    registerNpcCollision(MAP, registry, lab());
    try {
      const a = npcGoing('npc_twice', { x: 100, y: 100 }, { x: 700, y: 100 });
      stepNpcActual(a, env(1000, DT));
      const once = { x: a.motion.x, y: a.motion.y };
      stepNpcActual(a, env(1000, DT));
      expect({ x: a.motion.x, y: a.motion.y }).toEqual(once);
      stepNpcActual(a, env(1016, DT));
      expect(a.motion.x).toBeCloseTo(once.x + (120 * DT) / 1000, 9);
    } finally {
      clearNpcCollision(MAP);
    }
  });
});

describe('57 号 §4.4：PetFollower 的复核与重规划', () => {
  let registry: EntityGeometryRegistry;
  beforeEach(() => {
    registry = registryWith();
  });

  it('57 Lane B: 顶住只有实体、网格不知道的墙：100ms 重规划一次，满 600ms 放弃清掉路线；主人挪了立刻重新规划；setGrid 复核后绕路', () => {
    put(registry, 'glass', BOX_DEF.defId, 200, 300, 12, 400);
    const nav = lab();
    const player = { x: 400, y: 300 };
    const pet = new PetFollower({ x: 100, y: 300 }, { grid: nav, distance: 42, settle: 6, speed: 150 });
    pet.setCollisionContext({ registry, mapId: MAP, footprint: PET });
    let replannedAt = -1;
    let gaveUpAt = -1;
    let worst = 0;
    for (let i = 0; i < 80; i++) {
      pet.tick(DT, player, 1);
      if (replannedAt < 0 && pet.replans === 1) replannedAt = i;
      if (gaveUpAt < 0 && pet.replans === 1 && pet.motion.path.length === 0) gaveUpAt = i;
      worst = Math.max(worst, penetration(pet.motion, PET, registry.queryMapColliders(MAP)));
    }
    expect(replannedAt, '顶住满 100ms 重规划').toBeGreaterThan(0);
    expect(gaveUpAt, '之后挤不动，满放弃窗口路线清掉').toBeGreaterThan(replannedAt);
    expect(gaveUpAt - replannedAt).toBeLessThanOrEqual(Math.ceil((PET_STUCK_GIVEUP_MS - REPLAN_DEBOUNCE_MS) / DT) + 2);
    expect(pet.motion.x, '停在玻璃外面').toBeCloseTo(200 - 6 - PET.radius, 1);
    expect(worst).toBeLessThanOrEqual(0.1);
    // 放弃期间主人不动：不再走
    for (let i = 0; i < 60; i++) pet.tick(DT, player, 1);
    expect(pet.motion.path).toEqual([]);
    expect(pet.replans).toBe(1);
    // 主人挪了（> 40）：立刻重新规划
    pet.tick(DT, { x: 900, y: 300 }, 1);
    expect(pet.motion.path.length).toBeGreaterThan(0);
    expect(pet.replans).toBe(1);
    // 同一张网格再 setGrid：路线还通，不重规划、路径数组不换
    const pathBefore = pet.motion.path;
    pet.setGrid(nav);
    pet.tick(DT, { x: 900, y: 300 }, 1);
    expect(pet.replans).toBe(1);
    expect(pet.motion.path).toBe(pathBefore);
    // 新网格把剩下的路封了、上面留着口（玻璃这块只有实体的障碍同时拿掉）：下一帧先按新网格重规划，绕上去
    registry.removeInstance('glass');
    const next = lab([{ x: 500, y: 150, width: 40, height: 650 }, { x: 500, y: 0, width: 40, height: 110 }]);
    pet.setGrid(next);
    pet.tick(DT, { x: 900, y: 300 }, 1);
    expect(pet.replans, 'setGrid 复核出不通就重规划').toBe(2);
    let minY = 1000;
    for (let i = 0; i < 600; i++) {
      pet.tick(DT, { x: 900, y: 300 }, 1);
      minY = Math.min(minY, pet.motion.y);
    }
    expect(Math.hypot(pet.motion.x - 858, pet.motion.y - 310)).toBeLessThan(14);
    expect(minY, '从上面的口（y 120..140 那一行）绕过去了').toBeLessThan(145);
    expect(PET_FOLLOWER_STALL_RETRY_MS).toBe(3000);
  });
});

describe('途中被动态角色与身旁静态设施混合命中时的让路等待', () => {
  it('狭窄门洞旁宠物站在下方设施旁：扫掠同时命中宠物与设施 id 时不按静态撞墙 200ms 放弃，等宠物走开后到达', () => {
    const registry = registryWith();
    // 上下门柱只留 y 150..190 的 40u 门洞；下方门柱沿用粮盆实例 id，玩家被宠物顶住时会同时扫到两者
    put(registry, 'frame_top', BOX_DEF.defId, 200, 65, 20, 170);
    put(registry, 'starter_paw_bowl', BOX_DEF.defId, 200, 495, 20, 610);
    const bounds = lab();
    const start = { x: 60, y: 170 };
    const dest = { x: 340, y: 170 };
    const nav = buildEntityNavGrid({ registry, mapId: MAP, bounds, footprint: PLAYER_FOOTPRINT, cellSize: 20 });
    const grid = nav.gridFor(start, dest);
    let now = 0;
    const events: string[] = [];
    let hookUnreachable = 0;
    // 与 roomSimulation 一致：普通接近 walkToPoint、不接 actorYield，只验证角色让路的有界等待本身
    const walker = new PlayerWalker(start, {
      grid,
      session: new MoveSession(() => now),
      hooks: { onUnreachable: () => { hookUnreachable += 1; } },
    });
    walker.setGrid(grid);
    walker.setCollisionContext({ registry, mapId: MAP, footprint: PLAYER_FOOTPRINT, actorId: 'player' });
    registry.upsertActor({ id: 'pet:blocker', mapId: MAP, footprint: PET, pos: { x: 200, y: 166 } });
    const status = walker.walkToPoint(dest, dest.x, () => events.push('arrive'), {
      onUnreachable: () => events.push('unreachable'),
      onCancel: () => events.push('cancel'),
    });
    expect(status).toBe('walking');
    const statics = registry.queryMapColliders(MAP, undefined, { includeDynamicObstacles: false });
    let firstHitAt = -1;
    let movedPet = false;
    let sawMixedHit = false;
    let maxStaticPen = 0;
    for (let i = 0; i < 600 && walker.walking; i++) {
      now += DT;
      walker.tick(DT);
      const hits = walker.motion.traceInfo?.hitInstanceIds ?? [];
      if (hits.includes('pet:blocker')) {
        if (firstHitAt < 0) firstHitAt = now;
        if (hits.some((id) => id !== 'pet:blocker')) sawMixedHit = true;
        if (now - firstHitAt >= 900 && !movedPet) {
          movedPet = true;
          registry.moveActor('pet:blocker', { x: 240, y: 110 });
        }
      }
      maxStaticPen = Math.max(maxStaticPen, penetration(walker.pos, PLAYER_FOOTPRINT, statics));
    }
    expect(firstHitAt).toBeGreaterThan(0);
    expect(sawMixedHit, '命中列表同时含宠物 id 与静态设施 id，确实走到原缺陷分支').toBe(true);
    expect(movedPet).toBe(true);
    expect(events, '等过宠物逗留期后按原意图到达，中途不报去不了也不取消').toEqual(['arrive']);
    expect(hookUnreachable).toBe(0);
    expect(now - firstHitAt, '从撞到宠物到到达明显超过旧的 200ms 放弃窗口').toBeGreaterThan(900);
    expect(Math.hypot(walker.pos.x - dest.x, walker.pos.y - dest.y)).toBeLessThanOrEqual(24);
    expect(maxStaticPen).toBeLessThanOrEqual(0.1);
  });
});

describe('固定站位（strictArrival）被跟随宠物占住时的让路', () => {
  // 与超市 fish 站位同一几何：冷柜 solid x 836..1084 / 肉柜 solid x 516..764，底边都是 y=232，站位 (844, 286)
  const DEST = { x: 844, y: 286 };
  const PUSH = PUSHING_PLAYER_FOOTPRINT;

  function aisleRegistry(): EntityGeometryRegistry {
    const reg = registryWith();
    put(reg, 'freezer', BOX_DEF.defId, 960, 198, 248, 68);
    put(reg, 'meat_fridge', BOX_DEF.defId, 640, 198, 248, 68);
    return reg;
  }

  function strictStandSim(petStart: Vec2, random: () => number = () => 0.9) {
    const registry = aisleRegistry();
    const bounds = lab();
    const playerNav = buildEntityNavGrid({ registry, mapId: MAP, bounds, footprint: PUSH, cellSize: 20 });
    const petNav = buildEntityNavGrid({ registry, mapId: MAP, bounds, footprint: PET, cellSize: 20 });
    const pet = new PetFollower(petStart, { grid: petNav.inflated, species: 'cat', random });
    pet.setCollisionContext({ registry, mapId: MAP, footprint: PET, actorId: 'pet:follower' });
    const events: string[] = [];
    let hookUnreachable = 0;
    let now = 0;
    const walker = new PlayerWalker({ x: 912, y: 286 }, {
      grid: playerNav.gridFor({ x: 912, y: 286 }, DEST),
      session: new MoveSession(() => now),
      // 与超市 MarketSimulation 相同的纯接线：请求交给跟随宠物，释放交给 releaseYield，不判断任何具体 ID
      actorYield: (req) => {
        if (!req) {
          pet.releaseYield();
          return false;
        }
        return pet.requestYield(req);
      },
      hooks: { onUnreachable: () => { hookUnreachable += 1; } },
    });
    walker.setCollisionContext({ registry, mapId: MAP, footprint: PUSH, actorId: 'player' });
    return {
      registry, walker, pet, events,
      hookUnreachableCount: () => hookUnreachable,
      elapsed: () => now,
      step: () => {
        now += DT;
        walker.tick(DT);
        pet.tick(DT, walker.pos, walker.facing);
      },
    };
  }

  it('宠物站在目的地与玩家之间：真实寻路让路，玩家不忽略碰撞、不穿透、不瞬移，按 strictArrival 精确到达', () => {
    const sim = strictStandSim({ x: 838, y: 289 });
    const { walker, pet, events, registry } = sim;
    const statics = registry.queryMapColliders(MAP);
    const status = walker.walkToSpot(DEST, {
      strictArrival: true,
      reachTolerance: 6,
      faceX: 892,
      onArrive: () => events.push('arrive'),
      onCancel: () => events.push('cancel'),
      onUnreachable: () => events.push('unreachable'),
    });
    expect(status).toBe('walking');
    let maxStaticPlayer = 0;
    let maxStaticPet = 0;
    let maxPairOverlap = 0;
    let maxPetStep = 0;
    let hitPet = false;
    for (let i = 0; i < 600 && walker.walking; i++) {
      const beforePet = { x: pet.motion.x, y: pet.motion.y };
      sim.step();
      if (walker.motion.traceInfo?.hitInstanceIds.includes('pet:follower')) hitPet = true;
      maxStaticPlayer = Math.max(maxStaticPlayer, penetration(walker.pos, PUSH, statics));
      maxStaticPet = Math.max(maxStaticPet, penetration(pet.motion, PET, statics));
      maxPairOverlap = Math.max(maxPairOverlap, penetrationOf(walker.pos, PUSH, { kind: 'circle', cx: pet.motion.x, cy: pet.motion.y, r: PET.radius }));
      maxPetStep = Math.max(maxPetStep, Math.hypot(pet.motion.x - beforePet.x, pet.motion.y - beforePet.y));
    }
    expect(hitPet, '确实先撞到了占住目的地的跟随宠物').toBe(true);
    expect(events, '宠物让开后按原到达回调到达一次，不报去不了').toEqual(['arrive']);
    expect(sim.hookUnreachableCount()).toBe(0);
    expect(walker.pos.x, 'strictArrival 精确落在原目标 x（容差没放大）').toBeCloseTo(DEST.x, 5);
    expect(walker.pos.y, 'strictArrival 精确落在原目标 y').toBeCloseTo(DEST.y, 5);
    expect(Math.hypot(pet.motion.x - DEST.x, pet.motion.y - DEST.y), '宠物让到了站得下的位置').toBeGreaterThanOrEqual(PET.radius + PUSH.radius);
    expect(maxStaticPlayer).toBeLessThanOrEqual(0.1);
    expect(maxStaticPet).toBeLessThanOrEqual(0.1);
    expect(maxPairOverlap, '玩家和宠物全程互相硬碰撞：没有把宠物放进忽略名单穿过去').toBeLessThanOrEqual(0.1);
    expect(maxPetStep, '宠物全程按步速连续移动，没有瞬移').toBeLessThan(5);
  });

  it('让路预算有界：宠物接手后玩家在原本 ~300ms 撞墙放弃的窗口之后仍在等让路，随后到达', () => {
    const probe = strictStandSim({ x: 838, y: 289 });
    probe.walker.walkToSpot(DEST, { strictArrival: true, reachTolerance: 6, onArrive: () => probe.events.push('arrive'), onUnreachable: () => probe.events.push('unreachable') });
    let probeHitAt = -1;
    for (let i = 0; i < 200; i++) {
      probe.step();
      if (probeHitAt < 0 && probe.walker.motion.traceInfo?.hitInstanceIds.includes('pet:follower')) probeHitAt = probe.elapsed();
      if (probeHitAt >= 0 && probe.elapsed() - probeHitAt >= 420) break;
    }
    expect(probeHitAt).toBeGreaterThan(0);
    expect(probe.events, '撞到宠物 420ms 时仍在让路 / 走向目标，没有按旧窗口报 unreachable').toEqual([]);
    expect(probe.walker.walking).toBe(true);
    // 但整程不会无限等：必须在几秒内走完到达
    for (let i = 0; i < 300 && probe.walker.walking; i++) probe.step();
    expect(probe.events).toEqual(['arrive']);
  });

  it.each([
    { name: 'NPC 占住目标', id: 'npc:occupier', footprint: NPC },
    { name: '只有动态层碰撞体、没有跟随宠物接手让路', id: 'pet:unowned', footprint: PET },
  ])('$name：没有可让路者时不延长等待，按原窗口快速失败（$id）', ({ id, footprint }) => {
    const sim = strictStandSim({ x: 844, y: 420 });
    sim.registry.upsertActor({ id, mapId: MAP, footprint, pos: { x: DEST.x, y: DEST.y } });
    const { walker, events } = sim;
    walker.walkToSpot(DEST, {
      strictArrival: true,
      reachTolerance: 6,
      onArrive: () => events.push('arrive'),
      onUnreachable: () => events.push('unreachable'),
      onCancel: () => events.push('cancel'),
    });
    let hitAt = -1;
    let framesAfterGiveUp = 0;
    for (let i = 0; i < 600; i++) {
      sim.step();
      if (hitAt < 0 && walker.motion.traceInfo?.hitInstanceIds.includes(id)) hitAt = sim.elapsed();
      if (!walker.walking) {
        framesAfterGiveUp = i;
        break;
      }
    }
    expect(hitAt).toBeGreaterThan(0);
    expect(events, '去不了只报一次，不触发到达或取消').toEqual(['unreachable']);
    expect(sim.hookUnreachableCount()).toBe(1);
    const stallMs = sim.elapsed() - hitAt;
    expect(stallMs, '占目标的不是可让路者：不进入让路等待，按原快速失败窗口结束').toBeLessThanOrEqual(REPLAN_DEBOUNCE_MS + 400);
    expect(framesAfterGiveUp).toBeLessThan(600);
    // 结束后再走 1 秒：回调不重复、人物不继续往目标挤
    const held = walker.pos;
    for (let i = 0; i < 60; i++) sim.step();
    expect(events).toEqual(['unreachable']);
    expect(walker.pos).toEqual(held);
  });

  it.each(['cancel', 'replace'] as const)('让路途中 %s：让路立即释放、旧回调只结算取消一次、不串到后续帧', (mode) => {
    const sim = strictStandSim({ x: 838, y: 289 });
    const { walker, pet, events } = sim;
    walker.walkToSpot(DEST, {
      strictArrival: true,
      reachTolerance: 6,
      onArrive: () => events.push('old_arrive'),
      onCancel: () => events.push('old_cancel'),
      onUnreachable: () => events.push('old_fail'),
    });
    let hitAt = -1;
    for (let i = 0; i < 200; i++) {
      sim.step();
      if (hitAt < 0 && walker.motion.traceInfo?.hitInstanceIds.includes('pet:follower')) hitAt = sim.elapsed();
      if (hitAt >= 0 && sim.elapsed() - hitAt >= 96) break;
    }
    expect(hitAt).toBeGreaterThan(0);
    expect(walker.walking).toBe(true);
    expect(events).toEqual([]);

    if (mode === 'cancel') {
      walker.cancel();
      expect(events).toEqual(['old_cancel']);
      expect(walker.walking).toBe(false);
      const stopped = walker.pos;
      for (let i = 0; i < 120; i++) sim.step();
      expect(events, '取消后宠物恢复跟随、旧到达 / 失败回调都不再触发').toEqual(['old_cancel']);
      expect(sim.hookUnreachableCount()).toBe(0);
      expect(walker.pos).toEqual(stopped);
    } else {
      const next = { x: 940, y: 300 };
      const status = walker.walkToSpot(next, {
        strictArrival: true,
        reachTolerance: 6,
        onArrive: () => events.push('new_arrive'),
        onCancel: () => events.push('new_cancel'),
        onUnreachable: () => events.push('new_fail'),
      });
      expect(status).toBe('walking');
      expect(events).toEqual(['old_cancel']);
      for (let i = 0; i < 400 && walker.walking; i++) sim.step();
      expect(events).toEqual(['old_cancel', 'new_arrive']);
      expect(sim.hookUnreachableCount()).toBe(0);
      expect(walker.pos.x).toBeCloseTo(next.x, 5);
      expect(walker.pos.y).toBeCloseTo(next.y, 5);
      for (let i = 0; i < 30; i++) sim.step();
      expect(events, '到达回调只触发一次').toEqual(['old_cancel', 'new_arrive']);
      expect(pet.motion.x).not.toBeNaN();
    }
  });
});

describe('途中被真实跟随宠物堵住时的侧向让位', () => {
  const PUSH = PUSHING_PLAYER_FOOTPRINT;
  const GOAL = { x: 400, y: 60 };
  const WAIT = { x: 400, y: 250 };
  const PET_ID = 'pet:follower';

  function routeYieldSim() {
    const registry = registryWith();
    const grid = lab();
    const events: string[] = [];
    let now = 0;
    let accepted = 0;
    let released = 0;
    let hookUnreachable = 0;
    // 使用超市同款跟随距离和真实推车足迹，宠物从玩家前方阻挡接近路线。
    const pet = new PetFollower(WAIT, { grid, species: 'rabbit', random: () => 0.9 });
    pet.setCollisionContext({ registry, mapId: MAP, footprint: PET, actorId: PET_ID });
    const walker = new PlayerWalker({ x: 400, y: 250 + PUSH.radius + PET.radius + 0.2 }, {
      grid,
      autoJog: false,
      session: new MoveSession(() => now),
      actorYield: (req) => {
        if (!req) {
          released += 1;
          pet.releaseYield();
          return false;
        }
        const took = pet.requestYield(req);
        if (took) accepted += 1;
        return took;
      },
      hooks: { onUnreachable: () => { hookUnreachable += 1; } },
    });
    walker.setMoveAction('cart');
    walker.setCollisionContext({ registry, mapId: MAP, footprint: PUSH, actorId: 'player' });
    return {
      walker, pet, events,
      acceptedCount: () => accepted,
      releaseCount: () => released,
      hookUnreachableCount: () => hookUnreachable,
      start: () => walker.walkToSpot(GOAL, {
        strictArrival: true, reachTolerance: 6, faceX: GOAL.x,
        onArrive: () => events.push('arrive'),
        onCancel: () => events.push('cancel'),
        onUnreachable: () => events.push('unreachable'),
      }),
      step: () => {
        now += DT;
        walker.tick(DT);
        // 复现一次途中占位，接到让位请求后立即恢复真实跟随。
        pet.tick(DT, walker.pos, walker.facing, accepted ? undefined : { target: WAIT });
      },
    };
  }

  it('宠物在离终点还很远的路上持续堵住推车：请求真实侧让，全程硬碰撞，原目标只到达一次', () => {
    const sim = routeYieldSim();
    const { walker, pet, events } = sim;
    expect(sim.start()).toBe('walking');
    let hitPet = false;
    let maxSide = 0;
    let maxPairOverlap = 0;
    let maxPetStep = 0;
    for (let i = 0; i < 600 && walker.walking; i++) {
      const beforePet = { x: pet.motion.x, y: pet.motion.y };
      sim.step();
      if (walker.motion.traceInfo?.hitInstanceIds.includes(PET_ID)) hitPet = true;
      if (sim.acceptedCount() > 0) maxSide = Math.max(maxSide, Math.abs(pet.motion.x - 400));
      maxPairOverlap = Math.max(maxPairOverlap, penetrationOf(walker.pos, PUSH, {
        kind: 'circle', cx: pet.motion.x, cy: pet.motion.y, r: PET.radius,
      }));
      maxPetStep = Math.max(maxPetStep, Math.hypot(pet.motion.x - beforePet.x, pet.motion.y - beforePet.y));
    }
    expect(hitPet, '确实在途中撞到了真实宠物，不是终点占用').toBe(true);
    expect(Math.hypot(GOAL.x - 400, GOAL.y - 250), '首次阻挡处离原终点仍远').toBeGreaterThan(PUSH.radius + PET.radius + 20);
    expect(sim.acceptedCount(), '公共 actorYield 请求由真实 PetFollower 接手').toBeGreaterThan(0);
    expect(maxSide, '宠物沿真实让路路径向侧方离开，不是原地等待或穿过玩家').toBeGreaterThan(PUSH.radius + PET.radius);
    expect(maxPairOverlap, '推车与宠物保持硬碰撞，没有重叠穿透').toBeLessThanOrEqual(0.1);
    expect(maxPetStep, '侧让按原步速连续移动，没有瞬移').toBeLessThan(5);
    expect(events, '原移动意图保留，只到达一次，不取消、不报去不了').toEqual(['arrive']);
    expect(sim.hookUnreachableCount()).toBe(0);
    expect(walker.pos.x).toBeCloseTo(GOAL.x, 5);
    expect(walker.pos.y).toBeCloseTo(GOAL.y, 5);
    const arrivedAt = walker.pos;
    for (let i = 0; i < 30; i++) sim.step();
    expect(events, '到达回调不重复').toEqual(['arrive']);
    expect(walker.pos).toEqual(arrivedAt);
  });

  it.each(['cancel', 'replace'] as const)('途中侧让尚未完成时 %s：立即释放让位、清掉宠物旧路径且不串回调', (mode) => {
    const sim = routeYieldSim();
    const { walker, pet, events } = sim;
    expect(sim.start()).toBe('walking');
    for (let i = 0; i < 120 && !(sim.acceptedCount() > 0 && pet.motion.path.length > 0); i++) sim.step();
    expect(sim.acceptedCount(), '已进入真实途中让位').toBeGreaterThan(0);
    expect(pet.motion.path.length, '取消 / 换目标前侧让路径尚未走完').toBeGreaterThan(0);
    expect(events).toEqual([]);

    if (mode === 'cancel') {
      walker.cancel();
      expect(events).toEqual(['cancel']);
      expect(sim.releaseCount()).toBe(1);
      expect(pet.motion.path, '释放让位时清掉旧侧让路径').toEqual([]);
      const stopped = walker.pos;
      for (let i = 0; i < 120; i++) sim.step();
      expect(events, '旧到达 / 失败回调不再触发').toEqual(['cancel']);
      expect(sim.releaseCount(), '空请求只释放一次').toBe(1);
      expect(sim.hookUnreachableCount()).toBe(0);
      expect(walker.pos).toEqual(stopped);
    } else {
      const next = { x: 340, y: 350 };
      walker.moveTo(next, {
        onArrive: () => events.push('new_arrive'),
        onCancel: () => events.push('new_cancel'),
        onUnreachable: () => events.push('new_fail'),
      });
      expect(events).toEqual(['cancel']);
      expect(sim.releaseCount()).toBe(1);
      expect(pet.motion.path, '换目标立即清掉旧侧让路径').toEqual([]);
      for (let i = 0; i < 300 && walker.walking; i++) sim.step();
      expect(events, '新目标独立到达一次，不继承旧回调').toEqual(['cancel', 'new_arrive']);
      expect(sim.hookUnreachableCount()).toBe(0);
      expect(walker.pos.x).toBeCloseTo(next.x, 5);
      expect(walker.pos.y).toBeCloseTo(next.y, 5);
      for (let i = 0; i < 30; i++) sim.step();
      expect(events).toEqual(['cancel', 'new_arrive']);
    }
  });
});

describe('57 号「无假到达」', () => {
  it('57 Lane B: 薄玻璃对面的目标不算到了（stepActorMotion 和 PlayerWalker 都不触发到达）；玻璃里的目标（点到了实体上）照旧算', () => {
    const registry = registryWith();
    put(registry, 'glass', BOX_DEF.defId, 100, 120, 200, 4);
    const ctx: MotionCollisionContext = { registry, mapId: MAP, footprint: HERO };
    // 停点离玻璃下沿一个半径：y = 118 - 11 - 0.01 = 106.99；目标 (100, 124) 在玻璃另一侧 17 以内（< 半径 + 8）
    const behind = createActorMotion({ x: 100, y: 118 - HERO.radius - 0.01 });
    behind.path = [{ x: 100, y: 124 }];
    const res = stepActorMotion(behind, 100, { grid: lab(), groundSpeed: ACTOR_WALK_SPEED, collision: ctx });
    expect(res.arrived, '中间隔着玻璃：不算到了').toBe(false);
    expect(res.replanNeeded).toBe(true);
    expect(behind.traceInfo!.points.some((p) => p.kind === 'stop')).toBe(true);
    // 目标自己压在玻璃里：它是目的地，贴着停下算到了
    const inside = createActorMotion({ x: 100, y: 118 - HERO.radius - 0.01 });
    inside.path = [{ x: 100, y: 120 }];
    expect(stepActorMotion(inside, 100, { grid: lab(), groundSpeed: ACTOR_WALK_SPEED, collision: ctx }).arrived).toBe(true);

    // 主角：走到玻璃跟前后 dispatch 的容差（≥ 20）不能替它「到达」
    const walker = new PlayerWalker({ x: 100, y: 40 }, { grid: lab() });
    walker.setCollisionContext(ctx);
    const log = { arrive: 0, unreachable: 0 };
    walker.moveTo({ x: 100, y: 124 }, { onArrive: () => void (log.arrive += 1), onUnreachable: () => void (log.unreachable += 1) });
    let worst = 0;
    for (let i = 0; i < 400 && walker.walking; i++) {
      walker.tick(DT);
      worst = Math.max(worst, penetration(walker.pos, HERO, registry.queryMapColliders(MAP)));
    }
    expect(walker.walking).toBe(false);
    expect(log.arrive, '没有假到达').toBe(0);
    expect(log.unreachable, '如实报去不了').toBe(1);
    expect(walker.pos.y).toBeLessThan(118 - HERO.radius + 0.1);
    expect(worst).toBeLessThanOrEqual(0.1);
    // 对照：没有玻璃时同一个目标照常到达
    const open = new PlayerWalker({ x: 100, y: 40 }, { grid: lab() });
    let arrived = 0;
    open.moveTo({ x: 100, y: 124 }, { onArrive: () => void (arrived += 1) });
    for (let i = 0; i < 200 && open.walking; i++) open.tick(DT);
    expect(arrived).toBe(1);
    expect(open.pos.y).toBeCloseTo(124, 6);
  });
});

describe('57 号 §4.1：动作兼容表（gaitCompat）与拖拽走同一个入口', () => {
  it('57 Lane B: 兼容表：自由三种步态；推车 / 补货车禁 skip、想要 skip 降成 walk、偏好保留还车恢复；乘车 / 坐 / 卧锁自由移动；方向盘 / 托盘 / 持伞不限', () => {
    expect(GAIT_COMPAT.free.allowed).toEqual(['walk', 'run', 'skip']);
    for (const action of ['cart', 'trolley'] as const) {
      expect(gaitAllowed(action, 'skip')).toBe(false);
      expect(gaitAllowed(action, 'walk')).toBe(true);
      expect(gaitAllowed(action, 'run')).toBe(true);
      expect(effectiveGait(action, 'skip')).toBe('walk');
      expect(effectiveGait(action, 'run')).toBe('run');
      expect(gaitConstraintOf(action)).toBe('no_skip');
      expect(isFixedHandsAction(action)).toBe(true);
      expect(GAIT_COMPAT[action].locksLocomotion).toBe(false);
    }
    for (const action of ['ride', 'seat', 'lie'] as const) {
      expect(GAIT_COMPAT[action].allowed).toEqual([]);
      expect(GAIT_COMPAT[action].locksLocomotion).toBe(true);
    }
    for (const action of ['wheel', 'tray', 'umbrella'] as const) {
      expect(GAIT_COMPAT[action].allowed).toEqual(['walk', 'run', 'skip']);
      expect(gaitConstraintOf(action)).toBe('free');
    }
    expect(gaitConstraintOf('free')).toBe('free');
    expect(isFixedHandsAction('free')).toBe(false);

    // PlayerWalker 消费这张表：开着 Skip 偏好拿车 → 这一程走（不蹦跳）、偏好还是 skip、motion 记着被谁限的；还车 → 恢复蹦跳
    const nav = lab();
    let now = 1000;
    const session = new MoveSession(() => now);
    session.style = 'skip';
    const walker = new PlayerWalker({ x: 100, y: 300 }, { grid: nav, session });
    walker.setMoveAction('cart');
    expect(walker.moveAction).toBe('cart');
    walker.moveTo({ x: 250, y: 300 });
    expect(walker.skipping, '推车不蹦跳').toBe(false);
    expect(walker.gait, '有效步态是 walk').toBe('walk');
    expect(walker.jogging).toBe(false);
    expect(walker.gaitLimit).toBe('cart');
    expect(walker.motion.gaitLimitedBy).toBe('cart');
    expect(session.style, '全局偏好没动').toBe('skip');
    for (let i = 0; i < 5; i++) {
      now += DT;
      walker.tick(DT);
    }
    // 走到一半还车：正在走的这一程恢复蹦跳
    walker.setMoveAction('free');
    expect(walker.skipping, '还车恢复 Skip 偏好').toBe(true);
    expect(walker.gait).toBe('skip');
    expect(walker.gaitLimit).toBeNull();
    expect(walker.motion.gaitLimitedBy).toBeUndefined();
    // 双击强跑不受约束影响（跑本来就不是蹦跳）
    walker.setMoveAction('trolley');
    walker.runNow((req) => walker.moveTo(req.forceRun ? { x: 700, y: 300 } : { x: 250, y: 300 }, req));
    expect(walker.skipping).toBe(false);
    expect(walker.gait === 'run' || walker.gait === 'walk').toBe(true);
    const actions: MoveAction[] = ['free', 'cart', 'trolley', 'ride', 'seat', 'lie', 'wheel', 'tray', 'umbrella'];
    expect(Object.keys(GAIT_COMPAT).sort()).toEqual([...actions].sort());
  });

  it('57 Lane B: 牵手拖拽走同一个入口：按 delta 扫掠推进，相位按 WALK_PHASE_RATE、frameTravel 和 trace 是真的；撞到家具法线停住、记停点；不留路径', () => {
    const registry = registryWith();
    put(registry, 'table', BOX_DEF.defId, 400, 300, 80, 60);
    const ctx: MotionCollisionContext = { registry, mapId: MAP, footprint: HERO };
    const m = createActorMotion({ x: 100, y: 300 });
    m.path = [{ x: 900, y: 300 }];
    const res = stepDraggedMotion(m, { x: 40, y: 0 }, 500, { grid: lab(), collision: ctx });
    expect(res.moved).toBeCloseTo(40, 9);
    expect(m.x).toBeCloseTo(140, 9);
    expect(m.walkPhase).toBeCloseTo(500 * WALK_PHASE_RATE, 9);
    expect(m.frameTravel!.screen).toBeCloseTo(40, 9);
    expect(m.frameTravel!.moveTimeMs).toBeCloseTo(500, 9);
    expect(m.frameTravel!.blocked).toBe(false);
    expect(m.path, '拖拽不是寻路：走完不留新路径（原来有的照旧）').toEqual([{ x: 900, y: 300 }]);
    expect(m.traceInfo!.points).toEqual([]);
    // 一路拖到桌子跟前：停在桌子左沿外一个半径，剩下的位移没走出来，记停点
    let worst = 0;
    for (let i = 0; i < 40; i++) {
      stepDraggedMotion(m, { x: 20, y: 0 }, DT, { grid: lab(), collision: ctx });
      worst = Math.max(worst, penetration(m, HERO, registry.queryMapColliders(MAP)));
    }
    expect(m.x).toBeCloseTo(360 - HERO.radius - 0.01, 1);
    expect(worst).toBeLessThanOrEqual(0.1);
    const last = m.frameTravel!;
    expect(last.blocked).toBe(true);
    expect(last.moveTimeMs).toBeLessThan(DT);
    expect(m.traceInfo!.points.some((p) => p.kind === 'stop' && Math.abs(p.x - m.x) < 1e-9 && Math.abs(p.y - m.y) < 1e-9)).toBe(true);
    expect(m.traceInfo!.replanReason).toBe('entity');
    expect(m.traceInfo!.hitInstanceIds).toContain('table');
    // 斜着拖：擦着桌角滑开时记滑点，真实位移不穿桌子
    const diag = createActorMotion({ x: 340, y: 250 });
    let slides = 0;
    for (let i = 0; i < 30; i++) {
      stepDraggedMotion(diag, { x: 6, y: 5 }, DT, { grid: lab(), collision: ctx });
      slides += diag.traceInfo!.points.filter((p) => p.kind === 'slide').length;
      worst = Math.max(worst, penetration(diag, HERO, registry.queryMapColliders(MAP)));
    }
    expect(worst).toBeLessThanOrEqual(0.1);
    expect(slides).toBeGreaterThan(0);
    // 零位移：什么都不做
    const idle = createActorMotion({ x: 100, y: 100 });
    expect(stepDraggedMotion(idle, { x: 0, y: 0 }, 16)).toEqual({ moved: 0, arrived: false });
    expect(idle.walkPhase).toBe(0);
  });
});
