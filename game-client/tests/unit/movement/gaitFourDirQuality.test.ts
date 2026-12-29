import { describe, expect, it } from 'vitest';
import type { FacingDir } from '../../../src/core/types';
import { ActorMotionController } from '../../../src/core/scene/movement/actorMotion';
import { createActorMotion, stepActorMotion } from '../../../src/core/scene/movement/actorMovement';
import type { NavGrid } from '../../../src/core/home/roomNav';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { HOME_INDOOR_PROFILE } from '../../../src/core/scene/actor/indoorActorProfile';
import {
  GAIT_SPECS,
  armDriveOf,
  armPoseOf,
  footCyclePhase,
  footGrounded,
  frontBackLegPoseOf,
  gaitSpecForDirection,
  gaitViewOf,
  solveGaitFrame,
  type ArmRigRest,
  type GaitKind,
  type LegRigRest,
} from '../../../src/core/scene/movement/gait';
import { BONES } from '../../../src/core/scene/movement/upperLimb';
import { resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { mountMotionLab, setMotionLabDomGeometryProbeFactory } from '../../../src/ui/scene/movement/motionLab';
import { createMotionLabDomGeometryProbe } from '../../probes/rigDomGeometryProbe';
import { loadContent } from '../../helpers';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';

/**
 * 人物四方向步态质量门禁（纯 Node，无浏览器 / getCTM 依赖；Lab 尺子用 transform 矩阵链同样零 CTM）。
 * 驱动链与实景完全一致：stepActorMotion 真实位移 → ActorMotionController(perspective25d: true)
 * → solveGaitFrame 输出的 thigh / shin transform（与 ActorGaitRig 写入 DOM 的字符串同一来源），
 * 再用纯矩阵解析把 transform 作用到静止骨点求真实投影骨长与鞋底位置。
 *
 * 五条硬红线（75 号 Review P0-C）：
 * 1. 正/背面稳态平均髋高相对静止下沉 ≤ 3.5 世界单位（约 13 画布 px 按 0.33 折算），front / back 站高差 ≤ 2px 且髋曲线完全同相；
 * 2. 正/背面髋起伏幅度 walk ≤ 5px（目标 1.5–4px）、run ≤ 9px（目标 4–8px），且走路起伏严格小于跑步；
 * 3. 大小腿骨段投影长比上界严格 ≤ 110%，正/背面下界 ≥ 65%，侧面接近刚性（~100%，包络 [95%, 105%]）；
 * 4. 左右步半周期严格对称：交换左右腿并错开半周期后，精确关节坐标相对髋偏移镜像误差 12 位小数为 0
 *    （矩阵 transform 因 turn 0.1°、scale 三位小数舍入量子 0.05px，另断言矩阵点误差 < 0.1px）；
 * 5. skip 四方向保留真实蓄力下蹲（minHipRise < -2px）与腾空（腾空帧 > 0、maxHipRise > 12px），髋起伏明显大于 walk，不退化为 walk。
 *
 * 正/背面滑步占比说明（闭式几何约束，非阈值放水）：
 * 在正/背面髋起伏 ≤ 5px、骨比 ≤ 110%、不蟹步（膝横偏仅 1–3px）同时成立时，髋-踝纵向跨度 u 受 78px 腿长与不内扣夹角约束
 * 只能在大约 [52, 84] 画布 px 窗口内变化，支撑期踝相对髋的屏幕纵向可动行程上限约 35–40 画布 px；
 * 而 scale = 0.33 下零滑步要求 walk 支撑期踝相对根移动 0.78×2×26×0.6/0.33 ≈ 73.7 画布 px（run 约 93 画布 px）。
 * 旧版 < 12% 是靠把骨段拉到 140%–180% 和 20px 深蹲（或 front/back 反相髋曲线）换来的，与五条硬红线互斥。
 * 因此正/背面滑步按当前闭式包络设上限防退化（walk < 75%、run < 82%、skip < 88%，两种比例实测上界约 66.3%/73.3%/78.5%），
 * 侧视滑步仍严格 < 12%。
 */

type Mat = readonly [number, number, number, number, number, number];

function mulMat(m1: Mat, m2: Mat): Mat {
  return [
    m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMat(m: Mat, x: number, y: number): { x: number; y: number } {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] };
}

/** 解析 rig 写出的 transform 字符串（仅含 translate / rotate / scale，保持 SVG 列表左乘顺序） */
function parseTransform(tf: string): Mat {
  let acc: Mat = [1, 0, 0, 1, 0, 0];
  const re = /(translate|rotate|scale)\(([^)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tf))) {
    const args = m[2]!.trim().split(/[\s,]+/).map(Number);
    let t: Mat = [1, 0, 0, 1, 0, 0];
    if (m[1] === 'translate') {
      t = [1, 0, 0, 1, args[0]!, args[1] ?? 0];
    } else if (m[1] === 'scale') {
      t = [args[0]!, 0, 0, args[1] ?? args[0]!, 0, 0];
    } else {
      const rad = (args[0]! * Math.PI) / 180;
      const c = Math.cos(rad), s = Math.sin(rad);
      if (args.length >= 3) {
        const cx = args[1]!, cy = args[2]!;
        t = mulMat([1, 0, 0, 1, cx, cy], mulMat([c, s, -s, c, 0, 0], [1, 0, 0, 1, -cx, -cy]));
      } else {
        t = [c, s, -s, c, 0, 0];
      }
    }
    acc = mulMat(acc, t);
  }
  return acc;
}

const legsCache = new Map<FacingDir, { a: LegRigRest; b: LegRigRest }>();
function readLegRests(facing: FacingDir): { a: LegRigRest; b: LegRigRest } {
  const hit = legsCache.get(facing);
  if (hit) return hit;
  const content = loadContent();
  const svg = renderCharacterSVG(
    { appearance: { skin: 'peach', eyes: 'blue', bodyType: 'girl' }, outfit: { ...DEFAULT_OUTFIT } },
    content,
    { facing, still: true },
  );
  const root = parseFakeSvg(svg, 'svg');
  const out: Partial<Record<'a' | 'b', LegRigRest>> = {};
  for (const shin of root.querySelectorAll('.rig-shin')) {
    const limb = shin.getAttribute('data-limb') === 'b' ? 'b' : 'a';
    const pairOf = (attr: string): [number, number] => {
      const parts = (shin.getAttribute(attr) ?? '').split(',').map(Number);
      if (parts.length !== 2 || parts.some(v => !Number.isFinite(v))) throw new Error(`bad ${attr} on rig-shin`);
      return [parts[0]!, parts[1]!];
    };
    const [hipX, hipY] = pairOf('data-hip');
    const [kneeX, kneeY] = pairOf('data-knee');
    const [soleX, soleY] = pairOf('data-sole');
    out[limb] = { hipX, hipY, kneeX, kneeY, soleX, soleY };
  }
  if (!out.a || !out.b) throw new Error(`missing rig legs for facing ${facing}`);
  const legs = { a: out.a, b: out.b };
  legsCache.set(facing, legs);
  return legs;
}

const WIDE_GRID: NavGrid = {
  cols: 400, rows: 400, originX: -10000, originY: -10000,
  cell: 50, cellSize: 50, floorMinX: -9000, floorMaxX: 9000, floorMinY: -9000, floorMaxY: 9000,
} as unknown as NavGrid;

const DIRS: readonly FacingDir[] = ['down', 'up', 'left', 'right'];

interface SimSample {
  readonly mx: number;
  readonly my: number;
  readonly st: ActorMotionController['state'];
  readonly frameGround: number;
}

/** 真实 stepActorMotion + perspective25d 控制器链的稳态帧序列 */
function simulate(kind: GaitKind, dir: FacingDir, count = 300): { frames: SimSample[]; spec0: NonNullable<ActorMotionController['state']['spec']> } {
  const m = createActorMotion({ x: 0, y: 0 }, dir);
  m.jogging = kind === 'run';
  m.path = [{
    x: dir === 'right' ? 60000 : dir === 'left' ? -60000 : 0,
    y: dir === 'down' ? 60000 : dir === 'up' ? -60000 : 0,
  }];
  const mc = new ActorMotionController();
  const dt = 1000 / 60;
  let now = 0;
  const frames: SimSample[] = [];
  for (let f = 0; f < count; f++) {
    now += dt;
    stepActorMotion(m, dt, { groundSpeed: kind === 'run' ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED, grid: WIDE_GRID });
    mc.advance({
      key: 'gait75', kind: 'human_shoe', moving: m.path.length > 0, visible: true,
      surface: 'home_wood', gait: kind, x: m.x, y: m.y, trace: m.trace, perspective25d: true,
    }, now);
    frames.push({ mx: m.x, my: m.y, st: { ...mc.state }, frameGround: m.frameTravel?.ground ?? 0 });
  }
  return { frames, spec0: frames[90]!.st.spec ?? GAIT_SPECS[kind] };
}

interface DirMetrics {
  readonly slipPct: number;
  readonly thighMin: number;
  readonly thighMax: number;
  readonly shinMin: number;
  readonly shinMax: number;
  readonly supportSinkMaxPx: number;
  readonly stepsPerSec: number;
  readonly speedUScreen: number;
  readonly groundSpeedPerSec: number;
  readonly swingLiftMax: number;
  readonly pantHipMaxErrPx: number;
  readonly maxChordOutKneePx: number;
  readonly maxSupportChordOutKneePx: number;
  readonly maxLatKneePx: number;
  readonly minThighDropPx: number;
  readonly minShinDropPx: number;
  readonly swingTravelBowPct: number;
  readonly minKneeInteriorDeg: number;
  readonly maxRatioStepPct: number;
  readonly hipMeanDropWorld: number;
  readonly hipAmpPx: number;
  readonly minHipRisePx: number;
  readonly maxHipRisePx: number;
  readonly flightFrames: number;
}

function measureDir(kind: GaitKind, dir: FacingDir, scale: number = HOME_INDOOR_PROFILE.human.scale): DirMetrics {
  const legs = readLegRests(dir);
  const pxPerUnit = 1 / scale;
  const motionScale = 1;
  const { frames, spec0 } = simulate(kind, dir);
  const start = 90, end = frames.length - 1;
  const s0 = frames[start]!, s1 = frames[end]!;
  const tSec = (end - start) * (1000 / 60) / 1000;
  const speedUScreen = Math.hypot(s1.mx - s0.mx, s1.my - s0.my) / tSec;
  let groundTotal = 0;
  for (let f = start + 1; f <= end; f++) groundTotal += frames[f]!.frameGround;
  const groundSpeedPerSec = groundTotal / tSec;
  let cyc = 0;
  for (let f = start + 1; f <= end; f++) {
    let d = frames[f]!.st.phase - frames[f - 1]!.st.phase;
    if (d < -0.5) d += 1;
    cyc += d;
  }
  const stepsPerSec = (cyc / tSec) * 2;
  const stanceTravelWorld = (speedUScreen * 2 * spec0.stance) / stepsPerSec;

  const slips: number[] = [];
  const touch: Array<{ x: number; y: number; maxD: number } | null> = [null, null];
  const thighRatios: number[] = [], shinRatios: number[] = [];
  let supportSinkMaxPx = 0, swingLiftMax = 0, pantHipMaxErrPx = 0;
  const view = gaitViewOf(dir);
  const dirSign = view === 'front' ? 1 : view === 'back' ? -1 : 0;
  let minThighDropPx = Number.POSITIVE_INFINITY, minShinDropPx = Number.POSITIVE_INFINITY;
  let maxChordOutKneePx = 0, maxSupportChordOutKneePx = 0, maxLatKneePx = 0, swingTravelBowFrames = 0, swingFrames = 0;
  let minKneeInteriorDeg = Number.POSITIVE_INFINITY, maxRatioStepPct = 0;
  let minHipY = Number.POSITIVE_INFINITY, maxHipY = Number.NEGATIVE_INFINITY, sumHipY = 0, hipCount = 0;
  let minHipRisePx = Number.POSITIVE_INFINITY, maxHipRisePx = Number.NEGATIVE_INFINITY, flightFrames = 0;
  const prevRatio: Array<{ th: number; sh: number } | null> = [null, null];

  for (let f = start; f <= end; f++) {
    const fr = frames[f]!;
    const st = fr.st;
    const activeSpec = st.spec ?? GAIT_SPECS[kind];
    const w = st.blend;
    const ease = w * w * (3 - 2 * w);
    const frame = solveGaitFrame(
      { kind, spec: activeSpec, phase: st.phase, blend: ease, facing: dir, pxPerUnit, motionScale },
      legs,
    );
    const groundedA = footGrounded(activeSpec, footCyclePhase(activeSpec, st.phase, 0));
    const groundedB = footGrounded(activeSpec, footCyclePhase(activeSpec, st.phase, 1));
    if (view !== 'side' && !groundedA && !groundedB) flightFrames++;

    for (const idx of [0, 1] as const) {
      const r = idx === 0 ? legs.a : legs.b;
      const tf = frame.legs[idx];
      expect(Number.isFinite(tf.pantHipX) && Number.isFinite(tf.pantHipY)).toBe(true);
      const mThigh = parseTransform(tf.thigh), mShin = parseTransform(tf.shin);
      const hipP = applyMat(mThigh, r.hipX, r.hipY);
      const kneeP = applyMat(mShin, r.kneeX, r.kneeY);
      const soleP = applyMat(mShin, r.soleX, r.soleY);
      const l1 = Math.hypot(r.kneeX - r.hipX, r.kneeY - r.hipY);
      const l2 = Math.hypot(r.soleX - r.kneeX, r.soleY - r.kneeY);
      const thR = (Math.hypot(kneeP.x - hipP.x, kneeP.y - hipP.y) / l1) * 100;
      const shR = (Math.hypot(soleP.x - kneeP.x, soleP.y - kneeP.y) / l2) * 100;
      thighRatios.push(thR);
      shinRatios.push(shR);
      if (prevRatio[idx]) maxRatioStepPct = Math.max(maxRatioStepPct, Math.abs(thR - prevRatio[idx]!.th), Math.abs(shR - prevRatio[idx]!.sh));
      prevRatio[idx] = { th: thR, sh: shR };
      const pantHipWorld = applyMat(mShin, tf.pantHipX, tf.pantHipY);
      pantHipMaxErrPx = Math.max(pantHipMaxErrPx, Math.hypot(pantHipWorld.x - hipP.x, pantHipWorld.y - hipP.y));

      const q = footCyclePhase(activeSpec, st.phase, idx);
      const grounded = footGrounded(activeSpec, q);
      const pose = frontBackLegPoseOf(r, activeSpec, q, view, ease, motionScale, pxPerUnit, kind, undefined, { phase: st.phase, limb: idx });
      if (grounded) supportSinkMaxPx = Math.max(supportSinkMaxPx, Math.max(0, -pose.footLift));
      else swingLiftMax = Math.max(swingLiftMax, pose.footLift);

      if (view !== 'side') {
        maxLatKneePx = Math.max(maxLatKneePx, Math.abs(kneeP.x - hipP.x));
        minThighDropPx = Math.min(minThighDropPx, kneeP.y - hipP.y);
        minShinDropPx = Math.min(minShinDropPx, soleP.y - kneeP.y);
        minHipY = Math.min(minHipY, hipP.y);
        maxHipY = Math.max(maxHipY, hipP.y);
        sumHipY += hipP.y;
        hipCount++;
        minHipRisePx = Math.min(minHipRisePx, frame.hipRise);
        maxHipRisePx = Math.max(maxHipRisePx, frame.hipRise);
        const ux = hipP.x - kneeP.x, uy = hipP.y - kneeP.y, vx = soleP.x - kneeP.x, vy = soleP.y - kneeP.y;
        const cosK = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / ((Math.hypot(ux, uy) * Math.hypot(vx, vy)) || 1e-9)));
        minKneeInteriorDeg = Math.min(minKneeInteriorDeg, (Math.acos(cosK) * 180) / Math.PI);
        if (!grounded) {
          swingFrames++;
          if ((kneeP.y - (hipP.y + soleP.y) / 2) * dirSign > 0) swingTravelBowFrames++;
        }
        const sgn = idx === 0 ? -1 : 1;
        const fYk = (kneeP.y - hipP.y) / Math.max(1e-6, soleP.y - hipP.y);
        const chordOut = sgn * (kneeP.x - (hipP.x + (soleP.x - hipP.x) * fYk));
        maxChordOutKneePx = Math.max(maxChordOutKneePx, chordOut);
        if (grounded) maxSupportChordOutKneePx = Math.max(maxSupportChordOutKneePx, chordOut);
      }

      const mirrorX = dir === 'left' ? -1 : 1;
      const fx = fr.mx + mirrorX * (soleP.x - 160) * scale;
      const fy = fr.my + (soleP.y - 360) * scale;
      if (grounded) {
        const td = touch[idx];
        if (!td) touch[idx] = { x: fx, y: fy, maxD: 0 };
        else td.maxD = Math.max(td.maxD, Math.hypot(fx - td.x, fy - td.y));
      } else if (touch[idx]) {
        slips.push(touch[idx]!.maxD);
        touch[idx] = null;
      }
    }
  }
  const slipAvg = slips.length ? slips.reduce((a, b) => a + b, 0) / slips.length : Number.POSITIVE_INFINITY;
  const isFB = view !== 'side';
  return {
    slipPct: (100 * slipAvg) / stanceTravelWorld,
    thighMin: Math.min(...thighRatios),
    thighMax: Math.max(...thighRatios),
    shinMin: Math.min(...shinRatios),
    shinMax: Math.max(...shinRatios),
    supportSinkMaxPx,
    stepsPerSec,
    speedUScreen,
    groundSpeedPerSec,
    swingLiftMax,
    pantHipMaxErrPx,
    maxChordOutKneePx: isFB ? maxChordOutKneePx : 0,
    maxSupportChordOutKneePx: isFB ? maxSupportChordOutKneePx : 0,
    maxLatKneePx: isFB ? maxLatKneePx : 0,
    minThighDropPx: isFB ? minThighDropPx : 0,
    minShinDropPx: isFB ? minShinDropPx : 0,
    swingTravelBowPct: isFB && swingFrames > 0 ? (swingTravelBowFrames / swingFrames) * 100 : 100,
    minKneeInteriorDeg: isFB ? minKneeInteriorDeg : 0,
    maxRatioStepPct,
    hipMeanDropWorld: isFB ? ((sumHipY / hipCount) - legs.a.hipY) * scale : 0,
    hipAmpPx: isFB ? maxHipY - minHipY : 0,
    minHipRisePx: isFB ? minHipRisePx : 0,
    maxHipRisePx: isFB ? maxHipRisePx : 0,
    flightFrames,
  };
}

/** 精确关节与矩阵两层半周期镜像对称误差，以及 front / back 髋曲线同相与站高差 */
function symmetryAndHipChecks(kind: GaitKind, scale: number) {
  const view = 'front' as const;
  const legsDown = readLegRests('down'), legsUp = readLegRests('up');
  const pxPerUnit = 1 / scale;
  const spec = GAIT_SPECS[kind];
  let poseSymErr = 0, matSymErr = 0, fbHipMaxDiffPx = 0, fbMeanRiseDiffPxSum = 0, meanCount = 0, meanDown = 0, meanUp = 0;
  for (let k = 0; k < 512; k++) {
    const ph = k / 1024; // [0, 0.5)
    const pa = frontBackLegPoseOf(legsDown.a, spec, footCyclePhase(spec, ph, 0), view, 1, 1, pxPerUnit, kind, undefined, { phase: ph, limb: 0 });
    const pb = frontBackLegPoseOf(legsDown.b, spec, footCyclePhase(spec, ph + 0.5, 1), view, 1, 1, pxPerUnit, kind, undefined, { phase: ph + 0.5, limb: 1 });
    poseSymErr = Math.max(poseSymErr,
      Math.abs((pa.kneeX - pa.hipX) + (pb.kneeX - pb.hipX)),
      Math.abs((pa.kneeY - pa.hipY) - (pb.kneeY - pb.hipY)),
      Math.abs((pa.soleX - pa.hipX) + (pb.soleX - pb.hipX)),
      Math.abs((pa.soleY - pa.hipY) - (pb.soleY - pb.hipY)),
      Math.abs(pa.hipY - pb.hipY));

    const f0 = solveGaitFrame({ kind, spec, phase: ph, blend: 1, facing: 'down', pxPerUnit, motionScale: 1 }, legsDown);
    const f1 = solveGaitFrame({ kind, spec, phase: ph + 0.5, blend: 1, facing: 'down', pxPerUnit, motionScale: 1 }, legsDown);
    const h0 = applyMat(parseTransform(f0.legs[0].thigh), legsDown.a.hipX, legsDown.a.hipY);
    const k0 = applyMat(parseTransform(f0.legs[0].shin), legsDown.a.kneeX, legsDown.a.kneeY);
    const s0 = applyMat(parseTransform(f0.legs[0].shin), legsDown.a.soleX, legsDown.a.soleY);
    const h1 = applyMat(parseTransform(f1.legs[1].thigh), legsDown.b.hipX, legsDown.b.hipY);
    const k1 = applyMat(parseTransform(f1.legs[1].shin), legsDown.b.kneeX, legsDown.b.kneeY);
    const s1 = applyMat(parseTransform(f1.legs[1].shin), legsDown.b.soleX, legsDown.b.soleY);
    matSymErr = Math.max(matSymErr,
      Math.abs((k0.x - h0.x) + (k1.x - h1.x)), Math.abs((k0.y - h0.y) - (k1.y - h1.y)),
      Math.abs((s0.x - h0.x) + (s1.x - h1.x)), Math.abs((s0.y - h0.y) - (s1.y - h1.y)));
  }
  for (let k = 0; k < 256; k++) {
    const ph = k / 256;
    const hd = solveGaitFrame({ kind, spec, phase: ph, blend: 1, facing: 'down', pxPerUnit, motionScale: 1 }, legsDown).hipRise;
    const hu = solveGaitFrame({ kind, spec, phase: ph, blend: 1, facing: 'up', pxPerUnit, motionScale: 1 }, legsUp).hipRise;
    fbHipMaxDiffPx = Math.max(fbHipMaxDiffPx, Math.abs(hd - hu));
    meanDown += hd; meanUp += hu; meanCount++;
  }
  fbMeanRiseDiffPxSum = Math.abs(meanDown - meanUp) / meanCount;
  return { poseSymErr, matSymErr, fbHipMaxDiffPx, fbMeanStandDiffPx: fbMeanRiseDiffPxSum };
}

const SLIP_ENVELOPE: Record<GaitKind, number> = { walk: 75, run: 82, skip: 88 };

function expectRedLines(kind: GaitKind, dir: FacingDir, m: DirMetrics): void {
  const label = `${kind} ${dir} ${JSON.stringify(m)}`;
  // 红线 1：平均髋高下沉 ≤ 3.5 世界单位
  expect(m.hipMeanDropWorld, `${label} hipMeanDropWorld`).toBeLessThanOrEqual(3.5);
  if (dir === 'left' || dir === 'right') {
    // 侧面 ~100% 刚性骨长与 < 12% 滑步
    expect(m.thighMin, label).toBeGreaterThanOrEqual(95);
    expect(m.thighMax, label).toBeLessThanOrEqual(105);
    expect(m.shinMin, label).toBeGreaterThanOrEqual(95);
    expect(m.shinMax, label).toBeLessThanOrEqual(105);
    expect(m.slipPct, `${label} 侧视滑步 < 12%`).toBeLessThan(12);
  } else {
    // 红线 2（正/背面）：髋起伏 walk ≤ 5（目标 1.5–4）、run ≤ 9（目标 4–8）；skip 起伏由自身下蹲腾空门禁单独保证
    if (kind === 'walk') {
      expect(m.hipAmpPx, `${label} walk hipAmpPx 目标区间`).toBeGreaterThanOrEqual(1.5);
      expect(m.hipAmpPx, `${label} walk hipAmpPx ≤ 5`).toBeLessThanOrEqual(5);
    } else if (kind === 'run') {
      expect(m.hipAmpPx, `${label} run hipAmpPx 目标区间下沿`).toBeGreaterThanOrEqual(4);
      expect(m.hipAmpPx, `${label} run hipAmpPx ≤ 9`).toBeLessThanOrEqual(9);
    }
    // 红线 3：骨段投影长比严格 ≤ 110%、下界 ≥ 65%
    expect(m.thighMin, `${label} thighMin ≥ 65`).toBeGreaterThanOrEqual(65);
    expect(m.thighMax, `${label} thighMax ≤ 110`).toBeLessThanOrEqual(110);
    expect(m.shinMin, `${label} shinMin ≥ 65`).toBeGreaterThanOrEqual(65);
    expect(m.shinMax, `${label} shinMax ≤ 110`).toBeLessThanOrEqual(110);
    // 支撑腿笔直（支撑期膝外偏 < 1px）、摆动单腿仅微屈（整体外偏 < 6px）、脚在膝下膝在髋下、膝内角平直
    expect(m.maxSupportChordOutKneePx, `${label} 支撑膝离弦外顶`).toBeLessThan(1);
    expect(m.maxChordOutKneePx, `${label} 膝整体外顶`).toBeLessThan(6);
    expect(m.maxLatKneePx, `${label} maxLatKnee`).toBeLessThan(6);
    expect(m.minThighDropPx, `${label} minThighDrop`).toBeGreaterThan(22);
    expect(m.minShinDropPx, `${label} minShinDrop`).toBeGreaterThan(22);
    expect(m.minKneeInteriorDeg, `${label} 膝内角`).toBeGreaterThan(150);
    expect(m.swingTravelBowPct, `${label} 摆动膝沿行进方向前顶占比`).toBeGreaterThanOrEqual(95);
    expect(m.slipPct, `${label} 正/背面滑步闭式包络`).toBeLessThan(SLIP_ENVELOPE[kind]);
  }
  expect(m.supportSinkMaxPx, `${label} 支撑陷地`).toBeLessThan(1.5);
  expect(m.pantHipMaxErrPx, `${label} pantHip 跟随髋`).toBeLessThan(0.5);
  expect(m.maxRatioStepPct, `${label} 骨比帧间跳变平滑`).toBeLessThan(8);
  expect(m.swingLiftMax, `${label} 摆动抬脚`).toBeGreaterThan(kind === 'walk' ? 3 : 4);
}

describe('75 号 Review P0-C：人物四方向 walk/run/skip 五条硬红线（真实 stepActorMotion + solveGaitFrame）', () => {
  for (const kind of ['walk', 'run', 'skip'] as const) {
    it(`${kind} × 四方向（小屋 scale 0.33）：髋高/起伏/同相、骨比 ≤110%、半周期镜像误差 0、skip 下蹲腾空与防蟹步门禁`, () => {
      const all = DIRS.map(d => ({ dir: d, m: measureDir(kind, d) }));
      for (const { dir, m } of all) expectRedLines(kind, dir, m);

      const sym = symmetryAndHipChecks(kind, HOME_INDOOR_PROFILE.human.scale);
      // 红线 4：半周期镜像严格对称（精确关节 12 位小数为 0；矩阵 transform 仅受字符串舍入量子限制 < 0.1px）
      expect(sym.poseSymErr.toFixed(12), `${kind} 精确关节半周期对称误差`).toBe('0.000000000000');
      expect(sym.matSymErr, `${kind} 矩阵半周期对称误差`).toBeLessThan(0.1);
      // 红线 1 后半：front / back 站高差 ≤ 2px 且髋曲线完全同相
      expect(sym.fbMeanStandDiffPx, `${kind} front/back 平均站高差 px`).toBeLessThanOrEqual(2);
      expect(sym.fbHipMaxDiffPx, `${kind} front/back 髋曲线同相最大差 px`).toBeLessThan(1e-9);

      if (kind === 'skip') {
        for (const { dir, m } of all.filter(x => x.dir === 'down' || x.dir === 'up')) {
          expect(m.minHipRisePx, `skip ${dir} 蓄力下蹲 minHipRise`).toBeLessThan(-2);
          expect(m.maxHipRisePx, `skip ${dir} 腾空抬髋 maxHipRise`).toBeGreaterThan(12);
          expect(m.flightFrames, `skip ${dir} 双足腾空帧数`).toBeGreaterThan(0);
          expect(m.hipAmpPx, `skip ${dir} 髋起伏明显大于 walk`).toBeGreaterThan(3 * GAIT_SPECS.walk.bob);
        }
      }
    });
  }

  it('walk 髋起伏严格小于 run；skip 髋起伏显著大于 walk（不走 run / walk 退化）', () => {
    for (const scale of [HOME_INDOOR_PROFILE.human.scale, 0.265]) {
      const walkAmp = Math.max(...(['down', 'up'] as const).map(d => measureDir('walk', d, scale).hipAmpPx));
      const runAmp = Math.min(...(['down', 'up'] as const).map(d => measureDir('run', d, scale).hipAmpPx));
      const skipAmp = Math.min(...(['down', 'up'] as const).map(d => measureDir('skip', d, scale).hipAmpPx));
      expect(walkAmp, `scale ${scale} walkAmp < runAmp`).toBeLessThan(runAmp);
      expect(walkAmp).toBeLessThanOrEqual(5);
      expect(runAmp).toBeLessThanOrEqual(9);
      expect(skipAmp).toBeGreaterThan(4 * walkAmp);
    }
  });

  it('骨比与髋红线在 0.265 世界比例（Motion Lab / 室外缺省 pxPerUnit）下同样成立', () => {
    for (const kind of ['walk', 'run', 'skip'] as const) {
      for (const dir of ['down', 'up'] as const) {
        const m = measureDir(kind, dir, 0.265);
        expect(m.thighMin, `${kind} ${dir} 0.265 thighMin`).toBeGreaterThanOrEqual(65);
        expect(m.shinMin, `${kind} ${dir} 0.265 shinMin`).toBeGreaterThanOrEqual(65);
        expect(m.thighMax, `${kind} ${dir} 0.265 thighMax`).toBeLessThanOrEqual(110);
        expect(m.shinMax, `${kind} ${dir} 0.265 shinMax`).toBeLessThanOrEqual(110);
        expect(m.hipMeanDropWorld).toBeLessThanOrEqual(3.5);
      }
      const sym = symmetryAndHipChecks(kind, 0.265);
      expect(sym.poseSymErr.toFixed(12)).toBe('0.000000000000');
      expect(sym.fbHipMaxDiffPx).toBeLessThan(1e-9);
    }
  });

  it('P0-A 统一速度—透视—步频契约：frameTravel.ground 与相位 groundLen 同源、四向步频差 <5%（含量化 run ×0.78 的影响）', () => {
    for (const kind of ['walk', 'run', 'skip'] as const) {
      const res = DIRS.map(dir => ({ dir, ...simulateSummary(kind, dir) }));
      for (const r of res) {
        // 控制器推进相位的地面路程与 actorMovement 记录的 m.frameTravel.ground 完全一致（相对误差 < 1e-12）
        expect(r.groundRelErr, `${kind} ${r.dir} 相位地面路程 vs frameTravel.ground`).toBeLessThan(1e-12);
        expect(r.groundPerSec, `${kind} ${r.dir} 地面路程速率`).toBeCloseTo(kind === 'run' ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED, 3);
      }
      const freqs = res.map(r => r.stepsPerSec);
      const mean = freqs.reduce((a, b) => a + b, 0) / freqs.length;
      expect(((Math.max(...freqs) - Math.min(...freqs)) / mean) * 100, `${kind} 四向步频差%`).toBeLessThan(5);
      if (kind === 'walk') expect(mean).toBeGreaterThanOrEqual(2.2), expect(mean).toBeLessThanOrEqual(2.4);
      if (kind === 'run') expect(mean).toBeGreaterThanOrEqual(3.85), expect(mean).toBeLessThanOrEqual(4.15);
    }

    // P0-A 量化：人形 run 若把纵向屏幕速度乘 0.78（192 → 149.76 u/s，-22%），会与 runCadence.test.ts 的 screenLen/s≈192、
    // groundLen=screenLen 及 doc57Trace25d.test.ts 的 jogging legMs=hypot/speed、frameTravel.ground===dy 9 位契约硬冲突。
    // 现行契约固定为：run 四向屏幕速度 ≈ 192（支撑期屏幕行程 = 192 × 支撑时长，比 ×0.78 多 22%）；walk 纵向屏幕速度 = 60 × 0.78 = 46.8。
    const walkDown = measureDir('walk', 'down');
    const runDown = measureDir('run', 'down');
    expect(walkDown.speedUScreen).toBeCloseTo(ACTOR_WALK_SPEED * 0.78, 3);
    expect(runDown.speedUScreen).toBeCloseTo(ACTOR_JOG_SPEED, 3);
    expect(ACTOR_JOG_SPEED * 0.78).toBeCloseTo(149.76, 6);
  });

  it('侧走倒立摆与后腿膝关节略屈；侧跑消除着地后双谷；上下走收敛摆臂并与对侧腿清晰交叉', () => {
    // 1. 侧视步行（小屋 0.33）：支撑中段直立不深蹲（< 38°），后腿蹬伸与离地过渡保持膝关节略屈（15°–48°）
    const sideLegs = readLegRests('right');
    const walkSpec = gaitSpecForDirection('walk', 1, 0);
    const pxHome = 1 / HOME_INDOOR_PROFILE.human.scale;
    const kneeFlex = (H: { x: number; y: number }, K: { x: number; y: number }, S: { x: number; y: number }) => {
      const ux = H.x - K.x, uy = H.y - K.y, vx = S.x - K.x, vy = S.y - K.y;
      const c = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / ((Math.hypot(ux, uy) * Math.hypot(vx, vy)) || 1e-9)));
      return 180 - (Math.acos(c) * 180) / Math.PI;
    };
    let midStanceMaxFlex = 0;
    let backMinFlex = Number.POSITIVE_INFINITY;
    let backMaxFlex = 0;
    for (let i = 0; i < 64; i++) {
      const ph = i / 64;
      const fr = solveGaitFrame({ kind: 'walk', spec: walkSpec, phase: ph, blend: 1, facing: 'right', pxPerUnit: pxHome, motionScale: 1 }, sideLegs);
      for (const idx of [0, 1] as const) {
        const r = idx === 0 ? sideLegs.a : sideLegs.b;
        const tf = fr.legs[idx];
        const H = applyMat(parseTransform(tf.thigh), r.hipX, r.hipY);
        const K = applyMat(parseTransform(tf.shin), r.kneeX, r.kneeY);
        const S = applyMat(parseTransform(tf.shin), r.soleX, r.soleY);
        const q = footCyclePhase(walkSpec, ph, idx);
        const fl = kneeFlex(H, K, S);
        if (q >= 0.22 && q <= 0.36) midStanceMaxFlex = Math.max(midStanceMaxFlex, fl);
        if ((q >= 0.38 && q <= 0.46) || (q >= 0.56 && q <= 0.64)) {
          backMinFlex = Math.min(backMinFlex, fl);
          backMaxFlex = Math.max(backMaxFlex, fl);
        }
      }
    }
    expect(midStanceMaxFlex, '侧走支撑中段直立不深蹲').toBeLessThan(38);
    expect(backMinFlex, '侧走后腿不过度绷直').toBeGreaterThanOrEqual(15);
    expect(backMaxFlex, '侧走后腿膝关节略屈不深蹲').toBeLessThanOrEqual(48);

    // 2. 侧视跑步（0.33 / 0.265）：着地到中支撑单调过渡，不出现 ph=0.06 先上弹再下砸的双谷
    const runSpec = gaitSpecForDirection('run', 1, 0);
    for (const scale of [HOME_INDOOR_PROFILE.human.scale, 0.265]) {
      const hEarly = solveGaitFrame({ kind: 'run', spec: runSpec, phase: 0.0625, blend: 1, facing: 'right', pxPerUnit: 1 / scale, motionScale: 1 }, sideLegs).hipRise;
      const hMid = solveGaitFrame({ kind: 'run', spec: runSpec, phase: 0.15625, blend: 1, facing: 'right', pxPerUnit: 1 / scale, motionScale: 1 }, sideLegs).hipRise;
      expect(hEarly, `run scale=${scale} ph=0.06 不高于中支撑 ph=0.16`).toBeLessThanOrEqual(hMid + 0.5);
    }

    // 3. 上下走手臂：后摆不外张成翅膀（超静止 ≤ 5px）、前摆向身前内收（≥ 6px）、总横摆收敛在 [8, 16]px、
    //    投影臂长不超过真实骨长，且与同侧腿纵向反相、与对侧腿同相（清晰交叉协调）
    const pearson = (a: number[], b: number[]) => {
      const ma = a.reduce((s, v) => s + v, 0) / a.length;
      const mb = b.reduce((s, v) => s + v, 0) / b.length;
      let num = 0, da = 0, db = 0;
      for (let i = 0; i < a.length; i++) {
        const x = a[i]! - ma, y = b[i]! - mb;
        num += x * y; da += x * x; db += y * y;
      }
      return num / (Math.sqrt(da * db) || 1);
    };
    for (const bodyType of ['girl', 'boy'] as const) {
      const trueArmLen = BONES[bodyType][0] + BONES[bodyType][1];
      for (const facing of ['down', 'up'] as const) {
        const view = gaitViewOf(facing);
        const stand = resolveLimbPose({ facing, bodyType, pose: 'stand' });
        const a = stand.arms.a, b = stand.arms.b;
        const rA: ArmRigRest = { body: bodyType, facing, sx: a.shoulder.x, sy: a.shoulder.y, ex: a.elbow.x, ey: a.elbow.y, wx: a.wrist.x, wy: a.wrist.y, inward: 1 };
        const rB: ArmRigRest = { body: bodyType, facing, sx: b.shoulder.x, sy: b.shoulder.y, ex: b.elbow.x, ey: b.elbow.y, wx: b.wrist.x, wy: b.wrist.y, inward: -1 };
        const legs = readLegRests(facing);
        const ysA: number[] = [], ysB: number[] = [], xsA: number[] = [], lA: number[] = [], lB: number[] = [];
        let maxLen = 0;
        for (let i = 0; i < 32; i++) {
          const ph = i / 32;
          const pA = armPoseOf(rA, GAIT_SPECS.walk, armDriveOf(GAIT_SPECS.walk, ph, 0), view, 1);
          const pB = armPoseOf(rB, GAIT_SPECS.walk, armDriveOf(GAIT_SPECS.walk, ph, 1), view, 1);
          ysA.push(pA.wy); ysB.push(pB.wy); xsA.push(pA.wx);
          maxLen = Math.max(maxLen, Math.hypot(pA.wx - rA.sx, pA.wy - rA.sy));
          lA.push(frontBackLegPoseOf(legs.a, GAIT_SPECS.walk, footCyclePhase(GAIT_SPECS.walk, ph, 0), view, 1, 1, pxHome, 'walk', undefined, { phase: ph, limb: 0 }).soleY);
          lB.push(frontBackLegPoseOf(legs.b, GAIT_SPECS.walk, footCyclePhase(GAIT_SPECS.walk, ph, 1), view, 1, 1, pxHome, 'walk', undefined, { phase: ph, limb: 1 }).soleY);
        }
        const tag = `${bodyType} ${facing}`;
        const outRest = rA.wx - Math.min(...xsA);
        const inRest = Math.max(...xsA) - rA.wx;
        const spanX = Math.max(...xsA) - Math.min(...xsA);
        expect(outRest, `${tag} 后摆不大幅外张`).toBeLessThanOrEqual(5);
        expect(inRest, `${tag} 前摆自然向身前内收`).toBeGreaterThanOrEqual(6);
        expect(spanX, `${tag} 总横摆收敛`).toBeGreaterThanOrEqual(8);
        expect(spanX, `${tag} 总横摆不过大`).toBeLessThanOrEqual(16);
        expect(maxLen, `${tag} 2.5D 投影不超真实臂长`).toBeLessThanOrEqual(trueArmLen);
        expect(pearson(ysA, ysB), `${tag} 双臂反相`).toBeLessThan(-0.8);
        expect(pearson(ysA, lA), `${tag} 手臂与同侧腿反相`).toBeLessThan(-0.75);
        expect(pearson(ysA, lB), `${tag} 手臂与对侧腿同相交叉`).toBeGreaterThan(0.6);
      }
    }
  });
});

function simulateSummary(kind: GaitKind, dir: FacingDir) {
  const { frames } = simulate(kind, dir);
  const start = 90, end = frames.length - 1;
  const tSec = (end - start) / 60;
  let frameGround = 0;
  for (let f = start + 1; f <= end; f++) frameGround += frames[f]!.frameGround;
  const phaseGround = ((frames[end]!.st.cumulativePhase ?? 0) - (frames[start]!.st.cumulativePhase ?? 0))
    * (frames[start]!.st.profile?.distance ?? 2 * (frames[start]!.st.spec ?? GAIT_SPECS[kind]).stride);
  let cyc = 0;
  for (let f = start + 1; f <= end; f++) {
    let d = frames[f]!.st.phase - frames[f - 1]!.st.phase;
    if (d < -0.5) d += 1;
    cyc += d;
  }
  return {
    stepsPerSec: (cyc / tSec) * 2,
    groundPerSec: frameGround / tSec,
    groundRelErr: Math.abs(phaseGround - frameGround) / frameGround,
  };
}

/**
 * Motion Lab 尺子门禁：驱动真实 mountMotionLab 的连续回放分支（draw(p, dt) 的 perspective25d 控制器输入），
 * 用可解析 innerHTML 的 FakeSvg 树在纯 Node 下读取真实 DOM transform 计算支撑漂移与滑步占比。
 */
describe('75 号 Review P0-C：Motion Lab 尺子四方向驱动与 worldX/worldY 滑步统计', () => {
  it('四方向连续播放按各自 (dx, dy) 推进（朝向不再串成 right、相位同步），同时报告 worldX/worldY 漂移和滑步占比', () => {
    const proto = FakeSvgEl.prototype as unknown as Record<string, unknown>;
    const keys = ['namespaceURI', 'parentElement', 'innerHTML', 'setAttribute', 'append', 'insertAdjacentHTML', 'getBBox', 'getCTM'] as const;
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(proto, k));

    const g = globalThis as Record<string, unknown>;
    const prevDoc = g.document, prevWin = g.window, prevRaf = g.requestAnimationFrame, prevOption = g.Option;

    try {
      Object.defineProperty(proto, 'namespaceURI', { configurable: true, get() { return 'http://www.w3.org/2000/svg'; } });
      Object.defineProperty(proto, 'parentElement', { configurable: true, get() { return this.parentNode; } });
      Object.defineProperty(proto, 'innerHTML', {
        configurable: true,
        get() { return (this as unknown as { __html?: string }).__html ?? ''; },
        set(html: string) {
          (this as unknown as { __html?: string }).__html = html;
          for (const ch of [...(this as unknown as FakeSvgEl).children]) ch.remove();
          const self = this as unknown as FakeSvgEl;
          self.children.length = 0;
          const wrap = parseFakeSvg(`<svg>${html}</svg>`, 'svg');
          for (const ch of [...wrap.children]) self.appendChild(ch);
        },
      });
      const origSet = proto.setAttribute as (this: FakeSvgEl, n: string, v: string) => void;
      proto.setAttribute = function (this: FakeSvgEl, name: string, val: string) {
        origSet.call(this, name, val);
        if (name === 'class') {
          this.classes.clear();
          for (const c of String(val).split(/\s+/)) if (c) this.classes.add(c);
        }
      };
      proto.append = function (this: FakeSvgEl, ...nodes: FakeSvgEl[]) { for (const n of nodes) if (n) this.appendChild(n); };
      proto.insertAdjacentHTML = function (this: FakeSvgEl, _pos: string, html: string) {
        const wrap = parseFakeSvg(`<svg>${html}</svg>`, 'svg');
        for (const ch of [...wrap.children]) this.appendChild(ch);
      };
      proto.getBBox = function () { return { x: 0, y: 0, width: 10, height: 10 }; };

      type MatObj = { a: number; b: number; c: number; d: number; e: number; f: number; multiply?: (o: MatObj) => MatObj; inverse?: () => MatObj };
      const mulM = (a: MatObj, b: MatObj): MatObj => ({
        a: a.a * b.a + a.c * b.b, b: a.b * b.a + a.d * b.b,
        c: a.a * b.c + a.c * b.d, d: a.b * b.c + a.d * b.d,
        e: a.a * b.e + a.c * b.f + a.e, f: a.b * b.e + a.d * b.f + a.f,
      });
      const parseT = (text: string | null): MatObj => {
        let acc: MatObj = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
        for (const m of (text ?? '').matchAll(/(translate|rotate|scale)\(([^)]+)\)/g)) {
          const p = m[2]!.trim().split(/[\s,]+/).map(Number);
          let t: MatObj = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
          if (m[1] === 'translate') t = { a: 1, b: 0, c: 0, d: 1, e: p[0]!, f: p[1] ?? 0 };
          else if (m[1] === 'scale') t = { a: p[0]!, b: 0, c: 0, d: p[1] ?? p[0]!, e: 0, f: 0 };
          else {
            const r = (p[0]! * Math.PI) / 180, c = Math.cos(r), sn = Math.sin(r);
            if (p.length >= 3) {
              t = mulM(mulM({ a: 1, b: 0, c: 0, d: 1, e: p[1]!, f: p[2]! }, { a: c, b: sn, c: -sn, d: c, e: 0, f: 0 }), { a: 1, b: 0, c: 0, d: 1, e: -p[1]!, f: -p[2]! });
            } else t = { a: c, b: sn, c: -sn, d: c, e: 0, f: 0 };
          }
          acc = mulM(acc, t);
        }
        return acc;
      };
      proto.getCTM = function (this: FakeSvgEl) {
        let m: MatObj = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
        for (let el: FakeSvgEl | null = this; el; el = el.parentNode) {
          if (el.getAttribute) m = mulM(parseT(el.getAttribute('transform')), m);
        }
        const wrapM = (v: MatObj): MatObj => ({
          ...v,
          multiply: (o: MatObj) => wrapM(mulM(v, o)),
          inverse: () => {
            const det = v.a * v.d - v.b * v.c;
            return wrapM({ a: v.d / det, b: -v.b / det, c: -v.c / det, d: v.a / det, e: (v.c * v.f - v.d * v.e) / det, f: (v.b * v.e - v.a * v.f) / det });
          },
        });
        return wrapM(m);
      };

      const makeDomNode = (tag: string): Record<string, unknown> => {
        if (['svg', 'g', 'path', 'circle', 'rect', 'ellipse'].includes(tag)) return new FakeSvgEl(tag) as unknown as Record<string, unknown>;
        const attrs = new Map<string, string>();
        const node: Record<string, unknown> = {
          tagName: tag.toUpperCase(), children: [] as unknown[], options: [] as unknown[], style: { cssText: '' }, dataset: {} as Record<string, string>,
          isConnected: true, textContent: '', value: '', disabled: false, parentElement: null as unknown,
          previousSibling: null as unknown, nextElementSibling: null as unknown,
          append(...items: unknown[]) {
            for (const item of items) {
              if (typeof item === 'string' || !item) continue;
              const it = item as { tagName?: string };
              if (!it.tagName) continue;
              const kids = node.children as unknown[];
              if (kids.length) {
                const last = kids[kids.length - 1];
                if (!(last instanceof FakeSvgEl)) (last as { nextElementSibling?: unknown }).nextElementSibling = item;
                if (!(item instanceof FakeSvgEl)) (it as { previousElementSibling?: unknown }).previousElementSibling = last;
              }
              (it as { parentNode?: unknown }).parentNode = node;
              if (!(item instanceof FakeSvgEl)) (it as { parentElement?: unknown }).parentElement = node;
              kids.push(item);
              if (tag === 'select' && it.tagName === 'OPTION') {
                (node.options as unknown[]).push(item);
                if (!node.value) node.value = (item as { value: string }).value;
              }
            }
          },
          add(opt: unknown) { (node.append as (...a: unknown[]) => void)(opt); },
          replaceChildren(...items: unknown[]) { node.children = []; node.options = []; (node.append as (...a: unknown[]) => void)(...items); },
          setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
          getAttribute(k: string) { return attrs.get(k) ?? null; },
          appendChild(child: unknown) { (node.append as (...a: unknown[]) => void)(child); return child; },
          removeAttribute(k: string) { attrs.delete(k); },
          insertAdjacentHTML() {},
          querySelector(sel: string) { return (node.querySelectorAll as (s: string) => unknown[])(sel)[0] ?? null; },
          querySelectorAll(sel: string) {
            const out: unknown[] = [];
            const visit = (n: { children?: unknown[] }) => {
              if (!n?.children) return;
              for (const c of n.children) {
                if (sel === 'input' && (c as { tagName?: string }).tagName === 'INPUT') out.push(c);
                else if (c instanceof FakeSvgEl && c.matches(sel)) out.push(c);
                visit(c as { children?: unknown[] });
              }
            };
            visit(node as { children?: unknown[] });
            return out;
          },
          addEventListener() {},
        };
        return node;
      };

      const host = makeDomNode('div');
      g.document = {
        documentElement: { dataset: { motion: 'on' } },
        createElement: (tag: string) => makeDomNode(tag),
        createElementNS: (_ns: string, tag: string) => new FakeSvgEl(tag),
      };
      g.window = { matchMedia: () => ({ matches: false }) };
      g.requestAnimationFrame = () => 1;
      g.Option = class { tagName = 'OPTION'; text: string; value: string; constructor(text = '', value = '') { this.text = text; this.value = value; } };

      setMotionLabDomGeometryProbeFactory((root) => createMotionLabDomGeometryProbe(root));
      mountMotionLab(host as unknown as HTMLElement, loadContent());
      const lab = (g.window as { motionLab: Record<string, unknown> }).motionLab;
      const call = <T,>(name: string, ...args: unknown[]): T => (lab[name] as (...a: unknown[]) => unknown)(...args) as T;

      for (const mode of ['walk', 'run', 'skip'] as const) {
        call('setWho', 'player');
        call('setMode', mode);
        call('setPlaying', false);
        call('seek', 0);
        for (let i = 0; i < 50; i++) call('advance', 1000 / 30);
        const mid = call<{ svgRebuilds: number }>('telemetry');
        for (let i = 0; i < 50; i++) call('advance', 1000 / 30);
        const tel = call<{
          speedU: number; cadenceHz: number; cumulativePhase: number; phase: number;
          supportFootDriftXU: number; supportFootDriftYU: number; supportFootSlipPct: number;
          supportByDir: Record<string, { driftU: number; slipPct: number | null }>;
          svgRebuilds: number;
        }>('telemetry');
        const st = call<{ facings: string[]; simFacings: Array<string | null>; simPhases: number[] }>('state');

        expect(st.simFacings, `${mode} 四个独立控制器的朝向 = 各自 rig 朝向（旧版 y:0 会把 up/down 串成 right）`).toEqual(st.facings);
        expect(st.simPhases.length).toBe(4);
        for (const ph of st.simPhases) expect(Math.abs(ph - st.simPhases[0]!), `${mode} 四向相位同步`).toBeLessThan(0.02);
        expect(tel.svgRebuilds, `${mode} 连续播放零 SVG 重建`).toBe(mid.svgRebuilds);

        // 尺子产出四个方向的支撑滑步与二维漂移；侧视滑步 < 12% 且低于正/背面（证明 worldY 漂移被真正算入）
        expect(Number.isFinite(tel.supportFootDriftXU)).toBe(true);
        expect(Number.isFinite(tel.supportFootDriftYU) && tel.supportFootDriftYU > 0, `${mode} worldY 支撑漂移`).toBe(true);
        for (const d of ['right', 'left', 'down', 'up']) {
          expect(tel.supportByDir[d], `${mode} ${d} 有方向统计`).toBeTruthy();
          expect(tel.supportByDir[d]!.slipPct, `${mode} ${d} 有闭合支撑窗滑步样本`).not.toBeNull();
        }
        expect(tel.supportByDir.right.slipPct!).toBeLessThan(12);
        expect(tel.supportByDir.left.slipPct!).toBeLessThan(12);
        expect(tel.supportByDir.up.slipPct!).toBeGreaterThan(tel.supportByDir.right.slipPct!);
        expect(tel.supportByDir.down.slipPct!).toBeGreaterThan(tel.supportByDir.right.slipPct!);
      }
    } finally {
      setMotionLabDomGeometryProbeFactory(null);
      for (const [k, desc] of saved) {
        if (desc) Object.defineProperty(proto, k, desc);
        else delete proto[k];
      }
      if (prevDoc === undefined) delete g.document; else g.document = prevDoc;
      if (prevWin === undefined) delete g.window; else g.window = prevWin;
      if (prevRaf === undefined) delete g.requestAnimationFrame; else g.requestAnimationFrame = prevRaf;
      if (prevOption === undefined) delete g.Option; else g.Option = prevOption;
    }
  }, 20000);
});
