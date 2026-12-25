import type { Content } from '../content';
import type { SaveData, PlacedFurniture, FurnitureDef } from '../types';
import { homeStarterFurniture, welcomeFurniture } from '../save/default';
import {
  cellToPixel,
  clampFloorPoint,
  findNearestWalkableCell,
  findPathDetailed,
  isCellWalkable,
  isPixelPassable,
  pixelToCell,
  type NavGrid,
  type Vec2,
} from './roomNav';
import { canOccupy } from '../scene/navigation/collision';
import { CELL, COLS, FLOOR_ROWS, HOME_MIN_COL, HOME_TOTAL_COLS, HOME_MAX_COL, HOME_KEEP_CLEAR, canPlace, zoneBounds, WALL_ROWS, sizeOf, type HomeZoneId } from './room';
import type { EntityGeometryRegistry } from '../scene/entityRegistry';
import { HOME_COARSE_GRID_FOOTPRINT, HOME_DOOR_GROUP, HOME_MAP_ID, buildHomeEntityRegistry } from '../scene/home/homeEntities';
import { rasterizeEntityColliders, type EntityNavGrid } from '../scene/navigation/entityNav';

// ───────────────────── 57 号 M3-home：由实体注册表派生的小屋布局格与家具接近点 ─────────────────────
// 这几个函数要读 roomNav / entityNav，而 core/room.ts 为了让 canPlace 读实体摆放占地会 import homeEntities，
// 所以它们不能放在 homeEntities.ts 里（那是循环依赖：roomNav 在模块顶层读 room.ts 的 ROOM_W）。

/**
 * 小屋的 40 单位布局格，由实体注册表派生（57 号 M3-home「格从注册表来」，不再逐格查 BUILT_IN_HOME_FOOTPRINTS）：
 * - 一格被挡，当且仅当它的站立点（cellToPixel 给宠物 / 主角的那一点：格心 x、格内偏下 0.68 格的 y）落在某个 solid 碰撞体
 *   向外膨胀一个人形身位（11）的范围里（rasterizeEntityColliders，和主角的导航细格同一套规则）：格位矩形的设施 / 家具和以前的
 *   buildNavGrid 逐格一样；校准过的餐桌 / 餐椅、树干圆、泳池八边形、许愿池椭圆、长椅座面按真实形状挡——
 *   粗格说能走的格子，人和小伙伴就真的能站在它的站立点上；
 * - 地毯、墙面家具、门槛、灯、垫子是 none（没有碰撞体），永远不挡通路；
 * - 门叶不算：门在拓扑上一直是可走的条件边（50 号 §5），走到等待点才真的等它开；
 * - 列数、起点、地板范围、occupant 的写法和 buildNavGrid 一致：这是 RoomSimulation 的布局格（摆放 / 表面 / 宠物 / 存档都读它）。
 */
export function buildHomeNavGrid(registry: EntityGeometryRegistry, bounds?: { readonly minCol: number; readonly cols: number }): NavGrid {
  const originCol = bounds?.minCol ?? 0;
  const cols = bounds?.cols ?? COLS;
  const colliders = registry.queryMapColliders(HOME_MAP_ID).filter((c) => c.group !== HOME_DOOR_GROUP);
  // 站立点相对格心的纵向偏移：直接问 cellToPixel（室内网格 0.68 格），把采样点从格心挪到站立点上
  const standOffset = cellToPixel(0, 0, { cols, rows: FLOOR_ROWS, originCol, walkable: [], occupant: [] }).y - (WALL_ROWS * CELL + CELL / 2);
  const raster = rasterizeEntityColliders({
    colliders,
    originX: originCol * CELL,
    originY: WALL_ROWS * CELL + standOffset,
    cols,
    rows: FLOOR_ROWS,
    cellSize: CELL,
    radius: HOME_COARSE_GRID_FOOTPRINT.radius,
    layer: HOME_COARSE_GRID_FOOTPRINT.layer,
  });
  return { cols, rows: FLOOR_ROWS, originCol, walkable: raster.walkable, occupant: raster.occupant };
}

/**
 * 一件家具旁边最自然的停靠点，从它在注册表里的锚点来（57 号 M1-3.1.6：站位读实体局部几何）：
 * - 地毯：走上去（中心那一格）；
 * - 墙面家具：站在它正下方的地板第 0 行；
 * - 地面家具：按「正前 → 左 → 右 → 身后」的顺序找第一个落点可走的接近锚点（背向镜头的沙发座面朝上，先身后）；
 *   四周全被围住时退回离正前方最近的可行走格（和 roomNav.findFurnitureApproach 同一条兜底）。
 * faceX 是家具正面的中心 x（到达后转身面向它）。
 */
export function homeFurnitureApproach(
  registry: EntityGeometryRegistry,
  grid: NavGrid,
  defs: Map<string, FurnitureDef>,
  p: PlacedFurniture,
  fromPx?: Vec2,
): { point: Vec2; faceX: number } | null {
  const def = defs.get(p.furnitureId);
  if (!def) return null;
  const resolved = registry.getResolved(p.instanceId);
  if (!resolved) return null;
  const { w, h } = sizeOf(def, p.rotation);
  const faceX = p.x * CELL + (w * CELL) / 2;
  const anchorCell = (id: string) => {
    const a = resolved.anchors.find((x) => x.id === id);
    return a ? pixelToCell(a.point.x, a.point.y, grid) : null;
  };
  const standAt = (cell: { c: number; r: number } | null): { point: Vec2; faceX: number } | null => {
    if (!cell) return null;
    const walkable = isCellWalkable(grid, cell.c, cell.r) ? cell : findNearestWalkableCell(grid, cell);
    return walkable ? { point: cellToPixel(walkable.c, walkable.r, grid), faceX } : null;
  };
  if (!def.wall && def.layer === 'rug') return standAt(anchorCell('approach'));
  if (def.wall) {
    const a = resolved.anchors.find((x) => x.id === 'approach');
    const c = a ? pixelToCell(a.point.x, a.point.y, grid).c : Math.min(grid.cols - 1, Math.max(0, p.x - grid.originCol + Math.floor(w / 2)));
    return standAt({ c, r: 0 });
  }
  const baseC = p.x - grid.originCol;
  /**
   * 锚点落点所在的那一条边上的全部格子（和 roomNav.findFurnitureApproach 枚举的一样）：镜像过的家具左右锚点会互换，
   * 所以边从锚点解析出来的世界落点反推，不按锚点 id 猜
   */
  const sideCells = (probe: { c: number; r: number }): { c: number; r: number }[] => {
    const row = Array.from({ length: w }, (_, i) => ({ c: baseC + i, r: probe.r }));
    const col = Array.from({ length: h }, (_, i) => ({ c: probe.c, r: p.y + i }));
    if (probe.r >= p.y + h) return row;
    if (probe.r <= p.y - 1) return row;
    if (probe.c <= baseC - 1) return col;
    return col;
  };
  /** 这条边上可走的格子里离 fromPx 最近的那一个（不给 fromPx = 正中间那一个），和 findFurnitureApproach 的挑法一致 */
  const pickOnSide = (probe: { c: number; r: number }): { c: number; r: number } | null => {
    const walkable = sideCells(probe).filter((cell) => isCellWalkable(grid, cell.c, cell.r));
    if (!walkable.length) return null;
    if (!fromPx) return walkable[Math.floor(walkable.length / 2)]!;
    return walkable.reduce((best, cell) => {
      const b = cellToPixel(best.c, best.r, grid);
      const t = cellToPixel(cell.c, cell.r, grid);
      return Math.hypot(t.x - fromPx.x, t.y - fromPx.y) < Math.hypot(b.x - fromPx.x, b.y - fromPx.y) ? cell : best;
    }, walkable[0]!);
  };
  const backFirst = def.id === 'sofa' && p.rotation === 3;
  const order = backFirst ? ['approach_back', 'approach_left', 'approach_right', 'approach'] : ['approach', 'approach_left', 'approach_right', 'approach_back'];
  for (const id of order) {
    const probe = anchorCell(id);
    if (!probe) continue;
    const chosen = pickOnSide(probe);
    if (chosen) return { point: cellToPixel(chosen.c, chosen.r, grid), faceX };
  }
  return standAt(anchorCell(order[0]!));
}

/**
 * 「和参考点在同一片可走区域」的判定（57 号 §4-4「可达 / 同区优先」）：导航细格一级膨胀格的连通分量编号相同，
 * 参考点自己落在被挡的格里时取离它最近的可走格的编号。给 resolveReachableFootpoint 的 sameRegion 用。
 */
export function homeSameRegion(nav: Pick<EntityNavGrid, 'inflated' | 'reachability'>, reference: Vec2): (pt: Vec2) => boolean {
  const grid = nav.inflated;
  const labelOf = (pt: Vec2): number => {
    let cell = pixelToCell(pt.x, pt.y, grid);
    if (!isCellWalkable(grid, cell.c, cell.r)) cell = findNearestWalkableCell(grid, cell) ?? cell;
    return nav.reachability[cell.r * grid.cols + cell.c] ?? 0;
  };
  const ref = labelOf(reference);
  return (pt: Vec2) => {
    const label = labelOf(pt);
    return ref === 0 || label === 0 ? true : label === ref;
  };
}

/**
 * 墙面窗 / 内建设施的一组几何候选站位锚点 → 实体导航细格的合法近邻主站位与备选站位（纯函数，不寻路）：
 * - 锚点在一级膨胀细格可走格内且通过 canOccupy 时保留原锚点，否则退到所在可走格心再复核碰撞；
 * - 优先取与 from 同属一个一级膨胀连通分量的站位（gridFor 走一级），避免目标格落在一级阻挡格导致接近降级到
 *   贴家具边的二级细缝（如卧室镜子与台灯之间的窄缝）；
 * - 实际 A* 寻路、到达容差与取消 / 不可达结算仍全部交给 walkPlayerToPoint 与 InteractionLifecycle。
 */
export function resolveHomeApproachStands(
  registry: EntityGeometryRegistry,
  nav: EntityNavGrid,
  anchors: readonly Vec2[],
  from: Vec2,
): { stand: Vec2; alternates: Vec2[] } {
  const fallback = anchors[0] ?? { x: 0, y: WALL_ROWS * CELL + CELL * 0.68 };
  if (!anchors.length) return { stand: fallback, alternates: [] };
  const inflated = nav.inflated;
  const colliders = registry.queryMapColliders(HOME_MAP_ID, undefined, { includeDynamicObstacles: false });
  const standable: Vec2[] = [];
  const seen = new Set<string>();
  const push = (pt: Vec2): void => {
    if (!canOccupy(pt, HOME_COARSE_GRID_FOOTPRINT, colliders)) return;
    const key = `${Math.round(pt.x * 10)},${Math.round(pt.y * 10)}`;
    if (seen.has(key)) return;
    seen.add(key);
    standable.push({ x: pt.x, y: pt.y });
  };
  for (const anchor of anchors) {
    const pt = clampFloorPoint(anchor, inflated);
    if (isPixelPassable(inflated, pt.x, pt.y) && canOccupy(pt, HOME_COARSE_GRID_FOOTPRINT, colliders)) {
      push(pt);
      continue;
    }
    const cell = pixelToCell(pt.x, pt.y, inflated);
    if (isCellWalkable(inflated, cell.c, cell.r)) push(cellToPixel(cell.c, cell.r, inflated));
  }
  if (!standable.length) return { stand: fallback, alternates: [] };
  const connected = standable.filter((pt) => nav.gridFor(from, pt) === inflated);
  const connectedSet = new Set(connected);
  const ordered = connected.length ? [...connected, ...standable.filter((pt) => !connectedSet.has(pt))] : standable;
  return { stand: ordered[0]!, alternates: ordered.slice(1) };
}

export const HOME_LAYOUT_VERSION = 'home-starter-v4';
type Seed = [string, string, number, number, HomeZoneId?, number?];
const common: Seed[] = [
  ['welcome_clock', 'clock', 12, -2],
  ['starter_living_art', 'painting', 1, -2],
  ['starter_bedroom_art', 'painting', 28, -2, 'kitchen'],
  ['f_rug', 'rug', 1, 2],
  ['welcome_sofa', 'sofa', 1, 4, 'living', 3],
  ['starter_tv_console', 'tv_console', 1, 0],
  ['f_table', 'table', 1, 2],
  ['starter_floor_lamp', 'floor_lamp', 0, 0],
  ['welcome_bookshelf', 'bookshelf', 6, 0],
  ['welcome_plant', 'plant', 16, 0, 'entryway'],
  ['welcome_teddy', 'teddy', 7, 4],
  ['welcome_cloud_chair', 'cloud_chair', 6, 2],
  ['starter_bedroom_vanity', 'vanity', -2, 0, 'bedroom'],
  ['starter_bedroom_stool', 'vanity_stool', -2, 1, 'bedroom'],
  ['f_lamp', 'lamp', -3, 0, 'bedroom'],
  ['starter_paw_bowl', 'paw_bowl', 12, 0],
  ['starter_pet_fountain', 'pet_fountain', 13, 0],
];
const bed: Seed = ['welcome_petbed', 'petbed', 9, 3];
const pets: Record<string, Seed[]> = {
  cat: [['starter_cat_tree', 'cat_tree', 9, 0], bed, ['starter_yarn', 'yarn_basket', 12, 2]],
  dog: [['starter_dog_cushion', 'dog_cushion', 9, 3], ['starter_dog_toys', 'dog_toy_basket', 9, 0]],
  rabbit: [['starter_bunny_slide', 'bunny_slide', 9, 0], ['starter_tunnel', 'toy_tunnel', 9, 3], ['welcome_petbed', 'petbed', 12, 2]],
  duck: [['starter_duck_nest', 'duck_nest', 9, 3], ['starter_duck_tub', 'pet_tub', 9, 0]],
};

export const FIRST_HOME_POINTS = { point: { x: 220, y: 308 }, petPoint: { x: 500, y: 340 } };

type LayoutIssue = 'clearance' | 'unknown_def' | 'duplicate_instance' | 'wrong_zone' | 'overlap' | 'keep_clear' | 'unreachable' | 'missing_required';

export function validateHomeStarterLayout(content: Content, placed: PlacedFurniture[], petKind?: string) {
  const errors: { code: LayoutIssue; instanceId: string }[] = [];
  const seen = new Set<string>();
  const bounds = { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL };
  // 57 号：布局格和接近点都从实体注册表来（和新房间 RoomSimulation 用的是同一条派生）
  const registry = buildHomeEntityRegistry({ defs: content.furniture, placed, extendedHome: true });
  const grid = buildHomeNavGrid(registry, { minCol: HOME_MIN_COL, cols: HOME_TOTAL_COLS });
  for (const [instanceId, pt] of Object.entries(FIRST_HOME_POINTS)) {
    if (!isPixelPassable(grid, pt.x, pt.y)) errors.push({ code: 'unreachable', instanceId });
  }
  const clear = (x: number, y: number, instanceId: string) => {
    if (!isPixelPassable(grid, (x + .5) * CELL, (WALL_ROWS + y + .5) * CELL)) {
      errors.push({ code: 'clearance', instanceId });
    }
  };
  for (let y = 0; y < FLOOR_ROWS; y++) { clear(5, y, 'aisle'); clear(8, y, 'aisle'); }
  clear(4, 0, 'window');
  const pet = FIRST_HOME_POINTS.petPoint;
  const row = Math.floor(pet.y / CELL) - WALL_ROWS;
  const col = Math.floor(pet.x / CELL);
  for (let y = Math.max(0, row - 1); y <= Math.min(FLOOR_ROWS - 1, row + 1); y++) {
    for (let x = col - 1; x <= col + 1; x++) clear(x, y, 'petPoint');
  }
  for (const p of placed) {
    if (p.furnitureId === 'toy_tunnel') {
      clear(p.x - 1, p.y, p.instanceId);
      clear(p.x + 2, p.y, p.instanceId);
    }
    const { instanceId } = p;
    if (seen.has(instanceId)) errors.push({ code: 'duplicate_instance', instanceId });
    seen.add(instanceId);
    const def = content.furniture.get(p.furnitureId);
    if (!def) {
      errors.push({ code: 'unknown_def', instanceId });
      continue;
    }
    if (!canPlace(content.furniture, placed, def, p.x, p.y, p.rotation, instanceId, bounds)) {
      const clear = HOME_KEEP_CLEAR.some(r => p.x < r.maxX && p.x + def.w > r.minX && p.y < r.maxY && p.y + def.h > r.minY);
      errors.push({ code: clear ? 'keep_clear' : 'overlap', instanceId });
    }
    if (def.wall || def.layer === 'rug') continue;
    const target = homeFurnitureApproach(registry, grid, content.furniture, p, FIRST_HOME_POINTS.point);
    if (!target || findPathDetailed(grid, FIRST_HOME_POINTS.point, target.point).status === 'unreachable') {
      errors.push({ code: 'unreachable', instanceId });
    }
  }
  if (petKind) for (const [instanceId, id, , , zone = 'living'] of [...common, ...pets[petKind]]) {
    const p = placed.find(f => f.instanceId === instanceId && f.furnitureId === id);
    const { minCol, maxCol } = zoneBounds(zone);
    if (!p) errors.push({ code: 'missing_required', instanceId });
    else if (p.x < minCol || p.x + (content.furniture.get(id)?.w ?? 1) > maxCol) errors.push({ code: 'wrong_zone', instanceId });
  }
  return errors;
}

// Content is immutable after loading. Never share mutable furniture state between saves.
const templates = new WeakMap<Content, Map<string, PlacedFurniture[]>>();

export function buildHomeStarterLayout(content: Content, petKind: string, now: number) {
  const inventory = [...homeStarterFurniture(), ...welcomeFurniture()];
  const placed: PlacedFurniture[] = [];
  const kind = content.petDef(petKind)?.id ?? content.raw.scenes.pets[0].id;
  const cached = templates.get(content)?.get(kind);
  if (cached) {
    for (const p of cached) {
      if (!inventory.some(f => f.instanceId === p.instanceId)) inventory.push({ instanceId: p.instanceId, furnitureId: p.furnitureId });
      placed.push({ ...p, state: {}, placedAt: now + placed.length });
    }
    return { inventory, placed, diagnostics: [], version: HOME_LAYOUT_VERSION };
  }
  for (const [instanceId, furnitureId, x, y, zone = 'living', seedRot] of [...common, ...pets[kind]]) {
    const def = content.furniture.get(furnitureId);
    if (!def) throw new Error('unknown_def ' + furnitureId);
    const rotation = seedRot ?? (furnitureId === 'sofa' ? 3 : 0);
    const bounds = zoneBounds(zone);
    const fits = (a: number, b: number) => canPlace(content.furniture, placed, def, a, b, rotation, undefined, bounds);
    if (!fits(x, y)) throw new Error('invalid starter position ' + instanceId);
    if (!inventory.some(f => f.instanceId === instanceId)) inventory.push({ instanceId, furnitureId });
    placed.push({ instanceId, furnitureId, x, y, rotation, z: 0, state: {}, placedAt: now + placed.length });
  }
  const diagnostics = validateHomeStarterLayout(content, placed, kind);
  if (diagnostics.length) throw new Error(JSON.stringify(diagnostics));
  if (!templates.has(content)) templates.set(content, new Map());
  templates.get(content)!.set(kind, placed.map(p => ({ ...p, state: {} })));
  return { inventory, placed, diagnostics, version: HOME_LAYOUT_VERSION };
}

/** Only reuse instances available at home. Never borrow from another room. */
export function recommendHome(content: Content, save: SaveData) {
  const home = save.rooms.find(r => r.roomId === save.profile.characterId + ':home')!;
  const used = new Set(save.rooms.filter(r => r !== home).flatMap(r => r.furniture.map(p => p.instanceId)));
  const missing: string[] = [];
  const placed: PlacedFurniture[] = [];
  for (const slot of buildHomeStarterLayout(content, save.pet.kind, save.profile.createdAt).placed) {
    const matches = save.inventory.furniture.filter(f => !used.has(f.instanceId) && f.furnitureId === slot.furnitureId);
    const owned = matches.find(f => f.instanceId === slot.instanceId) ?? matches[0];
    if (!owned) {
      missing.push(slot.furnitureId);
      continue;
    }
    used.add(owned.instanceId);
    const prev = home.furniture.find(p => p.instanceId === owned.instanceId);
    placed.push({ ...slot, instanceId: owned.instanceId, state: prev?.state ?? {}, placedAt: prev?.placedAt ?? slot.placedAt });
  }
  return { placed, missing, stored: home.furniture.filter(p => !used.has(p.instanceId)) };
}
