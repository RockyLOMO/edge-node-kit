/**
 * 77 号：局部坐标 u 向人体右侧、v 离地、w 前进。世界位移决定相位，
 * 这里只在相同的相位上解两个髋关节、支撑点和膝盖，不另推时钟。
 */
import type { BodyType, FacingDir } from '../../types';
import { runAnkleForward, sampleStride } from './humanStrideCycle';
import { PERSPECTIVE_Y_SCALE } from './biomechanics';
import {
  GAIT_SPECS, armDriveOf, footCyclePhase, footGrounded, footPitchOf, gaitViewOf, limbTransformsFromPose, torsoTransform,
  type GaitFrame, type GaitFrameInput, type GaitKind, type GaitLegs, type GaitLimb, type GaitSpec, type LegRigRest,
} from './gait';

export const LAB_GAIT_SCALE = .425;
export const STRIDE_ANKLE_HEIGHT = 8;
export const STRIDE_TOE = 16, STRIDE_HEEL = 6;
export const HUMAN_STRIDE_ARM = { shoulderU: 16.2, upper: 29, fore: 24, cameraDeg: 12 } as const;
export interface HumanStrideArm {
  readonly shoulderW: number;
  readonly upperDeg: number;
  readonly forearmDeg: number;
  readonly elbowU: number;
  readonly wristU: number;
}
export interface HumanGait3DPoint { readonly u: number; readonly v: number; readonly w: number }
export interface HumanGait3DProj { readonly x: number; readonly y: number; readonly z: number }
type Side = 'left' | 'right';

export interface HumanGait3DLegPose {
  readonly side: Side;
  readonly index: GaitLimb;
  readonly q: number;
  readonly grounded: boolean;
  readonly hip3: HumanGait3DPoint;
  readonly knee3: HumanGait3DPoint;
  readonly ankle3?: HumanGait3DPoint;
  readonly sole3: HumanGait3DPoint;
  readonly hip: HumanGait3DProj;
  readonly knee: HumanGait3DProj;
  readonly ankle?: HumanGait3DProj;
  readonly sole: HumanGait3DProj;
  readonly kneeInteriorDeg: number;
  readonly footPitchDeg: number;
  readonly heelKick: number;
}
export interface HumanGait3DFrame {
  readonly kind: GaitKind;
  readonly phase: number;
  readonly blend: number;
  readonly headingRad: number;
  readonly hipRisePx: number;
  readonly pelvisSwayPx: number;
  readonly torsoLeanDeg: number;
  readonly skirtSwayDeg: number;
  readonly airborne: boolean;
  readonly legs: Readonly<Record<Side, HumanGait3DLegPose>>;
  readonly arms?: Readonly<Record<Side, HumanStrideArm>>;
}

const skipSpec = {
  ...GAIT_SPECS.skip, stride: 24, stance: .22, hipForwardTrack: .28, lean: 4.5,
  swingLiftPx: 21, swingTuckW: -7, kneeFloorDeg: 124, kneeCeilDeg: 168, swingKneeDeg: 106,
};
type ProjectedSpec = typeof skipSpec;
const strideSpec = (kind: 'walk' | 'run', stride: number, lean: number, heelUp: number, toeUp: number): GaitSpec => {
  const spec = GAIT_SPECS[kind];
  const brake = sampleStride(kind, 0).strike * LAB_GAIT_SCALE / (2 * stride * spec.stance);
  return { ...spec, stride, lean, heelUp, toeUp, brake };
};
export const HUMAN_GAIT3D_SPECS = {
  walk: strideSpec('walk', 25, 4, 35, 13),
  run: strideSpec('run', 46, 16, 46, 6),
  skip: skipSpec,
} as const;

const DEG = Math.PI / 180;
const CENTER = 160;
const FLOOR = 378;
const HIP_Y = 300;
const REST_HEIGHT = FLOOR - HIP_Y;
const DEPTH = .32;
const HALF_HIP = 14;
const HEADING = { down: 0, right: Math.PI / 2, up: Math.PI, left: -Math.PI / 2 };
const finiteOr = (n: number, fallback: number) => Number.isFinite(n) ? n : fallback;
const clamp = (n: number, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, n));
const smooth = (t: number) => t * t * (3 - 2 * t);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const adjacent = (radius: number, x: number) => Math.sqrt(Math.max(0, radius * radius - x * x));

/** Cabinet 斜投影：侧走不压缩纵轴，不把静止脚的景深偏置重复加到原有 SVG 上。 */
export function projectHumanGait3D(p: HumanGait3DPoint, headingRad: number, depthYScale = DEPTH): HumanGait3DProj {
  const s = Math.sin(headingRad), c = Math.cos(headingRad);
  const z = p.u * s + p.w * c;
  return { x: CENTER - p.u * c + p.w * s, y: FLOOR - p.v + z * clamp(finiteOr(depthYScale, DEPTH), .22, .40), z };
}

interface Bones { thigh: number; shin: number }
function bonesOf(rest?: LegRigRest): Bones {
  if (!rest) return { thigh: 39.2, shin: 39.2 };
  return {
    thigh: Math.hypot(rest.kneeX - rest.hipX, rest.kneeY - rest.hipY) || 39.2,
    shin: Math.hypot(rest.soleX - rest.kneeX, rest.soleY - rest.kneeY) || 39.2,
  };
}
function reachAt(b: Bones, kneeDeg: number) {
  return Math.sqrt(b.thigh ** 2 + b.shin ** 2 - 2 * b.thigh * b.shin * Math.cos(kneeDeg * DEG));
}

/** 在髋、脚底和朝前极向量确定的平面内做两段 IK。两端同 u，轴的正交补由横轴与矢状面法线组成。 */
export function solveTwoBoneIK3D(hip: HumanGait3DPoint, sole: HumanGait3DPoint, b: Bones, sign: -1 | 1) {
  const dv = sole.v - hip.v, dw = sole.w - hip.w;
  const d = Math.max(1e-6, Math.hypot(dv, dw));
  const v = dv / d, w = dw / d;
  const along = (b.thigh ** 2 - b.shin ** 2 + d ** 2) / (2 * d);
  const bend = adjacent(b.thigh, along);
  const pole = -6 * w - 40 * v;
  const normal = bend / Math.hypot(1.4, pole);
  const knee = {
    u: hip.u + sign * 1.4 * normal,
    v: hip.v + along * v + pole * normal * w,
    w: hip.w + along * w - pole * normal * v,
  };
  const cos = (b.thigh ** 2 + b.shin ** 2 - d ** 2) / (2 * b.thigh * b.shin);
  return { knee, kneeInteriorDeg: Math.acos(clamp(cos, -1, 1)) / DEG };
}

function specification<T extends GaitSpec>(base: T, external?: GaitSpec): T {
  if (!external || external === base) return base;
  const spec: { -readonly [K in keyof GaitSpec]: GaitSpec[K] } = { ...base };
  for (const key of Object.keys(base) as (keyof GaitSpec)[]) {
    const n = external[key];
    if (n !== undefined && Number.isFinite(n)) spec[key] = n;
  }
  if (spec.stride <= 0) spec.stride = base.stride;
  if (spec.stance <= 0 || spec.stance >= 1) spec.stance = base.stance;
  spec.brake = clamp(spec.brake);
  spec.pushAt = clamp(spec.pushAt, .1, 1);
  return { ...base, ...spec };
}

function footTarget(spec: ProjectedSpec, q: number, span: number, motion: number) {
  const ahead = span * spec.brake;
  const grounded = footGrounded(spec, q);
  if (grounded) {
    const g = q / spec.stance;
    const pitch = g < .18 ? -spec.toeUp * (1 - smooth(g / .18)) : footPitchOf(spec, q);
    return { q, grounded, w: ahead - span * g, lift: 0, pitch: pitch * motion, heelKick: 0 };
  }
  const t = (q - spec.stance) / (1 - spec.stance);
  // Hermite 首尾速度等于支撑脚速度。后收从脚尖离地以后开始，触地前已归零。
  const tangent = -Math.min(4 * span, span * (1 - spec.stance) / spec.stance);
  const w = ahead - span * (1 - smooth(t)) + tangent * t * (1 - t) * (1 - 2 * t);
  const bell = Math.sin(Math.PI * t) ** 2;
  const heelKick = Math.sin(Math.PI * clamp((t - .1) / .55)) ** 2 * motion;
  const pitch = mix(spec.heelUp, -spec.toeUp, smooth(t)) * motion;
  return {
    q, grounded, w: w + spec.swingTuckW * heelKick,
    lift: spec.swingLiftPx * bell * (2 - bell) * motion,
    pitch: pitch + 12 * bell * motion,
    heelKick,
  };
}

type Foot = ReturnType<typeof footTarget>;
interface Cycle {
  spec: ProjectedSpec;
  heading: number;
  sideView: boolean;
  pelvisW: number;
  rise: number;
  length: number;
}

/** 同一骨盆中心每周期起伏两次。跑/跳在双脚离地期间抬高，落地后再屈膝缓冲。 */
function pelvisRise(spec: ProjectedSpec, phase: number, motion: number, length: number) {
  const half = phase * 2 - spec.contactAt;
  const p = half - Math.floor(half);
  const contact = 2 * spec.stance;
  const airborne = p > contact;
  const t = airborne ? (p - contact) / (1 - contact) : p / contact;
  const amplitude = airborne ? 12.5 : -5.5;
  return length * .977 - REST_HEIGHT + amplitude * Math.sin(Math.PI * t) ** 2 * motion;
}

// 在上限前 4px 内用二次曲线接合直线和平台，避免脚踝跨出可达圆时髋部速度突变。
function easeLimit(value: number, limit: number): number {
  const width = Math.min(2, limit);
  if (value < limit - width) return value;
  if (value >= limit + width) return limit;
  return limit - (limit + width - value) ** 2 / (4 * width);
}

/** 转髋吸收双支撑期的跨距差：只挪髋窝，不拖地面支撑点，也不使整个身体跟脚左右冲。 */
function legJoints(c: Cycle, foot: Foot, b: Bones, sign: -1 | 1) {
  const { spec } = c;
  const u = sign * HALF_HIP;
  const maxReach = reachAt(b, spec.kneeCeilDeg);
  const height = (REST_HEIGHT + c.rise) * ((b.thigh + b.shin) / c.length);
  const floor = reachAt(b, foot.grounded ? spec.kneeFloorDeg : spec.swingKneeDeg);
  // 摆动时踝可随髋抬升，允许更大的折膝行程，避免腾空时髋突然追脚。
  // 蹦跳腾空后脚随骨盆离地，横向可达范围不能按站立时的地面强行归零。
  const maxSpan = adjacent(maxReach, Math.min(height - foot.lift, .977 * (b.thigh + b.shin)));
  const forward = foot.w - c.pelvisW;
  const horizontal = Math.sign(forward) * easeLimit(Math.abs(forward), maxSpan);
  // 到达转髋极限后，用脚离地补足摆动余量；支撑期则由髋高让位，支撑点始终 v=0。
  const hipW = clamp(foot.w - horizontal, -HALF_HIP, HALF_HIP);
  const dx = clamp(foot.w - hipW, -.85 * maxReach, .85 * maxReach);
  const drop = clamp(height - foot.lift, adjacent(floor, dx), adjacent(maxReach, dx));
  const hip = { u, v: foot.grounded ? drop : height, w: foot.w - dx };
  const sole = { u, v: foot.grounded ? 0 : Math.max(0, height - drop), w: foot.w };
  const { knee, kneeInteriorDeg } = solveTwoBoneIK3D(hip, sole, b, sign);
  return { hip3: hip, knee3: knee, sole3: sole, kneeInteriorDeg };
}

/**
 * 地面的纵向比例是 0.78，单纯 0.32 斜投影仍会滑掉 59%。
 * 仅正背面把脚底在地面上的位移补偿到真实纵移的 58%，再由髋窝吸收
 * 超出骨长投影范围的余量。优先维持膝的投影，绝不把小腿压成零长。
 */
function projectDepth(c: Cycle, joints: ReturnType<typeof legJoints>, b: Bones) {
  const hip = projectHumanGait3D(joints.hip3, c.heading);
  const knee = projectHumanGait3D(joints.knee3, c.heading);
  const sole = projectHumanGait3D(joints.sole3, c.heading);
  if (c.sideView) return { hip, knee, sole };
  const ground = PERSPECTIVE_Y_SCALE * .58;
  const y = FLOOR + sole.z * ground - joints.sole3.v * .55;
  // 避开 SVG 的 0.05px 平移、0.1° 旋转和 3 位缩放舍入边界。
  const lo = .66, hi = 1.069;
  const hipY = clamp(HIP_Y - c.rise, y - hi * c.length, y - lo * c.length);
  const kneeY = clamp(knee.y,
    Math.max(hipY + lo * b.thigh, y - hi * b.shin),
    Math.min(hipY + hi * b.thigh, y - lo * b.shin));
  return { hip: { ...hip, y: hipY }, knee: { ...knee, y: kneeY }, sole: { ...sole, y } };
}

function solveLeg(c: Cycle, foot: Foot, b: Bones, index: GaitLimb, side: Side): HumanGait3DLegPose {
  const joints = legJoints(c, foot, b, side === 'right' ? 1 : -1);
  return {
    side, index, q: foot.q, grounded: foot.grounded,
    ...joints, ...projectDepth(c, joints, b),
    footPitchDeg: foot.pitch, heelKick: foot.heelKick,
  };
}

/** 画布 a 是近侧腿或正背面的画布左腿。脚印按解剖腿记，换方向只换画布槽。 */
export function strideFootPhase(spec: GaitSpec, phase: number, facing: FacingDir, index: GaitLimb) {
  const rightFirst = facing === 'down' || facing === 'right';
  return footCyclePhase(spec, phase, rightFirst ? (index === 0 ? 1 : 0) : index);
}

const CAMERA = HUMAN_STRIDE_ARM.cameraDeg * DEG;
const THIGH = 39, SHIN = 38;
type StrideKind = 'walk' | 'run';
interface StrideCycle {
  kind: StrideKind;
  spec: GaitSpec;
  phase: number;
  facing: FacingDir;
  motion: number;
  travel: number;
}

/** 侧面平视，正背面俯视。鞋面跟随真实踝点，脚底到踝的垂直距离由鞋跟/鞋尖支点决定。 */
export function strideAnkleHeight(footPitchDeg: number, sideView: boolean) {
  const a = footPitchDeg * DEG;
  const h = STRIDE_ANKLE_HEIGHT * Math.cos(a) + Math.max(-STRIDE_HEEL * Math.sin(a), STRIDE_TOE * Math.sin(a));
  return sideView ? h : h * Math.cos(CAMERA);
}

/** 支撑时踝的地面投影以根位移的反方向等速退行，髋窝吸收参考轨迹的非匀速分量。
 * 离地和着地前在相位域平滑交接，摆动中段直接采用参考谱。 */
function strideTarget(c: StrideCycle, index: GaitLimb) {
  const { spec, phase, facing, kind, motion, travel } = c;
  const q = strideFootPhase(spec, phase, facing, index);
  const key = sampleStride(kind, q, spec.stance);
  const grounded = footGrounded(spec, q);
  const release = (duration: number) => 1 - smooth(clamp((q - spec.stance) / duration));
  const approach = (duration: number) => smooth(clamp(1 - (1 - q) / duration));
  // 正背相机的纵深补偿提前渐入，在脚已前送时接近地面速度，避免临落地才突然加速。
  const depthHold = kind === 'run' ? release(.16) + approach(.12) : release(.10) + approach(.18);
  const strike = travel * spec.stance * spec.brake;
  const ankleW = kind === 'run'
    ? runAnkleForward(q, spec.stance, travel, strike, key.ankleW)
    : mix(key.ankleW, strike - travel * (q > .92 ? q - 1 : q), release(.10) + approach(.08));
  const shift = kind === 'run' ? 7 : 6;
  const hipW = key.hipW + clamp(ankleW - key.ankleW, -shift, shift);
  const pitch = -key.pitch * motion;
  const lift = grounded ? 0 : key.lift * motion;
  const ankleV = lift + strideAnkleHeight(pitch, true);
  return { q, grounded, depthHold, hipW, ankleW, ankleV, pitch, lift, key };
}
type StrideTarget = ReturnType<typeof strideTarget>;

/** 扣除关节横移后，在矢状面求固定长度的正向膝解。 */
function strideJoints(c: StrideCycle, f: StrideTarget, sign: number) {
  const running = c.kind === 'run';
  // 正背面走跑时每条腿沿各自的髋线前后屈伸。先约束三维关节，投影和鞋掌共用这条垂线。
  const straight = gaitViewOf(c.facing) !== 'side';
  const hipU = sign * 8.2;
  const kneeU = straight ? hipU : sign * (running ? 8.5 : 8.8);
  const ankleU = straight ? hipU : sign * (running ? 6 : 7.4);
  const thigh = adjacent(THIGH, kneeU - hipU), shin = adjacent(SHIN, ankleU - kneeU);
  const height = mix(running ? 80 : 82, f.key.height, c.motion);
  // 身高和触地面有约束。步幅超限时先收水平行程，再使髋降至可达圆，避免反膝。
  const reach = thigh + shin - .06;
  const dw = clamp(f.ankleW - f.hipW, -reach * .82, reach * .82);
  const dv = Math.min(height - f.ankleV, adjacent(reach, dw));
  const hip3 = { u: hipU, v: f.ankleV + dv, w: f.ankleW - dw };
  const ankle3 = { u: ankleU, v: f.ankleV, w: f.ankleW };
  const sole3 = { ...ankle3, v: f.lift };
  const d = Math.hypot(dv, dw);
  const along = (thigh ** 2 - shin ** 2 + d ** 2) / (2 * d);
  const bend = adjacent(thigh, along);
  const knee3 = {
    u: kneeU, v: hip3.v + (bend * dw - along * dv) / d,
    w: hip3.w + (along * dw + bend * dv) / d,
  };
  const cos = (THIGH ** 2 + SHIN ** 2 - d ** 2 - (hipU - ankleU) ** 2) / (2 * THIGH * SHIN);
  return { hip3, knee3, ankle3, sole3, kneeInteriorDeg: Math.acos(clamp(cos, -1, 1)) / DEG };
}

function strideLeg(c: StrideCycle, foot: StrideTarget, index: GaitLimb, side: Side): HumanGait3DLegPose {
  const joints = strideJoints(c, foot, side === 'right' ? 1 : -1);
  const sideView = gaitViewOf(c.facing) === 'side';
  const dir = c.facing === 'down' || c.facing === 'right' ? 1 : -1;
  // 12° 俯视骨架与 2.5D 地面并非同一相机。接地时按地面纵移补偿踝点，
  // 一半补偿传到膝，摆动时平滑释放，保留向镜头抬膝的真实缩短。
  // 实验室走跑均按屏幕路程推进，四向 1:1。支撑期跟随其中 94%，给近端腿保留透视收缩。
  const groundFollow = .94;
  // 支撑窗不以髋为中心。围绕支撑行程中点补偿，避免后蹬时单条腿过度拉长。
  const mid = c.travel * c.spec.stance * (c.spec.brake - .5);
  const offset = dir * (foot.ankleW - mid) * (groundFollow - Math.sin(CAMERA)) * foot.depthHold;
  const project = (p: HumanGait3DPoint, weight: number) => sideView
    ? { x: CENTER + dir * p.w, y: FLOOR - p.v, z: dir * p.u }
    : { x: CENTER - dir * p.u, y: FLOOR - p.v * Math.cos(CAMERA) + dir * p.w * Math.sin(CAMERA) + offset * weight, z: dir * p.w };
  return {
    side, index, q: foot.q, grounded: foot.grounded, ...joints,
    hip: project(joints.hip3, 0), knee: project(joints.knee3, .5),
    ankle: project(joints.ankle3, 1), sole: project(joints.sole3, 1),
    footPitchDeg: foot.pitch, heelKick: foot.lift / (c.kind === 'run' ? 36 : 6),
  };
}

function solveStride(c: StrideCycle, blend: number): HumanGait3DFrame {
  const { phase, kind, facing, spec, motion } = c;
  const rightIndex = facing === 'right' || facing === 'down' ? 0 : 1;
  const leftIndex = rightIndex === 0 ? 1 : 0;
  const r = strideTarget(c, rightIndex), l = strideTarget(c, leftIndex);
  const right = strideLeg(c, r, rightIndex, 'right'), left = strideLeg(c, l, leftIndex, 'left');
  const side = gaitViewOf(facing) === 'side';
  const sway = armDriveOf(spec, phase - .06, 1) * blend * motion;
  return {
    kind, phase, blend, headingRad: HEADING[facing], airborne: !r.grounded && !l.grounded,
    legs: { right, left }, arms: { right: r.key.arm, left: l.key.arm },
    hipRisePx: (HIP_Y - (right.hip.y + left.hip.y) / 2) * blend,
    pelvisSwayPx: spec.sway === 0 ? 0 : side ? (right.hip3.w + left.hip3.w) * .5 * blend : sway * (spec.sway ?? 0),
    torsoLeanDeg: side ? spec.lean * motion : 0,
    skirtSwayDeg: sway * (side ? kind === 'walk' ? 4.8 : 8 : kind === 'walk' ? 1.8 : 2.8),
  };
}

/** 把骨架的支撑行程上限转换为当前比例下的世界步距。相位、脚印和投影都使用这个上限。 */
export function reachableHumanStride(kind: 'walk' | 'run', spec: Pick<GaitSpec, 'stride' | 'stance'>, artScale: number): number {
  const supportTravel = kind === 'walk' ? 78 : 70;
  return Math.min(spec.stride, supportTravel * artScale / (2 * spec.stance));
}

/** 蹦跳由真实 rig 提供静止骨长。独立预览无 DOM 时可直接用 39.2 + 39.2 的标准骨架。 */
export function solveHumanGait3D(input: GaitFrameInput & { readonly bodyType?: BodyType }, rest?: GaitLegs): HumanGait3DFrame {
  const { kind, facing } = input;
  const phase = finiteOr(input.phase, 0);
  const blend = clamp(finiteOr(input.blend, 0));
  const motion = clamp(finiteOr(input.motionScale, 1));
  const px = input.pxPerUnit > 0 ? finiteOr(input.pxPerUnit, 1 / .265) : 1 / .265;
  if (kind !== 'skip') {
    const spec = specification(HUMAN_GAIT3D_SPECS[kind], input.spec);
    // 避免异常配比使单脚支撑行程远超两条腿的可达范围。
    const travel = 2 * reachableHumanStride(kind, spec, 1 / px) * px;
    return solveStride({ kind, facing, phase, spec, motion, travel }, blend);
  }
  const spec = specification(skipSpec, input.spec);
  const a = bonesOf(rest?.a), b = bonesOf(rest?.b);
  const length = (a.thigh + a.shin + b.thigh + b.shin) / 2;
  const span = Math.min(2 * spec.stride * spec.stance * px, 1.17 * (length - .6));
  const fa = footTarget(spec, footCyclePhase(spec, phase, 0), span, motion);
  const fb = footTarget(spec, footCyclePhase(spec, phase, 1), span, motion);
  const pelvisW = spec.hipForwardTrack * (fa.w + fb.w) / 2;
  const sideView = gaitViewOf(facing) === 'side';
  const rise = pelvisRise(spec, phase, motion, length);
  const c = { spec, heading: HEADING[facing], sideView, pelvisW, rise, length };
  const nearRight = facing === 'down' || facing === 'right';
  const first = solveLeg(c, fa, a, 0, nearRight ? 'right' : 'left');
  const second = solveLeg(c, fb, b, 1, nearRight ? 'left' : 'right');
  const sway = armDriveOf(spec, phase - .06, 1) * blend * motion;
  const centerRise = sideView ? rise : HIP_Y - (first.hip.y + second.hip.y) / 2;
  return {
    kind, phase, blend, headingRad: c.heading, airborne: !fa.grounded && !fb.grounded,
    legs: nearRight ? { right: first, left: second } : { right: second, left: first },
    hipRisePx: centerRise * blend, pelvisSwayPx: spec.sway === 0 ? 0 : sideView ? pelvisW * blend : sway * (spec.sway ?? 0),
    torsoLeanDeg: sideView ? spec.lean * motion : 0,
    skirtSwayDeg: sway * (sideView ? 8 : 2.8),
  };
}

/** 左视图外层已经镜像；侧面深度只抵消当前这条腿的静止偏置。 */
function rigLeg(leg: HumanGait3DLegPose, rest: LegRigRest, facing: FacingDir, weight: number) {
  const side = gaitViewOf(facing) === 'side';
  const sign = facing === 'left' ? -1 : 1;
  // 正背走跑的整条腿向中线平移，间距收窄 11%。与起停权重一起渐入，不改变骨长或鞋朝向。
  const lane = !side && leg.ankle ? mix(rest.hipX, CENTER, .11) : rest.hipX;
  const dx = lane - (side ? CENTER : leg.hip.x);
  const dy = rest.soleY - FLOOR - (side && !leg.ankle ? leg.sole.z * DEPTH : 0);
  const x = (start: number, p: HumanGait3DProj) => mix(start, CENTER + (p.x - CENTER) * sign + dx, weight);
  const y = (start: number, p: HumanGait3DProj) => mix(start, p.y + dy, weight);
  const end = leg.ankle ?? leg.sole;
  const anchor = leg.ankle ? { ...rest, soleY: rest.soleY - STRIDE_ANKLE_HEIGHT } : rest;
  return limbTransformsFromPose(anchor, {
    hipX: x(rest.hipX, leg.hip), hipY: y(rest.hipY, leg.hip),
    kneeX: x(rest.kneeX, leg.knee), kneeY: y(rest.kneeY, leg.knee),
    soleX: x(anchor.soleX, end), soleY: y(anchor.soleY, end),
  }, leg.footPitchDeg * weight, side, leg.ankle ? 'ankle' : 'sole');
}

export function humanGait3DToGaitFrame(frame: HumanGait3DFrame, rest: GaitLegs, facing: FacingDir): GaitFrame {
  const { legs, blend, hipRisePx, pelvisSwayPx, torsoLeanDeg } = frame;
  const view = gaitViewOf(facing);
  const first = legs.right.index === 0 ? legs.right : legs.left;
  const second = legs.right.index === 1 ? legs.right : legs.left;
  const torso = torsoTransform(hipRisePx, torsoLeanDeg, view, blend, rest.a.hipX, rest.a.hipY);
  return {
    view, hipRise: hipRisePx,
    torso: blend > .002 ? `translate(${pelvisSwayPx.toFixed(2)} 0) ${torso}` : '',
    legs: [rigLeg(first, rest.a, facing, blend), rigLeg(second, rest.b, facing, blend)],
  };
}
