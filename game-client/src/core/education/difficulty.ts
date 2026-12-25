/**
 * 全镇统一「自适应动态难度引擎」（src/core/ 零 DOM / 存储 / 网络依赖）。
 *
 * 设计基线：
 * - 取消所有面向玩家的手动选星（★ / ★★ / ★★★），默认从 Lv.1 起步；
 * - 四个独立维度分别追踪：
 *   - math_checkout：收银加减找零
 *   - math_shop：理货乘法 / 分餐 / 预算
 *   - english_listen：英文点单采购
 *   - mini_games：益智小游戏
 * - 晋级条件（连胜 + 耗时双达标）：
 *   - Lv.1 → Lv.2：连续独立过 5 关（无跳过、未用提示/兜底）且每关耗时 ≤ 25 秒
 *   - Lv.2 → Lv.3：连续独立过 5 关且每关耗时 ≤ 35 秒
 * - 静默防挫败保护：
 *   - Lv.2 / Lv.3 下连续 2 关触发多次提示（hintsUsed >= 2 或使用兜底答案）或单局耗时 > 60 秒，
 *     下一局静默回落一档并重置计数，绝不提示降级、不扣奖励。
 * - 家长中心可查看各维度当前等级、设置最高等级上限（1–3）或重置。
 */
import type { Tier } from '../types';

export const DIFFICULTY_DIMENSIONS = [
  'math_checkout',
  'math_shop',
  'english_listen',
  'mini_games',
  'math_restock',
] as const;

export type DifficultyDimension = (typeof DIFFICULTY_DIMENSIONS)[number];
export type AdaptiveLevel = Tier; // 1 | 2 | 3

export interface DimensionMastery {
  level: AdaptiveLevel;
  streak: number;
  struggleStreak: number;
  maxLevel: AdaptiveLevel;
  clears: number;
}

export type MasteryState = Record<DifficultyDimension, DimensionMastery>;

export const PROMOTE_STREAK = 5;
export const PROMOTE_TIME_SEC: Readonly<Record<1 | 2, number>> = {
  1: 25,
  2: 35,
};
export const STRUGGLE_TIME_SEC = 60;
export const STRUGGLE_STREAK_LIMIT = 2;

export const DIMENSION_META: Readonly<Record<DifficultyDimension, { en: string; zh: string; desc: string }>> = {
  math_checkout: { en: 'Cashier & Change', zh: '收银加减找零', desc: '商品合计、凑十进位、纸币硬币找零' },
  math_shop: { en: 'Shop Math', zh: '理货乘法与预算', desc: '货架计数乘法、朋友分餐、搭配预算' },
  english_listen: { en: 'English Listening', zh: '英文点单与采购', desc: '听懂顾客英文需求与多件组合' },
  mini_games: { en: 'Mini Games', zh: '益智小游戏角', desc: '找配对、走路线、整理玩具、场景找物' },
  math_restock: { en: 'Shelf Restocking', zh: '超市补货差额', desc: '货架缺口数数、差额加减法、分批搬运容量' },
};

export function clampAdaptiveLevel(v: unknown, fallback: AdaptiveLevel = 1): AdaptiveLevel {
  if (v === 1 || v === 2 || v === 3) return v;
  return fallback;
}

export function defaultDimensionMastery(): DimensionMastery {
  return {
    level: 1,
    streak: 0,
    struggleStreak: 0,
    maxLevel: 3,
    clears: 0,
  };
}

export function defaultMastery(): MasteryState {
  return {
    math_checkout: defaultDimensionMastery(),
    math_shop: defaultDimensionMastery(),
    english_listen: defaultDimensionMastery(),
    mini_games: defaultDimensionMastery(),
    math_restock: defaultDimensionMastery(),
  };
}

export function normalizeMastery(input?: Partial<Record<string, Partial<DimensionMastery>>> | null): MasteryState {
  const out = defaultMastery();
  if (!input || typeof input !== 'object') return out;
  for (const dim of DIFFICULTY_DIMENSIONS) {
    const src = input[dim];
    if (!src || typeof src !== 'object') continue;
    const maxLevel = clampAdaptiveLevel(src.maxLevel, 3);
    const level = Math.min(maxLevel, clampAdaptiveLevel(src.level, 1)) as AdaptiveLevel;
    const streak = Math.max(0, Math.min(99, Math.trunc(Number(src.streak) || 0)));
    const struggleStreak = Math.max(0, Math.min(99, Math.trunc(Number(src.struggleStreak) || 0)));
    const clears = Math.max(0, Math.min(1_000_000, Math.trunc(Number(src.clears) || 0)));
    out[dim] = { level, streak, struggleStreak, maxLevel, clears };
  }
  return out;
}

export interface AdaptiveAttempt {
  /** 是否未跳过、独立完成 */
  independent: boolean;
  /** 触发提示次数（答错自动提示或主动点击提示均计入） */
  hintsUsed: number;
  /** 是否使用了最终兜底答案（如老板直接代算） */
  usedFinalFallback?: boolean;
  /** 是否中途跳过 */
  skipped?: boolean;
  /** 本关实际耗时（秒） */
  elapsedSec: number;
}

export interface AdaptiveUpdateResult {
  next: MasteryState;
  previousLevel: AdaptiveLevel;
  newLevel: AdaptiveLevel;
  leveledUp: boolean;
  silentlyDropped: boolean;
}

/** 记录一次通关结果并计算最新自适应难度（纯函数，不修改原对象） */
export function recordAdaptiveAttempt(
  mastery: Readonly<MasteryState>,
  dim: DifficultyDimension,
  attempt: AdaptiveAttempt,
): AdaptiveUpdateResult {
  const next = normalizeMastery(mastery);
  const cur = { ...next[dim] };
  const previousLevel = cur.level;
  const elapsed = Number.isFinite(attempt.elapsedSec) ? Math.max(0, attempt.elapsedSec) : 0;
  const hintsUsed = Math.max(0, Math.trunc(Number(attempt.hintsUsed) || 0));
  const usedFallback = Boolean(attempt.usedFinalFallback);
  const skipped = Boolean(attempt.skipped);

  let leveledUp = false;
  let silentlyDropped = false;

  if (skipped) {
    cur.streak = 0;
    next[dim] = cur;
    return { next, previousLevel, newLevel: cur.level, leveledUp, silentlyDropped };
  }

  cur.clears += 1;

  const isStruggle = hintsUsed >= 2 || usedFallback || elapsed > STRUGGLE_TIME_SEC;
  const isCleanIndependent = attempt.independent && !usedFallback && hintsUsed === 0;

  if (isStruggle) {
    cur.streak = 0;
    if (cur.level > 1) {
      cur.struggleStreak += 1;
      if (cur.struggleStreak >= STRUGGLE_STREAK_LIMIT) {
        cur.level = (cur.level - 1) as AdaptiveLevel;
        cur.struggleStreak = 0;
        silentlyDropped = true;
      }
    } else {
      cur.struggleStreak = 0;
    }
  } else if (isCleanIndependent) {
    cur.struggleStreak = 0;
    if (cur.level < cur.maxLevel && cur.level < 3) {
      const timeLimit = PROMOTE_TIME_SEC[cur.level as 1 | 2];
      if (elapsed <= timeLimit) {
        cur.streak += 1;
        if (cur.streak >= PROMOTE_STREAK) {
          cur.level = (cur.level + 1) as AdaptiveLevel;
          cur.streak = 0;
          leveledUp = true;
        }
      } else {
        // 超出快速达标时长（但未触发挫败保护）：稳步巩固，不累计快速连胜
        cur.streak = 0;
      }
    }
  } else {
    // 单次轻微提示（hintsUsed === 1）且未超时：不算挫败，但重置快速连胜
    cur.streak = 0;
    cur.struggleStreak = 0;
  }

  next[dim] = cur;
  return { next, previousLevel, newLevel: cur.level, leveledUp, silentlyDropped };
}

/** 家长手动调整某维度的最高等级上限 */
export function setMasteryMaxLevel(
  mastery: Readonly<MasteryState>,
  dim: DifficultyDimension,
  maxLevel: AdaptiveLevel,
): MasteryState {
  const next = normalizeMastery(mastery);
  const clamped = clampAdaptiveLevel(maxLevel, 3);
  next[dim] = {
    ...next[dim],
    maxLevel: clamped,
    level: Math.min(next[dim].level, clamped) as AdaptiveLevel,
    streak: next[dim].level > clamped ? 0 : next[dim].streak,
  };
  return next;
}

/** 家长手动重置单个或全部维度回到 Lv.1 */
export function resetMastery(mastery: Readonly<MasteryState>, dim?: DifficultyDimension): MasteryState {
  const next = normalizeMastery(mastery);
  if (dim) {
    next[dim] = { ...defaultDimensionMastery(), maxLevel: next[dim].maxLevel };
    return next;
  }
  for (const key of DIFFICULTY_DIMENSIONS) {
    next[key] = { ...defaultDimensionMastery(), maxLevel: next[key].maxLevel };
  }
  return next;
}

/** 取当前有效自适应等级（供所有商店/收银/小游戏直接调用） */
export function adaptiveLevelOf(mastery: Readonly<MasteryState> | undefined, dim: DifficultyDimension): AdaptiveLevel {
  if (!mastery?.[dim]) return 1;
  return Math.min(mastery[dim].maxLevel, clampAdaptiveLevel(mastery[dim].level, 1)) as AdaptiveLevel;
}

/** 打工薪资随自适应等级自动发放（Lv.1: 6–8 币，Lv.2: 12–15 币，Lv.3: 18–22 币） */
export function salaryRangeForLevel(level: AdaptiveLevel): [number, number] {
  if (level === 3) return [18, 22];
  if (level === 2) return [12, 15];
  return [6, 8];
}
