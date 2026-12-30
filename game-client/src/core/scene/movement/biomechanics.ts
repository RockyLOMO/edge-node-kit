/**
 * 统一 2.5D 生物力学运动与四足骨骼耦合公共组件（纯逻辑，零 DOM / 存储 / 网络依赖）。
 *
 * 设计目标：
 * 1. 真实人体自然站姿：大臂轻度外展使肘部微向外拉，前臂沿解剖携物轴向手腕微收，形成自然柔和的半 O 站姿；
 * 2. 肩驱动行走摆臂：步行时由肩关节摆动驱动整条手臂（大臂带动小臂），小臂保持恒定自然微屈（Δflex ≤ 1.5°），不独立甩动；
 * 3. 2.5D 地面各向同性与景深投影：垂直（上下）移动按 2.5D 地面俯仰透视系数缩放屏幕纵移速度，同时在正/背面投影整臂俯仰弧线与交替脚步景深；
 * 4. 四物种四足躯干刚体-柔体统一耦合：肩、髋、颈与尾根共享同一 2D 躯干俯仰/缩放变换矩阵，彻底消除走跑与跳跃中的肢体、脚爪或尾巴分裂。
 */
import type { ArmAngles, Vec3 } from './upperLimb';
import type { GaitKind, GaitView } from './gait';
import type { Vec2 } from '../../home/roomNav';

/** 2.5D 场景地面俯视纵横透视比（屏幕纵向 1 单位对应的地面视觉缩减系数） */
export const PERSPECTIVE_Y_SCALE = 0.78;

/** Q 版 3.5 头身角色的腿长与身高解剖比例修正系数（避免长步距在短腿上拉出超 90° 的夸张劈叉与深蹲） */
export const CHIBI_LEG_EXCURSION_SCALE = 0.78;

/**
 * 2.5D 俯仰镜头下正/背面手臂前后摆动投射到屏幕纵轴的正弦系数（对应约 19.9° 俯视角）：
 * 配合余弦纵向透视缩短（cos α），前摆离镜头近略沉但不超真实臂长、后摆远离镜头微收，保持自然对侧协调。
 */
export const FRONT_BACK_ARM_ELEVATION_SIN = 0.34;

/** 四足正/背面：抬脚高度画到屏幕上的比例（抬脚主要是离地，正/背面只露一点） */
export const QUADRUPED_FRONT_BACK_LIFT_SCALE = 0.3;

/** 四足正/背面：脚步前后位移画成屏幕纵向位移的比例（迈向镜头的爪子下沉、后撤的上收） */
export const QUADRUPED_FRONT_BACK_DEPTH_SCALE = 0.5;

/** 真实人体自然放松站姿角度（肘部微向外拉、前臂微向内收的自然半 O 姿态，掌缘贴向大腿侧） */
export const NATURAL_STANDING_ARM_ANGLES: ArmAngles = {
  swing: -2,
  abduction: 16,
  flex: 21.8,
  yaw: 72,
  twist: 72,
  wrist: 0,
  deviation: 0,
  curl: 0.22,
};

/**
 * 计算沿屏幕位移向量 (dx, dy) 前进时的 2.5D 透视速度缩放系数：
 * - 纯水平移动 (dy = 0) 返回精确 1；
 * - 纯垂直移动 (dx = 0) 返回 PERSPECTIVE_Y_SCALE (0.78)；
 * - 斜向移动按椭圆度量平滑插值，使地面三维感知速度在 360° 方向完全一致。
 */
export function perspectiveSpeedScale(dx: number, dy: number, yScale = PERSPECTIVE_Y_SCALE): number {
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12 || yScale <= 0 || Math.abs(dy) < 1e-9) return 1;
  const len = Math.sqrt(len2);
  const ux = dx / len;
  const uy = dy / len;
  const invY = uy / yScale;
  return 1 / Math.sqrt(ux * ux + invY * invY);
}

/** 小跑的水平、纵向速度与步幅共用同一组倍率。 */
export type RunScale = Readonly<Vec2>;

/** Lab 与预览的默认小跑倍率；实景移动默认不传 runScale（横纵各向同速）。 */
export const DEFAULT_HUMAN_RUN_SCALE: RunScale = { x: 1.1, y: 1 };

/** 按当前路径段的方向余弦平方插值。只返回标量，斜跑不偏转，折返不改变速度。 */
export function runScaleOf(scale: RunScale | undefined, dx: number, dy: number): number {
  if (!scale) return 1;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return 1;
  const gain = scale.y + (scale.x - scale.y) * (dx * dx / len2);
  return Number.isFinite(gain) && gain > 0 ? gain : 1;
}

/**
 * 将屏幕平面位移 (dx, dy) 还原为 2.5D 地面真实三维路程：
 * 与 perspectiveSpeedScale 配对后，水平走与上下走的步频（步/秒）严格一致。
 */
export function perspectiveGroundDistance(dx: number, dy: number, yScale = PERSPECTIVE_Y_SCALE): number {
  if (yScale <= 0 || Math.abs(dy) < 1e-9) return Math.hypot(dx, dy);
  return Math.hypot(dx, dy / yScale);
}

/**
 * 计算正/背面行走或奔跑时 3D 关节深度（Z）在 2.5D 俯仰镜头下的屏幕纵向投影增量。
 * - 侧面视图返回 0（保持纯矢状面精确投影）；
 * - 步行权重越高、跑步抬肘越少时，前后摆臂在屏幕纵轴的近低远高透视越清晰。
 */
export function project25dArmDepthY(
  joint3d: Vec3,
  view: GaitView,
  weight: number,
  runBlend: number,
): number {
  if (view === 'side' || weight <= 0.002) return 0;
  const camSign = view === 'front' ? 1 : -1;
  // 正交俯视投影：y' = y·cos(α) + camSign·z·sin(α)，增量 = (cos(α) − 1)·y + camSign·z·sin(α)。
  // 面向镜头 (front) 时前摆 (+Z) 离镜头近而微沉、后摆 (-Z) 上抬，且总投影臂长不超过真实骨长；
  // 背向镜头 (back) 符号相反，与对侧腿的 2.5D 景深保持对侧协调。
  const elev = FRONT_BACK_ARM_ELEVATION_SIN * (1 - 0.85 * runBlend);
  const cosElev = Math.sqrt(Math.max(0, 1 - elev * elev));
  return ((cosElev - 1) * joint3d.y + camSign * joint3d.z * elev) * weight;
}

/**
 * 计算侧视近侧袖口随大臂肩部摆角联动的旋转角度（度）。
 * 大臂带动小臂整体摆动时，短袖/泡芙袖同步跟随肩部转动，消除袖口死锁导致“只有小臂在动”的错觉。
 */
export function sleeveSwingAngle(upperArmSwingDeg: number, kind: GaitKind): number {
  const factor = kind === 'walk' ? 0.72 : kind === 'run' ? 0.62 : 0.66;
  return upperArmSwingDeg * factor;
}

export interface QuadrupedTorsoMatrix {
  readonly pivotX: number;
  readonly pivotY: number;
  readonly tx: number;
  readonly ty: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly pitchDeg: number;
  readonly cos: number;
  readonly sin: number;
}

const DEG_TO_RAD = Math.PI / 180;

/** 构建四足动物躯干统一姿态变换矩阵（缩放 → 俯仰旋转 → 起伏/横摆平移） */
export function createQuadrupedTorsoMatrix(
  tx: number,
  ty: number,
  pitchDeg: number,
  scaleX: number,
  scaleY: number,
  pivotX = 50,
  pivotY = 74,
): QuadrupedTorsoMatrix {
  const rad = pitchDeg * DEG_TO_RAD;
  return {
    pivotX,
    pivotY,
    tx,
    ty,
    scaleX,
    scaleY,
    pitchDeg,
    cos: Math.cos(rad),
    sin: Math.sin(rad),
  };
}

/** 将躯干静止局部挂点（肩、髋、颈、尾根）精确映射到当前帧变换后的世界画布坐标 */
export function transformQuadrupedSocket(
  m: QuadrupedTorsoMatrix,
  sx: number,
  sy: number,
): { readonly x: number; readonly y: number } {
  const ox = (sx - m.pivotX) * m.scaleX;
  const oy = (sy - m.pivotY) * m.scaleY;
  return {
    x: m.pivotX + ox * m.cos - oy * m.sin + m.tx,
    y: m.pivotY + ox * m.sin + oy * m.cos + m.ty,
  };
}

/**
 * 四足动物二段腿反向运动学求解：
 * - 起点严格锁定在变换后的躯干内部挂点 (socketX, socketY)；
 * - 踝点严格钳制在二段骨长可达半径内（绝不断裂分离）；
 * - 返回肩髋→膝肘→踝的平滑二次贝塞尔骨骼路径与脚爪落地坐标。
 */
export function solveQuadrupedLimbIK(input: {
  readonly socketX: number;
  readonly socketY: number;
  readonly targetPawX: number;
  readonly targetPawY: number;
  readonly boneLength: number;
  readonly ankleOffsetY?: number;
  readonly bendSign: 1 | -1;
  readonly maxKneeBend: number;
}): {
  readonly sockX: number;
  readonly sockY: number;
  readonly kneeX: number;
  readonly kneeY: number;
  readonly ankleX: number;
  readonly ankleY: number;
  readonly pawX: number;
  readonly pawY: number;
} {
  const ankleOff = input.ankleOffsetY ?? 1.2;
  let dx = input.targetPawX - input.socketX;
  let dy = input.targetPawY - ankleOff - input.socketY;
  const maxReach = Math.max(1, input.boneLength * 2 - 0.35);
  let d = Math.hypot(dx, dy);
  if (d > maxReach) {
    const k = maxReach / d;
    dx *= k;
    dy *= k;
    d = maxReach;
  }
  const safeD = Math.max(0.01, d);
  const rawBend = Math.sqrt(Math.max(0, input.boneLength * input.boneLength - (safeD * safeD) / 4));
  const bend = input.bendSign * Math.min(input.maxKneeBend, rawBend);
  const kneeX = input.socketX + dx / 2 + (bend * dy) / safeD;
  const kneeY = input.socketY + dy / 2 - (bend * dx) / safeD;
  const ankleX = input.socketX + dx;
  const ankleY = input.socketY + dy;
  return {
    sockX: input.socketX,
    sockY: input.socketY,
    kneeX,
    kneeY,
    ankleX,
    ankleY,
    pawX: ankleX,
    pawY: ankleY + ankleOff,
  };
}
