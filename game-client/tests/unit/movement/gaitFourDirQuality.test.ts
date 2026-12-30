import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FacingDir } from '../../../src/core/types';
import { ActorMotionController } from '../../../src/core/scene/movement/actorMotion';
import { createActorMotion, stepActorMotion } from '../../../src/core/scene/movement/actorMovement';
import type { NavGrid } from '../../../src/core/home/roomNav';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { HOME_INDOOR_PROFILE } from '../../../src/core/scene/actor/indoorActorProfile';
import { gaitViewOf, type GaitKind } from '../../../src/core/scene/movement/gait';
import { HUMAN_GAIT3D_SPECS, humanGait3DToGaitFrame, solveHumanGait3D, reachableHumanStride } from '../../../src/core/scene/movement/humanGait3d';
import { DEFAULT_HUMAN_RUN_SCALE } from '../../../src/core/scene/movement/biomechanics';
import { BONES, type ArmSolution } from '../../../src/core/scene/movement/upperLimb';
import { projectionLimits, readShorts, distance, geometry, length3, mount, mountRig, range } from './gaitGeometry';
import { mountMotionLab } from '../../../src/ui/scene/movement/motionLab';
import { loadContent } from '../../helpers';
import { FakeSvgEl, parseFakeSvg } from '../../fakeSvg';

// 保留 75 号四向门禁。走跑使用踝轴与独立鞋底，跳步仍以鞋底为骨段终点。
// 真实骨长在三维空间测量，屏幕上另验矩阵重投影，避免把迎面抬膝的透视缩短当成骨骼缩短。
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
function simulate(kind: GaitKind, dir: FacingDir, scale: number = HOME_INDOOR_PROFILE.human.scale, count = 300): { frames: SimSample[]; spec0: NonNullable<ActorMotionController['state']['spec']> } {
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
    stepActorMotion(m, dt, { groundSpeed: kind === 'run' ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED, grid: WIDE_GRID, runScale: DEFAULT_HUMAN_RUN_SCALE, perspective25d: kind === 'skip' });
    mc.advance({
      key: 'gait75', kind: 'human_shoe', moving: m.path.length > 0, visible: true,
      surface: 'home_wood', gait: kind, x: m.x, y: m.y, trace: m.trace, perspective25d: kind === 'skip', runScale: DEFAULT_HUMAN_RUN_SCALE, humanScale: scale,
    }, now);
    frames.push({ mx: m.x, my: m.y, st: { ...mc.state }, frameGround: m.frameTravel?.ground ?? 0 });
  }
  return { frames, spec0: frames[90]!.st.spec ?? HUMAN_GAIT3D_SPECS[kind] };
}

function measureDir(kind: GaitKind, facing: FacingDir, scale: number) {
  const { rest } = mount(facing, 'boy');
  const { frames, spec0 } = simulate(kind, facing, scale);
  const side = gaitViewOf(facing) === 'side';
  const rises: number[] = [], lifts: number[] = [], slips: number[] = [];
  const touches = new Map<number, { x: number; y: number; drift: number }>();
  let maxBoneError = 0, maxProjectionError = 0, seam = 0, kneeDrift = 0, flight = 0;
  let swingFrames = 0, forwardKnee = 0, supportSink = 0;
  for (const { mx, my, st } of frames.slice(90)) {
    const pose = solveHumanGait3D({ kind, spec: st.spec, phase: st.phase, blend: st.blend, facing, pxPerUnit: 1 / scale, motionScale: 1 }, rest);
    const frame = humanGait3DToGaitFrame(pose, rest, facing);
    rises.push(frame.hipRise);
    if (pose.airborne) flight++;
    for (const leg of Object.values(pose.legs)) {
      const { hip3, knee3, ankle3, sole3, index, grounded } = leg;
      const r = index ? rest.b : rest.a;
      const svg = geometry(r, frame.legs[index]);
      const end = ankle3 ? svg.ankle : svg.sole;
      const thigh = ankle3 ? 39 : Math.hypot(r.hipX-r.kneeX, r.hipY-r.kneeY);
      const shin = ankle3 ? 38 : Math.hypot(r.kneeX-r.soleX, r.kneeY-r.soleY);
      maxBoneError = Math.max(maxBoneError, Math.abs(length3(hip3, knee3)-thigh), Math.abs(length3(knee3, ankle3 ?? sole3)-shin));
      maxProjectionError = Math.max(maxProjectionError, Math.abs(distance(svg.hip, svg.knee)-distance(leg.hip, leg.knee)),
        Math.abs(distance(svg.knee, end)-distance(leg.knee, leg.ankle ?? leg.sole)));
      seam = Math.max(seam, svg.seamError);
      if (!side) kneeDrift = Math.max(kneeDrift, range([svg.hip.x, svg.knee.x, end.x]));
      if (!grounded) {
        swingFrames++;
        if (knee3.w > (hip3.w + (ankle3 ?? sole3).w) / 2) forwardKnee++;
        lifts.push(sole3.v);
        const touch = touches.get(index);
        if (touch) slips.push(touch.drift);
        touches.delete(index);
        continue;
      }
      supportSink = Math.max(supportSink, Math.abs(sole3.v));
      const x = mx + (facing === 'left' ? -1 : 1) * end.x * scale;
      const y = my + (end.y + (leg.sole.y - (leg.ankle ?? leg.sole).y)) * scale;
      const touch = touches.get(index);
      if (!touch) touches.set(index, { x, y, drift: 0 });
      else touch.drift = Math.max(touch.drift, distance(touch, { x, y }));
    }
  }
  const travel = 2 * spec0.stride * spec0.stance * (!side && kind === 'skip' ? .78 : 1);
  return { maxBoneError, maxProjectionError, seam, kneeDrift, flight, supportSink,
    slipPct: 100 * Math.max(...slips) / travel, samples: slips.length, bow: forwardKnee / swingFrames,
    lift: Math.max(...lifts), amp: range(rises), low: Math.min(...rises), high: Math.max(...rises),
    drop: -scale * rises.reduce((a, b) => a + b, 0) / rises.length };
}

function symmetry(kind: GaitKind, scale: number) {
  const rest = mount('down').rest;
  let mirror = 0, matrix = 0, fbHeight = 0, fbMean = 0;
  const pose = (phase: number, facing: FacingDir) => solveHumanGait3D({ kind, phase, facing, blend:1, pxPerUnit: 1/scale, motionScale:1 }, rest);
  for (let i = 0; i < 512; i++) {
    const a = pose(i/512, 'down'), b = pose(i/512+.5, 'down'), back = pose(i/512, 'up');
    const left = a.legs.right, right = b.legs.left;
    for (const joint of ['hip3', 'knee3', 'sole3'] as const) {
      const x = left[joint], y = right[joint];
      mirror = Math.max(mirror, Math.abs(x.u+y.u), Math.abs(x.v-y.v), Math.abs(x.w-y.w));
    }
    const g0 = geometry(rest.a, humanGait3DToGaitFrame(a, rest, 'down').legs[0]);
    const g1 = geometry(rest.b, humanGait3DToGaitFrame(b, rest, 'down').legs[1]);
    for (const joint of ['knee', kind === 'skip' ? 'sole' : 'ankle'] as const) {
      matrix = Math.max(matrix, Math.abs(g0[joint].x-g0.hip.x + g1[joint].x-g1.hip.x),
        Math.abs((g0[joint].y-g0.hip.y) - (g1[joint].y-g1.hip.y)));
    }
    // 前后相机有相反纵深项；骨盆本身必须同相同高。
    for (const side of ['left','right'] as const) fbHeight = Math.max(fbHeight, Math.abs(a.legs[side].hip3.v-back.legs[side].hip3.v));
    fbMean += a.hipRisePx-back.hipRisePx;
  }
  return { mirror, matrix, fbHeight, meanDifference: Math.abs(fbMean/512) };
}

// A-03 独立标尺。用真实渲染的短裤、大小腿 SVG 节点验收，不读取求解器给出的关节坐标。
// 走跑使用 39 / 38px 的解剖骨长，不能拿投影后的同一段作分母。支撑与摆动分别计数，
// 保留两段的超限证据，避免用整周期平均值掩盖某一帧拉长、缩短或反折。
function renderedLegEnvelope(kind: 'walk' | 'run', facing: FacingDir, scale: number) {
  const { rig, root, rest } = mountRig(facing, 'boy', scale);
  const { spec0: spec } = simulate(kind, facing, scale, 91);
  const side = gaitViewOf(facing) === 'side';
  const counts = () => ({ samples: 0, short: 0, long: 0, reversed: 0, unexpected: 0, misalignedHems: 0, min: Infinity, max: -Infinity });
  const support = counts(), swing = counts();
  for (let i = 0; i < 64; i++) {
    const phase = i / 64;
    rig.apply({ kind, phase, spec, blend: 1 }, facing);
    for (const slot of ['a', 'b'] as const) {
      const { hip, knee, ankle, aligned, widthError, offAxis, hemRatio } = readShorts(root, slot, rest[slot]);
      const right = (slot === 'a') === (facing === 'down' || facing === 'right');
      const q = (phase + (right ? 0 : .5)) % 1;
      const stats = q < spec.stance ? support : swing;
      const frame = q * 64;
      // 背跑抬膝经过视线时，签收版第 46/64 帧大腿只投影 0.7048px。
      // 此处裤口离髋 1.9335px，独立锁绝对误差，其他帧禁用该例外。
      const foreshortened = facing === 'up' && kind === 'run' && frame === 46
        && distance(hip, knee) < .71 && hemRatio > 0 && hemRatio * distance(hip, knee) < 1.95
        && widthError < .56 && offAxis < .1;
      if (!aligned && !foreshortened) stats.misalignedHems++;
      for (const [start, end, length, segment] of [[hip, knee, 39, 0], [knee, ankle, 38, 1]] as const) {
        const ratio = distance(start, end) / length;
        const [lo, hi] = projectionLimits(kind, facing, scale, q < spec.stance, segment);
        if (ratio < lo || ratio > hi) stats.unexpected++;
        if (!Number.isFinite(ratio)) throw new Error([kind, facing, scale, i, slot, '非有限骨长'].join(' '));
        stats.samples++;
        stats.min = Math.min(stats.min, ratio);
        stats.max = Math.max(stats.max, ratio);
        if (ratio < (side ? .96 : .65)) stats.short++;
        if (ratio > (side ? 1.04 : 1.08)) stats.long++;
        if (!side && end.y <= start.y) {
          stats.reversed++;
          const signedOff = kind === 'run' && q >= spec.stance && (facing === 'down'
            ? segment === 1 && frame >= 29 && frame <= 43
            : segment === 0 ? frame >= 47 && frame <= 61 : frame >= 34 && frame <= 41);
          if (!signedOff) stats.unexpected++;
        }
      }
    }
  }
  return { support, swing };
}

describe('77 A-03 短裤男孩双腿实际 SVG 投影与裤口绑定', () => {
  afterEach(() => vi.unstubAllGlobals());
  for (const scale of [.265, .33, .425]) for (const kind of ['walk', 'run'] as const) {
    for (const facing of DIRS) it([kind, facing, scale].join(' '), () => {
      const stats = renderedLegEnvelope(kind, facing, scale);
      const label = JSON.stringify(stats);
      for (const phase of [stats.support, stats.swing]) {
        expect(phase.samples, label).toBeGreaterThan(0);
        expect(phase, label).toMatchObject({ unexpected: 0, misalignedHems: 0 });
      }
    });
  }
});

describe('75/77 号人物四向质量门禁：真实位移、三维骨长、SVG 与世界支撑脚', () => {
  afterEach(() => vi.unstubAllGlobals());
  for (const scale of [HOME_INDOOR_PROFILE.human.scale, .265]) {
    for (const kind of ['walk', 'run', 'skip'] as const) it(kind + ' 四方向比例 ' + scale, () => {
      for (const dir of DIRS) {
        const m = measureDir(kind, dir, scale);
        const label = dir + ' ' + JSON.stringify(m);
        expect(m.maxBoneError, label).toBeLessThan(.05);
        expect(m.maxProjectionError, label).toBeLessThan(kind === 'skip' ? .25 : .01);
        expect(m.drop, label).toBeLessThanOrEqual(3.5);
        expect(m.seam, label).toBeLessThan(.1);
        expect(m.kneeDrift, label).toBeLessThan(kind === 'skip' ? 1.1 : .1);
        expect(m.bow, label).toBeGreaterThanOrEqual(.95);
        expect(m.lift, label).toBeGreaterThan(kind === 'walk' ? 3 : 4);
        expect(m.supportSink, label).toBeLessThan(.05);
        expect(m.samples, label).toBeGreaterThan(2);
        expect(m.slipPct, label).toBeLessThan(kind === 'skip' && gaitViewOf(dir) !== 'side' ? 45 : kind === 'skip' ? 12 : 8);
        if (kind === 'walk') {
          expect(m.flight, label).toBe(0);
          expect(m.amp, label).toBeGreaterThan(1.5);
          expect(m.amp, label).toBeLessThanOrEqual(5);
        } else {
          expect(m.flight, label).toBeGreaterThan(0);
          expect(m.low, label).toBeLessThan(-2);
          expect(m.high, label).toBeGreaterThan(4);
          expect(m.amp, label).toBeGreaterThan(9);
          expect(m.amp, label).toBeLessThanOrEqual(kind === 'run' ? 13 : 19);
        }
      }
      const sym = symmetry(kind, scale);
      expect(sym.mirror).toBeLessThan(1e-9);
      expect(sym.matrix).toBeLessThan(.1);
      expect(sym.fbHeight).toBeLessThan(1e-9);
      expect(sym.meanDifference).toBeLessThanOrEqual(2);
    });
  }

  it('实际步频取决于角色比例，水平跑速增加 10% 而四向步频一致', () => {
    for (const kind of ['walk', 'run', 'skip'] as const) {
      const res = DIRS.map(dir => ({ dir, ...simulateSummary(kind, dir) }));
      const speed = kind === 'run' ? ACTOR_JOG_SPEED : ACTOR_WALK_SPEED;
      const stride = kind === 'skip' ? HUMAN_GAIT3D_SPECS.skip.stride : reachableHumanStride(kind, HUMAN_GAIT3D_SPECS[kind], HOME_INDOOR_PROFILE.human.scale);
      for (const r of res) {
        expect(r.groundRelErr).toBeLessThan(1e-12);
        expect(r.groundPerSec).toBeCloseTo(speed * (kind === 'run' && gaitViewOf(r.dir) === 'side' ? 1.1 : 1), 6);
        expect(r.stepsPerSec).toBeCloseTo(speed/stride, 6);
      }
      expect(range(res.map(r => r.stepsPerSec))).toBeLessThan(1e-8);
    }
  });

  it('侧走后腿略屈，侧跑落地缓冲后升高，双臂与对侧腿协同', () => {
    for (const scale of [.33, .265]) {
      const sample = (kind: 'walk'|'run', phase: number) => solveHumanGait3D({ kind, facing:'right', phase, blend:1, pxPerUnit:1/scale, motionScale:1 });
      for (let i=0; i<64; i++) {
        const leg = sample('walk', i/64).legs.right;
        const flex = 180 - leg.kneeInteriorDeg;
        if (leg.q >= .22 && leg.q <= .36) expect(flex).toBeLessThan(38);
        if (leg.q >= .38 && leg.q <= .64) {
          expect(flex).toBeGreaterThan(5);
          expect(flex).toBeLessThan(48);
        }
      }
      const rise = (phase: number) => sample('run', phase).hipRisePx;
      expect(rise(.06)).toBeGreaterThan(rise(.12));
      expect(rise(.25)).toBeGreaterThan(rise(.12));
    }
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
        const { rig } = mountRig(facing, bodyType, .33);
        const arms = new Map<string, ArmSolution>();
        rig.inspect = (side, solution) => arms.set(side, solution);
        const ysA: number[] = [], ysB: number[] = [], xsA: number[] = [], lA: number[] = [], lB: number[] = [];
        let maxLen = 0;
        for (let i = 0; i < 32; i++) {
          rig.apply({ kind:'walk', phase:i/32, blend:1 }, facing);
          const a = arms.get('right')!, b = arms.get('left')!;
          ysA.push(a.wrist.z); ysB.push(b.wrist.z); xsA.push(a.wx);
          maxLen = Math.max(maxLen, Math.hypot(a.wx, a.wy));
          lA.push(rig.lastGait3D!.legs.right.sole3.w);
          lB.push(rig.lastGait3D!.legs.left.sole3.w);
        }
        const tag = bodyType + ' ' + facing;
        expect(range(xsA), tag).toBeGreaterThan(1);
        expect(range(xsA), tag).toBeLessThanOrEqual(16);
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
    * (frames[start]!.st.profile?.distance ?? 2 * (frames[start]!.st.spec ?? HUMAN_GAIT3D_SPECS[kind]).stride);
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
