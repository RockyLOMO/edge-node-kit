/**
 * 76 号 §1.2.2：把实时 DOM 美术源（可读 SVG 渲染器生成的子树）序列化成独立可光栅化的 SVG 片段。
 *
 * 离线 `<img>` 光栅化不会加载页面外部 CSS，所以这里在序列化时做三件确定性归一化：
 * 1. 用 `getComputedStyle` 剔除 `display:none` / `visibility:hidden` 子树（自动继承 `.dir-view` / `.pet-view-*` / `data-facing`
 *    与内联样式全部可见性规则，镜像朝向只保留当前方向那一层）；
 * 2. 解析 `var(--xxx)` CSS 自定义属性（不透明度、字体、颜色）为字面值；把 `font-family="var(--font-cute)"` 落到真实字体栈；
 * 3. 剥离 `animation` / `transition` 声明与洗灰遮罩矩形（`.tw-night` 与 `.night-veil > rect`），洗灰改由 Pixi `lighting` 混合层承担；
 * 4. `[data-mirror-glass]` 只输出空壳 `<g>`，真实镜面反射交由 `PixiMirrorPool` 用 `RenderTexture` 渲染（脱离 `<use>`）；
 * 5. 把 `getComputedStyle` 的 `fill` / `stroke` / `stroke-width` / `fill-opacity` / `stroke-opacity` / `opacity` 烘焙为内联属性
 *    （外部 CSS 设的地面/车体/制服颜色在离线 `<img>` 中不生效，缺 `fill` 会回落成默认纯黑 `#000`；`fill`/`stroke` 可继承，
 *    对每个节点写计算值与实时 DOM 完全等价，同时替换原属性避免 XML 重复属性解析失败）。
 */
import { Matrix } from 'pixi.js';

const CUTE_FONT_STACK = "'PingFang SC', 'Hiragino Sans GB', 'Comic Sans MS', 'Microsoft YaHei', sans-serif";
const SKIP_TAGS = new Set(['script', 'foreignobject', 'title', 'desc', 'animate', 'animatetransform', 'animatemotion', 'set']);
const NON_PAINT_TAGS = new Set(['defs', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'filter', 'symbol', 'marker']);
const PAINT_ATTRS = new Set(['fill', 'stroke', 'stroke-width', 'fill-opacity', 'stroke-opacity']);
const LEAF_SHAPE_TAGS = new Set(['rect', 'path', 'circle', 'ellipse', 'polygon', 'polyline', 'line']);

function isTransparentColor(c: string): boolean {
  return c === 'none' || c === 'transparent' || c.endsWith(', 0)') || c.endsWith(',0)');
}

const DROP_ATTR_PREFIXES = ['aria-'];
const DROP_ATTRS = new Set(['tabindex', 'role', 'focusable']);
// data-* 是纯逻辑/命中标注（尤其每帧变化的 data-sort-y），写入 markup 会让内容哈希随位置抖动、纹理缓存全失效；
// 个别内联 <style> 引用 data-shopping-cart 控制显隐，但 getComputedStyle 可见性裁剪已在序列化前生效。
const KEEP_DATA_ATTRS = new Set(['data-shopping-cart']);

export interface SerializeOptions {
  readonly skipMirrorGlass?: boolean;
  readonly stripNightWash?: boolean;
  readonly skipFilterAttrs?: boolean;
  readonly exclude?: (el: Element) => boolean;
  readonly skipCssOpacity?: boolean;
  /** 最外层根元素自身的 opacity 不写入纹理（由 Pixi 容器/精灵 alpha 承载），子元素 opacity 仍照常烘焙 */
  readonly skipRootOpacity?: boolean;
}

export function escapeXmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeXmlAttr(s: string): string {
  return escapeXmlText(s).replace(/"/g, '&quot;');
}

function stripMotionFromStyle(styleText: string): string {
  return styleText
    .replace(/\b(animation|transition)(-[a-z-]+)?\s*:[^;}]+[;]?/gi, '')
    .replace(/var\(--font-cute\)/g, CUTE_FONT_STACK);
}

function resolveCssVars(text: string, localStyle: CSSStyleDeclaration | null, fallbackStyle?: CSSStyleDeclaration | null): string {
  if (!localStyle && !fallbackStyle || !text.includes('var(')) return text;
  return text.replace(/var\(\s*(--[a-zA-Z0-9-]+)\s*(?:,\s*([^)]*))?\)/g, (raw, name: string, fallback?: string) => {
    // 元素自身计算样式已包含从 <svg> 与外层 HTML 祖先继承的全部 CSS 变量（如 --ov-* / --tw-*），优先级高于 <html>
    const v = localStyle?.getPropertyValue(name).trim() || fallbackStyle?.getPropertyValue(name).trim() || '';
    return v || (fallback ? fallback.trim() : raw);
  });
}

interface SharedDefsCacheEntry {
  count: number;
  innerMarkup: string;
  varNames: string[];
  varSignature: string;
  dirty: boolean;
  observer: MutationObserver | null;
}

const defsCache = new WeakMap<Element, SharedDefsCacheEntry>();
/** 外部 CSS 类可能通过它们驱动 <defs> 符号显隐/渐变的自定义变量（不含 svg 的 transform/clip-path 等无关内联样式） */
const DEFS_WATCH_VARS = [
  '--tw-snow-tree', '--tw-snow-roof', '--tw-snow-bus', '--tw-snow-grass', '--tw-snow-paving', '--tw-snow-road',
  '--tw-lamp', '--tw-interior', '--tw-home', '--tw-park', '--tw-park-late',
  '--ov-sky-top', '--ov-sky-horizon', '--ov-ground-top', '--ov-ground-bottom', '--ov-path', '--ov-water-top', '--ov-water-bottom',
];

/**
 * 收集根 <svg> 的 <defs> 与符号定义：烘焙内部元素的计算样式（fill/stroke/opacity），
 * 使 .tw-snow-cap 等靠外部 CSS 控制透明度的符号成员在离线 <img>（无外部 CSS）里同样准确显隐。
 * 性能：MutationObserver 脏标记 + 天气/色温相关 CSS 变量签名（绝不看 svg 内联 transform/clip-path，防拖镜误失效）。
 */
export function collectSharedDefs(svg: SVGSVGElement): string {
  const parts: string[] = [];
  const svgStyle = typeof getComputedStyle === 'function' ? getComputedStyle(svg) : null;
  const watchSig = svgStyle ? DEFS_WATCH_VARS.map((n) => svgStyle.getPropertyValue(n)).join('|') : '';
  for (const child of Array.from(svg.children)) {
    if (child.tagName.toLowerCase() !== 'defs') continue;
    let entry = defsCache.get(child);
    if (!entry) {
      const obs = typeof MutationObserver !== 'undefined' ? new MutationObserver(() => {
        const cur = defsCache.get(child);
        if (cur) cur.dirty = true;
      }) : null;
      obs?.observe(child, { attributes: true, childList: true, subtree: true, characterData: true });
      entry = { count: 0, innerMarkup: '', varNames: [], varSignature: '', dirty: true, observer: obs };
      defsCache.set(child, entry);
    }
    const sig = `${watchSig}#${child.getAttribute('style') ?? ''}#${child.getAttribute('class') ?? ''}#` +
      (childStyleSig(child, entry.varNames));
    if (entry.dirty || entry.count !== child.childNodes.length || entry.varSignature !== sig) {
      const inner = serializeInnerForRaster(child, { skipMirrorGlass: false, stripNightWash: false });
      const raw = child.outerHTML;
      const vars = new Set<string>();
      for (const m of raw.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) vars.add(m[1]!);
      entry.varNames = [...vars];
      entry.count = child.childNodes.length;
      entry.innerMarkup = inner;
      entry.dirty = false;
      entry.varSignature = `${watchSig}#${child.getAttribute('style') ?? ''}#${child.getAttribute('class') ?? ''}#` + childStyleSig(child, entry.varNames);
    }
    parts.push(entry.innerMarkup);
  }
  return parts.join('');
}

function childStyleSig(child: Element, varNames: readonly string[]): string {
  if (!varNames.length || typeof getComputedStyle !== 'function') return '';
  const cs = getComputedStyle(child);
  return varNames.map((n) => cs.getPropertyValue(n)).join('|');
}

function computedVisible(el: Element, cs?: CSSStyleDeclaration | null): boolean {
  const style = cs ?? (typeof getComputedStyle === 'function' ? getComputedStyle(el) : null);
  if (!style) return true;
  return style.display !== 'none' && style.visibility !== 'hidden';
}

function isCssAnimating(el: Element): boolean {
  const fn = (el as Element & { getAnimations?: () => Animation[] }).getAnimations;
  return typeof fn === 'function' && fn.call(el).length > 0;
}

function serializeAttributes(el: Element, rootStyle: CSSStyleDeclaration | null, stripWash: boolean, cs: CSSStyleDeclaration | null, skipCssOpacity = false, rootOpacityExternal = false): string {
  let out = '';
  const bakePaint = Boolean(cs) && !NON_PAINT_TAGS.has(el.tagName.toLowerCase());
  for (let i = 0; i < el.attributes.length; i += 1) {
    const a = el.attributes[i]!;
    const name = a.name;
    const lower = name.toLowerCase();
    if (bakePaint && (PAINT_ATTRS.has(lower) || (lower === 'opacity' && !skipCssOpacity))) continue;
    if (lower.startsWith('data-') && !KEEP_DATA_ATTRS.has(lower)) continue;
    if (DROP_ATTRS.has(lower) || DROP_ATTR_PREFIXES.some((p) => lower.startsWith(p))) continue;
    let value = a.value;
    if (lower === 'style') {
      // 剥离 display/opacity：显隐与透明度统一由序列化的 opacity 属性 + Pixi 侧 container.visible/alpha（含 displayFactor）控制，
      // 避免 SceneRenderer 剔除时写入 root.style.display='none' 或内联 opacity 把空位图烘进纹理缓存，或内联 opacity 覆盖 opacity 属性
      value = resolveCssVars(stripMotionFromStyle(value), cs, rootStyle)
        .split(';')
        .map((seg) => seg.trim())
        .filter((seg) => seg && !/^(?:display|opacity)\s*:/i.test(seg))
        .join('; ');
      if (!value.trim()) continue;
    } else if (lower === 'font-family' && value.includes('var(')) {
      value = CUTE_FONT_STACK;
    } else {
      value = resolveCssVars(value, cs, rootStyle);
    }
    if (stripWash && lower === 'filter') continue;
    out += ` ${name}="${escapeXmlAttr(value)}"`;
  }
  if (cs && bakePaint) {
    out += ` fill="${escapeXmlAttr(resolveCssVars(cs.fill, rootStyle))}"`;
    if (cs.stroke && cs.stroke !== 'none') {
      out += ` stroke="${escapeXmlAttr(resolveCssVars(cs.stroke, rootStyle))}" stroke-width="${cs.strokeWidth}"`;
    }
    if (cs.fillOpacity && cs.fillOpacity !== '1') out += ` fill-opacity="${cs.fillOpacity}"`;
    if (cs.strokeOpacity && cs.strokeOpacity !== '1') out += ` stroke-opacity="${cs.strokeOpacity}"`;
  }
  // opacity 唯一写一次（循环内已剔除原 opacity 属性，绝无 XML 重复属性）：
  // - 非 CSS 动画驱动：写 getComputedStyle 实际值（保留 2 位小数，1 省略）——外部 CSS / 根 CSS 变量控制的雨雪、湿地、夜窗透明度全部保留；
  // - CSS 动画驱动：取静态原 opacity 属性兜底，避免逐帧动画值写入 markup 导致纹理内容哈希不停抖动。
  if (!rootOpacityExternal) {
    if (cs && !skipCssOpacity) {
      const rawOp = isCssAnimating(el) ? Number(el.getAttribute('opacity') ?? '1') : Number(cs.opacity);
      const rounded = Number.isFinite(rawOp) ? Math.round(rawOp * 100) / 100 : 1;
      if (rounded !== 1) out += ` opacity="${rounded}"`;
    } else if (el.hasAttribute('opacity')) {
      out += ` opacity="${escapeXmlAttr(el.getAttribute('opacity') ?? '1')}"`;
    }
  }
  return out;
}

/**
 * 计算节点自身及祖先链（到 stopAt，不含 stopAt）对子树的实际显示影响：
 * - CSS `display:none` 与 `opacity` 在子元素 `getComputedStyle` 中不体现父级值，单独序列化实体 `artSource` 时必须向上检查；
 * - 累积 `opacity` 交给 Pixi 容器 `alpha` 在 GPU 相乘（不进纹理缓存 key），祖先 `display:none` 直接判不可见。
 */
export function subtreeDisplayFactor(el: Element, stopAt?: Element | null): { displayed: boolean; opacity: number } {
  if (typeof getComputedStyle !== 'function') return { displayed: true, opacity: 1 };
  let opacity = 1;
  let cur: Element | null = el;
  while (cur && cur !== stopAt) {
    const cs = getComputedStyle(cur);
    if (cs.display === 'none') return { displayed: false, opacity: 0 };
    if (cs.visibility === 'hidden') return { displayed: false, opacity: 0 };
    const op = Number(cs.opacity);
    if (Number.isFinite(op)) opacity *= op;
    cur = cur.parentElement;
  }
  return { displayed: opacity > 0.004, opacity: Math.max(0, Math.min(1, opacity)) };
}

/** <clipPath>/<mask> 内部子形状的纯几何属性（只保留坐标、尺寸、d、points、transform 与 id/clip-path，不写 fill/opacity/style） */
function serializeGeometryOnlyAttributes(el: Element, rootStyle: CSSStyleDeclaration | null): string {
  const GEOM_ATTRS = new Set(['d', 'points', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry', 'transform', 'id', 'clip-path', 'mask', 'pathlength', 'clip-path-units']);
  let out = '';
  for (let i = 0; i < el.attributes.length; i += 1) {
    const a = el.attributes[i]!;
    const lower = a.name.toLowerCase();
    if (!GEOM_ATTRS.has(lower)) continue;
    const val = lower === 'transform' ? a.value : resolveCssVars(a.value, null, rootStyle);
    out += ` ${a.name}="${escapeXmlAttr(val)}"`;
  }
  return out;
}

/** 递归序列化元素；返回空串表示不可见/被跳过 */
export function serializeElementForRaster(el: Element, opts: SerializeOptions, rootStyle: CSSStyleDeclaration | null, insideNightVeil = false, insideClipOrMask = false, useDepth = 0, usePaint?: { fill?: string }): string {
  const tagLower = el.tagName.toLowerCase();
  if (SKIP_TAGS.has(tagLower)) return '';
  if (opts.exclude && opts.exclude(el)) return '';
  if (tagLower === 'style') return `<style>${escapeXmlText(stripMotionFromStyle(el.textContent ?? ''))}</style>`;
  const inGeom = insideClipOrMask || tagLower === 'clippath' || tagLower === 'mask';
  const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
  // <clipPath>/<mask> 子树只看几何（polygon/path/rect/circle 的 d/points/cx 等），不看 fill/opacity/display，绝不剪成空壳
  if (!inGeom && !computedVisible(el, cs)) return '';
  if (!inGeom && cs && opts.skipCssOpacity !== true && !isCssAnimating(el) && Number(cs.opacity) <= 0.001) return '';
  if (opts.stripNightWash !== false) {
    if (el.classList.contains('tw-night')) return '';
    if (insideNightVeil && tagLower === 'rect') return '';
  }
  if (!inGeom && cs && LEAF_SHAPE_TAGS.has(tagLower) && el.childNodes.length === 0) {
    const noFill = isTransparentColor(cs.fill) || Number(cs.fillOpacity) === 0;
    const noStroke = isTransparentColor(cs.stroke) || Number(cs.strokeOpacity) === 0 || cs.strokeWidth === '0px';
    if (noFill && noStroke) return '';
  }
  if (opts.skipMirrorGlass !== false && el.hasAttribute('data-mirror-glass')) {
    return '<g></g>';
  }
  // 76 号阶段 3：<use> 内联展开——离线 <img> 光栅化无法解析跨 <svg> / art-store 的同文档 #id 引用（公交窗景、SvgArtStore 立面等）。
  // 保留原 DOM <use> 不动（E2E 读 href/transform），仅在序列化产物里把目标子树展开并改写内部 id 防冲突。
  if (tagLower === 'use' && !insideClipOrMask) {
    return serializeResolvedUse(el, opts, rootStyle, cs, insideNightVeil, useDepth, false, false);
  }
  const nextInsideVeil = insideNightVeil || el.classList.contains('night-veil');
  let attrText = inGeom && tagLower !== 'clippath' && tagLower !== 'mask'
    ? serializeGeometryOnlyAttributes(el, rootStyle)
    : serializeAttributes(el, rootStyle, opts.skipFilterAttrs ?? false, cs, opts.skipCssOpacity ?? false);
  // <use fill="..."> 继承：目标子元素未显式写 fill 且计算 fill 为默认黑时采用 <use> 的填充色（例如 #star 图标复用）
  if (usePaint?.fill && !inGeom && !el.hasAttribute('fill') && cs && isBlackPaint(cs.fill)) {
    attrText = attrText.replace(/\s+fill="[^"]*"/g, '');
    attrText += ` fill="${escapeXmlAttr(usePaint.fill)}"`;
  }
  const tagName = el.tagName;
  let inner = '';
  for (let i = 0; i < el.childNodes.length; i += 1) {
    const node = el.childNodes[i]!;
    if (node.nodeType === 3) {
      inner += escapeXmlText(node.nodeValue ?? '');
    } else if (node.nodeType === 1) {
      inner += serializeElementForRaster(node as Element, opts, rootStyle, nextInsideVeil, inGeom, useDepth, usePaint);
    }
  }
  if (!inner) return `<${tagName}${attrText}/>`;
  return `<${tagName}${attrText}>${inner}</${tagName}>`;
}

export function serializeInnerForRaster(
  root: Element,
  opts: SerializeOptions = {},
  useDepth = 0,
  usePaint?: { fill?: string },
): string {
  const rootStyle = typeof getComputedStyle === 'function' && typeof document !== 'undefined'
    ? getComputedStyle(document.documentElement)
    : null;
  let inner = '';
  for (let i = 0; i < root.childNodes.length; i += 1) {
    const node = root.childNodes[i]!;
    if (node.nodeType === 3) inner += escapeXmlText(node.nodeValue ?? '');
    else if (node.nodeType === 1) inner += serializeElementForRaster(node as Element, opts, rootStyle, false, false, useDepth, usePaint);
  }
  return inner;
}

function isBlackPaint(fill: string | undefined): boolean {
  if (!fill) return false;
  const f = fill.trim().toLowerCase();
  return f === 'rgb(0, 0, 0)' || f === '#000' || f === '#000000' || f === 'black';
}

let useIdSeq = 0;

/** 把 <use> 展开为离线 <img> 可渲染的 <g> 子树；keepRootTransform=false 供 serializeElementLocalMarkup 剥离根 transform */
function serializeResolvedUse(
  el: Element,
  opts: SerializeOptions,
  rootStyle: CSSStyleDeclaration | null,
  cs: CSSStyleDeclaration | null,
  _insideNightVeil: boolean,
  useDepth: number,
  keepRootTransform: boolean,
  keepRootOpacity: boolean,
): string {
  if (useDepth >= 4) return '';
  const href = el.getAttribute('href') ?? el.getAttribute('xlink:href') ?? '';
  if (!href.startsWith('#')) return '';
  const target = el.ownerDocument?.getElementById(href.slice(1)) ?? null;
  if (!target || target === el) return '';
  const prefix = `uw${++useIdSeq}_`;
  const x = Number(el.getAttribute('x') ?? '0') || 0;
  const y = Number(el.getAttribute('y') ?? '0') || 0;
  const tf = el.getAttribute('transform') ?? '';
  const outerTf = `${keepRootTransform && tf ? tf + ' ' : ''}translate(${x} ${y})`.trim();
  const useFill = cs?.fill && !isBlackPaint(cs.fill) && el.hasAttribute('fill') ? cs.fill : undefined;
  const paint = useFill ? { fill: useFill } : undefined;

  // 先用目标真实 DOM 克隆临时挂载解析继承再序列化：为保证 getComputedStyle 与真实 <use> 继承一致且不动原节点，
  // 这里直接序列化目标内部（几何、内联 paint、class 显隐走 computed 值），随后重映射目标内部 id。
  const innerRaw = (() => {
    const rootTag = target.tagName;
    const targetCs = typeof getComputedStyle === 'function' ? getComputedStyle(target) : null;
    const targetAttrs = serializeAttributes(target, rootStyle, opts.skipFilterAttrs ?? false, targetCs, opts.skipCssOpacity ?? false, false);
    const innerBody = serializeInnerForRaster(target, opts, useDepth + 1, paint);
    const selfAttrText = paint && !target.hasAttribute('fill') && targetCs && isBlackPaint(targetCs.fill)
      ? `${targetAttrs} fill="${escapeXmlAttr(paint.fill)}"`
      : targetAttrs;
    return innerBody ? `<${rootTag}${selfAttrText}>${innerBody}</${rootTag}>` : '';
  })();
  if (!innerRaw) return '';

  // 收集并改写 id 引用（仅替换本次目标子树内部声明过的 id，外部 defs 引用原样保留）
  const localIds = new Set<string>();
  const idRe = /\sid="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(innerRaw))) localIds.add(m[1]!);
  let body = innerRaw.replace(idRe, (_all, id: string) => ` id="${prefix}${id}"`);
  body = body.replace(/url\(#([^)]+)\)/g, (all, id: string) => (localIds.has(id) ? `url(#${prefix}${id})` : all));
  body = body.replace(/(href|xlink:href)="#([^"]+)"/g, (all, attr: string, id: string) => (localIds.has(id) ? `${attr}="#${prefix}${id}"` : all));

  const rawRootAttrs = serializeAttributes(el, rootStyle, false, cs, false, !keepRootOpacity)
    .replace(/\s+(?:href|xlink:href|x|y|width|height|transform)="[^"]*"/g, '')
    .replace(/\s+fill="[^"]*"/g, '');
  return `<g${rawRootAttrs} transform="${escapeXmlAttr(outerTf)}">${body}</g>`;
}

export function serializeOuterForRaster(
  el: Element,
  opts: SerializeOptions = {},
): string {
  const rootStyle = typeof getComputedStyle === 'function' && typeof document !== 'undefined'
    ? getComputedStyle(document.documentElement)
    : null;
  return serializeElementForRaster(el, opts, rootStyle);
}

export interface PlainMatrix {
  a: number; b: number; c: number; d: number; e: number; f: number;
}

export const IDENTITY_MAT: PlainMatrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

/** 矩阵乘法 m1 ∘ m2（先应用 m2，再应用 m1） */
export function mulMatrix(m1: PlainMatrix, m2: PlainMatrix): PlainMatrix {
  return {
    a: m1.a * m2.a + m1.c * m2.b,
    b: m1.b * m2.a + m1.d * m2.b,
    c: m1.a * m2.c + m1.c * m2.d,
    d: m1.b * m2.c + m1.d * m2.d,
    e: m1.a * m2.e + m1.c * m2.f + m1.e,
    f: m1.b * m2.e + m1.d * m2.f + m1.f,
  };
}

export function applyPlainMatrix(m: PlainMatrix, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
}

export function invertPlainMatrix(m: PlainMatrix): PlainMatrix {
  const det = m.a * m.d - m.b * m.c || 1e-9;
  return {
    a: m.d / det, b: -m.b / det, c: -m.c / det, d: m.a / det,
    e: (m.c * m.f - m.d * m.e) / det,
    f: (m.b * m.e - m.a * m.f) / det,
  };
}

export function toPixiMatrix(m: PlainMatrix): Matrix {
  return new Matrix(m.a, m.b, m.c, m.d, m.e, m.f);
}

export function localElementMatrix(el: Element): PlainMatrix {
  const g = el as SVGGraphicsElement;
  const m = g.transform?.baseVal?.consolidate?.()?.matrix;
  if (m && Number.isFinite(m.a)) return { a: m.a, b: m.b, c: m.c, d: m.d, e: m.e, f: m.f };
  return IDENTITY_MAT;
}

/** 从 el 向上累乘到 stopAt（不含 stopAt）的局部变换矩阵：结果作用在 el 本地坐标上即得 stopAt 本地坐标 */
export function matrixRelativeTo(el: Element, stopAt: Element | null): PlainMatrix {
  let acc: PlainMatrix = IDENTITY_MAT;
  let cur: Element | null = el;
  while (cur && cur !== stopAt) {
    acc = mulMatrix(localElementMatrix(cur), acc);
    cur = cur.parentElement;
  }
  return acc;
}

export function safeBBox(el: Element, fallback: { x: number; y: number; width: number; height: number } = { x: -40, y: -80, width: 80, height: 80 }): { x: number; y: number; width: number; height: number } {
  const g = el as SVGGraphicsElement;
  if (typeof g.getBBox === 'function') {
    try {
      const b = g.getBBox();
      if (b && Number.isFinite(b.x + b.y + b.width + b.height) && b.width > 0.5 && b.height > 0.5) {
        return { x: b.x, y: b.y, width: b.width, height: b.height };
      }
    } catch {
      // jsdom / detached elements throw on getBBox — fall through
    }
  }
  return fallback;
}

/** 计算节点在指定祖先（通常为所在层 <g> 或根 <svg>）用户坐标系中的可见包围盒 */
export function worldBoxInAncestor(el: Element, ancestor: Element, fallbackOrigin?: { x: number; y: number }): { x: number; y: number; width: number; height: number } {
  const b = safeBBox(el, { x: -20, y: -20, width: 40, height: 40 });
  const m = matrixRelativeTo(el, ancestor);
  const corners = [
    applyPlainMatrix(m, b.x, b.y),
    applyPlainMatrix(m, b.x + b.width, b.y),
    applyPlainMatrix(m, b.x, b.y + b.height),
    applyPlainMatrix(m, b.x + b.width, b.y + b.height),
  ];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of corners) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX) || maxX - minX <= 0) {
    const ox = fallbackOrigin?.x ?? 0;
    const oy = fallbackOrigin?.y ?? 0;
    return { x: ox - 20, y: oy - 40, width: 40, height: 40 };
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}


/** 序列化元素「不含自身 transform」的完整标签片段（外层 Pixi 容器矩阵承担 transform，单精灵/实体用） */
export function serializeElementLocalMarkup(el: Element, opts: SerializeOptions = {}): string {
  const rootStyle = typeof getComputedStyle === 'function' && typeof document !== 'undefined'
    ? getComputedStyle(document.documentElement)
    : null;
  if (el.tagName.toLowerCase() === 'use') {
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
    const resolved = serializeResolvedUse(el, opts, rootStyle, cs, false, 0, false, opts.skipRootOpacity ?? false);
    return resolved || '<g></g>';
  }
  const tagName = el.tagName;
  const rawAttrs = serializeAttributes(el, rootStyle, opts.skipFilterAttrs ?? false, typeof getComputedStyle === 'function' ? getComputedStyle(el) : null, opts.skipCssOpacity ?? false, opts.skipRootOpacity ?? false);
  const attrs = rawAttrs.replace(/\s+transform="[^"]*"/i, '');
  const inner = serializeInnerForRaster(el, opts);
  return inner ? `<${tagName}${attrs}>${inner}</${tagName}>` : `<${tagName}${attrs}/>`;
}

/** 序列化元素「包含自身 transform」的完整标签片段（用于按世界 viewBox 切片的 512×512 瓦片） */
export function serializeElementWorldFragment(el: Element, opts: SerializeOptions = {}): string {
  const rootStyle = typeof getComputedStyle === 'function' && typeof document !== 'undefined'
    ? getComputedStyle(document.documentElement)
    : null;
  if (!computedVisible(el)) return '';
  return serializeElementForRaster(el, opts, rootStyle);
}

/** 判断元素自身或指定祖先内是否因 CSS display:none 而不显示（用于宠物四肢部件筛选） */
export function isElementDisplayed(el: Element, stopAt?: Element | null): boolean {
  if (typeof getComputedStyle !== 'function') return true;
  let cur: Element | null = el;
  while (cur) {
    if (getComputedStyle(cur).display === 'none') return false;
    if (cur === stopAt) break;
    cur = cur.parentElement;
  }
  return true;
}
