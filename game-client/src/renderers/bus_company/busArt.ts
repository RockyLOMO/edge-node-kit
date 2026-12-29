/**
 * 48 号公交美术：公交车、车库场地、站牌候车地面与公交公司 / 车库的夜间灯光。
 *
 * - 车身、车库、车位的几何全部来自 core/scene/busContracts.ts（BUS_VEHICLE / BUS_DEPOT_SEED）与 townLayout / townProps，
 *   这里只负责把几何画出来，不认识第二套坐标；车门与站台使用同一个右前门；
 * - 灯光、车轮、站位和车窗都沿八向接地姿态输出，号牌与人物保持正立；
 * - 夜间光晕一律是「复用的 radialGradient + 低透明度椭圆」，不用 feGaussianBlur（iPad 性能红线，48 号 §11.8）；
 * - 这段标记里引用的渐变 id 都以 twp_ 开头、定义在 busArtSymbols()（也并进了 townPropSymbols()），
 *   场景用和景物实例一样的 propRefs(scopeIds(标记, uid)) 包一层就能引用上。
 * renderer 只输出美术，不读写存档、不计时、不寻路。
 */
import { BUS_DEPOT_SEED, BUS_VEHICLE, type BusRouteId, type BusId } from '../../core/scene/bus_company/busContracts';
import { BUS_BODY, BUS_VIEW_POSES, busPanelPoint, type BusPanel, type BusViewPose } from '../../core/scene/bus_company/busViewPose';
import { BUS_DEPOT_DRIVEWAY, townProps } from '../../core/scene/town/townProps';
import { ROAD_CROSS_SECTION, SOUTH_RESIDENTIAL_Y, TOWN_BUILDINGS, buildingBaseY } from '../../core/scene/town/townLayout';

const f1 = (v: number): string => (Math.round(v * 10) / 10).toString();

/** '#RRGGBB' → [r, g, b] */
const rgb = (hex: string): [number, number, number] => {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** 两种颜色按 t 混合（t = 0 得到 a，1 得到 b）：用线路主色派生描边与车顶浅色，不为每种配色另写一张表 */
const mix = (a: string, b: string, t: number): string => {
  const [ar, ag, ab] = rgb(a);
  const [br, bg, bb] = rgb(b);
  const ch = (x: number, y: number): string => Math.round(x + (y - x) * t).toString(16).padStart(2, '0');
  return `#${ch(ar, br)}${ch(ag, bg)}${ch(ab, bb)}`;
};

// ───────────────────── 公共渐变（灯光层与车灯共用）─────────────────────

/** 公交与公园灯光用到的全部渐变（没有滤镜）；并进场景 <defs>，和 twp_glow 一样被各处引用 */
export function busArtSymbols(): string {
  const glow = (id: string, core: string, alpha: number): string =>
    `<radialGradient id="${id}" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${core}" stop-opacity="${alpha}"/>
      <stop offset="55%" stop-color="${core}" stop-opacity="${f1(alpha * 0.45)}"/>
      <stop offset="100%" stop-color="${core}" stop-opacity="0"/>
    </radialGradient>`;
  return (
    // Surface finishes are shared by all vehicles; route colours come from the fleet.
    `<linearGradient id="twp_bus_paint" x2="0" y2="1">
      <stop stop-color="#fff" stop-opacity=".45"/><stop offset=".2" stop-color="#fff" stop-opacity="0"/>
      <stop offset=".7" stop-color="#155a75" stop-opacity=".06"/><stop offset="1" stop-color="#12395d" stop-opacity=".35"/>
    </linearGradient>
    <linearGradient id="twp_bus_glass" x2="0" y2="1">
      <stop stop-color="#325776"/><stop offset=".16" stop-color="#72b6d6"/>
      <stop offset=".68" stop-color="#b4e6ee"/><stop offset="1" stop-color="#5799bb"/>
    </linearGradient>
    <linearGradient id="twp_bus_metal" x2=".2" y2="1">
      <stop stop-color="#fffefa"/><stop offset=".36" stop-color="#e3f0f1"/>
      <stop offset=".6" stop-color="#a4becb"/><stop offset="1" stop-color="#708ca8"/>
    </linearGradient>
    <linearGradient id="twp_bus_roof" x2=".1" y2="1">
      <stop stop-color="#fff"/><stop offset=".75" stop-color="#fff9e9"/><stop offset="1" stop-color="#efdcc8"/>
    </linearGradient>
    <radialGradient id="twp_bus_rubber" cx=".34" cy=".19" r=".86">
      <stop stop-color="#657287"/><stop offset=".58" stop-color="#37445a"/><stop offset="1" stop-color="#16243c"/>
    </radialGradient>` +
    glow('twp_bus_beam', '#FFF3C4', 0.62) +
    glow('twp_bus_glow_red', '#FF5A5A', 0.7) +
    glow('twp_bus_glow_warm', '#FFE9A8', 0.6) +
    glow('twp_park_cream', '#FFE9A8', 0.62) +
    glow('twp_park_pink', '#F9A8D4', 0.58) +
    glow('twp_park_cyan', '#67E8F9', 0.58) +
    glow('twp_park_gold', '#FDE047', 0.56) +
    glow('twp_park_warm', '#FFF1C9', 0.6)
  );
}

// ───────────────────── 公交车 ─────────────────────

export type BusLights = 'off' | 'dusk' | 'night';

export interface BusArtOptions {
  /** 线路主色（BUS_FLEET_SEEDS.color） */
  readonly color: string;
  readonly busId?: BusId;
  readonly pose?: BusViewPose;
  readonly routeId: BusRouteId;
  readonly doorOpen: boolean;
  readonly braking: boolean;
  /** off = 白天 / 入库熄火；dusk = 18:00 后渐亮；night = 19:00–06:00 全亮 */
  readonly lights: BusLights;
}

export const BUS_ART = {
  halfLength: BUS_VEHICLE.length / 2,
  halfWidth: BUS_VEHICLE.width / 2,
  headOpacity: { off: 0, dusk: 0.65, night: 1 } as Record<BusLights, number>,
  tailOpacity: { off: 0, dusk: 0.6, night: 1 } as Record<BusLights, number>,
} as const;

const INK = '#253f5a';
const { height: H, width: W, length: L, door } = BUS_VEHICLE;
const { halfLength: half } = BUS_ART;
const { rearPane, cabPane, paneTop, paneBottom, tire, step } = BUS_BODY;
const glassY = H - paneTop;
const glassH = paneTop - paneBottom;

function panelTransform({ axis, origin }: BusPanel): string {
  return `matrix(${axis.x} ${axis.y} 0 1 ${origin.x} ${origin.y - H})`;
}

function glass(x: number, w: number, tall = false): string {
  const h = glassH + (tall ? 6 : 0);
  return `<g transform="translate(${x} ${glassY})">
    <rect x="-2" y="-2" width="${w + 4}" height="${h + 5}" rx="7" fill="#fffcf0" stroke="#edd8bf"/>
    <rect width="${w}" height="${h}" rx="6.5" fill="#365977" stroke="${INK}" stroke-width="2.4"/>
    <rect x="2.5" y="3.5" width="${w - 5}" height="${h - 6}" rx="4.5" fill="url(#twp_bus_glass)"/>
    <path d="M4 ${h - 9}H${w - 4}v5H4Z" fill="#497697" opacity=".45"/>
    <path d="M5 9Q5 5 9 5H${w - 8}" stroke="#e4ffff" stroke-width="1.8" opacity=".72" fill="none"/>
    <path d="M5 ${h * .41}L${w - 4} ${h * .21}v9L5 ${h * .41 + 9}Z" fill="#efffff" opacity=".24"/>
  </g>`;
}

/** A single right-hand opening. Both glazed leaves slide into the jambs, clipped at the same sill. */
function busDoor(p: BusViewPose, open: boolean): string {
  if (p.door.far || !p.wall) return '';
  const { width: w, height: h, x } = door;
  const jamb = w / 2;
  const leaf = (sign: number) => `<g data-bus-leaf="${sign * jamb}" transform="translate(${open ? sign * jamb : 0} 0)" data-gpu-subpart="">
    <g transform="translate(${sign > 0 ? jamb : 0} 0)">
      <rect width="${jamb}" height="${h}" fill="#456981" stroke="${INK}" stroke-width="2.6"/>
      <rect x="2" y="3" width="${jamb - 4}" height="${h - 11}" rx="3" fill="url(#twp_bus_glass)" stroke="#89a8bc"/>
      <path d="M3 10h${jamb - 6}M4 ${h - 17}l${jamb - 8} -10" stroke="#f2ffff" stroke-width="2" opacity=".7"/>
      <path d="M2 48l${jamb - 4} -13v15L2 63Z" fill="#e9ffff" opacity=".4"/>
      <path d="M3 ${h - 43}H${jamb - 3}" stroke="#35576a" stroke-width="3.6"/>
      <path d="M4 ${h - 44}H${jamb - 4}" stroke="#ffd55c" stroke-width="2.2"/>
    </g>
  </g>`;
  return `<g data-bus-part="door" data-x="${p.door.x}" data-y="${p.door.y}" data-width="${p.door.width}" data-height="${h}"
      transform="${panelTransform(p.wall)}">
    <g transform="translate(${x - jamb} ${H - step - h})">
      <rect x="-4.5" y="-5" width="${w + 9}" height="${h + 6}" rx="5" fill="#fff4ce" stroke="${INK}" stroke-width="2.2"/>
      <rect x="-2.4" y="-2.7" width="${w + 4.8}" height="${h + 4}" rx="3.4" fill="${INK}"/>
      <rect data-opening="" width="${w}" height="${h}" rx="2" fill="#253b52"/>
      <g data-bus-part="steps" opacity="${open ? 1 : 0}" data-gpu-subpart="">
        <path d="M0 0h${w}l-7 10H7Z" fill="#52708a"/>
        <rect x="8" y="11" width="${w - 16}" height="51" rx="3" fill="#7aadc4"/>
        <path d="M9 40l${w - 18} -15v14L9 54Z" fill="#d4ebea" opacity=".48"/>
        <path d="M7 12V94M${w - 7} 12V94" stroke="#597084" stroke-width="3.2"/>
        <path d="M4 9V75q0 5 4 5h4M${w - 4} 9V75q0 5-4 5h-4" stroke="#ffd367" stroke-width="2.6" fill="none"/>
        <rect x="11" y="3" width="${w - 22}" height="3" rx="1.5" fill="#fff5b2"/>
        <g transform="translate(0 ${h})">
          <path d="M8 -31h${w - 16}l8 20v12H0v-12Z" fill="#859caf" stroke="${INK}" stroke-width="1.8"/>
          <path d="M3 -20H${w - 3}v6H3ZM0 -10H${w}v8H0Z" fill="#465975"/>
          <path d="M4 -21H${w - 4}M1 -11H${w - 1}" stroke="#ffcf65" stroke-width="2.5"/>
          <path d="M0 -2H${w}l-4 7H-5Z" fill="url(#twp_bus_metal)" stroke="${INK}" stroke-width="1.5"/>
          <path d="M-5 5H${w - 4}v3H-5Z" fill="#ffcb58" stroke="${INK}" stroke-width="1.6"/>
        </g>
      </g>
      <svg width="${w}" height="${h}" overflow="hidden">${leaf(-1)}${leaf(1)}</svg>
      <path d="M1 ${h}H${w - 1}" stroke="#fff4cb" stroke-width="1.8"/>
    </g>
  </g>`;
}

function livery(id?: BusId): string {
  switch (id) {
    case 'bus_102': return '<path d="M-5 3Q-10 -1 -5 -2Q-4 -8 2 -5Q6 -4 6 -1Q11 0 6 3Z" fill="#fff"/>';
    case 'bus_201': return '<circle r="6" fill="none" stroke="#fff7bc" stroke-width="3" stroke-dasharray="2 2"/><circle r="4" fill="#ffe765"/>';
    case 'bus_202': return '<path d="M0 -4C-8 -12 -8 -2 -5 0C-12 1 -5 9 0 5C5 10 11 1 5 0C10 -5 3 -11 0 -4Z" fill="#fffbef"/><circle r="3" fill="#ffcd5c"/>';
    default: return '<path d="M0 -7L2 -2L7 -2L3 1L4 6L0 4L-4 6L-3 1L-7 -2L-2 -2Z" fill="#ffe063" stroke="#fff7c8" stroke-width="1.4"/>';
  }
}

/** Roof and shadow span the same four corners as the upright body panels. */
function deckFrame(p: BusViewPose, h: number): { transform: string; w: number; d: number } {
  const [a, b, , d] = p.footprint;
  const [w, depth] = p.wall ? [L, W] : [W, L];
  return {
    transform: `matrix(${(b.x - a.x) / w} ${(b.y - a.y) / w} ${(d.x - a.x) / depth} ${(d.y - a.y) / depth} ${a.x} ${a.y - h})`,
    w, d: depth,
  };
}

function chassis(p: BusViewPose): string {
  const { transform, w, d } = deckFrame(p, 0);
  return `<g data-bus-part="street-shadow" transform="${transform}">
    <rect x="-5" y="-18" width="${w + 13}" height="${d + 20}" rx="17" fill="#363952" opacity=".1"/>
    <rect x="-1" y="-11" width="${w + 4}" height="${d + 8}" rx="13" fill="#34354d" opacity=".16"/>
    <rect x="7" y="-5" width="${w - 14}" height="${d - 4}" rx="9" fill="#1a2235" opacity=".26"/>
  </g>
  <g data-bus-part="underbody">
    <g transform="${panelTransform(p.fascia)}">
      <path d="M7 ${H - 28}h${W - 14}v13q0 5-9 5H14q-7 0-7-5Z" fill="#243049"/>
    </g>
    ${p.wall ? `<g transform="${panelTransform(p.wall)}">
      <rect x="${-half + 6}" y="${H - 31}" width="${L - 12}" height="22" rx="5" fill="#243249"/>
      <path d="M${-half + 25} ${H - 7}h${L - 50}" stroke="#17243b" stroke-width="5.2"/>
    </g>` : ''}
  </g>`;
}

const BODY_CURVE = { eave: 12, corner: 17, surround: 8 } as const;

function roof(p: BusViewPose, tint: string): string {
  const { transform, w, d } = deckFrame(p, H);
  const [a, b, , e] = p.footprint;
  const { eave, corner } = BODY_CURVE;
  // Each corner rounds down onto its own elevation. A four-sided flat lid leaves
  // triangular spikes above the glass, especially when viewing a turn from behind.
  const at = (u: number, v: number, drop = 0) => f1(a.x + (b.x - a.x) * u / w + (e.x - a.x) * v / d)
    + ' ' + f1(a.y - H + (b.y - a.y) * u / w + (e.y - a.y) * v / d + drop);
  const crown = `M${at(0, 0, eave)}
    Q${at(0, 0, 2)} ${at(corner, 0, 2)}L${at(w - corner, 0, 2)}
    Q${at(w, 0, 2)} ${at(w, 0, eave)}
    L${at(w, d, eave)}Q${at(w, d)} ${at(w - corner, d)}
    L${at(corner, d)}Q${at(0, d)} ${at(0, d - corner)}Z`;
  const ventW = p.wall ? w * .3 : w * .5;
  const ventD = p.wall ? d * .5 : d * .3;
  return `<g data-bus-part="roof">
    <path d="${crown}" fill="${tint}" stroke="${INK}" stroke-width="2.1"/>
    <g transform="${transform}">
      <rect x="6" y="4" width="${w - 15}" height="${d - 9}" rx="${corner}" fill="url(#twp_bus_roof)"/>
      <rect x="10" y="8" width="${w - 23}" height="${d - 17}" rx="${eave}" fill="none" stroke="${tint}" stroke-width="2.2"/>
      <path d="M22 ${d - 12}H${w - 23}" stroke="#fff" stroke-width="3"/>
      <g transform="translate(${(w - ventW) / 2} ${(d - ventD) / 2})">
        <rect width="${ventW}" height="${ventD}" y="-4" rx="6" fill="#b6bec6" stroke="#7195a9" stroke-width="1.5"/>
        <rect width="${ventW}" height="${ventD}" rx="6" fill="url(#twp_bus_metal)" stroke="#668fa2" stroke-width="1.6"/>
        <path d="${Array.from({ length: 5 }, (_, i) => p.wall
          ? `M${ventW * (.3 + i * .09)} 6v${ventD - 12}` : `M6 ${ventD * (.3 + i * .09)}h${ventW - 12}`).join('')}"
          stroke="#6e8ca1" stroke-width="2.5" stroke-linecap="round"/>
      </g>
      <rect class="bus-weather-wet" x="6" y="4" width="${w - 15}" height="${d - 9}" rx="${corner}" fill="#99d8ef" fill-opacity=".48"/>
      <rect class="bus-weather-snow" x="6" y="4" width="${w - 15}" height="${d - 9}" rx="${corner}" fill="#fff" fill-opacity=".86"/>
    </g>
    <path d="M${at(5, 0, 9)}Q${at(8, 0, 5)} ${at(corner, 0, 5)}L${at(w - corner, 0, 5)}Q${at(w - 8, 0, 5)} ${at(w - 5, 0, 9)}"
      stroke="#fffdec" stroke-width="2.3" fill="none"/>
  </g>`;
}

function cabSide(p: BusViewPose): string {
  if (p.end === 'rear') return glass(cabPane.start, cabPane.end - cabPane.start);
  return `<g data-bus-part="driver-glass">
    <path d="M${cabPane.start} ${glassY + 8}Q${cabPane.start} ${glassY - 3} ${cabPane.start + 9} ${glassY - 3}
      H${half - 8}Q${half} ${glassY - 3} ${half} 18V${H - paneBottom + 5}
      Q${half - 3} ${H - paneBottom + 1} ${half - 10} ${H - paneBottom + 1}
      H${cabPane.start + 7}Q${cabPane.start} ${H - paneBottom + 1} ${cabPane.start} ${H - paneBottom - 7}Z"
      fill="#203d57" stroke="${INK}" stroke-width="2"/>
    <rect x="${cabPane.start + 1.5}" y="${glassY + 1}" width="${cabPane.end - cabPane.start - 1.5}" height="${glassH - 3}"
      rx="${BODY_CURVE.surround}" fill="url(#twp_bus_glass)"/>
    <path d="M${cabPane.start + 4} ${glassY + 8}q1-5 7-5h${cabPane.end - cabPane.start - 16}" fill="none" stroke="#d6f6ff" stroke-width="1.8"/>
    <path d="M${half - 1} 25Q${half - 2} 64 ${half - 1} 96" stroke="#4d728c" stroke-width="1.6" fill="none"/>
  </g>`;
}

function sideBody(p: BusViewPose, color: string, trim: string): string {
  if (!p.wall) return '';
  const paneWidth = rearPane.end - rearPane.start;
  const middle = (rearPane.start + rearPane.end) / 2;
  const lowerY = H - 46;
  const lower = `M${-half} ${lowerY}h${L}v26q0 8-8 8H${-half + 9}q-9 0-9-9Z`;
  return `<g data-bus-part="side-panel" transform="${panelTransform(p.wall)}">
    <rect x="${-half}" y="2" width="${L}" height="${H - 14}" rx="${BODY_CURVE.eave}" fill="#fff8df" stroke="${INK}" stroke-width="2.4"/>
    <path d="${lower}" fill="${color}" stroke="${INK}" stroke-width="2"/>
    <path d="${lower}" fill="url(#twp_bus_paint)"/>
    <path d="M${-half + 3} 20Q${-half + 3} 5 ${-half + 16} 5H${half - 14}Q${half - 2} 5 ${half - 2} 20Z" fill="${trim}"/>
    <path d="M${-half + 11} 8H${half - 13}" stroke="#fffef8" stroke-width="2.7"/>
    <path d="M${-half + 2} 22H${half - 1}" stroke="${color}" stroke-width="2.8"/>
    <path d="M${-half + 1} ${lowerY + 5}h${L - 2}" stroke="#fff1a4" stroke-width="3.4"/>
    <path d="M${-half + 6} ${H - 16}H${half - 2}" stroke="#395b73" stroke-width="3.5"/>
    <path d="M${-half + 10} ${H - 17}H${half - 2}" stroke="#fff6de" stroke-width="1.6" opacity=".78"/>
    ${glass(rearPane.start, paneWidth)}
    ${cabSide(p)}
    <g data-bus-part="window-recess">
      ${BUS_BODY.rowCenters.map(x => `<g transform="translate(${x} ${glassY})">
          <path d="M-11 ${glassH - 3}v-20q0-6 6-6h4q5 0 5 6v20" fill="#477ca0" stroke="#315674" stroke-width="1.5"/>
          <path d="M-10 ${glassH - 20}q0-5 5-5h4" stroke="#83c8df" stroke-width="2" fill="none"/>
          <path d="M-3 5v6m-3 4l3-4 3 4q-3 3-6 0Z" stroke="#ffebac" stroke-width="1.6" fill="none"/>
        </g>`).join('')}
      <path d="M${middle} ${glassY + 1}v${glassH - 2}" stroke="#355b75" stroke-width="4"/>
      <path d="M${middle - .7} ${glassY + 2}v${glassH - 4}" stroke="#aac9d3" stroke-width="1.4"/>
      <path d="M${cabPane.start + 4} ${H - paneBottom - 4}v-23q0-5 5-5h5v28Z" fill="#395f81" stroke="${INK}"/>
    </g>
    ${p.door.far ? `${glass(door.x - door.width / 2, door.width)}
      <path d="M${door.x - 13} ${H - 31}h28m-28 4h28m-28 4h28" stroke="${INK}" stroke-width="1.8" opacity=".45"/>` : ''}
    <path d="M${middle + 16} ${H - 29}q17-7 31-6m-31 11q12-5 22-4" fill="none" stroke="#fffcdd" stroke-width="2.3" opacity=".82"/>
    ${[-1, 1].map(sign => `<rect x="${sign * (half - 10) - 3.5}" y="12" width="7" height="4" rx="2" fill="#ffbc45" stroke="#a36935"/>`).join('')}
  </g>`;
}

/** The dark gasket curves from the driver's pillar around the windscreen into the painted lower mask. */
function endBody(p: BusViewPose, o: BusArtOptions): string {
  const { color } = o;
  const front = p.end === 'front';
  const shade = mix(color, '#183d62', .21);
  const { eave, corner } = BODY_CURVE;
  // Express the roof seam in the lower panel's coordinates. One continuous
  // contour meets the glazing above and bows out to the bumper below.
  const upper = (u: number, v: number) => {
    const a = busPanelPoint(p.cap, u, H - v);
    const x = (a.x - p.fascia.origin.x) / p.fascia.axis.x;
    return f1(x) + ' ' + f1(a.y - busPanelPoint(p.fascia, x, H).y);
  };
  const rim = `M${upper(0, eave + 4)}Q${upper(0, 3)} ${upper(corner, 3)}L${upper(W - corner, 3)}
    Q${upper(W - 1, 3)} ${upper(W - 1, 24)}L${upper(W - 1, 70)}
    C${upper(W - 1, 94)} ${W} ${H - 55} ${W} ${H - 39}Q${W} ${H - 14} ${W - eave} ${H - 13}
    Q${W / 2} ${H - 10} ${eave} ${H - 13}Q0 ${H - 14} 0 ${H - 24}Z`;
  const mirror = `<path d="M${W - 10} 33Q${W - 5} 23 ${W + 12} 24Q${W + 20} 24 ${W + 19} 40"
      fill="none" stroke="#19364d" stroke-width="4"/>
    <path d="M${W - 6} 30Q${W} 25 ${W + 13} 26" fill="none" stroke="#7898a7" stroke-width="1.3"/>
    <rect x="${W + 12}" y="32" width="14" height="23" rx="6.5" fill="#20374e" stroke="#152a40" stroke-width="2.4"/>
    <rect x="${W + 14}" y="34" width="9" height="16" rx="4" fill="url(#twp_bus_metal)"/>
    <path d="M${W + 16} 48v-9q0-3 3-3" fill="none" stroke="#fff" stroke-width="1.6"/>`;
  const windscreen = `M0 24Q0 10 15 10H${W - 17}Q${W - 4} 10 ${W - 3} 26L${W - 2} 77
    Q${W - 1} 103 ${W - 15} 108Q${W / 2} 115 13 108Q0 103 0 86Z`;
  const glassFace = `M3 40Q3 32 11 32H${W - 14}Q${W - 7} 32 ${W - 7} 40L${W - 6} 81
    Q${W - 6} 94 ${W - 16} 95Q${W / 2} 97 12 94Q3 93 3 82Z`;
  const bumper = `M0 ${H - 25}Q${W * .5} ${H - 18} ${W} ${H - 25}
    Q${W} ${H - 12} ${W - 14} ${H - 11}Q${W / 2} ${H - 8} 14 ${H - 11}Q0 ${H - 12} 0 ${H - 25}Z`;
  const plateY = front ? H - BUS_BODY.lampRise : 128.5;
  return `<g data-bus-part="${front ? 'windshield' : 'rear-window'}">
    <g data-bus-part="${front ? 'front-fascia' : 'rear-fascia'}" transform="${panelTransform(p.fascia)}">
      <path data-bus-part="rounded-body" d="${rim}" fill="${front ? '#fff9e9' : shade}" stroke="${INK}" stroke-width="2.6"/>
      <path d="${rim}" fill="url(#twp_bus_paint)"/>
      ${front ? `<path d="M1 108Q${W / 2} 119 ${W - 1} 107V125Q${W / 2} 134 1 125Z" fill="${color}"/>
        <path d="M3 110Q${W / 2} 120 ${W - 3} 109" fill="none" stroke="#fff4af" stroke-width="1.9"/>
        <path d="M1 123Q${W / 2} 128 ${W - 1} 123V127Q${W / 2} 132 1 127Z" fill="${shade}"/>`
        : `<path d="M1 87Q${W / 2} 134 ${W - 1} 87L${W - 1} 119Q${W / 2} 135 1 119Z" fill="#fff6de"/>`}
      <path data-bus-part="bumper" d="${bumper}" fill="url(#twp_bus_metal)" stroke="${INK}" stroke-width="2.2"/>
      <path d="M5 129Q${W / 2} 136 ${W - 5} 129" stroke="#f6fcff" stroke-width="2.4" fill="none"/>
      <rect data-bus-part="plate" x="${W / 2 - 8}" y="${plateY - 4}" width="16" height="8" rx="2.2" fill="#ffda75" stroke="${INK}" stroke-width="1.5"/>
    </g>
    <g transform="${panelTransform(p.cap)}">
    ${front ? `<path data-bus-part="wraparound-glass" d="${windscreen}" fill="#142d43" stroke="#213a54" stroke-width="2"/>
      <path d="${glassFace}" fill="url(#twp_bus_glass)" stroke="#41647d" stroke-width="1.6"/>
      <path d="M5 41Q5 34 13 34H${W - 14}" fill="none" stroke="#d1ebf4" stroke-width="2.2"/>
      <path d="M6 60L${W - 9} 42v11L6 71Zm0 16L${W - 9} 58v4L6 80Z" fill="#fff" opacity=".25"/>
      <path d="M7 89Q${W / 2} 79 ${W - 9} 89Q${W / 2} 96 7 89Z" fill="#244461" opacity=".78"/>
      <path d="M9 98Q${W / 2} 105 ${W - 10} 98" fill="none" stroke="url(#twp_bus_metal)" stroke-width="3.4"/>
      <path d="M6 106Q${W / 2} 123 ${W - 5} 106" fill="none" stroke="${shade}" stroke-width="2.3"/>
      <g data-bus-part="front-display">
        <rect x="6" y="13" width="${W - 13}" height="16" rx="7" fill="#0c2033" stroke="#3b5669" stroke-width="1.6"/>
        ${p.wall ? `<path d="M11 21h5M${W - 18} 21h5" stroke="#ffc85c" stroke-width="3" stroke-dasharray="1 3"/>
          <text ${p.cap.axis.x < 0 ? `transform="translate(${W} 0) scale(-1 1)" ` : ''}x="${W / 2}" y="25.5" font-size="13.5" font-weight="950" text-anchor="middle"
            fill="#ffe176" data-artwork-text="true">${o.routeId.slice(-1)}</text>` : ''}
      </g>
      <g data-bus-part="mirrors">${mirror}${p.wall ? '' : `<g transform="translate(${W} 0) scale(-1 1)">${mirror}</g>`}</g>
      <g data-wiper="" transform="translate(18 91)">
        <path d="M0 0L21 -8M12 -12L28 -5" stroke="#233c53" stroke-width="2.6" stroke-linecap="round" fill="none"/>
      </g>
      <path d="M11 92l8-5M8 85l14 2" stroke="#294759" stroke-width="1.8" fill="none"/>`
    : `${glass(4, W - 8)}
      <path d="M${W / 2 - 11} 112h22m-22 4h22m-22 4h22" stroke="${INK}" stroke-width="2.3"/>`}
    </g>
  </g>`;
}

/** This is inserted inside the existing steering-wheel group, so profile scaling and mirroring are inherited. */
export function steeringColumn(cx: number, cy: number, side: boolean): string {
  const dx = side ? 22 : 0;
  return `<g data-bus-part="steering-column" transform="translate(${cx} ${cy})">
    <path d="M0 0L${dx} 10v31" stroke="#143048" stroke-width="8" stroke-linejoin="round" fill="none"/>
    <path d="M0 0L${dx} 10v31" stroke="#738fa0" stroke-width="3.5" stroke-linejoin="round" fill="none"/>
    <path d="M${dx - 10} 25Q${dx - 10} 15 ${dx} 15h25v42h-35Z" fill="#29475f" stroke="#182e43" stroke-width="3"/>
  </g>`;
}

function roadWheels(p: BusViewPose, color: string): string {
  if (!p.wall) return `<g data-bus-part="wheels">${p.wheels.map(a =>
    `<rect x="${a.x - a.width}" y="${a.y + 5}" width="${a.width * 2}" height="${a.radius - 5}" rx="4" fill="#1e2c41"/>
     <path d="M${a.x - 3} ${a.y + 9}v7m6-7v7" stroke="#45556b" stroke-width="1.6"/>`).join('')}</g>`;
  const rubber = mix(color, '#1e3754', .48);
  return `<g data-bus-part="wheel-arches">${p.wheels.map(a => `
    <g transform="translate(${a.x} ${a.y}) scale(${a.width / tire} 1)">
      <path d="M-22 6V0a22 22 0 0 1 44 0v6Z" fill="#16243c" stroke="${INK}" stroke-width="2"/>
      <path d="M-22 6V0a22 22 0 0 1 44 0v6" fill="none" stroke="${rubber}" stroke-width="3.6"/>
      <path d="M-22 -1a22 22 0 0 1 40-12" fill="none" stroke="#fffae7" stroke-width="1.8"/>
    </g>`).join('')}</g>
    <g data-bus-part="wheels">${p.wheels.map(a => `
    <g transform="translate(${a.x} ${a.y}) scale(${a.width / tire} 1)">
      <ellipse cy="${tire}" rx="18" ry="3.2" fill="#24263a" opacity=".34"/>
      <circle cx="${p.side === 'right' ? 3 : -3}" cy="-1.3" r="${tire}" fill="#131d30"/>
      <circle r="${tire}" fill="url(#twp_bus_rubber)" stroke="#132137" stroke-width="1.6"/>
      <path d="M-15 -2A15 15 0 0 1 8 -13" stroke="#8190a1" stroke-width="1.6" fill="none"/>
      <circle r="11.8" fill="url(#twp_bus_metal)" stroke="#172a43" stroke-width="1.8"/>
      <circle r="8.2" fill="#536c84" stroke="#819aac" stroke-width="1.5"/>
      <path data-spoke="" d="M0 -7V7M-6 -3.5L6 3.5M-6 3.5L6 -3.5" stroke="#e1eef2" stroke-width="2.7" data-gpu-subpart=""/>
      <circle r="4.5" fill="url(#twp_bus_metal)" stroke="#233f5a" stroke-width="1.3"/>
      <circle r="2.5" fill="${color}"/>
    </g>`).join('')}</g>`;
}

function passengerWindows(p: BusViewPose): string {
  // Keep actors in the world frame. Only the glass crops at the sill; the body never skews their faces.
  const axis = Math.abs(p.wall?.axis.x ?? 1);
  const window = (a: { x: number; y: number }, id: string, width: number) => {
    const w = width * axis;
    const h = glassH - 7 - Math.abs(p.wall?.axis.y ?? 0) * width;
    return `<svg data-window="${id}" x="${f1(a.x - w / 2)}" y="${f1(a.y - h / 2)}" width="${f1(w)}" height="${f1(h)}" overflow="hidden"/>`;
  };
  return `<g data-bus-part="passengers">${p.windows.map((a, i) => window(a, String(i), p.wall ? 33 : 23)).join('')}</g>
    ${p.driver ? window(p.driver, 'driver', p.wall ? cabPane.end - cabPane.start - 4 : W - 16) : ''}
  `;
}

function lamps(p: BusViewPose, o: BusArtOptions): string {
  const { head, tail, door: sill, ground } = p;
  const dx = p.side === 'left' ? -1 : 1;
  const glow = tail.map(a => `<ellipse cx="${a.x}" cy="${a.y}" rx="15" ry="13" fill="url(#twp_bus_glow_red)"/>`).join('');
  const lamp = (n: number) => {
    const a = head[n];
    // Align the recess with its panel. Mirror the bezels inwards, not the plane itself.
    const sign = n ? -1 : 1;
    const { x, y } = p.end === 'front' ? p.fascia.axis : { x: .7, y: 0 };
    return `<g transform="matrix(${x * sign} ${y * sign} 0 1 ${a.x} ${a.y})">
      <path d="M-7 -2Q-7 -5 -3 -5L5 -4Q9 -3 6 2Q5 5 1 5H-2Q-7 5-7-2Z" fill="#233e57" stroke="${INK}" stroke-width="1.5"/>
      <path d="M-5 -2Q-5 -4 -2 -4L4 -3Q7 -3 5 1Q4 4 1 4H-2Q-5 4-5-2Z" fill="url(#twp_bus_metal)"/>
      <ellipse rx="3.6" ry="2.7" fill="#fff4b9" stroke="#ad8451" stroke-width=".8"/>
      <path d="M-2 -1h3" stroke="#fff" stroke-width="1.4"/>
    </g>`;
  };
  return `<g data-bus-part="headlamp">${head.map((_, n) => lamp(n)).join('')}</g>
    <g data-bus-part="taillamp">${tail.map(a => `
      <rect x="${a.x - 3.1}" y="${a.y - 6}" width="6.2" height="12" rx="2.4" fill="#d04b60" stroke="${INK}" stroke-width="1.5"/>
      <path d="M${a.x - 1.6} ${a.y - 3}h3.2" stroke="#ffd8bb" stroke-width="1.6"/>`).join('')}</g>
    <g class="bus-headlights" data-bus-part="headlights" data-x="${head[0]?.x ?? 0}" data-y="${head[0]?.y ?? 0}" opacity="${BUS_ART.headOpacity[o.lights]}" data-gpu-subpart="">
      ${head.map(a => `<ellipse cx="${a.x + (p.side ? dx * BUS_BODY.lampRise : 0)}" cy="${a.y + BUS_BODY.lampRise + (p.direction.includes('S') ? 23 : 0)}"
        rx="${p.side ? 36 : 22}" ry="${p.side ? 15 : 30}" fill="url(#twp_bus_beam)"/>
        <circle cx="${a.x}" cy="${a.y}" r="3.4" fill="#fffbe9"/>`).join('')}
    </g>
    <g class="bus-taillights" data-bus-part="taillights" data-x="${tail[0]?.x ?? 0}" data-y="${tail[0]?.y ?? 0}" opacity="${BUS_ART.tailOpacity[o.lights]}" data-gpu-subpart="">${glow}</g>
    <g class="bus-brakelights" data-bus-part="brakelights" data-x="${tail[0]?.x ?? 0}" data-y="${tail[0]?.y ?? 0}" opacity="${o.braking ? 1 : 0}" data-gpu-subpart="">
      ${glow}${tail.map(a => `<circle cx="${a.x}" cy="${a.y}" r="3.4" fill="#ff3447"/>`).join('')}
    </g>
    <g class="bus-doorlight" data-bus-part="doorlight" opacity="${o.doorOpen && !sill.far ? 1 : 0}" data-gpu-subpart="">
      ${sill.far ? '' : `<ellipse cx="${sill.x}" cy="${sill.y + 8}" rx="${sill.width * .8}" ry="14" fill="url(#twp_bus_glow_warm)"/>
       <rect x="${sill.x - 8}" y="${sill.y - sill.height - 5}" width="16" height="3" rx="1.5" fill="#fff7a6" stroke="#d8944c"/>`}
    </g>
    ${[-1, 1].map((side, i) => {
      const a = head[i] ?? tail[i];
      return `<circle data-indicator="${side}" cx="${a?.x ?? 0}" cy="${(a?.y ?? ground) - 8}" r="3" fill="#ffba24" stroke="#ffeb90" opacity="0"/>`;
    }).join('')}`;
}

/** Shared vertical panels and a separate roof plane keep all eight views tied to the same curb and axles. */
export function renderBusInner(o: BusArtOptions): string {
  const p = o.pose ?? BUS_VIEW_POSES[0];
  const { number, emblem } = p;
  const trim = mix(o.color, '#fffeee', .55);
  return `<g class="bus48" data-bus-route="${o.routeId}" data-view="${p.direction}" stroke-linejoin="round" stroke-linecap="round">
    ${chassis(p)}
    ${sideBody(p, o.color, trim)}
    ${endBody(p, o)}
    ${roadWheels(p, o.color)}
    ${roof(p, trim)}
    ${passengerWindows(p)}
    ${emblem ? `<g transform="translate(${emblem.x} ${emblem.y}) scale(1.3)">${livery(o.busId)}</g>` : ''}
    ${busDoor(p, o.doorOpen)}
    <g data-bus-part="route-number" transform="translate(${number.x} ${number.y})">
      <rect x="-19" y="-10" width="38" height="21" rx="7" fill="${INK}" stroke="#fffae2" stroke-width="1.8"/>
      <rect x="-16" y="-7" width="32" height="15" rx="4" fill="#142e44"/>
      <path d="M-13 0h2M11 0h2" stroke="#ffd96a" stroke-width="2.8"/>
      <text text-anchor="middle" y=".6" font-size="15" font-weight="950" fill="#fff9dd" data-artwork-text="true" dominant-baseline="central">${o.routeId.slice(-1)}</text>
    </g>
    ${lamps(p, o)}
  </g>`;
}

// ───────────────────── 车库场地（静态地面层）─────────────────────

const ASPHALT = '#D2CCC3';
const PAINT = '#FFFDF9';
const YARD_C = { kerb: '#B5A999', yellow: '#FDE047', bayLine: '#F8FAFC' } as const;

/**
 * 车库与行车道（48 号 §3.1）：室外停车场的沥青场地、4 个并排车位与车位号、车位挡块、通道虚线、
 * 出入口标线、从出入口铺到车行道的行车道，以及场地东南角一盏夜间常亮的安全灯灯杆。
 * 全部几何取自 BUS_DEPOT_SEED 与 BUS_DEPOT_DRIVEWAY，画在 environment 层（townGroundMarkup 之后）。
 */
export function busDepotGroundMarkup(): string {
  const d = BUS_DEPOT_SEED;
  const w = d.x1 - d.x0;
  const h = d.y1 - d.y0;
  const slotH = d.slotLength;
  const slotW = d.slotWidth;
  const { x: gateL, w: gateWidth } = BUS_DEPOT_DRIVEWAY;
  const gateR = gateL + gateWidth;
  const slots = d.slots
    .map((s, i) => {
      const x = s.x - slotW / 2;
      const y = s.y - slotH / 2;
      return `<g class="twg-depot-slot" data-depot-slot="${i}">
        <path d="M${f1(x)} ${f1(y + slotH)}V${f1(y)}H${f1(x + slotW)}V${f1(y + slotH)}" fill="none" stroke="${YARD_C.bayLine}" stroke-width="2.6" stroke-linejoin="round"/>
        <rect x="${f1(s.x - 28)}" y="${f1(y + 2)}" width="56" height="4" rx="2" fill="#94A3B8"/>
        <rect x="${f1(s.x - BUS_VEHICLE.width / 2)}" y="${f1(s.y - BUS_VEHICLE.length / 2)}" width="${BUS_VEHICLE.width}" height="${BUS_VEHICLE.length}" rx="14" fill="none" stroke="${YARD_C.bayLine}" stroke-width="1.6" stroke-dasharray="8 7" opacity="0.8"/>
        <text x="${f1(s.x)}" y="${f1(y + 48)}" text-anchor="middle" font-size="22" font-weight="900" fill="${PAINT}" font-family="var(--font-cute)" data-artwork-text="true">${i + 1}</text>
      </g>`;
    })
    .join('');
  let dashes = '';
  for (let x = d.x0 + 22; x <= d.x1 - 22; x += 26) dashes += `M${x} ${d.aisleY}h13`;
  const lamp = depotSafetyLamp();
  // 行车道穿过人行道的那一段：上下两条黄线画在路缘带上（人行道外缘与车行面之间）
  const section = ROAD_CROSS_SECTION.main;
  const kerbTop = SOUTH_RESIDENTIAL_Y - section.vehicleHalf - section.curb - section.sidewalk;
  const kerbBottom = SOUTH_RESIDENTIAL_Y - section.vehicleHalf - section.curb;
  return `<g class="twg-depot" data-bus-depot="true">
    <rect x="${gateL}" y="${d.y1 - 4}" width="${gateWidth}" height="${f1(BUS_DEPOT_DRIVEWAY.h + 4)}" fill="${ASPHALT}"/>
    <path d="M${gateL + 3} ${d.y1}V${f1(d.y1 + BUS_DEPOT_DRIVEWAY.h)}M${gateR - 3} ${d.y1}V${f1(d.y1 + BUS_DEPOT_DRIVEWAY.h)}" stroke="${PAINT}" stroke-width="3" stroke-dasharray="12 9" fill="none"/>
    <path d="M${gateL} ${kerbTop}h${gateWidth}M${gateL} ${kerbBottom}h${gateWidth}" stroke="${YARD_C.yellow}" stroke-width="4" fill="none"/>
    <rect x="${d.x0}" y="${d.y0}" width="${w}" height="${h}" rx="18" fill="${ASPHALT}" stroke="${YARD_C.kerb}" stroke-width="2.4"/>
    <rect x="${d.x0 + 14}" y="${d.y0 + 12}" width="${w - 28}" height="${h - 24}" rx="12" fill="#FFFFFF" opacity="0.18"/>
    ${slots}
    <path d="${dashes}" stroke="${PAINT}" stroke-width="2.6" stroke-linecap="round" fill="none" opacity="0.85"/>
    <rect x="${gateL}" y="${d.y1 - 8}" width="${gateWidth}" height="8" fill="${YARD_C.yellow}" opacity="0.9"/>
    <path d="M${d.gate.x - 9} ${d.y1 - 34}l9 -12l9 12Z" fill="${YARD_C.yellow}"/>
    <text x="${f1((d.x0 + d.x1) / 2)}" y="${f1(d.aisleY - 22)}" text-anchor="middle" font-size="19" font-weight="900" fill="${PAINT}" font-family="var(--font-cute)" data-artwork-text="true">BUS DEPOT · 公交车库</text>
    ${lamp}
  </g>`;
}

/** 车库安全灯灯杆的位置：场地东南角（车位 4 的外侧），灯头伸向场地内 */
export const DEPOT_SAFETY_LAMP = { x: BUS_DEPOT_SEED.x1 - 14, y: BUS_DEPOT_SEED.y1 - 10 } as const;

/** 安全灯灯杆的灯具本体（静态层）：白天是灯杆，夜里灯头与光池在灯光层（busCompanyLightMarkup） */
function depotSafetyLamp(): string {
  const { x, y } = DEPOT_SAFETY_LAMP;
  return `<g class="twg-depot-lamp" data-depot-lamp="true">
    <ellipse cx="${x}" cy="${y}" rx="10" ry="4" fill="rgba(60,60,70,0.24)"/>
    <rect x="${x - 3}" y="${y - 58}" width="6" height="58" rx="2.4" fill="#64748B"/>
    <path d="M${x} ${y - 56}h-20" stroke="#64748B" stroke-width="4" stroke-linecap="round"/>
    <path d="M${x - 30} ${y - 60}h14l-3 8h-8Z" fill="#475569"/>
  </g>`;
}

/**
 * 每个公交站的候车地面（48 号 §3.2）：雨棚与候车椅脚下的一块铺装 + 靠人行道一侧的黄色提示条，
 * 线路牌脚下另有一小块。位置取落位后的雨棚 / 线路牌实例，画在 environment 层；只是地面美术，不改行走面。
 */
export function busStopPadMarkup(): string {
  const props = townProps();
  const pads = props.byKind('town.bus_shelter')
    .map((s) => `<g class="twg-bus-pad" data-bus-pad="${s.busStopId}">
      <rect x="${s.x - 66}" y="${s.y - 52}" width="132" height="58" rx="10" fill="#F9EBD0" stroke="#E6D5B6" stroke-width="1.6"/>
      <rect x="${s.x - 62}" y="${s.y - 50}" width="124" height="5" rx="2.5" fill="#FDE047" opacity="0.85"/>
      <path d="M${s.x - 58} ${s.y + 2}h116" stroke="#E6D5B6" stroke-width="1.4"/>
    </g>`)
    .join('');
  const boards = props.byKind('town.bus_route_board')
    .map((b) => `<rect x="${b.x - 20}" y="${b.y - 30}" width="40" height="34" rx="8" fill="#F9EBD0" stroke="#E6D5B6" stroke-width="1.4"/>`)
    .join('');
  return `<g class="twg-bus-pads">${pads}${boards}</g>`;
}

// ───────────────────── 夜间灯光（灯光层）─────────────────────

/**
 * 公交公司与车库的夜间灯光（画在夜色遮罩之上）：
 * 员工门的门口灯（主门的门口灯在 townLightLayerMarkup 里）、两盏入口壁灯的亮灯面、车库安全灯的光池与亮灯面。
 * 亮度全部由场景已有的 CSS 变量驱动（--tw-interior / --tw-lamp），时间边界之外零 DOM 写入。
 */
export function busCompanyLightMarkup(): string {
  const b = TOWN_BUILDINGS.find((it) => it.id === 'bus_company');
  if (!b) return '';
  const base = buildingBaseY(b);
  const staff = b.exitDoor;
  const staffDoor = staff ? `<ellipse class="tw-door-glow" cx="${staff.x}" cy="${base - staff.height - 12}" rx="30" ry="16" fill="url(#twp_glow)"/>` : '';
  // 两盏入口壁灯（townFacades.ts 的 entranceLamp：灯头圆心在门楣上方 17）
  const lamps = [b.door, staff ?? b.door]
    .map((d) => `<circle class="tw-door-glow" cx="${d.x}" cy="${base - d.height - 26 - 17}" r="11" fill="url(#twp_glow)"/>`)
    .join('');
  const { x, y } = DEPOT_SAFETY_LAMP;
  const depot = `<g class="tw-depot-lamp">
    <ellipse class="tw-depot-glow" cx="${x - 42}" cy="${y - 8}" rx="118" ry="62" fill="url(#twp_glow)"/>
    <circle class="tw-depot-glow" cx="${x - 23}" cy="${y - 56}" r="10" fill="url(#twp_glow)"/>
  </g>`;
  return `${staffDoor}${lamps}${depot}`;
}
