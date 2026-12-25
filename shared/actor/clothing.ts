/**
 * 55 号：服饰 16 槽、互斥规则、遮挡判定、旧档迁移与互斥组三方合并（纯 TS，零 DOM/浏览器/Node 依赖）。
 * 前端（game/）与服务端（server/）及存档契约（shared/save/save-schema.ts、shared/save/save-merge.ts）共用这一份唯一真相。
 */

export const CLOTHING_SLOTS = [
  'hairStyle',
  'hairColor',
  'dress',
  'top',
  'bottom',
  'outerwear',
  'shoes',
  'socks',
  'gloves',
  'crown',
  'bag',
  'wings',
  'wand',
  'lips',
  'blush',
  'eyeshadow',
] as const;

export type ClothingSlot = (typeof CLOTHING_SLOTS)[number];

/**
 * 后来新增或允许旧档缺省的造型槽位：旧存档里没有这些键时按「没穿」放行，而不是判为非法存档。
 */
export const OPTIONAL_CLOTHING_SLOTS = [
  'socks',
  'gloves',
  'top',
  'bottom',
  'outerwear',
] as const;

export type OptionalClothingSlot = (typeof OPTIONAL_CLOTHING_SLOTS)[number];

/** 显式空槽 ID 白名单 */
export const EMPTY_SLOT_IDS = {
  dress: 'dress_none',
  top: 'top_none',
  bottom: 'bottom_none',
  outerwear: 'outerwear_none',
  shoes: 'shoes_none',
  socks: 'socks_none',
  gloves: 'gloves_none',
  crown: 'crown_none',
  bag: 'bag_none',
  wings: 'wings_none',
  wand: 'wand_none',
  lips: 'lips_none',
  blush: 'blush_none',
  eyeshadow: 'eyes_none',
} as const;

const EMPTY_SLOT_ID_SET = new Set<string>(Object.values(EMPTY_SLOT_IDS));

export function isEmptySlotId(id: string | null | undefined): boolean {
  if (typeof id !== 'string' || id.length === 0) return true;
  return EMPTY_SLOT_ID_SET.has(id) || /(^|_)none$/.test(id);
}

export type GarmentKind =
  | 'dress'
  | 'onepiece'
  | 'overalls'
  | 'sport_set'
  | 'top'
  | 'bottom'
  | 'outerwear'
  | 'shoes'
  | 'socks'
  | 'crown'
  | 'hair'
  | 'accessory'
  | 'makeup'
  | 'gloves'
  | 'bag'
  | 'wand'
  | 'handheld';

export type GrantPolicy =
  | 'free_all'
  | 'starter_choice'
  | 'paid'
  | 'service_only'
  | 'npc_only'
  | 'none';

/** 判断「这件能不能给玩家」时用到的目录字段 */
export interface GrantSubject {
  readonly slot?: string;
  readonly none?: boolean;
  readonly price?: number;
  readonly grantPolicy?: GrantPolicy;
}

/**
 * 玩家能不能通过普通途径获得这件（商店购买、免费公开、创建时选择）。
 * 空槽、NPC 专属、只能由服务解锁的条目都不行——它们不能因为价格是 0（或带了一个服务价）就被当成商品发给玩家。
 * 没写策略的旧物品照旧：价格大于 0 就能在商店买（包括精品店里原有的那几款付费发型）。
 */
export function isPlayerGrantable(item: GrantSubject): boolean {
  if (item.none) return false;
  return item.grantPolicy !== 'npc_only' && item.grantPolicy !== 'service_only' && item.grantPolicy !== 'none';
}

/** 能不能在商店里花钱买：要能获得，并且有价格（免费款是直接给的，不上价签） */
export function isPurchasable(item: GrantSubject): boolean {
  return isPlayerGrantable(item) && (item.price ?? 0) > 0;
}

/**
 * 价格为 0 的物品能不能不拥有就直接用（例如装备到手上）。
 * 一直公开的免费款可以；只在创建时可选的（starter_choice）不行——创建时没选它，就还得按价格买。
 */
export function isFreeToUse(item: GrantSubject): boolean {
  return isPlayerGrantable(item) && (item.price ?? 0) === 0 && item.grantPolicy !== 'starter_choice';
}

export type ShoeCut = 'low' | 'mid' | 'high' | 'boot' | 'open';

export type SockHeight = 'no_show' | 'ankle' | 'crew' | 'knee' | 'over_knee' | 'tights';

export interface ClothingCoverage {
  torso?: boolean;
  upperArms?: boolean;
  forearms?: boolean;
  hips?: boolean;
  thighs?: boolean;
  calves?: boolean;
  feet?: boolean;
  /** 显式声明穿此外套时是否隐藏内层上衣袖片 */
  hidesInnerSleeves?: boolean;
  sleeveLength?: 'none' | 'short' | 'mid' | 'long';
}

export interface OuterwearLike {
  id?: string;
  slot?: string;
  garmentKind?: GarmentKind;
  none?: boolean;
  coverage?: ClothingCoverage;
  sleeveLength?: 'none' | 'short' | 'mid' | 'long';
}

/**
 * 防穿模规则 1（用户认可）：穿长袖外套时默认隐藏内层上衣袖片（仅保留领口与衣摆）。
 */
export function shouldHideInnerSleeves(outerwearDef?: OuterwearLike | null): boolean {
  if (!outerwearDef || outerwearDef.none || isEmptySlotId(outerwearDef.id)) return false;
  if (typeof outerwearDef.coverage?.hidesInnerSleeves === 'boolean') {
    return outerwearDef.coverage.hidesInnerSleeves;
  }
  const sleeve = outerwearDef.coverage?.sleeveLength ?? outerwearDef.sleeveLength;
  if (sleeve === 'long') return true;
  if (sleeve === 'none' || sleeve === 'short') return false;
  if (outerwearDef.coverage?.forearms === true) return true;
  if (outerwearDef.garmentKind === 'outerwear' || outerwearDef.slot === 'outerwear') return true;
  return false;
}

export interface BottomLike {
  id?: string;
  tuckInBoot?: boolean;
  variant?: string;
  geometryId?: string;
}

/**
 * 防穿模规则 2（用户认可）：束脚/直筒/打底裤为 true（塞进雨靴筒内），wide_leg 阔腿裤为 false（盖在靴筒外）。
 */
export function shouldTuckInBoot(bottomDef?: BottomLike | null): boolean {
  if (!bottomDef) return true;
  if (typeof bottomDef.tuckInBoot === 'boolean') return bottomDef.tuckInBoot;
  if (bottomDef.variant === 'wide_leg') return false;
  if (typeof bottomDef.geometryId === 'string' && bottomDef.geometryId.includes('wide_leg')) return false;
  return true;
}

/**
 * 按互斥规则解析当前可见槽位：
 * - dress 有效时隐藏 top / bottom（返回 top_none / bottom_none）；
 * - dress 为 dress_none 时展示 top / bottom，空槽由渲染器绘制白色基础内层，不生成库存物品。
 */
export function resolveVisibleOutfit<T extends Partial<Record<ClothingSlot, string>>>(
  outfit: T,
): T & { dress: string; top: string; bottom: string; outerwear: string } {
  const dress = outfit.dress ?? EMPTY_SLOT_IDS.dress;
  const top = outfit.top ?? EMPTY_SLOT_IDS.top;
  const bottom = outfit.bottom ?? EMPTY_SLOT_IDS.bottom;
  const outerwear = outfit.outerwear ?? EMPTY_SLOT_IDS.outerwear;

  if (!isEmptySlotId(dress)) {
    return {
      ...outfit,
      dress,
      top: EMPTY_SLOT_IDS.top,
      bottom: EMPTY_SLOT_IDS.bottom,
      outerwear,
    };
  }

  return { ...outfit, dress: EMPTY_SLOT_IDS.dress, top, bottom, outerwear };
}

/**
 * 按 §3.1 互斥规则应用单槽选择：
 * - 选非空 dress 时保留已选的 top / bottom（仅在渲染层隐藏，切回 dress_none 时可恢复）；
 * - 选非空 top 或 bottom 时将 dress 置为 dress_none。
 */
export function applyClothingSelection<T extends Partial<Record<ClothingSlot, string>>>(
  outfit: T,
  slot: ClothingSlot,
  itemId: string,
): T {
  const next = { ...outfit, [slot]: itemId } as T;
  if ((slot === 'top' || slot === 'bottom') && !isEmptySlotId(itemId)) {
    next.dress = EMPTY_SLOT_IDS.dress;
  }
  return next;
}

export const CLOTHING_MUTEX_SLOTS = ['dress', 'top', 'bottom'] as const;

export interface ClothingGroupState {
  dress?: string;
  top?: string;
  bottom?: string;
}

export interface ClothingGroupMergeResult {
  value: ClothingGroupState;
  outcome: 'same' | 'local' | 'remote' | 'conflict';
  winner?: 'local' | 'remote';
  reason: string;
}

function normGroup(g: ClothingGroupState | null | undefined): ClothingGroupState {
  const out: ClothingGroupState = {};
  if (!g) return out;
  if (g.dress !== undefined) out.dress = g.dress;
  if (g.top !== undefined) out.top = g.top;
  if (g.bottom !== undefined) out.bottom = g.bottom;
  return out;
}

function groupEqual(a: ClothingGroupState, b: ClothingGroupState): boolean {
  return a.dress === b.dress && a.top === b.top && a.bottom === b.bottom;
}

/**
 * 58 号互斥槽关联三方合并（§3.3 第 2 条）：
 * 将 dress / top / bottom 作为一个原子互斥组参与三方合并，避免两端分别改连衣裙和上下装时拼出非法半裸或冲突组合。
 */
export function mergeClothingGroup(
  base: ClothingGroupState | null | undefined,
  local: ClothingGroupState | null | undefined,
  remote: ClothingGroupState | null | undefined,
  pickWinner: () => 'local' | 'remote',
): ClothingGroupMergeResult {
  const l = normGroup(local);
  const r = normGroup(remote);
  if (groupEqual(l, r)) {
    return { value: l, outcome: 'same', reason: 'identical' };
  }

  const hasBase = base !== null && base !== undefined && (base.dress !== undefined || base.top !== undefined || base.bottom !== undefined);
  if (hasBase) {
    const b = normGroup(base);
    const localChanged = !groupEqual(l, b);
    const remoteChanged = !groupEqual(r, b);
    if (localChanged && !remoteChanged) {
      return { value: l, outcome: 'local', reason: 'only_local_changed' };
    }
    if (remoteChanged && !localChanged) {
      return { value: r, outcome: 'remote', reason: 'only_remote_changed' };
    }
  }

  const winner = pickWinner();
  return {
    value: winner === 'local' ? l : r,
    outcome: 'conflict',
    winner,
    reason: hasBase ? 'both_changed' : 'no_common_base',
  };
}
