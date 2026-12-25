import { renderToiletSVG, renderToiletUse } from '../fixtures/toilet';
import type { ToiletUse } from '../../core/interaction/toilet';
/** Star Supermarket's horizontal public hall, two merchandise rows, and enclosed rooms. */
import {
  MARKET_SKU_SLOTS,
  MARKET_STATION_MAP,
  MARKET_STATIONS,
  MARKET_WORLD_H,
  MARKET_WORLD_W,
  type MarketStationId,
} from '../../core/scene/supermarket/marketCatalog';
import {
  renderBarrierPanel,
  renderCartBaySVG,
  renderCartRackSVG,
  renderCheckoutLaneSVG,
  renderCheckoutRearRimSVG,
  renderChillerCabinetSVG,
  renderDiningTableSetSVG,
  renderEntranceBenchSVG,
  renderGroceryShelfSVG,
  renderHandTruckSVG,
  renderLockerBankSVG,
  renderMarketDoubleDoorSVG,
  renderNoPurchaseExitSignSVG,
  renderOneWayGateParts,
  renderPickupSVG,
  renderProduceIslandSVG,
  renderPromoBoardSVG,
  renderRestroomFixtureSVG,
  renderRestroomVanityExtra,
  renderSanitizerStationSVG,
  renderSkuProduct,
  renderSkuThumbnailSVG,
  renderSnackCounterSVG,
  renderTrashBinSVG,
  renderWarehouseBreakNookSVG,
  renderWarehouseLockerSVG,
  renderWarehouseRackSVG,
  renderWarehouseSupplyCratesSVG,
  renderWaterDispenserSVG,
} from '../fixtures/marketFixtures';
import { scopeIds, svgUid } from '../uid';
import { HOME_STYLE, petalBlossom } from '../home/homeStyle';
import { renderMarketInterior } from './marketInterior';
import { marketFaceOrigin } from './marketProjection';
import { renderSlidingDoorPanels } from '../objects/door';
import type { CartProductArt } from '../objects/shoppingCart';
import type { MarketStationDef } from '../../core/scene/supermarket/marketCatalog';
import { MARKET_DIVIDER_WALLS, MARKET_ENCLOSURES, MARKET_GATE_OPENINGS, MARKET_PORTAL_POINTS, marketRoomsAt, MARKET_RESTROOMS, restroomForGate } from '../../core/scene/supermarket/marketLayout';
import { renderFloorDecal } from './floorDecal';
import { MARKET_SHELF_CAPACITY } from '../../core/scene/supermarket/marketNpcWork';
import { compareSceneDepth, groundSpanSortY } from '../../ui/scene/rendering/sceneDepth';

const PORTAL_FACE_ANCHORS = {
  entrance_door: MARKET_PORTAL_POINTS.entrance.wall,
  exit_door: MARKET_PORTAL_POINTS.exit.wall,
} as const;

export interface MarketSceneRenderOptions {
  readonly camX: number;
  readonly camY: number;
  readonly viewW: number;
  readonly viewH: number;
  readonly shelfStocks: Readonly<Record<string, number>>;
  readonly openStationIds?: ReadonlySet<string>;
  readonly oneWayGateOpen?: boolean;
  readonly checkoutGateOpen?: boolean;
  readonly scannerActive?: boolean;
  readonly waterPouring?: boolean;
  readonly restroomActive?: 'toilet' | 'sink' | 'dryer' | ToiletUse | null;
  readonly restroomActiveFor?: (stationId: MarketStationId) => 'toilet' | 'sink' | 'dryer' | ToiletUse | null;
  readonly diningFoodIcon?: string;
  readonly lockerOccupiedCount?: number;
  readonly pickupCount?: number;
  readonly doorOpenId?: 'entrance_door' | 'exit_door' | null;
  readonly highlightSkuIds?: ReadonlySet<string>;
  readonly recipeNeeds?: ReadonlyMap<string, number>;
  readonly cartRackCount?: number;
  readonly returnedCartCount?: number;
  readonly sanitizerActive?: boolean;
  readonly cartParked?: boolean;
  readonly cartProducts?: readonly CartProductArt[];
  readonly trolleyAway?: boolean;
}

/** 独立商品缩略图，复用在菜单与飞入反馈。 */
export function renderMarketSkuGlyph(skuId: string, fallbackIcon = '🧺'): string {
  return renderSkuThumbnailSVG(skuId, fallbackIcon, 34);
}

export function marketSkuLabel(slot: (typeof MARKET_SKU_SLOTS)[number], recipeNeed: number): string {
  const { en, zh, price } = slot.item;
  return `${en} ${zh} ${price} coins${recipeNeed > 0 ? `, Recipe needs ${recipeNeed} / 食谱还需 ${recipeNeed} 份` : ''}`;
}

export interface MarketStationArtOptions {
  readonly cartRackCount?: number;
  readonly returnedCartCount?: number;
  readonly sanitizerActive?: boolean;
  readonly cartParked?: boolean;
  readonly cartProducts?: readonly CartProductArt[];
  readonly trolleyAway?: boolean;
  readonly openStationIds?: ReadonlySet<string>;
  readonly oneWayGateOpen?: boolean;
  readonly checkoutGateOpen?: boolean;
  readonly scannerActive?: boolean;
  readonly waterPouring?: boolean;
  readonly restroomActive?: 'toilet' | 'sink' | 'dryer' | ToiletUse | null;
  readonly diningFoodIcon?: string;
  readonly lockerOccupiedCount?: number;
  readonly pickupCount?: number;
  readonly doorOpenId?: 'entrance_door' | 'exit_door' | null;
}

// 层板高度由实际陈列位推导，尤其是锚点下方的第二排。仅随目录初始化一次。
function shelfRows(id: MarketStationId): readonly [number, number] {
  const station = MARKET_STATION_MAP.get(id)!;
  const offsets = MARKET_SKU_SLOTS.filter(s => s.stationId === id).map(s => s.y - station.y);
  return [Math.min(...offsets), Math.max(...offsets)];
}

const chillers = {
  fridge_meat: { assetId: 'market.fixture.chiller', titleEn: 'MEAT & EGGS', accent: '#d8697c', rowY: shelfRows('fridge_meat') },
  freezer_seafood: { assetId: 'market.fixture.freezer', titleEn: 'SEAFOOD', accent: '#4a95ba', frosty: true, rowY: shelfRows('freezer_seafood') },
  fridge_dairy: { assetId: 'market.fixture.dairy_fridge', titleEn: 'DAIRY & DRINKS', accent: '#9372c4', rowY: shelfRows('fridge_dairy') },
};

/** 单站点设施 SVG 内容（供首次渲染与单设施局部 patch 共用，保持节点身份不变） */
export function renderMarketStationArtSVG(stationId: MarketStationId, opts: MarketStationArtOptions): string {
  const isOpen = (id: MarketStationId) => Boolean(opts.openStationIds?.has(id));
  const station = MARKET_STATION_MAP.get(stationId)!;
  const fixture = { width: station.w, height: station.h };
  if (stationId === 'entrance_door') {
    return renderMarketDoubleDoorSVG({ labelEn: 'ENTRANCE', width: station.w, height: station.h, open: opts.doorOpenId === 'entrance_door', accent: '#27887b' });
  }
  if (stationId === 'exit_door') {
    return renderMarketDoubleDoorSVG({ labelEn: 'EXIT TO TOWN', width: station.w, height: station.h, compactHeader: true, open: opts.doorOpenId === 'exit_door', accent: '#b65375' });
  }
  if (stationId === 'locker_bank') {
    return renderLockerBankSVG({ occupiedCount: opts.lockerOccupiedCount ?? 0 });
  }
  if (stationId === 'cart_rack' || stationId === 'cart_return') {
    return renderCartRackSVG({ dock: stationId, count: stationId === 'cart_rack' ? opts.cartRackCount ?? 5 : opts.returnedCartCount ?? 0 });
  }
  if (stationId === 'one_way_gate') {
    // 门扇和前后立柱由 marketBarrierGateSections 拆分按 Y-sort 绘制；这里保留语义与资产标记供状态同步、热区与 E2E 读取
    return `<g data-asset-id="market.fixture.one_way_gate" data-gate-open="${Boolean(opts.oneWayGateOpen)}" pointer-events="none"></g>`;
  }
  if (stationId === 'promo_board') return renderPromoBoardSVG();
  if (stationId === 'sanitizer_station') return renderSanitizerStationSVG(opts.sanitizerActive);
  if (stationId === 'entrance_bench') return renderEntranceBenchSVG();
  if (stationId === 'warehouse_locker') return renderWarehouseLockerSVG();
  if (stationId === 'warehouse_break_nook') return renderWarehouseBreakNookSVG();
  if (stationId === 'warehouse_supply_crates') return renderWarehouseSupplyCratesSVG();
  if (stationId === 'snack_counter') return renderSnackCounterSVG();
  if (stationId === 'stand_produce') {
    return renderProduceIslandSVG({ ...fixture, titleEn: 'FRESH PRODUCE' });
  }
  if (stationId === 'shelf_grocery') {
    return renderGroceryShelfSVG({ ...fixture, titleEn: 'BAKERY & GRAIN', accent: '#ffd5a3' });
  }
  if (stationId === 'fridge_meat' || stationId === 'freezer_seafood' || stationId === 'fridge_dairy') {
    return renderChillerCabinetSVG({
      ...fixture,
      ...chillers[stationId],
      open: isOpen(stationId),
    });
  }
  if (stationId === 'stand_decor') {
    return renderGroceryShelfSVG({
      ...fixture,
      titleEn: 'HOME & THEMES',
      accent: '#f29bb4',
      items: [
        { skuId: 'theme_1', icon: '🎨' },
        { skuId: 'furn_1', icon: '🛋️' },
        { skuId: 'bag_1', icon: '🎒' },
      ],
    });
  }
  if (stationId === 'no_purchase_sign') {
    return renderNoPurchaseExitSignSVG();
  }
  if (stationId === 'checkout_counter') {
    return renderCheckoutLaneSVG({
      separateRearRim: true,
      scannerActive: opts.scannerActive,
      laneNum: 1,
    });
  }
  if (stationId === 'pickup_counter') {
    return renderPickupSVG(opts.pickupCount ?? 0);
  }
  if (stationId === 'cart_parking') {
    return renderCartBaySVG(opts.cartParked, opts.cartProducts);
  }
  if (stationId === 'warehouse_rack') {
    return renderWarehouseRackSVG({ boxCount: 6 });
  }
  if (stationId === 'warehouse_trolley') {
    return opts.trolleyAway ? '' : renderHandTruckSVG();
  }
  if (stationId === 'dining_table') {
    return renderDiningTableSetSVG({ foodIcon: opts.diningFoodIcon });
  }
  if (stationId === 'water_dispenser') {
    return renderWaterDispenserSVG({ pouring: opts.waterPouring });
  }
  if (stationId === 'trash_bin') {
    return renderTrashBinSVG();
  }
  if (stationId.startsWith('restroom_toilet_')) {
    const fx = opts.restroomActive;
    return renderToiletSVG(fx === 'toilet') + (fx === 'pee' || fx === 'pupu' ? renderToiletUse(fx) : '');
  }
  if (stationId === 'restroom_sink_men' || stationId === 'restroom_sink_women') {
    const gender = stationId.endsWith('_men') ? 'men' as const : 'women' as const;
    return `<g>${renderRestroomFixtureSVG({ kind: 'sink', active: opts.restroomActive === 'sink' })}${renderRestroomVanityExtra(gender)}</g>`;
  }
  if (stationId === 'restroom_dryer_men' || stationId === 'restroom_dryer_women') {
    const gender = stationId.endsWith('_men') ? 'men' as const : 'women' as const;
    return `<g>${renderRestroomFixtureSVG({ kind: 'dryer', active: opts.restroomActive === 'dryer' })}${renderRestroomVanityExtra(gender)}</g>`;
  }
  return '';
}

/** The touch surface must survive restocks and recipe-marker updates. */
export function renderMarketSkuInnerSVG(
  slot: (typeof MARKET_SKU_SLOTS)[number],
  stock: number,
  isHighlighted: boolean,
  recipeNeed = 0,
): string {
  return `<rect data-market-sku-hit="" data-scene-hit="" x="${-slot.w / 2}" y="${-slot.h / 2}" width="${slot.w}" height="${slot.h}" rx="3" fill="transparent"/>
    <g data-market-sku-art="" pointer-events="none" aria-hidden="true">${renderMarketSkuArtSVG(slot, stock, isHighlighted, recipeNeed)}</g>`;
}

/** Visual copies of merchandise share the same art and carry no hit targets. */
export function renderMarketSkuArtSVG(
  slot: (typeof MARKET_SKU_SLOTS)[number],
  stock: number,
  isHighlighted: boolean,
  recipeNeed = 0,
): string {
  const produce = slot.stationId === 'stand_produce';
  const bakery = slot.stationId === 'shelf_grocery';
  const tray = slot.item.zone === 'meat' || slot.item.zone === 'seafood';
  const product = renderSkuProduct(slot.item.id, slot.item.icon);
  // The two produce rows are 36u apart. Keep even the tall leaves below the previous price rail.
  const frontScale = produce ? .48 : bakery ? .77 : .55;
  const backScale = produce ? .50 : bakery ? .83 : .65;
  const base = produce ? 6 : 5;
  const reserve = [
    { x: -6, dy: -5 }, { x: 6, dy: -5 }, { x: 0, dy: -7 },
    { x: -7, dy: -8 }, { x: 7, dy: -8 }, { x: -4, dy: -10 }, { x: 4, dy: -10 },
  ].slice(0, Math.max(0, Math.min(MARKET_SHELF_CAPACITY, stock) - 3)).reverse();
  const display = scopeIds(`<defs><g id="product" transform="translate(-24 -40)">${product}</g></defs>
      ${reserve.map(({ x, dy }) => `<use data-market-stock-copy="reserve" href="#product" transform="translate(${x} ${base + dy}) scale(${backScale * .67})" opacity=".91"/>`).join('')}
      ${stock >= 2 ? `<use data-market-stock-copy="back" href="#product" transform="translate(-3 ${base - 2}) scale(${backScale})" opacity=".76"/>` : ''}
      ${stock >= 3 ? `<use data-market-stock-copy="back" href="#product" transform="translate(3 ${base - 2}) scale(${backScale})" opacity=".88"/>` : ''}
      ${stock > 0
        ? `<use data-market-stock-copy="front" href="#product" transform="translate(0 ${base}) scale(${frontScale})"/>`
        : `<g data-market-stock-ghost="" transform="translate(0 ${base}) scale(${frontScale})">
             <rect x="-21" y="-40" width="42" height="40" rx="10" fill="#fff8eb" fill-opacity=".52" stroke="#725b48" stroke-opacity=".66" stroke-width="2" stroke-dasharray="4 4"/>
             <use href="#product" opacity="0.23"/>
           </g>`}`, svgUid());
  const line = produce || bakery ? '#dda674' : '#85cdbf';
  return `${produce ? `<path d="M-20 -14q0-2 3-2h34q3 0 3 2L18 6h-36Z" fill="#d39963" stroke="#9f6e47" stroke-width="1.2"/>
        <path d="M-17 -13h34L15 6h-30Z" fill="#946039" stroke="#efbd88" stroke-width="1.15"/>
        <path d="M-20 4h40v10q0 4-4 4h-32q-4 0-4-4Z" fill="#c38e58" stroke="#9f6e47" stroke-width="1.15"/>
        <path d="M-19 5h38" stroke="#f3c596" stroke-width="1.25"/>` : ''}
      ${stock > 0 ? '<ellipse cx="1" cy="3.9" rx="15" ry="2.8" fill="#c87b55" opacity=".18"/>' : ''}
      ${tray ? '<rect x="-17" y="-15" width="34" height="21" rx="4" fill="#fffdf3" stroke="#9ebabb" stroke-width="1.1"/>' : ''}
      ${display}
      <rect x="-19" y="6" width="38" height="12" rx="2" fill="#fffef6" stroke="${line}" stroke-width="1.2"/>
      <path d="M0 8v8" stroke="#e5dccd"/>
      <text x="-9" y="15" text-anchor="middle" font-size="8.5" font-weight="800" fill="#163e43">★${slot.item.price}</text>
      <text x="9" y="15" text-anchor="middle" font-size="8.5" font-weight="800" fill="${stock <= 1 ? '#bd3538' : '#163e43'}">×${stock}</text>
      ${isHighlighted ? '<rect x="-20" y="-18" width="40" height="36" rx="3" fill="none" stroke="#eea628" stroke-width="2" stroke-dasharray="5 2"/>' : ''}
      ${recipeNeed > 0 ? `<g data-market-recipe-marker="" transform="translate(4 -18)">
        <rect width="17" height="10" rx="4" fill="#d9f7e4" stroke="#438267" stroke-width="1"/>
        <path d="M5 1.5 6.2 3.7 8.7 4.1 6.9 5.8 7.3 8.2 5 7 2.7 8.2 3.1 5.8 1.3 4.1 3.8 3.7Z" fill="#417456"/>
        <text x="12" y="7.6" text-anchor="middle" font-size="7.2" font-weight="850" fill="#204e38">${recipeNeed}</text>
      </g>` : ''}`;
}

const interiorDoors = [
  { id: 'gate_warehouse', variant: 'warehouse', room: 'warehouse', en: 'Stock Room', zh: '员工仓库', plateEn: 'Stock Room', plateZh: '员工仓库', icon: 'warehouse', ink: '#7B431F' },
  { id: 'gate_restroom_men', variant: 'restroom', room: 'restroom_men', en: "Men's Room", zh: '男卫生间', plateEn: 'Men', plateZh: '男卫生间', icon: 'men', ink: '#1D5E57' },
  { id: 'gate_restroom_women', variant: 'restroom', room: 'restroom_women', en: "Women's Room", zh: '女卫生间', plateEn: 'Women', plateZh: '女卫生间', icon: 'women', plateSide: 'right', ink: '#93355E', surfaceFill: '#FFD4E3', accentInk: '#D97388' },
] as const;
type MarketLowGateDoorId = 'gate_staff_entry' | 'gate_staff_link';

/** 门牌图标：纯 path 矢量（不用 circle 底托、不用 rect 底板，也不在 Win10 缺字 emoji） */
function doorPlateIconPath(icon: 'warehouse' | 'men' | 'women'): string {
  if (icon === 'warehouse') {
    return '<path d="M0-8.5 8-4v8L0 8.5-8 4v-8ZM-7.5-3.8 0 .4l7.5-4.2M0 .4v8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>';
  }
  if (icon === 'men') {
    return '<path d="M0-9a2.7 2.7 0 1 1 0 5.4A2.7 2.7 0 1 1 0-9ZM-4.3-2.6H4.3V3.4H2.5v7.6H-2.5V3.4H-4.3Z" fill="currentColor"/>';
  }
  return '<path d="M0-9a2.7 2.7 0 1 1 0 5.4A2.7 2.7 0 1 1 0-9ZM-3.5-2.6H3.5L6 4.4H1.6V11H-1.6V4.4H-6Z" fill="currentColor"/>';
}

function staffLowGateDoorSections(id: MarketLowGateDoorId, en: string, zh: string): readonly { sortY: number; markup: string }[] {
  const gate = MARKET_GATE_OPENINGS[id];
  const origin = marketFaceOrigin(gate);
  const size = gate.spanMax - gate.spanMin;
  const travel = size / 2;
  const slant = 'slant' in gate ? gate.slant : 0;
  const parts = renderOneWayGateParts({ id, open: false, axis: gate.axis, gap: size, slant, variant: 'staff' });
  const midY = origin.y;
  return [
    {
      sortY: gate.spanMin,
      markup: `<g data-market-gate-rear="${id}" data-market-public-entity="" data-sort-y="${gate.spanMin}" pointer-events="none" transform="translate(${origin.x} ${origin.y})">${parts.rearPost}</g>`,
    },
    {
      sortY: midY,
      markup: `<g data-market-door="${id}" data-market-door-axis="${gate.axis}" data-market-door-room="" data-sort-y="${midY}"
        data-ground-x="${origin.x}" data-ground-y="${origin.y}" role="button" tabindex="0" aria-label="${en} ${zh}" transform="translate(${origin.x} ${origin.y})">
        <rect x="-24" y="${-travel - 8}" width="48" height="${size + 16}" fill="transparent"/>
        <g data-market-door-public="" pointer-events="none">${parts.body}</g>
      </g>`,
    },
    {
      sortY: gate.spanMax,
      markup: `<g data-market-door-front-jamb="${id}" data-market-public-entity="" data-sort-y="${gate.spanMax}" pointer-events="none" transform="translate(${origin.x} ${origin.y})">${parts.frontPost}</g>`,
    },
  ];
}

function marketInteriorDoorSections(): readonly { sortY: number; markup: string }[] {
  const lowGates = [
    ...staffLowGateDoorSections('gate_staff_entry', 'Staff gate', '员工通道'),
    ...staffLowGateDoorSections('gate_staff_link', 'Staff only', '员工通道'),
  ];
  return [...lowGates, ...interiorDoors.flatMap((entry) => {
    const { id, variant, room, en, zh, plateEn, plateZh, icon, ink } = entry;
    const gate = MARKET_GATE_OPENINGS[id];
    const origin = marketFaceOrigin(gate);
    const travel = (gate.spanMax - gate.spanMin) / 2;
    const size = travel * 2;
    const height = 88;
    const threshold = restroomForGate(id)?.threshold ?? origin;
    const plateSide = 'plateSide' in entry ? entry.plateSide : 'left';
    const leafOverlay = (side: 'left' | 'right') => {
      if (side !== plateSide) return '';
      const cx = (side === 'left' ? -1 : 1) * travel * .5;
      const baseline = -height + 27;
      return `<g data-market-door-plate="${id}" data-door-plate-side="${side}" pointer-events="none">
        <g transform="translate(${cx} ${baseline - 17}) scale(0.66)" style="color:${ink}">${doorPlateIconPath(icon)}</g>
        <text x="${cx}" y="${baseline}" text-anchor="middle" font-size="${plateEn.length > 6 ? '7.5' : '8.5'}" font-weight="900" fill="${ink}" stroke="${HOME_STYLE.cream}" stroke-width="2" stroke-opacity=".88" paint-order="stroke">${plateEn}</text>
        <text x="${cx}" y="${baseline + 10}" text-anchor="middle" font-size="6.8" font-weight="800" fill="${ink}" stroke="${HOME_STYLE.cream}" stroke-width="1.6" stroke-opacity=".88" paint-order="stroke">${plateZh}</text>
      </g>`;
    };
    const door = renderSlidingDoorPanels({
      id, width: size, height, openness: 0, variant, travel, approach: 'south', leafOverlay,
      ...('surfaceFill' in entry ? { surfaceFill: entry.surfaceFill, accentInk: entry.accentInk } : {}),
    });
    return [{
      sortY: origin.y,
      markup: `<g data-market-door="${id}" data-market-door-axis="${gate.axis}" data-market-door-room="${room}" data-sort-y="${origin.y}"
        data-ground-x="${origin.x}" data-ground-y="${origin.y}" role="button" tabindex="0" aria-label="${en} ${zh}" transform="translate(${origin.x} ${origin.y})">
        <g data-market-door-public="">
          <rect x="${-travel - 6}" y="-112" width="${size + 12}" height="118" fill="transparent"/>
          <g pointer-events="none">${door}</g>
        </g>
        <g data-market-door-return="" display="none" transform="translate(${threshold.x - origin.x} ${threshold.y - origin.y})">
          <rect x="${-travel - 5}" y="-30" width="${size + 10}" height="30" fill="transparent"/>
          <path d="M${-travel} -8H${travel}V-2H${-travel}Z" fill="#f9d5aa" stroke="#dcab81" stroke-width="1.2" pointer-events="none"/>
          <path d="M-5 -16l5 5 5-5" fill="none" stroke="#a76848" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" pointer-events="none"/>
        </g>
      </g>`,
    }];
  })];
}

function marketBarrierGateSections(
  id: 'gate_one_way_entry' | 'gate_checkout_exit',
  open: boolean,
): readonly { sortY: number; markup: string }[] {
  const gate = MARKET_GATE_OPENINGS[id];
  const origin = marketFaceOrigin(gate);
  const slant = 'slant' in gate ? gate.slant : 0;
  const parts = renderOneWayGateParts({ id, open, axis: gate.axis, gap: gate.spanMax - gate.spanMin, slant, variant: 'entry' });
  return [
    {
      sortY: gate.spanMin,
      markup: `<g data-market-gate-rear="${id}" data-market-public-entity="" data-sort-y="${gate.spanMin}" pointer-events="none" transform="translate(${origin.x} ${origin.y})">${parts.rearPost}</g>`,
    },
    {
      sortY: origin.y,
      markup: `<g data-market-gate-art="${id}" data-open="${open}" data-market-public-entity="" data-sort-y="${origin.y}" pointer-events="none" transform="translate(${origin.x} ${origin.y})">${parts.body}</g>`,
    },
    {
      sortY: gate.spanMax,
      markup: `<g data-market-gate-front="${id}" data-market-public-entity="" data-sort-y="${gate.spanMax}" pointer-events="none" transform="translate(${origin.x} ${origin.y})">${parts.frontPost}</g>`,
    },
  ];
}

/** 2.5D 半高立体护栏：离地 8u 透光亚克力板 + 双道斜向横杆（每段多边形面积非零）+ 独立深度排序的立体立柱 */
function marketDividerSections(): readonly { sortY: number; markup: string }[] {
  const railTop = 34;
  const out: Array<{ sortY: number; markup: string }> = [];
  for (const wall of MARKET_DIVIDER_WALLS) {
    const count = Math.ceil(wall.height / 45);
    const slant = 'slant' in wall ? wall.slant : 0;
    const totalMidY = wall.y + wall.height / 2;
    const totalCenterX = wall.x + wall.width / 2;
    const xAt = (y: number) => totalCenterX + (y - totalMidY) * slant;
    const segH = wall.height / count;

    for (let index = 0; index < count; index++) {
      const y0 = wall.y + index * segH;
      const ox = xAt(y0);
      const drawH = index < count - 1 ? segH + 0.6 : segH;
      const drawDx = drawH * slant;
      const footY = groundSpanSortY(y0, y0 + segH);
      out.push({
        sortY: footY,
        markup: `<g data-market-divider="${wall.id}" data-sort-y="${footY}" data-ground-y="${footY}" data-market-public-entity="" data-ground-x="${(ox + drawDx * 0.5).toFixed(1)}"
          transform="translate(${ox.toFixed(1)} ${y0.toFixed(1)})" aria-hidden="true" pointer-events="none" stroke-linejoin="round">
          <polygon points="-7,-2 9,-2 ${(drawDx + 9).toFixed(1)},${(drawH).toFixed(1)} ${(drawDx - 7).toFixed(1)},${(drawH).toFixed(1)}" fill="#B68B6B" opacity=".13"/>
          ${renderBarrierPanel(0, drawH, slant, 'timber')}
        </g>`,
      });
    }

    // 立柱放在墙转角 / 隔栏内部节点（门洞端点由低闸自带立柱支撑，不重复立两根柱）；
    // 每根立柱单独按地面 py 做 Y-sort，角色走到柱前 / 柱后遮挡关系正确。
    const postIndices = new Set<number>();
    for (let k = 1; k < count; k++) postIndices.add(k);
    if (wall.id === 'W13' || wall.id === 'W15') postIndices.add(0);
    if (wall.id === 'W14b' || wall.id === 'W17') postIndices.add(count);
    for (const k of [...postIndices].sort((a, b) => a - b)) {
      const py = wall.y + k * segH;
      const px = xAt(py);
      out.push({
        sortY: py,
        markup: `<g data-market-divider-post="${wall.id}" data-sort-y="${py}" data-ground-y="${py}" data-market-public-entity=""
          transform="translate(${px.toFixed(1)} ${py.toFixed(1)})" aria-hidden="true" pointer-events="none" stroke-linejoin="round">
          <ellipse cx="1.5" cy="1.5" rx="7.5" ry="3" fill="#B68B6B" opacity=".14"/>
          <rect x="-4.2" y="${-railTop - 2}" width="8.4" height="${railTop + 2}" rx="3.2" fill="#FBE5C4" stroke="#C58B5E" stroke-width="1.3"/>
          <path d="M-2.2 ${-railTop + 2}V-3" stroke="#FFF8EB" stroke-width="1.5" stroke-linecap="round" opacity=".85"/>
          <rect x="-6" y="-6" width="12" height="7" rx="3.5" fill="#87D4BE" stroke="#539685" stroke-width="1.3"/>
          <rect x="-6" y="${-railTop - 4}" width="12" height="9" rx="4.5" fill="#8FDDCA" stroke="#4A9C8B" stroke-width="1.3"/>
          <path d="M-3 ${-railTop - 1}h5" stroke="#F7FFF0" stroke-width="1.8" stroke-linecap="round"/>
        </g>`,
      });
    }
  }
  return out;
}

// Both cubicles share the centre panel. The shell and sliding track use the
// same footprints as the static walls and the dynamic door colliders.
function restroomPartitionSections() {
  return Object.values(MARKET_RESTROOMS).flatMap(({ room, sides, stalls, gender }) => {
    const men = gender === 'men';
    const trim = men ? '#479D8A' : '#D47398';
    const face = men ? '#AFE8D9' : '#F8B7CD';
    const edge = men ? '#E4FAF4' : '#FFF0F6';
    const rise = 78;
    const panels = sides.flatMap(wall => [0, 1, 2].map(index => {
      const span = wall.height / 3;
      const dx = wall.slant * span;
      const w = wall.width;
      const y = wall.y + span * index;
      const x = wall.x + wall.slant * (y - wall.y - wall.height / 2);
      const sortY = groundSpanSortY(y, y + span);
      return { sortY, markup: `<g data-market-restroom-partition="${wall.id}" data-market-enclosed="${room}" visibility="hidden"
          data-sort-y="${sortY}" pointer-events="none" transform="translate(${x} ${y})">
        <path d="M0 0l${dx} ${span}v${-rise}l${-dx} ${-span}Z" fill="${face}" stroke="${trim}" stroke-width="1.2"/>
        <path d="M0 ${-rise}h${w}l${dx} ${span}h${-w}Z" fill="${edge}" stroke="${trim}" stroke-width="1.25"/>
        <path d="M${w} ${-rise}l${dx} ${span}v${rise}l${-dx} ${-span}Z" fill="${face}" stroke="${trim}" stroke-width="1.25"/>
        <path d="M2 ${5 - rise}l${dx - 1} ${span - 5}" fill="none" stroke="white" stroke-width="1.6" stroke-linecap="round"/>
        ${index === 2 ? `<rect x="${dx}" y="${span - rise}" width="${w}" height="${rise}" rx="4" fill="${edge}" stroke="${trim}" stroke-width="1.5"/>
        <path d="M${dx + 3} ${span - rise + 5}v${rise - 12}" stroke="white" stroke-width="1.7" stroke-linecap="round"/>` : ''}
      </g>` };
    }));
    for (const { back, jambs, opening, stationId, number, at } of stalls) {
      const rearY = back.y + back.height;
      panels.push({ sortY: rearY, markup: `<g data-market-stall-back="${stationId}" data-market-enclosed="${room}" visibility="hidden"
          data-sort-y="${rearY}" transform="translate(${back.x} ${rearY})" pointer-events="none">
        <rect y="${-rise - back.height}" width="${back.width}" height="${rise + back.height}" rx="5" fill="${edge}" stroke="${trim}" stroke-width="1.4"/>
        <rect y="${-rise}" width="${back.width}" height="${rise}" rx="4" fill="${face}" stroke="${trim}" stroke-width="1.2"/>
        <rect x="8" y="${6 - rise}" width="${back.width - 16}" height="${rise - 12}" rx="8" fill="${edge}"/>
        <path d="M12 ${11 - rise}h${back.width - 24}" stroke="white" stroke-width="2" stroke-linecap="round"/>
        ${[24, back.width - 24].map(x => petalBlossom(x, 24 - rise, 5, face, trim)).join('')}
      </g>` });
      const y = opening.linePos;
      const width = opening.spanMax - opening.spanMin;
      const half = width / 2;
      const door = renderSlidingDoorPanels({
        id: opening.id, width, height: rise - 8, openness: 0, variant: 'restroom', approach: 'south',
        surfaceFill: face, accentInk: trim, throughOpening: true,
      });
      const walls = jambs.map(wall => `<g transform="translate(${wall.x - at.x} 0)">
        <rect y="${-rise}" width="${wall.width}" height="${rise + 4}" rx="3" fill="${edge}" stroke="${trim}" stroke-width="1.3"/>
        <rect x="3" y="${4 - rise}" width="${wall.width - 6}" height="${rise - 5}" rx="3" fill="${face}" opacity=".75"/>
        <path d="M3 0h${wall.width - 6}" stroke="${trim}" stroke-width="2" opacity=".6"/>
      </g>`).join('');
      panels.push({ sortY: y, markup: `<g data-market-stall="${stationId}" data-market-enclosed="${room}" visibility="hidden"
          data-market-door="${opening.id}" data-market-door-axis="${opening.axis}" data-occupied="false"
          role="button" aria-label="Toilet stall ${number} 卫生间隔间 ${number}" tabindex="-1" aria-hidden="true"
          data-sort-y="${y}" data-ground-x="${at.x}" data-ground-y="${y}" transform="translate(${at.x} ${y})">
        <rect x="${-half}" y="${-rise}" width="${width}" height="${rise + 4}" fill="transparent"/>
        <g pointer-events="none">
          ${walls}
          ${door}
          <g transform="translate(${-half - 16} ${21 - rise})">
            <circle r="8" fill="#FFF8DF" stroke="${trim}" stroke-width="1.2"/>
            <text y="3.6" font-size="10" text-anchor="middle" font-weight="900" fill="${men ? '#226653' : '#9C3F68'}">${number}</text>
          </g>
          <g transform="translate(${half + 21} ${21 - rise})">
            <circle r="8" fill="white" stroke="${trim}" stroke-width="1"/>
            <g data-stall-free=""><circle r="6.2" fill="#43BA94"/><path d="M-3 0l2 2.2L3 -2" fill="none" stroke="white" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></g>
            <g data-stall-locked="" display="none"><circle r="6.2" fill="#EF6788"/><path d="M-2 0v-2a2 2 0 0 1 4 0v2" fill="none" stroke="white" stroke-width="1.3"/><rect x="-3" y="-1" width="6" height="5" rx="1" fill="white"/></g>
          </g>
        </g>
      </g>` });
    }
    return panels;
  });
}

/** 站台触控热区（图10：no_purchase_sign 是贴地文字，热区画在地面贴纸处而非立杆上方） */
export function marketStationHitRect(station: MarketStationDef): { x: number; y: number; width: number; height: number } {
  if (station.id === 'no_purchase_sign') return { x: -station.w * 0.55, y: -16, width: station.w * 1.1, height: 32 };
  return { x: -station.w * 0.5, y: -station.h, width: station.w, height: station.h };
}

/** 超市静态底图：设施、商品贴位与分区地面（人物由 SceneRenderer 的动态实体负责）。 */
export function renderMarketSceneSVG(opts: MarketSceneRenderOptions): string {
  const ySorted: Array<{ sortY: number; order: number; markup: string }> = [];
  const groundArt: string[] = [];
  let seq = 0;
  for (const section of [
    ...marketDividerSections(),
    ...marketInteriorDoorSections(),
    ...restroomPartitionSections(),
    ...marketBarrierGateSections('gate_one_way_entry', Boolean(opts.oneWayGateOpen)),
    ...marketBarrierGateSections('gate_checkout_exit', Boolean(opts.checkoutGateOpen)),
  ]) {
    ySorted.push({ ...section, order: seq++ });
  }

  // ── 1. 全部实景设施（复用 M4 高拟真 SVG 资产库） ──
  for (const st of MARKET_STATIONS) {
    if (st.id === 'checkout_counter') {
      // 后层防疲劳地垫与两侧回折翼排在老板/收银员（y=252）之前
      const sortY = 224;
      ySorted.push({
        sortY, order: seq++,
        markup: `<g data-market-checkout-rim="" data-market-public-entity="" data-sort-y="${sortY}" transform="translate(${st.x} ${st.y})"
          aria-hidden="true" pointer-events="none">${renderCheckoutRearRimSVG()}</g>`,
      });
    }
    const art = renderMarketStationArtSVG(st.id, { ...opts, restroomActive: opts.restroomActiveFor ? opts.restroomActiveFor(st.id) : opts.restroomActive ?? null });
    if (st.id === 'cart_rack' || st.id === 'cart_return') {
      const count = st.id === 'cart_rack' ? opts.cartRackCount ?? 5 : opts.returnedCartCount ?? 0;
      groundArt.push(`<g data-cart-count="${st.id}">${renderFloorDecal({ text: `× ${count}`, x: st.x, y: st.y + 18, tone: 'checkout', width: 86 })}</g>`);
    } else if (st.id === 'cart_parking') {
      groundArt.push(renderFloorDecal({ text: 'PARK CART', x: st.x, y: st.y - 16, tone: 'nocart', width: 108 }));
    } else if (st.id === 'no_purchase_sign') {
      groundArt.push(`<g transform="translate(${st.x} ${st.y})">${art}</g>`);
    }
    const hit = marketStationHitRect(st);
    const en = st.en.replaceAll('&', '&amp;');
    const shelf = st.id === 'stand_produce' || st.id === 'shelf_grocery' || st.id === 'stand_decor' || st.hasDoor;
    const room = marketRoomsAt({ x: st.x, y: st.y });
    const state = room ? ` data-market-enclosed="${room}" visibility="hidden" aria-hidden="true"` : ' data-market-public-entity=""';
    const portalFoot = st.id === 'entrance_door' || st.id === 'exit_door' ? PORTAL_FACE_ANCHORS[st.id] : null;
    // The face and both moving leaves land against the wall. The walk-to point
    // belongs to the portal transaction and does not set its rendering depth.
    const x = portalFoot?.x ?? st.x;
    const y = portalFoot?.y ?? st.y;
    const depth = portalFoot ? ` data-market-portal-face="" data-ground-x="${x}" data-ground-y="${y}"` : '';
    ySorted.push({
      sortY: y,
      order: seq++,
      markup: `<g class="market-station" data-market-station="${st.id}" data-word-en="${en}" data-word-zh="${st.zh}" data-sort-y="${y}" tabindex="${room ? -1 : 0}" role="button" aria-label="${en} ${st.zh}" transform="translate(${x} ${y})"${state}${depth}>
        ${shelf ? `<rect data-market-shelf-header="" x="${8 - st.w / 2}" y="${4 - st.h}" width="${st.w - 16}" height="24" fill="transparent"/>` : ''}
        <rect data-market-station-hit="" x="${hit.x}" y="${hit.y}" width="${hit.width}" height="${hit.height}" fill="transparent" data-scene-hit=""/>
        <g class="market-station-art" pointer-events="none">${st.id === 'no_purchase_sign' ? '' : art}</g>
      </g>`,
    });
  }

  // 每个选购位独立可点，放在所属货架前景。
  for (const slot of MARKET_SKU_SLOTS) {
    const en = slot.item.en.replaceAll('&', '&amp;');
    const stock = opts.shelfStocks[slot.item.id] ?? 0;
    const isHighlighted = Boolean(opts.highlightSkuIds?.has(slot.item.id));
    const recipeNeed = opts.recipeNeeds?.get(slot.item.id) ?? 0;
    const parentStation = MARKET_STATION_MAP.get(slot.stationId);
    const skuSortY = parentStation?.y ?? slot.y;
    ySorted.push({
      sortY: skuSortY,
      order: seq++,
      markup: `<g class="market-sku-item${stock <= 0 ? ' is-out' : ''}${isHighlighted ? ' is-task-target' : ''}" data-market-sku="${slot.item.id}" data-station="${slot.stationId}" data-market-public-entity="" data-depth-priority="1" data-stock="${stock}" data-recipe-need="${recipeNeed}" data-word-en="${en}" data-word-zh="${slot.item.zh}" data-sort-y="${skuSortY}" tabindex="0" role="button" aria-label="${marketSkuLabel(slot, recipeNeed).replaceAll('&', '&amp;')}" transform="translate(${slot.x} ${slot.y})">
        ${renderMarketSkuInnerSVG(slot, stock, isHighlighted, recipeNeed)}
      </g>`,
    });
  }

  // 主角、宠物、职员与顾客是 SceneRenderer 的动态实体（MarketSimulation / SceneNpcLayer），
  // 不在静态底图里：这里只剩设施与商品。

  ySorted.sort(compareSceneDepth);

  const roomClipDefs = Object.entries(MARKET_ENCLOSURES).map(([room, { x0, y0, x1, y1 }]) =>
    `<clipPath id="market-room-${svgUid()}" data-market-room-clip="${room}"><rect x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}"/></clipPath>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${opts.camX.toFixed(1)} ${opts.camY.toFixed(1)} ${opts.viewW.toFixed(1)} ${opts.viewH.toFixed(1)}" preserveAspectRatio="xMidYMid meet" class="room-svg market-2d-svg" data-market-world="${MARKET_WORLD_W}x${MARKET_WORLD_H}" role="group" aria-label="星光超市">
    <style>
      .market-taking-cart .market-player [data-shopping-cart] { visibility: hidden; }
    </style>
    <defs>${roomClipDefs}</defs>
    <g class="layer-backdrop" data-layer="backdrop">
      ${renderMarketInterior()}
    </g>
    <g class="layer-ground-fx" data-layer="ground-fx" pointer-events="none">
      <g data-market-public-entity="" aria-hidden="true">${groundArt.join('')}</g>
    </g>
    <g class="layer-y-sorted" data-layer="y-sorted">
      ${ySorted.map((e) => e.markup).join('')}
    </g>
    <g class="layer-foreground" data-layer="foreground"></g>
    <!-- 打烊后的室内夜色：入口灯保留在灯光层之外，亮度由 MarketSimulation 按营业表写入 -->
    <rect class="tw-night tw-night-indoor" x="-60" y="-360" width="${MARKET_WORLD_W + 120}" height="${MARKET_WORLD_H + 420}" pointer-events="none"/>
    <g class="layer-fx" data-layer="fx"></g>
  </svg>`;
}
