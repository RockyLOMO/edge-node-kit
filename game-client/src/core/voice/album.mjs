/**
 * 魔法贴纸图鉴（album）的语音：页签和图鉴里的固定文案。
 * 只导出 registerAlbum(registry)。
 */
export function registerAlbum(r) {
  const ui = r.scope('album', 'ui');
  for (const [text, category] of [['Collected', 'ui'], ['All Stickers', 'ui'], ['You can earn stickers by playing.', 'tutorial']]) ui.line(text, { category });
  const tab = r.scope('album', 'tab');
  for (const text of ['Stickers', 'Photos', 'Recipes', 'Friends', 'Town Guide']) tab.line(text, { category: 'tab' });
}
