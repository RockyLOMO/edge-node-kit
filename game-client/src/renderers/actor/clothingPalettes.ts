/**
 * 服饰配色（主色 / 辅色 / 深色 + 滚边点缀色）。
 *
 * 纯数据，不依赖任何别的模块：渲染器（clothing.ts）和目录生成器（scripts/gen-clothing-catalog.mjs，
 * Node 直接 import 这个文件）读的是同一份，颜色和配色名只在这里定义一次。
 *
 * 原有服饰用 P01–P08，四款礼裙另有 P09–P12。街区系列用 P01 和 P13–P20。
 * 每套配色还带一个已登记词汇表里的色相单词（pink / blue / …），目录项的 words 和 tags 从这里取。
 */

export type ClothingPaletteId = 'P01' | 'P02' | 'P03' | 'P04' | 'P05' | 'P06' | 'P07' | 'P08' | 'P09' | 'P10' | 'P11' | 'P12'
  | 'P13' | 'P14' | 'P15' | 'P16' | 'P17' | 'P18' | 'P19' | 'P20';

export interface ClothingPalette {
  readonly id: ClothingPaletteId;
  /** 主色 */
  readonly primary: string;
  /** 辅色（撞色、图案、帽带） */
  readonly accent: string;
  /** 深色（描边、暗部） */
  readonly shade: string;
  /** 滚边、领口、纽扣旁的亮色点缀 */
  readonly trim: string;
  /** 配色的中文名（草莓）和英文名（Strawberry）：所有配色共用同一句衣物的英文名，配色名单独显示 */
  readonly zh: string;
  readonly en: string;
  /** 词汇表里的色相单词 */
  readonly word: string;
  readonly tier: 'base' | 'gala' | 'neighborhood';
}

const palette = (
  id: ClothingPaletteId, primary: string, accent: string, shade: string, trim: string, zh: string, en: string, word: string,
  tier: ClothingPalette['tier'] = 'base',
): ClothingPalette => ({ id, primary, accent, shade, trim, zh, en, word, tier });

export const CLOTHING_PALETTES: Readonly<Record<ClothingPaletteId, ClothingPalette>> = {
  P01: palette('P01', '#F65B9A', '#FFE1EF', '#A83267', '#FEF08A', '草莓', 'Strawberry', 'pink'),
  P02: palette('P02', '#7D6BEB', '#DCD7FF', '#4736A7', '#FDE047', '星空', 'Starry', 'purple'),
  P03: palette('P03', '#3D9DEB', '#CDEFFF', '#245DAD', '#FDE047', '海蓝', 'Ocean', 'blue'),
  P04: palette('P04', '#38C8A1', '#D1FAE5', '#167D69', '#FDE047', '薄荷', 'Mint', 'green'),
  P05: palette('P05', '#FFC847', '#FFF0B8', '#A96D13', '#FFFFFF', '阳光', 'Sunny', 'yellow'),
  P06: palette('P06', '#FB8752', '#FFE3C8', '#B94D29', '#FEF08A', '蜜橙', 'Peach', 'orange'),
  P07: palette('P07', '#B36AE4', '#F1D5FF', '#733AA5', '#FDE047', '葡萄', 'Grape', 'purple'),
  P08: palette('P08', '#62CDE5', '#F8A7D5', '#5F65BF', '#FDE047', '彩虹', 'Rainbow', 'rainbow'),
  P09: palette('P09', '#78DBF4', '#F4FCFF', '#327BAF', '#FFFFFF', '冰晶', 'Crystal', 'blue', 'gala'),
  P10: palette('P10', '#A9A2EA', '#FFF5C7', '#6057B0', '#FDE047', '月光', 'Moonlight', 'purple', 'gala'),
  P11: palette('P11', '#FF7890', '#FFF1CB', '#AF4162', '#FEF08A', '珊瑚', 'Coral', 'red', 'gala'),
  P12: palette('P12', '#7DE0C2', '#B997FA', '#4678A4', '#FEF08A', '极光', 'Aurora', 'rainbow', 'gala'),
  P13: palette('P13', '#75C9B4', '#FFF2CC', '#337B71', '#F8FFED', '薄荷', 'Mint', 'green', 'neighborhood'),
  P14: palette('P14', '#405884', '#D0E3FA', '#253552', '#FFE4AA', '海军蓝', 'Navy', 'blue', 'neighborhood'),
  P15: palette('P15', '#DE6278', '#FFE1DF', '#8B354C', '#FFF2C9', '草莓红', 'Strawberry Red', 'red', 'neighborhood'),
  P16: palette('P16', '#F4B961', '#FFF0C8', '#A05A32', '#FFF8EA', '杏黄', 'Apricot', 'orange', 'neighborhood'),
  P17: palette('P17', '#90B77A', '#E4F1C9', '#45664C', '#FFE2A6', '鼠尾草', 'Sage', 'green', 'neighborhood'),
  P18: palette('P18', '#9C84D6', '#EBDCF6', '#55457D', '#FFF0BA', '紫罗兰', 'Violet', 'purple', 'neighborhood'),
  P19: palette('P19', '#66B2D8', '#E3F5FB', '#305D87', '#FFE8CA', '湖蓝', 'Lake Blue', 'blue', 'neighborhood'),
  P20: palette('P20', '#B97A4E', '#F5D8AB', '#704532', '#FFF0D2', '焦糖', 'Caramel', 'brown', 'neighborhood'),
};

export const CLOTHING_PALETTE_IDS: readonly ClothingPaletteId[] = Object.values(CLOTHING_PALETTES).map(p => p.id);

/** 基础 8 套配色 */
export const BASE_PALETTE_IDS: readonly ClothingPaletteId[] = CLOTHING_PALETTE_IDS.filter((id) => CLOTHING_PALETTES[id].tier === 'base');
/** 只给四款礼裙的进阶 4 套 */
export const GALA_PALETTE_IDS: readonly ClothingPaletteId[] = CLOTHING_PALETTE_IDS.filter((id) => CLOTHING_PALETTES[id].tier === 'gala');

export const NEIGHBORHOOD_PALETTE_IDS = CLOTHING_PALETTE_IDS.filter(id => id === 'P01' || CLOTHING_PALETTES[id].tier === 'neighborhood');

/** 首配色 P01 没有后缀。 */
export function paletteSuffix(id: ClothingPaletteId): string {
  return id === 'P01' ? '' : `_${id.toLowerCase()}`;
}

/** 从目录项 ID 里认出配色：返回基础款 ID 和配色号；不是配色变体时配色号是 undefined */
export function splitPaletteSuffix(id: string): { baseId: string; paletteId: ClothingPaletteId | undefined } {
  const match = /^(.*)_(p\d\d)$/i.exec(id);
  const paletteId = match?.[2]?.toUpperCase() as ClothingPaletteId | undefined;
  return match && paletteId && Object.hasOwn(CLOTHING_PALETTES, paletteId)
    ? { baseId: match[1]!, paletteId } : { baseId: id, paletteId: undefined };
}
