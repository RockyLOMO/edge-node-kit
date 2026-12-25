import { eggTexture, type VisualBatch } from '../../core/interaction/kitchenPresentation';
import type { WorkbenchState } from '../../core/interaction/workbench';
import { renderKitchenFood } from './foodStages';
import { renderKitchenSku } from './rawSku';

const repeat = (n: number, draw: (i: number) => string) => Array.from({ length: n }, (_, i) => draw(i)).join('');
const clamp = (n: number) => Math.min(1, Math.max(0, n));
export const soupPlane = { rx: 160, ry: 87 } as const;
export const eggPlane = { rx: 164, ry: 96 } as const;
const rawYolk = `<ellipse cy="7" rx="49" ry="35" fill="#dd8215" opacity=".45"/>
  <ellipse rx="48" ry="34" fill="#ffb314" stroke="#eb8913" stroke-width="3"/>
  <path d="M-42 7Q-21 29 19 19Q39 12 43-8Q50 20 18 30Q-23 43-42 7" fill="#f28e0e"/>
  <path d="M-32-10Q-22-24-8-22" fill="none" stroke="#fff2b3" stroke-width="8" stroke-linecap="round"/>
  <circle cx="-1" cy="-22" r="3" fill="#fff8ce"/>`;

/** Only the interior currents move. The rim, highlights and foam stay in the bowl frame. */
export function eggLiquid(state?: WorkbenchState, beaten = false, illustration = false): string {
  const texture = state ? eggTexture(state) : { stage: beaten ? 'golden' : 'yolk', angle: 0, p: beaten ? 1 : 0, bubbles: 6 };
  const { stage, angle, p, bubbles } = texture;
  const direction = angle < 0 ? -1 : 1;
  const sweep = Math.abs(angle) % 360;
  // The branch switcher reuses this artwork but never represents a second physical batch.
  const mark = (name: string, value = '') => illustration ? '' : `data-k67-${name}="${value}"`;
  return `<g ${mark('liquid', stage)}>
    <ellipse ${mark('white')} rx="${eggPlane.rx}" ry="${eggPlane.ry}" fill="#ffefab" fill-opacity=".7" stroke="#edb74d" stroke-width="3"/>
    <ellipse rx="162" ry="94" fill="#ffb30a" opacity="${p}"/>
    <path d="M-148-32Q-128-74-44-86M129 35Q105 65 70 67M-104 61Q-79 74-41 76" fill="none" stroke="#fff9c5" stroke-width="6" stroke-linecap="round"/>
    <g transform="scale(${direction} .57) rotate(${sweep})" fill="none" stroke-linecap="round">
      ${stage === 'trail' ? `<path d="M-8 0C-121-6-115-134 8-129Q139-120 136 4" stroke="#ffb000" stroke-width="${15 + p * 135}" opacity="${p * 4}"/>` : ''}
      ${stage === 'ribbons' || stage === 'golden' ? repeat(3, i => `<path d="M0 4C36-72 128-32 117 47Q105 114 18 136" transform="rotate(${i * 120})" stroke="${i === 1 ? '#ffd441' : '#ffac05'}" stroke-width="${(36 - i * 7) * (1 - p) + 10}"/>`) : ''}
      ${stage !== 'yolk' ? repeat(2, i => `<path d="M12-6Q51-56 103-15Q149 36 61 113" transform="rotate(${i * 180 + 49})" stroke="#fff5af" stroke-width="${15 - p * 6 - (bubbles - 6) * .9}" />`) : ''}
    </g>
    ${p < .25 ? `<g ${mark('yolk')} transform="translate(${p * 94} ${-p * 36}) scale(${1 - p * 1.9} ${1 - p * 2.6})">${rawYolk}</g>` : ''}
    <g ${mark('foam')}>${repeat(bubbles, i => {
      const a = i * 2.33;
      const x = Math.sin(a) * 147, y = Math.cos(a) * 82;
      return `<circle cx="${x}" cy="${y}" r="${3 + i % 5}" fill="#ffde65" stroke="#fff6bb" stroke-width="2"/><circle cx="${x - 1}" cy="${y - 2}" r="1.5" fill="white"/>`;
    })}</g></g>`;
}

export function crackedShell(distance: number, empty = false) {
  return `<g data-k67-shell="${empty ? 'discard' : 'split'}">${[-1,1].map(d => `<g transform="translate(${d * distance} 0) scale(${d} 1)">
    <path d="M0-31Q49-20 42 7Q36 28 1 31L-5 21L3 12L-4 2L3-8L-4-18Z" fill="#eda567" stroke="#aa6232" stroke-width="3"/>
    <path d="M1-29Q24 2 1 29L-4 21L4 12L-3 2L4-8L-3-18Z" fill="#fff3d4" stroke="#fff8e4" stroke-width="2"/>
    <path d="M12-21Q25-17 29-10" fill="none" stroke="#ffdfab" stroke-width="5" stroke-linecap="round"/>
    </g>`).join('')}</g>`;
}

/** One seam for the shell halves and the opposing finger pads. */
export function eggShellGrip({ data: { stage, moved } }: WorkbenchState) {
  const spread = !stage ? 0 : stage === 1 ? Math.min(52, moved) : 52;
  return { spread, x: spread + 21, y: spread ? -74 : -62 };
}

function eggCrack(state: WorkbenchState) {
  const { count, stage, moved } = state.data;
  const { spread, y } = eggShellGrip(state);
  if (!spread) return `<g transform="translate(0 ${y}) rotate(65) scale(1.65)">${renderKitchenSku('egg')}
    ${count ? '<path d="M-16-5L-9 0L-5-4L0 5L4 0" stroke="#8f492d" stroke-width="2.4" fill="none"/>' : ''}
    ${stage ? '<path d="M-30 5L-16-5M4 0L13-6L21 4L31 1M-9 0L-14 13" fill="none" stroke="#8f492d" stroke-width="2.4"/>' : ''}</g>`;
  const drop = stage >= 2 ? clamp(moved / 50) : 0;
  return `<g transform="translate(0 ${y})">${crackedShell(spread)}
    ${stage === 2 ? `<path d="M-16-2Q-20 32-7 72T12 45L13 0" fill="#fff2b7" opacity=".83"/>
      <g transform="translate(0 ${15 + drop * 59}) scale(.72)">${rawYolk}</g>` : ''}
    </g>`;
}

function tomatoPieces(n: number, juice: number, illustration = false) {
  return `<g ${illustration ? '' : `data-k67-pieces="${n}"`}>${juice ? `<ellipse rx="${84 + 74 * juice}" ry="${40 + 41 * juice}" fill="#ee5b32" opacity="${juice * .75}"/>` : ''}
  ${repeat(n, i => {
    const a = i * Math.PI * 2 / n + .4;
    return `<g transform="translate(${Math.cos(a) * 86} ${Math.sin(a) * 53}) rotate(${i * 65 - 29}) scale(${n > 4 ? .8 : 1})">
      <path d="M-55-17Q-49 34 1 36Q44 34 57-15Q0-36-55-17" fill="#eb4927" stroke="#ae3928" stroke-width="4"/>
      <path d="M-54-17Q-50 15 1 23Q46 19 56-15Q10-27-54-17Z" fill="#ff8660" stroke="#c93d26" stroke-width="3"/>
      <path d="M-42-12Q-32 13-5 11L-8-12ZM6-12L6 11Q33 11 42-12Z" fill="#e33e20"/>
      <path d="M-28-7l4 4m6-5 3 5m31-4-2 4m13-4-3 4" stroke="#ffe69d" stroke-width="4.5" stroke-linecap="round"/>
      <path d="M-44 8Q-32 24-15 26" stroke="#ffb089" stroke-width="4" stroke-linecap="round" fill="none"/></g>`;
  })}</g>`;
}

function drawPieces(sku: string, n: number, hot: boolean, deep = false) {
  return `<g transform="translate(-145 -145)">${renderKitchenFood(sku, hot ? 'hot' : 'cut', 290, n, deep)}</g>`;
}

function liquidSurface(color: string, progress = 1, foam = false) {
  return `<g transform="scale(${Math.sqrt(progress)})">
    <ellipse data-kitchen-liquid-plane="" rx="${soupPlane.rx}" ry="${soupPlane.ry}" fill="${color}" stroke="#d69958" stroke-width="3"/>
    <path d="M-131-31Q-82-72-27-62M88 42Q62 53 31 53" fill="none" stroke="#fff7d5" stroke-width="6" stroke-linecap="round" opacity=".86"/>
    ${foam ? repeat(9, i => `<circle cx="${Math.sin(i*2.39)*136}" cy="${Math.cos(i*2.39)*72}" r="${3 + i%4}" fill="none" stroke="#fff6e1" stroke-width="3"/>`) : ''}</g>`;
}

export function transferColor(batch: VisualBatch) {
  if (batch.sku === 'water') return '#b5e8f9';
  if (batch.form === 'pink-shake') return '#f49bac';
  if (batch.form === 'batter') return '#ffda89';
  if (batch.form.includes('soup') || batch.form.includes('broth')) return '#efae60';
  if (batch.sku === 'egg') return '#ffbf24';
  return '#fff2ce';
}

/** Both halves use one fraction, so a pause never shows a full vessel at both ends. */
export function transferArt(batch: VisualBatch, pieces: number, tool: string, amount: number, tilt: number) {
  const color = transferColor(batch);
  const radius = Math.sqrt(1 - amount);
  // A vessel tips towards the viewer. The visible near lip stays at local (0,0).
  const ry = 42 + tilt * .37;
  const held = tool === 'hand'
    ? `<g data-k67-vessel="tilted">
      <path d="M-134 ${-ry}Q-113 ${65 - tilt*.6} 0 ${65 - tilt*.6}Q113 ${65 - tilt*.6} 134 ${-ry}Z" fill="#ffd16b" stroke="#a46c39" stroke-width="4"/>
      <ellipse cy="${-ry}" rx="134" ry="${ry}" fill="#ffe9a7" stroke="#749c61" stroke-width="6"/>
      <ellipse cy="${-ry}" rx="127" ry="${ry-6}" fill="#ffefbf" stroke="#fff9df" stroke-width="4"/>
      <ellipse cy="${-(ry-8)*radius-6}" rx="${120*radius}" ry="${(ry-8)*radius}" fill="${color}"/>
      ${radius > .3 ? `<path d="M-82-10Q-61-41 3-40" transform="translate(0 ${-(ry-8)*radius-6}) scale(${radius} ${radius * ry / 79})" opacity=".72" fill="none" stroke="#fff7bb" stroke-width="7" stroke-linecap="round"/>` : ''}
      ${[-1,1].map(side => `<g transform="translate(${side*77} ${8 - tilt*.22}) scale(.8)">
        <path d="M-7 0q-8-11 4-11q-1-12 8-2q12-4 7 7q9 8-1 10q-4 11-10 2q-11 4-8-6" fill="#fff4cc"/><circle cy="-4" r="4.5" fill="#e8a738"/></g>`).join('')}
    </g>`
    : tool === 'flourBag' ? `<g transform="translate(36 53) scale(.78)">${drawMaterial(batch,pieces)}</g>` : '';
  const target = batch.sku === 'flour' && batch.form === 'opened'
    ? `<g transform="scale(${Math.sqrt(amount)})"><path d="M-103 11Q-42-55-6-58Q32-55 105 13Q95 50-4 51Q-81 52-103 11" fill="#fff6e6" stroke="#d8b37f" stroke-width="3"/><path d="M-57 6Q-43-17-19-21" fill="none" stroke="white" stroke-width="8"/></g>`
    : liquidSurface(color, amount, batch.form.includes('shake'));
  return { held, target, color };
}

/** Project a falling sheet of liquid from the near lip to the pool.
 * Flow width comes from the live tilt. Ripples spread only as more liquid reaches the pan. */
export function pourStream(lip: Readonly<{ x: number; y: number }>, color: string, rate: number, amount: number, left: boolean, spout = false) {
  const mirror = left ? -1 : 1;
  const width = spout ? 4 + 6 * rate : 6 + 17 * rate;
  const start = lip.y - (spout ? 3 : 15);
  const neck = 2 + 5 * rate;
  const bend = mirror * (10 + 9 * rate);
  const middle = lip.y * .51;
  const end = lip.x * .2 + mirror * 6;
  const ripple = (.44 + .56 * amount) * Math.sqrt(rate);
  return `<g data-k67-stream="" fill="${color}" stroke-linecap="round" stroke-linejoin="round">
    <path d="M${lip.x-width} ${start}
      C${lip.x-width+4} ${lip.y+4} ${end+bend-neck} ${middle} ${end-neck} -6
      Q${end-neck-3} 0 ${end-neck-12} 2
      Q${end} 12 ${end+neck+11} 1 Q${end+neck} -2 ${end+neck} -6
      C${end+bend+neck} ${middle} ${lip.x+width-3} ${lip.y+5} ${lip.x+width} ${start}Z"/>
    <path d="M${lip.x-width*.67} ${start+5}
      C${lip.x-width*.65} ${lip.y+4} ${end+bend-neck*.8} ${middle} ${end-neck*.6} -15
      Q${end+bend+2} ${middle-9} ${lip.x-width*.25} ${start+8}Z" fill="#fff5bb" opacity=".84"/>
    <g transform="translate(${end} 2) scale(${ripple})" fill="none">
      <path d="M-43-3C-51 17 25 23 44 6M-30 17Q-13 23 9 22M23-10Q35-10 39-6" stroke="#fff6bf" stroke-width="5"/>
      <path d="M-26 2Q-3 13 26 3" stroke="#fffadc" stroke-width="4"/>
      <path d="M-45-14q-9-9-12-3m98 2q8-10 10-7" stroke="${color}" stroke-width="7"/>
    </g></g>`;
}

function peelArt(batch: VisualBatch, state: WorkbenchState, pieces: number) {
  const { sku } = batch;
  const open = state.progress;
  if (state.variant.includes('single')) {
    const lid = sku === 'yogurt';
    return `${drawMaterial(batch,pieces)}<g transform="translate(0 -40) rotate(${open * -63} -62 0)">
      <path d="M-63 0Q0-21 62 0L64 12Q3 ${lid ? 24 : 7} -62 12Z" fill="${lid ? '#fad9e3' : '#fae2af'}" stroke="#b57549" stroke-width="3"/>
      <path d="M-52 2Q6-4 52 2" fill="none" stroke="#fff8ed" stroke-width="4" stroke-dasharray="7 4"/></g>`;
  }
  const peel = sku === 'carrot' ? '#e67928' : sku === 'pear' ? '#94b659' : sku === 'potato' ? '#bf8749' : '#ffcf4e';
  return `${drawMaterial(batch, pieces)}${repeat(3, i => {
    const exposed = clamp(open * 3 - i);
    return exposed ? `<g transform="translate(${i*39-39} -41) scale(1 ${exposed})">
      <path d="M0 0Q-14 33 0 81" fill="none" stroke="#fff3bc" stroke-width="17" stroke-linecap="round"/>
      <path d="M0 81Q-10 126-51 126T-79 97" fill="none" stroke="${peel}" stroke-width="16" stroke-linecap="round"/></g>` : '';
  })}`;
}

function preparation(batch: VisualBatch, state: WorkbenchState, pieces: number) {
  const { sku, form } = batch;
  const { action, data, progress } = state;
  if (action === 'crack') return eggCrack(state);
  if (action === 'stir' && state.step.tool === 'whisk' && form === 'cracked-egg') return eggLiquid(state);
  if (action === 'wash') return `<g>
    ${drawMaterial(batch, pieces)}${repeat(3, i => data.mask & 1 << i ? '' : `<path d="M-13-4q9-16 18-4q17 11-7 18q-15-2-11-14" fill="#9b6739" opacity=".7" transform="translate(${i * 36 - 37} ${i % 2 * 30 - 8})"/>`)}
    ${state.waterOn ? '<path d="M-59-61q-19 21 0 22q16-3 0-22M48-20q-18 26 0 25q13-2 0-25" fill="#aee3f9" stroke="#fff" stroke-width="3"/>' : ''}</g>`;
  if (action === 'cut' && state.cuts) return sku === 'tomato' ? tomatoPieces(state.pieces, 0) : drawPieces(sku, state.pieces, false);
  if (action === 'heat') {
    if (state.variant.startsWith('heat:simmer-')) return `<g opacity="${.2+progress*.8}">${liquidSurface('#efae60',1,true)}</g>
      <g opacity="${1-progress*.22}">${drawMaterial(batch,pieces)}</g>`;
    if (sku === 'cheese' && state.variant.includes('bake')) return `${drawMaterial(batch,pieces)}<g transform="scale(1 ${progress})" fill="none" stroke="#ffd758" stroke-width="12" stroke-linecap="round">${repeat(5,i => `<path d="M${i*32-66} 1q-6 37 9 ${47+i%3*16}"/>`)}</g>`;
    if (state.variant.includes('sear-')) return `${drawMaterial(batch,pieces)}<g opacity="${progress}" stroke="#ab542a" stroke-width="9" stroke-linecap="round">${repeat(4,i=>`<path d="M${i*32-69} -24l35 51"/>`)}</g>`;
    if (sku === 'tomato') return tomatoPieces(pieces, Math.max(form === 'juicy-tomato' ? 1 : 0, progress));
    if (sku === 'egg' && form === 'beaten-egg') return `<g opacity="${1-progress}">${eggLiquid(undefined,true)}</g>
      <g opacity="${progress}" transform="translate(${state.x * .17} 0)">${drawPieces('egg', pieces, true)}</g>`;
    return `<g transform="translate(${state.x * .12} 0)">${drawMaterial(batch, pieces)}
      <ellipse rx="122" ry="67" fill="#bd561c" opacity="${progress * .27}"/></g>`;
  }
  if (action === 'spread') return repeat(9, i => data.mask & 1 << i ? `<ellipse cx="${(i % 3 - 1) * 59}" cy="${(Math.floor(i / 3) - 1) * 42}" rx="49" ry="38" fill="#ffd875" stroke="#f3b244" stroke-width="2"/>` : '') || drawMaterial(batch, pieces);
  if (action === 'knead') return `<g transform="scale(${1 + progress * .5} ${1 - progress * .25})">
    <path d="M-110 34Q-125-44-39-54T98-36Q142 21 67 51T-110 34" fill="#ffdda1" stroke="#bc8550" stroke-width="4"/>
    <path d="M-75-12Q-37 23 29-17" fill="none" stroke="#e5a659" stroke-width="6"/></g>`;
  if (action === 'peel') return peelArt(batch, state, pieces);
  if (action === 'squeeze' && form.endsWith('-soup')) return `${liquidSurface('#f79d38',1,true)}
    <g transform="scale(${1 + .14 * progress} ${1 - .44 * progress})" opacity="${1-progress}">${drawPieces(sku, pieces, true)}</g>`;
  if (action === 'squeeze') return `<g transform="scale(${1 + .24 * progress} ${1 - .44 * progress})">${drawMaterial(batch, pieces)}</g>`;
  if (action === 'flip') return `<g transform="translate(0 ${-progress * 52}) scale(1 ${1 - progress * .66})">${drawMaterial(batch, pieces)}</g>`;
  if (action === 'blend') return `<g opacity="${1-progress}">${drawMaterial(batch, pieces)}</g><path d="M-126-40H126L87 84H-87Z" fill="${state.variant.includes('pink') ? '#f797a4' : '#fff0ba'}" opacity="${progress}"/><ellipse cy="-40" rx="126" ry="24" fill="#fff9e5" opacity="${progress}"/>`;
  if (action === 'stir') {
    const sweep = state.angle * data.dir;
    const liquid = state.step.station === 'pot' || form === 'batter' || form === 'yogurt-base';
    // Project a circular current onto the horizontal liquid plane. The rim
    // and the liquid boundary never rotate up the wall of the pot.
    if (liquid) return `${drawMaterial(batch,pieces)}<g data-kitchen-current="" transform="scale(1 .54) rotate(${sweep})"
      stroke-linecap="round" stroke="#fff1bd" fill="none" opacity=".78">
      ${repeat(3,i => `<path d="M12-16C72-107 172-1 101 79" transform="rotate(${i*120})" stroke-width="${14-i*3}"/>`)}
      <path d="M-77-72Q-15-149 64-113M-61 32Q-15 73 29 42" stroke-width="6"/></g>`;
    return `<g transform="scale(1 .62) rotate(${sweep}) scale(1 1.6129)">${drawMaterial(batch, pieces)}</g>`;
  }
  return drawMaterial(batch, pieces);
}

export function drawMaterial(batch: VisualBatch, pieces: number, state?: WorkbenchState | 'illustration'): string {
  const illustration = state === 'illustration';
  if (state && !illustration) return preparation(batch, state, pieces);
  const { sku, form, parts } = batch;
  if (sku === 'water') return `<ellipse rx="166" ry="88" fill="#b9ecf5" opacity="${form.endsWith('100') ? .82 : form.endsWith('55') ? .48 : .17}"/>`;
  if (form === 'orange-carrot-soup' || form === 'mashed-carrot') return liquidSurface('#f79d38', 1, true);
  if (form.endsWith('-soup')) return liquidSurface(transferColor(batch),1,true) + drawPieces(sku, parts.length, true);
  if (form === 'batter' || form === 'raw-pancake') return liquidSurface('#ffdb80');
  if (form === 'yogurt-base') return liquidSurface('#fffbef');
  if (form === 'fried-egg') return `<path d="M-102 13Q-127-50-39-52Q18-85 86-37Q123-2 76 36Q10 71-55 58Q-93 49-102 13" fill="#fffbe8" stroke="#db934a" stroke-width="4"/>${rawYolk}`;
  if (form === 'fresh-noodles' || form === 'noodles-in-broth' || form === 'cooked-noodles') return drawPieces('noodles', 6, true);
  if (form === 'cracked-egg' || form === 'beaten-egg') return eggLiquid(undefined, form === 'beaten-egg', illustration);
  if (sku === 'tomato' && parts.length > 1) return tomatoPieces(parts.length, form === 'tomato-pieces' ? 0 : 1, illustration);
  if (form === 'whole' || form === 'clean' || form === 'opened' || form.startsWith('peeled-')) {
    return `<g transform="scale(1.85)">${renderKitchenSku(sku)}</g>`;
  }
  if (form === 'foamy-milkshake' || form === 'pink-shake' || form === 'poured' && (sku === 'milk' || sku === 'yogurt')) {
    return `<path d="M-118-43H118L82 82H-82Z" fill="${form === 'pink-shake' ? '#f68d9d' : '#fff3bd'}"/><ellipse cy="-43" rx="118" ry="19" fill="#fffae8"/>`;
  }
  return drawPieces(sku, parts.length > 1 ? parts.length : pieces, true, form === 'seared' || form === 'flipped');
}

export function sideBoard() {
  return `<g transform="rotate(-9)">
    <rect x="-134" y="-86" width="268" height="188" rx="30" fill="#a9552e" opacity=".28"/>
    <rect x="-134" y="-96" width="268" height="186" rx="30" fill="#e79c58" stroke="#a55c33" stroke-width="4"/>
    <rect x="-134" y="-106" width="268" height="186" rx="30" fill="#f4be7c" stroke="#a55c33" stroke-width="3"/>
    <path d="M-86-75Q-15-81 67-73M-109 48Q-70 56 62 45" stroke="#ffe6b1" stroke-width="4" fill="none"/><circle cx="-104" cy="-75" r="11" fill="#90502a" stroke="#c28248" stroke-width="3"/></g>`;
}

export function sidePlate() {
  return '<ellipse cy="13" rx="119" ry="71" fill="#bb7544" opacity=".23"/><ellipse rx="117" ry="71" fill="#fff4db" stroke="#7da66c" stroke-width="5"/><ellipse rx="99" ry="54" fill="#ffe4ad" stroke="#deaf70" stroke-width="3"/>';
}

