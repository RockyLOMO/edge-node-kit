/**
 * 小镇临街建筑的参数化立面渲染器（41 号 §4.4 / §10.1，43 号 §4.3 住宅扩展）。
 *
 * 每栋建筑由 townLayout 的同一份数据驱动：footprint、frontWidth、wallHeight、roofHeight、depth、
 * 门窗位置与尺寸、材质、招牌和主题。公共的墙体、侧墙、基座、檐口、门窗、柱廊、台阶、花箱、
 * 遮阳篷和招牌在这里组合，15 栋临街楼各有可辨认的门面，不是同一种房子换颜色；
 * 43 号新增的 10 栋住宅复用同一套部件：独栋 house、双户 duplex（两个半边各配色各一门）、
 * 公寓 apartment（两层、每户一扇带单元号的窗、一个公共入口），没有放大任何空白 viewBox。
 *
 * - 真实世界用这里的立面；图鉴 / 只读预览继续用 buildings.ts 的缩略图（两者分开用途）；
 * - 门洞从地面起算，净高 125–165，和约 106 高的人物同一尺度；
 * - 窗户位置由 facadeWindows 统一给出：画窗和夜里点亮的「窗灯层」共用，不会各画一套；
 *   住宅每扇窗登记所属的住户单元（group），窗灯按户分组，但灯亮不是有人在家的证明。
 * renderer 只输出美术，不读写存档、不计时、不寻路。
 */
import type { DoorSpec, FacadeTheme, HouseLook, TownBuildingDef, WindowMotif } from '../../core/scene/town/townLayout';
import type { ShopId } from '../../../../shared/clock/worldSchedule';
import { balcony, breadLoaf } from './townLifeArt';
import { escapeSvgText } from '../../core/home/photoWall';

export interface WindowSpec {
  /** 相对建筑立面包围盒左上角 */
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** 这扇窗属于哪一户（住宅单元 ID）；非住宅建筑没有 */
  readonly group?: string;
  /** Only the dedicated display, never a door, is a separate reading target. */
  readonly word?: 'bread' | 'Book' | 'Window';
}

export type BuildingLightKind = 'residential' | 'commercial' | ShopLightKind | 'unlit';
export type ShopLightKind = ShopId;

const SKY = '#DCEFFB';
const FRAME = '#FFFFFF';
const STEP = '#E9DCC6';

const f1 = (v: number): string => (Math.round(v * 10) / 10).toString();

/** 灯光分组：有营业表的店铺跟随营业表（48 号公交公司的营业窗灯分组是 bus_company），住宅跟随住宅窗灯，未开放建筑不亮室内灯 */
export function buildingLightKind(b: TownBuildingDef): BuildingLightKind {
  if (b.comingSoon) return 'unlit';
  if (b.shop) return b.shop;
  if (b.id === 'home' || b.homes?.length) return 'residential';
  return 'commercial';
}

interface Painter {
  readonly b: TownBuildingDef;
  /** 门在立面内的局部 x（世界 door.x − b.x） */
  readonly doorX: number;
  readonly exitX: number;
  /** 住宅各扇外门在立面内的局部 x（与 b.homes 同序；公寓只有公共入口） */
  readonly homeDoors: readonly number[];
  readonly frontW: number;
  readonly base: number;
  readonly wallTop: number;
  parts: string[];
  windows: WindowSpec[];
  /** 接下来画的窗属于哪一户（住宅主题在画每一户之前设置） */
  unit?: string;
}

function painter(b: TownBuildingDef): Painter {
  return {
    b,
    doorX: b.door.x - b.x,
    exitX: (b.exitDoor?.x ?? b.door.x) - b.x,
    homeDoors: (b.homes?.length ? b.doors : []).map((d) => d.spec.x - b.x),
    frontW: b.width - b.depth,
    base: b.height,
    wallTop: b.height - b.wallHeight,
    parts: [],
    windows: [],
  };
}

const add = (p: Painter, markup: string): void => {
  p.parts.push(markup);
};

/** 同一栋建筑的材质也随 .tw-bld-art 一起透过车窗显示。日照从左上方来。 */
function materials(p: Painter): void {
  add(p, `<defs>
    <linearGradient id="twf-${p.b.id}-glass" x2="0" y2="1">
      <stop stop-color="#72bbd8"/><stop offset=".48" stop-color="#b3ebf6"/><stop offset="1" stop-color="#f5fff8"/>
    </linearGradient>
    <linearGradient id="twf-${p.b.id}-relief" x2=".12" y2="1">
      <stop stop-color="#fff7d5" stop-opacity=".35"/><stop offset=".48" stop-color="#fff" stop-opacity="0"/>
      <stop offset="1" stop-color="#653550" stop-opacity=".21"/>
    </linearGradient>
  </defs>`);
}

const glaze = (p: Painter) => `url(#twf-${p.b.id}-glass)`;
const relief = (p: Painter) => `url(#twf-${p.b.id}-relief)`;
const chalk = '#fff9e9';
const mortar = '#775469';
const joint = 'stroke-linecap="round" stroke-linejoin="round"';

/** 建筑落地阴影随侧墙向后收，在门槛前留出可走的路。 */
function groundShadow(p: Painter): void {
  add(p, `<path class="twf-cast-shadow" d="M-5 ${p.base - 7}H${p.b.width + 11}l-${p.b.depth} 20H14Q-4 ${p.base + 12}-5 ${p.base - 7}" fill="#72425c" opacity=".13"/>
    <path d="M0 ${p.base}H${p.frontW}l${p.b.depth}-14" stroke="#603448" stroke-width="7" opacity=".16" ${joint} fill="none"/>`);
}

/** 右侧墙沿平行投影向后收。窗台、玻璃、勒脚也使用同一个斜率。 */
function sideWall(p: Painter, color: string, top: number): void {
  const x = p.frontW;
  const d = p.b.depth;
  const y = Math.min(top, p.wallTop + 1);
  const h = p.base - y;
  const paneWidth = d * .54;
  const paneHeight = Math.min(65, h * .37);
  const paneX = (d - paneWidth) / 2;
  const paneY = h * .37;
  add(p, `<g class="twf-side" transform="matrix(1 ${-14 / d} 0 1 ${x} ${y})">
    <rect width="${d}" height="${h}" fill="${color}" stroke="${mortar}" stroke-opacity=".56" stroke-width="1.5"/>
    <path d="M0 0H${d}V${h}H0Z M0 0H${d}v15H0Z" fill="#65446a" opacity=".16"/>
    <path d="M0 ${h - 19}H${d}v19H0ZM0 0h5v${h}H0Z" fill="#512e55" opacity=".14"/>
    <path d="M1 ${h - 20}H${d - 1}M${d - 3} 2V${h - 24}" fill="none" stroke="${chalk}" stroke-width="2" opacity=".52"/>
    <g transform="translate(${f1(paneX)} ${f1(paneY)})">
      <rect width="${f1(paneWidth)}" height="${f1(paneHeight)}" rx="2" fill="#6591b7" stroke="${chalk}" stroke-width="3"/>
      <path d="M2 7h${f1(paneWidth - 4)}v${f1(paneHeight - 9)}H2Z" fill="#a8cfe5"/>
      <path d="M0 ${f1(paneHeight * .38)}h${f1(paneWidth)}M-2 ${f1(paneHeight + 2)}h${f1(paneWidth + 4)}" stroke="${chalk}" stroke-width="3" ${joint}/>
    </g>
  </g>`);
}

type Cladding = 'brick' | 'boards' | 'plaster';
/** 正立面保留整块色面，在墙角、檐下和石基压出厚度。板缝与砖缝各合并成一笔。 */
function frontWall(p: Painter, wall: string, trim: string, x0 = 0, x1 = p.frontW, finish: Cladding = 'plaster'): void {
  const w = x1 - x0;
  const h = p.b.wallHeight;
  let seams = '';
  if (finish !== 'plaster') {
    const pitch = finish === 'brick' ? 13 : 17;
    for (let r = 1; r * pitch < h - 20; r++) {
      seams += `M8 ${r * pitch}H${w - 8}`;
      if (finish === 'brick') for (let x = r % 2 ? 25 : 41; x < w - 10; x += 32) seams += `M${x} ${r * pitch}v-${pitch}`;
    }
  }
  const baseJoints = Array.from({ length: Math.floor((w - 18) / 34) }, (_, i) => `M${30 + i * 34} ${h - 14}v12`).join('');
  add(p, `<g class="twf-wall" transform="translate(${x0} ${p.wallTop})">
    <rect width="${w}" height="${h}" fill="${wall}"/>
    ${seams ? `<path d="${seams}" fill="none" stroke="${mortar}" stroke-width="1" opacity=".095"/>` : ''}
    <path d="M0 0H${w}v23L8 15v${h - 24}H0ZM${w - 9} 0h9v${h}h-9Z" fill="#844959" opacity=".12"/>
    <path d="M0 ${h - 17}H${w}v17H0Z" fill="${trim}"/>
    <path d="M0 ${h - 16}H${w}${baseJoints}M0 ${h - 1}H${w}" stroke="${mortar}" stroke-width="1.6" opacity=".32"/>
    <path d="M0 ${h - 18}H${w}" stroke="${chalk}" stroke-width="4"/>
    <path d="M3 1V${h - 20}M${w - 7} 7V${h - 20}" stroke="${chalk}" stroke-width="5"/>
    <path d="M0 0V${h}M${w} 0V${h}M7 14V${h - 20}M${w - 10} 14V${h - 20}" stroke="${mortar}" stroke-width="1.4" opacity=".35"/>
  </g>`);
}

/** 叠檐从屋面伸至正面柱头。 */
function cornice(p: Painter, color: string, thick = 10): number {
  const y = p.wallTop - thick + 2;
  const w = p.frontW;
  add(p, `<g class="twf-cornice" transform="translate(0 ${y})">
    <path d="M-8 4H${w + 8}v9H${w - 4}v6h-13l-6-6H23l-6 6H4v-6H-8Z" fill="${color}" stroke="${mortar}" stroke-opacity=".46" stroke-width="1.6" ${joint}/>
    <path d="M-8 10H${w + 8}M1 15H${w - 1}" stroke="#754550" stroke-opacity=".22" stroke-width="3"/>
    <path d="M-9 5H${w + 9}" stroke="${chalk}" stroke-width="4" ${joint}/>
  </g>`);
  return y;
}

interface DoorOpts {
  readonly color: string;
  readonly frame: string;
  readonly glass?: boolean;
  readonly header?: { en: string; fill: string; text: string };
  readonly canopy?: string;
  readonly steps?: number;
  readonly heart?: boolean;
}

/** 嵌在木门里的扇形气窗。住户的门牌仍占正中区域。 */
function fanlight(p: Painter, width: number): string {
  const r = Math.min(23, width / 2 - 8);
  return `<g transform="translate(${width / 2} ${r + 7})">
    <path d="M-${r} 0a${r} ${r} 0 0 1 ${2 * r} 0Z" fill="${glaze(p)}" stroke="${chalk}" stroke-width="3.2" ${joint}/>
    <path d="M0 0v-${r}M-${f1(.7 * r)} -${f1(.7 * r)}L0 0l${f1(.7 * r)} -${f1(.7 * r)}" stroke="${chalk}" stroke-width="2" fill="none"/>
    <path d="M-5 0a5 5 0 0 1 10 0Z" fill="#ffd470" stroke="#b5794d" stroke-width="1.2"/>
  </g>`;
}

/** 从门洞净宽向外铺，一级由踏面、立面和接地投影组成，最上沿对齐门槛。 */
function porchSteps(width: number, count: number): string {
  return `<g class="twf-steps">${Array.from({ length: count }, (_, i) => {
    const half = width / 2 + 9 + 4 * i;
    const y = i * 5.5;
    return `<path d="M-${half} ${y}H${half}l4 3v3H-${half + 4}v-3Z" fill="#cd9d86" stroke="#935e58" stroke-opacity=".62" stroke-width="1.2" ${joint}/>
      <path d="M-${half} ${y}H${half}l4 3H-${half + 4}Z" fill="#ffe9c9"/>
      <path d="M-${half + 2} ${y + 3}H${half + 2}" stroke="#fffce8" stroke-width="1.3" ${joint}/>`;
  }).join('')}</g>`;
}

/** 与步行门洞共用宽高，木门嵌板和店铺玻璃门共用门框、收边与台阶。 */
function door(p: Painter, dx: number, opts: DoorOpts, spec?: DoorSpec): void {
  const d = spec ?? p.b.door;
  const w = d.width;
  const h = d.height;
  const a = w / 2;
  const glass = opts.glass ?? Boolean(d.glass);
  const leaf = (x: number, width: number, handleOnRight: boolean): string => {
    const hx = handleOnRight ? width - 8 : 8;
    const hy = Math.round(h * .56);
    const lower = Math.round(h * .61);
    const panels = glass
      ? `<rect x="4" y="5" width="${width - 8}" height="${h - 19}" rx="3" fill="${glaze(p)}" stroke="#42748c" stroke-width="1.5"/>
         <path d="M5 6H${width - 5}v10H12v${h - 31}H5Z" fill="#52507b" opacity=".18"/>
         <path d="M6 ${h * .42}l${width - 12}-${h * .26}v14L6 ${h * .42 + 14}ZM6 ${h * .42 + 20}l${width - 12}-${h * .26}v4L6 ${h * .42 + 24}Z" fill="#fff" opacity=".62"/>
         <path d="M4 29H${width - 4}M4 ${h - 26}H${width - 4}" stroke="${opts.color}" stroke-width="4"/>
         <path d="M4 31H${width - 4}M4 ${h - 24}H${width - 4}" stroke="${chalk}" stroke-width="1.4"/>`
      : `${fanlight(p, width)}
         <path d="M8 35H${width - 8}V${lower - 14}H8ZM8 ${lower}H${width / 2 - 3}V${h - 10}H8ZM${width / 2 + 3} ${lower}H${width - 8}V${h - 10}H${width / 2 + 3}Z" fill="#fff4ed" fill-opacity=".22" stroke="#69375e" stroke-opacity=".5" stroke-width="1.5" ${joint}/>
         <path d="M10 ${lower - 16}H${width - 10}V37M10 ${h - 12}H${width / 2 - 5}V${lower + 2}M${width / 2 + 5} ${h - 12}H${width - 10}V${lower + 2}" fill="none" stroke="${chalk}" stroke-width="2" opacity=".66"/>
         ${opts.heart ? `<g transform="translate(${width / 2} 51)">
           <path d="M0 11C-5 6-14 1-11-6Q-7-14 0-7Q7-14 11-6C14 1 5 6 0 11Z" fill="#ffd47c" stroke="#a65567" stroke-width="1.6"/>
           <path d="M-8-4Q-7-9-3-6" stroke="#fff7cc" stroke-width="2.5" fill="none" ${joint}/></g>` : ''}`;
    return `<g transform="translate(${x} 0)">
      <rect width="${width}" height="${h}" rx="2" fill="${opts.color}" stroke="#783e5f" stroke-opacity=".66" stroke-width="1.8"/>
      <rect width="${width}" height="${h}" fill="${relief(p)}"/>
      ${panels}
      ${glass ? `<path d="M${hx + 1} ${hy - 10}v20" stroke="#794f61" stroke-width="6" ${joint}/><path d="M${hx} ${hy - 11}v20" stroke="#ffefbd" stroke-width="4" ${joint}/>`
      : `<rect x="${hx - 3.5}" y="${hy - 6}" width="7" height="15" rx="3" fill="#a65943"/>
         <circle cx="${hx}" cy="${hy - 1}" r="4.3" fill="#ffce56" stroke="#93494b" stroke-width="1.3"/><circle cx="${hx - 1.4}" cy="${hy - 2.6}" r="1.7" fill="#fff9cb"/>`}
    </g>`;
  };
  const leaves = d.double ? leaf(-a, a - 1, true) + leaf(1, a - 1, false) : leaf(-a, w, true);
  const header = opts.header
    ? `<g class="twf-door-header">
        <rect x="-${a + 6}" y="-24" width="${w + 12}" height="18" rx="4" fill="${opts.header.fill}" stroke="${mortar}" stroke-opacity=".62" stroke-width="1.4"/>
        <text y="-11" text-anchor="middle" font-size="10.5" font-weight="900" fill="${opts.header.text}" font-family="var(--font-cute)" data-artwork-text="true">${opts.header.en}</text>
      </g>`
    : '';
  const hood = opts.canopy ? `<path d="M-${a + 8}-13H${a + 8}l8 8v5H-${a + 16}v-5Z" fill="${opts.canopy}" stroke="${mortar}" stroke-width="1.5" ${joint}/>
    <path d="M-${a + 16}-4H${a + 16}" stroke="${chalk}" stroke-width="3.4" ${joint}/>
    <path class="tw-snow-roof" d="M-${a + 9}-13H${a + 9}" stroke="#fff" stroke-width="5" ${joint}/>` : '';
  add(p, `<g class="twf-door" data-door-x="${f1(dx)}" transform="translate(${f1(dx)} ${p.base - h})">
    <rect x="-${a + 7}" y="-4" width="${w + 18}" height="${h + 8}" rx="6" fill="#763857" opacity=".21"/>
    <path d="M-${a + 8} ${h}V-6H${a + 8}V${h}Z" fill="${opts.frame}" stroke="${mortar}" stroke-width="1.8" stroke-opacity=".72" ${joint}/>
    <path d="M-${a - 2} ${h}V-1H${a + 1}v${h}" fill="none" stroke="#744666" stroke-width="4" opacity=".55"/>
    ${leaves}
    <path d="M-${a} 0H${a}v8L-${a - 4} 4V${h}h-4Z" fill="#46284a" opacity=".15"/>
    <path d="M-${a + 9} ${h - 15}h10v15h-10ZM${a - 1} ${h - 15}h10v15h-10Z" fill="${opts.frame}" stroke="${mortar}" stroke-width="1.3" stroke-opacity=".5" ${joint}/>
    ${header}${hood}
    <g transform="translate(0 ${h})">${porchSteps(w, opts.steps ?? 2)}</g>
  </g>`);
}

/** Painted clock emblem shared by the Bank shelter and a resident's paper window sticker. */
export const townClockBadge = `<circle r="7.4" fill="#fff9d9" stroke="#865641" stroke-width="1.7"/>
  <path d="M0-6v1M6 0H5M0 6V5M-6 0h1" stroke="#da8642" stroke-width="1.7"/>
  <path d="M-3-2L0 0l3-4" fill="none" stroke="#344c70" stroke-width="1.6"/>
  <circle r="1.2" fill="#ea6652"/>`;

interface WindowDressing {
  readonly curtain: string;
  /** Coordinates in the clear opening, 20 wide by 46 tall. Prints go behind the mullions. */
  readonly print?: string;
  /** Surface stickers and sill plants sit below the crossbar, clear of the balcony. */
  readonly sticker?: string;
}

function checkedFabric(warp: string, weft: string, pitch: number): string {
  const rows = Array.from({ length: Math.floor(44 / pitch) }, (_, i) => `M-9 ${(i + .5) * pitch}h5m8 0h5`).join('');
  return `<path d="M-7 0v45M7 0v45" stroke="${warp}" stroke-width="2.7" opacity=".8"/>
    <path d="${rows}" stroke="${weft}" stroke-width="${pitch / 2}" opacity=".73"/>`;
}

const WINDOW_DRESSINGS: Record<WindowMotif, WindowDressing> = {
  clock: { curtain: '#91c8ec', sticker: townClockBadge },
  origami: { curtain: '#a8dbc8', sticker: `<path d="M-9-5L-2-1L5-8L4 0L9 3L2 6L-6 5Z" fill="#fff9f4" stroke="#6469a4"/>
    <path d="M-9-5L-1 3L5-8L2 6L-6 5Z" fill="#9bbbe9"/><path d="M-6 5L-2-1L2 6Z" fill="#ed8caa"/>` },
  dots: { curtain: '#ce6c8c', print: `<path d="M-6 4v38M6 4v38" stroke="#fff7be" stroke-dasharray=".1 6" stroke-width="3.3" stroke-linecap="round"/>` },
  crate: { curtain: '#fbca84', sticker: `<path d="M0 2Q-13-5-6-7Q-2-7 0-2Q1-11 7-6Q7-3 0 2Z" fill="#65b978" stroke="#36816c"/>
    <path d="M-8-1H8V7H-8Z" fill="#bd7840" stroke="#854331"/><path d="M-7 0L7 6M7 0L-7 6M-8 0H8" stroke="#ffda88" stroke-width="1.5"/>` },
  cup: { curtain: '#ebb1ac', sticker: `<path d="M3-3Q11-5 8 1Q7 4 3 4" fill="none" stroke="#7b4c66" stroke-width="2"/>
    <path d="M-7-4H5Q5 6-1 6Q-7 6-7-4Z" fill="#f8fbff" stroke="#82465e" stroke-width="1.3"/>
    <path d="M-7-1H5" stroke="#50b8bc" stroke-width="2"/><path d="M-4-6q-2-2 0-3M0-6q-2-2 0-3" stroke="#a8684f" fill="none"/>` },
  leaf: { curtain: '#b8dba3', sticker: `<path d="M-6 6Q-9-6 6-8Q10 5-6 6Z" fill="#46a471" stroke="#255f59"/>
    <path d="M-7 8L4-5M-3 3l-1-5M0 0h4" fill="none" stroke="#fff5aa" stroke-width="1.5"/>` },
  swatches: { curtain: '#7edbc6', sticker: `<path d="M-2 7L-9-4L-5-7L2 4Z" fill="#ef7c9a" stroke="#914679"/>
    <path d="M-3 6V-8H3V6Z" fill="#f9d275" stroke="#b3774a"/><path d="M-2 5L5-7L9-4L2 7Z" fill="#779bd9" stroke="#425994"/>
    <circle cy="5" r="1.6" fill="#fff"/>` },
  patchwork: { curtain: '#f78d9d', print: `<path d="M-9 2h6v8h-6ZM4 9h5v9H4ZM-9 22h5v10h-5ZM4 33h5v8H4Z" fill="#fdd275"/>
    <path d="M-7 2v40M7 2v40" stroke="#fff9ee" stroke-width="1.3" stroke-dasharray="2 2"/>`,
    sticker: `<path d="M0 7Q-13-4-2-5H3Q12-4 0 7Z" fill="#ed5967" stroke="#ad4655"/><path d="M-5-6L0-4L5-7L3-2L0-3L-3-2Z" fill="#3a9955"/>` },
  feather: { curtain: '#f6c990', sticker: `<path d="M-5 5Q-7-8 7-8Q8-3 5 0H1L4 2Q0 5-5 5Z" fill="#5cb6ce" stroke="#476898"/>
    <path d="M-8 8L4-5M-2 2V-2M0 0h4" fill="none" stroke="#fffcea" stroke-width="1.4"/>` },
  ticket: { curtain: '#91d5d7', sticker: `<g transform="rotate(-20)">
    <path d="M-8-5H8V-2Q4 0 8 2V5H-8V2Q-4 0-8-2Z" fill="#ffe88e" stroke="#39599a" stroke-width="1.2"/>
    <path d="M3-5V5" stroke="#bf6b42" stroke-dasharray="1.5 1"/><path d="M-4-1L-2-3V3M-4 3H0" stroke="#3c5688" stroke-width="1.5" fill="none"/></g>` },
  plaid: { curtain: '#bea1e2', print: checkedFabric('#8651ae', '#f7deff', 5) },
  pennants: { curtain: '#99d3ee', sticker: `<path d="M-9-6Q0 0 9-6" stroke="#684877" stroke-width="1.4" fill="none"/>
    <path d="M-9-6L-3-4L-8 3Z" fill="#d65780"/><path d="M-3-4H3L0 7Z" fill="#f8b634" stroke="#b57440"/><path d="M3-4L9-6L7 3Z" fill="#386bad"/>` },
  picnic: { curtain: '#fff8ed', print: checkedFabric('#e46761', '#ea6861', 8) },
  gear: { curtain: '#89abd1', sticker: `<circle r="5.5" stroke="#aa642a" fill="#f5b34e" stroke-width="1.2"/>
    <path d="M0-8V8M-8 0H8M-6-6L6 6M-6 6L6-6" stroke="#bd7329" stroke-width="3"/>
    <circle r="3.2" stroke="#ffdc72" stroke-width="1.7" fill="#576680"/>` },
};

interface WindowOpts {
  readonly motif?: WindowMotif;
  readonly shutters?: string;
  readonly box?: string;
  readonly arch?: boolean;
  readonly display?: string;
  /** 窗台上的花盆（43 号：浅蓝住宅） */
  readonly pots?: boolean;
  /** 蔬果花箱：番茄与胡萝卜，不是鲜花（43 号：绿屋顶住宅） */
  readonly veg?: boolean;
  /** 厨房窗：暖光 + 两侧窗帘（颜色），窗里挂一盏小吊灯 */
  readonly curtain?: string;
}

/** 窗台上的三个花盆 */
function sillPots(x: number, y: number, w: number): string {
  return [x + 6, x + w / 2 - 6, x + w - 18]
    .map((px, i) => `<path d="M${f1(px)} ${f1(y + 2)}h12l-2 8h-8Z" fill="#C2610F" stroke="#7C2D12" stroke-width="1"/><path d="M${f1(px + 6)} ${f1(y)}v-5" stroke="#4ADE80" stroke-width="1.6"/>${petal(px + 6, y - 7, 4, ['#F472B6', '#FDE047', '#FFFFFF'][i], '#FDE047')}`)
    .join('');
}

/** 蔬果花箱：绿萝般的叶子下面是番茄和胡萝卜 */
function vegBox(x: number, y: number, w: number): string {
  const n = Math.max(3, Math.floor(w / 16));
  let out = `<rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="12" rx="2.5" fill="#C98A5B" stroke="#8B5A2B" stroke-width="1.4"/>`;
  for (let i = 0; i < n; i++) {
    const cx = x + 5 + i * (w - 10) / Math.max(1, n - 1);
    out += i % 2
      ? `<path d="M${f1(cx)} ${f1(y)}C${f1(cx - 3)} ${f1(y - 6)},${f1(cx - 7)} ${f1(y - 7)},${f1(cx - 8)} ${f1(y - 11)}M${f1(cx)} ${f1(y)}C${f1(cx + 3)} ${f1(y - 6)},${f1(cx + 7)} ${f1(y - 7)},${f1(cx + 8)} ${f1(y - 11)}" stroke="#4ADE80" stroke-width="1.8" fill="none"/><circle cx="${f1(cx)}" cy="${f1(y - 3)}" r="4.6" fill="#FB923C" stroke="#C2410C" stroke-width="1"/>`
      : `<path d="M${f1(cx - 5)} ${f1(y - 6)}q5 -6 10 0" stroke="#4ADE80" stroke-width="2.4" fill="none"/><circle cx="${f1(cx)}" cy="${f1(y - 3)}" r="4.6" fill="#EF4444" stroke="#B91C1C" stroke-width="1"/>`;
  }
  return out;
}

const petal = (cx: number, cy: number, r: number, fill: string, center: string): string =>
  `<g>${[0, 72, 144, 216, 288].map((deg) => `<circle cx="${f1(cx + r * Math.cos((deg * Math.PI) / 180))}" cy="${f1(cy + r * 0.7 * Math.sin((deg * Math.PI) / 180))}" r="${f1(r * 0.78)}" fill="${fill}"/>`).join('')}<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r * 0.6)}" fill="${center}"/></g>`;

/** 陶土花箱。叶丛与每簇花瓣合并成路径，避免为每朵花增加一串圆形节点。 */
function windowGarden(w: number, h: number, tint: string): string {
  const n = Math.max(3, Math.round(w / 12));
  let leaves = '';
  let pollen = '';
  const petals = ['', ''];
  for (let i = 0; i < n; i++) {
    const cx = f1((i + .5) * w / n);
    const cy = h - 1 - (i % 3 === 1 ? 5 : 1);
    leaves += `M${cx} ${h + 8}q-10-1-9-11q8 1 9 7q2-8 9-7q0 8-9 11Z`;
    petals[i % 2] += `M${cx} ${cy - 4}q4-3 4 2q5 3 0 5q-1 5-5 1q-5 3-4-3q-4-5 1-5q1-4 4 0Z`;
    pollen += `M${cx} ${cy}h.1`;
  }
  return `<g class="twf-window-box" stroke-linejoin="round">
    <path d="M-3 ${h + 8}H${w + 3}l-4 14H1Z" fill="#d78662" stroke="#945962" stroke-width="1.6"/>
    <path d="M0 ${h + 14}H${w}l-1 6H2Z" fill="#f3b478"/>
    <path d="${leaves}" fill="#49ac79" stroke="#378861" stroke-width="1.1"/>
    <path d="${petals[0]}" fill="${tint}"/><path d="${petals[1]}" fill="#fff5ca"/>
    <path d="${pollen}" stroke="#ffb943" stroke-width="4" stroke-linecap="round"/>
    <rect x="-5" y="${h + 6}" width="${w + 10}" height="6" rx="2" fill="#ffe2aa" stroke="#965360" stroke-width="1.4"/>
  </g>`;
}

/** 拱窗的弧楣、百叶和窗帘都包在同一块玻璃外。窄窗保留整块明亮窗面给住户灯光。 */
function windowAt(p: Painter, x: number, y: number, w: number, h: number, opts: WindowOpts = {}): void {
  const arch = opts.arch ? Math.min(11, w / 6) : 0;
  const lintel = `M-2 2Q${f1(w / 2)} ${-arch * 2 - 3} ${f1(w + 2)} 2`;
  const dressing = opts.motif && WINDOW_DRESSINGS[opts.motif];
  const curtain = dressing?.curtain ?? opts.curtain;
  const decoration = dressing && p.unit ? ` data-window-home="${escapeSvgText(p.unit)}" data-window-motif="${opts.motif}"` : '';
  const slats = Array.from({ length: Math.floor((h - 8) / 7) }, (_, i) => `M-9 ${i * 7 + 6}h5M${f1(w + 4)} ${i * 7 + 6}h5`).join('');
  add(p, `<g class="twf-window"${decoration} transform="translate(${f1(x)} ${f1(y)})">
    <rect x="-2" y="2" width="${f1(w + 6)}" height="${h + 6}" rx="5" fill="#73355a" opacity=".18"/>
    ${opts.shutters ? `<path d="M-11 1h9v${h}h-9ZM${f1(w + 2)} 1h9v${h}h-9Z" fill="${opts.shutters}" stroke="#6f476b" stroke-width="1.1" ${joint}/>
    <path d="${slats}" stroke="${chalk}" stroke-width="2.5" opacity=".6" ${joint}/>` : ''}
    <rect width="${f1(w)}" height="${h}" rx="3" fill="${FRAME}" stroke="#785769" stroke-width="1.6"/>
    <path d="${lintel}Z" fill="${chalk}" stroke="#8f6471" stroke-width="5" ${joint}/>
    <path d="${lintel}Z" fill="${chalk}" stroke="${chalk}" stroke-width="3.2" ${joint}/>
    <rect x="4" y="4" width="${f1(w - 8)}" height="${h - 8}" rx="1.5" fill="${curtain ? '#ffe4ae' : glaze(p)}" stroke="#7e99a5" stroke-width="1.2"/>
    <path d="M4 4H${f1(w - 4)}v7H9V${h - 4}H4Z" fill="#514068" opacity=".15"/>
    ${curtain && w > 40 ? `<path d="M${f1(w / 2)} 4v10" stroke="#ce895e" stroke-width="2"/><path d="M${f1(w / 2 - 6)} 13h12l3 8h-18Z" fill="#f9ad44" stroke="#a36341" stroke-width="1.2"/>` : ''}
    ${curtain ? `<path d="M4 4h${f1(w * .34)}Q${f1(w * .34)} 18 10 ${f1(h * .58)}l4 ${f1(h * .42 - 4)}H4ZM${f1(w - 4)} 4h-${f1(w * .34)}Q${f1(w * .66)} 18 ${f1(w - 10)} ${f1(h * .58)}l-4 ${f1(h * .42 - 4)}h10Z" fill="${curtain}" stroke="#be7a79" stroke-opacity=".7" stroke-width="1.1" ${joint}/>` : ''}
    ${dressing?.print ? `<g transform="translate(${f1(w / 2)} 4) scale(${(w - 8) / 20} ${(h - 8) / 46})">${dressing.print}</g>` : ''}
    ${!opts.display ? `<path d="M${f1(w / 2)} 4V${h - 4}M4 ${f1(h * .42)}H${f1(w - 4)}" stroke="#789bb1" stroke-width="4" opacity=".5"/>
    <path d="M${f1(w / 2)} 4V${h - 4}M4 ${f1(h * .42)}H${f1(w - 4)}" stroke="#fffcf0" stroke-width="2.6"/>
    <path d="M7 ${f1(h * .48)}l${f1(w - 16)}-${f1(h * .39)}v6L7 ${f1(h * .48 + 6)}Z" fill="white" opacity=".55"/>` : ''}
    ${dressing?.sticker ? `<g transform="translate(${f1(w / 2)} ${f1(h * .605)}) scale(${Math.min((w - 8) / 20, h / 54)})" ${joint}>${dressing.sticker}</g>` : ''}
    <rect x="-4" y="${h - 1}" width="${f1(w + 8)}" height="6" rx="2.4" fill="${chalk}" stroke="#95616a" stroke-width="1.4"/>
    ${opts.box ? windowGarden(w, h, opts.box) : ''}
    ${opts.veg ? `<g class="twf-window-box">${vegBox(-4, h + 6, w + 8)}</g>` : ''}
    ${opts.pots ? `<g class="twf-window-pots">${sillPots(0, h - 9, w)}</g>` : ''}
  </g>${opts.display ?? ''}`);
  p.windows.push({ x, y, w, h, ...(p.unit ? { group: p.unit, word: 'Window' as const } : {}) });
}

/**
 * 门两侧各开一扇窗：位置由门框外的可用墙面算出，保证永远不压门，也不越过侧墙。
 * 返回是否两扇都放下了。
 */
function sideWindows(p: Painter, w: number, h: number, y: number, opts: WindowOpts = {}): boolean {
  const doorL = p.doorX - p.b.door.width / 2 - 18;
  const doorR = p.doorX + p.b.door.width / 2 + 18;
  const left = doorL - 16;
  const right = p.frontW - 16 - doorR;
  let both = true;
  if (left >= w) windowAt(p, 16 + (left - w) / 2, y, w, h, opts);
  else both = false;
  if (right >= w) windowAt(p, doorR + (right - w) / 2, y, w, h, opts);
  else both = false;
  return both;
}

/**
 * 门两侧各开一扇橱窗（等宽），返回两扇橱窗的左上角 x。门在中间、橱窗在两边，是大多数小店的门面。
 */
function shopWindowsBesideDoor(p: Painter, y: number, maxWidth: number, h: number, kind: Parameters<typeof displayItems>[0], sill = '#EDE9FE'): number[] {
  const doorL = p.doorX - p.b.door.width / 2 - 14;
  const doorR = p.doorX + p.b.door.width / 2 + 14;
  const room = Math.min(maxWidth, doorL - 16, p.frontW - 16 - doorR);
  if (room < 70) return [];
  const w = room;
  const xs = [16, doorR];
  xs.forEach((x, index) => shopWindow(p, x, y, w, h, kind, sill, index));
  return xs;
}

type Plaque = 'marquee' | 'ribbon' | 'oval' | 'porcelain';

function signboard(p: Painter, cx: number, y: number, w: number, en: string, zh: string, bg: string, fg: string, style: Plaque = 'porcelain'): void {
  const size = Math.min(16, (w - 34) / (Math.max(4, en.length) * .71));
  const a = w / 2;
  const shape = style === 'oval'
    ? `M-${a} 17C-${a} -9 ${a}-9 ${a} 17S-${a} 43 -${a} 17Z`
    : style === 'ribbon'
      ? `M-${a} 3Q0 -5 ${a} 3L${a - 5} 17L${a} 31Q0 39 -${a} 31L-${a - 5} 17Z`
      : `M-${a - 12} 0H${a - 12}q0 8 12 8v18q-12 0-12 8H-${a - 12}q0-8-12-8V8q12 0 12-8Z`;
  const bulbs = style === 'marquee' ? `<path d="M-${a - 16}-1H${a - 16}M-${a - 16} 35H${a - 16}" stroke="#fff5b3" stroke-width="4" stroke-dasharray=".2 10" ${joint}/>` : '';
  add(p, `<g class="twf-sign" data-sign="${p.b.id}" transform="translate(${f1(cx)} ${f1(y)})">
    <path d="${shape}" transform="translate(1 3)" fill="#673653" stroke="#673653" stroke-width="5" opacity=".38" ${joint}/>
    <path d="${shape}" fill="${bg}" stroke="#974c59" stroke-width="5" ${joint}/>
    <path d="${shape}" fill="none" stroke="#ffdf99" stroke-width="2.6" ${joint}/>
    ${bulbs}
    <path d="M-${a - 9} 17h.1M${a - 9} 17h.1" stroke="#c88546" stroke-width="4" ${joint}/>
    <text y="16.6" text-anchor="middle" font-size="${f1(size)}" font-weight="900" fill="${fg}" letter-spacing=".25" font-family="var(--font-cute)" data-artwork-text="true">${escapeSvgText(en)}</text>
    <text y="28.3" text-anchor="middle" font-size="9.5" font-weight="800" fill="${fg}" font-family="var(--font-cute)" data-artwork-text="true">${escapeSvgText(zh)}</text>
  </g>`);
}

/** 整匹遮阳篷的受光顶面、扇贝垂边和橱窗投影，双色帆布各一笔。 */
function awning(p: Painter, x: number, y: number, w: number, a: string, b: string, drop = 30): void {
  const stripes = Math.max(5, Math.floor(w / 31) * 2 + 1);
  const sw = w / stripes;
  const cloth = ['', ''];
  const edge = drop - 8;
  for (let i = 0; i < stripes; i++) {
    const sx = i * sw;
    const dx = (i / stripes - .5) * 8;
    cloth[i % 2] += `M${f1(sx)} 0h${f1(sw)}L${f1(sx + sw + dx + 8 / stripes)} ${edge}v3q-${f1((sw + 8 / stripes) / 2)} 10-${f1(sw + 8 / stripes)} 0v-3Z`;
  }
  add(p, `<g class="twf-awning" transform="translate(${f1(x)} ${f1(y)})">
    <path d="M-3 ${edge}h${w + 8}v11L0 ${drop + 6}Z" fill="#673956" opacity=".23"/>
    <path d="${cloth[0]}" fill="${a}"/><path d="${cloth[1]}" fill="${b}"/>
    <path d="M0 0H${w}l4 ${edge}H-4Z" fill="${relief(p)}" stroke="#6e3951" stroke-opacity=".38" stroke-width="1.25" ${joint}/>
    <path d="M-2 ${edge - 1}H${w + 2}" stroke="${chalk}" stroke-opacity=".75" stroke-width="2" ${joint}/>
    <path class="tw-snow-roof" d="M0 1H${w}" stroke="white" stroke-width="5" ${joint}/>
  </g>`);
}

/** 阁楼山花，圆窗、心形玻璃或木格通风口可配。 */
type Attic = 'heart' | 'round' | 'louver';
function dormer(x: number, y: number, size: number, trim: string, style: Attic): string {
  const pane = style === 'heart'
    ? `<path d="M0 11C-5 6-21-3-13-13Q-7-20 0-11Q7-20 13-13C21-3 5 6 0 11Z" fill="#ff93af" stroke="#bd5277" stroke-width="2"/>
       <path d="M-10-8q1-5 5-3" stroke="#fff" stroke-width="3" ${joint} fill="none"/>`
    : style === 'round'
      ? `<circle r="13" fill="#97dcea" stroke="${trim}" stroke-width="3"/><path d="M0-11V11M-11 0H11" stroke="white" stroke-width="2.8"/>`
      : `<path d="M-13 9V-3a13 13 0 0 1 26 0V9Z" fill="${trim}"/><path d="M-7-8H7M-9-3H9M-9 2H9M-9 7H9" stroke="${chalk}" stroke-width="2.2"/>`;
  return `<g transform="translate(${f1(x)} ${f1(y)}) scale(${size})" ${joint}>
    <path d="M-28 21V-8L0-34L28-8V21Z" fill="${chalk}" stroke="${mortar}" stroke-width="2"/>
    <path d="M-35-4L0-36L35-4" fill="none" stroke="${mortar}" stroke-width="9"/>
    <path d="M-35-5L0-37L35-5" fill="none" stroke="${trim}" stroke-width="6"/>
    <path d="M-34-7L0-39L34-7" fill="none" stroke="#ffefcf" stroke-width="2"/>
    ${pane}<path d="M-29 17H29" stroke="${trim}" stroke-width="6"/>
  </g>`;
}

/** 正面瓦片与侧坡投影由同一屋顶轮廓生成，折线、瓦缝和积雪共享檐线。 */
function pitchedRoof(p: Painter, roof: string, ridge: string, overhang: number, crown: number, chimney = false): void {
  const w = p.frontW;
  const y = p.wallTop - 2;
  const peak = 9;
  const l = Math.min(13, overhang);
  const u = w * (1 - crown) / 2;
  const v = w - u;
  const outline = `M-${l} ${y}L${f1(u)} ${peak}H${f1(v)}L${w + l} ${y}Z`;
  const rake = `M-${l} ${y}L${f1(u)} ${peak}H${f1(v)}L${w + l} ${y}`;
  const depth = p.b.depth;
  const tiles = ['', ''];
  for (let row = 1; row <= 4; row++) {
    const t = row / 5;
    const start = u * (1 - t) - l * t;
    const span = w - 2 * start;
    const course = peak + (y - peak) * t;
    const count = Math.max(2, Math.round(span / 22));
    tiles[row % 2] += `M${f1(start)} ${f1(course)}` + `q${f1(span / count / 2)} 5.5 ${f1(span / count)} 0`.repeat(count);
  }
  add(p, `<g class="twf-roof" ${joint}>
    <path d="M${f1(v)} ${peak}l${depth - 1}-7L${w + depth} ${y - 13}v10L${w} ${y + 8}Z" fill="${roof}" stroke="#714059" stroke-width="2"/>
    <path d="M${f1(v)} ${peak}l${depth - 1}-7L${w + depth} ${y - 13}v10L${w} ${y + 8}Z" fill="#673257" opacity=".29"/>
    <path d="M${f1(v + 4)} ${peak}l${depth - 7}-6M${w + l} ${y}L${w + depth} ${y - 13}" stroke="${ridge}" stroke-width="3"/>
    <path d="${outline}" fill="${roof}" stroke="#7b415c" stroke-opacity=".8" stroke-width="3"/>
    <path d="${outline}" fill="${relief(p)}"/>
    <path d="${tiles.join('')}" fill="none" stroke="#672f52" stroke-width="2.4" opacity=".26"/>
    <path d="${tiles.join('')}" transform="translate(0 2.5)" fill="none" stroke="${ridge}" stroke-width="1.8" opacity=".77"/>
    <path d="${rake}" stroke="#71435a" stroke-width="6" fill="none"/>
    <path d="${rake}" stroke="${ridge}" stroke-width="3.6" fill="none"/>
    <path d="M-${l} ${y}H${w + l}v7H-${l}Z" fill="${roof}" stroke="${mortar}" stroke-width="1.8"/>
    ${chimney ? `<g transform="translate(${f1(w * .78)} 8)">
      <path d="M0 5h22v29H0Z" fill="#cf766a" stroke="#8e4249" stroke-width="1.8"/>
      <path d="M0 16h21M0 24h21M9 16v8M14 24v9" stroke="#ffd6bc" stroke-width="1.7"/>
      <path d="M17 4h6v30h-6Z" fill="#653447" opacity=".2"/>
      <rect x="-4" width="30" height="8" rx="2" fill="${chalk}" stroke="#935057" stroke-width="2"/>
    </g>` : ''}
    <path class="tw-snow-roof" d="${rake}" fill="none" stroke="#fff" stroke-width="8"/>
  </g>`);
}

function gableRoof(p: Painter, roof: string, ridge: string, overhang = 12, chimney = false): void {
  pitchedRoof(p, roof, ridge, overhang, .26, chimney);
}

/** 平屋顶露出镶边天台、退台小窗和前檐。 */
function flatRoof(p: Painter, band: string, edge: string): number {
  const y = p.wallTop - 30;
  const w = p.frontW;
  const d = p.b.depth;
  const bays = Math.floor(w / 46);
  const slots = Array.from({ length: bays }, (_, i) => `M${f1((i + .5) * w / bays - 14)} ${y - 12}h28v11h-28Z`).join('');
  add(p, `<g class="twf-roof" ${joint}>
    <path d="M2 ${y - 17}l${d}-23H${w + d}L${w} ${y - 17}Z" fill="${band}" stroke="${edge}" stroke-width="2.4"/>
    <path d="M${w} ${y - 17}l${d}-23v27l-${d} 23Z" fill="${edge}"/>
    <path d="M0 ${y - 16}H${w}v26H0Z" fill="${chalk}" stroke="${edge}" stroke-width="2"/>
    <path d="${slots}" fill="${glaze(p)}" stroke="${edge}" stroke-opacity=".56" stroke-width="1.4"/>
    <rect x="-8" y="${y}" width="${w + 16}" height="34" rx="6" fill="${band}" stroke="${edge}" stroke-width="2.4"/>
    <rect x="-6" y="${y + 2}" width="${w + 12}" height="29" rx="4" fill="${relief(p)}"/>
    <path d="M-5 ${y + 5}H${w + 5}M-5 ${y + 29}H${w + 5}" stroke="${chalk}" stroke-width="2.8" opacity=".88"/>
    <path class="tw-snow-roof" d="M0 ${y - 17}H${w}l${d}-23" stroke="white" stroke-width="8" fill="none"/>
  </g>`);
  return y;
}

/** 待开放的牌子挂在门扇下半部，不挡真实橱窗的陈列和阅读热区。 */
function doorPlate(p: Painter, dx: number, en: string, zh: string, fill: string, ink: string): void {
  const x = dx - 23;
  const y = p.base - 52;
  add(p, `<g class="twf-plate" data-plate="${p.b.id}">
    <rect x="${f1(x)}" y="${f1(y)}" width="46" height="40" rx="5" fill="${fill}" stroke="rgba(60,60,80,0.4)" stroke-width="1.5"/>
    <text x="${f1(x + 23)}" y="${f1(y + 16)}" text-anchor="middle" font-size="8.6" font-weight="900" fill="${ink}" font-family="var(--font-cute)" data-artwork-text="true">${en}</text>
    <text x="${f1(x + 23)}" y="${f1(y + 30)}" text-anchor="middle" font-size="9.4" font-weight="800" fill="${ink}" font-family="var(--font-cute)" data-artwork-text="true">${zh}</text>
  </g>`);
}

/** 层板上沿与陈列物共用落点，托架下方仍留出窗台。 */
function displayShelf(x: number, y: number, w: number): string {
  const width = w - 8;
  return `<g data-street-art="shelf" transform="translate(${f1(x + 4)} ${f1(y)})">
    <path d="M7 3v9l10-9M${f1(width - 7)} 3v9l-10-9" fill="#9c6447"/>
    <rect width="${f1(width)}" height="5" rx="2" fill="#e6ac72" stroke="#945438" stroke-width="1.3"/>
    <path d="M3 1.5H${f1(width - 3)}" stroke="#ffe3a4" stroke-linecap="round"/></g>`;
}

function displayItems(kind: 'fashion' | 'poster' | 'donut' | 'gift' | 'produce' | 'flowers' | 'book' | 'gem' | 'bus', x: number, y: number, w: number, h: number, windowIndex = 0): string {
  if (kind === 'poster') return `<g class="twf-playbill" transform="translate(${x} ${y})">
    <rect width="${w}" height="${h}" fill="#5f397b"/>
    <path d="M0 0H${w}V8Q${w * .74} 28 ${w * .5} 8Q${w * .24} 28 0 8Z" fill="#cd466d" stroke="#ffcc68" stroke-width="2"/>
    ${[0, 1].map(side => `<g transform="translate(${side * w} 0) scale(${side ? -1 : 1} 1)">
      <path d="M0 0H${w * .34}Q${w * .28} 31 10 41L21 ${h}H0Z" fill="#e75d7b" stroke="#b43d6b" stroke-width="2"/>
      <path d="M2 41H14" stroke="#ffdf7a" stroke-width="5"/></g>`).join('')}
    ${STAR(w * .5, h * .57, 16, '#ffe582')}${STAR(w * .7, h * .4, 4, '#fff1dc')}${STAR(w * .31, h * .75, 5, '#fff1dc')}</g>`;
  if (kind === 'fashion') {
    const first = windowIndex === 0 ? 0 : 2;
    const count = first ? 1 : 2;
    return Array.from({ length: count }, (_, i) => {
      const cx = x + (i + .5) * w / count;
      const scale = Math.min(h / 390, (w / count - 3) / 200);
      return `<g transform="translate(${f1(cx)} ${f1(y + h)}) scale(${scale}) translate(-160 -382)" pointer-events="none" data-fashion-window="${first + i}"></g>`;
    }).join('');
  }
  const shelfY = y + h * .78;
  const shelf = displayShelf(x, shelfY, w);
  if (kind === 'flowers') {
    const scale = Math.min(1.7, w / 56);
    const span = (w - 12) / scale;
    return `<g class="twf-display" pointer-events="none">${shelf}
      <g data-street-art="flower-pots" transform="translate(${f1(x + 6)} ${f1(shelfY)}) scale(${scale})">
        ${sillPots(0, -10, span)}
      </g></g>`;
  }
  const n = Math.max(2, Math.floor(w / 62));
  const gap = w / (n + 1);
  const items = [shelf];
  const base = { bus: 17, gift: 14, book: 12, gem: 10, produce: 12, donut: 10 }[kind];
  for (let i = 0; i < n; i++) {
    const cx = x + gap * (i + 1);
    const cy = shelfY - (kind === 'donut' && i % 2 ? 13 : base);
    if (kind === 'donut' && i % 2 === 0) {
      items.push(`<g transform="translate(${f1(cx)} ${f1(cy)})">${breadLoaf}</g>`);
    } else if (kind === 'donut') {
      items.push(`<circle cx="${f1(cx)}" cy="${f1(cy)}" r="13" fill="#FBBF24" stroke="#D97706" stroke-width="1.6"/><path d="M${f1(cx - 9)} ${f1(cy - 3)}q4 -5 9 -2t9 2v-3a13 13 0 0 0 -18 -4Z" fill="#F9A8D4"/><circle cx="${f1(cx)}" cy="${f1(cy)}" r="4" fill="#FFF7ED" stroke="#D97706" stroke-width="1.2"/>`);
    } else if (kind === 'gift') {
      items.push(`<rect x="${f1(cx - 13)}" y="${f1(cy - 12)}" width="26" height="26" rx="3" fill="${['#34D399', '#60A5FA', '#FB7185'][i % 3]}" stroke="#FFFFFF" stroke-width="1.6"/><path d="M${f1(cx)} ${f1(cy - 12)}v26M${f1(cx - 13)} ${f1(cy)}h26" stroke="#FFFFFF" stroke-width="2.4"/>`);
    } else if (kind === 'book') {
      items.push(`<path d="M${f1(cx - 14)} ${f1(cy - 12)}h28v24h-28Z" fill="${['#7C77E8', '#34D399', '#F472B6'][i % 3]}" stroke="#FFFFFF" stroke-width="1.6"/><path d="M${f1(cx)} ${f1(cy - 12)}v24" stroke="#FFFFFF" stroke-width="2"/>`);
    } else if (kind === 'gem') {
      items.push(`<path d="M${f1(cx - 13)} ${f1(cy - 6)}l6 -8h14l6 8l-13 16Z" fill="${['#67E8F9', '#C4B5FD', '#FDE047'][i % 3]}" stroke="#FFFFFF" stroke-width="1.6" stroke-linejoin="round"/>`);
    } else if (kind === 'bus') {
      // 公交车模型：圆角车身 + 三扇窗 + 两个轮子（配色取两条线路的主色）
      items.push(`<rect x="${f1(cx - 22)}" y="${f1(cy - 14)}" width="44" height="26" rx="7" fill="${['#80C9B3', '#F4B781', '#8BBDE6'][i % 3]}" stroke="#FFFFFF" stroke-width="1.6"/>${[-17, -5, 7].map((ox) => `<rect x="${f1(cx + ox)}" y="${f1(cy - 9)}" width="10" height="9" rx="2" fill="#E0F2FE"/>`).join('')}<circle cx="${f1(cx - 12)}" cy="${f1(cy + 13)}" r="4.6" fill="#334155" stroke="#FFFFFF" stroke-width="1.2"/><circle cx="${f1(cx + 12)}" cy="${f1(cy + 13)}" r="4.6" fill="#334155" stroke="#FFFFFF" stroke-width="1.2"/>`);
    } else {
      items.push(vegBox(cx - 17, cy, 34));
    }
  }
  return `<g class="twf-display" pointer-events="none">${items.join('')}</g>`;
}

/** 展示橱窗：大玻璃 + 陈列 + 下方裙板 */
function shopWindow(p: Painter, x: number, y: number, w: number, h: number, kind: Parameters<typeof displayItems>[0], sill: string, windowIndex = 0): void {
  const lamps = Math.max(2, Math.round(w / 58));
  const spots = Array.from({ length: lamps }, (_, i) => `M${f1(x + (i + .5) * w / lamps - 3)} ${y + 9}h6`).join('');
  const boards = Math.max(2, Math.round(w / 50));
  const base = Array.from({ length: boards }, (_, i) => `M${f1(x + i * w / boards + 5)} ${y + h - 13}h${f1(w / boards - 10)}v7H${f1(x + i * w / boards + 5)}Z`).join('');
  add(p, `<g class="twf-shopwindow" ${joint}>
    <rect x="${x - 4}" y="${y + 1}" width="${w + 10}" height="${h + 5}" rx="6" fill="#6a3c59" opacity=".17"/>
    <rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="4" fill="${FRAME}" stroke="rgba(60,70,90,0.42)" stroke-width="1.8"/>
    <rect x="${f1(x + 4)}" y="${f1(y + 4)}" width="${f1(w - 8)}" height="${f1(h - 20)}" fill="${glaze(p)}"/>
    <path d="M${x + 4} ${y + 4}h${w - 8}v12H${x + 12}v${h - 32}h-8Z" fill="#513855" opacity=".19"/>
    ${kind === 'donut' ? `<path d="M${x + 8} ${y + h - 20}V${y + 51}A${w / 2 - 8} 38 0 0 1 ${x + w - 8} ${y + 51}V${y + h - 20}Z" fill="#793e4a" stroke="#df8958" stroke-width="5"/>` : ''}
    ${displayItems(kind, x + 4, y + 4, w - 8, h - 24, windowIndex)}
    <path d="M${x + 6} ${y + h - 18}h${w - 12}" stroke="#735057" stroke-width="4" opacity=".34"/>
    <path d="${spots}" stroke="#fff4be" stroke-width="4"/>
    <path d="M${x + 9} ${y + 38}l${f1(w * .33)}-30h13L${x + 9} ${y + 50}ZM${x + w - 9} ${y + 19}v8l-${f1(w * .3)} 22v-6Z" fill="#fff" opacity=".38"/>
    <rect x="${f1(x + 4)}" y="${f1(y + h - 16)}" width="${f1(w - 8)}" height="12" fill="${sill}"/>
    <path d="${base}" stroke="#8b5e62" stroke-width="1.3" stroke-opacity=".4" fill="${chalk}" fill-opacity=".5"/>
    <path d="M${x - 2} ${y + h - 16}h${w + 4}M${x - 2} ${y}h${w + 4}" stroke="#875777" stroke-width="4.5"/>
    <path d="M${x - 2} ${y + h - 17}h${w + 4}M${x - 2} ${y - 1}h${w + 4}" stroke="${chalk}" stroke-width="2.6"/>
  </g>`);
  p.windows.push({ x, y, w, h, word: kind === 'book' ? 'Book' : kind === 'donut' ? 'bread' : undefined });
}

/** 以真实橱窗宽度确定篷宽，避免越过窗框遮挡门柱。 */
function displayAwnings(p: Painter, fabric: string, stripe: string, depth: number): void {
  for (const pane of p.windows) awning(p, pane.x - 2, pane.y - 10, pane.w + 4, fabric, stripe, depth);
}

const STAR = (cx: number, cy: number, r: number, fill: string): string =>
  `<path d="M${f1(cx)} ${f1(cy - r)}L${f1(cx + r * 0.42)} ${f1(cy - r * 0.42)}L${f1(cx + r)} ${f1(cy)}L${f1(cx + r * 0.42)} ${f1(cy + r * 0.42)}L${f1(cx)} ${f1(cy + r)}L${f1(cx - r * 0.42)} ${f1(cy + r * 0.42)}L${f1(cx - r)} ${f1(cy)}L${f1(cx - r * 0.42)} ${f1(cy - r * 0.42)}Z" fill="${fill}"/>`;

type ThemePainter = (p: Painter) => void;

// ───────────────────── 15 个主题 ─────────────────────

/** 门楣两端的铜灯与弧撑都是立面构件，窗后照明仍由住户窗灯层控制。 */
function porchBrackets(p: Painter, color: string, amber = '#ffd880'): void {
  const y = p.wallTop + 8;
  const side = (x: number, direction: number) => `<g transform="translate(${x} ${y}) scale(${direction} 1)" ${joint}>
    <path d="M5-1H44Q11 6 5 42Z" fill="${color}" stroke="#75405c" stroke-width="1.5" stroke-opacity=".68"/>
    <path d="M9 3H25Q11 9 9 20Z" fill="${chalk}"/>
    <path d="M10 34Q14 15 28 21Q34 24 28 29" fill="none" stroke="#855162" stroke-width="2.6"/>
    <path d="M28 25l-10 8h20ZM19 33h18l-3 15H22Z" fill="${amber}" stroke="#884451" stroke-width="1.9"/>
    <path d="M23 36l1 8M30 36v6" stroke="#fff8d8" stroke-width="2.4"/>
    <path d="M21 49h14M28 50v3" stroke="#824967" stroke-width="3"/>
  </g>`;
  add(p, side(0, 1) + side(p.frontW, -1));
}

const cottage: ThemePainter = (p) => {
  pitchedRoof(p, '#eb6898', '#ffb6c7', 12, .52, true);
  sideWall(p, '#ef9fbd', p.wallTop);
  frontWall(p, '#ffe2df', '#eca4b2', 0, p.frontW, 'boards');
  cornice(p, '#fff3d7', 8);
  add(p, dormer(p.doorX, p.wallTop - 31, 1.18, '#bb537d', 'heart'));
  porchBrackets(p, '#f8aabc');
  add(p, `<path d="M${p.doorX - 55} ${p.base - 4}v-113q0-25 24-26h62q24 1 24 26v113" fill="#f9aabc" stroke="#bf7184" stroke-width="2"/>
    <path d="M${p.doorX - 50} ${p.base - 4}v-109M${p.doorX + 50} ${p.base - 4}v-109" stroke="#fff3d7" stroke-width="5" ${joint}/>
    <path d="M${p.doorX - 52} ${p.base - 118}h104m-104 87h104" stroke="#da7887" stroke-width="3"/>`);
  sideWindows(p, 62, 58, p.base - 116, { shutters: '#ae84d5', box: '#f5578a', arch: true });
  door(p, p.doorX, { color: '#aa83dc', frame: '#fff7df', canopy: '#d75f86', heart: true, steps: 2 });
  signboard(p, p.doorX, p.wallTop - 3, 196, p.b.signEn, p.b.signZh, '#fff9e5', '#983a5a', 'ribbon');
};

const theatre: ThemePainter = (p) => {
  pitchedRoof(p, '#a24f89', '#efa3b2', 13, .61);
  sideWall(p, '#ca95b1', p.wallTop + 26);
  frontWall(p, '#ffe1d7', '#dea2b3');
  cornice(p, '#FFFFFF', 8);
  add(p, STAR(p.frontW / 2, p.wallTop - 36, 22, '#ffe693'));
  const y = p.wallTop + 64;
  signboard(p, p.frontW / 2, p.wallTop + 6, p.frontW - 60, p.b.signEn, p.b.signZh, '#87244d', '#ffedab', 'marquee');
  shopWindowsBesideDoor(p, y, 100, 98, 'poster', '#f6c257');
  door(p, p.doorX, { color: '#a33262', frame: '#fff4cc', glass: true });
  displayAwnings(p, '#fcc659', '#a8395e', 17);
};

const barber: ThemePainter = (p) => {
  hipRoof(p, '#9165d1', '#e0bcfa');
  sideWall(p, '#D2BAEE', p.wallTop + 26);
  frontWall(p, '#FAF5FF', '#E6D9F5');
  cornice(p, '#FFFFFF', 8);
  sideWindows(p, 76, 66, p.base - 124, { box: '#FDE047' });
  add(p, dormer(p.frontW / 2, p.wallTop - 36, 1, '#7535a7', 'round'));
  signboard(p, p.frontW / 2, p.wallTop + 6, p.frontW - 60, p.b.signEn, p.b.signZh, '#6D28D9', '#FFFFFF', 'oval');
  door(p, p.doorX, { color: '#A855F7', frame: '#FFFFFF', glass: true });
  // 门口的理发转筒
  const px = p.doorX - p.b.door.width / 2 - 19;
  add(p, `<g class="twf-barber-pole"><rect x="${f1(px - 5)}" y="${f1(p.base - 86)}" width="10" height="86" rx="4" fill="#FFFFFF" stroke="#7C3AED" stroke-width="1.6"/><path d="M${f1(px - 5)} ${f1(p.base - 74)}l10 -12v22l-10 12Zm0 40l10 -12v22l-10 12Z" fill="#F472B6"/><rect x="${f1(px - 8)}" y="${f1(p.base - 92)}" width="16" height="7" rx="3" fill="#7C3AED"/><rect x="${f1(px - 8)}" y="${f1(p.base - 8)}" width="16" height="7" rx="3" fill="#7C3AED"/></g>`);
};

const schoolhouse: ThemePainter = (p) => {
  gableRoof(p, '#7C77E8', '#B8B5F5', 14);
  sideWall(p, '#CFD0F3', p.wallTop + 26);
  frontWall(p, '#EEF2FF', '#c4caf1', 0, p.frontW, 'brick');
  cornice(p, '#FFFFFF', 8);
  add(p, `<g transform="translate(${p.frontW / 2} ${p.wallTop - 39})"><path d="M-38 0H38M0-22V18" stroke="#5b4885" stroke-width="2.8"/><path d="M-30 0L-39-7V7ZM39 0L27-7V7Z" fill="#e36772"/><circle cy="-20" r="4" fill="#fffbb0" stroke="#795598"/></g>`);
  add(p, `<g class="twf-feature"><rect x="${f1(p.frontW / 2 - 20)}" y="${f1(p.wallTop - 52)}" width="40" height="26" rx="12" fill="#FFFFFF" stroke="#7C77E8" stroke-width="2"/><text x="${f1(p.frontW / 2)}" y="${f1(p.wallTop - 33)}" text-anchor="middle" font-size="13" font-weight="900" fill="#4C1D95" font-family="var(--font-cute)" data-artwork-text="true">ABC</text></g>`);
  sideWindows(p, 68, 64, p.base - 126, { shutters: '#7C77E8' });
  signboard(p, p.frontW / 2, p.wallTop + 5, p.frontW - 70, p.b.signEn, p.b.signZh, '#4C1D95', '#FFFFFF');
  door(p, p.doorX, { color: '#7C77E8', frame: '#FFFFFF', steps: 2 });
};

const market: ThemePainter = (p) => {
  const dx = p.doorX;
  const ex = p.exitX;
  const bandY = flatRoof(p, '#34D399', '#059669');
  sideWall(p, '#CFE8DD', p.wallTop - 30);
  frontWall(p, '#FFFDF7', '#b2decf', 0, p.frontW, 'brick');
  add(p, `<g transform="translate(${p.frontW / 2} ${bandY - 33})" ${joint}>
    <path d="M-40 18Q-32-18 0-18Q32-18 40 18Z" fill="#fcf9db" stroke="#418d78" stroke-width="3"/>
    <path d="M-23-2h6l6 17h23l6-13h-32M-3 2v12M7 2v12" fill="none" stroke="#298363" stroke-width="3"/>
    <path d="M-8 21h.1M10 21h.1" stroke="#236850" stroke-width="6"/>
    ${STAR(2, -6, 7, '#ffaf2c')}</g>`);
  signboard(p, p.frontW / 2, bandY - 2, 300, p.b.signEn, p.b.signZh, '#FFFFFF', '#047857');
  // 入口与出口分列两端，中间是一整面宽橱窗
  const left = dx + p.b.door.width / 2 + 14;
  const right = ex - p.b.exitDoor!.width / 2 - 14;
  shopWindow(p, left, p.wallTop + 64, right - left, 128, 'produce', '#FEF3C7');
  awning(p, left - 4, p.wallTop + 54, right - left + 8, '#F472B6', '#FEF08A', 26);
  door(p, dx, { color: '#10B981', frame: '#FFFFFF', header: { en: 'ENTRANCE', fill: '#059669', text: '#FFFFFF' }, steps: 2 });
  door(p, ex, { color: '#EC4899', frame: '#FFFFFF', header: { en: 'EXIT', fill: '#DB2777', text: '#FFFFFF' }, steps: 2 }, p.b.exitDoor);
};

const bakery: ThemePainter = (p) => {
  pitchedRoof(p, '#db7854', '#ffc178', 12, .48, true);
  sideWall(p, '#F3D9B4', p.wallTop + 26);
  frontWall(p, '#fff1d1', '#ebb089', 0, p.frontW, 'brick');
  cornice(p, '#FFFFFF', 8);
  add(p, `<g transform="translate(${p.frontW / 2} ${p.wallTop - 39}) scale(1.94)">${breadLoaf}</g>`);
  signboard(p, p.frontW / 2, p.wallTop + 6, p.frontW - 70, p.b.signEn, p.b.signZh, '#9a452f', '#fff2d6', 'ribbon');
  const y = p.wallTop + 64;
  shopWindowsBesideDoor(p, y, 128, 106, 'donut', '#FDE68A');
  door(p, p.doorX, { color: '#F59E0B', frame: '#FFFFFF', glass: true });
  displayAwnings(p, '#ec8094', '#fff3db', 26);
};

const boutique: ThemePainter = (p) => {
  pitchedRoof(p, '#cb4d87', '#ffa5be', 12, .62);
  sideWall(p, '#F5C4D8', p.wallTop + 26);
  frontWall(p, '#FFF1F5', '#F2D9E2');
  cornice(p, '#FFFFFF', 8);
  // 屋顶蝴蝶结
  add(p, `<g class="twf-feature"><path d="M${f1(p.frontW / 2)} ${f1(p.wallTop - 44)}C${f1(p.frontW / 2 - 40)} ${f1(p.wallTop - 78)},${f1(p.frontW / 2 - 40)} ${f1(p.wallTop - 10)},${f1(p.frontW / 2)} ${f1(p.wallTop - 44)}C${f1(p.frontW / 2 + 40)} ${f1(p.wallTop - 10)},${f1(p.frontW / 2 + 40)} ${f1(p.wallTop - 78)},${f1(p.frontW / 2)} ${f1(p.wallTop - 44)}Z" fill="#FFFFFF" stroke="#EC4899" stroke-width="2.4" stroke-linejoin="round"/><circle cx="${f1(p.frontW / 2)}" cy="${f1(p.wallTop - 44)}" r="6" fill="#FDE047"/></g>`);
  const y = p.wallTop + 64;
  signboard(p, p.frontW / 2, p.wallTop + 6, p.frontW - 70, p.b.signEn, p.b.signZh, '#a52b68', '#fff4da', 'oval');
  shopWindowsBesideDoor(p, y, 130, 106, 'fashion', '#FBCFE8');
  displayAwnings(p, '#ef8cac', '#fff5dc', 15);
  door(p, p.doorX, { color: '#EC4899', frame: '#FFFFFF', glass: true });
};

const giftshop: ThemePainter = (p) => {
  gableRoof(p, '#34D399', '#6EE7B7', 14);
  sideWall(p, '#BFE8D4', p.wallTop + 26);
  frontWall(p, '#e3f9eb', '#bfdcca', 0, p.frontW, 'boards');
  cornice(p, '#FFFFFF', 8);
  add(p, dormer(p.frontW / 2, p.wallTop - 35, 1, '#207658', 'louver'));
  signboard(p, p.frontW / 2, p.wallTop + 5, p.frontW - 70, p.b.signEn, p.b.signZh, '#047857', '#FFFFFF');
  const y = p.wallTop + 62;
  shopWindowsBesideDoor(p, y, 116, 100, 'gift', '#A7F3D0');
  door(p, p.doorX, { color: '#10B981', frame: '#FFFFFF', glass: true });
  displayAwnings(p, '#57c3a1', '#fff9db', 22);
};

const greenhouse: ThemePainter = (p) => {
  const w = p.frontW;
  const eave = p.wallTop + 2;
  sideWall(p, '#CFE8C4', p.wallTop + 26);
  frontWall(p, '#e1f7ea', '#98c59c', 0, p.frontW, 'boards');
  // 玻璃山墙：白格 + 里面的绿植
  add(p, `<g class="twf-roof">
    <path d="M${w / 2} 8l${p.b.depth}-6L${p.b.width} ${eave - 16}L${w + 11} ${eave}Z" fill="#96c7bf" stroke="#5c9385" stroke-width="2"/>
    <polygon points="-12,${f1(eave)} ${f1(w + 12)},${f1(eave)} ${f1(w / 2)},8" fill="${SKY}" stroke="rgba(50,90,70,0.4)" stroke-width="2.4" stroke-linejoin="round"/>
    ${[0.34, 0.62].map((t) => `<path d="M${f1(w / 2 - (w / 2 + 12) * t)} ${f1(8 + (eave - 8) * t)}H${f1(w / 2 + (w / 2 + 12) * t)}M${f1(w / 2)} 8V${f1(eave)}" stroke="#FFFFFF" stroke-width="2.4" fill="none"/>`).join('')}
    <path d="M${f1(w * 0.3)} ${f1(eave)}V${f1(8 + (eave - 8) * 0.42)}M${f1(w * 0.7)} ${f1(eave)}V${f1(8 + (eave - 8) * 0.42)}" stroke="#FFFFFF" stroke-width="2.4"/>
    <ellipse cx="${f1(w * 0.5)}" cy="${f1(eave - 6)}" rx="70" ry="20" fill="#4ADE80" opacity="0.75"/>
    ${[[0.36, '#F9A8D4'], [0.5, '#FDE047'], [0.64, '#C4B5FD']].map(([t, c]) => `<circle cx="${f1(w * Number(t))}" cy="${f1(eave - 22)}" r="6" fill="${c}"/>`).join('')}
    <path class="tw-snow-roof" d="M-8 ${f1(eave)}L${f1(w / 2)} 10L${f1(w + 8)} ${f1(eave)}" fill="none" stroke="#FFFFFF" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
  </g>`);
  signboard(p, p.frontW / 2, p.wallTop + 4, p.frontW - 70, p.b.signEn, p.b.signZh, '#146f55', '#fffce4', 'oval');
  const y = p.wallTop + 46;
  shopWindowsBesideDoor(p, y, 160, 118, 'flowers', '#BBF7D0');
  door(p, p.doorX, { color: '#22C55E', frame: '#FFFFFF', glass: true });
};

const gate: ThemePainter = (p) => {
  const w = p.frontW;
  const dx = p.doorX;
  sideWall(p, '#E0CFA8', p.wallTop + 26);
  frontWall(p, '#F6EBD2', '#DCC9A0', 0, p.frontW, 'brick');
  pitchedRoof(p, '#eca554', '#ffd77c', 12, .55);
  add(p, `<g transform="translate(${dx} ${p.wallTop - 38})" fill="#fff3cf" stroke="#b06643" stroke-width="2">
    <path d="M-16 8Q-12-3 0-4Q12-3 16 8Q17 17 8 16Q0 11-8 16Q-17 17-16 8Z"/>
    <path d="M-20-6h.1M-9-15h.1M8-15h.1M20-6h.1" stroke="#fff3cf" stroke-width="11" ${joint}/></g>`);
  const dw = p.b.door.width;
  const dh = p.b.door.height;
  // 招牌挂在拱顶上方的门楣，不压拱
  signboard(p, w / 2, p.base - dh - dw / 2 - 44, w - 60, p.b.signEn, p.b.signZh, '#B45309', '#FFFFFF');
  // 拱形门洞 + 关着的铁艺栅栏门（未开放）

  const x0 = dx - dw / 2 - 8;
  const y0 = p.base - dh;
  add(p, `<g class="twf-door" data-door-x="${f1(dx)}">
    <path d="M${f1(x0)} ${f1(p.base)}V${f1(y0 + 30)}A${f1(dw / 2 + 8)} ${f1(dw / 2 + 8)} 0 0 1 ${f1(x0 + dw + 16)} ${f1(y0 + 30)}V${f1(p.base)}Z" fill="#FFFFFF" stroke="rgba(60,50,40,0.42)" stroke-width="2"/>
    <path d="M${f1(dx - dw / 2)} ${f1(p.base)}V${f1(y0 + 34)}A${f1(dw / 2)} ${f1(dw / 2)} 0 0 1 ${f1(dx + dw / 2)} ${f1(y0 + 34)}V${f1(p.base)}Z" fill="#475569"/>
    ${Array.from({ length: 7 }, (_, i) => `<path d="M${f1(dx - dw / 2 + 8 + i * ((dw - 16) / 6))} ${f1(p.base)}V${f1(y0 + 34 - (i === 3 ? 30 : 0) - (i === 2 || i === 4 ? 18 : 0))}" stroke="#94A3B8" stroke-width="3" stroke-linecap="round"/>`).join('')}
    <path d="M${f1(dx - dw / 2)} ${f1(p.base - 40)}H${f1(dx + dw / 2)}" stroke="#94A3B8" stroke-width="3"/>
    <rect x="${f1(dx - 4)}" y="${f1(p.base - 46)}" width="8" height="10" rx="2" fill="#FDE047"/>
  </g>`);
  sideWindows(p, 54, 52, p.base - 112, { shutters: '#FBBF24' });
  doorPlate(p, dx, 'SOON', '即将开放', '#FFFDF7', '#92400E');
};

const hall: ThemePainter = (p) => {
  const w = p.frontW;
  pitchedRoof(p, '#df536f', '#ffb493', 12, .14);
  sideWall(p, '#F7C4CB', p.wallTop + 26);
  frontWall(p, '#FFF1F2', '#F3D8DC');
  cornice(p, '#FFFFFF', 8);
  add(p, dormer(w / 2, p.wallTop - 33, 1.14, '#9b395e', 'round'));
  signboard(p, w / 2, p.wallTop - 12, w - 70, p.b.signEn, p.b.signZh, '#BE123C', '#FFFFFF', 'marquee');
  // 彩旗
  add(p, `<g class="twf-feature"><path d="M16 ${f1(p.wallTop + 58)}Q${f1(w / 2)} ${f1(p.wallTop + 84)} ${f1(w - 16)} ${f1(p.wallTop + 58)}" fill="none" stroke="#9F1239" stroke-width="1.6"/>${Array.from({ length: 9 }, (_, i) => { const t = (i + 0.5) / 9; const x = 16 + (w - 32) * t; const y = p.wallTop + 58 + 26 * Math.sin(Math.PI * t); return `<polygon points="${f1(x - 7)},${f1(y)} ${f1(x + 7)},${f1(y)} ${f1(x)},${f1(y + 15)}" fill="${['#FDE047', '#38BDF8', '#34D399', '#C4B5FD'][i % 4]}"/>`; }).join('')}</g>`);
  sideWindows(p, 68, 66, p.base - 126, { arch: true });
  door(p, p.doorX, { color: '#E11D48', frame: '#FFFFFF', canopy: '#FB7185', steps: 2 });
  doorPlate(p, p.doorX, 'SOON', '即将开放', '#FFFDF7', '#9F1239');
};

const bank: ThemePainter = (p) => {
  const w = p.frontW;
  const dx = p.doorX;
  // 石基台阶
  add(p, `<g class="twf-steps">${[3, 2, 1].map((i) => `<rect x="${f1(w / 2 - 190 - i * 8)}" y="${f1(p.base - 2 + (3 - i) * 5)}" width="${f1(380 + i * 16)}" height="5.4" rx="2" fill="${i % 2 ? '#F1E6D2' : STEP}" stroke="rgba(70,70,90,0.3)" stroke-width="1"/>`).join('')}</g>`);
  sideWall(p, '#C9D6E6', 92);
  frontWall(p, '#e2edf6', '#acbdd5', 0, w, 'brick');
  for (const cx of [96, w - 96]) windowAt(p, cx - 23, p.base - 151, 46, 114, { arch: true });
  // 柱廊：四根石柱 + 柱头
  const colTop = p.wallTop + 14;
  const colXs = [56, 136, w - 136, w - 56];
  for (const cx of colXs) {
    add(p, `<g class="twf-column"><rect x="${f1(cx - 13)}" y="${f1(p.base - 14)}" width="26" height="12" rx="2" fill="#C7D2E0"/><rect x="${f1(cx - 10)}" y="${f1(colTop + 14)}" width="20" height="${f1(p.base - colTop - 28)}" fill="#FFFFFF" stroke="#93A5BC" stroke-width="1.8"/><path d="M${f1(cx - 4)} ${f1(colTop + 20)}V${f1(p.base - 20)}" stroke="#D6DFEA" stroke-width="3"/><rect x="${f1(cx - 15)}" y="${f1(colTop)}" width="30" height="14" rx="3" fill="#FFFFFF" stroke="#93A5BC" stroke-width="1.8"/></g>`);
  }
  // 檐部 + 三角山花 + 星徽
  add(p, `<g class="twf-entablature twf-sign" data-sign="${p.b.id}"><rect x="30" y="${f1(colTop - 34)}" width="${f1(w - 60)}" height="36" rx="3" fill="#FFFFFF" stroke="#93A5BC" stroke-width="2"/><rect x="34" y="${f1(colTop - 2)}" width="${f1(w - 68)}" height="6" fill="#FDE047"/>
    <polygon points="34,${f1(colTop - 36)} ${f1(w - 34)},${f1(colTop - 36)} ${f1(w / 2)},4" fill="#3B82F6" stroke="#1E3A8A" stroke-width="2.6" stroke-linejoin="round"/>
    <polygon points="62,${f1(colTop - 46)} ${f1(w - 62)},${f1(colTop - 46)} ${f1(w / 2)},22" fill="#60A5FA" opacity="0.55"/>
    <path class="tw-snow-roof" d="M38 ${f1(colTop - 36)}L${f1(w / 2)} 6L${f1(w - 38)} ${f1(colTop - 36)}" fill="none" stroke="#FFFFFF" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
    <g transform="translate(${w / 2} ${colTop - 66})"><circle r="19" fill="#fffbdd" stroke="#e5ac57" stroke-width="3"/>
      <path d="M-6-8L0 0L9-4" stroke="#4d4b7b" stroke-linecap="round" stroke-width="2.6" fill="none"/>
      <circle r="2.2" fill="#f5885d"/></g>${STAR(84, colTop - 52, 7, '#FEF08A')}${STAR(w - 84, colTop - 52, 7, '#FEF08A')}
    <text x="${f1(w / 2)}" y="${f1(colTop - 9)}" text-anchor="middle" font-size="17" font-weight="900" fill="#1E3A8A" letter-spacing="1" font-family="var(--font-cute)" data-artwork-text="true">${p.b.signEn}</text>
  </g>`);
  door(p, dx, { color: '#4285c4', frame: '#fffefa', canopy: '#2b558f', steps: 2 });
  add(p, `<g transform="translate(${dx} ${p.wallTop + 23})">
    <path d="M-49 0h98l-6 13h-86Z" fill="#1d477d" stroke="#d9ab66" stroke-width="1.5"/>
    <text y="10.2" text-anchor="middle" font-size="10.5" font-weight="900" fill="#fff4c8" font-family="var(--font-cute)" data-artwork-text="true">${p.b.signZh}</text></g>`);
};

const library: ThemePainter = (p) => {
  const w = p.frontW;
  hipRoof(p, '#A78BFA', '#D8B4FE');
  sideWall(p, '#E3CDB4', p.wallTop + 20);
  frontWall(p, '#f2d8bc', '#e4af91', 0, w, 'brick');
  cornice(p, '#FFFFFF', 8);
  add(p, `<g class="twf-feature"><circle cx="${f1(w / 2)}" cy="${f1(p.wallTop - 46)}" r="19" fill="#FFFFFF" stroke="#7C3AED" stroke-width="2.4"/><path d="M${f1(w / 2)} ${f1(p.wallTop - 46)}V${f1(p.wallTop - 59)}M${f1(w / 2)} ${f1(p.wallTop - 46)}L${f1(w / 2 + 9)} ${f1(p.wallTop - 42)}" stroke="#7C3AED" stroke-width="2.4" stroke-linecap="round"/></g>`);
  signboard(p, w / 2, p.wallTop + 5, w - 70, p.b.signEn, p.b.signZh, '#5b4589', '#fff3d2');
  shopWindowsBesideDoor(p, p.base - 124, 112, 91, 'book', '#f4ceb0');
  add(p, `<g transform="translate(${p.doorX} ${p.wallTop - 20}) scale(.72)" data-street-art="book">
    <path d="M-52-1Q-21-11 0 2Q21-11 52-1L54 10Q21 2 0 16Q-21 2-54 10Z" fill="#fffbe8" stroke="#795697" stroke-width="2.4" stroke-linejoin="round"/>
    <path d="M-45 5Q-17-2 0 10Q17-2 45 5M0 1V14" fill="none" stroke="#d7a468" stroke-width="1.6"/></g>`);
  door(p, p.doorX, { color: '#8B5CF6', frame: '#FFFFFF', steps: 2 });
  doorPlate(p, p.doorX, 'SOON', '即将开放', '#FFFDF7', '#5B21B6');
};

const jewel: ThemePainter = (p) => {
  hipRoof(p, '#E879F9', '#F5D0FE');
  sideWall(p, '#F1C7EA', p.wallTop + 20);
  frontWall(p, '#FDF2F8', '#EBD0E2');
  cornice(p, '#FFFFFF', 8);
  const y = p.wallTop + 62;
  add(p, `<g transform="translate(${p.doorX} ${p.wallTop - 43})" ${joint}>
    <path d="M-29-5l13-14h32L29-5L0 23Z" fill="#ade6fd" stroke="#fffacd" stroke-width="4"/>
    <path d="M-29-5H29M-16-19L0 23L16-19M-10-5L0-19L10-5" stroke="#8680c9" stroke-width="2" fill="none"/>
    ${STAR(26, -11, 10, '#fff7c8')}${STAR(-31, 7, 6, '#fffcdc')}</g>`);
  signboard(p, p.frontW / 2, p.wallTop + 4, p.frontW - 70, p.b.signEn, p.b.signZh, '#853582', '#fff4df', 'oval');
  shopWindowsBesideDoor(p, y, 114, 102, 'gem', '#FBCFE8');
  door(p, p.doorX, { color: '#C026D3', frame: '#FFFFFF', glass: true });
  doorPlate(p, p.doorX, 'SOON', '即将开放', '#FFFDF7', '#86198F');
};

const trail: ThemePainter = (p) => {
  const w = p.frontW;
  gableRoof(p, '#FCD34D', '#FDE68A', 18);
  sideWall(p, '#D9C3A6', p.wallTop + 26);
  frontWall(p, '#fff0ce', '#cda779', 0, w, 'boards');
  cornice(p, '#FFFFFF', 8);
  add(p, `<g class="twf-feature"><path d="M${f1(w / 2)} 10V${f1(p.wallTop - 70)}" stroke="#92400E" stroke-width="3"/><polygon points="${f1(w / 2)},10 ${f1(w / 2 + 34)},20 ${f1(w / 2)},30" fill="#F472B6"/></g>`);
  signboard(p, w / 2, p.wallTop + 1, w - 70, p.b.signEn, p.b.signZh, '#934830', '#fff6ce', 'ribbon');
  sideWindows(p, 66, 62, p.base - 126, { shutters: '#D97706', box: '#F472B6' });
  add(p, `<g transform="translate(${w / 2} ${p.wallTop - 33})" data-street-art="compass">
    <circle r="20" fill="#fff8dc" stroke="#a55d35" stroke-width="2.6"/><path d="M8-16L5 4L-8 16L-4-3Z" fill="#428da1"/>
    <path d="M8-16L5 4L-4-3Z" fill="#ef6f63"/><circle r="2.6" fill="#553e63"/></g>`);
  door(p, p.doorX, { color: '#D97706', frame: '#FFFFFF', canopy: '#D97706', steps: 2 });
  doorPlate(p, p.doorX, 'SOON', '即将开放', '#FFFDF7', '#92400E');
};

// ───────────────────── 48 号 §3.1 公交公司主题 ─────────────────────

/** 售票橱窗里的陈列：TICKETS 小牌、两张车票和柜台台面（窗棂画在它上面） */
function ticketDisplay(x: number, y: number, w: number, h: number): string {
  return `<g class="twf-display" pointer-events="none">
    <rect x="${f1(x + 8)}" y="${f1(y + 10)}" width="${f1(w - 16)}" height="16" rx="4" fill="#FDE047" stroke="#B45309" stroke-width="1.2"/>
    <text x="${f1(x + w / 2)}" y="${f1(y + 21.5)}" text-anchor="middle" font-size="8.6" font-weight="900" fill="#7C2D12" font-family="var(--font-cute)" data-artwork-text="true">TICKETS</text>
    <rect x="${f1(x + 11)}" y="${f1(y + 34)}" width="17" height="26" rx="3" fill="#F9A8D4" stroke="#FFFFFF" stroke-width="1.4" transform="rotate(-8 ${f1(x + 19)} ${f1(y + 47)})"/>
    <rect x="${f1(x + 39)}" y="${f1(y + 36)}" width="17" height="26" rx="3" fill="#8BBDE6" stroke="#FFFFFF" stroke-width="1.4" transform="rotate(6 ${f1(x + 47)} ${f1(y + 49)})"/>
    <rect x="${f1(x + 8)}" y="${f1(y + h - 16)}" width="${f1(w - 16)}" height="5" rx="2" fill="#B45309"/>
  </g>`;
}

/** 入口灯：门楣上方的一盏壁灯（y = 门楣顶边）。白天是灯具本身；夜里的光晕在灯光层（busArt.ts 的 busCompanyLightMarkup） */
function entranceLamp(x: number, y: number): string {
  return `<g class="twf-entrance-lamp"><path d="M${f1(x)} ${f1(y)}v-8" stroke="#64748B" stroke-width="2.4" stroke-linecap="round"/><rect x="${f1(x - 5)}" y="${f1(y - 11)}" width="10" height="4" rx="1.5" fill="#475569"/><circle cx="${f1(x)}" cy="${f1(y - 17)}" r="7.4" fill="#FFE9A8" stroke="#B45309" stroke-width="1.6"/><circle cx="${f1(x - 2)}" cy="${f1(y - 19)}" r="2.4" fill="#FFFFFF"/></g>`;
}

/**
 * 公交公司：天蓝 / 奶油 / 黄色门窗的公共建筑，720×340、墙高 236，不大于超市。
 * 平屋顶蓝色女儿墙 + 楼名招牌，屋顶左侧是公交图形招牌；主门是双门玻璃门，员工 / 服务门在正面墙东端，两扇都是真实外门；
 * 主门西侧是公交橱窗（摆着两条线路的公交车模型），主门与员工门之间是售票橱窗；两扇门上方各有一盏入口灯。
 */
const transit: ThemePainter = (p) => {
  const dx = p.doorX;
  const staff = p.exitX;
  const bandY = flatRoof(p, '#60A5FA', '#1D4ED8');
  sideWall(p, '#DCEBFA', p.wallTop - 30);
  frontWall(p, '#FFF9EA', '#BAE6FD', 0, p.frontW, 'boards');
  add(p, `<path d="M11 ${p.wallTop + 16}H${p.frontW - 10}" stroke="#6298cb" stroke-width="4"/>
    <path d="M11 ${p.wallTop + 22}H${p.frontW - 10}" stroke="#ffbf5a" stroke-width="3"/>`);
  signboard(p, dx, bandY - 2, 320, p.b.signEn, p.b.signZh, '#FFFFFF', '#1E3A8A');
  // 屋顶左侧的公交图形招牌：一辆黄色小巴
  const bx = 56;
  const by = bandY - 52;
  add(p, `<g class="twf-feature" data-bus-pictogram="true">
    <rect x="${bx}" y="${by}" width="84" height="40" rx="12" fill="#FDE047" stroke="#B45309" stroke-width="2.4"/>
    ${[8, 31, 54].map((ox) => `<rect x="${bx + ox}" y="${by + 8}" width="22" height="15" rx="3.5" fill="#BAE6FD" stroke="#0284C7" stroke-width="1.2"/>`).join('')}
    <rect x="${bx + 4}" y="${by + 27}" width="76" height="5" rx="2" fill="#F59E0B"/>
    <circle cx="${bx + 20}" cy="${by + 40}" r="7.5" fill="#334155" stroke="#FFFFFF" stroke-width="2"/><circle cx="${bx + 64}" cy="${by + 40}" r="7.5" fill="#334155" stroke="#FFFFFF" stroke-width="2"/>
    <circle cx="${bx + 76}" cy="${by + 33}" r="2.6" fill="#FEF08A"/>
  </g>`);
  // 主门西侧：公交橱窗
  const winY = p.wallTop + 64;
  shopWindow(p, 34, winY, 188, 128, 'bus', '#FEF3C7');
  awning(p, 30, winY - 10, 196, '#60A5FA', '#FFFFFF', 26);
  // 主门与员工门之间：售票橱窗
  const tx = dx + p.b.door.width / 2 + 37;
  const ty = p.base - 124;
  windowAt(p, tx, ty, 68, 88, { shutters: '#FDE047', display: ticketDisplay(tx, ty, 68, 88) });
  door(p, dx, { color: '#FDE047', frame: '#FFFFFF', header: { en: 'ENTRANCE', fill: '#1D4ED8', text: '#FEF08A' }, steps: 2 });
  door(p, staff, { color: '#FBBF24', frame: '#FFFFFF', header: { en: 'STAFF', fill: '#1D4ED8', text: '#FFFFFF' }, steps: 2 }, p.b.exitDoor);
  add(p, entranceLamp(dx, p.base - p.b.door.height - 26));
  add(p, entranceLamp(staff, p.base - (p.b.exitDoor?.height ?? p.b.door.height) - 26));
};

// ───────────────────── 43 号住宅主题：独栋 / 双户 / 公寓 ─────────────────────

/** 数据缺配色时的兜底（暖米白 + 深蓝屋顶） */
const HOUSE_FALLBACK: HouseLook = { wall: '#FFF7E8', trim: '#EAD9C0', side: '#F0E0C6', roof: '#1E3A8A', ridge: '#3B5BDB', door: '#B45309', frame: '#FFFFFF' };

/** 住宅墙边的装饰：玫瑰花丛、门边花架、廊下木长椅。它们是立面上的美术，不是可交互景物 */
function houseGarden(p: Painter, look: HouseLook): void {
  const w = p.frontW;
  if (look.roses) {
    for (const rx of [34, w - 34]) {
      add(p, `<g class="twf-garden"><ellipse cx="${f1(rx)}" cy="${f1(p.base - 2)}" rx="20" ry="7" fill="#4ADE80" opacity="0.9"/><ellipse cx="${f1(rx - 8)}" cy="${f1(p.base - 9)}" rx="11" ry="8" fill="#34D399"/><ellipse cx="${f1(rx + 8)}" cy="${f1(p.base - 9)}" rx="11" ry="8" fill="#4ADE80"/>${[[-10, -12], [2, -16], [12, -10], [-3, -6]].map(([dx, dy], i) => petal(rx + dx, p.base + dy, 3.6, i % 2 ? '#F472B6' : '#FBCFE8', '#FDE047')).join('')}</g>`);
    }
  }
  if (look.trellis) {
    // 门框左侧那条窄墙：一格爬藤花架
    const tx = p.doorX - 53;
    add(p, `<g class="twf-trellis"><path d="M${f1(tx)} ${f1(p.base)}V${f1(p.base - 104)}M${f1(tx + 11)} ${f1(p.base)}V${f1(p.base - 104)}M${f1(tx)} ${f1(p.base - 104)}H${f1(tx + 11)}M${f1(tx - 2)} ${f1(p.base - 78)}H${f1(tx + 13)}M${f1(tx - 2)} ${f1(p.base - 52)}H${f1(tx + 13)}M${f1(tx - 2)} ${f1(p.base - 26)}H${f1(tx + 13)}" stroke="#B9805A" stroke-width="2.2" stroke-linecap="round" fill="none"/><path d="M${f1(tx + 5)} ${f1(p.base - 2)}C${f1(tx + 14)} ${f1(p.base - 30)},${f1(tx - 4)} ${f1(p.base - 58)},${f1(tx + 6)} ${f1(p.base - 100)}" stroke="#4ADE80" stroke-width="2" fill="none"/>${[[6, -22], [0, -40], [13, -56], [3, -74], [10, -92]].map(([dx, dy], i) => petal(tx + dx, p.base + dy, 3.4, i % 2 ? '#F9A8D4' : '#FFFFFF', '#FDE047')).join('')}</g>`);
  }
  if (look.porchBench) {
    add(p, `<g class="twf-porch-bench"><rect x="26" y="${f1(p.base - 15)}" width="60" height="6" rx="2" fill="#D97706" stroke="#92400E" stroke-width="1.2"/><rect x="26" y="${f1(p.base - 24)}" width="60" height="6" rx="2" fill="#F59E0B" stroke="#92400E" stroke-width="1.2"/><path d="M30 ${f1(p.base - 9)}V${f1(p.base)}M82 ${f1(p.base - 9)}V${f1(p.base)}M30 ${f1(p.base - 22)}V${f1(p.base - 9)}M82 ${f1(p.base - 22)}V${f1(p.base - 9)}" stroke="#64748B" stroke-width="2.6" stroke-linecap="round"/></g>`);
  }
}

/** 独栋住宅：坡屋顶、门两侧各一扇窗、门楣上是户名牌 */
const house: ThemePainter = (p) => {
  const look = p.b.homes?.[0]?.look ?? HOUSE_FALLBACK;
  const crown = look.roses ? .13 : look.pots || look.kitchen ? .68 : look.veg || look.porchBench ? .54 : .31;
  pitchedRoof(p, look.roof, look.ridge, 12, crown, Boolean(look.chimney || look.kitchen));
  sideWall(p, look.side, p.wallTop + 26);
  frontWall(p, look.wall, look.trim, 0, p.frontW, look.roses ? 'plaster' : look.kitchen || look.porchBench ? 'brick' : 'boards');
  cornice(p, look.frame, 8);
  const attic = look.roses ? 'heart' : look.veg || look.porchBench ? 'louver' : 'round';
  const centres = look.veg || look.pots ? [p.frontW * .32, p.frontW * .68] : [p.frontW * .5];
  for (const x of centres) add(p, dormer(x, p.wallTop - 32, centres.length > 1 ? .8 : 1, look.roof, attic));
  if (look.roses || look.porchBench || look.chimney) porchBrackets(p, look.trim);
  p.unit = p.b.homes?.[0]?.unitId;
  sideWindows(p, 62, 58, p.base - 116, {
    shutters: look.shutters, box: look.box, arch: look.arch, pots: look.pots, veg: look.veg, curtain: look.kitchen ? '#FFF1D6' : undefined,
  });
  door(p, p.doorX, { color: look.door, frame: look.frame, steps: 2, canopy: look.pots || look.veg || look.kitchen ? look.roof : undefined });
  houseGarden(p, look);
  // 住宅不是门店：门楣上的牌子只写住户
  signboard(p, p.doorX, p.wallTop, 164, p.b.signEn, p.b.signZh, chalk, mortar, look.arch ? 'oval' : 'porcelain');
};

/** 双户住宅：一个屋顶下左右两户各配色、各一门、各一块户名牌；两户只是相邻，不暗示家庭关系 */
const duplex: ThemePainter = (p) => {
  const homes = p.b.homes ?? [];
  const looks: readonly HouseLook[] = [homes[0]?.look ?? HOUSE_FALLBACK, homes[1]?.look ?? HOUSE_FALLBACK];
  const half = p.frontW / 2;
  pitchedRoof(p, looks[0].roof, looks[1].ridge, 12, .69);
  sideWall(p, looks[1].side, p.wallTop + 26);
  frontWall(p, looks[0].wall, looks[0].trim, 0, half, 'boards');
  frontWall(p, looks[1].wall, looks[1].trim, half, p.frontW, 'boards');
  cornice(p, looks[0].frame, 8);
  looks.forEach((look, i) => {
    const home = homes[i];
    const dx = p.homeDoors[i];
    p.unit = home?.unitId;
    add(p, dormer(dx, p.wallTop - 32, 1.05, look.door, look.shutters ? 'round' : 'heart'));
    // 每户半边只有 220 宽：门两侧各开一扇小窗
    windowAt(p, half * i + 18, p.base - 112, 36, 52, { shutters: look.shutters, box: look.box, arch: look.arch });
    windowAt(p, half * (i + 1) - 54, p.base - 112, 36, 52, { shutters: look.shutters, box: look.box, arch: look.arch });
    door(p, dx, { color: look.door, frame: look.frame, steps: 2 }, p.b.doors[i]?.spec);
    signboard(p, dx, p.wallTop + 6, 132, home?.residentEn ?? p.b.signEn, home?.residentZh ?? p.b.signZh, look.frame, mortar, 'ribbon');
  });
};

/**
 * 公寓：两层暖砖墙、浅蓝四坡屋顶；一层是公共入口与两扇门厅圆拱窗，入口东侧墙上是每户的单元门牌（townProps 的 doorplate），
 * 二层单元窗各带单元号。所有住户共用这一扇门，没有室内层和电梯。
 */
const apartment: ThemePainter = (p) => {
  const homes = p.b.homes ?? [];
  const look = homes[0]?.look ?? HOUSE_FALLBACK;
  const w = p.frontW;
  // 浅蓝四坡屋顶铺满屋顶区（不留空白），楼名挂在屋面上
  hipRoof(p, look.roof, look.ridge);
  sideWall(p, look.side, p.wallTop + 26);
  frontWall(p, look.wall, look.trim, 0, w, 'brick');
  cornice(p, look.frame, 8);
  add(p, `<path d="M0 ${f1(p.base - 174)}H${f1(w)}" stroke="${look.trim}" stroke-width="4"/>`);
  p.unit = undefined;
  windowAt(p, 20, p.base - 118, 82, 72, { arch: true });
  windowAt(p, 116, p.base - 118, 82, 72, { arch: true });
  door(p, p.doorX, { color: look.door, frame: look.frame, steps: 2, canopy: look.roof });
  homes.forEach((h, i) => {
    p.unit = h.unitId;
    const cx = w * (i + .5) / homes.length;
    const pitch = w / homes.length;
    const width = Math.min(44, pitch - 12);
    windowAt(p, cx - width / 2, p.base - 240, width, 54, { arch: true, motif: h.look.windowMotif });
    add(p, `<g transform="translate(${f1(cx)} ${p.base - 185})">${balcony(pitch - 3, i)}</g>`);
    add(p, `<g class="twf-unit"><rect x="${f1(cx - 15)}" y="${f1(p.base - 257)}" width="30" height="13" rx="3" fill="${look.frame}" stroke="${look.roof}" stroke-width="1.2"/><text x="${f1(cx)}" y="${f1(p.base - 247)}" text-anchor="middle" font-size="8.4" font-weight="900" fill="${look.roof}" font-family="var(--font-cute)" data-artwork-text="true">${h.unitNo ?? ''}</text></g>`);
  });
  // 楼名挂在屋面上（墙面上留给单元窗与门牌）
  for (const x of [88, w - 88]) add(p, dormer(x, p.wallTop - 30, .85, '#467eab', 'round'));
  signboard(p, w / 2, p.wallTop - 46, 300, p.b.signEn, p.b.signZh, look.frame, '#275982');
};

/** 四坡屋顶 */
function hipRoof(p: Painter, roof: string, ridge: string): void {
  pitchedRoof(p, roof, ridge, 13, .68);
}

const THEMES: Readonly<Record<FacadeTheme, ThemePainter>> = {
  cottage, theatre, barber, schoolhouse, market, bakery, boutique, giftshop, greenhouse, gate, hall, bank, library, jewel, trail,
  house, duplex, apartment, transit,
};

export interface FacadeArt {
  /** 立面内部标记：原点在包围盒左上角 (b.x, b.top) */
  readonly markup: string;
  /** 窗户（世界坐标），供夜间的窗灯层使用 */
  readonly windows: readonly WindowSpec[];
  readonly light: BuildingLightKind;
}

/**
 * 渲染一栋建筑的临街立面。translation = (b.x, b.top)。
 * 招牌上的营业提示文字（Open / Closed）由场景按营业表写入 [data-sign-state]，这里不计时。
 */
export function renderTownFacadeSVG(b: TownBuildingDef): FacadeArt {
  const p = painter(b);
  materials(p);
  groundShadow(p);
  THEMES[b.theme](p);
  return {
    markup: p.parts.join(''),
    windows: p.windows.map((wnd) => ({ ...wnd, x: b.x + wnd.x, y: b.top + wnd.y })),
    light: buildingLightKind(b),
  };
}

const facadeCache = new Map<string, FacadeArt>();

/** 进程内缓存：立面是纯静态美术，同一栋建筑只渲染一次 */
export function townFacadeArt(b: TownBuildingDef): FacadeArt {
  let art = facadeCache.get(b.id);
  if (!art) {
    art = renderTownFacadeSVG(b);
    facadeCache.set(b.id, art);
  }
  return art;
}
