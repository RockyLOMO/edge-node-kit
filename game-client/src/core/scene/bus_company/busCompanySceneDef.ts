/**
 * 48 号 §3.1：星光公交公司室内（mapId = bus_company，1200×720）的纯世界定义（src/core/，零 DOM 依赖）。
 *
 * 墙、门、设施、站位、排队点、分区、门禁、导航空格和门户落点都只在这里定义一次：绘制、寻路、点击热区和审计
 * 全部从同一份数据出（ scenes/busCompany.ts 只装配，renderers/busCompanyScene.ts 只照着画）。
 *
 * - 1200×720 的二维大厅，镜头垂直视野 360：和小屋 / 超市 / 银行同一人物与设施尺度，人可以走两个方向；
 * - 西南开在大门（回小镇），东南角一扇门通往室外车库；北面是售票柜台和只有员工能进的后台
 *   （储物柜 = 入离职、休息椅、饮水机），后台和大厅之间是一道带员工门的隔墙；
 * - 顾客在柜台前排队（3 个排队位，每处 1 人），站在柜台外；售票员站在柜台后面——谁也不会站进柜台里；
 * - 员工门是一道有向门禁：在岗的人可以过，顾客和宠物止步（宠物在门外等）；顾客去储物柜入离职时由场景放行那一趟。
 *
 * 设施矩形的坐标就是 48 号 §3.1 表里的布局种子，一个都没挪。
 */
import type { SceneDef, SceneZoneDef } from '../contracts';
import type { GateCheckContext, GateCheckResult } from '../mapRegistry';
import type { DirectedGateDef } from '../mapRegistry';
import type { CameraWorldBounds } from '../contracts';
import type { FacingDir } from '../../types';
import type { Vec2 } from '../../home/roomNav';
import { build2DNavGrid, isPixelWalkable, type NavGrid, type NavRect2D } from '../../home/roomNav';
import { planApproachPath } from '../navigation/spatialAnchors';
import type { EntityAuditInstance, EntityBuildManifest } from '../entityAudit';
import { registryFromManifest } from '../entityAudit';
import type { EntityGeometryRegistry } from '../entityRegistry';
import type { ColliderPart, GeometryDef, GeometryShape, LocalAnchor, LocalAnchorKind } from '../navigation/entityGeometry';
import { PLAYER_FOOTPRINT } from '../movement/actorFootprints';
import type { ActorFootprint } from '../navigation/collision';
import { buildEntityNavGrid, type EntityNavGrid } from '../navigation/entityNav';

export const BUS_COMPANY_WORLD_W = 1200;
export const BUS_COMPANY_WORLD_H = 720;
/** 镜头垂直视野：与小屋 / 超市 / 银行同一人物尺度 */
export const BUS_COMPANY_VIEW_H = 360;
/** 导航空格边长（世界单位）：20 宽的隔墙正好占两格 */
export const BUS_COMPANY_CELL = 10;
/** 北墙下沿：招牌、线路牌、时刻表都挂在这条线以上 */
export const BUS_COMPANY_WALL_BASE_Y = 64;
/** 室内地面（四周是墙） */
export const BUS_COMPANY_FLOOR = { x: 40, y: BUS_COMPANY_WALL_BASE_Y, w: 1140, h: 596 } as const;
export const BUS_COMPANY_CAMERA_BOUNDS: CameraWorldBounds = {
  worldMinX: 0,
  worldMaxX: BUS_COMPANY_WORLD_W,
  worldMinY: 0,
  worldMaxY: BUS_COMPANY_WORLD_H,
  cameraAxes: 'xy',
  viewH: BUS_COMPANY_VIEW_H,
  defaultViewW: 518,
  minViewW: 360,
  maxViewW: 780,
  minViewH: BUS_COMPANY_VIEW_H,
  maxViewH: BUS_COMPANY_VIEW_H,
};

// ───────────────────── 墙与门 ─────────────────────

export type BusCompanyPropId =
  | 'bus_entry'
  | 'ticket_counter'
  | 'card_display'
  | 'cash_register'
  | 'route_board'
  | 'timetable_board'
  | 'waiting_bench_1'
  | 'waiting_bench_2'
  | 'staff_door'
  | 'staff_locker'
  | 'staff_rest'
  | 'water_dispenser'
  | 'dispatch_board'
  | 'cleaning_tools'
  | 'exit_to_depot';

export interface BusCompanyWallDef {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** 开在这面墙里的门：门的矩形必须整段落在这面墙里 */
  readonly door?: BusCompanyPropId;
  /**
   * 门洞（人真的走过去的那一段，可走）。省略 = 这扇门只是门户的端点，人不用穿墙。
   * 门洞可以只占墙的一部分高度（厚墙里的大门：从墙面到门脚），门脚以下仍是墙（wallCollisionRects 拆出 below_opening）
   */
  readonly opening?: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
}

/**
 * 墙体。左下、右下两块是厚墙：入口大门和通往车库的门都开在里面（57 号 R6：两扇门在厚墙里留着真的能站进去的门洞——
 * 成对门户的门槛在门洞里，不在墙的碰撞体里；门脚以下仍是墙，人不会站到门下面的墙面上）；
 * staff_* 三段是后台隔墙，中间那段的东头是员工门（门洞可走）。
 */
export const BUS_COMPANY_WALLS: readonly BusCompanyWallDef[] = [
  { id: 'north', x: 0, y: 0, w: 1200, h: 64 },
  { id: 'west', x: 0, y: 64, w: 40, h: 656 },
  { id: 'east', x: 1180, y: 64, w: 20, h: 516 },
  { id: 'south', x: 270, y: 660, w: 830, h: 60 },
  { id: 'south_west', x: 40, y: 580, w: 230, h: 140, door: 'bus_entry', opening: { x: 85, y: 580, w: 110, h: 56 } },
  { id: 'south_east', x: 1100, y: 580, w: 100, h: 140, door: 'exit_to_depot', opening: { x: 1100, y: 580, w: 80, h: 76 } },
  { id: 'staff_east', x: 600, y: 64, w: 22, h: 196 },
  { id: 'staff_south', x: 500, y: 260, w: 122, h: 45, door: 'staff_door', opening: { x: 550, y: 260, w: 50, h: 45 } },
  { id: 'staff_west', x: 40, y: 260, w: 180, h: 45 },
];

// ───────────────────── 设施 ─────────────────────

export type BusCompanyPropKind = 'door' | 'counter' | 'display' | 'register' | 'board' | 'timetable' | 'bench' | 'locker' | 'rest' | 'water' | 'dispatch' | 'tools';

export interface BusCompanyPropDef {
  readonly id: BusCompanyPropId;
  readonly kind: BusCompanyPropKind;
  /** 48 号 §3.1 的布局矩形：绘制和点击热区都用它 */
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly en: string;
  readonly zh: string;
  readonly icon: string;
  /** 点一下时朗读的名词：都是语音目录里已经有音频的英文；没有音频的设施不写，不读 */
  readonly nounEn?: string;
  /** 站位（脚点）；第一个是主站位。空数组 = 不能走近（只是门洞 / 展示） */
  readonly stands: readonly Vec2[];
  /** 座位（脚点）：省略 = 不是座椅 */
  readonly seats?: readonly Vec2[];
  /** 碰撞体：省略 = 整个矩形都挡路；空数组 = 不挡路（门、柜台台面上的小件） */
  readonly solid?: readonly NavRect2D[];
}

export const BUS_COMPANY_PROPS: readonly BusCompanyPropDef[] = [
  // 57 号 M3：入口站位从 570 挪到 565——south_west 厚墙从 y=580 起，570 离墙只有 10，比玩家身位（PLAYER_FOOTPRINT 半径 11）还近，
  // 站在那里会压进墙里；565 离墙 15，一个身位之外。门槛（BUS_COMPANY_PORTALS.entry.threshold）不动
  { id: 'bus_entry', kind: 'door', x: 85, y: 590, w: 110, h: 45, en: 'Entrance', zh: '入口大门', icon: '🚪', nounEn: 'Entrance', stands: [{ x: 140, y: 565 }], solid: [] },
  { id: 'ticket_counter', kind: 'counter', x: 220, y: 170, w: 280, h: 90, en: 'Ticket Counter', zh: '售票柜台', icon: '🎫', nounEn: 'Ticket Counter', stands: [{ x: 360, y: 295 }] },
  { id: 'card_display', kind: 'display', x: 245, y: 178, w: 80, h: 48, en: 'Bus Card Display', zh: '公交卡展示', icon: '💳', nounEn: 'Bus Card', stands: [{ x: 300, y: 295 }], solid: [] },
  { id: 'cash_register', kind: 'register', x: 410, y: 188, w: 68, h: 48, en: 'Cash Register', zh: '收银机', icon: '🧾', nounEn: 'Cash Register', stands: [{ x: 440, y: 140 }], solid: [] },
  { id: 'route_board', kind: 'board', x: 615, y: 95, w: 360, h: 100, en: 'Route Board', zh: '线路牌', icon: '🗺️', nounEn: 'Route Board', stands: [{ x: 795, y: 220 }] },
  { id: 'timetable_board', kind: 'timetable', x: 980, y: 100, w: 140, h: 95, en: 'Timetable', zh: '时刻表', icon: '🕒', nounEn: 'Timetable', stands: [{ x: 1050, y: 225 }] },
  {
    id: 'waiting_bench_1', kind: 'bench', x: 610, y: 330, w: 180, h: 50, en: 'Waiting Bench 1', zh: '等候长椅 1', icon: '🪑', nounEn: 'Waiting Bench',
    stands: [{ x: 660, y: 398 }, { x: 740, y: 398 }], seats: [{ x: 660, y: 374 }, { x: 740, y: 374 }],
    solid: [{ id: 'waiting_bench_1', x: 610, y: 330, width: 180, height: 26 }],
  },
  {
    id: 'waiting_bench_2', kind: 'bench', x: 860, y: 330, w: 180, h: 50, en: 'Waiting Bench 2', zh: '等候长椅 2', icon: '🪑', nounEn: 'Waiting Bench',
    stands: [{ x: 910, y: 398 }, { x: 990, y: 398 }], seats: [{ x: 910, y: 374 }, { x: 990, y: 374 }],
    solid: [{ id: 'waiting_bench_2', x: 860, y: 330, width: 180, height: 26 }],
  },
  { id: 'staff_door', kind: 'door', x: 550, y: 260, w: 72, h: 45, en: 'Staff Door', zh: '员工通道', icon: '🚪', stands: [], solid: [] },
  // 57 号 M3：储物柜从 y=85 挪到 y=97——北墙下沿 64 到柜顶只有 21，比玩家身位（直径 22）还窄，按半径 11 膨胀的导航细格把
  // 储物柜前面那一小块封死了（顾客拿着放行标记走去入离职、员工去休息都到不了）；挪到 97 后顶上留 33，两格可走。站位 (165,205) 不动
  { id: 'staff_locker', kind: 'locker', x: 110, y: 97, w: 110, h: 90, en: 'Staff Locker', zh: '员工储物柜', icon: '🗄️', nounEn: 'Staff Locker', stands: [{ x: 165, y: 205 }] },
  {
    id: 'staff_rest', kind: 'rest', x: 280, y: 65, w: 150, h: 42, en: 'Staff Rest Bench', zh: '员工休息椅', icon: '☕',
    stands: [{ x: 355, y: 125 }], seats: [{ x: 317, y: 104 }, { x: 393, y: 104 }],
    solid: [{ id: 'staff_rest', x: 280, y: 65, width: 150, height: 28 }],
  },
  { id: 'water_dispenser', kind: 'water', x: 530, y: 72, w: 50, h: 72, en: 'Water Dispenser', zh: '饮水机', icon: '🚰', nounEn: 'Water Dispenser', stands: [{ x: 555, y: 165 }] },
  { id: 'dispatch_board', kind: 'dispatch', x: 850, y: 505, w: 220, h: 85, en: 'Dispatch Board', zh: '调度板', icon: '📋', nounEn: 'Dispatch Board', stands: [{ x: 960, y: 615 }] },
  { id: 'cleaning_tools', kind: 'tools', x: 1040, y: 450, w: 90, h: 45, en: 'Cleaning Tools', zh: '清洁工具', icon: '🧹', stands: [] },
  { id: 'exit_to_depot', kind: 'door', x: 1100, y: 585, w: 80, h: 70, en: 'Door to the Bus Depot', zh: '通往公交车库', icon: '🚌', nounEn: 'Bus Depot', stands: [{ x: 1070, y: 620 }], solid: [] },
];

export const BUS_COMPANY_PROP_MAP: ReadonlyMap<BusCompanyPropId, BusCompanyPropDef> = new Map(
  BUS_COMPANY_PROPS.map((p) => [p.id, p]),
);

/** 画在柜台这个 Y 排序节点里的小件（跟柜台一起画在柜员前面 / 顾客后面） */
export const BUS_COMPANY_COUNTER_TOP_PROPS: readonly BusCompanyPropId[] = ['card_display', 'cash_register'];

export function propSolidRects(prop: BusCompanyPropDef): readonly NavRect2D[] {
  if (prop.solid) return prop.solid;
  return [{ id: prop.id, x: prop.x, y: prop.y, width: prop.w, height: prop.h }];
}

/**
 * 墙的碰撞矩形：带门洞的墙拆成门洞两边的两段，门洞本身留给寻路；门洞没到墙脚时（厚墙里的大门）门脚以下再补一段
 * （below_opening），人站在门洞里不会站到门下面的墙面上。每段的 id 标明它是哪一段。
 */
export function wallCollisionRects(wall: BusCompanyWallDef): readonly NavRect2D[] {
  const o = wall.opening;
  if (!o) return [{ id: wall.id, x: wall.x, y: wall.y, width: wall.w, height: wall.h }];
  return [
    { id: 'west_of_opening', x: wall.x, y: wall.y, width: o.x - wall.x, height: wall.h },
    { id: 'east_of_opening', x: o.x + o.w, y: wall.y, width: wall.x + wall.w - (o.x + o.w), height: wall.h },
    { id: 'below_opening', x: o.x, y: o.y + o.h, width: o.w, height: wall.y + wall.h - (o.y + o.h) },
  ].filter((r) => r.width > 0 && r.height > 0);
}

// ───────────────────── 排队与关键站位 ─────────────────────

export interface BusCompanyQueueSpot {
  readonly id: 'queue_1' | 'queue_2' | 'queue_3';
  readonly x: number;
  readonly y: number;
  /** 每个排队位只站 1 个人 */
  readonly capacity: 1;
}

/** 柜台前的三个排队位（从前往后） */
export const BUS_COMPANY_QUEUE_SPOTS: readonly BusCompanyQueueSpot[] = [
  { id: 'queue_1', x: 320, y: 360, capacity: 1 },
  { id: 'queue_2', x: 380, y: 360, capacity: 1 },
  { id: 'queue_3', x: 440, y: 360, capacity: 1 },
];

/** 门户端点（成对门户的 approach / threshold 都从这里取，场景和 mapRegistry 不各写一份坐标）；approach 就是两扇门自己的站位 */
export const BUS_COMPANY_PORTALS = {
  /** 大门：进公司和回小镇都走它；exitId 是同一扇门朝外那半边的编号 */
  entry: {
    id: 'bus_company_entry',
    exitId: 'bus_company_exit_door',
    townPortalId: 'town_to_bus_company',
    approach: { ...BUS_COMPANY_PROP_MAP.get('bus_entry')!.stands[0] },
    threshold: { x: 140, y: 612 },
    en: 'Starry Town',
    zh: '回星语小镇',
  },
  /** 通往室外车库的门 */
  depot: {
    id: 'bus_company_depot_door',
    townPortalId: 'town_to_bus_depot',
    approach: { ...BUS_COMPANY_PROP_MAP.get('exit_to_depot')!.stands[0] },
    threshold: { x: 1140, y: 620 },
    en: 'Bus Depot',
    zh: '去公交车库',
  },
} as const;

/** 门户到达：从小镇进门 / 从车库回来时，人在室内的落点 */
export const BUS_COMPANY_ARRIVALS = {
  entry: { point: { ...BUS_COMPANY_PORTALS.entry.approach }, facing: 'up', zoneId: 'lobby', petPoint: { x: 176, y: 566 } },
  depot: { point: { ...BUS_COMPANY_PORTALS.depot.approach }, facing: 'left', zoneId: 'depot', petPoint: { x: 1040, y: 620 } },
} as const;

export const BUS_COMPANY_ANCHORS = {
  /** 顾客站在柜台前（柜台外） */
  counterCustomer: { x: 360, y: 295 },
  /** 售票员站在柜台后面 */
  counterStaff: { x: 360, y: 140 },
  /** 收银机后面的站位 */
  registerStaff: { x: 440, y: 140 },
  staffDoorInside: { x: 575, y: 232 },
  staffDoorOutside: { x: 575, y: 326 },
} as const;

// ───────────────────── 门禁 ─────────────────────

/** 员工门：在岗的人可以过；顾客和宠物止步，宠物在门外的大厅里等 */
export const BUS_COMPANY_DIRECTED_GATES: readonly DirectedGateDef[] = [
  {
    id: 'bus_company_staff_door',
    mapId: 'bus_company',
    kind: 'staff_only',
    axis: 'y',
    linePos: 282,
    spanMin: 550,
    spanMax: 600,
    allowedDir: 0,
    inside: -1,
    blockPet: true,
    petWaitAnchor: { x: 586, y: 330 },
    messageEn: 'Only bus staff may go through the staff door.',
    messageZh: '员工通道只有公交员工可以走哦！',
  },
];

/**
 * 员工区：后台隔墙以北、西墙到东隔墙之间（柜台后面 + 储物柜 / 休息椅 / 饮水机那一块），只能从员工门进出。
 * 矩形从墙体和门禁线派生：x 取西墙内沿到东隔墙外沿，y 取北墙下沿到门禁线。
 */
export const BUS_COMPANY_STAFF_AREA: Readonly<{ x: number; y: number; w: number; h: number }> = (() => {
  const west = BUS_COMPANY_WALLS.find((w) => w.id === 'west')!;
  const east = BUS_COMPANY_WALLS.find((w) => w.id === 'staff_east')!;
  const x = west.x + west.w;
  return Object.freeze({ x, y: BUS_COMPANY_WALL_BASE_Y, w: east.x + east.w - x, h: BUS_COMPANY_DIRECTED_GATES[0]!.linePos - BUS_COMPANY_WALL_BASE_Y });
})();

/** 这一点是不是已经在员工区里：已经在里面的人（入职没办成、刚下班）一定出得来，不能被关在后台 */
export function inBusCompanyStaffArea(pt: Vec2): boolean {
  const a = BUS_COMPANY_STAFF_AREA;
  return pt.x > a.x && pt.x < a.x + a.w && pt.y > a.y && pt.y < a.y + a.h;
}

// ───────────────────── 分区 ─────────────────────

export type BusCompanyZoneId = 'counter' | 'lobby' | 'routes' | 'depot';

export interface BusCompanyZoneSpec extends SceneZoneDef {
  readonly id: BusCompanyZoneId;
  readonly accent: string;
}

/** 四个分区（二维地图四角邻接导航；分区名都是语音目录里已有音频的英文，点导航时会朗读） */
export const BUS_COMPANY_ZONES: readonly BusCompanyZoneSpec[] = [
  {
    id: 'counter', en: 'Ticket Counter', zh: '售票柜台', icon: '🎫', accent: '#7DD3FC',
    // 焦点在 y=180（镜头贴着北墙顶）：售票员站在柜台后面，头顶在小帽位置；焦点再往下，帽子会被顶部状态槽盖住
    minX: 40, maxX: 600, centerX: 320, minY: 64, maxY: 305, centerY: 184, focusAnchor: { x: 320, y: 180 },
    neighbors: { upRight: 'routes', downLeft: 'lobby', downRight: 'depot' },
  },
  {
    id: 'lobby', en: 'Entrance', zh: '入口大厅', icon: '🚪', accent: '#FDE047',
    minX: 40, maxX: 600, centerX: 320, minY: 305, maxY: 660, centerY: 482, focusAnchor: { x: 320, y: 455 },
    neighbors: { upLeft: 'counter', upRight: 'routes', downRight: 'depot' },
  },
  {
    id: 'routes', en: 'Waiting Area', zh: '线路与候车', icon: '🗺️', accent: '#80C9B3',
    minX: 600, maxX: 1180, centerX: 890, minY: 64, maxY: 330, centerY: 197, focusAnchor: { x: 870, y: 215 },
    neighbors: { upLeft: 'counter', downLeft: 'lobby', downRight: 'depot' },
  },
  {
    id: 'depot', en: 'Bus Depot', zh: '调度与车库', icon: '🚌', accent: '#F4B781',
    // 焦点偏右（x=925）：切到这一区时右下角的车库门完整落在画面里，不用再拖镜头才点得到门
    minX: 600, maxX: 1180, centerX: 890, minY: 330, maxY: 660, centerY: 495, focusAnchor: { x: 925, y: 500 },
    neighbors: { upLeft: 'counter', upRight: 'routes', downLeft: 'lobby' },
  },
];

// ───────────────────── 导航空格 ─────────────────────

let coarseGridCache: NavGrid | null = null;

/** 室内布局粗格（10 单位）：只当地板外框和细格的 bounds；主角 / 宠物寻路用 buildBusCompanyEntityNav 按注册表派生的细格。进程内只建一次 */
export function buildBusCompanyNavGrid(): NavGrid {
  if (coarseGridCache) return coarseGridCache;
  const F = BUS_COMPANY_FLOOR;
  const grid = build2DNavGrid({
    originX: 0,
    originY: 0,
    cols: BUS_COMPANY_WORLD_W / BUS_COMPANY_CELL,
    rows: BUS_COMPANY_WORLD_H / BUS_COMPANY_CELL,
    cellSize: BUS_COMPANY_CELL,
    defaultWalkable: false,
    walkableRects: [{ id: 'floor', x: F.x, y: F.y, width: F.w, height: F.h }],
    blockedRects: [...BUS_COMPANY_WALLS.flatMap(wallCollisionRects), ...BUS_COMPANY_PROPS.flatMap(propSolidRects)],
  });
  coarseGridCache = { ...grid, floorMinX: F.x + 4, floorMaxX: F.x + F.w - 4, floorMinY: F.y + 6, floorMaxY: F.y + F.h - 6 };
  return coarseGridCache;
}

// ───────────────────── 57 号 M3：实体几何注册表 ─────────────────────

/** 公交公司在实体几何注册表里的地图 id */
export const BUS_COMPANY_MAP_ID = 'bus_company';
const BUS_BLOCKS: readonly string[] = ['player', 'npc', 'pet'];

/**
 * 57 号 M2-1：公交公司主角 / 跟随宠物寻路用的导航细格——从实体注册表派生（9 面墙含门洞 + 10 件 solid 设施的精确占地，按身位膨胀），
 * 地板外框抄布局粗格（10 单位）。按注册表身份 + 几何版本缓存；场景在 onCommit 里版本变了才重建。
 */
export function buildBusCompanyEntityNav(registry: EntityGeometryRegistry, footprint: ActorFootprint = PLAYER_FOOTPRINT): EntityNavGrid {
  return buildEntityNavGrid({ registry, mapId: BUS_COMPANY_MAP_ID, bounds: buildBusCompanyNavGrid(), footprint });
}

/** solid 为空数组的设施为什么不阻挡 */
const BUS_PROP_NON_SOLID: Readonly<Partial<Record<BusCompanyPropId, string>>> = {
  bus_entry: 'door-opening: 入口大门开在 south_west 厚墙里（门洞），进出由成对门户 BUS_COMPANY_PORTALS.entry 处理，无几何阻挡',
  exit_to_depot: 'door-opening: 通往车库的门开在 south_east 厚墙里（门洞），进出由成对门户 BUS_COMPANY_PORTALS.depot 处理，无几何阻挡',
  staff_door: 'door-opening: 员工门是 staff_south 隔墙上的门洞（墙碰撞已拆出门洞），通行由有向门禁 bus_company_staff_door 控制',
  card_display: 'counter-top-item: 售票柜台台面上的小件，碰撞由 ticket_counter 承担',
  cash_register: 'counter-top-item: 售票柜台台面上的小件，碰撞由 ticket_counter 承担',
};

function busFacing(from: Vec2, to: Vec2): FacingDir | undefined {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return undefined;
  return Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : dy >= 0 ? 'down' : 'up';
}

function rectLocal(r: NavRect2D, origin: Vec2): GeometryShape {
  return { kind: 'rect', cx: r.x + r.width / 2 - origin.x, cy: r.y + r.height / 2 - origin.y, w: r.width, h: r.height };
}

function anchorLocal(id: string, kind: LocalAnchorKind, world: Vec2, origin: Vec2, facing?: FacingDir): LocalAnchor {
  return { id, kind, point: { x: world.x - origin.x, y: world.y - origin.y }, ...(facing ? { facing } : {}) };
}

function busDef(defId: string, assetId: string, colliders: readonly ColliderPart[], anchors: readonly LocalAnchor[], nonSolidReason?: string): GeometryDef {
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

/**
 * 公交公司的实体装配清单：9 面墙（带门洞的 staff_south 是一个实例、两个局部矩形段，门洞本身留给寻路）+
 * BUS_COMPANY_PROPS 全量 15 件设施（原点 = 布局矩形中心，和 BUS_COMPANY_SCENE_DEF.objects 同一点）。
 * 站位取自各设施的 stands / seats，售票柜台另有 BUS_COMPANY_ANCHORS.counterStaff 和 BUS_COMPANY_QUEUE_SPOTS 的三个排队位。
 * 占地和 buildBusCompanyNavGrid 用的是同一组 wallCollisionRects / propSolidRects，只是从世界矩形迁成了局部形状。
 * 两扇门（大门 / 车库门）各有门槛（portal 锚点 = 成对门户 BUS_COMPANY_PORTALS.*.threshold）和门内站位（approach = 门户的 approach），
 * 59 号 R6 的门户绑定按这两个锚点找实体。清单是静态数据的派生，进程内只算一次；每次挂载整批登记进 SceneRuntime.geometry。
 */
let manifestCache: EntityBuildManifest | null = null;

export function busCompanyEntityBuild(): EntityBuildManifest {
  if (!manifestCache) manifestCache = buildBusCompanyManifest();
  return manifestCache;
}

function buildBusCompanyManifest(): EntityBuildManifest {
  const defs: GeometryDef[] = [];
  const instances: EntityAuditInstance[] = [];

  for (const wall of BUS_COMPANY_WALLS) {
    const origin = { x: wall.x + wall.w / 2, y: wall.y + wall.h / 2 };
    const segments = wallCollisionRects(wall);
    // 带门洞的墙：门洞两侧（和门脚以下）各是一个局部部件，id 就是那一段；整墙只有一个 body
    const colliders: ColliderPart[] = segments.map((r) => ({
      id: wall.opening ? (r.id ?? 'body') : 'body',
      mode: 'solid',
      shape: rectLocal(r, origin),
      group: 'wall',
      blocks: BUS_BLOCKS,
    }));
    const defId = `bus_company_wall_${wall.id}`;
    defs.push(busDef(defId, `bus_company.wall.${wall.id}`, colliders, []));
    instances.push({
      instanceId: `${BUS_COMPANY_MAP_ID}:wall_${wall.id}`,
      defId,
      mapId: BUS_COMPANY_MAP_ID,
      transform: { x: origin.x, y: origin.y, rotation: 0, scaleX: 1, scaleY: 1 },
      source: `BUS_COMPANY_WALLS.${wall.id}${wall.opening ? '（门洞两侧两段）' : ''}`,
    });
  }

  for (const prop of BUS_COMPANY_PROPS) {
    const origin = { x: prop.x + prop.w / 2, y: prop.y + prop.h / 2 };
    const rects = propSolidRects(prop);
    const reason = prop.solid?.length === 0 ? BUS_PROP_NON_SOLID[prop.id] : undefined;
    if (prop.solid?.length === 0 && !reason) throw new Error(`公交设施 ${prop.id} 不阻挡但没有 nonSolidReason`);
    const colliders: ColliderPart[] =
      rects.length > 0
        ? rects.map((r) => ({ id: r.id === prop.id ? 'body' : (r.id ?? 'body'), mode: 'solid', shape: rectLocal(r, origin), group: prop.kind, blocks: BUS_BLOCKS }))
        : [{ id: 'body', mode: 'none', group: prop.kind, blocks: [] }];
    const anchors: LocalAnchor[] = prop.stands.map((s, i) => anchorLocal(i === 0 ? 'approach' : `approach_${i + 1}`, 'approach', s, origin, busFacing(s, origin)));
    (prop.seats ?? []).forEach((s, i) => anchors.push(anchorLocal(`seat_${i + 1}`, 'seat', s, origin, prop.stands[i] ? busFacing(s, prop.stands[i]) : undefined)));
    // 两扇门的门槛：成对门户的 threshold（大门 / 车库门各一扇；员工门是门禁门洞，门槛就是墙基线，不设门户锚点）
    const portal = prop.id === 'bus_entry' ? BUS_COMPANY_PORTALS.entry : prop.id === 'exit_to_depot' ? BUS_COMPANY_PORTALS.depot : null;
    if (portal) anchors.push(anchorLocal('portal', 'portal', portal.threshold, origin));
    if (prop.id === 'ticket_counter') {
      // 售票员在柜台后（BUS_COMPANY_ANCHORS.counterStaff），顾客在柜台前排队（BUS_COMPANY_QUEUE_SPOTS，从前往后）
      anchors.push(anchorLocal('staff', 'approach', BUS_COMPANY_ANCHORS.counterStaff, origin, busFacing(BUS_COMPANY_ANCHORS.counterStaff, origin)));
      for (const q of BUS_COMPANY_QUEUE_SPOTS) anchors.push(anchorLocal(q.id, 'approach', { x: q.x, y: q.y }, origin, busFacing({ x: q.x, y: q.y }, origin)));
    }
    const defId = `bus_company_prop_${prop.id}`;
    defs.push(busDef(defId, `bus_company.${prop.id}`, colliders, anchors, reason));
    instances.push({
      instanceId: `${BUS_COMPANY_MAP_ID}:${prop.id}`,
      defId,
      mapId: BUS_COMPANY_MAP_ID,
      transform: { x: origin.x, y: origin.y, rotation: 0, scaleX: 1, scaleY: 1 },
      source: `BUS_COMPANY_PROPS.${prop.id}${prop.solid ? '' : '（默认整块矩形）'}${prop.id === 'ticket_counter' ? ' + BUS_COMPANY_ANCHORS.counterStaff + BUS_COMPANY_QUEUE_SPOTS' : ''}${portal ? ` + BUS_COMPANY_PORTALS.${prop.id === 'bus_entry' ? 'entry' : 'depot'}.threshold` : ''}`,
      ...(reason ? { note: reason } : {}),
    });
  }
  return { defs, instances };
}

/** 公交公司的实体几何注册表：scenes/busCompany.ts 的碰撞上下文用这一份 */
export function buildBusCompanyEntityRegistry(): EntityGeometryRegistry {
  return registryFromManifest(busCompanyEntityBuild());
}

// ───────────────────── SceneDef（环境 / 分区 / 门户 / 设施的一处登记） ─────────────────────

const entryPortal = BUS_COMPANY_PORTALS.entry;
const depotPortal = BUS_COMPANY_PORTALS.depot;
const entryDoor = BUS_COMPANY_PROP_MAP.get('bus_entry')!;
const depotDoor = BUS_COMPANY_PROP_MAP.get('exit_to_depot')!;

/** 统一场景契约的配置视图：环境、分区、门户和设施都从上面的同一份数据派生 */
export const BUS_COMPANY_SCENE_DEF: SceneDef = {
  id: 'bus_company',
  environment: {
    // 50 号 §9：真实室内（车库也在屋里），室外下多大雨公司里都不下雨（和 mapRegistry 的登记一致）
    exposure: 'indoor',
    worldMinX: 0,
    worldMaxX: BUS_COMPANY_WORLD_W,
    worldMinY: 0,
    worldMaxY: BUS_COMPANY_WORLD_H,
    worldHeight: BUS_COMPANY_WORLD_H,
    wallHeight: BUS_COMPANY_WALL_BASE_Y,
    floorMinY: BUS_COMPANY_FLOOR.y,
    floorMaxY: BUS_COMPANY_FLOOR.y + BUS_COMPANY_FLOOR.h,
    cellSize: BUS_COMPANY_CELL,
    cameraAxes: 'xy',
  },
  zones: BUS_COMPANY_ZONES,
  portals: [
    {
      id: entryPortal.id,
      sceneId: 'bus_company',
      targetScene: 'town',
      targetPortalId: entryPortal.townPortalId,
      wallAnchor: { x: entryDoor.x + entryDoor.w / 2, y: entryDoor.y + entryDoor.h / 2 },
      approachAnchor: { ...entryPortal.approach },
      thresholdAnchor: { ...entryPortal.threshold },
      returnAnchor: { ...BUS_COMPANY_ARRIVALS.entry.point },
      facing: 'up',
      en: entryPortal.en,
      zh: entryPortal.zh,
    },
    {
      id: depotPortal.id,
      sceneId: 'bus_company',
      targetScene: 'town',
      targetPortalId: depotPortal.townPortalId,
      wallAnchor: { x: depotDoor.x + depotDoor.w / 2, y: depotDoor.y + depotDoor.h },
      approachAnchor: { ...depotPortal.approach },
      thresholdAnchor: { ...depotPortal.threshold },
      returnAnchor: { ...BUS_COMPANY_ARRIVALS.depot.point },
      facing: 'left',
      en: depotPortal.en,
      zh: depotPortal.zh,
    },
  ],
  actors: [],
  objects: BUS_COMPANY_PROPS.map((p) => ({
    instanceId: p.id,
    objectDefId: `bus_company.${p.id}`,
    transform: { x: p.x + p.w / 2, y: p.y + p.h / 2 },
  })),
  eventRules: [],
  policyId: 'bus_company_staff_areas',
};

// ───────────────────── 布局审计 ─────────────────────

export type BusCompanyGateCheckFactory = (ctx: GateCheckContext) => (from: Vec2, path: readonly Vec2[]) => GateCheckResult | null;

export interface BusCompanyLayoutAudit {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const contains = (outer: Rect, inner: Rect): boolean =>
  inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;

const overlaps = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

const pointInRect = (pt: Vec2, r: Rect): boolean => pt.x >= r.x && pt.x <= r.x + r.w && pt.y >= r.y && pt.y <= r.y + r.h;

/**
 * 布局自检（单测和排错用）：墙门一致、设施互不重叠、每个站位 / 座位 / 排队点 / 门户落点都在碰撞体之外且可走、
 * 顾客和员工各有合法路线、员工门真的拦住顾客和宠物。
 * gateCheckFor 由调用方给（mapRegistry 的 checkGates）：这个模块不能在加载时依赖 mapRegistry，门禁判定交给调用方注入。
 */
export function auditBusCompanyLayout(gateCheckFor?: BusCompanyGateCheckFactory): BusCompanyLayoutAudit {
  const errors: string[] = [];
  const grid = buildBusCompanyNavGrid();
  const floor: Rect = BUS_COMPANY_FLOOR;
  const solids: readonly NavRect2D[] = [...BUS_COMPANY_WALLS.flatMap(wallCollisionRects), ...BUS_COMPANY_PROPS.flatMap(propSolidRects)];

  // 1) 门在墙里，门洞也在墙里
  for (const prop of BUS_COMPANY_PROPS) {
    if (prop.kind !== 'door') continue;
    const wall = BUS_COMPANY_WALLS.find((w) => w.door === prop.id);
    if (!wall) errors.push(`[door-without-wall] ${prop.id}`);
    else {
      if (!contains(wall, prop)) errors.push(`[door-outside-wall] ${prop.id} 不在墙 ${wall.id} 里`);
      if (wall.opening && !contains(wall, wall.opening)) errors.push(`[opening-outside-wall] ${prop.id} 的门洞不在墙里`);
    }
  }
  for (const wall of BUS_COMPANY_WALLS) {
    if (wall.door && !BUS_COMPANY_PROP_MAP.has(wall.door)) errors.push(`[wall-unknown-door] ${wall.id}`);
  }

  // 2) 设施在室内、互不重叠（柜台台面上的卡片展示和收银机落在柜台里是正常的）
  const counterTop = new Set<BusCompanyPropId>(BUS_COMPANY_COUNTER_TOP_PROPS);
  for (const prop of BUS_COMPANY_PROPS) {
    if (prop.kind !== 'door' && !contains(floor, prop)) errors.push(`[prop-outside-floor] ${prop.id}`);
  }
  for (const a of BUS_COMPANY_PROPS) {
    for (const b of BUS_COMPANY_PROPS) {
      if (a.id >= b.id) continue;
      const onCounter = (a.id === 'ticket_counter' && counterTop.has(b.id)) || (b.id === 'ticket_counter' && counterTop.has(a.id));
      if (!onCounter && overlaps(a, b)) errors.push(`[props-overlap] ${a.id} × ${b.id}`);
    }
  }

  // 3) 站位、座位、排队点、门户落点：不在碰撞体里，并且在空格上
  const checkPoint = (label: string, pt: Vec2): void => {
    for (const s of solids) {
      if (pointInRect(pt, { x: s.x, y: s.y, w: s.width, h: s.height })) errors.push(`[point-in-solid] ${label} (${pt.x},${pt.y}) 在 ${s.id ?? 'obstacle'} 里`);
    }
    if (!isPixelWalkable(grid, pt.x, pt.y)) errors.push(`[point-unwalkable] ${label} (${pt.x},${pt.y}) 不在导航空格上`);
  };
  for (const prop of BUS_COMPANY_PROPS) {
    prop.stands.forEach((pt, i) => checkPoint(`stand:${prop.id}[${i}]`, pt));
    (prop.seats ?? []).forEach((pt, i) => checkPoint(`seat:${prop.id}[${i}]`, pt));
  }
  for (const q of BUS_COMPANY_QUEUE_SPOTS) {
    if (q.capacity !== 1) errors.push(`[queue-capacity] ${q.id} 容量不是 1`);
    checkPoint(q.id, q);
  }
  const checkAnchor = (label: string, pt: Vec2): void => checkPoint(label, pt);
  checkAnchor('anchor:counterCustomer', BUS_COMPANY_ANCHORS.counterCustomer);
  checkAnchor('anchor:counterStaff', BUS_COMPANY_ANCHORS.counterStaff);
  checkAnchor('anchor:registerStaff', BUS_COMPANY_ANCHORS.registerStaff);
  checkAnchor('arrival:entry', BUS_COMPANY_ARRIVALS.entry.point);
  checkAnchor('pet:entry', BUS_COMPANY_ARRIVALS.entry.petPoint);
  checkAnchor('arrival:depot', BUS_COMPANY_ARRIVALS.depot.point);
  checkAnchor('pet:depot', BUS_COMPANY_ARRIVALS.depot.petPoint);
  for (const gate of BUS_COMPANY_DIRECTED_GATES) {
    if (gate.petWaitAnchor) checkAnchor(`petWait:${gate.id}`, gate.petWaitAnchor);
  }

  // 4) 路线可达
  const plan = (from: Vec2, to: Vec2, gateCheck?: ReturnType<BusCompanyGateCheckFactory>): string =>
    planApproachPath(grid, from, [to], { gateCheck }).status;
  const entry = BUS_COMPANY_ARRIVALS.entry.point;
  const byId = (id: BusCompanyPropId): BusCompanyPropDef => BUS_COMPANY_PROP_MAP.get(id)!;
  const customerGate = gateCheckFor?.({ actorKind: 'player', role: 'customer' });
  const staffGate = gateCheckFor?.({ actorKind: 'player', role: 'employee' });
  const petGate = gateCheckFor?.({ actorKind: 'pet' });
  const npcGate = gateCheckFor?.({ actorKind: 'npc', profile: 'npc_pedestrian', role: 'customer' });

  /** 顾客（不穿员工门）能到的地方 */
  const customerTargets: Array<[string, Vec2]> = [
    ['counterCustomer', BUS_COMPANY_ANCHORS.counterCustomer],
    ['card_display', byId('card_display').stands[0]],
    ['route_board', byId('route_board').stands[0]],
    ['timetable_board', byId('timetable_board').stands[0]],
    ['dispatch_board', byId('dispatch_board').stands[0]],
    ['exit_to_depot', byId('exit_to_depot').stands[0]],
    ...byId('waiting_bench_1').stands.map((pt, i): [string, Vec2] => [`waiting_bench_1[${i}]`, pt]),
    ...byId('waiting_bench_2').stands.map((pt, i): [string, Vec2] => [`waiting_bench_2[${i}]`, pt]),
  ];
  for (const [label, to] of customerTargets) {
    const status = plan(entry, to, customerGate);
    if (status === 'unreachable' || status === 'blocked') errors.push(`[customer-unreachable] ${label}: ${status}`);
  }
  // 顾客的排队路线：入口 → 3 号位 → 2 号位 → 1 号位 → 柜台前
  const queueWalk: Vec2[] = [entry, ...[...BUS_COMPANY_QUEUE_SPOTS].reverse().map((q) => ({ x: q.x, y: q.y })), BUS_COMPANY_ANCHORS.counterCustomer];
  for (let i = 1; i < queueWalk.length; i += 1) {
    const status = plan(queueWalk[i - 1], queueWalk[i], npcGate);
    if (status === 'unreachable' || status === 'blocked') errors.push(`[queue-route-broken] ${i}: ${status}`);
  }

  /** 员工（可过员工门）能到的地方 */
  const staffTargets: Array<[string, Vec2]> = [
    ['counterStaff', BUS_COMPANY_ANCHORS.counterStaff],
    ['registerStaff', BUS_COMPANY_ANCHORS.registerStaff],
    ['staff_locker', byId('staff_locker').stands[0]],
    ['staff_rest', byId('staff_rest').stands[0]],
    ['water_dispenser', byId('water_dispenser').stands[0]],
  ];
  for (const [label, to] of staffTargets) {
    const status = plan(entry, to, staffGate);
    if (status === 'unreachable' || status === 'blocked') errors.push(`[staff-unreachable] ${label}: ${status}`);
  }
  for (const [label, from, to] of [
    ['counter→locker', BUS_COMPANY_ANCHORS.counterStaff, byId('staff_locker').stands[0]],
    ['counter→rest', BUS_COMPANY_ANCHORS.counterStaff, byId('staff_rest').stands[0]],
    ['counter→water', BUS_COMPANY_ANCHORS.counterStaff, byId('water_dispenser').stands[0]],
    ['counter→register', BUS_COMPANY_ANCHORS.counterStaff, BUS_COMPANY_ANCHORS.registerStaff],
  ] as const) {
    const status = plan(from, to, staffGate);
    if (status === 'unreachable' || status === 'blocked') errors.push(`[staff-route-broken] ${label}: ${status}`);
  }

  // 5) 员工门：顾客和宠物被拦下（不是绕得过去），宠物在门外的等待位可以到
  if (gateCheckFor) {
    const locker = byId('staff_locker').stands[0];
    for (const [label, gate] of [['customer', customerGate], ['pet', petGate]] as const) {
      const status = plan(entry, locker, gate);
      if (status !== 'blocked') errors.push(`[gate-not-blocking] ${label} 到储物柜应当被员工门拦下，实际 ${status}`);
    }
    for (const gate of BUS_COMPANY_DIRECTED_GATES) {
      if (!gate.petWaitAnchor) continue;
      const status = plan(entry, gate.petWaitAnchor, petGate);
      if (status === 'unreachable' || status === 'blocked') errors.push(`[pet-wait-unreachable] ${status}`);
    }
  }

  return { ok: errors.length === 0, errors };
}
