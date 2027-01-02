/**
 * 60 号 §8.1 / §8.2 动态视觉用例清单 manifest.json 的唯一生成源：
 * - RUNNERS（哪个文件跑哪些场景）与 SOURCES（影响 case 定义/依赖/哈希的源文件）只在这里维护；
 * - 消费方只有两处：
 *   1) Vitest 门禁 tests/unit/rendering/dynamicVisualSelection.test.ts（只核对生成结果与已提交清单一致、不过期）；
 *   2) 纯 Node 基线生成器 tools/testing/update-baselines.mjs dynamic-manifest（用 rolldown 打包本模块后在纯 Node 下执行，
 *      不启动 vitest，也不在本机跑测试套件）。
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCaseManifest, serializeCaseManifest, type RunnerInput } from './selection.mjs';
import { buildDependencyIndex } from './core/planner.js';
import { computeCaseKey } from './core/registry.js';
import { PROTOCOL_VERSION } from './core/types.js';
import { DOC57_TRACES_SCENARIO, DOC57_TRACES_SCENARIO_ID } from './scenarios/doc57Traces.js';
import {
  PET_CONTINUOUS_SCENARIO_ID,
  PET_EXTENDED_SCENARIO_ID,
  PET_PRODUCTION_DEPENDENCIES,
  PET_SCENARIO_ID,
  buildDoc57PetContinuousScenario,
  buildDoc57PetsScenario,
} from './scenarios/doc57Pets.js';
import { GARMENT_SCENARIO_ID, buildDoc55GarmentsScenario } from './scenarios/doc55Garments.js';
import {
  GARMENT_CONTINUOUS_COUNTS,
  GARMENT_CONTINUOUS_SCENARIO_ID,
  buildDoc55GarmentsContinuousScenario,
} from './scenarios/doc55GarmentsContinuous.js';
import {
  GARMENT_LAB_MATRIX_COUNTS,
  GARMENT_LAB_SCENARIO_ID,
  buildDoc55GarmentsLabScenario,
} from './scenarios/doc55GarmentsLab.js';
import {
  ACCESSORY_LAB_SCENARIO_ID,
  buildDoc55AccessoriesLabScenario,
} from './scenarios/doc55AccessoriesLab.js';
import { DOC54_PET_ACTIONS_SCENARIO_ID, PET_ACTION_DEPENDENCIES, DOC54_PET_ACTIONS_SCENARIO } from './scenarios/doc54PetActions.js';
import { MARKET_LIFE_SCENARIO, MARKET_LIFE_SPEC } from './scenarios/doc65MarketLife.js';
import { KITCHEN_CONTACT_SCENARIO, KITCHEN_HANDS_SCENARIO, KITCHEN_HANDS_SPEC } from './scenarios/doc66KitchenHands.js';
import { PLAN74_ACTIONS_SCENARIO, PLAN74_ACTIONS_SCENARIO_ID, PLAN74_ACTIONS_SPEC } from './scenarios/doc74Actions.js';

export { serializeCaseManifest };

export const MANIFEST_REL_PATH = 'game-client/tests/dynamic-visual/manifest.json';
export const MANIFEST_GENERATOR = 'node tools/testing/update-baselines.mjs dynamic-manifest';

/** 仓库根目录（本文件位于 <repo>/game-client/tests/dynamic-visual/） */
export function defaultRepoDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
}

/**
 * 哪个文件跑哪些场景（仓库相对路径）。e2e 的动态视觉 spec 按 game-client/tests/e2e/<...>.dynamic-visual-<...>.spec.ts 命名；
 * wholeFile 的 spec（基线冒烟规格，case 写在 spec 里、没有场景）不按 case 选，由 registry 的域规则整份决定跑不跑，但它的证据照常过门禁。
 * 新 spec 接入场景：在这里加一行，跑 `node tools/testing/update-baselines.mjs dynamic-manifest` 重新生成清单——verify:plan 就会按 case 选中它。
 */
export const RUNNERS: readonly RunnerInput[] = [
  { file: 'game-client/tests/e2e/home/home.dynamic-visual-base.spec.ts', kind: 'e2e', runner: 'lab', scenarios: [], wholeFile: true },
  // 55 号服饰矩阵的浏览器通道：真实渲染 + 真实截图 + 同一套断言 / 报告。case 写在 scenarios/doc55GarmentsLab.ts，
  // 每案 32 帧 × 双图，按每片最多 27 案为 512 MiB 证据包预留余量。
  {
    file: 'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts',
    kind: 'e2e',
    runner: 'lab',
    scenarios: [GARMENT_LAB_SCENARIO_ID],
    shardCount: Math.ceil(GARMENT_LAB_MATRIX_COUNTS.cases / 27),
  },
  // 55 号 T24 每套服饰含 24 组 3 周期 1×/0.25× 真实回放，每片最多 6 案，为片内逐帧验收留足时间。
  {
    file: 'game-client/tests/e2e/home/home.dynamic-visual-garments-continuous.spec.ts',
    kind: 'e2e',
    runner: 'lab',
    scenarios: [GARMENT_CONTINUOUS_SCENARIO_ID],
    shardCount: Math.ceil(GARMENT_CONTINUOUS_COUNTS.cases / 6),
  },
  // 55 号 H-11 持物附着（D02）+ 服饰 / 背包分层遮挡（D09）的浏览器通道：28 个 case 切成 4 片
  {
    file: 'game-client/tests/e2e/home/home.dynamic-visual-accessories.spec.ts',
    kind: 'e2e',
    runner: 'lab',
    scenarios: [ACCESSORY_LAB_SCENARIO_ID],
    shardCount: 4,
  },
  // 57 号宠物扩展矩阵的浏览器 lane：绑在 doc57.pets.extended 上，按 caseHash 选择并切成 3 片；spec 用 selectShard 只跑选中的分片
  // 同一份 spec 也跑连续回放矩阵（doc57.pets.continuous，4 案）：改 pets.ts / motionLab.ts 时 36 个固定相位 + 4 个连续 case 一起被选中
  {
    file: 'game-client/tests/e2e/home/home.dynamic-visual-pets.spec.ts',
    kind: 'e2e',
    runner: 'lab',
    scenarios: [PET_EXTENDED_SCENARIO_ID, PET_CONTINUOUS_SCENARIO_ID],
    shardCount: 3,
  },
  {
    file: 'game-client/tests/e2e/home/home.dynamic-visual-pet-actions.spec.ts',
    kind: 'e2e',
    runner: 'lab',
    scenarios: [DOC54_PET_ACTIONS_SCENARIO_ID],
    shardCount: 2,
  },
  { file: MARKET_LIFE_SPEC, kind: 'e2e', runner: 'scene', scenarios: [MARKET_LIFE_SCENARIO.id], shardCount: 1 },
  { file: KITCHEN_HANDS_SPEC, kind: 'e2e', runner: 'scene', scenarios: [KITCHEN_HANDS_SCENARIO.id, KITCHEN_CONTACT_SCENARIO.id], shardCount: 12 },
  { file: PLAN74_ACTIONS_SPEC, kind: 'e2e', runner: 'scene', scenarios: [PLAN74_ACTIONS_SCENARIO_ID], shardCount: 4 },
  { file: 'game-client/tests/unit/actor/doc54AnimalGait.test.ts', kind: 'unit', runner: 'node', scenarios: [DOC54_PET_ACTIONS_SCENARIO_ID] },
  { file: 'game-client/tests/unit/rendering/dynamicVisualPets.test.ts', kind: 'unit', runner: 'node', scenarios: [PET_SCENARIO_ID] },
  // 扩展矩阵（D14 / D15）有自己的 scenario id 和 unit runner：默认矩阵的 caseHash 不变，扩展矩阵也不会游离在选择面之外
  { file: 'game-client/tests/unit/core/doc57PetExtendedDetectors.test.ts', kind: 'unit', runner: 'node', scenarios: [PET_EXTENDED_SCENARIO_ID] },
  { file: 'game-client/tests/unit/rendering/dynamicVisualTraces.test.ts', kind: 'unit', runner: 'node', scenarios: [DOC57_TRACES_SCENARIO_ID] },
  // 55 号服饰矩阵（D13）：同一套统一入口——改 character.ts / clothing.ts / actorGaitRig.ts 就会按 case 选中它
  { file: 'game-client/tests/unit/rendering/doc55Garments.test.ts', kind: 'unit', runner: 'node', scenarios: [GARMENT_SCENARIO_ID] },
];

/** 清单的源：改了它们 case 的定义 / 依赖 / 哈希就可能变。宠物场景的连接表和骨表是从真实渲染器的标记读的，所以那几个生产文件也算 */
export const SOURCES = [...new Set([
  'game-client/tests/dynamic-visual/selection.mjs',
  'game-client/tests/dynamic-visual/core/types.ts',
  'game-client/tests/dynamic-visual/core/registry.ts',
  'game-client/tests/dynamic-visual/core/planner.ts',
  'game-client/tests/dynamic-visual/assertions/index.ts',
  'game-client/tests/dynamic-visual/adapters/contracts.ts',
  'game-client/tests/dynamic-visual/adapters/baselineAdapters.ts',
  'game-client/tests/dynamic-visual/adapters/pet.ts',
  'game-client/tests/dynamic-visual/adapters/human.ts',
  'game-client/tests/dynamic-visual/adapters/garment.ts',
  'game-client/tests/dynamic-visual/adapters/worldTrace.ts',
  'game-client/tests/dynamic-visual/scenarios/doc57Pets.ts',
  'game-client/tests/dynamic-visual/scenarios/doc57Traces.ts',
  'game-client/tests/dynamic-visual/scenarios/doc55Garments.ts',
  'game-client/tests/dynamic-visual/scenarios/doc55GarmentsContinuous.ts',
  'game-client/tests/dynamic-visual/scenarios/doc55GarmentsLab.ts',
  'game-client/tests/dynamic-visual/scenarios/doc55AccessoriesLab.ts',
  'game-client/tests/dynamic-visual/scenarios/doc54PetActions.ts',
  'game-client/tests/dynamic-visual/scenarios/doc65MarketLife.ts',
  'game-client/tests/dynamic-visual/scenarios/doc66KitchenHands.ts',
  'game-client/tests/dynamic-visual/scenarios/doc74Actions.ts',
  'game-client/tests/dynamic-visual/adapters/plan74Actions.ts',
  ...PET_ACTION_DEPENDENCIES.filter((path) => path.startsWith('game-client/src/')),
  ...PET_PRODUCTION_DEPENDENCIES.filter((path) => path.startsWith('game-client/src/')),
  // 服饰 case 的 parameters.look 里的空槽 id 来自 shared/actor/clothing.ts：改了它 caseHash 就变，所以它也是清单的源
  'shared/actor/clothing.ts',
])];

/** 真实场景 → 清单（纯函数：同样的场景 + 源文件 = 同样的文本；内部自带并恢复 motion-on DOM stub，纯 Node 无 DOM 也可直接调用） */
export function generateDynamicVisualManifest(repoDir: string = defaultRepoDir()) {
  const globals = globalThis as Record<string, unknown>;
  const prevDocument = globals.document;
  const prevWindow = globals.window;
  globals.document = { documentElement: { dataset: { motion: 'on' } } };
  globals.window = { matchMedia: () => ({ matches: false }) };
  try {
    const scenarios = [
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
    const index = buildDependencyIndex(scenarios);
    const entries = index.entries.map((entry) => ({
      scenario: { id: entry.scenarioId, domain: entry.domain, dependencies: [...(index.scenarioDependencies.get(entry.scenarioId) ?? [])] },
      case: entry.case,
      caseHash: computeCaseKey(entry.case).caseHash,
    }));
    const { manifest, problems } = buildCaseManifest({
      runners: RUNNERS,
      entries,
      sources: SOURCES,
      protocolVersion: PROTOCOL_VERSION,
      generator: MANIFEST_GENERATOR,
      read: (rel) => readFileSync(join(repoDir, rel), 'utf8'),
    });
    const referencedFiles = new Set([
      ...manifest.sources,
      ...manifest.runners.map((r) => r.file),
      ...manifest.scenarios.flatMap((s) => s.dependencies),
      ...manifest.cases.flatMap((c) => c.dependencies),
    ]);
    const missingFiles = [...referencedFiles]
      .filter((file) => !statSync(join(repoDir, file), { throwIfNoEntry: false })?.isFile())
      .map((file) => `动态视觉清单引用的文件不存在：${file}`);
    return { manifest, problems: [...problems, ...missingFiles] };
  } finally {
    if (prevDocument === undefined) delete globals.document;
    else globals.document = prevDocument;
    if (prevWindow === undefined) delete globals.window;
    else globals.window = prevWindow;
  }
}
