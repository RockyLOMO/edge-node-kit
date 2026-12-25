/**
 * 统一物品目录、随身背包/双手装备、权威实体库存与容器流转内核（纯逻辑，零 DOM / 存储 / 网络依赖）。
 *
 * 前后端共同引用（game/src 与 server/src 共用同一套可信目录与守恒校验）：
 * - 单一可信目录：29 种超市 SKU（保留原 14 种价格 + 新增 14 种真实可消费品 + 付费面粉 flour）、
 *   21 道家常菜（原 17 个 ID 不变 + 白米饭 + 3 种创作组合）、
 *   7 种甜点、10 项美发服务、7 种物理包具定义与原有 9 种包皮肤映射；
 * - 双手 + 背部 + 独立钱包/手机槽：左手/右手各 1（含最多 2 个手持包），背部 1 个双肩包；
 *   推车/补货车/大箱/托盘等双手工具原子占用双手；禁止包套包与现金/存单混入普通包扩容；
 * - 位置唯一真相：商店货架（商店所有）→ 购物车（未付）→ 权威结账装包/领取台（玩家所有）→
 *   跨地图随身携带 → 家庭冰箱/食品柜/玩具箱/书架；购买便携商品绝不自动写入家庭冰箱；
 * - 双容器转移计划（单件/指定数量/批量/Store All/Take All）：先计算确定性合法子集与跳过原因，
 *   确认后原子提交，严禁 Math.min 静默截断；
 * - 食谱购物清单派生：严格区分家中可用、随身待收纳、购物车未付、尚缺数量与免费基础食材；
 * - 70 号缝纫材料（itemKind='material'）：6 种真实材料定义与价格，每格同物最多 10 件，可随身携带与装包，
 *   但不可食用、不进食谱/厨房托盘、不进冰箱与任何家庭容器；远端材料不可直接消费。
 */

import {
  FASHION_MATERIAL_IDS,
  FASHION_MATERIAL_NAMES,
  FASHION_MATERIAL_PRICES,
  fashionMaterialPrice,
  isFashionMaterialId,
  type FashionMaterialId,
  type FashionMaterialPriceOverrides,
} from '../actor/fashionDesign.ts';

// ───────────────────── 标签、单位与动作能力 ─────────────────────

export type ItemTag =
  | 'food'
  | 'fresh'
  | 'drink'
  | 'dry_food'
  | 'ready_to_eat'
  | 'pet_food'
  | 'cook_ingredient'
  | 'cooked_dish'
  | 'dessert'
  | 'toy'
  | 'book'
  | 'clothing'
  | 'tool'
  | 'material'
  | 'bag'
  | 'trash';

export type ItemUnitKind = 'piece' | 'pack' | 'bottle' | 'carton' | 'loaf' | 'bag' | 'bunch' | 'bowl';

export type DeliveryKind = 'portable' | 'home_delivery' | 'service';

export type HomeStorageContainerId = 'fridge' | 'pantry_cabinet' | 'toybox' | 'bookshelf' | 'dining_table';

export type GripSlot = 'left_hand' | 'right_hand' | 'back' | 'wallet' | 'phone';
export type EquipmentSlot = 'left_hand' | 'right_hand' | 'back';
export type HandSlot = 'left_hand' | 'right_hand';

export type ItemActionId =
  | 'pick_up'
  | 'put_down'
  | 'store'
  | 'take_out'
  | 'equip'
  | 'unequip'
  | 'eat'
  | 'drink'
  | 'read'
  | 'use'
  | 'play'
  | 'give'
  | 'discard'
  | 'return'
  | 'inspect';

export type SupermarketZoneId = 'produce' | 'meat' | 'seafood' | 'dairy' | 'grocery';

export interface SupermarketSkuDef {
  readonly id: string;
  readonly zone: SupermarketZoneId;
  readonly en: string;
  readonly pluralEn: string;
  readonly zh: string;
  readonly price: number;
  readonly icon: string;
  readonly color: string;
  readonly assetId: string;
  readonly unitKind: ItemUnitKind;
  readonly sizeUnits: 1 | 2 | 3;
  readonly storageTarget: 'fridge' | 'pantry_cabinet';
  readonly tags: readonly ItemTag[];
  readonly readyToEat: boolean;
  readonly isDrink?: boolean;
  readonly petEdible?: boolean;
  readonly deliveryKind: 'portable';
}

/**
 * 29 种星光超市权威可购买商品目录（66 号 §2）：
 * - 前 14 种严格保留原有 ID、区属与价格；
 * - 新增 14 种全部实装并具备明确用途（9 道新家常菜 + 瓶装水/水果/酸奶/面包即食）；
 * - 第 29 种 `flour` 面粉必须购买（3 币/袋，常温食品柜），不再是免费厨房原料；
 * - 付费瓶装水使用 `bottled_water`（与免费厨房基础水 `staple:water` 严格隔离；免费仅自来水）。
 */
export const SUPERMARKET_SKU_CATALOG: readonly SupermarketSkuDef[] = [
  // ── 原有 14 种（价格严禁改动）──
  {
    id: 'apple',
    zone: 'produce',
    en: 'Apple',
    pluralEn: 'apples',
    zh: '苹果',
    price: 3,
    icon: '🍎',
    color: '#EF4444',
    assetId: 'sku.apple',
    unitKind: 'piece',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'ready_to_eat', 'cook_ingredient', 'pet_food'],
    readyToEat: true,
    petEdible: true,
    deliveryKind: 'portable',
  },
  {
    id: 'carrot',
    zone: 'produce',
    en: 'Carrot',
    pluralEn: 'carrots',
    zh: '胡萝卜',
    price: 2,
    icon: '🥕',
    color: '#F97316',
    assetId: 'sku.carrot',
    unitKind: 'piece',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'ready_to_eat', 'cook_ingredient', 'pet_food'],
    readyToEat: true,
    petEdible: true,
    deliveryKind: 'portable',
  },
  {
    id: 'tomato',
    zone: 'produce',
    en: 'Tomato',
    pluralEn: 'tomatoes',
    zh: '番茄',
    price: 3,
    icon: '🍅',
    color: '#F43F5E',
    assetId: 'sku.tomato',
    unitKind: 'piece',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'ready_to_eat', 'cook_ingredient'],
    readyToEat: true,
    deliveryKind: 'portable',
  },
  {
    id: 'strawberry',
    zone: 'produce',
    en: 'Strawberry',
    pluralEn: 'strawberries',
    zh: '草莓',
    price: 4,
    icon: '🍓',
    color: '#FB7185',
    assetId: 'sku.strawberry',
    unitKind: 'piece',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'ready_to_eat', 'cook_ingredient'],
    readyToEat: true,
    deliveryKind: 'portable',
  },
  {
    id: 'banana',
    zone: 'produce',
    en: 'Banana',
    pluralEn: 'bananas',
    zh: '香蕉',
    price: 3,
    icon: '🍌',
    color: '#FACC15',
    assetId: 'sku.banana',
    unitKind: 'piece',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'ready_to_eat', 'cook_ingredient'],
    readyToEat: true,
    deliveryKind: 'portable',
  },
  {
    id: 'egg',
    zone: 'meat',
    en: 'Egg',
    pluralEn: 'eggs',
    zh: '鸡蛋',
    price: 2,
    icon: '🥚',
    color: '#FDE68A',
    assetId: 'sku.egg',
    unitKind: 'piece',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'cook_ingredient'],
    readyToEat: false,
    deliveryKind: 'portable',
  },
  {
    id: 'sausage',
    zone: 'meat',
    en: 'Sausage',
    pluralEn: 'sausages',
    zh: '香肠',
    price: 5,
    icon: '🌭',
    color: '#EA580C',
    assetId: 'sku.sausage',
    unitKind: 'pack',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'ready_to_eat', 'cook_ingredient'],
    readyToEat: true,
    deliveryKind: 'portable',
  },
  {
    id: 'chicken',
    zone: 'meat',
    en: 'Chicken',
    pluralEn: 'packs of chicken',
    zh: '鸡肉',
    price: 8,
    icon: '🍗',
    color: '#D97706',
    assetId: 'sku.chicken',
    unitKind: 'pack',
    sizeUnits: 2,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'cook_ingredient', 'pet_food'],
    readyToEat: false,
    petEdible: true,
    deliveryKind: 'portable',
  },
  {
    id: 'fish',
    zone: 'seafood',
    en: 'Fish',
    pluralEn: 'fish',
    zh: '鲜鱼',
    price: 7,
    icon: '🐟',
    color: '#38BDF8',
    assetId: 'sku.fish',
    unitKind: 'piece',
    sizeUnits: 2,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'cook_ingredient', 'pet_food'],
    readyToEat: false,
    petEdible: true,
    deliveryKind: 'portable',
  },
  {
    id: 'shrimp',
    zone: 'seafood',
    en: 'Shrimp',
    pluralEn: 'packs of shrimp',
    zh: '大虾',
    price: 9,
    icon: '🦐',
    color: '#FB923C',
    assetId: 'sku.shrimp',
    unitKind: 'pack',
    sizeUnits: 2,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'cook_ingredient', 'pet_food'],
    readyToEat: false,
    petEdible: true,
    deliveryKind: 'portable',
  },
  {
    id: 'dried_fish',
    zone: 'seafood',
    en: 'Dried Fish',
    pluralEn: 'packs of dried fish',
    zh: '小鱼干',
    price: 4,
    icon: '🐠',
    color: '#60A5FA',
    assetId: 'sku.dried_fish',
    unitKind: 'pack',
    sizeUnits: 1,
    storageTarget: 'pantry_cabinet',
    tags: ['food', 'dry_food', 'ready_to_eat', 'cook_ingredient', 'pet_food'],
    readyToEat: true,
    petEdible: true,
    deliveryKind: 'portable',
  },
  {
    id: 'milk',
    zone: 'dairy',
    en: 'Milk',
    pluralEn: 'cartons of milk',
    zh: '牛奶',
    price: 5,
    icon: '🥛',
    color: '#E0F2FE',
    assetId: 'sku.milk',
    unitKind: 'carton',
    sizeUnits: 2,
    storageTarget: 'fridge',
    tags: ['food', 'drink', 'fresh', 'ready_to_eat', 'cook_ingredient', 'pet_food'],
    readyToEat: true,
    isDrink: true,
    petEdible: true,
    deliveryKind: 'portable',
  },
  {
    id: 'cheese',
    zone: 'dairy',
    en: 'Cheese',
    pluralEn: 'packs of cheese',
    zh: '奶酪',
    price: 6,
    icon: '🧀',
    color: '#FBBF24',
    assetId: 'sku.cheese',
    unitKind: 'pack',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'ready_to_eat', 'cook_ingredient'],
    readyToEat: true,
    deliveryKind: 'portable',
  },
  {
    id: 'orange_juice',
    zone: 'dairy',
    en: 'Orange Juice',
    pluralEn: 'bottles of orange juice',
    zh: '橙汁',
    price: 4,
    icon: '🧃',
    color: '#FB923C',
    assetId: 'sku.orange_juice',
    unitKind: 'bottle',
    sizeUnits: 2,
    storageTarget: 'fridge',
    tags: ['food', 'drink', 'fresh', 'ready_to_eat'],
    readyToEat: true,
    isDrink: true,
    deliveryKind: 'portable',
  },

  // ── 新增 14 种（Doc 38 §9.2 & §16.4 全实装）──
  {
    id: 'pear',
    zone: 'produce',
    en: 'Pear',
    pluralEn: 'pears',
    zh: '梨',
    price: 3,
    icon: '🍐',
    color: '#A3E635',
    assetId: 'sku.pear',
    unitKind: 'piece',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'ready_to_eat', 'cook_ingredient'],
    readyToEat: true,
    deliveryKind: 'portable',
  },
  {
    id: 'grape',
    zone: 'produce',
    en: 'Grapes',
    pluralEn: 'bunches of grapes',
    zh: '葡萄',
    price: 4,
    icon: '🍇',
    color: '#9333EA',
    assetId: 'sku.grape',
    unitKind: 'bunch',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'ready_to_eat', 'cook_ingredient'],
    readyToEat: true,
    deliveryKind: 'portable',
  },
  {
    id: 'cucumber',
    zone: 'produce',
    en: 'Cucumber',
    pluralEn: 'cucumbers',
    zh: '黄瓜',
    price: 2,
    icon: '🥒',
    color: '#22C55E',
    assetId: 'sku.cucumber',
    unitKind: 'piece',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'ready_to_eat', 'cook_ingredient'],
    readyToEat: true,
    deliveryKind: 'portable',
  },
  {
    id: 'potato',
    zone: 'produce',
    en: 'Potato',
    pluralEn: 'potatoes',
    zh: '土豆',
    price: 2,
    icon: '🥔',
    color: '#CA8A04',
    assetId: 'sku.potato',
    unitKind: 'piece',
    sizeUnits: 1,
    storageTarget: 'pantry_cabinet',
    tags: ['food', 'fresh', 'cook_ingredient'],
    readyToEat: false,
    deliveryKind: 'portable',
  },
  {
    id: 'broccoli',
    zone: 'produce',
    en: 'Broccoli',
    pluralEn: 'heads of broccoli',
    zh: '西兰花',
    price: 3,
    icon: '🥦',
    color: '#16A34A',
    assetId: 'sku.broccoli',
    unitKind: 'piece',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'cook_ingredient'],
    readyToEat: false,
    deliveryKind: 'portable',
  },
  {
    id: 'pork',
    zone: 'meat',
    en: 'Pork',
    pluralEn: 'packs of pork',
    zh: '猪肉',
    price: 8,
    icon: '🥩',
    color: '#F472B6',
    assetId: 'sku.pork',
    unitKind: 'pack',
    sizeUnits: 2,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'cook_ingredient'],
    readyToEat: false,
    deliveryKind: 'portable',
  },
  {
    id: 'beef',
    zone: 'meat',
    en: 'Beef',
    pluralEn: 'packs of beef',
    zh: '牛肉',
    price: 10,
    icon: '🍖',
    color: '#B91C1C',
    assetId: 'sku.beef',
    unitKind: 'pack',
    sizeUnits: 2,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'cook_ingredient'],
    readyToEat: false,
    deliveryKind: 'portable',
  },
  {
    id: 'salmon',
    zone: 'seafood',
    en: 'Salmon',
    pluralEn: 'packs of salmon',
    zh: '三文鱼',
    price: 9,
    icon: '🍣',
    color: '#FB7185',
    assetId: 'sku.salmon',
    unitKind: 'pack',
    sizeUnits: 2,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'cook_ingredient', 'pet_food'],
    readyToEat: false,
    petEdible: true,
    deliveryKind: 'portable',
  },
  {
    id: 'crab',
    zone: 'seafood',
    en: 'Crab',
    pluralEn: 'crabs',
    zh: '螃蟹',
    price: 10,
    icon: '🦀',
    color: '#EF4444',
    assetId: 'sku.crab',
    unitKind: 'piece',
    sizeUnits: 2,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'cook_ingredient'],
    readyToEat: false,
    deliveryKind: 'portable',
  },
  {
    id: 'yogurt',
    zone: 'dairy',
    en: 'Yogurt',
    pluralEn: 'cups of yogurt',
    zh: '酸奶',
    price: 4,
    icon: '🍨',
    color: '#F5D0FE',
    assetId: 'sku.yogurt',
    unitKind: 'pack',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'fresh', 'ready_to_eat', 'cook_ingredient'],
    readyToEat: true,
    deliveryKind: 'portable',
  },
  {
    id: 'bottled_water',
    zone: 'dairy',
    en: 'Bottled Water',
    pluralEn: 'bottles of water',
    zh: '瓶装水',
    price: 2,
    icon: '💧',
    color: '#38BDF8',
    assetId: 'sku.bottled_water',
    unitKind: 'bottle',
    sizeUnits: 1,
    storageTarget: 'fridge',
    tags: ['food', 'drink', 'ready_to_eat'],
    readyToEat: true,
    isDrink: true,
    deliveryKind: 'portable',
  },
  {
    id: 'bread',
    zone: 'grocery',
    en: 'Bread',
    pluralEn: 'loaves of bread',
    zh: '面包',
    price: 4,
    icon: '🍞',
    color: '#D97706',
    assetId: 'sku.bread',
    unitKind: 'loaf',
    sizeUnits: 2,
    storageTarget: 'pantry_cabinet',
    tags: ['food', 'dry_food', 'ready_to_eat', 'cook_ingredient'],
    readyToEat: true,
    deliveryKind: 'portable',
  },
  {
    id: 'rice',
    zone: 'grocery',
    en: 'Rice',
    pluralEn: 'bags of rice',
    zh: '大米',
    price: 5,
    icon: '🍚',
    color: '#F8FAFC',
    assetId: 'sku.rice',
    unitKind: 'bag',
    sizeUnits: 2,
    storageTarget: 'pantry_cabinet',
    tags: ['food', 'dry_food', 'cook_ingredient'],
    readyToEat: false,
    deliveryKind: 'portable',
  },
  {
    id: 'noodles',
    zone: 'grocery',
    en: 'Noodles',
    pluralEn: 'packs of noodles',
    zh: '面条',
    price: 4,
    icon: '🍜',
    color: '#FDE047',
    assetId: 'sku.noodles',
    unitKind: 'pack',
    sizeUnits: 2,
    storageTarget: 'pantry_cabinet',
    tags: ['food', 'dry_food', 'cook_ingredient'],
    readyToEat: false,
    deliveryKind: 'portable',
  },
  {
    id: 'flour',
    zone: 'grocery',
    en: 'Flour',
    pluralEn: 'bags of flour',
    zh: '面粉',
    price: 3,
    icon: '🌾',
    color: '#FFF4D6',
    assetId: 'sku.flour',
    unitKind: 'bag',
    sizeUnits: 1,
    storageTarget: 'pantry_cabinet',
    tags: ['food', 'dry_food', 'cook_ingredient'],
    readyToEat: false,
    deliveryKind: 'portable',
  },
];

export const SUPERMARKET_SKU_MAP: ReadonlyMap<string, SupermarketSkuDef> = new Map(
  SUPERMARKET_SKU_CATALOG.map((s) => [s.id, s]),
);

/** 解析付费 SKU（兼容历史/草案别名 'water' -> 'bottled_water'，绝不混同免费 'staple:water'） */
export function resolveSupermarketSku(rawId: string): SupermarketSkuDef | undefined {
  if (rawId === 'water') return SUPERMARKET_SKU_MAP.get('bottled_water');
  return SUPERMARKET_SKU_MAP.get(rawId);
}

const EN_NUM_WORDS = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
] as const;

function englishCountWord(n: number): string {
  return n < EN_NUM_WORDS.length ? EN_NUM_WORDS[n] : String(n);
}

/** 自然英语材料数量表达（布片/线板/装饰包/花纸量词自然准确） */
export function formatMaterialQuantityEn(id: FashionMaterialId, qty: number): string {
  const n = Math.max(1, Math.floor(Number.isFinite(qty) ? qty : 1));
  const unitSingular: Record<FashionMaterialId, string> = {
    fabric_cotton: 'piece of cotton fabric',
    fabric_denim: 'piece of denim fabric',
    fabric_satin: 'piece of satin fabric',
    thread_card: 'card of thread',
    trim_pack: 'pack of trims',
    wrap_sheet: 'sheet of wrapping paper',
  };
  if (n === 1) return `one ${unitSingular[id]}`;
  return `${englishCountWord(n)} ${unitPluralEn(id)}`;
}

function unitPluralEn(id: FashionMaterialId): string {
  return FASHION_MATERIAL_DEF_MAP.get(id)?.pluralEn ?? id;
}

/** 自然英语数量表达（禁止 two waters 等不自然拼句） */
export function formatSkuQuantityEn(skuId: string, qty: number): string {
  if (isFashionMaterialId(skuId)) return formatMaterialQuantityEn(skuId, qty);
  const n = Math.max(1, Math.floor(qty));
  const def = resolveSupermarketSku(skuId);
  if (!def) return `${n} ${skuId}`;
  const numWords = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  const word = n < numWords.length ? numWords[n] : String(n);
  if (n === 1) {
    switch (def.unitKind) {
      case 'pack':
        return `one pack of ${def.en.toLowerCase()}`;
      case 'bottle':
        return def.id === 'bottled_water' ? 'one bottle of water' : `one bottle of ${def.en.toLowerCase()}`;
      case 'carton':
        return `one carton of ${def.en.toLowerCase()}`;
      case 'loaf':
        return `one loaf of ${def.en.toLowerCase()}`;
      case 'bag':
        return `one bag of ${def.en.toLowerCase()}`;
      case 'bunch':
        return `one bunch of ${def.en.toLowerCase()}`;
      default:
        return `${/^[aeiou]/i.test(def.en) ? 'an' : 'a'} ${def.en.toLowerCase()}`;
    }
  }
  return `${word} ${def.pluralEn}`;
}

// ───────────────────── 21 道家常菜权威目录（原 17 个 ID 不变 + 白米饭 + 3 创作组合）─────────────────────

export interface HomeDishCatalogDef {
  readonly id: string;
  readonly key: `home:${string}`;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly assetId: string;
  readonly category: 'home' | 'drink' | 'pet';
  readonly ingredients: Readonly<Record<string, number>>;
  /** 免费厨房原料只允许自来水（取自水槽，不产生堆栈）；面粉等其余食材必须购买 */
  readonly freeStaples?: readonly 'water'[];
  readonly petFavorite?: boolean;
  readonly petSpecies?: readonly ('cat' | 'rabbit' | 'dog' | 'duck')[];
  readonly steps: readonly [string, string, string];
  readonly stepsZh: readonly [string, string, string];
  readonly sizeUnits: 1 | 2;
}

export const HOME_DISH_CATALOG: readonly HomeDishCatalogDef[] = [
  // ── 原有 8 道 ──
  {
    id: 'tomato_egg',
    key: 'home:tomato_egg',
    en: 'Tomato & Egg',
    zh: '番茄炒蛋',
    icon: '🍳',
    assetId: 'dish.tomato_egg',
    category: 'home',
    ingredients: { tomato: 1, egg: 1 },
    steps: ['Cut the tomato!', 'Beat the egg!', 'Cook it up!'],
    stepsZh: ['切好番茄', '打散鸡蛋', '热锅炒香'],
    sizeUnits: 1,
  },
  {
    id: 'fruit_salad',
    key: 'home:fruit_salad',
    en: 'Fruit Salad',
    zh: '鲜果沙拉',
    icon: '🥗',
    assetId: 'dish.fruit_salad',
    category: 'home',
    ingredients: { apple: 1, strawberry: 1 },
    steps: ['Wash the fruit!', 'Cut into pieces!', 'Mix it up!'],
    stepsZh: ['洗净水果', '切成小块', '拌匀装盘'],
    sizeUnits: 1,
  },
  {
    id: 'banana_milkshake',
    key: 'home:banana_milkshake',
    en: 'Banana Milkshake',
    zh: '香蕉奶昔',
    icon: '🥤',
    assetId: 'dish.banana_milkshake',
    category: 'drink',
    ingredients: { banana: 1, milk: 1 },
    steps: ['Peel the banana!', 'Pour the milk!', 'Blend it smooth!'],
    stepsZh: ['剥好香蕉', '倒入牛奶', '搅打顺滑'],
    sizeUnits: 1,
  },
  {
    id: 'carrot_soup',
    key: 'home:carrot_soup',
    en: 'Carrot Soup',
    zh: '胡萝卜浓汤',
    icon: '🥣',
    assetId: 'dish.carrot_soup',
    category: 'home',
    ingredients: { carrot: 1 },
    freeStaples: ['water'],
    steps: ['Chop the carrot!', 'Add fresh water!', 'Simmer the soup!'],
    stepsZh: ['切好胡萝卜', '加入清水', '小火熬煮浓汤'],
    sizeUnits: 1,
  },
  {
    id: 'pet_fish_feast',
    key: 'home:pet_fish_feast',
    en: 'Pet Fish Treat',
    zh: '宠物鲜鱼餐',
    icon: '🐟',
    assetId: 'dish.pet_fish_feast',
    category: 'pet',
    ingredients: { dried_fish: 1 },
    petFavorite: true,
    petSpecies: ['cat', 'dog', 'duck'],
    steps: ['Open dried fish!', 'Sprinkle sparkles!', 'Serve your pet!'],
    stepsZh: ['打开小鱼干', '摆盘点缀', '端给宠物享用'],
    sizeUnits: 1,
  },
  {
    id: 'sausage_pancake',
    key: 'home:sausage_pancake',
    en: 'Sausage Pancake',
    zh: '香肠松饼',
    icon: '🥞',
    assetId: 'dish.sausage_pancake',
    category: 'home',
    ingredients: { sausage: 1, egg: 1, flour: 1 },
    steps: ['Slice the sausage!', 'Mix flour and egg!', 'Flip the pancake!'],
    stepsZh: ['切好香肠', '调匀面粉和鸡蛋', '翻面煎熟松饼'],
    sizeUnits: 1,
  },
  {
    id: 'crispy_chicken',
    key: 'home:crispy_chicken',
    en: 'Cheesy Chicken',
    zh: '芝士烤鸡',
    icon: '🍗',
    assetId: 'dish.crispy_chicken',
    category: 'home',
    ingredients: { chicken: 1, cheese: 1 },
    steps: ['Season chicken!', 'Melt the cheese!', 'Bake golden!'],
    stepsZh: ['腌制鸡肉', '铺上香浓奶酪', '烤至金黄'],
    sizeUnits: 2,
  },
  {
    id: 'seafood_noodles',
    key: 'home:seafood_noodles',
    en: 'Seafood Noodles',
    zh: '海鲜面',
    icon: '🍜',
    assetId: 'dish.seafood_noodles',
    category: 'home',
    ingredients: { shrimp: 1, fish: 1, flour: 1 },
    freeStaples: ['water'],
    petFavorite: true,
    petSpecies: ['cat', 'dog'],
    steps: ['Prep the seafood!', 'Knead fresh noodles!', 'Cook warm soup!'],
    stepsZh: ['处理鲜鱼大虾', '揉好手工面条', '煮出鲜美海鲜面'],
    sizeUnits: 2,
  },

  // ── Doc 38 §16.4 新增 9 道（覆盖全部新增 14 SKU；66 号保留 ID 与目录）──
  {
    id: 'pear_grape_salad',
    key: 'home:pear_grape_salad',
    en: 'Pear & Grape Salad',
    zh: '梨葡萄沙拉',
    icon: '🍐',
    assetId: 'dish.pear_grape_salad',
    category: 'home',
    ingredients: { pear: 1, grape: 1 },
    steps: ['Wash the fruit.', 'Cut the pear.', 'Mix the fruit.'],
    stepsZh: ['洗净梨和葡萄', '把梨切成小块', '拌成清甜水果沙拉'],
    sizeUnits: 1,
  },
  {
    id: 'cucumber_salad',
    key: 'home:cucumber_salad',
    en: 'Cucumber Salad',
    zh: '黄瓜沙拉',
    icon: '🥒',
    assetId: 'dish.cucumber_salad',
    category: 'home',
    ingredients: { cucumber: 1 },
    steps: ['Wash the cucumber.', 'Slice it.', 'Serve the salad.'],
    stepsZh: ['洗净黄瓜', '切成薄片', '装盘端出爽口沙拉'],
    sizeUnits: 1,
  },
  {
    id: 'potato_broccoli_soup',
    key: 'home:potato_broccoli_soup',
    en: 'Potato & Broccoli Soup',
    zh: '土豆西兰花汤',
    icon: '🥦',
    assetId: 'dish.potato_broccoli_soup',
    category: 'home',
    ingredients: { potato: 1, broccoli: 1 },
    freeStaples: ['water'],
    steps: ['Chop the vegetables.', 'Add water.', 'Simmer the soup.'],
    stepsZh: ['切好土豆和西兰花', '加入免费基础清水', '小火炖出蔬菜浓汤'],
    sizeUnits: 1,
  },
  {
    id: 'pork_rice',
    key: 'home:pork_rice',
    en: 'Pork & Rice',
    zh: '猪肉饭',
    icon: '🍛',
    assetId: 'dish.pork_rice',
    category: 'home',
    ingredients: { pork: 1, rice: 1 },
    freeStaples: ['water'],
    steps: ['Prepare the pork.', 'Cook the rice.', 'Serve them together.'],
    stepsZh: ['处理鲜嫩猪肉', '蒸熟香喷喷米饭', '浇汁装盘一起享用'],
    sizeUnits: 2,
  },
  {
    id: 'beef_noodles',
    key: 'home:beef_noodles',
    en: 'Beef Noodles',
    zh: '牛肉面',
    icon: '🍲',
    assetId: 'dish.beef_noodles',
    category: 'home',
    ingredients: { beef: 1, noodles: 1 },
    freeStaples: ['water'],
    steps: ['Prepare the beef.', 'Boil the noodles.', 'Serve the noodles.'],
    stepsZh: ['慢炖香浓牛肉', '下锅煮好面条', '盛碗端出热乎牛肉面'],
    sizeUnits: 2,
  },
  {
    id: 'salmon_broccoli',
    key: 'home:salmon_broccoli',
    en: 'Salmon & Broccoli',
    zh: '三文鱼西兰花',
    icon: '🐟',
    assetId: 'dish.salmon_broccoli',
    category: 'home',
    ingredients: { salmon: 1, broccoli: 1 },
    freeStaples: ['water'],
    petFavorite: true,
    petSpecies: ['cat', 'dog'],
    steps: ['Prepare the salmon.', 'Cook the broccoli.', 'Cook and serve.'],
    stepsZh: ['准备三文鱼块', '焯熟翠绿西兰花', '香煎摆盘享用'],
    sizeUnits: 2,
  },
  {
    id: 'crab_rice',
    key: 'home:crab_rice',
    en: 'Crab Rice',
    zh: '螃蟹饭',
    icon: '🦀',
    assetId: 'dish.crab_rice',
    category: 'home',
    ingredients: { crab: 1, rice: 1 },
    freeStaples: ['water'],
    steps: ['Prepare the crab.', 'Cook the rice.', 'Serve the dish.'],
    stepsZh: ['处理鲜美螃蟹', '焖煮香软米饭', '做成美味螃蟹饭'],
    sizeUnits: 2,
  },
  {
    id: 'yogurt_fruit_bowl',
    key: 'home:yogurt_fruit_bowl',
    en: 'Yogurt Fruit Bowl',
    zh: '酸奶水果碗',
    icon: '🍨',
    assetId: 'dish.yogurt_fruit_bowl',
    category: 'home',
    ingredients: { yogurt: 1, grape: 1 },
    steps: ['Put the yogurt in a bowl.', 'Add the grapes.', 'Mix gently.'],
    stepsZh: ['把酸奶盛入碗中', '撒上新鲜葡萄', '轻轻拌匀'],
    sizeUnits: 1,
  },
  {
    id: 'bread_cheese_sandwich',
    key: 'home:bread_cheese_sandwich',
    en: 'Bread & Cheese Sandwich',
    zh: '面包芝士三明治',
    icon: '🥪',
    assetId: 'dish.bread_cheese_sandwich',
    category: 'home',
    ingredients: { bread: 1, cheese: 1 },
    steps: ['Slice the bread.', 'Add the cheese.', 'Make a sandwich.'],
    stepsZh: ['切好松软面包', '夹入香浓芝士片', '叠成美味三明治'],
    sizeUnits: 1,
  },

  // ── 66 号 §5 新增 4 个家庭结果（白米饭 + 3 种创作组合，共 21 个）──
  {
    id: 'steamed_rice',
    key: 'home:steamed_rice',
    en: 'Steamed Rice',
    zh: '白米饭',
    icon: '🍚',
    assetId: 'dish.steamed_rice',
    category: 'home',
    ingredients: { rice: 1 },
    freeStaples: ['water'],
    steps: ['Rinse the rice!', 'Cook the rice!', 'Fluff and serve!'],
    stepsZh: ['淘洗大米', '加水煮熟', '翻松盛饭'],
    sizeUnits: 1,
  },
  {
    id: 'berry_banana_shake',
    key: 'home:berry_banana_shake',
    en: 'Strawberry Banana Shake',
    zh: '草莓香蕉奶昔',
    icon: '🥤',
    assetId: 'dish.berry_banana_shake',
    category: 'drink',
    ingredients: { strawberry: 1, banana: 1, milk: 1 },
    steps: ['Wash and slice!', 'Add banana and milk!', 'Blend it pink!'],
    stepsZh: ['洗净草莓切好', '加入香蕉和牛奶', '搅打淡粉奶昔'],
    sizeUnits: 1,
  },
  {
    id: 'egg_cheese_sandwich',
    key: 'home:egg_cheese_sandwich',
    en: 'Egg and Cheese Sandwich',
    zh: '鸡蛋芝士三明治',
    icon: '🥪',
    assetId: 'dish.egg_cheese_sandwich',
    category: 'home',
    ingredients: { bread: 1, cheese: 1, egg: 1 },
    steps: ['Slice the bread!', 'Fry the egg!', 'Stack and slice!'],
    stepsZh: ['切好面包', '煎熟鸡蛋', '夹芝士对角切开'],
    sizeUnits: 2,
  },
  {
    id: 'carrot_egg_rice',
    key: 'home:carrot_egg_rice',
    en: 'Carrot Egg Fried Rice',
    zh: '胡萝卜蛋炒饭',
    icon: '🍛',
    assetId: 'dish.carrot_egg_rice',
    category: 'home',
    ingredients: { carrot: 1, egg: 1, rice: 1 },
    freeStaples: ['water'],
    steps: ['Cook the rice!', 'Fry egg and carrot!', 'Mix rice together!'],
    stepsZh: ['煮好米饭', '炒蛋和胡萝卜', '倒饭合炒出锅'],
    sizeUnits: 2,
  },
];

export const HOME_DISH_MAP: ReadonlyMap<string, HomeDishCatalogDef> = new Map(
  HOME_DISH_CATALOG.map((d) => [d.id, d]),
);

export const BAKERY_TREAT_PRICES: Readonly<Record<string, number>> = {
  pink_donut: 4,
  choco_donut: 5,
  berry_cupcake: 6,
  rainbow_cake: 12,
  milk_tea: 5,
  berry_smoothie: 6,
  donut_box: 14,
};

export const HAIR_SERVICE_PRICES: Readonly<Record<string, number>> = {
  wash_bubble: 4,
  wash_mask: 6,
  wash_dry: 3,
  style_twin: 6,
  style_braids: 8,
  style_waves: 10,
  dye_pink: 8,
  dye_rainbow: 12,
  clip_bow: 3,
  clip_star: 5,
};

// ───────────────────── 7 种物理包具 + 9 种既有包皮肤 ─────────────────────

export type BagDefId =
  | 'carry.handbag.small'
  | 'carry.handbag.large'
  | 'carry.canvas.tote'
  | 'carry.shopping_bag'
  | 'carry.basket'
  | 'carry.backpack.basic'
  | 'carry.backpack.large';

export interface BagDef {
  readonly id: BagDefId;
  readonly en: string;
  readonly zh: string;
  readonly grip: 'one_hand' | 'back';
  readonly allowedSlots: readonly EquipmentSlot[];
  readonly capacityUnits: number;
  readonly price: number;
  readonly defaultColor: string;
  readonly accentColor: string;
  readonly starter?: boolean;
  readonly attachmentAssetId: string;
}

export const BAG_CATALOG: readonly BagDef[] = [
  {
    id: 'carry.handbag.small',
    en: 'Handbag',
    zh: '手提包',
    grip: 'one_hand',
    allowedSlots: ['left_hand', 'right_hand'],
    capacityUnits: 4,
    price: 8,
    defaultColor: '#FF6FA8',
    accentColor: '#FEF08A',
    attachmentAssetId: 'carry.handbag.small',
  },
  {
    id: 'carry.handbag.large',
    en: 'Large Handbag',
    zh: '大手提包',
    grip: 'one_hand',
    allowedSlots: ['left_hand', 'right_hand'],
    capacityUnits: 8,
    price: 18,
    defaultColor: '#A78BFA',
    accentColor: '#FCE7F3',
    attachmentAssetId: 'carry.handbag.large',
  },
  {
    id: 'carry.canvas.tote',
    en: 'Canvas Tote',
    zh: '帆布包',
    grip: 'one_hand',
    allowedSlots: ['left_hand', 'right_hand'],
    capacityUnits: 12,
    price: 16,
    defaultColor: '#F5E6D3',
    accentColor: '#F472B6',
    starter: true,
    attachmentAssetId: 'carry.canvas.tote',
  },
  {
    id: 'carry.shopping_bag',
    en: 'Shopping Bag',
    zh: '环保购物袋',
    grip: 'one_hand',
    allowedSlots: ['left_hand', 'right_hand'],
    capacityUnits: 8,
    price: 1,
    defaultColor: '#86EFAC',
    accentColor: '#15803D',
    attachmentAssetId: 'carry.shopping_bag',
  },
  {
    id: 'carry.basket',
    en: 'Basket',
    zh: '提篮',
    grip: 'one_hand',
    allowedSlots: ['left_hand', 'right_hand'],
    capacityUnits: 8,
    price: 18,
    defaultColor: '#FCD34D',
    accentColor: '#B45309',
    attachmentAssetId: 'carry.basket',
  },
  {
    id: 'carry.backpack.basic',
    en: 'Backpack',
    zh: '双肩包',
    grip: 'back',
    allowedSlots: ['back'],
    capacityUnits: 16,
    price: 0,
    defaultColor: '#F472B6',
    accentColor: '#FEF08A',
    starter: true,
    attachmentAssetId: 'carry.backpack.basic',
  },
  {
    id: 'carry.backpack.large',
    en: 'Large Backpack',
    zh: '大双肩包',
    grip: 'back',
    allowedSlots: ['back'],
    capacityUnits: 24,
    price: 32,
    defaultColor: '#60A5FA',
    accentColor: '#FDE047',
    attachmentAssetId: 'carry.backpack.large',
  },
];

export const BAG_DEF_MAP: ReadonlyMap<BagDefId, BagDef> = new Map(BAG_CATALOG.map((b) => [b.id, b]));

/** 加购环保购物袋附加费（权威单价读 carry.shopping_bag，数量与 buildCheckoutPackingPlan / 服务端一致夹在 0..2） */
export function checkoutShoppingBagFee(buyShoppingBags: number | undefined): number {
  const count = Math.max(0, Math.min(2, Math.floor(Number(buyShoppingBags ?? 0) || 0)));
  return count * (BAG_DEF_MAP.get('carry.shopping_bag')?.price ?? 1);
}

/** 原有 items.json 中 9 款 + Doc 40 新增 8 款可穿戴包包外观到真实物理包类型与配色的映射（统一真源，不双画，全部真实可用） */
export interface WearableBagSkinDef {
  readonly defId: BagDefId;
  readonly en: string;
  readonly zh: string;
  readonly color: string;
  readonly accent?: string;
}

export const WEARABLE_BAG_SKIN_MAP: Readonly<Record<string, WearableBagSkinDef>> = {
  // ── 原有 9 款包皮肤（恢复独立轮廓）──
  bag_heart: { defId: 'carry.handbag.small', en: 'Heart Bag', zh: '爱心小拎包', color: '#FB7185', accent: '#FFF1F2' },
  bag_star: { defId: 'carry.handbag.small', en: 'Star Bag', zh: '星星小包', color: '#FDE047', accent: '#F59E0B' },
  bag_basket: { defId: 'carry.basket', en: 'Flower Basket', zh: '鲜花小提篮', color: '#F59E0B', accent: '#FB7185' },
  bag_shell: { defId: 'carry.handbag.large', en: 'Shell Bag', zh: '贝壳包', color: '#F472B6', accent: '#FDF2F8' },
  bag_kitten: { defId: 'carry.handbag.large', en: 'Kitten Bag', zh: '小猫包', color: '#FBBF24', accent: '#FFF7ED' },
  bag_cloud: { defId: 'carry.handbag.large', en: 'Cloud Bag', zh: '云朵包', color: '#BAE6FD', accent: '#FFFFFF' },
  bag_candy: { defId: 'carry.handbag.large', en: 'Candy Bag', zh: '糖果包', color: '#E879F9', accent: '#FDE047' },
  bag_bunny: { defId: 'carry.handbag.small', en: 'Bunny Bag', zh: '小兔手提包', color: '#FFE4E6', accent: '#EC4899' },
  bag_ribbon: { defId: 'carry.handbag.small', en: 'Ribbon Bag', zh: '蝴蝶结小包', color: '#DDD6FE', accent: '#7C3AED' },
  // ── Doc 40 新增 8 款特色包包（6 款单手包/帆布包 + 2 款双肩包）──
  bag_strawberry: { defId: 'carry.handbag.small', en: 'Strawberry Bag', zh: '草莓包', color: '#FB7185', accent: '#4ADE80' },
  bag_butterfly: { defId: 'carry.handbag.small', en: 'Butterfly Bag', zh: '蝴蝶包', color: '#A78BFA', accent: '#FEF08A' },
  bag_teddy_bear: { defId: 'carry.handbag.small', en: 'Bear Bag', zh: '小熊包', color: '#C6976A', accent: '#FDE68A' },
  bag_pearl_purse: { defId: 'carry.handbag.small', en: 'Pearl Bag', zh: '珍珠包', color: '#FCE7F3', accent: '#FFFFFF' },
  bag_rainbow_tote: { defId: 'carry.canvas.tote', en: 'Rainbow Tote', zh: '彩虹帆布包', color: '#BAE6FD', accent: '#F472B6' },
  bag_daisy_tote: { defId: 'carry.canvas.tote', en: 'Daisy Bag', zh: '小雏菊包', color: '#FEF08A', accent: '#FFFFFF' },
  bag_unicorn_backpack: { defId: 'carry.backpack.basic', en: 'Unicorn Backpack', zh: '独角兽双肩包', color: '#E9D5FF', accent: '#F9A8D4' },
  bag_moon_backpack: { defId: 'carry.backpack.basic', en: 'Moon Backpack', zh: '月亮双肩包', color: '#93C5FD', accent: '#FEF08A' },
};

/** 向后兼容别名：指向完整 17 款可穿戴包包映射表 */
export const LEGACY_BAG_SKIN_MAP: Readonly<Record<string, WearableBagSkinDef>> = WEARABLE_BAG_SKIN_MAP;

/** 全部可握持服饰/手持物定义（原有 6 款魔杖 + Doc 40 新增 8 款手持物，占真实左/右手槽，非容器） */
export interface WearableHandheldDef {
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  readonly color: string;
  readonly accent: string;
  readonly free?: boolean;
}

export const WEARABLE_HANDHELD_MAP: Readonly<Record<string, WearableHandheldDef>> = {
  // ── 原有 6 款魔法棒 ──
  wand_star: { id: 'wand_star', en: 'Magic Wand', zh: '星星魔法棒', color: '#FBBF24', accent: '#FEF08A', free: true },
  wand_heart: { id: 'wand_heart', en: 'Heart Wand', zh: '爱心魔法棒', color: '#FB7185', accent: '#FFE4E6' },
  wand_rainbow: { id: 'wand_rainbow', en: 'Rainbow Wand', zh: '彩虹魔法棒', color: '#A855F7', accent: '#67E8F9' },
  wand_moon: { id: 'wand_moon', en: 'Moon Wand', zh: '月亮魔法棒', color: '#FBBF24', accent: '#FFF7ED' },
  wand_flower: { id: 'wand_flower', en: 'Flower Wand', zh: '花朵魔法棒', color: '#F472B6', accent: '#FDE047' },
  wand_snow: { id: 'wand_snow', en: 'Snowflake Wand', zh: '雪花魔法棒', color: '#38BDF8', accent: '#FFFFFF' },
  // ── Doc 40 新增 8 款手持物 ──
  wand_butterfly: { id: 'wand_butterfly', en: 'Butterfly Wand', zh: '蝴蝶魔法棒', color: '#F472B6', accent: '#C4B5FD' },
  wand_crystal: { id: 'wand_crystal', en: 'Crystal Wand', zh: '水晶魔法棒', color: '#C4B5FD', accent: '#E0E7FF' },
  handheld_flower_bouquet: { id: 'handheld_flower_bouquet', en: 'Flower Bouquet', zh: '小花束', color: '#FBCFE8', accent: '#FDE047' },
  handheld_teddy_plush: { id: 'handheld_teddy_plush', en: 'Plush Bear', zh: '小熊玩偶', color: '#C6976A', accent: '#FDE68A' },
  handheld_bubble_wand: { id: 'handheld_bubble_wand', en: 'Bubble Wand', zh: '泡泡棒', color: '#F472B6', accent: '#7DD3FC' },
  handheld_lace_fan: { id: 'handheld_lace_fan', en: 'Lace Fan', zh: '蕾丝扇子', color: '#FBCFE8', accent: '#FFFFFF' },
  handheld_star_lantern: { id: 'handheld_star_lantern', en: 'Star Lantern', zh: '星星灯笼', color: '#FDE68A', accent: '#D97706' },
  handheld_rainbow_pinwheel: { id: 'handheld_rainbow_pinwheel', en: 'Rainbow Pinwheel', zh: '彩虹风车', color: '#FB7185', accent: '#38BDF8' },
  // ── 55 号新增 8 款手持装饰（占真实左 / 右手槽；美术在 renderers/bagArt.ts，款式表是 HANDHELD_DESIGNS）──
  handheld_star_balloon: { id: 'handheld_star_balloon', en: 'Star balloon', zh: '星星气球', color: '#FDE047', accent: '#F59E0B' },
  handheld_toy_rocket: { id: 'handheld_toy_rocket', en: 'Toy rocket', zh: '玩具火箭', color: '#EF4444', accent: '#93C5FD' },
  handheld_toy_dinosaur: { id: 'handheld_toy_dinosaur', en: 'Toy dinosaur', zh: '玩具恐龙', color: '#34D399', accent: '#FBBF24' },
  handheld_toy_robot: { id: 'handheld_toy_robot', en: 'Toy robot', zh: '玩具机器人', color: '#60A5FA', accent: '#FDE047' },
  handheld_toy_mic: { id: 'handheld_toy_mic', en: 'Toy microphone', zh: '玩具麦克风', color: '#A78BFA', accent: '#F472B6' },
  handheld_ribbon_wand: { id: 'handheld_ribbon_wand', en: 'Ribbon wand', zh: '彩带魔法棒', color: '#38BDF8', accent: '#FDE047' },
  handheld_mini_kite: { id: 'handheld_mini_kite', en: 'Mini kite', zh: '小风筝', color: '#FB7185', accent: '#BAE6FD' },
  handheld_toy_drum: { id: 'handheld_toy_drum', en: 'Toy drum', zh: '玩具小鼓', color: '#F97316', accent: '#FDE68A' },
};

export function isWearableHandheldId(id: string | null | undefined): id is string {
  return Boolean(id && id in WEARABLE_HANDHELD_MAP);
}

// ───────────────────── 家庭容器容量规格 ─────────────────────

export interface HomeContainerSpec {
  readonly id: HomeStorageContainerId;
  readonly en: string;
  readonly zh: string;
  readonly capacityUnits: number;
  readonly acceptsKinds: readonly ('pantry' | 'treat' | 'toy' | 'book' | 'tool')[];
  readonly acceptsTags?: readonly ItemTag[];
}

export const HOME_CONTAINER_SPECS: Readonly<Record<HomeStorageContainerId, HomeContainerSpec>> = {
  fridge: {
    id: 'fridge',
    en: 'Fridge',
    zh: '冰箱',
    capacityUnits: 96,
    acceptsKinds: ['pantry', 'treat'],
    acceptsTags: ['food', 'fresh', 'drink', 'cooked_dish', 'dessert', 'ready_to_eat', 'cook_ingredient', 'pet_food'],
  },
  pantry_cabinet: {
    id: 'pantry_cabinet',
    en: 'Pantry Cabinet',
    zh: '食品柜',
    capacityUnits: 80,
    acceptsKinds: ['pantry', 'treat'],
    acceptsTags: ['dry_food', 'food', 'ready_to_eat', 'cook_ingredient', 'pet_food'],
  },
  toybox: {
    id: 'toybox',
    en: 'Toy Box',
    zh: '玩具箱',
    capacityUnits: 24,
    acceptsKinds: ['toy'],
    acceptsTags: ['toy'],
  },
  bookshelf: {
    id: 'bookshelf',
    en: 'Bookshelf',
    zh: '书架',
    capacityUnits: 20,
    acceptsKinds: ['book', 'toy'],
    acceptsTags: ['book', 'toy'],
  },
  dining_table: {
    id: 'dining_table',
    en: 'Dining Table',
    zh: '餐桌',
    capacityUnits: 12,
    acceptsKinds: ['treat', 'pantry'],
    acceptsTags: ['ready_to_eat', 'cooked_dish', 'dessert', 'drink'],
  },
};

// ───────────────────── 实体库存与握持数据模型 ─────────────────────

export type BagLocation =
  | { readonly kind: 'equipped'; readonly slot: EquipmentSlot }
  | { readonly kind: 'home_rack'; readonly mapId: 'home'; readonly rackId: string; readonly hookIndex?: 0 | 1; readonly hungAt?: number }
  | { readonly kind: 'home_storage'; readonly containerId: 'wardrobe' | 'bag_rack' }
  | { readonly kind: 'world'; readonly mapId: string; readonly x: number; readonly y: number }
  | { readonly kind: 'anchor'; readonly mapId: string; readonly ownerId: string; readonly anchorId: string }
  | { readonly kind: 'locker'; readonly mapId: string; readonly lockerId: string }
  | { readonly kind: 'cart_personal'; readonly mapId: 'supermarket'; readonly cartId: string };

export interface BagInstance {
  readonly instanceId: string;
  readonly defId: BagDefId;
  readonly skinId?: string;
  readonly ownerId: string;
  readonly location: BagLocation;
}

export type StackItemKind = 'pantry' | 'treat' | 'toy' | 'book' | 'tool' | 'material';

/** 需要真实装包（或放领取台）的栈类商品 kind；服饰/家具/主题/服务/包具走各自交付通道 */
export type PortableStackKind = 'pantry' | 'treat' | 'material';

export function isPortableStackKind(kind: unknown): kind is PortableStackKind {
  return kind === 'pantry' || kind === 'treat' || kind === 'material';
}

// ───────────────────── 70 号 §6：6 种缝纫/花纸材料（非食物、每格最多 10 件） ─────────────────────

/** 每格（每个 InventoryStack）同种材料最多叠 10 件 */
export const FASHION_MATERIAL_STACK_MAX = 10;

export type FashionMaterialUnitEn = 'piece' | 'card' | 'pack' | 'sheet';

export interface FashionMaterialItemDef {
  readonly id: FashionMaterialId;
  readonly itemKind: 'material';
  /** 超市杂货柜缝纫抽屉归属；不占普通食物 SKU 表 */
  readonly zone: 'grocery';
  /** 缝纫抽屉 2 行 × 3 列位置（按布片 3 → 线板 → 装饰包 → 花纸 顺序） */
  readonly drawerRow: 0 | 1;
  readonly drawerCol: 0 | 1 | 2;
  readonly en: string;
  readonly pluralEn: string;
  readonly zh: string;
  /** 默认单价（来自 FASHION_MATERIAL_PRICES）；实际售价须叠加 GM 规则，见 materialUnitPrice */
  readonly price: number;
  readonly icon: string;
  readonly color: string;
  readonly assetId: string;
  readonly unitKind: ItemUnitKind;
  readonly unitEn: FashionMaterialUnitEn;
  readonly sizeUnits: 1;
  readonly maxStack: typeof FASHION_MATERIAL_STACK_MAX;
  readonly tags: readonly ItemTag[];
  readonly readyToEat: false;
  readonly petEdible: false;
  readonly deliveryKind: 'portable';
}

interface MaterialDefSeed {
  readonly en: string;
  readonly pluralEn: string;
  readonly zh: string;
  readonly icon: string;
  readonly color: string;
  readonly unitKind: ItemUnitKind;
  readonly unitEn: FashionMaterialUnitEn;
}

const FASHION_MATERIAL_SEEDS: Readonly<Record<FashionMaterialId, MaterialDefSeed>> = {
  fabric_cotton: { en: 'Cotton Fabric', pluralEn: 'pieces of cotton fabric', zh: '棉布片', icon: '⬜', color: '#F6EFE2', unitKind: 'piece', unitEn: 'piece' },
  fabric_denim: { en: 'Denim Fabric', pluralEn: 'pieces of denim fabric', zh: '牛仔布片', icon: '🟦', color: '#4A6FA5', unitKind: 'piece', unitEn: 'piece' },
  fabric_satin: { en: 'Satin Fabric', pluralEn: 'pieces of satin fabric', zh: '缎面布片', icon: '🟨', color: '#F2B8C6', unitKind: 'piece', unitEn: 'piece' },
  thread_card: { en: 'Thread Card', pluralEn: 'cards of thread', zh: '线板', icon: '🧵', color: '#E88BA0', unitKind: 'piece', unitEn: 'card' },
  trim_pack: { en: 'Trim Pack', pluralEn: 'packs of trims', zh: '装饰包', icon: '🎀', color: '#CE9747', unitKind: 'pack', unitEn: 'pack' },
  wrap_sheet: { en: 'Wrapping Paper', pluralEn: 'sheets of wrapping paper', zh: '花纸', icon: '🎁', color: '#A7DECF', unitKind: 'piece', unitEn: 'sheet' },
};

/** 6 种材料唯一目录：顺序即 FASHION_MATERIAL_IDS 顺序（与抽屉 2×3 一一对应），不写入 SUPERMARKET_SKU_CATALOG */
export const FASHION_MATERIAL_CATALOG: readonly FashionMaterialItemDef[] = Object.freeze(
  FASHION_MATERIAL_IDS.map((id, index) => {
    const seed = FASHION_MATERIAL_SEEDS[id];
    return Object.freeze({
      id,
      itemKind: 'material' as const,
      zone: 'grocery' as const,
      drawerRow: (Math.floor(index / 3) === 0 ? 0 : 1) as 0 | 1,
      drawerCol: (index % 3) as 0 | 1 | 2,
      en: seed.en,
      pluralEn: seed.pluralEn,
      zh: FASHION_MATERIAL_NAMES[id][1] ?? seed.zh,
      price: FASHION_MATERIAL_PRICES[id],
      icon: seed.icon,
      color: seed.color,
      assetId: `sku.${id}`,
      unitKind: seed.unitKind,
      unitEn: seed.unitEn,
      sizeUnits: 1 as const,
      maxStack: FASHION_MATERIAL_STACK_MAX,
      tags: Object.freeze(['material' as const]),
      readyToEat: false as const,
      petEdible: false as const,
      deliveryKind: 'portable' as const,
    });
  }),
);

export const FASHION_MATERIAL_DEF_MAP: ReadonlyMap<FashionMaterialId, FashionMaterialItemDef> = new Map(
  FASHION_MATERIAL_CATALOG.map((d) => [d.id, d]),
);

export const FASHION_MATERIAL_BY_ID: Readonly<Record<FashionMaterialId, FashionMaterialItemDef>> = Object.freeze(
  Object.fromEntries(FASHION_MATERIAL_CATALOG.map((d) => [d.id, d])) as Record<FashionMaterialId, FashionMaterialItemDef>,
);

export function resolveFashionMaterial(id: unknown): FashionMaterialItemDef | undefined {
  return isFashionMaterialId(id) ? FASHION_MATERIAL_DEF_MAP.get(id) : undefined;
}

export function isFashionMaterialStack(stack: Pick<InventoryStack, 'itemKind' | 'sku'>): boolean {
  return stack.itemKind === 'material' && isFashionMaterialId(stack.sku);
}

/** 材料最终单价：共享目录默认价叠加 GM 合法单价（整数 1..10）；非材料 ID 返回 undefined，绝不返回客户端给的价格 */
export function materialUnitPrice(
  id: string,
  overrides?: FashionMaterialPriceOverrides | null,
): number | undefined {
  return isFashionMaterialId(id) ? fashionMaterialPrice(id, overrides) : undefined;
}

export function maxStackQuantityOf(itemKind: StackItemKind): number {
  return itemKind === 'material' ? FASHION_MATERIAL_STACK_MAX : 999;
}

// ───────────────────── 66 号 §6.1：厨房会话、托盘与作品外观类型 ─────────────────────

export type KitchenMode = 'guide' | 'solo' | 'create';
export type KitchenPhase = 'collect' | 'prepared' | 'cooked';
export type KitchenAnchor = 'fridge' | 'hands' | 'counter';

/** 托盘格子的原位置：只允许原 F/P/B/H（冰箱、食品柜、已装备包、手槽）；背包 id 和手槽 slot 不混用 */
export type KitchenTrayOrigin =
  | { readonly kind: 'home_container'; readonly containerId: 'fridge' | 'pantry_cabinet' }
  | { readonly kind: 'bag'; readonly bagId: string }
  | { readonly kind: 'hand'; readonly slot: HandSlot };

export interface KitchenTrayLine {
  readonly stackId: string;
  readonly origin: KitchenTrayOrigin;
  readonly originalStackId: string;
}

export interface KitchenSession {
  id: string;
  rev: number;
  mode: KitchenMode;
  /** `home:<id>`；create 未匹配时可为 null */
  recipeKey: string | null;
  phase: KitchenPhase;
  anchor: KitchenAnchor;
  lines: KitchenTrayLine[];
  /** 成品阶段指向唯一新成品栈 */
  outputId?: string;
  /** 服务端毫秒 */
  createdAt: number;
}

export interface DishLookPoint {
  x: number;
  y: number;
}

/** 成品外观（look 本身，不包 workId）；无对应工序的维度取 0，pieces 默认 4 */
export interface DishLook {
  plate: 0 | 1 | 2;
  pieces: 4 | 6;
  mix: 0 | 1;
  browning: 0 | 1;
  water: 0 | 1;
  points: DishLookPoint[];
}

/** InventoryStack.dishLook：仅 treat 的新菜、quantity=1；不同作品禁止按 SKU 合并 */
export interface StackDishLook {
  workId: string;
  look: DishLook;
}

export interface KitchenWork {
  workId: string;
  recipeKey: string;
  at: number;
  look: DishLook;
}

export type KitchenVisitStatus = 'invited' | 'seated' | 'served';

export interface KitchenVisit {
  id: string;
  npcId: string;
  status: KitchenVisitStatus;
  expiresAt: number;
}

export interface KitchenState {
  v: 1;
  session: KitchenSession | null;
  /** 只含 21 个合法 home:<id> key，0–999999 饱和 */
  counts: Record<string, number>;
  works: KitchenWork[];
  visit: KitchenVisit | null;
}

export const KITCHEN_TRAY_MAX_SLOTS = 6;
export const KITCHEN_TRAY_MAX_UNITS = 8;
export const KITCHEN_WORKS_MAX = 30;
export const KITCHEN_COUNT_MAX = 999999;

export type StackLocation =
  | { readonly kind: 'bag'; readonly bagId: string }
  | { readonly kind: 'hand'; readonly slot: HandSlot }
  | { readonly kind: 'home_container'; readonly containerId: HomeStorageContainerId }
  | { readonly kind: 'pickup_counter'; readonly mapId: string; readonly orderId: string }
  | { readonly kind: 'world'; readonly mapId: string; readonly x: number; readonly y: number }
  | { readonly kind: 'kitchen_tray'; readonly sessionId: string };

export interface InventoryStack {
  readonly stackId: string;
  readonly itemKind: StackItemKind;
  readonly sku: string;
  readonly quantity: number;
  readonly ownerId: string;
  readonly location: StackLocation;
  readonly dishLook?: StackDishLook;
}

export type HandHolding =
  | { readonly kind: 'bag'; readonly bagId: string }
  | { readonly kind: 'stack'; readonly stackId: string }
  | { readonly kind: 'scene_item'; readonly instanceId: string }
  | { readonly kind: 'umbrella'; readonly itemId: 'umbrella_basic'; readonly open: boolean }
  | { readonly kind: 'wand'; readonly itemId: string };

export interface TwoHandToolHolding {
  readonly kind: 'cart' | 'trolley' | 'tray' | 'box';
  readonly refId: string;
  readonly mapId: string;
}

export interface HomeDeliveryReceipt {
  readonly orderId: string;
  readonly kind: 'furniture' | 'theme' | 'item';
  readonly id: string;
  readonly qty: number;
  readonly deliveredAt: number;
}

export interface PhysicalInventoryState {
  revision: number;
  bags: BagInstance[];
  stacks: InventoryStack[];
  hands: {
    left_hand: HandHolding | null;
    right_hand: HandHolding | null;
    twoHandTool: TwoHandToolHolding | null;
  };
  backBagId: string | null;
  completedHomeRecipes: string[];
  selectedRecipeKey: string | null;
  firstUseGuidesDone: string[];
  deliveries: HomeDeliveryReceipt[];
  /** 66 号 §6.1 厨房会话/托盘/作品/计数与来客访问（受原子写保护；缺省按空初始化） */
  kitchenV1?: KitchenState;
}

export const STARTER_BACKPACK_ID = 'bag_starter_backpack';
export const STARTER_TOTE_ID = 'bag_starter_tote';
export const MAX_BAGS = 48;
export const MAX_STACKS = 120;
export const HOME_RACK_MAX_HOOKS = 2;

export function sizeUnitsOfItem(itemKind: StackItemKind, sku: string): number {
  if (itemKind === 'material') return 1;
  if (itemKind === 'pantry') return resolveSupermarketSku(sku)?.sizeUnits ?? 1;
  if (itemKind === 'treat') return HOME_DISH_MAP.get(sku)?.sizeUnits ?? 1;
  if (itemKind === 'book' || itemKind === 'tool') return 2;
  return 1;
}

export function tagsOfItem(itemKind: StackItemKind, sku: string): readonly ItemTag[] {
  if (itemKind === 'material') return ['material'];
  if (itemKind === 'pantry') return resolveSupermarketSku(sku)?.tags ?? ['food'];
  if (itemKind === 'treat') {
    if (HOME_DISH_MAP.has(sku)) {
      const dish = HOME_DISH_MAP.get(sku)!;
      const tags: ItemTag[] = ['food', 'cooked_dish', 'ready_to_eat'];
      if (dish.category === 'drink') tags.push('drink');
      if (dish.petFavorite) tags.push('pet_food');
      return tags;
    }
    return ['food', 'dessert', 'ready_to_eat'];
  }
  if (itemKind === 'toy') return ['toy'];
  if (itemKind === 'book') return ['book'];
  return ['tool'];
}

export function displayNameOfItem(itemKind: StackItemKind, sku: string): { en: string; zh: string; icon: string } {
  if (itemKind === 'material') {
    const def = resolveFashionMaterial(sku);
    if (def) return { en: def.en, zh: def.zh, icon: def.icon };
  }
  if (itemKind === 'pantry') {
    const def = resolveSupermarketSku(sku);
    if (def) return { en: def.en, zh: def.zh, icon: def.icon };
  }
  if (itemKind === 'treat') {
    const dish = HOME_DISH_MAP.get(sku);
    if (dish) return { en: dish.en, zh: dish.zh, icon: dish.icon };
    const bakeryNames: Record<string, { en: string; zh: string; icon: string }> = {
      pink_donut: { en: 'Pink Donut', zh: '草莓甜甜圈', icon: '🍩' },
      choco_donut: { en: 'Choco Donut', zh: '巧克力甜甜圈', icon: '🍩' },
      berry_cupcake: { en: 'Berry Cupcake', zh: '莓果纸杯蛋糕', icon: '🧁' },
      rainbow_cake: { en: 'Rainbow Cake', zh: '彩虹奶油蛋糕', icon: '🎂' },
      milk_tea: { en: 'Milk Tea', zh: '珍珠奶茶', icon: '🍵' },
      berry_smoothie: { en: 'Berry Smoothie', zh: '莓果冰沙', icon: '🥤' },
      donut_box: { en: 'Donut Box', zh: '礼盒装甜甜圈', icon: '🎁' },
    };
    if (bakeryNames[sku]) return bakeryNames[sku];
  }
  return { en: sku, zh: sku, icon: '📦' };
}

export function bagLabel(bag: BagInstance): { en: string; zh: string; capacityUnits: number; grip: 'one_hand' | 'back' } {
  const def = BAG_DEF_MAP.get(bag.defId) ?? BAG_CATALOG[0];
  const skin = bag.skinId ? LEGACY_BAG_SKIN_MAP[bag.skinId] : undefined;
  return {
    en: skin ? skin.en : def.en,
    zh: skin ? skin.zh : def.zh,
    capacityUnits: def.capacityUnits,
    grip: def.grip,
  };
}

/** 空厨房状态（66 号 §6.1）：无会话、无计数、无作品、无来客访问 */
export function defaultKitchenState(): KitchenState {
  return { v: 1, session: null, counts: {}, works: [], visit: null };
}

/** 合法的 21 个家庭结果 key（`home:<id>`） */
export function isHomeDishKey(key: unknown): key is `home:${string}` {
  return typeof key === 'string' && key.startsWith('home:') && HOME_DISH_MAP.has(key.slice('home:'.length));
}

/** 创建新角色默认实体库存：家中包架放置 1 个基础双肩包（16格）+ 1 个帆布包（12格），严格占满 2 个物理挂钩 */
export function defaultPhysicalInventory(characterId: string): PhysicalInventoryState {
  return {
    revision: 1,
    bags: [
      {
        instanceId: STARTER_BACKPACK_ID,
        defId: 'carry.backpack.basic',
        ownerId: characterId,
        location: { kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack', hookIndex: 0, hungAt: 1 },
      },
      {
        instanceId: STARTER_TOTE_ID,
        defId: 'carry.canvas.tote',
        ownerId: characterId,
        location: { kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack', hookIndex: 1, hungAt: 2 },
      },
    ],
    stacks: [],
    hands: { left_hand: null, right_hand: null, twoHandTool: null },
    backBagId: null,
    completedHomeRecipes: [],
    selectedRecipeKey: null,
    firstUseGuidesDone: [],
    deliveries: [],
    kitchenV1: defaultKitchenState(),
  };
}

function cloneDishLook(look: DishLook): DishLook {
  return {
    plate: look.plate,
    pieces: look.pieces,
    mix: look.mix,
    browning: look.browning,
    water: look.water,
    points: look.points.map((p) => ({ x: p.x, y: p.y })),
  };
}

function cloneKitchenState(kitchen: KitchenState): KitchenState {
  return {
    v: 1,
    session: kitchen.session
      ? {
          ...kitchen.session,
          lines: kitchen.session.lines.map((l) => ({
            stackId: l.stackId,
            origin: { ...l.origin } as KitchenTrayOrigin,
            originalStackId: l.originalStackId,
          })),
        }
      : null,
    counts: { ...kitchen.counts },
    works: kitchen.works.map((w) => ({ ...w, look: cloneDishLook(w.look) })),
    visit: kitchen.visit ? { ...kitchen.visit } : null,
  };
}

export function clonePhysicalInventory(state: PhysicalInventoryState): PhysicalInventoryState {
  return {
    revision: state.revision,
    bags: state.bags.map((b) => ({ ...b, location: { ...b.location } as BagLocation })),
    stacks: state.stacks.map((s) => ({
      ...s,
      location: { ...s.location } as StackLocation,
      ...(s.dishLook ? { dishLook: { workId: s.dishLook.workId, look: cloneDishLook(s.dishLook.look) } } : {}),
    })),
    hands: {
      left_hand: state.hands.left_hand ? { ...state.hands.left_hand } : null,
      right_hand: state.hands.right_hand ? { ...state.hands.right_hand } : null,
      twoHandTool: state.hands.twoHandTool ? { ...state.hands.twoHandTool } : null,
    },
    backBagId: state.backBagId,
    completedHomeRecipes: [...state.completedHomeRecipes],
    selectedRecipeKey: state.selectedRecipeKey,
    firstUseGuidesDone: [...state.firstUseGuidesDone],
    deliveries: state.deliveries.map((d) => ({ ...d })),
    ...(state.kitchenV1 ? { kitchenV1: cloneKitchenState(state.kitchenV1) } : {}),
  };
}

/** 安全整理/初始化实体库存（兼容缺字段与未知 SKU，并一次性承接旧档 pantry/treats 到家中冰箱/食品柜） */
export function normalizePhysicalInventory(
  raw: Partial<PhysicalInventoryState> | null | undefined,
  characterId: string,
  legacyPantry?: Record<string, number>,
  legacyTreats?: Record<string, number>,
  ownedItems?: readonly string[],
): PhysicalInventoryState {
  const fresh = !raw || !Array.isArray(raw.bags);
  const base = defaultPhysicalInventory(characterId);
  if (fresh) {
    // 一次性安全承接旧档家庭 pantry / treats 到家中容器（不改变数量，未知 SKU 跳过）
    let seq = 1;
    if (legacyPantry) {
      for (const [sku, qtyRaw] of Object.entries(legacyPantry)) {
        const def = resolveSupermarketSku(sku);
        const qty = Math.max(0, Math.min(99, Math.trunc(Number(qtyRaw) || 0)));
        // 66 号 §2.1：旧档不赠送面粉，历史免费面粉标识不得转成可交易库存
        if (!def || def.id === 'flour' || sku === 'flour' || qty <= 0) continue;
        base.stacks.push({
          stackId: `stk_mig_p_${seq++}`,
          itemKind: 'pantry',
          sku: def.id,
          quantity: qty,
          ownerId: characterId,
          location: { kind: 'home_container', containerId: def.storageTarget },
        });
      }
    }
    if (legacyTreats) {
      for (const [sku, qtyRaw] of Object.entries(legacyTreats)) {
        const qty = Math.max(0, Math.min(99, Math.trunc(Number(qtyRaw) || 0)));
        if (qty <= 0 || (!HOME_DISH_MAP.has(sku) && !(sku in BAKERY_TREAT_PRICES))) continue;
        base.stacks.push({
          stackId: `stk_mig_t_${seq++}`,
          itemKind: 'treat',
          sku,
          quantity: qty,
          ownerId: characterId,
          location: { kind: 'home_container', containerId: 'fridge' },
        });
      }
    }
    // 同步既有拥有的装饰包皮肤为真实收纳包实例（存放在家中衣柜/包架）
    if (ownedItems) {
      for (const itemId of ownedItems) {
        const skin = LEGACY_BAG_SKIN_MAP[itemId];
        if (!skin) continue;
        const bagId = `bag_skin_${itemId}`;
        if (base.bags.length < MAX_BAGS && !base.bags.some((b) => b.instanceId === bagId)) {
          base.bags.push({
            instanceId: bagId,
            defId: skin.defId,
            skinId: itemId,
            ownerId: characterId,
            location: { kind: 'home_storage', containerId: 'wardrobe' },
          });
        }
      }
    }
    const completed = normalizeCompletedHomeRecipes(raw?.completedHomeRecipes);
    base.completedHomeRecipes = completed;
    base.kitchenV1 = normalizeKitchenState(raw?.kitchenV1, completed, base.stacks);
    return base;
  }

  const seenBags = new Set<string>();
  const bags: BagInstance[] = [];
  for (const b of raw.bags ?? []) {
    if (!b || typeof b.instanceId !== 'string' || !b.instanceId || seenBags.has(b.instanceId)) continue;
    if (!BAG_DEF_MAP.has(b.defId)) continue;
    seenBags.add(b.instanceId);
    bags.push({
      instanceId: b.instanceId,
      defId: b.defId,
      ...(typeof b.skinId === 'string' && b.skinId ? { skinId: b.skinId } : {}),
      ownerId: characterId,
      location: sanitizeBagLocation(b.location),
    });
    if (bags.length >= MAX_BAGS) break;
  }
  // 确保默认基础双肩包与帆布包永不意外丢失
  for (const starter of base.bags) {
    if (!seenBags.has(starter.instanceId) && bags.length < MAX_BAGS) {
      bags.push(starter);
      seenBags.add(starter.instanceId);
    }
  }
  // 补齐新购入的皮肤包实例
  if (ownedItems) {
    for (const itemId of ownedItems) {
      const skin = LEGACY_BAG_SKIN_MAP[itemId];
      if (!skin) continue;
      if (!bags.some((b) => b.skinId === itemId) && bags.length < MAX_BAGS) {
        bags.push({
          instanceId: `bag_skin_${itemId}`,
          defId: skin.defId,
          skinId: itemId,
          ownerId: characterId,
          location: { kind: 'home_storage', containerId: 'wardrobe' },
        });
      }
    }
  }

  const validBagIds = new Set(bags.map((b) => b.instanceId));
  // bags 必含 starter 包，非空：材料绝不落入家中容器或厨房托盘，位置异常时回落到本人包内
  const materialFallbackBagId = bags[0].instanceId;
  const seenStacks = new Set<string>();
  const rawStackIds = new Set<string>(
    (Array.isArray(raw.stacks) ? raw.stacks : [])
      .map((s) => (s && typeof s.stackId === 'string' ? s.stackId : ''))
      .filter((id) => id.length > 0),
  );
  const stacks: InventoryStack[] = [];
  for (const st of (Array.isArray(raw.stacks) ? raw.stacks : [])) {
    if (!st || typeof st.stackId !== 'string' || !st.stackId || seenStacks.has(st.stackId)) continue;
    const qty = Math.trunc(Number(st.quantity) || 0);
    if (qty <= 0 || qty > 999) continue;
    const itemKind = st.itemKind;
    if (
      itemKind !== 'pantry' && itemKind !== 'treat' && itemKind !== 'toy'
      && itemKind !== 'book' && itemKind !== 'tool' && itemKind !== 'material'
    ) continue;
    let sku = String(st.sku || '');
    if (itemKind === 'pantry') {
      const resolved = resolveSupermarketSku(sku);
      if (!resolved) continue;
      sku = resolved.id;
    } else if (itemKind === 'material' && !isFashionMaterialId(sku)) {
      // 未知材料 ID 单独按新结构丢弃，不伪造材料资产
      continue;
    }
    let loc = sanitizeStackLocation(st.location, validBagIds);
    if (itemKind === 'material' && (loc.kind === 'home_container' || loc.kind === 'kitchen_tray')) {
      loc = { kind: 'bag', bagId: materialFallbackBagId };
    }
    const dishLook = normalizeStackDishLook(st.dishLook, itemKind, sku, qty);
    const stackCap = maxStackQuantityOf(itemKind);
    let remaining = qty;
    let part = 0;
    while (remaining > 0 && stacks.length < MAX_STACKS) {
      const chunk = Math.min(stackCap, remaining);
      let stackId = part === 0 ? st.stackId : `${st.stackId}_s${part}`;
      if (part > 0) {
        for (let salt = 1; seenStacks.has(stackId) || rawStackIds.has(stackId); salt++) {
          stackId = `${st.stackId}_s${part}_${salt}`;
        }
      }
      seenStacks.add(stackId);
      stacks.push({
        stackId,
        itemKind,
        sku,
        quantity: chunk,
        ownerId: characterId,
        location: { ...loc } as StackLocation,
        ...(dishLook && part === 0 ? { dishLook } : {}),
      });
      remaining -= chunk;
      part += 1;
    }
    if (stacks.length >= MAX_STACKS) break;
  }

  const completedHomeRecipes = normalizeCompletedHomeRecipes(raw.completedHomeRecipes);
  const kitchenV1 = normalizeKitchenState(raw.kitchenV1, completedHomeRecipes, stacks);
  // 携带厨房托盘使用现有 hands.twoHandTool；仅当它与当前会话、小屋和 anchor=hands 完全一致时保留
  const rawTwoHandTool = raw.hands?.twoHandTool;
  const trayTwoHandTool: TwoHandToolHolding | null =
    rawTwoHandTool &&
    rawTwoHandTool.kind === 'tray' &&
    rawTwoHandTool.mapId === 'home' &&
    kitchenV1.session?.anchor === 'hands' &&
    rawTwoHandTool.refId === kitchenV1.session.id
      ? { kind: 'tray', refId: kitchenV1.session.id, mapId: 'home' }
      : null;

  // 根据 bags 装备位置重建一致的 hands / backBagId
  let backBagId: string | null = null;
  let leftHand: HandHolding | null = null;
  let rightHand: HandHolding | null = null;
  for (const bag of bags) {
    if (bag.location.kind === 'equipped') {
      const def = BAG_DEF_MAP.get(bag.defId)!;
      if (bag.location.slot === 'back' && def.grip === 'back' && !backBagId) {
        backBagId = bag.instanceId;
      } else if (!trayTwoHandTool && bag.location.slot === 'left_hand' && def.grip === 'one_hand' && !leftHand) {
        leftHand = { kind: 'bag', bagId: bag.instanceId };
      } else if (!trayTwoHandTool && bag.location.slot === 'right_hand' && def.grip === 'one_hand' && !rightHand) {
        rightHand = { kind: 'bag', bagId: bag.instanceId };
      } else {
        // 重复冲突槽位（或双手正端着厨房托盘）安全回落到家内衣柜，绝不丢包/内容，也不挤占玄关 2 挂钩
        (bag as { location: BagLocation }).location = { kind: 'home_storage', containerId: 'wardrobe' };
      }
    }
  }
  // 规范化玄关挂架：最多 2 个物理挂钩，优先保留最近挂回的 2 只包；超出 2 只的旧档包安全回落到衣柜（包内物品完全保留）
  const rackBagsWithIndex = bags
    .map((bag, index) => ({ bag, index }))
    .filter(({ bag }) => bag.location.kind === 'home_rack');
  if (rackBagsWithIndex.length > 0) {
    const ordered = [...rackBagsWithIndex].sort((a, b) => {
      const ha = a.bag.location.kind === 'home_rack' ? (a.bag.location.hungAt ?? 0) : 0;
      const hb = b.bag.location.kind === 'home_rack' ? (b.bag.location.hungAt ?? 0) : 0;
      if (hb !== ha) return hb - ha;
      return a.index - b.index;
    });
    const kept = ordered.slice(0, HOME_RACK_MAX_HOOKS);
    const overflow = ordered.slice(HOME_RACK_MAX_HOOKS);
    const usedHooks = new Set<0 | 1>();
    for (const item of kept) {
      const loc = item.bag.location as Extract<BagLocation, { kind: 'home_rack' }>;
      let hook: 0 | 1 | undefined = loc.hookIndex === 0 || loc.hookIndex === 1 ? loc.hookIndex : undefined;
      if (hook !== undefined && usedHooks.has(hook)) hook = undefined;
      if (hook !== undefined) usedHooks.add(hook);
      (item.bag as { location: BagLocation }).location = {
        kind: 'home_rack',
        mapId: 'home',
        rackId: loc.rackId,
        ...(hook !== undefined ? { hookIndex: hook } : {}),
        ...(loc.hungAt !== undefined ? { hungAt: loc.hungAt } : {}),
      };
    }
    for (const item of kept) {
      const loc = item.bag.location as Extract<BagLocation, { kind: 'home_rack' }>;
      if (loc.hookIndex === undefined) {
        const freeHook: 0 | 1 = usedHooks.has(0) ? 1 : 0;
        usedHooks.add(freeHook);
        (item.bag as { location: BagLocation }).location = {
          ...loc,
          hookIndex: freeHook,
        };
      }
    }
    for (const item of overflow) {
      (item.bag as { location: BagLocation }).location = { kind: 'home_storage', containerId: 'wardrobe' };
    }
  }
  for (const st of stacks) {
    if (st.location.kind === 'hand') {
      if (!trayTwoHandTool && st.location.slot === 'left_hand' && !leftHand) {
        leftHand = { kind: 'stack', stackId: st.stackId };
      } else if (!trayTwoHandTool && st.location.slot === 'right_hand' && !rightHand) {
        rightHand = { kind: 'stack', stackId: st.stackId };
      } else {
        (st as { location: StackLocation }).location = st.itemKind === 'material'
          ? { kind: 'bag', bagId: materialFallbackBagId }
          : { kind: 'home_container', containerId: 'fridge' };
      }
    }
  }
  // 保留合法的手持场景小物或可握持饰品（校验合法 ID、所有权且不同时出现在双手）
  const ownedSet = ownedItems ? new Set(ownedItems) : null;
  const isValidHandheld = (h: HandHolding | null | undefined): h is HandHolding => {
    if (!h) return false;
    if (h.kind === 'scene_item') return typeof h.instanceId === 'string' && h.instanceId.length > 0;
    if (h.kind === 'umbrella') return h.itemId === 'umbrella_basic' && typeof h.open === 'boolean';
    if (h.kind === 'wand') {
      const def = WEARABLE_HANDHELD_MAP[h.itemId];
      if (!def) return false;
      if (ownedSet && !def.free && !ownedSet.has(h.itemId)) return false;
      return true;
    }
    return false;
  };
  if (!trayTwoHandTool && !leftHand && isValidHandheld(raw.hands?.left_hand)) {
    leftHand = { ...raw.hands!.left_hand };
  }
  if (!trayTwoHandTool && !rightHand && isValidHandheld(raw.hands?.right_hand)) {
    const candidate = raw.hands!.right_hand;
    const sameWand =
      leftHand?.kind === 'wand' && candidate.kind === 'wand' && leftHand.itemId === candidate.itemId;
    if (!sameWand && !(candidate.kind==='umbrella' && leftHand?.kind==='umbrella')) {
      rightHand = { ...candidate };
    }
  }

  return {
    revision: Math.max(1, Math.trunc(Number(raw.revision) || 1)),
    bags,
    stacks,
    hands: {
      left_hand: leftHand,
      right_hand: rightHand,
      // 双手推车/补货车等仍为会话级临时工具不跨刷新；厨房托盘在 anchor=hands 时按 §6.1 持久保留
      twoHandTool: trayTwoHandTool,
    },
    backBagId,
    completedHomeRecipes,
    selectedRecipeKey: normalizeSelectedRecipeKey(raw.selectedRecipeKey),
    firstUseGuidesDone: Array.isArray(raw.firstUseGuidesDone)
      ? [...new Set(raw.firstUseGuidesDone.filter((k): k is string => typeof k === 'string' && k.length <= 48))]
      : [],
    deliveries: Array.isArray(raw.deliveries) ? raw.deliveries.slice(-30) : [],
    kitchenV1,
  };
}

// ───────────────────── 66 号 §6.1：厨房字段规范化辅助（纯函数） ─────────────────────

const KITCHEN_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function isValidKitchenId(value: unknown): value is string {
  return typeof value === 'string' && KITCHEN_ID_RE.test(value);
}

function isSafeNonNegInt(value: unknown, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function normalizeCompletedHomeRecipes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of raw) {
    // 保留格式合法的历史 home: 完成记录（不清成就）；kitchenV1.counts 只统计 21 个当前合法菜谱 key
    if (typeof key !== 'string' || !/^home:[A-Za-z0-9_-]{1,64}$/.test(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function normalizeSelectedRecipeKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.startsWith('home:')) return isHomeDishKey(raw) ? raw : null;
  return /^bakery:[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : null;
}

function normalizeDishLook(raw: unknown): DishLook | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const plate: 0 | 1 | 2 = r.plate === 0 || r.plate === 1 || r.plate === 2 ? r.plate : 0;
  const pieces: 4 | 6 = r.pieces === 6 ? 6 : 4;
  const mix: 0 | 1 = r.mix === 1 ? 1 : 0;
  const browning: 0 | 1 = r.browning === 1 ? 1 : 0;
  const water: 0 | 1 = r.water === 1 ? 1 : 0;
  const points: DishLookPoint[] = [];
  if (Array.isArray(r.points)) {
    for (const p of r.points.slice(0, 6)) {
      if (!p || typeof p !== 'object') continue;
      let rawX: unknown;
      let rawY: unknown;
      if (Array.isArray(p)) {
        if (p.length !== 2) continue;
        [rawX, rawY] = p as [unknown, unknown];
      } else {
        const rec = p as Record<string, unknown>;
        rawX = rec.x;
        rawY = rec.y;
      }
      const x = Number(rawX);
      const y = Number(rawY);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      points.push({
        x: Math.max(0, Math.min(100, Math.trunc(x))),
        y: Math.max(0, Math.min(100, Math.trunc(y))),
      });
    }
  }
  return { plate, pieces, mix, browning, water, points };
}

function normalizeStackDishLook(
  raw: unknown,
  itemKind: StackItemKind,
  sku: string,
  quantity: number,
): StackDishLook | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  if (itemKind !== 'treat' || quantity !== 1 || !HOME_DISH_MAP.has(sku)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!isValidKitchenId(r.workId)) return undefined;
  const look = normalizeDishLook(r.look);
  if (!look) return undefined;
  return { workId: r.workId, look };
}

function normalizeKitchenTrayOrigin(raw: unknown): KitchenTrayOrigin | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (o.kind === 'home_container' && (o.containerId === 'fridge' || o.containerId === 'pantry_cabinet')) {
    return { kind: 'home_container', containerId: o.containerId };
  }
  if (o.kind === 'bag' && isValidKitchenId(o.bagId)) return { kind: 'bag', bagId: o.bagId };
  if (o.kind === 'hand' && (o.slot === 'left_hand' || o.slot === 'right_hand')) {
    return { kind: 'hand', slot: o.slot };
  }
  return null;
}

function normalizeKitchenSession(raw: unknown, stacks: readonly InventoryStack[]): KitchenSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isValidKitchenId(r.id)) return null;
  if (r.mode !== 'guide' && r.mode !== 'solo' && r.mode !== 'create') return null;
  if (r.phase !== 'collect' && r.phase !== 'prepared' && r.phase !== 'cooked') return null;
  if (r.anchor !== 'fridge' && r.anchor !== 'hands' && r.anchor !== 'counter') return null;
  let recipeKey: string | null = null;
  if (r.recipeKey === null || r.recipeKey === undefined) {
    if (r.mode !== 'create') return null;
    recipeKey = null;
  } else if (isHomeDishKey(r.recipeKey)) {
    recipeKey = r.recipeKey;
  } else {
    return null;
  }
  const rev = isSafeNonNegInt(r.rev, 1) ? r.rev : 1;
  const createdAt = isSafeNonNegInt(r.createdAt, 0) ? r.createdAt : 0;
  const lines: KitchenTrayLine[] = [];
  if (r.phase !== 'cooked' && Array.isArray(r.lines)) {
    const seen = new Set<string>();
    for (const line of r.lines.slice(0, KITCHEN_TRAY_MAX_SLOTS)) {
      if (!line || typeof line !== 'object') continue;
      const rec = line as Record<string, unknown>;
      if (!isValidKitchenId(rec.stackId) || !isValidKitchenId(rec.originalStackId)) continue;
      if (seen.has(rec.stackId)) continue;
      const origin = normalizeKitchenTrayOrigin(rec.origin);
      if (!origin) continue;
      const stack = stacks.find((s) => s.stackId === rec.stackId);
      if (!stack || stack.location.kind !== 'kitchen_tray' || stack.location.sessionId !== r.id) continue;
      seen.add(rec.stackId);
      lines.push({ stackId: rec.stackId, origin, originalStackId: rec.originalStackId });
    }
  }
  const session: KitchenSession = {
    id: r.id,
    rev,
    mode: r.mode,
    recipeKey,
    phase: r.phase,
    anchor: r.anchor,
    lines,
    createdAt,
  };
  if (isValidKitchenId(r.outputId)) session.outputId = r.outputId;
  return session;
}

function normalizeKitchenVisit(raw: unknown): KitchenVisit | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isValidKitchenId(r.id) || !isValidKitchenId(r.npcId)) return null;
  if (r.status !== 'invited' && r.status !== 'seated' && r.status !== 'served') return null;
  if (!isSafeNonNegInt(r.expiresAt, 0)) return null;
  return { id: r.id, npcId: r.npcId, status: r.status, expiresAt: r.expiresAt };
}

function normalizeKitchenState(
  rawKitchen: unknown,
  completedHomeRecipes: readonly string[],
  stacks: readonly InventoryStack[],
): KitchenState {
  const counts: Record<string, number> = {};
  const kitchen: KitchenState = { v: 1, session: null, counts, works: [], visit: null };
  if (rawKitchen && typeof rawKitchen === 'object' && !Array.isArray(rawKitchen)) {
    const r = rawKitchen as Record<string, unknown>;
    if (r.v === 1 || r.v === undefined) {
      if (r.counts && typeof r.counts === 'object' && !Array.isArray(r.counts)) {
        for (const [key, value] of Object.entries(r.counts as Record<string, unknown>)) {
          if (!isHomeDishKey(key)) continue;
          const n = Number(value);
          if (!Number.isFinite(n)) continue;
          counts[key] = Math.max(0, Math.min(KITCHEN_COUNT_MAX, Math.trunc(n)));
        }
      }
      if (Array.isArray(r.works)) {
        const works: KitchenWork[] = [];
        for (const w of r.works) {
          if (!w || typeof w !== 'object') continue;
          const rec = w as Record<string, unknown>;
          if (!isValidKitchenId(rec.workId) || !isHomeDishKey(rec.recipeKey)) continue;
          if (!isSafeNonNegInt(rec.at, 0)) continue;
          const look = normalizeDishLook(rec.look);
          if (!look) continue;
          works.push({ workId: rec.workId, recipeKey: rec.recipeKey, at: rec.at, look });
        }
        kitchen.works = works.slice(-KITCHEN_WORKS_MAX);
      }
      kitchen.session = normalizeKitchenSession(r.session, stacks);
      kitchen.visit = normalizeKitchenVisit(r.visit);
    }
  }
  // 旧 completedHomeRecipes 每个合法历史 key 最少记 1 次（不重发首次效果）
  for (const key of completedHomeRecipes) {
    if (!isHomeDishKey(key)) continue;
    counts[key] = Math.min(KITCHEN_COUNT_MAX, Math.max(1, counts[key] ?? 0));
  }
  return kitchen;
}

function sanitizeBagLocation(loc: unknown): BagLocation {
  if (!loc || typeof loc !== 'object') return { kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack' };
  const l = loc as Record<string, unknown>;
  if (l.kind === 'equipped' && (l.slot === 'left_hand' || l.slot === 'right_hand' || l.slot === 'back')) {
    return { kind: 'equipped', slot: l.slot };
  }
  if (l.kind === 'home_rack') {
    const hookIndex = l.hookIndex === 0 || l.hookIndex === 1 ? l.hookIndex : undefined;
    const hungAt = typeof l.hungAt === 'number' && Number.isFinite(l.hungAt) && l.hungAt >= 0 ? Math.trunc(l.hungAt) : undefined;
    return {
      kind: 'home_rack',
      mapId: 'home',
      rackId: typeof l.rackId === 'string' ? l.rackId : 'home_bag_rack',
      ...(hookIndex !== undefined ? { hookIndex } : {}),
      ...(hungAt !== undefined ? { hungAt } : {}),
    };
  }
  if (l.kind === 'home_storage' && (l.containerId === 'wardrobe' || l.containerId === 'bag_rack')) {
    return { kind: 'home_storage', containerId: l.containerId };
  }
  if (l.kind === 'world' && typeof l.mapId === 'string' && typeof l.x === 'number' && typeof l.y === 'number') {
    return { kind: 'world', mapId: l.mapId, x: Math.round(l.x), y: Math.round(l.y) };
  }
  if (l.kind === 'anchor' && typeof l.mapId === 'string' && typeof l.ownerId === 'string' && typeof l.anchorId === 'string') {
    return { kind: 'anchor', mapId: l.mapId, ownerId: l.ownerId, anchorId: l.anchorId };
  }
  if (l.kind === 'locker' && typeof l.mapId === 'string' && typeof l.lockerId === 'string') {
    return { kind: 'locker', mapId: l.mapId, lockerId: l.lockerId };
  }
  if (l.kind === 'cart_personal' && typeof l.cartId === 'string') {
    return { kind: 'cart_personal', mapId: 'supermarket', cartId: l.cartId };
  }
  return { kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack' };
}

function sanitizeStackLocation(loc: unknown, validBagIds: ReadonlySet<string>): StackLocation {
  if (!loc || typeof loc !== 'object') return { kind: 'home_container', containerId: 'fridge' };
  const l = loc as Record<string, unknown>;
  if (l.kind === 'bag' && typeof l.bagId === 'string' && validBagIds.has(l.bagId)) {
    return { kind: 'bag', bagId: l.bagId };
  }
  if (l.kind === 'hand' && (l.slot === 'left_hand' || l.slot === 'right_hand')) {
    return { kind: 'hand', slot: l.slot };
  }
  if (l.kind === 'home_container' && typeof l.containerId === 'string' && l.containerId in HOME_CONTAINER_SPECS) {
    return { kind: 'home_container', containerId: l.containerId as HomeStorageContainerId };
  }
  if (l.kind === 'pickup_counter' && typeof l.mapId === 'string' && typeof l.orderId === 'string') {
    return { kind: 'pickup_counter', mapId: l.mapId, orderId: l.orderId };
  }
  if (l.kind === 'world' && typeof l.mapId === 'string' && typeof l.x === 'number' && typeof l.y === 'number') {
    return { kind: 'world', mapId: l.mapId, x: Math.round(l.x), y: Math.round(l.y) };
  }
  // 66 号 §6.1：优先识别厨房托盘，绝不让未知位置兜底把托盘食材归到冰箱
  if (l.kind === 'kitchen_tray' && isValidKitchenId(l.sessionId)) {
    return { kind: 'kitchen_tray', sessionId: l.sessionId };
  }
  return { kind: 'home_container', containerId: 'fridge' };
}

// ───────────────────── 派生查询（严禁远程混淆家中与随身库存）─────────────────────

/** 仅统计位于家中冰箱与食品柜的食材（供旧版 pantry 只读投影和家庭做菜核查） */
export function deriveHomePantryProjection(state: PhysicalInventoryState): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of state.stacks) {
    if (
      s.itemKind === 'pantry' &&
      s.location.kind === 'home_container' &&
      (s.location.containerId === 'fridge' || s.location.containerId === 'pantry_cabinet')
    ) {
      out[s.sku] = (out[s.sku] ?? 0) + s.quantity;
    }
  }
  return out;
}

/** 仅统计位于家中容器的成品菜/甜品（只读投影） */
export function deriveHomeTreatsProjection(state: PhysicalInventoryState): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of state.stacks) {
    if (s.itemKind === 'treat' && s.location.kind === 'home_container') {
      out[s.sku] = (out[s.sku] ?? 0) + s.quantity;
    }
  }
  return out;
}

/** 获取角色当前真正装备在身上（左手/右手/背部）的包实例列表 */
export function getEquippedBags(state: PhysicalInventoryState): BagInstance[] {
  return state.bags.filter((b) => b.location.kind === 'equipped');
}

/** 获取玄关挂架 2 个物理挂钩上实际挂着的包（索引 0 与 1，无挂包为 null；优先保留最近挂回的两只） */
export function homeRackHookSlots(state: PhysicalInventoryState): [BagInstance | null, BagInstance | null] {
  const slots: [BagInstance | null, BagInstance | null] = [null, null];
  const rackBags = state.bags
    .map((bag, index) => ({ bag, index }))
    .filter(({ bag }) => bag.location.kind === 'home_rack')
    .sort((a, b) => {
      const ha = a.bag.location.kind === 'home_rack' ? (a.bag.location.hungAt ?? 0) : 0;
      const hb = b.bag.location.kind === 'home_rack' ? (b.bag.location.hungAt ?? 0) : 0;
      if (hb !== ha) return hb - ha;
      return a.index - b.index;
    })
    .slice(0, HOME_RACK_MAX_HOOKS);
  const unassigned: BagInstance[] = [];
  for (const { bag } of rackBags) {
    const loc = bag.location as Extract<BagLocation, { kind: 'home_rack' }>;
    if ((loc.hookIndex === 0 || loc.hookIndex === 1) && !slots[loc.hookIndex]) {
      slots[loc.hookIndex] = bag;
    } else {
      unassigned.push(bag);
    }
  }
  for (const bag of unassigned) {
    if (!slots[0]) slots[0] = bag;
    else if (!slots[1]) slots[1] = bag;
  }
  return slots;
}

/** 计算一批待购商品会新创建多少个物理包实例（供结账/购买前预检 MAX_BAGS，绝不扣款后吞包） */
export function countNewBagsForGoods(
  state: PhysicalInventoryState,
  goods: ReadonlyArray<{ kind: string; id: string; qty?: number }>,
  buyShoppingBags = 0,
): number {
  let add = Math.max(0, Math.floor(buyShoppingBags));
  const existingSkins = new Set(state.bags.map((b) => b.skinId).filter((s): s is string => Boolean(s)));
  for (const g of goods) {
    const qty = Math.max(1, Math.floor(g.qty ?? 1));
    if (g.kind === 'bag' && BAG_DEF_MAP.has(g.id as BagDefId)) {
      add += qty;
    } else if (g.kind === 'item' && g.id in WEARABLE_BAG_SKIN_MAP && !existingSkins.has(g.id)) {
      existingSkins.add(g.id);
      add += 1;
    }
  }
  return add;
}

/** 仅统计角色当前随身携带（已装备包内 + 与手槽双向匹配的左右手持）的商品数量；托盘/未装备包不计入 */
export function carriedStacks(
  state: PhysicalInventoryState,
  itemKind?: StackItemKind,
): InventoryStack[] {
  const equippedById = new Map(getEquippedBags(state).map((b) => [b.instanceId, b]));
  return state.stacks.filter(s => {
    if (itemKind && s.itemKind !== itemKind) return false;
    if (s.location.kind === 'hand') {
      const h = state.hands[s.location.slot];
      return !state.hands.twoHandTool && h?.kind === 'stack' && h.stackId === s.stackId;
    } else if (s.location.kind === 'bag') {
      const bag = equippedById.get(s.location.bagId);
      return Boolean(bag && bag.ownerId === s.ownerId);
    }
    return false;
  });
}

export function deriveCarriedItemCounts(
  state: PhysicalInventoryState,
  itemKind?: StackItemKind,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of carriedStacks(state, itemKind)) {
    out[s.sku] = (out[s.sku] ?? 0) + s.quantity;
  }
  return out;
}

/** 统计滞留在某地图领取台的已付款商品（付完款尚未拿走） */
export function stacksAtPickupCounter(state: PhysicalInventoryState, mapId?: string): InventoryStack[] {
  return state.stacks.filter(
    (s) => s.location.kind === 'pickup_counter' && (!mapId || s.location.mapId === mapId),
  );
}

export function bagStacks(state: PhysicalInventoryState, bagId: string): InventoryStack[] {
  return state.stacks.filter((s) => s.location.kind === 'bag' && s.location.bagId === bagId);
}

export function bagUsedUnits(state: PhysicalInventoryState, bagId: string): number {
  return bagStacks(state, bagId).reduce((sum, s) => sum + s.quantity * sizeUnitsOfItem(s.itemKind, s.sku), 0);
}

export function bagCapacityUnits(state: PhysicalInventoryState, bagId: string): number {
  const bag = state.bags.find((b) => b.instanceId === bagId);
  if (!bag) return 0;
  return BAG_DEF_MAP.get(bag.defId)?.capacityUnits ?? 0;
}

export function bagFreeUnits(state: PhysicalInventoryState, bagId: string): number {
  return Math.max(0, bagCapacityUnits(state, bagId) - bagUsedUnits(state, bagId));
}

export function homeContainerStacks(state: PhysicalInventoryState, containerId: HomeStorageContainerId): InventoryStack[] {
  return state.stacks.filter((s) => s.location.kind === 'home_container' && s.location.containerId === containerId);
}

export function homeContainerUsedUnits(state: PhysicalInventoryState, containerId: HomeStorageContainerId): number {
  return homeContainerStacks(state, containerId).reduce(
    (sum, s) => sum + s.quantity * sizeUnitsOfItem(s.itemKind, s.sku),
    0,
  );
}

export function homeContainerFreeUnits(state: PhysicalInventoryState, containerId: HomeStorageContainerId): number {
  const cap = HOME_CONTAINER_SPECS[containerId]?.capacityUnits ?? 0;
  return Math.max(0, cap - homeContainerUsedUnits(state, containerId));
}

export function freeHandSlots(state: PhysicalInventoryState): HandSlot[] {
  if (state.hands.twoHandTool) return [];
  const out: HandSlot[] = [];
  if (!state.hands.right_hand) out.push('right_hand');
  if (!state.hands.left_hand) out.push('left_hand');
  return out;
}

export function hasBothHandsFree(state: PhysicalInventoryState): boolean {
  return !state.hands.twoHandTool && !state.hands.left_hand && !state.hands.right_hand;
}

/** 检查玩家是否只拿了个人手提包（供超市借车架“放进车篮并推车”一键顺手组合动作判定） */
export function handheldBagsInHands(state: PhysicalInventoryState): BagInstance[] {
  const out: BagInstance[] = [];
  for (const slot of ['left_hand', 'right_hand'] as const) {
    const h = state.hands[slot];
    if (h?.kind === 'bag') {
      const bag = state.bags.find((b) => b.instanceId === h.bagId);
      if (bag) out.push(bag);
    }
  }
  return out;
}

// ───────────────────── 装备、卸下与移动包具（守恒不丢内容）─────────────────────

export type InventoryOpResult<T = void> =
  | { readonly ok: true; readonly next: PhysicalInventoryState; readonly data?: T }
  | { readonly ok: false; readonly code: string; readonly messageEn: string; readonly messageZh: string };

export interface EquipBagOptions {
  /** 限制允许从哪些物理位置装备该包（已在身上换手时不受此限制，防衣柜远程装备玄关/寄存柜的包） */
  readonly allowedSourceLocations?: readonly BagLocation['kind'][];
}

export function equipBagInState(
  state: PhysicalInventoryState,
  bagId: string,
  preferredSlot?: EquipmentSlot,
  opts?: EquipBagOptions,
): InventoryOpResult<{ slot: EquipmentSlot }> {
  const next = clonePhysicalInventory(state);
  const idx = next.bags.findIndex((b) => b.instanceId === bagId);
  if (idx < 0) {
    return { ok: false, code: 'BAG_NOT_FOUND', messageEn: 'Bag not found.', messageZh: '找不到这个包哦。' };
  }
  const bag = next.bags[idx];
  const def = BAG_DEF_MAP.get(bag.defId);
  if (!def) {
    return { ok: false, code: 'INVALID_BAG', messageEn: 'Unknown bag type.', messageZh: '未知包类型。' };
  }

  if (
    opts?.allowedSourceLocations &&
    opts.allowedSourceLocations.length > 0 &&
    bag.location.kind !== 'equipped' &&
    !opts.allowedSourceLocations.includes(bag.location.kind)
  ) {
    const atRack = bag.location.kind === 'home_rack';
    return {
      ok: false,
      code: 'WRONG_LOCATION',
      messageEn: atRack
        ? 'That bag is hanging on the entryway rack. Walk there to pick it up!'
        : 'That bag is in another location right now.',
      messageZh: atRack
        ? '这只包现在挂在玄关挂架上哦，走去玄关拿取吧！'
        : '这只包现在不在这里哦，请到它所在的位置拿取！',
    };
  }

  let slot: EquipmentSlot;
  if (def.grip === 'back') {
    if (preferredSlot && preferredSlot !== 'back') {
      return {
        ok: false,
        code: 'WRONG_SLOT',
        messageEn: 'Backpacks go on your back!',
        messageZh: '双肩包要背在背上哦！',
      };
    }
    if (next.backBagId && next.backBagId !== bagId) {
      return {
        ok: false,
        code: 'BACK_OCCUPIED',
        messageEn: 'Put down your current backpack first.',
        messageZh: '背上已经背着一个双肩包啦，先取下来再换吧！',
      };
    }
    slot = 'back';
  } else {
    if (next.hands.twoHandTool) {
      return {
        ok: false,
        code: 'TWO_HAND_TOOL_BUSY',
        messageEn: 'Park your cart first so you have a free hand.',
        messageZh: '双手正在推车哦，先停好车再拿包吧！',
      };
    }
    if (preferredSlot === 'back') {
      return {
        ok: false,
        code: 'WRONG_SLOT',
        messageEn: 'Carry this bag in your hand!',
        messageZh: '这个手提包要拿在手里哦！',
      };
    }
    const candidates: HandSlot[] = preferredSlot
      ? [preferredSlot]
      : ['right_hand', 'left_hand'];
    const found = candidates.find((s) => !next.hands[s] || (next.hands[s]?.kind === 'bag' && next.hands[s]?.bagId === bagId));
    if (!found) {
      const slotOccupied = Boolean(preferredSlot && next.hands[preferredSlot]);
      return {
        ok: false,
        code: slotOccupied ? 'HAND_OCCUPIED' : 'HANDS_FULL',
        messageEn: slotOccupied
          ? 'That hand is already holding something. Put it down first.'
          : 'I need a free hand. Put something down first.',
        messageZh: slotOccupied
          ? '这只手已经拿着东西啦，先放下再拿吧！'
          : '两只手都拿满啦，先放下一件再拿吧！',
      };
    }
    slot = found;
  }

  // 如果原包已在另一个槽位，先清理旧槽位引用（包内物品 stack 仍绑定 bagId，100% 守恒）
  if (bag.location.kind === 'equipped') {
    if (bag.location.slot === 'back') next.backBagId = null;
    else if (next.hands[bag.location.slot]?.kind === 'bag') next.hands[bag.location.slot] = null;
  }

  next.bags[idx] = { ...bag, location: { kind: 'equipped', slot } };
  if (slot === 'back') next.backBagId = bagId;
  else next.hands[slot] = { kind: 'bag', bagId };
  next.revision += 1;
  return { ok: true, next, data: { slot } };
}

export function moveBagInState(
  state: PhysicalInventoryState,
  bagId: string,
  targetLocation: Exclude<BagLocation, { kind: 'equipped' }>,
  nowMs?: number,
): InventoryOpResult {
  const next = clonePhysicalInventory(state);
  const idx = next.bags.findIndex((b) => b.instanceId === bagId);
  if (idx < 0) {
    return { ok: false, code: 'BAG_NOT_FOUND', messageEn: 'Bag not found.', messageZh: '找不到这个包哦。' };
  }
  const bag = next.bags[idx];
  // 包具绝不可放入另一个包内（类型本身已禁止，运行期再兜底）
  if ((targetLocation as { kind: string }).kind === 'bag') {
    return {
      ok: false,
      code: 'NO_BAG_NESTING',
      messageEn: 'Bags cannot go inside another bag.',
      messageZh: '不能把包套进另一个包里哦！',
    };
  }
  let resolvedLocation: Exclude<BagLocation, { kind: 'equipped' }> = { ...targetLocation };
  if (targetLocation.kind === 'home_rack') {
    const others = next.bags.filter((b) => b.instanceId !== bagId && b.location.kind === 'home_rack');
    if (others.length >= HOME_RACK_MAX_HOOKS) {
      return {
        ok: false,
        code: 'RACK_FULL',
        messageEn: 'Both entryway hooks are full! Take a bag down or store it in the wardrobe.',
        messageZh: '玄关挂架的两个挂钩都挂满啦！先取下一个或放回衣柜吧。',
      };
    }
    const usedHooks = new Set<0 | 1>();
    for (const o of others) {
      const oLoc = o.location as Extract<BagLocation, { kind: 'home_rack' }>;
      if (oLoc.hookIndex === 0 || oLoc.hookIndex === 1) usedHooks.add(oLoc.hookIndex);
    }
    // 若旧数据没写 hookIndex，则给先占的包默认算占 0 号钩
    if (others.length === 1 && usedHooks.size === 0) usedHooks.add(0);
    let targetHook: 0 | 1 | undefined =
      targetLocation.hookIndex === 0 || targetLocation.hookIndex === 1 ? targetLocation.hookIndex : undefined;
    if (targetHook !== undefined && usedHooks.has(targetHook)) {
      targetHook = targetHook === 0 ? 1 : 0;
    }
    if (targetHook === undefined) {
      targetHook = usedHooks.has(0) ? 1 : 0;
    }
    const prevMaxHungAt = next.bags.reduce(
      (max, b) => (b.location.kind === 'home_rack' && b.location.hungAt ? Math.max(max, b.location.hungAt) : max),
      0,
    );
    const hungAt =
      targetLocation.hungAt !== undefined
        ? Math.trunc(targetLocation.hungAt)
        : Math.max(nowMs ?? Date.now(), prevMaxHungAt + 1);
    resolvedLocation = {
      kind: 'home_rack',
      mapId: 'home',
      rackId: targetLocation.rackId || 'home_bag_rack',
      hookIndex: targetHook,
      hungAt,
    };
  }
  if (bag.location.kind === 'equipped') {
    if (bag.location.slot === 'back' && next.backBagId === bagId) next.backBagId = null;
    if (bag.location.slot === 'left_hand' && next.hands.left_hand?.kind === 'bag' && next.hands.left_hand.bagId === bagId) {
      next.hands.left_hand = null;
    }
    if (bag.location.slot === 'right_hand' && next.hands.right_hand?.kind === 'bag' && next.hands.right_hand.bagId === bagId) {
      next.hands.right_hand = null;
    }
  }
  next.bags[idx] = { ...bag, location: resolvedLocation };
  next.revision += 1;
  return { ok: true, next };
}

// ───────────────────── 实体手持物装备 / 放下 / 换手（与手提包共用真实左右手槽，绝不静默丢弃）─────────────────────

/** One free umbrella per character. A missing hand entry means it is folded on its hook. */
export type UmbrellaAction = 'take'|'open'|'close'|'return';
export function umbrellaSlot(state:PhysicalInventoryState): HandSlot | null {
  return state.hands.left_hand?.kind==='umbrella' ? 'left_hand' : state.hands.right_hand?.kind==='umbrella' ? 'right_hand' : null;
}
export function changeUmbrella(state:PhysicalInventoryState,slot:HandSlot,action:UmbrellaAction): InventoryOpResult {
  const reject = {ok:false,code:'UMBRELLA_UNAVAILABLE',messageEn:'Check your hands and the umbrella rack.',messageZh:'请检查手里的物品和伞架。'} as const;
  if ((slot!=='left_hand' && slot!=='right_hand') || state.hands.twoHandTool) return reject;
  const current = state.hands[slot];
  if (action==='take') {
    if (current || umbrellaSlot(state)) return reject;
  } else if (current?.kind!=='umbrella' || !['open','close','return'].includes(action) ||
    (action!=='return' && current.open===(action==='open'))) return reject;
  const next=clonePhysicalInventory(state);
  next.hands[slot]=action==='return'?null:{kind:'umbrella',itemId:'umbrella_basic',open:action!=='close'};
  next.revision++;
  return {ok:true,next};
}

export function equipHandheldInState(
  state: PhysicalInventoryState,
  itemId: string,
  preferredSlot: HandSlot,
  opts?: { ownedItems?: readonly string[]; allowUnowned?: boolean },
): InventoryOpResult<{ slot: HandSlot }> {
  const def = WEARABLE_HANDHELD_MAP[itemId];
  if (!def) {
    return {
      ok: false,
      code: 'INVALID_HANDHELD',
      messageEn: 'Unknown handheld item.',
      messageZh: '不认识这件手持物哦。',
    };
  }
  if (!opts?.allowUnowned && opts?.ownedItems && !def.free && !opts.ownedItems.includes(itemId)) {
    return {
      ok: false,
      code: 'NOT_OWNED',
      messageEn: 'You do not own this item yet.',
      messageZh: '还没有拥有这件手持物哦！',
    };
  }
  const next = clonePhysicalInventory(state);
  if (next.hands.twoHandTool) {
    return {
      ok: false,
      code: 'TWO_HAND_TOOL_BUSY',
      messageEn: 'Park your cart first so you have a free hand.',
      messageZh: '双手正在推车哦，先停好车再拿手持物吧！',
    };
  }
  const currentInTarget = next.hands[preferredSlot];
  if (currentInTarget?.kind === 'wand' && currentInTarget.itemId === itemId) {
    return { ok: true, next, data: { slot: preferredSlot } };
  }
  if (currentInTarget) {
    return {
      ok: false,
      code: 'HAND_OCCUPIED',
      messageEn: 'That hand is already holding something. Put it down first.',
      messageZh: '这只手已经拿着东西啦，先放下再拿吧！',
    };
  }
  const otherSlot: HandSlot = preferredSlot === 'left_hand' ? 'right_hand' : 'left_hand';
  const currentInOther = next.hands[otherSlot];
  if (currentInOther?.kind === 'wand' && currentInOther.itemId === itemId) {
    // 同一件手持物从另一只手原子换到目标空手
    next.hands[otherSlot] = null;
  }
  next.hands[preferredSlot] = { kind: 'wand', itemId };
  next.revision += 1;
  return { ok: true, next, data: { slot: preferredSlot } };
}

export function unequipHandheldInState(
  state: PhysicalInventoryState,
  slot: HandSlot,
  expectedItemId?: string,
): InventoryOpResult<{ itemId: string }> {
  const next = clonePhysicalInventory(state);
  const cur = next.hands[slot];
  if (!cur || cur.kind !== 'wand') {
    return {
      ok: false,
      code: 'HAND_EMPTY',
      messageEn: 'Nothing to put down from that hand.',
      messageZh: '这只手现在没有拿着手持物哦。',
    };
  }
  if (expectedItemId && cur.itemId !== expectedItemId) {
    return {
      ok: false,
      code: 'ITEM_MISMATCH',
      messageEn: 'That hand is holding a different item.',
      messageZh: '这只手拿的不是这件手持物哦。',
    };
  }
  next.hands[slot] = null;
  next.revision += 1;
  return { ok: true, next, data: { itemId: cur.itemId } };
}

export function swapHandItemInState(
  state: PhysicalInventoryState,
  fromSlot: HandSlot,
): InventoryOpResult<{ toSlot: HandSlot }> {
  const next = clonePhysicalInventory(state);
  if (next.hands.twoHandTool) {
    return {
      ok: false,
      code: 'TWO_HAND_TOOL_BUSY',
      messageEn: 'Park your cart first before switching hands.',
      messageZh: '双手正在推车，先停好车再换手吧！',
    };
  }
  const toSlot: HandSlot = fromSlot === 'left_hand' ? 'right_hand' : 'left_hand';
  const src = next.hands[fromSlot];
  if (!src) {
    return {
      ok: false,
      code: 'HAND_EMPTY',
      messageEn: 'That hand is empty.',
      messageZh: '这只手空空的哦。',
    };
  }
  if (next.hands[toSlot]) {
    return {
      ok: false,
      code: 'HAND_OCCUPIED',
      messageEn: 'The other hand is busy. Put something down first.',
      messageZh: '另一只手已经拿着东西啦，先放下再换手吧！',
    };
  }
  if (src.kind === 'bag') {
    const idx = next.bags.findIndex((b) => b.instanceId === src.bagId);
    if (idx < 0) {
      return { ok: false, code: 'BAG_NOT_FOUND', messageEn: 'Bag not found.', messageZh: '找不到这个包哦。' };
    }
    next.bags[idx] = { ...next.bags[idx], location: { kind: 'equipped', slot: toSlot } };
  } else if (src.kind === 'stack') {
    const idx = next.stacks.findIndex((s) => s.stackId === src.stackId);
    if (idx >= 0) {
      next.stacks[idx] = { ...next.stacks[idx], location: { kind: 'hand', slot: toSlot } };
    }
  }
  next.hands[toSlot] = src;
  next.hands[fromSlot] = null;
  next.revision += 1;
  return { ok: true, next, data: { toSlot } };
}

// ───────────────────── 双容器转移规划与原子提交（单件 / 数量 / 批量 / Store All / Take All）─────────────────────

export type ContainerEndpoint =
  | { readonly kind: 'bag'; readonly bagId: string }
  | { readonly kind: 'home_container'; readonly containerId: HomeStorageContainerId }
  | { readonly kind: 'pickup_counter'; readonly mapId: string; readonly orderId?: string };

export interface TransferSelection {
  readonly stackId: string;
  readonly quantity: number;
}

export interface TransferSkippedItem {
  readonly stackId: string;
  readonly sku: string;
  readonly itemKind: StackItemKind;
  readonly quantity: number;
  readonly reasonCode: 'CONTAINER_FULL' | 'NOT_ACCEPTED' | 'NOT_FOUND' | 'INVALID_QTY' | 'SAME_CONTAINER';
  readonly reasonEn: string;
  readonly reasonZh: string;
}

export interface ContainerTransferPlan {
  readonly source: ContainerEndpoint;
  readonly target: ContainerEndpoint;
  readonly mode: 'single' | 'quantity' | 'batch' | 'store_all' | 'take_all';
  readonly expectedRevision: number;
  readonly items: readonly {
    readonly stackId: string;
    readonly itemKind: StackItemKind;
    readonly sku: string;
    readonly quantity: number;
    readonly units: number;
  }[];
  readonly skipped: readonly TransferSkippedItem[];
  readonly totalQuantity: number;
  readonly totalUnits: number;
  readonly targetFreeBefore: number;
  readonly targetFreeAfter: number;
}

function isKitchenTrayEndpoint(ep: unknown): boolean {
  return Boolean(ep && typeof ep === 'object' && (ep as { kind?: string }).kind === 'kitchen_tray');
}

export function sameContainerEndpoint(a: ContainerEndpoint, b: ContainerEndpoint): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'bag' && b.kind === 'bag') return a.bagId === b.bagId;
  if (a.kind === 'home_container' && b.kind === 'home_container') return a.containerId === b.containerId;
  if (a.kind === 'pickup_counter' && b.kind === 'pickup_counter') {
    return a.mapId === b.mapId && (a.orderId ?? '') === (b.orderId ?? '');
  }
  if (isKitchenTrayEndpoint(a) && isKitchenTrayEndpoint(b)) {
    return (a as { sessionId?: string }).sessionId === (b as { sessionId?: string }).sessionId;
  }
  return false;
}

export function stacksInEndpoint(state: PhysicalInventoryState, ep: ContainerEndpoint): InventoryStack[] {
  if (isKitchenTrayEndpoint(ep)) return [];
  if (ep.kind === 'bag') return bagStacks(state, ep.bagId);
  if (ep.kind === 'home_container') return homeContainerStacks(state, ep.containerId);
  return state.stacks.filter(
    (s) =>
      s.location.kind === 'pickup_counter' &&
      s.location.mapId === ep.mapId &&
      (!ep.orderId || s.location.orderId === ep.orderId),
  );
}

export function endpointCapacityInfo(
  state: PhysicalInventoryState,
  ep: ContainerEndpoint,
): { used: number; capacity: number; free: number } {
  if (isKitchenTrayEndpoint(ep)) return { used: 0, capacity: 0, free: 0 };
  if (ep.kind === 'bag') {
    const capacity = bagCapacityUnits(state, ep.bagId);
    const used = bagUsedUnits(state, ep.bagId);
    return { used, capacity, free: Math.max(0, capacity - used) };
  }
  if (ep.kind === 'home_container') {
    const capacity = HOME_CONTAINER_SPECS[ep.containerId]?.capacityUnits ?? 0;
    const used = homeContainerUsedUnits(state, ep.containerId);
    return { used, capacity, free: Math.max(0, capacity - used) };
  }
  return { used: 0, capacity: 999, free: 999 };
}

export function containerAcceptsStack(
  target: ContainerEndpoint,
  itemKind: StackItemKind,
  sku: string,
): { ok: true } | { ok: false; reasonEn: string; reasonZh: string } {
  if (isKitchenTrayEndpoint(target)) {
    return {
      ok: false,
      reasonEn: 'Items on the kitchen tray can only be moved by kitchen actions.',
      reasonZh: '托盘里的食材只能在厨房动作中移动哦。',
    };
  }
  if (target.kind === 'pickup_counter') {
    return {
      ok: false,
      reasonEn: 'Cannot put items back onto the pickup counter.',
      reasonZh: '不能把物品放回领取台哦。',
    };
  }
  if (target.kind === 'bag') {
    if (itemKind === 'material' && !isFashionMaterialId(sku)) {
      return {
        ok: false,
        reasonEn: 'Unknown sewing material.',
        reasonZh: '不认识的缝纫材料哦。',
      };
    }
    return { ok: true };
  }
  if (itemKind === 'material') {
    return {
      ok: false,
      reasonEn: 'Sewing materials belong in your bag, not in home containers.',
      reasonZh: '缝纫材料要装在包包里，不能放进家中的冰箱或储物柜哦。',
    };
  }
  const spec = HOME_CONTAINER_SPECS[target.containerId];
  if (!spec) {
    return { ok: false, reasonEn: 'Unknown container.', messageZh: '未知容器。' } as unknown as {
      ok: false;
      reasonEn: string;
      reasonZh: string;
    };
  }
  if (!spec.acceptsKinds.includes(itemKind)) {
    return {
      ok: false,
      reasonEn: `This does not belong in the ${spec.en.toLowerCase()}.`,
      reasonZh: `这件物品不能放进${spec.zh}哦。`,
    };
  }
  if (spec.acceptsTags) {
    const itemTags = tagsOfItem(itemKind, sku);
    if (!itemTags.some((t) => spec.acceptsTags!.includes(t))) {
      return {
        ok: false,
        reasonEn: `This does not belong in the ${spec.en.toLowerCase()}.`,
        reasonZh: `这件物品不适合放进${spec.zh}哦。`,
      };
    }
  }
  return { ok: true };
}

/**
 * 确定性预览双容器转移计划（单件 / 指定数量 / 批量多选 / Store All / Take All）：
 * - 单件与指定数量模式：全成全败（若目标放不下则返回 skipped 且 items 为空）；
 * - Store All / Take All / Batch：计算确定性合法子集与每件跳过原因，确认后整批原子提交。
 */
export function planContainerTransfer(
  state: PhysicalInventoryState,
  opts: {
    source: ContainerEndpoint;
    target: ContainerEndpoint;
    mode: 'single' | 'quantity' | 'batch' | 'store_all' | 'take_all';
    selections?: readonly TransferSelection[];
  },
): ContainerTransferPlan {
  // 66 号 §6.1：非厨房命令不得触碰托盘（托盘不算 F/P/B/H，也不走通用双容器迁移）
  if (isKitchenTrayEndpoint(opts.source) || isKitchenTrayEndpoint(opts.target)) {
    const trayStacks = state.stacks.filter((s) => s.location.kind === 'kitchen_tray');
    return {
      source: opts.source,
      target: opts.target,
      mode: opts.mode,
      expectedRevision: state.revision,
      items: [],
      skipped: trayStacks.map((st) => ({
        stackId: st.stackId,
        sku: st.sku,
        itemKind: st.itemKind,
        quantity: st.quantity,
        reasonCode: 'NOT_ACCEPTED' as const,
        reasonEn: 'Items on the kitchen tray can only be moved by kitchen actions.',
        reasonZh: '托盘里的食材只能在厨房动作中移动哦。',
      })),
      totalQuantity: 0,
      totalUnits: 0,
      targetFreeBefore: 0,
      targetFreeAfter: 0,
    };
  }
  const cap = endpointCapacityInfo(state, opts.target);
  const srcStacks = stacksInEndpoint(state, opts.source);
  const items: Array<{ stackId: string; itemKind: StackItemKind; sku: string; quantity: number; units: number }> = [];
  const skipped: TransferSkippedItem[] = [];

  if (sameContainerEndpoint(opts.source, opts.target)) {
    for (const st of srcStacks) {
      skipped.push({
        stackId: st.stackId,
        sku: st.sku,
        itemKind: st.itemKind,
        quantity: st.quantity,
        reasonCode: 'SAME_CONTAINER',
        reasonEn: 'Already in this container.',
        reasonZh: '已经在这个容器里啦。',
      });
    }
    return {
      source: opts.source,
      target: opts.target,
      mode: opts.mode,
      expectedRevision: state.revision,
      items,
      skipped,
      totalQuantity: 0,
      totalUnits: 0,
      targetFreeBefore: cap.free,
      targetFreeAfter: cap.free,
    };
  }

  let requested: TransferSelection[];
  if (opts.mode === 'store_all' || opts.mode === 'take_all') {
    requested = srcStacks.map((s) => ({ stackId: s.stackId, quantity: s.quantity }));
  } else {
    requested = [...(opts.selections ?? [])];
  }

  let remFree = cap.free;
  const allOrNothing = opts.mode === 'single' || opts.mode === 'quantity';

  for (const sel of requested) {
    const st = srcStacks.find((s) => s.stackId === sel.stackId);
    const reqQty = Math.trunc(Number(sel.quantity) || 0);
    if (!st) {
      skipped.push({
        stackId: sel.stackId,
        sku: '',
        itemKind: 'pantry',
        quantity: Math.max(0, reqQty),
        reasonCode: 'NOT_FOUND',
        reasonEn: 'Item is no longer in the source container.',
        reasonZh: '源容器里已经没有这件物品了。',
      });
      continue;
    }
    if (reqQty <= 0 || reqQty > st.quantity) {
      skipped.push({
        stackId: st.stackId,
        sku: st.sku,
        itemKind: st.itemKind,
        quantity: Math.max(1, reqQty),
        reasonCode: 'INVALID_QTY',
        reasonEn: 'Invalid quantity.',
        reasonZh: '数量不正确。',
      });
      continue;
    }

    const acc = containerAcceptsStack(opts.target, st.itemKind, st.sku);
    if (!acc.ok) {
      skipped.push({
        stackId: st.stackId,
        sku: st.sku,
        itemKind: st.itemKind,
        quantity: reqQty,
        reasonCode: 'NOT_ACCEPTED',
        reasonEn: acc.reasonEn,
        reasonZh: acc.reasonZh,
      });
      continue;
    }

    const unitSize = sizeUnitsOfItem(st.itemKind, st.sku);
    const needUnits = reqQty * unitSize;
    if (needUnits <= remFree) {
      items.push({ stackId: st.stackId, itemKind: st.itemKind, sku: st.sku, quantity: reqQty, units: needUnits });
      remFree -= needUnits;
    } else if (allOrNothing) {
      skipped.push({
        stackId: st.stackId,
        sku: st.sku,
        itemKind: st.itemKind,
        quantity: reqQty,
        reasonCode: 'CONTAINER_FULL',
        reasonEn: 'Not enough space in the target container.',
        reasonZh: '目标容器装不下啦，请腾出一点空位或换一个包！',
      });
    } else {
      // 批量/全部模式：尽可能装入整件合法数量，明确列出剩余无法装入件数与原因（确认后原子提交此子集）
      const fitQty = Math.floor(remFree / unitSize);
      if (fitQty > 0) {
        const used = fitQty * unitSize;
        items.push({ stackId: st.stackId, itemKind: st.itemKind, sku: st.sku, quantity: fitQty, units: used });
        remFree -= used;
      }
      const leftover = reqQty - fitQty;
      if (leftover > 0) {
        skipped.push({
          stackId: st.stackId,
          sku: st.sku,
          itemKind: st.itemKind,
          quantity: leftover,
          reasonCode: 'CONTAINER_FULL',
          reasonEn: 'Target container is full.',
          reasonZh: '目标容器满啦，剩余物品保留在原位。',
        });
      }
    }
  }

  const totalQuantity = items.reduce((sum, i) => sum + i.quantity, 0);
  const totalUnits = items.reduce((sum, i) => sum + i.units, 0);
  return {
    source: opts.source,
    target: opts.target,
    mode: opts.mode,
    expectedRevision: state.revision,
    items,
    skipped,
    totalQuantity,
    totalUnits,
    targetFreeBefore: cap.free,
    targetFreeAfter: remFree,
  };
}

/**
 * 原子提交转移计划：若 expectedRevision 已过期或任一计划项失效/装不下，则整批拒绝不改状态。
 */
export function commitContainerTransferPlan(
  state: PhysicalInventoryState,
  plan: {
    readonly source: ContainerEndpoint;
    readonly target: ContainerEndpoint;
    readonly expectedRevision?: number;
    readonly items: readonly { readonly stackId: string; readonly quantity: number }[];
  },
  idGenerator: () => string = () => `stk_${Math.random().toString(36).slice(2, 10)}`,
): InventoryOpResult<{ movedCount: number; movedUnits: number }> {
  // 66 号 §6.1：托盘与双手工具只归厨房命令处理，通用转移一律拒绝
  if (isKitchenTrayEndpoint(plan.source) || isKitchenTrayEndpoint(plan.target)) {
    return {
      ok: false,
      code: 'KITCHEN_TRAY_LOCKED',
      messageEn: 'Items on the kitchen tray can only be moved by kitchen actions.',
      messageZh: '托盘里的食材只能在厨房动作中移动哦。',
    };
  }
  if (plan.expectedRevision !== undefined && plan.expectedRevision !== state.revision) {
    return {
      ok: false,
      code: 'PLAN_STALE',
      messageEn: 'Your bag changed just now. Please check again!',
      messageZh: '背包内容刚刚有变化，已刷新最新数量，请重新确认哦！',
    };
  }
  if (!plan.items.length) {
    return {
      ok: false,
      code: 'EMPTY_PLAN',
      messageEn: 'Nothing can be moved right now.',
      messageZh: '没有可以转移的物品哦。',
    };
  }
  if (sameContainerEndpoint(plan.source, plan.target)) {
    return {
      ok: false,
      code: 'SAME_CONTAINER',
      messageEn: 'Already in this container.',
      messageZh: '已经在这个容器里啦。',
    };
  }
  if (plan.target.kind === 'bag') {
    const targetBagId = plan.target.bagId;
    if (!state.bags.some((b) => b.instanceId === targetBagId)) {
      return { ok: false, code: 'BAG_NOT_FOUND', messageEn: 'Bag not found.', messageZh: '找不到目标包具。' };
    }
  }

  const next = clonePhysicalInventory(state);
  const srcStacks = stacksInEndpoint(next, plan.source);
  const cap = endpointCapacityInfo(next, plan.target);
  let remFree = cap.free;
  let movedCount = 0;
  let movedUnits = 0;

  // 第一遍完整校验：全成全败，防止部分扣减
  const resolvedOps: Array<{ stack: InventoryStack; qty: number; units: number }> = [];
  const plannedQtyByStack = new Map<string, number>();
  for (const entry of plan.items) {
    const qty = Math.trunc(Number(entry.quantity) || 0);
    if (qty <= 0) {
      return { ok: false, code: 'INVALID_QTY', messageEn: 'Invalid quantity.', messageZh: '转移数量不合法。' };
    }
    const st = srcStacks.find((s) => s.stackId === entry.stackId);
    const alreadyPlanned = plannedQtyByStack.get(entry.stackId) ?? 0;
    if (!st || st.quantity < alreadyPlanned + qty) {
      return {
        ok: false,
        code: 'PLAN_STALE',
        messageEn: 'Item quantity changed. Please try again.',
        messageZh: '物品数量已变化，本次批量转移已安全取消，请刷新后再试。',
      };
    }
    const acc = containerAcceptsStack(plan.target, st.itemKind, st.sku);
    if (!acc.ok) {
      return { ok: false, code: 'NOT_ACCEPTED', messageEn: acc.reasonEn, messageZh: acc.reasonZh };
    }
    if (st.location.kind === 'kitchen_tray') {
      return {
        ok: false,
        code: 'KITCHEN_TRAY_LOCKED',
        messageEn: 'Items on the kitchen tray can only be moved by kitchen actions.',
        messageZh: '托盘里的食材只能在厨房动作中移动哦。',
      };
    }
    // 成品造型栈仅一件且不可拆分；拆分会破坏作品外观对应关系
    if (st.dishLook && qty !== 1) {
      return { ok: false, code: 'INVALID_QTY', messageEn: 'A plated dish cannot be split.', messageZh: '成品菜只能整份移动哦。' };
    }
    const units = qty * sizeUnitsOfItem(st.itemKind, st.sku);
    if (units > remFree) {
      return {
        ok: false,
        code: 'CONTAINER_FULL',
        messageEn: 'Not enough space in target container.',
        messageZh: '目标容器空间不足，整批转移已取消，原物品安全保留。',
      };
    }
    remFree -= units;
    plannedQtyByStack.set(entry.stackId, alreadyPlanned + qty);
    resolvedOps.push({ stack: st, qty, units });
  }

  // 第二遍原子写入并合并同容器同 SKU 堆
  const targetLoc: StackLocation =
    plan.target.kind === 'bag'
      ? { kind: 'bag', bagId: plan.target.bagId }
      : { kind: 'home_container', containerId: (plan.target as { kind: 'home_container'; containerId: HomeStorageContainerId }).containerId };

  for (const op of resolvedOps) {
    const srcIdx = next.stacks.findIndex((s) => s.stackId === op.stack.stackId);
    if (srcIdx < 0) continue;
    const cur = next.stacks[srcIdx];
    const movedLook = cur.dishLook;
    const left = cur.quantity - op.qty;
    if (left <= 0) {
      next.stacks.splice(srcIdx, 1);
    } else {
      next.stacks[srcIdx] = { ...cur, quantity: left };
    }

    if (!mergeOrAddStack(next, cur.itemKind, cur.sku, op.qty, cur.ownerId, targetLoc, idGenerator, movedLook ? { dishLook: movedLook } : undefined)) {
      return {
        ok: false,
        code: 'MAX_STACKS_REACHED',
        messageEn: 'No stack space left for these items. Nothing was moved.',
        messageZh: '叠放格位不够啦，本次转移已整批取消，原物品没有变动。',
      };
    }
    movedCount += op.qty;
    movedUnits += op.units;
  }

  next.revision += 1;
  return { ok: true, next, data: { movedCount, movedUnits } };
}

function sameStackLocation(a: StackLocation, b: StackLocation): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'bag' && b.kind === 'bag') return a.bagId === b.bagId;
  if (a.kind === 'hand' && b.kind === 'hand') return a.slot === b.slot;
  if (a.kind === 'home_container' && b.kind === 'home_container') return a.containerId === b.containerId;
  if (a.kind === 'pickup_counter' && b.kind === 'pickup_counter') return a.mapId === b.mapId && a.orderId === b.orderId;
  if (a.kind === 'world' && b.kind === 'world') return a.mapId === b.mapId && a.x === b.x && a.y === b.y;
  if (a.kind === 'kitchen_tray' && b.kind === 'kitchen_tray') return a.sessionId === b.sessionId;
  return false;
}

/** 计算一批栈中能与指定 (itemKind, sku, ownerId, location) 合并的剩余容量总和 */
function mergeableStackRoom(
  stacks: readonly InventoryStack[],
  itemKind: StackItemKind,
  sku: string,
  ownerId: string,
  location: StackLocation,
): number {
  if (location.kind === 'kitchen_tray') return 0;
  const maxStack = maxStackQuantityOf(itemKind);
  let room = 0;
  for (const s of stacks) {
    if (s.dishLook || s.itemKind !== itemKind || s.sku !== sku || s.ownerId !== ownerId) continue;
    if (!sameStackLocation(s.location, location) || s.quantity >= maxStack) continue;
    room += maxStack - s.quantity;
  }
  return room;
}

/** 不改状态地计算目标位置当前最多还能叠放多少件该商品（受未满栈余量与全局 MAX_STACKS 双重约束） */
export function maxStackFitQuantity(
  state: PhysicalInventoryState,
  itemKind: StackItemKind,
  sku: string,
  ownerId: string,
  location: StackLocation,
): number {
  const maxStack = maxStackQuantityOf(itemKind);
  const mergeRoom = mergeableStackRoom(state.stacks, itemKind, sku, ownerId, location);
  const newStackSlots = Math.max(0, MAX_STACKS - state.stacks.length);
  return mergeRoom + newStackSlots * maxStack;
}

/**
 * 合并或新增物品栈（原子写入，返回是否全部成功放入）：
 * - 遵守每格叠加上限（材料 10 件/格，其余沿用 999），同容器同 SKU 先填满未满栈再开新栈；
 * - 材料必须是合法材料 ID，且绝不写进家中容器或厨房托盘；
 * - 全部放入会超过 MAX_STACKS 或 ID 生成冲突时返回 false，且 state 完全不被修改（绝不静默截断或部分写入）。
 */
export function mergeOrAddStack(
  state: PhysicalInventoryState,
  itemKind: StackItemKind,
  sku: string,
  qty: number,
  ownerId: string,
  location: StackLocation,
  idGenerator: () => string,
  extra?: { dishLook?: StackDishLook },
): boolean {
  if (!Number.isSafeInteger(qty) || qty < 0) return false;
  if (qty === 0) return true;
  if (itemKind === 'material'
      && (!isFashionMaterialId(sku) || location.kind === 'home_container' || location.kind === 'kitchen_tray')) {
    return false;
  }
  const incomingLook = extra?.dishLook;
  // 66 号 §6.1：不同作品按 SKU 不合并；带造型成品不与普通栈合并；托盘格永不合并
  const allowMerge = !incomingLook && location.kind !== 'kitchen_tray';
  const maxStack = maxStackQuantityOf(itemKind);
  const mergeRoom = allowMerge
    ? mergeableStackRoom(state.stacks, itemKind, sku, ownerId, location)
    : 0;
  if (qty > mergeRoom + Math.max(0, MAX_STACKS - state.stacks.length) * maxStack) return false;

  const updates: Array<{ index: number; nextQty: number }> = [];
  let remaining = qty;
  if (allowMerge && mergeRoom > 0) {
    for (let i = 0; i < state.stacks.length && remaining > 0; i++) {
      const s = state.stacks[i];
      if (s.dishLook || s.itemKind !== itemKind || s.sku !== sku || s.ownerId !== ownerId) continue;
      if (!sameStackLocation(s.location, location) || s.quantity >= maxStack) continue;
      const take = Math.min(remaining, maxStack - s.quantity);
      if (take <= 0) continue;
      updates.push({ index: i, nextQty: s.quantity + take });
      remaining -= take;
    }
  }
  const newChunks: number[] = [];
  while (remaining > 0) {
    const chunk = Math.min(maxStack, remaining);
    newChunks.push(chunk);
    remaining -= chunk;
  }

  const usedIds = new Set(state.stacks.map((s) => s.stackId));
  const newIds: string[] = [];
  for (let i = 0; i < newChunks.length; i++) {
    let found: string | null = null;
    for (let attempt = 0; attempt < 32; attempt++) {
      const candidate = idGenerator();
      if (typeof candidate === 'string' && candidate.length > 0 && !usedIds.has(candidate)) {
        found = candidate;
        break;
      }
    }
    if (!found) return false;
    usedIds.add(found);
    newIds.push(found);
  }

  for (const u of updates) {
    state.stacks[u.index] = { ...state.stacks[u.index], quantity: u.nextQty };
  }
  for (let i = 0; i < newChunks.length; i++) {
    state.stacks.push({
      stackId: newIds[i],
      itemKind,
      sku,
      quantity: newChunks[i],
      ownerId,
      location: { ...location } as StackLocation,
      ...(incomingLook
        ? { dishLook: { workId: incomingLook.workId, look: cloneDishLook(incomingLook.look) } }
        : {}),
    });
  }
  return true;
}

// ───────────────────── 结账装包预检与原子交付（§17.5 & §18.2）─────────────────────

export interface CheckoutGoodLine {
  readonly kind: 'pantry' | 'treat' | 'item' | 'theme' | 'furniture' | 'service' | 'bag' | 'material';
  readonly id: string;
  readonly qty: number;
}

export type CheckoutDeliveryTarget =
  | { readonly kind: 'bag'; readonly bagId: string }
  | { readonly kind: 'new_shopping_bag'; readonly bagIndex: number }
  | { readonly kind: 'pickup_counter'; readonly mapId: string };

export interface CheckoutPackingAllocation {
  readonly itemKind: PortableStackKind;
  readonly sku: string;
  readonly qty: number;
  readonly target: CheckoutDeliveryTarget;
}

export interface CheckoutPackingPlan {
  readonly buyShoppingBags: number;
  readonly allocations: readonly CheckoutPackingAllocation[];
  readonly totalPortableUnits: number;
  readonly fits: boolean;
  readonly shortUnits: number;
  readonly reasonEn?: string;
  readonly reasonZh?: string;
}

function checkoutLineStackSku(kind: PortableStackKind, id: string): string | null {
  if (kind === 'material') return isFashionMaterialId(id) ? id : null;
  if (kind === 'pantry') {
    const def = resolveSupermarketSku(id);
    return def ? def.id : null;
  }
  return id;
}

function targetStackLocationForSim(target: CheckoutDeliveryTarget, orderId: string): StackLocation {
  if (target.kind === 'bag') return { kind: 'bag', bagId: target.bagId };
  if (target.kind === 'new_shopping_bag') return { kind: 'bag', bagId: `__sim_shop_bag_${target.bagIndex}` };
  return { kind: 'pickup_counter', mapId: target.mapId, orderId };
}

/**
 * 为当前购物车便携商品自动计算合法装包预案（绝不自动塞进家庭冰箱）：
 * 1. 优先装入当前已装备的个人包（双肩包 / 手提包）；
 * 2. 若双手正在推车或剩余容量不足，可按需配置新环保购物袋（明示价格 1 币/个）或先放入收银领取台（付后还车再拿）；
 * 3. 若仍无法装下，明确返回 shortUnits 阻止扣款。
 */
export function buildCheckoutPackingPlan(
  state: PhysicalInventoryState,
  goods: readonly CheckoutGoodLine[],
  opts: {
    mapId: string;
    allowNewShoppingBags?: number;
    usePickupCounter?: boolean;
  },
): CheckoutPackingPlan {
  const portableLines: Array<{ itemKind: PortableStackKind; sku: string; qty: number; unitSize: number }> = [];
  for (const g of goods) {
    if (isPortableStackKind(g.kind)) {
      const sku = checkoutLineStackSku(g.kind, g.id);
      if (sku === null) continue;
      const qty = Math.max(0, Math.floor(g.qty));
      if (qty <= 0) continue;
      portableLines.push({
        itemKind: g.kind,
        sku,
        qty,
        unitSize: sizeUnitsOfItem(g.kind, sku),
      });
    }
  }
  const totalPortableUnits = portableLines.reduce((sum, l) => sum + l.qty * l.unitSize, 0);
  if (totalPortableUnits === 0) {
    return { buyShoppingBags: 0, allocations: [], totalPortableUnits: 0, fits: true, shortUnits: 0 };
  }

  // 在隔离副本上同步模拟叠堆（材料每格 ≤10 件 + 全局 MAX_STACKS），确保本计划交给 applyCheckoutPackingToState 必然可原子执行
  const simState = clonePhysicalInventory(state);
  let simIdSeq = 1;
  const simIdGen = (): string => `stk_sim_${simIdSeq++}`;
  const simOwnerId = state.bags[0]?.ownerId ?? state.stacks[0]?.ownerId ?? 'sim';

  // 若选择收银领取台（如双手推车尚未还车，付款后放在领取台，还车后再领取装包）
  if (opts.usePickupCounter) {
    const allocations: CheckoutPackingAllocation[] = [];
    const target: CheckoutDeliveryTarget = { kind: 'pickup_counter', mapId: opts.mapId };
    const loc: StackLocation = { kind: 'pickup_counter', mapId: opts.mapId, orderId: '__sim_plan' };
    let shortUnits = 0;
    for (const l of portableLines) {
      const take = Math.min(l.qty, maxStackFitQuantity(simState, l.itemKind, l.sku, simOwnerId, loc));
      if (take > 0) {
        mergeOrAddStack(simState, l.itemKind, l.sku, take, simOwnerId, loc, simIdGen);
        allocations.push({ itemKind: l.itemKind, sku: l.sku, qty: take, target });
      }
      if (l.qty - take > 0) shortUnits += (l.qty - take) * l.unitSize;
    }
    if (shortUnits > 0) {
      return {
        buyShoppingBags: 0,
        allocations: [],
        totalPortableUnits,
        fits: false,
        shortUnits,
        reasonEn: 'Too many separate item stacks to place right now. Please pick up earlier items first.',
        reasonZh: '背包叠放格位不够啦，先整理或领取之前的物品吧。',
      };
    }
    return {
      buyShoppingBags: Math.max(0, Math.min(2, Math.floor(opts.allowNewShoppingBags ?? 0))),
      allocations,
      totalPortableUnits,
      fits: true,
      shortUnits: 0,
    };
  }

  // 统计当前已装备包与可用新建购物袋容量
  const equipped = getEquippedBags(state);
  const buckets: Array<{ target: CheckoutDeliveryTarget; free: number }> = equipped.map((b) => ({
    target: { kind: 'bag', bagId: b.instanceId },
    free: bagFreeUnits(state, b.instanceId),
  }));

  const maxNewBags = Math.max(0, Math.min(2, Math.floor(opts.allowNewShoppingBags ?? 0)));
  // 检查空手数（若当前未推车，每只空手可拿 1 个新环保购物袋；最多 2 个手提包）
  const curHandBags = equipped.filter((b) => b.location.kind === 'equipped' && b.location.slot !== 'back').length;
  const maxHandBagsCanHold = Math.max(0, 2 - curHandBags);
  const shopBagCap = BAG_DEF_MAP.get('carry.shopping_bag')!.capacityUnits;
  const allowedNew = Math.min(maxNewBags, maxHandBagsCanHold);
  for (let i = 0; i < allowedNew; i++) {
    buckets.push({ target: { kind: 'new_shopping_bag', bagIndex: i }, free: shopBagCap });
  }

  const allocations: CheckoutPackingAllocation[] = [];
  let shortUnits = 0;
  let usedNewBags = 0;

  for (const line of portableLines) {
    let remQty = line.qty;
    for (const b of buckets) {
      if (remQty <= 0) break;
      const loc = targetStackLocationForSim(b.target, '__sim_plan');
      const byStacks = maxStackFitQuantity(simState, line.itemKind, line.sku, simOwnerId, loc);
      const canFit = Math.min(Math.floor(b.free / line.unitSize), byStacks);
      if (canFit <= 0) continue;
      const take = Math.min(remQty, canFit);
      mergeOrAddStack(simState, line.itemKind, line.sku, take, simOwnerId, loc, simIdGen);
      allocations.push({ itemKind: line.itemKind, sku: line.sku, qty: take, target: b.target });
      b.free -= take * line.unitSize;
      remQty -= take;
      if (b.target.kind === 'new_shopping_bag') {
        usedNewBags = Math.max(usedNewBags, b.target.bagIndex + 1);
      }
    }
    if (remQty > 0) {
      shortUnits += remQty * line.unitSize;
    }
  }

  if (shortUnits > 0) {
    return {
      buyShoppingBags: usedNewBags,
      allocations,
      totalPortableUnits,
      fits: false,
      shortUnits,
      reasonEn: `Need ${shortUnits} more bag slots! Add a shopping bag, use the pickup counter, or put some items back.`,
      reasonZh: `随身包还差 ${shortUnits} 格空间哦！可以加购环保购物袋、先放领取台，或者退回几件商品再结账。`,
    };
  }

  return {
    buyShoppingBags: usedNewBags,
    allocations,
    totalPortableUnits,
    fits: true,
    shortUnits: 0,
  };
}

/**
 * 服务端/客户端共用：校验并原子写入结账装包交付（严禁 Math.min 截断、严禁静默塞进家庭冰箱）。
 */
export function applyCheckoutPackingToState(
  state: PhysicalInventoryState,
  characterId: string,
  orderId: string,
  goods: readonly CheckoutGoodLine[],
  packing: {
    readonly buyShoppingBags?: number;
    readonly allocations: readonly CheckoutPackingAllocation[];
  },
  idGenerator: () => string,
  nowMs: number,
): InventoryOpResult<{ createdBagIds: string[]; deliveredToPickup: boolean }> {
  const next = clonePhysicalInventory(state);
  const buyBags = Math.max(0, Math.min(2, Math.floor(packing.buyShoppingBags ?? 0)));
  const createdBagIds: string[] = [];

  // 1) 为新购购物袋创建真实包实例（优先装备空手，推车中则先置于超市领取位）
  const shopBagDef = BAG_DEF_MAP.get('carry.shopping_bag')!;
  for (let i = 0; i < buyBags; i++) {
    if (next.bags.length >= MAX_BAGS) {
      return {
        ok: false,
        code: 'MAX_BAGS_REACHED',
        messageEn: 'You have too many bags already!',
        messageZh: '你已经拥有很多包啦，先整理一下吧！',
      };
    }
    const bagId = `bag_shop_${orderId}_${i}`;
    let loc: BagLocation = { kind: 'world', mapId: 'supermarket', x: 0, y: 0 };
    if (!next.hands.twoHandTool && !next.hands.right_hand) {
      loc = { kind: 'equipped', slot: 'right_hand' };
      next.hands.right_hand = { kind: 'bag', bagId };
    } else if (!next.hands.twoHandTool && !next.hands.left_hand) {
      loc = { kind: 'equipped', slot: 'left_hand' };
      next.hands.left_hand = { kind: 'bag', bagId };
    } else {
      loc = { kind: 'locker', mapId: 'supermarket', lockerId: `pickup_${orderId}` };
    }
    next.bags.push({
      instanceId: bagId,
      defId: shopBagDef.id,
      ownerId: characterId,
      location: loc,
    });
    createdBagIds.push(bagId);
  }

  // 2) 校验每个便携商品（食材 / 甜品 / 缝纫材料）的分配总量精确等于购买总量
  const expectedPortable = new Map<string, number>();
  for (const g of goods) {
    if (isPortableStackKind(g.kind)) {
      const sku = checkoutLineStackSku(g.kind, g.id);
      if (sku === null) {
        return { ok: false, code: 'UNKNOWN_SKU', messageEn: 'Unknown item in this order.', messageZh: '订单里有不认识的商品哦。' };
      }
      const k = `${g.kind}:${sku}`;
      expectedPortable.set(k, (expectedPortable.get(k) ?? 0) + Math.floor(g.qty));
    } else if (g.kind === 'furniture' || g.kind === 'theme' || g.kind === 'item') {
      next.deliveries.push({
        orderId,
        kind: g.kind,
        id: g.id,
        qty: Math.floor(g.qty),
        deliveredAt: nowMs,
      });
    }
  }
  if (next.deliveries.length > 30) next.deliveries = next.deliveries.slice(-30);

  const allocatedPortable = new Map<string, number>();
  let deliveredToPickup = false;

  for (const alloc of packing.allocations) {
    if (!isPortableStackKind(alloc.itemKind)) {
      return { ok: false, code: 'INVALID_PACKING', messageEn: 'Invalid item kind in packing.', messageZh: '装包清单里有不能装包的种类哦。' };
    }
    const sku = checkoutLineStackSku(alloc.itemKind, alloc.sku);
    if (sku === null) {
      return { ok: false, code: 'UNKNOWN_SKU', messageEn: 'Unknown item in packing.', messageZh: '装包清单里有不认识的商品哦。' };
    }
    const qty = Math.floor(alloc.qty);
    if (qty <= 0) {
      return { ok: false, code: 'INVALID_PACKING', messageEn: 'Invalid packing quantity.', messageZh: '装包数量无效。' };
    }
    const k = `${alloc.itemKind}:${sku}`;
    allocatedPortable.set(k, (allocatedPortable.get(k) ?? 0) + qty);

    const units = qty * sizeUnitsOfItem(alloc.itemKind, sku);
    if (alloc.target.kind === 'pickup_counter') {
      deliveredToPickup = true;
      const okStack = mergeOrAddStack(
        next,
        alloc.itemKind,
        sku,
        qty,
        characterId,
        { kind: 'pickup_counter', mapId: alloc.target.mapId, orderId },
        idGenerator,
      );
      if (!okStack) {
        return {
          ok: false,
          code: 'MAX_STACKS_REACHED',
          messageEn: 'No stack space left for these items.',
          messageZh: '叠放格位不够啦，请先整理或领取已有物品再结账。',
        };
      }
    } else {
      const bagId =
        alloc.target.kind === 'new_shopping_bag'
          ? createdBagIds[alloc.target.bagIndex]
          : alloc.target.bagId;
      if (!bagId || !next.bags.some((b) => b.instanceId === bagId)) {
        return { ok: false, code: 'BAG_NOT_FOUND', messageEn: 'Selected bag not found.', messageZh: '选择的包不存在。' };
      }
      if (bagFreeUnits(next, bagId) < units) {
        return {
          ok: false,
          code: 'BAG_FULL',
          messageEn: 'Not enough bag space for all items.',
          messageZh: '包里装不下全部商品啦，结账前请调整装包方案。',
        };
      }
      const okStack = mergeOrAddStack(next, alloc.itemKind, sku, qty, characterId, { kind: 'bag', bagId }, idGenerator);
      if (!okStack) {
        return {
          ok: false,
          code: 'MAX_STACKS_REACHED',
          messageEn: 'No stack space left for these items.',
          messageZh: '包里叠放格位不够啦，结账前请调整装包方案。',
        };
      }
    }
  }

  // 双向核对：既不少装也不多装（杜绝客户端在 packing 里夹带未购买商品）
  for (const k of new Set([...expectedPortable.keys(), ...allocatedPortable.keys()])) {
    const need = expectedPortable.get(k) ?? 0;
    if (need <= 0 || (allocatedPortable.get(k) ?? 0) !== need) {
      return {
        ok: false,
        code: 'INCOMPLETE_PACKING',
        messageEn: 'Every item needs a bag or pickup spot before checkout.',
        messageZh: '每件商品都要先安排好装进哪个包或领取台再付款哦！',
      };
    }
  }

  next.revision += 1;
  return { ok: true, next, data: { createdBagIds, deliveredToPickup } };
}

// ───────────────────── 权威做菜与合法消费（不远程消费家中库存）─────────────────────

/**
 * 66 号 §6.1/§6.3：旧“裸 dishId 直接做菜”入口禁止成功。
 * 正式烹饪必须先由厨房命令把真实食材备到托盘、走到灶台就位并 Atomic cook；这里保留旧签名只为让旧调用方得到明确失败。
 */
export function cookHomeRecipeInState(
  state: PhysicalInventoryState,
  characterId: string,
  dishId: string,
  idGenerator: () => string,
): InventoryOpResult<{ dishKey: `home:${string}`; firstTime: boolean }> {
  void state;
  void characterId;
  void idGenerator;
  if (!HOME_DISH_MAP.has(dishId)) {
    return { ok: false, code: 'UNKNOWN_RECIPE', messageEn: 'Unknown recipe.', messageZh: '未知家常菜谱。' };
  }
  return {
    ok: false,
    code: 'UPDATE_REQUIRED',
    messageEn: 'Cooking now happens at the stove with a real kitchen tray. Please update and prepare the ingredients on the tray first.',
    messageZh: '现在要先把食材放到厨房托盘，再走到灶台亲手做菜哦，请更新后从厨房开始吧！',
  };
}

/** 消费一件真实位于当前可达位置（随身包 / 手中 / 若在家则含家中容器）的即食食品或成品菜 */
export function consumeItemInState(
  state: PhysicalInventoryState,
  opts: {
    readonly stackId: string;
    readonly currentMapId: string;
    readonly feedPet?: boolean;
  },
): InventoryOpResult<{ sku: string; itemKind: StackItemKind; isDrink: boolean }> {
  const next = clonePhysicalInventory(state);
  const idx = next.stacks.findIndex((s) => s.stackId === opts.stackId);
  if (idx < 0) {
    return { ok: false, code: 'NOT_FOUND', messageEn: 'Food not found.', messageZh: '找不到这份食物啦。' };
  }
  const st = next.stacks[idx];
  const bagById = new Map(next.bags.map((b) => [b.instanceId, b]));

  // 地点门禁：非小屋场景严禁远程消费家中冰箱/食品柜食物
  if (st.location.kind === 'home_container' && opts.currentMapId !== 'home') {
    return {
      ok: false,
      code: 'REMOTE_HOME_BLOCKED',
      messageEn: 'That food is at home! Put it in your bag to bring it along.',
      messageZh: '这份食物放在家里的冰箱哦，下次先装进随身包再带出门吧！',
    };
  }
  if (st.location.kind === 'bag') {
    const bag = bagById.get(st.location.bagId);
    if (!bag || bag.location.kind !== 'equipped' || bag.ownerId !== st.ownerId) {
      return {
        ok: false,
        code: 'BAG_NOT_CARRIED',
        messageEn: 'Pick up that bag first.',
        messageZh: '请先拿起那个包再取出食物哦！',
      };
    }
  }
  if (st.location.kind === 'pickup_counter') {
    return {
      ok: false,
      code: 'AT_PICKUP_COUNTER',
      messageEn: 'Take your items from the pickup counter first.',
      messageZh: '先去领取台拿回已买的商品吧！',
    };
  }
  // 66 号 §6.1：托盘里的食材/成品只归厨房命令处理，非厨房命令不得吃、卖、丢、叠包或迁移
  if (st.location.kind === 'kitchen_tray') {
    return {
      ok: false,
      code: 'KITCHEN_TRAY_LOCKED',
      messageEn: 'That is on the kitchen tray. Use the kitchen actions first!',
      messageZh: '这份东西还在厨房托盘里，请先用厨房动作处理哦！',
    };
  }
  if (st.location.kind === 'world') {
    return {
      ok: false,
      code: 'NOT_REACHABLE',
      messageEn: 'Pick that up first.',
      messageZh: '请先把地上的东西拿起来哦！',
    };
  }
  if (st.location.kind === 'hand') {
    const holding = next.hands[st.location.slot];
    if (next.hands.twoHandTool || holding?.kind !== 'stack' || holding.stackId !== st.stackId) {
      return {
        ok: false,
        code: 'NOT_HELD',
        messageEn: 'That item is not in your hand.',
        messageZh: '这件东西现在不在手里哦！',
      };
    }
  }

  let isDrink = false;
  if (st.itemKind === 'material') {
    return {
      ok: false,
      code: 'NOT_EDIBLE',
      messageEn: 'Sewing materials are for making clothes, not for eating!',
      messageZh: '缝纫材料是做衣服用的，不能吃哦！',
    };
  }
  if (st.itemKind === 'pantry') {
    const def = resolveSupermarketSku(st.sku);
    if (!def) return { ok: false, code: 'UNKNOWN_SKU', messageEn: 'Unknown item.', messageZh: '未知商品。' };
    if (!def.readyToEat && !(opts.feedPet && def.petEdible)) {
      return {
        ok: false,
        code: 'NEEDS_COOKING',
        messageEn: 'Let us cook this in the kitchen first!',
        messageZh: '这份食材需要先回厨房做熟再吃哦！',
      };
    }
    isDrink = Boolean(def.isDrink);
  } else if (st.itemKind === 'treat') {
    const dish = HOME_DISH_MAP.get(st.sku);
    isDrink = dish?.category === 'drink' || st.sku === 'milk_tea' || st.sku === 'berry_smoothie';
  } else {
    return {
      ok: false,
      code: 'NOT_EDIBLE',
      messageEn: 'You cannot eat that!',
      messageZh: '这件物品不能吃哦！',
    };
  }

  if (st.quantity <= 1) {
    next.stacks.splice(idx, 1);
    if (st.location.kind === 'hand') {
      const slot = st.location.slot;
      if (next.hands[slot]?.kind === 'stack' && next.hands[slot]?.stackId === st.stackId) {
        next.hands[slot] = null;
      }
    }
  } else {
    next.stacks[idx] = { ...st, quantity: st.quantity - 1 };
  }
  next.revision += 1;
  return { ok: true, next, data: { sku: st.sku, itemKind: st.itemKind, isDrink } };
}

// ───────────────────── 统一动作前置条件校验（§18.4）─────────────────────

export interface ItemActionPreconditionInput {
  readonly action: ItemActionId;
  readonly state: PhysicalInventoryState;
  readonly currentMapId: string;
  readonly ownerId: string;
  readonly actorId: string;
  readonly itemKind?: StackItemKind | 'bag' | 'cash' | 'receipt' | 'trash';
  readonly sku?: string;
  readonly bagId?: string;
  readonly stackId?: string;
  readonly targetContainer?: ContainerEndpoint;
  readonly unpaidStoreItem?: boolean;
  readonly isReachable?: boolean;
  readonly inJobRestrictedArea?: boolean;
}

export interface ItemActionPreconditionResult {
  readonly allowed: boolean;
  readonly reasonCode?: string;
  readonly reasonEn?: string;
  readonly reasonZh?: string;
}

export function checkItemActionPrecondition(input: ItemActionPreconditionInput): ItemActionPreconditionResult {
  if (input.isReachable === false) {
    return {
      allowed: false,
      reasonCode: 'UNREACHABLE',
      reasonEn: 'Walk closer first!',
      reasonZh: '先走近一点再操作哦！',
    };
  }
  // 66 号 §6.1：除厨房命令外，任何普通动作都不得触碰托盘里的东西或把东西放进托盘
  const trayStack = input.stackId ? input.state.stacks.find((s) => s.stackId === input.stackId) : undefined;
  if ((trayStack?.location.kind === 'kitchen_tray' || isKitchenTrayEndpoint(input.targetContainer)) && input.action !== 'inspect') {
    return {
      allowed: false,
      reasonCode: 'KITCHEN_TRAY_LOCKED',
      reasonEn: 'Items on the kitchen tray can only be handled by kitchen actions.',
      reasonZh: '托盘里的食材只能在厨房动作里处理哦。',
    };
  }
  if (input.ownerId !== input.actorId && input.action !== 'inspect' && input.action !== 'pick_up') {
    return {
      allowed: false,
      reasonCode: 'NOT_OWNER',
      reasonEn: 'That belongs to someone else.',
      reasonZh: '这不是你的物品哦。',
    };
  }
  if (input.unpaidStoreItem && (input.action === 'eat' || input.action === 'drink' || input.action === 'store' || input.action === 'give')) {
    return {
      allowed: false,
      reasonCode: 'UNPAID_ITEM',
      reasonEn: 'Please pay at the checkout first.',
      reasonZh: '还没结账呢，先去收银台付钱吧！',
    };
  }
  if (input.itemKind === 'material' || trayStack?.itemKind === 'material') {
    if (input.action === 'eat' || input.action === 'drink') {
      return {
        allowed: false,
        reasonCode: 'NOT_EDIBLE',
        reasonEn: 'Sewing materials are for making clothes, not for eating!',
        reasonZh: '缝纫材料是做衣服用的，不能吃哦！',
      };
    }
    if (input.targetContainer?.kind === 'home_container') {
      return {
        allowed: false,
        reasonCode: 'NOT_ACCEPTED',
        reasonEn: 'Sewing materials belong in your bag, not in home containers.',
        reasonZh: '缝纫材料要装在包包里，不能放进家中的冰箱或储物柜哦。',
      };
    }
  }
  if ((input.itemKind === 'cash' || input.itemKind === 'receipt') && input.targetContainer?.kind === 'bag') {
    return {
      allowed: false,
      reasonCode: 'CASH_ONLY_IN_WALLET',
      reasonEn: 'Keep Star Coins and bank receipts in your wallet or piggy bank.',
      reasonZh: '星光币和银行存单只能放在随身钱包或存钱罐里，不能放普通背包哦！',
    };
  }
  if (input.itemKind === 'bag' && input.targetContainer?.kind === 'bag') {
    return {
      allowed: false,
      reasonCode: 'NO_BAG_NESTING',
      messageEn: 'Bags cannot go inside another bag.',
      reasonEn: 'Bags cannot go inside another bag.',
      reasonZh: '不能把包放进另一个包里哦！',
    } as ItemActionPreconditionResult;
  }
  if (input.action === 'discard') {
    if (input.itemKind !== 'trash') {
      return {
        allowed: false,
        reasonCode: 'CANNOT_DISCARD',
        reasonEn: 'Keep this safe! Only trash goes in the bin.',
        reasonZh: '贵重物品、基础包和食物不能扔进垃圾桶哦！',
      };
    }
  }
  if (input.action === 'pick_up' || input.action === 'take_out') {
    if (input.state.hands.twoHandTool) {
      return {
        allowed: false,
        reasonCode: 'TWO_HAND_TOOL_BUSY',
        reasonEn: 'Park your cart first so you have a free hand.',
        reasonZh: '双手正推着车呢，先停好车腾出手吧！',
      };
    }
    if (input.itemKind === 'bag' && input.bagId) {
      const bag = input.state.bags.find((b) => b.instanceId === input.bagId);
      const def = bag ? BAG_DEF_MAP.get(bag.defId) : undefined;
      if (def?.grip === 'back' && input.state.backBagId && input.state.backBagId !== input.bagId) {
        return {
          allowed: false,
          reasonCode: 'BACK_OCCUPIED',
          reasonEn: 'Take off your current backpack first.',
          reasonZh: '背上已经背着双肩包啦，先取下来再换吧！',
        };
      }
      if (def?.grip === 'one_hand' && freeHandSlots(input.state).length === 0) {
        return {
          allowed: false,
          reasonCode: 'HANDS_FULL',
          reasonEn: 'I need a free hand.',
          reasonZh: '两只手都满啦，先放下一件再拿吧！',
        };
      }
    }
  }
  if ((input.action === 'eat' || input.action === 'drink') && input.stackId) {
    const sim = consumeItemInState(input.state, { stackId: input.stackId, currentMapId: input.currentMapId });
    if (!sim.ok) {
      return { allowed: false, reasonCode: sim.code, reasonEn: sim.messageEn, reasonZh: sim.messageZh };
    }
  }
  return { allowed: true };
}

// ───────────────────── 食谱轻量购物清单派生（§18.6）─────────────────────

export interface RecipeShoppingLine {
  readonly sku: string;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly need: number;
  readonly inHome: number;
  readonly inCarriedBags: number;
  readonly inUnpaidCart: number;
  readonly missing: number;
  readonly readyToStore: number;
  readonly freeStaple: boolean;
  readonly supermarketZoneEn: string;
  readonly supermarketZoneZh: string;
  // 66 号 §2.2 分位置与采购动作（每项均为非负整数）
  readonly fridge: number;
  readonly pantry: number;
  readonly bags: number;
  readonly hands: number;
  readonly tray: number;
  readonly inPickup: number;
  readonly buy: number;
  readonly pick: number;
  readonly pay: number;
}

export interface RecipeShoppingList {
  readonly recipeKey: `home:${string}`;
  readonly recipeEn: string;
  readonly recipeZh: string;
  readonly lines: readonly RecipeShoppingLine[];
  readonly totalMissing: number;
  readonly totalToStore: number;
  readonly readyToCook: boolean;
}

const ZONE_LABELS: Record<SupermarketZoneId, { en: string; zh: string }> = {
  produce: { en: 'Veggies & Fruit', zh: '蔬果区' },
  meat: { en: 'Meat & Eggs', zh: '肉蛋区' },
  seafood: { en: 'Seafood', zh: '海鲜水产区' },
  dairy: { en: 'Drinks & Dairy', zh: '乳品饮料区' },
  grocery: { en: 'Grocery & Dry Food', zh: '常温货架区' },
};

/**
 * 从权威库存实时派生食谱购物清单（66 号 §2.2 / 兼容旧签名）：
 * - F 冰箱、P 食品柜、B 已装备包、H 手槽与位置双向匹配的手持、T 当前会话托盘；
 * - L 已付待领（领取台）单列 pick，不催重买；C 为已知的当前玩家未付款车（由调用方传入且随离车清空）；
 * - 未装备包、地面、餐桌生料、他人栈、位置错位、异会话托盘都不直接下锅；免费仅自来水，不参与数量相加。
 */
export function deriveRecipeShoppingList(
  state: PhysicalInventoryState,
  recipeKey: string | null | undefined,
  cart?: Readonly<Record<string, number>> | null,
  characterId?: string,
): RecipeShoppingList | null {
  if (!recipeKey || !recipeKey.startsWith('home:')) return null;
  const localId = recipeKey.slice('home:'.length);
  const dish = HOME_DISH_MAP.get(localId);
  if (!dish) return null;

  const effectiveCharacterId = typeof characterId === 'string' && characterId.length > 0 ? characterId : null;
  const ownerMatches = (owner: string): boolean => effectiveCharacterId === null || owner === effectiveCharacterId;
  const bagById = new Map(state.bags.map((b) => [b.instanceId, b]));
  const traySessionId = state.kitchenV1?.session?.id ?? null;
  const lines: RecipeShoppingLine[] = [];

  for (const [sku, needRaw] of Object.entries(dish.ingredients)) {
    const need = Math.max(0, Math.trunc(Number(needRaw) || 0));
    const def = resolveSupermarketSku(sku);
    let fridge = 0;
    let pantry = 0;
    let bags = 0;
    let hands = 0;
    let tray = 0;
    let inPickup = 0;
    for (const st of state.stacks) {
      if (st.itemKind !== 'pantry' || st.sku !== sku || st.quantity <= 0) continue;
      if (!ownerMatches(st.ownerId)) continue;
      const loc = st.location;
      if (loc.kind === 'home_container') {
        if (loc.containerId === 'fridge') fridge += st.quantity;
        else if (loc.containerId === 'pantry_cabinet') pantry += st.quantity;
      } else if (loc.kind === 'bag') {
        const bag = bagById.get(loc.bagId);
        if (bag && bag.location.kind === 'equipped' && bag.ownerId === st.ownerId) bags += st.quantity;
      } else if (loc.kind === 'hand') {
        if (state.hands.twoHandTool) continue;
        const holding = state.hands[loc.slot];
        if (holding?.kind === 'stack' && holding.stackId === st.stackId) hands += st.quantity;
      } else if (loc.kind === 'kitchen_tray') {
        if (traySessionId && loc.sessionId === traySessionId) tray += st.quantity;
      } else if (loc.kind === 'pickup_counter') {
        inPickup += st.quantity;
      }
    }
    const cartRaw = cart?.[sku];
    const inUnpaidCart = Math.max(0, Math.trunc(Number(cartRaw) || 0));
    const inHome = fridge + pantry;
    const inCarriedBags = bags + hands;
    const owned = fridge + pantry + bags + hands + tray;
    const missing = Math.max(0, need - owned);
    const buy = Math.max(0, missing - inPickup - inUnpaidCart);
    const pick = Math.min(missing, inPickup);
    const pay = Math.min(Math.max(0, missing - inPickup), inUnpaidCart);
    const readyToStore = Math.min(inCarriedBags, Math.max(0, need - inHome));
    const z = def ? ZONE_LABELS[def.zone] : ZONE_LABELS.grocery;
    lines.push({
      sku,
      en: def?.en ?? sku,
      zh: def?.zh ?? sku,
      icon: def?.icon ?? '🧺',
      need,
      inHome,
      inCarriedBags,
      inUnpaidCart,
      missing,
      readyToStore,
      freeStaple: false,
      supermarketZoneEn: z.en,
      supermarketZoneZh: z.zh,
      fridge,
      pantry,
      bags,
      hands,
      tray,
      inPickup,
      buy,
      pick,
      pay,
    });
  }

  // 免费仅自来水：单列 Tap water / 自来水，不产生堆栈、不参与数量相加
  for (const staple of dish.freeStaples ?? []) {
    if (staple !== 'water') continue;
    lines.push({
      sku: 'staple:water',
      en: 'Tap water',
      zh: '自来水',
      icon: '🚰',
      need: 1,
      inHome: 0,
      inCarriedBags: 0,
      inUnpaidCart: 0,
      missing: 0,
      readyToStore: 0,
      freeStaple: true,
      supermarketZoneEn: 'Home Kitchen',
      supermarketZoneZh: '家中厨房',
      fridge: 0,
      pantry: 0,
      bags: 0,
      hands: 0,
      tray: 0,
      inPickup: 0,
      buy: 0,
      pick: 0,
      pay: 0,
    });
  }

  const totalMissing = lines.reduce((sum, l) => sum + l.missing, 0);
  const totalToStore = lines.reduce((sum, l) => sum + l.readyToStore, 0);
  return {
    recipeKey: dish.key,
    recipeEn: dish.en,
    recipeZh: dish.zh,
    lines,
    totalMissing,
    totalToStore,
    readyToCook: totalMissing === 0,
  };
}

/**
 * 66 号 §2.2：厨房取料合法来源栈（只读），按推荐顺序 H → F → P → B 返回，同处按 stackId 字典序：
 * - H 手槽与栈位置双向匹配的本人手持；
 * - F 本人冰箱；P 本人食品柜；
 * - B 本人已装备包内的栈（未装备包、他人包/他人栈、餐桌生料、地面、领取台、托盘均排除）。
 */
export function kitchenSourceStacks(state: PhysicalInventoryState, characterId: string): InventoryStack[] {
  if (typeof characterId !== 'string' || !characterId) return [];
  const bagById = new Map(state.bags.map((b) => [b.instanceId, b]));
  const hands: InventoryStack[] = [];
  const fridge: InventoryStack[] = [];
  const pantry: InventoryStack[] = [];
  const bags: InventoryStack[] = [];
  for (const st of state.stacks) {
    if (st.ownerId !== characterId || st.itemKind !== 'pantry' || st.quantity <= 0) continue;
    if (!resolveSupermarketSku(st.sku)) continue;
    const loc = st.location;
    if (loc.kind === 'hand') {
      if (state.hands.twoHandTool) continue;
      const holding = state.hands[loc.slot];
      if (holding?.kind === 'stack' && holding.stackId === st.stackId) hands.push(st);
    } else if (loc.kind === 'home_container' && loc.containerId === 'fridge') {
      fridge.push(st);
    } else if (loc.kind === 'home_container' && loc.containerId === 'pantry_cabinet') {
      pantry.push(st);
    } else if (loc.kind === 'bag') {
      const bag = bagById.get(loc.bagId);
      if (bag && bag.ownerId === characterId && bag.location.kind === 'equipped') bags.push(st);
    }
  }
  const byStackId = (a: InventoryStack, b: InventoryStack): number =>
    a.stackId < b.stackId ? -1 : a.stackId > b.stackId ? 1 : 0;
  hands.sort(byStackId);
  fridge.sort(byStackId);
  pantry.sort(byStackId);
  bags.sort(byStackId);
  return [...hands, ...fridge, ...pantry, ...bags];
}

// ───────────────────── 57 号 R5 / §6.1：手槽 ↔ 小物品位置的单一真源（纯逻辑，浏览器和服务端共用） ─────────────────────

/**
 * 小物品快照里和手槽有关的那一部分。shared 不依赖 game 的 SceneItemInstance，所以按结构类型收：
 * core/interaction/object.ts 的 SceneItemInstance 直接满足它。
 */
export interface SceneItemHandView {
  readonly instanceId: string;
  readonly location: { readonly kind: string; readonly actorId?: string; readonly slot?: string };
}

/** 物品在世界里的物理位置：和 core/scene/entityGeometry.ts 的 EntityPhysicalLocation 是同一组词（shared 不能反向依赖 game，这里再写一遍） */
export type ItemPhysicalLocation = 'floor' | 'hand' | 'surface' | 'container' | 'storage';

/** 这只手槽此刻引用着哪件小物品：没拿、或者拿的是包 / 魔杖 / 伞 = null */
export function sceneItemInHandSlot(holding: HandHolding | null | undefined): string | null {
  return holding?.kind === 'scene_item' && typeof holding.instanceId === 'string' && holding.instanceId ? holding.instanceId : null;
}

/** 小物品的位置是不是「在这只手里」：小物品位置里的手槽写法是 left / right，实体手槽是 left_hand / right_hand，这里对上 */
export function isSceneItemInHand(item: SceneItemHandView, slot: HandSlot): boolean {
  const loc = item.location;
  return loc.kind === 'hand' && loc.actorId === 'player' && loc.slot === (slot === 'left_hand' ? 'left' : 'right');
}

/**
 * 一次小物品转移之后两只手槽该是什么（权威 physical 的写入口，和 applyItemDrop 的结果配套使用）：
 * - 手槽引用着的小物品离开了这只手（放下 / 收纳 / 被换下）→ 清空；
 * - 手槽空着、而转移后有一件小物品声明在这只手里 → 写成引用它。只有空槽（或刚被清空的槽）会被写，从不顶掉包 / 魔杖 / 伞；
 * - 手槽拿着别的 scene_item 且它还在手里 → 不动。twoHandTool 不归这里管（拿着推车 / 托盘时能不能再拿玩具由动作前置条件决定）。
 * 没有变化时返回传入的对象本身（调用方按引用比较就知道要不要写存档）。
 */
export function handSlotsAfterSceneItemTransfer(
  hands: PhysicalInventoryState['hands'],
  after: readonly SceneItemHandView[],
): PhysicalInventoryState['hands'] {
  // 66 号 §6.1：双手工具（推车/厨房托盘）原子占用双手，不写两份手引用
  if (hands.twoHandTool) {
    if (hands.left_hand === null && hands.right_hand === null) return hands;
    return { left_hand: null, right_hand: null, twoHandTool: hands.twoHandTool };
  }
  const slots: readonly HandSlot[] = ['left_hand', 'right_hand'];
  const next: PhysicalInventoryState['hands'] = { left_hand: hands.left_hand, right_hand: hands.right_hand, twoHandTool: hands.twoHandTool };
  let changed = false;
  // 1. 离开这只手的：引用清掉
  for (const slot of slots) {
    const held = sceneItemInHandSlot(next[slot]);
    if (held === null) continue;
    const item = after.find((it) => it.instanceId === held);
    if (item && isSceneItemInHand(item, slot)) continue;
    next[slot] = null;
    changed = true;
  }
  // 2. 空槽认领：转移后声明在这只手里的那一件
  for (const slot of slots) {
    if (next[slot] !== null) continue;
    const claimant = after.find((it) => isSceneItemInHand(it, slot));
    if (!claimant) continue;
    next[slot] = { kind: 'scene_item', instanceId: claimant.instanceId };
    changed = true;
  }
  return changed ? next : hands;
}

/**
 * 背包此刻的物理位置（57 号 R5）：world = 在地面上；equipped = 在角色身上 / 手里（背着也算带着，没有地面占地）；
 * home_rack / anchor = 挂在家具上（表面附着）；home_storage = 收进家里；locker / cart_personal = 在别的容器里。
 */
export function bagPhysicalLocation(loc: BagLocation): ItemPhysicalLocation {
  switch (loc.kind) {
    case 'world':
      return 'floor';
    case 'equipped':
      return 'hand';
    case 'home_rack':
    case 'anchor':
      return 'surface';
    case 'home_storage':
      return 'storage';
    default:
      return 'container';
  }
}

/** 一摞物品此刻的物理位置：world = 地面；hand = 手里；pickup_counter = 放在取货台上（表面）；bag / home_container = 在容器里 */
export function stackPhysicalLocation(loc: StackLocation): ItemPhysicalLocation {
  switch (loc.kind) {
    case 'world':
      return 'floor';
    case 'hand':
      return 'hand';
    case 'pickup_counter':
      return 'surface';
    default:
      return 'container';
  }
}
