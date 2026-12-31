/**
 * 55 号 T24「服饰基础款真实连续回放」场景定义（60 号 §4 / §6，doc55.garments.continuous）：
 *
 * 与固定相位 browser case（doc55.garments.lab）互补：
 * - 每款覆盖 2 身形 × 4 朝向 × 3 步态，共 24 组连续循环；
 * - 夹克、四款宽松裤、两款长袖鞋履及格纹裙玛丽珍共 192 组，观察真实 rAF 回放的跟随和遮挡；
 * - 每组录制 ≥ 3 个完整步态周期，且真实录制 1× 原速与 0.25× 四分之一慢速两段 WebM 视频与逐帧 D07 / D13 证据；
 * - D08 0/1 相位接缝不在此连续通道重复声明（归 doc55.garments.lab 的 32 相位通道），D12 视觉审阅永远排最后。
 */
import type { ScenarioDef } from '../core/registry.js';
import { D13_ID } from '../assertions/index.js';
import { VISUAL_REVIEW_ASSERTION_ID, type CaseDef, type Facing } from '../core/types.js';
import {
  FOOTWEAR_OUTFITS,
  GARMENT_BODY_TYPES,
  GARMENT_FACINGS,
  GARMENT_GAITS,
  GARMENT_MAX_DELTA_DEG,
  garmentOutfit, garmentInputs,
  GARMENT_PRODUCTION_DEPENDENCIES,
  RELAXED_PANTS_OUTFITS,
  garmentAngleKeys,
  garmentRigTable,
  lookOf,
  type GarmentBodyType,
  type GarmentGait,
} from './doc55Garments.js';

export const GARMENT_CONTINUOUS_SCENARIO_ID = 'doc55.garments.continuous';
export const GARMENT_CONTINUOUS_DOMAIN = 'garment';
export const GARMENT_CONTINUOUS_ADAPTER_ID = 'lab.garment';
export const GARMENT_CONTINUOUS_OUTFIT_ID = 'jacket-tee';
export const CONTINUOUS_OUTFIT_IDS = [
  GARMENT_CONTINUOUS_OUTFIT_ID,
  ...RELAXED_PANTS_OUTFITS.map(({ id }) => id),
  ...FOOTWEAR_OUTFITS.map(({ id }) => id),
  'sweater-kilt',
];
export const GARMENT_CONTINUOUS_CYCLES = 3;
export const GARMENT_CONTINUOUS_FRAME_RATE = 60;
export const GARMENT_CONTINUOUS_SPEEDS: readonly number[] = [1, 0.25];
/** 连续采样真实帧间距下 D07 允许最大单步摆幅变化（与 doc57.pets.continuous 同口径 60°） */
export const GARMENT_CONTINUOUS_MAX_DELTA_DEG = 60;

export const garmentContinuousCaseId = (bodyType: GarmentBodyType, gait: GarmentGait, facing: Facing, outfitId = GARMENT_CONTINUOUS_OUTFIT_ID): string =>
  `doc55.garments.continuous.${outfitId}.${bodyType}.${gait}.${facing}`;

export const GARMENT_CONTINUOUS_DEPENDENCIES: readonly string[] = [
  ...GARMENT_PRODUCTION_DEPENDENCIES,
  'game-client/src/ui/scene/movement/motionLab.ts',
  'game-client/tests/e2e/lab/entry.ts',
  'game-client/tests/e2e/domains/dynamicVisual.ts',
  'game-client/tests/e2e/domains/labGarmentAdapter.ts',
  'game-client/tests/dynamic-visual/scenarios/doc55Garments.ts',
  'game-client/tests/dynamic-visual/scenarios/doc55GarmentsContinuous.ts',
  'game-client/tests/e2e/home/home.dynamic-visual-garments-continuous.spec.ts',
];

function garmentContinuousNotApplicable(): Record<string, string> {
  return {
    D01_ConnectionCheck:
      '人物 rig 每段肢体只写一条路径（actorGaitRig.ts：上臂 M 肩 L 肘、前臂 M 肘 L 腕）：肘关节坐标共享同一源头',
    D02_AttachmentCheck: '服饰连续循环通道只验服饰袖片 D13；持物附着与背包遮挡归 doc55.accessories.lab 与 T24 过渡用例',
    D03_TrajectoryCheck: 'Motion Lab 连续回放是原地循环，不移动世界根；世界轨迹归 doc57.traces',
    D04_CollisionCheck: 'Motion Lab 不挂载障碍碰撞体；碰撞穿透归 doc57.traces',
    D05_GroundContactCheck: 'Lab 原地循环不产生真实地面支撑窗；足印接触事件归 doc57.traces 与 doc57.pets.extended',
    D06_BoneLengthCheck: '人物手臂 / 腿在 SVG 节点按弯曲参数绘制（60 号 §5 D06 柔性部分不套刚性骨长）',
    D08_CycleSeamCheck:
      '连续采样帧间隔为真实 rAF 窗口而非固定 1/32 相位：0/1 接缝由固定相位矩阵 doc55.garments.lab 判定（seamCheck: false）',
    D09_OcclusionCheck: '多层遮挡（外套 > 内搭 / 上衣 > 半裙 / 双肩包）像素 alpha 覆盖率由 doc55.accessories.lab 判定',
    D10_SpeedSyncCheck: 'Motion Lab 连续回放无真实世界根位移，速度同步由 doc57.traces 判定',
    D11_StateTransitionCheck: '起停 / 转向 / 坐起状态迁移由 T24 独立状态迁移实测与单元门禁判定，循环回放只验稳态周期',
    D14_CoordinationCheck: '人形步态对称协调待后续统一口径，本连续通道固定守卫 D07 连续性与 D13 服饰袖片绑定',
    D15_SupportWindowsCheck: '无 contact 探针的原地实验室循环不统计地面支撑窗',
  };
}

export function buildGarmentContinuousCase(
  bodyType: GarmentBodyType,
  gait: GarmentGait,
  facing: Facing,
  seed: number,
  outfitId = GARMENT_CONTINUOUS_OUTFIT_ID,
): CaseDef {
  const entry = garmentOutfit(outfitId);
  if (!entry) throw new RangeError(`Unknown continuous garment outfit: ${outfitId}`);
  const table = garmentRigTable(entry.id, facing, bodyType);
  const look = lookOf(entry, bodyType);
  return {
    id: garmentContinuousCaseId(bodyType, gait, facing, outfitId),
    subject: {
      kind: 'human',
      id: 'player',
      profile: gait,
      geometryKey: 'human-art-320-rig-v1',
      tags: ['garment', 'motion-lab', 'continuous', bodyType],
    },
    actionId: gait,
    view: { id: `lab-${facing}-z3`, facing, zoom: 1, sceneId: 'motion-lab', dpr: 2 },
    timeline: {
      kind: 'cycle',
      cycles: GARMENT_CONTINUOUS_CYCLES,
      speeds: GARMENT_CONTINUOUS_SPEEDS,
      minFrames: 1,
      seamCheck: false,
      sampleMode: 'continuous',
      frameRate: GARMENT_CONTINUOUS_FRAME_RATE,
    },
    seed,
    adapterId: GARMENT_CONTINUOUS_ADAPTER_ID,
    dependencies: garmentInputs(entry, GARMENT_CONTINUOUS_DEPENDENCIES),
    assertionIds: ['D07_MotionContinuityCheck', D13_ID, VISUAL_REVIEW_ASSERTION_ID],
    parameters: {
      outfitId: entry.id,
      bodyType,
      label: `${entry.label}（连续 3 周期 1×/0.25×）`,
      look,
      appearance: look.appearance,
      outfit: look.outfit,
      continuous: true,
      garmentBindings: table.bindings,
      sleeves: table.expectation.sleeves.map((s) => ({
        limb: s.limb,
        index: s.index,
        garment: s.garmentId,
        slot: s.slot,
        layer: s.layer,
        sleeveLength: s.sleeveLength,
        segments: s.segments,
        pivotBone: s.pivotBone,
        endBone: s.endBone,
      })),
      expectedGarmentLayers: table.expectation.layers,
      expectedBodyLayers: table.expectation.bodyLayers,
      hideInnerSleeves: table.expectation.hideInnerSleeves,
      longSleeves: table.longSleeves,
      shortSleeves: table.shortSleeves,
      angleKeys: garmentAngleKeys(table.structure),
      maxDeltaDeg: GARMENT_CONTINUOUS_MAX_DELTA_DEG,
      maxFixedPhaseDeltaDeg: GARMENT_MAX_DELTA_DEG,
      notApplicable: garmentContinuousNotApplicable(),
      source: {
        profile: `actorMotion.human('${gait}')`,
        labPreset: '56（motionLab resetControls 默认档，连续 3 周期 1× 与 0.25× 真录制）',
        sampleMode: 'continuous',
        cycles: GARMENT_CONTINUOUS_CYCLES,
        frameRate: GARMENT_CONTINUOUS_FRAME_RATE,
        speeds: GARMENT_CONTINUOUS_SPEEDS,
        playbackSpeedOfSampling: 0.25,
        garmentContract: 'src/renderers/actor/clothing.ts BASE_GARMENT_SPECS + garmentContract.ts',
      },
    },
  };
}

export function buildDoc55GarmentsContinuousScenario(): ScenarioDef {
  const cases: CaseDef[] = [];
  CONTINUOUS_OUTFIT_IDS.forEach((outfitId, oi) => {
    GARMENT_BODY_TYPES.forEach((bodyType, bi) => {
      GARMENT_GAITS.forEach((gait, gi) => {
        GARMENT_FACINGS.forEach((facing, fi) => {
          cases.push(buildGarmentContinuousCase(bodyType, gait, facing, 558_000 + oi * 1_000 + bi * 500 + gi * 100 + fi, outfitId));
        });
      });
    });
  });
  return {
    id: GARMENT_CONTINUOUS_SCENARIO_ID,
    domain: GARMENT_CONTINUOUS_DOMAIN,
    dependencies: [
      'game-client/tests/dynamic-visual/scenarios/doc55GarmentsContinuous.ts',
      'game-client/tests/e2e/domains/labGarmentAdapter.ts',
      'game-client/tests/e2e/home/home.dynamic-visual-garments-continuous.spec.ts',
    ],
    cases,
  };
}

export const GARMENT_CONTINUOUS_COUNTS = {
  bodyTypes: GARMENT_BODY_TYPES.length,
  gaits: GARMENT_GAITS.length,
  facings: GARMENT_FACINGS.length,
  cases: CONTINUOUS_OUTFIT_IDS.length * GARMENT_BODY_TYPES.length * GARMENT_GAITS.length * GARMENT_FACINGS.length,
} as const;
