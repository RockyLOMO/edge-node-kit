/**
 * 小镇公共景观与街道家具实例表（41 号 §10.3，43 号 §4.5 扩建）+ 居民活动锚点（§10.2）。
 *
 * - 每个实例有稳定 ID、脚点坐标、碰撞与朝向；美术由 renderers/townProps.ts 按 kind 参数化绘制，
 *   碰撞 / 命中 / 深度排序 / NPC 路线都读这一份数据，renderer 不自行摆放任何对象；
 * - 草花丛用固定种子在「合法空地」上确定性生成（不在路面、建筑或其它实体上），刷新结果一致；
 * - 长椅每张 2 个独立座位 ID；活动锚点都落在人行铺装上（单测逐个审计可达性）；
 * - 43 号新增的住宅门牌 / 信箱 / 花箱 / 树木 / 花坛 / 长椅 / 指示牌都从 §4.5 的种子坐标出发：
 *   种子若压到路面、住宅门的净空通道或别的景物，按公共位置审计器（PropAuditor）以 20 单位步长
 *   找最近合法位置（最多 80），每次移动都记在 audit 里；找不到就记 issue，绝不静默删除；
 * - 47 号 §7 的 48 棵新树按方案种子表确定性落位（settleTownTrees：原位 → 20 单位环 ≤80 → 同区域 40 单位网格 ≤180），
 *   挪动记录在 treeAudit；48 号 §8 的 32 个景观灯位只导出数据（TOWN_PARK_LAMP_SEEDS），供树木净空审计用；
 * - 站务设施、路灯与单门车辆共用站台正面净空；候车椅 / 雨棚 / 线路牌与公园灯具在新树之后复核（transitAudit）。
 */
import { Rng } from '../../rng';
import { seatHipRise } from '../interaction/seatTypes';
import { WORLD_HUMAN_FRAME } from '../actor/indoorActorProfile';
import { benchSeatOffsets } from '../worldEntityDefs';
import type { FacingDir } from '../../types';
import {
  EAST_RING,
  PLAZA_RADIUS,
  ROAD_CROSS_SECTION,
  SOUTH_RESIDENTIAL_Y,
  TOWN_BUILDINGS,
  TOWN_BUS_STOPS,
  TOWN_CENTER,
  TOWN_JUNCTIONS,
  TOWN_LEGACY_WORLD,
  TOWN_NAV_CELL,
  TOWN_RESERVED_LOTS,
  TOWN_WALK_PATCHES,
  TOWN_WORLD_H,
  TOWN_WORLD_W,
  TOWN_ZONES,
  buildingBaseY,
  type SolidRect,
  type TownBuildingDef,
} from './townLayout';
import { HOME_DOORS, HOME_UNITS } from './townHomes';
import { SHARED_DOOR_WAIT_DX, sharedDoorWaitId } from './townHomes';
import { FORECOURT_CLEAR_WIDTH, buildTownRoadNetwork, cumulativeLengths, pointAt, type ForecourtDef, type TownRoadNetwork } from './townRoadNetwork';
import { BUS_DEPOT_SEED, BUS_ROUTE_SEEDS, BUS_VEHICLE } from '../bus_company/busContracts';

/** 经过某一站的线路（按 48 号 §4.1 的站序；站牌线路牌画几号线、是单线还是双线站都从这里算） */
export const busRoutesAt = (stopId: string) => BUS_ROUTE_SEEDS.filter((r) => r.stopOrder.some((id) => id === stopId));

export type TownPropKind =
  | 'town.tree.blossom'
  | 'town.tree.shade'
  | 'town.flowerbed.round'
  | 'town.flowerbed.long'
  | 'town.shrub'
  | 'town.grass_cluster'
  | 'town.bench'
  | 'town.street_lamp'
  | 'town.wayfinding_sign'
  | 'town.planter'
  | 'town.fence'
  | 'town.fountain'
  | 'town.pond'
  | 'town.bin'
  | 'town.store_sign'
  // 43 号住宅与公交预留：门牌（挂在门 / 墙上，不碰撞）、信箱（独栋 / 双户每户一个）、按户分格的信箱组（公寓）、公交站牌
  | 'town.doorplate'
  | 'town.mailbox'
  | 'town.mailbox_bank'
  | 'town.bus_stop'
  // 48 号 §3.2 站务设施：双语线路牌（细杆）、低矮玻璃雨棚（只在后排立柱设碰撞）
  | 'town.bus_route_board'
  | 'town.bus_shelter'
  // 48 号 §8 公园景观灯：前两种有底座（参与碰撞与位置审计），树上串灯挂在锚定树的树冠上，
  // 喷泉 / 荷花灯只有水面视觉（归入静态平面层，不占行走面）
  | 'park.mushroom_lamp'
  | 'park.star_lamp'
  | 'park.tree_string'
  | 'park.fountain_light'
  | 'park.lotus_light'
  // 50 号 §6.2：4 处有屋顶的小镇公共动物小屋（144×80、容量 2）
  | 'town.animal_shelter';

export interface TownPropDef {
  readonly id: string;
  readonly kind: TownPropKind;
  /** 脚点 / 基线中心（世界坐标） */
  readonly x: number;
  readonly y: number;
  /** 0 / 90 / 180 / 270：围栏走向等 */
  readonly rot?: number;
  /** 同类资产的确定性变体（花色、树冠层次） */
  readonly variant?: number;
  /** 围栏段长度 */
  readonly length?: number;
  /** 椭圆水域（喷泉 / 荷花池）的半径 */
  readonly rx?: number;
  readonly ry?: number;
  /** 碰撞矩形（相对脚点）；水域用椭圆；省略 = 不阻挡 */
  readonly solid?: SolidRect;
  readonly en?: string;
  readonly zh?: string;
  /** 指示牌的牌面（自上而下）：指向哪栋真实建筑的门，dir 由门的真实位置算出 */
  readonly signs?: readonly SignBoardDef[];
  /** 门牌或独户信箱所属的住户单元（home_<npcId>） */
  readonly unitId?: string;
  /** 集中信箱按住宅注册表的门牌顺序分格。 */
  readonly mailboxUnits?: readonly string[];
  /** 门牌上的住户（npcId；公寓入口侧墙的单元门牌每块一户） */
  readonly residents?: readonly string[];
  /** 门牌 / 信箱上的单元号或住户名（美术直接写上去的文字） */
  readonly plateText?: string;
  /** 公交站牌所属的预留站（TOWN_BUS_STOPS 的 id） */
  readonly busStopId?: string;
  /** 48 号 §8 树上串灯绑定的树（TOWN_STRING_LIGHT_TREE_IDS 之一）：灯挂在树冠上，脚点在树干脚点南侧 2（画在树冠之后） */
  readonly treeId?: string;
  /** 48 号 §8 树上串灯绑定的树：落位 / 审计逻辑永远不挪动、不替换它（只记 issue） */
  readonly anchorLocked?: boolean;
}

export interface SignBoardDef {
  /** 目标建筑 ID（TOWN_BUILDINGS 里必须存在；箭头指向它的正门） */
  readonly to: string;
  readonly label: string;
  readonly dir: 'left' | 'right';
}

const T = (id: string, x: number, y: number, variant = 0, anchorLocked = false): TownPropDef => ({
  id, kind: 'town.tree.shade', x, y, variant, solid: { x: -7, y: -6, w: 14, h: 10 }, en: 'Shade Tree', zh: '绿荫树',
  ...(anchorLocked ? { anchorLocked: true } : {}),
});
const B = (id: string, x: number, y: number, variant = 0): TownPropDef => ({ id, kind: 'town.tree.blossom', x, y, variant, solid: { x: -7, y: -6, w: 14, h: 10 }, en: 'Blossom Tree', zh: '开花树' });
/** Local ground anchors and the visible plank share one two-person bench in both orientations. */
function makeBenchLayout(north: boolean) {
  const w = 68, h = 18;
  const footY = north ? 4 : -4;
  const solid = { x: -w / 2, y: north ? -6 : -12, w, h };
  const surfaceY = footY - seatHipRise(WORLD_HUMAN_FRAME);
  const facing: 'up' | 'down' = north ? 'up' : 'down';
  const seats = benchSeatOffsets(w, 2, 2);
  const contact = { kind: 'chair', facing } as const;
  return { solid, seats, footY, surfaceY, contact, facing, approachY: north ? -34 : 34 } as const;
}
const southBench = makeBenchLayout(false);
const northBench = makeBenchLayout(true);
export function townBenchLayout(north: boolean) {
  return north ? northBench : southBench;
}

const bench = (id: string, x: number, y: number): TownPropDef => ({ id, kind: 'town.bench', x, y, solid: southBench.solid, en: 'Bench', zh: '长椅' });
const bedRound = (id: string, x: number, y: number, variant = 0): TownPropDef => ({ id, kind: 'town.flowerbed.round', x, y, variant, solid: { x: -30, y: -12, w: 60, h: 22 }, en: 'Flowerbed', zh: '花坛' });
const bedLong = (id: string, x: number, y: number, variant = 0): TownPropDef => ({ id, kind: 'town.flowerbed.long', x, y, variant, solid: { x: -38, y: -13, w: 76, h: 20 }, en: 'Flowerbed', zh: '花坛' });
const shrub = (id: string, x: number, y: number, variant = 0): TownPropDef => ({ id, kind: 'town.shrub', x, y, variant, solid: { x: -15, y: -7, w: 30, h: 12 } });
const planter = (id: string, x: number, y: number, variant = 0): TownPropDef => ({ id, kind: 'town.planter', x, y, variant, solid: { x: -16, y: -9, w: 32, h: 13 }, en: 'Flower Box', zh: '门前花箱' });
const bin = (id: string, x: number, y: number): TownPropDef => ({ id, kind: 'town.bin', x, y, solid: { x: -8, y: -10, w: 16, h: 13 }, en: 'Trash Bin', zh: '垃圾桶' });
const fence = (id: string, x: number, y: number, rot: 0 | 90, length: number): TownPropDef => ({
  id, kind: 'town.fence', x, y, rot, length,
  solid: rot === 90 ? { x: -4, y: -length / 2, w: 8, h: length } : { x: -length / 2, y: -4, w: length, h: 8 },
});
const lamp = (id: string, x: number, y: number): TownPropDef => ({ id, kind: 'town.street_lamp', x, y, en: 'Street Lamp', zh: '路灯' });
/** 独栋 / 双户每户一个信箱：细柱上的小信箱，碰撞盒只有立柱一圈 */
const mailbox = (id: string, x: number, y: number, unitId: string, plateText: string): TownPropDef => ({
  id, kind: 'town.mailbox', x, y, solid: { x: -7, y: -6, w: 14, h: 8 }, unitId, plateText, en: 'Mailbox', zh: '信箱',
});
/** 公寓各户共用一件实体，按单元注册顺序分格。 */
const mailboxBank = (id: string, x: number, y: number, unitIds: readonly string[]): TownPropDef => ({
  id, kind: 'town.mailbox_bank', x, y, solid: { x: -42, y: -6, w: 84, h: 10 }, mailboxUnits: unitIds, en: 'Mailboxes', zh: '信箱组',
});
/**
 * 门牌（43 号 §4.3）：variant 0 = 钉在自家门上（脚点是门中心的墙基，牌面画在门上）；
 * 1 / 2 = 公寓入口东侧墙上的上排 / 下排单元门牌。挂在墙上的牌子不设碰撞。
 */
const doorplate = (id: string, x: number, y: number, variant: 0 | 1 | 2, unitId: string, residents: readonly string[], plateText: string): TownPropDef => ({
  id, kind: 'town.doorplate', x, y, variant, unitId, residents, plateText, en: 'Doorplate', zh: '门牌',
});
/** 公交站的站牌（43 号 §6 起）：细杆无碰撞，站在设施带里 */
const busStop = (id: string, x: number, y: number, busStopId: string): TownPropDef => ({
  id, kind: 'town.bus_stop', x, y, busStopId, en: 'Bus Stop', zh: '公交站牌',
});
/**
 * 48 号 §3.2 双语线路牌：细杆无碰撞，与站牌一样站在设施带 / 站牌土地里，人行道留出净宽。
 * variant = 0 只有一条线路经过；1 = 双线交汇站（按 BUS_ROUTE_SEEDS 的站序算出来，不另写一份名单）。
 */
const routeBoard = (id: string, x: number, y: number, busStopId: string): TownPropDef => ({
  id, kind: 'town.bus_route_board', x, y, variant: busRoutesAt(busStopId).length > 1 ? 1 : 0, busStopId, en: 'Route Board', zh: '线路牌',
});
/**
 * 48 号 §3.2 候车椅：与镇长椅同一款美术、同样 2 个座位。rot 180 = 椅背朝南、面向北面的车道
 * （八站都在东行道路南侧，候车的人面向马路），座位与接近点随之换到脚点另一侧（见 benchSeatAnchors）。
 */
const stopBench = (id: string, x: number, y: number, busStopId: string): TownPropDef => ({
  id, kind: 'town.bench', x, y, rot: 180, busStopId, solid: northBench.solid, en: 'Bench', zh: '长椅',
});
/**
 * 48 号 §3.2 低矮雨棚：两根后立柱 + 半透明玻璃顶，罩住候车椅；只有后排立柱设碰撞（一条 104×6 的矮条），
 * 顶棚在画面上只盖住椅子和它南边的土地，站在人行道上的人不会被挡住。
 */
const busShelter = (id: string, x: number, y: number, busStopId: string): TownPropDef => ({
  id, kind: 'town.bus_shelter', x, y, busStopId, solid: { x: -52, y: -3, w: 104, h: 6 }, en: 'Bus Shelter', zh: '候车亭',
});

/** 开花树 12：中央 4、住宅 3、商业 2、银行 3 */
const BLOSSOM_TREES: readonly TownPropDef[] = [
  B('plaza_blossom_ne', 2006, 1324, 0), B('plaza_blossom_nw', 1794, 1324, 1), B('plaza_blossom_sw', 1794, 1536, 2), B('plaza_blossom_se', 2006, 1536, 3),
  B('home_blossom_w', 456, 404, 1), B('home_blossom_e', 720, 126, 2), B('pocket_blossom', 1096, 1004, 0),
  B('market_blossom_w', 3128, 966, 2), B('market_blossom_e', 3664, 1064, 3),
  B('bank_blossom_w', 2076, 2402, 0), B('bank_blossom_e', 2648, 2402, 1), B('civic_blossom', 2742, 2402, 3),
];

/** 绿荫树：北缘与楼间 7、中央 4、公园 11、沿街 8 */
const SHADE_TREES: readonly TownPropDef[] = [
  // 北排：楼与楼之间的人行道外侧设施带（y=466），不挡门、不挡营业牌；6 号在西北角草坪，7 号在美妆店屋后
  T('north_shade_1', 867, 466, 0), T('north_shade_2', 1277, 466, 1), T('north_shade_3', 1700, 466, 2), T('north_shade_4', 2700, 1800, 3), T('north_shade_5', 3301, 466, 0),
  T('north_shade_6', 130, 200, 1), T('north_shade_7', 1070, 112, 2),
  T('plaza_shade_ne', 2015, 1153, 3, true), T('plaza_shade_se', 2177, 1545, 0, true), T('plaza_shade_sw', 1785, 1707, 1), T('plaza_shade_nw', 1623, 1315, 2),
  T('garden_shade_1', 520, 1662, 0), T('garden_shade_2', 706, 1810, 1, true), T('garden_shade_3', 902, 1908, 2), T('garden_shade_4', 566, 2010, 3),
  T('garden_shade_5', 1484, 1700, 0), T('garden_shade_6', 1604, 1904, 1, true), T('garden_shade_7', 1656, 2204, 2), T('garden_shade_8', 1004, 2052, 3),
  T('park_shade_1', 1000, 2806, 0), T('park_shade_2', 1624, 2822, 1), T('park_shade_3', 1606, 3060, 2),
  T('west_shade_1', 453, 900, 1), T('west_shade_2', 453, 1160, 2), T('west_shade_3', 453, 1760, 0), T('west_shade_4', 453, 2040, 3), T('west_shade_5', 453, 2300, 1),
  T('east_shade_1', 3747, 900, 2), T('east_shade_2', 3747, 1760, 3), T('east_shade_3', 3747, 2040, 0),
];

/** 花坛 16：中央 4、住宅 3、商业 3、公园 4、银行 2 */
const FLOWERBEDS: readonly TownPropDef[] = [
  bedRound('plaza_bed_ne', 1993, 1337, 0), bedRound('plaza_bed_nw', 1807, 1337, 1), bedRound('plaza_bed_sw', 1807, 1523, 2), bedRound('plaza_bed_se', 1993, 1523, 3),
  bedRound('home_bed_w', 540, 422, 1), bedRound('home_bed_e', 746, 422, 2), bedRound('pocket_bed', 1010, 1050, 0),
  bedLong('bakery_bed', 2940, 436, 3), bedLong('boutique_bed', 3646, 436, 1), bedRound('market_bed', 3130, 1200, 2),
  bedLong('garden_bed_w', 560, 2396, 0), bedLong('garden_bed_e', 826, 2400, 2), bedRound('lawn_bed', 1300, 1700, 1), bedRound('park_bed', 1640, 2740, 3),
  bedLong('bank_bed_w', 2120, 2398, 1), bedLong('bank_bed_e', 2580, 2398, 3),
];

/** 灌木：沿建筑与庭院边缘 */
const SHRUBS: readonly TownPropDef[] = [
  shrub('shrub_1', 846, 442, 0), shrub('shrub_2', 872, 442, 1), shrub('shrub_3', 1236, 442, 2), shrub('shrub_4', 1266, 442, 0),
  shrub('shrub_5', 484, 1228, 1), shrub('shrub_6', 852, 1228, 3),
  shrub('shrub_7', 2078, 432, 0), shrub('shrub_8', 2828, 432, 1),
  shrub('shrub_9', 2858, 442, 2), shrub('shrub_10', 3262, 442, 0), shrub('shrub_11', 3300, 442, 1), shrub('shrub_12', 3702, 442, 3),
  shrub('shrub_13', 2518, 1228, 0), shrub('shrub_14', 2892, 1228, 2),
  shrub('shrub_15', 484, 2370, 1), shrub('shrub_16', 892, 2372, 3), shrub('shrub_17', 930, 2372, 0), shrub('shrub_18', 1296, 2370, 2),
  shrub('shrub_19', 2078, 2384, 1), shrub('shrub_20', 2622, 2384, 0), shrub('shrub_21', 2662, 2384, 3),
  shrub('shrub_22', 3098, 2384, 2), shrub('shrub_23', 3146, 2384, 1), shrub('shrub_24', 3522, 2384, 0),
  shrub('shrub_25', 906, 3060, 3), shrub('shrub_26', 2892, 3060, 2),
];

/** 长椅 10：中央 2、住宅 2、商业 2、公园 2、银行 2 */
const BENCHES: readonly TownPropDef[] = [
  bench('plaza_bench_w', 1790, 1160), bench('plaza_bench_e', 2010, 1160),
  bench('home_bench', 548, 462), bench('pocket_bench', 1330, 946),
  bench('market_bench_w', 3196, 1086), bench('market_bench_e', 3480, 966),
  bench('park_bench', 1250, 2792), bench('pond_bench', 1430, 2792),
  bench('bank_bench_w', 2222, 2372), bench('bank_bench_e', 2486, 2372),
];

/** 门前花箱 18 */
const PLANTERS: readonly TownPropDef[] = [
  planter('planter_1', 573, 420, 0), planter('planter_2', 713, 420, 1), planter('planter_3', 968, 420, 2), planter('planter_4', 1108, 420, 3),
  planter('planter_5', 1378, 420, 1), planter('planter_6', 1518, 420, 0), planter('planter_7', 583, 1230, 2), planter('planter_8', 723, 1230, 3),
  planter('planter_9', 2975, 420, 0), planter('planter_10', 3115, 420, 1), planter('planter_11', 3415, 420, 2), planter('planter_12', 3555, 420, 3),
  planter('planter_13', 2618, 1230, 1), planter('planter_14', 2758, 1230, 0), planter('planter_15', 2791, 2370, 3), planter('planter_16', 2931, 2370, 2),
  planter('planter_17', 579, 3050, 0), planter('planter_18', 777, 3050, 1),
];

/** 垃圾桶 6 */
const BINS: readonly TownPropDef[] = [
  bin('plaza_bin', 2050, 1720), bin('market_bin', 3388, 1100), bin('park_bin', 1120, 2802), bin('pond_bin', 1518, 2802),
  bin('bank_bin', 2440, 2414), bin('lane_bin', 868, 1240),
];

/** 栅栏 16 段：小屋庭院 6、荷花池南岸 4、花园与萌宠乐园门口 6 */
const FENCES: readonly TownPropDef[] = [
  fence('home_fence_1', 852, 430, 0, 44), fence('home_fence_2', 764, 448, 0, 92),
  fence('home_fence_3', 510, 345, 90, 70), fence('home_fence_4', 510, 415, 90, 70),
  fence('home_fence_5', 810, 345, 90, 70), fence('home_fence_6', 810, 415, 90, 70),
  fence('pond_fence_1', 1216, 3044, 0, 60), fence('pond_fence_2', 1280, 3046, 0, 60), fence('pond_fence_3', 1346, 3046, 0, 60), fence('pond_fence_4', 1412, 3044, 0, 60),
  fence('garden_fence_1', 520, 2394, 0, 84), fence('garden_fence_2', 1480, 2394, 0, 84),
  fence('pet_fence_1', 972, 2394, 0, 76), fence('pet_fence_2', 1258, 2394, 0, 76),
  fence('civic_fence_1', 3146, 2728, 0, 100), fence('civic_fence_2', 3250, 2728, 0, 100),
];

/**
 * 路灯 55 盏：各条街两侧的设施带（离中心线 154）、中央广场内外、环路外侧。
 * 位置逐盏写定并经审计：不占车道、不在人行铺装上、不与门前步道 / 斑马线 / 其它景物重叠。
 */
const LAMP_POSITIONS: ReadonlyArray<readonly [number, number]> = [
  // 北街两侧
  [770, 470], [1170, 470], [1570, 470], [2460, 470], [2860, 470], [3200, 470], [3640, 470],
  [560, 774], [940, 774], [1300, 774], [1660, 774], [2140, 774], [2520, 774], [2900, 774], [3260, 774], [3620, 774],
  // 中街两侧
  [548, 1276], [830, 1276], [700, 1584], [1300, 1584], [2560, 1276], [3040, 1276], [3500, 1276], [2530, 1584], [2880, 1584], [3450, 1584],
  // 南街两侧
  [1320, 2418], [3476, 2420], [1000, 2724], [1420, 2724], [2200, 2724], [2552, 2724], [2800, 2724], [3400, 2724],
  // 底街两侧
  [980, 3096], [1400, 3096], [2700, 3096], [3230, 3096], [800, 3404], [1500, 3404], [2300, 3404], [3100, 3404],
  // 中央大道两侧
  [1746, 200], [1746, 2340], [1746, 2900], [2054, 200], [2054, 2340], [2054, 2900],
  // 西街 / 东街内侧
  [454, 1000], [454, 1910], [3746, 1000], [3746, 1910],
  // 中央广场内缘（绿化带四向）
  [1900, 1130], [2200, 1430], [1900, 1730], [1600, 1430],
  // 环路外侧绿化带（避开四个路口与四条斜向斑马线）
  ...[-60, 30, 120, 210].map((deg): readonly [number, number] => {
    const rad = (deg * Math.PI) / 180;
    return [Math.round(TOWN_CENTER.x + Math.cos(rad) * 574), Math.round(TOWN_CENTER.y + Math.sin(rad) * 574)];
  }),
];

/** 图板向车头侧偏装，立杆仍在站台边缘，牌面与触区一起让出车门。 */
export const BUS_BOARD_FACE_OFFSET_X = 12;
// 同一站台断面。车尾侧等车，车头侧读线路，黄牌在车头外，避免站牌和路灯遮住前门。
const STOP_FRONTAGE = {
  bench: -108,
  board: BUS_VEHICLE.door.x + BUS_VEHICLE.door.width / 2 + 39 - BUS_BOARD_FACE_OFFSET_X,
  sign: BUS_VEHICLE.length / 2 + 41,
} as const;
/** 固定与沿街生成的路灯都让到候车亭 / 黄牌外。只移动同一条设施带上的灯杆。 */
function streetLampX(x: number, y: number): number {
  for (const s of TOWN_BUS_STOPS) {
    if (y < s.rect.y - ROAD_CROSS_SECTION.main.verge || y >= s.rect.y) continue;
    const dx = x - s.wait.x;
    const side = dx < 0 ? STOP_FRONTAGE.bench - 100 : STOP_FRONTAGE.sign + 54;
    if (Math.abs(dx) < Math.abs(side)) return s.wait.x + side;
  }
  return x;
}

function buildLamps(): TownPropDef[] {
  return LAMP_POSITIONS.map(([x, y], i) => lamp(`lamp_${String(i + 1).padStart(2, '0')}`, streetLampX(x, y), y));
}

/**
 * 指示牌 8：中央广场 4 向 + 四街区入口。灯杆与立牌一样细，不设碰撞，
 * 放在人行道外缘的设施带里，绝不隔断只有 2 格宽的人行通道。
 */
const board = (signX: number, to: string, label: string): SignBoardDef => {
  const target = TOWN_BUILDINGS.find((it) => it.id === to);
  if (!target) throw new Error(`指示牌指向不存在的建筑 ${to}`);
  return { to, label, dir: target.door.x >= signX ? 'right' : 'left' };
};
const sign = (id: string, x: number, y: number, boards: ReadonlyArray<readonly [string, string]>): TownPropDef => ({
  id, kind: 'town.wayfinding_sign', x, y, en: 'Signpost', zh: '指示牌',
  signs: boards.map(([to, label]) => board(x, to, label)),
});
/**
 * 指示牌 8：中央广场四角 + 四街区入口。每块牌子两块牌面：上面的指向偏北的目的地，下面的指向偏南的。
 * 箭头方向不是画出来的，而是按「那栋建筑正门在牌子的哪一侧」算出来的，所以永远指向真实门。
 */
const SIGNS: readonly TownPropDef[] = [
  sign('plaza_sign_nw', 1766, 1146, [['home', 'HOME LANE'], ['supermarket', 'MARKET']]),
  sign('plaza_sign_ne', 2034, 1146, [['supermarket', 'MARKET'], ['bank', 'BANK']]),
  sign('plaza_sign_se', 2034, 1714, [['bank', 'BANK'], ['garden', 'GARDEN']]),
  sign('plaza_sign_sw', 1766, 1714, [['home', 'HOME LANE'], ['garden', 'GARDEN']]),
  sign('lane_sign_nw', 950, 470, [['home', 'HOME'], ['theatre_preview', 'THEATRE']]),
  sign('lane_sign_ne', 3136, 470, [['supermarket', 'MARKET'], ['boutique', 'BOUTIQUE']]),
  sign('lane_sign_sw', 590, 2422, [['garden', 'GARDEN'], ['petpark', 'PET PARK']]),
  sign('lane_sign_se', 3180, 2420, [['bank', 'BANK'], ['jewel', 'JEWEL']]),
];

/** 营业牌 3：超市入口、银行入口、公交公司主门西侧（显示现实营业状态与下次开门时间；文字由场景按营业表写入） */
const STORE_SIGNS: readonly TownPropDef[] = [
  { id: 'sign_supermarket', kind: 'town.store_sign', x: 2104, y: 446, en: 'Opening Hours', zh: '营业时间' },
  { id: 'sign_bank', kind: 'town.store_sign', x: 2412, y: 2412, en: 'Opening Hours', zh: '营业时间' },
  // 48 号 §3.1：与超市营业牌同一套摆法（主门中心 −85、墙基 +41），站在主门西侧的门前步道里，不挡门也不挡路灯
  { id: 'sign_bus_company', kind: 'town.store_sign', x: 3443, y: 3976, en: 'Opening Hours', zh: '营业时间' },
];

const WATER: readonly TownPropDef[] = [
  { id: 'fountain', kind: 'town.fountain', x: TOWN_CENTER.x, y: TOWN_CENTER.y, rx: 78, ry: 50, en: 'Star Fountain', zh: '星光喷泉' },
  { id: 'pond', kind: 'town.pond', x: 1320, y: 2950, rx: 132, ry: 78, en: 'Lotus Pond', zh: '荷花池' },
];

/** 54 号 T15：坐标是否在小镇荷花池水面内（用于鸭子入池切游水姿态、产生水花且绝不在池里印草地爪印） */
export function isPointInTownPond(x: number, y: number): boolean {
  const pond = WATER.find((p) => p.id === 'pond');
  if (!pond) return false;
  const rx = Math.max(1, (pond.rx ?? 132) - 4);
  const ry = Math.max(1, (pond.ry ?? 78) - 4);
  const dx = (x - pond.x) / rx;
  const dy = (y - pond.y) / ry;
  return dx * dx + dy * dy <= 1;
}

// ───────────────────── 43 号 §4.5 新增景观（种子坐标；§14.1 已改的见注释）─────────────────────

/** 开花树 6：东区北排 3、东区中排 2、南住宅街 1 */
const BLOSSOM_43: readonly TownPropDef[] = [
  B('ehn_blossom_1', 4740, 330, 1), B('ehn_blossom_2', 5170, 330, 2), B('ehn_blossom_3', 6110, 330, 0),
  // §14.1：原 (4740,1120) 离东环路西边中心线只有 140（< 143），落在人行道净宽里
  B('ehm_blossom_1', 4785, 1120, 3), B('ehm_blossom_2', 6100, 1100, 1),
  B('sh_blossom_1', 900, 3860, 2),
];

/** 绿荫树 6 + 绿化带行道树 8（§14.2：x∈[3900,4600] 不补连接路，中街两侧各四棵） */
const SHADE_43: readonly TownPropDef[] = [
  T('ehm_shade_1', 4920, 2050, 0), T('ehm_shade_2', 6110, 2050, 1), T('ef_shade_1', 4900, 3000, 2), T('ef_shade_2', 6020, 3000, 3),
  T('sh_shade_1', 360, 3850, 1), T('sh_shade_2', 2910, 3870, 0),
  // 中街北侧 y=1250（东侧外缘之外）、南侧 y=1610
  ...[4060, 4160, 4260, 4360].map((x, i): TownPropDef => T(`belt_shade_n_${i + 1}`, x, 1250, i % 4)),
  ...[4060, 4160, 4260, 4360].map((x, i): TownPropDef => T(`belt_shade_s_${i + 1}`, x, 1610, (i + 2) % 4)),
];

/** 花坛 8 */
const FLOWERBEDS_43: readonly TownPropDef[] = [
  bedRound('ehn_bed_1', 4740, 430, 0), bedRound('ehn_bed_2', 5160, 430, 1), bedRound('ehn_bed_3', 6110, 430, 2),
  // §14.1：原 (4730,1250) 离东环路西边中心线只有 130，花坛半宽会侵占人行道
  bedRound('ehm_bed_1', 4805, 1250, 3), bedRound('ehm_bed_2', 6110, 1250, 0), bedRound('ehm_bed_3', 5990, 2380, 2),
  bedRound('sh_bed_1', 880, 3960, 1), bedRound('sh_bed_2', 2850, 3960, 3),
];

/** 新区长椅 4（每张 2 个座位 + 1 个接近点，见 benchSeatAnchors） */
const BENCHES_43: readonly TownPropDef[] = [
  bench('res_bench_n', 5080, 451), bench('res_bench_e', 5175, 1270), bench('res_bench_apt', 5850, 2420), bench('res_bench_s', 1480, 3995),
];

/**
 * 指示牌 4：标住宅区与原四区方向。§14.1 修正了 (4750,1540)→(4750,1588) 与 (6140,2440)→(6140,2412)，
 * 两处原来都落在人行道净宽里；改后都在设施带（人行道外缘之外 0–20）。
 */
const SIGNS_43: readonly TownPropDef[] = [
  sign('east_sign_mid', 4750, 1588, [['res_apartment', 'APARTMENT'], ['home', 'OLD TOWN']]),
  sign('east_sign_apt', 6140, 2412, [['bank', 'OLD TOWN'], ['res_duplex_n', 'N HOMES']]),
  sign('south_sign_w', 1740, 4000, [['home', 'OLD TOWN'], ['res_duplex_s', 'S HOMES']]),
  sign('south_sign_e', 4430, 4000, [['res_lily', 'S HOMES'], ['res_apartment', 'APARTMENT']]),
];

/** 43 号 §4.5：每扇外门两花箱（门中心 ±100、墙基 +8）；双户内侧两花箱外移到 ±160；公寓两侧各 2 个（±145 / ±215） */
function homePlanters(): TownPropDef[] {
  const out: TownPropDef[] = [];
  for (const b of TOWN_BUILDINGS) {
    const homes = b.homes ?? [];
    if (!homes.length) continue;
    const base = buildingBaseY(b);
    b.doors.forEach((d, i) => {
      const shared = homes.length > b.doors.length;
      const offsets = shared ? [-215, -145, 145, 215] : b.doors.length === 2 ? (i === 0 ? [-160, -100] : [100, 160]) : [-100, 100];
      // ID 按建筑 + 序号派生：独栋 1–2、双户 1–4（左户两箱在前）、公寓 1–4
      offsets.forEach((dx, k) => out.push(planter(`${b.id}_planter_${i * offsets.length + k + 1}`, d.spec.x + dx, base + 8, (i + k) % 4)));
    });
  }
  return out;
}

/**
 * 信箱离门中心的横向偏移（向左为负），按建筑覆盖。res_lily 的门离回车圆面近：
 * 默认 −110 会落进圆面的设施带环（离圆心 235 < 237），所以改到 −90（离圆心 249）。
 */
const MAILBOX_OFFSET: Readonly<Record<string, number>> = { res_lily: -90 };

/** 43 号 §4.5 / §11.4：独栋 / 双户每户一个信箱，公寓共用一组，每户一格 */
function homeMailboxes(): TownPropDef[] {
  const out: TownPropDef[] = [];
  for (const u of HOME_UNITS) {
    if (u.mailboxId !== `mailbox_${u.npcId}`) continue;
    const door = HOME_DOORS.find((d) => d.id === u.doorAnchorId);
    if (!door) continue;
    // §11.4 的种子是门中心左侧 110、墙基 +16：它与左侧花箱（门中心 −100、墙基 +8）的碰撞盒相交，
    // 审计器按 20 单位步长找到的第一个合法位置是墙基 +36（往南 20），这里直接取那个位置
    out.push(mailbox(u.mailboxId, door.x + (MAILBOX_OFFSET[u.buildingId] ?? -110), door.y - 26 + 36, u.unitId, u.npcId));
  }
  // 公寓：每户一格，集中放在入口西侧（§4.5 指定 x=5420、y=2395），在 64 宽净空通道之外
  const shared = HOME_UNITS.filter((u) => u.mailboxId === 'mailbox_res_apartment');
  if (shared.length) out.push(mailboxBank('mailbox_res_apartment', 5420, 2395, shared.map((u) => u.unitId)));
  return out;
}

/** 独栋 / 双户钉在自家门上，公寓按单元顺序在入口东侧墙上均分两排。 */
function homeDoorplates(): TownPropDef[] {
  const out: TownPropDef[] = [];
  for (const b of TOWN_BUILDINGS) {
    const homes = b.homes ?? [];
    if (!homes.length) continue;
    const base = buildingBaseY(b);
    if (homes.length === b.doors.length) {
      for (const h of homes) {
        const door = b.doors.find((d) => d.id === h.doorId);
        if (!door) continue;
        out.push(doorplate(`plate_${h.npcId}`, door.spec.x, base, 0, h.unitId, [h.npcId], h.residentEn));
      }
    } else {
      const entrance = b.doors[0].spec.x;
      const columns = Math.ceil(homes.length / 2);
      // 给门侧的雨棚留出 70，墙角饰边留出 8。
      const pitch = (b.x + b.width - b.depth - entrance - 78) / columns;
      homes.forEach((h, i) => {
        const x = entrance + 70 + ((i % columns) + .5) * pitch;
        out.push(doorplate(`plate_${h.npcId}`, x, base, i < columns ? 1 : 2, h.unitId, [h.npcId], h.unitNo ?? h.residentEn));
      });
    }
  }
  return out;
}

/** 43 号 §4.5：每栋住宅两侧各 2 簇灌木（固定种子布局；高度避开门前花箱与信箱，不盖门牌、不占通道） */
function homeShrubs(): TownPropDef[] {
  const out: TownPropDef[] = [];
  for (const b of TOWN_BUILDINGS) {
    if (!b.homes?.length) continue;
    const base = buildingBaseY(b);
    const left = b.x - 24;
    const right = b.x + b.width + 24;
    out.push(
      shrub(`${b.id}_shrub_1`, left, base - 20, 0), shrub(`${b.id}_shrub_2`, left, base - 50, 1),
      shrub(`${b.id}_shrub_3`, right, base - 20, 2), shrub(`${b.id}_shrub_4`, right, base - 50, 3),
    );
  }
  return out;
}

/** 八站的黄牌都在设施带内，正对站台的车头一端。 */
function busStopSigns(): TownPropDef[] {
  return TOWN_BUS_STOPS.map((s) => busStop(`bus_stop_${s.id.replace(/^bus_/, '')}`, s.wait.x + STOP_FRONTAGE.sign, s.rect.y - 10, s.id));
}

// ───────────────────── 43 号位置审计器（§4.5）─────────────────────

/** 景物在导航网格里占的矩形：碰撞盒四周各留 5；喷泉 / 荷花池取椭圆外接矩形；细杆不占格 */
export function townPropNavRect(p: TownPropDef): SolidRect | null {
  if (p.solid) return { x: p.x + p.solid.x - 5, y: p.y + p.solid.y - 5, w: p.solid.w + 10, h: p.solid.h + 10 };
  if (p.rx && p.ry) return { x: p.x - p.rx * 0.86, y: p.y - p.ry * 0.86, w: p.rx * 1.72, h: p.ry * 1.72 };
  return null;
}

/** 建筑在导航网格里占的矩形：整栋可见体量（屋顶最上沿除外），侧面进深含在包围盒内 */
export function townBuildingNavRect(b: TownBuildingDef): SolidRect {
  return { x: b.x - 2, y: b.top + 36, w: b.width + 4, h: b.height - 36 };
}

/** 一次种子移动记录（§4.5：种子碰撞时按 20 单位步长找最近合法位置，最多 80） */
export interface PropPlacementAudit {
  readonly id: string;
  readonly from: { readonly x: number; readonly y: number };
  readonly to: { readonly x: number; readonly y: number };
  readonly distance: number;
  readonly reason: string;
}

/** 审计没解决的问题（找不到合法位置）：不删景物，原样保留并报出来，由数据维护者手工修 */
export interface TownAuditIssue {
  readonly id: string;
  readonly detail: string;
}

function rectsOverlap(a: SolidRect, b: { x: number; y: number; w: number; h: number }, pad = 0): boolean {
  return a.x < b.x + b.w + pad && a.x + a.w > b.x - pad && a.y < b.y + b.h + pad && a.y + a.h > b.y - pad;
}

/**
 * 公共位置审计器：判定一个景物脚点能不能放，并在碰撞时找最近合法位置。
 * 合法的条件（与渲染、碰撞同一份几何）：
 * - 不在世界边缘之外，不压预留地块与公交预留矩形；
 * - 不占住宅门 64 宽净空通道的导航格；
 * - 不占 NPC 可走的铺装格（人行道 / 斑马线 / 广场 / 小径）；门前步道两侧的铺装可以站，但通道不行；
 * - 不压车行道 / 斑马线；
 * - 不与已放好的景物重叠；细杆（路灯 / 指示牌 / 站牌）与其它景物至少留 26。
 *
 * 47 号起导出：48 号合并审计与单测用同一套判定（settleTownTrees 也走这里）。
 */
export class PropAuditor {
  readonly moves: PropPlacementAudit[] = [];
  readonly issues: TownAuditIssue[] = [];
  private readonly placed: Array<{ id: string; rect: SolidRect }> = [];
  private readonly buildingRects: readonly SolidRect[];
  private readonly corridorCells = new Set<number>();
  private readonly forecourts: readonly ForecourtDef[];

  constructor(private readonly network: TownRoadNetwork) {
    this.buildingRects = TOWN_BUILDINGS.map(townBuildingNavRect);
    this.forecourts = network.forecourts;
    for (const d of HOME_DOORS) {
      const fc = network.forecourts.find((f) => f.doorId === d.id);
      const y1 = fc ? fc.y + fc.height : d.y + 60;
      const c0 = Math.floor((d.x - FORECOURT_CLEAR_WIDTH / 2) / TOWN_NAV_CELL);
      const c1 = Math.floor((d.x + FORECOURT_CLEAR_WIDTH / 2) / TOWN_NAV_CELL);
      const r0 = Math.floor((d.y - 26) / TOWN_NAV_CELL);
      const r1 = Math.floor((y1 - 0.001) / TOWN_NAV_CELL);
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) this.corridorCells.add(r * 1000 + c);
      }
    }
  }

  /** 细杆的占位：脚点周围 12×12 */
  markerRect(p: TownPropDef): SolidRect {
    return { x: p.x - 6, y: p.y - 6, w: 12, h: 12 };
  }

  /** 景物在导航网格里占的矩形：碰撞盒四周各留 5；没有碰撞盒的细杆取脚点周围 12×12 */
  rectOf(p: TownPropDef): SolidRect {
    return townPropNavRect(p) ?? this.markerRect(p);
  }

  private buildingBlocked(c: number, r: number): boolean {
    const cell = { x: c * TOWN_NAV_CELL, y: r * TOWN_NAV_CELL, w: TOWN_NAV_CELL, h: TOWN_NAV_CELL };
    return this.buildingRects.some((b) => rectsOverlap(cell, b));
  }

  private inForecourt(x: number, y: number): boolean {
    return this.forecourts.some((f) => x >= f.x && x < f.x + f.width && y >= f.y && y < f.y + f.height);
  }

  /** 不能放的原因；能放返回 null。ownStopId = 这件景物所属的公交站：站务设施可以站在自己站的站牌土地里 */
  reason(rect: SolidRect, selfId: string, ownStopId?: string): string | null {
    if (rect.x < 20 || rect.y < 20 || rect.x + rect.w > TOWN_WORLD_W - 20 || rect.y + rect.h > TOWN_WORLD_H - 20) return 'outside the world';
    for (const lot of TOWN_RESERVED_LOTS) if (rectsOverlap(rect, lot, 4)) return `inside reserved lot ${lot.id}`;
    for (const s of TOWN_BUS_STOPS) if (s.id !== ownStopId && rectsOverlap(rect, s.rect, 4)) return `inside bus reserve ${s.id}`;
    // 48 号 §3.1：公交公司地块、车库、车库出入口走廊与车库到道路的行车道里不放任何景物（原来只有新树知道这些）
    const reserve = BUS_COMPANY_SOFT_RESERVE;
    if (rectsOverlap(rect, reserve.building)) return 'inside the bus company lot (48 §3.1)';
    if (rectsOverlap(rect, reserve.depot)) return 'inside the bus depot (48 §3.1)';
    if (rectsOverlap(rect, reserve.entrance)) return 'inside the depot vehicle entrance (48 §3.1)';
    if (rectsOverlap(rect, BUS_DEPOT_DRIVEWAY)) return 'on the depot driveway (48 §3.1)';
    const c0 = Math.floor(rect.x / TOWN_NAV_CELL);
    const c1 = Math.floor((rect.x + rect.w - 0.001) / TOWN_NAV_CELL);
    const r0 = Math.floor(rect.y / TOWN_NAV_CELL);
    const r1 = Math.floor((rect.y + rect.h - 0.001) / TOWN_NAV_CELL);
    let allInsideBuilding = true;
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        // 建筑体量里的格子本来就不能走：贴着墙基的花箱、门牌不算压路
        if (this.buildingBlocked(c, r)) continue;
        allInsideBuilding = false;
        if (this.corridorCells.has(r * 1000 + c)) return 'blocks a home door approach corridor';
        const cx = (c + 0.5) * TOWN_NAV_CELL;
        const cy = (r + 0.5) * TOWN_NAV_CELL;
        if (this.network.isPedCell(cx, cy) && !this.inForecourt(cx, cy)) return 'blocks the pedestrian pavement';
        if (this.network.isOnVehicle(cx, cy) || this.network.isOnCrosswalk(cx, cy)) return 'on the roadway';
        if (this.network.isOnVehicle(cx - 9, cy) || this.network.isOnVehicle(cx + 9, cy) || this.network.isOnVehicle(cx, cy - 9) || this.network.isOnVehicle(cx, cy + 9)) return 'on the roadway';
      }
    }
    // 整块都在建筑体量里：景物会被立面挡住，不算合法位置
    if (allInsideBuilding) return 'inside a building footprint';
    for (const p of this.placed) {
      if (p.id === selfId) continue;
      const marker = rect.w <= 14 && rect.h <= 14;
      const other = p.rect.w <= 14 && p.rect.h <= 14;
      if (rectsOverlap(rect, p.rect, marker || other ? 26 : 0)) return `overlaps ${p.id}`;
    }
    return null;
  }

  /** 登记已放好的景物（原有 15 栋周围的景物逐个审计过，直接占位） */
  register(props: readonly TownPropDef[]): void {
    for (const p of props) this.placed.push({ id: p.id, rect: this.rectOf(p) });
  }

  /** 种子合法就原样登记；否则以 20 单位步长（最多 80）找最近合法位置，按 距离 → y → x 稳定排序 */
  settle(seed: TownPropDef): TownPropDef {
    const out = this.settleWith(seed, (moved) => this.reason(this.rectOf(moved), seed.id, seed.busStopId));
    if (out.move) this.moves.push(out.move);
    return out.prop;
  }

  /**
   * settle 的公共部分（48 号起导出）：legal 给出「这个位置为什么不能放」；
   * 种子合法就原样登记，否则在 20 单位环（步长 20、最多 80）里找最近合法位置。
   * 返回落位后的实例和挪动记录（没挪就是 null）；挪动记在哪一份审计里由调用方决定（43 号的记在 moves，48 号的另记）。
   */
  settleWith(seed: TownPropDef, legal: (moved: TownPropDef) => string | null): { prop: TownPropDef; move: PropPlacementAudit | null } {
    // 锚定树（48 号 §8 绑了树上串灯的树）：永远不挪动、不替换；原位不合法也只记 issue
    if (seed.anchorLocked) {
      const why = legal(seed);
      if (why) this.issues.push({ id: seed.id, detail: `anchor-locked tree stays at (${seed.x}, ${seed.y}) but is not legal there: ${why}` });
      this.register([seed]);
      return { prop: seed, move: null };
    }
    const first = legal(seed);
    if (!first) {
      this.register([seed]);
      return { prop: seed, move: null };
    }
    for (const step of [20, 40, 60, 80]) {
      const ring: Array<{ x: number; y: number; d: number }> = [];
      for (let dy = -step; dy <= step; dy += 20) {
        for (let dx = -step; dx <= step; dx += 20) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== step) continue;
          ring.push({ x: seed.x + dx, y: seed.y + dy, d: Math.hypot(dx, dy) });
        }
      }
      ring.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
      for (const c of ring) {
        const moved = { ...seed, x: c.x, y: c.y };
        if (legal(moved)) continue;
        const move = { id: seed.id, from: { x: seed.x, y: seed.y }, to: { x: c.x, y: c.y }, distance: c.d, reason: first };
        this.register([moved]);
        return { prop: moved, move };
      }
    }
    this.issues.push({ id: seed.id, detail: `no legal position within 80 of (${seed.x}, ${seed.y}): ${first}` });
    this.register([seed]);
    return { prop: seed, move: null };
  }

  settleAll(seeds: readonly TownPropDef[]): TownPropDef[] {
    return seeds.map((s) => this.settle(s));
  }
}

// ───────────────────── 43 号路灯生成（§4.5）─────────────────────

/** 沿中心线每 260 单位取一盏灯，从人行道外缘再往外 10（落在设施带里，不占车道、不占人行净宽） */
const LAMP_SPACING = 260;
const LAMP_OFFSET = 10;
/** 路口与斑马线附近不立灯（路口圆角与过街要留空） */
const LAMP_JUNCTION_CLEAR = 190;
const LAMP_CROSSWALK_CLEAR = 100;

/** 哪些路段、哪一段弧长要生成路灯（from / to 是沿中心线的弧长；不写 = 整条链） */
const LAMP_RUNS_43: ReadonlyArray<{ roadId: string; from?: number; to?: number }> = [
  { roadId: 'east_outer' },
  // 中街东段：原镇区东缘（x=3800）以东；绿化带里的行道树之间照常立灯
  { roadId: 'middle_e', from: 1480, to: 3980 },
  { roadId: 'east_south' },
  { roadId: 'south_link' },
  { roadId: 'south_residential' },
];

function buildLamps43(auditor: PropAuditor, network: TownRoadNetwork): TownPropDef[] {
  const out: TownPropDef[] = [];
  for (const run of LAMP_RUNS_43) {
    const chain = network.chains.find((c) => c.id === run.roadId);
    if (!chain || chain.terminal) continue;
    const cum = cumulativeLengths(chain.samples, chain.closed);
    const total = cum[cum.length - 1];
    const end = Math.min(total, run.to ?? total);
    const offset = chain.outer + LAMP_OFFSET;
    for (const side of [1, -1] as const) {
      let index = 0;
      for (let s = (run.from ?? 0) + LAMP_SPACING / 2; s <= end; s += LAMP_SPACING) {
        // 路口 / 门前 / 景物挡住时沿路前后挪 40 / 80；都放不下就跳过这一盏
        for (const shift of [0, 40, -40, 80, -80]) {
          const at = s + shift;
          if (at < 0 || at > total) continue;
          const p = pointAt(chain.samples, cum, chain.closed, at);
          const a = pointAt(chain.samples, cum, chain.closed, Math.max(0, at - 3));
          const b = pointAt(chain.samples, cum, chain.closed, Math.min(total, at + 3));
          const len = Math.hypot(b.x - a.x, b.y - a.y);
          if (len < 1e-6) continue;
          const nx = ((b.y - a.y) / len) * side;
          const ny = (-(b.x - a.x) / len) * side;
          const y = Math.round(p.y + ny * offset);
          const x = streetLampX(Math.round(p.x + nx * offset), y);
          if (TOWN_JUNCTIONS.some((j) => Math.hypot(j.x - x, j.y - y) < LAMP_JUNCTION_CLEAR)) continue;
          if (network.crosswalks.some((c) => Math.hypot(c.x - x, c.y - y) < LAMP_CROSSWALK_CLEAR)) continue;
          const sideName = Math.abs(nx) >= Math.abs(ny) ? (nx > 0 ? 'e' : 'w') : ny > 0 ? 's' : 'n';
          const prop = lamp(`lamp_${run.roadId}_${sideName}_${index + 1}`, x, y);
          if (auditor.reason(auditor.markerRect(prop), prop.id)) continue;
          auditor.register([prop]);
          out.push(prop);
          index += 1;
          break;
        }
      }
    }
  }
  return out;
}

// ───────────────────── 47 号 §7 小镇树木增量（P0）+ 48 号 §8 树木 / 景观灯净空 ─────────────────────

/** 树冠里的一个圆（相对脚点，世界单位） */
export interface TreeCrownCircle {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
}

/** 树冠的外接矩形（相对脚点，世界单位） */
export interface TreeCrownBox {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/**
 * 树冠形状：逐个对应 renderers/townProps.ts 的 treeSymbols() 里 `twp_<kind>_<v>_top` 组中的圆。
 * core 不依赖 renderers，所以同一组参数在这里写一份，单测拿 renderer 的母版逐圆对拍。
 * 开花树的一朵花是 5 个花瓣圆 + 花心圆：花瓣圆心离花心 r（纵向压扁 0.7），花瓣半径 0.78r，
 * 所以整朵花的外接圆半径 = r × (1 + 0.78)。
 */
const TREE_CROWN_SWAY = 4;
const SHADE_CROWN_FLOWERS: ReadonlyArray<readonly [number, number]> = [[-30, -88], [8, -118], [30, -92], [-8, -74], [20, -78]];
const BLOSSOM_CROWN_FLOWERS: ReadonlyArray<readonly [number, number]> = [[-34, -78], [-10, -112], [24, -104], [40, -82], [-4, -84], [14, -126], [-26, -100], [34, -122]];
const SHADE_CROWN_FLOWER_R = 6;
const BLOSSOM_CROWN_FLOWER_R = 5.4;
const PETAL_RADIUS_RATIO = 0.78;

export const isTownTree = (p: TownPropDef): boolean => p.kind === 'town.tree.shade' || p.kind === 'town.tree.blossom';

/** 这棵树的全部树冠形状（相对脚点） */
export function treeCrownShapes(p: TownPropDef): TreeCrownCircle[] {
  const sway = ((p.variant ?? 0) % 2 ? 1 : -1) * TREE_CROWN_SWAY;
  const out: TreeCrownCircle[] = [
    { cx: -30 + sway, cy: -80, r: 30 },
    { cx: 32 - sway, cy: -82, r: 30 },
    { cx: sway, cy: -108, r: 36 },
    { cx: -16, cy: -86, r: 25 },
    { cx: 18, cy: -88, r: 24 },
    { cx: -14 + sway, cy: -120, r: 10 },
    { cx: 12 + sway, cy: -128, r: 6 },
  ];
  if (p.kind === 'town.tree.blossom') BLOSSOM_CROWN_FLOWERS.forEach(([x, y], i) => out.push({ cx: x + (i % 2 ? 3 : -2), cy: y, r: BLOSSOM_CROWN_FLOWER_R * (1 + PETAL_RADIUS_RATIO) }));
  else for (const [x, y] of SHADE_CROWN_FLOWERS) out.push({ cx: x, cy: y, r: SHADE_CROWN_FLOWER_R });
  return out;
}

const crownCache = new Map<string, { circle: TreeCrownCircle; box: TreeCrownBox }>();

/**
 * 树冠的外接圆与外接矩形（相对脚点）：圆心取形状外接矩形的中心，半径取圆心到最远形状边缘的实际最大距离。
 * renderer 没有单一的树冠半径，净空规则用的就是这个「实际最大外延」。
 */
function treeCrown(p: TownPropDef): { circle: TreeCrownCircle; box: TreeCrownBox } {
  const key = `${p.kind}_${(p.variant ?? 0) % 4}`;
  let hit = crownCache.get(key);
  if (!hit) {
    const shapes = treeCrownShapes(p);
    const x0 = Math.min(...shapes.map((s) => s.cx - s.r));
    const x1 = Math.max(...shapes.map((s) => s.cx + s.r));
    const y0 = Math.min(...shapes.map((s) => s.cy - s.r));
    const y1 = Math.max(...shapes.map((s) => s.cy + s.r));
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    hit = { circle: { cx, cy, r: Math.max(...shapes.map((s) => Math.hypot(s.cx - cx, s.cy - cy) + s.r)) }, box: { x0, y0, x1, y1 } };
    crownCache.set(key, hit);
  }
  return hit;
}

export const treeCrownCircle = (p: TownPropDef): TreeCrownCircle => treeCrown(p).circle;
export const treeCrownBox = (p: TownPropDef): TreeCrownBox => treeCrown(p).box;

/**
 * 48 号 §8 首批公园灯具的 32 个灯位（方案种子）。48 号的灯具实例从这张表出发落位（parkLampProps48）：
 * 有底座的灯原位合法就不动，否则只挪灯；这张表本身只放种子数据，树木 / 景观灯净空审计也用它。
 */
export type TownParkLampAsset = 'park.mushroom_lamp' | 'park.star_lamp' | 'park.tree_string' | 'park.fountain_light' | 'park.lotus_light';

export interface TownParkLampSeed {
  readonly id: string;
  readonly assetId: TownParkLampAsset;
  /** 灯位：有底座的灯是底座中心；树上串灯是它绑定的树冠中心 */
  readonly x: number;
  readonly y: number;
  /** 树上串灯绑定的树：没有自己的底座（不参与树干净空），也不被这棵树自己的树冠盖住 */
  readonly treeId?: string;
  /** 喷泉 / 荷花池里的灯：只有水面视觉，不开行走面 */
  readonly waterOnly?: boolean;
}

/** 树干净空：树干脚点离灯底座至少 36 */
export const TREE_LAMP_MIN_CLEARANCE = 36;
/** 灯光晕半径：光晕不能被某个树冠完全盖住 */
export const LAMP_HALO_RADIUS = 60;

const PARK_MUSHROOM_LAMPS: ReadonlyArray<readonly [number, number]> = [[930, 2820], [1040, 2860], [1170, 2820], [1500, 2840], [1660, 2820], [1080, 3060], [1500, 3080], [1670, 3050]];
const PARK_STAR_LAMPS: ReadonlyArray<readonly [number, number]> = [[1680, 1240], [2120, 1240], [1680, 1620], [2120, 1620], [800, 1900], [1500, 1950]];
/** 48 号 §8：树上串灯绑定的四棵现有树（同时是 47 号的锚定树） */
export const TOWN_STRING_LIGHT_TREE_IDS = ['plaza_shade_ne', 'plaza_shade_se', 'garden_shade_2', 'garden_shade_6'] as const;
/** 喷泉美术里水池的椭圆（renderers/townProps.ts 的 #twp_fountain 里 fill="url(#twp_pool)" 的那个；单测对拍） */
const FOUNTAIN_POOL_ART = { cx: 0, cy: -4, rx: 70, ry: 24 } as const;
const FOUNTAIN_LIGHT_COUNT = 8;
/** 8 盏灯均布在水池椭圆上；起始角偏 22.5°，避开正中水柱与两侧水柱所在的 0° / 90° / 180° / 270° */
const FOUNTAIN_LIGHT_PHASE_DEG = 22.5;
const LOTUS_LIGHT_ANGLES_DEG: readonly number[] = [30, 90, 150, 210, 270, 330];
const LOTUS_LIGHT_RADIUS_RATIO = 0.65;

function buildParkLampSeeds(): TownParkLampSeed[] {
  const out: TownParkLampSeed[] = [];
  const num = (i: number): string => String(i + 1).padStart(2, '0');
  PARK_MUSHROOM_LAMPS.forEach(([x, y], i) => out.push({ id: `lamp48_mushroom_${num(i)}`, assetId: 'park.mushroom_lamp', x, y }));
  PARK_STAR_LAMPS.forEach(([x, y], i) => out.push({ id: `lamp48_star_${num(i)}`, assetId: 'park.star_lamp', x, y }));
  for (const id of TOWN_STRING_LIGHT_TREE_IDS) {
    const tree = SHADE_TREES.find((t) => t.id === id);
    if (!tree) throw new Error(`树上串灯绑定的树不存在：${id}`);
    const crown = treeCrownCircle(tree);
    out.push({ id: `lamp48_tree_string_${id}`, assetId: 'park.tree_string', x: tree.x + crown.cx, y: tree.y + crown.cy, treeId: id });
  }
  const fountain = WATER.find((p) => p.id === 'fountain');
  const pond = WATER.find((p) => p.id === 'pond');
  const pondRx = pond?.rx;
  const pondRy = pond?.ry;
  if (!fountain || !pondRx || !pondRy) throw new Error('喷泉 / 荷花池实例缺失');
  for (let k = 0; k < FOUNTAIN_LIGHT_COUNT; k++) {
    const rad = ((FOUNTAIN_LIGHT_PHASE_DEG + (360 / FOUNTAIN_LIGHT_COUNT) * k) * Math.PI) / 180;
    out.push({
      id: `lamp48_fountain_${num(k)}`, assetId: 'park.fountain_light', waterOnly: true,
      x: Math.round(fountain.x + FOUNTAIN_POOL_ART.cx + FOUNTAIN_POOL_ART.rx * Math.cos(rad)),
      y: Math.round(fountain.y + FOUNTAIN_POOL_ART.cy + FOUNTAIN_POOL_ART.ry * Math.sin(rad)),
    });
  }
  LOTUS_LIGHT_ANGLES_DEG.forEach((deg, i) => {
    const rad = (deg * Math.PI) / 180;
    out.push({
      id: `lamp48_lotus_${num(i)}`, assetId: 'park.lotus_light', waterOnly: true,
      x: Math.round(pond.x + pondRx * LOTUS_LIGHT_RADIUS_RATIO * Math.cos(rad)),
      y: Math.round(pond.y + pondRy * LOTUS_LIGHT_RADIUS_RATIO * Math.sin(rad)),
    });
  });
  return out;
}

export const TOWN_PARK_LAMP_SEEDS: readonly TownParkLampSeed[] = buildParkLampSeeds();

/** 有底座的公园灯具（蘑菇灯 / 星星灯）的碰撞盒：底座一圈；灯头画在脚点上方，不参与碰撞 */
const PARK_LAMP_SOLID: SolidRect = { x: -8, y: -5, w: 16, h: 9 };

export const isParkLamp = (p: TownPropDef): boolean => p.kind.startsWith('park.');

/**
 * 32 组公园灯具的实例（48 号 §8）：ID、种类与 TOWN_PARK_LAMP_SEEDS 的种子一一对应。
 * - 蘑菇灯 8 / 星星灯 6：有底座，脚点取种子灯位，落位时经 PropAuditor + 树木净空复核（settleTransit48）；
 * - 树上串灯 4 组：挂在四棵锚定树的树冠上，脚点在树干脚点南侧 2（深度排序上紧跟在树之后画，灯珠画在树冠里）；
 * - 喷泉灯 8 / 荷花灯 6：只有水面视觉，脚点就是种子灯位，归入平面层，不占行走面。
 * variant = 配色：蘑菇灯 / 喷泉灯 0 / 1 / 2 三色轮换；星星灯 0 金、1 淡粉。
 */
function parkLampProps48(): TownPropDef[] {
  return TOWN_PARK_LAMP_SEEDS.map((seed) => {
    const index = Number(seed.id.slice(-2)) - 1;
    switch (seed.assetId) {
      case 'park.mushroom_lamp':
        return { id: seed.id, kind: seed.assetId, x: seed.x, y: seed.y, variant: index % 3, solid: PARK_LAMP_SOLID, en: 'Mushroom Lamp', zh: '蘑菇灯' };
      case 'park.star_lamp':
        return { id: seed.id, kind: seed.assetId, x: seed.x, y: seed.y, variant: index % 2, solid: PARK_LAMP_SOLID, en: 'Star Lamp', zh: '星星灯' };
      case 'park.tree_string': {
        const tree = SHADE_TREES.find((t) => t.id === seed.treeId);
        if (!tree) throw new Error(`树上串灯绑定的树不存在：${seed.treeId}`);
        return { id: seed.id, kind: seed.assetId, x: tree.x, y: tree.y + 2, treeId: tree.id, en: 'Tree String Lights', zh: '树上串灯' };
      }
      case 'park.fountain_light':
        return { id: seed.id, kind: seed.assetId, x: seed.x, y: seed.y, variant: index % 3, en: 'Fountain Light', zh: '喷泉灯' };
      case 'park.lotus_light':
        return { id: seed.id, kind: seed.assetId, x: seed.x, y: seed.y, en: 'Lotus Light', zh: '荷花灯' };
    }
  });
}

/** 一盏公园灯的发光位置（世界坐标）：有底座的灯与水面灯 = 脚点；树上串灯 = 绑定树的树冠中心 */
export function parkLampLightPos(p: TownPropDef): { x: number; y: number } {
  if (p.kind !== 'park.tree_string') return { x: p.x, y: p.y };
  const tree = SHADE_TREES.find((t) => t.id === p.treeId);
  if (!tree) throw new Error(`树上串灯绑定的树不存在：${p.treeId}`);
  const crown = treeCrownCircle(tree);
  return { x: tree.x + crown.cx, y: tree.y + crown.cy };
}

/** 落位后的全部公园灯光源（按种子顺序，发光位置取落位后的实例）：给净空复核与灯光层用 */
export function townParkLampLights(lamps: readonly TownPropDef[]): TownParkLampSeed[] {
  const byId = new Map(lamps.map((p) => [p.id, p]));
  return TOWN_PARK_LAMP_SEEDS.map((seed) => {
    const p = byId.get(seed.id);
    if (!p) throw new Error(`公园灯实例缺失：${seed.id}`);
    return { ...seed, ...parkLampLightPos(p) };
  });
}

/**
 * 落位站务设施与有底座的公园灯（48 号）：都在全部既有景物与 47 号新树之后落位，既有景物一格不动。
 * - 站务设施：公共 PropAuditor 的全部规则（自己站的站牌土地除外）；
 * - 公园灯：在公共规则之外再加树木 / 景观灯净空（auditTreeLampClearance，对全部已落位的树）——只挪灯，不挪树。
 * 挪动记录单独返回（不混进 43 号的 audit）。
 */
function settleTransit48(auditor: PropAuditor, trees: readonly TownPropDef[]): { furniture: TownPropDef[]; basedLamps: TownPropDef[]; audit: PropPlacementAudit[] } {
  const audit: PropPlacementAudit[] = [];
  const furniture = busStopFurniture48().map((seed) => {
    const out = auditor.settleWith(seed, (moved) => auditor.reason(auditor.rectOf(moved), seed.id, seed.busStopId));
    if (out.move) audit.push(out.move);
    return out.prop;
  });
  const basedLamps = parkLampProps48()
    .filter((p) => p.solid)
    .map((seed) => {
      const out = auditor.settleWith(seed, (moved) => {
        const base = auditor.reason(auditor.rectOf(moved), seed.id);
        if (base) return base;
        const hit = auditTreeLampClearance(trees, [{ id: seed.id, assetId: seed.kind as TownParkLampAsset, x: moved.x, y: moved.y }])[0];
        return hit ? `lamp clearance: ${hit.rule} vs tree ${hit.treeId}` : null;
      });
      if (out.move) audit.push(out.move);
      return out.prop;
    });
  return { furniture, basedLamps, audit };
}

export interface TreeLampViolation {
  readonly lampId: string;
  readonly treeId: string;
  /** trunk_clearance：树干脚点离灯底座不足 TREE_LAMP_MIN_CLEARANCE；halo_covered：灯的光晕被树冠完全盖住 */
  readonly rule: 'trunk_clearance' | 'halo_covered';
  readonly distance: number;
  /** 这条规则要求的最小距离（halo_covered：必须严格大于它） */
  readonly required: number;
}

/**
 * 树木 / 景观灯净空审计（纯函数，47 与 48 共用）：
 * (a) 每棵树的树干脚点离每个有底座的灯至少 TREE_LAMP_MIN_CLEARANCE；
 * (b) 任何灯的光晕（LAMP_HALO_RADIUS）都不被某个树冠完全盖住：
 *     树冠外接圆（圆心 = 树脚点 + treeCrownCircle 偏移，半径 R）满足 dist(圆心, 灯) + LAMP_HALO_RADIUS > R。
 * 树上串灯没有底座：不参与 (a)，且不被它绑定的那棵树自己的树冠判为违规。
 * 返回全部违规；空数组 = 全部满足。
 */
export function auditTreeLampClearance(trees: readonly TownPropDef[], lamps: readonly TownParkLampSeed[] = TOWN_PARK_LAMP_SEEDS): TreeLampViolation[] {
  const crowns = trees.filter(isTownTree).map((t) => ({ id: t.id, x: t.x, y: t.y, circle: treeCrownCircle(t) }));
  const out: TreeLampViolation[] = [];
  for (const lamp of lamps) {
    for (const t of crowns) {
      if (!lamp.treeId) {
        const d = Math.hypot(t.x - lamp.x, t.y - lamp.y);
        if (d < TREE_LAMP_MIN_CLEARANCE) out.push({ lampId: lamp.id, treeId: t.id, rule: 'trunk_clearance', distance: d, required: TREE_LAMP_MIN_CLEARANCE });
      }
      if (lamp.treeId === t.id) continue;
      const d = Math.hypot(t.x + t.circle.cx - lamp.x, t.y + t.circle.cy - lamp.y);
      const required = t.circle.r - LAMP_HALO_RADIUS;
      if (d <= required) out.push({ lampId: lamp.id, treeId: t.id, rule: 'halo_covered', distance: d, required });
    }
  }
  return out;
}

/** 车库出入口南接住宅街车行面。长车转弯时前后悬会扫过两侧，车道和地面标线共用这一净宽。 */
const DEPOT_DRIVEWAY_HALF = 80;
export const BUS_DEPOT_DRIVEWAY: SolidRect = {
  x: BUS_DEPOT_SEED.gate.x - DEPOT_DRIVEWAY_HALF,
  y: BUS_DEPOT_SEED.y1,
  w: 2 * DEPOT_DRIVEWAY_HALF,
  h: SOUTH_RESIDENTIAL_Y - ROAD_CROSS_SECTION.main.vehicleHalf - BUS_DEPOT_SEED.y1,
};

/**
 * 48 号 §3.1 的软保留：公交公司地块、车库、车辆出入口走廊与公司过街点。
 * 47 号的新树不落进去；既有学校 / 影院预留地仍由 TOWN_RESERVED_LOTS 管。
 */
export const BUS_COMPANY_SOFT_RESERVE = {
  /** 公司建筑地块 x 3200..3920、y 3595..3935 */
  building: { x: 3200, y: 3595, w: 720, h: 340 },
  depot: {
    x: BUS_DEPOT_SEED.x0, y: BUS_DEPOT_SEED.y0,
    w: BUS_DEPOT_SEED.x1 - BUS_DEPOT_SEED.x0, h: BUS_DEPOT_SEED.y1 - BUS_DEPOT_SEED.y0,
  },
  /** 保留到南住宅街中心线，车道两侧各多留 10，防止立柱紧贴过弯车辆。 */
  entrance: {
    x: BUS_DEPOT_DRIVEWAY.x - 10, y: BUS_DEPOT_DRIVEWAY.y,
    w: BUS_DEPOT_DRIVEWAY.w + 20, h: SOUTH_RESIDENTIAL_Y - BUS_DEPOT_DRIVEWAY.y,
  },
  /** 新增公司过街点（48 号 §3.2）：半径 60 内不种树 */
  crossing: { x: 3670, y: 4150, radius: 60 },
} as const;

/** 48 号 §3.2 的 8 个站牌区域：与 TOWN_BUS_STOPS 是同一份矩形（第 8 个公交公司站 48 号起在 TOWN_BUS_STOPS 里） */
export const TOWN_BUS_STOP_AREAS_48: ReadonlyArray<{ readonly id: string; readonly rect: SolidRect }> = TOWN_BUS_STOPS.map((s) => ({ id: s.id, rect: s.rect }));

// ───────────────────── 48 号 §3.2 站务设施（候车椅 / 雨棚 / 线路牌）─────────────────────

/** 以站牌地块北边为零。雨棚前缘与透明点击区都在候车点以南，线路牌底座不占人行铺装。 */
export const STOP_FURNITURE_DY_48 = { bench: -8, shelter: 36, board: 10 } as const;

/** 八站的候车椅（2 座）、低矮雨棚、双语线路牌各 1：共 24 件；站牌（8 件）沿用 busStopSigns() */
export function busStopFurniture48(): TownPropDef[] {
  const out: TownPropDef[] = [];
  for (const s of TOWN_BUS_STOPS) {
    const short = s.id.replace(/^bus_/, '');
    const benchX = s.wait.x + STOP_FRONTAGE.bench;
    out.push(stopBench(`bus_stop_${short}_bench`, benchX, s.rect.y + STOP_FURNITURE_DY_48.bench, s.id));
    out.push(busShelter(`bus_stop_${short}_shelter`, benchX, s.rect.y + STOP_FURNITURE_DY_48.shelter, s.id));
    out.push(routeBoard(`bus_stop_${short}_board`, s.wait.x + STOP_FRONTAGE.board, s.rect.y + STOP_FURNITURE_DY_48.board, s.id));
  }
  return out;
}

// ───────────────────── 48 号 §3.2 停靠几何：车位、上下车点与排队候车位 ─────────────────────

/** 八站均东行靠右。上、下客在同一扇前门外分列，等候队列向车尾延伸，留出下客通道。 */
const QUEUE_PITCH = 26;
export const BUS_STOP_GEOMETRY_48 = {
  laneDy: ROAD_CROSS_SECTION.main.vehicleHalf / 2,
  boardingDx: BUS_VEHICLE.door.x - QUEUE_PITCH / 2,
  alightDx: BUS_VEHICLE.door.x + QUEUE_PITCH / 2,
  queueDx: [-QUEUE_PITCH, -2 * QUEUE_PITCH, -3 * QUEUE_PITCH] as const,
} as const;

export interface BusStopAnchors48 {
  readonly id: string;
  readonly roadId: string;
  /** 所在道路的中心线 y */
  readonly roadCenterY: number;
  /** 东行车道中心 y（车身中心） */
  readonly laneY: number;
  /** 车辆停靠位（车身中心） */
  readonly stopS: { readonly x: number; readonly y: number };
  /** 行人等候点（人行道中心附近，43 号起就有） */
  readonly wait: { readonly x: number; readonly y: number };
  /** 排队候车位 1–3（人行道上） */
  readonly queue: readonly [{ readonly x: number; readonly y: number }, { readonly x: number; readonly y: number }, { readonly x: number; readonly y: number }];
  /** 上车点 */
  readonly boarding: { readonly x: number; readonly y: number };
  /** 下车点 */
  readonly alight: { readonly x: number; readonly y: number };
}

/** 某条道路中心线上离给定点最近的采样点 y（八站都在东西向道路上；按二维距离取最近，环路的对街不会被误认） */
function roadCenterYAt(network: TownRoadNetwork, roadId: string, near: { x: number; y: number }): number {
  const chain = network.chains.find((c) => c.id === roadId);
  if (!chain) throw new Error(`未知道路 ${roadId}`);
  let best = chain.samples[0];
  for (const s of chain.samples) if (Math.hypot(s.x - near.x, s.y - near.y) < Math.hypot(best.x - near.x, best.y - near.y)) best = s;
  return best.y;
}

/** 八站的停靠几何：车位、上下车点与 3 个排队候车位，全部由 TOWN_BUS_STOPS 的等候点与所在道路派生 */
export function busStopAnchors48(): readonly BusStopAnchors48[] {
  const network = buildTownRoadNetwork();
  const g = BUS_STOP_GEOMETRY_48;
  return TOWN_BUS_STOPS.map((s) => {
    const roadCenterY = roadCenterYAt(network, s.roadId, s.wait);
    const stopX = s.wait.x;
    return {
      id: s.id,
      roadId: s.roadId,
      roadCenterY,
      laneY: roadCenterY + g.laneDy,
      stopS: { x: stopX, y: roadCenterY + g.laneDy },
      wait: { x: s.wait.x, y: s.wait.y },
      queue: [
        { x: stopX + g.queueDx[0], y: s.wait.y },
        { x: stopX + g.queueDx[1], y: s.wait.y },
        { x: stopX + g.queueDx[2], y: s.wait.y },
      ],
      boarding: { x: stopX + g.boardingDx, y: s.wait.y },
      alight: { x: stopX + g.alightDx, y: s.wait.y },
    };
  });
}

/** 一棵新树的种子：实例 + 「同区域候选网格」的范围 */
export interface TownTreeSeed {
  readonly prop: TownPropDef;
  readonly zone: SolidRect;
}

function zoneBoundsOf(...ids: readonly string[]): SolidRect {
  const zones = ids.map((id) => {
    const z = TOWN_ZONES.find((it) => it.id === id);
    if (!z) throw new Error(`未知的分区 ${id}`);
    return z;
  });
  const minX = Math.min(...zones.map((z) => z.minX));
  const maxX = Math.max(...zones.map((z) => z.maxX));
  const minY = Math.min(...zones.map((z) => z.minY ?? 0));
  const maxY = Math.max(...zones.map((z) => z.maxY ?? TOWN_WORLD_H));
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/**
 * 47 号 §7 的种子表（8 个区域，32 绿荫 + 16 开花；每行按方案给出的顺序：先绿荫、后开花）。
 * ID = tree47_<区域>_<kind>_<两位序号>（序号按区域 + kind 从 1 起）；variant = (序号 + 区域序号) % 4。
 * 区域范围：6 个用现有分区（TOWN_ZONES）的边界，中央外围与东连接绿化带不是分区，按路网几何给出。
 */
const TREE47_PLAN: ReadonlyArray<{ readonly zone: string; readonly bounds: SolidRect; readonly shade: ReadonlyArray<readonly [number, number]>; readonly blossom: ReadonlyArray<readonly [number, number]> }> = [
  { zone: 'nw_magic', bounds: zoneBoundsOf('home_lane'), shade: [[240, 160], [1450, 120], [650, 1020], [1480, 1090]], blossom: [[880, 980], [1180, 1020]] },
  { zone: 'market', bounds: zoneBoundsOf('market_square'), shade: [[2450, 120], [3020, 125], [3620, 130], [3400, 1000]], blossom: [[2260, 950], [2950, 1110]] },
  { zone: 'plaza_outer', bounds: { x: TOWN_CENTER.x - 600, y: TOWN_CENTER.y - 600, w: 1200, h: 1200 }, shade: [[1540, 1010], [2260, 1010], [1540, 1840], [2260, 1840]], blossom: [[1700, 990], [2100, 1850]] },
  { zone: 'garden_park', bounds: zoneBoundsOf('garden_park'), shade: [[610, 1700], [830, 1770], [1070, 1900], [1550, 2100], [880, 2880], [1680, 2940]], blossom: [[710, 1900], [1160, 2030], [1010, 3000], [1560, 3000]] },
  { zone: 'bank', bounds: zoneBoundsOf('civic_plaza'), shade: [[2940, 1800], [3460, 2010]], blossom: [[2480, 1970], [3610, 2340]] },
  { zone: 'east_home', bounds: zoneBoundsOf('east_home_n', 'east_home_mid'), shade: [[4760, 190], [5500, 180], [6170, 190], [4800, 1740], [6110, 1780], [6140, 2350]], blossom: [[5000, 920], [6000, 1960]] },
  { zone: 'south_home', bounds: zoneBoundsOf('south_home'), shade: [[620, 4550], [1040, 4560], [1520, 3800], [3050, 4500]], blossom: [[2150, 4560], [2740, 4560]] },
  // 东连接绿化带：原外圈东街（中心线 x=3900）到东环路西侧（中心线 x=4600）之间、y=620..3250 的草地（中街东延从中穿过）
  { zone: 'east_belt', bounds: { x: 3900, y: 620, w: EAST_RING.west - 3900, h: 3250 - 620 }, shade: [[4100, 1160], [4420, 1740]], blossom: [] },
];

export const TOWN_TREE47_SEEDS: readonly TownTreeSeed[] = TREE47_PLAN.flatMap((row, zi) =>
  (['shade', 'blossom'] as const).flatMap((art) =>
    row[art].map(([x, y], i): TownTreeSeed => {
      const n = i + 1;
      const id = `tree47_${row.zone}_${art}_${String(n).padStart(2, '0')}`;
      const variant = (n + zi + 1) % 4;
      return { prop: art === 'shade' ? T(id, x, y, variant) : B(id, x, y, variant), zone: row.bounds };
    }),
  ),
);

/** 新树被挪动的记录：stage = ring（现有 20 单位环：环半径 ≤80，斜角最远 80√2）或 grid（同区域 40 单位网格，离种子 ≤180） */
export interface TreePlacementAudit extends PropPlacementAudit {
  readonly stage: 'ring' | 'grid';
}

/** 树与树（树干脚点之间）至少 90 */
const TREE_MIN_SPACING = 90;
const TREE_RING_STEPS: readonly number[] = [20, 40, 60, 80];
const TREE_GRID_STEP = 40;
const TREE_GRID_MAX = 180;
/** 招牌的可视范围（相对脚点），与 renderers/townProps.ts 的 townPropBounds 同一组数（单测对拍） */
const SIGN_BOUNDS: Readonly<Partial<Record<TownPropKind, SolidRect>>> = {
  'town.store_sign': { x: -54, y: -106, w: 108, h: 110 },
  'town.wayfinding_sign': { x: -42, y: -68, w: 84, h: 72 },
};
const TRUNK_SOLID: SolidRect = { x: -7, y: -6, w: 14, h: 10 };
/** 草花丛与景物 / 彼此之间的净空（生成器与新树落位共用）：花丛脚点不得落在景物碰撞盒中心 ±70 / ±46 之内 */
const GRASS_CLEAR = { x: 70, y: 46 } as const;

/**
 * 一棵新树为什么不能放在这里（能放返回 null）。先走公共 PropAuditor 的全部规则，再加树木专属规则：
 * 树干不进建筑体量（导航矩形与整栋可见体量，含屋顶）、不进 48 号软保留与公交站区域、离其它树 ≥90、
 * 离路口 / 过街点留出与路灯相同的净空、不占任何门前步道、树冠不盖门 / 招牌 / 站牌区域、
 * 让出每一簇草花丛的净空、满足 48 号景观灯净空。
 */
function treePlacementReason(auditor: PropAuditor, network: TownRoadNetwork, placed: readonly TownPropDef[], prop: TownPropDef): string | null {
  const nav = auditor.rectOf(prop);
  const base = auditor.reason(nav, prop.id);
  if (base) return base;
  const s = prop.solid ?? TRUNK_SOLID;
  const trunk: SolidRect = { x: prop.x + s.x, y: prop.y + s.y, w: s.w, h: s.h };
  for (const b of TOWN_BUILDINGS) {
    if (rectsOverlap(nav, townBuildingNavRect(b))) return `overlaps building ${b.id}`;
    // 导航矩形不含屋顶最上沿 36；树不能画在屋顶上，所以按整栋可见体量再查一遍
    if (rectsOverlap(trunk, { x: b.x, y: b.top, w: b.width, h: b.height })) return `inside the visible body of building ${b.id}`;
  }
  // 树干整块落在铺装 / 车道之外：公共审计器只保证不占整格人行铺装，这里按树干碰撞盒的中心与四角再查一遍
  for (const [px, py] of [[prop.x, prop.y], [trunk.x, trunk.y], [trunk.x + trunk.w, trunk.y], [trunk.x, trunk.y + trunk.h], [trunk.x + trunk.w, trunk.y + trunk.h]]) {
    if (network.isOnVehicle(px, py) || network.isOnCrosswalk(px, py) || network.isOnWalk(px, py)) return 'trunk overlaps the pavement or roadway';
  }
  for (const patch of TOWN_WALK_PATCHES) if (rectsOverlap(trunk, patch)) return 'trunk overlaps a courtyard paving patch';
  const reserve = BUS_COMPANY_SOFT_RESERVE;
  if (rectsOverlap(trunk, reserve.building)) return 'inside the future bus company plot (48 §3.1)';
  if (rectsOverlap(trunk, reserve.depot)) return 'inside the future bus depot (48 §3.1)';
  if (rectsOverlap(trunk, reserve.entrance)) return 'inside the future depot vehicle entrance (48 §3.1)';
  if (Math.hypot(prop.x - reserve.crossing.x, prop.y - reserve.crossing.y) < reserve.crossing.radius) return `within ${reserve.crossing.radius} of the planned bus company crossing (48 §3.2)`;
  const box = treeCrownBox(prop);
  const crown: SolidRect = { x: prop.x + box.x0, y: prop.y + box.y0, w: box.x1 - box.x0, h: box.y1 - box.y0 };
  for (const stop of TOWN_BUS_STOP_AREAS_48) {
    if (rectsOverlap(trunk, stop.rect, 4)) return `inside bus stop area ${stop.id} (48 §3.2)`;
    if (rectsOverlap(crown, stop.rect)) return `crown covers bus stop area ${stop.id} (48 §3.2)`;
  }
  for (const t of placed) {
    if (t.id !== prop.id && isTownTree(t) && Math.hypot(t.x - prop.x, t.y - prop.y) < TREE_MIN_SPACING) return `closer than ${TREE_MIN_SPACING} to tree ${t.id}`;
  }
  for (const j of TOWN_JUNCTIONS) if (Math.hypot(j.x - prop.x, j.y - prop.y) < LAMP_JUNCTION_CLEAR) return `within ${LAMP_JUNCTION_CLEAR} of junction ${j.id}`;
  for (const c of network.crosswalks) if (Math.hypot(c.x - prop.x, c.y - prop.y) < LAMP_CROSSWALK_CLEAR) return `within ${LAMP_CROSSWALK_CLEAR} of crosswalk ${c.id}`;
  for (const f of network.forecourts) if (rectsOverlap(trunk, { x: f.x, y: f.y, w: f.width, h: f.height })) return `inside the door approach of ${f.doorId}`;
  for (const b of TOWN_BUILDINGS) {
    const baseY = buildingBaseY(b);
    for (const d of b.doors) {
      if (rectsOverlap(crown, { x: d.spec.x - d.spec.width / 2, y: baseY - d.spec.height, w: d.spec.width, h: d.spec.height })) return `crown covers the door of ${d.id}`;
    }
  }
  for (const p of placed) {
    const b = SIGN_BOUNDS[p.kind];
    if (b && rectsOverlap(crown, { x: p.x + b.x, y: p.y + b.y, w: b.w, h: b.h })) return `crown covers the sign ${p.id}`;
  }
  // 草花丛先于新树生成（位置与 47 号之前逐个相同）：新树反过来让出每一簇的净空，花丛才不会被新树挤掉
  const trunkCy = prop.y + s.y + s.h / 2;
  for (const g of placed) {
    if (g.kind === 'town.grass_cluster' && Math.abs(g.x - prop.x) < GRASS_CLEAR.x && Math.abs(g.y - trunkCy) < GRASS_CLEAR.y) return `within the grass clearance of ${g.id}`;
  }
  const lamp = auditTreeLampClearance([prop])[0];
  if (lamp) return `lamp clearance: ${lamp.lampId} (${lamp.rule})`;
  return null;
}

/**
 * 一批新树的确定性落位（47 号 §7）：按给定顺序逐棵处理——
 * 1. 种子原位合法就原样登记；2. 否则按现有 20 单位环搜索（步长 20，最多 80，按 距离 → y → x 排序）；
 * 3. 还不行就在同区域候选网格（步长 40，离种子最多 180，同样排序）里找；4. 都找不到：记 issue，不放这棵树（绝不静默保留非法树）。
 * 锚定树（anchorLocked）原样返回、永不挪动。placed 是已经放好的全部景物（含路灯、指示牌与草花丛），新树逐棵避开它们。
 */
export function settleTownTrees(
  auditor: PropAuditor,
  network: TownRoadNetwork,
  placed: readonly TownPropDef[],
  seeds: readonly TownTreeSeed[],
): { trees: TownPropDef[]; audit: TreePlacementAudit[] } {
  const all = [...placed];
  const trees: TownPropDef[] = [];
  const audit: TreePlacementAudit[] = [];
  for (const { prop: seed, zone } of seeds) {
    if (seed.anchorLocked) {
      trees.push(auditor.settle(seed));
      continue;
    }
    const first = treePlacementReason(auditor, network, all, seed);
    if (!first) {
      auditor.register([seed]);
      all.push(seed);
      trees.push(seed);
      continue;
    }
    const legal = (x: number, y: number): TownPropDef | null => {
      const moved = { ...seed, x, y };
      return treePlacementReason(auditor, network, all, moved) ? null : moved;
    };
    let found: { prop: TownPropDef; distance: number; stage: 'ring' | 'grid' } | null = null;
    for (const step of TREE_RING_STEPS) {
      const ring: Array<{ x: number; y: number; d: number }> = [];
      for (let dy = -step; dy <= step; dy += 20) {
        for (let dx = -step; dx <= step; dx += 20) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== step) continue;
          ring.push({ x: seed.x + dx, y: seed.y + dy, d: Math.hypot(dx, dy) });
        }
      }
      ring.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
      for (const c of ring) {
        const prop = legal(c.x, c.y);
        if (prop) {
          found = { prop, distance: c.d, stage: 'ring' };
          break;
        }
      }
      if (found) break;
    }
    if (!found) {
      const n = Math.floor(TREE_GRID_MAX / TREE_GRID_STEP);
      const cells: Array<{ x: number; y: number; d: number }> = [];
      for (let j = -n; j <= n; j++) {
        for (let i = -n; i <= n; i++) {
          const x = seed.x + i * TREE_GRID_STEP;
          const y = seed.y + j * TREE_GRID_STEP;
          const d = Math.hypot(x - seed.x, y - seed.y);
          if (d > TREE_GRID_MAX || x < zone.x || x > zone.x + zone.w || y < zone.y || y > zone.y + zone.h) continue;
          cells.push({ x, y, d });
        }
      }
      cells.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
      for (const c of cells) {
        const prop = legal(c.x, c.y);
        if (prop) {
          found = { prop, distance: c.d, stage: 'grid' };
          break;
        }
      }
    }
    if (!found) {
      auditor.issues.push({ id: seed.id, detail: `no legal position within ${TREE_GRID_MAX} of (${seed.x}, ${seed.y}) in zone (${zone.x}, ${zone.y}, ${zone.w}, ${zone.h}): ${first}` });
      continue;
    }
    auditor.register([found.prop]);
    all.push(found.prop);
    trees.push(found.prop);
    audit.push({ id: seed.id, from: { x: seed.x, y: seed.y }, to: { x: found.prop.x, y: found.prop.y }, distance: found.distance, reason: first, stage: found.stage });
  }
  return { trees, audit };
}

/**
 * 固定种子生成草花丛：只在合法空地上（非路面 / 铺装 / 建筑碰撞 / 其它实体附近），刷新结果一致。
 * bounds 是取样范围（原镇区、某个新区或某栋住宅的地块），inset 是离范围边缘的留白；id 由 idOf 按序号派生。
 * westOnly 是 41 号原镇区那一次取样的既有规则（只取广场以西），原样保留以免旧草花位置变化；新区只避开广场本身。
 */
function buildGrassClusters(
  network: TownRoadNetwork,
  props: readonly TownPropDef[],
  count: number,
  seed: string,
  bounds: SolidRect,
  inset: number,
  idOf: (index: number) => string,
  westOnly: boolean,
): TownPropDef[] {
  const rng = new Rng(seed);
  const out: TownPropDef[] = [];
  const buildingRects = TOWN_BUILDINGS.map((b) => ({ x: b.x - 30, y: b.top - 30, w: b.width + 60, h: b.height + 36 }));
  const inBuilding = (x: number, y: number): boolean => buildingRects.some((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h);
  const nearProp = (x: number, y: number): boolean =>
    [...props, ...out].some((p) => {
      const s = p.solid;
      const rx = s ? s.x + s.w / 2 : p.rx ?? 8;
      const ry = s ? s.y + s.h / 2 : p.ry ?? 8;
      return Math.abs(x - (p.x + rx)) < GRASS_CLEAR.x && Math.abs(y - (p.y + ry)) < GRASS_CLEAR.y;
    });
  const spanX = bounds.w - inset * 2;
  const spanY = bounds.h - inset * 2;
  for (let attempt = 0; attempt < 6000 && out.length < count; attempt++) {
    // 先取整再判定：落点与审计读的是同一个栅格格
    const x = Math.round(bounds.x + inset + rng.next() * spanX);
    const y = Math.round(bounds.y + inset + rng.next() * spanY);
    if (network.surfaces.data[Math.floor(y / 4) * network.surfaces.cols + Math.floor(x / 4)] !== 0) continue;
    if (inBuilding(x, y) || nearProp(x, y)) continue;
    if (Math.hypot(x - TOWN_CENTER.x, y - TOWN_CENTER.y) < PLAZA_RADIUS + 40) continue;
    if (westOnly && x > PLAZA_RADIUS + TOWN_CENTER.x) continue;
    out.push({ id: idOf(out.length), kind: 'town.grass_cluster', x, y, variant: out.length % 4 });
  }
  return out;
}

export interface TownPropTable {
  readonly all: readonly TownPropDef[];
  /** 归入静态地面层、不参与逐帧深度排序的平面装饰 */
  readonly flat: readonly TownPropDef[];
  /** 参与深度排序（树冠 / 家具 / 灯杆 / 动物 / 人物同一层）的立体景物 */
  readonly upright: readonly TownPropDef[];
  /** 43 号新增种子被审计器挪动的记录（§4.5：20 单位步长、最多 80） */
  readonly audit: readonly PropPlacementAudit[];
  /** 47 号 §7 的 48 棵新树被挪动的记录（20 单位环 ≤80 → 同区域 40 单位网格 ≤180；不在 audit 里，以免混进 43 号的 ≤80 约定） */
  readonly treeAudit: readonly TreePlacementAudit[];
  /** 48 号站务设施与有底座的公园灯被挪动的记录（20 单位环 ≤80；正常数据下为空：种子位置逐个写定并复核过） */
  readonly transitAudit: readonly PropPlacementAudit[];
  /** 50 号 §6.2：4 处公共动物小屋（在 48 号之后经同一 PropAuditor 落位，不改变既有 724 件景物） */
  readonly shelters: readonly TownPropDef[];
  /** 50 号公共动物小屋被审计器挪动的记录 */
  readonly shelterAudit: readonly PropPlacementAudit[];
  /** 审计器没能解决的种子（含 47 号找不到合法位置的树、48 号树木 / 景观灯净空复核不通过的灯）；正常数据下为空（单测断言） */
  readonly issues: readonly TownAuditIssue[];
  byKind(kind: TownPropKind): readonly TownPropDef[];
  byId(id: string): TownPropDef | undefined;
}

/** 50 号 §6.2：4 处公共动物小屋种子（144×80，每处容量 2；脚点在门前基线中心，屋体占后半段） */
const animalShelter = (id: string, x: number, y: number, variant: number): TownPropDef => ({
  id,
  kind: 'town.animal_shelter',
  x,
  y,
  variant,
  solid: { x: -66, y: -48, w: 132, h: 46 },
  en: 'Animal Shelter',
  zh: '小动物小屋',
});

export const TOWN_ANIMAL_SHELTER_SEEDS: readonly TownPropDef[] = [
  animalShelter('shelter_park_01', 730, 1970, 0),
  animalShelter('shelter_park_02', 1540, 3090, 1),
  animalShelter('shelter_east_home', 6080, 2220, 2),
  animalShelter('shelter_south_home', 1130, 4530, 3),
];

function settleAnimalShelters50(auditor: PropAuditor, lamps: readonly TownPropDef[]): { shelters: TownPropDef[]; audit: PropPlacementAudit[] } {
  const audit: PropPlacementAudit[] = [];
  const shelters = TOWN_ANIMAL_SHELTER_SEEDS.map((seed) => {
    const legal = (moved: TownPropDef): string | null => {
      const base = auditor.reason(auditor.rectOf(moved), seed.id);
      if (base) return base;
      // 不压到无底座的树串灯 / 池灯附近，也不挡住附近路灯的灯柱
      const nearLamp = lamps.find((l) => Math.hypot(moved.x - l.x, moved.y - l.y) < 42);
      return nearLamp ? `too close to park lamp ${nearLamp.id}` : null;
    };
    const first = legal(seed);
    if (!first) {
      auditor.register([seed]);
      return seed;
    }
    // 144×80 屋体比树干大：种子压到公园步道（如 shelter_park_02 旁边的 t_pond_path）时按 20 单位环搜索最近合法草地（最多 180，与 47 号同口径）
    for (let step = 20; step <= 180; step += 20) {
      const ring: Array<{ x: number; y: number; d: number }> = [];
      for (let dy = -step; dy <= step; dy += 20) {
        for (let dx = -step; dx <= step; dx += 20) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== step) continue;
          ring.push({ x: seed.x + dx, y: seed.y + dy, d: Math.hypot(dx, dy) });
        }
      }
      ring.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
      for (const c of ring) {
        const moved = { ...seed, x: c.x, y: c.y };
        if (legal(moved)) continue;
        audit.push({ id: seed.id, from: { x: seed.x, y: seed.y }, to: { x: c.x, y: c.y }, distance: c.d, reason: first });
        auditor.register([moved]);
        return moved;
      }
    }
    auditor.issues.push({ id: seed.id, detail: `no legal position within 180 of (${seed.x}, ${seed.y}): ${first}` });
    auditor.register([seed]);
    return seed;
  });
  return { shelters, audit };
}

let propCache: TownPropTable | null = null;

/** 全镇景物实例表（进程内只生成一次） */
export function townProps(): TownPropTable {
  if (propCache) return propCache;
  const network = buildTownRoadNetwork();
  const auditor = new PropAuditor(network);
  // 原有景物与路灯逐个审计过：直接登记为已占位，新区种子避开它们
  const legacyLamps = buildLamps();
  auditor.register([...BLOSSOM_TREES, ...SHADE_TREES, ...FLOWERBEDS, ...SHRUBS, ...BENCHES, ...PLANTERS, ...BINS, ...FENCES, ...SIGNS, ...STORE_SIGNS, ...WATER, ...legacyLamps]);
  // 43 号新增：长椅 → 树 → 花坛 → 指示牌 → 公交站牌 → 住宅花箱 / 信箱 / 灌木 → 路灯，先放的先占位
  const benches43 = auditor.settleAll(BENCHES_43);
  const trees43 = auditor.settleAll([...BLOSSOM_43, ...SHADE_43]);
  const beds43 = auditor.settleAll(FLOWERBEDS_43);
  const signs43 = auditor.settleAll(SIGNS_43);
  const busSigns = auditor.settleAll(busStopSigns());
  // 门牌挂在门 / 墙上（建筑体量之内），不参与占位
  const plates = homeDoorplates();
  const planters43 = auditor.settleAll(homePlanters());
  const mailboxes43 = auditor.settleAll(homeMailboxes());
  const shrubs43 = auditor.settleAll(homeShrubs());
  const lamps43 = buildLamps43(auditor, network);
  const base: TownPropDef[] = [
    ...BLOSSOM_TREES, ...SHADE_TREES, ...FLOWERBEDS, ...SHRUBS, ...BENCHES, ...PLANTERS, ...BINS, ...FENCES, ...legacyLamps, ...SIGNS, ...STORE_SIGNS, ...WATER,
    ...benches43, ...trees43, ...beds43, ...signs43, ...busSigns, ...plates, ...planters43, ...mailboxes43, ...shrubs43, ...lamps43,
  ];
  // 草花丛：原镇区 48 簇保持原密度；四个新区各 12 簇（继续按序号编号）；每栋住宅地块 4 簇（§4.5，ID 按建筑派生）。
  // 取样只看 43 号及更早的景物（与 47 号之前完全相同），所以 136 簇的位置逐个不变；47 号新树反过来避开每一簇的净空。
  const numbered = (start: number) => (i: number): string => `grass_${String(start + i + 1).padStart(2, '0')}`;
  const grass: TownPropDef[] = [...buildGrassClusters(network, base, 48, 'town-grass-41', { x: 0, y: 0, w: TOWN_LEGACY_WORLD.w, h: TOWN_LEGACY_WORLD.h }, 60, numbered(0), true)];
  const newZoneIds: readonly string[] = ['east_home_n', 'east_home_mid', 'south_home', 'east_future'];
  for (const z of TOWN_ZONES) {
    if (!newZoneIds.includes(z.id)) continue;
    const start = grass.length;
    grass.push(...buildGrassClusters(network, [...base, ...grass], 12, `town-grass-43-${z.id}`, { x: z.minX, y: z.minY ?? 0, w: z.maxX - z.minX, h: (z.maxY ?? TOWN_WORLD_H) - (z.minY ?? 0) }, 60, numbered(start), false));
  }
  for (const b of TOWN_BUILDINGS) {
    if (!b.homes?.length) continue;
    const lot = { x: b.x - 110, y: b.top - 30, w: b.width + 220, h: b.height + 90 };
    grass.push(...buildGrassClusters(network, [...base, ...grass], 4, `town-grass-43-${b.id}`, lot, 10, (i) => `${b.id}_grass_${i + 1}`, false));
  }
  // 47 号 §7：48 棵新树最后落位——此时 43 号的全部景物、路灯与草花丛都已就位，新树逐棵避开它们
  const trees47 = settleTownTrees(auditor, network, [...base, ...grass], TOWN_TREE47_SEEDS);
  // 48 号：站务设施（24 件）与有底座的公园灯（14 盏）在既有景物与新树之后落位——既有景物、路灯、新树一格不动；
  // 树上串灯（4 组）挂在锚定树上、喷泉 / 荷花灯（14 盏）是水面视觉，都不经审计器
  const allTrees = [...BLOSSOM_TREES, ...SHADE_TREES, ...trees43, ...trees47.trees].filter(isTownTree);
  const transit48 = settleTransit48(auditor, allTrees);
  const parkLamps = parkLampProps48();
  const fixedLamps = parkLamps.filter((p) => !p.solid);
  const stringLamps = fixedLamps.filter((p) => p.kind === 'park.tree_string');
  const waterLamps = fixedLamps.filter((p) => p.kind !== 'park.tree_string');
  const lamps48 = [...transit48.basedLamps, ...stringLamps, ...waterLamps];
  // 落位后的最终复核：全部树对全部灯的净空（只挪灯；真有违规就记成 issue，由单测拦下）
  for (const v of auditTreeLampClearance(allTrees, townParkLampLights(lamps48))) {
    auditor.issues.push({ id: v.lampId, detail: `park lamp clearance after placement: ${v.rule} vs tree ${v.treeId} (distance ${v.distance.toFixed(1)})` });
  }
  // 50 号 §6.2：4 处有屋顶的公共动物小屋在 48 号之后经同一 PropAuditor 落位（不改动既有 724 件景物）
  const shelters50 = settleAnimalShelters50(auditor, lamps48);
  const upright: TownPropDef[] = [...base, ...trees47.trees, ...transit48.furniture, ...transit48.basedLamps, ...stringLamps];
  const flat: TownPropDef[] = [...grass, ...waterLamps];
  const all = [...upright, ...flat];
  propCache = {
    all,
    flat,
    upright,
    audit: auditor.moves,
    treeAudit: trees47.audit,
    transitAudit: transit48.audit,
    shelters: shelters50.shelters,
    shelterAudit: shelters50.audit,
    issues: auditor.issues,
    byKind: (kind) => (kind === 'town.animal_shelter' ? shelters50.shelters : all.filter((p) => p.kind === kind)),
    byId: (id) => all.find((p) => p.id === id) ?? shelters50.shelters.find((p) => p.id === id),
  };
  return propCache;
}

// ───────────────────── 居民活动锚点 ─────────────────────

export type TownAnchorKind = 'plaza' | 'activity' | 'door' | 'exit' | 'seat' | 'view';

export interface TownAnchorDef {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly facing?: FacingDir;
  readonly kind: TownAnchorKind;
  /** 所属景物（长椅、花坛、门） */
  readonly owner?: string;
  readonly labelEn: string;
  readonly labelZh: string;
}

/** 每张长椅（原 10 张 + 43 号新增 4 张 + 48 号 8 张候车椅）的 2 个独立座位（非排他占用的站立 fallback 见 fallbackAnchorId）；位置取落位后的实例表 */
export function benchSeatAnchors(): TownAnchorDef[] {
  const out: TownAnchorDef[] = [];
  for (const b of townProps().byKind('town.bench')) {
    const short = b.id.replace('_bench', '');
    const { seats, facing, footY, approachY } = townBenchLayout(b.rot === 180);
    seats.forEach((x, i) => out.push({
      id: `${b.id}_seat_${i + 1}`, x: b.x + x, y: b.y + footY, facing, kind: 'seat', owner: b.id,
      labelEn: `${short} bench seat ${i + 1}`, labelZh: `长椅 ${i + 1} 号座`,
    }));
    out.push({ id: `${b.id}_approach`, x: b.x, y: b.y + approachY, facing: facing === 'up' ? 'down' : 'up',
      kind: 'activity', owner: b.id, labelEn: 'Beside the bench', labelZh: '长椅旁' });
  }
  return out;
}

const A = (id: string, x: number, y: number, facing: FacingDir, kind: TownAnchorKind, labelEn: string, labelZh: string, owner?: string): TownAnchorDef => ({
  id, x, y, facing, kind, labelEn, labelZh, owner,
});

/**
 * 门店建筑的门前站位（与成对门户的 approach 同一点）；住宅门的站位见 homeDoorAnchors()。
 * 57 号 R6：出口门 / 员工门（建筑的第二扇外门，door_<建筑>_exit）的门前站位也从这里出——以前它只在 worldAnchors 的索引里
 * 按建筑数据补了一份，实体注册表（townSceneDef 按 owner 挂锚点）里没有，成对门户的 approach 绑不到实体。
 * 朝向：主门的人面朝门（up），出口门的人背对门朝外（down），和 48 号起的索引一致。
 */
export function townDoorAnchors(): TownAnchorDef[] {
  return TOWN_BUILDINGS.filter((b) => !b.homes?.length).flatMap((b) => {
    const base = buildingBaseY(b);
    const main = A(`door_${b.id}`, b.door.x, base + 26, 'up', 'door', b.en, b.zh, b.id);
    return b.exitDoor ? [main, A(`door_${b.id}_exit`, b.exitDoor.x, b.exitDoorY ?? b.doorY, 'down', 'door', `${b.en} exit`, `${b.zh}出口`, b.id)] : [main];
  });
}

/**
 * 12 扇住宅外门的门前站位（43 号 §11.4）：锚点 ID 就是门 ID（res_<npcId>_door，公寓为 res_apartment_door），
 * 坐标由 townHomes 从同一份门数据给出（门中心、墙基 + 26）。
 */
export function homeDoorAnchors(): TownAnchorDef[] {
  return HOME_DOORS.map((d) => A(d.id, d.x, d.y, 'up', 'door', d.labelEn, d.labelZh, d.buildingId));
}

/**
 * 共用一扇门的各户在门旁的等候位（43 号 §14.2 / A4）：同门进屋按到达先后排队，每进一人后门冷却 2 秒，
 * 轮到之前的人先站在这里等——是门前街道人行道上真实的站位，不是瞬移，也不占住宅门 64 宽的净空通道。
 * 沿两侧留三个合法位置，更晚到达的人在远端错峰。
 */
export function sharedDoorWaitAnchors(): TownAnchorDef[] {
  return HOME_DOORS.filter(d => d.unitIds.length > 1).flatMap(door =>
    SHARED_DOOR_WAIT_DX.map((dx, i) =>
      A(sharedDoorWaitId(door.id, i), door.x + dx, door.y + 71, 'up', 'activity', 'Door waiting spot', '门旁等候位', door.id)));
}

/** 8 个公交站的行人等候点（人行道上；锚点 ID = bus_<站名>_wait，43 号起就有） */
export function busWaitAnchors(): TownAnchorDef[] {
  return TOWN_BUS_STOPS.map((s) => A(`bus_${s.id.replace(/^bus_/, '')}_wait`, s.wait.x, s.wait.y, 'up', 'activity', 'Bus stop waiting spot', '公交站等候点', `bus_stop_${s.id.replace(/^bus_/, '')}`));
}

/**
 * 48 号 §3.2：每站 3 个排队候车位（人行道上、等候点东侧），锚点 ID = bus_<站名>_queue_1..3，owner = 该站的站牌。
 * 容量 1 人 / 点；队列满时用相邻的合法候车锚点（等候点、候车椅）。
 */
export function busQueueAnchors(): TownAnchorDef[] {
  return busStopAnchors48().flatMap((s) =>
    s.queue.map((q, i) => A(`bus_${s.id.replace(/^bus_/, '')}_queue_${i + 1}`, q.x, q.y, 'up', 'activity', `Bus stop queue spot ${i + 1}`, `公交站排队位 ${i + 1}`, `bus_stop_${s.id.replace(/^bus_/, '')}`)),
  );
}

/** 广场环路连接点、镇长活动点、各街区休息 / 观赏 / 护理位与四边离场点 */
export const TOWN_ACTIVITY_ANCHORS: readonly TownAnchorDef[] = [
  A('t_plaza_n', 1900, 1222, 'up', 'plaza', 'Plaza north path', '广场北侧环道'),
  A('t_plaza_e', 2108, 1430, 'right', 'plaza', 'Plaza east path', '广场东侧环道'),
  A('t_plaza_s', 1900, 1638, 'down', 'plaza', 'Plaza south path', '广场南侧环道'),
  A('t_plaza_w', 1692, 1430, 'left', 'plaza', 'Plaza west path', '广场西侧环道'),
  A('t_mayor', 1778, 1588, 'down', 'activity', 'Mayor’s welcome spot', '镇长问候点', 'fountain'),
  A('t_fountain_view', 1900, 1602, 'up', 'view', 'Fountain view', '观喷泉', 'fountain'),
  A('t_flower_n', 1900, 1300, 'up', 'activity', 'North flowerbed care', '北侧花坛护理位', 'plaza_bed_nw'),
  A('t_flower_s', 1900, 1560, 'down', 'activity', 'South flowerbed care', '南侧花坛护理位', 'plaza_bed_sw'),
  A('t_pocket_flower', 1010, 1094, 'up', 'activity', 'Pocket garden flowers', '口袋花园赏花', 'pocket_bed'),
  A('t_market_rest', 3196, 1122, 'up', 'activity', 'Market courtyard rest', '商业庭院休息点', 'market_bench_w'),
  A('t_bank_rest', 2222, 2406, 'up', 'activity', 'Bank plaza rest', '银行广场休息点', 'bank_bench_w'),
  // 迎宾保留在门侧，正中门槛只给真实出入者使用。
  ...TOWN_BUILDINGS.filter(b => b.id === 'bank').map(b =>
    A('t_bank_welcome', b.door.x - b.door.width / 2 + TOWN_NAV_CELL, b.doorY + 1.5 * TOWN_NAV_CELL, 'down', 'activity', 'Bank welcome spot', '银行迎宾位', b.id)),
  A('t_park_bench', 1250, 2826, 'up', 'activity', 'Park bench rest', '公园休息点', 'park_bench'),
  A('t_duck_view', 1320, 2836, 'down', 'view', 'Duck watching spot', '观鸭点', 'pond'),
  A('t_garden_view', 826, 2448, 'up', 'activity', 'Garden flower care', '花园门前护理点', 'garden_bed_e'),
  ...TOWN_BUILDINGS.filter(b => b.id === 'boutique').flatMap(b => [
    A('t_fashion_view', b.door.x + 38, b.doorY + 71, 'up', 'view', 'Fashion window', '橱窗观赏点', b.id),
    A('t_textile_view', b.door.x - 38, b.doorY + 71, 'up', 'view', 'Fabric display', '布样观赏点', b.id),
  ]),
  // 43 号 §14.2：东边只到 x=6300、南边只到 y=4500，只有 center_n 与 middle_w 真正抵边，
  // 访客只从这两个入口进出。东 / 南离场点（t_home_e / t_home_s）已随 17 位居民迁到各自的住宅门删除。
  A('t_sketch_view', 1854, 1638, 'up', 'view', 'Sketching spot', '喷泉速写点', 'fountain'),
  A('t_clock_view', 1946, 1638, 'up', 'view', 'Clock watching spot', '校表点', 'fountain'),
  A('t_plaza_guide', 1692, 1470, 'right', 'view', 'Directions', '问路点', 'fountain'),
  A('t_plaza_kite', 2106, 1470, 'left', 'view', 'Wind watching spot', '观风点', 'fountain'),
  A('t_market_watch', 3158, 1122, 'up', 'view', 'Bus watching spot', '市集观车点', 'market_bench_w'),
  A('t_picnic_shop', 3234, 1122, 'up', 'view', 'Market rest', '市集小憩', 'market_bench_w'),
  A('t_picnic', 1212, 2826, 'down', 'view', 'Picnic spot', '野餐点', 'park_bench'),
  A('t_patchwork', 1288, 2826, 'down', 'view', 'Park rest', '拼布休息点', 'park_bench'),
  A('t_kite_view', 5450, EAST_RING.south - 117, 'up', 'view', 'Kite watching spot', '风筝观景点'),
  A('t_home_n', 1782, 30, 'up', 'exit', 'North town exit', '北侧离场点'),
  A('t_home_w', 32, 1332, 'left', 'exit', 'West town exit', '西侧离场点'),
];

/** 小镇全部活动锚点（广场 / 活动 / 门前 / 座位 / 离场 / 公交站等候与排队位） */
export function townAnchors(): readonly TownAnchorDef[] {
  return [...TOWN_ACTIVITY_ANCHORS, ...busWaitAnchors(), ...busQueueAnchors(), ...townDoorAnchors(), ...homeDoorAnchors(), ...sharedDoorWaitAnchors(), ...benchSeatAnchors()];
}

/** 公园真实动物（只呈现真实外观、动作与自然叫声，绝不说话） */
export interface TownParkAnimalDef {
  readonly id: string;
  readonly species: 'duck' | 'rabbit' | 'cat';
  readonly en: string;
  readonly zh: string;
  readonly x: number;
  readonly y: number;
  /** 物种活动区域（小范围自然活动，不借人类道路） */
  readonly roam: { x: number; y: number; w: number; h: number };
}

export const TOWN_PARK_ANIMALS: readonly TownParkAnimalDef[] = [
  { id: 'park_duck', species: 'duck', en: 'Pond Duck', zh: '池塘小鸭', x: 1320, y: 2950, roam: { x: 1220, y: 2900, w: 200, h: 96 } },
  { id: 'park_rabbit', species: 'rabbit', en: 'Meadow Bunny', zh: '草坪小兔', x: 800, y: 1810, roam: { x: 620, y: 1700, w: 380, h: 260 } },
  { id: 'park_cat', species: 'cat', en: 'Sunny Cat', zh: '口袋花园小猫', x: 1250, y: 1050, roam: { x: 1220, y: 1030, w: 160, h: 120 } },
];

export type TownShelterKind = 'animal_shelter' | 'bus_shelter' | 'building_eave' | 'tree';

export interface TownShelterAnchor {
  readonly id: string;
  readonly kind: TownShelterKind;
  /** 是否有实体顶棚（大雨 / 大雪只选有顶棚的，不把树下当避雷避雨点） */
  readonly roofed: boolean;
  readonly capacity: number;
  /** 门前 / 檐边走近点 */
  readonly entry: { readonly x: number; readonly y: number };
  /** 避雨时的站位（每个容量一个，互相错开不重叠） */
  readonly spots: ReadonlyArray<{ readonly x: number; readonly y: number }>;
}

/**
 * 50 号 §6.2：小镇全部合法避雨点（由 4 处动物小屋 + 8 处候车亭屋檐 + 建筑雨檐 + 树冠派生）：
 * - 动物小屋（容量 2，优先）：门前走进去，屋里左右两个干爽落点；
 * - 公交候车亭（容量 1，不挡候车与上车）：避在雨棚外侧端角；
 * - 建筑屋檐（容量 2，不挡正门通行道）：贴着建筑一侧墙檐；
 * - 树下（容量 1，无实体顶棚）：仅小 / 中雨兜底，大雨 / 大雪排除。
 */
export function townAnimalShelters(table: TownPropTable = townProps()): readonly TownShelterAnchor[] {
  const out: TownShelterAnchor[] = [];
  for (const s of table.shelters) {
    out.push({
      id: s.id,
      kind: 'animal_shelter',
      roofed: true,
      capacity: 2,
      entry: { x: s.x, y: s.y + 14 },
      spots: [
        { x: s.x - 24, y: s.y - 6 },
        { x: s.x + 24, y: s.y - 6 },
      ],
    });
  }
  for (const bs of table.byKind('town.bus_shelter')) {
    // 避在雨棚西侧立柱内缘，不挡候车椅和北侧上车区
    const pt = { x: bs.x - 42, y: bs.y - 8 };
    out.push({ id: `eave_${bs.id}`, kind: 'bus_shelter', roofed: true, capacity: 1, entry: { x: pt.x, y: pt.y + 14 }, spots: [pt] });
  }
  for (const b of TOWN_BUILDINGS) {
    if (b.comingSoon) continue;
    const base = buildingBaseY(b);
    // 挑离主门更远的那一侧屋檐，绝不占正门 64 宽净空走廊
    const leftX = b.x + 28;
    const rightX = b.x + b.width - 28;
    const x = Math.abs(leftX - b.door.x) >= Math.abs(rightX - b.door.x) ? leftX : rightX;
    if (Math.abs(x - b.door.x) < 56) continue;
    out.push({
      id: `eave_bld_${b.id}`,
      kind: 'building_eave',
      roofed: true,
      capacity: 2,
      entry: { x, y: base + 22 },
      spots: [
        { x: x - 12, y: base + 12 },
        { x: x + 12, y: base + 12 },
      ],
    });
  }
  for (const t of table.all.filter(isTownTree)) {
    const pt = { x: t.x + 18, y: t.y + 8 };
    out.push({ id: `tree_${t.id}`, kind: 'tree', roofed: false, capacity: 1, entry: { x: pt.x, y: pt.y + 12 }, spots: [pt] });
  }
  return out;
}


export type { SolidRect } from './townLayout';
