/**
 * D14 CoordinationCheck（60 号 §5 缺口行 38：整体运动协调——对侧肢体反相、肩 → 肘 → 腕的相位滞后、
 * 相邻帧的跨键突变。D07 只看单键相邻帧，这里看键与键之间的关系）。
 *
 * 三项独立测量（都来自 state.angles 的每帧关节角，度）：
 * 1. 反相对（antiPhase）：两条键的均值中心化信号在大多数有效帧里必须异号（左臂 vs 右腿、左臂 vs 右臂）。
 *    有效帧 = 两键都去均值后幅度都超过 eps 的帧；有效帧太少（信号几乎不动）测不出相位 = BLOCKED，不猜。
 * 2. 滞后链（lagChains）：链上后一节的极值帧必须落在前一节之后 [minLagFrames, maxLagFrac × N] 帧内
 *    （腕的峰值跟着肘、肘跟着肩；领先或滞后太多都是假联动）。
 * 3. 孤儿突变（orphanDelta）：相邻两帧间某条键跳超过 orphanDeltaDeg、而全部声明键里其它键的总跳动
 *    不到 orphanQuietDeg——单关节瞬移不是协调运动。
 *
 * 角度差一律走最短弧（360° 回卷不炸，U60-04）。任一子项失败即 FAIL：metric / actual / limit 报首个失败的
 * 子项，reason 覆盖全部失败；PASS 时 metric 报 antiphase_agreement（没声明反相对时报 chain_lag_frames）。
 *
 * 参数（case 声明，审查时可覆盖）：
 *   parameters.coordination: {
 *     antiPhase?: [{ a, b, minAgreement? }]                  默认 minAgreement 0.75
 *     lagChains?: [{ keys: [k1, k2, …], minLagFrames? = 0, maxLagFrac? = 0.4 }]
 *     orphanDeltaDeg? = 45, orphanQuietDeg? = 8
 *   }
 */
import type { AssertionContext, AssertionFn, AssertionResult } from '../core/types.js';
import { shortestAngleDeltaDeg } from './angles.js';

export const D14_ID = 'D14_CoordinationCheck';

export interface AntiPhasePair {
  readonly a: string;
  readonly b: string;
  readonly minAgreement?: number;
}

export interface LagChain {
  readonly keys: readonly string[];
  readonly minLagFrames?: number;
  readonly maxLagFrac?: number;
}

export interface CoordinationParameters {
  readonly antiPhase?: readonly AntiPhasePair[];
  readonly lagChains?: readonly LagChain[];
  readonly orphanDeltaDeg?: number;
  readonly orphanQuietDeg?: number;
}

export const D14_DEFAULT_MIN_AGREEMENT = 0.75;
export const D14_DEFAULT_MAX_LAG_FRAC = 0.4;
export const D14_DEFAULT_ORPHAN_DELTA_DEG = 45;
export const D14_DEFAULT_ORPHAN_QUIET_DEG = 8;

/** 均值中心化后算得上「在动」的最小幅度（度）；低于它视为平信号 */
const FLAT_EPS_DEG = 2;
/** 反相判定至少需要的有效帧占比（其余帧两键有一边几乎不动） */
const MIN_COVERED_FRAC = 0.6;

function anglesOf(ctx: AssertionContext): Array<Record<string, number> | undefined> {
  return ctx.samples.map((s) => s.state.angles as Record<string, number> | undefined);
}

function seriesOf(ctx: AssertionContext, key: string): Array<number | undefined> {
  return anglesOf(ctx).map((a) => {
    const v = a?.[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  });
}

/** 键的第一个极值帧（样本序号）；全缺 = undefined */
function argmax(series: readonly (number | undefined)[]): number | undefined {
  let best: number | undefined;
  let bestV = -Infinity;
  series.forEach((v, i) => {
    if (v !== undefined && v > bestV) {
      bestV = v;
      best = i;
    }
  });
  return best;
}

export const D14_CoordinationCheck: AssertionFn = (ctx: AssertionContext): AssertionResult => {
  const id = D14_ID;
  const params = (ctx.testCase.parameters.coordination ?? {}) as CoordinationParameters;
  const pairs = params.antiPhase ?? [];
  const chains = params.lagChains ?? [];
  const orphanDelta = params.orphanDeltaDeg ?? D14_DEFAULT_ORPHAN_DELTA_DEG;
  const orphanQuiet = params.orphanQuietDeg ?? D14_DEFAULT_ORPHAN_QUIET_DEG;
  if (pairs.length === 0 && chains.length === 0) {
    return { id, verdict: 'BLOCKED', frameIds: [], reason: 'Missing parameters.coordination (antiPhase / lagChains)' };
  }
  if (ctx.samples.length < 4) {
    return { id, verdict: 'BLOCKED', frameIds: [], reason: 'Insufficient samples for coordination check' };
  }

  const declaredKeys = [...new Set([...pairs.flatMap((p) => [p.a, p.b]), ...chains.flatMap((c) => [...c.keys])])];
  const series = new Map<string, Array<number | undefined>>(declaredKeys.map((k) => [k, seriesOf(ctx, k)]));
  for (const k of declaredKeys) {
    if (series.get(k)!.every((v) => v === undefined)) {
      return { id, verdict: 'BLOCKED', frameIds: [], reason: `No angle samples for declared key "${k}"` };
    }
  }

  const failFrames: number[] = [];
  const reasons: string[] = [];
  type Failure = { metric: string; actual: number; limit: number; unit: string };
  const failures: Failure[] = [];
  const fail = (frame: number, reason: string, f: Failure): void => {
    if (!failFrames.includes(frame)) failFrames.push(frame);
    if (reasons.length < 6) reasons.push(`frame ${frame}: ${reason}`);
    failures.push(f);
  };

  // ---- 1. 反相对 ----
  let minAgreement = Infinity;
  let minAgreementLimit = D14_DEFAULT_MIN_AGREEMENT;
  for (const pair of pairs) {
    const limit = pair.minAgreement ?? D14_DEFAULT_MIN_AGREEMENT;
    minAgreementLimit = limit;
    const a = series.get(pair.a)!;
    const b = series.get(pair.b)!;
    const defined = (vs: readonly (number | undefined)[]): number[] => vs.filter((v): v is number => v !== undefined);
    const meanA = defined(a).reduce((s, v) => s + v, 0) / Math.max(1, defined(a).length);
    const meanB = defined(b).reduce((s, v) => s + v, 0) / Math.max(1, defined(b).length);
    let covered = 0;
    let agree = 0;
    let usable = 0;
    ctx.samples.forEach((_sample, i) => {
      const va = a[i];
      const vb = b[i];
      if (va === undefined || vb === undefined) return;
      usable++;
      const da = va - meanA;
      const db = vb - meanB;
      if (Math.abs(da) < FLAT_EPS_DEG || Math.abs(db) < FLAT_EPS_DEG) return;
      covered++;
      if (Math.sign(da) !== Math.sign(db)) agree++;
    });
    if (covered < Math.max(2, Math.ceil(usable * MIN_COVERED_FRAC))) {
      return {
        id,
        verdict: 'BLOCKED',
        frameIds: [],
        reason: `Anti-phase pair "${pair.a}" vs "${pair.b}" is too flat to measure (${covered}/${usable} frames move more than ${FLAT_EPS_DEG}°)`,
      };
    }
    const agreement = agree / covered;
    if (agreement < minAgreement) minAgreement = agreement;
    if (agreement < limit) {
      const firstBad = ctx.samples.find((_sample, i) => {
        const va = a[i];
        const vb = b[i];
        return va !== undefined && vb !== undefined && Math.abs(va - meanA) >= FLAT_EPS_DEG && Math.abs(vb - meanB) >= FLAT_EPS_DEG && Math.sign(va - meanA) === Math.sign(vb - meanB);
      });
      fail(firstBad?.frame ?? ctx.samples[0].frame, `Anti-phase pair "${pair.a}" vs "${pair.b}" agrees only ${(agreement * 100).toFixed(1)}% (limit ${(limit * 100).toFixed(0)}%): they swing in phase`, {
        metric: 'antiphase_agreement',
        actual: Number(agreement.toFixed(4)),
        limit,
        unit: 'ratio',
      });
    }
  }

  // ---- 2. 滞后链 ----
  let worstLag = 0;
  let worstLagLimit = 0;
  const n = ctx.samples.length;
  for (const chain of chains) {
    const minLag = chain.minLagFrames ?? 0;
    const maxLag = Math.max(minLag, Math.round((chain.maxLagFrac ?? D14_DEFAULT_MAX_LAG_FRAC) * n));
    worstLagLimit = maxLag;
    const peaks = chain.keys.map((k) => argmax(series.get(k)!));
    for (let i = 0; i + 1 < chain.keys.length; i++) {
      const p0 = peaks[i];
      const p1 = peaks[i + 1];
      if (p0 === undefined || p1 === undefined) continue;
      const lag = (p1 - p0 + n) % n;
      if (lag > worstLag) worstLag = lag;
      if (lag < minLag || lag > maxLag) {
        fail(ctx.samples[p1]?.frame ?? 0, `Lag chain "${chain.keys.join(' → ')}": "${chain.keys[i + 1]}" peaks ${lag} frames after "${chain.keys[i]}" (allowed ${minLag}..${maxLag})`, {
          metric: 'chain_lag_frames',
          actual: lag,
          limit: maxLag,
          unit: 'frames',
        });
      }
    }
  }

  // ---- 3. 孤儿突变 ----
  const angleFrames = anglesOf(ctx);
  for (let i = 1; i < ctx.samples.length; i++) {
    const prev = angleFrames[i - 1];
    const curr = angleFrames[i];
    if (!prev || !curr) continue;
    let maxKey: string | undefined;
    let maxDelta = 0;
    let totalOther = 0;
    const deltas = new Map<string, number>();
    for (const k of declaredKeys) {
      const a = prev[k];
      const b = curr[k];
      if (typeof a !== 'number' || typeof b !== 'number') continue;
      const d = Math.abs(shortestAngleDeltaDeg(a, b));
      deltas.set(k, d);
      if (d > maxDelta) {
        totalOther += maxDelta;
        maxDelta = d;
        maxKey = k;
      } else {
        totalOther += d;
      }
    }
    if (maxKey !== undefined && maxDelta > orphanDelta && totalOther < orphanQuiet) {
      fail(ctx.samples[i].frame, `Orphan jump: "${maxKey}" moved ${maxDelta.toFixed(1)}° while all other declared keys moved ${totalOther.toFixed(1)}° in total (limits ${orphanDelta}° / ${orphanQuiet}°)`, {
        metric: 'orphan_delta_deg',
        actual: Number(maxDelta.toFixed(2)),
        limit: orphanDelta,
        unit: 'deg',
      });
    }
  }

  if (failures.length > 0) {
    const first = failures[0]!;
    return {
      id,
      verdict: 'FAIL',
      metric: first.metric,
      actual: first.actual,
      limit: first.limit,
      unit: first.unit,
      frameIds: failFrames,
      reason: `Coordination violated: ${reasons.join('; ')}`,
    };
  }

  const passMetric = pairs.length > 0
    ? { metric: 'antiphase_agreement', actual: Number(minAgreement.toFixed(4)), limit: minAgreementLimit, unit: 'ratio' }
    : { metric: 'chain_lag_frames', actual: worstLag, limit: worstLagLimit, unit: 'frames' };
  return { id, verdict: 'PASS', ...passMetric, frameIds: [] };
};
