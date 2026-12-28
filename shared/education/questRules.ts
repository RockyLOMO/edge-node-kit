/**
 * 74 号 §2C T00e：前后端共用的纯任务规则（前置 / 参数替换 / 步骤事件匹配 / 状态转移 / 分支前缀 / stepId 同步与读档映射）。
 *
 * 本文件零环境依赖（不依赖 DOM、网络、存档读写或客户端/服务端模块），只处理传入的结构化数据：
 * - 原 77 个模板的 canStart / evalEvent / advanceQuest 语义与提示文案保持原口径；
 * - 步骤 mapId 仅在其声明时约束可核实的地图（visit/serve/place 取事实自带场景，其它事实取调用方传入的权威 currentMap）；
 * - 一个事件对同一个任务最多推进一个步骤（cook.distinct 的记账在状态转移中执行一次，纯匹配函数无副作用）；
 * - 旧拟人动物别名仅在五个已登记别名上映射到对应真人居民，绝不把未知居民默认成镇长；
 * - stepId 只从模板 steps[stepIndex].stepId 同步（活动步写入、非活动或终态省略），从不反向决定 stepIndex；
 * - 旧档缺失 stepId 的一次性补写只发生在服务端读档规范化；已存在的 stepId 与当前步冲突时不作为推进或交付依据。
 */

export const QUEST_SCENE_IDS = [
  'town', 'home', 'bakery', 'shop', 'album', 'garden',
  'supermarket', 'hair_salon', 'boutique', 'bank', 'english', 'bus_company',
] as const;

/** 可通过门户实际到访的物理地图（album 是手机内只读域，不能作为 mapId 步骤场景） */
export const QUEST_PHYSICAL_MAP_IDS = [
  'town', 'home', 'bakery', 'shop', 'garden',
  'supermarket', 'hair_salon', 'boutique', 'bank', 'english', 'bus_company',
] as const;

export const PLAY_QUEST_MODE_SCENES = {
  sharing: 'bakery',
  bouquet: 'garden',
  sorting: 'home',
  pairs: 'home',
  treasure: 'town',
  puzzle: 'town',
} as const satisfies Readonly<Record<string, string>>;

export const QUEST_FLOWER_IDS = ['rose', 'tulip', 'sunflower', 'lily', 'daisy', 'lavender', 'carnation', 'bluebell'] as const;

export const CASHIER_MATH_TEMPLATES = ['add20', 'change', 'mul', 'share', 'count', 'add100', 'shape', 'measure'] as const;

export const QUEST_STEP_TYPES = [
  'talk', 'visit', 'place', 'dress', 'catwalk', 'cook', 'pay', 'serve', 'buy', 'photo',
  'pet', 'petPlace', 'find', 'interact', 'harvest', 'work', 'activity',
] as const;
export type QuestStepType = (typeof QUEST_STEP_TYPES)[number];

export const QUEST_BUY_KINDS = ['item', 'furniture', 'theme'] as const;
export const QUEST_KINDS = ['story', 'wish', 'challenge'] as const;
export const QUEST_REPEATS = ['once', 'refill'] as const;

export function isQuestStepType(value: unknown): value is QuestStepType {
  return typeof value === 'string' && (QUEST_STEP_TYPES as readonly string[]).includes(value);
}

/** 历史拟人动物任务别名 → 实际真人居民（与 humanNpcs.ts 的 LEGACY_ANIMAL_TO_HUMAN_NPC 一致，shared 侧唯一数据源供两端任务规则复用） */
export const LEGACY_QUEST_NPC_ALIASES: Readonly<Record<string, string>> = {
  mimi: 'claire',
  bear: 'ethan',
  kitty: 'anna',
  fox: 'lily',
  sheep: 'princess',
};

/** 解析任务里出现的居民引用：仅已登记的 5 个旧别名（自有键）指向真人，其余原样返回（不查原型链、未知 ID 不兜底） */
export function resolveQuestNpcId(id: string): string {
  if (!Object.hasOwn(LEGACY_QUEST_NPC_ALIASES, id)) return id;
  return LEGACY_QUEST_NPC_ALIASES[id] ?? id;
}

/** 两个居民引用是否指同一位居民（含旧别名与真人 ID 等价） */
export function sameQuestNpc(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || !a || typeof b !== 'string' || !b) return false;
  return resolveQuestNpcId(a) === resolveQuestNpcId(b);
}

export interface InteractFactRegistration {
  /** 互动事实键（事件里携带的唯一键） */
  readonly key: string;
  /** 允许提交该事实的地图白名单；'*' 表示不限物理地图的固定状态事实（如天气/夜晚指标） */
  readonly maps: readonly string[] | '*';
  /** 该键绑定的真实目标（地图加目标白名单绑定在登记处，不信任客户端自报目标） */
  readonly target: string;
}

/**
 * 显式互动 / 观察事实登记表（服务端权威白名单）。
 * 模板里出现某个字符串绝不等于该事实可提交：只有登记在这里的键才会被 eventIntents 接受，
 * 且必须匹配登记 maps 与步骤 mapId。新增业务观察目标须先在此登记地图与目标，模板只引用已登记动作键。
 */
export const INTERACT_FACT_REGISTRY: readonly InteractFactRegistration[] = [
  { key: 'light:on', maps: ['home'], target: 'light' },
  { key: 'light:off', maps: ['home'], target: 'light' },
  { key: 'sleep', maps: ['home'], target: 'bed' },
  { key: 'wake', maps: ['home'], target: 'bed' },
  { key: 'weather:rainy', maps: '*', target: 'weather' },
  { key: 'time:night', maps: '*', target: 'time' },
  { key: 'town:fountain:observe', maps: ['town'], target: 'fountain' },
  { key: 'supermarket:apple:observe', maps: ['supermarket'], target: 'apple' },
  { key: 'boutique:ribbon:observe', maps: ['boutique'], target: 'ribbon' },
];

const INTERACT_FACT_BY_KEY: ReadonlyMap<string, InteractFactRegistration> = new Map(
  INTERACT_FACT_REGISTRY.map((entry) => [entry.key, entry]),
);

export function interactFactRegistration(key: unknown): InteractFactRegistration | undefined {
  if (typeof key !== 'string' || !key) return undefined;
  return INTERACT_FACT_BY_KEY.get(key);
}

/** 判断某登记互动键能否在指定地图作为事实提交 */
export function interactFactAllowedInMap(key: unknown, currentMap: string): boolean {
  const entry = interactFactRegistration(key);
  if (!entry) return false;
  return entry.maps === '*' || entry.maps.includes(currentMap);
}

// ───────────────────── 结构类型（客户端 QuestTemplate / QuestRecord / GameEvent 与服务端 AnyRecord 均可赋入） ─────────────────────

export interface QuestStepSpec {
  type: string;
  stepId?: string;
  mapId?: string;
  beatId?: string;
  npc?: string;
  scene?: string;
  furniture?: string;
  room?: string;
  subject?: string;
  items?: string[];
  anyChange?: boolean;
  theme?: string;
  recipe?: string;
  toppings?: string[];
  any?: boolean;
  distinct?: boolean;
  templates?: string[];
  optional?: boolean;
  kind?: string;
  maxPrice?: number;
  background?: string;
  actions?: string[];
  relation?: string;
  discovery?: string;
  key?: string;
  flower?: string;
  shop?: string;
  mode?: string;
  tier?: number;
}

export interface QuestPrereqSpec {
  allStories?: readonly string[];
  anyStories?: readonly string[];
}

export interface QuestRewardSpec {
  coins?: readonly number[];
  stars?: number;
  sticker?: string;
  items?: readonly string[];
  unlock?: readonly string[];
}

export type QuestChoiceSpec = string | { label?: string; template: string };

export interface QuestParamSpec {
  name: string;
  pick?: unknown;
}

export interface QuestTemplateSpec {
  id: string;
  kind: string;
  scene: string;
  npc?: string;
  npcPool?: readonly string[];
  title: string;
  summary?: string;
  prereq?: QuestPrereqSpec;
  autoStart?: boolean;
  skippable?: boolean;
  repeat: string;
  chainId?: string;
  tier?: number;
  params?: readonly QuestParamSpec[];
  steps: readonly QuestStepSpec[];
  stepTexts?: readonly string[];
  choiceOf?: readonly QuestChoiceSpec[];
  reward: QuestRewardSpec;
  learning?: { subject: string; from?: string };
}

export interface MutableQuestProgress {
  status: string;
  stepIndex: number;
  stepId?: string;
  stepState: { done: string[]; flag: boolean };
  cooked: string[];
}

export interface QuestEventSpec {
  type: string;
  npc?: string;
  scene?: string;
  furniture?: string;
  room?: string;
  subject?: string;
  theme?: string;
  recipe?: string;
  toppings?: string[];
  templateId?: string;
  kind?: string;
  price?: number;
  background?: string;
  action?: string;
  relation?: string;
  key?: string;
  discovery?: string;
  flower?: string;
  shop?: string;
  mode?: string;
}

export interface QuestStartCheck {
  ok: boolean;
  reason?: string;
}

// ───────────────────── 参数替换 ─────────────────────

type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

/** 把步骤 / 文案里的 $参数 替换成具体值（仅替换整个以 $ 开头的字符串值，语义与原两端 substitute 完全一致） */
export function substituteParams<T>(value: T, params: Readonly<Record<string, string>>): T {
  if (typeof value === 'string') {
    return (value.startsWith('$') ? (params[value.slice(1)] ?? value) : value) as unknown as T;
  }
  if (Array.isArray(value)) return value.map((v) => substituteParams(v, params)) as unknown as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, JsonValue>)) out[k] = substituteParams(v, params);
    return out as unknown as T;
  }
  return value;
}

// ───────────────────── 前置与 canStart ─────────────────────

export function storyDoneInFlags(storyFlags: Readonly<Record<string, unknown>> | undefined, templateId: string): boolean {
  return Boolean(storyFlags && storyFlags[`done:${templateId}`]);
}

/** 直接前置 id（allStories + anyStories 去重保序） */
export function prereqStoryIds(prereq: QuestPrereqSpec | undefined): string[] {
  if (!prereq) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of [prereq.allStories, prereq.anyStories]) {
    if (!Array.isArray(list)) continue;
    for (const id of list) {
      if (typeof id === 'string' && id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

/** 共同前置 allStories 与可选前置 anyStories 是否满足 */
export function checkStoryPrereqs(
  prereq: QuestPrereqSpec | undefined,
  isStoryDone: (templateId: string) => boolean,
): QuestStartCheck {
  const all = prereq?.allStories;
  if (Array.isArray(all) && all.some((id) => !isStoryDone(id))) {
    return { ok: false, reason: '前面的故事还没完成' };
  }
  const any = prereq?.anyStories;
  if (Array.isArray(any) && any.length && !any.some((id) => isStoryDone(id))) {
    return { ok: false, reason: '前面的故事还没完成' };
  }
  return { ok: true };
}

export interface CanStartQuestArgs {
  template: QuestTemplateSpec;
  quests: readonly { kind?: unknown; templateId?: unknown; status?: unknown }[];
  storyFlags: Readonly<Record<string, unknown>>;
  maxActiveWishes: number;
  sceneUnlocked: (sceneId: string) => { ok: boolean; hint: string };
  playQuestScenes?: Readonly<Record<string, string>>;
}

/** 与原两端 canStart 同口径的前置、重复规则、心愿上限与场景开放检查 */
export function canStartQuest(args: CanStartQuestArgs): QuestStartCheck {
  const { template, quests, storyFlags, maxActiveWishes, sceneUnlocked } = args;
  const no = (reason: string): QuestStartCheck => ({ ok: false, reason });
  if (template.kind === 'wish') {
    const wishes = quests.filter((q) => q.kind === 'wish' && q.status === 'active');
    if (wishes.length >= maxActiveWishes) return no('心愿板满了，先完成或换掉一个心愿吧');
    if (wishes.some((q) => q.templateId === template.id)) return no('这个心愿已经在心愿板上啦');
  } else if (template.repeat === 'once') {
    if (storyDoneInFlags(storyFlags, template.id)) return no('这个故事已经完成啦');
    if (quests.some((q) => q.templateId === template.id && q.status === 'active')) return no('这个故事正在进行中');
  }
  const scene = sceneUnlocked(template.scene);
  if (!scene.ok) return no(scene.hint);
  const modeScenes: Readonly<Record<string, string>> = args.playQuestScenes ?? PLAY_QUEST_MODE_SCENES;
  for (const step of template.steps) {
    if (step.type !== 'activity') continue;
    const mode = typeof step.mode === 'string' ? step.mode : '';
    const mappedScene = Object.hasOwn(modeScenes, mode) ? modeScenes[mode] : undefined;
    const activityScene = sceneUnlocked(mappedScene ?? '');
    if (!activityScene.ok) return no(activityScene.hint);
  }
  return checkStoryPrereqs(template.prereq, (id) => storyDoneInFlags(storyFlags, id));
}

/** 步骤里的 subject："npc" 指这个任务自己的居民，"self" 指玩家，其它值是具体居民 id */
export function questSubjectOf(step: { subject?: string }, quest: { npc?: string }): string {
  if (step.subject === 'npc') return quest.npc || 'self';
  return step.subject ?? 'self';
}

// ───────────────────── 步骤匹配与状态转移 ─────────────────────

/**
 * 步骤 mapId 约束（仅 step.mapId 声明时生效；未声明 mapId 的旧步骤完全保持原 77 行为）：
 * - visit / serve 事实自带目标场景 event.scene（服务端 visit 只由验证过的切图产生）；
 * - place 事实自带房间 room；
 * - talk / interact / find / catwalk 等事实的位置取调用方提供的权威 currentMap；未提供时拒绝匹配 mapId 约束步骤。
 */
export function stepLocationMatchesEvent(
  step: QuestStepSpec,
  event: QuestEventSpec,
  currentMap?: string,
): boolean {
  const requiredMap = typeof step.mapId === 'string' && step.mapId ? step.mapId : undefined;
  if (!requiredMap) return true;
  let actualMap: string | undefined = currentMap;
  if (event.type === 'visit' || event.type === 'serve') {
    actualMap = typeof event.scene === 'string' ? event.scene : undefined;
  } else if (event.type === 'place' && currentMap === undefined) {
    actualMap = typeof event.room === 'string' ? event.room : undefined;
  }
  return actualMap !== undefined && actualMap === requiredMap;
}

/**
 * 纯事件匹配（不修改 quest / stepState）：判断事件能否满足当前步骤。
 * cook.distinct 的已做记录由 advanceQuestRecord 在确认推进一步时原子追加。
 */
export function matchesStepEvent(
  step: QuestStepSpec,
  quest: { npc?: string; cooked?: readonly string[] },
  event: QuestEventSpec,
  context?: { currentMap?: string },
): boolean {
  if (!step || !event) return false;
  const typeMatches = step.type === event.type || (step.type === 'pay' && step.optional === true && event.type === 'serve');
  if (!typeMatches) return false;
  if (!stepLocationMatchesEvent(step, event, context?.currentMap)) return false;
  switch (step.type) {
    case 'talk':
      return sameQuestNpc(event.npc, step.npc);
    case 'visit':
      return event.scene === step.scene;
    case 'place':
      return (!step.furniture || event.furniture === step.furniture) && (!step.room || event.room === step.room);
    case 'dress':
      return Boolean(step.anyChange) && event.subject === questSubjectOf(step, quest);
    case 'catwalk':
      return event.theme === step.theme;
    case 'cook': {
      if (!step.any && step.recipe !== undefined && step.recipe !== event.recipe) return false;
      const toppings = Array.isArray(event.toppings) ? event.toppings : [];
      if (Array.isArray(step.toppings) && step.toppings.some((t) => !toppings.includes(t))) return false;
      if (step.distinct && Array.isArray(quest.cooked) && typeof event.recipe === 'string' && quest.cooked.includes(event.recipe)) return false;
      return true;
    }
    case 'pay': {
      if (event.type === 'pay') {
        return !step.templates || (typeof event.templateId === 'string' && step.templates.includes(event.templateId));
      }
      return Boolean(step.optional) && event.type === 'serve' && event.scene === 'bakery';
    }
    case 'serve':
      return event.scene === step.scene;
    case 'buy':
      return event.kind === step.kind && (step.maxPrice === undefined || (typeof event.price === 'number' && event.price <= step.maxPrice));
    case 'photo':
      return step.background === undefined || event.background === step.background;
    case 'pet':
      return !step.actions || (typeof event.action === 'string' && step.actions.includes(event.action));
    case 'petPlace':
      return event.furniture === step.furniture && event.relation === step.relation;
    case 'interact':
      return event.key === step.key && interactFactRegistration(event.key) !== undefined;
    case 'find':
      return event.discovery === step.discovery;
    case 'harvest':
      return event.flower === step.flower;
    case 'work':
      return !step.shop || event.shop === step.shop;
    case 'activity':
      return event.mode === step.mode;
    default:
      return false;
  }
}

function activeStepIdAt(index: number, steps: readonly QuestStepSpec[]): string | undefined {
  const candidate = steps[index]?.stepId;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
}

/**
 * 同步任务记录上的活动 stepId（不改 stepIndex）：
 * active 且 stepIndex 在步骤范围内 → 该步声明的稳定 stepId；否则删除 stepId（终态与非活动一律省略）。
 * 返回是否实际改动了 stepId。
 */
export function syncQuestStepId(
  quest: { status?: unknown; stepIndex?: unknown; stepId?: unknown },
  steps: readonly QuestStepSpec[],
): boolean {
  const index = quest.stepIndex;
  const activeIndex =
    quest.status === 'active' && typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < steps.length
      ? index
      : -1;
  const next = activeIndex >= 0 ? activeStepIdAt(activeIndex, steps) : undefined;
  if (next === undefined) {
    if (Object.prototype.hasOwnProperty.call(quest, 'stepId')) {
      delete quest.stepId;
      return true;
    }
    return false;
  }
  if (quest.stepId !== next) {
    quest.stepId = next;
    return true;
  }
  return false;
}

/**
 * 提交可信流程（接取 / 跳步 / 合法推进）产生的游标：
 * 仅当 active 记录恰好到达非空步骤末尾（steps.length > 0 且 stepIndex === steps.length）时置 status='completed'，
 * 随后调用 syncQuestStepId 同步 stepId；返回 void。
 */
export function commitQuestCursor(
  quest: { status?: unknown; stepIndex?: unknown; stepId?: unknown },
  steps: readonly QuestStepSpec[],
): void {
  if (quest.status === 'active' && steps.length > 0 && quest.stepIndex === steps.length) {
    quest.status = 'completed';
  }
  syncQuestStepId(quest, steps);
}

export interface AdvanceQuestRecordArgs {
  quest: MutableQuestProgress;
  steps: readonly QuestStepSpec[];
  event?: QuestEventSpec;
  currentMap?: string;
  /** 持久化状态步骤检查（dress.items / find）：返回 boolean 表示已判定；返回 undefined 表示非状态步骤。允许写入 state.done / state.flag */
  evalStateStep?: (step: QuestStepSpec, state: { done: string[]; flag: boolean }) => boolean | undefined;
}

/**
 * 推进一个任务记录（与原两端 advanceQuest 主循环同口径，并同步 stepId）：
 * - 仅处理 active 记录；一个 event 对同一任务最多消费一次；
 * - stepId 只由 stepIndex 单向同步，从不反推 stepIndex；若已携带的 stepId 与当前步声明不一致（两字段冲突），
 *   不推进、不完成、不改写 stepId，绝不拿不匹配的 stepId 当推进或交付依据；
 * - 非整数、负数、达到或超过 steps.length 或空步骤模板等非法索引进入时一律拒绝推进，保持 status / stepIndex 原样并省略 stepId，
 *   绝不因读档越界或末端游标自动完成；仅本次循环内经事件 / 状态满足正常推进到非空 steps.length 末尾才用 commitQuestCursor
 *   置 status='completed'（接取预跳与跳步末端由各自可信边界显式调用 commitQuestCursor）；
 * - 状态满足步骤（换装已穿好 / 发现已达成）可连续跨过状态步，但事件本身仍只消费一次；
 * - 终态一律省略 stepId（奖励结算仍由各自边界的 settle / completeQuest 完成）。
 */
export function advanceQuestRecord(args: AdvanceQuestRecordArgs): boolean {
  const { quest, steps, event, currentMap, evalStateStep } = args;
  if (quest.status !== 'active') {
    return syncQuestStepId(quest, steps);
  }
  if (
    !Number.isInteger(quest.stepIndex) ||
    quest.stepIndex < 0 ||
    quest.stepIndex >= steps.length ||
    steps.length === 0
  ) {
    return syncQuestStepId(quest, steps);
  }
  if (quest.stepId !== undefined && quest.stepId !== activeStepIdAt(quest.stepIndex, steps)) {
    return false;
  }
  let changed = false;
  let pending = event;
  for (let guard = 0; quest.stepIndex < steps.length && guard < 64; guard++) {
    const step = steps[quest.stepIndex];
    if (!step) break;
    const state = quest.stepState ?? (quest.stepState = { done: [], flag: false });
    let satisfied = false;
    if (evalStateStep) {
      const stateResult = evalStateStep(step, state);
      if (typeof stateResult === 'boolean') satisfied = stateResult;
    }
    if (!satisfied && pending && matchesStepEvent(step, quest, pending, { currentMap })) {
      if (step.type === 'cook' && step.distinct && typeof pending.recipe === 'string') {
        if (!Array.isArray(quest.cooked)) quest.cooked = [];
        quest.cooked.push(pending.recipe);
      }
      pending = undefined;
      satisfied = true;
    }
    if (!satisfied) break;
    quest.stepIndex += 1;
    quest.stepState = { done: [], flag: false };
    changed = true;
  }
  const statusBefore = quest.status;
  const stepIdBefore = quest.stepId;
  commitQuestCursor(quest, steps);
  if (quest.status !== statusBefore || quest.stepId !== stepIdBefore) changed = true;
  return changed;
}

/** 任务固定顺序：故事在前、心愿其次、挑战最后，同类按开始时间、questId 排序（原地排序并返回同一数组） */
export function orderQuestRecords<T extends { kind?: string; createdAt?: number; questId?: string }>(quests: T[]): T[] {
  const rank: Record<string, number> = { story: 0, wish: 1, challenge: 2 };
  return quests.sort(
    (a, b) =>
      (rank[String(a.kind)] ?? 9) - (rank[String(b.kind)] ?? 9) ||
      (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) ||
      (String(a.questId) < String(b.questId) ? -1 : String(a.questId) > String(b.questId) ? 1 : 0),
  );
}

// ───────────────────── 分支步骤前缀（忽略 stepId / beatId 元数据） ─────────────────────

const STEP_META_KEYS = new Set(['stepId', 'beatId']);

function deepValueEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!deepValueEqual(a[i], b[i])) return false;
    return true;
  }
  if (typeof a !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(right, key) || !deepValueEqual(left[key], right[key])) return false;
  }
  return true;
}

/**
 * 比较两个步骤的可执行语义是否相同：忽略 stepId 与 beatId（不同模板的步骤有各自稳定 stepId，
 * 分支接续按步骤动作/对象/场景语义比较，不能因为 stepId 不同而丢失共同前缀）。
 */
export function stepsSemanticallyEqual(a: unknown, b: unknown): boolean {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) {
    return deepValueEqual(a, b);
  }
  const strip = (obj: object): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) if (!STEP_META_KEYS.has(key)) out[key] = value;
    return out;
  };
  return deepValueEqual(strip(a), strip(b));
}

function choiceReferencesTemplate(choiceOf: unknown, targetId: string): boolean {
  if (!Array.isArray(choiceOf)) return false;
  return choiceOf.some((choice) =>
    choice === targetId || (typeof choice === 'object' && choice !== null && (choice as { template?: unknown }).template === targetId),
  );
}

export interface BranchPrefixTemplateLike {
  id: string;
  kind?: string;
  steps?: unknown;
  choiceOf?: unknown;
}

/**
 * 由服务端目录推导分支故事接取时已完成的相同步骤前缀（绝不信任客户端 doneSteps）：
 * 只统计「已完成且 choiceOf 指向本模板」的父故事与目标模板之间连续相同的步骤前缀最大值。
 */
export function completedBranchPrefixSteps(
  template: { id: string; kind?: string; steps?: unknown },
  candidateParents: Iterable<BranchPrefixTemplateLike>,
  isStoryDone: (templateId: string) => boolean,
): number {
  if (template.kind !== 'story') return 0;
  const targetId = String(template.id);
  const targetSteps = Array.isArray(template.steps) ? template.steps : [];
  if (!targetSteps.length) return 0;
  let best = 0;
  for (const parent of candidateParents) {
    if (!parent || parent.id === targetId) continue;
    if (!isStoryDone(String(parent.id))) continue;
    if (!choiceReferencesTemplate(parent.choiceOf, targetId)) continue;
    const parentSteps = Array.isArray(parent.steps) ? parent.steps : [];
    let prefix = 0;
    while (
      prefix < parentSteps.length &&
      prefix < targetSteps.length &&
      stepsSemanticallyEqual(parentSteps[prefix], targetSteps[prefix])
    ) {
      prefix += 1;
    }
    if (prefix > best) best = prefix;
  }
  return best;
}

// ───────────────────── 服务端读档一次性 stepId 映射（唯一授权迁移） ─────────────────────

/**
 * 服务端权威读档一次性 stepId 补写（用户授权的唯一迁移，原地修传入的克隆数组）：
 * - 仅当记录 status === 'active'、stepId 缺失（undefined）、模板已知且含 steps 数组、
 *   且 stepIndex 为模板有效范围内整数时，用 activeStepIdAt(stepIndex, steps) 补写当前步声明的稳定 stepId；
 * - 其它一切记录原样忽略：不改写已存在的 stepId（含与当前步冲突的值，交由 advanceQuestRecord 拒绝推进），
 *   不清理非 active 或越界记录，也不改 status、stepIndex、stepState、cooked 等任何其它字段。
 * 返回本次实际补写的任务条数（重复执行第二次返回 0，幂等）。
 */
export function normalizeLoadedQuestRecords(
  quests: unknown,
  templatesById: ReadonlyMap<string, { steps?: readonly QuestStepSpec[] }>,
): number {
  if (!Array.isArray(quests)) return 0;
  let changedCount = 0;
  for (const entry of quests) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const q = entry as Record<string, unknown>;
    if (q.status !== 'active' || q.stepId !== undefined) continue;
    const template = typeof q.templateId === 'string' ? templatesById.get(q.templateId) : undefined;
    if (!template || !Array.isArray(template.steps)) continue;
    const steps = template.steps;
    const index = q.stepIndex;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= steps.length) continue;
    const stepId = activeStepIdAt(index, steps);
    if (stepId === undefined) continue;
    q.stepId = stepId;
    changedCount += 1;
  }
  return changedCount;
}
