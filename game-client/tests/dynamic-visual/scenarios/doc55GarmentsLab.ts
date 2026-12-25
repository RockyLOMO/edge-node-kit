/**
 * 55 号服饰矩阵的**浏览器通道**（60 号 §6）：同一批 12 套搭配 × 2 身形 × 走 / 跑 / 蹦 × 四向，在动作实验室测试宿主上
 * 经真实采集桥（window.motionLab）逐帧采集——真实截图、真实渲染、同一套断言 / 证据 / 报告。
 *
 * 和 Node 通道（doc55Garments.ts）的关系：
 * - 搭配、步态、朝向、相位、阈值、D13 绑定表**都来自同一个来源**（GARMENT_OUTFITS / garmentRigTable / 服饰合同），
 *   这里不另写一份矩阵，也不另定阈值；
 * - 绑定表仍然由 Node 通道按合同生成（声明来自 GarmentSpec.sleeveLength，不从渲染结果反推），浏览器 adapter
 *   在真实渲染上**核对**这份声明：真实渲染出来的袖子算出的绑定表和声明不一致就直接失败，不悄悄按浏览器结果改声明；
 * - 区别只有宿主：Node 通道是假 DOM（没有像素，D12 一律 BLOCKED），这里是真实浏览器（有像素，可做视觉审阅）。
 *
 * 按 case 选择与分片（60 号 §8.2）：进了用例索引（manifest.json），RUNNERS 绑定本 spec 与 doc55.garments.lab；
 * verify 经 E2E_DYNAMIC_VISUAL_PLAN 带来选中的 caseHash 与分片，spec 只跑选中分片的 case 并在加载时核对分片并集 = 计划。
 */
import { D13_ID } from '../assertions/index.js';
import type { ScenarioDef } from '../core/registry.js';
import { VISUAL_REVIEW_ASSERTION_ID, type CaseDef, type Facing } from '../core/types.js';
import {
  GARMENT_BODY_TYPES,
  GARMENT_FACINGS,
  GARMENT_FRAMES_PER_CASE,
  GARMENT_GAITS,
  GARMENT_MAX_DELTA_DEG,
  GARMENT_MAX_SEAM_DEG,
  GARMENT_OUTFITS, garmentOutfit, garmentInputs,
  GARMENT_PHASES,
  GARMENT_PRODUCTION_DEPENDENCIES,
  garmentAngleKeys,
  garmentCaseSeed,
  garmentRigTable,
  lookOf,
  type GarmentBodyType,
  type GarmentGait,
} from './doc55Garments.js';

export const GARMENT_LAB_SCENARIO_ID = 'doc55.garments.lab';
export const GARMENT_LAB_DOMAIN = 'garment';
export const GARMENT_LAB_ADAPTER_ID = 'lab.garment';

/** 改到它们就重跑这批浏览器 case（相对仓库根）：Node 通道那批生产依赖 + 实验室宿主与采集桥 */
export const GARMENT_LAB_DEPENDENCIES: readonly string[] = [
  ...GARMENT_PRODUCTION_DEPENDENCIES,
  'game-client/src/ui/scene/movement/motionLab.ts',
  'game-client/tests/e2e/lab/entry.ts',
  'game-client/tests/e2e/domains/dynamicVisual.ts',
  'game-client/tests/e2e/domains/labGarmentAdapter.ts',
  'game-client/tests/dynamic-visual/scenarios/doc55Garments.ts',
  'game-client/tests/dynamic-visual/garmentContract.ts',
  'game-client/tests/dynamic-visual/scenarios/doc55GarmentsLab.ts',
  'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts',
];

export const garmentLabCaseId = (outfitId: string, bodyType: GarmentBodyType, gait: GarmentGait, facing: Facing): string =>
  `lab.garment.${outfitId}.${bodyType}.${gait}.${facing}`;

/**
 * 浏览器通道里不适用的检测器。每一条都指向具体源码或本通道的真实边界，不写「暂时没做」：
 * D02 / D09 由持物与分层通道 doc55.accessories.lab 在同一套搭配（jacket-tee）上单独声明并真实消费，本服饰矩阵不重复声明，
 * 也不把「有像素」或「有手持物渲染」当成已验。
 */
function garmentLabNotApplicable(): Record<string, string> {
  return {
    D01_ConnectionCheck:
      '人物 rig 每段肢体只写一条路径（actorGaitRig.ts：上臂 `M 肩 L 肘`、前臂 `M 肘 L 腕`，腿写 .rig-shin 的 transform）：' +
      '上臂终点与前臂起点是 rig 写出的同一个肘坐标，不存在「父关节末端 ↔ 子关节根部」两个独立节点可量，D01 要量的关节缝在这里恒为 0',
    D02_AttachmentCheck:
      '本矩阵只渲染服饰、不渲染手持物（实验室的 equipment 保持默认「无」）；持物附着（掌心 ↔ 握点）由 doc55.accessories.lab 的双手提包 / 右杖 / 右雨伞 / 右玩具火箭 / 背包 case 真实判',
    D03_TrajectoryCheck:
      '实验室固定相位是原地循环（motionLab.ts seek 分支 travel = 0），没有计划轨迹与边界可对；真实路线归 57 的实景 trace 通道',
    D04_CollisionCheck: '实验室通道没有碰撞几何与残余穿透数据（lab.garment 不提供 collision 探针）',
    D05_GroundContactCheck:
      'lab.garment 不提供 contact 探针（人形接触窗探针尚未实现），实验室原地循环也没有真实地面支撑窗；接地结论归实景通道',
    D06_BoneLengthCheck:
      'lab.garment 不提供 bones 探针（锚点 meta.z 与 rest 骨长）；且人物腿是带限弯的曲线、上臂 / 前臂由 rig 直接写端点，不是刚性骨段（60 号 §5 D06「柔性部分不套刚性」）',
    D09_OcclusionCheck:
      'lab.garment 不提供 layers 探针（本通道只判袖子绑定 / 连续性 / 接缝）；外衣与短袖内搭、背带裤 / 外套 / 背包的分层遮挡（DOM 序 + 重叠区真实像素 alpha）由 doc55.accessories.lab 的 jacket-tee / overalls / backpack / headwear-handbag case 判',
    D10_SpeedSyncCheck: '实验室原地循环 + 名义行程，没有真实移动时间与路径；速度合同（57 号 ACTOR_WALK_SPEED / ACTOR_JOG_SPEED）由实景 trace 通道判',
    D11_StateTransitionCheck: '实验室 seek 不产生状态机事件（起停 / 转向 / 提交 / 取消），没有可核的事件序列',
    D14_CoordinationCheck:
      'D14 的反相对要的是「同一带两条肢体角度键」的合同；人形腿的落地相位合同在 actorMotion.human(kind) 里可读，' +
      '但人形协调口径（哪两条肢体、哪些朝向读得到真实摆动）待建，列入 STATUS 的后续项',
    D15_SupportWindowsCheck: '与 D05 同：没有 contact 探针就没有支撑窗，实验室原地循环也读不出接触起止',
  };
}

/**
 * 一条浏览器 case：搭配 × 步态 × 朝向，32 相位 + 接缝帧，dpr 2（iPad 横屏的设备像素）。
 * view.zoom 在实验室通道里只是记录（面板倍率由 adapter 的 zoom 选项决定，默认 3）。
 */
export function buildGarmentLabCase(
  outfitId: string,
  bodyType: GarmentBodyType,
  gait: GarmentGait,
  facing: Facing,
  seed: number,
): CaseDef {
  const entry = garmentOutfit(outfitId);
  if (!entry) throw new Error(`doc55.garments.lab: unknown outfit "${outfitId}"`);
  const table = garmentRigTable(outfitId, facing, bodyType);
  const look = lookOf(entry, bodyType);
  return {
    id: garmentLabCaseId(outfitId, bodyType, gait, facing),
    subject: { kind: 'human', id: 'player', profile: gait, geometryKey: 'human-art-320-rig-v1', tags: ['garment', 'motion-lab', 'browser'] },
    actionId: gait,
    view: { id: `lab-${facing}-z3`, facing, zoom: 1, sceneId: 'motion-lab', dpr: 2 },
    timeline: { kind: 'cycle', phases: GARMENT_PHASES, minFrames: GARMENT_FRAMES_PER_CASE, seamCheck: true, sampleMode: 'fixed-phase' },
    seed,
    adapterId: GARMENT_LAB_ADAPTER_ID,
    dependencies: garmentInputs(entry, GARMENT_LAB_DEPENDENCIES),
    // D12 视觉审阅永远排最后（registry / runner 按「最后一个是 REVIEW」核对）
    assertionIds: ['D07_MotionContinuityCheck', 'D08_CycleSeamCheck', D13_ID, VISUAL_REVIEW_ASSERTION_ID],
    parameters: {
      outfitId,
      bodyType,
      label: entry.label,
      look,
      // 实验室宿主的两条入口：外观（肤色 / 瞳色 / 体型）与整套穿搭（样衣 id + 显式空槽，和 Node 通道同一份 look）
      appearance: look.appearance,
      outfit: look.outfit,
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
      maxDeltaDeg: GARMENT_MAX_DELTA_DEG,
      maxSeamDeg: GARMENT_MAX_SEAM_DEG,
      notApplicable: garmentLabNotApplicable(),
      source: {
        profile: `actorMotion.human('${gait}')`,
        labPreset: '56（motionLab resetControls 默认档，速度 100%）',
        phaseStates: GARMENT_FRAMES_PER_CASE,
        garmentContract: 'src/renderers/actor/clothing.ts SAMPLE_GARMENT_SPECS（55 号 §5.16 先行 12 款样板）+ tests/dynamic-visual/garmentContract.ts 独立预期合同（穿搭 + GarmentSpec 推导）',
        host: 'tests/e2e/lab（真实浏览器 + 真实截图；Node 通道是假 DOM、无像素）',
      },
    },
  };
}

/**
 * 整份浏览器矩阵：12 套搭配 × 2 身形 × 3 步态 × 4 朝向 = 288 个 case。
 * seed 与 Node 通道同一套算法（garmentCaseSeed），但 case id 前缀不同（lab.garment.*），两边互不覆盖证据。
 */
export function buildGarmentLabCases(): CaseDef[] {
  const cases: CaseDef[] = [];
  GARMENT_OUTFITS.forEach((entry, oi) => {
    GARMENT_BODY_TYPES.forEach((bodyType, bi) => {
      GARMENT_GAITS.forEach((gait, gi) => {
        GARMENT_FACINGS.forEach((facing, fi) => {
          cases.push(buildGarmentLabCase(entry.id, bodyType, gait, facing, garmentCaseSeed(oi, bi, gi, fi)));
        });
      });
    });
  });
  return cases;
}

export function buildDoc55GarmentsLabScenario(): ScenarioDef {
  return {
    id: GARMENT_LAB_SCENARIO_ID,
    domain: GARMENT_LAB_DOMAIN,
    dependencies: [
      'game-client/tests/dynamic-visual/scenarios/doc55Garments.ts',
      'game-client/tests/dynamic-visual/scenarios/doc55GarmentsLab.ts',
      'game-client/tests/dynamic-visual/garmentContract.ts',
      'game-client/tests/e2e/domains/labGarmentAdapter.ts',
      'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts',
    ],
    cases: buildGarmentLabCases(),
  };
}

export const GARMENT_LAB_MATRIX_COUNTS = {
  outfits: GARMENT_OUTFITS.length,
  bodyTypes: GARMENT_BODY_TYPES.length,
  gaits: GARMENT_GAITS.length,
  cases: GARMENT_OUTFITS.length * GARMENT_BODY_TYPES.length * GARMENT_GAITS.length * GARMENT_FACINGS.length,
  phaseStates:
    GARMENT_OUTFITS.length * GARMENT_BODY_TYPES.length * GARMENT_GAITS.length * GARMENT_FACINGS.length * GARMENT_FRAMES_PER_CASE,
} as const;
