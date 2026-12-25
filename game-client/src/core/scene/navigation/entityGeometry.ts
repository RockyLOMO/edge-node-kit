/**
 * 57 号 M1：唯一实体定义与世界几何解析契约（纯逻辑，零 DOM / 存储 / 网络依赖）。
 *
 * - 碰撞随实体定义（局部坐标），实例只提供世界变换（x, y, rotation, scaleX, scaleY）与状态；
 * - 变换顺序固定：局部缩放 → 旋转/镜像 → 世界平移；
 * - anchor.facing 随 scaleX < 0 镜像与 rotation 同步变换；
 * - 伪 3D 家具的四个朝向是四张不同的画，不能把一个朝向的形状盲转 90°：定义用 variants 按朝向 / 状态给出各自的局部几何，
 *   resolvePoseVariant 替实例选好，选中的朝向变体不再转一次（见 resolveEntityGeometry）；
 * - 形状只收 rect / circle / ellipse / 凸多边形：凹形、退化（零面积）、非有限坐标、非正尺寸在定义处报错并指名是哪个部件；
 * - 物理计算只到世界平面坐标，不受 viewBox、DPR、相机缩放影响。
 */
import type { FacingDir } from '../../types';
import type { Vec2 } from '../../home/roomNav';
import type { WorldBounds } from '../contracts';

export type ColliderMode = 'solid' | 'trigger' | 'none';

export type GeometryShape =
  | { readonly kind: 'rect'; readonly cx: number; readonly cy: number; readonly w: number; readonly h: number }
  | { readonly kind: 'circle'; readonly cx: number; readonly cy: number; readonly r: number }
  | { readonly kind: 'ellipse'; readonly cx: number; readonly cy: number; readonly rx: number; readonly ry: number }
  | { readonly kind: 'polygon'; readonly points: readonly Vec2[] };

export interface ColliderPart {
  readonly id: string;
  readonly mode: ColliderMode;
  readonly shape?: GeometryShape;
  readonly group: string;
  readonly blocks: readonly string[];
  /** 由实例 state 解析的可选开关键（如 'open'），为真时此 collider 停用 */
  readonly disabledWhenStateKey?: string;
  /** 可选：仅当实例位于指定物理位置时生效（默认仅 'floor' 生效，手持/桌面/收纳无独立地面阻挡） */
  readonly activeLocations?: readonly EntityPhysicalLocation[];
}

export type EntityPhysicalLocation = 'floor' | 'hand' | 'surface' | 'container' | 'storage';

export type LocalAnchorKind = 'approach' | 'seat' | 'sleep' | 'surface' | 'grip' | 'portal';

export interface LocalAnchor {
  readonly id: string;
  readonly kind: LocalAnchorKind;
  readonly point: Vec2;
  readonly facing?: FacingDir;
  readonly clearance?: number;
}

/**
 * 定义的一个姿态 / 状态变体：自己的局部碰撞体 / 摆放 / 锚点（没写的字段沿用定义本体）。
 * - facing：实例 rotation 折算出来的朝向（0 → up、90 → right、180 → down、270 → left）等于它才选中；几何按「已经朝这个方向画好」
 *   的局部坐标给，实例的 rotation 被这一选择消耗掉、不再转一次（镜像仍然照常翻）；
 * - when：实例 state 里这些键的值全部相等才选中（开门后的门叶、推出来的推车）；这种变体不消耗 rotation。
 * 多个都匹配时取声明顺序里最后一个（更具体的写在后面）。
 */
export interface GeometryPoseVariant {
  readonly id: string;
  readonly facing?: FacingDir;
  readonly when?: Readonly<Record<string, unknown>>;
  readonly colliders?: readonly ColliderPart[];
  readonly placement?: readonly GeometryShape[];
  readonly anchors?: readonly LocalAnchor[];
  readonly depthOffset?: number;
}

export interface GeometryDef {
  readonly defId: string;
  readonly assetId: string;
  readonly origin: 'ground-anchor';
  readonly colliders: readonly ColliderPart[];
  readonly placement: readonly GeometryShape[];
  readonly anchors: readonly LocalAnchor[];
  readonly depthOffset: number;
  /** 非阻挡实体必须声明明确理由（供审计门禁核查） */
  readonly nonSolidReason?: string;
  readonly variants?: readonly GeometryPoseVariant[];
}

export interface EntityTransform {
  readonly x: number;
  readonly y: number;
  /** 顺时针旋转角度（度），支持任意有限角度及 0/90/180/270 */
  readonly rotation: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export interface GeometryInstance {
  readonly instanceId: string;
  readonly defId: string;
  readonly mapId: string;
  readonly transform: EntityTransform;
  readonly location?: EntityPhysicalLocation;
  readonly state?: Readonly<Record<string, unknown>>;
}

export interface ResolvedCollider {
  readonly id: string;
  readonly instanceId: string;
  readonly defId: string;
  readonly mode: ColliderMode;
  readonly group: string;
  readonly blocks: readonly string[];
  /** 统一转为世界空间凸多边形或圆（非均匀缩放/旋转后精确表达，不退化为粗外接矩形） */
  readonly shape: ResolvedWorldShape;
  readonly aabb: WorldBounds;
}

export type ResolvedWorldShape =
  | { readonly kind: 'circle'; readonly cx: number; readonly cy: number; readonly r: number }
  | { readonly kind: 'polygon'; readonly points: readonly Vec2[] };

export interface ResolvedAnchor {
  readonly id: string;
  readonly kind: LocalAnchorKind;
  readonly point: Vec2;
  readonly facing?: FacingDir;
  readonly clearance?: number;
}

export interface ResolvedEntityGeometry {
  readonly instanceId: string;
  readonly defId: string;
  readonly mapId: string;
  readonly location: EntityPhysicalLocation;
  readonly origin: Vec2;
  readonly depthY: number;
  readonly colliders: readonly ResolvedCollider[];
  readonly placement: readonly ResolvedWorldShape[];
  readonly anchors: readonly ResolvedAnchor[];
  readonly bounds: WorldBounds;
  /** 选中的变体（'base' = 定义本体）和实例朝向 */
  readonly variantId: string;
  readonly facing: FacingDir;
}

/** 圆 → 椭圆（非均匀缩放）时的多边形边数：20 边的内接误差 = r·(1 − cos(π/20)) ≈ 0.012r，r ≤ 40 时 ≤ 0.5u（57 号 §4.2） */
const ELLIPSE_SEGMENTS = 20;
const CLOCKWISE_FACING: readonly FacingDir[] = ['up', 'right', 'down', 'left'];
const FACING_DEGREES: Readonly<Record<FacingDir, number>> = { up: 0, right: 90, down: 180, left: 270 };

/** 实例朝向：rotation 折成四向（顺时针 up → right → down → left）；不是 90 的整数倍时取最近的 */
export function facingOfRotation(rotationDeg: number): FacingDir {
  const normalized = ((rotationDeg % 360) + 360) % 360;
  return CLOCKWISE_FACING[Math.round(normalized / 90) % 4];
}

/**
 * 小屋家具的四向 rotation 索引（0 / 1 / 2 / 3）→ 实体变换的顺时针角度：0 不转、1 转 90、2 转 180、3 转 270。
 * 只收 0..3 的整数，别的值直接报错（把角度误当索引传进来是最常见的错）。
 */
export function decodeFourWayRotation(index: number): number {
  if (!Number.isInteger(index) || index < 0 || index > 3) {
    throw new Error(`decodeFourWayRotation: expected a four-way index 0..3, got ${index}`);
  }
  return index * 90;
}

/**
 * 旧场景变换（SceneTransform）里的 rotation → 实体变换角度。SceneTransform.rotation 一直是四向索引，但类型是 number；
 * 这里定死规则：0..3 的整数按索引 ×90，其他有限数按角度原样用，没给就看 facing（up 0 / right 90 / down 180 / left 270）。
 */
export function decodeSceneRotation(rotation: number | undefined, facing?: FacingDir): number {
  if (rotation !== undefined) {
    if (!Number.isFinite(rotation)) throw new Error(`decodeSceneRotation: non-finite rotation ${rotation}`);
    if (Number.isInteger(rotation) && rotation >= 0 && rotation <= 3) return rotation * 90;
    return rotation;
  }
  return facing ? FACING_DEGREES[facing] : 0;
}

/**
 * 将局部朝向按水平镜像（scaleX < 0）和顺时针旋转角度同步变换到世界朝向。
 * 变换顺序与几何一致：先局部缩放（镜像），再旋转。
 */
export function transformFacing(
  facing: FacingDir | undefined,
  rotationDeg: number,
  scaleX: number,
  scaleY = 1,
): FacingDir | undefined {
  if (!facing) return undefined;
  let dir: FacingDir = facing;
  if (scaleX < 0) {
    if (dir === 'left') dir = 'right';
    else if (dir === 'right') dir = 'left';
  }
  if (scaleY < 0) {
    if (dir === 'up') dir = 'down';
    else if (dir === 'down') dir = 'up';
  }
  const normalized = ((rotationDeg % 360) + 360) % 360;
  const quarterTurns = Math.round(normalized / 90) % 4;
  const idx = CLOCKWISE_FACING.indexOf(dir);
  if (idx < 0) return dir;
  return CLOCKWISE_FACING[(idx + quarterTurns) % 4];
}

/** 局部点 → 世界点：局部缩放 → 旋转 → 平移 */
export function toWorldPoint(local: Vec2, t: EntityTransform): Vec2 {
  const sx = local.x * t.scaleX;
  const sy = local.y * t.scaleY;
  const rad = (t.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: sx * cos - sy * sin + t.x,
    y: sx * sin + sy * cos + t.y,
  };
}

/** 世界点 → 局部点（toWorldPoint 的逆变换） */
export function toLocalPoint(world: Vec2, t: EntityTransform): Vec2 {
  const dx = world.x - t.x;
  const dy = world.y - t.y;
  const rad = (-t.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = dx * cos - dy * sin;
  const ry = dx * sin + dy * cos;
  return {
    x: rx / t.scaleX,
    y: ry / t.scaleY,
  };
}

/** 有向面积 ×2（CCW 为正） */
function polygonArea2(pts: readonly Vec2[]): number {
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  return area2;
}

/**
 * 一个局部形状是否合法：尺寸为正、坐标有限、多边形至少三点且不退化（零面积）且是凸的。
 * ctx 是报错时的前缀（定义 / 部件），让注册失败的信息能直接指到要改的那一项。
 */
export function validateGeometryShape(shape: GeometryShape, ctx: string): string[] {
  const finite = (...values: number[]): boolean => values.every((v) => Number.isFinite(v));
  const positive = (name: string, v: number): string[] | null =>
    Number.isFinite(v) && v > 0 ? null : [`${ctx}: ${name} must be a finite number > 0, got ${v}`];
  if (shape.kind === 'rect') {
    if (!finite(shape.cx, shape.cy)) return [`${ctx}: rect centre is not finite`];
    return positive('rect width', shape.w) ?? positive('rect height', shape.h) ?? [];
  }
  if (shape.kind === 'circle') {
    if (!finite(shape.cx, shape.cy)) return [`${ctx}: circle centre is not finite`];
    return positive('circle radius', shape.r) ?? [];
  }
  if (shape.kind === 'ellipse') {
    if (!finite(shape.cx, shape.cy)) return [`${ctx}: ellipse centre is not finite`];
    return positive('ellipse rx', shape.rx) ?? positive('ellipse ry', shape.ry) ?? [];
  }
  const pts = shape.points;
  if (pts.length < 3) return [`${ctx}: polygon needs at least 3 points, got ${pts.length}`];
  for (let i = 0; i < pts.length; i++) {
    if (!finite(pts[i].x, pts[i].y)) return [`${ctx}: polygon point ${i} is not finite`];
  }
  const area2 = polygonArea2(pts);
  if (Math.abs(area2) < 1e-9) return [`${ctx}: degenerate polygon (zero area / all points collinear)`];
  const sign = area2 > 0 ? 1 : -1;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const c = pts[(i + 2) % pts.length];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (cross * sign < -1e-9) {
      return [
        `${ctx}: concave polygon (turns the other way at vertex ${(i + 1) % pts.length}); ` +
          'split it into convex parts (several ColliderParts) or use rect / ellipse',
      ];
    }
  }
  return [];
}

function assertValidShape(shape: GeometryShape, ctx: string): void {
  const errors = validateGeometryShape(shape, ctx);
  if (errors.length > 0) throw new Error(`Invalid geometry shape: ${errors.join('; ')}`);
}

function shapeToWorld(shape: GeometryShape, t: EntityTransform, ctx: string): ResolvedWorldShape {
  assertValidShape(shape, ctx);
  const uniformScale = Math.abs(Math.abs(t.scaleX) - Math.abs(t.scaleY)) < 1e-6;
  if (shape.kind === 'circle' && uniformScale) {
    const center = toWorldPoint({ x: shape.cx, y: shape.cy }, t);
    return { kind: 'circle', cx: center.x, cy: center.y, r: shape.r * Math.abs(t.scaleX) };
  }
  if (shape.kind === 'rect') {
    const hw = shape.w / 2;
    const hh = shape.h / 2;
    const corners: Vec2[] = [
      { x: shape.cx - hw, y: shape.cy - hh },
      { x: shape.cx + hw, y: shape.cy - hh },
      { x: shape.cx + hw, y: shape.cy + hh },
      { x: shape.cx - hw, y: shape.cy + hh },
    ];
    return { kind: 'polygon', points: ensureCCW(corners.map((p) => toWorldPoint(p, t))) };
  }
  if (shape.kind === 'circle' || shape.kind === 'ellipse') {
    const rx = shape.kind === 'circle' ? shape.r : shape.rx;
    const ry = shape.kind === 'circle' ? shape.r : shape.ry;
    const pts: Vec2[] = [];
    for (let i = 0; i < ELLIPSE_SEGMENTS; i++) {
      const a = (i / ELLIPSE_SEGMENTS) * Math.PI * 2;
      pts.push(toWorldPoint({ x: shape.cx + Math.cos(a) * rx, y: shape.cy + Math.sin(a) * ry }, t));
    }
    return { kind: 'polygon', points: ensureCCW(pts) };
  }
  return { kind: 'polygon', points: ensureCCW(shape.points.map((p) => toWorldPoint(p, t))) };
}

/** 镜像后多边形绕向会翻转，统一归一化为 CCW 供 SAT/碰撞法线使用 */
function ensureCCW(points: Vec2[]): Vec2[] {
  if (points.length < 3) return points;
  return polygonArea2(points) < 0 ? points.reverse() : points;
}

export function computeWorldShapeAabb(shape: ResolvedWorldShape): WorldBounds {
  if (shape.kind === 'circle') {
    return {
      minX: shape.cx - shape.r,
      minY: shape.cy - shape.r,
      maxX: shape.cx + shape.r,
      maxY: shape.cy + shape.r,
    };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of shape.points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

const PHYSICAL_LOCATIONS: readonly EntityPhysicalLocation[] = ['floor', 'hand', 'surface', 'container', 'storage'];
const ANCHOR_KINDS: readonly LocalAnchorKind[] = ['approach', 'seat', 'sleep', 'surface', 'grip', 'portal'];

function validateParts(parts: readonly ColliderPart[], ctx: string, errors: string[]): void {
  const ids = new Set<string>();
  for (const part of parts) {
    if (!part.id) errors.push(`${ctx}: collider id is required`);
    else if (ids.has(part.id)) errors.push(`${ctx}: duplicate collider id "${part.id}"`);
    ids.add(part.id);
    if (part.mode !== 'solid' && part.mode !== 'trigger' && part.mode !== 'none') {
      errors.push(`${ctx}/${part.id}: invalid collider mode`);
    }
    if (part.mode !== 'none' && !part.shape) {
      errors.push(`${ctx}/${part.id}: non-none collider must define shape`);
    }
    if (part.shape) errors.push(...validateGeometryShape(part.shape, `${ctx}/${part.id}`));
    for (const loc of part.activeLocations ?? []) {
      if (!PHYSICAL_LOCATIONS.includes(loc)) errors.push(`${ctx}/${part.id}: unknown physical location "${loc}"`);
    }
  }
}

function validateAnchors(anchors: readonly LocalAnchor[], ctx: string, errors: string[]): void {
  const ids = new Set<string>();
  for (const a of anchors) {
    if (!a.id) errors.push(`${ctx}: anchor id is required`);
    else if (ids.has(a.id)) errors.push(`${ctx}: duplicate anchor id "${a.id}"`);
    ids.add(a.id);
    if (!ANCHOR_KINDS.includes(a.kind)) errors.push(`${ctx}/${a.id}: unknown anchor kind "${a.kind}"`);
    if (!Number.isFinite(a.point.x) || !Number.isFinite(a.point.y)) errors.push(`${ctx}/${a.id}: anchor point is not finite`);
    if (a.clearance !== undefined && !(Number.isFinite(a.clearance) && a.clearance >= 0)) {
      errors.push(`${ctx}/${a.id}: clearance must be a finite number >= 0`);
    }
  }
}

export function validateGeometryDef(def: GeometryDef): string[] {
  const errors: string[] = [];
  if (!def.defId) errors.push('defId is required');
  if (!def.assetId) errors.push('assetId is required');
  if (def.origin !== 'ground-anchor') errors.push(`${def.defId}: origin must be 'ground-anchor'`);
  if (!Array.isArray(def.colliders) || def.colliders.length === 0) {
    errors.push(`${def.defId}: colliders must declare at least one ColliderPart (solid/trigger/none)`);
  }
  validateParts(def.colliders, def.defId, errors);
  const ctx = def.defId;
  for (const s of def.placement) errors.push(...validateGeometryShape(s, `${ctx}/placement`));
  validateAnchors(def.anchors, ctx, errors);
  if (!Number.isFinite(def.depthOffset)) errors.push(`${ctx}: depthOffset is not finite`);
  const variantIds = new Set<string>();
  for (const v of def.variants ?? []) {
    if (!v.id) errors.push(`${ctx}: variant id is required`);
    else if (variantIds.has(v.id)) errors.push(`${ctx}: duplicate variant id "${v.id}"`);
    else if (v.id === 'base') errors.push(`${ctx}: variant id "base" is reserved for the definition itself`);
    variantIds.add(v.id);
    const vctx = `${ctx}/variant ${v.id}`;
    if (v.facing !== undefined && !CLOCKWISE_FACING.includes(v.facing)) errors.push(`${vctx}: unknown facing "${v.facing}"`);
    if (v.colliders) validateParts(v.colliders, vctx, errors);
    for (const s of v.placement ?? []) errors.push(...validateGeometryShape(s, `${vctx}/placement`));
    if (v.anchors) validateAnchors(v.anchors, vctx, errors);
    if (v.depthOffset !== undefined && !Number.isFinite(v.depthOffset)) errors.push(`${vctx}: depthOffset is not finite`);
  }
  return errors;
}

export function validateGeometryInstance(instance: GeometryInstance): string[] {
  const errors: string[] = [];
  const { x, y, rotation, scaleX, scaleY } = instance.transform;
  if (!instance.instanceId) errors.push('instanceId is required');
  if (!instance.defId) errors.push(`${instance.instanceId}: defId is required`);
  if (!instance.mapId) errors.push(`${instance.instanceId}: mapId is required`);
  if (!Number.isFinite(x) || !Number.isFinite(y)) errors.push(`${instance.instanceId}: non-finite position`);
  if (!Number.isFinite(rotation)) errors.push(`${instance.instanceId}: non-finite rotation`);
  if (!Number.isFinite(scaleX) || Math.abs(scaleX) < 1e-6) errors.push(`${instance.instanceId}: invalid scaleX`);
  if (!Number.isFinite(scaleY) || Math.abs(scaleY) < 1e-6) errors.push(`${instance.instanceId}: invalid scaleY`);
  if (instance.location !== undefined && !PHYSICAL_LOCATIONS.includes(instance.location)) {
    errors.push(`${instance.instanceId}: unknown physical location "${instance.location}"`);
  }
  return errors;
}

/** 替实例选好的那一份局部几何 */
export interface PoseVariant {
  /** 'base' = 定义本体 */
  readonly id: string;
  /** 实例朝向（rotation 折算成四向） */
  readonly facing: FacingDir;
  readonly rotationDeg: number;
  readonly mirrored: boolean;
  /** 朝向变体已经按这个朝向画好：实例的 rotation 被消耗掉，几何直接摆；状态变体 / 定义本体不消耗 */
  readonly consumesRotation: boolean;
  readonly colliders: readonly ColliderPart[];
  readonly placement: readonly GeometryShape[];
  readonly anchors: readonly LocalAnchor[];
  readonly depthOffset: number;
}

/**
 * 姿态 / 状态变体的选择：按实例 rotation 折算的朝向和 state 挑定义里最后一个匹配的 variants 项
 * （facing 要相等、when 里每个键要和 state 相等；不写的条件 = 任意），没有匹配的就是定义本体（'base'）。
 */
export function resolvePoseVariant(def: GeometryDef, instance: GeometryInstance): PoseVariant {
  const t = instance.transform;
  const facing = facingOfRotation(t.rotation);
  const state = instance.state ?? {};
  let chosen: GeometryPoseVariant | null = null;
  for (const v of def.variants ?? []) {
    if (v.facing !== undefined && v.facing !== facing) continue;
    if (v.when && !Object.entries(v.when).every(([key, value]) => state[key] === value)) continue;
    chosen = v;
  }
  return {
    id: chosen?.id ?? 'base',
    facing,
    rotationDeg: t.rotation,
    mirrored: t.scaleX < 0,
    consumesRotation: chosen?.facing !== undefined,
    colliders: chosen?.colliders ?? def.colliders,
    placement: chosen?.placement ?? def.placement,
    anchors: chosen?.anchors ?? def.anchors,
    depthOffset: chosen?.depthOffset ?? def.depthOffset,
  };
}

/**
 * 解析实体实例的世界几何：
 * - 位置生命周期约束：floor 按定义激活碰撞；hand / surface / container / storage 无独立地面阻挡；
 * - state 开关：disabledWhenStateKey 为真时停用对应 collider（例如开门后门叶不再阻挡）；
 * - 变体：resolvePoseVariant 选中的那份局部几何；朝向变体已经按朝向画好，实例的 rotation 不再转一次。
 */
export function resolveEntityGeometry(def: GeometryDef, instance: GeometryInstance): ResolvedEntityGeometry {
  const variant = resolvePoseVariant(def, instance);
  const raw = instance.transform;
  const t: EntityTransform = variant.consumesRotation ? { ...raw, rotation: 0 } : raw;
  const location: EntityPhysicalLocation = instance.location ?? 'floor';
  const state = instance.state ?? {};

  const colliders: ResolvedCollider[] = [];
  let minX = t.x;
  let minY = t.y;
  let maxX = t.x;
  let maxY = t.y;

  const includeBounds = (b: WorldBounds) => {
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  };

  for (const part of variant.colliders) {
    if (part.mode === 'none' || !part.shape) continue;
    const allowedLocations = part.activeLocations ?? ['floor'];
    if (!allowedLocations.includes(location)) continue;
    if (part.disabledWhenStateKey && Boolean(state[part.disabledWhenStateKey])) continue;
    const worldShape = shapeToWorld(part.shape, t, `${def.defId}/${part.id}`);
    const aabb = computeWorldShapeAabb(worldShape);
    includeBounds(aabb);
    colliders.push({
      id: part.id,
      instanceId: instance.instanceId,
      defId: def.defId,
      mode: part.mode,
      group: part.group,
      blocks: part.blocks,
      shape: worldShape,
      aabb,
    });
  }

  const placement = variant.placement.map((s) => {
    const ws = shapeToWorld(s, t, `${def.defId}/placement`);
    includeBounds(computeWorldShapeAabb(ws));
    return ws;
  });

  const anchors: ResolvedAnchor[] = variant.anchors.map((a) => ({
    id: a.id,
    kind: a.kind,
    point: toWorldPoint(a.point, t),
    facing: transformFacing(a.facing, t.rotation, t.scaleX, t.scaleY),
    clearance: a.clearance,
  }));

  return {
    instanceId: instance.instanceId,
    defId: def.defId,
    mapId: instance.mapId,
    location,
    origin: { x: t.x, y: t.y },
    depthY: t.y + variant.depthOffset * Math.abs(t.scaleY),
    colliders,
    placement,
    anchors,
    bounds: { minX, minY, maxX, maxY },
    variantId: variant.id,
    facing: variant.facing,
  };
}
