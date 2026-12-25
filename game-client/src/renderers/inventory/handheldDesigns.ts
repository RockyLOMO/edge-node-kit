/**
 * 55 号 §5.14：8 款手持玩具的款式表。
 *
 * 纯数据，不依赖任何别的模块：手持物美术（bagArt.ts）和目录生成器（scripts/gen-clothing-catalog.mjs，
 * Node 直接 import 这个文件）读的是同一份。
 */

export interface HandheldDesign {
  /** 物品 ID（handheld_star_balloon），也是实体手持目录（shared/inventory/inventory.ts 的 WEARABLE_HANDHELD_MAP）里的 ID */
  readonly geometryId: string;
  readonly en: string;
  readonly zh: string;
  readonly color: string;
  readonly accent: string;
  readonly price: number;
  readonly outfitTags: readonly ('party' | 'everyday' | 'sport' | 'princess')[];
  /** 和目录里已有的手持物撞了造型时，按 55 号 §5.14「同类替换」换成的替代款：这里写被替换的原计划后缀 */
  readonly replaces?: string;
}

/**
 * 8 款新增手持装饰。计划里的 pinwheel / flower_bunch 和已有的 handheld_rainbow_pinwheel、
 * handheld_flower_bouquet 造型重复，按「不能和已有道具重复，若 ID / 造型冲突同类替换」换成玩具机器人和玩具小鼓。
 */
export const HANDHELD_DESIGNS: readonly HandheldDesign[] = [
  { geometryId: 'handheld_star_balloon', en: 'Star balloon', zh: '星星气球', color: '#FDE047', accent: '#F59E0B', price: 10, outfitTags: ['party'] },
  { geometryId: 'handheld_toy_rocket', en: 'Toy rocket', zh: '玩具火箭', color: '#EF4444', accent: '#93C5FD', price: 10, outfitTags: ['everyday'] },
  { geometryId: 'handheld_toy_dinosaur', en: 'Toy dinosaur', zh: '玩具恐龙', color: '#34D399', accent: '#FBBF24', price: 10, outfitTags: ['everyday'] },
  { geometryId: 'handheld_toy_robot', en: 'Toy robot', zh: '玩具机器人', color: '#60A5FA', accent: '#FDE047', price: 10, outfitTags: ['everyday'], replaces: 'pinwheel' },
  { geometryId: 'handheld_toy_mic', en: 'Toy microphone', zh: '玩具麦克风', color: '#A78BFA', accent: '#F472B6', price: 10, outfitTags: ['party'] },
  { geometryId: 'handheld_ribbon_wand', en: 'Ribbon wand', zh: '彩带魔法棒', color: '#38BDF8', accent: '#FDE047', price: 10, outfitTags: ['party', 'princess'] },
  { geometryId: 'handheld_mini_kite', en: 'Mini kite', zh: '小风筝', color: '#FB7185', accent: '#BAE6FD', price: 10, outfitTags: ['sport', 'everyday'] },
  { geometryId: 'handheld_toy_drum', en: 'Toy drum', zh: '玩具小鼓', color: '#F97316', accent: '#FDE68A', price: 10, outfitTags: ['everyday'], replaces: 'flower_bunch' },
];

const HANDHELD_DESIGN_BY_ID: ReadonlyMap<string, HandheldDesign> = new Map(HANDHELD_DESIGNS.map((d) => [d.geometryId, d]));

export function handheldDesignOf(id: string | null | undefined): HandheldDesign | undefined {
  return id ? HANDHELD_DESIGN_BY_ID.get(id) : undefined;
}
