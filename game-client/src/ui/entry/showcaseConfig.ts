/**
 * 51 号入口概念宣传轮播配置解析器：唯一来源为 core/entryShowcase.mjs + content.manifest。
 * 绝不硬编码 /assets/ 绝对路径，确保子路径（/xiaowang/）与根路径部署一致。
 */
import type { Content } from '../../core/content';
import { ENTRY_SHOWCASE_ITEMS, type EntryShowcaseRawItem } from '../../core/platform/entryShowcase.mjs';

export interface ShowcaseItem extends EntryShowcaseRawItem {
  readonly url: string | null;
  readonly version: string;
}

export function resolveShowcaseItems(content: Content, base: string): ShowcaseItem[] {
  return [...ENTRY_SHOWCASE_ITEMS]
    .sort((a, b) => a.sort - b.sort)
    .map((item) => {
      const asset = content.assets.get(item.assetId);
      const ready = asset?.type === 'image' && asset.status === 'ready' && typeof asset.path === 'string' && asset.path.length > 0;
      const version = asset?.version || '1';
      const url = ready ? `${new URL(asset!.path!, base).href}?v=${encodeURIComponent(version)}` : null;
      return { ...item, url, version };
    });
}
