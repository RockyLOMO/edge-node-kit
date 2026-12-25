/**
 * 48 号公交美术：公交车、车库场地、站牌候车地面与公交公司 / 车库的夜间灯光。
 *
 * - 车身、车库、车位的几何全部来自 core/scene/busContracts.ts（BUS_VEHICLE / BUS_DEPOT_SEED）与 townLayout / townProps，
 *   这里只负责把几何画出来，不认识第二套坐标；车门位置取 townProps 的停靠几何（上车点 / 下车点）；
 * - 车灯绑定在车身局部坐标上（车头朝 +x，右侧 = +y），场景只按行驶方向旋转整个组，从不镜像；
 * - 夜间光晕一律是「复用的 radialGradient + 低透明度椭圆」，不用 feGaussianBlur（iPad 性能红线，48 号 §11.8）；
 * - 这段标记里引用的渐变 id 都以 twp_ 开头、定义在 busArtSymbols()（也并进了 townPropSymbols()），
 *   场景用和景物实例一样的 propRefs(scopeIds(标记, uid)) 包一层就能引用上。
 * renderer 只输出美术，不读写存档、不计时、不寻路。
 */
import { BUS_DEPOT_SEED, BUS_VEHICLE, type BusRouteId } from '../../core/scene/bus_company/busContracts';
import { BUS_DEPOT_DRIVEWAY, BUS_STOP_GEOMETRY_48, townProps } from '../../core/scene/town/townProps';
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
  readonly routeId: BusRouteId;
  readonly doorOpen: boolean;
  readonly braking: boolean;
  /** off = 白天 / 入库熄火；dusk = 18:00 后渐亮；night = 19:00–06:00 全亮 */
  readonly lights: BusLights;
}

/**
 * 车身局部的关键位置（原点 = 车身中心，车头朝 +x，右侧 = +y）。
 * 门的开孔与 townProps 的停靠几何对齐：后门中心 x = 上车点偏移（−38），前门中心 x = 下车点偏移（+30）。
 */
export const BUS_ART = {
  halfLength: BUS_VEHICLE.length / 2,
  halfWidth: BUS_VEHICLE.width / 2,
  headlight: { x: 66, y: 20 },
  taillight: { x: -67, y: 21 },
  door: { rear: BUS_STOP_GEOMETRY_48.boardingDx, front: BUS_STOP_GEOMETRY_48.alightDx, y: 23, width: 30 },
  /** 行车灯强度：dusk 时前灯保持 0.65 的最低可见度 */
  headOpacity: { off: 0, dusk: 0.65, night: 1 } as Record<BusLights, number>,
  tailOpacity: { off: 0, dusk: 0.6, night: 1 } as Record<BusLights, number>,
  /** 车头前方留 50 给两束灯光池、车尾留 26 给刹车灯光晕 */
  viewBox: '-96 -60 216 120',
} as const;

const GLASS = '#E0F2FE';
const GLASS_LINE = '#0284C7';

const routeNumber = (routeId: BusRouteId): string => routeId.replace(/^bus_/, '');

/** 右侧（+y）的一扇门：关门是两扇玻璃门叶，开门是滑开的门叶露出深色门洞与踏板边线 */
function busDoor(cx: number, open: boolean): string {
  const x0 = cx - BUS_ART.door.width / 2;
  const y = BUS_ART.door.y - 6;
  const w = BUS_ART.door.width;
  const attrs = `data-bus-part="door" data-x="${cx}" data-y="${BUS_ART.door.y}"`;
  return open
    ? `<g ${attrs}><rect x="${x0}" y="${y}" width="${w}" height="12" rx="2" fill="#1E293B" opacity="0.8"/>
        <rect x="${x0 + 1}" y="${y + 1}" width="8" height="10" rx="1.5" fill="${GLASS}" stroke="${GLASS_LINE}" stroke-width="1"/>
        <rect x="${x0 + w - 9}" y="${y + 1}" width="8" height="10" rx="1.5" fill="${GLASS}" stroke="${GLASS_LINE}" stroke-width="1"/>
        <path d="M${x0 + 5} ${y + 6.5}h${w - 10}" stroke="#BAE6FD" stroke-width="1.2" stroke-dasharray="2.5 2" fill="none"/></g>`
    : `<g ${attrs}><rect x="${x0}" y="${y}" width="${w}" height="12" rx="3" fill="${GLASS}" stroke="${GLASS_LINE}" stroke-width="1.2"/>
        <path d="M${cx} ${y + 0.5}v11" stroke="${GLASS_LINE}" stroke-width="1.2"/>
        <rect x="${x0 + 2}" y="${y + 1.5}" width="${w - 4}" height="3.4" rx="1.7" fill="#FFFFFF" opacity="0.55"/></g>`;
}

/**
 * 公交车的内部标记（局部坐标，车头朝 +x）：故事书风格的圆角小巴，长 140、宽 58。
 * 结构：影子 → 车轮 → 车身 → 车顶 → 侧窗 → 右侧两扇门 → 挡风玻璃与路牌 → 灯具本体 → 车灯组。
 * 每个灯组带 data-bus-part，透明度直接写进标记：前灯 / 尾灯跟 lights，刹车灯跟 braking，门灯跟 doorOpen，互不相干。
 */
export function renderBusInner(o: BusArtOptions): string {
  const L = BUS_ART.halfLength;
  const W = BUS_ART.halfWidth;
  const edge = mix(o.color, '#0F2A4A', 0.62);
  const roof = mix(o.color, '#FFFFFF', 0.5);
  const number = routeNumber(o.routeId);
  const head = BUS_ART.headOpacity[o.lights];
  const tail = BUS_ART.tailOpacity[o.lights];
  const windows = (y: number, xs: readonly number[], w: number): string =>
    xs.map((x) => `<rect x="${x}" y="${y}" width="${w}" height="9" rx="3" fill="${GLASS}" stroke="${GLASS_LINE}" stroke-width="1"/>`).join('');
  const hl = BUS_ART.headlight;
  const tl = BUS_ART.taillight;
  return `<g class="bus48" data-bus-route="${o.routeId}">
    <ellipse cx="0" cy="3" rx="${L + 2}" ry="${W + 2}" fill="rgba(60,60,70,0.22)"/>
    <g data-bus-part="wheels">${[-42, 42].map((x) => `<rect x="${x - 6}" y="${W - 5}" width="12" height="9" rx="3.5" fill="#334155"/><rect x="${x - 6}" y="${-W - 4}" width="12" height="9" rx="3.5" fill="#334155"/>`).join('')}</g>
    <rect x="${-L}" y="${-W}" width="${L * 2}" height="${W * 2}" rx="16" fill="${o.color}" stroke="${edge}" stroke-width="2.4"/>
    <rect x="${-L + 11}" y="${-W + 8}" width="${L * 2 - 24}" height="${W * 2 - 16}" rx="11" fill="${roof}" opacity="0.55"/>
    <rect class="bus-weather-snow" x="${-L + 13}" y="${-W + 10}" width="${L * 2 - 30}" height="${W * 2 - 20}" rx="9" fill="#FFFFFF"/>
    <path class="bus-weather-wet" d="M${-L + 16} ${-W + 13}H${L - 22}M${-L + 16} ${W - 13}H${L - 22}" stroke="#E0F2FE" stroke-width="2.4" stroke-linecap="round"/>
    <path d="M${-L + 2} ${-W + 6}H${L - 18}M${-L + 2} ${W - 6}H${L - 18}" stroke="#FFFFFF" stroke-width="2" opacity="0.4" stroke-linecap="round"/>
    ${windows(-25, [-52, -28, -4, 20], 18)}
    ${windows(16, [-18], 18)}${windows(16, [48], 8)}
    <rect x="${-66}" y="-13" width="5" height="26" rx="2" fill="${GLASS}" stroke="${GLASS_LINE}" stroke-width="1"/>
    ${busDoor(BUS_ART.door.rear, o.doorOpen)}${busDoor(BUS_ART.door.front, o.doorOpen)}
    <path d="M56 -23Q70 -14 70 0Q70 14 56 23L49 23Q60 12 60 0Q60 -12 49 -23Z" fill="${GLASS}" stroke="${GLASS_LINE}" stroke-width="1.4" stroke-linejoin="round"/>
    <path d="M54 -19Q64 -11 64 0Q64 11 54 19" stroke="#FFFFFF" stroke-width="2" opacity="0.6" fill="none"/>
    <rect x="49" y="-9" width="7" height="18" rx="2" fill="#0F172A"/>
    <text x="52.5" y="0" text-anchor="middle" font-size="7.4" font-weight="900" fill="#FEF08A" font-family="var(--font-cute)" data-artwork-text="true" dominant-baseline="central" transform="rotate(90 52.5 0)">${number}</text>
    <circle cx="${-12}" cy="0" r="15" fill="#FFFFFF" opacity="0.86" stroke="${edge}" stroke-width="1.4"/>
    <text x="-12" y="1" text-anchor="middle" font-size="19" font-weight="900" fill="${edge}" font-family="var(--font-cute)" data-artwork-text="true" dominant-baseline="central">${number}</text>
    <g data-bus-part="headlamp" data-x="${hl.x}" data-y="${-hl.y} ${hl.y}"><circle cx="${hl.x}" cy="${-hl.y}" r="4" fill="#FEF9E7" stroke="#94A3B8" stroke-width="1"/><circle cx="${hl.x}" cy="${hl.y}" r="4" fill="#FEF9E7" stroke="#94A3B8" stroke-width="1"/></g>
    <g data-bus-part="taillamp" data-x="${tl.x}" data-y="${-tl.y} ${tl.y}"><rect x="${tl.x - 3}" y="${-tl.y - 4}" width="6" height="8" rx="2" fill="#B91C1C"/><rect x="${tl.x - 3}" y="${tl.y - 4}" width="6" height="8" rx="2" fill="#B91C1C"/></g>
    <g class="bus-headlights" data-bus-part="headlights" data-x="${hl.x}" data-y="${-hl.y} ${hl.y}" opacity="${head}">
      <circle cx="${hl.x}" cy="${-hl.y}" r="4.6" fill="#FFF6D8"/><circle cx="${hl.x}" cy="${hl.y}" r="4.6" fill="#FFF6D8"/>
      <ellipse cx="94" cy="-15" rx="26" ry="12" fill="url(#twp_bus_beam)" transform="rotate(-5 66 -20)"/>
      <ellipse cx="94" cy="15" rx="26" ry="12" fill="url(#twp_bus_beam)" transform="rotate(5 66 20)"/>
    </g>
    <g class="bus-taillights" data-bus-part="taillights" data-x="${tl.x}" data-y="${-tl.y} ${tl.y}" opacity="${tail}">
      <ellipse cx="${tl.x - 2}" cy="${-tl.y}" rx="12" ry="8" fill="url(#twp_bus_glow_red)"/><ellipse cx="${tl.x - 2}" cy="${tl.y}" rx="12" ry="8" fill="url(#twp_bus_glow_red)"/>
    </g>
    <g class="bus-brakelights" data-bus-part="brakelights" data-x="${tl.x}" data-y="${-tl.y} ${tl.y}" opacity="${o.braking ? 1 : 0}">
      <rect x="${tl.x - 4}" y="${-tl.y - 5}" width="8" height="10" rx="2.5" fill="#FF3B3B"/><rect x="${tl.x - 4}" y="${tl.y - 5}" width="8" height="10" rx="2.5" fill="#FF3B3B"/>
      <ellipse cx="${tl.x - 5}" cy="${-tl.y}" rx="17" ry="11" fill="url(#twp_bus_glow_red)"/><ellipse cx="${tl.x - 5}" cy="${tl.y}" rx="17" ry="11" fill="url(#twp_bus_glow_red)"/>
    </g>
    <g class="bus-doorlight" data-bus-part="doorlight" data-x="${BUS_ART.door.rear} ${BUS_ART.door.front}" data-y="32" opacity="${o.doorOpen ? 1 : 0}">
      ${[BUS_ART.door.rear, BUS_ART.door.front].map((cx) => `<ellipse cx="${cx}" cy="31" rx="21" ry="9" fill="url(#twp_bus_glow_warm)"/><circle cx="${cx}" cy="29" r="2.8" fill="#FFE9A8"/>`).join('')}
    </g>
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
  const gateL = d.gate.x - 50;
  const gateR = d.gate.x + 50;
  const slots = d.slots
    .map((s, i) => {
      const x = s.x - slotW / 2;
      const y = s.y - slotH / 2;
      return `<g class="twg-depot-slot" data-depot-slot="${i}">
        <path d="M${f1(x)} ${f1(y + slotH)}V${f1(y)}H${f1(x + slotW)}V${f1(y + slotH)}" fill="none" stroke="${YARD_C.bayLine}" stroke-width="2.6" stroke-linejoin="round"/>
        <rect x="${f1(s.x - 28)}" y="${f1(y + 6)}" width="56" height="7" rx="3" fill="#94A3B8"/>
        <rect x="${f1(s.x - 29)}" y="${f1(y + 17)}" width="58" height="136" rx="14" fill="none" stroke="${YARD_C.bayLine}" stroke-width="1.6" stroke-dasharray="8 7" opacity="0.8"/>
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
    <rect x="${gateL}" y="${d.y1 - 4}" width="100" height="${f1(BUS_DEPOT_DRIVEWAY.h + 4)}" fill="${ASPHALT}"/>
    <path d="M${gateL + 3} ${d.y1}V${f1(d.y1 + BUS_DEPOT_DRIVEWAY.h)}M${gateR - 3} ${d.y1}V${f1(d.y1 + BUS_DEPOT_DRIVEWAY.h)}" stroke="${PAINT}" stroke-width="3" stroke-dasharray="12 9" fill="none"/>
    <path d="M${gateL} ${kerbTop}h100M${gateL} ${kerbBottom}h100" stroke="${YARD_C.yellow}" stroke-width="4" fill="none"/>
    <rect x="${d.x0}" y="${d.y0}" width="${w}" height="${h}" rx="18" fill="${ASPHALT}" stroke="${YARD_C.kerb}" stroke-width="2.4"/>
    <rect x="${d.x0 + 14}" y="${d.y0 + 12}" width="${w - 28}" height="${h - 24}" rx="12" fill="#FFFFFF" opacity="0.18"/>
    ${slots}
    <path d="${dashes}" stroke="${PAINT}" stroke-width="2.6" stroke-linecap="round" fill="none" opacity="0.85"/>
    <rect x="${gateL}" y="${d.y1 - 8}" width="100" height="8" fill="${YARD_C.yellow}" opacity="0.9"/>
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
