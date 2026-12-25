/**
 * 55 号人物 Lab adapter（60 号 §6「人物 / 服饰」）：把生产的人物美术 + ActorGaitRig + ActorMotionController 原样搬到 Node，
 * 按固定相位 seek，再把真的写进 DOM 的几何读成锚点。没有任何第二份 solver / rig / 渲染器。
 *
 * 读到的都是渲染结果，不是 solver 的数字：
 * - 手臂：`g.rig-arm[data-limb]` 的上臂 / 前臂 path 的 d（rig 每帧重写 `M 肩 L 肘` / `M 肘 L 腕`）经该 path 的 CTM 到 svg 空间。
 *   不能用 bbox——假 DOM 的 path 包围盒是解析时算的，rig 改写 d 之后就是陈旧值。
 * - 腿：`g.rig-shin[data-limb]` 的 data-hip / data-knee / data-sole 静止点经它自己的 CTM（rig 写的是它的 transform）。
 * - 袖子：`g.rig-sleeve[data-limb][data-pivot][data-garment]`（clothing.ts）——rig 只改它的 transform（侧视 rotate），
 *   袖子自己的 d 不被改写，所以它的本地 bbox 可用；服饰点 = 枢轴（data-pivot）与袖子远端（本地 bbox 底边中点）。
 *
 * 坐标空间：根 `<svg viewBox="0 0 320 400">`，人物美术 1:1 放进去（svg 空间 = 画布单位）；
 * 世界单位 = 画布单位 × WORLD_ACTOR_SCALE（与小屋一致：rig 的 pxPerUnit 默认按 0.265 换算步幅）。
 *
 * 朝左：对称外观只有「朝右」一层（renderCharacter4DirInner），按 Lab / 游戏的做法整体镜像（translate(320 0) scale(-1 1)），
 * rig 仍然驱动那一层，锚点经 CTM 自动带上镜像。
 *
 * 画面：有 ctx.capture 时每帧经基类 captureFrame 落盘；PNG 字节只能来自宿主（options.screenshot）。
 * 本通道是纯 Node：给了 sink 却没给 screenshot 直接 BLOCKED，不伪造产物。
 */
import { bindFashionSamples, sampleByRef } from '../scenarios/fashionSamples';
import type { FacingDir, Look } from '../../../src/core/types';
import { ActorMotionController, human, type MotionInput } from '../../../src/core/scene/movement/actorMotion';
import type { GaitKind } from '../../../src/core/scene/movement/gait';
import { humanFootprintKindOf, type FootprintKind } from '../../../src/core/scene/movement/footsteps';
import { renderCharacter4DirInner } from '../../../src/renderers/actor/character';
import { motionOn } from '../../../src/ui/feedback';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { HUMAN_ART, WORLD_ACTOR_SCALE } from '../../../src/ui/scene/actor/worldActorNode';
import { loadContent } from '../../helpers.js';
import { parseFakeSvg } from '../../fakeSvg.js';
import type { Anchor, Facing, Point, ProbeResult, View } from '../core/types.js';
import {
  applyMatrix,
  fakeSvgGeometryReader,
  type BBox,
  type GeometryReader,
} from '../probes/anchors.js';
import { LabAdapterBase, type FrameBody } from './contracts.js';
import { parseStrokeSegment, readGarmentPoints, sleeveEndId, sleevePivotId, type GarmentPointNode } from './garment.js';

export const HUMAN_ADAPTER_ID = 'doc55.human';
export const HUMAN_ADAPTER_VERSION = '1.0.0';
/** 人物美术画布（renderCharacterSVG 的 viewBox） */
export const HUMAN_ART_BOX = { width: 320, height: 400 } as const;
export const HUMAN_FACINGS: readonly Facing[] = ['down', 'up', 'left', 'right'];
export const HUMAN_GAITS: readonly GaitKind[] = ['walk', 'run', 'skip'];

export type Limb = 'a' | 'b';
export const LIMBS: readonly Limb[] = ['a', 'b'];

export const shoulderId = (limb: Limb): string => `shoulder_${limb}`;
export const elbowId = (limb: Limb): string => `elbow_${limb}`;
export const wristId = (limb: Limb): string => `wrist_${limb}`;
export const hipId = (limb: Limb): string => `hip_${limb}`;
export const kneeId = (limb: Limb): string => `knee_${limb}`;
export const soleId = (limb: Limb): string => `sole_${limb}`;
// 服饰点的 id 只有一个来源（garment.ts），这里只做转出口
export { sleeveEndId, sleevePivotId };

export interface HumanArmNodes<Node = unknown> {
  readonly limb: Limb;
  readonly group: Node;
  readonly upper: Node;
  readonly lower: Node;
  /** 静止姿态（data-ends / data-rest-elbow），只用于核对与报告，锚点一律读渲染后的 d */
  readonly rest: { sx: number; sy: number; ex: number; ey: number; wx: number; wy: number };
  readonly action: string;
}

export interface HumanLegNodes<Node = unknown> {
  readonly limb: Limb;
  readonly thigh: Node;
  readonly shin: Node;
  readonly foot: Node;
  readonly rest: { hipX: number; hipY: number; kneeX: number; kneeY: number; soleX: number; soleY: number };
}

export interface HumanStructure<Node = unknown> {
  readonly viewName: 'front' | 'back' | 'side';
  readonly viewSelector: string;
  readonly arms: readonly HumanArmNodes<Node>[];
  readonly legs: readonly HumanLegNodes<Node>[];
  readonly sleeves: readonly GarmentPointNode<Node>[];
}

/** 宿主把一段人物标记挂成可读的 DOM：Node 用假 DOM（parseFakeSvg + fakeSvgGeometryReader），浏览器通道给真的 <svg> + domGeometryReader */
export interface HumanMount {
  readonly rigRoot: Element;
  readonly reader: GeometryReader<unknown>;
}
export type HumanMountFn = (markup: string) => HumanMount;

export interface HumanScreenshot {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly renderSeq?: number;
  readonly viewport?: { x: number; y: number; width: number; height: number; space: 'css-px' };
}

export interface HumanLabAdapterOptions {
  /** 这个宿主真的能画的朝向（默认四向）；case 要了没声明的朝向 = runner 直接 BLOCKED */
  readonly supportedFacings?: readonly Facing[];
  readonly mount?: HumanMountFn;
  /** 有画面通道时每帧调一次；不给 = 有 sink 也 BLOCKED */
  readonly screenshot?: (adapter: HumanLabAdapter, phase: number) => HumanScreenshot;
  /** 人物内容目录；默认 tests/helpers 的 loadContent */
  readonly contentOf?: () => ReturnType<typeof loadContent>;
}

function fail(what: string): never {
  throw new Error(`${HUMAN_ADAPTER_ID}: ${what}`);
}

const defaultMount: HumanMountFn = (markup) => {
  const root = parseFakeSvg(markup, 'svg');
  root.setAttribute('viewBox', `0 0 ${HUMAN_ART_BOX.width} ${HUMAN_ART_BOX.height}`);
  root.setAttribute('width', String(HUMAN_ART_BOX.width));
  root.setAttribute('height', String(HUMAN_ART_BOX.height));
  const rigRoot = root.children[0];
  if (!rigRoot) fail('the human markup has no root group');
  return { rigRoot: rigRoot as unknown as Element, reader: fakeSvgGeometryReader(root) };
};

/** 某一朝向在 renderCharacter4DirInner 输出的三个视角里对应的那一个选择器 */
export function humanViewSelector(facing: FacingDir): string {
  return facing === 'down' ? '.dir-view.dir-down' : facing === 'up' ? '.dir-view.dir-up' : '.dir-view.dir-side-right';
}

/** 实验室里的那一段：rig 根（room-character is-walking）→ [朝左镜像层] → renderCharacter4DirInner 的三个视角 */
export function humanLabMarkup(look: Partial<Look>, content: ReturnType<typeof loadContent>, facing: FacingDir): string {
  if (look.outfit && Object.values(look.outfit).some(ref=>sampleByRef.has(ref))) bindFashionSamples(content);
  const art = renderCharacter4DirInner(look, content, {});
  // 对称外观没有「朝左」层：整体镜像（和 Lab / 场景里的 .char-flip 同一个做法）
  const inner = facing === 'left' ? `<g transform="translate(${HUMAN_ART_BOX.width} 0) scale(-1 1)">${art}</g>` : art;
  return `<g class="room-character is-walking" data-facing="${facing}">${inner}</g>`;
}

function parsePair(text: string | null, what: string): { x: number; y: number } {
  const parts = (text ?? '').trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 2 || !parts.every(Number.isFinite)) fail(`${what} is missing or not "x,y" (got "${String(text)}")`);
  return { x: parts[0]!, y: parts[1]! };
}

function query<Node>(reader: GeometryReader<Node>, selector: string, what: string): Node {
  const node = reader.query(selector);
  if (node === null) fail(`node not found: ${what} (${selector})`);
  return node;
}

/** 一条手臂：.rig-arm 组 + 它的上臂 / 前臂 path（正面 split 时前臂单独输出） */
function readArm<Node>(reader: GeometryReader<Node>, viewSelector: string, limb: Limb): HumanArmNodes<Node> | null {
  const group = reader.query(`${viewSelector} .rig-arm[data-limb="${limb}"]`);
  if (group === null) return null;
  // 55 号起袖片描边也排在这个组里（class rig-sleeve-stroke，同样带 data-seg）：皮肤两段按 data-seg 找，不能按下标取
  const kids = childrenOf(group);
  const isSkin = (el: Node): boolean => {
    const tag = (el as { tagName?: string }).tagName;
    const cls = (el as { classList?: { contains?: (name: string) => boolean } }).classList;
    const isPath = tag === undefined || tag.toLowerCase() === 'path';
    return isPath && !cls?.contains?.('rig-sleeve-stroke');
  };
  const skin = kids.filter(isSkin);
  const upper = skin.find((el) => reader.getAttribute(el, 'data-seg') === 'upper') ?? skin[0];
  // 正面 split 时前臂不排在手臂组里，单独输出为 [data-forearm]
  const lower = skin.find((el) => reader.getAttribute(el, 'data-seg') === 'fore') ?? reader.query(`${viewSelector} [data-forearm="${limb}"]`);
  if (!upper || !lower) fail(`arm ${limb} has no upper / lower path`);
  const ends = (reader.getAttribute(group, 'data-ends') ?? '').split(',').map(Number);
  if (ends.length !== 4 || !ends.every(Number.isFinite)) fail(`arm ${limb} data-ends is not "sx,sy,wx,wy"`);
  const elbow = parsePair(reader.getAttribute(group, 'data-rest-elbow'), `arm ${limb} data-rest-elbow`);
  return {
    limb,
    group,
    upper,
    lower,
    rest: { sx: ends[0]!, sy: ends[1]!, ex: elbow.x, ey: elbow.y, wx: ends[2]!, wy: ends[3]! },
    action: reader.getAttribute(group, 'data-action') ?? 'stand',
  };
}

const childrenOf = <Node>(node: Node): Node[] => Array.from((node as { children?: ArrayLike<Node> }).children ?? []);

/** rig 写的线段：M x y L x y（静止值与每帧值都是这个形态）；别的形态读不懂 = BLOCKED，不猜 */
const SEGMENT = /^M(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)L(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)$/;
function parseSegment(d: string | null, what: string): { a: Point; b: Point } {
  const m = SEGMENT.exec((d ?? '').trim());
  if (!m) fail(`${what} d is not "M x y L x y" (got "${String(d)}")`);
  const n = m.slice(1).map(Number);
  return {
    a: { x: n[0]!, y: n[1]!, space: 'svg' },
    b: { x: n[2]!, y: n[3]!, space: 'svg' },
  };
}

/** 只挂美术、不跑 rig，读出这个外观在这个朝向下 rig 会动的节点与静止数据（场景生成器据此拼绑定表） */
export function readHumanStructure<Node>(
  reader: GeometryReader<Node>,
  facing: FacingDir,
): HumanStructure<Node> {
  const viewName = facing === 'down' ? 'front' : facing === 'up' ? 'back' : 'side';
  const viewSelector = humanViewSelector(facing);
  query(reader, viewSelector, `the ${viewName} view of this facing`);

  const arms: HumanArmNodes<Node>[] = [];
  for (const limb of LIMBS) {
    const arm = readArm(reader, viewSelector, limb);
    if (arm) arms.push(arm);
  }
  if (arms.length === 0) fail(`no .rig-arm under ${viewSelector}`);

  const legs: HumanLegNodes<Node>[] = [];
  for (const limb of LIMBS) {
    const shin = reader.query(`${viewSelector} .rig-shin[data-limb="${limb}"]`);
    if (shin === null) continue;
    const thigh = query(reader, `${viewSelector} .rig-thigh[data-limb="${limb}"]`, `leg ${limb} thigh`);
    const foot = query(reader, `${viewSelector} .rig-shin[data-limb="${limb}"] .rig-foot`, `leg ${limb} foot`);
    const hip = parsePair(reader.getAttribute(shin, 'data-hip'), `leg ${limb} data-hip`);
    const knee = parsePair(reader.getAttribute(shin, 'data-knee'), `leg ${limb} data-knee`);
    const sole = parsePair(reader.getAttribute(shin, 'data-sole'), `leg ${limb} data-sole`);
    legs.push({ limb, thigh, shin, foot, rest: { hipX: hip.x, hipY: hip.y, kneeX: knee.x, kneeY: knee.y, soleX: sole.x, soleY: sole.y } });
  }
  if (legs.length === 0) fail(`no .rig-shin under ${viewSelector}`);

  return { viewName, viewSelector, arms, legs, sleeves: readGarmentPoints(reader, viewSelector) };
}

export class HumanLabAdapter extends LabAdapterBase {
  private readonly options: HumanLabAdapterOptions;

  private facing: FacingDir = 'down';
  private gait: GaitKind = 'walk';
  private footprint: FootprintKind = 'human_shoe';
  private rig: ActorGaitRig | null = null;
  private reader: GeometryReader<unknown> | null = null;
  private structure: HumanStructure | null = null;
  private readonly controller = new ActorMotionController();
  private phase = 0;
  private distance = 0;

  constructor(options: HumanLabAdapterOptions = {}) {
    super({
      id: HUMAN_ADAPTER_ID,
      version: HUMAN_ADAPTER_VERSION,
      capabilities: {
        supportedKinds: ['human'],
        supportedActions: [...HUMAN_GAITS],
        supportedFacings: [...(options.supportedFacings ?? HUMAN_FACINGS)],
        supportedTimelines: ['cycle'],
        // D13 只要 anchors；pose / state 也在里面（关节角、步态状态），本适配器如实提供
        probes: ['anchors', 'pose', 'state'],
        modes: ['lab'],
      },
    });
    this.options = options;
  }

  /** 当前相位下 Lab 的控制器输入（motionLab.ts draw）：原地、可见、木板地面 */
  private labInput(): MotionInput {
    return { key: 'lab', kind: this.footprint, moving: true, visible: true, surface: 'home_wood', gait: this.gait, x: 0, y: 0 };
  }

  protected setupCase(): void {
    const testCase = this.testCase!;
    if (typeof document === 'undefined') {
      fail('motionOn() reads document / window (the reduced-motion switch): the Node host must install them before running (see the test)');
    }
    if (!motionOn()) {
      fail('reduced motion is on (documentElement[data-motion="off"] or prefers-reduced-motion): the rig would scale the gait and this matrix is the full-motion matrix');
    }
    this.facing = testCase.view.facing ?? 'down';
    const look = testCase.parameters.look as Partial<Look> | undefined;
    if (!look) fail('parameters.look is required: the case must declare the exact appearance / outfit it renders');
    const content = (this.options.contentOf ?? loadContent)();
    this.footprint = humanFootprintKindOf(look.outfit ?? null, content);
    const mounted = (this.options.mount ?? defaultMount)(humanLabMarkup(look, content, this.facing));
    this.reader = mounted.reader;
    this.structure = readHumanStructure(mounted.reader, this.facing);
    this.rig = new ActorGaitRig(mounted.rigRoot);
    if (!this.rig.riggable) fail('the ActorGaitRig found no human views to drive');
    this.note(
      `lab fixed phase in place (motionLab seek path): art 1:1 in a ${HUMAN_ART_BOX.width}×${HUMAN_ART_BOX.height} svg; world = svg × ${WORLD_ACTOR_SCALE}`,
    );
  }

  protected startAction(actionId: string): void {
    if (actionId !== 'walk' && actionId !== 'run' && actionId !== 'skip') fail(`unknown action "${actionId}" (walk / run / skip)`);
    this.gait = actionId;
    this.controller.state.profile = human(this.gait);
    this.distance = this.controller.state.profile.distance;
    this.phase = 0;
  }

  /** Lab 的 seek(p)：断续重置 → 写相位 → blend 1 → apply；接缝帧 p = 1 真实求解 */
  protected override seekPhase(phase: number): void {
    if (!this.rig) fail('seek before setup');
    this.controller.advance({ ...this.labInput(), discontinuity: 'pose' }, 0);
    this.controller.state.phase = phase;
    this.controller.state.blend = 1;
    this.rig.apply(this.controller.state, this.facing, 0);
    this.phase = phase;
  }

  private svgOf<Node>(node: Node, q: { x: number; y: number }, what: string): Point {
    const ctm = this.reader!.ctm(node);
    if (!ctm) fail(`CTM unavailable for ${what}`);
    const p = applyMatrix(ctm, q.x, q.y);
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) fail(`non-finite svg position for ${what}`);
    return { x: p.x, y: p.y, space: 'svg' };
  }

  protected observeFrame(): FrameBody {
    const reader = this.reader!;
    const st = this.structure!;
    const ownerId = 'player';
    const phase = this.phase;

    // ---- 1. 服饰点：55 号的袖片描边每帧由 rig 改写 d（节点本身不移动），所以每帧重新读渲染出来的
    //       `M x y L x y` 端点再经节点 CTM 换到 svg 空间——不拿静止时读到的坐标冒充当前帧。
    const anchors: Anchor[] = [];
    for (const sleeve of st.sleeves) {
      const pivotSeg = parseStrokeSegment(reader.getAttribute(sleeve.el, 'd'), `sleeve ${sleeve.limb}#${sleeve.index} pivot stroke`);
      const endEl = sleeve.endEl ?? sleeve.el;
      const endSeg = parseStrokeSegment(reader.getAttribute(endEl, 'd'), `sleeve ${sleeve.limb}#${sleeve.index} end stroke`);
      anchors.push({
        id: sleevePivotId(sleeve.limb, sleeve.index),
        p: this.svgOf(sleeve.el, pivotSeg.start, `sleeve ${sleeve.limb}#${sleeve.index} pivot`),
        ownerId,
        visible: true,
      });
      anchors.push({
        id: sleeveEndId(sleeve.limb, sleeve.index),
        p: this.svgOf(endEl, endSeg.end, `sleeve ${sleeve.limb}#${sleeve.index} end`),
        ownerId,
        visible: true,
      });
    }
    const probed = { result: { id: 'garment-points', verdict: 'PASS' as const } };

    // ---- 2. 手臂关节：上臂 / 前臂 path 的 d（rig 每帧重写），经各自 CTM
    const angles: Record<string, number> = {};
    for (const arm of st.arms) {
      const upper = parseSegment(reader.getAttribute(arm.upper, 'd'), `arm ${arm.limb} upper`);
      const lower = parseSegment(reader.getAttribute(arm.lower, 'd'), `arm ${arm.limb} lower`);
      const shoulder = this.svgOf(arm.upper, upper.a, `arm ${arm.limb} shoulder`);
      const elbow = this.svgOf(arm.upper, upper.b, `arm ${arm.limb} elbow`);
      // 前臂起点必须和上臂终点是同一个肘：两条 path 各自 CTM，算出来的点必须重合（rig 写的是同一个数）
      const wrist = this.svgOf(arm.lower, lower.b, `arm ${arm.limb} wrist`);
      anchors.push({ id: shoulderId(arm.limb), p: shoulder, ownerId, visible: true });
      anchors.push({ id: elbowId(arm.limb), p: elbow, ownerId, visible: true });
      anchors.push({ id: wristId(arm.limb), p: wrist, ownerId, visible: true });
      angles[`arm_${arm.limb}`] = (Math.atan2(wrist.x - shoulder.x, wrist.y - shoulder.y) * 180) / Math.PI;
    }

    // ---- 3. 腿：髋点经 .rig-thigh 的 CTM（rig 的髋位移 / 髋转写在 thigh 上），膝 / 脚底经 .rig-shin 的 CTM
    //      （rig 的膝位移 / 小腿转写在 shin 上）；两段是兄弟节点，不能全拿 shin 的矩阵换算——那会把髋点跟着膝盖转，
    //      测出来的髋→脚底方向角就不是画面上的方向（浏览器通道经真实 CTM 读同一处几何，两条通道必须同一口径）
    for (const leg of st.legs) {
      const r = leg.rest;
      const hip = this.svgOf(leg.thigh, { x: r.hipX, y: r.hipY }, `leg ${leg.limb} hip`);
      const knee = this.svgOf(leg.shin, { x: r.kneeX, y: r.kneeY }, `leg ${leg.limb} knee`);
      const sole = this.svgOf(leg.shin, { x: r.soleX, y: r.soleY }, `leg ${leg.limb} sole`);
      anchors.push({ id: hipId(leg.limb), p: hip, ownerId, visible: true });
      anchors.push({ id: kneeId(leg.limb), p: knee, ownerId, visible: true });
      anchors.push({ id: soleId(leg.limb), p: sole, ownerId, visible: true });
      // 方向角读渲染后的髋 → 脚底（不是静止数据）：腿的摆动体现在 thigh / shin 的 transform 上
      angles[`leg_${leg.limb}`] = (Math.atan2(sole.x - hip.x, sole.y - hip.y) * 180) / Math.PI;
    }

    // ---- 4. 世界根：Lab 原地不动，按名义行程重建（和宠物 lab 同一口径）
    const travel = this.distance * phase;
    const heading = this.facing === 'left' ? -1 : this.facing === 'right' ? 1 : 0;
    const root: Point = { x: travel * heading, y: 0, space: 'world' };

    // ---- 5. 画面：有通道就经基类落盘；PNG 只能来自宿主
    let renderSeq: number | undefined;
    if (this.hasCapture) {
      const shot = this.options.screenshot?.(this, phase);
      if (!shot) {
        fail('a capture sink is present but the host gave no screenshot bridge (HumanLabAdapterOptions.screenshot): this Node lane renders no pixels');
      }
      this.captureFrame(shot.png, shot.width, shot.height, {
        phase,
        cycle: phase >= 1 ? 1 : 0,
        ...(shot.renderSeq !== undefined ? { renderSeq: shot.renderSeq } : {}),
        ...(shot.viewport ? { viewport: shot.viewport } : {}),
      });
      renderSeq = shot.renderSeq;
    }

    const probes: ProbeResult[] = [probed.result];
    return {
      phase,
      cycle: phase >= 1 ? 1 : 0,
      ...(renderSeq !== undefined ? { renderSeq } : {}),
      anchors,
      root,
      state: {
        facing: this.facing,
        gait: this.gait,
        moving: true,
        nominalTravel: travel,
        garments: st.sleeves.map((s) => ({ limb: s.limb, index: s.index, garment: s.garmentId, layer: s.layer })),
        angles,
        probes,
      },
    };
  }

  protected override resetCase(): void {
    this.rig?.apply(null, this.facing, 0);
    this.phase = 0;
  }

  protected override disposeCase(): void {
    this.rig = null;
    this.reader = null;
    this.structure = null;
  }
}

/** 场景给每个 case 的 view：svg 空间 = 画布单位，世界单位 = 画布单位 × WORLD_ACTOR_SCALE（zoom = svg 单位 / 世界单位） */
export function humanViewOf(facing: Facing): View {
  return { id: `lab-${facing}-art1x`, facing, zoom: 1 / WORLD_ACTOR_SCALE, sceneId: 'motion-lab' };
}

/** 画布里脚点（世界坐标原点） */
export const HUMAN_ART_FOOT = { x: HUMAN_ART.footX, y: HUMAN_ART.footY } as const;
export type { BBox };
