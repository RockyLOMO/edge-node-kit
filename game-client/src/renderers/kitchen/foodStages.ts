import { HOME_DISH_MAP, resolveSupermarketSku, type DishLook } from '../../../../shared/inventory/inventory';
import { renderKitchenSku } from './rawSku';
import { scopeIds, svgUid } from '../uid';

type FoodPhase = 'whole' | 'cut' | 'mixed' | 'hot';
const lighter = (opacity: number) =>
  `<ellipse cx="-2.6" cy="-2.2" rx="3.1" ry="1.3" fill="#fff" opacity="${opacity}"/>`;

function morsel(sku: string, i: number, color: string): string {
  if (sku === 'tomato' || sku === 'strawberry') {
    return `<path d="M-8 0 Q-7-7 4-6 L8 0 Q3 8-6 5Z" fill="${sku === 'tomato' ? '#f56b58' : '#f55378'}" stroke="#b44839" stroke-width="1.1"/>
      <path d="M-6 0 Q-5-5 3-4 L6 0 Q3 5-5 3Z" fill="#ff9d75"/>
      <path d="M-3 0l1-1m2 2 1-1m2 2 1-1" stroke="#ffeaa7" stroke-linecap="round"/>`;
  }
  if (sku === 'rice') {
    return [0, 1, 2, 3, 4].map((n) =>
      `<ellipse cx="${(n % 3) * 4 - 4}" cy="${n > 2 ? 2 : -2}" rx="3.8" ry="2.1" transform="rotate(${(n - 2) * 19})" fill="${n % 2 ? '#fffbdf' : '#f5e4b7'}" stroke="#d7ba87" stroke-width=".4"/>`
    ).join('');
  }
  if (sku === 'egg') {
    return `<path d="M-8 3q-2-4 2-6q2-4 6-2q7-2 9 3q2 3-2 5q-2 4-8 2q-5 2-7-2Z" fill="#ffd360" stroke="#e3a537" stroke-width=".9"/>
      <path d="M-3 0q3-3 8-2" fill="none" stroke="#ffe9a5" stroke-linecap="round"/>`;
  }
  if (sku === 'noodles') {
    return `<path d="M-8-3c15-8 22 6 2 6s-4-8 7-8s12 10-3 12" fill="none" stroke="#eaac57" stroke-width="3.8" stroke-linecap="round"/>
      <path d="M-8-3c15-8 22 6 2 6s-4-8 7-8s12 10-3 12" fill="none" stroke="#ffe7a0" stroke-width="2.5" stroke-linecap="round"/>`;
  }
  if (sku === 'broccoli') {
    return '<path d="M-2 3 L-1 8 H3 L4 3" fill="#8ab768" stroke="#557b43"/><path d="M-7 3Q-11-1-6-4Q-4-8 0-5Q6-8 8-3Q12 2 5 4Z" fill="#65a569" stroke="#4c834a"/><circle cx="-3" cy="-2" r="2" fill="#90c781"/>';
  }
  if (sku === 'bread' || sku === 'cheese') {
    const bread = sku === 'bread';
    return `<path d="M-9 4 L-7-5 Q-3-7 3-6 L9 3 L6 6 H-6Z" fill="${bread ? '#f4cd8b' : '#ffd75a'}" stroke="${bread ? '#b68143' : '#e8a331'}" stroke-width="1.1"/>
      <path d="M-5-3L3-4 6 2 -6 3Z" fill="${bread ? '#fff0bd' : '#ffe88d'}"/><circle cx="${i % 3 - 1}" cy="0" r="1" fill="#ce9d52" opacity=".55"/>`;
  }
  return `<path d="M-7-3 Q-3-8 4-6 L8 0 Q10 5 1 6 L-6 4Z" fill="${color}" stroke="#6c4737" stroke-opacity=".48" stroke-width="1.1"/>${lighter(.4)}`;
}

export function renderKitchenFood(sku: string, phase: FoodPhase, size = 96, bits = 4, dark = false): string {
  const meta = resolveSupermarketSku(sku);
  if (phase === 'whole' && sku !== 'water') return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-48 -48 96 96" width="${size}" height="${size}" aria-hidden="true">${renderKitchenSku(sku)}</svg>`;
  const color = sku === 'water' ? '#94d8ef' : meta?.color ?? '#eaa85c';
  const shapes = phase === 'mixed' || sku === 'water'
    ? `<ellipse cx="32" cy="34" rx="24" ry="19" fill="${sku === 'egg' ? '#ffce59' : color}" stroke="#a76f45" stroke-opacity=".37" stroke-width="2"/>
       <path d="M15 34c5-13 32-12 33-1 1 8-21 13-27 6-5-7 14-10 17-5" fill="none" stroke="#fff8d5" stroke-width="2.5" opacity=".72"/>
       <circle cx="24" cy="25" r="2" fill="#fff" opacity=".42"/><circle cx="43" cy="38" r="2.5" fill="#fff" opacity=".33"/>`
    : Array.from({ length: Math.min(6, bits) }, (_, i) =>
      `<g transform="translate(${17 + (i % 3) * 15} ${22 + Math.floor(i / 3) * 17 + (i % 2) * 4}) rotate(${i * 13 - 25})">${chip(sku, i)}</g>`
    ).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${size}" height="${size}" aria-hidden="true">${shapes}${dark ? '<ellipse cx="32" cy="34" rx="25" ry="18" fill="#84270e" opacity=".14"/>' : ''}</svg>`;
}

type BowlType = 'plate' | 'bowl' | 'glass';
interface MealVisual {
  readonly vessel: BowlType;
  readonly body: string;
  readonly pieces: readonly string[];
  readonly colors: readonly [string, string];
}

const meal = (
  vessel: BowlType, body: string, pieces: readonly string[],
  colors: MealVisual['colors'],
): MealVisual => ({ vessel, body, pieces, colors });

const visuals: Readonly<Record<string, MealVisual>> = {
  tomato_egg: meal('plate', 'tomato-egg', ['tomato', 'egg'], ['#ffe486', '#f2ac41']),
  fruit_salad: meal('bowl', 'apple-strawberry', ['apple', 'strawberry'], ['#fff7bc', '#f3bb77']),
  banana_milkshake: meal('glass', 'banana-shake', ['banana'], ['#fff2b8', '#e7be6c']),
  carrot_soup: meal('bowl', 'carrot-soup', ['carrot'], ['#ffd17b', '#dc782f']),
  pet_fish_feast: meal('bowl', 'fish-feast', ['dried_fish'], ['#f8c087', '#b87053']),
  sausage_pancake: meal('plate', 'pancake-stack', ['sausage'], ['#ffd87e', '#d8893e']),
  crispy_chicken: meal('plate', 'cheese-chicken', ['cheese'], ['#f7bf70', '#af603f']),
  seafood_noodles: meal('bowl', 'seafood-noodles', ['shrimp', 'fish'], ['#ffd17f', '#d78449']),
  pear_grape_salad: meal('bowl', 'pear-grape', ['pear', 'grape'], ['#e8f4b5', '#abc66f']),
  cucumber_salad: meal('plate', 'cucumber-salad', ['cucumber'], ['#d7eea1', '#7eac69']),
  potato_broccoli_soup: meal('bowl', 'potato-broccoli-soup', ['potato', 'broccoli'], ['#ebeba8', '#8daa67']),
  pork_rice: meal('bowl', 'pork-rice', ['pork'], ['#fffdf1', '#e7c993']),
  beef_noodles: meal('bowl', 'beef-noodles', ['beef'], ['#fed283', '#af6848']),
  salmon_broccoli: meal('plate', 'salmon-broccoli', ['broccoli'], ['#ffb182', '#d96e59']),
  crab_rice: meal('bowl', 'crab-rice', ['crab'], ['#fff9d9', '#e5bd83']),
  yogurt_fruit_bowl: meal('bowl', 'yogurt-grape', ['grape'], ['#fffdf3', '#ead5d9']),
  bread_cheese_sandwich: meal('plate', 'cheese-sandwich', ['cheese'], ['#ffe1a1', '#ce915d']),
  steamed_rice: meal('bowl', 'rice-mound', ['rice'], ['#fffdf3', '#e7c994']),
  berry_banana_shake: meal('glass', 'berry-shake', ['strawberry', 'banana'], ['#ffd7df', '#de78a5']),
  egg_cheese_sandwich: meal('plate', 'egg-cheese-sandwich', ['egg'], ['#ffe5a3', '#cf8e55']),
  carrot_egg_rice: meal('bowl', 'carrot-egg-rice', ['carrot', 'egg'], ['#fff2b9', '#e0ad54']),
};
const unknown = meal('plate', 'empty-plate', [], ['#fff0c1', '#d99b67']);

function chip(sku: string, i: number): string {
  switch (sku) {
    case 'banana':
      return '<ellipse cy="1" rx="8" ry="6" fill="#efc56a" stroke="#bf8737"/><ellipse cy="-1" rx="8" ry="5" fill="#fff4c6" stroke="#d7ae52"/><path d="M-2-2L0 0L2-2M0 0V2" fill="none" stroke="#b89056" stroke-width=".9"/>';
    case 'salmon':
      return '<path d="M-10 3L-6-6L6-5L10 4Q3 8-10 3" fill="#f29270" stroke="#ae5546"/><path d="M-6-3L-4 4M-1-3L1 5M4-3L6 4" stroke="#ffddb3" stroke-width="1.5"/>';
    case 'chicken':
      return '<path d="M-9 3Q-12-4-3-6Q8-8 10 2Q8 7 0 7Z" fill="#ecb472" stroke="#ad5b33"/><path d="M-6-1L3 4M-2-4L6 1" stroke="#a95233" stroke-width="1.5"/>';
    case 'sausage':
      return '<path d="M-8 0q0-5 8-6q8 0 9 5l-1 5Q1 9-7 5Z" fill="#a95648" stroke="#804439" stroke-width="1"/><ellipse cy="-2" rx="8.2" ry="5" fill="#ec8774" stroke="#9d5147" stroke-width="1.25"/><path d="M-4-3q4-2 8 0" fill="none" stroke="#ffb3a0" stroke-width="1.5" stroke-linecap="round"/><path d="m-2-2 1 1m3-3 1 1" stroke="#d46f61" stroke-width="1.15" stroke-linecap="round"/>';
    case 'apple':
    case 'pear':
      return `<path d="M-10 1Q-9-5 1-7Q9-7 10-1Q8 5 2 7Q-5 9-10 1Z" fill="${sku === 'pear' ? '#8fb55b' : '#dc6465'}" stroke="#945d43" stroke-width=".75"/><path d="M-8 0Q-6-5 2-5Q8-5 8-1Q3 6-3 5Z" fill="${sku === 'pear' ? '#eef3bb' : '#fff2c0'}"/><path d="m0 0 2 1" stroke="#ad8254" stroke-linecap="round" opacity=".7"/>`;
    case 'grape':
      return '<circle cx="-3" cy="-1" r="4.8" fill="#a67aca" stroke="#694a91"/><circle cx="4" cy="2" r="4.4" fill="#865fb8" stroke="#674990"/><circle cx="-4.2" cy="-2.4" r="1.1" fill="#e7c2ec"/><circle cx="3" cy=".7" r="1" fill="#caa6e2"/>';
    case 'cucumber':
      return '<path d="M-9-1q0-5 8-6q9-1 10 5v4q-1 5-9 5q-8 0-9-4Z" fill="#518e57" stroke="#477950"/><ellipse cy="-2" rx="8.1" ry="4.5" fill="#c2dc88" stroke="#609852"/><ellipse cy="-2" rx="4.7" ry="2.8" fill="#e7edaa"/><path d="M-2-2h.5m2-.9h.5m.8 1.6h.5" stroke="#7bb467" stroke-width=".8" stroke-linecap="round"/>';
    case 'carrot':
      return '<path d="M-7-2Q0-9 8-2L6 5Q-1 9-7 4Z" fill="#db793c" stroke="#ba693a"/><ellipse cy="-1.8" rx="7.5" ry="4.4" fill="#ffb95f" stroke="#de8341"/><ellipse cy="-1.8" rx="3.5" ry="2.3" fill="#f49b4b"/><path d="M-5-3q3-2 6-1" stroke="#ffdf89" stroke-linecap="round" fill="none"/>';
    case 'potato':
      return '<path d="m-7-2 5-5 9 2 2 6-4 6-12-2Z" fill="#e9be79" stroke="#a87a4d"/><path d="m-6-2 5-3 7 2 1 3-11 1Z" fill="#ffe0a2"/>';
    case 'fish':
      return '<path d="m-8-3 8-4 9 5-5 8-8 1Z" fill="#eabaa4" stroke="#b88b6d"/><path d="m-5-2 6-3 6 4-5 4-6 1Z" fill="#fff5dc"/>';
    case 'shrimp':
      return '<path d="M-7 1q-3-7 4-8q11-3 12 4q1 7-6 7l-3 3-1-4q6-3 3-6q-4-4-6 1Z" fill="#f49378" stroke="#bc5d4c"/><path d="M-3-6l1 2m4-2v3m4-2-2 3m3 1-3 1" stroke="#ffd4a7" stroke-width="1.1"/>';
    case 'pork':
    case 'beef':
      return `<path d="M-9 1q-1-5 8-8q8-3 10 4q2 6-6 9q-11 2-12-5Z" fill="${sku === 'pork' ? '#bb7656' : '#9e5948'}" stroke="#814d3e"/><path d="M-6 0q4-5 12-4" stroke="#ebad79" stroke-width="2" stroke-linecap="round" fill="none"/><path d="m-2 1 2-2m1 4 3-2" stroke="#844a39" stroke-linecap="round"/>`;
    case 'crab':
      return '<path d="M-9 0q0-4 6-6l5 2 4-2 3 5-4 6-12 1Z" fill="#e57559" stroke="#af5246"/><path d="m-6 0 3-4 4 2 4-1 1 3-3 3-8 1Z" fill="#ffb58e"/><path d="m-4-1 3-1 4 1" stroke="#fff4d6" fill="none" stroke-width="1.4" stroke-linecap="round"/>';
    case 'dried_fish':
      return '<path d="M-10 0q6-7 14-4l5-4 1 11-6-2q-10 6-14-1Z" fill="#c88a5d" stroke="#966140" stroke-width="1.1"/><path d="M-8 1q8-5 12-2m-2-3 2 3-1 4" stroke="#e9b983" fill="none"/><circle cx="-6.2" cy="-.3" r=".9" fill="#704f3d"/>';
    default:
      return morsel(sku, i, resolveSupermarketSku(sku)?.color ?? '#edbc75');
  }
}

function groupBits(sku: string, locations: ReadonlyArray<readonly [number, number, number?]>, size = 1): string {
  return locations.map(([x, y, angle], i) =>
    `<g transform="translate(${x} ${y}) rotate(${angle ?? 0}) scale(${size})">${chip(sku, i)}</g>`
  ).join('');
}

function pancakes(dark: boolean): string {
  const edge = dark ? '#b16b34' : '#c48446';
  const rim = dark ? '#cb7835' : '#e1a350';
  return `<g data-k66-pancakes="3">
    <ellipse cx="62" cy="75" rx="38" ry="13" fill="#925037" opacity=".19"/>
    ${[72, 64].map((y, i) => `<path d="M${25+i} ${y-8}C30 ${y-23} 96 ${y-25} 97 ${y-6}L97 ${y+1}C95 ${y+15} 26 ${y+18} 25 ${y+1}Z" fill="url(#dishBody)" stroke="${edge}" stroke-width="1.35"/>
      <path d="M27 ${y}c12 11 55 11 68-1" fill="none" stroke="${rim}" stroke-width="2.7" stroke-linecap="round"/>
      <path d="M33 ${y+4}c15 5 39 6 53 1" fill="none" stroke="#fff1ba" stroke-opacity=".62" stroke-width="1.5" stroke-linecap="round"/>`).join('')}
    <path d="M25 54C25 32 99 30 99 52v10c-6 16-71 20-74-1Z" fill="url(#dishBody)" stroke="${edge}" stroke-width="1.4"/>
    <path d="M25 54c8 18 65 16 74-2M29 59c9 7 24 9 34 9" fill="none" stroke="#ffedaa" opacity=".68" stroke-width="2" stroke-linecap="round"/>
    <ellipse cx="62" cy="51" rx="30" ry="13" fill="${rim}" opacity=".31"/>
    <path d="M38 50q8-10 29-11M59 58q21-1 29-8" fill="none" stroke="#ffe3a1" stroke-width="2" opacity=".75" stroke-linecap="round"/>
    <path d="M42 46h1m5 10h1m23-14h1m10 7h1M62 45h1" stroke="#b87535" opacity=".57" stroke-width="2.4" stroke-linecap="round"/>
    ${groupBits('sausage', [[50, 53, -23], [70, 49, 16], [89, 69, 7], [97, 74, -28]], .8)}
  </g>`;
}

function tomatoEgg(mixed: boolean): string {
  return `<path d="M25 67Q18 61 28 55Q25 45 38 46Q43 36 57 42Q70 33 78 43Q94 39 99 53Q109 62 101 68Q102 79 88 76Q80 87 68 82Q50 87 42 81Q24 83 25 67Z" fill="url(#dishBody)" stroke="#d99a44" stroke-width="1.4"/>
    ${groupBits('egg', [[38,56,-24],[57,51,23],[77,48,22],[90,63,-20],[52,69,31],[70,73,-16],[33,69,7]], mixed ? 1.23 : 1.46)}
    <path d="M46 60q-3-5 4-9m16 16q2-4 9-7m-40 17q7 1 13-3m29-19q10-3 14 1" fill="none" stroke="#fff3a3" stroke-linecap="round" stroke-width="1.5"/>
    ${groupBits('tomato', [[36,59,-31],[54,75,20],[74,55,21],[94,61,-17],[65,42,-13]], 1.04)}`;
}

const grainRows = [
  { y: 45, x: [50, 57, 64, 71, 77] },
  { y: 52, x: [42, 49, 56, 63, 70, 77, 84] },
  { y: 58, x: [34, 42, 49, 56, 63, 70, 77, 85, 92] },
  { y: 64, x: [30, 38, 45, 52, 60, 67, 75, 82, 89, 96] },
  { y: 71, x: [34, 42, 50, 57, 65, 73, 81, 89, 95] },
  { y: 77, x: [41, 49, 57, 66, 74, 81, 88] },
] as const;

function riceMound(topping: 'pork' | 'crab' | 'fried' | '', soft: boolean): string {
  const fried = topping === 'fried';
  return `<path d="M25 64q4-11 14-14q5-7 15-8q8-5 17 0q10 0 17 8q12 3 15 14q3 9-14 14q-27 9-54 1q-14-5-10-15Z" fill="url(#dishBody)" stroke="#ba9b6b" stroke-width="1.3"/>
    ${grainRows.map(({x,y}, row) => x.map((cx, col) => {
      const cy = y + ((col + row) % 3 - 1) * 1.5;
      return `<ellipse cx="${cx}" cy="${cy}" rx="${soft ? 3.8 : 3.4}" ry="${soft ? 2.4 : 1.85}" transform="rotate(${(col % 4 - 1) * 14} ${cx} ${cy})" fill="${fried ? ((col + row) % 2 ? '#ffe1a2' : '#fff2c0') : ((col + row) % 2 ? '#fffdf0' : '#fff6d7')}" stroke="${fried ? '#d2a062' : '#e0c6a1'}" stroke-width=".53"/>`;
    }).join('')).join('')}
    ${topping === 'pork' ? groupBits('pork', [[47,57,-29],[59,52,-23],[72,52,-18],[81,58,-10],[62,65,-19]], 1.43)
      : topping === 'crab' ? groupBits('crab', [[44,61,28],[60,52,-14],[73,58,33],[82,67,-17],[64,70,11]], 1.23)
      : fried ? groupBits('carrot', [[47,60,-12],[75,50,18],[86,62,13],[62,73,0]], .66) + groupBits('egg', [[55,52,-19],[70,58,11],[42,72,28],[77,71,-18]], .63)
      : ''}`;
}

function panChicken(): string {
  return `<ellipse cx="65" cy="69" rx="33" ry="12" fill="#b9815a" opacity=".23"/>
    <path d="M28 62q3-14 17-18q16-5 28 7q7 15-5 25q-13 9-32 2q-10-4-8-16Z" fill="url(#dishBody)" stroke="#aa694b" stroke-width="1.55"/>
    <path d="M57 55q12-16 27-14q16 4 18 19q0 16-20 22q-17 1-26-10q-5-8 1-17Z" fill="url(#dishBody)" stroke="#aa694b" stroke-width="1.55"/>
    <path d="M34 53q16-12 31 2q2 4-1 9q-4-4-7 2q-3 6-6-1q-3-5-8 1q-7 7-8-3Z" fill="#ffe18a" stroke="#d9a25b"/>
    <path d="M63 55q18-17 29-5q5 4 4 11q-3 2-6-1q-4-4-7 2q-2 6-7 2q-5-3-9 4q-7 1-4-13Z" fill="#ffdf81" stroke="#d9a25b"/>
    <path d="m34 71 2 1m8 5 2 .7m46-7 1.5-.6m-13 7h1.5m-22-5 .5 1" stroke="#985538" stroke-width="2.3" stroke-linecap="round"/>`;
}

function platedSalmon(): string {
  return `<path d="M24 62Q31 43 55 40Q77 40 83 53L79 65Q62 79 36 79Q22 76 24 62Z" fill="url(#dishBody)" stroke="#b8654f" stroke-width="1.55"/>
    <path d="M27 60Q40 75 75 61L79 65Q64 80 36 79Q22 76 24 66Z" fill="#c47352" opacity=".74"/>
    <path d="m39 52 14 6m-4-10 15 6m-5-10 14 6" stroke="#b56348" stroke-width="2.6" opacity=".73" stroke-linecap="round"/>
    <path d="M34 55q17-9 36-7" stroke="#ffe4bb" stroke-width="2.1" fill="none" stroke-linecap="round"/>
    ${groupBits('broccoli', [[88,53,-12],[96,62,17],[85,71,-16],[93,74,16]], 1.12)}`;
}

function sandwiches(withEgg: boolean): string {
  const half = (shift: string) => `<g transform="${shift}">
    <path d="M24 65 40 43Q43 39 49 42L73 66Q76 71 72 75L39 82Q30 83 25 78Q20 73 24 65Z" fill="#d49053" stroke="#a96547" stroke-width="1.4"/>
    <path d="m29 67 37 1 3 3-12 2-3 4-7-2-9 3-9-3Z" fill="#ffd254" stroke="#c88d45" stroke-width=".85"/>
    ${withEgg ? '<path d="M27 66q7-6 15 0q9-6 16 1l6 4-6 2-16 0q-8 4-14-2Z" fill="#fff4d4" stroke="#d8b277"/><path d="m44 68 8 0q1 3-3 4-4 1-5-4Z" fill="#ffbe5c"/>' : ''}
    <path d="M23 65 42 40Q45 37 49 39L73 63Q76 68 70 70L37 76Q29 77 24 73Q20 70 23 65Z" fill="url(#dishBody)" stroke="#aa7150" stroke-width="1.55"/>
    <path d="M27 65 44 43Q46 41 49 44L67 62Q70 65 65 66L37 72q-9 2-10-7Z" fill="#fff0c2" opacity=".8"/>
    <path d="M35 63h1m7-9h1m-6 14h1m13-9h1m4 5h1" stroke="#d4aa72" stroke-width="2" stroke-linecap="round"/>
  </g>`;
  return half('translate(29 -8) rotate(9 50 55)') + half('translate(-2 3) rotate(-7 50 55)');
}

function soupSurface(key: string, mixed: boolean, watery: boolean): string {
  const noodles = key.endsWith('noodles');
  const yogurt = key === 'yogurt-grape';
  const garnish = key === 'carrot-soup'
    ? groupBits('carrot', [[46,67,12],[72,70,-16],[84,58,15],[58,54,-16]], .82)
    : key === 'potato-broccoli-soup'
      ? groupBits('broccoli', [[48,61,14],[75,55,-13],[86,68,7]], .95) + groupBits('potato', [[59,71,18],[69,63,-16],[42,67,25]], .86)
      : yogurt ? groupBits('grape', [[46,61,-8],[62,65,12],[74,54,-19],[87,63,-10],[75,71,15]], 1.06)
      : key === 'seafood-noodles'
        ? groupBits('shrimp', [[46,55,-25],[74,68,26],[81,52,17]], 1.29) + groupBits('fish', [[62,49,13],[94,63,-14],[51,71,18]], .82)
        : groupBits('beef', [[47,56,-21],[61,53,-16],[77,62,-19],[65,72,4],[90,65,10]], 1);
  return `<ellipse cx="64" cy="63" rx="44" ry="23" fill="url(#dishBody)" stroke="#966545" stroke-opacity=".38" stroke-width="1.2"/>
    <path d="M27 64q5-15 33-19q22-2 38 8" fill="none" stroke="#fff1bf" stroke-width="2.5" opacity="${watery ? .81 : .52}" stroke-linecap="round"/>
    ${noodles ? `<g fill="none" stroke-linecap="round" stroke-linejoin="round">
      <path d="M30 65q8-12 21-7q12 4 18-4q6-9 22-3q13 6-3 13q-19 8-36 6q-17-2-13-8q4-7 18-1q17 7 27-5M39 72q15 6 26 1q15-7 33-4" stroke="#b4804a" stroke-width="5"/>
      <path d="M30 65q8-12 21-7q12 4 18-4q6-9 22-3q13 6-3 13q-19 8-36 6q-17-2-13-8q4-7 18-1q17 7 27-5M39 72q15 6 26 1q15-7 33-4" stroke="#ffebab" stroke-width="2.7"/>
    </g>` : `<path d="M36 60q12-15 37-10q21 6 11 16q-12 13-33 3q-8-5 5-10q12-4 17 .7q3 3-7 5" fill="none" stroke="${yogurt ? '#f4c6d0' : '#fff0bd'}" opacity="${mixed ? .84 : .56}" stroke-width="${mixed ? 2.7 : 1.6}" stroke-linecap="round"/>`}
    <ellipse cx="40" cy="54" rx="3" ry="1.4" fill="#fff4d6" opacity=".6"/><circle cx="89" cy="72" r="1.3" fill="#fff7df" opacity=".65"/>
    ${garnish}`;
}

function saladSurface(key: string): string {
  const cucumber = key === 'cucumber-salad';
  const pear = key === 'pear-grape';
  return `<path d="M26 67q-3-7 8-14q6-10 23-10q23-8 37 6q14 8 8 18q-2 12-21 14q-27 6-51-6Z" fill="url(#dishBody)" stroke="${cucumber ? '#82a25d' : '#c4a270'}" stroke-width="1.1" opacity=".83"/>
    ${cucumber ? groupBits('cucumber', [[38,61,-13],[49,51,9],[63,49,14],[75,53,-3],[90,58,15],[84,69,19],[76,74,-18],[59,75,3],[48,70,-15],[65,61,6]], 1.3)
      : pear ? groupBits('pear', [[37,59,-35],[51,51,-21],[70,49,16],[83,59,26],[74,72,-13],[54,70,-19]], 1.2)
        + groupBits('grape', [[43,68,5],[63,58,18],[93,63,7],[61,75,-10],[80,59,19]], 1.05)
      : groupBits('apple', [[37,59,-16],[54,51,-22],[73,48,16],[92,63,-19],[64,70,21],[46,69,-19]], 1.22)
        + groupBits('strawberry', [[40,57,-26],[62,61,18],[84,56,18],[83,73,-18],[54,76,12]], 1.24)}`;
}

function bodyOf(art: MealVisual, look?: DishLook): string {
  switch (art.body) {
    case 'pancake-stack': return pancakes(look?.browning === 1);
    case 'tomato-egg': return tomatoEgg(look?.mix === 1);
    case 'rice-mound': return riceMound('', look?.water !== 0);
    case 'pork-rice': return riceMound('pork', look?.water !== 0);
    case 'crab-rice': return riceMound('crab', look?.water !== 0);
    case 'carrot-egg-rice': return riceMound('fried', look?.water !== 0);
    case 'cheese-chicken': return panChicken();
    case 'salmon-broccoli': return platedSalmon();
    case 'cheese-sandwich': return sandwiches(false);
    case 'egg-cheese-sandwich': return sandwiches(true);
    case 'carrot-soup': case 'potato-broccoli-soup': case 'seafood-noodles': case 'beef-noodles': case 'yogurt-grape':
      return soupSurface(art.body, look?.mix === 1, look?.water === 1);
    case 'cucumber-salad': case 'pear-grape': case 'apple-strawberry':
      return saladSurface(art.body);
    case 'fish-feast':
      return `<ellipse cx="64" cy="65" rx="40" ry="21" fill="#e9d0ac" stroke="#b59478"/>${groupBits('dried_fish', [[46,57,-22],[72,49,-11],[82,64,9],[58,73,14]], 1.55)}`;
    default: return '';
  }
}

function shakeInGlass(art: MealVisual, remain: number, blended: boolean, look?: DishLook): string {
  const y = 89 - 56 * remain;
  const width = 22 + 6 * remain;
  const pink = art.body === 'berry-shake';
  const garnishPoint = look?.points?.[0];
  const shift = garnishPoint
    ? { x: Math.min(8, Math.max(-8, (garnishPoint.x - 50) * .16)), y: Math.min(5, Math.max(-5, (garnishPoint.y - 50) * .14)) }
    : { x: 0, y: 0 };
  const rim = look?.plate === 2 ? '#b4a2d1' : look?.plate === 1 ? '#edabae' : '#88bdb9';
  const garnish = pink ? groupBits('strawberry', [[93,34,-30]], 1.75)
    : `<path d="M85 28q13 11 5 20q17 1 20-13q-4-9-13-14q-1 4-12 7Z" fill="#f5d36e" stroke="#ca9656" stroke-width="1.5"/>
       <path d="M91 27q12 8 9 17q6-4 5-10q-3-6-9-9Z" fill="#fff0a7" stroke="#e8b962" stroke-width="1.25"/>`;
  return `<ellipse cx="64" cy="105" rx="42" ry="5.5" fill="#7b4b40" opacity=".15"/>
    <path d="M34 31h60l-8 67q-4 8-22 9q-18-1-22-9Z" fill="#e3f3ed" fill-opacity=".87" stroke="${rim}" stroke-width="2"/>
    <path d="m52 26 3-15m0 0 10-7" stroke="#d58c80" stroke-width="5.4" stroke-linecap="round" fill="none"/>
    <path d="m51 25 3-14 10-6" stroke="#ffd9ce" stroke-width="1.4" stroke-linecap="round" fill="none"/>
    ${remain ? `<g clip-path="url(#dishGlass)"><path d="M${64-width} ${y}H${64+width}L86 98q-6 8-22 9q-16-1-22-9Z" fill="url(#dishBody)"/>
      <ellipse cx="64" cy="${y}" rx="${width}" ry="${blended ? 6.6 : 5.5}" fill="${art.colors[0]}" stroke="${art.colors[1]}" stroke-width="1.1"/>
      <path d="M42 ${y+1}q13-9 39-2m-32 5q13 3 28 0" stroke="#fff5da" stroke-width="2.2" fill="none" opacity=".78" stroke-linecap="round"/>
      ${(blended ? [45,54,67,78,81,59,73] : [50,68,80]).map((x,i) => `<circle cx="${x}" cy="${y + ((i % 3) - 1) * 2}" r="${i % 3 + .75}" fill="#fff9e6" opacity=".7"/>`).join('')}
    </g>` : ''}
    <path d="M38 38 46 94m1-54 6 49" stroke="#fff" stroke-width="2.4" opacity=".62" stroke-linecap="round" fill="none"/>
    <ellipse cx="64" cy="30" rx="31" ry="7" fill="none" stroke="${rim}" stroke-width="2"/>
    <path d="M39 29q8-5 25-5q18 0 25 5" fill="none" stroke="#f6fff1" stroke-width="1.4" stroke-linecap="round"/>
    ${remain ? `<g transform="translate(${shift.x.toFixed(2)} ${shift.y.toFixed(2)})" data-k66-drink-garnish="true">${garnish}</g>` : ''}`;
}

function servingWare(art: MealVisual, pattern: DishLook['plate']): string {
  const ring = ['#87af94', '#e89a8e', '#a18caf'][pattern];
  const bowl = art.vessel === 'bowl';
  const scallops = pattern === 1
    ? '<path d="M11 67q-5-12 7-18q3-12 18-13q10-8 28-4q18-4 28 4q15 1 18 13q12 6 7 18q5 13-7 18q-3 12-18 13q-10 7-28 4q-18 3-28-4q-15-1-18-13q-12-5-7-18Z" fill="#fff0dc" stroke="#e89a8e" stroke-width="1.5"/>'
    : pattern === 2
      ? '<path d="M59 30q5-7 10 0l16 16 24-1q10 0 7 8l-9 20 8 15q3 8-7 10l-28-2-16 11-16-11-28 2q-10-2-7-10l8-15-9-20q-3-8 7-8l24 1Z" fill="#f7e9ee" stroke="#a18caf" stroke-width="1.5"/>'
      : '';
  const face = bowl
    ? `<path d="M11 61q2 29 27 39q25 9 52 0q24-10 27-39Z" fill="url(#dishShell)" stroke="${ring}" stroke-width="1.9"/>
       <path d="M18 75q13 20 46 23q34-3 46-23" fill="none" stroke="${ring}" stroke-width="2" stroke-opacity=".53"/>
       ${pattern === 1 ? '<path d="M40 91q0-5 3-5q4 0 2 5q3-3 5 0q1 3-4 4q2 3 0 4q-4 0-4-3q-3 2-5 0q0-3 3-5Zm33 5q0-4 3-4q3 0 3 4q4-3 5 0q0 2-4 4q1 2-1 3q-3 0-4-3q-3 1-4-1q-1-1 2-3Z" fill="#e89a8e" opacity=".77"/>' : ''}
       ${pattern === 2 ? '<path d="m63 88 2 5 5 1-4 3 1 5-4-3-4 3 1-5-4-3 5-1Z" fill="#a18caf" opacity=".65"/>' : ''}`
    : scallops;
  return `<ellipse cx="64" cy="98" rx="53" ry="9" fill="#825c43" opacity=".16"/>${face}
    <ellipse cx="64" cy="65" rx="54" ry="${bowl ? 26 : 29}" fill="url(#dishShell)" stroke="${ring}" stroke-width="1.65"/>
    <ellipse cx="64" cy="65" rx="45" ry="22" fill="#fff5dc" stroke="${ring}" stroke-width="1.05" stroke-opacity=".65"/>
    <path d="M17 65q7 23 45 23q27 0 41-13M24 48q11-8 27-9" fill="none" stroke="#fffdf1" stroke-width="2.2" stroke-opacity=".83" stroke-linecap="round"/>`;
}

export const defaultArrangement = [
  { x: 28, y: 44 }, { x: 57, y: 37 }, { x: 71, y: 53 },
  { x: 39, y: 62 }, { x: 54, y: 65 }, { x: 79, y: 57 },
];

export const dishFrame = { width: 128, height: 114, x: 64, y: 59, rx: 37, ry: 20 } as const;
export function dishPiecePosition(point: Readonly<{ x: number; y: number }>) {
  const unit = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 50) / 50 - 1;
  const x = unit(point.x), y = unit(point.y);
  const scale = Math.max(1, Math.hypot(x, y) / .91);
  return { x: dishFrame.x + x * dishFrame.rx / scale, y: dishFrame.y + y * dishFrame.ry / scale };
}

export function renderDishSVG(dishId: string, look?: DishLook, bites = 0): string {
  const id = dishId.replace(/^home:/, '');
  const art = HOME_DISH_MAP.has(id) && Object.hasOwn(visuals, id) ? visuals[id] : unknown;
  const pattern = look?.plate === 1 || look?.plate === 2 ? look.plate : 0;
  const remainingBites = 3 - Math.max(0, Math.min(3, Number.isFinite(bites) ? Math.trunc(bites) : 0));
  const remaining = remainingBites / 3;
  const eatEdge = 18 + remaining * 92;
  const arrangement = look?.points?.length ? look.points : defaultArrangement;
  const moveShapeCount = (look?.pieces === 6 ? 6 : 4) * remaining;
  const size = look?.pieces === 6 ? .69 : .83;
  const garnish = art.pieces.length ? Array.from({ length: Math.ceil(moveShapeCount) }, (_, i) => {
    const piece = art.pieces[i % art.pieces.length];
    const point = arrangement[i % arrangement.length];
    const { x, y } = dishPiecePosition(point);
    return `<g data-k66-plating-piece="${piece}" transform="translate(${x.toFixed(2)} ${y.toFixed(2)}) rotate(${i * 24 - 31}) scale(${size})">${chip(piece, i)}</g>`;
  }).join('') : '';
  const painted = art.vessel === 'glass'
    ? shakeInGlass(art, remaining, look?.mix !== 0, look)
    : servingWare(art, pattern) + (remaining && art !== unknown
      ? `<g clip-path="url(#dishPortion)">${bodyOf(art, look)}</g>${garnish}` : '');
  const toasted: Readonly<Record<string, string>> = {
    'pancake-stack': '#c58349', 'cheese-chicken': '#975435', 'salmon-broccoli': '#be6650',
    'tomato-egg': '#e5a442', 'egg-cheese-sandwich': '#bb794a',
  };
  const shade = look?.browning === 1 ? toasted[art.body] ?? art.colors[1] : art.colors[1];
  return scopeIds(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dishFrame.width} ${dishFrame.height}" aria-hidden="true" class="k66-dish-svg"
    data-k66-dish-subject="${art.body}" data-k66-vessel="${art.vessel}" data-k66-remaining-bites="${remainingBites}">
    <defs>
      <linearGradient id="dishShell" x1="0" x2=".3" y1="0" y2="1"><stop stop-color="#fffef5"/><stop offset="1" stop-color="#ebddc4"/></linearGradient>
      <linearGradient id="dishBody" x1=".12" x2=".43" y1=".09" y2="1"><stop stop-color="${art.colors[0]}"/><stop offset="1" stop-color="${shade}"/></linearGradient>
      <clipPath id="dishPortion"><path d="M16 26h${eatEdge - 16}q${remainingBites === 3 ? '4 10 0 24' : '-10 10 0 24'}q${remainingBites === 3 ? '4 14 0 41' : '-10 13 0 41'}H16Z"/></clipPath>
      <clipPath id="dishGlass"><path d="M35 33h58l-8 65q-5 7-21 8q-16-1-21-8Z"/></clipPath>
    </defs>${painted}</svg>`, svgUid());
}

