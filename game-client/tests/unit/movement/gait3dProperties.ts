/**
 * Pixi 2.5D 阶段一：`gait3d` 纯 3D 步态数学的 `fast-check` 属性套件。
 *
 * 刻意不 import `vitest`（只依赖 `fast-check` 与被测纯数学模块），从而既能由 `gait3d.test.ts`（Vitest 薄包装，
 * 供 TestHub 统一套件调用）执行，也能在纯 Node 中打包直接运行 `runGait3DProperties` 获取真实属性验证证据。
 *
 * 覆盖契约：
 * 1. 随机 phase / blend / facing / headingDeg / kind / 速度（motionScale / stride / spec）变化下有限性（无 NaN / Infinity）；
 * 2. 固定骨长刚性：腿 L1/L2、手臂 `BONES` 长度与踝偏移比在所有随机输入下恒定（误差 < 1e-8）；
 * 3. 左右半周期镜像对称：L↔R 交换并错开 Δphase = 0.5、heading 取反（或四向 left↔right）在任意 blend 下严格镜像；
 * 4. 支撑脚世界漂移：稳态（任意恒定 blend / motionScale）与实时脚锁（随机 blend / motionScale 变化与平滑转向）均 < 0.05u（目标 < 0.01u）；
 * 5. 生物力学目标：walk 支撑膝内角主区 166°–172°、run 肘屈约 85°–100°、真实双腾空离地、后脚跟上踢、对侧交叉摆臂与少左右横甩。
 */
import * as fc from 'fast-check';
import { BONES } from '../../../src/core/scene/movement/upperLimb';
import { GAIT_SPECS, footGrounded, type GaitKind, type GaitSpec } from '../../../src/core/scene/movement/gait';
import {
  GAIT3D_LEG_BONES,
  applyGait3DWorldLock,
  createGait3DWorldLockState,
  solveGait3D,
  type Gait3DFrame,
  type Gait3DInput,
  type Gait3DLocalPoint,
} from '../../../src/core/scene/movement/gait3d';
import type { BodyType, FacingDir } from '../../../src/core/types';

export interface Gait3DPropertyResult {
  readonly name: string;
  readonly passed: boolean;
  readonly numRuns: number;
  readonly seed: number;
  readonly error?: string;
}

export interface Gait3DPropertyReport {
  readonly passed: boolean;
  readonly seed: number;
  readonly numRuns: number;
  readonly totalRunsPlanned: number;
  readonly results: readonly Gait3DPropertyResult[];
}

export interface Gait3DPropertyOptions {
  /** 每个属性的默认采样次数（缺省 200，纯 Node 证据运行可传更大值） */
  readonly numRuns?: number;
  /** fast-check 随机种子（缺省固定 20261228，便于复现；TestHub 可传入随机种子） */
  readonly seed?: number;
}

const KINDS: readonly GaitKind[] = ['walk', 'run', 'skip'];
const FACINGS: readonly FacingDir[] = ['down', 'up', 'right', 'left'];
const BODY_TYPES: readonly BodyType[] = ['girl', 'boy'];

const dbl = (min: number, max: number) => fc.double({ min, max, noNaN: true });
const kindArb = fc.constantFrom<GaitKind>(...KINDS);
const facingArb = fc.constantFrom<FacingDir>(...FACINGS);
const bodyArb = fc.constantFrom<BodyType>(...BODY_TYPES);

/** 合法宽域 GaitSpec（stance 落在求解器不二次夹紧的 0.12–0.82 区间，保证 grounded 与 q<stance 严格一致） */
const specArb: fc.Arbitrary<GaitSpec> = fc
  .record({
    kind: kindArb,
    stride: dbl(14, 60),
    stance: dbl(0.12, 0.82),
    brake: dbl(0.25, 0.75),
    armSwing: dbl(6, 48),
    backSwing: dbl(6, 45),
    elbow: dbl(30, 105),
    minFlex: dbl(8, 50),
    lift: dbl(2, 10),
    lean: dbl(0, 18),
    heelUp: dbl(0, 50),
    toeUp: dbl(0, 20),
    pushAt: dbl(0.4, 0.95),
    contactAt: dbl(0, 0.9),
  })
  .map((o) => ({
    ...GAIT_SPECS[o.kind],
    stride: o.stride,
    stance: o.stance,
    brake: o.brake,
    armSwing: o.armSwing,
    backSwing: o.backSwing,
    elbow: o.elbow,
    minFlex: o.minFlex,
    lift: o.lift,
    lean: o.lean,
    heelUp: o.heelUp,
    toeUp: o.toeUp,
    pushAt: o.pushAt,
    contactAt: o.contactAt,
  }));

const inputArb: fc.Arbitrary<Gait3DInput> = fc
  .tuple(
    dbl(-50, 50),
    dbl(-0.2, 1.2),
    kindArb,
    facingArb,
    fc.option(dbl(-1080, 1080), { nil: undefined }),
    dbl(0.05, 1.6),
    bodyArb,
    fc.option(specArb, { nil: undefined }),
    fc.option(fc.tuple(kindArb, dbl(0, 1)), { nil: undefined }),
  )
  .map(([phase, blend, kind, facing, headingDeg, motionScale, bodyType, spec, prev]): Gait3DInput => ({
    phase,
    blend,
    kind,
    facing,
    headingDeg,
    motionScale,
    bodyType,
    spec,
    previousKind: prev?.[0],
    transition: prev?.[1],
    armSwingScale: { left: 0.3, right: 1 },
  }));

function dist3(a: Gait3DLocalPoint, b: Gait3DLocalPoint): number {
  return Math.hypot(a.u - b.u, a.v - b.v, a.w - b.w);
}

function allNumbersFinite(v: unknown, seen = new Set<unknown>()): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (!v || typeof v !== 'object') return true;
  if (seen.has(v)) return true;
  seen.add(v);
  if (Array.isArray(v)) return v.every((item) => allNumbersFinite(item, seen));
  for (const value of Object.values(v as Record<string, unknown>)) {
    if (!allNumbersFinite(value, seen)) return false;
  }
  return true;
}

function mirrorFacing(f: FacingDir): FacingDir {
  switch (f) {
    case 'left':
      return 'right';
    case 'right':
      return 'left';
    default:
      return f;
  }
}

function isPermutation2(arr: readonly string[]): boolean {
  return arr.length === 2 && ((arr[0] === 'left' && arr[1] === 'right') || (arr[0] === 'right' && arr[1] === 'left'));
}

function assertMirrorPair(a: Gait3DFrame, b: Gait3DFrame, tol: number): void {
  for (const [sa, sb] of [
    ['right', 'left'],
    ['left', 'right'],
  ] as const) {
    const la = a.legs[sa];
    const lb = b.legs[sb];
    for (const [pa, pb] of [
      [la.hip3, lb.hip3],
      [la.knee3, lb.knee3],
      [la.sole3, lb.sole3],
      [la.ankle3, lb.ankle3],
    ] as const) {
      const err = Math.hypot(pa.u + pb.u, pa.v - pb.v, pa.w - pb.w);
      if (!(err < tol)) throw new Error(`mirror leg 3D mismatch u=${pa.u.toFixed(6)} vs ${(-pb.u).toFixed(6)}, err=${err}`);
    }
    const aa = a.arms[sa];
    const ab = b.arms[sb];
    for (const [pa, pb] of [
      [aa.shoulder3, ab.shoulder3],
      [aa.elbow3, ab.elbow3],
      [aa.wrist3, ab.wrist3],
    ] as const) {
      const err = Math.hypot(pa.u + pb.u, pa.v - pb.v, pa.w - pb.w);
      if (!(err < tol)) throw new Error(`mirror arm 3D mismatch err=${err}`);
    }
  }
}

function medianOf(values: readonly number[]): number {
  const s = [...values].sort((x, y) => x - y);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1]! + s[mid]!) * 0.5 : s[mid]!;
}

function corr(xs: readonly number[], ys: readonly number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let c = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    c += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  return vx > 0 && vy > 0 ? c / Math.sqrt(vx * vy) : 0;
}

/** 纯 fast-check 属性运行入口：全部属性独立运行并汇总（任一失败时 passed=false，附 counterexample 详情） */
export async function runGait3DProperties(opts: Gait3DPropertyOptions = {}): Promise<Gait3DPropertyReport> {
  const baseNumRuns = Math.max(20, Math.floor(opts.numRuns ?? 200));
  const baseSeed = Math.floor(opts.seed ?? 20261228) >>> 0;
  const results: Gait3DPropertyResult[] = [];

  const runOne = async (name: string, property: fc.Property<unknown>, numRuns: number, seedOffset: number): Promise<void> => {
    const seed = (baseSeed + seedOffset * 7919) >>> 0;
    try {
      await fc.assert(property, { numRuns, seed });
      results.push({ name, passed: true, numRuns, seed });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({ name, passed: false, numRuns, seed, error: message });
    }
  };

  // 1. 有限性 + grounded 一致性 + 深度排序合法性（随机宽域输入，含极端 phase / blend / 速度 / 斜向 heading）
  await runOne(
    'finiteness-under-random-phase-blend-facing-kind-speed',
    fc.property(inputArb, (input) => {
      const f = solveGait3D(input);
      if (!allNumbersFinite(f)) throw new Error(`non-finite output for input ${JSON.stringify({ phase: input.phase, blend: input.blend, kind: input.kind })}`);
      if (!isPermutation2(f.legOrder) || !isPermutation2(f.armOrder)) throw new Error('legOrder/armOrder not permutations');
      const stanceSpec = input.spec && Number.isFinite(input.spec.stance) ? input.spec.stance : GAIT_SPECS[f.kind].stance;
      for (const s of ['left', 'right'] as const) {
        if (f.legs[s].grounded !== footGrounded(input.spec && Number.isFinite(input.spec.stride) ? input.spec : GAIT_SPECS[f.kind], f.legs[s].q)) {
          throw new Error('grounded flag inconsistent with footGrounded(spec, q)');
        }
        if (!(stanceSpec > 0)) throw new Error('stance non-positive');
      }
      if (f.airborne !== (!f.legs.left.grounded && !f.legs.right.grounded)) throw new Error('airborne flag mismatch');
      return true;
    }),
    baseNumRuns * 3,
    1,
  );

  // 2. 骨长刚性（腿 L1/L2、踝刚性短节、手臂 BONES 长度在任意 phase/blend/facing/kind/速度下恒定）
  await runOne(
    'bone-lengths-rigid-under-all-parameters',
    fc.property(inputArb, (input) => {
      const f = solveGait3D(input);
      const bt: BodyType = input.bodyType === 'boy' ? 'boy' : 'girl';
      const [l1, l2] = GAIT3D_LEG_BONES[bt];
      const [a1, a2] = BONES[bt];
      for (const s of ['left', 'right'] as const) {
        const l = f.legs[s];
        const e1 = Math.abs(dist3(l.hip3, l.knee3) - l1);
        const e2 = Math.abs(dist3(l.knee3, l.sole3) - l2);
        if (e1 > 1e-8 || e2 > 1e-8) throw new Error(`leg bone length drift: e1=${e1}, e2=${e2}`);
        const arm = f.arms[s];
        const ea1 = Math.abs(dist3(arm.shoulder3, arm.elbow3) - a1);
        const ea2 = Math.abs(dist3(arm.elbow3, arm.wrist3) - a2);
        if (ea1 > 1e-8 || ea2 > 1e-8) throw new Error(`arm bone length drift: ea1=${ea1}, ea2=${ea2}`);
      }
      return true;
    }),
    baseNumRuns * 3,
    2,
  );

  // 3a. 半周期镜像对称（连续斜向 heading：A 用 headingDeg，B 用 phase+0.5 与 -headingDeg，L↔R 交换后 3D 与屏幕投影都镜像）
  await runOne(
    'half-cycle-mirror-symmetry-continuous-heading-any-blend',
    fc.property(
      fc.tuple(dbl(0, 1), dbl(0, 1), kindArb, dbl(-180, 180), dbl(0.3, 1.4), bodyArb, fc.option(specArb, { nil: undefined })),
      ([phase, blend, kind, headingDeg, motionScale, bodyType, spec]) => {
        const a = solveGait3D({ phase, blend, kind, headingDeg, motionScale, bodyType, spec });
        const b = solveGait3D({ phase: phase + 0.5, blend, kind, headingDeg: -headingDeg, motionScale, bodyType, spec });
        assertMirrorPair(a, b, 1e-6);
        for (const [sa, sb] of [
          ['right', 'left'],
          ['left', 'right'],
        ] as const) {
          const pa = a.legs[sa].knee;
          const pb = b.legs[sb].knee;
          if (Math.abs(pa.x - 160 + (pb.x - 160)) > 1e-5 || Math.abs(pa.y - pb.y) > 1e-5 || Math.abs(pa.z - pb.z) > 1e-5) {
            throw new Error(`projected knee mirror mismatch: A(${pa.x},${pa.y}) B(${pb.x},${pb.y})`);
          }
          const wa = a.arms[sa].wrist;
          const wb = b.arms[sb].wrist;
          if (Math.abs(wa.x - 160 + (wb.x - 160)) > 1e-5 || Math.abs(wa.y - wb.y) > 1e-5) {
            throw new Error('projected wrist mirror mismatch');
          }
        }
        return true;
      },
    ),
    baseNumRuns * 2,
    3,
  );

  // 3b. 四向 facing 镜像（down/up 自镜像交换左右、left↔right 镜像）在任意 blend 下成立
  await runOne(
    'half-cycle-mirror-symmetry-four-facing-any-blend',
    fc.property(fc.tuple(dbl(0, 1), dbl(0, 1), kindArb, facingArb, dbl(0.3, 1.4), bodyArb), ([phase, blend, kind, facing, motionScale, bodyType]) => {
      const a = solveGait3D({ phase, blend, kind, facing, motionScale, bodyType });
      const b = solveGait3D({ phase: phase + 0.5, blend, kind, facing: mirrorFacing(facing), motionScale, bodyType });
      assertMirrorPair(a, b, 1e-6);
      return true;
    }),
    baseNumRuns * 2,
    4,
  );

  // 4a. 稳态支撑脚世界漂移（stateless，任意恒定 blend ∈ [0,1]、恒定 motionScale、跨 phase 整数回卷也成立）：< 0.01u
  await runOne(
    'steady-stance-world-drift-below-0.01u-any-constant-blend',
    fc.property(
      fc.tuple(kindArb, dbl(0.15, 1), dbl(0.3, 1.4), dbl(-180, 180), bodyArb, dbl(0.001, 0.012), dbl(0, 1)),
      ([kind, blend, motionScale, headingDeg, bodyType, stepDPhase, seedQ]) => {
        const spec = GAIT_SPECS[kind];
        // 选步内起始相位 qa ∈ (0, stance - span) 确保后续 12 步都在同一连续支撑窗内（含 phase 跨 1→0 回卷场景）
        const qStart = 0.02 + seedQ * Math.max(0.01, spec.stance * 0.4);
        const idx: 0 | 1 = seedQ < 0.5 ? 1 : 0;
        // 由 footCyclePhase 反解一个落在目标步内相位的 cyclePhase
        const basePhase = spec.contactAt * 0.5 + (idx === 0 ? 0.5 : 0) + qStart;
        let prevWorld: { x: number; yUp: number; z: number } | null = null;
        let maxD = 0;
        for (let k = 0; k < 12; k += 1) {
          const p = basePhase + k * stepDPhase;
          const f = solveGait3D({ phase: p, kind, blend, motionScale, headingDeg, bodyType, spec });
          const l = f.legs[idx === 0 ? 'right' : 'left'];
          if (!l.grounded) break;
          if (prevWorld) {
            maxD = Math.max(maxD, Math.hypot(l.worldSole.x - prevWorld.x, l.worldSole.yUp - prevWorld.yUp, l.worldSole.z - prevWorld.z));
          } else prevWorld = l.worldSole;
        }
        if (!(maxD < 0.01)) throw new Error(`steady stance world drift ${maxD} >= 0.01u`);
        return true;
      },
    ),
    baseNumRuns * 2,
    5,
  );

  // 4b. 实时世界脚锁在随机 blend 跳变、motionScale（速度）变化与平滑转向下支撑脚世界漂移 < 0.05u（目标 < 0.01u），且骨长刚性不破
  await runOne(
    'world-lock-drift-under-blend-speed-turning-below-0.05u',
    fc.property(fc.tuple(kindArb, bodyArb, dbl(-180, 180), dbl(0, 1)), ([kind, bodyType, h0, p0]) => {
      let lockState = createGait3DWorldLockState();
      let phase = p0;
      let headingDeg = h0;
      let stateRng = ((p0 * 1e6) ^ (h0 * 1e3)) >>> 0 || 1;
      const nextRnd = (): number => {
        stateRng = (Math.imul(stateRng, 1664525) + 1013904223) >>> 0;
        return stateRng / 4294967296;
      };
      const prevQ: Record<'left' | 'right', number | null> = { left: null, right: null };
      const anchor: Record<'left' | 'right', { x: number; yUp: number; z: number } | null> = { left: null, right: null };
      const [l1, l2] = GAIT3D_LEG_BONES[bodyType];
      let maxDrift = 0;
      for (let step = 0; step < 64; step += 1) {
        phase = (phase + 0.002 + nextRnd() * 0.012) % 1;
        headingDeg += (nextRnd() - 0.5) * 8; // 每帧最大 ±4° 平滑转向
        const blend = nextRnd(); // 每帧随机 blend ∈ [0,1]
        const motionScale = 0.3 + nextRnd() * 1.2; // 每帧随机速度幅度
        let f = solveGait3D({ phase, kind, blend, motionScale, headingDeg });
        ({ frame: f, state: lockState } = applyGait3DWorldLock(lockState, f, bodyType));
        for (const s of ['left', 'right'] as const) {
          const l = f.legs[s];
          if (Math.abs(dist3(l.hip3, l.knee3) - l1) > 1e-8 || Math.abs(dist3(l.knee3, l.sole3) - l2) > 1e-8) {
            throw new Error('bone length broken after world lock');
          }
          const pq = prevQ[s];
          const cont = l.grounded && pq !== null && l.q - pq >= -1e-4 && l.q - pq < 0.25;
          if (cont && anchor[s]) {
            const a = anchor[s]!;
            maxDrift = Math.max(maxDrift, Math.hypot(l.worldSole.x - a.x, l.worldSole.yUp - a.yUp, l.worldSole.z - a.z));
          } else if (l.grounded) {
            anchor[s] = { ...l.worldSole };
          }
          if (!l.grounded) anchor[s] = null;
          prevQ[s] = l.grounded ? l.q : null;
        }
      }
      if (!(maxDrift < 0.05)) throw new Error(`world-lock stance drift ${maxDrift} >= 0.05u`);
      return true;
    }),
    baseNumRuns,
    6,
  );

  // 5a. walk 支撑膝内角主区 166°–172°（默认 spec、稳态 blend=1，全周期扫描任意朝向/体型）
  await runOne(
    'walk-stance-knee-main-band-166-172',
    fc.property(fc.tuple(facingArb, bodyArb, fc.option(dbl(-180, 180), { nil: undefined })), ([facing, bodyType, headingDeg]) => {
      const knees: number[] = [];
      const N = 160;
      for (let i = 0; i < N; i += 1) {
        const f = solveGait3D({ phase: i / N, kind: 'walk', blend: 1, facing, headingDeg, bodyType });
        for (const s of ['left', 'right'] as const) if (f.legs[s].grounded) knees.push(f.legs[s].kneeInteriorDeg);
      }
      if (knees.length < N * 0.5) throw new Error('walk stance sample count unexpectedly small');
      const minK = Math.min(...knees);
      const maxK = Math.max(...knees);
      const med = medianOf(knees);
      const inBand = knees.filter((k) => k >= 166 && k <= 172).length / knees.length;
      if (minK < 165.9 || maxK > 172.1 || med < 166 || med > 172 || inBand < 0.98) {
        throw new Error(`walk stance knee out of band: min=${minK.toFixed(2)} max=${maxK.toFixed(2)} med=${med.toFixed(2)} inBand=${inBand}`);
      }
      return true;
    }),
    baseNumRuns,
    7,
  );

  // 5b. run：真实双腾空（腾空相存在且腾空相双脚明显离地）、前摆肘屈 88°–100°、后摆肘腕拉到肩后、后脚跟踢高
  await runOne(
    'run-double-flight-elbow-front-88-100-and-heel-kick',
    fc.property(fc.tuple(bodyArb, fc.option(dbl(-180, 180), { nil: undefined })), ([bodyType, headingDeg]) => {
      const N = 256;
      let airCount = 0;
      let bestFlightMinLift = 0;
      let maxSwingSoleV = 0;
      let minFlex = Infinity;
      let maxFlex = -Infinity;
      let minForwardPeakFlex = Infinity;
      let maxForwardPeakFlex = -Infinity;
      let minBackElbowRelW = Infinity;
      let minBackWristRelW = Infinity;
      for (let i = 0; i < N; i += 1) {
        const f = solveGait3D({ phase: i / N, kind: 'run', blend: 1, bodyType, headingDeg });
        if (f.airborne) {
          airCount += 1;
          bestFlightMinLift = Math.max(bestFlightMinLift, Math.min(f.legs.left.sole3.v, f.legs.right.sole3.v));
        }
        for (const s of ['left', 'right'] as const) {
          const l = f.legs[s];
          if (!l.grounded) maxSwingSoleV = Math.max(maxSwingSoleV, l.sole3.v);
          const arm = f.arms[s];
          minFlex = Math.min(minFlex, arm.elbowFlexDeg);
          maxFlex = Math.max(maxFlex, arm.elbowFlexDeg);
          if (arm.shoulderSwingDeg > 20) {
            minForwardPeakFlex = Math.min(minForwardPeakFlex, arm.elbowFlexDeg);
            maxForwardPeakFlex = Math.max(maxForwardPeakFlex, arm.elbowFlexDeg);
          }
          minBackElbowRelW = Math.min(minBackElbowRelW, arm.elbow3.w - arm.shoulder3.w);
          minBackWristRelW = Math.min(minBackWristRelW, arm.wrist3.w - arm.shoulder3.w);
        }
      }
      const airFrac = airCount / N;
      if (airFrac < 0.2 || airFrac > 0.5) throw new Error(`run airborne fraction ${airFrac} outside [0.2, 0.5]`);
      if (bestFlightMinLift < 12) throw new Error(`run mid-flight min foot clearance too small: ${bestFlightMinLift}`);
      if (maxSwingSoleV < 22) throw new Error(`run heel kick swing lift too small: ${maxSwingSoleV}`);
      if (minFlex < 64 || maxFlex > 100.1) throw new Error(`run elbow flexion [${minFlex.toFixed(2)}, ${maxFlex.toFixed(2)}] outside [64°, 100°]`);
      if (minForwardPeakFlex < 87.5 || maxForwardPeakFlex > 100.1) {
        throw new Error(`run forward-swing elbow flexion [${minForwardPeakFlex.toFixed(2)}, ${maxForwardPeakFlex.toFixed(2)}] outside 88–100°`);
      }
      if (minBackElbowRelW > -18 || minBackWristRelW > -8) {
        throw new Error(`run back-swing failed to pull behind shoulder: minElbowW=${minBackElbowRelW.toFixed(1)}, minWristW=${minBackWristRelW.toFixed(1)}`);
      }
      return true;
    }),
    baseNumRuns,
    8,
  );

  // 5c. 对侧交叉摆臂（同侧腿前迈时同侧臂后摆、对侧臂前摆）与 walk 少左右横甩、多前后摆
  await runOne(
    'contralateral-cross-swing-and-sagittal-walk-arms',
    fc.property(fc.tuple(dbl(0, 1), dbl(0.8, 1.2)), ([phaseOffset, motionScale]) => {
      for (const kind of ['walk', 'run'] as const) {
        const rw: number[] = [];
        const ra: number[] = [];
        const la: number[] = [];
        const N = 128;
        for (let i = 0; i < N; i += 1) {
          const f = solveGait3D({ phase: phaseOffset + i / N, kind, blend: 1, motionScale });
          rw.push(f.legs.right.sole3.w);
          ra.push(f.arms.right.shoulderSwingDeg);
          la.push(f.arms.left.shoulderSwingDeg);
        }
        const cSame = corr(rw, ra);
        const cCross = corr(rw, la);
        if (!(cSame < -0.3 && cCross > 0.3)) throw new Error(`contralateral swing corr too weak: same=${cSame}, cross=${cCross}`);
      }
      {
        const us: number[] = [];
        const ws: number[] = [];
        for (let i = 0; i < 128; i += 1) {
          const f = solveGait3D({ phase: phaseOffset + i / 128, kind: 'walk', blend: 1, motionScale });
          us.push(f.arms.right.wrist3.u);
          ws.push(f.arms.right.wrist3.w);
        }
        const uRange = Math.max(...us) - Math.min(...us);
        const wRange = Math.max(...ws) - Math.min(...ws);
        if (!(wRange > 3 * uRange && uRange < 12)) throw new Error(`walk arm lateral sway too large: uRange=${uRange}, wRange=${wRange}`);
      }
      return true;
    }),
    Math.max(80, baseNumRuns),
    9,
  );

  // 5d. 正/背面任意相位下：两只手绝不同时位于躯干中线前侧，且手腕绝不越过对侧躯干中线（并在交替摆臂相位真实一前一后）
  await runOne(
    'front-back-arms-never-both-in-front-of-torso-or-cross-midline',
    fc.property(
      fc.tuple(dbl(0, 1), dbl(0, 1), kindArb, fc.constantFrom<FacingDir>('down', 'up'), dbl(0.4, 1.3), bodyArb),
      ([phase, blend, kind, facing, motionScale, bodyType]) => {
        const f = solveGait3D({ phase, blend, kind, facing, motionScale, bodyType });
        const ar = f.arms.right;
        const al = f.arms.left;
        const midU = f.pelvis3.u;
        const midX = f.pelvis.x;
        const shoulderHalfU = Math.abs(ar.shoulder3.u - midU);

        // 1) 手腕绝不越过对侧躯干中线（3D 解剖坐标 + 正/背面屏幕投影双重保证）
        if (!(ar.wrist3.u > midU + 10) || !(al.wrist3.u < midU - 10)) {
          throw new Error(
            `wrist crossed/crowded torso midline (${kind} ${facing} p=${phase.toFixed(3)}): rightU=${(ar.wrist3.u - midU).toFixed(1)}, leftU=${(al.wrist3.u - midU).toFixed(1)}`,
          );
        }
        if ((ar.wrist.x - midX) * (ar.shoulder.x - midX) <= 0 || (al.wrist.x - midX) * (al.shoulder.x - midX) <= 0) {
          throw new Error(`projected wrist crossed torso center x (${kind} ${facing})`);
        }

        // 2) 正/背面任意相位下，两只手不能同时位于躯干中线前侧：
        //    a. 双肘绝不同时伸到肩关节平面前侧（至少一侧肘部处于或退至肩关节平面及后方）
        const eRelWR = ar.elbow3.w - ar.shoulder3.w;
        const eRelWL = al.elbow3.w - al.shoulder3.w;
        if (eRelWR > 0.5 && eRelWL > 0.5) {
          throw new Error(`both elbows simultaneously ahead of shoulder (${kind} ${facing} p=${phase.toFixed(3)}): eR=${eRelWR.toFixed(1)}, eL=${eRelWL.toFixed(1)}`);
        }
        //    b. 双腕绝不同时既位于肩关节前侧又内收到躯干胸廓宽度之内（杜绝双手同时浮在胸/腹前）
        const wRelWR = ar.wrist3.w - ar.shoulder3.w;
        const wRelWL = al.wrist3.w - al.shoulder3.w;
        const rightInChestFront = wRelWR > 0 && Math.abs(ar.wrist3.u - midU) < shoulderHalfU;
        const leftInChestFront = wRelWL > 0 && Math.abs(al.wrist3.u - midU) < shoulderHalfU;
        if (rightInChestFront && leftInChestFront) {
          throw new Error(`both hands simultaneously in front of chest midline (${kind} ${facing} p=${phase.toFixed(3)})`);
        }

        // 3) 稳态交替峰值相位（一侧明显前摆、一侧明显后摆）下，以肩关节为基准面的镜头深度必须严格一正一负
        if (blend > 0.85 && motionScale >= 0.8 && (kind === 'walk' || kind === 'run')) {
          const swingGap = Math.abs(ar.shoulderSwingDeg - al.shoulderSwingDeg);
          const threshold = kind === 'run' ? 50 : 24;
          if (swingGap >= threshold) {
            const zDir = facing === 'down' ? 1 : -1;
            const relZR = zDir * (wRelWR * 0.5 + eRelWR * 0.5);
            const relZL = zDir * (wRelWL * 0.5 + eRelWL * 0.5);
            if (!(relZR * relZL < 0)) {
              throw new Error(
                `alternating peak arms not opposite depth signs (${kind} ${facing} p=${phase.toFixed(3)}): relZR=${relZR.toFixed(1)}, relZL=${relZL.toFixed(1)}`,
              );
            }
          }
        }
        return true;
      },
    ),
    baseNumRuns * 2,
    10,
  );

  const totalRunsPlanned = results.reduce((s, r) => s + r.numRuns, 0);
  return {
    passed: results.every((r) => r.passed),
    seed: baseSeed,
    numRuns: baseNumRuns,
    totalRunsPlanned,
    results,
  };
}
