/**
 * 星光超市可复用程序化 SVG 设施与商品缩略图资产库。
 *
 * 风格与秘密小屋保持同一柔和粉彩绘本线条；所有设施均带稳定 data-asset-id 便于追踪与测试：
 * - 自动双扇门（入/出口）、购物车架、单向入口闸、顾客储物柜、蔬果中岛台、
 *   肉类冷藏柜、海鲜冰鲜柜、乳品冷柜、粮油干货双层货架、完整收银台（传送带/扫码枪/收银机/放行小门）、
 *   员工仓库货架/纸箱/手推补货车、餐饮桌椅/饮水机/垃圾桶、无购物出口路标、卫生间设施。
 */

import { MARKET_CHECKOUT_PARTS, MARKET_CHECKOUT_WORKSPACE, MARKET_SHELF_ROWS, MARKET_STATION_LAYOUT } from '../../core/scene/supermarket/marketLayout';
import { MARKET_RACK_CAPACITY, PARKED_CART_ORIGIN, rackSlotLocalX, type CartDockId } from '../../core/scene/supermarket/marketCartSlots';
import { renderFloorDecal } from '../supermarket/floorDecal';
import { marketGroundShadow, MARKET_LIGHT } from '../supermarket/marketProjection';
import { HOME_STYLE, petalBlossom, sparkle4 } from '../home/homeStyle';
import { renderShoppingCartSVG, shoppingCartGeometry, type CartProductArt } from '../objects/shoppingCart';
import { scopeIds, svgUid } from '../uid';
import { DOUBLE_DOOR_THEMES, renderDoubleDoorSVG, renderSlidingDoorLeaves } from '../objects/door';
import { resolveFashionMaterial, type FashionMaterialItemDef } from '../../core/inventory/inventory';

export function renderMarketDoubleDoorSVG(opts: {
  labelEn: string;
  open?: boolean;
  openRatio?: number;
  accent?: string;
  compactHeader?: boolean;
  width?: number;
  height?: number;
}): string {
  const accent = opts.accent ?? '#48AA91';
  const width = opts.width ?? 104;
  const height = opts.height ?? 130;
  const door = renderDoubleDoorSVG({
    assetId: 'market.fixture.door',
    labelEn: opts.labelEn,
    width,
    height,
    headerWidth: opts.compactHeader ? 76 : 88,
    headerHeight: 18,
    headerFontSize: opts.compactHeader ? 8.4 : 10.5,
    headerInset: opts.height === undefined ? undefined : 28,
    open: opts.open,
    openRatio: opts.openRatio,
    theme: {
      ...DOUBLE_DOOR_THEMES.market(accent),
      frameFill: '#FFF1CF', glassBackFill: '#9DE0FA', glassBackOpacity: .9,
      leafFill: '#ECFBFB', leafOpacity: .58, leafStroke: '#70BDD0', thresholdFill: '#E5B08C',
    },
  });
  const open = (opts.openRatio ?? (opts.open ? 1 : 0)) > .05;
  return `<g>
    <path d="M${-width / 2 - 4} 1V${6 - height}Q${-width / 2 - 4} ${-height - 4} ${-width / 2 + 9} ${-height - 4}H${width / 2 - 9}Q${width / 2 + 4} ${-height - 4} ${width / 2 + 4} ${6 - height}V1Z"
      fill="#ecc095" stroke="#c99163" stroke-width="1.35"/>
    ${door}
    <g pointer-events="none" transform="scale(${width / 104} ${height / 130})">
      ${open ? '' : `<path d="M-39 -50l22 -23h10l-32 36ZM-38 -39l18 -20h5l-23 27ZM10 -48l19 -25h10L10 -36ZM8 -29l31 -38v9L13 -29Z" fill="white" opacity=".54"/>
        <path d="M-40 -28H-2M2 -28H40" stroke="${accent}" stroke-width="8"/>
        <path d="M-17 -31l-4 3 4 3M17 -31l4 3 -4 3" fill="none" stroke="white" stroke-width="2"/>`}
      <rect x="-8" y="-104" width="16" height="5" rx="2.5" fill="#58A8B8"/>
      <circle cx="4" cy="-101.5" r="1.5" fill="${open ? '#fff1a0' : '#92f7bf'}"/>
    </g>
  </g>`;
}

const parkedCart = { view: 'side', groundY: 0 } as const;
const parkedScale = 0.33;
const { cargo } = shoppingCartGeometry(parkedCart.view, parkedCart.groundY);
export const PARKED_CART_CARGO = {
  x: MARKET_STATION_LAYOUT.cart_parking.at.x + PARKED_CART_ORIGIN.x + cargo.x * parkedScale,
  y: MARKET_STATION_LAYOUT.cart_parking.at.y + PARKED_CART_ORIGIN.y + cargo.y * parkedScale,
} as const;

export function renderParkedCartArt(products?: readonly CartProductArt[], nested = false): string {
  return `<g transform="translate(${PARKED_CART_ORIGIN.x} ${PARKED_CART_ORIGIN.y}) scale(${parkedScale})">${renderShoppingCartSVG({
    ...parkedCart,
    handle: [{ x: -10, y: -78 }, { x: 15, y: -84 }],
    products,
    nested,
  })}</g>`;
}

/**
 * A dock is a single frame with a left opening. Only the sign and the
 * inventory it displays vary. The nested carts are always behind the lead.
 */
export function renderCartRackSVG({ count = 5, dock = 'cart_rack' }: { count?: number; dock?: CartDockId } = {}): string {
  const slots: string[] = [];
  for (let i = MARKET_RACK_CAPACITY - 1; i >= 0; i--) {
    const visible = i < count;
    slots.push(`<g data-market-rack-slot="${i}" transform="translate(${rackSlotLocalX(i)} 0)" visibility="${visible ? 'visible' : 'hidden'}"${visible ? ' data-market-rack-cart=""' : ''}>${renderParkedCartArt(undefined, i > 0)}</g>`);
  }
  return `<g data-asset-id="market.fixture.${dock}" data-cart-dock="${dock}" stroke-linejoin="round" stroke-linecap="round">
    ${marketGroundShadow(0, 0, 136, 15, .14)}
    <path d="M-62 -41V-6H61V-41" stroke="#458E85" stroke-width="5" fill="none"/>
    <rect x="-65" y="-50" width="130" height="10" rx="5" fill="#94DDC8" stroke="#44978A" stroke-width="1.6"/>
    <path d="M-60 -47H60" stroke="#E6FFF4" stroke-width="2"/>
    <rect x="-39" y="-66" width="78" height="19" rx="9" fill="#368C81" stroke="#FFF2CF" stroke-width="2"/>
    <path d="M-30 -60h1M29 -60h1" stroke="#FFE59B" stroke-width="3"/>
    <text y="-53.2" text-anchor="middle" font-size="9.2" font-weight="900" letter-spacing=".65" fill="#FFF9E7" data-artwork-text="true">${dock === 'cart_return' ? 'RETURN' : 'CARTS'}</text>
    <path d="M-63 -9H60L67 -2H-61Q-70 -2 -63 -9Z" fill="#E9BC8C" stroke="#CD8F65" stroke-width="1.3"/>
    <g data-market-rack-slots="">${slots.join('')}</g>
    <rect x="59" y="-44" width="8" height="47" rx="4" fill="#9AE1CC" stroke="#448F83" stroke-width="1.6"/>
    <path d="M62 -40V-6" stroke="#E5FFF0" stroke-width="1.9"/>
    <rect x="-66" y="0" width="133" height="5" rx="2.5" fill="#FFDBA9" stroke="#D69969" stroke-width="1.2"/>
    <path d="M-62 1.6H62" stroke="#FFF4CD" stroke-width="1.1"/>
  </g>`;
}

/** Only the physical cart belongs to the depth-sorted layer. */
export function renderCartBaySVG(occupied = false, products?: readonly CartProductArt[]): string {
  return `<g data-asset-id="market.fixture.cart_parking">${occupied ? renderParkedCartArt(products) : ''}</g>`;
}

export interface OneWayGateOptions {
  id?: string;
  open?: boolean;
  labelEn?: string;
  gap?: number;
  axis?: 'x' | 'y';
  /** 斜透视护栏斜率（dx/dy），与小屋院门同一套 slant 契约 */
  slant?: number;
  /** 'entry' = 薄荷绿顾客单向护栏闸；'staff' = 柔珊瑚粉员工通道小护栏 */
  variant?: 'entry' | 'staff';
}

function gateBollardSVG(x: number, y: number, isStaff: boolean, light: string, side: -1 | 1): string {
  const body = isStaff ? '#FFC3C8' : '#A6E6D3';
  const sideShade = isStaff ? '#EA9AA4' : '#73C7B3';
  const stroke = isStaff ? '#C9697C' : '#529F8F';
  const cap = isStaff ? '#FFE7EA' : '#DDF8EE';
  const ledBg = isStaff ? '#B85468' : '#4C9B8C';
  return `<g transform="translate(${x.toFixed(1)} ${y.toFixed(1)})" data-market-gate-post="${side}">
    ${marketGroundShadow(0, 1, 24, 9, .16)}
    <path d="M-8 -4l2 -4h13l3 4v5H-8Z" fill="${body}" stroke="${stroke}" stroke-width="1.2"/>
    <path d="M6 -39l5.5 3.5v29l-5.5 3Z" fill="${sideShade}" stroke="${stroke}" stroke-width="1.2"/>
    <rect x="-7" y="-39" width="13.5" height="35" rx="4" fill="${body}" stroke="${stroke}" stroke-width="1.3"/>
    <path d="M-6 -39l5.5-2.5h11l-5.5 3.5H-6Z" fill="${cap}" stroke="${stroke}" stroke-width="1.15"/>
    <path d="M-4 -33v22" stroke="#FFFFFF" stroke-width="1.5" stroke-linecap="round" opacity=".82"/>
    <rect x="-2.5" y="-31" width="6.5" height="5.5" rx="1.8" fill="${ledBg}"/>
    <circle data-sliding-door-light="" cx="0.7" cy="-28.2" r="1.6" fill="${light}"/>
    <path d="${isStaff ? 'M-2 -18h5m-2.5 -2.5v5' : 'M-2 -18l4 2 -4 2'}" fill="none" stroke="${stroke}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
  </g>`;
}

/** Continuous rail section for both fixed dividers and sliding gate leaves.
 * Use the same projected edges and rim thickness across section boundaries. */
export function renderBarrierPanel(start: number, end: number, slant: number, variant: 'timber' | 'entry' | 'staff'): string {
  const [rim, edge, light, glass] = variant === 'timber'
    ? ['#FBD39E', '#BE865C', '#FFF4D8', '#D9F5EA']
    : variant === 'staff' ? ['#FFAABD', '#C76882', '#FFF0EC', '#FFE0E9']
    : ['#81D9C1', '#419987', '#DDFFF1', '#BDEDDD'];
  const x = start * slant;
  const dx = (end - start) * slant;
  const h = end - start;
  const strip = (left: number, right: number, top: number, bottom: number) =>
    `${x + left},${start + top} ${x + right},${start + top} ${x + right + dx},${start + bottom} ${x + left + dx},${start + bottom}`;
  return `<g data-rail-panel="${variant}" pointer-events="none" stroke-linejoin="round" stroke-linecap="round">
    <polygon points="${strip(-7, 8, -28, h - 9)}" fill="${glass}" fill-opacity=".75" stroke="${edge}" stroke-width="1.2"/>
    <polygon points="${strip(-7, 8, -34, h - 27)}" fill="${rim}" stroke="${edge}" stroke-width="1.3"/>
    <g transform="translate(${x} ${start})">
    <path d="M-6 -31l${dx} ${h + 4}M5 -31l${dx} ${h + 2}" fill="none" stroke="${light}" stroke-width="1.4"/>
    <path d="M-3 -30l${dx} ${h + 1}" stroke="${light}" stroke-width="2.6" opacity=".62"/>
    <path d="M-4 ${-14 + h * .34}l7 -9m-6 14 5 -6" transform="translate(${dx * .34} 0)" fill="none" stroke="#FFF" stroke-width="1.5" opacity=".75"/>
    <path d="M${dx - 6} ${h - 25}h13v3h-13Z" fill="${edge}" opacity=".44"/>
    </g>
  </g>`;
}

/** 拆分成后立柱（sortY = spanMin）、斜向立面门扇（sortY = mid）与前立柱（sortY = spanMax），让角色在真实透视里穿行护栏门 */
export function renderOneWayGateParts(opts: OneWayGateOptions = {}): { rearPost: string; body: string; frontPost: string } {
  const half = (opts.gap ?? 48) / 2;
  const alongY = opts.axis === 'x';
  const slant = alongY ? opts.slant ?? 0 : 0;
  const isStaff = opts.variant === 'staff';
  const railTop = 34;
  const railBottom = 8; // 留出 8u 离地空隙与地面阴影，一眼看出是立体护栏而不是贴地色带
  const light = opts.open ? '#fff0a7' : isStaff ? '#ffe0e6' : '#a1dfd8';
  const rearX = alongY ? -half * slant : -half;
  const rearY = alongY ? -half : 0;
  const frontX = alongY ? half * slant : half;
  const frontY = alongY ? half : 0;
  const rearPost = gateBollardSVG(rearX, rearY, isStaff, light, -1);
  const frontPost = gateBollardSVG(frontX, frontY, isStaff, light, 1);

  const railFill = isStaff ? '#FFC3C8' : '#8CE0C6';
  const railStroke = isStaff ? '#C8677B' : '#4E9E8C';
  const glassFill = isStaff ? '#FFE6EA' : '#D5F7EC';

  // 口袋式滑轨（沿世界 Y 的低闸 / 斜闸）：裁切框完整罩住闭合滑扇的站立高度 [-half-railTop-4, half+2]，
  // 两侧边与轨道平行（x - y*slant 恒定不变量），滑扇沿轨道方向平移 travelY = half+railTop+8 后整片退出裁切框入立柱口袋。
  const travelY = half + railTop + 8;
  const clipTopY = -half - railTop - 4;
  const clipBotY = half + 2;
  const clip = alongY
    ? {
        points: [
          `${(clipTopY * slant - 16).toFixed(1)},${clipTopY.toFixed(1)}`,
          `${(clipTopY * slant + 18).toFixed(1)},${clipTopY.toFixed(1)}`,
          `${(clipBotY * slant + 18).toFixed(1)},${clipBotY.toFixed(1)}`,
          `${(clipBotY * slant - 16).toFixed(1)},${clipBotY.toFixed(1)}`,
        ].join(' '),
      }
    : { points: `${-half},${-railTop - 4} ${half},${-railTop - 4} ${half},2 ${-half},2` };

  const leaves = renderSlidingDoorLeaves({
    id: opts.id ?? 'one_way_gate',
    openness: opts.open ? 1 : 0,
    travel: alongY ? { x: travelY * slant, y: travelY } : { x: half, y: 0 },
    clip,
    leaves: (side) => {
      const start = side === 'start' ? -half : 0;
      const end = start + half;
      if (alongY) {
        return renderBarrierPanel(start, end, slant, isStaff ? 'staff' : 'entry');
      }
      return `<g pointer-events="none">
        <rect x="${start}" y="${-railTop + 3}" width="${half}" height="${railTop - railBottom - 3}" rx="3" fill="${glassFill}" fill-opacity=".68" stroke="${railStroke}" stroke-width="1.4"/>
        <rect x="${start}" y="${-railTop}" width="${half}" height="5" rx="2.5" fill="${railFill}" stroke="${railStroke}" stroke-width="1.35"/>
        <path d="M${start + 4} ${-railTop + 2}H${end - 4}" stroke="#FFFFFF" stroke-width="1.4" stroke-linecap="round"/>
        <line x1="${start + 2}" y1="-19" x2="${end - 2}" y2="-19" stroke="${railStroke}" stroke-width="2.2"/>
      </g>`;
    },
  });

  return {
    rearPost,
    frontPost,
    body: `<g data-asset-id="market.fixture.one_way_gate" data-gate-open="${Boolean(opts.open)}" data-gate-variant="${opts.variant ?? 'entry'}">
      ${marketGroundShadow(0, 0, alongY ? 18 : opts.gap ?? 48, alongY ? (opts.gap ?? 48) * 0.85 : 14, .11)}
      ${leaves}
    </g>`,
  };
}

export function renderOneWayGateSVG(opts: OneWayGateOptions = {}): string {
  const { rearPost, body, frontPost } = renderOneWayGateParts(opts);
  // 保持 </defs>\s*<g clip-path=...><g data-door-leaf= 与 2 个 [data-market-gate-post] 的单测兼容结构
  const merged = body.replace(
    '</g></g>',
    `</g>${rearPost}${frontPost}</g>`,
  );
  return merged === body ? `<g data-asset-id="market.fixture.one_way_gate" data-gate-open="${Boolean(opts.open)}">${body}${rearPost}${frontPost}</g>` : merged;
}


export function renderLockerBankSVG(opts: { occupiedCount?: number } = {}): string {
  const occ = Math.min(2, opts.occupiedCount ?? 0);
  const doors = [HOME_STYLE.mint.mid, HOME_STYLE.gold.mid, HOME_STYLE.pink.fill, HOME_STYLE.sky.fill].map((color, i) => `
    <g transform="translate(${i % 2 ? 2 : -30} ${i < 2 ? -72 : -39})">
      <rect width="28" height="30" rx="5" fill="${color}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.4"/>
      <path d="M5 5.5H23M5 9H23" stroke="${HOME_STYLE.white}" stroke-opacity=".68" stroke-width="1.5" stroke-linecap="round"/>
      <rect x="17" y="13" width="8" height="12" rx="3" fill="${HOME_STYLE.cream}"/>
      <circle cx="21" cy="17" r="2.2" fill="${i < occ ? '#e55064' : '#278272'}"/>
      <path d="M21 21v2" stroke="${HOME_STYLE.wood.caramel}" stroke-width="1.8" stroke-linecap="round"/>
    </g>`).join('');
  return `<g data-asset-id="market.fixture.locker" stroke-linejoin="round">
    ${marketGroundShadow(0, -1, 76, 11, .14)}
    <rect x="-25" y="-5" width="8" height="5" rx="2.5" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.4"/>
    <rect x="17" y="-5" width="8" height="5" rx="2.5" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.4"/>
    <rect x="-35" y="-79" width="70" height="75" rx="8" fill="${HOME_STYLE.wood.cream}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="2"/>
    <line x1="-28" y1="-75" x2="28" y2="-75" stroke="${HOME_STYLE.white}" stroke-width="1.8" stroke-linecap="round" opacity=".75"/>
    ${doors}
    <rect x="-35" y="-92" width="70" height="15" rx="6" fill="#DE7D98" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.4"/>
    <line x1="-26" y1="-89" x2="26" y2="-89" stroke="${HOME_STYLE.white}" stroke-width="1.4" stroke-linecap="round" opacity=".62"/>
    <text y="-81" text-anchor="middle" font-size="9" font-weight="900" fill="#FFFDF7" data-artwork-text="true">LOCKERS</text>
  </g>`;
}

interface MarketShelfArtwork {
  titleEn: string;
  width: number;
  height: number;
  accent?: string;
}

/** Top title plaque rendered above shelf bins and products so titles are never cut or occluded. */
function marketShelfHeader({ titleEn, width, height, accent = '#FFD8A6' }: MarketShelfArtwork): string {
  const left = -width / 2;
  const right = width / 2;
  const face = right - 11;
  const top = -height;
  const title = titleEn.replaceAll('&', '&amp;');
  return `<g pointer-events="none">
    <path d="M${left + 7} ${top + 2}H${face}l11 8H${left}Z" fill="#fff1cb" stroke="${MARKET_LIGHT.outline}" stroke-width="1.3" stroke-linejoin="round"/>
    <path d="M${face} ${top + 10}h11v12l-11 5Z" fill="${accent}" stroke="${MARKET_LIGHT.outline}" stroke-width="1.3" stroke-linejoin="round"/>
    <rect x="${left}" y="${top + 5}" width="${width - 10}" height="16" rx="4" fill="${accent}" stroke="${MARKET_LIGHT.outline}" stroke-width="1.3"/>
    <path d="M${left + 6} ${top + 8}H${face - 5}" stroke="${MARKET_LIGHT.highlight}" stroke-opacity=".68" stroke-width="1.4" stroke-linecap="round"/>
    <text text-anchor="middle" y="${top + 15.5}" font-size="10" font-weight="900" letter-spacing=".8" fill="#805447" data-artwork-text="true">${title}</text>
  </g>`;
}

/** The rows share the same horizontal front, recessed back and raised front lip. */
function marketShelfCarcase(
  artwork: MarketShelfArtwork,
  ledges: readonly number[],
  includeHeader = true,
): string {
  const { width, height } = artwork;
  const left = -width / 2;
  const right = width / 2;
  const face = right - 10;
  const top = -height;
  const rowStart = left + 8;
  const rowEnd = face - 6;
  const ledgeArt = ledges.map(y => `<g pointer-events="none">
    <path d="M${rowStart} ${y}H${rowEnd}l6 5H${rowStart - 4}Z" fill="#FFD7A3" stroke="#DAA071" stroke-width="1.1" stroke-linejoin="round"/>
    <path d="M${rowStart - 4} ${y + 5}H${rowEnd + 6}v5H${rowStart - 4}Z" fill="#E7AA75"/>
    <path d="M${rowStart} ${y + 5}H${rowEnd + 1}" stroke="#FFEBC4" stroke-width="1.6" stroke-linecap="round"/>
  </g>`).join('');
  return `
    ${marketGroundShadow(0, -2, width - 4, 17, .13)}
    <path d="M${face} ${top + 11}l11 7v${height - 38}l-11 13Z" fill="#E7AF80" stroke="#D39B71" stroke-width="1.5" stroke-linejoin="round"/>
    <path d="M${face + 6} ${top + 28}v${height - 44}" stroke="#F9CD9D" stroke-width="1.2" stroke-linecap="round"/>
    <rect x="${left + 3}" y="${top + 10}" width="${width - 15}" height="${height - 14}" rx="5" fill="#F3C899" stroke="#D39B71" stroke-width="1.6"/>
    <rect x="${rowStart}" y="${top + 26}" width="${rowEnd - rowStart}" height="${height - 35}" rx="3" fill="#FFE0B7"/>
    <path d="M${rowStart} ${top + 27}H${rowEnd}v5H${rowStart}ZM${rowEnd - 4} ${top + 29}h4v${height - 42}h-4Z" fill="#D19A72" opacity=".31"/>
    ${ledgeArt}
    <path d="M${left + 8} -8v6m${width - 32} -6v6" stroke="#D6996D" stroke-width="6" stroke-linecap="round"/>
    ${includeHeader ? marketShelfHeader(artwork) : ''}`;
}

export function renderProduceIslandSVG(opts: MarketShelfArtwork): string {
  return `<g data-asset-id="market.fixture.produce_island">
    ${marketShelfCarcase({ ...opts, accent: '#ACE7CE' }, [-48, -6])}
  </g>`;
}

function sample(it: { skuId: string; icon: string }, x: number, y: number): string {
  return `<g transform="translate(${x} ${y})" pointer-events="none">
    <g transform="translate(-16 -19) scale(.68)">${renderSkuProduct(it.skuId, it.icon)}</g>
  </g>`;
}

export function renderChillerCabinetSVG(opts: {
  assetId: string;
  titleEn: string;
  accent: string;
  frosty?: boolean;
  open?: boolean;
  width: number;
  height: number;
  rowY: readonly [number, number];
}): string {
  const half = opts.width / 2;
  const top = -opts.height;
  const right = half - 8;
  const left = -half;
  const insideLeft = left + 8;
  const insideRight = right - 8;
  const windowTop = top + 24;
  const width = insideRight - insideLeft;
  const frameBottom = -14;
  const glassOpacity = opts.open ? .035 : .11;
  const coldBack = opts.frosty ? '#A7D9EA' : '#B5E2DF';
  const shelves = [...new Set(opts.rowY)].map((y, row) => {
    const floor = Math.min(frameBottom + 1, y + 13);
    const count = row === 0 ? 3 : 2;
    const step = 68;
    const compartments = Array.from({ length: count }, (_, slot) => {
      const x = (slot - (count - 1) / 2) * step;
      const span = step / 2 - 3;
      return `<g transform="translate(${x} ${floor})" data-cold-compartment="">
        <path d="M${-span + 5} -26h${span * 2 - 9}v18h${9 - span * 2}Z" fill="#C7EDE6" stroke="#A3D8D1" stroke-width=".9"/>
        <path d="M${-span + 5} -26l-4 3v23l4 -9Zm${span * 2 - 9} 0l4 3v23l-4 -9Z" fill="#9AD6CE"/>
        <path d="M${5 - span} -9h${span * 2 - 9}l4 9H${1 - span}Z" fill="#E2FBF4" stroke="#A9DCCE" stroke-width="1.1"/>
        <path d="M${6 - span} -19h${span * 2 - 12}M${6 - span} -16h${span * 2 - 12}M${9 - span} -6l-2 5m${span - 11} -5v5m${span - 10} -5l2 5"
          fill="none" stroke="#83C6BD" stroke-opacity=".54" stroke-width=".9" stroke-linecap="round"/>
      </g>`;
    }).join('');
    return `${compartments}
      <path d="M${insideLeft} ${floor}H${insideRight}v4H${insideLeft}Z" fill="#9CDAD0"/>
      <path d="M${insideLeft + 2} ${floor + 1}H${insideRight - 2}" stroke="#f1ffff" stroke-width="1.5" stroke-linecap="round"/>`;
  }).join('');
  const glass = (x: number, id: string) => {
    const faceWidth = width / 2 - 2;
    const paneX = opts.open ? x + faceWidth - 12 : x;
    const paneWidth = opts.open ? 11 : faceWidth;
    return `<clipPath id="${id}"><rect x="${paneX}" y="${windowTop}" width="${paneWidth}" height="${frameBottom - windowTop}" rx="4"/></clipPath>
      <g data-chiller-glass="" clip-path="url(#${id})">
        <path d="M${paneX + 30} ${windowTop - 3}h12l-31 78h-11Zm38 0h5l-30 78h-5Z" fill="#fff" opacity="${glassOpacity}"/>
        <path d="M${paneX + 3} ${windowTop + 3}v${frameBottom - windowTop - 5}" fill="none" stroke="#fff" stroke-width="1.3" opacity="${glassOpacity}"/>
      </g>
      <rect x="${paneX}" y="${windowTop}" width="${paneWidth}" height="${frameBottom - windowTop}" rx="3" fill="none" stroke="#A6E0DB" stroke-width="${opts.open ? .9 : .65}" stroke-opacity=".55"/>`;
  };
  return scopeIds(`<g data-asset-id="${opts.assetId}" data-open="${Boolean(opts.open)}" pointer-events="none" stroke-linejoin="round">
    ${marketGroundShadow(0, 0, opts.width, 18, .12)}
    <defs><linearGradient id="chiller-led" x2="0" y2="1">
      <stop stop-color="#a9edfa" stop-opacity=".86"/><stop offset="1" stop-color="#ebfbfd" stop-opacity="0"/>
    </linearGradient></defs>
    <path d="M${right} ${top + 9}L${half} ${top + 3}v${opts.height - 12}l-8 8Z" fill="#62BBA8" stroke="#55A69B" stroke-width="1.25"/>
    <path d="M${right + 4} ${top + 11}v${opts.height - 25}" stroke="#B0E7D8" stroke-width="1.35" stroke-linecap="round"/>
    <rect x="${left}" y="${top + 8}" width="${right - left}" height="${opts.height - 11}" rx="5" fill="#88D8C8" stroke="#55A69B" stroke-width="1.6"/>
    <path d="M${left + 8} ${top}H${half - 4}l4 3l-8 6H${left}Z" fill="#D6F4E7" stroke="#83C9B8" stroke-width="1.3"/>
    <path d="M${left + 10} ${top + 2}H${half - 11}" stroke="#f2fff2" stroke-width="1.4" stroke-linecap="round"/>
    <rect x="${insideLeft}" y="${windowTop}" width="${width}" height="${frameBottom - windowTop}" rx="4" fill="${coldBack}" stroke="#70AEA8" stroke-width="1.25"/>
    <path d="M${insideLeft + 6} ${windowTop + 9}H${insideRight - 6}v${frameBottom - windowTop - 18}H${insideLeft + 6}Z" fill="#E9F9F3"/>
    <path d="M${insideLeft} ${windowTop + 1}l6 8v${frameBottom - windowTop - 12}l-6 7ZM${insideRight} ${windowTop + 1}l-6 8v${frameBottom - windowTop - 12}l6 7Z" fill="#98CFC6" opacity=".52"/>
    <rect x="${insideLeft + 2}" y="${windowTop + 3}" width="${width - 4}" height="19" rx="4" fill="url(#chiller-led)"/>
    <path d="M${insideLeft + 5} ${windowTop + 7}H${insideRight - 5}" stroke="#a6d8e9" stroke-width="5" stroke-linecap="round"/>
    <path d="M${insideLeft + 7} ${windowTop + 7}H${insideRight - 7}" stroke="#e4faff" stroke-width="2" stroke-linecap="round"/>
    ${shelves}
    ${glass(insideLeft + 1, 'coldPaneA')}${glass(insideLeft + width / 2 + 1, 'coldPaneB')}
    ${opts.open
      ? `<path d="M-9 -61v14m${insideRight - 6} -14v14" stroke="#6BBEAD" stroke-width="2.8" stroke-linecap="round"/>`
      : '<path d="M-14 -59v13M3 -59v13" stroke="#72C3B2" stroke-width="3.4" stroke-linecap="round"/><path d="M-14.7 -58v11M2.3 -58v11" stroke="#e2f5ec" stroke-width="1.1" stroke-linecap="round"/>'}
    <path d="M${insideLeft + 2} -8H${insideRight - 1}V-3H${insideLeft + 2}Z" fill="#68B8A9" opacity=".65"/>
    <path d="M${insideLeft + 6} -6H${insideRight - 9}m${19 - width} 2h${width - 21}" stroke="#377e74" stroke-width="1.3"
      stroke-dasharray="${Math.floor((width - 39) / 4)} 7" stroke-linecap="round"/>
    <path d="M${left + 9} -5v3m${right - left - 20} -3v3" stroke="#64B3A3" stroke-width="5" stroke-linecap="round"/>
    <rect x="${left + 5}" y="${top + 10}" width="${right - left - 10}" height="15" rx="3" fill="${opts.accent}" stroke="#ecf1dd" stroke-width="1.1"/>
    <text y="${top + 21}" text-anchor="middle" font-size="9.6" font-weight="850" letter-spacing=".65" fill="#fff9ea" data-artwork-text="true">${opts.titleEn.replaceAll('&', '&amp;')}</text>
    <circle cx="${right - 5}" cy="-6" r="2.1" fill="${opts.open ? '#ffd396' : '#d1f0cc'}"/>
  </g>`, svgUid());
}

export function renderGroceryShelfSVG(opts: MarketShelfArtwork & {
  items?: ReadonlyArray<{ skuId: string; icon: string }>;
}): string {
  const slots = opts.items?.map((it, i, items) => sample(it, (i - (items.length - 1) / 2) * opts.width * .282, -39)).join('') ?? '';
  const row = MARKET_SHELF_ROWS.shelf_grocery[0];
  const step = row.step * opts.width / MARKET_STATION_LAYOUT.shelf_grocery.width;
  const liners = ['#FFEABF', '#FFF4D6', '#FFDAAA', '#DCEDE6'];
  const bins = row.slots.map((_sku, i) => {
    const x = (i - (row.slots.length - 1) / 2) * step;
    const half = step / 2 - 2;
    return `<g transform="translate(${x} ${row.y})" data-market-grocery-bin="" pointer-events="none" stroke-linejoin="round">
      <path d="M${-half} -29h${half * 2}V13H${-half}Z" fill="#E6A775" stroke="#CE946A" stroke-width="1.3"/>
      <path d="M${7 - half} -23H${half - 10}V-4H${7 - half}Z" fill="#DCA06F"/>
      <path d="M${-half + 2} -26L${7 - half} -23V-4l-5 11Z" fill="#CC8D62" stroke="#E9B07D" stroke-width="1.05"/>
      <path d="M${half - 2} -26l-8 3v19l8 11Z" fill="#DFA874" stroke="#F5C593" stroke-width="1.1"/>
      <path d="M${7 - half} -9H${half - 10}l8 17H${2 - half}Z" fill="${liners[i]}" stroke="#E5B683" stroke-width="1.2"/>
      <path d="M${9 - half} -8l-2 7 4 -1m${half * 2 - 29} -6l4 6 -6 -1M${7 - half} 5H${half - 7}"
        fill="none" stroke="#fff1ce" stroke-width="1.3" stroke-linecap="round"/>
      <path d="M${-half} -29h${half * 2}l-3 4H${3 - half}Z" fill="#FFD6A0" stroke="#D39B75" stroke-width="1.1"/>
      <path d="M${-half} 5h${half * 2}v11h-${half * 2}Z" fill="#F3BB8A" stroke="#D89D72" stroke-width="1.2"/>
      <path d="M${3 - half} 6H${half - 3}M${5 - half} 13h10m${half * 2 - 28} -3h8" stroke="#FFE0AF" stroke-width="1.3" stroke-linecap="round"/>
      <path d="M${half - 1} -24V4" stroke="#FFE0B7" stroke-width="1.2"/>
    </g>`;
  }).join('');
  const decorPedestals = opts.items
    ? opts.items
        .map((_it, i, arr) => {
          const x = (i - (arr.length - 1) / 2) * opts.width * 0.282;
          return `<g transform="translate(${x} -22)" pointer-events="none">
            <rect x="-26" y="-8" width="52" height="32" rx="4" fill="#FBE2BF" stroke="#D39B71" stroke-width="1.2"/>
            <rect x="-22" y="-3" width="44" height="10" rx="2.5" fill="#FFF3DC"/>
            <circle cx="0" cy="14" r="3" fill="#E39D73"/>
          </g>`;
        })
        .join('')
    : '';
  return `<g data-asset-id="market.fixture.grocery_shelf">
    ${marketShelfCarcase(opts, [-27], false)}
    ${opts.items ? `${decorPedestals}${slots}` : bins}
    ${opts.items ? '' : `<g data-market-sewing-handle="">
      <rect x="-85" y="-18" width="170" height="22" rx="7" fill="#ffe4be" stroke="#af744b" stroke-width="2"/>
      <path d="M-65 -8h16m98 0h16" stroke="#dd9474" stroke-width="5" stroke-linecap="round"/>
      <text x="0" y="-3" font-size="12" font-weight="bold" fill="#873e48" text-anchor="middle">Sewing 缝纫</text></g>`}
    ${marketShelfHeader(opts)}
  </g>`;
}

const checkoutStation = MARKET_STATION_LAYOUT.checkout_counter;
const checkoutEdge = checkoutStation.width / 2;
const checkoutWorktop = '#FFF3E0';
const checkoutOutline = '#D89668';

/** 凹字形收银台的后层（sortY = 224，排在老板与收银员脚点 252 之前）：防疲劳地垫 + 两侧回折台背板 */
export function renderCheckoutRearRimSVG(): string {
  return `<g data-market-checkout-rear-rim="" pointer-events="none" stroke-linejoin="round">
    <rect x="-86" y="-88" width="170" height="34" rx="8" fill="#E6F6EE" stroke="#9ED1BD" stroke-width="1.4"/>
    <path d="M-78 -82h154" stroke="#F8FFFB" stroke-width="1.8" stroke-linecap="round"/>
    <rect x="${-checkoutEdge}" y="-102" width="26" height="44" rx="4" fill="#F4C7C3" stroke="#C87172" stroke-width="1.5"/>
    <rect x="${-checkoutEdge + 3}" y="-104" width="22" height="10" rx="3" fill="${checkoutWorktop}" stroke="${checkoutOutline}" stroke-width="1.3"/>
    <rect x="${checkoutEdge - 28}" y="-102" width="28" height="44" rx="4" fill="#F4C7C3" stroke="#C87172" stroke-width="1.5"/>
    <rect x="${checkoutEdge - 26}" y="-104" width="26" height="10" rx="3" fill="${checkoutWorktop}" stroke="${checkoutOutline}" stroke-width="1.3"/>
    <rect x="${-checkoutEdge + 18}" y="-98" width="176" height="8" rx="4" fill="${checkoutWorktop}" stroke="${checkoutOutline}" stroke-width="1.2" opacity=".72"/>
  </g>`;
}

/** 凹字形 U 槽前柜台（sortY = 320）：左侧传送带（商品从左向右滚动）→ 中间收银凹槽（老板/收银员站在里面，前板下凹露出腿脚）→ 右侧扫码台 + POS 支付机 + 顾客显示屏 */
export function renderCheckoutLaneSVG(opts: {
  scannerActive?: boolean;
  laneNum?: number;
  separateRearRim?: boolean;
} = {}): string {
  const { at } = checkoutStation;
  const { conveyor, notch, pos, display } = MARKET_CHECKOUT_PARTS;
  const { scanner } = MARKET_CHECKOUT_WORKSPACE;
  const edge = checkoutEdge;
  const beltX0 = conveyor.x0 - at.x;
  const beltEnd = pos.x - at.x + 18;
  const beltW = beltEnd - beltX0;
  const beltSurfaceY = conveyor.surfaceY - at.y; // 239 - 320 = -81
  const notchL = notch.x0 - at.x; // -16
  const notchR = notch.x1 - at.x; // +38
  const posX = pos.x - at.x; // 62
  const dispX = display.x - at.x; // 92
  const scanX = scanner.x - at.x; // 18
  const scanY = scanner.y - at.y; // 与 MARKET_CHECKOUT_WORKSPACE.scanner 同源（当前 -81，等于 beltSurfaceY）
  const beltClipId = `checkout-belt-${svgUid()}`;
  // 传送带条纹：比带宽多出两端各一条，场景按 slatPhase 平移这条 inner group 实现循环滚动（只改 transform）
  const slats: string[] = [];
  for (let x = beltX0 - 16; x <= beltEnd + 16; x += 16) {
    slats.push(`<line x1="${x}" y1="${beltSurfaceY - 3.5}" x2="${x}" y2="${beltSurfaceY + 3.5}" stroke="#A8D5DE" stroke-width="1.8" stroke-linecap="round" opacity=".85"/>`);
  }
  return `<g data-asset-id="market.fixture.checkout" stroke-linejoin="round">
    ${marketGroundShadow(0, 1, edge * 2 + 6, 22, .14)}
    ${opts.separateRearRim ? '' : renderCheckoutRearRimSVG()}
    <g data-market-checkout-notch="">
      <path d="M${notchL} -65H${notchR}V0Q${notchR} 0 ${notchR - 8} 0H${notchL + 8}Q${notchL} 0 ${notchL} -65Z" fill="#E9B4A8" stroke="#C87172" stroke-width="1.5"/>
      <rect x="${notchL + 3}" y="-63" width="${notchR - notchL - 6}" height="8" rx="3" fill="#D98D8A" opacity=".6"/>
      <path d="M${notchL + 3} -42H${notchR - 3}" stroke="#F8CEC7" stroke-width="2" stroke-linecap="round"/>
    </g>
    <g data-market-checkout-front="">
      <path d="M${-edge + 2} -76H${notchL}V-65H${notchL + 0.1}V0H${-edge + 10}Q${-edge + 2} 0 ${-edge + 2} -7Z" fill="#F4A3A0" stroke="#C87172" stroke-width="1.6"/>
      <path d="M${notchR} -65H${notchR}V-76H${edge - 2}V-7Q${edge - 2} 0 ${edge - 10} 0H${notchR}V-65Z" fill="#F4A3A0" stroke="#C87172" stroke-width="1.6"/>
    </g>
    <path d="M${-edge + 10} -17H${notchL - 4}" stroke="#FFD8D6" stroke-width="2" stroke-linecap="round" opacity=".75"/>
    <path d="M${notchR + 4} -17H${edge - 10}" stroke="#FFD8D6" stroke-width="2" stroke-linecap="round" opacity=".75"/>
    <g transform="translate(${(-edge + notchL) / 2} 0)">
      <rect x="-36" y="-46" width="72" height="20" rx="6" fill="#FFE2DF" stroke="#D58A86" stroke-width="1.35"/>
      <path d="M-30 -42H30" stroke="#FFF9F4" stroke-width="1.5" stroke-linecap="round"/>
      <text x="0" y="-32.5" text-anchor="middle" font-size="9.5" font-weight="900" letter-spacing=".9" fill="#974B6A"
        data-artwork-text="true">CHECKOUT${opts.laneNum && opts.laneNum > 1 ? ` ${opts.laneNum}` : ''}</text>
    </g>
    <rect data-market-checkout-worktop="" x="${-edge}" y="-88" width="${notchL - (-edge)}" height="14" rx="4" fill="${checkoutWorktop}" stroke="${checkoutOutline}" stroke-width="1.6"/>
    <rect data-market-checkout-worktop="right" x="${notchR}" y="-88" width="${edge - notchR}" height="14" rx="4" fill="${checkoutWorktop}" stroke="${checkoutOutline}" stroke-width="1.6"/>
    <path d="M${notchR + 5} -84H${edge - 5}" stroke="#FFFFFF" stroke-width="1.7" stroke-linecap="round"/>
    <g data-market-conveyor="">
      <rect x="${beltX0}" y="${beltSurfaceY - 5}" width="${beltW}" height="10" rx="3.5" fill="#597682" stroke="#3E5C68" stroke-width="1.4"/>
      <clipPath id="${beltClipId}"><rect x="${beltX0 + 2}" y="${beltSurfaceY - 4.5}" width="${beltW - 4}" height="9" rx="2.5"/></clipPath>
      <g clip-path="url(#${beltClipId})"><g data-market-belt-slats="">${slats.join('')}</g></g>
      <path d="M${beltX0 + 3} ${beltSurfaceY + 4.5}H${beltEnd - 3}" stroke="#8FC3CF" stroke-width="1.2" opacity=".7"/>
    </g>
    <g data-market-belt-items="" pointer-events="none"></g>
    <g transform="translate(${scanX} ${scanY})" data-market-scan-pad="">
      <rect x="-9" y="-5" width="18" height="9" rx="2.5" fill="#fbeaca" stroke="#C99C88" stroke-width="1.2"/>
      <rect x="-6.5" y="-3" width="13" height="5.5" rx="1.4" fill="${opts.scannerActive ? '#74dbc1' : '#6D91A4'}"/>
      <path d="M-4 0H4" stroke="${opts.scannerActive ? '#c52e3d' : '#a6ccc3'}" stroke-width="1.4" stroke-linecap="round"/>
      <rect data-market-checkout-success="" opacity="0" x="-15" y="-7" width="30" height="14" rx="3" fill="#75e4b5" fill-opacity=".28" stroke="#4cbc88" stroke-width="2"/>
    </g>
    <g data-market-pos-terminal="" transform="translate(${posX} -88)" stroke-linejoin="round">
      <rect x="-8" y="-4" width="16" height="4" rx="2" fill="#7AA8B8" stroke="#557F8E" stroke-width="1.2"/>
      <path d="M-3 -4V-13H3V-4Z" fill="#9CC8D6" stroke="#557F8E" stroke-width="1.2"/>
      <g transform="translate(0 -22) rotate(-10)">
        <rect x="-14" y="-12" width="28" height="21" rx="4" fill="#EAF7FB" stroke="#5B8B9B" stroke-width="1.6"/>
        <rect x="-10.5" y="-8.5" width="21" height="13" rx="2" fill="#BFF3E4" stroke="#6EC4AC" stroke-width=".8"/>
        <text x="0" y="0.5" text-anchor="middle" font-size="6.5" font-weight="900" fill="#25735E" data-market-pos-amount="" data-artwork-text="true">¥0</text>
      </g>
      <path d="M-10 -4l2 -4M10 -4l-2 -4" stroke="#557F8E" stroke-width="1.2"/>
    </g>
    <g data-market-pos-display="" transform="translate(${dispX} -88)" stroke-linejoin="round">
      <rect x="-6" y="-2" width="12" height="3.5" rx="1.5" fill="#E3A76F" stroke="#B87B4E" stroke-width="1.1"/>
      <rect x="-1.8" y="-22" width="3.6" height="20" rx="1.5" fill="#F3C89D" stroke="#B87B4E" stroke-width="1.1"/>
      <g transform="translate(0 -31) rotate(5)">
        <rect x="-15" y="-11" width="30" height="20" rx="4" fill="#FFF4D6" stroke="#D89A4B" stroke-width="1.6"/>
        <rect x="-11.5" y="-7.5" width="23" height="13" rx="2" fill="#FFFDF6" stroke="#F0C57D" stroke-width=".8"/>
        <path d="M-6 0l3 3 7 -6" fill="none" stroke="#3BB38A" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
      </g>
    </g>
    <rect x="${-edge + 1}" y="-88" width="24" height="10" rx="3" fill="#FFE6C2" stroke="${checkoutOutline}" stroke-width="1.2"/>
  </g>`;
}

export function renderPickupSVG(count: number): string {
  return `<g data-asset-id="market.fixture.pickup">
    <rect x="-43" y="-21" width="86" height="23" rx="5" fill="#F5BD94" stroke="#CD8B69" stroke-width="2"/>
    <path d="M-39 -6H39M-38 -22V-53M38 -22V-53" fill="none" stroke="#D18D6A" stroke-width="3"/>
    <rect x="-47" y="-24" width="94" height="9" rx="4" fill="#FFE3AA" stroke="#CD8B69" stroke-width="2"/>
    <rect x="-46" y="-66" width="92" height="17" rx="6" fill="#D77D92" stroke="#fff3cf" stroke-width="2"/>
    <text y="-54" text-anchor="middle" font-size="9.5" font-weight="900" fill="#fff" data-artwork-text="true">PICKUP${count > 0 ? ` (${count})` : ''}</text>
    ${count > 0 ? '<path d="M-6 -37Q-6 -52 0 -52Q6 -52 6 -37" stroke="#8b5f43" fill="none" stroke-width="2"/><path d="M-11 -40H11L14 -25H-14Z" fill="#8ADAC0" stroke="#3f8474" stroke-width="2"/><path d="M-4 -34L0 -30L6 -36" stroke="#fff" fill="none" stroke-width="2"/>' : parcel(0, -35)}
  </g>`;
}

function parcel(x: number, y: number): string {
  return `<g transform="translate(${x} ${y})">
    <rect x="-14" y="-11" width="28" height="22" rx="2" fill="#e8aa68" stroke="#9c643e" stroke-width="1.6"/>
    <path d="M-13 -9H13M-3 -10H3V-2L0 -4L-3 -2Z" fill="#fff0bb" stroke="#ffdd98" stroke-width="2"/>
    <rect x="1" y="1" width="10" height="7" rx="1" fill="#fff6d8"/>
    <path d="M3 3V6M5 3V6M8 3V6" stroke="#776b60" stroke-width="1"/>
  </g>`;
}

export function renderWarehouseRackSVG(opts: { boxCount?: number } = {}): string {
  const boxes = Math.max(0, Math.min(6, opts.boxCount ?? 4));
  const boxSvg = Array.from({ length: boxes }, (_, i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    return `<g transform="translate(${-79 + col * 79} ${-77 + row * 43}) scale(${col === 1 ? 1.23 : 1.5})">${parcel(0, 0)}</g>`;
  }).join('');
  return `<g data-asset-id="market.fixture.warehouse_rack" stroke-linejoin="round">
    ${marketGroundShadow(0, -7, 266, 24)}
    <path d="M126 -105l12 7v86L126 -1Z" fill="#79B9A5" stroke="#64AB98" stroke-width="1.6"/>
    <rect x="-135" y="-111" width="261" height="105" rx="5" fill="#A9DEC9" stroke="#70B6A3" stroke-width="1.8"/>
    <rect x="-126" y="-96" width="244" height="85" rx="3" fill="#DFF0D1"/>
    <path d="M-126 -96h244v8h-244Zm0 43h244v7h-244Z" fill="#A4D4BA" opacity=".7"/>
    <path d="M-131 -7v5m254 -5v5" stroke="#74B19F" stroke-width="7" stroke-linecap="round"/>
    ${boxSvg}
    ${[-61, -18].map(y => `<path d="M-126 ${y}H118l6 4H-131Z" fill="#C0E7D0" stroke="#7DBAA4" stroke-width="1.1"/>
    <path d="M-131 ${y + 4}H124v6H-131Z" fill="#94CEB6" stroke="#74B39F" stroke-width="1.1"/>`).join('')}
    <path d="M-136 -111l7 -6h251l15 7H125Z" fill="#D4F1DD" stroke="#7DBAA4" stroke-width="1.4"/>
    <path d="M-130 -108H121" stroke="#e6ecd6" stroke-width="1.8"/>
    <text x="0" y="-100" text-anchor="middle" font-size="8.5" font-weight="900" letter-spacing=".6" fill="#469D88" data-artwork-text="true">STOCK ROOM</text>
  </g>`;
}

export function renderHandTruckSVG(): string {
  return `<g data-asset-id="market.fixture.trolley">
    <rect x="-26" y="-16" width="52" height="10" rx="4" fill="#8CD9F3" stroke="#69AEC7" stroke-width="2"/>
    <path d="M-24 -16 L-24 -52 L-16 -52" fill="none" stroke="#69AEC7" stroke-width="3.6" stroke-linecap="round"/>
    ${parcel(2, -28)}
    <circle cx="-16" cy="-4" r="5" fill="#737FA1"/><circle cx="16" cy="-4" r="5" fill="#737FA1"/>
  </g>`;
}

export function renderDiningTableSetSVG(opts: { foodIcon?: string } = {}): string {
  return `<g data-asset-id="market.fixture.dining_table" stroke-linejoin="round" stroke-linecap="round">
    ${[-1, 1].map(sign => `<g transform="translate(${sign * 45} 0)">
      ${marketGroundShadow(0, -1, 24, 6, .12)}
      <rect x="-8.5" y="-16" width="4.5" height="15" rx="2" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.4"/>
      <rect x="4" y="-16" width="4.5" height="15" rx="2" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.4"/>
      <rect x="-12" y="-48" width="24" height="28" rx="9" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.6"/>
      <path d="M-7 -41Q-7 -44 -2 -44H3" fill="none" stroke="${HOME_STYLE.white}" stroke-width="2" opacity=".76"/>
      <rect x="-14" y="-23" width="28" height="10" rx="5" fill="${HOME_STYLE.pink.fill}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1.5"/>
      <line x1="-8" y1="-19.5" x2="8" y2="-19.5" stroke="${HOME_STYLE.white}" stroke-width="1.5" opacity=".72"/>
    </g>`).join('')}
    ${marketGroundShadow(0, -1, 56, 10, .14)}
    <rect x="-5.5" y="-28" width="11" height="22" rx="4" fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.6"/>
    <ellipse cx="0" cy="-4.5" rx="18" ry="5" fill="${HOME_STYLE.wood.light}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.6"/>
    <line x1="-9" y1="-5.5" x2="9" y2="-5.5" stroke="${HOME_STYLE.white}" stroke-width="1.4" opacity=".68"/>
    <path d="M-32 -38c2 -9 15 -14 32 -14s30 5 32 14v4C32 -25 18 -20 0 -20s-32 -5 -32 -14Z"
      fill="${HOME_STYLE.wood.mid}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.6"/>
    <ellipse cx="0" cy="-38" rx="32" ry="13" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.6"/>
    <path d="M-23 -42Q-12 -48 10 -46" fill="none" stroke="${HOME_STYLE.gold.light}" stroke-width="2.6" opacity=".88"/>
    ${opts.foodIcon ? `<ellipse cx="0" cy="-36" rx="12" ry="5" fill="${HOME_STYLE.wood.shade}" opacity=".28"/>
      <ellipse cx="0" cy="-37.5" rx="12" ry="5" fill="#FFFDF7" stroke="${HOME_STYLE.pink.mid}" stroke-width="1.2"/>
      <text x="0" y="-37" text-anchor="middle" font-size="14">${opts.foodIcon}</text>` : `<g transform="translate(0 -40)" pointer-events="none">
      <ellipse cx="0" cy="3" rx="7" ry="2.4" fill="${HOME_STYLE.wood.shade}" opacity=".16"/>
      <path d="M-4.5 -4H4.5l1 3q0 5-5.5 5t-5.5-5Z" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.aqua}" stroke-width="1.2"/>
      <path d="M-1 -5l-2-7m3 6l3-5" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.2"/>
      ${petalBlossom(-3, -12, 3.2, HOME_STYLE.pink.mid, HOME_STYLE.pink.stroke)}
      ${petalBlossom(4, -10.5, 2.9, HOME_STYLE.gold.fill, HOME_STYLE.gold.stroke)}
    </g>`}
  </g>`;
}

/** 水线或水纹被人物、气泡挡住时，两侧仍可看到用水反馈。 */
function waterDrops(y: number): string {
  const drop = `<path d="M26 -7Q33 0 29 3Q26 6 23 3Q20 0 26 -7Z" fill="#43cafa" stroke="#1678ac" stroke-width="1.3"/>
    <path d="M25 -2L24.5 0M21 6Q26 9 31 6" stroke="#fff" stroke-width="1.6" stroke-linecap="round" fill="none"/>`;
  return `<g transform="translate(0 ${y})" pointer-events="none">${drop}<g transform="scale(-1 1)">${drop}</g></g>`;
}

export function renderWaterDispenserSVG(opts: { pouring?: boolean } = {}): string {
  return `<g data-asset-id="market.fixture.water_dispenser" stroke-linejoin="round">
    ${marketGroundShadow(0, -1, 38, 9, .14)}
    <rect x="-12" y="-82" width="24" height="29" rx="9" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.8"/>
    <path d="M-10.5 -72q5 -3 10.5 0t10.5 0v10q0 7 -7 7h-7q-7 0 -7 -7Z" fill="${HOME_STYLE.sky.mid}"/>
    <path d="M-7 -76v10" stroke="${HOME_STYLE.white}" stroke-opacity=".86" stroke-width="2.2" stroke-linecap="round" fill="none"/>
    <rect x="-17" y="-56" width="34" height="55" rx="9" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.9"/>
    <line x1="-11" y1="-53" x2="11" y2="-53" stroke="${HOME_STYLE.white}" stroke-width="2" stroke-linecap="round" opacity=".82"/>
    <path d="M-13 -46v28" stroke="${HOME_STYLE.white}" stroke-width="2.2" stroke-linecap="round" opacity=".75"/>
    <rect x="-12" y="-45" width="24" height="22" rx="6" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.3"/>
    <rect x="-9" y="-29" width="18" height="5" rx="2.5" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1"/>
    <circle cx="-5" cy="-40" r="3" fill="${HOME_STYLE.pink.mid}" stroke="${HOME_STYLE.pink.stroke}" stroke-width="1"/>
    <circle cx="5" cy="-40" r="3" fill="${HOME_STYLE.sky.mid}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1"/>
    <line x1="-10" y1="-8" x2="10" y2="-8" stroke="${HOME_STYLE.sky.fill}" stroke-width="2.4" stroke-linecap="round"/>
    ${sparkle4(0, -15, 2.5, HOME_STYLE.sky.mid)}
    ${opts.pouring ? `<line x1="5" y1="-37" x2="5" y2="-28" stroke="#38BDF8" stroke-width="3" stroke-linecap="round"/>${waterDrops(6)}` : ''}
  </g>`;
}

export function renderTrashBinSVG(): string {
  return `<g data-asset-id="market.fixture.trash_bin" stroke-linejoin="round">
    ${marketGroundShadow(0, -1, 32, 8, .13)}
    <path d="M-15 -34H15L12.5 -5Q12 0 7 0H-7Q-12 0 -12.5 -5Z" fill="${HOME_STYLE.mint.mid}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.8"/>
    <path d="M-9 -27l1.5 18" stroke="${HOME_STYLE.white}" stroke-width="2.2" stroke-linecap="round" opacity=".7"/>
    <rect x="-17" y="-41" width="34" height="8.5" rx="4.25" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.stroke}" stroke-width="1.7"/>
    <line x1="-11" y1="-38.5" x2="11" y2="-38.5" stroke="${HOME_STYLE.white}" stroke-width="1.8" stroke-linecap="round" opacity=".82"/>
    <circle cx="0" cy="-17" r="7" fill="${HOME_STYLE.gold.light}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="1.1"/>
    <path d="M-2 -15q-5 -4 6 -6q1 6 -6 6l-1 2" fill="${HOME_STYLE.leaf.mid}" stroke="${HOME_STYLE.leaf.deep}" stroke-width="1.1" stroke-linecap="round"/>
  </g>`;
}

/** 图10：无购物出口改为贴在地面上的导引贴纸（地板透视压扁，不挡点击；不再立木杆牌子） */
export function renderNoPurchaseExitSignSVG(): string {
  return `<g data-asset-id="market.fixture.no_purchase_sign">${renderFloorDecal({ text: 'NO-PURCHASE', subText: '无购物通道 →', tone: 'nocart', width: 122 })}</g>`;
}

export function renderRestroomFixtureSVG(opts: { kind: 'sink' | 'dryer'; active?: boolean }): string {
  if (opts.kind === 'sink') {
    return `<g data-asset-id="market.fixture.restroom_sink" stroke-linejoin="round">
      ${marketGroundShadow(0, -1, 52, 10, .14)}
      <ellipse cx="0" cy="-82" rx="19" ry="19" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.stroke}" stroke-width="2"/>
      <ellipse cx="0" cy="-82" rx="15.5" ry="15.5" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.3"/>
      <path d="M-7 -90L5 -78M-2 -93L8 -83" stroke="${HOME_STYLE.white}" stroke-width="2.1" stroke-linecap="round" opacity=".78"/>
      <path d="M0 -52V-62Q0 -67 -6 -65" fill="none" stroke="${HOME_STYLE.sky.trim}" stroke-width="3" stroke-linecap="round"/>
      <rect x="-18" y="-3" width="6" height="4" rx="2" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.2"/>
      <rect x="12" y="-3" width="6" height="4" rx="2" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.2"/>
      <rect x="-23" y="-39" width="46" height="37" rx="8" fill="${HOME_STYLE.mint.fill}" stroke="${HOME_STYLE.mint.aqua}" stroke-width="1.9"/>
      <rect x="-19" y="-33" width="16.5" height="25" rx="3.5" fill="${HOME_STYLE.mint.light}" stroke="${HOME_STYLE.mint.trim}" stroke-width="1.2"/>
      <rect x="2.5" y="-33" width="16.5" height="25" rx="3.5" fill="${HOME_STYLE.mint.light}" stroke="${HOME_STYLE.mint.trim}" stroke-width="1.2"/>
      <circle cx="-6" cy="-20.5" r="2.1" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1"/>
      <circle cx="6" cy="-20.5" r="2.1" fill="${HOME_STYLE.gold.mid}" stroke="${HOME_STYLE.gold.deep}" stroke-width="1"/>
      <path d="M-25 -52H25Q23 -36 0 -36Q-23 -36 -25 -52Z" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="2"/>
      <ellipse cx="0" cy="-52" rx="18" ry="4.5" fill="${HOME_STYLE.sky.light}" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.2"/>
      ${opts.active ? '<line x1="0" y1="-57" x2="0" y2="-49" stroke="#38BDF8" stroke-width="3.6" stroke-linecap="round"/>' : ''}
    </g>`;
  }
  return `<g data-asset-id="market.fixture.restroom_dryer" stroke-linejoin="round">
    ${marketGroundShadow(0, -1, 42, 9, .14)}
    <rect x="-20" y="-6" width="40" height="6" rx="3" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.6"/>
    <rect x="-12" y="-44" width="24" height="39" rx="6" fill="${HOME_STYLE.mint.light}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.6"/>
    <line x1="-6" y1="-34" x2="-6" y2="-13" stroke="${HOME_STYLE.white}" stroke-width="1.8" stroke-linecap="round" opacity=".75"/>
    <rect x="-18" y="-64" width="36" height="24" rx="9" fill="${HOME_STYLE.cream}" stroke="${HOME_STYLE.sky.stroke}" stroke-width="1.9"/>
    <line x1="-11" y1="-60" x2="11" y2="-60" stroke="${HOME_STYLE.white}" stroke-width="2" stroke-linecap="round" opacity=".86"/>
    <path d="M-11 -54H6m-17 4H6" stroke="${HOME_STYLE.sky.mid}" stroke-width="1.8" stroke-linecap="round"/>
    <circle cx="11" cy="-52" r="2.2" fill="${opts.active ? '#37B792' : '#81C5AF'}"/>
    <rect x="-10" y="-45" width="20" height="5" rx="2.5" fill="${HOME_STYLE.sky.fill}" stroke="${HOME_STYLE.sky.trim}" stroke-width="1.2"/>
    ${opts.active ? '<path d="M-8 -36 Q-4 -26 -8 -18 M0 -36 Q4 -26 0 -18 M8 -36 Q12 -26 8 -18" fill="none" stroke="#38BDF8" stroke-width="2" stroke-linecap="round"/>' : ''}
  </g>`;
}

/** 洗手台 / 烘手机的男女半区小配件（擦手巾 / 香薰花，男女半区色调区分） */
export function renderRestroomVanityExtra(gender: 'men' | 'women'): string {
  return gender === 'men'
    ? `<g data-stall-gender="men" transform="translate(24 -48)"><rect x="-6" y="-10" width="12" height="15" rx="3" fill="#B8EBDA" stroke="#4FA892" stroke-width="1.2"/><path d="M-3 -6H3" stroke="#FFFFFF" stroke-width="1.4" stroke-linecap="round"/></g>`
    : `<g data-stall-gender="women" transform="translate(-24 -52)"><path d="M-4 8H4L5 0H-5Z" fill="#FFC7DA" stroke="#D67C98" stroke-width="1.1"/><circle cx="-2" cy="-2" r="3" fill="#FF8FAB"/><circle cx="2.5" cy="-3" r="2.6" fill="#FFD166"/><circle cx="0" cy="-5.5" r="2.5" fill="#FFF"/></g>`;
}

// 缩略图和货架共用一份 48 × 48 商品原画。陈列时只画商品本身，避免方卡遮住货架。
const SKU_ART_PALETTE: Readonly<Record<string, { bg: string; stroke: string; shape: string }>> = {
  theme_1: { bg: '#ffebce', stroke: '#986040', shape: `<path d="M28 40C7 44 1 19 13 10C24 1 45 8 43 22C42 30 29 21 30 30Q35 38 28 40" fill="#ffe4a1"/><g stroke="none"><circle cx="15" cy="21" r="5" fill="#ec7860"/><circle cx="24" cy="14" r="4" fill="#6ebb79"/><circle cx="33" cy="16" r="4" fill="#699ece"/><circle cx="20" cy="32" r="4" fill="#ba77cc"/></g>` },
  furn_1: { bg: '#ffe2ec', stroke: '#984b65', shape: `<rect x="9" y="11" width="30" height="23" rx="7" fill="#f78e9b"/><rect x="6" y="24" width="36" height="12" rx="5" fill="#ffd9ad"/><path d="M10 34v4M38 34v4" stroke-width="4"/>` },
  bag_1: { bg: '#e6f9ef', stroke: '#458079', shape: `<rect x="18" y="4" width="12" height="10" rx="4" fill="none"/><rect x="9" y="9" width="30" height="32" rx="10" fill="#72c7ad"/><rect x="14" y="24" width="20" height="12" rx="4" fill="#ffce75"/><path d="M18 17H30" stroke="#fff7c9" stroke-width="4"/>` },
  apple: { bg: '#ffe2dc', stroke: '#b84249', shape: `<path d="M24 13C4 3 3 34 17 40Q21 42 24 39C43 47 47 4 24 13Z" fill="#f35950"/>
    <path d="M24 14Q21 8 26 5" fill="none" stroke="#835038" stroke-width="3"/><path d="M24 11Q27 1 38 5Q35 13 24 11" fill="#7abe43" stroke="#448643"/>
    <path d="M12 24Q12 17 18 17" fill="none" stroke="#ffcec0" stroke-width="4"/>` },
  pear: { bg: '#f4f7cc', stroke: '#779a32', shape: `<path d="M18 14Q24 4 31 15C31 22 42 25 39 34C36 45 11 45 9 33C8 26 15 23 18 14Z" fill="#c4df53"/><path d="M24 12L27 4" stroke="#936644" stroke-width="3"/><path d="M23 10Q20 1 11 5Q14 13 23 10" fill="#55ab50"/><path d="M14 31L18 26" stroke="#f8ffac" stroke-width="4"/>` },
  grape: { bg: '#eee4ff', stroke: '#70468e', shape: `<path d="M21 16Q21 9 28 4" fill="none" stroke="#588744" stroke-width="3"/><path d="M25 11Q31 2 41 11L35 16Z" fill="#82b748" stroke="#598d37"/>
    ${[[14,17],[24,16],[34,18],[18,26],[29,27],[24,36]].map(([x,y])=>`<circle cx="${x}" cy="${y}" r="6.4" fill="#a578d7"/><circle cx="${x - 2}" cy="${y - 2}" r="1.8" fill="#f1cdff" stroke="none"/>`).join('')}` },
  strawberry: { bg: '#ffe4ec', stroke: '#c13751', shape: `<path d="M7 19C9 7 39 7 41 19Q40 33 24 43Q9 35 7 19Z" fill="#fa5363"/><path d="M22 9L24 3L28 10L38 7L32 14L34 18L25 15L17 20L18 14L10 9Z" fill="#7cc957" stroke="#468a41"/><path d="M14 22v1m8 -2v1m10 -1v1M19 29v1m9 -1v1m-5 5v1" stroke="#ffe69a" stroke-width="3"/>` },
  banana: { bg: '#fff4bf', stroke: '#bb7b28', shape: `<path d="M6 23Q23 31 31 8L36 10Q31 38 8 30Z" fill="#ffde58"/><path d="M7 30Q31 34 34 8L39 10Q41 31 27 37Q15 42 7 34Z" fill="#ffd041"/><path d="M14 34Q30 35 36 19" stroke="#fff6a1" fill="none" stroke-width="3"/><path d="M33 7l7 2M6 30l2 5" stroke="#7e5131" stroke-width="4"/>` },
  carrot: { bg: '#ffead5', stroke: '#c16a26', shape: `<path d="M7 42Q10 27 21 12Q33 10 36 24Q27 35 7 42Z" fill="#ff9337"/><path d="M28 13L26 4M33 16L39 5M36 20L44 16" stroke="#4aa159" stroke-width="5"/><path d="M17 20l5 4m-9 4l4 3m9 -1l2 2" fill="none" stroke="#ffcf77" stroke-width="3"/>` },
  tomato: { bg: '#ffe8df', stroke: '#c64634', shape: `<ellipse cx="24" cy="27" rx="19" ry="15" fill="#ff5c3a"/><path d="M23 13L23 5L27 12L38 9L31 16L35 20L24 17L15 21L17 15L10 11Z" fill="#54aa49" stroke="#427c3b"/><path d="M10 28Q11 24 14 23" stroke="white" stroke-width="3.5" fill="none"/>` },
  cucumber: { bg: '#def8dd', stroke: '#2f8153', shape: `<path d="M7 33L31 6Q39 2 42 11Q43 16 38 22L16 42Q3 45 7 33Z" fill="#58b962"/><path d="M12 35L34 11" stroke="#b9ec6a" stroke-width="4"/><path d="M18 36l1 -1m8 -8l1 -1m5 -4l1 -1" stroke-width="3"/>` },
  potato: { bg: '#fff1c9', stroke: '#ae713b', shape: `<path d="M7 19Q10 7 23 10C43 10 49 37 30 39Q11 45 6 30Z" fill="#ebba70"/><path d="M11 22Q13 14 21 14" stroke="#ffe5a2" stroke-width="4" fill="none"/><path d="M18 29h1m8 -9h1m4 11h1" stroke-width="3"/>` },
  broccoli: { bg: '#d6f6cb', stroke: '#36834b', shape: `<path d="M18 42V30L9 22H38L29 31V42Z" fill="#a5d96a"/><path d="M13 29Q1 29 5 18Q6 12 14 13C16 1 32 1 34 13Q44 12 44 22Q43 30 34 29Q25 36 13 29" fill="#4db565"/><path d="M10 20Q12 16 17 18M20 14Q23 8 28 13" stroke="#acf17a" stroke-width="4" fill="none"/>` },
  bread: { bg: '#ffe7be', stroke: '#b16a37', shape: `<path d="M6 26C-1 3 43 4 43 21V33L34 40H8Z" fill="#d88b42"/><path d="M6 26Q1 15 17 15Q35 14 34 26V40H6Z" fill="#ffdf97"/><path d="M12 25Q14 19 23 22" fill="none" stroke="#fff6d7" stroke-width="4"/><path d="M20 11l5 4m4 -3l5 5" stroke="#ffe0a5" stroke-width="3"/>` },
  rice: { bg: '#fff3de', stroke: '#a46d4a', shape: `<path d="M12 6H36L34 13Q42 26 38 41H10Q6 27 14 13Z" fill="#fff6da"/><path d="M13 12H35M10 36H38" stroke="#e7654c" stroke-width="5"/><circle cx="24" cy="24" r="8" fill="#91bc76" stroke="none"/><path d="M18 24Q24 17 30 24Q24 33 18 24" fill="#fff" stroke="none"/>` },
  noodles: { bg: '#fff2c3', stroke: '#ad6839', shape: `<path d="M10 5H38L36 12V35L38 43H10L12 35V12Z" fill="#ffd369"/><path d="M17 10V38M24 10V38M31 10V38" stroke="#fff5ab" stroke-width="3"/><path d="M11 7H37M11 40H37" stroke="#e0673d" stroke-width="5"/><rect x="9" y="18" width="30" height="12" rx="2" fill="#538c7f"/><path d="M17 24H31" stroke="#fff2c3" stroke-width="3"/>` },
  flour: {
    bg: '#FFF4D6', stroke: '#7778a0',
    shape: `<path d="M14 7h20l-1 5q4 9 5 21l-2 7H12l-2-7q1-12 5-21Z" fill="#fff7db"/>
      <path d="M14 9h2m2 0h2m2 0h2m2 0h2m2 0h2m2 0h1M14 37h2m2 0h2m2 0h2m2 0h2m2 0h2m2 0h1" stroke="#b89364" stroke-width="1.2"/>
      <path d="M13 20q11 2 22 0l2 13q-13 2-26 0Z" fill="#86a9d8" stroke-width="1"/>
      <path d="M24 19v-7m0 5-3-3m3 1 3-3" fill="none" stroke="#be934c" stroke-width="1.35"/>
      <text x="24" y="30" text-anchor="middle" stroke="none" fill="#24384f" font-weight="900" font-size="8" data-artwork-text="true">Flour</text>`,
  },
  egg: { bg: '#fff1cf', stroke: '#ce8a4b', shape: `<ellipse cx="16" cy="24" rx="10" ry="15" fill="#ffdfac"/><ellipse cx="31" cy="25" rx="10" ry="15" fill="#fff9e7"/><path d="M11 21L13 17M26 21L28 17" stroke="#fff" stroke-width="4"/>` },
  chicken: { bg: '#ffead0', stroke: '#ab643d', shape: `<path d="M27 24L37 33Q45 31 43 38Q42 41 38 40Q34 47 30 41L31 37L21 29Z" fill="#fff9dc"/><path d="M30 13C14 -5 -6 22 12 33Q19 37 32 29Q37 21 30 13Z" fill="#ea9655"/><path d="M10 21Q12 13 18 13" fill="none" stroke="#ffd489" stroke-width="4"/>` },
  sausage: { bg: '#ffe1cf', stroke: '#ac4c3d', shape: `<path d="M7 29L3 36L12 35M34 12L40 5L43 14" fill="#db7150"/><path d="M7 26Q9 4 34 9Q44 15 35 20Q21 17 18 30Q9 37 7 26Z" fill="#ef8053"/><path d="M15 15L20 20M24 11L27 16" stroke="#ffcca3" stroke-width="3"/><path d="M22 34L35 24Q44 23 43 31L30 41Q21 45 22 34Z" fill="#de6548"/>` },
  pork: { bg: '#ffe1dc', stroke: '#b26158', shape: `<path d="M5 18L31 9L43 15V33L15 41L5 35Z" fill="#fc9d93"/><path d="M6 19L16 24L42 16M6 27L16 32L42 24" fill="none" stroke="#fff3d9" stroke-width="4"/><path d="M15 24V39" stroke="#d57368"/>` },
  beef: { bg: '#ffe1da', stroke: '#a23c41', shape: `<path d="M5 23C8 2 30 7 34 13S49 29 38 37Q29 43 21 38Q3 40 5 23Z" fill="#ffceae"/><path d="M10 23Q15 9 26 14Q43 26 34 33Q6 41 10 23" fill="#da5355"/><path d="M13 25Q20 17 29 26L32 31" fill="none" stroke="#ffb6ae" stroke-width="3"/><circle cx="19" cy="28" r="4" fill="#fff8df" stroke="none"/>` },
  fish: { bg: '#d8eef9', stroke: '#366890', shape: fish('#58b4da') },
  dried_fish: { bg: '#fff1ce', stroke: '#995f39', shape: fish('#e8b26b') },
  shrimp: { bg: '#ffe3d7', stroke: '#b74d34', shape: `<path d="M8 17C19 -1 48 11 38 31Q34 40 19 39L10 44L12 36L6 31L17 30Q28 35 29 24Q25 14 14 25Z" fill="#ff9161"/><path d="M21 9L22 19M34 14L28 21M39 25L30 26M34 35L27 31" stroke="#fff1c7" stroke-width="3"/><circle cx="14" cy="17" r="2" fill="#683e33"/>` },
  salmon: { bg: '#ffe4d4', stroke: '#ad6144', shape: `<path d="M5 29Q17 7 30 10L43 19V32L20 40L5 35Z" fill="#fe9066"/><path d="M6 30L19 35L42 25M15 19Q21 28 28 30M23 13Q27 21 37 25" stroke="#ffe4be" stroke-width="3" fill="none"/>` },
  crab: { bg: '#ffdfcd', stroke: '#b84933', shape: `<path d="M13 29L5 33M35 29L43 33M16 34L10 40M32 34L38 40" stroke-width="4"/><path d="M11 23Q0 21 4 9L9 14L14 7Q20 20 11 23M37 23Q48 21 44 9L39 14L34 7Q28 20 37 23" fill="#ff7650"/><ellipse cx="24" cy="28" rx="15" ry="10" fill="#fa6542"/><path d="M19 23V21M29 23V21" stroke="#5d4342" stroke-width="4"/>` },
  milk: { bg: '#dceffc', stroke: '#477998', shape: `<path d="M12 14L17 5H32L37 14V42H12Z" fill="#fffef2"/><path d="M12 14L17 5H32L27 14V42H12Z" fill="#80c7eb"/><path d="M12 15H37M17 6H32" stroke-width="3"/><path d="M20 20Q10 32 20 33Q29 32 20 20" fill="#fff" stroke="none"/>` },
  cheese: { bg: '#fff6bd', stroke: '#ce8434', shape: `<path d="M5 23L31 9L43 18V37L5 40Z" fill="#ffcd49"/><path d="M5 23L31 9L43 18Z" fill="#fff097"/><g fill="#e89b2d" stroke="none"><circle cx="15" cy="31" r="4"/><circle cx="31" cy="26" r="3"/><circle cx="36" cy="33" r="2"/></g>` },
  yogurt: { bg: '#ffe8eb', stroke: '#ba6074', shape: `<path d="M9 13H39L35 40H13Z" fill="#fffbf2"/><rect x="6" y="8" width="36" height="8" rx="4" fill="#f198af"/><path d="M12 33L15 39H34L36 33Z" fill="#ff93ae" stroke="none"/><circle cx="24" cy="26" r="5" fill="#f66570"/><path d="M23 22l4 -4" stroke="#59a34f" stroke-width="3"/>` },
  orange_juice: { bg: '#ffefbc', stroke: '#b47532', shape: bottle('#ffb539','#6baa44','#fff3a3') },
  bottled_water: { bg: '#daf4fd', stroke: '#4889b3', shape: bottle('#b4ecfa','#5c9fe7','#fff') },
};

function fish(color: string): string {
  return `<path d="M31 24L44 13V35Z" fill="${color}"/><path d="M12 17L22 9L29 16" fill="${color}"/>
    <ellipse cx="20" cy="25" rx="16" ry="11" fill="${color}"/><path d="M19 18Q24 25 19 32M26 20Q30 25 26 30" stroke="#fff5dc" stroke-width="3" fill="none"/>
    <circle cx="12" cy="24" r="2.6" fill="#354458" stroke="white"/>`;
}

function bottle(body: string, lid: string, label: string): string {
  return `<path d="M19 10H29V14Q36 16 36 23V39Q36 43 31 43H17Q12 43 12 39V23Q12 16 19 14Z" fill="${body}"/>
    <rect x="17" y="4" width="14" height="7" rx="2" fill="${lid}"/><path d="M13 24H35V34H13Z" fill="${lid}" stroke="none"/>
    <circle cx="24" cy="29" r="4" fill="${label}" stroke="none"/><path d="M17 22L19 18" stroke="#fff" stroke-width="3"/>`;
}

function skuArt(skuId: string) {
  return Object.hasOwn(SKU_ART_PALETTE, skuId) ? SKU_ART_PALETTE[skuId] : undefined;
}

function sewingArt(item: FashionMaterialItemDef): string {
  const fabric = `<path d="M6 12L30 5 43 13V33L20 43 6 34Z" fill="${item.color}"/>
    <path d="M7 13L20 21 42 13M20 21V43M7 26L20 34 42 25" fill="none"/>
    <path d="M11 12L20 17 34 12" fill="none" stroke="#fff" stroke-dasharray="2 3"/>`;
  const shape = item.id === 'thread_card' ?
    `<rect x="10" y="5" width="28" height="38" rx="5" fill="#fff1d7"/>
      <path d="M8 15H40V34H8Z" fill="${item.color}"/><path d="M8 19l32 5M8 28l32 3M40 18L8 24" stroke="#fff5da"/>`
    : item.id === 'trim_pack' ?
      `<rect x="7" y="8" width="34" height="33" rx="6" fill="#fce2eb"/>
      <path d="M7 16H41" stroke-dasharray="2 4"/><path fill="#fc9b81" d="M24 29Q8 13 12 34Q14 39 24 29Q40 13 36 34Q34 39 24 29"/>
      <circle cx="24" cy="28" r="4" fill="#ffdc84"/>`
      : item.id === 'wrap_sheet' ?
        `<path d="M8 31L30 6Q38 3 43 14L18 42Z" fill="${item.color}"/>
        <ellipse cx="13" cy="36" rx="8" ry="6" transform="rotate(41 13 36)" fill="#fffbec"/>
        <path d="M17 22l10 9M25 13l11 9" stroke="#fff" stroke-width="4"/>` : fabric;
  return `<g data-asset-id="${item.assetId}" stroke="#805575" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">${shape}</g>`;
}

export function renderSkuProduct(skuId: string, fallbackEmoji: string): string {
  const material = resolveFashionMaterial(skuId);
  if (material) return sewingArt(material);
  const art = skuArt(skuId);
  return art
    ? `<g stroke="${art.stroke}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round">${art.shape}</g>`
    : `<text x="24" y="31" text-anchor="middle" font-size="22">${fallbackEmoji}</text>`;
}

const SKU_FALLBACK_ICON: Readonly<Record<string, string>> = {
  apple: '🍎', pear: '🍐', grape: '🍇', strawberry: '🍓', banana: '🍌', milk: '🥛', cheese: '🧀', bread: '🍞', egg: '🥚', carrot: '🥕',
};

/**
 * 补货 / 手推车载货公共小组件：用真实商品矢量原画画一筐具体商品（绝不拿通用纸箱顶替）。
 * 局部原点 (0, 0) 是筐底中点；商品按后高前低排布，前排挡板自然压住商品下沿形成 2.5D 装载层次。
 */
export function renderSkuCargoCrate(
  skus: readonly string[],
  opts: { readonly scale?: number } = {},
): string {
  const list = skus.filter(Boolean).slice(0, 6);
  const frontRow = list.slice(0, 3);
  const backRow = list.slice(3, 6);
  const columns = Math.max(1, Math.max(frontRow.length, backRow.length));
  const cellW = 24;
  // renderSkuProduct 原画是 0..48 画布（中心 x≈24，多数商品底边 y≈40），必须先以 (-24, -40) 平移到局部原点再缩放，
  // 否则商品会右偏约 12u 且大半沉进前排挡板（y=-8..0）后面，肉眼只见空筐。
  const rowMarkup = (row: readonly string[], bottomY: number, scale: number) =>
    row.map((sku, i) => {
      const cx = (i - (row.length - 1) / 2) * (cellW + 2);
      return `<g data-cargo-sku="${sku}" transform="translate(${cx.toFixed(1)} ${bottomY.toFixed(1)}) scale(${scale})"><g transform="translate(-24 -40)">${renderSkuProduct(sku, SKU_FALLBACK_ICON[sku] ?? '🧺')}</g></g>`;
    }).join('');
  return `<g data-sku-cargo="true" transform="scale(${opts.scale ?? 1})" stroke-linejoin="round">
    <rect x="${-columns * 13 - 4}" y="-30" width="${columns * 26 + 8}" height="30" rx="4" fill="#F6D3A7" stroke="#B9824E" stroke-width="1.6"/>
    ${backRow.length ? rowMarkup(backRow, -11, 0.48) : ''}
    ${rowMarkup(frontRow, -3, 0.52)}
    <rect x="${-columns * 13 - 5}" y="-8" width="${columns * 26 + 10}" height="8" rx="3.5" fill="#FFE4BE" stroke="#B9824E" stroke-width="1.4"/>
  </g>`;
}

/** 商品缩略图沿用既有资产 ID 和视口。 */
export function renderSkuThumbnailSVG(skuId: string, fallbackEmoji = '🧺', size = 36): string {
  const art = skuArt(skuId);
  return `<svg width="${size}" height="${size}" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" data-asset-id="market.sku.${skuId}" aria-hidden="true">
    <rect x="3" y="3" width="42" height="42" rx="12" fill="${art?.bg ?? '#FFF7FB'}" stroke="${art?.stroke ?? '#ed8779'}" stroke-width="2"/>
    ${renderSkuProduct(skuId, fallbackEmoji)}
  </svg>`;
}

// ── 新增 7 处可互动绘本设施（严格遵循 2D 正视糖果绘本风） ──

export function renderPromoBoardSVG(): string {
  const items: Array<{ sku: string; icon: string; cx: number; price: string }> = [
    { sku: 'apple', icon: '🍎', cx: -16, price: '★4' },
    { sku: 'milk', icon: '🥛', cx: 0, price: '★5' },
    { sku: 'bread', icon: '🍞', cx: 16, price: '★6' },
  ];
  return `<g data-asset-id="market.fixture.promo_board" stroke-linejoin="round">
    ${marketGroundShadow(0, -1, 64, 10, .14)}
    <path d="M-22 -14l-3 14m47 -14l3 14" stroke="#C88B59" stroke-width="4" stroke-linecap="round"/>
    <rect x="-30" y="-74" width="60" height="64" rx="7" fill="#F5CFA8" stroke="#C88B59" stroke-width="2"/>
    <rect x="-26" y="-69" width="52" height="54" rx="4.5" fill="#3F7A6C" stroke="#2F5E53" stroke-width="1.4"/>
    <rect x="-23" y="-66" width="46" height="12" rx="3" fill="#FFD166"/>
    <text y="-57.2" text-anchor="middle" font-size="6.8" font-weight="900" letter-spacing=".4" fill="#7A4419" data-artwork-text="true">SPECIALS</text>
    ${items.map(it => `<g data-promo-sku="${it.sku}">
      <g transform="translate(${(it.cx - 24 * 0.38).toFixed(2)} -52) scale(0.38)">${renderSkuProduct(it.sku, it.icon)}</g>
      <rect x="${it.cx - 6.5}" y="-33" width="13" height="8" rx="2" fill="#FFF6D6" stroke="#E8B86A" stroke-width=".8"/>
      <text x="${it.cx}" y="-26.6" text-anchor="middle" font-size="5.8" font-weight="900" fill="#8B4B22">${it.price}</text>
    </g>`).join('')}
    <text x="0" y="-19.5" text-anchor="middle" font-size="5.8" font-weight="800" letter-spacing=".5" fill="#D9F7E9">FRESH DAILY</text>
  </g>`;
}

export function renderSanitizerStationSVG(active = false): string {
  return `<g data-asset-id="market.fixture.sanitizer_station" stroke-linejoin="round">
    ${marketGroundShadow(0, -1, 36, 9, .14)}
    <rect x="-14" y="-6" width="28" height="6" rx="3" fill="#A6E6D3" stroke="#5EA99A" stroke-width="1.5"/>
    <rect x="-5" y="-44" width="10" height="39" rx="3" fill="#F7FCF9" stroke="#7FC8B6" stroke-width="1.6"/>
    <rect x="-14" y="-60" width="28" height="22" rx="6" fill="#B7ECDB" stroke="#5EA99A" stroke-width="1.7"/>
    <rect x="-7" y="-55" width="14" height="12" rx="3" fill="#FFFFFF" stroke="#85CEBC" stroke-width="1.2"/>
    <circle cx="0" cy="-49" r="3" fill="${active ? '#38BDF8' : '#7DD3FC'}"/>
    <path d="M-6 -64h12v4h-12Z" fill="#51B49D" stroke="#3D8F7D" stroke-width="1.2"/>
    ${active ? '<circle cx="-9" cy="-30" r="3.2" fill="#BAE6FD" opacity=".9"/><circle cx="10" cy="-26" r="2.6" fill="#E0F2FE" opacity=".9"/>' : ''}
  </g>`;
}

export function renderEntranceBenchSVG(): string {
  return `<g data-asset-id="market.fixture.entrance_bench" stroke-linejoin="round">
    ${marketGroundShadow(0, -1, 80, 12, .14)}
    <rect x="-32" y="-12" width="7" height="12" rx="3" fill="#D59A6C" stroke="#A66D46" stroke-width="1.4"/>
    <rect x="25" y="-12" width="7" height="12" rx="3" fill="#D59A6C" stroke="#A66D46" stroke-width="1.4"/>
    <rect x="-38" y="-36" width="76" height="16" rx="7" fill="#FFD1DE" stroke="#DC829C" stroke-width="1.8"/>
    <path d="M-28 -32H28" stroke="#FFF4F7" stroke-width="1.8" stroke-linecap="round" opacity=".8"/>
    <rect x="-40" y="-22" width="80" height="12" rx="5" fill="#F6C99E" stroke="#C88B59" stroke-width="1.8"/>
    <rect x="-32" y="-20" width="64" height="7" rx="3" fill="#FFE6C4" opacity=".85"/>
  </g>`;
}

export function renderWarehouseLockerSVG(): string {
  return `<g data-asset-id="market.fixture.warehouse_locker" stroke-linejoin="round">
    ${marketGroundShadow(0, -1, 74, 11, .14)}
    <rect x="-26" y="-5" width="7" height="5" rx="2.5" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3"/>
    <rect x="19" y="-5" width="7" height="5" rx="2.5" fill="${HOME_STYLE.wood.shade}" stroke="${HOME_STYLE.wood.stroke}" stroke-width="1.3"/>
    <rect x="-35" y="-82" width="70" height="78" rx="7" fill="#FFF6EA" stroke="#C88B59" stroke-width="2"/>
    <rect x="-30" y="-73" width="30" height="62" rx="4" fill="#BCE9D7" stroke="#5EA99A" stroke-width="1.4"/>
    <line x1="-26" y1="-64" x2="-4" y2="-64" stroke="#5EA99A" stroke-width="2" stroke-linecap="round"/>
    <path d="M-21 -62h12l2 28h-16Z" fill="#10B981" stroke="#FFFFFF" stroke-width="1.3"/>
    <rect x="4" y="-73" width="26" height="62" rx="4" fill="#FFE3EB" stroke="#D88A9F" stroke-width="1.4"/>
    <ellipse cx="17" cy="-50" rx="8.5" ry="13" fill="#E0F7FF" stroke="#7CC4DB" stroke-width="1.5"/>
    <path d="M13 -56l6-6" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round"/>
    <rect x="-34" y="-88" width="68" height="12" rx="4" fill="#51B49D" stroke="#FFF4DE" stroke-width="1.3"/>
    <text y="-79" text-anchor="middle" font-size="7.4" font-weight="900" fill="#FFFDF5" data-artwork-text="true">UNIFORMS</text>
  </g>`;
}

export function renderWarehouseBreakNookSVG(): string {
  return `<g data-asset-id="market.fixture.warehouse_break_nook" stroke-linejoin="round">
    ${marketGroundShadow(0, -1, 84, 13, .14)}
    <rect x="-36" y="-11" width="6" height="11" rx="2.5" fill="#C98D5D" stroke="#A66D46" stroke-width="1.3"/>
    <rect x="4" y="-11" width="6" height="11" rx="2.5" fill="#C98D5D" stroke="#A66D46" stroke-width="1.3"/>
    <rect x="-40" y="-36" width="54" height="17" rx="7" fill="#B7ECDB" stroke="#5EA99A" stroke-width="1.7"/>
    <rect x="-41" y="-22" width="56" height="12" rx="5" fill="#F5CFA8" stroke="#C88B59" stroke-width="1.7"/>
    <rect x="20" y="-22" width="22" height="22" rx="5" fill="#FFE6C4" stroke="#C88B59" stroke-width="1.6"/>
    <rect x="24" y="-32" width="11" height="10" rx="3" fill="#FFF7FA" stroke="#D88A9F" stroke-width="1.3"/>
    <path d="M35 -29q4 0 4 3t-4 3" fill="none" stroke="#D88A9F" stroke-width="1.3"/>
  </g>`;
}

export function renderWarehouseSupplyCratesSVG(): string {
  return `<g data-asset-id="market.fixture.warehouse_supply_crates" stroke-linejoin="round">
    ${marketGroundShadow(0, -1, 78, 12, .14)}
    <rect x="-36" y="-30" width="36" height="29" rx="4" fill="#F5CFA8" stroke="#C88B59" stroke-width="1.6"/>
    <rect x="2" y="-30" width="34" height="29" rx="4" fill="#FFE2BC" stroke="#C88B59" stroke-width="1.6"/>
    <rect x="-24" y="-56" width="44" height="27" rx="4" fill="#F9D5AA" stroke="#C88B59" stroke-width="1.6"/>
    <rect x="-12" y="-48" width="20" height="10" rx="2.5" fill="#FFFFFF" stroke="#DDA674" stroke-width="1.1"/>
    <circle cx="-18" cy="-16" r="5" fill="#FF7E82"/>
    <rect x="12" y="-22" width="13" height="12" rx="2.5" fill="#DCEFFC" stroke="#83BBD9" stroke-width="1.1"/>
    <g transform="translate(22 -60) rotate(12)">
      <rect x="-8" y="-10" width="16" height="20" rx="2.5" fill="#FFFDF5" stroke="#B47B52" stroke-width="1.3"/>
      <rect x="-4" y="-12" width="8" height="4" rx="1.5" fill="#51B49D"/>
      <path d="M-4 -4h8m-8 4h8m-8 4h5" stroke="#8A6E58" stroke-width="1.1" stroke-linecap="round"/>
    </g>
  </g>`;
}

export function renderSnackCounterSVG(): string {
  return `<g data-asset-id="market.fixture.snack_counter" stroke-linejoin="round">
    ${marketGroundShadow(0, -1, 108, 14, .14)}
    <rect x="-52" y="-42" width="104" height="42" rx="7" fill="#FFE5B4" stroke="#D59460" stroke-width="1.8"/>
    <rect x="-55" y="-46" width="110" height="10" rx="4" fill="#FFF7E6" stroke="#D59460" stroke-width="1.6"/>
    <path d="M-40 -46c0-18 28-18 28 0Z" fill="#E0F7FF" fill-opacity=".68" stroke="#88C6DB" stroke-width="1.4"/>
    <ellipse cx="-26" cy="-50" rx="7" ry="4" fill="#F2AE66" stroke="#C07E3D" stroke-width="1.1"/>
    <rect x="6" y="-68" width="38" height="22" rx="4" fill="#FFFDF8" stroke="#D59460" stroke-width="1.5"/>
    <rect x="10" y="-64" width="22" height="14" rx="2" fill="#FFE6B0" stroke="#C88B59" stroke-width="1.1"/>
    <circle cx="38" cy="-59" r="2" fill="#F28AA2"/>
    <circle cx="38" cy="-53" r="2" fill="#51B49D"/>
    <rect x="-36" y="-82" width="72" height="14" rx="5" fill="#F28AA2" stroke="#FFF4DE" stroke-width="1.5"/>
    <text y="-72" text-anchor="middle" font-size="8.2" font-weight="900" fill="#FFFDF8" data-artwork-text="true">SNACK BAR</text>
  </g>`;
}
