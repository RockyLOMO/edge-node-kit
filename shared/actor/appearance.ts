/**
 * 52 号 §4 / §6 / §7：前后端共用的统一外观目录、美容院服务目录、定价/套餐与打工订单纯规则（无 DOM / 存储 / 网络）。
 *
 * 单一真相来源：
 * - 角色创建页（create.ts）、美容院顾客模式、美容院三岗位打工、服务端权威结账与打工结算全部消费同一份目录与定价；
 * - 39 款发型 / 14 款发色 / 4 肤色 / 4 瞳色 / 23 妆容全部有唯一且无歧义的 canonical English（消除 L3 听力重名撞车；
 *   55 号新增 24 款发型和 4 款渐变发色，发型款式表在 game/src/renderers/actor/hairArt.ts，两边由单测对着）；
 * - 玩家发型、发色、瞳色为服务受保护字段，普通衣柜 / 普通 PUT 不得绕过付费修改；肤色免费且永不进入付费工单。
 */

export type AppearanceKind = 'skin' | 'eyes' | 'hairStyle' | 'hairColor' | 'lips' | 'blush' | 'eyeshadow';

export type BeautyZone = 'wash' | 'style' | 'color' | 'makeup';

export type BeautyActionKind =
  | 'wash_bubble'
  | 'wash_mask'
  | 'wash_dry'
  | 'brush'
  | 'style.cut'
  | 'style.braid'
  | 'style.curl'
  | 'dye'
  | 'clip'
  | 'lips'
  | 'blush'
  | 'eyeshadow'
  | 'eyeColor'
  | 'removeMakeup';

export type BeautyRoleId = 'wash_assistant' | 'hair_stylist' | 'makeup_artist';

export interface AppearanceEntry {
  readonly id: string;
  readonly kind: AppearanceKind;
  readonly en: string;
  readonly zh: string;
  readonly swatch?: string;
  readonly itemId?: string;
  readonly assetId?: string;
  readonly starterAvailable: boolean;
  readonly serviceEligible: boolean;
  readonly servicePrice: number;
  readonly isRemover?: boolean;
  readonly actionKind?: BeautyActionKind;
  readonly applyTarget: 'appearance.skin' | 'appearance.eyes' | 'outfit.hairStyle' | 'outfit.hairColor' | 'outfit.lips' | 'outfit.blush' | 'outfit.eyeshadow';
  readonly ownershipPolicy: 'free_always' | 'service_only' | 'home_or_service';
}

export interface BeautyServiceEntry {
  readonly id: string;
  readonly zone: BeautyZone;
  readonly actionKind: BeautyActionKind;
  readonly en: string;
  readonly zh: string;
  readonly price: number;
  readonly icon: string;
  readonly repeatable?: boolean;
  readonly targetKind?: AppearanceKind | 'crown';
  readonly targetId?: string;
  readonly isRemover?: boolean;
}

/** 玩家受美容院服务权威保护的槽位：普通衣柜/美妆间/普通 PUT 禁止改写 */
export const PLAYER_SERVICE_OUTFIT_SLOTS = ['hairStyle', 'hairColor'] as const;
export const PLAYER_SERVICE_APPEARANCE_FIELDS = ['eyes'] as const;

/** 全套妆容（非卸妆 lips + blush + eyeshadow 各 1 项）组合价 = 8（单项 3×3=9，省 1 币） */
export const FULL_MAKEUP_BUNDLE_PRICE = 8;
export const SINGLE_MAKEUP_PRICE = 3;

export const SKIN_CATALOG: readonly AppearanceEntry[] = [
  { id: 'peach', kind: 'skin', en: 'Peach skin tone', zh: '蜜桃肤色', swatch: '#FFE2CE', starterAvailable: true, serviceEligible: false, servicePrice: 0, applyTarget: 'appearance.skin', ownershipPolicy: 'free_always' },
  { id: 'cream', kind: 'skin', en: 'Cream skin tone', zh: '奶油肤色', swatch: '#FFF0E2', starterAvailable: true, serviceEligible: false, servicePrice: 0, applyTarget: 'appearance.skin', ownershipPolicy: 'free_always' },
  { id: 'honey', kind: 'skin', en: 'Honey skin tone', zh: '蜂蜜肤色', swatch: '#F5CFAE', starterAvailable: true, serviceEligible: false, servicePrice: 0, applyTarget: 'appearance.skin', ownershipPolicy: 'free_always' },
  { id: 'cocoa', kind: 'skin', en: 'Cocoa skin tone', zh: '可可肤色', swatch: '#B97B56', starterAvailable: true, serviceEligible: false, servicePrice: 0, applyTarget: 'appearance.skin', ownershipPolicy: 'free_always' },
];

export const EYE_COLOR_CATALOG: readonly AppearanceEntry[] = [
  { id: 'violet', kind: 'eyes', en: 'Violet eyes', zh: '紫色瞳孔', swatch: '#9333EA', starterAvailable: true, serviceEligible: true, servicePrice: 5, actionKind: 'eyeColor', applyTarget: 'appearance.eyes', ownershipPolicy: 'service_only' },
  { id: 'brown', kind: 'eyes', en: 'Brown eyes', zh: '棕色瞳孔', swatch: '#8B5A2B', starterAvailable: true, serviceEligible: true, servicePrice: 5, actionKind: 'eyeColor', applyTarget: 'appearance.eyes', ownershipPolicy: 'service_only' },
  { id: 'blue', kind: 'eyes', en: 'Blue eyes', zh: '蓝色瞳孔', swatch: '#2563EB', starterAvailable: true, serviceEligible: true, servicePrice: 5, actionKind: 'eyeColor', applyTarget: 'appearance.eyes', ownershipPolicy: 'service_only' },
  { id: 'green', kind: 'eyes', en: 'Green eyes', zh: '绿色瞳孔', swatch: '#059669', starterAvailable: true, serviceEligible: true, servicePrice: 5, actionKind: 'eyeColor', applyTarget: 'appearance.eyes', ownershipPolicy: 'service_only' },
];

/** 15 款合法发型：每款 canonical English 唯一，彻底消除 L3 听力重名撞车（补充 #1） */
export const HAIRSTYLE_CATALOG: readonly AppearanceEntry[] = [
  { id: 'hair_long', kind: 'hairStyle', en: 'long hair', zh: '长直发', itemId: 'hair_long', assetId: 'item.hair_long', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_twin', kind: 'hairStyle', en: 'twin tails', zh: '双马尾', itemId: 'hair_twin', assetId: 'item.hair_twin', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_bob', kind: 'hairStyle', en: 'bob hair', zh: '波波头', itemId: 'hair_bob', assetId: 'item.hair_bob', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_buns', kind: 'hairStyle', en: 'two buns', zh: '丸子头', itemId: 'hair_buns', assetId: 'item.hair_buns', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_pony', kind: 'hairStyle', en: 'ponytail', zh: '高马尾', itemId: 'hair_pony', assetId: 'item.hair_pony', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_curly', kind: 'hairStyle', en: 'curly hair', zh: '长卷发', itemId: 'hair_curly', assetId: 'item.hair_curly', starterAvailable: true, serviceEligible: true, servicePrice: 10, actionKind: 'style.curl', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_princess_waves', kind: 'hairStyle', en: 'princess waves', zh: '公主大波浪', itemId: 'hair_princess_waves', assetId: 'item.hair_princess_waves', starterAvailable: true, serviceEligible: true, servicePrice: 10, actionKind: 'style.curl', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_cat_ears', kind: 'hairStyle', en: 'cat-ear buns', zh: '猫耳双丸子', itemId: 'hair_cat_ears', assetId: 'item.hair_cat_ears', starterAvailable: true, serviceEligible: true, servicePrice: 10, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_boy_short', kind: 'hairStyle', en: 'short hair', zh: '清爽短发', itemId: 'hair_boy_short', assetId: 'item.hair_boy_short', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_boy_curly', kind: 'hairStyle', en: 'curly short hair', zh: '蓬松小卷发', itemId: 'hair_boy_curly', assetId: 'item.hair_boy_curly', starterAvailable: true, serviceEligible: true, servicePrice: 10, actionKind: 'style.curl', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_boy_cap', kind: 'hairStyle', en: 'cap-style short hair', zh: '棒球帽短发', itemId: 'hair_boy_cap', assetId: 'item.hair_boy_cap', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_side_pony', kind: 'hairStyle', en: 'side ponytail', zh: '侧马尾', itemId: 'hair_side_pony', assetId: 'item.hair_side_pony', starterAvailable: false, serviceEligible: true, servicePrice: 10, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_braids', kind: 'hairStyle', en: 'twin braids', zh: '双辫', itemId: 'hair_braids', assetId: 'item.hair_braids', starterAvailable: false, serviceEligible: true, servicePrice: 8, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_half_up', kind: 'hairStyle', en: 'half-up hair', zh: '半扎公主头', itemId: 'hair_half_up', assetId: 'item.hair_half_up', starterAvailable: false, serviceEligible: true, servicePrice: 10, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_short_curls', kind: 'hairStyle', en: 'short curls', zh: '短卷发', itemId: 'hair_short_curls', assetId: 'item.hair_short_curls', starterAvailable: false, serviceEligible: true, servicePrice: 10, actionKind: 'style.curl', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  // 55 号 §5.12：新增 24 款（男孩推荐 12 + 女孩推荐 12，男女都能选）；每组前 6 款创建时免费，其余由美容院服务解锁
  { id: 'hair_crop', kind: 'hairStyle', en: 'crew cut', zh: '清爽平头', itemId: 'hair_crop', assetId: 'item.hair_crop', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_side_part', kind: 'hairStyle', en: 'side part', zh: '三七分', itemId: 'hair_side_part', assetId: 'item.hair_side_part', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_fluffy', kind: 'hairStyle', en: 'fluffy hair', zh: '蓬松短发', itemId: 'hair_fluffy', assetId: 'item.hair_fluffy', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_tight_curls', kind: 'hairStyle', en: 'tight curls', zh: '小卷毛', itemId: 'hair_tight_curls', assetId: 'item.hair_tight_curls', starterAvailable: true, serviceEligible: true, servicePrice: 10, actionKind: 'style.curl', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_bowl', kind: 'hairStyle', en: 'bowl cut', zh: '西瓜头', itemId: 'hair_bowl', assetId: 'item.hair_bowl', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_spiky', kind: 'hairStyle', en: 'spiky hair', zh: '刺猬头', itemId: 'hair_spiky', assetId: 'item.hair_spiky', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_textured', kind: 'hairStyle', en: 'textured fringe', zh: '层次碎发', itemId: 'hair_textured', assetId: 'item.hair_textured', starterAvailable: false, serviceEligible: true, servicePrice: 8, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_middle_part', kind: 'hairStyle', en: 'middle part', zh: '中分', itemId: 'hair_middle_part', assetId: 'item.hair_middle_part', starterAvailable: false, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_sport_fade', kind: 'hairStyle', en: 'sport cut', zh: '运动短发', itemId: 'hair_sport_fade', assetId: 'item.hair_sport_fade', starterAvailable: false, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_wavy_mid', kind: 'hairStyle', en: 'wavy medium hair', zh: '微卷中长发', itemId: 'hair_wavy_mid', assetId: 'item.hair_wavy_mid', starterAvailable: false, serviceEligible: true, servicePrice: 10, actionKind: 'style.curl', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_mini_braid', kind: 'hairStyle', en: 'mini braid', zh: '小辫子', itemId: 'hair_mini_braid', assetId: 'item.hair_mini_braid', starterAvailable: false, serviceEligible: true, servicePrice: 8, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_asym_short', kind: 'hairStyle', en: 'asymmetric short hair', zh: '不对称短发', itemId: 'hair_asym_short', assetId: 'item.hair_asym_short', starterAvailable: false, serviceEligible: true, servicePrice: 8, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_straight_bangs', kind: 'hairStyle', en: 'bangs and long hair', zh: '齐刘海长发', itemId: 'hair_straight_bangs', assetId: 'item.hair_straight_bangs', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_low_twin', kind: 'hairStyle', en: 'low twin tails', zh: '低双马尾', itemId: 'hair_low_twin', assetId: 'item.hair_low_twin', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_high_side_pony', kind: 'hairStyle', en: 'high side ponytail', zh: '高侧马尾', itemId: 'hair_high_side_pony', assetId: 'item.hair_high_side_pony', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_ribbon_braids', kind: 'hairStyle', en: 'ribbon braids', zh: '缎带双辫', itemId: 'hair_ribbon_braids', assetId: 'item.hair_ribbon_braids', starterAvailable: true, serviceEligible: true, servicePrice: 8, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_crown_braid', kind: 'hairStyle', en: 'crown braid', zh: '公主环编', itemId: 'hair_crown_braid', assetId: 'item.hair_crown_braid', starterAvailable: true, serviceEligible: true, servicePrice: 8, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_single_bun', kind: 'hairStyle', en: 'single bun', zh: '单丸子头', itemId: 'hair_single_bun', assetId: 'item.hair_single_bun', starterAvailable: true, serviceEligible: true, servicePrice: 6, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_flower_buns', kind: 'hairStyle', en: 'flower buns', zh: '花朵双丸子', itemId: 'hair_flower_buns', assetId: 'item.hair_flower_buns', starterAvailable: false, serviceEligible: true, servicePrice: 8, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_loose_waves', kind: 'hairStyle', en: 'loose waves', zh: '松散波浪长发', itemId: 'hair_loose_waves', assetId: 'item.hair_loose_waves', starterAvailable: false, serviceEligible: true, servicePrice: 10, actionKind: 'style.curl', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_bubble_pony', kind: 'hairStyle', en: 'bubble ponytail', zh: '气泡马尾', itemId: 'hair_bubble_pony', assetId: 'item.hair_bubble_pony', starterAvailable: false, serviceEligible: true, servicePrice: 8, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_angled_bob', kind: 'hairStyle', en: 'angled bob', zh: '斜切波波头', itemId: 'hair_angled_bob', assetId: 'item.hair_angled_bob', starterAvailable: false, serviceEligible: true, servicePrice: 6, actionKind: 'style.cut', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_double_bow_braid', kind: 'hairStyle', en: 'double bow braid', zh: '双蝴蝶结编发', itemId: 'hair_double_bow_braid', assetId: 'item.hair_double_bow_braid', starterAvailable: false, serviceEligible: true, servicePrice: 10, actionKind: 'style.braid', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
  { id: 'hair_galaxy_flow', kind: 'hairStyle', en: 'galaxy long hair', zh: '星河层次长发', itemId: 'hair_galaxy_flow', assetId: 'item.hair_galaxy_flow', starterAvailable: false, serviceEligible: true, servicePrice: 10, actionKind: 'style.curl', applyTarget: 'outfit.hairStyle', ownershipPolicy: 'service_only' },
];

/** 14 款合法发色（52 号 10 款 + 55 号 4 款双色渐变） */
export const HAIR_COLOR_CATALOG: readonly AppearanceEntry[] = [
  { id: 'hairc_yellow', kind: 'hairColor', en: 'yellow hair', zh: '黄色头发', swatch: '#FCD34D', itemId: 'hairc_yellow', assetId: 'item.hairc_yellow', starterAvailable: true, serviceEligible: true, servicePrice: 8, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_pink', kind: 'hairColor', en: 'pink hair', zh: '粉色头发', swatch: '#F472B6', itemId: 'hairc_pink', assetId: 'item.hairc_pink', starterAvailable: true, serviceEligible: true, servicePrice: 8, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_brown', kind: 'hairColor', en: 'brown hair', zh: '棕色头发', swatch: '#8B5A2B', itemId: 'hairc_brown', assetId: 'item.hairc_brown', starterAvailable: true, serviceEligible: true, servicePrice: 8, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_purple', kind: 'hairColor', en: 'purple hair', zh: '紫色头发', swatch: '#A855F7', itemId: 'hairc_purple', assetId: 'item.hairc_purple', starterAvailable: true, serviceEligible: true, servicePrice: 8, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_blue', kind: 'hairColor', en: 'blue hair', zh: '蓝色头发', swatch: '#60A5FA', itemId: 'hairc_blue', assetId: 'item.hairc_blue', starterAvailable: true, serviceEligible: true, servicePrice: 8, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_black', kind: 'hairColor', en: 'black hair', zh: '黑色头发', swatch: '#1F2937', itemId: 'hairc_black', assetId: 'item.hairc_black', starterAvailable: true, serviceEligible: true, servicePrice: 8, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_silver', kind: 'hairColor', en: 'silver hair', zh: '星河银发', swatch: '#CBD5E1', itemId: 'hairc_silver', assetId: 'item.hairc_silver', starterAvailable: true, serviceEligible: true, servicePrice: 12, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_strawberry', kind: 'hairColor', en: 'strawberry red hair', zh: '草莓红发', swatch: '#FB7185', itemId: 'hairc_strawberry', assetId: 'item.hairc_strawberry', starterAvailable: true, serviceEligible: true, servicePrice: 12, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_peach', kind: 'hairColor', en: 'peach orange hair', zh: '蜜桃橙发色', swatch: '#FDBA74', itemId: 'hairc_peach', assetId: 'item.hairc_peach', starterAvailable: false, serviceEligible: true, servicePrice: 12, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_mint', kind: 'hairColor', en: 'mint green hair', zh: '薄荷青发色', swatch: '#6EE7B7', itemId: 'hairc_mint', assetId: 'item.hairc_mint', starterAvailable: false, serviceEligible: true, servicePrice: 12, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  // 55 号 §5.12：4 款双色渐变发色（染发 12 币）
  { id: 'hairc_sunset', kind: 'hairColor', en: 'sunset gradient hair', zh: '日落渐变', swatch: '#FF7E6B', itemId: 'hairc_sunset', assetId: 'item.hairc_sunset', starterAvailable: false, serviceEligible: true, servicePrice: 12, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_ocean', kind: 'hairColor', en: 'ocean gradient hair', zh: '海洋渐变', swatch: '#3D9DEB', itemId: 'hairc_ocean', assetId: 'item.hairc_ocean', starterAvailable: false, serviceEligible: true, servicePrice: 12, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_berry', kind: 'hairColor', en: 'berry gradient hair', zh: '莓果渐变', swatch: '#F65B9A', itemId: 'hairc_berry', assetId: 'item.hairc_berry', starterAvailable: false, serviceEligible: true, servicePrice: 12, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
  { id: 'hairc_aurora', kind: 'hairColor', en: 'aurora gradient hair', zh: '极光渐变', swatch: '#7DE0C2', itemId: 'hairc_aurora', assetId: 'item.hairc_aurora', starterAvailable: false, serviceEligible: true, servicePrice: 12, actionKind: 'dye', applyTarget: 'outfit.hairColor', ownershipPolicy: 'service_only' },
];

/** 23 款合法妆容（8 唇色 + 7 腮红 + 8 眼影） */
export const LIPS_CATALOG: readonly AppearanceEntry[] = [
  { id: 'lips_natural', kind: 'lips', en: 'natural lips', zh: '水润淡唇', swatch: '#FBCFE8', itemId: 'lips_natural', assetId: 'item.lips_natural', starterAvailable: true, serviceEligible: true, servicePrice: 0, isRemover: true, actionKind: 'removeMakeup', applyTarget: 'outfit.lips', ownershipPolicy: 'home_or_service' },
  { id: 'lips_red', kind: 'lips', en: 'red lips', zh: '草莓红口红', swatch: '#EF4444', itemId: 'lips_red', assetId: 'item.lips_red', starterAvailable: true, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'lips', applyTarget: 'outfit.lips', ownershipPolicy: 'home_or_service' },
  { id: 'lips_pink', kind: 'lips', en: 'pink lips', zh: '樱花粉口红', swatch: '#F472B6', itemId: 'lips_pink', assetId: 'item.lips_pink', starterAvailable: true, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'lips', applyTarget: 'outfit.lips', ownershipPolicy: 'home_or_service' },
  { id: 'lips_coral', kind: 'lips', en: 'coral lips', zh: '蜜桃橘口红', swatch: '#FB923C', itemId: 'lips_coral', assetId: 'item.lips_coral', starterAvailable: true, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'lips', applyTarget: 'outfit.lips', ownershipPolicy: 'home_or_service' },
  { id: 'lips_purple', kind: 'lips', en: 'purple lips', zh: '葡萄紫口红', swatch: '#A855F7', itemId: 'lips_purple', assetId: 'item.lips_purple', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'lips', applyTarget: 'outfit.lips', ownershipPolicy: 'home_or_service' },
  { id: 'lips_melon', kind: 'lips', en: 'watermelon lipstick', zh: '西瓜红', swatch: '#FB7185', itemId: 'lips_melon', assetId: 'item.lips_melon', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'lips', applyTarget: 'outfit.lips', ownershipPolicy: 'home_or_service' },
  { id: 'lips_orange', kind: 'lips', en: 'orange lipstick', zh: '橘子色', swatch: '#F97316', itemId: 'lips_orange', assetId: 'item.lips_orange', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'lips', applyTarget: 'outfit.lips', ownershipPolicy: 'home_or_service' },
  { id: 'lips_berry', kind: 'lips', en: 'berry lipstick', zh: '浆果粉', swatch: '#DB2777', itemId: 'lips_berry', assetId: 'item.lips_berry', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'lips', applyTarget: 'outfit.lips', ownershipPolicy: 'home_or_service' },
];

export const BLUSH_CATALOG: readonly AppearanceEntry[] = [
  { id: 'blush_none', kind: 'blush', en: 'clean cheeks', zh: '清爽脸颊', swatch: '#FFF1F2', itemId: 'blush_none', assetId: 'item.blush_none', starterAvailable: true, serviceEligible: true, servicePrice: 0, isRemover: true, actionKind: 'removeMakeup', applyTarget: 'outfit.blush', ownershipPolicy: 'home_or_service' },
  { id: 'blush_pink', kind: 'blush', en: 'pink blush', zh: '甜粉腮红', swatch: '#F9A8D4', itemId: 'blush_pink', assetId: 'item.blush_pink', starterAvailable: true, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'blush', applyTarget: 'outfit.blush', ownershipPolicy: 'home_or_service' },
  { id: 'blush_peach', kind: 'blush', en: 'peach blush', zh: '蜜桃腮红', swatch: '#FDBA74', itemId: 'blush_peach', assetId: 'item.blush_peach', starterAvailable: true, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'blush', applyTarget: 'outfit.blush', ownershipPolicy: 'home_or_service' },
  { id: 'blush_lavender', kind: 'blush', en: 'lavender blush', zh: '薰衣草腮红', swatch: '#D8B4FE', itemId: 'blush_lavender', assetId: 'item.blush_lavender', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'blush', applyTarget: 'outfit.blush', ownershipPolicy: 'home_or_service' },
  { id: 'blush_coral', kind: 'blush', en: 'coral blush', zh: '珊瑚腮红', swatch: '#FDA4AF', itemId: 'blush_coral', assetId: 'item.blush_coral', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'blush', applyTarget: 'outfit.blush', ownershipPolicy: 'home_or_service' },
  { id: 'blush_cream_peach', kind: 'blush', en: 'creamy peach blush', zh: '奶桃腮红', swatch: '#FED7AA', itemId: 'blush_cream_peach', assetId: 'item.blush_cream_peach', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'blush', applyTarget: 'outfit.blush', ownershipPolicy: 'home_or_service' },
  { id: 'blush_rose', kind: 'blush', en: 'rose blush', zh: '玫瑰腮红', swatch: '#F43F5E', itemId: 'blush_rose', assetId: 'item.blush_rose', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'blush', applyTarget: 'outfit.blush', ownershipPolicy: 'home_or_service' },
];

export const EYESHADOW_CATALOG: readonly AppearanceEntry[] = [
  { id: 'eyes_none', kind: 'eyeshadow', en: 'clean eyes', zh: '自然眼妆', swatch: '#F8FAFC', itemId: 'eyes_none', assetId: 'item.eyes_none', starterAvailable: true, serviceEligible: true, servicePrice: 0, isRemover: true, actionKind: 'removeMakeup', applyTarget: 'outfit.eyeshadow', ownershipPolicy: 'home_or_service' },
  { id: 'eyes_blue', kind: 'eyeshadow', en: 'blue eyeshadow', zh: '星河蓝眼影', swatch: '#60A5FA', itemId: 'eyes_blue', assetId: 'item.eyes_blue', starterAvailable: true, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'eyeshadow', applyTarget: 'outfit.eyeshadow', ownershipPolicy: 'home_or_service' },
  { id: 'eyes_purple', kind: 'eyeshadow', en: 'purple eyeshadow', zh: '梦幻紫眼影', swatch: '#C084FC', itemId: 'eyes_purple', assetId: 'item.eyes_purple', starterAvailable: true, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'eyeshadow', applyTarget: 'outfit.eyeshadow', ownershipPolicy: 'home_or_service' },
  { id: 'eyes_pink', kind: 'eyeshadow', en: 'pink eyeshadow', zh: '桃花粉眼影', swatch: '#F472B6', itemId: 'eyes_pink', assetId: 'item.eyes_pink', starterAvailable: true, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'eyeshadow', applyTarget: 'outfit.eyeshadow', ownershipPolicy: 'home_or_service' },
  { id: 'eyes_green', kind: 'eyeshadow', en: 'green eyeshadow', zh: '薄荷绿眼影', swatch: '#34D399', itemId: 'eyes_green', assetId: 'item.eyes_green', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'eyeshadow', applyTarget: 'outfit.eyeshadow', ownershipPolicy: 'home_or_service' },
  { id: 'eyes_gold', kind: 'eyeshadow', en: 'gold eyeshadow', zh: '金色眼影', swatch: '#FBBF24', itemId: 'eyes_gold', assetId: 'item.eyes_gold', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'eyeshadow', applyTarget: 'outfit.eyeshadow', ownershipPolicy: 'home_or_service' },
  { id: 'eyes_silver_blue', kind: 'eyeshadow', en: 'silver blue eyeshadow', zh: '银蓝眼影', swatch: '#93C5FD', itemId: 'eyes_silver_blue', assetId: 'item.eyes_silver_blue', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'eyeshadow', applyTarget: 'outfit.eyeshadow', ownershipPolicy: 'home_or_service' },
  { id: 'eyes_apricot', kind: 'eyeshadow', en: 'apricot eyeshadow', zh: '杏橙眼影', swatch: '#FDBA74', itemId: 'eyes_apricot', assetId: 'item.eyes_apricot', starterAvailable: false, serviceEligible: true, servicePrice: SINGLE_MAKEUP_PRICE, actionKind: 'eyeshadow', applyTarget: 'outfit.eyeshadow', ownershipPolicy: 'home_or_service' },
];

export const ALL_APPEARANCE_ENTRIES: readonly AppearanceEntry[] = [
  ...SKIN_CATALOG,
  ...EYE_COLOR_CATALOG,
  ...HAIRSTYLE_CATALOG,
  ...HAIR_COLOR_CATALOG,
  ...LIPS_CATALOG,
  ...BLUSH_CATALOG,
  ...EYESHADOW_CATALOG,
];

export const APPEARANCE_BY_ID: ReadonlyMap<string, AppearanceEntry> = new Map(
  ALL_APPEARANCE_ENTRIES.map((e) => [e.id, e]),
);

export function appearanceEntry(id: string): AppearanceEntry | undefined {
  return APPEARANCE_BY_ID.get(id);
}

/** 美容院洗护可重复基础服务（4 项） */
export const WASH_SERVICES: readonly BeautyServiceEntry[] = [
  { id: 'wash_bubble', zone: 'wash', actionKind: 'wash_bubble', en: 'Bubble Wash', zh: '泡泡洗头', price: 4, icon: '💧', repeatable: true },
  { id: 'wash_mask', zone: 'wash', actionKind: 'wash_mask', en: 'Hair Mask', zh: '星空护发膜', price: 6, icon: '✨', repeatable: true },
  { id: 'wash_dry', zone: 'wash', actionKind: 'wash_dry', en: 'Blow Dry', zh: '吹干造型', price: 3, icon: '💨', repeatable: true },
  { id: 'brush', zone: 'wash', actionKind: 'brush', en: 'Hair Brush', zh: '轻柔梳发', price: 2, icon: '💇', repeatable: true },
];

/** 发饰造型服务（仅服务费，不授予未拥有发饰所有权；NPC 合法发饰可穿戴） */
export const CLIP_SERVICES: readonly BeautyServiceEntry[] = [
  { id: 'clip_bow', zone: 'style', actionKind: 'clip', en: 'Pink Bow Clip', zh: '粉色蝴蝶结造型', price: 3, icon: '🎀', targetKind: 'crown', targetId: 'crown_bow' },
  { id: 'clip_star', zone: 'style', actionKind: 'clip', en: 'Star Hair Pin', zh: '星月发夹造型', price: 5, icon: '⭐', targetKind: 'crown', targetId: 'crown_star_moon' },
];

/** 统一美容院全部合法服务目录（洗护 + 39 发型 + 14 发色 + 4 瞳色 + 23 妆容 + 2 发饰造型） */
export const BEAUTY_SERVICE_CATALOG: readonly BeautyServiceEntry[] = [
  ...WASH_SERVICES,
  ...HAIRSTYLE_CATALOG.map((e): BeautyServiceEntry => ({
    id: `svc:${e.id}`,
    zone: 'style',
    actionKind: e.actionKind ?? 'style.cut',
    en: e.en,
    zh: e.zh,
    price: e.servicePrice,
    icon: '💇',
    targetKind: 'hairStyle',
    targetId: e.id,
  })),
  ...HAIR_COLOR_CATALOG.map((e): BeautyServiceEntry => ({
    id: `svc:${e.id}`,
    zone: 'color',
    actionKind: 'dye',
    en: e.en,
    zh: e.zh,
    price: e.servicePrice,
    icon: '🎨',
    targetKind: 'hairColor',
    targetId: e.id,
  })),
  ...EYE_COLOR_CATALOG.map((e): BeautyServiceEntry => ({
    id: `svc:eyeColor_${e.id}`,
    zone: 'makeup',
    actionKind: 'eyeColor',
    en: e.en,
    zh: e.zh,
    price: e.servicePrice,
    icon: '✨',
    targetKind: 'eyes',
    targetId: e.id,
  })),
  ...LIPS_CATALOG.map((e): BeautyServiceEntry => ({
    id: `svc:${e.id}`,
    zone: 'makeup',
    actionKind: e.isRemover ? 'removeMakeup' : 'lips',
    en: e.en,
    zh: e.zh,
    price: e.servicePrice,
    icon: '💄',
    targetKind: 'lips',
    targetId: e.id,
    isRemover: e.isRemover,
  })),
  ...BLUSH_CATALOG.map((e): BeautyServiceEntry => ({
    id: `svc:${e.id}`,
    zone: 'makeup',
    actionKind: e.isRemover ? 'removeMakeup' : 'blush',
    en: e.en,
    zh: e.zh,
    price: e.servicePrice,
    icon: '🌸',
    targetKind: 'blush',
    targetId: e.id,
    isRemover: e.isRemover,
  })),
  ...EYESHADOW_CATALOG.map((e): BeautyServiceEntry => ({
    id: `svc:${e.id}`,
    zone: 'makeup',
    actionKind: e.isRemover ? 'removeMakeup' : 'eyeshadow',
    en: e.en,
    zh: e.zh,
    price: e.servicePrice,
    icon: '🌟',
    targetKind: 'eyeshadow',
    targetId: e.id,
    isRemover: e.isRemover,
  })),
  ...CLIP_SERVICES,
];

export const BEAUTY_SERVICE_BY_ID: ReadonlyMap<string, BeautyServiceEntry> = new Map(
  BEAUTY_SERVICE_CATALOG.map((s) => [s.id, s]),
);

/** 历史理发店服务 ID → 统一服务 ID 的兼容映射（dye_rainbow 统一为紫色发色 8 币，避免同效果两价） */
export const LEGACY_BEAUTY_SERVICE_ALIAS: Readonly<Record<string, string>> = {
  style_twin: 'svc:hair_twin',
  style_braids: 'svc:hair_braids',
  style_waves: 'svc:hair_princess_waves',
  dye_pink: 'svc:hairc_pink',
  dye_rainbow: 'svc:hairc_purple',
};

export function resolveBeautyService(rawId: string): BeautyServiceEntry | undefined {
  const canonical = LEGACY_BEAUTY_SERVICE_ALIAS[rawId] ?? rawId;
  return BEAUTY_SERVICE_BY_ID.get(canonical) ?? BEAUTY_SERVICE_BY_ID.get(`svc:${canonical}`);
}

export interface CurrentLookSnapshot {
  readonly skin?: string;
  readonly eyes?: string;
  readonly hairStyle?: string;
  readonly hairColor?: string;
  readonly lips?: string;
  readonly blush?: string;
  readonly eyeshadow?: string;
  readonly crown?: string;
}

export interface BeautyQuoteResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly services: readonly BeautyServiceEntry[];
  readonly subtotal: number;
  readonly bundleDiscount: number;
  readonly mathDiscount: number;
  readonly total: number;
  /** 按 wash → style → color → makeup 排好序的执行步骤（补充 #3 渐进揭示顺序） */
  readonly orderedZones: readonly BeautyZone[];
}

const ZONE_ORDER: Readonly<Record<BeautyZone, number>> = { wash: 0, style: 1, color: 2, makeup: 3 };

/**
 * 权威报价纯函数（前后端共用）：
 * - 历史别名归一；同一外观槽位互斥（每槽最多选 1 项）；
 * - 玩家当前已处于该外观时判为 no-op 拒绝收费（洗护可重复服务除外）；
 * - 三槽非卸妆妆容（lips + blush + eyeshadow）自动按全套 8 币（省 1 币），卸妆不享套价；
 * - 满 20 减 5 仅在 mathCheckoutLevel >= 3 且折后小计 >= 20 时生效；
 * - 执行区域严格按 wash → style → color → makeup 排序。
 */
export function quoteBeautyServices(
  serviceIds: readonly string[],
  currentLook: CurrentLookSnapshot | null,
  opts: { mathCheckoutLevel?: 1 | 2 | 3; allowSameLook?: boolean } = {},
): BeautyQuoteResult {
  if (!Array.isArray(serviceIds) || serviceIds.length === 0) {
    return { ok: false, error: '请先选择至少一项美容服务', services: [], subtotal: 0, bundleDiscount: 0, mathDiscount: 0, total: 0, orderedZones: [] };
  }
  const seenIds = new Set<string>();
  const seenSlots = new Set<string>();
  const resolved: BeautyServiceEntry[] = [];

  for (const raw of serviceIds) {
    const svc = resolveBeautyService(raw);
    if (!svc) {
      return { ok: false, error: `未知的美容服务：${raw}`, services: [], subtotal: 0, bundleDiscount: 0, mathDiscount: 0, total: 0, orderedZones: [] };
    }
    if (seenIds.has(svc.id)) {
      return { ok: false, error: `服务不能重复计费：${svc.zh}`, services: [], subtotal: 0, bundleDiscount: 0, mathDiscount: 0, total: 0, orderedZones: [] };
    }
    seenIds.add(svc.id);
    if (svc.targetKind) {
      if (seenSlots.has(svc.targetKind)) {
        return { ok: false, error: `同一外观部位每单只能选一项`, services: [], subtotal: 0, bundleDiscount: 0, mathDiscount: 0, total: 0, orderedZones: [] };
      }
      seenSlots.add(svc.targetKind);
      // 相同当前外观不再收费（洗护可重复服务不走这里）
      if (!opts.allowSameLook && currentLook && svc.targetId) {
        const curVal = currentLook[svc.targetKind as keyof CurrentLookSnapshot];
        if (curVal && curVal === svc.targetId) {
          return { ok: false, error: `你现在已经是「${svc.zh}」啦，不用重复花钱哦`, services: [], subtotal: 0, bundleDiscount: 0, mathDiscount: 0, total: 0, orderedZones: [] };
        }
      }
    }
    resolved.push(svc);
  }

  // 按 wash → style → color → makeup 排序
  resolved.sort((a, b) => ZONE_ORDER[a.zone] - ZONE_ORDER[b.zone]);

  const rawSubtotal = resolved.reduce((sum, s) => sum + s.price, 0);
  const hasPaidLips = resolved.some((s) => s.targetKind === 'lips' && !s.isRemover);
  const hasPaidBlush = resolved.some((s) => s.targetKind === 'blush' && !s.isRemover);
  const hasPaidShadow = resolved.some((s) => s.targetKind === 'eyeshadow' && !s.isRemover);
  const bundleDiscount = hasPaidLips && hasPaidBlush && hasPaidShadow ? SINGLE_MAKEUP_PRICE * 3 - FULL_MAKEUP_BUNDLE_PRICE : 0;
  const afterBundle = Math.max(0, rawSubtotal - bundleDiscount);
  const mathDiscount = (opts.mathCheckoutLevel ?? 1) >= 3 && afterBundle >= 20 ? 5 : 0;
  const total = Math.max(0, afterBundle - mathDiscount);

  const orderedZones: BeautyZone[] = [];
  for (const s of resolved) {
    if (!orderedZones.includes(s.zone)) orderedZones.push(s.zone);
  }

  return {
    ok: true,
    services: resolved,
    subtotal: rawSubtotal,
    bundleDiscount,
    mathDiscount,
    total,
    orderedZones,
  };
}

/** 美容院顾客付款面额匹配（补充 #5）：小额服务订单不掏 50 币，保持生活常识与找零梯度 */
export function beautyCustomerPaymentDenomCap(total: number, mathLevel: 1 | 2 | 3): 10 | 20 | 50 {
  if (total <= 6) return mathLevel >= 2 ? 20 : 10;
  if (total < 10) return 20;
  return mathLevel >= 3 ? 50 : 20;
}

/** 美容院三岗位基础信息 */
export const BEAUTY_ROLES: Readonly<Record<BeautyRoleId, { readonly en: string; readonly zh: string; readonly icon: string }>> = {
  wash_assistant: { en: 'Hair Assistant', zh: '洗护助理', icon: '💧' },
  hair_stylist: { en: 'Hair Stylist', zh: '发型师', icon: '✂️' },
  makeup_artist: { en: 'Makeup Artist', zh: '美容师', icon: '💄' },
};

export const BEAUTY_ROLE_IDS: readonly BeautyRoleId[] = ['wash_assistant', 'hair_stylist', 'makeup_artist'];

export function isBeautyRoleId(v: unknown): v is BeautyRoleId {
  return typeof v === 'string' && (BEAUTY_ROLE_IDS as readonly string[]).includes(v);
}

/** 公共工资范围（保留现有公共档 6–8 / 12–15 / 18–22，服务端按冻结等级与稳定 taskId 决定） */
export function beautySalaryForTask(level: 1 | 2 | 3, taskId: string): number {
  const ranges: Record<1 | 2 | 3, readonly [number, number]> = {
    1: [6, 8],
    2: [12, 15],
    3: [18, 22],
  };
  const [min, max] = ranges[level];
  let h = 2166136261;
  for (let i = 0; i < taskId.length; i++) {
    h ^= taskId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return min + ((h >>> 0) % (max - min + 1));
}
