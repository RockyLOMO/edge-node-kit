/**
 * 55 号服饰矩阵（60 号 §6「人物 / 服饰」、55 号 §5.16 先行 12 款样板门禁、§10.2 永久组合矩阵的服饰那一半）：
 * 18 套搭配（§10.2 原 12 套、4 套宽松裤和 2 套长袖鞋履）× 2 身形 × 3 步态 × 4 朝向 = 432 个循环 case，
 * 每个 32 相位 + 接缝帧 = 33 帧。全部走 doc55.human adapter（生产 renderCharacter4DirInner + ActorGaitRig +
 * ActorMotionController，Node 假 DOM）。
 * 静态姿态（站 / 坐 / 躺 / 床 / 雨伞 / 购物车）与 12 款样板实体见 tests/unit/doc55SamplePoses.test.ts；
 * 持物 / 雨伞 / 背包 / 分层遮挡见 doc55AccessoriesLab.ts 与 H-11 相关测试；合计覆盖 §10.2 的 ≥768 组合校验。
 *
 * 它存在的理由：60 号 §5 缺口行 36 的 D13（服饰逐帧附着）在 2026-12-15 之前「有实现、有单测、零生产消费者」。
 * 这里给它接上真实消费者——每条袖子的两个可测点（枢轴 / 袖口）骑在它该骑的骨段上，逐帧量。
 *
 * 预期合同是独立的（garmentContract.ts），不从渲染结果反推：
 * - 应存在的袖子层（连衣裙 / 上衣内层、外套外层，长袖外套按合同隐藏内层）、每层应留下的袖片骨段、
 *   枢轴 / 袖口各骑哪段骨、衣身服饰层，全部只由穿搭 resolveVisibleOutfit + GarmentSpec 定义推导；
 * - 渲染出来的 .rig-sleeve-stroke[data-limb][data-seg][data-span][data-garment] 只作为被核对的实际值：
 *   缺整条袖子 / 单侧 / 前臂袖片 / 服饰层缺失 / 本应隐藏的内层露出来都会点名失败（assertGarmentContract）；
 * - 绑定表用预期袖子（expectation.sleeves）经 garmentBindingsOf 生成，不从实际渲染节点生成；
 *   长袖袖口骑 肘→腕，短 / 中袖袖口骑 肩→肘，枢轴一律骑 肩→肘；
 * - 阈值用 D13 默认（点到骨 ≤ 0.25 骨长；相邻帧沿骨跳变 ≤ 0.2 骨长），场景不放宽。
 *
 * 检测器的适用范围（不适用的逐条写源码依据，不放宽阈值）：
 * - D07 / D08：state.angles 是渲染后的手臂方向角（肩 → 腕，svg 空间）与腿方向角（髋 → 脚底，svg 空间）；
 *   全部从 rig 写进 DOM 的几何读，不读 solver 的数。D07 用框架默认 35°，D08 用 55/56 的角接缝阈值 3°。
 * - D13：只在真的渲染出袖子的 case 声明（样板里 dress / top / outerwear 都有袖子）；
 *   只有袜子 / 鞋 / 裤子的搭配不产生 .rig-sleeve-stroke，本矩阵不收这种 case。
 * - 其余检测器为什么不适用，见 buildGarmentCase 写进 parameters.notApplicable 的逐条理由（都指向具体源码）。
 */
import { FASHION_SAMPLES } from './fashionSamples';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import type { BodyType, Look, Outfit } from '../../../src/core/types';
import { loadContent } from '../../helpers.js';
import { parseFakeSvg } from '../../fakeSvg.js';
import { D13_ID, type GarmentBindingSpec } from '../assertions/index.js';
import { garmentBindingsOf, readSleeveStrokes } from '../adapters/garment.js';
import {
  HUMAN_ADAPTER_ID,
  HUMAN_ART_BOX,
  elbowId,
  humanLabMarkup,
  humanViewOf,
  humanViewSelector,
  readHumanStructure,
  shoulderId,
  wristId,
  type HumanStructure,
} from '../adapters/human.js';
import { assertGarmentContract, expectedGarmentContract, type GarmentExpectation } from '../garmentContract.js';
import { fakeSvgGeometryReader } from '../probes/anchors.js';
import type { ScenarioDef } from '../core/registry.js';
import { VISUAL_REVIEW_ASSERTION_ID, type CaseDef, type Facing } from '../core/types.js';

export const GARMENT_SCENARIO_ID = 'doc55.garments';
export const GARMENT_DOMAIN = 'garment';
export const GARMENT_FACINGS: readonly Facing[] = ['down', 'up', 'left', 'right'];
export type GarmentGait = 'walk' | 'run' | 'skip';
export type GarmentBodyType = Extract<BodyType, 'girl' | 'boy'>;
export const GARMENT_BODY_TYPES: readonly GarmentBodyType[] = ['girl', 'boy'];
export const GARMENT_GAITS: readonly GarmentGait[] = ['walk', 'run', 'skip'];
export const GARMENT_PHASES = 32;
/** 固定相位 + 接缝帧 */
export const GARMENT_FRAMES_PER_CASE = GARMENT_PHASES + 1;

/** D08：0/1 接缝（55/56 的角接缝阈值，度） */
export const GARMENT_MAX_SEAM_DEG = 3;
/** D07：相邻帧（1/32 周期）任一肢体方向角的最大变化（度）——用框架默认 35°，不收紧也不放宽 */
export const GARMENT_MAX_DELTA_DEG = 35;

/**
 * 改到它们就重跑整个矩阵的真实生产路径（相对仓库根）。
 * shared/actor/clothing.ts 是前后端共用的槽位 / 空槽真相；core/default.ts 的 normalizeOutfit 决定样衣 id 能不能落到 effectiveOutfit。
 */
export const GARMENT_PRODUCTION_DEPENDENCIES: readonly string[] = [
  'shared/actor/clothing.ts',
  'game-client/src/core/save/default.ts',
  'game-client/src/core/types.ts',
  'game-client/src/core/scene/actor/pantGeometry.ts',
  'game-client/src/core/scene/movement/gait.ts',
  'game-client/src/core/scene/movement/humanGait3d.ts',
  'game-client/src/core/scene/movement/humanStrideCycle.ts',
  'game-client/src/core/scene/movement/upperLimb.ts',
  'game-client/src/core/scene/movement/actorMotion.ts',
  'game-client/src/core/scene/movement/footsteps.ts',
  'game-client/src/core/scene/movement/biomechanics.ts',
  'game-client/src/renderers/actor/character.ts',
  'game-client/src/renderers/actor/clothing.ts',
  'game-client/src/renderers/actor/clothingArt.ts',
  'game-client/src/renderers/actor/clothingPalettes.ts',
  'game-client/src/renderers/actor/hairArt.ts',
  'game-client/src/renderers/actor/limbs.ts',
  'game-client/src/renderers/actor/pantArt.ts',
  'game-client/src/renderers/actor/shoeArt.ts',
  'game-client/src/ui/scene/actor/actorGaitRig.ts',
  'game-client/src/ui/scene/actor/projectedBackArms.ts',
  'game-client/src/ui/scene/actor/projectedLegArt.ts',
  'game-client/src/ui/scene/actor/worldActorNode.ts',
  'game-client/src/ui/feedback.ts',
  'game-client/tests/dynamic-visual/adapters/human.ts',
  'game-client/tests/dynamic-visual/adapters/garment.ts',
  'game-client/tests/dynamic-visual/garmentContract.ts',
  'game-client/tests/fakeSvg.ts',
];

/** 一套样板搭配：id 稳定（进 case id），look 是这个 case 实际渲染的外观（进 parameters.look，参与 caseHash） */
export interface GarmentOutfit {
  readonly id: string;
  readonly label: string;
  readonly look: Look;
  readonly studio?: boolean;
}

const BASE_OUTFIT: Outfit = {
  hairStyle: 'hair_long',
  hairColor: 'hairc_yellow',
  dress: EMPTY_SLOT_IDS.dress,
  top: EMPTY_SLOT_IDS.top,
  bottom: EMPTY_SLOT_IDS.bottom,
  outerwear: EMPTY_SLOT_IDS.outerwear,
  shoes: EMPTY_SLOT_IDS.shoes,
  socks: EMPTY_SLOT_IDS.socks,
  gloves: EMPTY_SLOT_IDS.gloves,
  crown: EMPTY_SLOT_IDS.crown,
  bag: EMPTY_SLOT_IDS.bag,
  wings: EMPTY_SLOT_IDS.wings,
  wand: EMPTY_SLOT_IDS.wand,
  lips: EMPTY_SLOT_IDS.lips,
  blush: EMPTY_SLOT_IDS.blush,
  eyeshadow: EMPTY_SLOT_IDS.eyeshadow,
};

const outfit = (patch: Partial<Outfit>): Outfit => ({ ...BASE_OUTFIT, ...patch });

export const RELAXED_PANTS_OUTFITS = [
  { id: 'relaxed-denim-shorts', label: '宽松牛仔短裤', bottom: 'bottom_relaxed_denim_shorts', shoes: 'shoes_high_canvas' },
  { id: 'relaxed-cargo-shorts', label: '宽松工装短裤', bottom: 'bottom_relaxed_cargo_shorts', shoes: 'shoes_low_runner' },
  { id: 'relaxed-chinos', label: '宽松休闲长裤', bottom: 'bottom_relaxed_chinos', shoes: 'shoes_mary_jane' },
  { id: 'relaxed-cargo-pants', label: '宽松工装长裤', bottom: 'bottom_relaxed_cargo_pants', shoes: 'shoes_rainbow_boot' },
] as const;

/** 与连续回放共用，短裤露出高帮鞋身，阔腿裤盖短靴，开襟外套叠长袖。 */
export const FOOTWEAR_OUTFITS: readonly GarmentOutfit[] = [
  {
    id: 'hoodie-shorts-basket',
    label: '长袖卫衣 + 运动短裤 + 高帮篮球鞋',
    look: {
      appearance: { skin: 'honey', eyes: 'brown', bodyType: 'girl' },
      outfit: outfit({ top: 'top_hoodie_star', bottom: 'bottom_sport_shorts', socks: 'socks_crew_stripes', shoes: 'shoes_high_basket' }),
    },
  },
  {
    id: 'cardigan-wide-boots',
    label: '针织开衫 + 长袖领结衫 + 阔腿裤 + 短靴',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ outerwear: 'outerwear_cardigan', top: 'top_bow_shirt', bottom: 'bottom_wide_leg', shoes: 'shoes_ankle_boot' }),
    },
  },
];

/**
 * 55 号 §10.2 原有 12 套组合，末尾依次追加宽松裤和鞋履样本，保持旧 seed。
 * 每套搭配只声明女身 base look，实际 case 由 lookOf() 派生出女 / 男两种身形（appearance.bodyType）。
 * 样衣 id 不在 public/content/items.json 里，所以除样衣以外的槽位一律写显式空槽 id（EMPTY_SLOT_IDS）：
 * 写成空串会被 normalizeOutfit 当成「没设置」而回退到 DEFAULT_OUTFIT，样衣就渲染不出来了。
 *
 * 与 §10.2 的对应关系：
 * ① 短袖 + 短裤 + 低帮鞋 + 踝袜（tee-shorts）
 * ② 短袖 + 牛仔短裤 + 高帮帆布鞋 + 中筒袜（tee-shorts-high）
 * ③ 长袖卫衣 + 直筒牛仔裤 + 高帮帆布鞋 + 过膝袜（hoodie-jeans）
 * ④ 卫衣 + 运动短裤 + 过膝袜（hoodie-shorts）
 * ⑤ 短袖 + 学院百褶裙 + 连裤袜 + 玛丽珍鞋（tee-pleats）
 * ⑥ 星河礼服长裙 + 蝴蝶结平底鞋（ballgown）
 * ⑦ 蛋糕裙（彩虹丝带裙）+ 高帮帆布鞋 + 过膝袜（cake-skirt）
 * ⑧ 牛仔背带裤 + 低帮运动鞋（overalls）
 * ⑨ 牛仔外套 + 短袖内搭 + 牛仔裤 + 雨靴（jacket-tee）
 * ⑩ 跑步套装 + 赤脚（sport-set）
 * ⑪ 月亮长袖睡衣 + 小熊拖鞋（pajama）
 * ⑫ 非对称头饰（花朵发夹）+ 爱心毛衣 + 格纹半裙 + 玛丽珍鞋（sweater-kilt，持物见 accessory 的 headwear-bag / headwear-umbrella）
 */
export const GARMENT_OUTFITS: readonly GarmentOutfit[] = [
  {
    id: 'tee-shorts',
    label: '① 短袖 + 运动短裤 + 低帮鞋 + 踝袜',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ top: 'top_plain_star', bottom: 'bottom_sport_shorts', shoes: 'shoes_low_runner', socks: 'socks_ankle_confetti' }),
    },
  },
  {
    id: 'tee-shorts-high',
    label: '② 短袖 Polo + 牛仔短裤 + 高帮帆布鞋 + 中筒袜',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ top: 'top_polo', bottom: 'bottom_denim_shorts', shoes: 'shoes_high_canvas', socks: 'socks_crew_stripes' }),
    },
  },
  {
    id: 'hoodie-jeans',
    label: '③ 长袖卫衣 + 直筒牛仔裤 + 高帮帆布鞋 + 过膝袜',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ top: 'top_hoodie_star', bottom: 'bottom_jeans_straight', shoes: 'shoes_high_canvas', socks: 'socks_knee_ribbon' }),
    },
  },
  {
    id: 'hoodie-shorts',
    label: '④ 卫衣 + 运动短裤 + 过膝袜',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ top: 'top_hoodie_star', bottom: 'bottom_sport_shorts', socks: 'socks_knee_ribbon' }),
    },
  },
  {
    id: 'tee-pleats',
    label: '⑤ 短袖 + 学院百褶裙 + 连裤袜 + 玛丽珍鞋',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ top: 'top_plain_star', bottom: 'bottom_academy_pleats', socks: 'socks_tights_cloud', shoes: 'shoes_mary_jane' }),
    },
  },
  {
    id: 'ballgown',
    label: '⑥ 星河礼服长裙 + 蝴蝶结平底鞋',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ dress: 'dress_galaxy_ball', shoes: 'shoes_bow_flat' }),
    },
  },
  {
    id: 'cake-skirt',
    label: '⑦ 彩虹丝带蛋糕裙 + 高帮帆布鞋 + 过膝袜',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ dress: 'dress_rainbow_ribbons', shoes: 'shoes_high_canvas', socks: 'socks_knee_ribbon' }),
    },
  },
  {
    id: 'overalls',
    label: '⑧ 牛仔背带裤 + 低帮运动鞋',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ dress: 'dress_overalls_denim', shoes: 'shoes_low_runner' }),
    },
  },
  {
    id: 'jacket-tee',
    label: '⑨ 牛仔外套（长袖）+ 短袖内搭 + 牛仔裤 + 雨靴',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ outerwear: 'outerwear_denim', top: 'top_plain_star', bottom: 'bottom_jeans_straight', shoes: 'shoes_rainbow_boot' }),
    },
  },
  {
    id: 'sport-set',
    label: '⑩ 跑步套装 + 赤脚',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ dress: 'dress_running_set' }),
    },
  },
  {
    id: 'pajama',
    label: '⑪ 月亮长袖睡衣 + 小熊拖鞋',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ dress: 'dress_pajama_moon', shoes: 'shoes_bear_slipper' }),
    },
  },
  {
    id: 'sweater-kilt',
    label: '⑫ 花朵发夹（非对称头饰）+ 爱心毛衣 + 格纹半裙 + 玛丽珍鞋',
    look: {
      appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' },
      outfit: outfit({ top: 'top_sweater_heart', bottom: 'bottom_plaid_kilt', shoes: 'shoes_mary_jane', crown: 'crown_clip_flower' }),
    },
  },
  ...RELAXED_PANTS_OUTFITS.map(({ id, label, bottom, shoes }): GarmentOutfit => ({
    id,
    label,
    look: {
      appearance: { skin: 'honey', eyes: 'brown', bodyType: 'girl' },
      outfit: outfit({ top: 'top_polo', bottom, shoes }),
    },
  })),
  ...FOOTWEAR_OUTFITS,
];

/** Extra samples are explicitly selected. Keep the original 55 matrix and seeds stable.
 * Sleeveless cuts are paired with an open cardigan so the browser D13 sleeve contract remains applicable.
 * Unit motion coverage also renders both sleeveless cuts on their own for all 32 phases.
 */
export const STUDIO_OUTFITS: readonly GarmentOutfit[] = FASHION_SAMPLES.map(({cut,patch})=>({
  id:'atelier-'+cut.id.toLowerCase(), label:cut.zh, studio:true,
  look:{ appearance:{skin:'peach',eyes:'violet',bodyType:'girl'},
    outfit:outfit({ ...patch, ...(cut.sleeve==='none' && cut.slot!=='bottom' ? {outerwear:'outerwear_cardigan'} : {}) }) },
}));
const outfitMap = new Map([...GARMENT_OUTFITS, ...STUDIO_OUTFITS].map(entry=>[entry.id,entry]));
export const garmentOutfit = (id:string) => outfitMap.get(id);
export const garmentInputs = (entry: GarmentOutfit, defaults:readonly string[]) => entry.studio ? [...defaults,
  'shared/actor/fashionDesign.ts', 'game-client/src/core/interaction/fashionPieces.ts',
  'game-client/tests/dynamic-visual/scenarios/fashionSamples.ts'] : defaults;

/** 某一套搭配在指定身形下的真实外观（女 / 男双身形只改 appearance.bodyType，穿搭保持不变） */
export function lookOf(entry: GarmentOutfit, bodyType: GarmentBodyType): Look {
  return { ...entry.look, appearance: { ...entry.look.appearance, bodyType } };
}

export const garmentCaseId = (outfitId: string, bodyType: GarmentBodyType, gait: GarmentGait, facing: Facing): string =>
  `doc55.garment.${outfitId}.${bodyType}.${gait}.${facing}`;

export interface GarmentRigTable {
  readonly structure: HumanStructure;
  /** 从穿搭 + GarmentSpec 独立推导出来的预期合同（不从渲染节点反推） */
  readonly expectation: GarmentExpectation;
  readonly bindings: readonly GarmentBindingSpec[];
  readonly longSleeves: number;
  readonly shortSleeves: number;
}

const tableCache = new Map<string, GarmentRigTable>();

/**
 * 读一份人物标记：先用独立预期合同核对渲染出来的袖片描边（原始子段）与衣身服饰层，
 * 再装配结构并用预期袖子（不是实际渲染节点）生成 D13 绑定表。
 * 故障注入测试可以直接传改坏的标记进来，确认缺袖子 / 缺单侧 / 缺前臂 / 缺层都会点名失败。
 */
export function readGarmentTableFromMarkup(outfitId: string, facing: Facing, markup: string): GarmentRigTable {
  const entry = garmentOutfit(outfitId);
  if (!entry) throw new Error(`doc55.garments: unknown outfit "${outfitId}"`);
  const expectation = expectedGarmentContract(entry.look.outfit);
  if (expectation.sleeves.length === 0) {
    throw new Error(`doc55.garments: outfit "${outfitId}" has no sleeve layer under the garment contract — it does not belong in this matrix`);
  }
  const root = parseFakeSvg(markup, 'svg');
  root.setAttribute('viewBox', `0 0 ${HUMAN_ART_BOX.width} ${HUMAN_ART_BOX.height}`);
  root.setAttribute('width', String(HUMAN_ART_BOX.width));
  root.setAttribute('height', String(HUMAN_ART_BOX.height));
  const reader = fakeSvgGeometryReader(root);
  const viewSelector = humanViewSelector(facing);
  const strokes = readSleeveStrokes(reader, viewSelector);
  const scope = root.querySelector(viewSelector);
  const bodyLayers = scope
    ? Array.from(scope.querySelectorAll('.layer-garment'), (el) => el.getAttribute('data-garment') ?? '').filter(Boolean)
    : [];
  // 装配前先按原始描边核对：缺前臂袖片 / 整条袖子 / 单侧 / 本应隐藏的内层都会在这里点名
  assertGarmentContract(expectation, { strokes, bodyLayers }, `doc55.garments ${outfitId}/${facing}`);
  const structure = readHumanStructure(reader, facing);
  assertGarmentContract(
    expectation,
    {
      strokes,
      sleeves: structure.sleeves.map((sleeve) => ({
        limb: sleeve.limb,
        index: sleeve.index,
        garmentId: sleeve.garmentId,
        layer: sleeve.layer,
        segments: sleeve.segments,
      })),
      bodyLayers,
    },
    `doc55.garments ${outfitId}/${facing}`,
  );
  const { bindings, longSleeves, shortSleeves } = garmentBindingsOf(expectation.sleeves, {
    shoulder: shoulderId,
    elbow: elbowId,
    wrist: wristId,
  });
  return { structure, expectation, bindings, longSleeves, shortSleeves };
}

/**
 * 这套搭配在这个朝向下 rig 会动的全部静止数据（挂真实标记读，按 搭配 + 朝向 缓存）。
 * 读的是渲染结果：袖子节点、袖子的 data-pivot、袖子本地包围盒、arms / legs 的静止数据；
 * 预期与绑定表由 readGarmentTableFromMarkup 按独立合同核对后给出。
 */
export function garmentRigTable(outfitId: string, facing: Facing, bodyType: GarmentBodyType = 'girl'): GarmentRigTable {
  const key = `${outfitId}:${bodyType}:${facing}`;
  let table = tableCache.get(key);
  if (!table) {
    const entry = garmentOutfit(outfitId);
    if (!entry) throw new Error(`doc55.garments: unknown outfit "${outfitId}"`);
    table = readGarmentTableFromMarkup(outfitId, facing, humanLabMarkup(lookOf(entry, bodyType), loadContent(), facing));
    tableCache.set(key, table);
  }
  return table;
}

/** 肢体方向角的键名（human.ts observeFrame 写进 state.angles 的 arm_<limb> / leg_<limb>） */
export function garmentAngleKeys(structure: HumanStructure): string[] {
  return [...structure.arms.map((a) => `arm_${a.limb}`), ...structure.legs.map((l) => `leg_${l.limb}`)];
}

/**
 * 这个 case 不适用的检测器：不写理由审计会红（见 tests/dynamic-visual/audit/coverage.ts）。
 * 每一条都指向具体源码，不写「暂时没做」这种没有依据的话。
 */
function garmentNotApplicable(): Record<string, string> {
  return {
    D01_ConnectionCheck:
      '人物 rig 每段肢体只写一条路径（actorGaitRig.ts：上臂 `M 肩 L 肘`、前臂 `M 肘 L 腕`，腿写 .rig-shin 的 transform）：' +
      '上臂终点与前臂起点是 rig 写出的同一个肘坐标，不存在「父关节末端 ↔ 子关节根部」两个独立节点可量，D01 要量的关节缝在这里恒为 0',
    D02_AttachmentCheck:
      '本矩阵只渲染服饰、不渲染手持物（55 号 §5.16 第 12 款 toy_rocket 与雨伞 / 背包是持物实体，属 D02 通道）；case.parameters 没有 attachments',
    D03_TrajectoryCheck:
      'Lab 固定相位是原地循环（adapters/human.ts 的 root 按名义行程 distance × phase 重建，不是实际走过的路径），没有计划轨迹与边界可对；真实路线归 57 的实景 trace 通道',
    D04_CollisionCheck: 'Lab 通道没有碰撞几何与残余穿透数据（doc55.human 不提供 collision 探针）',
    D05_GroundContactCheck:
      'doc55.human 不提供 contact 探针（人形接触窗探针尚未实现），Lab 原地循环也没有真实地面支撑窗；接地结论归实景通道',
    D06_BoneLengthCheck:
      'doc55.human 不提供 bones 探针（锚点 meta.z 与 rest 骨长）；且人物腿是带限弯的曲线、上臂 / 前臂由 rig 直接写端点，不是刚性骨段（60 号 §5 D06「柔性部分不套刚性」）',
    D09_OcclusionCheck: 'Node 通道没有像素（无 capture）：zIndex 之外的真实可见性与重叠区 alpha 覆盖率都取不到，遮挡只能由真实浏览器通道判',
    D10_SpeedSyncCheck: 'Lab 原地循环 + 名义行程，没有真实移动时间与路径；速度合同（57 号 ACTOR_WALK_SPEED / ACTOR_JOG_SPEED）由实景 trace 通道判',
    D11_StateTransitionCheck: 'Lab seek 不产生状态机事件（起停 / 转向 / 提交 / 取消），没有可核的事件序列',
    D14_CoordinationCheck:
      'D14 的反相对要的是「同一带两条肢体角度键」的合同；人形腿的落地相位合同在 actorMotion.human(kind) 里可读，' +
      '但本轮只收口 D13（60 号 §5 缺口行 36），人形协调口径（哪两条肢体、哪些朝向读得到真实摆动）待建，列入 STATUS 的后续项',
    D15_SupportWindowsCheck: '与 D05 同：没有 contact 探针就没有支撑窗，Lab 原地循环也读不出接触起止',
  };
}

/** 一条 case：搭配 × 身形（女 / 男）× 步态（walk / run / skip）× 朝向，32 相位 + 接缝 */
export function buildGarmentCase(
  outfitId: string,
  bodyType: GarmentBodyType,
  gait: GarmentGait,
  facing: Facing,
  seed: number,
): CaseDef {
  const entry = garmentOutfit(outfitId);
  if (!entry) throw new Error(`doc55.garments: unknown outfit "${outfitId}"`);
  const table = garmentRigTable(outfitId, facing, bodyType);
  const look = lookOf(entry, bodyType);
  return {
    id: garmentCaseId(outfitId, bodyType, gait, facing),
    subject: { kind: 'human', id: outfitId, profile: gait, geometryKey: 'human-art-320-rig-v1', tags: ['garment', 'motion-lab'] },
    actionId: gait,
    view: humanViewOf(facing),
    timeline: { kind: 'cycle', phases: GARMENT_PHASES, minFrames: GARMENT_FRAMES_PER_CASE, seamCheck: true, sampleMode: 'fixed-phase' },
    seed,
    adapterId: HUMAN_ADAPTER_ID,
    dependencies: garmentInputs(entry, GARMENT_PRODUCTION_DEPENDENCIES),
    // D12 视觉审阅永远排最后（registry / runner 按「最后一个是 REVIEW」核对）
    assertionIds: ['D07_MotionContinuityCheck', 'D08_CycleSeamCheck', D13_ID, VISUAL_REVIEW_ASSERTION_ID],
    parameters: {
      outfitId,
      bodyType,
      label: entry.label,
      look,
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
      notApplicable: garmentNotApplicable(),
      source: {
        profile: `actorMotion.human('${gait}')`,
        labPreset: '56（motionLab resetControls 默认档，速度 100%）',
        phaseStates: GARMENT_FRAMES_PER_CASE,
        garmentContract: 'src/renderers/actor/clothing.ts SAMPLE_GARMENT_SPECS（55 号 §5.16 先行 12 款样板）+ tests/dynamic-visual/garmentContract.ts 独立预期合同（穿搭 + GarmentSpec 推导）',
      },
    },
  };
}

/** 矩阵 seed：搭配序号 × 2000 + 身形序号 × 500 + 步态序号 × 100 + 朝向序号（0–3 不越界） */
export function garmentCaseSeed(oi: number, bi: number, gi: number, fi: number): number {
  return 550_000 + oi * 2000 + bi * 500 + gi * 100 + fi;
}

/**
 * 每套搭配 × 2 身形 × 3 步态 × 4 朝向 = 24 个 case。
 * seed = 550000 + 搭配在目录里的序号 × 2000 + 身形序号 × 500 + 步态序号 × 100 + 朝向序号：
 * 目录末尾追加新搭配不改老 case 的 seed；重排目录会改 seed（seed 是 case 定义的一部分，caseHash 跟着变、旧证据失效——这是对的）。
 */
export function buildDoc55GarmentsScenario(): ScenarioDef {
  const cases: CaseDef[] = [];
  GARMENT_OUTFITS.forEach((entry, oi) => {
    GARMENT_BODY_TYPES.forEach((bodyType, bi) => {
      GARMENT_GAITS.forEach((gait, gi) => {
        GARMENT_FACINGS.forEach((facing, fi) => {
          cases.push(buildGarmentCase(entry.id, bodyType, gait, facing, garmentCaseSeed(oi, bi, gi, fi)));
        });
      });
    });
  });
  return {
    id: GARMENT_SCENARIO_ID,
    domain: GARMENT_DOMAIN,
    dependencies: ['game-client/tests/dynamic-visual/scenarios/doc55Garments.ts', 'game-client/tests/dynamic-visual/garmentContract.ts'],
    cases,
  };
}

/** 矩阵的形态（测试核对数量用） */
export const GARMENT_MATRIX_COUNTS = {
  outfits: GARMENT_OUTFITS.length,
  bodyTypes: GARMENT_BODY_TYPES.length,
  gaits: GARMENT_GAITS.length,
  cases: GARMENT_OUTFITS.length * GARMENT_BODY_TYPES.length * GARMENT_GAITS.length * GARMENT_FACINGS.length,
  phaseStates:
    GARMENT_OUTFITS.length * GARMENT_BODY_TYPES.length * GARMENT_GAITS.length * GARMENT_FACINGS.length * GARMENT_FRAMES_PER_CASE,
} as const;
