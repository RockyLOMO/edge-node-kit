/**
 * 57 号 M2 / M3（home+garden）：实体注册表、实体导航细格、精确目标合法化。
 *
 * - 小屋里所有阻挡行走的实体都在一张注册表里（内置设施与家具按落地轮廓碰撞，摆放保留布局格），
 *   墙面家具、地毯、门槛登记成 none（没有碰撞体，57 号 Lane C）；
 * - 导航细格由注册表栅格化而来，地板范围和 40 单位布局格完全一致；一级按 footprint 膨胀，起点 / 终点落进安全边距或
 *   一级寻不到路时退到二级（不膨胀），精确扫掠保证不穿透；
 * - 点在实体里的目标改成玩家这一侧最近的合法脚点；餐桌左半侧进不去。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FurnitureDef, PlacedFurniture } from '../../../src/core/types';
import { BUILT_IN_HOME_FOOTPRINTS, CELL, GARDEN, HOME_MIN_COL, HOME_TOTAL_COLS, WALL_ROWS, type BuiltInFootprint } from '../../../src/core/home/room';
import { build2DNavGrid, buildNavGrid, cellToPixel, clampFloorPoint, findPathDetailed, isPixelWalkable, type NavGrid, type Vec2 } from '../../../src/core/home/roomNav';
import { canOccupy, circleFootprint, collisionCounters, createActorFootprint, resetCollisionCounters, resolveNavCellSize, resolvePenetration, sweepMove, type ActorFootprint } from '../../../src/core/scene/navigation/collision';
import { buildHomeNavGrid } from '../../../src/core/home/homeStarterLayout';
import { computeWorldShapeAabb, type ResolvedCollider } from '../../../src/core/scene/navigation/entityGeometry';
import { PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import {
  buildEntityNavGrid,
  clearEntityNavCache,
  ENTITY_NAV_CELL_SIZE,
  latticeShift,
  nearestStandablePoint,
  rasterizeEntityColliders,
} from '../../../src/core/scene/navigation/entityNav';
import { HOME_CALIBRATED_INSTANCES, HOME_DOOR_BACK_WALL_ID, HOME_MAP_ID, HOME_SHAPED_BUILT_IN_IDS, buildHomeEntityRegistry, homeBlockingBuiltInRects, homeFurnitureDefId, homeOwnerInstanceIds } from '../../../src/core/scene/home/homeEntities';
import { registerWorldRectEntities } from '../../../src/core/scene/worldEntityDefs';
import { buildCollisionDebugSvgMarkup, buildTestEntityMarkup, createCollisionDebugLayer, deepestContact, isCollisionDebugEnabled, testEntityOverlapCount, testEntityShape } from '../../../src/ui/scene/navigation/collisionDebug';
import { RoomSimulation } from '../../../src/activities/home/roomSimulation';
import { SceneScope } from '../../../src/ui/scope';
import { loadContent } from '../../helpers';

function makeDef(partial: Partial<FurnitureDef> & Pick<FurnitureDef, 'id' | 'w' | 'h'>): FurnitureDef {
  return {
    name: partial.id,
    en: partial.id,
    zh: partial.id,
    words: [],
    price: 0,
    assetId: `furn.${partial.id}`,
    rooms: ['home'],
    artW: partial.w * 40,
    artH: partial.h * 40,
    interactive: [],
    ...partial,
  };
}
const makePlaced = (instanceId: string, furnitureId: string, x: number, y: number, rotation = 0): PlacedFurniture => ({
  instanceId,
  furnitureId,
  x,
  y,
  rotation,
  z: 0,
  state: {},
  placedAt: 1,
});

const DEFS = new Map<string, FurnitureDef>([
  ['bed', makeDef({ id: 'bed', w: 2, h: 2, interactive: ['sleep'] })],
  ['sofa', makeDef({ id: 'sofa', w: 3, h: 1, interactive: ['sit'] })],
  ['rug', makeDef({ id: 'rug', w: 3, h: 2, layer: 'rug' })],
  ['clock', makeDef({ id: 'clock', w: 1, h: 1, wall: true })],
  ['petbed', makeDef({ id: 'petbed', w: 2, h: 1 })],
]);
const PLACED: PlacedFurniture[] = [
  makePlaced('f_bed', 'bed', 2, 1),
  makePlaced('f_sofa', 'sofa', 0, 4, 2),
  makePlaced('f_rug', 'rug', 5, 2),
  makePlaced('f_clock', 'clock', 4, -2),
  makePlaced('f_petbed', 'petbed', 7, 3),
  makePlaced('f_unknown', 'no_such_furniture', 1, 1),
];
const extendedBounds = (): NavGrid => buildNavGrid(DEFS, PLACED, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
const PLAYER = createActorFootprint(11, 7, 'player');
const ZERO = createActorFootprint(0, 0, 'player');
const cellRect = (fp: BuiltInFootprint) => ({
  minX: fp.minX * CELL,
  minY: (fp.minY + WALL_ROWS) * CELL,
  maxX: fp.maxX * CELL,
  maxY: (fp.maxY + WALL_ROWS) * CELL,
});
const aabbOf = (c: ResolvedCollider) => ({ minX: c.aabb.minX, minY: c.aabb.minY, maxX: c.aabb.maxX, maxY: c.aabb.maxY });
const TABLE = { minX: 988, maxX: 1060, minY: 258, maxY: 282 };
const STOP_Y = TABLE.maxY + PLAYER.radius - 0.2;

/** 从 from 所在格出发，沿可走格上下左右泛洪，能走到多少格 */
function floodFillSize(grid: NavGrid, from: Vec2): number {
  const cs = grid.cellSize!;
  const start = { c: Math.floor((from.x - grid.originX!) / cs), r: Math.floor((from.y - grid.originY!) / cs) };
  const seen = new Set<number>();
  const stack = [start];
  while (stack.length) {
    const { c, r } = stack.pop()!;
    const key = r * grid.cols + c;
    if (seen.has(key) || !grid.walkable[r]?.[c]) continue;
    seen.add(key);
    stack.push({ c: c + 1, r }, { c: c - 1, r }, { c, r: r + 1 }, { c, r: r - 1 });
  }
  for (let r = 0; r < grid.rows; r++) for (let c = 0; c < grid.cols; c++) {
    if (grid.walkable[r][c] && !seen.has(r * grid.cols + c)) throw new Error(`Unreachable ${grid.originX! + (c + .5) * cs},${grid.originY! + (r + .5) * cs}`);
  }
  return seen.size;
}

/**
 * 合成地图：左右两块实心墙从 y -200 到 200、一直顶到地图左右边上，中间只留一条 left..right 宽的走道；
 * 墙的上下是空地，所以走道是上下之间唯一的路。走道两沿落在哪，决定了细格格心离墙多远。
 */
function corridorRegistry(left: number, right: number, blockId = 'wall') {
  const registry = buildHomeEntityRegistry({ defs: new Map(), placed: [], extendedHome: false });
  registerWorldRectEntities(registry, 'corr', [
    { id: `${blockId}_l`, x: -240, y: -200, width: left + 240, height: 400 },
    { id: `${blockId}_r`, x: right, y: -200, width: 320 - right, height: 400 },
  ]);
  const bounds = build2DNavGrid({ originX: -240, originY: -240, cols: 14, rows: 12, cellSize: 40 });
  return { registry, bounds };
}
/** 走道下口 / 上口的空地 */
const CORRIDOR_FROM = { x: 20, y: 220 };
const CORRIDOR_TO = { x: 20, y: -220 };

/**
 * 像真实移动那样一小步一小步沿路经扫掠：每一步之后都不许压着实体，最后要停在终点上。
 * legalize：路经中间点离实体不足一个身位时（二级细格贴着实体的格心），像 RoomSimulation 起步时那样
 * 用 resolvePenetration 把它挪到最近的合法点——不挪的话扫掠到不了那个点，人会顶在实体边上。
 */
function traverse(
  nav: NavGrid,
  from: Vec2,
  to: Vec2,
  footprint: ActorFootprint,
  colliders: readonly ResolvedCollider[],
  legalize = false,
): Vec2 {
  const res = findPathDetailed(nav, from, to);
  if (res.status !== 'path') throw new Error(`expected a path, got ${res.status}`);
  const last = res.path.length - 1;
  const points = res.path.map((p, i) =>
    legalize && i < last && !canOccupy(p, footprint, colliders) ? (resolvePenetration(p, footprint, colliders, footprint.radius + 12, 2) ?? p) : p,
  );
  let cur: Vec2 = { x: from.x, y: from.y };
  for (const target of points) {
    for (let guard = 0; guard < 4000; guard++) {
      const dx = target.x - cur.x;
      const dy = target.y - cur.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 0.05) break;
      const stepLen = Math.min(dist, 4);
      const swept = sweepMove(cur, { x: (dx / dist) * stepLen, y: (dy / dist) * stepLen }, footprint, colliders);
      expect(canOccupy(swept.pos, footprint, colliders), `扫掠途中的每一步都不压实体：(${swept.pos.x.toFixed(1)}, ${swept.pos.y.toFixed(1)})`).toBe(true);
      cur = swept.pos;
    }
    expect(Math.hypot(target.x - cur.x, target.y - cur.y), `要走到路经点 (${target.x}, ${target.y})`).toBeLessThan(0.5);
  }
  return cur;
}

describe('57 号 M3：小屋实体注册表', () => {
  /** 两块世界矩形是否真的重叠（只贴边不算） */
  const rectsOverlap = (a: { minX: number; minY: number; maxX: number; maxY: number }, b: { minX: number; minY: number; maxX: number; maxY: number }): boolean =>
    a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;

  it('全部阻挡行走的内置设施和已摆放家具都有碰撞体；门槛、门体、墙面家具、地毯登记成 none（没有碰撞体、写明理由）', () => {
    const registry = buildHomeEntityRegistry({ defs: DEFS, placed: PLACED, extendedHome: true });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);

    for (const fp of BUILT_IN_HOME_FOOTPRINTS) {
      const sameId = BUILT_IN_HOME_FOOTPRINTS.filter((it) => it.id === fp.id);
      const hits = colliders.filter((c) => c.defId === `${HOME_MAP_ID}_def_${fp.id}`);
      if (fp.wall || !fp.blocksNav) {
        expect(hits, `${fp.id} 不阻挡行走，不该有碰撞体`).toHaveLength(0);
        continue;
      }
      if (fp.id === 'dining' || fp.id === 'kitchen_chair' || fp.id === 'kitchen_chair_right') {
        // 这几个格位由校准过的 dining_table / kitchen_chair 接管，不再整格注册
        expect(hits, `${fp.id} 的格位不注册成矩形`).toHaveLength(0);
        continue;
      }
      expect(hits, `${fp.id} 有碰撞体（同名格位各一个）`).toHaveLength(sameId.length);
      for (const hit of hits) {
        expect(hit.mode).toBe('solid');
        expect([...hit.blocks].sort()).toEqual(['npc', 'pet', 'player']);
        if (HOME_SHAPED_BUILT_IN_IDS.has(fp.id)) {
          // 57 号 Lane C：院子里的树干是圆、泳池是池沿的八边形、许愿池是池盘的椭圆、长椅是座面占地——碰撞体按真实落地形状，
          // 落在自己的格位上（至少重叠；摆放占地仍是格位，见 homeBuiltInPlacementShapes）。精确形状在 doc50Garden 里逐项核对
          expect(sameId.some((it) => rectsOverlap(cellRect(it), aabbOf(hit))), `${fp.id} 的碰撞体落在自己的格位上`).toBe(true);
          continue;
        }
        const owner = sameId.find((it) => cellRect(it).minX === hit.aabb.minX && cellRect(it).minY === hit.aabb.minY);
        expect(owner, `${fp.id} 的碰撞体从格位来`).toBeDefined();
        expect(aabbOf(hit)).toEqual(cellRect(owner!));
      }
    }
    // 67 号：小屋马桶与公共 TOILET 共用 36×24 瓷底座碰撞（HOME_TOILET=(-512,280)），不再整格 40×40 封死
    const toiletHits = colliders.filter((c) => c.defId === `${HOME_MAP_ID}_def_bath_toilet`);
    expect(toiletHits).toHaveLength(1);
    expect(toiletHits[0] && aabbOf(toiletHits[0])).toEqual({ minX: -530, minY: 256, maxX: -494, maxY: 280 });
    // 餐桌和左右餐椅：校准过的局部定义 + 世界变换
    const table = colliders.find((c) => c.instanceId === 'home_dining');
    expect(table?.defId).toBe('dining_table');
    expect(table && aabbOf(table)).toEqual(TABLE);
    expect(colliders.find((c) => c.instanceId === 'home_chair_l')?.aabb).toMatchObject({ minX: 926, minY: 262, maxX: 958, maxY: 280 });
    const rightChair = registry.getResolved('home_chair_r');
    expect(rightChair?.colliders[0].aabb).toMatchObject({ minX: 1090, minY: 262, maxX: 1122, maxY: 280 });
    // 右椅是左椅的水平镜像：坐姿朝向随定义解析成朝左，座位点也镜像过去
    expect(rightChair?.anchors.find((a) => a.id === 'seat')?.facing).toBe('left');
    expect(rightChair?.anchors.find((a) => a.id === 'seat')?.point.x).toBeCloseTo(1106 - 3, 6);
    expect(registry.getResolved('home_chair_l')?.anchors.find((a) => a.id === 'seat')?.facing).toBe('right');
    expect(HOME_CALIBRATED_INSTANCES.map((i) => i.defId)).toEqual(['dining_table', 'kitchen_chair', 'kitchen_chair']);

    // 已摆放家具：底座按落地轮廓，床沿凸角、宠物垫椭圆和沙发脚范围各自独立于摆放格
    const bed = colliders.find((c) => c.instanceId === 'f_bed');
    expect(bed?.defId).toBe(homeFurnitureDefId('bed'));
    expect(bed && aabbOf(bed)).toEqual({ minX: 85, minY: 162, maxX: 155, maxY: 240 });
    expect(colliders.find((c) => c.instanceId === 'f_petbed')?.aabb).toMatchObject({ minX: 283, minY: 249, maxX: 357, maxY: 279 });
    expect(colliders.find((c) => c.instanceId === 'f_sofa')?.aabb).toMatchObject({ minX: 5, minY: 287, maxX: 115, maxY: 318 });
    expect(colliders.some((c) => c.instanceId === 'f_rug'), '地毯不阻挡').toBe(false);
    expect(colliders.some((c) => c.instanceId === 'f_clock'), '墙面家具不阻挡').toBe(false);
    expect(colliders.some((c) => c.instanceId === 'f_unknown'), '未知家具没有碰撞体').toBe(false);
    // 57 号 Lane C：地毯 / 墙面家具 / 门槛 / 门体照样登记（mode none、写明理由），审计分得出「说明过」和「忘了」
    for (const id of ['f_rug', 'f_clock']) {
      const resolved = registry.getResolved(id);
      expect(resolved?.colliders, id).toHaveLength(0);
      expect(registry.resolveDefinition(resolved!.defId)?.nonSolidReason, id).toBeTruthy();
    }
    expect(registry.getResolved('home:front-door-threshold:0')?.colliders).toHaveLength(0);
    expect(registry.getResolved(HOME_DOOR_BACK_WALL_ID)?.colliders).toHaveLength(1);
    expect(colliders.length).toBe(homeBlockingBuiltInRects().length + HOME_CALIBRATED_INSTANCES.length + 3 + 1);
  });

  it('布局保留占地格，通行格逐一按脚点与校准实体核对，门墙按斜墙精确核对', () => {
    const registry = buildHomeEntityRegistry({ defs: DEFS, placed: PLACED, extendedHome: true });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    const coarse = extendedBounds();
    const actual = buildHomeNavGrid(registry, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    for (let r = 0; r < actual.rows; r++) {
      for (let c = 0; c < actual.cols; c++) {
        const foot = cellToPixel(c, r, actual);
        expect(actual.walkable[r][c], `实际导航脚点 ${foot.x}, ${foot.y}`).toBe(canOccupy(foot, PLAYER_FOOTPRINT, colliders));
      }
    }
    const preciseCells = new Set(['builtin:dining', 'builtin:kitchen_chair', 'builtin:kitchen_chair_right']);
    const doorWall = colliders.find((c) => c.instanceId === 'home:garden_door_wall:0');
    expect(doorWall?.aabb, '门下隔墙沿斜门线，从新门洞下沿 y260 延伸到底部').toEqual({ minX: 1251, minY: 260, maxX: 1281, maxY: 360 });
    const rearColliders = colliders.filter((c) => c.instanceId === HOME_DOOR_BACK_WALL_ID);
    expect(rearColliders).toHaveLength(1);
    expect(rearColliders[0]?.aabb, '门上方的垂直墙段填合原有门洞上缘').toEqual({ minX: 1227, minY: 120, maxX: 1237, maxY: 140 });
    expect(canOccupy({ x: 1232, y: 130 }, ZERO, rearColliders)).toBe(false);
    let blockedCells = 0;
    let doorWallCells = 0;
    for (let r = 0; r < coarse.rows; r++) {
      for (let c = 0; c < coarse.cols; c++) {
        if (coarse.walkable[r][c]) continue;
        blockedCells += 1;
        const occupant = coarse.occupant[r][c] ?? '';
        if (preciseCells.has(occupant)) continue;
        // 57 号 Lane C：树干是脚点上半径 9 的圆，格位靠边的树（树干在格子左沿 / 上沿）盖不住格心——这正是把树干改成圆的原因
        if (occupant.startsWith('builtin:garden_tree_')) continue;
        const cx = coarse.originCol * CELL + c * CELL + CELL / 2;
        const cy = WALL_ROWS * CELL + r * CELL + CELL / 2;
        if (occupant === 'builtin:garden_door_back_wall') {
          // The coarse grid closes any cell crossed by the thin wall, including a cell whose center is beside it.
          expect([c, r]).toEqual([45, 0]);
          const wall = rearColliders[0]!.aabb;
          const minX = Math.max(cx - CELL / 2, wall.minX);
          const maxX = Math.min(cx + CELL / 2, wall.maxX);
          const minY = Math.max(cy - CELL / 2, wall.minY);
          const maxY = Math.min(cy + CELL / 2, wall.maxY);
          expect(maxX - minX).toBe(GARDEN.partitionWidth);
          expect(maxY - minY).toBe(GARDEN.door.y1 - GARDEN.floorTop);
          expect(canOccupy({ x: (minX + maxX) / 2, y: (minY + maxY) / 2 }, ZERO, rearColliders)).toBe(false);
          continue;
        }
        if (occupant === 'builtin:garden_door_wall') {
          // 门墙与门叶共用斜放直线，实墙从 y260 延伸到 y360。旧 40 格禁摆第 31 列第 3..5 行仍保留。
          // 其格心 (1260, 260/300/340) 都覆在实际身位阻挡范围内。
          // 沿实体取三个截面：轴线上站不进；轴线 ±30 的站位与东西向 sweep 只用墙自己的 collider（避开长椅），强断言墙确实挡人
          doorWallCells += 1;
          const wallId = 'home:garden_door_wall:0';
          const wallColliders = colliders.filter((c) => c.instanceId === wallId);
          expect(wallColliders.length, '墙自己的 collider').toBeGreaterThan(0);
          expect(canOccupy({ x: cx, y: cy }, PLAYER, colliders), `门墙旧格格心 (${cx}, ${cy}) 人形站不进`).toBe(false);
          for (const y of [280, 310, 340]) {
            const axisX = 1244 + 0.2 * (y - 200);
            expect(canOccupy({ x: axisX, y }, PLAYER, wallColliders), `斜墙轴线 (${axisX}, ${y}) 上人形站不进`).toBe(false);
            expect(canOccupy({ x: axisX - 30, y }, PLAYER, wallColliders), `斜墙西侧 30 的站位 (${axisX - 30}, ${y}) 能站`).toBe(true);
            expect(canOccupy({ x: axisX + 30, y }, PLAYER, wallColliders), `斜墙东侧 30 的站位 (${axisX + 30}, ${y}) 能站`).toBe(true);
            const westToEast = sweepMove({ x: axisX - 30, y }, { x: 60, y: 0 }, PLAYER, wallColliders);
            expect(westToEast.blocked, `从西往东横扫 (y=${y}) 被斜墙挡住`).toBe(true);
            expect(westToEast.hitInstanceIds).toContain(wallId);
            expect(westToEast.pos.x, `从西往东停在墙西侧 (y=${y})`).toBeLessThan(axisX - 5);
            expect(westToEast.pos.x, `从西往东停在墙西侧一个身位内 (y=${y})`).toBeGreaterThan(axisX - 5 - PLAYER.radius - 1.5);
            expect(canOccupy(westToEast.pos, PLAYER, wallColliders), `西侧停下不压墙 (y=${y})`).toBe(true);
            const eastToWest = sweepMove({ x: axisX + 30, y }, { x: -60, y: 0 }, PLAYER, wallColliders);
            expect(eastToWest.blocked, `从东往西横扫 (y=${y}) 被斜墙挡住`).toBe(true);
            expect(eastToWest.hitInstanceIds).toContain(wallId);
            expect(eastToWest.pos.x, `从东往西停在墙东侧 (y=${y})`).toBeGreaterThan(axisX + 5);
            expect(eastToWest.pos.x, `从东往西停在墙东侧一个身位内 (y=${y})`).toBeLessThan(axisX + 5 + PLAYER.radius + 1.5);
            expect(canOccupy(eastToWest.pos, PLAYER, wallColliders), `东侧停下不压墙 (y=${y})`).toBe(true);
          }
          continue;
        }
        const areas = homeOwnerInstanceIds(registry, occupant).flatMap(id => registry.getResolved(id)!.placement.map(computeWorldShapeAabb));
        expect(areas.some(a => cx >= a.minX && cx < a.maxX && cy >= a.minY && cy < a.maxY), `${occupant} 的摆放格 (${cx}, ${cy})`).toBe(true);
      }
    }
    expect(blockedCells).toBeGreaterThan(20);
    expect(doorWallCells, '旧格位里门墙占的三格（46,3 / 46,4 / 46,5）逐格核对过').toBe(3);
    // 每棵树的脚点本身被树干盖住（人和小伙伴都站不进树干里）
    for (const t of GARDEN.trees) expect(canOccupy({ x: t.x, y: t.y }, ZERO, colliders), t.id).toBe(false);
    // 餐桌那一格：精确形状盖住桌腿，左半侧原本「粗格放行」的那一段不再被整格挡住
    expect(canOccupy({ x: 1004, y: 270 }, ZERO, colliders), '桌腿范围里进不去').toBe(false);
    expect(canOccupy({ x: 996, y: 316 }, PLAYER, colliders), '餐桌下方的空地能站').toBe(true);
  });

  it('摆放跟着家具实例走：家具挪了位置，碰撞体跟着挪，原来的位置空出来', () => {
    const before = buildHomeEntityRegistry({ defs: DEFS, placed: [makePlaced('f_bed', 'bed', 2, 1)], extendedHome: true });
    const after = buildHomeEntityRegistry({ defs: DEFS, placed: [makePlaced('f_bed', 'bed', 5, 1)], extendedHome: true });
    expect(after.getResolved('f_bed')?.colliders[0].aabb).toMatchObject({ minX: 205, minY: 162, maxX: 275, maxY: 240 });
    const afterColliders = after.queryMapColliders(HOME_MAP_ID);
    expect(canOccupy({ x: 120, y: 200 }, ZERO, before.queryMapColliders(HOME_MAP_ID))).toBe(false);
    expect(canOccupy({ x: 120, y: 200 }, PLAYER, afterColliders), '原来的位置空出来了').toBe(true);
    expect(canOccupy({ x: 240, y: 200 }, ZERO, afterColliders), '新位置进不去').toBe(false);
  });

  it('旧客厅（不带院子的大宅开关关着）没有内置设施，只有已摆放家具', () => {
    const registry = buildHomeEntityRegistry({ defs: DEFS, placed: [makePlaced('f_bed', 'bed', 0, 1)], extendedHome: false });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    expect(colliders.map((c) => c.instanceId)).toEqual(['f_bed']);
    expect(colliders.some((c) => c.defId.startsWith(`${HOME_MAP_ID}_def_`))).toBe(false);
  });
});

describe('57 号 M2：实体导航细格', () => {
  it('rasterizeEntityColliders：格心落在膨胀后的 solid 碰撞体里才算阻挡，trigger 和别的层不算', () => {
    const registry = buildHomeEntityRegistry({ defs: new Map(), placed: [], extendedHome: false });
    registerWorldRectEntities(registry, 'r', [{ id: 'body', x: 0, y: 0, width: 40, height: 40 }]);
    registry.registerDefinition({
      defId: 'trigger_zone',
      assetId: 'zone',
      origin: 'ground-anchor',
      colliders: [{ id: 'zone', mode: 'trigger', shape: { kind: 'rect', cx: 0, cy: 0, w: 100, h: 100 }, group: 'zone', blocks: [] }],
      placement: [],
      anchors: [],
      depthOffset: 0,
    });
    registry.registerDefinition({
      defId: 'pet_only',
      assetId: 'pet_gate',
      origin: 'ground-anchor',
      colliders: [{ id: 'gate', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: 20, h: 20 }, group: 'gate', blocks: ['pet'] }],
      placement: [],
      anchors: [],
      depthOffset: 0,
    });
    registry.registerInstance({ instanceId: 'zone', defId: 'trigger_zone', mapId: 'r', transform: { x: 60, y: 30, rotation: 0, scaleX: 1, scaleY: 1 } });
    registry.registerInstance({ instanceId: 'gate', defId: 'pet_only', mapId: 'r', transform: { x: 70, y: 10, rotation: 0, scaleX: 1, scaleY: 1 } });
    const colliders = registry.queryMapColliders('r');
    const base = { colliders, originX: 0, originY: 0, cols: 4, rows: 2, cellSize: 20 };

    const exact = rasterizeEntityColliders({ ...base, radius: 0 });
    // 格心 (10,10) (30,10) (10,30) (30,30) 在 40×40 里；(50,·) (70,·) 是只挡宠物的闸门和 trigger 区，对玩家不算
    expect(exact.blockedCells).toBe(4);
    expect(exact.occupant[0][0]).toBe('r:body:0');
    expect(exact.occupant[0][1]).toBe('r:body:0');
    expect(exact.occupant[1][1]).toBe('r:body:0');
    expect(exact.walkable[0][2]).toBe(true);

    const inflated = rasterizeEntityColliders({ ...base, radius: 11 });
    // 膨胀 11：(50,10) (50,30) 离主体 10，也被挡；(70,10) 离主体 30，不挡
    expect(inflated.blockedCells).toBe(6);
    expect(inflated.walkable[0][2]).toBe(false);
    expect(inflated.walkable[1][2]).toBe(false);
    expect(inflated.walkable[0][3]).toBe(true);
    // 距离正好等于膨胀半径的格心算可走（和 canOccupy 对深度 0 的接触不算重叠一致）
    expect(rasterizeEntityColliders({ ...base, radius: 10 }).walkable[0][2]).toBe(true);

    const pet = rasterizeEntityColliders({ ...base, radius: 0, layer: 'pet' });
    expect(pet.occupant[0][3]).toBe('gate');
    expect(pet.blockedCells).toBe(5);
  });

  it('细格的地板可走范围和 40 单位布局格完全一致，可走面积不变大也不变小', () => {
    const content = loadContent();
    const coarse = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const nav = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    for (const grid of [nav.exact, nav.inflated]) {
      expect(clampFloorPoint({ x: -1e9, y: -1e9 }, grid)).toEqual(clampFloorPoint({ x: -1e9, y: -1e9 }, coarse));
      expect(clampFloorPoint({ x: 1e9, y: 1e9 }, grid)).toEqual(clampFloorPoint({ x: 1e9, y: 1e9 }, coarse));
      expect(clampFloorPoint({ x: -1e9, y: 1e9 }, grid)).toEqual(clampFloorPoint({ x: -1e9, y: 1e9 }, coarse));
    }
    expect(clampFloorPoint({ x: 1e9, y: 1e9 }, coarse)).toEqual({ x: HOME_MIN_COL * CELL + HOME_TOTAL_COLS * CELL - 20, y: 348 });
    expect(nav.cellSize).toBe(ENTITY_NAV_CELL_SIZE);
    expect(nav.exact.cellSize).toBe(nav.cellSize);
    // 细格铺满整块地板可走范围，又不伸出布局格的外框（起点挪了半个格，右 / 下边会少小半格，不能多出框外的空地）
    const lo = clampFloorPoint({ x: -1e9, y: -1e9 }, coarse);
    const hi = clampFloorPoint({ x: 1e9, y: 1e9 }, coarse);
    const frameRight = HOME_MIN_COL * CELL + HOME_TOTAL_COLS * CELL;
    const frameBottom = WALL_ROWS * CELL + coarse.rows * CELL;
    for (const grid of [nav.exact, nav.inflated]) {
      expect(grid.originX!).toBeLessThanOrEqual(lo.x);
      expect(grid.originY!).toBeLessThanOrEqual(lo.y);
      expect(grid.originX! + grid.cols * grid.cellSize!).toBeGreaterThan(hi.x);
      expect(grid.originY! + grid.rows * grid.cellSize!).toBeGreaterThan(hi.y);
      expect(grid.originX! + grid.cols * grid.cellSize!).toBeLessThanOrEqual(frameRight);
      expect(grid.originY! + grid.rows * grid.cellSize!).toBeLessThanOrEqual(frameBottom);
    }
    // 空地的边角：粗格能走，两级细格都能走（院子最右一列上下各有一棵树，取中间那一段）；客厅正中一块空地两级都能走
    const corners = [
      { x: -580, y: 144 },
      { x: 1660, y: 230 },
      { x: -580, y: 348 },
      { x: 280, y: 292 },
    ];
    for (const p of corners) {
      expect(isPixelWalkable(coarse, p.x, p.y), `粗格 (${p.x}, ${p.y})`).toBe(true);
      expect(isPixelWalkable(nav.exact, p.x, p.y), `二级细格 (${p.x}, ${p.y})`).toBe(true);
      expect(isPixelWalkable(nav.inflated, p.x, p.y), `一级细格 (${p.x}, ${p.y})`).toBe(true);
    }
  });

  it('geometryRevision 变了缓存就失效：同一个版本不重建，换 footprint 也是另一份', () => {
    clearEntityNavCache();
    const registry = buildHomeEntityRegistry({ defs: DEFS, placed: [makePlaced('f_bed', 'bed', 2, 1)], extendedHome: true });
    const coarse = extendedBounds();
    const a = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    expect(buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: extendedBounds(), footprint: PLAYER })).toBe(a);

    registry.updateInstance({
      instanceId: 'f_bed',
      defId: homeFurnitureDefId('bed'),
      mapId: HOME_MAP_ID,
      transform: { x: 240, y: 200, rotation: 0, scaleX: 1, scaleY: 1 },
    });
    const revision = registry.geometryRevision(HOME_MAP_ID);
    expect(revision).toBeGreaterThan(a.geometryRevision);
    const b = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    expect(b).not.toBe(a);
    expect(b.geometryRevision).toBe(revision);
    expect(buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER })).toBe(b);
    // 旧位置 (120,200) 空出来了，新位置 (240,200) 被挡
    const cellOf = (grid: NavGrid, x: number, y: number) =>
      grid.walkable[Math.floor((y - grid.originY!) / grid.cellSize!)][Math.floor((x - grid.originX!) / grid.cellSize!)];
    expect(cellOf(a.exact, 120, 200)).toBe(false);
    expect(cellOf(b.exact, 120, 200)).toBe(true);
    expect(cellOf(b.exact, 240, 200)).toBe(false);

    const pet = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: createActorFootprint(8, 5, 'pet') });
    expect(pet).not.toBe(b);
    expect(pet.inflated).not.toBe(b.inflated);
  });

  it('latticeShift：20 单位细格挪半个格让格心落在 40 的中线上；10 单位细格不挪时已经有两列够远，就不挪', () => {
    expect(latticeShift(40, 20, 11)).toBe(10);
    expect(latticeShift(40, 10, 11)).toBe(0);
    expect(latticeShift(40, 8, 11)).toBe(0);
    // 布局格不是细格的整数倍时不挪；身位太大（30）怎么挪都不够，也不挪
    expect(latticeShift(40, 12, 11)).toBe(0);
    expect(latticeShift(40, 20, 30)).toBe(0);
    const content = loadContent();
    const coarse = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const nav = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    // 默认细格的格心在布局格中线上：(1020, 270) 是第 25 列（1000..1040）的中线、第 3 行的中线
    expect(nav.exact.originX).toBe(HOME_MIN_COL * CELL + 10);
    expect(nav.exact.originY).toBe(WALL_ROWS * CELL + 10);
    expect(isPixelWalkable(nav.exact, 1020, 270)).toBe(false);
  });

  it('两沿压在 40 格线上的 40 单位走道：格心在中线上，离两边各 20，默认细格一级就能直接走过去', () => {
    const { registry, bounds } = corridorRegistry(0, 40);
    const colliders = registry.queryMapColliders('corr');
    const nav = buildEntityNavGrid({ registry, mapId: 'corr', bounds, footprint: PLAYER });
    expect(nav.isInflatedBlocked(CORRIDOR_FROM)).toBe(false);
    expect(nav.gridFor(CORRIDOR_FROM, CORRIDOR_TO)).toBe(nav.inflated);
    expect(nav.planPath(CORRIDOR_FROM, CORRIDOR_TO).status).toBe('path');
    const end = traverse(nav.inflated, CORRIDOR_FROM, CORRIDOR_TO, PLAYER, colliders);
    expect(Math.hypot(end.x - CORRIDOR_TO.x, end.y - CORRIDOR_TO.y)).toBeLessThan(0.5);
    // 同一条走道换成 10 单位细格（不挪）也通：格心离两边 15 / 25
    const fine = buildEntityNavGrid({ registry, mapId: 'corr', bounds, footprint: PLAYER, cellSize: 10 });
    expect(fine.gridFor(CORRIDOR_FROM, CORRIDOR_TO)).toBe(fine.inflated);
  });

  it('比两个身位宽不了多少的 24 单位走道：一级膨胀格封死它，退到二级；中间点挪到合法点后扫掠一路走得过去、不穿墙', () => {
    const { registry, bounds } = corridorRegistry(10, 34, 'narrow');
    const colliders = registry.queryMapColliders('corr');
    const nav = buildEntityNavGrid({ registry, mapId: 'corr', bounds, footprint: PLAYER });
    const from = { x: 22, y: CORRIDOR_FROM.y };
    const to = { x: 22, y: CORRIDOR_TO.y };
    // 走道中线 x = 22 够站（离两边各 12），但细格格心 x = 20 离左墙只有 10 → 一级整条封死
    expect(canOccupy({ x: 22, y: 0 }, PLAYER, colliders)).toBe(true);
    expect(findPathDetailed(nav.inflated, from, to).status).toBe('unreachable');
    expect(nav.isInflatedBlocked(from)).toBe(false);
    expect(nav.isInflatedBlocked(to)).toBe(false);
    // 起点和终点都不在安全边距里，但不在同一个连通分量上：gridFor 不寻路就知道要退到二级
    expect(nav.gridFor(from, to)).toBe(nav.exact);
    expect(nav.planPath(from, to).status).toBe('path');
    // 二级的路：中线那一列的格心 (20, y) 在墙外，寻出来是一直线；沿它一小步一小步扫掠走得通、不穿墙
    const end = traverse(nav.exact, from, to, PLAYER, colliders, true);
    expect(Math.hypot(end.x - to.x, end.y - to.y)).toBeLessThan(0.5);
    // 框外没有多出来的空地：细格不伸出布局格，右墙外面绕不过去
    expect(nav.exact.originX! + nav.exact.cols * nav.exact.cellSize!).toBeLessThanOrEqual(320);
  });

  it('起点或终点落在一级的安全边距里 → 退到二级（哪怕两点在同一个连通分量上）', () => {
    const { registry, bounds } = corridorRegistry(10, 34, 'narrow');
    const colliders = registry.queryMapColliders('corr');
    const nav = buildEntityNavGrid({ registry, mapId: 'corr', bounds, footprint: PLAYER });
    const free = { x: 22, y: CORRIDOR_FROM.y };
    const inBand = { x: 21, y: -150 }; // 离左墙正好 11，能站；它那一格的格心 (20, -150) 离墙 10，一级算被挡
    expect(canOccupy(inBand, PLAYER, colliders)).toBe(true);
    expect(nav.isInflatedBlocked(inBand)).toBe(true);
    expect(nav.isInflatedBlocked(free)).toBe(false);
    expect(nav.gridFor(free, inBand)).toBe(nav.exact);
    expect(nav.gridFor(inBand, free)).toBe(nav.exact);
    expect(nav.gridFor(inBand)).toBe(nav.exact);
    expect(nav.gridFor(free)).toBe(nav.inflated);
    expect(nav.planPath(free, inBand).status).toBe('path');
  });

  it('目标压着实体时，合法脚点取在玩家这一侧：从餐桌下方点桌子左半侧，停在桌腿外，不是桌子另一侧', () => {
    const content = loadContent();
    const coarse = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    const nav = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    const from = { x: 1024, y: 316 };

    const stand = nearestStandablePoint({ x: 1024, y: 262 }, from, PLAYER, colliders, nav)!;
    expect(stand).not.toBeNull();
    expect(stand.y).toBeGreaterThanOrEqual(STOP_Y - 0.5);
    expect(Math.abs(stand.x - 1024)).toBeLessThanOrEqual(12);
    expect(canOccupy(stand, PLAYER, colliders)).toBe(true);
    // 本来就合法的点原样返回
    expect(nearestStandablePoint(from, from, PLAYER, colliders, nav)).toEqual(from);
    // 双人床正中间：一个身位之外再 35 单位里都没有合法点，不挪（交给环绕候选点和「过不去」）
    expect(nearestStandablePoint({ x: -232, y: 246 }, from, PLAYER, colliders, nav)).toBeNull();
  });

  it('真实布局（不摆家具）：一级膨胀格是一整片连通的可走区，从玄关能走到每个区的空地和自动门另一头，没有多挡出新的窄口', () => {
    const content = loadContent();
    const coarse = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const nav = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    const entry = { x: 720, y: 204 };
    const spots: Record<string, Vec2> = {
      bathroom: { x: -460, y: 225 },
      bedroom: { x: -170, y: 230 },
      living: { x: 280, y: 292 },
      kitchen: { x: 1020, y: 230 },
      'kitchen row below dining': { x: 1044, y: 330 },
      'garden west': { x: 1380, y: 200 },
      fountain: { x: 1695, y: 350 },
      'pet house front': { x: 1824, y: 250 },
      'garden east': { x: 1930, y: 230 },
    };
    for (const [name, p] of Object.entries(spots)) {
      expect(isPixelWalkable(coarse, p.x, p.y), `${name} 的取景点是粗格空地`).toBe(true);
      expect(nav.isInflatedBlocked(p), `${name} 的取景点离实体够远`).toBe(false);
      expect(findPathDetailed(nav.inflated, entry, p).status, `玄关 → ${name} 一级寻得到路`).toBe('path');
    }
    // 不摆家具时，一级里没有任何一格被膨胀封成和玄关不连通的孤岛（20 单位细格会封掉泳池以东整片院子）
    let freeCells = 0;
    for (const row of nav.inflated.walkable) for (const cell of row) if (cell) freeCells += 1;
    expect(floodFillSize(nav.inflated, entry)).toBe(freeCells);
    // 厨房 ↔ 院子的自动门门洞（斜门线 x=1244+0.2*(y-200)、y 140..260）在两级细格里都通。
    expect(findPathDetailed(nav.inflated, { x: 1210, y: 200 }, { x: 1310, y: 200 }).status).toBe('path');
    expect(findPathDetailed(nav.exact, { x: 1210, y: 200 }, { x: 1310, y: 200 }).status).toBe('path');
    // 右餐椅（1090..1122 × 262..280）：粗格 col 28（1120..1160）的格心在精确形状右侧，膨胀细格挡住；扫掠也过不去
    expect(isPixelWalkable(coarse, 1140, 270)).toBe(true);
    expect(isPixelWalkable(nav.inflated, 1106, 270)).toBe(false);
    expect(canOccupy({ x: 1106, y: 270 }, PLAYER, registry.queryMapColliders(HOME_MAP_ID))).toBe(false);
  });
});

describe('57 号 Lane A：细格边长选择、重建计数、动态层不进栅格', () => {
  const blockedOf = (grid: NavGrid): number => grid.walkable.reduce((n, row) => n + row.filter((c) => !c).length, 0);

  it('resolveNavCellSize 是细格边长的真正选择器：室内 40 布局格 → 20、18 布局格 → 10、小镇大地图 → 布局格本身；不同边长各是一份缓存', () => {
    clearEntityNavCache();
    expect(ENTITY_NAV_CELL_SIZE).toBe(resolveNavCellSize('indoor'));
    expect(resolveNavCellSize('indoor')).toBe(20);
    expect(resolveNavCellSize('indoor', 18)).toBe(10);
    expect(resolveNavCellSize('outdoor_large')).toBe(40);
    expect(() => resolveNavCellSize('indoor', 0)).toThrow();
    const registry = buildHomeEntityRegistry({ defs: DEFS, placed: [makePlaced('f_bed', 'bed', 2, 1)], extendedHome: false });
    const coarse40 = build2DNavGrid({ originX: 0, originY: 0, cols: 12, rows: 8, cellSize: 40 });
    const coarse18 = build2DNavGrid({ originX: 0, originY: 0, cols: 24, rows: 16, cellSize: 18 });
    const indoor = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse40, footprint: PLAYER });
    expect(indoor.cellSize).toBe(20);
    expect(buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse40, footprint: PLAYER, cellSize: 20 })).toBe(indoor);
    const bankLike = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse18, footprint: PLAYER });
    expect(bankLike.cellSize).toBe(10);
    expect(bankLike.exact.cellSize).toBe(10);
    expect(buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse18, footprint: PLAYER, cellSize: 10 })).toBe(bankLike);
    const outdoor = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse40, footprint: PLAYER, domain: 'outdoor_large' });
    expect(outdoor.cellSize).toBe(40);
    expect(outdoor).not.toBe(indoor);
    expect(outdoor.inflated.cols).toBe(coarse40.cols);
  });

  it('rasterRebuilds 只在真的重建时 +1：命中缓存不加，换 footprint / 换边长各加一次', () => {
    clearEntityNavCache();
    resetCollisionCounters();
    const registry = buildHomeEntityRegistry({ defs: DEFS, placed: [makePlaced('f_bed', 'bed', 2, 1)], extendedHome: true });
    const coarse = extendedBounds();
    expect(collisionCounters.rasterRebuilds).toBe(0);
    const a = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    expect(collisionCounters.rasterRebuilds).toBe(1);
    for (let i = 0; i < 20; i++) expect(buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER })).toBe(a);
    expect(collisionCounters.rasterRebuilds, '同一个版本、同一个身位：一分钟内随便查多少次都不重建').toBe(1);
    buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: createActorFootprint(8, 5, 'pet') });
    buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER, cellSize: 10 });
    expect(collisionCounters.rasterRebuilds).toBe(3);
  });

  it('角色在动态层：moveActor 不递增 geometryRevision、不进细格栅格化；queryMapColliders 默认不给角色，includeDynamic 才给', () => {
    clearEntityNavCache();
    resetCollisionCounters();
    const registry = buildHomeEntityRegistry({ defs: DEFS, placed: [makePlaced('f_bed', 'bed', 2, 1)], extendedHome: true });
    const coarse = extendedBounds();
    const before = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    const revision = registry.geometryRevision(HOME_MAP_ID);
    const staticCount = registry.queryMapColliders(HOME_MAP_ID).length;

    registry.upsertActor({ id: 'player', mapId: HOME_MAP_ID, footprint: PLAYER_FOOTPRINT, pos: { x: 632, y: 204 } });
    registry.upsertActor({ id: 'npc_teller', mapId: HOME_MAP_ID, footprint: circleFootprint(11, 'npc'), pos: { x: 600, y: 290 } });
    registry.upsertActor({ id: 'pet', mapId: HOME_MAP_ID, footprint: createActorFootprint(8, 5, 'pet'), pos: { x: 660, y: 210 } });
    const updates = collisionCounters.dynamicIndexUpdates;
    for (let i = 0; i < 300; i++) {
      registry.moveActor('player', { x: 632 + i * 0.1, y: 204 });
      registry.moveActor('pet', { x: 660 - i * 0.05, y: 210 + i * 0.02 });
    }
    expect(collisionCounters.dynamicIndexUpdates).toBe(updates + 600);
    expect(registry.geometryRevision(HOME_MAP_ID), '角色移动不是几何改动').toBe(revision);
    expect(registry.queryMapColliders(HOME_MAP_ID), '默认查询只有静态层').toHaveLength(staticCount);
    expect(registry.listActors(HOME_MAP_ID).map((a) => a.id)).toEqual(['player', 'npc_teller', 'pet']);
    expect(registry.getActor('player')?.pos.x).toBeCloseTo(632 + 299 * 0.1, 6);
    // 附近查询：玄关那一片只有主角和小伙伴，按 id 排除自己
    const near = registry.queryMapActors(HOME_MAP_ID, { minX: 500, minY: 100, maxX: 700, maxY: 300 }, 'player');
    expect(near.map((a) => a.id).sort()).toEqual(['npc_teller', 'pet']);
    expect(registry.queryMapActors(HOME_MAP_ID)).toHaveLength(3);

    // 细格和没有角色时一模一样：同一个版本命中缓存给同一份；清掉缓存重建出来两张栅格也逐格相同（角色没被栅格化进地图）
    const after = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    expect(after).toBe(before);
    clearEntityNavCache();
    const fresh = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    expect(fresh).not.toBe(before);
    expect(fresh.exact.walkable).toEqual(before.exact.walkable);
    expect(fresh.inflated.walkable).toEqual(before.inflated.walkable);
    expect(blockedOf(fresh.exact)).toBeGreaterThan(0);
    // 带 includeDynamic 的有界查询把角色碰撞体并上来了
    const all = registry.queryMapColliders(HOME_MAP_ID, { minX: 500, minY: 100, maxX: 700, maxY: 300 }, { includeDynamic: true });
    expect(all.filter((c) => c.group === 'actor').map((c) => c.instanceId).sort()).toEqual(['npc_teller', 'pet', 'player']);
    expect(all.filter((c) => c.group !== 'actor')).toEqual(registry.queryMapColliders(HOME_MAP_ID, { minX: 500, minY: 100, maxX: 700, maxY: 300 }));
    const unbounded = registry.queryMapColliders(HOME_MAP_ID, undefined, { includeDynamic: true });
    expect(unbounded).toHaveLength(staticCount + 3);
    expect(unbounded.filter((c) => c.group === 'actor').every((c) => c.mode === 'solid' && c.shape.kind === 'circle')).toBe(true);

    // 摘掉 / 换地图登记 / 清空地图
    expect(registry.removeActor('npc_teller')).toBe(true);
    expect(registry.removeActor('npc_teller')).toBe(false);
    registry.upsertActor({ id: 'pet', mapId: 'garden', footprint: createActorFootprint(8, 5, 'pet'), pos: { x: 0, y: 0 } });
    expect(registry.listActors(HOME_MAP_ID).map((a) => a.id)).toEqual(['player']);
    expect(registry.queryMapActors('garden').map((a) => a.id)).toEqual(['pet']);
    registry.clearMap(HOME_MAP_ID);
    expect(registry.listActors(HOME_MAP_ID)).toEqual([]);
    expect(registry.geometryRevision(HOME_MAP_ID)).toBe(revision + 1);
    expect(registry.listActors('garden').map((a) => a.id)).toEqual(['pet']);
  });
});

describe('57 号用户反馈：餐桌左半侧进不去', () => {
  const content = loadContent();
  const registry = () => buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true }).queryMapColliders(HOME_MAP_ID);

  it('从餐桌下方朝左半侧扫掠：停在桌腿外一个身位（y ≥ 282 + 11 − 0.2），撞的是餐桌', () => {
    const res = sweepMove({ x: 996, y: 316 }, { x: 0, y: -80 }, PLAYER, registry());
    expect(res.blocked).toBe(true);
    expect(res.hitInstanceIds).toContain('home_dining');
    expect(res.pos.y).toBeGreaterThanOrEqual(STOP_Y);
    expect(res.pos.y).toBeLessThan(TABLE.maxY + PLAYER.radius + 0.2);
    expect(Math.abs(res.pos.x - 996)).toBeLessThan(0.5);
    expect(canOccupy(res.pos, PLAYER, registry())).toBe(true);
  });

  it('高速斜着穿过左半侧、左右餐椅：都不会进去，停下来也站在实体外', () => {
    const colliders = registry();
    for (const [from, delta, hit] of [
      [{ x: 974, y: 330 }, { x: 60, y: -90 }, 'home_dining'],
      [{ x: 1106, y: 316 }, { x: 0, y: -60 }, 'home_chair_r'],
      [{ x: 942, y: 316 }, { x: 0, y: -60 }, 'home_chair_l'],
      [{ x: 996, y: 316 }, { x: 0, y: -900 }, 'home_dining'],
    ] as const) {
      const res = sweepMove(from, delta, PLAYER, colliders);
      expect(res.blocked).toBe(true);
      expect(res.hitInstanceIds).toContain(hit);
      expect(canOccupy(res.pos, PLAYER, colliders)).toBe(true);
    }
  });
});

describe('57 号 §7：碰撞调试图层', () => {
  it('只在网址带 ?collisionDebug=1 时开；标记里有实例 / 定义 id、锚点、footprint 和几何版本', () => {
    expect(isCollisionDebugEnabled('')).toBe(false);
    expect(isCollisionDebugEnabled('?collisionDebug=0')).toBe(false);
    expect(isCollisionDebugEnabled('?x=1&collisionDebug=1')).toBe(true);

    const registry = buildHomeEntityRegistry({ defs: DEFS, placed: [makePlaced('f_bed', 'bed', 2, 1)], extendedHome: true });
    const markup = buildCollisionDebugSvgMarkup(registry, HOME_MAP_ID, { pos: { x: 852, y: 316 }, footprint: PLAYER });
    expect(markup).toContain('class="xw-collision-debug"');
    expect(markup).toContain(`data-geometry-revision="${registry.geometryRevision(HOME_MAP_ID)}"`);
    expect(markup).toContain('data-instance-id="home_dining"');
    expect(markup).toContain('data-def-id="dining_table"');
    expect(markup).toContain('data-instance-id="f_bed"');
    expect(markup).toContain(`data-def-id="${homeFurnitureDefId('bed')}"`);
    expect(markup).toContain('data-anchor-id="home_chair_r#seat"');
    // 57 号 Lane A / D：物理体型是圆——调试图层画的 footprint 就是以 radius 为半径的 <circle>（不再读 rx / ry，也不画椭圆）
    expect(markup).toContain('class="xw-collision-debug-footprint" cx="852.0" cy="316.0" r="11.0"');
    expect(markup).not.toContain('<ellipse class="xw-collision-debug-footprint"');
    expect(markup).not.toContain('data-instance-id="f_rug"');
    expect(buildCollisionDebugSvgMarkup(registry, HOME_MAP_ID, undefined, { enabled: false })).toBe('');
    // 实例 id（来自存档）里的引号 / 尖括号会被转义，拼不出别的标签（属性值里的 > 不用转义）
    registry.registerInstance({
      instanceId: 'x"><script>',
      defId: 'dining_table',
      mapId: HOME_MAP_ID,
      transform: { x: 300, y: 300, rotation: 0, scaleX: 1, scaleY: 1 },
    });
    const hostile = buildCollisionDebugSvgMarkup(registry, HOME_MAP_ID, undefined, { enabled: true, showLabels: true });
    expect(hostile).toContain('data-instance-id="x&quot;>&lt;script>"');
    expect(hostile).not.toContain('<script');
  });

  it('图层挂在房间 SVG 的最上面：几何版本没变不重建静态部分，角色不动不写属性，被重画摘掉后自己挂回去，dispose 摘干净', () => {
    /** 最小的 DOM 替身：只实现图层用到的那几个成员（仓库的单测环境没有 DOM） */
    class FakeElement {
      attrs: Record<string, string> = {};
      children: FakeElement[] = [];
      isConnected = false;
      htmlWrites = 0;
      html = '';
      constructor(readonly tag: string) {}
      setAttribute(key: string, value: string): void {
        this.attrs[key] = String(value);
      }
      appendChild<T extends FakeElement>(child: T): T {
        this.children.push(child);
        child.isConnected = this.isConnected;
        return child;
      }
      remove(): void {
        this.isConnected = false;
      }
      set innerHTML(value: string) {
        this.html = value;
        this.htmlWrites += 1;
      }
      get innerHTML(): string {
        return this.html;
      }
    }
    vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new FakeElement(tag) });
    const content = loadContent();
    const coarse = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const nav = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    const svg = new FakeElement('svg');
    svg.isConnected = true;
    let pos: Vec2 = { x: 852, y: 316 };
    // 注册表按 getter 给：房间挪了家具后是整体重建的新对象
    let current = registry;
    const layer = createCollisionDebugLayer(svg as unknown as SVGSVGElement, {
      get registry() {
        return current;
      },
      mapId: HOME_MAP_ID,
      footprint: PLAYER,
      nav,
      actorPos: () => pos,
      path: () => [{ x: 852, y: 294 }],
    });

    layer.sync();
    const root = svg.children[svg.children.length - 1];
    expect(root.tag).toBe('g');
    expect(root.attrs['data-layer']).toBe('collision-debug');
    expect(root.attrs['pointer-events']).toBe('none');
    expect(root.attrs['data-geometry-revision']).toBe(String(registry.geometryRevision(HOME_MAP_ID)));
    const staticGroup = root.children[0];
    expect(staticGroup.attrs.class).toBe('xw-collision-debug-static');
    expect(staticGroup.htmlWrites).toBe(1);
    expect(staticGroup.html).toContain('data-instance-id="home_dining"');
    expect(staticGroup.html).toContain('data-anchor-id="home_dining#front"');
    expect(staticGroup.html).toContain('xw-collision-debug-cell is-band');
    const footprintEl = root.children.find((el) => el.attrs.class === 'xw-collision-debug-footprint')!;
    const pathEl = root.children.find((el) => el.attrs.class === 'xw-collision-debug-path')!;
    expect(footprintEl.attrs.transform).toBe('translate(852.0 316.0)');
    expect(pathEl.attrs.points).toBe('852.0,316.0 852.0,294.0');

    // 什么都没变：不重建、不写属性
    const transformBefore = footprintEl.attrs.transform;
    layer.sync();
    expect(staticGroup.htmlWrites).toBe(1);
    expect(footprintEl.attrs.transform).toBe(transformBefore);

    // 房间整体重建了注册表、版本号恰好相同：认注册表的身份，照样重画
    current = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    expect(current.geometryRevision(HOME_MAP_ID)).toBe(registry.geometryRevision(HOME_MAP_ID));
    layer.sync();
    expect(staticGroup.htmlWrites).toBe(2);

    // 只有角色动了：只写脚印那一个 transform
    pos = { x: 852, y: 300 };
    layer.sync();
    expect(staticGroup.htmlWrites).toBe(2);
    expect(footprintEl.attrs.transform).toBe('translate(852.0 300.0)');

    // 几何版本变了（新摆了一件东西）：静态部分重建一次
    current.registerInstance({
      instanceId: 'f_moved',
      defId: 'dining_table',
      mapId: HOME_MAP_ID,
      transform: { x: 300, y: 300, rotation: 0, scaleX: 1, scaleY: 1 },
    });
    layer.sync();
    expect(staticGroup.htmlWrites).toBe(3);
    expect(staticGroup.html).toContain('data-instance-id="f_moved"');
    expect(root.attrs['data-geometry-revision']).toBe(String(current.geometryRevision(HOME_MAP_ID)));

    // 房间 SVG 的子树被整块重画把图层抹掉了：下一次 sync 自己重新挂到最上面
    root.isConnected = false;
    layer.sync();
    const remounted = svg.children[svg.children.length - 1];
    expect(remounted).not.toBe(root);
    expect(remounted.attrs['data-layer']).toBe('collision-debug');
    expect(remounted.children[0].htmlWrites).toBe(1);

    layer.dispose();
    expect(remounted.isConnected).toBe(false);
    expect(svg.children.filter((el) => el.isConnected)).toHaveLength(0);
  });
});

describe('57 号 §7 M5：法线、测试实体、图层开关与暂停单步', () => {
  it('deepestContact 只从传入候选里取最深真实重叠，法线是碰撞体指向角色的单位向量', () => {
    const content = loadContent();
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    const table = colliders.find((c) => c.instanceId === 'home_dining')!;
    expect(table).toBeTruthy();
    const center = table.shape.kind === 'circle' ? { x: table.shape.cx, y: table.shape.cy } : {
      x: table.shape.points.reduce((a, p) => a + p.x, 0) / table.shape.points.length,
      y: table.shape.points.reduce((a, p) => a + p.y, 0) / table.shape.points.length,
    };
    const contact = deepestContact(center, PLAYER.radius, colliders);
    expect(contact).not.toBeNull();
    expect(contact!.instanceId).toBe('home_dining');
    expect(contact!.depth).toBeGreaterThan(0);
    expect(Math.hypot(contact!.normal.x, contact!.normal.y)).toBeCloseTo(1, 5);
    // 远处没有重叠：返回 null（不伪造接触法线）
    expect(deepestContact({ x: 60, y: 60 }, PLAYER.radius, colliders)).toBeNull();
    // 两个候选同时重叠时取穿透更深的那个
    const fake = [
      { ...table, id: 'a', instanceId: 'shallow', shape: { kind: 'circle' as const, cx: center.x + PLAYER.radius + 5, cy: center.y, r: 8 } },
      { ...table, id: 'b', instanceId: 'deep', shape: { kind: 'circle' as const, cx: center.x + PLAYER.radius - 2, cy: center.y, r: 8 } },
    ];
    expect(deepestContact(center, PLAYER.radius, fake)!.instanceId).toBe('deep');
  });

  it('测试实体平移 / 旋转 / 缩放得到同一矩形的真实世界轮廓与重叠数', () => {
    const content = loadContent();
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const colliders = registry.queryMapColliders(HOME_MAP_ID);
    const table = colliders.find((c) => c.instanceId === 'home_dining')!;
    const center = table.shape.kind === 'circle' ? { x: table.shape.cx, y: table.shape.cy } : {
      x: table.shape.points.reduce((a, p) => a + p.x, 0) / table.shape.points.length,
      y: table.shape.points.reduce((a, p) => a + p.y, 0) / table.shape.points.length,
    };
    const base = testEntityShape({ x: center.x, y: center.y, rotationDeg: 0, scale: 1 });
    const rotated = testEntityShape({ x: center.x, y: center.y, rotationDeg: 45, scale: 1.5 });
    expect(base.points).toHaveLength(4);
    expect(rotated.radius).toBeCloseTo(base.radius * 1.5, 5);
    expect(rotated.points[0]!.x).not.toBeCloseTo(base.points[0]!.x, 2);
    expect(testEntityOverlapCount(registry, HOME_MAP_ID, { x: center.x, y: center.y, rotationDeg: 0, scale: 1 })).toBeGreaterThan(0);
    expect(testEntityOverlapCount(registry, HOME_MAP_ID, { x: 60, y: 60, rotationDeg: 0, scale: 1 })).toBe(0);
    const atTable = buildTestEntityMarkup(registry, HOME_MAP_ID, { x: center.x, y: center.y, rotationDeg: 45, scale: 1.5 });
    expect(atTable).toContain('data-test-entity="true"');
    expect(atTable).toContain('data-rotation="45"');
    expect(atTable).toContain('data-scale="1.50"');
    expect(atTable).toContain('data-overlap-count=');
    expect(atTable).not.toContain('data-overlap-count="0"');
    const away = buildTestEntityMarkup(registry, HOME_MAP_ID, { x: 60, y: 60, rotationDeg: 0, scale: 1 });
    expect(away).toContain('data-overlap-count="0"');
    // scale / rotation 非法值被 clamp 成合法轮廓，不出现 NaN / 零尺寸
    const clamped = testEntityShape({ x: 10, y: 10, rotationDeg: Number.NaN, scale: 0 });
    expect(clamped.points.every((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y))).toBe(true);
    expect(clamped.radius).toBeGreaterThan(0);
  });

  it('标记里座位 / 传送门是方框、approach 是圆，按 kind 区分并保留 data-anchor-kind', () => {
    const registry = buildHomeEntityRegistry({ defs: loadContent().furniture, placed: [], extendedHome: true });
    const markup = buildCollisionDebugSvgMarkup(registry, HOME_MAP_ID);
    expect(markup).toContain('data-anchor-id="home_chair_r#seat" data-anchor-kind="seat"');
    expect(markup).toMatch(/<rect[^>]*data-anchor-id="home_chair_r#seat"/);
    expect(markup).toMatch(/<circle[^>]*data-anchor-id="home_dining#front" data-anchor-kind="approach"/);
  });

  it('图层开关即时生效；没有模拟钩子时 Pause / Step 只冻结调试观察（observation），单步只放行一帧；测试实体与法线按需重画', () => {
    class FakeElement {
      attrs: Record<string, string> = {};
      children: FakeElement[] = [];
      isConnected = false;
      htmlWrites = 0;
      html = '';
      constructor(readonly tag: string) {}
      setAttribute(key: string, value: string): void {
        this.attrs[key] = String(value);
      }
      appendChild<T extends FakeElement>(child: T): T {
        this.children.push(child);
        child.isConnected = this.isConnected;
        return child;
      }
      remove(): void {
        this.isConnected = false;
      }
      set innerHTML(value: string) {
        this.html = value;
        this.htmlWrites += 1;
      }
      get innerHTML(): string {
        return this.html;
      }
    }
    vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new FakeElement(tag) });
    const content = loadContent();
    const coarse = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const nav = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    const table = registry.queryMapColliders(HOME_MAP_ID).find((c) => c.instanceId === 'home_dining')!;
    const center = table.shape.kind === 'circle' ? { x: table.shape.cx, y: table.shape.cy } : {
      x: table.shape.points.reduce((a, p) => a + p.x, 0) / table.shape.points.length,
      y: table.shape.points.reduce((a, p) => a + p.y, 0) / table.shape.points.length,
    };
    const svg = new FakeElement('svg');
    svg.isConnected = true;
    let pos: Vec2 = { x: 852, y: 316 };
    const layer = createCollisionDebugLayer(svg as unknown as SVGSVGElement, {
      registry,
      mapId: HOME_MAP_ID,
      footprint: PLAYER,
      nav,
      actorPos: () => pos,
      path: () => [],
    });
    layer.sync();
    const root = () => svg.children.filter((c) => c.attrs['data-layer'] === 'collision-debug' && c.isConnected).at(-1)!;
    const child = (cls: string) => root().children.find((c) => c.attrs.class === cls)!;
    expect(child('xw-collision-debug-footprint').attrs.transform).toBe('translate(852.0 316.0)');

    // 无 simulation 钩子：Pause 只冻结调试图层观察（场景模拟照常跑，坐标由外部改变），单步只放行下一次 sync
    layer.setPaused(true);
    expect(layer.getState().paused).toBe(true);
    expect(layer.getState().pauseScope).toBe('observation');
    const pausedHtml = root().children.find((c) => c.attrs.class === 'xw-collision-debug-paused')!.html;
    expect(pausedHtml).toContain('PAUSED');
    expect(pausedHtml).toContain('debug observation only');
    expect(pausedHtml).toContain('data-debug-pause-scope="observation"');
    pos = { x: 852, y: 300 };
    layer.sync();
    expect(child('xw-collision-debug-footprint').attrs.transform).toBe('translate(852.0 316.0)');
    layer.step();
    layer.sync();
    expect(child('xw-collision-debug-footprint').attrs.transform).toBe('translate(852.0 300.0)');
    pos = { x: 852, y: 290 };
    layer.sync();
    expect(child('xw-collision-debug-footprint').attrs.transform).toBe('translate(852.0 300.0)');
    layer.setPaused(false);
    layer.sync();
    expect(child('xw-collision-debug-footprint').attrs.transform).toBe('translate(852.0 290.0)');

    // 图层开关：关掉导航细格 / 标签，静态部分立刻重画，其它节点不丢
    layer.setOptions({ showNavGrid: false, showLabels: true });
    layer.sync();
    expect(layer.getState().options.showNavGrid).toBe(false);
    expect(child('xw-collision-debug-static').html).not.toContain('xw-collision-debug-cell');
    expect(child('xw-collision-debug-static').html).toContain('home_dining · dining_table');

    // 法线：把角色放到餐桌中心，出现接触法线与深度
    pos = { ...center };
    layer.sync();
    const normals = child('xw-collision-debug-normals');
    expect(normals.html).toContain('xw-collision-debug-contact');
    expect(normals.html).toContain('data-normal-x=');
    expect(normals.html).toContain('data-depth=');
    expect(normals.html).not.toContain('data-depth="0.0"');
    pos = { x: 60, y: 60 };
    layer.sync();
    expect(child('xw-collision-debug-normals').html).toBe('');

    // 测试实体：打开开关并移动 / 旋转 / 缩放，标注重叠数随之变化
    layer.setOptions({ showTestEntity: true });
    layer.setTestEntity({ x: center.x, y: center.y, rotationDeg: 30, scale: 1.25 });
    layer.sync();
    const test = child('xw-collision-debug-test');
    expect(test.html).toContain('data-test-entity="true"');
    expect(test.html).toContain('data-rotation="30"');
    expect(test.html).toContain('data-scale="1.25"');
    const hitAway = /data-overlap-count="(\d+)"/.exec(test.html)![1]!;
    expect(Number(hitAway)).toBeGreaterThan(0);
    layer.setTestEntity({ x: 60, y: 60, rotationDeg: 0, scale: 1 });
    layer.sync();
    expect(child('xw-collision-debug-test').html).toContain('data-overlap-count="0"');
    layer.setOptions({ showTestEntity: false });
    layer.sync();
    expect(root().children.some((c) => c.attrs.class === 'xw-collision-debug-test')).toBe(false);

    layer.dispose();
    expect(svg.children.filter((c) => c.isConnected)).toHaveLength(0);
  });

  it('有 simulation 钩子时 Pause / Step 暂停真实场景模拟并推进一帧模拟，与冻结观察区分', () => {
    class FakeElement {
      attrs: Record<string, string> = {};
      children: FakeElement[] = [];
      isConnected = false;
      htmlWrites = 0;
      html = '';
      constructor(readonly tag: string) {}
      setAttribute(key: string, value: string): void {
        this.attrs[key] = String(value);
      }
      appendChild<T extends FakeElement>(child: T): T {
        this.children.push(child);
        child.isConnected = this.isConnected;
        return child;
      }
      remove(): void {
        this.isConnected = false;
      }
      set innerHTML(value: string) {
        this.html = value;
        this.htmlWrites += 1;
      }
      get innerHTML(): string {
        return this.html;
      }
    }
    vi.stubGlobal('document', { createElementNS: (_ns: string, tag: string) => new FakeElement(tag) });
    const content = loadContent();
    const coarse = buildNavGrid(content.furniture, [], { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
    const registry = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    const nav = buildEntityNavGrid({ registry, mapId: HOME_MAP_ID, bounds: coarse, footprint: PLAYER });
    const svg = new FakeElement('svg');
    svg.isConnected = true;
    let pos: Vec2 = { x: 852, y: 316 };
    let simPaused = false;
    let simSteps = 0;
    const calls: string[] = [];
    const layer = createCollisionDebugLayer(svg as unknown as SVGSVGElement, {
      registry,
      mapId: HOME_MAP_ID,
      footprint: PLAYER,
      nav,
      actorPos: () => pos,
      path: () => [],
      simulation: {
        pause: () => {
          simPaused = true;
          calls.push('pause');
        },
        resume: () => {
          simPaused = false;
          calls.push('resume');
        },
        step: () => {
          simSteps += 1;
          calls.push('step');
          pos = { x: pos.x, y: pos.y - 10 };
        },
        isPaused: () => simPaused,
      },
    });
    layer.sync();
    const root = () => svg.children.filter((c) => c.attrs['data-layer'] === 'collision-debug' && c.isConnected).at(-1)!;
    const child = (cls: string) => root().children.find((c) => c.attrs.class === cls)!;
    const marker = () => child('xw-collision-debug-paused').html;
    expect(layer.getState().pauseScope).toBe('simulation');
    expect(child('xw-collision-debug-footprint').attrs.transform).toBe('translate(852.0 316.0)');

    // Pause：调用真实模拟暂停钩子，状态 / 标记明确是 simulation（不是只冻结观察）
    layer.setPaused(true);
    expect(simPaused).toBe(true);
    expect(calls).toEqual(['pause']);
    expect(layer.getState()).toMatchObject({ paused: true, pauseScope: 'simulation' });
    expect(marker()).toContain('PAUSED');
    expect(marker()).toContain('simulation frozen');
    expect(marker()).toContain('data-debug-pause-scope="simulation"');
    expect(marker()).not.toContain('debug observation only');

    // 暂停期间即使外部改了状态，sync 也不会推进（等真实模拟单步 tick 才更新）
    pos = { x: 852, y: 300 };
    layer.sync();
    expect(child('xw-collision-debug-footprint').attrs.transform).toBe('translate(852.0 316.0)');
    pos = { x: 852, y: 316 };

    // Step：请求一帧真实模拟；钩子推进场景后，下一次 sync（真实 tick 内）画出新位置并记一步
    layer.step();
    expect(simSteps).toBe(1);
    expect(calls).toEqual(['pause', 'step']);
    layer.sync();
    expect(child('xw-collision-debug-footprint').attrs.transform).toBe('translate(852.0 306.0)');
    expect(marker()).toContain('step 1');
    // 没有新 step 时下一个 sync 仍然冻结
    pos = { x: 852, y: 290 };
    layer.sync();
    expect(child('xw-collision-debug-footprint').attrs.transform).toBe('translate(852.0 306.0)');

    // Resume：恢复真实模拟，正常 sync 更新
    layer.setPaused(false);
    expect(simPaused).toBe(false);
    expect(calls).toEqual(['pause', 'step', 'resume']);
    expect(marker()).toBe('');
    layer.sync();
    expect(child('xw-collision-debug-footprint').attrs.transform).toBe('translate(852.0 290.0)');

    layer.dispose();
    expect(svg.children.filter((c) => c.isConnected)).toHaveLength(0);
  });
});

describe('57 号：RoomSimulation 用注册表 + 细格 + 扫掠', () => {
  function stubDomGlobals(): void {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', { documentElement: { dataset: {} } });
  }
  afterEach(() => vi.unstubAllGlobals());
  const FRAME = 16;

  function makeSim(start: Vec2) {
    const content = loadContent();
    const scope = new SceneScope();
    const bubbles: Vec2[] = [];
    const sim = new RoomSimulation(
      scope,
      content.furniture,
      [],
      true,
      { onBubble: () => undefined, onBubblePop: () => undefined, onBallKick: () => undefined, onUnreachable: (pt) => bubbles.push(pt) },
      true,
      { point: start, petPoint: { x: 632, y: 204 }, facing: 'up', zoneId: 'kitchen' },
    );
    const step = (dtMs: number): void => (sim as unknown as { tick(dtMs: number): void }).tick(dtMs);
    const walk = (frames: number): void => {
      for (let i = 0; i < frames; i++) step(FRAME);
    };
    return { sim, scope, content, bubbles, step, walk };
  }

  it('点餐桌左半侧下面的空地：主角走过去停在桌腿外，不进桌子', () => {
    stubDomGlobals();
    const { sim, scope, step } = makeSim({ x: 996, y: 316 });
    try {
      expect(sim.entityGeometry.queryMapColliders(HOME_MAP_ID).some((c) => c.instanceId === 'home_dining')).toBe(true);
      const arrivals: Vec2[] = [];
      expect(sim.walkPlayerToPoint({ x: 996, y: 290 }, 996, () => arrivals.push(sim.getPlayerPose()))).toBe('walking');
      let frames = 0;
      for (; frames < 200 && sim.getPlayerWalkStatus().walking; frames++) step(FRAME);
      const end = sim.getPlayerPose();
      expect(frames).toBeLessThan(120);
      expect(arrivals).toHaveLength(1);
      expect(end.y).toBeGreaterThanOrEqual(STOP_Y);
      expect(end.x).toBeCloseTo(996, 0);
      // 从起点真的朝桌子走了过去（走了 15 单位以上），而不是原地不动
      expect(316 - end.y).toBeGreaterThanOrEqual(15);
    } finally {
      sim.dispose();
      scope.dispose();
    }
  });

  it('牵手拖拽也过不了家具：往上拖被餐桌挡在桌腿外，往左上拖被冰箱挡住', () => {
    stubDomGlobals();
    const { sim, scope, walk } = makeSim({ x: 996, y: 316 });
    try {
      sim.startHandHold({ x: 996, y: 200 });
      walk(120);
      const atTable = sim.getPlayerPose();
      expect(atTable.y).toBeGreaterThanOrEqual(STOP_Y);
      expect(Math.abs(atTable.x - 996)).toBeLessThan(2);
      // 沿桌前通道绕到左椅外（x=905，避开左餐椅 x=926..958），再直向上拖过冰箱底部（x=897.5..946.5, y=150..174）。
      sim.updateHandHold({ x: 905, y: 316 });
      walk(150);
      sim.updateHandHold({ x: 905, y: 150 });
      walk(400);
      const atFridge = sim.getPlayerPose();
      expect(atFridge.y).toBeGreaterThanOrEqual(174 + PLAYER.radius - 0.2);
      expect(atFridge.y).toBeLessThan(200);
      expect(atFridge.x).toBeLessThan(946.5);
      sim.updateHandHold({ x: 905, y: 340 });
      walk(400);
      expect(sim.getPlayerPose().y).toBeGreaterThan(300);
      sim.endHandHold();
    } finally {
      sim.dispose();
      scope.dispose();
    }
  });

  it('syncRoom：布局没变什么都不重建；家具挪到主角脚下时回到最近的合法脚点', () => {
    stubDomGlobals();
    const { sim, scope, content } = makeSim({ x: 632, y: 204 });
    try {
      const registry = sim.entityGeometry;
      const nav = sim.entityNavGrid;
      const revision = registry.geometryRevision(HOME_MAP_ID);
      sim.syncRoom(content.furniture, [], true);
      expect(sim.entityGeometry).toBe(registry);
      expect(sim.entityNavGrid).toBe(nav);
      expect(registry.geometryRevision(HOME_MAP_ID)).toBe(revision);

      const sofa = makePlaced('f_sofa_moved_in', 'sofa', 14, 2);
      expect(content.furniture.get('sofa')?.w).toBe(3);
      sim.syncRoom(content.furniture, [sofa], true);
      expect(sim.entityGeometry).not.toBe(registry);
      expect(sim.entityGeometry.getResolved('f_sofa_moved_in')?.colliders[0].aabb).toMatchObject({ minX: 565, minY: 207, maxX: 675, maxY: 238 });
      const pose = sim.getPlayerPose();
      expect(canOccupy(pose, PLAYER, sim.entityGeometry.queryMapColliders(HOME_MAP_ID)), '主角不再压着沙发').toBe(true);
      expect(Math.hypot(pose.x - 632, pose.y - 204)).toBeLessThan(40);
      // 57 号 Lane C：细格是按新注册表重建的（挡住挪进来的沙发那一格，版本比旧细格新）。自动门门叶的开合状态也记在注册表版本里
      // （每开关一次门 +2），门在拓扑上是条件边、细格从不把门叶算进去，所以细格记的版本可以略小于注册表的当前版本
      expect(sim.entityNavGrid.geometryRevision).toBeGreaterThan(nav.geometryRevision);
      expect(sim.entityNavGrid.isInflatedBlocked({ x: 620, y: 220 }), '挪进来的沙发所在格在一级细格里是挡住的').toBe(true);
      // 主角的精确碰撞对着新注册表：从新位置起步不会带着重叠
      sim.syncRoom(content.furniture, [sofa], true);
      expect(sim.getPlayerPose()).toEqual(pose);
    } finally {
      sim.dispose();
      scope.dispose();
    }
  });
});
