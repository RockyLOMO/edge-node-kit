/**
 * 57 号 M5：开发模式实体几何与碰撞调试图层（仅开发构建 + ?collisionDebug=1 启用，生产构建 tree-shake）。
 *
 * - 零每帧 DOM 布局读取（不调用 getBoundingClientRect / getBBox / getComputedStyle）：
 *   碰撞体、锚点、导航细格只在 geometryRevision 变化时整块重建一次，角色脚印 / 待走路经 / 真实 trace 只在变化时写属性；
 * - 显示实例 ID / defId、世界碰撞轮廓、actor footprint（圆：物理体型就是圆，画的就是 ActorFootprint.radius）、导航细格（一级膨胀带 / 实体占地）、站位锚点、待走路经、几何 revision；
 * - 默认关闭，不影响正式存档，不暴露给儿童玩家。roomSimulation 用 import.meta.env.DEV 守着的动态 import 挂它；
 *   五张公共地图（银行 / 超市 / 美容院 / 公交公司 / 小镇）同样在 DEV 分支里动态 import 后调 loadCollisionDebugLayer，
 *   生产包里连这个模块的字符串都不存在。
 */
import { worldShapeMarkup } from '../rendering/worldShape';
import type { EntityGeometryRegistry } from '../../../core/scene/entityRegistry';
import { circleVsShape, overlaps, type ActorFootprint } from '../../../core/scene/navigation/collision';
import type { NavGrid, Vec2 } from '../../../core/home/roomNav';
import type { ResolvedCollider, ResolvedWorldShape } from '../../../core/scene/navigation/entityGeometry';

export interface CollisionDebugOptions {
  readonly enabled: boolean;
  readonly showColliders?: boolean;
  readonly showAnchors?: boolean;
  readonly showActorFootprint?: boolean;
  /** 导航细格：实体占地灰色、一级膨胀带橙色 */
  readonly showNavGrid?: boolean;
  /** 待走路经（蓝）和上一帧的真实 trace（紫） */
  readonly showPath?: boolean;
  /** 在碰撞体左上角标 instanceId · defId */
  readonly showLabels?: boolean;
  /** 注册表动态层的角色（别的 NPC / 小伙伴 / 居民）：虚线圆，只在角色集合变化时重建、移动时只写 cx / cy */
  readonly showActors?: boolean;
  /** 最近接触法线：角色 footprint 与碰撞体真正重叠时画箭头、法线分量和穿透深度 */
  readonly showNormals?: boolean;
  /** 测试实体：平移 / 旋转 / 缩放的同一个矩形，实时显示与静态碰撞体的重叠数（不影响存档） */
  readonly showTestEntity?: boolean;
  /** 开发调参面板（图层开关、暂停 / 单步、测试实体变换）；无 DOM body 的单测环境自动跳过 */
  readonly showControls?: boolean;
}

/** 同一个测试实体：世界坐标平移 + 旋转角（度）+ 等比缩放 */
export interface CollisionDebugTestEntity {
  readonly x: number;
  readonly y: number;
  readonly rotationDeg: number;
  readonly scale: number;
}

/** 宿主提供的真实场景模拟控制：Pause 暂停模拟时钟 / 运动更新，Step 推进一帧固定步长，Resume 恢复 */
export interface CollisionDebugSimulation {
  pause(): void;
  resume(): void;
  /** 模拟暂停时请求推进恰好一帧模拟（等价于运行时固定步长 tick） */
  step(): void;
  isPaused?(): boolean;
}

/** 暂停语义：simulation = 真实场景模拟已暂停（时钟 / 运动不动，单步推进一帧模拟）；observation = 宿主没有模拟钩子，只冻结调试图层观察 */
export type CollisionDebugPauseScope = 'simulation' | 'observation';

export interface CollisionDebugRuntimeState {
  readonly paused: boolean;
  readonly pauseScope: CollisionDebugPauseScope;
  readonly options: CollisionDebugOptions;
  readonly testEntity: CollisionDebugTestEntity | null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

const MARKUP_DEFAULTS: CollisionDebugOptions = {
  enabled: true,
  showColliders: true,
  showAnchors: true,
  showActorFootprint: true,
  showActors: true,
  showNormals: true,
  showTestEntity: false,
};

export const DEFAULT_COLLISION_DEBUG_OPTIONS: CollisionDebugOptions = {
  ...MARKUP_DEFAULTS,
  showNavGrid: true,
  showPath: true,
  showLabels: false,
  showControls: true,
};

export function isCollisionDebugEnabled(search = typeof window !== 'undefined' ? window.location.search : ''): boolean {
  if (!search) return false;
  return new URLSearchParams(search).get('collisionDebug') === '1';
}

const f1 = (n: number): string => n.toFixed(1);

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** 一个碰撞体的世界轮廓（data 属性带实例 / 定义 / 部件 id，方便在开发者工具里查） */
function colliderMarkup(c: ResolvedCollider, labeled: boolean): string {
  const stroke = c.mode === 'solid' ? '#ef4444' : '#3b82f6';
  const fill = c.mode === 'solid' ? 'rgba(239,68,68,0.18)' : 'rgba(59,130,246,0.14)';
  const attrs = `data-instance-id="${escapeAttr(c.instanceId)}" data-def-id="${escapeAttr(c.defId)}" data-collider-id="${escapeAttr(c.id)}"`;
  const shape = worldShapeMarkup(c.shape, `fill="${fill}" stroke="${stroke}" stroke-width="1.5"`);
  const label = labeled
    ? `<text x="${f1(c.aabb.minX)}" y="${f1(c.aabb.minY - 2)}" font-size="7" fill="#7f1d1d" style="paint-order:stroke" stroke="#ffffff" stroke-width="2">${escapeAttr(`${c.instanceId} · ${c.defId}`)}</text>`
    : '';
  return `<g ${attrs}>${shape}${label}</g>`;
}

const ANCHOR_STYLE: Readonly<Record<string, { readonly fill: string; readonly stroke: string; readonly shape: 'circle' | 'square' }>> = {
  approach: { fill: '#10b981', stroke: '#065f46', shape: 'circle' },
  seat: { fill: '#0ea5e9', stroke: '#075985', shape: 'square' },
  sleep: { fill: '#8b5cf6', stroke: '#5b21b6', shape: 'square' },
  surface: { fill: '#14b8a6', stroke: '#115e59', shape: 'circle' },
  grip: { fill: '#f59e0b', stroke: '#92400e', shape: 'circle' },
  portal: { fill: '#ec4899', stroke: '#9d174d', shape: 'square' },
};

/** 站位 / 座位 / 睡位 / 台面 / 抓握点 / 传送门（触发区域）按 kind 区分颜色与形状，带 data-anchor-kind */
function anchorMarkup(registry: EntityGeometryRegistry, mapId: string): string {
  const parts: string[] = [];
  for (const { instanceId, anchor } of registry.queryMapAnchors(mapId)) {
    const style = ANCHOR_STYLE[anchor.kind] ?? ANCHOR_STYLE.approach!;
    const id = escapeAttr(`${instanceId}#${anchor.id}`);
    const common = `fill="${style.fill}" stroke="${style.stroke}" stroke-width="1" data-anchor-id="${id}" data-anchor-kind="${escapeAttr(anchor.kind)}"`;
    const shape = style.shape === 'square'
      ? `<rect x="${f1(anchor.point.x - 3.5)}" y="${f1(anchor.point.y - 3.5)}" width="7" height="7" ${common}/>`
      : `<circle cx="${f1(anchor.point.x)}" cy="${f1(anchor.point.y)}" r="3.5" ${common}/>`;
    parts.push(shape);
  }
  return parts.join('');
}

function navGridMarkup(nav: CollisionDebugScene['nav']): string {
  if (!nav) return '';
  const parts: string[] = [];
  const cs = nav.exact.cellSize ?? 20;
  const ox = nav.exact.originX ?? 0;
  const oy = nav.exact.originY ?? 0;
  for (let r = 0; r < nav.exact.rows; r++) {
    const exactRow = nav.exact.walkable[r];
    const inflatedRow = nav.inflated.walkable[r];
    for (let c = 0; c < nav.exact.cols; c++) {
      if (exactRow[c]) {
        if (!inflatedRow[c]) parts.push(`<rect class="xw-collision-debug-cell is-band" x="${ox + c * cs}" y="${oy + r * cs}" width="${cs}" height="${cs}" fill="rgba(245,158,11,0.16)"/>`);
      } else {
        parts.push(`<rect class="xw-collision-debug-cell is-blocked" x="${ox + c * cs}" y="${oy + r * cs}" width="${cs}" height="${cs}" fill="rgba(75,85,99,0.22)"/>`);
      }
    }
  }
  return parts.join('');
}

/** 动态层里的一个角色：虚线圆（半径 = 它的身位），data-actor-id 方便在开发者工具里查 */
function actorMarkup(id: string, pos: Vec2, radius: number): string {
  return `<circle class="xw-collision-debug-actor" data-actor-id="${escapeAttr(id)}" cx="${f1(pos.x)}" cy="${f1(pos.y)}" r="${f1(radius)}" fill="rgba(37,99,235,0.10)" stroke="#2563eb" stroke-width="1.2" stroke-dasharray="3 2"/>`;
}

function pathPoints(points: readonly Vec2[]): string {
  return points.map((p) => `${f1(p.x)},${f1(p.y)}`).join(' ');
}

export interface CollisionContact {
  readonly instanceId: string;
  readonly defId: string;
  readonly colliderId: string;
  /** 从碰撞体指向角色的推出法线（与 circleVsShape 同义） */
  readonly normal: Vec2;
  readonly depth: number;
}

/** 角色 footprint 与附近碰撞体的最深真实重叠：只需传入空间索引按角色包围盒查出的候选 */
export function deepestContact(pos: Vec2, radius: number, colliders: readonly ResolvedCollider[]): CollisionContact | null {
  let best: CollisionContact | null = null;
  for (const c of colliders) {
    const hit = circleVsShape(pos, radius, c.shape);
    if (!hit.overlapping) continue;
    if (!best || hit.depth > best.depth) {
      best = { instanceId: c.instanceId, defId: c.defId, colliderId: c.id, normal: hit.normal, depth: hit.depth };
    }
  }
  return best;
}

function contactMarkup(contact: CollisionContact, pos: Vec2, radius: number): string {
  const len = radius + 18;
  const x2 = pos.x + contact.normal.x * len;
  const y2 = pos.y + contact.normal.y * len;
  const label = `n(${contact.normal.x.toFixed(2)}, ${contact.normal.y.toFixed(2)}) d=${contact.depth.toFixed(1)}`;
  return (
    `<g class="xw-collision-debug-contact" data-contact-instance="${escapeAttr(contact.instanceId)}" data-contact-collider="${escapeAttr(contact.colliderId)}" data-normal-x="${f1(contact.normal.x)}" data-normal-y="${f1(contact.normal.y)}" data-depth="${f1(contact.depth)}">` +
    `<line x1="${f1(pos.x)}" y1="${f1(pos.y)}" x2="${f1(x2)}" y2="${f1(y2)}" stroke="#dc2626" stroke-width="2"/>` +
    `<circle cx="${f1(x2)}" cy="${f1(y2)}" r="2.5" fill="#dc2626"/>` +
    `<text x="${f1(pos.x + 6)}" y="${f1(pos.y - radius - 4)}" font-size="7" fill="#991b1b" stroke="#ffffff" stroke-width="2" style="paint-order:stroke">${escapeAttr(label)}</text>` +
    `</g>`
  );
}

const TEST_ENTITY_HALF_W = 13;
const TEST_ENTITY_HALF_H = 17;

function clampTestScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(4, Math.max(0.25, scale));
}

/** 测试实体的世界轮廓（同一个矩形经平移 / 旋转 / 等比缩放；clamp 保证不出现 0 / NaN 退化形状） */
export function testEntityShape(entity: CollisionDebugTestEntity): { readonly points: readonly Vec2[]; readonly shape: ResolvedWorldShape; readonly aabb: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number }; readonly radius: number } {
  const scale = clampTestScale(entity.scale);
  const x = Number.isFinite(entity.x) ? entity.x : 0;
  const y = Number.isFinite(entity.y) ? entity.y : 0;
  const rotationDeg = Number.isFinite(entity.rotationDeg) ? entity.rotationDeg : 0;
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const local: readonly Vec2[] = [
    { x: -TEST_ENTITY_HALF_W, y: -TEST_ENTITY_HALF_H },
    { x: TEST_ENTITY_HALF_W, y: -TEST_ENTITY_HALF_H },
    { x: TEST_ENTITY_HALF_W, y: TEST_ENTITY_HALF_H },
    { x: -TEST_ENTITY_HALF_W, y: TEST_ENTITY_HALF_H },
  ];
  const points = local.map((pt) => {
    const sx = pt.x * scale;
    const sy = pt.y * scale;
    return { x: x + sx * cos - sy * sin, y: y + sx * sin + sy * cos };
  });
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of points) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  const shape: ResolvedWorldShape = { kind: 'polygon', points };
  return { points, shape, aabb: { minX, minY, maxX, maxY }, radius: Math.hypot(TEST_ENTITY_HALF_W, TEST_ENTITY_HALF_H) * scale };
}

/** 测试实体与静态碰撞体的重叠数（只查测试实体包围盒内的候选） */
export function testEntityOverlapCount(registry: EntityGeometryRegistry, mapId: string, entity: CollisionDebugTestEntity): number {
  const outline = testEntityShape(entity);
  const pad = 1;
  const candidates = registry.queryMapColliders(mapId, {
    minX: outline.aabb.minX - pad,
    minY: outline.aabb.minY - pad,
    maxX: outline.aabb.maxX + pad,
    maxY: outline.aabb.maxY + pad,
  });
  let count = 0;
  for (const c of candidates) {
    if (overlaps(outline.shape, c.shape)) count += 1;
  }
  return count;
}

export function buildTestEntityMarkup(registry: EntityGeometryRegistry, mapId: string, entity: CollisionDebugTestEntity): string {
  const outline = testEntityShape(entity);
  const hits = testEntityOverlapCount(registry, mapId, entity);
  const fill = hits > 0 ? 'rgba(239,68,68,0.20)' : 'rgba(13,148,136,0.16)';
  const stroke = hits > 0 ? '#dc2626' : '#0f766e';
  const center = { x: entity.x, y: entity.y };
  const rad = (entity.rotationDeg * Math.PI) / 180;
  const tip = { x: center.x + Math.cos(rad) * (outline.radius + 6), y: center.y + Math.sin(rad) * (outline.radius + 6) };
  const label = `test x=${f1(entity.x)} y=${f1(entity.y)} r=${Math.round(entity.rotationDeg)}° s=${clampTestScale(entity.scale).toFixed(2)} hit=${hits}`;
  return (
    `<g class="xw-collision-debug-test-entity" data-test-entity="true" data-x="${f1(entity.x)}" data-y="${f1(entity.y)}" data-rotation="${Math.round(entity.rotationDeg)}" data-scale="${clampTestScale(entity.scale).toFixed(2)}" data-overlap-count="${hits}">` +
    `<polygon points="${pathPoints(outline.points)}" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-dasharray="4 2"/>` +
    `<line x1="${f1(center.x)}" y1="${f1(center.y)}" x2="${f1(tip.x)}" y2="${f1(tip.y)}" stroke="${stroke}" stroke-width="1"/>` +
    `<circle cx="${f1(center.x)}" cy="${f1(center.y)}" r="1.5" fill="${stroke}"/>` +
    `<text x="${f1(outline.aabb.minX)}" y="${f1(outline.aabb.minY - 3)}" font-size="7" fill="#134e4a" stroke="#ffffff" stroke-width="2" style="paint-order:stroke">${escapeAttr(label)}</text>` +
    `</g>`
  );
}

/**
 * 一次性生成整段调试图层的 SVG 字符串（无状态，可在测试里检查内容）。
 * actor 给了就画出它的 footprint；nav / from / path / trace 给了就画细格和路经。
 */
export function buildCollisionDebugSvgMarkup(
  registry: EntityGeometryRegistry,
  mapId: string,
  actor?: { pos: Vec2; footprint: ActorFootprint },
  opts: CollisionDebugOptions = MARKUP_DEFAULTS,
  extra?: { nav?: CollisionDebugScene['nav']; from?: Vec2; path?: readonly Vec2[]; trace?: readonly Vec2[]; testEntity?: CollisionDebugTestEntity | null },
): string {
  if (!opts.enabled) return '';
  const revision = registry.geometryRevision(mapId);
  const parts: string[] = [`<g class="xw-collision-debug" pointer-events="none" opacity="0.82" data-geometry-revision="${revision}">`];
  if (opts.showNavGrid) parts.push(`<g class="xw-collision-debug-nav">${navGridMarkup(extra?.nav)}</g>`);
  if (opts.showColliders !== false) {
    parts.push(`<g class="xw-collision-debug-colliders">${registry.queryMapColliders(mapId).map((c) => colliderMarkup(c, opts.showLabels === true)).join('')}</g>`);
  }
  if (opts.showAnchors !== false) {
    parts.push(`<g class="xw-collision-debug-anchors">${anchorMarkup(registry, mapId)}</g>`);
  }
  if (opts.showActors !== false && registry.listActors(mapId).length) {
    parts.push(`<g class="xw-collision-debug-actors">${registry.listActors(mapId).map((a) => actorMarkup(a.id, a.pos, a.radius)).join('')}</g>`);
  }
  if (opts.showPath && extra) {
    const from = extra.from;
    if (extra.path && extra.path.length && from) {
      parts.push(`<polyline class="xw-collision-debug-path" points="${pathPoints([from, ...extra.path])}" fill="none" stroke="#2563eb" stroke-width="1.6" stroke-dasharray="4 3"/>`);
    }
    if (extra.trace && extra.trace.length > 1) {
      parts.push(`<polyline class="xw-collision-debug-trace" points="${pathPoints(extra.trace)}" fill="none" stroke="#7c3aed" stroke-width="1.6"/>`);
    }
  }
  if (opts.showTestEntity === true && extra?.testEntity) {
    parts.push(`<g class="xw-collision-debug-test">${buildTestEntityMarkup(registry, mapId, extra.testEntity)}</g>`);
  }
  if (opts.showActorFootprint !== false && actor) {
    parts.push(
      `<circle class="xw-collision-debug-footprint" cx="${f1(actor.pos.x)}" cy="${f1(actor.pos.y)}" r="${f1(actor.footprint.radius)}" fill="rgba(245,158,11,0.22)" stroke="#d97706" stroke-width="1.5"/>`,
    );
    if (opts.showNormals !== false) {
      const r = actor.footprint.radius;
      const near = registry.queryMapColliders(mapId, { minX: actor.pos.x - r - 2, minY: actor.pos.y - r - 2, maxX: actor.pos.x + r + 2, maxY: actor.pos.y + r + 2 });
      const contact = deepestContact(actor.pos, r, near);
      if (contact) parts.push(`<g class="xw-collision-debug-normals">${contactMarkup(contact, actor.pos, r)}</g>`);
    }
  }
  parts.push('</g>');
  return parts.join('');
}

/** 调试图层每帧要读的东西：都由 roomSimulation 用闭包给，图层自己不持有角色状态 */
export interface CollisionDebugScene {
  readonly registry: EntityGeometryRegistry;
  readonly mapId: string;
  readonly footprint: ActorFootprint;
  /** 导航细格（可选） */
  readonly nav?: { readonly inflated: NavGrid; readonly exact: NavGrid } | null;
  /** 主角脚点（没有就返回 null） */
  actorPos(): Vec2 | null;
  /** 待走路经（不含起点）和上一帧真实走过的点 */
  path?(): readonly Vec2[];
  trace?(): readonly Vec2[];
  /** 真实场景模拟控制（SceneRuntime 的 pauseSimulation / requestSimulationStep / resumeSimulation）；没有 = 只能冻结调试图层观察 */
  readonly simulation?: CollisionDebugSimulation;
}

export interface CollisionDebugLayer {
  /** 每帧调用：几何版本变了才重建静态部分，角色 / 路经 / 法线 / 测试实体变了才写对应节点 */
  sync(): void;
  /** 图层开关 / 测试实体 / 暂停状态（不改存档；有 simulation 钩子时暂停的是真实模拟，否则只冻结调试图层观察） */
  setOptions(patch: Partial<CollisionDebugOptions>): void;
  setPaused(paused: boolean): void;
  /** 暂停时推进一次：有 simulation 钩子时请求一帧真实模拟；否则只放行下一次调试 sync；未暂停时无效果 */
  step(): void;
  setTestEntity(entity: CollisionDebugTestEntity | null): void;
  getState(): CollisionDebugRuntimeState;
  dispose(): void;
}

function structKeyOf(o: CollisionDebugOptions): string {
  return [
    o.enabled,
    o.showColliders !== false,
    o.showAnchors !== false,
    o.showActorFootprint !== false,
    o.showNavGrid === true,
    o.showPath === true,
    o.showLabels === true,
    o.showActors !== false,
    o.showNormals !== false,
    o.showTestEntity === true,
  ].join('|');
}

function pausedMarkup(stepCount: number, pauseScope: CollisionDebugPauseScope): string {
  const label =
    pauseScope === 'simulation'
      ? `PAUSED · simulation frozen · step ${stepCount}`
      : `PAUSED · debug observation only · step ${stepCount}`;
  const width = pauseScope === 'simulation' ? 190 : 226;
  return (
    `<rect x="8" y="20" width="${width}" height="20" rx="4" fill="rgba(127,29,29,0.88)"/>` +
    `<text x="14" y="34" font-size="10" fill="#ffffff" data-debug-paused="true" data-debug-pause-scope="${pauseScope}">${label}</text>`
  );
}

/**
 * 五张公共地图挂调试层的入口（小屋自己接）：调用处用 import.meta.env.DEV 守着动态 import 本模块，这里再问一次网址；
 * 没带 ?collisionDebug=1 就不建图层（开发构建里模块照常加载，只有几 KB）。生产构建里 import.meta.env.DEV 是 false，
 * 动态 import 那一段是死代码，整个模块不进包。
 */
export function loadCollisionDebugLayer(svg: SVGSVGElement, scene: CollisionDebugScene, opts: Partial<CollisionDebugOptions> = {}): CollisionDebugLayer | null {
  if (!isCollisionDebugEnabled()) return null;
  const layer = createCollisionDebugLayer(svg, scene, opts);
  layer.sync();
  return layer;
}

interface DebugPanelApi {
  setOptions(patch: Partial<CollisionDebugOptions>): void;
  setPaused(paused: boolean): void;
  step(): void;
  getState(): CollisionDebugRuntimeState;
  actorPos(): Vec2 | null;
  setTestEntity(entity: CollisionDebugTestEntity | null): void;
}

/** 开发调参面板：纯 DOM 控件，只在真实浏览器（有 document.body）里挂；不进入每帧 sync，不触发每帧布局读取 */
function attachControls(api: DebugPanelApi): () => void {
  const doc = typeof document !== 'undefined' ? (document as unknown as {
    body?: { appendChild(node: unknown): void };
    createElement?: (tag: string) => {
      textContent: string;
      type?: string;
      checked?: boolean;
      value?: string;
      step?: string;
      min?: string;
      max?: string;
      addEventListener(type: string, fn: () => void): void;
      appendChild(node: unknown): void;
      setAttribute(name: string, value: string): void;
      remove(): void;
      style?: { cssText: string };
    };
  }) : undefined;
  if (!doc?.body || typeof doc.createElement !== 'function') return () => undefined;
  const el = (tag: string, text?: string, style?: string): ReturnType<NonNullable<typeof doc.createElement>> => {
    const node = doc.createElement!(tag);
    if (text !== undefined) node.textContent = text;
    if (style) node.setAttribute('style', style);
    return node;
  };
  const panel = el('div', undefined, 'position:fixed;top:64px;right:12px;z-index:9999;pointer-events:auto;background:rgba(255,255,255,0.95);border:1px solid #94a3b8;border-radius:8px;padding:8px;font:11px/1.4 system-ui,sans-serif;color:#0f172a;width:224px;box-shadow:0 4px 16px rgba(0,0,0,0.18);user-select:none');
  panel.setAttribute('data-collision-debug-panel', 'true');
  panel.appendChild(el('div', 'Collision debug · 57 M5', 'font-weight:700;margin-bottom:4px'));
  const row = (labelText: string): { wrap: ReturnType<NonNullable<typeof doc.createElement>>; input: ReturnType<NonNullable<typeof doc.createElement>> } => {
    const wrap = el('div', undefined, 'display:flex;align-items:center;gap:6px;margin:2px 0');
    wrap.appendChild(el('span', labelText, 'flex:1'));
    return { wrap, input: el('input') };
  };
  const layers: Array<[string, keyof CollisionDebugOptions]> = [
    ['Colliders / 碰撞体', 'showColliders'],
    ['Anchors / 站位座位触发区', 'showAnchors'],
    ['Actor footprint / 身位', 'showActorFootprint'],
    ['Nav grid / 导航细格', 'showNavGrid'],
    ['Path + trace / 路径轨迹', 'showPath'],
    ['Actors / 其他角色', 'showActors'],
    ['Normals / 最近接触法线', 'showNormals'],
    ['Labels / ID 标签', 'showLabels'],
    ['Test entity / 测试实体', 'showTestEntity'],
  ];
  const optOn = (key: keyof CollisionDebugOptions): boolean => {
    const v = api.getState().options[key];
    return key === 'showTestEntity' || key === 'showNavGrid' || key === 'showPath' || key === 'showLabels' ? v === true : v !== false;
  };
  for (const [label, key] of layers) {
    const { wrap, input } = row(label);
    input.type = 'checkbox';
    input.checked = optOn(key);
    input.addEventListener('change', () => {
      api.setOptions({ [key]: input.checked } as Partial<CollisionDebugOptions>);
      if (key === 'showTestEntity' && input.checked && !api.getState().testEntity) {
        const p = api.actorPos();
        api.setTestEntity({ x: p?.x ?? 0, y: p?.y ?? 0, rotationDeg: 0, scale: 1 });
        syncTestInputs();
      }
    });
    wrap.appendChild(input);
    panel.appendChild(wrap);
  }
  const pauseScope = api.getState().pauseScope;
  const pauseIdleLabel = pauseScope === 'simulation' ? 'Pause scene 暂停模拟' : 'Pause layer 冻结观察';
  const pauseActiveLabel = pauseScope === 'simulation' ? 'Resume scene 继续模拟' : 'Resume layer 继续观察';
  const stepLabel = pauseScope === 'simulation' ? 'Step 单步模拟' : 'Step 单步观察';
  panel.appendChild(
    el(
      'div',
      pauseScope === 'simulation'
        ? 'Pause / Step 控制真实场景模拟（单步固定 1/60s）'
        : 'Pause / Step 只冻结调试图层观察（没有模拟钩子）',
      'color:#475569;margin:0 0 4px',
    ),
  );
  const buttons = el('div', undefined, 'display:flex;gap:6px;margin:6px 0');
  const pauseBtn = el('button', pauseIdleLabel, 'flex:1;padding:3px 6px;border:1px solid #94a3b8;border-radius:5px;background:#f8fafc;cursor:pointer');
  const stepBtn = el('button', stepLabel, 'flex:1;padding:3px 6px;border:1px solid #94a3b8;border-radius:5px;background:#f8fafc;cursor:pointer');
  buttons.appendChild(pauseBtn);
  buttons.appendChild(stepBtn);
  panel.appendChild(buttons);
  const testInputs: Array<{ key: 'x' | 'y' | 'rotationDeg' | 'scale'; input: ReturnType<NonNullable<typeof doc.createElement>> }> = [];
  const testRows: Array<['x' | 'y' | 'rotationDeg' | 'scale', string, string, string]> = [
    ['x', 'x', '-20', '20'],
    ['y', 'y', '-20', '20'],
    ['rotationDeg', 'rot°', '-180', '180'],
    ['scale', 'scale×', '0.25', '4'],
  ];
  const applyTest = (): void => {
    const cur = api.getState().testEntity ?? { x: 0, y: 0, rotationDeg: 0, scale: 1 };
    const next: { x: number; y: number; rotationDeg: number; scale: number } = { ...cur };
    for (const t of testInputs) {
      const v = Number(t.input.value);
      if (Number.isFinite(v)) next[t.key] = t.key === 'scale' ? Math.min(4, Math.max(0.25, v)) : v;
    }
    api.setOptions({ showTestEntity: true });
    api.setTestEntity(next);
  };
  const syncTestInputs = (): void => {
    const cur = api.getState().testEntity ?? { x: 0, y: 0, rotationDeg: 0, scale: 1 };
    for (const t of testInputs) {
      const v = cur[t.key];
      t.input.value = t.key === 'scale' ? v.toFixed(2) : t.key === 'rotationDeg' ? String(Math.round(v)) : v.toFixed(0);
    }
  };
  for (const [key, label, min, max] of testRows) {
    const { wrap, input } = row(label);
    input.type = 'number';
    input.step = key === 'scale' ? '0.05' : key === 'rotationDeg' ? '5' : '1';
    input.min = min;
    input.max = max;
    input.setAttribute('style', 'width:64px');
    input.addEventListener('change', applyTest);
    wrap.appendChild(input);
    panel.appendChild(wrap);
    testInputs.push({ key, input });
  }
  pauseBtn.addEventListener('click', () => {
    const next = !api.getState().paused;
    api.setPaused(next);
    pauseBtn.textContent = next ? pauseActiveLabel : pauseIdleLabel;
  });
  stepBtn.addEventListener('click', () => api.step());
  doc.body.appendChild(panel);
  syncTestInputs();
  return () => panel.remove();
}

/**
 * 把调试图层挂到房间 SVG 上（放在最后一层之上）。挂在 svg 最后一个子节点，
 * 房间 SVG 被整块替换后由调用方用新的 svg 重新创建；只是子树被重画时 sync() 会自己重新挂上。
 */
export function createCollisionDebugLayer(
  svg: SVGSVGElement,
  scene: CollisionDebugScene,
  opts: Partial<CollisionDebugOptions> = {},
): CollisionDebugLayer {
  let o: CollisionDebugOptions = { ...DEFAULT_COLLISION_DEBUG_OPTIONS, ...opts };
  let root: SVGGElement | null = null;
  let staticGroup: SVGGElement | null = null;
  let footprintEl: SVGCircleElement | null = null;
  let pathEl: SVGPolylineElement | null = null;
  let traceEl: SVGPolylineElement | null = null;
  let normalsEl: SVGGElement | null = null;
  let testEl: SVGGElement | null = null;
  let pausedEl: SVGGElement | null = null;
  /** 动态层角色的圆：按角色 id 记住节点，角色集合变了整组重建，角色动了只写 cx / cy */
  let actorsGroup: SVGGElement | null = null;
  const actorEls = new Map<string, { el: SVGCircleElement; x: number; y: number }>();
  let revision = Number.NaN;
  let registry: EntityGeometryRegistry | null = null;
  let lastStructKey = '';
  let lastX = Number.NaN;
  let lastY = Number.NaN;
  let lastR = Number.NaN;
  let lastActorKey = '';
  let lastPath = '';
  let lastTrace = '';
  let lastNormalsKey = '';
  let lastNormalsRegistry: EntityGeometryRegistry | null = null;
  let lastTestRegistry: EntityGeometryRegistry | null = null;
  let lastTestKey = '';
  let lastPausedKey = '';
  let paused = false;
  let stepPending = false;
  let stepCount = 0;
  let testEntity: CollisionDebugTestEntity | null = null;
  let controlsOff: (() => void) | null = null;
  const pauseScope: CollisionDebugPauseScope = scene.simulation ? 'simulation' : 'observation';

  const unmountSvg = (): void => {
    root?.remove();
    root = null;
    staticGroup = null;
    footprintEl = null;
    pathEl = null;
    traceEl = null;
    normalsEl = null;
    testEl = null;
    pausedEl = null;
    actorsGroup = null;
    actorEls.clear();
    lastActorKey = '';
    lastPath = '';
    lastTrace = '';
    lastNormalsKey = '';
    lastNormalsRegistry = null;
    lastTestKey = '';
    lastTestRegistry = null;
    lastPausedKey = '';
    lastX = Number.NaN;
    lastY = Number.NaN;
    lastR = Number.NaN;
  };

  const mount = (): void => {
    root = document.createElementNS(SVG_NS, 'g');
    root.setAttribute('class', 'xw-collision-debug-layer');
    root.setAttribute('data-layer', 'collision-debug');
    root.setAttribute('pointer-events', 'none');
    staticGroup = document.createElementNS(SVG_NS, 'g');
    staticGroup.setAttribute('class', 'xw-collision-debug-static');
    root.appendChild(staticGroup);
    if (o.showPath) {
      pathEl = document.createElementNS(SVG_NS, 'polyline');
      pathEl.setAttribute('class', 'xw-collision-debug-path');
      pathEl.setAttribute('fill', 'none');
      pathEl.setAttribute('stroke', '#2563eb');
      pathEl.setAttribute('stroke-width', '1.6');
      pathEl.setAttribute('stroke-dasharray', '4 3');
      root.appendChild(pathEl);
      traceEl = document.createElementNS(SVG_NS, 'polyline');
      traceEl.setAttribute('class', 'xw-collision-debug-trace');
      traceEl.setAttribute('fill', 'none');
      traceEl.setAttribute('stroke', '#7c3aed');
      traceEl.setAttribute('stroke-width', '1.6');
      root.appendChild(traceEl);
    }
    if (o.showNormals !== false) {
      normalsEl = document.createElementNS(SVG_NS, 'g');
      normalsEl.setAttribute('class', 'xw-collision-debug-normals');
      root.appendChild(normalsEl);
    }
    if (o.showTestEntity === true) {
      testEl = document.createElementNS(SVG_NS, 'g');
      testEl.setAttribute('class', 'xw-collision-debug-test');
      root.appendChild(testEl);
    }
    if (o.showActorFootprint !== false) {
      // 物理体型是圆（ActorFootprint.radius，扫掠 / 栅格化都只读它）：画的就是这个圆
      footprintEl = document.createElementNS(SVG_NS, 'circle');
      footprintEl.setAttribute('class', 'xw-collision-debug-footprint');
      footprintEl.setAttribute('r', f1(scene.footprint.radius));
      footprintEl.setAttribute('fill', 'rgba(245,158,11,0.22)');
      footprintEl.setAttribute('stroke', '#d97706');
      footprintEl.setAttribute('stroke-width', '1.5');
      root.appendChild(footprintEl);
    }
    pausedEl = document.createElementNS(SVG_NS, 'g');
    pausedEl.setAttribute('class', 'xw-collision-debug-paused');
    root.appendChild(pausedEl);
    root.setAttribute('opacity', '0.82');
    svg.appendChild(root);
    lastStructKey = structKeyOf(o);
    // 强制下一次 render 重建静态部分
    revision = Number.NaN;
    registry = null;
    lastR = scene.footprint.radius;
  };

  /** 动态层角色：集合变了（有人进 / 出这张地图）整组重建；只是动了就只写各自圆心的 cx / cy（不读布局） */
  const syncActors = (rootEl: SVGGElement): void => {
    const actors = scene.registry.listActors(scene.mapId);
    const key = actors.map((a) => a.id).join('|');
    if (!actorsGroup || key !== lastActorKey) {
      lastActorKey = key;
      actorsGroup?.remove();
      actorsGroup = document.createElementNS(SVG_NS, 'g');
      actorsGroup.setAttribute('class', 'xw-collision-debug-actors');
      rootEl.appendChild(actorsGroup);
      actorEls.clear();
      for (const a of actors) {
        const el = document.createElementNS(SVG_NS, 'circle');
        el.setAttribute('class', 'xw-collision-debug-actor');
        el.setAttribute('data-actor-id', a.id);
        el.setAttribute('r', f1(a.radius));
        el.setAttribute('fill', 'rgba(37,99,235,0.10)');
        el.setAttribute('stroke', '#2563eb');
        el.setAttribute('stroke-width', '1.2');
        el.setAttribute('stroke-dasharray', '3 2');
        actorsGroup.appendChild(el);
        actorEls.set(a.id, { el, x: Number.NaN, y: Number.NaN });
      }
    }
    for (const a of actors) {
      const rec = actorEls.get(a.id);
      if (!rec || (rec.x === a.pos.x && rec.y === a.pos.y)) continue;
      rec.x = a.pos.x;
      rec.y = a.pos.y;
      rec.el.setAttribute('cx', f1(a.pos.x));
      rec.el.setAttribute('cy', f1(a.pos.y));
    }
  };

  const render = (): void => {
    if (!o.enabled) return;
    // 只读 isConnected（属性），不触发布局；svg 自己也被换掉时就不再画，等调用方用新的 svg 重建
    if (!root || !root.isConnected) {
      if (!svg.isConnected) return;
      unmountSvg();
      mount();
    }
    const structKey = structKeyOf(o);
    if (structKey !== lastStructKey) {
      unmountSvg();
      mount();
    }
    // 几何版本变了才重建静态部分：版本号 or 注册表换了（房间挪了家具后是整体重建的新注册表，版本号可能恰好相同）
    const current = scene.registry;
    const rev = current.geometryRevision(scene.mapId);
    if ((rev !== revision || current !== registry) && staticGroup) {
      revision = rev;
      registry = current;
      staticGroup.innerHTML = `<g class="xw-collision-debug-nav">${o.showNavGrid ? navGridMarkup(scene.nav) : ''}</g>` +
        `<g class="xw-collision-debug-colliders">${o.showColliders !== false ? current.queryMapColliders(scene.mapId).map((c) => colliderMarkup(c, o.showLabels === true)).join('') : ''}</g>` +
        `<g class="xw-collision-debug-anchors">${o.showAnchors !== false ? anchorMarkup(current, scene.mapId) : ''}</g>` +
        `<text class="xw-collision-debug-revision" data-geometry-revision="${rev}" x="0" y="10" font-size="9" fill="#7f1d1d">collision rev ${rev} · ${escapeAttr(scene.mapId)}</text>`;
      root!.setAttribute('data-geometry-revision', String(revision));
      actorEls.clear();
      actorsGroup = null;
      lastActorKey = '';
      lastNormalsKey = '';
      lastNormalsRegistry = null;
      lastTestKey = '';
      lastTestRegistry = null;
    }
    if (o.showActors !== false && root) syncActors(root);
    const p = scene.actorPos();
    const radius = scene.footprint.radius;
    // 身位换了（推车 / 还车）：半径跟着改，只写 r 这一个属性
    if (footprintEl && radius !== lastR) {
      lastR = radius;
      footprintEl.setAttribute('r', f1(lastR));
    }
    if (p && footprintEl && (p.x !== lastX || p.y !== lastY)) {
      lastX = p.x;
      lastY = p.y;
      footprintEl.setAttribute('transform', `translate(${f1(p.x)} ${f1(p.y)})`);
    }
    if (pathEl) {
      const path = scene.path?.() ?? [];
      const key = pathPoints(path);
      if (key !== lastPath) {
        lastPath = key;
        if (path.length && p) pathEl.setAttribute('points', pathPoints([p, ...path]));
        else pathEl.setAttribute('points', '');
      }
    }
    if (traceEl) {
      const trace = scene.trace?.() ?? [];
      const key = pathPoints(trace);
      if (key !== lastTrace) {
        lastTrace = key;
        traceEl.setAttribute('points', trace.length > 1 ? key : '');
      }
    }
    if (normalsEl) {
      const key = p ? `${p.x},${p.y},${radius},${rev},${registry === lastNormalsRegistry ? 'same' : 'new'}` : '';
      if (p && key !== lastNormalsKey) {
        lastNormalsKey = key;
        lastNormalsRegistry = registry;
        const near = current.queryMapColliders(scene.mapId, {
          minX: p.x - radius - 2,
          minY: p.y - radius - 2,
          maxX: p.x + radius + 2,
          maxY: p.y + radius + 2,
        });
        const contact = deepestContact(p, radius, near);
        normalsEl.innerHTML = contact ? contactMarkup(contact, p, radius) : '';
      } else if (!p && lastNormalsKey !== '') {
        lastNormalsKey = '';
        normalsEl.innerHTML = '';
      }
    }
    if (testEl && o.showTestEntity === true && testEntity) {
      const key = `${testEntity.x},${testEntity.y},${testEntity.rotationDeg},${testEntity.scale},${rev},${registry === lastTestRegistry ? 'same' : 'new'}`;
      if (key !== lastTestKey) {
        lastTestKey = key;
        lastTestRegistry = registry;
        testEl.innerHTML = buildTestEntityMarkup(current, scene.mapId, testEntity);
      }
    } else if (testEl && lastTestKey !== '') {
      lastTestKey = '';
      testEl.innerHTML = '';
    }
    if (pausedEl) {
      const pk = paused ? `paused:${stepCount}:${pauseScope}` : '';
      if (pk !== lastPausedKey) {
        lastPausedKey = pk;
        pausedEl.innerHTML = paused ? pausedMarkup(stepCount, pauseScope) : '';
      }
    }
  };

  const api: CollisionDebugLayer = {
    sync(): void {
      if (!o.enabled) return;
      if (paused && !stepPending) return;
      if (paused && stepPending) {
        stepPending = false;
        stepCount += 1;
      }
      render();
    },
    setOptions(patch: Partial<CollisionDebugOptions>): void {
      o = { ...o, ...patch };
      if (o.enabled) render();
    },
    setPaused(next: boolean): void {
      if (next === paused) return;
      paused = next;
      stepPending = false;
      if (paused) scene.simulation?.pause();
      else scene.simulation?.resume();
      if (o.enabled) render();
    },
    step(): void {
      if (!paused || stepPending) return;
      stepPending = true;
      scene.simulation?.step();
    },
    setTestEntity(entity: CollisionDebugTestEntity | null): void {
      testEntity = entity;
      if (o.enabled) render();
    },
    getState(): CollisionDebugRuntimeState {
      return { paused, pauseScope, options: { ...o }, testEntity: testEntity ? { ...testEntity } : null };
    },
    dispose(): void {
      unmountSvg();
      controlsOff?.();
      controlsOff = null;
    },
  };
  if (o.showControls !== false) {
    controlsOff = attachControls({
      setOptions: (patch) => api.setOptions(patch),
      setPaused: (next) => api.setPaused(next),
      step: () => api.step(),
      getState: () => api.getState(),
      actorPos: () => scene.actorPos(),
      setTestEntity: (entity) => api.setTestEntity(entity),
    });
  }
  return api;
}
