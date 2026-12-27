/**
 * 55 号新款的图标：不另画一套小图，直接把「穿在中性假人身上」的那一块裁下来。
 * 图标和人物身上看到的是同一份美术——领口、口袋、图案、裤型、鞋带都和试穿时一致，配色也跟着目录项走。
 *
 * 只给 55 号款式表里的物品用（旧物品沿用原来的图标）。假人是白色内搭、光脚、灰色短发，
 * 由这里的极简目录喂给人物渲染器，不依赖游戏的内容单例。
 */
import type { ItemDef, Look, Slot } from '../../core/types';
import type { Content } from '../../core/content';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import { renderCharacterSVG } from './character';
import { garmentDesignOf, shoeDesignOf, sockDesignOf } from './clothingArt';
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

/** 图标里这一件属于哪一类裁剪；不是 55 号款式表里的物品返回 null */
export type WornKind = 'dress' | 'top' | 'bottom' | 'outerwear' | 'shoes' | 'socks';
export function wornKindOf(item: ItemDef): WornKind | null {
  if (item.fashionDesign && (item.slot === 'dress' || item.slot === 'top' || item.slot === 'bottom' || item.slot === 'outerwear')) return item.slot;
  const { baseId } = splitPaletteSuffix(item.geometryId ?? item.id);
  if (item.slot === 'dress' && garmentDesignOf(baseId)) return 'dress';
  if (item.slot === 'top' && garmentDesignOf(baseId)) return 'top';
  if (item.slot === 'bottom' && garmentDesignOf(baseId)) return 'bottom';
  if (item.slot === 'outerwear' && garmentDesignOf(baseId)) return 'outerwear';
  if (item.slot === 'shoes' && shoeDesignOf(baseId)) return 'shoes';
  if (item.slot === 'socks' && sockDesignOf(baseId)) return 'socks';
  return null;
}

/** 裁剪框（人物画布 320×400 的正面坐标） */
type Crop = readonly [x: number, y: number, width: number, height: number];
const CROP: Record<WornKind, Crop> = {
  dress: [84, 196, 152, 196],
  top: [92, 194, 136, 100],
  bottom: [98, 262, 124, 130],
  outerwear: [84, 194, 152, 108],
  shoes: [112, 326, 96, 64],
  socks: [112, 326, 96, 64],
};
/** 靴子和高筒袜要把小腿也裁进来 */
const TALL_CROP: Crop = [104, 296, 112, 94];
/** 连裤袜和过膝袜从大腿裁起 */
const LEG_CROP: Crop = [96, 268, 128, 122];
/** 短裤 / 4 分裤图标：不要给大半截光腿留白，把裤腰、裤筒和平口裁进来 */
const SHORTS_BOTTOM_CROP: Crop = [102, 262, 116, 104];

function cropOf(kind: WornKind, item: ItemDef): Crop {
  if (kind === 'shoes') return item.footwearCut === 'boot' || item.footwearCut === 'high' || item.footwearCut === 'mid' ? TALL_CROP : CROP.shoes;
  if (kind === 'socks') return item.sockHeight === 'tights' || item.sockHeight === 'over_knee' ? LEG_CROP : item.sockHeight === 'knee' ? TALL_CROP : CROP.socks;
  if (kind === 'bottom') {
    const legs = garmentDesignOf(item.geometryId)?.legs ?? garmentDesignOf(splitPaletteSuffix(item.geometryId ?? item.id).baseId)?.legs;
    if (legs === 'shorts' || legs === 'long_shorts' || legs === 'briefs') return SHORTS_BOTTOM_CROP;
  }
  return CROP[kind];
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

/** 55 号新款的图标（穿在假人身上裁下来的那一块）；不是 55 号款式表里的物品返回 null */
export function wornIconSVG(item: ItemDef, size: number): string | null {
  const kind = wornKindOf(item);
  if (!kind) return null;
  const { look, content } = mannequin(item, kind);
  const svg = renderCharacterSVG(look, content, { facing: 'down', still: true });
  const inner = svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
  const [x, y, width, height] = cropOf(kind, item);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${x} ${y} ${width} ${height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${item.zh}">${inner}</svg>`;
}
