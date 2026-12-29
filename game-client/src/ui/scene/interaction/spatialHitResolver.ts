/**
 * 76 号 §3.1.3：纯数学空间拾取器（SpatialHitResolver）。
 *
 * - 世界几何唯一真源是 `EntityGeometryRegistry`（`SceneRuntime.geometry.registry`）：
 *   直接读取 `listInstances` / `getResolved` 的精确圆/凸多边形碰撞体、placement 与 bounds；
 * - 内部以 `SpatialGrid` 加速 AABB 候选查询，并按 `geometryRevision(mapId)` 版本号增量失效
 *   （角色走动不改静态版本号，拖家具 / 镜头平移零全表扫描、零 `document.elementsFromPoint`）；
 * - 额外支持纯数值临时热区（例如拖拽预览中的临时放置面）注册到独立网格，提供 `queryPoint` / `queryRect`。
 */
import type { Vec2 } from '../../../core/home/roomNav';
import type { WorldBounds } from '../../../core/scene/contracts';
import type { EntityGeometryRegistry } from '../../../core/scene/entityRegistry';
import { SpatialGrid } from '../navigation/spatialGrid';

export interface SpatialRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SpatialHitOptions {
  readonly excludeIds?: ReadonlySet<string>;
  readonly maxRadius?: number;
  readonly minPriority?: number;
}

export interface SpatialHitResult {
  readonly id: string;
  readonly kind: 'entity' | 'region' | 'anchor';
  readonly point: Vec2;
  readonly distance: number;
  readonly bounds: SpatialRect;
}

export interface SpatialRegion {
  readonly id: string;
  readonly bounds: SpatialRect;
  readonly priority?: number;
  readonly tag?: string;
}

function rectOfWorldBounds(b: WorldBounds): SpatialRect {
  return { x: b.minX, y: b.minY, width: Math.max(0, b.maxX - b.minX), height: Math.max(0, b.maxY - b.minY) };
}

function toBox(r: SpatialRect): { minX: number; minY: number; maxX: number; maxY: number } {
  return { minX: r.x, minY: r.y, maxX: r.x + r.width, maxY: r.y + r.height };
}

export function pointInCircle(px: number, py: number, cx: number, cy: number, r: number): boolean {
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

/** 射线法判断点是否在凸/简单多边形内 */
export function pointInPolygon(px: number, py: number, points: readonly Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const xi = points[i]!.x;
    const yi = points[i]!.y;
    const xj = points[j]!.x;
    const yj = points[j]!.y;
    const intersect = ((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

export function rectsOverlap(a: SpatialRect, b: SpatialRect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

export class SpatialHitResolver {
  private readonly entityGrid = new SpatialGrid(320);
  private readonly regionGrid = new SpatialGrid(320);
  private readonly regions = new Map<string, SpatialRegion>();
  private indexedMapId: string | null = null;
  private mapCache: { mapId: string; revision: number; instances: Map<string, WorldBounds> } | null = null;
  private geometry: EntityGeometryRegistry | null = null;
  private queryCount = 0;

  /** 绑定场景几何注册表（来自 SceneRuntime.geometry.registry）；绑定后 mapId 用于 queryEntityPoint */
  bindGeometry(registry: EntityGeometryRegistry, mapId: string): void {
    if (this.geometry === registry && this.indexedMapId === mapId) return;
    this.geometry = registry;
    this.indexedMapId = mapId;
    this.invalidateMapIndex();
  }

  invalidateMapIndex(): void {
    this.entityGrid.clear();
    this.mapCache = null;
  }

  private syncMapIndex(mapId: string): boolean {
    if (!this.geometry) return false;
    const rev = this.geometry.geometryRevision(mapId);
    if (this.mapCache && this.mapCache.mapId === mapId && this.mapCache.revision === rev) return true;
    this.entityGrid.clear();
    const boundsMap = new Map<string, WorldBounds>();
    for (const inst of this.geometry.listInstances(mapId)) {
      const resolved = this.geometry.getResolved(inst.instanceId);
      if (!resolved) continue;
      boundsMap.set(inst.instanceId, resolved.bounds);
      this.entityGrid.insert(inst.instanceId, toBox(rectOfWorldBounds(resolved.bounds)));
    }
    this.mapCache = { mapId, revision: rev, instances: boundsMap };
    return true;
  }

  /** 纯数学点选世界实体：优先命中 colliders/placement 精确形状，其次 bounds；按 priority/距离/面积稳定排序 */
  queryEntityPoint(
    mapId: string,
    point: Vec2,
    opts: SpatialHitOptions & { radius?: number } = {},
  ): SpatialHitResult[] {
    this.queryCount += 1;
    const results: SpatialHitResult[] = [];
    if (this.syncMapIndex(mapId) && this.geometry) {
      const r = Math.max(0, opts.radius ?? 6);
      const candidateIds = new Set<string>();
      this.entityGrid.query({ minX: point.x - r, minY: point.y - r, maxX: point.x + r, maxY: point.y + r }, candidateIds);
      for (const id of candidateIds) {
        if (opts.excludeIds?.has(id)) continue;
        const resolved = this.geometry.getResolved(id);
        if (!resolved) continue;
        const bounds = rectOfWorldBounds(resolved.bounds);
        const hit = this.entityHitAt(resolved, point.x, point.y, r);
        if (!hit) continue;
        const dist = Math.hypot(point.x - hit.x, point.y - hit.y);
        if (opts.maxRadius !== undefined && dist > opts.maxRadius) continue;
        results.push({ id, kind: 'entity', point: hit, distance: dist, bounds });
      }
    }
    // 合并临时热区（可选同点叠加由调用方 filter）
    return results.sort((a, b) => {
      const areaA = a.bounds.width * a.bounds.height;
      const areaB = b.bounds.width * b.bounds.height;
      return a.distance - b.distance || areaA - areaB || a.id.localeCompare(b.id);
    });
  }

  private entityHitAt(resolved: NonNullable<ReturnType<EntityGeometryRegistry['getResolved']>>, px: number, py: number, slack: number): Vec2 | null {
    for (const c of resolved.colliders) {
      const s = c.shape;
      if (s.kind === 'circle' && pointInCircle(px, py, s.cx, s.cy, s.r + slack)) return { x: s.cx, y: s.cy };
      if (s.kind === 'polygon' && pointInPolygon(px, py, s.points)) return { x: px, y: py };
    }
    for (const s of resolved.placement) {
      if (s.kind === 'circle' && pointInCircle(px, py, s.cx, s.cy, s.r + slack)) return { x: s.cx, y: s.cy };
      if (s.kind === 'polygon' && pointInPolygon(px, py, s.points)) return { x: px, y: py };
    }
    const b = resolved.bounds;
    if (px >= b.minX - slack && px <= b.maxX + slack && py >= b.minY - slack && py <= b.maxY + slack) {
      const cx = (b.minX + b.maxX) / 2;
      const cy = (b.minY + b.maxY) / 2;
      return { x: cx, y: cy };
    }
    return null;
  }

  /** 按锚点类型（如 drop / interact / approach）查最近可投放锚点：替代放置面 elementsFromPoint */
  queryAnchorDrop(
    mapId: string,
    point: Vec2,
    opts: { kinds?: ReadonlySet<string>; maxRadius?: number; excludeIds?: ReadonlySet<string> } = {},
  ): SpatialHitResult | null {
    if (!this.geometry) return null;
    this.queryCount += 1;
    const radius = opts.maxRadius ?? 64;
    const kinds = opts.kinds ?? new Set(['approach', 'surface', 'grip', 'portal']);
    let best: SpatialHitResult | null = null;
    for (const inst of this.geometry.listInstances(mapId)) {
      if (opts.excludeIds?.has(inst.instanceId)) continue;
      const resolved = this.geometry.getResolved(inst.instanceId);
      if (!resolved) continue;
      for (const a of resolved.anchors) {
        if (!kinds.has(a.kind)) continue;
        const d = Math.hypot(point.x - a.point.x, point.y - a.point.y);
        if (d > radius) continue;
        if (!best || d < best.distance) {
          best = {
            id: inst.instanceId,
            kind: 'anchor',
            point: { x: a.point.x, y: a.point.y },
            distance: d,
            bounds: rectOfWorldBounds(resolved.bounds),
          };
        }
      }
    }
    return best;
  }

  registerRegion(region: SpatialRegion): void {
    this.regions.set(region.id, region);
    this.regionGrid.insert(region.id, toBox(region.bounds));
  }

  removeRegion(id: string): void {
    if (!this.regions.delete(id)) return;
    this.regionGrid.remove(id);
  }

  clearRegions(tag?: string): void {
    for (const [id, r] of [...this.regions]) {
      if (!tag || r.tag === tag) this.removeRegion(id);
    }
  }

  queryRegionPoint(point: Vec2, opts: SpatialHitOptions & { tag?: string } = {}): SpatialHitResult | null {
    this.queryCount += 1;
    const candidates = new Set<string>();
    const pad = opts.maxRadius ?? 0;
    this.regionGrid.query({ minX: point.x - pad, minY: point.y - pad, maxX: point.x + pad, maxY: point.y + pad }, candidates);
    let best: (SpatialHitResult & { priority: number }) | null = null;
    for (const id of candidates) {
      if (opts.excludeIds?.has(id)) continue;
      const r = this.regions.get(id);
      if (!r) continue;
      if (opts.tag && r.tag !== opts.tag) continue;
      if (opts.minPriority !== undefined && (r.priority ?? 0) < opts.minPriority) continue;
      const inside = point.x >= r.bounds.x && point.x <= r.bounds.x + r.bounds.width && point.y >= r.bounds.y && point.y <= r.bounds.y + r.bounds.height;
      const d = inside ? 0 : Math.hypot(point.x - Math.max(r.bounds.x, Math.min(r.bounds.x + r.bounds.width, point.x)), point.y - Math.max(r.bounds.y, Math.min(r.bounds.y + r.bounds.height, point.y)));
      if (!inside && d > pad) continue;
      const priority = r.priority ?? 0;
      if (!best || priority > best.priority || (priority === best.priority && d < best.distance)) {
        best = { id, kind: 'region', point: { x: point.x, y: point.y }, distance: d, bounds: r.bounds, priority };
      }
    }
    return best ? { id: best.id, kind: best.kind, point: best.point, distance: best.distance, bounds: best.bounds } : null;
  }

  queryRegionsInRect(rect: SpatialRect, tag?: string): SpatialRegion[] {
    const out = new Set<string>();
    this.regionGrid.query(toBox(rect), out);
    const list: SpatialRegion[] = [];
    for (const id of out) {
      const r = this.regions.get(id);
      if (r && (!tag || r.tag === tag) && rectsOverlap(r.bounds, rect)) list.push(r);
    }
    return list;
  }

  stats(): { readonly regions: number; readonly entityIndexed: number; readonly queryCount: number } {
    return { regions: this.regions.size, entityIndexed: this.entityGrid.size, queryCount: this.queryCount };
  }

  dispose(): void {
    this.entityGrid.clear();
    this.regionGrid.clear();
    this.regions.clear();
    this.mapCache = null;
    this.geometry = null;
  }
}
