/**
 * 学习记录与自适应难度。只做本地记录，不贴任何标签。
 * 三类结果：independent（独立完成）、hinted（看了提示后完成）、skipped（跳过）。
 */
import type { ActivityEvidence, LearningRecord, MathTemplateId, Outcome, SettingsRecord, SkillStat } from '../types';
import { EVIDENCE_ACTIVITY_IDS, MATH_TEMPLATE_IDS } from '../types';

const MAX_RECENT = 80;
/** 43 号 H16：结构化学习证据最多保留多少条（超出后把最旧的按 skillId 折叠成计数） */
export const MAX_EVIDENCE = 300;
/** 折叠出来的计数最多保留多少个技能；更多的旧记录并进「其它」那一条 */
export const MAX_EVIDENCE_SUMMARIES = 40;
const OTHER_SUMMARY_SKILL = 'other';
const SUMMARY_INSTANCE_PREFIX = 'summary_';

const isEvidenceActivityId = (value: unknown): value is ActivityEvidence['activityId'] =>
  value === 'summary' || (typeof value === 'string' && (EVIDENCE_ACTIVITY_IDS as readonly string[]).includes(value));

const summaryInstanceId = (skillId: string): string => `${SUMMARY_INSTANCE_PREFIX}${skillId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)}`;

function makeSummary(skillId: string, at: number): ActivityEvidence {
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

/**
 * 超出上限时，把最旧的明细按 skillId 并进一条计数（明细本身不再保留）。
 * 计数里：count = 折叠了多少局，correct = 答对的题目数合计，firstAttempt = 第一次就做对的局数。
 * 计数本身也占条数：每折一条只减少一条，要是每条明细的技能都不一样，折完总条数并不会变少。
 * 所以计数的条数有上限（MAX_SUMMARIES），再多的旧记录并进同一条「其它」计数，总条数才一定降得到上限以内。
 */
function foldEvidence(list: ActivityEvidence[]): ActivityEvidence[] {
  const summaries = new Map<string, ActivityEvidence>();
  const detailed: ActivityEvidence[] = [];
  for (const entry of list) {
    if (entry.activityId === 'summary') summaries.set(entry.skillId, entry);
    else detailed.push(entry);
  }
  detailed.sort((a, b) => a.at - b.at);
  const out: ActivityEvidence[] = [...summaries.values()];
  let total = out.length + detailed.length;
  const kept: ActivityEvidence[] = [];
  for (const entry of detailed) {
    if (total <= MAX_EVIDENCE) {
      kept.push(entry);
      continue;
    }
    // 并进已有的计数总条数减一；新开一条计数总条数不变（所以计数的条数必须有上限）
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

/** 整理读进来的证据：形状不对的丢掉，重复的实例只留第一条，再按上限折叠 */
export function normalizeEvidence(list: unknown): ActivityEvidence[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const clean: ActivityEvidence[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Partial<ActivityEvidence>;
    const instanceId = typeof entry.instanceId === 'string' ? entry.instanceId : '';
    const skillId = typeof entry.skillId === 'string' ? entry.skillId : '';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(instanceId) || !/^[A-Za-z0-9_.-]{1,64}$/.test(skillId)) continue;
    if (!isEvidenceActivityId(entry.activityId)) continue;
    if (seen.has(instanceId)) continue;
    seen.add(instanceId);
    const questionIds = Array.isArray(entry.questionIds) ? entry.questionIds.filter((q): q is string => typeof q === 'string' && q.length <= 64).slice(0, 12) : [];
    const correctCount = Math.max(0, Math.min(12, Math.trunc(Number(entry.correctCount) || 0)));
    clean.push({
      instanceId,
      at: Math.max(0, Math.trunc(Number(entry.at) || 0)),
      activityId: entry.activityId,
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

/** 这一局的证据是否已经记过（重复提交不累计） */
export function hasEvidence(learning: LearningRecord, instanceId: string): boolean {
  return (learning.evidence ?? []).some((entry) => entry.instanceId === instanceId);
}

/** 追加一条证据；同一局重复提交返回 false，不做任何改动 */
export function appendEvidence(learning: LearningRecord, entry: ActivityEvidence): boolean {
  const list = learning.evidence ?? [];
  if (list.some((existing) => existing.instanceId === entry.instanceId)) return false;
  learning.evidence = foldEvidence([...list, entry]);
  return true;
}

export function emptyStat(): SkillStat {
  return { independent: 0, hinted: 0, skipped: 0 };
}

export function statOf(learning: LearningRecord, skillId: string): SkillStat {
  let s = learning.skills[skillId];
  if (!s) {
    s = emptyStat();
    learning.skills[skillId] = s;
  }
  return s;
}

export function recordLearning(
  learning: LearningRecord,
  skillIds: readonly string[],
  outcome: Outcome,
  now: number,
  label = '',
): void {
  for (const id of skillIds) statOf(learning, id)[outcome] += 1;
  if (skillIds.length) {
    learning.recent.push({ at: now, skillId: skillIds[0], outcome, label });
    if (learning.recent.length > MAX_RECENT) learning.recent.splice(0, learning.recent.length - MAX_RECENT);
  }
}

export function levelOf(learning: LearningRecord, key: string, cap = 2): number {
  return Math.max(0, Math.min(cap, learning.levels[key] ?? 0));
}

/**
 * 自适应难度：连续 5 次独立答对升一档；第一次就答错（后来靠提示完成）降一档。
 * 「跳过」不改变难度。
 */
export function adjustLevel(learning: LearningRecord, key: string, outcome: Outcome, cap = 2): number {
  if (outcome === 'skipped') return levelOf(learning, key, cap);
  if (outcome === 'independent') {
    const streak = (learning.streaks[key] ?? 0) + 1;
    learning.streaks[key] = streak;
    if (streak >= 5) {
      learning.streaks[key] = 0;
      learning.levels[key] = Math.min(cap, levelOf(learning, key, cap) + 1);
    }
  } else {
    learning.streaks[key] = 0;
    learning.levels[key] = Math.max(0, levelOf(learning, key, cap) - 1);
  }
  return learning.levels[key];
}

/**
 * 家长选择的课程范围对应的数学模板。
 * 一年级：凑十加、找零、数一数、认识图形；二年级：表内乘法、平均分、百以内加法、找零、厘米测量。
 */
export function templatesForCurriculum(curriculum: SettingsRecord['curriculum']): MathTemplateId[] {
  if (curriculum === 'g1') return ['add20', 'change', 'count', 'shape'];
  if (curriculum === 'g2') return ['mul', 'share', 'add100', 'change', 'measure'];
  return [...MATH_TEMPLATE_IDS];
}

export function curriculumAllows(curriculum: SettingsRecord['curriculum'], templateId: MathTemplateId): boolean {
  return templatesForCurriculum(curriculum).includes(templateId);
}

/** 一年级范围里「找零」只练 10 元 / 20 元 */
export function levelCapFor(curriculum: SettingsRecord['curriculum'], templateId: MathTemplateId): number {
  return curriculum === 'g1' && templateId === 'change' ? 1 : 2;
}

/** 某学科独立完成的次数（用于贴纸与报告） */
export function independentCount(learning: LearningRecord, skillIds: readonly string[]): number {
  let n = 0;
  for (const id of skillIds) n += learning.skills[id]?.independent ?? 0;
  return n;
}
