import type { ResidentMemoryProp } from '../../../../shared/education/questCatalog';
import { bowMark, starMark } from './clothingArt';
import { renderSkuProduct } from '../fixtures/marketFixtures';

/** A keepsake is a short illustration of the story. It has no item ID, inventory or hit area. */
const motionPart = (body: string) => `<g data-memory-motion="">${body}</g>`;

function routeMap(): string {
  return motionPart(`<path d="M-24-14 -8-18 8-14 24-18V13L8 17-8 13-24 17Z" fill="#fff6d2" stroke="#a36a52" stroke-width="1.25"/>
    <path d="M-8-17 8-13V16L-8 12Z" fill="#ffdfaa"/>
    <path d="M-22-12-10-15-12-5-22-2ZM10 7 22 1V11L10 14Z" fill="#9ad8a1"/>
    <path d="M-23 4Q-12-3-6 4T8 4L23-2" stroke="#68c9ec" fill="none" stroke-width="3.5"/>
    <path d="M-8-17V12M8-13V16" stroke="#c6896a" stroke-width=".75" fill="none"/>
    <path d="M-17 10Q-4 14-2 0T13-7" stroke="#bb4163" stroke-width="1.6" stroke-dasharray="2.2 2" fill="none"/>
    <circle cx="-17" cy="10" r="2.5" fill="#eb4a67"/>${starMark(14,-7,7,'#ffd535','#b36412')}`);
}

function apple(): string {
  const fruit = renderSkuProduct('apple', '🍎');
  const place = (x: number, y: number) => `<g transform="translate(${x} ${y}) scale(.4) translate(-24 -24)">${fruit}</g>`;
  return `<ellipse cy="13" rx="22" ry="4" fill="#935542" opacity=".2"/>
    <path d="M-19 0Q0-6 19 0L17 12Q0 19-17 12Z" fill="#ca8144" stroke="#965431"/>
    ${place(-9,2)}${place(9,2)}${motionPart(place(0,-8))}
    <path d="M-20 5Q0 10 20 5L17 13Q0 19-17 13Z" fill="#f3bc70" stroke="#995332" stroke-width="1.1"/>
    <path d="M-16 9Q0 14 16 9" stroke="#d68a46" stroke-width="1.6" fill="none"/>
    ${starMark(0,11,4,'#fff1c4','#d88b4e')}`;
}

function swatch(): string {
  return `<path d="M-23-11 10-17 17 13-15 18Z" stroke="#ae5571" fill="#fd9fb4"/>
    ${motionPart(`<path d="M-16-17 22-13 19 16-19 13Z" fill="#89dfcb" stroke="#327f7b" stroke-width="1.2"/>
      <path d="M-13-14 19-10 16 13-16 10Z" stroke="#fffde5" stroke-dasharray="2.5 1.5" fill="none"/>
      <path d="M1-3-9 9-4 8-3 12 2 0 5 11 8 7 14 9 5-3" stroke="#aa4369" fill="#f2829e"/>
      ${bowMark(2,-3,24,'#ffabbf','#b54768','#ffdb6b')}`)}`;
}

function litWindow(): string {
  return `<path d="M-19 13C-30 11-28-3-20-6-21-16-10-20-4-17 4-26 18-21 18-12 30-10 31 9 20 12Q0 18-19 13Z"
      fill="#fff9ef" stroke="#e4b6cd" stroke-width="1.3"/>
    <path d="M-14-4V10H14V-4L0-14Z" fill="#ffccbe" stroke="#a95666"/>
    <path d="M-17-3 0-16 17-3" stroke="#bd4566" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
    <rect x="-7" y="-6" width="14" height="15" rx="2" fill="#8f7095"/>
    ${motionPart('<circle r="11" cy="1" fill="#ffec80" opacity=".6"/><rect x="-6" y="-5" width="12" height="13" rx="1" fill="#fff6a3"/>')}
    <path d="M0-6V9M-7 1H7M-8 9H8" stroke="#ac6954" stroke-width="1.3"/>
    ${starMark(19,-4,4,'#ffcf38','#e08933')}`;
}

/** The animated scene and read-only keepsake thumbnails use the exact same art. */
export const memoryProps = {
  routeMap: { draw: routeMap, placement: 'hand', motion: 'unfold' },
  apple: { draw: apple, placement: 'hand', motion: 'place' },
  swatch: { draw: swatch, placement: 'hand', motion: 'unfurl' },
  litWindow: { draw: litWindow, placement: 'thought', motion: 'light' },
} as const satisfies Record<ResidentMemoryProp, {
  draw: () => string; placement: 'hand' | 'thought'; motion: 'unfold' | 'place' | 'unfurl' | 'light';
}>;
