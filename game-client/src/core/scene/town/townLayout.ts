/**
 * 梦幻小镇 V3 空间数据（41 号 §4 / §10，43 号 §4 扩建）：道路、路口、过街、建筑与地块的唯一原始定义。
 *
 * 这里的坐标是全镇渲染、碰撞、行人策略、NPC 路线、门户与地图预览的共同来源：
 * - 车行道 / 人行道 / 广场 / 门前步道全部由「中心线 + 横断面」派生（见 townRoadNetwork.ts）；
 * - 26 栋临街建筑的立面、门、退界与门户落点在同一份数据里（原 15 栋 + 43 号新增 10 栋住宅 + 48 号公交公司）；
 * - 世界 6600×5000（43 号 §4.1）：原点不动，原 4200×3500 的坐标原样保留，向东、向南各扩出一片住宅带；
 *   四条车路从地图边缘进出，外圈四角是真实的 90° 弯道，中央是车行环路包围的步行广场；
 *   东侧新增闭合环路 east_outer，南住宅街西端是回车圆面 south_turn。
 */
import type { SceneZoneDef } from '../contracts';
import type { ShopId } from '../../../../../shared/clock/worldSchedule';

export const TOWN_WORLD_W = 6600;
export const TOWN_WORLD_H = 5000;
/** 扩建前的世界尺寸：原四区与原 15 栋仍占这一块，按比例存放的旧内容继续按它换算 */
export const TOWN_LEGACY_WORLD = { w: 4200, h: 3500 } as const;
/** 与秘密小屋 ROOM_H=360 完全一致的世界垂直视野，保证人物 / 门高像素尺度一致 */
export const TOWN_CAMERA_VIEW_H = 360;

/** 街区（也是分区导航与门户返回的落点）：原四区 + 43 号 §4.4 的四个新区 */
export type TownDistrictId = 'home_lane' | 'market_square' | 'garden_park' | 'civic_plaza' | 'east_home_n' | 'east_home_mid' | 'south_home' | 'east_future';

/** 四个原街区的分界：中央大道 x 与中街 y（也是中央广场的圆心） */
export const TOWN_CENTER = { x: 1900, y: 1430 } as const;
/** 原世界的东缘 / 南缘：原四区止于这里，再往东、往南是 43 号新增的住宅带 */
export const TOWN_LEGACY_EDGE = { x: TOWN_LEGACY_WORLD.w, y: TOWN_LEGACY_WORLD.h } as const;
/** 东环路中心线所在的位置（西侧 x、东侧 x、北街 y、南街 y）与南住宅街、南连接路 */
export const EAST_RING = { west: 4600, east: 6300, north: 620, south: 4500 } as const;
export const EAST_SOUTH_Y = 2570;
export const SOUTH_RESIDENTIAL_Y = 4150;
/** 南住宅街西端回车圆面：车行面半径 160（外缘 160 + 路缘 5 + 人行 52 + 设施带 20 = 237） */
export const SOUTH_TURN = { x: 400, y: SOUTH_RESIDENTIAL_Y, radius: 160 } as const;

/**
 * 八个分区（43 号 §4.4）：原四区保持在 [0,4200]×[0,3500]，新区各占扩建出来的那一块。
 * 每个角的按钮只指向一个目的地：原四区之间的邻接不删，东 / 南邻居填进原来空着的角；
 * 新区都配了回到原区的方向。分区边缘只移动镜头，不传送、不切图。
 */
export const TOWN_ZONES: readonly SceneZoneDef[] = [
  {
    id: 'home_lane', en: 'Home & Magic Lane', zh: '小屋与魔法街', icon: '🏠',
    minX: 0, maxX: TOWN_CENTER.x, centerX: 950, minY: 0, maxY: TOWN_CENTER.y, centerY: 715,
    focusAnchor: { x: 1070, y: 310 },
    speechId: 'town-districts-tw-zone-home',
    neighbors: { upRight: 'market_square', downLeft: 'garden_park', downRight: 'civic_plaza' },
  },
  {
    id: 'market_square', en: 'Market & Bakery', zh: '超市与甜品街', icon: '🛒',
    minX: TOWN_CENTER.x, maxX: TOWN_LEGACY_EDGE.x, centerX: 3050, minY: 0, maxY: TOWN_CENTER.y, centerY: 715,
    focusAnchor: { x: 2453, y: 305 },
    speechId: 'town-districts-tw-zone-market',
    neighbors: { upLeft: 'home_lane', downRight: 'civic_plaza', downLeft: 'garden_park', upRight: 'east_home_n' },
  },
  {
    id: 'garden_park', en: 'Garden & Park', zh: '花园与公园', icon: '🌻',
    minX: 0, maxX: TOWN_CENTER.x, centerX: 950, minY: TOWN_CENTER.y, maxY: TOWN_LEGACY_EDGE.y, centerY: 2465,
    focusAnchor: { x: 760, y: 2253 },
    speechId: 'town-districts-tw-zone-garden',
    neighbors: { upLeft: 'home_lane', upRight: 'market_square', downRight: 'civic_plaza', downLeft: 'south_home' },
  },
  {
    id: 'civic_plaza', en: 'Starlight Bank Plaza', zh: '银行与公共街区', icon: '🏦',
    minX: TOWN_CENTER.x, maxX: TOWN_LEGACY_EDGE.x, centerX: 3050, minY: TOWN_CENTER.y, maxY: TOWN_LEGACY_EDGE.y, centerY: 2465,
    focusAnchor: { x: 2353, y: 2263 },
    speechId: 'town-districts-tw-zone-plaza',
    neighbors: { upRight: 'market_square', upLeft: 'home_lane', downLeft: 'garden_park', downRight: 'east_home_mid' },
  },
  // ── 43 号新增四区 ──
  {
    id: 'east_home_n', en: 'North East Homes', zh: '东区北排住宅', icon: '🏘️',
    minX: TOWN_LEGACY_EDGE.x, maxX: TOWN_WORLD_W, centerX: 5400, minY: 0, maxY: TOWN_CENTER.y, centerY: 715,
    focusAnchor: { x: 5353, y: 431 },
    speechId: 'town-districts-tw-zone-east-home-n',
    neighbors: { upLeft: 'market_square', downLeft: 'civic_plaza', downRight: 'east_home_mid' },
  },
  {
    id: 'east_home_mid', en: 'East Homes', zh: '东区公寓住宅', icon: '🏢',
    minX: TOWN_LEGACY_EDGE.x, maxX: TOWN_WORLD_W, centerX: 5400, minY: TOWN_CENTER.y, maxY: TOWN_LEGACY_EDGE.y, centerY: 2465,
    focusAnchor: { x: 5532, y: 2379 },
    speechId: 'town-districts-tw-zone-east-home-mid',
    neighbors: { upLeft: 'market_square', upRight: 'east_home_n', downLeft: 'civic_plaza', downRight: 'east_future' },
  },
  {
    id: 'south_home', en: 'South Homes', zh: '南区住宅', icon: '🏡',
    minX: 0, maxX: TOWN_LEGACY_EDGE.x, centerX: 2100, minY: TOWN_LEGACY_EDGE.y, maxY: TOWN_WORLD_H, centerY: 4250,
    focusAnchor: { x: 1143, y: 3961 },
    speechId: 'town-districts-tw-zone-south-home',
    neighbors: { upLeft: 'garden_park', upRight: 'civic_plaza', downRight: 'east_future' },
  },
  {
    id: 'east_future', en: 'East Reserve', zh: '东区预留地', icon: '🌱',
    minX: TOWN_LEGACY_EDGE.x, maxX: TOWN_WORLD_W, centerX: 5400, minY: TOWN_LEGACY_EDGE.y, maxY: TOWN_WORLD_H, centerY: 4250,
    focusAnchor: { x: 5450, y: 4150 },
    speechId: 'town-districts-tw-zone-east-future',
    neighbors: { upLeft: 'south_home', upRight: 'east_home_mid' },
  },
];

// ───────────────────── 道路网络 ─────────────────────

export type RoadKind = 'main' | 'residential';

/** 横断面（41 号 §10.2）：主街车行净宽 172（双向各 86），人行净宽 52，路缘 5，设施带 20 */
export const ROAD_CROSS_SECTION = {
  main: { vehicleHalf: 86, curb: 5, sidewalk: 52, verge: 20 },
  residential: { vehicleHalf: 76, curb: 5, sidewalk: 46, verge: 16 },
} as const;

/** 主街从中心线到人行道外缘的距离 */
export const MAIN_ROAD_OUTER = ROAD_CROSS_SECTION.main.vehicleHalf + ROAD_CROSS_SECTION.main.curb + ROAD_CROSS_SECTION.main.sidewalk;
/** 小镇导航格尺寸：20 世界单位（人行道净宽 46–52，需要 2 格以上才能稳定通行） */
export const TOWN_NAV_CELL = 20;

export interface RoadChainDef {
  readonly id: string;
  readonly kind: RoadKind;
  readonly points: readonly { x: number; y: number }[];
  /** 顶点索引 → 中心线圆角半径 */
  readonly radii?: Readonly<Record<number, number>>;
  readonly closed?: boolean;
  readonly circle?: { readonly x: number; readonly y: number; readonly radius: number };
  /**
   * 终点回车区（43 号 §4.4 south_turn）：链的最后一个点是回车圆面的圆心，radius 是车行圆面的半径。
   * 中心线在终点卷成一个圆（半径 = radius − 车行半宽），于是车行圆面、路缘环与人行环
   * 仍由同一套「中心线 + 横断面」盖章和描边得到，不是另画的一张贴图。
   */
  readonly terminal?: { readonly radius: number };
}

/** 中央广场车行环路半径 */
export const PLAZA_RING_RADIUS = 420;
/** 步行广场（铺装）半径 = 环路内缘 */
export const PLAZA_RADIUS = PLAZA_RING_RADIUS - ROAD_CROSS_SECTION.main.vehicleHalf - ROAD_CROSS_SECTION.main.curb;
/**
 * 中央广场的同心分层（半径）：喷泉台 0–92、内花园 92–186、环形步道 186–262、
 * 外侧绿化带 262–329（长椅、路灯、指示牌、绿荫树放在这里，四条斜向连接道通向环路斑马线）。
 */
export const PLAZA_LAYERS = { apron: 92, walkInner: 186, walkOuter: 262, spokeHalf: 28, connectorHalf: 30 } as const;

/** 弯道中心线半径：按 58×140 的车辆包络在内外两车道扫掠校验后取 240（160 时内侧车道会压到内路缘） */
const CORNER_RADIUS = 240;

/**
 * 车行道路：外圈（北街 / 西街 / 东街 / 底街，含四个 90° 弯道）、南街、中央大道南北两段、中街东西两段、中央环路；
 * 43 号新增：东侧闭合环路 east_outer、公寓前街 east_south、南连接路 south_link、南住宅街 south_residential 与回车区 south_turn。
 * 原有道路的中心线坐标一个都没动。
 */
export const TOWN_ROADS: readonly RoadChainDef[] = [
  {
    id: 'outer', kind: 'main', closed: true,
    points: [{ x: 300, y: 620 }, { x: 3900, y: 620 }, { x: 3900, y: 3250 }, { x: 300, y: 3250 }],
    radii: { 0: CORNER_RADIUS, 1: CORNER_RADIUS, 2: CORNER_RADIUS, 3: CORNER_RADIUS },
  },
  { id: 'center_n', kind: 'main', points: [{ x: 1900, y: 0 }, { x: 1900, y: TOWN_CENTER.y - PLAZA_RING_RADIUS }] },
  // 中央大道南段止于底街的十字路口；再往南由 south_link 接到南住宅街
  { id: 'center_s', kind: 'main', points: [{ x: 1900, y: TOWN_CENTER.y + PLAZA_RING_RADIUS }, { x: 1900, y: 3250 }] },
  { id: 'south', kind: 'main', points: [{ x: 300, y: 2570 }, { x: 3900, y: 2570 }] },
  { id: 'middle_w', kind: 'main', points: [{ x: 0, y: TOWN_CENTER.y }, { x: TOWN_CENTER.x - PLAZA_RING_RADIUS, y: TOWN_CENTER.y }] },
  // 中街东段穿过原外圈东街和 x∈[3900,4600] 的绿化带，一直接到东环路的东侧（43 号 §14.2）
  { id: 'middle_e', kind: 'main', points: [{ x: TOWN_CENTER.x + PLAZA_RING_RADIUS, y: TOWN_CENTER.y }, { x: EAST_RING.east, y: TOWN_CENTER.y }] },
  { id: 'ring', kind: 'main', circle: { x: TOWN_CENTER.x, y: TOWN_CENTER.y, radius: PLAZA_RING_RADIUS }, points: [] },
  // ── 43 号新增路网 ──
  {
    id: 'east_outer', kind: 'main', closed: true,
    points: [{ x: EAST_RING.west, y: EAST_RING.north }, { x: EAST_RING.east, y: EAST_RING.north }, { x: EAST_RING.east, y: EAST_RING.south }, { x: EAST_RING.west, y: EAST_RING.south }],
    radii: { 0: CORNER_RADIUS, 1: CORNER_RADIUS, 2: CORNER_RADIUS, 3: CORNER_RADIUS },
  },
  { id: 'east_south', kind: 'main', points: [{ x: EAST_RING.west, y: EAST_SOUTH_Y }, { x: EAST_RING.east, y: EAST_SOUTH_Y }] },
  { id: 'south_link', kind: 'main', points: [{ x: 1900, y: 3250 }, { x: 1900, y: SOUTH_RESIDENTIAL_Y }] },
  { id: 'south_residential', kind: 'main', points: [{ x: SOUTH_TURN.x, y: SOUTH_RESIDENTIAL_Y }, { x: EAST_RING.west, y: SOUTH_RESIDENTIAL_Y }] },
  { id: 'south_turn', kind: 'main', points: [{ x: SOUTH_TURN.x, y: SOUTH_TURN.y }], terminal: { radius: SOUTH_TURN.radius } },
];

export type ArmDir = 'n' | 'e' | 's' | 'w';

export interface JunctionDef {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  /** straight：十字 / 丁字（两条直路）；ring：直路接到中央环路 */
  readonly type: 'cross' | 't' | 'ring';
  /** 从路口向外伸出的各条直路方向（ring 只有一个臂：伸向环路外侧的支路） */
  readonly arms: readonly ArmDir[];
  readonly kind: RoadKind;
}

/**
 * 路口清单：车道线在此让位，内外路缘在这里补圆角。
 * 每个路口的臂必须与道路中心线的真实几何一致（单测按几何反推核对）：
 * 43 号 §4.4 修正原 j_south_west / j_south_east（南街两端没有伸出去的道路，只有三臂），
 * 原 j_bottom_center 因 south_link 接上成为十字，j_middle_east 因中街东延成为真十字。
 */
export const TOWN_JUNCTIONS: readonly JunctionDef[] = [
  { id: 'j_north_center', type: 'cross', x: 1900, y: 620, arms: ['n', 'e', 's', 'w'], kind: 'main' },
  { id: 'j_south_center', type: 'cross', x: 1900, y: 2570, arms: ['n', 'e', 's', 'w'], kind: 'main' },
  // 中街西 / 东两端有短车行面通到地图边缘，属于真实路口臂，四个转角都要补圆角
  { id: 'j_middle_west', type: 'cross', x: 300, y: 1430, arms: ['n', 'e', 's', 'w'], kind: 'main' },
  { id: 'j_middle_east', type: 'cross', x: 3900, y: 1430, arms: ['n', 's', 'w', 'e'], kind: 'main' },
  { id: 'j_south_west', type: 't', x: 300, y: 2570, arms: ['n', 'e', 's'], kind: 'main' },
  { id: 'j_south_east', type: 't', x: 3900, y: 2570, arms: ['n', 's', 'w'], kind: 'main' },
  { id: 'j_bottom_center', type: 'cross', x: 1900, y: 3250, arms: ['n', 'e', 's', 'w'], kind: 'main' },
  // ── 43 号新增路口 ──
  { id: 'j_east_mid_w', type: 'cross', x: EAST_RING.west, y: TOWN_CENTER.y, arms: ['n', 'e', 's', 'w'], kind: 'main' },
  { id: 'j_east_mid_e', type: 't', x: EAST_RING.east, y: TOWN_CENTER.y, arms: ['n', 's', 'w'], kind: 'main' },
  { id: 'j_east_south_w', type: 't', x: EAST_RING.west, y: EAST_SOUTH_Y, arms: ['n', 'e', 's'], kind: 'main' },
  { id: 'j_east_south_e', type: 't', x: EAST_RING.east, y: EAST_SOUTH_Y, arms: ['n', 's', 'w'], kind: 'main' },
  { id: 'j_res_center', type: 't', x: 1900, y: SOUTH_RESIDENTIAL_Y, arms: ['n', 'e', 'w'], kind: 'main' },
  { id: 'j_res_east', type: 't', x: EAST_RING.west, y: SOUTH_RESIDENTIAL_Y, arms: ['n', 's', 'w'], kind: 'main' },
  { id: 'j_ring_north', type: 'ring', x: 1900, y: TOWN_CENTER.y - PLAZA_RING_RADIUS, arms: ['n'], kind: 'main' },
  { id: 'j_ring_south', type: 'ring', x: 1900, y: TOWN_CENTER.y + PLAZA_RING_RADIUS, arms: ['s'], kind: 'main' },
  { id: 'j_ring_west', type: 'ring', x: TOWN_CENTER.x - PLAZA_RING_RADIUS, y: TOWN_CENTER.y, arms: ['w'], kind: 'main' },
  { id: 'j_ring_east', type: 'ring', x: TOWN_CENTER.x + PLAZA_RING_RADIUS, y: TOWN_CENTER.y, arms: ['e'], kind: 'main' },
];

export interface CrosswalkDef {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  /** 行人过街方向 */
  readonly walk: 'ns' | 'ew';
  /** 环路上的径向过街：从圆心出发的角度（度） */
  readonly angle?: number;
}

/** 过街点（斑马线宽 56）：NPC 只在这些位置横穿车行道；cw_east_* / cw_res_* / cw_south_link 是 43 号 §4.4 的新增过街，cw_middle_east 是 A4 之后补的一条 */
export const TOWN_CROSSWALKS: readonly CrosswalkDef[] = [
  { id: 'cw_north_nw', x: 1100, y: 620, walk: 'ns' },
  { id: 'cw_north_ne', x: 3020, y: 620, walk: 'ns' },
  { id: 'cw_middle_w', x: 1120, y: TOWN_CENTER.y, walk: 'ns' },
  { id: 'cw_middle_e', x: 2680, y: TOWN_CENTER.y, walk: 'ns' },
  // 43 号 A4 之后的补充（用户 2026-12-10 认可）：旧东街（x=3900）与中街东延的路口原本没有过街，
  // 东区住宅回原四区只能绕南住宅街；这条东西向过街在路口北侧，接中街东延北侧人行道
  { id: 'cw_middle_east', x: 3900, y: 1316, walk: 'ew' },
  { id: 'cw_south_sw', x: 700, y: 2570, walk: 'ns' },
  { id: 'cw_south_se', x: 3100, y: 2570, walk: 'ns' },
  { id: 'cw_bottom', x: 2450, y: 3250, walk: 'ns' },
  { id: 'cw_avenue_n', x: 1900, y: 800, walk: 'ew' },
  { id: 'cw_avenue_s', x: 1900, y: 2065, walk: 'ew' },
  { id: 'cw_ring_ne', x: TOWN_CENTER.x, y: TOWN_CENTER.y, walk: 'ns', angle: -45 },
  { id: 'cw_ring_nw', x: TOWN_CENTER.x, y: TOWN_CENTER.y, walk: 'ns', angle: -135 },
  { id: 'cw_ring_sw', x: TOWN_CENTER.x, y: TOWN_CENTER.y, walk: 'ns', angle: 135 },
  { id: 'cw_ring_se', x: TOWN_CENTER.x, y: TOWN_CENTER.y, walk: 'ns', angle: 45 },
  { id: 'cw_east_n', x: 5500, y: EAST_RING.north, walk: 'ns' },
  { id: 'cw_east_middle', x: 5500, y: TOWN_CENTER.y, walk: 'ns' },
  { id: 'cw_east_south', x: 5500, y: EAST_SOUTH_Y, walk: 'ns' },
  { id: 'cw_res_s1', x: 800, y: SOUTH_RESIDENTIAL_Y, walk: 'ns' },
  { id: 'cw_res_s2', x: 2500, y: SOUTH_RESIDENTIAL_Y, walk: 'ns' },
  { id: 'cw_east_w1', x: EAST_RING.west, y: 1000, walk: 'ew' },
  { id: 'cw_east_w2', x: EAST_RING.west, y: 2000, walk: 'ew' },
  { id: 'cw_east_w3', x: EAST_RING.west, y: 3600, walk: 'ew' },
  { id: 'cw_east_e1', x: EAST_RING.east, y: 2000, walk: 'ew' },
  { id: 'cw_south_link', x: 1900, y: 3750, walk: 'ew' },
];

/** 步行专用道路（公园小径、荷花池观景道、口袋花园花径）：只供行人和宠物，不画车道线 */
export interface PedestrianPathDef {
  readonly id: string;
  readonly width: number;
  readonly points: readonly { x: number; y: number }[];
  readonly radii?: Readonly<Record<number, number>>;
}

export const TOWN_PEDESTRIAN_PATHS: readonly PedestrianPathDef[] = [
  { id: 't_pocket_path', width: 64, points: [{ x: 1180, y: 1292 }, { x: 1180, y: 980 }, { x: 1330, y: 980 }], radii: { 1: 40 } },
  { id: 't_pocket_flower_path', width: 64, points: [{ x: 1180, y: 1110 }, { x: 1010, y: 1110 }] },
  { id: 't_market_path', width: 64, points: [{ x: 3300, y: 1292 }, { x: 3300, y: 1000 }] },
  { id: 't_market_path_w', width: 64, points: [{ x: 3300, y: 1120 }, { x: 3170, y: 1120 }] },
  { id: 't_market_path_e', width: 64, points: [{ x: 3268, y: 1000 }, { x: 3540, y: 1000 }] },
  { id: 't_park_path', width: 66, points: [{ x: 1180, y: 1593 }, { x: 1180, y: 1760 }, { x: 1000, y: 1900 }], radii: { 1: 60 } },
  { id: 't_pond_path', width: 60, points: [{ x: 1040, y: 3107 }, { x: 1040, y: 2960 }, { x: 1150, y: 2840 }, { x: 1480, y: 2840 }, { x: 1560, y: 3107 }], radii: { 1: 70, 2: 90, 3: 70 } },
];

// ───────────────────── 建筑 ─────────────────────

export type FacadeTheme =
  | 'cottage' | 'theatre' | 'barber' | 'schoolhouse' | 'market' | 'bakery' | 'boutique'
  | 'giftshop' | 'greenhouse' | 'gate' | 'hall' | 'bank' | 'library' | 'jewel' | 'trail'
  // 43 号 §4.3 住宅：独栋 / 双户 / 公寓，复用 cottage 的墙体、门窗、屋顶部件，只换配色与装饰
  | 'house' | 'duplex' | 'apartment'
  // 48 号 §3.1 公交公司：天蓝 / 奶油 / 黄色门窗的公共建筑，公交图形招牌 + 售票橱窗
  | 'transit';

export interface DoorSpec {
  /** 门中心 x */
  readonly x: number;
  /** 门净宽 */
  readonly width: number;
  /** 门净高（从地面 / 门槛起算） */
  readonly height: number;
  readonly double?: boolean;
  readonly glass?: boolean;
}

/** 外门的用途：main 门店正门、exit 出口门、residence 住宅门（没有室内地图，进屋是逻辑位置） */
export type TownDoorKind = 'main' | 'exit' | 'residence';

export interface TownDoorDef {
  /** 门前站位锚点 ID（worldAnchors 的 town 锚点用同一个 ID） */
  readonly id: string;
  readonly kind: TownDoorKind;
  readonly spec: DoorSpec;
  /** 住宅门对应的住户单元；公寓公共门由整楼共用，不写 */
  readonly unitId?: string;
}

/**
 * 住宅一户在立面上的外观（43 号 §4.3 主题列）：只放配色与装饰开关，画法在 renderers/townFacades.ts。
 * 这里是纯数据，住宅没有可进入的地图，屋内不渲染。
 */
export interface HouseLook {
  readonly windowMotif?: WindowMotif;
  readonly wall: string;
  /** 墙基石带 */
  readonly trim: string;
  /** 侧面进深墙（比正面略暗） */
  readonly side: string;
  readonly roof: string;
  readonly ridge: string;
  readonly door: string;
  readonly frame: string;
  /** 百叶窗颜色 */
  readonly shutters?: string;
  /** 窗下花箱的花色 */
  readonly box?: string;
  /** 圆拱窗 */
  readonly arch?: boolean;
  /** 窗台花盆 */
  readonly pots?: boolean;
  /** 蔬果花箱（番茄 / 胡萝卜，不是鲜花） */
  readonly veg?: boolean;
  /** 沿墙玫瑰花丛 */
  readonly roses?: boolean;
  /** 门边花架 */
  readonly trellis?: boolean;
  /** 厨房窗（窗帘 + 吊灯） */
  readonly kitchen?: boolean;
  readonly chimney?: boolean;
  /** 门前廊下的木长椅（装饰，不是可坐的长椅） */
  readonly porchBench?: boolean;
}

export type WindowMotif =
  | 'clock' | 'origami' | 'dots' | 'crate' | 'cup' | 'leaf' | 'swatches'
  | 'patchwork' | 'feather' | 'ticket' | 'plaid' | 'pennants' | 'picnic' | 'gear';

/** 住宅单元：实名居民 + 逻辑室内位置 + 外观。住户关系保持原名录，双户同楼不暗示家庭关系 */
export interface HomeUnitDef {
  readonly npcId: string;
  /** 住宅单元 ID：home_<npcId>。它是「在家」的逻辑位置，不是地图 ID */
  readonly unitId: string;
  /** 公寓单元号（101–503）：同一扇门里各户出门错峰按它排序；独栋 / 双户没有 */
  readonly unitNo?: string;
  readonly residentEn: string;
  readonly residentZh: string;
  /** 该户进出的外门（TownDoorDef.id） */
  readonly doorId: string;
  readonly look: HouseLook;
}

export interface TownBuildingDef {
  readonly id: string;
  readonly district: TownDistrictId;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  /** 立面左上角与可见体量（外框 = 墙体 + 屋顶） */
  readonly x: number;
  /** 立面顶边 */
  readonly top: number;
  readonly width: number;
  readonly height: number;
  /** 墙体高度（其余为屋顶） */
  readonly wallHeight: number;
  /** 侧面进深（可见侧墙，画在包围盒右侧） */
  readonly depth: number;
  /** 全部外门（43 号 §11.4 多门配置）；下面的 door / exitDoor 是它的兼容投影 */
  readonly doors: readonly TownDoorDef[];
  readonly door: DoorSpec;
  /** 主入口门前 x（与 door.x 相同，便于按门定位） */
  readonly doorX: number;
  readonly exitDoorX?: number;
  readonly exitDoorY?: number;
  /** 主入口门前合法行走坐标（退界铺装上，离墙基 26） */
  readonly doorY: number;
  readonly exitDoor?: DoorSpec;
  readonly theme: FacadeTheme;
  readonly signEn: string;
  readonly signZh: string;
  readonly comingSoon?: boolean;
  /** 有营业时间的店铺：门外营业牌与招牌灯跟随营业表 */
  readonly shop?: ShopId;
  /**
   * 住宅（43 号 §4.3）：各户单元与外观，独栋 1 项、双户 2 项、公寓 6 项；非住宅建筑为空。
   * 住宅不是门店：没有室内地图，点击立面只显示住户，不提供进入。
   */
  readonly homes?: readonly HomeUnitDef[];
}

/** 四排原建筑的墙基线（立面底边 y） */
export const TOWN_LOT_BASE = { north: 405, middle: 1215, south: 2353, bottom: 3033 } as const;
/** 43 号新增住宅的墙基线：东区北排 / 东区中排与原北排、中排同一条线，南住宅街在 3935 */
export const TOWN_HOME_LOT_BASE = { north: 405, middle: 1215, southHomes: 3935 } as const;

/** 原 15 栋的门：主门 + 出口门，落成统一的多门配置（兼容投影 door / exitDoor 仍由 building() 给出） */
function doorDefs(id: string, door: DoorSpec, exitDoor?: DoorSpec): TownDoorDef[] {
  const out: TownDoorDef[] = [{ id: `door_${id}`, kind: 'main', spec: door }];
  if (exitDoor) out.push({ id: `door_${id}_exit`, kind: 'exit', spec: exitDoor });
  return out;
}

function building(
  id: string, district: TownDistrictId, en: string, zh: string, icon: string, theme: FacadeTheme, signEn: string, signZh: string,
  x: number, baseY: number, width: number, height: number, wallHeight: number, depth: number,
  /** 主入口中心 x；传 null 表示开在正面墙的正中 */
  doorX: number | null, door: Partial<DoorSpec> = {}, extra: Partial<Pick<TownBuildingDef, 'exitDoor' | 'comingSoon' | 'shop'>> = {},
): TownBuildingDef {
  const mainDoorX = doorX ?? x + (width - depth) / 2;
  const doorSpec: DoorSpec = { x: mainDoorX, width: 72, height: 138, ...door };
  const exitDoor = extra.exitDoor;
  return {
    id, district, en, zh, icon, theme, signEn, signZh,
    x, top: baseY - height, width, height, wallHeight, depth,
    doors: doorDefs(id, doorSpec, exitDoor),
    door: doorSpec,
    doorY: baseY + 26,
    ...extra,
    doorX: mainDoorX,
    exitDoorX: exitDoor?.x,
    exitDoorY: exitDoor ? baseY + 26 : undefined,
  };
}

/** 住宅外门规格（43 号 §4.3）：独栋 / 双户正门 72×138，公寓公共入口双门 140×150 */
const HOME_DOOR = { width: 72, height: 138 } as const;
const APARTMENT_DOOR = { width: 140, height: 150, double: true, glass: true } as const;

/** 公寓共用两层暖砖、浅蓝屋顶与檐口，各户在自己的窗内布置 */
const apartmentLook = (windowMotif: WindowMotif): HouseLook => ({
  windowMotif, wall: '#F5D0B0', trim: '#BFDBFE', side: '#E9BF9C', roof: '#93C5FD',
  ridge: '#DBEAFE', door: '#3B82F6', frame: '#FFFFFF',
});

/** 43 号 §4.3 新增住宅：几何、单元与外门都在这一处；门牌 / 信箱 / 花箱由 townProps 从同一份数据派生 */
function residence(
  id: string, district: TownDistrictId, en: string, zh: string, icon: string, theme: FacadeTheme, signEn: string, signZh: string,
  x: number, baseY: number, width: number, height: number, wallHeight: number, depth: number,
  homes: readonly HomeUnitDef[], doors: readonly { id: string; spec: DoorSpec }[],
): TownBuildingDef {
  const oneToOne = homes.length === doors.length;
  const defs: TownDoorDef[] = doors.map((d) => {
    const unit = oneToOne ? homes.find((h) => h.doorId === d.id) : undefined;
    return { id: d.id, kind: 'residence', spec: d.spec, ...(unit ? { unitId: unit.unitId } : {}) };
  });
  return {
    id, district, en, zh, icon, theme, signEn, signZh,
    x, top: baseY - height, width, height, wallHeight, depth,
    doors: defs,
    door: defs[0].spec,
    doorX: defs[0].spec.x,
    doorY: baseY + 26,
    homes,
  };
}

/** 26 栋建筑：原 15 栋临街楼（超市 > 银行 > 住宅的体量由真实立面尺寸成立，§10.1）+ 43 号新增 10 栋住宅 + 48 号公交公司 */
export const TOWN_BUILDINGS: readonly TownBuildingDef[] = [
  // 北排（墙基 405）：西北住宅魔法街 + 东北商业甜品街
  building('home', 'home_lane', 'My Secret House', '我的秘密小屋', '🏠', 'cottage', 'HOME SWEET HOME', '我的小屋', 500, 405, 320, 272, 190, 34, null),
  building('theatre_preview', 'home_lane', 'Starry Theatre', '星光剧院预告', '🎭', 'theatre', 'COMING SOON', '星光剧院', 880, 405, 350, 284, 192, 34, null, { glass: true }, { comingSoon: true }),
  building('hair_salon', 'home_lane', 'Starlight Beauty Salon', '星光美容院', '💇', 'barber', 'STARLIGHT BEAUTY', '星光美容', 1290, 405, 350, 284, 192, 34, null, { glass: true }),
  building('supermarket', 'market_square', 'Star Supermarket', '星光超市', '🛒', 'market', 'STAR SUPERMARKET', '星光超市', 2093, 405, 720, 340, 236, 64, 2189,
    { double: true, glass: true, width: 150, height: 150 }, { exitDoor: { x: 2648, width: 150, height: 150, double: true, glass: true }, shop: 'supermarket' }),
  building('bakery', 'market_square', 'Magic Bakery', '甜甜圈魔法屋', '🍩', 'bakery', 'MAGIC BAKERY', '甜甜圈魔法屋', 2873, 405, 380, 290, 194, 36, null, { glass: true }),
  building('boutique', 'market_square', 'Starry Fashion House', '星光时尚馆', '👗', 'boutique', 'STARRY FASHION', '星光时尚馆', 3313, 405, 380, 288, 192, 36, null, { glass: true }, { shop: 'boutique' }),
  // 中排（墙基 1215）
  building('english', 'home_lane', 'English Room', '星光英语屋', '🔤', 'schoolhouse', 'ENGLISH ROOM', '星光英语屋', 500, 1215, 340, 280, 190, 34, null),
  building('shop', 'market_square', 'Home & Living', '家居生活馆', '🛍️', 'giftshop', 'HOME & LIVING', '家居生活馆', 2530, 1215, 350, 278, 188, 34, null, { glass: true }),
  // 南排（墙基 2353）
  building('garden', 'garden_park', 'Magic Garden', '魔法花园', '🌻', 'greenhouse', 'MAGIC GARDEN', '魔法花园', 500, 2353, 380, 286, 192, 40, null, { glass: true }),
  // 萌宠乐园是入口牌坊：门洞两侧立柱 + 半圆拱顶（净高 96 + 拱 60），不是普通房门
  building('petpark', 'garden_park', 'Pet Park', '萌宠乐园', '🎈', 'gate', 'PET PARK', '萌宠乐园', 940, 2353, 350, 300, 206, 30, null, { double: true, width: 120, height: 96 }, { comingSoon: true }),
  building('bank', 'civic_plaza', 'Starlight Bank', '星光银行', '🏦', 'bank', 'STARLIGHT BANK', '星光银行', 2093, 2353, 520, 310, 214, 60, null,
    { double: true, glass: true, width: 140, height: 152 }, { shop: 'bank' }),
  building('library', 'civic_plaza', 'Library & Post', '图书馆与邮局', '📮', 'library', 'LIBRARY & POST', '图书馆与邮局', 2673, 2353, 420, 282, 192, 44, null, {}, { comingSoon: true }),
  building('jewel', 'civic_plaza', 'Crown Jewel Shop', '皇冠珠宝与裁缝铺', '💎', 'jewel', 'CROWN JEWELS', '皇冠珠宝', 3153, 2353, 360, 278, 192, 34, null, { glass: true }, { comingSoon: true }),
  // 底排（墙基 3033）
  building('party', 'garden_park', 'Party Hall', '派对厅', '🎉', 'hall', 'PARTY HALL', '派对厅', 500, 3033, 400, 292, 192, 44, null, { double: true, width: 130, height: 150 }, { comingSoon: true }),
  building('adventure', 'civic_plaza', 'Fairytale Trail', '童话探险区', '🗺️', 'trail', 'FAIRYTALE TRAIL', '童话探险区', 2900, 3033, 380, 282, 192, 36, null, {}, { comingSoon: true }),

  // ── 43 号 §4.3 新增 10 栋住宅：19 户、12 扇外门（独栋 72×138 正门，双户各一扇，公寓一扇 140×150 公共入口）──
  // 住户外观只放配色与装饰；屋内不渲染，在家是逻辑位置 home_<npcId>。
  // 东区北排（墙基 405）
  residence('res_claire', 'east_home_n', "Claire's House", '克莱尔的家', '🏡', 'house', 'CLAIRE', '克莱尔家', 4800, TOWN_HOME_LOT_BASE.north, 320, 272, 190, 34,
    [{ npcId: 'claire', unitId: 'home_claire', residentEn: 'Claire', residentZh: '克莱尔', doorId: 'res_claire_door',
      look: { wall: '#FFF7E8', trim: '#EAD9C0', side: '#F0E0C6', roof: '#1E3A8A', ridge: '#3B5BDB', door: '#B45309', frame: '#FFFFFF', box: '#F472B6', chimney: true } }],
    [{ id: 'res_claire_door', spec: { x: 4943, ...HOME_DOOR } }]),
  residence('res_princess', 'east_home_n', "Princess's House", '白雪小公主的家', '🏡', 'house', 'PRINCESS', '小公主家', 5210, TOWN_HOME_LOT_BASE.north, 320, 272, 190, 34,
    [{ npcId: 'princess', unitId: 'home_princess', residentEn: 'Princess', residentZh: '白雪小公主', doorId: 'res_princess_door',
      look: { wall: '#FFF1F6', trim: '#F5CFE0', side: '#F9D7E6', roof: '#F472B6', ridge: '#FBCFE8', door: '#DB2777', frame: '#FFFFFF', arch: true, roses: true } }],
    [{ id: 'res_princess_door', spec: { x: 5353, ...HOME_DOOR } }]),
  residence('res_duplex_n', 'east_home_n', 'North Duplex Homes', '北排双户住宅', '🏘️', 'duplex', 'ANNA · CHLOE', '安娜 · 可可', 5620, TOWN_HOME_LOT_BASE.north, 480, 282, 198, 40,
    [
      { npcId: 'anna', unitId: 'home_anna', residentEn: 'Anna', residentZh: '安娜姐姐', doorId: 'res_anna_door',
        look: { wall: '#F3E8FF', trim: '#DCC7F5', side: '#E5D4F7', roof: '#9333EA', ridge: '#D8B4FE', door: '#7C3AED', frame: '#FFFFFF', shutters: '#A855F7', box: '#FDE047' } },
      { npcId: 'chloe', unitId: 'home_chloe', residentEn: 'Chloe', residentZh: '可可姐姐', doorId: 'res_chloe_door',
        look: { wall: '#FFE4DC', trim: '#F7C6B8', side: '#FAD3C8', roof: '#FB7185', ridge: '#FECDD3', door: '#E11D48', frame: '#FFFFFF', shutters: '#FB7185', box: '#FFFFFF' } },
    ],
    [{ id: 'res_anna_door', spec: { x: 5730, ...HOME_DOOR } }, { id: 'res_chloe_door', spec: { x: 5950, ...HOME_DOOR } }]),
  // 东区中排（墙基 1215）
  residence('res_leo', 'east_home_mid', "Leo's House", '阿阳哥哥的家', '🏡', 'house', 'LEO', '阿阳家', 4800, TOWN_HOME_LOT_BASE.middle, 320, 272, 190, 34,
    [{ npcId: 'leo', unitId: 'home_leo', residentEn: 'Leo', residentZh: '阿阳哥哥', doorId: 'res_leo_door',
      look: { wall: '#F7F3E6', trim: '#D9CFB5', side: '#E8E0C8', roof: '#16A34A', ridge: '#86EFAC', door: '#92400E', frame: '#FFFFFF', veg: true } }],
    [{ id: 'res_leo_door', spec: { x: 4943, ...HOME_DOOR } }]),
  residence('res_ethan', 'east_home_mid', "Ethan's House", '小枫哥哥的家', '🏡', 'house', 'ETHAN', '小枫家', 5210, TOWN_HOME_LOT_BASE.middle, 320, 272, 190, 34,
    [{ npcId: 'ethan', unitId: 'home_ethan', residentEn: 'Ethan', residentZh: '小枫哥哥', doorId: 'res_ethan_door',
      look: { wall: '#FEF3C7', trim: '#EAD9A0', side: '#F5E6B0', roof: '#92400E', ridge: '#D97706', door: '#B45309', frame: '#FFFFFF', kitchen: true } }],
    [{ id: 'res_ethan_door', spec: { x: 5353, ...HOME_DOOR } }]),
  residence('res_lin', 'east_home_mid', "Lin's House", '林阿姨的家', '🏡', 'house', 'LIN', '林阿姨家', 5620, TOWN_HOME_LOT_BASE.middle, 340, 272, 190, 36,
    [{ npcId: 'lin', unitId: 'home_lin', residentEn: 'Lin', residentZh: '林阿姨', doorId: 'res_lin_door',
      look: { wall: '#E0F2FE', trim: '#BFDDF5', side: '#CFE8FB', roof: '#38BDF8', ridge: '#E0F2FE', door: '#0284C7', frame: '#FFFFFF', pots: true } }],
    [{ id: 'res_lin_door', spec: { x: 5772, ...HOME_DOOR } }]),
  // 公寓（墙基 2353）：十四户共用一扇公共入口，不做室内层 / 电梯
  residence('res_apartment', 'east_home_mid', 'Starlight Apartments', '星光公寓', '🏢', 'apartment', 'STARLIGHT APARTMENTS', '星光公寓', 5250, TOWN_LOT_BASE.south, 620, 360, 278, 56,
    [
      { npcId: 'owen', unitId: 'home_owen', unitNo: '101', residentEn: 'Owen', residentZh: '欧文保安', doorId: 'res_apartment_door', look: apartmentLook('clock') },
      { npcId: 'grace', unitId: 'home_grace', unitNo: '102', residentEn: 'Grace', residentZh: '格蕾丝柜员', doorId: 'res_apartment_door', look: apartmentLook('origami') },
      { npcId: 'david', unitId: 'home_david', unitNo: '103', residentEn: 'David', residentZh: '大卫柜员', doorId: 'res_apartment_door', look: apartmentLook('dots') },
      { npcId: 'sam', unitId: 'home_sam', unitNo: '201', residentEn: 'Sam', residentZh: '山姆理货员', doorId: 'res_apartment_door', look: apartmentLook('crate') },
      { npcId: 'mia', unitId: 'home_mia', unitNo: '202', residentEn: 'Mia', residentZh: '米亚餐饮员', doorId: 'res_apartment_door', look: apartmentLook('cup') },
      { npcId: 'lucas', unitId: 'home_lucas', unitNo: '203', residentEn: 'Lucas', residentZh: '乐乐哥哥', doorId: 'res_apartment_door', look: apartmentLook('leaf') },
      { npcId: 'iris', unitId: 'home_iris', unitNo: '301', residentEn: 'Iris', residentZh: '艾莉经理', doorId: 'res_apartment_door', look: apartmentLook('swatches') },
      { npcId: 'zoe', unitId: 'home_zoe', unitNo: '302', residentEn: 'Zoe', residentZh: '佐伊裁缝', doorId: 'res_apartment_door', look: apartmentLook('patchwork') },
      { npcId: 'june', unitId: 'home_june', unitNo: '401', residentEn: 'June', residentZh: '乔安', doorId: 'res_apartment_door', look: apartmentLook('feather') },
      { npcId: 'kai', unitId: 'home_kai', unitNo: '402', residentEn: 'Kai', residentZh: '阿凯', doorId: 'res_apartment_door', look: apartmentLook('ticket') },
      { npcId: 'rue', unitId: 'home_rue', unitNo: '403', residentEn: 'Rue', residentZh: '小芮', doorId: 'res_apartment_door', look: apartmentLook('plaid') },
      { npcId: 'finn', unitId: 'home_finn', unitNo: '501', residentEn: 'Finn', residentZh: '阿飞', doorId: 'res_apartment_door', look: apartmentLook('pennants') },
      { npcId: 'tess', unitId: 'home_tess', unitNo: '502', residentEn: 'Tess', residentZh: '苔丝', doorId: 'res_apartment_door', look: apartmentLook('picnic') },
      { npcId: 'hugo', unitId: 'home_hugo', unitNo: '503', residentEn: 'Hugo', residentZh: '雨果', doorId: 'res_apartment_door', look: apartmentLook('gear') },
    ],
    [{ id: 'res_apartment_door', spec: { x: 5532, ...APARTMENT_DOOR } }]),
  // 南住宅街北侧（墙基 3935）
  residence('res_lily', 'south_home', "Lily's House", '莉莉姐姐的家', '🏡', 'house', 'LILY', '莉莉家', 520, TOWN_HOME_LOT_BASE.southHomes, 320, 272, 190, 34,
    [{ npcId: 'lily', unitId: 'home_lily', residentEn: 'Lily', residentZh: '莉莉姐姐', doorId: 'res_lily_door',
      look: { wall: '#ECFDF5', trim: '#C7EBD6', side: '#D6F3E3', roof: '#22C55E', ridge: '#BBF7D0', door: '#15803D', frame: '#FFFFFF', trellis: true, box: '#F9A8D4' } }],
    [{ id: 'res_lily_door', spec: { x: 663, ...HOME_DOOR } }]),
  residence('res_brown', 'south_home', "Brown's House", '布朗叔叔的家', '🏡', 'house', 'BROWN', '布朗家', 1000, TOWN_HOME_LOT_BASE.southHomes, 320, 272, 190, 34,
    [{ npcId: 'brown', unitId: 'home_brown', residentEn: 'Brown', residentZh: '布朗叔叔', doorId: 'res_brown_door',
      look: { wall: '#F3E3CC', trim: '#D4B48C', side: '#E5CFAE', roof: '#78350F', ridge: '#B45309', door: '#7C2D12', frame: '#FFFFFF', shutters: '#92400E', porchBench: true } }],
    [{ id: 'res_brown_door', spec: { x: 1143, ...HOME_DOOR } }]),
  residence('res_duplex_s', 'south_home', 'South Duplex Homes', '南排双户住宅', '🏘️', 'duplex', 'TIMMY · NORA', '天天 · 诺诺', 2300, TOWN_HOME_LOT_BASE.southHomes, 480, 282, 198, 40,
    [
      { npcId: 'timmy', unitId: 'home_timmy', residentEn: 'Timmy', residentZh: '天天弟弟', doorId: 'res_timmy_door',
        look: { wall: '#DBEAFE', trim: '#B9D4F5', side: '#C9E0FA', roof: '#FACC15', ridge: '#FEF08A', door: '#2563EB', frame: '#FFFFFF', box: '#FDE047' } },
      { npcId: 'nora', unitId: 'home_nora', residentEn: 'Nora', residentZh: '诺诺妹妹', doorId: 'res_nora_door',
        look: { wall: '#FFE9EE', trim: '#F8C9D4', side: '#FBD5DE', roof: '#F9A8D4', ridge: '#FCE7F3', door: '#EC4899', frame: '#FFFFFF', box: '#FFFFFF' } },
    ],
    [{ id: 'res_timmy_door', spec: { x: 2410, ...HOME_DOOR } }, { id: 'res_nora_door', spec: { x: 2630, ...HOME_DOOR } }]),

  // ── 48 号 §3.1 公交公司（南住宅街北侧，墙基 3935；原 25 栋一栋不删、不缩）──
  // 720×340、墙高 236、进深 64：不大于超市（720×340、墙高 236）；主门中心 x=3528、门前站位 (3528, 3961)。
  // 第二扇门是员工 / 服务入口：开在正面墙东端（x=3770，离东端侧墙还有 50），是真实外门（门前步道 + 站位都有），
  // 不是画上去的假门；东侧墙与车库之间只有 30 单位宽，人走不进去，所以不开在侧墙上。
  // shop = 'bus_company'：营业表 07:00–22:00（shared/worldSchedule），门外营业牌与招牌灯跟随营业表。
  building('bus_company', 'south_home', 'Starlight Bus Company', '星光公交公司', '🚌', 'transit', 'STARLIGHT BUS COMPANY', '星光公交公司',
    3200, TOWN_HOME_LOT_BASE.southHomes, 720, 340, 236, 64, 3528,
    { double: true, glass: true, width: 150, height: 150 }, { exitDoor: { x: 3770, width: 72, height: 138 }, shop: 'bus_company' }),
];

/** 墙基线 y（立面底边） */
export function buildingBaseY(b: TownBuildingDef): number {
  return b.top + b.height;
}

export function townBuildingById(id: string): TownBuildingDef | undefined {
  return TOWN_BUILDINGS.find((b) => b.id === id);
}

/** 轴对齐矩形（铺装补丁 / 碰撞盒共用） */
export interface SolidRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** 人行铺装补充：庭院里的座椅 / 护理位与最近步道之间的连接（与门前步道同一层级的铺装） */
export const TOWN_WALK_PATCHES: readonly SolidRect[] = [
  { x: 512, y: 450, w: 72, h: 32 },
  { x: 2093, y: 2358, w: 520, h: 74 },
  { x: 1750, y: 1164, w: 80, h: 36 },
  { x: 1970, y: 1164, w: 80, h: 36 },
];

/** 玩家第一次进入小镇（非门户到达）的落点：中央广场环道上 */
export const TOWN_DEFAULT_SPAWN = { x: 1840, y: 1630 } as const;

/**
 * 预留地块（43 号 §4.4）：只保留土地，不画可进入的建筑、不注册玩法。
 * 位置在东环路内，东环路与南住宅街都不占这些矩形。
 */
export interface ReservedLotDef {
  readonly id: string;
  readonly en: string;
  readonly zh: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export const TOWN_RESERVED_LOTS: readonly ReservedLotDef[] = [
  { id: 'lot_school', en: 'School (reserved)', zh: '学校（预留地）', x: 5050, y: 2850, w: 920, h: 430 },
  { id: 'lot_cinema', en: 'Cinema Block (reserved)', zh: '影院街区（预留地）', x: 5050, y: 3750, w: 920, h: 360 },
];

export type ShelterMotif = 'stars' | 'fruit' | 'fountain' | 'clock' | 'leaves' | 'brick' | 'lattice' | 'wheel';

/**
 * 公交站（43 号 §6 / §14.1 预留，48 号 §3.2 起是实际停靠站）：靠边土地矩形 + 人行道上的行人等待点。
 * 矩形是道路南侧设施带外缘之外的土地（中心线 +163 起），不是车湾：车辆在东行车道路边停靠（不驶入矩形），
 * 站务设施（站牌、线路牌、候车椅、雨棚）落在这块土地与人行道外侧的设施带上，不占车道、不占人行净宽。
 */
export interface BusStopDef {
  readonly shelterMotif: ShelterMotif;
  readonly id: string;
  readonly roadId: string;
  readonly rect: SolidRect;
  /** 行人等候点（人行道中心附近） */
  readonly wait: { readonly x: number; readonly y: number };
}

export const TOWN_BUS_STOPS: readonly BusStopDef[] = [
  { id: 'bus_magic', roadId: 'outer', shelterMotif: 'stars', rect: { x: 700, y: 783, w: 180, h: 48 }, wait: { x: 790, y: 737 } },
  { id: 'bus_market', roadId: 'outer', shelterMotif: 'fruit', rect: { x: 3150, y: 783, w: 180, h: 48 }, wait: { x: 3240, y: 737 } },
  { id: 'bus_plaza', roadId: 'middle_e', shelterMotif: 'fountain', rect: { x: 2800, y: 1593, w: 180, h: 48 }, wait: { x: 2890, y: 1547 } },
  // §14.1：原 x 2800–2980、y 2733–2781 与童话探险区（顶部 y=2751）重叠，西移到银行正门南侧对街
  { id: 'bus_bank', roadId: 'south', shelterMotif: 'clock', rect: { x: 2500, y: 2733, w: 180, h: 48 }, wait: { x: 2590, y: 2687 } },
  // 原 x 1100–1280 与公园长椅（1250,2792）的碰撞盒相交；按 20 单位步长向西找到第一个不相交的位置（移动 80）
  { id: 'bus_park', roadId: 'south', shelterMotif: 'leaves', rect: { x: 1020, y: 2733, w: 180, h: 48 }, wait: { x: 1110, y: 2687 } },
  { id: 'bus_home_e', roadId: 'east_south', shelterMotif: 'brick', rect: { x: 5700, y: 2733, w: 180, h: 48 }, wait: { x: 5790, y: 2687 } },
  { id: 'bus_home_s', roadId: 'south_residential', shelterMotif: 'lattice', rect: { x: 2800, y: 4313, w: 180, h: 48 }, wait: { x: 2890, y: 4267 } },
  // 48 号 §3.2：第 8 站，公交公司门前（与 busContracts.ts 的 BUS_STOP_SEEDS 同一组数）
  { id: 'bus_company', roadId: 'south_residential', shelterMotif: 'wheel', rect: { x: 3470, y: 4313, w: 180, h: 48 }, wait: { x: 3560, y: 4267 } },
];
