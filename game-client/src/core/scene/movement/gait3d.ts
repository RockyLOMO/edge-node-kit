/**
 * Pixi 2.5D 阶段一：纯 3D 数学步态层（零 DOM、零外部运行时依赖、不 import `ui/` 或 `renderers/`）。
 *
 * 契约：
 * - 消费 `ActorMotionController` 的 `phase` / `blend` / `kind` / `spec` / `facing`（以及可选 `previousKind` / `transition`），
 *   不自行推进相位、不另开世界帧循环；`motionOn()` 由 `ui/` 调用方换算成 `motionScale` 参数传入。
 * - 局部 3D 坐标 `(u, v, w)`：`u` 沿人物解剖右横向，`v` 为离地高度（地面 `v = 0`），`w` 为面朝的前进方向；
 *   长度单位为 3D 骨架像素单位（静止髋投影 y = 300、鞋底接触点投影 y = 378，与角色 2D 画布 `(160, 378)` 脚底锚点一致）。
 * - 支撑脚采用地面锁定轨迹：支撑相内鞋底局部 `w = ahead - (spanPx/stance)·q` 的斜率与根步内行程 `q·tTravelPx`
 *   （`tTravelPx = spanPx/stance`，全周期根行程取 `profile.distance`）严格抵消，`v = 0`、横向 `u` 恒定（不随 blend/motionScale 缩放），
 *   配合固定骨长 L1/L2 的 3D 两段解析 IK 使支撑脚世界漂移趋近 0（实测 <0.01u，目标 <0.05u）；
 *   骨盆高度由支撑腿膝角下界（smax）与可达/膝角上界（smin）包络区间插值求得，保证支撑 IK 不夹紧、walk 膝内角稳在 166°–172°。
 * - 手臂复用 `gait.ts` `armPoseOf` 驱动与 `upperLimb.ts` `projectArm` 固定骨长正交 FK（`BONES`），run 屈肘稳定在 85°–100°；
 *   解剖右 = `armDriveOf` 下标 0、解剖左 = 1，L↔R 交换并错开半周期（Δphase = 0.5）在任意 `blend` 下严格镜像对称，骨长比恒定。
 *   （与 2D 画面槽位 a/b 的半周期差由 ActorGaitState 适配层 `gait3DInputFromState` 在 up/left 平移 0.5 相位消除。）
 * - 四向与斜向共用同一 3D 模型：按 heading `ψ` 旋转后用正交 3/4 俯斜投影输出画布 `(x, y)` 与镜头深度 `z`（越大越靠近镜头）。
 */
import {
  GAIT_SPECS,
  armDriveOf,
  armPoseOf,
  footCyclePhase,
  footGrounded,
  gaitViewOf,
  svgAngleOf,
  type GaitKind,
  type GaitSpec,
} from './gait';
import { REST } from './upperLimb';
import type { ActorGaitState } from './actorMotion';
import type { BodyType, FacingDir } from '../../types';

/** 角色画布脚底地面锚点 y（与 character.ts / motionLab.ts 一致） */
export const GAIT3D_GROUND_Y = 378;
/** 角色画布水平中心 x */
export const GAIT3D_CENTER_X = 160;
/** 正交 3/4 俯斜投影俯角 α（度，30° 让前后地面步幅与摆臂纵深在屏幕上清晰可读） */
export const GAIT3D_TILT_DEG = 30;
/** 默认 1 骨架像素对应的世界单位 u（与 motionLab `worldPerCanvas = 0.265` 一致） */
export const GAIT3D_WORLD_PER_PX = 0.265;

const DEG = Math.PI / 180;
const COS_TILT = Math.cos(GAIT3D_TILT_DEG * DEG);
const SIN_TILT = Math.sin(GAIT3D_TILT_DEG * DEG);
/** 屏幕 y 上的地面纵深投影系数：对 zCam 乘压缩比，使正背面支撑脚不沉出地面线/悬在半空，摆脚抬升 v 仍清晰可读 */
const SIN_TILT_Y = SIN_TILT * 0.3;

/** 静止髋高（3D 单位）：使正交投影下髋点屏幕 y 恰为 300 */
export const GAIT3D_HIP_REST_V = (GAIT3D_GROUND_Y - 300) / COS_TILT;
/** 鞋底参考点到小腿下端的短节高度（仅用于画袜/肤小腿终点，不参与 IK 长度） */
const ANKLE_SKIN_UP = 8;
const HIP_SOCKET_HALF_U = 17;
const PALM_REF_LEN = 6;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const smooth = (t: number): number => {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
};
const frac = (x: number): number => x - Math.floor(x);
const finiteOr = (v: number | undefined, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : fallback;
/** C¹ 平滑钟形包络（t ∈ [0,1]，两端值与一阶导数均为 0） */
const bell = (t: number): number => Math.sin(Math.PI * clamp(t, 0, 1)) ** 2;
/** 平顶 C¹ 抬脚拱（首尾 20% 平滑起落、中段平台），使摆动中段与跑步双腾空相双脚都保持清晰离地高度 */
const plateauBell = (t: number): number => smooth(t / 0.2) * smooth((1 - clamp(t, 0, 1)) / 0.2);
/** 二次多项式 smooth-min（C¹ 连续，且严格 ≤ min(a,b)，关于 a、b 对称） */
const smoothMinUnder = (a: number, b: number, k: number): number => {
  const h = clamp(0.5 + (0.5 * (b - a)) / k, 0, 1);
  return b * (1 - h) + a * h - k * h * (1 - h);
};
/** 二次多项式 smooth-max（C¹ 连续，且严格 ≥ max(a,b)，关于 a、b 对称） */
const smoothMaxOver = (a: number, b: number, k: number): number => -smoothMinUnder(-a, -b, k);
/** 单位三次 Hermite（h(0)=0, h(1)=1, h'(0)=h'(1)=k0），使摆动首尾水平速度与支撑线性速度衔接 */
const hermiteUnit = (s: number, k0: number): number => {
  const s2 = s * s;
  const s3 = s2 * s;
  return (s3 - 2 * s2 + s) * k0 + (-2 * s3 + 3 * s2) + (s3 - s2) * k0;
};

export interface Gait3DLocalPoint {
  /** 沿解剖右方向横向（正 = 人物自身右侧） */
  readonly u: number;
  /** 离地高度（地面 = 0） */
  readonly v: number;
  /** 沿前进方向位移（正 = 面朝前方） */
  readonly w: number;
}

export interface Gait3DProjectedPoint {
  /** 角色画布 x */
  readonly x: number;
  /** 角色画布 y */
  readonly y: number;
  /** 镜头深度：越大越靠近镜头（画家顺序由小到大） */
  readonly z: number;
}

/** 世界地面坐标（世界单位 u），`yUp` 为离地高度 */
export interface Gait3DWorldGroundPoint {
  readonly x: number;
  readonly yUp: number;
  readonly z: number;
}

export interface Gait3DLegFrame {
  readonly side: 'left' | 'right';
  /** `footCyclePhase` 下标：解剖右腿 = 0、解剖左腿 = 1 */
  readonly index: 0 | 1;
  /** 步内局部相位（0 = 刚落地） */
  readonly q: number;
  /** 是否处于支撑相（q < stance） */
  readonly grounded: boolean;
  readonly hip3: Gait3DLocalPoint;
  readonly knee3: Gait3DLocalPoint;
  readonly ankle3: Gait3DLocalPoint;
  readonly sole3: Gait3DLocalPoint;
  readonly toe3: Gait3DLocalPoint;
  readonly hip: Gait3DProjectedPoint;
  readonly knee: Gait3DProjectedPoint;
  readonly ankle: Gait3DProjectedPoint;
  readonly sole: Gait3DProjectedPoint;
  readonly toe: Gait3DProjectedPoint;
  /** 膝关节内角（度，180 = 完全伸直） */
  readonly kneeInteriorDeg: number;
  /** 足底俯仰角（度，正 = 脚跟抬起 / 脚尖朝下，负 = 脚尖翘起） */
  readonly footPitchDeg: number;
  /** 后脚跟踢起强度 0..1（供背面等视角强化鞋底表现） */
  readonly heelKick: number;
  /** 鞋底接地点的世界位置（世界单位 u，支撑相内不变） */
  readonly worldSole: Gait3DWorldGroundPoint;
}

export interface Gait3DArmFrame {
  readonly side: 'left' | 'right';
  readonly index: 0 | 1;
  readonly shoulder3: Gait3DLocalPoint;
  readonly elbow3: Gait3DLocalPoint;
  readonly wrist3: Gait3DLocalPoint;
  readonly palm3: Gait3DLocalPoint;
  readonly shoulder: Gait3DProjectedPoint;
  readonly elbow: Gait3DProjectedPoint;
  readonly wrist: Gait3DProjectedPoint;
  readonly palm: Gait3DProjectedPoint;
  /** 肘屈角（度，0 = 伸直，95 = 屈肘 95°） */
  readonly elbowFlexDeg: number;
  /** 肩前后摆角（度，正 = 向前摆，负 = 向后摆） */
  readonly shoulderSwingDeg: number;
  readonly upperAngleDeg: number;
  readonly foreAngleDeg: number;
  /** 手掌 SVG rotate 角（度，与 handAngleOf 同口径） */
  readonly handAngleDeg: number;
}

export interface Gait3DFrame {
  readonly kind: GaitKind;
  readonly phase: number;
  readonly blend: number;
  readonly headingRad: number;
  readonly headingDeg: number;
  readonly worldPerPx: number;
  /** 支撑期单位步内相位对应的根地面参考行程（3D 单位，纯步幅/支撑比决定，不随 blend / motionScale 缩放） */
  readonly tTravelPx: number;
  readonly pelvis3: Gait3DLocalPoint;
  readonly pelvis: Gait3DProjectedPoint;
  readonly neck3: Gait3DLocalPoint;
  readonly neck: Gait3DProjectedPoint;
  readonly skirtPivot: Gait3DProjectedPoint;
  /** 裙摆轻摆角（度） */
  readonly skirtSwayDeg: number;
  /** 躯干上端倾斜的 Pixi rotation（弧度，正 = 顶端向画布 +x 倾） */
  readonly torsoRotationRad: number;
  readonly headRotationRad: number;
  readonly torsoLeanDeg: number;
  /** 双脚均离地（真实腾空相） */
  readonly airborne: boolean;
  /** 按深度升序（远 → 近）的腿顺序 */
  readonly legOrder: readonly ('left' | 'right')[];
  /** 按深度升序（远 → 近）的手臂顺序 */
  readonly armOrder: readonly ('left' | 'right')[];
  readonly legs: Readonly<Record<'left' | 'right', Gait3DLegFrame>>;
  readonly arms: Readonly<Record<'left' | 'right', Gait3DArmFrame>>;
}

export interface Gait3DInput {
  readonly phase: number;
  readonly blend?: number;
  readonly kind?: GaitKind;
  readonly spec?: GaitSpec;
  readonly facing?: FacingDir;
  /** 连续朝向角（度）：0 = down、90 = right、180 = up、-90 = left；缺省由 facing 决定 */
  readonly headingDeg?: number;
  /** `motionOn() ? 1 : REDUCED_MOTION_GAIT_SCALE`，默认 1 */
  readonly motionScale?: number;
  readonly bodyType?: BodyType;
  readonly worldPerPx?: number;
  /** 全步态周期（phase 前进 1）根的世界地面行程（u，对应 ActorGaitState.profile.distance）；缺省 2*spec.stride */
  readonly cycleDistanceU?: number;
  readonly previousKind?: GaitKind;
  readonly transition?: number;
  /** 持物手摆幅收敛比例（手提包等），默认 1 */
  readonly armSwingScale?: Readonly<{ left?: number; right?: number }>;
}

export const GAIT3D_LEG_BONES: Readonly<Record<BodyType, readonly [number, number]>> = (() => {
  const restInterior = 170.5 * DEG;
  const lGirl = GAIT3D_HIP_REST_V / Math.sqrt(2 * (1 - Math.cos(restInterior)));
  const lBoy = lGirl * 1.02;
  return { girl: [lGirl, lGirl], boy: [lBoy, lBoy] };
})();

const SHOULDER_DV = (yCanvas: number): number => (GAIT3D_GROUND_Y - yCanvas) / COS_TILT - GAIT3D_HIP_REST_V;
const SHOULDER_GEOM: Readonly<Record<BodyType, { readonly halfU: number; readonly dv: number }>> = {
  girl: { halfU: 34, dv: SHOULDER_DV(208) },
  boy: { halfU: 36, dv: SHOULDER_DV(208.5) },
};

export function gait3DLimbIndex(side: 'left' | 'right'): 0 | 1 {
  return side === 'right' ? 0 : 1;
}

export function headingRadOf(facing: FacingDir, headingDeg?: number): number {
  if (typeof headingDeg === 'number' && Number.isFinite(headingDeg)) return headingDeg * DEG;
  switch (facing) {
    case 'right':
      return Math.PI / 2;
    case 'up':
      return Math.PI;
    case 'left':
      return -Math.PI / 2;
    default:
      return 0;
  }
}

/** 正交 3/4 俯斜投影：局部 `(u, v, w)` → 角色画布 `(x, y)` 与镜头深度 `z` */
export function projectGait3DPoint(p: Gait3DLocalPoint, headingRad: number): Gait3DProjectedPoint {
  const sinH = Math.sin(headingRad);
  const cosH = Math.cos(headingRad);
  const xCam = -p.u * cosH + p.w * sinH;
  const zCam = p.u * sinH + p.w * cosH;
  return {
    x: GAIT3D_CENTER_X + xCam,
    y: GAIT3D_GROUND_Y - p.v * COS_TILT + zCam * SIN_TILT_Y,
    z: zCam * COS_TILT + p.v * SIN_TILT,
  };
}

/** 3D 双段解析 IK：严格保证 |joint - root| = l1、|end - joint| = l2（目标超限时沿弦向夹紧并同步返回夹紧后的 end） */
export function solveTwoBoneIK3D(
  root: Gait3DLocalPoint,
  target: Gait3DLocalPoint,
  l1: number,
  l2: number,
  pole: Gait3DLocalPoint,
): { joint: Gait3DLocalPoint; end: Gait3DLocalPoint } {
  const dx = target.u - root.u;
  const dy = target.v - root.v;
  const dz = target.w - root.w;
  const rawD = Math.hypot(dx, dy, dz);
  const maxReach = Math.max(1e-4, l1 + l2 - 1e-4);
  const minReach = Math.min(maxReach * 0.99, Math.abs(l1 - l2) + 1e-3);
  const d = clamp(Number.isFinite(rawD) ? rawD : maxReach, minReach, maxReach);

  let ax = dx;
  let ay = dy;
  let az = dz;
  if (rawD > 1e-9 && Number.isFinite(rawD)) {
    ax /= rawD;
    ay /= rawD;
    az /= rawD;
  } else {
    ax = 0;
    ay = -1;
    az = 0;
  }

  const poleDot = pole.u * ax + pole.v * ay + pole.w * az;
  let pu = pole.u - ax * poleDot;
  let pv = pole.v - ay * poleDot;
  let pw = pole.w - az * poleDot;
  let pLen = Math.hypot(pu, pv, pw);
  if (pLen < 1e-6 || !Number.isFinite(pLen)) {
    // 对称回退：取 (0, -ay, ...) 中不含横向 u 分量的正交向量（保持 u → -u 镜像对称）
    pu = 0;
    pv = -az;
    pw = ay;
    pLen = Math.hypot(pv, pw);
    if (pLen < 1e-6) {
      pv = 1;
      pw = 0;
      pLen = 1;
    }
  }
  pu /= pLen;
  pv /= pLen;
  pw /= pLen;

  const cosA = clamp((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1);
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
  const along = l1 * cosA;
  const bend = l1 * sinA;

  const joint: Gait3DLocalPoint = {
    u: root.u + ax * along + pu * bend,
    v: root.v + ay * along + pv * bend,
    w: root.w + az * along + pw * bend,
  };
  const end: Gait3DLocalPoint = {
    u: root.u + ax * d,
    v: root.v + ay * d,
    w: root.w + az * d,
  };
  return { joint, end };
}

/** 膝关节内角（度，180 = 完全伸直） */
export function kneeInteriorAngleDeg(knee: Gait3DLocalPoint, hip: Gait3DLocalPoint, ankle: Gait3DLocalPoint): number {
  const ux = hip.u - knee.u;
  const uy = hip.v - knee.v;
  const uz = hip.w - knee.w;
  const vx = ankle.u - knee.u;
  const vy = ankle.v - knee.v;
  const vz = ankle.w - knee.w;
  const lu = Math.hypot(ux, uy, uz) || 1;
  const lv = Math.hypot(vx, vy, vz) || 1;
  const c = clamp((ux * vx + uy * vy + uz * vz) / (lu * lv), -1, 1);
  return Math.acos(c) / DEG;
}

/** 髋踝两点距离对应的目标内角弦长 */
function chordForInterior(l1: number, l2: number, interiorDeg: number): number {
  return Math.sqrt(Math.max(0, l1 * l1 + l2 * l2 - 2 * l1 * l2 * Math.cos(interiorDeg * DEG)));
}

interface KindParams {
  /** 支撑相局部水平步幅相对「真实步幅（世界 u ÷ worldPerPx）× stance」的比例 */
  readonly strideSpanScale: number;
  readonly brake: number;
  readonly footHalfU: number;
  readonly liftScale: number;
  /** 支撑膝内角下限（度）：骨盆高度下界对应弦长 D(floor)，使膝内角不低于该值 */
  readonly kneeFloorDeg: number;
  /** 支撑膝内角软上限（度）：骨盆高度上界对应弦长 D(ceil)，使膝内角不高于该值（包络允许内生效） */
  readonly kneeCeilDeg: number;
  /** 在 [lo, hi] 内取目标骨盆高度的比例（0 = 偏下限更屈，1 = 偏上限更直） */
  readonly hipBandBias: number;
  /** 骨盆随两脚平均前向位移吸收的比例（0 = 骨盆不前移、纯原地倒摆，0.5 = 吸收一半） */
  readonly hipForwardTrack: number;
  /** 摆动释放时的骨盆高度参考抬升量（腾空/摆动期允许髋抬起的幅度） */
  readonly releaseLiftPx: number;
  /** 摆动相鞋底向外侧横向让位幅度（3D 单位，支撑相恒为 0，左右严格镜像；防正背面双脚重叠） */
  readonly swingOutU: number;
  /** 摆臂外展角基准与 drive 系数（度，经 armPoseOf override 注入） */
  readonly armAbdBase: number;
  readonly armAbdDrive: number;
  /** 肘铰链 yaw 基准与 drive 系数（度，>0 表示前臂向躯干中线内折；正 drive 使前摆微收、后摆顺身侧拉出） */
  readonly armYawBase: number;
  readonly armYawDrive: number;
  /** 3D 摆臂后摆肩角附加量（度，不改 GAIT_SPECS 2D 基准；让 run 后摆真正拉到肩后、walk/skip 前后均衡） */
  readonly armBackSwingAdd: number;
  readonly armFlexAdd: number;
  readonly heelKickPx: number;
  /** 目标抬脚附加摆动高度（3D 单位），补足 spec.lift 之外的摆动清晰高度 */
  readonly extraSwingLiftPx: number;
}

const KIND_PARAMS: Readonly<Record<GaitKind, KindParams>> = {
  walk: {
    strideSpanScale: 1,
    brake: 0.5,
    footHalfU: 16,
    liftScale: 3.2,
    kneeFloorDeg: 166,
    kneeCeilDeg: 172,
    hipBandBias: 0.42,
    hipForwardTrack: 1.0,
    releaseLiftPx: 2.5,
    swingOutU: 3.5,
    armAbdBase: 11,
    armAbdDrive: -1.8,
    armYawBase: 8,
    armYawDrive: 5,
    armBackSwingAdd: 2,
    armFlexAdd: 9,
    heelKickPx: 1.2,
    extraSwingLiftPx: 4,
  },
  run: {
    strideSpanScale: 1,
    brake: 0.5,
    footHalfU: 15,
    liftScale: 1.7,
    kneeFloorDeg: 134,
    kneeCeilDeg: 174,
    hipBandBias: 0.45,
    hipForwardTrack: 0.35,
    releaseLiftPx: 7,
    swingOutU: 2.0,
    armAbdBase: 11,
    armAbdDrive: -2,
    armYawBase: 11,
    armYawDrive: 9,
    armBackSwingAdd: 14,
    armFlexAdd: 0,
    heelKickPx: 13,
    extraSwingLiftPx: 4,
  },
  skip: {
    strideSpanScale: 1,
    brake: 0.5,
    footHalfU: 15,
    liftScale: 2.2,
    kneeFloorDeg: 128,
    kneeCeilDeg: 174,
    hipBandBias: 0.45,
    hipForwardTrack: 0.4,
    releaseLiftPx: 8,
    swingOutU: 4,
    armAbdBase: 11.5,
    armAbdDrive: -2,
    armYawBase: 10,
    armYawDrive: 6,
    armBackSwingAdd: 10,
    armFlexAdd: 10,
    heelKickPx: 3,
    extraSwingLiftPx: 3,
  },
};

interface SoleTarget {
  readonly u: number;
  readonly v: number;
  readonly w: number;
  readonly pitchDeg: number;
  readonly heelKick: number;
}

function soleTargetLocal(kp: KindParams, spec: GaitSpec, kind: GaitKind, q: number, sideSign: 1 | -1, wB: number, m: number, spanPx: number): SoleTarget {
  const stance = clamp(finiteOr(spec.stance, GAIT_SPECS[kind].stance), 0.06, 0.94);
  const ahead = spanPx * clamp(kp.brake, 0.15, 0.85);
  const back = spanPx - ahead;
  const slope = spanPx / stance;
  const heelUp = finiteOr(spec.heelUp, GAIT_SPECS[kind].heelUp);
  const toeUp = finiteOr(spec.toeUp, GAIT_SPECS[kind].toeUp);

  let w: number;
  let liftPx = 0;
  let pitchDeg = 0;
  let heelKick = 0;
  let swingOutU = 0;

  if (q < stance) {
    // 支撑相地面轨迹只由 q 决定：w 斜率恒为 -slope，与根参考前向行程 (+slope·q) 严格抵消，
    // 不随 blend 或 motionScale 变化，因此任意 blend/速度变化下支撑脚世界漂移都恒为 0
    w = ahead - slope * q;
    const g = q / stance;
    const pushAt = clamp(finiteOr(spec.pushAt, GAIT_SPECS[kind].pushAt), 0.2, 0.98);
    if (heelUp > 0) {
      if (g < 1 / 6) pitchDeg = -toeUp * (1 - g * 6);
      else if (g > pushAt) pitchDeg = heelUp * smooth((g - pushAt) / (1 - pushAt));
    } else {
      pitchDeg = -toeUp * (1 - g);
    }
  } else {
    const t = (q - stance) / (1 - stance);
    // Hermite 衔接首尾速度（相对髋的脚水平速度在 liftoff 前后连续，减少脚尖顿挫）
    const k0 = clamp(-(1 - stance) / stance, -0.85, -0.08);
    w = -back + spanPx * hermiteUnit(t, k0);
    liftPx = ((Math.max(0, finiteOr(spec.lift, GAIT_SPECS[kind].lift) * kp.liftScale) + kp.extraSwingLiftPx) * m) * plateauBell(t);
    const kickEnv = bell(clamp(t / 0.85, 0, 1)) * Math.exp(-(((t - 0.3) / 0.2) ** 2));
    heelKick = kind === 'run' ? kickEnv / 0.6 : kind === 'skip' ? kickEnv * 0.8 : kickEnv * 0.3;
    heelKick = clamp(heelKick, 0, 1.2);
    liftPx += kp.heelKickPx * heelKick;
    swingOutU = kp.swingOutU * bell(t);
    // 足底俯仰首尾与支撑段相接（t=0 为 heelUp，t→1 为 -toeUp），无姿态跳变
    pitchDeg = lerp(heelUp, -toeUp, smooth(t)) + (kind === 'run' ? 26 : kind === 'skip' ? 12 : 6) * heelKick;
  }

  return {
    u: sideSign * (kp.footHalfU + swingOutU * wB),
    v: liftPx * wB,
    w,
    pitchDeg: pitchDeg * wB,
    heelKick: heelKick * wB,
  };
}

/** 鞋底参考点上方的小腿皮肤终点相对 sole 的偏移（纯显示用；IK 第二段严格到 sole） */
export function ankleSkinOffsetFromSole(pitchDeg: number): { readonly dv: number; readonly dw: number } {
  const phi = pitchDeg * DEG;
  return { dv: ANKLE_SKIN_UP * Math.cos(phi), dw: ANKLE_SKIN_UP * Math.sin(phi) };
}

/** 由给定髋点与鞋底目标点经固定骨长 IK 构造完整腿部帧（solveGait3D 与世界脚锁共用同一关节/投影口径） */
function buildLegFrame(
  side: 'left' | 'right',
  index: 0 | 1,
  q: number,
  grounded: boolean,
  hip3: Gait3DLocalPoint,
  soleTarget: Gait3DLocalPoint,
  pitchDeg: number,
  heelKick: number,
  l1: number,
  l2: number,
  headingRad: number,
  worldPerPx: number,
  rootWorldX: number,
  rootWorldZ: number,
  tTravelPx: number,
): Gait3DLegFrame {
  // 膝极向保持以正前方 (+w) 为主、仅带极轻微外展（1.5），避免正/背面跑步高抬腿时膝外弓导致小腿向内斜折成内翻观感
  const poleSideSign = side === 'right' ? 1 : -1;
  const ik = solveTwoBoneIK3D(hip3, soleTarget, l1, l2, { u: poleSideSign * 1.5, v: -8, w: 40 });
  const sole3: Gait3DLocalPoint = ik.end;
  const { dv, dw } = ankleSkinOffsetFromSole(pitchDeg);
  const ankleJoint3: Gait3DLocalPoint = { u: sole3.u, v: sole3.v + dv, w: sole3.w + dw };
  const phi = pitchDeg * DEG;
  const toeLen = 13;
  const toe3: Gait3DLocalPoint = {
    u: sole3.u,
    v: sole3.v - Math.sin(phi) * toeLen,
    w: sole3.w + Math.cos(phi) * toeLen,
  };
  const sinH = Math.sin(headingRad);
  const cosH = Math.cos(headingRad);
  // 步内根前向位移用局部步相位 q（不用包裹后的 cyclePhase）：支撑相 [0, stance) 内 sole.w 斜率与 q*tTravelPx 严格抵消，
  // 即使 cyclePhase 跨 1→0 回卷也不会在支撑窗中途跳变
  const travelInStepPx = q * tTravelPx;
  const groundLateralPx = sole3.u;
  const groundForwardPx = travelInStepPx + sole3.w;
  const xGroundPx = -groundLateralPx * cosH + groundForwardPx * sinH;
  const zGroundPx = groundLateralPx * sinH + groundForwardPx * cosH;
  const worldSole: Gait3DWorldGroundPoint = {
    x: rootWorldX + xGroundPx * worldPerPx,
    yUp: sole3.v * worldPerPx,
    z: rootWorldZ + zGroundPx * worldPerPx,
  };
  return {
    side,
    index,
    q,
    grounded,
    hip3,
    knee3: ik.joint,
    ankle3: ankleJoint3,
    sole3,
    toe3,
    hip: projectGait3DPoint(hip3, headingRad),
    knee: projectGait3DPoint(ik.joint, headingRad),
    ankle: projectGait3DPoint(ankleJoint3, headingRad),
    sole: projectGait3DPoint(sole3, headingRad),
    toe: projectGait3DPoint(toe3, headingRad),
    kneeInteriorDeg: kneeInteriorAngleDeg(ik.joint, hip3, sole3),
    footPitchDeg: pitchDeg,
    heelKick,
    worldSole,
  };
}

/** 将 `ActorGaitState` 转为 `Gait3DInput`（调用方传入 `motionOn()` 换算后的 motionScale） */
export function gait3DInputFromState(
  state: ActorGaitState,
  opts: {
    motionScale?: number;
    headingDeg?: number;
    bodyType?: BodyType;
    armSwingScale?: Readonly<{ left?: number; right?: number }>;
    /** 默认 true：按 gait.ts 画面槽位 a/b 对齐相位（up / left 时 phase+0.5，使 Pixi 与 2D SVG 在同一 state 下屏幕四肢同拍） */
    align2DSlotPhase?: boolean;
  } = {},
): Gait3DInput {
  // gait.ts 的 footCyclePhase(...,0) 绑定画面槽位 a（正面=解剖右、右面=解剖右近侧；背面/左面槽位 a=解剖左），
  // 而 solveGait3D 固定解剖右=q_0。在背面与左面把输入 phase 平移 0.5（等价 q_0↔q_1 交换，armDriveOf 同步交换），
  // 屏幕上的左右四肢即与同一 ActorGaitState 驱动的 2D SVG 严格同相。phase 本身不回写 frame.phase，锁内 dPhase 不受影响。
  const facing = state.facing ?? 'down';
  const align = opts.align2DSlotPhase ?? true;
  let phase = state.phase;
  if (align) {
    if (opts.headingDeg === undefined) {
      if (facing === 'up' || facing === 'left') phase += 0.5;
    } else {
      const psi = headingRadOf(facing, opts.headingDeg);
      if (Math.cos(psi) + Math.sin(psi) < -1e-9) phase += 0.5;
    }
  }
  return {
    phase,
    blend: state.blend,
    kind: state.kind,
    spec: state.spec,
    facing,
    headingDeg: opts.headingDeg,
    motionScale: opts.motionScale ?? 1,
    bodyType: opts.bodyType ?? 'girl',
    cycleDistanceU: state.profile && Number.isFinite(state.profile.distance) && state.profile.distance > 0 ? state.profile.distance : undefined,
    previousKind: state.previousKind,
    transition: state.transition,
    armSwingScale: opts.armSwingScale,
  };
}

/** 纯 3D 步态解算：无状态、确定性、同输入同输出 */
export function solveGait3D(input: Gait3DInput): Gait3DFrame {
  const kind: GaitKind = input.kind === 'run' || input.kind === 'skip' ? input.kind : 'walk';
  const baseSpec = GAIT_SPECS[kind];
  const spec: GaitSpec = input.spec && Number.isFinite(input.spec.stride) ? input.spec : baseSpec;
  const kp = KIND_PARAMS[kind];
  const bodyType: BodyType = input.bodyType === 'boy' ? 'boy' : 'girl';
  const shGeom = SHOULDER_GEOM[bodyType];
  const [l1Leg, l2Leg] = GAIT3D_LEG_BONES[bodyType];

  const phase = frac(finiteOr(input.phase, 0));
  const rawBlend = clamp(finiteOr(input.blend, 1), 0, 1);
  const wB = smooth(rawBlend);
  const m = clamp(finiteOr(input.motionScale, 1), 0.1, 1.5);
  const worldPerPx = finiteOr(input.worldPerPx, GAIT3D_WORLD_PER_PX);
  const headingRad = headingRadOf(input.facing ?? 'down', input.headingDeg);
  const sinH = Math.sin(headingRad);

  const stance = clamp(finiteOr(spec.stance, baseSpec.stance), 0.06, 0.94);
  const contactAt = finiteOr(spec.contactAt, baseSpec.contactAt);

  let armSwing = finiteOr(spec.armSwing, baseSpec.armSwing);
  let backSwing = finiteOr(spec.backSwing, baseSpec.backSwing) + kp.armBackSwingAdd;
  let elbowTarget = finiteOr(spec.elbow, baseSpec.elbow);
  let minFlex = finiteOr(spec.minFlex, baseSpec.minFlex);
  if (input.previousKind && input.previousKind in GAIT_SPECS) {
    const prevSpec = GAIT_SPECS[input.previousKind];
    const prevKp = KIND_PARAMS[input.previousKind];
    const u = clamp(finiteOr(input.transition, 1), 0, 1);
    armSwing = lerp(prevSpec.armSwing, armSwing, u);
    backSwing = lerp(prevSpec.backSwing + prevKp.armBackSwingAdd, backSwing, u);
    elbowTarget = lerp(prevSpec.elbow, elbowTarget, u);
    minFlex = lerp(prevSpec.minFlex, minFlex, u);
  }

  const cycleDistanceU = finiteOr(input.cycleDistanceU, 2 * finiteOr(spec.stride, baseSpec.stride));
  const cycleInSkeletonPx = Math.max(8, cycleDistanceU) / Math.max(1e-4, worldPerPx);
  const stanceSpanPx = cycleInSkeletonPx * stance * kp.strideSpanScale;
  const qR = footCyclePhase(spec, phase, 0);
  const qL = footCyclePhase(spec, phase, 1);
  const tR = soleTargetLocal(kp, spec, kind, qR, 1, wB, m, stanceSpanPx);
  const tL = soleTargetLocal(kp, spec, kind, qL, -1, wB, m, stanceSpanPx);

  // 可达高度帽权重：支撑相 [0, stance) 内恒为 1（支撑腿包络全量生效），摆动相内平滑释放并在落地前恢复为 1
  const swingSpanQ = Math.max(1e-4, 1 - stance);
  const rampFrac = Math.min(0.38, Math.max(0.12, 0.045 / swingSpanQ));
  const capWeight = (q: number): number => {
    if (q < stance) return 1;
    const t = (q - stance) / swingSpanQ;
    if (t < rampFrac) return 1 - smooth(t / rampFrac);
    if (t > 1 - rampFrac) return smooth((t - (1 - rampFrac)) / rampFrac);
    return 0;
  };
  // 支撑腿包络权重只由局部步内相位 q 决定、不乘 blend：保证任意 blend 渐入渐出下支撑腿的可达帽与膝角区间都全量生效（IK 不夹紧）
  const gR = capWeight(qR);
  const gL = capWeight(qL);

  const uPelvis = -wB * (kind === 'run' ? 1.4 : kind === 'walk' ? 0.8 : 1.2) * m * Math.cos(2 * Math.PI * (phase - contactAt / 2));
  // 骨盆吸收部分双脚平均前向位移（纯平滑周期函数，半周期不变 → 镜像对称；t.w 已含 wB 不重复乘）
  const wPelvis = kp.hipForwardTrack * 0.5 * (tR.w + tL.w);
  const dSafe = l1Leg + l2Leg - 0.4;
  const dFloor = chordForInterior(l1Leg, l2Leg, kp.kneeFloorDeg);
  const dCeil = chordForInterior(l1Leg, l2Leg, kp.kneeCeilDeg);
  const dHard = chordForInterior(l1Leg, l2Leg, 174.5);
  const leanDeg = (finiteOr(spec.lean, baseSpec.lean) * (kind === 'run' ? 1 : 0.8) * wB * m) / 1.4;

  const groundedR = footGrounded(spec, qR);
  const groundedL = footGrounded(spec, qL);
  const tTravelPx = stanceSpanPx / stance;

  // 膝内角 θ 随髋→足底距离 d 增大而变直：
  //   θ ≥ kneeFloorDeg（不深蹲）⟺ d ≥ D(floor) ⟺ 髋足够高 → 骨盆高度「下界」vF（smax 对所有支撑腿取上包络）；
  //   θ ≤ kneeCeilDeg（不过伸）与 IK 不夹紧 ⟺ d ≤ D(ceil) / D(hard) ⟺ 骨盆高度「上界」vC / vH（smin 取下包络）。
  // 由 smoothMinUnder ≤ min、smoothMaxOver ≥ max 且二者对左右腿对称，保证：
  //   1) lo ≤ hi ≤ vH（vH ≤ 每个支撑腿的 hd）→ 支撑 IK 永不夹紧、鞋底 v 恒为 0；
  //   2) 包络区间非空时 lo = vF、hi = vC，vPelvis 落在区间内 → 全部支撑腿膝内角都在 [floor, ceil] 内。
  const boundsOf = (t: SoleTarget, sideSign: number) => {
    const hipU = uPelvis + sideSign * HIP_SOCKET_HALF_U;
    const h2 = (t.u - hipU) ** 2 + (t.w - wPelvis) ** 2;
    return {
      fl: t.v + Math.sqrt(Math.max(0, dFloor * dFloor - h2)),
      cl: t.v + Math.sqrt(Math.max(0, dCeil * dCeil - h2)),
      hd: t.v + Math.sqrt(Math.max(0, dHard * dHard - h2)),
    };
  };
  const bR = boundsOf(tR, 1);
  const bL = boundsOf(tL, -1);
  const lowRef = Math.min(bR.fl, bL.fl) - 6;
  const highRef = Math.max(bR.cl, bL.cl) + kp.releaseLiftPx;
  const vF = smoothMaxOver(lerp(lowRef, bR.fl, gR), lerp(lowRef, bL.fl, gL), 0.05);
  const vC = smoothMinUnder(lerp(highRef, bR.cl, gR), lerp(highRef, bL.cl, gL), 0.05);
  const vH = smoothMinUnder(lerp(highRef + 10, bR.hd, gR), lerp(highRef + 10, bL.hd, gL), 0.05);
  const lo = Math.min(vF, vH);
  const hi = Math.min(Math.max(lo, vC), vH);
  // bias 由半周期相位 u2 = frac(2q) 驱动：qL ≡ qR + 0.5 (mod 1) → 两腿 bias 恒等，均值不稀释且镜像对称严格成立；
  // bias ∈ [0.1, 0.9] ⊂ [0,1] → vPelvis 严格落在 [lo, hi] 内部，支撑 IK 永不夹紧、鞋底恒贴地
  const biasOfQ = (q: number): number => {
    if (kind === 'walk') return kp.hipBandBias;
    const u2 = frac(q * 2);
    if (kind === 'run') return 0.5 + 0.38 * Math.cos(2 * Math.PI * (u2 - 0.64));
    return 0.48 + 0.4 * Math.cos(2 * Math.PI * (u2 - 0.36));
  };
  const vPelvis = lerp(lo, hi, clamp(biasOfQ(qR), 0, 1));

  const pelvis3: Gait3DLocalPoint = { u: uPelvis, v: vPelvis, w: wPelvis };
  const leanRad = leanDeg * DEG;

  const solveLeg = (
    side: 'left' | 'right',
    sideSign: 1 | -1,
    index: 0 | 1,
    q: number,
    t: SoleTarget,
    grounded: boolean,
  ): Gait3DLegFrame => {
    const hip3: Gait3DLocalPoint = { u: uPelvis + sideSign * HIP_SOCKET_HALF_U, v: vPelvis, w: wPelvis };
    let soleTarget: Gait3DLocalPoint = { u: t.u, v: t.v, w: t.w };
    if (!grounded) {
      const vx = t.u - hip3.u;
      const vy = t.v - hip3.v;
      const vz = t.w - hip3.w;
      const dist = Math.hypot(vx, vy, vz) || 1;
      if (dist > dSafe || dist < 28) {
        const k = clamp(dist, 28, dSafe) / dist;
        soleTarget = { u: hip3.u + vx * k, v: hip3.v + vy * k, w: hip3.w + vz * k };
      }
    }
    return buildLegFrame(
      side,
      index,
      q,
      grounded,
      hip3,
      soleTarget,
      t.pitchDeg,
      t.heelKick,
      l1Leg,
      l2Leg,
      headingRad,
      worldPerPx,
      0,
      0,
      tTravelPx,
    );
  };

  const legR = solveLeg('right', 1, 0, qR, tR, groundedR);
  const legL = solveLeg('left', -1, 1, qL, tL, groundedL);

  const neck3: Gait3DLocalPoint = {
    u: pelvis3.u,
    v: pelvis3.v + shGeom.dv * Math.cos(leanRad),
    w: pelvis3.w + shGeom.dv * Math.sin(leanRad),
  };

  const armSpecForSolver: GaitSpec = { ...spec, armSwing, backSwing, elbow: elbowTarget, minFlex };
  const facingForArm: FacingDir = input.facing ?? 'down';
  const viewForArm = gaitViewOf(facingForArm);
  const sideIfInwardOne = facingForArm === 'down' || facingForArm === 'right' ? 'right' : 'left';

  const makeArm = (side: 'left' | 'right', sideSign: 1 | -1, index: 0 | 1): Gait3DArmFrame => {
    const swingScale = clamp(finiteOr(side === 'left' ? input.armSwingScale?.left : input.armSwingScale?.right, 1), 0, 2);
    const lag = finiteOr(spec.lag, 0);
    const drive = armDriveOf(armSpecForSolver, phase - lag, index);
    const runMix = kind === 'run' ? 1 : kind === 'skip' ? 0.45 : 0;
    // walk 自然微屈（复用 gait.ts minFlex/elbow 包络 + 微附加），
    // run 前摆维持 88°–100° 上抬到胸口、后摆略放宽至 ~68° 让肘与手腕真正拉到肩关节后方
    const flexWalkTarget = lerp(minFlex, elbowTarget, smooth((drive + 1) / 2)) + kp.armFlexAdd;
    const flexRunFront = clamp(elbowTarget, 88, 100);
    const flexRunBack = clamp(flexRunFront - 27, 65, 80);
    const flexRun = lerp(flexRunBack, flexRunFront, smooth((drive + 1) / 2));
    const targetFlex = lerp(flexWalkTarget, flexRun, runMix);
    const weight = wB * m * swingScale;
    const flexDeg = lerp(REST.flex, targetFlex, weight);
    const abdDeg = lerp(REST.abduction, kp.armAbdBase + kp.armAbdDrive * drive, weight);
    // yaw 按起步 blend 快速从 REST.yaw(72°) 切入矢状面摆臂角，避免减速/减少动效/提包时被 REST.yaw 拉回身前内折
    const yawBlend = smooth(clamp(rawBlend * 2, 0, 1));
    const yawDeg = lerp(REST.yaw, kp.armYawBase + kp.armYawDrive * drive, yawBlend);

    // 复用 gait.ts armPoseOf 的肩摆驱动与 upperLimb.ts projectArm 的精确正交 FK（BONES 固定骨长），
    // 通过 override 注入纯 drive 函数的外展/肘铰链 yaw/屈肘角（以身侧矢状面为主、前摆微收、后摆不内折，
    // 且所有角与 view/facing 无关 → L↔R 交换 + Δphase=0.5 半周期镜像严格成立）。
    const inward: 1 | -1 = side === sideIfInwardOne ? 1 : -1;
    const poseArm = armPoseOf(
      { body: bodyType, facing: facingForArm, inward, sx: 160, sy: 208, ex: 160, ey: 242, wx: 160, wy: 274 },
      armSpecForSolver,
      drive,
      viewForArm,
      wB,
      swingScale,
      m,
      drive,
      drive * 0.84,
      { flex: flexDeg, abduction: abdDeg, yaw: yawDeg },
    );
    const sol = poseArm.solution;
    // projectArm 解剖坐标 (x 右, y 下, z 前) → gait3d 局部 (u 右, v 上, w 前)；
    // 随躯干前倾（+v → +w，与 neck3/shoulder3 同向）绕横向 u 轴刚性旋转，不改骨长
    const cL = Math.cos(leanRad);
    const sL = Math.sin(leanRad);
    const toRotatedLocal = (p: { x: number; y: number; z: number }): Gait3DLocalPoint => {
      const u0 = p.x;
      const v0 = -p.y;
      const w0 = p.z;
      return { u: u0, v: v0 * cL - w0 * sL, w: w0 * cL + v0 * sL };
    };
    const eRel = toRotatedLocal(sol.elbow);
    const wRel = toRotatedLocal(sol.wrist);

    const shoulder3: Gait3DLocalPoint = {
      u: pelvis3.u + sideSign * shGeom.halfU,
      v: pelvis3.v + shGeom.dv * Math.cos(leanRad),
      w: pelvis3.w + shGeom.dv * Math.sin(leanRad),
    };
    const elbow3: Gait3DLocalPoint = { u: shoulder3.u + eRel.u, v: shoulder3.v + eRel.v, w: shoulder3.w + eRel.w };
    const wrist3: Gait3DLocalPoint = { u: shoulder3.u + wRel.u, v: shoulder3.v + wRel.v, w: shoulder3.w + wRel.w };

    const foreRelLen = Math.hypot(wRel.u - eRel.u, wRel.v - eRel.v, wRel.w - eRel.w) || 1;
    const fu = (wRel.u - eRel.u) / foreRelLen;
    const fv = (wRel.v - eRel.v) / foreRelLen;
    const fw = (wRel.w - eRel.w) / foreRelLen;
    const handRelaxDown = (1 - runMix) * 0.22 * wB * m + 0.05;
    const hdRaw = { u: fu, v: fv - handRelaxDown, w: fw };
    const hdLen = Math.hypot(hdRaw.u, hdRaw.v, hdRaw.w) || 1;
    const palm3: Gait3DLocalPoint = {
      u: wrist3.u + (hdRaw.u / hdLen) * PALM_REF_LEN,
      v: wrist3.v + (hdRaw.v / hdLen) * PALM_REF_LEN,
      w: wrist3.w + (hdRaw.w / hdLen) * PALM_REF_LEN,
    };

    const shoulder = projectGait3DPoint(shoulder3, headingRad);
    const elbow = projectGait3DPoint(elbow3, headingRad);
    const wrist = projectGait3DPoint(wrist3, headingRad);
    const palm = projectGait3DPoint(palm3, headingRad);
    return {
      side,
      index,
      shoulder3,
      elbow3,
      wrist3,
      palm3,
      shoulder,
      elbow,
      wrist,
      palm,
      elbowFlexDeg: sol.angles.flex,
      shoulderSwingDeg: sol.angles.swing,
      upperAngleDeg: svgAngleOf(elbow.x - shoulder.x, elbow.y - shoulder.y),
      foreAngleDeg: svgAngleOf(wrist.x - elbow.x, wrist.y - elbow.y),
      handAngleDeg: svgAngleOf(palm.x - wrist.x, palm.y - wrist.y),
    };
  };

  const armR = makeArm('right', 1, 0);
  const armL = makeArm('left', -1, 1);
  const arms = { right: armR, left: armL };
  const legs = { right: legR, left: legL };

  const pelvis = projectGait3DPoint(pelvis3, headingRad);
  const neck = projectGait3DPoint(neck3, headingRad);
  const skirtLocal: Gait3DLocalPoint = {
    u: lerp(pelvis3.u, neck3.u, 0.58),
    v: lerp(pelvis3.v, neck3.v, 0.58),
    w: lerp(pelvis3.w, neck3.w, 0.58),
  };
  const skirtPivot = projectGait3DPoint(skirtLocal, headingRad);
  const torsoRotationRad = Math.atan2(neck.x - pelvis.x, -(neck.y - pelvis.y));
  const headNod = (kind === 'run' ? 2.2 : 1.2) * wB * m * Math.cos(4 * Math.PI * (phase - contactAt / 2 - 0.1));
  const sideWeight = Math.abs(sinH);
  const headRotationRad = torsoRotationRad + sideWeight * headNod * DEG;
  const skirtSwayAmp = kind === 'walk' ? 3.2 : kind === 'run' ? 5.5 : 6;
  const skirtSwayDeg = skirtSwayAmp * armDriveOf(spec, phase - 0.06, 1) * wB * m;

  const legDepth = (l: Gait3DLegFrame): number => (l.hip.z + l.knee.z + l.sole.z) / 3;
  const armDepth = (a: Gait3DArmFrame): number => a.shoulder.z * 0.3 + a.elbow.z * 0.3 + a.wrist.z * 0.4;
  const legOrder = (['left', 'right'] as const).slice().sort((a, b) => legDepth(legs[a]) - legDepth(legs[b]));
  const armOrder = (['left', 'right'] as const).slice().sort((a, b) => armDepth(arms[a]) - armDepth(arms[b]));

  return {
    kind,
    phase,
    blend: rawBlend,
    headingRad,
    headingDeg: (headingRad / DEG) % 360,
    worldPerPx,
    tTravelPx,
    pelvis3,
    pelvis,
    neck3,
    neck,
    skirtPivot,
    skirtSwayDeg,
    torsoRotationRad,
    headRotationRad,
    torsoLeanDeg: leanDeg,
    airborne: !groundedR && !groundedL,
    legOrder,
    armOrder,
    legs,
    arms,
  };
}

// ───────────────────── 世界脚锁（实时播放渐入 / 变速 / 转向时保持支撑脚世界位置不动） ─────────────────────

interface LegLockSlot {
  readonly active: boolean;
  readonly anchor: Gait3DWorldGroundPoint | null;
  readonly prevQ: number;
}

export interface Gait3DWorldLockState {
  /** 人物根地面参考点的世界位置（世界单位 u，按相位推进积分前进行程） */
  readonly root: { readonly x: number; readonly z: number };
  readonly prevPhase: number | null;
  readonly left: LegLockSlot;
  readonly right: LegLockSlot;
}

export function createGait3DWorldLockState(): Gait3DWorldLockState {
  const empty: LegLockSlot = { active: false, anchor: null, prevQ: -1 };
  return { root: { x: 0, z: 0 }, prevPhase: null, left: empty, right: empty };
}

/**
 * 纯状态世界脚锁：
 * - 根地面参考点按 `dPhase * tTravelPx` 沿当前 heading 在世界里积分前进（`phase` 大幅回跳视为 seek 并重新起锚）；
 * - 连续支撑窗内鞋底的世界地面点钉死在触地锚点 `anchor`（不随 blend 渐入、motionScale/速度变化或转向而滑步），
 *   由 `(anchor - root)` 逆 heading 旋转得到局部目标鞋底点并重解固定骨长 IK、同步投影与 `worldSole`。
 */
export function applyGait3DWorldLock(
  prev: Gait3DWorldLockState,
  frame: Gait3DFrame,
  bodyType: BodyType = 'girl',
): { readonly state: Gait3DWorldLockState; readonly frame: Gait3DFrame } {
  const [l1, l2] = GAIT3D_LEG_BONES[bodyType === 'boy' ? 'boy' : 'girl'];
  const worldPerPx = frame.worldPerPx > 1e-6 ? frame.worldPerPx : GAIT3D_WORLD_PER_PX;
  const sinH = Math.sin(frame.headingRad);
  const cosH = Math.cos(frame.headingRad);

  const rawDPhase = prev.prevPhase === null ? 0 : (frame.phase - prev.prevPhase + 1) % 1;
  const seekJump = rawDPhase > 0.25;
  const dPhase = seekJump ? 0 : rawDPhase;
  const rootX = seekJump ? 0 : prev.root.x + sinH * dPhase * frame.tTravelPx * worldPerPx;
  const rootZ = seekJump ? 0 : prev.root.z + cosH * dPhase * frame.tTravelPx * worldPerPx;

  const localToWorld = (p: Gait3DLocalPoint): Gait3DWorldGroundPoint => ({
    x: rootX + (-p.u * cosH + p.w * sinH) * worldPerPx,
    yUp: p.v * worldPerPx,
    z: rootZ + (p.u * sinH + p.w * cosH) * worldPerPx,
  });

  // 先确定每条腿的锁定锚点与局部目标鞋底点；共享骨盆高度必要时整体微降，保证所有锁定脚的世界锚点都可达
  const planLeg = (l: Gait3DLegFrame, slot: LegLockSlot) => {
    if (!l.grounded) {
      return { l, active: false as const, anchor: null, prevQ: l.q, target: l.sole3 as Gait3DLocalPoint, slot: { active: false, anchor: null, prevQ: l.q } };
    }
    const dq = l.q - slot.prevQ;
    const continuous = !seekJump && slot.active && slot.anchor !== null && dq >= -1e-4 && dq < 0.25;
    if (!continuous || !slot.anchor) {
      const anchor = localToWorld(l.sole3);
      return { l, active: true as const, anchor, prevQ: l.q, target: l.sole3, slot: { active: true, anchor, prevQ: l.q } };
    }
    const anchor = slot.anchor;
    const wxLocal = (anchor.x - rootX) / worldPerPx;
    const zgLocal = (anchor.z - rootZ) / worldPerPx;
    const target: Gait3DLocalPoint = {
      u: -wxLocal * cosH + zgLocal * sinH,
      v: anchor.yUp / worldPerPx,
      w: wxLocal * sinH + zgLocal * cosH,
    };
    return { l, active: true as const, anchor, prevQ: l.q, target, slot: { active: true, anchor, prevQ: l.q } };
  };

  const pr = planLeg(frame.legs.right, prev.right);
  const pl = planLeg(frame.legs.left, prev.left);

  // 骨盆垂直适配：对每条已锁世界锚点的腿，限制髋臼高度不超过目标可达高度（留 0.5 骨架单位余量，IK 绝不夹紧）
  const dAllow = l1 + l2 - 0.5;
  let dvPelvis = 0;
  for (const p of [pr, pl]) {
    if (!p.active || !p.anchor) continue;
    const h2 = (p.target.u - p.l.hip3.u) ** 2 + (p.target.w - p.l.hip3.w) ** 2;
    const hipMaxV = p.target.v + Math.sqrt(Math.max(0.25, dAllow * dAllow - h2));
    if (p.l.hip3.v > hipMaxV) dvPelvis = Math.min(dvPelvis, hipMaxV - p.l.hip3.v);
  }

  const solveWithHip = (p: ReturnType<typeof planLeg>): Gait3DLegFrame => {
    const hip3: Gait3DLocalPoint = { u: p.l.hip3.u, v: p.l.hip3.v + dvPelvis, w: p.l.hip3.w };
    const leg = buildLegFrame(
      p.l.side,
      p.l.index,
      p.l.q,
      p.l.grounded,
      hip3,
      p.target,
      p.l.footPitchDeg,
      p.l.heelKick,
      l1,
      l2,
      frame.headingRad,
      worldPerPx,
      rootX,
      rootZ,
      0,
    );
    // 非锁定腿（摆动相）的 worldSole 以新 hip/sole 一致输出即可
    return leg;
  };

  const legs = { right: solveWithHip(pr), left: solveWithHip(pl) };
  const pelvis3: Gait3DLocalPoint = { u: frame.pelvis3.u, v: frame.pelvis3.v + dvPelvis, w: frame.pelvis3.w };
  const neck3: Gait3DLocalPoint = { u: frame.neck3.u, v: frame.neck3.v + dvPelvis, w: frame.neck3.w };
  const nextFrame: Gait3DFrame = {
    ...frame,
    pelvis3,
    pelvis: projectGait3DPoint(pelvis3, frame.headingRad),
    neck3,
    neck: projectGait3DPoint(neck3, frame.headingRad),
    legs,
  };
  return {
    state: { root: { x: rootX, z: rootZ }, prevPhase: frame.phase, left: pl.slot, right: pr.slot },
    frame: nextFrame,
  };
}
