/**
 * 48 号：公交票卡 / 乘车 / 工作的客户端网关。
 *
 * 只做两件事，都是薄封装，权威全部在服务端（game-server/src/bus_company/bus.ts）：
 * - 写：把一条公交命令交给 economyGateway.submit。断网、弱网、被拒绝都原样返回失败对象，本地不垫付、不退款、
 *   不发工资、不扣次数；重试沿用同一个 commandId，服务端按它重放原结果，不会重复扣钱或重复到账。
 * - 读：向服务端取一次权威投影，读出票卡 / 进行中的乘车 / 手上的任务。离线时如实返回 offline，不猜状态。
 *
 * 丢包后重试（economyGateway 返回 code = NETWORK_TIMEOUT）必须带上次的 commandId 和完全相同的命令内容，
 * 这样要么拿回原结果，要么服务端确认没执行过；换一个新的 commandId 重发可能被当作第二笔（例如第二次充值）。
 */
import type { Game } from '../game';
import type {
  BusCardDto,
  BusCommandDetailMap,
  BusCommandKind,
  BusCommandPayload,
  BusPaymentModeDto,
  BusProductIdDto,
  BusRouteIdDto,
  BusRideDto,
  BusWorkTaskDto,
  CashBagDto,
  EconomyProjectionDto,
} from '../../../shared/protocol';
import { economyGateway, isEconomyOnline, type EconomyGatewayResult } from './economyGateway';

/** 服务端没有执行：offline = 现在没网；其余 code 见 shared/protocol.ts 的 ApiErrorCode（COMMAND_REJECTED 的原因在服务端日志里） */
export type BusGatewayFailure = Extract<EconomyGatewayResult, { ok: false }>;

export interface BusCommandOk<K extends BusCommandKind> {
  readonly ok: true;
  readonly commandId: string;
  /** true = 这次是重放之前那笔的结果（没有再次扣钱 / 扣次数 / 发工资） */
  readonly replayed: boolean;
  readonly projection: EconomyProjectionDto;
  readonly detail: BusCommandDetailMap[K];
}

export type BusCommandResult<K extends BusCommandKind> = BusCommandOk<K> | BusGatewayFailure;

export interface BusSubmitOptions {
  /** 丢包后重试必须沿用上次的 commandId；省略则每笔生成一个新的 */
  readonly commandId?: string;
}

export type BusReadResult<T> = { readonly ok: true; readonly value: T } | BusGatewayFailure;

export const BUS_OFFLINE_EN = 'Offline: Bus cards, rides and wages need internet.';
export const BUS_OFFLINE_ZH = '离线中，买公交卡、乘车和领工资需要联网哦';
export const BUS_UNREAD_EN = 'Could not check your bus card right now. Please try again.';
export const BUS_UNREAD_ZH = '暂时查不到公交信息，请稍后再试';

async function run<K extends BusCommandKind>(
  game: Game,
  command: Extract<BusCommandPayload, { kind: K }>,
  opts?: BusSubmitOptions,
): Promise<BusCommandResult<K>> {
  // 公交命令不带业务编号：乘车 / 任务的「已开始」由服务端在命令里记下（48 号）
  const res = await economyGateway.submit(game, command, { commandId: opts?.commandId, operationId: null });
  if (!res.ok) return res;
  // detail 的形状由协议约定（BusCommandDetailMap），这里只是收窄到这条命令的类型
  return {
    ok: true,
    commandId: res.commandId,
    replayed: res.replayed,
    projection: res.projection,
    detail: res.detail as BusCommandDetailMap[K],
  };
}

// ───────────────────── 票卡 ─────────────────────

/** 买次数卡 / 充值。价格、次数、立省都由服务端按套餐决定；第一次买生成卡片，之后只是充次数 */
export async function purchaseBusPass(
  game: Game,
  productId: Exclude<BusProductIdDto, 'bus_cash_single'>,
  opts?: BusSubmitOptions & { readonly paid?: Partial<CashBagDto> },
): Promise<BusCommandResult<'purchase_bus_pass'>> {
  const command: Extract<BusCommandPayload, { kind: 'purchase_bus_pass' }> = { kind: 'purchase_bus_pass', productId };
  if (opts?.paid) command.paid = opts.paid;
  return run(game, command, opts);
}

// ───────────────────── 乘车 ─────────────────────

/** 预约一个座位（30 秒内要付款，否则释放）。 rideId 可先定好，丢包后换 commandId 重试仍是同一笔 */
export async function reserveBusRide(
  game: Game,
  leg: { readonly rideId?: string; readonly busId: string; readonly routeId: BusRouteIdDto; readonly fromStop: string; readonly toStop: string },
  opts?: BusSubmitOptions,
): Promise<BusCommandResult<'reserve_bus_ride'>> {
  const command: Extract<BusCommandPayload, { kind: 'reserve_bus_ride' }> = {
    kind: 'reserve_bus_ride',
    busId: leg.busId,
    routeId: leg.routeId,
    fromStop: leg.fromStop,
    toStop: leg.toStop,
  };
  if (leg.rideId) command.rideId = leg.rideId;
  return run(game, command, opts);
}

/** 付款：现金 3 币（可指定递过去的面额，服务端找零）或刷卡扣 1 次。付款和「已付」状态在同一笔事务里 */
export async function payBusRide(
  game: Game,
  rideId: string,
  mode: BusPaymentModeDto,
  opts?: BusSubmitOptions & { readonly paid?: Partial<CashBagDto> },
): Promise<BusCommandResult<'pay_bus_ride'>> {
  const command: Extract<BusCommandPayload, { kind: 'pay_bus_ride' }> = { kind: 'pay_bus_ride', rideId, paymentMode: mode };
  if (opts?.paid) command.paid = opts.paid;
  return run(game, command, opts);
}

/** 上车：乘车必须是「已付」 */
export async function boardBusRide(game: Game, rideId: string, opts?: BusSubmitOptions): Promise<BusCommandResult<'board_bus_ride'>> {
  return run(game, { kind: 'board_bus_ride', rideId }, opts);
}

/** 到站下车：stopId 必须是这条线路上车站之后的停靠站（坐过站也可以在之后的任意一站下） */
export async function finishBusRide(
  game: Game,
  rideId: string,
  stopId: string,
  opts?: BusSubmitOptions,
): Promise<BusCommandResult<'finish_bus_ride'>> {
  return run(game, { kind: 'finish_bus_ride', rideId, stopId }, opts);
}

/** 取消：还没上车的已付乘车原路退一次（现金回钱包、刷卡退 1 次）；上车之后不能取消 */
export async function cancelBusRide(game: Game, rideId: string, opts?: BusSubmitOptions): Promise<BusCommandResult<'cancel_bus_ride'>> {
  return run(game, { kind: 'cancel_bus_ride', rideId }, opts);
}

// ───────────────────── 工作 ─────────────────────

/** 接一单售票任务（服务端按 C01–C05 派单，每班最多 3 单；手上已有没交回的则原样返回它） */
export async function issueBusClerkTask(game: Game, opts?: BusSubmitOptions): Promise<BusCommandResult<'issue_bus_work_task'>> {
  return run(game, { kind: 'issue_bus_work_task', job: 'clerk' }, opts);
}

/**
 * 交回售票任务：报告递给顾客的找零和递过去的东西。不对就不发工资（返回 COMMAND_REJECTED），任务留着重试。
 * 顾客的钱不经过玩家的钱包。
 */
export async function completeBusClerkTask(
  game: Game,
  taskId: string,
  changeGiven: number | Partial<CashBagDto>,
  productIdGiven: string,
  opts?: BusSubmitOptions,
): Promise<BusCommandResult<'complete_bus_work_task'>> {
  return run(game, { kind: 'complete_bus_work_task', job: 'clerk', taskId, changeGiven, productIdGiven }, opts);
}

/** 接一个司机任务：跑完整一圈（bus_1 工资 8，bus_2 工资 12）；21:45 之后不再新接 */
export async function issueBusDriverTask(
  game: Game,
  routeId: BusRouteIdDto,
  opts?: BusSubmitOptions & { readonly busId?: string },
): Promise<BusCommandResult<'issue_bus_work_task'>> {
  const command: Extract<BusCommandPayload, { kind: 'issue_bus_work_task' }> = { kind: 'issue_bus_work_task', job: 'driver', routeId };
  if (opts?.busId) command.busId = opts.busId;
  return run(game, command, opts);
}

/** 交回司机任务：按这一圈的停靠顺序报告站点。用时过短、漏站、重复、乱序都不发工资，任务留着重跑 */
export async function completeBusDriverTask(
  game: Game,
  taskId: string,
  stopsServed: readonly string[],
  opts?: BusSubmitOptions & { readonly busId?: string },
): Promise<BusCommandResult<'complete_bus_work_task'>> {
  const command: Extract<BusCommandPayload, { kind: 'complete_bus_work_task' }> = {
    kind: 'complete_bus_work_task',
    job: 'driver',
    taskId,
    stopsServed: [...stopsServed],
  };
  if (opts?.busId) command.busId = opts.busId;
  return run(game, command, opts);
}

/**
 * 把手上没办完的任务放回去（售票员下班、离开公司）：任务作废、不发工资，名额让出来。
 * 重复放回原样成功；断网 / 被拒时任务留在服务端（到期自动作废），本地照常下班。
 */
export async function releaseBusWorkTask(game: Game, taskId: string, opts?: BusSubmitOptions): Promise<BusCommandResult<'release_bus_work_task'>> {
  return run(game, { kind: 'release_bus_work_task', taskId }, opts);
}

// ───────────────────── 读（只读，不写任何本地状态） ─────────────────────

// 读没有对应的命令：失败对象沿用提交失败的形状，commandId 为空串（可以直接交给 renderEconomyRetryBar）
// 必须走只读的 readProjection：refreshProjection 会把本地当前版本记成「已上传」，进小镇时刚写的「到访」就再也不会传
async function readProjection(game: Game): Promise<{ readonly ok: true; readonly projection: EconomyProjectionDto } | BusGatewayFailure> {
  if (!isEconomyOnline(game)) {
    return { ok: false, commandId: '', retryable: true, offline: true, code: 'OFFLINE', messageEn: BUS_OFFLINE_EN, messageZh: BUS_OFFLINE_ZH };
  }
  const projection = await economyGateway.readProjection(game);
  if (!projection) {
    return { ok: false, commandId: '', retryable: true, offline: false, code: 'UNAVAILABLE', messageEn: BUS_UNREAD_EN, messageZh: BUS_UNREAD_ZH };
  }
  return { ok: true, projection };
}

/** 现在钱包里的公交卡（次数、卡号）；从没买过为 null */
export async function readBusCard(game: Game): Promise<BusReadResult<BusCardDto | null>> {
  const read = await readProjection(game);
  return read.ok ? { ok: true, value: read.projection.busCard ?? null } : read;
}

/** 进行中的乘车（预约 / 已付 / 在车上）；没有为 null。丢包后用它确认刚才那笔到底成没成 */
export async function readActiveBusRide(game: Game): Promise<BusReadResult<BusRideDto | null>> {
  const read = await readProjection(game);
  return read.ok ? { ok: true, value: read.projection.busRide ?? null } : read;
}

/** 手上还没交回的公交工作任务（含售票订单：顾客递来多少、应收多少）；没有为 null */
export async function readBusWork(game: Game): Promise<BusReadResult<BusWorkTaskDto | null>> {
  const read = await readProjection(game);
  return read.ok ? { ok: true, value: read.projection.busWork ?? null } : read;
}
