/**
 * 魔法花园的花：花圃的四个阶段、单朵花、花束、一团颜料（英语屋的颜色主题用）。
 * 全部是程序生成的 SVG，不使用 id，所以同一页里放多少个都不会重名。
 */
import { FLOWERS, flowerOf, type FlowerSpec } from '../../core/home/garden';
import type { FlowerId, PlantStage } from '../../core/types';

const round = (n: number): number => Math.round(n * 10) / 10;

/** 以 (0,0) 为中心、半径约 16 的花头 */
const HEAD: Record<FlowerId, (f: FlowerSpec) => string> = {
  // 玫瑰：外圈六片 + 里圈四片 + 花心，像一层层卷起来的花瓣
  rose: (f) => {
    const ring = (n: number, dist: number, r: number, fill: string) =>
      Array.from({ length: n }, (_, i) => {
        const a = (i / n) * Math.PI * 2 - Math.PI / 2;
        return `<circle cx="${round(Math.cos(a) * dist)}" cy="${round(Math.sin(a) * dist)}" r="${r}" fill="${fill}"/>`;
      }).join('');
    return `${ring(6, 9.2, 7, f.petal)}${ring(4, 4.6, 5.4, f.deep)}<circle r="4.6" fill="${f.petal}"/><path d="M-2.6 -1.2 A3 3 0 1 1 1.6 2.4" fill="none" stroke="${f.center}" stroke-width="1.8" stroke-linecap="round"/>`;
  },
  // 郁金香：三片竖着的花瓣合成一只杯子
  tulip: (f) =>
    `<path d="M-13.5 -3 C-14.5 -20, -5 -25, -2.5 -12 C-1 -22, 1 -22, 2.5 -12 C5 -25, 14.5 -20, 13.5 -3 C10 12, -10 12, -13.5 -3 Z" fill="${f.petal}"/>` +
    `<path d="M-13.5 -3 C-14.5 -20, -5 -25, -2.5 -12 L-4 8 C-8 7, -12 3, -13.5 -3 Z" fill="${f.deep}" opacity="0.55"/>` +
    `<path d="M13.5 -3 C14.5 -20, 5 -25, 2.5 -12 L4 8 C8 7, 12 3, 13.5 -3 Z" fill="${f.center}" opacity="0.6"/>` +
    `<ellipse cy="6" rx="6" ry="2.4" fill="${f.center}"/>`,
  // 向日葵：一圈细花瓣 + 棕色花盘
  sunflower: (f) =>
    Array.from({ length: 12 }, (_, i) => {
      const a = (i / 12) * 360;
      return `<ellipse cx="0" cy="-10.6" rx="3.4" ry="6.4" transform="rotate(${a})" fill="${i % 2 ? f.petal : '#FCD34D'}" stroke="${f.deep}" stroke-width="0.9"/>`;
    }).join('') +
    `<circle r="7" fill="${f.center}"/><circle r="4.6" fill="#78350F"/><circle cx="-2" cy="-1.6" r="0.9" fill="#FDE68A"/><circle cx="2.2" cy="-0.6" r="0.9" fill="#FDE68A"/><circle cx="-0.6" cy="2.4" r="0.9" fill="#FDE68A"/><circle cx="0.8" cy="-3.4" r="0.8" fill="#FDE68A"/>`,
  // 百合：六片尖尖的白花瓣，淡紫色描边
  lily: (f) =>
    Array.from({ length: 6 }, (_, i) => {
      const a = (i / 6) * 360;
      return `<path d="M0 -2.4 C-4.6 -6, -4.8 -13.5, 0 -16.4 C4.8 -13.5, 4.6 -6, 0 -2.4 Z" transform="rotate(${a})" fill="${f.petal}" stroke="${f.deep}" stroke-width="1.3" stroke-linejoin="round"/>`;
    }).join('') +
    `<circle r="3.2" fill="${f.center}"/><circle cx="-1" cy="-1" r="0.8" fill="#F59E0B"/><circle cx="1.2" cy="0.6" r="0.8" fill="#F59E0B"/>`,
  daisy: (f) => Array.from({ length: 9 }, (_, i) =>
    `<ellipse cy="-9" rx="3.8" ry="7.4" transform="rotate(${i * 40})" fill="${f.petal}" stroke="${f.deep}" stroke-width="1"/>`,
  ).join('') + `<circle r="5.5" fill="${f.center}"/><circle cx="-1.5" cy="-1.7" r="1.6" fill="#FEF3C7"/>`,
  lavender: (f) => '<path d="M0 -18V12" stroke="#059669" stroke-width="2"/>' +
    [-15, -8, -1, 6].map((y, i) => `<ellipse cx="-4" cy="${y}" rx="${3 + i * .55}" ry="3.4" fill="${f.deep}"/><ellipse cx="4" cy="${y-1}" rx="${3 + i * .55}" ry="3.4" fill="${f.petal}"/><circle cy="${y-2}" r="2.4" fill="${f.center}"/>`).join(''),
  carnation: (f) => `<path d="M-13 7Q-18 3 -13 -1Q-18 -6 -11 -8Q-13 -14 -6 -13Q-4 -19 1 -14Q7 -18 9 -12Q16 -13 14 -6Q21 -3 15 2Q17 10 11 10Q4 15 -1 10Q-8 14 -13 7Z" fill="${f.petal}" stroke="${f.deep}" stroke-width="1.4"/><path d="M-11 1Q-5 -9 0 -3Q7 -10 11 -2M-8 6Q-3 2 0 6Q5 1 8 5" fill="none" stroke="${f.center}" stroke-width="2" stroke-linecap="round"/>`,
  bluebell: (f) => `<path d="M-6 10Q-9 -13 2 -16Q11 -16 14 -6" fill="none" stroke="#059669" stroke-width="2.2"/><path d="M5 -9Q12 -14 17 -7L19 3Q15 1 13 5Q10 1 6 3Z M-9 -4Q-4 -9 2 -4L5 6Q1 4 -2 8Q-5 4 -9 6Z" fill="${f.petal}" stroke="${f.deep}" stroke-width="1.3"/><path d="M11 -7L13 1M-4 -2L-2 4" stroke="${f.center}" stroke-width="2"/>`,
};

/** 花头：画在 (cx, cy)，r 是大概的半径 */
export function flowerHead(id: FlowerId, cx: number, cy: number, r = 16): string {
  const spec = flowerOf(id) ?? FLOWERS[0];
  return `<g transform="translate(${round(cx)} ${round(cy)}) scale(${round(r / 16)})">${HEAD[spec.id](spec)}</g>`;
}

/** 茎和两片叶子：从 (x, bottom) 长到 (x, top) */
function stem(x: number, bottom: number, top: number, lean = 0): string {
  const mid = (bottom + top) / 2;
  return (
    `<path d="M${x} ${bottom} Q${x + lean} ${mid} ${x + lean} ${top}" fill="none" stroke="#10B981" stroke-width="3.4" stroke-linecap="round"/>` +
    `<path d="M${x + lean * 0.35} ${mid + 4} C${x - 4} ${mid - 2}, ${x - 13} ${mid - 3}, ${x - 15} ${mid + 7} C${x - 8} ${mid + 11}, ${x - 2} ${mid + 9}, ${x + lean * 0.35} ${mid + 4} Z" fill="#34D399" stroke="#059669" stroke-width="1.2"/>` +
    `<path d="M${x + lean * 0.6} ${mid - 5} C${x + 4} ${mid - 11}, ${x + 13} ${mid - 13}, ${x + 15} ${mid - 3} C${x + 8} ${mid + 2}, ${x + 2} ${mid}, ${x + lean * 0.6} ${mid - 5} Z" fill="#6EE7B7" stroke="#059669" stroke-width="1.2"/>`
  );
}

/** 一朵带茎的完整的花（64×80） */
export function renderFlowerSVG(id: FlowerId, size = 64): string {
  return `<svg width="${size}" height="${Math.round(size * 1.25)}" viewBox="0 0 64 80" xmlns="http://www.w3.org/2000/svg" class="flower-svg" role="img" aria-label="${(flowerOf(id) ?? FLOWERS[0]).zh}">${stem(32, 77, 38)}${flowerHead(id, 32, 24, 15)}</svg>`;
}

/** 一团颜料：英语屋的颜色主题 */
export function renderPaintSVG(color: string, size = 64): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" class="paint-svg" aria-hidden="true">
    <ellipse cx="32" cy="54" rx="20" ry="5" fill="rgba(0,0,0,0.08)"/>
    <path d="M12 44 C6 34, 12 22, 22 20 C24 12, 36 8, 44 14 C54 18, 58 30, 52 38 C56 46, 46 54, 36 50 C28 56, 16 54, 12 44 Z" fill="${color}" stroke="#FFFFFF" stroke-width="2.6" stroke-linejoin="round"/>
    <path d="M20 28 C22 22, 30 18, 36 20" fill="none" stroke="#FFFFFF" stroke-width="3.4" stroke-linecap="round" opacity="0.75"/>
    <circle cx="46" cy="36" r="3" fill="#FFFFFF" opacity="0.7"/>
  </svg>`;
}

const NEW_SEEDS: Partial<Record<FlowerId, string>> = {
  daisy: '<path d="M48 84Q50 76 58 77Q60 83 54 85Z" fill="#A16207" stroke="#78350F"/><path d="M51 83L56 79" stroke="#FDE68A"/>',
  lavender: '<ellipse cx="51" cy="81" rx="3.4" ry="2.2" transform="rotate(-28 51 81)" fill="#7C3AED"/><ellipse cx="57" cy="83" rx="2.8" ry="1.8" fill="#A78BFA"/>',
  carnation: '<path d="M49 79Q57 75 59 81Q56 88 49 84L53 82Z" fill="#7F1D1D" stroke="#BE123C"/>',
  bluebell: '<path d="M49 82L53 77L58 81L55 85Z" fill="#1D4ED8" stroke="#60A5FA"/><circle cx="62" cy="82" r="2.1" fill="#2563EB"/>',
};

const NEW_BUDS: Partial<Record<FlowerId, (f: FlowerSpec) => string>> = {
  daisy: (f) => `<ellipse cx="60" cy="47" rx="5.4" ry="4.5" fill="${f.petal}" stroke="${f.deep}" stroke-width="1.2"/>`,
  lavender: (f) => `<path d="M57 50Q54 44 60 39Q66 44 63 50Z" fill="${f.petal}" stroke="${f.deep}" stroke-width="1.2"/>`,
  carnation: (f) => `<path d="M56 49Q52 44 56 42Q60 38 64 42Q68 44 64 49Z" fill="${f.petal}" stroke="${f.deep}" stroke-width="1.2"/>`,
  bluebell: (f) => `<path d="M58 49Q58 43 63 42Q67 43 68 48L63 50Z" fill="${f.petal}" stroke="${f.deep}" stroke-width="1.2"/>`,
};

const SOIL = '<ellipse cx="60" cy="86" rx="46" ry="12" fill="#D6A276" stroke="#B47252" stroke-width="2"/><ellipse cx="60" cy="84" rx="34" ry="7" fill="#C98A5B" opacity="0.55"/>';

/**
 * 花圃的一块地（120×104）：
 * 0 空地（撒好的小坑）／1 刚播种（冒出一点小芽）／2 发芽（两片叶子）／3 开花，可以采摘
 */
export function renderPlotSVG(id: FlowerId | null, stage: PlantStage, width = 120): string {
  let plant = '';
  const spec = flowerOf(id);
  if (id && stage === 1) {
    plant = '<path d="M60 82 Q60 74 60 70" stroke="#10B981" stroke-width="3.4" stroke-linecap="round"/><ellipse cx="54" cy="68" rx="7" ry="3.6" transform="rotate(-24 54 68)" fill="#6EE7B7"/><ellipse cx="66" cy="68" rx="7" ry="3.6" transform="rotate(24 66 68)" fill="#34D399"/>' + (NEW_SEEDS[id] ?? '<circle cx="54" cy="82" r="5" fill="#92400E"/><circle cx="52.4" cy="80.6" r="1.3" fill="#FDE68A"/>');
  } else if (id && stage === 2) {
    plant = '<path d="M60 82 Q60 62 60 50" stroke="#10B981" stroke-width="4" stroke-linecap="round"/><ellipse cx="48" cy="60" rx="12" ry="6" transform="rotate(-24 48 60)" fill="#34D399" stroke="#059669" stroke-width="1.2"/><ellipse cx="72" cy="58" rx="12" ry="6" transform="rotate(24 72 58)" fill="#6EE7B7" stroke="#059669" stroke-width="1.2"/>' + (spec && NEW_BUDS[id]?.(spec) || '<circle cx="60" cy="47" r="5" fill="#F9A8D4"/>');
  } else if (id && stage === 3) {
    plant = `${stem(60, 84, 44, 2)}${flowerHead(id, 62, 30, 17)}`;
  } else {
    plant = '<ellipse cx="60" cy="82" rx="10" ry="4.5" fill="#B47252"/><ellipse cx="60" cy="81" rx="6.5" ry="2.6" fill="#9C6446"/>';
  }
  return `<svg width="${width}" height="${Math.round((width * 104) / 120)}" viewBox="0 0 120 104" xmlns="http://www.w3.org/2000/svg" class="plot-svg plot-stage-${id ? stage : 0}" aria-hidden="true">${SOIL}${plant}</svg>`;
}

/** 花篮里每种花的数量；只画数量大于 0 的 */
export type FlowerCounts = Partial<Record<FlowerId, number>>;

/**
 * 一束包好的花（120×140）。最多画 12 朵：玫瑰、郁金香、向日葵、百合按数量轮流往花束里加。
 * 一朵都没有时画一只空花篮。
 */
export function renderBouquetSVG(counts: FlowerCounts, size = 140): string {
  const want = FLOWERS.map((f) => Math.min(12, Math.max(0, Math.trunc(counts[f.id] ?? 0))));
  const total = want.reduce((n, v) => n + v, 0);
  const limit = Math.min(12, total);
  // 按比例轮流放：每种花在花束里占的朵数和它在花篮里的比例一样，放满为止
  const order: FlowerId[] = [];
  for (let guard = 0; guard < 12 && order.length < limit; guard++) {
    for (const [i, f] of FLOWERS.entries()) {
      const share = (want[i] / total) * limit;
      if (order.length < limit && order.filter((id) => id === f.id).length < Math.ceil(share - 1e-9)) order.push(f.id);
    }
  }
  // 花头从下往上排成一个扇形
  const ROWS: Array<[number, number]> = [
    [60, 70],
    [42, 62], [78, 62],
    [26, 50], [60, 52], [94, 50],
    [36, 36], [84, 36],
    [18, 24], [60, 26], [102, 24],
    [48, 12], [72, 12],
  ];
  const stems = order.map((_, i) => {
    const [x, y] = ROWS[i];
    return `<path d="M60 112 Q${(60 + x) / 2} ${(112 + y) / 2} ${x} ${y + 10}" fill="none" stroke="#10B981" stroke-width="2.6" stroke-linecap="round"/>`;
  });
  const heads = order.map((id, i) => flowerHead(id, ROWS[i][0], ROWS[i][1], 12.5)).join('');
  const wrap =
    '<path d="M34 86 L86 86 L74 132 L46 132 Z" fill="#FFF7ED" stroke="#F9A8D4" stroke-width="2.2" stroke-linejoin="round"/>' +
    '<path d="M34 86 L60 96 L86 86" fill="none" stroke="#F9A8D4" stroke-width="2"/>' +
    '<path d="M60 108 C50 100, 46 112, 60 114 C74 112, 70 100, 60 108 Z" fill="#F472B6"/><circle cx="60" cy="111" r="2.6" fill="#FDE047"/>';
  const empty =
    '<ellipse cx="60" cy="116" rx="34" ry="9" fill="#FDBA74" stroke="#EA580C" stroke-width="2"/>' +
    '<path d="M28 84 L92 84 L86 116 L34 116 Z" fill="#FDE2C8" stroke="#B45309" stroke-width="2.2" stroke-linejoin="round"/>' +
    '<path d="M40 84 C40 68, 80 68, 80 84" fill="none" stroke="#B45309" stroke-width="3"/>' +
    '<path d="M34 96 L86 96 M34 106 L86 106" stroke="#FDBA74" stroke-width="2"/>';
  return `<svg width="${size}" height="${Math.round((size * 140) / 120)}" viewBox="0 0 120 140" xmlns="http://www.w3.org/2000/svg" class="bouquet-svg${total ? '' : ' is-empty'}" role="img" aria-label="${total ? '花束' : '空花篮'}">${total ? `${stems.join('')}${wrap}${heads}` : empty}</svg>`;
}
