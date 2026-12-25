/**
 * 59 号方案（V1）M4：教育任务编排——绑定在服务工单某一步上的学习任务（纯 TS，零 DOM / 存储 / 网络依赖）。
 *
 * 方案 §6.1 / §6.2。这里只做「编排」：算法、内容和学习记录全部复用既有模块，一个都不重写，阈值一个都不改：
 * - 难度五维与自适应：core/difficulty.ts（recordAdaptiveAttempt / adaptiveLevelOf / STRUGGLE_TIME_SEC；PROMOTE_STREAK、
 *   PROMOTE_TIME_SEC 25/35 秒、STRUGGLE_TIME_SEC 60 秒、STRUGGLE_STREAK_LIMIT 2、家长 maxLevel 都是原值）；
 * - 学习记录：core/learning.ts（recordLearning / appendEvidence / hasEvidence，MAX_EVIDENCE=300 原值）、
 *   curriculumAllows / levelCapFor / levelOf（课程范围与「找零」的难度上限）；
 * - 出题：core/mathgen.ts（generateMathTask / validateMathTask）、core/tiers.ts（tierPool / tierLevel：某一档按家长课程范围出哪些模板、
 *   难度上下限——与 scenes/bakery.ts 散客订单同一条规则）、core/serviceWorkOrder.ts（generateBeautyWorkOrder：含 buildOrderPrompt /
 *   buildStepOptions）、core/scene/marketCommerce.ts（createRestockTask）、core/walkInOrders.ts（pickFreshOrder /
 *   appendOrderSignature：避开最近 3 张同签名订单，最多留 5 条）；
 * - 核验：core/service/serviceRuntime.ts 的 ServiceTaskRuntime——学习步骤「做对了」只认内核的 completeStep（verify 等非结算步骤）
 *   或 settleTask 的权威回执（pay 步骤）。本模块没有自己的「已核验」状态机：内核拒绝（不在进行中 / 顺序不对 / 旧令牌 / 未就绪），
 *   学习记录就一个字都不写。
 *
 * 生命周期（§6.1）：offered（题目已出示）→ attempted（开始作答）→ evidenced（内核核验通过，证据已记）；
 * skipped 是另一条终点：孩子主动跳过（记一次 skipped），或工单取消 / 过期 / 切图 / 结算时还没做（不记任何东西，
 * 与今天各场景取消工单不记学习记录一致）。提示级别 hintLevel 跟着尝试走（听力题：L1 不能要提示、L2 一次、L3 两次）。
 *
 * 证据 ID 由角色、任务、步骤、维度（= 学习模板）与真实尝试序号确定（learningEvidenceId）：刷新 / 重连 / 重复提交都落到同一个 ID，
 * 所以同一个学习事件到达十次只记一次——进程内按 ID 去重；english_listen 还把 ID 写进 learning.evidence（hasEvidence 跨刷新去重）；
 * 数学维度今天没有能如实描述它的 EvidenceActivityId（见 LEARNING_PROFILES 注释），靠内核「一步只记一次、结算只结一次」的状态去重。
 *
 * 时间事件（§6.2）：只在实际状态变化时发出一次，带稳定 ID、作用域、服务端时刻 / 可见时刻、内核令牌版本与来源：
 * 任务过期（服务端时钟，sweep 时核对 expiresAtServerMs）、工单被内核收走（切图 / 场景直接结算或取消）、
 * 一步耗时超过 STRUGGLE_TIME_SEC（可见时钟上的计时器，切图 dispose 时撤掉）。
 */
import type { CurrentLookSnapshot } from '../../../../shared/actor/appearance';
import { BEAUTY_ROLE_IDS, type BeautyRoleId } from '../../../../shared/actor/appearance';
import type { AdaptiveAttempt, AdaptiveLevel, AdaptiveUpdateResult, DifficultyDimension, MasteryState } from '../education/difficulty';
import { DIFFICULTY_DIMENSIONS, STRUGGLE_TIME_SEC, adaptiveLevelOf, recordAdaptiveAttempt } from '../education/difficulty';
import type { CommittedDomainEvent, DomainEventBus } from '../domainEvents';
import { domainEvents } from '../domainEvents';
import type { EvidenceActivityId, LearningRecord, MathTask, MathTemplateId, Outcome, SettingsRecord } from '../types';
import { appendEvidence, curriculumAllows, hasEvidence, levelCapFor, levelOf, recordLearning } from '../education/learning';
import { generateMathTask, validateMathTask, type MathContext } from '../education/mathgen';
import { generateBeautyWorkOrder, type GeneratedBeautyOrder } from './serviceWorkOrder';
import { createRestockTask, type SupermarketRestockTask } from '../scene/supermarket/marketCommerce';
import { appendOrderSignature, pickFreshOrder, RECENT_ORDER_AVOID } from './walkInOrders';
import { tierLevel, tierPool } from '../education/tiers';
import { Rng, hashSeed } from '../rng';
import type { SettlementReceipt, ServiceStepKind } from './contracts';
import type { ActiveServiceTaskRecord, ServiceTaskRuntime, TaskGuardOptions } from './serviceRuntime';
import type { ScheduledTimerHandle } from './serviceClocks';

// ───────────────────── 学习模板（= core/difficulty.ts 的难度维度）与提示策略 ─────────────────────

export function isLearningDimension(value: unknown): value is DifficultyDimension {
  return typeof value === 'string' && (DIFFICULTY_DIMENSIONS as readonly string[]).includes(value);
}

/** 提示由什么触发：explicit = 孩子主动点提示（答错不自动给提示，只记错）；wrong-answer = 答错即提示（difficulty.ts：答错自动提示计入 hintsUsed） */
export type HintTrigger = 'explicit' | 'wrong-answer';
/** 每一级提示解锁什么：en / zh = 听力题的英文 / 中文题干；visual = 收银的图示提示（凑十 / 数点点）；answer = 老板直接给出答案（兜底） */
export type HintStage = 'en' | 'zh' | 'visual' | 'answer';

/**
 * 某个维度某一档的提示策略。数值全部取自现有场景：
 * - english_listen（scenes/hairSalon.ts openStationWorkPicker）：L1 英文 + 中文都看得见、没有提示按钮；L2 看得见英文，一次提示看中文；
 *   L3 先听，第一次提示看英文、第二次看中文；答错只记 wrongCount，不自动提示；
 * - math_checkout / math_shop（activities/checkoutCounter.ts checkTotalAnswer 等）：每答错一次升一级图示并计一次提示，
 *   第三次答错老板给出答案（usedFinalFallback）；
 * - math_restock / mini_games（activities/petPlay.ts、sharing.ts、sorting.ts…）：答错即提示（hintsUsed = retries），没有兜底答案一级；
 *   超市补货今天不报答错次数，所以仍是「独立完成」——场景报了才计。
 */
export interface HintPolicy {
  readonly dimension: DifficultyDimension;
  readonly level: AdaptiveLevel;
  readonly trigger: HintTrigger;
  /** 主动提示最多几次（只有 explicit 才有；wrong-answer 的提示次数由答错次数决定） */
  readonly maxHints: number;
  /** 一开始就能看到题干文字 / 中文（听力题才有区别；数学题干总是看得见） */
  readonly initialTextVisible: boolean;
  readonly initialZhVisible: boolean;
  /** 第 n 次提示解锁的东西 */
  readonly stages: readonly HintStage[];
  /** 答错第几次给出兜底答案；null = 没有兜底 */
  readonly fallbackAtWrongCount: number | null;
}

const LISTEN_STAGES: Readonly<Record<1 | 2 | 3, Pick<HintPolicy, 'maxHints' | 'initialTextVisible' | 'initialZhVisible' | 'stages'>>> = {
  1: { maxHints: 0, initialTextVisible: true, initialZhVisible: true, stages: [] },
  2: { maxHints: 1, initialTextVisible: true, initialZhVisible: false, stages: ['zh'] },
  3: { maxHints: 2, initialTextVisible: false, initialZhVisible: false, stages: ['en', 'zh'] },
};

/** 收银台三次答错的三级提示（activities/checkoutCounter.ts：凑十小秘诀 → 数点点 → 老板帮忙） */
const CHECKOUT_WRONG_ANSWER_STAGES: readonly HintStage[] = ['visual', 'visual', 'answer'];
const CHECKOUT_FALLBACK_AT_WRONG_COUNT = 3;

function listenPolicy(level: AdaptiveLevel): HintPolicy {
  return { dimension: 'english_listen', level, trigger: 'explicit', fallbackAtWrongCount: null, ...LISTEN_STAGES[level] };
}

function checkoutPolicy(dimension: 'math_checkout' | 'math_shop', level: AdaptiveLevel): HintPolicy {
  return {
    dimension,
    level,
    trigger: 'wrong-answer',
    maxHints: 0,
    initialTextVisible: true,
    initialZhVisible: true,
    stages: CHECKOUT_WRONG_ANSWER_STAGES,
    fallbackAtWrongCount: CHECKOUT_FALLBACK_AT_WRONG_COUNT,
  };
}

function retryPolicy(dimension: 'math_restock' | 'mini_games', level: AdaptiveLevel): HintPolicy {
  return { dimension, level, trigger: 'wrong-answer', maxHints: 0, initialTextVisible: true, initialZhVisible: true, stages: [], fallbackAtWrongCount: null };
}

/** 某个维度某一档的提示策略（纯数据，每次返回新对象） */
export function hintPolicyFor(dimension: DifficultyDimension, level: AdaptiveLevel): HintPolicy {
  switch (dimension) {
    case 'english_listen':
      return listenPolicy(level);
    case 'math_checkout':
    case 'math_shop':
      return checkoutPolicy(dimension, level);
    case 'math_restock':
    case 'mini_games':
      return retryPolicy(dimension, level);
  }
}

/**
 * 学习模板：每个维度记到 learning.skills 的技能 id、写结构化证据用的活动种类。
 * - 技能 id 沿用场景今天用的那一个，前缀决定家长中心怎么汇总（scenes/parent.ts sumOf：en. / math.）：
 *   收银类结账 math.change（rules.ts 自主收银、checkoutCounter 离线收银打工都记它）、超市补货 math_add（scenes/supermarket.ts 离线发薪）、
 *   美容院听力 en.service（今天美容院只记难度不记技能，这里补上，前缀 en. 让它算进英语）；
 * - 结构化证据（learning.evidence）的活动种类只能用现有 EvidenceActivityId（shared/save/save-schema.ts 的枚举，多一个值云端存档会被整段拒绝）：
 *   english_listen 的一步就是「一道听选题」，用 'english'；三个数学维度在现有枚举里没有能如实描述收银 / 补货的种类
 *   （clock / plates 各自绑定钟面题、盘子数学），所以不写结构化证据，只记技能统计与自适应难度——与今天收银台的做法一致。
 */
export interface LearningProfile {
  readonly dimension: DifficultyDimension;
  readonly skillIds: readonly string[];
  readonly evidenceActivityId: EvidenceActivityId | null;
  readonly generatable: boolean;
}

export const LEARNING_PROFILES: Readonly<Record<DifficultyDimension, LearningProfile>> = {
  english_listen: { dimension: 'english_listen', skillIds: ['en.service'], evidenceActivityId: 'english', generatable: true },
  math_checkout: { dimension: 'math_checkout', skillIds: ['math.change'], evidenceActivityId: null, generatable: true },
  math_shop: { dimension: 'math_shop', skillIds: ['math.change'], evidenceActivityId: null, generatable: true },
  math_restock: { dimension: 'math_restock', skillIds: ['math.add'], evidenceActivityId: null, generatable: true },
  mini_games: { dimension: 'mini_games', skillIds: [], evidenceActivityId: null, generatable: false },
};

/** 绑在服务工单上的四个学习维度（§6.1 表；mini_games 是小屋的小游戏，不绑工单） */
export const SERVICE_LEARNING_DIMENSIONS: readonly DifficultyDimension[] = ['english_listen', 'math_checkout', 'math_shop', 'math_restock'];

// ───────────────────── 证据 ID ─────────────────────

/** learning.evidence 的 instanceId 规则（shared/save/save-schema.ts ID_RE）：只允许字母数字下划线连字符，最多 64 个字符 */
const EVIDENCE_ID_MAX_LENGTH = 64;
const EVIDENCE_ID_PART = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '_') || 'x';

/**
 * 学习证据 ID（§6.1）：由角色、任务、步骤、维度与真实尝试序号组成。同一组输入永远得到同一个 ID——刷新、重连、重复播放
 * 都落到同一条证据上。各段都合法且总长不超过 64 时直接可读（家长报告里能看出是哪一单哪一步）；
 * 任务号很长（服务端 UUID）时改用稳定哈希（两段不同盐的 FNV-1a，拼起来 64 位），做法与 walkInOrders.orderSignature 相同。
 */
export function learningEvidenceId(input: {
  readonly characterId: string;
  readonly taskId: string;
  readonly stepId: string;
  readonly dimension: DifficultyDimension;
  readonly attemptNo: number;
}): string {
  const readable = ['edu', input.dimension, input.characterId, input.taskId, input.stepId, String(input.attemptNo)].map(EVIDENCE_ID_PART).join('_');
  if (readable.length <= EVIDENCE_ID_MAX_LENGTH) return readable;
  const key = `${input.dimension}|${input.characterId}|${input.taskId}|${input.stepId}|${input.attemptNo}`;
  const digest = `${hashSeed(`${key}|#1`).toString(36)}${hashSeed(`${key}|#2`).toString(36)}`;
  return ['edu', input.dimension, digest, String(input.attemptNo)].map(EVIDENCE_ID_PART).join('_');
}

// ───────────────────── 出题（按种子） ─────────────────────

/** 出题要的真实业务上下文：听力题要岗位 / 顾客 / 顾客当前外观；数学题可以带订单里的商品名与单价；补货带货架现有库存 */
export type LearningTaskContext =
  | { readonly kind: 'salon'; readonly role: BeautyRoleId; readonly npcId: string; readonly currentLook: CurrentLookSnapshot; readonly mathLevel?: 1 | 2 | 3 }
  | { readonly kind: 'math'; readonly templateId?: MathTemplateId; readonly items?: MathContext }
  | { readonly kind: 'restock'; readonly shelfStocks?: Readonly<Record<string, number>> };

export type LearningTaskPayload =
  | { readonly kind: 'salon'; readonly order: GeneratedBeautyOrder }
  | { readonly kind: 'math'; readonly task: MathTask }
  | { readonly kind: 'restock'; readonly task: SupermarketRestockTask };

/** 生成出来的一道学习任务：维度、档位、种子、去重签名、练到的题目 id 与题目本身 */
export interface GeneratedLearningTask {
  readonly dimension: DifficultyDimension;
  /** 自适应档位 1–3（数学习题内部的 level 是 0–2，在 payload.task.level） */
  readonly level: AdaptiveLevel;
  readonly seed: string;
  readonly signature: string;
  readonly questionIds: readonly string[];
  readonly payload: LearningTaskPayload;
}

export interface GenerateLearningTaskOptions {
  readonly dimension: DifficultyDimension;
  readonly level: AdaptiveLevel;
  readonly seed: string;
  readonly curriculum?: SettingsRecord['curriculum'];
  /** 学习记录（读它各数学模板的旧版等级 learning.levels，与 scenes/bakery.ts levelFor 同一条链）；省略 = 全部从 0 起 */
  readonly learning?: LearningRecord;
  /** 最近做过的订单签名（pickFreshOrder 避开最近 3 条）；只有听力订单用它 */
  readonly recentSignatures?: readonly string[];
}

const NO_LEARNING_RECORD: LearningRecord = { characterId: '', skills: {}, levels: {}, streaks: {}, recent: [] };

/** 美容院订单签名：岗位、档位、每一步的服务与英文点单句——同一签名 = 同一种订单（顾客是谁不算） */
export function salonOrderSignature(order: GeneratedBeautyOrder): string {
  return `salon|${order.role}|${order.level}|${order.steps.map((step) => step.service.id).join('>')}|${order.promptEn}`;
}

function restockSignature(task: SupermarketRestockTask): string {
  return `restock|${task.difficulty}|${task.lines.map((line) => `${line.skuId}:${line.currentShelf}:${line.neededQty}`).join(',')}`;
}

function mathSignature(task: MathTask): string {
  return `${task.templateId}|${task.level}|${task.question}|${JSON.stringify(task.hint)}`;
}

/** 按权重抽一个模板（与 scenes/bakery.ts walkInCandidate 的抽法相同：权重总和里滚一次） */
function pickWeightedTemplate(pool: ReadonlyArray<readonly [MathTemplateId, number]>, rng: Rng): MathTemplateId {
  const total = pool.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = rng.next() * total;
  let picked: MathTemplateId = pool[0][0];
  for (const [id, weight] of pool) {
    roll -= weight;
    if (roll <= 0) {
      picked = id;
      break;
    }
  }
  return picked;
}

/**
 * 按种子生成一道学习任务（同一种子、同一上下文 → 同一道题；刷新后重进店还是这一道）：
 * - english_listen：generateBeautyWorkOrder 出 RECENT_ORDER_AVOID + 1 个候选，pickFreshOrder 取第一个不与最近 3 张同签名的；
 * - math_checkout / math_shop：模板来自 tierPool（这一档 + 家长课程范围），难度 = tierLevel(档位, 模板, 旧版等级，上限 levelCapFor)，
 *   课程范围不允许的模板直接拒绝（课程可解）；生成后用 validateMathTask 自检，不合法就抛错，绝不放出非法题；
 * - math_restock：createRestockTask，任务号由种子派生（不用 makeId 的随机号）。
 */
export function generateSeededLearningTask(options: GenerateLearningTaskOptions, context: LearningTaskContext): GeneratedLearningTask {
  const { dimension, level, seed } = options;
  const curriculum = options.curriculum ?? 'both';
  if (context.kind !== profileKindOf(dimension)) {
    throw new Error(`Learning task for "${dimension}" needs a "${profileKindOf(dimension)}" context, got "${context.kind}"`);
  }
  if (context.kind === 'salon') {
    const candidates = Array.from({ length: RECENT_ORDER_AVOID + 1 }, (_, i) =>
      generateBeautyWorkOrder({
        role: context.role,
        level,
        npcId: context.npcId,
        currentLook: context.currentLook,
        seed: `${seed}:${i}`,
        ...(context.mathLevel !== undefined ? { mathLevel: context.mathLevel } : {}),
      }),
    );
    const order = pickFreshOrder(candidates, options.recentSignatures ?? [], salonOrderSignature);
    return {
      dimension,
      level,
      seed,
      signature: salonOrderSignature(order),
      questionIds: order.steps.map((step) => step.service.id),
      payload: { kind: 'salon', order },
    };
  }
  if (context.kind === 'math') {
    const pool = tierPool(level, curriculum);
    const templateId = context.templateId ?? pickWeightedTemplate(pool, new Rng(`${seed}:template`));
    if (!curriculumAllows(curriculum, templateId)) {
      throw new Error(`Math template "${templateId}" is outside the parent curriculum "${curriculum}"`);
    }
    const legacyLevel = levelOf(options.learning ?? NO_LEARNING_RECORD, `math.${templateId}`, levelCapFor(curriculum, templateId));
    const mathLevel = tierLevel(level, templateId, legacyLevel);
    const task = generateMathTask(templateId, new Rng(seed), mathLevel, context.items ?? {});
    const problems = validateMathTask(task);
    if (problems.length > 0) throw new Error(`Generated math task is invalid (${templateId} L${mathLevel}, seed "${seed}"): ${problems.join('; ')}`);
    return { dimension, level, seed, signature: mathSignature(task), questionIds: [templateId], payload: { kind: 'math', task } };
  }
  const task = createRestockTask(level, new Rng(seed), context.shelfStocks ?? {}, `restock_${hashSeed(seed).toString(36)}`);
  return { dimension, level, seed, signature: restockSignature(task), questionIds: task.lines.map((line) => line.skuId), payload: { kind: 'restock', task } };
}

function profileKindOf(dimension: DifficultyDimension): LearningTaskContext['kind'] {
  switch (dimension) {
    case 'english_listen':
      return 'salon';
    case 'math_checkout':
    case 'math_shop':
      return 'math';
    case 'math_restock':
      return 'restock';
    case 'mini_games':
      throw new Error('Dimension "mini_games" is played in the home mini games and has no service-bound task generator');
  }
}

export interface SeededLearningTasksOptions {
  /** 固定哪一档；省略 = 由种子在 1–3 档间轮换（真实游玩时档位是 adaptiveLevelOf） */
  readonly level?: AdaptiveLevel;
  /** 只出这一个数学模板（数学维度用）；省略 = tierPool 抽 */
  readonly templateId?: MathTemplateId;
  readonly curriculum?: SettingsRecord['curriculum'];
  readonly learning?: LearningRecord;
  /** 听力订单的顾客与当前外观 */
  readonly salon?: { readonly npcId: string; readonly currentLook: CurrentLookSnapshot };
  readonly shelfStocks?: Readonly<Record<string, number>>;
}

export interface SeededLearningTasks {
  readonly tasks: readonly GeneratedLearningTask[];
  /** 重抽上限内再没抽到新签名（模板参数空间本来就不大：一星档的 share 只有 2–3 只小猫 × 1–3 颗 = 6 种），凑不满 count 就停 */
  readonly exhausted: boolean;
  readonly attempts: number;
}

/** 重抽上限：每个名额最多试 20 次，再加 100 次兜底；超过就认定这个模板凑不出更多不重复的题 */
const SEEDED_TASK_REROLL_FACTOR = 20;
const SEEDED_TASK_REROLL_BASE = 100;

/**
 * 从一个种子出 count 道互不重复的学习任务（§10 U59-06「每适用模板固定 seed ≥100 组」）。第 i 道题的种子是 `${seed}:${dimension}[:template]:${i}`，
 * 签名重复就跳过它试下一个种子。小模板（share / mul / time 低档…）参数空间不足 100 种时凑不满，exhausted = true，
 * 返回的是它能出的全部不重复题目——这是既有生成器的参数空间，不是编排层能改的。
 */
export function seededLearningTasks(seed: string, dimension: DifficultyDimension, count: number, options: SeededLearningTasksOptions = {}): SeededLearningTasks {
  if (!LEARNING_PROFILES[dimension].generatable) throw new Error(`Dimension "${dimension}" has no service-bound task generator`);
  const seen = new Set<string>();
  const tasks: GeneratedLearningTask[] = [];
  let attempts = 0;
  const bound = count * SEEDED_TASK_REROLL_FACTOR + SEEDED_TASK_REROLL_BASE;
  for (let i = 0; tasks.length < count && i < bound; i += 1) {
    attempts += 1;
    const derived = `${seed}:${dimension}${options.templateId !== undefined ? `:${options.templateId}` : ''}:${i}`;
    const chooser = new Rng(`${derived}:choose`);
    const level = options.level ?? (chooser.int(1, 3) as AdaptiveLevel);
    const context: LearningTaskContext =
      dimension === 'english_listen'
        ? { kind: 'salon', role: chooser.pick(BEAUTY_ROLE_IDS), npcId: options.salon?.npcId ?? 'npc_seed', currentLook: options.salon?.currentLook ?? {} }
        : dimension === 'math_restock'
          ? { kind: 'restock', ...(options.shelfStocks !== undefined ? { shelfStocks: options.shelfStocks } : {}) }
          : { kind: 'math', ...(options.templateId !== undefined ? { templateId: options.templateId } : {}) };
    const generated = generateSeededLearningTask(
      { dimension, level, seed: derived, curriculum: options.curriculum, learning: options.learning, recentSignatures: [] },
      context,
    );
    if (seen.has(generated.signature)) continue;
    seen.add(generated.signature);
    tasks.push(generated);
  }
  return { tasks, exhausted: tasks.length < count, attempts };
}

// ───────────────────── 尝试（attempt）与时间事件 ─────────────────────

export type LearningAttemptState = 'offered' | 'attempted' | 'evidenced' | 'skipped';
/** skipped 的原因：skipped = 孩子主动跳过（记一次 skipped）；其余都是工单层面的关闭，不记学习记录 */
export type LearningSkipReason = 'skipped' | 'cancelled' | 'expired' | 'scene_exit' | 'takeover' | 'settled' | 'task_gone' | 'completed_before_offer';

export interface LearningAttempt {
  readonly attemptId: string;
  readonly evidenceId: string;
  readonly characterId: string;
  readonly taskId: string;
  readonly venueId: string;
  readonly serviceId: string;
  readonly stepId: string;
  readonly stepKind: ServiceStepKind;
  /** 这一步的核验器（内核 verificationId）：非结算步骤走 completeStep，pay 走 settleTask */
  readonly verificationId: string;
  /** = 步骤的 evidenceSpecId：这一步真实记录的难度维度 */
  readonly dimension: DifficultyDimension;
  /** 出题时的自适应档位（adaptiveLevelOf，已含家长 maxLevel） */
  readonly level: AdaptiveLevel;
  readonly attemptNo: number;
  readonly offeredAtVisibleMs: number;
  /** 写进 learning.recent 的标签：「业务名·步骤名」（存档里最多 64 个字符） */
  readonly label: string;
  state: LearningAttemptState;
  hintLevel: number;
  hintsUsed: number;
  wrongCount: number;
  usedFinalFallback: boolean;
  attemptedAtVisibleMs?: number;
  skipReason?: LearningSkipReason;
  /** evidenced 但没有新写记录：这条证据之前已经记过（刷新 / 重连回来） */
  deduped?: boolean;
  /** 这一步生成出来的题目 id（服务 id / 数学模板 id / 补货 SKU），写进证据的 questionIds */
  questionIds: string[];
  taskSignature?: string;
}

export type LearningTimeEventKind = 'task_expired' | 'task_closed' | 'step_struggle_time';

/** 业务定时事件（§6.2）：稳定 ID、作用域、实际时间、内核令牌版本、来源；过期的工单 / 被收走的工单关闭后不再跟踪，所以每个只发一次 */
export interface LearningTimeEvent {
  readonly eventId: string;
  readonly kind: LearningTimeEventKind;
  readonly scope: 'task' | 'step';
  readonly taskId: string;
  readonly stepId?: string;
  readonly venueId: string;
  readonly reason?: LearningSkipReason;
  readonly atServerMs: number;
  readonly atVisibleMs: number;
  /** 发出时内核里这张工单的令牌版本；工单已经不在内核里 = null */
  readonly taskToken: number | null;
  readonly source: 'serverClock' | 'visibleClock' | 'kernel';
}

export type LearningTimeEventListener = (event: LearningTimeEvent) => void;

export interface HintResult {
  readonly ok: boolean;
  readonly reason: 'not-allowed' | 'exhausted' | null;
  readonly hintLevel: number;
  readonly unlocked: HintStage | null;
}

export interface WrongAnswerResult {
  readonly wrongCount: number;
  readonly hintsUsed: number;
  readonly usedFinalFallback: boolean;
  /** 这次答错自动升到的提示级（wrong-answer 策略才有） */
  readonly stage: HintStage | null;
}

export interface LearningVisibility {
  readonly textVisible: boolean;
  readonly zhVisible: boolean;
}

export interface LearningCommitResult {
  readonly committed: boolean;
  /** 同一个学习事件之前已经记过（本进程或刷新前）：不再记证据、不再升难度、不再发事件 */
  readonly duplicate: boolean;
  readonly evidenceId: string;
  readonly attemptId: string;
  readonly dimension: DifficultyDimension;
  readonly outcome: Outcome;
  readonly adaptive: AdaptiveUpdateResult | null;
  readonly event: CommittedDomainEvent | null;
}

export interface LearningSettlement {
  readonly receipt: SettlementReceipt;
  readonly commits: readonly LearningCommitResult[];
  /** 结算步骤带学习证据、却从没 offer 过（场景没走编排器）：列出来让调用方看见，不补记 */
  readonly untrackedStepIds: readonly string[];
  /** 这张工单之前已经由本编排器结算过：原样返回上一次的结果，不再碰内核 */
  readonly duplicate: boolean;
}

/** 这次的尝试算什么结果（与 rules.ts checkoutWork 同一条规则：没跳过时，独立且没用兜底、没用提示才算独立） */
export function outcomeOfAttempt(attempt: Pick<LearningAttempt, 'hintsUsed' | 'usedFinalFallback' | 'wrongCount'>): Outcome {
  return attempt.wrongCount === 0 && attempt.hintsUsed === 0 && !attempt.usedFinalFallback ? 'independent' : 'hinted';
}

const attemptKeyOf = (taskId: string, stepId: string): string => `${taskId}::${stepId}`;

// ───────────────────── 编排器 ─────────────────────

export interface LearningTaskOrchestratorDeps {
  readonly characterId: string;
  /** 工单内核：学习步骤的核验与结算只认它 */
  readonly runtime: ServiceTaskRuntime;
  /** 这位角色的学习记录（save.learning）：记证据 / 技能统计时直接写它，与 rules.ts 相同；调用方负责随后存档 */
  readonly learning: LearningRecord;
  /** 自适应难度（save.progress.mastery）：recordAdaptiveAttempt 的结果原位写回 */
  readonly mastery: MasteryState;
  readonly curriculum?: SettingsRecord['curriculum'];
  /**
   * 最近做过的订单签名（save.progress.recentOrderSignatures）：听力订单出题时避开最近 3 张；订单核验通过后由 recentOrderSignatures()
   * 给出追加了新签名的新表（最多 5 条），调用方负责存回去
   */
  readonly recentOrderSignatures?: readonly string[];
  /** 领域事件总线（只要能 publish）；默认是游戏里那一条，测试可以注入自己的 */
  readonly domainEventBus?: Pick<DomainEventBus, 'publish'>;
}

export class LearningTaskOrchestrator {
  readonly characterId: string;
  private readonly runtime: ServiceTaskRuntime;
  private readonly learning: LearningRecord;
  private readonly mastery: MasteryState;
  private readonly curriculum: SettingsRecord['curriculum'];
  private readonly bus: Pick<DomainEventBus, 'publish'>;

  private readonly attempts = new Map<string, LearningAttempt>();
  private readonly committed = new Set<string>();
  private readonly commitHistory: LearningCommitResult[] = [];
  private readonly settlements = new Map<string, LearningSettlement>();
  /** 本编排器正在跟着的工单 → 场所（sweep 只看这些，不做全世界扫描） */
  private readonly trackedTasks = new Map<string, string>();
  private readonly struggleTimers = new Map<string, ScheduledTimerHandle>();
  private readonly timeEventLog: LearningTimeEvent[] = [];
  private readonly timeListeners = new Set<LearningTimeEventListener>();
  private recentSignatures: readonly string[];
  private disposed = false;

  constructor(deps: LearningTaskOrchestratorDeps) {
    this.characterId = deps.characterId;
    this.runtime = deps.runtime;
    this.learning = deps.learning;
    this.mastery = deps.mastery;
    this.curriculum = deps.curriculum ?? 'both';
    this.bus = deps.domainEventBus ?? domainEvents;
    this.recentSignatures = [...(deps.recentOrderSignatures ?? [])];
  }

  // ── 出示 ──

  /**
   * 出示一张工单上的学习任务：每个带 evidenceSpecId 的步骤一个尝试（§6.1 issued → prompt）。幂等：再次出示返回同一批。
   * 守卫：工单必须还在内核里且没过服务端截止时刻（已过期的操作不重新激活）；
   * 内核里已经完成的步骤（进店水合回来的）不再出示新尝试：证据已经记过就标成 evidenced（不重记），没有就按「出示前已完成」关掉、不补记。
   */
  offer(taskId: string): readonly LearningAttempt[] {
    this.assertNotDisposed();
    const record = this.requireKernelTask(taskId);
    if (this.runtime.serverClock.isTaskExpired(record.expiresAtServerMs)) {
      throw new Error(`Task "${taskId}" has expired on server wall clock; its learning steps are not re-offered`);
    }
    this.trackedTasks.set(taskId, record.venueId);
    const out: LearningAttempt[] = [];
    for (const step of record.service.steps) {
      if (step.evidenceSpecId === undefined || !isLearningDimension(step.evidenceSpecId)) continue;
      const key = attemptKeyOf(taskId, step.stepId);
      const existing = this.attempts.get(key);
      if (existing && (existing.state === 'offered' || existing.state === 'attempted' || existing.state === 'evidenced')) {
        out.push(existing);
        continue;
      }
      const attemptNo = (existing?.attemptNo ?? 0) + 1;
      const completedBeforeOffer = record.completedStepIds.includes(step.stepId);
      const evidenceId = learningEvidenceId({ characterId: this.characterId, taskId, stepId: step.stepId, dimension: step.evidenceSpecId, attemptNo });
      const attempt: LearningAttempt = {
        attemptId: key,
        evidenceId,
        characterId: this.characterId,
        taskId,
        venueId: record.venueId,
        serviceId: record.serviceId,
        stepId: step.stepId,
        stepKind: step.kind,
        verificationId: step.verificationId,
        dimension: step.evidenceSpecId,
        level: adaptiveLevelOf(this.mastery, step.evidenceSpecId),
        attemptNo,
        offeredAtVisibleMs: this.runtime.visibleClock.elapsedMs(),
        label: `${record.service.nameZh}·${step.labelZh}`.slice(0, 64),
        state: 'offered',
        hintLevel: 0,
        hintsUsed: 0,
        wrongCount: 0,
        usedFinalFallback: false,
        questionIds: [],
      };
      if (completedBeforeOffer) {
        attempt.state = 'skipped';
        attempt.skipReason = 'completed_before_offer';
        if (LEARNING_PROFILES[attempt.dimension].evidenceActivityId !== null && hasEvidence(this.learning, evidenceId)) {
          // 刷新 / 重连回来：这一步上一次已经核验并记过证据（同一个 ID），不再记
          attempt.state = 'evidenced';
          attempt.skipReason = undefined;
          attempt.deduped = true;
          this.committed.add(evidenceId);
        }
      }
      this.attempts.set(key, attempt);
      out.push(attempt);
    }
    return out;
  }

  attemptOf(taskId: string, stepId: string): LearningAttempt | undefined {
    return this.attempts.get(attemptKeyOf(taskId, stepId));
  }

  attemptsOf(taskId: string): readonly LearningAttempt[] {
    return [...this.attempts.values()].filter((attempt) => attempt.taskId === taskId);
  }

  allAttempts(): readonly LearningAttempt[] {
    return [...this.attempts.values()];
  }

  /** 本编排器记过的学习提交（按提交顺序） */
  commits(): readonly LearningCommitResult[] {
    return this.commitHistory;
  }

  recentOrderSignatures(): readonly string[] {
    return this.recentSignatures;
  }

  curriculumId(): SettingsRecord['curriculum'] {
    return this.curriculum;
  }

  // ── 作答 ──

  /** 开始作答（§6.1 prompt → attempt）：offered → attempted，从这一刻起在可见时钟上计时；已开始 / 已核验的原样返回，不重新计时 */
  startAttempt(taskId: string, stepId: string): LearningAttempt {
    const attempt = this.requireAttempt(taskId, stepId);
    this.assertNotDisposed();
    if (attempt.state === 'skipped') throw new Error(`Learning attempt "${attempt.attemptId}" was closed (${attempt.skipReason})`);
    if (attempt.state === 'offered') this.beginAttempt(attempt);
    return attempt;
  }

  /** 主动要一次提示：只有听力题有提示按钮（L1 不能要、L2 一次、L3 两次）；要不到返回原因，不改变任何计数 */
  requestHint(taskId: string, stepId: string): HintResult {
    const attempt = this.requireAttempt(taskId, stepId);
    this.assertOpen(attempt);
    const policy = hintPolicyFor(attempt.dimension, attempt.level);
    if (policy.trigger !== 'explicit' || policy.maxHints === 0) return { ok: false, reason: 'not-allowed', hintLevel: attempt.hintLevel, unlocked: null };
    if (attempt.hintLevel >= policy.maxHints) return { ok: false, reason: 'exhausted', hintLevel: attempt.hintLevel, unlocked: null };
    this.ensureAttempted(attempt);
    attempt.hintLevel += 1;
    attempt.hintsUsed += 1;
    return { ok: true, reason: null, hintLevel: attempt.hintLevel, unlocked: policy.stages[attempt.hintLevel - 1] ?? null };
  }

  /**
   * 答错一次：wrongCount +1。按维度策略，答错即提示的（收银 / 补货 / 小游戏）再计一次 hintsUsed 并升一级图示，
   * 收银第三次答错给出兜底答案（usedFinalFallback）；听力题答错不自动提示（L3 零答案泄漏）。
   */
  recordWrongAnswer(taskId: string, stepId: string): WrongAnswerResult {
    const attempt = this.requireAttempt(taskId, stepId);
    this.assertOpen(attempt);
    const policy = hintPolicyFor(attempt.dimension, attempt.level);
    this.ensureAttempted(attempt);
    attempt.wrongCount += 1;
    let stage: HintStage | null = null;
    if (policy.trigger === 'wrong-answer') {
      attempt.hintsUsed += 1;
      stage = policy.stages[attempt.wrongCount - 1] ?? null;
      if (policy.fallbackAtWrongCount !== null && attempt.wrongCount === policy.fallbackAtWrongCount) attempt.usedFinalFallback = true;
    }
    return { wrongCount: attempt.wrongCount, hintsUsed: attempt.hintsUsed, usedFinalFallback: attempt.usedFinalFallback, stage };
  }

  /** 此刻题干英文 / 中文看不看得见（与 scenes/hairSalon.ts drawPicker 的 showEn / showZh 同一条规则） */
  visibilityFor(taskId: string, stepId: string): LearningVisibility {
    const attempt = this.requireAttempt(taskId, stepId);
    const policy = hintPolicyFor(attempt.dimension, attempt.level);
    const unlocked = policy.stages.slice(0, attempt.hintLevel);
    return { textVisible: policy.initialTextVisible || unlocked.includes('en'), zhVisible: policy.initialZhVisible || unlocked.includes('zh') };
  }

  /**
   * 为一个尝试出题（按证据 ID 派生的种子：同一个尝试出几次都是同一道题，刷新后新编排器拿同一份最近签名表重出也是这一道）；
   * 把题目 id 与签名记到尝试上。签名在这张订单核验通过后才追加进最近签名表（与 scenes/bakery.ts 散客订单在完成时
   * appendOrderSignature 相同：避开的是最近「做过」的 3 张，不是刚出示的这张）。
   * 上下文由场景给：听力题的岗位 / 顾客 / 当前外观、数学题的商品与单价、补货的货架库存。
   */
  generateLearningTask(attempt: LearningAttempt, context: LearningTaskContext): GeneratedLearningTask {
    this.assertNotDisposed();
    if (attempt.state === 'skipped' || attempt.state === 'evidenced') {
      throw new Error(`Learning attempt "${attempt.attemptId}" is ${attempt.state}; generate for an open attempt`);
    }
    const generated = generateSeededLearningTask(
      { dimension: attempt.dimension, level: attempt.level, seed: attempt.evidenceId, curriculum: this.curriculum, learning: this.learning, recentSignatures: this.recentSignatures },
      context.kind === 'salon' && context.mathLevel === undefined
        ? { ...context, mathLevel: adaptiveLevelOf(this.mastery, 'math_checkout') }
        : context,
    );
    attempt.questionIds = [...generated.questionIds];
    attempt.taskSignature = generated.signature;
    return generated;
  }

  // ── 核验（只认内核） ──

  /**
   * 非结算步骤做完（§6.1 verified → committed evidence）：先让内核记这一步（completeStep：不在进行中 / 顺序不对 / 旧令牌都由它拒绝，
   * 拒绝就不写任何学习记录），再把这次尝试记成证据。同一步重复提交：内核幂等、这里返回 duplicate。
   */
  completeLearningStep(taskId: string, stepId: string, opts?: TaskGuardOptions): LearningCommitResult {
    this.assertNotDisposed();
    const attempt = this.requireAttempt(taskId, stepId);
    if (attempt.state === 'evidenced') return this.duplicateOf(attempt);
    if (attempt.state === 'skipped') {
      throw new Error(`Learning attempt "${attempt.attemptId}" was closed (${attempt.skipReason}); offer the task again to start a new attempt`);
    }
    const record = this.requireKernelTask(taskId);
    const step = record.service.steps.find((s) => s.stepId === stepId);
    if (!step) throw new Error(`Step "${stepId}" is not part of service "${record.serviceId}"`);
    if (step.kind === 'pay') {
      throw new Error(`Step "${stepId}" is the settlement itself; its learning evidence is committed by settleLearningTask, not by completeStep`);
    }
    if (record.completedStepIds.includes(stepId)) {
      throw new Error(`Step "${stepId}" was already completed in the kernel before this attempt was tracked; no learning record is made for it`);
    }
    // 先让内核核验；被拒绝时尝试一个字都不动（没开始过的尝试不会因为一次跳步被标成开始作答）
    this.runtime.completeStep(taskId, stepId, opts);
    // 没开始过就一点做对的：从现在算起，耗时按最少 1 秒
    this.ensureAttempted(attempt);
    return this.commitVerified(attempt, record.commandId);
  }

  /**
   * 结算（§5.1 settling / settled 行）：内核 settleTask 只能从 ready 结、先查过期、带稳定 commandId 交给适配器；适配器失败内核回到 ready，
   * 这里什么都不记。拿到权威回执后，pay 步骤带的学习证据（收银数学）才记。重复调用：本编排器结算过的原样返回上一次结果。
   */
  async settleLearningTask(taskId: string, payload?: Readonly<Record<string, unknown>>, opts?: TaskGuardOptions): Promise<LearningSettlement> {
    this.assertNotDisposed();
    const record = this.runtime.getActiveTask(taskId);
    if (!record) {
      const prior = this.settlements.get(taskId);
      if (prior) return { ...prior, duplicate: true };
      throw new Error(`Active task "${taskId}" not found`);
    }
    const paySteps = record.service.steps.filter((step) => step.kind === 'pay' && step.evidenceSpecId !== undefined && isLearningDimension(step.evidenceSpecId));
    const receipt = await this.runtime.settleTask(taskId, payload, opts);
    const commandId = receipt.commandId ?? record.commandId;
    const commits: LearningCommitResult[] = [];
    const untrackedStepIds: string[] = [];
    for (const step of paySteps) {
      const attempt = this.attempts.get(attemptKeyOf(taskId, step.stepId));
      if (!attempt || attempt.state === 'skipped') {
        untrackedStepIds.push(step.stepId);
        continue;
      }
      this.ensureAttempted(attempt);
      commits.push(this.commitVerified(attempt, commandId));
    }
    const settlement: LearningSettlement = { receipt, commits, untrackedStepIds, duplicate: false };
    this.settlements.set(taskId, settlement);
    // 工单已结：其它没做的学习步骤（可选步骤）随之关闭，不记
    this.closeTask(taskId, 'settled');
    return settlement;
  }

  /** 孩子主动跳过这一步（§6.1 skipped）：按现有语义记一次 skipped——自适应连胜清零、技能统计 skipped +1，不算完成、不发事件 */
  skipAttempt(taskId: string, stepId: string): LearningAttempt {
    this.assertNotDisposed();
    const attempt = this.requireAttempt(taskId, stepId);
    this.assertOpen(attempt);
    this.closeAttempt(attempt, 'skipped');
    this.recordSkipped(attempt);
    return attempt;
  }

  /** 工单被取消 / 过期 / 切图 / 接管时关掉它全部没做的尝试：不记学习记录（未提交的动作不算任何结果） */
  closeTask(taskId: string, reason: Exclude<LearningSkipReason, 'skipped' | 'completed_before_offer'>): readonly LearningAttempt[] {
    const closed: LearningAttempt[] = [];
    for (const attempt of this.attemptsOf(taskId)) {
      if (attempt.state === 'offered' || attempt.state === 'attempted') {
        this.closeAttempt(attempt, reason);
        closed.push(attempt);
      }
    }
    this.trackedTasks.delete(taskId);
    return closed;
  }

  /**
   * 每个逻辑 tick 调一次（只看本编排器手上的工单，不做全世界扫描）：
   * - 服务端时钟到了截止时刻的工单：让内核按过期取消，成功后发 task_expired、关掉它的尝试；
   * - 内核里已经不在的工单（切图 simulateSceneExit、场景没经编排器直接结算 / 取消）：发 task_closed，尝试按 task_gone 关掉。
   */
  async sweep(): Promise<readonly LearningTimeEvent[]> {
    this.assertNotDisposed();
    const events: LearningTimeEvent[] = [];
    for (const [taskId, venueId] of [...this.trackedTasks]) {
      const record = this.runtime.getActiveTask(taskId);
      if (!record) {
        events.push(this.emitTimeEvent({ kind: 'task_closed', scope: 'task', taskId, venueId, source: 'kernel', reason: 'task_gone' }));
        this.closeTask(taskId, 'task_gone');
        continue;
      }
      if (!this.runtime.serverClock.isTaskExpired(record.expiresAtServerMs)) continue;
      const outcome = await this.runtime.cancelTask(taskId, 'expired');
      if (!outcome.cancelled) continue; // 结算进行中暂时取消不了：下个 tick 再看
      events.push(this.emitTimeEvent({ kind: 'task_expired', scope: 'task', taskId, venueId: record.venueId, source: 'serverClock', reason: 'expired' }));
      this.closeTask(taskId, 'expired');
    }
    return events;
  }

  onTimeEvent(listener: LearningTimeEventListener): () => void {
    this.timeListeners.add(listener);
    return () => {
      this.timeListeners.delete(listener);
    };
  }

  timeEvents(): readonly LearningTimeEvent[] {
    return this.timeEventLog;
  }

  /** 还挂在可见时钟上的计时器数（一步超时观察）；切图 dispose 后应为 0 */
  pendingTimerCount(): number {
    return this.struggleTimers.size;
  }

  /** 切图 / 卸载：撤掉本编排器挂在可见时钟上的全部计时器，清掉监听；之后再调用会抛错 */
  dispose(): void {
    for (const handle of this.struggleTimers.values()) handle.cancel();
    this.struggleTimers.clear();
    this.timeListeners.clear();
    this.disposed = true;
  }

  // ── 内部 ──

  private beginAttempt(attempt: LearningAttempt): void {
    attempt.state = 'attempted';
    attempt.attemptedAtVisibleMs = this.runtime.visibleClock.elapsedMs();
    this.scheduleStruggleTimer(attempt);
  }

  private ensureAttempted(attempt: LearningAttempt): void {
    if (attempt.state === 'offered') this.beginAttempt(attempt);
  }

  /** 一步耗时到了 STRUGGLE_TIME_SEC（既有「单局耗时 > 60 秒」那条规则的观察点，不改规则）：可见时钟上约一次，只发一次事件 */
  private scheduleStruggleTimer(attempt: LearningAttempt): void {
    this.cancelStruggleTimer(attempt);
    const handle = this.runtime.visibleClock.scheduleAfter(STRUGGLE_TIME_SEC * 1000, () => {
      this.struggleTimers.delete(attempt.attemptId);
      if (this.disposed || attempt.state !== 'attempted') return;
      this.emitTimeEvent({ kind: 'step_struggle_time', scope: 'step', taskId: attempt.taskId, stepId: attempt.stepId, attemptNo: attempt.attemptNo, venueId: attempt.venueId, source: 'visibleClock' });
    });
    this.struggleTimers.set(attempt.attemptId, handle);
  }

  private cancelStruggleTimer(attempt: LearningAttempt): void {
    const handle = this.struggleTimers.get(attempt.attemptId);
    if (handle) {
      handle.cancel();
      this.struggleTimers.delete(attempt.attemptId);
    }
  }

  private closeAttempt(attempt: LearningAttempt, reason: LearningSkipReason): void {
    this.cancelStruggleTimer(attempt);
    attempt.state = 'skipped';
    attempt.skipReason = reason;
  }

  /**
   * 把一次内核已核验的尝试记成证据（同步完成，中间没有 await）：
   * 1. 进程内见过这个 ID → 重复；2. 结构化证据里已经有这个 ID（刷新前记过）→ 重复；
   * 3. 自适应难度 recordAdaptiveAttempt（结果原位写回）→ 4. 技能统计 recordLearning → 5. 结构化证据 appendEvidence（只有 english_listen）
   * → 6. 发 LearningCompleted（eventId = learn:<证据ID>，总线按 actorId + eventId 幂等）。
   */
  private commitVerified(attempt: LearningAttempt, commandId: string): LearningCommitResult {
    const profile = LEARNING_PROFILES[attempt.dimension];
    const evidenceId = attempt.evidenceId;
    if (!this.committed.has(evidenceId) && profile.evidenceActivityId !== null && hasEvidence(this.learning, evidenceId)) {
      this.committed.add(evidenceId);
    }
    if (this.committed.has(evidenceId)) {
      this.cancelStruggleTimer(attempt);
      attempt.state = 'evidenced';
      attempt.deduped = true;
      return this.duplicateOf(attempt);
    }
    const adaptiveAttempt: AdaptiveAttempt = {
      independent: outcomeOfAttempt(attempt) === 'independent',
      hintsUsed: attempt.hintsUsed,
      usedFinalFallback: attempt.usedFinalFallback,
      elapsedSec: this.elapsedSecOf(attempt),
    };
    const adaptive = recordAdaptiveAttempt(this.mastery, attempt.dimension, adaptiveAttempt);
    for (const dim of DIFFICULTY_DIMENSIONS) this.mastery[dim] = adaptive.next[dim];
    const outcome: Outcome = adaptiveAttempt.independent ? 'independent' : 'hinted';
    const now = this.runtime.serverClock.nowMs();
    if (profile.skillIds.length > 0) recordLearning(this.learning, profile.skillIds, outcome, now, attempt.label);
    if (profile.evidenceActivityId !== null) {
      appendEvidence(this.learning, {
        instanceId: evidenceId,
        at: now,
        activityId: profile.evidenceActivityId,
        skillId: profile.skillIds[0] ?? `svc.${attempt.dimension}`,
        questionIds: attempt.questionIds.filter((id) => id.length <= 64).slice(0, 12),
        firstAttempt: adaptiveAttempt.independent,
        correctCount: 1,
        assisted: !adaptiveAttempt.independent,
      });
    }
    const event: CommittedDomainEvent = {
      eventId: `learn:${evidenceId}`,
      actorId: this.characterId,
      commandId,
      type: 'LearningCompleted',
      payload: {
        taskId: attempt.taskId,
        stepId: attempt.stepId,
        venueId: attempt.venueId,
        serviceId: attempt.serviceId,
        dimension: attempt.dimension,
        level: attempt.level,
        outcome,
        hintsUsed: attempt.hintsUsed,
        hintLevel: attempt.hintLevel,
        wrongCount: attempt.wrongCount,
        usedFinalFallback: attempt.usedFinalFallback,
        elapsedSec: adaptiveAttempt.elapsedSec,
        evidenceId,
      },
      // 学习记录不改云端资产版本：没有资产版本可带
      revision: 0,
      at: now,
      source: 'learning_orchestrator',
    };
    this.bus.publish(event);
    // 听力订单核验通过：签名进最近表（最多 5 条），下一张出题避开最近 3 张
    if (attempt.dimension === 'english_listen' && attempt.taskSignature !== undefined) {
      this.recentSignatures = appendOrderSignature(this.recentSignatures, attempt.taskSignature);
    }
    this.cancelStruggleTimer(attempt);
    attempt.state = 'evidenced';
    attempt.deduped = false;
    this.committed.add(evidenceId);
    const result: LearningCommitResult = { committed: true, duplicate: false, evidenceId, attemptId: attempt.attemptId, dimension: attempt.dimension, outcome, adaptive, event };
    this.commitHistory.push(result);
    return result;
  }

  /** 主动跳过：recordAdaptiveAttempt(skipped)（连胜清零、不算完成）+ recordLearning('skipped')；与 rules.ts checkoutWork 的 skipped 分支相同 */
  private recordSkipped(attempt: LearningAttempt): void {
    const adaptive = recordAdaptiveAttempt(this.mastery, attempt.dimension, { independent: false, hintsUsed: 0, skipped: true, elapsedSec: this.elapsedSecOf(attempt) });
    for (const dim of DIFFICULTY_DIMENSIONS) this.mastery[dim] = adaptive.next[dim];
    const profile = LEARNING_PROFILES[attempt.dimension];
    if (profile.skillIds.length > 0) recordLearning(this.learning, profile.skillIds, 'skipped', this.runtime.serverClock.nowMs(), attempt.label);
  }

  private duplicateOf(attempt: LearningAttempt): LearningCommitResult {
    return { committed: false, duplicate: true, evidenceId: attempt.evidenceId, attemptId: attempt.attemptId, dimension: attempt.dimension, outcome: outcomeOfAttempt(attempt), adaptive: null, event: null };
  }

  /** 与 scenes/hairSalon.ts 相同：从开始作答起按可见时钟计，至少 1 秒 */
  private elapsedSecOf(attempt: LearningAttempt): number {
    if (attempt.attemptedAtVisibleMs === undefined) return 0;
    return Math.max(1, Math.round((this.runtime.visibleClock.elapsedMs() - attempt.attemptedAtVisibleMs) / 1000));
  }

  private emitTimeEvent(input: {
    readonly kind: LearningTimeEventKind;
    readonly scope: 'task' | 'step';
    readonly taskId: string;
    readonly stepId?: string;
    /** 步骤级事件带尝试序号：跳过后重新出示的尝试再超时，是另一条事件 */
    readonly attemptNo?: number;
    readonly venueId: string;
    readonly source: LearningTimeEvent['source'];
    readonly reason?: LearningSkipReason;
  }): LearningTimeEvent {
    const record = this.runtime.getActiveTask(input.taskId);
    const { attemptNo, ...rest } = input;
    const event: LearningTimeEvent = {
      eventId: `edu:${input.kind}:${input.taskId}${input.stepId !== undefined ? `:${input.stepId}:${attemptNo}` : ''}`,
      ...rest,
      atServerMs: this.runtime.serverClock.nowMs(),
      atVisibleMs: this.runtime.visibleClock.elapsedMs(),
      taskToken: record?.token ?? null,
    };
    // 不另设去重表：过期 / 被收走在关闭后不再跟踪，只发生一次；超时计时器每次尝试只约一次
    this.timeEventLog.push(event);
    for (const listener of [...this.timeListeners]) listener(event);
    return event;
  }

  private requireKernelTask(taskId: string): ActiveServiceTaskRecord {
    const record = this.runtime.getActiveTask(taskId);
    if (!record) throw new Error(`Active task "${taskId}" not found in the service runtime`);
    return record;
  }

  private requireAttempt(taskId: string, stepId: string): LearningAttempt {
    const attempt = this.attempts.get(attemptKeyOf(taskId, stepId));
    if (!attempt) throw new Error(`Learning attempt for task "${taskId}" step "${stepId}" was not offered`);
    return attempt;
  }

  private assertOpen(attempt: LearningAttempt): void {
    this.assertNotDisposed();
    if (attempt.state !== 'offered' && attempt.state !== 'attempted') {
      throw new Error(`Learning attempt "${attempt.attemptId}" is already ${attempt.state}`);
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) throw new Error('LearningTaskOrchestrator was disposed with its scene; create a new one for the re-entered scene');
  }
}
