/**
 * SVG 实例的 id 作用域。
 * 同一份图形在一页里会出现多次（相册里多张同背景的照片、衣橱和商店里的同款图标），
 * defs 里的 id 重名时 url(#id) 可能引用到别的实例。每渲染一次就换一个后缀，互不干扰。
 */

let counter = 0;

export function svgUid(): string {
  counter = (counter + 1) % 0xfffff;
  return counter.toString(36);
}

/**
 * 把一段 SVG 里的 id="x" 以及对它的引用 url(#x) / href="#x" / xlink:href="#x" 都加上实例后缀。
 * 覆盖 defs、linearGradient、radialGradient、clipPath、mask、filter 等全部 SVG 引用；
 * 只匹配独立的 id 属性，不会动到 data-id、aria-label 之类的属性。
 */
export function scopeIds(markup: string, uid: string): string {
  const ids = new Set<string>();
  for (const m of markup.matchAll(/(^|\s)id=(["'])([^"']+)\2/g)) ids.add(m[3]);
  if (!ids.size) return markup;
  let out = markup.replace(
    /(^|\s)id=(["'])([^"']+)\2/g,
    (_m, lead: string, quote: string, id: string) => `${lead}id=${quote}${id}_${uid}${quote}`,
  );
  for (const id of ids) {
    out = out
      .split(`url(#${id})`)
      .join(`url(#${id}_${uid})`)
      .split(`url('#${id}')`)
      .join(`url('#${id}_${uid}')`)
      .split(`url("#${id}")`)
      .join(`url("#${id}_${uid}")`)
      .split(`="#${id}"`)
      .join(`="#${id}_${uid}"`)
      .split(`='#${id}'`)
      .join(`='#${id}_${uid}'`);
  }
  return out;
}

/**
 * 给一段标记里对「别处定义的 id」的引用（href="#x" / url(#x)）加上同一实例后缀。
 * 定义方和引用方各是独立生成的标记时（场景 <defs> 里的母版 vs 景物实例 / 地面层 / 灯光层），
 * 两边必须加同一个后缀才引用得上。只改以 idPrefix 开头的引用，不会动颜色值之类的属性。
 */
export function scopeRefs(markup: string, uid: string, idPrefix: string): string {
  const prefix = `#${idPrefix}`;
  return markup
    .replace(/="(#[^"]+)"/g, (m, ref: string) => (ref.startsWith(prefix) ? `="${ref}_${uid}"` : m))
    .replace(/url\((#[^)]+)\)/g, (m, ref: string) => (ref.startsWith(prefix) ? `url(${ref}_${uid})` : m));
}
