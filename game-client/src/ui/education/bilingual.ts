import type { Content } from '../../core/content';
import type { ItemCategory, SettingsRecord } from '../../core/types';
import { h } from '../dom';

export function bilingual(en: string, zh: string, mode: SettingsRecord['languageMode'] = 'en-zh'): HTMLElement {
  const english = h('span', { lang: 'en' }, en);
  const chinese = h('span', { lang: 'zh-CN' }, zh);
  return h('span', { class: 'bilingual-label' }, ...(mode === 'zh-en' ? [chinese, english] : mode === 'en' ? [english] : [english, chinese]));
}

/**
 * 品类的英文名（43 号 H18）：和中文 label 一起维护在内容 items.json 的 categories[].en 里，
 * 界面不再各自硬编码第二套词表；内容里没写时退回 id。
 */
export function itemCategoryEn(category: ItemCategory, content: Pick<Content, 'raw'>): string {
  return content.raw.items.categories.find((entry) => entry.id === category)?.en ?? category;
}
