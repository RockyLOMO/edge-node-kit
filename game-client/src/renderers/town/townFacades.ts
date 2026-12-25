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
import type { DoorSpec, FacadeTheme, HouseLook, TownBuildingDef } from '../../core/scene/town/townLayout';
import type { ShopId } from '../../../../shared/clock/worldSchedule';

export interface WindowSpec {
  /** 相对建筑立面包围盒左上角 */
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** 这扇窗属于哪一户（住宅单元 ID）；非住宅建筑没有 */
  readonly group?: string;
}

export type BuildingLightKind = 'residential' | 'commercial' | ShopLightKind | 'unlit';
export type ShopLightKind = ShopId;

const SKY = '#DCEFFB';
const SKY_DEEP = '#BFE0F7';
const FRAME = '#FFFFFF';
const GLASS_FRAME = '#9CC7E6';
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

/** 近地阴影：整栋建筑落地 */
function groundShadow(p: Painter): void {
  add(p, `<ellipse cx="${f1(p.b.width / 2)}" cy="${f1(p.base + 7)}" rx="${f1(p.b.width / 2 + 10)}" ry="11" fill="rgba(96,72,60,0.17)"/>`);
}

/** 右侧可见的侧墙：让建筑有进深，不是一张贴纸 */
function sideWall(p: Painter, color: string, top: number): void {
  const x = p.frontW;
  const d = p.b.depth;
  add(p, `<g class="twf-side">
    <polygon points="${f1(x)},${f1(top)} ${f1(x + d)},${f1(top + 12)} ${f1(x + d)},${f1(p.base)} ${f1(x)},${f1(p.base)}" fill="${color}"/>
    <rect x="${f1(x)}" y="${f1(p.base - 12)}" width="${d}" height="12" fill="rgba(70,52,44,0.16)"/>
    <rect x="${f1(x + d * 0.32)}" y="${f1(top + 40)}" width="${f1(d * 0.36)}" height="30" rx="3" fill="rgba(50,70,100,0.30)"/>
    <rect x="${f1(x + d * 0.32)}" y="${f1(top + 96)}" width="${f1(d * 0.36)}" height="30" rx="3" fill="rgba(50,70,100,0.30)"/>
  </g>`);
}

/** 正面墙体：上半部受光、边角略暗，下面是石基；x0..x1 是这段墙的范围（双户左右两半各画一次） */
function frontWall(p: Painter, wall: string, trim: string, x0 = 0, x1 = p.frontW): void {
  const w = x1 - x0;
  const h = p.b.wallHeight;
  add(p, `<g class="twf-wall">
    <rect x="${f1(x0)}" y="${f1(p.wallTop)}" width="${f1(w)}" height="${f1(h)}" fill="${wall}"/>
    <rect x="${f1(x0)}" y="${f1(p.wallTop)}" width="${f1(w)}" height="${f1(h * 0.42)}" fill="#FFFFFF" opacity="0.2"/>
    ${x0 === 0 ? `<rect x="0" y="${f1(p.wallTop)}" width="14" height="${f1(h)}" fill="#FFFFFF" opacity="0.14"/>` : ''}
    ${x1 === p.frontW ? `<rect x="${f1(x1 - 14)}" y="${f1(p.wallTop)}" width="14" height="${f1(h)}" fill="rgba(90,70,80,0.07)"/>` : ''}
    <rect x="${f1(x0)}" y="${f1(p.base - 14)}" width="${f1(w)}" height="14" fill="${trim}"/>
    <path d="M${f1(x0)} ${f1(p.base - 14)}H${f1(x1)}" stroke="rgba(90,70,60,0.28)" stroke-width="1.6"/>
  </g>`);
}

/** 檐口 / 门楣横梁：招牌固定在它上面 */
function cornice(p: Painter, color: string, thick = 10): number {
  const y = p.wallTop - thick + 2;
  add(p, `<g class="twf-cornice">
    <rect x="-10" y="${f1(y)}" width="${f1(p.frontW + 20)}" height="${thick}" rx="3" fill="${color}" stroke="rgba(90,70,60,0.32)" stroke-width="1.6"/>
    <rect x="-10" y="${f1(y + thick)}" width="${f1(p.frontW + 20)}" height="4" fill="rgba(90,70,60,0.14)"/>
  </g>`);
  return y;
}

interface DoorOpts {
  readonly color: string;
  readonly frame: string;
  /** 强制玻璃门扇（未填时取建筑门的 glass） */
  readonly glass?: boolean;
  readonly header?: { en: string; fill: string; text: string };
  readonly canopy?: string;
  readonly steps?: number;
}

/** 门：门框、门扇、把手、门楣小窗和台阶。门槛贴地，人物全身能走进去；spec 省略时取建筑主门 */
function door(p: Painter, dx: number, opts: DoorOpts, spec?: DoorSpec): void {
  const d = spec ?? p.b.door;
  const w = d.width;
  const h = d.height;
  const x0 = dx - w / 2 - 6;
  const y0 = p.base - h - 6;
  const glass = opts.glass ?? Boolean(d.glass);
  const leaf = (lx: number, lw: number, handleOnRight: boolean): string => {
    const inner = glass
      ? `<rect x="${f1(lx + 3)}" y="${f1(y0 + 10)}" width="${f1(lw - 6)}" height="${f1(h - 18)}" fill="${SKY}" stroke="${GLASS_FRAME}" stroke-width="1.6"/>
         <path d="M${f1(lx + 8)} ${f1(y0 + 20)}L${f1(lx + lw * 0.42)} ${f1(y0 + h * 0.6)}" stroke="#FFFFFF" stroke-width="4" opacity="0.55"/>`
      : `<rect x="${f1(lx + 5)}" y="${f1(y0 + 10)}" width="${f1(lw - 10)}" height="${f1(h * 0.4)}" rx="3" fill="#FFFFFF" opacity="0.26" stroke="rgba(60,40,40,0.28)" stroke-width="1.4"/>
         <rect x="${f1(lx + 5)}" y="${f1(y0 + 18 + h * 0.42)}" width="${f1(lw - 10)}" height="${f1(h * 0.44)}" rx="3" fill="#FFFFFF" opacity="0.18" stroke="rgba(60,40,40,0.28)" stroke-width="1.4"/>`;
    const handleX = handleOnRight ? lx + lw - 7 : lx + 7;
    return `<rect x="${f1(lx)}" y="${f1(y0 + 6)}" width="${f1(lw)}" height="${f1(h)}" fill="${opts.color}" stroke="rgba(60,40,40,0.4)" stroke-width="1.6"/>
      ${inner}<circle cx="${f1(handleX)}" cy="${f1(y0 + h * 0.56)}" r="2.6" fill="#FDE047" stroke="#B45309" stroke-width="1"/>`;
  };
  const leaves = d.double
    ? `${leaf(dx - w / 2, w / 2 - 1, false)}${leaf(dx + 1, w / 2 - 1, true)}`
    : `${leaf(dx - w / 2, w, true)}
       <rect x="${f1(dx - w / 2 + 6)}" y="${f1(y0 + 12)}" width="${f1(w - 12)}" height="15" rx="2" fill="${SKY}" stroke="${GLASS_FRAME}" stroke-width="1.4"/>`;
  const steps = opts.steps ?? 2;
  const header = opts.header
    ? `<g class="twf-door-header"><rect x="${f1(dx - w / 2 - 6)}" y="${f1(y0 - 18)}" width="${f1(w + 12)}" height="18" rx="4" fill="${opts.header.fill}" stroke="rgba(40,60,60,0.35)" stroke-width="1.4"/>
        <text x="${f1(dx)}" y="${f1(y0 - 5)}" text-anchor="middle" font-size="10.5" font-weight="900" fill="${opts.header.text}" font-family="var(--font-cute)" data-artwork-text="true">${opts.header.en}</text></g>`
    : '';
  add(p, `<g class="twf-door" data-door-x="${f1(dx)}">
    ${opts.canopy ? `<rect x="${f1(dx - w / 2 - 12)}" y="${f1(y0 - 9)}" width="${f1(w + 24)}" height="10" rx="4" fill="${opts.canopy}" stroke="rgba(60,40,60,0.38)" stroke-width="1.6"/><rect x="${f1(dx - w / 2 - 8)}" y="${f1(y0 + 1)}" width="${f1(w + 16)}" height="3" fill="rgba(60,40,60,0.18)"/>` : ''}
    <rect x="${f1(x0)}" y="${f1(y0)}" width="${f1(w + 12)}" height="${f1(h + 8)}" rx="3" fill="${opts.frame}" stroke="rgba(60,40,40,0.38)" stroke-width="1.8"/>
    ${leaves}${header}
    ${Array.from({ length: steps }, (_, i) => `<rect x="${f1(dx - w / 2 - 12 - (steps - 1 - i) * 6)}" y="${f1(p.base - 1 + i * 3.2)}" width="${f1(w + 24 + (steps - 1 - i) * 12)}" height="3.6" rx="1.6" fill="${i % 2 ? '#F1E6D2' : STEP}" stroke="rgba(90,70,60,0.3)" stroke-width="1"/>`).join('')}
  </g>`);
}

interface WindowOpts {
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

/** 窗：窗框、玻璃、窗台、十字窗棂，可带百叶、花箱、花盆、蔬果、厨房窗帘或橱窗陈列 */
function windowAt(p: Painter, x: number, y: number, w: number, h: number, opts: WindowOpts = {}): void {
  const arch = opts.arch ? `<path d="M${f1(x)} ${f1(y + w / 2)}A${f1(w / 2)} ${f1(w / 2)} 0 0 1 ${f1(x + w)} ${f1(y + w / 2)}Z" fill="${FRAME}" stroke="rgba(60,70,90,0.4)" stroke-width="1.6"/>` : '';
  const kitchen = opts.curtain
    ? `<rect x="${f1(x + 4)}" y="${f1(y + 4)}" width="${f1(w - 8)}" height="${f1(h - 8)}" fill="#FEF3C7"/>
       <path d="M${f1(x + w / 2)} ${f1(y + 4)}v10" stroke="#B45309" stroke-width="1.4"/><path d="M${f1(x + w / 2 - 6)} ${f1(y + 14)}h12l-2 6h-8Z" fill="#FBBF24" stroke="#B45309" stroke-width="1"/>`
    : '';
  add(p, `<g class="twf-window">
    ${arch}
    <rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" fill="${FRAME}" stroke="rgba(60,70,90,0.42)" stroke-width="1.8"/>
    <rect x="${f1(x + 4)}" y="${f1(y + 4)}" width="${f1(w - 8)}" height="${f1(h - 8)}" fill="${SKY}"/>${kitchen}
    ${opts.display ?? `<path d="M${f1(x + 10)} ${f1(y + 12)}L${f1(x + w * 0.5)} ${f1(y + h * 0.62)}" stroke="#FFFFFF" stroke-width="5" opacity="0.6"/>`}
    ${opts.curtain ? `<path d="M${f1(x + 4)} ${f1(y + 4)}q${f1(w * 0.28)} ${f1(h * 0.34)} 0 ${f1(h - 12)}Z" fill="${opts.curtain}"/><path d="M${f1(x + w - 4)} ${f1(y + 4)}q${f1(-w * 0.28)} ${f1(h * 0.34)} 0 ${f1(h - 12)}Z" fill="${opts.curtain}"/>` : ''}
    <path d="M${f1(x + w / 2)} ${f1(y + 3)}V${f1(y + h - 3)}M${f1(x + 3)} ${f1(y + h / 2)}H${f1(x + w - 3)}" stroke="${FRAME}" stroke-width="2.6"/>
    <rect x="${f1(x - 5)}" y="${f1(y + h)}" width="${f1(w + 10)}" height="5" rx="1.6" fill="${FRAME}" stroke="rgba(60,70,90,0.38)" stroke-width="1.4"/>
    ${opts.shutters ? `<rect x="${f1(x - 11)}" y="${f1(y - 1)}" width="9" height="${f1(h + 2)}" rx="2" fill="${opts.shutters}" stroke="rgba(50,60,80,0.35)" stroke-width="1.2"/><rect x="${f1(x + w + 2)}" y="${f1(y - 1)}" width="9" height="${f1(h + 2)}" rx="2" fill="${opts.shutters}" stroke="rgba(50,60,80,0.35)" stroke-width="1.2"/>` : ''}
    ${opts.box ? `<g class="twf-window-box"><rect x="${f1(x - 4)}" y="${f1(y + h + 6)}" width="${f1(w + 8)}" height="12" rx="2.5" fill="#C98A5B" stroke="#8B5A2B" stroke-width="1.4"/>${Array.from({ length: Math.max(3, Math.floor(w / 14)) }, (_, i) => `<circle cx="${f1(x + 3 + i * 14)}" cy="${f1(y + h + 4)}" r="4.2" fill="${i % 2 ? opts.box : '#FDE047'}"/>`).join('')}</g>` : ''}
    ${opts.veg ? `<g class="twf-window-box">${vegBox(x - 4, y + h + 6, w + 8)}</g>` : ''}
    ${opts.pots ? `<g class="twf-window-pots">${sillPots(x, y + h - 9, w)}</g>` : ''}
  </g>`);
  p.windows.push({ x, y, w, h, ...(p.unit ? { group: p.unit } : {}) });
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

function signboard(p: Painter, cx: number, y: number, w: number, en: string, zh: string, bg: string, fg: string): void {
  const size = Math.max(9, Math.min(15, (w - 18) / (Math.max(4, en.length) * 0.64)));
  add(p, `<g class="twf-sign" data-sign="${p.b.id}">
    <rect x="${f1(cx - w / 2)}" y="${f1(y)}" width="${f1(w)}" height="36" rx="6" fill="${bg}" stroke="rgba(40,40,60,0.4)" stroke-width="1.8"/>
    <text x="${f1(cx)}" y="${f1(y + 17)}" text-anchor="middle" font-size="${f1(size)}" font-weight="900" fill="${fg}" letter-spacing="0.4" font-family="var(--font-cute)" data-artwork-text="true">${en}</text>
    <text x="${f1(cx)}" y="${f1(y + 30)}" text-anchor="middle" font-size="9.5" font-weight="700" fill="${fg}" opacity="0.9" font-family="var(--font-cute)" data-artwork-text="true">${zh}</text>
  </g>`);
}

/** 遮阳篷：双色条纹 + 扇贝形下沿 */
function awning(p: Painter, x: number, y: number, w: number, a: string, b: string, drop = 30): void {
  const stripes = Math.max(5, Math.round(w / 26));
  const sw = w / stripes;
  let cloth = '';
  for (let i = 0; i < stripes; i++) {
    const sx = x + i * sw;
    cloth += `<path d="M${f1(sx)} ${f1(y)}L${f1(sx + sw)} ${f1(y)}L${f1(sx + sw + 4)} ${f1(y + drop - 8)}A${f1(sw / 2 + 2)} 8 0 0 1 ${f1(sx - 4)} ${f1(y + drop - 8)}Z" fill="${i % 2 ? b : a}"/>`;
  }
  add(p, `<g class="twf-awning">${cloth}<path d="M${f1(x - 2)} ${f1(y + drop + 2)}H${f1(x + w + 6)}" stroke="rgba(70,50,50,0.2)" stroke-width="5" stroke-linecap="round"/></g>`);
}

/** 坡屋顶：带出檐的屋面板、屋脊高光和几道瓦线 */
function gableRoof(p: Painter, roof: string, ridge: string, overhang = 16, chimney = false): void {
  const w = p.frontW;
  const eave = p.wallTop + 2;
  const peak = 6;
  add(p, `<g class="twf-roof">
    <polygon points="${f1(-overhang)},${f1(eave)} ${f1(w + overhang)},${f1(eave)} ${f1(w / 2)},${peak}" fill="${roof}" stroke="rgba(70,50,70,0.36)" stroke-width="2.4" stroke-linejoin="round"/>
    <polygon points="${f1(-overhang)},${f1(eave)} ${f1(w + overhang)},${f1(eave)} ${f1(w + overhang)},${f1(eave + 9)} ${f1(-overhang)},${f1(eave + 9)}" fill="rgba(60,40,50,0.24)"/>
    <path d="M${f1(w / 2)} ${f1(peak)}L${f1(w / 2 - w * 0.07)} ${f1(eave)}" stroke="${ridge}" stroke-width="5" stroke-linecap="round" opacity="0.75"/>
    ${[0.3, 0.5, 0.7].map((t) => `<path d="M${f1(w / 2 - (w / 2 + overhang) * t)} ${f1(peak + (eave - peak) * t)}H${f1(w / 2 + (w / 2 + overhang) * t)}" stroke="rgba(255,255,255,0.34)" stroke-width="2" fill="none"/>`).join('')}
    ${chimney ? `<rect x="${f1(w * 0.74)}" y="${f1(peak + 18)}" width="22" height="46" rx="3" fill="#F9A8D4" stroke="#FFFFFF" stroke-width="2"/><rect x="${f1(w * 0.74 - 4)}" y="${f1(peak + 14)}" width="30" height="10" rx="3" fill="#EC4899"/><circle cx="${f1(w * 0.74 + 8)}" cy="${f1(peak + 2)}" r="6" fill="#FFFFFF" opacity="0.85"/><circle cx="${f1(w * 0.74 + 16)}" cy="${f1(peak - 12)}" r="4.6" fill="#FFFFFF" opacity="0.7"/>` : ''}
    <path class="tw-snow-roof" d="M${f1(-overhang + 4)} ${f1(eave)}L${f1(w / 2)} ${f1(peak + 2)}L${f1(w + overhang - 4)} ${f1(eave)}" fill="none" stroke="#FFFFFF" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>
  </g>`);
}

/** 平屋顶 + 女儿墙：商业大店的门头带 */
function flatRoof(p: Painter, band: string, edge: string): number {
  const y = p.wallTop - 30;
  add(p, `<g class="twf-roof">
    <rect x="-8" y="${f1(y)}" width="${f1(p.frontW + 16)}" height="34" rx="5" fill="${band}" stroke="${edge}" stroke-width="2.4"/>
    <rect x="-8" y="${f1(y)}" width="${f1(p.frontW + 16)}" height="8" rx="4" fill="#FFFFFF" opacity="0.28"/>
    <rect class="tw-snow-roof" x="-7" y="${f1(y - 2)}" width="${f1(p.frontW + 14)}" height="10" rx="5" fill="#FFFFFF"/>
  </g>`);
  return y;
}

/** 小型门牌：未开放 / 营业提示，钉在门边墙上 */
function doorPlate(p: Painter, dx: number, en: string, zh: string, fill: string, ink: string): void {
  const x = dx + p.b.door.width / 2 + 22;
  const y = p.base - p.b.door.height + 14;
  add(p, `<g class="twf-plate" data-plate="${p.b.id}">
    <rect x="${f1(x)}" y="${f1(y)}" width="46" height="40" rx="5" fill="${fill}" stroke="rgba(60,60,80,0.4)" stroke-width="1.5"/>
    <text x="${f1(x + 23)}" y="${f1(y + 16)}" text-anchor="middle" font-size="8.6" font-weight="900" fill="${ink}" font-family="var(--font-cute)" data-artwork-text="true">${en}</text>
    <text x="${f1(x + 23)}" y="${f1(y + 30)}" text-anchor="middle" font-size="9.4" font-weight="800" fill="${ink}" font-family="var(--font-cute)" data-artwork-text="true">${zh}</text>
  </g>`);
}

/** 橱窗里的陈列：礼服 / 甜甜圈 / 礼盒 / 蛋糕 / 公交车模型的剪影 */
function displayItems(kind: 'fashion' | 'poster' | 'donut' | 'gift' | 'produce' | 'book' | 'gem' | 'bus', x: number, y: number, w: number, h: number, windowIndex = 0): string {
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
  const cy = y + h * 0.66;
  const n = Math.max(2, Math.floor(w / 62));
  const gap = w / (n + 1);
  const items: string[] = [];
  for (let i = 0; i < n; i++) {
    const cx = x + gap * (i + 1);
    if (kind === 'donut') {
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
      items.push(`<rect x="${f1(cx - 17)}" y="${f1(cy - 4)}" width="34" height="14" rx="3" fill="#C98A5B" stroke="#8B5A2B" stroke-width="1.4"/>${Array.from({ length: 4 }, (_, k) => `<circle cx="${f1(cx - 12 + k * 8)}" cy="${f1(cy - 6)}" r="4.4" fill="${['#FB7185', '#FDE047', '#4ADE80', '#FB923C'][(i + k) % 4]}"/>`).join('')}`);
    }
  }
  return `<g class="twf-display" pointer-events="none">${items.join('')}</g>`;
}

/** 展示橱窗：大玻璃 + 陈列 + 下方裙板 */
function shopWindow(p: Painter, x: number, y: number, w: number, h: number, kind: Parameters<typeof displayItems>[0], sill: string, windowIndex = 0): void {
  add(p, `<g class="twf-shopwindow">
    <rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="4" fill="${FRAME}" stroke="rgba(60,70,90,0.42)" stroke-width="1.8"/>
    <rect x="${f1(x + 4)}" y="${f1(y + 4)}" width="${f1(w - 8)}" height="${f1(h - 20)}" fill="${SKY_DEEP}"/>
    ${displayItems(kind, x + 4, y + 4, w - 8, h - 24, windowIndex)}
    <path d="M${f1(x + 16)} ${f1(y + 10)}L${f1(x + w * 0.42)} ${f1(y + h - 26)}" stroke="#FFFFFF" stroke-width="6" opacity="0.5"/>
    <rect x="${f1(x + 4)}" y="${f1(y + h - 16)}" width="${f1(w - 8)}" height="12" fill="${sill}"/>
  </g>`);
  p.windows.push({ x, y, w, h });
}

const STAR = (cx: number, cy: number, r: number, fill: string): string =>
  `<path d="M${f1(cx)} ${f1(cy - r)}L${f1(cx + r * 0.42)} ${f1(cy - r * 0.42)}L${f1(cx + r)} ${f1(cy)}L${f1(cx + r * 0.42)} ${f1(cy + r * 0.42)}L${f1(cx)} ${f1(cy + r)}L${f1(cx - r * 0.42)} ${f1(cy + r * 0.42)}L${f1(cx - r)} ${f1(cy)}L${f1(cx - r * 0.42)} ${f1(cy - r * 0.42)}Z" fill="${fill}"/>`;

type ThemePainter = (p: Painter) => void;

// ───────────────────── 15 个主题 ─────────────────────

const cottage: ThemePainter = (p) => {
  gableRoof(p, '#FF9EC9', '#FFD1E8', 16, true);
  sideWall(p, '#F7D6E4', p.wallTop + 26);
  frontWall(p, '#FFF4F8', '#EAD9E6');
  cornice(p, '#FFFFFF', 8);
  sideWindows(p, 62, 58, p.base - 116, { shutters: '#C084FC', box: '#F472B6' });
  door(p, p.doorX, { color: '#A78BFA', frame: '#FFFFFF', steps: 2 });
  // 门上方的门牌：英文主、中文辅
  signboard(p, p.doorX, p.wallTop + 8, 168, p.b.signEn, p.b.signZh, '#FFFFFF', '#9D174D');
};

const theatre: ThemePainter = (p) => {
  gableRoof(p, '#a24f89', '#ffd186', 16);
  sideWall(p, '#ca95b1', p.wallTop + 26);
  frontWall(p, '#ffe1d7', '#dea2b3');
  cornice(p, '#FFFFFF', 8);
  add(p, STAR(p.frontW / 2, p.wallTop - 36, 22, '#ffe693'));
  const y = p.wallTop + 64;
  signboard(p, p.frontW / 2, p.wallTop + 12, p.frontW - 60, p.b.signEn, p.b.signZh, '#87244d', '#ffedab');
  const win = shopWindowsBesideDoor(p, y, 100, 98, 'poster', '#f6c257');
  door(p, p.doorX, { color: '#a33262', frame: '#fff4cc', glass: true });
  for (const wx of win) awning(p, wx - 5, y - 10, 105, '#fcc659', '#a8395e', 17);
};

const barber: ThemePainter = (p) => {
  gableRoof(p, '#A855F7', '#D8B4FE', 16);
  sideWall(p, '#D2BAEE', p.wallTop + 26);
  frontWall(p, '#FAF5FF', '#E6D9F5');
  cornice(p, '#FFFFFF', 8);
  sideWindows(p, 76, 66, p.base - 124, { box: '#FDE047' });
  signboard(p, p.frontW / 2, p.wallTop + 14, p.frontW - 60, p.b.signEn, p.b.signZh, '#6D28D9', '#FFFFFF');
  door(p, p.doorX, { color: '#A855F7', frame: '#FFFFFF', glass: true });
  // 门口的理发转筒
  const px = p.b.door.x - p.b.door.width / 2 - 30;
  add(p, `<g class="twf-barber-pole"><rect x="${f1(px - 5)}" y="${f1(p.base - 86)}" width="10" height="86" rx="4" fill="#FFFFFF" stroke="#7C3AED" stroke-width="1.6"/><path d="M${f1(px - 5)} ${f1(p.base - 74)}l10 -12v22l-10 12Zm0 40l10 -12v22l-10 12Z" fill="#F472B6"/><rect x="${f1(px - 8)}" y="${f1(p.base - 92)}" width="16" height="7" rx="3" fill="#7C3AED"/><rect x="${f1(px - 8)}" y="${f1(p.base - 8)}" width="16" height="7" rx="3" fill="#7C3AED"/></g>`);
};

const schoolhouse: ThemePainter = (p) => {
  gableRoof(p, '#7C77E8', '#B8B5F5', 14);
  sideWall(p, '#CFD0F3', p.wallTop + 26);
  frontWall(p, '#EEF2FF', '#DDE1F8');
  cornice(p, '#FFFFFF', 8);
  add(p, `<g class="twf-feature"><rect x="${f1(p.frontW / 2 - 20)}" y="${f1(p.wallTop - 52)}" width="40" height="26" rx="12" fill="#FFFFFF" stroke="#7C77E8" stroke-width="2"/><text x="${f1(p.frontW / 2)}" y="${f1(p.wallTop - 33)}" text-anchor="middle" font-size="13" font-weight="900" fill="#4C1D95" font-family="var(--font-cute)" data-artwork-text="true">ABC</text></g>`);
  sideWindows(p, 68, 64, p.base - 126, { shutters: '#7C77E8' });
  signboard(p, p.frontW / 2, p.wallTop + 12, p.frontW - 70, p.b.signEn, p.b.signZh, '#4C1D95', '#FFFFFF');
  door(p, p.doorX, { color: '#7C77E8', frame: '#FFFFFF', steps: 2 });
};

const market: ThemePainter = (p) => {
  const dx = p.doorX;
  const ex = p.exitX;
  const bandY = flatRoof(p, '#34D399', '#059669');
  sideWall(p, '#CFE8DD', p.wallTop - 30);
  frontWall(p, '#FFFDF7', '#E3EFE9');
  signboard(p, p.frontW / 2, bandY - 2, 300, p.b.signEn, p.b.signZh, '#FFFFFF', '#047857');
  // 入口与出口分列两端，中间是一整面宽橱窗
  const left = dx + p.b.door.width / 2 + 14;
  const right = ex - p.b.exitDoor!.width / 2 - 14;
  shopWindow(p, left, p.wallTop + 64, right - left, 128, 'produce', '#FEF3C7');
  awning(p, left - 4, p.wallTop + 54, right - left + 8, '#F472B6', '#FEF08A', 26);
  door(p, dx, { color: '#10B981', frame: '#FFFFFF', header: { en: 'ENTRANCE', fill: '#059669', text: '#FFFFFF' }, steps: 2 });
  door(p, ex, { color: '#EC4899', frame: '#FFFFFF', header: { en: 'EXIT', fill: '#DB2777', text: '#FFFFFF' }, steps: 2 });
};

const bakery: ThemePainter = (p) => {
  gableRoof(p, '#FBBF24', '#FDE68A', 16, true);
  sideWall(p, '#F3D9B4', p.wallTop + 26);
  frontWall(p, '#FFF7ED', '#F0DFC8');
  cornice(p, '#FFFFFF', 8);
  signboard(p, p.frontW / 2, p.wallTop + 12, p.frontW - 70, p.b.signEn, p.b.signZh, '#D97706', '#FFFFFF');
  const y = p.wallTop + 64;
  const win = shopWindowsBesideDoor(p, y, 128, 106, 'donut', '#FDE68A');
  door(p, p.doorX, { color: '#F59E0B', frame: '#FFFFFF', glass: true });
  for (const wx of win) awning(p, wx - 8, y - 10, 144, '#F9A8D4', '#FFFFFF', 26);
};

const boutique: ThemePainter = (p) => {
  gableRoof(p, '#EC4899', '#F9A8D4', 16);
  sideWall(p, '#F5C4D8', p.wallTop + 26);
  frontWall(p, '#FFF1F5', '#F2D9E2');
  cornice(p, '#FFFFFF', 8);
  // 屋顶蝴蝶结
  add(p, `<g class="twf-feature"><path d="M${f1(p.frontW / 2)} ${f1(p.wallTop - 44)}C${f1(p.frontW / 2 - 40)} ${f1(p.wallTop - 78)},${f1(p.frontW / 2 - 40)} ${f1(p.wallTop - 10)},${f1(p.frontW / 2)} ${f1(p.wallTop - 44)}C${f1(p.frontW / 2 + 40)} ${f1(p.wallTop - 10)},${f1(p.frontW / 2 + 40)} ${f1(p.wallTop - 78)},${f1(p.frontW / 2)} ${f1(p.wallTop - 44)}Z" fill="#FFFFFF" stroke="#EC4899" stroke-width="2.4" stroke-linejoin="round"/><circle cx="${f1(p.frontW / 2)}" cy="${f1(p.wallTop - 44)}" r="6" fill="#FDE047"/></g>`);
  const y = p.wallTop + 64;
  signboard(p, p.frontW / 2, p.wallTop + 12, p.frontW - 70, p.b.signEn, p.b.signZh, '#BE185D', '#FFFFFF');
  shopWindowsBesideDoor(p, y, 130, 106, 'fashion', '#FBCFE8');
  door(p, p.doorX, { color: '#EC4899', frame: '#FFFFFF', glass: true });
};

const giftshop: ThemePainter = (p) => {
  gableRoof(p, '#34D399', '#6EE7B7', 14);
  sideWall(p, '#BFE8D4', p.wallTop + 26);
  frontWall(p, '#ECFDF5', '#D5EFE2');
  cornice(p, '#FFFFFF', 8);
  signboard(p, p.frontW / 2, p.wallTop + 12, p.frontW - 70, p.b.signEn, p.b.signZh, '#047857', '#FFFFFF');
  const y = p.wallTop + 62;
  const win = shopWindowsBesideDoor(p, y, 116, 100, 'gift', '#A7F3D0');
  door(p, p.doorX, { color: '#10B981', frame: '#FFFFFF', glass: true });
  for (const wx of win) awning(p, wx - 8, y - 10, 132, '#6EE7B7', '#FFFFFF', 22);
};

const greenhouse: ThemePainter = (p) => {
  const w = p.frontW;
  const eave = p.wallTop + 2;
  sideWall(p, '#CFE8C4', p.wallTop + 26);
  frontWall(p, '#F0FDF4', '#D9EED0');
  signboard(p, p.frontW / 2, p.wallTop + 10, p.frontW - 70, p.b.signEn, p.b.signZh, '#16A34A', '#FFFFFF');
  // 玻璃山墙：白格 + 里面的绿植
  add(p, `<g class="twf-roof">
    <polygon points="-12,${f1(eave)} ${f1(w + 12)},${f1(eave)} ${f1(w / 2)},8" fill="${SKY}" stroke="rgba(50,90,70,0.4)" stroke-width="2.4" stroke-linejoin="round"/>
    ${[0.34, 0.62].map((t) => `<path d="M${f1(w / 2 - (w / 2 + 12) * t)} ${f1(8 + (eave - 8) * t)}H${f1(w / 2 + (w / 2 + 12) * t)}M${f1(w / 2)} 8V${f1(eave)}" stroke="#FFFFFF" stroke-width="2.4" fill="none"/>`).join('')}
    <path d="M${f1(w * 0.3)} ${f1(eave)}V${f1(8 + (eave - 8) * 0.42)}M${f1(w * 0.7)} ${f1(eave)}V${f1(8 + (eave - 8) * 0.42)}" stroke="#FFFFFF" stroke-width="2.4"/>
    <ellipse cx="${f1(w * 0.5)}" cy="${f1(eave - 6)}" rx="70" ry="20" fill="#4ADE80" opacity="0.75"/>
    ${[[0.36, '#F9A8D4'], [0.5, '#FDE047'], [0.64, '#C4B5FD']].map(([t, c]) => `<circle cx="${f1(w * Number(t))}" cy="${f1(eave - 22)}" r="6" fill="${c}"/>`).join('')}
    <path class="tw-snow-roof" d="M-8 ${f1(eave)}L${f1(w / 2)} 10L${f1(w + 8)} ${f1(eave)}" fill="none" stroke="#FFFFFF" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
  </g>`);
  const y = p.wallTop + 46;
  shopWindowsBesideDoor(p, y, 160, 118, 'produce', '#BBF7D0');
  door(p, p.doorX, { color: '#22C55E', frame: '#FFFFFF', glass: true, header: { en: 'GARDEN', fill: '#16A34A', text: '#FFFFFF' } });
};

const gate: ThemePainter = (p) => {
  const w = p.frontW;
  const dx = p.doorX;
  sideWall(p, '#E0CFA8', p.wallTop + 26);
  frontWall(p, '#F6EBD2', '#DCC9A0');
  gableRoof(p, '#FBBF24', '#FDE68A', 16);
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
  gableRoof(p, '#FB7185', '#FDA4AF', 18);
  sideWall(p, '#F7C4CB', p.wallTop + 26);
  frontWall(p, '#FFF1F2', '#F3D8DC');
  cornice(p, '#FFFFFF', 8);
  signboard(p, w / 2, p.wallTop + 12, w - 70, p.b.signEn, p.b.signZh, '#BE123C', '#FFFFFF');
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
  frontWall(p, '#EFF3F8', '#C7D2E0');
  // 柱廊：四根石柱 + 柱头
  const colTop = 110;
  const colXs = [56, 136, w - 136, w - 56];
  for (const cx of colXs) {
    add(p, `<g class="twf-column"><rect x="${f1(cx - 13)}" y="${f1(p.base - 14)}" width="26" height="12" rx="2" fill="#C7D2E0"/><rect x="${f1(cx - 10)}" y="${f1(colTop + 14)}" width="20" height="${f1(p.base - colTop - 28)}" fill="#FFFFFF" stroke="#93A5BC" stroke-width="1.8"/><path d="M${f1(cx - 4)} ${f1(colTop + 20)}V${f1(p.base - 20)}" stroke="#D6DFEA" stroke-width="3"/><rect x="${f1(cx - 15)}" y="${f1(colTop)}" width="30" height="14" rx="3" fill="#FFFFFF" stroke="#93A5BC" stroke-width="1.8"/></g>`);
  }
  // 檐部 + 三角山花 + 星徽
  add(p, `<g class="twf-entablature twf-sign" data-sign="bank"><rect x="30" y="${f1(colTop - 34)}" width="${f1(w - 60)}" height="36" rx="3" fill="#FFFFFF" stroke="#93A5BC" stroke-width="2"/><rect x="34" y="${f1(colTop - 2)}" width="${f1(w - 68)}" height="6" fill="#FDE047"/>
    <polygon points="34,${f1(colTop - 36)} ${f1(w - 34)},${f1(colTop - 36)} ${f1(w / 2)},4" fill="#3B82F6" stroke="#1E3A8A" stroke-width="2.6" stroke-linejoin="round"/>
    <polygon points="62,${f1(colTop - 46)} ${f1(w - 62)},${f1(colTop - 46)} ${f1(w / 2)},22" fill="#60A5FA" opacity="0.55"/>
    <path class="tw-snow-roof" d="M38 ${f1(colTop - 36)}L${f1(w / 2)} 6L${f1(w - 38)} ${f1(colTop - 36)}" fill="none" stroke="#FFFFFF" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
    ${STAR(w / 2, colTop - 66, 15, '#FEF08A')}${STAR(84, colTop - 52, 7, '#FEF08A')}${STAR(w - 84, colTop - 52, 7, '#FEF08A')}
    <text x="${f1(w / 2)}" y="${f1(colTop - 9)}" text-anchor="middle" font-size="17" font-weight="900" fill="#1E3A8A" letter-spacing="1" font-family="var(--font-cute)" data-artwork-text="true">${p.b.signEn}</text>
  </g>`);
  door(p, dx, { color: '#60A5FA', frame: '#FFFFFF', header: { en: 'STARLIGHT BANK', fill: '#1E3A8A', text: '#FEF08A' }, steps: 2 });
};

const library: ThemePainter = (p) => {
  const w = p.frontW;
  hipRoof(p, '#A78BFA', '#D8B4FE');
  sideWall(p, '#E3CDB4', p.wallTop + 20);
  frontWall(p, '#F6E7D7', '#DEC3A6');
  cornice(p, '#FFFFFF', 8);
  add(p, `<g class="twf-feature"><circle cx="${f1(w / 2)}" cy="${f1(p.wallTop - 46)}" r="19" fill="#FFFFFF" stroke="#7C3AED" stroke-width="2.4"/><path d="M${f1(w / 2)} ${f1(p.wallTop - 46)}V${f1(p.wallTop - 59)}M${f1(w / 2)} ${f1(p.wallTop - 46)}L${f1(w / 2 + 9)} ${f1(p.wallTop - 42)}" stroke="#7C3AED" stroke-width="2.4" stroke-linecap="round"/></g>`);
  signboard(p, w / 2, p.wallTop + 12, w - 70, p.b.signEn, p.b.signZh, '#6D28D9', '#FFFFFF');
  windowAt(p, 46, p.base - 124, 62, 68, { arch: true });
  windowAt(p, 128, p.base - 124, 62, 68, { arch: true });
  windowAt(p, p.frontW - 190, p.base - 124, 62, 68, { arch: true });
  windowAt(p, p.frontW - 108, p.base - 124, 62, 68, { arch: true });
  door(p, p.doorX, { color: '#8B5CF6', frame: '#FFFFFF', steps: 2 });
  doorPlate(p, p.doorX, 'SOON', '即将开放', '#FFFDF7', '#5B21B6');
};

const jewel: ThemePainter = (p) => {
  hipRoof(p, '#E879F9', '#F5D0FE');
  sideWall(p, '#F1C7EA', p.wallTop + 20);
  frontWall(p, '#FDF2F8', '#EBD0E2');
  cornice(p, '#FFFFFF', 8);
  const y = p.wallTop + 62;
  signboard(p, p.frontW / 2, p.wallTop + 12, p.frontW - 70, p.b.signEn, p.b.signZh, '#A21CAF', '#FFFFFF');
  shopWindowsBesideDoor(p, y, 114, 102, 'gem', '#FBCFE8');
  door(p, p.doorX, { color: '#C026D3', frame: '#FFFFFF', glass: true });
  doorPlate(p, p.doorX, 'SOON', '即将开放', '#FFFDF7', '#86198F');
};

const trail: ThemePainter = (p) => {
  const w = p.frontW;
  gableRoof(p, '#FCD34D', '#FDE68A', 18);
  sideWall(p, '#D9C3A6', p.wallTop + 26);
  frontWall(p, '#F5EBDD', '#DCC9AE');
  cornice(p, '#FFFFFF', 8);
  add(p, `<g class="twf-feature"><path d="M${f1(w / 2)} 10V${f1(p.wallTop - 70)}" stroke="#92400E" stroke-width="3"/><polygon points="${f1(w / 2)},10 ${f1(w / 2 + 34)},20 ${f1(w / 2)},30" fill="#F472B6"/></g>`);
  signboard(p, w / 2, p.wallTop + 12, w - 70, p.b.signEn, p.b.signZh, '#B45309', '#FFFFFF');
  sideWindows(p, 66, 62, p.base - 126, { shutters: '#D97706', box: '#F472B6' });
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
  frontWall(p, '#FFF9EA', '#BAE6FD');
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
  gableRoof(p, look.roof, look.ridge, 16, Boolean(look.chimney));
  sideWall(p, look.side, p.wallTop + 26);
  frontWall(p, look.wall, look.trim);
  cornice(p, look.frame, 8);
  p.unit = p.b.homes?.[0]?.unitId;
  sideWindows(p, 62, 58, p.base - 116, {
    shutters: look.shutters, box: look.box, arch: look.arch, pots: look.pots, veg: look.veg, curtain: look.kitchen ? '#FFF1D6' : undefined,
  });
  door(p, p.doorX, { color: look.door, frame: look.frame, steps: 2 });
  houseGarden(p, look);
  // 住宅不是门店：门楣上的牌子只写住户
  signboard(p, p.doorX, p.wallTop + 10, 168, p.b.signEn, p.b.signZh, look.frame, look.roof);
};

/** 双户住宅：一个屋顶下左右两户各配色、各一门、各一块户名牌；两户只是相邻，不暗示家庭关系 */
const duplex: ThemePainter = (p) => {
  const homes = p.b.homes ?? [];
  const looks: readonly HouseLook[] = [homes[0]?.look ?? HOUSE_FALLBACK, homes[1]?.look ?? HOUSE_FALLBACK];
  const half = p.frontW / 2;
  gableRoof(p, looks[0].roof, looks[1].ridge, 16);
  sideWall(p, looks[1].side, p.wallTop + 26);
  frontWall(p, looks[0].wall, looks[0].trim, 0, half);
  frontWall(p, looks[1].wall, looks[1].trim, half, p.frontW);
  cornice(p, looks[0].frame, 8);
  looks.forEach((look, i) => {
    const home = homes[i];
    const dx = p.homeDoors[i];
    p.unit = home?.unitId;
    // 每户半边只有 220 宽：门两侧各开一扇小窗
    windowAt(p, 18, p.base - 112, 36, 52, { shutters: look.shutters, box: look.box, arch: look.arch });
    windowAt(p, half - 54, p.base - 112, 36, 52, { shutters: look.shutters, box: look.box, arch: look.arch });
    door(p, dx, { color: look.door, frame: look.frame, steps: 2 }, p.b.doors[i]?.spec);
    signboard(p, dx, p.wallTop + 10, 132, home?.residentEn ?? p.b.signEn, home?.residentZh ?? p.b.signZh, look.frame, look.roof);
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
  frontWall(p, look.wall, look.trim);
  cornice(p, look.frame, 8);
  add(p, `<path d="M0 ${f1(p.base - 174)}H${f1(w)}" stroke="${look.trim}" stroke-width="4"/>`);
  p.unit = undefined;
  windowAt(p, 20, p.base - 118, 82, 72, { arch: true });
  windowAt(p, 116, p.base - 118, 82, 72, { arch: true });
  door(p, p.doorX, { color: look.door, frame: look.frame, steps: 2, canopy: look.roof });
  homes.forEach((h, i) => {
    p.unit = h.unitId;
    const cx = w * (i + .5) / homes.length;
    windowAt(p, cx - 22, p.base - 240, 44, 54, { arch: true });
    add(p, `<g class="twf-unit"><rect x="${f1(cx - 15)}" y="${f1(p.base - 257)}" width="30" height="13" rx="3" fill="${look.frame}" stroke="${look.roof}" stroke-width="1.2"/><text x="${f1(cx)}" y="${f1(p.base - 247)}" text-anchor="middle" font-size="8.4" font-weight="900" fill="${look.roof}" font-family="var(--font-cute)" data-artwork-text="true">${h.unitNo ?? ''}</text></g>`);
  });
  // 楼名挂在屋面上（墙面上留给单元窗与门牌）
  signboard(p, w / 2, p.wallTop - 46, 300, p.b.signEn, p.b.signZh, look.frame, look.roof);
};

/** 四坡屋顶 */
function hipRoof(p: Painter, roof: string, ridge: string): void {
  const w = p.frontW;
  const eave = p.wallTop + 2;
  add(p, `<g class="twf-roof">
    <polygon points="-14,${f1(eave)} ${f1(w + 14)},${f1(eave)} ${f1(w - 56)},14 56,14" fill="${roof}" stroke="rgba(70,50,70,0.36)" stroke-width="2.4" stroke-linejoin="round"/>
    <polygon points="-14,${f1(eave)} ${f1(w + 14)},${f1(eave)} ${f1(w + 14)},${f1(eave + 9)} -14,${f1(eave + 9)}" fill="rgba(60,40,50,0.24)"/>
    <path d="M58 15H${f1(w - 58)}" stroke="${ridge}" stroke-width="5" stroke-linecap="round" opacity="0.8"/>
    ${[0.36, 0.62].map((t) => `<path d="M${f1(56 * t - 14 * (1 - t))} ${f1(14 + (eave - 14) * t)}H${f1(w - 56 * t + 14 * (1 - t))}" stroke="rgba(255,255,255,0.3)" stroke-width="2" fill="none"/>`).join('')}
    <path class="tw-snow-roof" d="M-10 ${f1(eave)}L56 16H${f1(w - 56)}L${f1(w + 10)} ${f1(eave)}" fill="none" stroke="#FFFFFF" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>
  </g>`);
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
