/**
 * 77 号：局部坐标 u 向人体右侧、v 离地、w 前进。世界位移决定相位，
 * 这里只在相同的相位上解两个髋关节、支撑点和膝盖，不另推时钟。
 */
import type { BodyType, FacingDir } from '../../types';
import { PERSPECTIVE_Y_SCALE } from './biomechanics';
import {
  GAIT_SPECS, armDriveOf, footCyclePhase, footGrounded, footPitchOf, gaitViewOf, limbTransformsFromPose, torsoTransform,
  type GaitFrame, type GaitFrameInput, type GaitKind, type GaitLegs, type GaitLimb, type GaitSpec, type LegRigRest,
} from './gait';

export type HumanGaitSolverMode = 'legacy-2d' | 'projected-3d';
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
  readonly sole3: HumanGait3DPoint;
  readonly hip: HumanGait3DProj;
  readonly knee: HumanGait3DProj;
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
}

interface ProjectedSpec extends GaitSpec {
  readonly hipForwardTrack: number;
  readonly swingLiftPx: number;
  readonly swingTuckW: number;
  readonly kneeFloorDeg: number;
  readonly kneeCeilDeg: number;
  readonly swingKneeDeg: number;
}
export const HUMAN_GAIT3D_SPECS: Readonly<Record<GaitKind, ProjectedSpec>> = {
  walk: {
    ...GAIT_SPECS.walk, stride: 21, stance: .56, hipForwardTrack: .18, lean: 3.5,
    swingLiftPx: 14.5, swingTuckW: -5, toeUp: 13, heelUp: 28, pushAt: .72,
    kneeFloorDeg: 148, kneeCeilDeg: 166, swingKneeDeg: 126,
  },
  run: {
    ...GAIT_SPECS.run, stride: 38, stance: .30, hipForwardTrack: .24, lean: 9.5,
    swingLiftPx: 25, swingTuckW: -12, toeUp: 5, heelUp: 38, pushAt: .64,
    kneeFloorDeg: 132, kneeCeilDeg: 168, swingKneeDeg: 100,
  },
  skip: {
    ...GAIT_SPECS.skip, stride: 24, stance: .22, hipForwardTrack: .28, lean: 4.5,
    swingLiftPx: 21, swingTuckW: -7, kneeFloorDeg: 124, kneeCeilDeg: 168, swingKneeDeg: 106,
  },
};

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

function specification(kind: GaitKind, external?: GaitSpec): ProjectedSpec {
  const base = HUMAN_GAIT3D_SPECS[kind];
  if (!external || external === base) return base;
  const spec = { ...base };
  for (const key of Object.keys(base) as (keyof GaitSpec)[]) {
    const n = external[key];
    if (n !== undefined && Number.isFinite(n)) spec[key] = n;
  }
  if (spec.stride <= 0) spec.stride = base.stride;
  if (spec.stance <= 0 || spec.stance >= 1) spec.stance = base.stance;
  spec.brake = clamp(spec.brake);
  spec.pushAt = clamp(spec.pushAt, .1, 1);
  return spec;
}

function footTarget(kind: GaitKind, spec: ProjectedSpec, q: number, span: number, motion: number) {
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
    pitch: pitch + (kind === 'skip' ? 12 * bell * motion : (kind === 'run' ? 22 : 9) * heelKick),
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
function pelvisRise(kind: GaitKind, spec: ProjectedSpec, phase: number, motion: number, length: number) {
  const half = phase * 2 - spec.contactAt;
  const p = half - Math.floor(half);
  if (kind === 'walk') {
    const arch = Math.sin(Math.PI * (p - (spec.stance - .5))) ** 2;
    return length * .967 - REST_HEIGHT - 4.1 * (1 - arch * motion);
  }
  const contact = 2 * spec.stance;
  const airborne = p > contact;
  const t = airborne ? (p - contact) / (1 - contact) : p / contact;
  const amplitude = kind === 'skip' ? (airborne ? 12.5 : -5.5) : (airborne ? 3.5 : -4);
  return length * (kind === 'skip' ? .977 : .923) - REST_HEIGHT + amplitude * Math.sin(Math.PI * t) ** 2 * motion;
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

/** 真实 rig 提供静止骨长。独立预览无 DOM 时可直接用 39.2 + 39.2 的标准骨架。 */
export function solveHumanGait3D(input: GaitFrameInput & { readonly bodyType?: BodyType }, rest?: GaitLegs): HumanGait3DFrame {
  const { kind, facing } = input;
  const spec = specification(kind, input.spec);
  const phase = finiteOr(input.phase, 0);
  const blend = clamp(finiteOr(input.blend, 0));
  const motion = clamp(finiteOr(input.motionScale, 1));
  const px = input.pxPerUnit > 0 ? finiteOr(input.pxPerUnit, 1 / .265) : 1 / .265;
  const a = bonesOf(rest?.a), b = bonesOf(rest?.b);
  const length = (a.thigh + a.shin + b.thigh + b.shin) / 2;
  const span = Math.min(2 * spec.stride * spec.stance * px, 1.17 * (length - .6));
  const fa = footTarget(kind, spec, footCyclePhase(spec, phase, 0), span, motion);
  const fb = footTarget(kind, spec, footCyclePhase(spec, phase, 1), span, motion);
  const pelvisW = spec.hipForwardTrack * (fa.w + fb.w) / 2;
  const sideView = gaitViewOf(facing) === 'side';
  const rise = pelvisRise(kind, spec, phase, motion, length);
  const c = { spec, heading: HEADING[facing], sideView, pelvisW, rise, length };
  const nearRight = facing === 'down' || facing === 'right';
  const first = solveLeg(c, fa, a, 0, nearRight ? 'right' : 'left');
  const second = solveLeg(c, fb, b, 1, nearRight ? 'left' : 'right');
  const sway = armDriveOf(spec, phase - .06, 1) * blend * motion;
  const centerRise = sideView ? rise : HIP_Y - (first.hip.y + second.hip.y) / 2;
  return {
    kind, phase, blend, headingRad: c.heading, airborne: !fa.grounded && !fb.grounded,
    legs: nearRight ? { right: first, left: second } : { right: second, left: first },
    hipRisePx: centerRise * blend, pelvisSwayPx: sideView ? pelvisW * blend : sway * (spec.sway ?? 0),
    torsoLeanDeg: sideView ? spec.lean * motion : 0,
    skirtSwayDeg: sway * (sideView ? kind === 'walk' ? 4.8 : 8 : kind === 'walk' ? 1.8 : 2.8),
  };
}

/** 左视图外层已经镜像；侧面深度只抵消当前这条腿的静止偏置。 */
function rigLeg(leg: HumanGait3DLegPose, rest: LegRigRest, facing: FacingDir, weight: number) {
  const side = gaitViewOf(facing) === 'side';
  const sign = facing === 'left' ? -1 : 1;
  const dx = rest.hipX - (side ? CENTER : leg.hip.x);
  const dy = rest.soleY - FLOOR - (side ? leg.sole.z * DEPTH : 0);
  const x = (start: number, p: HumanGait3DProj) => mix(start, CENTER + (p.x - CENTER) * sign + dx, weight);
  const y = (start: number, p: HumanGait3DProj) => mix(start, p.y + dy, weight);
  return limbTransformsFromPose(rest, {
    hipX: x(rest.hipX, leg.hip), hipY: y(rest.hipY, leg.hip),
    kneeX: x(rest.kneeX, leg.knee), kneeY: y(rest.kneeY, leg.knee),
    soleX: x(rest.soleX, leg.sole), soleY: y(rest.soleY, leg.sole),
  }, leg.footPitchDeg * weight, side);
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
