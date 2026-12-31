/**
 * 55 号新款的图标：不另画一套小图，直接把「穿在中性假人身上」的那一块裁下来。
 * 图标和人物身上看到的是同一份美术——领口、口袋、图案、裤型、鞋带都和试穿时一致，配色也跟着目录项走。
 *
 * 55 号款式与经典鞋履统一用人物裁图。假人是白色内搭、光脚、灰色短发，
 * 由这里的极简目录喂给人物渲染器，不依赖游戏的内容单例。
 */
import type { ItemDef, Look, Slot } from '../../core/types';
import type { Content } from '../../core/content';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { renderCharacterSVG } from './character';
import { garmentDesignOf, sockDesignOf } from './clothingArt';
import { getGarmentSpec } from './clothing';
import { hairDesignOf } from './hairArt';
import { splitPaletteSuffix } from './clothingPalettes';

/** 假人身上其它衣物的颜色：近白的灰，不抢这一件的风头 */
const NEUTRAL = { color: '#F1F3F5', accent: '#FFFFFF', shade: '#C9D1DA' } as const;
/** 目录项里和出图无关的字段（每次给一份新的，words / tags 是可变数组） */
const BASE_FIELDS = (): Pick<ItemDef, 'en' | 'zh' | 'price' | 'words' | 'tags'> => ({ en: '', zh: '', price: 0, words: [], tags: [] });

type GarmentItemHint = Parameters<typeof getGarmentSpec>[1];

/** 按款式表合成一条物品定义（不走目录） */
function specItem(id: string, hint: GarmentItemHint = NEUTRAL): ItemDef | undefined {
  const spec = getGarmentSpec(id, hint);
  if (!spec) return undefined;
  return {
    id,
    ...BASE_FIELDS(),
    slot: spec.slot as ItemDef['slot'],
    color: spec.primary,
    accent: spec.accent,
    shade: spec.shade,
    garmentKind: spec.garmentKind,
    geometryId: spec.geometryId,
    coverage: spec.coverage,
    tuckInBoot: spec.tuckInBoot,
    footwearCut: spec.footwearCut,
    sockHeight: spec.sockHeight,
    assetId: `item.${id}`,
  };
}

function emptyItem(id: string): ItemDef | undefined {
  const slot = (Object.keys(EMPTY_SLOT_IDS) as Slot[]).find((key) => (EMPTY_SLOT_IDS as Record<string, string>)[key] === id);
  return slot ? { id, ...BASE_FIELDS(), slot, none: true, assetId: `item.${id}` } : undefined;
}

/** 图标的裁剪类别。全部可穿鞋履和 55 号服饰共用穿戴渲染，其余物品返回 null。 */
export type WornKind = 'dress' | 'top' | 'bottom' | 'outerwear' | 'shoes' | 'socks';
export function wornKindOf(item: ItemDef): WornKind | null {
  if (item.fashionDesign && (item.slot === 'dress' || item.slot === 'top' || item.slot === 'bottom' || item.slot === 'outerwear')) return item.slot;
  const { baseId } = splitPaletteSuffix(item.geometryId ?? item.id);
  if (item.slot === 'dress' && garmentDesignOf(baseId)) return 'dress';
  if (item.slot === 'top' && garmentDesignOf(baseId)) return 'top';
  if (item.slot === 'bottom' && garmentDesignOf(baseId)) return 'bottom';
  if (item.slot === 'outerwear' && garmentDesignOf(baseId)) return 'outerwear';
  if (item.slot === 'shoes' && !item.none) return 'shoes';
  if (item.slot === 'socks' && sockDesignOf(baseId)) return 'socks';
  return null;
}

/** 裁剪框（人物画布 320×400 的正面坐标） */
type Crop = readonly [x: number, y: number, width: number, height: number];
// 舒展站姿两侧指尖约在 x=80 / 240，领口从 y=194 起，外套与内搭保持同一取景。
const UPPER_CROP: Crop = [76, 194, 168, 104];
const CROP: Record<WornKind, Crop> = {
  dress: [84, 196, 152, 196],
  top: UPPER_CROP,
  bottom: [106, 268, 108, 124],
  outerwear: UPPER_CROP,
  shoes: [125, 358, 70, 33],
  socks: [112, 326, 96, 64],
};
/** 高筒袜要把小腿也裁进来 */
const TALL_CROP: Crop = [104, 296, 112, 94];
/** 连裤袜和过膝袜从大腿裁起 */
const LEG_CROP: Crop = [96, 268, 128, 122];
/** 短裤 / 4 分裤图标：不要给大半截光腿留白，把裤腰、裤筒和平口裁进来 */
const SHORTS_BOTTOM_CROP: Crop = [112, 268, 96, 96];

function cropOf(kind: WornKind, item: ItemDef): Crop {
  if (kind === 'shoes') {
    if (item.footwearCut === 'boot') return [125, 344, 70, 47];
    if (item.footwearCut === 'high') return [125, 350, 70, 41];
    return CROP.shoes;
  }
  if (kind === 'socks') return item.sockHeight === 'tights' || item.sockHeight === 'over_knee' ? LEG_CROP : item.sockHeight === 'knee' ? TALL_CROP : CROP.socks;
  if (kind === 'dress') return CROP.dress;
  const design = item.fashionDesign
    ? getGarmentSpec(item.id, { slot: kind, fashionDesign: item.fashionDesign })?.design
    : garmentDesignOf(splitPaletteSuffix(item.geometryId ?? item.id).baseId);
  if (kind === 'bottom') {
    const legs = design?.legs;
    return legs === 'shorts' || legs === 'long_shorts' || legs === 'briefs' ? SHORTS_BOTTOM_CROP : CROP.bottom;
  }
  // 长款风衣与披肩的弧边低于指尖，按真实下摆延长视口。
  const [x, y, width, height] = CROP[kind];
  return [x, y, width, Math.max(height, (design?.hemY ?? 0) + 10 - y)];
}

const HAIR = 'hair_icon_crop';
const HAIR_COLOR = 'hairc_icon_gray';
const NEUTRAL_TOP = 'top_plain_star';
const NEUTRAL_BOTTOM = 'bottom_sport_shorts';

/** 穿上这一件的假人，和只认得这几件的极简目录 */
function mannequin(item: ItemDef, kind: WornKind): { look: Partial<Look>; content: Content } {
  const outfit = Object.fromEntries(Object.values(EMPTY_SLOT_IDS).map((id) => [emptyItem(id)!.slot, id])) as Record<string, string>;
  outfit.hairStyle = HAIR;
  outfit.hairColor = HAIR_COLOR;
  outfit[item.slot] = item.id;
  if (kind === 'top') outfit.bottom = NEUTRAL_BOTTOM;
  if (kind === 'bottom') outfit.top = NEUTRAL_TOP;
  if (kind === 'outerwear') {
    outfit.top = NEUTRAL_TOP;
    outfit.bottom = NEUTRAL_BOTTOM;
  }
  const hair = hairDesignOf('crop')!;
  const known = new Map<string, ItemDef>([
    [HAIR, { id: HAIR, ...BASE_FIELDS(), slot: 'hairStyle', hairStyle: hair.style as ItemDef['hairStyle'], color: '#D1D5DB', accent: '#D1D5DB', shade: '#9CA3AF', assetId: `item.${HAIR}` }],
    [HAIR_COLOR, { id: HAIR_COLOR, ...BASE_FIELDS(), slot: 'hairColor', color: '#D1D5DB', shade: '#9CA3AF', assetId: `item.${HAIR_COLOR}` }],
    [NEUTRAL_TOP, specItem(NEUTRAL_TOP)!],
    [NEUTRAL_BOTTOM, specItem(NEUTRAL_BOTTOM)!],
    // 展示件本身放进 Map 的最后：即使它恰好是基础内搭（top_plain_star / bottom_sport_shorts）也不能被中性白内搭盖掉
    [item.id, item],
  ]);
  for (const id of Object.values(EMPTY_SLOT_IDS)) {
    const empty = emptyItem(id)!;
    known.set(id, empty);
  }
  return {
    look: { appearance: { skin: 'peach', eyes: 'violet', bodyType: 'girl' }, outfit: outfit as Look['outfit'] },
    // 人物渲染器只用到 item()：这里给它一个只认得假人身上这几件的目录
    content: { item: (id: string) => known.get(id) } as unknown as Content,
  };
}

/** 全部鞋与 55 号款式按穿戴效果裁图，其他物品仍由各自的图标入口绘制。 */
export function wornIconSVG(item: ItemDef, size: number): string | null {
  const kind = wornKindOf(item);
  if (!kind) return null;
  const { look, content } = mannequin(item, kind);
  const svg = renderCharacterSVG(look, content, { facing: 'down', still: true, shadow: kind !== 'shoes' && kind !== 'bottom' });
  const inner = svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
  const [x, y, width, height] = cropOf(kind, item);
  if (kind === 'shoes' || kind === 'top' || kind === 'outerwear' || kind === 'bottom') {
    // 60×60 外框只负责居中，内视口按取景框比例严格截断，避免 meet 留白中出现下巴、手腕或短裤。
    const span = Math.max(width, height);
    const w = 60 * width / span, h = 60 * height / span;
    const offset = width >= height ? `y="${30 - h/2}"` : `x="${30 - w/2}"`;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 60 60" role="img" aria-label="${item.zh}"><svg ${offset} width="${w}" height="${h}" overflow="hidden" viewBox="${x} ${y} ${width} ${height}">${inner}</svg></svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${x} ${y} ${width} ${height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${item.zh}">${inner}</svg>`;
}
