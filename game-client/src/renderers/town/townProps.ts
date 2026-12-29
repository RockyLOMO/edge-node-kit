/**
 * 小镇公共景观资产（41 号 §4.3 / §10.3，43 号住宅与公交预留，48 号公交站务与公园景观灯）：
 * 树、花坛、灌木、长椅、路灯、指示牌、花箱、围栏、喷泉、垃圾桶、营业牌、草花丛、
 * 公交线路牌、候车雨棚、蘑菇灯、星星灯、树上串灯的参数化 SVG。
 *
 * - 每种资产是 <defs> 里的一个母版，实例是 <use>；同一款美术全镇复用，实例只有稳定 ID、坐标、朝向和变体；
 * - 输入全部来自 core/scene/townProps.ts 的实例表，这里不认识任何具体坐标；
 * - 夜间发光的部分（灯罩、窗灯、光池）单独输出到灯光层，由同一个 CSS 变量驱动，不逐盏改 DOM；
 *   48 号的公园景观灯与公交 / 车库灯光同理（townParkLightLayerMarkup / busArt.ts），一律不用 feGaussianBlur。
 * renderer 只输出美术，不做碰撞、寻路或计时。
 */
import { svgUid } from '../uid';
import { TOWN_BUILDINGS, TOWN_BUS_STOPS, TOWN_CAMERA_VIEW_H, type ShelterMotif } from '../../core/scene/town/townLayout';
import { BUS_STOP_SEEDS } from '../../core/scene/bus_company/busContracts';
import { BUS_BOARD_FACE_OFFSET_X, BUS_COMPANY_SOFT_RESERVE } from '../../core/scene/town/townProps';
import { busRoutesAt, isParkLamp, parkLampLightPos, townBenchLayout, townProps, type TownPropDef } from '../../core/scene/town/townProps';
import { townClockBadge, townFacadeArt, type BuildingLightKind } from './townFacades';
import { streetArt } from './townLifeArt';
import { busArtSymbols, busCompanyLightMarkup } from '../bus_company/busArt';

const f1 = (v: number): string => (Math.round(v * 10) / 10).toString();

/** 五角星路径（星星灯的灯头） */
const starPath = (cx: number, cy: number, r: number, fill: string, line: string): string => {
  const s = r * 0.42;
  const pts = [[0, -r], [s, -s], [r, 0], [s, s], [0, r], [-s, s], [-r, 0], [-s, -s]].map(([x, y]) => `${f1(cx + x)} ${f1(cy + y)}`);
  return `<path d="M${pts.join('L')}Z" fill="${fill}" stroke="${line}" stroke-width="1.6" stroke-linejoin="round"/>`;
};

/** 公园蘑菇灯的三种灯罩配色（奶油 / 粉 / 青）与星星灯的两种（金 / 淡粉） */
const MUSHROOM_CAPS = [['#FFF1C9', '#E0B86A'], ['#FBCFE8', '#EC4899'], ['#A5F3FC', '#0891B2']] as const;
const STAR_FILLS = [['#FDE047', '#D97706'], ['#FBCFE8', '#DB2777']] as const;
/** 灯光层用的渐变（定义在 busArt.ts 的 busArtSymbols）：同一种颜色全镇复用同一个渐变 */
const MUSHROOM_GLOW = ['twp_park_cream', 'twp_park_pink', 'twp_park_cyan'] as const;
const FOUNTAIN_GLOW = ['twp_park_cyan', 'twp_park_pink', 'twp_park_gold'] as const;
const STAR_GLOW = ['twp_park_gold', 'twp_park_pink'] as const;
const WARM_GLOW = 'twp_park_warm';

/**
 * 树上串灯的 4 颗灯珠（相对树冠中心）：暖白与淡彩相间，挂在树冠外缘的一条弧线上。
 * 树里的灯珠（y 排序层）和它们的光晕（灯光层）用同一张表，位置永远一致。
 */
export const TREE_STRING_BULBS: ReadonlyArray<readonly [number, number, string]> = [
  [-30, 8, '#FFF7D6'], [-10, -18, '#FBCFE8'], [16, 2, '#BAE6FD'], [34, -22, '#FDE68A'],
];

const petalFlower = (cx: number, cy: number, r: number, fill: string, center: string): string =>
  `<g>${[0, 72, 144, 216, 288].map((deg) => `<circle cx="${f1(cx + r * Math.cos((deg * Math.PI) / 180))}" cy="${f1(cy + r * 0.7 * Math.sin((deg * Math.PI) / 180))}" r="${f1(r * 0.78)}" fill="${fill}"/>`).join('')}<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r * 0.6)}" fill="${center}"/></g>`;

const SHADE_GREENS = [
  ['#86EFAC', '#4ADE80', '#34D399'],
  ['#A7F3D0', '#6EE7B7', '#34D399'],
  ['#BEF264', '#84CC16', '#4ADE80'],
  ['#86EFAC', '#5EEAD4', '#2DD4BF'],
] as const;
const BLOSSOM_PINKS = [
  ['#FBCFE8', '#F9A8D4', '#F472B6'],
  ['#FDE68A', '#FBCFE8', '#F9A8D4'],
  ['#E9D5FF', '#F5D0FE', '#E879F9'],
  ['#FED7AA', '#FDBA74', '#FB7185'],
] as const;
const FLOWER_COLORS = [
  ['#F472B6', '#FDE047', '#FFFFFF'],
  ['#C084FC', '#38BDF8', '#FDE047'],
  ['#FB7185', '#FDE047', '#A78BFA'],
  ['#34D399', '#FDE047', '#FBCFE8'],
] as const;

function treeSymbols(): string {
  let out = '';
  for (let v = 0; v < 4; v++) {
    for (const kind of ['shade', 'blossom'] as const) {
      const palette = kind === 'shade' ? SHADE_GREENS[v] : BLOSSOM_PINKS[v];
      const sway = (v % 2 ? 1 : -1) * 4;
      const flowers =
        kind === 'blossom'
          ? [[-34, -78], [-10, -112], [24, -104], [40, -82], [-4, -84], [14, -126], [-26, -100], [34, -122]]
            .map(([x, y], i) => petalFlower(x + (i % 2 ? 3 : -2), y, 5.4, '#FFFFFF', i % 2 ? '#FDE047' : '#FBBF24'))
            .join('')
          : [[-30, -88], [8, -118], [30, -92], [-8, -74], [20, -78]]
            .map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="6" fill="${i % 2 ? 'rgba(255,255,255,0.5)' : 'rgba(21,128,61,0.32)'}"/>`)
            .join('');
      // 76 号绘本树冠：左上柔亮月牙高光面 + 右下柔暗弧（纹理在 Pixi 里恒全不透明，遮挡淡出只改精灵 alpha）
      out += `<g id="twp_${kind}_${v}_base">
          <ellipse cx="0" cy="1" rx="25" ry="8" fill="rgba(60,80,50,0.2)"/>
          <path d="M-5.5 1C-6 -20 -10 -40 -4 -60L6 -60C11 -40 7 -20 6.5 1Z" fill="#B9805A" stroke="#7C4A2A" stroke-width="1.6"/>
          <path d="M-4 -42C-14 -50 -18 -56 -21 -64M5 -46C14 -52 17 -58 20 -64" stroke="#8B5A2B" stroke-width="4.4" stroke-linecap="round" fill="none"/>
        </g>
        <g id="twp_${kind}_${v}_top">
          <circle cx="${-30 + sway}" cy="-80" r="30" fill="${palette[0]}"/>
          <circle cx="${32 - sway}" cy="-82" r="30" fill="${palette[0]}"/>
          <circle cx="${sway}" cy="-108" r="36" fill="${palette[1]}"/>
          <circle cx="-16" cy="-86" r="25" fill="${palette[2]}" opacity="0.9"/>
          <circle cx="18" cy="-88" r="24" fill="${palette[2]}" opacity="0.9"/>
          <path d="M${-52 + sway} -76A28 28 0 0 1 ${-18 + sway} -106A34 34 0 0 0 ${-52 + sway} -76Z" fill="#FFFFFF" opacity="0.55"/>
          <path d="M${-18 + sway} -130A34 34 0 0 1 ${22 + sway} -124A40 40 0 0 0 ${-18 + sway} -130Z" fill="#FFFFFF" opacity="0.5"/>
          <path d="M${48 - sway} -94A30 30 0 0 1 ${14 - sway} -56A34 34 0 0 0 ${48 - sway} -94Z" fill="${palette[2]}" opacity="0.42"/>
          <path d="M${24} -112A34 34 0 0 1 ${-14} -74A40 40 0 0 0 ${24} -112Z" fill="${palette[2]}" opacity="0.32"/>
          <circle cx="${-14 + sway}" cy="-120" r="7" fill="#FFFFFF" opacity="0.5"/>
          <circle cx="${10 + sway}" cy="-128" r="4.5" fill="#FFFFFF" opacity="0.38"/>
          ${flowers}
          <g class="tw-snow-cap">
            <ellipse cx="${-30 + sway}" cy="-94" rx="20" ry="9" fill="#FFFFFF"/>
            <ellipse cx="${32 - sway}" cy="-96" rx="20" ry="9" fill="#FFFFFF"/>
            <ellipse cx="${sway}" cy="-126" rx="26" ry="11" fill="#FFFFFF"/>
          </g>
        </g>`;
    }
  }
  return out;
}

function flowerbedFlowers(variant: number, xs: readonly number[]): string {
  const colors = FLOWER_COLORS[variant % 4];
  return xs
    .map((x, i) => {
      const c = colors[i % 3];
      return `<path d="M${x} -8V1" stroke="#4ADE80" stroke-width="1.8"/><ellipse cx="${x + 3}" cy="-2" rx="3" ry="1.6" fill="#4ADE80" transform="rotate(-30 ${x + 3} -2)"/>${petalFlower(x, -10, 4.6, c, '#FDE047')}`;
    })
    .join('');
}

function smallSymbols(): string {
  let shrubs = '';
  for (let v = 0; v < 4; v++) {
    const [a, b] = SHADE_GREENS[(v + 1) % 4];
    shrubs += `<g id="twp_shrub_${v}">
        <ellipse cx="0" cy="1" rx="17" ry="5" fill="rgba(60,80,50,0.18)"/>
        <circle cx="-9" cy="-8" r="9" fill="${a}"/><circle cx="9" cy="-8" r="9" fill="${a}"/><circle cx="0" cy="-15" r="10.5" fill="${b}"/>
        <circle cx="-3" cy="-19" r="3" fill="#FFFFFF" opacity="0.4"/>${v % 2 ? petalFlower(6, -12, 3.4, '#FFFFFF', '#FDE047') + petalFlower(-8, -8, 3.2, '#F9A8D4', '#FDE047') : ''}
      </g>`;
  }
  let planters = '';
  for (let v = 0; v < 4; v++) {
    planters += `<g id="twp_planter_${v}">
        <ellipse cx="0" cy="1" rx="17" ry="4.4" fill="rgba(60,80,50,0.18)"/>
        <path d="M-16 -12H16L14 0H-14Z" fill="#C98A5B" stroke="#8B5A2B" stroke-width="1.5"/>
        <path d="M-15 -8H15" stroke="#A9704A" stroke-width="1.4"/>
        <ellipse cx="0" cy="-13" rx="16" ry="3.4" fill="#6B4F3A"/>
      </g>
      <g id="twp_planter_stems_${v}">
        ${[-11, -4, 3, 10].map((x, i) => `<path d="M${x} -13v-6" stroke="#4ADE80" stroke-width="1.6"/>${petalFlower(x, -21, 4, FLOWER_COLORS[v][i % 3], '#FDE047')}`).join('')}
      </g>`;
  }
  let grass = '';
  for (let v = 0; v < 4; v++) {
    const bloom = v === 3 ? '' : petalFlower(6, -11, 3.4, FLOWER_COLORS[v][v % 3], '#FDE047') + (v === 1 ? petalFlower(-7, -9, 3, '#FFFFFF', '#FDE047') : '');
    grass += `<g id="twp_grass_${v}">
        <path d="M-8 0C-9 -7 -6 -11 -3 -13M0 0C0 -8 1 -12 3 -15M7 0C8 -6 7 -9 9 -11" stroke="#4ADE80" stroke-width="2" stroke-linecap="round" fill="none"/>
        <path d="M-4 0C-5 -5 -3 -8 -1 -9M4 0C4 -4 5 -6 6 -7" stroke="#86EFAC" stroke-width="1.8" stroke-linecap="round" fill="none"/>${bloom}
      </g>`;
  }
  return `${shrubs}${planters}${grass}`;
}

/** 48 号的站务与公园景观灯母版：线路牌的杆、候车雨棚、蘑菇灯 ×3、星星灯 ×2（线路牌的牌面按线路逐块画，见 routeBoardMarkup） */
function transitSymbols(): string {
  let mushrooms = '';
  MUSHROOM_CAPS.forEach(([cap, line], v) => {
    mushrooms += `<g id="twp_mushroom_${v}">
        <ellipse cx="0" cy="1" rx="11" ry="4" fill="rgba(60,80,50,0.2)"/>
        <path d="M-4 0L-3 -15H3L4 0Z" fill="#FFF7E6" stroke="#D9C7A8" stroke-width="1.2"/>
        <path d="M-19 -14Q-19 -31 0 -32Q19 -31 19 -14Q0 -9 -19 -14Z" fill="${cap}" stroke="${line}" stroke-width="1.6" stroke-linejoin="round"/>
        <circle cx="-8" cy="-23" r="3.2" fill="#FFFFFF" opacity="0.85"/><circle cx="7" cy="-25" r="2.6" fill="#FFFFFF" opacity="0.85"/><circle cx="12" cy="-18" r="1.9" fill="#FFFFFF" opacity="0.8"/>
      </g>`;
  });
  let stars = '';
  STAR_FILLS.forEach(([fill, line], v) => {
    stars += `<g id="twp_star_${v}">
        <ellipse cx="0" cy="1" rx="10" ry="3.8" fill="rgba(60,80,50,0.2)"/>
        <rect x="-2.4" y="-46" width="4.8" height="46" rx="2" fill="#94A3B8"/>
        <path d="M-6 -8H6" stroke="#64748B" stroke-width="2.4" stroke-linecap="round"/>
        ${starPath(0, -54, 13, fill, line)}<circle cx="0" cy="-54" r="2.6" fill="#FFFFFF"/>
      </g>`;
  });
  return `${mushrooms}${stars}
  <g id="twp_route_board">
    <ellipse cx="0" cy="1" rx="9" ry="3.4" fill="rgba(60,60,70,0.22)"/>
    <rect x="-2.4" y="-58" width="4.8" height="58" rx="2" fill="#64748B"/>
  </g>
  <g id="twp_bus_shelter">
    <ellipse cy="1" rx="56" ry="5" fill="#493c52" opacity=".17"/>
    <path d="M-56-4H-40V1H-56ZM40-4H56V1H40Z" fill="#475569" stroke="#34465e" stroke-width="1.3" stroke-linejoin="round"/>
    <path d="M-51-57H-45V-4H-51ZM45-57H51V-4H45Z" stroke="currentColor" stroke-width="1.7"/>
    <path d="M-49-50V-7M47-50V-7" stroke="#fff9e5" opacity=".8" stroke-width="1.4"/>
    <path d="M-45-27H45V-6H-45Z" fill="#fff9ed" stroke="currentColor" stroke-width="1.8"/>
    <path d="M-44-25H44M-44-7H44" stroke="currentColor" stroke-opacity=".23" stroke-width="2.3"/>
    <path d="M-62-56Q-60-61-48-64Q0-72 48-64Q60-61 62-56L58-46Q0-55-58-46Z" fill="#abe6fa" fill-opacity=".39" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>
    <path d="M-36-61L-30-50M-12-63L-9-51M12-63L9-51M36-61L30-50" stroke="#fff" opacity=".75" stroke-width="1.5"/>
    <path d="M-62-55Q-62-61-48-64Q0-72 48-64Q62-61 62-55L61-51Q52-57 44-58Q0-64-44-58Q-52-57-61-51Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>
    <path d="M-53-61Q0-71 53-61" fill="none" stroke="#fff8de" stroke-width="1.7" stroke-linecap="round" opacity=".75"/>
    <path class="tw-snow-roof" d="M-56-61Q0-74 56-61" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round"/>
  </g>
  ${Object.entries(SHELTER_TRIM).map(([id, trim]) => `<g id="twp_shelter_${id}" stroke-linecap="round" stroke-linejoin="round">
    <circle r="11.5" fill="#fff9e7" stroke="${trim.rim}" stroke-width="1.8"/>${trim.emblem}
  </g>`).join('')}
  <g id="twp_animal_shelter">
    <ellipse cx="0" cy="4" rx="70" ry="13" fill="rgba(60,70,50,0.2)"/>
    <!-- 干爽的木地板与背墙（容量 2 只小动物） -->
    <rect x="-60" y="-44" width="120" height="44" rx="6" fill="#FDE6C4" stroke="#B45309" stroke-width="2.2"/>
    <rect x="-52" y="-38" width="104" height="36" rx="5" fill="#7C4A2A" opacity="0.72"/>
    <ellipse cx="0" cy="-4" rx="46" ry="8" fill="#F5D0A9"/>
    <!-- 拱形大开口 + 两侧护板 -->
    <path fill-rule="evenodd" d="M-62 -46H62V0H-62ZM-38 0V-24A16 14 0 0 1 38 -24V0Z" fill="#FCD9A8" stroke="#FFFFFF" stroke-width="2.4" stroke-linejoin="round"/>
    <!-- 温暖斜屋顶（144×80） -->
    <path d="M-72 -44L0 -80L72 -44Z" fill="#F9A8D4" stroke="#FFFFFF" stroke-width="3" stroke-linejoin="round"/>
    <path d="M-58 -48L0 -74L58 -48" fill="none" stroke="#FBCFE8" stroke-width="2.6" stroke-linejoin="round"/>
    <circle cx="0" cy="-58" r="5" fill="#FFFDF7"/>
    <circle cx="-6" cy="-63" r="2.2" fill="#FFFDF7"/><circle cx="0" cy="-65" r="2.2" fill="#FFFDF7"/><circle cx="6" cy="-63" r="2.2" fill="#FFFDF7"/>
    <path class="tw-snow-roof" d="M-66 -46L0 -77L66 -46" fill="none" stroke="#FFFFFF" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
  </g>`;
}

/** The posts, seat and feet use the same horizontal plank and contact height as the two actor slots. */
function benchSymbols(north: boolean): string {
  const { solid, surfaceY, seats } = townBenchLayout(north);
  const half = solid.w / 2;
  const post = half - 4;
  const bottom = solid.y + solid.h;
  const legs = bottom - surfaceY - 2;
  const rear = north ? 6 : -5;
  const back = `<g data-bench-part="backrest" transform="translate(0 ${rear})">
    ${[-1, 1].map(sign => `<path d="M${post * sign} -20V${legs - rear}" stroke="#536579" stroke-width="3.4" stroke-linecap="round"/>`).join('')}
    ${[-21, -11].map((y, i) => `<g transform="translate(0 ${y})">
      <rect x="${-half + 1}" width="${solid.w - 2}" height="8.6" rx="2.4" fill="${i ? '#eb9342' : '#f4a757'}" stroke="#995127" stroke-width="1.5"/>
      <path d="M${-post + 4} 1.8H${post - 4}" stroke="#ffcf87" stroke-width="1.3" stroke-linecap="round"/>
      ${[-post, post].map(x => `<circle cx="${x}" cy="4.4" r="1.2" fill="#f6f0df" stroke="#936044" stroke-width=".7"/>`).join('')}
    </g>`).join('')}
  </g>`;
  return `<g id="${north ? 'twp_bench_north' : 'twp_bench'}">
    <ellipse cy="${bottom - 1}" rx="${half + 1}" ry="5" fill="#493244" opacity=".17"/>
    <g transform="translate(0 ${surfaceY})">
      ${north ? '' : back}
      ${[-post, post].map(x => `<path d="M${x} 5V${legs}" stroke="#536579" stroke-width="4.1" stroke-linecap="round"/>
        <path d="M${x - 2} ${legs}h4" stroke="#344762" stroke-width="2.5" stroke-linecap="round"/>`).join('')}
      <g data-bench-part="seat" stroke="#995127" stroke-linejoin="round">
        <path d="M${-half} 5h${solid.w}v3q0 1-2 1H${-half + 2}q-2 0-2-1Z" fill="#d47633" stroke-width="1.6"/>
        <path d="M${-post} -5H${post}L${half} 5H${-half}Z" fill="#ffbb66" stroke-width="1.7"/>
        <path d="M${-half + 2} 0H${half - 2}" stroke="#c27036" stroke-width="1.3"/>
        <path d="M${-half + 3} 3H${half - 3}" stroke="#ffdfa1" stroke-width="1.4"/>
      </g>
      ${seats.map(x => `<path d="M${x - 6} -2h12" stroke="#ffd692" stroke-width="1.3" stroke-linecap="round"/>`).join('')}
    </g>
  </g>${north ? `<g id="twp_bench_back" transform="translate(0 ${surfaceY})">${back}</g>` : ''}`;
}

const SYMBOLS_CORE = `
  <g id="twp_bed_round">
    <ellipse cx="0" cy="1" rx="33" ry="13" fill="#C9B79A" stroke="#8D7B62" stroke-width="1.8"/>
    <ellipse cx="0" cy="-2" rx="29" ry="10" fill="#8B6B4A"/>
    ${flowerbedFlowers(0, [-21, -10, 1, 12, 21])}
  </g>
  <g id="twp_bed_long">
    <rect x="-38" y="-12" width="76" height="14" rx="7" fill="#C9B799" stroke="#8D7B62" stroke-width="1.8"/>
    <rect x="-34" y="-13" width="68" height="8" rx="4" fill="#8B6B4A"/>
  </g>
  <g id="twp_bed_long_stems">
    <path d="M-30 -13v-7M-10 -13v-9M10 -13v-8M30 -13v-7" stroke="#4ADE80" stroke-width="1.8"/>
  </g>
  ${benchSymbols(false)}
  ${benchSymbols(true)}
  <g id="twp_lamp_post">
    <ellipse cx="0" cy="1" rx="13" ry="5" fill="rgba(60,60,70,0.24)"/>
    <path d="M-7 0H7L5 -7H-5Z" fill="#475569"/>
    <rect x="-2.6" y="-92" width="5.2" height="86" rx="2" fill="#64748B"/>
    <path d="M0 -90C0 -101 8 -104 14 -104" stroke="#64748B" stroke-width="4.4" stroke-linecap="round" fill="none"/>
    <path d="M7 -104H21L18 -96H10Z" fill="#475569"/>
  </g>
  <g id="twp_lamp_lit">
    <ellipse cx="14" cy="-95.5" rx="4" ry="2" fill="#FFE9A8"/>
    <circle cx="14" cy="-96" r="12" fill="#FFE9A8" opacity="0.35"/>
  </g>
  <g id="twp_bin">
    <ellipse cx="0" cy="1" rx="9" ry="3.4" fill="rgba(60,60,70,0.2)"/>
    <path d="M-7 -2L-8 -14H8L7 -2Z" fill="#34D399" stroke="#047857" stroke-width="1.5"/>
    <rect x="-9" y="-17" width="18" height="4.5" rx="2" fill="#047857"/>
    <path d="M-3 -11V-5M3 -11V-5" stroke="#047857" stroke-width="1.4" stroke-linecap="round"/>
  </g>
  <g id="twp_signpost">
    <ellipse cx="0" cy="1" rx="9" ry="3.4" fill="rgba(60,60,70,0.22)"/>
    <rect x="-2.6" y="-62" width="5.2" height="62" rx="2" fill="#8B5A2B"/>
    <circle cx="0" cy="-64" r="4" fill="#FDE047" stroke="#B45309" stroke-width="1.2"/>
  </g>
  <g id="twp_mailbox">
    <ellipse cx="0" cy="1" rx="7" ry="2.6" fill="rgba(60,60,70,0.22)"/>
    <rect x="-1.6" y="-20" width="3.2" height="20" rx="1.4" fill="#8B5A2B"/>
    <path d="M-8 -30L0 -37L8 -30V-19H-8Z" fill="#3B82F6" stroke="#1E3A8A" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M-8 -30L0 -37L8 -30" fill="#60A5FA" stroke="#1E3A8A" stroke-width="1.4" stroke-linejoin="round"/>
    <rect x="-4.5" y="-25.5" width="9" height="2" rx="1" fill="#1E3A8A"/>
  </g>
  <g id="twp_mailbox_bank">
    <ellipse cx="0" cy="1" rx="44" ry="4" fill="rgba(60,60,70,0.22)"/>
    <rect x="-40" y="-5" width="5" height="6" fill="#64748B"/><rect x="35" y="-5" width="5" height="6" fill="#64748B"/>
    <rect x="-42" y="-36" width="84" height="32" rx="4" fill="#3B82F6" stroke="#1E3A8A" stroke-width="1.6"/>
  </g>
  <g id="twp_mailbox_cell">
    <rect x="-8.5" y="-5.5" width="17" height="11" rx="1.6" fill="#BFDBFE" stroke="#1E3A8A" stroke-width="1"/>
    <rect x="-6" y="-1.5" width="9" height="1.8" rx=".9" fill="#1E3A8A"/>
    <circle cx="5.5" cy="1" r="1.4" fill="#FBBF24" stroke="#92521D" stroke-width=".5"/>
  </g>
  <g id="twp_bus_stop">
    <ellipse cx="0" cy="1" rx="9" ry="3.4" fill="rgba(60,60,70,0.22)"/>
    <rect x="-2.4" y="-78" width="4.8" height="78" rx="2" fill="#64748B"/>
    <rect x="-20" y="-102" width="40" height="26" rx="5" fill="#FDE047" stroke="#B45309" stroke-width="2"/>
    <rect x="-20" y="-102" width="40" height="8" rx="4" fill="#B45309"/>
    <text x="0" y="-88" text-anchor="middle" font-size="7.4" font-weight="900" fill="#B45309" font-family="var(--font-cute)" data-artwork-text="true">BUS</text>
    <path d="M-13 -81h26v6h-26Z" fill="#B45309"/><circle cx="-7" cy="-74" r="2.6" fill="#FFFDF9" stroke="#B45309" stroke-width="1"/><circle cx="7" cy="-74" r="2.6" fill="#FFFDF9" stroke="#B45309" stroke-width="1"/>
  </g>
  <g id="twp_fountain">
    <ellipse cx="0" cy="4" rx="84" ry="22" fill="rgba(40,90,120,0.2)"/>
    <ellipse cx="0" cy="0" rx="80" ry="30" fill="#E2E8F0" stroke="#94A3B8" stroke-width="2.4"/>
    <ellipse cx="0" cy="-4" rx="70" ry="24" fill="url(#twp_pool)"/>
    <ellipse cx="0" cy="-6" rx="70" ry="24" fill="none" stroke="#FFFFFF" stroke-width="1.6" opacity="0.5"/>
    <ellipse cx="-24" cy="-10" rx="20" ry="6" fill="none" stroke="#FFFFFF" stroke-width="1.4" opacity="0.5"/>
    <ellipse cx="30" cy="-2" rx="14" ry="4" fill="none" stroke="#FFFFFF" stroke-width="1.4" opacity="0.45"/>
    <path d="M-10 -6H10L7 -54H-7Z" fill="#CBD5E1" stroke="#64748B" stroke-width="1.8"/>
    <ellipse cx="0" cy="-56" rx="22" ry="6" fill="#E2E8F0" stroke="#94A3B8" stroke-width="1.8"/>
    <g class="tw-fountain-jets" fill="none" stroke="#BAE6FD" stroke-width="3" stroke-linecap="round">
      <path d="M-14 -56C-30 -70 -38 -62 -44 -46"/><path d="M14 -56C30 -70 38 -62 44 -46"/><path d="M0 -62C0 -84 -8 -88 -18 -92"/>
    </g>
    <path d="M0 -104L4.6 -91.4L18 -90L8 -80.8L11 -68L0 -74.6L-11 -68L-8 -80.8L-18 -90L-4.6 -91.4Z" fill="#FDE047" stroke="#D97706" stroke-width="2" stroke-linejoin="round"/>
  </g>
  <radialGradient id="twp_pool" cx="50%" cy="40%" r="60%">
    <stop offset="0%" stop-color="#BAE6FD"/><stop offset="100%" stop-color="#7DD3FC"/>
  </radialGradient>
  <radialGradient id="twp_glow" cx="50%" cy="50%" r="50%">
    <stop offset="0%" stop-color="#FFE9A8" stop-opacity="0.78"/>
    <stop offset="55%" stop-color="#FFD98A" stop-opacity="0.4"/>
    <stop offset="100%" stop-color="#FFD98A" stop-opacity="0"/>
  </radialGradient>`;

let symbolCache: string | null = null;

/** 全部公共景观母版（放进场景 SVG 的 <defs>，用 <use> 引用；不用 <symbol>，免得实例被拉到视口大小） */
export function townPropSymbols(): string {
  if (!symbolCache) symbolCache = `${treeSymbols()}${smallSymbols()}${SYMBOLS_CORE}${transitSymbols()}${busArtSymbols()}`;
  return symbolCache;
}

/** 指示牌牌面的底色（上、下两块） */
const SIGN_BOARD_FILLS = ['#7C3AED', '#DB2777'] as const;

function fenceMarkup(p: TownPropDef): string {
  const len = p.length ?? 80;
  const vertical = p.rot === 90;
  const pickets: string[] = [];
  for (let t = -len / 2 + 4; t <= len / 2 - 4; t += 10) {
    pickets.push(vertical ? `<path d="M0 ${f1(t - 3)}V-15l3 -4l3 4V${f1(t + 3)}Z"/>` : `<path d="M${f1(t - 3)} 0V-15l3 -4l3 4V0Z"/>`);
  }
  const rails = vertical
    ? `<path d="M-2 ${f1(-len / 2)}V${f1(len / 2)}M2 ${f1(-len / 2)}V${f1(len / 2)}"/>`
    : `<path d="M${f1(-len / 2)} -12H${f1(len / 2)}M${f1(-len / 2)} -5H${f1(len / 2)}"/>`;
  return `<g fill="#FFFFFF" stroke="#94A3B8" stroke-width="1.2" stroke-linejoin="round">${pickets.join('')}${rails}</g>`;
}

/** 指示牌牌面：每块牌面写目的地，尖角指向那栋建筑正门所在的一侧（方向来自数据，不是画死的） */
function signArrows(p: TownPropDef): string {
  return (p.signs ?? [])
    .map((b, i) => {
      const lower = -54 + i * 16; // 牌面下沿
      const right = b.dir === 'right';
      const d = right ? `M-34 ${lower}H8l7 -5 -7 -5H-34Z` : `M34 ${lower}H-8l-7 -5 7 -5H34Z`;
      const fill = SIGN_BOARD_FILLS[i % SIGN_BOARD_FILLS.length];
      return `<path d="${d}" fill="${fill}" stroke="#FFFFFF" stroke-width="1.2" stroke-linejoin="round"/><text x="${right ? -13 : 13}" y="${lower - 2.6}" text-anchor="middle" font-size="5.4" font-weight="900" fill="#FFFFFF" font-family="var(--font-cute)" data-artwork-text="true">${b.label}</text>`;
    })
    .join('');
}

/** 长花坛：在同一个石槽上换花色 */
function longBedMarkup(p: TownPropDef): string {
  const colors = FLOWER_COLORS[(p.variant ?? 0) % 4];
  return `<use href="#twp_bed_long"/><g data-flower-stems="30" data-soil-y="-9"><use href="#twp_bed_long_stems"/>
    ${[-30, -18, -6, 6, 18, 30].map((x, i) => petalFlower(x, -22 - (i % 2) * 2, 4.8, colors[i % 3], '#FDE047')).join('')}</g>`;
}

/** 圆花坛：换花色 */
function roundBedMarkup(p: TownPropDef): string {
  const colors = FLOWER_COLORS[(p.variant ?? 0) % 4];
  return `<ellipse cx="0" cy="1" rx="33" ry="13" fill="#C9B79A" stroke="#8D7B62" stroke-width="1.8"/><ellipse cx="0" cy="-2" rx="29" ry="10" fill="#8B6B4A"/>
    <g data-flower-stems="21" data-soil-y="0">${[-21, -10, 1, 12, 21].map((x, i) => `<path d="M${x} -8V1" stroke="#4ADE80" stroke-width="1.8"/>${petalFlower(x, -11 - (i % 2) * 2, 5, colors[i % 3], '#FDE047')}`).join('')}</g>`;
}

/** 营业牌的立柱与牌面；营业状态文字由场景按营业表写入 [data-sign-text] */
function storeSignMarkup(): string {
  // 短柱让牌面低于后排长椅上的人脸。文字和牌面一起下移，原脚点与触控区域不变。
  return `<ellipse cx="0" cy="1" rx="12" ry="4" fill="rgba(60,60,70,0.22)"/>
    <rect x="-3" y="-47" width="6" height="47" rx="2" fill="#8B5A2B"/>
    <g transform="translate(0 23)">
      <rect x="-52" y="-104" width="104" height="42" rx="7" fill="#FFFDF7" stroke="#B45309" stroke-width="2.4"/>
      <rect x="-52" y="-104" width="104" height="13" rx="6" fill="#FBBF24"/>
      <g class="tw-store-sign-text" data-sign-text="true"></g>
    </g>`;
}

/** 门牌文字里的 XML 特殊字符转义（住户名与单元号来自数据表，按文本写入而不是当标记解析） */
const xmlText = (text: string): string => text.replace(/[<>&"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/**
 * 48 号 §3.2 双语线路牌的牌面：写经过本站的全部线路（线路号 + 英文名 + 中文名），单线站一行、双线站两行。
 * 线路来自 core 的 BUS_ROUTE_SEEDS（busRoutesAt），这里不另抄一份名单；英文主、中文小。
 */
function routeBoardMarkup(p: TownPropDef): string {
  const routes = busRoutesAt(p.busStopId ?? '');
  const top = routes.length > 1 ? -76 : -70;
  const lines = routes
    .map((r, i) => {
      const y = top + i * 15;
      return `<rect x="-21" y="${y - 9}" width="13" height="12" rx="3.5" fill="${r.color}" stroke="#FFFFFF" stroke-width="1"/>
        <text x="-14.5" y="${y - 0.4}" text-anchor="middle" font-size="7.6" font-weight="900" fill="#0F2A4A" font-family="var(--font-cute)" data-artwork-text="true">${r.id.replace(/^bus_/, '')}</text>
        <text x="-5" y="${y - 2.4}" font-size="5.6" font-weight="900" fill="#1E3A8A" font-family="var(--font-cute)" data-artwork-text="true">${xmlText(r.en)}</text>
        <text x="-5" y="${y + 4.2}" font-size="5" font-weight="700" fill="#64748B" font-family="var(--font-cute)" data-artwork-text="true">${xmlText(r.zh)}</text>`;
    })
    .join('');
  return `<use href="#twp_route_board"/><g class="twp-route-board" data-route-board="${p.busStopId ?? ''}" transform="translate(${BUS_BOARD_FACE_OFFSET_X} 0)">
    <rect x="-24" y="-97" width="48" height="42" rx="5" fill="#FFFFFF" stroke="#1D4ED8" stroke-width="1.8"/>
    <path d="M-19 -97H19Q24 -97 24 -92V-86H-24V-92Q-24 -97 -19 -97Z" fill="#1D4ED8"/>
    <text x="0" y="-89" text-anchor="middle" font-size="6.6" font-weight="900" fill="#FFFFFF" font-family="var(--font-cute)" data-artwork-text="true">BUS ROUTES</text>${lines}
  </g>`;
}

/** Station identity lives on the eave and sign, not on a second tappable object. */
const SHELTER_TRIM: Record<ShelterMotif, { paint: string; rim: string; emblem: string }> = {
  stars: { paint: '#9c92e9', rim: '#5c4c9a', emblem:
    `${starPath(-1, 0, 9, '#ffdd61', '#915222')}${starPath(7, -6, 3, '#fffbe8', '#906abb')}<circle cx="-2" cy="-1" r="1.8" fill="#fff"/>` },
  fruit: { paint: '#f89965', rim: '#ad5037', emblem: `
    <path d="M-6 0Q-7-13 2-5Q9-12 7 0" fill="#68ba6a" stroke="#336b42"/>
    <circle cx="-5" cy="-1" r="4.4" fill="#ff6563" stroke="#aa3944"/><circle cx="5" cy="-1" r="4.2" fill="#ffd35c" stroke="#bc6633"/>
    <circle cy="-4" r="4.4" fill="#94cf55" stroke="#4c864b"/>
    <path d="M-10 0H10L7 8H-7Z" stroke="#90532c" stroke-width="1.5" fill="#ffcb71"/>
    <path d="M-8 4H8M-5 1L-4 7M0 1V7M5 1L4 7" stroke="#ae672e" fill="none"/>` },
  fountain: { paint: '#65cbdf', rim: '#3176a9', emblem: `
    <path d="M-9-2Q-6-10 0 4Q6-10 9-2M0 3V-4" stroke="#247aae" stroke-width="2.2" fill="none"/>
    <path d="M-10 2Q-7 10 0 8Q8 10 10 2Z" fill="#85dcfa" stroke="#316696" stroke-width="1.6"/>
    ${starPath(0, -6, 4, '#ffe85a', '#ab7236')}` },
  clock: { paint: '#efbd62', rim: '#975529', emblem: `<g transform="scale(1.13)">${townClockBadge}</g>` },
  leaves: { paint: '#74cd95', rim: '#307859', emblem: `
    <path d="M-1 6Q-12 5-10-6Q1-5-1 6M0 6Q0-7 10-8Q13 4 0 6Z" fill="#79c94a" stroke="#2f7d46" stroke-width="1.6"/>
    <path d="M0 8L-7-3M0 7L7-4" fill="none" stroke="#fff4b5" stroke-width="1.7"/>` },
  brick: { paint: '#77b4ed', rim: '#365f9b', emblem: `
    <rect x="-9" y="-7.5" width="18" height="15" rx="2" fill="#598fdf" stroke="#2a5891" stroke-width="1.6"/>
    <path d="M-8-2.5H8M-8 2.5H8M0-7V-3M-5-2V2M5-2V2M0 3V7" fill="none" stroke="#ebfaff" stroke-width="1.4"/>` },
  lattice: { paint: '#e7a968', rim: '#814b36', emblem: `
    <rect x="-8" y="-8" width="16" height="16" rx="2" fill="#975434" stroke="#643928" stroke-width="1.6"/>
    <path d="M-7-7L7 7M-7 7L7-7M0-7L7 0L0 7L-7 0Z" fill="none" stroke="#ffdf9c" stroke-width="1.65"/>` },
  wheel: { paint: '#ef8061', rim: '#98425a', emblem: `
    <circle r="9.4" fill="#354661" stroke="#f6b44f" stroke-width="1.1"/><circle r="6" fill="#81a0bd" stroke="#adcfe5"/>
    <path d="M0-5V5M-4-3L4 3M4-3L-4 3" stroke="#f9f7dd" stroke-width="2"/>
    <circle r="2.3" fill="#ffbd41" stroke="#704540"/>` },
};

function busShelterMarkup(p: TownPropDef): string {
  const stop = TOWN_BUS_STOPS.find(s => s.id === p.busStopId);
  const service = BUS_STOP_SEEDS.find(s => s.id === p.busStopId);
  if (!stop || !service) throw new Error('Missing bus shelter stop ' + p.id);
  const { paint, rim } = SHELTER_TRIM[stop.shelterMotif];
  const crest = '#twp_shelter_' + stop.shelterMotif;
  return `<g data-shelter-motif="${stop.shelterMotif}" color="${rim}" fill="${paint}">
    <use href="#twp_bus_shelter"/>
    <use href="${crest}" x="-48" y="-55"/><use href="${crest}" x="48" y="-55"/>
    <g text-anchor="middle" font-family="var(--font-cute)" font-weight="900" fill="${rim}">
      <text y="-15.8" font-size="8.3" data-artwork-text="true">${xmlText(service.en)}</text>
      <text y="-8.6" font-size="5.9" data-artwork-text="true">${xmlText(service.zh)}</text>
    </g>
  </g>`;
}

/**
 * 48 号 §8 树上串灯：4 颗灯珠和连线画在绑定的树冠上（脚点在树干南侧 2，所以深度上紧跟在树之后画）。
 * 外层带 tw-canopy：场景把这一种也登记进树冠淡出列表时，灯珠会跟着树冠一起淡出。
 */
function treeStringMarkup(p: TownPropDef): string {
  const at = parkLampLightPos(p);
  const pts = TREE_STRING_BULBS.map(([bx, by]) => [f1(at.x - p.x + bx), f1(at.y - p.y + by)] as const);
  const wire = pts
    .slice(1)
    .map((q, i) => `M${pts[i][0]} ${pts[i][1]}Q${f1((Number(pts[i][0]) + Number(q[0])) / 2)} ${f1((Number(pts[i][1]) + Number(q[1])) / 2 + 5)} ${q[0]} ${q[1]}`)
    .join('');
  const bulbs = TREE_STRING_BULBS.map(([fill], i) => `<circle cx="${pts[i][0]}" cy="${pts[i][1]}" r="3.6" fill="${fill}" stroke="#B45309" stroke-width="1"/><circle cx="${f1(Number(pts[i][0]) - 1)}" cy="${f1(Number(pts[i][1]) - 1.2)}" r="1.1" fill="#FFFFFF"/>`).join('');
  return `<g class="tw-canopy twp-tree-string" data-tree-string="${p.treeId ?? ''}"><path d="${wire}" stroke="#92745A" stroke-width="1" fill="none" opacity="0.8"/>${bulbs}</g>`;
}

/**
 * 门牌（43 号 §4.3）：variant 0 钉在自家门上（黄铜小牌写住户名）；
 * 1 / 2 是公寓入口侧墙上的上排 / 下排单元门牌（写单元号）。牌面挂在墙上，脚点仍在墙基。
 */
function doorplateMarkup(p: TownPropDef): string {
  const text = xmlText(p.plateText ?? '');
  if (p.variant === 0) {
    return `<g class="tw-doorplate" transform="translate(0 -88)"><rect x="-21" y="-13" width="42" height="26" rx="4" fill="#FDE68A" stroke="#B45309" stroke-width="1.8"/><rect x="-17" y="-9" width="34" height="18" rx="2.5" fill="none" stroke="#D6A24A" stroke-width="0.8"/><text x="0" y="4" text-anchor="middle" font-size="7.6" font-weight="900" fill="#7C2D12" font-family="var(--font-cute)" data-artwork-text="true">${text}</text></g>`;
  }
  const cy = p.variant === 1 ? -104 : -66;
  return `<g class="tw-doorplate" transform="translate(0 ${cy})"><rect x="-13" y="-15" width="26" height="30" rx="4" fill="#FFFDF7" stroke="#3B82F6" stroke-width="1.5"/><text x="0" y="-2" text-anchor="middle" font-size="9.6" font-weight="900" fill="#1E3A8A" font-family="var(--font-cute)" data-artwork-text="true">${text}</text><text x="0" y="9" text-anchor="middle" font-size="5.6" font-weight="700" fill="#64748B" font-family="var(--font-cute)" data-artwork-text="true">UNIT</text></g>`;
}

/**
 * 单个景物实例的内部标记（场景用它填充实体的根节点）。
 * 树冠单独成组（.tw-canopy），人物走到树后时整组淡出。
 */
export function renderTownPropInner(p: TownPropDef): string {
  switch (p.kind) {
    case 'town.tree.shade':
    case 'town.tree.blossom': {
      const kind = p.kind === 'town.tree.shade' ? 'shade' : 'blossom';
      return `<use href="#twp_${kind}_${(p.variant ?? 0) % 4}_base"/><g class="tw-canopy"><use href="#twp_${kind}_${(p.variant ?? 0) % 4}_top"/></g>`;
    }
    case 'town.shrub':
      return `<use href="#twp_shrub_${(p.variant ?? 0) % 4}"/>`;
    case 'town.planter':
      return `<use href="#twp_planter_${(p.variant ?? 0) % 4}"/><g data-flower-stems="11" data-soil-y="-13"><use href="#twp_planter_stems_${(p.variant ?? 0) % 4}"/></g>`;
    case 'town.flowerbed.round':
      return roundBedMarkup(p);
    case 'town.flowerbed.long':
      return longBedMarkup(p);
    case 'town.bench':
      // The north-facing bench has an upright seat. Its near backrest sorts in front of the seated passengers.
      return p.rot === 180 ? '<use href="#twp_bench_north"/>' : '<use href="#twp_bench"/>';
    case 'town.street_lamp':
      return '<use href="#twp_lamp_post"/>';
    case 'town.bin':
      return '<use href="#twp_bin"/>';
    case 'town.wayfinding_sign':
      return `<use href="#twp_signpost"/>${signArrows(p)}`;
    case 'town.fence':
      return fenceMarkup(p);
    case 'town.fountain':
      return '<use href="#twp_fountain"/>';
    case 'town.store_sign':
      return storeSignMarkup();
    case 'town.doorplate':
      return doorplateMarkup(p);
    case 'town.mailbox':
      return '<use href="#twp_mailbox"/>';
    case 'town.mailbox_bank': {
      const units = p.mailboxUnits ?? [];
      const columns = Math.ceil(units.length / 2);
      return '<use href="#twp_mailbox_bank"/>' + units.map((id, i) => {
        const x = -38 + (i % columns + .5) * 76 / columns;
        return `<use href="#twp_mailbox_cell" transform="translate(${f1(x)} ${i < columns ? -26.5 : -13.5}) scale(${Math.min(1, 76 / columns / 19)} 1)" data-mailbox-unit="${xmlText(id)}"/>`;
      }).join('');
    }
    case 'town.bus_stop':
      return '<use href="#twp_bus_stop"/>';
    case 'town.bus_route_board':
      return routeBoardMarkup(p);
    case 'town.bus_shelter':
      return busShelterMarkup(p);
    case 'town.animal_shelter':
      return '<use href="#twp_animal_shelter"/>';
    case 'park.mushroom_lamp':
      return `<use href="#twp_mushroom_${(p.variant ?? 0) % 3}"/>`;
    case 'park.star_lamp':
      return `<use href="#twp_star_${(p.variant ?? 0) % 2}"/>`;
    case 'park.tree_string':
      return treeStringMarkup(p);
    case 'park.fountain_light':
    case 'park.lotus_light':
      // 水面灯只有灯光层里的灯体与光晕（townParkLightLayerMarkup），y 排序层里不画
      return '';
    case 'town.pond':
      return `<g data-pond-fish="">${streetArt.fish}</g>`;
    case 'town.grass_cluster':
      return '';
  }
}

/** 实体的可见包围盒（相对脚点），供屏外裁剪使用；与碰撞盒同源但取美术外轮廓 */
export function townPropBounds(p: TownPropDef): { offsetX: number; offsetY: number; width: number; height: number } | null {
  switch (p.kind) {
    case 'town.tree.shade':
    case 'town.tree.blossom':
      return { offsetX: -68, offsetY: -146, width: 136, height: 150 };
    case 'town.shrub':
    case 'town.planter':
      return { offsetX: -20, offsetY: -30, width: 40, height: 33 };
    case 'town.flowerbed.round':
      return { offsetX: -36, offsetY: -34, width: 72, height: 38 };
    case 'town.flowerbed.long':
      return { offsetX: -42, offsetY: -34, width: 84, height: 38 };
    case 'town.bench': {
      const { surfaceY, solid } = townBenchLayout(p.rot === 180);
      const offsetY = Math.floor(surfaceY) - (p.rot === 180 ? 16 : 28);
      return { offsetX: solid.x - 4, offsetY, width: solid.w + 8, height: solid.y + solid.h + 4 - offsetY };
    }
    case 'town.pond':
      return { offsetX: -42, offsetY: -28, width: 84, height: 56 };
    case 'town.street_lamp':
      return { offsetX: -16, offsetY: -110, width: 44, height: 114 };
    case 'town.bin':
    case 'town.store_sign':
      return p.kind === 'town.bin' ? { offsetX: -11, offsetY: -19, width: 22, height: 22 } : { offsetX: -54, offsetY: -106, width: 108, height: 110 };
    case 'town.wayfinding_sign':
      return { offsetX: -42, offsetY: -68, width: 84, height: 72 };
    case 'town.fountain':
      return { offsetX: -90, offsetY: -110, width: 180, height: 118 };
    case 'town.fence':
      return p.rot === 90 ? { offsetX: -8, offsetY: -(p.length ?? 80) / 2, width: 16, height: (p.length ?? 80) } : { offsetX: -(p.length ?? 80) / 2, offsetY: -20, width: p.length ?? 80, height: 22 };
    case 'town.mailbox':
      return { offsetX: -11, offsetY: -40, width: 22, height: 42 };
    case 'town.mailbox_bank':
      return { offsetX: -46, offsetY: -40, width: 92, height: 42 };
    case 'town.bus_stop':
      return { offsetX: -24, offsetY: -106, width: 48, height: 110 };
    case 'town.bus_route_board':
      return { offsetX: BUS_BOARD_FACE_OFFSET_X - 27, offsetY: -100, width: 54, height: 104 };
    case 'town.bus_shelter':
      return { offsetX: -64, offsetY: -72, width: 128, height: 78 };
    case 'town.animal_shelter':
      return { offsetX: -76, offsetY: -84, width: 152, height: 92 };
    case 'park.mushroom_lamp':
      return { offsetX: -21, offsetY: -34, width: 42, height: 37 };
    case 'park.star_lamp':
      return { offsetX: -15, offsetY: -68, width: 30, height: 71 };
    case 'park.tree_string':
      return { offsetX: -68, offsetY: -146, width: 136, height: 148 };
    case 'town.doorplate':
      // 门上的牌画在脚点上方 88；公寓侧墙的上排 / 下排分别在 104 / 66
      return p.variant === 0 ? { offsetX: -27, offsetY: -105, width: 54, height: 34 } : { offsetX: -14, offsetY: (p.variant === 1 ? -104 : -66) - 17, width: 28, height: 34 };
    default:
      return null;
  }
}

// ───────────────────── 灯光层 ─────────────────────

type ArtRect = { x: number; y: number; width: number; height: number };

/** Batch nearby artwork once, using the union of its painted extents. Only SceneRenderer
 * decides visibility. The group never clips a halo, a façade or an interactive hit target. */
export function townArtGroups<T>(items: readonly T[], extent: (item: T) => ArtRect) {
  const groups = new Map<string, { bounds: ArtRect; items: T[] }>();
  const span = 3 * TOWN_CAMERA_VIEW_H;
  for (const item of items) {
    const rect = extent(item);
    const key = Math.floor((rect.x + rect.width / 2) / span) + '/' + Math.floor((rect.y + rect.height / 2) / span);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { bounds: { ...rect }, items: [item] });
      continue;
    }
    const b = group.bounds;
    const right = Math.max(b.x + b.width, rect.x + rect.width);
    const bottom = Math.max(b.y + b.height, rect.y + rect.height);
    b.x = Math.min(b.x, rect.x);
    b.y = Math.min(b.y, rect.y);
    b.width = right - b.x;
    b.height = bottom - b.y;
    group.items.push(item);
  }
  return [...groups.values()];
}

function lightGroup({ x, y, width, height }: ArtRect, art: string): string {
  return art ? `<g data-light-area="${x} ${y} ${width} ${height}">${art}</g>` : '';
}

export interface WindowLight {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly light: BuildingLightKind;
  /** 住宅：这扇窗属于哪一户（home_<npcId>）；窗灯按户分组，但灯亮不是有人在家的证明 */
  readonly group?: string;
}

/** 全部会亮的窗（世界坐标）：来自立面渲染器登记的窗户，未开放建筑不亮 */
export function townWindowLights(buildings = TOWN_BUILDINGS): readonly WindowLight[] {
  const out: WindowLight[] = [];
  for (const b of buildings) {
    const art = townFacadeArt(b);
    if (art.light === 'unlit') continue;
    for (const w of art.windows) out.push({ x: w.x + 5, y: w.y + 5, w: w.w - 10, h: w.h - 10, light: art.light, ...(w.group ? { group: w.group } : {}) });
  }
  return out;
}

/**
 * 灯光层：画在夜色遮罩之上。灯池、灯罩和窗灯的亮度全部由场景根节点上的 CSS 变量控制
 * （--tw-lamp / --tw-interior / --tw-home / --tw-shop-*），时间边界之外零 DOM 写入。
 * 住宅窗灯在 residential 组里再按住户分成独立的逻辑组（.tw-win-unit[data-unit]）：
 * 分组只是让上层能按户控制 / 审计，灯亮不代表有人在家。
 */
export function townLightLayerMarkup(): string {
  // The pool reaches y + 74 and the bulb reaches y - 108, above the lamp pool.
  const lamps = townArtGroups(townProps().byKind('town.street_lamp'), l => ({
    x: l.x - 132, y: l.y - 108, width: 264, height: 182,
  }));
  const glows = lamps.map(({ bounds, items }) => lightGroup(bounds, items.map(l =>
    `<ellipse class="tw-lamp-glow" cx="${l.x}" cy="${l.y - 4}" rx="132" ry="78" fill="url(#twp_glow)"/><use class="tw-lamp-glow" href="#twp_lamp_lit" x="${l.x}" y="${l.y}"/>`).join(''))).join('');
  const facades = townArtGroups(TOWN_BUILDINGS.filter(b => !b.comingSoon), b => ({
    x: b.x, y: b.top, width: b.width, height: b.height,
  }));
  const windows = facades.map(({ bounds, items }) => lightGroup(bounds, facadeLights(items))).join('');
  const { building, depot } = BUS_COMPANY_SOFT_RESERVE;
  // Include the garage light pool that reaches past the east and south edges of the yard.
  const company = lightGroup({ x: building.x, y: depot.y,
    width: depot.x + depot.w + 76 - building.x, height: depot.h + 54 }, busCompanyLightMarkup());
  return glows + windows + company;
}

function facadeLights(buildings: typeof TOWN_BUILDINGS): string {
  const groups = new Map<BuildingLightKind, string[]>();
  const units = new Map<string, string[]>();
  for (const w of townWindowLights(buildings)) {
    const rect = `<rect x="${f1(w.x)}" y="${f1(w.y)}" width="${f1(w.w)}" height="${f1(w.h)}" rx="3"/>`;
    if (w.light === 'residential' && w.group) {
      const list = units.get(w.group) ?? [];
      list.push(rect);
      units.set(w.group, list);
      continue;
    }
    const list = groups.get(w.light) ?? [];
    list.push(rect);
    groups.set(w.light, list);
  }
  const unitGroups = [...units]
    .map(([unit, rects]) => `<g class="tw-win-unit" data-unit="${unit}" data-window-group="win_${unit.replace(/^home_/, '')}">${rects.join('')}</g>`)
    .join('');
  // 小屋的窗灯在前，每户各自成组跟在后面。
  const residential = groups.get('residential') ?? [];
  groups.delete('residential');
  const windows =
    [...groups]
      .map(([kind, rects]) => `<g class="tw-win-lit" data-light="${kind}" fill="#FFE9A8">${rects.join('')}</g>`)
      .join('') + (residential.length || unitGroups ? `<g class="tw-win-lit" data-light="residential" fill="#FFE9A8">${residential.join('')}${unitGroups}</g>` : '');
  // 门口灯：入口上方的安全照明，入夜后常亮（住宅每一扇门都有一盏；营业与开闭店无关）
  const doorLamp = (x: number, base: number, doorH: number): string =>
    `<ellipse class="tw-door-glow" cx="${x}" cy="${base - doorH - 12}" rx="30" ry="16" fill="url(#twp_glow)"/>`;
  const doorLamps = buildings
    .flatMap((b) => (b.homes?.length ? b.doors.map((d) => doorLamp(d.spec.x, b.top + b.height, d.spec.height)) : [doorLamp(b.door.x, b.top + b.height, b.door.height)]))
    .join('');
  return doorLamps + windows;
}

/**
 * 48 号 §8 公园景观灯的灯光层：32 组灯的光晕（和水面灯的灯体），静态标记，画在夜色遮罩之上、与 townLightLayerMarkup 同一层。
 * - 光晕一律是复用的 radialGradient（busArtSymbols 里的 twp_park_*）+ 低透明度椭圆 / 圆，不用 feGaussianBlur；
 * - 每个光晕带 .tw-park-glow 与 data-park-kind（mushroom / star / tree_string / fountain / lotus），
 *   亮度只由场景根节点上的 CSS 变量驱动：--tw-park（18:00→19:00 渐亮，19:00 起全亮）与 --tw-park-late（00:00–06:00 的调暗系数），
 *   时间边界之外零 DOM 写入（规则在 styles/bus.css）；
 * - 有底座的灯：地上的光池 + 灯头亮面；树上串灯：树冠中心一团柔光 + 4 颗灯珠的光晕；
 *   喷泉灯 / 荷花灯只有水面视觉：灯体（灯珠 / 荷花）白天也画在这一层，光晕入夜才亮。
 * 位置全部取落位后的实例（parkLampLightPos），和 y 排序层里的灯是同一份坐标。
 */
export function townParkLightLayerMarkup(): string {
  const groups = townArtGroups(townProps().all.filter(isParkLamp), p => {
    const at = parkLampLightPos(p);
    // Covers the star light at y - 54, the four bulb offsets and water-level glows.
    return { x: at.x - 48, y: at.y - 68, width: 96, height: 98 };
  });
  const art = groups.map(({ bounds, items }) => lightGroup(bounds, parkLights(items))).join('');
  return `<g class="tw-park-lights" pointer-events="none">${art}</g>`;
}

function parkLights(lamps: readonly TownPropDef[]): string {
  const glows: string[] = [];
  const bodies: string[] = [];
  const ellipse = (kind: string, id: string, x: number, y: number, rx: number, ry: number, fill: string): string =>
    `<ellipse class="tw-park-glow" data-park-kind="${kind}" data-park-lamp="${id}" cx="${f1(x)}" cy="${f1(y)}" rx="${rx}" ry="${ry}" fill="url(#${fill})"/>`;
  const dot = (kind: string, id: string, x: number, y: number, r: number, fill: string): string =>
    `<circle class="tw-park-glow" data-park-kind="${kind}" data-park-lamp="${id}" cx="${f1(x)}" cy="${f1(y)}" r="${r}" fill="url(#${fill})"/>`;
  for (const p of lamps) {
    const at = parkLampLightPos(p);
    const v = p.variant ?? 0;
    switch (p.kind) {
      case 'park.mushroom_lamp':
        glows.push(ellipse('mushroom', p.id, at.x, at.y - 4, 46, 26, MUSHROOM_GLOW[v % 3]), ellipse('mushroom', p.id, at.x, at.y - 21, 17, 7, MUSHROOM_GLOW[v % 3]));
        break;
      case 'park.star_lamp':
        glows.push(ellipse('star', p.id, at.x, at.y - 4, 44, 24, STAR_GLOW[v % 2]), dot('star', p.id, at.x, at.y - 54, 14, STAR_GLOW[v % 2]));
        break;
      case 'park.tree_string':
        glows.push(ellipse('tree_string', p.id, at.x, at.y, 46, 30, WARM_GLOW));
        for (const [bx, by] of TREE_STRING_BULBS) glows.push(dot('tree_string', p.id, at.x + bx, at.y + by, 13, WARM_GLOW));
        break;
      case 'park.fountain_light':
        glows.push(dot('fountain', p.id, at.x, at.y, 20, FOUNTAIN_GLOW[v % 3]));
        bodies.push(`<circle class="tw-park-lamp-body" data-park-lamp="${p.id}" cx="${f1(at.x)}" cy="${f1(at.y)}" r="3.4" fill="#E0F2FE" stroke="#0284C7" stroke-width="1"/>`);
        break;
      case 'park.lotus_light':
        glows.push(ellipse('lotus', p.id, at.x, at.y, 30, 18, 'twp_park_pink'));
        bodies.push(`<g class="tw-park-lamp-body" data-park-lamp="${p.id}" transform="translate(${f1(at.x)} ${f1(at.y)})"><ellipse cx="0" cy="2" rx="9" ry="3.4" fill="#4ADE80" opacity="0.9"/>${[0, 72, 144, 216, 288].map((deg) => `<ellipse cx="${f1(6 * Math.cos((deg * Math.PI) / 180))}" cy="${f1(6 * Math.sin((deg * Math.PI) / 180))}" rx="5" ry="3.2" fill="#F9A8D4" stroke="#EC4899" stroke-width="1"/>`).join('')}<circle r="3.4" fill="#FDE047"/></g>`);
        break;
    }
  }
  return glows.join('') + bodies.join('');
}

/** 隔离符号里的 id（场景挂载时给整份 defs 加一次前缀） */
export function freshTownSymbolUid(): string {
  return svgUid();
}
