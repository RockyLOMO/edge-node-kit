/**
 * 足底局部坐标的鞋楦。鞋筒与鞋面共用一条闭合轮廓，穿着、试鞋和衣柜共用。
 * 正面脚尖朝下，背面只画后跟，侧面脚尖朝 +X。sole 是步态翻底时的材质。
 */
import type { ItemDef } from '../../core/types';
import type { ShoeCut } from '../../../../shared/actor/clothing';
import { bowMark, flowerMark, garmentInk, mixGarmentHex, shoeDesignOf, starMark, type ShoeStyle } from './clothingArt';

type View = 'front' | 'back' | 'side';
type Style = ShoeStyle | 'glass' | 'rain' | 'flower_flat' | 'pearl_flat' | 'star_flat';
type Sole = 'rubber' | 'sport' | 'flat' | 'leather' | 'lug' | 'soft';
type Paint = { base: string; accent: string; shade: string; ink: string; light: string };
const RUBBER = '#FFFCF4', GOLD = '#FFDA72', LEATHER = '#82513F';

// 旧商品没有 geometryId。仅补齐它们的装饰款式，帮高、基础鞋型仍由目录的 cut 决定。
const FLAT_TRIMS: Readonly<Record<string, Style>> = {
  shoes_ribbon: 'bow_flat', shoes_lavender: 'bow_flat', shoes_star: 'star_flat',
  shoes_golden: 'star_flat', shoes_petal: 'flower_flat', shoes_pearl: 'pearl_flat',
};
const CUT_STYLE: Record<ShoeCut, Style> = { low: 'mary_jane', high: 'canvas', mid: 'ankle_boot', boot: 'rain', open: 'sandal' };
const SOLES: Record<Style, Sole> = {
  canvas: 'rubber', star_high: 'rubber', basketball: 'sport', runner: 'sport', velcro: 'sport', skate: 'rubber',
  mary_jane: 'flat', bow_flat: 'flat', sparkle_flat: 'flat', star_flat: 'flat', flower_flat: 'flat', pearl_flat: 'flat',
  glass: 'flat', rain: 'lug', rainbow_boot: 'lug', ankle_boot: 'leather', sandal: 'rubber', bear_slipper: 'soft', bunny_slipper: 'soft',
};

export function shoeAppearance(item: ItemDef, cut: ShoeCut) {
  const style = shoeDesignOf(item.geometryId ?? item.id)?.style ?? (item.glass ? 'glass' : FLAT_TRIMS[item.id] ?? CUT_STYLE[cut]);
  const base = item.color ?? '#FF90B1', accent = item.accent ?? RUBBER;
  const shade = item.shade ?? mixGarmentHex(base, '#603044', .48);
  const ink = garmentInk({ shade });
  const paint = { base, accent, shade, ink, light: mixGarmentHex(base, RUBBER, .42) };
  const sole = SOLES[style];
  return { style, paint, sole, instep: sole === 'flat' || cut === 'open' || cut === 'low' };
}

type Shoe = ReturnType<typeof shoeAppearance>;
const path = (d: string, fill: string, stroke = 'none', width = 1.05) =>
  `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round"/>`;
const line = (d: string, stroke: string, width = .85) => path(d, 'none', stroke, width);
const dot = (x: number, y: number, r: number, fill: string, edge = 'none') =>
  `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}" stroke="${edge}" stroke-width=".7"/>`;
const shade = (d: string) => path(d, 'rgba(89,35,58,.19)');
const sheen = (d: string) => path(d, 'rgba(255,255,255,.25)');
const shine = (d: string, width = 1) => line(d, 'rgba(255,255,255,.76)', width);
const strap = (d: string, c: Paint, width: number, fill = c.accent) => line(d, c.ink, width + 1.25) + line(d, fill, width);
const piping = (d: string, c: Paint) => line(d, c.shade, .68) + `<path d="${d}" stroke="${c.accent}" fill="none" stroke-width=".56" stroke-dasharray="1.1 1"/>`;

/** 鞋舌在领口上方探出，鞋眼与鞋带在同一条收窄的中线两侧。 */
function laceUp(c: Paint, high: boolean, star: boolean): string {
  const start = high ? -15.4 : -7.6;
  const rows = high ? 4 : 2;
  let d = '';
  for (let n = 0; n < rows; n++) {
    const y = start + n * 3.35, w = 4.1 + n * .26;
    d += `M${-w} ${y}l${2 * w} 2.65M${w} ${y}l${-2 * w} 2.65`;
  }
  return strap(d, c, 1.08, RUBBER) + (star ? starMark(0, -16.8, 2.5, GOLD, c.ink) : '');
}

function canvas({ paint: c, style }: Shoe, view: View, t: number): string {
  const star = style === 'star_high';
  if (view === 'side') {
    return path(`M-9 ${t}Q-2 ${t+2} 7 ${t}L9 -12Q10 -8 18 -6Q23 -5 22 1L19 3H-10Q-12 -2 -9 -10Z`, c.base, c.ink)
      + path(`M2 ${t+1}Q5 ${t-4} 9 ${t-2}L13 -9L17 -6L11 -4Q7 -10 2 ${t+1}Z`, c.light, c.ink, .8)
      + shade('M-8.6 -16L-7 -4L2 -1H-10Z') + sheen('M-7 -18L2 -17L5 -14L4 -10Z')
      + piping('M-8 -17Q-4 -18 3 -16Q5 -8 11 -3', c)
      + dot(-3, -11.4, 4.1, RUBBER, c.ink) + starMark(-3, -11.4, 3.1, star ? GOLD : c.shade)
      + dot(-5, -4, .75, RUBBER, c.ink) + dot(-1.9, -4, .75, RUBBER, c.ink)
      + strap('M5 -15L9 -16M6 -12L10 -13M8 -9L12 -10M11 -6L15 -7', c, 1.05, RUBBER)
      + path('M13 -1Q15 -6 18 -6Q23 -5 22 0Z', RUBBER, c.ink, .8)
      + path('M-11 -1.5Q4 -1 22 -1.5L22 1Q21 3.6 18 3.6H-8Q-11 3.5 -11 -1.5Z', RUBBER, c.ink)
      + line('M-10 .4H21', c.shade, .65);
  }
  const back = view === 'back';
  const shell = back
    ? `M-8.6 ${t}Q0 ${t+2} 8.6 ${t}L9.8 2Q0 8 -9.8 2Z`
    : `M-8.3 ${t}Q0 ${t+4} 8.3 ${t}C8.2 -10 12 -3 11.1 3Q0 10 -11.1 3C-12 -3 -8.2 -10 -8.3 ${t}Z`;
  const details = back
    ? path(`M-2.2 ${t+1}H2.2L3 3H-3Z`, c.shade, c.ink, .68) + piping('M0 -18V2', c)
    : path(`M-5.4 -4L-4.7 ${t}Q0 ${t-5} 4.7 ${t}L5.4 -4Z`, c.light, c.ink, .8)
      + laceUp(c, true, star)
      + path('M-11 3Q-10 -2 0 -2Q10 -2 11 3Q0 9 -11 3Z', RUBBER, c.ink, .85);
  return path(shell, c.base, c.ink)
    + shade('M6 -17L8 -18L9.5 1L5 3Z') + shine('M-7 -15L-7.7 -8', .86) + details
    + path(back ? 'M-10 1Q0 4 10 1V5Q0 8 -10 5Z' : 'M-11.2 2Q0 6.8 11.2 2V5Q10 8 -0 8Q-10 8 -11.2 5Z', RUBBER, c.ink);
}

function basketball(c: Paint, view: View, t: number): string {
  if (view === 'side') {
    return strap(`M-9 ${t+6}Q-15 ${t-5} -11 ${t-3}L-8 ${t+2}`, c, 1.5)
      + path(`M-11 ${t+1}Q-2 ${t+3} 6 ${t}Q9 -10 18 -8Q24 -7 23 0L16 2H-12Z`, c.base, c.ink)
      + path(`M-11 ${t+6}Q-1 ${t+9} 8 ${t+3}L7 ${t-1}Q-2 ${t+2} -10 ${t-1}Q-13 ${t-1} -11 ${t+6}Z`, c.shade, c.ink)
      + path(`M2 ${t+1}Q2 ${t-4} 8 ${t-4}L13 -12L8 -9Z`, RUBBER, c.ink)
      + shine('M-9 -18Q-5 -16 -2 -17', .9)
      + path('M-10 -5L-5 -12Q1 -13 7 -7L12 -4L8 0L-1 -2Z', c.accent, c.ink, .8)
      + path('M-12 -7L-4 -4L-2 0H-12ZM13 -3Q17 -8 22 -5L23 -1L13 0Z', c.shade)
      + strap('M4 -15L10 -17M6 -12L12 -14M8 -9L14 -11M11 -7L16 -8', c, 1.4, RUBBER)
      + path('M-12 -3L-5 -2L1 0L8 -1L13 -2L23 -3Q24 1 19 3L7 3.6L2 2L-4 3.5H-11Z', RUBBER, c.ink)
      + path('M-11 .8L-6 .7L0 2L-4 3.3H-11ZM8 3L13 1L21 1.6L18 3Z', c.shade);
  }
  const back = view === 'back';
  return path(back ? `M-9.7 ${t+2}Q0 ${t+6} 9.7 ${t+2}L10 -9Q12 -4 11.5 3Q0 8 -11.5 3Q-12 -4 -10 -9Z`
    : `M-9.7 ${t+2}Q0 ${t+5} 9.7 ${t+2}Q9 -9 11.8 -2L11 4Q0 9 -11 4L-11.8 -2Q-9 -9 -9.7 ${t+2}Z`, c.base, c.ink)
    + path(`M-10 ${t-1}Q0 ${t+3} 10 ${t-1}Q12 ${t+2} 10 ${t+5}Q0 ${t+9} -10 ${t+5}Q-12 ${t+2} -10 ${t-1}Z`, c.shade, c.ink)
    + shade('M7 -11L10 -13L11 -1L8 0Z') + shine('M-8 -18Q-5 -16 0 -16', .9)
    + (back ? strap(`M0 ${t-3}V-7`, c, 3) + path('M-10 -9L0 -5L10 -9L11 0H-11Z', c.light, c.ink)
      : path(`M-5 -9L-5.4 ${t-1}Q-5.5 ${t-4} 0 ${t-4}T5.4 ${t-1}L5 -9Z`, RUBBER, c.ink)
        + line(`M-2 ${t-1}H2`, c.base, 2.3) + laceUp(c, true, false)
        + path('M-9 0L-5 -3Q0 -5 5 -3L9 0Q0 4 -9 0Z', c.accent, c.ink, .8))
    + path('M-12 0Q-9 3 -5 1H5Q9 3 12 0L12 5Q9 9 5 7.6L0 7L-5 7.6Q-9 9 -12 5Z', RUBBER, c.ink)
    + path('M-10 6L-5 5Q0 3 5 5L10 6Q6 9 0 7Q-6 9 -10 6Z', c.shade);
}

function trainer({ paint: c, style }: Shoe, view: View): string {
  const velcro = style === 'velcro', skate = style === 'skate';
  if (view === 'side') {
    return path('M-10 -11Q-9 -15 -7 -11Q-5 -5 2 -8L6 -12Q9 -15 11 -10Q13 -7 19 -6Q23 -5 22 0L15 3H-11Q-13 -3 -10 -11Z', c.base, c.ink)
      + shine('M15 -5L18 -4.5')
      + path('M-10 -10L-5 -6L-1 -5L-5 0H-11Z', c.light, c.shade, .65)
      + path('M6 -11Q9 -16 12 -10L18 -6L8 -5Z', c.light, c.ink, .7)
      + (velcro ? strap('M-1 -4L5 -10M5 -3L11 -8', c, 2.4)
        : skate ? strap('M3 -8L9 -10M6 -6L12 -8M9 -4L15 -6', c, 1.6, RUBBER)
        : path('M-5 -1L1 -7L4 -6L-1 0ZM1 0L6 -5L9 -4L6 0Z', RUBBER)
          + strap('M4 -8L9 -10M7 -6L12 -8M10 -4L15 -6', c, .9, RUBBER))
      + path('M-12 -3Q-6 -3 1 -1Q12 1 22 -2Q22 3 16 3.6H-6Q-13 3 -12 -3Z', RUBBER, c.ink)
      + path('M13 3Q19 2 21 -1Q21 3 13 3ZM-11 0Q-10 3 -6 3L-3 3L-5 1Z', c.shade);
  }
  const back = view === 'back';
  const tongue = path('M-5 -3L-4 -11Q0 -16 4 -11L5 -3Z', c.light, c.ink, .8);
  const closure = velcro ? strap('M-6 -8H6M-7 -3H7', c, 2.55)
    : skate ? strap('M-5 -8H5M-6 -5H6M-7 -2H7', c, 1.75, RUBBER) : laceUp(c, false, false);
  return path(back ? 'M-9 -10Q0 -5 9 -10L10 3Q0 7 -10 3Z'
    : 'M-8 -10Q0 -5 8 -10C9 -4 12 -3 11 4Q0 10 -11 4C-12 -3 -9 -4 -8 -10Z', c.base, c.ink)
    + shade('M7 -7L9 -5L10 1L6 2Z') + shine('M-7.6 -5L-8 -3')
    + (back ? strap('M-8 -5Q0 1 8 -5', c, 2.1) + line('M0 -6V1', c.shade, 2)
      : tongue + closure + path('M-10 2Q0 -2 10 2Q0 9 -10 2Z', c.light))
    + path('M-11 1Q0 5 11 1L11 5Q9 8 4 8H-4Q-9 8 -11 5Z', RUBBER, c.ink)
    + path('M-5 7L-2 5H2L5 7Q0 9 -5 7Z', c.shade);
}

function flatTrim({ paint: c, style }: Shoe, side: boolean): string {
  const x = side ? 12 : 0, y = side ? -5 : .4;
  switch (style) {
    case 'bow_flat': return bowMark(x, y, 11, c.accent, c.ink, GOLD);
    case 'star_flat': return starMark(x, y, 3.5, c.accent, c.ink);
    case 'flower_flat': return flowerMark(x, y, 3.2, c.accent, GOLD);
    case 'pearl_flat': return [-2, -1, 0, 1, 2].map(i => dot(x + i * 2.7, y - i * i / 2, 1.45, RUBBER, c.ink)).join('');
    case 'sparkle_flat': return starMark(x, y, 3.4, GOLD, c.ink)
      + starMark(x - 5, y + 1, 1.3, RUBBER) + starMark(x + 5, y + 1, 1.5, RUBBER);
    case 'glass': return path(side ? 'M-8 -6L-4 0L1 -2L5 0L12 -5L14 0L18 -2L14 -4L11 0Z' : 'M-9 2L-6 -2L-3 4L0 1L4 4L7 -2L9 1L6 5Z', 'rgba(255,255,255,.78)')
      + starMark(x, y, 3.2, '#FFFFFF', '#5DAECE');
    default: return strap(side ? 'M1 -3Q3 -8 5 -9' : 'M-8 -6Q0 -10 8 -6', c, 1.9, c.light)
      + dot(side ? 1 : -8, side ? -3 : -6, 1.55, GOLD, c.ink);
  }
}

function flat(shoe: Shoe, view: View, t: number): string {
  const { paint: c, style } = shoe;
  const glass = style === 'glass';
  const fill = glass ? 'rgba(144,221,250,.58)' : c.base;
  const bottom = glass ? '#BFEAFB' : c.shade;
  if (view === 'side') {
    // 童鞋从后跟到前掌连续贴地，只有鞋尖略微上翘。短靴才有单独的方跟。
    return path('M-10 -9Q-6 -5 .5 -3.6Q8 -1.8 12 -6Q20.3 -5.7 20 -.5Q19 3 11 3H-7Q-14 3 -10 -9Z', fill, c.ink)
      + shade('M-9 -6Q-5 -2 4 -.9Q12 .8 18 -1Q15 2 7 2H-7Q-10 2 -9 -6Z')
      + path('M-11 -.2Q-8 1.1 -3 1.1H11Q18 1.1 20 -.6Q20 3.6 12 3.6H-6Q-11 3.6 -11 -.2Z', bottom, c.ink, .9)
      + shine('M14 -4Q17 -3.7 18 -2.2') + flatTrim(shoe, true);
  }
  if (view === 'back') {
    return path(`M-8.6 ${t}Q0 ${t + 2} 8.6 ${t}Q10 0 8.8 3Q8 6 0 6T-8.8 3Q-10 0 -8.6 ${t}Z`, fill, c.ink)
      + shade('M7 -4Q8.5 2 1 4Q9 5 7 -4Z') + piping(`M0 ${t + 1}V4`, c)
      + path('M-9.2 2Q0 6.5 9.2 2Q9.6 6 0 6T-9.2 2Z', bottom, c.ink, .82);
  }
  // U 口是鞋身的内缘，下方直接可见脚背或袜面。
  return path('M-6.2 -9C-6.6 -8 -8 0 -4 .2Q0 1.6 4 .2C8 0 6.6 -8 6.2 -9Q8 -10 9.5 -5Q12 1 10 4Q8 8 0 7Q-8 8 -10 4Q-12 1 -9.5 -5Q-8 -10 -6.2 -9Z', fill, c.ink)
    + path('M-10.3 3Q-6 7 0 6Q6 7 10.3 3Q10 8 0 8Q-10 8 -10.3 3Z', bottom, c.ink, .82)
    + shade('M8 -4Q9 4 1 5Q14 6 8 -4Z')
    + flatTrim(shoe, false) + shine('M-7 2Q-5 4 -3 3.8');
}

function ankleBoot(c: Paint, view: View, t: number): string {
  const side = view === 'side', back = view === 'back';
  const heel = side ? path('M-11 -2H-3V3.6H-11Z', LEATHER, c.ink) + line('M-10 1H-4', c.light, .6) : '';
  const welt = side ? 'M-11 -3Q-6 -4 3 0Q16 1 21 -2Q22 3.6 11 3.6L5 3.4Q-2 -.5 -11 0Z' : 'M-10.7 2Q0 8 10.7 2L10.5 5Q0 12 -10.5 5Z';
  const body = side ? `M-9 ${t}L8 ${t}Q8 -8 16 -7Q22 -6 21 -2Q17 2 4 1Q-6 -3 -11 -2Z`
    : back ? `M-9 ${t}H9L10 3Q0 7 -10 3Z` : `M-9 ${t}H9C8 -7 12 -2 10.6 3Q0 9 -10.6 3C-12 -2 -8 -7 -9 ${t}Z`;
  return heel + path(body, c.base, c.ink) + path(welt, LEATHER, c.ink, .9)
    + path(`M-10 ${t-1}Q0 ${t+1} 10 ${t-1}L9.5 ${t+4}Q0 ${t+6} -9.5 ${t+4}Z`, c.light, c.ink)
    + shade(side ? 'M-8 -9L-5 -9Q-5 -4 1 -2L-9 -3Z' : 'M6 -8H8L10 2L5 4Q9 0 6 -8Z')
    + sheen('M-7 -15H5L-6 -12Z')
    + piping(side ? 'M-6 -10L-7 -4Q-4 -5 5 -.5L17 -.5' : back ? 'M0 -10V4' : 'M-9 1Q0 6 9 1', c)
    + strap(`M-9 ${t+5}Q0 ${t+7} 9 ${t+5}`, c, 2.55, c.shade)
    + `<rect x="${side ? -5 : -9}" y="${t+3.8}" width="4.3" height="3.7" rx=".65" fill="${GOLD}" stroke="${c.ink}" stroke-width=".8"/>`
    + (back ? '' : shine(side ? 'M12 -5Q16 -4 17 -4.7' : 'M-6 -3Q-6 -1 -4 -1'));
}

function rainBoot({ paint: c, style }: Shoe, view: View, t: number): string {
  const side = view === 'side', back = view === 'back';
  const body = side ? `M-10 ${t}H9C8 -15 6 -8 16 -7Q23 -6 22 0Q17 3 7 2L-11 0Q-8 -10 -10 ${t}Z`
    : back ? `M-10 ${t}H10Q8 -11 10 3Q0 7 -10 3Q-8 -11 -10 ${t}Z`
    : `M-10 ${t}H10C9 -13 8 -9 10.5 -4Q15 6 0 6Q-15 6 -10.5 -4C-8 -9 -9 -13 -10 ${t}Z`;
  const lug = side ? 'M-11 -2Q2 -.2 9 .2Q19 0 22 -2V1L20 3H17V1.8H15V3.6H12V2H10V3.6H7V2H5V3H2L0 1H-3V3.5H-6V2H-8V3.5H-11Z'
    : 'M-11 1Q0 6 11 1V5L9 6L8 5L7 7H4V6H2V8H-2V6H-4V7H-7L-8 5L-9 6L-11 5Z';
  const bands = style === 'rainbow_boot' ? ['#F87979', '#FFDE67', '#41C6B7', '#8895F2'].map((fill, i) =>
    line(`M-9 ${t + 3 + i}q9 2 18 0`, fill, 1.15)).join('') : '';
  return path(body, c.base, c.ink)
    + path(`M-10.5 ${t-1}Q0 ${t+1} 10 ${t-1}L9.8 ${t+3}Q0 ${t+5} -10.2 ${t+3}Z`, c.accent, c.ink)
    + shade(side ? `M6 ${t+6}Q4 -7 14 -6Q6 -9 8 ${t+6}Z` : `M6 ${t+7}Q3 -4 10 -1Q8 -10 9 ${t+7}Z`)
    + sheen(`M-8 ${t+7}H-3L-6 -6Z`)
    + bands + path(lug, '#644446', c.ink)
    + path(side ? 'M-10 -10Q-6 -6 -4 -1L-10 -2Z' : 'M-10 -4Q0 4 10 -4Q11 3 0 3Q-11 3 -10 -4Z', 'rgba(142,70,42,.16)')
    + shine(`M-6.7 ${t+8}L-6 -9`, 1.65)
    + (back ? line('M0 -16V1', c.shade, .8) : shine(side ? 'M12 -5Q16 -5 18 -4' : 'M-7 -4Q-8 -1 -6 0', 1.35));
}

function animalSlipper({ paint: c, style }: Shoe, view: View): string {
  const bunny = style === 'bunny_slipper', side = view === 'side';
  const bed = path(side ? 'M-11 -3.6Q3 -1 21 0Q21 4 15 4H-8Q-11 4 -11 -3.6Z' : 'M-11 3Q0 7 11 3Q12 10 0 10Q-12 10 -11 3Z', c.light, c.ink);
  if (view === 'back') return bed + line('M-9 3Q0 8 9 3', c.accent, 2);
  const ear = (x: number) => bunny
    ? path(`M${x-2} -4q-4 -12 0 -12q3.4 0 4.6 12Z`, c.light, c.ink, .8)
      + line(`M${x-1.3} -13l1 6`, '#FF98AB', 1.7)
    : dot(x, -6, 3.7, c.base, c.ink) + dot(x, -6, 2, c.accent);
  const eye = (x: number) => dot(x, -.9, 1.6, '#532F41') + dot(x - .42, -1.42, .59, RUBBER);
  const face = ear(-5.4) + ear(5.4)
    + path('M-11 1Q-11 -8 0 -8T11 1Q11 8 0 8T-11 1Z', c.light, c.ink)
    + eye(-4.1) + eye(4.1)
    + line('M-7 2h1M6 2h1', '#FA8196', 2.15)
    + path('M-3.5 3Q-3.5 .6 0 .6T3.5 3Q3.5 5 0 5T-3.5 3Z', RUBBER)
    + path('M-1.25 1Q0 .25 1.25 1Q1.5 2 0 2.5Q-1.5 2 -1.25 1Z', bunny ? '#DC5172' : c.ink)
    + line('M-1.8 3Q-1.5 4 0 2.5Q1.5 4 1.8 3', c.ink, .65);
  if (!side) return bed + face;
  return bed + path('M-3 1Q-3 -10 8 -10Q18 -10 20 0Q9 5 -3 1Z', c.base, c.ink)
    + `<g transform="translate(13 -4) scale(.72 .85)">${face}</g>`;
}

function sandal(c: Paint, view: View): string {
  const side = view === 'side';
  const sole = path(side ? 'M-12 -3Q-3 -3 9 .6Q18 1 21.5 -1Q22 4 16 4H-9Q-12 4 -12 -3Z'
    : 'M-11 4Q0 12 11 4Q12 11 0 11Q-12 11 -11 4Z', c.base, c.ink);
  if (view === 'back') return path('M-10 2Q0 6 10 2L9 6Q0 9 -9 6Z', c.base, c.ink) + strap('M-8 -6Q0 -3 8 -6', c, 2.2);
  return sole + strap(side ? 'M-10 -4L5 -8L10 .3' : 'M-6 -8L9 2', c, 2.7, c.base)
    + strap(side ? 'M-6 -1L6 -9L13 -5L15 .5' : 'M-9 2L6 -8', c, 2.65)
    + dot(side ? 3 : -5, -7, 1.5, GOLD, c.ink);
}

/** t 为鞋帮上口在足底坐标系内的高度（负数）。 */
export function shoeUpper(shoe: Shoe, view: View, t: number): string {
  switch (shoe.style) {
    case 'canvas': case 'star_high': return canvas(shoe, view, t);
    case 'basketball': return basketball(shoe.paint, view, t);
    case 'runner': case 'skate': case 'velcro': return trainer(shoe, view);
    case 'ankle_boot': return ankleBoot(shoe.paint, view, t);
    case 'rainbow_boot': case 'rain': return rainBoot(shoe, view, t);
    case 'sandal': return sandal(shoe.paint, view);
    case 'bear_slipper': case 'bunny_slipper': return animalSlipper(shoe, view);
    default: return flat(shoe, view, t);
  }
}

/** 鞋底只在抬脚时可见。鞋楦与底纹以接地端为原点，前后视向互为反向。 */
export function outsoleOf(kind: string | null) {
  const narrow = kind === 'flat' || kind === 'leather';
  const lug = kind === 'lug';
  const contour = narrow ? 'M-8 5Q-8 0 0 0T8 5L6.4 14Q6 16 9 21Q12 31 0 31T-9 21Q-6 16 -6.4 14Z'
    : 'M-9 5Q-9 0 0 0T9 5L8 12Q12 20 10 26Q8 31 0 31Q-8 31 -10 26Q-12 20 -8 12Z';
  const tread = kind === 'soft' ? 'M-5 7H5M-6 13H6M-6 19H6M-5 25H5'
    : kind === 'rubber' ? 'M-6 5H6M-6 10H6M-6 16L6 21M-6 21L6 26M6 16L-6 21M6 21L-6 26'
    : narrow ? 'M-6 8H6M-5 18H5M-6 22H6M-5 26H5'
    : lug ? 'M-6 4H6M-6 9H6M-6 14H6M-7 19H7M-7 24H7M-4 28H4'
    : 'M-6 5H6M-6 9H6M-6 17L0 19L6 17M-7 22L0 24L7 22M-5 27H5';
  return { contour, tread, fill: lug || narrow ? '#A87656' : RUBBER, width: lug ? 3 : narrow || kind === 'soft' ? 1 : 2 };
}
