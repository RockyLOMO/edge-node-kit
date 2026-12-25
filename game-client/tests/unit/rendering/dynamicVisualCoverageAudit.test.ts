/**
 * 60 号 §5 的检测器覆盖审计（真实场景 + 真实单测源码，不是合成夹具）。
 *
 * 它回答三个问题，任何一个答不上来就红：
 * 1. 注册表里的每个检测器（D01–D15）有没有真实场景声明？——没有就必须登记在 UNWIRED 里写明原因和负责人；
 * 2. 每个检测器自己的单测有没有 正常样例 / 故障注入 / 缺输入边界 三种？——缺一种就是「只会通过不会咬人」；
 * 3. 已接入的检测器有没有在真实生产渲染上出过结论？——只有合成样本不算。
 *
 * 另外核对两件「接入统一入口」的事：
 * - 每个真实场景都在 manifest.json 里有 runner（verify:plan 才会选中它）；
 * - 每个 case 的静默未声明（不声明也没写 notApplicable）都在 silentAllowance 里有理由（写进 case.parameters 会改
 *   caseHash，默认矩阵的 caseHash 被既有证据绑定，所以口径记在这里）。
 *
 * 审计表用 `AUDIT_TABLE` 常量导出，STATUS / EVIDENCE 直接贴同一份，不手抄。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ALL_ASSERTIONS } from '../../dynamic-visual/assertions/index.js';
import { auditDetectorCoverage, renderCoverageAudit, type UnwiredEntry } from '../../dynamic-visual/audit/coverage.js';
import { readCaseIndex } from '../../dynamic-visual/selection.mjs';
import { DOC57_TRACES_SCENARIO } from '../../dynamic-visual/scenarios/doc57Traces.js';
import { GARMENT_SCENARIO_ID, buildDoc55GarmentsScenario } from '../../dynamic-visual/scenarios/doc55Garments.js';
import {
  GARMENT_CONTINUOUS_SCENARIO_ID,
  buildDoc55GarmentsContinuousScenario,
} from '../../dynamic-visual/scenarios/doc55GarmentsContinuous.js';
import { GARMENT_LAB_SCENARIO_ID, buildDoc55GarmentsLabScenario } from '../../dynamic-visual/scenarios/doc55GarmentsLab.js';
import { ACCESSORY_LAB_SCENARIO_ID, buildDoc55AccessoriesLabScenario } from '../../dynamic-visual/scenarios/doc55AccessoriesLab.js';
import {
  PET_CONTINUOUS_SCENARIO_ID,
  PET_EXTENDED_SCENARIO_ID,
  PET_SCENARIO_ID,
  buildDoc57PetContinuousScenario,
  buildDoc57PetsScenario,
} from '../../dynamic-visual/scenarios/doc57Pets.js';
import {
  DOC54_PET_ACTIONS_SCENARIO,
  DOC54_PET_ACTIONS_SCENARIO_ID,
} from '../../dynamic-visual/scenarios/doc54PetActions.js';

const GAME_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const source = (relativeToGame: string): string => readFileSync(`${GAME_ROOT}${relativeToGame}`, 'utf8');

const PETS = buildDoc57PetsScenario();
const PETS_EXTENDED = buildDoc57PetsScenario({ extendedDetectors: true });
const PETS_CONTINUOUS = buildDoc57PetContinuousScenario();
const GARMENTS = buildDoc55GarmentsScenario();
const GARMENTS_CONTINUOUS = buildDoc55GarmentsContinuousScenario();
const GARMENTS_LAB = buildDoc55GarmentsLabScenario();
const ACCESSORIES_LAB = buildDoc55AccessoriesLabScenario();
const REAL_SCENARIOS = [PETS, PETS_EXTENDED, PETS_CONTINUOUS, DOC54_PET_ACTIONS_SCENARIO, DOC57_TRACES_SCENARIO, GARMENTS, GARMENTS_CONTINUOUS, GARMENTS_LAB, ACCESSORIES_LAB];

/** 还没接的检测器：接上之后删掉这一行，审计就会要求它 wired（D01–D15 现已全部接上真实生产通道） */
const UNWIRED = new Map<string, UnwiredEntry>([]);

/** 允许「不声明也不写 notApplicable」的组合（理由必填；不需要了就必须删掉，否则审计报 stale） */
const SILENT_ALLOWANCE = new Map<string, ReadonlyMap<string, string>>([
  [
    PET_SCENARIO_ID,
    new Map<string, string>([
      ['D02_AttachmentCheck', '宠物 lab 没有手持物锚点（adapters/pet.ts 只给爪 / 腿 / 头尾耳翼）'],
      ['D03_TrajectoryCheck', 'motionLab 固定相位是原地循环（seek 分支 travel = 0）：没有根位移轨迹可判；世界里的实际路径归 doc57.trace 场景'],
      ['D04_CollisionCheck', '实验室循环不跑碰撞（没有障碍、没有穿透数据），碰撞归 doc57.trace 场景'],
      ['D09_OcclusionCheck', '宠物锚点不带 zIndex / 像素分层证据'],
      ['D10_SpeedSyncCheck', '固定相位按相位 seek，不按时间推进：没有帧时间可换算速度'],
      ['D11_StateTransitionCheck', '循环采样没有状态机事件（motionLab 不产生 start / arrive 之类的事件）'],
      ['D13_GarmentAttachmentCheck', '宠物没有服饰'],
      ['D14_CoordinationCheck', '默认矩阵不声明（dynamicVisualPets.test.ts 逐字钉死默认 assertionIds，RED-bound）；扩展矩阵 doc57.pets.extended 声明'],
      ['D15_SupportWindowsCheck', '默认矩阵不声明（同上）；扩展矩阵 doc57.pets.extended 声明'],
    ]),
  ],
  [
    PET_EXTENDED_SCENARIO_ID,
    new Map<string, string>([
      ['D02_AttachmentCheck', '宠物 lab 没有手持物锚点'],
      ['D03_TrajectoryCheck', 'motionLab 固定相位原地循环：没有根位移轨迹'],
      ['D04_CollisionCheck', '实验室循环不跑碰撞'],
      ['D09_OcclusionCheck', '宠物锚点不带分层证据'],
      ['D10_SpeedSyncCheck', '固定相位按相位 seek：没有帧时间'],
      ['D11_StateTransitionCheck', '循环采样没有状态机事件'],
      ['D13_GarmentAttachmentCheck', '宠物没有服饰'],
    ]),
  ],
  [
    DOC54_PET_ACTIONS_SCENARIO_ID,
    new Map<string, string>([
      ['D02_AttachmentCheck', '35 项宠物专属行为不带人物手持物'],
      ['D03_TrajectoryCheck', 'motionLab 行为固定相位评估根骨骼与关节连贯，真实路径见 doc57.trace'],
      ['D04_CollisionCheck', '实验室动作通道不含环境障碍碰撞体'],
      ['D05_GroundContactCheck', '35 项专属行为含坐/卧/跳/水花/附着，地面步行漂移归 doc57.pets.extended'],
      ['D09_OcclusionCheck', '宠物行为骨骼锚点不声明分层像素规则'],
      ['D10_SpeedSyncCheck', '固定相位按相位 seek：无实时帧时间'],
      ['D11_StateTransitionCheck', '状态机转换由 doc54AnimalGait + stepPetAi 真实事件链单测验证'],
      ['D13_GarmentAttachmentCheck', '宠物没有服饰'],
      ['D14_CoordinationCheck', '原地动作 / 跃起动作非交替步行对称循环'],
      ['D15_SupportWindowsCheck', '非步行周期不做支撑窗统计'],
    ]),
  ],
  [
    DOC57_TRACES_SCENARIO.id,
    new Map<string, string>([
      ['D01_ConnectionCheck', '实景 trace 只观察根轨迹 / 碰撞 / 接触 / 状态，不给关节连接锚点'],
      ['D02_AttachmentCheck', '实景 trace 不观察手持物'],
      ['D05_GroundContactCheck', '宠物跟随路线（actor = pet）不声明 D05：世界坐标按跟随者重建，支撑爪漂移归宠物 lab 矩阵'],
      ['D06_BoneLengthCheck', '实景 trace 不给三维骨段'],
      ['D07_MotionContinuityCheck', '实景 trace 不给关节角'],
      ['D08_CycleSeamCheck', '实景 trace 是路径时间轴，不是循环：没有 0/1 接缝'],
      ['D09_OcclusionCheck', '实景 trace 不给分层锚点'],
      ['D13_GarmentAttachmentCheck', '实景 trace 不观察服饰'],
      ['D14_CoordinationCheck', '实景 trace 不给关节角，反相对无从判定'],
      ['D15_SupportWindowsCheck', '实景 trace 的支撑窗结构由 D05 的漂移口径覆盖；按窗判定需要 lab 的逐帧支撑列表'],
      [
        'D10_SpeedSyncCheck',
        'slide 路线不做速度同步：滑移速度是切向分量（随瞄准角度变），不是合同量——doc57Traces.ts 该路线 def 的注释「这一条不做速度同步」；' +
          '它的 cruise 对照窗口仍声明 D10',
      ],
    ]),
  ],
]);

const DETECTOR_TEST_SOURCES = new Map<string, string>([
  ['tests/unit/rendering/dynamicVisual.test.ts', source('tests/unit/rendering/dynamicVisual.test.ts')],
  ['tests/unit/rendering/dynamicVisualDetectors.test.ts', source('tests/unit/rendering/dynamicVisualDetectors.test.ts')],
]);

const REAL_RUN_SOURCES = new Map<string, string>([
  ['tests/unit/rendering/dynamicVisualPets.test.ts', source('tests/unit/rendering/dynamicVisualPets.test.ts')],
  ['tests/unit/rendering/dynamicVisualTraces.test.ts', source('tests/unit/rendering/dynamicVisualTraces.test.ts')],
  ['tests/unit/core/doc57PetExtendedDetectors.test.ts', source('tests/unit/core/doc57PetExtendedDetectors.test.ts')],
  ['tests/unit/rendering/doc55Garments.test.ts', source('tests/unit/rendering/doc55Garments.test.ts')],
  ['tests/unit/actor/doc54AnimalGait.test.ts', source('tests/unit/actor/doc54AnimalGait.test.ts')],
  // 真实浏览器 lane（宠物连续回放 / 35 项专属行为 / 服饰 lab / 持物与分层遮挡 lab）也是真实渲染上出结论的来源
  ['tests/e2e/home/home.dynamic-visual-pets.spec.ts', source('tests/e2e/home/home.dynamic-visual-pets.spec.ts')],
  ['tests/e2e/home/home.dynamic-visual-pet-actions.spec.ts', source('tests/e2e/home/home.dynamic-visual-pet-actions.spec.ts')],
  ['tests/e2e/domains/labPetAdapter.ts', source('tests/e2e/domains/labPetAdapter.ts')],
  ['tests/e2e/home/home.dynamic-visual-garments.spec.ts', source('tests/e2e/home/home.dynamic-visual-garments.spec.ts')],
  ['tests/e2e/home/home.dynamic-visual-garments-continuous.spec.ts', source('tests/e2e/home/home.dynamic-visual-garments-continuous.spec.ts')],
  ['tests/e2e/domains/labGarmentAdapter.ts', source('tests/e2e/domains/labGarmentAdapter.ts')],
  ['tests/e2e/home/home.dynamic-visual-accessories.spec.ts', source('tests/e2e/home/home.dynamic-visual-accessories.spec.ts')],
  ['tests/e2e/domains/labAccessoryAdapter.ts', source('tests/e2e/domains/labAccessoryAdapter.ts')],
]);

const AUDIT = auditDetectorCoverage({
  assertionIds: [...ALL_ASSERTIONS.keys()],
  scenarios: REAL_SCENARIOS,
  detectorTestSources: DETECTOR_TEST_SOURCES,
  realRunSources: REAL_RUN_SOURCES,
  unwired: UNWIRED,
  silentAllowance: SILENT_ALLOWANCE,
});

/** 审计表（Markdown）：STATUS / EVIDENCE 直接贴这一份 */
export const AUDIT_TABLE = renderCoverageAudit(AUDIT);
// 贴文档时用 PRINT_AUDIT=1 打印同一份表，不手抄
if (process.env.PRINT_AUDIT === '1') console.log(`\n${AUDIT_TABLE}\n`);

describe('60 号 §5：检测器覆盖审计（真实场景 + 真实单测）', () => {
  it('注册表里的每个检测器要么被真实场景声明，要么在 UNWIRED 里写明原因和负责人', () => {
    expect(AUDIT.problems, AUDIT_TABLE).toEqual([]);
    const wired = AUDIT.rows.filter((r) => r.status === 'wired').map((r) => r.id);
    const unwired = AUDIT.rows.filter((r) => r.status === 'unwired').map((r) => r.id);
    expect(wired).toEqual([
      'D01_ConnectionCheck',
      'D02_AttachmentCheck',
      'D03_TrajectoryCheck',
      'D04_CollisionCheck',
      'D05_GroundContactCheck',
      'D06_BoneLengthCheck',
      'D07_MotionContinuityCheck',
      'D08_CycleSeamCheck',
      'D09_OcclusionCheck',
      'D10_SpeedSyncCheck',
      'D11_StateTransitionCheck',
      'D12_VisualReviewCheck',
      'D13_GarmentAttachmentCheck',
      'D14_CoordinationCheck',
      'D15_SupportWindowsCheck',
    ]);
    expect(unwired).toEqual([]);
  });

  it('每个检测器的单测都有 正常样例 / 故障注入 / 缺输入边界 三种，并且已接入的在真实渲染上出过结论', () => {
    for (const row of AUDIT.rows) {
      expect(row.detectorTests.pass, `${row.id} 正常样例`).toBe(true);
      expect(row.detectorTests.fail, `${row.id} 故障注入`).toBe(true);
      expect(row.detectorTests.blocked, `${row.id} 缺输入边界`).toBe(true);
      if (row.status === 'wired') expect(row.realRunEvidence.length, `${row.id} 真实渲染证据`).toBeGreaterThan(0);
    }
  });

  it('静默未声明都有理由：没有「不声明、也不写为什么不适用」的检测器', () => {
    expect(AUDIT.problems, AUDIT_TABLE).toEqual([]);
    // 至少宠物 / 扩展 / trace 三个场景都被审到
    expect(AUDIT.silentOmissions.size).toBeGreaterThan(0);
  });

  it('每个真实场景都在 manifest.json 里有 runner（否则 verify:plan 永远选不中它）', () => {
    const index = readCaseIndex(REPO_ROOT);
    expect(index?.stale, index?.problems.join('\n')).toBe(false);
    const manifest = index!.manifest!;
    for (const scenario of REAL_SCENARIOS) {
      const bound = manifest.runners.filter((r) => r.scenarios.includes(scenario.id));
      expect(bound.length, `${scenario.id} 没有 runner 绑定`).toBeGreaterThan(0);
      const cases = manifest.cases.filter((c) => c.scenario === scenario.id);
      expect(cases, scenario.id).toHaveLength(scenario.cases.length);
      for (const c of cases) expect(c.spec ?? c.unit, `${c.caseId} 没有 runner`).toBeTruthy();
    }
    // 扩展矩阵与服饰矩阵真的在清单里（不是只存在于单测里）
    expect(manifest.scenarios.map((s) => s.id)).toContain(PET_EXTENDED_SCENARIO_ID);
    expect(manifest.scenarios.map((s) => s.id)).toContain(PET_CONTINUOUS_SCENARIO_ID);
    expect(manifest.scenarios.map((s) => s.id)).toContain(GARMENT_SCENARIO_ID);
    expect(manifest.scenarios.map((s) => s.id)).toContain(GARMENT_CONTINUOUS_SCENARIO_ID);
    expect(manifest.scenarios.map((s) => s.id)).toContain(GARMENT_LAB_SCENARIO_ID);
    expect(manifest.scenarios.map((s) => s.id)).toContain(ACCESSORY_LAB_SCENARIO_ID);
    expect(manifest.cases.filter((c) => c.scenario === PET_EXTENDED_SCENARIO_ID)).toHaveLength(PETS_EXTENDED.cases.length);
    expect(manifest.cases.filter((c) => c.scenario === PET_CONTINUOUS_SCENARIO_ID)).toHaveLength(PETS_CONTINUOUS.cases.length);
    expect(manifest.cases.filter((c) => c.scenario === GARMENT_SCENARIO_ID)).toHaveLength(GARMENTS.cases.length);
    expect(manifest.cases.filter((c) => c.scenario === GARMENT_CONTINUOUS_SCENARIO_ID)).toHaveLength(GARMENTS_CONTINUOUS.cases.length);
    expect(manifest.cases.filter((c) => c.scenario === GARMENT_LAB_SCENARIO_ID)).toHaveLength(GARMENTS_LAB.cases.length);
    expect(manifest.cases.filter((c) => c.scenario === ACCESSORY_LAB_SCENARIO_ID)).toHaveLength(ACCESSORIES_LAB.cases.length);
  });

  it('审计表列出了全部 15 个检测器', () => {
    for (const id of ALL_ASSERTIONS.keys()) expect(AUDIT_TABLE).toContain(id);
  });
});
