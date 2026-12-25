import { TOILET } from '../../interaction/toilet';
import type { SceneDef, SceneZoneDef } from '../contracts';
import type { CameraWorldBounds } from '../contracts';
import { SEWING_DRAWER, SUPERMARKET_ITEMS, type SupermarketItemDef } from '../../inventory/shopCatalog';
import { build2DNavGrid, type NavGrid, type Vec2 } from '../../home/roomNav';
import type { DirectedGateDef } from '../mapRegistry';
import type { EntityAuditInstance, EntityBuildManifest } from '../entityAudit';
import { registryFromManifest } from '../entityAudit';
import type { EntityGeometryRegistry } from '../entityRegistry';
import type { ColliderPart, GeometryDef, GeometryShape, LocalAnchor, LocalAnchorKind } from '../navigation/entityGeometry';
import { NPC_FOOTPRINT, PLAYER_FOOTPRINT } from '../movement/actorFootprints';
import type { ActorFootprint } from '../navigation/collision';
import { buildEntityNavGrid, type EntityNavGrid } from '../navigation/entityNav';
import type { FacingDir } from '../../types';
import { HOME_INDOOR_PROFILE } from '../actor/indoorActorProfile';
import {
  MARKET_CHECKOUT_WORKSPACE, MARKET_ENCLOSURES, MARKET_EXTENTS, MARKET_GATE_OPENINGS, MARKET_LAYOUT_WALLS,
  MARKET_NPC_STANDS, MARKET_PORTAL_POINTS, MARKET_SHELF_ROWS, MARKET_STATION_LAYOUT,
  type MarketRoom, type MarketStationId,
} from './marketLayout';
import { marketSeatLocalAnchors } from './marketSeats';

export type { MarketStationId } from './marketLayout';

export const MARKET_WORLD_MIN_X = 0;
export const MARKET_WORLD_MAX_X = MARKET_EXTENTS.width;
export const MARKET_WORLD_W = MARKET_EXTENTS.width;
export const MARKET_WORLD_H = MARKET_EXTENTS.height;
export const MARKET_VIEW_H = HOME_INDOOR_PROFILE.camera.viewH;
export const MARKET_WALL_H = MARKET_EXTENTS.publicFloorY;
export const MARKET_AISLE_MIN_Y = MARKET_EXTENTS.publicFloorY;
export const MARKET_AISLE_MAX_Y = MARKET_EXTENTS.floor.y1;

export const MARKET_CAMERA_BOUNDS: CameraWorldBounds = {
  worldMinX: 0,
  worldMaxX: MARKET_WORLD_W,
  worldMinY: MARKET_EXTENTS.minY,
  worldMaxY: MARKET_WORLD_H,
  cameraAxes: 'xy',
  ...HOME_INDOOR_PROFILE.camera,
  defaultViewW: 518,
  minViewH: MARKET_VIEW_H,
  maxViewH: MARKET_VIEW_H,
};

export function marketCameraBoundsFor(room: MarketRoom | null): CameraWorldBounds {
  if (!room) return MARKET_CAMERA_BOUNDS;
  const { x0, x1, y0, y1 } = MARKET_ENCLOSURES[room];
  return {
    ...MARKET_CAMERA_BOUNDS, cameraAxes: 'fixed',
    worldMinX: x0, worldMaxX: x1, worldMinY: y0, worldMaxY: y1,
  };
}

export type MarketZoneId = 'entrance' | 'market' | 'checkout' | 'dining';

export interface MarketZoneSpec extends SceneZoneDef {
  readonly id: MarketZoneId;
  readonly accent: string;
}

/** First focus opens on the north wall. Lower aisle views are optional manual targets. */
export const MARKET_ZONE_FOCUS_POINTS = {
  entrance: [{ x: 252, y: 180 }],
  market: [{ x: 960, y: 180 }, { x: 640, y: 180 }, { x: 1280, y: 180 }, { x: 960, y: 360 }],
  checkout: [{ x: 1700, y: 180 }, { x: 1700, y: 340 }],
  dining: [{ x: 2140, y: 180 }, { x: 2140, y: 340 }],
} as const satisfies Record<MarketZoneId, readonly Vec2[]>;

const MARKET_ZONE_DETAILS = [
  { id: 'entrance', en: 'Entrance & Carts', zh: '入口与推车', icon: '🛒', minX: 0, maxX: 460, accent: '#F472B6', neighbors: { right: 'market' } },
  { id: 'market', en: 'Market', zh: '双排卖场', icon: '🍎', minX: 460, maxX: 1460, accent: '#22C55E', neighbors: { left: 'entrance', right: 'checkout' } },
  { id: 'checkout', en: 'Checkout & Exit', zh: '收银与出口', icon: '💳', minX: 1460, maxX: 1960, accent: '#EC4899', neighbors: { left: 'market', right: 'dining' } },
  { id: 'dining', en: 'Dining & Restroom', zh: '餐饮与卫生间', icon: '🍽️', minX: 1960, maxX: MARKET_WORLD_W, accent: '#F59E0B', neighbors: { left: 'checkout' } },
] as const;

export const MARKET_PANORAMA_ZONES: readonly MarketZoneSpec[] = MARKET_ZONE_DETAILS.map(zone => {
  const focus = MARKET_ZONE_FOCUS_POINTS[zone.id][0];
  return { ...zone, centerX: focus.x, centerY: focus.y, focusAnchor: focus };
});

/** 角色、门户及工作台交付共用的脚点。 */
export const MARKET_ANCHORS = {
  entranceSpawn: MARKET_PORTAL_POINTS.entrance.approach as Readonly<Vec2>,
  playerSpawn: MARKET_PORTAL_POINTS.entrance.approach as Readonly<Vec2>,
  petSpawn: MARKET_PORTAL_POINTS.entrance.pet as Readonly<Vec2>,
  leoPos: MARKET_NPC_STANDS.m_leo_work,
  cashierStand: MARKET_CHECKOUT_WORKSPACE.cashier,
  customerQueue: MARKET_CHECKOUT_WORKSPACE.customer,
  checkoutScanner: MARKET_CHECKOUT_WORKSPACE.scanner,
  checkoutHandoff: MARKET_CHECKOUT_WORKSPACE.handoff,
  checkoutBag: { x: 1864, y: 308 },
  exitTarget: MARKET_PORTAL_POINTS.exit.approach,
  stockStaffPos: MARKET_NPC_STANDS.m_stock_work,
  foodStaffPos: MARKET_NPC_STANDS.m_food_work,
  warehousePetWait: MARKET_GATE_OPENINGS.gate_warehouse.petWait,
  restroomMenPetWait: MARKET_GATE_OPENINGS.gate_restroom_men.petWait,
  restroomWomenPetWait: MARKET_GATE_OPENINGS.gate_restroom_women.petWait,
} as const;

export interface MarketStationDef {
  readonly id: MarketStationId;
  readonly zone: MarketZoneId;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly standX: number;
  readonly standY: number;
  readonly hasDoor?: boolean;
  readonly browseSpeechGroup?: string;
  /**
   * 57 号 M3 去重：这个站台的地面占地（碰撞 + 导航都从它来；世界坐标矩形）。省略 = 没有地面占地（门洞 / 门禁闸 / 地面标线 /
   * 沿用现状不阻挡的设施，理由见 MARKET_STATION_NON_SOLID）。以前占地写在另一张表 MARKET_SOLID_RECTS 里，靠 MARKET_SOLID_STATION 手工对回站台。
   */
  readonly solid?: readonly { readonly id: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number }[];
}

const MARKET_STATION_DETAILS = {
  entrance_door: { zone: 'entrance', en: 'Entrance', zh: '超市入口', icon: '🚪' },
  locker_bank: { zone: 'entrance', en: 'Bag Lockers', zh: '储物柜', icon: '🔐' },
  cart_rack: { zone: 'entrance', en: 'Shopping Carts', zh: '购物车架', icon: '🛒' },
  one_way_gate: { zone: 'entrance', en: 'One-Way Entry', zh: '单向入口闸', icon: '🚧' },
  promo_board: { zone: 'entrance', en: 'Menu Chalkboard', zh: '今日特惠展板', icon: '🍎' },
  sanitizer_station: { zone: 'entrance', en: 'Wash Zone', zh: '洗手消毒台', icon: '🧴' },
  entrance_bench: { zone: 'entrance', en: 'Waiting Bench', zh: '等候长椅', icon: '☕' },
  stand_produce: { zone: 'market', en: 'Fresh Produce', zh: '蔬果中岛', icon: '🍎', browseSpeechGroup: 'sm_browse_produce' },
  shelf_grocery: { zone: 'market', en: 'Bakery & Grain', zh: '面包粮油架', icon: '🍞' },
  fridge_meat: { zone: 'market', en: 'Meat & Eggs', zh: '肉蛋冷柜', icon: '🥩', hasDoor: true, browseSpeechGroup: 'sm_browse_meat' },
  freezer_seafood: { zone: 'market', en: 'Seafood Freezer', zh: '海鲜冰柜', icon: '🐟', hasDoor: true, browseSpeechGroup: 'sm_browse_seafood' },
  fridge_dairy: { zone: 'market', en: 'Dairy & Drinks', zh: '乳品饮料柜', icon: '🥛', hasDoor: true, browseSpeechGroup: 'sm_browse_dairy' },
  stand_decor: { zone: 'market', en: 'Home & Themes', zh: '家居主题展台', icon: '🎨', browseSpeechGroup: 'sm_browse_decor' },
  no_purchase_sign: { zone: 'checkout', en: 'No-Purchase Exit', zh: '无购物通道地面标识', icon: '🚶' },
  checkout_counter: { zone: 'checkout', en: 'Checkout Counter', zh: '阿阳收银台', icon: '💳' },
  pickup_counter: { zone: 'checkout', en: 'Pickup & Packing', zh: '打包领取台', icon: '🛍️' },
  cart_return: { zone: 'checkout', en: 'Cart Return', zh: '还车区', icon: '🛒' },
  exit_door: { zone: 'checkout', en: 'Exit to Town', zh: '出口回小镇', icon: '🏡' },
  warehouse_rack: { zone: 'checkout', en: 'Stock Room Racks', zh: '仓库货箱架', icon: '📦' },
  warehouse_trolley: { zone: 'checkout', en: 'Restock Trolley', zh: '补货手推车', icon: '🛒' },
  warehouse_locker: { zone: 'checkout', en: 'Staff Locker', zh: '员工更衣柜', icon: '🧥' },
  warehouse_break_nook: { zone: 'checkout', en: 'Bench', zh: '员工休息座', icon: '☕' },
  warehouse_supply_crates: { zone: 'checkout', en: 'Dispatch Board', zh: '备货清单箱', icon: '📋' },
  snack_counter: { zone: 'dining', en: 'Cake Cabinet', zh: '简餐小吧台', icon: '🥐' },
  dining_table: { zone: 'dining', en: 'Dining Table', zh: '餐饮休息桌', icon: '🍽️' },
  water_dispenser: { zone: 'dining', en: 'Water Dispenser', zh: '免费饮水机', icon: '🚰' },
  trash_bin: { zone: 'dining', en: 'Trash Bin', zh: '分类垃圾桶', icon: '♻️' },
  cart_parking: { zone: 'dining', en: 'Cart Parking', zh: '推车停放位', icon: '🅿️' },
  restroom_toilet_m1: { zone: 'dining', ...TOILET.noun, icon: '🚽' },
  restroom_toilet_m2: { zone: 'dining', ...TOILET.noun, icon: '🚽' },
  restroom_toilet_w1: { zone: 'dining', ...TOILET.noun, icon: '🚽' },
  restroom_toilet_w2: { zone: 'dining', ...TOILET.noun, icon: '🚽' },
  restroom_sink_men: { zone: 'dining', en: 'Restroom Sink', zh: '男卫洗手台', icon: '🧼' },
  restroom_dryer_men: { zone: 'dining', en: 'Hand Dryer', zh: '男卫烘手机', icon: '💨' },
  restroom_sink_women: { zone: 'dining', en: 'Restroom Sink', zh: '女卫洗手台', icon: '🧼' },
  restroom_dryer_women: { zone: 'dining', en: 'Hand Dryer', zh: '女卫烘手机', icon: '💨' },
} satisfies Record<MarketStationId, Omit<MarketStationDef, 'id' | 'x' | 'y' | 'w' | 'h' | 'standX' | 'standY' | 'solid'>>;

export const MARKET_STATIONS: readonly MarketStationDef[] = (Object.keys(MARKET_STATION_LAYOUT) as MarketStationId[]).map(id => {
  const layout = MARKET_STATION_LAYOUT[id];
  const { at, width, height, stand } = layout;
  return {
    id, ...MARKET_STATION_DETAILS[id],
    x: at.x, y: at.y, w: width, h: height,
    standX: stand.x, standY: stand.y,
    ...('floor' in layout
      ? {
          solid: [
            { ...layout.floor, x: at.x + layout.floor.x, y: at.y + layout.floor.y },
            ...('wings' in layout ? layout.wings.map((w) => ({ ...w, x: at.x + w.x, y: at.y + w.y })) : []),
          ],
        }
      : {}),
  };
});

export const MARKET_STATION_MAP = new Map<MarketStationId, MarketStationDef>(
  MARKET_STATIONS.map((s) => [s.id, s]),
);

export const MARKET_DIRECTED_GATES: readonly DirectedGateDef[] = [
  { ...MARKET_GATE_OPENINGS.gate_one_way_entry, id: 'gate_one_way_entry', mapId: 'supermarket', kind: 'one_way_entry', allowedDir: 1, openingClearance: 2 },
  {
    ...MARKET_GATE_OPENINGS.gate_staff_entry, id: 'gate_staff_entry', mapId: 'supermarket', kind: 'staff_only', allowedDir: 0,
    openingClearance: 2, blockPet: true, petWaitAnchor: MARKET_GATE_OPENINGS.gate_staff_entry.petWait,
    restrictedBounds: null,
  },
  { ...MARKET_GATE_OPENINGS.gate_checkout_exit, id: 'gate_checkout_exit', mapId: 'supermarket', kind: 'checkout_exit', allowedDir: 1, openingClearance: 2 },
  {
    ...MARKET_GATE_OPENINGS.gate_warehouse, id: 'gate_warehouse', mapId: 'supermarket', kind: 'staff_only', allowedDir: 0,
    openingClearance: 2, blockPet: true, petWaitAnchor: MARKET_ANCHORS.warehousePetWait,
    restrictedBounds: MARKET_ENCLOSURES.warehouse,
  },
  {
    ...MARKET_GATE_OPENINGS.gate_restroom_men, id: 'gate_restroom_men', mapId: 'supermarket', kind: 'restroom', allowedDir: 0,
    openingClearance: 2, blockPet: true, petWaitAnchor: MARKET_ANCHORS.restroomMenPetWait, restroomGender: 'men',
  },
  {
    ...MARKET_GATE_OPENINGS.gate_restroom_women, id: 'gate_restroom_women', mapId: 'supermarket', kind: 'restroom', allowedDir: 0,
    openingClearance: 2, blockPet: true, petWaitAnchor: MARKET_ANCHORS.restroomWomenPetWait, restroomGender: 'women',
  },
  {
    ...MARKET_GATE_OPENINGS.gate_staff_link, id: 'gate_staff_link', mapId: 'supermarket', kind: 'staff_only', allowedDir: 0,
    openingClearance: 2, blockPet: true, petWaitAnchor: MARKET_GATE_OPENINGS.gate_staff_link.petWait,
    restrictedBounds: null,
  },
];

export interface MarketSkuSlot {
  readonly item: SupermarketItemDef;
  readonly stationId: MarketStationId;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly standX: number;
  readonly standY: number;
}

const SLOT_W = 40;
const SLOT_H = 36;

function buildMarketSkuSlots(): readonly MarketSkuSlot[] {
  const items = new Map<string, SupermarketItemDef>(SUPERMARKET_ITEMS.map(item => [item.id, item]));
  const slots = new Map<string, MarketSkuSlot>();
  for (const [key, rows] of Object.entries(MARKET_SHELF_ROWS)) {
    const stationId = key as keyof typeof MARKET_SHELF_ROWS;
    const station = MARKET_STATION_MAP.get(stationId)!;
    for (const row of rows) {
      row.slots.forEach((skuId, index) => {
        const item = items.get(skuId);
        if (!item || slots.has(skuId)) throw new Error('Invalid supermarket shelf entry: ' + skuId);
        const x = station.x + (index - (row.slots.length - 1) / 2) * row.step;
        slots.set(skuId, {
          item, stationId, x, y: station.y + row.y, w: SLOT_W, h: SLOT_H,
          // Leave the tapped product and its price tag beside the avatar after approach.
          standX: x + (x <= station.x ? -48 : 48), standY: station.standY,
        });
      });
    }
  }
  return SUPERMARKET_ITEMS.map(item => {
    const slot = slots.get(item.id);
    if (!slot) throw new Error('No shelf slot for supermarket SKU: ' + item.id);
    return slot;
  });
}

export const MARKET_SKU_SLOTS = buildMarketSkuSlots();
/** Child products are mounted only while the drawer is open. Its stand and transfer point stay on the parent. */
export const MARKET_SEWING_DRAWER = MARKET_STATION_MAP.get(SEWING_DRAWER.station)!;
export const MARKET_STOCK_IDS = [...MARKET_SKU_SLOTS.map(slot => slot.item.id), ...SEWING_DRAWER.items.map(item => item.id)];

export const MARKET_SKU_SLOT_MAP = new Map<string, MarketSkuSlot>(
  MARKET_SKU_SLOTS.map((s) => [s.item.id, s]),
);

export function projectedSkuHitPx(slot: MarketSkuSlot, stageW: number, viewW: number, stageH: number): number {
  if (stageW <= 0 || viewW <= 0 || stageH <= 0) return 48;
  const scaleX = stageW / viewW;
  const scaleY = stageH / MARKET_VIEW_H;
  const scale = Math.min(scaleX, scaleY);
  return Math.min(slot.w, slot.h) * scale;
}

export function shouldUseStandZoomStrip(slot: MarketSkuSlot, stageW: number, viewW: number, stageH: number): boolean {
  return projectedSkuHitPx(slot, stageW, viewW, stageH) < 44;
}

export function marketZoneForPoint(x: number, _y: number): MarketZoneId {
  const px = Math.min(MARKET_WORLD_W - 0.001, Math.max(0, x));
  return MARKET_PANORAMA_ZONES.find(z => px >= z.minX && px < z.maxX)?.id ?? 'entrance';
}

export function marketZoneForX(x: number): MarketZoneId {
  return marketZoneForPoint(x, 300);
}

/** 超市北墙：世界地形（不是站台），导航网格和实体注册表都从这里取 */
export const MARKET_WALL_RECTS = MARKET_LAYOUT_WALLS;

/**
 * 超市静态障碍矩形（北墙 + 各站台的 solid 占地）。57 号 M3 去重：站台的占地只在 MARKET_STATIONS[].solid 里写一次，
 * 这里是派生视图（顺序 = 北墙 + 站台顺序，和 38 号起的那张表逐项相同，导航栅格不变），给 buildMarketNavGrid 和审计用。
 */
export const MARKET_SOLID_RECTS = [...MARKET_WALL_RECTS, ...MARKET_STATIONS.flatMap((s) => s.solid ?? [])] as const;

let coarseGridCache: NavGrid | null = null;

/** Geometry frame for the public floor and both enclosed north-wall rooms. */
export function buildMarketNavGrid(): NavGrid {
  if (coarseGridCache) return coarseGridCache;
  const originX = 0;
  const originY = -160;
  const cs = 20;
  const cols = MARKET_WORLD_W / cs;
  const rows = (MARKET_WORLD_H + 160) / cs;
  const blockedRects: Array<{ id: string; x: number; y: number; width: number; height: number }> = [];
  for (const rect of MARKET_SOLID_RECTS) {
    const slant = 'slant' in rect && typeof rect.slant === 'number' ? rect.slant : 0;
    if (slant === 0) {
      blockedRects.push(rect);
      continue;
    }
    const midY = rect.y + rect.height / 2;
    const midX = rect.x + rect.width / 2;
    const hw = rect.width / 2;
    const r0 = Math.max(0, Math.floor((rect.y - originY) / cs));
    const r1 = Math.min(rows - 1, Math.floor((rect.y + rect.height - 0.001 - originY) / cs));
    for (let r = r0; r <= r1; r++) {
      const ry0 = originY + r * cs;
      const ry1 = ry0 + cs;
      const yA = Math.max(rect.y, ry0);
      const yB = Math.min(rect.y + rect.height, ry1);
      if (yB <= yA) continue;
      const cxA = midX + (yA - midY) * slant;
      const cxB = midX + (yB - midY) * slant;
      const xMin = Math.min(cxA, cxB) - hw;
      const xMax = Math.max(cxA, cxB) + hw;
      blockedRects.push({ id: rect.id, x: xMin, y: yA, width: xMax - xMin, height: yB - yA });
    }
  }
  coarseGridCache = build2DNavGrid({
    originX,
    originY,
    cols,
    rows,
    cellSize: cs,
    defaultWalkable: true,
    blockedRects,
  });
  coarseGridCache = {
    ...coarseGridCache, floorMinX: MARKET_EXTENTS.floor.x0, floorMaxX: MARKET_EXTENTS.floor.x1,
    floorMinY: MARKET_EXTENTS.floor.y0, floorMaxY: MARKET_EXTENTS.floor.y1,
  };
  return coarseGridCache;
}

// ───────────────────── 57 号 M3：超市实体几何注册表 ─────────────────────

/** 超市在实体几何注册表里的地图 id */
export const MARKET_MAP_ID = 'supermarket';
const MARKET_BLOCKS: readonly string[] = ['player', 'npc', 'pet'];

/**
 * 57 号 M2-1：超市主角 / 跟随宠物寻路用的导航细格——从实体注册表派生（墙体与设施占地，按身位膨胀），
 * 地板外框抄布局粗格（20 → 细格 10）。按注册表身份 + 几何版本缓存；MarketSimulation 在 onCommit 里版本变了才重建。
 */
export function buildMarketEntityNav(registry: EntityGeometryRegistry, footprint: ActorFootprint = PLAYER_FOOTPRINT): EntityNavGrid {
  return buildEntityNavGrid({ registry, mapId: MARKET_MAP_ID, bounds: buildMarketNavGrid(), footprint });
}

/** 各站台的资产 id：和 renderers/marketScene.ts 画出来的 data-asset-id 同名（单测逐个核对渲染结果） */
const MARKET_STATION_ASSET: Readonly<Record<MarketStationId, string>> = {
  entrance_door: 'market.fixture.door',
  exit_door: 'market.fixture.door',
  locker_bank: 'market.fixture.locker',
  cart_rack: 'market.fixture.cart_rack',
  one_way_gate: 'market.fixture.one_way_gate',
  promo_board: 'market.fixture.promo_board',
  sanitizer_station: 'market.fixture.sanitizer_station',
  entrance_bench: 'market.fixture.entrance_bench',
  stand_produce: 'market.fixture.produce_island',
  shelf_grocery: 'market.fixture.grocery_shelf',
  fridge_meat: 'market.fixture.chiller',
  freezer_seafood: 'market.fixture.freezer',
  fridge_dairy: 'market.fixture.dairy_fridge',
  stand_decor: 'market.fixture.grocery_shelf',
  no_purchase_sign: 'market.fixture.no_purchase_sign',
  checkout_counter: 'market.fixture.checkout',
  pickup_counter: 'market.fixture.pickup',
  cart_return: 'market.fixture.cart_return',
  warehouse_rack: 'market.fixture.warehouse_rack',
  warehouse_trolley: 'market.fixture.trolley',
  warehouse_locker: 'market.fixture.warehouse_locker',
  warehouse_break_nook: 'market.fixture.warehouse_break_nook',
  warehouse_supply_crates: 'market.fixture.warehouse_supply_crates',
  snack_counter: 'market.fixture.snack_counter',
  dining_table: 'market.fixture.dining_table',
  water_dispenser: 'market.fixture.water_dispenser',
  trash_bin: 'market.fixture.trash_bin',
  cart_parking: 'market.fixture.cart_parking',
  restroom_toilet_m1: TOILET.assetId,
  restroom_toilet_m2: TOILET.assetId,
  restroom_toilet_w1: TOILET.assetId,
  restroom_toilet_w2: TOILET.assetId,
  restroom_sink_men: 'market.fixture.restroom_sink',
  restroom_dryer_men: 'market.fixture.restroom_dryer',
  restroom_sink_women: 'market.fixture.restroom_sink',
  restroom_dryer_women: 'market.fixture.restroom_dryer',
} as const;

/** 没有 solid 的站台为什么不阻挡（57 号 §3.2：物理 none 必须有明确理由） */
const MARKET_STATION_NON_SOLID: Readonly<Partial<Record<MarketStationId, string>>> = {
  entrance_door: 'door-opening: 门洞，进出由成对门户（MARKET_SCENE_DEF.portals）处理，无几何阻挡；站位 = 门户的 approachAnchor',
  exit_door: 'door-opening: 门洞，进出由成对门户（MARKET_SCENE_DEF.portals）处理，无几何阻挡；站位 = 门户的 approachAnchor',
  one_way_gate: 'gate: 单向入口闸，通行由有向门禁 gate_one_way_entry 控制，无几何阻挡',
  no_purchase_sign: 'floor-decal: 无购物出口地面贴纸文字（贴地标识，不阻挡通行）',
  cart_parking: 'floor-decal: 推车停放位是地面标线，不阻挡',
  warehouse_trolley: 'dynamic: 补货车是可推动的动态实体，本身不占货架位；推它的人用推车身位（PUSHING_PLAYER_FOOTPRINT，见 core/scene/actorFootprints.ts）',
};

function marketFacing(from: Vec2, to: Vec2): FacingDir {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  return Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : dy >= 0 ? 'down' : 'up';
}

function marketAnchor(id: string, kind: LocalAnchorKind, world: Vec2, origin: Vec2, facing?: FacingDir): LocalAnchor {
  return { id, kind, point: { x: world.x - origin.x, y: world.y - origin.y }, ...(facing ? { facing } : {}) };
}

function marketDef(defId: string, assetId: string, colliders: readonly ColliderPart[], anchors: readonly LocalAnchor[], nonSolidReason?: string): GeometryDef {
  return {
    defId,
    assetId,
    origin: 'ground-anchor',
    colliders,
    placement: colliders.filter((c) => c.mode === 'solid' && c.shape).map((c) => c.shape as GeometryShape),
    anchors,
    depthOffset: 0,
    ...(nonSolidReason ? { nonSolidReason } : {}),
  };
}

function marketInstance(instanceId: string, defId: string, at: Vec2, source: string, extra?: Partial<Pick<EntityAuditInstance, 'note' | 'location' | 'state'>>): EntityAuditInstance {
  return { instanceId, defId, mapId: MARKET_MAP_ID, transform: { x: at.x, y: at.y, rotation: 0, scaleX: 1, scaleY: 1 }, source, ...extra };
}

function stationApproach(station: MarketStationDef, origin: Vec2): LocalAnchor {
  const stand = { x: station.standX, y: station.standY };
  return marketAnchor('approach', 'approach', stand, origin, marketFacing(stand, origin));
}

/**
 * 超市的实体装配清单（57 号 M3 去重后只有 MARKET_STATIONS 这一张来源）：
 * - 墙体（MARKET_WALL_RECTS，地形）和带 solid 的站台按同一实体注册表登记：每块占地一个实例，
 *   实例 id / 定义 id 沿用占地矩形自己的 id（supermarket:produce_island 等，审计清单和测试都按它找），接近点 = 站台的 standX / standY；
 * - 其余站台是 none（门洞 / 门禁闸 / 地面标线 / 沿用现状不阻挡的设施，理由见 MARKET_STATION_NON_SOLID），实例原点 = 站台盒中心；
 *   两扇门另有门槛（portal 锚点 = 成对门户 MARKET_SCENE_DEF.portals 的 thresholdAnchor），它们的 approach 就是门户的 approachAnchor；
 * - 29 个在架 SKU 作为 surface 位置的小件挂在各自站台上，不独立占地；收银台另有顾客队列点 MARKET_ANCHORS.customerQueue。
 * 清单是静态数据的派生，进程内只算一次；MarketSimulation 每次挂载把它整批登记进 SceneRuntime.geometry。
 */
let manifestCache: EntityBuildManifest | null = null;

export function marketEntityBuild(): EntityBuildManifest {
  if (!manifestCache) manifestCache = buildMarketManifest();
  return manifestCache;
}

function buildMarketManifest(): EntityBuildManifest {
  const defs: GeometryDef[] = [];
  const instances: EntityAuditInstance[] = [];

  // 北墙：世界地形，solid，没有站位（倾斜护栏用平行四边形精确表达斜边）
  for (const wall of MARKET_WALL_RECTS) {
    const center = { x: wall.x + wall.width / 2, y: wall.y + wall.height / 2 };
    const slant = 'slant' in wall ? wall.slant : 0;
    const hw = wall.width / 2;
    const hh = wall.height / 2;
    const shape: GeometryShape =
      slant !== 0
        ? {
            kind: 'polygon',
            points: [
              { x: -hw - hh * slant, y: -hh },
              { x: hw - hh * slant, y: -hh },
              { x: hw + hh * slant, y: hh },
              { x: -hw + hh * slant, y: hh },
            ],
          }
        : { kind: 'rect', cx: 0, cy: 0, w: wall.width, h: wall.height };
    defs.push(marketDef(`supermarket_${wall.id}`, `market.wall.${wall.id}`, [{ id: 'body', mode: 'solid', shape, group: 'wall', blocks: MARKET_BLOCKS }], []));
    const instanceId = wall.id === 'W01' ? 'supermarket:wall_top' : `supermarket:wall:${wall.id}`;
    instances.push(marketInstance(instanceId, `supermarket_${wall.id}`, center, `MARKET_WALL_RECTS.${wall.id}`));
  }

  // 站台：带 solid 的站台登记为实体（checkout_counter 含凹形 U 槽多段碰撞体），其余是 none 实例
  for (const station of MARKET_STATIONS) {
    const portal = MARKET_SCENE_DEF.portals.find((p) => p.id === station.id);
    const origin = { x: station.x, y: station.y };
    if (station.solid?.length) {
      if (station.id === 'checkout_counter') {
        const primary = station.solid[0];
        const center = { x: primary.x + primary.width / 2, y: primary.y + primary.height / 2 };
        const anchors: LocalAnchor[] = [
          stationApproach(station, center),
          marketAnchor('queue', 'approach', MARKET_ANCHORS.customerQueue, center, marketFacing(MARKET_ANCHORS.customerQueue, center)),
          marketAnchor('staff', 'approach', MARKET_ANCHORS.cashierStand, center, 'down'),
          marketAnchor('leo', 'approach', MARKET_ANCHORS.leoPos, center, MARKET_ANCHORS.leoPos.facing),
          marketAnchor('scanner', 'surface', MARKET_ANCHORS.checkoutScanner, center),
          marketAnchor('handoff', 'surface', MARKET_ANCHORS.checkoutHandoff, center),
        ];
        const parts: ColliderPart[] = station.solid.map((r, i) => ({
          id: i === 0 ? 'body' : r.id,
          mode: 'solid',
          shape: { kind: 'rect', cx: r.x + r.width / 2 - center.x, cy: r.y + r.height / 2 - center.y, w: r.width, h: r.height },
          group: 'fixture',
          blocks: MARKET_BLOCKS,
        }));
        defs.push(marketDef(`supermarket_${primary.id}`, MARKET_STATION_ASSET[station.id], parts, anchors));
        instances.push(marketInstance(`supermarket:${primary.id}`, `supermarket_${primary.id}`, center, `MARKET_STATIONS.${station.id}.solid[${primary.id}] + MARKET_CHECKOUT_WORKSPACE`));
        continue;
      }
      for (const rect of station.solid) {
        const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        const instanceId = `supermarket:${rect.id}`;
        const anchors: LocalAnchor[] = [
          stationApproach(station, center),
          ...marketSeatLocalAnchors(station.id, instanceId, center),
        ];
        const source = `MARKET_STATIONS.${station.id}.solid[${rect.id}]`;
        defs.push(marketDef(`supermarket_${rect.id}`, MARKET_STATION_ASSET[station.id], [{ id: 'body', mode: 'solid', shape: { kind: 'rect', cx: 0, cy: 0, w: rect.width, h: rect.height }, group: 'fixture', blocks: MARKET_BLOCKS }], anchors));
        instances.push(marketInstance(instanceId, `supermarket_${rect.id}`, center, source));
      }
      continue;
    }
    const reason = MARKET_STATION_NON_SOLID[station.id];
    if (!reason) throw new Error(`超市站台 ${station.id} 没有碰撞体也没有 nonSolidReason`);
    const anchors: LocalAnchor[] = [
      stationApproach(station, origin),
      ...marketSeatLocalAnchors(station.id, `supermarket:${station.id}`, origin),
    ];
    // 两扇门的门槛：成对门户的 thresholdAnchor（MARKET_SCENE_DEF.portals 里就是这两个站台的 id）；站位 = 门户的 approachAnchor
    if (portal) anchors.push(marketAnchor('portal', 'portal', portal.thresholdAnchor, origin));
    const group = station.id === 'one_way_gate' ? 'gate' : station.id.endsWith('_door') ? 'door' : 'station';
    defs.push(
      marketDef(
        `supermarket_${station.id}`,
        MARKET_STATION_ASSET[station.id],
        [{ id: 'body', mode: 'none', group, blocks: [] }],
        anchors,
        reason,
      ),
    );
    instances.push(marketInstance(`supermarket:${station.id}`, `supermarket_${station.id}`, origin, `MARKET_STATIONS.${station.id}${portal ? ' + MARKET_SCENE_DEF.portals approachAnchor / thresholdAnchor' : ''}`, { note: reason }));
  }

  // 29 个在架商品：surface 位置的小件，随所在货架，没有独立地面占地（57 号 §3.3）
  defs.push(
    marketDef(
      'supermarket_sku',
      'market.sku',
      [{ id: 'item', mode: 'none', group: 'sku', blocks: [] }],
      [],
      'surface-item: 在架商品随货架（MARKET_SKU_SLOTS），surface 位置无独立地面阻挡',
    ),
  );
  for (const slot of MARKET_SKU_SLOTS) {
    instances.push(
      marketInstance(`supermarket:sku_${slot.item.id}`, 'supermarket_sku', { x: slot.x, y: slot.y }, `MARKET_SKU_SLOTS.${slot.item.id} → ${slot.stationId}`, {
        location: 'surface',
        state: { station: slot.stationId },
        note: 'surface-item: 在架商品，不独立占地',
      }),
    );
  }

  return { defs, instances };
}

/** 超市的实体几何注册表：独立装配（测试 / 审计 / 没有运行时的调用方）；MarketSimulation 走 SceneRuntime.geometry */
export function buildMarketEntityRegistry(): EntityGeometryRegistry {
  return registryFromManifest(marketEntityBuild());
}

let npcGridCache: NavGrid | undefined;

/** Offline schedule preparation uses the same fine geometry as a mounted market. */
export function buildMarketNpcNavGrid(): NavGrid {
  return npcGridCache ??= buildMarketEntityNav(buildMarketEntityRegistry(), NPC_FOOTPRINT).inflated;
}

export const MARKET_SCENE_DEF: SceneDef = {
  id: 'supermarket',
  policyId: 'supermarket-2d-v6',
  environment: {
    // 50 号 §9：真实室内，室外下多大雨店里都不下雨（和 mapRegistry 的登记一致）
    exposure: 'indoor',
    worldMinX: 0,
    worldMaxX: MARKET_WORLD_W,
    worldMinY: MARKET_EXTENTS.minY,
    worldMaxY: MARKET_WORLD_H,
    worldHeight: MARKET_WORLD_H - MARKET_EXTENTS.minY,
    wallHeight: MARKET_WALL_H,
    floorMinY: MARKET_EXTENTS.floor.y0,
    floorMaxY: MARKET_AISLE_MAX_Y,
    cellSize: 20,
    cameraAxes: 'xy',
  },
  zones: MARKET_PANORAMA_ZONES,
  portals: [
    {
      id: 'entrance_door',
      sceneId: 'supermarket',
      targetScene: 'town',
      targetPortalId: 'town_to_supermarket_entry',
      wallAnchor: MARKET_PORTAL_POINTS.entrance.wall,
      approachAnchor: MARKET_ANCHORS.entranceSpawn,
      thresholdAnchor: MARKET_PORTAL_POINTS.entrance.threshold,
      en: 'Entrance',
      zh: '超市入口',
    },
    {
      id: 'exit_door',
      sceneId: 'supermarket',
      targetScene: 'town',
      targetPortalId: 'town_to_supermarket_exit',
      wallAnchor: MARKET_PORTAL_POINTS.exit.wall,
      approachAnchor: MARKET_ANCHORS.exitTarget,
      thresholdAnchor: MARKET_PORTAL_POINTS.exit.threshold,
      en: 'Exit to Town',
      zh: '出口回小镇',
    },
  ],
  actors: [
    { instanceId: 'player', actorDefId: 'player', spawnAnchorId: 'playerSpawn', route: { kind: 'stationary', anchorId: 'playerSpawn' }, role: 'player' },
    { instanceId: 'pet', actorDefId: 'pet', spawnAnchorId: 'petSpawn', route: { kind: 'follow', actorId: 'player', distance: 54 }, role: 'pet' },
    { instanceId: 'leo', actorDefId: 'leo', spawnAnchorId: 'leoPos', route: { kind: 'stationary', anchorId: 'leoPos' }, role: 'boss' },
  ],
  objects: MARKET_STATIONS.map((s) => ({
    instanceId: s.id,
    objectDefId: s.id,
    transform: { x: s.x, y: s.y },
  })),
  eventRules: [],
};
