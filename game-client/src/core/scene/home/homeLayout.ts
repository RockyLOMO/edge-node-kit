/**
 * 小屋的布局叶子模块（纯常量 / 纯函数）：格子尺寸、五区大宅的列范围、院子 GARDEN 的像素几何、
 * 内置固定设施的格位表 BUILT_IN_HOME_FOOTPRINTS、家具占地尺寸换算。只依赖同为纯函数叶子（零依赖）的 ./autoDoor 取门线公式。
 *
 * 57 号 M3 的依赖方向：core/room.ts（摆放 / 校验 / 画法换算）和 core/scene/homeEntities.ts（实体注册表）都要读这一份，
 * 而 room.ts 为了让 canPlace 读实体摆放占地要 import homeEntities——所以两边共用的底层数据放在这个谁都不依赖的叶子里，
 * room.ts 和 homeEntities.ts 都只依赖它，模块图无环（room.ts 把这里的导出原样再导出，别处的 `from '../core/room'` 不用改）。
 */
import type { FurnitureDef } from '../../types';
import type { GroundBase } from '../worldEntityDefs';
import {
  HOME_GEOMETRY_CELL,
  HOME_MAX_COL,
  HOME_MIN_COL,
  HOME_TOTAL_COLS,
  HOME_WORLD_MAX_X,
  HOME_WORLD_MIN_X,
  HOME_WORLD_W,
} from '../../../../../shared/home/home-geometry';
import { doorLineX } from '../interaction/autoDoor';

export const HOME_TOILET = { x: -512, y: 280 } as const;

/** Feet in world units. Art, approach/seat anchors and registry transforms share these placements. */
export const HOME_PROP_ORIGINS = {
  bath_sink: { x: -480, y: 174 }, bath_towel: { x: -402, y: 148 }, bath_toilet: HOME_TOILET,
  bath_tub: { x: -412, y: 280 }, wardrobe: { x: -318, y: 168 },
  bedroom_nightstand: { x: -334, y: 272 }, bedroom_bed: { x: -232, y: 284 },
  mirror: { x: -152, y: 168 }, bedroom_toybox: { x: -156, y: 292 },
  'front-door': { x: 720, y: 120 }, entryway_mat: { x: 720, y: 146 },
  entryway_shoe_cabinet: { x: 608, y: 122 }, entryway_umbrella_rack: { x: 848, y: 121 },
  entryway_bag_rack: { x: 810, y: 168 }, town_guide_book: { x: 608, y: 262 },
  fridge: { x: 922, y: 174 }, stove: { x: 1082, y: 174 },
  kitchen_chair: { x: 942, y: 280 }, kitchen_chair_right: { x: 1106, y: 280 }, dining: { x: 1024, y: 282 },
  'piggy-bank': { x: 300, y: 220 }, 'star-phone': { x: 346, y: 218 },
} as const;

const base = (width: number, depth: number, shape: GroundBase['shape'] = 'rect', inset = 0): GroundBase =>
  ({ width, depth, shape, inset });

/** Width measured between outer supports. Depth follows the projection of the base only. */
export const HOME_FIXED_BASES = {
  bath_sink: base(48, 24, 'bevel'), bath_tub: base(74, 26, 'bevel', -1.5),
  wardrobe: base(68, 25, 'bevel'), bedroom_nightstand: base(32, 18, 'bevel', -1),
  bedroom_bed: base(78, 76, 'bevel'), mirror: base(32, 12, 'ellipse', 2),
  bedroom_toybox: base(56, 21, 'bevel'), town_guide_book: base(32, 17),
  fridge: base(49, 24, 'bevel'), stove: base(61, 26, 'bevel'),
} as const satisfies Partial<Record<keyof typeof HOME_PROP_ORIGINS, GroundBase>>;

/** Def-local floor profiles. Wall pieces and flat rugs are deliberately non-blocking. */
export const FURNITURE_BASES: Readonly<Record<string, GroundBase>> = {
  bed: base(70, 78, 'bevel'), table: base(58, 33, 'bevel'), lamp: base(26, 12, 'ellipse', 1),
  wardrobe: base(68, 24), sofa: base(110, 31, 'bevel', 2), bookshelf: base(68, 23, 'rect', 2),
  teddy: base(23, 13, 'ellipse', 2), plant: base(26, 15, 'ellipse', 2), vanity: base(68, 23),
  toybox: base(70, 26, 'bevel'), petbed: base(74, 30, 'ellipse', 1), nightlight: base(26, 13, 'ellipse'),
  teaset: base(34, 14, 'ellipse'), flower: base(22, 13, 'ellipse'), musicbox: base(32, 14, 'bevel'),
  mirror: base(30, 12, 'ellipse'), dresser: base(70, 22), cushion: base(36, 18, 'ellipse'),
  counter: base(110, 29), btable: base(58, 32, 'bevel'), menu: base(32, 16),
  displayshelf: base(72, 25), oven: base(70, 25), flower_stand: base(66, 25),
  star_tent: base(76, 54, 'bevel'), pet_tub: base(65, 23, 'bevel'), dessert_case: base(116, 30),
  rainbow_desk: base(63, 21), cloud_chair: base(31, 17, 'bevel', 2), shell_lamp: base(24, 12, 'ellipse', 2),
  bunny_rack: base(28, 13, 'ellipse', 1), vanity_stool: base(30, 16, 'bevel', 2),
  pink_fridge: base(34, 18, 'bevel', 2), toy_phone: base(29, 14, 'bevel', 2),
  toy_kitchen: base(68, 23, 'rect', 3), gift_box: base(32, 19, 'bevel', 2),
  moon_sofa: base(102, 29, 'bevel', 2), paw_bowl: base(31, 13, 'ellipse', 2),
  pet_fountain: base(34, 16, 'ellipse', 2), yarn_basket: base(30, 16, 'ellipse', 2),
  cat_tree: base(68, 23, 'bevel', 3), bunny_slide: base(64, 21, 'bevel', 4),
  tv_console: base(64, 19, 'bevel', 2), floor_lamp: base(24, 11, 'ellipse', 2),
  dog_toy_basket: base(30, 17, 'ellipse', 2), duck_nest: base(62, 22, 'ellipse', 2),
  dog_cushion: base(70, 24, 'ellipse', 2), pet_mirror: base(26, 13, 'ellipse', 2),
  toy_tunnel: base(65, 25, 'bevel', 3), rainbow_register: base(31, 17, 'bevel', 3),
  cup_rack: base(70, 21, 'rect', 4), cookie_jar: base(26, 14, 'ellipse', 3),
  berry_table: base(56, 30, 'bevel', 3), dessert_cart: base(60, 20, 'bevel', 4),
  balloon_stand: base(24, 12, 'ellipse', 2), bouquet_rack: base(65, 21, 'bevel', 6),
};

export const CELL = HOME_GEOMETRY_CELL;
export const COLS = 10;
export const WALL_ROWS = 3;
export const FLOOR_ROWS = 6;
export const ROOM_W = COLS * CELL;
export const ROOM_H = (WALL_ROWS + FLOOR_ROWS) * CELL;

/** 小屋按 HOME_ZONES 划分左闭右开区间（62 号 V3：64 列 = 2560u，单一真相在 shared/home/home-geometry.ts）。 */
export { HOME_MIN_COL, HOME_MAX_COL, HOME_TOTAL_COLS, HOME_WORLD_MIN_X, HOME_WORLD_MAX_X, HOME_WORLD_W };
/** 院子从哪一列开始（也是室内 / 户外的分界：自动门的门线在这一列的左边缘 x=1240） */
export const GARDEN_MIN_COL = 31;
export const GARDEN_MAX_COL = HOME_MAX_COL;
export const INDOOR_MAX_COL = GARDEN_MIN_COL; // 室内到第 30 列为止

export interface Size {
  w: number;
  h: number;
}

/** 地毯是俯视图形，可以四向旋转（宽高互换）；其它家具 0 = 正向，2 = 左右镜像 */
export function normalizeRotation(def: FurnitureDef, rotation: number): number {
  if (def.id === 'sofa') return rotation === 3 ? 3 : rotation === 2 ? 2 : 0;
  if (def.layer === 'rug') return ((Math.round(rotation) % 4) + 4) % 4;
  // 普通家具只有「正面 0 / 镜像 2」两种朝向。存下来的 2 就是镜像，必须原样保留；
  // 否则镜像状态存不进去（2 被当成偶数归零），翻转就永远不生效
  const r = Math.abs(Math.round(rotation));
  return r === 2 || r % 2 === 1 ? 2 : 0;
}

export function sizeOf(def: FurnitureDef, rotation: number): Size {
  return def.layer === 'rug' && rotation % 2 === 1 ? { w: def.h, h: def.w } : { w: def.w, h: def.h };
}

export interface BuiltInFootprint {
  readonly id: string;
  readonly wall?: boolean;
  /** 是否阻挡人物寻路（门槛地垫仅阻止摆家具，不阻挡寻路） */
  readonly blocksNav: boolean;
  readonly minX: number;
  readonly maxX: number; // exclusive
  readonly minY: number;
  readonly maxY: number; // exclusive
  /**
   * 寻路阻挡的格位；缺省同摆放占地。落地碰撞只占摆放占地一部分的设施（长椅只有座面和椅腿是实心）靠它只挡落地的那几行，
   * 摆放占地照旧含画面上的空隙（比如椅背后）。
   */
  readonly nav?: Pick<BuiltInFootprint, 'minX' | 'maxX' | 'minY' | 'maxY'>;
}

/**
 * 5 区域大宅内置固定设施占位与门槛通道（统一供 canPlace 与 NavGrid 消费，§6.2 / B13）：
 * 所有内置设施均位于 [-12..-1] 与 [10..19]，与旧档客厅 [0..9] 零冲突。
 * 57 号 M3：这张表只是布局（哪些格是哪块设施、是不是实心 / 墙面）；实体的真实落地形状和碰撞在 core/scene/homeEntities.ts。
 */
export const BUILT_IN_HOME_FOOTPRINTS: readonly BuiltInFootprint[] = [
  // 卫生间 (-12..-7)
  { id: 'bath_sink', blocksNav: true, minX: -13, maxX: -11, minY: 0, maxY: 2 },
  { id: 'bath_toilet', blocksNav: true, minX: -14, maxX: -12, minY: 3, maxY: 4 },
  { id: 'bath_tub', blocksNav: true, minX: -11, maxX: -9, minY: 3, maxY: 4 },
  // 卧室 (-6..-1)
  { id: 'wardrobe', blocksNav: true, minX: -9, maxX: -7, minY: 0, maxY: 2 },
  { id: 'bedroom_nightstand', blocksNav: true, minX: -9, maxX: -8, minY: 3, maxY: 4 },
  { id: 'bedroom_bed', blocksNav: true, minX: -7, maxX: -5, minY: 2, maxY: 4 },
  { id: 'mirror', blocksNav: true, minX: -4, maxX: -3, minY: 0, maxY: 1 },
  { id: 'bedroom_toybox', blocksNav: true, minX: -4, maxX: -3, minY: 4, maxY: 5 },
  // 玄关门（62 号 V3：玄关 [14,22)=560..880，门居中 x=720，墙占格 [17,19)）
  { id: 'front-door-wall', wall: true, blocksNav: false, minX: 17, maxX: 19, minY: -3, maxY: 0 },
  { id: 'front-door-threshold', blocksNav: false, minX: 17, maxX: 19, minY: 0, maxY: 2 },
  // 居民手册边台（62 号 V3：玄关靠客厅独立边台 x=608,y=262，底脚 y=232..262，仅占第 3 行不挡鞋柜站位 (608,204)）
  { id: 'town_guide_book', blocksNav: true, minX: 14, maxX: 16, minY: 3, maxY: 4 },
  // 厨房 (22..31 = 880..1240，右门走廊 x1160..1240 净空)
  { id: 'fridge', blocksNav: true, minX: 22, maxX: 24, minY: 0, maxY: 2 },
  { id: 'stove', blocksNav: true, minX: 26, maxX: 28, minY: 0, maxY: 2 },
  { id: 'kitchen_chair', blocksNav: true, minX: 23, maxX: 24, minY: 3, maxY: 4 },
  { id: 'kitchen_chair_right', blocksNav: true, minX: 27, maxX: 28, minY: 3, maxY: 4 },
  // 餐桌：这两格只是摆放占地和表面契约的格位；行走碰撞和导航由校准过的 dining_table / kitchen_chair 实体（homeEntities）决定
  { id: 'dining', blocksNav: true, minX: 25, maxX: 27, minY: 3, maxY: 4 },
  // ───────── 院子 (31..49 = 1240..1960)：62 号 V3 整体右移 +7 格 (+280u) ─────────
  // 自动门沿斜门线 (1244,200) 中点、门洞 y 140..260；门下面（y 260..360）的斜墙轨线沿用旧 40 格禁摆（第 31 列第 3..5 行）
  { id: 'garden_door_wall', blocksNav: true, minX: 31, maxX: 32, minY: 3, maxY: 6 },
  // 泳池：px 1400..1640, y 150..245
  { id: 'garden_pool', blocksNav: true, minX: 35, maxX: 41, minY: 1, maxY: 3 },
  // 宠物小屋：px 1760..1888；中间第 45 列是门洞（能走进去），两侧是屋身
  { id: 'garden_pet_house', blocksNav: true, minX: 44, maxX: 45, minY: 0, maxY: 2 },
  { id: 'garden_pet_house', blocksNav: true, minX: 46, maxX: 47, minY: 0, maxY: 2 },
  // 长椅：移到草坪中央两片花坛之间（px 1480..1560, y 240..320），右侧留出 col 39 通路避免被两侧花坛围死；
  // 落地碰撞只有座面和椅腿（y 290..318），寻路只挡第 4 行——椅背后和前方都能走
  { id: 'garden_bench', blocksNav: true, minX: 37, maxX: 39, minY: 3, maxY: 5, nav: { minX: 37, maxX: 39, minY: 4, maxY: 5 } },
  // 秋千：院子右侧阳光草坪（px 1798..1866, y 272..294），留足宠物小屋门口与花坛 04 的净空
  { id: 'garden_swing', blocksNav: true, minX: 45, maxX: 47, minY: 4, maxY: 5, nav: { minX: 45, maxX: 47, minY: 4, maxY: 5 } },
  // 树：只挡树干所在的那一格
  { id: 'garden_tree_shade_01', blocksNav: true, minX: 32, maxX: 33, minY: 0, maxY: 1 },
  { id: 'garden_tree_blossom_01', blocksNav: true, minX: 33, maxX: 34, minY: 0, maxY: 1 },
  { id: 'garden_tree_shade_02', blocksNav: true, minX: 42, maxX: 43, minY: 0, maxY: 1 },
  { id: 'garden_tree_shade_03', blocksNav: true, minX: 48, maxX: 49, minY: 5, maxY: 6 },
  { id: 'garden_tree_blossom_02', blocksNav: true, minX: 48, maxX: 49, minY: 0, maxY: 1 },
  // 花坛：不能踩进去（含上半部 3 座新增花坛，与池北 x=1520 通道保持净空）
  { id: 'garden_flower_01', blocksNav: true, minX: 32, maxX: 33, minY: 5, maxY: 6 },
  { id: 'garden_flower_02', blocksNav: true, minX: 35, maxX: 37, minY: 5, maxY: 6 },
  { id: 'garden_flower_03', blocksNav: true, minX: 40, maxX: 42, minY: 5, maxY: 6 },
  { id: 'garden_flower_04', blocksNav: true, minX: 46, maxX: 47, minY: 5, maxY: 6 },
  { id: 'garden_flower_05', blocksNav: true, minX: 36, maxX: 38, minY: 0, maxY: 1 },
  { id: 'garden_flower_06', blocksNav: true, minX: 38, maxX: 40, minY: 0, maxY: 1 },
  { id: 'garden_flower_07', blocksNav: true, minX: 43, maxX: 44, minY: 0, maxY: 1 },
  // 天气仙女许愿池：px 1650..1740, y 278..318；许愿从前面（下面）走近
  { id: 'garden_wish_fountain', blocksNav: true, minX: 41, maxX: 44, minY: 4, maxY: 5 },
];

/**
 * 自动门门线基准（斜放：中心 x=1244,y=200、门洞 y 140..260、斜率 dx/dy=0.2）：
 * x(y) = 1244 + (y − 200) × 0.2（和旧门线 x=1240+(y−180)×0.2 是同一条直线，门洞整体下移 20u 对正路口）。
 * 门叶、门下隔墙、等待点、门洞上方垂直后墙都从这一份和 autoDoor.doorLineX 派生。
 * 开门 520ms / 关门 590ms、开度 0.6 可过（超市门仍用 AUTO_DOOR_DEFAULTS 的 350/400/0.6，不受影响）。
 */
const GARDEN_DOOR = {
  x: 1244,
  y1: 140,
  y2: 260,
  slant: 0.2,
  openMs: 520,
  closeMs: 590,
  passableAt: 0.6,
} as const;
/** 等待点在 y=200 这一高度上、离斜门线各 16u（给人形半径 11 留出站立余量） */
const GARDEN_DOOR_WAIT_Y = 200;
const GARDEN_DOOR_WAIT_GAP = 16;
/** 门洞中点；石路和等待点都在这条高度上与门线对齐 */
const GARDEN_DOOR_MID_Y = (GARDEN_DOOR.y1 + GARDEN_DOOR.y2) / 2;

/**
 * 院门隔墙 / 后墙中心线：y ≤ 门洞上沿 y1 时是垂直接上厨房后墙的那段（x 取门线在 y1 处的值，门洞 120..140 垂直）；
 * 其余（门洞及门下斜墙）沿公共 doorLineX 斜线。前端画后门框 / 厨房右墙、实体碰撞都用这同一个函数。
 */
export function gardenWallCenterX(y: number): number {
  return y <= GARDEN_DOOR.y1 ? doorLineX(GARDEN_DOOR, GARDEN_DOOR.y1) : doorLineX(GARDEN_DOOR, y);
}

/** 院子的像素几何（世界单位）：渲染、自动门、泳池水面和宠物目标都从这里取，和上面的格位同源 */
export const GARDEN = {
  minX: GARDEN_MIN_COL * CELL, // 1240
  maxX: HOME_WORLD_MAX_X, // 1960
  floorTop: WALL_ROWS * CELL, // 120
  floorBottom: ROOM_H, // 360
  /**
   * 自动门：斜放门线中心 (1244,200)、门洞 y 140..260、slant 0.2（公共自动门 API 同一套 doorLineX 数学），
   * 开 520ms / 关 590ms / 开度 0.6 可过。y=200 的等待点从斜门线派生：室内 1228、室外 1260（各距该高度门线 16u）。
   */
  door: {
    ...GARDEN_DOOR,
    indoorWaitX: doorLineX(GARDEN_DOOR, GARDEN_DOOR_WAIT_Y) - GARDEN_DOOR_WAIT_GAP,
    outdoorWaitX: doorLineX(GARDEN_DOOR, GARDEN_DOOR_WAIT_Y) + GARDEN_DOOR_WAIT_GAP,
  },
  /** 自动门门框 / 门下方隔墙的厚度（以门线为中心左右各半）：前端画齐平的门框和墙、实体碰撞都读这一个数 */
  partitionWidth: 10,
  /** 泳池外框和水面 */
  pool: { minX: 1400, maxX: 1640, minY: 150, maxY: 245, waterMinX: 1414, waterMaxX: 1626, waterMinY: 166, waterMaxY: 230 },
  /** 泳池入水点（池边）→ 水里的落点；备用出水点在池子右边 */
  poolEntry: { outside: { x: 1512, y: 253 }, inside: { x: 1512, y: 231 }, sideExit: { x: 1660, y: 220 } },
  /** 宠物小屋：门中心和屋里的落点 */
  petHouse: { minX: 1760, maxX: 1888, frontY: 200, doorRadius: 22, door: { x: 1824, y: 226 }, inside: { x: 1824, y: 194 } },
  /** 两块宠物垫、长椅的两个座位、秋千 */
  mats: [
    { x: 1721, y: 262 },
    { x: 1742, y: 234 },
  ],
  swing: {
    x: 1832,
    y: 294,
    width: 68,
    depth: 12,
    /** 横梁落在 y=222，完整避开宠物小屋拱门（y≤200） */
    pivotY: 222,
    seatSurfaceY: 274,
    seatX: 1832,
    /** seatSurfaceY + SEAT_HIP_RISE(19.8) = 293.8 */
    seatY: 293.8,
    facing: 'down' as const,
    /** 落在 row 5 col 45，留足与秋千支架（y 282..294）和花坛 04（x ≥ 1836）的净空 */
    approach: { x: 1816, y: 324 },
  },
  bench: {
    minX: 1480,
    maxX: 1560,
    /** 座面顶面世界 Y；脚点 Y = surfaceY + SEAT_HIP_RISE(19.8) = 313.8（由 seatOrientation.test.ts 锁一致性） */
    surfaceY: 294,
    sortY: 316,
    facing: 'down' as const,
    approach: { x: 1520, y: 336 },
    seats: [
      { x: 1504, y: 313.8 },
      { x: 1538, y: 313.8 },
    ],
  },
  /** 树：脚点 + 点它时主角走过去站的那块空地（最下面那棵树的下方是围栏边，所以站到树干上方） */
  trees: [
    { id: 'garden_tree_shade_01', x: 1290, y: 138, blossom: false, stand: { x: 1290, y: 168 } },
    { id: 'garden_tree_blossom_01', x: 1354, y: 132, blossom: true, stand: { x: 1354, y: 162 } },
    { id: 'garden_tree_shade_02', x: 1680, y: 143, blossom: false, stand: { x: 1680, y: 173 } },
    { id: 'garden_tree_blossom_02', x: 1930, y: 146, blossom: true, stand: { x: 1930, y: 176 } },
    { id: 'garden_tree_shade_03', x: 1924, y: 320, blossom: false, stand: { x: 1930, y: 300 } },
  ],
  flowers: [
    { id: 'garden_flower_01', minX: 1280, maxX: 1345, minY: 320, maxY: 342 },
    { id: 'garden_flower_02', minX: 1400, maxX: 1464, minY: 326, maxY: 346 },
    { id: 'garden_flower_03', minX: 1612, maxX: 1676, minY: 326, maxY: 346 },
    { id: 'garden_flower_04', minX: 1836, maxX: 1884, minY: 329, maxY: 347 },
    // 院子上半部新增 3 座花坛：5/6 在泳池北沿两侧（给 x=1520 留出 18u 通道），7 避开大树 02 站位（col 42）
    { id: 'garden_flower_05', minX: 1424, maxX: 1502, minY: 122, maxY: 142 },
    { id: 'garden_flower_06', minX: 1538, maxX: 1614, minY: 122, maxY: 142 },
    { id: 'garden_flower_07', minX: 1714, maxX: 1756, minY: 122, maxY: 140 },
  ],
  /** 草坪灯：脚点 + 点它时主角走过去站的那块空地 */
  lamps: [
    { id: 'garden_lamp_01', x: 1276, y: 248, stand: { x: 1308, y: 200 } },
    { id: 'garden_lamp_02', x: 1636, y: 132, stand: { x: 1660, y: 140 } },
    { id: 'garden_lamp_03', x: 1900, y: 224, stand: { x: 1900, y: 244 } },
    { id: 'garden_lamp_04', x: 1760, y: 322, stand: { x: 1760, y: 342 } },
  ],
  /** 许愿池：中心和走近的点 */
  fountain: { minX: 1650, maxX: 1740, minY: 278, maxY: 318, center: { x: 1695, y: 298 }, approach: { x: 1695, y: 340 } },
  /** 步道：自动门（首点对齐 y=200 等待高度上的门线）→ 池前 → 许愿池 → 宠物小屋 */
  path: [
    { x: doorLineX(GARDEN_DOOR, GARDEN_DOOR_MID_Y), y: GARDEN_DOOR_MID_Y },
    { x: 1368, y: 200 },
    { x: 1368, y: 265 },
    { x: 1660, y: 265 },
    { x: 1824, y: 226 },
  ],
} as const;

/** 自动门门线、门洞上下沿（世界单位） */
export const GARDEN_DOOR_X = GARDEN.door.x;

/** 院子全部花坛中心点（供统一 PollinatorLayer 蝴蝶 / 蜜蜂寻花停落） */
export function gardenFlowerTargets(): readonly { readonly id: string; readonly x: number; readonly y: number; readonly rx: number; readonly ry: number }[] {
  return GARDEN.flowers.map((f) => ({
    id: f.id,
    x: (f.minX + f.maxX) / 2,
    y: (f.minY + f.maxY) / 2,
    rx: (f.maxX - f.minX) / 2,
    ry: (f.maxY - f.minY) / 2,
  }));
}
