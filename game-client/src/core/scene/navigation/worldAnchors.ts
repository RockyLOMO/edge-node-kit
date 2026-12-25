/**
 * 跨地图的世界锚点目录（41 号 §9 / §11 / §12）：NPC 日程、路线、门户都只引用这里的稳定 ID。
 *
 * - 小镇锚点来自 townProps.ts 的 townAnchors()（门前、活动点、长椅座位、离场点；出口门 / 员工门的门前站位也在那里，
 *   57 号起不再在这个文件里按建筑数据补第二份）；
 * - 超市 / 银行 / 美容院 / 公交公司的站位补齐职员工位、后台通道、休息位、访客队列点：全部落在各自导航网格的
 *   合法格上（单测逐个校验可达），不在柜台 / 货架碰撞体里；
 * - NPC 用的成对门户（进店 / 出店）与玩家的 mapRegistry 成对门户指向同一批门。
 * - 57 号 R6：站位 / 座位 / 门槛的权威来源是各地图的实体注册表（实体定义里的锚点）；这里是给 NPC 日程用的稳定 ID 目录，
 *   数值全部从各地图的定义表派生，不另写坐标。entityAnchorPoint 是场景从注册表读某个实例某个锚点世界点的入口。
 * 这里是纯数据 + 查表，不做寻路。
 */
import type { FacingDir } from '../../types';
import type { Vec2 } from '../../home/roomNav';
import { BOUTIQUE_ANCHORS } from '../boutique/boutiqueMap';
import { BEAUTY_ANCHORS } from '../hair_salon/beautyMap';
import { MARKET_GATE_OPENINGS, MARKET_NPC_STANDS } from '../supermarket/marketLayout';
import { BUS_COMPANY_ANCHORS, BUS_COMPANY_PORTALS, BUS_COMPANY_PROP_MAP, BUS_COMPANY_QUEUE_SPOTS, type BusCompanyPropId } from '../bus_company/busCompanySceneDef';
import type { EntityGeometryRegistry } from '../entityRegistry';
import { TOWN_BUILDINGS } from '../town/townLayout';
import { townAnchors, type TownAnchorDef } from '../town/townProps';
import { HOME_MAP_ID, homeAnchorOf, homeBuiltInRegistry } from '../home/homeEntities';

export interface WorldAnchor {
  readonly mapId: string;
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly facing?: FacingDir;
}

export interface IndoorAnchorSpec {
  readonly x: number;
  readonly y: number;
  readonly facing?: FacingDir;
}

/** 小镇地图里超市 / 银行的门户落点（与建筑门同一个 x） */
function townDoorAnchor(buildingId: string, exit: boolean): WorldAnchor | null {
  const b = TOWN_BUILDINGS.find((it) => it.id === buildingId);
  if (!b) return null;
  if (exit) {
    if (!b.exitDoor) return null;
    return { mapId: 'town', id: `door_${buildingId}_exit`, x: b.exitDoor.x, y: b.exitDoorY ?? b.doorY, facing: 'down' };
  }
  return { mapId: 'town', id: `door_${buildingId}`, x: b.door.x, y: b.doorY, facing: 'up' };
}

/**
 * 超市站位：玩家接近点沿用 MARKET_STATIONS / MARKET_ANCHORS；
 * 这里补职员工位、员工通道、休息位、访客队列点与各站的通用接近点。
 */
export const MARKET_NPC_ANCHORS: Readonly<Record<string, IndoorAnchorSpec>> = MARKET_NPC_STANDS;

/**
 * 银行站位：取号机 / 柜台 / 出口的玩家接近点沿用 BANK_ANCHORS；
 * 这里补保安岗位、柜员工位、后台通道、休息位与访客队列点。
 */
export const BANK_NPC_ANCHORS: Readonly<Record<string, IndoorAnchorSpec>> = {
  b_entry_in: { x: 180, y: 274, facing: 'right' },
  b_exit_out: { x: 1510, y: 274, facing: 'right' },
  b_kiosk: { x: 478, y: 280, facing: 'up' },
  b_kiosk_side: { x: 530, y: 290, facing: 'left' },
  b_guard_work: { x: 268, y: 262, facing: 'down' },
  b_guard_patrol: { x: 400, y: 292, facing: 'left' },
  // 柜员：视觉基线 y=214，位于柜台本体之后的后台通道里
  b_teller_work_1: { x: 1090, y: 214, facing: 'down' },
  b_teller_work_2: { x: 1255, y: 214, facing: 'down' },
  b_staff_entry: { x: 300, y: 206, facing: 'right' },
  b_corridor_w: { x: 980, y: 206, facing: 'right' },
  b_corridor_e: { x: 1336, y: 206, facing: 'right' },
  b_staff_rest_1: { x: 1404, y: 206, facing: 'down' },
  b_staff_rest_2: { x: 1456, y: 206, facing: 'down' },
  // 访客：队伍排在等候区左侧，办业务时站在柜台前略偏一侧，不占玩家的站位
  b_visitor_queue_1: { x: 600, y: 302, facing: 'right' },
  b_visitor_queue_2: { x: 560, y: 302, facing: 'right' },
  b_visitor_queue_3: { x: 520, y: 302, facing: 'right' },
  b_visitor_counter_1: { x: 1056, y: 288, facing: 'up' },
  b_visitor_counter_2: { x: 1222, y: 288, facing: 'up' },
  b_visitor_stand: { x: 700, y: 318, facing: 'up' },
  // 等候长椅前的站位（与玩家走近长椅的 approach 相同）
  b_bench_1_approach: { x: 695, y: 296, facing: 'up' },
  b_bench_2_approach: { x: 805, y: 296, facing: 'up' },
  b_bench_3_approach: { x: 915, y: 296, facing: 'up' },
};

/** 银行等候长椅的座位（坐下后的脚点）与入座前站位；座位 1 留给玩家，访客只用 2 号座 */
export const BANK_BENCH_SEATS: Readonly<Record<string, { seat: IndoorAnchorSpec; approach: string }>> = {
  b_bench_1_seat_1: { seat: { x: 679, y: 246, facing: 'down' }, approach: 'b_bench_1_approach' },
  b_bench_1_seat_2: { seat: { x: 711, y: 246, facing: 'down' }, approach: 'b_bench_1_approach' },
  b_bench_2_seat_1: { seat: { x: 789, y: 246, facing: 'down' }, approach: 'b_bench_2_approach' },
  b_bench_2_seat_2: { seat: { x: 821, y: 246, facing: 'down' }, approach: 'b_bench_2_approach' },
  b_bench_3_seat_1: { seat: { x: 899, y: 246, facing: 'down' }, approach: 'b_bench_3_approach' },
  b_bench_3_seat_2: { seat: { x: 931, y: 246, facing: 'down' }, approach: 'b_bench_3_approach' },
};

/** 星光美容院站位（52 号 §5：接待/洗护/造型/染发/化妆/收银/等候/宠物垫） */
export const BEAUTY_NPC_ANCHORS: Readonly<Record<string, IndoorAnchorSpec>> = {
  hs_entry_in: { x: BEAUTY_ANCHORS.entryIn.x, y: BEAUTY_ANCHORS.entryIn.y, facing: 'right' },
  hs_exit_out: { x: BEAUTY_ANCHORS.exitOut.x, y: BEAUTY_ANCHORS.exitOut.y, facing: 'right' },
  hs_reception_anna: { x: BEAUTY_ANCHORS.annaPost.x, y: BEAUTY_ANCHORS.annaPost.y, facing: 'down' },
  hs_reception_customer: { x: BEAUTY_ANCHORS.receptionCustomer.x, y: BEAUTY_ANCHORS.receptionCustomer.y, facing: 'up' },
  hs_reception_staff: { x: BEAUTY_ANCHORS.receptionStaff.x, y: BEAUTY_ANCHORS.receptionStaff.y, facing: 'down' },
  hs_seat_wash_approach: { x: BEAUTY_ANCHORS.washCustomer.x, y: BEAUTY_ANCHORS.washCustomer.y, facing: 'down' },
  hs_seat_wash_staff: { x: BEAUTY_ANCHORS.washStaff.x, y: BEAUTY_ANCHORS.washStaff.y, facing: 'left' },
  hs_seat_style_approach: { x: BEAUTY_ANCHORS.styleCustomer.x, y: BEAUTY_ANCHORS.styleCustomer.y, facing: 'down' },
  hs_seat_style_staff: { x: BEAUTY_ANCHORS.styleStaff.x, y: BEAUTY_ANCHORS.styleStaff.y, facing: 'left' },
  hs_seat_color_approach: { x: BEAUTY_ANCHORS.colorCustomer.x, y: BEAUTY_ANCHORS.colorCustomer.y, facing: 'down' },
  hs_seat_color_staff: { x: BEAUTY_ANCHORS.colorStaff.x, y: BEAUTY_ANCHORS.colorStaff.y, facing: 'left' },
  hs_seat_makeup_approach: { x: BEAUTY_ANCHORS.makeupCustomer.x, y: BEAUTY_ANCHORS.makeupCustomer.y, facing: 'down' },
  hs_seat_makeup_staff: { x: BEAUTY_ANCHORS.makeupStaff.x, y: BEAUTY_ANCHORS.makeupStaff.y, facing: 'left' },
  hs_checkout_customer: { x: BEAUTY_ANCHORS.checkoutCustomer.x, y: BEAUTY_ANCHORS.checkoutCustomer.y, facing: 'up' },
  hs_checkout_staff: { x: BEAUTY_ANCHORS.checkoutStaff.x, y: BEAUTY_ANCHORS.checkoutStaff.y, facing: 'up' },
  hs_waiting_customer: { x: BEAUTY_ANCHORS.waitingCustomer.x, y: BEAUTY_ANCHORS.waitingCustomer.y, facing: 'up' },
  hs_pet_mat: { x: BEAUTY_ANCHORS.petWaitingMat.x, y: BEAUTY_ANCHORS.petWaitingMat.y, facing: 'down' },
};

/** 美容院服务椅落座锚点（配合 worldNpcs SeatInfo + sitK 插值） */
export const BEAUTY_SEAT_ANCHORS: Readonly<Record<string, { seat: IndoorAnchorSpec; approach: string }>> = {
  hs_seat_wash_seat_1: { seat: { x: BEAUTY_ANCHORS.washSit.x, y: BEAUTY_ANCHORS.washSit.y, facing: 'down' }, approach: 'hs_seat_wash_approach' },
  hs_seat_style_seat_1: { seat: { x: BEAUTY_ANCHORS.styleSit.x, y: BEAUTY_ANCHORS.styleSit.y, facing: 'down' }, approach: 'hs_seat_style_approach' },
  hs_seat_color_seat_1: { seat: { x: BEAUTY_ANCHORS.colorSit.x, y: BEAUTY_ANCHORS.colorSit.y, facing: 'down' }, approach: 'hs_seat_color_approach' },
  hs_seat_makeup_seat_1: { seat: { x: BEAUTY_ANCHORS.makeupSit.x, y: BEAUTY_ANCHORS.makeupSit.y, facing: 'down' }, approach: 'hs_seat_makeup_approach' },
};

const busProp = (id: BusCompanyPropId): { stands: readonly Vec2[]; seats?: readonly Vec2[] } => BUS_COMPANY_PROP_MAP.get(id)!;

/**
 * 星光公交公司站位（48 号 §3.1；57 号补：此前这里没有公交公司的锚点，居民 / 访客在小镇上走不进公司）。
 * 全部从 busCompanySceneDef 的同一份数据派生：门口站位是成对门户的 approach，柜台前是顾客站位，柜台后是售票员站位，
 * 排队位是 BUS_COMPANY_QUEUE_SPOTS，各设施的站位是它自己的 stands[0]。这里不发明坐标。
 */
export const BUS_COMPANY_NPC_ANCHORS: Readonly<Record<string, IndoorAnchorSpec>> = {
  bc_entry_in: { x: BUS_COMPANY_PORTALS.entry.approach.x, y: BUS_COMPANY_PORTALS.entry.approach.y, facing: 'up' },
  bc_exit_out: { x: BUS_COMPANY_PORTALS.entry.approach.x, y: BUS_COMPANY_PORTALS.entry.approach.y, facing: 'down' },
  bc_depot_door: { x: BUS_COMPANY_PORTALS.depot.approach.x, y: BUS_COMPANY_PORTALS.depot.approach.y, facing: 'left' },
  bc_counter_customer: { x: BUS_COMPANY_ANCHORS.counterCustomer.x, y: BUS_COMPANY_ANCHORS.counterCustomer.y, facing: 'up' },
  bc_counter_staff: { x: BUS_COMPANY_ANCHORS.counterStaff.x, y: BUS_COMPANY_ANCHORS.counterStaff.y, facing: 'down' },
  bc_register_staff: { x: BUS_COMPANY_ANCHORS.registerStaff.x, y: BUS_COMPANY_ANCHORS.registerStaff.y, facing: 'down' },
  bc_staff_door_inside: { x: BUS_COMPANY_ANCHORS.staffDoorInside.x, y: BUS_COMPANY_ANCHORS.staffDoorInside.y, facing: 'down' },
  bc_staff_door_outside: { x: BUS_COMPANY_ANCHORS.staffDoorOutside.x, y: BUS_COMPANY_ANCHORS.staffDoorOutside.y, facing: 'up' },
  bc_queue_1: { x: BUS_COMPANY_QUEUE_SPOTS[0].x, y: BUS_COMPANY_QUEUE_SPOTS[0].y, facing: 'right' },
  bc_queue_2: { x: BUS_COMPANY_QUEUE_SPOTS[1].x, y: BUS_COMPANY_QUEUE_SPOTS[1].y, facing: 'right' },
  bc_queue_3: { x: BUS_COMPANY_QUEUE_SPOTS[2].x, y: BUS_COMPANY_QUEUE_SPOTS[2].y, facing: 'right' },
  bc_locker: { x: busProp('staff_locker').stands[0].x, y: busProp('staff_locker').stands[0].y, facing: 'up' },
  bc_route_board: { x: busProp('route_board').stands[0].x, y: busProp('route_board').stands[0].y, facing: 'up' },
  bc_timetable: { x: busProp('timetable_board').stands[0].x, y: busProp('timetable_board').stands[0].y, facing: 'up' },
  bc_water: { x: busProp('water_dispenser').stands[0].x, y: busProp('water_dispenser').stands[0].y, facing: 'up' },
  bc_dispatch: { x: busProp('dispatch_board').stands[0].x, y: busProp('dispatch_board').stands[0].y, facing: 'up' },
  bc_bench_1_approach: { x: busProp('waiting_bench_1').stands[0].x, y: busProp('waiting_bench_1').stands[0].y, facing: 'up' },
  bc_bench_2_approach: { x: busProp('waiting_bench_2').stands[0].x, y: busProp('waiting_bench_2').stands[0].y, facing: 'up' },
  bc_rest_approach: { x: busProp('staff_rest').stands[0].x, y: busProp('staff_rest').stands[0].y, facing: 'up' },
};

/** 公交公司的座位（坐下后的脚点）：两张等候长椅各 2 座、员工休息椅 2 座；approach 是入座前站的那个锚点 */
export const BUS_COMPANY_SEAT_ANCHORS: Readonly<Record<string, { seat: IndoorAnchorSpec; approach: string }>> = {
  bc_bench_1_seat_1: { seat: { x: busProp('waiting_bench_1').seats![0].x, y: busProp('waiting_bench_1').seats![0].y, facing: 'down' }, approach: 'bc_bench_1_approach' },
  bc_bench_1_seat_2: { seat: { x: busProp('waiting_bench_1').seats![1].x, y: busProp('waiting_bench_1').seats![1].y, facing: 'down' }, approach: 'bc_bench_1_approach' },
  bc_bench_2_seat_1: { seat: { x: busProp('waiting_bench_2').seats![0].x, y: busProp('waiting_bench_2').seats![0].y, facing: 'down' }, approach: 'bc_bench_2_approach' },
  bc_bench_2_seat_2: { seat: { x: busProp('waiting_bench_2').seats![1].x, y: busProp('waiting_bench_2').seats![1].y, facing: 'down' }, approach: 'bc_bench_2_approach' },
  bc_rest_seat_1: { seat: { x: busProp('staff_rest').seats![0].x, y: busProp('staff_rest').seats![0].y, facing: 'down' }, approach: 'bc_rest_approach' },
  bc_rest_seat_2: { seat: { x: busProp('staff_rest').seats![1].x, y: busProp('staff_rest').seats![1].y, facing: 'down' }, approach: 'bc_rest_approach' },
};

// ───────────────────── 66 号 §6.5：小屋访客（受邀用餐）的真实站位与座位 ─────────────────────

/**
 * 小屋访客站位 / 座位全部从已有实体注册表派生（homeEntities 按 homeLayout + worldEntityDefs 建的 extendedHome 注册表），
 * 不手写第二份坐标：
 * - home_entry_meal：前门门槛实体（home:front-door-threshold:0）的门内站位锚点 approach（720,186），
 *   和 mapRegistry 的 home_front_door 门户 approach 同一点；朝向取小屋进门落点（HOME_ENTRY_ARRIVAL）的 down（面朝屋内）。
 * - home_table_meal：高餐桌实体（home_dining）的正面站位锚点 front（1024,316，和 homeObjects 的 dining stand 同一点）：
 *   座位被占 / 没有座位时的真实落脚点，也是访客路线的终点校验锚点。
 * - home_table_meal_approach：右餐椅实体（home_chair_r）的 approach 锚点（1090,312），入座前站的真实站位。
 * - home_table_meal_seat_1 / _seat_2：左 / 右餐椅实体（home_chair_l / home_chair_r，右椅镜像后座面朝 left）的 seat 锚点，
 *   沿用现有 SeatInfo（benchId = home_table_meal）的 `${benchId}_approach` / `${benchId}_seat_${n}` 约定。
 */
const HOME_BUILT_IN = homeBuiltInRegistry();
function homeBuiltInAnchor(instanceId: string, anchorId: string) {
  const anchor = homeAnchorOf(HOME_BUILT_IN, instanceId, anchorId);
  if (!anchor) throw new Error(`home visitor anchor source missing: ${instanceId}#${anchorId}`);
  return anchor;
}
const HOME_FRONT_DOOR_APPROACH = homeBuiltInAnchor(`${HOME_MAP_ID}:front-door-threshold:0`, 'approach');
const HOME_DINING_FRONT = homeBuiltInAnchor('home_dining', 'front');
const HOME_CHAIR_R_APPROACH = homeBuiltInAnchor('home_chair_r', 'approach');
const HOME_CHAIR_L_SEAT = homeBuiltInAnchor('home_chair_l', 'seat');
const HOME_CHAIR_R_SEAT = homeBuiltInAnchor('home_chair_r', 'seat');

/** 小屋访客站位（进门玄关 / 餐桌 / 餐椅前） */
export const HOME_NPC_ANCHORS: Readonly<Record<string, IndoorAnchorSpec>> = {
  home_entry_meal: { x: HOME_FRONT_DOOR_APPROACH.point.x, y: HOME_FRONT_DOOR_APPROACH.point.y, facing: 'down' },
  home_table_meal: { x: HOME_DINING_FRONT.point.x, y: HOME_DINING_FRONT.point.y, facing: HOME_DINING_FRONT.facing ?? 'up' },
  home_table_meal_approach: { x: HOME_CHAIR_R_APPROACH.point.x, y: HOME_CHAIR_R_APPROACH.point.y, facing: HOME_CHAIR_R_APPROACH.facing ?? 'up' },
};

/** 小屋餐桌座位（坐下后的脚点）：左 / 右餐椅实体的 seat 锚点；approach 是右餐椅前的入座站位 */
export const HOME_TABLE_MEAL_SEATS: Readonly<Record<string, { seat: IndoorAnchorSpec; approach: string }>> = {
  home_table_meal_seat_1: { seat: { x: HOME_CHAIR_L_SEAT.point.x, y: HOME_CHAIR_L_SEAT.point.y, facing: HOME_CHAIR_L_SEAT.facing ?? 'right' }, approach: 'home_table_meal_approach' },
  home_table_meal_seat_2: { seat: { x: HOME_CHAIR_R_SEAT.point.x, y: HOME_CHAIR_R_SEAT.point.y, facing: HOME_CHAIR_R_SEAT.facing ?? 'left' }, approach: 'home_table_meal_approach' },
};

/**
 * 57 号 R3 / R6：从实体注册表读某个实例某个锚点的世界点（站位 / 座位 / 门槛）。场景走近设施、入座、过门都用它，
 * 不再读手写的锚点表；表只是登记进注册表的来源。实例或锚点不存在返回 null（调用方自己决定怎么退）。
 */
export function entityAnchorPoint(registry: EntityGeometryRegistry, instanceId: string, anchorId: string): Vec2 | null {
  const anchor = registry.getResolved(instanceId)?.anchors.find((a) => a.id === anchorId);
  return anchor ? { x: anchor.point.x, y: anchor.point.y } : null;
}

/** NPC 过门用的成对门户：与玩家的 mapRegistry 成对门户同一批门 */
export interface NpcPortalDef {
  readonly id: string;
  readonly from: { readonly mapId: string; readonly anchorId: string };
  readonly to: { readonly mapId: string; readonly anchorId: string };
}

const marketIn = townDoorAnchor('supermarket', false);
const marketOut = townDoorAnchor('supermarket', true);
const bankDoor = townDoorAnchor('bank', false);
const fashionDoor = townDoorAnchor('boutique', false);
const beautyDoor = townDoorAnchor('hair_salon', false);
const homeDoor = townDoorAnchor('home', false);

const marketEntrance: NpcPortalDef = {
  id: 'market_in', from: { mapId: 'town', anchorId: marketIn?.id ?? '' }, to: { mapId: 'supermarket', anchorId: 'm_entry_in' },
};
const marketExit: NpcPortalDef = {
  id: 'market_out', from: { mapId: 'supermarket', anchorId: 'm_exit_out' }, to: { mapId: 'town', anchorId: marketOut?.id ?? '' },
};

/** Outdoor circulation for maps with a one-way division. */
export const NPC_REENTRY_ROUTES: readonly {
  readonly divider: { readonly axis: 'x' | 'y'; readonly linePos: number };
  readonly exit: NpcPortalDef;
  readonly entrance: NpcPortalDef;
}[] = [
  { divider: MARKET_GATE_OPENINGS.gate_one_way_entry, exit: marketExit, entrance: marketEntrance },
];

function indoorDoorPortals(mapId: string, door: WorldAnchor | null, entry: string, exit = entry): NpcPortalDef[] {
  if (!door) throw new Error('Missing exterior door for ' + mapId);
  const street = { mapId: 'town', anchorId: door.id };
  return [
    { id: mapId + '_in', from: street, to: { mapId, anchorId: entry } },
    { id: mapId + '_out', from: { mapId, anchorId: exit }, to: street },
  ];
}

export const NPC_PORTALS: readonly NpcPortalDef[] = [
  marketEntrance,
  marketExit,
  ...indoorDoorPortals('boutique', fashionDoor, 'bt_door'),
  ...indoorDoorPortals('hair_salon', beautyDoor, 'hs_entry_in', 'hs_exit_out'),
  ...indoorDoorPortals('bank', bankDoor, 'b_entry_in', 'b_exit_out'),
  // 66 号 §6.5：受邀来客经小镇小屋门前 door_home ↔ 小屋玄关 home_entry_meal（门户 ID 固定为 home_meal_in / home_meal_out）
  { id: 'home_meal_in', from: { mapId: 'town', anchorId: homeDoor?.id ?? '' }, to: { mapId: HOME_MAP_ID, anchorId: 'home_entry_meal' } },
  { id: 'home_meal_out', from: { mapId: HOME_MAP_ID, anchorId: 'home_entry_meal' }, to: { mapId: 'town', anchorId: homeDoor?.id ?? '' } },
];

let townCache: Map<string, TownAnchorDef> | null = null;

function townIndex(): Map<string, TownAnchorDef> {
  // 主门、出口门 / 员工门的门前站位都在 townAnchors()（townProps.townDoorAnchors 按建筑的 doors 登记），这里只建索引
  if (!townCache) townCache = new Map(townAnchors().map((a) => [a.id, a]));
  return townCache;
}

/** 按 ID 取世界锚点；未知 ID 返回 undefined（不悄悄换成别的点） */
export function anchorPoint(mapId: string, anchorId: string): WorldAnchor | null {
  if (mapId === 'town') {
    const a = townIndex().get(anchorId);
    return a ? { mapId, id: a.id, x: a.x, y: a.y, facing: a.facing } : null;
  }
  const table = indoorAnchorTable(mapId);
  if (!table) return null;
  if (mapId === 'bank' && anchorId in BANK_BENCH_SEATS) {
    return { mapId, id: anchorId, ...BANK_BENCH_SEATS[anchorId].seat };
  }
  if (mapId === 'hair_salon' && anchorId in BEAUTY_SEAT_ANCHORS) {
    return { mapId, id: anchorId, ...BEAUTY_SEAT_ANCHORS[anchorId].seat };
  }
  if (mapId === 'bus_company' && anchorId in BUS_COMPANY_SEAT_ANCHORS) {
    return { mapId, id: anchorId, ...BUS_COMPANY_SEAT_ANCHORS[anchorId].seat };
  }
  if (mapId === HOME_MAP_ID && anchorId in HOME_TABLE_MEAL_SEATS) {
    return { mapId, id: anchorId, ...HOME_TABLE_MEAL_SEATS[anchorId].seat };
  }
  const spec = table[anchorId];
  return spec ? { mapId, id: anchorId, x: spec.x, y: spec.y, facing: spec.facing } : null;
}

const indoorAnchors = new Map<string, Readonly<Record<string, IndoorAnchorSpec>>>([
  ['supermarket', MARKET_NPC_ANCHORS],
  ['bank', BANK_NPC_ANCHORS],
  ['hair_salon', BEAUTY_NPC_ANCHORS],
  ['bus_company', BUS_COMPANY_NPC_ANCHORS],
  [HOME_MAP_ID, HOME_NPC_ANCHORS],
  ['boutique', Object.fromEntries(Object.entries(BOUTIQUE_ANCHORS).map(([id, point]) => ['bt_' + id, point]))],
]);

function indoorAnchorTable(mapId: string) {
  return indoorAnchors.get(mapId);
}

/** 某张地图里登记的全部锚点 ID（审计与居民手册用） */
export function anchorIdsOf(mapId: string): readonly string[] {
  if (mapId === 'town') return [...townIndex().keys()];
  const table = indoorAnchorTable(mapId);
  if (!table) return [];
  const seats =
    mapId === 'bank'
      ? Object.keys(BANK_BENCH_SEATS)
      : mapId === 'hair_salon'
        ? Object.keys(BEAUTY_SEAT_ANCHORS)
        : mapId === 'bus_company'
          ? Object.keys(BUS_COMPANY_SEAT_ANCHORS)
          : mapId === HOME_MAP_ID
            ? Object.keys(HOME_TABLE_MEAL_SEATS)
            : [];
  return [...Object.keys(table), ...seats];
}
