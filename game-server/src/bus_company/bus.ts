/**
 * 48 号 §5–§7：公交票卡、乘车与工作的服务端权威事务。
 *
 * 只由 economy.ts 的 executeCommand 在同一笔 SQLite 事务里调用：
 * - 票卡余额、乘车状态与退款标记、工作任务都存在独立的权威表（迁移 v8）里，云存档只投影；
 * - 现金一律走 shared/economy/economy.ts 既有的面额与找零规则（整数、最小 1 币）：付款 payCashFromWallet /
 *   debitAmountFromWallet，工资 creditWithCapacity；任何一步失败整笔回滚，绝不出现「扣了钱没给卡」；
 * - 顾客的钱从不进玩家钱包：售票任务只发工资；工资用与超市工单相同的 economy_claimed_events 防重；
 * - 客户端动画只是表现。服务端只校验它能确认的事：线路 / 车辆 / 站序、时间窗、唯一乘车、任务归属与防重、
 *   司机整圈的最短用时。不声称逐帧位置可验证。
 */
import { randomUUID } from 'node:crypto';
import {
  cloneCashBag,
  creditWithCapacity,
  debitAmountFromWallet,
  emptyCashBag,
  payCashFromWallet,
  sumCash,
  type CashBag,
  type DenomId,
  type PayCashResult,
  type WalletTierId,
} from '../../../shared/economy/economy.ts';
import {
  BUS_CARD_MAX_RIDES,
  BUS_CASH_FARE,
  BUS_CLERK_TASK_TTL_MS,
  BUS_CLERK_TASKS,
  BUS_CLERK_TASKS_PER_SHIFT,
  BUS_DRIVER_MIN_LOOP_MS,
  BUS_DRIVER_TASK_TTL_MS,
  BUS_DRIVER_TASKS,
  BUS_PRODUCTS,
  BUS_RIDE_RESERVE_TTL_MS,
  busClerkShiftKey,
  busRouteById,
  busRouteOfVehicle,
  busStopsAfter,
  canTopUpBusCard,
  isBusDriverLoopValid,
  isBusPassProduct,
  type BusRouteId,
  type BusStopId,
} from '../../../shared/bus_company/bus.ts';
import {
  BUS_COMMAND_KINDS,
  formatMinuteOfDay,
  localDateTime,
} from '../../../shared/clock/worldSchedule.ts';
import type { BusCardDto, BusCommandPayload, BusRideDto, BusWorkTaskDto } from '../../../shared/protocol.ts';
import type { Db } from '../db.ts';
import type { WorldClockSnapshot } from '../../../shared/gm/gmClock.ts';
import { AppError, notFound, validationFailed as badRequest } from '../errors.ts';
import {
  canAcceptNewVenueTask,
  isTaskExpiredByWallClock,
  projectActiveTask,
  type ActiveTaskInput,
  type ActiveTaskProjection,
  type ActiveTaskSources,
  type CanAcceptNewVenueTaskResult,
  type VenueTaskAdmissionContext,
} from '../service/serviceLifecycle.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

/** 服务端生成的编号（卡 / 乘车 / 任务）：12 位十六进制，不带连字符 */
const shortId = (): string => randomUUID().replaceAll('-', '').slice(0, 12);

const RIDE_COLUMNS =
  'ride_id, user_id, character_id, bus_id, route_id, from_stop, to_stop, status, payment_mode, paid_amount, refunded, created_at, expires_at, paid_at, aboard_at, ended_at';
const TASK_COLUMNS = 'task_id, job, task_key, route_id, bus_id, wage, status, shift_key, issued_at, expires_at, completed_at';

interface CardRow {
  card_id: string;
  rides: number;
}

interface RideRow {
  ride_id: string;
  user_id: string;
  character_id: string;
  bus_id: string;
  route_id: string;
  from_stop: string;
  to_stop: string;
  status: string;
  payment_mode: string | null;
  paid_amount: number;
  refunded: number;
  created_at: number;
  expires_at: number;
  paid_at: number | null;
  aboard_at: number | null;
  ended_at: number | null;
}

interface TaskRow {
  task_id: string;
  job: string;
  task_key: string;
  route_id: string | null;
  bus_id: string | null;
  wage: number;
  status: string;
  shift_key: string;
  issued_at: number;
  expires_at: number;
  completed_at: number | null;
}

/** executeCommand 传给公交事务的上下文（钱包是唯一会被改写的字段） */
export interface BusCommandContext {
  readonly db: Db;
  readonly userId: string;
  readonly characterId: string;
  readonly commandId: string;
  readonly nowMs: number;
  readonly timing: WorldClockSnapshot;
  readonly withinCloseGrace: boolean;
  readonly nowIso: string;
  /** 随身钱包：扣款、找零、退款、工资都直接替换它；executeCommand 最后把它写回存档 */
  wallet: CashBag;
  readonly walletTier: WalletTierId;
  readonly receiptCount: number;
  /** 工资金额上限（与超市工单同一个上限） */
  readonly workRewardCap: number;
}

type BusCommandOf<K extends BusCommandPayload['kind']> = Extract<BusCommandPayload, { kind: K }>;

export function isBusCommand(command: { kind: string }): command is BusCommandPayload {
  return BUS_COMMAND_KINDS.has(command.kind);
}

// ───────────────────── 读取（投影与打烊后的「已开始」判定共用；纯读不写盘） ─────────────────────

function readCardRow(db: Db, userId: string, characterId: string): CardRow | undefined {
  return db.raw.prepare('SELECT card_id, rides FROM bus_cards WHERE user_id = ? AND character_id = ?').get(userId, characterId) as CardRow | undefined;
}

function rideById(db: Db, rideId: unknown): RideRow | undefined {
  if (typeof rideId !== 'string' || !ID_RE.test(rideId)) return undefined;
  return db.raw.prepare(`SELECT ${RIDE_COLUMNS} FROM bus_rides WHERE ride_id = ?`).get(rideId) as RideRow | undefined;
}

function ownRideRow(db: Db, userId: string, characterId: string, rideId: unknown): RideRow | undefined {
  const row = rideById(db, rideId);
  return row && row.user_id === userId && row.character_id === characterId ? row : undefined;
}

function activeRideRow(db: Db, userId: string, characterId: string): RideRow | undefined {
  return db.raw
    .prepare(
      `SELECT ${RIDE_COLUMNS} FROM bus_rides
       WHERE user_id = ? AND character_id = ? AND status IN ('reserved', 'paid', 'aboard') LIMIT 1`,
    )
    .get(userId, characterId) as RideRow | undefined;
}

function openTaskRow(db: Db, userId: string, characterId: string): TaskRow | undefined {
  return db.raw
    .prepare(`SELECT ${TASK_COLUMNS} FROM bus_work_tasks WHERE user_id = ? AND character_id = ? AND status = 'issued' LIMIT 1`)
    .get(userId, characterId) as TaskRow | undefined;
}

function ownTaskRow(db: Db, userId: string, characterId: string, taskId: unknown): TaskRow | undefined {
  if (typeof taskId !== 'string' || !ID_RE.test(taskId)) return undefined;
  return db.raw
    .prepare(`SELECT ${TASK_COLUMNS} FROM bus_work_tasks WHERE task_id = ? AND user_id = ? AND character_id = ?`)
    .get(taskId, userId, characterId) as TaskRow | undefined;
}

function rideDto(row: RideRow): BusRideDto {
  return {
    rideId: row.ride_id,
    busId: row.bus_id,
    routeId: row.route_id as BusRideDto['routeId'],
    fromStop: row.from_stop,
    toStop: row.to_stop,
    status: row.status as BusRideDto['status'],
    paymentMode: row.payment_mode as BusRideDto['paymentMode'],
    createdAt: row.created_at,
    expiresAt: row.status === 'reserved' ? row.expires_at : null,
    paidAt: row.paid_at,
    aboardAt: row.aboard_at,
  };
}

/** 售票任务只下发订单（顾客要什么、递来多少、应收多少），找零多少不下发 */
function taskDto(row: TaskRow): BusWorkTaskDto {
  const clerk = row.job === 'clerk' ? BUS_CLERK_TASKS.find((t) => t.id === row.task_key) : undefined;
  return {
    taskId: row.task_id,
    job: row.job as BusWorkTaskDto['job'],
    taskKey: row.task_key,
    wage: row.wage,
    routeId: (row.route_id as BusWorkTaskDto['routeId']) ?? null,
    busId: row.bus_id,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    order: clerk ? { productId: clerk.productId, tender: clerk.tender, price: clerk.price } : null,
  };
}

/** 一张卡；从没买过（含所有老存档）为 null */
export function readBusCard(db: Db, userId: string, characterId: string): BusCardDto | null {
  const row = readCardRow(db, userId, characterId);
  return row ? { cardId: row.card_id, rides: row.rides } : null;
}

/** 进行中的乘车（最多一条）；预约已过期的按「没有」处理（下一条命令会顺手把它记为取消） */
export function readActiveBusRide(db: Db, userId: string, characterId: string, nowMs: number): BusRideDto | null {
  const row = activeRideRow(db, userId, characterId);
  if (!row || (row.status === 'reserved' && isTaskExpiredByWallClock(row.expires_at, nowMs))) return null;
  return rideDto(row);
}

/** 手上还没交回、也没过期的工作任务（最多一张） */
export function readOpenBusWork(db: Db, userId: string, characterId: string, nowMs: number): BusWorkTaskDto | null {
  const row = openTaskRow(db, userId, characterId);
  if (!row || isTaskExpiredByWallClock(row.expires_at, nowMs)) return null;
  return taskDto(row);
}

/**
 * 59 号：进店 / 重连时恢复未结的公交工单 / 乘车——把当前进行中的那一条投影成 59 公共权威生命周期。
 * 工作任务只有 issued 一个未结状态；乘车 reserved→issued、paid / aboard→active。没有、或服务端时钟已过截止时刻，返回 null。
 * 只读投影，不改表、不改 DTO。
 */
export function openBusWorkProjection(db: Db, userId: string, characterId: string, nowMs: number): ActiveTaskProjection | null {
  const input = openBusWorkInput(db, userId, characterId, nowMs);
  return input ? projectActiveTask('bus_work_tasks', input, nowMs) : null;
}

export function activeBusRideProjection(db: Db, userId: string, characterId: string, nowMs: number): ActiveTaskProjection | null {
  const input = activeBusRideInput(db, userId, characterId, nowMs);
  return input ? projectActiveTask('bus_rides', input, nowMs) : null;
}

/** bus_work_tasks 的未结记录（手上那张没交回、也没过期的工作任务）原样装进投影输入；没有返回 null */
export function openBusWorkInput(db: Db, userId: string, characterId: string, nowMs: number): ActiveTaskInput | null {
  const task = readOpenBusWork(db, userId, characterId, nowMs);
  if (!task) return null;
  return {
    taskId: task.taskId,
    venueId: 'bus_company',
    serviceId: task.job,
    rawStatus: 'issued',
    roleId: task.job,
    issuedAtMs: task.issuedAt,
    expiresAtMs: task.expiresAt,
  };
}

/** bus_rides 的未结记录（进行中的乘车）原样装进投影输入；没有返回 null */
export function activeBusRideInput(db: Db, userId: string, characterId: string, nowMs: number): ActiveTaskInput | null {
  const ride = readActiveBusRide(db, userId, characterId, nowMs);
  if (!ride) return null;
  return {
    taskId: ride.rideId,
    venueId: 'bus_company',
    serviceId: ride.routeId,
    rawStatus: ride.status,
    issuedAtMs: ride.createdAt,
    expiresAtMs: ride.expiresAt,
  };
}

/** 公交这两张表在 activeTasks 传输里的读取器（economy.ts 把它和美容院、超市 / 银行的读取器一起交给 projectActiveTasksFor） */
export const BUS_ACTIVE_TASK_SOURCES: ActiveTaskSources = {
  bus_work_tasks: (db, userId, characterId, nowMs) => {
    const input = openBusWorkInput(db, userId, characterId, nowMs);
    return input ? [input] : [];
  },
  bus_rides: (db, userId, characterId, nowMs) => {
    const input = activeBusRideInput(db, userId, characterId, nowMs);
    return input ? [input] : [];
  },
};

/**
 * 打烊后「把已开始的事办完」：这条公交命令有没有一笔服务端确认过、仍在进行中的记录。
 * 乘车看状态（已付款才能上车、在车上才能下车），任务看是否已接且未过期；其余命令一律不算已开始。
 */
export function busOperationInProgress(
  db: Db,
  userId: string,
  characterId: string,
  command: { kind: string; taskId?: string; rideId?: string },
  nowMs: number,
): boolean {
  if (command.kind === 'board_bus_ride') return ownRideRow(db, userId, characterId, command.rideId)?.status === 'paid';
  if (command.kind === 'finish_bus_ride') return ownRideRow(db, userId, characterId, command.rideId)?.status === 'aboard';
  if (command.kind === 'complete_bus_work_task') {
    const task = ownTaskRow(db, userId, characterId, command.taskId);
    return Boolean(task && task.status === 'issued' && !isTaskExpiredByWallClock(task.expires_at, nowMs));
  }
  return false;
}

// ───────────────────── 小工具 ─────────────────────

function id(value: unknown, what: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw badRequest(`${what}不正确`);
  return value;
}

function text(value: unknown, what: string, max = 40): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) throw badRequest(`${what}不正确`);
  return value;
}

/** 业务上不执行（不是参数错误）：带稳定的 reason 和中英文引导，客户端按 code / 文案提示 */
function reject(status: number, reason: string, en: string, zh: string, extra: Record<string, unknown> = {}): AppError {
  return new AppError('COMMAND_REJECTED', status, zh, { reason, guidanceEn: en, ...extra });
}

function payOrThrow(res: PayCashResult): Extract<PayCashResult, { ok: true }> {
  if (res.ok) return res;
  const funds = res.reason === 'INSUFFICIENT_FUNDS' || res.reason === 'INVALID_PAID';
  throw new AppError(funds ? 'INSUFFICIENT_FUNDS' : 'WALLET_CAPACITY_EXCEEDED', 400, res.guidanceZh, {
    reason: res.reason,
    guidanceEn: res.guidanceEn,
  });
}

/** 客户端指定递过去的面额；没给、或给了个空袋子，都按「没指定」处理（由服务端挑面额并找零） */
function paidBagOf(value: unknown): Partial<Record<DenomId, number>> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const bag = cloneCashBag(value as Partial<Record<DenomId, number>>);
  return sumCash(bag) > 0 ? bag : undefined;
}

function requireOwnRide(ctx: BusCommandContext, value: unknown): RideRow {
  const rideId = id(value, '乘车编号');
  const row = ownRideRow(ctx.db, ctx.userId, ctx.characterId, rideId);
  if (!row) throw notFound('找不到这笔乘车');
  return row;
}

function requireOne(changes: number | bigint): void {
  if (Number(changes) !== 1) throw reject(409, 'STATE_CHANGED', 'It just changed. Please check again.', '状态刚刚变了，请重新查看');
}

function claimEvent(ctx: BusCommandContext, eventId: string, amount: number): boolean {
  const res = ctx.db.raw
    .prepare(
      `INSERT INTO economy_claimed_events (user_id, character_id, event_id, command_id, amount, created_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, character_id, event_id) DO NOTHING`,
    )
    .run(ctx.userId, ctx.characterId, eventId, ctx.commandId, amount, ctx.nowIso);
  return Number(res.changes) === 1;
}

function eventClaimed(ctx: BusCommandContext, eventId: string): boolean {
  return Boolean(
    ctx.db.raw
      .prepare('SELECT 1 FROM economy_claimed_events WHERE user_id = ? AND character_id = ? AND event_id = ?')
      .get(ctx.userId, ctx.characterId, eventId),
  );
}

// ───────────────────── 票卡 ─────────────────────

function purchasePass(ctx: BusCommandContext, cmd: BusCommandOf<'purchase_bus_pass'>): Record<string, unknown> {
  // 套餐、次数、价格只从服务端目录读；客户端带什么都不信
  const product = BUS_PRODUCTS.find((p) => p.id === cmd.productId);
  if (!product) throw reject(400, 'UNKNOWN_PRODUCT', 'There is no such bus pass.', '没有这个公交套餐');
  if (!isBusPassProduct(product.id)) {
    throw reject(400, 'NOT_A_PASS', 'A single ticket is paid for when you get on the bus.', '现金单程票是上车时付的，不用在这里买哦');
  }
  const card = readCardRow(ctx.db, ctx.userId, ctx.characterId);
  const current = card?.rides ?? 0;
  if (!canTopUpBusCard(current, product.rides)) {
    throw reject(400, 'CARD_CAPACITY', `A bus card holds at most ${BUS_CARD_MAX_RIDES} rides. Use some rides first.`, `公交卡最多存 ${BUS_CARD_MAX_RIDES} 次，先用掉一些再充值吧`, {
      maxRides: BUS_CARD_MAX_RIDES,
      rides: current,
      adding: product.rides,
    });
  }
  // 先算付款（失败时什么都不改），再改卡
  const paid = paidBagOf(cmd.paid);
  const pay = payOrThrow(
    paid
      ? payCashFromWallet(ctx.wallet, product.price, paid, ctx.walletTier, ctx.receiptCount)
      : debitAmountFromWallet(ctx.wallet, product.price, ctx.walletTier, ctx.receiptCount),
  );
  ctx.wallet = pay.nextWallet;
  const rides = current + product.rides;
  let cardId: string;
  if (card) {
    cardId = card.card_id;
    ctx.db.raw.prepare('UPDATE bus_cards SET rides = ?, updated_at = ? WHERE user_id = ? AND character_id = ?').run(rides, ctx.nowIso, ctx.userId, ctx.characterId);
  } else {
    cardId = `bcard_${shortId()}`;
    ctx.db.raw
      .prepare('INSERT INTO bus_cards (user_id, character_id, card_id, rides, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ctx.userId, ctx.characterId, cardId, rides, ctx.nowIso, ctx.nowIso);
  }
  return {
    card: { cardId, rides },
    productId: product.id,
    ridesAdded: product.rides,
    price: product.price,
    savedVsCash: product.rides * BUS_CASH_FARE - product.price,
    changeAmount: pay.changeAmount,
    changeBag: pay.change,
  };
}

// ───────────────────── 乘车：reserved → paid → aboard → alighted | cancelled ─────────────────────

function reserveRide(ctx: BusCommandContext, cmd: BusCommandOf<'reserve_bus_ride'>): Record<string, unknown> {
  const route = busRouteById(cmd.routeId);
  if (!route) throw badRequest('没有这条公交线路');
  const vehicleRoute = busRouteOfVehicle(cmd.busId);
  if (!vehicleRoute || vehicleRoute.id !== route.id) throw badRequest('这辆车不跑这条线路');
  const fromStop = text(cmd.fromStop, '上车站');
  const toStop = text(cmd.toStop, '目的站');
  const reachable = busStopsAfter(route.id, fromStop);
  if (reachable.length === 0) throw badRequest('这条线路上没有这个上车站');
  if (!reachable.includes(toStop as BusStopId)) throw badRequest('目的站不是这条线路上车之后能到的站');

  const wantedId = cmd.rideId === undefined || cmd.rideId === null ? null : id(cmd.rideId, '乘车编号');
  const active = activeRideRow(ctx.db, ctx.userId, ctx.characterId);
  if (active) {
    if (active.status === 'reserved' && active.expires_at <= ctx.nowMs) {
      // 过期没付款的预约：释放座位（从没扣过钱，不涉及退款）
      ctx.db.raw.prepare("UPDATE bus_rides SET status = 'cancelled', ended_at = ? WHERE ride_id = ? AND status = 'reserved'").run(ctx.nowMs, active.ride_id);
    } else if (wantedId && active.ride_id === wantedId && active.bus_id === cmd.busId && active.from_stop === fromStop && active.to_stop === toStop) {
      return { ride: rideDto(active), reused: true };
    } else {
      throw reject(409, 'RIDE_ACTIVE', 'You already have a trip in progress. Finish or cancel it first.', '你已经有一个进行中的乘车，先处理它再来', {
        rideId: active.ride_id,
        status: active.status,
      });
    }
  }

  const expiresAt = ctx.nowMs + BUS_RIDE_RESERVE_TTL_MS;
  const existing = wantedId ? rideById(ctx.db, wantedId) : undefined;
  if (existing) {
    // 同一个编号：只认「自己名下、没动过钱」的旧记录（取消或过期的预约），原样重新预约；其余一律拒绝
    const mine = existing.user_id === ctx.userId && existing.character_id === ctx.characterId;
    if (!mine || existing.payment_mode !== null) {
      throw reject(409, 'RIDE_ID_USED', 'This trip number has already been used.', '这个乘车编号已经用过了');
    }
    const res = ctx.db.raw
      .prepare(
        `UPDATE bus_rides SET bus_id = ?, route_id = ?, from_stop = ?, to_stop = ?, status = 'reserved', created_at = ?, expires_at = ?, ended_at = NULL
         WHERE ride_id = ? AND status = 'cancelled' AND payment_mode IS NULL`,
      )
      .run(cmd.busId, route.id, fromStop, toStop, ctx.nowMs, expiresAt, existing.ride_id);
    requireOne(res.changes);
    return {
      ride: rideDto({ ...existing, bus_id: cmd.busId, route_id: route.id, from_stop: fromStop, to_stop: toStop, status: 'reserved', created_at: ctx.nowMs, expires_at: expiresAt, ended_at: null }),
      reused: false,
    };
  }

  const rideId = wantedId ?? `ride_${shortId()}`;
  ctx.db.raw
    .prepare(
      `INSERT INTO bus_rides
       (ride_id, user_id, character_id, bus_id, route_id, from_stop, to_stop, status, payment_mode, paid_amount, refunded, created_at, expires_at, paid_at, aboard_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', NULL, 0, 0, ?, ?, NULL, NULL, NULL)`,
    )
    .run(rideId, ctx.userId, ctx.characterId, cmd.busId, route.id, fromStop, toStop, ctx.nowMs, expiresAt);
  return {
    ride: {
      rideId,
      busId: cmd.busId,
      routeId: route.id,
      fromStop,
      toStop,
      status: 'reserved',
      paymentMode: null,
      createdAt: ctx.nowMs,
      expiresAt,
      paidAt: null,
      aboardAt: null,
    },
    reused: false,
  };
}

function payRide(ctx: BusCommandContext, cmd: BusCommandOf<'pay_bus_ride'>): Record<string, unknown> {
  const ride = requireOwnRide(ctx, cmd.rideId);
  if (ride.status !== 'reserved') {
    const paid = ride.status === 'paid';
    const why = paid ? '这趟车已经付过钱啦' : ride.status === 'aboard' ? '已经在车上啦' : '这笔乘车已经结束了';
    const whyEn = paid ? 'This trip has already been paid for.' : ride.status === 'aboard' ? 'You are already on the bus.' : 'This trip has already ended.';
    throw reject(409, 'RIDE_NOT_RESERVED', whyEn, why, { status: ride.status });
  }
  if (isTaskExpiredByWallClock(ride.expires_at, ctx.nowMs)) {
    throw reject(409, 'RESERVATION_EXPIRED', 'The seat was released because the booking ran out. Please book again.', '预约已经过期，座位已经释放，请重新预约');
  }

  let change = emptyCashBag();
  let changeAmount = 0;
  let cardRides: number | null = null;
  let paidAmount = 0;
  const paid = paidBagOf(cmd.paid);
  if (cmd.paymentMode === 'cash') {
    const pay = payOrThrow(
      paid
        ? payCashFromWallet(ctx.wallet, BUS_CASH_FARE, paid, ctx.walletTier, ctx.receiptCount)
        : debitAmountFromWallet(ctx.wallet, BUS_CASH_FARE, ctx.walletTier, ctx.receiptCount),
    );
    ctx.wallet = pay.nextWallet;
    change = pay.change;
    changeAmount = pay.changeAmount;
    paidAmount = BUS_CASH_FARE;
  } else if (cmd.paymentMode === 'card') {
    const card = readCardRow(ctx.db, ctx.userId, ctx.characterId);
    if (!card) throw reject(400, 'NO_CARD', 'You do not have a bus card yet. You can buy one at the bus company.', '你还没有公交卡，先去公交公司买一张吧');
    if (card.rides < 1) throw reject(400, 'CARD_EMPTY', 'Your bus card has no rides left. Top it up at the bus company.', '公交卡里没有次数了，先去充值吧');
    cardRides = card.rides - 1;
    const res = ctx.db.raw
      .prepare('UPDATE bus_cards SET rides = ?, updated_at = ? WHERE user_id = ? AND character_id = ? AND rides = ?')
      .run(cardRides, ctx.nowIso, ctx.userId, ctx.characterId, card.rides);
    requireOne(res.changes);
  } else {
    throw badRequest('未知的付款方式');
  }

  // 扣款 / 扣次数和状态迁移在同一笔事务里：要么都成，要么都回滚
  const res = ctx.db.raw
    .prepare("UPDATE bus_rides SET status = 'paid', payment_mode = ?, paid_amount = ?, paid_at = ? WHERE ride_id = ? AND status = 'reserved'")
    .run(cmd.paymentMode, paidAmount, ctx.nowMs, ride.ride_id);
  requireOne(res.changes);
  return {
    ride: rideDto({ ...ride, status: 'paid', payment_mode: cmd.paymentMode, paid_amount: paidAmount, paid_at: ctx.nowMs }),
    paymentMode: cmd.paymentMode,
    fare: paidAmount,
    changeAmount,
    changeBag: change,
    cardRides,
  };
}

function boardRide(ctx: BusCommandContext, cmd: BusCommandOf<'board_bus_ride'>): Record<string, unknown> {
  const ride = requireOwnRide(ctx, cmd.rideId);
  if (ride.status !== 'paid') {
    const aboard = ride.status === 'aboard';
    const why = ride.status === 'reserved' ? '还没付款，不能上车哦' : aboard ? '已经在车上啦' : '这笔乘车已经结束了';
    const whyEn = ride.status === 'reserved' ? 'Pay for the trip before getting on.' : aboard ? 'You are already on the bus.' : 'This trip has already ended.';
    throw reject(409, 'RIDE_NOT_PAID', whyEn, why, { status: ride.status });
  }
  const res = ctx.db.raw.prepare("UPDATE bus_rides SET status = 'aboard', aboard_at = ? WHERE ride_id = ? AND status = 'paid'").run(ctx.nowMs, ride.ride_id);
  requireOne(res.changes);
  return { ride: rideDto({ ...ride, status: 'aboard', aboard_at: ctx.nowMs }) };
}

function finishRide(ctx: BusCommandContext, cmd: BusCommandOf<'finish_bus_ride'>): Record<string, unknown> {
  const ride = requireOwnRide(ctx, cmd.rideId);
  if (ride.status !== 'aboard') {
    const notAboard = ride.status === 'paid';
    throw reject(409, 'RIDE_NOT_ABOARD', notAboard ? 'You are not on the bus yet.' : 'This trip has already ended.', notAboard ? '还没上车，不能下车哦' : '这笔乘车已经结束了', {
      status: ride.status,
    });
  }
  const stopId = text(cmd.stopId, '下车站');
  // 到站下车：目的站、坐过站之后的任意一站都可以（48 §11.3），但必须是上车站之后行驶顺序里的站
  if (!busStopsAfter(ride.route_id, ride.from_stop).includes(stopId as BusStopId)) {
    throw badRequest('这一站不是这条线路上车之后的停靠站');
  }
  const res = ctx.db.raw.prepare("UPDATE bus_rides SET status = 'alighted', ended_at = ? WHERE ride_id = ? AND status = 'aboard'").run(ctx.nowMs, ride.ride_id);
  requireOne(res.changes);
  return { ride: rideDto({ ...ride, status: 'alighted', ended_at: ctx.nowMs }) };
}

function cancelRide(ctx: BusCommandContext, cmd: BusCommandOf<'cancel_bus_ride'>): Record<string, unknown> {
  const ride = requireOwnRide(ctx, cmd.rideId);
  let refunded = false;
  let refundMode: string | null = null;
  let refundAmount = 0;
  let refundBag = emptyCashBag();
  let cardRides: number | null = null;

  if (ride.status === 'paid') {
    // 只有还没上车的已付乘车能退，而且只退一次、原路退回
    const eventId = `bus_refund:${ride.ride_id}`;
    if (ride.refunded === 1 || eventClaimed(ctx, eventId)) {
      throw reject(409, 'ALREADY_REFUNDED', 'This trip has already been refunded.', '这趟车的钱已经退过了');
    }
    if (ride.payment_mode === 'cash') {
      const credit = creditWithCapacity(ctx.wallet, ride.paid_amount, ctx.walletTier, ctx.receiptCount);
      if (credit.uncreditedAmount > 0) {
        // 退款必须全额：装不下就整笔拒绝（乘车保持已付），腾出空位再退，绝不只退一部分
        throw new AppError('WALLET_CAPACITY_EXCEEDED', 400, credit.guidance?.guidanceZh ?? '随身钱包装不下退款，先整理一下钱包再退吧', {
          reason: credit.guidance?.reason ?? 'WALLET_FULL',
          guidanceEn: credit.guidance?.guidanceEn,
        });
      }
      ctx.wallet = credit.nextWallet;
      refundAmount = credit.creditedAmount;
      refundBag = credit.creditedBag;
    } else if (ride.payment_mode === 'card') {
      const card = readCardRow(ctx.db, ctx.userId, ctx.characterId);
      if (!card) throw reject(409, 'NO_CARD', 'This bus card cannot be found, so the ride cannot be refunded yet.', '找不到这张公交卡，暂时退不了');
      cardRides = card.rides + 1;
      ctx.db.raw.prepare('UPDATE bus_cards SET rides = ?, updated_at = ? WHERE user_id = ? AND character_id = ?').run(cardRides, ctx.nowIso, ctx.userId, ctx.characterId);
      refundAmount = 1;
    } else {
      throw reject(409, 'PAYMENT_MISSING', 'The payment record for this trip is missing. Please try again later.', '这笔乘车的付款记录异常，请稍后再试');
    }
    if (!claimEvent(ctx, eventId, refundAmount)) {
      throw reject(409, 'ALREADY_REFUNDED', 'This trip has already been refunded.', '这趟车的钱已经退过了');
    }
    refunded = true;
    refundMode = ride.payment_mode;
  } else if (ride.status !== 'reserved') {
    const aboard = ride.status === 'aboard';
    throw reject(409, 'RIDE_NOT_CANCELLABLE', aboard ? 'You are on the bus. Get off at a stop; the fare cannot be refunded.' : 'This trip has already ended.', aboard ? '已经在车上，到站下车就好，车费不能退' : '这笔乘车已经结束了', {
      status: ride.status,
    });
  }

  const res = ctx.db.raw
    .prepare("UPDATE bus_rides SET status = 'cancelled', refunded = ?, ended_at = ? WHERE ride_id = ? AND status IN ('reserved', 'paid')")
    .run(refunded ? 1 : 0, ctx.nowMs, ride.ride_id);
  requireOne(res.changes);
  return {
    ride: rideDto({ ...ride, status: 'cancelled', refunded: refunded ? 1 : 0, ended_at: ctx.nowMs }),
    refunded,
    refundMode,
    refundAmount: refundMode === 'cash' ? refundAmount : 0,
    refundBag,
    cardRides,
  };
}

// ───────────────────── 工作：售票 C01–C05（每班最多 3 单）、司机 D01 / D02 ─────────────────────

/**
 * 公交工作任务的单店准入规则（59 号 §5.1 / §7.1，交给 serviceLifecycle.canAcceptNewVenueTask 裁决）：
 * - 司机与售票员互斥：手上已有另一工种的任务 → TASK_ACTIVE（同一岗位的重复接单在调用处已按幂等返回处理）；
 * - 售票每班最多 BUS_CLERK_TASKS_PER_SHIFT 单（放回去的也算）→ SHIFT_FULL。
 * 营业时间（含打烊宽限）与司机 21:45 班次截止由公共层先查，这里不重复。
 */
export function busWorkTaskRule(lookups: {
  readonly job: BusCommandOf<'issue_bus_work_task'>['job'];
  /** 此刻售票班的班次键（司机任务也算这个班，只是不受每班上限约束） */
  readonly shiftKey: string;
  /** 这个角色在本班已接过（含放回 / 过期）的售票任务数：只在售票岗位查 */
  readonly clerkTasksTakenThisShift: () => number;
}): (ctx: VenueTaskAdmissionContext) => CanAcceptNewVenueTaskResult | null {
  return (ctx) => {
    if (ctx.activeTaskCount > 0) return { allowed: false, reason: 'TASK_ACTIVE' };
    if (lookups.job === 'clerk' && lookups.clerkTasksTakenThisShift() >= BUS_CLERK_TASKS_PER_SHIFT) {
      return { allowed: false, reason: 'SHIFT_FULL' };
    }
    return null;
  };
}

/** 把公共准入的拒绝原因翻译成公交自己的业务拒绝（稳定的 reason + 中英文引导），客户端按 code / 文案提示 */
export function driverShiftClosed(lastMinute: number): AppError {
  const cutoff = formatMinuteOfDay(lastMinute);
  return reject(
    409, 'LAST_DRIVER_TASK_PASSED',
    'Driving sign-up is closed for today.',
    '今天的司机班次已经截止了（' + cutoff + '），明天再来吧',
    { lastMinute },
  );
}

function workAdmissionRejection(
  reason: string | undefined,
  info: { readonly open: TaskRow | undefined; readonly shiftKey: string; readonly timing: WorldClockSnapshot },
): AppError {
  switch (reason) {
    case 'shift_cutoff':
      return driverShiftClosed(info.timing.settings.driver.cutoff);
    case 'venue_closed': {
      const hours = info.timing.settings.hours.bus_company;
      return new AppError(
        'SHOP_CLOSED',
        409,
        `公交公司已打烊（营业时间 ${formatMinuteOfDay(hours.openMinute)}–${formatMinuteOfDay(hours.closeMinute)}），开门后再来办理吧`,
        { shopId: 'bus_company', reason: 'venue_closed' },
      );
    }
    case 'TASK_ACTIVE': {
      // 手上是另一工种（或司机换了一条线路）的任务：先把手上这张办完。同一岗位的重复接单已按幂等返回处理，走不到这里
      const held = info.open;
      if (!held) return reject(409, 'STATE_CHANGED', 'It just changed. Please check again.', '状态刚刚变了，请重新查看');
      const clerk = held.job === 'clerk';
      return reject(409, 'TASK_ACTIVE', clerk ? 'Finish the ticket task in your hands first.' : 'Finish the driving task in your hands first.', clerk ? '手上还有一单售票任务没交回，先完成它' : '手上还有一个司机任务没跑完，先完成它', {
        taskId: held.task_id,
        job: held.job,
      });
    }
    case 'SHIFT_FULL':
      return reject(409, 'SHIFT_FULL', `You have taken all ${BUS_CLERK_TASKS_PER_SHIFT} ticket tasks for this shift. Come back next shift.`, `这一班的 ${BUS_CLERK_TASKS_PER_SHIFT} 单售票任务都接完啦，下一班再来`, {
        perShift: BUS_CLERK_TASKS_PER_SHIFT,
        shiftKey: info.shiftKey,
      });
    default:
      return reject(409, 'TASK_NOT_ACCEPTED', 'A new task cannot be taken right now. Please come back during opening hours.', '现在不能接新的工作任务，请在营业时间内再来', {
        reason: reason ?? 'unknown',
      });
  }
}

function issueWork(ctx: BusCommandContext, cmd: BusCommandOf<'issue_bus_work_task'>): Record<string, unknown> {
  if (cmd.job !== 'clerk' && cmd.job !== 'driver') throw badRequest('未知的公交工种');
  // 先验参数，再看手上的任务：不合法的请求不能因为「已经有一张」而被当成成功
  let route: ReturnType<typeof busRouteById> = null;
  let busId: string | null = null;
  if (cmd.job === 'driver') {
    route = busRouteById(cmd.routeId);
    if (!route) throw badRequest('司机任务要指定跑哪条线路');
    if (cmd.busId !== undefined && cmd.busId !== null) {
      const vehicleRoute = busRouteOfVehicle(cmd.busId);
      if (!vehicleRoute || vehicleRoute.id !== route.id) throw badRequest('这辆车不跑这条线路');
      busId = cmd.busId;
    }
  }
  // 过期没交回的任务先作废，否则会一直占着「手上只能有一张」
  ctx.db.raw
    .prepare("UPDATE bus_work_tasks SET status = 'expired' WHERE user_id = ? AND character_id = ? AND status = 'issued' AND expires_at <= ?")
    .run(ctx.userId, ctx.characterId, ctx.nowMs);
  const open = openTaskRow(ctx.db, ctx.userId, ctx.characterId);
  // 同一岗位（司机还要同一条线路）重复接单：原样返回手上的那张，不新开（丢包重试、重复点击都安全）
  if (open) {
    const same = open.job === cmd.job && (cmd.job === 'clerk' || open.route_id === route!.id);
    if (same) return { task: taskDto(open), reused: true };
  }

  const local = localDateTime(ctx.timing.worldTimeMs);
  const shiftKey = busClerkShiftKey(local.dateKey, local.minuteOfDay);
  const clerkTasksTakenThisShift = (): number =>
    (
      ctx.db.raw
        .prepare("SELECT COUNT(*) AS n FROM bus_work_tasks WHERE user_id = ? AND character_id = ? AND job = 'clerk' AND shift_key = ?")
        .get(ctx.userId, ctx.characterId, shiftKey) as { n: number }
    ).n;
  // 59 号公共准入：营业时间（凭真实来访记录认打烊宽限）→ 司机 21:45 班次截止 → 单店规则（互斥、每班上限）
  const admission = canAcceptNewVenueTask('bus_company', ctx.nowMs, {
    roleId: cmd.job,
    activeTaskCount: open ? 1 : 0,
    worldNowMs: ctx.timing.worldTimeMs,
    shopHours: ctx.timing.settings.hours,
    withinCloseGrace: ctx.withinCloseGrace,
    driverCutoff: ctx.timing.settings.driver.cutoff,
    venueRule: busWorkTaskRule({ job: cmd.job, shiftKey, clerkTasksTakenThisShift }),
  });
  if (!admission.allowed) throw workAdmissionRejection(admission.reason, { open, shiftKey, timing: ctx.timing });

  let taskKey: string;
  let wage: number;
  let routeId: string | null = null;
  let ttlMs: number;

  if (cmd.job === 'clerk') {
    // 任务由服务端按 C01→C05 轮流派：每位角色一个循环序号，跨班继续
    const seqRow = ctx.db.raw
      .prepare('SELECT clerk_seq FROM bus_work_progress WHERE user_id = ? AND character_id = ?')
      .get(ctx.userId, ctx.characterId) as { clerk_seq: number } | undefined;
    const seq = seqRow ? Math.max(0, Math.floor(seqRow.clerk_seq)) : 0;
    const def = BUS_CLERK_TASKS[seq % BUS_CLERK_TASKS.length];
    ctx.db.raw
      .prepare(
        `INSERT INTO bus_work_progress (user_id, character_id, clerk_seq, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, character_id) DO UPDATE SET clerk_seq = excluded.clerk_seq, updated_at = excluded.updated_at`,
      )
      .run(ctx.userId, ctx.characterId, (seq + 1) % BUS_CLERK_TASKS.length, ctx.nowIso);
    taskKey = def.id;
    wage = def.wage;
    ttlMs = BUS_CLERK_TASK_TTL_MS;
  } else {
    const def = BUS_DRIVER_TASKS.find((t) => t.routeId === route!.id);
    if (!def) throw badRequest('这条线路还没有司机任务');
    taskKey = def.id;
    wage = def.wage;
    routeId = route!.id;
    ttlMs = BUS_DRIVER_TASK_TTL_MS;
  }

  const taskId = `bwt_${shortId()}`;
  const expiresAt = ctx.nowMs + ttlMs;
  ctx.db.raw
    .prepare(
      `INSERT INTO bus_work_tasks
       (task_id, user_id, character_id, job, task_key, route_id, bus_id, wage, status, shift_key, issued_at, expires_at, completed_at, result_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?, ?, NULL, NULL)`,
    )
    .run(taskId, ctx.userId, ctx.characterId, cmd.job, taskKey, routeId, busId, wage, shiftKey, ctx.nowMs, expiresAt);
  const row: TaskRow = {
    task_id: taskId,
    job: cmd.job,
    task_key: taskKey,
    route_id: routeId,
    bus_id: busId,
    wage,
    status: 'issued',
    shift_key: shiftKey,
    issued_at: ctx.nowMs,
    expires_at: expiresAt,
    completed_at: null,
  };
  return { task: taskDto(row), reused: false };
}

function changeAmountOf(value: unknown): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) throw badRequest('找零金额不正确');
    return value;
  }
  // 找零也可以按面额给；空袋子算找了 0
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('缺少找零金额');
  return sumCash(cloneCashBag(value as Partial<Record<DenomId, number>>));
}

function completeWork(ctx: BusCommandContext, cmd: BusCommandOf<'complete_bus_work_task'>): Record<string, unknown> {
  const taskId = id(cmd.taskId, '工作任务编号');
  const task = ownTaskRow(ctx.db, ctx.userId, ctx.characterId, taskId);
  if (!task) throw notFound('找不到对应的公交工作任务');
  if (task.status !== 'issued') {
    throw reject(409, 'TASK_NOT_OPEN', task.status === 'completed' ? 'This job has already been paid.' : 'This task expired. There is no pay.', task.status === 'completed' ? '这份工作已经结算过啦' : '这单已经过期了，没有工资', {
      status: task.status,
    });
  }
  if (task.job !== cmd.job) throw reject(400, 'JOB_MISMATCH', 'This task belongs to another job.', '工种与任务不一致');
  if (isTaskExpiredByWallClock(task.expires_at, ctx.nowMs)) {
    throw reject(409, 'TASK_EXPIRED', 'This task expired. There is no pay.', '这单已经过期了，没有工资');
  }

  let result: string | null = null;
  if (task.job === 'clerk') {
    const def = BUS_CLERK_TASKS.find((t) => t.id === task.task_key);
    if (!def) throw notFound('找不到这张售票任务的订单');
    // 玩家只报告「找了多少零、递了什么」；不对就不发工资、任务留着重试，不扣玩家任何东西
    const change = changeAmountOf(cmd.changeGiven);
    const productOk = cmd.productIdGiven === def.productId;
    if (!productOk || change !== def.change) {
      throw reject(400, !productOk ? 'WRONG_PRODUCT' : 'WRONG_CHANGE', !productOk ? 'That is not what the customer ordered. Check the order again.' : 'The change is not right. Count the coins again.', !productOk ? '递给顾客的东西不对，再看看订单哦' : '找零不对，再数一数哦', {
        wage: 0,
      });
    }
  } else {
    const routeId = task.route_id;
    const minLoopMs = routeId ? (BUS_DRIVER_MIN_LOOP_MS[routeId as BusRouteId] ?? 0) : 0;
    const elapsedMs = ctx.nowMs - task.issued_at;
    if (minLoopMs <= 0) throw reject(409, 'ROUTE_MISSING', 'This driving task has no route, so it cannot be checked.', '这个司机任务没有线路，无法校验');
    if (elapsedMs < minLoopMs) {
      throw reject(400, 'TOO_SHORT', 'That loop was too fast. Stop at every stop on the route.', '这一圈跑得太快了，还没有完整停靠完每一站', {
        elapsedMs,
        minLoopMs,
      });
    }
    const stops = Array.isArray(cmd.stopsServed) ? cmd.stopsServed.map((stop) => text(stop, '停靠站')) : null;
    if (!stops || !isBusDriverLoopValid(routeId, stops)) {
      throw reject(400, 'STOPS_INVALID', 'The stops do not match the route. Stop at every stop in order, without skipping.', '停靠的站点和线路顺序对不上：要按顺序停靠每一站，不能漏站、重复或换顺序');
    }
    if (cmd.busId !== undefined && cmd.busId !== null) {
      const vehicleRoute = busRouteOfVehicle(cmd.busId);
      if (!vehicleRoute || vehicleRoute.id !== routeId) throw badRequest('这辆车不跑这条线路');
    }
    result = JSON.stringify({ stopsServed: stops, busId: cmd.busId ?? task.bus_id, elapsedMs });
  }

  // 工资走与超市工单相同的入账路径：防重事件 + 容量感知入包
  const wage = Math.min(ctx.workRewardCap, Math.max(0, Math.floor(task.wage)));
  const eventId = `bus_work:${task.task_id}`;
  if (eventClaimed(ctx, eventId)) throw reject(409, 'ALREADY_PAID', 'This job has already been paid.', '这份工作工资已经发过啦');
  const credit = creditWithCapacity(ctx.wallet, wage, ctx.walletTier, ctx.receiptCount);
  if (credit.creditedAmount === 0) {
    throw new AppError('WALLET_CAPACITY_EXCEEDED', 400, credit.guidance?.guidanceZh ?? '随身钱包装满啦，先整理钱包再来领工资吧！', {
      reason: credit.guidance?.reason ?? 'WALLET_FULL',
      guidanceEn: credit.guidance?.guidanceEn,
    });
  }
  if (!claimEvent(ctx, eventId, credit.creditedAmount)) {
    throw reject(409, 'ALREADY_PAID', 'This job has already been paid.', '这份工作工资已经发过啦');
  }
  ctx.wallet = credit.nextWallet;
  const res = ctx.db.raw
    .prepare("UPDATE bus_work_tasks SET status = 'completed', completed_at = ?, result_json = ? WHERE task_id = ? AND status = 'issued'")
    .run(ctx.nowMs, result, task.task_id);
  requireOne(res.changes);
  return {
    taskId: task.task_id,
    job: task.job,
    taskKey: task.task_key,
    routeId: task.route_id,
    wage,
    creditedAmount: credit.creditedAmount,
    uncreditedAmount: credit.uncreditedAmount,
    creditedBag: credit.creditedBag,
    guidanceEn: credit.guidance?.guidanceEn,
    guidanceZh: credit.guidance?.guidanceZh,
  };
}

/**
 * 把手上没办完的任务放回去（售票员下班、离开公司；司机交回）：任务作废、不发工资，「手上只能有一张」的名额立刻让出来。
 * 重复放回原样成功（丢包后换 commandId 重试也安全）；已经结算的不动（不能把发过工资的任务改成作废）。
 * 这一张仍然算进本班的接单数：放回去不能用来换一张别的订单。
 */
function releaseWork(ctx: BusCommandContext, cmd: BusCommandOf<'release_bus_work_task'>): Record<string, unknown> {
  const taskId = id(cmd.taskId, '工作任务编号');
  const task = ownTaskRow(ctx.db, ctx.userId, ctx.characterId, taskId);
  if (!task) throw notFound('找不到对应的公交工作任务');
  if (task.status === 'expired') return { taskId: task.task_id, job: task.job, status: 'expired', reused: true };
  if (task.status !== 'issued') {
    throw reject(409, 'TASK_NOT_OPEN', 'This job has already been paid.', '这份工作已经结算过啦', { status: task.status });
  }
  const res = ctx.db.raw
    .prepare("UPDATE bus_work_tasks SET status = 'expired', expires_at = ? WHERE task_id = ? AND status = 'issued'")
    .run(ctx.nowMs, task.task_id);
  requireOne(res.changes);
  return { taskId: task.task_id, job: task.job, status: 'expired', reused: false };
}

// ───────────────────── 入口 ─────────────────────

/** 执行一条公交命令，返回写进 economy_operations.result_json 的 detail（全部是整数或字符串） */
export function executeBusCommand(ctx: BusCommandContext, command: BusCommandPayload): Record<string, unknown> {
  switch (command.kind) {
    case 'purchase_bus_pass':
      return purchasePass(ctx, command);
    case 'reserve_bus_ride':
      return reserveRide(ctx, command);
    case 'pay_bus_ride':
      return payRide(ctx, command);
    case 'board_bus_ride':
      return boardRide(ctx, command);
    case 'finish_bus_ride':
      return finishRide(ctx, command);
    case 'cancel_bus_ride':
      return cancelRide(ctx, command);
    case 'issue_bus_work_task':
      return issueWork(ctx, command);
    case 'complete_bus_work_task':
      return completeWork(ctx, command);
    case 'release_bus_work_task':
      return releaseWork(ctx, command);
  }
}
