/**
 * Lab 视觉样板验收页（仅 /lab/?mode=samples 挂载；正式游戏与现有 Lab 入口均不引用）。
 * - ① 裤装衔接与裤筒已验收转正为正式默认实现（ActorGaitRig 零开关直接生效）。
 * - ③ 侧视挥手 F1、④ 发型与站姿持续挥手均已验收接入正式默认；② 坐姿按用户验收结论保留原版。
 * - 全部复用 renderCharacterSVG / ActorGaitRig / pantArt / limbs 公共底层，无单品 SKU id 特判分支。
 */
import type { Content } from '../../../core/content';
import type { BodyType, FacingDir, Look, Outfit } from '../../../core/types';
import { renderCharacterSVG } from '../../../renderers/actor/character';
import { ActorGaitRig, pxPerUnitOf, type ActorGaitRigOptions } from '../../scene/actor/actorGaitRig';
import { human, resolvedHumanSpec, type ActorGaitState } from '../../../core/scene/movement/actorMotion';
import { DEFAULT_HUMAN_RUN_SCALE, runScaleOf } from '../../../core/scene/movement/biomechanics';
import { HUMAN_GAIT3D_SPECS } from '../../../core/scene/movement/humanGait3d';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../core/scene/navigation/spatialAnchors';
import { gaitViewOf, type GaitKind } from '../../../core/scene/movement/gait';
import { DEFAULT_OUTFIT } from '../../../core/save/default';
import { downloadBlob, svgNode } from '../../dom';
import { scopeIds, svgUid } from '../../../renderers/uid';

export interface SamplesStudyData {
  readonly motionLooks: readonly { id: string; label: string; outfit: Partial<Outfit> }[];
  readonly seatStudies: readonly { label: string; look: Look; facing: FacingDir; backpack?: boolean }[];
}

type Topic = 'wide' | 'seated' | 'wave' | 'task3';
const SVG_NS = 'http://www.w3.org/2000/svg';
const DIR_LABEL: Record<FacingDir, string> = { down: '正面', up: '背面', left: '向左', right: '向右' };

interface ExportCell { svg: SVGElement; crop: readonly [number, number, number, number]; }
interface ExportRow { label: string; color: string; cells: ExportCell[]; }

interface LiveActor {
  svg: SVGElement;
  draw: (t: number) => void;
  cycleMs: number;
}

function makeWideActor(content: Content, look: Look, facing: FacingDir, gait: GaitKind, rigOpts?: ActorGaitRigOptions): LiveActor {
  const side = gaitViewOf(facing) === 'side';
  const cls = side ? 'dir-side dir-side-' + facing : 'dir-' + facing;
  const svg = svgNode(renderCharacterSVG(look, content, { facing, pose: 'stand', still: true, className: cls }), { viewBox: '22 0 276 432' });
  const rig = new ActorGaitRig(svg, rigOpts ?? {});
  const factor = gait === 'run' ? runScaleOf(DEFAULT_HUMAN_RUN_SCALE, side ? 1 : 0, side ? 0 : 1) : 1;
  const spec = gait === 'skip' ? HUMAN_GAIT3D_SPECS.skip : resolvedHumanSpec(gait, 1 / pxPerUnitOf(svg), factor);
  const profile = human(gait, spec);
  const cycleMs = 1000 * profile.distance / (gait === 'run' ? ACTOR_JOG_SPEED * factor : ACTOR_WALK_SPEED);
  const state: ActorGaitState = { kind: gait, facing, spec, profile, phase: 0, blend: 1 };
  return {
    svg,
    cycleMs,
    draw(t: number) {
      state.phase = ((t % 1) + 1) % 1;
      state.blend = 1;
      rig.apply(state, facing);
    },
  };
}

function makeWaveActor(
  content: Content,
  look: Look,
  facing: FacingDir,
  sampleSide: boolean,
  waveOpts?: { readonly target?: readonly [number, number, number]; readonly wrist?: number },
): LiveActor {
  const isSide = facing === 'left' || facing === 'right';
  const useSample = sampleSide && isSide;
  const cls = facing === 'up' ? 'dir-up' : facing === 'down' ? 'dir-down' : facing === 'right' ? 'dir-side dir-side-right' : 'dir-side dir-side-left';
  const svg = svgNode(renderCharacterSVG(look, content, { facing, pose: useSample ? 'stand' : 'wave', still: true, className: cls }), { viewBox: '22 0 276 432' });
  const rig = new ActorGaitRig(svg, useSample ? { sideWave: waveOpts ?? { target: [-14, -26, 58], wrist: 32 } } : {});
  const spec = resolvedHumanSpec('walk', 1, 1);
  const state: ActorGaitState = { kind: 'walk', facing, spec, profile: human('walk', spec), phase: 0, blend: 0 };
  return {
    svg,
    cycleMs: 1000,
    draw(timeMs: number) {
      state.blend = 0;
      state.phase = 0;
      state.gesture = useSample ? 'wave' : undefined;
      rig.apply(state, facing, timeMs);
    },
  };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, style = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (style) node.style.cssText = style;
  if (text) node.textContent = text;
  return node;
}

function linkButton(label: string, href: string, active = false): HTMLAnchorElement {
  const a = el('a', [
    'display:inline-flex', 'align-items:center', 'justify-content:center', 'min-height:44px', 'padding:8px 14px',
    'border-radius:12px', 'border:1.5px solid #99659b', 'text-decoration:none', 'font-weight:700', 'font-size:14px',
    active ? 'background:#8b4a6f;color:#fff' : 'background:#fff;color:#563556',
  ].join(';'), label);
  a.href = href;
  return a;
}

function plainButton(label: string, onClick: () => void, primary = false): HTMLButtonElement {
  const b = el('button', [
    'min-height:44px', 'padding:8px 14px', 'border-radius:12px', 'border:1.5px solid #99659b',
    'font:700 14px system-ui', 'cursor:pointer', primary ? 'background:#8b4a6f;color:#fff' : 'background:#fff;color:#563556',
  ].join(';'), label);
  b.type = 'button';
  b.onclick = onClick;
  return b;
}

/**
 * 挂载 SVG 格子：live=true 时直接挂载传入的原始 svg（后续 rig.apply 直接更新屏幕可见节点）；
 * live=false 时克隆静态快照挂载。不挂 dir-view 类，避免 scenes.css 舞台绝对定位。
 */
function cloneWithFreshIds(svg: SVGElement): SVGElement {
  const xml = scopeIds(new XMLSerializer().serializeToString(svg), svgUid());
  const tmp = document.createElement('div');
  tmp.innerHTML = xml;
  return tmp.querySelector('svg') as SVGElement;
}

function mountSvgCell(
  parent: HTMLElement,
  svg: SVGElement,
  crop: readonly [number, number, number, number],
  w: number,
  h: number,
  borderColor = '#ecd9ce',
  live = false,
): SVGElement {
  const holder = el('div', `position:relative;width:${w}px;height:${h}px;overflow:hidden;background:#fff;border:1.5px solid ${borderColor};border-radius:12px;flex:none`);
  const node = live ? svg : cloneWithFreshIds(svg);
  node.setAttribute('viewBox', crop.join(' '));
  node.setAttribute('style', `position:absolute;left:0;top:0;width:${w}px;height:${h}px;display:block;background:#fff`);
  node.removeAttribute('width');
  node.removeAttribute('height');
  holder.appendChild(node);
  parent.appendChild(holder);
  return node;
}

async function exportRowsPng(
  title: string,
  gridCols: number,
  cellW: number,
  cellH: number,
  rows: readonly ExportRow[],
  filename: string,
): Promise<void> {
  const labelW = 210, pad = 16, titleH = 48, rowLabelH = 28, gap = 8;
  const width = labelW + gridCols * (cellW + gap) + pad;
  const height = titleH + rows.length * (rowLabelH + cellH + gap) + pad;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rects: string[] = [];
  const texts: string[] = [];
  const svgs: string[] = [];
  rects.push(`<rect width="100%" height="100%" fill="#fff8ed"/>`);
  texts.push(`<text x="${pad}" y="31" font-family="system-ui,sans-serif" font-size="20" font-weight="700" fill="#5a3546">${esc(title)}</text>`);
  rows.forEach((row, r) => {
    const baseY = titleH + r * (rowLabelH + cellH + gap);
    texts.push(`<text x="${pad}" y="${baseY + 20}" font-family="system-ui,sans-serif" font-size="15" font-weight="700" fill="${row.color}">${esc(row.label)}</text>`);
    row.cells.forEach(({ svg, crop }, c) => {
      if (c >= gridCols) return;
      const clone = cloneWithFreshIds(svg);
      const x = labelW + c * (cellW + gap);
      const y = baseY + rowLabelH;
      clone.setAttribute('viewBox', crop.join(' '));
      clone.setAttribute('x', String(x));
      clone.setAttribute('y', String(y));
      clone.setAttribute('width', String(cellW));
      clone.setAttribute('height', String(cellH));
      clone.setAttribute('style', 'background:#ffffff');
      clone.removeAttribute('class');
      rects.push(`<rect x="${x}" y="${y}" width="${cellW}" height="${cellH}" fill="#fff" stroke="#ecd9ce" rx="8"/>`);
      svgs.push(new XMLSerializer().serializeToString(clone));
    });
  });
  const markup = `<svg xmlns="${SVG_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${rects.join('')}${texts.join('')}${svgs.join('')}</svg>`;
  const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const im = new Image();
    im.src = url;
    await im.decode();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff8ed';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(im, 0, 0);
    const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!png) throw new Error('PNG 编码失败');
    downloadBlob(filename, png);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function mountSamplesPage(app: HTMLElement, content: Content, data: SamplesStudyData): void {
  const params = new URLSearchParams(window.location.search);
  const topicParam = params.get('topic');
  const topic: Topic = topicParam === 'seated' || topicParam === 'wave' || topicParam === 'task3' ? topicParam : 'wide';

  const panel = el('section', [
    'min-height:100vh', 'background:#fff8ed', 'color:#563556', 'padding:14px 18px 60px', 'font:14px system-ui', 'box-sizing:border-box',
  ].join(';'));
  panel.dataset.samples = '1';
  app.replaceChildren(panel);

  const head = el('div', 'display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:8px');
  head.appendChild(linkButton('← 返回 /lab/ 目录', './'));
  head.appendChild(el('h1', 'margin:0 8px;font-size:20px;color:#5a3546', 'Lab 视觉样板验收'));
  panel.appendChild(head);

  const tabs = el('div', 'display:flex;flex-wrap:wrap;gap:10px;margin:10px 0 12px');
  tabs.append(
    linkButton('① 裤装衔接与裤筒（已转正）', `./?mode=samples&topic=wide`, topic === 'wide'),
    linkButton('② 坐姿裤靴样板', `./?mode=samples&topic=seated`, topic === 'seated'),
    linkButton('③ 站姿挥手侧视样板', `./?mode=samples&topic=wave`, topic === 'wave'),
    linkButton('④ 发型/挥手 修前修后样板（任务3）', `./?mode=samples&topic=task3`, topic === 'task3'),
  );
  panel.appendChild(tabs);

  if (topic !== 'wide') {
    const note = el('div', 'margin:0 0 12px;padding:10px 14px;border-radius:12px;background:#fdf0f4;border:1px solid #f1c6d6;font-size:13px;line-height:1.6');
    note.textContent = topic === 'wave'
      ? '说明：③ 侧视站姿挥手（F1）已验收并接入正式游戏默认实现，下方「改前 / 改后」现均为当前正式默认效果（接入前的改前基线可查看此前导出的对比 PNG）。'
      : '说明：本页为可选样板对比——「改前」调用正式默认参数（含已转正的 ① 裤装衔接与露鞋默认），「改后」仅在本 Lab 页面向公共层传入可选几何参数，正式游戏路径未启用。可先看实时播放/慢放，再看下方改前/改后逐相位矩阵，并点「导出对比图 PNG」保存。';
    panel.appendChild(note);
  }

  const stopFns: (() => void)[] = [];
  let raf = 0;
  window.addEventListener('pagehide', () => { cancelAnimationFrame(raf); stopFns.forEach(f => f()); }, { once: true });

  // ───────────────────────── Topic ① 长裤正背裤筒 ─────────────────────────
  function mountWideTopic(): void {
    const gaitParam = params.get('gait');
    const gait: GaitKind = gaitParam === 'run' || gaitParam === 'skip' ? gaitParam : 'walk';
    const bodyParam = params.get('body');
    const bodyFilter: 'both' | BodyType = bodyParam === 'girl' || bodyParam === 'boy' ? bodyParam : 'both';
    const lookFilter = params.get('look') || 'core';
    const allDirs = params.get('dirs') === 'all';
    const full32 = params.get('phases') === '32';
    let visibleShoe = params.has('visibleShoe') ? Number(params.get('visibleShoe')) : 10.5;
    let minT = params.has('minT') ? Number(params.get('minT')) : 0.5;
    let maxT = params.has('maxT') ? Number(params.get('maxT')) : 1.1;
    let legZoom = params.get('zoom') !== 'full';
    let playing = true;
    let rate = Number(params.get('rate')) === 1 ? 1 : 0.25;
    let livePhase = 0;

    const selfQuery = (over: Record<string, string> = {}) => {
      const q: Record<string, string> = { mode: 'samples', topic: 'wide', gait, body: bodyFilter, visibleShoe: String(visibleShoe), minT: String(minT), maxT: String(maxT), rate: String(rate), zoom: legZoom ? 'leg' : 'full' };
      if (lookFilter !== 'core') q.look = lookFilter;
      if (allDirs) q.dirs = 'all';
      if (full32) q.phases = '32';
      Object.assign(q, over);
      return './?' + new URLSearchParams(q).toString();
    };
    const syncUrl = () => history.replaceState(null, '', selfQuery());

    panel.appendChild(el('div', 'margin:0 0 10px;padding:10px 14px;background:#eef8f0;border:1px solid #a9dfc0;border-radius:12px;line-height:1.6;font-size:13px',
      '① 裤装三项修整已验收转正为公共底层默认实现（不传任何开关，ActorGaitRig 默认直接生效）：A. 长裤防吞鞋安全收口（DEFAULT_LONG_PANT_HEM_FIT）；B. 正/背面折膝侧缝与格纹纵线法向对齐（isThighFolded）；C. 正/背面所有长裤、短裤、背带裤下腹腰臀片外/内缘实时对齐活动裤腿（frontHipGeometry + 塞靴抬踝保持大腿宽）。下方直接展示当前正式默认效果，滑块可实时微调露鞋参数。'));

    const bar = el('div', 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px');
    const playBtn = plainButton('暂停实时播放', () => { playing = !playing; playBtn.textContent = playing ? '暂停实时播放' : '继续播放'; }, true);
    const rateBtn = plainButton(`速度：${rate}×（切 1×/0.25×）`, () => { rate = rate === 1 ? 0.25 : 1; rateBtn.textContent = `速度：${rate}×（切 1×/0.25×）`; syncUrl(); });
    bar.append(playBtn, rateBtn, el('span', 'margin-left:6px;font-weight:700', '步态：'));
    for (const g of [['walk', '走路'], ['run', '跑步'], ['skip', '蹦跳']] as const) bar.appendChild(linkButton(g[1], selfQuery({ gait: g[0] }), g[0] === gait));
    bar.appendChild(el('span', 'margin-left:6px;font-weight:700', '身形：'));
    bar.appendChild(linkButton('男女', selfQuery({ body: 'both' }), bodyFilter === 'both'));
    bar.appendChild(linkButton('女', selfQuery({ body: 'girl' }), bodyFilter === 'girl'));
    bar.appendChild(linkButton('男', selfQuery({ body: 'boy' }), bodyFilter === 'boy'));
    bar.appendChild(linkButton(legZoom ? '看全身' : '看裤腿特写', selfQuery({ zoom: legZoom ? 'full' : 'leg' }), legZoom));
    bar.appendChild(linkButton(allDirs ? '隐藏侧视对照' : '加侧视对照', selfQuery({ dirs: allDirs ? 'downup' : 'all' }), allDirs));
    bar.appendChild(linkButton(full32 ? '8 个关键相位' : '32 全相位', selfQuery({ phases: full32 ? '8' : '32' }), full32));
    panel.appendChild(bar);

    const sliders = el('div', 'display:flex;flex-wrap:wrap;gap:16px;align-items:center;padding:10px 12px;margin-bottom:12px;background:#fff;border:1px solid #ecd9ce;border-radius:12px');
    sliders.appendChild(el('span', 'font-weight:700', '防吞鞋参数微调（默认 10.5 / 0.5 / 1.1）：'));
    let renderMatrix: () => void = () => {};
    let rebuildLiveAll: () => void = () => {};
    const mkSlider = (label: string, min: number, max: number, step: number, value: number, onInput: (v: number) => void) => {
      const wrap = el('label', 'display:inline-flex;align-items:center;gap:8px;font-weight:700');
      const input = el('input'); input.type = 'range'; input.min = String(min); input.max = String(max); input.step = String(step); input.value = String(value); input.style.cssText = 'width:140px';
      const val = el('span', 'min-width:42px;color:#8b4a6f', value.toFixed(1));
      input.oninput = () => { const v = Number(input.value); val.textContent = v.toFixed(1); onInput(v); };
      wrap.append(label, input, val);
      sliders.appendChild(wrap);
    };
    mkSlider('裤脚下方露出的鞋高(u)', 7, 15, 0.5, visibleShoe, v => { visibleShoe = v; rebuildLiveAll(); renderMatrix(); syncUrl(); });
    mkSlider('安全 minT（低于不改）', 0.3, 0.85, 0.02, minT, v => { minT = v; rebuildLiveAll(); renderMatrix(); syncUrl(); });
    mkSlider('安全 maxT（高于不改）', 0.9, 1.5, 0.02, maxT, v => { maxT = v; rebuildLiveAll(); renderMatrix(); syncUrl(); });
    panel.appendChild(sliders);

    const baseWide = data.motionLooks.find(l => l.id === 'wide')!.outfit;
    const allLooks = [
      { id: 'cargo_canvas', label: '直筒工装 · 帆布鞋（图1）', outfit: { ...baseWide, top: 'top_none', bottom: 'bottom_straight_cargo_p03', shoes: 'shoes_high_canvas_p06', outerwear: 'outerwear_none' } },
      ...data.motionLooks.filter(l => l.id === 'wide' || l.id === 'ankle' || l.id === 'rain'),
      { id: 'jeans', label: '直筒牛仔 · 跑鞋', outfit: { ...baseWide, bottom: 'bottom_jeans_straight_p03' } },
      { id: 'chinos', label: '休闲长裤 · 玛丽珍', outfit: { ...baseWide, top: 'top_plain_star_p05', bottom: 'bottom_chinos_p03', shoes: 'shoes_mary_jane' } },
      ...data.motionLooks.filter(l => l.id === 'canvas' || l.id === 'basket'),
      { id: 'bermuda', label: '直筒4分裤 · 跑鞋', outfit: { ...baseWide, top: 'top_plain_star_p05', bottom: 'bottom_bermuda_straight', shoes: 'shoes_low_runner_p04' } },
      { id: 'overalls', label: '牛仔背带裤 · 跑鞋', outfit: { ...baseWide, dress: 'dress_overalls_denim_p03', top: 'top_none', bottom: 'bottom_none', shoes: 'shoes_low_runner_p04' } },
    ];
    const defaultIds = new Set(['cargo_canvas', 'wide', 'rain', 'canvas']);
    const shownLooks = lookFilter === 'all'
      ? allLooks
      : lookFilter === 'core'
        ? allLooks.filter(l => defaultIds.has(l.id))
        : allLooks.filter(l => l.id === lookFilter);

    const lookChips = el('div', 'display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;align-items:center');
    lookChips.appendChild(el('span', 'font-weight:700', '裤型：'));
    lookChips.appendChild(linkButton('重点 4 组', selfQuery({ look: 'core' }), lookFilter === 'core'));
    lookChips.appendChild(linkButton(`全部 ${allLooks.length} 组`, selfQuery({ look: 'all' }), lookFilter === 'all'));
    allLooks.forEach(l => lookChips.appendChild(linkButton(l.label, selfQuery({ look: l.id }), lookFilter === l.id)));
    panel.appendChild(lookChips);

    const liveBox = el('div', 'margin-bottom:18px');
    const exportBtnRow = el('div', 'margin:8px 0 12px;display:flex;gap:10px;align-items:center');
    const matrixBox = el('div');
    panel.append(liveBox, exportBtnRow, matrixBox);

    const liveFacings: readonly FacingDir[] = allDirs ? ['down', 'up', 'right', 'left'] : ['down', 'up'];
    let liveGroups: { actors: LiveActor[]; cycleMs: number }[] = [];

    const liveCrop: [number, number, number, number] = legZoom ? [104, 260, 112, 162] : [22, 0, 276, 432];
    const liveCellW = legZoom ? 140 : 142, liveCellH = legZoom ? 190 : 192;
    const isDefaultHem = () => visibleShoe === 10.5 && minT === 0.5 && maxT === 1.1;
    rebuildLiveAll = () => {
      liveBox.replaceChildren();
      liveGroups = [];
      const rigOpts: ActorGaitRigOptions | undefined = isDefaultHem() ? undefined : { longPantHem: { visibleShoe, minT, maxT } };
      const bodies: BodyType[] = bodyFilter === 'both' ? ['girl', 'boy'] : [bodyFilter];
      for (const ml of shownLooks) {
        for (const body of bodies) {
          const look: Look = { appearance: { skin: 'peach', eyes: 'brown', bodyType: body }, outfit: { ...DEFAULT_OUTFIT, ...ml.outfit, hairStyle: body === 'girl' ? 'hair_low_twin' : 'hair_fluffy' } };
          const actors = liveFacings.map(f => makeWideActor(content, look, f, gait, rigOpts));
          liveGroups.push({ actors, cycleMs: actors[0].cycleMs });
          const block = el('div', 'margin-bottom:12px;padding:10px;background:#fff;border:1px solid #ecd9ce;border-radius:14px');
          block.appendChild(el('h2', 'margin:2px 0 8px;font-size:16px', `实时预览（正式默认）：${ml.label} · ${body === 'girl' ? '女孩' : '男孩'} · ${gait === 'walk' ? '走路' : gait === 'run' ? '跑步' : '蹦跳'}${legZoom ? '（裤腿特写）' : '（全身）'}`));
          const rowWrap = el('div', 'display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:6px');
          rowWrap.appendChild(el('div', 'width:68px;font-weight:700;color:#1b7a43', isDefaultHem() ? '正式默认' : '调参预览'));
          actors.forEach((m, i) => {
            const box = el('div');
            box.appendChild(el('div', 'text-align:center;font-size:12px;margin-bottom:2px', DIR_LABEL[liveFacings[i]]));
            mountSvgCell(box, m.svg, liveCrop, liveCellW, liveCellH, '#a9dfc0', true);
            rowWrap.appendChild(box);
          });
          block.appendChild(rowWrap);
          liveBox.appendChild(block);
        }
      }
      liveGroups.forEach(g => { g.actors.forEach(m => m.draw(livePhase)); });
    };

    let exportGridCols = 8, exportCellW = 152, exportCellH = 200;
    let exportRows: ExportRow[] = [];
    renderMatrix = () => {
      matrixBox.replaceChildren();
      exportRows = [];
      const rigOpts: ActorGaitRigOptions | undefined = isDefaultHem() ? undefined : { longPantHem: { visibleShoe, minT, maxT } };
      const phases = full32 ? Array.from({ length: 32 }, (_, i) => i / 32) : [0, 0.06, 0.125, 0.19, 0.25, 0.5, 0.56, 0.625];
      const matrixDirs: readonly FacingDir[] = allDirs ? ['down', 'up', 'right', 'left'] : ['down', 'up'];
      const matrixBodies: BodyType[] = bodyFilter === 'both' ? ['girl', 'boy'] : [bodyFilter];
      const cellW = legZoom ? (full32 ? 112 : 146) : (full32 ? 118 : 152);
      const cellH = legZoom ? (full32 ? 152 : 198) : (full32 ? 160 : 200);
      for (const ml of shownLooks) {
        for (const body of matrixBodies) {
          for (const dir of matrixDirs) {
            const look: Look = { appearance: { skin: 'peach', eyes: 'brown', bodyType: body }, outfit: { ...DEFAULT_OUTFIT, ...ml.outfit, hairStyle: body === 'girl' ? 'hair_low_twin' : 'hair_fluffy' } };
            const actors = phases.map(() => makeWideActor(content, look, dir, gait, rigOpts));
            const cells: ExportCell[] = actors.map(m => ({ svg: m.svg, crop: liveCrop }));
            actors.forEach((m, i) => m.draw(phases[i]));
            const title = el('h3', 'margin:12px 0 6px;font-size:15px', `${ml.label} · ${body === 'girl' ? '女孩' : '男孩'} · ${DIR_LABEL[dir]} · ${gait}${legZoom ? '（裤腿特写）' : '（全身）'}`);
            const grid = el('div', `display:grid;grid-template-columns:76px repeat(${phases.length}, ${cellW}px);gap:4px;align-items:center`);
            grid.innerHTML = `<div></div>` + phases.map(p => `<div style="text-align:center;font-weight:700;font-size:11px">${p.toFixed(3)}</div>`).join('');
            grid.appendChild(el('div', 'font-weight:700;color:#1b7a43', isDefaultHem() ? '正式默认' : '调参预览'));
            cells.forEach(({ svg }) => mountSvgCell(grid, svg, liveCrop, cellW, cellH, '#a9dfc0', true));
            matrixBox.append(title, grid);
            const baseLabel = `${ml.label}·${body === 'girl' ? '女' : '男'}·${DIR_LABEL[dir]}`;
            exportRows.push({ label: `${baseLabel} 正式默认`, color: '#1b7a43', cells });
          }
        }
      }
      exportGridCols = phases.length; exportCellW = cellW; exportCellH = cellH;
    };

    exportBtnRow.appendChild(plainButton('导出当前逐相位图 PNG', () => {
      void exportRowsPng(`裤装正式默认逐相位 · ${gait} · 露鞋 ${visibleShoe}u`, exportGridCols, exportCellW, exportCellH, exportRows, `sample-wide-${gait}-vis${visibleShoe}.png`);
    }, true));

    let last = performance.now();
    let msAcc = 0;
    const tick = (now: number) => {
      const dt = Math.min(64, now - last); last = now;
      if (playing) {
        msAcc += dt * rate;
        for (const g of liveGroups) {
          livePhase = (msAcc % g.cycleMs) / g.cycleMs;
          g.actors.forEach(m => m.draw(livePhase));
        }
      }
      raf = requestAnimationFrame(tick);
    };
    rebuildLiveAll();
    renderMatrix();
    raf = requestAnimationFrame(tick);
    stopFns.push(() => cancelAnimationFrame(raf));
  }

  // ───────────────────────── Topic ② 坐姿裤靴 ─────────────────────────
  function mountSeatedTopic(): void {
    const info = el('div', 'margin:0 0 14px;padding:12px 14px;border-radius:12px;background:#eaf7ef;border:1px solid #a9dfc0;font-size:14px;line-height:1.6;font-weight:700;color:#1b7a43',
      '坐姿裤靴已按你的验收决定保留原版（改前）效果，未做任何改动。以下全部为正式默认渲染原样展示。');
    panel.appendChild(info);
    const gridRoot = el('div');
    panel.appendChild(gridRoot);
    data.seatStudies.forEach((st, idx) => {
      const card = el('div', 'margin-bottom:14px;padding:12px;background:#fff;border:1px solid #ecd9ce;border-radius:14px');
      card.dataset.seatCard = String(idx + 1);
      card.appendChild(el('div', 'font-weight:700;font-size:16px;margin-bottom:8px', `${String(idx + 1).padStart(2, '0')} ${st.label}（${DIR_LABEL[st.facing]}）`));
      const optsBase = {
        pose: 'sit' as const, still: true, shadow: false, facing: st.facing,
        ...(st.backpack ? { equippedBags: { backBag: { instanceId: 'sample', defId: 'carry.backpack.basic' as const, skinId: 'bag_unicorn_backpack' } } } : {}),
      };
      const svg = svgNode(renderCharacterSVG(st.look, content, optsBase), { viewBox: '0 0 320 400' });
      const left = st.facing === 'left' ? 68 : st.facing === 'right' ? 124 : 96;
      const row = el('div', 'display:flex;flex-wrap:wrap;gap:14px;align-items:center');
      const a = el('div'), b = el('div');
      b.appendChild(el('div', 'font-size:12px;margin-bottom:2px;color:#785968', '裤靴局部特写'));
      mountSvgCell(a, svg, [22, 18, 276, 368], 180, 240, '#a9dfc0');
      mountSvgCell(b, svg, [left, 258, 128, 122], 268, 246, '#a9dfc0');
      row.append(a, b);
      card.appendChild(row);
      gridRoot.appendChild(card);
    });
  }

  // ───────────────────────── Topic ③ 站姿挥手侧视 ─────────────────────────
  function mountWaveTopic(): void {
    const body: BodyType = params.get('body') === 'boy' ? 'boy' : 'girl';
    const hair = params.get('hair') || 'hair_bob';
    const presets: Record<string, { label: string; target: readonly [number, number, number]; wrist: number }> = {
      f1: { label: '推荐 F1 [−14,−26,58] 腕32', target: [-14, -26, 58], wrist: 32 },
      f0: { label: 'F0 [−16,−22,56] 腕36（稍低）', target: [-16, -22, 56], wrist: 36 },
      f2: { label: 'F2 [−16,−28,57] 腕34（略高）', target: [-16, -28, 57], wrist: 34 },
      orig: { label: '原 target 参考', target: [24, -50, 28], wrist: 0 },
    };
    const pk = presets[params.get('p') || 'f1'] ? (params.get('p') || 'f1') : 'f1';
    const preset = presets[pk];
    const waveOpts = pk === 'orig' ? { target: preset.target } : { target: preset.target, wrist: preset.wrist };
    let playing = params.get('play') !== '0';
    let rate = Number(params.get('rate')) === 1 ? 1 : 0.25;
    let timeMs = params.has('t') ? Number(params.get('t')) : 300;

    const selfHref = (over: Record<string, string> = {}) => {
      const q = new URLSearchParams({ mode: 'samples', topic: 'wave', body, hair, p: pk });
      for (const [k, v] of Object.entries(over)) q.set(k, v);
      return './?' + q.toString();
    };

    const bar = el('div', 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px');
    const playBtn = plainButton(playing ? '暂停挥手' : '继续挥手', () => { playing = !playing; playBtn.textContent = playing ? '暂停挥手' : '继续挥手'; }, true);
    const rateBtn = plainButton(`速度 ${rate}×（切 1×/0.25×）`, () => { rate = rate === 1 ? 0.25 : 1; rateBtn.textContent = `速度 ${rate}×（切 1×/0.25×）`; });
    bar.append(playBtn, rateBtn);

    bar.appendChild(linkButton('女孩', selfHref({ body: 'girl' }), body === 'girl'));
    bar.appendChild(linkButton('男孩', selfHref({ body: 'boy' }), body === 'boy'));
    bar.appendChild(el('span', 'font-weight:700;margin-left:8px', '发型：'));
    for (const [h, label] of [['hair_bob', '波波头'], ['hair_low_twin', '低双马尾'], ['hair_short_curls', '短卷发']] as const) {
      bar.appendChild(linkButton(label, selfHref({ hair: h }), hair === h));
    }
    bar.appendChild(el('span', 'font-weight:700;margin-left:8px', '样板档位：'));
    for (const key of Object.keys(presets)) bar.appendChild(linkButton(presets[key].label, selfHref({ p: key }), key === pk));

    const timeBar = el('div', 'display:flex;align-items:center;gap:10px;margin-bottom:8px;flex-wrap:wrap');
    const slider = el('input'); slider.type = 'range'; slider.min = '0'; slider.max = '1500'; slider.step = '15'; slider.value = String(timeMs % 1500); slider.style.cssText = 'width:320px';
    const timeLabel = el('span', 'font-weight:700;min-width:110px');
    slider.oninput = () => { playing = false; playBtn.textContent = '继续挥手'; timeMs = Number(slider.value); drawAll(timeMs); };
    timeBar.append(slider, timeLabel, el('span', 'font-size:12px;color:#785968', '注：「改前」正式 wave 手腕偏摆公式含 Math.min(1, time/1500)，播到 1.5s 后正式动作本身就会停住；「改后」侧视样板为无缝持续挥手。'));
    panel.append(timeBar);

    const stage = el('div', 'margin-bottom:14px');
    const exportBar = el('div', 'margin-bottom:10px;display:flex;flex-wrap:wrap;gap:8px');
    panel.append(stage, exportBar);

    const facings: readonly FacingDir[] = ['right', 'left', 'down', 'up'];
    let pairRows: { before: LiveActor[]; after: LiveActor[] } | null = null;

    function drawAll(t: number): void {
      timeLabel.textContent = `t=${Math.round(t)}ms`;
      slider.value = String(Math.round(t) % 1500);
      if (!pairRows) return;
      pairRows.before.forEach(m => m.draw(t));
      pairRows.after.forEach(m => m.draw(t));
    }

    const look: Look = {
      appearance: { skin: 'peach', eyes: 'brown', bodyType: body },
      outfit: {
        ...DEFAULT_OUTFIT, dress: 'dress_none', bag: 'bag_none', crown: 'crown_none',
        top: 'top_hoodie_star_p06', bottom: 'bottom_jeans_straight_p03', outerwear: 'outerwear_cardigan_p08',
        shoes: 'shoes_ankle_boot_p06', socks: 'socks_white', hairStyle: hair,
      },
    };

    const mkBand = (label: string, sampleSide: boolean, border: string, color: string): LiveActor[] => {
      const wrap = el('div', `margin-bottom:12px;padding:10px;border-radius:14px;background:#fff;border:1.5px solid ${border}`);
      wrap.dataset.waveBand = sampleSide ? 'after' : 'before';
      wrap.appendChild(el('div', `font-weight:700;font-size:15px;margin-bottom:8px;color:${color}`, label));
      const row = el('div', 'display:flex;flex-wrap:wrap;gap:12px');
      const actors = facings.map(f => makeWaveActor(content, look, f, sampleSide, waveOpts));
      actors.forEach((m, i) => {
        const col = el('div');
        col.appendChild(el('div', 'text-align:center;font-weight:700;font-size:13px;margin-bottom:4px', `${DIR_LABEL[facings[i]]} (${facings[i]})`));
        mountSvgCell(col, m.svg, [22, 0, 276, 432], 206, 310, border, true);
        row.appendChild(col);
      });
      wrap.appendChild(row);
      stage.appendChild(wrap);
      return actors;
    };
    const beforeA = mkBand('改前（正式 wave：right 举手被头挡住；left 像捂嘴；且 1.5s 后手腕停住）', false, '#f0c5cf', '#b03050');
    const afterA = mkBand('改后（Lab 侧视挥手样板：近侧手在脸颊外方张开挥动；down/up 与改前完全一致）', true, '#a9dfc0', '#1b7a43');
    pairRows = { before: beforeA, after: afterA };
    drawAll(timeMs);

    exportBar.appendChild(plainButton('导出当前时刻四向对比图 PNG', () => {
      const expRows: ExportRow[] = [];
      for (const [label, sample, color] of [['改前（正式 wave）', false, '#b03050'], ['改后（Lab 侧视样板）', true, '#1b7a43']] as const) {
        const cells = facings.map(f => { const m = makeWaveActor(content, look, f, sample, waveOpts); m.draw(timeMs); return { svg: m.svg, crop: [22, 0, 276, 432] as const }; });
        expRows.push({ label, color, cells });
      }
      void exportRowsPng(`站姿挥手 改前/改后 · t=${Math.round(timeMs)}ms`, 4, 214, 318, expRows, `sample-wave-t${Math.round(timeMs)}.png`);
    }, true));
    exportBar.appendChild(plainButton('导出 4 个相位时刻连续对比 PNG', () => {
      const ts = [250, 500, 625, 875];
      const expRows: ExportRow[] = [];
      for (const t of ts) {
        for (const [label, sample, color] of [['改前', false, '#b03050'], ['改后', true, '#1b7a43']] as const) {
          const cells = facings.map(f => { const m = makeWaveActor(content, look, f, sample, waveOpts); m.draw(t); return { svg: m.svg, crop: [22, 0, 276, 432] as const }; });
          expRows.push({ label: `t=${t}ms ${label}`, color, cells });
        }
      }
      void exportRowsPng('站姿挥手 多时刻改前/改后对比', 4, 200, 300, expRows, 'sample-wave-4times.png');
    }));

    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(64, now - last); last = now;
      if (playing) { timeMs += dt * rate; drawAll(timeMs); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    stopFns.push(() => cancelAnimationFrame(raf));
  }

  // ───────────────────────── Topic ④ 任务3（已接入正式：发型与站姿挥手） ─────────────────────────
  function mountTask3Topic(): void {
    let hPhase = params.has('hph') ? Number(params.get('hph')) : 3 / 32;
    let hGroup = params.get('hg') ?? 'all';
    let playing = true;
    let rate = 1;

    const qUrl = (over: Record<string, string>) => './?' + new URLSearchParams({
      mode: 'samples', topic: 'task3', hph: hPhase.toFixed(4), hg: hGroup, ...over,
    }).toString();

    panel.appendChild(el('div', 'margin:0 0 12px;padding:10px 14px;background:#eef8f0;border:1px solid #a9dfc0;border-radius:12px;line-height:1.6;font-size:13px',
      '本页展示的发型修正（侧视结构、帽/猫耳层序、泡泡发芯、4 款背面镜像回同侧）与站姿挥手持续均已验收并接入正式游戏默认路径（renderCharacterSVG / ActorGaitRig 不传任何开关直接生效）。下方全部为当前正式默认效果；接入前的改前画面可查看此前导出的对比 PNG。'));

    const playBar = el('div', 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px');
    const playLabel = el('span', 'font-weight:700;color:#1b7a43', '实时播放中 · 1×');
    playBar.append(
      plainButton('暂停 / 继续', () => { playing = !playing; playLabel.textContent = playing ? (rate === 1 ? '实时播放中 · 1×' : '慢放 0.25×') : '已暂停'; }),
      plainButton('切换 1× / 0.25× 慢放', () => { rate = rate === 1 ? 0.25 : 1; playLabel.textContent = playing ? (rate === 1 ? '实时播放中 · 1×' : '慢放 0.25×') : '已暂停'; }),
      playLabel,
    );
    panel.appendChild(playBar);

    interface TaskActor {
      svg: SVGElement;
      drawPhase: (phase: number) => void;
      drawTime: (ms: number) => void;
    }
    const makeTaskActor = (look: Look, facing: FacingDir, gait: GaitKind, waveGesture: boolean): TaskActor => {
      const side = gaitViewOf(facing) === 'side';
      const cls = side ? 'dir-side dir-side-' + facing : 'dir-' + facing;
      const svg = svgNode(renderCharacterSVG(look, content, {
        facing, pose: 'stand', still: true, className: cls,
        ...(waveGesture ? { gesture: 'wave' } : {}),
      }), { viewBox: '22 0 276 432' });
      const rig = new ActorGaitRig(svg);
      const factor = gait === 'run' ? runScaleOf(DEFAULT_HUMAN_RUN_SCALE, side ? 1 : 0, side ? 0 : 1) : 1;
      const spec = resolvedHumanSpec(gait === 'run' ? 'run' : 'walk', 1 / pxPerUnitOf(svg), factor);
      const profile = human(gait === 'run' ? 'run' : 'walk', spec);
      const state: ActorGaitState = { kind: gait, facing, spec, profile, phase: 0, blend: 1 };
      return {
        svg,
        drawPhase(phase: number) { state.phase = ((phase % 1) + 1) % 1; state.blend = 1; rig.apply(state, facing); },
        drawTime(ms: number) { state.phase = 0; state.blend = 1; rig.apply(state, facing, ms); },
      };
    };

    const baseCommon = { dress: 'dress_none', crown: 'crown_none', hairColor: 'hairc_brown', hairStyle: 'hair_low_twin', bag: 'bag_none', wings: 'wings_none' };

    // ── 矩阵：发型（正式默认四向） ──
    const hairSection = el('section', 'margin-bottom:18px;padding:12px;background:#fff;border:1px solid #ecd9ce;border-radius:14px');
    hairSection.appendChild(el('h2', 'margin:0 0 8px;font-size:18px', '一、发型（正式默认）：侧视特征 / 帽耳顶层 / 泡泡连珠 / 背面同侧'));
    const hairGroups: Record<string, { label: string; ids: readonly string[] }> = {
      g1: { label: '帽/猫耳/双马尾/双丸子', ids: ['hair_boy_cap', 'hair_cat_ears', 'hair_twin', 'hair_buns'] },
      g2: { label: '高马尾/侧马尾/双辫', ids: ['hair_pony', 'hair_side_pony', 'hair_braids'] },
      g3: { label: '新辫与高侧马尾', ids: ['hair_high_side_pony', 'hair_ribbon_braids', 'hair_double_bow_braid'] },
      g4: { label: '短卷/泡泡辫/小辫', ids: ['hair_short_curls', 'hair_boy_curly', 'hair_bubble_pony', 'hair_mini_braid'] },
    };
    const hgBar = el('div', 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px');
    hgBar.appendChild(linkButton('全部', qUrl({ hg: 'all' }), hGroup === 'all'));
    Object.keys(hairGroups).forEach(k => hgBar.appendChild(linkButton(hairGroups[k]!.label, qUrl({ hg: k }), hGroup === k)));
    hairSection.appendChild(hgBar);
    const phBar = el('div', 'display:flex;gap:8px;align-items:center;margin-bottom:10px');
    phBar.appendChild(el('span', 'font-weight:700', '相位：'));
    const phSel = el('select');
    [0.06, 0.09375, 0.15, 0.25, 0.5].forEach(v => { const o = document.createElement('option'); o.value = String(v); o.textContent = `φ=${v.toFixed(3)}`; if (Math.abs(v - hPhase) < 0.01) o.selected = true; phSel.appendChild(o); });
    phSel.onchange = () => { window.location.href = qUrl({ hph: phSel.value }); };
    phBar.appendChild(phSel);
    hairSection.appendChild(phBar);

    const hgWalkCrop: readonly [number, number, number, number] = [62, 42, 196, 180];
    const hairDirs: readonly FacingDir[] = ['down', 'right', 'up', 'left'];
    const selectedHairIds = hGroup === 'all' ? Object.values(hairGroups).flatMap(g => g.ids) : (hairGroups[hGroup]?.ids ?? hairGroups.g1!.ids);
    const hairGrid = el('div', 'overflow-x:auto');
    const grid = el('div', 'display:grid;grid-template-columns:210px repeat(4, 160px);gap:6px;align-items:center;width:max-content');
    grid.appendChild(el('div'));
    ['正面（正式）', '右走（正式）', '背面（正式）', '左走（正式）'].forEach(t => grid.appendChild(el('div', 'text-align:center;font-weight:700;font-size:12px;color:#1b7a43', t)));
    for (const id of selectedHairIds) {
      const item = content.item(id);
      const look: Look = { appearance: { skin: 'peach', eyes: 'brown', bodyType: 'girl' }, outfit: { ...DEFAULT_OUTFIT, ...baseCommon, hairStyle: id, top: 'top_bow_shirt_p19', bottom: 'bottom_wide_leg', shoes: 'shoes_low_runner_p04' } };
      grid.appendChild(el('div', 'font-weight:700;font-size:13px;padding:6px;border-radius:8px;background:#fff3e8', `${item?.zh ?? id}\n${id}`));
      hairDirs.forEach(f => {
        const a = makeTaskActor(look, f, 'walk', false);
        a.drawPhase(hPhase);
        mountSvgCell(grid, a.svg, hgWalkCrop, 156, 156, '#a9dfc0', false);
      });
    }
    hairGrid.appendChild(grid);
    hairSection.appendChild(hairGrid);
    hairSection.appendChild(plainButton('导出当前选中组发型四向 PNG', () => {
      const rows: ExportRow[] = selectedHairIds.map(id => {
        const item = content.item(id);
        const look: Look = { appearance: { skin: 'peach', eyes: 'brown', bodyType: 'girl' }, outfit: { ...DEFAULT_OUTFIT, ...baseCommon, hairStyle: id, top: 'top_bow_shirt_p19', bottom: 'bottom_wide_leg', shoes: 'shoes_low_runner_p04' } };
        const cells = hairDirs.map(f => { const a = makeTaskActor(look, f, 'walk', false); a.drawPhase(hPhase); return { svg: a.svg, crop: hgWalkCrop }; });
        return { label: `${item?.zh ?? id} 正式默认（正/右/背/左）`, color: '#1b7a43', cells };
      });
      void exportRowsPng('发型修正已接入正式 · 四向（正/右/背/左）', 4, 220, 236, rows, 'sample-task3-hair.png');
    }, true));
    panel.appendChild(hairSection);

    // ── 站姿挥手持续（正式默认） ──
    const waveSection = el('section', 'margin-bottom:18px;padding:12px;background:#fff;border:1px solid #ecd9ce;border-radius:14px');
    waveSection.appendChild(el('h2', 'margin:0 0 8px;font-size:18px', '二、站姿挥手持续（正式默认）：1.5s 后手掌按 0.5s 周期持续摆动（正面）'));
    const waveLook: Look = { appearance: { skin: 'peach', eyes: 'brown', bodyType: 'girl' }, outfit: { ...DEFAULT_OUTFIT, ...baseCommon, hairStyle: 'hair_long', top: 'top_hoodie_star_p06', bottom: 'bottom_jeans_straight_p03', shoes: 'shoes_ankle_boot_p06' } };
    const waveCrop: readonly [number, number, number, number] = [118, 30, 190, 200];
    const waveTs = [200, 700, 1650, 2150, 2750, 3400];
    const drawWave: (() => void)[] = [];
    {
      const row = el('div', 'display:flex;gap:8px;align-items:center;margin-bottom:6px');
      row.appendChild(el('div', 'width:64px;font-weight:700;color:#1b7a43', '正式'));
      waveTs.forEach(t => {
        const a = makeTaskActor(waveLook, 'down', 'walk', true);
        const col = el('div');
        const cap = el('div', 'text-align:center;font-size:11px;font-weight:700;color:#555', `t=${t}ms`);
        col.appendChild(cap);
        mountSvgCell(col, a.svg, waveCrop, 140, 176, '#a9dfc0', true);
        row.appendChild(col);
        drawWave.push(() => {
          a.drawTime(t);
          let bestY = Infinity, bestRot = 0;
          for (const g of a.svg.querySelectorAll('g.layer-hand[transform]')) {
            const m = (g.getAttribute('transform') || '').match(/translate\(([-\d.]+) ([-\d.]+)\) rotate\(([-\d.]+)\)/);
            if (m && +m[2] < bestY) { bestY = +m[2]; bestRot = +m[3]; }
          }
          if (Number.isFinite(bestY)) cap.textContent = `t=${t}ms · ${bestRot.toFixed(1)}°`;
        });
      });
      waveSection.appendChild(row);
    }
    waveSection.appendChild(plainButton('导出 6 个时刻（含 1.5s 后）正式效果 PNG', () => {
      const cells = waveTs.map(t => { const a = makeTaskActor(waveLook, 'down', 'walk', true); a.drawTime(t); return { svg: a.svg, crop: waveCrop }; });
      void exportRowsPng('站姿挥手持续已接入正式（列：t=200/700/1650/2150/2750/3400ms）', 6, 180, 226, [{ label: '正式默认持续摆', color: '#1b7a43', cells }], 'sample-task3-wave.png');
    }, true));
    panel.appendChild(waveSection);

    let clock = 0;
    let last = performance.now();
    const drawAll = () => {
      drawWave.forEach(fn => fn());
    };
    drawAll();
    const tick = (now: number) => {
      const dt = Math.min(64, now - last); last = now;
      if (playing) { clock += dt * rate; drawAll(); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    stopFns.push(() => cancelAnimationFrame(raf));
  }

  if (topic === 'wide') mountWideTopic();
  else if (topic === 'seated') mountSeatedTopic();
  else if (topic === 'task3') mountTask3Topic();
  else mountWaveTopic();
}
