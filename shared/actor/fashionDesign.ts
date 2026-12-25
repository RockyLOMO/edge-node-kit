/**
 * 70 号 T6 / T7：星光时尚馆小小服装设计师共享纯规则（零 DOM / 存储 / 网络 / Node 依赖）。
 *
 * 前后端共用唯一真相：
 * - 12 稳定版型（cutId）、24 色（colorIndex 0..23）、16 花纹（pattern 0..15）、12 装饰（ornament 0..11）、6 边缘（edge 0..5）、3 面料（fabric）；
 * - 禁配矩阵（D02 禁牛仔、B03 禁缎面；裤子 B02/B03 禁蕾丝与褶边，外套禁褶边），不生成全量组合目录；
 * - 材料 ID、默认单价、GM 单价覆盖边界与单件耗材公式 fashionRequirements（布片按版型用量、线板 1、非素面/非无饰/非平边任一需装饰包 1、可选包装花纸 1）；
 * - 单件主题标签（色彩 + 图案/装饰主题 + 运动/棉质睡衣标签，单件内去重）；
 * - 权威作品记录 FashionPiece（设计字段平铺、version=1、余料状态 unused/used、可空 petVariant）、
 *   稳定引用 fashion_<pieceId> 与宠物配饰引用 fashion_pet_<pieceId>（归属 / 槽位 / 版本校验）、上限 / 分页 / 橱窗规则。
 */

// ───────────────────── 基础枚举与稳定 ID ─────────────────────

export const FASHION_CUT_IDS = [
  'D01', 'D02', 'D03', 'D04',
  'T01', 'T02', 'T03',
  'B01', 'B02', 'B03',
  'O01', 'O02',
] as const;
export type FashionCutId = (typeof FASHION_CUT_IDS)[number];

export type FashionCutSlot = 'dress' | 'top' | 'bottom' | 'outerwear';

export const FASHION_FABRIC_IDS = ['cotton', 'denim', 'satin'] as const;
export type FashionFabricId = (typeof FASHION_FABRIC_IDS)[number];

export interface FashionDesign {
  readonly cutId: FashionCutId;
  readonly fabric: FashionFabricId;
  readonly colorIndex: number;
  readonly pattern: number;
  readonly ornament: number;
  readonly edge: number;
}

export const FASHION_MATERIAL_IDS = [
  'fabric_cotton',
  'fabric_denim',
  'fabric_satin',
  'thread_card',
  'trim_pack',
  'wrap_sheet',
] as const;
export type FashionMaterialId = (typeof FASHION_MATERIAL_IDS)[number];

export const FASHION_MATERIAL_NAMES: Readonly<Record<FashionMaterialId, readonly [string, string]>> = {
  fabric_cotton: ['Cotton', '棉布片'], fabric_denim: ['Denim', '牛仔布片'], fabric_satin: ['Satin', '缎面布片'],
  thread_card: ['Thread', '线板'], trim_pack: ['Trims', '装饰包'], wrap_sheet: ['Gift paper', '花纸'],
};

export const FASHION_PET_KINDS = ['cat', 'dog', 'duck', 'rabbit'] as const;
export type FashionPetKind = (typeof FASHION_PET_KINDS)[number];

export const FASHION_PET_VARIANT_IDS = ['cat_bow', 'dog_scarf', 'duck_hat', 'bunny_ribbon'] as const;
export type FashionPetVariant = (typeof FASHION_PET_VARIANT_IDS)[number];

export const FASHION_REMNANT_STATUSES = ['unused', 'used'] as const;
export type FashionRemnantStatus = (typeof FASHION_REMNANT_STATUSES)[number];

// ───────────────────── 裁片面板与纸样顺序（与工艺步骤同序） ─────────────────────

export const FASHION_PANEL_IDS = [
  'front', 'back', 'pouf', 'leftSkirt', 'rightSkirt', 'flare', 'pleat', 'sleeve',
  'skirtFront', 'skirtBack', 'leftLeg', 'rightLeg', 'band', 'leftJacket', 'rightJacket',
] as const;
export type FashionPanelId = (typeof FASHION_PANEL_IDS)[number];

export const FASHION_PANEL_NAMES: Readonly<Record<FashionPanelId, readonly [string, string]>> = {
  front: ['Front', '前身'],
  back: ['Back', '后身'],
  pouf: ['Pouf skirt', '蓬摆'],
  leftSkirt: ['Left skirt panel', '左裙片'],
  rightSkirt: ['Right skirt panel', '右裙片'],
  flare: ['A-line skirt', 'A 摆'],
  pleat: ['Pleated skirt', '褶摆'],
  sleeve: ['Symmetrical sleeves', '对称袖片'],
  skirtFront: ['Front skirt', '前裙'],
  skirtBack: ['Back skirt', '后裙'],
  leftLeg: ['Left leg', '左腿'],
  rightLeg: ['Right leg', '右腿'],
  band: ['Waistband', '腰口'],
  leftJacket: ['Left front', '左襟'],
  rightJacket: ['Right front', '右襟'],
};

export interface FashionCutDef {
  readonly id: FashionCutId;
  readonly slot: FashionCutSlot;
  readonly en: string;
  readonly zh: string;
  /** 成衣渲染几何 ID（与 clothingArt 的 pattern_<cutId> 一致） */
  readonly geometryId: string;
  /** 借用的既有生产基础几何 ID（沿用 55 号 wardrobe rig 几何标识） */
  readonly baseGeometryId: string;
  readonly sleeve: 'short' | 'none' | 'long';
  readonly skirt?: 'pouf' | 'ball' | 'a' | 'pleat';
  readonly skirtLength?: 'knee' | 'long';
  readonly neckline?: 'crew';
  readonly legCut?: 'shorts' | 'pants';
  readonly fit?: 'jogger';
  readonly closure?: 'open' | 'zip';
  /** 是否裤装（短裤 / 长裤；百褶裙 B01 是裙子不是裤子） */
  readonly isPants: boolean;
  /** 布片用量（张 / 片），等于裁片顺序表长度（成对袖片折布镜像裁一次） */
  readonly fabricUnits: number;
  /** 裁片与路径顺序 */
  readonly pieces: readonly FashionPanelId[];
  readonly forbiddenFabrics: readonly FashionFabricId[];
}

export const FASHION_CUTS: Readonly<Record<FashionCutId, FashionCutDef>> = Object.freeze({
  D01: {
    id: 'D01', slot: 'dress', en: 'Berry puff', zh: '草莓蓬裙',
    geometryId: 'pattern_D01', baseGeometryId: 'dress_bow_gala',
    sleeve: 'short', skirt: 'pouf', skirtLength: 'knee', isPants: false,
    fabricUnits: 3, pieces: ['front', 'back', 'pouf'], forbiddenFabrics: [],
  },
  D02: {
    id: 'D02', slot: 'dress', en: 'Starlight gown', zh: '星光礼裙',
    geometryId: 'pattern_D02', baseGeometryId: 'dress_galaxy_ball',
    sleeve: 'none', skirt: 'ball', skirtLength: 'long', isPants: false,
    fabricUnits: 4, pieces: ['front', 'back', 'leftSkirt', 'rightSkirt'], forbiddenFabrics: ['denim'],
  },
  D03: {
    id: 'D03', slot: 'dress', en: 'Garden dress', zh: '花园连衣裙',
    geometryId: 'pattern_D03', baseGeometryId: 'dress_puff_ribbon',
    sleeve: 'short', skirt: 'a', skirtLength: 'knee', isPants: false,
    fabricUnits: 3, pieces: ['front', 'back', 'flare'], forbiddenFabrics: [],
  },
  D04: {
    id: 'D04', slot: 'dress', en: 'Sailor dress', zh: '水手裙',
    geometryId: 'pattern_D04', baseGeometryId: 'dress_sailor_bow',
    sleeve: 'short', skirt: 'pleat', skirtLength: 'knee', isPants: false,
    fabricUnits: 3, pieces: ['front', 'back', 'pleat'], forbiddenFabrics: [],
  },
  T01: {
    id: 'T01', slot: 'top', en: 'T-shirt', zh: '圆领短袖',
    geometryId: 'pattern_T01', baseGeometryId: 'top_plain_star',
    sleeve: 'short', neckline: 'crew', isPants: false,
    fabricUnits: 2, pieces: ['front', 'back'], forbiddenFabrics: [],
  },
  T02: {
    id: 'T02', slot: 'top', en: 'Long sleeves', zh: '长袖衫',
    geometryId: 'pattern_T02', baseGeometryId: 'top_plain_star',
    sleeve: 'long', neckline: 'crew', isPants: false,
    fabricUnits: 3, pieces: ['front', 'back', 'sleeve'], forbiddenFabrics: [],
  },
  T03: {
    id: 'T03', slot: 'top', en: 'Tank top', zh: '背心',
    geometryId: 'pattern_T03', baseGeometryId: 'top_plain_star',
    sleeve: 'none', neckline: 'crew', isPants: false,
    fabricUnits: 2, pieces: ['front', 'back'], forbiddenFabrics: [],
  },
  B01: {
    id: 'B01', slot: 'bottom', en: 'Pleated skirt', zh: '百褶裙',
    geometryId: 'pattern_B01', baseGeometryId: 'bottom_academy_pleats',
    sleeve: 'none', skirt: 'pleat', skirtLength: 'knee', isPants: false,
    fabricUnits: 2, pieces: ['skirtFront', 'skirtBack'], forbiddenFabrics: [],
  },
  B02: {
    id: 'B02', slot: 'bottom', en: 'Shorts', zh: '短裤',
    geometryId: 'pattern_B02', baseGeometryId: 'bottom_sport_shorts',
    sleeve: 'none', legCut: 'shorts', isPants: true,
    fabricUnits: 2, pieces: ['leftLeg', 'rightLeg'], forbiddenFabrics: [],
  },
  B03: {
    id: 'B03', slot: 'bottom', en: 'Joggers', zh: '运动长裤',
    geometryId: 'pattern_B03', baseGeometryId: 'bottom_joggers',
    sleeve: 'none', legCut: 'pants', fit: 'jogger', isPants: true,
    fabricUnits: 3, pieces: ['leftLeg', 'rightLeg', 'band'], forbiddenFabrics: ['satin'],
  },
  O01: {
    id: 'O01', slot: 'outerwear', en: 'Cardigan', zh: '开衫',
    geometryId: 'pattern_O01', baseGeometryId: 'outerwear_cardigan',
    sleeve: 'long', closure: 'open', isPants: false,
    fabricUnits: 3, pieces: ['back', 'leftJacket', 'rightJacket'], forbiddenFabrics: [],
  },
  O02: {
    id: 'O02', slot: 'outerwear', en: 'Zip jacket', zh: '短夹克',
    geometryId: 'pattern_O02', baseGeometryId: 'outerwear_windbreaker',
    sleeve: 'long', closure: 'zip', isPants: false,
    fabricUnits: 4, pieces: ['back', 'leftJacket', 'rightJacket', 'sleeve'], forbiddenFabrics: [],
  },
});

export const FASHION_CUT_LIST: readonly FashionCutDef[] = Object.freeze(
  FASHION_CUT_IDS.map((id) => FASHION_CUTS[id]),
);

export function isFashionCutId(value: unknown): value is FashionCutId {
  return typeof value === 'string' && Object.hasOwn(FASHION_CUTS, value);
}

export function isFashionFabricId(value: unknown): value is FashionFabricId {
  return typeof value === 'string' && (FASHION_FABRIC_IDS as readonly string[]).includes(value);
}

export function fashionCutOf(cutId: unknown): FashionCutDef | undefined {
  return isFashionCutId(cutId) ? FASHION_CUTS[cutId] : undefined;
}

/** 接缝数 = 裁片数 - 1，顺序为第 2..N 片依次缝入前序总成 */
export function fashionSeamCount(cutId: FashionCutId): number {
  return FASHION_CUTS[cutId].pieces.length - 1;
}

export function fashionSeamPlan(cutId: FashionCutId): readonly { index: number; panel: FashionPanelId }[] {
  return FASHION_CUTS[cutId].pieces.slice(1).map((panel, index) => ({ index, panel }));
}

// ───────────────────── 24 色 / 16 花纹 / 12 装饰 / 6 边缘 / 3 面料 ─────────────────────

export const FASHION_COLORS = [
  '#F49CBC', '#DA4479', '#DE4247', '#F57863', '#F49840', '#F6C28F',
  '#F5D351', '#CF9A38', '#AEDC77', '#55AB68', '#83D5BC', '#319F9D',
  '#86CEED', '#5085DE', '#334B83', '#C1A2ED', '#9262D1', '#714884',
  '#FFFAF2', '#F1E1BC', '#966241', '#9397A0', '#393745', '#C5CBD6',
] as const;

export type FashionColorTag =
  | 'pink' | 'red' | 'orange' | 'yellow' | 'gold' | 'green' | 'blue'
  | 'purple' | 'white' | 'brown' | 'gray' | 'black';

export interface FashionColorSpec {
  readonly index: number;
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  readonly hex: string;
  readonly tag: FashionColorTag;
}

const COLOR_DEFS: readonly (readonly [string, string, string, FashionColorTag])[] = [
  ['pink', 'Pink', '粉', 'pink'],
  ['rose', 'Rose', '玫红', 'pink'],
  ['red', 'Red', '红', 'red'],
  ['coral', 'Coral', '珊瑚', 'red'],
  ['orange', 'Orange', '橙', 'orange'],
  ['apricot', 'Apricot', '杏', 'orange'],
  ['yellow', 'Yellow', '黄', 'yellow'],
  ['gold', 'Gold', '金', 'gold'],
  ['lime', 'Lime', '嫩绿', 'green'],
  ['green', 'Green', '绿', 'green'],
  ['mint', 'Mint', '薄荷', 'green'],
  ['teal', 'Teal', '青', 'blue'],
  ['sky', 'Sky Blue', '天蓝', 'blue'],
  ['blue', 'Blue', '蓝', 'blue'],
  ['navy', 'Navy', '深蓝', 'blue'],
  ['lavender', 'Lavender', '淡紫', 'purple'],
  ['purple', 'Purple', '紫', 'purple'],
  ['grape', 'Grape', '葡萄', 'purple'],
  ['white', 'White', '白', 'white'],
  ['cream', 'Cream', '奶油', 'white'],
  ['brown', 'Brown', '棕', 'brown'],
  ['gray', 'Gray', '灰', 'gray'],
  ['charcoal', 'Charcoal', '炭黑', 'black'],
  ['silver', 'Silver', '银', 'white'],
];

export const FASHION_COLOR_SPECS: readonly FashionColorSpec[] = Object.freeze(
  COLOR_DEFS.map(([id, en, zh, tag], index) => Object.freeze({
    index, id, en, zh, hex: FASHION_COLORS[index], tag,
  })),
);

export const FASHION_COLOR_TAGS: readonly FashionColorTag[] = Object.freeze(
  COLOR_DEFS.map((c) => c[3]),
);

export type FashionThemeTag = 'star' | 'flower' | 'candy' | 'night' | 'ice' | 'rainbow' | 'pet';

export interface FashionPatternSpec {
  readonly index: number;
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  readonly tag: FashionThemeTag | null;
}

const PATTERN_DEFS: readonly (readonly [string, string, string, FashionThemeTag | null])[] = [
  ['plain', 'Plain', '素面', null],
  ['stripe_h', 'Stripes', '横纹', null],
  ['stripe_v', 'Pinstripes', '竖纹', null],
  ['plaid', 'Plaid', '格子', null],
  ['argyle', 'Argyle', '菱格', null],
  ['dots', 'Dots', '圆点', null],
  ['heart', 'Hearts', '心形', null],
  ['star', 'Stars', '星星', 'star'],
  ['flower', 'Flowers', '花朵', 'flower'],
  ['strawberry', 'Strawberry', '草莓', 'candy'],
  ['cloud', 'Clouds', '云', null],
  ['moon', 'Moon', '月亮', 'night'],
  ['snowflake', 'Snowflake', '雪花', 'ice'],
  ['rainbow', 'Rainbow', '彩虹', 'rainbow'],
  ['paw', 'Cat Paws', '猫爪', 'pet'],
  ['colorblock', 'Two-tone', '双色拼接', null],
];

export const FASHION_PATTERNS: readonly FashionPatternSpec[] = Object.freeze(
  PATTERN_DEFS.map(([id, en, zh, tag], index) => Object.freeze({ index, id, en, zh, tag })),
);

export const FASHION_PATTERN_INDEX = {
  plain: 0, stripe_h: 1, stripe_v: 2, plaid: 3, argyle: 4, dots: 5, heart: 6, star: 7,
  flower: 8, strawberry: 9, cloud: 10, moon: 11, snowflake: 12, rainbow: 13, paw: 14, colorblock: 15,
} as const;

/** 纹样局部几何参数（版型局部 u）：24×24 单元、每 2 行错半格、条纹宽 6 u、拼接上 40% 下 60% */
export const FASHION_PATTERN_GEOMETRY = Object.freeze({
  tileWidthU: 24,
  tileHeightU: 24,
  staggerEveryRows: 2,
  staggerOffsetU: 12,
  stripeWidthU: 6,
  colorblockTopRatio: 0.4,
  colorblockBottomRatio: 0.6,
});

export interface FashionOrnamentSpec {
  readonly index: number;
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  readonly tag: FashionThemeTag | null;
}

const ORNAMENT_DEFS: readonly (readonly [string, string, string, FashionThemeTag | null])[] = [
  ['none', 'None', '无', null],
  ['bow', 'Bow', '蝴蝶结', null],
  ['buttons', 'Buttons', '纽扣', null],
  ['pocket', 'Pocket', '胸袋', null],
  ['pearls', 'Pearls', '珍珠', null],
  ['ribbon', 'Ribbon', '丝带', null],
  ['star_badge', 'Star Badge', '星章', 'star'],
  ['flower_badge', 'Flower Badge', '花章', 'flower'],
  ['strawberry_badge', 'Berry Badge', '草莓章', 'candy'],
  ['moon_badge', 'Moon Badge', '月亮章', 'night'],
  ['paw_badge', 'Paw Badge', '猫爪章', 'pet'],
  ['heart_badge', 'Heart Badge', '心章', null],
];

export const FASHION_ORNAMENTS: readonly FashionOrnamentSpec[] = Object.freeze(
  ORNAMENT_DEFS.map(([id, en, zh, tag], index) => Object.freeze({ index, id, en, zh, tag })),
);

export const FASHION_ORNAMENT_INDEX = {
  none: 0, bow: 1, buttons: 2, pocket: 3, pearls: 4, ribbon: 5,
  star_badge: 6, flower_badge: 7, strawberry_badge: 8, moon_badge: 9, paw_badge: 10, heart_badge: 11,
} as const;

export type FashionOrnamentAnchor = 'left_chest' | 'front_waist' | 'right_hip';

/** 装饰主锚点：上装/外套左胸，连衣裙前腰，裤裙右髋 */
export function fashionOrnamentAnchor(slot: FashionCutSlot): FashionOrnamentAnchor {
  if (slot === 'dress') return 'front_waist';
  if (slot === 'bottom') return 'right_hip';
  return 'left_chest';
}

/** 纽扣布局：下装腰头 1 枚，其余中缝 3 枚 */
export function fashionButtonLayout(slot: FashionCutSlot): {
  readonly anchor: 'waistband' | 'center_seam';
  readonly count: number;
} {
  return slot === 'bottom'
    ? { anchor: 'waistband', count: 1 }
    : { anchor: 'center_seam', count: 3 };
}

export interface FashionEdgeSpec {
  readonly index: number;
  readonly id: string;
  readonly en: string;
  readonly zh: string;
}

const EDGE_DEFS: readonly (readonly [string, string, string])[] = [
  ['plain', 'Flat Hem', '平边'],
  ['piping', 'Piping', '滚边'],
  ['lace', 'Lace', '蕾丝'],
  ['wave', 'Wave', '波浪'],
  ['ruffle', 'Ruffle', '褶边'],
  ['rib', 'Ribbed', '罗纹'],
];

export const FASHION_EDGES: readonly FashionEdgeSpec[] = Object.freeze(
  EDGE_DEFS.map(([id, en, zh], index) => Object.freeze({ index, id, en, zh })),
);

export const FASHION_EDGE_INDEX = { plain: 0, piping: 1, lace: 2, wave: 3, ruffle: 4, rib: 5 } as const;

/** 边缘视觉外扩上限（u），不改变人物脚点 */
export const FASHION_EDGE_MAX_EXPAND_U = 4;

export type FashionFabricTexture = 'dots' | 'twill' | 'sheen';

export interface FashionFabricSpec {
  readonly id: FashionFabricId;
  readonly en: string;
  readonly zh: string;
  readonly texture: FashionFabricTexture;
  readonly materialId: FashionMaterialId;
}

export const FASHION_FABRICS: readonly FashionFabricSpec[] = Object.freeze([
  Object.freeze({ id: 'cotton' as const, en: 'Cotton', zh: '棉', texture: 'dots' as const, materialId: 'fabric_cotton' as const }),
  Object.freeze({ id: 'denim' as const, en: 'Denim', zh: '牛仔', texture: 'twill' as const, materialId: 'fabric_denim' as const }),
  Object.freeze({ id: 'satin' as const, en: 'Satin', zh: '缎面', texture: 'sheen' as const, materialId: 'fabric_satin' as const }),
]);

export const FASHION_FABRIC_SPECS: Readonly<Record<FashionFabricId, FashionFabricSpec>> = Object.freeze({
  cotton: FASHION_FABRICS[0],
  denim: FASHION_FABRICS[1],
  satin: FASHION_FABRICS[2],
});

export function fabricMaterialId(fabric: FashionFabricId): FashionMaterialId {
  return FASHION_FABRIC_SPECS[fabric].materialId;
}

// ───────────────────── 默认值、禁配矩阵与合法性校验 ─────────────────────

export const DEFAULT_FASHION_DESIGN: FashionDesign = Object.freeze({
  cutId: 'D01',
  fabric: 'cotton',
  colorIndex: 0,
  pattern: 0,
  ornament: 0,
  edge: 0,
});

export function defaultFashionDesign(): FashionDesign {
  return { ...DEFAULT_FASHION_DESIGN };
}

export function isFashionMaterialId(value: unknown): value is FashionMaterialId {
  return typeof value === 'string' && (FASHION_MATERIAL_IDS as readonly string[]).includes(value);
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function isFashionFabricAllowed(cutId: FashionCutId, fabric: FashionFabricId): boolean {
  const cut = FASHION_CUTS[cutId];
  if (!cut) return false;
  return !cut.forbiddenFabrics.includes(fabric);
}

export function isFashionEdgeAllowed(cutId: FashionCutId, edge: number): boolean {
  const cut = FASHION_CUTS[cutId];
  if (!cut || !isIntInRange(edge, 0, FASHION_EDGES.length - 1)) return false;
  // 裤子禁蕾丝（2）及褶边（4）；外套禁褶边（4）
  if (cut.isPants && (edge === FASHION_EDGE_INDEX.lace || edge === FASHION_EDGE_INDEX.ruffle)) return false;
  if (cut.slot === 'outerwear' && edge === FASHION_EDGE_INDEX.ruffle) return false;
  return true;
}

/** 禁配原因（供样布禁用态展示具体原因，不静默改款）；合法时返回 null */
export function fashionRestrictionOf(
  design: Pick<FashionDesign, 'cutId' | 'fabric' | 'edge'>,
): { kind: 'fabric' | 'edge'; reasonEn: string; reasonZh: string } | null {
  if (!isFashionCutId(design.cutId)) return null;
  const cut = FASHION_CUTS[design.cutId];
  if (isFashionFabricId(design.fabric) && !isFashionFabricAllowed(design.cutId, design.fabric)) {
    const fab = FASHION_FABRIC_SPECS[design.fabric];
    return {
      kind: 'fabric',
      reasonEn: `${cut.en} cannot be made in ${fab.en}.`,
      reasonZh: `${cut.zh}不能用${fab.zh}面料制作哦。`,
    };
  }
  if (!isFashionEdgeAllowed(design.cutId, design.edge)) {
    const edgeSpec = FASHION_EDGES[design.edge];
    return {
      kind: 'edge',
      reasonEn: cut.isPants
        ? `Pants cannot have a ${edgeSpec.en.toLowerCase()} edge.`
        : `Jackets cannot have a ${edgeSpec.en.toLowerCase()} edge.`,
      reasonZh: cut.isPants
        ? `裤子不能搭配${edgeSpec.zh}边哦。`
        : `外套不能搭配${edgeSpec.zh}边哦。`,
    };
  }
  return null;
}

export function isFashionCombinationAllowed(design: {
  cutId: FashionCutId;
  fabric: FashionFabricId;
  edge: number;
}): boolean {
  return isFashionFabricAllowed(design.cutId, design.fabric) && isFashionEdgeAllowed(design.cutId, design.edge);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((k) => Object.hasOwn(value, k));
}

const DESIGN_KEYS = ['cutId', 'fabric', 'colorIndex', 'pattern', 'ornament', 'edge'] as const;

/** 严格设计白名单：仅 6 个字段、枚举整数不越界，且满足全部面料/边缘禁配规则 */
export function isFashionDesign(value: unknown): value is FashionDesign {
  if (!isPlainRecord(value) || !hasExactKeys(value, DESIGN_KEYS)) return false;
  if (!isFashionCutId(value.cutId) || !isFashionFabricId(value.fabric)) return false;
  if (!isIntInRange(value.colorIndex, 0, FASHION_COLORS.length - 1)) return false;
  if (!isIntInRange(value.pattern, 0, FASHION_PATTERNS.length - 1)) return false;
  if (!isIntInRange(value.ornament, 0, FASHION_ORNAMENTS.length - 1)) return false;
  if (!isIntInRange(value.edge, 0, FASHION_EDGES.length - 1)) return false;
  return isFashionCombinationAllowed({
    cutId: value.cutId,
    fabric: value.fabric,
    edge: value.edge,
  });
}

/** 从作品记录提取平铺的 6 项设计参数（返回全新纯对象，剔除版本/归属等字段） */
export function designOf(source: FashionDesign): FashionDesign {
  return {
    cutId: source.cutId,
    fabric: source.fabric,
    colorIndex: source.colorIndex,
    pattern: source.pattern,
    ornament: source.ornament,
    edge: source.edge,
  };
}

/** 单件主题标签（单件内去重，直接对接 fashionMatch / 周主题标签池） */
export function fashionTags(design: FashionDesign): string[] {
  const tags: (string | null)[] = [
    FASHION_COLOR_TAGS[design.colorIndex] ?? null,
    FASHION_PATTERNS[design.pattern]?.tag ?? null,
    FASHION_ORNAMENTS[design.ornament]?.tag ?? null,
  ];
  if (design.cutId === 'B03' || design.cutId === 'T01') tags.push('sport');
  if (design.cutId === 'T02' && design.fabric === 'cotton') tags.push('pajama');
  if (FASHION_CUTS[design.cutId].slot === 'dress') tags.push('ball');
  return [...new Set(tags.filter((t): t is string => typeof t === 'string' && t.length > 0))];
}

// ───────────────────── 吊牌 / 样衣到版型的匹配（无鞋包纸样，相近版型明示） ─────────────────────

export interface FashionCutMatchInput {
  readonly slot?: string | null;
  readonly none?: boolean;
  readonly geometryId?: string | null;
  readonly sleeve?: string | null;
  readonly neck?: string | null;
  readonly skirt?: string | null;
  readonly skirtLen?: string | null;
  readonly legs?: string | null;
  readonly fit?: string | null;
  readonly closure?: string | null;
}

export interface FashionCutMatch {
  readonly cut: FashionCutDef;
  /** true = 没有完全对应轮廓，显示最接近的同槽版型（Similar cut / 相近版型） */
  readonly similar: boolean;
}

function sleeveMatchesGroup(cutSleeve: FashionCutDef['sleeve'], actual: string | null | undefined): boolean {
  if (!actual) return false;
  if (cutSleeve === 'none') return actual === 'none';
  if (cutSleeve === 'short') {
    return actual === 'short' || actual === 'short_cuffed' || actual === 'cap' || actual === 'puff'
      || actual === 'petal' || actual === 'raglan_short';
  }
  return actual === 'long' || actual === 'long_cuffed' || actual === 'long_ribbed' || actual === 'puff_long'
    || actual === 'raglan_long' || actual.startsWith('outer');
}

function scoreCutAgainstItem(cut: FashionCutDef, item: FashionCutMatchInput): number {
  if (item.geometryId === cut.geometryId || item.geometryId === cut.baseGeometryId) return 10_000;
  let score = 0;
  let checks = 0;
  let exactChecks = 0;
  const test = (weight: number, ok: boolean) => {
    checks += 1;
    if (ok) {
      score += weight;
      exactChecks += 1;
    }
  };

  if (cut.slot === 'dress') {
    test(40, sleeveMatchesGroup(cut.sleeve, item.sleeve));
    test(60, cut.skirt === item.skirt);
    test(30, cut.skirtLength === item.skirtLen);
  } else if (cut.slot === 'top') {
    test(50, sleeveMatchesGroup(cut.sleeve, item.sleeve));
    test(30, (item.neck === 'crew' || item.neck === 'round') && cut.neckline === 'crew');
  } else if (cut.slot === 'bottom') {
    if (cut.id === 'B01') {
      test(60, item.legs === 'skirt' || (!item.legs && cut.skirt === item.skirt));
      test(30, cut.skirt === item.skirt);
      test(20, cut.skirtLength === item.skirtLen);
    } else if (cut.id === 'B02') {
      test(80, item.legs === 'shorts' || item.legs === 'long_shorts');
    } else {
      test(60, item.legs === 'pants');
      test(40, cut.fit === item.fit);
    }
  } else {
    test(40, sleeveMatchesGroup(cut.sleeve, item.sleeve));
    if (cut.closure === 'open') {
      test(70, item.closure === 'open_buttons' || item.closure === 'buttons' || item.closure === 'none');
    } else {
      test(70, item.closure === 'zip');
    }
  }
  // 全部关键几何维度一致视为精确匹配；任一缺字段但其余全中时也按最高分但标记 similar 之外精确度
  return exactChecks === checks ? score + 1_000 : score;
}

/**
 * 按槽位与轮廓匹配纸样版型：
 * - 非 dress/top/bottom/outerwear 槽位或空槽（鞋、包、袜、配饰等）返回 null（无鞋包纸样）；
 * - 几何要求全部命中返回 similar=false；否则返回同槽得分最高的版型并标记 similar=true。
 */
export function matchFashionCutForItem(item: FashionCutMatchInput): FashionCutMatch | null {
  if (!item || item.none === true) return null;
  const slot = item.slot;
  if (slot !== 'dress' && slot !== 'top' && slot !== 'bottom' && slot !== 'outerwear') return null;
  if (item.geometryId?.startsWith('pattern_')) {
    const direct = item.geometryId.slice('pattern_'.length);
    if (isFashionCutId(direct) && FASHION_CUTS[direct].slot === slot) {
      return { cut: FASHION_CUTS[direct], similar: false };
    }
  }
  const candidates = FASHION_CUT_LIST.filter((c) => c.slot === slot);
  let best = candidates[0];
  let bestScore = -1;
  for (const c of candidates) {
    const s = scoreCutAgainstItem(c, item);
    if (s > bestScore) {
      bestScore = s;
      best = c;
    }
  }
  const similar = bestScore < 1_000;
  return { cut: best, similar };
}

// ───────────────────── 材料单价、GM 覆盖与耗材公式 ─────────────────────

export const FASHION_MATERIAL_PRICES: Readonly<Record<FashionMaterialId, number>> = Object.freeze({
  fabric_cotton: 2,
  fabric_denim: 3,
  fabric_satin: 4,
  thread_card: 1,
  trim_pack: 2,
  wrap_sheet: 1,
});

/** GM 材料单价约束：整数 1…10 */
export const FASHION_MATERIAL_PRICE_MIN = 1;
export const FASHION_MATERIAL_PRICE_MAX = 10;

export type FashionMaterialPriceOverrides = Partial<Record<FashionMaterialId, unknown>>;

export function isFashionMaterialPrice(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= FASHION_MATERIAL_PRICE_MIN
    && value <= FASHION_MATERIAL_PRICE_MAX;
}

/** 有效单价 = GM 合法覆盖值（整数 1..10）优先，否则共享目录默认价；只读固定 6 个 key，不受原型键干扰 */
export function fashionMaterialPrice(
  id: FashionMaterialId,
  overrides?: FashionMaterialPriceOverrides | null,
): number {
  if (!isFashionMaterialId(id)) return 0;
  const custom = overrides && Object.hasOwn(overrides, id) ? overrides[id] : undefined;
  return isFashionMaterialPrice(custom) ? custom : FASHION_MATERIAL_PRICES[id];
}

export function effectiveFashionMaterialPrices(
  overrides?: FashionMaterialPriceOverrides | null,
): Record<FashionMaterialId, number> {
  const out = {} as Record<FashionMaterialId, number>;
  for (const id of FASHION_MATERIAL_IDS) out[id] = fashionMaterialPrice(id, overrides);
  return out;
}

/**
 * 单件耗材（权威公式）：
 * - 版型对应面料布片 × cut.fabricUnits；
 * - 线板 thread_card × 1；
 * - pattern≠0 或 ornament≠0 或 edge≠0 时装饰包 trim_pack × 1；
 * - wrap=true（自用礼物包装）时花纸 wrap_sheet × 1，免费纸袋不加。
 * 注意：枚举值非法（NaN / 越界 / 未知 ID）直接抛错，绝不产出 NaN 或负数量需求；
 * 面料/边缘禁配由 isFashionDesign 在交易提交前把关，本函数仅按参数计算物料账，方便预览与报价。
 */
export function fashionRequirements(
  design: FashionDesign,
  wrap = false,
): Partial<Record<FashionMaterialId, number>> {
  if (!design || typeof design !== 'object' || !isFashionCutId(design.cutId) || !isFashionFabricId(design.fabric)) {
    throw new RangeError('Invalid fashion cut or fabric');
  }
  if (!isIntInRange(design.colorIndex, 0, FASHION_COLORS.length - 1)
      || !isIntInRange(design.pattern, 0, FASHION_PATTERNS.length - 1)
      || !isIntInRange(design.ornament, 0, FASHION_ORNAMENTS.length - 1)
      || !isIntInRange(design.edge, 0, FASHION_EDGES.length - 1)) {
    throw new RangeError('Fashion design index out of range');
  }
  const cut = FASHION_CUTS[design.cutId];
  const req: Partial<Record<FashionMaterialId, number>> = {
    [fabricMaterialId(design.fabric)]: cut.fabricUnits,
    thread_card: 1,
  };
  if (design.pattern !== 0 || design.ornament !== 0 || design.edge !== 0) {
    req.trim_pack = 1;
  }
  if (wrap) {
    req.wrap_sheet = 1;
  }
  return req;
}

export function fashionRequirementsCost(
  requirements: Partial<Record<FashionMaterialId, number>>,
  overrides?: FashionMaterialPriceOverrides | null,
): number {
  let total = 0;
  for (const id of FASHION_MATERIAL_IDS) {
    const qty = requirements[id];
    if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0) continue;
    if (!Number.isInteger(qty)) throw new RangeError(`Invalid material quantity for ${id}`);
    total += qty * fashionMaterialPrice(id, overrides);
  }
  return total;
}

export function fashionMaterialCost(
  design: FashionDesign,
  wrap = false,
  overrides?: FashionMaterialPriceOverrides | null,
): number {
  return fashionRequirementsCost(fashionRequirements(design, wrap), overrides);
}

// ───────────────────── 宠物余料变体（每份作品限用一次） ─────────────────────

export interface FashionPetVariantSpec {
  readonly id: FashionPetVariant;
  readonly petKind: FashionPetKind;
  readonly anchor: 'neck' | 'head' | 'ear';
  readonly en: string;
  readonly zh: string;
  readonly assetId: string;
}

export const FASHION_PET_VARIANT_SPECS: Readonly<Record<FashionPetVariant, FashionPetVariantSpec>> = Object.freeze({
  cat_bow: Object.freeze({ id: 'cat_bow', petKind: 'cat', anchor: 'neck', en: 'Cat bow', zh: '猫咪领结', assetId: 'fashion.cat_bow' }),
  dog_scarf: Object.freeze({ id: 'dog_scarf', petKind: 'dog', anchor: 'neck', en: 'Dog scarf', zh: '狗狗围巾', assetId: 'fashion.dog_scarf' }),
  duck_hat: Object.freeze({ id: 'duck_hat', petKind: 'duck', anchor: 'head', en: 'Duck hat', zh: '鸭子小帽', assetId: 'fashion.duck_hat' }),
  bunny_ribbon: Object.freeze({ id: 'bunny_ribbon', petKind: 'rabbit', anchor: 'ear', en: 'Bunny ribbon', zh: '兔兔耳饰', assetId: 'fashion.bunny_ribbon' }),
});

export const FASHION_PET_VARIANT_FOR_KIND: Readonly<Record<FashionPetKind, FashionPetVariant>> = Object.freeze({
  cat: 'cat_bow',
  dog: 'dog_scarf',
  duck: 'duck_hat',
  rabbit: 'bunny_ribbon',
});

export function isFashionPetKind(value: unknown): value is FashionPetKind {
  return typeof value === 'string' && (FASHION_PET_KINDS as readonly string[]).includes(value);
}

export function isFashionPetVariant(value: unknown): value is FashionPetVariant {
  return typeof value === 'string' && Object.hasOwn(FASHION_PET_VARIANT_SPECS, value);
}

export function petVariantForKind(kind: FashionPetKind): FashionPetVariant {
  return FASHION_PET_VARIANT_FOR_KIND[kind];
}

// ───────────────────── FashionPiece 权威记录与稳定引用 ─────────────────────

export interface FashionPiece extends FashionDesign {
  readonly version: 1;
  readonly pieceId: string;
  readonly ownerId: string;
  readonly createdAt: number;
  readonly operationId: string;
  readonly remnantStatus: FashionRemnantStatus;
  readonly petVariant: FashionPetVariant | null;
}

export const MAX_FASHION_PIECES = 120;
export const FASHION_PIECE_PAGE_SIZE = 12;
export const FASHION_WINDOW_SLOTS = 3;

export const FASHION_PIECE_REF_PREFIX = 'fashion_';
export const FASHION_PET_REF_PREFIX = 'fashion_pet_';

const PIECE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OPERATION_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;

export function isFashionPieceId(value: unknown): value is string {
  // 保留 pet_ 前缀给宠物配饰引用命名空间，保证 garment ref 与 pet ref 永不碰撞
  return typeof value === 'string' && PIECE_ID_RE.test(value) && !value.startsWith('pet_');
}

export function isFashionOperationId(value: unknown): value is string {
  return typeof value === 'string' && OPERATION_ID_RE.test(value);
}

const PIECE_KEYS = [
  'version', 'pieceId', 'ownerId', 'cutId', 'fabric', 'colorIndex', 'pattern', 'ornament', 'edge',
  'createdAt', 'operationId', 'remnantStatus', 'petVariant',
] as const;

/** 严格 FashionPiece 白名单校验；传入 expectedOwnerId 时同时校验角色归属 */
export function isFashionPiece(value: unknown, expectedOwnerId?: string): value is FashionPiece {
  if (!isPlainRecord(value) || !hasExactKeys(value, PIECE_KEYS)) return false;
  if (value.version !== 1) return false;
  if (!isFashionPieceId(value.pieceId)) return false;
  if (typeof value.ownerId !== 'string' || !value.ownerId || value.ownerId.length > 80) return false;
  if (expectedOwnerId !== undefined && value.ownerId !== expectedOwnerId) return false;
  if (!isFashionDesign(designOf(value as unknown as FashionDesign))) return false;
  if (!isIntInRange(value.createdAt, 0, Number.MAX_SAFE_INTEGER)) return false;
  if (!isFashionOperationId(value.operationId)) return false;
  if (value.remnantStatus !== 'unused' && value.remnantStatus !== 'used') return false;
  if (value.petVariant !== null && !isFashionPetVariant(value.petVariant)) return false;
  // 余料未用时不得有宠物变体；余料已用时必须已派生对应宠物变体（同事务原子写入）
  return (value.remnantStatus === 'unused') === (value.petVariant === null);
}

/** 成衣实例稳定引用：`fashion_<pieceId>`（不写进全局静态商品表） */
export function pieceReference(pieceId: string): string {
  return `${FASHION_PIECE_REF_PREFIX}${pieceId}`;
}

/** 需求指定的引用别名，等价 pieceReference */
export function fashionPieceId(pieceId: string): string {
  return pieceReference(pieceId);
}

/** 余料派生宠物配饰持有引用：`fashion_pet_<pieceId>` */
export function accessoryReference(pieceId: string): string {
  return `${FASHION_PET_REF_PREFIX}${pieceId}`;
}

/** 判断是否为作品实例引用命名空间（静态商品 ID 一律禁止此前缀） */
export function isFashionInstanceReference(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(FASHION_PIECE_REF_PREFIX);
}

/** 解析成衣引用；非 fashion_ 前缀、或混入 fashion_pet_ 命名空间均返回 null */
export function parseFashionPieceReference(ref: unknown): string | null {
  if (typeof ref !== 'string' || !ref.startsWith(FASHION_PIECE_REF_PREFIX)) return null;
  if (ref.startsWith(FASHION_PET_REF_PREFIX)) return null;
  const id = ref.slice(FASHION_PIECE_REF_PREFIX.length);
  return isFashionPieceId(id) ? id : null;
}

export function parseFashionAccessoryReference(ref: unknown): string | null {
  if (typeof ref !== 'string' || !ref.startsWith(FASHION_PET_REF_PREFIX)) return null;
  const id = ref.slice(FASHION_PET_REF_PREFIX.length);
  return isFashionPieceId(id) ? id : null;
}

export type ResolvedFashionReference =
  | { readonly kind: 'garment'; readonly piece: FashionPiece }
  | { readonly kind: 'petAccessory'; readonly piece: FashionPiece; readonly variant: FashionPetVariant };

/**
 * 解析作品引用为可穿实例展示数据：
 * - 强制校验引用前缀、作品白名单与 version=1；
 * - 强制校验归属 ownerId（跨角色引用拒绝）；
 * - 指定 expected.slot 时校验槽位（成衣按 cut.slot，宠物配饰为 'petAcc'，不可混穿）；
 * - 宠物配饰要求余料已转为对应 petVariant，且真实存在未过期余料权益状态。
 */
export function resolveFashionReference(
  ref: unknown,
  pieces: readonly FashionPiece[],
  expected: { readonly ownerId: string; readonly slot?: string },
): ResolvedFashionReference | null {
  if (!expected || typeof expected.ownerId !== 'string' || !expected.ownerId || !Array.isArray(pieces)) return null;
  const garmentId = parseFashionPieceReference(ref);
  if (garmentId !== null) {
    if (expected.slot !== undefined && expected.slot === 'petAcc') return null;
    const piece = pieces.find((p) => p && p.pieceId === garmentId);
    if (!piece || !isFashionPiece(piece, expected.ownerId)) return null;
    const slot = FASHION_CUTS[piece.cutId].slot;
    if (expected.slot !== undefined && expected.slot !== slot) return null;
    return { kind: 'garment', piece };
  }
  const accessoryId = parseFashionAccessoryReference(ref);
  if (accessoryId !== null) {
    if (expected.slot !== undefined && expected.slot !== 'petAcc') return null;
    const piece = pieces.find((p) => p && p.pieceId === accessoryId);
    if (!piece || !isFashionPiece(piece, expected.ownerId)) return null;
    if (piece.remnantStatus !== 'used' || !piece.petVariant) return null;
    return { kind: 'petAccessory', piece, variant: piece.petVariant };
  }
  return null;
}

// ───────────────────── 容量、分页与个人橱窗规则 ─────────────────────

function comparePieceNewestFirst(a: FashionPiece, b: FashionPiece): number {
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  return a.pieceId < b.pieceId ? -1 : a.pieceId > b.pieceId ? 1 : 0;
}

/** 第 121 件在扣料前拒绝（返回 false 时不得扣材料） */
export function canAddFashionPiece(currentCount: number): boolean {
  return typeof currentCount === 'number' && Number.isInteger(currentCount)
    && currentCount >= 0 && currentCount < MAX_FASHION_PIECES;
}

/** 指定角色的合法作品列表：先新后旧，同时间按 ID 字典序升序，最多 120 件 */
export function sortedFashionPieces(pieces: readonly FashionPiece[], ownerId: string): FashionPiece[] {
  if (!Array.isArray(pieces) || typeof ownerId !== 'string' || !ownerId) return [];
  return pieces
    .filter((p) => isFashionPiece(p, ownerId))
    .sort(comparePieceNewestFirst)
    .slice(0, MAX_FASHION_PIECES);
}

/** 分页（每页 12 件，pageIndex 从 0 开始，自动夹在合法范围内） */
export function fashionPiecesPage(
  pieces: readonly FashionPiece[],
  ownerId: string,
  pageIndex = 0,
): FashionPiece[] {
  const all = sortedFashionPieces(pieces, ownerId);
  const pageCount = Math.max(1, Math.ceil(all.length / FASHION_PIECE_PAGE_SIZE));
  const rawPage = typeof pageIndex === 'number' && Number.isFinite(pageIndex) ? Math.trunc(pageIndex) : 0;
  const page = Math.max(0, Math.min(pageCount - 1, rawPage));
  return all.slice(page * FASHION_PIECE_PAGE_SIZE, (page + 1) * FASHION_PIECE_PAGE_SIZE);
}

/**
 * 个人橱窗 3 格引用清洗：只保留本人合法成衣引用（宠物配饰或他人作品不能挂上橱窗）；
 * 三格全为 null 时由场景使用店铺合法样装。
 */
export function validFashionWindowSlots(
  refs: readonly unknown[],
  pieces: readonly FashionPiece[],
  ownerId: string,
): (string | null)[] {
  const out: (string | null)[] = [null, null, null];
  if (!Array.isArray(refs)) return out;
  for (let i = 0; i < FASHION_WINDOW_SLOTS; i++) {
    const id = parseFashionPieceReference(refs[i]);
    if (id === null) continue;
    const piece = pieces.find((p) => p && p.pieceId === id);
    if (piece && isFashionPiece(piece, ownerId)) out[i] = pieceReference(id);
  }
  return out;
}
