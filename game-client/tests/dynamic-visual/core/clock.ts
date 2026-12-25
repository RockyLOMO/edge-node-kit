import type { FixedClock } from './types.js';

/**
 * 固定步长的确定性时钟（60 号 §3 / §9）：adapter 取「现在」只用它，runner 每步显式 advance。
 * 不读 Date.now / performance.now：同一个 seed + 同一个 case 在任何机器上时间轴完全一样。
 * @param startMs 起始时刻（毫秒），默认 0
 */
export function createFixedClock(startMs = 0): FixedClock {
  if (!Number.isFinite(startMs) || startMs < 0) {
    throw new Error(`Fixed clock start must be a finite non-negative number, got ${String(startMs)}`);
  }
  let tMs = startMs;
  let tick = 0;
  return {
    get tMs(): number {
      return tMs;
    },
    get tick(): number {
      return tick;
    },
    advance(ms: number): void {
      // 负数或非有限的步长会让时间轴失去单调性，直接拒绝，不悄悄变成 0
      if (!Number.isFinite(ms) || ms < 0) {
        throw new Error(`Fixed clock cannot advance by ${String(ms)}ms`);
      }
      if (ms > 0) {
        tMs += ms;
        tick += 1;
      }
    },
  };
}

/** 由 seed 决定的确定性随机数：返回 0 ≤ r < 1 */
export type SeededRng = () => number;

/**
 * mulberry32：32 位种子的 PRNG，输出与实现位置无关（同一个 seed 在 Node / 浏览器里序列一致）。
 * CaseDef.seed 经 ToUint32 规范化，所以负数、小数seed 也是确定的（不是悄悄丢精度，而是显式取模）。
 */
export function createSeededRng(seed: number): SeededRng {
  if (!Number.isFinite(seed)) {
    throw new Error(`RNG seed must be a finite number, got ${String(seed)}`);
  }
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 给 rng 加一个有界的整数取值（0 ≤ n < max），给需要随机挑选相位的 adapter 用；不偷偷用 Math.random */
export function seededInt(rng: SeededRng, maxExclusive: number): number {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) {
    throw new Error(`seededInt needs a positive integer bound, got ${String(maxExclusive)}`);
  }
  return Math.floor(rng() * maxExclusive);
}
