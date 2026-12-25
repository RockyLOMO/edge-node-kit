/**
 * 60 号 §5 D09 的遮挡输入：DOM 绘制顺序、每个节点的计算 opacity / visibility，以及可选的像素 alpha 采样钩子。
 *
 * 计划明说「DOM 顺序不是充分条件」：内外袖、长发背包、手指包握这类关系，节点顺序对了也可能因为透明、缺块而没真的盖住。
 * 所以这里把两类证据分开给，断言自己决定怎么用：
 * - DOM 证据：paintIndex（文档序，有显式 z-index 的 HTML 层另记 computedZIndex）、沿祖先链乘起来的有效 opacity、可见性、css-px 包围盒；
 * - 像素证据：调用方给一个 AlphaSampler（例如从整帧截图里取某块 RGBA），探针算重叠区的 alpha 覆盖率；不给就是 null，不编数。
 */
import type { ProbeResult } from '../core/types.js';
import { applyMatrix, computeNodeVisibility, type BBox, type GeometryReader } from './anchors.js';

export interface LayerSpec<Node = unknown> {
  id: string;
  element?: Node;
  selector?: string;
}

export interface LayerNode {
  readonly id: string;
  /** 文档序（先序遍历）；不在根 svg 下 = null */
  readonly paintIndex: number | null;
  /** 计算样式的 z-index（整数时才有；SVG 元素一般没有） */
  readonly computedZIndex?: number;
  readonly visible: boolean;
  /** 沿祖先链乘起来的有效 opacity */
  readonly opacity: number;
  /** css-px 包围盒（屏幕矩阵拿不到 = null） */
  readonly bboxCss: BBox | null;
}

export interface LayerProbeOutput {
  readonly nodes: readonly LayerNode[];
  readonly result: ProbeResult;
}

function resolve<Node>(reader: GeometryReader<Node>, spec: LayerSpec<Node>): Node | string | null {
  if (spec.element !== undefined) {
    if (spec.selector !== undefined) return 'give either element or selector, not both';
    return spec.element;
  }
  if (spec.selector === undefined || spec.selector.trim() === '') return 'no element and no selector';
  return reader.query(spec.selector);
}

/** 节点自身包围盒经屏幕矩阵换成 css-px 包围盒；矩阵拿不到 = null */
export function cssBBox<Node>(reader: GeometryReader<Node>, node: Node, bbox: BBox): BBox | null {
  const m = reader.screenCtm(node);
  if (!m) return null;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of [
    [bbox.x, bbox.y],
    [bbox.x + bbox.width, bbox.y],
    [bbox.x, bbox.y + bbox.height],
    [bbox.x + bbox.width, bbox.y + bbox.height],
  ] as const) {
    const c = applyMatrix(m, x, y);
    xs.push(c.x);
    ys.push(c.y);
  }
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

/** 一组节点的层信息；找不到 / 不在根下的节点记进 BLOCKED 的 reason */
export function probeLayers<Node>(input: {
  reader: GeometryReader<Node>;
  frame: number;
  layers: readonly LayerSpec<Node>[];
}): LayerProbeOutput {
  const { reader } = input;
  const nodes: LayerNode[] = [];
  const reasons: string[] = [];
  for (const spec of input.layers) {
    const node = resolve(reader, spec);
    if (node === null) {
      reasons.push(`${spec.id}: node not found (${spec.selector ?? 'element'})`);
      continue;
    }
    if (typeof node === 'string') {
      reasons.push(`${spec.id}: ${node}`);
      continue;
    }
    const order = reader.documentOrder(node);
    if (order < 0) {
      reasons.push(`${spec.id}: node is not under the root svg`);
      continue;
    }
    const bbox = reader.bbox(node);
    if (!bbox) {
      reasons.push(`${spec.id}: bounding box unavailable`);
      continue;
    }
    const vis = computeNodeVisibility(reader, node, bbox);
    const zIndex = Number.parseInt(reader.style(node).zIndex ?? '', 10);
    nodes.push({
      id: spec.id,
      paintIndex: order,
      ...(Number.isFinite(zIndex) ? { computedZIndex: zIndex } : {}),
      visible: vis.visible,
      opacity: vis.opacity,
      bboxCss: cssBBox(reader, node, bbox),
    });
  }
  const ok = reasons.length === 0;
  return {
    nodes,
    result: {
      id: 'layers',
      verdict: ok ? 'PASS' : 'BLOCKED',
      metric: 'layers_resolved',
      actual: nodes.length,
      limit: input.layers.length,
      unit: 'layers',
      ...(ok ? {} : { reason: `Unresolved layers at frame ${input.frame}: ${reasons.join('; ')}` }),
    },
  };
}

/** 一块 RGBA 像素（行主序，每像素 4 字节） */
export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
}

/** 像素 alpha 采样钩子：给 css-px 矩形和帧号，返回这一块的 RGBA；采不到返回 null */
export type AlphaSampler = (rect: BBox, frame: number) => RgbaImage | null;

/** alpha > threshold 的像素占比与平均 alpha；空图 = 覆盖率 0 */
export function alphaCoverage(img: RgbaImage | null, threshold = 0): { coverage: number; meanAlpha: number; sampled: number } {
  if (!img || !(img.width > 0) || !(img.height > 0) || img.data.length < img.width * img.height * 4) {
    return { coverage: 0, meanAlpha: 0, sampled: 0 };
  }
  let covered = 0;
  let sum = 0;
  const n = img.width * img.height;
  for (let i = 0; i < n; i++) {
    const a = img.data[i * 4 + 3]!;
    if (a > threshold) covered++;
    sum += a;
  }
  return { coverage: covered / n, meanAlpha: sum / n / 255, sampled: n };
}

export function intersectBox(a: BBox, b: BBox): BBox | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

export interface OcclusionEvidence {
  readonly frontId: string;
  readonly backId: string;
  /** DOM 证据：front 是否画在 back 之后（更靠上）；任一方不在根下 = null */
  readonly frontPaintsAbove: boolean | null;
  readonly frontVisible: boolean;
  readonly backVisible: boolean;
  readonly frontOpacity: number;
  readonly backOpacity: number;
  /** 两者 css-px 包围盒的重叠区；不重叠 = null */
  readonly overlap: BBox | null;
  /** 像素证据：重叠区的 alpha 覆盖率；没给采样钩子、不重叠、采不到 = null */
  readonly overlapAlpha: { coverage: number; meanAlpha: number } | null;
}

/** 一对节点的遮挡证据：DOM 顺序 + 可见性 + 有效透明度 + （可选）重叠区像素 */
export function occlusionEvidence(
  front: LayerNode,
  back: LayerNode,
  sample: AlphaSampler | null = null,
  frame = 0,
): OcclusionEvidence {
  const overlap = front.bboxCss && back.bboxCss ? intersectBox(front.bboxCss, back.bboxCss) : null;
  let overlapAlpha: OcclusionEvidence['overlapAlpha'] = null;
  if (overlap && sample) {
    const img = sample(overlap, frame);
    if (img) {
      const { coverage, meanAlpha } = alphaCoverage(img);
      overlapAlpha = { coverage, meanAlpha };
    }
  }
  return {
    frontId: front.id,
    backId: back.id,
    frontPaintsAbove: front.paintIndex !== null && back.paintIndex !== null ? front.paintIndex > back.paintIndex : null,
    frontVisible: front.visible,
    backVisible: back.visible,
    frontOpacity: front.opacity,
    backOpacity: back.opacity,
    overlap,
    overlapAlpha,
  };
}
