import { TOWN_BUS_STOPS, ROAD_CROSS_SECTION } from '../town/townLayout';
import { worldClock } from '../clock/worldClock';
/**
 * 48 号：公共交通的公共契约（纯类型 + 种子数据；零 DOM / 存档 / 网络依赖）。
 *
 * 这里只放「路线、站点、车辆、车库」的种子数据和路线编译器 / 车辆状态机的接口形状：
 * - 路线编译器（busRoutes.ts）把有向车道行程种子编译成沿真实车道的有向路线、每站的靠站位与进出车库路径，并做整车扫掠审计；
 * - 车辆状态机（busSim.ts）按同一份路线推进 4 辆车，主动避让行人 / 宠物 / 车辆；
 * - 场景（town.ts）、车内界面、司机模式、渲染器都只消费这两个模块的输出，不各自维护坐标或班次。
 * 票卡 / 乘车 / 工资的权威规则在 shared/bus_company/bus.ts，不在这里。
 */
import type { Vec2 } from '../../home/roomNav';
import type { TransitDoor } from '../transit/transitDoor';
import { toWorldPoint, type EntityTransform, type ResolvedWorldShape } from '../navigation/entityGeometry';

export type BusRouteId = 'bus_1' | 'bus_2';
export type BusAtDoor = Pick<BusVehicleState, 'id' | 'routeId' | 'atStop' | 'speed' | 'phase' | 'doorOpen' | 'x' | 'y' | 'heading'>;
/** 站台只提供真实候车者。日程、超时和人物投影归世界服务，车门、座位及乘降顺序归车辆。 */
export interface TransitParticipantPort {
  waitingRiders(): readonly { npcId: string; from: BusStopId; to: BusStopId; routeId: BusRouteId }[];
  approachBusDoor(npcId: string, bus: BusAtDoor): 'walking' | 'ready' | 'blocked';
  cancelBusApproach(busId: BusId): void;
  riderBoarded(npcId: string, busId: BusId): boolean;
  riderAlighted(npcId: string, stopId: BusStopId, landing?: Vec2): void;
  ridersDetached(rides?: readonly { npcId: string; stopId: BusStopId; remainingMs: number }[]): void;
}
export type BusId = 'bus_101' | 'bus_102' | 'bus_201' | 'bus_202';
export type BusStopId =
  | 'bus_magic'
  | 'bus_market'
  | 'bus_plaza'
  | 'bus_bank'
  | 'bus_park'
  | 'bus_home_e'
  | 'bus_home_s'
  | 'bus_company';

export interface BusStopSeed {
  readonly id: BusStopId;
  readonly en: string;
  readonly zh: string;
  /** 所在道路 id 与道路中心 y（八站全部东行、南侧上下车） */
  readonly roadId: string;
  readonly roadCenterY: number;
  /** 候车点（世界坐标） */
  readonly wait: Vec2;
  /** 站牌区域（与站牌 / 预留地锚点同源） */
  readonly sign: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
}

/** The town layout owns the land, approach and road. Service metadata only supplies bilingual names. */
const stopNames: Record<BusStopId, readonly [string, string]> = {
  bus_magic: ['Magic Street', '魔法街'], bus_market: ['Supermarket', '超市'],
  bus_plaza: ['Central Plaza', '中央广场'], bus_bank: ['Bank', '银行'], bus_park: ['Park', '公园'],
  bus_home_e: ['East Homes', '东部住宅'], bus_home_s: ['South Homes', '南部住宅'], bus_company: ['Bus Company', '公交公司'],
};
export const BUS_STOP_SEEDS: readonly BusStopSeed[] = TOWN_BUS_STOPS.map(stop => {
  const id = stop.id as BusStopId;
  const [en, zh] = stopNames[id];
  const section = ROAD_CROSS_SECTION.main;
  return { id, en, zh, roadId: stop.roadId, wait: stop.wait, sign: stop.rect,
    roadCenterY: stop.wait.y - section.vehicleHalf - section.curb - section.sidewalk / 2 };
});

export interface BusRouteSeed {
  readonly id: BusRouteId;
  readonly en: string;
  readonly zh: string;
  readonly color: string;
  /** 有序实际停靠站（循环）——执行契约，不得改变 */
  readonly stopOrder: readonly BusStopId[];
}

/** 48 §4.1 的两条循环线路 */
export const BUS_ROUTE_SEEDS: readonly BusRouteSeed[] = [
  { id: 'bus_1', en: 'Town Loop', zh: '生活环线', color: '#80C9B3', stopOrder: ['bus_magic', 'bus_market', 'bus_park', 'bus_bank', 'bus_plaza'] },
  { id: 'bus_2', en: 'Home Loop', zh: '居民通勤', color: '#F4B781', stopOrder: ['bus_home_s', 'bus_company', 'bus_home_e', 'bus_plaza', 'bus_market'] },
];

// ───────────────────── 有向车道行程种子 ─────────────────────

/**
 * 一段行程的端点。
 * - junction：townLayout.ts 的 TOWN_JUNCTIONS id（路口中心）；
 * - stop：某一站（取它在车道上的停靠位置）；
 * - depotGate：车库出入口（世界坐标见 BUS_DEPOT_SEED.gate）；
 * - terminal：道路尽头的回车区（south_turn）。
 */
export type BusLegEnd =
  | { readonly junction: string }
  | { readonly stop: BusStopId }
  | { readonly depotGate: true }
  | { readonly terminal: 'south_turn' };

export interface BusLegSeed {
  /** TOWN_ROADS 的链 id；'ring' 表示中央环路 */
  readonly road: string;
  /** +1 = 沿链的采样点顺序行驶，-1 = 逆着采样点顺序 */
  readonly dir: 1 | -1;
  /** 起点；省略 = 接着上一段（一组行程的第一段省略时从车库出入口出发） */
  readonly from?: BusLegEnd;
  readonly to: BusLegEnd;
  /**
   * 在 to 处进入下一段时拐的方向（决定转角半径与是否合法）：right / left / straight；
   * loop = 在回车区里调头；一段行程的最后一段不写。
   */
  readonly turn?: 'right' | 'left' | 'straight' | 'loop';
}

/**
 * 两条环线的有向车道行程（48 §4.1 的「约束经由点」落成路口级的数据）。
 * 全程右侧通行：车道 = 道路中心线向行驶方向右侧偏移 BUS_LANE_OFFSET；站序不变、不逆行、不穿越人行区。
 * 'ring' 的 from 与 to 都是 j_ring_east：从东臂驶入、按右侧通行绕行 nearly 一整圈、再从东臂驶出（调头进环岛是合法的环路绕行）。
 */
export const BUS_LOOP_LEG_SEEDS: Readonly<Record<BusRouteId, readonly BusLegSeed[]>> = {
  // magic → market →（外圈东侧、底街、西街）→ south 东行 → park → bank →（左转外圈东街北上、左转中街西行）→ 环岛 → plaza
  // →（右转外圈东街南行、右转 south 西行、右转外圈西街北上、西北角）→ 北街东行回到 magic
  bus_1: [
    { road: 'outer', dir: 1, from: { stop: 'bus_magic' }, to: { junction: 'j_south_west' }, turn: 'right' },
    { road: 'south', dir: 1, to: { junction: 'j_south_east' }, turn: 'left' },
    { road: 'outer', dir: -1, to: { junction: 'j_middle_east' }, turn: 'left' },
    { road: 'middle_e', dir: -1, to: { junction: 'j_ring_east' }, turn: 'right' },
    { road: 'ring', dir: -1, from: { junction: 'j_ring_east' }, to: { junction: 'j_ring_east' }, turn: 'right' },
    { road: 'middle_e', dir: 1, from: { junction: 'j_ring_east' }, to: { junction: 'j_middle_east' }, turn: 'right' },
    { road: 'outer', dir: 1, to: { junction: 'j_south_east' }, turn: 'right' },
    // 沿原车道直行经过回库分岔点，营业环线不改变方向或停靠。
    { road: 'south', dir: -1, to: { junction: 'j_south_center' }, turn: 'straight' },
    { road: 'south', dir: -1, to: { junction: 'j_south_west' }, turn: 'right' },
    { road: 'outer', dir: 1, to: { stop: 'bus_magic' } },
  ],
  // home_s → company →（左转东环西侧北上、右转 east_south 东行）→ home_e →（左转东环东侧北上、右转中街西行）→ 环岛 → plaza
  // →（右转外圈东街南行、右转 south 西行、右转外圈西街北上、西北角）→ 北街东行 → market
  // →（东北角、外圈东街南行、东南角、底街西行、左转 south_link 南行、左转南住宅街东行）→ home_s
  // 注：东环路东段北行到 j_east_mid_e 后是左转进中街西行（北行 → 西行），不是右转。
  bus_2: [
    { road: 'south_residential', dir: 1, from: { stop: 'bus_home_s' }, to: { junction: 'j_res_east' }, turn: 'left' },
    { road: 'east_outer', dir: 1, to: { junction: 'j_east_south_w' }, turn: 'right' },
    { road: 'east_south', dir: 1, to: { junction: 'j_east_south_e' }, turn: 'left' },
    { road: 'east_outer', dir: -1, to: { junction: 'j_east_mid_e' }, turn: 'left' },
    { road: 'middle_e', dir: -1, to: { junction: 'j_ring_east' }, turn: 'right' },
    { road: 'ring', dir: -1, from: { junction: 'j_ring_east' }, to: { junction: 'j_ring_east' }, turn: 'right' },
    { road: 'middle_e', dir: 1, from: { junction: 'j_ring_east' }, to: { junction: 'j_middle_east' }, turn: 'right' },
    { road: 'outer', dir: 1, to: { junction: 'j_south_east' }, turn: 'right' },
    { road: 'south', dir: -1, to: { junction: 'j_south_west' }, turn: 'right' },
    { road: 'outer', dir: 1, to: { stop: 'bus_market' }, turn: 'straight' },
    { road: 'outer', dir: 1, to: { junction: 'j_bottom_center' }, turn: 'left' },
    { road: 'south_link', dir: 1, to: { junction: 'j_res_center' }, turn: 'left' },
    { road: 'south_residential', dir: 1, to: { stop: 'bus_home_s' } },
  ],
};

/** 出库：从车库出入口沿真实车行面开到首站（第一圈从车库发车） */
export const BUS_DEPOT_OUT_LEG_SEEDS: Readonly<Record<BusRouteId, readonly BusLegSeed[]>> = {
  bus_1: [
    { road: 'south_residential', dir: -1, from: { depotGate: true }, to: { junction: 'j_res_center' }, turn: 'right' },
    { road: 'south_link', dir: -1, to: { junction: 'j_bottom_center' }, turn: 'left' },
    { road: 'outer', dir: 1, to: { stop: 'bus_magic' } },
  ],
  bus_2: [
    { road: 'south_residential', dir: -1, from: { depotGate: true }, to: { terminal: 'south_turn' }, turn: 'loop' },
    { road: 'south_residential', dir: 1, from: { terminal: 'south_turn' }, to: { stop: 'bus_home_s' } },
  ],
};

/**
 * 回库：从环线上的回收点离开环线、沿真实车行面回到车库出入口。
 * bus_1 在 j_south_center 离开环线（plaza 之后、magic 之前）；bus_2 在 bus_company 站之后直接进车库。
 */
export const BUS_DEPOT_IN_LEG_SEEDS: Readonly<Record<BusRouteId, readonly BusLegSeed[]>> = {
  bus_1: [
    { road: 'center_s', dir: 1, from: { junction: 'j_south_center' }, to: { junction: 'j_bottom_center' }, turn: 'straight' },
    { road: 'south_link', dir: 1, to: { junction: 'j_res_center' }, turn: 'left' },
    { road: 'south_residential', dir: 1, to: { depotGate: true } },
  ],
  bus_2: [{ road: 'south_residential', dir: 1, from: { stop: 'bus_company' }, to: { depotGate: true } }],
};

// ───────────────────── 路线编译器输出（busRoutes.ts 实现） ─────────────────────

/** 路径上的一点：位置 + 朝向（弧度，屏幕坐标 y 向下；0 = 正东，π/2 = 正南） */
export interface BusPathPoint extends Vec2 {
  readonly heading: number;
}

/** 一条采样好的行驶路径（相邻点 ≤ 6 单位），按弧长 s 取位置 */
export interface BusPath {
  /** 'bus_1.loop' / 'bus_1.depotOut' / 'bus_1.depotIn' / 'yard.slotOut.0' … */
  readonly id: string;
  readonly pts: readonly Vec2[];
  /** cum[i] = 第 i 个点的累计弧长，cum[0] = 0 */
  readonly cum: readonly number[];
  readonly length: number;
  readonly closed: boolean;
  /** 沿路径 s 处的位置与朝向（closed 的路径 s 自动回绕） */
  pointAt(s: number): BusPathPoint;
  /** s 处的限速：直道 BUS_VEHICLE.vMax、弯道 / 环岛 / 回车区 vCurve、车库与进出库 vDepot */
  limitAt(s: number): number;
}

export interface CompiledBusStop {
  readonly id: BusStopId;
  readonly en: string;
  readonly zh: string;
  readonly wait: Vec2;
  readonly queue: readonly [Vec2, Vec2, Vec2];
  /** 上车等候位（与候车队列同一条可走人行道） */
  readonly boarding: Vec2;
  /** 下车着陆位（同一门前与上车位错开） */
  readonly alight: Vec2;
  /** 车辆停稳时车身中心所在的车道点 */
  readonly stopS: Vec2;
  /** 车辆停稳时前门的世界坐标 */
  readonly door: Vec2;
}

export type BusLegKind = 'lane' | 'turn' | 'ring' | 'terminal' | 'depot' | 'yard';

export interface CompiledBusLeg {
  readonly roadId: string;
  readonly dir: 1 | -1;
  readonly kind: BusLegKind;
  readonly length: number;
  readonly turn?: 'right' | 'left' | 'straight' | 'loop';
}

export interface BusRouteAudit {
  readonly ok: boolean;
  readonly problems: readonly string[];
  /** 全程最小转弯半径 */
  readonly minRadius: number;
  /** 相邻采样点之间的最大间距 */
  readonly maxGap: number;
  /** 整车包络是否全程落在车行面（或车库 / 出入口连接道）之内 */
  readonly swept: boolean;
}

export interface CompiledBusRoute {
  readonly id: BusRouteId;
  readonly en: string;
  readonly zh: string;
  readonly color: string;
  readonly stopOrder: readonly BusStopId[];
  /** 闭合环线；s = 0 在首站的停靠位置 */
  readonly loop: BusPath;
  /** 无阻碍跑完一圈的用时（按限速行驶 + 每站 dwellMinMs） */
  readonly loopTravelMs: number;
  /** 各站在环线上的位置（与 stopOrder 同序） */
  readonly stops: ReadonlyArray<{ readonly stopId: BusStopId; readonly s: number }>;
  /** 从车库车位开出去并沿真实车行面到首站（终点 = 环线 s 0） */
  readonly depotOut: BusPath;
  /** 从环线上 depotInFromS 离开、沿真实车行面回到车位 */
  readonly depotIn: BusPath;
  readonly depotInFromS: number;
  readonly legs: readonly CompiledBusLeg[];
  readonly audit: BusRouteAudit;
}

/** 路口 / 汇入冲突区：不同线路（或同一道路的对向）在半径 r 内相交的地方 */
export interface BusConflictZone {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly r: number;
}

export interface CompiledBusDepot {
  readonly gate: Vec2;
  readonly aisleY: number;
  readonly slots: ReadonlyArray<{ readonly x: number; readonly y: number; readonly heading: number }>;
  /** 车位 → 出入口（车头朝南开出） */
  slotOut(slot: number): BusPath;
  /** 出入口 → 车位（车头朝南倒进车位：移动方向与朝向相反） */
  slotIn(slot: number): BusPath;
  /** 出入口与道路之间的连接道矩形（扫掠审计里算作可行驶） */
  readonly driveway: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
}

export interface BusNetwork {
  readonly laneOffset: number;
  readonly routes: Readonly<Record<BusRouteId, CompiledBusRoute>>;
  readonly stops: Readonly<Record<BusStopId, CompiledBusStop>>;
  readonly depot: CompiledBusDepot;
  readonly zones: readonly BusConflictZone[];
  readonly gateZone: BusConflictZone;
}

export interface BusFleetSeed {
  readonly id: BusId;
  readonly route: BusRouteId;
  /** 主色 */
  readonly color: string;
  /** 初始发车时间（当地分钟数） */
  readonly departMinute: number;
  /** 在车库的车位序号（0–3） */
  readonly depotSlot: 0 | 1 | 2 | 3;
}

export const BUS_FLEET_SEEDS: readonly BusFleetSeed[] = [
  { id: 'bus_101', route: 'bus_1', color: '#80C9B3', departMinute: 7 * 60, depotSlot: 0 },
  { id: 'bus_102', route: 'bus_1', color: '#8BBDE6', departMinute: 7 * 60 + 3, depotSlot: 1 },
  { id: 'bus_201', route: 'bus_2', color: '#F4B781', departMinute: 7 * 60 + 1, depotSlot: 2 },
  { id: 'bus_202', route: 'bus_2', color: '#F4A6C1', departMinute: 7 * 60 + 4, depotSlot: 3 },
];

/**
 * 营业时间与末班（当地分钟数）：营业时段 = shared/clock/worldSchedule.ts 的 VENUE_HOURS.bus_company（07:00–22:00），
 * 司机末班截止 = BUS_DRIVER_SHIFT_CUTOFF（21:45，之后不再新接完整环线的司机班次）。
 * 59 号 §5.2（H-SOURCE）：营业时间只在 shared 写一份，这里派生，不再手抄；shared/bus_company/bus.ts 的
 * BUS_LAST_DRIVER_TASK_MINUTE 是有意保留的同值孪生（shared 模块互不 import，game-server/tests/service/doc59ServiceLifecycle.test.ts 核对一致）。
 */
export const BUS_SERVICE = {
  get openMinute() { return worldClock.settings.hours.bus_company.openMinute; },
  get closeMinute() { return worldClock.settings.hours.bus_company.closeMinute; },
  get lastDriverTaskMinute() { return worldClock.settings.driver.cutoff; },
} as const;

const BUS_LENGTH = 254;

/** 车库南接住宅街。竖向车位每侧留 6u、驾驶员经车身右侧同一扇门进出，南边通道留给 S 弯。 */
export const BUS_DEPOT_SEED = {
  x0: 3950,
  y0: 3345,
  x1: 4430,
  y1: 3935,
  gate: { x: 4210, y: 3935 },
  aisleY: 3771,
  slots: [
    { x: 4024, y: 3486 },
    { x: 4134, y: 3486 },
    { x: 4244, y: 3486 },
    { x: 4354, y: 3486 },
  ] as const,
  slotWidth: 82,
  slotLength: BUS_LENGTH + 12,
} as const;

/** 长宽是道路上刚性车身的占地，高度是垂直立面。局部 +x 为车头，+y 为右方；前轮与驾驶室占据门前一段。 */
export const BUS_VEHICLE = {
  length: BUS_LENGTH,
  width: 58,
  height: 150,
  door: { x: BUS_LENGTH / 2 - 77, width: 50, height: 114 },
  vMax: 260,
  vCurve: 120,
  vDepot: 50,
  accel: 100,
  serviceBrake: 240,
  margin: 24,
  dtMaxMs: 50,
  /**
   * 停站停留：没人上下车时停满 8 秒就关门；车门被按住（有人在付款、有人在选目的站）时延长到 45 秒——
   * 够孩子看清目的站、选现金还是刷卡；dwellMaxMs 是玩家司机一直不关门时让到站乘客自动下车的时限。
   */
  dwellMinMs: 8000,
  dwellMaxMs: 15000,
  dwellHoldMaxMs: 45_000,
  /** 停车容差：自动对准后 ≤ 4u；玩家手动触发时由系统平滑对准 */
  stopTolerance: 4,
  /** 行人 / 宠物离开冲突区后连续多久再起步 */
  clearMs: 1000,
  seats: 8,
} as const;

function busTransform(pose: BusPathPoint): EntityTransform {
  return { x: pose.x, y: pose.y, rotation: pose.heading * 180 / Math.PI, scaleX: 1, scaleY: 1 };
}

/** 整车地面矩形，按实际连续航向投影。立面高度不计入行车扫掠。 */
export function busBodyAt(pose: BusPathPoint, clearance = 0): Extract<ResolvedWorldShape, { kind: 'polygon' }> {
  const t = busTransform(pose);
  const x = BUS_VEHICLE.length / 2 + clearance;
  const y = BUS_VEHICLE.width / 2 + clearance;
  return { kind: 'polygon', points: [
    toWorldPoint({ x, y }, t), toWorldPoint({ x: -x, y }, t),
    toWorldPoint({ x: -x, y: -y }, t), toWorldPoint({ x, y: -y }, t),
  ] };
}

/** 乘客与司机共用右前门。额外净距沿车身外法线量取，随真实朝向转动。 */
export function busDoorAt(vehicle: Pick<BusVehicleState, 'x' | 'y' | 'heading'>, clearance = 0): Vec2 {
  return toWorldPoint({ x: BUS_VEHICLE.door.x, y: BUS_VEHICLE.width / 2 + clearance }, busTransform(vehicle));
}

/** The live vehicle and the compiled eastbound station must agree on the same door. */
export function boardingDoor(bus: BusAtDoor, stop: { id: string } & Pick<CompiledBusStop, 'stopS' | 'boarding' | 'alight' | 'wait' | 'queue'>): TransitDoor | null {
  if (bus.phase !== 'boarding' || !bus.doorOpen || bus.speed !== 0 || bus.atStop !== stop.id) return null;
  const threshold = busDoorAt(bus);
  const expected = busDoorAt({ ...stop.stopS, heading: 0 });
  const tolerance = BUS_VEHICLE.stopTolerance;
  return Math.hypot(threshold.x - expected.x, threshold.y - expected.y) <= tolerance
    ? { threshold, boarding: stop.boarding, tolerance, refuges: [stop.alight, stop.wait, ...stop.queue] } : null;
}

/** 同一条线路相邻两班车的最小发车间隔（毫秒）；环线用时的一半更大时取更大的 */
export const BUS_MIN_HEADWAY_MS = 180_000;

export type BusPhase = 'parked' | 'ready' | 'cruise' | 'slow' | 'stopped' | 'approach' | 'boarding' | 'depart' | 'returning';

export interface BusVehicleState {
  readonly id: BusId;
  readonly routeId: BusRouteId;
  readonly color: string;
  phase: BusPhase;
  /** 沿当前路径（环线 / 出库 / 回库）的累计里程（世界单位） */
  s: number;
  speed: number;
  x: number;
  y: number;
  /** 车身朝向（弧度，行驶方向；屏幕坐标 y 向下） */
  heading: number;
  doorOpen: boolean;
  braking: boolean;
  atStop: BusStopId | null;
  nextStop: BusStopId | null;
  dwellLeftMs: number;
  /** 车上的乘车记录 id（≤ 8 座） */
  riders: string[];
  /** npc = 自动驾驶；player = 玩家在驾驶座（公共安全控制器照常生效） */
  driver: 'npc' | 'player';
  /** 已被要求回库交接给玩家司机：完成当前乘客的送达后离开环线回库，在车位上以 ready 等待 */
  handover: boolean;
}

export type BusSimEvent =
  | { readonly type: 'arrive'; readonly busId: BusId; readonly stopId: BusStopId }
  | { readonly type: 'doors_open'; readonly busId: BusId; readonly stopId: BusStopId }
  | { readonly type: 'doors_close'; readonly busId: BusId; readonly stopId: BusStopId }
  | { readonly type: 'depart'; readonly busId: BusId; readonly stopId: BusStopId }
  | { readonly type: 'yield'; readonly busId: BusId; readonly reason: 'pedestrian' | 'pet' | 'npc' | 'vehicle' | 'junction' | 'gate' }
  | { readonly type: 'resume'; readonly busId: BusId }
  | { readonly type: 'loop_complete'; readonly busId: BusId; readonly driver: 'npc' | 'player' }
  | { readonly type: 'stop_missed'; readonly busId: BusId; readonly stopId: BusStopId }
  | { readonly type: 'auto_alight'; readonly busId: BusId; readonly stopId: BusStopId; readonly riderId: string }
  | { readonly type: 'park'; readonly busId: BusId; readonly slot: number }
  | { readonly type: 'handover_ready'; readonly busId: BusId; readonly slot: number };

export type BusDriverCommand = 'start' | 'stop_at_station' | 'open_door' | 'close_door' | 'depart';

export interface BusSimActor {
  readonly x: number;
  readonly y: number;
  readonly kind: 'player' | 'pet' | 'npc';
}

/** Probe during dwell, then recheck and allocate before any automatic seat release. */
export type BusLandingGuard = (bus: BusVehicleState, riderId: string, commit: boolean, nearby: boolean) => boolean;

/** 司机命令的结果；ok=false 时 reason 说明原因（门没关、前方有人、不在站点……） */
export interface BusCommandResult {
  readonly ok: boolean;
  readonly reason?: string;
}

/**
 * 车辆模拟的唯一接口：场景每帧调用 step()，把附近的行人 / 宠物 / 居民位置传进来，
 * 状态机自己完成限速、礼让、停站、开关门、回库；司机模式通过 command() 下达意图，防碰撞守卫不可被覆盖。
 */
export interface BusSim {
  readonly vehicles: readonly BusVehicleState[];
  setLandingGuard(guard: BusLandingGuard | null): void;
  /** 设置当前当地时刻（Unix 毫秒），决定是否在营运时段、首末班 */
  setNow(nowMs: number): void;
  /** 按绝对时间重算初始位置（进场景时用一次）：发车前 / 收车后在车位上，否则在环线上的时刻表位置 */
  reset(nowMs: number): void;
  /** 推进 dtMs（内部按 ≤ 50 毫秒子步；单次超过 250 毫秒只按 250 毫秒走），返回这一帧发生的事件 */
  step(dtMs: number, actors: readonly BusSimActor[]): BusSimEvent[];
  command(busId: BusId, cmd: BusDriverCommand): BusCommandResult;
  vehicle(busId: BusId): BusVehicleState | undefined;
  /** 玩家接管 / 交还给自动驾驶：只在车停稳（停站中、车库里 ready 或 parked）时生效 */
  setDriver(busId: BusId, driver: 'npc' | 'player'): BusCommandResult;
  /** 乘客上车：必须停站开门、营运时段内、还有座位（≤ 8） */
  board(busId: BusId, riderId: string): BusCommandResult;
  /** 乘客下车：必须在停站开门时；目的地到了会在停留结束时自动下车 */
  alight(busId: BusId, riderId: string): BusCommandResult;
  canBoard(busId: BusId, stopId: BusStopId): BusCommandResult;
  setRiderDestination(busId: BusId, riderId: string, stopId: BusStopId, exit?: 'open' | 'dwell'): BusCommandResult;
  /** 按当前状态估算到某站的用时；这辆车不到这一站时为 null */
  etaMs(busId: BusId, stopId: BusStopId): number | null;
  /** 某站各线路下一班到站时间，按用时升序 */
  nextArrivals(stopId: BusStopId): Array<{ readonly busId: BusId; readonly routeId: BusRouteId; readonly etaMs: number }>;
  isServiceOpen(): boolean;
  riderBus(riderId: string): BusId | null;
  /** 要求这辆车回库交给玩家司机：不再接新乘客，把车上的人送到目的站后回库，在车位上以 ready 等待 */
  requestDepotHandover(busId: BusId): BusCommandResult;
  /** 回库交接还要多久（已在车位上为 0） */
  busHandoverEtaMs(busId: BusId): number | null;
}
