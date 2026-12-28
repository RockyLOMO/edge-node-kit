import { describe, expect, it } from 'vitest';
import type { FacingDir } from '../../../src/core/types';
import { ActorMotionController } from '../../../src/core/scene/movement/actorMotion';
import { createActorMotion, stepActorMotion } from '../../../src/core/scene/movement/actorMovement';
import type { NavGrid } from '../../../src/core/home/roomNav';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { HOME_INDOOR_PROFILE } from '../../../src/core/scene/actor/indoorActorProfile';
import {
  footCyclePhase,
  footGrounded,
  frontBackLegPoseOf,
  gaitViewOf,
  solveGaitFrame,
  type GaitKind,
  type LegRigRest,
} from '../../../src/core/scene/movement/gait';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { loadContent } from '../../helpers';
import { parseFakeSvg } from '../../fakeSvg';

/**
 * 75 号 P0-A / P0-B：人物四方向走 / 跑步态质量硬门禁（纯 Node、无浏览器 / getCTM 依赖）。
 * 驱动链与实景完全一致：stepActorMotion 真实位移 → ActorMotionController(perspective25d:true)
 * → solveGaitFrame 输出的 thigh / shin transform（与 ActorGaitRig 写入 DOM 的字符串同一来源），
 * 再用纯矩阵解析把 transform 作用到静止骨点求真实投影骨长与鞋底位置（世界坐标换算 = 小屋 scale 0.33）。
 *
 * 指标口径：
 * - 支撑滑步：支撑窗（footGrounded）内鞋底世界点相对触地时刻世界点的最大偏移 maxD，按支撑周期均值除以
 *   该支撑周期内角色的地面屏幕行程 stanceTravelWorld = screenSpeed * (2 * stance) / stepsPerSec（与 75 方案基准表同口径）。
 * - 支撑陷地：脚底沿地面法向相对支撑面的穿透深度 max(0, -footLift)（footLift 为 frontBackLegPoseOf 输出的
 *   脚底离地法向高度，单位世界 px；支撑期 off.lift = 0 时恒为 0，不借地面纵深投影伪造支撑高度）。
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
        const t1: Mat = [1, 0, 0, 1, cx, cy], t2: Mat = [1, 0, 0, 1, -cx, -cy];
        t = mulMat(t1, mulMat([c, s, -s, c, 0, 0], t2));
      } else {
        t = [c, s, -s, c, 0, 0];
      }
    }
    acc = mulMat(acc, t);
  }
  return acc;
}

function readLegRests(facing: FacingDir): { a: LegRigRest; b: LegRigRest } {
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
      if (parts.length !== 2 || parts.some(v => !Number.isFinite(v))) throw new Error(`bad ${attr} on rig-shin: ${shin.getAttribute(attr)}`);
      return [parts[0]!, parts[1]!];
    };
    const [hipX, hipY] = pairOf('data-hip');
    const [kneeX, kneeY] = pairOf('data-knee');
    const [soleX, soleY] = pairOf('data-sole');
    out[limb] = { hipX, hipY, kneeX, kneeY, soleX, soleY };
  }
  if (!out.a || !out.b) throw new Error(`missing rig legs for facing ${facing}`);
  return { a: out.a, b: out.b };
}

const WIDE_GRID: NavGrid = {
  cols: 400, rows: 400, originX: -10000, originY: -10000,
  cell: 50, cellSize: 50, floorMinX: -9000, floorMaxX: 9000, floorMinY: -9000, floorMaxY: 9000,
} as unknown as NavGrid;

interface DirMetrics {
  readonly slipPct: number;
  readonly thighMin: number;
  readonly thighMax: number;
  readonly shinMin: number;
  readonly shinMax: number;
  readonly supportSinkMaxPx: number;
  readonly stepsPerSec: number;
  readonly speedU: number;
  readonly swingLiftMax: number;
  readonly pantHipMaxErrPx: number;
}

function measureDir(kind: GaitKind, dir: FacingDir): DirMetrics {
  const legs = readLegRests(dir);
  const scale = HOME_INDOOR_PROFILE.human.scale; // 0.33：小屋 data-actor-scale，1 画布单位 = scale 场景世界单位
  const pxPerUnit = 1 / scale;
  const motionScale = 1;
  const m = createActorMotion({ x: 0, y: 0 }, dir);
  m.jogging = kind === 'run';
  m.path = [{
    x: dir === 'right' ? 60000 : dir === 'left' ? -60000 : 0,
    y: dir === 'down' ? 60000 : dir === 'up' ? -60000 : 0,
  }];
  const mc = new ActorMotionController();
  const dt = 1000 / 60;
  let now = 0;
  const frames: Array<{ mx: number; my: number; st: typeof mc.state }> = [];
  for (let f = 0; f < 300; f++) {
    now += dt;
    stepActorMotion(m, dt, { groundSpeed: kind === 'run' ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED, grid: WIDE_GRID });
    mc.advance({
      key: 'gait75', kind: 'human_shoe', moving: m.path.length > 0, visible: true,
      surface: 'home_wood', gait: kind, x: m.x, y: m.y, trace: m.trace, perspective25d: true,
    }, now);
    frames.push({ mx: m.x, my: m.y, st: { ...mc.state } });
  }
  const start = 90, end = frames.length - 1;
  const s0 = frames[start]!, s1 = frames[end]!;
  const tSec = (end - start) * dt / 1000;
  const speedU = Math.hypot(s1.mx - s0.mx, s1.my - s0.my) / tSec;
  const firstSpec = s0.st.spec!;
  let cyc = 0;
  for (let f = start + 1; f <= end; f++) {
    let d = frames[f]!.st.phase - frames[f - 1]!.st.phase;
    if (d < -0.5) d += 1;
    cyc += d;
  }
  const stepsPerSec = (cyc / tSec) * 2;
  const stanceTravelWorld = (speedU * 2 * firstSpec.stance) / stepsPerSec;

  const slips: number[] = [];
  const touch: Array<{ x: number; y: number; maxD: number } | null> = [null, null];
  const thighRatios: number[] = [], shinRatios: number[] = [];
  let supportSinkMaxPx = 0, swingLiftMax = 0, pantHipMaxErrPx = 0;

  for (let f = start; f <= end; f++) {
    const fr = frames[f]!;
    const st = fr.st;
    const activeSpec = st.spec!;
    const w = st.blend;
    const ease = w * w * (3 - 2 * w);
    const view = gaitViewOf(dir);
    const frame = solveGaitFrame(
      { kind, spec: activeSpec, phase: st.phase, blend: ease, facing: dir, pxPerUnit, motionScale },
      legs,
    );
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
      thighRatios.push((Math.hypot(kneeP.x - hipP.x, kneeP.y - hipP.y) / l1) * 100);
      shinRatios.push((Math.hypot(soleP.x - kneeP.x, soleP.y - kneeP.y) / l2) * 100);
      const pantHipWorld = applyMat(mShin, tf.pantHipX, tf.pantHipY);
      pantHipMaxErrPx = Math.max(pantHipMaxErrPx, Math.hypot(pantHipWorld.x - hipP.x, pantHipWorld.y - hipP.y));

      const q = footCyclePhase(activeSpec, st.phase, idx);
      const pose = frontBackLegPoseOf(r, activeSpec, q, view, ease, motionScale, pxPerUnit, kind, undefined, { phase: st.phase, limb: idx });
      if (footGrounded(activeSpec, q)) supportSinkMaxPx = Math.max(supportSinkMaxPx, Math.max(0, -pose.footLift));
      else swingLiftMax = Math.max(swingLiftMax, pose.footLift);

      // 角色画布原点 (footX=160, footY=360) 映射到世界 (m.x, m.y)；朝左画面整体水平镜像（.char-flip scale(-1,1)）
      const mirrorX = dir === 'left' ? -1 : 1;
      const fx = fr.mx + mirrorX * (soleP.x - 160) * scale;
      const fy = fr.my + (soleP.y - 360) * scale;
      if (footGrounded(activeSpec, q)) {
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
  return {
    slipPct: (100 * slipAvg) / stanceTravelWorld,
    thighMin: Math.min(...thighRatios),
    thighMax: Math.max(...thighRatios),
    shinMin: Math.min(...shinRatios),
    shinMax: Math.max(...shinRatios),
    supportSinkMaxPx,
    stepsPerSec,
    speedU,
    swingLiftMax,
    pantHipMaxErrPx,
  };
}

describe('75 号：人物四方向走/跑步态质量门禁（真实 stepActorMotion + solveGaitFrame）', () => {
  it('四方向 walk：滑步 <12%、骨长比 [85%,115%]、支撑陷地 <1.5px、四向步频差 <5% 且约 2.3 步/s', () => {
    const dirs: readonly FacingDir[] = ['down', 'up', 'left', 'right'];
    const all = dirs.map(d => ({ dir: d, m: measureDir('walk', d) }));
    for (const { dir, m } of all) {
      expect(m.slipPct, `walk ${dir} slip% (${JSON.stringify(m)})`).toBeLessThan(12);
      expect(m.thighMin, `walk ${dir} thighMin`).toBeGreaterThanOrEqual(85);
      expect(m.thighMax, `walk ${dir} thighMax`).toBeLessThanOrEqual(115);
      expect(m.shinMin, `walk ${dir} shinMin`).toBeGreaterThanOrEqual(85);
      expect(m.shinMax, `walk ${dir} shinMax`).toBeLessThanOrEqual(115);
      expect(m.supportSinkMaxPx, `walk ${dir} supportSink`).toBeLessThan(1.5);
      expect(m.swingLiftMax, `walk ${dir} swing foot must lift`).toBeGreaterThan(1);
      expect(m.pantHipMaxErrPx, `walk ${dir} pantHip follows hip`).toBeLessThan(0.2);
      expect(m.speedU).toBeGreaterThan(40);
    }
    const freqs = all.map(x => x.m.stepsPerSec);
    const mean = freqs.reduce((a, b) => a + b, 0) / freqs.length;
    expect(mean).toBeGreaterThanOrEqual(2.2);
    expect(mean).toBeLessThanOrEqual(2.4);
    const diffPct = ((Math.max(...freqs) - Math.min(...freqs)) / mean) * 100;
    expect(diffPct, `walk cadence diff% freqs=${freqs.join(',')}`).toBeLessThan(5);
  });

  it('四方向 run：滑步 <12%、骨长比 [85%,115%]、支撑陷地 <1.5px、四向步频差 <5% 且约 4.0 步/s', () => {
    const dirs: readonly FacingDir[] = ['down', 'up', 'left', 'right'];
    const all = dirs.map(d => ({ dir: d, m: measureDir('run', d) }));
    for (const { dir, m } of all) {
      expect(m.slipPct, `run ${dir} slip% (${JSON.stringify(m)})`).toBeLessThan(12);
      expect(m.thighMin, `run ${dir} thighMin`).toBeGreaterThanOrEqual(85);
      expect(m.thighMax, `run ${dir} thighMax`).toBeLessThanOrEqual(115);
      expect(m.shinMin, `run ${dir} shinMin`).toBeGreaterThanOrEqual(85);
      expect(m.shinMax, `run ${dir} shinMax`).toBeLessThanOrEqual(115);
      expect(m.supportSinkMaxPx, `run ${dir} supportSink`).toBeLessThan(1.5);
      expect(m.swingLiftMax, `run ${dir} swing foot must lift`).toBeGreaterThan(2);
      expect(m.pantHipMaxErrPx, `run ${dir} pantHip follows hip`).toBeLessThan(0.2);
      expect(m.speedU).toBeGreaterThan(180);
    }
    const freqs = all.map(x => x.m.stepsPerSec);
    const mean = freqs.reduce((a, b) => a + b, 0) / freqs.length;
    expect(mean).toBeGreaterThanOrEqual(3.85);
    expect(mean).toBeLessThanOrEqual(4.15);
    const diffPct = ((Math.max(...freqs) - Math.min(...freqs)) / mean) * 100;
    expect(diffPct, `run cadence diff% freqs=${freqs.join(',')}`).toBeLessThan(5);
  });
});
