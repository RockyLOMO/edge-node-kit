/**
 * 统一实体摆放体积与非重叠校验（纯逻辑，零 DOM / 存储依赖）。
 *
 * - 复用 entityGeometry.computeWorldShapeAabb 与 collision.overlaps，不另写 SAT / AABB 实现；
 * - 所有房间 / 地图审计与摆放入口共用同一套「活跃地面实体占地形状」与「体积相交」判定；
 * - 小物品自由摆放门槛（SMALL_PLACEABLE_LIMITS / isSmallPlaceableVolume）也收口在这里，避免各模块写死尺寸阈值。
 */
import type { WorldBounds } from '../contracts';
import type { EntityGeometryRegistry } from '../entityRegistry';
import { COLLISION_EPS, overlaps } from './collision';
import { computeWorldShapeAabb, type ResolvedEntityGeometry, type ResolvedWorldShape } from './entityGeometry';

export type FootprintBounds = WorldBounds;

/** 小物品自由摆放体积上限：长 ≤ 36、深 ≤ 22、占地面积 ≤ 660（玩具熊 / 白兔 / 积木 / 皮球等） */
export const SMALL_PLACEABLE_LIMITS = {
  maxWidth: 36,
  maxDepth: 22,
  maxArea: 660,
} as const;

/** 单个世界形状的外接包围盒（直接委托 entityGeometry.computeWorldShapeAabb） */
export function shapeBounds(shape: ResolvedWorldShape): FootprintBounds {
  return computeWorldShapeAabb(shape);
}

/** 一组世界形状合并后的外接包围盒；空集合返回 null */
/** 世界形状不可变：按对象身份缓存 AABB，避免 shapesIntersect 嵌套循环反复扫描多边形顶点 */
const shapeAabbCache = new WeakMap<ResolvedWorldShape, FootprintBounds>();
function cachedShapeAabb(s: ResolvedWorldShape): FootprintBounds {
  let b = shapeAabbCache.get(s);
  if (!b) {
    b = computeWorldShapeAabb(s);
    shapeAabbCache.set(s, b);
  }
  return b;
}

export function shapesBounds(shapes: readonly ResolvedWorldShape[]): FootprintBounds | null {
  if (shapes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of shapes) {
    const b = cachedShapeAabb(s);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  return { minX, minY, maxX, maxY };
}

/** 按占地体积判断是否属于可在家中任意合法表面自由摆放的小物品 */
export function isSmallPlaceableVolume(size: { readonly width: number; readonly depth: number }): boolean {
  const { width, depth } = size;
  if (!Number.isFinite(width) || !Number.isFinite(depth) || width <= 0 || depth <= 0) return false;
  return (
    width <= SMALL_PLACEABLE_LIMITS.maxWidth &&
    depth <= SMALL_PLACEABLE_LIMITS.maxDepth &&
    width * depth <= SMALL_PLACEABLE_LIMITS.maxArea
  );
}

/** 实体的有效摆放占地形状：优先取显式 placement，缺失时退回活跃 solid 碰撞体形状 */
export function entityPlacementShapes(resolved: ResolvedEntityGeometry): readonly ResolvedWorldShape[] {
  if (resolved.placement.length > 0) return resolved.placement;
  return resolved.colliders.filter((c) => c.mode === 'solid').map((c) => c.shape);
}

/** 两组世界形状是否存在超过 eps 的真实面积重叠（相切 / 贴边不算重叠） */
export function shapesIntersect(
  a: readonly ResolvedWorldShape[],
  b: readonly ResolvedWorldShape[],
  eps = COLLISION_EPS,
): boolean {
  if (a.length === 0 || b.length === 0) return false;
  for (const sa of a) {
    const ba = cachedShapeAabb(sa);
    for (const sb of b) {
      const bb = cachedShapeAabb(sb);
      if (ba.maxX - eps <= bb.minX || bb.maxX - eps <= ba.minX || ba.maxY - eps <= bb.minY || bb.maxY - eps <= ba.minY) {
        continue;
      }
      if (overlaps(sa, sb, eps)) return true;
    }
  }
  return false;
}

export interface EntityPlacementOverlap {
  readonly a: string;
  readonly b: string;
  readonly aBounds: FootprintBounds;
  readonly bBounds: FootprintBounds;
}

interface FloorVolumeEntry {
  readonly id: string;
  readonly shapes: readonly ResolvedWorldShape[];
  readonly bounds: FootprintBounds;
}

function collectFloorSolidVolumes(registry: EntityGeometryRegistry, mapId: string): FloorVolumeEntry[] {
  const out: FloorVolumeEntry[] = [];
  for (const inst of registry.listInstances(mapId)) {
    const resolved = registry.getResolved(inst.instanceId);
    if (!resolved || resolved.location !== 'floor') continue;
    // 只核对真正占据地面的实心实体（地毯 / 墙挂 / 门槛 / 灯杆 / 小件都是 none 或无 solid 部件）
    if (!resolved.colliders.some((c) => c.mode === 'solid')) continue;
    const shapes = entityPlacementShapes(resolved);
    const bounds = shapesBounds(shapes);
    if (!bounds) continue;
    out.push({ id: resolved.instanceId, shapes, bounds });
  }
  return out;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

/** 扫描地图上所有活跃地面实心实体，找出摆放体积相互重叠的成对实例 */
export function findEntityPlacementOverlaps(
  registry: EntityGeometryRegistry,
  mapId: string,
  opts: {
    readonly eps?: number;
    readonly ignorePairs?: readonly (readonly [string, string])[];
  } = {},
): EntityPlacementOverlap[] {
  const eps = opts.eps ?? COLLISION_EPS;
  const ignored = new Set<string>((opts.ignorePairs ?? []).map(([a, b]) => pairKey(a, b)));
  const entries = collectFloorSolidVolumes(registry, mapId);
  const out: EntityPlacementOverlap[] = [];
  for (let i = 0; i < entries.length; i++) {
    const ea = entries[i]!;
    for (let j = i + 1; j < entries.length; j++) {
      const eb = entries[j]!;
      if (ignored.has(pairKey(ea.id, eb.id))) continue;
      if (
        ea.bounds.maxX - eps <= eb.bounds.minX ||
        eb.bounds.maxX - eps <= ea.bounds.minX ||
        ea.bounds.maxY - eps <= eb.bounds.minY ||
        eb.bounds.maxY - eps <= ea.bounds.minY
      ) {
        continue;
      }
      if (!shapesIntersect(ea.shapes, eb.shapes, eps)) continue;
      out.push({ a: ea.id, b: eb.id, aBounds: ea.bounds, bBounds: eb.bounds });
    }
  }
  return out;
}

/** 判定一组候选摆放形状是否与地图上任何活跃地面实心实体（可排除指定实例）重叠 */
export function canPlaceEntityGeometry(
  registry: EntityGeometryRegistry,
  mapId: string,
  shapes: readonly ResolvedWorldShape[],
  opts: {
    readonly ignoreIds?: ReadonlySet<string>;
    readonly eps?: number;
  } = {},
): boolean {
  const eps = opts.eps ?? COLLISION_EPS;
  const candBounds = shapesBounds(shapes);
  if (!candBounds) return true;
  for (const entry of collectFloorSolidVolumes(registry, mapId)) {
    if (opts.ignoreIds?.has(entry.id)) continue;
    if (
      candBounds.maxX - eps <= entry.bounds.minX ||
      entry.bounds.maxX - eps <= candBounds.minX ||
      candBounds.maxY - eps <= entry.bounds.minY ||
      entry.bounds.maxY - eps <= candBounds.minY
    ) {
      continue;
    }
    if (shapesIntersect(shapes, entry.shapes, eps)) return false;
  }
  return true;
}
