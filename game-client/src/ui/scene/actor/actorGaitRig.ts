/**
 * 49 号 §5：人物步态绑定点（步态唯一写 DOM 的地方）。
 *
 * 挂载或换外观时 bind 一次：按视角记下腿、脚、手臂、手和手里东西的静止值；
 * 之后每帧只按 ActorGaitState（与脚印同一个相位）写十几个 transform，值没变就不写，
 * 步态权重回到 0 时把这些属性恢复成静止。不重建 SVG、不改缓存 key；头发和脸只随躯干起伏 / 前倾。
 *
 * 节点契约由 renderers/actor/character.ts 在站立姿态里输出：
 *   .dir-down > .rig-torso-behind > … 后发和背饰（有内容时）
 *   .dir-view > .rig-legs > .rig-thigh[data-limb] / .rig-shin[data-limb][data-hip|knee|sole] > .rig-foot
 *   .dir-view > .rig-torso > … .rig-arm[data-limb][data-rest-elbow] > path，手掌 / 手指 / 手持物 [data-hand]
 * 有手势或推着车 / 端着托盘时手臂不摆（原姿态优先）；手里拿着包或手持物的那只手臂摆幅减半。
 */
import { REST, standRest, projectArm, type ArmAngles, type ArmSolution } from '../../../core/scene/movement/upperLimb';
import { WORLD_HUMAN_FRAME } from '../../../core/scene/actor/indoorActorProfile';
import { sleeveSwingAngle } from '../../../core/scene/movement/biomechanics';
import { handPaths, pushingArm, carryAngles, gestureFrame, actionFrame } from '../../../renderers/actor/limbs';
import {
  frontHipGeometry,
  pantDecorTransform,
  pantLayerD,
  pantSilhouettePoints,
  type FrontHipPocketsKind,
  type PantRuntimeParams,
} from '../../../renderers/actor/pantArt';
import { bindAnimalRig } from './animalRig';
import { bindProjectedLegArt, prepareProjectedShoes, type LongPantHemFit } from './projectedLegArt';
import { projectedBackArmsOf } from './projectedBackArms';
import {
  HUMAN_GAIT3D_SPECS, HUMAN_STRIDE_ARM, humanGait3DToGaitFrame, solveHumanGait3D,
  type HumanGait3DFrame,
} from '../../../core/scene/movement/humanGait3d';
import {
  REDUCED_MOTION_GAIT_SCALE,
  armDriveOf,
  armPoseOf,
  armSpecForView,
  gaitViewOf,
  svgAngleOf,
  type ArmRigRest,
  type GaitKind,
  type GaitView,
  type LegRigRest,
} from '../../../core/scene/movement/gait';
import type { FacingDir } from '../../../core/types';
import { HUMAN_BODY_PROFILES } from '../../../renderers/actor/character';
import { motionOn } from '../../feedback';
import type { ActorGaitState } from '../movement/footprintLayer';

type Limb = 'a' | 'b';
type Hand = 'left' | 'right';

/** 实景和实验室共用的自由摆臂倍率；持物、手势和跳步沿用各自动作。 */
export const DEFAULT_ARM_GAIN = { walk: .65, run: 1 } as const;

/** 站姿侧视挥手默认目标参数（Lab 验收通过的 F1 参数：近侧可见手挥动、远侧手自然垂放） */
export const DEFAULT_SIDE_WAVE = { target: [-14, -26, 58] as const, wrist: 32 } as const;

/** 可选 rig 覆盖配置：裤装衔接/防吞鞋/侧缝、站姿侧视挥手 F1、站姿持续挥手均已转正为默认实现 */
export interface ActorGaitRigOptions {
  /** 可选覆盖默认长裤防吞鞋参数（未传时默认启用 DEFAULT_LONG_PANT_HEM_FIT） */
  readonly longPantHem?: LongPantHemFit;
  /** 可选覆盖侧视站姿挥手默认参数（未传时默认启用 DEFAULT_SIDE_WAVE）；侧视站姿 wave 时自动生效 */
  readonly sideWave?: { readonly target?: readonly [number, number, number]; readonly shoulderLift?: readonly [number, number]; readonly wrist?: number };
}

/** 49/54/56 号共用：依据人物朝向将画布前后手臂槽位（a/b）映射到解剖左右手 */
export function armHandMappingForFacing(facing: FacingDir): Readonly<Record<Limb, Hand>> {
  const view = gaitViewOf(facing);
  const nearHand: Hand = view === 'front' ? 'right' : view === 'back' ? 'left' : facing === 'left' ? 'left' : 'right';
  return { a: nearHand, b: nearHand === 'left' ? 'right' : 'left' };
}
/** SVG / HTML 元素的 data-* */
const dataOf = (el: Element): DOMStringMap => (el as unknown as { dataset: DOMStringMap }).dataset;

interface WriteSlot {
  readonly el: Element;
  readonly attr: 'transform'|'d'|'display';
  /** 静止值（null = 原本没有这个属性） */
  readonly rest: string | null;
  last: string | null;
}

interface LegNodes {
  readonly art: ReturnType<typeof bindProjectedLegArt>;
  readonly rest: LegRigRest;
  readonly thigh: WriteSlot;
  readonly shin: WriteSlot;
  readonly calf?: WriteSlot;
  readonly offset:number;
  readonly foot: WriteSlot;
  readonly pants?: PantNodes;
}

/** 连续裤筒（.rig-pants）：每帧在 .rig-shin 局部坐标里用 hipLocal→knee→sole 重写同一条折线的 d / 装饰 transform */
interface PantNodes {
  readonly group: Element;
  readonly params: PantRuntimeParams;
  readonly dSlots: readonly { slot: WriteSlot; layer: string }[];
  readonly tfSlots: readonly { slot: WriteSlot; kind: string }[];
  readonly all: readonly WriteSlot[];
}

/** 正/背面骨盆腰臀片（.layer-garment-hip）：随两条活动裤腿外/内侧实时对齐，消除下腹-大腿台阶 */
interface HipPanelNodes {
  readonly restMid: number;
  readonly top: number;
  readonly bottom: number;
  readonly r: number;
  readonly pocketsKind: FrontHipPocketsKind;
  readonly fill: WriteSlot;
  readonly stroke: WriteSlot;
  readonly folds: WriteSlot | null;
  readonly band: WriteSlot | null;
  readonly pockets: WriteSlot | null;
  readonly center: WriteSlot | null;
  readonly all: readonly WriteSlot[];
}

/** 55 号：绑在手臂骨骼上的一段袖片（上臂或前臂的子段 [a, b]），每帧和皮肤手臂用同一组关节重写 d */
interface SleeveStrokeNode extends WriteSlot {
  readonly seg: 'upper' | 'fore';
  readonly a: number;
  readonly b: number;
}

interface ArmNodes {
  readonly upper: ArmPath;
  readonly lower: ArmPath;
  readonly sleeves: readonly (WriteSlot & { readonly px: number; readonly py: number })[];
  readonly sleeveStrokes: readonly SleeveStrokeNode[];
  readonly rest: ArmRigRest;
  readonly locked:boolean;
  readonly action:string;
  readonly prop?:WriteSlot;
}

interface MirrorPalmNodes {
  /** 外层 .layer-back-palm 节点的 display 槽：非站立垂手状态（手势/牵手中/持物/非 stand 动作）隐藏防重影手 */
  readonly group: WriteSlot;
  readonly palm: WriteSlot;
  readonly contour: { paths: WriteSlot[]; radius: number; mirror: number; width?: number } | null;
  readonly skin: ArmPath | null;
  readonly sleeves: readonly { slot: WriteSlot; a: number; b: number }[];
}

interface HandNodes {
  readonly contour?:{paths:WriteSlot[];radius:number;mirror:number;width?:number};
  readonly gravity: boolean;
  readonly umbrella: boolean;
  /** 手掌 / 手指：整条 transform 按新的腕位与朝向重写（scale 部分保持静止值） */
  readonly palms: readonly WriteSlot[];
  /** 手里拿的东西：静止 transform 前叠加「绕静止腕位转动 + 平移」 */
  readonly items: readonly WriteSlot[];
  readonly restAngle: number;
  readonly restWristX: number;
  readonly restWristY: number;
}

interface ViewRig {
  readonly view: GaitView;
  readonly facing: 'down' | 'up' | 'right' | 'left';
  /** 坐姿（含坐地）：侧视 F1 与站姿持续挥手只作用于站姿，坐姿手势保持原实现 */
  readonly seated: boolean;
  readonly accessories: {node:WriteSlot;head:boolean;hair:boolean}[];
  /** 正面后发和背饰在腿后，和腿前的衣身共用整套躯干变换。 */
  readonly torsoLayers: readonly WriteSlot[];
  /** 正/背面裤装腰臀片绑定（仅 front/back 视图非空） */
  readonly hipPanel: HipPanelNodes | null;
  readonly skirt: (WriteSlot & { readonly x: number; readonly y: number }) | null;
  readonly legs: Record<Limb, LegNodes | null>;
  readonly arms: Record<Limb, ArmNodes | null>;
  readonly rolling?:WriteSlot;
  readonly level:boolean;
  readonly animated:boolean;
  readonly handOf: Record<Limb, Hand>;
  readonly holds: Record<Hand, boolean>;
  readonly hands: Record<Hand, HandNodes | null>;
  /** 75 号 P1：站立背面垂手在后发之上的「前臂 + 袖片 + 掌心」轻量镜像节点（按 limb 索引，无则空数组） */
  readonly mirrorPalms: Record<Limb, MirrorPalmNodes[]>;
  readonly backArms: ReturnType<typeof projectedBackArmsOf>;

  /** 每个世界单位在 320×400 角色画布里占的像素（体型预设再按身高缩放） */
  readonly pxPerUnit: number;
}

// Map a rest segment to its projected endpoints without reparsing SVG paths.
function segment(x:number,y:number,x2:number,y2:number,u:number,v:number,u2:number,v2:number) {
  const dx=x2-x, dy=y2-y;
  const len=Math.hypot(dx,dy)||1;
  const a=Math.atan2(v2-v,u2-u)*180/Math.PI;
  const b=Math.atan2(dy,dx)*180/Math.PI;
  return `translate(${fmt(u)} ${fmt(v)}) rotate(${a.toFixed(1)}) scale(${(Math.hypot(u2-u,v2-v)/len).toFixed(3)} 1) rotate(${(-b).toFixed(1)}) translate(${-x} ${-y})`;
}
const HAND_TF = /^translate\(([-\d.]+) ([-\d.]+)\) rotate\(([-\d.]+)\) scale\([^)]*\)$/;
const LEAD_TF = /^translate\(([-\d.]+) ([-\d.]+)\)/;
const LIMBS: readonly Limb[] = ['a', 'b'];
const SIDES: readonly Hand[] = ['left', 'right'];

const pair = (raw: string | undefined, fallback: readonly [number, number]): readonly [number, number] => {
  const parts = raw?.split(',');
  return parts && parts.length === 2 ? [Number(parts[0]), Number(parts[1])] : fallback;
};
const fmt = (v: number): string => (Math.round(v * 20) / 20).toString();
const limbOf = (el: Element): Limb => (dataOf(el).limb === 'b' ? 'b' : 'a');
const slotOf = (el: Element, attr: WriteSlot['attr']): WriteSlot => {
  const rest = el.getAttribute(attr);
  return { el, attr, rest, last: rest };
};
function write(slot: WriteSlot, value: string | null): void {
  if (value === slot.last) return;
  slot.last = value;
  if (value === null) slot.el.removeAttribute(slot.attr);
  else slot.el.setAttribute(slot.attr, value);
}

/** 皮肤和它下方的墨线共享求解结果。只在绑定时查找节点，静止恢复也使用同一个写入入口。 */
type ArmPath = ReturnType<typeof bindArmPath>;
function bindArmPath(group: Element, skin: Element, segment: 'upper' | 'fore') {
  const base = slotOf(skin, 'd');
  const edge = group.querySelector(`[data-arm-edge="${segment}"]`);
  const outline = edge ? slotOf(edge, 'd') : null;
  return (d?: string) => {
    write(base, d ?? base.rest);
    if (outline) write(outline, d ?? outline.rest);
  };
}

function liftGrip(slot: WriteSlot, delta: string): void {
  write(slot, slot.rest ? `${delta} ${slot.rest}` : delta);
}

/** 依实例画布与体型缩放换算骨骼行程，独立美术用默认世界比例。 */
function pxPerUnitOf(root: Element): number {
  const raw = root.querySelector('.layer-body-profile')?.getAttribute('data-body-profile') as keyof typeof HUMAN_BODY_PROFILES | null;
  const scale = Number(root.closest?.('[data-actor-scale]')?.getAttribute('data-actor-scale')) || WORLD_HUMAN_FRAME.scale;
  return 1 / scale / (raw && HUMAN_BODY_PROFILES[raw] ? HUMAN_BODY_PROFILES[raw].widthScale : 1);
}

/** 侧视 F1 远侧手在 SVG 原本画成 wave 举手（action!=='stand'）时，用公共 standRest 投影给出垂放关节点，使远侧手与 Lab 一样自然垂在体侧 */
function farDropRest(rest: ArmRigRest): ArmRigRest {
  const body = rest.body ?? 'girl';
  const facing = rest.facing ?? 'down';
  const side = (rest.inward === 1) === (facing === 'down' || facing === 'right') ? 'right' : 'left';
  const s = projectArm(body, side, facing, { ...standRest(body) });
  return { ...rest, rest: undefined, ex: rest.sx + s.ex, ey: rest.sy + s.ey, wx: rest.sx + s.wx, wy: rest.sy + s.wy };
}

type Mat2D = readonly [number, number, number, number, number, number];
const ID_MAT: Mat2D = [1, 0, 0, 1, 0, 0];
const mul2D = (m: Mat2D, n: Mat2D): Mat2D => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply2D = (m: Mat2D, p: { readonly x: number; readonly y: number }) => ({
  x: m[0] * p.x + m[2] * p.y + m[4],
  y: m[1] * p.x + m[3] * p.y + m[5],
});
/** 纯数学解析 SVG transform 列表为 2D 仿射矩阵（无 DOM 依赖，浏览器与 FakeSvg 行为一致） */
function parseTransform2D(tf: string | null | undefined): Mat2D {
  if (!tf) return ID_MAT;
  let m: Mat2D = ID_MAT;
  const re = /(translate|rotate|scale|matrix)\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(tf))) {
    const kind = match[1]!;
    const a = match[2]!.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (kind === 'translate') {
      m = mul2D(m, [1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0]);
    } else if (kind === 'scale') {
      const sx = a[0] ?? 1;
      m = mul2D(m, [sx, 0, 0, a[1] ?? sx, 0, 0]);
    } else if (kind === 'rotate') {
      const rad = ((a[0] ?? 0) * Math.PI) / 180;
      const c = Math.cos(rad), s = Math.sin(rad);
      const cx = a[1] ?? 0, cy = a[2] ?? 0;
      m = mul2D(m, [c, s, -s, c, cx - cx * c + cy * s, cy - cx * s - cy * c]);
    } else if (kind === 'matrix' && a.length >= 6) {
      m = mul2D(m, [a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!]);
    }
  }
  return m;
}
function samplePolylineX(pts: readonly { readonly x: number; readonly y: number }[], y: number): number {
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!, b = pts[i + 1]!;
    if ((a.y <= y && b.y >= y) || (a.y >= y && b.y <= y)) {
      const dy = b.y - a.y;
      return Math.abs(dy) < 1e-6 ? a.x : a.x + (b.x - a.x) * ((y - a.y) / dy);
    }
  }
  const first = pts[0]!, last = pts[pts.length - 1]!;
  return Math.abs(first.y - y) <= Math.abs(last.y - y) ? first.x : last.x;
}

function bindHipPanel(root: Element, view: GaitView): HipPanelNodes | null {
  if (view === 'side') return null;
  const group = root.querySelector('.layer-garment-hip');
  const rawRest = group?.getAttribute('data-hip-rest');
  if (!group || !rawRest) return null;
  const nums = rawRest.split(',').map(Number);
  if (nums.length < 7 || nums.some((n) => !Number.isFinite(n))) return null;
  const [restLeft, restRight, top, bottom, r] = nums as [number, number, number, number, number, number, number];
  const fillEl = group.querySelector('[data-hip-layer="fill"]');
  const strokeEl = group.querySelector('[data-hip-layer="stroke"]');
  if (!fillEl || !strokeEl) return null;
  const fill = slotOf(fillEl, 'd');
  const stroke = slotOf(strokeEl, 'd');
  const foldsEl = group.querySelector('[data-hip-layer="folds"]');
  const bandEl = group.querySelector('[data-hip-layer="band"]');
  const pocketsEl = group.querySelector('[data-hip-layer="pockets"]');
  const centerEl = group.querySelector('[data-hip-layer="center"]');
  const folds = foldsEl ? slotOf(foldsEl, 'd') : null;
  const band = bandEl ? slotOf(bandEl, 'd') : null;
  const pockets = pocketsEl ? slotOf(pocketsEl, 'd') : null;
  const center = centerEl ? slotOf(centerEl, 'transform') : null;
  const pk = group.getAttribute('data-hip-pockets');
  const pocketsKind: FrontHipPocketsKind = pk === 'five_pocket' || pk === 'slant' || pk === 'patch' ? pk : 'none';
  const all = [fill, stroke, folds, band, pockets, center].filter((s): s is WriteSlot => s !== null);
  return { restMid: (restLeft + restRight) / 2, top, bottom, r, pocketsKind, fill, stroke, folds, band, pockets, center, all };
}

function viewRigOf(root: Element, opts?: ActorGaitRigOptions): ViewRig {
  const cls = root.getAttribute('class') ?? '';
  const facing = cls.includes('dir-up') ? 'up' : cls.includes('dir-side-left') ? 'left' : cls.includes('dir-side') ? 'right' : 'down';
  const view = gaitViewOf(facing);
  const legs = { a: null, b: null } as Record<Limb, LegNodes | null>;
  const arms = { a: null, b: null } as Record<Limb, ArmNodes | null>;
  for (const shin of root.querySelectorAll('.rig-shin')) {
    const limb = limbOf(shin);
    const thigh = root.querySelector(`.rig-thigh[data-limb="${limb}"]`);
    const foot = shin.querySelector('.rig-foot');
    if (!thigh || !foot) continue;
    const ds = dataOf(shin);
    const [hipX, hipY] = pair(ds.hip, [160, 300]);
    const [kneeX, kneeY] = pair(ds.knee, [160, 339]);
    const [soleX, soleY] = pair(ds.sole, [160, 378]);
    const calf=shin.querySelector('.rig-calf');
    const pantGroup = Array.from(shin.children).find((el) => el.getAttribute('class')?.split(/\s+/).includes('rig-pants'));
    let pants: PantNodes | undefined;
    if (pantGroup) {
      const pds = dataOf(pantGroup);
      const params: PantRuntimeParams = {
        kind: pds.kind === 'shorts' ? 'shorts' : 'pants',
        topExtend: Number(pds.topExtend ?? 6),
        thighCoverT: Number(pds.coverT ?? 1),
        hemPathT: Number(pds.hemT ?? 1),
        width: Number(pds.w ?? 20),
        topWidth: Number(pds.topW ?? pds.w ?? 20),
        hemWidth: Number(pds.hemW ?? pds.w ?? 20),
        outer: Number(pds.outer) === -1 ? -1 : 1,
        cuffHeight: Number(pds.cuffH ?? 0),
      };
      const dSlots = Array.from(pantGroup.querySelectorAll('[data-pant-layer]')).map((el) => ({ slot: slotOf(el, 'd'), layer: dataOf(el).pantLayer ?? 'fill' }));
      const tfSlots = Array.from(pantGroup.querySelectorAll('[data-pant-tf]')).map((el) => ({ slot: slotOf(el, 'transform'), kind: dataOf(el).pantTf ?? '' }));
      pants = { group: pantGroup, params, dSlots, tfSlots, all: [...dSlots.map((s) => s.slot), ...tfSlots.map((s) => s.slot)] };
    }
    const rest = { hipX, hipY, kneeX, kneeY, soleX, soleY };
    legs[limb] = {
      rest, pants, art: bindProjectedLegArt(foot, pantGroup, view, rest, opts?.longPantHem),
      calf: calf ? slotOf(calf,'transform') : undefined, offset: Number(calf?.getAttribute('data-offset')),
      thigh: slotOf(thigh, 'transform'), shin: slotOf(shin, 'transform'), foot: slotOf(foot, 'transform'),
    };
  }
  for (const group of root.querySelectorAll('.rig-arm')) {
    const n = dataOf(group).ends?.split(',').map(Number);
    if (!n || n.length<4) continue;
    const limb = limbOf(group);
    const [ex, ey] = pair(dataOf(group).restElbow, [(n[0] + n[2]) / 2, (n[1] + n[3]) / 2]);
    // 皮肤的上臂 / 前臂按 data-seg 找（55 号起袖片描边也排在这个组里，不能再按下标取 children[1]）；旧标记没有 data-seg 时退回下标
    const skin = Array.from(group.children).filter((el) => el.tagName.toLowerCase() === 'path' && !(el.classList?.contains('rig-sleeve-stroke')));
    const lower = skin.find((el) => el.getAttribute('data-seg') === 'fore') ?? (skin[0]?.getAttribute('data-seg') ? undefined : skin[1]) ?? root.querySelector(`[data-forearm="${limb}"]`);
    if(!lower) continue;
    const foreLayer = lower.getAttribute('data-forearm') ? root.querySelector(`[data-forearm-layer="${limb}"]`) ?? group : group;
    const action=dataOf(group).action??'stand';
    const rest=carryAngles(action);
    const prop=action==='brush'||action==='pat'?root.querySelector('.gesture-prop'):null;
    const sleeves = Array.from(root.querySelectorAll(`.rig-sleeve[data-limb="${limb}"]`), (sleeveEl) => {
      const [spx, spy] = pair(dataOf(sleeveEl).pivot, [n[0], n[1]]);
      return { ...slotOf(sleeveEl, 'transform'), px: spx, py: spy };
    });
    // 55 号：袖片描边（上臂 / 前臂子段），可以在这个组里，也可以在前臂单独输出的位置（正面视角）
    const sleeveStrokes = Array.from(root.querySelectorAll(`.rig-sleeve-stroke[data-limb="${limb}"]`), (el) => {
      const [a, b] = pair(dataOf(el).span, [0, 1]);
      return { ...slotOf(el, 'd'), seg: (dataOf(el).seg === 'fore' ? 'fore' : 'upper') as 'upper' | 'fore', a, b };
    });
    arms[limb] = {action,prop:prop?slotOf(prop,'transform'):undefined,sleeves,sleeveStrokes,locked:action!=='stand'&&!rest,upper: bindArmPath(group, skin[0] ?? group.children[0], 'upper'), lower: bindArmPath(foreLayer, lower, 'fore'), rest: { facing,rest,body:dataOf(group).body==='boy'?'boy':'girl',sx: n[0], sy: n[1], ex, ey, wx: n[2], wy: n[3], inward: limb === 'a' ? 1 : -1 } };
  }
  const holds: Record<Hand, boolean> = { left: false, right: false };
  const collected: Record<Hand, { palms: WriteSlot[]; items: WriteSlot[]; slot: WriteSlot | null }> = {
    left: { palms: [], items: [], slot: null },
    right: { palms: [], items: [], slot: null },
  };
  for (const el of root.querySelectorAll('[data-hand]')) {
    const side: Hand = dataOf(el).hand === 'left' ? 'left' : 'right';
    const tf = el.getAttribute('transform') ?? '';
    const c = collected[side];
    if (HAND_TF.test(tf)) {
      c.palms.push(slotOf(el, 'transform'));
      if (!c.slot) c.slot = slotOf(el, 'transform');
    } else if (LEAD_TF.test(tf)) {
      c.items.push(slotOf(el, 'transform'));
      holds[side] = true;
    }
  }
  const hands = { left: null, right: null } as Record<Hand, HandNodes | null>;
  const mirrorByLimb: Record<Limb, MirrorPalmNodes[]> = { a: [], b: [] };
  for (const el of root.querySelectorAll('.layer-back-palm')) {
    const limb: Limb = el.getAttribute('data-back-limb') === 'b' ? 'b' : 'a';
    const palmEl = el.querySelector('[data-back-palm-hand]');
    if (!palmEl) continue;
    const skinEl = el.querySelector('[data-back-part="skin"]');
    const mc = palmEl.getAttribute('data-back-contour');
    mirrorByLimb[limb].push({
      group: slotOf(el, 'display'),
      palm: slotOf(palmEl, 'transform'),
      contour: mc !== null && palmEl.children.length >= 4 ? {
        paths: [1, 2, 3].map((i) => slotOf(palmEl.children[i], 'd')), radius: Number(palmEl.children[0].getAttribute('r')),
        mirror: Number(mc), width: Number(palmEl.getAttribute('data-width')) || undefined,
      } : null,
      skin: skinEl ? bindArmPath(el, skinEl, 'fore') : null,
      sleeves: Array.from(el.querySelectorAll('[data-back-part="sleeve"]')).map((sEl) => {
        const [a, b] = pair(sEl.getAttribute('data-back-span') ?? undefined, [0, 1]);
        return { slot: slotOf(sEl, 'd'), a, b };
      }),
    });
  }
  for (const side of SIDES) {
    const c = collected[side];
    const lead = c.slot ? HAND_TF.exec(c.slot.rest ?? '') : null;
    if (!lead) continue;
    const palm=c.slot!.el;
    const contour=dataOf(palm).contour?{
      paths:[1,2,3].map(i=>slotOf(palm.children[i],'d')),radius:Number(palm.children[0].getAttribute('r')),
      mirror:Number(dataOf(palm).contour),width:Number(dataOf(palm).width)||undefined
    }:undefined;
    hands[side] = { contour,gravity: c.items.some(it=>it.el.hasAttribute('data-bag-id')), umbrella: c.items.some(it => it.el.getAttribute('data-handheld-id')?.startsWith('umbrella_')), palms: c.palms, items: c.items, restAngle: Number(lead[3]), restWristX: Number(lead[1]), restWristY: Number(lead[2]) };
  }
  const skirtEl = root.querySelector('.rig-skirt');
  const skirtSlot = skirtEl ? slotOf(skirtEl, 'transform') : null;
  const [sx, sy] = skirtEl ? pair(dataOf(skirtEl).pivot, [160, 236]) : [160, 236];
  // 正面画布左 = 解剖右手，背面画布左 = 解剖左手；侧面近侧是朝右时的右手（朝左的独立画面里是左手）
  const rollingGrip = root.querySelector('[data-cart-handle],.prop-trolley');
  return {
    view,
    facing,
    accessories: Array.from(root.querySelectorAll('.rig-head,.rig-hair,.layer-back-hair,.layer-equipped-backpack-side,.layer-equipped-backpack-behind,.layer-equipped-backpack-back'),el=>({node:slotOf(el,'transform'),head:el.classList.contains('rig-head'),hair:el.matches('.rig-hair,.layer-back-hair')})),
    torsoLayers: Array.from(root.querySelectorAll('.rig-torso-behind,.rig-torso'), el => slotOf(el, 'transform')),
    hipPanel: bindHipPanel(root, view),
    skirt: skirtSlot ? { ...skirtSlot, x: sx, y: sy } : null,
    legs,
    arms,
    rolling:rollingGrip?slotOf(rollingGrip,'transform'):undefined,
    seated: Boolean(root.querySelector('[data-pose="sit"], [data-pose="floor-sit"]')),
    level:LIMBS.some(l=>['cart','tray','trolley','box','basket','umbrella','small'].includes(arms[l]?.action??'')),
    animated:LIMBS.some(l=>['wave','pat','brush','jump','twirl','bath_scrub','cover_eyes'].includes(arms[l]?.action??'')),
    handOf: armHandMappingForFacing(facing),
    holds,
    hands,
    mirrorPalms: mirrorByLimb,
    backArms: view === 'back' && LIMBS.every(l => arms[l]?.action === 'stand') &&
      SIDES.every(side => !holds[side] && hands[side]?.palms[0]?.el.getAttribute('data-grip') === 'relaxed')
      ? projectedBackArmsOf(root) : undefined,

    pxPerUnit: pxPerUnitOf(root),
  };
}

function clearView(v: ViewRig, standing = false): void {
  const backStand = standing && v.view === 'back';
  for (const part of v.accessories) write(part.node,part.node.rest);
  if(v.rolling) write(v.rolling,v.rolling.rest);
  for (const layer of v.torsoLayers) write(layer, layer.rest);
  if (v.hipPanel) for (const slot of v.hipPanel.all) write(slot, slot.rest);
  if (v.skirt) write(v.skirt, v.skirt.rest);
  for (const limb of LIMBS) {
    const leg = v.legs[limb];
    if (leg) {
      write(leg.thigh, leg.thigh.rest);
      write(leg.shin, leg.shin.rest);
      write(leg.foot, leg.foot.rest);
      if (backStand) leg.art.stand();
      else leg.art.reset();
      if(leg.calf) write(leg.calf,null);
      if (leg.pants) for (const slot of leg.pants.all) write(slot, slot.rest);
    }
    const arm = v.arms[limb];
    if(arm?.prop) write(arm.prop,arm.prop.rest);
    if(arm) for (const sl of arm.sleeves) write(sl, sl.rest);
    if (arm) {arm.upper(); arm.lower(); for (const s of arm.sleeveStrokes) write(s, s.rest);}
    for (const mp of v.mirrorPalms[limb]) {
      write(mp.group, mp.group.rest);
      write(mp.palm, mp.palm.rest);
      mp.skin?.();
      for (const s of mp.sleeves) write(s.slot, s.slot.rest);
      if (mp.contour) for (const s of mp.contour.paths) write(s, s.rest);
    }
  }
  for (const side of SIDES) {
    const h = v.hands[side];
    if (!h) continue;
    if(h.contour) for(const slot of h.contour.paths) write(slot,slot.rest);
    for (const p of h.palms) write(p, p.rest);
    for (const it of h.items) write(it, it.rest);
  }
  if (backStand && v.backArms?.clearSkirt) v.backArms.stand();
  else v.backArms?.reset();
}

const IDLE_BLEND = 0.002;
const RAD = Math.PI / 180;

/**
 * 77 号 V2 的上下臂角均相对于世界竖直线。换成公共 FK 的肩摆、外展和肘部弯曲平面，
 * 由 armPoseOf 统一使用实际体型的骨长解肩肘腕、手指和掌面，袖片复用同一组关节。
 */
function strideArmPose(rest: ArmRigRest, facing: FacingDir, hand: Hand, frame: HumanGait3DFrame, motion: number, armGain: number) {
  if (!frame.arms) return;
  const stride = frame.arms[hand];
  const { shoulderU, upper, fore, cameraDeg } = HUMAN_STRIDE_ARM;
  const view = gaitViewOf(facing);
  const running = frame.kind === 'run';
  const camera = view === 'side' ? 0 : view === 'front' ? cameraDeg : -cameraDeg;
  // 0 到 1 从垂手过渡到参考姿态。超出 1 只放大肩摆和腕部行程，不外推屈肘和翻掌。
  const gain = Number.isFinite(armGain) ? Math.min(1.2, Math.max(0, armGain)) : 1;
  const weight = frame.blend * motion * Math.min(1, gain);
  const boost = Math.max(0, gain - 1);
  const mix = (from: number, to: number) => from + (to - from) * weight;
  const lean = frame.torsoLeanDeg * frame.blend;
  // 侧视外层躯干已旋转，肩部局部空间先反转。正背视肩窝保留相机俯角。
  // 参考谱的侧面半躯干约 13，纸娃娃上衣含描边、袖口约 36。静姿肩窝 158/150
  // 均靠背，跑起来改绕躯干中线扭肩，防止前摆手掌和后肘同时被衣身吞没。
  const profile = view === 'side';
  const opposite = frame.arms[hand === 'right' ? 'left' : 'right'];
  const turn = Math.sin((stride.upperDeg - opposite.upperDeg) * RAD);
  let shift = stride.shoulderW * (profile ? 36 / 12.8 : 1);
  if (profile && running) {
    // 过体侧时胸廓已回正，后肘还在身后。让两侧肩胛继续随大臂对向滑动。
    shift = .35 * shift + .65 * 19 * turn;
  }
  shift *= weight * (1 + boost);
  // 跑步正背面的前摆手已接近下巴，增强时由后摆一侧沉肩分担行程。
  const drop = !profile && running ? 18 * weight * boost * Math.max(0, -turn) : 0;
  const shoulder = {
    ...rest, facing,
    sx: profile ? mix(rest.sx, 160) + shift * Math.cos(lean * RAD) : rest.sx,
    sy: rest.sy + shift * Math.sin((camera - lean) * RAD) + drop,
  };
  // 正背视的顺深度摆臂在低俯角下会缩成原地垂手。用同一对臂的相对摆角
  // 将前摆投影成抬腕、后摆投影成下垂。两段一起转，保留屈肘角与真实骨长。
  // 跑步原谱已经大幅收肘，前摆时减少补偿，避免手掌穿入脸部。
  const lift = profile ? 0 : running ? 22 - 10 * turn : 18 + 22 * turn;
  const swing = stride.upperDeg * (1 + boost * (running ? (profile ? .6 : .2) : 1));
  const wristU = profile ? stride.wristU : stride.wristU - ((running ? 2 : 4) + 7 * boost) * turn;
  const upperOut = (stride.elbowU - shoulderU) / upper;
  const foreOut = (wristU - stride.elbowU) / fore;
  const upperPlane = Math.sqrt(1 - upperOut ** 2);
  const forePlane = Math.sqrt(1 - foreOut ** 2);
  const bend = (stride.forearmDeg - stride.upperDeg) * RAD;
  // 前臂在上臂坐标系的三个分量，分别确定夹角与弯曲平面的方位。
  const along = forePlane * Math.cos(bend);
  const inward = upperOut * along - upperPlane * foreOut;
  const tangent = forePlane * Math.sin(bend);
  const idle = standRest(rest.body);
  const angles: ArmAngles = {
    swing: mix(idle.swing, swing + lift) + lean,
    abduction: mix(idle.abduction, Math.asin(upperOut) / RAD),
    flex: mix(idle.flex, Math.atan2(Math.hypot(inward, tangent), upperPlane * along + upperOut * foreOut) / RAD),
    yaw: mix(idle.yaw, Math.atan2(inward, tangent) / RAD),
    twist: mix(idle.twist, 22), wrist: mix(idle.wrist, REST.wrist),
    deviation: mix(idle.deviation, REST.deviation), curl: mix(idle.curl, REST.curl),
  };
  return { shoulder, angles, weight };
}

export class ActorGaitRig {
  private projected: HumanGait3DFrame | null = null;
  /** 沙盒标尺读取正在渲染的骨架，不重复解算。 */
  get lastGait3D(): HumanGait3DFrame | null { return this.projected; }
  private animal: ReturnType<typeof bindAnimalRig> = null;
  private views: ViewRig[] = [];
  private active: ViewRig | null = null;
  private idle = false;

  constructor(readonly art: Element, private readonly options: ActorGaitRigOptions = {}) {
    this.bind();
  }

  /** 外观重画之后重新绑定（节点换了一批，静止值要重新记） */
  bind(): void {
    // 同一批节点重复绑定时也必须从原始关节和鞋面重取静止值。
    if (this.active) clearView(this.active);
    this.projected = null;
    this.animal = bindAnimalRig(this.art);
    this.active = null;
    this.started=undefined;
    this.idle = false;
    if (!this.animal && typeof this.art.ownerDocument?.createElementNS === 'function') prepareProjectedShoes(this.art);
    const dirs = this.art.querySelectorAll('.dir-view');
    this.views = dirs.length ? Array.from(dirs, (d) => viewRigOf(d, this.options)) : [viewRigOf(this.art, this.options)];
  }

  private pick(facing: FacingDir): ViewRig {
    const view = gaitViewOf(facing);
    return this.views.find((v) => v.view === view && v.facing === facing) ?? this.views.find((v) => v.view === view) ?? this.views[0];
  }

  /** 诊断读取同帧 FK 结果和当前肩点。肘腕坐标相对于肩点，投影走跑时肩点会随胸廓移动。 */
  inspect?: (side: Hand, solution: ArmSolution, shoulder: Pick<ArmRigRest, 'sx' | 'sy'>) => void;
  /**
   * 55 号 §4.1：袖片跟着手臂走。每段袖片是上臂（肩→肘）或前臂（肘→腕）上的子段 [a, b]，
   * 用和皮肤手臂同一组肩 / 肘 / 腕坐标重写 d，所以袖口永远贴着手腕、屈肘时前臂袖片跟着前臂转。
   */
  private writeSleeveStrokes(arm: ArmNodes, sx: number, sy: number, ex: number, ey: number, wx: number, wy: number): void {
    for (const s of arm.sleeveStrokes) {
      const [x0, y0, x1, y1] = s.seg === 'upper' ? [sx, sy, ex, ey] : [ex, ey, wx, wy];
      write(s, `M${fmt(x0 + (x1 - x0) * s.a)} ${fmt(y0 + (y1 - y0) * s.a)}L${fmt(x0 + (x1 - x0) * s.b)} ${fmt(y0 + (y1 - y0) * s.b)}`);
    }
  }
  private started?:number;
  get riggable(): boolean {
    return !!this.animal || this.views.some((v) => v.animated || v.legs.a || v.legs.b);
  }

  /** The controller reuses a mutable gait object. Only a view already reset by apply can sleep.
   * Animal secondary motion, animated gestures and a held hand still need their real clock. */
  settled(gait: ActorGaitState): boolean {
    return this.idle && !this.active?.animated && !gait.dragHand && gait.blend <= IDLE_BLEND;
  }

  /** 每帧按步态快照更新当前视角。armGain 仅调节人物走跑的自由摆臂。 */
  apply(gait: ActorGaitState | null, facing: FacingDir, actionMs?: number, armGain: number = gait?.kind === 'walk' ? DEFAULT_ARM_GAIN.walk : DEFAULT_ARM_GAIN.run): void {
    this.projected = null;
    if (this.animal) return this.animal(gait,facing,(gait?.blend??0)*(motionOn()?1:REDUCED_MOTION_GAIT_SCALE));
    const view = this.pick(facing);
    if (view !== this.active) {
      if (this.active) clearView(this.active);
      this.active = view;
      this.idle = false;
    }
    const w = gait?.blend ?? 0;
    const time=gait?.elapsedMs??0;
    const sideWaveOn=view.view==='side'&&!view.seated&&(gait?.gesture==='wave'||LIMBS.some((l)=>view.arms[l]?.action==='wave'));
    if(this.started===undefined||time<this.started) this.started=time;
    const ms=actionMs??time-this.started;
    const animated=gait&&(view.animated||gait.dragHand||sideWaveOn);
    if (w <= IDLE_BLEND && !animated) {
      if (!this.idle) {
        clearView(view, true);
        this.idle = true;
      }
      return;
    }
    this.idle = false;
    const kind: GaitKind = gait!.kind;
    const raw = gait!.spec ?? HUMAN_GAIT3D_SPECS[kind];
    const spec = view.level?{...raw,lean:0,sway:0}:raw;
    const motion = motionOn() ? 1 : REDUCED_MOTION_GAIT_SCALE;
    const ease = w * w * (3 - 2 * w);
    // 腿 IK 行程与角色画布比例直接对齐（1 世界单位 = pxPerUnit 画布单位），不再乘 CHIBI_LEG_EXCURSION_SCALE：
    // 旧 0.78 折扣让侧视/正背面脚的实际屏幕行程只有根位移的 ~78%（75 号 P0-B 根因之一）。
    const input = { kind, spec, phase: gait!.phase, blend: ease, facing, pxPerUnit: view.pxPerUnit, motionScale: motion };
    const legs = { a: view.legs.a?.rest ?? IDLE_LEG, b: view.legs.b?.rest ?? IDLE_LEG };
    const projected = this.projected = solveHumanGait3D(input, legs);
    // 对称造型朝左时复用右视 SVG。解剖手脚由当前朝向决定，DOM 槽仍取原始 SVG 的手别。
    const anatomy = armHandMappingForFacing(facing);
    const frame = humanGait3DToGaitFrame(projected, legs, facing);
    const pitchBreath = view.view === 'side' && spec.lean > 0
      ? Math.sin(4 * Math.PI * (gait!.phase - 0.14)) * (kind === 'walk' ? 0.9 : kind === 'run' ? 1.35 : 1.2)
      : 0;
    const torsoTf = w > .002 ? frame.torso || null : null;
    for (const layer of view.torsoLayers) write(layer, torsoTf);
    // The cart chassis stays on the floor while its grip follows the animated hands.
    const gripShift = `translate(0 ${fmt(frame.hipRise)})`;
    if (view.rolling) liftGrip(view.rolling, gripShift);
    const hipAlign = Boolean(view.hipPanel && view.view !== 'side');
    const torsoMat = hipAlign ? parseTransform2D(torsoTf) : ID_MAT;
    const legEdgeBounds: { minX: number; maxX: number; topMinX: number; topMaxX: number; topY: number }[] = [];
    LIMBS.forEach((limb, i) => {
      const leg = view.legs[limb];
      if (!leg) return;
      write(leg.thigh, frame.legs[i].thigh || null);
      write(leg.shin, frame.legs[i].shin || null);
      write(leg.foot, frame.legs[i].foot || null);
      // 牵手和挥手可在站定时继续更新上半身，脚跟仍应朝向背视镜头。
      if (w <= IDLE_BLEND && view.view === 'back') leg.art.stand();
      else leg.art.apply(projected.legs[anatomy[limb]], projected.blend);
      if (leg.pants) {
        const hip = { x: frame.legs[i].pantHipX, y: frame.legs[i].pantHipY };
        const baseParams = leg.art.pantParams(leg.pants.params, hip, projected.blend, frame.legs[i].pantShinScale);
        const params: PantRuntimeParams = { ...baseParams, shinAxial: frame.legs[i].pantShinAxial };
        for (const s of leg.pants.dSlots) write(s.slot, pantLayerD(s.layer, hip, leg.rest, params));
        for (const s of leg.pants.tfSlots) write(s.slot, pantDecorTransform(s.kind, hip, leg.rest, params));
        if (hipAlign && view.hipPanel) {
          const mShin = parseTransform2D(frame.legs[i].shin);
          const mPants = parseTransform2D(leg.pants.group.getAttribute('transform'));
          const mLeg = mul2D(mShin, mPants);
          const pts = pantSilhouettePoints(hip, leg.rest, params).map((pt) => apply2D(mLeg, pt));
          const yRef = view.hipPanel.bottom + torsoMat[5];
          const half = pts.length / 2;
          const side1 = pts.slice(0, half);
          const side2 = pts.slice(half).reverse();
          const x1 = samplePolylineX(side1, yRef);
          const x2 = samplePolylineX(side2, yRef);
          const pTop1 = pts[0]!, pTop2 = pts[pts.length - 1]!;
          legEdgeBounds.push({
            minX: Math.min(x1, x2),
            maxX: Math.max(x1, x2),
            topMinX: Math.min(pTop1.x, pTop2.x),
            topMaxX: Math.max(pTop1.x, pTop2.x),
            topY: Math.min(pTop1.y, pTop2.y) - torsoMat[5],
          });
        }
      }
      if(leg.calf){
        const {kneeX:x,kneeY:y,soleX:sx,soleY:sy}=leg.rest;
        const a=frame.legs[i].ankleTurn??0;
        write(leg.calf,segment(x,y,sx,sy-leg.offset,x,y,sx+Math.sin(a)*leg.offset,sy-Math.cos(a)*leg.offset*(frame.legs[i].ankleScale??1)));
      }
    });
    if (hipAlign && view.hipPanel && legEdgeBounds.length === 2) {
      const hp = view.hipPanel;
      const [first, second] = legEdgeBounds[0]!.minX + legEdgeBounds[0]!.maxX <= legEdgeBounds[1]!.minX + legEdgeBounds[1]!.maxX
        ? [legEdgeBounds[0]!, legEdgeBounds[1]!]
        : [legEdgeBounds[1]!, legEdgeBounds[0]!];
      const tx = torsoMat[4];
      const bottomLeft = first.minX - tx;
      const innerLeft = first.maxX - tx;
      const innerRight = second.minX - tx;
      const bottomRight = second.maxX - tx;
      const topLeft = Math.min(bottomLeft, first.topMinX - tx);
      const topRight = Math.max(bottomRight, second.topMaxX - tx);
      const geom = frontHipGeometry({
        top: hp.top, bottom: hp.bottom, r: hp.r,
        topLeft, topRight, bottomLeft, bottomRight,
        leftKneeY: first.topY, rightKneeY: second.topY,
        innerLeft, innerRight,
        pockets: hp.pocketsKind,
        view: view.view === 'back' ? 'back' : 'front',
      });
      write(hp.fill, geom.fillD);
      write(hp.stroke, geom.strokeD);
      if (hp.folds) write(hp.folds, geom.foldsD);
      if (hp.band) write(hp.band, geom.bandD);
      if (hp.pockets && geom.pocketsD) write(hp.pockets, geom.pocketsD);
      if (hp.center) {
        const dx = Math.round((geom.pelvisMid - hp.restMid) * 10) / 10;
        write(hp.center, Math.abs(dx) >= 0.05 ? `translate(${dx} 0)` : hp.center.rest);
      }
    }
    if (view.skirt && gait?.secondary!==false) {
      const sway = projected.skirtSwayDeg;
      write(view.skirt, Math.abs(sway) > 0.05 ? `rotate(${fmt(sway)} ${fmt(view.skirt.x)} ${fmt(view.skirt.y)})` : null);
    }
    if (gait?.secondary!==false) for (const part of view.accessories) {
      const swing = armDriveOf(spec,gait!.phase-(part.hair?.10:.08),0);
      const headNod = view.view === 'side' && spec.lean > 0
        ? Math.sin(4 * Math.PI * (gait!.phase - 0.24)) * (kind === 'walk' ? 0.8 : kind === 'run' ? 1.1 : 1.4)
        : 0;
      const tilt = part.head
        ? -(spec.lean + pitchBreath) * (kind==='walk'?.8:.7) + headNod
        : part.hair
          ? (view.view === 'side' ? 3.2 : 2.2) * swing
          : (kind==='walk'?2.2:kind==='run'?4.2:5.0) * swing;
      write(part.node,`rotate(${fmt(tilt*ease*motion)} 160 ${part.head?190:part.hair?138:216}) ${part.node.rest??''}`);
    }

    let armSpec=spec;
    if(gait!.previousKind){
      const prev=HUMAN_GAIT3D_SPECS[gait!.previousKind],u=gait!.transition??1;
      const value=(key:'armSwing'|'backSwing'|'elbow'|'minFlex'|'contactAt')=>prev[key]+(spec[key]-prev[key])*u;
      armSpec={...spec,armSwing:value('armSwing'),backSwing:value('backSwing'),elbow:value('elbow'),minFlex:value('minFlex'),contactAt:value('contactAt')};
    }
    // 侧面投影下跑步摆臂按跑步权重收敛：有效规格由步态核心给出（armSpecForView），
    // 渲染和「肩-肘-腕轨迹与步态解算一致」的验收用同一个数；这里只换规格，不自己改幅度。
    const blend = gait!.transition ?? 1;
    const runWeight = (kind === 'run' ? blend : 0) + (gait!.previousKind === 'run' ? 1 - blend : 0);
    armSpec = armSpecForView(armSpec, view.view, runWeight);
    const pull=gait!.dragHand;
    const lead=pull&&view.holds[pull]?(pull==='left'?'right':'left'):pull;
    const depth = projected.arms && !animated && !view.level && (armGain > 0 || view.backArms?.clearSkirt)
      ? view.backArms : undefined;
    if (!depth) view.backArms?.reset();
    for (const limb of LIMBS) {
      const arm = view.arms[limb];
      if(!arm) continue;
      const side=view.handOf[limb];
      if(view.rolling && (arm.action==='cart'||arm.action==='trolley')){
        const {sx,sy,body}=arm.rest;
        const pose=pushingArm(body!,side,view.facing,frame.hipRise);
        const elbow=`${fmt(sx+pose.ex)} ${fmt(sy+pose.ey)}`;
        arm.upper(`M${sx} ${sy}L${elbow}`);
        arm.lower(`M${elbow}L${fmt(sx+pose.wx)} ${fmt(sy+pose.wy)}`);
        this.writeSleeveStrokes(arm, sx, sy, sx+pose.ex, sy+pose.ey, sx+pose.wx, sy+pose.wy);
        for (const palm of view.hands[side]?.palms ?? []) liftGrip(palm, gripShift);
        for (const mp of view.mirrorPalms[limb]) write(mp.group, 'none');
        this.inspect?.(side,pose,arm.rest);
        continue;
      }
      const guided=side===lead&&!view.holds[side]&&!arm.locked;
      const sideWaveNear = sideWaveOn && limb === 'a';
      const sideWaveFar = sideWaveOn && limb === 'b';
      const gesture = sideWaveNear
        ? gestureFrame('wave', side, arm.rest.body!, view.facing, 500 + (ms * motion % 500), { target: this.options.sideWave?.target ?? DEFAULT_SIDE_WAVE.target, shoulderShift: this.options.sideWave?.shoulderLift, wrist: this.options.sideWave?.wrist ?? DEFAULT_SIDE_WAVE.wrist })
        : sideWaveFar ? undefined : (animated && gestureFrame(arm.action,side,arm.rest.body!,view.facing,ms*motion,view.seated?undefined:{waveLoop:true}));
      const override = sideWaveOn ? undefined : (guided?actionFrame('hold_hand',ms,gait!.pull??1):animated?actionFrame(arm.action,ms,motion):undefined);
      // 背面镜像层只用于站立放松垂手（与 character.ts backPalmMirrorOf 的静态生成条件一致）：
      // 动态手势、牵手（dragHand 引导/override）、持物或非 stand 动作一律隐藏镜像层防重影手，clearView 恢复静止显示
      const hand = view.hands[view.handOf[limb]];
      const mirrorHidden = Boolean(
        gesture || override || arm.action !== 'stand' || gait!.dragHand || view.rolling ||
        (hand && (view.holds[side] || hand.items.length > 0)),
      );
      if(arm.locked&&!gesture&&!override&&!sideWaveFar) {
        for (const mp of view.mirrorPalms[limb]) write(mp.group, 'none');
        continue;
      }
      // 手势、持物、牵手和推车均优先于自由摆臂。跳步继续使用原有规格。
      const stride = !mirrorHidden && !arm.rest.rest && !sideWaveFar
        ? strideArmPose(arm.rest, facing, anatomy[limb], projected, motion, armGain)
        : undefined;
      const lag = armSpec.lag ?? 0;
      const delay = gait!.phase - lag;
      const wristDelay = lag > 0 ? delay - 0.02 : gait!.phase;
      const index = limb==='a'?0:1;
      const shoulder = stride?.shoulder ?? (sideWaveFar ? farDropRest(arm.rest) : arm.rest);
      const {sx,sy,wx,wy}=shoulder;
      const holdSwing = hand && view.holds[side] ? (hand.gravity && !hand.umbrella ? .32 : .20) : 1;
      const armEase = sideWaveFar ? 0 : ease;
      const pose=gesture?{solution:gesture,ex:sx+gesture.ex,ey:sy+gesture.ey,wx:sx+gesture.wx,wy:sy+gesture.wy,projection:gesture.projection,
        turn:gesture.projection.angle-(hand?.restAngle??0)}:armPoseOf(shoulder,armSpec,armDriveOf(armSpec,gait!.phase,index),view.view,armEase,
        holdSwing,motion,armDriveOf(armSpec,delay,index),armDriveOf(armSpec,wristDelay,index),override ?? stride?.angles,
        arm.action === 'stand' ? hand?.restAngle : undefined);
      this.inspect?.(stride ? anatomy[limb] : side,pose.solution,shoulder);
      if (stride) depth?.apply(side,pose.solution,sx,frame.torso || null,stride.weight,ease);
      const elbow=`${fmt(pose.ex)} ${fmt(pose.ey)}`;
      const uSx = sideWaveNear ? sx + (this.options.sideWave?.shoulderLift?.[0] ?? 0) : sx;
      const uSy = sideWaveNear ? sy + (this.options.sideWave?.shoulderLift?.[1] ?? 0) : sy;
      arm.upper(sideWaveNear ? `M${uSx} ${uSy}L${elbow}` : `M${stride ? fmt(sx) : sx} ${stride ? fmt(sy) : sy}L${elbow}`);
      arm.lower(`M${elbow}L${fmt(pose.wx)} ${fmt(pose.wy)}`);
      this.writeSleeveStrokes(arm, uSx, uSy, pose.ex, pose.ey, pose.wx, pose.wy);
      if (arm.sleeves.length > 0 && view.view === 'side') {
        const upperDeg = svgAngleOf(pose.ex - sx, pose.ey - sy);
        const restUpperDeg = svgAngleOf(arm.rest.ex - arm.rest.sx, arm.rest.ey - arm.rest.sy);
        const sleeveTurn = stride ? upperDeg - restUpperDeg : sleeveSwingAngle(upperDeg - restUpperDeg, kind);
        for (const sl of arm.sleeves) {
          const shift = stride ? `translate(${fmt(sx - arm.rest.sx)} ${fmt(sy - arm.rest.sy)}) ` : '';
          write(sl, stride || Math.abs(sleeveTurn) > 0.1 ? `${shift}rotate(${fmt(sleeveTurn)} ${fmt(sl.px)} ${fmt(sl.py)})` : sl.rest);
        }
      }
      for (const mp of view.mirrorPalms[limb]) {
        // 深度层已直接引用正在运动的手掌，不再叠画独立镜像。
        if (mirrorHidden || depth) {
          write(mp.group, 'none');
          continue;
        }
        mp.skin?.(`M${fmt(pose.ex)} ${fmt(pose.ey)}L${fmt(pose.wx)} ${fmt(pose.wy)}`);
        for (const s of mp.sleeves) write(s.slot, `M${fmt(pose.ex + (pose.wx - pose.ex) * s.a)} ${fmt(pose.ey + (pose.wy - pose.ey) * s.a)}L${fmt(pose.ex + (pose.wx - pose.ex) * s.b)} ${fmt(pose.ey + (pose.wy - pose.ey) * s.b)}`);
        if (mp.contour) {
          const next = handPaths(pose.projection, mp.contour.radius, mp.contour.mirror, mp.contour.width);
          for (let i = 0; i < mp.contour.paths.length; i++) write(mp.contour.paths[i], next[i]);
        }
        write(mp.palm, `translate(${fmt(pose.wx)} ${fmt(pose.wy)}) rotate(${fmt(pose.projection.angle)}) ${scalePart(mp.palm.rest ?? '')}`.trim());
        write(mp.group, null); // 几何全部写完后移除 display:none 显示（null → 走 slot.rest，静态无 display 属性即可见）
      }
      if (!hand) continue;
      if(hand.contour){
        const {paths,radius,mirror,width}=hand.contour;
        const next=handPaths(pose.projection,radius,mirror,width);
        for(let i=0;i<paths.length;i++) write(paths[i],next[i]);
      }
      const angle = fmt(pose.projection.angle);
      const wrist = `translate(${fmt(pose.wx)} ${fmt(pose.wy)}) rotate(${angle})`;
      for (const p of hand.palms) write(p, `${wrist} ${scalePart(p.rest ?? '')}`);
      if(arm.prop) write(arm.prop,`translate(${fmt(pose.wx-wx)} ${fmt(pose.wy-wy)}) rotate(${fmt(pose.turn)} ${wx} ${wy}) ${arm.prop.rest??''}`);
      for (const it of hand.items) {
        // Rotate the grip with the palm, then restore gravity around the grip itself.
        const gravity = hand.umbrella || hand.gravity;
        const tilt = view.view==='side' ? (spec.lean + pitchBreath)*ease*motion : 0;
        const delta = `translate(${fmt(pose.wx-hand.restWristX)} ${fmt(pose.wy-hand.restWristY)}) rotate(${fmt(pose.turn)} ${hand.restWristX} ${hand.restWristY})`;
        const rest=it.rest??'';
        const item=gravity ? rest.replace(LEAD_TF,`$& rotate(${fmt(-pose.turn-tilt)})`) : rest;
        write(it, `${delta} ${item}`);
      }
    }
  }
}

/** 手掌 transform 里的 `scale(...)` 段（拇指朝向与肢体比例保持静止值） */
function scalePart(rest: string): string {
  const i = rest.lastIndexOf(' scale(');
  return i >= 0 ? rest.slice(i + 1) : 'scale(1 1)';
}

const IDLE_LEG: LegRigRest = { hipX: 160, hipY: 300, kneeX: 160, kneeY: 339, soleX: 160, soleY: 378 };

export { pxPerUnitOf };
