/**
 * 人类外观的唯一来源（纯数据，零 DOM）。
 *
 * - 实名居民的外观来自内容文件 npcs.json（content.npcs），这里不重复抄一份；
 * - 匿名来客（如银行的临时 visitor）没有内容定义，用下面的 CITIZEN_PRESETS：
 *   六种人体体型各有两款，覆盖全部体型的同时彼此可区分；
 * - 这里登记的物品 ID 必须是目录里免费且真实存在的：内容校验要求 NPC 只能用免费物品，
 *   写了不存在的 ID 时角色渲染会悄悄退回默认裙子，全镇的路人就会长得一模一样。
 */
import { isFashionCustomerLook } from '../../../../shared/service/fashionWork';
import { applyClothingSelection } from '../../../../shared/actor/clothing';
import { residentDesignKey } from '../interaction/fashionPieces';
import type { Content } from '../content';
import { resolveHumanNpcId } from './humanNpcs';
import type { HumanBodyProfileId, Look, NpcBeautyOverride, NpcUniform, SaveData } from '../types';

export interface HumanPresetLook {
  readonly id: string;
  readonly nameEn: string;
  readonly nameZh: string;
  readonly bodyProfile: HumanBodyProfileId;
  readonly uniform?: NpcUniform;
  readonly look: Look;
}

interface PresetExtras {
  readonly top?: string;
  readonly bottom?: string;
  readonly outerwear?: string;
  readonly socks?: string;
}

function look(
  skin: string,
  eyes: string,
  bodyType: 'girl' | 'boy',
  hairStyle: string,
  hairColor: string,
  dress: string,
  shoes = 'shoes_white',
  extras: PresetExtras = {},
): Look {
  return {
    appearance: { skin, eyes, bodyType },
    outfit: {
      hairStyle,
      hairColor,
      dress,
      top: extras.top ?? 'top_none',
      bottom: extras.bottom ?? 'bottom_none',
      outerwear: extras.outerwear ?? 'outerwear_none',
      shoes,
      socks: extras.socks ?? 'socks_none',
      gloves: 'gloves_none',
      crown: 'crown_none',
      bag: 'bag_none',
      wings: 'wings_none',
      wand: 'wand_none',
      lips: 'lips_natural',
      blush: 'blush_none',
      eyeshadow: 'eyes_none',
    },
  };
}

interface PresetRow {
  readonly id: string;
  readonly nameEn: string;
  readonly nameZh: string;
  readonly bodyProfile: HumanBodyProfileId;
  readonly skin: string;
  readonly eyes: string;
  readonly bodyType: 'girl' | 'boy';
  readonly hairStyle: string;
  readonly hairColor: string;
  readonly dress: string;
  readonly shoes?: string;
  readonly extras?: PresetExtras;
}

/** 55 号 §7：男孩 / 男人的匿名来客显式穿免费上衣 + 下装（不再套裙子）；女性保留裙装 */
const MALE_ADULT: PresetExtras = { top: 'top_polo', bottom: 'bottom_joggers', socks: 'socks_crew_stripes' };
const MALE_ADULT_2: PresetExtras = { top: 'top_plain_star', bottom: 'bottom_denim_shorts', socks: 'socks_crew_stripes' };
const MALE_YOUNG: PresetExtras = { top: 'top_rainbow_stripe', bottom: 'bottom_sport_shorts', socks: 'socks_ankle_confetti' };
const MALE_YOUNG_2: PresetExtras = { top: 'top_hoodie_star', bottom: 'bottom_denim_shorts', socks: 'socks_crew_stripes' };
const MALE_BOY: PresetExtras = { top: 'top_plain_star', bottom: 'bottom_denim_shorts', socks: 'socks_ankle_confetti' };
const MALE_BOY_2: PresetExtras = { top: 'top_rainbow_stripe', bottom: 'bottom_joggers', socks: 'socks_ankle_confetti' };

const row = (
  id: string, nameEn: string, nameZh: string, bodyProfile: HumanBodyProfileId,
  skin: string, eyes: string, bodyType: 'girl' | 'boy', hairStyle: string, hairColor: string, dress: string, shoes?: string, extras?: PresetExtras,
): PresetRow => ({ id, nameEn, nameZh, bodyProfile, skin, eyes, bodyType, hairStyle, hairColor, dress, shoes, extras });

const PRESETS: readonly PresetRow[] = [
  row('citizen_adult_man', 'Mr. Brown', '布朗叔叔', 'adult_man', 'peach', 'brown', 'boy', 'hair_boy_short', 'hairc_brown', 'dress_none', 'shoes_low_runner', MALE_ADULT),
  row('citizen_adult_man_2', 'Neighbor', '邻居大叔', 'adult_man', 'honey', 'green', 'boy', 'hair_boy_curly', 'hairc_black', 'dress_none', 'shoes_low_runner', MALE_ADULT_2),
  row('citizen_adult_woman', 'Mrs. Lin', '林阿姨', 'adult_woman', 'peach', 'violet', 'girl', 'hair_long', 'hairc_black', 'dress_starlight_lavender'),
  row('citizen_adult_woman_2', 'Neighbor', '邻居阿姨', 'adult_woman', 'cream', 'blue', 'girl', 'hair_princess_waves', 'hairc_brown', 'dress_cherry_blossom', 'shoes_pink'),
  row('citizen_young_man', 'Lucas', '乐乐哥哥', 'young_man', 'peach', 'brown', 'boy', 'hair_boy_short', 'hairc_black', 'dress_none', 'shoes_low_runner', MALE_YOUNG),
  row('citizen_young_man_2', 'Neighbor', '邻居哥哥', 'young_man', 'honey', 'green', 'boy', 'hair_boy_cap', 'hairc_yellow', 'dress_none', 'shoes_high_canvas', MALE_YOUNG_2),
  row('citizen_young_woman', 'Chloe', '可可姐姐', 'young_woman', 'peach', 'blue', 'girl', 'hair_twin', 'hairc_pink', 'dress_pink', 'shoes_pink'),
  row('citizen_young_woman_2', 'Neighbor', '邻居姐姐', 'young_woman', 'cream', 'brown', 'girl', 'hair_pony', 'hairc_purple', 'dress_starlight_lavender'),
  row('citizen_young_boy', 'Timmy', '天天弟弟', 'young_boy', 'cream', 'brown', 'boy', 'hair_boy_short', 'hairc_yellow', 'dress_none', 'shoes_low_runner', MALE_BOY),
  row('citizen_young_boy_2', 'Neighbor', '邻家弟弟', 'young_boy', 'peach', 'green', 'boy', 'hair_boy_curly', 'hairc_brown', 'dress_none', 'shoes_low_runner', MALE_BOY_2),
  row('citizen_young_girl', 'Nora', '诺诺妹妹', 'young_girl', 'peach', 'green', 'girl', 'hair_buns', 'hairc_brown', 'dress_yellow'),
  row('citizen_young_girl_2', 'Neighbor', '邻家妹妹', 'young_girl', 'cream', 'blue', 'girl', 'hair_curly', 'hairc_strawberry', 'dress_cherry_blossom', 'shoes_pink'),
];

export const CITIZEN_PRESETS: Readonly<Record<string, HumanPresetLook>> = Object.fromEntries(
  PRESETS.map((p) => [p.id, { id: p.id, nameEn: p.nameEn, nameZh: p.nameZh, bodyProfile: p.bodyProfile, look: look(p.skin, p.eyes, p.bodyType, p.hairStyle, p.hairColor, p.dress, p.shoes, p.extras) }]),
);

/** 六种体型各取一个代表，匿名来客按 slot 轮换这些外观 */
export const SIX_CITIZEN_PRESET_IDS = [
  'citizen_adult_man',
  'citizen_adult_woman',
  'citizen_young_man',
  'citizen_young_woman',
  'citizen_young_boy',
  'citizen_young_girl',
] as const;

export const ALL_HUMAN_BODY_PROFILES: readonly HumanBodyProfileId[] = [
  'adult_man',
  'adult_woman',
  'young_man',
  'young_woman',
  'young_boy',
  'young_girl',
];

/** 历史代码里的「职员预设」别名：它们都是实名居民，外观以 npcs.json 为准 */
const STAFF_PRESET_ALIAS: Readonly<Record<string, string>> = {
  mayor_claire: 'claire',
  boss_leo: 'leo',
  bank_guard: 'owen',
  bank_teller_f: 'grace',
  bank_teller_m: 'david',
  market_stock_staff: 'sam',
  market_food_staff: 'mia',
};

/** 实名居民的外观（体型 + 职业制服 + 造型）；未知或非人类 ID 返回 null */
export function residentLook(content: Content, npcId: string | null | undefined): HumanPresetLook | null {
  const human = resolveHumanNpcId(npcId);
  if (!human) return null;
  const def = content.npcs.get(human);
  if (!def) return null;
  return {
    id: human,
    nameEn: def.en,
    nameZh: def.name,
    bodyProfile: def.bodyProfile ?? (def.look.appearance.bodyType === 'boy' ? 'young_man' : 'young_woman'),
    uniform: def.uniform,
    look: def.look,
  };
}

export interface NpcLookOverlay {
  readonly hairStyle?: string;
  readonly hairColor?: string;
  readonly eyes?: string;
  readonly crown?: string;
  readonly lips?: string;
  readonly blush?: string;
  readonly eyeshadow?: string;
}

/**
 * 52 号 R02：实名居民的唯一只读有效外观解析器。
 * 层叠顺序：基础 npc.look → 合法历史任务 outfits 覆盖 → 美容院已结算 beautyOverrides（午夜仅过期临时妆容，永久发型/发色/瞳色/发饰保留）→ 当前场景订单临时 overlay。
 * 匿名来客不经此函数，绝不修改 npc 基础配置。
 */
export function resolveEffectiveNpcLook(
  content: Content,
  npcId: string | null | undefined,
  save: SaveData | null | undefined,
  nowMs: number,
  tempOverlay?: NpcLookOverlay | null,
): HumanPresetLook | null {
  const base = residentLook(content, npcId);
  if (!base) return null;
  const human = base.id;
  const questOutfit = save?.npcs.outfits?.[human];
  // 工单装扮只改变展示。由角色、实名顾客和服务端签发时段共同限定，不能修改基础档案或物品所有权。
  const proof = save?.inventory?.fashionNpcProofs?.find(p =>
    p.characterId === save.profile.characterId && p.npcId === human &&
    p.createdAtMs <= nowMs && nowMs < p.expiresAtMs);
  let dressed = questOutfit ?? base.look.outfit;
  if (proof && isFashionCustomerLook(proof.role, proof.look)) {
    const ids = proof.look.kind === 'stylist' ? proof.look.itemIds : [residentDesignKey(proof.jobId)];
    for (const id of ids) {
      const item = content.item(id);
      if (item && item.slot !== 'petAcc') dressed = applyClothingSelection(dressed, item.slot, id);
    }
  }
  const beauty: NpcBeautyOverride | undefined = save?.npcs.beautyOverrides?.[human];
  const makeupActive = Boolean(beauty && (beauty.makeupExpiresAt === undefined || nowMs < beauty.makeupExpiresAt));

  const appearance = {
    ...base.look.appearance,
    ...(beauty?.eyes ? { eyes: beauty.eyes } : {}),
    ...(tempOverlay?.eyes ? { eyes: tempOverlay.eyes } : {}),
  };

  const outfit = {
    ...dressed,
    ...(beauty?.hairStyle && content.item(beauty.hairStyle) ? { hairStyle: beauty.hairStyle } : {}),
    ...(beauty?.hairColor && content.item(beauty.hairColor) ? { hairColor: beauty.hairColor } : {}),
    ...(beauty?.crown && content.item(beauty.crown) ? { crown: beauty.crown } : {}),
    ...(makeupActive && beauty?.lips && content.item(beauty.lips) ? { lips: beauty.lips } : {}),
    ...(makeupActive && beauty?.blush && content.item(beauty.blush) ? { blush: beauty.blush } : {}),
    ...(makeupActive && beauty?.eyeshadow && content.item(beauty.eyeshadow) ? { eyeshadow: beauty.eyeshadow } : {}),
    ...(tempOverlay?.hairStyle && content.item(tempOverlay.hairStyle) ? { hairStyle: tempOverlay.hairStyle } : {}),
    ...(tempOverlay?.hairColor && content.item(tempOverlay.hairColor) ? { hairColor: tempOverlay.hairColor } : {}),
    ...(tempOverlay?.crown && content.item(tempOverlay.crown) ? { crown: tempOverlay.crown } : {}),
    ...(tempOverlay?.lips && content.item(tempOverlay.lips) ? { lips: tempOverlay.lips } : {}),
    ...(tempOverlay?.blush && content.item(tempOverlay.blush) ? { blush: tempOverlay.blush } : {}),
    ...(tempOverlay?.eyeshadow && content.item(tempOverlay.eyeshadow) ? { eyeshadow: tempOverlay.eyeshadow } : {}),
  };
  // 染发或顾客换色时只覆盖挑染，眼镜、雀斑等定妆仍属于原居民。
  const { styling } = appearance;
  if (styling?.hair && outfit.hairColor !== base.look.outfit.hairColor) {
    appearance.styling = { ...styling, hair: undefined };
  }

  return {
    ...base,
    look: { appearance, outfit },
  };
}

/**
 * 按预设 ID 取外观：
 * - `npc:<居民 ID>` 或历史职员预设别名 → 实名居民（npcs.json）；
 * - citizen_* → 匿名来客预设；
 * - 其它 → null（调用方决定不画，而不是随便换一个人）。
 */
export function humanPresetLook(content: Content, presetId: string): HumanPresetLook | null {
  if (presetId.startsWith('npc:')) return residentLook(content, presetId.slice(4));
  const staff = STAFF_PRESET_ALIAS[presetId];
  if (staff) return residentLook(content, staff);
  return CITIZEN_PRESETS[presetId] ?? null;
}
