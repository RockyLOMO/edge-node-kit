/**
 * 素材节点：把 assetId 变成可插入页面的元素。内联矢量 → <svg>；图片素材 → <img>。
 */
import type { Content } from '../../core/content';
import { h, svgNode } from '../dom';
import { artSvg, type ArtOptions } from '../../renderers/registry';

export function artNode(content: Content, assetId: string, opts: ArtOptions & { className?: string; base?: string } = {}): Element {
  const { className, base = '', ...rest } = opts;
  const entry = content.assets.get(assetId);
  if (entry && entry.type === 'image' && entry.path) {
    const img = document.createElement('img');
    img.src = `${base}${entry.path}`;
    img.alt = rest.label ?? '';
    img.decoding = 'async';
    img.className = className ?? 'art-img';
    if (entry.width) img.width = entry.width;
    if (entry.height) img.height = entry.height;
    return img;
  }
  return svgNode(artSvg(content, assetId, rest), { class: className });
}

/**
 * 把渲染器输出的 SVG 字符串包成一个行内节点。
 * 注意：SVG 字符串不能直接当作 h() 的子节点传入，那样会被当成文字原样显示出来。
 */
export function svgSpan(markup: string, className = 'ing-art'): HTMLElement {
  return h('span', { class: className, html: markup });
}
