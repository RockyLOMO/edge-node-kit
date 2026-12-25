import { worldClock } from '../../core/scene/clock/worldClock';
/**
 * 48 号 §3.1：星光公交公司室内的绘本风 SVG 美术（1200×720，与小屋 / 超市 / 银行同一世界尺度）。
 *
 * - 墙、门、设施、排队点的位置全部取自 core/scene/busCompanySceneDef.ts，这里不认识第二套坐标；
 * - 候车长椅、饮水机、大门复用已有的公共设施组件（bankFixtures / marketFixtures / objects/door），只换主题色和尺寸；
 * - 营业牌上的时刻读 shared/worldSchedule 的营业表；线路牌上的站序读 busContracts 的两条线路；
 * - 调度板上每辆车「在路上 / 在车库」由调用方给（busWork.busFleetDisplay 按营业表推算），renderer 不自己看时间；
 * - 只输出美术：不读写存档、不计时、不寻路。
 */
import { BUS_PRODUCT_MAP, type BusProductId } from '../../../../shared/bus_company/bus';
import { formatMinuteOfDay } from '../../../../shared/clock/worldSchedule';
import { BUS_MIN_HEADWAY_MS, BUS_ROUTE_SEEDS, type BusStopId } from '../../core/scene/bus_company/busContracts';
import {
  BUS_COMPANY_FLOOR,
  BUS_COMPANY_PROP_MAP,
  BUS_COMPANY_QUEUE_SPOTS,
  BUS_COMPANY_WALLS,
  BUS_COMPANY_WORLD_H,
  BUS_COMPANY_WORLD_W,
  type BusCompanyPropDef,
  type BusCompanyPropId,
} from '../../core/scene/bus_company/busCompanySceneDef';
import { renderWaitingBenchSVG } from '../fixtures/bankFixtures';
import { renderWaterDispenserSVG } from '../fixtures/marketFixtures';
import { DOUBLE_DOOR_THEMES, renderDoubleDoorSVG } from '../objects/door';
import { svgUid } from '../uid';

/** 线路牌上的短站名（画面美术，不朗读） */
const STOP_SHORT: Readonly<Record<BusStopId, string>> = {
  bus_magic: 'Magic',
  bus_market: 'Market',
  bus_plaza: 'Plaza',
  bus_bank: 'Bank',
  bus_park: 'Park',
  bus_home_e: 'E.Homes',
  bus_home_s: 'S.Homes',
  bus_company: 'Bus Co.',
};

/** 四种票卡的配色：现金票鹅黄、体验卡薄荷绿、快乐卡天蓝、畅游卡粉 */
const PASS_STYLE: Readonly<Record<BusProductId, { readonly fill: string; readonly edge: string; readonly ink: string }>> = {
  bus_cash_single: { fill: '#FEF3C7', edge: '#D97706', ink: '#92400E' },
  bus_pass_4: { fill: '#BBF7D0', edge: '#059669', ink: '#065F46' },
  bus_pass_10: { fill: '#BAE6FD', edge: '#0284C7', ink: '#075985' },
  bus_pass_20: { fill: '#FBCFE8', edge: '#DB2777', ink: '#9D174D' },
};

/** 按 id 取设施定义：注册表是完整的，查不到就是代码写错了（类型上不用每处再判空） */
const propOf = (id: BusCompanyPropId): BusCompanyPropDef => BUS_COMPANY_PROP_MAP.get(id)!;

const esc = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

/** 小公交车图形（票卡和招牌上用；车头朝右） */
function busGlyph(edge: string): string {
  return `<g class="bc-bus-glyph"><rect x="-8" y="-7" width="16" height="11" rx="3" fill="${edge}"/><rect x="-5.5" y="-5" width="4" height="3.6" rx="0.8" fill="#FFFFFF" opacity="0.9"/><rect x="0.8" y="-5" width="4" height="3.6" rx="0.8" fill="#FFFFFF" opacity="0.9"/><circle cx="-4.2" cy="5" r="1.8" fill="#1F2937"/><circle cx="4.2" cy="5" r="1.8" fill="#1F2937"/></g>`;
}

/** 卡面顶栏的英文名：长名字（TOWN ADVENTURER）按长度缩小字号，保证整段落在 64 宽的卡面里 */
function passTitleFontSize(name: string): number {
  return Math.min(6.2, 54 / (name.length * 0.72));
}

/**
 * 一张公交票卡（64×40，原点在卡片中心）：柜台上的样品、套餐按钮、售票时递给顾客的东西都是这一张。
 * 卡面只写整数次数（48 号 §11.2：不出现均价小数）。
 */
export function renderBusPassCardSVG(productId: BusProductId): string {
  const st = PASS_STYLE[productId];
  const product = BUS_PRODUCT_MAP[productId];
  const rides = product.rides === 1 ? '1 ride' : `${product.rides} rides`;
  const title = product.en.toUpperCase();
  return `<g class="bus-pass-card" data-bus-pass="${productId}">
    <rect x="-31" y="-18" width="62" height="40" rx="7" fill="rgba(91,46,72,0.14)"/>
    <rect x="-32" y="-20" width="64" height="40" rx="7" fill="${st.fill}" stroke="${st.edge}" stroke-width="2.4"/>
    <path d="M-25 -20h50a7 7 0 0 1 7 7v3h-64v-3a7 7 0 0 1 7 -7Z" fill="${st.edge}"/>
    <text x="0" y="-11.5" text-anchor="middle" font-size="${passTitleFontSize(title).toFixed(2)}" font-weight="900" fill="#FFFFFF" data-artwork-text="true">${esc(title)}</text>
    <g transform="translate(-17 7)">${busGlyph(st.edge)}</g>
    <text x="9" y="6.5" text-anchor="middle" font-size="7.4" font-weight="900" fill="${st.ink}" data-artwork-text="true">${rides}</text>
    <text x="9" y="14.5" text-anchor="middle" font-size="5.6" font-weight="700" fill="${st.ink}" opacity="0.85" data-artwork-text="true">${esc(product.zh)}</text>
  </g>`;
}

// ───────────────────── 房间：地面、墙体、墙面装饰 ─────────────────────

/** 线路牌（北墙上）：两条线路各一行，按真实站序画站点和短站名 */
function routeBoardArt(): string {
  const b = propOf('route_board');
  const rows = BUS_ROUTE_SEEDS.map((route, i) => {
    const top = b.y + 24 + i * 35;
    const xs = route.stopOrder.map((_stop, k) => b.x + 108 + k * 55);
    const dots = route.stopOrder
      .map((stop, k) => `<circle cx="${xs[k]}" cy="${top + 21}" r="3.6" fill="#FFFFFF" stroke="${route.color}" stroke-width="2.6"/><text x="${xs[k]}" y="${top + 11}" text-anchor="middle" font-size="6.2" font-weight="700" fill="#E0F2FE" data-artwork-text="true">${STOP_SHORT[stop]}</text>`)
      .join('');
    return `<g class="bc-route-row" data-bus-route-row="${route.id}">
      <text x="${b.x + 12}" y="${top + 13}" font-size="7.8" font-weight="900" fill="${route.color}" data-artwork-text="true">${i + 1} · ${route.en}</text>
      <text x="${b.x + 12}" y="${top + 24}" font-size="6.6" font-weight="700" fill="#FFFFFF" opacity="0.92" data-artwork-text="true">${route.zh}</text>
      <path d="M${xs[0]} ${top + 21}H${xs[xs.length - 1]}" stroke="${route.color}" stroke-width="3" stroke-linecap="round" fill="none"/>
      ${dots}
      <text x="${xs[xs.length - 1] + 12}" y="${top + 25}" text-anchor="middle" font-size="11" font-weight="900" fill="${route.color}" data-artwork-text="true">↻</text>
    </g>`;
  }).join('');
  return `<g class="bc-route-board" data-bus-prop-art="route_board" data-asset-id="bus_company.fixture.route_board">
    <rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="10" fill="#0B3D6E" stroke="#FDE047" stroke-width="3"/>
    <text x="${b.x + b.w / 2}" y="${b.y + 15}" text-anchor="middle" font-size="9.5" font-weight="900" fill="#FEF08A" data-artwork-text="true">BUS ROUTES · 公交线路</text>
    ${rows}
  </g>`;
}

/** 时刻表（北墙上）：首末班和发车间隔读营业表与线路数据，不写第二份 */
function timetableArt(): string {
  const b = propOf('timetable_board');
  const hours = worldClock.settings.hours.bus_company;
  const headway = Math.round(BUS_MIN_HEADWAY_MS / 60_000);
  const row = (y: number, en: string, zh: string, value: string, hoursField?: string): string =>
    `<text x="${b.x + 10}" y="${y}" font-size="7.2" font-weight="800" fill="#1E3A8A" data-artwork-text="true">${en} <tspan font-weight="700" fill="#64748B">${zh}</tspan></text>` +
    `<text x="${b.x + b.w - 10}" y="${y}" text-anchor="end" font-size="8.4" font-weight="900" fill="#0F172A" data-artwork-text="true" data-hours-field="${hoursField ?? ''}">${value}</text>`;
  return `<g class="bc-timetable" data-bus-prop-art="timetable_board" data-asset-id="bus_company.fixture.timetable">
    <rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="9" fill="#FFFFFF" stroke="#0284C7" stroke-width="2.6"/>
    <path d="M${b.x} ${b.y + 9}a9 9 0 0 1 9 -9h${b.w - 18}a9 9 0 0 1 9 9v10h-${b.w}Z" fill="#0284C7"/>
    <text x="${b.x + b.w / 2}" y="${b.y + 14}" text-anchor="middle" font-size="8.6" font-weight="900" fill="#FFFFFF" data-artwork-text="true">TIMETABLE 时刻表</text>
    ${row(b.y + 38, 'First bus', '头班', formatMinuteOfDay(hours.openMinute), 'open')}
    <line x1="${b.x + 9}" y1="${b.y + 44}" x2="${b.x + b.w - 9}" y2="${b.y + 44}" stroke="#E2E8F0" stroke-width="1.2"/>
    ${row(b.y + 56, 'Last bus', '末班', formatMinuteOfDay(hours.closeMinute), 'close')}
    <line x1="${b.x + 9}" y1="${b.y + 62}" x2="${b.x + b.w - 9}" y2="${b.y + 62}" stroke="#E2E8F0" stroke-width="1.2"/>
    <text x="${b.x + b.w / 2}" y="${b.y + 76}" text-anchor="middle" font-size="6.8" font-weight="800" fill="#475569" data-artwork-text="true">Every ${headway} min · 约每 ${headway} 分钟</text>
    <text x="${b.x + b.w / 2}" y="${b.y + 87}" text-anchor="middle" font-size="6.4" font-weight="700" fill="#64748B" data-artwork-text="true">2 lines · 4 buses · 两条线路</text>
  </g>`;
}

/**
 * 房间底图：地面与地砖、排队引导线、三面墙和两块厚墙、后台隔墙、北墙上的招牌 / 售票窗牌 / 挂钟 / 窗、营业牌。
 * 画在 environment 层（人物和设施之下）。
 */
export function renderBusCompanyRoomSVG(): string {
  const uid = svgUid();
  const F = BUS_COMPANY_FLOOR;
  const tiles: string[] = [];
  for (let x = F.x; x <= F.x + F.w; x += 60) tiles.push(`M${x} ${F.y}V${F.y + F.h}`);
  for (let y = F.y; y <= F.y + F.h; y += 60) tiles.push(`M${F.x} ${y}H${F.x + F.w}`);
  const walls = BUS_COMPANY_WALLS.map((w) => {
    const face = w.id === 'north';
    return `<g class="bc-wall" data-bus-wall="${w.id}">
      <rect x="${w.x}" y="${w.y}" width="${w.w}" height="${w.h}" fill="${face ? `url(#bcWallFace_${uid})` : '#FFF9EC'}" stroke="#D8C7A8" stroke-width="2"/>
      ${face ? `<rect x="${w.x}" y="${w.y + w.h - 5}" width="${w.w}" height="5" fill="#E2D6C0"/>` : `<rect x="${w.x}" y="${w.y}" width="${w.w}" height="4" fill="#BAE6FD"/>`}
    </g>`;
  }).join('');
  const queues = BUS_COMPANY_QUEUE_SPOTS.map((q, i) =>
    `<g class="bc-queue-mark" data-bus-queue="${q.id}"><circle cx="${q.x}" cy="${q.y}" r="12" fill="#FFFFFF" stroke="#F59E0B" stroke-width="2.4"/><text x="${q.x}" y="${q.y + 4.5}" text-anchor="middle" font-size="11.5" font-weight="900" fill="#B45309" data-artwork-text="true">${i + 1}</text></g>`,
  ).join('');
  const windowArt = (x: number): string =>
    `<g class="bc-window"><rect x="${x}" y="8" width="88" height="46" rx="8" fill="#FFFFFF"/><rect x="${x + 4}" y="12" width="80" height="38" rx="6" fill="#BAE6FD"/><circle cx="${x + 22}" cy="27" r="5" fill="#FFFFFF" opacity="0.9"/><circle cx="${x + 32}" cy="24" r="7" fill="#FFFFFF" opacity="0.9"/><circle cx="${x + 60}" cy="40" r="4" fill="#FFFFFF" opacity="0.8"/><line x1="${x + 44}" y1="12" x2="${x + 44}" y2="50" stroke="#FFFFFF" stroke-width="2"/></g>`;
  const hours = worldClock.settings.hours.bus_company;
  return `<g class="bc-room" data-bus-company-room="true">
    <defs>
      <linearGradient id="bcWallFace_${uid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#DDF2FF"/><stop offset="100%" stop-color="#F4FBFF"/>
      </linearGradient>
      <linearGradient id="bcFloor_${uid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#FDF6E9"/><stop offset="100%" stop-color="#F6E9D2"/>
      </linearGradient>
    </defs>
    <rect x="0" y="0" width="${BUS_COMPANY_WORLD_W}" height="${BUS_COMPANY_WORLD_H}" fill="#EAF4FB"/>
    <rect x="${F.x}" y="${F.y}" width="${F.w}" height="${F.h}" fill="url(#bcFloor_${uid})"/>
    <path d="${tiles.join('')}" stroke="#E9DCC4" stroke-width="1.1" opacity="0.75" fill="none"/>
    <!-- 柜台前的顾客区与入口到排队位的引导线 -->
    <rect x="250" y="276" width="220" height="36" rx="10" fill="#FFF7D6" stroke="#FDE68A" stroke-width="1.6" stroke-dasharray="6 5"/>
    <path d="M140 556V506Q140 474 176 466L296 438Q320 432 320 410V378" stroke="#FDE047" stroke-width="5" stroke-linecap="round" stroke-dasharray="10 9" fill="none" opacity="0.9"/>
    ${queues}
    <!-- 入口门垫、去车库的地面箭头 -->
    <ellipse cx="140" cy="572" rx="44" ry="8" fill="#FDE68A" stroke="#D97706" stroke-width="1.6" opacity="0.92"/>
    <path d="M1004 630h84m-11 -8l11 8l-11 8" stroke="#F59E0B" stroke-width="3.4" fill="none" stroke-linecap="round" stroke-linejoin="round" opacity="0.85"/>
    ${walls}
    <!-- 北墙：售票窗牌、挂钟、窗、公司招牌 -->
    <g class="bc-wall-decor" data-bus-wall-decor="north">
      <rect x="150" y="11" width="140" height="42" rx="10" fill="#7DD3FC" stroke="#0284C7" stroke-width="2.2"/>
      <text x="220" y="30" text-anchor="middle" font-size="11" font-weight="900" fill="#FFFFFF" data-artwork-text="true">TICKETS</text>
      <text x="220" y="45" text-anchor="middle" font-size="7.4" font-weight="700" fill="#0F172A" data-artwork-text="true">售票 · 充值 · 公交卡</text>
      <circle cx="470" cy="33" r="21" fill="#FFFFFF" stroke="#1E3A8A" stroke-width="2.6"/>
      <path d="M470 33V19M470 33L480 39" stroke="#1E3A8A" stroke-width="2.6" stroke-linecap="round"/>
      <circle cx="470" cy="33" r="2.4" fill="#F59E0B"/>
      ${windowArt(626)}${windowArt(1048)}
      <rect x="756" y="5" width="278" height="52" rx="12" fill="#1E3A8A" stroke="#FDE047" stroke-width="2.6"/>
      <g transform="translate(782 30) scale(1.5)">${busGlyph('#FDE047')}</g>
      <text x="912" y="29" text-anchor="middle" font-size="13" font-weight="900" fill="#FEF08A" data-artwork-text="true">STARLIGHT BUS COMPANY</text>
      <text x="912" y="47" text-anchor="middle" font-size="8.6" font-weight="700" fill="#FFFFFF" data-artwork-text="true">星光公交公司 · TICKETS &amp; PASSES</text>
    </g>
    <!-- 营业牌（入口旁）与员工门牌 -->
    <g class="bc-hours-plate" data-bus-hours-plate="true">
      <rect x="206" y="598" width="58" height="46" rx="6" fill="#FFFFFF" stroke="#0284C7" stroke-width="1.8"/>
      <text x="235" y="611" text-anchor="middle" font-size="7.2" font-weight="900" fill="#0284C7" data-artwork-text="true">OPEN</text>
      <text x="235" y="624" text-anchor="middle" font-size="7.4" font-weight="900" fill="#0F172A" data-artwork-text="true" data-hours-field="range">${formatMinuteOfDay(hours.openMinute)}–${formatMinuteOfDay(hours.closeMinute)}</text>
      <text x="235" y="637" text-anchor="middle" font-size="6.6" font-weight="700" fill="#475569" data-artwork-text="true">营业时间</text>
    </g>
    <g class="bc-staff-plate" data-bus-staff-plate="true">
      <rect x="505" y="271" width="40" height="22" rx="5" fill="#1E3A8A" stroke="#FDE047" stroke-width="1.2"/>
      <text x="525" y="281" text-anchor="middle" font-size="6.8" font-weight="900" fill="#FEF08A" data-artwork-text="true">STAFF</text>
      <text x="525" y="289.5" text-anchor="middle" font-size="6.2" font-weight="700" fill="#FFFFFF" data-artwork-text="true">员工通道</text>
    </g>
  </g>`;
}

// ───────────────────── 设施 ─────────────────────

/** 调度板上的一格：哪辆车、在不在路上（形状和 busWork.busFleetDisplay 的输出一致，渲染器不自己算） */
export interface BusFleetLamp {
  readonly busId: string;
  readonly onRoad: boolean;
}

/** 调度板：4 辆车（101 / 102 生活环线，201 / 202 居民通勤）各一格，灯和文字跟 onRoad */
export function renderDispatchBoardSVG(fleet: readonly BusFleetLamp[]): string {
  const b = propOf('dispatch_board');
  const cells = fleet.map((item, i) => {
    const cx = b.x + 8 + (i % 2) * 108;
    const cy = b.y + 20 + Math.floor(i / 2) * 25;
    return `<g class="bc-dispatch-cell" data-bus-lamp="${esc(item.busId)}" data-on-road="${item.onRoad ? 'true' : 'false'}">
      <rect x="${cx}" y="${cy}" width="104" height="23" rx="5" fill="#EFF6FF" stroke="#BAE6FD" stroke-width="1.2"/>
      <rect x="${cx + 3}" y="${cy + 3}" width="32" height="17" rx="4" fill="#1E3A8A"/>
      <text x="${cx + 19}" y="${cy + 15.5}" text-anchor="middle" font-size="8.4" font-weight="900" fill="#FEF08A" data-artwork-text="true">${esc(item.busId.replace(/^bus_/, ''))}</text>
      <circle cx="${cx + 45}" cy="${cy + 11.5}" r="4.6" fill="${item.onRoad ? '#22C55E' : '#F59E0B'}" stroke="#FFFFFF" stroke-width="1.2"/>
      <text x="${cx + 53}" y="${cy + 14.5}" font-size="6.8" font-weight="800" fill="#334155" data-artwork-text="true">${item.onRoad ? 'On the road' : 'In the depot'}</text>
    </g>`;
  }).join('');
  return `<g class="bc-dispatch-board" data-bus-prop-art="dispatch_board" data-asset-id="bus_company.fixture.dispatch_board">
    <rect x="${b.x + 12}" y="${b.y + b.h - 16}" width="8" height="16" rx="3" fill="#64748B"/>
    <rect x="${b.x + b.w - 20}" y="${b.y + b.h - 16}" width="8" height="16" rx="3" fill="#64748B"/>
    <rect x="${b.x}" y="${b.y}" width="${b.w}" height="72" rx="9" fill="#FFFDF5" stroke="#F59E0B" stroke-width="2.6"/>
    <path d="M${b.x} ${b.y + 9}a9 9 0 0 1 9 -9h${b.w - 18}a9 9 0 0 1 9 9v8h-${b.w}Z" fill="#1E3A8A"/>
    <text x="${b.x + b.w / 2}" y="${b.y + 13.5}" text-anchor="middle" font-size="9" font-weight="900" fill="#FEF08A" data-artwork-text="true">DISPATCH · 调度</text>
    ${cells}
  </g>`;
}

/**
 * 售票柜台（Y 排序节点）：柜身、台面上的公交卡样品和收银机一起画。
 * 坐标原点是柜台矩形的左下角 (220, 260)——场景把节点登记在这个世界坐标上，渲染器自己写根节点的 translate，
 * 这里的美术按「相对锚点」画（和候车长椅等设施一样由调用方平移），不再带第二份 translate（带了柜台会被挪到两倍远的地方）。
 */
export function renderTicketCounterSVG(): string {
  const b = propOf('ticket_counter');
  const w = b.w;
  return `<g class="bc-ticket-counter" data-bus-prop-art="ticket_counter" data-asset-id="bus_company.fixture.ticket_counter">
    <ellipse cx="${w / 2}" cy="2" rx="${w / 2 + 8}" ry="6" fill="rgba(15,23,42,0.10)"/>
    <rect x="0" y="-76" width="${w}" height="76" rx="8" fill="#7DD3FC" stroke="#0284C7" stroke-width="2.6"/>
    <rect x="0" y="-76" width="${w}" height="7" fill="#38BDF8"/>
    <path d="M0 -18h${w}v10a8 8 0 0 1 -8 8H8a8 8 0 0 1 -8 -8Z" fill="#0284C7"/>
    <rect x="-4" y="-90" width="${w + 8}" height="16" rx="8" fill="#FFFFFF" stroke="#BAE6FD" stroke-width="2"/>
    <rect x="${w / 2 - 50}" y="-62" width="100" height="24" rx="6" fill="#1E3A8A" stroke="#FDE047" stroke-width="1.6"/>
    <text x="${w / 2}" y="-52" text-anchor="middle" font-size="9.6" font-weight="900" fill="#FEF08A" data-artwork-text="true">TICKETS</text>
    <text x="${w / 2}" y="-43" text-anchor="middle" font-size="6.4" font-weight="700" fill="#FFFFFF" data-artwork-text="true">售票 · 充值</text>
    <g class="bc-card-display" data-bus-prop-art="card_display" data-asset-id="bus_company.fixture.card_display">
      <rect x="27" y="-80" width="76" height="9" rx="4" fill="#FDE047" stroke="#B45309" stroke-width="1"/>
      <text x="65" y="-73" text-anchor="middle" font-size="6" font-weight="900" fill="#92400E" data-artwork-text="true">BUS CARDS</text>
      ${(['bus_pass_4', 'bus_pass_10', 'bus_pass_20'] as const)
        .map((id, i) => `<g transform="translate(${41 + i * 24} -57) scale(0.36)">${renderBusPassCardSVG(id)}</g>`)
        .join('')}
      <rect x="25" y="-46" width="80" height="4" rx="2" fill="#94A3B8"/>
    </g>
    <g class="bc-cash-register" data-bus-prop-art="cash_register" data-asset-id="bus_company.fixture.cash_register">
      <rect x="192" y="-58" width="64" height="30" rx="5" fill="#1E3A8A" stroke="#0F172A" stroke-width="1.6"/>
      <rect x="198" y="-72" width="52" height="16" rx="4" fill="#0F172A" stroke="#334155" stroke-width="1.2"/>
      <text x="224" y="-60.5" text-anchor="middle" font-size="9" font-weight="900" fill="#34D399" data-artwork-text="true">★ 3</text>
      ${[0, 1, 2].map((c) => [0, 1].map((r) => `<rect x="${200 + c * 12}" y="${-52 + r * 8}" width="8" height="5.5" rx="1.6" fill="#FDE047" stroke="#B45309" stroke-width="0.8"/>`).join('')).join('')}
      <rect x="238" y="-50" width="12" height="9" rx="2" fill="#F472B6" stroke="#BE185D" stroke-width="0.8"/>
      <rect x="192" y="-34" width="64" height="5" rx="2.5" fill="#93C5FD"/>
    </g>
  </g>`;
}

/** 一件不参与 Y 排序的设施（画在 static-objects 层，人物之下） */
function staticPropArt(id: BusCompanyPropId): string {
  const b = BUS_COMPANY_PROP_MAP.get(id)!;
  switch (b.id) {
    case 'bus_entry':
      return `<g data-bus-prop-art="bus_entry"><g transform="translate(${b.x + b.w / 2} 690)">${renderDoubleDoorSVG({ assetId: 'bus_company.fixture.door', labelEn: 'ENTRANCE', width: b.w, height: 86, headerWidth: b.w + 10, headerHeight: 17, headerFontSize: 10, theme: DOUBLE_DOOR_THEMES.market('#0284C7') })}</g></g>`;
    case 'exit_to_depot':
      return `<g data-bus-prop-art="exit_to_depot"><g transform="translate(${b.x + b.w / 2} 686)">${renderDoubleDoorSVG({ assetId: 'bus_company.fixture.depot_door', labelEn: 'DEPOT', width: b.w, height: 84, headerWidth: b.w + 12, headerHeight: 16, headerFontSize: 9.5, theme: DOUBLE_DOOR_THEMES.bank() })}</g></g>`;
    case 'staff_door':
      return `<g class="bc-staff-door" data-bus-prop-art="staff_door">
        <rect x="550" y="262" width="50" height="41" rx="3" fill="#E0F2FE" stroke="#0284C7" stroke-width="2"/>
        <rect x="553" y="264" width="44" height="37" rx="2.5" fill="#FFF9EC" stroke="#D8C7A8" stroke-width="1.4"/>
        <rect x="560" y="269" width="14" height="12" rx="2" fill="#BAE6FD" stroke="#7DD3FC" stroke-width="1"/>
        <circle cx="591" cy="284" r="2.4" fill="#F59E0B"/>
      </g>`;
    case 'route_board':
      return routeBoardArt();
    case 'timetable_board':
      return timetableArt();
    case 'waiting_bench_1':
    case 'waiting_bench_2':
      return `<g data-bus-prop-art="${b.id}" data-asset-id="bus_company.fixture.waiting_bench"><g transform="translate(${b.x + b.w / 2} ${b.y + b.h}) scale(2.05 1.12)">${renderWaitingBenchSVG({ seats: 2 })}</g></g>`;
    case 'staff_locker':
      return `<g class="bc-staff-locker" data-bus-prop-art="staff_locker" data-asset-id="bus_company.fixture.staff_locker">
        <rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="7" fill="#1E3A8A" stroke="#0F172A" stroke-width="2.2"/>
        ${[[6, 7], [57, 7], [6, 52], [57, 52]]
          .map(
            ([dx, dy], i) =>
              `<rect x="${b.x + dx}" y="${b.y + dy}" width="47" height="36" rx="4" fill="#3B5BA5" stroke="#93C5FD" stroke-width="1.4"/>` +
              [10, 15, 20].map((vy) => `<line x1="${b.x + dx + 10}" y1="${b.y + dy + vy}" x2="${b.x + dx + 37}" y2="${b.y + dy + vy}" stroke="#93C5FD" stroke-width="1" opacity="0.7"/>`).join('') +
              `<circle cx="${b.x + dx + (i % 2 ? 8 : 39)}" cy="${b.y + dy + 28}" r="2.2" fill="#FDE047"/>`,
          )
          .join('')}
        <rect x="${b.x + 18}" y="${b.y - 14}" width="${b.w - 36}" height="14" rx="5" fill="#FDE047" stroke="#B45309" stroke-width="1.2"/>
        <text x="${b.x + b.w / 2}" y="${b.y - 3.5}" text-anchor="middle" font-size="7.4" font-weight="900" fill="#0F172A" data-artwork-text="true">STAFF · 员工</text>
      </g>`;
    case 'staff_rest':
      return `<g class="bc-staff-rest" data-bus-prop-art="staff_rest" data-asset-id="bus_company.fixture.staff_rest">
        <rect x="${b.x}" y="${b.y + 21}" width="${b.w}" height="13" rx="6" fill="#FFFFFF" stroke="#BAE6FD" stroke-width="1.6"/>
        <rect x="${b.x}" y="${b.y}" width="${b.w}" height="23" rx="9" fill="#7DD3FC" stroke="#0284C7" stroke-width="2.2"/>
        <text x="${b.x + 8}" y="${b.y + 15}" font-size="6.6" font-weight="900" fill="#0F172A" data-artwork-text="true">STAFF REST</text>
        ${[8, b.w - 18].map((dx) => `<rect x="${b.x + dx}" y="${b.y + 32}" width="9" height="10" rx="3" fill="#64748B"/>`).join('')}
        <rect x="${b.x + b.w - 20}" y="${b.y + 8}" width="13" height="14" rx="3" fill="#FFFFFF" stroke="#F59E0B" stroke-width="1.4"/>
        <path d="M${b.x + b.w - 7} ${b.y + 11}q5 3 0 7" fill="none" stroke="#F59E0B" stroke-width="1.6"/>
      </g>`;
    case 'water_dispenser':
      return `<g data-bus-prop-art="water_dispenser"><g transform="translate(${b.x + b.w / 2} ${b.y + b.h + 4}) scale(1.3 0.92)">${renderWaterDispenserSVG({})}</g></g>`;
    case 'cleaning_tools':
      return `<g class="bc-cleaning-tools" data-bus-prop-art="cleaning_tools" data-asset-id="bus_company.fixture.cleaning_tools">
        <path d="M${b.x + 8} ${b.y + 16}h30l-4 28h-22Z" fill="#7DD3FC" stroke="#0284C7" stroke-width="2"/>
        <path d="M${b.x + 11} ${b.y + 16}q12 -12 24 0" fill="none" stroke="#0284C7" stroke-width="2"/>
        <ellipse cx="${b.x + 23}" cy="${b.y + 21}" rx="11" ry="3" fill="#BAE6FD"/>
        <line x1="${b.x + 54}" y1="${b.y + 2}" x2="${b.x + 46}" y2="${b.y + 43}" stroke="#B45309" stroke-width="3" stroke-linecap="round"/>
        <path d="M${b.x + 39} ${b.y + 40}l14 3l-3 5l-14 -3Z" fill="#FDE047" stroke="#B45309" stroke-width="1.2"/>
        <line x1="${b.x + 78}" y1="${b.y + 2}" x2="${b.x + 80}" y2="${b.y + 38}" stroke="#D97706" stroke-width="3" stroke-linecap="round"/>
        <path d="M${b.x + 72} ${b.y + 37}h17l3 7h-23Z" fill="#F59E0B" stroke="#B45309" stroke-width="1.2"/>
      </g>`;
    default:
      return '';
  }
}

/**
 * 画在 static-objects 层的全部设施（柜台和柜台上的小件另由 renderTicketCounterSVG 画在 Y 排序层）。
 * fleet 是调度板上 4 辆车的显示状态；dispatch: false 时不画调度板（场景把它单独放进一个节点里，状态变了只重画那一块）。
 */
export function renderBusCompanyStaticPropsSVG(fleet: readonly BusFleetLamp[], opts: { readonly dispatch?: boolean } = {}): string {
  const counterTop = new Set<string>(['ticket_counter', 'card_display', 'cash_register']);
  const ids: BusCompanyPropId[] = [...BUS_COMPANY_PROP_MAP.keys()].filter(
    (id) => !counterTop.has(id) && (opts.dispatch !== false || id !== 'dispatch_board'),
  );
  return ids.map((id) => (id === 'dispatch_board' ? renderDispatchBoardSVG(fleet) : staticPropArt(id))).join('');
}

/** 点击热区（画在 interaction 层）：每件设施一个透明矩形。舞台高度不小于设计视野 360 时，最小的一边也不小于 48 逻辑像素 */
export function renderBusCompanyHotspotsSVG(minSize = 48): string {
  return [...BUS_COMPANY_PROP_MAP.values()]
    .map((p) => {
      const w = Math.max(p.w, minSize);
      const h = Math.max(p.h, minSize);
      const x = p.x + p.w / 2 - w / 2;
      const y = p.y + p.h / 2 - h / 2;
      return `<rect class="bc-prop-hit" data-bus-prop="${p.id}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="10" fill="transparent" tabindex="0" role="button" aria-label="${esc(`${p.en} ${p.zh}`)}"/>`;
    })
    .join('');
}
