/** 独立验收目录。入口与缩略图集中登记，图像始终使用本次构建的角色、宠物和商品。 */
import type { Content } from '../../../src/core/content';
import type { Look, PetKind } from '../../../src/core/types';
import { renderBustSVG, renderCharacterSVG, type CharacterRenderOptions } from '../../../src/renderers/actor/character';
import { renderPetSVG } from '../../../src/renderers/actor/pets';
import { renderItemIconSVG } from '../../../src/renderers/inventory/items';
import { h, svgNode } from '../../../src/ui/dom';
import { seatStudies, studyLooks, studyShoes, studyTitles } from './studyLooks';
import './labHome.css';

const groups = [
  { title: '动作与步态', entries: [
    ['sandbox', '人物行走', '点地移动 · 绕障 · 跟随', 'mint'],
    ['motion', '人物四向', '走跑跳 · 逐帧观察', 'sky'],
    ['compare', '男女动作对照', '同款穿搭 · 双速回放', 'rose'],
    ['pets', '宠物步态', '四种宠物 · 陆地与水面', 'honey'],
    ['capture', '60 号采集', '定帧 · 录像 · 导出', 'lilac'],
  ] },
  { title: '造型与服饰', entries: [
    ['outfits', studyTitles.outfits, '正面与侧面 · 叠穿', 'rose'],
    ['faces', studyTitles.faces, '眼神 · 表情 · 发型', 'honey'],
    ['shoes', studyTitles.shoes, '鞋面 · 鞋底 · 帮高', 'mint'],
    ['icons', studyTitles.icons, '商品缩略图与上身效果', 'lilac'],
    ['seated', studyTitles.seated, '裤脚收口 · 靴筒遮挡', 'sky'],
  ] },
] as const;

type Page = (typeof groups)[number]['entries'][number][0];

export function labRoute(query: URLSearchParams): Page | 'home' {
  const mode = query.get('mode');
  for (const group of groups) for (const [id] of group.entries) if (id === mode) return id;
  return query.get('motionLab') === '1' ? 'sandbox' : 'home';
}

export const motionBoy = studyLooks[2].look;

function preview(id: Page, content: Content) {
  const human = (look: Look, opts?: CharacterRenderOptions) =>
    svgNode(renderCharacterSVG(look, content, { still: true, ...opts }));
  const pet = (kind: PetKind) => svgNode(renderPetSVG(kind, content.petDef(kind)!, { happy: true }));
  const item = (key: string) => svgNode(renderItemIconSVG(content.items.get(key)!, 96));
  const girl = studyLooks[1].look;
  switch (id) {
    case 'sandbox': return [human(motionBoy, { pose: 'wave' }), pet('dog')];
    case 'motion': return [human(girl, { facing: 'right' }), human(girl), human(girl, { facing: 'up' })];
    case 'compare': return [human(girl, { pose: 'jump' }), human(motionBoy, { pose: 'jump' })];
    case 'pets': return [pet('cat'), pet('duck')];
    case 'capture': return human(studyLooks[5].look, { pose: 'wave' });
    case 'outfits': return human(studyLooks[0].look);
    case 'faces': return svgNode(renderBustSVG(studyLooks[3].look, content, { expression: 'wink' }));
    case 'shoes': return [item(studyShoes.basket.id), item(studyShoes.rain.id)];
    case 'icons': return [item(motionBoy.outfit.top), item(girl.outfit.bottom), item(girl.outfit.outerwear), item(studyShoes.canvas.id)];
    case 'seated': return human(seatStudies[2].look, { facing: 'right', pose: 'sit' });
  }
}

export function mountLabHome(app: HTMLElement, content: Content) {
  const header = h('header', null,
    h('div', null, h('p', { class: 'lab-brand' }, '星语小镇'), h('h1', null, '验收实验室')),
    h('span', { class: 'lab-note' }, '独立预览，不写入游戏存档'));
  const sections = groups.map(group => h('section', null,
    h('h2', null, group.title),
    h('nav', { 'aria-label': group.title }, group.entries.map(([id, name, detail, color]) =>
      h('a', {
        href: '?mode=' + id + (id === 'capture' ? '&menu=1' : ''),
        dataset: { labLink: id, color }, 'aria-label': name,
      },
      h('div', { class: 'lab-thumbnail', 'aria-hidden': 'true' }, preview(id, content)),
      h('strong', null, name), h('small', null, detail))))));
  app.replaceChildren(h('main', { class: 'lab-home' }, header, sections));
}

/** 沿用已有两页签的导航栏，切换沙盒 / 采集时不会增加悬浮按钮。 */
export function mountLabMenu(app: HTMLElement) {
  const tabs = app.querySelector('.lab-tabs')!;
  tabs.classList.add('with-directory');
  tabs.prepend(h('a', { class: 'lab-return', href: './' }, '返回目录'));
}
