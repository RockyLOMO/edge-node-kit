/**
 * 60 号 §8.1 / §8.2 的用例索引 game-client/tests/dynamic-visual/manifest.json：生成源核对、过期核对、分片，以及 planner 和 selection.mjs 的一致性。
 *
 * - 清单的唯一生成源在 game-client/tests/dynamic-visual/manifest-source.ts（RUNNERS / SOURCES / generateDynamicVisualManifest）；
 *   本文件只做核对：提交着的清单必须和现在从场景生成的一字不差；场景 / adapter / 协议这些源文件改了而清单没重新生成，这里红，
 *   verify 的计划同时 BLOCKED（selection.mjs 的 readCaseIndex 按源文件摘要核对）。
 * - 改了场景 / adapter / 协议后重录基线（纯 Node 资产生成脚本，不跑 vitest，Agent 本地也可直接执行）：
 *   在仓库根执行 `node tools/testing/update-baselines.mjs dynamic-manifest`（`--check` 只核对不写盘）。
 * - core/planner.ts 的 resolveAffectedCases（经 DynamicVisualRegistry）只是 selection.mjs 那条规则的 TypeScript 入口：这里在 320 组改动上
 *   逐项核对两边（outcome / reason / caseIds / paths / deletedDependencies / matrixSourcesChanged）完全一致。
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from 'vitest';
import {
  PLAN_ENV,
  ROOT_ENV,
  PROTOCOL_VERSION as SELECTION_PROTOCOL,
  POLICY_VERSION as SELECTION_POLICY,
  buildCaseManifest,
  buildDynamicVisualPlan,
  dynamicSelectionKey,
  isDynamicVisualSpec,
  planDynamicRunners,
  readCaseIndex,
  resolveDynamicSelection,
  runnerDependencies,
  serializeCaseManifest,
  shardCases,
  shardCoverage,
  sourcesDigestOf,
  specKey,
  visualInputFingerprint,
  type CaseManifest,
  type ChangeEntry,
  type RunnerInput,
} from '../../dynamic-visual/selection.mjs';
import { AutoDoorAdapter, ActorTrajectoryAdapter, BusVehicleAdapter } from '../../dynamic-visual/adapters/baselineAdapters.js';
import { HumanLabAdapter } from '../../dynamic-visual/adapters/human.js';
import { PET_ADAPTER_ACTIONS, PetLabAdapter } from '../../dynamic-visual/adapters/pet.js';
import { WorldTraceAdapter } from '../../dynamic-visual/adapters/worldTrace.js';
import { buildDependencyIndex, type AffectedCasesResult } from '../../dynamic-visual/core/planner.js';
import { DynamicVisualRegistry, computeCaseKey, type ScenarioDef } from '../../dynamic-visual/core/registry.js';
import type { AdapterCapabilities, ScenarioAdapter } from '../../dynamic-visual/core/types.js';
import {
  POLICY_VERSION,
  PROTOCOL_VERSION,
  VISUAL_REVIEW_ASSERTION_ID,
  type CaseDef,
} from '../../dynamic-visual/core/types.js';
import { selectShard } from '../../e2e/domains/dynamicVisual.js';
import { DOC57_TRACES_SCENARIO, DOC57_TRACES_DEPENDENCIES, DOC57_TRACES_SCENARIO_ID } from '../../dynamic-visual/scenarios/doc57Traces.js';
import {
  PET_CONTINUOUS_SCENARIO_ID,
  PET_EXTENDED_SCENARIO_ID,
  PET_PRODUCTION_DEPENDENCIES,
  PET_SCENARIO_ID,
  buildDoc57PetContinuousScenario,
  buildDoc57PetsScenario,
} from '../../dynamic-visual/scenarios/doc57Pets.js';
import {
  GARMENT_PRODUCTION_DEPENDENCIES,
  GARMENT_SCENARIO_ID,
  RELAXED_PANTS_OUTFITS,
  buildDoc55GarmentsScenario,
} from '../../dynamic-visual/scenarios/doc55Garments.js';
import { CONTINUOUS_OUTFIT_IDS, GARMENT_CONTINUOUS_SCENARIO_ID, buildDoc55GarmentsContinuousScenario } from '../../dynamic-visual/scenarios/doc55GarmentsContinuous.js';
import { GARMENT_LAB_SCENARIO_ID, buildDoc55GarmentsLabScenario } from '../../dynamic-visual/scenarios/doc55GarmentsLab.js';
import { ACCESSORY_LAB_SCENARIO_ID, buildDoc55AccessoriesLabScenario } from '../../dynamic-visual/scenarios/doc55AccessoriesLab.js';
import { DOC54_PET_ACTIONS_SCENARIO_ID, DOC54_PET_ACTIONS_SCENARIO } from '../../dynamic-visual/scenarios/doc54PetActions.js';

import { MARKET_LIFE_ADAPTER, MARKET_LIFE_SCENARIO, MARKET_LIFE_SPEC } from '../../dynamic-visual/scenarios/doc65MarketLife.js';
import {
  KITCHEN_CONTACT_SCENARIO,
  KITCHEN_HANDS_ADAPTER,
  KITCHEN_HANDS_SCENARIO,
  KITCHEN_HANDS_SPEC,
} from '../../dynamic-visual/scenarios/doc66KitchenHands.js';
import {
  PLAN74_ACTIONS_ADAPTER,
  PLAN74_ACTIONS_SCENARIO,
  PLAN74_ACTIONS_SCENARIO_ID,
  PLAN74_ACTIONS_SPEC,
  PLAN74_ACTION_IDS,
} from '../../dynamic-visual/scenarios/doc74Actions.js';
import {
  RUNNERS,
  SOURCES,
  generateDynamicVisualManifest,
  MANIFEST_REL_PATH,
} from '../../dynamic-visual/manifest-source.js';

const gameDir = resolve(__dirname, '../../..');
const repoDir = resolve(gameDir, '..');
const manifestFile = join(repoDir, MANIFEST_REL_PATH);

const globals = globalThis as Record<string, unknown>;
let prevDocument: unknown;
let prevWindow: unknown;
beforeAll(() => {
  // 宠物场景的 rig 表从真实渲染器读标记（motionOn()：家长开关没关、系统没要「减少动效」），和 dynamicVisualPets.test.ts 同一套
  prevDocument = globals.document;
  prevWindow = globals.window;
  globals.document = { documentElement: { dataset: { motion: 'on' } } };
  globals.window = { matchMedia: () => ({ matches: false }) };
});
afterAll(() => {
  if (prevDocument === undefined) delete globals.document;
  else globals.document = prevDocument;
  if (prevWindow === undefined) delete globals.window;
  else globals.window = prevWindow;
});

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
/** 文本换行统一成 LF：同一份提交按各台机器自己的 autocrlf 检出（测试服是 CRLF），和生成器的输出比之前先统一 */
const toLf = (text: string): string => text.replace(/\r\n/g, '\n');

/** 真实场景登记进注册表（planner 那条路径要用） */
function realRegistry() {
  const reg = new DynamicVisualRegistry();
  reg.registerAdapter(new PetLabAdapter());
  reg.registerAdapter(new WorldTraceAdapter());
  reg.registerAdapter(new HumanLabAdapter());
  // lab.pet 是浏览器 adapter（构造要真实 Page），planner 一致性只做场景登记校验，用同能力的声明桩
  reg.registerAdapter(labAdapterStub('lab.pet', ['animal'], PET_ADAPTER_ACTIONS, ['anchors', 'contact', 'bones', 'pose', 'state']));
  reg.registerAdapter(labAdapterStub('lab.garment', ['human'], ['walk', 'run', 'skip'], ['anchors', 'pose', 'state']));
  reg.registerAdapter(labAdapterStub('lab.accessory', ['human'], ['walk', 'run', 'skip'], ['anchors', 'pose', 'state', 'layers']));
  reg.registerAdapter(labAdapterStub(MARKET_LIFE_ADAPTER, ['human'], ['push_cart_through_entry'], ['collision', 'state'], 'scene'));
  reg.registerAdapter(labAdapterStub(KITCHEN_HANDS_ADAPTER, ['human'], ['cut', 'pour', 'stir', 'fridge', 'crack', 'scoop'], ['state'], 'scene', ['transition']));
  reg.registerAdapter(labAdapterStub(PLAN74_ACTIONS_ADAPTER, ['human'], [...PLAN74_ACTION_IDS], ['state'], 'scene', ['transition']));
  reg.registerScenario(buildDoc57PetsScenario());
  reg.registerScenario(buildDoc57PetsScenario({ extendedDetectors: true }));
  reg.registerScenario(buildDoc57PetContinuousScenario());
  reg.registerScenario(DOC54_PET_ACTIONS_SCENARIO);
  reg.registerScenario(DOC57_TRACES_SCENARIO);
  reg.registerScenario(buildDoc55GarmentsScenario());
  reg.registerScenario(buildDoc55GarmentsContinuousScenario());
  reg.registerScenario(buildDoc55GarmentsLabScenario());
  reg.registerScenario(buildDoc55AccessoriesLabScenario());
  reg.registerScenario(MARKET_LIFE_SCENARIO);
  reg.registerScenario(KITCHEN_HANDS_SCENARIO);
  reg.registerScenario(KITCHEN_CONTACT_SCENARIO);
  reg.registerScenario(PLAN74_ACTIONS_SCENARIO);
  return reg;
}

/** 真实场景登记用的浏览器 adapter 声明桩（只有能力声明；测试不跑它，只登记校验与选择规则） */
function labAdapterStub(
  id: string,
  kinds: readonly string[],
  actions: readonly string[],
  probes: readonly string[],
  mode: 'lab' | 'scene' = 'lab',
  supportedTimelines: AdapterCapabilities['supportedTimelines'] = mode === 'lab' ? ['cycle'] : ['path'],
): ScenarioAdapter {
  const capabilities: AdapterCapabilities = {
    supportedKinds: [...kinds],
    supportedActions: [...actions],
    supportedFacings: ['down', 'up', 'left', 'right'],
    supportedTimelines,
    probes: [...probes],
    modes: [mode],
  };
  return {
    id,
    version: 'test-stub',
    capabilities,
    async setup() {},
    async start() {},
    async seek() {},
    async step() {},
    async observe() {
      throw new Error('lab adapter stub: observe is not implemented');
    },
    async reset() {},
    async dispose() {},
  } as unknown as ScenarioAdapter;
}

/** 真实场景（宠物 36 + 扩展 36 + 连续 4 + 宠物行为 35 + 实际路径 64 + 服饰 432 + 服饰连续 192 + 服饰浏览器 432 + 持物 / 分层 / 背包 28 + 超市 1 + 厨房 96 + 74 小镇动作 11 = 1367） */
const REAL_SCENARIOS: readonly ScenarioDef[] = [
  buildDoc57PetsScenario(),
  buildDoc57PetsScenario({ extendedDetectors: true }),
  buildDoc57PetContinuousScenario(),
  DOC54_PET_ACTIONS_SCENARIO,
  DOC57_TRACES_SCENARIO,
  buildDoc55GarmentsScenario(),
  buildDoc55GarmentsContinuousScenario(),
  buildDoc55GarmentsLabScenario(),
  buildDoc55AccessoriesLabScenario(),
  MARKET_LIFE_SCENARIO,
  KITCHEN_HANDS_SCENARIO, KITCHEN_CONTACT_SCENARIO,
  PLAN74_ACTIONS_SCENARIO,
];

// ---------------------------------------------------------------------------
// 一致性对照用的合成场景（和 dynamicVisual.test.ts 的 U60-05 同一组：人 / 衣装 / 宠物 / 门 / 公交，依赖是仓库里真实存在的路径）
// ---------------------------------------------------------------------------

const HUMAN = 'game-client/src/renderers/actor/character.ts';
const GARMENT = 'game-client/src/renderers/actor/clothing.ts';
const PET = 'game-client/src/renderers/actor/pets.ts';
const LIMB = 'game-client/src/core/scene/movement/upperLimb.ts';
const DOOR = 'game-client/src/core/scene/interaction/autoDoor.ts';
const BUS = 'game-client/src/core/scene/bus_company/busSim.ts';

function syntheticCase(overrides: Partial<CaseDef> = {}): CaseDef {
  return {
    id: 'case-base',
    subject: { kind: 'human', id: 'player_f', geometryKey: 'human-f-v1' },
    actionId: 'walk',
    view: { id: 'down-1x', facing: 'down', zoom: 1 },
    timeline: { kind: 'cycle', phases: 32, minFrames: 32, seamCheck: true },
    seed: 1001,
    adapterId: 'adapter-actor-trajectory',
    dependencies: [HUMAN],
    assertionIds: ['D01_ConnectionCheck', VISUAL_REVIEW_ASSERTION_ID],
    parameters: {},
    ...overrides,
  };
}

const SYNTHETIC: readonly ScenarioDef[] = [
  {
    id: 'sc-human',
    domain: 'human',
    dependencies: [HUMAN],
    cases: [syntheticCase({ id: 'human-walk', dependencies: [HUMAN] }), syntheticCase({ id: 'human-hold-walk', actionId: 'hold_walk', dependencies: [HUMAN, LIMB] })],
  },
  { id: 'sc-garment-dress', domain: 'garment', dependencies: [GARMENT], cases: [syntheticCase({ id: 'garment-dress01', dependencies: [GARMENT, HUMAN] })] },
  {
    id: 'sc-pet-cat',
    domain: 'pet',
    dependencies: [PET],
    cases: [syntheticCase({ id: 'pet-cat-walk', subject: { kind: 'animal', id: 'cat', geometryKey: 'cat-v1' }, dependencies: [PET, 'game-client/src/core/scene/movement/animalSolver.ts'] })],
  },
  {
    id: 'sc-door',
    domain: 'home',
    dependencies: [DOOR],
    cases: [
      syntheticCase({
        id: 'door-cycle',
        subject: { kind: 'environment', id: 'auto_door', geometryKey: 'door-v1' },
        actionId: 'auto_door_cycle',
        view: { id: 'front-1x', zoom: 1 },
        timeline: { kind: 'transition', minFrames: 16 },
        adapterId: 'adapter-auto-door',
        assertionIds: ['D04_CollisionCheck', 'D11_StateTransitionCheck', VISUAL_REVIEW_ASSERTION_ID],
        dependencies: [DOOR],
      }),
    ],
  },
  {
    id: 'sc-bus',
    domain: 'town',
    dependencies: [BUS],
    cases: [
      syntheticCase({
        id: 'bus-route',
        subject: { kind: 'entity', id: 'town_bus', geometryKey: 'bus-v1' },
        actionId: 'bus_route_segment',
        view: { id: 'map-1x', zoom: 1 },
        timeline: { kind: 'path', minFrames: 20 },
        adapterId: 'adapter-bus-vehicle',
        assertionIds: ['D01_ConnectionCheck', 'D03_TrajectoryCheck', 'D04_CollisionCheck', 'D07_MotionContinuityCheck', 'D11_StateTransitionCheck', VISUAL_REVIEW_ASSERTION_ID],
        dependencies: [BUS],
      }),
    ],
  },
];

function syntheticRegistry() {
  const reg = new DynamicVisualRegistry();
  reg.registerAdapter(new ActorTrajectoryAdapter());
  reg.registerAdapter(new AutoDoorAdapter());
  reg.registerAdapter(new BusVehicleAdapter());
  for (const scenario of SYNTHETIC) reg.registerScenario(scenario);
  return reg;
}

/** 一组场景 → 清单 → 再经 JSON 一来一回（工具链读到的就是 JSON）：planner 那条路径必须和直接用它选的结果一致 */
function manifestOf(scenarios: readonly ScenarioDef[], runners: readonly RunnerInput[] = []): CaseManifest {
  const index = buildDependencyIndex(scenarios);
  const { manifest, problems } = buildCaseManifest({
    runners,
    entries: index.entries.map((entry) => ({ scenario: { id: entry.scenarioId, domain: entry.domain, dependencies: [...(index.scenarioDependencies.get(entry.scenarioId) ?? [])] }, case: entry.case, caseHash: computeCaseKey(entry.case).caseHash })),
    sources: [],
    read: () => '',
    generator: 'test',
  });
  expect(problems).toEqual([]);
  return JSON.parse(serializeCaseManifest(manifest)) as CaseManifest;
}

const SYNTHETIC_RUNNERS: readonly RunnerInput[] = [
  { file: 'game-client/tests/e2e/domains/home.dynamic-visual-door.spec.ts', kind: 'e2e', runner: 'scene', scenarios: ['sc-door'], shardCount: 2 },
  { file: 'game-client/tests/e2e/domains/town.dynamic-visual-bus.spec.ts', kind: 'e2e', runner: 'scene', scenarios: ['sc-bus'] },
  { file: 'game-client/tests/e2e/domains/home.dynamic-visual-player.spec.ts', kind: 'e2e', runner: 'lab', scenarios: ['sc-human', 'sc-garment-dress', 'sc-pet-cat'], shardCount: 4 },
];

/** 确定性的伪随机（LCG）：同一份种子生成同一组改动 */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const STATUSES = ['M', 'A', 'D', 'R100', '?', undefined];

function permutations(pool: readonly string[], count: number, seed: number): ChangeEntry[][] {
  const random = rng(seed);
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const out: ChangeEntry[][] = [];
  for (let n = 0; n < count; n++) {
    const size = 1 + Math.floor(random() * 4);
    const entries: ChangeEntry[] = [];
    for (let i = 0; i < size; i++) {
      const path = pick(pool);
      if (path.includes('upperLimb')) {
        // 改名 / 删除声明了的依赖：新旧路径都要算
        const status = pick(STATUSES);
        entries.push(status === 'R100' ? { path: 'game-client/src/core/scene/upperLimb2.ts', status, oldPath: path } : status === undefined ? path : { path, status });
      } else {
        const status = pick(STATUSES);
        entries.push(status === undefined ? path : { path, status: String(status) });
      }
    }
    out.push(entries);
  }
  return out;
}

function expectAgree(registry: DynamicVisualRegistry, manifest: CaseManifest, changes: ChangeEntry[], label: string): void {
  const viaPlanner: AffectedCasesResult = registry.resolveAffectedCases(changes);
  const direct = resolveDynamicSelection(changes, manifest);
  expect({ outcome: viaPlanner.outcome, reason: viaPlanner.reason, caseIds: viaPlanner.caseIds, unmatched: viaPlanner.unmatched, deletedDependencies: viaPlanner.deletedDependencies, matrixSourcesChanged: viaPlanner.matrixSourcesChanged, paths: viaPlanner.paths, fullFallback: viaPlanner.fullFallback }, label)
    .toEqual({ outcome: direct.outcome, reason: direct.reason, caseIds: direct.caseIds, unmatched: direct.unmatched, deletedDependencies: direct.deletedDependencies, matrixSourcesChanged: direct.matrixSourcesChanged, paths: direct.paths, fullFallback: direct.fullFallback });
  expect(viaPlanner.cases.map((c) => c.id), `${label}: cases`).toEqual(direct.caseIds);
  // 哈希和 id 一一对应：工具链按 caseHash 绑定证据，planner 按 caseId 回查 CaseDef，两边说的是同一批 case
  const byId = new Map(manifest.cases.map((c) => [c.caseId, c.caseHash] as const));
  expect(viaPlanner.cases.map((c) => computeCaseKey(c).caseHash), `${label}: caseHash of the selected CaseDefs`).toEqual(direct.caseIds.map((id) => byId.get(id)));
}

// ---------------------------------------------------------------------------

describe('60 号 §8.1 / §8.2: 用例索引 manifest.json', () => {
  const { manifest, problems } = generateDynamicVisualManifest(repoDir);

  it('清单从真实场景生成：1367 个 case、每个都有 runner、哈希是 caseKey 的 SHA-256、场景依赖排序、无结构问题', () => {
    const PET_SPEC = 'game-client/tests/e2e/home/home.dynamic-visual-pets.spec.ts';
    const PET_ACTION_SPEC = 'game-client/tests/e2e/home/home.dynamic-visual-pet-actions.spec.ts';
    const GARMENT_SPEC = 'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts';
    const GARMENT_CONT_SPEC = 'game-client/tests/e2e/home/home.dynamic-visual-garments-continuous.spec.ts';
    const ACCESSORY_SPEC = 'game-client/tests/e2e/home/home.dynamic-visual-accessories.spec.ts';
    expect(problems).toEqual([]);
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(manifest.policyVersion).toBe(SELECTION_POLICY);
    expect(manifest.totals.cases).toBe(1367);
    expect(manifest.cases.filter((c) => c.scenario === PET_SCENARIO_ID)).toHaveLength(36);
    expect(manifest.cases.filter((c) => c.scenario === DOC54_PET_ACTIONS_SCENARIO_ID)).toHaveLength(35);
    expect(manifest.cases.filter((c) => c.scenario === PET_EXTENDED_SCENARIO_ID)).toHaveLength(36);
    expect(manifest.cases.filter((c) => c.scenario === PET_CONTINUOUS_SCENARIO_ID)).toHaveLength(4);
    expect(manifest.cases.filter((c) => c.scenario === DOC57_TRACES_SCENARIO_ID)).toHaveLength(64);
    expect(manifest.cases.filter((c) => c.scenario === GARMENT_SCENARIO_ID)).toHaveLength(432);
    expect(manifest.cases.filter((c) => c.scenario === GARMENT_CONTINUOUS_SCENARIO_ID)).toHaveLength(192);
    expect(manifest.cases.filter((c) => c.scenario === GARMENT_LAB_SCENARIO_ID)).toHaveLength(432);
    expect(CONTINUOUS_OUTFIT_IDS).toEqual([
      'jacket-tee', ...RELAXED_PANTS_OUTFITS.map((o) => o.id), 'hoodie-shorts-basket', 'cardigan-wide-boots', 'sweater-kilt',
    ]);
    for (const id of CONTINUOUS_OUTFIT_IDS) {
      for (const scenario of [GARMENT_SCENARIO_ID, GARMENT_LAB_SCENARIO_ID, GARMENT_CONTINUOUS_SCENARIO_ID]) {
        expect(manifest.cases.filter((c) => c.scenario === scenario && c.caseId.includes(`.${id}.`)), `${id} / ${scenario}`).toHaveLength(24);
      }
    }
    expect(manifest.cases.filter((c) => c.scenario === ACCESSORY_LAB_SCENARIO_ID)).toHaveLength(28);
    for (const scenario of [KITCHEN_HANDS_SCENARIO, KITCHEN_CONTACT_SCENARIO]) {
      expect(manifest.cases.filter(c => c.scenario === scenario.id)).toHaveLength(48);
      expect(new Set(scenario.cases.map(c => c.parameters.stepId)).size).toBe(4);
    }
    expect(manifest.scenarios.map((s) => s.id).sort()).toEqual(
      [KITCHEN_HANDS_SCENARIO.id, KITCHEN_CONTACT_SCENARIO.id, MARKET_LIFE_SCENARIO.id, ACCESSORY_LAB_SCENARIO_ID, DOC54_PET_ACTIONS_SCENARIO_ID, DOC57_TRACES_SCENARIO_ID, GARMENT_CONTINUOUS_SCENARIO_ID, GARMENT_LAB_SCENARIO_ID, GARMENT_SCENARIO_ID, PET_CONTINUOUS_SCENARIO_ID, PET_EXTENDED_SCENARIO_ID, PET_SCENARIO_ID, PLAN74_ACTIONS_SCENARIO_ID].sort(),
    );
    for (const s of manifest.scenarios) {
      expect(s.dependencies, s.id).toEqual([...s.dependencies].sort());
      expect(s.caseCount).toBe(manifest.cases.filter((c) => c.scenario === s.id).length);
    }
    for (const c of manifest.cases) {
      expect(c.caseHash).toMatch(/^[0-9a-f]{64}$/);
      expect(c.dependencies).toEqual([...c.dependencies].sort());
      expect(c.timeline.minFrames).toBeGreaterThan(0);
      // 57 号宠物扩展 / 连续矩阵、54 号宠物专属行为与 55 号服饰 / 连续 / 持物分层浏览器矩阵绑定各自的真实浏览器 e2e runner（spec 字段）；
      // 纯 Node 场景（默认宠物、实景、Node 服饰）另有 unit runner；浏览器专属矩阵没有 unit runner
      if (c.scenario === PET_EXTENDED_SCENARIO_ID || c.scenario === PET_CONTINUOUS_SCENARIO_ID) expect(c.spec).toBe(PET_SPEC);
      else if (c.scenario === DOC54_PET_ACTIONS_SCENARIO_ID) expect(c.spec).toBe(PET_ACTION_SPEC);
      else if (c.scenario === GARMENT_CONTINUOUS_SCENARIO_ID) expect(c.spec).toBe(GARMENT_CONT_SPEC);
      else if (c.scenario === GARMENT_LAB_SCENARIO_ID) expect(c.spec).toBe(GARMENT_SPEC);
      else if (c.scenario === ACCESSORY_LAB_SCENARIO_ID) expect(c.spec).toBe(ACCESSORY_SPEC);
      else if (c.scenario === MARKET_LIFE_SCENARIO.id) expect(c.spec).toBe(MARKET_LIFE_SPEC);
      else if (c.scenario === KITCHEN_HANDS_SCENARIO.id || c.scenario === KITCHEN_CONTACT_SCENARIO.id) expect(c.spec).toBe(KITCHEN_HANDS_SPEC);
      else if (c.scenario === PLAN74_ACTIONS_SCENARIO_ID) expect(c.spec).toBe(PLAN74_ACTIONS_SPEC);
      else expect(c.spec).toBeNull();
      if (c.scenario === PET_CONTINUOUS_SCENARIO_ID || c.scenario === GARMENT_CONTINUOUS_SCENARIO_ID || c.scenario === GARMENT_LAB_SCENARIO_ID || c.scenario === ACCESSORY_LAB_SCENARIO_ID || c.scenario === MARKET_LIFE_SCENARIO.id || c.scenario === KITCHEN_HANDS_SCENARIO.id || c.scenario === KITCHEN_CONTACT_SCENARIO.id || c.scenario === PLAN74_ACTIONS_SCENARIO_ID) {
        expect(c.unit).toBeUndefined();
      } else {
        const unitRunners = RUNNERS.filter((r) => r.kind === 'unit' && r.scenarios.includes(c.scenario));
        expect(unitRunners, c.scenario).toHaveLength(1);
        expect(c.unit).toBe(unitRunners[0].file);
      }
    }
    expect(manifest.runners.map((r) => r.file)).toContain('game-client/tests/e2e/home/home.dynamic-visual-base.spec.ts');
    expect(manifest.runners.map((r) => r.file)).toContain(GARMENT_SPEC);
    expect(manifest.runners.map((r) => r.file)).toContain(ACCESSORY_SPEC);
    const petRunner = manifest.runners.find((r) => r.file === PET_SPEC);
    expect(petRunner).toMatchObject({ kind: 'e2e', runner: 'lab', scenarios: [PET_EXTENDED_SCENARIO_ID, PET_CONTINUOUS_SCENARIO_ID], shardCount: 3 });
    expect(petRunner?.wholeFile).toBeUndefined();
    const garmentRunner = manifest.runners.find((r) => r.file === GARMENT_SPEC);
    expect(garmentRunner).toMatchObject({ kind: 'e2e', runner: 'lab', scenarios: [GARMENT_LAB_SCENARIO_ID], shardCount: 16 });
    expect(garmentRunner?.wholeFile).toBeUndefined();
    const garmentContRunner = manifest.runners.find((r) => r.file === GARMENT_CONT_SPEC);
    expect(garmentContRunner).toMatchObject({ kind: 'e2e', runner: 'lab', scenarios: [GARMENT_CONTINUOUS_SCENARIO_ID], shardCount: 32 });
    expect(garmentContRunner?.wholeFile).toBeUndefined();
    const accessoryRunner = manifest.runners.find((r) => r.file === ACCESSORY_SPEC);
    expect(accessoryRunner).toMatchObject({ kind: 'e2e', runner: 'lab', scenarios: [ACCESSORY_LAB_SCENARIO_ID], shardCount: 4 });
    expect(accessoryRunner?.wholeFile).toBeUndefined();
    expect(manifest.runners.find((r) => r.file === KITCHEN_HANDS_SPEC)).toMatchObject({
      kind: 'e2e', runner: 'scene', scenarios: [KITCHEN_HANDS_SCENARIO.id, KITCHEN_CONTACT_SCENARIO.id], shardCount: 12,
    });
    expect(manifest.runners.find((r) => r.wholeFile)?.kind).toBe('e2e');
    // 整份文件选中的规格不按 case 计数：它们由 registry 的域规则决定跑不跑，case 不进索引、也不声明分片
    for (const r of manifest.runners.filter((x) => x.wholeFile)) expect(r, r.file).toMatchObject({ wholeFile: true, scenarios: [] });
    expect(manifest.sources).toEqual([...SOURCES].sort());
    expect(manifest.sourcesDigest).toBe(sourcesDigestOf(SOURCES, (rel) => readFileSync(join(repoDir, rel), 'utf8')));
    // 换行不进摘要：同一批源文件整份按 CRLF 读、整份按 LF 读，摘要都和清单里的一样（测试服的检出是 CRLF，本机是混着的）
    const readAs = (convert: (text: string) => string) => (rel: string) => convert(readFileSync(join(repoDir, rel), 'utf8'));
    expect(sourcesDigestOf(SOURCES, readAs((text) => toLf(text).replace(/\n/g, '\r\n'))), '整份 CRLF 的检出').toBe(manifest.sourcesDigest);
    expect(sourcesDigestOf(SOURCES, readAs(toLf)), '整份 LF 的检出').toBe(manifest.sourcesDigest);
    // 生成是确定性的：同样的输入一字不差
    expect(serializeCaseManifest(generateDynamicVisualManifest(repoDir).manifest)).toBe(serializeCaseManifest(manifest));
  });

  it('提交着的清单没有过期（默认核对；改了场景 / adapter / 协议就用纯 Node 生成器重新生成）', () => {
    const regenerateCmd = 'node tools/testing/update-baselines.mjs dynamic-manifest';
    expect(existsSync(manifestFile), `game-client/tests/dynamic-visual/manifest.json 不存在：在仓库根执行 ${regenerateCmd}`).toBe(true);
    // 检出的换行按各台机器的 autocrlf 来（测试服是 CRLF）：按内容比，不按字节比。真正有没有过期看下面 readCaseIndex 的核对
    const committed = toLf(readFileSync(manifestFile, 'utf8'));
    expect(committed, `提交的清单和生成器现在的输出不一致（改了场景 / adapter / 协议就执行 ${regenerateCmd} 重新生成）`).toBe(serializeCaseManifest(manifest));
    const index = readCaseIndex(repoDir);
    expect(index?.stale, index?.problems.join('\n')).toBe(false);
    expect(index?.manifest?.cases.length).toBe(1367);
  });

  it('协议 / 策略常量和 core/types.ts 相同：selection.mjs 是工具链那份，协议升了它也必须升', () => {
    expect(SELECTION_PROTOCOL).toBe(PROTOCOL_VERSION);
    expect(SELECTION_POLICY).toBe(POLICY_VERSION);
    expect(manifest.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(manifest.policyVersion).toBe(POLICY_VERSION);
  });

  it('readCaseIndex：源文件改了就 stale，清单结构不对就 stale，没有清单返回 null', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dv-index-'));
    try {
      mkdirSync(join(tmp, 'src'));
      writeFileSync(join(tmp, 'src/a.ts'), 'export const a = 1;\n');
      writeFileSync(join(tmp, 'src/b.ts'), 'export const b = 1;\n');
      const tiny = buildCaseManifest({
        runners: [{ file: 'game-client/tests/e2e/domains/x.dynamic-visual-y.spec.ts', kind: 'e2e', runner: 'lab', scenarios: ['s'] }],
        entries: [{ scenario: { id: 's', domain: 'd', dependencies: ['src/a.ts'] }, case: syntheticCase({ id: 'c', dependencies: ['src/b.ts'] }), caseHash: sha256('k') }],
        sources: ['src/a.ts', 'src/b.ts'],
        read: (rel) => readFileSync(join(tmp, rel), 'utf8'),
        generator: 'test',
      });
      expect(tiny.problems).toEqual([]);
      mkdirSync(join(tmp, 'game-client/tests/dynamic-visual'), { recursive: true });
      const file = join(tmp, 'game-client/tests/dynamic-visual/manifest.json');
      writeFileSync(file, serializeCaseManifest(tiny.manifest), 'utf8');
      expect(readCaseIndex(tmp)?.stale).toBe(false);
      // 换行风格不算差别（各台机器按自己的 autocrlf 检出）：清单按 LF 的检出生成，拿到整份 CRLF 的检出上读（测试服就是这样），
      // 不重新生成也不能过期；反过来（按 CRLF 生成、按 LF 读）也一样。2026-12-16 三机 verify 就是被这个挡住的：
      // 生成器和读取都按工作区原样算摘要，测试服上计划直接 BLOCKED
      const sources = ['src/a.ts', 'src/b.ts'].map((rel) => join(tmp, rel));
      for (const source of sources) writeFileSync(source, toLf(readFileSync(source, 'utf8')).replace(/\n/g, '\r\n'));
      expect(readCaseIndex(tmp)?.stale, '按 LF 生成的清单，在 CRLF 的检出上不该过期').toBe(false);
      const crlf = buildCaseManifest({
        runners: [{ file: 'game-client/tests/e2e/domains/x.dynamic-visual-y.spec.ts', kind: 'e2e', runner: 'lab', scenarios: ['s'] }],
        entries: [{ scenario: { id: 's', domain: 'd', dependencies: ['src/a.ts'] }, case: syntheticCase({ id: 'c', dependencies: ['src/b.ts'] }), caseHash: sha256('k') }],
        sources: ['src/a.ts', 'src/b.ts'],
        read: (rel) => readFileSync(join(tmp, rel), 'utf8'),
        generator: 'test',
      });
      writeFileSync(file, serializeCaseManifest(crlf.manifest), 'utf8');
      for (const source of sources) writeFileSync(source, toLf(readFileSync(source, 'utf8')));
      expect(readCaseIndex(tmp)?.stale, '按 CRLF 生成的清单，在 LF 的检出上不该过期').toBe(false);
      expect(serializeCaseManifest(crlf.manifest), '换行不进摘要：两种检出生成出来的清单一模一样').toBe(serializeCaseManifest(tiny.manifest));
      // 内容真的改了才过期
      writeFileSync(join(tmp, 'src/b.ts'), 'export const b = 2;\n');
      const stale = readCaseIndex(tmp);
      expect(stale?.stale).toBe(true);
      expect(stale?.problems.join('\n')).toMatch(/stale/);
      writeFileSync(file, '{"schemaVersion": 99}');
      expect(readCaseIndex(tmp)?.stale).toBe(true);
      rmSync(file);
      expect(readCaseIndex(tmp)).toBeNull();
      expect(readCaseIndex(join(tmp, 'nowhere'))).toBeNull();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('60 号 §8.1 / U60-05：planner.ts 和 selection.mjs 是同一条规则', () => {
  it('合成场景（人 / 衣装 / 宠物 / 门 / 公交）：160 组改动，经注册表的 planner 路径和直接调用 selection.mjs 逐项一致', () => {
    const reg = syntheticRegistry();
    const manifest = manifestOf(SYNTHETIC, SYNTHETIC_RUNNERS);
    const pool = [
      HUMAN, GARMENT, PET, LIMB, DOOR, BUS, 'game-client/src/core/scene/movement/animalSolver.ts', 'game-client/src/core/scene/movement/gait.ts', 'game-client/src/core/scene/town/townLayout.ts',
      'game-client/src/renderers/clothing/newDesign.ts', 'game-client/tests/dynamic-visual/core/runner.ts', 'game-client/tests/fakeSvg.ts', 'game-client/package.json',
      'docs/60-plan.md', 'README.md', 'tools/testing/impact.mjs', 'game-server/src/economy/economy.ts', 'game-client/tests/unit/other.test.ts', 'whatever.bin', 'game-client/src/core/scene/movement/actorMovement.ts',
    ];
    const runs = permutations(pool, 160, 20261215);
    expect(runs.length).toBe(160);
    const outcomes = new Set<string>();
    runs.forEach((changes, n) => {
      expectAgree(reg, manifest, changes, `synthetic #${n}`);
      outcomes.add(reg.resolveAffectedCases(changes).outcome);
    });
    // 这一组改动把每种 outcome 都走到了（不只是全量或空选）
    expect([...outcomes].sort()).toEqual(['docs-only', 'full-matrix', 'non-input', 'selected']);
    // 固定的几条也点名核对（U60-05 的要求：只改一件衣服 / 手脚 / 宠物 / 门 / 公交 → 只选那一组；共享 solver → 全量）
    expect(reg.resolveAffectedCases([GARMENT]).caseIds).toEqual(['garment-dress01']);
    expect(reg.resolveAffectedCases([LIMB]).caseIds).toEqual(['human-hold-walk']);
    expect(reg.resolveAffectedCases([PET]).caseIds).toEqual(['pet-cat-walk']);
    expect(reg.resolveAffectedCases([DOOR]).caseIds).toEqual(['door-cycle']);
    expect(reg.resolveAffectedCases([BUS]).caseIds).toEqual(['bus-route']);
    expect(reg.resolveAffectedCases(['game-client/src/core/scene/movement/gait.ts']).outcome).toBe('full-matrix');
    expect(reg.resolveAffectedCases([{ path: GARMENT, status: 'D' }]).deletedDependencies).toEqual([GARMENT]);
  });

  it('真实场景（宠物 36 + 扩展 36 + 连续 4 + 实际路径 64 + 服饰 432 + 服饰浏览器 432 + 持物 / 分层 / 背包 28）：160 组改动，两条路径逐项一致，按场景声明的依赖选对矩阵', () => {
    const reg = realRegistry();
    const manifest = manifestOf(REAL_SCENARIOS, RUNNERS);
    const pool = [
      ...PET_PRODUCTION_DEPENDENCIES,
      ...DOC57_TRACES_DEPENDENCIES,
      ...GARMENT_PRODUCTION_DEPENDENCIES,
      'game-client/src/renderers/inventory/bagArt.ts', 'game-client/src/core/actor/petAi.ts', 'game-client/src/core/scene/home/homeEntities.ts', 'game-client/src/core/scene/bank/bankSceneDef.ts', 'game-client/src/scenes/bank/bank.ts',
      'game-client/src/core/scene/town/townLayout.ts', 'game-client/tests/dynamic-visual/core/runner.ts', 'game-client/tests/dynamic-visual/report/manifest.ts', 'game-client/tests/fakeSvg.ts',
      'game-client/vite.config.ts', 'docs/game/README.md', 'tools/testing/evidence.mjs', 'game-server/package.json', 'game-client/tests/e2e/home/home.spec.ts', 'shared/inventory/inventory.ts',
    ];
    const runs = permutations(pool, 160, 5712026);
    runs.forEach((changes, n) => expectAgree(reg, manifest, changes, `real #${n}`));
    // 只改宠物渲染：36 + 36 + 4 + 35 = 111 个宠物 case（默认 / 扩展 / 连续 / 35 专属行为矩阵均声明了 pets.ts），实际路径一个不选
    const pets = reg.resolveAffectedCases(['game-client/src/renderers/actor/pets.ts']);
    expect(pets.outcome).toBe('selected');
    expect(pets.caseIds).toHaveLength(111);
    expect(pets.caseIds.every((id) => id.startsWith('doc57.pet.') || id.startsWith('doc54.pet_action.'))).toBe(true);
    // 只改服饰渲染：Node 服饰 432 + 服饰连续 192 + 浏览器服饰 432 + 持物 / 分层 / 背包 28 = 1084，加厨房双手 96
    const clothing = reg.resolveAffectedCases(['game-client/src/renderers/actor/clothing.ts']);
    expect(clothing.outcome).toBe('selected');
    expect(clothing.caseIds).toHaveLength(1180);
    expect(clothing.caseIds.every((id) => id.startsWith('doc55.garment.') || id.startsWith('doc55.garments.continuous.') || id.startsWith('lab.garment.') || id.startsWith('lab.accessory.') || id.startsWith('doc66.kitchen-hands.') || id.startsWith('doc67.kitchen-contact.'))).toBe(true);
    // 只改人物渲染：1180 个服饰 / 连续 / 持物 / 厨房双手 case 全选（character.ts 是它们的生产依赖）
    const character = reg.resolveAffectedCases(['game-client/src/renderers/actor/character.ts']);
    expect(character.outcome).toBe('selected');
    expect(character.caseIds).toHaveLength(1180);
    // 只改房间的碰撞体（trace 场景的场景级依赖）：64 个 trace case 全选，宠物不选
    const room = reg.resolveAffectedCases(['game-client/src/core/home/room.ts']);
    expect(room.outcome).toBe('selected');
    expect(room.caseIds).toHaveLength(64);
    expect(room.matrixSourcesChanged).toEqual(['game-client/src/core/home/room.ts']);
    // gait.ts 是 trace 场景的场景级依赖（宠物 case 没声明它），服饰 / 连续 / 持物 case 声明了它：64 + 432 + 192 + 432 + 28 = 1148，selected 而不是全量
    const gait = reg.resolveAffectedCases(['game-client/src/core/scene/movement/gait.ts']);
    expect(gait.outcome).toBe('selected');
    expect(gait.caseIds).toHaveLength(1148);
    expect(gait.caseIds.every((id) => /^(?:doc57\.trace\.|doc55\.garment\.|doc55\.garments\.continuous\.|lab\.garment\.|lab\.accessory\.)/.test(id))).toBe(true);
    // 只改持物渲染器 bagArt.ts（持物握点 data-grip-point 的真实来源）：持物 / 背包分层的 28 个 case 全选，同时标记矩阵源变了
    const bagArt = reg.resolveAffectedCases(['game-client/src/renderers/inventory/bagArt.ts']);
    expect(bagArt.outcome).toBe('selected');
    expect(bagArt.caseIds).toHaveLength(28);
    expect(bagArt.caseIds.every((id) => id.startsWith('lab.accessory.'))).toBe(true);
    expect(bagArt.matrixSourcesChanged).toEqual(['game-client/src/renderers/inventory/bagArt.ts']);
    expect(reg.resolveAffectedCases(['game-client/src/core/scene/clock/worldClock.ts']).caseIds).toHaveLength(1367);
    // petAi.ts 是 trace 场景的场景级依赖（矩阵生成器的输入）：64 个 trace case 全选
    expect(reg.resolveAffectedCases(['game-client/src/core/actor/petAi.ts']).caseIds).toHaveLength(64);
    // 写错的路径（多了 scene/）没有任何 case 声明：未知生产依赖 → 保守全量
    expect(reg.resolveAffectedCases(['game-client/src/core/scene/petAi.ts']).outcome).toBe('full-matrix');
  }, 60_000);
});

describe('60 号 §8.2 / U60-06：选择落到 runner、分片、证据键', () => {
  const manifest = manifestOf(REAL_SCENARIOS, RUNNERS);

  it('选中一个场景的 case 只带上它的 runner 文件；全量带上全部按 case 选择的 runner；纯文档 / 工具链一个都不带', () => {
    const pets = planDynamicRunners(resolveDynamicSelection(['game-client/src/renderers/actor/pets.ts'], manifest), manifest);
    expect(pets.runners.filter((r) => r.count > 0).map((r) => r.file)).toEqual([
      'game-client/tests/e2e/home/home.dynamic-visual-pets.spec.ts',
      'game-client/tests/e2e/home/home.dynamic-visual-pet-actions.spec.ts',
      'game-client/tests/unit/actor/doc54AnimalGait.test.ts',
      'game-client/tests/unit/rendering/dynamicVisualPets.test.ts',
      'game-client/tests/unit/core/doc57PetExtendedDetectors.test.ts',
    ]);
    expect(pets.runners.find((r) => r.file.endsWith('dynamic-visual-base.spec.ts'))).toMatchObject({ wholeFile: true, count: 0 });
    expect(pets.notApplicable).toEqual([]);
    // 只改服饰渲染：带上服饰、持物分层及厨房双手 runner
    const garments = planDynamicRunners(resolveDynamicSelection(['game-client/src/renderers/actor/clothing.ts'], manifest), manifest);
    expect(garments.runners.filter((r) => r.count > 0).map((r) => [r.file, r.count])).toEqual([
      ['game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts', 432],
      ['game-client/tests/e2e/home/home.dynamic-visual-garments-continuous.spec.ts', 192],
      ['game-client/tests/e2e/home/home.dynamic-visual-accessories.spec.ts', 28],
      [KITCHEN_HANDS_SPEC, 96],
      ['game-client/tests/unit/rendering/doc55Garments.test.ts', 432],
    ]);
    // worldClock.ts 是公共生产模块、没有任何 case 声明它 → 保守全量：所有按 case 选择的 runner 都带上
    expect(resolveDynamicSelection(['game-client/src/core/scene/clock/worldClock.ts'], manifest).reason).toBe('shared-dependency:game-client/src/core/scene/clock/worldClock.ts');
    const full = planDynamicRunners(resolveDynamicSelection(['game-client/src/core/scene/clock/worldClock.ts'], manifest), manifest);
    expect(full.runners.filter((r) => r.count > 0).map((r) => [r.file, r.count])).toEqual([
      ['game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts', 432],
      ['game-client/tests/e2e/home/home.dynamic-visual-garments-continuous.spec.ts', 192],
      ['game-client/tests/e2e/home/home.dynamic-visual-accessories.spec.ts', 28],
      ['game-client/tests/e2e/home/home.dynamic-visual-pets.spec.ts', 40],
      ['game-client/tests/e2e/home/home.dynamic-visual-pet-actions.spec.ts', 35],
      [MARKET_LIFE_SPEC, 1],
      [KITCHEN_HANDS_SPEC, 96],
      [PLAN74_ACTIONS_SPEC, 11],
      ['game-client/tests/unit/actor/doc54AnimalGait.test.ts', 35],
      ['game-client/tests/unit/rendering/dynamicVisualPets.test.ts', 36],
      ['game-client/tests/unit/core/doc57PetExtendedDetectors.test.ts', 36],
      ['game-client/tests/unit/rendering/dynamicVisualTraces.test.ts', 64],
      ['game-client/tests/unit/rendering/doc55Garments.test.ts', 432],
    ]);
    const docs = planDynamicRunners(resolveDynamicSelection(['docs/a.md', 'tools/x.mjs'], manifest), manifest);
    expect(docs.runners.every((r) => r.count === 0)).toBe(true);
    const deps = runnerDependencies(full.runners.find((r) => r.file.endsWith('Pets.test.ts'))!, manifest);
    expect(deps).toEqual([...new Set([...PET_PRODUCTION_DEPENDENCIES, 'game-client/tests/dynamic-visual/scenarios/doc57Pets.ts'])].sort());
  });

  it('宠物扩展 + 连续矩阵的浏览器 runner：改 pets.ts 选中 36 + 4 个 case，切 3 片（14/13/13），并集 = 计划；计划文件里带分片', () => {
    const petSpec = 'game-client/tests/e2e/home/home.dynamic-visual-pets.spec.ts';
    const selection = resolveDynamicSelection(['game-client/src/renderers/actor/pets.ts'], manifest);
    const plan = planDynamicRunners(selection, manifest);
    const pet = plan.runners.find((r) => r.file === petSpec)!;
    expect(pet).toMatchObject({ kind: 'e2e', runner: 'lab', wholeFile: false, count: 40, shardCount: 3 });
    expect(pet.shards.map((s) => s.length)).toEqual([14, 13, 13]);
    expect(shardCoverage(pet.cases, pet.shards)).toEqual([]);
    const written = buildDynamicVisualPlan({
      indexDigest: 'x', runId: 'r', head: 'h', workspaceFingerprint: 'f', artifactsRoot: 'out',
      runners: [{ ...pet, inputFingerprint: 'fp' }],
    });
    expect(Object.keys(written.runners)).toEqual([petSpec]);
    expect(written.runners[petSpec]).toMatchObject({ runner: 'lab', shardCount: 3, cases: pet.cases, shards: pet.shards, inputFingerprint: 'fp' });
  });

  it('服饰固定相位、连续回放、持物和厨房双手按容量分片，分片并集等于计划，写入计划文件后保持一致', () => {
    const garmentSpec = 'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts';
    const garmentContSpec = 'game-client/tests/e2e/home/home.dynamic-visual-garments-continuous.spec.ts';
    const accessorySpec = 'game-client/tests/e2e/home/home.dynamic-visual-accessories.spec.ts';
    const clothing = resolveDynamicSelection(['game-client/src/renderers/actor/clothing.ts'], manifest);
    const plan = planDynamicRunners(clothing, manifest);
    const garment = plan.runners.find((r) => r.file === garmentSpec)!;
    const garmentCont = plan.runners.find((r) => r.file === garmentContSpec)!;
    for (const [runner, count, capacity] of [[garment, 432, 27], [garmentCont, 192, 6]] as const) {
      const shardCount = Math.ceil(count / capacity);
      expect(runner).toMatchObject({ kind: 'e2e', runner: 'lab', wholeFile: false, count, shardCount });
      expect(runner.shards.map((s) => s.length)).toEqual(Array.from({ length: shardCount }, () => capacity));
      expect(shardCoverage(runner.cases, runner.shards)).toEqual([]);
    }
    const accessory = plan.runners.find((r) => r.file === accessorySpec)!;
    expect(accessory).toMatchObject({ kind: 'e2e', runner: 'lab', wholeFile: false, count: 28, shardCount: 4 });
    expect(accessory.shards.map((s) => s.length)).toEqual([7, 7, 7, 7]);
    expect(shardCoverage(accessory.cases, accessory.shards)).toEqual([]);
    const kitchen = plan.runners.find((r) => r.file === KITCHEN_HANDS_SPEC)!;
    expect(kitchen).toMatchObject({ kind: 'e2e', runner: 'scene', wholeFile: false, count: 96, shardCount: 12 });
    expect(kitchen.shards.map((s) => s.length)).toEqual(Array.from({ length: 12 }, () => 8));
    expect(shardCoverage(kitchen.cases, kitchen.shards)).toEqual([]);
    const written = buildDynamicVisualPlan({
      indexDigest: 'x', runId: 'r', head: 'h', workspaceFingerprint: 'f', artifactsRoot: 'out',
      runners: plan.runners.map((r) => ({ ...r, inputFingerprint: 'fp' })),
    });
    expect(Object.keys(written.runners).sort()).toEqual([accessorySpec, garmentContSpec, garmentSpec, KITCHEN_HANDS_SPEC].sort());
    expect(written.runners[garmentSpec]).toMatchObject({ runner: 'lab', shardCount: garment.shardCount, cases: garment.cases, shards: garment.shards, inputFingerprint: 'fp' });
    expect(written.runners[garmentContSpec]).toMatchObject({ runner: 'lab', shardCount: garmentCont.shardCount, cases: garmentCont.cases, shards: garmentCont.shards, inputFingerprint: 'fp' });
    expect(written.runners[accessorySpec]).toMatchObject({ runner: 'lab', shardCount: 4, cases: accessory.cases, shards: accessory.shards, inputFingerprint: 'fp' });
    expect(written.runners[KITCHEN_HANDS_SPEC]).toMatchObject({ runner: 'scene', shardCount: 12, cases: kitchen.cases, shards: kitchen.shards, inputFingerprint: 'fp' });
    // 只改 bagArt.ts（持物握点）：只命中持物分层这 8 个 case 的 runner，服饰矩阵一个不选
    const bag = planDynamicRunners(resolveDynamicSelection(['game-client/src/renderers/inventory/bagArt.ts'], manifest), manifest);
    expect(bag.runners.filter((r) => r.count > 0).map((r) => [r.file, r.count])).toEqual([[accessorySpec, 28]]);
    // 只改服饰场景生成器 / 持物场景生成器：命中对应矩阵全部 case，且矩阵源变了
    const garmentSource = resolveDynamicSelection(['game-client/tests/dynamic-visual/scenarios/doc55GarmentsLab.ts'], manifest);
    expect(garmentSource.outcome).toBe('selected');
    expect(garmentSource.caseIds).toHaveLength(432);
    expect(garmentSource.matrixSourcesChanged).toEqual(['game-client/tests/dynamic-visual/scenarios/doc55GarmentsLab.ts']);
    const accessorySource = resolveDynamicSelection(['game-client/tests/dynamic-visual/scenarios/doc55AccessoriesLab.ts'], manifest);
    expect(accessorySource.outcome).toBe('selected');
    expect(accessorySource.caseIds).toHaveLength(28);
    expect(accessorySource.matrixSourcesChanged).toEqual(['game-client/tests/dynamic-visual/scenarios/doc55AccessoriesLab.ts']);
  });

  it('e2e runner 按 case 切片：每片是下标 mod 片数的 case，并集 = 计划、无重复、无遗漏、确定性；片数不合法直接报错', () => {
    const synthetic = manifestOf(SYNTHETIC, SYNTHETIC_RUNNERS);
    const selected = resolveDynamicSelection([HUMAN, DOOR], synthetic);
    const plan = planDynamicRunners(selected, synthetic);
    const player = plan.runners.find((r) => r.file.endsWith('dynamic-visual-player.spec.ts'))!;
    // 人物渲染是 sc-human 和 sc-garment-dress 的场景级依赖：玩家的 3 个 case 选中；门 1 个；公交 0 个
    expect(selected.caseIds).toEqual(['human-walk', 'human-hold-walk', 'garment-dress01', 'door-cycle']);
    expect(player.cases).toHaveLength(3);
    expect(player.shardCount).toBe(4);
    expect(player.shards.map((s) => s.length)).toEqual([1, 1, 1, 0]);
    expect(shardCoverage(player.cases, player.shards)).toEqual([]);
    const door = plan.runners.find((r) => r.file.endsWith('dynamic-visual-door.spec.ts'))!;
    expect(door.cases).toHaveLength(1);
    expect(door.shards).toEqual([[door.cases[0]], []]);
    expect(shardCoverage(door.cases, door.shards)).toEqual([]);
    for (let size = 0; size <= 13; size++) {
      const hashes = Array.from({ length: size }, (_, i) => sha256(`c${i}`));
      for (const count of [1, 2, 3, 4, 5]) {
        const shards = shardCases(hashes, count);
        expect(shards).toHaveLength(count);
        expect(shardCoverage(hashes, shards)).toEqual([]);
        expect(shards).toEqual(shardCases(hashes, count));
        expect([...shards.flat()].sort()).toEqual([...hashes].sort());
      }
    }
    expect(() => shardCases(['a'], 0)).toThrow(/shardCount/);
    // 并集核对照得住漏、重、多
    expect(shardCoverage(['a', 'b'], [['a'], ['a']])).toHaveLength(2);
    expect(shardCoverage(['a', 'b'], [['a'], ['c']])).toHaveLength(2);
    // 证据键：选中的 case / 片数 / 清单摘要任一不同，键就不同；同样的输入键一样
    const key = (runners: readonly { file: string; kind: RunnerInput['kind']; wholeFile: boolean; shardCount?: number; cases: readonly string[] }[], indexDigest: string) => dynamicSelectionKey({ runners, indexDigest });
    expect(key(plan.runners, 'd1')).toBe(key(plan.runners, 'd1'));
    expect(key(plan.runners, 'd1')).not.toBe(key(plan.runners, 'd2'));
    expect(key(plan.runners, 'd1')).not.toBe(key([{ ...player, shardCount: 3 }], 'd1'));
  });

  it('case 输入指纹：按路径排序、换行统一成 LF、和 e2e 侧的 visualInputFingerprint 同一条规则', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dv-fp-'));
    try {
      mkdirSync(join(tmp, 'src'));
      writeFileSync(join(tmp, 'src/a.ts'), 'export const a = 1;\n');
      writeFileSync(join(tmp, 'src/b.ts'), 'export const b = 1;\r\n');
      const { visualInputFingerprint: tsFingerprint } = await import('../../e2e/domains/dynamicVisual.js');
      const one = visualInputFingerprint(['src/b.ts', 'src/a.ts'], tmp);
      expect(one).toBe(visualInputFingerprint(['src/a.ts', 'src/b.ts'], tmp));
      expect(one).toBe(await tsFingerprint(['src/a.ts', 'src/b.ts'], tmp));
      writeFileSync(join(tmp, 'src/b.ts'), 'export const b = 1;\n');
      expect(visualInputFingerprint(['src/a.ts', 'src/b.ts'], tmp)).toBe(one);
      writeFileSync(join(tmp, 'src/b.ts'), 'export const b = 2;\n');
      expect(visualInputFingerprint(['src/a.ts', 'src/b.ts'], tmp)).not.toBe(one);
      expect(() => visualInputFingerprint(['src/missing.ts'], tmp)).toThrow(/does not exist/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('e2e 侧的选择读取端：计划文件 → 本 spec 的条目 → 分片的 CaseDef；分片并集 = 计划；点名了 spec 没定义的 case 就报错', async () => {
    const { dynamicVisualPlan, dynamicVisualSelectionFor, assertShardsCoverSelection, VisualRun } = await import('../../e2e/domains/dynamicVisual.js');
    const allCases = SYNTHETIC.flatMap((s) => s.cases);
    const manifest = manifestOf(SYNTHETIC, SYNTHETIC_RUNNERS);
    const selection = resolveDynamicSelection([HUMAN, PET], manifest);
    const plan = planDynamicRunners(selection, manifest);
    const tmp = mkdtempSync(join(tmpdir(), 'dv-plan-'));
    const previous = { plan: process.env[PLAN_ENV], root: process.env[ROOT_ENV] };
    try {
      const spec = 'game-client/tests/e2e/domains/home.dynamic-visual-player.spec.ts';
      const player = plan.runners.find((r) => r.file === spec)!;
      // 计划文件由 runner.mjs 用 buildDynamicVisualPlan 写出：只有按 case 选中、选中数 > 0 的 e2e runner 才有条目
      const written = buildDynamicVisualPlan({
        indexDigest: 'x', runId: 'r', head: '0123456789abcdef'.repeat(2) + '01234567', workspaceFingerprint: 'f', artifactsRoot: join(tmp, 'out'),
        runners: plan.runners.map((r) => ({ ...r, inputFingerprint: 'fp' })),
      });
      expect(Object.keys(written.runners)).toEqual([spec]);
      expect(written.schemaVersion).toBe(1);
      expect(written.runners[spec]).toMatchObject({ runner: 'lab', shardCount: 4, cases: player.cases, shards: player.shards, inputFingerprint: 'fp' });
      const file = join(tmp, 'plan.json');
      writeFileSync(file, JSON.stringify(written), 'utf8');
      process.env[PLAN_ENV] = file;
      const capture = await VisualRun.open({} as Parameters<typeof VisualRun.open>[0], { outRoot: join(tmp, 'capture') });
      expect(capture.head).toBe('01234567');
      expect(dynamicVisualPlan()?.runners[spec]?.cases).toEqual(player.cases);
      expect(dynamicVisualPlan()?.runners['game-client/tests/e2e/domains/other.spec.ts']).toBeUndefined();
      const entry = dynamicVisualSelectionFor(spec)!;
      expect(entry.shardCount).toBe(4);
      const shards = entry.shards.map((_, index) => selectShard(allCases, entry, index).map((c) => computeCaseKey(c).caseHash));
      expect(shards).toEqual(player.shards);
      expect(() => assertShardsCoverSelection(allCases, entry, [0, 1, 2, 3])).not.toThrow();
      expect(() => assertShardsCoverSelection(allCases, entry, [0, 1])).toThrow(/not selected/);
      expect(() => selectShard(allCases, { ...entry, shards: [['f'.repeat(64)], [], [], []] }, 0)).toThrow(/does not define/);
      // 协议对不上的计划文件不能悄悄用
      writeFileSync(file, JSON.stringify({ ...written, protocolVersion: '0.0.1' }), 'utf8');
      expect(() => dynamicVisualPlan()).toThrow(/protocol/);
      // 没有计划文件（诊断运行）= 没有条目 = spec 跑全部 case
      process.env[PLAN_ENV] = '';
      expect(dynamicVisualSelectionFor(spec)).toBeNull();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('spec 的目录名和动态 spec 的命名约定：runner.mjs 和 dynamicVisual.ts 用同一条', async () => {
    expect(isDynamicVisualSpec('game-client/tests/e2e/home/home.dynamic-visual-base.spec.ts')).toBe(true);
    expect(isDynamicVisualSpec('game-client/tests/e2e/home/home.spec.ts')).toBe(false);
    expect(specKey('game-client/tests/e2e/home/home.dynamic-visual-base.spec.ts')).toBe('home/home.dynamic-visual-base');
    const { specPathOf } = await import('../../e2e/domains/dynamicVisual.js');
    expect(specPathOf({ file: join(repoDir, 'game-client/tests/e2e/home/home.dynamic-visual-base.spec.ts') })).toBe('game-client/tests/e2e/home/home.dynamic-visual-base.spec.ts');
  });

  it('T04：8 组路径分类与 .gitignore 语义判定（.workbuddy / 文档 / 无影响与有影响 .gitignore / actorGaitRig / clothing / bagArt / 未知生产 / 混合）', () => {
    const manifest = manifestOf(REAL_SCENARIOS, RUNNERS);

    // 1. 仅 .workbuddy/ 临时文件变化 → non-input，0 case
    const workbuddyOnly = resolveDynamicSelection([{ path: '.workbuddy/memory/2026-12-15.md', status: '?' }], manifest);
    expect(workbuddyOnly).toMatchObject({ outcome: 'non-input', reason: 'non-input-only', fullFallback: false });
    expect(workbuddyOnly.caseIds).toHaveLength(0);

    // 2. 仅无关文档变化 → docs-only，0 case
    const docsOnly = resolveDynamicSelection(['docs/game/README.md'], manifest);
    expect(docsOnly).toMatchObject({ outcome: 'docs-only', reason: 'docs-only', fullFallback: false });
    expect(docsOnly.caseIds).toHaveLength(0);

    // 3a. .gitignore 不影响测试/源码/资源的变化 → non-input，0 case
    const safeGitignore = resolveDynamicSelection([
      { path: '.gitignore', status: 'M', changedPatterns: ['.tmp/'] },
      { path: 'game-client/.gitignore', status: 'M', changedPatterns: ['dist-lab/', '.tmp/'] },
    ], manifest);
    expect(safeGitignore).toMatchObject({ outcome: 'non-input', reason: 'non-input-only', fullFallback: false });
    expect(safeGitignore.caseIds).toHaveLength(0);

    // 3b. .gitignore 影响测试/生产/资源（如 *.mp3 / tests/ / !反选 / 删除）→ 全矩阵 1367
    const impactingGitignore = resolveDynamicSelection([
      { path: 'game-client/.gitignore', status: 'M', changedPatterns: ['*.mp3', 'tests/'] },
    ], manifest);
    expect(impactingGitignore).toMatchObject({
      outcome: 'full-matrix',
      reason: 'build-or-config:game-client/.gitignore',
      fullFallback: true,
    });
    expect(impactingGitignore.caseIds).toHaveLength(1367);

    // 4. actorGaitRig.ts 变化 → 精准命中 1195 case（968 + 35 宠物行为 + 192 服饰连续）
    const actorRig = resolveDynamicSelection(['game-client/src/ui/scene/actor/actorGaitRig.ts'], manifest);
    expect(actorRig).toMatchObject({ outcome: 'selected', reason: 'dependency-matched', fullFallback: false });
    expect(actorRig.caseIds).toHaveLength(1195);

    // 5. clothing.ts 变化 → 精准命中 1180 case
    const clothing = resolveDynamicSelection(['game-client/src/renderers/actor/clothing.ts'], manifest);
    expect(clothing).toMatchObject({ outcome: 'selected', reason: 'dependency-matched', fullFallback: false });
    expect(clothing.caseIds).toHaveLength(1180);

    // 6. bagArt.ts 变化 → 精准命中 28 case
    const bagArt = resolveDynamicSelection(['game-client/src/renderers/inventory/bagArt.ts'], manifest);
    expect(bagArt).toMatchObject({ outcome: 'selected', reason: 'dependency-matched', fullFallback: false });
    expect(bagArt.caseIds).toHaveLength(28);

    // 7. 未知生产文件变化 → 保守全矩阵 1367 case
    const unknownProd = resolveDynamicSelection(['game-client/src/scenes/newUnknownExperimental.ts'], manifest);
    expect(unknownProd).toMatchObject({
      outcome: 'full-matrix',
      reason: 'unknown-production-dependency:game-client/src/scenes/newUnknownExperimental.ts',
      fullFallback: true,
    });
    expect(unknownProd.caseIds).toHaveLength(1367);

    // 8a. 多路径混合（无关临时文件 + 文档 + 安全 gitignore + bagArt）→ 仍只选 bagArt 的 28 case
    const mixedScoped = resolveDynamicSelection([
      '.workbuddy/memory/2026-12-15.md',
      'docs/说明.md',
      { path: 'game-client/.gitignore', status: 'M', changedPatterns: ['dist-lab/'] },
      'game-client/src/renderers/inventory/bagArt.ts',
    ], manifest);
    expect(mixedScoped).toMatchObject({ outcome: 'selected', reason: 'dependency-matched', fullFallback: false });
    expect(mixedScoped.caseIds).toHaveLength(28);

    // 8b. 多路径混合含未知生产文件 → 保守回退 1367 case
    const mixedFallback = resolveDynamicSelection([
      '.workbuddy/memory/2026-12-15.md',
      'game-client/src/scenes/newUnknownExperimental.ts',
    ], manifest);
    expect(mixedFallback).toMatchObject({
      outcome: 'full-matrix',
      reason: 'unknown-production-dependency:game-client/src/scenes/newUnknownExperimental.ts',
      fullFallback: true,
    });
    expect(mixedFallback.caseIds).toHaveLength(1367);
  });
});
