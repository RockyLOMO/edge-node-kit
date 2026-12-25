/**
 * 69 号 T10/T13：除 PlayAction 之外、前端仍会排队的补充业务意图契约与纯形状校验。
 *
 * 这里只声明协议字段白名单、类型与不依赖内容目录/存档状态的结构校验，
 * 供前端入队前预检与服务端第一道门槛共用；真正的所有权、目录、数量、状态与
 * 奖励派生只在服务端可信规则层按服务端存档确认。服务端绝不直接信任本文件的校验结果。
 */

export const PROGRESS_INTENT_TYPES = [
  'recommendHome',
  'undoRecommendedHome',
  'completeActivity',
  'event',
  'startQuest',
  'skipQuest',
  'skipQuestStep',
  'rotateWishes',
  'petAction',
  'learning',
  'activityEvidence',
  'questHint',
  'englishSet',
  'shopHelp',
  'setMasteryControl',
  'recordDifficulty',
  'markStarPhoneWelcomed',
  'markFirstUseGuideDone',
  'gardenBouquet',
  'startWalkInOrder',
  'advanceWalkInOrder',
  'serveWalkInOrder',
  'cancelWalkInOrder',
  'orderServed',
  'localOrder',
  'orderBonus',
  'claimWelcomeFurniture',
  'buy',
  'equipWallet',
  'messageRead',
  'umbrella',
] as const;

export type ProgressIntentType = (typeof PROGRESS_INTENT_TYPES)[number];

export const PROGRESS_INTENT_FIELDS: Readonly<Record<ProgressIntentType, readonly string[]>> = {
  recommendHome: [],
  undoRecommendedHome: ['previous'],
  completeActivity: ['questId', 'stepIndex', 'mode', 'values'],
  event: ['event'],
  startQuest: ['templateId', 'seed', 'doneSteps'],
  skipQuest: ['questId'],
  skipQuestStep: ['questId'],
  rotateWishes: [],
  petAction: ['action', 'practice'],
  learning: ['skillIds', 'outcome', 'label'],
  activityEvidence: ['evidence'],
  questHint: ['questId'],
  englishSet: ['topic', 'mode', 'independent'],
  shopHelp: ['round', 'answer', 'outcome'],
  setMasteryControl: ['op', 'dimension', 'maxLevel'],
  recordDifficulty: ['dimension', 'attempt'],
  markStarPhoneWelcomed: [],
  markFirstUseGuideDone: ['guideId'],
  gardenBouquet: ['orderId', 'tier', 'used', 'outcome', 'skillIds'],
  startWalkInOrder: ['order'],
  advanceWalkInOrder: ['orderId', 'completedSteps', 'phase'],
  serveWalkInOrder: ['orderId', 'items', 'math'],
  cancelWalkInOrder: ['orderId'],
  orderServed: ['orderId', 'source', 'recipe', 'toppings', 'math', 'tier'],
  localOrder: ['orderId', 'tier', 'outcome', 'skillIds'],
  orderBonus: ['key', 'outcome'],
  claimWelcomeFurniture: [],
  buy: ['kind', 'id'],
  equipWallet: ['tier'],
  messageRead: ['messageId', 'guideStepKey'],
  umbrella: ['action', 'slot'],
};

export const PROGRESS_OUTCOMES = ['independent', 'hinted', 'skipped'] as const;
export type ProgressOutcome = (typeof PROGRESS_OUTCOMES)[number];

export const PROGRESS_DIFFICULTY_DIMENSIONS = [
  'math_checkout',
  'math_shop',
  'english_listen',
  'mini_games',
  'math_restock',
] as const;
export type ProgressDifficultyDimension = (typeof PROGRESS_DIFFICULTY_DIMENSIONS)[number];

export const PROGRESS_EVIDENCE_ACTIVITY_IDS = [
  'sorting',
  'sharing',
  'pairs',
  'puzzle',
  'treasure',
  'bouquet',
  'route',
  'find',
  'clock',
  'plates',
  'outfit',
  'english',
] as const;

export const PROGRESS_PLAY_QUEST_MODES = ['sharing', 'bouquet', 'sorting', 'pairs', 'treasure', 'puzzle'] as const;
export const PROGRESS_FLOWER_IDS = ['rose', 'tulip', 'sunflower', 'lily', 'daisy', 'lavender', 'carnation', 'bluebell'] as const;
export const PROGRESS_WALLET_TIERS = ['starter', 'medium', 'large'] as const;
export const PROGRESS_UMBRELLA_ACTIONS = ['take', 'open', 'close', 'return'] as const;
export const PROGRESS_BUY_KINDS = ['item', 'furniture', 'theme'] as const;
export const PROGRESS_VERIFIABLE_EVENT_TYPES = ['talk', 'find', 'interact', 'catwalk'] as const;
export type ProgressVerifiableEventType = (typeof PROGRESS_VERIFIABLE_EVENT_TYPES)[number];
export const PROGRESS_WALK_IN_PHASES = ['cook', 'choose', 'math'] as const;
export type ProgressWalkInPhase = (typeof PROGRESS_WALK_IN_PHASES)[number];

export interface ProgressPlacedFurnitureInput {
  instanceId: string;
  furnitureId: string;
  x: number;
  y: number;
  rotation: number;
  z: number;
  state?: Record<string, string | boolean>;
  placedAt?: number;
}

export interface ProgressActivityEvidenceInput {
  instanceId: string;
  activityId: string;
  level: number;
  skillId: string;
  questionIds: string[];
  answers: Array<string | number>;
  misses: number;
  hints: number;
  questBound?: boolean;
}

export interface ProgressAttemptInput {
  independent: boolean;
  hintsUsed: number;
  elapsedSec: number;
  usedFinalFallback?: boolean;
  skipped?: boolean;
}

export interface ProgressWalkInOrderInput {
  orderId: string;
  source: 'walkin';
  npcId: string;
  items: Array<{ recipe: string; qty: number; toppings: string[] }>;
  mathTemplate: string;
  seed: number;
  tier: 1 | 2 | 3;
  level: number;
  phase: ProgressWalkInPhase;
  completedSteps: number;
  commandId: string;
  createdAt: number;
}

export interface ProgressWalkInServedItemInput {
  recipe: string;
  toppings: string[];
}

export type ProgressGameEventInput =
  | { type: 'talk'; npc: string }
  | { type: 'find'; discovery: string }
  | { type: 'interact'; key: string }
  | { type: 'catwalk'; theme: string };

export type ProgressIntent =
  | { type: 'recommendHome' }
  | { type: 'undoRecommendedHome'; previous: ProgressPlacedFurnitureInput[] }
  | { type: 'completeActivity'; questId: string; stepIndex: number; mode: string; values: Array<string | number> }
  | { type: 'event'; event: ProgressGameEventInput }
  | { type: 'startQuest'; templateId: string; seed?: string; doneSteps?: number }
  | { type: 'skipQuest'; questId: string }
  | { type: 'skipQuestStep'; questId: string }
  | { type: 'rotateWishes' }
  | { type: 'petAction'; action: string; practice?: 'independent' | 'hinted' }
  | { type: 'learning'; skillIds: string[]; outcome: ProgressOutcome; label?: string }
  | { type: 'activityEvidence'; evidence: ProgressActivityEvidenceInput }
  | { type: 'questHint'; questId: string }
  | { type: 'englishSet'; topic: string; mode: 'word' | 'sentence'; independent: boolean }
  | { type: 'shopHelp'; round: number; answer: number; outcome: 'independent' | 'hinted' }
  | { type: 'setMasteryControl'; op: 'maxLevel'; dimension: ProgressDifficultyDimension; maxLevel: 1 | 2 | 3 }
  | { type: 'setMasteryControl'; op: 'reset'; dimension?: ProgressDifficultyDimension }
  | { type: 'recordDifficulty'; dimension: ProgressDifficultyDimension; attempt: ProgressAttemptInput }
  | { type: 'markStarPhoneWelcomed' }
  | { type: 'markFirstUseGuideDone'; guideId: string }
  | {
      type: 'gardenBouquet';
      orderId: string;
      tier: 1 | 2;
      used: Partial<Record<(typeof PROGRESS_FLOWER_IDS)[number], number>>;
      outcome: ProgressOutcome;
      skillIds?: string[];
    }
  | { type: 'startWalkInOrder'; order: ProgressWalkInOrderInput }
  | { type: 'advanceWalkInOrder'; orderId: string; completedSteps: number; phase: ProgressWalkInPhase }
  | {
      type: 'serveWalkInOrder';
      orderId: string;
      items: ProgressWalkInServedItemInput[];
      math?: { templateId: string; outcome: ProgressOutcome };
    }
  | { type: 'cancelWalkInOrder'; orderId: string }
  | {
      type: 'orderServed';
      orderId: string;
      source: 'walkin' | 'quest';
      recipe: string;
      toppings: string[];
      math?: { templateId: string; outcome: ProgressOutcome };
      tier?: 1 | 2 | 3;
    }
  | { type: 'localOrder'; orderId: string; tier: 1 | 2 | 3; outcome: ProgressOutcome; skillIds: string[] }
  | { type: 'orderBonus'; key: string; outcome: ProgressOutcome }
  | { type: 'claimWelcomeFurniture' }
  | { type: 'buy'; kind: (typeof PROGRESS_BUY_KINDS)[number]; id: string }
  | { type: 'equipWallet'; tier: (typeof PROGRESS_WALLET_TIERS)[number] }
  | { type: 'messageRead'; messageId: string; guideStepKey: string }
  | { type: 'umbrella'; action: (typeof PROGRESS_UMBRELLA_ACTIONS)[number]; slot: 'left_hand' | 'right_hand' };

export interface ProgressIntentValidationOk {
  ok: true;
  type: ProgressIntentType;
  action: ProgressIntent;
}
export interface ProgressIntentValidationError {
  ok: false;
  code: 'INVALID_ACTION';
  message: string;
}
export type ProgressIntentValidation = ProgressIntentValidationOk | ProgressIntentValidationError;

const ID_RE = /^[A-Za-z0-9_-]+$/;
const ID_80_RE = /^[A-Za-z0-9_-]{0,80}$/;
const GUIDE_ID_RE = /^[A-Za-z0-9_:-]{1,48}$/;
const SKILL_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const STATE_KEY_RE = /^[a-z:]{1,24}$/;
const PLACED_KEYS = ['instanceId', 'furnitureId', 'x', 'y', 'rotation', 'z', 'state', 'placedAt'] as const;
const EVENT_KEYS: Readonly<Record<string, readonly string[]>> = {
  talk: ['type', 'npc'],
  find: ['type', 'discovery'],
  interact: ['type', 'key'],
  catwalk: ['type', 'theme'],
};
const EVIDENCE_KEYS = ['instanceId', 'activityId', 'level', 'skillId', 'questionIds', 'answers', 'misses', 'hints', 'questBound'] as const;
const ATTEMPT_KEYS = ['independent', 'hintsUsed', 'elapsedSec', 'usedFinalFallback', 'skipped'] as const;
const ORDER_KEYS = [
  'orderId', 'source', 'npcId', 'items', 'mathTemplate', 'seed', 'tier', 'level', 'phase', 'completedSteps', 'commandId', 'createdAt',
] as const;
const ORDER_ITEM_KEYS = ['recipe', 'qty', 'toppings'] as const;
const SERVED_ITEM_KEYS = ['recipe', 'toppings'] as const;
const MATH_KEYS = ['templateId', 'outcome'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isStr = (value: unknown, min = 1, max = 80): value is string =>
  typeof value === 'string' && value.length >= min && value.length <= max;
const isInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
const isFiniteNum = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const isBool = (value: unknown): value is boolean => typeof value === 'boolean';
const isOutcome = (value: unknown): value is ProgressOutcome =>
  typeof value === 'string' && (PROGRESS_OUTCOMES as readonly string[]).includes(value);
const isTier = (value: unknown): value is 1 | 2 | 3 => value === 1 || value === 2 || value === 3;
const isDim = (value: unknown): value is ProgressDifficultyDimension =>
  typeof value === 'string' && (PROGRESS_DIFFICULTY_DIMENSIONS as readonly string[]).includes(value);
const isFlower = (value: unknown): value is (typeof PROGRESS_FLOWER_IDS)[number] =>
  typeof value === 'string' && (PROGRESS_FLOWER_IDS as readonly string[]).includes(value);
const isPhase = (value: unknown): value is ProgressWalkInPhase =>
  typeof value === 'string' && (PROGRESS_WALK_IN_PHASES as readonly string[]).includes(value);

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): string | null {
  for (const key of Object.keys(record)) {
    if ((key === '__proto__' || key === 'constructor' || key === 'prototype') && !allowed.includes(key)) {
      return `${label} 包含不允许的键 ${key}`;
    }
    if (!allowed.includes(key)) return `${label} 包含未允许的字段 ${key}`;
  }
  return null;
}

function checkStringArray(value: unknown, maxItems: number, minLength: number, maxLength: number, label: string): string | null {
  if (!Array.isArray(value) || value.length > maxItems) return `${label} 必须是长度不超过 ${maxItems} 的数组`;
  for (const item of value) if (!isStr(item, minLength, maxLength)) return `${label} 的条目不合法`;
  return null;
}

function checkPlaced(value: unknown, label: string): string | null {
  if (!isRecord(value)) return `${label} 必须是对象`;
  const keyError = onlyKeys(value, PLACED_KEYS, label);
  if (keyError) return keyError;
  if (!isStr(value.instanceId, 1, 64) || !isStr(value.furnitureId, 1, 40)) return `${label} 的实例或家具 id 不合法`;
  if (!isInt(value.x, -1000, 1000) || !isInt(value.y, -100, 100)) return `${label} 的坐标不合法`;
  if (!isInt(value.rotation, 0, 3) || !isInt(value.z, -9, 9)) return `${label} 的朝向或层级不合法`;
  if (value.state !== undefined) {
    if (!isRecord(value.state) || Object.keys(value.state).length > 20) return `${label} 的状态不合法`;
    for (const [key, entry] of Object.entries(value.state)) {
      if (!STATE_KEY_RE.test(key)) return `${label} 的状态键不合法`;
      if (typeof entry !== 'boolean' && !(typeof entry === 'string' && entry.length <= 32)) return `${label} 的状态值不合法`;
    }
  }
  if (value.placedAt !== undefined && !isFiniteNum(value.placedAt, 0, 4_102_444_800_000)) return `${label} 的 placedAt 不合法`;
  return null;
}

function checkItems(value: unknown, allowQty: boolean, label: string): string | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) return `${label} 必须是 1–3 项的数组`;
  for (const item of value) {
    if (!isRecord(item)) return `${label} 的条目必须是对象`;
    const keyError = onlyKeys(item, allowQty ? ORDER_ITEM_KEYS : SERVED_ITEM_KEYS, `${label} 的条目`);
    if (keyError) return keyError;
    if (!isStr(item.recipe, 1, 32)) return `${label} 的食谱 id 不合法`;
    if (allowQty && !isInt(item.qty, 1, 9)) return `${label} 的数量不合法`;
    if (checkStringArray(item.toppings, 8, 1, 32, `${label} 的顶料`)) return `${label} 的顶料不合法`;
  }
  return null;
}

function checkMath(value: unknown, label: string): string | null {
  if (!isRecord(value)) return `${label} 必须是对象`;
  const keyError = onlyKeys(value, MATH_KEYS, label);
  if (keyError) return keyError;
  if (!isStr(value.templateId, 1, 32)) return `${label} 的数学模板不合法`;
  if (!isOutcome(value.outcome)) return `${label} 的结果不合法`;
  return null;
}

function validateFields(type: ProgressIntentType, a: Record<string, unknown>): string | null {
  switch (type) {
    case 'recommendHome':
    case 'rotateWishes':
    case 'markStarPhoneWelcomed':
    case 'claimWelcomeFurniture':
      return null;
    case 'undoRecommendedHome': {
      if (!Array.isArray(a.previous) || a.previous.length > 200) return 'previous 必须是长度不超过 200 的数组';
      for (let i = 0; i < a.previous.length; i++) {
        const error = checkPlaced(a.previous[i], `previous[${i}]`);
        if (error) return error;
      }
      return null;
    }
    case 'completeActivity': {
      if (!isStr(a.questId, 1, 80)) return 'questId 不合法';
      if (!isInt(a.stepIndex, 0, 99)) return 'stepIndex 不合法';
      if (typeof a.mode !== 'string' || !(PROGRESS_PLAY_QUEST_MODES as readonly string[]).includes(a.mode)) return 'mode 不合法';
      if (!Array.isArray(a.values) || a.values.length > 200) return 'values 不合法';
      for (const value of a.values) {
        if (typeof value === 'string' ? value.length < 1 || value.length > 64 : !isFiniteNum(value, -1_000_000, 1_000_000)) return 'values 条目不合法';
      }
      return null;
    }
    case 'event': {
      if (!isRecord(a.event)) return 'event 必须是对象';
      const event = a.event;
      if (typeof event.type !== 'string' || !(PROGRESS_VERIFIABLE_EVENT_TYPES as readonly string[]).includes(event.type)) {
        return 'event.type 不是可核实的进度事实';
      }
      const allowed = EVENT_KEYS[event.type];
      const keyError = onlyKeys(event, allowed, 'event');
      if (keyError) return keyError;
      const field = event.type === 'talk' ? 'npc' : event.type === 'find' ? 'discovery' : event.type === 'interact' ? 'key' : 'theme';
      if (!isStr(event[field], 1, 64)) return `event.${field} 不合法`;
      return null;
    }
    case 'startQuest': {
      if (!isStr(a.templateId, 1, 64)) return 'templateId 不合法';
      if (a.seed !== undefined && !isStr(a.seed, 1, 128)) return 'seed 不合法';
      if (a.doneSteps !== undefined && !isInt(a.doneSteps, 0, 99)) return 'doneSteps 不合法';
      return null;
    }
    case 'skipQuest':
    case 'skipQuestStep':
    case 'questHint':
      return isStr(a.questId, 1, 80) ? null : 'questId 不合法';
    case 'petAction': {
      if (!isStr(a.action, 1, 32)) return 'action 不合法';
      if (a.practice !== undefined && a.practice !== 'independent' && a.practice !== 'hinted') return 'practice 不合法';
      return null;
    }
    case 'learning': {
      if (!Array.isArray(a.skillIds) || a.skillIds.length > 32 || !a.skillIds.every((id) => typeof id === 'string' && SKILL_ID_RE.test(id))) {
        return 'skillIds 不合法';
      }
      if (!isOutcome(a.outcome)) return 'outcome 不合法';
      if (a.label !== undefined && !isStr(a.label, 0, 64)) return 'label 不合法';
      return null;
    }
    case 'activityEvidence': {
      if (!isRecord(a.evidence)) return 'evidence 必须是对象';
      const evidence = a.evidence;
      const keyError = onlyKeys(evidence, EVIDENCE_KEYS, 'evidence');
      if (keyError) return keyError;
      if (typeof evidence.instanceId !== 'string' || !ID_RE.test(evidence.instanceId) || evidence.instanceId.length > 64) return 'evidence.instanceId 不合法';
      if (typeof evidence.activityId !== 'string' || !(PROGRESS_EVIDENCE_ACTIVITY_IDS as readonly string[]).includes(evidence.activityId)) return 'evidence.activityId 不合法';
      if (!isInt(evidence.level, 0, 2)) return 'evidence.level 不合法';
      if (!isStr(evidence.skillId, 1, 64) || !SKILL_ID_RE.test(evidence.skillId)) return 'evidence.skillId 不合法';
      if (checkStringArray(evidence.questionIds, 12, 1, 64, 'evidence.questionIds')) return 'evidence.questionIds 不合法';
      if (!Array.isArray(evidence.answers) || evidence.answers.length > 200) return 'evidence.answers 不合法';
      for (const answer of evidence.answers) {
        if (typeof answer === 'string' ? answer.length < 1 || answer.length > 64 : !isFiniteNum(answer, -1_000_000, 1_000_000)) return 'evidence.answers 条目不合法';
      }
      if (!isFiniteNum(evidence.misses, 0, 1_000_000) || !isFiniteNum(evidence.hints, 0, 1_000_000)) return 'evidence.misses 或 hints 不合法';
      if (evidence.questBound !== undefined && !isBool(evidence.questBound)) return 'evidence.questBound 不合法';
      return null;
    }
    case 'englishSet': {
      if (!isStr(a.topic, 1, 64)) return 'topic 不合法';
      if (a.mode !== 'word' && a.mode !== 'sentence') return 'mode 不合法';
      if (!isBool(a.independent)) return 'independent 不合法';
      return null;
    }
    case 'shopHelp': {
      if (!isInt(a.round, 0, 1_000_000_000)) return 'round 不合法';
      if (!isInt(a.answer, 0, 99)) return 'answer 不合法';
      if (a.outcome !== 'independent' && a.outcome !== 'hinted') return 'outcome 不合法';
      return null;
    }
    case 'setMasteryControl': {
      if (a.op !== 'maxLevel' && a.op !== 'reset') return 'op 不合法';
      if (a.dimension !== undefined && !isDim(a.dimension)) return 'dimension 不合法';
      if (a.maxLevel !== undefined && !isTier(a.maxLevel)) return 'maxLevel 不合法';
      if (a.op === 'maxLevel' && (a.dimension === undefined || a.maxLevel === undefined)) return 'maxLevel 操作需要 dimension 与 maxLevel';
      if (a.op === 'reset' && a.maxLevel !== undefined) return 'reset 操作不接受 maxLevel';
      return null;
    }
    case 'recordDifficulty': {
      if (!isDim(a.dimension)) return 'dimension 不合法';
      if (!isRecord(a.attempt)) return 'attempt 必须是对象';
      const attempt = a.attempt;
      const keyError = onlyKeys(attempt, ATTEMPT_KEYS, 'attempt');
      if (keyError) return keyError;
      if (!isBool(attempt.independent)) return 'attempt.independent 不合法';
      if (!isInt(attempt.hintsUsed, 0, 1000)) return 'attempt.hintsUsed 不合法';
      if (!isFiniteNum(attempt.elapsedSec, 0, 86_400)) return 'attempt.elapsedSec 不合法';
      if (attempt.usedFinalFallback !== undefined && !isBool(attempt.usedFinalFallback)) return 'attempt.usedFinalFallback 不合法';
      if (attempt.skipped !== undefined && !isBool(attempt.skipped)) return 'attempt.skipped 不合法';
      return null;
    }
    case 'markFirstUseGuideDone':
      return typeof a.guideId === 'string' && GUIDE_ID_RE.test(a.guideId) ? null : 'guideId 不合法';
    case 'gardenBouquet': {
      if (!isStr(a.orderId, 1, 64) || !ID_RE.test(a.orderId)) return 'orderId 不合法';
      if (a.tier !== 1 && a.tier !== 2) return 'tier 不合法';
      if (!isRecord(a.used)) return 'used 必须是对象';
      for (const [key, value] of Object.entries(a.used)) {
        if (!isFlower(key)) return 'used 含未知花种';
        if (!isInt(value, 0, 999)) return 'used 数量不合法';
      }
      if (!isOutcome(a.outcome)) return 'outcome 不合法';
      if (a.skillIds !== undefined && checkStringArray(a.skillIds, 16, 1, 64, 'skillIds')) return 'skillIds 不合法';
      return null;
    }
    case 'startWalkInOrder': {
      if (!isRecord(a.order)) return 'order 必须是对象';
      const order = a.order;
      const keyError = onlyKeys(order, ORDER_KEYS, 'order');
      if (keyError) return keyError;
      if (typeof order.orderId !== 'string' || !ID_RE.test(order.orderId) || order.orderId.length > 64) return 'order.orderId 不合法';
      if (order.commandId !== order.orderId) return 'order.commandId 必须等于 orderId';
      if (order.source !== 'walkin') return 'order.source 不合法';
      if (!isStr(order.npcId, 1, 64)) return 'order.npcId 不合法';
      if (checkItems(order.items, true, 'order.items')) return 'order.items 不合法';
      if (!isStr(order.mathTemplate, 1, 32)) return 'order.mathTemplate 不合法';
      if (!isInt(order.seed, 0, 4_294_967_295)) return 'order.seed 不合法';
      if (!isTier(order.tier)) return 'order.tier 不合法';
      if (!isInt(order.level, 0, 2)) return 'order.level 不合法';
      if (!isPhase(order.phase)) return 'order.phase 不合法';
      if (!isInt(order.completedSteps, 0, 3)) return 'order.completedSteps 不合法';
      if (!isFiniteNum(order.createdAt, 0, 4_102_444_800_000)) return 'order.createdAt 不合法';
      return null;
    }
    case 'advanceWalkInOrder': {
      if (!isStr(a.orderId, 1, 64) || !ID_RE.test(a.orderId)) return 'orderId 不合法';
      if (!isInt(a.completedSteps, 0, 3)) return 'completedSteps 不合法';
      if (!isPhase(a.phase)) return 'phase 不合法';
      return null;
    }
    case 'serveWalkInOrder': {
      if (!isStr(a.orderId, 1, 64) || !ID_RE.test(a.orderId)) return 'orderId 不合法';
      if (checkItems(a.items, false, 'items')) return 'items 不合法';
      if (a.math !== undefined && checkMath(a.math, 'math')) return 'math 不合法';
      return null;
    }
    case 'cancelWalkInOrder':
      return isStr(a.orderId, 1, 64) && ID_RE.test(a.orderId) ? null : 'orderId 不合法';
    case 'orderServed': {
      if (!isStr(a.orderId, 1, 64) || !ID_RE.test(a.orderId)) return 'orderId 不合法';
      if (a.source !== 'walkin' && a.source !== 'quest') return 'source 不合法';
      if (!isStr(a.recipe, 1, 32)) return 'recipe 不合法';
      if (checkStringArray(a.toppings, 8, 1, 32, 'toppings')) return 'toppings 不合法';
      if (a.math !== undefined && checkMath(a.math, 'math')) return 'math 不合法';
      if (a.tier !== undefined && !isTier(a.tier)) return 'tier 不合法';
      return null;
    }
    case 'localOrder': {
      if (!isStr(a.orderId, 1, 64) || !ID_RE.test(a.orderId)) return 'orderId 不合法';
      if (!isTier(a.tier)) return 'tier 不合法';
      if (!isOutcome(a.outcome)) return 'outcome 不合法';
      if (checkStringArray(a.skillIds, 16, 1, 64, 'skillIds')) return 'skillIds 不合法';
      return null;
    }
    case 'orderBonus': {
      if (typeof a.key !== 'string' || a.key.length > 80 || !ID_80_RE.test(a.key)) return 'key 不合法';
      if (!isOutcome(a.outcome)) return 'outcome 不合法';
      return null;
    }
    case 'buy': {
      if (typeof a.kind !== 'string' || !(PROGRESS_BUY_KINDS as readonly string[]).includes(a.kind)) return 'kind 不合法';
      if (!isStr(a.id, 1, 64) || !ID_RE.test(a.id)) return 'id 不合法';
      return null;
    }
    case 'equipWallet':
      return typeof a.tier === 'string' && (PROGRESS_WALLET_TIERS as readonly string[]).includes(a.tier) ? null : 'tier 不合法';
    case 'messageRead': {
      if (!isStr(a.messageId, 1, 64) || !ID_RE.test(a.messageId)) return 'messageId 不合法';
      if (!isStr(a.guideStepKey, 1, 64) || !/^[A-Za-z0-9_:-]+$/.test(a.guideStepKey)) return 'guideStepKey 不合法';
      return null;
    }
    case 'umbrella': {
      if (typeof a.action !== 'string' || !(PROGRESS_UMBRELLA_ACTIONS as readonly string[]).includes(a.action)) return 'action 不合法';
      if (a.slot !== 'left_hand' && a.slot !== 'right_hand') return 'slot 不合法';
      return null;
    }
    default:
      return '未知的进度意图类型';
  }
}

const OPTIONAL_FIELDS: Partial<Record<ProgressIntentType, readonly string[]>> = {
  startQuest: ['seed', 'doneSteps'],
  petAction: ['practice'],
  learning: ['label'],
  setMasteryControl: ['dimension', 'maxLevel'],
  gardenBouquet: ['skillIds'],
  serveWalkInOrder: ['math'],
  orderServed: ['math', 'tier'],
  orderBonus: [],
};

export function isProgressIntentType(type: string): type is ProgressIntentType {
  return typeof type === 'string' && (PROGRESS_INTENT_TYPES as readonly string[]).includes(type);
}

/** 纯形状校验：只检查 type、字段白名单与基本取值范围，不代表业务或目录校验通过。 */
export function validateProgressIntent(input: unknown): ProgressIntentValidation {
  if (!isRecord(input)) return { ok: false, code: 'INVALID_ACTION', message: '意图必须是对象' };
  const type = input.type;
  if (typeof type !== 'string' || !isProgressIntentType(type)) {
    return { ok: false, code: 'INVALID_ACTION', message: '未知的进度意图类型' };
  }
  if (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) {
    return { ok: false, code: 'INVALID_ACTION', message: '意图必须是普通对象' };
  }
  const allowed = ['type', ...PROGRESS_INTENT_FIELDS[type]];
  for (const key of Object.keys(input)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return { ok: false, code: 'INVALID_ACTION', message: `意图包含不允许的键 ${key}` };
    }
    if (!allowed.includes(key)) return { ok: false, code: 'INVALID_ACTION', message: `意图包含未允许的字段 ${key}` };
  }
  const optional = OPTIONAL_FIELDS[type] ?? [];
  if (type === 'setMasteryControl') {
    // dimension / maxLevel 的组合由具体操作校验
  } else {
    for (const field of PROGRESS_INTENT_FIELDS[type]) {
      if (!optional.includes(field) && input[field] === undefined) {
        return { ok: false, code: 'INVALID_ACTION', message: `意图缺少字段 ${field}` };
      }
    }
  }
  const fieldError = validateFields(type, input);
  if (fieldError) return { ok: false, code: 'INVALID_ACTION', message: fieldError };
  return { ok: true, type, action: input as unknown as ProgressIntent };
}
