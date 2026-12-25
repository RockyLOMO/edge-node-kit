/**
 * 60 号 §3 的锚点探针：把真实渲染出来的 DOM 读成 Anchor[]，不带任何隐藏的全局状态。
 *
 * 坐标空间（Space）之间的换算全部显式、可测（U60-04）：
 * - svg：根 <svg> 的用户坐标系（viewBox 单位）。节点自身的参考点经 getCTM() 到这里；
 * - world：游戏世界坐标。本仓库的相机就是 viewBox 的原点，所以 world = svg / zoom + camera（zoom 默认 1）；
 * - css-px：屏幕 CSS 像素，节点参考点经 getScreenCTM() 直接到这里（viewBox 的缩放、居中、页面偏移全在矩阵里，不假设）；
 * - device-px：设备像素 = css-px × dpr（截图 / DPR 用）。
 *
 * 读取几何只经过 GeometryReader 这一个小抽象：浏览器实现用 getBBox / getCTM / getScreenCTM / getComputedStyle；
 * 假 DOM 实现（tests/fakeSvg.ts，不能改）解析 transform 属性、按图元属性算包围盒。两种实现读出来的值语义相同，
 * 所以 Node 单测和真实页面跑的是同一套换算。
 *
 * 缺东西就是 BLOCKED 并点名：节点找不到、几何读不到、矩阵拿不到、属性解析不出来——绝不让 undefined 变成 0。
 * 这里的值全部是观察值（真实 SVG 矩阵），不以 solver 的预期值替代。
 */
import type { Anchor, Point, ProbeResult, Space } from '../core/types.js';
import type { FakeSvgEl } from '../../fakeSvg.js';

export interface SvgMatrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export const IDENTITY_MATRIX: SvgMatrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

/** 矩阵积 A·B（列向量约定）：mulMatrix(A, B) 作用于点 = 先 B 后 A */
export function mulMatrix(A: SvgMatrix, B: SvgMatrix): SvgMatrix {
  return {
    a: A.a * B.a + A.c * B.b,
    b: A.b * B.a + A.d * B.b,
    c: A.a * B.c + A.c * B.d,
    d: A.b * B.c + A.d * B.d,
    e: A.a * B.e + A.c * B.f + A.e,
    f: A.b * B.e + A.d * B.f + A.f,
  };
}

export function applyMatrix(m: SvgMatrix, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
}

export function isFiniteMatrix(m: SvgMatrix): boolean {
  return [m.a, m.b, m.c, m.d, m.e, m.f].every((v) => Number.isFinite(v));
}

const TRANSFORM_FN = /(translate|scale|rotate|matrix)\s*\(([^)]*)\)/y;

/**
 * 解析 SVG transform 属性（translate / scale / rotate / matrix，空白或逗号分隔参数）。
 * 有不认识的函数、残渣、NaN 都返回 null：几何读不到就 BLOCKED，不猜。
 */
export function parseSvgTransform(text: string | null | undefined): SvgMatrix | null {
  if (text === undefined || text === null || text.trim() === '') return IDENTITY_MATRIX;
  let m = IDENTITY_MATRIX;
  let cursor = 0;
  const s = text.trim();
  while (cursor < s.length) {
    TRANSFORM_FN.lastIndex = cursor;
    const match = TRANSFORM_FN.exec(s);
    if (!match) return null;
    const args = (match[2] ?? '').trim();
    const nums = args.length === 0 ? [] : args.split(/[\s,]+/).map(Number);
    if (nums.some((n) => !Number.isFinite(n))) return null;
    let local: SvgMatrix;
    switch (match[1]) {
      case 'translate': {
        if (nums.length !== 1 && nums.length !== 2) return null;
        local = { a: 1, b: 0, c: 0, d: 1, e: nums[0]!, f: nums[1] ?? 0 };
        break;
      }
      case 'scale': {
        if (nums.length !== 1 && nums.length !== 2) return null;
        local = { a: nums[0]!, b: 0, c: 0, d: nums[1] ?? nums[0]!, e: 0, f: 0 };
        break;
      }
      case 'rotate': {
        if (nums.length !== 1 && nums.length !== 3) return null;
        const rad = (nums[0]! * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const rot: SvgMatrix = { a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 };
        if (nums.length === 3) {
          const [cx, cy] = [nums[1]!, nums[2]!];
          local = mulMatrix(
            { a: 1, b: 0, c: 0, d: 1, e: cx, f: cy },
            mulMatrix(rot, { a: 1, b: 0, c: 0, d: 1, e: -cx, f: -cy }),
          );
        } else {
          local = rot;
        }
        break;
      }
      default: {
        if (nums.length !== 6) return null;
        local = { a: nums[0]!, b: nums[1]!, c: nums[2]!, d: nums[3]!, e: nums[4]!, f: nums[5]! };
      }
    }
    m = mulMatrix(m, local);
    cursor = TRANSFORM_FN.lastIndex;
    while (cursor < s.length && /\s/.test(s[cursor]!)) cursor++;
  }
  return m;
}

export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NodeStyle {
  display: string;
  visibility: string;
  opacity: number;
  /** 计算样式的 z-index（HTML 层才有；SVG 元素一般是 auto / 空） */
  zIndex?: string;
}

/**
 * 读节点几何的最小抽象。root 必须是 <svg>（svg 空间就是它的用户坐标系）。
 * 假 DOM 实现里 visibility 为空串表示「没设、继承祖先」；浏览器实现给的是计算值（已经继承了）。
 */
export interface GeometryReader<Node> {
  readonly root: Node;
  query(selector: string): Node | null;
  parent(node: Node): Node | null;
  getAttribute(node: Node, name: string): string | null;
  /** 节点自身用户坐标系里的包围盒；读不到 = null */
  bbox(node: Node): BBox | null;
  /** 节点用户坐标系 → svg 空间；拿不到 = null */
  ctm(node: Node): SvgMatrix | null;
  /** 节点用户坐标系 → css-px；拿不到 = null */
  screenCtm(node: Node): SvgMatrix | null;
  style(node: Node): NodeStyle;
  /** root 下先序遍历的序号（文档序 = 没有显式 z-index 时的绘制顺序）；不在 root 下 = -1 */
  documentOrder(node: Node): number;
}

export interface ViewTransform {
  /** 相机在世界坐标里的位置（本仓库：viewBox 的 x y） */
  cameraX: number;
  cameraY: number;
  /** svg 单位 / 世界单位。本仓库世界单位就是 viewBox 单位，正常是 1 */
  zoom: number;
  /** 设备像素比：device-px = css-px × dpr */
  dpr: number;
}

export const DEFAULT_VIEW_TRANSFORM: ViewTransform = { cameraX: 0, cameraY: 0, zoom: 1, dpr: 1 };

export type AnchorRef =
  /** 包围盒中心（默认） */
  | 'center'
  /** 包围盒左上角 */
  | 'origin'
  /** 节点用户坐标系里的给定点 */
  | { x: number; y: number }
  /** 从节点（或最近祖先）的 "x,y" 属性读，例如宠物脚掌的 data-origin / data-socket */
  | { attr: string };

export interface AnchorSpec<Node = unknown> {
  id: string;
  ownerId: string;
  /** 直接给节点，或者给选择器（二选一） */
  element?: Node;
  selector?: string;
  /** 参考点，默认包围盒中心 */
  at?: AnchorRef;
  /** 要哪个坐标空间的点 */
  space: Space;
}

export interface AnchorProbeInput<Node> {
  readonly reader: GeometryReader<Node>;
  readonly frame: number;
  readonly anchors: readonly AnchorSpec<Node>[];
  readonly view: ViewTransform;
}

export interface AnchorProbeOutput {
  /** 解析成功的锚点，顺序同输入 */
  readonly anchors: readonly Anchor[];
  /** 全部解析成功 = PASS；否则 BLOCKED，reason 点名每一个没解析出来的 id 和原因 */
  readonly result: ProbeResult;
  /** 选择器 / 元素找不到的 id */
  readonly missing: readonly string[];
  /** 找到了节点但读不出点的 id */
  readonly unresolved: readonly string[];
}

/** svg → world：world = svg / zoom + camera */
export function svgToWorld(p: { x: number; y: number }, view: ViewTransform): { x: number; y: number } {
  return { x: p.x / view.zoom + view.cameraX, y: p.y / view.zoom + view.cameraY };
}

/** world → svg：svg = (world − camera) × zoom */
export function worldToSvg(p: { x: number; y: number }, view: ViewTransform): { x: number; y: number } {
  return { x: (p.x - view.cameraX) * view.zoom, y: (p.y - view.cameraY) * view.zoom };
}

export function validateViewTransform(view: ViewTransform): string | null {
  if (!view || ![view.cameraX, view.cameraY].every(Number.isFinite)) {
    return 'view camera must be finite';
  }
  if (!(Number.isFinite(view.zoom) && view.zoom > 0)) {
    return 'view.zoom must be a positive finite number';
  }
  if (!(Number.isFinite(view.dpr) && view.dpr > 0)) {
    return 'view.dpr must be a positive finite number';
  }
  return null;
}

export interface PointConversion {
  readonly view: ViewTransform;
  /** 根 <svg> 用户坐标 → css-px 的矩阵（getScreenCTM）；svg ↔ css 没有它就换不了，返回 null */
  svgToCss?: SvgMatrix;
}

/**
 * 显式的点空间换算。只靠数字就能换的（world ↔ svg 用相机，css-px ↔ device-px 用 dpr）直接换；
 * 其余（svg ↔ css、以及任何跨这两组的换算）都要根 <svg> 的屏幕矩阵，没有就返回 null，绝不拿原数字冒充另一个空间。
 */
export function convertPoint(p: Point, to: Space, ctx: PointConversion): Point | null {
  const view = ctx.view;
  if (p.space === to) return { x: p.x, y: p.y, space: to };
  if (p.space === 'css-px' && to === 'device-px') return { x: p.x * view.dpr, y: p.y * view.dpr, space: to };
  if (p.space === 'device-px' && to === 'css-px') return { x: p.x / view.dpr, y: p.y / view.dpr, space: to };
  if (p.space === 'svg' && to === 'world') return { ...svgToWorld(p, view), space: to };
  if (p.space === 'world' && to === 'svg') return { ...worldToSvg(p, view), space: to };
  const m = ctx.svgToCss;
  if (!m) return null;
  // 先归一到 svg
  let cur: { x: number; y: number; space: Space } = p;
  if (cur.space === 'world') cur = { ...worldToSvg(cur, view), space: 'svg' };
  else if (cur.space === 'device-px') cur = { x: cur.x / view.dpr, y: cur.y / view.dpr, space: 'css-px' };
  if (cur.space === 'css-px') {
    // 逆矩阵（a d − b c ≠ 0）
    const det = m.a * m.d - m.b * m.c;
    if (!Number.isFinite(det) || det === 0) return null;
    const dx = cur.x - m.e;
    const dy = cur.y - m.f;
    cur = { x: (m.d * dx - m.c * dy) / det, y: (-m.b * dx + m.a * dy) / det, space: 'svg' };
  }
  // 再从 svg 到目标
  switch (to) {
    case 'svg':
      return { x: cur.x, y: cur.y, space: 'svg' };
    case 'css-px':
      return { ...applyMatrix(m, cur.x, cur.y), space: 'css-px' };
    case 'device-px': {
      const css = applyMatrix(m, cur.x, cur.y);
      return { x: css.x * view.dpr, y: css.y * view.dpr, space: 'device-px' };
    }
    case 'world':
      return { ...svgToWorld(cur, view), space: 'world' };
    default:
      return null;
  }
}

function parseAttrPoint(text: string | null): { x: number; y: number } | null {
  if (text === null) return null;
  const parts = text.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 2 || !parts.every(Number.isFinite)) return null;
  return { x: parts[0]!, y: parts[1]! };
}

function findAttributeUp<Node>(reader: GeometryReader<Node>, node: Node, name: string): string | null {
  let cur: Node | null = node;
  while (cur !== null) {
    const value = reader.getAttribute(cur, name);
    if (value !== null) return value;
    if (cur === reader.root) return null;
    cur = reader.parent(cur);
  }
  return null;
}

interface Visibility {
  visible: boolean;
  opacity: number;
  reason?: string;
}

export type NodeVisibility = Visibility;

/** 显示 / 可见 / 透明度沿祖先链求值：display:none 的祖先、opacity 0 的祖先、零尺寸包围盒都算不可见 */
export function computeNodeVisibility<Node>(reader: GeometryReader<Node>, node: Node, bbox: BBox | null): Visibility {
  let opacity = 1;
  let displayNone = false;
  let ancestorHidden = false;
  let ownHidden = false;
  let ownVisible = false;
  let cur: Node | null = node;
  let first = true;
  while (cur !== null) {
    const s = reader.style(cur);
    if (s.display === 'none') displayNone = true;
    opacity *= Number.isFinite(s.opacity) ? s.opacity : 1;
    if (s.visibility === 'hidden' || s.visibility === 'collapse') {
      if (first) ownHidden = true;
      else ancestorHidden = true;
    } else if (first && s.visibility === 'visible') {
      ownVisible = true;
    }
    if (cur === reader.root) break;
    cur = reader.parent(cur);
    first = false;
  }
  if (displayNone) return { visible: false, opacity, reason: 'display:none' };
  if (!ownVisible && (ownHidden || ancestorHidden)) return { visible: false, opacity, reason: 'visibility:hidden' };
  if (opacity === 0) return { visible: false, opacity, reason: 'opacity:0' };
  if (bbox && (bbox.width === 0 || bbox.height === 0)) return { visible: false, opacity, reason: 'zero-size' };
  return { visible: true, opacity };
}

function refPoint<Node>(reader: GeometryReader<Node>, node: Node, bbox: BBox, at: AnchorRef | undefined): { x: number; y: number } | string {
  if (at === undefined || at === 'center') return { x: bbox.x + bbox.width / 2, y: bbox.y + bbox.height / 2 };
  if (at === 'origin') return { x: bbox.x, y: bbox.y };
  if ('attr' in at) {
    const p = parseAttrPoint(findAttributeUp(reader, node, at.attr));
    return p ?? `attribute "${at.attr}" is missing or not "x,y"`;
  }
  if (!Number.isFinite(at.x) || !Number.isFinite(at.y)) return 'reference point is not finite';
  return { x: at.x, y: at.y };
}

function resolveNode<Node>(reader: GeometryReader<Node>, spec: AnchorSpec<Node>): Node | string | null {
  if (spec.element !== undefined) {
    if (spec.selector !== undefined) return 'give either element or selector, not both';
    return spec.element;
  }
  if (spec.selector === undefined || spec.selector.trim() === '') return 'no element and no selector';
  return reader.query(spec.selector);
}

function resolveSpace<Node>(
  reader: GeometryReader<Node>,
  node: Node,
  local: { x: number; y: number },
  svgPt: { x: number; y: number },
  space: Space,
  view: ViewTransform,
): Point | string {
  switch (space) {
    case 'svg':
      return { x: svgPt.x, y: svgPt.y, space: 'svg' };
    case 'world': {
      const p = svgToWorld(svgPt, view);
      return { x: p.x, y: p.y, space: 'world' };
    }
    case 'css-px':
    case 'device-px': {
      const s = reader.screenCtm(node);
      if (!s || !isFiniteMatrix(s)) return 'screen matrix (getScreenCTM) unavailable';
      const css = applyMatrix(s, local.x, local.y);
      if (space === 'css-px') return { x: css.x, y: css.y, space: 'css-px' };
      return { x: css.x * view.dpr, y: css.y * view.dpr, space: 'device-px' };
    }
    default:
      return `unknown space "${String(space)}"`;
  }
}

/** DOM → Anchor[]。全部解析成功 result 为 PASS，否则 BLOCKED 并点名；成功的锚点照常返回，断言拿不到锚点自然 BLOCKED */
export function probeAnchors<Node>(input: AnchorProbeInput<Node>): AnchorProbeOutput {
  const { reader, view } = input;
  const viewError = validateViewTransform(view);
  const resolved: Anchor[] = [];
  const missing: string[] = [];
  const unresolved: string[] = [];
  const reasons: string[] = [];
  const seen = new Set<string>();

  for (const spec of input.anchors) {
    const id = spec.id;
    if (seen.has(id)) {
      unresolved.push(id);
      reasons.push(`${id}: duplicate anchor id`);
      continue;
    }
    seen.add(id);
    if (viewError) {
      unresolved.push(id);
      reasons.push(`${id}: ${viewError}`);
      continue;
    }
    const node = resolveNode(reader, spec);
    if (node === null) {
      missing.push(id);
      reasons.push(`${id}: node not found (${spec.selector ?? 'element'})`);
      continue;
    }
    if (typeof node === 'string') {
      unresolved.push(id);
      reasons.push(`${id}: ${node}`);
      continue;
    }
    const order = reader.documentOrder(node);
    if (order < 0) {
      unresolved.push(id);
      reasons.push(`${id}: node is not under the root svg`);
      continue;
    }
    const bbox = reader.bbox(node);
    if (!bbox) {
      unresolved.push(id);
      reasons.push(`${id}: bounding box unavailable`);
      continue;
    }
    const local = refPoint(reader, node, bbox, spec.at);
    if (typeof local === 'string') {
      unresolved.push(id);
      reasons.push(`${id}: ${local}`);
      continue;
    }
    const ctm = reader.ctm(node);
    if (!ctm || !isFiniteMatrix(ctm)) {
      unresolved.push(id);
      reasons.push(`${id}: CTM unavailable`);
      continue;
    }
    const svgPt = applyMatrix(ctm, local.x, local.y);
    if (!Number.isFinite(svgPt.x) || !Number.isFinite(svgPt.y)) {
      unresolved.push(id);
      reasons.push(`${id}: non-finite svg position`);
      continue;
    }
    const p = resolveSpace(reader, node, local, svgPt, spec.space, view);
    if (typeof p === 'string') {
      unresolved.push(id);
      reasons.push(`${id}: ${p}`);
      continue;
    }
    const vis = computeNodeVisibility(reader, node, bbox);
    // zIndex 取绘制顺序（文档序）；HTML 层显式的 z-index 另记在 meta 里，D09 比较时才知道两者口径是否一致
    const computedZIndex = Number.parseInt(reader.style(node).zIndex ?? '', 10);
    resolved.push({
      id,
      p,
      ownerId: spec.ownerId,
      visible: vis.visible,
      zIndex: order,
      meta: {
        bbox: [bbox.x, bbox.y, bbox.width, bbox.height],
        matrix: [ctm.a, ctm.b, ctm.c, ctm.d, ctm.e, ctm.f],
        opacity: vis.opacity,
        zSource: 'document-order',
        ...(Number.isFinite(computedZIndex) ? { computedZIndex } : {}),
        ...(vis.reason ? { invisibleBecause: vis.reason } : {}),
      },
    });
  }

  const total = input.anchors.length;
  const ok = reasons.length === 0;
  return {
    anchors: resolved,
    missing,
    unresolved,
    result: {
      id: 'anchors',
      verdict: ok ? 'PASS' : 'BLOCKED',
      metric: 'anchors_resolved',
      actual: resolved.length,
      limit: total,
      unit: 'anchors',
      ...(ok ? {} : { reason: `Unresolved anchors at frame ${input.frame}: ${reasons.join('; ')}` }),
    },
  };
}

// ---------------------------------------------------------------------------
// 浏览器实现：真实 getBBox / getCTM / getScreenCTM / getComputedStyle
// ---------------------------------------------------------------------------

export function domGeometryReader(root: SVGSVGElement): GeometryReader<Element> {
  let order: Map<Element, number> | null = null;
  const buildOrder = (): Map<Element, number> => {
    const map = new Map<Element, number>();
    root.querySelectorAll('*').forEach((el, i) => map.set(el, i));
    return map;
  };
  const orderOf = (): Map<Element, number> => order ?? (order = buildOrder());
  // 树变了（采集中间增删节点）时缓存的序号会过期：查不到就重建一次
  const indexOf = (node: Element): number => {
    let i = orderOf().get(node);
    if (i === undefined) {
      order = buildOrder();
      i = order.get(node);
    }
    return i ?? -1;
  };
  const matrixOf = (m: DOMMatrix | null | undefined): SvgMatrix | null =>
    m ? { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f } : null;
  return {
    root,
    query: (selector) => root.querySelector(selector),
    parent: (node) => (node === root ? null : node.parentElement),
    getAttribute: (node, name) => node.getAttribute(name),
    bbox: (node) => {
      const graphics = node as SVGGraphicsElement;
      if (typeof graphics.getBBox !== 'function') return null;
      try {
        const b = graphics.getBBox();
        return { x: b.x, y: b.y, width: b.width, height: b.height };
      } catch {
        // Firefox 对没渲染的元素会抛：几何读不到 = BLOCKED
        return null;
      }
    },
    ctm: (node) => matrixOf((node as SVGGraphicsElement).getCTM?.() ?? null),
    screenCtm: (node) => matrixOf((node as SVGGraphicsElement).getScreenCTM?.() ?? null),
    style: (node) => {
      const cs = getComputedStyle(node);
      const opacity = Number.parseFloat(cs.opacity);
      return { display: cs.display, visibility: cs.visibility, opacity: Number.isFinite(opacity) ? opacity : 1, zIndex: cs.zIndex };
    },
    documentOrder: (node) => (node === root ? 0 : indexOf(node)),
  };
}

// ---------------------------------------------------------------------------
// 假 DOM 实现：tests/fakeSvg.ts 的 FakeSvgEl（只有属性和 style，没有几何方法）
// ---------------------------------------------------------------------------

interface SimpleSelector {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: Array<{ name: string; value?: string }>;
}

const SELECTOR_TOKEN = /([A-Za-z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w:-]+)(?:\s*=\s*["']?([^"'\]]*?)["']?)?\]/y;

function parseSimpleSelector(text: string): SimpleSelector | null {
  const sel: SimpleSelector = { classes: [], attrs: [] };
  const s = text.trim();
  if (s.length === 0) return null;
  let cursor = 0;
  while (cursor < s.length) {
    SELECTOR_TOKEN.lastIndex = cursor;
    const m = SELECTOR_TOKEN.exec(s);
    if (!m) return null;
    if (m[1]) sel.tag = m[1];
    else if (m[2]) sel.id = m[2];
    else if (m[3]) sel.classes.push(m[3]);
    else sel.attrs.push({ name: m[4]!, ...(m[5] !== undefined ? { value: m[5] } : {}) });
    cursor = SELECTOR_TOKEN.lastIndex;
  }
  return sel;
}

function matchesSimple(node: FakeSvgEl, sel: SimpleSelector): boolean {
  if (sel.tag && node.tagName !== sel.tag) return false;
  if (sel.id !== undefined && node.getAttribute('id') !== sel.id) return false;
  if (!sel.classes.every((c) => node.classes.has(c))) return false;
  return sel.attrs.every(({ name, value }) => {
    const actual = node.getAttribute(name);
    return actual !== null && (value === undefined || actual === value);
  });
}

/** 支持 tag / #id / .class / [attr] / [attr="v"] 和后代组合（"a b"）；其余返回 null（找不到 = BLOCKED） */
export function queryFakeSvg(root: FakeSvgEl, selector: string): FakeSvgEl | null {
  const parts = selector.trim().split(/\s+/).map(parseSimpleSelector);
  if (parts.length === 0 || parts.some((p) => p === null)) return null;
  const last = parts[parts.length - 1]!;
  const ancestors = parts.slice(0, -1);
  let found: FakeSvgEl | null = null;
  const walk = (node: FakeSvgEl): void => {
    for (const child of node.children) {
      if (!found && matchesSimple(child, last)) {
        let cur: FakeSvgEl | null = child.parentNode;
        let ok = true;
        for (let i = ancestors.length - 1; i >= 0 && ok; i--) {
          const want = ancestors[i]!;
          while (cur && !matchesSimple(cur, want)) cur = cur.parentNode;
          if (!cur) ok = false;
          else cur = cur.parentNode;
        }
        if (ok) {
          found = child;
          return;
        }
      }
      walk(child);
      if (found) return;
    }
  };
  walk(root);
  return found;
}

function attrNumber(node: FakeSvgEl, name: string): number | null {
  const raw = node.getAttribute(name);
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** 假节点的本地包围盒：data-bbox 优先，其次按图元属性；<g> 取子节点（经各自 transform）的并集；都没有 = null */
export function fakeLocalBBox(node: FakeSvgEl): BBox | null {
  const explicit = parseAttrPoint2(node.getAttribute('data-bbox'));
  if (explicit) return explicit;
  const w = attrNumber(node, 'width');
  const h = attrNumber(node, 'height');
  const x = attrNumber(node, 'x');
  const y = attrNumber(node, 'y');
  if (w !== null && h !== null && x !== null && y !== null && w >= 0 && h >= 0) return { x, y, width: w, height: h };
  const cx = attrNumber(node, 'cx');
  const cy = attrNumber(node, 'cy');
  const r = attrNumber(node, 'r');
  if (cx !== null && cy !== null && r !== null) return { x: cx - r, y: cy - r, width: 2 * r, height: 2 * r };
  const rx = attrNumber(node, 'rx');
  const ry = attrNumber(node, 'ry');
  if (cx !== null && cy !== null && rx !== null && ry !== null) return { x: cx - rx, y: cy - ry, width: 2 * rx, height: 2 * ry };
  const x1 = attrNumber(node, 'x1');
  const y1 = attrNumber(node, 'y1');
  const x2 = attrNumber(node, 'x2');
  const y2 = attrNumber(node, 'y2');
  if (x1 !== null && y1 !== null && x2 !== null && y2 !== null) {
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
  }
  const points = node.getAttribute('points');
  if (points) {
    const nums = points.trim().split(/[\s,]+/).map(Number);
    if (nums.length >= 4 && nums.length % 2 === 0 && nums.every(Number.isFinite)) {
      const xs: number[] = [];
      const ys: number[] = [];
      for (let i = 0; i < nums.length; i += 2) {
        xs.push(nums[i]!);
        ys.push(nums[i + 1]!);
      }
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
    }
  }
  if (node.tagName === 'g' || node.tagName === 'svg') {
    let union: BBox | null = null;
    for (const child of node.children) {
      const cb = fakeLocalBBox(child);
      if (!cb) continue;
      const m = parseSvgTransform(child.getAttribute('transform'));
      if (!m) continue;
      const corners = [
        applyMatrix(m, cb.x, cb.y),
        applyMatrix(m, cb.x + cb.width, cb.y),
        applyMatrix(m, cb.x, cb.y + cb.height),
        applyMatrix(m, cb.x + cb.width, cb.y + cb.height),
      ];
      const xs = corners.map((c) => c.x);
      const ys = corners.map((c) => c.y);
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      const box: BBox = { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
      if (!union) union = box;
      else {
        const x2 = Math.min(union.x, box.x);
        const y2 = Math.min(union.y, box.y);
        union = {
          x: x2,
          y: y2,
          width: Math.max(union.x + union.width, box.x + box.width) - x2,
          height: Math.max(union.y + union.height, box.y + box.height) - y2,
        };
      }
    }
    return union;
  }
  return null;
}

function parseAttrPoint2(text: string | null): BBox | null {
  if (text === null) return null;
  const nums = text.trim().split(/[\s,]+/).map(Number);
  if (nums.length !== 4 || !nums.every(Number.isFinite) || nums[2]! < 0 || nums[3]! < 0) return null;
  return { x: nums[0]!, y: nums[1]!, width: nums[2]!, height: nums[3]! };
}

function fakeStyle(node: FakeSvgEl): NodeStyle {
  const attr = (name: string): string => node.getAttribute(name) ?? '';
  const display = node.style.display || attr('display');
  const visibility = node.style.visibility || attr('visibility');
  const rawOpacity = node.style.opacity || attr('opacity');
  const opacity = rawOpacity === '' ? 1 : Number(rawOpacity);
  return {
    display,
    visibility,
    opacity: Number.isFinite(opacity) ? opacity : 1,
    ...(node.style.zIndex !== undefined ? { zIndex: node.style.zIndex } : {}),
  };
}

/**
 * 假 DOM 的几何读取器。包围盒按属性算，transform 属性逐级累乘到根。
 * css-px 需要知道根 <svg> 的 CSS 尺寸：给根设 width / height（或 data-css-width / data-css-height）属性，
 * 按 viewBox 以 xMidYMid meet 放进这个尺寸；没给尺寸时 screenCtm 为 null，css-px / device-px 的锚点 BLOCKED。
 */
export function fakeSvgGeometryReader(root: FakeSvgEl): GeometryReader<FakeSvgEl> {
  if (root.tagName !== 'svg') throw new Error('fakeSvgGeometryReader: root must be an <svg> node');
  let order: Map<FakeSvgEl, number> | null = null;
  const buildOrder = (): Map<FakeSvgEl, number> => {
    const map = new Map<FakeSvgEl, number>();
    let i = 0;
    const walk = (node: FakeSvgEl): void => {
      for (const child of node.children) {
        map.set(child, i++);
        walk(child);
      }
    };
    walk(root);
    return map;
  };
  const orderOf = (): Map<FakeSvgEl, number> => order ?? (order = buildOrder());
  const indexOf = (node: FakeSvgEl): number => {
    let i = orderOf().get(node);
    if (i === undefined) {
      order = buildOrder();
      i = order.get(node);
    }
    return i ?? -1;
  };
  const ctmOf = (node: FakeSvgEl): SvgMatrix | null => {
    let m: SvgMatrix = IDENTITY_MATRIX;
    let cur: FakeSvgEl | null = node;
    while (cur !== null && cur !== root) {
      const local = parseSvgTransform(cur.getAttribute('transform'));
      if (!local) return null;
      m = mulMatrix(local, m);
      cur = cur.parentNode;
    }
    return cur === root ? m : null;
  };
  const svgToCss = (): SvgMatrix | null => {
    const vb = (root.getAttribute('viewBox') ?? '0 0 0 0').trim().split(/[\s,]+/).map(Number);
    const cssW = attrNumber(root, 'width') ?? attrNumber(root, 'data-css-width');
    const cssH = attrNumber(root, 'height') ?? attrNumber(root, 'data-css-height');
    if (vb.length !== 4 || !vb.every(Number.isFinite) || cssW === null || cssH === null) return null;
    const [, , vbW, vbH] = vb as [number, number, number, number];
    if (!(vbW > 0 && vbH > 0) || !(cssW > 0 && cssH > 0)) return null;
    const scale = Math.min(cssW / vbW, cssH / vbH);
    return { a: scale, b: 0, c: 0, d: scale, e: (cssW - vbW * scale) / 2 - vb[0]! * scale, f: (cssH - vbH * scale) / 2 - vb[1]! * scale };
  };
  return {
    root,
    query: (selector) => queryFakeSvg(root, selector),
    parent: (node) => (node === root ? null : node.parentNode),
    getAttribute: (node, name) => node.getAttribute(name),
    bbox: fakeLocalBBox,
    ctm: ctmOf,
    screenCtm: (node) => {
      const ctm = ctmOf(node);
      const s = svgToCss();
      return ctm && s ? mulMatrix(s, ctm) : null;
    },
    style: fakeStyle,
    documentOrder: (node) => (node === root ? 0 : indexOf(node)),
  };
}

/** 把一组世界坐标的点（生产 trace）显式换到另一个空间；换不了就整组 BLOCKED（返回 null） */
export function convertPoints(points: readonly Point[], to: Space, ctx: PointConversion): Point[] | null {
  const out: Point[] = [];
  for (const p of points) {
    const c = convertPoint(p, to, ctx);
    if (!c) return null;
    out.push(c);
  }
  return out;
}
