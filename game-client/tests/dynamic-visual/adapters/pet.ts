/**
 * 57 号宠物 Lab adapter（60 号 §6「猫/狗/兔/鸭」、57 号 §9 T15、TESTING.md §6.3.2 B.2 / C「动物肢体完整」）。
 *
 * 做什么：把生产 Motion Lab 的「固定相位」路径原样搬到 Node——同一套 renderPet4DirInner 美术、ActorGaitRig、
 * ActorMotionController / animalSolver。每个相位 seek 一次，再把真的写进 DOM 的几何读成锚点。这里没有第二份 solver / rig /
 * 渲染器：只有「怎么挂、怎么推进相位、怎么读」。
 *
 * 读到的都是渲染结果，不是 solver 的数字（60 号 §5：「不能以预期 solver 值替代实际 SVG 矩阵」）：
 * - 爪：.pet-paw-wrap 的 transform 作用在 data-origin 上（经框架 probeAnchors，CTM 到 svg 空间）；
 * - 腿：.pet-leg-fill 的 d（M 挂点 Q 膝 踝）的三个端点；
 * - 躯干 / 头 / 尾 / 耳 / 翼：各自 transform 属性里的矩阵，加上该 transform 自己写出的枢轴点（尾段 translate(-cx -cy) /
 *   rotate(a cx cy)）。「挂在父段上」= 子段矩阵作用于枢轴 ≡ 父段矩阵作用于同一个静止点——两张独立写出的 transform 必须一致，
 *   所以 D01 比的是两处真实渲染，不是拿一个数和自己比。
 *
 * 相位驱动与 motionLab.ts draw(p) 的无 dt 分支（固定相位，231–248 行）一致：
 *   controller.advance({...input, discontinuity:'pose'}, 0); state.phase = p; state.blend = 1; rig.apply(state, facing, 0)
 * 控制器参数取 Lab 的默认档（preset 56、速度 100%）：profile = animals[物种][走/跑]，行程取腿够得着的那个（petLegReach，和游戏里
 * animalRig 装进 state.profile 的是同一个数，见 configureLikeLab），耳幅 / 尾幅 / 次级频率是 resetControls() 的字面默认值。
 * Lab 是这些默认值的唯一写者，motionLab.ts 列在每个 case 的 dependencies 里：Lab 改了，这些 case 重跑。
 * 唯一不同：接缝帧按 p = 1 真实求解（Lab 滑块是 (p+1)%1），D08 才能真的比首末帧。
 *
 * 坐标空间：根 <svg viewBox="0 0 100 100">，宠物美术 1:1 放进去，所以 svg 空间就是 100×100 画布单位（55/56 的「SVG unit」）；
 * 世界单位 = 画布单位 / view.zoom，view.zoom = 1 / PET_ACTOR_SCALE（worldActorNode：宠物画布的世界比例）。
 * 朝左用 renderPetSVG 自己的镜像写法 translate(100 0) scale(-1 1)（Lab 是 scale(-1 1) translate(-50 -95) 再靠外层摆放；
 * 镜像本身一样，只是让画面留在 viewBox 里）。
 *
 * 画面：有 ctx.capture 时每帧经基类 captureFrame 落盘；PNG 字节只能来自宿主（options.screenshot）。本通道是纯 Node，
 * 没有宿主给图：给了 sink 却没给 screenshot 直接 BLOCKED，不伪造产物——浏览器采集通道接手时只需提供 mount + screenshot。
 */
import type { FacingDir, PetDef, PetKind } from '../../../src/core/types';
import { ActorMotionController, animals, type MotionInput } from '../../../src/core/scene/movement/actorMotion';
import { petLegReach, type PetLegRest } from '../../../src/core/scene/movement/animalSolver';
import { PET_ALL_ACTIONS, PET_SPECIES_ACTIONS, PET_SPECIES_GAIT, petActionOfAll } from '../../../src/core/scene/actor/petSpecies';
import { renderPet4DirInner } from '../../../src/renderers/actor/pets';
import { motionOn } from '../../../src/ui/feedback';
import { ActorGaitRig } from '../../../src/ui/scene/actor/actorGaitRig';
import { PET_ACTOR_SCALE } from '../../../src/ui/scene/actor/worldActorNode';
import { loadContent } from '../../helpers.js';
import { parseFakeSvg } from '../../fakeSvg.js';
import type { Anchor, Facing, Point, ProbeResult, View } from '../core/types.js';
import {
  applyMatrix,
  fakeSvgGeometryReader,
  parseSvgTransform,
  probeAnchors,
  type AnchorSpec,
  type GeometryReader,
  type SvgMatrix,
  type ViewTransform,
} from '../probes/anchors.js';
import { createContactTracker, GROUND_SURFACE, type ContactFrameOutput, type ContactSurface, type ContactTracker } from '../probes/contact.js';
import { LabAdapterBase, type FrameBody } from './contracts.js';

export const PET_ADAPTER_ID = 'doc57.pet';
export const PET_ADAPTER_VERSION = '1.0.0';

/** 现有小伙伴 = PET_SPECIES_GAIT 的 key（目录是唯一来源，不手写物种数）；新增物种时场景生成器自动带上 */
export const PET_SPECIES: readonly PetKind[] = Object.keys(PET_SPECIES_GAIT) as PetKind[];
/** 会游泳的物种 = 专属行为目录里有水面 swim 动作的（PET_SPECIES_ACTIONS；只有鸭） */
export const PET_SWIM_SPECIES: readonly PetKind[] = PET_SPECIES.filter((species) =>
  PET_SPECIES_ACTIONS[species].some((action) => action.anim === 'swim' && action.surface?.includes('water')),
);
export const PET_FACINGS: readonly Facing[] = ['down', 'up', 'left', 'right'];
/** 动作 id：walk / run = 物种真实的慢 / 快地面步态；swim = Lab 的「swim」档（会游的物种：gait 走 + swimming） */
export const PET_ACTIONS: readonly string[] = ['walk', 'run', 'swim'];
/** 54 号 T16：额外支持的 35 项宠物专属行为 ID（与基础 3 项共用同一 PetLabAdapter） */
export const PET_BEHAVIOR_ACTION_IDS: readonly string[] = PET_ALL_ACTIONS.map((a) => a.id);
export const PET_ADAPTER_ACTIONS: readonly string[] = [...PET_ACTIONS, ...PET_BEHAVIOR_ACTION_IDS];

/** 一只爪（g[data-paw]）在 DOM 里的节点与静止数据；全部从渲染出来的标记读，不抄渲染器常量 */
export interface PetPawNodes<Node = unknown> {
  readonly index: number;
  readonly group: Node;
  readonly legPath: Node;
  readonly pawWrap: Node;
  readonly ankleJoin: Node | null;
  /** data-origin：爪心静止位置（画布单位） */
  readonly ox: number;
  readonly oy: number;
  /** data-socket：躯干内的肩 / 髋挂点静止位置（缺省同 animalRig：origin 上方 14） */
  readonly sx: number;
  readonly sy: number;
  /** data-bone：IK 的单段骨长（可达半径 2 × bone − 0.35 的一半） */
  readonly bone: number;
  /** data-ankle-off：踝在爪心上方多远——唯一一段真正刚性的「踝→爪」骨 */
  readonly ankleOff: number;
}

export interface PetWingNodes<Node = unknown> {
  readonly side: 'l' | 'r';
  readonly group: Node;
  readonly ellipse: Node;
}

/** 当前视角下 rig 会写的全部节点（bindAnimalRig 的 views[front|side|back]） */
export interface PetStructure<Node = unknown> {
  readonly viewName: 'front' | 'side' | 'back';
  readonly viewEl: Node;
  readonly paws: readonly PetPawNodes<Node>[];
  readonly torsoEl: Node;
  readonly headEl: Node;
  readonly tailEl: Node;
  readonly earsEl: Node;
  readonly headCircle: Node;
  readonly bodyEllipse: Node;
  readonly wings: readonly PetWingNodes<Node>[];
}

export const pawId = (i: number): string => `paw_${i}`;
export const pawAttachId = (i: number): string => `paw_attach_${i}`;
export const legRootId = (i: number): string => `leg_root_${i}`;
export const kneeId = (i: number): string => `knee_${i}`;
export const ankleId = (i: number): string => `ankle_${i}`;
export const socketId = (i: number): string => `socket_${i}`;
export const supportFootId = (i: number): string => `support_foot_${i}`;

/** 所有锚点 id 的命名规则（场景生成器靠它拼连接表，测试靠它核对数量） */
export const PET_ANCHOR_ID_PATTERN =
  /^(?:(?:paw|paw_attach|leg_root|knee|ankle|socket|support_foot)_\d+|head|torso|torso_pivot|neck_head|neck_torso|tail_root_tail|tail_root_torso|ear_root_ear|ear_root_head|wing_[lr]|wing_root_[lr]_(?:wing|torso))$/;

/** 宿主把一段宠物标记挂成可读的 DOM：Node 用假 DOM（parseFakeSvg + fakeSvgGeometryReader），浏览器通道给真的 <svg> + domGeometryReader */
export interface PetMount {
  /** 交给 ActorGaitRig 的根：实验室里 class="room-pet is-walking" data-facing=… 的那个 g */
  readonly rigRoot: Element;
  readonly reader: GeometryReader<unknown>;
}
export type PetMountFn = (markup: string) => PetMount;

/** 宿主给的一帧画面（PNG 字节 / CSS 尺寸 / 真实渲染提交号）；本通道没有宿主，不提供 */
export interface PetScreenshot {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly renderSeq?: number;
  readonly viewport?: { x: number; y: number; width: number; height: number; space: 'css-px' };
}

export interface PetLabAdapterOptions {
  /** 宠物定义（名字 / 花色）；默认从仓库内容目录读（tests/helpers 的 loadContent） */
  readonly petDefOf?: (species: PetKind) => PetDef | undefined;
  readonly mount?: PetMountFn;
  /** 有画面通道时每帧调一次；不给 = 有 sink 也 BLOCKED */
  readonly screenshot?: (adapter: PetLabAdapter, phase: number) => PetScreenshot;
  /** 这个宿主真的能画的朝向（默认四向）；case 要了没声明的朝向 = runner 直接 BLOCKED */
  readonly supportedFacings?: readonly Facing[];
}

/** 画布尺寸：宠物美术 100×100（renderPetSVG 的 viewBox） */
export const PET_ART_BOX = 100;
/** 画布里脚点 / 中线的位置：世界坐标 = (svg − 脚点) / zoom + 根的世界位置 */
const ART_FOOT = { x: 50, y: 95 } as const;
const HEADING: Readonly<Record<Facing, readonly [number, number]>> = {
  right: [1, 0],
  left: [-1, 0],
  down: [0, 1],
  up: [0, -1],
};
/** 鸭泳的水面：有接触面、没有地面支撑（不画地印） */
const WATER_SURFACE: ContactSurface = { kind: 'water', normalX: 0, normalY: -1 };
/**
 * 接触阈值（画布单位）：rig 把爪心写到 0.001（animalRig.ts fine），贴地的爪抬起量是 0，摆动第一帧就 ≥ 0.5；
 * 阈值取原来 0.05 量子的一半（0.025）再留余量，低于它就算画在地面上。取值落在 0.026 与 0.027 两个量化格
 * 正中间（0.0265，语义仍是量化值 ≤ 0.026 算撑地）：真实 DOM 的 getCTM 带单精度矩阵噪声，连续回放实测抬起量
 * 与精确值差 ~1e-6（2026-12-17 本地 frame 53 真值 0.026，浏览器量到 0.0260009765625），阈值压在格子上时
 * 浏览器与 Node 会在这一格上一边判撑地、一边判抬起
 */
const LIFT_QUANTUM_HALF = 0.0265;
/** 侧视腿的静止几何，按物种（readPetRigTable 的结果只跟物种和朝向有关） */
const SIDE_LEGS = new Map<PetKind, readonly PetLegRest[]>();

function defaultPetDefOf(species: PetKind): PetDef | undefined {
  return loadContent().petDef(species);
}

const defaultMount: PetMountFn = (markup) => {
  const root = parseFakeSvg(markup, 'svg');
  root.setAttribute('viewBox', `0 0 ${PET_ART_BOX} ${PET_ART_BOX}`);
  root.setAttribute('width', String(PET_ART_BOX));
  root.setAttribute('height', String(PET_ART_BOX));
  const rigRoot = root.children[0];
  if (!rigRoot) throw new Error(`${PET_ADAPTER_ID}: the pet markup has no root group`);
  return { rigRoot: rigRoot as unknown as Element, reader: fakeSvgGeometryReader(root) };
};

/** 实验室里的那一段：rig 根（room-pet is-walking）→ 朝左镜像层 → renderPet4DirInner 的三个视角 */
export function petLabMarkup(species: PetKind, facing: FacingDir, petDef: PetDef): string {
  const art = renderPet4DirInner(species, petDef, {});
  const mirror = facing === 'left' ? ' transform="translate(100 0) scale(-1 1)"' : '';
  return `<g class="room-pet is-walking" data-facing="${facing}"><g${mirror}>${art}</g></g>`;
}

function fail(what: string): never {
  throw new Error(`${PET_ADAPTER_ID}: ${what}`);
}

function parsePair(text: string | null, what: string): { x: number; y: number } {
  const parts = (text ?? '').trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 2 || !parts.every(Number.isFinite)) {
    fail(`${what} is missing or not "x,y" (got "${String(text)}")`);
  }
  return { x: parts[0]!, y: parts[1]! };
}

function mustNumber(text: string | null, what: string): number {
  const n = Number(text);
  if (text === null || !Number.isFinite(n)) fail(`${what} is missing or not a number (got "${String(text)}")`);
  return n;
}

function query<Node>(reader: GeometryReader<Node>, selector: string, what: string): Node {
  const node = reader.query(selector);
  if (node === null) fail(`node not found: ${what} (${selector})`);
  return node;
}

/** 几种等价写法任选其一（侧面是 .pet-torso，正 / 背面是 .pet-chest）；框架的读取器不认逗号分组，这里逐个试 */
function queryAny<Node>(reader: GeometryReader<Node>, selectors: readonly string[], what: string): Node {
  for (const selector of selectors) {
    const node = reader.query(selector);
    if (node !== null) return node;
  }
  return fail(`node not found: ${what} (${selectors.join(', ')})`);
}

/** 实验室 draw(p) 会写的那一组 rig 节点：按视角读出来，带 data-* 静止数据 */
export function readPetStructure<Node>(reader: GeometryReader<Node>, facing: FacingDir): PetStructure<Node> {
  const viewName = facing === 'down' ? 'front' : facing === 'up' ? 'back' : 'side';
  const scope = `.pet-view-${viewName}`;
  const viewEl = query(reader, `${scope}[data-pose="upright"]`, 'the upright view of this facing');
  const paws: PetPawNodes<Node>[] = [];
  for (let i = 0; i < 4; i++) {
    const group = reader.query(`${scope} g[data-paw="${i}"]`);
    if (group === null) break;
    const origin = parsePair(reader.getAttribute(group, 'data-origin'), `paw ${i} data-origin`);
    const socketText = reader.getAttribute(group, 'data-socket');
    const socket = socketText === null ? { x: origin.x, y: origin.y - 14 } : parsePair(socketText, `paw ${i} data-socket`);
    paws.push({
      index: i,
      group,
      legPath: query(reader, `${scope} g[data-paw="${i}"] .pet-leg-fill`, `paw ${i} leg path`),
      pawWrap: query(reader, `${scope} g[data-paw="${i}"] .pet-paw-wrap`, `paw ${i} paw wrap`),
      ankleJoin: reader.query(`${scope} g[data-paw="${i}"] .pet-ankle-join`),
      ox: origin.x,
      oy: origin.y,
      sx: socket.x,
      sy: socket.y,
      bone: mustNumber(reader.getAttribute(group, 'data-bone'), `paw ${i} data-bone`),
      ankleOff: mustNumber(reader.getAttribute(group, 'data-ankle-off'), `paw ${i} data-ankle-off`),
    });
  }
  if (paws.length === 0) fail(`no jointed feet ([data-paw]) under ${scope}`);
  const headEl = query(reader, `${scope} .pet-head`, 'head');
  const headCircle = query(reader, `${scope} .pet-head circle`, 'head circle');
  if (mustNumber(reader.getAttribute(headCircle, 'r'), 'head circle r') < 20) {
    fail('the first circle inside .pet-head is not the head (r < 20): the renderer changed its markup');
  }
  const wings: PetWingNodes<Node>[] = [];
  for (const side of ['l', 'r'] as const) {
    const group = reader.query(`${scope} .pet-wing-${side}`);
    if (group === null) continue;
    wings.push({ side, group, ellipse: query(reader, `${scope} .pet-wing-${side} ellipse`, `wing ${side} ellipse`) });
  }
  return {
    viewName,
    viewEl,
    paws,
    torsoEl: queryAny(reader, [`${scope} .pet-torso`, `${scope} .pet-chest`], 'torso / chest'),
    headEl,
    tailEl: query(reader, `${scope} .pet-tail`, 'tail'),
    earsEl: query(reader, `${scope} .pet-ears`, 'ears'),
    headCircle,
    bodyEllipse: queryAny(reader, [`${scope} .pet-torso ellipse`, `${scope} .pet-chest ellipse`], 'torso ellipse'),
    wings,
  };
}

/** 只挂美术、不跑 rig，读出这个物种在这个朝向下 rig 会动的全部静止数据（场景生成器据此拼连接表 / 骨表） */
export function readPetRigTable(
  species: PetKind,
  facing: FacingDir,
  opts: Pick<PetLabAdapterOptions, 'petDefOf' | 'mount'> = {},
): { readonly paws: readonly PetPawNodes[]; readonly wingSides: readonly ('l' | 'r')[]; readonly viewName: 'front' | 'side' | 'back' } {
  const petDef = (opts.petDefOf ?? defaultPetDefOf)(species);
  if (!petDef) fail(`no PetDef for species "${species}"`);
  const mounted = (opts.mount ?? defaultMount)(petLabMarkup(species, facing, petDef));
  const structure = readPetStructure(mounted.reader, facing);
  return { paws: structure.paws, wingSides: structure.wings.map((w) => w.side), viewName: structure.viewName };
}

/** 腿路径 d：M 挂点 Q 膝 踝（animalRig 写的唯一形态）；别的形态读不懂 = BLOCKED，不猜 */
const LEG_PATH = /^M(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) Q(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)$/;
function parseLegPath(d: string | null): { start: Point; control: Point; end: Point } {
  const m = LEG_PATH.exec((d ?? '').trim());
  if (!m) fail(`leg path d is not "M x y Q x y x y" (got "${String(d)}")`);
  const n = m.slice(1).map(Number);
  return {
    start: { x: n[0]!, y: n[1]!, space: 'svg' },
    control: { x: n[2]!, y: n[3]!, space: 'svg' },
    end: { x: n[4]!, y: n[5]!, space: 'svg' },
  };
}

/**
 * 一张 transform 自己写出的枢轴点（它所在用户空间的坐标）：尾段 translate(-cx -cy)（躯干 / 头 / 尾 / 翼）或
 * rotate(a cx cy)（耳）。rig 的每种局部变换都绕它转，所以「根」就是它。读不出来 = BLOCKED。
 */
function pivotOfTransform(text: string | null): { x: number; y: number } {
  const t = text ?? '';
  const tail = /translate\(\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)\s*$/.exec(t);
  if (tail) return { x: -Number(tail[1]), y: -Number(tail[2]) };
  const rot = /rotate\(\s*-?\d+(?:\.\d+)?\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*\)/.exec(t);
  if (rot) return { x: Number(rot[1]), y: Number(rot[2]) };
  return fail(`transform "${t}" does not name a pivot (translate(-cx -cy) / rotate(a cx cy))`);
}

/** transform 里唯一的 rotate 角度（度）；没有旋转 = 0；多个 = BLOCKED（rig 从不这样写） */
function rotateDegOf(text: string | null): number {
  const rots = [...(text ?? '').matchAll(/rotate\(\s*(-?\d+(?:\.\d+)?)(?:\s|,|\))/g)];
  if (rots.length === 0) return 0;
  if (rots.length > 1) fail(`transform "${String(text)}" has ${rots.length} rotate() terms; the rig writes at most one`);
  return Number(rots[0]![1]);
}

/** 一个会被 rig 写 transform 的部件：它自己的矩阵（没有 transform = 单位阵）、枢轴、rotate 角 */
interface PartState<Node> {
  readonly el: Node;
  readonly matrix: SvgMatrix;
  readonly pivot: { x: number; y: number };
  readonly rotateDeg: number;
}

export class PetLabAdapter extends LabAdapterBase {
  private readonly options: PetLabAdapterOptions;

  private species: PetKind = 'cat';
  private facing: FacingDir = 'down';
  private action = 'walk';
  private actionAnim: string | undefined = undefined;
  private gait: 'walk' | 'run' = 'walk';
  private swimming = false;
  private rig: ActorGaitRig | null = null;
  private reader: GeometryReader<unknown> | null = null;
  private structure: PetStructure | null = null;
  private readonly controller = new ActorMotionController();
  private tracker: ContactTracker = createContactTracker();
  private phase = 0;
  /** 连续对照：浏览器真实控制器的二级时间状态（尾巴 / 耳朵慢摆的时间与能量）；固定相位不设 = 0 / 0 */
  private secondary: { readonly timeSec: number; readonly energy: number } | null = null;
  private cycleMs = 0;
  private distance = 0;
  private viewTransform: ViewTransform = { cameraX: 0, cameraY: 0, zoom: 1 / PET_ACTOR_SCALE, dpr: 1 };

  constructor(options: PetLabAdapterOptions = {}) {
    super({
      id: PET_ADAPTER_ID,
      version: PET_ADAPTER_VERSION,
      capabilities: {
        supportedKinds: ['animal'],
        supportedActions: [...PET_ADAPTER_ACTIONS],
        supportedFacings: [...(options.supportedFacings ?? PET_FACINGS)],
        supportedTimelines: ['cycle'],
        // 探针 id 与 ASSERTION_PROBES 对齐：anchors（爪 / 腿 / 头尾耳翼）、bones（踝→爪）、pose（关节角）、contact（支撑窗）、state
        probes: ['anchors', 'contact', 'bones', 'pose', 'state'],
        modes: ['lab'],
      },
    });
    this.options = options;
  }

  /** 当前相位下 Lab 的控制器输入（motionLab.ts draw）：原地、可见、木板地面 */
  private labInput(): MotionInput {
    const stationary = Boolean(this.actionAnim && this.actionAnim !== 'run');
    return {
      key: 'demo',
      kind: this.species,
      moving: !stationary,
      visible: true,
      surface: this.swimming ? 'water' : 'home_wood',
      gait: this.gait,
      swimming: this.swimming,
      ...(this.actionAnim ? { actionAnim: this.actionAnim } : {}),
      x: 0,
      y: 0,
    };
  }

  /**
   * 与 motionLab.ts resetControls() + configure() 的默认档一致（preset 56、速度 100%、无自定义参数）。
   * 行程有一处不同：Lab 的步距滑块默认是 animals 表的原始值，游戏里（FootprintLayer 的控制器 + animalRig）跑的是腿够得着的
   * 行程——animalRig.useReachableProfile 把 petLegReach 的上限装进 state.profile，advance 按它推进相位、落印（步频提高、
   * 地面速度不变）。名义行程要和游戏一致，所以这里直接设成同一个 petLegReach 的结果；鸭泳照 Lab 原样（没有地面支撑）。
   */
  private configureLikeLab(): void {
    const run = this.gait === 'run';
    const profile = animals[this.species][+run];
    // Lab 的两个滑块：前足支撑 = index 0 的 stance，后足支撑 = index 2 的 stance（没有后足的鸭取 .6，但用不到）
    const frontStance = profile.feet.find((f) => f.index === 0)?.stance ?? profile.feet[0]!.stance;
    const hindStance = profile.feet.find((f) => f.index === 2)?.stance ?? 0.6;
    const base = {
      ...profile,
      feet: profile.feet.map((f) => ({ ...f, stance: f.index < 2 ? frontStance : hindStance })),
    };
    this.controller.state.frequency = this.species === 'dog' ? 0.94 : 0.67;
    this.controller.state.earAmplitude = this.species === 'rabbit' ? 18 : this.species === 'dog' ? 12 : 4;
    this.controller.state.tailAmplitude = this.species === 'dog' ? 21 : this.species === 'cat' ? 11 : 4;
    const inUse = this.swimming ? base : petLegReach(this.species, run, this.sideLegs(), base).profile;
    this.controller.state.profile = inUse;
    this.distance = inUse.distance;
    // 周期 = 步距 / 物种速度：与 Lab 的 readout（distance · velocity · 步/s）同源
    this.cycleMs = (1000 * this.distance) / PET_SPECIES_GAIT[this.species][run ? 'run' : 'walk'];
  }

  /** 侧视的腿（可达性按它算，与朝向无关；animalRig 也是只拿侧视的 data-* 算），按物种缓存；字段名换成 animalSolver 的 PetLegRest */
  private sideLegs(): readonly PetLegRest[] {
    let legs = SIDE_LEGS.get(this.species);
    if (!legs) {
      legs = readPetRigTable(this.species, 'right').paws.map((p) => ({ index: p.index, x: p.ox, y: p.oy, sx: p.sx, sy: p.sy, bone: p.bone, ankleOff: p.ankleOff }));
      SIDE_LEGS.set(this.species, legs);
    }
    return legs;
  }

  protected setupCase(): void {
    const testCase = this.testCase!;
    const species = testCase.subject.id as PetKind;
    if (!PET_SPECIES.includes(species)) {
      fail(`subject "${species}" is not a known pet species; the matrix is generated from PET_SPECIES_GAIT, register the new species there`);
    }
    if (typeof document === 'undefined') {
      fail('motionOn() reads document / window (the reduced-motion switch): the Node host must install them before running (see the test)');
    }
    if (!motionOn()) {
      fail('reduced motion is on (documentElement[data-motion="off"] or prefers-reduced-motion): the rig would scale the gait to 0.4 and this matrix is the full-motion matrix');
    }
    this.species = species;
    this.facing = testCase.view.facing ?? 'down';
    const petDef = (this.options.petDefOf ?? defaultPetDefOf)(species);
    if (!petDef) fail(`no PetDef for species "${species}"`);
    const mounted = (this.options.mount ?? defaultMount)(petLabMarkup(species, this.facing, petDef));
    this.reader = mounted.reader;
    this.structure = readPetStructure(mounted.reader, this.facing);
    this.rig = new ActorGaitRig(mounted.rigRoot);
    if (!this.rig.riggable) fail('the ActorGaitRig found no animal views to drive (bindAnimalRig returned null)');
    // 根 <svg> 的 viewBox 原点就是世界原点（相机 0,0）；zoom = 每个世界单位占多少画布单位（case 的 view.zoom）
    this.viewTransform = { cameraX: 0, cameraY: 0, zoom: testCase.view.zoom, dpr: testCase.view.dpr ?? 1 };
    this.note(
      `lab fixed phase in place (motionLab seek path): art 1:1 in a ${PET_ART_BOX}×${PET_ART_BOX} svg; world = svg / ${testCase.view.zoom} (svg units per world unit)`,
    );
  }

  protected startAction(actionId: string): void {
    const behavior = petActionOfAll(actionId);
    if (behavior) {
      if (behavior.species !== this.species) {
        fail(`behavior "${actionId}" belongs to ${behavior.species}, not ${this.species}`);
      }
      this.action = behavior.id;
      this.actionAnim = behavior.anim;
      this.gait = behavior.anim === 'run' ? 'run' : 'walk';
      this.swimming = behavior.anim === 'swim' || behavior.anim === 'splash';
    } else if (actionId === 'swim') {
      if (!PET_SWIM_SPECIES.includes(this.species)) {
        fail(`${this.species} cannot swim: PET_SPECIES_ACTIONS has no water "swim" entry for it (only ${PET_SWIM_SPECIES.join(', ')})`);
      }
      this.action = 'swim';
      this.actionAnim = undefined;
      this.gait = 'walk';
      this.swimming = true;
    } else if (actionId === 'walk' || actionId === 'run') {
      this.action = actionId;
      this.actionAnim = undefined;
      this.gait = actionId;
      this.swimming = false;
    } else {
      fail(`unknown action "${actionId}"`);
    }
    this.configureLikeLab();
    this.tracker = createContactTracker();
    this.phase = 0;
    this.secondary = null;
  }

  /**
   * 连续回放的 Node 对照用：把浏览器真实控制器的二级时间状态（animalPose 里尾巴 / 耳朵慢摆读的 state.time /
   * state.energy）同步到 Node 控制器，再 seek 同一相位并 apply。固定相位 seek 路径时间被重置成 0，不需要调用。
   */
  setSecondaryState(state: { readonly timeSec: number; readonly energy: number } | null): void {
    this.secondary = state ? { timeSec: state.timeSec, energy: state.energy } : null;
  }

  /** Lab 的 seek(p)：断续重置 → 写相位 → blend 1 → apply；接缝帧 p = 1 真实求解 */
  protected override seekPhase(phase: number): void {
    if (!this.rig) fail('seek before setup');
    this.controller.advance({ ...this.labInput(), discontinuity: 'pose' }, 0);
    this.controller.state.phase = phase;
    this.controller.state.blend = 1;
    this.controller.state.actionAnim = this.actionAnim;
    if (this.secondary) {
      this.controller.state.time = this.secondary.timeSec;
      this.controller.state.energy = this.secondary.energy;
    }
    this.rig.apply(this.controller.state, this.facing, 0);
    this.phase = phase;
  }

  private partState<Node>(el: Node): PartState<Node> {
    const text = this.reader!.getAttribute(el, 'transform');
    const matrix = parseSvgTransform(text);
    if (!matrix) fail(`transform "${String(text)}" cannot be parsed`);
    return { el, matrix, pivot: pivotOfTransform(text), rotateDeg: rotateDegOf(text) };
  }

  /**
   * 部件自己的矩阵作用在它的一个静止点上，再经它父节点的 CTM 到 svg 空间。
   * 静止点（data-socket、枢轴）写在该部件父节点的用户空间里；部件自己的 CTM 已经含它的 transform，所以这里用父节点的，
   * 否则矩阵会被乘两遍。
   */
  private evalIn<Node>(part: PartState<Node>, q: { x: number; y: number }, what: string): Point {
    const parent = this.reader!.parent(part.el);
    const ctm = parent ? this.reader!.ctm(parent) : null;
    if (!ctm) fail(`CTM unavailable for ${what}`);
    const local = applyMatrix(part.matrix, q.x, q.y);
    const svg = applyMatrix(ctm, local.x, local.y);
    if (!Number.isFinite(svg.x) || !Number.isFinite(svg.y)) fail(`non-finite svg position for ${what}`);
    return { x: svg.x, y: svg.y, space: 'svg' };
  }

  protected observeFrame(): FrameBody {
    const reader = this.reader!;
    const st = this.structure!;
    const frame = this.nextFrame;
    const ownerId = this.species;
    const phase = this.phase;
    // 固定相位帧不是连续时间轴：tMs 用运行时钟（基类填 nowMs，和画面产物的 tMs 同一个数），周期内的标称时刻另记在 state
    const tMs = this.nowMs;

    // ---- 1. 元素上的锚点：爪心（data-origin 经 .pet-paw-wrap 的 transform）、爪上的踝挂点、头圆、躯干椭圆、翼椭圆
    const specs: AnchorSpec<unknown>[] = [];
    for (const paw of st.paws) {
      specs.push({ id: pawId(paw.index), ownerId, element: paw.pawWrap, at: { attr: 'data-origin' }, space: 'svg' });
      specs.push({ id: pawAttachId(paw.index), ownerId, element: paw.pawWrap, at: { x: paw.ox, y: paw.oy - paw.ankleOff }, space: 'svg' });
    }
    specs.push({ id: 'head', ownerId, element: st.headCircle, at: 'center', space: 'svg' });
    specs.push({ id: 'torso', ownerId, element: st.bodyEllipse, at: 'center', space: 'svg' });
    for (const wing of st.wings) specs.push({ id: `wing_${wing.side}`, ownerId, element: wing.ellipse, at: 'center', space: 'svg' });
    const probed = probeAnchors({ reader, frame, anchors: specs, view: this.viewTransform });
    if (probed.result.verdict !== 'PASS') fail(probed.result.reason ?? 'anchors unresolved');

    const anchors: Anchor[] = [...probed.anchors];
    const svgOf = (id: string): Point => {
      const a = anchors.find((x) => x.id === id);
      if (!a) fail(`anchor ${id} was not resolved`);
      return a.p;
    };
    const add = (id: string, p: Point, meta?: Record<string, unknown>): void => {
      anchors.push({ id, p, ownerId, visible: true, ...(meta ? { meta } : {}) });
    };

    // ---- 2. 腿：d 的三个端点（挂点 → 膝（二次贝塞尔控制点）→ 踝），经路径自己的 CTM 到 svg 空间
    for (const paw of st.paws) {
      const pts = parseLegPath(reader.getAttribute(paw.legPath, 'd'));
      const ctm = reader.ctm(paw.legPath);
      if (!ctm) fail(`CTM unavailable for paw ${paw.index} leg path`);
      const at = (q: Point): Point => {
        const p = applyMatrix(ctm, q.x, q.y);
        return { x: p.x, y: p.y, space: 'svg' };
      };
      add(legRootId(paw.index), at(pts.start), { paw: paw.index });
      add(kneeId(paw.index), at(pts.control), { paw: paw.index });
      add(ankleId(paw.index), at(pts.end), { paw: paw.index });
    }

    // ---- 3. 躯干矩阵：肩 / 髋挂点随躯干（前后肢根与胸 / 髋一致）
    const torso = this.partState(st.torsoEl);
    for (const paw of st.paws) {
      add(socketId(paw.index), this.evalIn(torso, { x: paw.sx, y: paw.sy }, `paw ${paw.index} socket on the torso`), { paw: paw.index });
    }
    add('torso_pivot', this.evalIn(torso, torso.pivot, 'torso pivot'));

    // ---- 4. 头 / 颈、尾根：同一个静止枢轴，在子段矩阵下 ≡ 在躯干矩阵下
    const head = this.partState(st.headEl);
    const tail = this.partState(st.tailEl);
    add('neck_head', this.evalIn(head, head.pivot, 'neck under the head'));
    add('neck_torso', this.evalIn(torso, head.pivot, 'neck on the torso'));
    add('tail_root_tail', this.evalIn(tail, tail.pivot, 'tail root under the tail'));
    add('tail_root_torso', this.evalIn(torso, tail.pivot, 'tail root on the torso'));

    // ---- 5. 耳根：耳在头里面，枢轴是头用户空间里的点；耳矩阵保持它不动 ≡ 头矩阵下的同一个点
    const ears = this.partState(st.earsEl);
    add('ear_root_ear', this.evalIn(ears, ears.pivot, 'ear root under the ears'));
    add('ear_root_head', this.evalIn(head, ears.pivot, 'ear root on the head'));

    // ---- 6. 翼根（鸭的正 / 背面）
    for (const wing of st.wings) {
      const w = this.partState(wing.group);
      add(`wing_root_${wing.side}_wing`, this.evalIn(w, w.pivot, `wing ${wing.side} root under the wing`));
      add(`wing_root_${wing.side}_torso`, this.evalIn(torso, w.pivot, `wing ${wing.side} root on the torso`));
    }

    // ---- 7. 世界坐标与支撑接触。Lab 原地不动，世界坐标按名义行程重建：根 = 步距 × 相位（ActorMotionController.advance
    //         的 phase += groundLen / distance），爪 = (svg − 画布脚点) / zoom + 根。接触只在侧视可读：爪的 y 就是抬起量；
    //         正 / 背面把景深也画成 y（animalRig QUADRUPED_FRONT_BACK_DEPTH_SCALE，抬起 ×0.3），落地的爪在屏幕上照样动，分不出来。
    const side = this.facing === 'left' || this.facing === 'right';
    const stationary = Boolean(this.actionAnim && this.actionAnim !== 'run');
    const contactObservable = side && !this.swimming && !stationary;
    const travel = stationary ? 0 : this.distance * phase;
    const [hx, hy] = HEADING[this.facing];
    const rootWorld: Point = { x: travel * hx, y: travel * hy, space: 'world' };
    const worldOf = (svg: Point): Point => ({
      x: (svg.x - ART_FOOT.x) / this.viewTransform.zoom + rootWorld.x,
      y: (svg.y - ART_FOOT.y) / this.viewTransform.zoom + rootWorld.y,
      space: 'world',
    });
    const probes: ProbeResult[] = [probed.result];
    let contact: ContactFrameOutput;
    if (contactObservable) {
      const feet = st.paws.map((paw) => {
        const pawSvg = svgOf(pawId(paw.index));
        const parent = reader.parent(paw.pawWrap);
        const parentCtm = parent ? reader.ctm(parent) : null;
        if (!parentCtm) fail(`CTM unavailable for paw ${paw.index} group`);
        // 抬起量 = 静止爪心（data-origin 经父节点的 CTM）与渲染出的爪心在 y 上的差；画在地面上的爪就是支撑爪
        const lift = applyMatrix(parentCtm, paw.ox, paw.oy).y - pawSvg.y;
        const inContact = lift <= LIFT_QUANTUM_HALF;
        const w = worldOf(pawSvg);
        add(supportFootId(paw.index), { x: w.x, y: w.y, space: 'world' }, { paw: paw.index, inContact, lift });
        // 接触窗按 D05 的支撑脚锚点 id 记（state.groundedFeet 列的就是 supportFootAnchorIds 里的 id）
        return { id: supportFootId(paw.index), x: w.x, y: w.y, inContact };
      });
      contact = this.tracker.observe({ frame, tMs, surface: GROUND_SURFACE, feet });
    } else {
      // 泳姿：水面是接触面、没有地面支撑；正 / 背面：接触读不出来。世界坐标的爪照给（报告 / 轨迹叠图用），不喂接触窗
      contact = this.tracker.observe({ frame, tMs, feet: [], surface: this.swimming ? WATER_SURFACE : GROUND_SURFACE });
      for (const paw of st.paws) add(supportFootId(paw.index), worldOf(svgOf(pawId(paw.index))), { paw: paw.index, contactReadable: false });
    }
    if (contact.result.verdict !== 'PASS') fail(contact.result.reason ?? 'contact observation invalid');
    probes.push(contact.result);
    const groundedFeet = contactObservable ? [...contact.supportFootIds] : undefined;

    // ---- 8. 关节角（度）：全部从 transform 的 rotate 读；腿的方向从渲染出的挂点 / 踝算
    const angles: Record<string, number> = {
      torso_pitch: torso.rotateDeg,
      head_tilt: head.rotateDeg,
      tail: tail.rotateDeg,
      ears: ears.rotateDeg,
    };
    for (const wing of st.wings) angles[`wing_${wing.side}`] = rotateDegOf(reader.getAttribute(wing.group, 'transform'));
    for (const paw of st.paws) {
      const root = svgOf(legRootId(paw.index));
      const ankle = svgOf(ankleId(paw.index));
      angles[`leg_${paw.index}`] = (Math.atan2(ankle.x - root.x, ankle.y - root.y) * 180) / Math.PI;
      angles[`paw_pitch_${paw.index}`] = rotateDegOf(reader.getAttribute(paw.pawWrap, 'transform'));
    }

    // ---- 9. 画面：有通道就经基类落盘；PNG 只能来自宿主（本通道没有宿主，有 sink 没 screenshot = BLOCKED）
    let renderSeq: number | undefined;
    if (this.hasCapture) {
      const shot = this.options.screenshot?.(this, phase);
      if (!shot) {
        fail('a capture sink is present but the host gave no screenshot bridge (PetLabAdapterOptions.screenshot): this Node lane renders no pixels');
      }
      this.captureFrame(shot.png, shot.width, shot.height, {
        phase,
        cycle: phase >= 1 ? 1 : 0,
        ...(shot.renderSeq !== undefined ? { renderSeq: shot.renderSeq } : {}),
        ...(shot.viewport ? { viewport: shot.viewport } : {}),
      });
      // 真实渲染提交号随帧记录：runner 据此拒绝「两个相位共用一次渲染」
      renderSeq = shot.renderSeq;
    }

    this.emit(...contact.events);
    return {
      phase,
      cycle: phase >= 1 ? 1 : 0,
      ...(renderSeq !== undefined ? { renderSeq } : {}),
      anchors,
      root: rootWorld,
      state: {
        species: this.species,
        action: this.action,
        gait: this.gait,
        facing: this.facing,
        moving: !stationary,
        swimming: this.swimming,
        ...(this.actionAnim ? { actionAnim: this.actionAnim } : {}),
        cycleMs: this.cycleMs,
        inCycleMs: this.inCycleMsOf(phase),
        nominalTravel: travel,
        secondaryTimeSec: this.secondary?.timeSec ?? this.controller.state.time ?? 0,
        secondaryEnergy: this.secondary?.energy ?? this.controller.state.energy ?? 0,
        worldModel:
          'lab-nominal-travel: root = distance × phase along the heading (ActorMotionController.advance: phase += groundLen / distance); the lab itself does not move',
        contactObservable,
        ...(contactObservable
          ? {}
          : {
              contactNaReason: this.swimming
                ? 'swimming: water surface, no ground support'
                : 'front / back views draw depth as screen y (animalRig.ts QUADRUPED_FRONT_BACK_DEPTH_SCALE) with lift × 0.3: a planted paw still moves on screen, so contact is not readable from the rendered paw',
            }),
        ...(groundedFeet ? { groundedFeet, grounded: groundedFeet.length > 0 } : {}),
        angles,
        probes,
      },
    };
  }

  /** 该相位在真实周期里的标称时刻（周期 = 步距 / 物种速度，与 Lab 的 readout 同源）；只是报告信息，不是帧的时钟 */
  private inCycleMsOf(phase: number): number {
    return Number((phase * this.cycleMs).toFixed(6));
  }

  protected override resetCase(): void {
    // 回到静止画面（rig.apply(null) 把所有属性恢复成静止值），接触窗丢弃
    this.rig?.apply(null, this.facing, 0);
    this.tracker.reset();
    this.phase = 0;
    this.secondary = null;
  }

  protected override disposeCase(): void {
    this.rig = null;
    this.reader = null;
    this.structure = null;
  }
}

/** 场景给每个 case 的 view：svg 空间 = 画布单位，世界单位 = 画布单位 × PET_ACTOR_SCALE（zoom = svg 单位 / 世界单位） */
export function petViewOf(facing: Facing): View {
  return { id: `lab-${facing}-art1x`, facing, zoom: 1 / PET_ACTOR_SCALE, sceneId: 'motion-lab' };
}
