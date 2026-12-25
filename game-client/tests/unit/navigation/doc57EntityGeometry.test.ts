import { describe, expect, it } from 'vitest';
import {
  decodeFourWayRotation,
  decodeSceneRotation,
  facingOfRotation,
  resolveEntityGeometry,
  resolvePoseVariant,
  toLocalPoint,
  toWorldPoint,
  transformFacing,
  validateGeometryDef,
  type EntityTransform,
  type GeometryDef,
  type GeometryInstance,
} from '../../../src/core/scene/navigation/entityGeometry';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import {
  canOccupy,
  circleFootprint,
  COLLISION_EPS,
  createActorFootprint,
  resolveNavCellSize,
  resolvePenetration,
  shouldYieldInNarrowPassage,
  sweepMove,
} from '../../../src/core/scene/navigation/collision';
import { NPC_FOOTPRINT, PET_FOOTPRINT, PET_SPECIES_FOOTPRINTS, PLAYER_FOOTPRINT, actorFootprint } from '../../../src/core/scene/movement/actorFootprints';
import { DOUBLE_TAP_MS, GroundTapRecognizer, MoveSession } from '../../../src/core/scene/movement/movementIntent';
import { ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { PlayerWalker } from '../../../src/core/scene/movement/actorMovement';
import { build2DNavGrid, type Vec2 } from '../../../src/core/home/roomNav';
import { auditWorldEntityDefs, createBenchDef, createFixtureDef, spawnEntity, WORLD_ENTITY_DEFS } from '../../../src/core/scene/worldEntityDefs';

const CHAIR_DEF: GeometryDef = {
  defId: 'kitchen_chair',
  assetId: 'furn_kitchen_chair',
  origin: 'ground-anchor',
  colliders: [
    {
      id: 'legs',
      mode: 'solid',
      shape: { kind: 'rect', cx: 0, cy: -9, w: 32, h: 18 },
      group: 'furniture',
      blocks: ['player', 'npc', 'pet'],
    },
  ],
  placement: [{ kind: 'rect', cx: 0, cy: -9, w: 32, h: 18 }],
  anchors: [
    { id: 'seat', kind: 'seat', point: { x: 3, y: -6 }, facing: 'right' },
    { id: 'approach', kind: 'approach', point: { x: 0, y: 32 }, facing: 'up' },
  ],
  depthOffset: 0,
};

describe('Plan 57 M1/M2: EntityGeometry, Collision, Lifecycle & 56 Movement Fixes', () => {
  it('T01: resolves identical local chair def across maps with mirror, rotation, and scale including anchor.facing', () => {
    // 左侧椅（无镜像）
    const leftChair: GeometryInstance = {
      instanceId: 'home_chair_l',
      defId: 'kitchen_chair',
      mapId: 'home',
      transform: { x: 816, y: 280, rotation: 0, scaleX: 1, scaleY: 1 },
    };
    // 右侧椅（水平镜像 scaleX = -1）
    const rightChair: GeometryInstance = {
      instanceId: 'home_chair_r',
      defId: 'kitchen_chair',
      mapId: 'home',
      transform: { x: 942, y: 280, rotation: 0, scaleX: -1, scaleY: 1 },
    };
    // 跨地图旋转 90° + 缩放 1.5
    const bankChair: GeometryInstance = {
      instanceId: 'bank_chair_1',
      defId: 'kitchen_chair',
      mapId: 'bank',
      transform: { x: -100, y: 200, rotation: 90, scaleX: 1.5, scaleY: 1.5 },
    };

    const resL = resolveEntityGeometry(CHAIR_DEF, leftChair);
    const resR = resolveEntityGeometry(CHAIR_DEF, rightChair);
    const resB = resolveEntityGeometry(CHAIR_DEF, bankChair);

    expect(resL.anchors[0].facing).toBe('right');
    // 镜像后右椅朝向必须翻转为 left，避免坐右椅面朝墙
    expect(resR.anchors[0].facing).toBe('left');
    expect(resR.anchors[0].point.x).toBeCloseTo(942 - 3, 2);
    // 旋转 90° 后 right -> down, up -> right
    expect(resB.anchors[0].facing).toBe('down');
    expect(resB.anchors[1].facing).toBe('right');
    expect(transformFacing('left', 180, 1)).toBe('right');
    expect(transformFacing('up', 270, 1)).toBe('left');
  });

  it('T01 lifecycle: floor activates solid collider; hand/surface/storage have zero floor collision', () => {
    const reg = new EntityGeometryRegistry();
    reg.registerDefinition(CHAIR_DEF);

    const floorInst: GeometryInstance = {
      instanceId: 'item_1',
      defId: 'kitchen_chair',
      mapId: 'home',
      location: 'floor',
      transform: { x: 500, y: 280, rotation: 0, scaleX: 1, scaleY: 1 },
    };
    reg.registerInstance(floorInst);
    expect(reg.queryMapColliders('home').length).toBe(1);

    for (const loc of ['hand', 'surface', 'container', 'storage'] as const) {
      reg.updateInstance({ ...floorInst, location: loc });
      expect(reg.queryMapColliders('home').length).toBe(0);
    }
  });

  it('57 实体注册表: listInstances 列出一幕地图的实例（按最近一次登记的先后），更新 / 移除 / 整幕清空都跟着变', () => {
    const reg = new EntityGeometryRegistry();
    reg.registerDefinition(CHAIR_DEF);
    const at = (instanceId: string, mapId: string, x: number): GeometryInstance => ({
      instanceId,
      defId: 'kitchen_chair',
      mapId,
      transform: { x, y: 280, rotation: 0, scaleX: 1, scaleY: 1 },
    });
    expect(reg.listInstances('home')).toEqual([]);
    reg.registerInstance(at('home:a', 'home', 500));
    reg.registerInstance(at('bank:a', 'bank', 300));
    reg.registerInstance(at('home:b', 'home', 560));
    expect(reg.listInstances('home').map((i) => i.instanceId)).toEqual(['home:a', 'home:b']);
    expect(reg.listInstances('bank').map((i) => i.instanceId)).toEqual(['bank:a']);
    expect(reg.listInstances('nowhere')).toEqual([]);
    // 重新登记同一个实例（更新）只有一份，排到最后
    reg.updateInstance(at('home:a', 'home', 520));
    expect(reg.listInstances('home').map((i) => [i.instanceId, i.transform.x])).toEqual([
      ['home:b', 560],
      ['home:a', 520],
    ]);
    expect(reg.removeInstance('home:a')).toBe(true);
    expect(reg.listInstances('home').map((i) => i.instanceId)).toEqual(['home:b']);
    reg.clearMap('home');
    expect(reg.listInstances('home')).toEqual([]);
    expect(reg.listInstances('bank').map((i) => i.instanceId)).toEqual(['bank:a']);
  });

  it('T02: sweepMove blocks high-speed tunneling and slides tangentially along dining table legs', () => {
    const tableDef: GeometryDef = {
      defId: 'dining_table',
      assetId: 'furn_dining',
      origin: 'ground-anchor',
      colliders: [
        {
          id: 'table_legs',
          mode: 'solid',
          shape: { kind: 'rect', cx: 0, cy: -12, w: 72, h: 24 },
          group: 'furniture',
          blocks: ['player'],
        },
      ],
      placement: [{ kind: 'rect', cx: 0, cy: -12, w: 72, h: 24 }],
      anchors: [{ id: 'front', kind: 'approach', point: { x: 0, y: 34 }, facing: 'up' }],
      depthOffset: 0,
    };

    const table = resolveEntityGeometry(tableDef, {
      instanceId: 'home_dining',
      defId: 'dining_table',
      mapId: 'home',
      transform: { x: 880, y: 282, rotation: 0, scaleX: 1, scaleY: 1 },
    });

    const player = createActorFootprint(12, 8, 'player');
    // 高速斜向穿过餐桌中心：不能穿透，且沿边滑移后仍可合法站立
    const res = sweepMove({ x: 880, y: 330 }, { x: 40, y: -120 }, player, table.colliders);
    expect(res.blocked).toBe(true);
    expect(res.hitInstanceIds).toContain('home_dining');
    expect(canOccupy(res.pos, player, table.colliders)).toBe(true);
    expect(res.pos.y).toBeGreaterThanOrEqual(282 + player.radius - 0.2);

    // 初始重叠恢复到最近合法点
    const recovered = resolvePenetration({ x: 880, y: 270 }, player, table.colliders);
    expect(recovered).not.toBeNull();
    expect(canOccupy(recovered!, player, table.colliders)).toBe(true);
  });

  it('T02 supplements: nav cell size scales by domain & narrow passage soft avoidance prevents deadlock', () => {
    expect(resolveNavCellSize('indoor')).toBeLessThanOrEqual(20);
    expect(resolveNavCellSize('outdoor_large')).toBeGreaterThanOrEqual(40);

    const player = { id: 'p1', pos: { x: 100, y: 200 }, radius: 12, priority: 10, inNarrowPassage: true };
    const pet = { id: 'pet1', pos: { x: 112, y: 200 }, radius: 8, priority: 1, inNarrowPassage: true, blockedMs: 350 };
    expect(shouldYieldInNarrowPassage(pet, player)).toBe(true);
    expect(shouldYieldInNarrowPassage(player, pet)).toBe(false);
  });

  it('56 follow-up fixes: slightly faster walk speed and longer double-tap run window', () => {
    expect(ACTOR_WALK_SPEED).toBeGreaterThan(56);
    expect(DOUBLE_TAP_MS).toBeGreaterThanOrEqual(440);
    const rec = new GroundTapRecognizer();
    expect(rec.tap({ x: 100, y: 100, at: 1000, map: 'home', pointer: 'touch' })).toBe('single');
    expect(rec.tap({ x: 104, y: 102, at: 1420, map: 'home', pointer: 'touch' })).toBe('double');
  });

  it('T05 & T11: world entity defs audit is clean, cart no_skip preserves skip preference, and far object approach auto-jogs then walks', () => {
    const report = auditWorldEntityDefs();
    expect(report.totalDefs).toBe(WORLD_ENTITY_DEFS.length);
    expect(report.errors).toEqual([]);
    expect(report.duplicateDefIds).toEqual([]);

    const nav = build2DNavGrid({ originX: 0, originY: 0, cols: 40, rows: 15, cellSize: 20, defaultWalkable: true });
    let now = 1000;
    const session = new MoveSession(() => now);
    const walker = new PlayerWalker({ x: 40, y: 150 }, { grid: nav, session });

    // 远距离点击物品接近（>220u）：先自动跑，靠近后自动切走
    let arrived = false;
    const gaits: string[] = [];
    walker.walkToPoint({ x: 640, y: 150 }, 640, () => {
      arrived = true;
    });
    expect(walker.jogging).toBe(true);
    for (let i = 0; i < 80 && walker.walking; i++) {
      now += 50;
      walker.tick(50);
      gaits.push(walker.gait);
    }
    expect(arrived).toBe(true);
    expect(gaits[0]).toBe('run');
    // 末段（剩余 < 80u）切回步行
    expect(gaits[gaits.length - 1]).toBe('walk');
    const firstWalk = gaits.indexOf('walk');
    expect(firstWalk).toBeGreaterThan(0);

    // 57 用户反馈：室内点物品（160–220u 之间）也要自动跑近再走，而地面单击保持 49 号 220 契约
    const far = new PlayerWalker({ x: 40, y: 150 }, { grid: nav, session });
    far.walkToPoint({ x: 230, y: 150 }, 230, () => undefined);
    expect(far.jogging, 'object approach of 190u starts running').toBe(true);
    const ground = new PlayerWalker({ x: 40, y: 150 }, { grid: nav, session });
    ground.moveTo({ x: 230, y: 150 });
    expect(ground.jogging, 'ground tap of 190u keeps walking (doc49 220 contract)').toBe(false);

    // 推车/补货车禁 skip 并保留全局 skip 偏好，解除后恢复
    session.style = 'skip';
    walker.setGaitConstraint('no_skip');
    walker.moveTo({ x: 100, y: 150 });
    expect(walker.skipping).toBe(false);
    expect(session.style).toBe('skip');
    walker.setGaitConstraint('free');
    expect(walker.skipping).toBe(true);
  });
});

// ── 57 号 T01（Lane A 加强）：同一份定义、多张地图、负坐标、旋转 / 镜像 / 缩放 ──────────────────────

const at = (x: number, y: number, rotation = 0, scaleX = 1, scaleY = 1): EntityTransform => ({ x, y, rotation, scaleX, scaleY });
const inst = (instanceId: string, defId: string, mapId: string, t: EntityTransform, extra: Partial<GeometryInstance> = {}): GeometryInstance => ({
  instanceId,
  defId,
  mapId,
  transform: t,
  ...extra,
});
function expectAabb(actual: { minX: number; minY: number; maxX: number; maxY: number }, expected: { minX: number; minY: number; maxX: number; maxY: number }, tol = 0.1): void {
  expect(Math.abs(actual.minX - expected.minX), `minX ${actual.minX} vs ${expected.minX}`).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual.minY - expected.minY), `minY ${actual.minY} vs ${expected.minY}`).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual.maxX - expected.maxX), `maxX ${actual.maxX} vs ${expected.maxX}`).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual.maxY - expected.maxY), `maxY ${actual.maxY} vs ${expected.maxY}`).toBeLessThanOrEqual(tol);
}
function expectVec(actual: Vec2, expected: Vec2, tol = 0.1): void {
  expect(Math.abs(actual.x - expected.x), `x ${actual.x} vs ${expected.x}`).toBeLessThanOrEqual(tol);
  expect(Math.abs(actual.y - expected.y), `y ${actual.y} vs ${expected.y}`).toBeLessThanOrEqual(tol);
}
/** 最小的渲染端：艺术图按实例原点 translate，定义里的局部锚点乘 scale 落到世界；相机 / DPR 只在这之后把它投影到屏幕 */
const CAM_A = { x: 0, y: 0, zoom: 1, dpr: 1 };
const CAM_B = { x: -120.5, y: 330, zoom: 1.75, dpr: 2 };
const project = (p: Vec2, cam = CAM_B): Vec2 => ({ x: (p.x - cam.x) * cam.zoom * cam.dpr, y: (p.y - cam.y) * cam.zoom * cam.dpr });
const unproject = (s: Vec2, cam = CAM_B): Vec2 => ({ x: s.x / (cam.zoom * cam.dpr) + cam.x, y: s.y / (cam.zoom * cam.dpr) + cam.y });
/** 定义层面的 geometry hash：局部碰撞体 + 摆放 + 锚点（和实例、地图无关） */
const geometryHash = (def: GeometryDef): string => JSON.stringify([def.colliders, def.placement, def.anchors]);

const BENCH = createBenchDef({ defId: 't01_bench', length: 120, depth: 16, seats: 3 });
// 座面 x -60..60、y -16..0（front 原点）；三个座位 x = -40 / 0 / 40、y -8，坐着面向 down；接近点 (0, 32) 面向 up
const ROUND_TABLE: GeometryDef = {
  defId: 't01_round_table',
  assetId: 't01_round_art',
  origin: 'ground-anchor',
  colliders: [{ id: 'top', mode: 'solid', shape: { kind: 'circle', cx: 0, cy: 0, r: 30 }, group: 'furniture', blocks: ['player', 'npc', 'pet'] }],
  placement: [{ kind: 'circle', cx: 0, cy: 0, r: 34 }],
  anchors: [{ id: 'front', kind: 'approach', point: { x: 0, y: 40 }, facing: 'up' }],
  depthOffset: 0,
};

describe('57 号 T01（Lane A）：同一份定义摆在多张地图上', () => {
  it('同一张长椅定义摆在银行（负坐标）和小镇（转 90°）两张地图上：局部几何（geometry hash）不变，世界几何只随实例变换变', () => {
    const reg = new EntityGeometryRegistry();
    spawnEntity(reg, BENCH, { instanceId: 'bank_bench_1', mapId: 'bank', x: -300, y: -120 });
    spawnEntity(reg, BENCH, { instanceId: 'town_bench_1', mapId: 'town', x: 2400, y: 900, rotation: 90 });
    expect(geometryHash(reg.resolveDefinition('t01_bench')!)).toBe(geometryHash(BENCH));
    const bank = reg.getResolved('bank_bench_1')!;
    const town = reg.getResolved('town_bench_1')!;
    expect(bank.defId).toBe(town.defId);
    expect(bank.colliders[0].id).toBe('seat_body');
    // 负坐标平移：座面落在 x -360..-240、y -136..-120
    expectAabb(bank.colliders[0].aabb, { minX: -360, minY: -136, maxX: -240, maxY: -120 }, 1e-6);
    expectVec(bank.origin, { x: -300, y: -120 }, 1e-9);
    // 小镇那个转了 90°：座面竖过来，x 2400..2416、y 840..960
    expectAabb(town.colliders[0].aabb, { minX: 2400, minY: 840, maxX: 2416, maxY: 960 });
    expectVec(town.origin, { x: 2400, y: 900 }, 1e-9);
    // 两个实例的世界锚点各自逆变换回局部，都是定义里的同一组点
    const tBank = at(-300, -120);
    const tTown = at(2400, 900, 90);
    expect(bank.anchors.map((a) => a.id)).toEqual(['seat_1', 'seat_2', 'seat_3', 'approach']);
    for (let i = 0; i < BENCH.anchors.length; i++) {
      const local = BENCH.anchors[i].point;
      expectVec(toLocalPoint(bank.anchors[i].point, tBank), local, 1e-9);
      expectVec(toLocalPoint(town.anchors[i].point, tTown), local, 1e-9);
      expectVec(toWorldPoint(local, tBank), bank.anchors[i].point, 1e-9);
      expectVec(toWorldPoint(local, tTown), town.anchors[i].point, 1e-9);
    }
    // 渲染原点（SVG translate）就是实例原点；两边各自把局部锚点按自己的变换落到世界，和解析结果一致
    expectVec(bank.anchors[3].point, { x: -300, y: -120 + 32 });
    expectVec(town.anchors[3].point, { x: 2400 - 32, y: 900 });
    // 同一张注册表、不同地图：查询互不串
    expect(reg.queryMapColliders('bank').map((c) => c.instanceId)).toEqual(['bank_bench_1']);
    expect(reg.queryMapColliders('town').map((c) => c.instanceId)).toEqual(['town_bench_1']);
  });

  it('生产定义 dining_table 摆在小屋和超市两张真实地图上：桌腿的局部矩形一样，front 锚点的朝向随 180° 旋转变成 down', () => {
    const def = WORLD_ENTITY_DEFS.find((d) => d.defId === 'dining_table')!;
    const home = resolveEntityGeometry(def, inst('home_dining', def.defId, 'home', at(880, 282)));
    const market = resolveEntityGeometry(def, inst('market_dining', def.defId, 'supermarket', at(1200, 500, 180)));
    expectAabb(home.colliders[0].aabb, { minX: 844, minY: 258, maxX: 916, maxY: 282 }, 1e-6);
    expectAabb(market.colliders[0].aabb, { minX: 1164, minY: 500, maxX: 1236, maxY: 524 });
    expect(home.anchors[0].facing).toBe('up');
    expect(market.anchors[0].facing).toBe('down');
    expectVec(market.anchors[0].point, { x: 1200, y: 500 - 34 });
    for (const res of [home, market]) {
      for (let i = 0; i < def.anchors.length; i++) {
        expectVec(toLocalPoint(res.anchors[i].point, res.instanceId === 'home_dining' ? at(880, 282) : at(1200, 500, 180)), def.anchors[i].point, 1e-9);
      }
    }
  });
});

describe('57 号 T01（Lane A）：旋转 0 / 90 / 180 / 270、镜像、缩放 0.5 / 1 / 1.5 / 2 与非均匀', () => {
  it('旋转 0 / 90 / 180 / 270：碰撞体四角、AABB、锚点都绕实例原点转，anchor.facing 顺时针跟着转', () => {
    const seatFacing = { 0: 'down', 90: 'left', 180: 'up', 270: 'right' } as const;
    const approachFacing = { 0: 'up', 90: 'right', 180: 'down', 270: 'left' } as const;
    const corner = (x: number, y: number): Vec2 => ({ x: 500 + x, y: 400 + y });
    const expectedCorners = {
      0: [corner(-60, -16), corner(60, -16), corner(60, 0), corner(-60, 0)],
      90: [corner(16, -60), corner(16, 60), corner(0, 60), corner(0, -60)],
      180: [corner(60, 16), corner(-60, 16), corner(-60, 0), corner(60, 0)],
      270: [corner(-16, 60), corner(-16, -60), corner(0, -60), corner(0, 60)],
    };
    for (const rotation of [0, 90, 180, 270] as const) {
      const t = at(500, 400, rotation);
      const res = resolveEntityGeometry(BENCH, inst(`r${rotation}`, BENCH.defId, 'm', t));
      const shape = res.colliders[0].shape;
      expect(shape.kind).toBe('polygon');
      if (shape.kind !== 'polygon') throw new Error('unreachable');
      expect(shape.points).toHaveLength(4);
      for (const p of expectedCorners[rotation]) {
        expect(Math.min(...shape.points.map((q) => Math.hypot(q.x - p.x, q.y - p.y))), `rot ${rotation} 角 (${p.x}, ${p.y})`).toBeLessThanOrEqual(0.1);
      }
      // AABB = 四个角的外包；渲染原点就是实例原点
      const xs = expectedCorners[rotation].map((p) => p.x);
      const ys = expectedCorners[rotation].map((p) => p.y);
      expectAabb(res.colliders[0].aabb, { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) });
      expectVec(res.origin, { x: 500, y: 400 }, 1e-9);
      expect(res.facing).toBe(facingOfRotation(rotation));
      expect(res.anchors[0].facing).toBe(seatFacing[rotation]);
      expect(res.anchors[3].facing).toBe(approachFacing[rotation]);
      for (let i = 0; i < BENCH.anchors.length; i++) expectVec(res.anchors[i].point, toWorldPoint(BENCH.anchors[i].point, t), 1e-9);
    }
  });

  it('镜像（scaleX = -1）：座面对称所以 AABB 不变，座位锚点 x 取反、接近点 x 取反，anchor.facing 左右互换', () => {
    const plain = resolveEntityGeometry(BENCH, inst('b0', BENCH.defId, 'm', at(500, 400)));
    const mirrored = resolveEntityGeometry(BENCH, inst('b1', BENCH.defId, 'm', at(500, 400, 0, -1, 1)));
    expectAabb(mirrored.colliders[0].aabb, plain.colliders[0].aabb, 1e-9);
    expectVec(mirrored.anchors[0].point, { x: 500 + 40, y: 400 - 8 });
    expectVec(mirrored.anchors[2].point, { x: 500 - 40, y: 400 - 8 });
    // 面向 down / up 的锚点镜像后方向不变；侧面站位的朝向才会左右互换（dining_table.left 原本面向 right）
    expect(mirrored.anchors[0].facing).toBe('down');
    const table = WORLD_ENTITY_DEFS.find((d) => d.defId === 'dining_table')!;
    const tableMirror = resolveEntityGeometry(table, inst('t1', table.defId, 'home', at(880, 282, 0, -1, 1)));
    expect(table.anchors[1].facing).toBe('right');
    expect(tableMirror.anchors[1].facing, 'left 站位（面向 right）镜像后到右边、面向 left').toBe('left');
    expect(tableMirror.anchors[2].facing).toBe('right');
    expectVec(tableMirror.anchors[1].point, { x: 880 + 56, y: 282 });
    expectVec(tableMirror.anchors[2].point, { x: 880 - 56, y: 282 });
  });

  it('anchor.facing 随镜像 + 旋转一起变：先镜像（左右互换）再顺时针转', () => {
    const chair = WORLD_ENTITY_DEFS.find((d) => d.defId === 'kitchen_chair')!;
    const seat = chair.anchors[0];
    // 座位面向 right；镜像后 left；再顺时针转 90 → up、180 → right、270 → down（先左右互换，再加 90 的整数倍）
    const expected = { 90: 'up', 180: 'right', 270: 'down' } as const;
    for (const rotation of [90, 180, 270] as const) {
      const res = resolveEntityGeometry(chair, inst(`c${rotation}`, chair.defId, 'home', at(942, 280, rotation, -1, 1)));
      expect(res.anchors[0].facing, `镜像 + ${rotation}°`).toBe(expected[rotation]);
      expect(res.anchors[0].facing).toBe(transformFacing(seat.facing, rotation, -1, 1));
      // 座位点：局部 (3, -6) → 镜像 (-3, -6) → 转 rotation
      expectVec(res.anchors[0].point, toWorldPoint(seat.point, at(942, 280, rotation, -1, 1)), 1e-9);
    }
    expect(facingOfRotation(0)).toBe('up');
    expect(facingOfRotation(90)).toBe('right');
    expect(facingOfRotation(180)).toBe('down');
    expect(facingOfRotation(270)).toBe('left');
    expect(facingOfRotation(-90)).toBe('left');
    expect(facingOfRotation(45)).toBe('right');
  });

  it('缩放 0.5 / 1 / 1.5 / 2：圆桌半径、AABB、front 锚点、摆放都按同一个比例；渲染原点 / 碰撞体 / 锚点一致（≤ 0.1）', () => {
    for (const s of [0.5, 1, 1.5, 2]) {
      const t = at(100, 100, 0, s, s);
      const res = resolveEntityGeometry(ROUND_TABLE, inst(`s${s}`, ROUND_TABLE.defId, 'm', t));
      expect(res.colliders[0].shape.kind).toBe('circle');
      const shape = res.colliders[0].shape as { kind: 'circle'; cx: number; cy: number; r: number };
      expect(shape.r).toBeCloseTo(30 * s, 9);
      expectVec({ x: shape.cx, y: shape.cy }, { x: 100, y: 100 }, 1e-9);
      expectAabb(res.colliders[0].aabb, { minX: 100 - 30 * s, minY: 100 - 30 * s, maxX: 100 + 30 * s, maxY: 100 + 30 * s }, 1e-6);
      expectVec(res.anchors[0].point, { x: 100, y: 100 + 40 * s });
      expectVec(toWorldPoint(ROUND_TABLE.anchors[0].point, t), res.anchors[0].point, 1e-9);
      expect(res.anchors[0].facing).toBe('up');
      expectVec(res.origin, { x: 100, y: 100 }, 1e-9);
      expect(res.depthY).toBeCloseTo(100, 9);
      expectVec(res.bounds.minX === res.bounds.maxX ? res.origin : { x: (res.bounds.minX + res.bounds.maxX) / 2, y: (res.bounds.minY + res.bounds.maxY) / 2 }, { x: 100, y: 100 });
      // 摆放占地比桌面大 4 个局部单位
      const placement = res.placement[0] as { kind: 'circle'; r: number };
      expect(placement.r).toBeCloseTo(34 * s, 9);
      // 最小渲染端：艺术图按 res.origin 摆，front 锚点在艺术图里离原点 40·s——和解析出的世界锚点是同一个点
      expectVec({ x: res.origin.x, y: res.origin.y + 40 * s }, res.anchors[0].point, 0.1);
      expectVec({ x: res.origin.x - 30 * s, y: res.origin.y }, { x: res.colliders[0].aabb.minX, y: shape.cy }, 0.1);
    }
  });

  it('非均匀缩放（2, 0.5）：圆变椭圆（20 边形），AABB 是 60 × 15，锚点各轴按各自比例；再转 90° 椭圆横过来', () => {
    const t = at(100, 100, 0, 2, 0.5);
    const res = resolveEntityGeometry(ROUND_TABLE, inst('nu', ROUND_TABLE.defId, 'm', t));
    const shape = res.colliders[0].shape;
    expect(shape.kind, '非均匀缩放下圆不再精确是圆').toBe('polygon');
    if (shape.kind !== 'polygon') throw new Error('unreachable');
    expect(shape.points).toHaveLength(20);
    // 20 边形的顶点都在椭圆 (x/60)² + (y/15)² = 1 上，误差 ≤ 1e-9
    for (const p of shape.points) {
      expect(((p.x - 100) / 60) ** 2 + ((p.y - 100) / 15) ** 2).toBeCloseTo(1, 9);
    }
    expectAabb(res.colliders[0].aabb, { minX: 40, minY: 85, maxX: 160, maxY: 115 }, 1e-6);
    expectVec(res.anchors[0].point, { x: 100, y: 100 + 40 * 0.5 });
    expectVec(toWorldPoint(ROUND_TABLE.anchors[0].point, t), res.anchors[0].point, 1e-9);
    const turned = resolveEntityGeometry(ROUND_TABLE, inst('nu90', ROUND_TABLE.defId, 'm', at(100, 100, 90, 2, 0.5)));
    expectAabb(turned.colliders[0].aabb, { minX: 85, minY: 40, maxX: 115, maxY: 160 });
    expectVec(turned.anchors[0].point, { x: 100 - 20, y: 100 });
    expectVec(turned.anchors[0].point, toWorldPoint(ROUND_TABLE.anchors[0].point, at(100, 100, 90, 2, 0.5)), 1e-9);
  });

  it('相机 / DPR 变了物理不变：换两套相机投影再投回来，原点 / 碰撞体 / 锚点还是同一组世界坐标（≤ 0.1），解析结果逐位相同', () => {
    const t = at(-300.25, 640.5, 270, 1.5, 1.5);
    const instance = inst('cam', BENCH.defId, 'm', t);
    const before = resolveEntityGeometry(BENCH, instance);
    // 相机 A 和相机 B 把同一个点投到不同的屏幕位置……
    expect(project(before.origin, CAM_A)).not.toEqual(project(before.origin, CAM_B));
    expect(project(before.origin, CAM_B)).toEqual({ x: (-300.25 + 120.5) * 3.5, y: (640.5 - 330) * 3.5 });
    // ……但解析（物理）只到世界平面：同样的实例再解析一次逐位相同，投影再投回去误差 ≤ 1e-9（远小于 0.1）
    expect(resolveEntityGeometry(BENCH, instance)).toEqual(before);
    for (const cam of [CAM_A, CAM_B]) {
      expectVec(unproject(project(before.origin, cam), cam), before.origin, 1e-9);
      for (const a of before.anchors) expectVec(unproject(project(a.point, cam), cam), a.point, 1e-9);
      const corners = (before.colliders[0].shape as { points: readonly Vec2[] }).points;
      for (const p of corners) expectVec(unproject(project(p, cam), cam), p, 1e-9);
    }
    // 物理结果不随相机走：桌前的主角用任何相机都停在桌腿外同一个位置——就算有人非要在屏幕空间里算，
    // 把障碍和身位一起按相机比例放大再算，投回来还是同一个点（≤ 0.1；差的只是扫掠那 0.01 的绝对安全余量）
    const table = WORLD_ENTITY_DEFS.find((d) => d.defId === 'dining_table')!;
    const tableRes = resolveEntityGeometry(table, inst('home_dining', table.defId, 'home', at(880, 282)));
    const a = sweepMove({ x: 852, y: 316 }, { x: 0, y: -80 }, PLAYER_FOOTPRINT, tableRes.colliders);
    const scale = CAM_B.zoom * CAM_B.dpr;
    const projected = tableRes.colliders.map((c) => ({
      ...c,
      shape: c.shape.kind === 'circle' ? c.shape : { kind: 'polygon' as const, points: c.shape.points.map((p) => project(p)) },
      aabb: { minX: project({ x: c.aabb.minX, y: 0 }).x, minY: project({ x: 0, y: c.aabb.minY }).y, maxX: project({ x: c.aabb.maxX, y: 0 }).x, maxY: project({ x: 0, y: c.aabb.maxY }).y },
    }));
    const b = sweepMove(project({ x: 852, y: 316 }), { x: 0, y: project({ x: 852, y: 316 - 80 }).y - project({ x: 852, y: 316 }).y }, circleFootprint(PLAYER_FOOTPRINT.radius * scale, 'player'), projected);
    expectVec(unproject(b.pos, CAM_B), a.pos, 0.1);
    expect(b.blocked).toBe(a.blocked);
  });
});

describe('57 号 M1（Lane A）：共用身位、姿态 / 状态变体、四向 rotation 解码、凹形 / 退化 / 重复 id 的拒绝', () => {
  it('共用身位模块：人形 11、小伙伴 8（和小屋现在用的 createActorFootprint 一样，碰撞距离不变）；体型是圆，rx = ry = radius', () => {
    const homePlayer = createActorFootprint(11, 7, 'player');
    const homePet = createActorFootprint(8, 5, 'pet');
    expect(PLAYER_FOOTPRINT.radius).toBe(homePlayer.radius);
    expect(PET_FOOTPRINT.radius).toBe(homePet.radius);
    expect(PLAYER_FOOTPRINT.layer).toBe('player');
    expect(NPC_FOOTPRINT.layer).toBe('npc');
    expect(NPC_FOOTPRINT.radius).toBe(PLAYER_FOOTPRINT.radius);
    for (const species of ['cat', 'dog', 'duck', 'rabbit'] as const) {
      expect(PET_SPECIES_FOOTPRINTS[species].radius).toBe(homePet.radius);
      expect(PET_SPECIES_FOOTPRINTS[species].layer).toBe('pet');
      expect(actorFootprint('pet', species)).toBe(PET_SPECIES_FOOTPRINTS[species]);
    }
    expect(actorFootprint('pet')).toBe(PET_FOOTPRINT);
    expect(actorFootprint('player')).toBe(PLAYER_FOOTPRINT);
    expect(actorFootprint('npc')).toBe(NPC_FOOTPRINT);
    expect(() => actorFootprint('pet', 'parrot' as never)).toThrow(/unknown pet species/);
    for (const fp of [PLAYER_FOOTPRINT, NPC_FOOTPRINT, PET_FOOTPRINT, homePlayer, homePet]) {
      expect(fp.rx).toBe(fp.radius);
      expect(fp.ry).toBe(fp.radius);
    }
    expect(() => createActorFootprint(-1, 3)).toThrow();
    expect(() => createActorFootprint(Number.NaN, 3)).toThrow();
    expect(Object.isFrozen(PLAYER_FOOTPRINT)).toBe(true);
    // 小屋的碰撞距离不变：主角从餐桌下方往上顶，共用身位和小屋现在的字面量停在同一个点
    const table = WORLD_ENTITY_DEFS.find((d) => d.defId === 'dining_table')!;
    const tableRes = resolveEntityGeometry(table, inst('home_dining', table.defId, 'home', at(880, 282)));
    const withModule = sweepMove({ x: 852, y: 316 }, { x: 0, y: -80 }, PLAYER_FOOTPRINT, tableRes.colliders);
    const withLiteral = sweepMove({ x: 852, y: 316 }, { x: 0, y: -80 }, homePlayer, tableRes.colliders);
    expectVec(withModule.pos, withLiteral.pos, 1e-9);
    expect(withModule.blocked).toBe(true);
    expect(withModule.pos.y).toBeGreaterThanOrEqual(282 + 11 - COLLISION_EPS);
  });

  it('四向 rotation 索引解码：0..3 → 0 / 90 / 180 / 270，别的值报错；旧场景变换按索引或角度或 facing 解', () => {
    expect([0, 1, 2, 3].map((i) => decodeFourWayRotation(i))).toEqual([0, 90, 180, 270]);
    for (const bad of [4, -1, 1.5, Number.NaN]) expect(() => decodeFourWayRotation(bad)).toThrow(/0\.\.3/);
    expect(decodeSceneRotation(2)).toBe(180);
    expect(decodeSceneRotation(90)).toBe(90);
    expect(decodeSceneRotation(0)).toBe(0);
    expect(decodeSceneRotation(undefined, 'left')).toBe(270);
    expect(decodeSceneRotation(undefined)).toBe(0);
    expect(() => decodeSceneRotation(Number.POSITIVE_INFINITY)).toThrow();
  });

  it('姿态变体：四向沙发按 rotation 选对应的画法，选中的朝向变体不再转一次；镜像照常翻；状态变体替换整套碰撞体且不消耗 rotation', () => {
    const blockers = ['player', 'npc', 'pet'];
    const seat = { id: 'seat', mode: 'solid' as const, shape: { kind: 'rect' as const, cx: 0, cy: 0, w: 80, h: 20 }, group: 'furniture', blocks: blockers };
    const sofa: GeometryDef = {
      defId: 't01_sofa',
      assetId: 'sofa',
      origin: 'ground-anchor',
      // 本体是「朝上 up」的画法（rotation 0 = facing up）：座面 + 下方靠背
      colliders: [seat, { id: 'back', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 16, w: 80, h: 12 }, group: 'furniture', blocks: blockers }],
      placement: [{ kind: 'rect', cx: 0, cy: 8, w: 80, h: 32 }],
      anchors: [{ id: 'sit', kind: 'seat', point: { x: 0, y: -2 }, facing: 'up' }],
      depthOffset: 0,
      variants: [
        {
          id: 'facing_down',
          facing: 'down',
          colliders: [seat, { id: 'back', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: -16, w: 80, h: 12 }, group: 'furniture', blocks: blockers }],
          placement: [{ kind: 'rect', cx: 0, cy: -8, w: 80, h: 32 }],
          anchors: [{ id: 'sit', kind: 'seat', point: { x: 0, y: 2 }, facing: 'down' }],
        },
        {
          id: 'facing_right',
          facing: 'right',
          colliders: [{ ...seat, shape: { kind: 'rect', cx: 0, cy: 0, w: 20, h: 80 } }, { id: 'back', mode: 'solid', shape: { kind: 'rect', cx: -16, cy: 0, w: 12, h: 80 }, group: 'furniture', blocks: blockers }],
          placement: [{ kind: 'rect', cx: -8, cy: 0, w: 32, h: 80 }],
          anchors: [{ id: 'sit', kind: 'seat', point: { x: 2, y: 0 }, facing: 'right' }],
        },
      ],
    };
    expect(validateGeometryDef(sofa)).toEqual([]);
    // rotation 0：本体，朝 up，不消耗 rotation（本来就是 0）；靠背在座面下方
    const up = resolveEntityGeometry(sofa, inst('s0', sofa.defId, 'm', at(300, 300, 0)));
    expect(up.variantId).toBe('base');
    expect(up.facing).toBe('up');
    expect(resolvePoseVariant(sofa, inst('s0', sofa.defId, 'm', at(300, 300, 0))).consumesRotation).toBe(false);
    expectAabb(up.colliders[1].aabb, { minX: 260, minY: 310, maxX: 340, maxY: 322 }, 1e-6);
    // rotation 180 → facing_down 变体：靠背在座面上方（局部 -16），实例的 180° 不再转一次——没有「转两次」
    const down = resolveEntityGeometry(sofa, inst('s180', sofa.defId, 'm', at(300, 300, 180)));
    expect(down.variantId).toBe('facing_down');
    expect(down.facing).toBe('down');
    expectAabb(down.colliders[1].aabb, { minX: 260, minY: 278, maxX: 340, maxY: 290 }, 1e-6);
    expectVec(down.anchors[0].point, { x: 300, y: 302 });
    expect(down.anchors[0].facing).toBe('down');
    // 和「同一份局部几何、rotation 0」解析出来的完全一样 = 旋转被变体消耗掉了
    const downShapes: GeometryDef = { ...sofa, colliders: sofa.variants![0].colliders!, placement: sofa.variants![0].placement!, anchors: sofa.variants![0].anchors!, variants: [] };
    expect(down.colliders.map((c) => [c.id, c.shape, c.aabb])).toEqual(
      resolveEntityGeometry(downShapes, inst('s0b', sofa.defId, 'm', at(300, 300, 0))).colliders.map((c) => [c.id, c.shape, c.aabb]),
    );
    // rotation 90 → facing_right 变体
    const right = resolveEntityGeometry(sofa, inst('s90', sofa.defId, 'm', at(300, 300, 90)));
    expect(right.variantId).toBe('facing_right');
    expectAabb(right.colliders[1].aabb, { minX: 278, minY: 260, maxX: 290, maxY: 340 }, 1e-6);
    expect(right.anchors[0].facing).toBe('right');
    // 没有声明 left 变体：270° 退回本体，rotation 照常作用（盲转总比没有好，审计会看到 variantId 是 base）
    const left = resolveEntityGeometry(sofa, inst('s270', sofa.defId, 'm', at(300, 300, 270)));
    expect(left.variantId).toBe('base');
    expectAabb(left.colliders[1].aabb, { minX: 310, minY: 260, maxX: 322, maxY: 340 });
    // 镜像一个朝向变体：几何照常左右翻，锚点朝向 right → left
    const mirrored = resolveEntityGeometry(sofa, inst('s90m', sofa.defId, 'm', at(300, 300, 90, -1, 1)));
    expect(mirrored.variantId).toBe('facing_right');
    expectAabb(mirrored.colliders[1].aabb, { minX: 310, minY: 260, maxX: 322, maxY: 340 });
    expect(mirrored.anchors[0].facing).toBe('left');
    // 状态变体（when）：开门后门叶不再挡——只换碰撞体，rotation 不被消耗
    const door: GeometryDef = {
      defId: 't01_door',
      assetId: 'door',
      origin: 'ground-anchor',
      colliders: [{ id: 'leaf', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: -4, w: 40, h: 8 }, group: 'door', blocks: blockers }],
      placement: [],
      anchors: [{ id: 'through', kind: 'portal', point: { x: 0, y: 0 }, facing: 'down' }],
      depthOffset: 0,
      variants: [{ id: 'open', when: { open: true }, colliders: [{ id: 'leaf', mode: 'trigger', shape: { kind: 'rect', cx: 0, cy: -4, w: 40, h: 8 }, group: 'door', blocks: [] }] }],
    };
    const closed = resolveEntityGeometry(door, inst('d1', door.defId, 'home', at(600, 200, 90)));
    expect(closed.variantId).toBe('base');
    expect(closed.colliders[0].mode).toBe('solid');
    const opened = resolveEntityGeometry(door, inst('d2', door.defId, 'home', at(600, 200, 90), { state: { open: true } }));
    expect(opened.variantId).toBe('open');
    expect(opened.colliders[0].mode).toBe('trigger');
    // rotation 90 对状态变体照常生效：门叶（局部 x -20..20、y -8..0）转到原点右侧，x 600..608、y 180..220
    expectAabb(opened.colliders[0].aabb, { minX: 600, minY: 180, maxX: 608, maxY: 220 }, 1e-6);
    expect(resolvePoseVariant(door, inst('d3', door.defId, 'home', at(0, 0, 90), { state: { open: true } })).consumesRotation).toBe(false);
    expect(resolveEntityGeometry(door, inst('d4', door.defId, 'home', at(0, 0, 90), { state: { open: false } })).variantId).toBe('base');
  });

  it('凹形 / 退化 / 非正尺寸 / 重复部件 id 在定义处报错并指名部件；registerDefinition 抛错，直接解析也抛错', () => {
    const withShape = (shape: GeometryDef['colliders'][number]['shape']): GeometryDef => ({
      defId: 't01_bad',
      assetId: 'bad',
      origin: 'ground-anchor',
      colliders: [{ id: 'body', mode: 'solid', shape, group: 'g', blocks: ['player'] }],
      placement: [],
      anchors: [],
      depthOffset: 0,
    });
    // L 形（凹）：第 3 个顶点拐了另一边
    const concave = withShape({ kind: 'polygon', points: [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 40 }, { x: 20, y: 40 }, { x: 20, y: 20 }, { x: 0, y: 20 }] });
    const concaveErrors = validateGeometryDef(concave);
    expect(concaveErrors).toHaveLength(1);
    expect(concaveErrors[0]).toMatch(/t01_bad\/body/);
    expect(concaveErrors[0]).toMatch(/concave polygon/);
    expect(() => new EntityGeometryRegistry().registerDefinition(concave)).toThrow(/concave polygon.*t01_bad\/body|t01_bad\/body.*concave polygon/s);
    expect(() => resolveEntityGeometry(concave, inst('x', concave.defId, 'm', at(0, 0)))).toThrow(/Invalid geometry shape: .*concave polygon/);
    // 蝴蝶结（自交）的有向面积是 0：先被退化检查拦下（同样是拒绝，不会进碰撞）
    const bowTie = withShape({ kind: 'polygon', points: [{ x: 0, y: 0 }, { x: 40, y: 40 }, { x: 40, y: 0 }, { x: 0, y: 40 }] });
    expect(validateGeometryDef(bowTie).join()).toMatch(/degenerate polygon/);
    expect(() => resolveEntityGeometry(bowTie, inst('x', bowTie.defId, 'm', at(0, 0)))).toThrow(/Invalid geometry shape/);
    // 退化：共线
    const collinear = withShape({ kind: 'polygon', points: [{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 20 }] });
    expect(validateGeometryDef(collinear).join()).toMatch(/degenerate polygon/);
    expect(validateGeometryDef(withShape({ kind: 'polygon', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] })).join()).toMatch(/at least 3 points/);
    expect(validateGeometryDef(withShape({ kind: 'polygon', points: [{ x: 0, y: 0 }, { x: Number.NaN, y: 1 }, { x: 1, y: 1 }] })).join()).toMatch(/not finite/);
    // 非正尺寸
    expect(validateGeometryDef(withShape({ kind: 'rect', cx: 0, cy: 0, w: 0, h: 10 })).join()).toMatch(/rect width/);
    expect(validateGeometryDef(withShape({ kind: 'rect', cx: 0, cy: 0, w: 10, h: -1 })).join()).toMatch(/rect height/);
    expect(validateGeometryDef(withShape({ kind: 'circle', cx: 0, cy: 0, r: 0 })).join()).toMatch(/circle radius/);
    expect(validateGeometryDef(withShape({ kind: 'ellipse', cx: 0, cy: 0, rx: 5, ry: -2 })).join()).toMatch(/ellipse ry/);
    // 重复部件 / 锚点 / 变体 id
    const dupParts: GeometryDef = { ...withShape({ kind: 'rect', cx: 0, cy: 0, w: 10, h: 10 }), colliders: [
      { id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: 10, h: 10 }, group: 'g', blocks: ['player'] },
      { id: 'body', mode: 'trigger', shape: { kind: 'rect', cx: 0, cy: 0, w: 12, h: 12 }, group: 'g', blocks: [] },
    ] };
    expect(validateGeometryDef(dupParts).join()).toMatch(/duplicate collider id "body"/);
    const dupAnchors: GeometryDef = { ...withShape({ kind: 'rect', cx: 0, cy: 0, w: 10, h: 10 }), anchors: [
      { id: 'a', kind: 'approach', point: { x: 0, y: 20 } },
      { id: 'a', kind: 'seat', point: { x: 0, y: 0 } },
    ] };
    expect(validateGeometryDef(dupAnchors).join()).toMatch(/duplicate anchor id "a"/);
    const dupVariants: GeometryDef = { ...withShape({ kind: 'rect', cx: 0, cy: 0, w: 10, h: 10 }), variants: [
      { id: 'v', facing: 'left' },
      { id: 'v', facing: 'right' },
      { id: 'base' },
    ] };
    expect(validateGeometryDef(dupVariants).join()).toMatch(/duplicate variant id "v"/);
    expect(validateGeometryDef(dupVariants).join()).toMatch(/reserved/);
    // 合法的凸多边形（顺时针给也行）通过
    expect(validateGeometryDef(withShape({ kind: 'polygon', points: [{ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 0 }] }))).toEqual([]);
    expect(auditWorldEntityDefs().errors).toEqual([]);
  });

  it('registerInstance 遇到重复 id 直接报错并指名 id；updateInstance 是显式替换；替换后索引里只有一份', () => {
    const reg = new EntityGeometryRegistry();
    spawnEntity(reg, BENCH, { instanceId: 'bank_bench_1', mapId: 'bank', x: 100, y: 100 });
    expect(() => reg.registerInstance(inst('bank_bench_1', BENCH.defId, 'bank', at(140, 100)))).toThrow(/Duplicate instance id "bank_bench_1"/);
    expect(() => spawnEntity(reg, BENCH, { instanceId: 'bank_bench_1', mapId: 'bank', x: 140, y: 100 })).toThrow(/updateInstance/);
    expect(reg.listInstances('bank').map((i) => i.transform.x)).toEqual([100]);
    expectAabb(reg.getResolved('bank_bench_1')!.colliders[0].aabb, { minX: 40, minY: 84, maxX: 160, maxY: 100 }, 1e-6);
    reg.updateInstance(inst('bank_bench_1', BENCH.defId, 'bank', at(140, 100)));
    expect(reg.listInstances('bank')).toHaveLength(1);
    expectAabb(reg.getResolved('bank_bench_1')!.colliders[0].aabb, { minX: 80, minY: 84, maxX: 200, maxY: 100 }, 1e-6);
    // 旧位置的碰撞体从索引里摘掉了：附近查询只在新位置找到它
    expect(reg.queryMapColliders('bank', { minX: 30, minY: 70, maxX: 70, maxY: 120 })).toHaveLength(0);
    expect(reg.queryMapColliders('bank', { minX: 70, minY: 70, maxX: 210, maxY: 120 }).map((c) => c.instanceId)).toEqual(['bank_bench_1']);
    expect(() => reg.registerInstance({ ...inst('bad', BENCH.defId, 'bank', at(0, 0)), location: 'pocket' as never })).toThrow(/unknown physical location/);
    expect(() => reg.registerInstance(inst('scale0', BENCH.defId, 'bank', at(0, 0, 0, 0, 1)))).toThrow(/invalid scaleX/);
  });

  it('设施模板 createFixtureDef：矩形占地 + 调用方锚点 + 复合部件（台面小件 trigger）+ 非阻挡理由；同一张定义摆在两张地图上', () => {
    const counter = createFixtureDef({
      defId: 't01_counter',
      assetId: 'bank_counter',
      width: 120,
      depth: 24,
      origin: 'back',
      anchors: [
        { id: 'customer', kind: 'approach', point: { x: 0, y: 36 }, facing: 'up' },
        { id: 'staff', kind: 'approach', point: { x: 0, y: -20 }, facing: 'down' },
      ],
      extraParts: [{ id: 'tray', mode: 'trigger', shape: { kind: 'rect', cx: 30, cy: 12, w: 20, h: 10 }, group: 'prop', blocks: [] }],
    });
    expect(validateGeometryDef(counter)).toEqual([]);
    expect(counter.colliders.map((c) => c.id)).toEqual(['body', 'tray']);
    const reg = new EntityGeometryRegistry();
    spawnEntity(reg, counter, { instanceId: 'bank_counter_1', mapId: 'bank', x: 600, y: 236 });
    spawnEntity(reg, counter, { instanceId: 'bus_counter_1', mapId: 'bus_company', x: 1500, y: 236, rotation: 180 });
    const bank = reg.getResolved('bank_counter_1')!;
    const bus = reg.getResolved('bus_counter_1')!;
    // back 原点：占地从原点往下 24
    expectAabb(bank.colliders[0].aabb, { minX: 540, minY: 236, maxX: 660, maxY: 260 }, 1e-6);
    expectVec(bank.anchors[0].point, { x: 600, y: 272 });
    // 同一定义在公交公司转了 180°：占地在原点上方，客户站位朝下
    expectAabb(bus.colliders[0].aabb, { minX: 1440, minY: 212, maxX: 1560, maxY: 236 }, 1e-6);
    expect(bus.anchors[0].facing).toBe('down');
    expect(bus.anchors[1].facing).toBe('up');
    expectVec(bus.anchors[0].point, { x: 1500, y: 200 });
    expect(geometryHash(reg.resolveDefinition('t01_counter')!)).toBe(geometryHash(counter));
    // 非阻挡设施必须给理由
    const shelfGoods = createFixtureDef({ defId: 't01_goods', width: 10, depth: 10, mode: 'none', nonSolidReason: '货架上的商品不独立占地' });
    expect(shelfGoods.colliders[0].mode).toBe('none');
    expect(shelfGoods.placement).toEqual([]);
    expect(shelfGoods.nonSolidReason).toBe('货架上的商品不独立占地');
    const res = spawnEntity(new EntityGeometryRegistry(), shelfGoods, { instanceId: 'sku_1', mapId: 'supermarket', x: 10, y: 10 });
    expect(res.colliders).toHaveLength(0);
  });
});
