/**
 * 四大生活化店铺（星光超市 / 闪亮理发店 / 星光时尚馆 / 魔法面包房）与家庭厨房菜谱的纯数据目录。
 * 零 DOM 依赖，超市 29 SKU 与 21 道家常菜全部同源派生自 shared/inventory/inventory.ts（单一真相来源）。
 */
import {
  FASHION_MATERIAL_CATALOG,
  type FashionMaterialItemDef,
  HOME_DISH_CATALOG,
  SUPERMARKET_SKU_CATALOG,
  type HomeDishCatalogDef,
  type SupermarketZoneId,
} from '../../../../shared/inventory/inventory';

/** Material stock shares the grocery fixture, never the food or recipe catalog. */
export const SEWING_DRAWER = { station: 'shelf_grocery', items: FASHION_MATERIAL_CATALOG } as const;
export type MarketShelfItem = SupermarketItemDef | FashionMaterialItemDef;
export function shelfKind(item: MarketShelfItem) {
  return 'itemKind' in item ? item.itemKind : 'pantry' as const;
}

export interface SupermarketItemDef {
  id: string;
  zone: SupermarketZoneId;
  en: string;
  pluralEn: string;
  zh: string;
  price: number;
  icon: string;
  color: string;
  assetId: string;
  sizeUnits: 1 | 2 | 3;
  storageTarget: 'fridge' | 'pantry_cabinet';
  readyToEat: boolean;
  isDrink?: boolean;
  petEdible?: boolean;
}

export const SUPERMARKET_ZONES = [
  { id: 'produce', en: 'Veggies & Fruit', zh: '蔬果区', icon: '🍎', accent: '#22C55E', x: 204 },
  { id: 'meat', en: 'Meat & Eggs', zh: '肉蛋区', icon: '🥚', accent: '#F97316', x: 312 },
  { id: 'seafood', en: 'Seafood', zh: '海鲜水产区', icon: '🐟', accent: '#0EA5E9', x: 420 },
  { id: 'dairy', en: 'Drinks & Dairy', zh: '乳品饮料区', icon: '🥛', accent: '#8B5CF6', x: 528 },
  { id: 'grocery', en: 'Grocery & Dry Food', zh: '常温货架区', icon: '🍞', accent: '#D97706', x: 600 },
  { id: 'decor', en: 'Home & Themes', zh: '家居主题展台', icon: '🎨', accent: '#EC4899', x: 688 },
] as const;

export const SUPERMARKET_ITEMS: readonly SupermarketItemDef[] = SUPERMARKET_SKU_CATALOG.map((s) => ({
  id: s.id,
  zone: s.zone,
  en: s.en,
  pluralEn: s.pluralEn,
  zh: s.zh,
  price: s.price,
  icon: s.icon,
  color: s.color,
  assetId: s.assetId,
  sizeUnits: s.sizeUnits,
  storageTarget: s.storageTarget,
  readyToEat: s.readyToEat,
  isDrink: s.isDrink,
  petEdible: s.petEdible,
}));

export interface HomeDishDef {
  id: string;
  key: `home:${string}`;
  en: string;
  zh: string;
  icon: string;
  assetId: string;
  category: 'home' | 'drink' | 'pet';
  /** 所需超市食材（免费厨房原料只有自来水；面粉等其余食材必须购买并扣库存） */
  ingredients: Record<string, number>;
  freeStaples?: Array<'water'>;
  petFavorite?: boolean;
  petSpecies?: readonly ('cat' | 'rabbit' | 'dog' | 'duck')[];
  steps: [string, string, string];
  stepsZh: [string, string, string];
}

export const HOME_DISHES: readonly HomeDishDef[] = HOME_DISH_CATALOG.map((d: HomeDishCatalogDef) => ({
  id: d.id,
  key: d.key,
  en: d.en,
  zh: d.zh,
  icon: d.icon,
  assetId: d.assetId,
  category: d.category,
  ingredients: { ...d.ingredients },
  ...(d.freeStaples ? { freeStaples: [...d.freeStaples] } : {}),
  ...(d.petFavorite ? { petFavorite: d.petFavorite } : {}),
  ...(d.petSpecies ? { petSpecies: [...d.petSpecies] } : {}),
  steps: [d.steps[0], d.steps[1], d.steps[2]],
  stepsZh: [d.stepsZh[0], d.stepsZh[1], d.stepsZh[2]],
}));

export function canCookDish(pantry: Record<string, number> | undefined, dish: HomeDishDef): boolean {
  const stock = pantry ?? {};
  return Object.entries(dish.ingredients).every(([id, need]) => (stock[id] ?? 0) >= need);
}

// ───────────────────── 闪亮理发店服务目录 (§9.2) ─────────────────────
export interface HairServiceDef {
  id: string;
  zone: 'wash' | 'style' | 'dye' | 'clip';
  en: string;
  zh: string;
  price: number;
  icon: string;
  /** 对应的角色装扮槽位与物品 ID（如果有实际换装效果） */
  applySlot?: 'hairStyle' | 'hairColor' | 'crown';
  applyItemId?: string;
}

export const HAIR_SALON_SERVICES: readonly HairServiceDef[] = [
  { id: 'wash_bubble', zone: 'wash', en: 'Bubble Wash', zh: '泡泡洗头', price: 4, icon: '💧' },
  { id: 'wash_mask', zone: 'wash', en: 'Starry Hair Mask', zh: '星空护发膜', price: 6, icon: '✨' },
  { id: 'wash_dry', zone: 'wash', en: 'Blow Dry & Brush', zh: '吹干梳顺', price: 3, icon: '💨' },
  { id: 'style_twin', zone: 'style', en: 'Twin Tails', zh: '双马尾造型', price: 6, icon: '🎀', applySlot: 'hairStyle', applyItemId: 'hair_twin' },
  { id: 'style_braids', zone: 'style', en: 'Braids', zh: '编发造型', price: 8, icon: '💇', applySlot: 'hairStyle', applyItemId: 'hair_braids' },
  { id: 'style_waves', zone: 'style', en: 'Princess Waves', zh: '公主卷发', price: 10, icon: '👑', applySlot: 'hairStyle', applyItemId: 'hair_princess_waves' },
  { id: 'dye_pink', zone: 'dye', en: 'Pink Dye', zh: '樱花粉染发', price: 8, icon: '🌸', applySlot: 'hairColor', applyItemId: 'hairc_pink' },
  { id: 'dye_rainbow', zone: 'dye', en: 'Rainbow Dye', zh: '梦幻紫染发', price: 12, icon: '🌈', applySlot: 'hairColor', applyItemId: 'hairc_purple' },
  { id: 'clip_bow', zone: 'clip', en: 'Bow Clip', zh: '蝴蝶结发卡', price: 3, icon: '🎀', applySlot: 'crown', applyItemId: 'crown_bow' },
  { id: 'clip_star', zone: 'clip', en: 'Star Pin', zh: '星星发夹', price: 5, icon: '⭐', applySlot: 'crown', applyItemId: 'crown_star_moon' },
];

// ───────────────────── 魔法面包房常驻菜单 (§9.4) ─────────────────────
export interface BakeryMenuDef {
  id: string;
  en: string;
  zh: string;
  price: number;
  icon: string;
  color: string;
  recipeId?: string;
  /** 售出后的成品美术。与面包房制作、分餐用的 recipeId 分开。 */
  serving?: { dessertId?: string; icing?: string; boxed?: boolean; layers?: readonly string[] };
}

export const BAKERY_MENU: readonly BakeryMenuDef[] = [
  { id: 'pink_donut', en: 'Pink Donut', zh: '草莓甜甜圈', price: 4, icon: '🍩', color: '#F472B6', recipeId: 'donut' },
  { id: 'choco_donut', en: 'Choco Donut', zh: '巧克力甜甜圈', price: 5, icon: '🍩', color: '#92400E', recipeId: 'donut', serving: { icing: '#79442C' } },
  { id: 'berry_cupcake', en: 'Berry Cupcake', zh: '莓果纸杯蛋糕', price: 6, icon: '🧁', color: '#FB7185', recipeId: 'cupcake' },
  { id: 'rainbow_cake', en: 'Rainbow Cake', zh: '彩虹奶油蛋糕', price: 12, icon: '🎂', color: '#C084FC', recipeId: 'cake', serving: { layers: ['#F472B6', '#FDBA74', '#FDE047', '#6EE7B7', '#93C5FD', '#C4B5FD'] } },
  { id: 'milk_tea', en: 'Milk Tea', zh: '珍珠奶茶', price: 5, icon: '🍵', color: '#F59E0B', recipeId: 'milkshake', serving: { dessertId: 'milktea' } },
  { id: 'berry_smoothie', en: 'Berry Smoothie', zh: '莓果冰沙', price: 6, icon: '🥤', color: '#EC4899', recipeId: 'juice', serving: { dessertId: 'smoothie' } },
  { id: 'donut_box', en: 'Donut Box', zh: '礼盒装甜甜圈', price: 14, icon: '🎁', color: '#FBBF24', recipeId: 'donut', serving: { boxed: true } },
];
