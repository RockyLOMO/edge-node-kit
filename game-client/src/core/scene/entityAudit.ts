/**
 * 57 号 M1 / M3：实体几何注册表审计（纯逻辑，零 DOM / 存储依赖）。
 *
 * - auditEntityRegistry：一张地图里每个已注册实例一行（defId、assetId、变换、碰撞体局部尺寸与模式、锚点、来源、验证状态），
 *   外加计数器（实例数、按模式、缺碰撞声明、none 无理由、重复实例 ID、非法锚点、未知原点 …）；
 * - 给了导航网格时再核对「实体占地 ↔ 导航阻挡格」两个方向：导航挡了却没有实体碰撞体的格子要能用地形 / 边距解释，
 *   实体占地压到导航没挡的格子也要能解释（小镇喷泉 / 荷花池的精确椭圆比 43 号导航用的 0.86 外接矩形大一圈）；
 * - auditWorldEntityDefs 直接复用 worldEntityDefs 的那份，不另写。
 *
 * 实例清单：EntityGeometryRegistry 不能枚举实例（none 模式的实例既没有碰撞体也没有索引项），所以 builder 把自己的装配清单
 * （带 source / note）一起交给审计；没有清单时只能从碰撞体和锚点反推（enumeration = 'derived'），反推出的变换只知道原点，
 * 旋转 / 缩放按 0 / 1 记录并在行上标明。
 */
import { CELL, WALL_ROWS } from '../home/room';
import type { NavGrid, NavRect2D, Vec2 } from '../home/roomNav';
import type { FacingDir } from '../types';
import type {
  ColliderMode,
  EntityPhysicalLocation,
  GeometryDef,
  GeometryInstance,
  GeometryShape,
  LocalAnchorKind,
  ResolvedWorldShape,
} from './navigation/entityGeometry';
import { EntityGeometryRegistry } from './entityRegistry';
import { findEntityPlacementOverlaps, type EntityPlacementOverlap } from './navigation/placementVolume';

export { auditWorldEntityDefs, type EntityAuditReport } from './worldEntityDefs';
export { findEntityPlacementOverlaps, type EntityPlacementOverlap } from './navigation/placementVolume';

/** 一张地图的装配清单：定义 + 实例（带来源 / 已知近似说明）。各地图的 buildXxxEntityBuild() 返回它，审计按它逐行核对 */
export interface EntityBuildManifest {
  readonly defs: readonly GeometryDef[];
  readonly instances: readonly EntityAuditInstance[];
}

/**
 * 按清单装配注册表：先注册全部定义，再注册实例。scene 用它拿碰撞上下文，测试 / 审计用同一份清单核对。
 * 清单里同一个实例 id 出现两次时注册表只留第一条（registerInstance 对重复 id 直接抛错）：审计要的是把重复数出来、
 * 记成 invalid，而不是在这里崩掉——重复的那条由 auditEntityRegistry 按清单计数、按 unknownDefinitions / not-registered 之外的
 * duplicate-instance-id 记账。
 */
export function registryFromManifest(manifest: EntityBuildManifest): EntityGeometryRegistry {
  const registry = new EntityGeometryRegistry();
  for (const def of manifest.defs) registry.registerDefinition(def);
  for (const instance of manifest.instances) {
    if (registry.getResolved(instance.instanceId)) continue;
    registry.registerInstance(instance);
  }
  return registry;
}

/** builder 交给审计的实例：注册表实例 + 来源 / 已知近似说明（注册表本身忽略这两个字段） */
export interface EntityAuditInstance extends GeometryInstance {
  /** 这条实例来自哪张数据表（如 BANK_SOLID_RECTS、MARKET_STATIONS、BEAUTY_PROPS[].solid） */
  readonly source?: string;
  /** builder 声明的已知近似或非阻挡理由：写进 verification.notes，状态记为 explained */
  readonly note?: string;
}

export type EntityVerification = 'verified' | 'explained' | 'invalid';

export interface EntityAuditRect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface EntityAuditColliderRow {
  readonly id: string;
  readonly mode: ColliderMode;
  readonly group: string;
  readonly blocks: readonly string[];
  /** 定义里的局部形状（尺寸随定义，不随实例） */
  readonly shape: GeometryShape | null;
  /** 这个部件在当前实例位置 / 状态下是否真的解析成了世界碰撞体（floor 位置且未被 state 停用） */
  readonly active: boolean;
  /** 解析后的世界 AABB（未激活为 null） */
  readonly world: EntityAuditRect | null;
}

export interface EntityAuditAnchorRow {
  readonly id: string;
  readonly kind: LocalAnchorKind;
  /** 解析后的世界点（局部点 = 世界点 − 实例原点，变换里除小屋镜像外没有旋转 / 缩放） */
  readonly world: Vec2;
  readonly facing?: FacingDir;
  readonly clearance?: number;
}

export interface EntityAuditTransform {
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export interface EntityAuditRow {
  readonly instanceId: string;
  readonly defId: string;
  readonly assetId: string;
  readonly mapId: string;
  readonly source: string;
  readonly transform: EntityAuditTransform;
  readonly location: EntityPhysicalLocation;
  /** 实例的有效模式：有 solid 部件就是 solid，其次 trigger，否则 none */
  readonly mode: ColliderMode;
  readonly colliders: readonly EntityAuditColliderRow[];
  readonly anchors: readonly EntityAuditAnchorRow[];
  readonly nonSolidReason: string | null;
  readonly verification: { readonly status: EntityVerification; readonly notes: readonly string[] };
}

export interface EntityAuditCounters {
  readonly instances: number;
  readonly byMode: Record<ColliderMode, number>;
  /** 清单里用到的不同定义数 */
  readonly definitions: number;
  readonly colliderParts: number;
  readonly colliderPartsByMode: Record<ColliderMode, number>;
  /** 没有任何碰撞部件，或 solid / trigger 部件缺形状（定义级，按实例计） */
  readonly missingColliderDeclarations: number;
  /** 有效模式为 none 的实例里，定义没有写 nonSolidReason 的数量 */
  readonly nonSolidWithoutReason: number;
  readonly duplicateInstanceIds: number;
  /** 非有限坐标、同一实例里重名，或站位落在 solid 里、座席 / 门槛落在别的实体里 */
  readonly invalidAnchors: number;
  /** 定义原点不是 ground-anchor、变换非有限 */
  readonly unknownOrigin: number;
  readonly unknownDefinitions: number;
  /** 清单里有、注册表里没有的实例 */
  readonly unregisteredInstances: number;
  readonly enumeration: 'manifest' | 'derived';
  readonly byStatus: Record<EntityVerification, number>;
}

export interface EntityNavCoverage {
  /** 地面范围内参与核对的导航格数 */
  readonly navCells: number;
  /** 地面范围内被挡的格数 */
  readonly navBlockedCells: number;
  readonly blockedCoveredByEntities: number;
  readonly blockedExplainedByTerrain: number;
  readonly blockedExplainedByNavPad: number;
  readonly unexplainedBlockedCells: number;
  readonly unexplainedBlockedExamples: readonly string[];
  /** 有 solid 碰撞体的实例数 */
  readonly solidInstances: number;
  /** 其中占地压到至少一个导航阻挡格的 */
  readonly solidInstancesOnBlockedCell: number;
  /** 实体占地压到导航可走格上的格数（按实例计：导航栅格比实体小的格子） */
  readonly cellsBeyondNav: number;
  readonly cellsBeyondNavByInstance: Readonly<Record<string, number>>;
  /** approach 站位落在导航不可走格上的锚点（portal 是门槛不是站位，不列） */
  readonly anchorsOffNav: readonly string[];
}

export interface EntityAudit {
  readonly mapId: string;
  readonly rows: readonly EntityAuditRow[];
  readonly counters: EntityAuditCounters;
  readonly nav: EntityNavCoverage | null;
  /** 仅在 opts.checkPlacementOverlaps 为真时填充，避免破坏已有快照字段比较 */
  readonly placementOverlaps?: readonly EntityPlacementOverlap[];
}

export interface EntityAuditOptions {
  /** builder 的装配清单；省略时只能从碰撞体 / 锚点反推（none 实例看不到，变换只有原点） */
  readonly instances?: readonly EntityAuditInstance[];
  /** 导航空格：给了就核对实体占地和阻挡格 */
  readonly nav?: NavGrid;
  /** 可走地面（defaultWalkable = false 的地图用它把室外格排除在「必须被解释」之外）；省略 = 整张网格 */
  readonly floorRect?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  /** 导航格直接挡住的地形 / 世界边界矩形（不是实体） */
  readonly worldTerrainRects?: readonly NavRect2D[];
  /** 导航格在实体占地之外多挡的边距（小镇 townPropNavRect 的 5） */
  readonly navPad?: number;
  /** 是否同时核对活跃地面实心实体的摆放体积非重叠 */
  readonly checkPlacementOverlaps?: boolean;
}

type WritableRow = {
  -readonly [K in keyof EntityAuditRow]: EntityAuditRow[K];
};

const MAX_EXAMPLES = 12;

function emptyByMode(): Record<ColliderMode, number> {
  return { solid: 0, trigger: 0, none: 0 };
}

function rectsOverlap(a: EntityAuditRect, b: EntityAuditRect): boolean {
  return a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;
}

function padRect(b: EntityAuditRect, pad: number): EntityAuditRect {
  return { minX: b.minX - pad, minY: b.minY - pad, maxX: b.maxX + pad, maxY: b.maxY + pad };
}

function toRect(b: { minX: number; minY: number; maxX: number; maxY: number }): EntityAuditRect {
  return { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY };
}

/** 点到世界形状的有符号距离：形状里为负，外面为正（和 entityNav 同一口径） */
function signedDistanceToShape(px: number, py: number, shape: ResolvedWorldShape): number {
  if (shape.kind === 'circle') return Math.hypot(px - shape.cx, py - shape.cy) - shape.r;
  const pts = shape.points;
  if (pts.length < 3) return Number.POSITIVE_INFINITY;
  let inside = true;
  let nearest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    if (ex * (py - a.y) - ey * (px - a.x) < 0) inside = false;
    const lenSq = ex * ex + ey * ey;
    const t = lenSq < 1e-12 ? 0 : Math.max(0, Math.min(1, ((px - a.x) * ex + (py - a.y) * ey) / lenSq));
    nearest = Math.min(nearest, (px - (a.x + ex * t)) ** 2 + (py - (a.y + ey * t)) ** 2);
  }
  const dist = Math.sqrt(nearest);
  return inside ? -dist : dist;
}

/** 凸多边形 / 圆和半开矩形格子是否相交（圆：最近点；多边形：角 / 顶点包含 + 分离轴） */
function shapeIntersectsCell(shape: ResolvedWorldShape, cell: EntityAuditRect): boolean {
  if (shape.kind === 'circle') {
    const nx = Math.max(cell.minX, Math.min(shape.cx, cell.maxX));
    const ny = Math.max(cell.minY, Math.min(shape.cy, cell.maxY));
    return (nx - shape.cx) ** 2 + (ny - shape.cy) ** 2 < shape.r * shape.r;
  }
  const pts = shape.points;
  if (pts.length < 3) return false;
  const corners: readonly Vec2[] = [
    { x: cell.minX, y: cell.minY }, { x: cell.maxX, y: cell.minY }, { x: cell.maxX, y: cell.maxY }, { x: cell.minX, y: cell.maxY },
  ];
  // 恰好贴在边上的角不算相交（留 1e-6 容差：边上的点算距离时会出 -1e-15 这种浮点噪声）
  if (corners.some((p) => signedDistanceToShape(p.x, p.y, shape) < -1e-6)) return true;
  if (pts.some((p) => p.x > cell.minX && p.x < cell.maxX && p.y > cell.minY && p.y < cell.maxY)) return true;
  const axes: Vec2[] = [{ x: 1, y: 0 }, { x: 0, y: 1 }];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > 1e-9) axes.push({ x: (b.y - a.y) / len, y: -(b.x - a.x) / len });
  }
  for (const ax of axes) {
    let pMin = Infinity;
    let pMax = -Infinity;
    for (const p of pts) {
      const d = p.x * ax.x + p.y * ax.y;
      if (d < pMin) pMin = d;
      if (d > pMax) pMax = d;
    }
    let cMin = Infinity;
    let cMax = -Infinity;
    for (const c of corners) {
      const d = c.x * ax.x + c.y * ax.y;
      if (d < cMin) cMin = d;
      if (d > cMax) cMax = d;
    }
    if (pMax <= cMin + 1e-9 || cMax <= pMin + 1e-9) return false;
  }
  return true;
}

function effectiveMode(def: GeometryDef): ColliderMode {
  if (def.colliders.some((c) => c.mode === 'solid')) return 'solid';
  if (def.colliders.some((c) => c.mode === 'trigger')) return 'trigger';
  return 'none';
}

function isFiniteTransform(t: EntityAuditTransform): boolean {
  return [t.x, t.y, t.rotation, t.scaleX, t.scaleY].every(Number.isFinite) && Math.abs(t.scaleX) > 1e-6 && Math.abs(t.scaleY) > 1e-6;
}

/** 从注册表反推实例清单：只能看到有碰撞体或锚点的实例；变换只有原点，旋转 / 缩放按 0 / 1 记 */
function deriveInstances(registry: EntityGeometryRegistry, mapId: string): EntityAuditInstance[] {
  const seen = new Map<string, EntityAuditInstance>();
  const add = (instanceId: string): void => {
    if (seen.has(instanceId)) return;
    const res = registry.getResolved(instanceId);
    if (!res || res.mapId !== mapId) return;
    seen.set(instanceId, {
      instanceId: res.instanceId,
      defId: res.defId,
      mapId: res.mapId,
      location: res.location,
      transform: { x: res.origin.x, y: res.origin.y, rotation: 0, scaleX: 1, scaleY: 1 },
    });
  };
  for (const c of registry.queryMapColliders(mapId)) add(c.instanceId);
  for (const { instanceId } of registry.queryMapAnchors(mapId)) add(instanceId);
  return [...seen.values()];
}

function navFrame(nav: NavGrid): { cs: number; ox: number; oy: number } {
  // 和 roomNav 的 navCellSize / navOriginX / navOriginY 同一套默认值：小屋 40 格不填 originY 时原点是墙行下沿
  const cs = nav.cellSize ?? CELL;
  return {
    cs,
    ox: nav.originX ?? nav.originCol * cs,
    oy: nav.originY ?? (nav.originRow !== undefined ? nav.originRow * cs : WALL_ROWS * CELL),
  };
}

export function auditEntityRegistry(registry: EntityGeometryRegistry, mapId: string, opts: EntityAuditOptions = {}): EntityAudit {
  const enumeration: 'manifest' | 'derived' = opts.instances ? 'manifest' : 'derived';
  const manifest = opts.instances ?? deriveInstances(registry, mapId);
  const idCount = new Map<string, number>();
  for (const inst of manifest) idCount.set(inst.instanceId, (idCount.get(inst.instanceId) ?? 0) + 1);

  const worldColliders = registry.queryMapColliders(mapId);
  const solidColliders = worldColliders.filter((c) => c.mode === 'solid');
  const own = (instanceId: string) => worldColliders.filter((c) => c.instanceId === instanceId);

  const byMode = emptyByMode();
  const colliderPartsByMode = emptyByMode();
  const byStatus: Record<EntityVerification, number> = { verified: 0, explained: 0, invalid: 0 };
  const defIds = new Set<string>();
  let colliderParts = 0;
  let missingColliderDeclarations = 0;
  let nonSolidWithoutReason = 0;
  let duplicateInstanceIds = 0;
  let invalidAnchors = 0;
  let unknownOrigin = 0;
  let unknownDefinitions = 0;
  let unregisteredInstances = 0;

  const nav = opts.nav ?? null;
  const frame = nav ? navFrame(nav) : null;
  const anchorWalkable = (p: Vec2): boolean | null => {
    if (!nav || !frame) return null;
    const c = Math.floor((p.x - frame.ox) / frame.cs);
    const r = Math.floor((p.y - frame.oy) / frame.cs);
    if (c < 0 || r < 0 || c >= nav.cols || r >= nav.rows) return false;
    return nav.walkable[r][c];
  };

  const rows: WritableRow[] = manifest.map((inst): WritableRow => {
    const notes: string[] = [];
    let status: EntityVerification = 'verified';
    const def = registry.resolveDefinition(inst.defId);
    const res = registry.getResolved(inst.instanceId);
    if (!def) {
      unknownDefinitions += 1;
      notes.push('unknown-definition: 注册表里没有这个定义');
    } else {
      defIds.add(def.defId);
    }
    if (!res || res.mapId !== mapId) {
      unregisteredInstances += 1;
      notes.push('not-registered: 清单里有、注册表里没有');
    }
    if ((idCount.get(inst.instanceId) ?? 0) > 1) {
      duplicateInstanceIds += 1;
      notes.push('duplicate-instance-id');
    }
    if (!isFiniteTransform(inst.transform)) {
      unknownOrigin += 1;
      notes.push('non-finite-transform');
    }
    if (def && def.origin !== 'ground-anchor') {
      unknownOrigin += 1;
      notes.push(`unknown-origin: ${def.origin}`);
    }

    const mode = def ? effectiveMode(def) : 'none';
    const mine = own(inst.instanceId);
    const colliders: EntityAuditColliderRow[] = (def?.colliders ?? []).map((part) => {
      const hit = mine.find((c) => c.id === part.id);
      return {
        id: part.id,
        mode: part.mode,
        group: part.group,
        blocks: part.blocks,
        shape: part.shape ?? null,
        active: Boolean(hit),
        world: hit ? toRect(hit.aabb) : null,
      };
    });
    for (const part of def?.colliders ?? []) {
      colliderParts += 1;
      colliderPartsByMode[part.mode] += 1;
      if (part.mode !== 'none' && !part.shape) missingColliderDeclarations += 1;
    }
    if (def && def.colliders.length === 0) missingColliderDeclarations += 1;
    byMode[mode] += 1;
    if (mode === 'none' && def && !def.nonSolidReason) {
      nonSolidWithoutReason += 1;
      notes.push('non-solid-without-reason');
    }

    const anchors: EntityAuditAnchorRow[] = (res?.anchors ?? []).map((a) => ({ id: a.id, kind: a.kind, world: { x: a.point.x, y: a.point.y }, facing: a.facing, clearance: a.clearance }));
    for (const a of anchors) {
      if (!Number.isFinite(a.world.x) || !Number.isFinite(a.world.y)) {
        invalidAnchors += 1;
        notes.push(`invalid-anchor: ${a.id} 非有限坐标`);
        continue;
      }
      if (anchors.filter((x) => x.id === a.id).length > 1) {
        invalidAnchors += 1;
        notes.push(`invalid-anchor: 锚点 id ${a.id} 在这个实例里重复`);
        continue;
      }
      // 站位（approach）不能落在任何 solid 里；座席 / 卧姿 / 表面可以落在自己的实体里，但不能落在别人的实体里；
      // 门槛（portal）是穿越点不是站位：小镇的建筑是一整块体量 solid，门洞没有单独挖出来，门槛按定义落在自家门洞里（57 号 R6），
      // 所以同样只许落在自己的实体里
      const maySitInOwn = a.kind === 'seat' || a.kind === 'sleep' || a.kind === 'surface' || a.kind === 'grip' || a.kind === 'portal';
      for (const c of solidColliders) {
        if (maySitInOwn && c.instanceId === inst.instanceId) continue;
        if (signedDistanceToShape(a.world.x, a.world.y, c.shape) < -1e-6) {
          invalidAnchors += 1;
          notes.push(`invalid-anchor: ${a.id} (${a.world.x},${a.world.y}) 在 solid ${c.instanceId} 里`);
          break;
        }
      }
    }

    if (inst.note) {
      notes.unshift(inst.note);
      status = 'explained';
    }
    if (enumeration === 'derived') notes.push('derived-instance: 从注册表反推，旋转 / 缩放按 0 / 1 记录');
    if (status === 'verified' && mode === 'none' && def?.nonSolidReason) status = 'explained';
    return {
      instanceId: inst.instanceId,
      defId: inst.defId,
      assetId: def?.assetId ?? '',
      mapId,
      source: inst.source ?? (enumeration === 'derived' ? 'derived:registry' : 'unknown'),
      transform: { x: inst.transform.x, y: inst.transform.y, rotation: inst.transform.rotation, scaleX: inst.transform.scaleX, scaleY: inst.transform.scaleY },
      location: inst.location ?? 'floor',
      mode,
      colliders,
      anchors,
      nonSolidReason: def?.nonSolidReason ?? null,
      verification: { status, notes },
    };
  });

  // ── 导航核对（两个方向）──
  let navCoverage: EntityNavCoverage | null = null;
  if (nav && frame) {
    const { cs, ox, oy } = frame;
    const floor = opts.floorRect ?? null;
    const terrain = opts.worldTerrainRects ?? [];
    const pad = Math.max(0, opts.navPad ?? 0);
    const cellRect = (c: number, r: number): EntityAuditRect => ({ minX: ox + c * cs, minY: oy + r * cs, maxX: ox + (c + 1) * cs, maxY: oy + (r + 1) * cs });
    // 每个格子被哪些实例的精确占地压到。不限地面范围：公交公司的外墙整体在地面之外，也要算「压到了被挡的格子」
    const touched = new Map<string, Set<string>>();
    for (const c of solidColliders) {
      const c0 = Math.max(0, Math.floor((c.aabb.minX - ox) / cs));
      const c1 = Math.min(nav.cols - 1, Math.floor((c.aabb.maxX - ox) / cs));
      const r0 = Math.max(0, Math.floor((c.aabb.minY - oy) / cs));
      const r1 = Math.min(nav.rows - 1, Math.floor((c.aabb.maxY - oy) / cs));
      for (let r = r0; r <= r1; r++) {
        for (let col = c0; col <= c1; col++) {
          if (!shapeIntersectsCell(c.shape, cellRect(col, r))) continue;
          const key = `${col},${r}`;
          let set = touched.get(key);
          if (!set) {
            set = new Set<string>();
            touched.set(key, set);
          }
          set.add(c.instanceId);
        }
      }
    }
    let navCells = 0;
    let navBlockedCells = 0;
    let covered = 0;
    let byTerrain = 0;
    let byPad = 0;
    const unexplained: string[] = [];
    const onBlocked = new Set<string>();
    const beyondByInstance = new Map<string, number>();
    for (let r = 0; r < nav.rows; r++) {
      for (let c = 0; c < nav.cols; c++) {
        const cell = cellRect(c, r);
        const cx = cell.minX + cs / 2;
        const cy = cell.minY + cs / 2;
        const inFloor = !floor || (cx >= floor.x && cx < floor.x + floor.w && cy >= floor.y && cy < floor.y + floor.h);
        const who = touched.get(`${c},${r}`);
        if (!nav.walkable[r][c]) {
          if (who) for (const id of who) onBlocked.add(id);
        } else if (who) {
          for (const id of who) beyondByInstance.set(id, (beyondByInstance.get(id) ?? 0) + 1);
        }
        if (!inFloor) continue;
        navCells += 1;
        if (nav.walkable[r][c]) continue;
        navBlockedCells += 1;
        if (who) {
          covered += 1;
        } else if (terrain.some((t) => cell.minX < t.x + t.width && cell.maxX > t.x && cell.minY < t.y + t.height && cell.maxY > t.y)) {
          byTerrain += 1;
        } else if (pad > 0 && solidColliders.some((s) => rectsOverlap(padRect(s.aabb, pad), cell))) {
          byPad += 1;
        } else if (unexplained.length < MAX_EXAMPLES) {
          unexplained.push(`(${c},${r}) @${cell.minX},${cell.minY}`);
        }
      }
    }
    const offNav: string[] = [];
    for (const row of rows) {
      for (const a of row.anchors) {
        if (a.kind !== 'approach') continue;
        if (anchorWalkable(a.world) === false) offNav.push(`${row.instanceId}#${a.id} (${a.world.x},${a.world.y})`);
      }
    }
    const solidInstanceIds = new Set(solidColliders.map((c) => c.instanceId));
    navCoverage = {
      navCells,
      navBlockedCells,
      blockedCoveredByEntities: covered,
      blockedExplainedByTerrain: byTerrain,
      blockedExplainedByNavPad: byPad,
      unexplainedBlockedCells: navBlockedCells - covered - byTerrain - byPad,
      unexplainedBlockedExamples: unexplained,
      solidInstances: solidInstanceIds.size,
      solidInstancesOnBlockedCell: onBlocked.size,
      cellsBeyondNav: [...beyondByInstance.values()].reduce((s, n) => s + n, 0),
      cellsBeyondNavByInstance: Object.fromEntries([...beyondByInstance].sort(([a], [b]) => (a < b ? -1 : 1))),
      anchorsOffNav: offNav,
    };
    // 导航核对里能落到实例上的结论写回每一行
    for (const row of rows) {
      if (!solidInstanceIds.has(row.instanceId)) continue;
      const notes = [...row.verification.notes];
      let st: EntityVerification = row.verification.status;
      if (!onBlocked.has(row.instanceId)) {
        const mine = solidColliders.filter((c) => c.instanceId === row.instanceId);
        const outsideFloor =
          floor !== null && mine.every((c) => c.aabb.maxX <= floor.x || c.aabb.minX >= floor.x + floor.w || c.aabb.maxY <= floor.y || c.aabb.minY >= floor.y + floor.h);
        if (outsideFloor) {
          notes.unshift('outside-floor: 整个实体在可走地面之外（外墙），导航靠地面范围挡住，不靠实体矩形');
          if (st === 'verified') st = 'explained';
        } else {
          notes.unshift('no-blocked-nav-cell: 实体占地没有压到任何导航阻挡格');
          st = 'invalid';
        }
      }
      const beyond = beyondByInstance.get(row.instanceId);
      if (beyond) {
        notes.push(`beyond-nav: 精确占地压到 ${beyond} 个导航可走格（导航栅格比实体小）`);
        if (st === 'verified') st = 'explained';
      }
      row.verification = { status: st, notes };
    }
  }

  const hardFault = (n: string): boolean =>
    n.startsWith('unknown-definition') ||
    n.startsWith('not-registered') ||
    n === 'duplicate-instance-id' ||
    n.startsWith('invalid-anchor') ||
    n === 'non-solid-without-reason' ||
    n === 'non-finite-transform' ||
    n.startsWith('unknown-origin') ||
    n.startsWith('no-blocked-nav-cell');
  for (const row of rows) {
    if (row.verification.notes.some(hardFault)) row.verification = { status: 'invalid', notes: row.verification.notes };
    byStatus[row.verification.status] += 1;
  }

  const placementOverlaps = opts.checkPlacementOverlaps ? findEntityPlacementOverlaps(registry, mapId) : undefined;
  return {
    mapId,
    rows,
    counters: {
      instances: rows.length,
      byMode,
      definitions: defIds.size,
      colliderParts,
      colliderPartsByMode,
      missingColliderDeclarations,
      nonSolidWithoutReason,
      duplicateInstanceIds,
      invalidAnchors,
      unknownOrigin,
      unknownDefinitions,
      unregisteredInstances,
      enumeration,
      byStatus,
    },
    nav: navCoverage,
    ...(placementOverlaps !== undefined ? { placementOverlaps } : {}),
  };
}

/** 计数器和导航核对都没有硬错误（explained 的已知近似不算错） */
export function isCleanAudit(audit: EntityAudit): boolean {
  const c = audit.counters;
  return (
    c.missingColliderDeclarations === 0 &&
    c.nonSolidWithoutReason === 0 &&
    c.duplicateInstanceIds === 0 &&
    c.invalidAnchors === 0 &&
    c.unknownOrigin === 0 &&
    c.unknownDefinitions === 0 &&
    c.unregisteredInstances === 0 &&
    c.byStatus.invalid === 0 &&
    (audit.nav === null || audit.nav.unexplainedBlockedCells === 0) &&
    (audit.placementOverlaps === undefined || audit.placementOverlaps.length === 0)
  );
}
