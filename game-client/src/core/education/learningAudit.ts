/**
 * 43 号 H18：学习内容审计表——词汇、句型、实际题目、活动、任务、贴纸、语音覆盖。
 * 只数「真的会被用到」的内容：被衣物 / 家具、英语屋卡片、找物题目、心愿生成实际引用的词和句型才算课程，界面标签不算。
 * 它是现有内容校验的扩展：core/scene/contentAudit.ts 的双场景审计查家具、超市和语音组，这里接着它的结果再补学习内容。
 *
 * 纯逻辑：不碰 DOM / 存储 / 网络，单元测试和脚本都能直接调用。
 */
import type { Content } from '../content';
import { WISH_KINDS, selfDressLine } from './english';
import { ENGLISH_TOPICS, cardsOfTopic } from './englishTopics';
import { curriculumAllows, templatesForCurriculum } from './learning';
import { cashierInstruction, generateMathTask, validateMathTask } from './mathgen';
import {
  FIND_PATTERN_IDS,
  SHARING_PATTERN_ID,
  activityRng,
  bouquetSequence,
  findQuestionLine,
  findRoom,
  outfitMemoryRound,
  pairDeck,
  petRoute,
  routeNeighbors,
  sharingTargets,
  shuffledPieces,
  sortingRound,
  treasureTargets,
} from './playActivities';
import { METRIC_LABELS, stickerUnlockHint } from './progress';
import { buildActivityEvidence } from '../rules';
import { npcPoolOf } from './quests';
import { Rng } from '../rng';
import { runDualSceneContentAudit } from '../scene/contentAudit';
import { tierPool } from './tiers';
import {
  CASHIER_MATH_TEMPLATE_IDS,
  EVIDENCE_ACTIVITY_IDS,
  MATH_TEMPLATE_IDS,
  type ActivityEvidenceInput,
  type EvidenceActivityId,
  type MathTemplateId,
  type QuestTemplate,
  type Tier,
} from '../types';

/** 审计时每一档难度各生成 / 各跑多少局 */
const AUDIT_ROUNDS = 24;
/** 语音覆盖按多少局找物题目取样：找物有五类题、摆玩具还分左右，取样少了会漏掉某一类句子 */
const VOICE_ROUNDS = 200;
/** 43 号 H21 新接进订单难度池的四个数学模板，以及它们各自要有的教具输入 */
const ACTIVITY_MATH_INPUT: Record<string, string> = { compare: 'plates', sub: 'plates', pattern: 'flowers', time: 'clocks' };

export interface LearningAuditReport {
  readonly ok: boolean;
  readonly errors: readonly string[];
  /** 词汇：词表总数、被真实引用的个数、没被任何活动用到的词、被引用却不在词表里的词 */
  readonly vocabulary: { readonly total: number; readonly referenced: number; readonly unreferenced: readonly string[]; readonly missing: readonly string[] };
  readonly patterns: { readonly total: number; readonly referenced: number; readonly unreferenced: readonly string[]; readonly missing: readonly string[] };
  /** 实际题目：每个数学模板三档难度各生成一批逐道校验；四个新模板还要有教具输入和订单难度池里的合法权重 */
  readonly tasks: readonly {
    readonly templateId: MathTemplateId;
    readonly generated: number;
    readonly invalid: number;
    readonly input: readonly string[];
    readonly poolWeight: number;
    readonly curriculum: readonly string[];
  }[];
  /** 活动：每类活动三档难度各跑若干局，按规则核心重新出题——真答案必须被接受，假答案必须被拒 */
  readonly activities: readonly { readonly activityId: EvidenceActivityId; readonly rounds: number; readonly accepted: number; readonly rejected: number }[];
  /** 任务：模板总数、引用了没开放场景或不存在的奖励的模板 */
  readonly quests: { readonly total: number; readonly closed: readonly string[]; readonly unknownRewards: readonly string[] };
  /** 贴纸：总数、解锁条件说不清的（指标没有名字，故事 / 居民 / 场景不存在） */
  readonly stickers: { readonly total: number; readonly unknown: readonly string[] };
  /** 语音覆盖：内容生成器会念到的英文里，语音目录还没有播放计划的句子 */
  readonly voice: { readonly sentences: number; readonly withoutPlan: readonly string[] };
  /** 现有的双场景内容校验（家具、超市、语音组） */
  readonly scene: { readonly ok: boolean; readonly errors: readonly string[] };
}

type Answer = string | number;

/** 拼图的解法：把每一块换回原位，返回换位的次序（规则核心按它重放核对） */
function solvePieces(pieces: readonly number[]): number[] {
  const swaps: number[] = [];
  const order = [...pieces];
  for (let index = 0; index < order.length; index++) {
    if (order[index] === index) continue;
    const other = order.indexOf(index);
    swaps.push(index, other);
    [order[index], order[other]] = [order[other], order[index]];
  }
  return swaps;
}

/** 走路线的一条合法路径：从 0 出发、每步相邻、不踩障碍物、到 15 */
function routePath(blocked: ReadonlySet<number>): number[] {
  const prev = new Map<number, number>([[0, -1]]);
  const queue = [0];
  for (let head = 0; head < queue.length && !prev.has(15); head++) {
    for (const next of routeNeighbors(queue[head])) {
      if (!blocked.has(next) && !prev.has(next)) {
        prev.set(next, queue[head]);
        queue.push(next);
      }
    }
  }
  const path: number[] = [];
  for (let cell = 15; cell !== 0 && prev.has(cell); cell = prev.get(cell)!) path.unshift(cell);
  return path;
}

/** 这一局的真实答案和界面会提交的考点：全部按 (难度, 实例 id) 从规则核心同一套算法算出 */
function roundInput(activityId: EvidenceActivityId, level: number, instanceId: string, content: Content): ActivityEvidenceInput {
  const tier = (level + 1) as Tier;
  const base = { instanceId, activityId, level, misses: 0, hints: 0 };
  switch (activityId) {
    case 'sorting': {
      const round = sortingRound(tier, activityRng(instanceId, 0), tier === 1);
      return { ...base, skillId: tier === 1 ? 'math.shape' : 'en.word.short', questionIds: round.things.map((thing) => thing.art.slice('furn.'.length)), answers: round.targets };
    }
    case 'sharing':
      return { ...base, skillId: 'math.share', questionIds: ['share'], answers: [...sharingTargets(tier, activityRng(instanceId, 0).chance(0.5))] };
    case 'pairs': {
      const deck = pairDeck(tier, activityRng(instanceId, 0));
      const used = new Set<number>();
      const answers: number[] = [];
      for (let first = 0; first < deck.length; first++) {
        if (used.has(first)) continue;
        const second = deck.findIndex((value, index) => index > first && value === deck[first]);
        used.add(first);
        used.add(second);
        answers.push(first, second);
      }
      return { ...base, skillId: 'math.shape', questionIds: ['shape'], answers };
    }
    case 'puzzle':
      return { ...base, skillId: 'math.shape', questionIds: ['shape'], answers: solvePieces(shuffledPieces([4, 9, 12][level], activityRng(instanceId, 0))) };
    case 'treasure': {
      const asked = [...treasureTargets(tier, activityRng(instanceId, 0))];
      return { ...base, skillId: `en.word.${asked[0]}`, questionIds: asked, answers: asked };
    }
    case 'bouquet': {
      const target = [...bouquetSequence(tier, activityRng(instanceId, 0)).target];
      return { ...base, skillId: 'math.pattern', questionIds: [...new Set(target)], answers: target };
    }
    case 'route':
      return { ...base, skillId: 'en.word.left', questionIds: ['left', 'right'], answers: routePath(petRoute(tier, activityRng(instanceId, 0))) };
    case 'find': {
      const { props, question } = findRoom(tier, instanceId);
      const line = findQuestionLine(content, tier, instanceId);
      const answers: Answer[] =
        question.kind === 'plants' ? [...question.answers]
          : question.kind === 'place' ? props.map((prop, index) => (prop.toy ? index : -1)).filter((index) => index >= 0).slice(0, question.count)
            : [question.answer];
      return { ...base, skillId: line.skillId, questionIds: line.questionIds, answers };
    }
    case 'clock':
      return { ...base, skillId: 'math.time', questionIds: ['time'], answers: [generateMathTask('time', activityRng(instanceId, 0), level).answer] };
    case 'plates': {
      const kind = level % 2 === 0 ? 'sub' : 'compare';
      return { ...base, skillId: `math.${kind}`, questionIds: [kind], answers: [generateMathTask(kind, activityRng(instanceId, 0), level).answer] };
    }
    case 'outfit': {
      const npc = content.npcs.get('princess') ?? content.guide();
      const round = outfitMemoryRound(npc.look.outfit, content.raw.items.items, tier, activityRng(instanceId, 0));
      return { ...base, skillId: 'math.shape', questionIds: round.slots.map((slot) => round.target[slot]), answers: round.slots.map((slot) => round.target[slot]) };
    }
    case 'english':
      return { ...base, skillId: 'en.word.red', questionIds: ['red'], answers: [1] };
  }
}

/** 把真实答案的最后一步改错：规则核心必须拒绝 */
function wrongAnswers(answers: readonly Answer[]): Answer[] {
  if (!answers.length) return ['wrong'];
  const last = answers[answers.length - 1];
  return [...answers.slice(0, -1), typeof last === 'number' ? last + 1000 : `${last}-wrong`];
}

function auditVocabulary(content: Content, errors: string[]): LearningAuditReport['vocabulary'] {
  const words = new Set(content.raw.skills.words.map((word) => word.id));
  const used = new Set<string>();
  const ref = (id: string, source: string): void => {
    if (!words.has(id)) errors.push(`[vocab-missing] ${source} -> ${id}`);
    else used.add(id);
  };
  for (const item of content.raw.items.items) for (const word of item.words) ref(word, `item:${item.id}`);
  for (const furniture of content.raw.items.furniture) for (const word of furniture.words) ref(word, `furniture:${furniture.id}`);
  for (const topic of ENGLISH_TOPICS) for (const card of cardsOfTopic(topic)) ref(card.word, `topic:${topic.id}`);
  for (let level = 1; level <= 3; level++) {
    for (let seed = 0; seed < AUDIT_ROUNDS; seed++) {
      const line = findQuestionLine(content, level as Tier, `audit-find:${level}:${seed}`);
      for (const id of line.questionIds) if (words.has(id)) used.add(id);
      if (line.skillId.startsWith('en.word.')) used.add(line.skillId.slice('en.word.'.length));
    }
  }
  return {
    total: words.size,
    referenced: used.size,
    unreferenced: content.raw.skills.words.map((word) => word.id).filter((id) => !used.has(id)),
    missing: errors.filter((line) => line.startsWith('[vocab-missing]')),
  };
}

function auditPatterns(content: Content, errors: string[]): LearningAuditReport['patterns'] {
  const patterns = content.raw.skills.patterns;
  const ids = new Set(patterns.map((pattern) => pattern.id));
  const used = new Set<string>();
  const ref = (id: string, source: string): void => {
    if (!ids.has(id)) errors.push(`[pattern-missing] ${source} -> ${id}`);
    else used.add(id);
  };
  for (const topic of ENGLISH_TOPICS) for (const card of cardsOfTopic(topic)) if (card.pattern) ref(card.pattern, `topic:${topic.id}`);
  // 换装心愿生成器会抽到的句型：槽数对得上、类别和衣物 / 五官对得上的那些（english.ts 的 makeEnglishWish）
  for (const pattern of patterns) {
    if (pattern.slots >= 1 && pattern.slots <= 3 && pattern.id !== 'putpet' && (!pattern.kinds || pattern.kinds.some((kind) => WISH_KINDS.includes(kind)))) used.add(pattern.id);
  }
  for (const id of [...FIND_PATTERN_IDS, SHARING_PATTERN_ID]) ref(id, 'activity');
  return {
    total: ids.size,
    referenced: used.size,
    unreferenced: [...ids].filter((id) => !used.has(id)),
    missing: errors.filter((line) => line.startsWith('[pattern-missing]')),
  };
}

function auditTasks(errors: string[]): LearningAuditReport['tasks'] {
  return MATH_TEMPLATE_IDS.map((templateId) => {
    let generated = 0;
    let invalid = 0;
    const input = new Set<string>();
    for (let level = 0; level <= 2; level++) {
      for (let seed = 0; seed < AUDIT_ROUNDS; seed++) {
        const task = generateMathTask(templateId, new Rng(`audit-task:${templateId}:${level}:${seed}`), level);
        generated += 1;
        const problems = validateMathTask(task);
        for (const problem of problems) errors.push(`[task-invalid] ${templateId} L${level} #${seed}: ${problem}`);
        if (problems.length) invalid += 1;
        for (const kind of task.input) input.add(kind);
        if (CASHIER_MATH_TEMPLATE_IDS.includes(templateId) && !cashierInstruction(task).trim()) errors.push(`[task-instruction-empty] ${templateId} L${level} #${seed}`);
      }
    }
    const wanted = ACTIVITY_MATH_INPUT[templateId];
    if (wanted && !input.has(wanted)) errors.push(`[task-input-missing] ${templateId} -> ${wanted}`);
    const poolWeight = ([1, 2, 3] as const).reduce((sum, tier) => sum + (tierPool(tier, 'both').find(([id]) => id === templateId)?.[1] ?? 0), 0);
    if (wanted && poolWeight <= 0) errors.push(`[task-not-in-pool] ${templateId}`);
    return {
      templateId,
      generated,
      invalid,
      input: [...input],
      poolWeight,
      curriculum: (['g1', 'g2', 'both'] as const).filter((curriculum) => curriculumAllows(curriculum, templateId) || templatesForCurriculum(curriculum).includes(templateId)),
    };
  });
}

function auditActivities(content: Content, errors: string[]): LearningAuditReport['activities'] {
  return EVIDENCE_ACTIVITY_IDS.map((activityId) => {
    let rounds = 0;
    let accepted = 0;
    let rejected = 0;
    for (let level = 0; level <= 2; level++) {
      for (let seed = 0; seed < AUDIT_ROUNDS; seed++) {
        const instanceId = `audit-${activityId}-${level}-${seed}`;
        const truth = roundInput(activityId, level, instanceId, content);
        rounds += 1;
        try {
          buildActivityEvidence(truth, content, 0);
          accepted += 1;
        } catch (error) {
          errors.push(`[activity-rejects-truth] ${activityId} L${level} #${seed}: ${error instanceof Error ? error.message : String(error)}`);
        }
        try {
          buildActivityEvidence({ ...truth, answers: wrongAnswers(truth.answers) }, content, 0);
          errors.push(`[activity-accepts-wrong] ${activityId} L${level} #${seed}`);
        } catch {
          rejected += 1;
        }
      }
    }
    return { activityId, rounds, accepted, rejected };
  });
}

/**
 * 「和居民说话」这一步真正会和谁说：写死的居民 id；`$参数` 在实例化时从这个参数的居民池里挑。
 * 参数有没有声明由内容校验（core/content.ts 的 validateContent）核对，这里按它实际会抽到的居民逐个核对；
 * 不是从居民池里挑的 `$参数` 对不上任何居民，原样报出来。
 */
function talkTargetsOf(template: QuestTemplate, ref: string, content: Content): string[] {
  if (!ref.startsWith('$')) return [ref];
  const param = template.params?.find((p) => p.name === ref.slice(1));
  return param?.pick.pool === 'npc' ? npcPoolOf(template, content) : [ref];
}

function auditQuests(content: Content): LearningAuditReport['quests'] {
  // 任务里写的场景 / 店铺是自由字符串（不是 SceneId 联合类型），这里按内容里实际开放的地方核对
  const openScenes = new Set<string>(content.raw.scenes.scenes.map((scene) => scene.id));
  const closed: string[] = [];
  const unknownRewards: string[] = [];
  for (const template of content.raw.quests.templates) {
    if (!openScenes.has(template.scene)) closed.push(`${template.id} -> scene:${template.scene}`);
    template.steps.forEach((step, index) => {
      if (step.type === 'visit' || step.type === 'serve') {
        if (!openScenes.has(step.scene)) closed.push(`${template.id} #${index} -> scene:${step.scene}`);
      } else if (step.type === 'work') {
        if (step.shop && !openScenes.has(step.shop)) closed.push(`${template.id} #${index} -> shop:${step.shop}`);
      } else if (step.type === 'talk') {
        for (const id of talkTargetsOf(template, step.npc, content)) {
          if (!content.npcs.has(id)) unknownRewards.push(`${template.id} #${index} -> npc:${id}`);
        }
      }
    });
    if (template.reward.sticker && !content.stickers.has(template.reward.sticker)) unknownRewards.push(`${template.id} -> sticker:${template.reward.sticker}`);
    for (const item of template.reward.items ?? []) if (!content.item(item)) unknownRewards.push(`${template.id} -> item:${item}`);
  }
  return { total: content.raw.quests.templates.length, closed, unknownRewards };
}

function auditStickers(content: Content): LearningAuditReport['stickers'] {
  const unknown: string[] = [];
  for (const sticker of content.raw.scenes.stickers) {
    const unlock = sticker.unlock;
    if (unlock.type === 'story' && !content.templates.has(unlock.id)) unknown.push(`${sticker.id} -> story:${unlock.id}`);
    if (unlock.type === 'metric' && !METRIC_LABELS[unlock.id]) unknown.push(`${sticker.id} -> metric:${unlock.id}`);
    if (unlock.type === 'friend' && !content.npcs.has(unlock.npc)) unknown.push(`${sticker.id} -> npc:${unlock.npc}`);
    if (unlock.type === 'route' && unlock.scenes.some((scene) => !content.scene(scene))) unknown.push(`${sticker.id} -> route:${unlock.scenes.join('>')}`);
    if (!stickerUnlockHint(content, unlock).trim()) unknown.push(`${sticker.id} -> empty-hint`);
  }
  return { total: content.raw.scenes.stickers.length, unknown };
}

/** 主角换装心愿（learning.from = targets）会挑的槽位：从任务模板里读，不另存一份 */
function selfDressSlots(content: Content): string[] {
  const slots = new Set<string>();
  for (const template of content.raw.quests.templates) {
    if (template.learning?.from !== 'targets') continue;
    for (const param of template.params ?? []) {
      if (!param.pick.withColor) continue;
      for (const slot of param.pick.slots ?? []) slots.add(slot);
    }
  }
  return [...slots];
}

/** 英文句子才查语音目录（中文题干由界面显示，不进声音包） */
const isEnglishLine = (text: string): boolean => /[A-Za-z]{2,}/.test(text) && !/[㐀-鿿]/.test(text);

/**
 * 这次接进学习内容、界面真的会念出来的英文：英语屋卡片、找物题目（含示范那一句）、收银台题干、
 * 主角换装心愿的指令、分餐用语。居民随机心愿的句子是另一套既有覆盖（voiceCatalog 的对拍），这里不重复数。
 */
function spokenSentences(content: Content): string[] {
  const sentences = new Set<string>();
  const add = (text: string): void => {
    if (text.trim() && isEnglishLine(text)) sentences.add(text.trim());
  };
  for (const topic of ENGLISH_TOPICS) for (const card of cardsOfTopic(topic)) add(card.line);
  for (let level = 1; level <= 3; level++) {
    for (let seed = 0; seed < VOICE_ROUNDS; seed++) {
      const line = findQuestionLine(content, level as Tier, `audit-voice-find:${level}:${seed}`);
      add(line.en);
      if (line.demo) add(line.demo.en);
    }
  }
  for (const templateId of MATH_TEMPLATE_IDS) {
    for (let level = 0; level <= 2; level++) {
      for (let seed = 0; seed < 8; seed++) {
        const task = generateMathTask(templateId, new Rng(`audit-voice-task:${templateId}:${level}:${seed}`), level);
        add(task.speech);
        if (CASHIER_MATH_TEMPLATE_IDS.includes(templateId)) add(cashierInstruction(task));
      }
    }
  }
  const colorWords = new Set(content.raw.skills.words.filter((word) => word.theme === 'color').map((word) => word.id));
  const slots = new Set(selfDressSlots(content));
  const targets = content.raw.items.items
    .filter((item) => !item.none && slots.has(item.slot) && item.words.some((word) => colorWords.has(word)))
    .map((item) => ({ slot: item.slot, itemId: item.id, en: item.en, zh: item.zh }));
  const rng = new Rng('audit-voice-wish');
  for (const target of targets) add(selfDressLine([target], content).sentence);
  for (let pick = 0; pick < 300 && targets.length > 1; pick++) {
    const first = rng.pick(targets);
    // 两件在不同槽位上的东西：主角的两件换装心愿就是这种组合
    const partners = targets.filter((other) => other.slot !== first.slot);
    if (partners.length) add(selfDressLine([first, rng.pick(partners)], content).sentence);
  }
  const sharing = content.pattern(SHARING_PATTERN_ID);
  if (sharing) add(sharing.en);
  return [...sentences].sort();
}

function auditVoice(content: Content): LearningAuditReport['voice'] {
  const sentences = spokenSentences(content);
  return { sentences: sentences.length, withoutPlan: sentences.filter((text) => !content.voicePlan(text)) };
}

export function runLearningContentAudit(content: Content): LearningAuditReport {
  const errors: string[] = [];
  const scene = runDualSceneContentAudit(content);
  for (const line of scene.errors) errors.push(`[scene] ${line}`);
  const vocabulary = auditVocabulary(content, errors);
  const patterns = auditPatterns(content, errors);
  const tasks = auditTasks(errors);
  const activities = auditActivities(content, errors);
  const quests = auditQuests(content);
  for (const line of quests.closed) errors.push(`[quest-scene-closed] ${line}`);
  for (const line of quests.unknownRewards) errors.push(`[quest-unknown-reward] ${line}`);
  const stickers = auditStickers(content);
  for (const line of stickers.unknown) errors.push(`[sticker-unknown] ${line}`);
  const voice = auditVoice(content);
  return { ok: errors.length === 0, errors, vocabulary, patterns, tasks, activities, quests, stickers, voice, scene: { ok: scene.ok, errors: scene.errors } };
}
