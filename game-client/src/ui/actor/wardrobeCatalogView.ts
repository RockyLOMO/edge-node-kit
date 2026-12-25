/**
 * 55 号方案（UI 补充）：1,138 目录项按 geometryId 折叠与缩略图分页懒渲染缓存。
 * 避免衣柜/商店一次性平铺上百张内联 SVG 导致 iPad 1180×820 卡顿。
 */
import type { GarmentKind } from '../../../../shared/actor/clothing';
import type { ItemDef, Slot } from '../../core/types';

export const WARDROBE_MENU_TOOLS = {
  showCloseButton: true, moreEn: 'View More', moreZh: '查看更多',
} as const;

export const WARDROBE_CATS = [
  { id: 'dress', icon: '👗', en: 'Dress', zh: '裙子' },
  { id: 'top', icon: '👕', en: 'Tops', zh: '上衣' },
  { id: 'bottom', icon: '👖', en: 'Bottoms', zh: '下装' },
  { id: 'outerwear', icon: '🧥', en: 'Outerwear', zh: '外套' },
  { id: 'shoes', icon: '👞', en: 'Footwear', zh: '鞋袜' },
  { id: 'gloves', icon: '🧤', en: 'Gloves', zh: '手套' },
  { id: 'accessory', icon: '🎀', en: 'Acc', zh: '配饰' },
  { id: 'bags', icon: '👜', en: 'Bags', zh: '包包' },
  { id: 'handhelds', icon: '✨', en: 'Hands', zh: '手持物' },
  { id: 'makeup', icon: '💄', en: 'Makeup', zh: '美妆' },
] as const;
export type WardrobeTabId = (typeof WARDROBE_CATS)[number]['id'];

// 发型和发色归美容院，宠物配饰归宠物。两个衣柜和柜门上的衣物按同一套槽位分类。
export const WARDROBE_TAB_BY_SLOT: Partial<Record<ItemDef['slot'], WardrobeTabId>> = {
  dress: 'dress', top: 'top', bottom: 'bottom', outerwear: 'outerwear',
  shoes: 'shoes', socks: 'shoes', gloves: 'gloves', crown: 'accessory', wings: 'accessory',
  bag: 'bags', wand: 'handhelds', lips: 'makeup', blush: 'makeup', eyeshadow: 'makeup',
};

export function itemsForWardrobeTab(items: readonly ItemDef[], tab: WardrobeTabId, owned: ReadonlySet<string> | 'tryon'): ItemDef[] {
  return items.filter(item => WARDROBE_TAB_BY_SLOT[item.slot] === tab && !item.none &&
    (owned === 'tryon' || item.price === 0 || owned.has(item.id)));
}

export interface CatalogItemLike {
  id: string;
  slot: Slot | 'petAcc';
  zh: string;
  en: string;
  price: number;
  geometryId?: string;
  garmentKind?: GarmentKind;
  paletteId?: string;
  color?: string;
  accent?: string;
  shade?: string;
}

export interface CatalogSwatch {
  itemId: string;
  paletteId: string;
  color: string;
  accent?: string;
  shade?: string;
  price: number;
  owned: boolean;
}

export interface CatalogGeometryCard {
  geometryId: string;
  slot: Slot | 'petAcc';
  garmentKind?: GarmentKind;
  defaultItemId: string;
  zh: string;
  en: string;
  ownedCount: number;
  totalCount: number;
  swatches: CatalogSwatch[];
}

function paletteRank(paletteId: string): number {
  const m = /^P(\d+)$/i.exec(paletteId);
  return m ? Number(m[1]) : 999;
}

/**
 * 将展开的目录项按 geometryId 聚合为基础款卡片，每张卡片附带 P01–P08/P12 色点与已拥有标记。
 */
export function groupCatalogByGeometry(
  items: readonly CatalogItemLike[],
  ownedIds: ReadonlySet<string> | readonly string[],
): CatalogGeometryCard[] {
  const ownedSet = ownedIds instanceof Set ? ownedIds : new Set(ownedIds);
  const byGeo = new Map<string, CatalogGeometryCard>();
  const order: CatalogGeometryCard[] = [];

  for (const item of items) {
    const geometryId = item.geometryId || item.id;
    const paletteId = item.paletteId || 'P01';
    const owned = ownedSet.has(item.id);
    const swatch: CatalogSwatch = {
      itemId: item.id,
      paletteId,
      color: item.color ?? '#F65B9A',
      accent: item.accent,
      shade: item.shade,
      price: item.price,
      owned,
    };

    let card = byGeo.get(geometryId);
    if (!card) {
      card = {
        geometryId,
        slot: item.slot,
        garmentKind: item.garmentKind,
        defaultItemId: item.id,
        zh: item.zh,
        en: item.en,
        ownedCount: owned ? 1 : 0,
        totalCount: 1,
        swatches: [swatch],
      };
      byGeo.set(geometryId, card);
      order.push(card);
    } else {
      card.swatches.push(swatch);
      card.totalCount += 1;
      if (owned) card.ownedCount += 1;
      // 若 P01 在后面出现，用 P01 作为默认展示项与标题
      if (paletteId === 'P01' && card.swatches[0]?.paletteId !== 'P01') {
        card.defaultItemId = item.id;
        card.zh = item.zh;
        card.en = item.en;
      }
    }
  }

  for (const card of order) {
    card.swatches.sort((a, b) => paletteRank(a.paletteId) - paletteRank(b.paletteId) || a.price - b.price || a.itemId.localeCompare(b.itemId));
    if (card.swatches[0]) {
      card.defaultItemId = card.swatches[0].itemId;
    }
  }

  return order;
}

export interface VisiblePageResult {
  page: number;
  pageSize: number;
  totalPages: number;
  visibleIds: string[];
  renderedCount: number;
  svgs: Map<string, string>;
}

/**
 * 分页缩略图懒渲染缓存：仅渲染当前可见页的 SVG 缩略图并按 itemId 缓存。
 */
export class PaginatedThumbnailCache {
  private readonly cache = new Map<string, string>();
  private readonly maxEntries: number;

  constructor(maxEntries = 240) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  get size(): number {
    return this.cache.size;
  }

  has(itemId: string): boolean {
    return this.cache.has(itemId);
  }

  get(itemId: string): string | undefined {
    const val = this.cache.get(itemId);
    if (val !== undefined) {
      // 刷新 LRU 顺序
      this.cache.delete(itemId);
      this.cache.set(itemId, val);
    }
    return val;
  }

  clear(): void {
    this.cache.clear();
  }

  /**
   * 仅对当前可见分页内的 itemId 调用 renderSvg（已缓存的直接命中，不重复生成）。
   */
  renderVisiblePage(
    allItemIds: readonly string[],
    page: number,
    pageSize: number,
    renderSvg: (itemId: string) => string,
  ): VisiblePageResult {
    const safePageSize = Math.max(1, Math.floor(pageSize));
    const totalPages = Math.max(1, Math.ceil(allItemIds.length / safePageSize));
    const safePage = Math.max(0, Math.min(totalPages - 1, Math.floor(page)));
    const start = safePage * safePageSize;
    const visibleIds = allItemIds.slice(start, start + safePageSize);
    const svgs = new Map<string, string>();
    let renderedCount = 0;

    for (const id of visibleIds) {
      let svg = this.get(id);
      if (svg === undefined) {
        svg = renderSvg(id);
        this.put(id, svg);
        renderedCount += 1;
      }
      svgs.set(id, svg);
    }

    return {
      page: safePage,
      pageSize: safePageSize,
      totalPages,
      visibleIds,
      renderedCount,
      svgs,
    };
  }

  private put(itemId: string, svg: string): void {
    if (this.cache.has(itemId)) {
      this.cache.delete(itemId);
    } else if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(itemId, svg);
  }
}
