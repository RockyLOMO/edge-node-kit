/**
 * 48 号：公交票卡、乘车与工作的权威契约（前后端共用；纯数据 + 纯函数，不依赖浏览器模块）。
 *
 * - 票价只用整数：现金每次 3 币；次数卡按整数总价购买（4 次 10 币 / 10 次 22 币 / 20 次 40 币）。
 *   UI 文案只用「次数 · 总价 · 立省」三个整数，不出现均价小数（1–2 年级尚未学小数）。
 * - 一角色一张可反复充次数的卡：不同套餐只是充次数，不复制卡实例；卡不失效，
 *   不允许负数 / 转让 / 兑换现金，最多 100 次；没有卡时为 null（老存档不变）。
 * - 乘车状态机：pending → reserved → paid → aboard → alighted，或 cancelled；一人同时最多 1 个 activeRide。
 * - 工作任务（售票 C01–C05、司机 D01–D02）的金额全部是整数；顾客现金不进入玩家钱包，工资单独入账。
 */

export type BusProductId = 'bus_cash_single' | 'bus_pass_4' | 'bus_pass_10' | 'bus_pass_20';
export type BusPassProductId = Exclude<BusProductId, 'bus_cash_single'>;

export interface BusProductDef {
  readonly id: BusProductId;
  readonly en: string;
  readonly zh: string;
  /** 次数（整数） */
  readonly rides: number;
  /** 总价（整数星光币） */
  readonly price: number;
  /** 相比每次付现金合计省下多少（整数） */
  readonly savedVsCash: number;
}

/** 现金单程票价 */
export const BUS_CASH_FARE = 3;
/** 卡内最多保留的次数 */
export const BUS_CARD_MAX_RIDES = 100;

export const BUS_PRODUCTS: readonly BusProductDef[] = [
  { id: 'bus_cash_single', en: 'Single Ticket', zh: '现金单程票', rides: 1, price: 3, savedVsCash: 0 },
  { id: 'bus_pass_4', en: 'Little Explorer', zh: '体验公交卡', rides: 4, price: 10, savedVsCash: 2 },
  { id: 'bus_pass_10', en: 'Happy Traveler', zh: '快乐公交卡', rides: 10, price: 22, savedVsCash: 8 },
  { id: 'bus_pass_20', en: 'Town Adventurer', zh: '小镇畅游卡', rides: 20, price: 40, savedVsCash: 20 },
];

export const BUS_PRODUCT_MAP: Readonly<Record<BusProductId, BusProductDef>> = Object.fromEntries(
  BUS_PRODUCTS.map((p) => [p.id, p]),
) as Record<BusProductId, BusProductDef>;

export function isBusPassProduct(id: unknown): id is BusPassProductId {
  return id === 'bus_pass_4' || id === 'bus_pass_10' || id === 'bus_pass_20';
}

/** 套餐文案：只用整数（次数 · 总价 · 立省），不出现均价小数 */
export function busOfferText(product: BusProductDef): { readonly en: string; readonly zh: string } {
  const rides = `${product.rides} ${product.rides === 1 ? 'ride' : 'rides'}`;
  const saveEn = product.savedVsCash > 0 ? ` (Save ${product.savedVsCash})` : '';
  const saveZh = product.savedVsCash > 0 ? `，立省 ${product.savedVsCash} 币` : '';
  return { en: `${rides} · ${product.price} coins${saveEn}`, zh: `${product.rides} 次 · ${product.price} 币${saveZh}` };
}

/** 充值是否合法：整数、正数、不超过上限 */
export function canTopUpBusCard(currentRides: number, add: number): boolean {
  return Number.isSafeInteger(currentRides) && Number.isSafeInteger(add) && currentRides >= 0 && add > 0 && currentRides + add <= BUS_CARD_MAX_RIDES;
}

export interface BusCardState {
  readonly cardId: string;
  /** 剩余次数（整数，0 仍保留卡，可充值） */
  readonly rides: number;
}

export type BusRideStatus = 'pending' | 'reserved' | 'paid' | 'aboard' | 'alighted' | 'cancelled';
export type BusPaymentMode = 'cash' | 'card';

export interface BusRideState {
  readonly rideId: string;
  readonly busId: string;
  readonly routeId: string;
  readonly fromStop: string;
  readonly toStop: string;
  readonly status: BusRideStatus;
  readonly paymentMode: BusPaymentMode | null;
  readonly createdAt: number;
}

export type BusWorkTaskId = 'C01' | 'C02' | 'C03' | 'C04' | 'C05' | 'D01' | 'D02';

export interface BusClerkTaskDef {
  readonly id: 'C01' | 'C02' | 'C03' | 'C04' | 'C05';
  readonly kind: 'cash_ticket' | 'sell_pass' | 'top_up';
  /** 顾客递来的整钱（币） */
  readonly tender: number;
  /** 应收（币） */
  readonly price: number;
  /** 找零（币）= tender − price */
  readonly change: number;
  /** 售票员工资（币） */
  readonly wage: number;
  /** 卖出的套餐（卖卡 / 充值时） */
  readonly productId: BusProductId | null;
  readonly rides: number;
}

export interface BusDriverTaskDef {
  readonly id: 'D01' | 'D02';
  readonly kind: 'drive_loop';
  readonly routeId: 'bus_1' | 'bus_2';
  /** 跑完一整圈并安全下客后的工资（币） */
  readonly wage: number;
}

export const BUS_CLERK_TASKS: readonly BusClerkTaskDef[] = [
  { id: 'C01', kind: 'cash_ticket', tender: 5, price: 3, change: 2, wage: 2, productId: 'bus_cash_single', rides: 1 },
  { id: 'C02', kind: 'sell_pass', tender: 20, price: 10, change: 10, wage: 3, productId: 'bus_pass_4', rides: 4 },
  { id: 'C03', kind: 'sell_pass', tender: 50, price: 22, change: 28, wage: 4, productId: 'bus_pass_10', rides: 10 },
  { id: 'C04', kind: 'sell_pass', tender: 50, price: 40, change: 10, wage: 4, productId: 'bus_pass_20', rides: 20 },
  { id: 'C05', kind: 'top_up', tender: 10, price: 10, change: 0, wage: 2, productId: 'bus_pass_4', rides: 4 },
];

export const BUS_DRIVER_TASKS: readonly BusDriverTaskDef[] = [
  { id: 'D01', kind: 'drive_loop', routeId: 'bus_1', wage: 8 },
  { id: 'D02', kind: 'drive_loop', routeId: 'bus_2', wage: 12 },
];

/** 每班最多可接的售票任务数 */
export const BUS_CLERK_TASKS_PER_SHIFT = 3;

/** 司机任务的末班接单截止（当地分钟数）：21:45 之后不再新接完整环线的司机班次 */
export const BUS_LAST_DRIVER_TASK_MINUTE = 21 * 60 + 45;

// ───────────────────── 48 号 §3.2 / §4.1 / §5 / §7：线路、车辆与时长（服务端权威校验的种子数据） ─────────────────────
//
// 这一段是「服务端能校验什么」的那部分数据：线路的站序、每条线的车辆、预约与任务时长、司机整圈的最短用时。
// 坐标、车道与车辆运动参数在 game/src/core/scene/bus_company/busContracts.ts；这里不复制坐标。
// 里程是按 48 §3.1 / §3.2 的道路与站点坐标估算的种子，M1 的车道编译器定稿后按实际环线长度校准。

export type BusRouteId = 'bus_1' | 'bus_2';
export type BusVehicleId = 'bus_101' | 'bus_102' | 'bus_201' | 'bus_202';
export type BusStopId =
  | 'bus_magic'
  | 'bus_market'
  | 'bus_plaza'
  | 'bus_bank'
  | 'bus_park'
  | 'bus_home_e'
  | 'bus_home_s'
  | 'bus_company';

export interface BusRouteDef {
  readonly id: BusRouteId;
  readonly en: string;
  readonly zh: string;
  /** 有序实际停靠站（循环）——执行契约，不得改变 */
  readonly stops: readonly BusStopId[];
  /** 跑这条线路的车辆 */
  readonly vehicles: readonly BusVehicleId[];
  /** 一整圈的里程（世界单位）：取 game/src/core/scene/bus_company/busRoutes.ts 按真实车道编译出来的环线长度（单测核对两者一致） */
  readonly loopLength: number;
  /**
   * 司机跑完一整圈的最短合法用时（毫秒）= 里程 ÷ 最高车速 + 每站最短停站。
   * 故意按最高车速而不是平均车速算：真实的圈只会更久，不会因为估算偏长被服务端误判为「过短」。
   */
  readonly minLoopMs: number;
}

/** 车辆最高车速（世界单位 / 秒），与 game/src/core/scene/bus_company/busContracts.ts 的 BUS_VEHICLE.vMax 同值 */
export const BUS_V_MAX = 260;
/** 每站最短停站（毫秒），与 BUS_VEHICLE.dwellMinMs 同值 */
export const BUS_STOP_DWELL_MIN_MS = 8_000;

function busRoute(
  id: BusRouteId,
  en: string,
  zh: string,
  stops: readonly BusStopId[],
  vehicles: readonly BusVehicleId[],
  loopLength: number,
): BusRouteDef {
  return {
    id,
    en,
    zh,
    stops,
    vehicles,
    loopLength,
    minLoopMs: Math.ceil(loopLength / BUS_V_MAX) * 1000 + stops.length * BUS_STOP_DWELL_MIN_MS,
  };
}

/** 48 §4.1 的两条循环线路（站序与车辆归属和 busContracts.ts 的 BUS_ROUTE_SEEDS / BUS_FLEET_SEEDS 一致） */
export const BUS_ROUTES: readonly BusRouteDef[] = [
  busRoute('bus_1', 'Town Loop', '生活环线', ['bus_magic', 'bus_market', 'bus_park', 'bus_bank', 'bus_plaza'], ['bus_101', 'bus_102'], 26_543),
  busRoute('bus_2', 'Home Loop', '居民通勤', ['bus_home_s', 'bus_company', 'bus_home_e', 'bus_plaza', 'bus_market'], ['bus_201', 'bus_202'], 29_898),
];

export const BUS_ROUTE_IDS: readonly BusRouteId[] = BUS_ROUTES.map((r) => r.id);

const BUS_ROUTE_MAP: Readonly<Record<BusRouteId, BusRouteDef>> = Object.fromEntries(
  BUS_ROUTES.map((r) => [r.id, r]),
) as Record<BusRouteId, BusRouteDef>;

/** 每条线路一整圈的最短合法用时（毫秒）：bus_1 = 103s + 5×8s = 143s；bus_2 = 115s + 5×8s = 155s（无阻碍实际约 181s / 200s） */
export const BUS_DRIVER_MIN_LOOP_MS: Readonly<Record<BusRouteId, number>> = Object.fromEntries(
  BUS_ROUTES.map((r) => [r.id, r.minLoopMs]),
) as Record<BusRouteId, number>;

export function busRouteById(id: unknown): BusRouteDef | null {
  return typeof id === 'string' ? (BUS_ROUTE_MAP[id as BusRouteId] ?? null) : null;
}

/** 这辆车属于哪条线路；不是已知的车辆返回 null */
export function busRouteOfVehicle(busId: unknown): BusRouteDef | null {
  if (typeof busId !== 'string') return null;
  return BUS_ROUTES.find((r) => (r.vehicles as readonly string[]).includes(busId)) ?? null;
}

/** 从 fromStop 之后起、按行驶顺序（循环）列出这条线路的其余各站；fromStop 不在线路上返回空数组 */
export function busStopsAfter(routeId: unknown, fromStop: unknown): readonly BusStopId[] {
  const route = busRouteById(routeId);
  if (!route) return [];
  const index = route.stops.indexOf(fromStop as BusStopId);
  if (index < 0) return [];
  return [...route.stops.slice(index + 1), ...route.stops.slice(0, index)];
}

/** 上车站与目的站是否构成一段合法的乘车：同一条线路，目的站在上车站之后的行驶顺序里（不是上车站本身） */
export function isBusRideLegValid(routeId: unknown, fromStop: unknown, toStop: unknown): boolean {
  return busStopsAfter(routeId, fromStop).includes(toStop as BusStopId);
}

/**
 * 司机是否按顺序停靠了整圈的全部站：每站恰好一次、顺序与线路一致。
 * 交接可以发生在环上任意一站（48 §11.4），所以接受从任意一站起的循环移位；跳站、重复、乱序都不通过。
 */
export function isBusDriverLoopValid(routeId: unknown, stopsServed: readonly string[]): boolean {
  const route = busRouteById(routeId);
  if (!route || stopsServed.length !== route.stops.length) return false;
  const first = route.stops.indexOf(stopsServed[0] as BusStopId);
  if (first < 0) return false;
  return stopsServed.every((stop, index) => stop === route.stops[(first + index) % route.stops.length]);
}

/** 座位预约的有效期（毫秒）：只在付款前保留，支付失败或过期即释放 */
export const BUS_RIDE_RESERVE_TTL_MS = 30_000;

/** 售票班次的交接时刻（当地分钟数）：07:00–14:30 早班，14:30–22:00 晚班 */
export const BUS_CLERK_SHIFT_CHANGE_MINUTE = 14 * 60 + 30;

/** 售票任务属于哪一班（dateKey 来自 localDateTime，按小镇时区） */
export function busClerkShiftKey(dateKey: string, minuteOfDay: number): string {
  return `${dateKey}#${minuteOfDay < BUS_CLERK_SHIFT_CHANGE_MINUTE ? 'am' : 'pm'}`;
}

/** 一张售票任务多久没交回就作废（顾客不会一直等；过期后不再占「每班 3 单」以外的名额，也不挡新任务） */
export const BUS_CLERK_TASK_TTL_MS = 15 * 60_000;
/** 一张司机任务多久没跑完就作废（与超市工单的 2 小时一致） */
export const BUS_DRIVER_TASK_TTL_MS = 2 * 3600_000;
