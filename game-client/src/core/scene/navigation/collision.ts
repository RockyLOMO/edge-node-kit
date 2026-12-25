/**
 * 57 号 M2：纯 TS 精确碰撞、空间索引、连续扫掠与角色软碰撞（零 DOM 依赖）。
 *
 * - 角色（玩家 / NPC / 宠物）的物理体型是圆（ActorFootprint.radius，共用型号见 actorFootprints.ts）；实体碰撞体是世界空间的
 *   圆或凸多边形（rect 与 ellipse 在 entityGeometry 中精确转换，凹形 / 退化形状在定义处拒绝）；
 * - 静态 / 动态空间哈希分离（EntityGeometryRegistry）：实体碰撞体在静态层，角色在动态层——角色每帧移动只重排自己那一项，
 *   既不递增 geometryRevision，也不进导航细格的栅格化；
 * - sweepMove：连续扫掠 + 法线停止 + 切向滑动（最多 4 次接触迭代，容差 0.1u）；子步上限有证明（见 sweepSubStep）——
 *   穿不过任意厚度的障碍，重叠超过 0.1 的擦边也必有采样点落到；候选边走边发现，沿斜边滑出直线走廊撞到的实体不会漏；
 * - 导航细格分级：室内域 10–20u，小镇大地图保持较粗路网 + 局部窄相精确扫掠；
 * - 角色软碰撞：stepActorSoftCollision 算出 blockedMs / inNarrowPassage，让 shouldYieldInNarrowPassage 和
 *   DOORWAY_DEADLOCK_MS 在真实移动里能触发（接进 NPC / 宠物推进由移动 lane 负责）；
 * - collisionCounters：粗筛查询数 / 候选数 / 窄相次数 / 扫掠子步 / 栅格重建 / 动态层更新，给 §7 的性能测试读。
 */
import type { Vec2 } from '../../home/roomNav';
import type { WorldBounds } from '../contracts';
import type { ResolvedCollider, ResolvedWorldShape } from './entityGeometry';

export const COLLISION_EPS = 0.1;
export const DOORWAY_DEADLOCK_MS = 300;
const MAX_SLIDE_ITERATIONS = 4;
/** 扫掠子步上限 = 身位半径 × 这个比例（sweepMove 的防穿透证明依赖它 ≤ 0.5） */
const SWEEP_STEP_RADIUS_RATIO = 0.5;
/** 子步下限：身位很小（≤ 1）时别把子步切得太碎 */
const SWEEP_MIN_SUBSTEP = 0.5;
/** 角色碰撞层：实体碰撞体的 blocks 数组用这些名字（'*' 对所有层生效） */
export type ActorLayer = 'player' | 'npc' | 'pet' | 'vehicle';
export const ACTOR_LAYERS: readonly ActorLayer[] = ['player', 'npc', 'pet', 'vehicle'];

/** 让路优先级：大者优先走，小的让（shouldYieldInNarrowPassage 只比大小） */
export const ACTOR_PRIORITY: Readonly<Record<ActorLayer, number>> = { vehicle: 40, player: 30, npc: 20, pet: 10 };

/** 角色碰撞体阻挡哪些层：别的角色都挡（让路时由移动层把它加进 ignoreInstanceIds 放行）；'vehicle' 是实体不是角色 */
const ACTOR_BLOCKS: readonly string[] = ['player', 'npc', 'pet'];

/**
 * 角色的地面体型。物理是圆：所有窄相 / 扫掠 / 栅格化只读 radius，不读脚踩地面的椭圆半轴。
 * 小屋实测人形 11、小伙伴 8（roomSimulation）；五张公共地图还在用 createActorFootprint(4, 3) 的过渡值，地图 lane 会换成
 * actorFootprints.ts 里的共用型号。
 */
export interface ActorFootprint {
  /** 圆半径（世界单位）；0 = 没有身位（只拿点本身判断，测试 / 格心探测用） */
  readonly radius: number;
  readonly layer: ActorLayer;
  /**
   * 兼容访问器：恒等于 radius（体型是圆，半轴就是半径）。只给还按椭圆半轴读 footprint 的调试图层用
   * （ui/scene/collisionDebug.ts），它改读 radius 之后删除。
   */
  readonly rx: number;
  /** 同 rx */
  readonly ry: number;
}

function assertRadius(radius: number): number {
  if (!Number.isFinite(radius) || radius < 0) {
    throw new Error(`ActorFootprint radius must be a finite number >= 0, got ${radius}`);
  }
  return radius;
}

/** 按圆半径建身位（共用型号和 createActorFootprint 都走这里） */
export function circleFootprint(radius: number, layer: ActorLayer = 'player'): ActorFootprint {
  const r = assertRadius(radius);
  return {
    radius: r,
    layer,
    get rx(): number {
      return r;
    },
    get ry(): number {
      return r;
    },
  };
}

/**
 * 兼容入口：旧调用方按「椭圆半轴 rx / ry」给值。物理一直是圆，半径取两个半轴里大的那个（小屋主角 11 / 7 → 11），
 * 所以这里不改任何现有的碰撞距离。新代码用 circleFootprint 或 actorFootprints.ts 的共用型号。
 */
export function createActorFootprint(rx: number, ry: number, layer: ActorLayer = 'player'): ActorFootprint {
  assertRadius(rx);
  assertRadius(ry);
  return circleFootprint(Math.max(rx, ry), layer);
}

/** 57 补充 1：导航细格按地图域分级 */
export type NavDomainScale = 'indoor' | 'outdoor_large';

/**
 * 实体导航细格的边长（世界单位）。entityNav 的 buildEntityNavGrid 不传 cellSize 时用它：
 * - 室内（小屋 / 超市 / 银行 / 美容院 / 公交公司）：布局格 ≥ 40 时取 20（格心挪半个格落在 40 的中线上，见 latticeShift），
 *   更细的布局格（银行 18）取 10——细格不能比布局格还粗；
 * - 小镇大地图：道路网格本身就是导航格（ ≥ 20），实体只在局部窄相里精确扫掠，不再铺更细的格。
 */
export function resolveNavCellSize(domain: NavDomainScale, coarseCell = 40): number {
  if (!Number.isFinite(coarseCell) || coarseCell <= 0) throw new Error(`resolveNavCellSize: invalid coarse cell ${coarseCell}`);
  if (domain === 'outdoor_large') return Math.max(20, coarseCell);
  return coarseCell >= 40 ? 20 : 10;
}

/** §7 性能计数：性能测试在场景跑前后读差值（resetCollisionCounters 清零） */
export interface CollisionCounters {
  /** 粗筛（AABB）查询次数：空间哈希查询 + 注册表全量查询 */
  broadPhaseQueries: number;
  /** 粗筛返回的候选碰撞体总数 */
  candidates: number;
  /** 窄相次数：circleVsShape 调用 */
  narrowPhase: number;
  /** sweepMove 调用次数 */
  sweeps: number;
  /** sweepMove 的子步总数 */
  sweepSteps: number;
  /** 导航细格重建次数（entityNav.buildEntityNavGrid 没命中缓存） */
  rasterRebuilds: number;
  /** 动态层重新入索引次数（moveActor） */
  dynamicIndexUpdates: number;
}

export const collisionCounters: CollisionCounters = {
  broadPhaseQueries: 0,
  candidates: 0,
  narrowPhase: 0,
  sweeps: 0,
  sweepSteps: 0,
  rasterRebuilds: 0,
  dynamicIndexUpdates: 0,
};

export function resetCollisionCounters(): void {
  for (const key of Object.keys(collisionCounters) as (keyof CollisionCounters)[]) collisionCounters[key] = 0;
}

export function aabbOverlaps(a: WorldBounds, b: WorldBounds, pad = 0): boolean {
  return (
    a.minX - pad <= b.maxX &&
    a.maxX + pad >= b.minX &&
    a.minY - pad <= b.maxY &&
    a.maxY + pad >= b.minY
  );
}

function circleAabb(cx: number, cy: number, r: number): WorldBounds {
  return { minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r };
}

/** 这条碰撞体是否挡这一层的角色（mode solid、blocks 含这一层或 '*'、不在放行名单里） */
function blocksLayer(c: ResolvedCollider, layer: string, ignoreInstanceIds?: ReadonlySet<string>): boolean {
  if (c.mode !== 'solid') return false;
  if (ignoreInstanceIds?.has(c.instanceId)) return false;
  return c.blocks.includes(layer) || c.blocks.includes('*');
}

/** 空间哈希索引：静态层与动态层各一个，局部 AABB 查询 O(k)；T 只要带 aabb 就能入索引 */
export class SpatialHashIndex<T extends { readonly aabb: WorldBounds } = ResolvedCollider> {
  private readonly cellSize: number;
  private readonly cells = new Map<string, T[]>();
  private readonly items = new Map<string, { item: T; keys: string[] }>();

  constructor(cellSize = 80) {
    this.cellSize = Math.max(8, cellSize);
  }

  private keysForAabb(b: WorldBounds): string[] {
    const x0 = Math.floor(b.minX / this.cellSize);
    const x1 = Math.floor(b.maxX / this.cellSize);
    const y0 = Math.floor(b.minY / this.cellSize);
    const y1 = Math.floor(b.maxY / this.cellSize);
    const keys: string[] = [];
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        keys.push(`${cx},${cy}`);
      }
    }
    return keys;
  }

  /** 同一个 uid 重复插入 = 替换（动态层每帧重入索引靠它） */
  insert(item: T, uid: string): void {
    this.remove(uid);
    const keys = this.keysForAabb(item.aabb);
    for (const k of keys) {
      let bucket = this.cells.get(k);
      if (!bucket) {
        bucket = [];
        this.cells.set(k, bucket);
      }
      bucket.push(item);
    }
    this.items.set(uid, { item, keys });
  }

  remove(uid: string): boolean {
    const entry = this.items.get(uid);
    if (!entry) return false;
    for (const k of entry.keys) {
      const bucket = this.cells.get(k);
      if (!bucket) continue;
      const idx = bucket.indexOf(entry.item);
      if (idx >= 0) bucket.splice(idx, 1);
      if (bucket.length === 0) this.cells.delete(k);
    }
    this.items.delete(uid);
    return true;
  }

  clear(): void {
    this.cells.clear();
    this.items.clear();
  }

  queryAabb(bounds: WorldBounds): T[] {
    collisionCounters.broadPhaseQueries += 1;
    const keys = this.keysForAabb(bounds);
    const seen = new Set<T>();
    const out: T[] = [];
    for (const k of keys) {
      const bucket = this.cells.get(k);
      if (!bucket) continue;
      for (const c of bucket) {
        if (seen.has(c)) continue;
        seen.add(c);
        if (aabbOverlaps(c.aabb, bounds)) out.push(c);
      }
    }
    collisionCounters.candidates += out.length;
    return out;
  }

  get size(): number {
    return this.items.size;
  }
}

/** 从一组碰撞体里按 AABB 取候选（调用方手上是平铺的数组时用；带 filter 时只留满足条件的） */
export function queryAabb(
  colliders: readonly ResolvedCollider[],
  bounds: WorldBounds,
  filter?: (c: ResolvedCollider) => boolean,
): ResolvedCollider[] {
  collisionCounters.broadPhaseQueries += 1;
  const out: ResolvedCollider[] = [];
  for (const c of colliders) {
    if (!aabbOverlaps(c.aabb, bounds)) continue;
    if (filter && !filter(c)) continue;
    out.push(c);
  }
  collisionCounters.candidates += out.length;
  return out;
}

/** 计算点到线段最近点 */
function closestPointOnSegment(p: Vec2, a: Vec2, b: Vec2): Vec2 {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lenSq = abx * abx + aby * aby;
  if (lenSq < 1e-12) return a;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq));
  return { x: a.x + abx * t, y: a.y + aby * t };
}

/** 点到线段 a→b 的最短距离（公共几何，actorRoutes 的路线投影检测复用） */
export function segmentPointDistance(a: Vec2, b: Vec2, p: Vec2): number {
  const c = closestPointOnSegment(p, a, b);
  return Math.hypot(p.x - c.x, p.y - c.y);
}

function orient(a: Vec2, b: Vec2, c: Vec2): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function segmentsCross(p1: Vec2, p2: Vec2, p3: Vec2, p4: Vec2): boolean {
  const d1 = orient(p3, p4, p1);
  const d2 = orient(p3, p4, p2);
  const d3 = orient(p1, p2, p3);
  const d4 = orient(p1, p2, p4);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** 两条线段的最短距离（相交为 0） */
function segmentSegmentDistance(p1: Vec2, p2: Vec2, p3: Vec2, p4: Vec2): number {
  if (segmentsCross(p1, p2, p3, p4)) return 0;
  return Math.min(
    segmentPointDistance(p1, p2, p3),
    segmentPointDistance(p1, p2, p4),
    segmentPointDistance(p3, p4, p1),
    segmentPointDistance(p3, p4, p2),
  );
}

/** 判断点是否在 CCW 凸多边形内部 */
function pointInConvexPolygon(p: Vec2, pts: readonly Vec2[]): boolean {
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (cross < -1e-9) return false;
  }
  return true;
}

export interface PenetrationInfo {
  readonly overlapping: boolean;
  /** 从障碍指向圆心的单位法线 */
  readonly normal: Vec2;
  /** 需要推开的深度（> 0 表示重叠） */
  readonly depth: number;
}

/** 圆（actor）与 ResolvedWorldShape 的精确重叠检测与推出向量 */
export function circleVsShape(center: Vec2, radius: number, shape: ResolvedWorldShape): PenetrationInfo {
  collisionCounters.narrowPhase += 1;
  if (shape.kind === 'circle') {
    const dx = center.x - shape.cx;
    const dy = center.y - shape.cy;
    const dist = Math.hypot(dx, dy);
    const minDist = radius + shape.r;
    if (dist >= minDist) return { overlapping: false, normal: { x: 0, y: 0 }, depth: 0 };
    if (dist < 1e-9) return { overlapping: true, normal: { x: 1, y: 0 }, depth: minDist };
    return { overlapping: true, normal: { x: dx / dist, y: dy / dist }, depth: minDist - dist };
  }

  const pts = shape.points;
  if (pts.length < 3) return { overlapping: false, normal: { x: 0, y: 0 }, depth: 0 };

  if (pointInConvexPolygon(center, pts)) {
    // 圆心在多边形内部：找最近边推出
    let minEdgeDist = Infinity;
    let bestNx = 0;
    let bestNy = -1;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const ex = b.x - a.x;
      const ey = b.y - a.y;
      const len = Math.hypot(ex, ey);
      if (len < 1e-9) continue;
      // CCW 多边形外法线为 (ey/len, -ex/len)
      const nx = ey / len;
      const ny = -ex / len;
      const d = (center.x - a.x) * nx + (center.y - a.y) * ny;
      const distToEdge = -d;
      if (distToEdge < minEdgeDist) {
        minEdgeDist = distToEdge;
        bestNx = nx;
        bestNy = ny;
      }
    }
    return { overlapping: true, normal: { x: bestNx, y: bestNy }, depth: minEdgeDist + radius };
  }

  let bestDistSq = Infinity;
  let closest: Vec2 = pts[0];
  for (let i = 0; i < pts.length; i++) {
    const c = closestPointOnSegment(center, pts[i], pts[(i + 1) % pts.length]);
    const dx = center.x - c.x;
    const dy = center.y - c.y;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      closest = c;
    }
  }
  const dist = Math.sqrt(bestDistSq);
  if (dist >= radius) return { overlapping: false, normal: { x: 0, y: 0 }, depth: 0 };
  if (dist < 1e-9) return { overlapping: true, normal: { x: 0, y: 1 }, depth: radius };
  return {
    overlapping: true,
    normal: { x: (center.x - closest.x) / dist, y: (center.y - closest.y) / dist },
    depth: radius - dist,
  };
}

/** 凸多边形对凸多边形的分离轴测试：任一轴上的投影重叠不超过 eps 就算不重叠（相切不算） */
function polygonsOverlap(a: readonly Vec2[], b: readonly Vec2[], eps: number): boolean {
  for (const pts of [a, b]) {
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const q = pts[(i + 1) % pts.length];
      const nx = q.y - p.y;
      const ny = p.x - q.x;
      let aMin = Infinity;
      let aMax = -Infinity;
      let bMin = Infinity;
      let bMax = -Infinity;
      for (const v of a) {
        const d = v.x * nx + v.y * ny;
        if (d < aMin) aMin = d;
        if (d > aMax) aMax = d;
      }
      for (const v of b) {
        const d = v.x * nx + v.y * ny;
        if (d < bMin) bMin = d;
        if (d > bMax) bMax = d;
      }
      if (Math.min(aMax, bMax) - Math.max(aMin, bMin) <= eps) return false;
    }
  }
  return true;
}

/**
 * 两个世界形状是否重叠超过 eps（相切 = 重叠 0 = 不算）。纯几何，不看 mode / blocks / instanceId——
 * 实体定义查「重复世界障碍」、摆放校验、T02 随机一致性都用它。
 */
export function overlaps(a: ResolvedWorldShape, b: ResolvedWorldShape, eps = COLLISION_EPS): boolean {
  collisionCounters.narrowPhase += 1;
  if (a.kind === 'circle' && b.kind === 'circle') {
    return Math.hypot(a.cx - b.cx, a.cy - b.cy) < a.r + b.r - eps;
  }
  if (a.kind === 'circle') return circleVsShape({ x: a.cx, y: a.cy }, a.r, b).depth > eps;
  if (b.kind === 'circle') return circleVsShape({ x: b.cx, y: b.cy }, b.r, a).depth > eps;
  return polygonsOverlap(a.points, b.points, eps);
}

/**
 * 线段 from → to 上套一个半径 r 的「胶囊」是否碰到了这个形状。碰到的口径和 sweepMove 能保证检测到的一致：
 * 距离 < r − 0.1（重叠超过容差；正好相切和 0.1 以内的擦边不算）。端点在多边形里、线段穿过边、线段离某条边不足 r 都算碰到。
 */
function segmentHitsShape(from: Vec2, to: Vec2, r: number, shape: ResolvedWorldShape): boolean {
  collisionCounters.narrowPhase += 1;
  if (shape.kind === 'circle') {
    return segmentPointDistance(from, to, { x: shape.cx, y: shape.cy }) < r + shape.r - COLLISION_EPS;
  }
  const pts = shape.points;
  if (pts.length < 3) return false;
  if (pointInConvexPolygon(from, pts) || pointInConvexPolygon(to, pts)) return true;
  const limit = r - COLLISION_EPS;
  for (let i = 0; i < pts.length; i++) {
    if (segmentSegmentDistance(from, to, pts[i], pts[(i + 1) % pts.length]) < limit) return true;
  }
  return false;
}

/**
 * 角色圆心从 from 直线走到 to，整段（含两端）都不会和任何阻挡它的 solid 碰撞体重叠超过 0.1。
 * 口径和 sweepMove 对齐：返回 false 的扫掠一定会被挡（子步上限保证重叠超过 0.1 的接触必有采样点落在里面）；
 * 返回 true 时扫掠仍可能在 ≤ 0.1 的擦边上被采样到、顺势滑一下（终点照样合法）。零长度线段 = 只看那一点。
 * 放行名单和层规则与 sweepMove 一致。
 */
export function isSegmentClear(
  from: Vec2,
  to: Vec2,
  footprint: ActorFootprint,
  colliders: readonly ResolvedCollider[],
  ignoreInstanceIds?: ReadonlySet<string>,
): boolean {
  const r = footprint.radius;
  const bounds: WorldBounds = {
    minX: Math.min(from.x, to.x) - r,
    minY: Math.min(from.y, to.y) - r,
    maxX: Math.max(from.x, to.x) + r,
    maxY: Math.max(from.y, to.y) + r,
  };
  for (const c of colliders) {
    if (!blocksLayer(c, footprint.layer, ignoreInstanceIds)) continue;
    if (!aabbOverlaps(c.aabb, bounds)) continue;
    if (segmentHitsShape(from, to, r, c.shape)) return false;
  }
  return true;
}

/**
 * 调用方给 sweepMove 做有界查询（registry.queryMapColliders）时该用的范围：直线走廊之外还得容下切向滑移——
 * 撞到斜边以后剩下的位移沿边的方向走，事先不知道往哪偏，最远能走到起点 / 终点周围 |delta| 的地方。
 * 少了这段余量，滑过去撞到的实体根本不在候选里，终点就可能压在它上面。
 */
export function sweepQueryBounds(from: Vec2, delta: Vec2, footprint: ActorFootprint): WorldBounds {
  // 余量：每次接触推出多走 0.01，一帧最多 ⌈|delta| / 子步⌉ 次接触，再留 2 的零头
  const reach = Math.hypot(delta.x, delta.y) * 1.01 + footprint.radius + 2;
  return {
    minX: Math.min(from.x, from.x + delta.x) - reach,
    minY: Math.min(from.y, from.y + delta.y) - reach,
    maxX: Math.max(from.x, from.x + delta.x) + reach,
    maxY: Math.max(from.y, from.y + delta.y) + reach,
  };
}

export function canOccupy(
  pos: Vec2,
  footprint: ActorFootprint,
  colliders: readonly ResolvedCollider[],
  ignoreInstanceIds?: ReadonlySet<string>,
): boolean {
  const r = footprint.radius;
  const query: WorldBounds = circleAabb(pos.x, pos.y, r);
  for (const c of colliders) {
    if (!blocksLayer(c, footprint.layer, ignoreInstanceIds)) continue;
    if (!aabbOverlaps(c.aabb, query)) continue;
    const hit = circleVsShape(pos, r, c.shape);
    if (hit.overlapping && hit.depth > COLLISION_EPS) return false;
  }
  return true;
}

export interface SweepMoveResult {
  readonly pos: Vec2;
  readonly moved: number;
  readonly blocked: boolean;
  readonly hitInstanceIds: readonly string[];
  readonly normal: Vec2 | null;
}

/** 这一点上压得最深的那个阻挡碰撞体（没有重叠 = null） */
function deepestOverlap(
  x: number,
  y: number,
  r: number,
  relevant: readonly ResolvedCollider[],
): { hit: PenetrationInfo; collider: ResolvedCollider } | null {
  let deepest: { hit: PenetrationInfo; collider: ResolvedCollider } | null = null;
  for (const c of relevant) {
    const hit = circleVsShape({ x, y }, r, c.shape);
    if (hit.overlapping && (!deepest || hit.depth > deepest.hit.depth)) deepest = { hit, collider: c };
  }
  return deepest;
}

/**
 * sweepMove 的子步上限（世界单位）。两个约束取小：
 * - 穿不过：≤ r/2（圆心永远在障碍外面，推出的法线一定指向来的那一侧）；
 * - 擦得到：≤ 2·√(2r·ε − ε²)（ε = COLLISION_EPS）。每个子步只在终点采样，一段直线离凸角最近的那一点可能落在两个采样点之间；
 *   采样点离角点至少 √(d² + (s/2)²)（d = 最近距离、s = 子步长），要保证重叠超过 ε 的一擦（d < r − ε）至少有一个采样点
 *   落在重叠里（√(d² + s²/4) < r），代入就是 s ≤ 2·√(2rε − ε²)。
 */
export function sweepSubStep(radius: number): number {
  const r = Math.max(1, radius);
  return Math.max(SWEEP_MIN_SUBSTEP, Math.min(r * SWEEP_STEP_RADIUS_RATIO, 2 * Math.sqrt(2 * r * COLLISION_EPS - COLLISION_EPS * COLLISION_EPS)));
}

/**
 * 连续扫掠移动（防高速穿障 + 切向滑动）。
 *
 * 子步上限见 sweepSubStep（57 号 §4.2「确定性 TOI 或等效扫掠」里选的等效扫掠），设身位半径 r、子步位移 s：
 * - 穿不过（s ≤ r/2）：某一子步之前圆心离每个 solid 形状 ≥ r（上一位置合法），走一个子步后圆心离它 ≥ r/2 > 0，
 *   所以圆心永远在形状外面——推出的法线一定指向来的那一侧，不会从背面被推出去；推出量 ≤ r/2 + 0.01，
 *   推出之后离任何别的形状仍 ≥ r/2 − 0.01 > 0，圆心照样在外面。不管墙 / 桌腿多薄、dt 多长、速度多高，都不会穿过。
 * - 擦得到：重叠超过 0.1 的接触一定落在某个采样点上，不会被漏过去（漏掉的只有 ≤ 0.1 的擦边，在容差之内）。
 * 每次接触沿法线推出（深度 + 0.01 的安全余量）并把剩余位移投影到切线方向（贴墙 / 贴桌滑移），一个子步最多 4 次接触迭代；
 * 4 次之后还有重叠（极尖的夹角）就退回这一子步之前的合法位置停住——所以只要起点合法，终点一定合法，不会无限循环。
 */
export function sweepMove(
  from: Vec2,
  delta: Vec2,
  footprint: ActorFootprint,
  colliders: readonly ResolvedCollider[],
  ignoreInstanceIds?: ReadonlySet<string>,
): SweepMoveResult {
  collisionCounters.sweeps += 1;
  const totalDist = Math.hypot(delta.x, delta.y);
  if (totalDist < 1e-6) {
    return { pos: { x: from.x, y: from.y }, moved: 0, blocked: false, hitInstanceIds: [], normal: null };
  }

  const r = Math.max(1, footprint.radius);
  const blocking = colliders.filter((c) => blocksLayer(c, footprint.layer, ignoreInstanceIds));
  // 扫掠范围（含滑移余量，见 sweepQueryBounds）里一个会挡的实体都没有：整段放开走
  const corridor = sweepQueryBounds({ x: from.x, y: from.y }, delta, footprint);
  const candidates = blocking.filter((c) => aabbOverlaps(c.aabb, corridor));
  if (candidates.length === 0) {
    const to = { x: from.x + delta.x, y: from.y + delta.y };
    return { pos: to, moved: totalDist, blocked: false, hitInstanceIds: [], normal: null };
  }

  const maxStep = sweepSubStep(r);
  const steps = Math.max(1, Math.ceil(totalDist / maxStep));
  // 候选边走边发现：一个子步走 maxStep、推出最多 r/2 + 0.01、圆本身再伸 r——只把这一子步真碰得到的实体放进窄相，
  // 滑移拐到哪里就发现到哪里，不按直线走廊预算（斜边上滑出去 20 单位撞到走廊外的实体，以前是漏掉的）
  const reach = maxStep + r * 1.5 + 0.05;
  const relevant: ResolvedCollider[] = [];
  const seen = new Set<ResolvedCollider>();
  const local: { minX: number; minY: number; maxX: number; maxY: number } = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  const discover = (x: number, y: number): void => {
    local.minX = x - reach;
    local.minY = y - reach;
    local.maxX = x + reach;
    local.maxY = y + reach;
    for (const c of candidates) {
      if (!seen.has(c) && aabbOverlaps(c.aabb, local)) {
        seen.add(c);
        relevant.push(c);
      }
    }
  };
  discover(from.x, from.y);
  let curX = from.x;
  let curY = from.y;
  let remDx = delta.x;
  let remDy = delta.y;
  let blocked = false;
  let lastNormal: Vec2 | null = null;
  const hitSet = new Set<string>();
  /** 窄相之前先把这一点够得着的实体发现进来（候选点离上一个位置不超过一个子步 + 几次推出） */
  const deepestAt = (x: number, y: number): { hit: PenetrationInfo; collider: ResolvedCollider } | null => {
    discover(x, y);
    return deepestOverlap(x, y, r, relevant);
  };

  for (let s = 0; s < steps; s++) {
    collisionCounters.sweepSteps += 1;
    const frac = 1 / (steps - s);
    const stepDx = remDx * frac;
    const stepDy = remDy * frac;
    remDx -= stepDx;
    remDy -= stepDy;

    let candX = curX + stepDx;
    let candY = curY + stepDy;
    let stalled = false;
    for (let iter = 0; iter < MAX_SLIDE_ITERATIONS; iter++) {
      const deepest = deepestAt(candX, candY);
      if (!deepest) break;
      blocked = true;
      hitSet.add(deepest.collider.instanceId);
      const { normal, depth } = deepest.hit;
      lastNormal = normal;
      // 推出穿透 + 微小安全余量
      const push = depth + 0.01;
      candX += normal.x * push;
      candY += normal.y * push;
      // 将剩余速度投影到切线方向，实现平滑贴墙/贴桌滑移
      const vn = remDx * normal.x + remDy * normal.y;
      if (vn < 0) {
        remDx -= vn * normal.x;
        remDy -= vn * normal.y;
      }
      if (iter === MAX_SLIDE_ITERATIONS - 1 && deepestAt(candX, candY)) stalled = true;
    }
    if (stalled) break; // 退回这一子步之前的合法位置（cur 没动）
    curX = candX;
    curY = candY;
    if (Math.hypot(remDx, remDy) < 1e-9) break;
  }

  const moved = Math.hypot(curX - from.x, curY - from.y);
  return {
    pos: { x: curX, y: curY },
    moved,
    blocked,
    hitInstanceIds: [...hitSet],
    normal: lastNormal,
  };
}

/** 初始重叠/旧档恢复：螺旋搜索最近合法脚点 */
export function resolvePenetration(
  pos: Vec2,
  footprint: ActorFootprint,
  colliders: readonly ResolvedCollider[],
  maxRadius = 120,
  step = 6,
): Vec2 | null {
  if (canOccupy(pos, footprint, colliders)) return { x: pos.x, y: pos.y };
  for (let rad = step; rad <= maxRadius; rad += step) {
    const samples = Math.max(8, Math.round((2 * Math.PI * rad) / step));
    for (let i = 0; i < samples; i++) {
      const a = (i / samples) * Math.PI * 2;
      const cand = { x: pos.x + Math.cos(a) * rad, y: pos.y + Math.sin(a) * rad };
      if (canOccupy(cand, footprint, colliders)) return cand;
    }
  }
  return null;
}

/** 57 补充 2：窄门洞软避让防互卡死锁 */
export interface SoftAvoidanceActor {
  readonly id: string;
  readonly pos: Vec2;
  readonly radius: number;
  /** 优先级：player > npc > pet */
  readonly priority: number;
  inNarrowPassage?: boolean;
  blockedMs?: number;
}

export function shouldYieldInNarrowPassage(self: SoftAvoidanceActor, other: SoftAvoidanceActor): boolean {
  if (self.priority >= other.priority) return false;
  return Boolean(self.inNarrowPassage || other.inNarrowPassage || (self.blockedMs ?? 0) >= DOORWAY_DEADLOCK_MS);
}

/**
 * 动态层里的一个角色（EntityGeometryRegistry.upsertActor 登记，moveActor 每帧写回位置）。
 * 它就是一个 SoftAvoidanceActor（radius = footprint.radius），直接喂给 stepActorSoftCollision / shouldYieldInNarrowPassage。
 */
export interface DynamicActor extends SoftAvoidanceActor {
  readonly mapId: string;
  readonly footprint: ActorFootprint;
  /** 世界脚点（对象身份不变，moveActor 改它的 x / y） */
  readonly pos: Vec2;
  /** 连续被别的角色挡住多久（毫秒）：移动层把 stepActorSoftCollision 的结果写回来；没被挡的帧是 0 */
  blockedMs: number;
  /** 这一帧脚下是不是窄道 / 门洞（两个角色并排放不下）：同样由移动层写回 */
  inNarrowPassage: boolean;
}

/** 这一点上放不下一个半径 radius 的圆 = 窄道 / 门洞：只看会挡 layers 这些层的 solid 碰撞体（默认所有角色层） */
export function isNarrowPassage(
  pos: Vec2,
  radius: number,
  colliders: readonly ResolvedCollider[],
  layers: readonly string[] = ACTOR_LAYERS,
): boolean {
  const query = circleAabb(pos.x, pos.y, radius);
  for (const c of colliders) {
    if (c.mode !== 'solid') continue;
    if (!c.blocks.includes('*') && !c.blocks.some((b) => layers.includes(b))) continue;
    if (!aabbOverlaps(c.aabb, query)) continue;
    if (circleVsShape(pos, radius, c.shape).depth > COLLISION_EPS) return true;
  }
  return false;
}

/** 和自己压着的另一个角色：normal 从对方指向自己，depth 是两个圆重叠的深度 */
export interface ActorContact {
  readonly other: SoftAvoidanceActor;
  readonly normal: Vec2;
  readonly depth: number;
}

/** 和自己圆重叠超过容差的全部角色，压得最深的在前（纯几何，不看优先级） */
export function actorContacts(self: SoftAvoidanceActor, others: readonly SoftAvoidanceActor[]): ActorContact[] {
  const out: ActorContact[] = [];
  for (const other of others) {
    if (other.id === self.id) continue;
    const dx = self.pos.x - other.pos.x;
    const dy = self.pos.y - other.pos.y;
    const dist = Math.hypot(dx, dy);
    const depth = self.radius + other.radius - dist;
    if (depth <= COLLISION_EPS) continue;
    const normal = dist < 1e-9 ? { x: 0, y: -1 } : { x: dx / dist, y: dy / dist };
    out.push({ other, normal, depth });
  }
  return out.sort((a, b) => b.depth - a.depth);
}

export interface ActorSoftStep {
  /** 挡住自己的那个接触（没有 = null） */
  readonly contact: ActorContact | null;
  /** 这一帧想走的位移正压着对方（想动、而且方向朝对方）才算被挡；站着不动接触不算 */
  readonly blocked: boolean;
  /** 连续被挡时长：被挡就累加 dtMs，没被挡清零 */
  readonly blockedMs: number;
  /** 自己和对方在这一刻并排放不下（门洞 / 窄道），见 isNarrowPassage */
  readonly inNarrowPassage: boolean;
  /** 该给谁让路：优先级比自己高、而且在窄道里或自己已被挡 ≥ DOORWAY_DEADLOCK_MS 的那个接触（取优先级最高的）；不用让 = null */
  readonly yieldTo: SoftAvoidanceActor | null;
}

/**
 * 角色之间的软碰撞，一帧一次：谁挡着我、我被挡了多久、这里是不是窄道、该不该给谁让路。
 * 移动层（stepActorMotion / PetFollower / NPC）每帧在硬碰撞扫掠之后调它，把 blockedMs / inNarrowPassage 写回自己的 DynamicActor，
 * yieldTo 非空时把那个角色的 id 加进 ignoreInstanceIds 放行一阵（让路多久由调用方的计时决定）。
 * others 是动态层里附近的别的角色（registry.queryMapActors），colliders 是这一点附近的静态碰撞体（不含角色）。
 */
export function stepActorSoftCollision(
  self: SoftAvoidanceActor,
  others: readonly SoftAvoidanceActor[],
  opts: {
    /** 这一帧想走的位移（硬碰撞扫掠之前的计划位移）：零向量 = 站着不动 */
    readonly intended: Vec2;
    readonly colliders: readonly ResolvedCollider[];
    readonly dtMs: number;
    /** 上一帧累计的连续被挡时长（自己的 blockedMs） */
    readonly blockedMs: number;
    /** 窄道判定看哪些层的碰撞体（默认所有角色层） */
    readonly layers?: readonly string[];
  },
): ActorSoftStep {
  const contacts = actorContacts(self, others);
  const moving = Math.hypot(opts.intended.x, opts.intended.y) > 1e-9;
  const blocking = moving ? contacts.find((c) => opts.intended.x * c.normal.x + opts.intended.y * c.normal.y < 0) : undefined;
  const blocked = Boolean(blocking);
  const blockedMs = blocked ? Math.max(0, opts.blockedMs) + Math.max(0, opts.dtMs) : 0;
  const contact = blocking ?? contacts[0] ?? null;
  let inNarrowPassage = false;
  if (contact) {
    const mid = {
      x: (self.pos.x + contact.other.pos.x) / 2,
      y: (self.pos.y + contact.other.pos.y) / 2,
    };
    inNarrowPassage = isNarrowPassage(mid, self.radius + contact.other.radius, opts.colliders, opts.layers);
  }
  const selfState: SoftAvoidanceActor = { ...self, blockedMs, inNarrowPassage };
  let yieldTo: SoftAvoidanceActor | null = null;
  for (const c of contacts) {
    if (!shouldYieldInNarrowPassage(selfState, c.other)) continue;
    if (!yieldTo || c.other.priority > yieldTo.priority) yieldTo = c.other;
  }
  return { contact, blocked, blockedMs, inNarrowPassage, yieldTo };
}

/** 角色在动态层里的碰撞体样子（mode solid：别的角色默认把它当硬障碍，让路时按 instanceId 放行） */
export function actorColliderOf(actor: Pick<DynamicActor, 'id' | 'footprint' | 'pos'>): ResolvedCollider {
  const r = actor.footprint.radius;
  return {
    id: 'body',
    instanceId: actor.id,
    defId: `actor_${actor.footprint.layer}`,
    mode: 'solid',
    group: 'actor',
    blocks: ACTOR_BLOCKS,
    shape: { kind: 'circle', cx: actor.pos.x, cy: actor.pos.y, r },
    aabb: circleAabb(actor.pos.x, actor.pos.y, r),
  };
}
