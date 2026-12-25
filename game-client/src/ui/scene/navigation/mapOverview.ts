/**
 * 全局只读地图总览面板（MapOverview，Doc 38 §3.3）。
 *
 * 严格约束：
 * - 紧邻顶部 HUD 背包图标右边，四张物理地图共用同一组件；
 * - 预览几何直接来源于当前活动地图的 MapOverviewData（同源世界坐标，绝不手画第二套坐标）；
 * - 展示各分区英文+小中文标签、门/出口符号、玩家真实世界坐标红点/箭头（非相机中心）及当前视野淡框；
 * - 100% 只读：点击地图任意位置绝不传送、绝不切镜头、绝不自动寻路、无 Find Me / Go 按钮；
 *   仅允许预览缩放或点读分区英文名称。
 */
import type { FurnitureDef } from '../../../core/types';
import { renderFurnitureSVG } from '../../../renderers/home/furniture';
import type { Game } from '../../../game';
import { bilingual } from '../../education/bilingual';
import { h, mount, svgNode } from '../../dom';
import { openModal, type ModalHandle } from '../../feedback';

export interface MapOverviewZone {
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly color?: string;
}

export interface MapOverviewLandmark {
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly accent?: string;
  readonly symbol?: string;
  readonly furniture?: FurnitureDef;
  readonly kind?: 'building' | 'door' | 'fixture';
}

export interface MapOverviewSnapshot {
  readonly mapId: string;
  readonly titleEn: string;
  readonly titleZh: string;
  readonly worldBounds: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number };
  readonly zones: readonly MapOverviewZone[];
  readonly arrows?: readonly { x: number; y: number; direction: number }[];
  readonly roads?: readonly { points: readonly { x: number; y: number }[]; width: number; closed: boolean }[];
  readonly landmarks?: readonly MapOverviewLandmark[];
  readonly playerPos: { readonly x: number; readonly y: number; readonly facing?: string };
  readonly cameraRect?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
}

export type MapOverviewProvider = () => MapOverviewSnapshot | null;

let activeProvider: MapOverviewProvider | null = null;

/** 活动物理地图挂载时注册同源预览数据提供者；卸载时自动注销 */
export function registerMapOverviewProvider(provider: MapOverviewProvider): () => void {
  activeProvider = provider;
  return () => {
    if (activeProvider === provider) activeProvider = null;
  };
}

export function hasActiveMapOverview(): boolean {
  return activeProvider !== null;
}

function xml(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function symbol(lm: MapOverviewLandmark): string {
  if (lm.furniture) return renderFurnitureSVG(lm.furniture, { accent: lm.accent }).replace('<svg ', '<svg x="0" y="0" ')
    .replace(/width="[^"]+" height="[^"]+"/, 'width="100" height="80"');
  if (lm.kind === 'door') return '<path d="M16 78V31a34 28 0 0 1 68 0V78Z" fill="#e89065"/><path d="M28 76V35Q50 5 72 35V76" fill="#fff0b8"/><circle cx="61" cy="52" r="4" fill="#996045"/>';
  if (lm.symbol === 'bus') return '<rect x="1" y="2" width="98" height="76" rx="20" fill="#427fc0"/><path d="M14 28H86" stroke="white" stroke-width="18" stroke-dasharray="18 5"/>';
  if (lm.id === 'bank') return '<path d="M2 23L50 1L98 23Z" fill="#919cd8"/><path d="M6 73H94M18 28V70M39 28V70M61 28V70M82 28V70" stroke="#8286b0" stroke-width="10"/>';
  if (lm.id === 'supermarket' || lm.id === 'bakery' || lm.id === 'boutique') return '<rect x="4" y="20" width="92" height="55" fill="#fff1b9"/><rect x="12" y="36" width="72" height="31" fill="#8accdc"/><path d="M3 18H97" stroke="#ef887e" stroke-width="26"/><path d="M3 18H97" stroke="#ffeacb" stroke-width="26" stroke-dasharray="11 11"/>';
  if (lm.id === 'home') return '<path d="M13 74V34L50 6L87 34V74Z" fill="#ffd36e"/><path d="M4 36L50 3L96 36" stroke="#ed6895" stroke-width="10" fill="none"/><path d="M50 65Q7 26 50 41Q93 26 50 65" fill="#e96680"/>';
  if ((lm.symbol ?? lm.id).includes('tree')) return '<path d="M45 77V33H55V77" fill="#c6936b"/><path d="M50 57C-12 68 3 22 24 22Q48-18 77 21C109 27 93 68 50 57" fill="'+(lm.id.includes('blossom')?'#f7aebd':'#80bf86')+'"/><circle cx="34" cy="26" r="9" fill="#ffefa2" stroke="none"/>';
  if ((lm.symbol ?? lm.id).includes('flower')) return '<rect x="3" y="24" width="94" height="51" rx="18" fill="#7dbc70"/><path d="M17 37H85" stroke="#ff94ad" stroke-dasharray="1 23" stroke-width="21" stroke-linecap="round"/>';
  if (lm.id.includes('lamp')) return '<path d="M50 78V33" stroke-width="12"/><circle cx="50" cy="26" r="22" fill="#ffdc68"/>';
  if (lm.id.includes('mat')) return '<ellipse cx="50" cy="40" rx="46" ry="22" fill="#ffdeb0"/>';
  if (lm.id.includes('mirror') || lm.id.includes('sink') || lm.id.includes('toilet')) return '<ellipse cx="50" cy="39" rx="34" ry="35" fill="#fff"/><ellipse cx="50" cy="36" rx="24" ry="23" fill="#bce7f3"/>';
  if (lm.id.includes('screen') || lm.id.includes('kiosk') || lm.id.includes('counter')) return '<rect x="5" y="43" width="90" height="32" rx="6" fill="#80bbae"/><rect x="21" y="5" width="58" height="39" rx="4" fill="#414362"/><path d="M30 17H70M30 26H50" stroke="#fff"/>';
  if (lm.id.includes('fridge') || lm.id === 'wardrobe') return '<rect x="13" y="2" width="74" height="76" rx="7" fill="#ffedc9"/><path d="M50 3V77M40 30V44M60 30V44"/>';
  if (lm.id.includes('fountain')) return '<ellipse cx="50" cy="54" rx="45" ry="20" fill="#8edcf2"/><path d="M50 55Q30-16 13 35M50 55Q70-16 87 35" fill="none" stroke="#569cd8" stroke-width="6"/>';
  if (lm.kind === 'building' || lm.id === 'garden_pet_house') {
    const roof = ['#e98c77','#8c97d7','#65b39c','#e7aa59'][lm.id.length % 4];
    return `<rect x="11" y="24" width="78" height="52" rx="6" fill="#fff2ca"/><path d="M3 32L16 6H84L97 32Z" fill="${roof}"/><path d="M40 76V54Q50 40 60 54V76" fill="#ac7866"/><path d="M20 43h12v14H20ZM68 43h12v14H68Z" fill="#a4dcf6"/><text x="50" y="27" font-size="20" stroke="none" text-anchor="middle">${xml(lm.icon)}</text>`;
  }
  if (lm.id.includes('pool') || lm.id.includes('tub')) return '<rect x="3" y="4" width="94" height="72" rx="26" fill="#82dcea"/><path d="M20 35q15-12 30 0t30 0" fill="none" stroke="white"/>';
  if (lm.id.includes('bench') || lm.id.includes('bed')) return '<rect x="6" y="14" width="88" height="48" rx="12" fill="#efa5ae"/><rect x="3" y="42" width="94" height="29" rx="10" fill="#ffdeb2"/>';
  return `<rect x="6" y="14" width="88" height="60" rx="7" fill="#d8a780"/><rect x="2" y="6" width="96" height="25" rx="6" fill="#ffe8bc"/><path d="M12 53H88M50 34V70"/><text x="50" y="52" text-anchor="middle" stroke="none" font-size="38">${xml(lm.icon)}</text>`;
}

// One bounded static drawing per domain. The camera and the player are never cached.
const drawings = new Map<string, { key: string; svg: string }>();
export function renderMapOverviewSVG(snap: MapOverviewSnapshot): string {
  const { minX, minY, maxX, maxY } = snap.worldBounds;
  const worldW = Math.max(100, maxX - minX);
  const worldH = Math.max(100, maxY - minY);
  const pad = snap.mapId === 'supermarket' ? 42 : 36;
  const vbW = 820;
  const vbH = Math.max(240, Math.min(352, Math.round((vbW * worldH) / worldW)));
  const scale = Math.min((vbW - pad * 2) / worldW, (vbH - pad * 2) / worldH);
  const drawW = worldW * scale;
  const drawH = worldH * scale;
  const ox = (vbW - drawW) * 0.5;
  const oy = (vbH - drawH) * 0.5;

  const px = (wx: number) => ox + (wx - minX) * scale;
  const py = (wy: number) => oy + (wy - minY) * scale;

  const key = JSON.stringify([snap.titleEn, snap.worldBounds, snap.zones, snap.roads, snap.landmarks, snap.arrows]);
  const cached = drawings.get(snap.mapId);
  let drawing: string;
  if (cached?.key === key) drawing = cached.svg;
  else {
    const labels: string[] = [];
    const taken: { x: number; y: number; w: number }[] = [];
    const zoneSvg = snap.zones.map(z => {
      const x = px(z.x), y = py(z.y), w = z.w * scale, h = z.h * scale;
      const half = Math.max(z.en.length * 3.6, z.zh.length * 6) + 6;
      const cx = Math.max(half, Math.min(vbW - half, x + w / 2));
      const external = snap.mapId === 'town';
      const candidates = external ? [y + h / 2, y + 20, y + h - 20] :
        [y - 19, y + h + 19, y + 19, y + h / 2].filter(cy => cy <= oy || cy >= oy+drawH || (cy >= y && cy <= y+h));
      const anchor = external ? (cx < vbW / 2 ? ox - half - 8 : ox + drawW + half + 8) : cx;
      for (const cy of candidates) {
        if (cy < 16 || cy > vbH - 16 || taken.some(t => Math.abs(t.x-anchor) < t.w + half && Math.abs(t.y-cy) < 34)) continue;
        taken.push({ x: anchor, y: cy, w: half });
        if (external) labels.push(`<path d="M${anchor} ${cy}H${cx}" stroke="#ab8660" stroke-dasharray="3 3"/>`);
        labels.push(`<g data-mo-label="${xml(z.id)}" transform="translate(${anchor} ${cy})" text-anchor="middle" fill="#634435">
          <rect x="${-half}" y="-16" width="${half*2}" height="32" rx="10" fill="#fffdf2" opacity=".92"/>
          <text y="-2" font-size="13" font-weight="700">${xml(z.en)}</text><text y="11" font-size="10.5">${xml(z.zh)}</text></g>`);
        break;
      }
      return `<g class="mo-zone" data-mo-zone="${xml(z.id)}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="7" fill="${/^#[a-f0-9]{6,8}$/i.test(z.color ?? '') ? z.color : external ? '#cce9b9' : '#ffeaca'}" stroke="#c8ac8c"/></g>`;
    }).join('');
    const roads = (snap.roads ?? []).map(r => {
      const d = r.points.map((pt,i) => (i ? 'L' : 'M') + px(pt.x).toFixed(2) + ' ' + py(pt.y).toFixed(2)).join('') + (r.closed ? 'Z' : '');
      return `<path d="${d}" stroke="#b2aaa3" stroke-width="${r.width*scale}" fill="none" stroke-linejoin="round"/><path d="${d}" stroke="#fff5dc" stroke-dasharray="4 4" fill="none"/>`;
    }).join('');
    const landmarksSvg = (snap.landmarks ?? []).map(lm =>
      `<g class="mo-landmark" data-mo-landmark="${xml(lm.id)}" transform="translate(${px(lm.x)} ${py(lm.y)}) scale(${lm.w*scale/100} ${lm.h*scale/80})" stroke="#835d53" stroke-width="3" stroke-linejoin="round"><title>${xml(lm.en)} · ${xml(lm.zh)}</title>${symbol(lm)}</g>`
    ).join('');
    drawing = `<svg viewBox="0 0 ${vbW} ${vbH}" width="100%" class="mo-svg" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${xml(snap.titleEn)} Map Overview">
      <rect x="0" y="0" width="${vbW}" height="${vbH}" rx="16" fill="#fffbec" stroke="#E2E8F0" stroke-width="2"/>
      ${zoneSvg}
      ${roads}
      ${landmarksSvg}
      ${(snap.arrows ?? []).map(a => `<path transform="translate(${px(a.x)} ${py(a.y)}) scale(1 ${a.direction})" d="M0 -10V9M-7 2L0 9L7 2" stroke="#176d66" fill="none" stroke-width="4" stroke-linecap="round"/>`).join('')}
      ${labels.join('')}`;
    // UTF-16, four entries of at most 256 Ki code units each.
    drawings.delete(snap.mapId);
    if (key.length + drawing.length <= 256 * 1024) {
      if (drawings.size >= 4) drawings.delete(drawings.keys().next().value!);
      drawings.set(snap.mapId, { key, svg: drawing });
    }
  }
  const camSvg = snap.cameraRect
    ? `<rect class="mo-camera-frame" x="${px(snap.cameraRect.x).toFixed(1)}" y="${py(snap.cameraRect.y).toFixed(1)}" width="${Math.max(18, snap.cameraRect.w * scale).toFixed(1)}" height="${Math.max(18, snap.cameraRect.h * scale).toFixed(1)}" rx="6" fill="rgba(59,130,246,0.08)" stroke="#3B82F6" stroke-width="1.8" stroke-dasharray="5 4"/>`
    : '';

  const plX = px(snap.playerPos.x);
  const plY = py(snap.playerPos.y);
  const playerSvg = `<g class="mo-player-marker" data-mo-player="true" data-player-x="${Math.round(snap.playerPos.x)}" data-player-y="${Math.round(snap.playerPos.y)}">
    <path transform="translate(${plX} ${plY}) rotate(${['up','right','down','left'].indexOf(snap.playerPos.facing ?? 'down') * 90})" d="M0-15L-6-7H6Z" fill="#a83463"/>
    <circle cx="${plX.toFixed(1)}" cy="${plY.toFixed(1)}" r="12"  fill="rgba(236,72,153,0.22)"/>
    <circle cx="${plX.toFixed(1)}" cy="${plY.toFixed(1)}" r="7" fill="#EC4899" stroke="#FFFFFF" stroke-width="2.2"/>
    <text x="${plX.toFixed(1)}" y="${(plY - 12).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="800" fill="#BE185D">YOU</text>
  </g>`;

  return `${drawing}
    ${camSvg}
    ${playerSvg}
  </svg>`;
}

export function openMapOverviewModal(game: Game): ModalHandle | null {
  const snap = activeProvider?.() ?? null;
  if (!snap) return null;
  const lang = game.s.settings.languageMode;
  let spoke = false;
  function readName(en: string) {
    spoke = true;
    game.speakAction(en, { interrupt: true });
  }
  function stopReading() {
    if (spoke) game.voice.stop();
    spoke = false;
  }
  let zoom = 1;
  function scalePreview(next: number, atX?: number, atY?: number) {
    const wrap = body.querySelector<HTMLElement>('.mo-canvas-wrap')!;
    const inner = wrap.firstElementChild as HTMLElement;
    const x = atX ?? wrap.clientWidth / 2, y = atY ?? wrap.clientHeight / 2;
    stopReading();
    const before = zoom;
    zoom = Math.max(1, Math.min(2.5, next));
    inner.style.width = zoom * 100 + '%';
    wrap.scrollLeft = zoom === 1 ? 0 : (wrap.scrollLeft + x) * zoom / before - x;
    wrap.scrollTop = zoom === 1 ? 0 : (wrap.scrollTop + y) * zoom / before - y;
  }

  const body = h('div', { class: 'map-overview-shell', 'data-map-overview': snap.mapId, 'data-readonly': 'true' });

  const render = () => {
    const fresh = snap;
    mount(
      body,
      h(
        'div',
        { class: 'mo-top-bar' },
        h(
          'span',
          { class: 'mo-readonly-note' },
          bilingual('Tap a place to hear its name.', '点图例听英文 · 只读地图，需自己走过去', lang),
        ),
        h(
          'div',
          { class: 'mo-zoom-btns' },
          h(
            'button',
            {
              type: 'button',
              class: 'mo-zoom-btn',
              'aria-label': 'Zoom out 缩小预览',
              onclick: () => {
                scalePreview(zoom - 0.25);
              },
            },
            '−',
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'mo-zoom-btn',
              'aria-label': 'Zoom in 放大预览',
              onclick: () => {
                scalePreview(zoom + 0.25);
              },
            },
            '+',
          ),
        ),
      ),
      h(
        'div',
        { class: 'mo-canvas-wrap' },
        h(
          'div',
          { class: 'mo-canvas-inner', style: 'width:100%' },
          svgNode(renderMapOverviewSVG(fresh), { class: 'mo-svg-node' }),
        ),
      ),
      h(
        'div',
        { class: 'mo-legend' },
        fresh.zones.map((z) =>
          h(
            'button',
            {
              type: 'button',
              class: 'mo-legend-chip',
              'data-mo-speak-zone': z.id,
              onclick: () => {
                // 只读：点击图例只朗读地点英文名，绝不切镜头、绝不传送
                game.audio.click();
                readName(z.en);
              },
            },
            `${z.icon} `,
            bilingual(z.en, z.zh, lang),
          ),
        ),
      ),
    );
  };

  render();
  const wrap = body.querySelector<HTMLElement>('.mo-canvas-wrap')!;
  const touches = new Map<number, PointerEvent>();
  const distance = () => {
    const [a,b] = [...touches.values()];
    return Math.hypot(a.clientX-b.clientX, a.clientY-b.clientY);
  };
  let tap: PointerEvent | undefined;
  wrap.onpointerdown = e => {
    tap = touches.size ? undefined : e;
    wrap.setPointerCapture(e.pointerId);
    touches.set(e.pointerId, e);
  };
  wrap.onpointermove = e => {
    const old = touches.get(e.pointerId);
    if (!old) return;
    if (tap && Math.hypot(tap.clientX-e.clientX, tap.clientY-e.clientY) > 6) tap = undefined;
    const before = touches.size === 2 ? distance() : 0;
    touches.set(e.pointerId, e);
    if (before > 0) {
      const [a,b] = [...touches.values()];
      const rect = wrap.getBoundingClientRect();
      scalePreview(zoom * distance() / before, ((a.clientX+b.clientX)/2-rect.left)*wrap.clientWidth/rect.width,
        ((a.clientY+b.clientY)/2-rect.top)*wrap.clientHeight/rect.height);
    } else if (zoom > 1) {
      stopReading();
      wrap.scrollLeft += old.clientX - e.clientX;
      wrap.scrollTop += old.clientY - e.clientY;
    }
  };
  wrap.onpointerup = e => {
    if (tap?.pointerId !== e.pointerId) return;
    const node = document.elementFromPoint(e.clientX,e.clientY);
    const id = node?.closest('[data-mo-label]')?.getAttribute('data-mo-label');
    const landmark = node?.closest('[data-mo-landmark]')?.getAttribute('data-mo-landmark');
    const en = id ? snap.zones.find(z => z.id === id)?.en : snap.landmarks?.find(l => l.id === landmark)?.en;
    if (en) readName(en);
  };
  wrap.onlostpointercapture = e => { tap = undefined; touches.delete(e.pointerId); };
  window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open: true, source: 'map-overview' } }));
  return openModal({
    title: `${snap.titleEn} · ${snap.titleZh}`,
    className: 'modal-map-overview',
    closable: true,
    content: body,
    onClose: () => {
      stopReading();
      touches.clear();
      wrap.onpointerdown = wrap.onpointerup = wrap.onpointermove = wrap.onlostpointercapture = null;
      window.dispatchEvent(new CustomEvent('xw:overlay-toggle', { detail: { open: false, source: 'map-overview' } }));
    },
  });
}
