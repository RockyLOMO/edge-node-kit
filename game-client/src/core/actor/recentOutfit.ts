/**
 * 最近穿过的衣物（最新的在前，最多 RECENT_OUTFIT_MAX 件）。
 *
 * 只用于小屋衣柜的展示顺序：优先挂出上次穿过的几件连衣裙，搁板放上次穿的鞋和头饰。
 * 不参与所有权、奖励或任何经济规则；旧存档没有这一项时按空列表处理。
 */

export const RECENT_OUTFIT_MAX = 12;

/** 归一化存档里的列表：丢弃不认识的、重复的和超出的；类型不对时得到空列表 */
export function normalizeRecentOutfitItems(raw: unknown, isKnownItem: (id: string) => boolean): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const id of raw) {
    if (typeof id !== 'string' || !isKnownItem(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= RECENT_OUTFIT_MAX) break;
  }
  return out;
}

/** 记一次「穿过 itemId」：放到最前，去掉旧的同名项，截到上限 */
export function pushRecentlyWorn(list: readonly string[] | undefined, itemId: string): string[] {
  return [itemId, ...(list ?? []).filter((id) => id !== itemId)].slice(0, RECENT_OUTFIT_MAX);
}

/**
 * 按最近穿过的顺序排列物品：列表里出现过的排前面（越新越靠前），其余保持传入顺序。
 * wornNow 是现在身上穿着的这件，永远排第一——旧存档没有历史时，衣柜就展示当前这一身。
 */
export function orderByRecentlyWorn<T extends { id: string }>(items: readonly T[], recent: readonly string[], wornNow?: string): T[] {
  const rank = new Map<string, number>();
  recent.forEach((id, i) => {
    if (!rank.has(id)) rank.set(id, i + 1);
  });
  // Array.prototype.sort 是稳定排序：不在列表里的物品保持传入顺序
  return items.slice().sort((a, b) => recentKey(a.id) - recentKey(b.id));

  function recentKey(id: string): number {
    if (wornNow !== undefined && id === wornNow) return 0;
    return rank.get(id) ?? recent.length + 1;
  }
}
