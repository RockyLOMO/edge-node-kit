/**
 * 55 号 §4：16 槽分层服饰渲染器（骨架绑定版）。
 *
 * 衣服从骨骼节点走，不往人物身上盖一张站姿静态图：
 * - 袖片 = 手臂两段（肩→肘、肘→腕）上的「描边子段」，和皮肤手臂用同一组关节坐标，
 *   由 ActorGaitRig 每帧同步更新（屈肘时前臂袖片跟着前臂走）；
 * - 裤管 = 大腿 / 小腿骨骼节点里的同形裤筒（和袜筒、靴筒同一个机制），另有一片骨盆部的腰臀片盖住裤腰；
 * - 躯干、裙摆、外套衣身才是不随关节旋转的静态片（躯干本身不绕关节转）。
 *
 * 款式来自 clothingArt.ts 的特征表（146 款基础设计）；这里负责把一件衣服拆成上面这几类部件、定颜色，
 * 以及「这一件由哪些层组成」（连体自带内搭、外套盖住内层袖子、斗篷不占手臂）。
 *
 * 两条防穿模规则：
 * 1. 穿长袖外套时默认隐藏内层上衣袖片（外套袖片更宽，本来就盖住内层）；
 * 2. 长裤带显式 tuckInBoot：束脚 / 直筒 / 打底裤塞进靴筒（靴筒画在裤脚之上），阔腿裤盖在靴筒外。
 */
import {
  isEmptySlotId,
  resolveVisibleOutfit,
  shouldHideInnerSleeves,
  shouldTuckInBoot,
  type ClothingCoverage,
  type ClothingSlot,
  type GarmentKind,
  type ShoeCut,
  type SockHeight,
} from '../../../../shared/actor/clothing';
import type { ItemDef, Look } from '../../core/types';
import {
  GARMENT_DESIGNS,
  GOLD,
  SHOE_DESIGNS,
  SOCK_DESIGNS,
  WHITE,
  capeArt,
  cutGeometry,
  fabricPaint,
  fashionOrnament,
  garmentDesignOf,
  garmentInk,
  headwearArt,
  mixGarmentHex,
  raisedHood,
  skirtArt,
  strapsBibArt,
  torsoArt,
  type GarmentColors,
  type GarmentDesignEntry,
  type GarmentView,
} from './clothingArt';

export type { GarmentView } from './clothingArt';
// 55 号 §5.15 的 12 套配色：定义在 clothingPalettes.ts（纯数据），目录生成器在 Node 里读的是同一份
export { CLOTHING_PALETTE_IDS, CLOTHING_PALETTES, type ClothingPalette } from './clothingPalettes';
import { CLOTHING_PALETTES, splitPaletteSuffix, type ClothingPalette } from './clothingPalettes';

export interface GarmentItemHint {
  readonly fashionDesign?: ItemDef['fashionDesign'];
  readonly slot?: ClothingSlot;
  readonly garmentKind?: GarmentKind;
  readonly geometryId?: string;
  readonly paletteId?: string;
  readonly color?: string;
  readonly accent?: string;
  readonly shade?: string;
  readonly trim?: string;
  readonly sleeveLength?: 'none' | 'short' | 'mid' | 'long';
  readonly coverage?: ClothingCoverage;
  readonly tuckInBoot?: boolean;
  readonly footwearCut?: ShoeCut;
  readonly sockHeight?: SockHeight;
}

export interface GarmentSpec {
  readonly id: string;
  readonly slot: ClothingSlot;
  readonly garmentKind: GarmentKind;
  readonly geometryId: string;
  readonly primary: string;
  readonly accent: string;
  readonly shade: string;
  readonly trim: string;
  readonly paletteId?: ClothingPalette['id'];
  readonly sleeveLength: 'none' | 'short' | 'mid' | 'long';
  readonly coverage?: ClothingCoverage;
  readonly tuckInBoot?: boolean;
  readonly footwearCut?: ShoeCut;
  readonly sockHeight?: SockHeight;
  /** 款式特征（衣装；鞋袜的特征由 footwearCut / sockHeight 带给手脚渲染器） */
  readonly design?: GarmentDesignEntry;
}

/** 配色号（P03）→ 配色；认不出来的配色号一律按首配色 P01（颜色只来自配色表，不按 ID 哈希另挑一套） */
export function resolveClothingPalette(paletteIdOrKey?: string | null): ClothingPalette {
  if (typeof paletteIdOrKey === 'string') {
    const upper = paletteIdOrKey.trim().toUpperCase() as ClothingPalette['id'];
    if (upper in CLOTHING_PALETTES) return CLOTHING_PALETTES[upper];
  }
  return CLOTHING_PALETTES.P01;
}

function inferSlotFromId(id: string): ClothingSlot {
  const lower = id.toLowerCase();
  if (lower.startsWith('top_')) return 'top';
  if (lower.startsWith('bottom_') || lower.startsWith('pants_') || lower.startsWith('skirt_') || lower.startsWith('shorts_')) return 'bottom';
  if (lower.startsWith('outerwear_') || lower.startsWith('coat_') || lower.startsWith('jacket_') || lower.startsWith('cape_')) return 'outerwear';
  if (lower.startsWith('shoes_') || lower.startsWith('boot_')) return 'shoes';
  if (lower.startsWith('socks_') || lower.startsWith('tights_')) return 'socks';
  if (lower.startsWith('gloves_')) return 'gloves';
  if (lower.startsWith('crown_') || lower.startsWith('hat_')) return 'crown';
  if (lower.startsWith('bag_')) return 'bag';
  if (lower.startsWith('wings_')) return 'wings';
  if (lower.startsWith('wand_') || lower.startsWith('handheld_')) return 'wand';
  if (lower.startsWith('hair_')) return 'hairStyle';
  if (lower.startsWith('hairc_')) return 'hairColor';
  return 'dress';
}

/** 走衣装渲染器的四个槽 */
const GARMENT_SLOTS: readonly ClothingSlot[] = ['dress', 'top', 'bottom', 'outerwear'];

/**
 * 这个 ID 是不是款式表里的衣装（含配色变体）。
 * 只有这些走 55 号的分层服饰渲染；旧连衣裙（dress_pink 等）和 shirt_blue 有自己的原画法，外套照常叠在它们外面。
 */
export function isDesignGarment(id: string | null | undefined): boolean {
  return Boolean(id) && !isEmptySlotId(id) && Boolean(BASE_GARMENT_SPECS[splitPaletteSuffix(id!).baseId]);
}

const coverageOf = (d: GarmentDesignEntry): ClothingCoverage => ({
  torso: d.slot !== 'bottom',
  upperArms: d.sleeveLength !== 'none',
  forearms: d.sleeveLength === 'long',
  hips: true,
  thighs: d.legs !== 'none',
  calves: d.legs === 'pants',
  sleeveLength: d.sleeveLength,
  ...(d.hidesInnerSleeves ? { hidesInnerSleeves: true } : {}),
});

function specOfDesign(d: GarmentDesignEntry, id: string, palette: ClothingPalette): GarmentSpec {
  return {
    id,
    slot: d.slot,
    garmentKind: d.garmentKind,
    geometryId: d.geometryId,
    paletteId: palette.id,
    primary: palette.primary,
    accent: palette.accent,
    shade: palette.shade,
    trim: palette.trim,
    sleeveLength: d.sleeveLength,
    coverage: coverageOf(d),
    tuckInBoot: d.legs === 'pants' ? d.tuckInBoot : undefined,
    design: d,
  };
}

// Empty slots use the same garment geometry and rig as catalog clothing.
const BASE_TANK: GarmentDesignEntry = {
  ...garmentDesignOf('top_plain_star')!, geometryId: 'base-tank', print: 'none', sleeve: 'none', sleeveLength: 'none', hemY: 273,
};
const BASE_SHORTS: GarmentDesignEntry = {
  ...garmentDesignOf('bottom_sport_shorts')!, geometryId: 'base-shorts', legPattern: 'none', hip: 'none', legs: 'shorts',
};
const BASE_COLORS = { primary: WHITE, accent: '#E0F2FE', shade: '#BDCEE7', trim: '#DCE8FC' };

/**
 * 全部基础设计的首配色（P01）描述符，键 = 首配色物品 ID：78 款衣装 + 14 款鞋 + 6 款袜。
 * 发型、头饰、手持物不走这个渲染器（分别在头发、头饰、持物美术里），不在这里。
 */
export const BASE_GARMENT_SPECS: Readonly<Record<string, GarmentSpec>> = {
  ...Object.fromEntries(GARMENT_DESIGNS.map((d) => [d.geometryId, specOfDesign(d, d.geometryId, CLOTHING_PALETTES.P01)])),
  ...Object.fromEntries(
    SHOE_DESIGNS.map((s) => [
      s.geometryId,
      {
        id: s.geometryId, slot: 'shoes', garmentKind: 'shoes', geometryId: s.geometryId, paletteId: 'P01',
        primary: CLOTHING_PALETTES.P01.primary, accent: CLOTHING_PALETTES.P01.accent, shade: CLOTHING_PALETTES.P01.shade, trim: CLOTHING_PALETTES.P01.trim,
        sleeveLength: 'none', coverage: { feet: true }, footwearCut: s.cut,
      } satisfies GarmentSpec,
    ]),
  ),
  ...Object.fromEntries(
    SOCK_DESIGNS.map((s) => [
      s.geometryId,
      {
        id: s.geometryId, slot: 'socks', garmentKind: 'socks', geometryId: s.geometryId, paletteId: 'P01',
        primary: CLOTHING_PALETTES.P01.primary, accent: CLOTHING_PALETTES.P01.accent, shade: CLOTHING_PALETTES.P01.shade, trim: CLOTHING_PALETTES.P01.trim,
        sleeveLength: 'none',
        coverage: { calves: s.height !== 'no_show', feet: true, ...(s.height === 'tights' || s.height === 'over_knee' ? { thighs: true } : {}) },
        sockHeight: s.height,
      } satisfies GarmentSpec,
    ]),
  ),
};

/** 55 号 §5.16 先行 12 款样板：11 款服饰（走 GarmentSpec）+ 第 12 款实体手持物 toy_rocket（handheld_toy_rocket，走持物通道） */
export const TWELVE_SAMPLE_IDS = [
  'dress_galaxy_ball', 'bottom_academy_pleats', 'top_plain_star', 'top_hoodie_star', 'outerwear_denim',
  'bottom_sport_shorts', 'bottom_jeans_straight', 'dress_overalls_denim', 'shoes_high_canvas',
  'socks_knee_ribbon', 'socks_tights_cloud', 'handheld_toy_rocket',
] as const;

export function getGarmentSpec(id: string | null | undefined, itemHint?: GarmentItemHint): GarmentSpec | undefined {
  if (!id || isEmptySlotId(id)) return undefined;
  if (itemHint?.fashionDesign) {
    const d = cutGeometry(itemHint.fashionDesign);
    if (itemHint.slot !== d.slot) return;
    const base = specOfDesign(d, id, CLOTHING_PALETTES.P01);
    return { ...base, primary: itemHint.color ?? base.primary, shade: itemHint.shade ?? base.shade, accent: itemHint.accent ?? base.accent, trim: '#fff5de' };
  }
  // 目录项 ID 带配色后缀（_p03）时颜色来自那一套配色；款式表里的基础款不带后缀就是首配色 P01（目录里的首配色物品用的就是不带后缀的 ID）
  const { baseId, paletteId } = splitPaletteSuffix(id);
  const base = BASE_GARMENT_SPECS[baseId];
  const palette = resolveClothingPalette(itemHint?.paletteId ?? paletteId);
  if (base) {
    return {
      ...base,
      id,
      paletteId: palette.id,
      primary: itemHint?.color ?? palette.primary,
      accent: itemHint?.accent ?? palette.accent,
      shade: itemHint?.shade ?? palette.shade,
      trim: itemHint?.trim ?? palette.trim,
      coverage: itemHint?.coverage ?? base.coverage,
      tuckInBoot: itemHint?.tuckInBoot ?? base.tuckInBoot,
      footwearCut: itemHint?.footwearCut ?? base.footwearCut,
      sockHeight: itemHint?.sockHeight ?? base.sockHeight,
    };
  }
  // 不在特征表里的物品（旧连衣裙、旧鞋旧袜）：只带目录给的属性，不猜款式——旧连衣裙有原来的画法，由 character.ts 照旧画
  const slot = itemHint?.slot ?? inferSlotFromId(baseId);
  const geometryId = itemHint?.geometryId || baseId;
  const design = GARMENT_SLOTS.includes(slot) ? garmentDesignOf(geometryId) ?? garmentDesignOf(baseId) : undefined;
  const sleeveLength = itemHint?.sleeveLength ?? itemHint?.coverage?.sleeveLength ?? design?.sleeveLength ?? 'none';
  const tuckInBoot = typeof itemHint?.tuckInBoot === 'boolean' ? itemHint.tuckInBoot : design ? design.tuckInBoot : !geometryId.toLowerCase().includes('wide_leg');
  return {
    id, slot, garmentKind: design?.garmentKind ?? itemHint?.garmentKind ?? (slot as GarmentKind), geometryId,
    paletteId: palette.id,
    primary: itemHint?.color ?? palette.primary, accent: itemHint?.accent ?? palette.accent, shade: itemHint?.shade ?? palette.shade, trim: itemHint?.trim ?? palette.trim,
    sleeveLength,
    coverage: itemHint?.coverage ?? (design ? coverageOf(design) : undefined),
    tuckInBoot: slot === 'bottom' || slot === 'dress' ? tuckInBoot : undefined,
    footwearCut: itemHint?.footwearCut ?? (slot === 'shoes' ? (geometryId.includes('boot') ? 'boot' : geometryId.includes('high') ? 'high' : 'low') : undefined),
    sockHeight: itemHint?.sockHeight ?? (slot === 'socks' ? (geometryId.includes('tights') ? 'tights' : geometryId.includes('knee') ? 'knee' : 'ankle') : undefined),
    design,
  };
}

/** 判断当前 outfit 是否走 55 号新 16 槽渲染管线（旧服饰保持原渲染） */
export function usesModernClothingPipeline(outfit: Partial<Record<ClothingSlot, string>> | null | undefined, dress?: ItemDef): boolean {
  if (!outfit) return false;
  if (outfit.dress === 'dress_none') return true;
  if (!isEmptySlotId(outfit.top) || !isEmptySlotId(outfit.bottom) || !isEmptySlotId(outfit.outerwear)) return true;
  if (outfit.dress) {
    if (dress?.fashionDesign || BASE_GARMENT_SPECS[splitPaletteSuffix(outfit.dress).baseId]) return true;
  }
  return false;
}

// ───────────────────── 绑定到骨骼的服饰部件（由 character.ts 放进 rig 节点，由 actorGaitRig 每帧更新） ─────────────────────

/**
 * 一段袖片：手臂某一段（上臂 = 肩→肘，前臂 = 肘→腕）上的描边子段 [a, b]（0..1）。
 * 线宽略大于皮肤手臂（13），和手臂共用同一组关节坐标，所以永远贴合手臂的动作轨迹。
 */
export interface SleeveStrokeSpec {
  readonly garmentId: string;
  readonly fill: string;
  readonly width: number;
  readonly upper: readonly [number, number];
  readonly fore: readonly [number, number] | null;
  /** 前臂底描边收在肘点，避免圆头在上臂袖身上多画一道弧线。 */
  readonly flatFore?: boolean;
  /** 短袖上的收口沿上臂法线平切，不让圆头盖住罗纹。 */
  readonly flatUpper?: boolean;
}

/** 一层袖子（内层上衣一层、外套一层），由若干段描边组成（泡泡袖 = 粗段 + 收口段；罗纹袖口 = 末端一段换色） */
export interface SleeveLayerSpec {
  readonly garmentId: string;
  readonly layer: 'inner' | 'outer';
  readonly strokes: readonly SleeveStrokeSpec[];
}

/** 一节裤筒：盖在大腿或小腿矩形上、比皮肤宽一点的同形圆角矩形 */
export interface LegTubeSpec {
  readonly fill: string;
  readonly stroke: string;
  readonly strokeWidth: number;
  /** 比皮肤左右各宽多少 */
  readonly padX: number;
  /** 比皮肤往上 / 往下各长多少（盖住关节） */
  readonly padTop: number;
  readonly padBottom: number;
  /** 从这节顶端盖到多长（0..1） */
  readonly cover: number;
  /**
   * 小腿裤筒的顶端要高出膝关节多少（画布单位）。正 / 背面的小腿皮肤矩形本来就从膝关节下方起画，
   * 跑步抬腿时大腿一节缩得比小腿多，裤筒顶端只贴着皮肤矩形的话膝关节处会露一条缝；抬到膝关节上方就不会。
   */
  readonly topAboveKnee?: number;
  /** 裤口翻边 / 束口 / 膝盖环：盖到 cover 之前的这一小段换色 */
  readonly cuff?: { readonly fill: string; readonly height: number; readonly ribbed?: boolean };
  /** 外穿裤的裤脚内侧阴影，只有可见的开口才绘制 */
  readonly opening?: string;
  /** 大腿侧袋（工装裤 / 工装短裤） */
  readonly pocket?: { readonly fill: string };
  /** 裤腿外侧的侧条（运动短裤 / 田径裤） */
  readonly stripe?: string;
  /** 外侧缝线（牛仔） */
  readonly seam?: string;
  /** 中线褶线（休闲裤 / 网球短裤） */
  readonly crease?: string;
  /** 格纹（格纹短裤 / 格纹长裤） */
  readonly check?: string;
  /** 小星星印花（星星打底裤） */
  readonly print?: string;
  /** 裤脚口的抽褶线（泡泡短裤） */
  readonly gather?: boolean;
  /** 拼布：这一节的下半段换色（拼布短裤） */
  readonly colorblock?: string;
  /** 裤片面料的阴影色，供侧向远腿压暗。可见轮廓统一用 stroke。 */
  readonly edge?: string;
}

/** 腰臀片：盖住两条裤筒的顶端（骨盆不随腿转） */
export interface HipSpec {
  readonly ornament?: string;
  readonly fill: string;
  readonly stroke: string;
  readonly strokeWidth: number;
  /** 腰带（比裤身深一档） */
  readonly waistband?: string;
  /** 腰头纽扣 */
  readonly button?: string;
  /** 腰头抽绳（束脚运动裤） */
  readonly drawstring?: boolean;
  /** 前腰的双扣搭襻（水手短裤） */
  readonly tab?: string;
  /** 口袋：牛仔五袋的弧形袋口 / 休闲裤的斜插袋线 / 工装裤的贴袋 */
  readonly pockets?: 'five_pocket' | 'slant' | 'patch';
}

export interface LegwearSpec {
  readonly garmentId: string;
  readonly thigh: LegTubeSpec | null;
  readonly shin: LegTubeSpec | null;
  /** true = 裤脚盖在靴筒外；false = 塞进靴筒（靴筒画在裤脚之上） */
  readonly overBoot: boolean;
  /** 骨盆片；连体的腰臀片压在衣身下面，只用来盖住两条裤筒的顶端 */
  readonly hip: HipSpec | null;
}

export interface RenderedGarmentLayers {
  readonly defs: string;
  /** 裙摆（带 rig-skirt 枢轴，随步态轻摆；坐姿有独立轮廓） */
  readonly skirt: string;
  /** 躯干衣身（上衣 / 连衣裙上身 / 背带裤胸兜） */
  readonly torso: string;
  /** 外套衣身 */
  readonly outerwear: string;
  /** 绑在腿骨上的裤筒；裙装或没穿下装时为 null */
  readonly legwear: LegwearSpec | null;
  /** 绑在手臂上的袖片：内层在前、外套在后（后画的盖住先画的） */
  readonly sleeves: readonly SleeveLayerSpec[];
  readonly hideInnerSleeves: boolean;
  readonly tuckInBoot: boolean;
  /** 戴在头上的部分（兔耳帽兜、恐龙帽兜）：headFront 画在前发之上，headBack 画在后发之上 */
  readonly headFront: string;
  readonly headBack: string;
  /**
   * 里面穿的不是款式表里的衣服（旧连衣裙、shirt_blue）：skirt / torso / legwear 为空，
   * 由 character.ts 用原来的画法画出里面那件，再把外套衣身和袖片叠上去。
   */
  readonly legacyInner: boolean;
}

const colorsOf = (spec: GarmentSpec): GarmentColors => ({ primary: spec.primary, accent: spec.accent, shade: spec.shade, trim: spec.trim });

/** 目录项 → 描述符提示。目录项的 trim 是裙摆装饰种类，不是颜色，不能带过去；滚边颜色仍取配色表 */
function hintOf(item: ItemDef | null | undefined): GarmentItemHint | undefined {
  if (!item || item.none) return undefined;
  return {
    slot: item.slot as ClothingSlot,
    fashionDesign: item.fashionDesign,
    garmentKind: item.garmentKind,
    geometryId: item.geometryId,
    color: item.color,
    accent: item.accent,
    shade: item.shade,
    coverage: item.coverage,
    tuckInBoot: item.tuckInBoot,
    footwearCut: item.footwearCut,
    sockHeight: item.sockHeight,
  };
}

function sleeveLayerOf(d: GarmentDesignEntry, c: GarmentColors, garmentId: string, layer: 'inner' | 'outer'): SleeveLayerSpec | null {
  const fill = d.sleeveColor === 'accent' ? c.accent : d.sleeveColor === 'shade' ? c.shade
    : d.family === 'hoodie' && d.neck === 'hood' ? mixGarmentHex(c.shade, c.accent, .19) : c.primary;
  const S = (color: string, width: number, upper: readonly [number, number], fore: readonly [number, number] | null = null): SleeveStrokeSpec => ({ garmentId, fill: color, width, upper, fore });
  let strokes: readonly SleeveStrokeSpec[];
  switch (d.sleeve) {
    case 'none':
      return null;
    case 'short':
      strokes = [S(fill, 15.5, [0, 0.6])];
      break;
    case 'short_cuffed':
      strokes = [S(fill, 15.5, [0, 0.6]), S(c.accent === fill ? c.shade : c.accent, 16.1, [0.46, 0.62])];
      break;
    case 'cap':
      strokes = [S(fill, 14.5, [0, 0.34])];
      break;
    case 'puff':
      strokes = [
        S(fill, 22, [0, .37]),
        { ...S(garmentInk(c), 20, [.37, .73]), flatUpper: true },
        { ...S(mixGarmentHex(fill, WHITE, .54), 17.6, [.405, .695]), flatUpper: true },
      ];
      break;
    case 'puff_long': {
      const band = c.accent === fill ? c.shade : c.accent;
      strokes = [S(fill, 19, [0, 0.44]), S(band, 14.5, [0.44, 0.58]), S(fill, 16.2, [0.58, 1], [0, 0.84]), S(band, 16.8, [0, 0], [0.84, 1])];
      break;
    }
    case 'petal':
      strokes = [S(fill, 17.5, [0, 0.36]), S(c.accent, 13.5, [0.36, 0.54])];
      break;
    case 'raglan_short':
      // 将圆头本身的半径计入袖长，末端落在肘点上方。
      strokes = [S(fill, 15.5, [0, .7])];
      break;
    case 'raglan_long':
      strokes = [S(fill, 15.5, [0, 1], [0, 1]), S(c.shade, 16.1, [0, 0], [0.84, 1])];
      break;
    case 'long':
      strokes = [S(fill, 16.2, [0, 1], [0, 1]), S(c.shade, 16.8, [0, 0], [0.86, 1])];
      break;
    case 'long_cuffed':
      strokes = [S(fill, 16.2, [0, 1], [0, 1]), S(c.accent, 16.8, [0, 0], [0.8, 1])];
      break;
    case 'long_ribbed':
      strokes = [S(fill, 16.2, [0, 1], [0, 1]), S(c.shade, 16.6, [0, 0], [.72, 1])];
      break;
    case 'outer':
      strokes = [S(fill, 17.6, [0, 1], [0, 1]), S(c.trim, 18.2, [0, 0], [0.84, 1])];
      break;
    case 'outer_cuffed':
      strokes = [S(fill, 17.6, [0, 1], [0, 1]), S(c.accent, 18.2, [0, 0], [0.8, 1])];
      break;
    case 'outer_ribbed':
      strokes = [S(fill, 17.6, [0, 1], [0, 1]), S(mixGarmentHex(c.primary, WHITE, .42), 17.8, [0, 0], [.72, 1])];
      break;
    case 'outer_puff':
      strokes = [
        S(fill, 19, [0, 1], [0, 1]),
        S(c.shade, 19.4, [0.42, 0.47], [0.42, 0.47]),
        S(c.shade, 19.4, [0.74, 0.79], [0.74, 0.79]),
        S(c.shade, 19.6, [0, 0], [0.84, 1]),
      ];
      break;
  }
  // 软质连体帽衫的收口使用同一组袖段，缩小末端宽度，露出外层蓬松的袖身。
  if (raisedHood(d)) {
    const long = Boolean(strokes[0]!.fore);
    const band = (color: string, width: number, a: number, b: number): SleeveStrokeSpec => {
      const span = [a, b] as const;
      return long ? { ...S(color, width, [0, 0], span), flatFore: true }
        : { ...S(color, width, span), flatUpper: true };
    };
    const end = long ? 1 : .83;
    const rib = c.trim;
    strokes = [
      long ? S(fill, 20, [0, 1], [0, .65]) : S(fill, 20, [0, .48]),
      band(garmentInk(c), 17.6, end - .26, end),
      band(rib, 15.2, end - .225, end - .035),
      band(mixGarmentHex(rib, c.shade, .48), 15.2, end - .145, end - .115),
    ];
  } else if (!d.fashion && strokes.length === 2 && strokes[1]!.fore && strokes[0]!.fore) {
    // 长袖末端平切，袖口和压线一起绕肘转，手腕露出的部分不再呈半圆缺口。
    const [sleeve, cuff] = strokes;
    const start = cuff.fore![0];
    strokes = [
      { ...sleeve, fore: [0, start - .1] },
      { ...S(garmentInk(c), cuff.width + 2.4, [0, 0], [start - .035, 1]), flatFore: true },
      { ...cuff, fore: [start, .964], flatFore: true },
    ];
  }
  // 底层墨线与袖身共用同一段骨骼，活动时肘部与袖口保持贴合。
  const body = strokes[0]!;
  if (d.fashion?.edge && d.sleeveLength !== 'none') {
    const edge = d.fashion.edge === 1 ? c.shade : c.trim;
    const cuff = (end: number) => [Math.max(0, end - .105), end] as const;
    strokes = [...strokes, S(edge, body.width+.6, body.fore ? [0,0] : cuff(body.upper[1]), body.fore ? cuff(body.fore[1]) : null)];
  }
  const ink = garmentInk(c);
  const outline = S(ink, body.width + (body.fore ? 3.8 : 2.2), body.upper, body.fore && !raisedHood(d) ? [0, 1] : body.fore);
  // 泡泡长袖另有从收口接到手腕的窄袖身，不能只描肩头的蓬松部分。
  const extension = !body.fore && strokes.find(stroke => stroke.fore && stroke.upper[1] === 1);
  const contours = extension
    ? [outline, { ...S(ink, extension.width + 3.8, extension.upper, [0, 1]), flatFore: true }]
    : [{ ...outline, flatFore: Boolean(body.fore) }];
  return { garmentId, layer, strokes: [...contours, ...strokes] };
}

/** 单侧放量沿裤筒全长生效，腰臀片、实穿与缩略图从同一处取宽度。 */
const PANT_EASE: Record<GarmentDesignEntry['fit'], number> = {
  slim: 5, straight: 6.5, cuffed: 6.75, jogger: 7, wide: 7.5, bubble: 7.75, relaxed: 8,
};

function legwearOf(d: GarmentDesignEntry, c: GarmentColors, garmentId: string): LegwearSpec | null {
  if (d.legs === 'none' || d.legs === 'skirt') return null;
  const shorts = d.legs === 'shorts' || d.legs === 'long_shorts' || d.legs === 'briefs';
  const relaxed = d.fit === 'relaxed';
  // 露出的大腿比脚踝饱满，短裤两侧各留一单位，给翻边下的腿部留空。
  const padX = PANT_EASE[d.fit] + (shorts ? 1 : 0);
  const turnUp = (shorts && d.legPattern === 'cargo') || (d.family === 'overalls' && d.legPattern === 'denim');
  const softHem = raisedHood(d)
    ? { cuff: { fill: c.trim, height: 7, ribbed: true } }
    : turnUp ? { cuff: { fill: mixGarmentHex(c.primary, c.accent, shorts ? .32 : .48), height: shorts ? 6 : 12 } } : {};
  const outline = garmentInk(c);
  const strokeWidth = d.fit === 'slim' ? 1.2 : 1.4;
  const cover = shortsCoverOf(d);
  const opening = relaxed ? { opening: c.shade } : {};
  const edgeW = { edge: c.shade };
  const fashionEdge = d.fashion?.edge;
  const customHem = fashionEdge ? { cuff:{ fill:fashionEdge === 5 ? c.shade : c.accent, height:fashionEdge === 1 ? 2 : 4 },
    ...(fashionEdge === 3 ? {gather:true} : {}) } : {};

  /** 腰头：口袋、抽绳、搭襻按款式来；打底裤（hip = none）没有腰头和纽扣 */
  const hipOf = (): HipSpec => ({
    ...(d.fashion?.ornament ? { ornament: fashionOrnament(d.fashion, d.fashion.ornament === 2 ? 160 : 145, 288) } : {}),
    fill: c.primary, stroke: outline, strokeWidth: 2,
    ...(d.hip === 'none' ? {} : { waistband: c.shade, button: GOLD }),
    ...(d.hip === 'drawstring' ? { drawstring: true } : {}),
    ...(d.hip === 'tab' ? { tab: c.accent } : {}),
    ...(d.hip === 'five_pocket' || d.hip === 'slant' || d.hip === 'patch' ? { pockets: d.hip } : {}),
  });

  /** 裤腿上的装饰：按款式特征分给大腿 / 小腿两节 */
  const deco = (part: 'thigh' | 'shin'): Pick<LegTubeSpec, 'stripe' | 'seam' | 'crease' | 'check' | 'print' | 'pocket' | 'colorblock' | 'gather'> => {
    switch (d.legPattern) {
      case 'denim':
        return { seam: c.accent };
      case 'cargo':
        return part === 'thigh' ? { pocket: { fill: c.shade } } : {};
      case 'stripe':
        return { stripe: c.accent };
      case 'crease':
        return { crease: c.shade };
      case 'check':
        return { check: c.accent };
      case 'star':
        return { print: c.trim };
      case 'patch':
        return part === 'thigh' ? { colorblock: c.accent, check: c.shade } : { colorblock: c.accent };
      default:
        return {};
    }
  };

  if (shorts) {
    // 短裤没有小腿节，也就不存在「塞进靴筒 / 盖在靴筒外」的问题：overBoot 取 false，不生成空的外套组
    return {
      garmentId,
      overBoot: false,
      thigh: {
        fill: c.primary, stroke: outline, strokeWidth, padX, padTop: 6, padBottom: 0, cover,
        ...edgeW,
        ...(d.fit === 'cuffed' ? { cuff: { fill: mixGarmentHex(c.primary, c.shade, 0.38), height: 4.5 } } : {}),
        ...(d.fit === 'bubble' ? { gather: true } : {}),
        ...opening,
        ...deco('thigh'),
        ...softHem,
        ...customHem,
      },
      shin: null,
      hip: hipOf(),
    };
  }
  const tuck = d.tuckInBoot;
  return {
    garmentId,
    overBoot: !tuck,
    thigh: { fill: c.primary, stroke: outline, strokeWidth, padX, padTop: 6, padBottom: 2, cover: 1, ...edgeW, ...deco('thigh') },
    shin: {
      fill: c.primary, stroke: outline, strokeWidth, padX, padTop: 2, padBottom: 5.5, topAboveKnee: 2,
      cover: tuck ? 0.78 : 1,
      ...edgeW,
      ...(d.fit === 'cuffed' ? { cuff: { fill: c.accent, height: 9 } } : {}),
      ...(d.fit === 'jogger' ? { cuff: { fill: c.shade, height: 6 } } : {}),
      ...opening,
      ...deco('shin'),
      ...softHem,
      ...customHem,
    },
    hip: hipOf(),
  };
}

/** 短裤盖到大腿的多少：4 分 / 中长短裤到膝上留出一截大腿，普通短裤盖大腿中上段（不短成三角内裤） */
function shortsCoverOf(d: GarmentDesignEntry): number {
  if (d.legs === 'briefs') return 0.38;
  if (d.legs === 'long_shorts') return d.fit === 'wide' ? 0.61 : 0.65;
  if (d.fit === 'bubble') return 0.52;
  return d.length === 'short' ? 0.53 : d.length === 'long' ? 0.64 : 0.63;
}

/**
 * 渲染当前角色的 16 槽分层服饰（不按 bodyType 拒绝或改画，男女互穿）。
 * 返回「绑在骨骼上的部件规格」（袖片、裤筒）和「静态衣身」（躯干、裙摆、外套），
 * 由 character.ts 把前者放进 rig 节点、把后者放进躯干图层。
 */
export function renderGarmentLayers(
  look: Partial<Look> | null | undefined,
  view: GarmentView,
  uid: string,
  opts: {
    seated?: boolean;
    items?: Partial<Record<'dress' | 'top' | 'bottom' | 'outerwear', ItemDef | undefined>>;
    overrideSpecs?: Partial<Record<'dress' | 'top' | 'bottom' | 'outerwear', GarmentSpec | null>>;
  } = {},
): RenderedGarmentLayers {
  const seated = Boolean(opts.seated);
  const visible = resolveVisibleOutfit(look?.outfit ?? {});
  const ov = opts.overrideSpecs;
  // 只有款式表里的衣装在这里出图；旧连衣裙 / shirt_blue 仍走 character.ts 原来的画法（legacyInner）。
  // 传了目录项时颜色、覆盖和靴口规则以目录项为准；制服等渲染期覆写经 overrideSpecs 走同一管线。
  const dressSpec = ov && 'dress' in ov
    ? ov.dress ?? undefined
    : isDesignGarment(visible.dress) || opts.items?.dress?.fashionDesign ? getGarmentSpec(visible.dress, hintOf(opts.items?.dress)) : undefined;
  const topSpec = ov && 'top' in ov
    ? ov.top ?? undefined
    : isDesignGarment(visible.top) || opts.items?.top?.fashionDesign ? getGarmentSpec(visible.top, hintOf(opts.items?.top)) : undefined;
  const bottomSpec = ov && 'bottom' in ov
    ? ov.bottom ?? undefined
    : isDesignGarment(visible.bottom) || opts.items?.bottom?.fashionDesign ? getGarmentSpec(visible.bottom, hintOf(opts.items?.bottom)) : undefined;
  const outerwearSpec = ov && 'outerwear' in ov
    ? ov.outerwear ?? undefined
    : isDesignGarment(visible.outerwear) || opts.items?.outerwear?.fashionDesign ? getGarmentSpec(visible.outerwear, hintOf(opts.items?.outerwear)) : undefined;
  const legacyInner = !dressSpec && !(ov && 'dress' in ov) && !isEmptySlotId(visible.dress);

  const hideInnerSleeves = shouldHideInnerSleeves(outerwearSpec);
  const tuckInBoot = shouldTuckInBoot(bottomSpec ?? dressSpec);

  const defsParts: string[] = [];
  const garmentColors = (spec: GarmentSpec): GarmentColors => {
    const c = colorsOf(spec);
    // 棉绒用同色浅绒面，学院衫让领结、袖口与浅衣身形成反差，连帽卫衣用海军蓝拼袖。
    const d = spec.design;
    if (d && !d.fashion) {
      if (raisedHood(d)) return { ...c, primary: mixGarmentHex(c.primary, c.accent, .43), trim: c.primary };
      if (d.family === 'shirt' && d.neck === 'bow') return { ...c, primary: c.accent, accent: c.primary };
      if (d.family === 'hoodie' && d.neck === 'hood') return { ...c, shade: CLOTHING_PALETTES.P14.primary };
    }
    if (!spec.design?.fashion) return c;
    const paint = fabricPaint(spec.design.fashion, c.primary, uid + '_' + spec.slot + '_' + view);
    defsParts.push(paint.defs);
    return { ...c, primary: paint.fill };
  };
  let skirt = '';
  let torso = '';
  let outerwear = '';
  let legwear: LegwearSpec | null = null;
  let headFront = '';
  let headBack = '';
  const sleeves: SleeveLayerSpec[] = [];
  const innerLayers: SleeveLayerSpec[] = [];
  const wrap = (spec: GarmentSpec, cls: string, inner: string): string =>
    `<g class="layer-garment ${cls}" data-garment="${spec.id}" data-geometry="${spec.geometryId}" data-view="${view}">${inner}</g>`;

  /** 连体（dress 槽）：衣身 / 裙摆 + 裤筒 + 自带袖子 */
  const renderDress = (spec: GarmentSpec): void => {
    const d = spec.design;
    if (!d) return;
    const c = garmentColors(spec);
    const head = headwearArt(d, c, view);
    headFront = head.front;
    headBack = head.back;
    if (d.garmentKind === 'overalls') {
      const badge = d.extras.includes('flower_badge') ? 'flower' : d.extras.includes('train_badge') ? 'train' : 'none';
      torso = wrap(spec, 'layer-overalls', strapsBibArt(d, { ...c, primary: c.accent, accent: c.primary }, c, view, uid, { badge }));
      legwear = legwearOf(d, c, spec.id);
    } else if (d.garmentKind === 'onepiece' || d.garmentKind === 'sport_set') {
      torso = wrap(spec, 'layer-onepiece', torsoArt(d, c, view, uid));
      legwear = legwearOf(d, c, spec.id);
    } else {
      const res = skirtArt(d, c, view, uid, { withBodice: true, seated });
      if (res.defs) defsParts.push(res.defs);
      skirt = wrap(spec, 'layer-skirt', res.skirt);
      torso = wrap(spec, 'layer-dress-body', res.bodice);
    }
    const sleeve = sleeveLayerOf(d, c, spec.id, 'inner');
    if (sleeve) innerLayers.push(sleeve);
  };

  if (dressSpec?.design) {
    renderDress(dressSpec);
  } else if (!legacyInner) {
    // The unowned base layer fills only uncovered slots. A coat can still be worn over it.
    if (bottomSpec?.design) {
      const d = bottomSpec.design;
      const c = garmentColors(bottomSpec);
      legwear = legwearOf(d, c, bottomSpec.id);
      if (!legwear) {
        const res = skirtArt(d, c, view, uid, { withBodice: false, seated });
        if (res.defs) defsParts.push(res.defs);
        skirt = wrap(bottomSpec, 'layer-skirt', res.skirt);
      }
    } else {
      legwear = legwearOf(BASE_SHORTS, BASE_COLORS, BASE_SHORTS.geometryId);
    }
    if (topSpec?.design) {
      const c = garmentColors(topSpec);
      torso = wrap(topSpec, 'layer-top', torsoArt(topSpec.design, c, view, uid));
      const sleeve = sleeveLayerOf(topSpec.design, c, topSpec.id, 'inner');
      if (sleeve) innerLayers.push(sleeve);
    } else {
      torso = `<g data-base-tank="true">${torsoArt(BASE_TANK, BASE_COLORS, view, uid)}</g>`;
    }
  }

  if (outerwearSpec?.design) {
    const d = outerwearSpec.design;
    const c = garmentColors(outerwearSpec);
    outerwear = wrap(outerwearSpec, d.family === 'cape' ? 'layer-outerwear layer-cape' : 'layer-outerwear', d.family === 'cape' ? capeArt(c, view) : torsoArt(d, c, view, uid));
    const sleeve = sleeveLayerOf(d, c, outerwearSpec.id, 'outer');
    if (sleeve) sleeves.push(sleeve);
  }

  if (!hideInnerSleeves) sleeves.unshift(...innerLayers);

  return {
    defs: defsParts.join(''),
    skirt,
    torso,
    outerwear,
    legwear,
    sleeves,
    hideInnerSleeves,
    tuckInBoot,
    headFront,
    headBack,
    legacyInner,
  };
}
