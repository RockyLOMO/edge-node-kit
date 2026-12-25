import type { MakeupTool, MakeupZone } from '../../core/interaction/makeup';
import { MAKEUP_TARGETS } from '../../core/interaction/makeup';
import { scopeIds, svgUid } from '../uid';
import type { ToolGrip } from '../kitchen/utensils';
import type { ItemDef } from '../../core/types';
import { renderItemIconSVG } from '../inventory/items';

const sparkle = (x: number, y: number, r: number, color = '#fffef2') =>
  `<path transform="translate(${x} ${y}) scale(${r / 10})" d="M0 -11Q1 -1 9 0Q1 1 0 11Q-1 1 -9 0Q-1 -1 0 -11Z" fill="${color}"/>`;
const heart = (x: number, y: number, r: number, color = '#ff91ac') =>
  `<path transform="translate(${x} ${y}) scale(${r / 10})" d="M0 8C-17 -2 -7 -13 0 -6C7 -13 17 -2 0 8Z" fill="${color}"/>`;
const star = (x: number, y: number, r: number) => `<g transform="translate(${x} ${y}) scale(${r / 16})">
  <path d="M0 -16L5 -6L16 -5L8 3L10 14L0 9L-10 14L-8 3L-16 -5L-5 -6Z" stroke="#d68535" stroke-width="3" stroke-linejoin="round" fill="#ffcf55"/>
  <path d="M-8 -4L-3 -4L0 -11L2 -5L-3 0Z" fill="#fff9bd"/>
  <path d="M-4 3Q0 7 4 3" stroke="#b36744" stroke-width="1.4" fill="none" stroke-linecap="round"/></g>`;

const gradients = `<linearGradient id="pearl" x2=".78" y2=".74">
  <stop stop-color="#fff7ca"/><stop offset=".38" stop-color="#ffcd6d"/><stop offset=".55" stop-color="#fff6cb"/>
  <stop offset=".83" stop-color="#edaa50"/><stop offset="1" stop-color="#ffe496"/></linearGradient>
  <linearGradient id="lacquer" x2=".12" y2="1"><stop stop-color="#ffe7de"/><stop offset=".48" stop-color="#ffb6c0"/><stop offset="1" stop-color="#f78da2"/></linearGradient>
  <radialGradient id="bulb" cx=".37" cy=".2" r=".8"><stop stop-color="#fff"/><stop offset=".68" stop-color="#fffbd6"/><stop offset="1" stop-color="#ffda86"/></radialGradient>`;

/** Painted vanity is mounted once. The mirror holds the actual character renderer. */
export function makeupVanity(): string {
  const bulbs = [
    ...[270, 345, 420, 495, 570, 640].flatMap(y => [[301, y], [879, y]]),
    ...[314, 866].map(x => [x, 202]), ...[354, 826].map(x => [x, 148]), ...[418, 762].map(x => [x, 122]),
  ].map(([x, y]) => `<g transform="translate(${x} ${y})">
    <circle cy="3" r="16.5" fill="#b66457"/><circle r="16" fill="url(#pearl)" stroke="#c07553" stroke-width="1.8"/>
    <circle r="13" fill="url(#bulb)" stroke="#fff5d5" stroke-width="2"/><circle cx="-4" cy="-6" r="5" fill="white"/></g>`).join('');
  return scopeIds(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1180 820" aria-hidden="true">
    <defs>${gradients}
      <pattern id="paper" width="84" height="84" patternUnits="userSpaceOnUse">
        <rect width="84" height="84" fill="#fae6ee"/><path d="M0 0L84 84M0 84L84 0" stroke="#e9bdd1" stroke-width="1.7" opacity=".58"/>
        ${sparkle(42, 42, 10, '#fffafd')}${heart(42, 4, 5, '#f6c7da')}</pattern>
      <linearGradient id="glass" x2=".28" y2="1"><stop stop-color="#97d6e4"/><stop offset=".48" stop-color="#d4f6f1"/><stop offset="1" stop-color="#fff5ca"/></linearGradient>
      <linearGradient id="table" x2="0" y2="1"><stop stop-color="#f0ab80"/><stop offset=".36" stop-color="#ffd6a5"/><stop offset="1" stop-color="#ffe2b8"/></linearGradient>
      <clipPath id="glassMask"><path d="M327 632V262Q327 149 439 149H741Q853 149 853 262V632Q853 650 836 650H344Q327 650 327 632Z"/></clipPath>
    </defs>
    <rect width="1180" height="820" fill="url(#paper)"/>
    <path d="M0 550H1180V685H0Z" fill="#b4e3da"/><path d="M0 546H1180M0 566H1180" stroke="#72b9b3" stroke-width="4"/>
    <path d="M0 551H1180" stroke="#effff2" stroke-width="8"/>
    <rect x="0" y="624" width="1180" height="196" fill="url(#table)" stroke="#bb7559" stroke-width="4"/>
    <path d="M0 694H1180V820H0Z" fill="#dc8f74"/>
    <path d="M0 692H1180M0 704H1180" stroke="#a55c5e" stroke-width="3"/><path d="M0 697H1180" stroke="#fff2bf" stroke-width="5"/>
    <rect x="0" y="710" width="1180" height="110" fill="#ffe5cc"/>
    <ellipse cx="590" cy="665" rx="337" ry="22" fill="#a74548" opacity=".2"/>
    <path d="M273 633V259Q273 108 434 101H746Q907 108 907 259V633Q907 680 860 680H320Q273 680 273 633Z" fill="#bc626a" stroke="#9e5264" stroke-width="5"/>
    <path d="M276 626V254Q276 103 434 98H746Q904 103 904 254V626Q904 671 860 671H320Q276 671 276 626Z" fill="url(#lacquer)" stroke="#bc5e75" stroke-width="4"/>
    <path d="M283 624V260Q283 106 438 106H742Q897 106 897 260V624" fill="none" stroke="#fff4e7" stroke-width="6" stroke-linecap="round"/>
    <path d="M322 635V264Q322 142 439 142H741Q858 142 858 264V635Q858 655 836 655H344Q322 655 322 635Z" fill="url(#pearl)" stroke="#bd7549" stroke-width="3"/>
    <g clip-path="url(#glassMask)">
      <rect x="320" y="140" width="540" height="520" fill="url(#glass)"/>
      <path d="M300 284L397 144H480L313 391ZM300 416L488 150H502L300 445ZM815 557L852 500V577L804 648H755Z" fill="white" opacity=".4"/>
      ${sparkle(383, 273, 22)}${sparkle(806, 337, 17)}${sparkle(367, 550, 16)}
      <g data-makeup-portrait=""></g>
      <g data-makeup-decor=""></g>
    </g>
    <g data-makeup-lights="">${bulbs}</g>
    <path d="M440 110Q446 94 473 94H707Q734 94 740 110L728 150Q722 161 707 161H473Q458 161 452 150Z" fill="#fff6e4" stroke="#cc8550" stroke-width="3"/>
    ${heart(466, 127, 12)}${heart(714, 127, 12)}
    <path d="M325 656H855Q864 656 864 664Q864 672 855 672H325Q316 672 316 664Q316 656 325 656Z" fill="url(#pearl)" stroke="#bb714c" stroke-width="2"/>
  </svg>`, svgUid());
}

export function makeupDecor(stars: number, powder: number): string {
  return [MAKEUP_TARGETS.left, MAKEUP_TARGETS.right].map(({ x, y }, i) => {
    const side = 1 << i;
    return (powder & side ? `<g opacity=".85">${sparkle(x, y + 1, 9)}${sparkle(x - 11, y + 4, 5)}${sparkle(x + 8, y - 5, 5)}</g>` : '')
      + (stars & side ? star(x + (i ? -12 : 12), y + 13, 15) : '');
  }).join('');
}

export function makeupGuide(zone: MakeupZone, demo: boolean): string {
  const { x, y, width, height } = MAKEUP_TARGETS[zone];
  const w = width * .38;
  const track = zone === 'sheet' ? 'M0 30V-20' : zone === 'cap' ? 'M0 -39A39 39 0 0 1 39 0'
    : `M${-w} 0Q0 -7 ${w} 0`;
  return `<g data-makeup-guide="${zone}" transform="translate(${x} ${y})" fill="none" pointer-events="none">
    <ellipse rx="${width / 2}" ry="${height / 2}" stroke="white" stroke-opacity=".82" stroke-width="5"/>
    <ellipse rx="${width / 2}" ry="${height / 2}" stroke="#bc5e86" stroke-width="2.5" stroke-dasharray="6 7"/>
    <path data-makeup-stroke="" d="${track}" stroke="#248d87" stroke-width="5" stroke-linecap="round"
      pathLength="1" stroke-dasharray="1" stroke-dashoffset="1" opacity=".78"/>
    ${demo ? `<path data-makeup-demo="" d="${track}" stroke="#99587d" stroke-width="4" stroke-dasharray="4 4"/>
      <circle r="10" fill="#ffe891" stroke="#a96048" stroke-width="3" data-makeup-demo-tip=""/>` : ''}
  </g>`;
}

export function makeupProp(zone: 'sheet' | 'cap', color: string): string {
  const t = MAKEUP_TARGETS[zone];
  return scopeIds(`<g transform="translate(${t.x} ${t.y})"><defs>${gradients}</defs>${zone === 'cap'
    ? `<ellipse cy="38" rx="50" ry="15" fill="#492952" opacity=".14"/><circle r="46" fill="#ad5269"/>
       <circle cy="-2" r="45" fill="url(#pearl)" stroke="#ad6f48" stroke-width="3"/>
       <g data-makeup-cap=""><circle r="36" fill="${color}" stroke="#fff" stroke-width="3"/>
       ${heart(0, 0, 21, '#ffebd2')}<path d="M0 -24L-5 -30H5Z" fill="#fff"/>
       <path d="M-25 -12Q-24 -21 -16 -23" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"/></g>
       <path d="M-8 -50A51 51 0 0 1 52 12L42 6M52 12L58 3" fill="none" stroke="#9a4c6a" stroke-width="5" stroke-linecap="round"/>`
    : `<g transform="rotate(-8)"><rect x="-59" y="-57" width="118" height="134" rx="16" fill="#d6889c"/>
       <rect x="-59" y="-62" width="118" height="133" rx="16" fill="#fffef8" stroke="#bb779b" stroke-width="3"/>
       <rect x="-49" y="-52" width="98" height="112" rx="12" fill="#dff4f7"/>
       ${star(23, 32, 18)}${star(-21, 31, 18)}<circle cy="-19" r="28" fill="white"/>
       <g data-makeup-sticker="">${star(0, -19, 27)}</g></g>`}
  </g>`, svgUid());
}

export interface MakeupArt {
  readonly svg: string;
  readonly grip: ToolGrip;
  readonly offset: readonly [number, number];
}

/** Working end at (0,0). Grasp and tip stay in the same local frame. */
export function makeupArt(tool: MakeupTool, item?: ItemDef): MakeupArt {
  const color = item?.color || '#f28ba8';
  const art = (inner: string, grip: ToolGrip, offset: readonly [number, number]): MakeupArt => ({
    svg: scopeIds(`<g stroke-linecap="round" stroke-linejoin="round"><defs>${gradients}</defs>${inner}</g>`, svgUid()), grip, offset,
  });
  if (tool === 'stars') return art(star(0, 0, 24), 'pinch', [14, 17]);
  if (tool === 'crown' && item) {
    const icon = renderItemIconSVG(item, 84);
    return art(`<g transform="translate(-42 -42)">${icon}</g>`, 'pinch', [24, 12]);
  }
  if (tool === 'powder' || tool === 'wipe') return art(`<g transform="rotate(-22)">
    <ellipse cx="11" cy="10" rx="36" ry="32" fill="${tool === 'powder' ? '#dd899d' : '#92becf'}" stroke="#a15e77" stroke-width="3"/>
    <ellipse cx="9" cy="5" rx="36" ry="32" fill="${tool === 'powder' ? '#ffebde' : '#f6ffff'}" stroke="#b37284" stroke-width="3"/>
    <ellipse cx="9" cy="5" rx="31" ry="27" stroke="#daa0ac" stroke-width="2" stroke-dasharray="3 5" fill="none"/>
    ${tool === 'powder' ? `<path d="M-26 -4Q9 -15 44 -4V14Q9 2 -26 14Z" fill="url(#lacquer)" stroke="#b35471" stroke-width="2"/>${heart(9, 1, 9, '#fff7cf')}`
      : '<path d="M-4 -12Q-15 4 -4 6Q7 4 -4 -12M14 3Q3 19 14 21Q25 19 14 3" fill="#a2e0ed"/>'}</g>`, 'press', [19, 19]);
  const lips = tool === 'lips', blush = tool === 'blush';
  return art(`<g transform="rotate(40)">
    <rect x="36" y="-12" width="103" height="24" rx="12" fill="url(#lacquer)" stroke="#a85b73" stroke-width="3.5"/>
    <path d="M64 -6H128" stroke="#fff5da" stroke-width="4"/>
    ${heart(109, 1, 8, '#c15479')}
    <rect x="24" y="-13" width="36" height="26" rx="5" fill="url(#pearl)" stroke="#b77745" stroke-width="3"/>
    <path d="M51 -10V10" stroke="#b77745" stroke-width="2"/>
    ${lips ? `<path d="M24 -9H-4Q-14 0 0 9H24Z" fill="${color}" stroke="#a64665" stroke-width="3"/>
       <path d="M-3 -5L16 -5" stroke="#ffe5ec" stroke-width="3"/>`
      : blush ? `<path d="M24 -12Q1 -37 -17 -18Q-27 2 -12 20Q2 32 24 12Z" fill="${color}" stroke="#ad5e7b" stroke-width="3"/>
        <path d="M-12 -9Q-9 -20 14 -10M-10 1Q-5 11 10 9" fill="none" stroke="#fff1ef" stroke-width="4" opacity=".64"/>`
      : `<ellipse cx="8" rx="20" ry="11" fill="${color}" stroke="#96528c" stroke-width="3"/>
        <path d="M-4 -2Q1 -7 10 -5" stroke="white" stroke-width="3" opacity=".8" fill="none"/>`}
    </g>`, 'grip', [65, 54.54]);
}

export function makeupToolIcon(tool: MakeupTool, item?: ItemDef): string {
  const art = makeupArt(tool, item);
  const view = tool === 'stars' ? '-32 -32 64 64' : tool === 'crown' ? '-48 -48 96 96'
    : tool === 'wipe' || tool === 'powder' ? '-34 -47 94 94' : '-27 -32 145 145';
  return `<svg viewBox="${view}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${art.svg}</svg>`;
}
