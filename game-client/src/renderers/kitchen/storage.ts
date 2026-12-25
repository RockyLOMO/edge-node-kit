import { scopeIds, svgUid } from '../uid';
import { kitchenBackground, renderKitchenStation } from './stations';
import { renderBagArtworkInner } from '../inventory/bagArt';
import type { BagInstance } from '../../core/inventory/inventory';

export type StorageSource = 'fridge' | 'pantry_cabinet' | 'carried';
export const STORAGE_ROWS = {
  fridge: [['Dairy', '乳品'], ['Eggs & cooked dishes', '鸡蛋和成品'], ['Meat & fish', '肉和鱼'], ['Fruit & vegetables', '水果蔬菜']],
  pantry_cabinet: [['Dry food', '常温食材'], ['Ingredients', '其他食材'], ['Cooked dishes', '成品'], ['Other', '其他']],
  carried: [['In my hands', '手里'], ['In my bags', '包里']],
} as const;

export function storageShelf(source: StorageSource, row: number) {
  if (row === 4) return { x: 798, y: 452, width: 328, height: 154, capacity: 3 };
  return { x: 66, y: source === 'carried' ? 238 + 233 * row : 132 + 118 * row, width: 650, height: 106, capacity: 6 };
}

export function storagePage(count: number, page: number, capacity: number) {
  const last = Math.max(0, Math.ceil(count / capacity) - 1);
  const current = Math.max(0, Math.min(page, last));
  return { current, last, start: current * capacity, end: (current + 1) * capacity };
}

export function storageSvg(content: string, viewBox = '0 0 1180 820'): string {
  return `<svg aria-hidden="true" xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" stroke-linejoin="round" stroke-linecap="round">${content}</svg>`;
}

export function storageRoom(night: boolean, stove: boolean): string {
  const station = (kind: 'pan' | 'board' | 'bowl', x: number, y: number, scale: number) => {
    const { back, front } = renderKitchenStation(kind);
    return `<g transform="translate(${x} ${y}) scale(${scale}) translate(-590 -416)">${back}${front}</g>`;
  };
  return storageSvg(`${kitchenBackground(night)}
    ${stove ? station('pan', 472, 305, .91) + station('board', 331, 518, .72) + station('bowl', 603, 473, .48) : ''}
    <path d="M0 629Q532 606 1180 629V820H0Z" fill="#f2b57b" stroke="#bd7245" stroke-width="4"/>
    <path d="M0 637Q535 619 1180 637M13 698H277M525 714H1180M68 789H996" stroke="#ffd997" stroke-width="6" fill="none"/>
    <path d="M5 687Q158 675 291 688M108 803Q352 792 615 806M848 765Q1017 780 1180 764" fill="none" stroke="#ce8558" opacity=".63" stroke-width="3"/>`);
}

function shelfBack(y: number, wood: boolean): string {
  return `<g transform="translate(0 ${y})">
    <path d="M98 69H683L715 97H66Z" fill="${wood ? '#fccb91' : '#e2f7ff'}" stroke="${wood ? '#ca8854' : '#90c1d7'}" stroke-width="2"/>
    <path d="M86 91H690" stroke="white" stroke-width="4" opacity=".76"/>
    <rect x="66" y="95" width="650" height="12" rx="6" fill="${wood ? '#dd925c' : '#f6b5bc'}" stroke="${wood ? '#aa623a' : '#ba7786'}" stroke-width="2.5"/>
    <path d="M74 98H706" stroke="${wood ? '#ffe1ae' : '#fff8eb'}" stroke-width="4"/>
    <path d="M77 110H703" stroke="#505671" opacity=".14" stroke-width="7"/>
  </g>`;
}

export function storageCabinet(source: StorageSource, bags: readonly BagInstance[]): string {
  const wood = source === 'pantry_cabinet';
  const carried = source === 'carried';
  const edge = wood ? '#ac6948' : carried ? '#ae7181' : '#598e74';
  const shell = wood ? '#f3b06a' : carried ? '#ffbbbf' : '#a8d4ad';
  const light = wood ? '#ffcf94' : carried ? '#fff1db' : '#d5edf7';
  const shade = wood ? '#cf8852' : carried ? '#ecb4a5' : '#96bfdc';
  return storageSvg(scopeIds(`<defs>
      <linearGradient id="cabinetLining" x2="0" y2="1">
        <stop stop-color="${shade}"/><stop offset=".22" stop-color="${light}"/><stop offset=".87" stop-color="${light}"/><stop offset="1" stop-color="${shade}"/>
      </linearGradient>
      <linearGradient id="hinge"><stop stop-color="#958577"/><stop offset=".36" stop-color="#fff6e2"/><stop offset="1" stop-color="#a7958c"/></linearGradient>
    </defs>
    <rect x="39" y="114" width="722" height="522" rx="44" fill="#70452d" opacity=".2"/>
    <rect x="34" y="108" width="722" height="522" rx="44" fill="${shell}" stroke="${edge}" stroke-width="4"/>
    <path d="M44 578V160Q44 118 84 118H699" stroke="#fffada" stroke-width="5" opacity=".75" fill="none"/>
    <rect x="56" y="125" width="670" height="487" rx="32" fill="url(#cabinetLining)" stroke="#fff9ed" stroke-width="11"/>
    <path d="M63 156L98 163V561L63 593ZM719 156L683 163V561L719 593Z" fill="${shade}" opacity=".55"/>
    <path d="M94 554V178Q94 156 114 156H667Q687 156 687 178V554" stroke="${edge}" stroke-width="2" opacity=".25" fill="none"/>
    ${wood ? '<path d="M122 153V573M236 151V578M361 151V578M491 151V578M626 151V578" stroke="#ba7446" stroke-width="3" opacity=".23"/>' : ''}
    ${!wood && !carried ? `<g data-storage-light="true"><rect x="270" y="127" width="248" height="28" rx="14" fill="#fff" opacity=".48"/>
      <rect x="283" y="130" width="222" height="17" rx="9" fill="white"/>
      <path d="M79 161V205M704 164V194" stroke="white" stroke-width="8"/></g>` : ''}
    ${STORAGE_ROWS[source].map((_, row) => shelfBack(storageShelf(source, row).y, wood)).join('')}
    ${carried ? bags.map((bag, index) => `<g transform="translate(${111 + 139 * index} 342) scale(2.94)">${renderBagArtworkInner(bag.defId, bag.skinId)}</g>`).join('') : ''}
    ${[203, 479].map(y => `<rect x="744" y="${y}" width="40" height="78" rx="10" fill="url(#hinge)" stroke="#946a52" stroke-width="3"/><path d="M745 ${y + 18}H783M745 ${y + 56}H783" stroke="#81624b" stroke-width="2"/>`).join('')}`, svgUid()));
}

export function storageDoor(showRack: boolean): string {
  return storageSvg(`<path d="M5 44Q5 29 25 25L327 0Q366-3 368 33V496Q366 528 328 520L24 489Q5 487 5 465Z" fill="#a8d4ad" stroke="#598e74" stroke-width="4"/>
    <path d="M19 50Q20 42 38 39L325 16Q350 15 351 41V480Q350 508 323 504L37 476Q19 475 19 460Z" fill="#e6ede3" stroke="#fffaf4" stroke-width="8"/>
    <path d="M24 57Q25 46 48 44L321 22" fill="none" stroke="#bdcec4" stroke-width="7"/>
    <path d="M369 151Q398 152 398 182V319Q398 344 369 344" fill="none" stroke="#936651" stroke-width="14"/>
    <path d="M370 149Q395 155 395 180V313" fill="none" stroke="#ffe6bf" stroke-width="6"/>
    ${showRack ? '<rect x="20" y="344" width="330" height="105" rx="19" fill="#aebfb4"/><path d="M20 435H347L334 457H33Z" fill="#f3e4d8"/>' : ''}`, '0 0 372 522');
}

export function storageGlass(open: boolean) {
  const y = open ? 78 : 2;
  return storageSvg(`<rect x="1" y="${y}" width="648" height="${104 - y}" rx="12" fill="#b7e8f8" fill-opacity=".4" stroke="#7cafce" stroke-width="2"/>
    <path d="M15 ${y + 5}H635" fill="none" stroke="#fff" stroke-width="4"/>
    <path d="M63 ${y + 5}L44 102M78 ${y + 5}L61 102M532 ${y + 5}L516 102" fill="none" stroke="#fff" stroke-width="5" opacity=".57"/>`, '0 0 650 106');
}

export function storageTray() {
  return storageSvg(scopeIds(`<defs><linearGradient id="glaze" x2="0" y2="1"><stop stop-color="#efaa38"/><stop offset="1" stop-color="#ffe895"/></linearGradient></defs>
    <ellipse cx="325" cy="136" rx="314" ry="17" fill="#96522f" opacity=".24"/>
    <path d="M2 105L24 25Q28 7 54 7H593Q615 7 621 25L643 105L627 137Q622 149 600 149H44Q23 149 18 137Z" fill="#f7c756" stroke="#b57431" stroke-width="4"/>
    <path d="M4 103L29 26Q33 11 54 11H595Q609 11 617 26L640 103Q644 117 622 118H25Q1 117 4 103Z" fill="url(#glaze)" stroke="#fffae3" stroke-width="6"/>
    <path d="M29 89L44 33Q48 26 60 26H584" stroke="#ffe994" fill="none" stroke-width="5"/>
    ${[116,322,528].map(x => `<g transform="translate(${x} 133)"><path d="M-16 0Q-28-11-38-5Q-32 5-16 0M16 0Q28-11 38-5Q32 5 16 0" fill="#84ab51"/>
    ${[0,72,144,216,288].map(a => `<ellipse cy="-6" rx="4" ry="5" fill="#fff9df" transform="rotate(${a})"/>`).join('')}<circle r="4" fill="#e6a237"/></g>`).join('')}`, svgUid()), '0 0 646 152');
}
