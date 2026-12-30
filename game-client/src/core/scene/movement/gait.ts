/**
 * 49 号 §3.2 / §5 / §5.1：公共步态核心（纯逻辑，零 DOM 依赖）。
 *
 * 一个步态周期 = 两步。相位只由「实际走过的世界位移」推进（phase += moved / (2 × stride)），
 * 走和跑的脚印、落脚事件、腿脚与手臂的画面都读这同一个相位——只有一套落脚真相。
 *
 * - 每只脚在自己的步内：0 = 刚落地，[0, stance) 支撑（脚在世界里不动，髋相对它后移，不滑步），
 *   其余时间摆动（沿弧线前抬）。蹦跳另有一段蓄力下蹲和腾空；
 * - 两段式腿（大腿 / 小腿）按髋、膝、踝解析：膝只向前弯，脚落地时脚掌绕脚尖 / 脚跟转动；
 * - 正面 / 背面在同一矢状面里解算，再投影到画面（前后摆动不可见，只看到腿伸缩、脚抬起）；
 *   带 2.5D 景深投影时前后位移折半解算，其余以屏幕纵向位移补在解算之后（迈向镜头的脚下沉、后撤的上收）；
 * - 手臂与对侧的脚同步摆动（由同一条脚轨迹驱动，不另设相位表），跑步屈肘；
 * - 所有输出都是「把静止腿脚 / 手臂的稳定节点刚体变换到当前姿态」的 transform 字符串，
 *   渲染层只写这几个属性，不重建 SVG，也不改缓存 key。
 *
 * 表里的数值是 49 号的调参基线，可以在正常视口里实测后调整；长度是世界单位，角度是度。
 */
import { REST,projectArm,type ArmAngles,type ArmSolution } from './upperLimb';
import { project25dArmDepthY } from './biomechanics';
import type { BodyType, FacingDir } from '../../types';

export type GaitKind = 'walk' | 'run' | 'skip';
export type GaitView = 'front' | 'back' | 'side';
/** 画面里的两条腿：0 = a（正面画布左 / 侧面近侧），1 = b（画布右 / 侧面远侧）；b 在周期起点落地 */
export type GaitLimb = 0 | 1;

export interface GaitSpec {
  /** 每次落脚前进的世界单位 */
  readonly backSwing: number;
  readonly minFlex: number;
  readonly lag?: number;
  readonly wrist?: number;
  readonly sway?: number;
  readonly stride: number;
  /** 一只脚的支撑相占一个步态周期的比例（走 60%，跑 38%） */
  readonly stance: number;
  /** 落地时脚在髋前方的距离占支撑相位移的比例（其余在蹬地时落到髋后） */
  readonly brake: number;
  readonly armSwing: number;
  readonly elbow: number;
  /** 侧面身体前倾 */
  readonly lean: number;
  /** 髋部起伏（世界单位） */
  readonly bob: number;
  /** 髋部最高的周期相位 */
  readonly bobPeak: number;
  /** 摆动脚相对髋的抬脚高度（世界单位） */
  readonly lift: number;
  /** 落地支撑在「一步」内的相位：走 / 跑为 0（步首落地），蹦跳为 0.75（对应周期的 0.375 / 0.875） */
  readonly contactAt: number;
  /** 蹬地时脚跟抬起的角度（侧面） */
  readonly heelUp: number;
  readonly pushAt: number;
  /** 落地时脚尖翘起的角度（侧面） */
  readonly toeUp: number;
  /** 蹦跳蓄力下蹲 / 落地缓冲（世界单位） */
  readonly crouch: number;
}

export const GAIT_SPECS: Readonly<Record<GaitKind, GaitSpec>> = {
  walk: { backSwing:16, minFlex:13.5, lag:0, wrist:1, sway:1.5, stride: 25, stance: .60, brake: .5, armSwing: 18, elbow: 15, lean: 2.0, bob: 1.5, bobPeak: .30, lift: 3.8, contactAt: 0, heelUp: 26, pushAt: 5/6, toeUp: 11, crouch: 0 },
  run: { backSwing:30, minFlex:58, lag:.03, wrist:3, sway:1.8, stride: 44, stance: .32, brake: .5, armSwing: 35, elbow: 95, lean: 10, bob: 2.7, bobPeak: .41, lift: 7.6, contactAt: 0, heelUp: 40, pushAt: .68, toeUp: 4, crouch: 0 },
  skip: { backSwing:24, minFlex:34, lag:.03, wrist:3, sway:1.6, stride: 27, stance: .20, brake: .5, armSwing: 34, elbow: 58, lean: 4, bob: 6, bobPeak: .225, lift: 6.1, contactAt: .75, heelUp: 0, pushAt: 1, toeUp: 0, crouch: 1.4 },
};

/**
 * 人物按移动方向的有效步距（每落脚一步的长度，单位与相位推进所用路程一致）：
 * 水平与垂直同值（走 26、跑 48），四方向步频与位移速度配对一致——旧值垂直 24 / 40 配合垂直步速/地面路程折算
 * 曾造成上下走步频偏快约 8%、上下跑偏快约 20%（75 号 P0-A 修正为四向统一有效步距）。
 * GAIT_SPECS 里的基准步距 25 / 44 原样保留（宠物、自定义 profile、默认 / 跳跃步态不读这张表）；
 * 人物在场景里实际走 / 跑时由 ActorMotionController 按这一段位移的方向取有效步距，
 * 相位推进、落脚事件、IK 脚掌轨迹（state.spec）都读同一个数。人物位移速度不受影响。
 */
export const HUMAN_DIRECTIONAL_STRIDE = {
  walk: { horizontal: 26, vertical: 26 },
  run: { horizontal: 48, vertical: 48 },
} as const;

/**
 * 人物某一方向的屏幕有效步距：纯水平 = horizontal、纯垂直 = vertical，
 * 斜向用单位方向向量的水平分量 |dx| / hypot(dx, dy) 在两者间线性连续插值（0 垂直、1 水平）。
 * 非人物步态（skip）或零位移返回 GAIT_SPECS[kind] 的基准 stride（walk 25 / run 44）。
 */
export function directionalHumanStride(kind: GaitKind, dx: number, dy: number): number {
  const base = GAIT_SPECS[kind].stride;
  if (kind !== 'walk' && kind !== 'run') return base;
  const len = Math.hypot(dx, dy);
  if (!(len > 1e-9)) return base;
  const range = HUMAN_DIRECTIONAL_STRIDE[kind];
  const horizontal = Math.abs(dx) / len;
  return range.vertical + (range.horizontal - range.vertical) * horizontal;
}

/**
 * 把方向有效步距写进一份步态规格（供 solveGaitFrame / legTransforms / footOffset 等 IK 与落脚数学使用）：
 * 返回新对象，不改传入的 base；skip / 零位移原样返回 base。前端拿 state.spec（控制器每段已写好）或
 * 自己调 directionalHumanStride / 本函数，就能让 IK 与相位、落脚用同一个有效步距。
 */
export function gaitSpecForDirection(kind: GaitKind, dx: number, dy: number, base: GaitSpec = GAIT_SPECS[kind]): GaitSpec {
  if (kind !== 'walk' && kind !== 'run') return base;
  if (!(Math.hypot(dx, dy) > 1e-9)) return base;
  const stride = directionalHumanStride(kind, dx, dy);
  return stride === base.stride ? base : { ...base, stride };
}

/**
 * 侧面（profile）投影下跑步摆臂的收敛比例：肩部弧线（armSwing）收 11%、后摆（backSwing）收 8%；屈肘与时序不变。
 * 66 号：人物方向有效步距把水平跑步步长从 44 加到 48，侧视下全幅摆臂显得过头，所以侧面按跑步权重收一点。
 */
export const PROFILE_RUN_ARM_DAMPING = { armSwing: 0.11, backSwing: 0.08 } as const;

/**
 * 某个朝向、某个跑步权重下实际使用的摆臂规格（runWeight：0 = 不是跑步，1 = 跑步，走 ↔ 跑的步态过渡里取中间值）。
 * 侧面以外的朝向、或 runWeight 不大于 0 时原样返回 base（同一个对象）；否则返回新对象，不改传入的规格。
 * ActorGaitRig 渲染手臂和「肩-肘-腕轨迹与步态解算一致」的验收都经这一个函数取有效规格：
 * 方向有效步距、侧面收敛这些调整都留在步态核心这一层，上层只换规格，不各自改幅度。
 */
export function armSpecForView(base: GaitSpec, view: GaitView, runWeight: number): GaitSpec {
  if (view !== 'side' || !(runWeight > 0)) return base;
  return {
    ...base,
    armSwing: base.armSwing * (1 - PROFILE_RUN_ARM_DAMPING.armSwing * runWeight),
    backSwing: base.backSwing * (1 - PROFILE_RUN_ARM_DAMPING.backSwing * runWeight),
  };
}

/** 起步 / 停步时步态画面的渐变时长（毫秒）：60fps 下恰 8 帧平滑渐入 / 渐出 */
export const GAIT_BLEND_MS = 128;

/** 「减少动态效果」时的画面幅度：只降低摆幅，不改相位、速度和脚印 */
export const REDUCED_MOTION_GAIT_SCALE = 0.4;

const DEG = Math.PI / 180;
const frac = (x: number): number => x - Math.floor(x);
const smooth = (t: number): number => t * t * (3 - 2 * t);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const f1 = (v: number): string => (Math.round(v * 20) / 20).toString();
/** SVG rotate(a) 把本地 +Y 转到 (−sin a, cos a)：向量 (dx, dy) 对应的 rotate 角 */
export const svgAngleOf = (dx: number, dy: number): number => (Math.atan2(-dx, dy) * 180) / Math.PI;

export function gaitViewOf(facing: FacingDir): GaitView {
  return facing === 'left' || facing === 'right' ? 'side' : facing === 'up' ? 'back' : 'front';
}

/**
 * 步态周期相位 → 某只脚「步内」的局部相位（0 = 刚落地）。
 * 走 / 跑：b 脚在周期起点落地、a 脚在半个周期后落地；蹦跳：各自在自己那一步的 0.75 落地（周期的 0.375 / 0.875）。
 */
export function footCyclePhase(spec: GaitSpec, cyclePhase: number, limb: GaitLimb): number {
  const q = cyclePhase - spec.contactAt * 0.5 - (limb === 0 ? 0.5 : 0) + 1e-9;
  return q - Math.floor(q);
}

export interface FootOffset {
  /** 相对髋的前后位移（世界单位，正 = 向前） */
  readonly forward: number;
  /** 相对髋的抬脚高度（世界单位） */
  readonly lift: number;
}

/** 支撑脚线性后移（在世界里不动）；摆动脚从髋后摆到髋前，两端速度为零，并画一条抬脚弧线 */
export function footOffset(spec: GaitSpec, q: number): FootOffset {
  // 一个周期两步：支撑相里身体前进的距离
  const stanceDist = spec.stride * 2 * spec.stance;
  const ahead = stanceDist * spec.brake;
  if (q < spec.stance) return { forward: ahead - stanceDist * (q / spec.stance), lift: 0 };
  const t = (q - spec.stance) / (1 - spec.stance);
  return {
    forward: -(stanceDist - ahead) + stanceDist * (t - Math.sin(2 * Math.PI * t) / (2 * Math.PI)),
    lift: spec.lift * Math.pow(Math.max(0, Math.sin(Math.PI * t)), 0.75),
  };
}

/** 髋部相对静止位置的起伏（世界单位，正 = 抬高）：走 / 跑在支撑中段最高、落脚时最低；蹦跳为下蹲 → 腾空 → 缓冲 */
export function hipLiftOf(spec: GaitSpec, cyclePhase: number): number {
  if (spec.contactAt > 0) {
    const p = frac(cyclePhase * 2);
    if (p >= .15 && p < .75) {
      const t = (p-.15)/.6;
      return 4*spec.bob*t*(1-t);
    }
    return -spec.crouch * Math.sin(Math.PI * frac(p+.25)/.4);
  }
  return spec.bob * Math.sin(2 * Math.PI * frac(cyclePhase - spec.bobPeak + 0.25)) ** 2;
}

/** 脚掌相对地面的转角（度，SVG 方向：正 = 脚跟抬起 / 脚尖触地，负 = 脚尖翘起） */
export function footPitchOf(spec: GaitSpec, q: number): number {
  if (spec.heelUp <= 0) return 0;
  if (q < spec.stance) {
    const g = q / spec.stance;
    if (g < 1/6) return -spec.toeUp * (1 - g * 6);
    const push = spec.pushAt;
    return g > push ? spec.heelUp * smooth((g - push) / (1-push)) : 0;
  }
  const t = (q - spec.stance) / (1 - spec.stance);
  return spec.heelUp * (1 - t) ** 2 - spec.toeUp * t ** 3;
}

/** 这只脚在当前相位是否踩在地上（支撑相） */
export function footGrounded(spec: GaitSpec, q: number): boolean {
  return q < spec.stance;
}

/** 手臂的摆动驱动量 −1..1：与对侧那只脚的前后位置同步 */
export function armDriveOf(spec: GaitSpec, cyclePhase: number, limb: GaitLimb): number {
  return Math.cos(2*Math.PI*(cyclePhase-spec.contactAt/2-.04))*(limb===0 ? 1 : -1);
}

// ───────────────────── 腿：两段式解析 + 稳定节点的 transform ─────────────────────

export interface LegRigRest {
  /** 髋（画布坐标，静止） */
  readonly hipX: number;
  readonly hipY: number;
  /** 膝：小腿矩形的旋转中心 */
  readonly kneeX: number;
  readonly kneeY: number;
  /** 脚底（静止） */
  readonly soleX: number;
  readonly soleY: number;
}

export interface LimbTransforms {
  readonly thigh: string;
  readonly shin: string;
  readonly ankleTurn?: number;
  readonly ankleScale?: number;
  /** 沿静止小腿骨轴缩放的倍率，用于连续裤管的横向宽度补偿。 */
  readonly pantShinScale?: number;
  readonly foot: string;
  /** 当前帧髋部在 .rig-shin 局部坐标系中的位置：连续裤筒在 .rig-shin 内用一条 hip→knee→hem 折线画整腿 */
  readonly pantHipX: number;
  readonly pantHipY: number;
}

/** 脚尖 / 脚跟离脚底中心的距离（画布单位），脚掌绕它们转动 */
const TOE = 12;
const HEEL = 10;
/** 解析时给腿留的一点余量，避免完全绷直时的数值抖动 */
const REACH_SLACK = 0.35;
/** 支撑脚在髋正下方时，腿也不能完全绷直 */
const STANCE_SLACK = 0.8;

/**
 * 走这一步态时髋比静止低多少（画布单位）：落脚和蹬地时脚在髋前方 / 后方最远处，腿正好伸直够得着，
 * 不靠把脚往回收来凑（那会滑步）。正面的静止站姿腿是直的，迈步时髋必须先沉下去一点；
 * 侧面两脚略分开、膝本来就有点弯，几乎不用沉。
 */
export function hipDropOf(spec: GaitSpec, legLength: number, restHeight: number, pxPerUnit: number): number {
  const dist = spec.stride * 2 * spec.stance;
  const span = Math.min(dist * Math.max(spec.brake, 1 - spec.brake) * pxPerUnit, legLength * 0.9);
  return Math.max(0, restHeight - Math.sqrt(Math.max(0, (legLength-REACH_SLACK)**2-span**2)));
}

/** 只在偏离 1 时才输出：沿本地纵轴绕 (cx, cy) 缩放 */
function scaleYAbout(scale: number, cx: number, cy: number): string {
  if (Math.abs(scale - 1) < 0.004) return '';
  return ` translate(${f1(cx)} ${f1(cy)}) scale(1 ${scale.toFixed(3)}) translate(${f1(-cx)} ${f1(-cy)})`;
}

/**
 * 一条腿从静止姿态变换到步态相位 q 的 transform（按权重 w 渐变，w = 0 时全部为空串 = 静止）。
 * 大腿绕髋转动并随髋起伏，小腿绕膝转动，脚掌相对地面保持平稳；这里只算transform，不碰 DOM。
 */
/**
 * 正 / 背面腿解算参数（纯函数常量）。
 * 髋-踝纵向跨度 u（画布像素）由支撑线性过渡与摆动收腿包络闭式生成并 C¹ 限制在 [spanMinPx, spanMaxPx]：
 * 在 spanMinPx = 51.5、fY 偏离 0.5 不超过 0.007 时，骨段屏幕投影长比稳定在约 [66%, 106%]（严格 <110%、≥65%），
 * 支撑期膝横向偏移极小、双腿不外弓成蟹步。
 */
export interface FrontBackGaitParams {
  /** 支撑期髋-踝纵向跨度的中心（画布像素，< 静止腿长 78 表示支撑平均略屈） */
  readonly uStanceCenterPx: number;
  /** 支撑期髋-踝纵向跨度的半程变化量（画布像素，支撑期 u 在 center ± half 间线性过渡） */
  readonly stanceSpanHalfPx: number;
  /** 摆动期额外收腿抬脚深度（画布像素，乘 sin^1.5 摆动包络使摆动中点 u 下探形成抬脚弧，离地/落地两端归零） */
  readonly swingDipPx: number;
  /** 支撑脚法向离地 footLift（世界单位）相对 off.lift 的倍率（支撑期 off.lift = 0，支撑法向陷地恒为 0） */
  readonly liftGain: number;
  /** 半周期 6 个均匀三次 B 样条控制点（画布像素，u = frac(phase*2) 采样；front / back 共用保证同相同高）；skip 由 hipLiftOf 给出、不填 */
  readonly hipHalfKnotsPx?: readonly [number, number, number, number, number, number];
  /** 步迹横向基准（世界单位，左右腿镜像，正 = 向外、负 = 微内收使双脚落在髋下不外八） */
  readonly latBaseWorld: number;
  /** 支撑相横向微交替（世界单位，保证正背面 svx 非恒 0 且不横向甩脚） */
  readonly latStanceWorld: number;
  /** 膝沿髋-踝弦向行进方向的前顶比例（叠加在 0.5 上，小量值保证 fY 贴近 0.5） */
  readonly kneeChordFrac: number;
  /** 摆动期额外沿行进方向前顶比例（乘 sin² 钟形包络，两端导数为 0） */
  readonly kneeBowSwingFrac: number;
  /** 膝极小镜像横向提示基值（画布像素） */
  readonly kneeLatBasePx: number;
  /** 摆动期膝横向屈曲提示（画布像素，正 = 微外开、负 = 微内收，乘摆动钟形包络；支撑期为 0 保证支撑腿笔直） */
  readonly swingKneeFlexPx: number;
  /** 髋-踝屏幕纵向跨度下限（画布像素）：配合 fY 保证大腿与小腿投影长比均 ≥65% 且脚在膝下 */
  readonly spanMinPx: number;
  /** 髋-踝屏幕纵向跨度上限（画布像素）：配合 fY 保证大腿与小腿投影长比均 <110% */
  readonly spanMaxPx: number;
  /** 骨盆横向重心微摆幅（画布像素，按 sin(4π·phase) 半周期同相） */
  readonly swayPx: number;
}

export const FRONT_BACK_WALK_PARAMS: FrontBackGaitParams = {
  uStanceCenterPx: 67.5,
  stanceSpanHalfPx: 14.5,
  swingDipPx: 16,
  liftGain: 1.11,
  hipHalfKnotsPx: [-1.8, -0.4, 1.2, 1.2, -0.4, -1.8],
  latBaseWorld: -0.15,
  latStanceWorld: -0.12,
  kneeChordFrac: 0.003,
  kneeBowSwingFrac: 0.004,
  kneeLatBasePx: 0.2,
  swingKneeFlexPx: 2.5,
  spanMinPx: 51.5,
  spanMaxPx: 82,
  swayPx: 0.8,
};

export const FRONT_BACK_RUN_PARAMS: FrontBackGaitParams = {
  uStanceCenterPx: 68.5,
  stanceSpanHalfPx: 14.5,
  swingDipPx: 17,
  liftGain: 0.8,
  hipHalfKnotsPx: [-2.8, -1.2, 3.8, 3.8, -1.2, -2.8],
  latBaseWorld: -0.15,
  latStanceWorld: -0.12,
  kneeChordFrac: 0.003,
  kneeBowSwingFrac: 0.004,
  kneeLatBasePx: 0.2,
  swingKneeFlexPx: 3,
  spanMinPx: 51.5,
  spanMaxPx: 82,
  swayPx: 0.8,
};

/** 蹦跳专用正 / 背面参数：髋起伏直接取 hipLiftOf（保留蓄力下蹲与腾空弧线），不套 walk 参数 */
export const FRONT_BACK_SKIP_PARAMS: FrontBackGaitParams = {
  uStanceCenterPx: 72,
  stanceSpanHalfPx: 3,
  swingDipPx: 16,
  liftGain: 1.1,
  latBaseWorld: -0.15,
  latStanceWorld: -0.12,
  kneeChordFrac: 0.003,
  kneeBowSwingFrac: 0.004,
  kneeLatBasePx: 0.2,
  swingKneeFlexPx: 4,
  spanMinPx: 51.5,
  spanMaxPx: 82,
  swayPx: 0.6,
};

/** 正 / 背面步态参数选择：按 kind 选对应基准（skip 不落入 walk），可叠加局部覆盖 */
export function fbParamsFor(kind: GaitKind, params?: Partial<FrontBackGaitParams>): FrontBackGaitParams {
  const base = kind === 'run' ? FRONT_BACK_RUN_PARAMS : kind === 'skip' ? FRONT_BACK_SKIP_PARAMS : FRONT_BACK_WALK_PARAMS;
  return { ...base, ...params };
}

export interface FrontBackLegPose {
  readonly hipX: number;
  readonly hipY: number;
  readonly kneeX: number;
  readonly kneeY: number;
  readonly soleX: number;
  readonly soleY: number;
  readonly thighScale: number;
  readonly shinScale: number;
  readonly hipRise: number;
  /** 脚底相对支撑地面法向的高度（世界单位，支撑期恒为 0，摆动期 >= 0） */
  readonly footLift: number;
}

/** 均匀三次 B 样条半周期曲线（6 个控制点，u = frac(phase * 2) 采样，周期 0.5、C² 连续，左右步完全对称） */
function halfCycleSplinePx(knots: readonly [number, number, number, number, number, number], phase: number): number {
  const n = 6;
  const u = frac(phase * 2) * n;
  const i = Math.floor(u), t = u - i;
  const p0 = knots[(i - 1 + n) % n]!, p1 = knots[i % n]!, p2 = knots[(i + 1) % n]!, p3 = knots[(i + 2) % n]!;
  const b0 = ((1 - t) ** 3) / 6;
  const b1 = (3 * t ** 3 - 6 * t * t + 4) / 6;
  const b2 = (-3 * t ** 3 + 3 * t * t + 3 * t + 1) / 6;
  const b3 = (t ** 3) / 6;
  return b0 * p0 + b1 * p1 + b2 * p2 + b3 * p3;
}

/** 正 / 背面髋部屏幕升高（画布像素，正 = 高于静止站立位）：front / back 同一曲线（不读 view），半周期同相 */
function frontBackHipRisePx(p: FrontBackGaitParams, spec: GaitSpec, kind: GaitKind, phase: number, w: number, motionScale: number, pxPerUnit: number): number {
  if (kind === 'skip') return hipLiftOf(spec, phase) * pxPerUnit * w * motionScale;
  const knots = p.hipHalfKnotsPx;
  if (!knots) return 0;
  return halfCycleSplinePx(knots, phase) * w * motionScale;
}

/** 正 / 背面骨盆横向重心微摆（画布像素）：按全周期 phase 的二倍频（半周期同相），不用单腿相位 qn 防单腿调用双髋撕裂 */
function frontBackSwayPx(p: FrontBackGaitParams, phase: number, w: number, motionScale: number): number {
  return Math.sin(4 * Math.PI * frac(phase * 2)) * p.swayPx * w * motionScale;
}

/** C¹ 连续平滑最大值（quadratic smooth-max，过渡带宽 k，最大超出上界量 ≤ k/4） */
function smoothMaxC1(a: number, b: number, k: number): number {
  const h = Math.max(0, Math.min(1, 0.5 + (0.5 * (b - a)) / k));
  return a * (1 - h) + b * h + k * h * (1 - h);
}

/** C¹ 连续平滑最小值（quadratic smooth-min，与 smoothMaxC1 对称，最大低于下界量 ≤ k/4） */
function smoothMinC1(a: number, b: number, k: number): number {
  return -smoothMaxC1(-a, -b, k);
}

/** 正 / 背面单腿关节解算：纯函数、零 DOM。legTransforms 与 solveGaitFrame 共用同一关节坐标来源 */
export function frontBackLegPoseOf(
  r: LegRigRest,
  spec: GaitSpec,
  q: number,
  view: GaitView,
  w: number,
  motionScale: number,
  pxPerUnit: number,
  kind: GaitKind,
  params?: Partial<FrontBackGaitParams>,
  extra?: { phase?: number; limb?: GaitLimb },
): FrontBackLegPose {
  const p = fbParamsFor(kind, params);
  const limb: GaitLimb = extra?.limb ?? (r.soleX < 160 ? 0 : 1);
  const outSign = limb === 0 ? -1 : 1;
  const dirSign = view === 'front' ? 1 : -1;
  const qn = frac(q);
  const off = footOffset(spec, qn);
  // 全周期相位：优先取调用方给定 phase，否则由 q 与 limb 反推；横摆与髋曲线都读全周期 phase（不读 qn）
  const cyclePh = extra?.phase ?? frac(qn + (limb === 0 ? 0.5 : 0) + spec.contactAt * 0.5 - 1e-9);
  const hipRisePx = frontBackHipRisePx(p, spec, kind, cyclePh, w, motionScale, pxPerUnit);
  const swayPx = frontBackSwayPx(p, cyclePh, w, motionScale);

  let swingBell = 0, stanceU = 0;
  if (qn >= spec.stance) {
    swingBell = Math.sin(Math.PI * (qn - spec.stance) / (1 - spec.stance)) ** 2;
  } else {
    stanceU = qn / spec.stance;
  }
  const latPx = outSign * (p.latBaseWorld + p.latStanceWorld * Math.cos(2 * Math.PI * stanceU) * (qn < spec.stance ? 1 : 0)) * pxPerUnit * w * motionScale;

  const Hx = r.hipX + swayPx;
  const Hy = r.hipY - hipRisePx;
  // 踝横向与髋同带 swayPx，保证相对髋的横向偏移只含镜像步迹项（半周期镜像严格对称、无骨盆剪切）
  const Tx = r.soleX + swayPx + latPx;

  // 髋-踝纵向跨度 u(q)：支撑期在 uStanceCenterPx ± stanceSpanHalfPx 间线性过渡（支撑腿修长稳定），
  // 摆动期用 footOffset 同源 easing 从 uPush 回到 uTouch，并叠加两端斜率为 0 的收腿包络形成摆动中点抬脚低谷
  const uTouch = p.uStanceCenterPx + dirSign * p.stanceSpanHalfPx;
  const uPush = p.uStanceCenterPx - dirSign * p.stanceSpanHalfPx;
  let uTarget: number;
  if (qn < spec.stance) {
    uTarget = lerp(uTouch, uPush, qn / spec.stance);
  } else {
    const t = (qn - spec.stance) / (1 - spec.stance);
    const ease = t - Math.sin(2 * Math.PI * t) / (2 * Math.PI);
    uTarget = lerp(uPush, uTouch, ease) - p.swingDipPx * Math.sin(Math.PI * t) ** 1.5;
  }
  const uRest = r.soleY - r.hipY;
  const uRaw = uRest + (uTarget - uRest) * w * motionScale;
  // C¹ 平滑限制在 [spanMinPx, spanMaxPx]：k = 1 的二次平滑极值过冲 ≤ k/4 = 0.25，内缩 0.5 余量保证严格不越界
  const u = smoothMinC1(p.spanMaxPx - 0.5, smoothMaxC1(p.spanMinPx + 0.5, uRaw, 1), 1);
  const Ty = Hy + u;

  // 膝位置：髋踝连线按 fY 插值（fY 以 0.5 为中心沿行进方向微前顶），加亚像素级镜像横向提示；
  // fYTarget 由 sin² 包络构成处处 C¹，且参数保证 fY 落在 [0.48, 0.52] 内无需硬夹断
  const fY = 0.5 + dirSign * (p.kneeChordFrac + p.kneeBowSwingFrac * swingBell) * w;
  const Ky = lerp(Hy, Ty, fY);
  // 膝横向偏移只在摆动期叠加（支撑期 swingBell = 0 支撑腿笔直），同一时间仅一条腿在摆动，不构成双腿镜像外弓蟹步
  const latKneePx = (p.kneeLatBasePx + p.swingKneeFlexPx * swingBell) * w;
  const Kx = lerp(Hx, Tx, fY) + outSign * latKneePx;

  const l1 = Math.hypot(r.kneeX - r.hipX, r.kneeY - r.hipY) || 39;
  const l2 = Math.hypot(r.soleX - r.kneeX, r.soleY - r.kneeY) || 39;
  const thighScale = Math.hypot(Kx - Hx, Ky - Hy) / l1;
  const shinScale = Math.hypot(Tx - Kx, Ty - Ky) / l2;
  return { hipX: Hx, hipY: Hy, kneeX: Kx, kneeY: Ky, soleX: Tx, soleY: Ty, thighScale, shinScale, hipRise: hipRisePx, footLift: off.lift * p.liftGain * w * motionScale };
}

/** 沿静止骨轴缩放，再转至目标角度。侧面美术本身已经弯腿，直接沿画布 Y 缩放会把鞋与踝拉开。 */
function axialTransform(x: number, y: number, tx: number, ty: number, from: number, to: number, scale: number) {
  return `translate(${tx.toFixed(4)} ${ty.toFixed(4)}) rotate(${to.toFixed(5)}) scale(1 ${scale.toFixed(6)}) rotate(${(-from).toFixed(5)}) translate(${-x} ${-y})`;
}

/** 由精确关节坐标生成腿 / 小腿 transform 与 .rig-shin 局部髋点。踝点模式下，sole 坐标指踝关节。 */
export function limbTransformsFromPose(
  r: LegRigRest,
  pose: { hipX: number; hipY: number; kneeX: number; kneeY: number; soleX: number; soleY: number },
  footTurnDeg: number,
  side: boolean,
  pivot: 'sole' | 'ankle' = 'sole',
): LimbTransforms {
  const k0x = r.kneeX - r.hipX, k0y = r.kneeY - r.hipY;
  const s0x = r.soleX - r.kneeX, s0y = r.soleY - r.kneeY;
  const l1 = Math.hypot(k0x, k0y) || 1;
  const l2 = Math.hypot(s0x, s0y) || 1;
  const { hipX, hipY, kneeX, kneeY, soleX, soleY } = pose;
  const thighAngle = svgAngleOf(kneeX - hipX, kneeY - hipY) - svgAngleOf(k0x, k0y);
  const shinAngle = svgAngleOf(soleX - kneeX, soleY - kneeY) - svgAngleOf(s0x, s0y);
  const thighScale = Math.hypot(kneeX - hipX, kneeY - hipY) / l1;
  const shinScale = Math.hypot(soleX - kneeX, soleY - kneeY) / l2;
  if (pivot === 'ankle') {
    const a = svgAngleOf(k0x, k0y), b = svgAngleOf(s0x, s0y);
    const target = b + shinAngle;
    const scale = Math.max(1e-4, shinScale);
    // 将髋点和鞋都逆解回小腿局部空间。鞋掌保持原始尺寸，俯视鞋型由鞋面投影负责。
    const vx = hipX - kneeX, vy = hipY - kneeY;
    const cs = Math.cos(target * DEG), sn = Math.sin(target * DEG);
    const u = vx * cs + vy * sn, v = (vy * cs - vx * sn) / scale;
    return {
      thigh: axialTransform(r.hipX, r.hipY, hipX, hipY, a, a + thighAngle, thighScale),
      shin: axialTransform(r.kneeX, r.kneeY, kneeX, kneeY, b, target, scale),
      foot: axialTransform(r.soleX, r.soleY, r.soleX, r.soleY, target - (side ? footTurnDeg : 0), b, 1 / scale),
      pantShinScale: scale,
      pantHipX: r.kneeX + u * Math.cos(b * DEG) - v * Math.sin(b * DEG),
      pantHipY: r.kneeY + u * Math.sin(b * DEG) + v * Math.cos(b * DEG),
    };
  }
  const turn = (deg: number, cx: number, cy: number): string => {
    const v = (Math.round(deg * 10) / 10).toString();
    return v === '0' || v === '-0' ? '' : ` rotate(${v} ${f1(cx)} ${f1(cy)})`;
  };
  // 正 / 背面脚掌在 .rig-shin 内做轻微倾角补偿（不改变鞋底基准点位置），侧面沿用抵消小腿转角 + 落地 / 蹬地角
  const foot = side ? turn(footTurnDeg - shinAngle, r.soleX, r.soleY).trim() : turn(footTurnDeg * 0.25 - shinAngle, r.soleX, r.soleY).trim();
  // 精确反解 T_shin(pantLocal) = (hipX, hipY)：shin = T(knee-r.knee) ∘ R(shinAngle) ∘ Sy(shinScale)
  const sEmit = Math.abs(shinScale - 1) < 0.004 ? 1 : Number(shinScale.toFixed(3));
  const rad = (Math.round(shinAngle * 10) / 10) * DEG;
  const cs = Math.cos(rad), sn = Math.sin(rad);
  const vx = hipX - kneeX, vy = hipY - kneeY;
  // 逆旋转后：局部向量 = (ux, uy_scaled)，其中 uy 在 scaleY 里乘过 sEmit
  const ux = vx * cs + vy * sn;
  const uyScaled = -vx * sn + vy * cs;
  const pantHipX = r.kneeX + ux;
  const pantHipY = r.kneeY + uyScaled / sEmit;
  return {
    thigh: `translate(${f1(hipX - r.hipX)} ${f1(hipY - r.hipY)})` + turn(thighAngle, r.hipX, r.hipY) + scaleYAbout(thighScale, r.hipX, r.hipY),
    shin: `translate(${f1(kneeX - r.kneeX)} ${f1(kneeY - r.kneeY)})` + turn(shinAngle, r.kneeX, r.kneeY) + scaleYAbout(shinScale, r.kneeX, r.kneeY),
    ankleTurn: side ? footTurnDeg * DEG : 0,
    ankleScale: side ? 1 : 1,
    foot,
    pantHipX,
    pantHipY,
  };
}

export interface LegTransformExtra {
  readonly kind?: GaitKind;
  readonly phase?: number;
  readonly limb?: GaitLimb;
}

export function legTransforms(
  r: LegRigRest,
  spec: GaitSpec,
  q: number,
  hipLiftUnits: number,
  pxPerUnit: number,
  view: GaitView,
  w: number,
  motionScale = 1,
  pelvisRise?: number,
  extra?: LegTransformExtra,
): LimbTransforms {
  if (w <= 0.002) return { thigh: '', shin: '', foot: '', pantHipX: r.hipX, pantHipY: r.hipY };
  if (view !== 'side') {
    const kind = extra?.kind ?? 'walk';
    const pose = frontBackLegPoseOf(r, spec, q, view, w, motionScale, pxPerUnit, kind, undefined, {
      phase: extra?.phase,
      limb: extra?.limb,
    });
    const pitch = footPitchOf(spec, q) * w * motionScale;
    return limbTransformsFromPose(r, pose, pitch, false);
  }
  // 以下为侧视（view === 'side'）专用解算，保持原侧视公式数值不变
  const k0x = r.kneeX - r.hipX;
  const k0y = r.kneeY - r.hipY;
  const s0y = r.soleY - r.hipY;
  const l1 = Math.hypot(k0x, k0y);
  const l2 = Math.hypot(r.soleX - r.kneeX, r.soleY - r.kneeY);
  const drop = hipDropOf(spec, l1 + l2, s0y, pxPerUnit) * w;
  const grounded = footGrounded(spec, q);
  const off = footOffset(spec, q);
  const pitch = footPitchOf(spec, q) * w * motionScale;
  const fwd = off.forward * pxPerUnit * w;
  const liftPx = pelvisRise !== undefined ? drop + pelvisRise : grounded ? Math.min(hipLiftUnits * pxPerUnit * w, drop - STANCE_SLACK * w) : hipLiftUnits * pxPerUnit * w;
  let ax = fwd;
  let ay = s0y - off.lift * motionScale * pxPerUnit * w + liftPx - drop - (grounded ? 0 : Math.max(0,liftPx-drop));
  if (pitch !== 0) {
    const arm = pitch > 0 ? TOE : -HEEL;
    ax += arm - arm * Math.cos(pitch * DEG);
    ay -= arm * Math.sin(pitch * DEG);
  }
  const reach = l1 + l2 - REACH_SLACK;
  const shortest = Math.abs(l1 - l2) + 1;
  let d = Math.hypot(ax, ay);
  if (d > reach || d < shortest) {
    const k = (d > reach ? reach : shortest) / Math.max(d, 1e-6);
    ax *= k;
    ay *= k;
    d *= k;
  }
  const along = (l1 * l1 - l2 * l2 + d * d) / (2 * d);
  const bend = Math.sqrt(Math.max(0, l1 * l1 - along * along));
  const ux = ax / d;
  const uy = ay / d;
  const kx = lerp(k0x, along * ux + bend * uy, w);
  const ky = lerp(k0y, along * uy - bend * ux, w);
  const sx = lerp(r.soleX - r.hipX, ax, w);
  const sy = lerp(s0y, ay, w);
  const thighAngle = svgAngleOf(kx, ky) - svgAngleOf(k0x, k0y);
  const shinAngle = svgAngleOf(sx - kx, sy - ky) - svgAngleOf(r.soleX - r.hipX - k0x, r.soleY - r.kneeY);
  const thighScale = Math.hypot(kx, ky) / l1;
  const shinScale = Math.hypot(sx - kx, sy - ky) / l2;
  const kneeX = r.hipX + kx;
  const kneeY = r.hipY + drop - liftPx + ky;
  const turn = (deg: number, cx: number, cy: number): string => {
    const v = (Math.round(deg*10)/10).toString();
    return v === '0' || v === '-0' ? '' : ` rotate(${v} ${f1(cx)} ${f1(cy)})`;
  };
  const foot = turn(pitch - shinAngle, r.soleX, r.soleY).trim();
  const vx = r.hipX - kneeX;
  const vy = (r.hipY + drop - liftPx) - kneeY;
  const rad = shinAngle * DEG;
  const cs = Math.cos(rad);
  const sn = Math.sin(rad);
  const lhx = vx * cs + vy * sn;
  const lhy = -vx * sn + vy * cs;
  return {
    thigh: `translate(0 ${f1(drop - liftPx)})` + turn(thighAngle, r.hipX, r.hipY) + scaleYAbout(thighScale, r.hipX, r.hipY),
    shin: `translate(${f1(kneeX - r.kneeX)} ${f1(kneeY - r.kneeY)})` + turn(shinAngle, r.kneeX, r.kneeY) + scaleYAbout(shinScale, r.kneeX, r.kneeY),
    ankleTurn: (pitch - shinAngle) * DEG,
    ankleScale: 1,
    foot,
    pantHipX: r.kneeX + lhx,
    pantHipY: r.kneeY + lhy / Math.max(0.05, shinScale),
  };
}

/** 躯干（含头、手臂、手里拿的东西）随髋下沉与起伏，侧面前倾；腿不在这个组里 */
export function torsoTransform(hipRise: number, lean: number, view: GaitView, w: number, hipX = 160, hipY = 300): string {
  if (w <= 0.002) return '';
  const tilt = view === 'side' ? lean * w : 0;
  if (Math.abs(hipRise) < 0.05 && Math.abs(tilt) < 0.05) return '';
  return `translate(0 ${f1(-hipRise)})` + (tilt ? ` rotate(${f1(tilt)} ${f1(hipX)} ${f1(hipY)})` : '');
}

// ───────────────────── 手臂 ─────────────────────

export interface ArmRigRest {
  readonly body?:BodyType;
  readonly facing?:FacingDir;
  readonly rest?:ArmAngles;
  /** 视图转换前的静止关节 */
  readonly sx: number;
  readonly sy: number;
  readonly ex: number;
  readonly ey: number;
  readonly wx: number;
  readonly wy: number;
  /** 朝身体中线的水平方向：画布左 = +1，画布右 = −1（侧面不用） */
  readonly inward: 1 | -1;
}

export interface ArmRigPose {
  readonly solution:ArmSolution;
  readonly projection:ArmSolution['projection'];
  /** 手臂 path 的 d：肩 → 肘 → 腕，肘部一小段圆角 */
  readonly d: string;
  readonly ex: number;
  readonly ey: number;
  readonly wx: number;
  readonly wy: number;
  /** 上臂这次实际摆过的角度（度） */
  readonly swing: number;
  /** 手掌相对静止姿态转过的角度（度），叠加在静止的 rotate 上 */
  readonly turn: number;
}

function elbowRounded(sx: number, sy: number, ex: number, ey: number, wx: number, wy: number): string {
  const inLen = Math.hypot(ex - sx, ey - sy) || 1;
  const outLen = Math.hypot(wx - ex, wy - ey) || 1;
  const r = Math.min(5, inLen * 0.18, outLen * 0.18);
  return `M${f1(sx)} ${f1(sy)}L${f1(ex - ((ex - sx) / inLen) * r)} ${f1(ey - ((ey - sy) / inLen) * r)}Q${f1(ex)} ${f1(ey)} ${f1(ex + ((wx - ex) / outLen) * r)} ${f1(ey + ((wy - ey) / outLen) * r)}L${f1(wx)} ${f1(wy)}`;
}

/** 角度差折到 −180..180 */
export function angleDelta(from: number, to: number): number {
  let d = (to - from) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

/** 手掌的 rotate 角（与 renderHandArt 同一个公式）：本地 +Y 转到 (dirX, dirY) */
export function handAngleOf(dirX: number, dirY: number): number {
  return (Math.atan2(-dirX, dirY) * 180) / Math.PI;
}

/**
 * 手臂摆动：drive ∈ [−1, 1] 来自对侧的脚；swing 缩小摆幅（手里拿着东西时），
 * 屈肘角从静止值渐变到当前步态的值。turn 是手掌相对静止姿态的转角。
 */
export function armPoseOf(r: ArmRigRest, spec: GaitSpec, drive: number, view: GaitView, w: number, swing = 1, motionScale = 1, elbowDrive = drive, wristDrive = drive*.84, override?:Partial<ArmAngles>): ArmRigPose {
  const facing=r.facing??(view==='front'?'down':view==='back'?'up':'right');
  const side=(r.inward===1)===(facing==='down'||facing==='right')?'right':'left';
  const base=r.rest??REST;
  const carrying=Boolean(r.rest);
  const weight=w*motionScale*swing;
  // 平滑非对称肩摆钟摆（消除 drive=0 处的速度折角；步行由大臂整体带动小臂，小臂保持恒定自然微屈）
  const swingDeg=(spec.armSwing-spec.backSwing)*.5+(spec.armSwing+spec.backSwing)*.5*drive;
  const flex=lerp(spec.minFlex,spec.elbow,smooth((elbowDrive+1)/2));
  const forward=(1+elbowDrive)*.5;
  const run=smooth(Math.max(0,Math.min(1,(spec.minFlex-20)/38)));
  const skip=(1-run)*smooth(Math.max(0,Math.min(1,(spec.elbow-25)/33)));
  const walkBlend=Math.max(0,1-run-skip);
  const fb=view!=='side';
  // 正 / 背面步行按真实人体自然摆臂（side 保持原式逐位不变；携带物分支不读这几个量也不受影响）：
  // 后摆收在身侧（abduction ≤ 12.4°，不再大幅外张成翅膀压过前摆），前摆顺自然携物角微向身前内收，
  // 使正背面左右摆幅收敛到 ~13–14px、与对侧腿形成清晰交叉协调；纵向结合 2.5D 俯视投影保持反相且不拉伸臂长。
  const walkAbduction = fb ? 8.2 - 4.2 * drive : 15.5 - 8.5 * forward;
  // 步行时前臂沿自然携物角随前摆轻柔内收，轴向旋角恒定，手掌不会在前后摆之间翻面
  const walkYaw = fb ? 54 + 18 * drive : 18;
  const walkTwist = fb ? 52 : 22;
  const runSkipAbduction=fb?7+run*3+skip*2+1.9475-2.8787*forward-5.7011*drive+.0642*drive*drive:7+run*3+skip*2;
  const runSkipYaw=fb?2+(32*run+21*skip)*forward*(1.5-.5*forward)+.188-.376*forward-.7932*drive:2+(32*run+21*skip)*forward*(1.5-.5*forward);
  const runSkipTwist=(13+run*44+skip*25)*forward;
  const targetAbduction=walkBlend*walkAbduction+(1-walkBlend)*runSkipAbduction;
  const targetYaw=walkBlend*walkYaw+(1-walkBlend)*runSkipYaw;
  const targetTwist=walkBlend*walkTwist+(1-walkBlend)*runSkipTwist;
  const angles:ArmAngles=carrying?{
    swing:base.swing+swingDeg*weight,
    abduction:base.abduction+1.0*Math.abs(drive)*weight,
    flex:lerp(base.flex,Math.max(base.flex,flex),weight),
    yaw:base.yaw,
    twist:base.twist+3*drive*weight,
    wrist:base.wrist+(spec.wrist??1)*.4*wristDrive*weight,
    deviation:base.deviation,
    curl:base.curl,
  }:{
    swing:lerp(base.swing,swingDeg,weight),
    abduction:lerp(base.abduction,targetAbduction,weight),
    flex:lerp(base.flex,flex,weight),
    yaw:lerp(base.yaw,targetYaw,weight),
    twist:lerp(base.twist,targetTwist,weight),
    wrist:lerp(base.wrist,(spec.wrist??1)*wristDrive,weight),
    deviation:base.deviation,
    curl:lerp(base.curl,.24+run*.43+skip*.14,weight)
  };
  if(override) Object.assign(angles,override);
  const solution=projectArm(r.body??'girl',side,facing,angles);
  const {projection}=solution;
  const active=w||override;
  const depthElbowY=active&&!override?project25dArmDepthY(solution.elbow,view,weight,run):0;
  const depthWristY=active&&!override?project25dArmDepthY(solution.wrist,view,weight,run):0;
  const ex=active?r.sx+solution.ex:r.ex,ey=active?r.sy+solution.ey+depthElbowY:r.ey;
  const wx=active?r.sx+solution.wx:r.wx,wy=active?r.sy+solution.wy+depthWristY:r.wy;
  const turn=active?angleDelta(handAngleOf(r.wx-r.ex,r.wy-r.ey),projection.angle):0;
  return {solution,projection,d:elbowRounded(r.sx,r.sy,ex,ey,wx,wy),ex,ey,wx,wy,swing:swingDeg*weight,turn};
}

// ───────────────────── 一帧的全部变换 ─────────────────────

export interface GaitFrameInput {
  readonly spec?: GaitSpec;
  readonly kind: GaitKind;
  /** 0..1 */
  readonly phase: number;
  /** 0..1 */
  readonly blend: number;
  readonly facing: FacingDir;
  readonly pxPerUnit: number;
  readonly motionScale: number;
}

export interface GaitLegs {
  readonly a: LegRigRest;
  readonly b: LegRigRest;
}

export interface GaitFrame {
  readonly view: GaitView;
  readonly torso: string;
  /** a / b 两条腿 */
  readonly legs: readonly [LimbTransforms, LimbTransforms];
  /** 这一帧髋相对静止位置升高了多少（画布单位，负 = 下沉） */
  readonly hipRise: number;
}

/**
 * 解算一帧：两条腿 + 躯干（世界单位 → 画布单位的比例由调用方给出）。
 * 有脚踩在地上时髋最多升到「腿还留一点弯曲」的高度，支撑脚才不会因为腿绷直被拽着走。
 */
export function solveGaitFrame(input: GaitFrameInput, legs: GaitLegs): GaitFrame {
  const spec = input.spec ?? GAIT_SPECS[input.kind];
  const view = gaitViewOf(input.facing);
  const w = input.blend;
  const qa = footCyclePhase(spec, input.phase, 0);
  const qb = footCyclePhase(spec, input.phase, 1);
  if (view !== 'side') {
    const p = fbParamsFor(input.kind);
    const hipRisePx = frontBackHipRisePx(p, spec, input.kind, input.phase, w, input.motionScale, input.pxPerUnit);
    const swayCanvas = frontBackSwayPx(p, input.phase, w, input.motionScale);
    const torso = `translate(${f1(swayCanvas)} 0) ` + torsoTransform(hipRisePx, spec.lean, view, w * input.motionScale, legs.a.hipX, legs.a.hipY);
    return {
      view,
      torso: w > 0.002 ? torso : '',
      legs: [
        legTransforms(legs.a, spec, qa, hipLiftOf(spec, input.phase) * input.motionScale, input.pxPerUnit, view, w, input.motionScale, undefined, { kind: input.kind, phase: input.phase, limb: 0 }),
        legTransforms(legs.b, spec, qb, hipLiftOf(spec, input.phase) * input.motionScale, input.pxPerUnit, view, w, input.motionScale, undefined, { kind: input.kind, phase: input.phase, limb: 1 }),
      ],
      hipRise: hipRisePx,
    };
  }
  // 以下为侧视（view === 'side'）分支，保持原侧视解析与包络逻辑不变
  const px = input.pxPerUnit;
  const limit = (leg: LegRigRest, q: number) => {
    if (!footGrounded(spec,q)) return Infinity;
    const pitch = footPitchOf(spec,q)*input.motionScale*DEG;
    const pivot = pitch>0 ? TOE : -HEEL;
    const x = footOffset(spec,q).forward*px + pivot*(1-Math.cos(pitch));
    const reach = legLengthOf(leg)-REACH_SLACK;
    return Math.sqrt(Math.max(0,reach*reach-x*x)) + pivot*Math.sin(pitch) - (leg.soleY-leg.hipY);
  };
  const lift = hipLiftOf(spec, input.phase) * input.motionScale;
  const landing = Math.min(limit(legs.a, 0), limit(legs.b, 0), 0);
  let target: number;
  if (input.kind === 'walk') {
    // 侧视步行倒立摆髋曲线：在落脚缓冲（ph≈0.06）处最低，在支撑中后段（ph≈0.31）平滑抬升至近站高，
    // 消除长期深蹲并让后腿在蹬伸与离地过渡中保持自然膝关节略屈（约 20°–35°）。
    const arch = Math.pow(Math.abs(Math.sin(2 * Math.PI * frac(input.phase - 0.31 + 0.25))), 1.35);
    const peak = Math.min(1.8 * input.motionScale, landing + 18.5 * input.motionScale);
    const trough = Math.max(landing, landing * 0.75);
    target = trough + arch * (peak - trough);
  } else if (input.kind === 'run') {
    // 侧视跑步弹簧质心曲线：着地后顺滑过渡至中支撑缓冲（消除旧版着地后先上弹再下砸的双谷），再推伸腾空。
    const pHalf = frac(input.phase * 2);
    const floor = landing * 0.62;
    const peak = 2.6 * input.motionScale;
    const liftNorm = spec.bob ? lift / spec.bob : 0;
    target = pHalf < 0.32 ? lerp(landing, floor, smooth(pHalf / 0.32)) : floor + liftNorm * (peak - floor);
  } else {
    target = lift * px;
  }
  const bound = (leg: LegRigRest, q: number) => {
    if (q < spec.stance) return limit(leg, q);
    const t = (q - spec.stance) / (1 - spec.stance);
    const edge = t < 0.5 ? limit(leg, spec.stance - 1e-8) : limit(leg, 0);
    const mul = input.kind === 'walk' ? (t < 0.5 ? 5.5 : 4.0) : input.kind === 'run' ? (t < 0.5 ? 11 : 8.5) : 12;
    return lerp(edge, Math.max(target, 0), smooth(Math.min(1, Math.min(t, 1 - t) * mul)));
  };
  const rise = Math.min(target, bound(legs.a, qa), bound(legs.b, qb)) * w;
  const pitchBreath = spec.lean > 0
    ? Math.sin(4 * Math.PI * (input.phase - 0.14)) * (input.kind === 'walk' ? 0.9 : input.kind === 'run' ? 1.8 : 1.2)
    : 0;
  return {
    view,
    torso: torsoTransform(rise, spec.lean + pitchBreath, view, w * input.motionScale, legs.a.hipX, legs.a.hipY),
    legs: [
      legTransforms(legs.a, spec, qa, lift, px, view, w, input.motionScale, rise),
      legTransforms(legs.b, spec, qb, lift, px, view, w, input.motionScale, rise),
    ],
    hipRise: rise,
  };
}

const legLengthOf = (r: LegRigRest): number => Math.hypot(r.kneeX - r.hipX, r.kneeY - r.hipY) + Math.hypot(r.soleX - r.kneeX, r.soleY - r.kneeY);
