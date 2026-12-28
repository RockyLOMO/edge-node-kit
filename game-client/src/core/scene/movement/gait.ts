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
import { FRONT_BACK_SAGITTAL_SCALE, project25dArmDepthY } from './biomechanics';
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

/** 起步 / 停步时步态画面的渐变时长（毫秒） */
export const GAIT_BLEND_MS = 120;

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
    lift: spec.lift * Math.pow(Math.max(0, Math.sin(Math.PI * t)), 1.3),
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
/** 正 / 背面有界矢状迈步参数（世界单位 / 无量纲，画布位移经 pxPerUnit 换算） */
export interface FrontBackGaitParams {
  /** 支撑相地面前后行程在屏幕纵向的投影系数（接近地面屏幕斜率 kEff：walk 垂直 use25d ≈0.78、run/侧视 =1） */
  readonly depthGain: number;
  /** 支撑轨迹中点前后偏移（世界单位，正 = 沿朝向向前偏） */
  readonly sagBiasWorld: number;
  /** 摆动脚抬脚高度相对 off.lift 的倍率（支撑期 off.lift = 0，支撑脚法向离地高度恒为 0，不陷地） */
  readonly liftGain: number;
  /** 髋起伏均值（世界单位，正 = 髋高于静止站立位，负 = 髋下沉） */
  readonly hipMeanWorld: number;
  /** 髋起伏二倍频 / 四倍频谐波系数（世界单位；仅含 4π、8π 角频率，左右腿共享同一髋高且对 phase=1 周期闭合） */
  readonly hipCosWorld: number;
  readonly hipSinWorld: number;
  readonly hipC2World: number;
  readonly hipS2World: number;
  /** 可选均匀三次 B 样条髋曲线 knots（>=4 个，世界单位偏移，按周期相位 u = frac(phase)*n 采样）：非空时替代三角谐波 */
  readonly hipKnotsWorld?: readonly number[];
  /** 正 / 背面专用髋曲线 knots：地面透视轨迹 front/back 镜像相反，按视角标定髋起伏使髋踝屏幕间距保持在健康区间且不改动脚底 Ty（零滑步代价） */
  readonly hipKnotsFrontWorld?: readonly number[];
  readonly hipKnotsBackWorld?: readonly number[];
  /** 静止外摆偏移（世界单位，左右腿镜像向外，让双腿在正背面可读） */
  readonly latBaseWorld: number;
  /** 摆动中期额外外摆（世界单位） */
  readonly latSwingWorld: number;
  /** 支撑相横向轻微交替（世界单位，左右镜像，保证正背面 svx 不是恒 0） */
  readonly latStanceWorld: number;
  /** 鞋底锚点相对髋点的最小纵向间距（画布像素）：仅在鞋底逼近/越过髋线时平滑托底，防 leg_a 方向角翻转（D07） */
  readonly minSoleBelowHipPx: number;
  /** 上述下限的 C¹ 平滑过渡带宽（画布像素，窄带宽保证几乎不改支撑地面轨迹） */
  readonly floorSmoothPx: number;
  /** 膝沿髋-踝弦的基准位置（0.5 = 中点），叠加沿行走方向的前顶比例使膝朝行进方向偏置 */
  readonly kneeChordFrac: number;
  /** 摆动期额外沿行走方向的前顶比例（乘 sin² 摆动钟形包络，两端 C¹ 归零） */
  readonly kneeBowSwingFrac: number;
  /** 膝相对髋-踝连线的横向偏移基值（画布像素，左右镜像、小幅度，提供可见屈曲而不成横向侧踢） */
  readonly kneeLatBasePx: number;
  /** 摆动期额外横向偏移（画布像素，乘摆动钟形包络） */
  readonly kneeLatSwingPx: number;
  /** 髋-膝最小纵向间距参考（画布像素） */
  readonly kneeMinThighDropPx: number;
  /** 膝-踝最小纵向间距参考（画布像素）：保证脚始终在膝下方，不向侧上方折叠 */
  readonly kneeMinShinDropPx: number;
}

export const FRONT_BACK_WALK_PARAMS: FrontBackGaitParams = {
  depthGain: 0.6986,
  sagBiasWorld: 0.8148,
  liftGain: 1.1106,
  hipMeanWorld: 0,
  hipCosWorld: 0,
  hipSinWorld: 0,
  hipC2World: 0,
  hipS2World: 0,
  latBaseWorld: 0.3,
  latSwingWorld: 0,
  latStanceWorld: -0.1433,
  minSoleBelowHipPx: 4,
  floorSmoothPx: 1,
  hipKnotsFrontWorld: [-3.953, 0.0417, 1.8163, 1.2936, -2.5716, -4.5923, -3.953, 0.0417, 1.8163, 1.2936, -2.5716, -4.5923],
  hipKnotsBackWorld: [2.0521, -1.4826, -2.8571, -1.3746, 2.1435, 3.3311, 2.0521, -1.4826, -2.8571, -1.3746, 2.1435, 3.3311],
  kneeChordFrac: 0.025,
  kneeBowSwingFrac: 0.1,
  kneeLatBasePx: 4.5,
  kneeLatSwingPx: 5,
  kneeMinThighDropPx: 12,
  kneeMinShinDropPx: 15,
};

export const FRONT_BACK_RUN_PARAMS: FrontBackGaitParams = {
  depthGain: 0.87956,
  sagBiasWorld: -0.19822,
  liftGain: 0.8,
  hipMeanWorld: 0,
  hipCosWorld: 0,
  hipSinWorld: 0,
  hipC2World: 0,
  hipS2World: 0,
  latBaseWorld: 0.3,
  latSwingWorld: 0,
  latStanceWorld: 0.1382,
  minSoleBelowHipPx: 4,
  floorSmoothPx: 1,
  hipKnotsFrontWorld: [-0.19, 0.3129, -0.4489, 1.0562, 3.4199, 2.5465, -0.19, 0.3129, -0.4489, 1.0562, 3.4199, 2.5465],
  hipKnotsBackWorld: [2.6677, -0.0128, -0.6713, -0.0206, -0.1404, 2.4956, 2.6677, -0.0128, -0.6713, -0.0206, -0.1404, 2.4956],
  kneeChordFrac: 0.025,
  kneeBowSwingFrac: 0.1,
  kneeLatBasePx: 4.5,
  kneeLatSwingPx: 5,
  kneeMinThighDropPx: 12,
  kneeMinShinDropPx: 15,
};

/** 正 / 背面步态参数选择：纯函数、确定性常量，不读任何全局环境状态 */
export function fbParamsFor(kind: GaitKind, params?: Partial<FrontBackGaitParams>): FrontBackGaitParams {
  return { ...(kind === 'run' ? FRONT_BACK_RUN_PARAMS : FRONT_BACK_WALK_PARAMS), ...params };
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
  /** 脚底相对支撑地面法向的高度（世界单位，支撑期恒为 0，摆动期 >= 0；与矢状地面投影分离） */
  readonly footLift: number;
}

/** 正 / 背面髋部相对静止站立位的升高（画布单位，正 = 升高，负 = 下沉）；视角髋曲线按半周期对称标定，左右腿共用同一髋高且左右步等高不跛行 */
function frontBackHipRisePx(p: FrontBackGaitParams, view: GaitView, phaseForHip: number, w: number, motionScale: number, pxPerUnit: number): number {
  // 只含 4π 整数倍角频率（B 样条 knots 由 0.5 周期对称序列给出）：左右腿共用同一髋高且对 phase 周期闭合
  const viewKnots = view === 'front' ? p.hipKnotsFrontWorld : view === 'back' ? p.hipKnotsBackWorld : undefined;
  const knots = viewKnots && viewKnots.length >= 4 ? viewKnots : p.hipKnotsWorld;
  let world: number;
  if (knots && knots.length >= 4) {
    const k = knots, n = k.length;
    const u = (((phaseForHip % 1) + 1) % 1) * n;
    const i = Math.floor(u), t = u - i;
    const p0 = k[(i - 1 + n) % n]!, p1 = k[i % n]!, p2 = k[(i + 1) % n]!, p3 = k[(i + 2) % n]!;
    // 均匀三次 B 样条基函数（C² 连续、凸组合不 overshoot）
    const b0 = ((1 - t) ** 3) / 6;
    const b1 = (3 * t ** 3 - 6 * t * t + 4) / 6;
    const b2 = (-3 * t ** 3 + 3 * t * t + 3 * t + 1) / 6;
    const b3 = (t ** 3) / 6;
    world = p.hipMeanWorld + b0 * p0 + b1 * p1 + b2 * p2 + b3 * p3;
  } else {
    const a = 4 * Math.PI * phaseForHip;
    world = p.hipMeanWorld + p.hipCosWorld * Math.cos(a) + p.hipSinWorld * Math.sin(a) + p.hipC2World * Math.cos(2 * a) + p.hipS2World * Math.sin(2 * a);
  }
  return world * pxPerUnit * w * motionScale;
}

/** 正 / 背面鞋底目标点画布 Y（相对静止脚底 = sagittal − lift，地面轨迹项与抬脚项分离） */
function frontBackSoleTargetY(p: FrontBackGaitParams, spec: GaitSpec, qn: number, view: GaitView, w: number, motionScale: number, pxPerUnit: number, soleRestY: number): number {
  const dirSign = view === 'front' ? 1 : -1;
  const off = footOffset(spec, qn);
  const sagittalPx = dirSign * (off.forward * p.depthGain + p.sagBiasWorld) * pxPerUnit * w * motionScale;
  const liftPx = off.lift * pxPerUnit * p.liftGain * w * motionScale;
  return soleRestY + sagittalPx - liftPx;
}

/** 鞋底锚点 S 相对髋 H 的最小纵向落差（画布像素）：保证 leg 方向角 atan2(dx, dy) 的 dy 恒为正且有下界 */

/** C¹ 连续平滑最大值（quadratic smooth-max，过渡带宽 k）：避免硬 max 折角引起相邻相位角速度尖峰 */
function smoothMaxC1(a: number, b: number, k: number): number {
  const h = Math.max(0, Math.min(1, 0.5 + (0.5 * (b - a)) / k));
  return a * (1 - h) + b * h + k * h * (1 - h);
}

/** C¹ 连续平滑最小值（quadratic smooth-min，与 smoothMaxC1 对称） */
function smoothMinC1(a: number, b: number, k: number): number {
  return -smoothMaxC1(-a, -b, k);
}

/** 正 / 背面单腿关节解算：纯函数，零 DOM。legTransforms 与 solveGaitFrame 共用同一组关节坐标，保证矩阵与关节一致 */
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
  extra?: { phase?: number; limb?: GaitLimb; swayX?: number; hipRisePx?: number },
): FrontBackLegPose {
  const p = fbParamsFor(kind, params);
  const limb: GaitLimb = extra?.limb ?? (r.soleX < 160 ? 0 : 1);
  const outSign = limb === 0 ? -1 : 1; // 画布左 a 向外为负 x，画布右 b 向外为正 x
  const dirSign = view === 'front' ? 1 : -1; // 向前迈步在屏幕纵向的符号：front 向前更近镜头（屏幕下方），back 向前更远（屏幕上方）
  const qn = ((q % 1) + 1) % 1;
  const off = footOffset(spec, qn);
  // 由单腿相位 q 精确反推全周期相位（footCyclePhase 的逆），保证任意髋曲线在单腿入口与 solveGaitFrame 一致
  const cyclePh = extra?.phase ?? (((qn + (limb === 0 ? 0.5 : 0) + spec.contactAt * 0.5 - 1e-9) % 1) + 1) % 1;
  const hipRisePx = extra?.hipRisePx !== undefined ? extra.hipRisePx : frontBackHipRisePx(p, view, cyclePh, w, motionScale, pxPerUnit);
  const swayPx = extra?.swayX ?? (Math.sin(2 * Math.PI * qn) * (spec.sway ?? 1.4) * w * motionScale);

  let swingBell = 0, stanceU = 0;
  if (qn >= spec.stance) {
    const t = (qn - spec.stance) / (1 - spec.stance);
    swingBell = Math.sin(Math.PI * t) ** 2;
  } else {
    stanceU = qn / spec.stance;
  }
  const latPx = outSign * (p.latBaseWorld + p.latSwingWorld * swingBell + p.latStanceWorld * Math.cos(2 * Math.PI * stanceU) * (qn < spec.stance ? 1 : 0)) * pxPerUnit * w * motionScale;

  const Hx = r.hipX + swayPx;
  const Hy = r.hipY - hipRisePx;
  const Tx = r.soleX + latPx;
  const TyRaw = frontBackSoleTargetY(p, spec, qn, view, w, motionScale, pxPerUnit, r.soleY);
  const Ty = smoothMaxC1(TyRaw, Hy + p.minSoleBelowHipPx, p.floorSmoothPx);
  const k0x = r.kneeX - r.hipX, k0y = r.kneeY - r.hipY;
  const s0x = r.soleX - r.kneeX, s0y = r.soleY - r.kneeY;
  const l1 = Math.hypot(k0x, k0y) || 39;
  const l2 = Math.hypot(s0x, s0y) || 39;

  // 正 / 背面膝关节朝向：前后迈步在屏幕上的膝部屈曲主要沿行走方向（dirSign 纵向）表达，而非垂直于弦的横向外顶。
  // 弦向比例 fY 以 0.5 为中心沿 dirSign 前顶（down 膝偏下、up 膝偏上），C¹ 限制在 [0.38, 0.62] 避免单段压瘪；
  // 再用 C¹ smoothMin/smoothMax 保证膝在髋下方、脚在膝下方（最小落差经 dropScale 收缩，小弦长窗口也不倒置）；
  // 横向只保留小幅度镜像偏移，骨段屏幕投影长比 thighScale / shinScale 按透视自然缩短或伸长。
  const spanY = Math.max(1, Ty - Hy);
  const needDrop = p.kneeMinThighDropPx + p.kneeMinShinDropPx;
  const dropScale = smoothMinC1(1, spanY / (needDrop + 4), 1.5);
  const lo = Hy + p.kneeMinThighDropPx * dropScale;
  const hi = Ty - p.kneeMinShinDropPx * dropScale;
  const fYTarget = 0.5 + dirSign * (p.kneeChordFrac + p.kneeBowSwingFrac * swingBell) * w;
  const fYRaw = smoothMinC1(0.62, smoothMaxC1(0.38, fYTarget, 0.02), 0.02);
  const Ky = smoothMinC1(smoothMaxC1(Hy + fYRaw * spanY, lo, 1.5), hi, 1.5);
  const fY = spanY > 1e-6 ? (Ky - Hy) / spanY : 0.5;
  const latKneePx = (p.kneeLatBasePx + p.kneeLatSwingPx * swingBell) * w;
  const Kx = lerp(Hx, Tx, fY) + outSign * latKneePx;
  const Sx = Tx, Sy = Ty;

  // 与 legTransforms 的 transform 写法严格互逆的骨段缩放（局部 Y 缩放后旋转，k0x=s0x=0 时投影长比精确等于 scale）
  const thighScale = Math.hypot(Kx - Hx, Ky - Hy) / l1;
  const shinScale = Math.hypot(Sx - Kx, Sy - Ky) / l2;
  return { hipX: Hx, hipY: Hy, kneeX: Kx, kneeY: Ky, soleX: Sx, soleY: Sy, thighScale, shinScale, hipRise: hipRisePx, footLift: off.lift * p.liftGain * w * motionScale };
}

/** 由精确关节坐标生成腿 / 小腿 transform 与 .rig-shin 局部髋点（保证 T_thigh(hip)=H、T_thigh(knee)=K、T_shin(knee)=K、T_shin(sole)=S、T_shin(pantHip)=H） */
function limbTransformsFromPose(
  r: LegRigRest,
  pose: { hipX: number; hipY: number; kneeX: number; kneeY: number; soleX: number; soleY: number },
  footTurnDeg: number,
  side: boolean,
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
  readonly swayX?: number;
  readonly hipRisePx?: number;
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
  depthProjection = 0,
  depthPxPerUnit = pxPerUnit,
  extra?: LegTransformExtra,
): LimbTransforms {
  if (w <= 0.002) return { thigh: '', shin: '', foot: '', pantHipX: r.hipX, pantHipY: r.hipY };
  if (view !== 'side') {
    const kind = extra?.kind ?? 'walk';
    const pose = frontBackLegPoseOf(r, spec, q, view, w, motionScale, pxPerUnit, kind, undefined, {
      phase: extra?.phase,
      limb: extra?.limb,
      swayX: extra?.swayX,
      hipRisePx: pelvisRise ?? extra?.hipRisePx,
    });
    const pitch = footPitchOf(spec, q) * w * motionScale;
    return limbTransformsFromPose(r, pose, pitch, false);
  }
  const k0x = r.kneeX - r.hipX;
  const k0y = r.kneeY - r.hipY;
  const s0y = r.soleY - r.hipY;
  const l1 = Math.hypot(k0x, k0y);
  const l2 = Math.hypot(r.soleX - r.kneeX, r.soleY - r.kneeY);
  const side = view === 'side';
  const drop = hipDropOf(spec, l1 + l2, s0y, pxPerUnit) * w;
  const grounded = footGrounded(spec, q);
  const off = footOffset(spec, q);
  const pitch = footPitchOf(spec, q) * w * motionScale;
  // 矢状面目标（以「起伏后的髋」为原点，x = 向前，y = 向下）：地面固定，髋抬高时目标相对髋下移，摆动再抬起
  const fwd = off.forward * pxPerUnit * w;
  // 正 / 背面的 2.5D 景深投影：在矢状面解算之后，按膝、脚各自的前后位移叠成屏幕纵向位移（迈向镜头的脚下沉、后撤的上收）。
  // 不并入矢状面目标，否则会被腿长够不着时的直线收回吃掉大半。
  const depthK = side || !depthProjection ? 0 : (view === 'front' ? 1 : -1) * depthProjection * motionScale * w * (depthPxPerUnit / pxPerUnit);
  // 有脚踩在地上时髋最多升到「腿还留一点弯曲」的高度，支撑脚不会因为腿绷直被拽着走
  const liftPx = pelvisRise !== undefined ? drop + pelvisRise : grounded ? Math.min(hipLiftUnits * pxPerUnit * w, drop - STANCE_SLACK * w) : hipLiftUnits * pxPerUnit * w;
  // 髋此刻在静止位置下方 drop − liftPx：支撑脚的目标钉在地面（相对髋要补回这一段），摆动脚的目标跟着髋走
  let ax = fwd;
  let ay = s0y - off.lift * motionScale * pxPerUnit * w + liftPx - drop - (grounded ? 0 : Math.max(0,liftPx-drop));
  if (pitch !== 0) {
    // 脚掌绕脚尖（脚跟抬起）或脚跟（脚尖翘起）转动后，脚底原点的新位置
    const arm = pitch > 0 ? TOE : -HEEL;
    ax += arm - arm * Math.cos(pitch * DEG);
    ay -= arm * Math.sin(pitch * DEG);
  }
  // 两段解析：膝只向前弯；够不着时沿直线收回（脚掌转角已经补上了蹬地时的长度）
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
  // 与静止姿态按权重插值（静止的腿不一定是一条直线，例如侧面两脚略分开）；正 / 背面再叠上各自的景深纵向位移
  const kx = lerp(k0x, along * ux + bend * uy, w);
  const ky = lerp(k0y, along * uy - bend * ux, w) + kx * depthK;
  const sx = lerp(r.soleX - r.hipX, ax, w);
  // 景深位移不把脚收到膝盖上：小腿至少留住 45% 的长度（侧面没有景深位移，保持原样）
  const sy = depthK ? Math.max(lerp(s0y, ay, w) + sx * depthK, ky + l2 * 0.45) : lerp(s0y, ay, w);
  // 投影：侧面 x 跟着前后位移；正 / 背面左右位置不变，膝向前弯只表现为大腿变短、膝抬高
  const kvx = side ? kx : 0;
  const k0vx = side ? k0x : 0;
  const svx = side ? sx : 0;
  const s0vx = side ? r.soleX - r.hipX : 0;
  const thighAngle = svgAngleOf(kvx, ky) - svgAngleOf(k0vx, k0y);
  const shinAngle = svgAngleOf(svx - kvx, sy - ky) - svgAngleOf(s0vx - k0vx, r.soleY - r.kneeY);
  const thighScale = Math.hypot(kvx, ky) / l1;
  const shinScale = Math.hypot(svx - kvx, sy - ky) / l2;
  const kneeX = side ? r.hipX + kx : r.kneeX;
  const kneeY = r.hipY + drop - liftPx + ky;
  // 转角不到 0.05° 就不写（正 / 背面的腿只伸缩，不转）
  const turn = (deg: number, cx: number, cy: number): string => {
    const v = (Math.round(deg*10)/10).toString();
    return v === '0' || v === '-0' ? '' : ` rotate(${v} ${f1(cx)} ${f1(cy)})`;
  };
  // 脚掌保持平稳：侧面抵消小腿的转动并加上落地 / 蹬地的转角；正 / 背面脚尖翘起 / 脚跟离地只是前后方向的缩短
  const foot = side
    ? turn(pitch - shinAngle, r.soleX, r.soleY).trim()
    : scaleYAbout(Math.cos(pitch * DEG) / Math.max(.01,shinScale),r.soleX,r.soleY).trim();
  // 把画布里的「膝 → 当前髋」向量逆变换回 .rig-shin 局部坐标（shin = T * R(shinAngle) * Sy(shinScale)），
  // 使连续裤筒在 .rig-shin 局部画 hip→knee→hem 折线时，髋点精确落在真实髋位、膝点精确落在真实膝位。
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
    ankleTurn:side?(pitch-shinAngle)*DEG:0,
    ankleScale:side?1:Math.cos(pitch*DEG)/Math.max(.01,shinScale),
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
  // 75 号 P1：正 / 背面横向外摆随相位变化（side 保持原式逐位不变；携带物分支不读这几个量也不受影响）。
  // 外展角随摆臂相位适度外展 / 内收，使正背面手腕横向总摆幅由约 10px 提升到走 ~22px、跑 ~30px（侧向约 38 / 45px 的 ~58–66%），
  // 左右臂时序反相由镜像对称 + 半周期相位差自动保持；纵向仍由肩摆与 2.5D 景深叠加，两臂腕部纵向保持反相（Pearson < −0.88），且不增大步进角速度。
  const walkAbduction=fb?20.9864-10.5851*forward-4.3075*drive-1.5324*drive*drive:15.5-8.5*forward;
  // 步行时小臂相对大臂的姿态基本固定：肘的屈伸轴和轴向旋转不随摆动大幅变化，大臂带动小臂整体摆，手掌不会在前后摆之间翻面
  const walkYaw=fb?17.8258+.3483*forward+.5633*drive:18;
  const walkTwist=22;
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
  /**
   * 正 / 背面 2.5D 景深投影系数（默认 0 = 纯正交几何，实景 rig 传入 FRONT_BACK_FOOT_DEPTH_SIN）。
   * 大于 0 时正 / 背面的矢状面按 FRONT_BACK_SAGITTAL_SCALE 折算前后位移，其余以屏幕纵向位移补在解算之后。
   */
  readonly depthProjection?: number;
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
  // Intersect both legs' reach before solving either knee. Swing feet clear the ground
  // even when the pelvis has to sink at double support.
  const depth = input.depthProjection ?? 0;
  // 正 / 背面带景深投影时，矢状面只按 FRONT_BACK_SAGITTAL_SCALE 折算前后位移（髋不必为了够到前方的脚大幅下沉）
  const px = view === 'side' || !depth ? input.pxPerUnit : input.pxPerUnit * FRONT_BACK_SAGITTAL_SCALE;
  const limit = (leg: LegRigRest, q: number) => {
    if (!footGrounded(spec,q)) return Infinity;
    const pitch = footPitchOf(spec,q)*input.motionScale*DEG;
    const pivot = pitch>0 ? TOE : -HEEL;
    const x = footOffset(spec,q).forward*px + pivot*(1-Math.cos(pitch));
    const reach = legLengthOf(leg)-REACH_SLACK;
    return Math.sqrt(Math.max(0,reach*reach-x*x)) + pivot*Math.sin(pitch) - (leg.soleY-leg.hipY);
  };
  const lift = hipLiftOf(spec,input.phase)*input.motionScale;
  // Begin lowering the pelvis before double support. A hard reach clamp alone produces
  // a sharp down-up pulse on every heel strike, especially on short legs.
  const landing = Math.min(limit(legs.a,0),limit(legs.b,0),0);
  const target = input.kind==='walk' ? landing + lift*px :
    input.kind==='run' ? landing + (spec.bob ? lift/spec.bob : 0)*(3*input.motionScale-landing) : lift*px;
  // Anticipate the next landing so the hips never snap down on contact.
  const bound = (leg: LegRigRest, q: number) => {
    if (q<spec.stance) return limit(leg,q);
    const t = (q-spec.stance)/(1-spec.stance);
    const edge = t<.5 ? limit(leg,spec.stance-1e-8) : limit(leg,0);
    return lerp(edge,Math.max(target,0),smooth(Math.min(1,Math.min(t,1-t)*(input.kind==='walk'?6:12))));
  };
  const rise = Math.min(target,bound(legs.a,qa),bound(legs.b,qb))*w;
  const pitchBreath = view === 'side' && spec.lean > 0
    ? Math.sin(4 * Math.PI * (input.phase - 0.14)) * (input.kind === 'walk' ? 0.9 : input.kind === 'run' ? 1.8 : 1.2)
    : 0;
  if (view !== 'side') {
    const p = fbParamsFor(input.kind);
    const hipRisePx = frontBackHipRisePx(p, view, input.phase, w, input.motionScale, input.pxPerUnit);
    const swayCanvas = Math.sin(input.phase * 2 * Math.PI) * w * input.motionScale * (spec.sway ?? 1.4);
    const riseCanvas = hipRisePx;
    const torso = `translate(${f1(swayCanvas)} 0) ` + torsoTransform(riseCanvas, spec.lean, view, w * input.motionScale, legs.a.hipX, legs.a.hipY);
    return {
      view,
      torso: w > 0.002 ? torso : '',
      legs: [
        legTransforms(legs.a, spec, qa, lift, input.pxPerUnit, view, w, input.motionScale, riseCanvas, depth, input.pxPerUnit, { kind: input.kind, phase: input.phase, limb: 0, swayX: swayCanvas, hipRisePx: riseCanvas }),
        legTransforms(legs.b, spec, qb, lift, input.pxPerUnit, view, w, input.motionScale, riseCanvas, depth, input.pxPerUnit, { kind: input.kind, phase: input.phase, limb: 1, swayX: swayCanvas, hipRisePx: riseCanvas }),
      ],
      hipRise: riseCanvas,
    };
  }
  return {
    view,
    torso: (view==='side' ? '' : `translate(${f1(Math.sin(input.phase*2*Math.PI)*w*input.motionScale*(spec.sway??1.4))} 0) `) + torsoTransform(rise, spec.lean + pitchBreath, view, w * input.motionScale, legs.a.hipX, legs.a.hipY),
    legs: [
      legTransforms(legs.a, spec, qa, lift, px, view, w, input.motionScale, rise, depth, input.pxPerUnit),
      legTransforms(legs.b, spec, qb, lift, px, view, w, input.motionScale, rise, depth, input.pxPerUnit),
    ],
    hipRise: rise,
  };
}

const legLengthOf = (r: LegRigRest): number => Math.hypot(r.kneeX - r.hipX, r.kneeY - r.hipY) + Math.hypot(r.soleX - r.kneeX, r.soleY - r.kneeY);
