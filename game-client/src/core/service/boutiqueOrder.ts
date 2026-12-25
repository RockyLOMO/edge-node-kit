/**
 * 55 号 §7：精品店 NPC 搭配订单（纯逻辑核心，零 DOM / 存储 / 网络）。
 *
 * - 主件按 `outfitTags` 选风格，再在风格内随机「连体（dress）」或「上下装（top + bottom）」：
 *   同风格标签下两件都从该标签的合法池里抽；单边风格（如 rainy 只有上衣）从合法池借另一半时，
 *   只挑与该件至少共享一个 `outfitTags` 的互补件（风格兼容配对）；找不到兼容件时该风格只接连体单，
 *   没有连体则不可下单；
 * - 外套（outerwear）按 55 §7 只是展架商品 / 试穿层，不进入搭配订单主件（订单只点连体或上下装）；
 * - 没有有效主件时返回空单，不单独下配饰单（包 / 手持物 / 鞋袜配饰只是主件后的附加项）；
 * - 价格上限沿用旧档口径（主件 ≤30、配饰 ≤26、鞋袜配饰 ≤24）：**超上限的物品直接筛掉，不改价格**；
 * - 难度沿用旧规则：L1 只点主件，L2 加一件包 / 手持物，L3 再加一件鞋袜配饰；
 *   等级映射对非有限值（NaN / ±Infinity）回退 1；
 * - 预算沿用旧算法 `ceil((总价 + 5) / 5) * 5`，英语点单句沿用旧句框，旧 dress 订单仍然会出现、仍然可完成；
 * - 随机全部走固定种子 Rng（seed = 订单实例 id），测试可复现。
 */
import { Rng } from '../rng';

export interface BoutiqueOrderItem {
  readonly id: string;
  readonly slot: string;
  readonly price: number;
  readonly en: string;
  readonly zh: string;
  readonly outfitTags?: readonly string[];
  readonly none?: boolean;
}

export type BoutiqueOrderKind = 'dress' | 'separates' | 'fallback';

export interface BoutiqueWorkOrder<T extends BoutiqueOrderItem = BoutiqueOrderItem> {
  readonly npcId: string;
  readonly customerEn: string;
  readonly customerZh: string;
  readonly items: T[];
  readonly budget: number;
  readonly promptEn: string;
  readonly promptZh: string;
  readonly styleTag: string | null;
  readonly orderKind: BoutiqueOrderKind;
  readonly level: 1 | 2 | 3;
}

export interface BoutiqueOrderOptions<T extends BoutiqueOrderItem = BoutiqueOrderItem> {
  readonly items: readonly T[];
  readonly level: 1 | 2 | 3;
  readonly npcId: string;
  readonly customerEn: string;
  readonly customerZh: string;
  readonly seed: string | number;
}

/** 旧档价格上限：主件 ≤30、包/手持物 ≤26、鞋袜配饰 ≤24 */
export const BOUTIQUE_ORDER_PRICE_CAPS = {
  clothing: 30,
  accessory: 26,
  shoes: 24,
} as const;

/** 订单主件槽：只含连体（dress）与上下装（top / bottom）；外套不参与订单主件 */
const ORDER_MAIN_SLOTS = new Set(['dress', 'top', 'bottom']);
const ACCESSORY_SLOTS = new Set(['bag', 'wand']);
const SHOES_ACC_SLOTS = new Set(['shoes', 'socks', 'gloves', 'crown', 'wings']);

const isSellable = (item: BoutiqueOrderItem): boolean => item.none !== true && item.price > 0;

const tagsOf = (item: BoutiqueOrderItem): readonly string[] => item.outfitTags ?? [];

/** 两件衣服只要共享至少一个非空 outfitTags 就视为风格兼容（用于单边风格借互补件） */
export function boutiqueStyleCompatible(a: BoutiqueOrderItem, b: BoutiqueOrderItem): boolean {
  const tagsA = tagsOf(a);
  if (tagsA.length === 0) return false;
  const tagsB = tagsOf(b);
  return tagsA.some((tag) => tag.length > 0 && tagsB.includes(tag));
}

const compatiblePartners = <T extends BoutiqueOrderItem>(anchor: T, candidates: readonly T[]): T[] =>
  candidates.filter((candidate) => boutiqueStyleCompatible(anchor, candidate));

/**
 * 订单等级：与旧版一致按难度 1 / 2 / 3 映射。
 * 非有限值（NaN / ±Infinity）回退 1；有限值按 ≥3 → 3、≥2 → 2、其余 → 1 归档（0 / 负数 → 1，99 → 3）。
 */
export function boutiqueOrderLevelOf(level: number): 1 | 2 | 3 {
  if (!Number.isFinite(level)) return 1;
  return level >= 3 ? 3 : level >= 2 ? 2 : 1;
}

/** 某风格标签下的合法池（主件已按旧上限筛掉超价物品，价格保持原值；外套不入池） */
export function boutiqueStylePools<T extends BoutiqueOrderItem>(
  items: readonly T[],
  cap = BOUTIQUE_ORDER_PRICE_CAPS.clothing,
): Map<string, { readonly dresses: T[]; readonly tops: T[]; readonly bottoms: T[] }> {
  const pools = new Map<string, { dresses: T[]; tops: T[]; bottoms: T[] }>();
  const ensure = (tag: string) => {
    let entry = pools.get(tag);
    if (!entry) {
      entry = { dresses: [], tops: [], bottoms: [] };
      pools.set(tag, entry);
    }
    return entry;
  };
  for (const item of items) {
    if (!isSellable(item) || !ORDER_MAIN_SLOTS.has(item.slot) || item.price > cap) continue;
    for (const tag of tagsOf(item)) {
      if (!tag) continue;
      const entry = ensure(tag);
      if (item.slot === 'dress') entry.dresses.push(item);
      else if (item.slot === 'top') entry.tops.push(item);
      else if (item.slot === 'bottom') entry.bottoms.push(item);
    }
  }
  return pools;
}

/**
 * 可下单的风格标签（按字典序稳定排序）：
 * - 有本风格连体（dress）；
 * - 本风格同时有上衣 + 下装（共享 styleTag，天然兼容）；
 * - 只有单边（如 rainy 只有上衣 / explorer 只有下装）时，必须能在全目录同价格上限的合法池里
 *   找到至少一件与某件本风格主件共享 outfitTags 的互补件。
 * 只有外套 / 配饰的标签不算可下单风格。
 */
export function boutiqueOrderableTags<T extends BoutiqueOrderItem>(items: readonly T[], cap = BOUTIQUE_ORDER_PRICE_CAPS.clothing): string[] {
  const all = items.filter((it) => isSellable(it) && ORDER_MAIN_SLOTS.has(it.slot) && it.price <= cap);
  const allTops = all.filter((it) => it.slot === 'top');
  const allBottoms = all.filter((it) => it.slot === 'bottom');
  const out: string[] = [];
  for (const [tag, pool] of boutiqueStylePools(items, cap)) {
    if (pool.dresses.length > 0) {
      out.push(tag);
      continue;
    }
    if (pool.tops.length > 0 && pool.bottoms.length > 0) {
      out.push(tag);
      continue;
    }
    if (pool.tops.length > 0 && pool.tops.some((top) => compatiblePartners(top, allBottoms).length > 0)) {
      out.push(tag);
      continue;
    }
    if (pool.bottoms.length > 0 && pool.bottoms.some((bottom) => compatiblePartners(bottom, allTops).length > 0)) {
      out.push(tag);
    }
  }
  return out.sort();
}

const emptyOrder = <T extends BoutiqueOrderItem>(opts: BoutiqueOrderOptions<T>, level: 1 | 2 | 3): BoutiqueWorkOrder<T> => ({
  npcId: opts.npcId,
  customerEn: opts.customerEn,
  customerZh: opts.customerZh,
  items: [],
  budget: 0,
  promptEn: '',
  promptZh: '',
  styleTag: null,
  orderKind: 'fallback',
  level,
});

/**
 * 生成一份精品店 NPC 搭配订单。返回值里的 items 就是传入池里的原对象（价格 / id / 名称不改）。
 * 没有有效主件时（空池 / 只有配饰或外套 / 主件全部超价 / 单边风格找不到兼容互补件且无连体）
 * 返回空 items 的订单（预算 0、点单句为空），不再单独下配饰单，不抛错；调用方按空单处理。
 */
export function generateBoutiqueWorkOrder<T extends BoutiqueOrderItem>(opts: BoutiqueOrderOptions<T>): BoutiqueWorkOrder<T> {
  const rng = new Rng(opts.seed);
  const level = boutiqueOrderLevelOf(opts.level);
  const caps = BOUTIQUE_ORDER_PRICE_CAPS;
  const mainClothing = opts.items.filter((it) => isSellable(it) && ORDER_MAIN_SLOTS.has(it.slot) && it.price <= caps.clothing);
  const allTops = mainClothing.filter((it) => it.slot === 'top');
  const allBottoms = mainClothing.filter((it) => it.slot === 'bottom');
  const pools = boutiqueStylePools(opts.items, caps.clothing);
  const orderableTags = boutiqueOrderableTags(opts.items, caps.clothing);

  const picked: T[] = [];
  let styleTag: string | null = null;
  let orderKind: BoutiqueOrderKind = 'fallback';

  if (orderableTags.length > 0) {
    styleTag = rng.pick(orderableTags);
    const pool = pools.get(styleTag)!;
    const sameTops = pool.tops;
    const sameBottoms = pool.bottoms;
    const canDress = pool.dresses.length > 0;
    // 单边风格：先把「有兼容互补件」的候选配对列出来，避免抽样到没有兼容另一半的主件
    const topBorrowPairs =
      sameTops.length > 0 && sameBottoms.length === 0
        ? sameTops
            .map((item) => ({ item, partners: compatiblePartners(item, allBottoms) }))
            .filter((pair) => pair.partners.length > 0)
        : [];
    const bottomBorrowPairs =
      sameBottoms.length > 0 && sameTops.length === 0
        ? sameBottoms
            .map((item) => ({ item, partners: compatiblePartners(item, allTops) }))
            .filter((pair) => pair.partners.length > 0)
        : [];
    const canSeparates = (sameTops.length > 0 && sameBottoms.length > 0) || topBorrowPairs.length > 0 || bottomBorrowPairs.length > 0;
    const takeDress = canDress && (!canSeparates || rng.chance(0.5));
    if (takeDress) {
      picked.push(rng.pick(pool.dresses));
      orderKind = 'dress';
    } else if (sameTops.length > 0 && sameBottoms.length > 0) {
      picked.push(rng.pick(sameTops), rng.pick(sameBottoms));
      orderKind = 'separates';
    } else if (topBorrowPairs.length > 0) {
      const pair = rng.pick(topBorrowPairs);
      picked.push(pair.item, rng.pick(pair.partners));
      orderKind = 'separates';
    } else if (bottomBorrowPairs.length > 0) {
      const pair = rng.pick(bottomBorrowPairs);
      picked.push(rng.pick(pair.partners), pair.item);
      orderKind = 'separates';
    }
  } else {
    // 没有任何带标签的完整风格（旧夹具 / 小池）：只退回旧行为处理无标签旧衣，避免把互不兼容的标签硬凑成一套
    const legacy = mainClothing.filter((it) => tagsOf(it).length === 0);
    const dresses = legacy.filter((it) => it.slot === 'dress');
    const tops = legacy.filter((it) => it.slot === 'top');
    const bottoms = legacy.filter((it) => it.slot === 'bottom');
    const takeDress = dresses.length > 0 && (tops.length === 0 || bottoms.length === 0 || rng.chance(0.5));
    if (takeDress) {
      picked.push(rng.pick(dresses));
      orderKind = 'dress';
    } else if (tops.length > 0 && bottoms.length > 0) {
      picked.push(rng.pick(tops), rng.pick(bottoms));
      orderKind = 'separates';
    }
  }

  // 没有有效主件就不形成订单：不再附加配饰（避免空主件 + 纯配饰订单）
  if (picked.length === 0) return emptyOrder(opts, level);

  if (level >= 2) {
    const accessoryPool = opts.items.filter((it) => isSellable(it) && ACCESSORY_SLOTS.has(it.slot) && it.price <= caps.accessory);
    if (accessoryPool.length > 0) picked.push(rng.pick(accessoryPool));
  }
  if (level >= 3) {
    const shoesPool = opts.items.filter((it) => isSellable(it) && SHOES_ACC_SLOTS.has(it.slot) && it.price <= caps.shoes);
    if (shoesPool.length > 0) picked.push(rng.pick(shoesPool));
  }

  const sum = picked.reduce((acc, it) => acc + it.price, 0);
  const budget = sum > 0 ? Math.ceil((sum + 5) / 5) * 5 : 0;
  const promptEn = picked.length > 0 ? `Can I have ${picked.map((it) => it.en).join(' and ')}?` : '';
  const promptZh = picked.length > 0 ? `我想要${picked.map((it) => it.zh).join('和')}。` : '';

  return {
    npcId: opts.npcId,
    customerEn: opts.customerEn,
    customerZh: opts.customerZh,
    items: picked,
    budget,
    promptEn,
    promptZh,
    styleTag,
    orderKind,
    level,
  };
}
