/**
 * 55 号 §6：创建 / 衣柜共用的推荐造型模板 + 可复现 seed 的随机穿搭。
 *
 * - 8 个模板来自 55 号 §6「推荐套装」：公主舞会、彩虹日常、学院、街头、运动、探险、雨天、睡衣；
 * - 随机搭配用 Rng（core/rng.ts 的固定种子），顺序是「先抽模板 → 再抽配色 → 再取合法单品」，不按槽位全盲随机；
 * - 只从合法池里挑：创建页只给免费项（freeOnly），衣柜 / 美容院只给已拥有项（owned）；
 * - 连体与上下装互斥（连体时上 / 下装为 none，反过来一样），缺省槽用对应的 `*_none`；
 * - 同模板的主色最多 2 个（按色相 / 饱和度算，白 / 灰 / 黑 / 浅到近白的视为中性色，不占主色名额）；
 * - 只返回穿搭槽位，不碰名字、主题、宠物。
 */
import { Rng } from '../rng';
import type { BodyType, Slot } from '../types';

export type OutfitSlotKey =
  | 'dress'
  | 'top'
  | 'bottom'
  | 'outerwear'
  | 'shoes'
  | 'socks'
  | 'crown'
  | 'bag'
  | 'wings'
  | 'wand';

export const OUTFIT_SLOT_KEYS: readonly OutfitSlotKey[] = [
  'dress',
  'top',
  'bottom',
  'outerwear',
  'shoes',
  'socks',
  'crown',
  'bag',
  'wings',
  'wand',
];

/** 只描述随机挑选需要看到的物品字段（ItemDef 满足它） */
export interface OutfitPoolItem {
  readonly id: string;
  readonly slot: Slot | 'petAcc';
  readonly price: number;
  readonly color?: string;
  readonly paletteId?: string;
  readonly geometryId?: string;
  readonly outfitTags?: readonly string[];
  readonly recommendedFor?: readonly BodyType[];
  readonly none?: boolean;
}

export interface OutfitTemplate {
  readonly id: string;
  readonly nameZh: string;
  readonly nameEn: string;
  /** 风格标签（物品的 outfitTags）；点名单品不在池里时按它找同类合法单品 */
  readonly tags: readonly string[];
  readonly dress?: readonly string[];
  readonly top?: readonly string[];
  readonly bottom?: readonly string[];
  readonly outerwear?: readonly string[];
  readonly shoes?: readonly string[];
  readonly socks?: readonly string[];
  readonly crown?: readonly string[];
  readonly bag?: readonly string[];
  readonly wings?: readonly string[];
  readonly wand?: readonly string[];
}

/** 55 号 §6 的 8 个推荐套装模板（点名单品就是方案里写的组合；付费款只在已拥有时才会被选中） */
export const OUTFIT_TEMPLATES: readonly OutfitTemplate[] = [
  {
    id: 'princess',
    nameZh: '公主舞会',
    nameEn: 'Princess Ball',
    tags: ['princess', 'party'],
    dress: ['dress_galaxy_ball'],
    shoes: ['shoes_bow_flat'],
    socks: ['socks_knee_ribbon'],
    crown: ['crown_crystal_tiara', 'crown_gold'],
    bag: ['bag_ribbon'],
  },
  {
    id: 'rainbow',
    nameZh: '彩虹日常',
    nameEn: 'Rainbow Day',
    tags: ['rainbow', 'everyday'],
    dress: ['dress_rainbow_ribbons'],
    shoes: ['shoes_low_velcro'],
    socks: ['socks_ankle_confetti'],
    crown: ['crown_headband_star'],
    bag: ['bag_bunny'],
  },
  {
    id: 'school',
    nameZh: '学院',
    nameEn: 'School Day',
    tags: ['school'],
    top: ['top_polo'],
    bottom: ['bottom_academy_pleats'],
    shoes: ['shoes_mary_jane'],
    socks: ['socks_knee_ribbon'],
    crown: ['crown_headband_star'],
    bag: ['bag_bunny'],
  },
  {
    id: 'street',
    nameZh: '街头',
    nameEn: 'Street',
    tags: ['street'],
    top: ['top_hoodie_star'],
    bottom: ['bottom_denim_shorts'],
    outerwear: ['outerwear_varsity'],
    shoes: ['shoes_high_canvas'],
    socks: ['socks_crew_stripes'],
    crown: ['crown_baseball'],
    bag: ['bag_heart'],
  },
  {
    id: 'sport',
    nameZh: '运动',
    nameEn: 'Sporty',
    tags: ['sport'],
    top: ['top_raglan', 'top_polo'],
    bottom: ['bottom_sport_shorts'],
    shoes: ['shoes_low_runner'],
    socks: ['socks_crew_stripes'],
    crown: ['crown_baseball'],
  },
  {
    id: 'explorer',
    nameZh: '探险',
    nameEn: 'Explorer',
    tags: ['explorer'],
    dress: ['dress_explorer'],
    shoes: ['shoes_ankle_boot'],
    crown: ['crown_baseball'],
    bag: ['bag_heart'],
  },
  {
    id: 'rainy',
    nameZh: '雨天',
    nameEn: 'Rainy Day',
    tags: ['rainy'],
    top: ['top_plain_star'],
    bottom: ['bottom_joggers'],
    outerwear: ['outerwear_raincoat'],
    shoes: ['shoes_rainbow_boot'],
    crown: ['crown_baseball'],
    bag: ['bag_bunny'],
  },
  {
    id: 'pajama',
    nameZh: '睡衣',
    nameEn: 'Pajama',
    tags: ['pajama'],
    dress: ['dress_pajama_moon'],
    shoes: ['shoes_bear_slipper'],
  },
];

const WEARABLE_SLOTS: ReadonlySet<string> = new Set(OUTFIT_SLOT_KEYS);

/** 需要控制主色数量的服饰槽（配饰不算主色） */
const CLOTHING_SLOTS: ReadonlySet<OutfitSlotKey> = new Set<OutfitSlotKey>(['dress', 'top', 'bottom', 'outerwear', 'shoes', 'socks']);

export interface OutfitPickOptions {
  /** 只从免费初始项里挑（创建页，默认 true） */
  readonly freeOnly?: boolean;
  /** 已拥有物品 ID（freeOnly=false 时使用）：衣柜 / 美容院随机只动已拥有 */
  readonly owned?: ReadonlySet<string>;
  /** 指定模板（创建页 8 套推荐模板点选；不写 = 在可用模板里按种子随机） */
  readonly templateId?: string;
}

export interface OutfitPickResult {
  readonly seed: number;
  readonly bodyType: BodyType;
  readonly templateId: string;
  readonly paletteId: string | null;
  readonly slots: Readonly<Partial<Record<OutfitSlotKey, string>>>;
  /** 选中的主色（非中性色的十六进制值，去重，最多 2 个） */
  readonly mainColors: readonly string[];
}

function parseHex(color: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return null;
  const h = m[1];
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = Number.parseInt(full, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** 白 / 浅灰 / 近白 / 黑 / none 这类中性色不占主色名额 */
export function isNeutralOutfitColor(color: string | undefined): boolean {
  if (!color || color === 'none') return true;
  const rgb = parseHex(color);
  if (!rgb) return true;
  const [r, g, b] = rgb;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 510;
  if (l >= 0.9 || l <= 0.1) return true;
  const delta = max - min;
  const s = delta === 0 ? 0 : delta / (255 - Math.abs(max + min - 255));
  return s < 0.18;
}

function isNoneItem(item: OutfitPoolItem): boolean {
  return item.none === true || item.id.endsWith('_none');
}

function matchesPreferred(item: OutfitPoolItem, preferred: readonly string[] | undefined): boolean {
  if (!preferred || preferred.length === 0) return false;
  if (preferred.includes(item.id)) return true;
  if (item.geometryId && preferred.includes(item.geometryId)) return true;
  return preferred.some((base) => item.id.startsWith(`${base}_p`));
}

export function pickOutfitWithSeed(
  seed: number,
  bodyType: BodyType,
  items: readonly OutfitPoolItem[],
  opts: OutfitPickOptions = {},
): OutfitPickResult {
  const freeOnly = opts.freeOnly !== false;
  const owned = opts.owned;
  const rng = new Rng(`outfit:${bodyType}:${seed}`);

  const pool = items.filter((item) => {
    if (!WEARABLE_SLOTS.has(item.slot)) return false;
    if (freeOnly) {
      if (item.price !== 0) return false;
    } else if (!owned?.has(item.id)) {
      return false;
    }
    return !item.recommendedFor || item.recommendedFor.length === 0 || item.recommendedFor.includes(bodyType);
  });

  const bySlot = new Map<OutfitSlotKey, OutfitPoolItem[]>();
  const noneBySlot = new Map<OutfitSlotKey, string>();
  for (const key of OUTFIT_SLOT_KEYS) bySlot.set(key, []);
  for (const item of pool) {
    const key = item.slot as OutfitSlotKey;
    if (isNoneItem(item)) {
      if (!noneBySlot.has(key)) noneBySlot.set(key, item.id);
      continue;
    }
    bySlot.get(key)!.push(item);
  }

  const noneOf = (key: OutfitSlotKey): string | undefined => noneBySlot.get(key);

  /** 模板点名单品的列表（只认槽位键上的数组） */
  const templateListOf = (template: OutfitTemplate, key: OutfitSlotKey): readonly string[] | undefined => {
    const value = (template as unknown as Record<string, unknown>)[key];
    return Array.isArray(value) ? (value as readonly string[]) : undefined;
  };

  /** 某槽在模板下的候选：点名单品 → 同风格标签 → 次要槽（鞋 / 袜）才允许任意同槽单品 */
  const candidatesFor = (template: OutfitTemplate, key: OutfitSlotKey): OutfitPoolItem[] => {
    const slotItems = bySlot.get(key) ?? [];
    const preferred = slotItems.filter((item) => matchesPreferred(item, templateListOf(template, key)));
    if (preferred.length > 0) return preferred;
    const tagged = slotItems.filter((item) => item.outfitTags?.some((tag) => template.tags.includes(tag)) === true);
    if (tagged.length > 0) return tagged;
    return key === 'shoes' || key === 'socks' ? slotItems : [];
  };

  const templateEligible = (template: OutfitTemplate): boolean => {
    const dress = candidatesFor(template, 'dress');
    const top = candidatesFor(template, 'top');
    const bottom = candidatesFor(template, 'bottom');
    // 模板点名的外套是这套造型的组成部分（雨天少了雨衣就不算雨天）：池里没有就整条模板不可用
    if ((templateListOf(template, 'outerwear') ?? []).length > 0 && candidatesFor(template, 'outerwear').length === 0) return false;
    if ((templateListOf(template, 'dress') ?? []).length > 0) return dress.length > 0;
    if ((templateListOf(template, 'top') ?? []).length > 0) return top.length > 0 && bottom.length > 0;
    return dress.length > 0 || (top.length > 0 && bottom.length > 0);
  };

  const eligible = OUTFIT_TEMPLATES.filter((template) => templateEligible(template) && (opts.templateId === undefined || template.id === opts.templateId));
  const slots: Partial<Record<OutfitSlotKey, string>> = {};
  const mainColors: string[] = [];

  const registerColor = (item: OutfitPoolItem | undefined): void => {
    if (!item) return;
    const color = item.color;
    if (!color || isNeutralOutfitColor(color)) return;
    if (!mainColors.includes(color) && mainColors.length < 2) mainColors.push(color);
  };

  /** 优先同配色；再按主色名额筛（中性色 / 已有主色 / 还没用满 2 个主色）；无候选时退到第一个候选 */
  const chooseFrom = (list: readonly OutfitPoolItem[], key: OutfitSlotKey, paletteId: string | null): OutfitPoolItem | undefined => {
    if (list.length === 0) return undefined;
    let narrowed: readonly OutfitPoolItem[] = list;
    if (paletteId) {
      const samePalette = list.filter((item) => item.paletteId === paletteId);
      if (samePalette.length > 0) narrowed = samePalette;
    }
    if (CLOTHING_SLOTS.has(key)) {
      const allowed = narrowed.filter((item) => {
        const color = item.color;
        if (!color || isNeutralOutfitColor(color)) return true;
        if (mainColors.includes(color)) return true;
        return mainColors.length < 2;
      });
      if (allowed.length > 0) narrowed = allowed;
    }
    return rng.pick(narrowed);
  };

  let template: OutfitTemplate | undefined;
  let paletteId: string | null = null;

  if (eligible.length > 0) {
    template = rng.pick(eligible);
    // 先抽配色：从主衣候选里出现的配色 ID 里挑一个（没有配色 ID 的旧款 = 无配色）
    const mainLists = (template.dress ?? []).length > 0
      ? [candidatesFor(template, 'dress')]
      : [candidatesFor(template, 'top'), candidatesFor(template, 'bottom')];
    const paletteIds = [...new Set(mainLists.flat().map((item) => item.paletteId).filter((id): id is string => typeof id === 'string' && id.length > 0))].sort();
    paletteId = paletteIds.length > 0 ? rng.pick(paletteIds) : null;

    if ((template.dress ?? []).length > 0) {
      const dress = chooseFrom(candidatesFor(template, 'dress'), 'dress', paletteId);
      if (dress) {
        slots.dress = dress.id;
        registerColor(dress);
      }
      if (noneOf('top')) slots.top = noneOf('top')!;
      if (noneOf('bottom')) slots.bottom = noneOf('bottom')!;
    } else {
      const top = chooseFrom(candidatesFor(template, 'top'), 'top', paletteId);
      const bottom = chooseFrom(candidatesFor(template, 'bottom'), 'bottom', paletteId);
      if (top) {
        slots.top = top.id;
        registerColor(top);
      }
      if (bottom) {
        slots.bottom = bottom.id;
        registerColor(bottom);
      }
      if (noneOf('dress')) slots.dress = noneOf('dress')!;
    }

    // 外套 / 鞋 / 袜：模板点了名就按模板（没有就按标签 / 同槽）再套配色与主色名额；没点名外套就不硬塞
    for (const key of ['outerwear', 'shoes', 'socks'] as const) {
      const wants = (templateListOf(template, key) ?? []).length > 0;
      if (!wants) {
        if (noneOf(key)) slots[key] = noneOf(key)!;
        continue;
      }
      const list = candidatesFor(template, key);
      const picked = chooseFrom(list, key, paletteId);
      if (picked) {
        slots[key] = picked.id;
        registerColor(picked);
      } else if (noneOf(key)) {
        slots[key] = noneOf(key)!;
      }
    }

    // 配饰：只从模板点名的配饰或 none 里挑（不盲随机），一半概率戴、一半概率空着
    for (const key of ['crown', 'bag', 'wings', 'wand'] as const) {
      const preferred = candidatesFor(template, key);
      const noneId = noneOf(key);
      if (preferred.length === 0) {
        if (noneId) slots[key] = noneId;
        continue;
      }
      const picked = rng.chance(0.5) || !noneId ? rng.pick(preferred) : undefined;
      if (picked) slots[key] = picked.id;
      else if (noneId) slots[key] = noneId;
    }
  } else {
    // 合法池太小（连一个模板都凑不齐）：只保证连体 / 上下装互斥与合法槽位，不硬凑模板
    template = undefined;
    const dressPool = bySlot.get('dress') ?? [];
    const topPool = bySlot.get('top') ?? [];
    const bottomPool = bySlot.get('bottom') ?? [];
    if (dressPool.length > 0 && (topPool.length === 0 || bottomPool.length === 0 || rng.chance(0.5))) {
      const dress = rng.pick(dressPool);
      slots.dress = dress.id;
      registerColor(dress);
      if (noneOf('top')) slots.top = noneOf('top')!;
      if (noneOf('bottom')) slots.bottom = noneOf('bottom')!;
    } else if (topPool.length > 0 && bottomPool.length > 0) {
      const top = rng.pick(topPool);
      const bottom = rng.pick(bottomPool);
      slots.top = top.id;
      slots.bottom = bottom.id;
      registerColor(top);
      registerColor(bottom);
      if (noneOf('dress')) slots.dress = noneOf('dress')!;
    }
    for (const key of ['shoes', 'socks', 'crown', 'bag', 'wings', 'wand'] as const) {
      const list = bySlot.get(key) ?? [];
      if (list.length > 0) {
        const picked = chooseFrom(list, key, null);
        if (picked) {
          slots[key] = picked.id;
          registerColor(picked);
        }
      } else if (noneOf(key)) {
        slots[key] = noneOf(key)!;
      }
    }
    if (noneOf('outerwear') && slots.outerwear === undefined) slots.outerwear = noneOf('outerwear')!;
  }

  return {
    seed,
    bodyType,
    templateId: template?.id ?? 'freeform',
    paletteId,
    slots,
    mainColors: [...mainColors],
  };
}
