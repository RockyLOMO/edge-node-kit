/**
 * 55 号 H-11 持物附着（D02）与服饰 / 背包分层遮挡（D09）的**浏览器真实消费者**（60 号 §5）：
 * 在动作实验室测试宿主上，用真实的 §10.2 搭配组合逐帧出结论：
 * - 7 套配置 × 四向 = 28 个固定相位 case（32 相位 + 接缝帧）：
 *   1) both：左右手各提一个小包（`.layer-equipped-handbag`，握点由 bagArt.ts 的 data-grip-point 写出）；
 *   2) right wand：右手握星语魔杖 wand_star（`.layer-equipped-handheld`，握点同理）；
 *   3) right umbrella：右手举雨伞 umbrella_basic（bagArt.ts 的 0,0 握点）；
 *   4) right rocket：右手握玩具火箭 handheld_toy_rocket（skip 步态）；
 *   5) headwear bag：非对称头饰（花朵发夹 crown_clip_flower）+ 右手提包（sweater-kilt 搭配）；
 *   6) headwear umbrella：非对称头饰 + 右手雨伞（sweater-kilt 搭配）；
 *   7) backpack：双肩包（背体 / 肩带 / 侧面）——没有手持物，只声明 D09 分层遮挡，不声明 D02；
 * - 每个 case 同时声明：
 *   - D02（有手持物时）：左右手的掌心锚点 `hand:<side>:palm` ↔ 持物握点锚点 `item:<side>` 的逐帧距离
 *     （移动上限 D02 默认 1.5 svg）；
 *   - D09：前层（外衣 / 上衣 / 背包背体）压在後层之上，规则要求每帧都有真实像素证据
 *     （`requirePixel: true`；DOM 文档序 + 重叠区 alpha 覆盖率都来自采集桥 layerEvidence 的真实渲染 / 真实栅格化）；
 *   - D12：视觉审阅永远排最后。
 * 其余检测器逐条写明本通道不放宽也不假装的边界（parameters.notApplicable），依据都在源码里。
 */
import type { Outfit } from '../../../src/core/types';
import { GARMENT_FRAMES_PER_CASE, GARMENT_OUTFITS, GARMENT_PHASES, GARMENT_PRODUCTION_DEPENDENCIES, lookOf } from './doc55Garments.js';
import type { ScenarioDef } from '../core/registry.js';
import { VISUAL_REVIEW_ASSERTION_ID, type CaseDef, type Facing } from '../core/types.js';

export const ACCESSORY_LAB_SCENARIO_ID = 'doc55.accessories.lab';
export const ACCESSORY_LAB_DOMAIN = 'garment';
export const ACCESSORY_LAB_ADAPTER_ID = 'lab.accessory';
export const ACCESSORY_LAB_FACINGS: readonly Facing[] = ['down', 'up', 'left', 'right'];
export const ACCESSORY_LAB_OUTFIT_ID = 'jacket-tee';
export const ACCESSORY_LAB_HEADWEAR_OUTFIT_ID = 'sweater-kilt';

export interface AccessoryLabItem {
  readonly hand: 'left' | 'right';
  readonly kind: 'handheld' | 'handbag';
  readonly itemId?: string;
}

export interface AccessoryLabConfig {
  readonly id: string;
  readonly gait: 'walk' | 'run' | 'skip';
  readonly equipment: string;
  /** 默认 ACCESSORY_LAB_OUTFIT_ID；组合 ⑫ 的非对称头饰用 ACCESSORY_LAB_HEADWEAR_OUTFIT_ID（sweater-kilt） */
  readonly outfitId?: string;
  readonly expectedItems: readonly AccessoryLabItem[];
  /** 双肩包不走手持物通道：expectedItems 为空，由真实渲染的背包层 + D09 分层证据核对 */
  readonly expectedBackpack?: boolean;
  /** 只跑指定朝向（默认四向）；留作需要按朝向收敛规则时的显式声明 */
  readonly facings?: readonly Facing[];
  readonly label: string;
}

/** 7 套配置覆盖双手提包 / 单手握杖 / 雨伞 / 玩具火箭 / 非对称头饰 + 包 / 伞 / 双肩包 */
export const ACCESSORY_LAB_CONFIGS: readonly AccessoryLabConfig[] = [
  {
    id: 'both',
    gait: 'walk',
    equipment: 'both',
    expectedItems: [
      { hand: 'left', kind: 'handbag' },
      { hand: 'right', kind: 'handbag' },
    ],
    label: '双手各提一个小包（walk）',
  },
  {
    id: 'right-wand',
    gait: 'run',
    equipment: 'right wand',
    expectedItems: [{ hand: 'right', kind: 'handheld', itemId: 'wand_star' }],
    label: '右手握星语魔杖 wand_star（run）',
  },
  {
    id: 'right-umbrella',
    gait: 'walk',
    equipment: 'right open',
    expectedItems: [{ hand: 'right', kind: 'handheld', itemId: 'umbrella_basic' }],
    label: '右手举雨伞 umbrella_basic（walk）',
  },
  {
    id: 'right-rocket',
    gait: 'skip',
    equipment: 'right rocket',
    expectedItems: [{ hand: 'right', kind: 'handheld', itemId: 'handheld_toy_rocket' }],
    label: '右手握玩具火箭 handheld_toy_rocket（skip）',
  },
  {
    id: 'headwear-bag',
    gait: 'walk',
    equipment: 'bag R',
    outfitId: ACCESSORY_LAB_HEADWEAR_OUTFIT_ID,
    expectedItems: [{ hand: 'right', kind: 'handbag' }],
    label: '非对称头饰（花朵发夹）+ 右手提包（walk）',
  },
  {
    id: 'headwear-umbrella',
    gait: 'walk',
    equipment: 'right open',
    outfitId: ACCESSORY_LAB_HEADWEAR_OUTFIT_ID,
    expectedItems: [{ hand: 'right', kind: 'handheld', itemId: 'umbrella_basic' }],
    label: '非对称头饰（花朵发夹）+ 右手雨伞（walk）',
  },
  {
    id: 'backpack',
    gait: 'walk',
    equipment: 'back',
    expectedItems: [],
    expectedBackpack: true,
    label: '双肩包背体 / 肩带 / 侧面分层（walk）',
  },
];

export interface AccessoryLayerSpec {
  readonly frontId: string;
  readonly backId: string;
  readonly frontSelector: string;
  readonly backSelector: string;
}

/** 外衣层 vs 短袖内搭：两层由 clothing.ts 输出（.layer-garment.layer-outerwear / .layer-garment.layer-top） */
export const ACCESSORY_LAYER_SPECS: readonly AccessoryLayerSpec[] = [
  {
    frontId: 'garment:outerwear',
    backId: 'garment:top',
    frontSelector: '.layer-garment.layer-outerwear',
    backSelector: '.layer-garment.layer-top',
  },
];

/** 组合 ⑫ 的上衣 vs 半裙（sweater-kilt）：上衣层压在裙腰之上 */
export const HEADWEAR_LAYER_SPECS: readonly AccessoryLayerSpec[] = [
  {
    frontId: 'garment:top',
    backId: 'garment:skirt',
    frontSelector: '.layer-garment.layer-top',
    backSelector: '.layer-garment.layer-skirt',
  },
];

/**
 * 双肩包分层：正面（down）背体在身后、外衣压住背体（肩带层由 Node 结构测试核对 DOM 序）；
 * 背面（up）背体包在后背后、压在衣服之上；侧面（left/right）侧背体在身体后面、外衣压住侧背体。
 * 每向只留一条规则，D09 的锚点 / 像素证据按同一套采集桥读。
 */
const BACKPACK_LAYER_SPECS: Readonly<Record<Facing, readonly AccessoryLayerSpec[]>> = {
  down: [
    {
      frontId: 'garment:outerwear',
      backId: 'backpack:behind',
      frontSelector: '.layer-garment.layer-outerwear',
      backSelector: '.layer-equipped-backpack-behind',
    },
  ],
  up: [
    {
      frontId: 'backpack:back',
      backId: 'garment:outerwear',
      frontSelector: '.layer-equipped-backpack-back',
      backSelector: '.layer-garment.layer-outerwear',
    },
  ],
  left: [
    {
      frontId: 'garment:outerwear',
      backId: 'backpack:side',
      frontSelector: '.layer-garment.layer-outerwear',
      backSelector: '.layer-equipped-backpack-side',
    },
  ],
  right: [
    {
      frontId: 'garment:outerwear',
      backId: 'backpack:side',
      frontSelector: '.layer-garment.layer-outerwear',
      backSelector: '.layer-equipped-backpack-side',
    },
  ],
};

export function accessoryLabLayerSpecs(config: AccessoryLabConfig, facing: Facing): readonly AccessoryLayerSpec[] {
  if (config.expectedBackpack) return BACKPACK_LAYER_SPECS[facing];
  if (config.outfitId === ACCESSORY_LAB_HEADWEAR_OUTFIT_ID) return HEADWEAR_LAYER_SPECS;
  return ACCESSORY_LAYER_SPECS;
}

export function accessoryLabOutfitId(config: AccessoryLabConfig): string {
  return config.outfitId ?? ACCESSORY_LAB_OUTFIT_ID;
}

function facingsOf(config: AccessoryLabConfig): readonly Facing[] {
  return config.facings ?? ACCESSORY_LAB_FACINGS;
}

/** 改到它们就重跑这 28 个浏览器 case（相对仓库根） */
export const ACCESSORY_LAB_DEPENDENCIES: readonly string[] = [
  ...GARMENT_PRODUCTION_DEPENDENCIES,
  'game-client/src/renderers/inventory/bagArt.ts',
  'game-client/src/renderers/actor/headwearArt.ts',
  'game-client/src/ui/scene/movement/motionLab.ts',
  'game-client/tests/e2e/lab/entry.ts',
  'game-client/tests/e2e/domains/dynamicVisual.ts',
  'game-client/tests/e2e/domains/labAccessoryAdapter.ts',
  'game-client/tests/dynamic-visual/scenarios/doc55Garments.ts',
  'game-client/tests/dynamic-visual/scenarios/doc55AccessoriesLab.ts',
  'game-client/tests/e2e/home/home.dynamic-visual-accessories.spec.ts',
];

export const accessoryLabCaseId = (config: AccessoryLabConfig, facing: Facing): string =>
  `lab.accessory.${accessoryLabOutfitId(config)}.${config.id}.${facing}`;

/** 本通道不声明的检测器：逐条写源码 / 通道边界；D02 / D09 / D12 是本通道声明的项（背包含无持物配置，只声明 D09 / D12） */
export function accessoryLabNotApplicable(): Record<string, string> {
  return {
    D01_ConnectionCheck:
      '人物 rig 每段肢体只写一条路径（actorGaitRig.ts：上臂 `M 肩 L 肘`、前臂 `M 肘 L 腕`，腿写 .rig-shin 的 transform）：' +
      '上臂终点与前臂起点是 rig 写出的同一个肘坐标，不存在「父关节末端 ↔ 子关节根部」两个独立节点可量，D01 要量的关节缝在这里恒为 0',
    D02_AttachmentCheck:
      '本 case 没有手持物（双手空着，背的是双肩包 carry.backpack.basic）：D02 的掌心 ↔ 握点附着没有可量的 item 锚点；' +
      '双肩包由真实渲染的背体 / 肩带层与 D09 分层遮挡证据核对',
    D03_TrajectoryCheck:
      '实验室固定相位是原地循环（motionLab.ts seek 分支 travel = 0），没有计划轨迹与边界可对；真实路线归 57 的实景 trace 通道',
    D04_CollisionCheck: '实验室通道没有碰撞几何与残余穿透数据（lab.accessory 不提供 collision 探针）',
    D05_GroundContactCheck: 'lab.accessory 不提供 contact 探针；实验室固定相位原地循环也没有真实地面支撑窗，接地结论归实景通道',
    D06_BoneLengthCheck:
      'lab.accessory 不提供 bones 探针（锚点 meta.z 与 rest 骨长）；且人物腿是带限弯的曲线、上臂 / 前臂由 rig 直接写端点，不是刚性骨段（60 号 §5 D06「柔性部分不套刚性」）',
    D07_MotionContinuityCheck:
      '本通道只判持物附着（D02）与分层遮挡（D09）；同一套搭配的帧间连续性归 doc55.garments.lab / doc55.garments 的 D07，本通道不声明 angleKeys，不重复定口径',
    D08_CycleSeamCheck: '同上：0/1 接缝归 doc55.garments.lab / doc55.garments 的 D08（同一搭配同一宿主），本通道不声明 angleKeys',
    D10_SpeedSyncCheck: '实验室原地循环 + 名义行程，没有真实移动时间与路径；速度合同（57 号 ACTOR_WALK_SPEED / ACTOR_JOG_SPEED）由实景 trace 通道判',
    D11_StateTransitionCheck: '实验室 seek 不产生状态机事件（起停 / 转向 / 提交 / 取消），没有可核的事件序列',
    D13_GarmentAttachmentCheck: 'lab.accessory 不读袖子锚点（只读持物握点与服饰 / 背包分层）；同一套搭配的 D13 袖子绑定由 doc55.garments.lab 的对应搭配 case 判',
    D14_CoordinationCheck:
      'D14 的反相对要的是「同一带两条肢体角度键」的合同；人形腿的落地相位合同在 actorMotion.human(kind) 里可读，' +
      '但人形协调口径（哪两条肢体、哪些朝向读得到真实摆动）待建，列入 STATUS 的后续项',
    D15_SupportWindowsCheck: '与 D05 同：没有 contact 探针就没有支撑窗，实验室原地循环也读不出接触起止',
  };
}

/** 一条持物 + 分层 case：固定 32 相位 + 接缝帧，dpr 2；D12 视觉审阅永远排最后 */
export function buildAccessoryLabCase(config: AccessoryLabConfig, facing: Facing, seed: number): CaseDef {
  const outfitId = accessoryLabOutfitId(config);
  const entry = GARMENT_OUTFITS.find((o) => o.id === outfitId);
  if (!entry) throw new Error(`doc55.accessories.lab: unknown outfit "${outfitId}"`);
  const look = lookOf(entry, 'girl');
  const layerSpecs = accessoryLabLayerSpecs(config, facing);
  const attachments = config.expectedItems.map((item) => ({ parentAnchorId: `hand:${item.hand}:palm`, itemAnchorId: `item:${item.hand}` }));
  const assertionIds = [
    ...(config.expectedItems.length > 0 ? ['D02_AttachmentCheck'] : []),
    'D09_OcclusionCheck',
    VISUAL_REVIEW_ASSERTION_ID,
  ];
  return {
    id: accessoryLabCaseId(config, facing),
    subject: { kind: 'human', id: 'player', profile: config.gait, geometryKey: 'human-art-320-rig-v1', tags: ['accessory', 'occlusion', 'motion-lab', 'browser'] },
    actionId: config.gait,
    view: { id: `lab-${facing}-z3`, facing, zoom: 1, sceneId: 'motion-lab', dpr: 2 },
    timeline: { kind: 'cycle', phases: GARMENT_PHASES, minFrames: GARMENT_FRAMES_PER_CASE, seamCheck: true, sampleMode: 'fixed-phase' },
    seed,
    adapterId: ACCESSORY_LAB_ADAPTER_ID,
    dependencies: ACCESSORY_LAB_DEPENDENCIES,
    assertionIds,
    parameters: {
      configId: config.id,
      outfitId,
      label: entry.label,
      look,
      appearance: look.appearance,
      outfit: look.outfit as Outfit,
      equipment: config.equipment,
      expectedItems: config.expectedItems,
      ...(config.expectedBackpack ? { expectedBackpack: true } : {}),
      attachments,
      layerSpecs,
      occlusionRules: layerSpecs.map((spec) => ({ frontAnchorId: spec.frontId, backAnchorId: spec.backId })),
      occlusion: { requirePixel: true },
      notApplicable: accessoryLabNotApplicable(),
      source: {
        profile: `actorMotion.human('${config.gait}')`,
        labPreset: '56（motionLab resetControls 默认档，速度 100%）',
        phaseStates: GARMENT_FRAMES_PER_CASE,
        equipment: config.equipment,
        gripPoint: 'src/renderers/inventory/bagArt.ts（data-grip-point：手提包 localGripPoint / 手持物 grip / 雨伞 0,0）',
        occlusionLayers: 'src/renderers/actor/clothing.ts（.layer-garment 层序）+ bagArt.ts（双肩包背体 / 肩带 / 侧面层序）',
        pixelEvidence: 'motionLab.ts layerEvidenceOf：只栅格化前层（同视图 defs + 祖先 transform 链）真实解码后数重叠区 alpha',
        host: 'tests/e2e/lab（真实浏览器 + 真实截图 + 真实像素）',
      },
    },
  };
}

export function buildAccessoryLabCases(): CaseDef[] {
  const cases: CaseDef[] = [];
  ACCESSORY_LAB_CONFIGS.forEach((config, ci) => {
    facingsOf(config).forEach((facing) => {
      const fi = ACCESSORY_LAB_FACINGS.indexOf(facing);
      cases.push(buildAccessoryLabCase(config, facing, 560_000 + ci * 1000 + fi));
    });
  });
  return cases;
}

export function buildDoc55AccessoriesLabScenario(): ScenarioDef {
  return {
    id: ACCESSORY_LAB_SCENARIO_ID,
    domain: ACCESSORY_LAB_DOMAIN,
    dependencies: [
      'game-client/src/renderers/inventory/bagArt.ts',
      'game-client/tests/dynamic-visual/scenarios/doc55Garments.ts',
      'game-client/tests/dynamic-visual/scenarios/doc55AccessoriesLab.ts',
      'game-client/tests/e2e/domains/labAccessoryAdapter.ts',
      'game-client/tests/e2e/home/home.dynamic-visual-accessories.spec.ts',
    ],
    cases: buildAccessoryLabCases(),
  };
}

export const ACCESSORY_LAB_MATRIX_COUNTS = {
  configs: ACCESSORY_LAB_CONFIGS.length,
  facings: ACCESSORY_LAB_FACINGS.length,
  cases: ACCESSORY_LAB_CONFIGS.reduce((n, config) => n + facingsOf(config).length, 0),
  phaseStates:
    ACCESSORY_LAB_CONFIGS.reduce((n, config) => n + facingsOf(config).length, 0) * GARMENT_FRAMES_PER_CASE,
} as const;
