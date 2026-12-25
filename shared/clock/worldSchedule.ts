/**
 * 41 号方案：前后端真正共用的小镇时区与营业时间规则（纯函数，无 DOM / 存储 / 网络）。
 *
 * - 小镇使用一个固定 IANA 时区（默认 Asia/Shanghai），1 现实分钟 = 1 小镇分钟，不加速、不暂停；
 * - 营业时间只决定「新业务能不能开始」，已经在店里的人可以完成或取消并安全离场（由服务端 visit 记录判定）；
 * - 时间条件统一为当地时间的 [open, close)，不跨午夜。
 * 这里的规则只影响作息与营业呈现，不改变银行计息、零花钱、短信等既有权威日期规则。
 *
 * 59 号：四个营业场所的营业表、班次截止、来访有效性与「命令能不能开始」的规则本体也只在这里写一份
 * （VENUE_HOURS / BUS_DRIVER_SHIFT_CUTOFF / canStartCommand）；客户端 game/src/core/service 与服务端
 * server/src/service/serviceLifecycle.ts 都读这一份，不各自手抄营业时间或时区偏移。
 */
export const TOWN_TIME_ZONE = 'Asia/Shanghai';

/**
 * 店铺业务的类型。shared 里的模块在运行时互不 import（服务端 NodeNext 与游戏打包器的扩展名规则不同，
 * 除 `import type` 以外不 import 别的 shared 文件），这组值与 shared/protocol.ts 的 ShopOperationKind 相同，
 * 由 server/tests/clock/shopHours.test.ts 做编译期比对。
 */
export type ShopOperationKind = 'shopping' | 'work_order' | 'bank_business';

/**
 * 有营业时间的地点。48 号新增公交公司（bus_company）；52 号新增星光美容院（hair_salon，08:00–21:00 无午休阻断）。
 */
export const SHOP_IDS = ['supermarket', 'bank', 'bus_company', 'hair_salon', 'boutique'] as const;
export type ShopId = (typeof SHOP_IDS)[number];

export interface ShopHours {
  /** 开门时刻（当地分钟数，0..1439） */
  readonly openMinute: number;
  /** 打烊时刻（当地分钟数，1..1440；等于 1440 表示营业到午夜） */
  readonly closeMinute: number;
}

/**
 * 四个营业场所的营业表（单一来源；超市 08:00–21:00、银行 09:00–19:00、公交公司 07:00–22:00、美容院 08:00–21:00，小镇户外全天开放）。
 * 59 号：营业时间只在下面这一张表里写一次——客户端（game/src/core/service）与服务端（server/src/service/serviceLifecycle.ts）
 * 都从这里读，不再各处手抄；`SHOP_HOURS` 是它的旧名（同一个对象）。
 */
export const VENUE_HOURS: Readonly<Record<ShopId, ShopHours>> = {
  supermarket: { openMinute: 8 * 60, closeMinute: 21 * 60 },
  bank: { openMinute: 9 * 60, closeMinute: 19 * 60 },
  bus_company: { openMinute: 7 * 60, closeMinute: 22 * 60 },
  hair_salon: { openMinute: 8 * 60, closeMinute: 21 * 60 },
  boutique: { openMinute: 9 * 60, closeMinute: 20 * 60 },
};

export type ShopHoursTable = Readonly<Record<ShopId, ShopHours>>;
export const SHOP_HOURS: ShopHoursTable = VENUE_HOURS;

/**
 * 公交司机末班接单截止（当地分钟数，21:45）：之后不再新接整圈的司机班次；售票任务不受它限制（只受 22:00 打烊）。
 * 与 shared/bus_company/bus.ts 的 BUS_LAST_DRIVER_TASK_MINUTE 同值——shared 模块互不 import，两处由 server/tests/service/doc59ServiceLifecycle.test.ts 核对一致。
 */
export const BUS_DRIVER_SHIFT_CUTOFF = 21 * 60 + 45;

export function isShopId(value: unknown): value is ShopId {
  return typeof value === 'string' && (SHOP_IDS as readonly string[]).includes(value);
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export interface LocalDateTime {
  readonly dateKey: string;
  /** 0 = 周日 … 6 = 周六 */
  readonly weekday: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly minuteOfDay: number;
}

const WEEKDAYS: Readonly<Record<string, number>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** 把 UTC 毫秒投影成小镇当地日期、星期与分钟数（跨午夜与夏令时交给 Intl，不手写偏移） */
export function localDateTime(nowMs: number, timeZone: string = TOWN_TIME_ZONE): LocalDateTime {
  const parts = partsFormatter(timeZone).formatToParts(new Date(nowMs));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const hour = Number(get('hour'));
  const minute = Number(get('minute'));
  return {
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    weekday: WEEKDAYS[get('weekday')] ?? 0,
    hour,
    minute,
    second: Number(get('second')),
    minuteOfDay: hour * 60 + minute,
  };
}

export function localMinuteOfDay(nowMs: number, timeZone: string = TOWN_TIME_ZONE): number {
  return localDateTime(nowMs, timeZone).minuteOfDay;
}

/** 任意一份营业时间表在某一分钟是否营业：[open, close)，不跨午夜 */
export function isHoursOpenAt(hours: ShopHours, minuteOfDay: number): boolean {
  return minuteOfDay >= hours.openMinute && minuteOfDay < hours.closeMinute;
}

export function isShopOpenAt(shopId: ShopId, minuteOfDay: number, table: ShopHoursTable = SHOP_HOURS): boolean {
  return isHoursOpenAt(table[shopId], minuteOfDay);
}

export function isShopOpenAtInstant(shopId: ShopId, nowMs: number, timeZone: string = TOWN_TIME_ZONE, table: ShopHoursTable = SHOP_HOURS): boolean {
  return isShopOpenAt(shopId, localMinuteOfDay(nowMs, timeZone), table);
}

// ───────────────────── 59 号：营业场所的统一读数（与上面的店铺规则是同一份实现，只是 59 服务层用的名字） ─────────────────────

/** 某一刻在小镇当地的当日分钟数 [0, 1440)：时区是 Asia/Shanghai，跨午夜 / 夏令时交给 Intl，任何地方都不再手写 +8 */
export const venueMinuteOfDay = localMinuteOfDay;

/** 某个营业场所某一刻是否营业 */
export const isVenueOpen = isShopOpenAtInstant;

/** 距离下一次开门还有多少分钟（营业中返回 0） */
export function minutesUntilNextOpen(shopId: ShopId, minuteOfDay: number, table: ShopHoursTable = SHOP_HOURS): number {
  const hours = table[shopId];
  if (isShopOpenAt(shopId, minuteOfDay, table)) return 0;
  return minuteOfDay < hours.openMinute ? hours.openMinute - minuteOfDay : 1440 - minuteOfDay + hours.openMinute;
}

/** 距离打烊还有多少分钟（已打烊返回 0） */
export function minutesUntilClose(shopId: ShopId, minuteOfDay: number, table: ShopHoursTable = SHOP_HOURS): number {
  const hours = table[shopId];
  return isShopOpenAt(shopId, minuteOfDay, table) ? hours.closeMinute - minuteOfDay : 0;
}

/**
 * 打烊后不再接受新业务的权威命令 → 所属店铺；其余命令不受营业表限制。
 * 48 号的公交命令都归公交公司：售卡、接任务、预约、付款是「新业务」；上车、到站下车、交回任务是把已开始的事办完。
 */
export const COMMAND_SHOP: Readonly<Record<string, ShopId>> = {
  issue_market_work_task: 'supermarket',
  complete_market_work: 'supermarket',
  buy_bag: 'supermarket',
  bank_exchange: 'bank',
  bank_deposit: 'bank',
  bank_withdraw_deposit: 'bank',
  bank_claim_interest: 'bank',
  purchase_bus_pass: 'bus_company',
  issue_bus_work_task: 'bus_company',
  reserve_bus_ride: 'bus_company',
  pay_bus_ride: 'bus_company',
  board_bus_ride: 'bus_company',
  finish_bus_ride: 'bus_company',
  complete_bus_work_task: 'bus_company',
  beauty_service_purchase: 'hair_salon',
  issue_service_work: 'hair_salon',
  issue_fashion_work: 'boutique',
  advance_fashion_work: 'boutique',
  complete_fashion_work: 'boutique',
  cancel_fashion_work: 'boutique',
  fashion_finish: 'boutique',
  fashion_pet: 'boutique',
  advance_service_work: 'hair_salon',
  complete_service_work: 'hair_salon',
  cancel_service_work: 'hair_salon',
};

/** 48 号的公交命令：它们「已开始的事」记在服务端的乘车 / 任务表里，不进 shop_operations */
export const BUS_COMMAND_KINDS: ReadonlySet<string> = new Set([
  'purchase_bus_pass',
  'issue_bus_work_task',
  'reserve_bus_ride',
  'pay_bus_ride',
  'board_bus_ride',
  'finish_bus_ride',
  'cancel_bus_ride',
  'complete_bus_work_task',
  'release_bus_work_task',
]);

/** 52 号的服务型工作命令：进行中的工单记在 service_work_tasks 表里，不进 shop_operations */
export const SERVICE_WORK_COMMAND_KINDS: ReadonlySet<string> = new Set([
  'issue_service_work',
  'advance_service_work',
  'complete_service_work',
  'cancel_service_work',
]);

/**
 * 某条权威命令在打烊后是否需要「仍在店内」的来访记录（只看店铺，不区分新业务 / 完成业务）
 */
export function commandShop(kind: string, scene?: string): ShopId | null {
  if (kind === 'checkout_purchase') return scene === 'supermarket' || scene === 'boutique' ? scene : null;
  return (COMMAND_SHOP as Readonly<Record<string, ShopId>>)[kind] ?? null;
}

export interface ShopCommandPolicy {
  readonly shop: ShopId;
  /**
   * 打烊后怎么处理：
   * - 'started'：把打烊前已经开始的那笔事办完（超市结账、交回已接的工单、已取号的柜台业务）。
   *   必须有一笔服务端确认过、仍在进行中的业务记录，且业务类型与这条命令对得上；
   *   已经开始的事不受固定时限阻断，办完或取消为止（43 号 §11.5）。
   * - 'open'：纯粹新开一笔业务（接新工单、买包），只在营业时间内办理；打烊后只给很短的宽限（请求在打烊前已发出）。
   */
  readonly afterClose: 'started' | 'open';
}

/** 打烊后新业务的宽限（分钟）：请求在打烊前已发出、路上耽误了几秒的情况 */
export const SHOP_CLOSE_GRACE_MINUTES = 2;

const STARTED_AFTER_CLOSE = new Set([
  'advance_fashion_work', 'complete_fashion_work', 'cancel_fashion_work',
  'complete_market_work',
  'bank_exchange',
  'bank_deposit',
  'bank_withdraw_deposit',
  'bank_claim_interest',
  // 48 号：已付款的乘车可以上车、坐到站下车；已接的公交工作任务可以交回
  'board_bus_ride',
  'finish_bus_ride',
  'complete_bus_work_task',
  // 52 号：已签发的美容院工单可以推进、完成或取消
  'advance_service_work',
  'complete_service_work',
  'cancel_service_work',
]);
const OPEN_ONLY = new Set([
  'issue_fashion_work', 'fashion_finish', 'fashion_pet',
  'issue_market_work_task',
  'buy_bag',
  // 48 号：售卡、接新任务、新预约、付款都是打烊后不再开始的新业务
  'purchase_bus_pass',
  'issue_bus_work_task',
  'reserve_bus_ride',
  'pay_bus_ride',
  // 52 号：美容院顾客下单与新领工单仅营业时间可开始（含 2 分钟宽限）
  'beauty_service_purchase',
  'issue_service_work',
]);

/** 某条权威命令的店铺与打烊后的规则（服务端按它验证新业务与完成业务的区别） */
export function commandShopPolicy(kind: string, scene?: string): ShopCommandPolicy | null {
  if (kind === 'checkout_purchase') {
    const shop = commandShop(kind, scene);
    return shop ? { shop, afterClose: 'started' } : null;
  }
  if (STARTED_AFTER_CLOSE.has(kind)) return { shop: (COMMAND_SHOP as Readonly<Record<string, ShopId>>)[kind], afterClose: 'started' };
  if (OPEN_ONLY.has(kind)) return { shop: (COMMAND_SHOP as Readonly<Record<string, ShopId>>)[kind], afterClose: 'open' };
  return null;
}

/** 一条命令需要哪一类店铺业务记录（43 号 §3：开始记录与完成命令必须对得上） */
export interface CommandOperation {
  readonly shop: ShopId;
  readonly kind: VenueOperationKind;
  /**
   * 这笔业务记在哪张权威表；省略 = shop_operations（超市 / 银行的业务记录）。
   * 公交、美容院的业务记在各自的任务表里，由各自的任务表判定「已开始」（server/src/bus_company/bus.ts、beauty.ts）。
   */
  readonly record?: VenueOperationRecord;
}

/**
 * 59 号：公交 / 美容院的业务类型。它们的「已开始」记在各自任务表，不进 shop_operations，
 * 所以不在 ShopOperationKind（协议 ShopOperationDto）里。
 */
export type BusOperationKind = 'bus_ride' | 'bus_work';
export type BeautyOperationKind = 'beauty_work';
/** 四个营业场所的业务类型：超市 / 银行三类 + 公交两类 + 美容院一类 */
export type VenueOperationKind = ShopOperationKind | BusOperationKind | BeautyOperationKind;
/** 不进 shop_operations 的业务记录所在的权威表 */
export type VenueOperationRecord = 'bus_rides' | 'bus_work_tasks' | 'service_work_tasks';

/**
 * 59 号：办公交 / 美容院「已开始的事」的命令 → 所属店铺、业务类型与记录所在的表（逐条对照 server/src/bus_company/bus.ts、beauty.ts）。
 * 纯新开一笔的命令（售卡、接新任务、新预约、付款、顾客下单、新领工单）和 buy_bag 一样不需要业务记录，不在这里。
 */
const VENUE_OPERATION_OF_COMMAND: Readonly<Record<string, CommandOperation>> = {
  board_bus_ride: { shop: 'bus_company', kind: 'bus_ride', record: 'bus_rides' },
  finish_bus_ride: { shop: 'bus_company', kind: 'bus_ride', record: 'bus_rides' },
  cancel_bus_ride: { shop: 'bus_company', kind: 'bus_ride', record: 'bus_rides' },
  complete_bus_work_task: { shop: 'bus_company', kind: 'bus_work', record: 'bus_work_tasks' },
  release_bus_work_task: { shop: 'bus_company', kind: 'bus_work', record: 'bus_work_tasks' },
  advance_service_work: { shop: 'hair_salon', kind: 'beauty_work', record: 'service_work_tasks' },
  complete_service_work: { shop: 'hair_salon', kind: 'beauty_work', record: 'service_work_tasks' },
  cancel_service_work: { shop: 'hair_salon', kind: 'beauty_work', record: 'service_work_tasks' },
};

/** 某条权威命令办的是哪一类店铺业务、记在哪张表；不是店铺业务、或纯新开一笔不需要记录的命令返回 null */
export function commandOperation(kind: string, scene?: string): CommandOperation | null {
  if (kind === 'checkout_purchase') {
    const shop = commandShop(kind, scene);
    return shop ? { shop, kind: 'shopping' } : null;
  }
  if (kind === 'complete_market_work') return { shop: 'supermarket', kind: 'work_order' };
  const venueOperation = VENUE_OPERATION_OF_COMMAND[kind];
  if (venueOperation) return venueOperation;
  if (COMMAND_SHOP[kind] === 'bank' && STARTED_AFTER_CLOSE.has(kind)) return { shop: 'bank', kind: 'bank_business' };
  return null;
}

/**
 * 一条权威命令归哪家店——不管是营业时间内才能新开的业务、打烊后接着办完的事、还是不受营业表限制的收尾
 * （取消乘车、放回工作任务）。纯新开的业务看 commandShopPolicy，其余看 commandOperation；不是店铺业务返回 null。
 */
export function commandVenue(kind: string, scene?: string): ShopId | null {
  return commandShopPolicy(kind, scene)?.shop ?? commandOperation(kind, scene)?.shop ?? null;
}

/** 每种银行业务（取号时选定）允许办的命令：兑换号不能拿去办新存款 */
export const BANK_BUSINESS_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  exchange: ['bank_exchange'],
  deposit: ['bank_deposit', 'bank_claim_interest'],
  withdraw: ['bank_withdraw_deposit', 'bank_claim_interest'],
  inquiry: ['bank_claim_interest'],
};

export const BANK_BUSINESSES: readonly string[] = Object.keys(BANK_BUSINESS_COMMANDS);

/**
 * 一笔进行中的业务记录能不能用来办这条命令：
 * 店铺、类型对得上；工单还要求是同一张工单、同一个岗位；银行要求取号时选的业务包含这条命令。
 */
export function operationAllowsCommand(
  operation: { readonly shopId: string; readonly kind: string; readonly business: string; readonly operationId: string },
  command: { readonly kind: string; readonly scene?: string; readonly taskId?: string; readonly jobKind?: string },
): boolean {
  const need = commandOperation(command.kind, command.scene);
  // 公交 / 美容院的业务记在各自任务表里：shop_operations 的记录（哪一家、哪一类都对不上）不能用来办这些命令
  if (!need || need.record !== undefined) return false;
  if (operation.shopId !== need.shop || operation.kind !== need.kind) return false;
  if (operation.kind === 'work_order') return command.taskId === operation.operationId && command.jobKind === operation.business;
  if (operation.kind === 'bank_business') return (BANK_BUSINESS_COMMANDS[operation.business] ?? []).includes(command.kind);
  return true;
}

/** 办完这条命令之后，这笔业务是否就此结束（银行一笔业务可以连办几条同类命令，由取号结束来收尾） */
export function commandCompletesOperation(kind: string): boolean {
  return kind === 'checkout_purchase' || kind === 'complete_market_work';
}

/** 每一类业务属于哪家店：超市 / 银行三类各归各店，公交两类归公交公司，美容院一类归美容院 */
export function shopOfOperationKind(kind: VenueOperationKind): ShopId {
  switch (kind) {
    case 'bank_business':
      return 'bank';
    case 'bus_ride':
    case 'bus_work':
      return 'bus_company';
    case 'beauty_work':
      return 'hair_salon';
    case 'shopping':
    case 'work_order':
      return 'supermarket';
  }
}

/** 距离最近一次打烊过去了多少毫秒（营业中返回 0） */
export function msSinceLastClose(shopId: ShopId, nowMs: number, timeZone: string = TOWN_TIME_ZONE, table: ShopHoursTable = SHOP_HOURS): number {
  const hours = table[shopId];
  const minute = localMinuteOfDay(nowMs, timeZone);
  if (minute >= hours.openMinute && minute < hours.closeMinute) return 0;
  const sinceCloseMinutes = minute >= hours.closeMinute ? minute - hours.closeMinute : minute + 1440 - hours.closeMinute;
  return sinceCloseMinutes * 60_000 + ((nowMs % 60_000) + 60_000) % 60_000;
}

/** 营业时段的长度（分钟） */
export function shopHoursSpan(shopId: ShopId, table: ShopHoursTable = SHOP_HOURS): number {
  return table[shopId].closeMinute - table[shopId].openMinute;
}

// ───────────────────── 59 号：来访有效性 + 「这条命令现在能不能开始」的纯判定（43 号 §11.5 的规则本体） ─────────────────────
//
// server/src/economy/economy.ts 的 visitStillValid / assertShopVisit 直接转调这两个函数（不再各写一份同样的判断）；
// 它们是同一条规则的纯函数版（不查库：来访时刻、各域自己查到的「已开始」由调用方传入），
// 由 server/tests/service/doc59ServiceLifecycle.test.ts 用注入时钟逐个边界与真实接口的结果核对，并把换掉之前的旧逻辑留作对照。

/** 在店里多久没有任何活动，来访就算失效 */
export const SHOP_VISIT_IDLE_TIMEOUT_MS = 60 * 60_000;
/** 过了下一次开门多久之后，昨天进店的来访彻底失效 */
export const SHOP_VISIT_NEXT_OPEN_LEEWAY_MS = 15 * 60_000;

/** 一次来访在服务端记下的两个时刻（shop_visits 的 entered_at / last_active_at） */
export interface ShopVisitTimes {
  readonly enteredAtMs: number;
  readonly lastActiveAtMs: number;
  readonly enteredWorldAtMs?: number;
}

/**
 * 来访是否仍然有效：进店时在营业时间内、最近一次活动在 60 分钟内、且还没到下一次开门之后的 15 分钟。
 * 没有来访记录（从没登记、离店已注销）一律无效。
 */
export function isShopVisitValid(
  shopId: ShopId, visit: ShopVisitTimes | null | undefined, realNowMs: number,
  worldNowMs = realNowMs, table: ShopHoursTable = SHOP_HOURS,
): boolean {
  if (!visit || !Number.isFinite(realNowMs) || !Number.isFinite(worldNowMs) || !Number.isFinite(visit.lastActiveAtMs)) return false;
  const enteredWorldAtMs = visit.enteredWorldAtMs ?? visit.enteredAtMs;
  if (!Number.isFinite(enteredWorldAtMs) || worldNowMs < enteredWorldAtMs || !isShopOpenAtInstant(shopId, enteredWorldAtMs, undefined, table)) return false;
  if (realNowMs - visit.lastActiveAtMs > SHOP_VISIT_IDLE_TIMEOUT_MS) return false;
  // 从进店到下一次开门：当天剩余营业分钟 + 闭店分钟（1440 − 营业时长）
  const enteredMinute = localMinuteOfDay(enteredWorldAtMs);
  const remainingOpen = table[shopId].closeMinute - enteredMinute;
  const nextOpenMs = Math.floor(enteredWorldAtMs / 60_000) * 60_000 + (remainingOpen + (1440 - shopHoursSpan(shopId, table))) * 60_000;
  return worldNowMs < nextOpenMs + SHOP_VISIT_NEXT_OPEN_LEEWAY_MS;
}

export function withinShopCloseGrace(
  shopId: ShopId, visit: ShopVisitTimes | null | undefined, realNowMs: number,
  worldNowMs = realNowMs, table: ShopHoursTable = SHOP_HOURS,
): boolean {
  return isShopVisitValid(shopId, visit, realNowMs, worldNowMs, table) &&
    msSinceLastClose(shopId, worldNowMs, undefined, table) <= SHOP_CLOSE_GRACE_MINUTES * 60_000;
}

export interface CommandStartContext {
  readonly kind: string;
  readonly scene?: string;
  /** 服务端权威时钟 */
  readonly nowMs: number;
  readonly worldNowMs?: number;
  readonly shopHours?: ShopHoursTable;
  readonly withinCloseGrace?: boolean;
  /** 这个角色在这家店的来访记录；没有传 null / undefined */
  readonly visit?: ShopVisitTimes | null;
  /**
   * 打烊后「把已开始的事办完」：各域查过自己的权威表，确认这条命令办的那笔事仍在进行中
   * （超市 / 银行查 shop_operations，公交查 bus_rides / bus_work_tasks，美容院查 service_work_tasks）
   */
  readonly startedInProgress?: boolean;
}

export type CommandStartReason = 'open' | 'started' | 'close_grace' | 'not_shop_business';
export type CommandBlockReason = 'shop_closed';

export interface CommandStartDecision {
  readonly allowed: boolean;
  /** 这条命令的店铺规则；不是店铺业务为 null */
  readonly policy: ShopCommandPolicy | null;
  readonly reason: CommandStartReason | CommandBlockReason;
}

/**
 * 一条权威命令此刻能不能开始（与 server/src/economy/economy.ts 的 assertShopVisit 同一条规则，顺序也相同）：
 * 1. 不是店铺业务（没有 commandShopPolicy）：不受营业表限制；
 * 2. 营业中：放行；
 * 3. 打烊后「把已开始的事办完」（afterClose = 'started'，且服务端确认过那笔事仍在进行中）：放行，不受固定时限阻断；
 * 4. 打烊后只给很短的宽限（SHOP_CLOSE_GRACE_MINUTES）：仅限仍有有效来访、且距打烊不超过宽限——
 *    请求在打烊前已发出、路上耽误了几秒的情况。宽限对所有带店铺规则的命令一视同仁，包括纯新开的业务；
 *    距打烊按世界时钟毫秒计算，宽限截止含打烊后满 120000 ms。
 * 5. 其余：SHOP_CLOSED。
 */
export function canStartCommand(ctx: CommandStartContext): CommandStartDecision {
  const policy = commandShopPolicy(ctx.kind, ctx.scene);
  if (!policy) return { allowed: true, policy: null, reason: 'not_shop_business' };
  const worldNowMs = ctx.worldNowMs ?? ctx.nowMs;
  if (isShopOpenAtInstant(policy.shop, worldNowMs, undefined, ctx.shopHours)) return { allowed: true, policy, reason: 'open' };
  if (policy.afterClose === 'started' && ctx.startedInProgress === true) {
    return { allowed: true, policy, reason: 'started' };
  }
  if (ctx.withinCloseGrace ?? withinShopCloseGrace(policy.shop, ctx.visit, ctx.nowMs, worldNowMs, ctx.shopHours)) {
    return { allowed: true, policy, reason: 'close_grace' };
  }
  return { allowed: false, policy, reason: 'shop_closed' };
}

export function formatMinuteOfDay(minuteOfDay: number): string {
  const m = ((Math.floor(minuteOfDay) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

export function parseMinuteOfDay(text: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 24 || minute > 59 || (hour === 24 && minute > 0)) return null;
  return hour * 60 + minute;
}
