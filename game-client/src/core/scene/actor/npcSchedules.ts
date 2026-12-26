/**
 * 居民日程数据：25 位实名居民的全天时刻表与银行匿名来客模板。
 *
 * 规则（§5.4 / §9.2 / §14.3）：
 * - 每条日程的 start 是「到达第一站并开始活动的当地时刻」，系统按路程与真实步速提前出发；
 * - 锚点只引用 worldAnchors 的稳定 ID；跨地图用 `map` 切换，系统经成对门户过门；
 * - 入座写 `bench` + `seat`（1 / 2），并给出 `fallback`：座位被玩家或别的居民占着时退到这个站位，
 *   不会两个人重叠站在同一像素；每张长椅的两个座位都是独立 ID；
 * - 时刻全部是现实时间（Asia/Shanghai），首版每天一致；夜间与清晨居民都在自己家里
 *   （43 号 §4.3 的 25 户住宅：出门从自家门淡入，回家走到自家门口淡出进屋，不在地图边缘消失）。
 * 这里只有数据：怎么走、何时出发、被玩家叫住怎么办，都在 npcRuntime.ts 里统一执行。
 */
import { VENUE_HOURS, isShopId, isShopOpenAt, type ShopHoursTable } from '../../../../../shared/clock/worldSchedule';
import type { FacingDir } from '../../types';
import type { BusRouteId, BusStopId } from '../bus_company/busContracts';
import type { ActorPassProfile } from '../mapRegistry';
import { homeUnitOf, type HomeUnit } from '../town/townHomes';

export type NpcActivityId =
  | 'greet' // 面向路人 / 玩家，招手问候
  | 'observe' // 面向目标短停观看
  | 'sit' // 长椅落座休息
  | 'rest' // 站着休息 / 喝水
  | 'work' // 在岗待客
  | 'garden_care' // 浇花护理
  | 'clean' // 整理清洁
  | 'patrol' // 巡查
  | 'browse' // 逛货架
  | 'queue' // 排队等候
  | 'serve' // 在柜台前办业务
  | 'stock' // 补货表演
  | 'food_service' // 餐饮区服务
  | 'wait' // 在门口等候（同门进屋排队，43 号 §14.2）
  | 'leave'; // 走向离场点

export interface ScheduleStop {
  /** 站位锚点 ID（见 worldAnchors） */
  at: string;
  /** 锚点所在地图；与上一站不同即经成对门户过门。省略 = 沿用上一站的地图 */
  map?: string;
  activity: NpcActivityId;
  /** 停留秒数；省略 / 0 = 一直停到该时段被打断（下一时段出发） */
  dwell?: number;
  /** 入座：先站到长椅前，再坐到第 seat 座 */
  bench?: string;
  seat?: 1 | 2;
  /** 座位被占时的退路（非排他的站位） */
  fallback?: string;
  facing?: FacingDir;
}

export interface ScheduleEntry {
  id: string;
  /** 到达第一站的当地分钟数（0..1439） */
  start: number;
  /**
   * start 的含义（43 号 §5.4）：省略 = 「到达第一站并开始活动」的当地分钟数（按路程提前出发）；
   * true = 「动身」的当地分钟数（回家 / 午休：到门时刻 = start + 实际路程）。
   */
  readonly departAt?: boolean;
  /** 这一段从哪里出发（省略 = 接着上一段的位置）；临时借调的居民用它指定起点 */
  from?: { readonly mapId: string; readonly anchorId: string };
  stops: readonly ScheduleStop[];
  /** 非职员预约来访。打烊时只走到室外等候点。 */
  visit?: { shop: keyof ShopHoursTable; openAt?: number; closedStops: readonly ScheduleStop[] };
  /** 动态路线配置 ID（66 号：例如 'restock' 补货班次）；按配置执行这一段，不靠人名或班次前缀 */
  readonly routineId?: string;
  /** An optional real ride. The walking stops remain the offline/no-service itinerary. */
  readonly transit?: { readonly from: BusStopId; readonly to: BusStopId; readonly routeId: BusRouteId };
  /** 居民手册 / 联系人里的一句话说明 */
  noteEn: string;
  noteZh: string;
}

export interface NpcSchedule {
  readonly npcId: string;
  /**
   * 住宅外门锚点（43 号 §4.3：res_<npcId>_door，公寓 14 户共用 res_apartment_door）：
   * 每天从这里出门、回到这里；「在家」是逻辑位置 homeUnitId，没有可进入的室内地图。
   */
  readonly homeExit: string;
  /** 住宅单元 ID（home_<npcId>）；匿名来客为空 */
  readonly homeUnitId?: string;
  /** 公寓单元号（101–503）：同一扇门里的各户按单元号错峰出门（43 号 §14.2）；独栋 / 双户没有 */
  readonly homeUnitNo?: string;
  /** 正常步速（世界单位 / 秒）；主角步行 108 */
  readonly walkSpeed: number;
  readonly idleCircuit?: { mapId: string; after: number; activity: NpcActivityId; stops: readonly ScheduleStop[] };
  readonly entries: readonly ScheduleEntry[];
  /** 在班时段里穿职业制服 */
  readonly duty?: { readonly mapId: string; readonly from: number; readonly to: number };
}

const t = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

export const stop = (at: string, activity: NpcActivityId, extra: Partial<ScheduleStop> = {}): ScheduleStop => ({ at, activity, ...extra });
/** 长椅落座：经长椅前的站位坐到第 seat 座；dwell 是坐多久（秒），之后起身继续下一站 */
const sit = (bench: string, seat: 1 | 2, fallback: string, dwell = 0): ScheduleStop => ({ at: `${bench}_approach`, activity: 'sit', bench, seat, fallback, dwell });

// ───────────────────── 小镇固定路线（模板，按时刻复用） ─────────────────────

/** T01 环广场巡查 */
const T01_PLAZA_PATROL: readonly ScheduleStop[] = [
  stop('t_plaza_n', 'observe', { dwell: 6, facing: 'down' }),
  stop('t_plaza_e', 'observe', { dwell: 6, facing: 'left' }),
  stop('t_plaza_s', 'observe', { dwell: 6, facing: 'up' }),
  stop('t_plaza_w', 'observe', { dwell: 6, facing: 'right' }),
  stop('t_mayor', 'greet', { facing: 'down' }),
];
// 店主在门口当班时（Anna 在美妆店、Ethan 在甜品店），路过的人不在同一处停留：
// 同一时刻两个人不能重叠站在同一个锚点，单测逐 10 秒审计。

/** T02 住宅魔法街（skipSalon：美妆店门口已有人当班） */
const t02 = (skipSalon: boolean): readonly ScheduleStop[] => [
  stop('door_home', 'observe', { dwell: 10 }),
  ...(skipSalon ? [] : [stop('door_theatre_preview', 'observe', { dwell: 10 })]),
  stop('door_hair_salon', 'observe', { dwell: 10 }),
  stop('door_english', 'observe', { dwell: 10 }),
  stop('t_pocket_flower', 'observe', { facing: 'up' }),
];
const T02_HOME_MAGIC: readonly ScheduleStop[] = t02(false);
/** T03 商业甜品街（skipBakery：甜品店门口已有人当班） */
const t03 = (skipBakery: boolean): readonly ScheduleStop[] => [
  stop('door_supermarket', 'observe', { dwell: 10 }),
  ...(skipBakery ? [] : [stop('door_bakery', 'observe', { dwell: 10 })]),
  stop('door_boutique', 'observe', { dwell: 10 }),
  stop('door_shop', 'observe', { dwell: 10 }),
  stop('t_market_rest', 'observe', { facing: 'up' }),
];
/** T04 花园公园（skipParkBench：公园长椅旁已有人） */
const t04 = (skipParkBench: boolean): readonly ScheduleStop[] => [
  stop('door_garden', 'observe', { dwell: 10 }),
  stop('door_petpark', 'observe', { dwell: 10 }),
  ...(skipParkBench ? [] : [stop('t_park_bench', 'observe', { dwell: 10, facing: 'up' })]),
  stop('t_duck_view', 'observe', { facing: 'down' }),
];
/** T05 公共街区 */
const T05_CIVIC_WALK: readonly ScheduleStop[] = [
  stop('door_bank', 'observe', { dwell: 10 }),
  stop('door_library', 'observe', { dwell: 10 }),
  stop('door_jewel', 'observe', { dwell: 10 }),
  stop('door_adventure', 'observe', { dwell: 10 }),
  stop('t_bank_rest', 'observe', { facing: 'up' }),
];
/** T13 傍晚环广场散步的环形段：南 → 东 → 北 → 西，每处看 20 秒 */
const T13_EVENING_RING: readonly ScheduleStop[] = [
  stop('t_plaza_s', 'observe', { dwell: 20, facing: 'up' }),
  stop('t_plaza_e', 'observe', { dwell: 20, facing: 'left' }),
  stop('t_plaza_n', 'observe', { dwell: 20, facing: 'down' }),
  stop('t_plaza_w', 'observe', { dwell: 20, facing: 'right' }),
];
const rotate = <T>(list: readonly T[], offset: number): T[] => [...list.slice(offset % list.length), ...list.slice(0, offset % list.length)];
/**
 * T13 傍晚散步：沿环道走一圈（phase 决定从环道哪一处进入——同一时刻出发的几位居民由此错开，
 * 不会叠成一列齐步走），最后到各自的长椅坐下。
 */
const evening = (bench: string, seat: 1 | 2, fallback: string, phase: number): readonly ScheduleStop[] => [
  ...rotate(T13_EVENING_RING, phase),
  sit(bench, seat, fallback),
];
/**
 * 「回自己家」站点的占位符（43 号 T11 / T12）：只许写在回家条目的最后一站，
 * resident() 会把它换成这位居民自己的外门（townHomes 的 HomeUnit），这里不手写任何门锚点。
 * 走到门口淡出进屋；「在家」是逻辑位置 home_<npcId>，没有可进入的室内地图。
 */
const HOME = '$home';
/**
 * 回家（T11；午休同理）：start 是动身的当地时刻（43 号 §5.4：回家时刻为结束前一活动并启程），
 * 到门时刻 = start + 实际路程。before 是进屋之前的顺路停留（例：自家门前长椅坐一会儿）。
 */
const goHome = (id: string, at: string, noteEn: string, noteZh: string, before: readonly ScheduleStop[] = []): ScheduleEntry => ({
  id, start: t(at), departAt: true, stops: [...before, stop(HOME, 'leave', { map: 'town' })], noteEn, noteZh,
});
/**
 * 回家前在自家门前那张长椅上坐半分钟（用户 2026-12-10 认可：只要不影响表定时刻与零告警，可以保留）。
 * 用的是 43 号新区的长椅：北排 / 中排 / 南住宅街各一张。
 */
const homeBench = (bench: string, seat: 1 | 2): ScheduleStop => sit(bench, seat, `${bench}_approach`, 30);


/**
 * 周期性巡场：在 [from, to) 里每隔 step 分钟一次（start = 到达第一站的时刻）。
 * 每次巡场很短，巡完回到岗位一直待到下一次出发。
 */
const every = (prefix: string, from: number, to: number, step: number, stops: readonly ScheduleStop[], noteEn: string, noteZh: string, routineId?: string): ScheduleEntry[] => {
  const out: ScheduleEntry[] = [];
  for (let m = from, i = 0; m < to; m += step, i++) {
    out.push({ id: `${prefix}${i + 1}`, start: m, stops, noteEn, noteZh, ...(routineId ? { routineId } : {}) });
  }
  return out;
};

/**
 * 一位实名居民的时刻表：住宅从 townHomes 的 HomeUnit 取（43 号 §4.3 / §5.1），日程里不手写门锚点——
 * 回家条目里的 $home 占位符在这里换成该户的外门；homeUnitId = home_<npcId>，公寓 14 户另带单元号。
 */
function resident(npcId: string, walkSpeed: number, entries: readonly ScheduleEntry[], duty?: NpcSchedule['duty']): NpcSchedule {
  const unit: HomeUnit | undefined = homeUnitOf(npcId);
  if (!unit) throw new Error(`43-A4：居民 ${npcId} 没有住宅单元（townHomes.ts 的 25 户里找不到）`);
  return {
    npcId,
    homeExit: unit.doorAnchorId,
    homeUnitId: unit.unitId,
    ...(unit.unitNo ? { homeUnitNo: unit.unitNo } : {}),
    walkSpeed,
    entries: entries.map((e) => ({ ...e, stops: e.stops.map((s) => (s.at === HOME ? { ...s, at: unit.doorAnchorId } : s)) })),
    ...(duty ? { duty } : {}),
  };
}

/**
 * 在岗窗口 = 对应店的营业时间（59 号 §5.2：营业时间只在 shared/clock/worldSchedule.ts 写一份，这里派生，不手抄；
 * 值不变：超市 08:00–21:00、银行 09:00–19:00、美容院 08:00–21:00，doc41WorldSchedule / doc59HoursSource 单测核对）
 */
export const DUTY_MARKET = { mapId: 'supermarket', from: VENUE_HOURS.supermarket.openMinute, to: VENUE_HOURS.supermarket.closeMinute } as const;
export const DUTY_BANK = { mapId: 'bank', from: VENUE_HOURS.bank.openMinute, to: VENUE_HOURS.bank.closeMinute } as const;
/** 星光美容院的在岗窗口（52 号 R01：Anna 在美容院单一真实在岗，窗口 = 美容院营业表） */
export const DUTY_HAIR_SALON = { mapId: 'hair_salon', from: VENUE_HOURS.hair_salon.openMinute, to: VENUE_HOURS.hair_salon.closeMinute } as const;

/**
 * 超市三位实名员工的角色配置（66 号）：实名 ID、岗位锚点与渲染标签只在这里写一份。
 * 不同 NPC 只需换这份配置；职员名单、通行身份与三人的 resident() 调度都从这里派生。
 */
export const MARKET_STAFF = {
  manager: { id: 'leo', post: 'm_leo_work', tag: 'leo' },
  stock: { id: 'sam', post: 'm_stock_work', tag: 'stock_staff' },
  food: { id: 'mia', post: 'm_food_work', tag: 'food_staff' },
} as const;
/** 超市职员 / 银行职员名单（通行身份与借调权限的唯一出处） */
export const MARKET_STAFF_IDS: readonly string[] = Object.values(MARKET_STAFF).map((staff) => staff.id);
export const BANK_STAFF_IDS: readonly string[] = ['owen', 'grace', 'david'];

/**
 * 某位 NPC 在某张地图上的通行身份：只有在自己的店里才是员工（能进员工区），
 * 其余一律是普通行人（进不了员工区、受单向闸约束）。匿名来客没有 ID，永远是普通行人。
 */
export function npcProfileFor(npcId: string, mapId: string): ActorPassProfile {
  if (mapId === 'supermarket' && MARKET_STAFF_IDS.includes(npcId)) return 'market_staff';
  if (mapId === 'bank' && BANK_STAFF_IDS.includes(npcId)) return 'bank_staff';
  return 'npc_pedestrian';
}

// ───────────────────── 超市职工路线 ─────────────────────

/** M02 老板巡店：打包台 → 过道 → 回收银台 */
const M02_BOSS_ROUND: readonly ScheduleStop[] = [
  stop('m_pickup_staff', 'observe', { dwell: 8, facing: 'left' }),
  stop('m_staff_corridor_e', 'clean', { dwell: 18, facing: 'down' }),
  stop(MARKET_STAFF.manager.post, 'work', { facing: 'down' }),
];
/** M07 员工休息：工作位 → 员工通道 → 休息位 → 回岗位 */
const m07 = (work: string, rest: string, breakSec: number): ScheduleStop[] => [
  // 休息到班次结束前 45 秒就动身走回岗位，下一时段开始时人已经在位
  stop(rest, 'rest', { dwell: breakSec - 45, facing: 'down' }),
  stop(work, 'work', { facing: 'down' }),
];
/** M06 补货循环：仓库 → 货架架 → 补货车 → 各货架 → 回仓库 */
const M06_RESTOCK: readonly ScheduleStop[] = [
  stop('m_rack', 'stock', { dwell: 16, facing: 'up' }),
  stop('m_trolley', 'stock', { dwell: 12, facing: 'up' }),
  stop('m_produce_staff', 'stock', { dwell: 14, facing: 'left' }),
  stop('m_grocery_staff', 'stock', { dwell: 14, facing: 'left' }),
  stop('m_meat_staff', 'stock', { dwell: 14, facing: 'left' }),
  stop('m_seafood_staff', 'stock', { dwell: 14, facing: 'left' }),
  stop('m_dairy_staff', 'stock', { dwell: 14, facing: 'left' }),
  stop(MARKET_STAFF.stock.post, 'work', { facing: 'left' }),
];
/** M08 餐饮巡场 */
const M08_FOOD_ROUND: readonly ScheduleStop[] = [
  stop('m_dining_table', 'food_service', { dwell: 12, facing: 'up' }),
  stop('m_water', 'clean', { dwell: 8, facing: 'up' }),
  stop('m_bin', 'clean', { dwell: 8, facing: 'up' }),
  stop(MARKET_STAFF.food.post, 'work', { facing: 'down' }),
];
/** M09 员工闭店离场：岗位 → 出口门 → 回小镇出口门前 */
const M09_STAFF_CLOSE: readonly ScheduleStop[] = [
  stop('m_exit_out', 'leave', { facing: 'up' }),
  stop('door_supermarket_exit', 'leave', { map: 'town', facing: 'down' }),
];
/** 进店到岗位：小镇超市门 → 入口门内 → 员工通道 → 岗位 */
const m01 = (work: string, facing: FacingDir): ScheduleStop[] => [
  stop('m_entry_in', 'leave', { map: 'supermarket', facing: 'right' }),
  stop('m_gate', 'leave', { facing: 'right' }),
  stop(work, 'work', { facing }),
];

// ───────────────────── 银行职工路线 ─────────────────────

/** B01 职员到岗：入口门内 → 后台通道（过站）→ 岗位 */
const b01 = (corridor: string): ScheduleStop[] => [
  stop('b_entry_in', 'leave', { map: 'bank', facing: 'right' }),
  stop(corridor, 'leave', { facing: 'right' }),
];
/** B02 保安巡查 */
const B02_GUARD_ROUND: readonly ScheduleStop[] = [
  stop('b_guard_patrol', 'patrol', { dwell: 8, facing: 'left' }),
  stop('b_kiosk_side', 'patrol', { dwell: 8, facing: 'up' }),
  stop('b_guard_work', 'work', { facing: 'down' }),
];
/** B06 柜员轮休：工作位 → 后台通道 → 休息位 → 原岗位 */
const b06 = (work: string, corridor: string, rest: string, breakSec: number): ScheduleStop[] => [
  stop(corridor, 'leave', { facing: 'right' }),
  stop(rest, 'rest', { dwell: breakSec - 45, facing: 'down' }),
  stop(work, 'work', { facing: 'down' }),
];
/** B07 闭店离场 */
const B07_STAFF_CLOSE: readonly ScheduleStop[] = [
  stop('b_exit_out', 'leave', { facing: 'right' }),
  stop('door_bank', 'leave', { map: 'town', facing: 'down' }),
];
/** B03–B05 实名来客：进银行 → 取号 → 长椅等候（最多 23 分钟）→ 柜台 → 离场（出大门即过站） */
const BANK_VISIT: readonly ScheduleStop[] = [
  stop('b_entry_in', 'leave', { map: 'bank', facing: 'right' }),
  stop('b_kiosk', 'queue', { dwell: 8, facing: 'up' }),
  sit('b_bench_1', 2, 'b_visitor_stand', 23 * 60),
  stop('b_visitor_counter_1', 'serve', { dwell: 30, facing: 'up' }),
  stop('b_exit_out', 'leave', { facing: 'right' }),
  stop('door_bank', 'leave', { map: 'town', facing: 'down' }),
];
/** M03 实名来客 Lin：进店 → 借车 → 逛货架 → 在收银队尾等候 */
const marketTrip = (start: string, fallback: string): NonNullable<ScheduleEntry['visit']> => ({
  shop: 'supermarket', openAt: t(start), closedStops: [stop(fallback, 'observe', { map: 'town' })],
});
const MORNING_SHOPPING = marketTrip('08:30', 't_market_watch');
const MARKET_SHOPPING: readonly ScheduleStop[] = [
  stop('m_entry_in', 'leave', { map: 'supermarket', facing: 'right' }),
  stop('m_cart_rack', 'browse', { dwell: 6, facing: 'right' }),
  stop('m_gate', 'leave', { facing: 'right' }),
  stop('m_produce', 'browse', { dwell: 40, facing: 'up' }),
  stop('m_grocery', 'browse', { dwell: 30, facing: 'up' }),
  stop('m_meat', 'browse', { dwell: 30, facing: 'up' }),
  stop('m_seafood', 'browse', { dwell: 30, facing: 'up' }),
  stop('m_dairy', 'browse', { dwell: 30, facing: 'up' }),
  stop('m_produce', 'browse', { facing: 'up' }),
];
const MARKET_CHECKOUT_EXIT: readonly ScheduleStop[] = [
  stop('m_queue_3', 'queue', { dwell: 15, facing: 'right' }),
  stop('m_pickup', 'queue', { dwell: 10, facing: 'up' }),
  stop('m_cart_return', 'leave', { dwell: 5, facing: 'up' }),
  stop('m_exit_out', 'leave', { facing: 'up' }),
  stop('door_supermarket_exit', 'observe', { map: 'town', dwell: 20, facing: 'down' }),
];

const marketCircuit = (after: number, activity: NpcActivityId, stops: readonly ScheduleStop[]) =>
  ({ mapId: 'supermarket', after, activity, stops });

const LEO_CIRCUIT = marketCircuit(8, 'work', [
  stop(MARKET_STAFF.manager.post, 'work', { dwell: 18, facing: 'down' }),
  stop('m_staff_corridor_e', 'clean', { dwell: 8, facing: 'up' }),
  stop('m_pickup_staff', 'observe', { dwell: 8, facing: 'left' }),
  stop(MARKET_STAFF.manager.post, 'work', { dwell: 15, facing: 'down' }),
]);
const SAM_CIRCUIT = marketCircuit(16, 'work', [
  stop(MARKET_STAFF.stock.post, 'work', { dwell: 10, facing: 'left' }),
  stop('m_rack', 'stock', { dwell: 8, facing: 'up' }),
  stop('m_trolley', 'stock', { dwell: 6, facing: 'up' }),
  stop('m_dairy_staff', 'stock', { dwell: 8, facing: 'left' }),
  stop('m_seafood_staff', 'stock', { dwell: 8, facing: 'left' }),
  stop('m_trolley', 'stock', { dwell: 6, facing: 'up' }),
  stop(MARKET_STAFF.stock.post, 'work', { dwell: 10, facing: 'left' }),
]);
const MIA_CIRCUIT = marketCircuit(24, 'work', [
  stop(MARKET_STAFF.food.post, 'work', { dwell: 10, facing: 'down' }),
  stop('m_dining_table', 'clean', { dwell: 8, facing: 'up' }),
  stop('m_water', 'food_service', { dwell: 6, facing: 'up' }),
  stop('m_bin', 'clean', { dwell: 5, facing: 'right' }),
  stop(MARKET_STAFF.food.post, 'work', { dwell: 12, facing: 'down' }),
]);
const LIN_CIRCUIT = marketCircuit(0, 'browse', [
  stop('m_produce', 'browse', { dwell: 18, facing: 'up' }),
  stop('m_grocery', 'browse', { dwell: 16, facing: 'up' }),
  stop('m_meat', 'browse', { dwell: 20, facing: 'up' }),
  stop('m_seafood', 'browse', { dwell: 14, facing: 'up' }),
  stop('m_dairy', 'browse', { dwell: 18, facing: 'up' }),
  stop('m_decor', 'browse', { dwell: 12, facing: 'up' }),
  stop('m_produce', 'browse', { facing: 'up' }),
]);
const MARKET_CIRCUITS: Readonly<Record<string, NpcSchedule['idleCircuit']>> = {
  [MARKET_STAFF.manager.id]: LEO_CIRCUIT,
  [MARKET_STAFF.stock.id]: SAM_CIRCUIT,
  [MARKET_STAFF.food.id]: MIA_CIRCUIT,
  lin: LIN_CIRCUIT,
};

export const BOUTIQUE_STAFF = {
  // phase：开门后首轮巡视的偏移（分钟）。经理错开到 :05，避开 Chloe 10:00 到店看橱窗的时段，之后仍每 10 分钟一轮
  manager: { id: 'iris', post: 'bt_staff', interval: 10, phase: 5, rounds: ['bt_window'], dwell: 30 },
  tailor: { id: 'zoe', post: 'bt_fabricStaff', interval: 15, phase: 15, rounds: ['bt_decorateStaff', 'bt_bottomsStaff', 'bt_gown2Staff'], dwell: 15 },
} as const;

function staffShift(staff: typeof BOUTIQUE_STAFF[keyof typeof BOUTIQUE_STAFF], shop: keyof ShopHoursTable): NpcSchedule {
  const { openMinute: from, closeMinute: to } = VENUE_HOURS[shop];
  const post = stop(staff.post, 'work', { map: shop, facing: 'down' });
  const rounds = staff.rounds.map(at => stop(at, 'stock', { map: shop, dwell: staff.dwell, facing: 'up' }));
  return resident(staff.id, 92, [
    { id: 'start', start: Math.max(0, from - 30), departAt: true, stops: [post], noteEn: 'Prepares for opening', noteZh: '到店准备营业' },
    ...every('round', from + staff.phase, to, staff.interval, [...rounds, post], 'Tidies the displays', '整理陈列后回到岗位'),
    { id: 'home', start: to, departAt: true, stops: [stop(HOME, 'leave', { map: 'town' })], noteEn: 'Goes home', noteZh: '下班回家' },
  ], { mapId: shop, from, to });
}

export const RIDER_WAIT_SECONDS = 30;

function ride(at: string, routeId: BusRouteId, from: BusStopId, to: BusStopId, noteEn: string, noteZh: string): ScheduleEntry {
  return {
    id: 'ride', start: t(at), transit: { from, to, routeId }, noteEn, noteZh,
    stops: [stop(`${from}_wait`, 'wait', { dwell: RIDER_WAIT_SECONDS }), stop(`${to}_wait`, 'observe')],
  };
}

function fashionVisit(id: string, at: string, stations: readonly string[], noteEn: string, noteZh: string, restAt = 't_fashion_view'): ScheduleEntry {
  const outside = stop('door_boutique', 'observe', { facing: 'up', dwell: 3 });
  const rest = stop(restAt, 'observe', { map: 'town', facing: 'up' });
  return {
    id, start: t(at), noteEn, noteZh, visit: { shop: 'boutique', closedStops: [outside, rest] },
    stops: [outside, ...stations.map(name => stop(name, 'browse', { map: 'boutique', facing: 'up', dwell: 20 })),
      stop('door_boutique', 'leave', { map: 'town' }), rest],
  };
}

export const RESIDENT_SCHEDULES: readonly NpcSchedule[] = [
  ...Object.values(BOUTIQUE_STAFF).map(staff => staffShift(staff, 'boutique')),
  // 小镇 11 位居民。同一时刻不会有人重叠站在同一个锚点：路线模板的终点按人错开
  // （长椅各有独立座位，站立点各不相同），单测逐分钟审计。
  // 25 位居民的家都在 43 号新增的 10 栋住宅里（townHomes.ts）：出门从自家门淡入，回家走到自家门口淡出进屋。
  resident('claire', 92, [
      { id: 'morning', start: t('07:45'), stops: [stop('t_mayor', 'greet', { facing: 'down' })], noteEn: 'Greets everyone by the fountain', noteZh: '在喷泉边问候大家' },
      { id: 'patrol1', start: t('08:00'), stops: T01_PLAZA_PATROL, noteEn: 'Walks around the plaza', noteZh: '沿广场环道巡查' },
      { id: 'mayor', start: t('09:00'), stops: [stop('t_mayor', 'greet', { facing: 'down' })], noteEn: 'Mayor’s welcome spot and puzzle', noteZh: '镇长问候点，一起玩拼图' },
      { id: 'lunch', start: t('12:00'), stops: [sit('plaza_bench_w', 1, 't_mayor')], noteEn: 'Lunch break on the west bench', noteZh: '广场西侧长椅午休' },
      // 午休后第一站是小屋门前（离长椅约 15 秒路程）：首站顺延到 13:05，午休才真正坐得下来
      { id: 'round1', start: t('13:05'), stops: t02(true), noteEn: 'Visits Home & Magic Lane', noteZh: '巡查小屋与魔法街' },
      { id: 'round2', start: t('13:45'), stops: t03(true), noteEn: 'Visits the market street', noteZh: '巡查超市与甜品街' },
      { id: 'round3', start: t('14:30'), stops: t04(false), noteEn: 'Visits the garden and park', noteZh: '巡查花园与公园' },
      { id: 'round4', start: t('15:15'), stops: [...T05_CIVIC_WALK.slice(0, 4), stop('door_bank', 'observe', { facing: 'up' })], noteEn: 'Visits the bank plaza', noteZh: '巡查银行与公共街区' },
      { id: 'mayor2', start: t('16:30'), stops: [stop('t_mayor', 'greet', { facing: 'down' })], noteEn: 'Back at the welcome spot', noteZh: '回到镇长问候点' },
      { id: 'evening', start: t('18:00'), stops: evening('plaza_bench_e', 2, 't_fountain_view', 0), noteEn: 'Evening walk, then rests on the east bench', noteZh: '傍晚环广场散步，在东侧长椅休息' },
      // 回家：先在自家门前（东区北排）的长椅坐半分钟，再走回门口进屋
      goHome('home', '20:30', 'Goes home to rest', '回家休息', [homeBench('res_bench_n', 1)]),
  ]),
  resident('ethan', 94, [
      { id: 'bakery1', start: t('07:45'), stops: [stop('door_bakery', 'work', { facing: 'up' })], noteEn: 'Bakes at Magic Bakery', noteZh: '在甜甜圈魔法屋备货待客' },
      { id: 'lunch', start: t('12:00'), stops: [sit('market_bench_w', 1, 'door_shop')], noteEn: 'Break in the market courtyard', noteZh: '商业庭院长椅休息' },
      { id: 'bakery2', start: t('13:00'), stops: [stop('door_bakery', 'work', { facing: 'up' })], noteEn: 'Bakes at Magic Bakery', noteZh: '在甜甜圈魔法屋工作' },
      { id: 'evening', start: t('18:30'), stops: evening('market_bench_w', 1, 'door_shop', 0), noteEn: 'Evening walk, then rests in the market courtyard', noteZh: '傍晚环广场散步，回商业庭院长椅休息' },
      goHome('home', '20:30', 'Goes home to rest', '回家休息'),
  ]),
  // 52 号 R01 / 补充 #2：安娜在星光美容院（08:00–21:00）单一真实在岗，不同时出现在两家店；美妆衣帽间保留自助换装与历史任务
  resident(
    'anna',
    92,
    [
      {
        id: 'salon_duty',
        start: t('08:00'),
        stops: [stop('hs_reception_anna', 'work', { map: 'hair_salon', facing: 'down' })],
        noteEn: 'Welcomes guests at Starlight Beauty Salon',
        noteZh: '在星光美容院接待客人',
      },
      goHome('home', '21:00', 'Goes home to rest', '回家休息'),
    ],
    DUTY_HAIR_SALON,
  ),
  resident('lily', 90, [
      { id: 'garden1', start: t('07:30'), stops: [stop('t_garden_view', 'garden_care', { facing: 'up' })], noteEn: 'Cares for the garden flowers', noteZh: '在魔法花园门前护理花坛' },
      { id: 'teach', start: t('09:00'), stops: [stop('door_garden', 'work', { facing: 'up' })], noteEn: 'Teaches bouquets at Magic Garden', noteZh: '在魔法花园教花束' },
      { id: 'lunch', start: t('12:00'), stops: [sit('park_bench', 1, 't_park_bench')], noteEn: 'Lunch on the park bench', noteZh: '公园长椅午休' },
      { id: 'rounds', start: t('13:00'), stops: [stop('t_garden_view', 'garden_care', { dwell: 30, facing: 'up' }), stop('t_park_bench', 'garden_care', { dwell: 30, facing: 'up' }), stop('t_park_bench', 'observe', { dwell: 20, facing: 'up' }), stop('t_garden_view', 'garden_care', { facing: 'up' })], noteEn: 'Cares for flower beds around the park', noteZh: '沿公园各处护理花坛' },
      { id: 'ducks', start: t('16:30'), stops: [stop('t_duck_view', 'observe', { facing: 'down' })], noteEn: 'Watches the ducks', noteZh: '在荷花池边看小鸭' },
      { id: 'evening', start: t('18:30'), stops: evening('park_bench', 2, 't_park_bench', 2), noteEn: 'Evening walk, then rests in the park', noteZh: '傍晚环广场散步，回公园长椅休息' },
      goHome('home', '20:00', 'Goes home to rest', '回家休息'),
  ]),
  resident('princess', 90, [
      { id: 'hello', start: t('09:00'), stops: [stop('t_plaza_n', 'greet', { facing: 'down' })], noteEn: 'Greets friends at the plaza', noteZh: '在广场问候大家' },
      { id: 'bank', start: t('10:00'), stops: [stop('t_bank_welcome', 'greet', { facing: 'down' })], noteEn: 'Welcomes everyone at Starlight Bank', noteZh: '在星光银行门前引导' },
      { id: 'lunch', start: t('12:00'), stops: [sit('plaza_bench_e', 1, 't_fountain_view')], noteEn: 'Lunch break on the east bench', noteZh: '广场东侧长椅午休' },
      { id: 'shop', start: t('13:00'), stops: [...t03(true).slice(0, 3), sit('market_bench_e', 2, 't_market_rest')], noteEn: 'Strolls the market street, then rests by the boutique', noteZh: '逛商业街，在精品店旁的长椅休息' },
      { id: 'patrol', start: t('16:00'), stops: [...T01_PLAZA_PATROL.slice(0, 4), sit('bank_bench_e', 2, 't_bank_rest')], noteEn: 'Strolls around the plaza, then rests by the bank', noteZh: '沿广场环道散步，到银行广场长椅休息' },
      { id: 'evening', start: t('19:00'), stops: evening('market_bench_w', 2, 't_market_rest', 2), noteEn: 'Evening walk, then rests in the market courtyard', noteZh: '傍晚环广场散步，回商业庭院休息' },
      goHome('home', '21:00', 'Goes home to rest', '回家休息'),
  ]),
  resident('brown', 86, [
      { id: 'stroll', start: t('07:30'), stops: [stop('t_plaza_e', 'observe', { dwell: 40, facing: 'left' }), stop('t_plaza_s', 'observe', { dwell: 40, facing: 'up' }), stop('t_fountain_view', 'observe', { facing: 'up' })], noteEn: 'Morning stroll on the plaza ring', noteZh: '清晨沿广场环道散步' },
      { id: 'bank', start: t('09:30'), stops: [...BANK_VISIT, stop('t_bank_rest', 'observe', { facing: 'up' })], noteEn: 'Saves coins at Starlight Bank', noteZh: '去星光银行存钱' },
      { id: 'bankRest', start: t('10:15'), stops: [sit('bank_bench_w', 1, 't_bank_rest')], noteEn: 'Rests on the bank plaza bench', noteZh: '银行广场长椅休息' },
      { id: 'lunch', start: t('12:00'), stops: [sit('plaza_bench_w', 2, 't_mayor')], noteEn: 'Lunch break on the west bench', noteZh: '广场西侧长椅午休' },
      { id: 'civic', start: t('14:00'), stops: T05_CIVIC_WALK, noteEn: 'Walks around the civic block', noteZh: '在公共街区散步' },
      // §5.1 布朗叔叔常去银行广场与公园：下午去荷花池边看一会儿小鸭，再到公园长椅 2 号座坐着歇脚（用户 2026-12-10 认可）。
      // 后面那一站不能省：没写的话他会一直站在观鸭点到 18:00，和 16:30 来观鸭的 Lily 撞在同一个锚点上
      { id: 'park', start: t('15:30'), stops: [stop('t_duck_view', 'observe', { dwell: 40, facing: 'down' }), sit('park_bench', 2, 't_park_bench')], noteEn: 'Watches the ducks, then rests on the park bench', noteZh: '去公园看小鸭，再到公园长椅歇脚' },
      { id: 'evening', start: t('18:00'), stops: evening('bank_bench_e', 1, 't_bank_rest', 2), noteEn: 'Evening walk, then rests by the bank', noteZh: '傍晚环广场散步，到银行广场长椅休息' },
      // 回家：先在南区住宅街的长椅坐半分钟，再走回门口进屋
      goHome('home', '20:30', 'Goes home to rest', '回家休息', [homeBench('res_bench_s', 1)]),
  ]),
  resident('lin', 88, [
      { id: 'shop', start: t('08:30'), visit: MORNING_SHOPPING, stops: MARKET_SHOPPING, noteEn: 'Shops at Star Supermarket', noteZh: '在星光超市采购' },
      { id: 'shop_queue', start: t('09:14'), visit: MORNING_SHOPPING, stops: [stop('m_queue_3', 'queue', { facing: 'right' })], noteEn: 'Joins the checkout queue', noteZh: '到收银区排队' },
      { id: 'checkout', start: t('09:15'), visit: MORNING_SHOPPING, stops: MARKET_CHECKOUT_EXIT, noteEn: 'Checks out and leaves the market', noteZh: '结账离开超市' },
      { id: 'rest', start: t('10:00'), stops: [sit('market_bench_w', 2, 't_market_rest')], noteEn: 'Rests in the market courtyard', noteZh: '商业庭院长椅休息' },
      // 午休：走回自家门口进屋，15:30 那一段再从自家门淡入出门
      goHome('nap', '12:00', 'Goes home for a nap', '回家午休'),
      { id: 'park', start: t('15:30'), stops: [...t04(true).slice(0, 2), sit('pond_bench', 2, 't_duck_view')], noteEn: 'Walks in the park, then sits by the pond', noteZh: '在公园散步，到荷花池长椅看小鸭' },
      { id: 'evening', start: t('18:00'), stops: evening('plaza_bench_e', 1, 't_fountain_view', 3), noteEn: 'Evening walk, then rests on the east bench', noteZh: '傍晚环广场散步，在东侧长椅休息' },
      // 回家：先在东区中排的长椅坐半分钟，再走回门口进屋
      goHome('home', '20:00', 'Goes home to rest', '回家休息', [homeBench('res_bench_e', 2)]),
  ]),
  resident('lucas', 96, [
      { id: 'lane', start: t('08:00'), stops: [...T02_HOME_MAGIC.slice(0, 4), sit('pocket_bench', 2, 't_pocket_flower')], noteEn: 'Walks Home & Magic Lane, then rests in the pocket garden', noteZh: '在小屋与魔法街散步，到口袋花园长椅坐坐' },
      { id: 'plaza', start: t('10:00'), stops: [...T01_PLAZA_PATROL.slice(0, 4), stop('t_fountain_view', 'observe', { facing: 'up' })], noteEn: 'Strolls around the plaza, then watches the fountain', noteZh: '沿广场环道散步，在喷泉边看水' },
      { id: 'lunch', start: t('12:00'), stops: [sit('market_bench_e', 1, 't_market_rest')], noteEn: 'Lunch in the market courtyard', noteZh: '商业庭院长椅午休' },
      { id: 'park', start: t('14:00'), stops: [...t04(false).slice(0, 3), sit('pond_bench', 1, 't_duck_view')], noteEn: 'Walks in the park, then sits by the pond', noteZh: '在公园散步，到荷花池长椅看小鸭' },
      { id: 'civic', start: t('17:00'), stops: [...T05_CIVIC_WALK.slice(0, 4), sit('bank_bench_w', 2, 't_bank_rest')], noteEn: 'Walks around the civic block, then rests by the bank', noteZh: '在公共街区散步，到银行广场长椅休息' },
      { id: 'evening', start: t('19:00'), stops: evening('home_bench', 1, 'door_home', 3), noteEn: 'Evening walk, then rests on the home bench', noteZh: '傍晚环广场散步，回小屋门前长椅休息' },
      goHome('home', '21:00', 'Goes home to rest', '回家休息'),
  ]),
  resident('chloe', 90, [
      { id: 'lane', start: t('09:00'), stops: t02(true), noteEn: 'Walks Home & Magic Lane', noteZh: '在小屋与魔法街散步' },
      fashionVisit('boutique', '10:00', ['bt_window', 'bt_gown2', 'bt_fitting1', 'bt_checkout'], 'Browses the Fashion House', '逛星光时尚馆'),
      { id: 'lunch', start: t('12:00'), stops: [sit('plaza_bench_e', 2, 't_fountain_view')], noteEn: 'Lunch break on the east bench', noteZh: '广场东侧长椅午休' },
      { id: 'shop', start: t('14:00'), stops: [stop('door_shop', 'observe', { facing: 'up' })], noteEn: 'Looks around Home & Living', noteZh: '在家居生活馆门前看橱窗' },
      { id: 'lane2', start: t('17:00'), stops: t02(true), noteEn: 'Walks Home & Magic Lane', noteZh: '在小屋与魔法街散步' },
      { id: 'evening', start: t('19:00'), stops: evening('pocket_bench', 1, 't_pocket_flower', 1), noteEn: 'Evening walk, then rests in the pocket garden', noteZh: '傍晚环广场散步，回口袋花园长椅休息' },
      goHome('home', '21:00', 'Goes home to rest', '回家休息'),
  ]),
  resident('timmy', 100, [
      { id: 'ducks', start: t('09:00'), stops: [stop('t_duck_view', 'observe', { facing: 'down' })], noteEn: 'Watches the ducks', noteZh: '在荷花池边看小鸭' },
      { id: 'play', start: t('10:00'), stops: [stop('t_park_bench', 'observe', { dwell: 120, facing: 'up' }), stop('pond_bench_approach', 'observe', { dwell: 120, facing: 'up' }), stop('t_park_bench', 'greet', { facing: 'down' })], noteEn: 'Plays in the park', noteZh: '在公园里玩' },
      // 回家吃午饭：走回自家门口进屋，15:30 那一段再从自家门淡入出门
      goHome('lunch', '12:00', 'Goes home for lunch', '回家吃午饭'),
      { id: 'park2', start: t('15:30'), stops: [stop('t_park_bench', 'greet', { facing: 'down' })], noteEn: 'Plays in the park', noteZh: '在公园里玩' },
      { id: 'plaza', start: t('17:30'), stops: [sit('plaza_bench_w', 2, 't_plaza_n')], noteEn: 'Meets friends at the plaza', noteZh: '到广场找小伙伴' },
      goHome('home', '19:30', 'Goes home to rest', '回家休息'),
  ]),
  resident('nora', 98, [
      { id: 'garden', start: t('09:15'), stops: [stop('t_garden_view', 'observe', { facing: 'up' })], noteEn: 'Smells the garden flowers', noteZh: '在魔法花园门前赏花' },
      { id: 'pocket', start: t('10:00'), stops: [stop('t_pocket_flower', 'observe', { facing: 'up' })], noteEn: 'Visits the pocket garden', noteZh: '到口袋花园赏花' },
      // 回家吃午饭：走回自家门口进屋，15:00 那一段再从自家门淡入出门
      goHome('lunch', '12:00', 'Goes home for lunch', '回家吃午饭'),
      { id: 'park', start: t('15:00'), stops: [sit('park_bench', 1, 't_park_bench')], noteEn: 'Rests on the park bench', noteZh: '公园长椅休息' },
      { id: 'plaza', start: t('17:00'), stops: [stop('t_flower_s', 'observe', { dwell: 60, facing: 'down' }), stop('t_flower_n', 'observe', { facing: 'up' })], noteEn: 'Looks at the plaza flower beds', noteZh: '在广场看花坛' },
      goHome('home', '19:30', 'Goes home to rest', '回家休息'),
  ]),

  resident('june', 91, [
    { id: 'draw', start: t('08:20'), stops: [stop('t_sketch_view', 'observe')], noteEn: 'Sketches pigeons by the fountain', noteZh: '在喷泉旁画鸽子' },
    { id: 'ducks', start: t('11:00'), stops: [stop('t_duck_view', 'observe', { dwell: 20 }), sit('pond_bench', 2, 't_duck_view')], noteEn: 'Draws ducks by the pond', noteZh: '在池边画鸭子' },
    fashionVisit('window', '14:30', ['bt_window'], 'Draws the window display', '画橱窗陈列'),
    goHome('home', '17:50', 'Takes the sketchbook home', '带画本回家'),
  ]),
  resident('kai', 98, [
    ride('08:10', 'bus_1', 'bus_magic', 'bus_market', 'Heads to the market from Magic Street', '从魔法街去超市站'),
    { id: 'rest', start: t('10:40'), stops: [sit('market_bench_w', 1, 't_market_rest', 20), stop('t_market_watch', 'observe')], noteEn: 'Watches the buses near the market', noteZh: '在市集西椅旁看公交' },
    { id: 'plaza', start: t('16:00'), stops: [stop('t_plaza_guide', 'greet')], noteEn: 'Shares directions by the plaza', noteZh: '在广场旁指路' },
    goHome('home', '18:30', 'Heads home', '回家'),
  ]),
  resident('rue', 90, [
    { id: 'window', start: t('09:40'), stops: [stop('door_boutique', 'observe', { dwell: 20 }), stop('t_textile_view', 'observe')], noteEn: 'Looks at the fabrics outside', noteZh: '在店外看布样' },
    fashionVisit('collection', '10:20', ['bt_window', 'bt_gown2'], 'Compares dress fabrics', '比较礼裙布样', 't_textile_view'),
    { id: 'park', start: t('13:30'), stops: [stop('t_park_bench', 'observe', { dwell: 20 }), stop('t_patchwork', 'rest')], noteEn: 'Matches fabric squares in the park', noteZh: '在公园配布样' },
    goHome('home', '18:10', 'Heads home', '回家'),
  ]),
  resident('finn', 100, [
    { id: 'kite', start: t('09:30'), stops: [stop('t_kite_view', 'observe')], noteEn: 'Watches a kite over the east field', noteZh: '在东侧草地旁看风筝' },
    ride('11:40', 'bus_2', 'bus_home_s', 'bus_company', 'Heads to the bus company', '前往公交公司站'),
    { id: 'plaza', start: t('15:30'), stops: [stop('t_plaza_kite', 'observe')], noteEn: 'Checks the wind by the fountain', noteZh: '在喷泉旁看风向' },
    goHome('home', '18:00', 'Heads home', '回家'),
  ]),
  resident('tess', 89, [
    { id: 'shop', start: t('09:50'), visit: marketTrip('09:50', 't_picnic_shop'),
      stops: [...MARKET_SHOPPING.slice(0,4), ...MARKET_SHOPPING.slice(7,8), ...MARKET_CHECKOUT_EXIT.slice(0,-1), stop('t_picnic_shop', 'rest', { map: 'town' })],
      noteEn: 'Shops for a picnic', noteZh: '买野餐用的食材' },
    { id: 'park', start: t('12:30'), stops: [sit('park_bench', 2, 't_park_bench', 20), stop('t_picnic', 'rest')], noteEn: 'Has a picnic near the park bench', noteZh: '在公园长椅附近野餐' },
    goHome('home', '17:40', 'Heads home', '回家'),
  ]),
  resident('hugo', 85, [
    { id: 'clock', start: t('08:50'), stops: [stop('bus_home_e_wait', 'observe')], noteEn: 'Checks the station clock', noteZh: '核对站钟' },
    { id: 'fountain', start: t('11:30'), stops: [stop('t_clock_view', 'observe')], noteEn: 'Compares the clocks at the plaza', noteZh: '在广场校表' },
    { id: 'market', start: t('15:10'), stops: [sit('market_bench_w', 1, 't_market_rest', 120), stop('t_picnic_shop', 'observe')], noteEn: 'Rests by the market clock', noteZh: '在市集西椅旁歇脚' },
    goHome('home', '18:50', 'Heads home', '回家'),
  ]),

  // 超市 3 位职员（营业 08:00–21:00）：闭店后从超市出口走回自家门口进屋
  resident(MARKET_STAFF.manager.id, 96, [
      { id: 'arrive', start: t('07:50'), stops: m01(MARKET_STAFF.manager.post, 'down'), noteEn: 'Opens Star Supermarket', noteZh: '到超市开门' },
      { id: 'round1', start: t('09:00'), stops: M02_BOSS_ROUND, noteEn: 'Checks the checkout lane', noteZh: '巡店' },
      { id: 'round2', start: t('10:00'), stops: M02_BOSS_ROUND, noteEn: 'Checks the checkout lane', noteZh: '巡店' },
      { id: 'round3', start: t('11:00'), stops: M02_BOSS_ROUND, noteEn: 'Checks the checkout lane', noteZh: '巡店' },
      { id: 'break1', start: t('11:50'), stops: m07(MARKET_STAFF.manager.post, 'm_staff_rest_2', 20 * 60), noteEn: 'Short break in the store', noteZh: '店内短休' },
      { id: 'work2', start: t('12:10'), stops: [stop(MARKET_STAFF.manager.post, 'work', { facing: 'down' })], noteEn: 'Works at the checkout', noteZh: '在收银台待客' },
      { id: 'break2', start: t('18:00'), stops: m07(MARKET_STAFF.manager.post, 'm_staff_rest_2', 15 * 60), noteEn: 'Short break in the store', noteZh: '店内短休' },
      { id: 'work3', start: t('18:15'), stops: [stop(MARKET_STAFF.manager.post, 'work', { facing: 'down' })], noteEn: 'Works at the checkout', noteZh: '在收银台待客' },
      { id: 'close', start: t('21:00'), departAt: true, stops: [...M09_STAFF_CLOSE, stop(HOME, 'leave')], noteEn: 'Closes up and goes home', noteZh: '闭店回家' },
  ], DUTY_MARKET),
  resident(MARKET_STAFF.stock.id, 94, [
      { id: 'arrive', start: t('07:45'), stops: [stop('m_entry_in', 'leave', { map: 'supermarket', facing: 'right' }), stop('m_gate', 'leave', { facing: 'right' }), stop(MARKET_STAFF.stock.post, 'work', { facing: 'left' })], noteEn: 'Opens the stock room', noteZh: '到超市仓库上班' },
      // 每 30 分钟巡一次货架，其余时间在仓库
      ...every('restock_', t('08:00'), t('11:40'), 30, M06_RESTOCK, 'Restocks the shelves', '补货', 'restock'),
      { id: 'break1', start: t('11:40'), stops: m07(MARKET_STAFF.stock.post, 'm_staff_rest_1', 20 * 60), noteEn: 'Short break in the store', noteZh: '店内短休' },
      ...every('restock_b_', t('12:00'), t('17:40'), 30, M06_RESTOCK, 'Restocks the shelves', '补货', 'restock'),
      { id: 'break2', start: t('17:40'), stops: m07(MARKET_STAFF.stock.post, 'm_staff_rest_1', 20 * 60), noteEn: 'Short break in the store', noteZh: '店内短休' },
      ...every('restock_c_', t('18:00'), t('21:00'), 30, M06_RESTOCK, 'Restocks and tidies the shelves', '补货整理', 'restock'),
      { id: 'close', start: t('21:00'), departAt: true, stops: [...M09_STAFF_CLOSE, stop(HOME, 'leave')], noteEn: 'Closes up and goes home', noteZh: '闭店回家' },
  ], DUTY_MARKET),
  resident(MARKET_STAFF.food.id, 92, [
      { id: 'arrive', start: t('07:50'), stops: m01(MARKET_STAFF.food.post, 'down'), noteEn: 'Opens the dining corner', noteZh: '到超市餐饮区上班' },
      // 每小时巡一次餐饮区
      ...every('food_', t('09:00'), t('12:00'), 60, M08_FOOD_ROUND, 'Tidies the dining corner', '餐饮区巡场'),
      { id: 'break1', start: t('12:10'), stops: m07(MARKET_STAFF.food.post, 'm_staff_rest_1', 20 * 60), noteEn: 'Short break in the store', noteZh: '店内短休' },
      { id: 'work2', start: t('12:30'), stops: [stop(MARKET_STAFF.food.post, 'work', { facing: 'down' })], noteEn: 'Serves the dining corner', noteZh: '在餐饮区服务' },
      ...every('food_b_', t('13:00'), t('18:00'), 60, M08_FOOD_ROUND, 'Tidies the dining corner', '餐饮区巡场'),
      { id: 'break2', start: t('18:15'), stops: m07(MARKET_STAFF.food.post, 'm_staff_rest_1', 15 * 60), noteEn: 'Short break in the store', noteZh: '店内短休' },
      { id: 'work3', start: t('18:30'), stops: [stop(MARKET_STAFF.food.post, 'work', { facing: 'down' })], noteEn: 'Tidies the dining corner', noteZh: '整理餐饮区' },
      ...every('food_c_', t('19:00'), t('21:00'), 60, M08_FOOD_ROUND, 'Tidies the dining corner', '餐饮区巡场'),
      { id: 'close', start: t('21:00'), departAt: true, stops: [...M09_STAFF_CLOSE, stop(HOME, 'leave')], noteEn: 'Closes up and goes home', noteZh: '闭店回家' },
  ], DUTY_MARKET),

  // 银行 3 位职员（营业 09:00–19:00）：闭店后从银行出口走回公寓，同一扇门按到达先后排队进屋
  resident('owen', 92, [
      { id: 'arrive', start: t('08:45'), stops: [...b01('b_staff_entry'), stop('b_guard_work', 'work', { facing: 'down' })], noteEn: 'Opens Starlight Bank', noteZh: '到银行开门' },
      // 空闲时每小时在入口与取号机之间走一圈
      ...every('round_', t('09:30'), t('12:30'), 60, B02_GUARD_ROUND, 'Walks a round in the hall', '在大厅巡查'),
      { id: 'break', start: t('12:30'), stops: m07('b_guard_work', 'b_staff_rest_1', 20 * 60), noteEn: 'Short break in the bank', noteZh: '店内短休' },
      { id: 'work2', start: t('12:50'), stops: [stop('b_guard_work', 'work', { facing: 'down' })], noteEn: 'Welcomes everyone at the entrance', noteZh: '在入口迎宾' },
      ...every('round_b_', t('13:30'), t('19:00'), 60, B02_GUARD_ROUND, 'Walks a round in the hall', '在大厅巡查'),
      { id: 'close', start: t('19:00'), stops: [...B07_STAFF_CLOSE, stop(HOME, 'leave')], noteEn: 'Closes up and goes home', noteZh: '闭店回家' },
  ], DUTY_BANK),
  resident('grace', 90, [
      { id: 'arrive', start: t('08:45'), stops: [...b01('b_corridor_w'), stop('b_teller_work_1', 'work', { facing: 'down' })], noteEn: 'Opens counter 1', noteZh: '到 1 号柜台开门' },
      { id: 'break1', start: t('12:00'), stops: b06('b_teller_work_1', 'b_corridor_w', 'b_staff_rest_1', 25 * 60), noteEn: 'Teller break (counter 2 is on duty)', noteZh: '柜员轮休，2 号柜台照常服务' },
      { id: 'work2', start: t('12:25'), stops: [stop('b_teller_work_1', 'work', { facing: 'down' })], noteEn: 'Serves counter 1', noteZh: '在 1 号柜台办业务' },
      // 下午轮休 5 分钟：David 16:10 才离岗，Grace 16:05 前已经回到柜台，中间留 5 分钟缓冲
      { id: 'break2', start: t('16:00'), stops: b06('b_teller_work_1', 'b_corridor_w', 'b_staff_rest_1', 5 * 60), noteEn: 'Short break', noteZh: '短休' },
      { id: 'work3', start: t('16:05'), stops: [stop('b_teller_work_1', 'work', { facing: 'down' })], noteEn: 'Serves counter 1', noteZh: '在 1 号柜台办业务' },
      { id: 'close', start: t('19:00'), stops: [...B07_STAFF_CLOSE, stop(HOME, 'leave')], noteEn: 'Closes up and goes home', noteZh: '闭店回家' },
  ], DUTY_BANK),
  resident('david', 90, [
      { id: 'arrive', start: t('08:45'), stops: [...b01('b_corridor_e'), stop('b_teller_work_2', 'work', { facing: 'down' })], noteEn: 'Opens counter 2', noteZh: '到 2 号柜台开门' },
      { id: 'break1', start: t('12:30'), stops: b06('b_teller_work_2', 'b_corridor_e', 'b_staff_rest_2', 25 * 60), noteEn: 'Teller break (counter 1 is on duty)', noteZh: '柜员轮休，1 号柜台照常服务' },
      { id: 'work2', start: t('12:55'), stops: [stop('b_teller_work_2', 'work', { facing: 'down' })], noteEn: 'Serves counter 2', noteZh: '在 2 号柜台办业务' },
      { id: 'break2', start: t('16:10'), stops: b06('b_teller_work_2', 'b_corridor_e', 'b_staff_rest_2', 10 * 60), noteEn: 'Short break', noteZh: '短休' },
      { id: 'work3', start: t('16:20'), stops: [stop('b_teller_work_2', 'work', { facing: 'down' })], noteEn: 'Serves counter 2', noteZh: '在 2 号柜台办业务' },
      { id: 'close', start: t('19:00'), stops: [...B07_STAFF_CLOSE, stop(HOME, 'leave')], noteEn: 'Closes up and goes home', noteZh: '闭店回家' },
  ], DUTY_BANK),
].map((schedule) => {
  const idleCircuit = MARKET_CIRCUITS[schedule.npcId];
  return idleCircuit ? { ...schedule, idleCircuit } : schedule;
});

/** 取某位居民的日程；匿名来客返回 undefined */
export function scheduleOf(npcId: string): NpcSchedule | undefined {
  return RESIDENT_SCHEDULES.find((s) => s.npcId === npcId);
}

// ───────────────────── 匿名来客（临时 visitor） ─────────────────────

export interface VisitorTemplate {
  readonly mapId: string;
  /** 允许进店的当地分钟窗口（营业时间内）；每段 [start, end) */
  readonly windows: readonly (readonly [number, number])[];
  /** 进店间隔（分钟） */
  readonly interval: number;
  /** 一次来访从进店到离店的最长分钟数（单测核对实际时间线不超；运行服务据此回看还可能在场的来客） */
  readonly visitMinutes: number;
  readonly maxConcurrent: number;
  /** 按顺序循环使用的匿名外观 */
  readonly presets: readonly string[];
  /** 进店到离店的固定站点（第一站的到达时刻 = 进店时刻） */
  readonly stops: readonly ScheduleStop[];
}

/** 银行匿名来客：09:15–18:30，每 30 分钟一批，最多 2 位同时在行 */
export const BANK_VISITORS: VisitorTemplate = {
  mapId: 'bank',
  windows: [[t('09:15'), t('18:30')]],
  interval: 30,
  visitMinutes: 22,
  maxConcurrent: 2,
  presets: ['citizen_adult_woman_2', 'citizen_adult_man_2', 'citizen_young_woman_2', 'citizen_young_man_2'],
  stops: [
    stop('b_entry_in', 'leave', { map: 'bank', facing: 'right' }),
    stop('b_kiosk', 'queue', { dwell: 10, facing: 'up' }),
    sit('b_bench_3', 2, 'b_visitor_queue_1', 20 * 60),
    stop('b_visitor_counter_2', 'serve', { dwell: 30, facing: 'up' }),
    stop('b_exit_out', 'leave', { facing: 'right' }),
  ],
};

/** 把既有在岗行程投影到公布的营业时段：按原班次起止比例缩放营业内站点，其余站点平移跟随。 */
export function scheduleForHours(schedule: NpcSchedule, table: ShopHoursTable): NpcSchedule {
  const duty = schedule.duty;
  if (!duty || !isShopId(duty.mapId)) {
    const closed = (entry: ScheduleEntry) => entry.visit && !isShopOpenAt(entry.visit.shop, entry.visit.openAt ?? entry.start, table);
    if (!schedule.entries.some(closed)) return schedule;
    return { ...schedule, entries: schedule.entries.map(entry =>
      closed(entry) ? { ...entry, stops: entry.visit!.closedStops } : entry) };
  }
  const hours = table[duty.mapId];
  if (hours.openMinute === duty.from && hours.closeMinute === duty.to) return schedule;
  const scale = (hours.closeMinute - hours.openMinute) / (duty.to - duty.from);
  const entries = schedule.entries.map((entry) => {
    const minute = entry.start < duty.from ? hours.openMinute + entry.start - duty.from
      : entry.start >= duty.to ? hours.closeMinute + entry.start - duty.to
      : hours.openMinute + (entry.start - duty.from) * scale;
    return { ...entry, start: Math.max(0, Math.min(1439, minute)) };
  });
  return { ...schedule, duty: { ...duty, from: hours.openMinute, to: hours.closeMinute }, entries };
}
