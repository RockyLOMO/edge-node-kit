import { renderSkuProduct } from '../fixtures/marketFixtures';

/** Fridge, hands, tray and worktop share one product, centred on its grip in a 96-unit square.
 * The shop's egg icon shows two eggs. A kitchen transfer is always one physical egg. */
const shell = `<g data-egg-shell="true" stroke-linejoin="round">
  <path d="M-31 10C-31-12-17-40 0-40S31-12 31 10C31 49-31 49-31 10Z" fill="#ffda9c" stroke="#b36736" stroke-width="3"/>
  <path d="M10-35C35-10 38 36 1 38Q-21 39-28 18C-11 41 30 23 10-35Z" fill="#e58b51" opacity=".44"/>
  <path d="M-19-8Q-17-18-9-23" stroke="#fff8df" stroke-width="8" stroke-linecap="round" fill="none"/>
  <path d="M-24 7h.5m9 18h.5m34-18h.5m-11 11h.5m-3-43h.5m-9 35h.5" stroke="#cc8249" stroke-width="2.4" stroke-linecap="round"/>
</g>`;

const detail: Readonly<Record<string, string>> = {
  apple: '<path d="M15 35Q30 42 37 25Q35 39 25 37Q20 41 15 35" fill="#ae2339" opacity=".53"/>',
  tomato: '<path d="M9 32Q26 45 40 23Q41 35 29 39Q16 41 9 32Z" fill="#c63c2b" opacity=".58"/><path d="M21 18L24 24L26 18" fill="#3a9139"/><circle cx="17" cy="21" r="1.4" fill="#fff9d5"/>',
  grape: '<path d="M24 11Q19 1 16 5T20 8" stroke="#629443"/>',
  strawberry: '<path d="M16 17L13 19M12 21L12 23" stroke="#ffe7d7" stroke-width="2.8"/>',
  banana: '<path d="M8 29Q18 31 24 26" stroke="#cf8a31"/>',
  pear: '<path d="M20 38Q32 39 36 31" stroke="#89b545" stroke-width="2.5"/>',
  carrot: '<path d="M21 16L25 19M32 24L28 21M12 36L15 37" stroke="#d67522"/>',
  cucumber: '<path d="M12 40Q24 33 40 13M8 34L31 8" stroke="#288d4c"/>',
  potato: '<path d="M14 34Q26 42 37 31" stroke="#ce9047" stroke-width="2.3"/>',
  broccoli: '<path d="M22 40V34L15 27M23 34L33 26" stroke="#88d877"/>',
  sausage: '<path d="M27 36L37 28" stroke="#ffa692" stroke-width="2"/>',
  chicken: '<path d="M18 29Q29 26 30 21M15 25L20 23M16 21L20 20" stroke="#c97549"/>',
  pork: '<path d="M16 35L40 28M18 20L30 16" stroke="#fff3de"/>',
  beef: '<path d="M18 17Q23 20 29 19M32 30L30 26L26 27" stroke="#ffc4a4"/>',
  fish: '<path d="M23 21q3 2 0 4q3 2 0 4m7-8q3 2 0 4q3 2 0 4" stroke="#dff8ff"/>',
  shrimp: '<path d="M13 15Q9 4 4 12M16 13Q15 4 8 4" stroke="#d87c49"/>',
  dried_fish: '<path d="M10 30L25 31M20 20L28 21M27 26H33M35 26L41 22" stroke="#bd7838"/>',
  salmon: '<path d="M10 25L15 30M28 13L38 21M22 36L40 29" stroke="#ffead4"/>',
  crab: '<path d="M12 27Q14 25 16 26M5 14L8 17M40 16L42 13" stroke="#ffcc8b" stroke-width="2.5"/>',
  milk: '<path d="M29 17V40H35V17" fill="#d8effb"/><path d="M14 17V27M15 37H24" stroke="#fff9e0" stroke-width="2"/>',
  cheese: '<path d="M11 32Q14 37 19 32M28 27Q30 31 34 27" stroke="#fff199"/>',
  yogurt: '<path d="M7 11Q9 5 18 5L36 8Z" fill="#ffd0dc" stroke="#be687a"/><path d="M12 10H26" stroke="white" stroke-width="2"/>',
  orange_juice: '<circle cx="24" cy="29" r="5" fill="#fca72b" stroke="#fff6be"/><path d="M21 26L27 32M21 32L27 26M24 24V34" stroke="#fff6be" stroke-width=".9"/>',
  bottled_water: '<path d="M15 36Q19 34 23 36T33 36M28 17L31 21" stroke="white" stroke-width="2"/>',
  bread: '<path d="M35 22L42 17M37 26L42 23M37 31L42 27" stroke="#ffe5bd"/><path d="M9 34H29" stroke="#eab974" stroke-dasharray="1 3"/>',
  rice: '<path d="M13 29L16 30M15 24L13 25M30 30L33 29M31 18L33 20M23 17L25 16" stroke="#d9ad7b" stroke-width="1.8"/>',
  noodles: '<path d="M14 11V16M20 11V16M28 11V16M14 33V37M27 33V37" stroke="#c88c33"/>',
  flour: '<path d="M16 14L14 18M34 28L34 24" stroke="#fff" stroke-width="2"/>',
};

export function renderKitchenSku(sku: string): string {
  if (!Object.hasOwn(detail, sku) && sku !== 'egg') return '';
  const subject = sku === 'egg' ? shell : `<g transform="scale(2.18) translate(-24 -24)">
    ${renderSkuProduct(sku, '')}
    <g stroke-linecap="round" stroke-linejoin="round" stroke-width="1.4" fill="none">${detail[sku]}</g>
  </g>`;
  return `<g data-kitchen-sku="${sku}" data-asset-id="market.sku.${sku}">${subject}</g>`;
}

export function renderShelfSku(sku: string, count: number, chilled: boolean): string {
  const shadow = '<ellipse cx="2" cy="39" rx="37" ry="6" fill="#634933" opacity=".18"/>';
  if (sku === 'egg') {
    const n = Math.max(0, Math.min(6, Math.trunc(count)));
    return `${shadow}<g data-egg-carton="true" stroke-linejoin="round">
      <path d="M-46 18L-36-8H36L46 18Z" fill="#b57b4a" stroke="#945f33" stroke-width="2"/>
      ${Array.from({ length: 6 }, (_, i) => {
        const x = [0, -27, 27][i % 3];
        const y = i < 3 ? -6 : 10;
        return `<ellipse cx="${x}" cy="${y + 11}" rx="12" ry="5" fill="#875130"/>${i < n
          ? `<g transform="translate(${x} ${y}) scale(${n === 1 ? .62 : .425})">${renderKitchenSku(sku)}</g>` : ''}`;
      }).join('')}
      <path d="M-46 18H46L41 36Q40 40 36 40H21L14 28L10 40H-10L-14 28L-21 40H-36Q-40 40-41 36Z" fill="#efc18e" stroke="#995a35" stroke-width="2.5"/>
      <path d="M-42 21H42" stroke="#fff4ce" stroke-width="5" stroke-linecap="round"/>
    </g>`;
  }
  if (!chilled) return shadow + renderKitchenSku(sku);
  return `${shadow}<rect x="-45" y="-22" width="90" height="62" rx="12" fill="#fff6e3" stroke="#8daaaa" stroke-width="3"/>
    <g transform="translate(0 5) scale(.84)">${count > 0 ? renderKitchenSku(sku) : ''}</g>
    <rect x="-44" y="-23" width="88" height="58" rx="12" fill="#d3f8ff" fill-opacity=".18" stroke="#99c5d8" stroke-width="2"/>
    <path d="M-36 3L-18-16M-36 15L-27 5M24 28L36 16" stroke="white" stroke-width="4" stroke-linecap="round" opacity=".81"/>`;
}
