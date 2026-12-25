/**
 * 55 号服饰矩阵的浏览器 adapter（60 号 §6）：在动作实验室测试宿主上经真实采集桥逐帧读「真实渲染出来的」袖子和肢体，
 * 交给同一套 D07 / D08 / D13 断言与同一套证据 / 报告。
 *
 * 它只做三件事，不复制任何生产逻辑：
 * 1. 让采集桥在**同一次页面调用**里顺带读出袖片描边（`.rig-sleeve-stroke` 的 data-limb / data-seg / data-span /
 *    data-garment 与 `d` 的起止点）——和关节锚点同一个 renderSeq，截图与几何不会错位（LabPageAdapter 已经核过 renderSeq）；
 *    袖子的分组和枢轴 / 袖口骑哪段骨复用 adapters/garment.ts 的 assembleSleeves 与服饰合同，不从渲染属性里猜内外层；
 * 2. 把桥的关节锚点（`arm:a:shoulder` …）换成绑定表用的 id（`shoulder_a` …），并把袖子的两个可测点加成锚点；
 * 3. **核对独立预期合同**：由 case 的穿搭 + GarmentSpec 推导应存在的袖子层 / 骨段 / 内外层（garmentContract.ts），
 *    真实渲染出来的描边与装配后的袖子必须逐项对得上（缺整条 / 单侧 / 前臂袖片 / 服饰层都会点名失败）；
 *    case 声明的 D13 绑定表也必须由预期袖子（不是实际渲染节点）生成，并与真实渲染重算的结果一致。
 *
 * 肢体方向角与 Node 通道同一口径（human.ts）：手臂 = 肩→腕，腿 = 髋→脚底，全部读渲染后的锚点，不读 solver 的数。
 */
import type { Outfit } from '../../../src/core/types';
import type { LabPointNode, LabPointQuery } from '../../../src/ui/scene/movement/motionLab';
import type { FrameBody } from '../../dynamic-visual/adapters/contracts.js';
import {
  assembleSleeves,
  garmentBindingsOf,
  sleeveEndId,
  sleevePivotId,
  type Limb,
  type SleeveSegment,
  type SleeveStroke,
} from '../../dynamic-visual/adapters/garment.js';
import { LIMBS, elbowId, hipId, kneeId, shoulderId, soleId, wristId } from '../../dynamic-visual/adapters/human.js';
import type { GarmentBindingSpec } from '../../dynamic-visual/assertions/index.js';
import type { Anchor } from '../../dynamic-visual/core/types.js';
import { assertGarmentContract, expectedGarmentContract, type GarmentExpectation } from '../../dynamic-visual/garmentContract.js';
import { LabPageAdapter, type LabPageAdapterOptions } from './dynamicVisual.js';

export const LAB_GARMENT_ADAPTER_ID = 'lab.garment';
export const LAB_GARMENT_ADAPTER_VERSION = '60.3.2';

/** 采集桥 points() 的查询：这一向露出来的全部袖片描边（上臂 / 前臂子段）的起止点与合同属性 */
const SLEEVE_QUERY: LabPointQuery = {
  selector: '.rig-sleeve-stroke',
  attrs: ['data-limb', 'data-seg', 'data-span', 'data-garment'],
  points: { start: { path: 'start' }, end: { path: 'end' } },
};

export interface LabSleeve {
  readonly limb: Limb;
  readonly index: number;
  readonly garmentId: string;
  readonly layer: string;
  readonly segments: readonly SleeveSegment[];
  readonly pivot: { readonly x: number; readonly y: number };
  readonly end: { readonly x: number; readonly y: number };
}

/** 桥读回来的袖片节点 → 原始描边（合同核对要在装配前看到每一段，缺前臂也能点名到具体手臂 / 层） */
function parseSleeveStrokes(nodes: readonly LabPointNode[]): SleeveStroke[] {
  const strokes: SleeveStroke[] = [];
  for (const node of nodes) {
    const limb: Limb = node.attrs['data-limb'] === 'b' ? 'b' : 'a';
    const garmentId = node.attrs['data-garment'] ?? '';
    const seg: SleeveSegment = node.attrs['data-seg'] === 'fore' ? 'fore' : 'upper';
    const span = (node.attrs['data-span'] ?? '').trim().split(/[\s,]+/).map(Number);
    if (span.length !== 2 || !span.every(Number.isFinite)) {
      throw new Error(`lab.garment: 袖片描边 ${limb}#${garmentId}（${seg}）的 data-span 不是 "a,b"（"${String(node.attrs['data-span'])}"）`);
    }
    const start = node.points.start;
    const end = node.points.end;
    if (!start?.visible || !end?.visible) {
      throw new Error(`lab.garment: 真实渲染里的袖片描边 ${limb}#${garmentId}（${seg}）读不到起点或终点（start visible=${String(start?.visible)}, end visible=${String(end?.visible)}）`);
    }
    strokes.push({
      limb,
      seg,
      a: span[0]!,
      b: span[1]!,
      garmentId,
      start: { x: start.x, y: start.y },
      end: { x: end.x, y: end.y },
    });
  }
  return strokes;
}

/** 由 case 的穿搭（look.outfit / outfit）按 GarmentSpec 推导独立预期合同，不从实际渲染的袖子反推 */
function expectationOf(params: Readonly<Record<string, unknown>>, id: string): GarmentExpectation {
  const look = params.look as { readonly outfit?: Partial<Outfit> } | undefined;
  const outfit = look?.outfit ?? (params.outfit as Partial<Outfit> | undefined);
  if (!outfit) throw new Error(`${id}: case 没有 parameters.look.outfit / parameters.outfit，无法按穿搭 + GarmentSpec 推导服饰独立预期合同`);
  return expectedGarmentContract(outfit);
}

export class LabGarmentPageAdapter extends LabPageAdapter {
  constructor(opts: Omit<LabPageAdapterOptions, 'id' | 'version'> & { readonly id?: string; readonly version?: string }) {
    super({ ...opts, id: opts.id ?? LAB_GARMENT_ADAPTER_ID, version: opts.version ?? LAB_GARMENT_ADAPTER_VERSION });
  }

  protected override pointQuery(): LabPointQuery {
    return SLEEVE_QUERY;
  }

  protected override async observeFrame(): Promise<FrameBody> {
    const body = await super.observeFrame();
    const read = this.read;
    if (!read) throw new Error(`${this.id}: observe() 之前没有读到帧`);
    const expectation = expectationOf(this.params, this.id);
    const context = `${this.id}: 真实渲染（${String(this.params.outfitId ?? '?')}）`;
    const strokes = parseSleeveStrokes(read.points);
    // ---- 0. 独立预期合同：原始描边必须包含合同要求的每条袖子 / 每条手臂 / 每个骨段，且不能出现本应隐藏的层
    assertGarmentContract(expectation, { strokes }, context);
    if (read.points.length === 0) {
      throw new Error(`${this.id}: 这一向没有渲染出任何 .rig-sleeve-stroke（或采集桥没有 points()）：服饰矩阵只收真的渲染出袖子的搭配`);
    }
    const sleeves: LabSleeve[] = assembleSleeves(strokes).map((sleeve) => ({
      limb: sleeve.limb,
      index: sleeve.index,
      garmentId: sleeve.garmentId,
      layer: sleeve.layer,
      segments: sleeve.segments,
      pivot: { x: sleeve.pivot.x, y: sleeve.pivot.y },
      end: { x: sleeve.end.x, y: sleeve.end.y },
    }));
    assertGarmentContract(
      expectation,
      {
        strokes,
        sleeves: sleeves.map((s) => ({ limb: s.limb, index: s.index, garmentId: s.garmentId, layer: s.layer, segments: s.segments })),
      },
      context,
    );

    // ---- 1. 核对声明：case 声明的绑定表必须由预期合同（穿搭 + GarmentSpec）生成，并与真实渲染重算结果一致
    const declared = this.params.garmentBindings as readonly GarmentBindingSpec[] | undefined;
    if (!Array.isArray(declared) || declared.length === 0) {
      throw new Error(`${this.id}: case 没有声明 parameters.garmentBindings（绑定表必须来自服饰合同，不能由 adapter 现编）`);
    }
    const expectedBindings = garmentBindingsOf(expectation.sleeves, { shoulder: shoulderId, elbow: elbowId, wrist: wristId }).bindings;
    // 绑定表按 pointAnchorId 归一后比较：不同朝向的 DOM 手臂顺序可以相反，但每个测点骑哪段骨必须完全一致
    const canonical = (bindings: readonly GarmentBindingSpec[]): string =>
      JSON.stringify([...bindings].sort((a, b) => a.pointAnchorId.localeCompare(b.pointAnchorId)));
    if (canonical(declared) !== canonical(expectedBindings)) {
      throw new Error(
        `${this.id}: case 声明的 parameters.garmentBindings 与独立预期合同（穿搭 + GarmentSpec）不一致\n` +
          `  合同预期: ${JSON.stringify(expectedBindings)}\n  case 声明: ${JSON.stringify(declared)}`,
      );
    }
    const built = garmentBindingsOf(sleeves, { shoulder: shoulderId, elbow: elbowId, wrist: wristId }).bindings;
    if (canonical(built) !== canonical(expectedBindings)) {
      throw new Error(
        `${this.id}: 真实渲染出来的袖子（${sleeves.map((s) => `${s.limb}#${s.index}:${s.garmentId}`).join(' / ')}）按合同算出的绑定表和独立预期合同不一致\n` +
          `  合同预期: ${JSON.stringify(expectedBindings)}\n  真实渲染: ${JSON.stringify(built)}`,
      );
    }

    // ---- 2. 骨锚点：桥的关节 id → 绑定表用的 id（只做改名，不改坐标）
    const byId = new Map(body.anchors.map((a) => [a.id, a] as const));
    const anchors: Anchor[] = [...body.anchors];
    const alias = (from: string, to: string): Anchor | undefined => {
      const a = byId.get(from);
      if (a) anchors.push({ ...a, id: to });
      return a;
    };
    for (const limb of LIMBS) {
      alias(`arm:${limb}:shoulder`, shoulderId(limb));
      alias(`arm:${limb}:elbow`, elbowId(limb));
      alias(`arm:${limb}:wrist`, wristId(limb));
      alias(`leg:${limb}:hip`, hipId(limb));
      alias(`leg:${limb}:knee`, kneeId(limb));
      alias(`leg:${limb}:sole`, soleId(limb));
    }

    // ---- 3. 服饰点：枢轴与袖口（画布坐标，和关节锚点同一个空间）
    for (const s of sleeves) {
      anchors.push({ id: sleevePivotId(s.limb, s.index), p: { x: s.pivot.x, y: s.pivot.y, space: 'svg' }, ownerId: this.who, visible: true });
      anchors.push({ id: sleeveEndId(s.limb, s.index), p: { x: s.end.x, y: s.end.y, space: 'svg' }, ownerId: this.who, visible: true });
    }

    // ---- 4. 肢体方向角（度）：肩→腕、髋→脚底，全部读渲染后的锚点
    const angles: Record<string, number> = { ...((body.state.angles ?? {}) as Record<string, number>) };
    for (const limb of LIMBS) {
      const shoulder = byId.get(`arm:${limb}:shoulder`);
      const wrist = byId.get(`arm:${limb}:wrist`);
      if (shoulder && wrist) angles[`arm_${limb}`] = (Math.atan2(wrist.p.x - shoulder.p.x, wrist.p.y - shoulder.p.y) * 180) / Math.PI;
      const hip = byId.get(`leg:${limb}:hip`);
      const sole = byId.get(`leg:${limb}:sole`);
      if (hip && sole) angles[`leg_${limb}`] = (Math.atan2(sole.p.x - hip.p.x, sole.p.y - hip.p.y) * 180) / Math.PI;
    }
    // case 声明了却量不到的键：直接失败，不让它变成一条「没有数据」的静默通过
    for (const key of (this.params.angleKeys ?? []) as readonly string[]) {
      if (!Number.isFinite(angles[key])) {
        throw new Error(`${this.id}: case 声明了角度键 ${key}，但这一向的真实渲染里读不到它（桥没有给出对应的关节锚点）`);
      }
    }

    return {
      ...body,
      anchors,
      state: {
        ...body.state,
        angles,
        garments: sleeves.map((s) => ({ limb: s.limb, index: s.index, garment: s.garmentId, layer: s.layer })),
      },
    };
  }
}
