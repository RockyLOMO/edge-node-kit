/**
 * 浴缸泡泡的时间线（纯计算，不依赖 DOM）。
 *
 * 规则：
 * - 加泡泡后泡泡量保持满（level = 1），刚加入的 BATH_FOAM_FRESH_MS 内标记 fresh（起泡动画）；
 * - 人物泡在浴缸里期间不消散；
 * - 人物出浴（或不在浴缸里时加的泡泡停留 BATH_FOAM_HOLD_MS 后）开始消散，
 *   BATH_FOAM_FADE_MS 内 level 从 1 线性降到 0，之后清空。
 */

export const BATH_FOAM_FADE_MS = 5000;
export const BATH_FOAM_HOLD_MS = 5000;
export const BATH_FOAM_FRESH_MS = 700;

/** addedAt = 最近一次加泡泡的时间（0 = 没有泡泡）；fadeAt = 开始消散的时间（0 = 尚未开始） */
export interface BathFoamState {
  addedAt: number;
  fadeAt: number;
}

export interface BathFoamView {
  /** 当前泡泡量 0..1 */
  level: number;
  /** 正在消散 */
  fading: boolean;
  /** 刚加入，播放起泡动画 */
  fresh: boolean;
  /** 消散已经开始的毫秒数（未消散时为 0），用于跨重绘续接 CSS 动画 */
  elapsedFadeMs: number;
  /** 距离下一次状态变化（开始消散或彻底消失）还剩多少毫秒 */
  remainingMs: number;
}

export function bathFoamView(state: BathFoamState, now: number): BathFoamView | null {
  if (!state.addedAt) return null;
  const elapsedFadeMs = state.fadeAt ? Math.max(0, now - state.fadeAt) : 0;
  const level = state.fadeAt ? Math.max(0, 1 - elapsedFadeMs / BATH_FOAM_FADE_MS) : 1;
  if (level <= 0) return null;
  return {
    level,
    fading: state.fadeAt > 0,
    fresh: now - state.addedAt < BATH_FOAM_FRESH_MS,
    elapsedFadeMs,
    remainingMs: state.fadeAt ? BATH_FOAM_FADE_MS - elapsedFadeMs : Math.max(0, BATH_FOAM_HOLD_MS - (now - state.addedAt)),
  };
}

/**
 * 泡沫层里每一颗泡泡在消散过程的第几毫秒爆掉：按顺序错开，整体在消散结束前 500ms 内全部爆完。
 * order 用于把相邻的泡泡打散，避免看起来是「从左到右依次」消失。
 */
export function bathFoamPopAt(index: number, count: number): number {
  const safeCount = Math.max(1, count);
  const order = (index * 7) % safeCount;
  const span = Math.max(0, BATH_FOAM_FADE_MS - 500);
  return Math.round((order / safeCount) * span);
}
