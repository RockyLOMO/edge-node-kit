/**
 * Shared, environment-independent quest indexes. Templates are validated once by
 * the client and server content loaders; the same template objects are indexed,
 * without copying or mutating them.
 *
 * Indexes (same contract as shared by client content.ts):
 * - byId: templateId → template
 * - byNpc: canonical resident ID resolveQuestNpcId(template.npc) and resolveQuestNpcId(each npcPool entry)
 *   → templates (legacy aliases share the real resident's bucket; no duplicate templates per resident and no separate alias keys)
 * - byEvent: step action type (talk, interact, visit, ...) → step entries { template, templateId, stepIndex, stepId, step }
 * - byPrerequisite: prerequisite story ID → dependent templates
 * Additional indexes and graph/target/reward/registry checks are additive and validated once at build time.
 */
import {
  CASHIER_MATH_TEMPLATES,
  PLAY_QUEST_MODE_SCENES,
  QUEST_BUY_KINDS,
  QUEST_FLOWER_IDS,
  QUEST_PHYSICAL_MAP_IDS,
  QUEST_SCENE_IDS,
  interactFactRegistration,
  isQuestStepType,
  prereqStoryIds,
  resolveQuestNpcId,
  sameQuestNpc,
  type QuestStepSpec,
} from './questRules.ts';

export interface QuestCatalogStep {
  type: string;
  stepId?: string;
  mapId?: string;
  beatId?: string;
  npc?: string;
}

/** 居民专属回忆道具白名单（唯一数据源，prop 校验由此派生，不在各处散落字面量判断） */
export const RESIDENT_MEMORY_PROPS = ['routeMap', 'apple', 'swatch', 'litWindow'] as const;
export type ResidentMemoryProp = (typeof RESIDENT_MEMORY_PROPS)[number];

const RESIDENT_MEMORY_PROP_SET: ReadonlySet<string> = new Set(RESIDENT_MEMORY_PROPS);

export const isResidentMemoryProp = (value: unknown): value is ResidentMemoryProp =>
  typeof value === 'string' && RESIDENT_MEMORY_PROP_SET.has(value);

/** npcs.json 中某位居民 memories 数组里的专属回忆记录（尾声交付对白与收尾道具） */
export interface ResidentMemory {
  beatId: string;
  en: string;
  zh: string;
  prop: ResidentMemoryProp;
}

/** beatId → 回忆内容与所属真实居民 npcId 的只读索引 */
export type ResidentMemoryIndex = ReadonlyMap<string, ResidentMemory & { npcId: string }>;

/** buildResidentMemoryIndex 输入行：接受原始 JSON / 服务端 AnyRecord / 前端 NpcDef，运行时统一校验 */
export interface ResidentMemorySourceRow {
  readonly id?: unknown;
  readonly memories?: unknown;
}

export interface QuestCatalogTemplate {
  id: string;
  npc?: string;
  npcPool?: readonly string[];
  prereq?: {
    allStories?: readonly string[];
    anyStories?: readonly string[];
  };
  steps: readonly QuestCatalogStep[];
  choiceOf?: readonly { template: string }[];
}

/** A step that an event may advance; consumers also check their active stepIndex. */
export interface QuestCatalogEvent<T extends QuestCatalogTemplate> {
  readonly template: T;
  readonly templateId: string;
  readonly stepIndex: number;
  readonly stepId?: string;
  readonly step: T['steps'][number];
}

export interface QuestCatalog<T extends QuestCatalogTemplate> {
  readonly templates: readonly T[];
  readonly byId: Map<string, T>;
  /** Indexed by real resident identity resolveQuestNpcId(npc / npcPool entry), without duplicate templates per resident. */
  readonly byNpc: Map<string, T[]>;
  /** Keyed by step action type (talk, interact, visit, ...). */
  readonly byEvent: Map<string, QuestCatalogEvent<T>[]>;
  /** Keyed by a prerequisite story ID; values are the templates depending on it. */
  readonly byPrerequisite: Map<string, T[]>;
  /** 按模板 scene 字段索引（声明了合法 scene 字符串的模板） */
  readonly byScene: Map<string, T[]>;
  /** 按任务线 chainId 索引 */
  readonly byChain: Map<string, T[]>;
  /** 全局稳定 stepId → 步骤条目（含 template / stepIndex / step） */
  readonly byStepId: Map<string, QuestCatalogEvent<T>>;
  /** templateId → 直接前置故事 ID（allStories + anyStories 保序，原始列表含重复时保持原依赖去重后的结果） */
  readonly prerequisites: Map<string, string[]>;
  /** choiceOf 父模板 → 分支子模板列表 */
  readonly choiceBranches: Map<string, T[]>;
  /** choiceOf 分支子模板 ID → 父模板 ID 列表 */
  readonly choiceParents: Map<string, string[]>;
}

export interface QuestCatalogOptions {
  /** 步骤 mapId 允许集合（默认 11 个可通行物理地图 SceneId，不含手机只读 album） */
  mapIds?: Iterable<string>;
  /** 模板 scene 允许集合（默认 12 个 SceneId） */
  sceneIds?: Iterable<string>;
  /** 为 true 时要求每一步都声明符合存档 schema 的 stepId；默认 true（生产目录必须带稳定 stepId），显式传 false 才只校验已声明的 stepId */
  requireStepIds?: boolean;
  /**
   * 由 buildResidentMemoryIndex 构建的居民回忆索引。
   * 任一步骤声明 beatId 时，必须提供本索引且 beatId 命中、步骤为 talk 且 npc 指向该回忆所属居民；
   * 未声明 beatId 的模板不受影响。
   */
  residentMemories?: ResidentMemoryIndex;
}

export class QuestCatalogError extends Error {
  readonly errors: string[];
  constructor(errors: readonly string[]) {
    super(`Quest catalog:\n- ${errors.join('\n- ')}`);
    this.name = 'QuestCatalogError';
    this.errors = [...errors];
  }
}

const REWARD_KEYS = new Set(['coins', 'stars', 'sticker', 'items', 'unlock']);
const PREREQ_FIELDS = new Set(['allStories', 'anyStories']);

/** 安全标识符语法（stepId / beatId / npcId 共用；不假设任何字面 ID 或前缀） */
const SAFE_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;

/** 与 shared/save/save-schema.ts 的 QUEST.stepId（str(128, ...)）一致，确保 stepId 可直接写入存档 */
const STEP_ID_RE = SAFE_ID_RE;

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isObj = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!isObj(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * 从居民内容行（如 npcs.json 的 npcs 数组）一次校验并构建 beatId → 回忆索引。
 * 严格规则：行 id 与 memory.beatId 须符合安全标识符语法；beatId 全局唯一（NPC 行 id 亦不得重复）；
 * en / zh 非空；prop 属于 RESIDENT_MEMORY_PROPS；memories 声明时必须为数组。
 * 任一违规抛出 QuestCatalogError（含全部 errors），绝不静默丢弃或兜底。
 */
export function buildResidentMemoryIndex(rows: Iterable<ResidentMemorySourceRow>): ResidentMemoryIndex {
  if (!rows || typeof (rows as Iterable<unknown>)[Symbol.iterator] !== 'function') {
    throw new QuestCatalogError(['resident memory source rows must be an iterable of NPC records']);
  }
  const errors: string[] = [];
  const index = new Map<string, ResidentMemory & { npcId: string }>();
  const seenNpcIds = new Set<string>();
  const seenBeatIds = new Set<string>();

  let rowIndex = 0;
  for (const rawRow of rows) {
    const rowLabel = `npcs[${rowIndex}]`;
    rowIndex += 1;
    if (!isObj(rawRow)) {
      errors.push(`${rowLabel} must be an NPC record object with a valid id`);
      continue;
    }
    const npcId = rawRow.id;
    if (typeof npcId !== 'string' || !SAFE_ID_RE.test(npcId)) {
      errors.push(`${rowLabel} has an invalid or empty NPC id "${String(npcId)}"`);
      continue;
    }
    if (seenNpcIds.has(npcId)) {
      errors.push(`duplicate NPC id "${npcId}" in resident memory rows`);
      continue;
    }
    seenNpcIds.add(npcId);

    const memories = rawRow.memories;
    if (memories === undefined) continue;
    if (!Array.isArray(memories)) {
      errors.push(`npc "${npcId}" memories must be an array when present`);
      continue;
    }

    memories.forEach((rawMemory, memoryIndex) => {
      const where = `npc "${npcId}" memories[${memoryIndex}]`;
      if (!isObj(rawMemory)) {
        errors.push(`${where} must be a memory object`);
        return;
      }
      const beatId = rawMemory.beatId;
      const en = rawMemory.en;
      const zh = rawMemory.zh;
      const prop = rawMemory.prop;

      let beatIdValid = true;
      if (typeof beatId !== 'string' || !SAFE_ID_RE.test(beatId)) {
        errors.push(`${where} has an invalid or empty beatId "${String(beatId)}"`);
        beatIdValid = false;
      } else if (seenBeatIds.has(beatId)) {
        errors.push(`${where} has duplicate beatId "${beatId}"`);
        beatIdValid = false;
      } else {
        seenBeatIds.add(beatId);
      }

      const enValid = nonEmptyString(en);
      const zhValid = nonEmptyString(zh);
      const propValid = isResidentMemoryProp(prop);
      if (!enValid) errors.push(`${where} (beatId "${String(beatId)}") has empty or invalid en text`);
      if (!zhValid) errors.push(`${where} (beatId "${String(beatId)}") has empty or invalid zh text`);
      if (!propValid) errors.push(`${where} (beatId "${String(beatId)}") has unsupported prop "${String(prop)}"`);

      if (beatIdValid && enValid && zhValid && propValid && typeof beatId === 'string') {
        index.set(beatId, { beatId, en, zh, prop, npcId });
      }
    });
  }

  if (errors.length) throw new QuestCatalogError(errors);
  return index;
}

function pushList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** 收集模板校验错误（返回非空数组即校验失败）；与 buildQuestCatalog 分离，便于审计一次性拿到全部问题 */
export function validateQuestCatalog<T extends QuestCatalogTemplate>(
  templates: Iterable<T>,
  npcIds: Iterable<string>,
  options?: QuestCatalogOptions,
): string[] {
  return validateEntries([...templates], new Set(npcIds), options);
}

function validateEntries<T extends QuestCatalogTemplate>(
  entries: readonly T[],
  knownNpcs: ReadonlySet<string>,
  options?: QuestCatalogOptions,
): string[] {
  const errors: string[] = [];
  const fail = (message: string): void => {
    errors.push(message);
  };
  const mapIds = new Set(options?.mapIds ?? QUEST_PHYSICAL_MAP_IDS);
  const sceneIds = new Set(options?.sceneIds ?? QUEST_SCENE_IDS);
  const requireStepIds = options?.requireStepIds !== false;
  const isKnownNpc = (id: string): boolean => knownNpcs.has(resolveQuestNpcId(id));

  const byId = new Map<string, T>();
  const seenStepIds = new Map<string, { templateId: string; stepIndex: number }>();
  const prerequisites = new Map<string, string[]>();
  const branches: Array<{ source: string; target: string }> = [];

  const checkNpc = (id: unknown, templateId: string, where: string): void => {
    if (!nonEmptyString(id)) {
      fail(`quest "${templateId}" has an invalid NPC in ${where}`);
      return;
    }
    if (!isKnownNpc(id)) fail(`quest "${templateId}" references unknown NPC "${id}" in ${where}`);
  };

  for (const raw of entries) {
    if (!raw || typeof raw !== 'object' || !nonEmptyString(raw.id)) {
      fail('every quest template must have a non-empty id');
      continue;
    }
    const template = raw;
    const templateId = template.id;
    if (byId.has(templateId)) fail(`duplicate quest id "${templateId}"`);
    else byId.set(templateId, template);

    const rec = template as unknown as Record<string, unknown>;
    if (rec.scene !== undefined && (typeof rec.scene !== 'string' || !sceneIds.has(rec.scene))) {
      fail(`quest "${templateId}" has invalid scene "${String(rec.scene)}"`);
    }
    if (rec.chainId !== undefined && !nonEmptyString(rec.chainId)) fail(`quest "${templateId}" has invalid chainId`);
    if (rec.title !== undefined && (typeof rec.title !== 'string' || !rec.title.trim())) {
      fail(`quest "${templateId}" has invalid title`);
    }
    if (rec.stepTexts !== undefined && (!Array.isArray(rec.stepTexts) || rec.stepTexts.some((x) => typeof x !== 'string'))) {
      fail(`quest "${templateId}" has invalid stepTexts`);
    }

    const paramNames = new Set<string>();
    if (rec.params !== undefined) {
      if (!Array.isArray(rec.params)) fail(`quest "${templateId}" has invalid params`);
      else {
        for (const p of rec.params) {
          if (!isObj(p) || typeof p.name !== 'string' || !p.name) fail(`quest "${templateId}" has invalid param name`);
          else if (paramNames.has(p.name)) fail(`quest "${templateId}" has duplicate param "${p.name}"`);
          else paramNames.add(p.name);
        }
      }
    }
    const checkParamRef = (value: unknown, stepIndex: number): void => {
      if (typeof value !== 'string' || !value.startsWith('$')) return;
      if (rec.params !== undefined && !paramNames.has(value.slice(1))) {
        fail(`quest "${templateId}" references undeclared param "${value}" at step ${stepIndex}`);
      }
    };

    if (!Array.isArray(template.steps) || template.steps.length === 0) {
      fail(`quest "${templateId}" has empty steps`);
    } else {
      template.steps.forEach((step, stepIndex) => {
        if (!step || typeof step !== 'object' || !isQuestStepType(step.type)) {
          fail(`quest "${templateId}" has unknown action type at step ${stepIndex}`);
          return;
        }
        if (step.stepId !== undefined) {
          if (typeof step.stepId !== 'string' || !STEP_ID_RE.test(step.stepId)) {
            fail(`quest "${templateId}" has an invalid stepId at step ${stepIndex}`);
          } else {
            const previous = seenStepIds.get(step.stepId);
            if (previous) {
              fail(`duplicate stepId "${step.stepId}" in "${templateId}" and "${previous.templateId}"`);
            } else {
              seenStepIds.set(step.stepId, { templateId, stepIndex });
            }
          }
        } else if (requireStepIds) {
          fail(`quest "${templateId}" is missing stepId at step ${stepIndex}`);
        }

        if (step.mapId !== undefined && (typeof step.mapId !== 'string' || !mapIds.has(step.mapId))) {
          fail(`quest "${templateId}" has invalid mapId at step ${stepIndex}: ${String(step.mapId)}`);
        }
        if (step.beatId !== undefined) {
          if (!nonEmptyString(step.beatId) || !SAFE_ID_RE.test(step.beatId)) {
            fail(`quest "${templateId}" has invalid beatId at step ${stepIndex}`);
          } else {
            const memory = options?.residentMemories?.get(step.beatId);
            if (!memory) {
              fail(`quest "${templateId}" has beatId "${step.beatId}" missing from resident memories at step ${stepIndex}`);
            } else {
              if (!nonEmptyString(memory.en) || !nonEmptyString(memory.zh) || !isResidentMemoryProp(memory.prop)) {
                fail(`quest "${templateId}" beatId "${step.beatId}" resolves to an invalid resident memory at step ${stepIndex}`);
              }
              if (step.type !== 'talk') {
                fail(`quest "${templateId}" beatId "${step.beatId}" must reference a talk step at step ${stepIndex}`);
              }
              if (
                !nonEmptyString(step.npc) ||
                !isKnownNpc(step.npc) ||
                !isKnownNpc(memory.npcId) ||
                !sameQuestNpc(step.npc, memory.npcId)
              ) {
                fail(`quest "${templateId}" beatId "${step.beatId}" points to wrong resident "${String(step.npc)}" or nonmatching memory owner "${memory.npcId}" at step ${stepIndex}`);
              }
            }
          }
        }

        const s = step as unknown as QuestStepSpec & Record<string, unknown>;
        if (step.type === 'talk' && !(typeof step.npc === 'string' && step.npc.startsWith('$'))) {
          checkNpc(step.npc, templateId, `step ${stepIndex}`);
        }

        switch (step.type) {
          case 'visit':
          case 'serve': {
            if (s.scene === undefined) {
              fail(`quest "${templateId}" is missing scene at step ${stepIndex}`);
            } else if (typeof s.scene !== 'string' || !s.scene) {
              fail(`quest "${templateId}" has invalid scene at step ${stepIndex}`);
            } else if (s.scene.startsWith('$')) {
              checkParamRef(s.scene, stepIndex);
            } else {
              if (!sceneIds.has(s.scene)) fail(`quest "${templateId}" has unknown scene "${s.scene}" at step ${stepIndex}`);
              if (typeof s.mapId === 'string' && s.mapId !== s.scene) {
                fail(`quest "${templateId}" has wrong mapId "${s.mapId}" for scene "${s.scene}" at step ${stepIndex}`);
              }
            }
            break;
          }
          case 'interact': {
            if (typeof s.key !== 'string' || !s.key) {
              fail(`quest "${templateId}" has invalid interact key at step ${stepIndex}`);
              break;
            }
            if (s.key.startsWith('$')) {
              checkParamRef(s.key, stepIndex);
              break;
            }
            const reg = interactFactRegistration(s.key);
            if (!reg) {
              fail(`quest "${templateId}" references unregistered observation key "${s.key}" at step ${stepIndex}`);
            } else if (typeof s.mapId === 'string' && reg.maps !== '*' && !reg.maps.includes(s.mapId)) {
              fail(`quest "${templateId}" has wrong mapId "${s.mapId}" for observation key "${s.key}" at step ${stepIndex}`);
            }
            break;
          }
          case 'work':
            if (s.shop !== undefined && (typeof s.shop !== 'string' || (!s.shop.startsWith('$') && !sceneIds.has(s.shop)))) {
              fail(`quest "${templateId}" has invalid shop scene at step ${stepIndex}`);
            }
            break;
          case 'activity':
            if (typeof s.mode !== 'string' || !Object.prototype.hasOwnProperty.call(PLAY_QUEST_MODE_SCENES, s.mode) || (s.tier !== undefined && s.tier !== 1 && s.tier !== 2 && s.tier !== 3)) {
              fail(`quest "${templateId}" has invalid activity mode/tier at step ${stepIndex}`);
            } else if (s.tier === undefined) {
              fail(`quest "${templateId}" has invalid activity tier at step ${stepIndex}`);
            }
            if (s.flower !== undefined && (s.mode !== 'bouquet' || s.tier !== 1 || typeof s.flower !== 'string' || !(QUEST_FLOWER_IDS as readonly string[]).includes(s.flower))) {
              fail(`quest "${templateId}" has invalid activity flower at step ${stepIndex}`);
            }
            break;
          case 'buy':
            if (s.kind !== undefined && (typeof s.kind !== 'string' || !(QUEST_BUY_KINDS as readonly string[]).includes(s.kind))) {
              fail(`quest "${templateId}" has invalid buy kind at step ${stepIndex}`);
            }
            if (s.maxPrice !== undefined && (typeof s.maxPrice !== 'number' || !Number.isFinite(s.maxPrice) || s.maxPrice < 0)) {
              fail(`quest "${templateId}" has invalid buy maxPrice at step ${stepIndex}`);
            }
            break;
          case 'harvest':
            if (s.flower !== undefined && (typeof s.flower !== 'string' || (!s.flower.startsWith('$') && !(QUEST_FLOWER_IDS as readonly string[]).includes(s.flower)))) {
              fail(`quest "${templateId}" has invalid harvest flower at step ${stepIndex}`);
            }
            break;
          case 'pay':
            if (s.templates !== undefined && (!Array.isArray(s.templates) || s.templates.some((m) => typeof m !== 'string' || !(CASHIER_MATH_TEMPLATES as readonly string[]).includes(m)))) {
              fail(`quest "${templateId}" has invalid pay templates at step ${stepIndex}`);
            }
            break;
          default:
            break;
        }

        for (const field of ['npc', 'scene', 'furniture', 'theme', 'recipe', 'discovery', 'background', 'shop', 'flower', 'key', 'room']) {
          checkParamRef(s[field], stepIndex);
        }
      });
    }

    if (template.npc !== undefined) checkNpc(template.npc, templateId, 'npc');
    if (template.npcPool !== undefined) {
      if (!Array.isArray(template.npcPool)) fail(`quest "${templateId}" has an invalid npcPool`);
      else template.npcPool.forEach((npc, index) => checkNpc(npc, templateId, `npcPool[${index}]`));
    }

    if (template.choiceOf !== undefined) {
      if (!Array.isArray(template.choiceOf)) fail(`quest "${templateId}" has an invalid choiceOf`);
      else {
        template.choiceOf.forEach((choice, index) => {
          if (!choice || !nonEmptyString(choice.template)) {
            fail(`quest "${templateId}" has an invalid choiceOf branch at ${index}`);
          } else {
            branches.push({ source: templateId, target: choice.template });
          }
        });
      }
    }

    if (template.prereq !== undefined) {
      if (!template.prereq || typeof template.prereq !== 'object' || Array.isArray(template.prereq)) {
        fail(`quest "${templateId}" has an invalid prereq`);
      } else {
        for (const key of Object.keys(template.prereq)) {
          if (!PREREQ_FIELDS.has(key)) fail(`quest "${templateId}" has unknown prereq field "${key}"`);
        }
        for (const field of ['allStories', 'anyStories'] as const) {
          const ids = template.prereq[field];
          if (ids === undefined) continue;
          if (!Array.isArray(ids)) {
            fail(`quest "${templateId}" has invalid prereq.${field}`);
            continue;
          }
          ids.forEach((id, index) => {
            if (!nonEmptyString(id)) fail(`quest "${templateId}" has an invalid prereq.${field}[${index}]`);
          });
        }
      }
    }
    prerequisites.set(templateId, prereqStoryIds(template.prereq));

    // reward：仅当声明时校验白名单字段与区间（content.ts 的 QuestTemplate 必有 reward）
    if (rec.reward !== undefined) {
      if (!isPlainObject(rec.reward)) fail(`quest "${templateId}" has invalid reward`);
      else {
        const r = rec.reward;
        for (const key of Object.keys(r)) if (!REWARD_KEYS.has(key)) fail(`quest "${templateId}" reward has unknown field "${key}"`);
        if (r.coins !== undefined) {
          if (!Array.isArray(r.coins) || r.coins.length !== 2 || !r.coins.every((n) => Number.isInteger(n) && n >= 0) || (r.coins[0] as number) > (r.coins[1] as number)) {
            fail(`quest "${templateId}" reward has invalid coins`);
          }
        }
        if (r.stars !== undefined && (typeof r.stars !== 'number' || !Number.isInteger(r.stars) || r.stars < 0)) {
          fail(`quest "${templateId}" reward has invalid stars`);
        }
        if (r.sticker !== undefined && !nonEmptyString(r.sticker)) fail(`quest "${templateId}" reward has invalid sticker`);
        if (r.items !== undefined && (!Array.isArray(r.items) || r.items.some((x) => !nonEmptyString(x)))) fail(`quest "${templateId}" reward has invalid items`);
        if (r.unlock !== undefined && (!Array.isArray(r.unlock) || r.unlock.some((x) => !nonEmptyString(x)))) fail(`quest "${templateId}" reward has invalid unlock`);
      }
    }
  }

  for (const branch of branches) {
    if (!byId.has(branch.target)) {
      fail(`broken branch from "${branch.source}" to unknown quest "${branch.target}"`);
    }
  }
  for (const [templateId, dependencies] of prerequisites) {
    for (const dependency of dependencies) {
      if (!byId.has(dependency)) {
        fail(`quest "${templateId}" has unknown prerequisite "${dependency}"`);
      }
    }
  }

  // 依赖图：t → prereq（前置先于 t），branchTarget → parent（choiceOf 父故事先于分支子故事）。
  // 真实内容里 choiceOf 与 prereq 同向（story_new_home → 分支），合并后不构成假环；分支互指或前置互指都会成环。
  const dependsOn = new Map<string, string[]>();
  for (const [id, deps] of prerequisites) dependsOn.set(id, [...deps]);
  for (const branch of branches) {
    if (!byId.has(branch.target) || !byId.has(branch.source)) continue;
    const deps = dependsOn.get(branch.target) ?? [];
    if (!deps.includes(branch.source)) deps.push(branch.source);
    dependsOn.set(branch.target, deps);
  }

  const states = new Map<string, 1 | 2>();
  const path: string[] = [];
  const visit = (id: string): void => {
    if (states.get(id) === 2) return;
    if (states.get(id) === 1) {
      const cycleStart = path.indexOf(id);
      fail(`cyclic quest prerequisites: ${[...path.slice(cycleStart), id].join(' -> ')}`);
      return;
    }
    states.set(id, 1);
    path.push(id);
    for (const dependency of dependsOn.get(id) ?? []) visit(dependency);
    path.pop();
    states.set(id, 2);
  };
  for (const template of entries) {
    if (template && typeof template.id === 'string' && byId.has(template.id)) visit(template.id);
  }

  return errors;
}

/**
 * Build all shared lookup indexes and reject ambiguous or unreachable content.
 * `$`-prefixed step NPCs are runtime parameters, not static NPC references.
 */
export function buildQuestCatalog<T extends QuestCatalogTemplate>(
  templates: Iterable<T>,
  npcIds: Iterable<string>,
  options?: QuestCatalogOptions,
): QuestCatalog<T> {
  const entries = [...templates];
  const knownNpcs = new Set(npcIds);
  const errors = validateEntries(entries, knownNpcs, options);
  if (errors.length) throw new QuestCatalogError(errors);

  const byId = new Map<string, T>();
  for (const template of entries) byId.set(template.id, template);

  const prerequisites = new Map<string, string[]>();
  for (const template of entries) {
    prerequisites.set(template.id, prereqStoryIds(template.prereq));
  }

  const byNpc = new Map<string, T[]>();
  const addNpc = (npc: string, template: T): void => {
    const realId = resolveQuestNpcId(npc);
    const list = byNpc.get(realId);
    if (list) {
      if (!list.includes(template)) list.push(template);
    } else {
      byNpc.set(realId, [template]);
    }
  };
  const byEvent = new Map<string, QuestCatalogEvent<T>[]>();
  const byPrerequisite = new Map<string, T[]>();
  const byScene = new Map<string, T[]>();
  const byChain = new Map<string, T[]>();
  const byStepId = new Map<string, QuestCatalogEvent<T>>();
  const choiceBranches = new Map<string, T[]>();
  const choiceParents = new Map<string, string[]>();

  for (const template of entries) {
    if (template.npc !== undefined) addNpc(template.npc, template);
    if (template.npcPool !== undefined) {
      for (const npc of template.npcPool) addNpc(npc, template);
    }

    const rec = template as unknown as Record<string, unknown>;
    if (typeof rec.scene === 'string' && rec.scene) pushList(byScene, rec.scene, template);
    if (typeof rec.chainId === 'string' && rec.chainId) pushList(byChain, rec.chainId, template);

    template.steps.forEach((step, stepIndex) => {
      const event: QuestCatalogEvent<T> = { template, templateId: template.id, stepIndex, stepId: step.stepId, step };
      const events = byEvent.get(step.type);
      if (events) events.push(event);
      else byEvent.set(step.type, [event]);
      if (typeof step.stepId === 'string' && STEP_ID_RE.test(step.stepId)) byStepId.set(step.stepId, event);
    });

    for (const dependency of prerequisites.get(template.id) ?? []) {
      const dependents = byPrerequisite.get(dependency);
      if (dependents) {
        if (!dependents.includes(template)) dependents.push(template);
      } else {
        byPrerequisite.set(dependency, [template]);
      }
    }

    if (Array.isArray(template.choiceOf)) {
      for (const choice of template.choiceOf) {
        if (!choice || typeof choice.template !== 'string') continue;
        const branch = byId.get(choice.template);
        if (!branch) continue;
        pushList(choiceBranches, template.id, branch);
        const parents = choiceParents.get(choice.template);
        if (parents) {
          if (!parents.includes(template.id)) parents.push(template.id);
        } else {
          choiceParents.set(choice.template, [template.id]);
        }
      }
    }
  }

  return {
    templates: entries,
    byId,
    byNpc,
    byEvent,
    byPrerequisite,
    byScene,
    byChain,
    byStepId,
    prerequisites,
    choiceBranches,
    choiceParents,
  };
}
