import type { Content } from '../../../src/core/content';
import { h, mount, svgNode } from '../../../src/ui/dom';
import { studyBoard } from './studyArt';
import { studyTitles, type StudyMode } from './studyLooks';
import { paintSvg, saveCanvas } from './studyExport';
import './studies.css';

export type { StudyMode } from './studyLooks';

function inspectCard(board: ReturnType<typeof studyBoard>) {
  const close = h('button', { type: 'button', class: 'study-close' }, '关闭');
  const dialog = h('dialog', { class: 'study-detail' }, close) as HTMLDialogElement;
  close.onclick = () => dialog.close();
  dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
  for (const tile of board.svg.querySelectorAll<SVGGElement>('[data-study-card]')) {
    const open = () => {
      const zoom = svgNode(`<svg viewBox="0 0 ${board.width} ${board.height}"><use href="#${tile.dataset.page}"/></svg>`);
      dialog.setAttribute('aria-label', tile.getAttribute('aria-label')!);
      dialog.replaceChildren(zoom, close);
      dialog.showModal();
    };
    tile.addEventListener('click', open);
    tile.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); }
    });
  }
  return dialog;
}

function saveButton(svg: SVGSVGElement, mode: StudyMode) {
  const save = h('button', { type: 'button', class: 'study-save' }, '导出 PNG') as HTMLButtonElement;
  save.onclick = async () => {
    save.disabled = true;
    save.textContent = '导出中…';
    try {
      const canvas = document.createElement('canvas');
      canvas.width = svg.width.baseVal.value;
      canvas.height = svg.height.baseVal.value;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('画布不可用');
      await paintSvg(ctx, new XMLSerializer().serializeToString(svg), 0, 0);
      await saveCanvas(canvas, '星语小镇-' + studyTitles[mode] + '.png');
      save.textContent = '导出 PNG';
    } catch {
      save.textContent = '重试导出';
    } finally {
      save.disabled = false;
    }
  };
  return save;
}

export function mountStudies(app: HTMLElement, content: Content, mode: StudyMode): void {
  const board = studyBoard(content, mode);
  const nav = h('nav', { 'aria-label': '角色对照分类' }, Object.entries(studyTitles).map(([id, label]) =>
    h('a', { href: '?mode=' + id, 'aria-current': id === mode ? 'page' : undefined }, label)));
  const toolbar = h('header', { class: 'study-toolbar' },
    h('a', { href: './', class: 'study-home' }, h('span', { 'aria-hidden': 'true' }, '‹'), '返回目录'),
    nav, saveButton(board.svg, mode));
  document.title = studyTitles[mode] + ' · 星语小镇验收实验室';
  mount(app, h('main', { class: 'study-view' }, toolbar, board.svg, inspectCard(board)));
}
