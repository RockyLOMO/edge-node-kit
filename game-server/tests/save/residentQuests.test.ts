/**
 * 74 号 §2C：固定居民任务目录与任务进度底层（服务端视角）聚焦单测。
 *
 * 覆盖：
 * (i) 真实 81 模板目录构建、byId / byStepId / byPrerequisite / byNpc（别名归一真实居民）与 story74 四故事、
 *     DAG 与环检测、未登记互动键 / 未知居民、未登记别名、重复模板 ID / stepId 拒绝，
 *     以及生产目录 stepId 必填与存档 schema（/^[A-Za-z0-9_.-]{1,128}$/）一致性；
 * (ii) 服务端真实读档（loadBundle / buildMapView）对合法 active 且缺失 stepId 的旧记录按 stepIndex 一次性映射，
 *     不丢记录、不重发奖励、不补错 ID，越界 stepIndex / 冲突 stepId 不完成也不发奖；
 * (iii) 错地图 / 错居民不推进任务，同一事件对同一任务最多推进一步。
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildQuestCatalog,
  buildResidentMemoryIndex,
  isResidentMemoryProp,
  QuestCatalogError,
  RESIDENT_MEMORY_PROPS,
  validateQuestCatalog,
  type QuestCatalogOptions,
  type QuestCatalogStep,
  type QuestCatalogTemplate,
  type ResidentMemory,
  type ResidentMemoryIndex,
} from '../../../shared/education/questCatalog.ts';
import {
  advanceQuestRecord,
  matchesStepEvent,
  normalizeLoadedQuestRecords,
  resolveQuestNpcId,
  sameQuestNpc,
  syncQuestStepId,
  type MutableQuestProgress,
  type QuestStepSpec,
} from '../../../shared/education/questRules.ts';
import type { ProgressIntent } from '../../../shared/save/progressIntents.ts';
import { openDb, type Db } from '../../src/db.ts';
import {
  buildMapView,
  createCharacterRecordInTx,
  loadBundle,
  writeCharacterBundleInTx,
} from '../../src/save/domainStore.ts';
import { gameContent, loadGameContentFrom, resolveContentDirectory } from '../../src/save/progress/content.ts';
import { INVALID_ACTION, ProgressIntentError } from '../../src/save/progress/errors.ts';
import { applyEventIntent } from '../../src/save/progress/eventIntents.ts';
import { advanceQuest, applyEvent, settle } from '../../src/save/progress/quests.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { makeBundle } from '../fixtures.ts';

const NOW = 1_700_000_000_000;
const NOW_ISO = '2026-01-01T00:00:00.000Z';
const LATER_ISO = '2026-01-02T00:00:00.000Z';
const USER_ID = 'u_res_q74';
const CHAR_ID = 'c_res_q74';

const SYNTH_NPC_IDS = ['claire', 'leo', 'iris', 'ethan', 'anna', 'lily', 'princess', 'brown'];

interface RawCatalogStep extends QuestCatalogStep {
  stepId: string;
}

interface RawCatalogTemplate extends QuestCatalogTemplate {
  kind: string;
  scene: string;
  steps: RawCatalogStep[];
}

function isRawCatalogTemplate(value: unknown): value is RawCatalogTemplate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec.id !== 'string' || typeof rec.kind !== 'string' || typeof rec.scene !== 'string') return false;
  if (!Array.isArray(rec.steps)) return false;
  return rec.steps.every((step) => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return false;
    const s = step as Record<string, unknown>;
    return typeof s.type === 'string' && typeof s.stepId === 'string';
  });
}

/** 从原始 JSON 读取并收窄出带 id / steps / stepId 的模板（保留原对象引用供引用相等断言） */
function readRawCatalogTemplates(rawTemplates: unknown): RawCatalogTemplate[] {
  return (Array.isArray(rawTemplates) ? (rawTemplates as unknown[]) : []).filter(isRawCatalogTemplate);
}

interface SynthTemplate extends QuestCatalogTemplate {
  kind: string;
  scene: string;
  npc?: string;
  title: string;
  repeat: string;
  steps: QuestCatalogStep[];
  choiceOf?: ReadonlyArray<{ label?: string; template: string }>;
  params?: Array<{ name: string }>;
  reward: Record<string, unknown>;
}

type SynthStepInput = {
  type: string;
  stepId?: unknown;
  mapId?: string;
  scene?: string;
  beatId?: unknown;
  npc?: string;
  key?: string;
};

type SynthTemplateOverrides = Omit<Partial<SynthTemplate>, 'steps'> & {
  steps?: readonly SynthStepInput[];
};

function synthTemplate(id: string, overrides: SynthTemplateOverrides = {}): SynthTemplate {
  const base: SynthTemplate = {
    id,
    kind: 'story',
    scene: 'town',
    npc: 'claire',
    title: id,
    repeat: 'once',
    steps: [{ stepId: `${id}.01`, type: 'talk', npc: 'claire', mapId: 'town' }],
    reward: {},
  };
  const { steps, ...rest } = overrides;
  const stepInputs: readonly SynthStepInput[] = steps ?? base.steps;
  return {
    ...base,
    ...rest,
    steps: stepInputs.map((step) => ({ ...step }) as QuestCatalogStep),
  };
}

function expectCatalogError(
  entries: Iterable<QuestCatalogTemplate>,
  npcIds: Iterable<string>,
  pattern: RegExp,
  options?: QuestCatalogOptions,
): QuestCatalogError {
  try {
    buildQuestCatalog(entries, npcIds, options);
  } catch (error) {
    expect(error).toBeInstanceOf(QuestCatalogError);
    const err = error as QuestCatalogError;
    expect(err.message).toMatch(pattern);
    expect(err.errors.some((line) => pattern.test(line))).toBe(true);
    expect(validateQuestCatalog(entries, npcIds, options).some((line) => pattern.test(line))).toBe(true);
    return err;
  }
  throw new Error(`预期抛出 QuestCatalogError（${String(pattern)}），但实际未抛出`);
}

function makeSave(mutate: (save: AnyRecord) => void = () => {}): AnyRecord {
  const save = makeBundle(CHAR_ID).profiles[0] as AnyRecord;
  mutate(save);
  return save;
}

function makeQuestRecord(templateId: string, stepIndex: number, overrides: AnyRecord = {}): AnyRecord {
  const template = gameContent().templates.get(templateId);
  const rec: AnyRecord = {
    questId: `q_${templateId}_${stepIndex}`,
    characterId: CHAR_ID,
    templateId,
    kind: String(template?.kind ?? 'story'),
    title: String(template?.title ?? templateId).slice(0, 160),
    scene: String(template?.scene ?? 'town'),
    npc: String(template?.npc ?? ''),
    params: {},
    seed: 12345,
    stepIndex,
    stepState: { done: [], flag: false },
    cooked: [],
    status: 'active',
    createdAt: NOW,
  };
  syncQuestStepId(rec, Array.isArray(template?.steps) ? template.steps : []);
  return { ...rec, ...overrides };
}

function eventIntent(event: Extract<ProgressIntent, { type: 'event' }>['event']): Extract<ProgressIntent, { type: 'event' }> {
  return { type: 'event', event };
}

function expectInvalidIntent(run: () => unknown): ProgressIntentError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ProgressIntentError);
    expect((error as ProgressIntentError).code).toBe(INVALID_ACTION);
    expect((error as Error).message).toMatch(/[一-鿿]/);
    return error as ProgressIntentError;
  }
  throw new Error('预期抛出 ProgressIntentError(INVALID_ACTION)，但实际未抛出');
}

describe('任务目录（i）：真实 81 模板、索引、图/环、注册表与别名、重复与 stepId 校验', () => {
  it('真实 81 个模板通过严格 stepId 校验（显式 true 与默认均通过），byId / byStepId / story74 故事索引一致', () => {
    const content = gameContent();
    const rawTemplates = readRawCatalogTemplates(content.raw.quests.templates);
    const npcIds = [...content.npcs.keys()];
    const residentMemories = buildResidentMemoryIndex(content.raw.npcs.npcs);

    expect(rawTemplates).toHaveLength(81);
    expect(validateQuestCatalog(rawTemplates, npcIds, { requireStepIds: true, residentMemories })).toEqual([]);
    expect(validateQuestCatalog(rawTemplates, npcIds, { residentMemories })).toEqual([]);

    const catalog = buildQuestCatalog(rawTemplates, npcIds, { requireStepIds: true, residentMemories });
    const defaultCatalog = buildQuestCatalog(rawTemplates, npcIds, { residentMemories });
    expect(catalog.templates).toHaveLength(81);
    expect(catalog.byId.size).toBe(81);
    expect(defaultCatalog.byId.size).toBe(81);
    // 服务端生产内容加载器自身的目录也已构建且与同源 81 模板一致
    expect(content.questCatalog.byId.size).toBe(81);

    const expectedStepCount = rawTemplates.reduce((sum, t) => sum + t.steps.length, 0);
    expect(expectedStepCount).toBe(188);
    expect(catalog.byStepId.size).toBe(expectedStepCount);

    for (const t of rawTemplates) {
      const byId = catalog.byId.get(t.id);
      expect(byId).toBe(t);
      t.steps.forEach((step, stepIndex) => {
        expect(typeof step.stepId).toBe('string');
        const entry = catalog.byStepId.get(step.stepId);
        expect(entry?.templateId).toBe(t.id);
        expect(entry?.stepIndex).toBe(stepIndex);
        expect(entry?.template).toBe(t);
        expect(entry?.step).toBe(step);
      });
    }

    // story74 四条故事均可按 ID 查到，前置正反向索引一致
    for (const id of ['story74_first_walk', 'story74_apple', 'story74_ribbon', 'story74_home_light']) {
      expect(catalog.byId.get(id)?.id).toBe(id);
      expect(catalog.byId.get(id)?.kind).toBe('story');
      expect(content.templates.get(id)?.id).toBe(id);
    }
    expect(catalog.byId.get('story74_first_walk')?.npc).toBe('claire');
    expect(catalog.prerequisites.get('story74_home_light')).toEqual(['story74_apple', 'story74_ribbon']);
    const firstWalkDependents = catalog.byPrerequisite.get('story74_first_walk')?.map((t) => t.id) ?? [];
    expect(firstWalkDependents).toEqual(expect.arrayContaining(['story74_apple', 'story74_ribbon']));
    expect(catalog.byPrerequisite.get('story74_apple')?.map((t) => t.id)).toContain('story74_home_light');

    // byEvent 按步骤动作类型索引
    const interactEntries = catalog.byEvent.get('interact') ?? [];
    for (const entry of interactEntries) expect(entry.step.type).toBe('interact');
    expect(interactEntries.map((e) => e.stepId)).toEqual(
      expect.arrayContaining([
        'story74_first_walk.01',
        'story74_apple.01',
        'story74_ribbon.01',
        'story74_home_light.01',
      ]),
    );
    const talkLast = catalog.byEvent.get('talk')?.find((e) => e.stepId === 'story74_first_walk.02');
    expect(talkLast).toMatchObject({ templateId: 'story74_first_walk', stepIndex: 1 });

    // choiceOf 与分支父反向索引
    expect(catalog.choiceBranches.get('story_new_home')?.map((t) => t.id)).toEqual([
      'story_new_home_cook',
      'story_new_home_dress',
    ]);
    expect(catalog.choiceParents.get('story_new_home_cook')).toEqual(['story_new_home']);
  });

  it('byNpc 按 resolveQuestNpcId 真实居民身份归一：别名模板进入真人桶、npcPool 别名不重复、不建独立别名键', () => {
    const content = gameContent();
    const rawTemplates = readRawCatalogTemplates(content.raw.quests.templates);
    const catalog = buildQuestCatalog(rawTemplates, [...content.npcs.keys()], {
      requireStepIds: true,
      residentMemories: content.residentMemories,
    });

    expect(resolveQuestNpcId('mimi')).toBe('claire');
    expect(catalog.byNpc.has('mimi')).toBe(false);
    // story_first_decor 原始 npc 为 mimi，归入 claire 桶
    const claireIds = catalog.byNpc.get('claire')?.map((t) => t.id) ?? [];
    expect(claireIds).toContain('story_first_decor');
    expect(claireIds).toContain('story_bunny_birthday');
    expect(claireIds).toContain('story74_first_walk');
    expect(claireIds.filter((id) => id === 'story_first_decor')).toHaveLength(1);

    // npcPool ['princess', 'kitty', 'fox', 'sheep', 'bear'] 中 sheep → princess，同一居民桶下模板去重
    for (const realNpc of ['princess', 'anna', 'lily', 'ethan']) {
      const ids = catalog.byNpc.get(realNpc)?.map((t) => t.id) ?? [];
      expect(ids.filter((id) => id === 'wish_cook_simple')).toHaveLength(1);
    }
    expect(catalog.byNpc.has('kitty')).toBe(false);
    expect(catalog.byNpc.has('sheep')).toBe(false);
  });

  it('前置 DAG（菱形汇合 / allStories+anyStories 去重）不误判环，prereqStoryIds 与 byPrerequisite 一致', () => {
    const root = synthTemplate('dag_root', { npc: 'claire' });
    const left = synthTemplate('dag_left', {
      npc: 'leo',
      prereq: { allStories: ['dag_root'], anyStories: ['dag_root'] },
    });
    const right = synthTemplate('dag_right', {
      npc: 'iris',
      prereq: { allStories: ['dag_root'] },
    });
    const join = synthTemplate('dag_join', {
      npc: 'claire',
      prereq: { allStories: ['dag_left', 'dag_right'], anyStories: ['dag_left'] },
    });

    expect(validateQuestCatalog([root, left, right, join], SYNTH_NPC_IDS, { requireStepIds: true })).toEqual([]);
    const catalog = buildQuestCatalog([root, left, right, join], SYNTH_NPC_IDS, { requireStepIds: true });
    expect(catalog.prerequisites.get('dag_left')).toEqual(['dag_root']);
    expect(catalog.prerequisites.get('dag_join')).toEqual(['dag_left', 'dag_right']);
    const rootDependents = catalog.byPrerequisite.get('dag_root')?.map((t) => t.id) ?? [];
    expect(rootDependents.filter((id) => id === 'dag_left')).toHaveLength(1);
    expect(rootDependents).toEqual(expect.arrayContaining(['dag_left', 'dag_right']));
  });

  it('拒绝前置互指 / 自指 / choiceOf 与 prereq 反向混合成环、断链前置与不存在的分支', () => {
    expectCatalogError(
      [
        synthTemplate('cycle_a', { prereq: { allStories: ['cycle_b'] } }),
        synthTemplate('cycle_b', { prereq: { anyStories: ['cycle_a'] } }),
      ],
      SYNTH_NPC_IDS,
      /cyclic quest prerequisites/,
    );
    expectCatalogError([synthTemplate('self_loop', { prereq: { allStories: ['self_loop'] } })], SYNTH_NPC_IDS, /cyclic quest prerequisites/);
    // choiceOf A→B 使 B 依赖 A，A 的 prereq 又依赖 B：构成 B→A→B 环
    expectCatalogError(
      [
        synthTemplate('mix_a', { prereq: { allStories: ['mix_b'] }, choiceOf: [{ template: 'mix_b' }] }),
        synthTemplate('mix_b'),
      ],
      SYNTH_NPC_IDS,
      /cyclic quest prerequisites/,
    );
    expectCatalogError([synthTemplate('bad_pre', { prereq: { allStories: ['ghost_story'] } })], SYNTH_NPC_IDS, /unknown prerequisite "ghost_story"/);
    expectCatalogError(
      [synthTemplate('bad_choice', { choiceOf: [{ label: 'x', template: 'ghost_branch' }] })],
      SYNTH_NPC_IDS,
      /broken branch from "bad_choice" to unknown quest "ghost_branch"/,
    );
  });

  it('拒绝未登记互动键（unknown registry）、错地图互动键、未知动作类型与未知居民', () => {
    expectCatalogError(
      [synthTemplate('bad_key', { steps: [{ stepId: 'bad_key.01', type: 'interact', key: 'town:not_registered', mapId: 'town' }] })],
      SYNTH_NPC_IDS,
      /unregistered observation key "town:not_registered"/,
    );
    expectCatalogError(
      [synthTemplate('bad_key_map', { steps: [{ stepId: 'bad_key_map.01', type: 'interact', key: 'light:on', mapId: 'town' }] })],
      SYNTH_NPC_IDS,
      /wrong mapId "town" for observation key "light:on"/,
    );
    expectCatalogError(
      [synthTemplate('bad_action', { steps: [{ stepId: 'bad_action.01', type: 'teleport_home' }] })],
      SYNTH_NPC_IDS,
      /unknown action type/,
    );
    expectCatalogError([synthTemplate('bad_npc', { npc: 'nobody_resident' })], SYNTH_NPC_IDS, /unknown NPC "nobody_resident"/);
  });

  it('旧别名经 resolveQuestNpcId 指向真实居民后查已知 NPC；未登记别名与原型键一律拒绝', () => {
    // npcIds 只给真人（不含 mimi）：已登记别名 mimi 因解析到 claire 而合法
    const humansOnly = ['claire', 'leo', 'iris'];
    const aliasTpl = synthTemplate('alias_ok', {
      npc: 'mimi',
      steps: [{ stepId: 'alias_ok.01', type: 'talk', npc: 'mimi', mapId: 'town' }],
    });
    const catalog = buildQuestCatalog([aliasTpl], humansOnly, { requireStepIds: true });
    expect(catalog.byNpc.get('claire')?.map((t) => t.id)).toEqual(['alias_ok']);
    expect(catalog.byNpc.has('mimi')).toBe(false);

    // 若真实居民 claire 本身不在已知注册表，别名不能绕过注册表凭空合法
    expectCatalogError([aliasTpl], ['leo'], /unknown NPC "mimi"/);

    // 未在 LEGACY_QUEST_NPC_ALIASES 登记的别名（含原型链键名）绝不默认放行
    for (const badAlias of ['bunny', 'dog', 'toString', 'constructor']) {
      expectCatalogError(
        [synthTemplate(`bad_alias_${badAlias}`, { npc: badAlias, steps: [{ stepId: `bad_alias_${badAlias}.01`, type: 'talk', npc: badAlias }] })],
        humansOnly,
        new RegExp(`unknown NPC "${badAlias}"`),
      );
    }
    expect(sameQuestNpc('mimi', 'claire')).toBe(true);
    expect(sameQuestNpc('bunny', 'claire')).toBe(false);
    expect(sameQuestNpc('toString', 'claire')).toBe(false);
  });

  it('拒绝重复模板 ID 与重复 stepId（跨模板或同模板内）', () => {
    expectCatalogError(
      [
        synthTemplate('dup_id', { steps: [{ stepId: 'dup_id.01', type: 'talk', npc: 'claire' }] }),
        synthTemplate('dup_id', { steps: [{ stepId: 'dup_id.other', type: 'talk', npc: 'claire' }] }),
      ],
      SYNTH_NPC_IDS,
      /duplicate quest id "dup_id"/,
    );
    expectCatalogError(
      [
        synthTemplate('dup_step_a', { steps: [{ stepId: 'shared.step', type: 'talk', npc: 'claire' }] }),
        synthTemplate('dup_step_b', { steps: [{ stepId: 'shared.step', type: 'talk', npc: 'leo' }] }),
      ],
      SYNTH_NPC_IDS,
      /duplicate stepId "shared.step"/,
    );
    expectCatalogError(
      [
        synthTemplate('dup_step_self', {
          steps: [
            { stepId: 'same.01', type: 'talk', npc: 'claire' },
            { stepId: 'same.01', type: 'talk', npc: 'claire' },
          ],
        }),
      ],
      SYNTH_NPC_IDS,
      /duplicate stepId "same.01"/,
    );
  });

  it('生产默认与显式 requireStepIds:true 都要求 stepId；stepId 非空且严格符合存档 schema', () => {
    const missingStep = synthTemplate('no_step_id', { steps: [{ type: 'talk', npc: 'claire' }] });
    // 不传 options 的生产调用与显式 requireStepIds:true 都必须拒绝缺失 stepId
    expectCatalogError([missingStep], SYNTH_NPC_IDS, /missing stepId at step 0/);
    expectCatalogError([missingStep], SYNTH_NPC_IDS, /missing stepId at step 0/, { requireStepIds: true });

    // 显式 requireStepIds:false 只放宽缺失，不放宽已声明 stepId 的合法性
    const laxCatalog = buildQuestCatalog([missingStep], SYNTH_NPC_IDS, { requireStepIds: false });
    expect(laxCatalog.byId.size).toBe(1);
    expect(laxCatalog.byStepId.size).toBe(0);

    const invalidIds: unknown[] = ['', '   ', 'step 01', ' step.01', 'story.01 ', '中文.01', 'a'.repeat(129), null, 123];
    invalidIds.forEach((badId, index) => {
      const tpl = synthTemplate(`bad_step_${index}`, { steps: [{ stepId: badId, type: 'talk', npc: 'claire' }] });
      expectCatalogError([tpl], SYNTH_NPC_IDS, /invalid stepId at step 0/, { requireStepIds: true });
      expectCatalogError([tpl], SYNTH_NPC_IDS, /invalid stepId at step 0/, { requireStepIds: false });
    });

    const boundaryIds = ['A_b-1.02', 'a'.repeat(128)];
    const ok = buildQuestCatalog(
      [
        synthTemplate('schema_ok', {
          steps: boundaryIds.map((stepId) => ({ stepId, type: 'talk', npc: 'claire' })),
        }),
      ],
      SYNTH_NPC_IDS,
      { requireStepIds: true },
    );
    expect(ok.byStepId.size).toBe(2);
    expect(ok.byStepId.get('a'.repeat(128))?.stepIndex).toBe(1);
  });
});

const SYNTH_MEMORY_NPC_IDS = ['npc_alpha', 'npc_beta', 'npc_gamma', 'npc_plain'];

function synthMemoryRows(): Array<{ id: string; memories?: unknown }> {
  return [
    {
      id: 'npc_alpha',
      memories: [
        { beatId: 'beat.alpha.fountain', en: 'A star by the fountain.', zh: '喷泉旁的星星。', prop: 'routeMap' },
        { beatId: 'beat.alpha.swatch', en: 'A soft ribbon.', zh: '柔软的丝带。', prop: 'swatch' },
      ],
    },
    { id: 'npc_plain' },
    {
      id: 'npc_beta',
      memories: [{ beatId: 'beat.beta.apple', en: 'A crisp apple.', zh: '清脆的苹果。', prop: 'apple' }],
    },
  ];
}

function synthResidentMemories(
  rows: Iterable<{ id?: unknown; memories?: unknown }> = synthMemoryRows(),
): ResidentMemoryIndex {
  return buildResidentMemoryIndex(rows);
}

function epilogueTemplate(overrides: SynthTemplateOverrides = {}): SynthTemplate {
  return synthTemplate('q_alpha_epilogue', {
    npc: 'npc_alpha',
    steps: [
      { stepId: 'q_alpha_epilogue.01', type: 'interact', key: 'town:fountain:observe', mapId: 'town' },
      { stepId: 'q_alpha_epilogue.02', type: 'talk', npc: 'npc_alpha', mapId: 'town', beatId: 'beat.alpha.fountain' },
    ],
    ...overrides,
  });
}

describe('居民尾声回忆索引与 beatId 目录严格校验（74 P1）', () => {
  it('buildResidentMemoryIndex 接受 Iterable 行、省略 memories 与任意安全 ID（不假设 resident. 前缀或字面 ID）', () => {
    const customMemory: ResidentMemory = {
      beatId: 'custom.epilogue-01',
      en: 'A window glows at dusk.',
      zh: '黄昏时窗户亮了。',
      prop: 'litWindow',
    };
    const rows = new Set([
      { id: 'npc_plain' },
      { id: 'custom.npc-1', memories: [customMemory] },
      {
        id: 'npc_alpha',
        memories: [
          { beatId: 'other-route', en: 'Follow the route.', zh: '沿着路线走。', prop: 'routeMap' },
          { beatId: 'other-apple', en: 'An apple.', zh: '一个苹果。', prop: 'apple' },
          { beatId: 'other-swatch', en: 'A swatch.', zh: '一块布样。', prop: 'swatch' },
        ],
      },
    ]);
    const index = buildResidentMemoryIndex(rows);
    expect(index.size).toBe(4);
    expect(index.get('custom.epilogue-01')).toEqual({ ...customMemory, npcId: 'custom.npc-1' });
    expect(index.get('other-route')).toEqual({
      beatId: 'other-route', en: 'Follow the route.', zh: '沿着路线走。', prop: 'routeMap', npcId: 'npc_alpha',
    });
    expect(index.has('npc_plain')).toBe(false);
    expect(buildResidentMemoryIndex([]).size).toBe(0);
  });

  it('prop 校验数据驱动：四种支持 prop 全部通过，非法 prop 被 isResidentMemoryProp 与索引构建一致拒绝', () => {
    expect(RESIDENT_MEMORY_PROPS).toHaveLength(4);
    for (const prop of RESIDENT_MEMORY_PROPS) {
      expect(isResidentMemoryProp(prop)).toBe(true);
      const index = buildResidentMemoryIndex([{ id: 'npc_x', memories: [{ beatId: `beat.${prop}`, en: 'EN', zh: '中文', prop }] }]);
      expect(index.get(`beat.${prop}`)).toMatchObject({ prop, npcId: 'npc_x' });
    }
    for (const badProp of ['route_map', 'RouteMap', 'star', 'book', '', 'toString', undefined, null, 1, {}]) {
      expect(isResidentMemoryProp(badProp)).toBe(false);
      expect(() => buildResidentMemoryIndex([{ id: 'npc_x', memories: [{ beatId: 'b.prop', en: 'EN', zh: '中文', prop: badProp }] }]))
        .toThrow(/unsupported prop/);
    }
  });

  it('buildResidentMemoryIndex 拒绝空/非法 ID 与文案、重复 beatId、非数组 memories、坏行与非可迭代输入', () => {
    const cases: Array<{ label: string; rows: unknown; pattern: RegExp }> = [
      { label: 'empty beatId', rows: [{ id: 'npc_alpha', memories: [{ beatId: '', en: 'One.', zh: '一。', prop: 'apple' }] }], pattern: /beatId/ },
      { label: 'blank beatId', rows: [{ id: 'npc_alpha', memories: [{ beatId: '   ', en: 'One.', zh: '一。', prop: 'apple' }] }], pattern: /beatId/ },
      { label: 'unsafe beatId space', rows: [{ id: 'npc_alpha', memories: [{ beatId: 'beat one', en: 'One.', zh: '一。', prop: 'apple' }] }], pattern: /beatId/ },
      { label: 'unsafe beatId char', rows: [{ id: 'npc_alpha', memories: [{ beatId: 'beat:one!', en: 'One.', zh: '一。', prop: 'apple' }] }], pattern: /beatId/ },
      { label: 'non-string beatId', rows: [{ id: 'npc_alpha', memories: [{ beatId: 7, en: 'One.', zh: '一。', prop: 'apple' }] }], pattern: /beatId/ },
      { label: 'missing beatId', rows: [{ id: 'npc_alpha', memories: [{ en: 'One.', zh: '一。', prop: 'apple' }] }], pattern: /beatId/ },
      { label: 'empty en', rows: [{ id: 'npc_alpha', memories: [{ beatId: 'beat.one', en: '', zh: '一。', prop: 'apple' }] }], pattern: /en text/ },
      { label: 'blank en', rows: [{ id: 'npc_alpha', memories: [{ beatId: 'beat.one', en: '  ', zh: '一。', prop: 'apple' }] }], pattern: /en text/ },
      { label: 'missing en', rows: [{ id: 'npc_alpha', memories: [{ beatId: 'beat.one', zh: '一。', prop: 'apple' }] }], pattern: /en text/ },
      { label: 'empty zh', rows: [{ id: 'npc_alpha', memories: [{ beatId: 'beat.one', en: 'One.', zh: '', prop: 'apple' }] }], pattern: /zh text/ },
      { label: 'blank zh', rows: [{ id: 'npc_alpha', memories: [{ beatId: 'beat.one', en: 'One.', zh: '\t', prop: 'apple' }] }], pattern: /zh text/ },
      {
        label: 'duplicate beatId on same npc',
        rows: [{
          id: 'npc_alpha',
          memories: [
            { beatId: 'beat.dup', en: 'One.', zh: '一。', prop: 'apple' },
            { beatId: 'beat.dup', en: 'Two.', zh: '二。', prop: 'swatch' },
          ],
        }],
        pattern: /duplicate beatId "beat\.dup"/,
      },
      {
        label: 'duplicate beatId across different npcs',
        rows: [
          { id: 'npc_alpha', memories: [{ beatId: 'beat.shared', en: 'One.', zh: '一。', prop: 'apple' }] },
          { id: 'npc_beta', memories: [{ beatId: 'beat.shared', en: 'Other.', zh: '另一句。', prop: 'litWindow' }] },
        ],
        pattern: /duplicate beatId "beat\.shared"/,
      },
      { label: 'duplicate npc row id', rows: [{ id: 'npc_alpha' }, { id: 'npc_alpha' }], pattern: /duplicate NPC id "npc_alpha"/ },
      { label: 'empty npc id', rows: [{ id: '', memories: [] }], pattern: /NPC id/ },
      { label: 'unsafe npc id', rows: [{ id: 'npc one', memories: [{ beatId: 'beat.one', en: 'One.', zh: '一。', prop: 'apple' }] }], pattern: /NPC id/ },
      { label: 'missing npc id', rows: [{ memories: [{ beatId: 'beat.one', en: 'One.', zh: '一。', prop: 'apple' }] }], pattern: /NPC id/ },
      { label: 'memories null', rows: [{ id: 'npc_alpha', memories: null }], pattern: /memories must be an array/ },
      { label: 'memories object', rows: [{ id: 'npc_alpha', memories: { beatId: 'beat.one' } }], pattern: /memories must be an array/ },
      { label: 'memories string', rows: [{ id: 'npc_alpha', memories: 'beat.one' }], pattern: /memories must be an array/ },
      { label: 'null memory item', rows: [{ id: 'npc_alpha', memories: [null] }], pattern: /must be a memory object/ },
      { label: 'null row', rows: [null], pattern: /NPC record object/ },
      { label: 'non-iterable null', rows: null, pattern: /iterable/ },
      { label: 'non-iterable plain object', rows: { id: 'npc_alpha' }, pattern: /iterable/ },
    ];
    for (const item of cases) {
      expect(
        () => buildResidentMemoryIndex(item.rows as Iterable<{ id?: unknown; memories?: unknown }>),
        item.label,
      ).toThrow(QuestCatalogError);
      expect(
        () => buildResidentMemoryIndex(item.rows as Iterable<{ id?: unknown; memories?: unknown }>),
        item.label,
      ).toThrow(item.pattern);
    }

    // 一次抛出聚合全部错误，且不因首条记忆缺 en 而漏报同条 beatId 或后续条目错误
    try {
      buildResidentMemoryIndex([
        { id: 'npc_alpha', memories: [{ beatId: 'beat.a', en: '', zh: '', prop: 'apple' }] },
        { id: 'npc_beta', memories: [{ beatId: 'beat.b', en: 'B', zh: '乙', prop: 'invalid' }] },
      ]);
      throw new Error('预期 buildResidentMemoryIndex 抛出 QuestCatalogError');
    } catch (error) {
      expect(error).toBeInstanceOf(QuestCatalogError);
      const errs = (error as QuestCatalogError).errors;
      expect(errs.some((line) => line.includes('en text'))).toBe(true);
      expect(errs.some((line) => line.includes('zh text'))).toBe(true);
      expect(errs.some((line) => line.includes('unsupported prop'))).toBe(true);
    }
  });

  it('good 与无 beat 模板：未声明 beatId 的模板在有无索引时均通过；合法 talk beatId 正常入目录', () => {
    const plain = synthTemplate('plain_no_beat', {
      npc: 'npc_alpha',
      steps: [{ stepId: 'plain_no_beat.01', type: 'talk', npc: 'npc_alpha', mapId: 'town' }],
    });
    expect(validateQuestCatalog([plain], SYNTH_MEMORY_NPC_IDS, { requireStepIds: true })).toEqual([]);
    expect(buildQuestCatalog([plain], SYNTH_MEMORY_NPC_IDS).byId.size).toBe(1);
    expect(
      validateQuestCatalog([plain], SYNTH_MEMORY_NPC_IDS, {
        requireStepIds: true,
        residentMemories: synthResidentMemories(),
      }),
    ).toEqual([]);
    expect(
      buildQuestCatalog([plain], SYNTH_MEMORY_NPC_IDS, { residentMemories: new Map() }).byId.size,
    ).toBe(1);

    const tpl = epilogueTemplate();
    const options: QuestCatalogOptions = { requireStepIds: true, residentMemories: synthResidentMemories() };
    expect(validateQuestCatalog([tpl], SYNTH_MEMORY_NPC_IDS, options)).toEqual([]);
    const catalog = buildQuestCatalog([tpl], SYNTH_MEMORY_NPC_IDS, options);
    expect(catalog.byId.get(tpl.id)).toBe(tpl);
    expect(catalog.byStepId.get('q_alpha_epilogue.02')?.step.beatId).toBe('beat.alpha.fountain');

    // 同一居民的第二条真实记忆也可被引用；两个不同任务引用同一居民的同一条记忆同样合法
    const secondBeat = epilogueTemplate({
      id: 'q_alpha_second',
      steps: [{ stepId: 'q_alpha_second.01', type: 'talk', npc: 'npc_alpha', beatId: 'beat.alpha.swatch' }],
    });
    const sharedBeat = epilogueTemplate({
      id: 'q_alpha_shared',
      steps: [{ stepId: 'q_alpha_shared.01', type: 'talk', npc: 'npc_alpha', beatId: 'beat.alpha.fountain' }],
    });
    expect(
      validateQuestCatalog([tpl, secondBeat, sharedBeat], SYNTH_MEMORY_NPC_IDS, options),
    ).toEqual([]);
    expect(buildQuestCatalog([tpl, secondBeat, sharedBeat], SYNTH_MEMORY_NPC_IDS, options).byId.size).toBe(3);
  });

  it('invalid / dangling：缺索引（含完全未传 residentMemories）、空 beatId、悬空 beatId、非 talk 步一律拒绝', () => {
    // 未传 residentMemories：任何声明了 beatId 的步骤都不能放行
    expectCatalogError([epilogueTemplate()], SYNTH_MEMORY_NPC_IDS, /missing from resident memories/, { requireStepIds: true });
    // 显式空索引同样拒绝
    expectCatalogError([epilogueTemplate()], SYNTH_MEMORY_NPC_IDS, /missing from resident memories/, {
      requireStepIds: true,
      residentMemories: new Map(),
    });

    const options: QuestCatalogOptions = { requireStepIds: true, residentMemories: synthResidentMemories() };
    for (const badBeat of ['', '   ', 'beat with space', 'beat:bad!', 123, null]) {
      const tpl = epilogueTemplate({
        steps: [{ stepId: 'q_alpha_epilogue.01', type: 'talk', npc: 'npc_alpha', beatId: badBeat }],
      });
      expectCatalogError([tpl], SYNTH_MEMORY_NPC_IDS, /invalid beatId at step 0/, options);
    }

    // 语法合法但索引中不存在的 dangling beatId
    const dangling = epilogueTemplate({
      steps: [{ stepId: 'q_alpha_epilogue.01', type: 'talk', npc: 'npc_alpha', beatId: 'beat.missing.dangling' }],
    });
    expectCatalogError([dangling], SYNTH_MEMORY_NPC_IDS, /missing from resident memories/, options);

    // 非 talk 步骤即使携带真实存在的 beatId 也必须拒绝
    const interactBeat = epilogueTemplate({
      steps: [{ stepId: 'q_alpha_epilogue.01', type: 'interact', key: 'town:fountain:observe', mapId: 'town', beatId: 'beat.alpha.fountain' }],
    });
    expectCatalogError([interactBeat], SYNTH_MEMORY_NPC_IDS, /must reference a talk step/, options);
    const visitBeat = epilogueTemplate({
      steps: [{ stepId: 'q_alpha_epilogue.01', type: 'visit', scene: 'town', mapId: 'town', beatId: 'beat.alpha.fountain' }],
    });
    expectCatalogError([visitBeat], SYNTH_MEMORY_NPC_IDS, /must reference a talk step/, options);

    // 绕过 buildResidentMemoryIndex 手工塞入坏内容的 Map 也不能蒙混过关（空文案 / 非法 prop）
    const badTextMap = new Map([
      ['beat.alpha.fountain', { beatId: 'beat.alpha.fountain', npcId: 'npc_alpha', en: '', zh: '中文', prop: 'routeMap' as const }],
    ]);
    expectCatalogError([epilogueTemplate()], SYNTH_MEMORY_NPC_IDS, /invalid resident memory/, {
      ...options,
      residentMemories: badTextMap,
    });
    const badPropMap = new Map([
      ['beat.alpha.fountain', { beatId: 'beat.alpha.fountain', npcId: 'npc_alpha', en: 'EN', zh: '中文', prop: 'star' as never }],
    ]);
    expectCatalogError([epilogueTemplate()], SYNTH_MEMORY_NPC_IDS, /invalid resident memory/, {
      ...options,
      residentMemories: badPropMap,
    });
  });

  it('cross-owner / 非匹配归属：beatId 在索引中但属于另一位居民、步骤缺 npc、$ 参数居民或未知居民均拒绝', () => {
    const options: QuestCatalogOptions = { requireStepIds: true, residentMemories: synthResidentMemories() };

    // beatId 是真实存在的索引项，但 owner 是 npc_alpha，步骤 talk 的却是 npc_beta（已知居民，不是 unknown NPC）
    const crossOwner = epilogueTemplate({
      steps: [{ stepId: 'q_alpha_epilogue.01', type: 'talk', npc: 'npc_beta', beatId: 'beat.alpha.fountain' }],
    });
    const err = expectCatalogError([crossOwner], SYNTH_MEMORY_NPC_IDS, /points to wrong resident/, options);
    expect(err.errors.some((line) => line.includes('nonmatching memory owner "npc_alpha"'))).toBe(true);
    expect(err.errors.some((line) => line.includes('unknown NPC'))).toBe(false);

    // 反向跨归属：拿 npc_beta 的苹果记忆配给 npc_alpha
    const reverseOwner = epilogueTemplate({
      npc: 'npc_alpha',
      steps: [{ stepId: 'q_alpha_epilogue.01', type: 'talk', npc: 'npc_alpha', beatId: 'beat.beta.apple' }],
    });
    expectCatalogError([reverseOwner], SYNTH_MEMORY_NPC_IDS, /nonmatching memory owner "npc_beta"/, options);

    // talk 步骤缺 npc
    const missingNpc = epilogueTemplate({
      steps: [{ stepId: 'q_alpha_epilogue.01', type: 'talk', beatId: 'beat.alpha.fountain' }],
    });
    expectCatalogError([missingNpc], SYNTH_MEMORY_NPC_IDS, /points to wrong resident/, options);

    // $ 参数居民即使声明了 params 也不能静态冒充固定回忆所属居民
    const paramNpc = epilogueTemplate({
      params: [{ name: 'friend' }],
      steps: [{ stepId: 'q_alpha_epilogue.01', type: 'talk', npc: '$friend', beatId: 'beat.alpha.fountain' }],
    });
    expectCatalogError([paramNpc], SYNTH_MEMORY_NPC_IDS, /points to wrong resident/, options);

    // 未登记居民
    const unknownNpc = epilogueTemplate({
      steps: [{ stepId: 'q_alpha_epilogue.01', type: 'talk', npc: 'ghost_owner', beatId: 'beat.alpha.fountain' }],
    });
    expectCatalogError([unknownNpc], SYNTH_MEMORY_NPC_IDS, /points to wrong resident/, options);
  });

  it('临时第五条：仅追加 npcs memories 记录与目录模板即可通过目录构建，无需改动任何场景/核心规则', () => {
    const content = gameContent();
    const rawNpcs = structuredClone(content.raw.npcs) as AnyRecord;
    const rawQuests = structuredClone(content.raw.quests) as AnyRecord;
    const baseCatalog = buildQuestCatalog(
      content.raw.quests.templates as RawCatalogTemplate[],
      [...content.npcs.keys()],
      { requireStepIds: true, residentMemories: content.residentMemories },
    );

    const fifthBeatId = 'memory.temporary_fifth.window';
    expect(baseCatalog.byId.has('story_test_fifth_epilogue')).toBe(false);
    expect(content.residentMemories.has(fifthBeatId)).toBe(false);

    const claireRow = (rawNpcs.npcs as AnyRecord[]).find((row) => row.id === 'claire')!;
    claireRow.memories.push({ beatId: fifthBeatId, en: 'The map has a new star.', zh: '地图上多了一颗星。', prop: 'routeMap' });

    const fifth: AnyRecord = {
      id: 'story_test_fifth_epilogue',
      kind: 'story',
      title: '第五条临时尾声',
      scene: 'town',
      npc: 'claire',
      repeat: 'once',
      steps: [
        { stepId: 'story_test_fifth_epilogue.01', type: 'interact', key: 'town:fountain:observe', mapId: 'town' },
        { stepId: 'story_test_fifth_epilogue.02', type: 'talk', npc: 'claire', mapId: 'town', beatId: fifthBeatId },
      ],
      reward: {},
    };
    rawQuests.templates.push(fifth);

    const rows = rawNpcs.npcs as AnyRecord[];
    const residentMemories = buildResidentMemoryIndex(rows);
    const npcIds = rows.map((row) => String(row.id));
    expect(validateQuestCatalog(rawQuests.templates as RawCatalogTemplate[], npcIds, {
      requireStepIds: true,
      residentMemories,
    })).toEqual([]);
    const extended = buildQuestCatalog(rawQuests.templates as RawCatalogTemplate[], npcIds, {
      requireStepIds: true,
      residentMemories,
    });
    expect(extended.byId.size).toBe(baseCatalog.byId.size + 1);
    expect(extended.byStepId.get('story_test_fifth_epilogue.02')?.step.beatId).toBe(fifthBeatId);

    // 若第五条引用了不属于 claire 的 beatId（比如 leo 的苹果记忆），即使夹带在真模板中同样被拒绝
    fifth.steps[1]!.beatId = 'resident.leo.red_apple';
    expectCatalogError(rawQuests.templates as RawCatalogTemplate[], npcIds, /points to wrong resident/, {
      requireStepIds: true,
      residentMemories,
    });
  });
});

const nonEmptyStringForTest = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const PRODUCTION_CONTENT_NAMES = ['items', 'skills', 'recipes', 'npcs', 'economy', 'scenes', 'quests'] as const;

function makeProductionContentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'plan74-res-mem-loader-'));
  const source = resolveContentDirectory();
  for (const name of PRODUCTION_CONTENT_NAMES) cpSync(join(source, `${name}.json`), join(dir, `${name}.json`));
  return dir;
}

function readFixtureJson(dir: string, name: string): AnyRecord {
  return JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8')) as AnyRecord;
}

function writeFixtureJson(dir: string, name: string, value: unknown): void {
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(value, null, 2), 'utf8');
}

function beatStepsOf(questsJson: AnyRecord): Array<{ template: AnyRecord; step: AnyRecord }> {
  const out: Array<{ template: AnyRecord; step: AnyRecord }> = [];
  for (const template of questsJson.templates as AnyRecord[]) {
    for (const step of template.steps as AnyRecord[]) {
      if (step.beatId !== undefined) out.push({ template, step });
    }
  }
  return out;
}

describe('生产内容加载器居民尾声严格校验（loadGameContentFrom）', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function freshContentDir(): string {
    const dir = makeProductionContentDir();
    tempDirs.push(dir);
    return dir;
  }

  it('生产 loader 从真实 npcs.npcs 构建 residentMemories 并随 requireStepIds 传入 buildQuestCatalog', () => {
    const dir = freshContentDir();
    const content = loadGameContentFrom(dir);
    const rawRows = content.raw.npcs.npcs as AnyRecord[];
    const expected = buildResidentMemoryIndex(rawRows);

    expect(content.residentMemories.size).toBe(expected.size);
    expect(content.residentMemories.size).toBeGreaterThan(0);
    for (const [beatId, memory] of expected) {
      expect(content.residentMemories.get(beatId)).toEqual(memory);
    }

    let beatStepsChecked = 0;
    for (const template of content.questCatalog.templates) {
      for (const step of template.steps) {
        if (step.beatId === undefined) continue;
        beatStepsChecked += 1;
        expect(step.type).toBe('talk');
        const memory = content.residentMemories.get(step.beatId);
        expect(memory, `${template.id} 的 beatId ${step.beatId} 应在生产回忆索引中`).toBeDefined();
        expect(memory?.npcId).toBe(step.npc);
        expect(nonEmptyStringForTest(memory?.en)).toBe(true);
        expect(nonEmptyStringForTest(memory?.zh)).toBe(true);
        expect(isResidentMemoryProp(memory?.prop)).toBe(true);
      }
    }
    expect(beatStepsChecked).toBe(beatStepsOf(content.raw.quests).length);
    expect(beatStepsChecked).toBeGreaterThanOrEqual(4);
  });

  it('生产 loader 拒绝 dangling beatId、跨居民 owner、非 talk 步与旧 story 派生 beatId（无旧兜底）', () => {
    // 1) dangling beatId
    const danglingDir = freshContentDir();
    const danglingQuests = readFixtureJson(danglingDir, 'quests');
    beatStepsOf(danglingQuests)[0]!.step.beatId = 'beat.completely.dangling';
    writeFixtureJson(danglingDir, 'quests', danglingQuests);
    expect(() => loadGameContentFrom(danglingDir)).toThrow(/missing from resident memories/);

    // 2) cross-owner：把同一条真实记忆记录整体移到另一位居民的 memories 下（beatId 仍在索引中，但 owner 变了）
    const crossDir = freshContentDir();
    const crossNpcs = readFixtureJson(crossDir, 'npcs');
    const crossQuests = readFixtureJson(crossDir, 'quests');
    const target = beatStepsOf(crossQuests)[0]!.step;
    const rows = crossNpcs.npcs as AnyRecord[];
    const ownerRow = rows.find((row) => Array.isArray(row.memories) && row.memories.some((m: AnyRecord) => m.beatId === target.beatId))!;
    expect(ownerRow).toBeDefined();
    const memIdx = (ownerRow.memories as AnyRecord[]).findIndex((m) => m.beatId === target.beatId);
    const [moved] = (ownerRow.memories as AnyRecord[]).splice(memIdx, 1);
    const otherRow = rows.find(
      (row) => row.id !== ownerRow.id && resolveQuestNpcId(String(row.id)) !== resolveQuestNpcId(String(ownerRow.id)),
    )!;
    expect(otherRow).toBeDefined();
    if (!Array.isArray(otherRow.memories)) otherRow.memories = [];
    (otherRow.memories as AnyRecord[]).push(moved);
    writeFixtureJson(crossDir, 'npcs', crossNpcs);
    expect(() => loadGameContentFrom(crossDir)).toThrow(/points to wrong resident/);

    // 3) 非 talk 步骤携带真实存在的 beatId
    const nonTalkDir = freshContentDir();
    const nonTalkQuests = readFixtureJson(nonTalkDir, 'quests');
    let attached = false;
    for (const t of nonTalkQuests.templates as AnyRecord[]) {
      for (const s of t.steps as AnyRecord[]) {
        if (!attached && s.type === 'interact' && s.beatId === undefined) {
          s.beatId = target.beatId;
          attached = true;
        }
      }
    }
    expect(attached).toBe(true);
    writeFixtureJson(nonTalkDir, 'quests', nonTalkQuests);
    expect(() => loadGameContentFrom(nonTalkDir)).toThrow(/must reference a talk step/);

    // 4) 旧 story 派生的 resident.<npc>.after 不在 memories 里，生产 loader 不得回退去 npc.story 找对白
    const legacyDir = freshContentDir();
    const legacyQuests = readFixtureJson(legacyDir, 'quests');
    const legacyTarget = beatStepsOf(legacyQuests)[0]!.step;
    legacyTarget.beatId = `resident.${String(legacyTarget.npc)}.after`;
    writeFixtureJson(legacyDir, 'quests', legacyQuests);
    expect(() => loadGameContentFrom(legacyDir)).toThrow(/missing from resident memories/);
  });

  it('生产 loader 对 npcs memories 中的坏 prop、空文案与重复 beatId 直接抛 QuestCatalogError', () => {
    const badPropDir = freshContentDir();
    const badPropNpcs = readFixtureJson(badPropDir, 'npcs');
    const rowWithMem = (badPropNpcs.npcs as AnyRecord[]).find((row) => Array.isArray(row.memories) && row.memories.length > 0)!;
    rowWithMem.memories[0].prop = 'sparkle';
    writeFixtureJson(badPropDir, 'npcs', badPropNpcs);
    expect(() => loadGameContentFrom(badPropDir)).toThrow(QuestCatalogError);
    expect(() => loadGameContentFrom(badPropDir)).toThrow(/unsupported prop "sparkle"/);

    const emptyTextDir = freshContentDir();
    const emptyTextNpcs = readFixtureJson(emptyTextDir, 'npcs');
    const rowText = (emptyTextNpcs.npcs as AnyRecord[]).find((row) => Array.isArray(row.memories) && row.memories.length > 0)!;
    rowText.memories[0].zh = '   ';
    writeFixtureJson(emptyTextDir, 'npcs', emptyTextNpcs);
    expect(() => loadGameContentFrom(emptyTextDir)).toThrow(/zh text/);

    const dupDir = freshContentDir();
    const dupNpcs = readFixtureJson(dupDir, 'npcs');
    const rowDup = (dupNpcs.npcs as AnyRecord[]).find((row) => Array.isArray(row.memories) && row.memories.length > 0)!;
    rowDup.memories.push({ ...rowDup.memories[0] });
    writeFixtureJson(dupDir, 'npcs', dupNpcs);
    expect(() => loadGameContentFrom(dupDir)).toThrow(/duplicate beatId/);
  });

  it('生产 loader 临时第五条：配置新记忆与新模板即加载成功；漏配记忆则严格拒绝', () => {
    const base = gameContent();
    const fifthBeatId = 'memory.fifth.production_epilogue';
    expect(base.residentMemories.has(fifthBeatId)).toBe(false);

    const makeFifth = () => ({
      id: 'story_test_fifth_loader',
      kind: 'story',
      title: '第五条加载器验证',
      scene: 'town',
      npc: 'claire',
      repeat: 'once',
      steps: [
        { stepId: 'story_test_fifth_loader.01', type: 'interact', key: 'town:fountain:observe', mapId: 'town' },
        { stepId: 'story_test_fifth_loader.02', type: 'talk', npc: 'claire', mapId: 'town', beatId: fifthBeatId },
      ],
      reward: {},
    });

    const goodDir = freshContentDir();
    const goodNpcs = readFixtureJson(goodDir, 'npcs');
    const goodQuests = readFixtureJson(goodDir, 'quests');
    (goodNpcs.npcs as AnyRecord[]).find((row) => row.id === 'claire')!.memories.push({
      beatId: fifthBeatId, en: 'The fifth window is bright.', zh: '第五扇窗亮了。', prop: 'litWindow',
    });
    goodQuests.templates.push(makeFifth());
    writeFixtureJson(goodDir, 'npcs', goodNpcs);
    writeFixtureJson(goodDir, 'quests', goodQuests);

    const loaded = loadGameContentFrom(goodDir);
    expect(loaded.questCatalog.byId.size).toBe(base.questCatalog.byId.size + 1);
    expect(loaded.templates.has('story_test_fifth_loader')).toBe(true);
    expect(loaded.residentMemories.get(fifthBeatId)).toEqual({
      beatId: fifthBeatId, en: 'The fifth window is bright.', zh: '第五扇窗亮了。', prop: 'litWindow', npcId: 'claire',
    });
    expect(loaded.questCatalog.byStepId.get('story_test_fifth_loader.02')?.step.beatId).toBe(fifthBeatId);

    // 漏在 npcs.json 声明 memories 的第五条：生产 loader 不得跳过 beatId 校验
    const missingDir = freshContentDir();
    const missingQuests = readFixtureJson(missingDir, 'quests');
    missingQuests.templates.push(makeFifth());
    writeFixtureJson(missingDir, 'quests', missingQuests);
    expect(() => loadGameContentFrom(missingDir)).toThrow(/missing from resident memories/);
  });
});

describe('任务进度（ii）：读档缺失 stepId 一次性映射、无丢档 / 无错 ID / 无越界完成发奖', () => {
  let db: Db;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dreamtown-res-quests-'));
    db = openDb(join(dir, 'test.sqlite'));
    db.raw
      .prepare("INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'h', ?, ?)")
      .run(USER_ID, USER_ID, 'ResQ', NOW_ISO, NOW_ISO);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function seedDb(quests: AnyRecord[], characterId = CHAR_ID): void {
    const bundle = makeBundle(characterId, (p: AnyRecord) => {
      p.quests = quests;
      p.progress.storyFlags = { 'done:unrelated_story': true };
    });
    db.tx(() => {
      createCharacterRecordInTx(db, USER_ID, characterId, bundle, NOW_ISO);
    });
  }

  it('服务端真实读档（loadBundle / buildMapView）对合法缺失 stepId 映射一次、保留全部记录、不重发奖励或改错 ID', () => {
    const catalog = gameContent().questCatalog;
    const rWalk = makeQuestRecord('story74_first_walk', 0, { questId: 'r_walk' });
    delete rWalk.stepId;
    const rHome = makeQuestRecord('story_new_home', 1, { questId: 'r_home1' });
    delete rHome.stepId;
    const rLight = makeQuestRecord('story74_home_light', 2, { questId: 'r_light2' });
    delete rLight.stepId;
    const rOor = makeQuestRecord('story_bunny_birthday', 12, { questId: 'r_oor' });
    delete rOor.stepId;
    const rGhost = makeQuestRecord('ghost_template_missing', 0, { questId: 'r_ghost', templateId: 'ghost_template_missing' });
    delete rGhost.stepId;
    const rConflict = makeQuestRecord('challenge_dessert', 0, { questId: 'r_conflict', stepId: 'challenge_starry.01' });
    const rClaimed = makeQuestRecord('challenge_starry', 1, { questId: 'r_claimed', status: 'claimed', stepId: 'challenge_starry.01' });

    seedDb([rWalk, rHome, rLight, rOor, rGhost, rConflict, rClaimed]);
    const first = loadBundle(db, USER_ID, CHAR_ID);
    const pb = first.profiles[0];
    const quests = pb.quests as AnyRecord[];
    const byQuestId = new Map<string, AnyRecord>(quests.map((q): [string, AnyRecord] => [String(q.questId), q]));

    // 一条记录都不丢（含未知模板、越界、非 active、冲突 stepId）
    expect(quests.map((q) => q.questId)).toEqual([
      'r_walk',
      'r_home1',
      'r_light2',
      'r_oor',
      'r_ghost',
      'r_conflict',
      'r_claimed',
    ]);

    // 合法 active 缺失 stepId：严格按模板 steps[stepIndex].stepId 映射，stepIndex / status 原样保留
    expect(byQuestId.get('r_walk')).toMatchObject({ status: 'active', stepIndex: 0, stepId: 'story74_first_walk.01' });
    expect(byQuestId.get('r_home1')).toMatchObject({ status: 'active', stepIndex: 1, stepId: 'story_new_home.02' });
    expect(byQuestId.get('r_light2')).toMatchObject({ status: 'active', stepIndex: 2, stepId: 'story74_home_light.03' });
    for (const id of ['r_walk', 'r_home1', 'r_light2']) {
      const rec = byQuestId.get(id)!;
      const entry = catalog.byStepId.get(String(rec.stepId));
      expect(entry?.templateId).toBe(rec.templateId);
      expect(entry?.stepIndex).toBe(rec.stepIndex);
    }

    // 越界 active：省略 stepId，不改成 completed，stepIndex 不动
    expect(byQuestId.get('r_oor')).toMatchObject({ status: 'active', stepIndex: 12 });
    expect(Object.hasOwn(byQuestId.get('r_oor')!, 'stepId')).toBe(false);
    // 未知模板：记录保留、stepIndex / status 不动、不补 stepId
    expect(byQuestId.get('r_ghost')).toMatchObject({ status: 'active', stepIndex: 0 });
    expect(Object.hasOwn(byQuestId.get('r_ghost')!, 'stepId')).toBe(false);
    // 已存在但冲突的 stepId：读档不拿它当推进依据，也不悄悄改写
    expect(byQuestId.get('r_conflict')).toMatchObject({ status: 'active', stepIndex: 0, stepId: 'challenge_starry.01' });
    // 非 active：记录原样保留（含已有 stepId），规范化只补 active 缺失的 stepId、不清理非 active 已有 stepId
    expect(byQuestId.get('r_claimed')).toEqual(rClaimed);
    expect(byQuestId.get('r_claimed')).toMatchObject({ status: 'claimed', stepIndex: 1, stepId: 'challenge_starry.01' });
    expect(Object.hasOwn(byQuestId.get('r_claimed')!, 'stepId')).toBe(true);

    // 读档规范化只修 stepId，绝不发奖励或重写故事完成标记
    expect(pb.inventory.coins).toBe(25);
    expect(pb.progress.claimedEventIds).toEqual([]);
    expect(pb.progress.storyFlags).toEqual({ 'done:unrelated_story': true });

    // 幂等（mapped once）：对已规范化结果再跑共享规范化返回 0，内容完全不变
    const snapshot = structuredClone(quests);
    expect(normalizeLoadedQuestRecords(quests, gameContent().templates)).toBe(0);
    expect(quests).toEqual(snapshot);

    // 写回持久域后再次读档，stepId 不变、记录不增不减；地图读视图同样规范化一次
    writeCharacterBundleInTx(db, USER_ID, CHAR_ID, first, { version: 2, mapId: 'town', nowIso: LATER_ISO });
    const second = loadBundle(db, USER_ID, CHAR_ID);
    expect(second.profiles[0].quests).toEqual(snapshot);

    const view = buildMapView(db, USER_ID, CHAR_ID, 'town').view;
    expect(view.quests).toHaveLength(7);
    const viewWalk = view.quests.find((q) => q.questId === 'r_walk');
    expect(viewWalk).toMatchObject({ status: 'active', stepIndex: 0, stepId: 'story74_first_walk.01' });
    expect(normalizeLoadedQuestRecords(view.quests, gameContent().templates)).toBe(0);
  });

  it('负 / 非整数越界 stepIndex 在读档与状态转移中都不补错 ID、不自动完成', () => {
    const steps = gameContent().templates.get('story74_first_walk')!.steps as QuestStepSpec[];
    const templatesById = new Map<string, { steps: readonly QuestStepSpec[] }>([['story74_first_walk', { steps }]]);
    for (const badIndex of [-1, 0.5, 99]) {
      const rec: AnyRecord = {
        questId: `bad_idx_${String(badIndex)}`,
        templateId: 'story74_first_walk',
        status: 'active',
        stepIndex: badIndex,
        stepState: { done: [], flag: false },
        cooked: [],
      };
      const records = [rec];
      normalizeLoadedQuestRecords(records, templatesById);
      expect(rec.status).toBe('active');
      expect(rec.stepIndex).toBe(badIndex);
      expect(Object.hasOwn(rec, 'stepId')).toBe(false);

      const changed = advanceQuestRecord({
        quest: rec as unknown as MutableQuestProgress,
        steps,
        event: { type: 'interact', key: 'town:fountain:observe' },
        currentMap: 'town',
      });
      expect(changed).toBe(false);
      expect(rec.status).toBe('active');
      expect(rec.stepIndex).toBe(badIndex);
    }
  });

  it('规范化后的合法任务正常推进并发奖一次；越界与冲突 stepId 记录不完成、不领赏', () => {
    const vWalk = makeQuestRecord('story74_first_walk', 0, { questId: 'v_walk' });
    delete vWalk.stepId;
    const vHome = makeQuestRecord('story_new_home', 1, { questId: 'v_home' });
    delete vHome.stepId;
    const badOor = makeQuestRecord('story_bunny_birthday', 12, { questId: 'bad_oor' });
    delete badOor.stepId;
    const badConflict = makeQuestRecord('challenge_dessert', 0, { questId: 'bad_conflict', stepId: 'challenge_starry.01' });
    const badTooHigh = makeQuestRecord('challenge_starry', 99, { questId: 'bad_too_high' });
    delete badTooHigh.stepId;

    seedDb([vWalk, vHome, badOor, badConflict, badTooHigh]);
    const loaded = loadBundle(db, USER_ID, CHAR_ID);
    const save = loaded.profiles[0] as AnyRecord;
    const content = gameContent();
    const findRec = (id: string): AnyRecord | undefined =>
      (save.quests as AnyRecord[]).find((q) => q.questId === id);

    // 1) 完成 v_walk 第 0 步（interact town:fountain:observe）只推进 v_walk 到 .02
    expect(applyEventIntent(save, eventIntent({ type: 'interact', key: 'town:fountain:observe' }), 'town', NOW + 100)).toBe(true);
    expect(findRec('v_walk')).toMatchObject({ stepIndex: 1, stepId: 'story74_first_walk.02', status: 'active' });
    expect(findRec('v_home')).toMatchObject({ stepIndex: 1, stepId: 'story_new_home.02', status: 'active' });

    // 2) v_home 第 1 步 place → 第 2 步 pet：发奖前只推进，未结算前 coins 不变
    applyEvent(save, { type: 'place', room: 'home', furniture: 'bed' }, content, NOW + 110, undefined, 'home');
    settle(save, content, NOW + 111, undefined, 'home');
    expect(findRec('v_home')).toMatchObject({ stepIndex: 2, stepId: 'story_new_home.03', status: 'active' });
    expect(save.inventory.coins).toBe(25);

    applyEvent(save, { type: 'pet', action: 'pet' }, content, NOW + 120, undefined, 'home');
    settle(save, content, NOW + 121, undefined, 'home');
    expect(findRec('v_home')).toBeUndefined(); // completed → claimed 后由 settle 移出活动列表
    expect(save.progress.storyFlags['done:story_new_home']).toBe(true);
    expect(save.inventory.coins).toBe(30); // story_new_home reward coins [5,5]
    expect((save.progress.claimedEventIds as string[]).filter((id) => id === 'quest:v_home')).toHaveLength(1);

    // 重复 settle 不重复发奖
    settle(save, content, NOW + 122, undefined, 'home');
    expect(save.inventory.coins).toBe(30);
    expect((save.progress.claimedEventIds as string[]).filter((id) => id === 'quest:v_home')).toHaveLength(1);

    // 3) v_walk 完成第 1 步（talk claire @ town），story74 reward 为 {} 只记故事标记与一次性结算键
    expect(applyEventIntent(save, eventIntent({ type: 'talk', npc: 'claire' }), 'town', NOW + 130)).toBe(true);
    expect(findRec('v_walk')).toBeUndefined();
    expect(save.progress.storyFlags['done:story74_first_walk']).toBe(true);
    expect((save.progress.claimedEventIds as string[]).filter((id) => id === 'quest:v_walk')).toHaveLength(1);

    // 4) 对越界 / 冲突 stepId 记录灌入它们各自步骤对应的真实事件并结算：仍 active、不完成、不发奖
    applyEvent(save, { type: 'catwalk', theme: 'dessert' }, content, NOW + 140, undefined, 'boutique');
    applyEvent(save, { type: 'catwalk', theme: 'starry' }, content, NOW + 141, undefined, 'boutique');
    applyEvent(save, { type: 'talk', npc: 'mimi' }, content, NOW + 142, undefined, 'town');
    settle(save, content, NOW + 143, undefined, 'town');

    expect((save.quests as AnyRecord[]).map((q) => q.questId).sort()).toEqual(['bad_conflict', 'bad_oor', 'bad_too_high']);
    expect(findRec('bad_conflict')).toMatchObject({ status: 'active', stepIndex: 0, stepId: 'challenge_starry.01' });
    expect(findRec('bad_oor')).toMatchObject({ status: 'active', stepIndex: 12 });
    expect(Object.hasOwn(findRec('bad_oor')!, 'stepId')).toBe(false);
    expect(findRec('bad_too_high')).toMatchObject({ status: 'active', stepIndex: 99 });

    expect(save.progress.storyFlags).toEqual({
      'done:unrelated_story': true,
      'done:story_new_home': true,
      'done:story74_first_walk': true,
    });
    expect(save.inventory.coins).toBe(30);
    for (const badId of ['quest:bad_oor', 'quest:bad_conflict', 'quest:bad_too_high']) {
      expect(save.progress.claimedEventIds).not.toContain(badId);
    }
  });
});

describe('任务规则（iii）：错地图 / 错居民不推进，一个事件最多推进一步', () => {
  it('错地图：服务端互动意图拒绝未登记地图提交，步骤 mapId 也拒绝不匹配或未提供 currentMap 的事实', () => {
    const content = gameContent();
    const save = makeSave((s) => {
      s.quests.push(makeQuestRecord('story74_first_walk', 0, { questId: 'q_map_walk' }));
    });
    const q = save.quests[0] as AnyRecord;
    const before = structuredClone(q);

    // town:fountain:observe 登记地图为 town，在 home 提交被服务端拒绝且无副作用
    expectInvalidIntent(() =>
      applyEventIntent(save, eventIntent({ type: 'interact', key: 'town:fountain:observe' }), 'home', NOW),
    );
    expect(q).toEqual(before);
    expect(save.progress.claimedEventIds).toEqual([]);
    expect(save.progress.storyFlags).toEqual({});

    // 即使互动键本身 maps:'*'（天气全图可观察），声明了 mapId:'home' 的步骤在 town 也不匹配、未给 currentMap 也不猜地图
    const weatherStep: QuestStepSpec = { type: 'interact', key: 'weather:rainy', mapId: 'home', stepId: 'w.01' };
    expect(matchesStepEvent(weatherStep, {}, { type: 'interact', key: 'weather:rainy' }, { currentMap: 'town' })).toBe(false);
    expect(matchesStepEvent(weatherStep, {}, { type: 'interact', key: 'weather:rainy' })).toBe(false);
    expect(matchesStepEvent(weatherStep, {}, { type: 'interact', key: 'weather:rainy' }, { currentMap: 'home' })).toBe(true);

    // 下层 applyEvent 带错 currentMap 同样不能推进带 mapId 的步骤
    applyEvent(save, { type: 'interact', key: 'town:fountain:observe' }, content, NOW + 1, undefined, 'home');
    expect(q).toMatchObject({ status: 'active', stepIndex: 0, stepId: 'story74_first_walk.01' });
  });

  it('错居民 / 交谈错地图：服务端推进中 talk 记录保持原步原 stepId 不发奖，本人本图才完成交付', () => {
    const save = makeSave((s) => {
      s.quests.push(makeQuestRecord('story74_first_walk', 1, { questId: 'q_person', stepId: 'story74_first_walk.02' }));
    });
    const q = save.quests[0] as AnyRecord;

    // 错人（leo 是合法居民，好感照加，但 claire 的交谈步不推进）
    expect(applyEventIntent(save, eventIntent({ type: 'talk', npc: 'leo' }), 'town', NOW)).toBe(true);
    expect(save.npcs.friendship.leo).toBe(1);
    expect(q).toMatchObject({ status: 'active', stepIndex: 1, stepId: 'story74_first_walk.02' });
    expect(save.progress.storyFlags['done:story74_first_walk']).toBeUndefined();
    expect(save.progress.claimedEventIds).not.toContain('quest:q_person');

    // 对人但错地图（claire 在 home 对话，step.mapId 为 town）：同样不推进
    expect(applyEventIntent(save, eventIntent({ type: 'talk', npc: 'claire' }), 'home', NOW + 1)).toBe(true);
    expect(q).toMatchObject({ status: 'active', stepIndex: 1, stepId: 'story74_first_walk.02' });

    // 本人 + 本图：正常交付完成并结算一次
    expect(applyEventIntent(save, eventIntent({ type: 'talk', npc: 'claire' }), 'town', NOW + 2)).toBe(true);
    expect(save.quests.find((x: AnyRecord) => x.questId === 'q_person')).toBeUndefined();
    expect(save.progress.storyFlags['done:story74_first_walk']).toBe(true);
    expect((save.progress.claimedEventIds as string[]).filter((id) => id === 'quest:q_person')).toHaveLength(1);

    // 别名与真人视为同一居民，错居民或未登记别名不能冒充
    const aliasTalk: QuestStepSpec = { type: 'talk', npc: 'mimi', stepId: 'a.01' };
    expect(matchesStepEvent(aliasTalk, { npc: 'mimi' }, { type: 'talk', npc: 'claire' }, { currentMap: 'town' })).toBe(true);
    expect(matchesStepEvent(aliasTalk, { npc: 'mimi' }, { type: 'talk', npc: 'leo' }, { currentMap: 'town' })).toBe(false);
    expect(matchesStepEvent({ type: 'talk', npc: 'claire', stepId: 'b.01' }, {}, { type: 'talk', npc: 'bunny' })).toBe(false);
  });

  it('一个事件一个步骤：连续相同可匹配步骤（含 cook.distinct 与状态步级联）单次事件只推进一次', () => {
    const content = gameContent();
    // (a) 真实模板 story_starlight_party 连续 3 个 cook distinct 步（index 3/4/5 → .04/.05/.06）
    const save = makeSave((s) => {
      s.quests.push(makeQuestRecord('story_starlight_party', 3, { questId: 'q_party_cook', stepId: 'story_starlight_party.04' }));
    });
    const cookQ = save.quests[0] as AnyRecord;
    expect(advanceQuest(cookQ, save, content, { type: 'cook', recipe: 'cake' }, 'bakery')).toBe(true);
    expect(cookQ).toMatchObject({ status: 'active', stepIndex: 4, stepId: 'story_starlight_party.05' });
    expect(cookQ.cooked).toEqual(['cake']);
    // 同配方 distinct 不重复记账、也不推进下一同类步
    expect(advanceQuest(cookQ, save, content, { type: 'cook', recipe: 'cake' }, 'bakery')).toBe(false);
    expect(cookQ).toMatchObject({ status: 'active', stepIndex: 4, stepId: 'story_starlight_party.05' });
    expect(cookQ.cooked).toEqual(['cake']);

    // (b) 连续 3 个完全相同的 talk 步：逐次事件各推进一步，末步后进入 completed 且省略 stepId
    const talkSteps: QuestStepSpec[] = [
      { type: 'talk', npc: 'claire', stepId: 'chain.01' },
      { type: 'talk', npc: 'claire', stepId: 'chain.02' },
      { type: 'talk', npc: 'claire', stepId: 'chain.03' },
    ];
    const progress: MutableQuestProgress = {
      status: 'active',
      stepIndex: 0,
      stepId: 'chain.01',
      stepState: { done: [], flag: false },
      cooked: [],
    };
    advanceQuestRecord({ quest: progress, steps: talkSteps, event: { type: 'talk', npc: 'claire' }, currentMap: 'town' });
    expect(progress).toMatchObject({ status: 'active', stepIndex: 1, stepId: 'chain.02' });
    advanceQuestRecord({ quest: progress, steps: talkSteps, event: { type: 'talk', npc: 'claire' }, currentMap: 'town' });
    expect(progress).toMatchObject({ status: 'active', stepIndex: 2, stepId: 'chain.03' });
    advanceQuestRecord({ quest: progress, steps: talkSteps, event: { type: 'talk', npc: 'claire' }, currentMap: 'town' });
    expect(progress.status).toBe('completed');
    expect(progress.stepIndex).toBe(3);
    expect(Object.hasOwn(progress, 'stepId')).toBe(false);

    // (c) 前置状态步已满足 + 当前事件步 + 下一事件步：状态步不占事件，但事件本身仍只消费一次
    const cascadeSteps: QuestStepSpec[] = [
      { type: 'dress', items: ['dress_pink'], stepId: 'cas.01' },
      { type: 'talk', npc: 'claire', stepId: 'cas.02' },
      { type: 'talk', npc: 'claire', stepId: 'cas.03' },
    ];
    const cascade: MutableQuestProgress = {
      status: 'active',
      stepIndex: 0,
      stepId: 'cas.01',
      stepState: { done: [], flag: false },
      cooked: [],
    };
    advanceQuestRecord({
      quest: cascade,
      steps: cascadeSteps,
      event: { type: 'talk', npc: 'claire' },
      currentMap: 'town',
      evalStateStep: (step) => (step.type === 'dress' ? true : undefined),
    });
    expect(cascade).toMatchObject({ status: 'active', stepIndex: 2, stepId: 'cas.03' });
  });
});
