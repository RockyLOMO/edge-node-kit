/**
 * 学习记录、结构化证据折叠与自适应难度（与 game-client/src/core/education/learning.ts、
 * difficulty.ts 的纯规则保持同口径；服务端不依赖 game 模块）。
 */
import type { AnyRecord } from './state.ts';
import { DIFFICULTY_DIMENSIONS, EVIDENCE_ACTIVITY_IDS, MATH_TEMPLATE_IDS } from './content.ts';

export type Outcome = 'independent' | 'hinted' | 'skipped';
export type DifficultyDimension = (typeof DIFFICULTY_DIMENSIONS)[number];
export type AdaptiveLevel = 1 | 2 | 3;

export interface SkillStat {
  independent: number;
  hinted: number;
  skipped: number;
}

export interface ActivityEvidenceRecord {
  instanceId: string;
  at: number;
  activityId: string;
  skillId: string;
  questionIds: string[];
  firstAttempt: boolean;
  correctCount: number;
  assisted: boolean;
  summary?: { count: number; correct: number; firstAttempt: number };
}

export const MAX_RECENT = 80;
export const MAX_EVIDENCE = 300;
export const MAX_EVIDENCE_SUMMARIES = 40;
const OTHER_SUMMARY_SKILL = 'other';
const SUMMARY_INSTANCE_PREFIX = 'summary_';

const isEvidenceActivityId = (value: unknown): boolean =>
  value === 'summary' || (typeof value === 'string' && (EVIDENCE_ACTIVITY_IDS as readonly string[]).includes(value));

const summaryInstanceId = (skillId: string): string =>
  `${SUMMARY_INSTANCE_PREFIX}${skillId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)}`;

function makeSummary(skillId: string, at: number): ActivityEvidenceRecord {
  return {
    instanceId: summaryInstanceId(skillId),
    at,
    activityId: 'summary',
    skillId,
    questionIds: [],
    firstAttempt: false,
    correctCount: 0,
    assisted: false,
    summary: { count: 0, correct: 0, firstAttempt: 0 },
  };
}

function foldEvidence(list: ActivityEvidenceRecord[]): ActivityEvidenceRecord[] {
  const summaries = new Map<string, ActivityEvidenceRecord>();
  const detailed: ActivityEvidenceRecord[] = [];
  for (const entry of list) {
    if (entry.activityId === 'summary') summaries.set(entry.skillId, entry);
    else detailed.push(entry);
  }
  detailed.sort((a, b) => a.at - b.at);
  const out: ActivityEvidenceRecord[] = [...summaries.values()];
  let total = out.length + detailed.length;
  const kept: ActivityEvidenceRecord[] = [];
  for (const entry of detailed) {
    if (total <= MAX_EVIDENCE) {
      kept.push(entry);
      continue;
    }
    let summary = summaries.get(entry.skillId);
    if (summary) total -= 1;
    else {
      const key = summaries.size >= MAX_EVIDENCE_SUMMARIES ? OTHER_SUMMARY_SKILL : entry.skillId;
      summary = summaries.get(key);
      if (summary) total -= 1;
      else {
        summary = makeSummary(key, entry.at);
        summaries.set(key, summary);
        out.push(summary);
      }
    }
    summary.summary = {
      count: (summary.summary?.count ?? 0) + 1,
      correct: (summary.summary?.correct ?? 0) + entry.correctCount,
      firstAttempt: (summary.summary?.firstAttempt ?? 0) + (entry.firstAttempt ? 1 : 0),
    };
    summary.at = Math.min(summary.at, entry.at);
  }
  return [...out, ...kept].sort((a, b) => a.at - b.at);
}

export function normalizeEvidence(list: unknown): ActivityEvidenceRecord[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const clean: ActivityEvidenceRecord[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Partial<ActivityEvidenceRecord>;
    const instanceId = typeof entry.instanceId === 'string' ? entry.instanceId : '';
    const skillId = typeof entry.skillId === 'string' ? entry.skillId : '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(instanceId) || !/^[A-Za-z0-9_.-]{1,64}$/.test(skillId)) continue;
    if (!isEvidenceActivityId(entry.activityId)) continue;
    if (seen.has(instanceId)) continue;
    seen.add(instanceId);
    const questionIds = Array.isArray(entry.questionIds)
      ? entry.questionIds.filter((q): q is string => typeof q === 'string' && q.length <= 64).slice(0, 12)
      : [];
    const correctCount = Math.max(0, Math.min(12, Math.trunc(Number(entry.correctCount) || 0)));
    clean.push({
      instanceId,
      at: Math.max(0, Math.trunc(Number(entry.at) || 0)),
      activityId: String(entry.activityId),
      skillId,
      questionIds,
      firstAttempt: entry.firstAttempt === true,
      correctCount,
      assisted: entry.assisted === true,
      ...(entry.activityId === 'summary'
        ? {
            summary: {
              count: Math.max(1, Math.trunc(Number(entry.summary?.count) || 1)),
              correct: Math.max(0, Math.trunc(Number(entry.summary?.correct) || 0)),
              firstAttempt: Math.max(0, Math.trunc(Number(entry.summary?.firstAttempt) || 0)),
            },
          }
        : {}),
    });
  }
  return foldEvidence(clean);
}

export function hasEvidence(learning: AnyRecord, instanceId: string): boolean {
  return (Array.isArray(learning.evidence) ? learning.evidence : []).some(
    (entry: ActivityEvidenceRecord) => entry.instanceId === instanceId,
  );
}

export function appendEvidence(learning: AnyRecord, entry: ActivityEvidenceRecord): boolean {
  if (!Array.isArray(learning.evidence)) learning.evidence = normalizeEvidence(learning.evidence);
  const list = learning.evidence as ActivityEvidenceRecord[];
  if (list.some((existing) => existing.instanceId === entry.instanceId)) return false;
  learning.evidence = foldEvidence([...list, entry]);
  return true;
}

function emptyStat(): SkillStat {
  return { independent: 0, hinted: 0, skipped: 0 };
}

function statOf(learning: AnyRecord, skillId: string): SkillStat {
  let stat = learning.skills[skillId] as SkillStat | undefined;
  if (!stat) {
    stat = emptyStat();
    learning.skills[skillId] = stat;
  }
  return stat;
}

export function recordLearning(
  learning: AnyRecord,
  skillIds: readonly string[],
  outcome: Outcome,
  now: number,
  label = '',
): void {
  for (const id of skillIds) statOf(learning, id)[outcome] += 1;
  if (skillIds.length) {
    learning.recent.push({ at: now, skillId: skillIds[0], outcome, label: String(label ?? '').slice(0, 64) });
    if (learning.recent.length > MAX_RECENT) learning.recent.splice(0, learning.recent.length - MAX_RECENT);
  }
}

export function levelOf(learning: AnyRecord, key: string, cap = 2): number {
  return Math.max(0, Math.min(cap, Number(learning.levels[key]) || 0));
}

export function adjustLevel(learning: AnyRecord, key: string, outcome: Outcome, cap = 2): number {
  if (outcome === 'skipped') return levelOf(learning, key, cap);
  if (outcome === 'independent') {
    const streak = (Number(learning.streaks[key]) || 0) + 1;
    learning.streaks[key] = streak;
    if (streak >= 5) {
      learning.streaks[key] = 0;
      learning.levels[key] = Math.min(cap, levelOf(learning, key, cap) + 1);
    }
  } else {
    learning.streaks[key] = 0;
    learning.levels[key] = Math.max(0, levelOf(learning, key, cap) - 1);
  }
  return Number(learning.levels[key]) || 0;
}

export function templatesForCurriculum(curriculum: string): string[] {
  if (curriculum === 'g1') return ['add20', 'change', 'count', 'shape'];
  if (curriculum === 'g2') return ['mul', 'share', 'add100', 'change', 'measure'];
  return [...MATH_TEMPLATE_IDS];
}

export function levelCapFor(curriculum: string, templateId: string): number {
  return curriculum === 'g1' && templateId === 'change' ? 1 : 2;
}

// ───────────────────── 自适应难度 ─────────────────────

export interface DimensionMastery {
  level: AdaptiveLevel;
  streak: number;
  struggleStreak: number;
  maxLevel: AdaptiveLevel;
  clears: number;
}

export type MasteryState = Record<DifficultyDimension, DimensionMastery>;

export interface AdaptiveAttempt {
  independent: boolean;
  hintsUsed: number;
  usedFinalFallback?: boolean;
  skipped?: boolean;
  elapsedSec: number;
}

export const PROMOTE_STREAK = 5;
export const PROMOTE_TIME_SEC: Readonly<Record<1 | 2, number>> = { 1: 25, 2: 35 };
export const STRUGGLE_TIME_SEC = 60;
export const STRUGGLE_STREAK_LIMIT = 2;

export function clampAdaptiveLevel(v: unknown, fallback: AdaptiveLevel = 1): AdaptiveLevel {
  return v === 1 || v === 2 || v === 3 ? v : fallback;
}

export function defaultDimensionMastery(): DimensionMastery {
  return { level: 1, streak: 0, struggleStreak: 0, maxLevel: 3, clears: 0 };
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
    const src = (input as AnyRecord)[dim];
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

export interface AdaptiveUpdateResult {
  next: MasteryState;
  previousLevel: AdaptiveLevel;
  newLevel: AdaptiveLevel;
  leveledUp: boolean;
  silentlyDropped: boolean;
}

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
        cur.streak = 0;
      }
    }
  } else {
    cur.streak = 0;
    cur.struggleStreak = 0;
  }

  next[dim] = cur;
  return { next, previousLevel, newLevel: cur.level, leveledUp, silentlyDropped };
}

export function setMasteryMaxLevel(mastery: Readonly<MasteryState>, dim: DifficultyDimension, maxLevel: AdaptiveLevel): MasteryState {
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

export function adaptiveLevelOf(mastery: Readonly<MasteryState> | undefined, dim: DifficultyDimension): AdaptiveLevel {
  if (!mastery?.[dim]) return 1;
  return Math.min(mastery[dim].maxLevel, clampAdaptiveLevel(mastery[dim].level, 1)) as AdaptiveLevel;
}
