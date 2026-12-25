/**
 * 55 号服饰层读取与 D13 绑定表（60 号 §5 缺口行 36）。
 *
 * 55 号的袖片不是绕肩枢轴旋转的整块图形，而是绑在手臂两段骨上的描边子段（`.rig-sleeve-stroke`）：
 * 每个节点带 data-limb / data-seg（upper = 肩→肘，fore = 肘→腕）/ data-span（这段骨上的 [a, b]）/ data-garment，
 * 生产 ActorGaitRig 每帧用和皮肤手臂同一组肩 / 肘 / 腕坐标重写它的 d（`M x0 y0 L x1 y1`，节点自身坐标系）。
 *
 * 所以这里做的两件事和旧渲染（g.rig-sleeve + bbox 底边中点）同一口径，只是读的是真实渲染出来的描边端点：
 * 1. 按（手臂, 服饰）分组，读出袖片靠肩那一端（上臂描边里 span a 最小的那条的起点）与袖口那一端
 *    （长袖 = 前臂描边里 span b 最大的那条的终点；短 / 中袖 = 上臂描边里 span b 最大的那条的终点）；
 * 2. 按**服饰合同**（GarmentSpec.sleeveLength）决定远端骑哪段骨：长袖骑 肘→腕，短 / 中袖骑 肩→肘。
 *    声明来自合同，不从渲染结果反推（和宠物 D14 的反相对同一原则）。
 *
 * 本文件不 import human.ts：骨锚点 id 由调用方传进来（避免 human ↔ garment 循环依赖）。
 */
import { labGarmentSpec } from '../scenarios/fashionSamples';
import type { GarmentSpec } from '../../../src/renderers/actor/clothing';
import type { GarmentBindingSpec } from '../assertions/index.js';
import type { BBox, GeometryReader } from '../probes/anchors.js';

export type Limb = 'a' | 'b';
export type SleeveSegment = 'upper' | 'fore';

export const sleevePivotId = (limb: Limb, index: number): string => `sleeve_${limb}_${index}_pivot`;
export const sleeveEndId = (limb: Limb, index: number): string => `sleeve_${limb}_${index}_end`;

/** 一条袖子（同一手臂上同一件服饰的袖片层）在渲染结果里的节点与两个可测点（节点自身用户坐标系） */
export interface GarmentPointNode<Node = unknown> {
  readonly limb: Limb;
  /** 同一只手臂上第几条袖子（内层 / 外套可以叠两层） */
  readonly index: number;
  /** 靠肩一端所在的描边节点（上臂子段） */
  readonly el: Node;
  /** 袖口一端所在的描边节点（长袖在前臂子段，短袖在上臂子段）；没有单独节点时与 el 相同 */
  readonly endEl: Node;
  readonly garmentId: string;
  /** 'outer'（外套袖）/ 'inner'（内层）；没有 data-layer 时按服饰槽位判断 */
  readonly layer: string;
  /** 这条袖子的描边实际包含的骨段（上臂 / 前臂）；与独立预期合同逐段核对 */
  readonly segments: readonly SleeveSegment[];
  readonly pivot: { x: number; y: number };
  /** 袖子远端（袖口那一头） */
  readonly end: { x: number; y: number };
  readonly bbox: BBox;
}

function fail(what: string): never {
  throw new Error(`garment: ${what}`);
}

function parsePair(text: string | null, what: string): { x: number; y: number } {
  const parts = (text ?? '').trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 2 || !parts.every(Number.isFinite)) fail(`${what} is missing or not "x,y" (got "${String(text)}")`);
  return { x: parts[0]!, y: parts[1]! };
}

/** 渲染器写的单段袖片：M x y L x y（静态值与骨骼层每帧值都是这个形态）；别的形态读不懂 = 抛错，不猜 */
const STROKE_SEGMENT = /^M\s*(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)\s*L\s*(-?\d+(?:\.\d+)?)[\s,]+(-?\d+(?:\.\d+)?)$/;
export function parseStrokeSegment(d: string | null, what: string): { start: { x: number; y: number }; end: { x: number; y: number } } {
  const m = STROKE_SEGMENT.exec((d ?? '').trim());
  if (!m) fail(`${what} d is not "M x y L x y" (got "${String(d)}")`);
  const n = m.slice(1).map(Number) as [number, number, number, number];
  return { start: { x: n[0], y: n[1] }, end: { x: n[2], y: n[3] } };
}

/** 节点的全部匹配：优先用宿主自己的 querySelectorAll（假 DOM 与真 DOM 都有），没有就退回 reader.query 的第一条 */
function queryAll<Node>(reader: GeometryReader<Node>, scope: Node, selector: string): Node[] {
  const all = (scope as { querySelectorAll?: (s: string) => ArrayLike<Node> }).querySelectorAll?.(selector);
  if (all) return Array.from(all);
  const first = reader.query(selector);
  return first === null ? [] : [first];
}

/** 一条袖片描边的统一输入（Node 假 DOM 与真实浏览器通道共用同一套装配 / 合同规则） */
export interface SleeveStroke {
  readonly limb: Limb;
  readonly seg: SleeveSegment;
  readonly a: number;
  readonly b: number;
  readonly garmentId: string;
  readonly start: { readonly x: number; readonly y: number };
  readonly end: { readonly x: number; readonly y: number };
}

export interface SleeveAssembly<S extends SleeveStroke = SleeveStroke> {
  readonly limb: Limb;
  readonly index: number;
  readonly garmentId: string;
  readonly layer: string;
  readonly segments: readonly SleeveSegment[];
  readonly pivot: { readonly x: number; readonly y: number };
  readonly end: { readonly x: number; readonly y: number };
  readonly bbox: BBox;
  readonly pivotStroke: S;
  readonly endStroke: S;
}

/**
 * 把读出来的袖片描边按（手臂, 服饰）分组，再按服饰合同决定枢轴 / 袖口各骑哪一段骨。
 * 归属（哪件服饰有袖子、内外层）与骑骨段来自穿搭 + GarmentSpec 定义，渲染只提供端点坐标；
 * Node 通道与浏览器通道共用这一份规则，不各写一套。
 */
export function assembleSleeves<S extends SleeveStroke>(strokes: readonly S[]): SleeveAssembly<S>[] {
  const groups: Array<{ limb: Limb; garmentId: string; index: number; strokes: S[] }> = [];
  const byKey = new Map<string, (typeof groups)[number]>();
  const perLimb = new Map<Limb, number>();
  for (const stroke of strokes) {
    const key = `${stroke.limb}|${stroke.garmentId}`;
    let group = byKey.get(key);
    if (!group) {
      const index = perLimb.get(stroke.limb) ?? 0;
      perLimb.set(stroke.limb, index + 1);
      group = { limb: stroke.limb, garmentId: stroke.garmentId, index, strokes: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.strokes.push(stroke);
  }
  const out: SleeveAssembly<S>[] = [];
  for (const group of groups) {
    const spec = labGarmentSpec(group.garmentId);
    if (!spec) fail(`no GarmentSpec for rendered sleeve garment "${group.garmentId}"`);
    const long = spec.sleeveLength === 'long';
    const upper = group.strokes.filter((s) => s.seg === 'upper' && s.b > s.a);
    const fore = group.strokes.filter((s) => s.seg === 'fore' && s.b > s.a);
    if (upper.length === 0) fail(`sleeve ${group.limb}#${group.index} (${group.garmentId}) has no upper-arm stroke`);
    // 枢轴：上臂描边里 span 起点最小的一条（肩那一头）
    const pivotStroke = [...upper].sort((x, y) => x.a - y.a)[0]!;
    let endStroke: S;
    if (long) {
      if (fore.length === 0) fail(`long sleeve ${group.garmentId} on limb ${group.limb} renders no forearm stroke`);
      endStroke = [...fore].sort((x, y) => y.b - x.b)[0]!;
    } else {
      endStroke = [...upper].sort((x, y) => y.b - x.b)[0]!;
    }
    const all = group.strokes.flatMap((s) => [s.start, s.end]);
    const xs = all.map((p) => p.x);
    const ys = all.map((p) => p.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const bbox: BBox = { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
    const layer = spec.slot === 'outerwear' ? 'outer' : 'inner';
    const segments: SleeveSegment[] = [];
    if (upper.length > 0) segments.push('upper');
    if (fore.length > 0) segments.push('fore');
    out.push({
      limb: group.limb,
      index: group.index,
      garmentId: group.garmentId,
      layer,
      segments,
      pivot: pivotStroke.start,
      end: endStroke.end,
      bbox,
      pivotStroke,
      endStroke,
    });
  }
  return out;
}

/** 读出这个视角下的全部袖片描边（尚未按合同分组；契约核对在装配前用原始描边找缺失） */
export function readSleeveStrokes<Node>(reader: GeometryReader<Node>, viewSelector: string): Array<SleeveStroke & { readonly el: Node }> {
  const scope = reader.query(viewSelector);
  if (scope === null) fail(`view not found (${viewSelector})`);
  const els = queryAll(reader, scope, '.rig-sleeve-stroke');
  const strokes: Array<SleeveStroke & { el: Node }> = [];
  for (const el of els) {
    const limb: Limb = reader.getAttribute(el, 'data-limb') === 'b' ? 'b' : 'a';
    const garmentId = reader.getAttribute(el, 'data-garment') ?? '';
    const seg: SleeveSegment = reader.getAttribute(el, 'data-seg') === 'fore' ? 'fore' : 'upper';
    const span = parsePair(reader.getAttribute(el, 'data-span'), `sleeve stroke ${limb} ${garmentId} data-span`);
    const parsed = parseStrokeSegment(reader.getAttribute(el, 'd'), `sleeve stroke ${limb} ${garmentId} (${seg})`);
    strokes.push({ el, limb, seg, a: span.x, b: span.y, garmentId, start: parsed.start, end: parsed.end });
  }
  return strokes;
}

/**
 * 读出这个视角下渲染出来的全部袖片层（按手臂与 data-garment 分组）。
 * 只读渲染结果：渲染层数据（data-seg / data-span / d）由生产 rig 每帧更新。
 */
export function readGarmentPoints<Node>(reader: GeometryReader<Node>, viewSelector: string): GarmentPointNode<Node>[] {
  const strokes = readSleeveStrokes(reader, viewSelector);
  return assembleSleeves(strokes).map((sleeve) => ({
    limb: sleeve.limb,
    index: sleeve.index,
    el: sleeve.pivotStroke.el,
    endEl: sleeve.endStroke.el,
    garmentId: sleeve.garmentId,
    layer: sleeve.layer,
    segments: sleeve.segments,
    pivot: sleeve.pivot,
    end: sleeve.end,
    bbox: sleeve.bbox,
  }));
}

export interface GarmentBoneIds {
  readonly shoulder: (limb: Limb) => string;
  readonly elbow: (limb: Limb) => string;
  readonly wrist: (limb: Limb) => string;
}

/**
 * 建绑定表只需要这三条。Node 通道喂完整的 GarmentPointNode，浏览器通道喂它自己从真实渲染读出来的同名字段：
 * 绑定表由同一份服饰合同生成，不因为宿主不同而各写一份。
 */
export interface GarmentSleeveRef {
  readonly limb: Limb;
  readonly index: number;
  readonly garmentId: string;
}

/**
 * D13 的绑定表：每条袖子两条绑定。
 * - 靠肩端（pivot）骑 肩→肘（不沿骨滑动）；
 * - 袖口端（end）按服饰合同骑骨：长袖 → 肘→腕；短 / 中袖 → 肩→肘。
 * 阈值用 D13 默认（点到骨 ≤ 0.25 骨长；相邻帧沿骨跳变 ≤ 0.2 骨长），场景可以按 case 覆盖。
 */
export function garmentBindingsOf(
  sleeves: readonly GarmentSleeveRef[],
  bones: GarmentBoneIds,
  opts: { readonly specOf?: (garmentId: string) => GarmentSpec | undefined } = {},
): { readonly bindings: readonly GarmentBindingSpec[]; readonly longSleeves: number; readonly shortSleeves: number } {
  const specOf = opts.specOf ?? labGarmentSpec;
  const bindings: GarmentBindingSpec[] = [];
  let longSleeves = 0;
  let shortSleeves = 0;
  for (const sleeve of sleeves) {
    const spec = specOf(sleeve.garmentId);
    if (!spec) fail(`no GarmentSpec for rendered sleeve garment "${sleeve.garmentId}": the binding must come from the garment contract`);
    const long = spec.sleeveLength === 'long';
    if (long) longSleeves += 1;
    else shortSleeves += 1;
    bindings.push({
      pointAnchorId: sleevePivotId(sleeve.limb, sleeve.index),
      boneStartAnchorId: bones.shoulder(sleeve.limb),
      boneEndAnchorId: bones.elbow(sleeve.limb),
      space: 'svg',
    });
    bindings.push({
      pointAnchorId: sleeveEndId(sleeve.limb, sleeve.index),
      boneStartAnchorId: long ? bones.elbow(sleeve.limb) : bones.shoulder(sleeve.limb),
      boneEndAnchorId: long ? bones.wrist(sleeve.limb) : bones.elbow(sleeve.limb),
      space: 'svg',
    });
  }
  return { bindings, longSleeves, shortSleeves };
}
