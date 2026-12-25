/**
 * 59 号 M5（§7.1 B-BUS-CUST / B-BUS-CLERK / B-BUS-DRIVER、§7.2 FM-BUS、§4.2 physical_fifo、§5.1 工作流、
 * 补充 1 进店恢复、补充 3 双时钟、F04 访客 adapter、F08 公交工单进公共生命周期）：
 * 星光公交公司的生产场所适配器（ServiceRegistry 里 bus_company 那一家）与售票员的打工会话。
 *
 * 结算适配器就是场景原来发的那三条权威命令，payload 一个字段都没变：
 * - issue_bus_work_task（接单）：job = clerk；服务端按 C01→C05 轮流派单、每班最多 3 单、司机 / 售票互斥；
 * - complete_bus_work_task（交回）：报告找零与递给顾客的东西；服务端核对订单，工资只认回执的实发金额；
 * - release_bus_work_task（放回）：服务端本来就有这条命令（售票员下班 / 离开公司时把没办的单放回去，
 *   任务作废、不发工资，名额让出来，但这一张仍算进本班的接单数）——所以适配器的 cancel 是真实的服务端取消，
 *   不是超市那种「只出本地回执」。
 *
 * 登记范围（有意只登记大厅里办理的业务，理由写在这里）：
 * - 登记 purchase_bus_pass（顾客买卡 / 充值的业务描述，今天仍由收银弹窗直接提交，不走运行层工单——
 *   B-BUS-CUST「不将乘车简化成购物」，这里只是把业务登记进目录，行为不变）与 clerk（售票员，本文件的会话驱动它）；
 * - 不登记 driver：司机任务的实际驾驶在小镇（townBusController）完成、工资在那里交回，本场景只签发。
 *   登记了它，宿主进店水合就会把司机工单恢复进本场景的运行层——一个本场景永远结算不了的工单会挂在这里；
 *   不登记时宿主按「未登记业务」跳过司机与乘车（bus_rides）的投影，司机照旧走 projection.busWork 的既有恢复路径（48 号）。
 *
 * 售票员会话（BusClerkSession）的状态机全部吃真实到位事件（59 号 §4.2 physical_fifo：队首到位才接待）：
 *   签发（issueTask，内核排 physical_fifo 票，占 queue_1）→ 访客经 requestParticipant 从入口淡入、
 *   沿 queue_3 → queue_2 → queue_1 真实走进来（六个市民预设轮转、独立实例 ID，保留原虚拟顾客身份）→
 *    placement 落到 queue_1 才叫号（markArrived → called）→ 被叫后从排队位走到柜台前（extendLease）→
 *   真实到柜台才 active → ready（订单就在眼前，找零即结算）→ 交回（settle）后访客从大门走出去。
 * 旧代码里 myScope.after(500, …) 的轮询没有了：500ms 以两种身份保留在可见时钟上——
 *   队列的离场缓冲（场所目录 metadata.departureBufferMs，前一位办结 500ms 后才叫下一位，QueueManager 已有）
 *   与走位安全复查（ARRIVAL_SAFETY_MS：只重读真实到位状态，绝不凭计时器把工单推进到「接待」）。
 * 访客同时最多一位（保留既有单顾客上限）：上一位还没走出大门时，下一位的申请会被 BUSY 挡下，
 * 会话等大厅空了再请（每个 tick 读真实在场状态，不是轮询计时器）。
 *
 * 失败分类（§5.3「网络异常分清明确拒绝和结果未知」；网关的失败结果带 HTTP status，409 / 400 分得开）：
 * - 结果未知 = 网关标 retryable / offline：不清句柄、不本地发薪；签发未知时同一张（同 commandId）下次重试，
 *   服务端按 commandId 幂等重放（同一位角色手上已有没交回的售票任务时，issue 原样返回它）；交回未知时工单留在 ready；
 * - 服务端明确说这张工单不能再办（COMMAND_REJECTED 且不是 400：已结算 / 已过期；NOT_FOUND：凭据不存在；
 *   CHARACTER_KICKED：被接管）：本地按逆序放掉，不重试；
 * - 400 的 COMMAND_REJECTED（WRONG_PRODUCT / WRONG_CHANGE：业务还在，改正后再试）：工单留在 ready。
 *   收银弹窗提交前先用 clerkChangeOf 本地核对找零与商品，400 在实践中到不了这里。
 *
 * 这里不碰 DOM、场景与 NPC 服务：宿主（ui/scene/serviceRuntime.ts 的 SceneServiceHost）、
 * 访客走位（worldNpcs 的租约）与渲染都以接口注入（BusClerkCustomerPort / BusClerkHost），
 * 单测在 Node 里用真实四域目录、真实 WorldNpcService 与假的经济提交直接驱动。
 */
import type { BusClerkOrderDto, BusRouteIdDto, BusWorkTaskDto, EconomyCommandPayload } from '../../../../../shared/protocol';
import type { ActiveTaskProjection, CancelReceipt, QueueTicket, ServiceSettlementAdapter, SettlementReceipt, VenueDefinition } from '../contracts';
import type {
  ActiveServiceTaskRecord,
  CancelOutcome,
  IssueTaskOptions,
  QueueManager,
  TaskGuardOptions,
} from '../serviceRuntime';
import { VISIBLE_TIMING_PRESETS } from '../serviceClocks';
import { SIX_CITIZEN_PRESET_IDS } from '../../actor/humanLooks';
import type { FacingDir } from '../../types';
import type { NpcActivityId } from '../../scene/actor/npcSchedules';

// ───────────────────── 经济提交（经 economyGateway，这里只认接口） ─────────────────────

/** 售票员会话发出的三条权威命令（与场景原来经 busGateway 发的同一批） */
export type BusWorkCommand =
  | Extract<EconomyCommandPayload, { kind: 'issue_bus_work_task' }>
  | Extract<EconomyCommandPayload, { kind: 'complete_bus_work_task' }>
  | Extract<EconomyCommandPayload, { kind: 'release_bus_work_task' }>;

/** 一条权威命令提交后的结果：成功只带 detail（服务端回执里的 task / creditedAmount）与云端资产版本，失败与网关的失败同形（含 HTTP status） */
export type BusEconomyOutcome =
  | { readonly ok: true; readonly detail?: Record<string, unknown>; readonly serverRevision?: number }
  | {
      readonly ok: false;
      readonly commandId: string;
      readonly retryable: boolean;
      readonly offline: boolean;
      readonly code: string;
      readonly status?: number;
      readonly messageEn: string;
      readonly messageZh: string;
    };

export type BusEconomySubmit = (
  command: BusWorkCommand,
  opts: { readonly commandId: string; readonly operationId?: string | null },
) => Promise<BusEconomyOutcome>;

export type BusEconomyFailure = Extract<BusEconomyOutcome, { ok: false }>;

/**
 * 结果未知：网关对 IN_FLIGHT / OFFLINE / NETWORK_TIMEOUT / UNKNOWN / SAVE_CONFLICT / TEMPORARY_UNAVAILABLE 标 retryable，
 * 断网另带 offline——这就是网关导出的分类，这里不再按 code 自己列一遍。未知结果下服务端可能已经办了：
 * 不清句柄、不重新签发、不本地发薪，同一 commandId 再试由服务端幂等重放。
 */
export function isUnknownBusEconomyResult(failure: BusEconomyFailure): boolean {
  return failure.retryable || failure.offline;
}

/**
 * 服务端明确拒绝里「这笔已经是终态」的那种：COMMAND_REJECTED 且不是 400（409 = 已结算 / 已过期 / 已取消，
 * game-server/src/bus_company/bus.ts 的 completeWork / releaseWork），NOT_FOUND（凭据不存在），CHARACTER_KICKED（角色被接管）。
 * 400 的 COMMAND_REJECTED（WRONG_PRODUCT / WRONG_CHANGE）是「请求内容不对、业务还在」——不在终态里。
 */
export function isTerminalBusWorkRejection(failure: BusEconomyFailure): boolean {
  if (failure.code === 'NOT_FOUND' || failure.code === 'CHARACTER_KICKED') return true;
  return failure.code === 'COMMAND_REJECTED' && failure.status !== 400;
}

/** 适配器向运行层抛的错误：带着网关的失败结果，会话据此分「未知 / 终态 / 其它拒绝」 */
export class BusEconomyCommandError extends Error {
  constructor(readonly failure: BusEconomyFailure) {
    super(`${failure.code}: ${failure.messageZh}`);
    this.name = 'BusEconomyCommandError';
  }
}

const localFailure = (commandId: string, code: string, messageZh: string, messageEn = messageZh): BusEconomyFailure => ({
  ok: false,
  commandId,
  code,
  retryable: false,
  offline: false,
  messageEn,
  messageZh,
});

// ───────────────────── 签发内容与结算适配器 ─────────────────────

export interface BusCompanySettlementAdapter extends ServiceSettlementAdapter {
  /** 服务端确认过的工单号（签发结果未知 / 还没签发为 null） */
  serverTaskIdOf(clientTaskId: string): string | null;
  /** 服务端签发的那张工单（含订单内容：C01–C05、递来的钱、应收） */
  issuedTaskOf(clientTaskId: string): BusWorkTaskDto | null;
  /** 重新进店恢复的工单（内核工单号 = 服务端工单号）：登记交回时要用的服务端任务 */
  bindRestored(task: BusWorkTaskDto): void;
  /** 工单结束（结算 / 取消 / 放弃）后忘掉它 */
  forget(taskId: string): void;
}

export interface BusCompanySettlementAdapterOptions {
  readonly submit: BusEconomySubmit;
  readonly nowMs?: () => number;
}

export function createBusCompanySettlementAdapter(opts: BusCompanySettlementAdapterOptions): BusCompanySettlementAdapter {
  const nowMs = opts.nowMs ?? (() => Date.now());
  /** 内核工单号 → 服务端工单号（bwt_…）；恢复出来的工单内核号就是服务端号 */
  const clientToServer = new Map<string, string>();
  /** 服务端工单号 → 服务端签发的工单内容（订单 / 工资 / 截止时刻） */
  const issued = new Map<string, BusWorkTaskDto>();
  const adapter: BusCompanySettlementAdapter = {
    adapterId: 'bus_company:economy',
    venueId: 'bus_company',
    isAuthoritative: true,
    serverTaskIdOf(clientTaskId) {
      return clientToServer.get(clientTaskId) ?? null;
    },
    issuedTaskOf(clientTaskId) {
      const serverTaskId = clientToServer.get(clientTaskId);
      return serverTaskId ? issued.get(serverTaskId) ?? null : null;
    },
    bindRestored(task) {
      issued.set(task.taskId, task);
      clientToServer.set(task.taskId, task.taskId);
    },
    forget(taskId) {
      const serverTaskId = clientToServer.get(taskId) ?? taskId;
      issued.delete(serverTaskId);
      clientToServer.delete(taskId);
    },
    async issue(input) {
      const job = input.roleId === 'driver' ? 'driver' : 'clerk';
      if (job === 'driver') {
        // 司机任务不经过本适配器（见文件头「登记范围」）：注册表里没登记它，正常路径到不了这里
        throw new BusEconomyCommandError(localFailure(input.command.commandId, 'DRIVER_NOT_HERE', '司机任务请在调度板接。', 'Please take driving tasks at the dispatch board.'));
      }
      const outcome = await opts.submit({ kind: 'issue_bus_work_task', job: 'clerk' }, { commandId: input.command.commandId, operationId: null });
      if (!outcome.ok) throw new BusEconomyCommandError(outcome);
      const task = outcome.detail?.task as BusWorkTaskDto | undefined;
      if (!task || typeof task.taskId !== 'string' || task.job !== 'clerk' || !task.order) {
        throw new BusEconomyCommandError(localFailure(input.command.commandId, 'NO_TASK', '服务器没有返回售票任务，请稍后再试。', 'The server did not return a clerk task.'));
      }
      issued.set(task.taskId, task);
      clientToServer.set(input.taskId, task.taskId);
      // 服务端公交工单签发即 issued（还没有「已到位」的权威状态）：到位由运行层的「进行中」转换把关（59 号 §5.1 arrived 行）
      return { taskId: task.taskId, stage: 'issued' };
    },
    async settle(input) {
      const serverTaskId = clientToServer.get(input.taskId) ?? input.taskId;
      if (!issued.has(serverTaskId)) {
        throw new BusEconomyCommandError(
          localFailure(input.command.commandId, 'NO_BINDING', '这张工单的订单内容没有记录下来，不能交回。', 'This work task has no recorded order.'),
        );
      }
      const changeGiven = input.payload?.changeGiven;
      const productIdGiven = input.payload?.productIdGiven;
      const changeOk = typeof changeGiven === 'number' || (changeGiven !== null && typeof changeGiven === 'object');
      if (!changeOk || typeof productIdGiven !== 'string') {
        throw new BusEconomyCommandError(
          localFailure(input.command.commandId, 'NO_RESULT', '还没有数好找零、选好要递的东西。', 'The change and the item to hand over are not ready.'),
        );
      }
      const outcome = await opts.submit(
        { kind: 'complete_bus_work_task', job: 'clerk', taskId: serverTaskId, changeGiven, productIdGiven },
        { commandId: input.command.commandId, operationId: null },
      );
      if (!outcome.ok) throw new BusEconomyCommandError(outcome);
      const credited = outcome.detail?.creditedAmount;
      adapter.forget(input.taskId);
      return {
        taskId: input.taskId,
        authoritative: true,
        stage: 'settled',
        settledAtMs: nowMs(),
        // 工资只认服务端回执的实发金额（complete_bus_work_task 的 detail.creditedAmount）
        ...(typeof credited === 'number' ? { rewardCoins: credited } : {}),
        ...(typeof outcome.serverRevision === 'number' ? { serverRevision: outcome.serverRevision } : {}),
        commandId: input.command.commandId,
      } satisfies SettlementReceipt;
    },
    async cancel(input) {
      // 服务端本来就有 release_bus_work_task（48 号）：任务作废、不发工资，名额让出来；重复放回原样成功
      const serverTaskId = clientToServer.get(input.taskId) ?? input.taskId;
      const outcome = await opts.submit(
        { kind: 'release_bus_work_task', taskId: serverTaskId },
        { commandId: input.command?.commandId ?? `release_${input.taskId}`, operationId: null },
      );
      if (!outcome.ok) throw new BusEconomyCommandError(outcome);
      adapter.forget(input.taskId);
      return { taskId: input.taskId, stage: input.reason === 'expired' ? 'expired' : 'cancelled', cancelledAtMs: nowMs(), reason: input.reason } satisfies CancelReceipt;
    },
  };
  return adapter;
}



// ───────────────────── 访客（顾客）的参与者申请与走位（59 号 §4.1 / F04） ─────────────────────

/**
 * 访客的实例 ID：与 ui/scene/worldNpcs.ts 的 participantInstanceId('bus_company', taskId) 同一条
 * （core 不 import ui，格式在这里写一份，由 doc59BusScene 单测逐字核对两边一致）。
 */
export function busClerkVisitorId(taskId: string): string {
  return `participant:bus_company:${taskId}`;
}

/** 与 worldNpcs.LeaseStop 同形（core 不 import ui） */
export interface BusClerkLeaseStop {
  readonly mapId: string;
  readonly anchorId: string;
  readonly activity: NpcActivityId;
  readonly dwell?: number;
  readonly facing?: FacingDir;
}

/** 与 worldNpcs.ParticipantRequest 同形（结构兼容；世界锚点 ID 取自 worldAnchors 的 BUS_COMPANY_NPC_ANCHORS） */
export interface BusClerkParticipantRequest {
  readonly venueId: 'bus_company';
  readonly taskId: string;
  readonly kind: 'visitor';
  readonly roleId: 'clerk';
  readonly eligiblePolicyId: string;
  readonly stops: readonly BusClerkLeaseStop[];
  readonly final: 'stay';
  readonly expiresAtMs?: number;
}

/**
 * 访客进店排队走的站点：从大门淡入后沿排队位走到队首（queue_3 → queue_2 各站 0.42 秒，与 48 号原场景同一个节奏；
 * dwell 单位是秒，worldNpcs 租约的约定）。队首（queue_1）是最后一站：到这才算「队首到位」。
 */
export const BUS_CLERK_QUEUE_STOPS: readonly BusClerkLeaseStop[] = [
  { mapId: 'bus_company', anchorId: 'bc_queue_3', activity: 'queue', dwell: 0.42 },
  { mapId: 'bus_company', anchorId: 'bc_queue_2', activity: 'queue', dwell: 0.42 },
  { mapId: 'bus_company', anchorId: 'bc_queue_1', activity: 'queue' },
];

/** 队首被叫号后：从排队位走到柜台前的顾客站位（bc_counter_customer，柜台外） */
export const BUS_CLERK_COUNTER_STOP: BusClerkLeaseStop = { mapId: 'bus_company', anchorId: 'bc_counter_customer', activity: 'serve' };

/** 离场：从当前位置走出大门（bc_exit_out 与入口同一个门内站位，朝外） */
export const BUS_CLERK_EXIT_STOP: BusClerkLeaseStop = { mapId: 'bus_company', anchorId: 'bc_exit_out', activity: 'leave' };

/** 售票工单的访客申请：种类 visitor、岗位 clerk、资格策略 = 场所目录里的 participantPolicyId（bus_company） */
export function busClerkCustomerParticipantRequest(task: { readonly taskId: string; readonly expiresAtMs?: number }, venue: VenueDefinition): BusClerkParticipantRequest {
  return {
    venueId: 'bus_company',
    taskId: task.taskId,
    kind: 'visitor',
    roleId: 'clerk',
    eligiblePolicyId: venue.participantPolicyId,
    stops: BUS_CLERK_QUEUE_STOPS,
    final: 'stay',
    ...(task.expiresAtMs !== undefined ? { expiresAtMs: task.expiresAtMs } : {}),
  };
}

/**
 * 公交公司在 worldNpcs 登记的租约资格（与 worldNpcs.LeaseOwnerDef 同形；场景挂载时 registerLeaseOwner）：
 * - 不借调实名居民（值班售票员是场景级匿名人物、工单顾客是访客）：staff / customer 都是空；
 * - 访客规则：从大门（bc_entry_in）淡入进场，同时在场最多 1 位（保留既有单顾客上限），外观按六个市民预设轮转，
 *   独立实例 ID（participant:bus_company:<工单号>），不写居民存档——保留 48 号原场景的虚拟顾客身份（59 号 §4.1）。
 */
export const BUS_CLERK_LEASE_OWNER = {
  id: 'bus_company',
  labelEn: 'Starlight Bus Company',
  labelZh: '星光公交公司',
  staff: null,
  customer: { kind: 'none' },
  participantPolicyId: 'bus_company',
  visitor: { spawn: { mapId: 'bus_company', anchorId: 'bc_entry_in' }, maxConcurrent: 1, appearances: SIX_CITIZEN_PRESET_IDS },
} as const;

// ───────────────────── 打工任务（售票员手上的那张） ─────────────────────

export interface BusClerkWorkTask {
  /** 内核工单号：签发时是客户端起的稳定编号（bclerk_…）；重新进店恢复的就是服务端工单号（bwt_…） */
  readonly taskId: string;
  /** 服务端确认过的工单号（签发结果未知时为 null） */
  serverTaskId: string | null;
  /** C01–C05 */
  readonly taskKey: string;
  /** 顾客的订单：想买什么、递来多少钱、应收多少（找零由玩家算，这里不存答案——答案核对在服务端） */
  readonly order: BusClerkOrderDto;
  /** 这一单的工资（服务端目录；实发只认回执） */
  readonly wage: number;
  /** 服务端截止时刻（签发 / 恢复时带回） */
  readonly expiresAtMs?: number;
  /** 恢复出来的工单没有订单内容：只能放弃，不能交回（公交投影其实带订单，这里是防御） */
  readonly contentLost: boolean;
}

// ───────────────────── 访客走位端口（场景 / 单测实现；会话只认真实到位状态） ─────────────────────

/**
 * 访客的走位与离场：由场景经 worldNpcs 的租约实现（访客是真实走路的 actor），单测用真实 WorldNpcService 驱动。
 * 会话只在这里读「到位了吗 / 大厅里还有没有人」，绝不凭计时器猜位置。
 */
export interface BusClerkCustomerPort {
  /** 请一位访客进店、沿排队位走到队首（requestParticipant）；大厅还有上一位（BUSY）或走不到返回 false */
  enter(task: BusClerkWorkTask): boolean;
  /** 访客真实走到了队首排队位（placement 落在 queue_1） */
  atQueueSpot(): boolean;
  /** 队首被叫号：从排队位走到柜台前（extendLease 续一段） */
  sendToCounter(): void;
  /** 访客真实走到了柜台前（placement 落在 counterCustomer） */
  atCounter(): boolean;
  /** 送客：从当前位置真实走出大门（final leave）；thanks = 这单交回成功（说再见、挥手） */
  sendAway(thanks: boolean): void;
  /** 立刻撤掉访客（静默下班 / 清场）：不走路，直接释放 */
  remove(): void;
  /** 大厅里此刻还有没有访客（上一位还没走出大门时下一位不能进：不重影） */
  anyPresent(): boolean;
}

// ───────────────────── 宿主端口（SceneServiceHost 结构上满足它） ─────────────────────

export interface BusClerkHostEvent {
  readonly type: string;
  readonly taskId: string;
  readonly reason?: string;
  readonly queue?: string;
  readonly ticketId?: string;
}

export interface BusClerkHost {
  readonly venueId: string;
  readonly venue: VenueDefinition;
  readonly queueManager: QueueManager;
  readonly closedReason: 'shop_closed' | 'takeover' | null;
  readonly visibleClock: { scheduleAfter(delayMs: number, cb: () => void): { cancel(): void } };
  startWorkOrder(options: Omit<IssueTaskOptions, 'venueId'>): Promise<ActiveServiceTaskRecord>;
  confirmArrival(taskId: string, opts?: TaskGuardOptions): ActiveServiceTaskRecord;
  markReady(taskId: string, opts?: TaskGuardOptions): ActiveServiceTaskRecord;
  settleWorkOrder(taskId: string, payload?: Readonly<Record<string, unknown>>, opts?: TaskGuardOptions): Promise<SettlementReceipt>;
  cancelWorkOrder(taskId: string, reason?: 'cancelled' | 'expired', opts?: TaskGuardOptions): Promise<CancelOutcome>;
  close(reason: 'shop_closed' | 'takeover'): void;
  bindRelease(taskId: string, kind: 'participantLease' | 'queueSlot' | 'stationOccupancy' | 'actionLock', release: () => void): void;
  on(listener: (event: BusClerkHostEvent) => void): () => void;
  getWorkOrder(taskId: string): ActiveServiceTaskRecord | undefined;
  noteWorkOrderExpiry(taskId: string, expiresAtServerMs: number): void;
  listWorkOrders(): readonly ActiveServiceTaskRecord[];
  openTicketOf(taskId: string): QueueTicket | undefined;
}

/** 进店 / 重连答复里宿主用得到的两样（ShopVisitDto 满足它） */
export interface BusVisitLike {
  readonly serverTimeMs: number;
  readonly activeTasks?: readonly ActiveTaskProjection[];
}

// ───────────────────── 反馈给场景的事件 ─────────────────────

/** 一次失败的结算 / 签发：kind 见文件头「失败分类」；retryable / offline / code / 双语提示与网关的失败同形 */
export interface BusWorkFailure {
  readonly kind: 'unknown' | 'terminal' | 'rejected' | 'local';
  readonly commandId: string;
  readonly code: string;
  readonly retryable: boolean;
  readonly offline: boolean;
  readonly messageEn: string;
  readonly messageZh: string;
}

export type BusClerkNotice =
  | { readonly type: 'issued'; readonly task: BusClerkWorkTask }
  | { readonly type: 'issueFailed'; readonly failure: BusWorkFailure }
  /** 进店答复里恢复出一张本店的售票工单（等订单内容回来再 adopt——投影的 busWork 带订单） */
  | { readonly type: 'rehydrated'; readonly taskId: string }
  | { readonly type: 'adopted'; readonly task: BusClerkWorkTask }
  /** 顾客真实走到了柜台前：可以开始接待（报订单、允许开收银面板） */
  | { readonly type: 'customerOrdering'; readonly task: BusClerkWorkTask }
  | { readonly type: 'settled'; readonly task: BusClerkWorkTask; readonly rewardCoins: number | null }
  | { readonly type: 'settleFailed'; readonly task: BusClerkWorkTask; readonly failure: BusWorkFailure }
  | { readonly type: 'ended'; readonly task: BusClerkWorkTask; readonly reason: 'cancelled' | 'expired' | 'shop_closed' | 'takeover' };

/** 售票员会话服务流程里的可见计时（都约在宿主的可见时钟上：页面隐藏即冻结，恢复不重复触发） */
export const BUS_CLERK_TIMING = {
  /** 走位安全复查的节奏（48 号的 500ms）：只重读真实到位状态，绝不凭它把工单推进到「接待」 */
  ARRIVAL_SAFETY_MS: VISIBLE_TIMING_PRESETS.BUS_DEPARTURE_BUFFER_MS,
  /** 安全复查最多多少次（≈24 秒；正常 8–10 秒就走完，超了按被堵作废这单，不把孩子晾着） */
  ARRIVAL_SAFETY_MAX_CHECKS: 48,
  /** 交回成功后再接下一单的节奏（48 号原场景的 1800ms） */
  NEXT_TASK_DELAY_MS: 1800,
  /** 一班的 3 单全部完成后播「这一班完成啦」的节奏（48 号原场景的 1600ms） */
  SHIFT_DONE_DELAY_MS: 1600,
} as const;

/** 访客走位阶段（会话自己记：接待只发生在 ordering） */
export type BusClerkCustomerPhase = 'entering' | 'toCounter' | 'ordering';

export interface BusClerkSessionOptions {
  readonly host: BusClerkHost;
  readonly adapter: BusCompanySettlementAdapter;
  readonly characterId: string;
  readonly port: BusClerkCustomerPort;
  /** 这一班已交回的单数（场景读 busWork.get().clerkDone）：每班最多 3 单的客户端门禁（服务端仍是权威） */
  readonly clerkDoneCount: () => number;
  /** 每班最多可接的单数（shared/bus_company/bus.ts 的 BUS_CLERK_TASKS_PER_SHIFT） */
  readonly tasksPerShift: number;
  /** 新工单的客户端稳定编号（丢包重试沿用同一个）；默认按时间戳生成 */
  readonly makeTaskId?: () => string;
  readonly notify: (notice: BusClerkNotice) => void;
}

export type BusClerkSettleResult = { readonly ok: true; readonly receipt: SettlementReceipt } | { readonly ok: false; readonly failure: BusWorkFailure };

export interface BusClerkSettleOptions {
  /** 这次交回的稳定命令号（丢包重试、收银面板的重试都复用它，服务端按它幂等）；省略 = complete_<工单号> */
  readonly commandId?: string;
}

const failureOf = (kind: BusWorkFailure['kind'], failure: BusEconomyFailure): BusWorkFailure => ({
  kind,
  commandId: failure.commandId,
  code: failure.code,
  retryable: failure.retryable,
  offline: failure.offline,
  messageEn: failure.messageEn,
  messageZh: failure.messageZh,
});

/**
 * 售票员在运行层上的打工会话（59 号 §5.1 的 enter/start → issued → arrived → ready → settling/settled → depart，
 * cancel / expire / unknown / reconnect 各行）。一位角色同时只有一张售票任务（场景原有约束，服务端同样只允许一张）。
 * 状态机只认真实到位：访客的 placement 落到 queue_1 才叫号、走到柜台前才 active / ready、交回后从大门走出去。
 */
export class BusClerkSession {
  private current: BusClerkWorkTask | null = null;
  /** 签发结果未知的那张：下次点同一岗位时原样重试（同 commandId），服务端按 commandId 幂等重放 */
  private pending: BusClerkWorkTask | null = null;
  private starting = false;
  private phase: BusClerkCustomerPhase | null = null;
  /** 请访客被 BUSY 挡下（上一位还没走出大门）：等大厅空了再请 */
  private enterDeferred = false;
  /** 释放资源时送客怎么说（交回成功 = 谢谢再见；其它 = 直接送走） */
  private thanksOnLeave = false;
  /** 清场时撤掉访客（静默下班 / 被接管），不走路 */
  private quietOnLeave = false;
  private safetyTimer: { cancel(): void } | null = null;
  private safetyChecks = 0;
  private readonly offHost: () => void;

  constructor(private readonly opts: BusClerkSessionOptions) {
    this.offHost = opts.host.on((event) => this.onHostEvent(event));
  }

  dispose(): void {
    this.offHost();
    this.cancelSafety();
  }

  /** 此刻手上的售票任务（没有为 null） */
  get task(): BusClerkTaskStateView | null {
    return this.current;
  }

  /** 访客的走位阶段（接待只发生在 ordering；场景据此开收银面板） */
  get customerPhase(): BusClerkCustomerPhase | null {
    return this.phase;
  }

  /** 这张工单在内核里的阶段（已不在内核里为 null） */
  stage(task = this.current): 'issued' | 'active' | 'ready' | 'settling' | null {
    const stage = task ? this.opts.host.getWorkOrder(task.taskId)?.authoritativeStage : undefined;
    return stage === 'issued' || stage === 'active' || stage === 'ready' || stage === 'settling' ? stage : null;
  }

  /**
   * 接单（§5.1「enter/start」行）：内核签发（营业守卫、班次守卫、按 commandId 幂等、资源按固定顺序申请、
   * 排 physical_fifo 票占 queue_1）→ 登记服务端工单 → 请访客进店。每班最多接 tasksPerShift 单（客户端门禁；
   * 服务端另有权威，放回去的也算）。
   */
  async start(): Promise<BusClerkWorkTask | null> {
    if (this.starting) return null;
    this.starting = true;
    try {
      if (this.opts.host.closedReason !== null) {
        this.opts.notify({ type: 'issueFailed', failure: failureOf('local', localFailure('', 'HOST_CLOSED', '店铺的营业会话已经结束了。', "The shop's business session has ended.")) });
        return null;
      }
      if (this.opts.clerkDoneCount() >= this.opts.tasksPerShift) {
        // 每班最多 3 单（客户端门禁，与服务端 busWorkTaskRule 的 SHIFT_FULL 一致；放回去的由服务端另算）
        this.opts.notify({
          type: 'issueFailed',
          failure: failureOf('local', localFailure('', 'SHIFT_FULL', `这一班的 ${this.opts.tasksPerShift} 单售票任务都接完啦，下一班再来。`, `You have taken all ${this.opts.tasksPerShift} ticket tasks for this shift. Come back next shift.`)),
        });
        return null;
      }
      // 手上还有一张：先放掉（服务端名额让出来），再接新的——场景原有约束是一位角色同时只有一张
      if (this.current) await this.cancel('cancelled');
      const task = this.pending ?? this.freshTask();
      this.pending = null;
      try {
        await this.opts.host.startWorkOrder({
          taskId: task.taskId,
          serviceId: 'clerk',
          roleId: 'clerk',
          // 顾客 = 这张工单的访客（实例 ID 由工单号派生，申请参与者时同一个 ID，幂等）
          customerId: busClerkVisitorId(task.taskId),
          // 工单号 / 签发命令号都是稳定的：丢包重试、双击都是同一条命令
          commandId: `issue_${task.taskId}`,
        });
      } catch (error) {
        if (error instanceof BusEconomyCommandError) {
          if (isUnknownBusEconomyResult(error.failure)) this.pending = task;
          this.opts.notify({ type: 'issueFailed', failure: failureOf(isUnknownBusEconomyResult(error.failure) ? 'unknown' : isTerminalBusWorkRejection(error.failure) ? 'terminal' : 'rejected', error.failure) });
        } else {
          // 内核的守卫（打烊 / 班次 / 过期）：工单没签发出来，什么都没占
          const messageZh = error instanceof Error ? error.message : String(error);
          this.opts.notify({ type: 'issueFailed', failure: failureOf('local', localFailure(`issue_${task.taskId}`, 'START_REFUSED', messageZh)) });
        }
        this.opts.adapter.forget(task.taskId);
        return null;
      }
      const dto = this.opts.adapter.issuedTaskOf(task.taskId);
      if (!dto?.order) {
        // 适配器没带回工单内容（不该发生）：放掉，不留没有订单的任务
        await this.cancel('cancelled');
        return null;
      }
      const issuedTask: BusClerkWorkTask = {
        taskId: task.taskId,
        serverTaskId: dto.taskId,
        taskKey: dto.taskKey,
        order: dto.order,
        wage: dto.wage,
        expiresAtMs: dto.expiresAt,
        contentLost: false,
      };
      // 服务端截止时刻补进内核记录：到点宿主按过期清扫（顾客离场、任务作废），不用等下次交回才被拒
      this.opts.host.noteWorkOrderExpiry(task.taskId, dto.expiresAt);
      this.current = issuedTask;
      this.bindReleases(issuedTask);
      this.beginEnter(issuedTask);
      this.opts.notify({ type: 'issued', task: issuedTask });
      return issuedTask;
    } finally {
      this.starting = false;
    }
  }

  /**
   * 每个场景 tick 调用一次：只读真实到位状态推进走位——访客落到 queue_1 才叫号、走到柜台前才接待；
   * 请访客被 BUSY 挡下的，大厅空了就再请。绝不凭计时器把工单推进到「接待」。
   */
  sync(): void {
    const task = this.current;
    if (!task) return;
    if (this.enterDeferred) {
      // 上一位还没走出大门：大厅空出来再请下一位（不重影）；这位的走位从这一拍继续
      if (!this.opts.port.anyPresent()) {
        this.enterDeferred = false;
        this.beginEnter(task);
      }
      return;
    }
    if (this.phase === 'entering' && this.opts.port.atQueueSpot()) this.onCustomerAtQueueSpot(task);
    if (this.phase === 'toCounter' && this.opts.port.atCounter()) this.onCustomerAtCounter(task);
  }

  /** 队首到位：票 markArrived（physical_fifo：队首到位 + 柜台空着才被叫）；被叫了就让她走到柜台前 */
  private onCustomerAtQueueSpot(task: BusClerkWorkTask): void {
    const ticket = this.opts.host.openTicketOf(task.taskId);
    if (!ticket) return;
    this.opts.host.queueManager.markArrived(this.opts.host.venueId, ticket.ticketId);
    const after = this.opts.host.queueManager.getTicket(this.opts.host.venueId, ticket.ticketId);
    // markArrived 叫到号时会同步发 queue 'called' 事件，onHostEvent 已经把她送去柜台并改 phase；这里只在事件没送达时补一次，
    // 不能重复 sendToCounter（同一张票只走一次排队位 → 柜台）
    if (after?.status === 'called' && this.phase === 'entering') {
      this.opts.port.sendToCounter();
      this.phase = 'toCounter';
    }
    // 没被叫到（柜台有人——单顾客上限下不该发生）：留在队首，等宿主 queue 'called' 事件接着送
  }

  /** 真实到柜台：票 serving、工单 active → ready（售票没有「必做且不是结算」的步骤——订单就在眼前，找零即结算） */
  private onCustomerAtCounter(task: BusClerkWorkTask): void {
    if (this.stage(task) !== 'issued') return;
    this.opts.host.confirmArrival(task.taskId);
    this.opts.host.markReady(task.taskId);
    this.phase = 'ordering';
    this.cancelSafety();
    this.opts.notify({ type: 'customerOrdering', task });
  }

  /**
   * 交回（§5.1「settling / settled」行）：只能从 ready；经经济提交发 complete_bus_work_task，工资只认回执。
   * 失败：结果未知 → 工单留在 ready、句柄保留，同一 commandId 可重试，不本地发薪；服务端明确说不能再办 →
   * 本地放掉（顾客送走、任务作废）；400 的找零 / 商品不对 → 工单留在 ready，改正后再试。
   */
  async settle(payload: { readonly changeGiven: number | Record<string, number>; readonly productIdGiven: string }, opts: BusClerkSettleOptions = {}): Promise<BusClerkSettleResult> {
    const task = this.current;
    const commandId = opts.commandId ?? (task ? `complete_${task.taskId}` : '');
    if (!task) return { ok: false, failure: failureOf('local', localFailure(commandId, 'NO_TASK', '现在没有手上的售票任务。', 'There is no clerk task to settle.')) };
    if (task.contentLost) {
      return { ok: false, failure: failureOf('local', localFailure(commandId, 'NO_CONTENT', '这张工单的订单内容没有记录下来，不能交回。', 'This work task has no recorded order.')) };
    }
    try {
      this.thanksOnLeave = true;
      const receipt = await this.opts.host.settleWorkOrder(
        task.taskId,
        { changeGiven: payload.changeGiven, productIdGiven: payload.productIdGiven },
        { command: { commandId, expectedVersion: null } },
      );
      this.thanksOnLeave = false;
      this.finish(task);
      this.opts.notify({ type: 'settled', task, rewardCoins: receipt.rewardCoins ?? null });
      return { ok: true, receipt };
    } catch (error) {
      this.thanksOnLeave = false;
      if (!(error instanceof BusEconomyCommandError)) {
        // 内核守卫（还没 ready / 已过期 / 宿主已关）：工单原样留着，什么都没发出去
        const messageZh = error instanceof Error ? error.message : String(error);
        const failure = failureOf('local', localFailure(commandId, 'SETTLE_REFUSED', messageZh));
        this.opts.notify({ type: 'settleFailed', task, failure });
        return { ok: false, failure };
      }
      const unknown = isUnknownBusEconomyResult(error.failure);
      const terminal = !unknown && isTerminalBusWorkRejection(error.failure);
      const failure = failureOf(unknown ? 'unknown' : terminal ? 'terminal' : 'rejected', error.failure);
      if (terminal) {
        // 服务端说这张工单不能再办（已结算过 / 已过期 / 被接管）：本地按逆序放掉，不重试、不本地发薪
        await this.cancel('cancelled');
      }
      this.opts.notify({ type: 'settleFailed', task, failure });
      return { ok: false, failure };
    }
  }

  /** 取消 / 过期（§5.1「cancel / expire」行）：只能从未结阶段；服务端放回（release_bus_work_task），本地逆序释放 */
  async cancel(reason: 'cancelled' | 'expired' = 'cancelled'): Promise<void> {
    const task = this.current;
    if (!task) return;
    try {
      await this.opts.host.cancelWorkOrder(task.taskId, reason);
    } catch {
      // 服务端的放回没确认（断网 / 被拒）：本地已经放掉了（宿主 released 事件收尾），服务端那张到点自己作废
    }
    // 内核说没取消成（已在结算中）：以它为准，工单还留着
    if (this.current === task && this.stage(task) === null) this.finish(task);
  }

  /**
   * 下班（场景离开 / 玩家主动下班）：手上还有单就放回服务端（release）；quiet = 场景马上要卸载，
   * 访客直接收起来（不走路），否则访客自己走出大门。司机的任务不在这里结束（48 号原有约定）。
   */
  endShift(opts: { readonly quiet: boolean; readonly release: boolean }): void {
    this.quietOnLeave = opts.quiet;
    if (opts.quiet) this.opts.port.remove();
    if (this.current && opts.release) void this.cancel('cancelled');
  }

  /** 营业会话到此为止（被接管 / 打烊按场所政策）：宿主按逆序释放全部未结工单；访客直接收起来（角色都不在了） */
  close(reason: 'shop_closed' | 'takeover'): void {
    this.quietOnLeave = true;
    this.opts.host.close(reason);
  }

  /**
   * 进店 / 重连的答复先经过这里再交给宿主：本店的售票工单补上顾客（实例 ID 由工单号派生）并按 issued 交给宿主——
   * 公交工单没有「已到位」的服务端状态，访客每次进店都重新走进来，真实到位再推进，与签发时同一条路。
   * 司机与乘车（bus_rides）原样带过：它们没登记在本场景的注册表里，宿主按「未登记业务」跳过（司机走 projection.busWork 的既有恢复）。
   */
  enrichVisit(visit: BusVisitLike): BusVisitLike {
    return {
      serverTimeMs: visit.serverTimeMs,
      activeTasks: (visit.activeTasks ?? []).map((task) =>
        task.venueId === 'bus_company' && task.source === 'bus_work_tasks' && task.roleId === 'clerk'
          ? { ...task, stage: 'issued' as const, customerId: busClerkVisitorId(task.taskId) }
          : task,
      ),
    };
  }

  /**
   * 把恢复出来的工单变成手上这张（补充 1）：订单内容从投影的 busWork 带回来（宿主恢复的工单记录 + 票已排好）。
   * 没有订单内容（不该发生：公交投影带订单）就不接，返回 null——调用方决定放弃（discard）还是等下一次投影。
   */
  adopt(dto: BusWorkTaskDto): BusClerkWorkTask | null {
    const record = this.opts.host.getWorkOrder(dto.taskId);
    if (!record || record.roleId !== 'clerk' || !dto.order) return null;
    this.opts.adapter.bindRestored(dto);
    const task: BusClerkWorkTask = {
      taskId: dto.taskId,
      serverTaskId: dto.taskId,
      taskKey: dto.taskKey,
      order: dto.order,
      wage: dto.wage,
      expiresAtMs: dto.expiresAt,
      contentLost: false,
    };
    this.current = task;
    this.bindReleases(task);
    this.beginEnter(task);
    this.opts.notify({ type: 'adopted', task });
    return task;
  }

  /** 放弃一张宿主恢复出来、但服务端说已经不在手上的工单（投影正向返回了没有它）：本地按逆序放掉（服务端那张已经是终态） */
  async discard(taskId: string): Promise<void> {
    if (this.current?.taskId === taskId) this.current = null;
    try {
      await this.opts.host.cancelWorkOrder(taskId, 'cancelled');
    } catch {
      // 服务端说这张已经是终态：正是要的状态
    }
  }

  private freshTask(): BusClerkWorkTask {
    return {
      taskId: this.opts.makeTaskId?.() ?? `bclerk_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`,
      serverTaskId: null,
      taskKey: '',
      order: { productId: null, tender: 0, price: 0 },
      wage: 0,
      contentLost: false,
    };
  }

  /** 请访客进店：被 BUSY 挡下（上一位还没走出大门）就记下来，sync 发现大厅空了再请 */
  private beginEnter(task: BusClerkWorkTask): void {
    this.phase = null;
    if (this.opts.port.enter(task)) {
      this.phase = 'entering';
      this.armSafety();
    } else {
      this.enterDeferred = true;
      this.armSafety();
    }
  }

  /**
   * 走位安全复查（48 号的 500ms，约在可见时钟上：页面隐藏即冻结）：只重读真实到位状态（sync），
   * 绝不凭计时器把工单推进到「接待」；复查超上限（≈24 秒还没到，被堵住了）就作废这单，不把孩子晾着。
   */
  private armSafety(): void {
    this.cancelSafety();
    this.safetyChecks = 0;
    const check = (): void => {
      this.safetyTimer = null;
      if (!this.current || this.isOrdering()) return;
      this.safetyChecks += 1;
      this.sync();
      if (!this.current || this.isOrdering()) return;
      if (this.safetyChecks >= BUS_CLERK_TIMING.ARRIVAL_SAFETY_MAX_CHECKS) {
        void this.cancel('cancelled');
        return;
      }
      this.safetyTimer = this.opts.host.visibleClock.scheduleAfter(BUS_CLERK_TIMING.ARRIVAL_SAFETY_MS, check);
    };
    this.safetyTimer = this.opts.host.visibleClock.scheduleAfter(BUS_CLERK_TIMING.ARRIVAL_SAFETY_MS, check);
  }

  /** 到柜台开始接待（ordering）后不再需要走位复查；sync() 会改 phase，用方法读避免收窄失效 */
  private isOrdering(): boolean {
    return this.phase === 'ordering';
  }

  private cancelSafety(): void {
    this.safetyTimer?.cancel();
    this.safetyTimer = null;
    this.safetyChecks = 0;
  }

  private bindReleases(task: BusClerkWorkTask): void {
    // 顾客租约：结算后从大门走出去（谢谢再见）；取消 / 过期 / 打烊 / 被接管同样送走（静默时直接收起来），不瞬移
    this.opts.host.bindRelease(task.taskId, 'participantLease', () => {
      if (this.quietOnLeave) this.opts.port.remove();
      else this.opts.port.sendAway(this.thanksOnLeave);
    });
  }

  private finish(task: BusClerkWorkTask): void {
    if (this.pending === task) this.pending = null;
    this.opts.adapter.forget(task.taskId);
    if (this.current === task) this.current = null;
    this.phase = null;
    this.enterDeferred = false;
    this.thanksOnLeave = false;
    this.cancelSafety();
  }

  private onHostEvent(event: BusClerkHostEvent): void {
    switch (event.type) {
      case 'rehydrated': {
        // 宿主从进店答复里恢复了本店的一张工单：售票工单等订单内容回来再 adopt（场景拿投影的 busWork 喂给它）
        this.opts.notify({ type: 'rehydrated', taskId: event.taskId });
        return;
      }
      case 'queue': {
        // 队首被叫号（物理队列：队首到位 + 柜台空出来）：让她从排队位走到柜台前
        const task = this.current;
        if (event.queue !== 'called' || !task || event.taskId !== task.taskId || this.phase !== 'entering') return;
        this.opts.port.sendToCounter();
        this.phase = 'toCounter';
        return;
      }
      case 'cancelled':
      case 'expired':
      case 'released': {
        const task = this.current;
        if (!task || task.taskId !== event.taskId) return;
        this.finish(task);
        const reason = event.reason === 'expired' || event.type === 'expired' ? 'expired' : event.reason === 'shop_closed' ? 'shop_closed' : event.reason === 'takeover' ? 'takeover' : 'cancelled';
        this.opts.notify({ type: 'ended', task, reason });
        return;
      }
      case 'closed':
        if (this.current) this.finish(this.current);
        return;
      default:
    }
  }
}

export function createBusClerkSession(opts: BusClerkSessionOptions): BusClerkSession {
  return new BusClerkSession(opts);
}

/** 会话手上那张售票任务给场景看的形状（与 busWork.BusClerkTaskState 同义：任务号、任务 key、订单） */
export interface BusClerkTaskStateView {
  readonly taskId: string;
  serverTaskId: string | null;
  readonly taskKey: string;
  readonly order: BusClerkOrderDto;
  readonly wage: number;
  readonly expiresAtMs?: number;
  readonly contentLost: boolean;
}

export type { BusRouteIdDto };
