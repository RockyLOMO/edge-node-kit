/** 一份可独立导出的矢量图，预览、放大与下载都使用这棵 SVG。 */
import { isEmptySlotId } from '../../../../shared/actor/clothing';
import type { Content } from '../../../src/core/content';
import type { Expression, FacingDir, Look } from '../../../src/core/types';
import { renderCharacterSVG, type CharacterRenderOptions } from '../../../src/renderers/actor/character';
import { artSvg } from '../../../src/renderers/registry';
import { scopeIds, svgUid } from '../../../src/renderers/uid';
import { svgGroup, svgNode } from '../../../src/ui/dom';
import { seatStudies, studyLook, studyLooks, studyShoes, studyTitles, type StudyMode } from './studyLooks';

type Box = readonly [number, number, number, number];
interface Plate {
  label: string;
  art: SVGElement[];
}

const expressions: Record<Expression, string> = {
  smile: '微笑', happy: '开心', wink: '眨眼', surprised: '惊讶', sleepy: '困倦',
};
const skinNames: Record<string, string> = { cream: '奶油', peach: '蜜桃', honey: '蜂蜜', cocoa: '可可' };
const pageWidth = 1152;
const pageHeight = 732;
const gutter = 12;
const cardWidth = (pageWidth - 4 * gutter) / 3;

function caption(label: string, x: number, y: number, size = 14, fill = '#785968') {
  const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
  text.setAttribute('x', String(x));
  text.setAttribute('y', String(y));
  text.setAttribute('text-anchor', 'middle');
  text.setAttribute('font-size', String(size));
  text.setAttribute('font-weight', '600');
  text.setAttribute('fill', fill);
  text.textContent = label;
  return text;
}

/** 视窗和容器等比居中，避免缩放裁到邻脚、另一只鞋或裤管。 */
function character(content: Content, look: Look, facing: FacingDir, frame: Box, crop: Box, options: CharacterRenderOptions = {}) {
  const [x, y, w, h] = frame;
  const scale = Math.min(w / crop[2], h / crop[3]);
  const width = crop[2] * scale, height = crop[3] * scale;
  const markup = renderCharacterSVG(look, content, { still: true, shadow: false, facing, ...options });
  return svgNode(markup, {
    x: x + (w - width) / 2, y: y + (h - height) / 2, width, height,
    viewBox: crop.join(' '), style: { overflow: 'hidden' }, 'aria-hidden': 'true',
  });
}

function outfitPlates(content: Content, faces: boolean): Plate[] {
  return studyLooks.map(({ label, look, skin, expression }) => {
    const model = faces ? { ...look, appearance: { ...look.appearance, skin } } : look;
    const frames: Box[] = faces
      ? [[4, 44, 224, 243], [226, 113, 139, 150]]
      : [[4, 42, 180, 300], [184, 42, 180, 300]];
    const crop: Box = faces ? [53, 4, 214, 218] : [44, 0, 232, 400];
    const art = (['down', 'right'] as const).map((facing, i) =>
      character(content, model, facing, frames[i], crop, faces ? { expression } : { shadow: true }));
    return {
      label,
      art: faces ? [...art, caption(skinNames[skin] + '肤色  ·  ' + expressions[expression], 186, 306, 16, '#336f72')] : art,
    };
  });
}

function shoePlates(content: Content): Plate[] {
  const views = [
    ['down', '正面', 57, [124, 339, 34, 50]],
    ['right', '侧面', 184, [156, 339, 50, 50]],
    ['up', '背面', 311, [124, 339, 34, 50]],
  ] as const;
  return Object.values(studyShoes).map(({ id, label }) => {
    const look = studyLook('girl', 'hair_bob', { top: 'top_plain_star', bottom: 'bottom_sport_shorts', shoes: id });
    return {
      label,
      art: views.flatMap(([facing, title, center, box]) => {
        const scale = 2.92;
        const width = box[2] * scale;
        const detail = character(content, look, facing, [center - width / 2, 88, width, box[3] * scale], box);
        // 只看一只鞋。侧视两只鞋的包围框相交，单靠矩形取景会把远侧鞋尖也截进来。
        for (const other of detail.querySelectorAll('.rig-legs > [data-limb="b"]')) other.remove();
        return [detail, caption(title, center, 273)];
      }),
    };
  });
}

function seatedPlates(content: Content): Plate[] {
  return seatStudies.map(({ label, look, facing, backpack }) => {
    const options: CharacterRenderOptions = { pose: 'sit' };
    if (backpack) options.equippedBags = {
      backBag: { instanceId: 'sample', defId: 'carry.backpack.basic', skinId: 'bag_unicorn_backpack' },
    };
    const left = facing === 'left' ? 68 : facing === 'right' ? 124 : 96;
    return {
      label,
      art: [
        character(content, look, facing, [3, 35, 160, 191], [22, 18, 276, 368], options),
        character(content, look, facing, [157, 43, 206, 180], [left, 265, 128, 112], options),
      ],
    };
  });
}

function iconPlates(content: Content): Plate[] {
  const rows = studyLooks.map(({ label, look }) => {
    const { dress, top, outerwear, bottom, shoes } = look.outfit;
    return { label, look, ids: [dress, top, outerwear, bottom, shoes].filter(id => !isEmptySlotId(id)) };
  });
  const shoes = Object.values(studyShoes).map(shoe => shoe.id);
  const extra: { label: string; ids: string[]; look?: Look }[] = [
    { label: '运动鞋', ids: shoes.slice(0, 3) },
    { label: '浅口鞋与靴子', ids: shoes.slice(3) },
    { label: '凉鞋、拖鞋与水晶鞋', ids: ['shoes_sport_sandal', 'shoes_bear_slipper', 'shoes_bunny_slipper', 'shoes_glass'] },
    { label: '经典鞋款', ids: ['shoes_pink', 'shoes_ribbon', 'shoes_sneakers', 'shoes_rainboots'] },
    { label: '星标、滑板、魔术贴与蝴蝶结', ids: ['shoes_high_star_p03', 'shoes_low_skate', 'shoes_low_velcro_p03', 'shoes_bow_flat'] },
    { label: '裙褶与衣襟', ids: ['bottom_academy_pleats_p06', 'bottom_plaid_kilt_p06', 'outerwear_cardigan_p08', 'dress_pink'] },
  ];
  return [...rows, ...extra].map(row => {
    const art: SVGElement[] = [];
    const look = row.look;
    if (look) art.push(character(content, look, 'down', [6, 35, 91, 130], [32, 0, 256, 400]));
    const start = look ? 94 : 10;
    const step = (cardWidth - start - 10) / row.ids.length;
    const width = Math.min(step - 4, 88);
    row.ids.forEach((id, i) => {
      const item = content.item(id);
      if (!item || item.none) throw new Error('未找到图鉴单品 ' + id);
      art.push(svgNode(scopeIds(artSvg(content, item.assetId, { size: 46 }), svgUid()), {
        'data-study-item': id, 'aria-label': item.zh, width, height: width,
        x: start + (i + .5) * step - width / 2, y: 102 - width / 2,
      }));
    });
    return { label: row.label, art };
  });
}

function platesFor(content: Content, mode: StudyMode): Plate[] {
  switch (mode) {
    case 'outfits': case 'faces': return outfitPlates(content, mode === 'faces');
    case 'shoes': return shoePlates(content);
    case 'icons': return iconPlates(content);
    case 'seated': return seatedPlates(content);
  }
}

const themes = [
  ['#fee5e9', '#9a445e'], ['#dbf2ee', '#336f72'], ['#ffedc9', '#8e5820'],
  ['#e7edf9', '#485e89'], ['#f0e8fb', '#715389'], ['#ffeadb', '#985043'],
] as const;

export function studyBoard(content: Content, mode: StudyMode) {
  const plates = platesFor(content, mode);
  const rows = plates.length / 3;
  const height = (pageHeight - gutter * (rows + 1)) / rows;
  const svg = svgNode(`<svg xmlns="http://www.w3.org/2000/svg" width="${2 * pageWidth}" height="${2 * pageHeight}"
    viewBox="0 0 ${pageWidth} ${pageHeight}" class="study-board" role="group" aria-label="${studyTitles[mode]}">
    <rect width="100%" height="100%" fill="#fff9ef"/></svg>`);
  plates.forEach(({ label, art }, i) => {
    const [wash, ink] = themes[i % themes.length];
    const x = gutter + i % 3 * (cardWidth + gutter), y = gutter + Math.floor(i / 3) * (height + gutter);
    const tile = svgGroup('', { transform: `translate(${x} ${y})` });
    const page = svgGroup(`<rect x=".8" y=".8" rx="21" width="${cardWidth - 1.6}" height="${height - 1.6}" fill="#fffefb" stroke="#ecdace" stroke-width="1.6"/>
      <rect x="15" y="11" width="36" height="25" rx="12.5" fill="${wash}"/>`,
      { id: 'sample-' + svgUid(), 'font-family': '"Microsoft YaHei", "PingFang SC", sans-serif' });
    const title = caption(label, 61, 29, 16, '#4f3643');
    title.setAttribute('text-anchor', 'start');
    page.append(caption(String(i + 1).padStart(2, '0'), 33, 28, 14, ink), title, ...art);
    const zoom = svgGroup('<path d="M342 27l6 6m-4-11a6 6 0 1 0-12 0 6 6 0 1 0 12 0M335 22h6m-3-3v6" stroke="#9d7479" stroke-width="1.8" fill="none" stroke-linecap="round"/>',
      { class: 'study-zoom', display: 'none' });
    // 裁剪外的角色几何仍会计入 SVG 组的包围框，用实卡大小确定触控与焦点范围。
    const hit = svgGroup(`<rect width="${cardWidth}" height="${height}" rx="21" fill="transparent"/>`,
      { role: 'button', tabindex: 0, 'aria-label': '放大' + label, 'data-study-card': i + 1, 'data-page': page.id });
    tile.append(page, zoom, hit);
    svg.append(tile);
  });
  return { svg, width: cardWidth, height };
}
