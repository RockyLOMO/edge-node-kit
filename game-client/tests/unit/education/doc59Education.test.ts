/**
 * 59 号 U59-06（§10）：教育任务编排（game-client/src/core/service/education.ts，方案 §6.1 / §6.2）。
 *
 * 五维难度独立、原阈值 / 家长上限、L1–L3 既有提示策略、课程可解、真实订单语法；每适用模板固定种子 ≥100 组，非法题 / 无解 / 答案数据泄露 = 0；
 * 同一学习事件重复 10 次学习证据只记 1 次；每个步骤种类的生命周期正 / 边界 / 负例；稳定证据 ID 跨运行、跨刷新；时间事件经内核时钟；
 * 结算经内核；模块零 DOM 依赖；最后用固定种子跑 ≥1000 个事件核对状态机。
 * 全部用真实四域目录（fourVenuesAdapter）加一个七种步骤各一步的测试夹具，时钟注入，不等真实时间。
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CommittedDomainEvent, DomainEventBus } from '../../../src/core/domainEvents';
import type { DifficultyDimension, MasteryState } from '../../../src/core/education/difficulty';
import { DIFFICULTY_DIMENSIONS, PROMOTE_STREAK, PROMOTE_TIME_SEC, STRUGGLE_STREAK_LIMIT, STRUGGLE_TIME_SEC, adaptiveLevelOf, defaultMastery, setMasteryMaxLevel } from '../../../src/core/education/difficulty';
import { curriculumAllows, levelCapFor, normalizeEvidence, templatesForCurriculum } from '../../../src/core/education/learning';
import { generateMathTask, validateMathTask } from '../../../src/core/education/mathgen';
import { Rng } from '../../../src/core/rng';
import { tierLevel } from '../../../src/core/education/tiers';
import type { LearningRecord, SettingsRecord } from '../../../src/core/types';
import { MATH_TEMPLATE_IDS } from '../../../src/core/types';
import { RESTOCK_MAX_HAND_CARRY } from '../../../src/core/scene/supermarket/marketCommerce';
import type { ServiceSettlementAdapter, ServiceStepKind } from '../../../src/core/service/contracts';
import { ServiceRegistry, ServiceTaskRuntime } from '../../../src/core/service/serviceRuntime';
import {
  LEARNING_PROFILES,
  SERVICE_LEARNING_DIMENSIONS,
  LearningTaskOrchestrator,
  generateSeededLearningTask,
  hintPolicyFor,
  learningEvidenceId,
  salonOrderSignature,
  seededLearningTasks,
  type LearningAttempt,
  type LearningTaskContext,
} from '../../../src/core/service/education';
import { FOUR_CORE_SERVICE_DEFINITIONS, registerFourCoreVenues, type FourCoreVenueAdapters } from '../../../src/core/service/fourVenuesAdapter';
import { ServerWallClock, VisibleScopeClock } from '../../../src/core/service/serviceClocks';

/** 小镇当地 2026-12-14（Asia/Shanghai）HH:mm 的 UTC 毫秒 */
const at = (hour: number, minute = 0): number => Date.UTC(2026, 11, 14, hour - 8, minute, 0);
const OPEN = at(10, 0); // 四家都在营业
const CHARACTER = 'c1';

// ───────────────────── 夹具：七种步骤各一步的测试业务 ─────────────────────

const EDU_DEMO_VENUE = 'edu_demo';
const EDU_DEMO_SERVICE = 'edu_seven_steps';
const EDU_DEMO_STATION = 'desk';
/** 七种步骤各一步；结算（pay）排在最后——内核的顺序守卫要求它前面的必做步骤都已完成，真实目录里结算步骤也都在最后 */
const STEP_KINDS: readonly ServiceStepKind[] = ['listen', 'pick', 'operate', 'move', 'verify', 'deliver', 'pay'];
const STEP_DIMS: readonly DifficultyDimension[] = ['english_listen', 'math_shop', 'math_restock', 'math_checkout', 'math_checkout', 'english_listen', 'math_checkout'];
const NON_PAY_KINDS = STEP_KINDS.filter((kind) => kind !== 'pay');
const stepIdOf = (kind: ServiceStepKind): string => `step_${kind}`;
const EVIDENCE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

interface AdapterLog {
  readonly issued: string[];
  readonly settled: Array<{ taskId: string; commandId: string; expectedVersion: number | null }>;
  readonly cancelled: Array<{ taskId: string; reason: string }>;
}

function makeAdapter(venueId: string, log: AdapterLog, opts: { failSettleOnce?: Set<string> } = {}): ServiceSettlementAdapter {
  return {
    adapterId: `auth:${venueId}`,
    venueId,
    isAuthoritative: true,
    async issue(input) {
      log.issued.push(input.taskId);
      return { taskId: input.taskId, stage: 'issued' };
    },
    async settle(input) {
      if (opts.failSettleOnce?.has(input.taskId)) {
        opts.failSettleOnce.delete(input.taskId);
        throw new Error('network: receipt lost');
      }
      log.settled.push({ taskId: input.taskId, commandId: input.command.commandId, expectedVersion: input.command.expectedVersion });
      return { taskId: input.taskId, authoritative: true, stage: 'settled', settledAtMs: 1, rewardCoins: 6, serverRevision: 7, commandId: input.command.commandId };
    },
    async cancel(input) {
      log.cancelled.push({ taskId: input.taskId, reason: input.reason });
      return { taskId: input.taskId, stage: input.reason === 'expired' ? 'expired' : 'cancelled', cancelledAtMs: 1, reason: input.reason };
    },
  };
}

function makeCoreAdapters(log: AdapterLog, opts: { failSettleOnce?: Set<string> } = {}): FourCoreVenueAdapters {
  return { supermarket: makeAdapter('supermarket', log, opts), bank: makeAdapter('bank', log, opts), hair_salon: makeAdapter('hair_salon', log, opts), bus_company: makeAdapter('bus_company', log, opts), boutique: makeAdapter('boutique', log, opts) };
}

function registerEduDemo(registry: ServiceRegistry, adapter: ServiceSettlementAdapter): void {
  registry.registerVenue({
    venueId: EDU_DEMO_VENUE,
    mapId: EDU_DEMO_VENUE,
    nameZh: '教育夹具',
    nameEn: 'Edu Demo',
    queuePolicy: 'none',
    participantPolicyId: EDU_DEMO_VENUE,
    operatingHours: { openMinute: 0, closeMinute: 1440 },
    roleIds: [],
    serviceIds: [EDU_DEMO_SERVICE],
    stationRefs: [{ mapId: EDU_DEMO_VENUE, entityId: EDU_DEMO_STATION }],
    waitingAnchorId: EDU_DEMO_STATION,
    serviceAnchorId: EDU_DEMO_STATION,
  });
  registry.registerService({
    serviceId: EDU_DEMO_SERVICE,
    venueId: EDU_DEMO_VENUE,
    kind: 'service',
    nameZh: '七步学习',
    nameEn: 'Seven learning steps',
    // 七种步骤各一步，每一步都带学习证据（走位那一步是可选的）
    steps: STEP_KINDS.map((kind, index) => ({
      stepId: stepIdOf(kind),
      kind,
      labelZh: `${kind} 步`,
      labelEn: `${kind} step`,
      stationKind: EDU_DEMO_STATION,
      verificationId: `verify_${kind}`,
      evidenceSpecId: STEP_DIMS[index],
      required: kind !== 'move',
    })),
    actorRequirements: [],
    workflowId: 'venue_task',
    settlementAdapterId: EDU_DEMO_VENUE,
    learningProfileId: 'english_listen',
    requiresSettlementAuthority: true,
  });
  registry.registerSettlementAdapter(adapter);
}

function emptyLearning(): LearningRecord {
  return { characterId: CHARACTER, skills: {}, levels: {}, streaks: {}, recent: [] };
}

interface SetupOptions {
  readonly nowMs?: number;
  readonly mastery?: MasteryState;
  readonly learning?: LearningRecord;
  readonly curriculum?: SettingsRecord['curriculum'];
  readonly recentOrderSignatures?: readonly string[];
  readonly failSettleOnce?: Set<string>;
}

function setup(options: SetupOptions = {}) {
  const registry = new ServiceRegistry('production');
  const log: AdapterLog = { issued: [], settled: [], cancelled: [] };
  const adapterOpts = { failSettleOnce: options.failSettleOnce };
  registerFourCoreVenues(registry, makeCoreAdapters(log, adapterOpts));
  registerEduDemo(registry, makeAdapter(EDU_DEMO_VENUE, log, adapterOpts));
  const visibleClock = new VisibleScopeClock(true);
  const serverClock = new ServerWallClock(options.nowMs ?? OPEN);
  const published: CommittedDomainEvent[] = [];
  const bus: Pick<DomainEventBus, 'publish'> = {
    publish: (ev) => {
      published.push(ev);
      return true;
    },
  };
  const runtime = new ServiceTaskRuntime({ registry, visibleClock, serverClock, actorId: CHARACTER, domainEventBus: bus });
  const learning: LearningRecord = options.learning ?? emptyLearning();
  const mastery: MasteryState = options.mastery ?? defaultMastery();
  const coordinator = new LearningTaskOrchestrator({
    characterId: CHARACTER,
    runtime,
    learning,
    mastery,
    domainEventBus: bus,
    ...(options.curriculum !== undefined ? { curriculum: options.curriculum } : {}),
    ...(options.recentOrderSignatures !== undefined ? { recentOrderSignatures: options.recentOrderSignatures } : {}),
  });
  const learningEvents = (): CommittedDomainEvent[] => published.filter((ev) => ev.type === 'LearningCompleted');
  return { registry, runtime, coordinator, learning, mastery, visibleClock, serverClock, published, learningEvents, log };
}

type Env = ReturnType<typeof setup>;

/** 让有排队票的工单「到达」：票被叫后走到工位 */
function arrive(runtime: ServiceTaskRuntime, taskId: string): void {
  const record = runtime.getActiveTask(taskId)!;
  if (record.queueTicketId === undefined) return;
  const ticket = runtime.queueManager.getTicket(record.venueId, record.queueTicketId)!;
  if (ticket.status === 'waiting') runtime.queueManager.callNext(record.venueId);
  runtime.queueManager.confirmArrival(record.venueId, record.queueTicketId);
}

/** 签发一张夹具工单并进入进行中（none 队列，不用到达） */
async function issueDemoTask(env: Env, taskId: string, options: { expiresAtServerMs?: number } = {}): Promise<void> {
  await env.runtime.issueTask({ taskId, venueId: EDU_DEMO_VENUE, serviceId: EDU_DEMO_SERVICE, commandId: `cmd-${taskId}`, ...(options.expiresAtServerMs !== undefined ? { expiresAtServerMs: options.expiresAtServerMs } : {}) });
  env.runtime.advanceStage(taskId, 'active');
}

/** 把夹具工单推进到 ready：按顺序做完 pay 之外的全部步骤（走位那一步可选，也做）——不经编排器 */
function demoToReady(env: Env, taskId: string): void {
  for (const kind of NON_PAY_KINDS) env.runtime.completeStep(taskId, stepIdOf(kind));
  env.runtime.advanceStage(taskId, 'ready');
}

function statOf(learning: LearningRecord, skillId: string): { independent: number; hinted: number; skipped: number } {
  return learning.skills[skillId] ?? { independent: 0, hinted: 0, skipped: 0 };
}

function masterySnapshot(mastery: MasteryState): string {
  return JSON.stringify(DIFFICULTY_DIMENSIONS.map((dim) => mastery[dim]));
}

// ───────────────────── 学习模板与提示策略 ─────────────────────

describe('59 U59-06：学习模板 = 五个既有难度维度，提示策略按维度 × 档位', () => {
  it('五个维度都有策略；听力题 L1 不能要提示且双语可见、L2 一次提示看中文、L3 两次（先英文后中文），答错不自动提示', () => {
    expect(Object.keys(LEARNING_PROFILES).sort()).toEqual([...DIFFICULTY_DIMENSIONS].sort());
    expect(SERVICE_LEARNING_DIMENSIONS).toEqual(['english_listen', 'math_checkout', 'math_shop', 'math_restock']);
    expect(hintPolicyFor('english_listen', 1)).toEqual({ dimension: 'english_listen', level: 1, trigger: 'explicit', maxHints: 0, initialTextVisible: true, initialZhVisible: true, stages: [], fallbackAtWrongCount: null });
    expect(hintPolicyFor('english_listen', 2)).toEqual({ dimension: 'english_listen', level: 2, trigger: 'explicit', maxHints: 1, initialTextVisible: true, initialZhVisible: false, stages: ['zh'], fallbackAtWrongCount: null });
    expect(hintPolicyFor('english_listen', 3)).toEqual({ dimension: 'english_listen', level: 3, trigger: 'explicit', maxHints: 2, initialTextVisible: false, initialZhVisible: false, stages: ['en', 'zh'], fallbackAtWrongCount: null });
    // 每次返回新对象，调用方改不了策略表
    expect(hintPolicyFor('english_listen', 3)).not.toBe(hintPolicyFor('english_listen', 3));
  });

  it('收银类（math_checkout / math_shop）答错即提示、第三次答错老板给答案；补货与小游戏答错即提示但没有兜底一级；三档相同', () => {
    for (const level of [1, 2, 3] as const) {
      for (const dim of ['math_checkout', 'math_shop'] as const) {
        expect(hintPolicyFor(dim, level)).toEqual({ dimension: dim, level, trigger: 'wrong-answer', maxHints: 0, initialTextVisible: true, initialZhVisible: true, stages: ['visual', 'visual', 'answer'], fallbackAtWrongCount: 3 });
      }
      for (const dim of ['math_restock', 'mini_games'] as const) {
        expect(hintPolicyFor(dim, level)).toEqual({ dimension: dim, level, trigger: 'wrong-answer', maxHints: 0, initialTextVisible: true, initialZhVisible: true, stages: [], fallbackAtWrongCount: null });
      }
    }
  });

  it('真实目录里每一步的 evidenceSpecId 都在四个绑工单的维度里；技能 id 前缀让家长中心按英语 / 数学汇总；数学维度不写结构化证据', () => {
    const evidenceInCatalogue = new Set<string>();
    const profileInCatalogue = new Set<string>();
    for (const service of Object.values(FOUR_CORE_SERVICE_DEFINITIONS).flat()) {
      if (service.learningProfileId !== undefined) profileInCatalogue.add(service.learningProfileId);
      for (const step of service.steps) if (step.evidenceSpecId !== undefined) evidenceInCatalogue.add(step.evidenceSpecId);
    }
    expect([...evidenceInCatalogue].sort()).toEqual(['english_listen', 'math_checkout', 'math_restock']);
    expect([...profileInCatalogue].sort()).toEqual(['english_listen', 'math_checkout', 'math_restock']);
    for (const dim of SERVICE_LEARNING_DIMENSIONS) {
      const profile = LEARNING_PROFILES[dim];
      expect(profile.generatable).toBe(true);
      expect(profile.skillIds.length).toBeGreaterThan(0);
      for (const skillId of profile.skillIds) expect(skillId).toMatch(dim.startsWith('english') ? /^en\./ : /^math\./);
    }
    expect(LEARNING_PROFILES.mini_games).toMatchObject({ generatable: false, evidenceActivityId: null, skillIds: [] });
    expect(LEARNING_PROFILES.english_listen.evidenceActivityId).toBe('english');
    // 数学维度今天没有能如实描述它的证据活动种类（save-schema 的枚举里只有钟面 / 盘子数学）：只记技能与难度，与收银台今天一致
    expect(LEARNING_PROFILES.math_checkout.evidenceActivityId).toBeNull();
    expect(LEARNING_PROFILES.math_shop.evidenceActivityId).toBeNull();
    expect(LEARNING_PROFILES.math_restock.evidenceActivityId).toBeNull();
  });

  it('通过编排器：L3 听力题先只有听，提示一次看英文、两次看中文、第三次要不到；答错记错不记提示；L1 根本没有提示按钮', async () => {
    const env = setup({ mastery: { ...defaultMastery(), english_listen: { ...defaultMastery().english_listen, level: 3 } } });
    await issueDemoTask(env, 't-l3');
    env.coordinator.offer('t-l3');
    const listen = stepIdOf('listen');
    expect(env.coordinator.visibilityFor('t-l3', listen)).toEqual({ textVisible: false, zhVisible: false });
    expect(env.coordinator.requestHint('t-l3', listen)).toEqual({ ok: true, reason: null, hintLevel: 1, unlocked: 'en' });
    expect(env.coordinator.visibilityFor('t-l3', listen)).toEqual({ textVisible: true, zhVisible: false });
    expect(env.coordinator.requestHint('t-l3', listen)).toEqual({ ok: true, reason: null, hintLevel: 2, unlocked: 'zh' });
    expect(env.coordinator.visibilityFor('t-l3', listen)).toEqual({ textVisible: true, zhVisible: true });
    expect(env.coordinator.requestHint('t-l3', listen)).toEqual({ ok: false, reason: 'exhausted', hintLevel: 2, unlocked: null });
    expect(env.coordinator.recordWrongAnswer('t-l3', listen)).toEqual({ wrongCount: 1, hintsUsed: 2, usedFinalFallback: false, stage: null });
    const attempt = env.coordinator.attemptOf('t-l3', listen)!;
    expect(attempt).toMatchObject({ state: 'attempted', hintLevel: 2, hintsUsed: 2, wrongCount: 1, level: 3, dimension: 'english_listen', stepKind: 'listen', verificationId: 'verify_listen' });
    // 要提示就算开始作答：从这一刻起在可见时钟上计时
    expect(attempt.attemptedAtVisibleMs).toBe(0);

    const l1 = setup();
    await issueDemoTask(l1, 't-l1');
    l1.coordinator.offer('t-l1');
    expect(l1.coordinator.requestHint('t-l1', listen)).toEqual({ ok: false, reason: 'not-allowed', hintLevel: 0, unlocked: null });
    expect(l1.coordinator.visibilityFor('t-l1', listen)).toEqual({ textVisible: true, zhVisible: true });
    expect(l1.coordinator.attemptOf('t-l1', listen)!.state).toBe('offered');
  });

  it('通过编排器：L2 听力题英文可见、一次提示看中文；收银数学答错两次只图示、第三次兜底答案、题干始终可见、没有提示按钮；补货答错即提示、永远没有兜底', async () => {
    const env = setup({ mastery: { ...defaultMastery(), english_listen: { ...defaultMastery().english_listen, level: 2 } } });
    await issueDemoTask(env, 't-hints');
    env.coordinator.offer('t-hints');
    expect(env.coordinator.visibilityFor('t-hints', stepIdOf('listen'))).toEqual({ textVisible: true, zhVisible: false });
    expect(env.coordinator.requestHint('t-hints', stepIdOf('listen'))).toEqual({ ok: true, reason: null, hintLevel: 1, unlocked: 'zh' });
    expect(env.coordinator.visibilityFor('t-hints', stepIdOf('listen'))).toEqual({ textVisible: true, zhVisible: true });
    expect(env.coordinator.requestHint('t-hints', stepIdOf('listen'))).toEqual({ ok: false, reason: 'exhausted', hintLevel: 1, unlocked: null });

    // pick 步是 math_shop：收银类
    expect(env.coordinator.requestHint('t-hints', stepIdOf('pick'))).toEqual({ ok: false, reason: 'not-allowed', hintLevel: 0, unlocked: null });
    expect(env.coordinator.recordWrongAnswer('t-hints', stepIdOf('pick'))).toEqual({ wrongCount: 1, hintsUsed: 1, usedFinalFallback: false, stage: 'visual' });
    expect(env.coordinator.recordWrongAnswer('t-hints', stepIdOf('pick'))).toEqual({ wrongCount: 2, hintsUsed: 2, usedFinalFallback: false, stage: 'visual' });
    expect(env.coordinator.recordWrongAnswer('t-hints', stepIdOf('pick'))).toEqual({ wrongCount: 3, hintsUsed: 3, usedFinalFallback: true, stage: 'answer' });
    expect(env.coordinator.visibilityFor('t-hints', stepIdOf('pick'))).toEqual({ textVisible: true, zhVisible: true });

    // operate 步是 math_restock：答错即提示，没有兜底
    for (let i = 1; i <= 5; i += 1) {
      expect(env.coordinator.recordWrongAnswer('t-hints', stepIdOf('operate'))).toEqual({ wrongCount: i, hintsUsed: i, usedFinalFallback: false, stage: null });
    }
  });
});

// ───────────────────── 五维难度独立、原阈值、家长上限 ─────────────────────

describe('59 U59-06：五维难度独立，阈值与家长上限都是 difficulty.ts 的原值', () => {
  /** 在夹具工单上做一次 english_listen（listen 步）并经内核核验 */
  async function englishAttempt(env: Env, index: number, options: { hints?: number; elapsedMs?: number; skip?: boolean } = {}): Promise<LearningAttempt> {
    const taskId = `t-en-${index}`;
    await issueDemoTask(env, taskId);
    env.coordinator.offer(taskId);
    const listen = stepIdOf('listen');
    env.coordinator.startAttempt(taskId, listen);
    for (let i = 0; i < (options.hints ?? 0); i += 1) env.coordinator.requestHint(taskId, listen);
    env.visibleClock.advanceVisible(options.elapsedMs ?? 10_000);
    if (options.skip) {
      env.coordinator.skipAttempt(taskId, listen);
    } else {
      env.coordinator.completeLearningStep(taskId, listen);
    }
    await env.runtime.cancelTask(taskId);
    env.coordinator.closeTask(taskId, 'cancelled');
    return env.coordinator.attemptOf(taskId, listen)!;
  }

  it('其它四个维度一个数字都不动；只有 english_listen 的 clears / streak 在变', async () => {
    const env = setup();
    const before = masterySnapshot(env.mastery);
    for (let i = 0; i < 3; i += 1) await englishAttempt(env, i);
    expect(env.mastery.english_listen).toMatchObject({ level: 1, streak: 3, struggleStreak: 0, clears: 3 });
    for (const dim of ['math_checkout', 'math_shop', 'mini_games', 'math_restock'] as const) {
      expect(env.mastery[dim], dim).toEqual(defaultMastery()[dim]);
    }
    expect(masterySnapshot(env.mastery)).not.toBe(before);
    // 技能统计只记英语那一条，证据只记英语
    expect(Object.keys(env.learning.skills)).toEqual(['en.service']);
    expect(statOf(env.learning, 'en.service')).toEqual({ independent: 3, hinted: 0, skipped: 0 });
    expect(env.learning.recent.map((entry) => entry.label)).toEqual(['七步学习·listen 步', '七步学习·listen 步', '七步学习·listen 步']);
  });

  it(`连续 ${PROMOTE_STREAK} 次独立完成且每次 ≤ ${PROMOTE_TIME_SEC[1]} 秒升到 L2；L2 要 ≤ ${PROMOTE_TIME_SEC[2]} 秒；一次提示不算挫败但清连胜`, async () => {
    const env = setup();
    for (let i = 0; i < PROMOTE_STREAK - 1; i += 1) await englishAttempt(env, i);
    expect(adaptiveLevelOf(env.mastery, 'english_listen')).toBe(1);
    const promoted = await englishAttempt(env, PROMOTE_STREAK - 1);
    expect(promoted.level).toBe(1); // 出题时的档位还是 1，做完这一次才升
    expect(adaptiveLevelOf(env.mastery, 'english_listen')).toBe(2);
    expect(env.coordinator.commits().at(-1)!.adaptive).toMatchObject({ previousLevel: 1, newLevel: 2, leveledUp: true });
    // L2：25–35 秒之间仍算快；超过 35 秒（但未到 60 秒）不累计连胜也不算挫败
    for (let i = 0; i < 4; i += 1) await englishAttempt(env, 10 + i, { elapsedMs: 30_000 });
    expect(env.mastery.english_listen.streak).toBe(4);
    await englishAttempt(env, 20, { elapsedMs: (PROMOTE_TIME_SEC[2] + 1) * 1000 });
    expect(env.mastery.english_listen).toMatchObject({ level: 2, streak: 0, struggleStreak: 0 });
    // 一次提示：hinted，清连胜，不是挫败
    for (let i = 0; i < 3; i += 1) await englishAttempt(env, 30 + i, { elapsedMs: 30_000 });
    expect(env.mastery.english_listen.streak).toBe(3);
    await englishAttempt(env, 40, { hints: 1 });
    expect(env.mastery.english_listen).toMatchObject({ level: 2, streak: 0, struggleStreak: 0 });
    expect(statOf(env.learning, 'en.service').hinted).toBe(1);
  });

  it(`L2 下连续 ${STRUGGLE_STREAK_LIMIT} 次挫败（单次耗时 > ${STRUGGLE_TIME_SEC} 秒）静默回落 L1；L1 不再往下掉；家长 maxLevel = 1 时升不上去、出题档位也被压住`, async () => {
    const env = setup();
    for (let i = 0; i < PROMOTE_STREAK; i += 1) await englishAttempt(env, i);
    expect(adaptiveLevelOf(env.mastery, 'english_listen')).toBe(2);
    await englishAttempt(env, 50, { elapsedMs: (STRUGGLE_TIME_SEC + 1) * 1000 });
    expect(env.mastery.english_listen).toMatchObject({ level: 2, streak: 0, struggleStreak: 1 });
    await englishAttempt(env, 51, { elapsedMs: (STRUGGLE_TIME_SEC + 1) * 1000 });
    expect(env.mastery.english_listen).toMatchObject({ level: 1, streak: 0, struggleStreak: 0 });
    expect(env.coordinator.commits().at(-1)!.adaptive).toMatchObject({ previousLevel: 2, newLevel: 1, leveledUp: false, silentlyDropped: true });
    await englishAttempt(env, 52, { elapsedMs: (STRUGGLE_TIME_SEC + 1) * 1000 });
    expect(env.mastery.english_listen).toMatchObject({ level: 1, struggleStreak: 0 });

    const capped = setup({ mastery: setMasteryMaxLevel(defaultMastery(), 'english_listen', 1) });
    for (let i = 0; i < PROMOTE_STREAK * 2; i += 1) await englishAttempt(capped, i);
    expect(adaptiveLevelOf(capped.mastery, 'english_listen')).toBe(1);
    expect(capped.mastery.english_listen).toMatchObject({ level: 1, maxLevel: 1, streak: 0, clears: PROMOTE_STREAK * 2 });
    expect(capped.coordinator.allAttempts().every((attempt) => attempt.level === 1)).toBe(true);
  });

  it('主动跳过：连胜清零、不算完成、技能 skipped +1、没有证据也没有事件；收银数学经结算只动 math_checkout', async () => {
    const env = setup();
    for (let i = 0; i < 3; i += 1) await englishAttempt(env, i);
    const skippedAttempt = await englishAttempt(env, 3, { skip: true });
    expect(skippedAttempt).toMatchObject({ state: 'skipped', skipReason: 'skipped' });
    expect(env.mastery.english_listen).toMatchObject({ level: 1, streak: 0, clears: 3 });
    expect(statOf(env.learning, 'en.service')).toEqual({ independent: 3, hinted: 0, skipped: 1 });
    expect(env.learning.evidence ?? []).toHaveLength(3);
    expect(env.learningEvents()).toHaveLength(3);

    // 一张完整走完的夹具工单：pay 步（math_checkout）在结算后才记
    const before = masterySnapshot(env.mastery);
    await issueDemoTask(env, 't-full');
    env.coordinator.offer('t-full');
    for (const kind of ['listen', 'pick', 'operate', 'move', 'verify', 'deliver'] as const) {
      env.coordinator.startAttempt('t-full', stepIdOf(kind));
      env.coordinator.completeLearningStep('t-full', stepIdOf(kind));
    }
    env.runtime.advanceStage('t-full', 'ready');
    const settlement = await env.coordinator.settleLearningTask('t-full');
    expect(settlement.commits.map((commit) => commit.dimension)).toEqual(['math_checkout']);
    expect(settlement.untrackedStepIds).toEqual([]);
    expect(env.coordinator.commits().map((commit) => commit.dimension)).toEqual(['english_listen', 'english_listen', 'english_listen', 'english_listen', 'math_shop', 'math_restock', 'math_checkout', 'math_checkout', 'english_listen', 'math_checkout']);
    expect(env.mastery.mini_games).toEqual(defaultMastery().mini_games);
    expect(masterySnapshot(env.mastery)).not.toBe(before);
    // math_shop 与 math_checkout 都记 math.change（收银类结账），补货记 math.add
    expect(Object.keys(env.learning.skills).sort()).toEqual(['en.service', 'math.add', 'math.change']);
    expect(statOf(env.learning, 'math.change')).toEqual({ independent: 4, hinted: 0, skipped: 0 });
    expect(statOf(env.learning, 'math.add')).toEqual({ independent: 1, hinted: 0, skipped: 0 });
    expect(env.mastery.math_shop.clears).toBe(1);
    expect(env.mastery.math_restock.clears).toBe(1);
    expect(env.mastery.math_checkout.clears).toBe(3);
  });
});

// ───────────────────── 生命周期：每个步骤种类 ─────────────────────

describe('59 U59-06：尝试生命周期 offered → attempted → evidenced / skipped，七种步骤各一步', () => {
  it('正例：每种非结算步骤出示 → 开始 → 经内核 completeStep 核验 → 记证据 → 发 LearningCompleted；pay 步在结算回执后记', async () => {
    const env = setup();
    await issueDemoTask(env, 't-kinds');
    const offered = env.coordinator.offer('t-kinds');
    expect(offered.map((attempt) => attempt.stepKind)).toEqual([...STEP_KINDS]);
    for (const attempt of offered) {
      expect(attempt).toMatchObject({ state: 'offered', hintLevel: 0, hintsUsed: 0, wrongCount: 0, usedFinalFallback: false, attemptNo: 1, level: 1, venueId: EDU_DEMO_VENUE, serviceId: EDU_DEMO_SERVICE, characterId: CHARACTER, offeredAtVisibleMs: 0 });
      expect(attempt.attemptId).toBe(`t-kinds::${attempt.stepId}`);
      expect(attempt.evidenceId).toBe(learningEvidenceId({ characterId: CHARACTER, taskId: 't-kinds', stepId: attempt.stepId, dimension: attempt.dimension, attemptNo: 1 }));
      expect(attempt.evidenceId).toMatch(EVIDENCE_ID_RE);
      expect(attempt.label).toBe(`七步学习·${attempt.stepKind} 步`);
    }
    expect(env.coordinator.offer('t-kinds')).toEqual(offered); // 幂等

    for (const [index, kind] of NON_PAY_KINDS.entries()) {
      const stepId = stepIdOf(kind);
      const before = env.learningEvents().length;
      expect(env.coordinator.startAttempt('t-kinds', stepId).state).toBe('attempted');
      expect(env.coordinator.startAttempt('t-kinds', stepId).attemptedAtVisibleMs).toBe(env.visibleClock.elapsedMs());
      const commit = env.coordinator.completeLearningStep('t-kinds', stepId);
      expect(commit, kind).toMatchObject({ committed: true, duplicate: false, evidenceId: `edu_${offered[index].dimension}_${CHARACTER}_t-kinds_${stepId}_1`, outcome: 'independent' });
      expect(env.runtime.getActiveTask('t-kinds')!.completedStepIds).toContain(stepId);
      expect(env.coordinator.attemptOf('t-kinds', stepId)).toMatchObject({ state: 'evidenced', deduped: false });
      const event = env.learningEvents().at(-1)!;
      expect(event).toMatchObject({ eventId: `learn:${commit.evidenceId}`, actorId: CHARACTER, commandId: 'cmd-t-kinds', type: 'LearningCompleted', revision: 0, at: OPEN, payload: { taskId: 't-kinds', stepId, venueId: EDU_DEMO_VENUE, serviceId: EDU_DEMO_SERVICE, dimension: offered[index].dimension, level: 1, outcome: 'independent', hintsUsed: 0, hintLevel: 0, wrongCount: 0, usedFinalFallback: false, elapsedSec: 1, evidenceId: commit.evidenceId } });
      expect(env.learningEvents().length).toBe(before + 1);
      expect(commit.event).toBe(event);
      expect(commit.adaptive).toMatchObject({ previousLevel: 1, newLevel: 1, leveledUp: false, silentlyDropped: false });
    }
    // 走位那一步是可选的：顺序守卫允许跳过；这里做了，所以 completedStepIds 六步都有
    expect(env.runtime.getActiveTask('t-kinds')!.completedStepIds).toEqual(NON_PAY_KINDS.map(stepIdOf));
    expect(env.runtime.getActiveTask('t-kinds')!.clientDisplayStage).toBe('performing');
    // pay 步：内核 completeStep 不认，只能经结算
    expect(() => env.runtime.completeStep('t-kinds', stepIdOf('pay'))).toThrow(/is the settlement itself/);
    env.runtime.advanceStage('t-kinds', 'ready');
    const settlement = await env.coordinator.settleLearningTask('t-kinds', { changeGiven: 1 });
    expect(settlement.commits).toHaveLength(1);
    expect(settlement.commits[0]).toMatchObject({ committed: true, dimension: 'math_checkout', evidenceId: `edu_math_checkout_${CHARACTER}_t-kinds_step_pay_1` });
    expect(env.coordinator.attemptsOf('t-kinds').every((attempt) => attempt.state === 'evidenced')).toBe(true);
    expect(env.coordinator.commits()).toHaveLength(7);
  });

  it('pay 步的学习证据只经 settleLearningTask 的权威回执记；completeLearningStep 对 pay 步直接拒绝', async () => {
    const env = setup();
    await issueDemoTask(env, 't-pay');
    env.coordinator.offer('t-pay');
    expect(() => env.coordinator.completeLearningStep('t-pay', stepIdOf('pay'))).toThrow(/settlement itself; its learning evidence is committed by settleLearningTask/);
    expect(env.coordinator.attemptOf('t-pay', stepIdOf('pay'))!.state).toBe('offered');
    expect(env.learningEvents()).toEqual([]);
    demoToReady(env, 't-pay');
    const settlement = await env.coordinator.settleLearningTask('t-pay', { changeGiven: 2 }, { command: { commandId: 'cmd-pay', expectedVersion: 3 } });
    expect(settlement.duplicate).toBe(false);
    expect(settlement.commits).toHaveLength(1);
    expect(settlement.commits[0]).toMatchObject({ committed: true, dimension: 'math_checkout', outcome: 'independent', evidenceId: `edu_math_checkout_${CHARACTER}_t-pay_step_pay_1` });
    expect(settlement.commits[0].event).toMatchObject({ commandId: 'cmd-pay', payload: { stepId: 'step_pay', elapsedSec: 1 } });
    expect(env.log.settled).toEqual([{ taskId: 't-pay', commandId: 'cmd-pay', expectedVersion: 3 }]);
    expect(env.coordinator.attemptOf('t-pay', stepIdOf('pay'))).toMatchObject({ state: 'evidenced' });
    // 其余没做的学习步骤随工单结算关闭，不记
    for (const kind of ['listen', 'pick', 'operate', 'verify', 'deliver'] as const) {
      expect(env.coordinator.attemptOf('t-pay', stepIdOf(kind))).toMatchObject({ state: 'skipped', skipReason: 'settled' });
    }
    expect(env.mastery.english_listen).toEqual(defaultMastery().english_listen);
    expect(env.mastery.math_checkout.clears).toBe(1);
  });

  it('边界：提示恰好到上限再一次要不到；答错第 2 次与第 3 次之间才出兜底；重复提交幂等；过期时刻前 1ms 不过期、正好到点就过期', async () => {
    const env = setup({ mastery: { ...defaultMastery(), english_listen: { ...defaultMastery().english_listen, level: 3 } } });
    await issueDemoTask(env, 't-bound');
    env.coordinator.offer('t-bound');
    expect(env.coordinator.requestHint('t-bound', stepIdOf('listen'))?.ok).toBe(true);
    expect(env.coordinator.requestHint('t-bound', stepIdOf('listen'))?.ok).toBe(true);
    expect(env.coordinator.requestHint('t-bound', stepIdOf('listen'))).toMatchObject({ ok: false, reason: 'exhausted' });
    expect(env.coordinator.attemptOf('t-bound', stepIdOf('listen'))).toMatchObject({ hintLevel: 2, hintsUsed: 2 });

    const env2 = setup();
    await issueDemoTask(env2, 't-bound2');
    env2.coordinator.offer('t-bound2');
    env2.coordinator.recordWrongAnswer('t-bound2', stepIdOf('pick'));
    env2.coordinator.recordWrongAnswer('t-bound2', stepIdOf('pick'));
    expect(env2.coordinator.attemptOf('t-bound2', stepIdOf('pick'))!.usedFinalFallback).toBe(false);
    env2.coordinator.recordWrongAnswer('t-bound2', stepIdOf('pick'));
    expect(env2.coordinator.attemptOf('t-bound2', stepIdOf('pick'))!.usedFinalFallback).toBe(true);
    // 用了兜底答案：hinted，且是挫败（连胜清零）
    env2.coordinator.completeLearningStep('t-bound2', stepIdOf('listen'));
    env2.coordinator.completeLearningStep('t-bound2', stepIdOf('pick'));
    expect(env2.coordinator.commits().at(-1)).toMatchObject({ outcome: 'hinted', dimension: 'math_shop' });
    expect(env2.mastery.math_shop.struggleStreak).toBe(0);
    expect(env2.mastery.math_shop.streak).toBe(0);

    // 重复提交同一步：内核幂等，这里 duplicate，不再记
    const once = env2.coordinator.completeLearningStep('t-bound2', stepIdOf('listen'));
    expect(once).toMatchObject({ committed: false, duplicate: true, adaptive: null, event: null });
    expect(env2.coordinator.commits()).toHaveLength(2);
    expect(statOf(env2.learning, 'en.service').independent).toBe(1);

    // 过期边界：截止前 1ms 不过期；正好到截止就过期
    const env3 = setup();
    await issueDemoTask(env3, 't-ttl', { expiresAtServerMs: OPEN + 60_000 });
    env3.coordinator.offer('t-ttl');
    env3.serverClock.advanceWallMs(59_999);
    expect(await env3.coordinator.sweep()).toEqual([]);
    expect(env3.runtime.getActiveTask('t-ttl')).toBeDefined();
    env3.serverClock.advanceWallMs(1);
    expect((await env3.coordinator.sweep()).map((event) => event.kind)).toEqual(['task_expired']);
    expect(env3.runtime.getActiveTask('t-ttl')).toBeUndefined();
  });

  it('负例：未知工单 / 未出示的步骤 / 已关闭的尝试 / 过期后出示 / 已 dispose；顺序、旧令牌、结算前就绪都由内核拒绝且不记', async () => {
    const env = setup();
    expect(() => env.coordinator.offer('nope')).toThrow(/not found/);
    await issueDemoTask(env, 't-neg');
    expect(() => env.coordinator.startAttempt('t-neg', stepIdOf('listen'))).toThrow(/was not offered/);
    env.coordinator.offer('t-neg');
    expect(() => env.coordinator.completeLearningStep('t-neg', 'wash_hair')).toThrow(/was not offered/);
    env.coordinator.skipAttempt('t-neg', stepIdOf('listen'));
    expect(() => env.coordinator.completeLearningStep('t-neg', stepIdOf('listen'))).toThrow(/was closed \(skipped\)/);
    expect(() => env.coordinator.requestHint('t-neg', stepIdOf('listen'))).toThrow(/is already skipped/);
    expect(() => env.coordinator.startAttempt('t-neg', stepIdOf('listen'))).toThrow(/was closed \(skipped\)/);
    // 再出示：跳过的那一步开新尝试（序号 2，证据 ID 不同），其余尝试原样
    const again = env.coordinator.offer('t-neg');
    expect(again.find((attempt) => attempt.stepId === stepIdOf('listen'))).toMatchObject({ state: 'offered', attemptNo: 2 });
    expect(again.find((attempt) => attempt.stepId === stepIdOf('listen'))!.evidenceId).not.toBe(learningEvidenceId({ characterId: CHARACTER, taskId: 't-neg', stepId: stepIdOf('listen'), dimension: 'english_listen', attemptNo: 1 }));
    expect(again.find((attempt) => attempt.stepId === stepIdOf('pick'))).toMatchObject({ state: 'offered', attemptNo: 1 });
    // 顺序：内核拒绝跳步，尝试仍是 attempted、没有证据
    env.coordinator.startAttempt('t-neg', stepIdOf('deliver'));
    const before = masterySnapshot(env.mastery);
    expect(() => env.coordinator.completeLearningStep('t-neg', stepIdOf('deliver'))).toThrow(/out of order/);
    expect(env.coordinator.attemptOf('t-neg', stepIdOf('deliver'))!.state).toBe('attempted');
    expect(masterySnapshot(env.mastery)).toBe(before);
    // 旧令牌：内核拒绝，没开始过的尝试也不会被标成开始作答
    const stale = env.runtime.getActiveTask('t-neg')!.token - 1;
    expect(() => env.coordinator.completeLearningStep('t-neg', stepIdOf('listen'), { token: stale })).toThrow(/Stale token/);
    expect(env.coordinator.attemptOf('t-neg', stepIdOf('listen'))!.state).toBe('offered');
    // 已 evidenced 的尝试不能再跳过、不能再出题
    env.coordinator.completeLearningStep('t-neg', stepIdOf('listen'));
    expect(() => env.coordinator.skipAttempt('t-neg', stepIdOf('listen'))).toThrow(/is already evidenced/);
    expect(() => env.coordinator.generateLearningTask(env.coordinator.attemptOf('t-neg', stepIdOf('listen'))!, { kind: 'salon', role: 'wash_assistant', npcId: 'claire', currentLook: {} })).toThrow(/is evidenced/);

    // 过期后不重新出示
    await issueDemoTask(env, 't-exp', { expiresAtServerMs: OPEN + 1000 });
    env.serverClock.advanceWallMs(1000);
    expect(() => env.coordinator.offer('t-exp')).toThrow(/has expired on server wall clock/);

    // 结算前：内核拒绝，数学不记
    const env2 = setup();
    await issueDemoTask(env2, 't-settle-neg');
    env2.coordinator.offer('t-settle-neg');
    await expect(env2.coordinator.settleLearningTask('t-settle-neg')).rejects.toThrow(/cannot be settled from "active"/);
    expect(env2.coordinator.attemptOf('t-settle-neg', stepIdOf('pay'))!.state).toBe('offered');
    expect(statOf(env2.learning, 'math.change').independent).toBe(0);
    expect(env2.log.settled).toEqual([]);

    // dispose 后一切写操作拒绝
    env2.coordinator.dispose();
    expect(() => env2.coordinator.offer('t-settle-neg')).toThrow(/was disposed/);
    await expect(env2.coordinator.settleLearningTask('t-settle-neg')).rejects.toThrow(/was disposed/);
    expect(env2.coordinator.commits()).toEqual([]);
  });
});

// ───────────────────── 稳定证据 ID 与去重 ─────────────────────

describe('59 U59-06：稳定证据 ID；同一学习事件重复 10 次只记 1 次', () => {
  it('ID 由角色 / 任务 / 步骤 / 维度 / 尝试序号确定：跨运行相同、刷新后相同、任一项不同则不同；长任务号走稳定哈希且仍是合法 instanceId', () => {
    const base = { characterId: CHARACTER, taskId: 'task-1', stepId: 'advance_service_work', dimension: 'english_listen' as const, attemptNo: 1 };
    expect(learningEvidenceId(base)).toBe('edu_english_listen_c1_task-1_advance_service_work_1');
    expect(learningEvidenceId({ ...base })).toBe(learningEvidenceId(base));
    for (const patch of [{ characterId: 'c2' }, { taskId: 'task-2' }, { stepId: 'complete_service_work' }, { dimension: 'math_checkout' as const }, { attemptNo: 2 }]) {
      expect(learningEvidenceId({ ...base, ...patch })).not.toBe(learningEvidenceId(base));
    }
    const long = { ...base, taskId: '3f2a9c1e-7b4d-4e8a-9c21-0d5f6a7b8c9d-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
    const hashed = learningEvidenceId(long);
    expect(hashed).toMatch(/^edu_english_listen_[0-9a-z]{1,14}_1$/);
    expect(hashed.length).toBeLessThanOrEqual(64);
    expect(hashed).toBe(learningEvidenceId(long));
    expect(learningEvidenceId({ ...long, attemptNo: 2 })).not.toBe(hashed);
    expect(learningEvidenceId({ ...long, characterId: 'c2' })).not.toBe(hashed);
    // 非法字符（任务号里的冒号 / 斜杠）被替换，仍是合法 ID
    expect(learningEvidenceId({ ...base, taskId: 'svc:abc/def' })).toMatch(EVIDENCE_ID_RE);
  });

  it('同一步重复提交 10 次：证据 1 条、技能 +1、自适应只记 1 次、LearningCompleted 只发 1 条', async () => {
    const env = setup();
    await issueDemoTask(env, 't-x10');
    env.coordinator.offer('t-x10');
    env.coordinator.startAttempt('t-x10', stepIdOf('listen'));
    const results = Array.from({ length: 10 }, () => env.coordinator.completeLearningStep('t-x10', stepIdOf('listen')));
    expect(results.filter((result) => result.committed)).toHaveLength(1);
    expect(results.filter((result) => result.duplicate)).toHaveLength(9);
    expect(env.learning.evidence).toHaveLength(1);
    expect(env.learning.evidence![0]).toMatchObject({ instanceId: 'edu_english_listen_c1_t-x10_step_listen_1', activityId: 'english', skillId: 'en.service', questionIds: [], firstAttempt: true, correctCount: 1, assisted: false, at: OPEN });
    expect(statOf(env.learning, 'en.service')).toEqual({ independent: 1, hinted: 0, skipped: 0 });
    expect(env.mastery.english_listen.clears).toBe(1);
    expect(env.learningEvents()).toHaveLength(1);
    expect(env.coordinator.commits()).toHaveLength(1);
    // 证据条目经存档读回路径（normalizeEvidence）仍在
    expect(normalizeEvidence(JSON.parse(JSON.stringify(env.learning.evidence)))).toEqual(env.learning.evidence);
  });

  it('重复结算 10 次：适配器只结一次，数学证据只记一次，之后原样返回上一次结果', async () => {
    const env = setup();
    await issueDemoTask(env, 't-pay-x10');
    env.coordinator.offer('t-pay-x10');
    demoToReady(env, 't-pay-x10');
    const settlements: Array<{ duplicate: boolean }> = [];
    for (let i = 0; i < 10; i += 1) settlements.push(await env.coordinator.settleLearningTask('t-pay-x10'));
    expect(settlements.filter((entry) => !entry.duplicate)).toHaveLength(1);
    expect(settlements.filter((entry) => entry.duplicate)).toHaveLength(9);
    expect(env.log.settled).toHaveLength(1);
    expect(env.mastery.math_checkout.clears).toBe(1);
    expect(statOf(env.learning, 'math.change')).toEqual({ independent: 1, hinted: 0, skipped: 0 });
    expect(env.learningEvents().filter((ev) => ev.payload.dimension === 'math_checkout')).toHaveLength(1);
    // 夹具业务是 service 类：内核不发 JobCompleted（只有工作任务 / 购物发），学习事件另有一条
    expect(env.runtime.settledEvents()).toEqual([]);
    expect(env.published.map((ev) => ev.type)).toEqual(['LearningCompleted']);
  });

  it('刷新 / 重连：新编排器拿到同一份学习记录，水合回来的已完成步骤不再出示新尝试、不重记（证据 ID 相同 → hasEvidence 命中）', async () => {
    const first = setup();
    await first.runtime.issueTask({ taskId: 't-reload', venueId: 'hair_salon', serviceId: 'hair_stylist', customerId: 'npc_claire', commandId: 'c-reload' });
    arrive(first.runtime, 't-reload');
    first.runtime.advanceStage('t-reload', 'active');
    const [listen, pay] = first.coordinator.offer('t-reload');
    expect(listen).toMatchObject({ stepId: 'advance_service_work', dimension: 'english_listen', stepKind: 'verify', verificationId: 'advance_service_work', label: '发型师·完成一步服务' });
    expect(pay).toMatchObject({ stepId: 'complete_service_work', dimension: 'math_checkout', stepKind: 'pay' });
    first.coordinator.completeLearningStep('t-reload', 'advance_service_work');
    expect(first.learning.evidence).toHaveLength(1);
    expect(statOf(first.learning, 'en.service').independent).toBe(1);
    // 刷新：进程内去重表清空，只有学习记录还在
    const second = setup({ learning: JSON.parse(JSON.stringify(first.learning)) as LearningRecord, mastery: JSON.parse(JSON.stringify(first.mastery)) as MasteryState });
    expect(second.coordinator.commits()).toEqual([]);
    second.runtime.rehydrateActiveTask({ taskId: 't-reload', venueId: 'hair_salon', serviceId: 'hair_stylist', customerId: 'npc_claire', roleId: 'hair_stylist', authoritativeStage: 'active', completedStepIds: ['advance_service_work'], issuedAtServerMs: OPEN, commandId: 'c-reload' });
    const [again, payAgain] = second.coordinator.offer('t-reload');
    expect(again).toMatchObject({ state: 'evidenced', deduped: true, evidenceId: listen.evidenceId, attemptNo: 1 });
    expect(second.coordinator.completeLearningStep('t-reload', 'advance_service_work')).toMatchObject({ committed: false, duplicate: true });
    expect(payAgain.state).toBe('offered');
    second.runtime.advanceStage('t-reload', 'ready');
    const settlement = await second.coordinator.settleLearningTask('t-reload');
    expect(settlement.commits).toHaveLength(1); // 结算那一步（math_checkout）刷新前没做过，现在正常记
    expect(statOf(second.learning, 'en.service').independent).toBe(1);
    expect(second.learning.evidence).toHaveLength(1);
    expect(second.mastery.english_listen.clears).toBe(1);
    expect(second.mastery.math_checkout.clears).toBe(1);
    // 出示前就已完成、却没有证据的步骤（上一次没经编排器做的）：按「出示前已完成」关闭，不补记
    const third = setup();
    third.runtime.rehydrateActiveTask({ taskId: 't-other', venueId: 'hair_salon', serviceId: 'hair_stylist', customerId: 'npc_mia', roleId: 'hair_stylist', authoritativeStage: 'active', completedStepIds: ['advance_service_work'], issuedAtServerMs: OPEN });
    expect(third.coordinator.offer('t-other')[0]).toMatchObject({ state: 'skipped', skipReason: 'completed_before_offer' });
    expect(third.mastery.english_listen).toEqual(defaultMastery().english_listen);
  });
});

// ───────────────────── 结算经内核、时间事件经内核时钟 ─────────────────────

describe('59 U59-06 / §5.1 / §6.2：结算只认内核，时间事件只看内核时钟', () => {
  it('真实目录（美容院发型师）：适配器失败 → 内核回到 ready、什么都不记；重试成功 → math_checkout 记一次，commandId 取回执的', async () => {
    const failOnce = new Set(['t-salon']);
    const env = setup({ failSettleOnce: failOnce });
    await env.runtime.issueTask({ taskId: 't-salon', venueId: 'hair_salon', serviceId: 'hair_stylist', customerId: 'npc_mia', commandId: 'c-salon' });
    arrive(env.runtime, 't-salon');
    env.runtime.advanceStage('t-salon', 'active');
    const [listen, pay] = env.coordinator.offer('t-salon');
    expect(listen).toMatchObject({ stepId: 'advance_service_work', dimension: 'english_listen' });
    expect(pay).toMatchObject({ stepId: 'complete_service_work', dimension: 'math_checkout', stepKind: 'pay' });
    env.coordinator.completeLearningStep('t-salon', 'advance_service_work', { token: env.runtime.getActiveTask('t-salon')!.token });
    env.runtime.advanceStage('t-salon', 'ready');
    env.coordinator.startAttempt('t-salon', 'complete_service_work');
    env.coordinator.recordWrongAnswer('t-salon', 'complete_service_work');
    await expect(env.coordinator.settleLearningTask('t-salon', { changeGiven: 1 })).rejects.toThrow(/receipt lost/);
    expect(env.runtime.getActiveTask('t-salon')).toMatchObject({ authoritativeStage: 'ready', clientDisplayStage: 'ready_checkout' });
    expect(env.coordinator.attemptOf('t-salon', 'complete_service_work')!.state).toBe('attempted');
    expect(env.mastery.math_checkout.clears).toBe(0);
    const settlement = await env.coordinator.settleLearningTask('t-salon', { changeGiven: 1 }, { command: { commandId: 'cmd-settle-salon', expectedVersion: 2 } });
    expect(settlement.commits[0]).toMatchObject({ committed: true, outcome: 'hinted', event: { commandId: 'cmd-settle-salon', payload: { hintsUsed: 1, wrongCount: 1, usedFinalFallback: false } } });
    expect(env.mastery.math_checkout).toMatchObject({ clears: 1, streak: 0, level: 1 });
    expect(env.learningEvents().map((ev) => ev.payload.dimension)).toEqual(['english_listen', 'math_checkout']);
    expect(env.learningEvents()[0].commandId).toBe('c-salon');
    // 内核自己的 JobCompleted 也在总线上（结算发一次），LearningCompleted 另有一条
    expect(env.published.filter((ev) => ev.type === 'JobCompleted')).toHaveLength(1);
    expect(env.runtime.settledEvents()).toHaveLength(1);
    expect(failOnce.size).toBe(0);
  });

  it('场景没经编排器出示就结算：pay 步的学习证据不补记，列在 untrackedStepIds 里', async () => {
    const env = setup();
    await issueDemoTask(env, 't-untracked');
    demoToReady(env, 't-untracked');
    const settlement = await env.coordinator.settleLearningTask('t-untracked');
    expect(settlement.commits).toEqual([]);
    expect(settlement.untrackedStepIds).toEqual([stepIdOf('pay')]);
    expect(env.mastery.math_checkout).toEqual(defaultMastery().math_checkout);
    expect(env.learningEvents()).toEqual([]);
  });

  it('任务过期经内核时钟：到点 sweep 让内核按 expired 取消、发一次 task_expired（稳定 ID、服务端时刻、来源）、尝试关闭不记；之后再 sweep 不再发', async () => {
    const seen: string[] = [];
    const env = setup();
    env.coordinator.onTimeEvent((event) => seen.push(event.eventId));
    await issueDemoTask(env, 't-ttl', { expiresAtServerMs: OPEN + 120_000 });
    env.coordinator.offer('t-ttl');
    env.coordinator.startAttempt('t-ttl', stepIdOf('listen'));
    env.visibleClock.advanceVisible(5000);
    env.serverClock.advanceWallMs(119_999);
    expect(await env.coordinator.sweep()).toEqual([]);
    env.serverClock.advanceWallMs(1);
    const events = await env.coordinator.sweep();
    expect(events).toEqual([
      {
        eventId: 'edu:task_expired:t-ttl',
        kind: 'task_expired',
        scope: 'task',
        taskId: 't-ttl',
        venueId: EDU_DEMO_VENUE,
        reason: 'expired',
        atServerMs: OPEN + 120_000,
        atVisibleMs: 5000,
        taskToken: null,
        source: 'serverClock',
      },
    ]);
    expect(seen).toEqual(['edu:task_expired:t-ttl']);
    expect(env.log.cancelled).toEqual([{ taskId: 't-ttl', reason: 'expired' }]);
    expect(env.runtime.getActiveTask('t-ttl')).toBeUndefined();
    expect(env.coordinator.attemptsOf('t-ttl').every((attempt) => attempt.state === 'skipped' && attempt.skipReason === 'expired')).toBe(true);
    expect(env.mastery.english_listen).toEqual(defaultMastery().english_listen);
    expect(env.learningEvents()).toEqual([]);
    expect(await env.coordinator.sweep()).toEqual([]);
    expect(env.coordinator.timeEvents()).toHaveLength(1);
  });

  it(`一步耗时到 STRUGGLE_TIME_SEC：可见时钟上只发一次 step_struggle_time（页面隐藏时可见时钟冻结就不发）；核验 / 关闭后撤掉计时器`, async () => {
    const env = setup();
    await issueDemoTask(env, 't-struggle');
    env.coordinator.offer('t-struggle');
    expect(env.coordinator.pendingTimerCount()).toBe(0);
    env.coordinator.startAttempt('t-struggle', stepIdOf('listen'));
    env.coordinator.startAttempt('t-struggle', stepIdOf('pick'));
    expect(env.coordinator.pendingTimerCount()).toBe(2);
    env.visibleClock.setVisible(false);
    env.visibleClock.advanceVisible(STRUGGLE_TIME_SEC * 1000 + 1);
    expect(env.coordinator.timeEvents()).toEqual([]);
    env.visibleClock.setVisible(true);
    env.visibleClock.advanceVisible(STRUGGLE_TIME_SEC * 1000 - 1);
    expect(env.coordinator.timeEvents()).toEqual([]);
    env.visibleClock.advanceVisible(1);
    expect(env.coordinator.timeEvents().map((event) => event.eventId)).toEqual(['edu:step_struggle_time:t-struggle:step_listen:1', 'edu:step_struggle_time:t-struggle:step_pick:1']);
    expect(env.coordinator.timeEvents()[0]).toMatchObject({ scope: 'step', source: 'visibleClock', stepId: 'step_listen', atVisibleMs: STRUGGLE_TIME_SEC * 1000, taskToken: 1 });
    expect(env.coordinator.pendingTimerCount()).toBe(0);
    env.visibleClock.advanceVisible(STRUGGLE_TIME_SEC * 1000);
    expect(env.coordinator.timeEvents()).toHaveLength(2);
    // 核验会撤掉还没到的计时器
    env.coordinator.startAttempt('t-struggle', stepIdOf('operate'));
    env.coordinator.completeLearningStep('t-struggle', stepIdOf('listen'));
    env.coordinator.completeLearningStep('t-struggle', stepIdOf('pick'));
    env.coordinator.completeLearningStep('t-struggle', stepIdOf('operate'));
    expect(env.coordinator.pendingTimerCount()).toBe(0);
    env.coordinator.startAttempt('t-struggle', stepIdOf('verify'));
    env.coordinator.closeTask('t-struggle', 'cancelled');
    expect(env.coordinator.pendingTimerCount()).toBe(0);
  });

  it('工单被内核收走（切图 simulateSceneExit）：sweep 发一次 task_closed、尝试按 task_gone 关闭不记；经编排器关闭（取消）同样不记；dispose 后计时器为 0', async () => {
    const env = setup();
    await issueDemoTask(env, 't-exit');
    env.coordinator.offer('t-exit');
    env.coordinator.startAttempt('t-exit', stepIdOf('listen'));
    env.runtime.simulateSceneExit(EDU_DEMO_VENUE);
    const events = await env.coordinator.sweep();
    expect(events).toEqual([{ eventId: 'edu:task_closed:t-exit', kind: 'task_closed', scope: 'task', taskId: 't-exit', venueId: EDU_DEMO_VENUE, reason: 'task_gone', atServerMs: OPEN, atVisibleMs: 0, taskToken: null, source: 'kernel' }]);
    expect(env.coordinator.attemptOf('t-exit', stepIdOf('listen'))).toMatchObject({ state: 'skipped', skipReason: 'task_gone' });
    expect(env.mastery.english_listen).toEqual(defaultMastery().english_listen);
    expect(await env.coordinator.sweep()).toEqual([]);
    // 经编排器关闭（取消 / 接管 / 切图）同样不记
    await issueDemoTask(env, 't-cancel');
    env.coordinator.offer('t-cancel');
    env.coordinator.startAttempt('t-cancel', stepIdOf('listen'));
    expect(env.coordinator.closeTask('t-cancel', 'cancelled').map((attempt) => attempt.stepId)).toEqual(STEP_KINDS.map(stepIdOf));
    await env.runtime.cancelTask('t-cancel');
    expect(await env.coordinator.sweep()).toEqual([]);
    expect(env.coordinator.timeEvents()).toHaveLength(1);
    expect(statOf(env.learning, 'en.service')).toEqual({ independent: 0, hinted: 0, skipped: 0 });
    env.coordinator.dispose();
    expect(env.coordinator.pendingTimerCount()).toBe(0);
  });
});

// ───────────────────── 按种子出题 ─────────────────────

describe('59 U59-06：按种子出题——每适用模板固定种子 ≥100 组，非法题 / 无解 / 答案数据泄露 = 0', () => {
  const salonContext = { npcId: 'claire', currentLook: {} } as const;

  it('四个绑工单的维度各从一个种子出 100 道互不重复的任务；同一种子重来结果相同', () => {
    for (const dimension of SERVICE_LEARNING_DIMENSIONS) {
      const batch = seededLearningTasks(`u59:${dimension}`, dimension, 100, { salon: salonContext });
      expect(batch.exhausted, dimension).toBe(false);
      expect(batch.tasks, dimension).toHaveLength(100);
      expect(new Set(batch.tasks.map((task) => task.signature)).size, dimension).toBe(100);
      expect(new Set(batch.tasks.map((task) => task.seed)).size, dimension).toBe(100);
      expect(batch.tasks.every((task) => task.dimension === dimension && task.level >= 1 && task.level <= 3)).toBe(true);
      const again = seededLearningTasks(`u59:${dimension}`, dimension, 100, { salon: salonContext });
      expect(again.tasks.map((task) => task.signature)).toEqual(batch.tasks.map((task) => task.signature));
    }
    expect(() => seededLearningTasks('x', 'mini_games', 10)).toThrow(/no service-bound task generator/);
  });

  it('12 个数学模板 × 3 档各 100 组：全部通过 validateMathTask（非法题 0）；与直接调用既有生成器同一道题；单模板去重批凑满 100 或如实 exhausted、批内无重复', () => {
    for (const templateId of MATH_TEMPLATE_IDS) {
      for (const level of [1, 2, 3] as const) {
        for (let i = 0; i < 100; i += 1) {
          const generated = generateSeededLearningTask({ dimension: 'math_checkout', level, seed: `u59:math:${templateId}:${level}:${i}` }, { kind: 'math', templateId });
          expect(generated.payload.kind, `${templateId} L${level} #${i}`).toBe('math');
          const task = generated.payload.kind === 'math' ? generated.payload.task : null;
          expect(task, `${templateId} L${level} #${i}`).not.toBeNull();
          expect(validateMathTask(task!), `${templateId} L${level} #${i}`).toEqual([]);
          expect(task!.templateId).toBe(templateId);
          expect(generated.questionIds).toEqual([templateId]);
          expect(task!.level).toBe(tierLevel(level, templateId, 0));
          expect(task!.level).toBeLessThanOrEqual(levelCapFor('both', templateId));
        }
        const direct = generateMathTask(templateId, new Rng(`u59:math:${templateId}:${level}:0`), tierLevel(level, templateId, 0));
        expect(generateSeededLearningTask({ dimension: 'math_checkout', level, seed: `u59:math:${templateId}:${level}:0` }, { kind: 'math', templateId }).payload).toEqual({ kind: 'math', task: direct });
      }
    }
    // 既有生成器的参数空间决定容量：大模板凑满 100；小模板如实报 exhausted。固定一档时容量就是生成器文档里的那个数：
    // 一年级档的 time 只有 12 个整点、share 是 2–3 只小猫 × 1–3 颗 = 6、mul 是 2–3 份 × 2–4 元 = 6
    const summary: Record<string, number> = {};
    for (const templateId of MATH_TEMPLATE_IDS) {
      const batch = seededLearningTasks(`u59:dedupe:${templateId}`, 'math_checkout', 100, { templateId });
      summary[templateId] = batch.tasks.length;
      expect(new Set(batch.tasks.map((task) => task.signature)).size, templateId).toBe(batch.tasks.length);
      expect(batch.exhausted, templateId).toBe(batch.tasks.length < 100);
      expect(batch.tasks.length, templateId).toBeGreaterThan(0);
    }
    console.log('[doc59Education] 单模板去重批容量（既有生成器参数空间）:', JSON.stringify(summary));
    // 参数空间大的三个模板（百以内加法、图形分类、钟面）在旧版等级 0 下就能凑满 100
    for (const templateId of ['add100', 'shape', 'time'] as const) expect(summary[templateId], templateId).toBe(100);
    // 固定一档时容量就是生成器文档里的那个数
    for (const [templateId, capacity] of [['time', 12], ['share', 6], ['mul', 6]] as const) {
      const fixed = seededLearningTasks(`u59:cap:${templateId}`, 'math_checkout', 100, { templateId, level: 1 });
      expect(fixed.exhausted, templateId).toBe(true);
      expect(fixed.tasks.map((task) => task.signature), templateId).toHaveLength(capacity);
      expect(fixed.tasks.every((task) => task.level === 1)).toBe(true);
    }
  });

  it('课程可解：家长选一年级时只出 add20 / change / count / shape 且找零不超过难度 1；二年级同理；范围外的模板直接拒绝', () => {
    for (const curriculum of ['g1', 'g2'] as const) {
      const batch = seededLearningTasks('u59:curriculum', 'math_checkout', 100, { curriculum });
      expect(batch.exhausted).toBe(false);
      const allowed = templatesForCurriculum(curriculum);
      for (const task of batch.tasks) {
        const math = task.payload.kind === 'math' ? task.payload.task : null;
        expect(math, curriculum).not.toBeNull();
        expect(allowed, `${curriculum} ${math!.templateId}`).toContain(math!.templateId);
        expect(curriculumAllows(curriculum, math!.templateId)).toBe(true);
        expect(math!.level).toBeLessThanOrEqual(levelCapFor(curriculum, math!.templateId));
        if (curriculum === 'g1' && math!.templateId === 'change') expect(math!.level).toBeLessThanOrEqual(1);
      }
      const outside = curriculum === 'g1' ? 'mul' : 'shape';
      expect(curriculumAllows(curriculum, outside)).toBe(false);
      expect(() => generateSeededLearningTask({ dimension: 'math_checkout', level: 1, seed: 's', curriculum }, { kind: 'math', templateId: outside })).toThrow(/outside the parent curriculum/);
    }
    expect(() => generateSeededLearningTask({ dimension: 'math_checkout', level: 1, seed: 's' }, { kind: 'restock' })).toThrow(/needs a "math" context/);
    expect(() => generateSeededLearningTask({ dimension: 'mini_games', level: 1, seed: 's' }, { kind: 'math' })).toThrow(/no service-bound task generator/);
  });

  it('听力订单（真实目录 generateBeautyWorkOrder）：100 道每一步目标都在候选里、候选没有任何答案标记、没有 "a … hair" 冠词错误；pickFreshOrder 避开最近 3 张同签名', async () => {
    const batch = seededLearningTasks('u59:salon', 'english_listen', 100, { salon: salonContext });
    expect(batch.exhausted).toBe(false);
    const forbiddenKeys = /correct|answer|isTarget|solution|right/i;
    for (const task of batch.tasks) {
      const order = task.payload.kind === 'salon' ? task.payload.order : null;
      expect(order).not.toBeNull();
      expect(order!.steps.length).toBeGreaterThanOrEqual(1);
      expect(order!.promptEn).not.toMatch(/\ba (?:long|short|curly|bob|pink|yellow|brown|purple|blue|black|silver|strawberry|peach|mint|red|coral) hair\b/i);
      expect(order!.promptEn.endsWith('.')).toBe(true);
      expect(task.questionIds).toEqual(order!.steps.map((step) => step.service.id));
      expect(task.signature).toBe(salonOrderSignature(order!));
      for (const step of order!.steps) {
        expect(step.options.some((option) => option.serviceId === step.service.id)).toBe(true);
        for (const option of step.options) expect(Object.keys(option).some((key) => forbiddenKeys.test(key))).toBe(false);
      }
    }
    // 最近签名里有候选时取下一个不重复的；编排器出题不改最近表（同一尝试出几次都是同一道），核验通过后才把签名追加进去（最多 5 条）
    const env = setup();
    await env.runtime.issueTask({ taskId: 't-fresh', venueId: 'hair_salon', serviceId: 'wash_assistant', customerId: 'npc_lily', commandId: 'c-fresh' });
    const [attempt] = env.coordinator.offer('t-fresh');
    const context: LearningTaskContext = { kind: 'salon', role: 'wash_assistant', npcId: 'claire', currentLook: {} };
    const first = env.coordinator.generateLearningTask(attempt, context);
    expect(first).toEqual(generateSeededLearningTask({ dimension: 'english_listen', level: 1, seed: attempt.evidenceId, recentSignatures: [] }, { ...context, mathLevel: 1 }));
    expect(env.coordinator.recentOrderSignatures()).toEqual([]);
    expect(attempt).toMatchObject({ questionIds: first.questionIds, taskSignature: first.signature });
    // 把它的签名放进最近表再出一次：不与最近 3 张重复
    const blocked = generateSeededLearningTask({ dimension: 'english_listen', level: 1, seed: attempt.evidenceId, recentSignatures: [first.signature] }, { ...context, mathLevel: 1 });
    expect(blocked.signature).not.toBe(first.signature);
    expect(blocked.seed).toBe(attempt.evidenceId);
    // 同一尝试出题两次结果相同（刷新后新编排器拿同一份最近表重出还是这一道）；最近表没变
    expect(env.coordinator.generateLearningTask(attempt, context)).toEqual(first);
    expect(env.coordinator.recentOrderSignatures()).toEqual([]);
    // 进店时带来的最近表会被出题避开：5 条上限由 appendOrderSignature 维持
    const withHistory = setup({ recentOrderSignatures: ['bakery|a', 'bakery|b'] });
    await withHistory.runtime.issueTask({ taskId: 't-hist', venueId: 'hair_salon', serviceId: 'wash_assistant', customerId: 'npc_lily', commandId: 'c-hist' });
    const [histAttempt] = withHistory.coordinator.offer('t-hist');
    withHistory.coordinator.generateLearningTask(histAttempt, context);
    arrive(withHistory.runtime, 't-hist');
    withHistory.runtime.advanceStage('t-hist', 'active');
    withHistory.coordinator.completeLearningStep('t-hist', 'advance_service_work');
    expect(withHistory.coordinator.recentOrderSignatures()).toEqual(['bakery|a', 'bakery|b', histAttempt.taskSignature]);
  });

  it('补货任务（createRestockTask）：L1 1–2 个 SKU 各补 1–3、L2 2–3 个各补 2–5、L3 3–4 个各补 3–8，总量超过手提上限才建议推车；任务号由种子派生不用随机号', () => {
    const ranges: Record<1 | 2 | 3, readonly [number, number, number, number]> = { 1: [1, 2, 1, 3], 2: [2, 3, 2, 5], 3: [3, 4, 3, 8] };
    for (const level of [1, 2, 3] as const) {
      const batch = seededLearningTasks('u59:restock', 'math_restock', 40, { level });
      expect(batch.tasks.length).toBeGreaterThanOrEqual(20);
      const [skuMin, skuMax, needMin, needMax] = ranges[level];
      for (const task of batch.tasks) {
        expect(task.level).toBe(level);
        const restock = task.payload.kind === 'restock' ? task.payload.task : null;
        expect(restock).not.toBeNull();
        expect(restock!.lines.length).toBeGreaterThanOrEqual(skuMin);
        expect(restock!.lines.length).toBeLessThanOrEqual(skuMax);
        for (const line of restock!.lines) {
          expect(line.neededQty).toBeGreaterThanOrEqual(needMin);
          expect(line.neededQty).toBeLessThanOrEqual(needMax);
          expect(line.targetShelf).toBe(line.currentShelf + line.neededQty);
        }
        expect(restock!.totalNeeded).toBe(restock!.lines.reduce((sum, line) => sum + line.neededQty, 0));
        expect(restock!.suggestTrolley).toBe(restock!.totalNeeded > RESTOCK_MAX_HAND_CARRY);
        expect(restock!.taskId).toMatch(/^restock_[0-9a-z]+$/);
        expect(task.questionIds).toEqual(restock!.lines.map((line) => line.skuId));
      }
    }
  });
});

// ───────────────────── 零 DOM 依赖 ─────────────────────

describe('59 U59-06：教育编排模块零 DOM 依赖', () => {
  const modulePath = resolve(__dirname, '../../../src/core/service/education.ts');

  function importSpecifiers(source: string): string[] {
    const specs: string[] = [];
    const pattern = /import\s+(?:type\s+)?(?:[\s\S]*?)\s+from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]/g;
    for (const match of source.matchAll(pattern)) specs.push(match[1] ?? match[2]);
    return specs;
  }

  function resolveSpecifier(fromFile: string, specifier: string): string | null {
    if (!specifier.startsWith('.')) return null;
    // shared/ 的文件给 Node 直接加载，import 时写 .js 后缀（实际是 .ts）
    const base = resolve(dirname(fromFile), specifier.replace(/\.js$/, ''));
    for (const candidate of [base, `${base}.ts`, `${base}.mjs`, `${base}.js`, join(base, 'index.ts')]) {
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        /* 继续试下一个后缀 */
      }
    }
    return null;
  }

  it('源码不出现 window / document / navigator，也不从 ui/ 或 renderers/ 导入；沿 import 可达的全部文件都在 game-client/src/core/ 与 shared/', () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');
    const source = readFileSync(modulePath, 'utf8');
    expect(source).not.toMatch(/\b(?:window|document|navigator|localStorage|HTMLElement)\b/);
    const direct = importSpecifiers(source);
    expect(direct.length).toBeGreaterThan(5);
    expect(direct.some((specifier) => specifier.includes('/ui/') || specifier.includes('/renderers/'))).toBe(false);

    const seen = new Set<string>();
    const queue = [modulePath];
    const unresolved: string[] = [];
    while (queue.length > 0) {
      const file = queue.shift()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const specifier of importSpecifiers(readFileSync(file, 'utf8'))) {
        const resolved = resolveSpecifier(file, specifier);
        if (resolved === null) {
          // 只有裸模块名（第三方）才允许解析不到；core / shared 内部都是相对路径
          if (specifier.startsWith('.')) unresolved.push(`${file} -> ${specifier}`);
          continue;
        }
        queue.push(resolved);
      }
    }
    expect(unresolved).toEqual([]);
    const normalized = [...seen].map((file) => file.replace(/\\/g, '/'));
    for (const file of normalized) expect(file, file).toMatch(/\/(game-client\/src\/core\/|shared\/)/);
    expect(normalized.some((file) => file.includes('/src/ui/') || file.includes('/renderers/'))).toBe(false);
    expect(seen.size).toBeGreaterThan(10);
  });
});

// ───────────────────── 固定种子 ≥1000 事件 ─────────────────────

describe('59 U59-06 / U59-04：固定种子 ≥1000 个事件的状态机鲁棒性', () => {
  it('合法与非法事件交错：每个尝试只会停在 evidenced / skipped；记了的证据与内核状态一致；维度互不影响；非法事件不改变状态；收尾后计时器归零', async () => {
    for (const seed of ['fuzz-1', 'fuzz-2']) {
      const random = new Rng(seed);
      const env = setup();
      let events = 0;
      let rejected = 0;
      let issued = 0;
      let settleCalls = 0;
      let payCommits = 0;
      const live = new Set<string>();
      const kinds = ['salon_stylist', 'salon_wash', 'market_cashier', 'market_stock', 'demo'] as const;
      const stateOf = (taskId: string): string => JSON.stringify(env.coordinator.attemptsOf(taskId).map((attempt) => [attempt.stepId, attempt.state, attempt.hintLevel, attempt.hintsUsed, attempt.wrongCount, attempt.usedFinalFallback]));
      // 夹具与真实目录都没绑 mini_games：它必须一个数字都不动
      const untouched = JSON.stringify(env.mastery.mini_games);

      const issue = async (): Promise<void> => {
        const kind = kinds[Math.floor(random.next() * kinds.length)];
        issued += 1;
        const taskId = `s-${seed}-${issued}`;
        const expiresAtServerMs = random.next() < 0.25 ? env.serverClock.nowMs() + 90_000 + Math.floor(random.next() * 60_000) : undefined;
        const expiry = expiresAtServerMs !== undefined ? { expiresAtServerMs } : {};
        if (kind === 'demo') await env.runtime.issueTask({ taskId, venueId: EDU_DEMO_VENUE, serviceId: EDU_DEMO_SERVICE, commandId: `c-${taskId}`, ...expiry });
        if (kind === 'salon_stylist') await env.runtime.issueTask({ taskId, venueId: 'hair_salon', serviceId: 'hair_stylist', customerId: `npc_${issued}`, commandId: `c-${taskId}`, ...expiry });
        if (kind === 'salon_wash') await env.runtime.issueTask({ taskId, venueId: 'hair_salon', serviceId: 'wash_assistant', customerId: `npc_${issued}`, commandId: `c-${taskId}`, ...expiry });
        if (kind === 'market_cashier') await env.runtime.issueTask({ taskId, venueId: 'supermarket', serviceId: 'cashier', customerId: `npc_${issued}`, commandId: `c-${taskId}`, ...expiry });
        if (kind === 'market_stock') await env.runtime.issueTask({ taskId, venueId: 'supermarket', serviceId: 'stock_clerk', commandId: `c-${taskId}`, ...expiry });
        live.add(taskId);
        env.coordinator.offer(taskId);
      };

      /** 把一张工单按合法路径推进到 ready：只做没有学习证据的步骤，学习步骤留给编排器 */
      const toReady = (taskId: string): void => {
        const record = env.runtime.getActiveTask(taskId)!;
        arrive(env.runtime, taskId);
        if (record.authoritativeStage === 'issued') env.runtime.advanceStage(taskId, 'active');
        const current = env.runtime.getActiveTask(taskId)!;
        for (const step of current.service.steps) {
          if (step.kind !== 'pay' && step.evidenceSpecId === undefined) env.runtime.completeStep(taskId, step.stepId);
        }
        const still = env.runtime.getActiveTask(taskId)!;
        const learningPending = still.service.steps.some((step) => step.kind !== 'pay' && step.evidenceSpecId !== undefined && !still.completedStepIds.includes(step.stepId));
        if (!learningPending) env.runtime.advanceStage(taskId, 'ready');
      };

      /** 一批尝试的不变量：状态合法、与内核一致、提示计数符合策略 */
      const checkAttempts = (attempts: readonly LearningAttempt[]): void => {
        for (const other of attempts) {
          expect(['offered', 'attempted', 'evidenced', 'skipped'], `${seed} ${other.attemptId}`).toContain(other.state);
          if (other.state === 'skipped') expect(other.skipReason, `${seed} ${other.attemptId}`).toBeDefined();
          if (other.state === 'evidenced' && !other.deduped) expect(other.evidenceId, `${seed} ${other.attemptId}`).toMatch(EVIDENCE_ID_RE);
          const kernel = env.runtime.getActiveTask(other.taskId);
          if (other.stepKind !== 'pay' && kernel) {
            if (other.state === 'evidenced') expect(kernel.completedStepIds, `${seed} ${other.attemptId}`).toContain(other.stepId);
            if (other.state === 'offered' || other.state === 'attempted') expect(kernel.completedStepIds.includes(other.stepId), `${seed} ${other.attemptId}`).toBe(false);
          }
          if (other.dimension !== 'english_listen') expect(other.hintLevel, `${seed} ${other.attemptId}`).toBe(0);
          if (other.dimension === 'english_listen') expect(other.hintsUsed, `${seed}`).toBe(other.hintLevel);
          if (other.dimension === 'math_restock' || other.dimension === 'mini_games') expect(other.usedFinalFallback).toBe(false);
          if (other.dimension === 'math_checkout' || other.dimension === 'math_shop') expect(other.usedFinalFallback).toBe(other.wrongCount >= 3);
        }
      };
      /** 全局不变变量：记过的证据数 = evidenced 尝试数 = LearningCompleted 条数；技能统计与提交一一对应；难度都在 1–maxLevel */
      const checkGlobal = (): void => {
        for (const dim of DIFFICULTY_DIMENSIONS) {
          expect(env.mastery[dim].level, `${seed} ${dim}`).toBeGreaterThanOrEqual(1);
          expect(env.mastery[dim].level, `${seed} ${dim}`).toBeLessThanOrEqual(env.mastery[dim].maxLevel);
          expect(env.mastery[dim].clears).toBeGreaterThanOrEqual(0);
        }
        expect(JSON.stringify(env.mastery.mini_games)).toBe(untouched);
        const commits = env.coordinator.commits();
        const evidenced = env.coordinator.allAttempts().filter((other) => other.state === 'evidenced' && !other.deduped);
        expect(evidenced.length, `${seed}`).toBe(commits.length);
        const learningEvents = env.learningEvents();
        expect(learningEvents).toHaveLength(commits.length);
        expect(new Set(learningEvents.map((ev) => ev.eventId)).size).toBe(learningEvents.length);
        // 独立 + 提示 = 记过的尝试数（按技能）；英语证据条数 = 英语提交数
        expect(statOf(env.learning, 'en.service').independent + statOf(env.learning, 'en.service').hinted).toBe(commits.filter((commit) => commit.dimension === 'english_listen').length);
        expect(statOf(env.learning, 'math.change').independent + statOf(env.learning, 'math.change').hinted).toBe(commits.filter((commit) => commit.dimension === 'math_checkout' || commit.dimension === 'math_shop').length);
        expect(statOf(env.learning, 'math.add').independent + statOf(env.learning, 'math.add').hinted).toBe(commits.filter((commit) => commit.dimension === 'math_restock').length);
        expect(env.learning.evidence ?? []).toHaveLength(commits.filter((commit) => commit.dimension === 'english_listen').length);
      };

      while (events < 1000) {
        const roll = random.next();
        if ((roll < 0.12 && live.size < 6) || live.size === 0) {
          await issue();
          events += 1;
          continue;
        }
        const taskId = [...live][Math.floor(random.next() * live.size)];
        const record = env.runtime.getActiveTask(taskId);
        const attempts = env.coordinator.attemptsOf(taskId);
        const attempt = attempts[Math.floor(random.next() * attempts.length)];
        const before = stateOf(taskId);
        const masteryBefore = masterySnapshot(env.mastery);
        const skillsBefore = JSON.stringify(env.learning.skills);
        let ok = true;
        try {
          if (roll < 0.3) {
            if (record) toReady(taskId);
          } else if (roll < 0.45) {
            env.coordinator.startAttempt(taskId, attempt.stepId);
          } else if (roll < 0.55) {
            env.coordinator.requestHint(taskId, attempt.stepId);
          } else if (roll < 0.65) {
            env.coordinator.recordWrongAnswer(taskId, attempt.stepId);
          } else if (roll < 0.78) {
            env.coordinator.completeLearningStep(taskId, attempt.stepId);
          } else if (roll < 0.86) {
            // 没到 ready 时内核拒绝结算，编排器什么都不记
            const settlement = await env.coordinator.settleLearningTask(taskId);
            settleCalls += 1;
            payCommits += settlement.commits.length;
            live.delete(taskId);
          } else if (roll < 0.9) {
            env.coordinator.skipAttempt(taskId, attempt.stepId);
          } else if (roll < 0.94) {
            // 明确非法的事件：旧令牌 / 已不在内核的工单
            if (record) env.coordinator.completeLearningStep(taskId, attempt.stepId, { token: record.token - 1 });
            else env.coordinator.offer(taskId);
          } else if (roll < 0.97) {
            await env.runtime.cancelTask(taskId);
            env.coordinator.closeTask(taskId, 'cancelled');
            live.delete(taskId);
          } else {
            env.serverClock.advanceWallMs(30_000);
            env.visibleClock.advanceVisible(15_000);
            await env.coordinator.sweep();
            if (!env.runtime.getActiveTask(taskId)) live.delete(taskId);
          }
        } catch {
          ok = false;
          rejected += 1;
        }
        events += 1;
        // 每个事件：这张工单的尝试满足不变量；被拒绝的事件不改变它的尝试、难度与技能统计
        checkAttempts(env.coordinator.attemptsOf(taskId));
        if (!ok) {
          expect(stateOf(taskId), `${seed} rejected ${taskId}`).toBe(before);
          expect(masterySnapshot(env.mastery)).toBe(masteryBefore);
          expect(JSON.stringify(env.learning.skills)).toBe(skillsBefore);
        }
        // 每 100 个事件：全局不变量
        if (events % 100 === 0) checkGlobal();
      }
      expect(events).toBeGreaterThanOrEqual(1000);
      checkGlobal();
      checkAttempts(env.coordinator.allAttempts());
      expect(rejected).toBeGreaterThan(20);
      expect(env.coordinator.commits().length).toBeGreaterThan(20);
      expect(env.coordinator.allAttempts().filter((attempt) => attempt.state === 'skipped' && attempt.skipReason === 'skipped').length).toBeGreaterThan(0);
      expect(env.coordinator.timeEvents().filter((event) => event.kind === 'task_expired').length).toBeGreaterThan(0);
      // 每次经编排器的结算都真的到了适配器；pay 步的证据数 = 结算里记下的提交数
      expect(env.log.settled).toHaveLength(settleCalls);
      expect(env.coordinator.allAttempts().filter((attempt) => attempt.stepKind === 'pay' && attempt.state === 'evidenced')).toHaveLength(payCommits);
      // 收尾：剩下的工单全部关闭，计时器归零，没有尝试停在中间态
      for (const taskId of [...live]) {
        env.coordinator.closeTask(taskId, 'scene_exit');
        await env.runtime.cancelTask(taskId);
      }
      env.coordinator.dispose();
      expect(env.coordinator.pendingTimerCount()).toBe(0);
      expect(env.coordinator.allAttempts().every((attempt) => attempt.state === 'evidenced' || attempt.state === 'skipped')).toBe(true);
    }
  });
});
