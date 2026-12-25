import { TOILET } from '../../interaction/toilet';
import type { Vec2 } from '../../home/roomNav';
import type { FacingDir } from '../../types';

/** The public shop and enclosed north-wall rooms share one continuous navigation grid. */
export const MARKET_EXTENTS = {
  width: 2400,
  height: 540,
  minY: -244,
  publicFloorY: 116,
  floor: { x0: 12, y0: -128, x1: 2388, y1: 528 },
} as const;

export const MARKET_PORTAL_POINTS = {
  entrance: { wall: { x: 116, y: 116 }, threshold: { x: 116, y: 136 }, approach: { x: 116, y: 180 }, pet: { x: 76, y: 200 } },
  exit: { wall: { x: 1884, y: 116 }, threshold: { x: 1884, y: 136 }, approach: { x: 1884, y: 174 }, pet: { x: 1940, y: 198 } },
} as const;

/** 以单向闸中心为支点，车架东侧保留完整的推车导航格，蔬果岛西侧留出会车宽度。 */
export const MARKET_ENTRY_BARRIER_PIVOT_X = 450;
export const MARKET_ENTRY_BARRIER_PIVOT_Y = 284;
export const MARKET_ENTRY_BARRIER_SLANT = 0.02;

export function marketEntryBarrierX(y: number): number {
  return MARKET_ENTRY_BARRIER_PIVOT_X + (y - MARKET_ENTRY_BARRIER_PIVOT_Y) * MARKET_ENTRY_BARRIER_SLANT;
}

export const MARKET_GATE_OPENINGS = {
  gate_one_way_entry: {
    axis: 'x',
    linePos: marketEntryBarrierX(284),
    spanMin: 220,
    spanMax: 348,
    slant: MARKET_ENTRY_BARRIER_SLANT,
    before: { x: 402, y: 284 },
    after: { x: 490, y: 284 },
  },
  gate_staff_entry: {
    axis: 'x',
    linePos: marketEntryBarrierX(450),
    spanMin: 392,
    spanMax: 508,
    slant: MARKET_ENTRY_BARRIER_SLANT,
    before: { x: 418, y: 450 },
    after: { x: 508, y: 450 },
    petWait: { x: 402, y: 450 },
    petWaitInside: { x: 518, y: 450 },
  },
  gate_checkout_exit: { axis: 'x', linePos: 1792, spanMin: 376, spanMax: 508, before: { x: 1752, y: 442 }, after: { x: 1832, y: 442 } },
  gate_warehouse: { axis: 'y', linePos: 116, spanMin: 1472, spanMax: 1592, before: { x: 1532, y: 76 }, after: { x: 1532, y: 156 }, petWait: { x: 1480, y: 168 } },
  gate_restroom_men: { axis: 'y', linePos: 116, spanMin: 1984, spanMax: 2096, before: { x: 2040, y: 76 }, after: { x: 2040, y: 156 }, petWait: { x: 1988, y: 166 } },
  gate_restroom_women: { axis: 'y', linePos: 116, spanMin: 2244, spanMax: 2356, before: { x: 2300, y: 76 }, after: { x: 2300, y: 156 }, petWait: { x: 2252, y: 166 } },
  gate_staff_link: { axis: 'x', linePos: 1792, spanMin: 144, spanMax: 260, before: { x: 1752, y: 202 }, after: { x: 1832, y: 202 }, petWait: { x: 1740, y: 178 }, petWaitInside: { x: 1848, y: 216 } },
} as const;

// The doors in the public hall open into separate, sealed maps in the unused
// north part of the navigation grid. Only their paired thresholds connect them.
function restroomMap(gender: 'men' | 'women', x0: number) {
  const room = `restroom_${gender}` as const;
  const gateId = `gate_${room}` as const;
  const gate = MARKET_GATE_OPENINGS[gateId];
  const bounds = { x0, y0: MARKET_EXTENTS.minY, x1: x0 + 520, y1: gate.linePos };
  const threshold = { x: (bounds.x0 + bounds.x1) / 2, y: bounds.y1 };
  const inside = { x: threshold.x, y: threshold.y - 40 };
  const rear = MARKET_EXTENTS.floor.y0;
  const front = 24;
  const side = (name: string, x: number) => wall(`${room}_${name}`, x0 + x - 5, rear, x0 + x + 5, front, .065);
  const sides = [side('west', 16), side('stall', 150), side('east', 284)] as const;
  const stall = (index: 0 | 1) => {
    const left = sides[index], right = sides[index + 1];
    const number = index + 1;
    const stationId = `restroom_toilet_${gender[0]}${number}`;
    const x = (left.x + left.width + right.x) / 2;
    const at = { x, y: -66 };
    const stand = { x, y: at.y + TOILET.standY };
    const opening = { id: `${room}_door_${number}`, axis: 'y' as const, linePos: front, spanMin: x - 38, spanMax: x + 38 };
    const offset = left.height * left.slant / 2;
    const back = wall(`${stationId}_back`, left.x - offset, rear, right.x + right.width - offset, rear + 8);
    const jambs = [
      wall(`${stationId}_left`, left.x + offset, front - 5, opening.spanMin, front + 5),
      wall(`${stationId}_right`, opening.spanMax, front - 5, right.x + right.width + offset, front + 5),
    ];
    return { stationId, number, room, at, stand, opening, back, jambs, outside: { x, y: front + 42 } };
  };
  const stalls = [stall(0), stall(1)] as const;
  return { room, gender, gateId, gate, bounds, threshold, inside, partition: sides[1], sides, stalls };
}

export const MARKET_RESTROOMS = {
  restroom_men: restroomMap('men', 40),
  restroom_women: restroomMap('women', 640),
} as const;
const restroomMaps = Object.values(MARKET_RESTROOMS);
export const MARKET_RESTROOM_STALLS = restroomMaps.flatMap(map => map.stalls);
export const restroomForGate = (id: string) => restroomMaps.find(map => map.gateId === id);
const restroomLobby = { x0: 1880, x1: MARKET_EXTENTS.width, dividerX: 2140 };
export const MARKET_ENCLOSURES = {
  warehouse: { x0: 1268, y0: MARKET_EXTENTS.minY, x1: 1788, y1: MARKET_GATE_OPENINGS.gate_warehouse.linePos },
  restroom_men: MARKET_RESTROOMS.restroom_men.bounds,
  restroom_women: MARKET_RESTROOMS.restroom_women.bounds,
} as const;

export type MarketRoom = keyof typeof MARKET_ENCLOSURES;
const marketRoomIds = Object.keys(MARKET_ENCLOSURES) as MarketRoom[];

export function marketAccessSegments(origin: Vec2, target: Vec2) {
  const room = marketRoomsAt(target);
  if (!room || room === 'warehouse') return [{ from: origin, to: target }];
  const { gate, inside } = MARKET_RESTROOMS[room];
  return [{ from: origin, to: gate.before }, { from: inside, to: target }];
}

export function restroomGenderAt(point: Vec2): 'men' | 'women' | null {
  const room = marketRoomsAt(point);
  return room === 'restroom_men' ? 'men' : room === 'restroom_women' ? 'women' : null;
}

export function marketRoomsAt({ x, y }: Vec2): MarketRoom | null {
  for (const id of marketRoomIds) {
    const r = MARKET_ENCLOSURES[id];
    if (x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1) return id;
  }
  return null;
}

const { width, minY, floor, publicFloorY } = MARKET_EXTENTS;
const { warehouse } = MARKET_ENCLOSURES;
const { gate_warehouse: d1, gate_restroom_men: rrMen, gate_restroom_women: rrWomen, gate_one_way_entry: g1, gate_staff_entry: se, gate_checkout_exit: g2, gate_staff_link: staff } = MARKET_GATE_OPENINGS;

function wall(id: string, x0: number, y0: number, x1: number, y1: number, slant = 0) {
  return { id, x: x0, y: y0, width: x1 - x0, height: y1 - y0, slant };
}

function slantedWall(id: string, y0: number, y1: number, halfWidth = 6) {
  const midY = (y0 + y1) / 2;
  const cx = marketEntryBarrierX(midY);
  return { id, x: cx - halfWidth, y: y0, width: halfWidth * 2, height: y1 - y0, slant: MARKET_ENTRY_BARRIER_SLANT };
}

export const MARKET_DIVIDER_WALLS = [
  slantedWall('W13', publicFloorY, g1.spanMin),
  slantedWall('W14a', g1.spanMax, se.spanMin),
  slantedWall('W14b', se.spanMax, floor.y1),
  wall('W15', g2.linePos - 6, publicFloorY, g2.linePos + 6, staff.spanMin),
  wall('W16', g2.linePos - 6, staff.spanMax, g2.linePos + 6, g2.spanMin),
  wall('W17', g2.linePos - 6, g2.spanMax, g2.linePos + 6, floor.y1),
] as const;

/** Terrain voids and divider segments leave apertures only where the shared gates are registered. */
export const MARKET_LAYOUT_WALLS = [
  wall('W01', 0, minY, warehouse.x0 + 12, floor.y0),
  wall('W01_south', 0, publicFloorY - 12, warehouse.x0 + 12, publicFloorY),
  wall('W01_west', 0, floor.y0, MARKET_ENCLOSURES.restroom_men.x0 + 12, publicFloorY),
  wall('W01_between', MARKET_ENCLOSURES.restroom_men.x1 - 12, floor.y0, MARKET_ENCLOSURES.restroom_women.x0 + 12, publicFloorY),
  wall('W01_east', MARKET_ENCLOSURES.restroom_women.x1 - 12, floor.y0, warehouse.x0 + 12, publicFloorY),
  ...restroomMaps.flatMap(map => [...map.sides, ...map.stalls.flatMap(stall => [stall.back, ...stall.jambs])]),
  wall('W02', warehouse.x1 - 12, minY, restroomLobby.x0 + 12, publicFloorY),
  wall('W03', floor.x1, minY, width, publicFloorY),
  wall('W04', warehouse.x0, minY, warehouse.x1, floor.y0),
  wall('W05', restroomLobby.x0, minY, restroomLobby.x1, rrMen.before.y - 36),
  wall('W06', warehouse.x0, publicFloorY - 6, d1.spanMin, publicFloorY + 6),
  wall('W07', d1.spanMax, publicFloorY - 6, warehouse.x1, publicFloorY + 6),
  wall('W08', restroomLobby.x0, publicFloorY - 6, rrMen.spanMin, publicFloorY + 6),
  wall('W08b', rrMen.spanMax, publicFloorY - 6, restroomLobby.dividerX - 6, publicFloorY + 6),
  wall('W08c', restroomLobby.dividerX + 6, publicFloorY - 6, rrWomen.spanMin, publicFloorY + 6),
  wall('W09', rrWomen.spanMax, publicFloorY - 6, width, publicFloorY + 6),
  wall('W18', restroomLobby.dividerX - 6, minY, restroomLobby.dividerX + 6, publicFloorY),
  wall('W10', 0, publicFloorY, floor.x0, floor.y1),
  wall('W11', floor.x1, publicFloorY, width, floor.y1),
  wall('W12', 0, floor.y1, width, MARKET_EXTENTS.height),
  ...MARKET_DIVIDER_WALLS,
] as const;

export const MARKET_TROLLEY_PARKED_RECT = { x: 1632, y: -8, width: 88, height: 44 } as const;
const cartParking = { x: 2068, y: 456 };
export const MARKET_CART_PARKED_RECT = { x: cartParking.x - 32, y: cartParking.y - 40, width: 64, height: 40 } as const;
/** 推车车头相对脚点的前伸量：门感应提前量、排队位净距和实际车头位置共用这一个数 */
export const MARKET_CART_FORWARD_REACH = 64;
/**
 * 实际门探测偏移（相对脚点的有符号前向距离，配合 actorFootprints 的 pushedBodyPoint）：
 * - 玩家推购物车 / 补货车时，车尾在身后 20u 参与门洞占用与感应；
 * - 员工推补货车时，车身探针在身前 36u 参与门洞占用与感应；
 * 两者的车头前探距离都共用 MARKET_CART_FORWARD_REACH。
 */
export const MARKET_PLAYER_CART_TAIL = -20;
export const MARKET_STAFF_TROLLEY_PROBE = 36;
const CHECKOUT_STATION = {
  at: { x: 1660, y: 320 },
  width: 224,
  height: 110,
  stand: { x: 1660, y: 378 },
  /** 凹字形 U 槽多段实心碰撞体：前柜台 + 左右侧翼围出老板与收银员共同站立的凹位（北侧开口自然进出） */
  floor: { id: 'checkout_body', x: -112, y: -44, width: 224, height: 44 },
  wings: [
    { id: 'checkout_west_wing', x: -112, y: -88, width: 26, height: 44 },
    { id: 'checkout_east_wing', x: 84, y: -94, width: 28, height: 50 },
  ],
} as const;

/**
 * 结算台从左到右的真实分区（世界坐标）：
 * - 左侧传送带（放商品向右滚动）→ 中间凹槽（老板站在里面，柜台前挡板在此凹进）→ 右侧扫码 / POS 支付机 + 顾客显示屏；
 * 台面碰撞体沿用 CHECKOUT_STATION 的 U 槽（前柜台 + 左右翼），保证老板 / 收银员下半身被前柜台自然遮挡且寻路可达。
 */
export const MARKET_CHECKOUT_PARTS = {
  conveyor: { x0: 1554, x1: 1644, surfaceY: 239 },
  notch: { x0: 1644, x1: 1698 },
  pos: { x: 1722 },
  display: { x: 1752 },
} as const;

/** 扫码台世界锚点：位于传送带面中心线上，Y 统一由 MARKET_CHECKOUT_PARTS.conveyor.surfaceY 派生（渲染层用 scanner.y - at.y 还原局部坐标）。 */
const checkoutScanner = { x: CHECKOUT_STATION.at.x + 18, y: MARKET_CHECKOUT_PARTS.conveyor.surfaceY };
const checkoutHandoff = { x: CHECKOUT_STATION.at.x + 42, y: CHECKOUT_STATION.at.y - 76 };

/** 老板站在中间凹槽里面（偏左，面向传送带尾端与顾客），收银员（玩家上岗）站在凹槽右侧 */
const cashierStand = {
  x: CHECKOUT_STATION.at.x + 30,
  y: CHECKOUT_STATION.at.y - 68,
};
const leoStand = {
  x: CHECKOUT_STATION.at.x + 4,
  y: CHECKOUT_STATION.at.y - 68,
  facing: 'down' as const,
};

/** World-pixel coordinates for standing, tabletop projection, and physical service cues. Derive from CHECKOUT_STATION and MARKET_CHECKOUT_PARTS (scanner.y = conveyor.surfaceY). */
export const MARKET_CHECKOUT_WORKSPACE = {
  leo: leoStand,
  cashier: cashierStand,
  customer: CHECKOUT_STATION.stand,
  scanner: checkoutScanner,
  handoff: checkoutHandoff,
  surface: { backY: CHECKOUT_STATION.at.y - 96, frontY: CHECKOUT_STATION.at.y - 44 },
} as const;

const shopperAisleY = 476;
const coldAisleY = 286;
const warmShelfY = 424;
const coldShelfY = 232;
const produceX = 648;

// Both bays open to the left. The wheels roll between the lead slot and the same
// clear strip in front of the frame, including when a customer changes their mind.
function cartDock(id: 'cart_rack' | 'cart_return', at: Vec2) {
  const width = 138;
  return {
    at, width, height: 68,
    stand: { x: at.x - width / 2 - 27, y: at.y + 16 },
    floor: { id, x: -width / 2, y: -34, width, height: 34 },
  } as const;
}

function restroomFixtures({ bounds, gender, stalls }: typeof restroomMaps[number]) {
  const fixture = (id: string, x: number, y: number, width: number, height: number,
    body: { x: number; y: number; width: number; height: number }, distance = 34) => ({
    at: { x: bounds.x0 + x, y }, width, height, stand: { x: bounds.x0 + x, y: y + distance }, floor: { id, ...body },
  });
  const toilet = ({ stationId, at, stand }: typeof stalls[number]) => ({
    at, stand, width: TOILET.width, height: TOILET.height, floor: { id: stationId, ...TOILET.floor },
  });
  return {
    first: toilet(stalls[0]), second: toilet(stalls[1]),
    sink: fixture(`restroom_sink_${gender}`, 348, -28, 60, 102, { x: -24, y: -30, width: 48, height: 30 }),
    dryer: fixture(`restroom_dryer_${gender}`, 442, -28, 54, 66, { x: -20, y: -24, width: 40, height: 24 }),
  };
}
const menRoom = restroomFixtures(MARKET_RESTROOMS.restroom_men);
const womenRoom = restroomFixtures(MARKET_RESTROOMS.restroom_women);

export const MARKET_STATION_LAYOUT = {
  entrance_door: { at: MARKET_PORTAL_POINTS.entrance.wall, width: 104, height: 100, stand: MARKET_PORTAL_POINTS.entrance.approach },
  locker_bank: { at: { x: 256, y: 186 }, width: 72, height: 92, stand: { x: 256, y: 238 }, floor: { id: 'locker_bank', x: -36, y: -36, width: 72, height: 36 } },
  cart_rack: cartDock('cart_rack', { x: 332, y: 356 }),
  one_way_gate: { at: { x: marketEntryBarrierX(284), y: 284 }, width: 120, height: 48, stand: MARKET_GATE_OPENINGS.gate_one_way_entry.after },
  promo_board: { at: { x: 108, y: 368 }, width: 68, height: 78, stand: { x: 108, y: 404 }, floor: { id: 'promo_board', x: -34, y: -34, width: 68, height: 34 } },
  sanitizer_station: { at: { x: 368, y: 178 }, width: 44, height: 66, stand: { x: 368, y: 212 }, floor: { id: 'sanitizer_station', x: -22, y: -32, width: 44, height: 32 } },
  entrance_bench: { at: { x: 208, y: 496 }, width: 84, height: 46, stand: { x: 208, y: 446 }, floor: { id: 'entrance_bench', x: -42, y: -26, width: 84, height: 34 } },
  stand_produce: { at: { x: produceX, y: warmShelfY }, width: 248, height: 112, stand: { x: produceX, y: shopperAisleY }, floor: { id: 'produce_island', x: -124, y: -56, width: 248, height: 56 } },
  shelf_grocery: { at: { x: 960, y: warmShelfY }, width: 248, height: 112, stand: { x: 960, y: shopperAisleY }, floor: { id: 'grocery_shelf', x: -124, y: -56, width: 248, height: 56 } },
  stand_decor: { at: { x: 1280, y: warmShelfY }, width: 248, height: 112, stand: { x: 1280, y: shopperAisleY }, floor: { id: 'decor_stand', x: -124, y: -56, width: 248, height: 56 } },
  fridge_meat: { at: { x: 640, y: coldShelfY }, width: 248, height: 128, stand: { x: 640, y: coldAisleY }, floor: { id: 'meat_fridge', x: -124, y: -68, width: 248, height: 68 } },
  freezer_seafood: { at: { x: 960, y: coldShelfY }, width: 248, height: 128, stand: { x: 960, y: coldAisleY }, floor: { id: 'seafood_freezer', x: -124, y: -68, width: 248, height: 68 } },
  fridge_dairy: { at: { x: 1280, y: coldShelfY }, width: 248, height: 128, stand: { x: 1280, y: coldAisleY }, floor: { id: 'dairy_fridge', x: -124, y: -68, width: 248, height: 68 } },
  no_purchase_sign: { at: { x: 1540, y: 456 }, width: 112, height: 72, stand: { x: 1540, y: 492 } },
  checkout_counter: CHECKOUT_STATION,
  pickup_counter: { at: { x: 1864, y: 320 }, width: 104, height: 80, stand: { x: 1880, y: 374 }, floor: { id: 'pickup_counter', x: -52, y: -44, width: 104, height: 44 } },
  cart_return: cartDock('cart_return', { x: 1930, y: 436 }),
  exit_door: { at: MARKET_PORTAL_POINTS.exit.wall, width: 104, height: 100, stand: MARKET_PORTAL_POINTS.exit.approach },
  warehouse_rack: { at: { x: 1518, y: -34 }, width: 280, height: 120, stand: { x: 1518, y: 36 }, floor: { id: 'warehouse_rack_body', x: -140, y: -60, width: 280, height: 60 } },
  warehouse_trolley: { at: { x: 1676, y: 36 }, width: 88, height: 72, stand: { x: 1676, y: 80 } },
  warehouse_locker: { at: { x: 1326, y: -54 }, width: 76, height: 88, stand: { x: 1326, y: -24 }, floor: { id: 'warehouse_locker', x: -38, y: -42, width: 76, height: 42 } },
  warehouse_break_nook: { at: { x: 1328, y: 102 }, width: 84, height: 52, stand: { x: 1402, y: 74 }, floor: { id: 'warehouse_break_nook', x: -42, y: -28, width: 84, height: 28 } },
  warehouse_supply_crates: { at: { x: 1724, y: -68 }, width: 82, height: 72, stand: { x: 1724, y: -36 }, floor: { id: 'warehouse_supply_crates', x: -41, y: -44, width: 82, height: 44 } },
  snack_counter: { at: { x: 2170, y: 184 }, width: 112, height: 86, stand: { x: 2170, y: 224 }, floor: { id: 'snack_counter', x: -56, y: -46, width: 112, height: 46 } },
  dining_table: { at: { x: 2136, y: 332 }, width: 136, height: 88, stand: { x: 2220, y: 372 }, floor: { id: 'dining_table_body', x: -68, y: -56, width: 136, height: 56 } },
  water_dispenser: { at: { x: 2336, y: 252 }, width: 64, height: 96, stand: { x: 2336, y: 304 }, floor: { id: 'water_dispenser', x: -32, y: -44, width: 64, height: 44 } },
  trash_bin: { at: { x: 2320, y: 380 }, width: 56, height: 56, stand: { x: 2262, y: 390 }, floor: { id: 'trash_bin', x: -28, y: -36, width: 56, height: 36 } },
  cart_parking: { at: cartParking, width: 108, height: 60, stand: { x: cartParking.x, y: cartParking.y + 40 } },
  restroom_toilet_m1: menRoom.first,
  restroom_toilet_m2: menRoom.second,
  restroom_toilet_w1: womenRoom.first,
  restroom_toilet_w2: womenRoom.second,
  restroom_sink_men: menRoom.sink,
  restroom_dryer_men: menRoom.dryer,
  restroom_sink_women: womenRoom.sink,
  restroom_dryer_women: womenRoom.dryer,
} as const;
export type MarketStationId = keyof typeof MARKET_STATION_LAYOUT;

interface ShelfRow {
  readonly y: number;
  readonly step: number;
  readonly slots: readonly string[];
}

/** Row centers and item order control hit geometry, pricing, and artwork placement. */
export const MARKET_SHELF_ROWS = {
  stand_produce: [
    { y: -60, step: 44, slots: ['apple', 'banana', 'strawberry', 'pear', 'grape'] },
    { y: -24, step: 44, slots: ['carrot', 'tomato', 'cucumber', 'potato', 'broccoli'] },
  ],
  shelf_grocery: [
    { y: -44, step: 56, slots: ['bread', 'rice', 'noodles', 'flour'] },
  ],
  fridge_meat: [
    { y: -66, step: 68, slots: ['egg', 'chicken', 'sausage'] },
    { y: -24, step: 68, slots: ['pork', 'beef'] },
  ],
  freezer_seafood: [
    { y: -66, step: 68, slots: ['fish', 'shrimp', 'dried_fish'] },
    { y: -24, step: 68, slots: ['salmon', 'crab'] },
  ],
  fridge_dairy: [
    { y: -66, step: 68, slots: ['milk', 'cheese', 'yogurt'] },
    { y: -24, step: 68, slots: ['orange_juice', 'bottled_water'] },
  ],
} as const satisfies Partial<Record<MarketStationId, readonly ShelfRow[]>>;

export const MARKET_NPC_STANDS = {
  m_entry_in: { ...MARKET_PORTAL_POINTS.entrance.approach, facing: 'right' },
  m_exit_out: { ...MARKET_PORTAL_POINTS.exit.approach, facing: 'up' },
  m_cart_rack: { x: 230, y: 372, facing: 'right' },
  m_gate: { ...MARKET_GATE_OPENINGS.gate_one_way_entry.after, facing: 'right' },
  m_produce: { x: 688, y: 456, facing: 'up' },
  m_grocery: { x: 1008, y: shopperAisleY, facing: 'up' },
  m_decor: { x: 1328, y: shopperAisleY, facing: 'up' },
  m_meat: { x: 688, y: coldAisleY, facing: 'up' },
  m_seafood: { x: 1008, y: coldAisleY, facing: 'up' },
  m_dairy: { x: 1328, y: coldAisleY, facing: 'up' },
  m_produce_staff: { x: 800, y: 404, facing: 'left' },
  m_grocery_staff: { x: 1120, y: 404, facing: 'left' },
  m_meat_staff: { x: 800, y: 212, facing: 'left' },
  m_seafood_staff: { x: 1120, y: 212, facing: 'left' },
  m_dairy_staff: { x: 1440, y: 212, facing: 'left' },
  m_queue_1: { x: 1512, y: 378, facing: 'right' },
  m_queue_2: { x: 1468, y: 378, facing: 'right' },
  m_queue_3: { x: 1424, y: 378, facing: 'right' },
  m_pickup: { x: 1920, y: 374, facing: 'up' },
  m_cart_return: { x: 1932, y: 492, facing: 'up' },
  m_empty_exit_sign: { x: 1540, y: 492, facing: 'up' },
  m_leo_work: MARKET_CHECKOUT_WORKSPACE.leo,
  m_pickup_staff: { x: 1900, y: 256, facing: 'down' },
  m_staff_corridor_w: { x: 1460, y: 254, facing: 'right' },
  m_staff_corridor_e: { x: 1744, y: 202, facing: 'right' },
  m_stock_work: { x: 1592, y: 38, facing: 'left' },
  m_food_work: { x: 2246, y: 208, facing: 'left' },
  m_rack: { x: 1562, y: 36, facing: 'up' },
  // Approach from the warehouse gate without crossing a player waiting in front of the trolley.
  m_trolley: {
    x: MARKET_STATION_LAYOUT.warehouse_trolley.at.x - MARKET_CART_FORWARD_REACH,
    y: MARKET_STATION_LAYOUT.warehouse_trolley.stand.y,
    facing: 'up',
  },
  m_staff_rest_1: { x: 1340, y: 46, facing: 'down' },
  m_staff_rest_2: { x: 1640, y: 482, facing: 'down' },
  m_dining_table: { x: 2038, y: 326, facing: 'right' },
  m_water: { x: 2336, y: 304, facing: 'up' },
  m_bin: { x: 2262, y: 380, facing: 'right' },
  m_queue_wait: { x: 1490, y: 430, facing: 'right' },
} as const satisfies Record<string, Vec2 & { readonly facing: FacingDir }>;
