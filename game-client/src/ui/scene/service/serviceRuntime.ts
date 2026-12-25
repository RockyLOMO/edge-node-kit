/**
 * 59 号方案（V1）：UI 层场景服务宿主（SceneServiceHost）——把纯内核（core/service/*）接到场景循环上。
 *
 * 职责边界：
 * - 一家店一个宿主，宿主拥有内核实例（可见时钟、服务端墙钟、队列、资源协调器、工单运行层）；场所目录（ServiceRegistry）
 *   由调用方给，这里不登记任何场所；
 * - 复用现有 `SceneScope`，绝不创建第二个 `SceneRuntime` 或第二个世界 `rAF`：消费场景在自己的 tick 回调里调 `host.tick(dtMs, nowMs)`。
 *   可见时钟按 dt 推进（页面隐藏 / 锁屏时冻结：银行 2200ms 叫号、35000ms 过号、公交 500ms 离场缓冲都约在它上面，
 *   由 `document.visibilitychange` 自动冻结、恢复不重复触发）；墙钟按真实流逝推进（`nowMs` 两次之差——页面藏起来的那段时间
 *   服务端时间照走，不能按被钳制过的 dt 算）；每个 tick 做一次过期清扫（上一次还没回来就不重复发取消）；
 * - 真实的释放回调（租约结束、座位 / 工位释放、动作锁）经 `startWorkOrder` 的 onRelease* 或 `bindRelease` 绑进回滚协调器：
 *   工单签发之后场景才拿得到 taskId 去申请租约，所以允许事后绑定；包已经释放的立刻调用，不留悬挂租约；
 * - 场景需要的事都在这里：接单、到位、记一步、就绪、结算、办结、取消，以及补充 1 的水合（rehydrateFromServer /
 *   rehydrateFromVisit）：进店 / 重连答复里的 activeTasks 交给宿主，校准墙钟，恢复的不只是工单——有排队流程的业务按权威阶段
 *   把票重新排进队列（issued = 等候，叫号计时重新约在可见时钟上；active / ready = 已经在工位上），号码、叫号状态和
 *   倒计时都从服务端投影接着走；
 * - 打烊 / 被接管（close）：本地按逆序释放这家店全部未结工单的预览效果与占用，不调服务端取消（服务端任务按既有政策保留或自己过期）；
 * - scope 销毁（切图 / 卸载）仍自动 `simulateSceneExit(venueId)` 并还原未结算的 `previewAppearanceOverride`；
 * - 带 actorId（= 角色编号）时结算后的领域事件经既有总线发布（core/domainEvents），不是只记在 settledEvents 里。
 */
import { domainEvents, type DomainEventBus } from '../../../core/domainEvents';
import { worldClock } from '../../../core/scene/clock/worldClock';
import type {
  ActiveTaskProjection,
  AuthoritativeTaskStage,
  QueueTicket,
  RehydrateTaskSnapshot,
  ServiceDefinition,
  SettlementReceipt,
  VenueDefinition,
} from '../../../core/service/contracts';
import { isOpenQueueTicketStatus } from '../../../core/service/contracts';
import { ServerWallClock, VisibleScopeClock, type ServerTimeSyncResult } from '../../../core/service/serviceClocks';
import { ServiceResourceCoordinator, type RollbackReason } from '../../../core/service/serviceRollback';
import {
  canTransitionTask,
  ServiceTaskRuntime,
  type ActiveServiceTaskRecord,
  type CancelOutcome,
  type IssueTaskOptions,
  type QueueEvent,
  type QueueEventType,
  type QueueManager,
  type RehydrateTaskOptions,
  type ServiceRegistry,
  type TaskGuardOptions,
} from '../../../core/service/serviceRuntime';
import type { Disposer, SceneScope } from '../../scope';

export interface VisibilityDocumentTarget extends EventTarget {
  readonly visibilityState?: DocumentVisibilityState;
  readonly hidden?: boolean;
}

export interface SceneServiceHostOptions {
  readonly venueId: string;
  readonly scope: SceneScope;
  /** 场所目录（四域 + 结算适配器已由调用方登记）；宿主只读 */
  readonly registry: ServiceRegistry;
  /** 这位运行时驱动的角色：结算后的领域事件以它为 actorId 经总线发布；省略 = 只记录（settledEvents）不发布 */
  readonly actorId?: string;
  /**
   * 首个进店答复之前的墙钟起点。默认取统一现实时钟（core/scene/worldClock：登录答复已经把它校准到服务端时间），
   * 不用本机时间——本机时钟若偏快，进店答复里真正的服务端时刻反而会被单调守卫当成「迟到样本」拒掉。
   */
  readonly initialServerMs?: number;
  /** 领域事件总线（只要能 publish）；默认是游戏里那一条 */
  readonly domainEventBus?: Pick<DomainEventBus, 'publish'>;
  /** 可选文档对象（默认 `document`），便于单测注入受控的 visibilitychange 事件源 */
  readonly documentTarget?: VisibilityDocumentTarget | null;
}

/** 宿主可以被这两种原因关掉（都是回滚链里的非结算终态） */
export type HostCloseReason = Extract<RollbackReason, 'shop_closed' | 'takeover'>;
export type HostCancelReason = Extract<RollbackReason, 'cancelled' | 'expired'>;
export type HostLockKind = 'participantLease' | 'queueSlot' | 'stationOccupancy' | 'actionLock';

export type SceneServiceEventType =
  | 'issued'
  | 'arrived'
  | 'step'
  | 'ready'
  | 'settled'
  | 'finished'
  | 'cancelled'
  | 'expired'
  | 'rehydrated'
  | 'released'
  | 'closed'
  | 'queue'
  | 'tick';

export interface SceneServiceEvent {
  readonly type: SceneServiceEventType;
  readonly venueId: string;
  /** 没有具体工单的事件（closed / tick、没有工单的票）为空串 */
  readonly taskId: string;
  readonly reason?: RollbackReason;
  /** released 事件：让本地先释放的那次服务端取消的错误 */
  readonly error?: unknown;
  /** queue 事件：队列里发生了什么（enqueued / called / served / completed / missed / recalled / cancelled / expired / moved） */
  readonly queue?: QueueEventType;
  /** queue 事件：是哪张票 */
  readonly ticketId?: string;
}

export type SceneServiceEventListener = (event: SceneServiceEvent) => void;

/** 进店 / 业务登记 / 查询的答复里宿主用得到的两样：服务端此刻、这位角色全部未结的工单（ShopVisitDto 满足它） */
export interface ShopVisitLike {
  readonly serverTimeMs: number;
  readonly activeTasks?: readonly ActiveTaskProjection[];
}

export interface SceneRehydrateOptions extends RehydrateTaskOptions {
  /**
   * 服务端投影里没有的外观数据：这位顾客此刻顶着的半成品妆发键（美容院场景从自己的渐进外观里给）。
   * 传快照时以快照自带的 previewAppearanceKeys 为准。
   */
  readonly previewAppearanceKeys?: readonly string[];
}

/** 来访答复里带着的、宿主没有恢复的那类工单 */
export type RehydrateSkipReason = 'expired' | 'unregistered_service';

export type RehydrateTaskOutcome =
  | { readonly taskId: string; readonly ok: true; readonly record: ActiveServiceTaskRecord; readonly reused: boolean }
  | { readonly taskId: string; readonly ok: false; readonly reason: RehydrateSkipReason; readonly message: string };

export interface RehydrateVisitResult {
  readonly clock: ServerTimeSyncResult;
  /** 只含本店的工单；别的场所的由它们自己的宿主恢复 */
  readonly tasks: readonly RehydrateTaskOutcome[];
}

class RehydrateSkip extends Error {
  constructor(readonly reason: RehydrateSkipReason, message: string) {
    super(message);
    this.name = 'RehydrateSkip';
  }
}

/** 服务端拒绝 / 断网时取消的重试节奏：本地释放不等它；最多试这么多次，每隔这么久（墙钟） */
const CANCEL_RETRY_MS = 5000;
const CANCEL_RETRY_LIMIT = 3;

interface PendingCancel {
  readonly reason: HostCancelReason;
  dueAtServerMs: number;
  attempts: number;
}

function isTaskProjection(value: ActiveTaskProjection | RehydrateTaskSnapshot): value is ActiveTaskProjection {
  return 'stage' in value && 'source' in value;
}

/**
 * 适配器（auth/api 的 ApiError 带 status）明确拒绝的取消：4xx = 服务端说这笔已经不在了 / 这位角色不能再办，
 * 重试也不会变；断网（NetworkError 没有 status）和 5xx 才值得重试。只看 status 字段，不依赖具体的错误类。
 */
function isDefinitiveRejection(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

/**
 * 这项业务此刻该在的工位：取号机分到的柜台（银行双柜台，目录 metadata.counterNo）→ 第一个非走位步骤的工位 → 场所默认服务工位。
 * 与内核 issueTask 的默认工位同一条规则，水合出来的工单和新签发的落在同一个位置。
 */
export function defaultStationOf(venue: VenueDefinition, service: ServiceDefinition): string {
  const counterNo = service.metadata?.counterNo;
  if (typeof counterNo === 'number' && venue.serviceStationIds?.[Math.max(0, counterNo - 1)] !== undefined) {
    return venue.serviceStationIds[Math.max(0, counterNo - 1)];
  }
  return service.steps.find((step) => step.kind !== 'move')?.stationKind ?? venue.serviceAnchorId;
}

/**
 * 服务端的只读工单投影（ActiveTaskProjection）→ 内核的水合快照（RehydrateTaskSnapshot）。纯映射，不改任何字段含义：
 * 服务端没给工位的按目录解析；截止时刻 null / 缺省都不带；已完成的步骤原样带过去（美容院给的是服务目录里的服务 ID，
 * 内核按自己的步骤守卫只认得命令步骤，认不出的忽略，不会误判就绪）。
 */
export function snapshotFromActiveTask(task: ActiveTaskProjection, venue: VenueDefinition, service: ServiceDefinition): RehydrateTaskSnapshot {
  return {
    taskId: task.taskId,
    venueId: task.venueId,
    serviceId: task.serviceId,
    ...(task.customerId !== undefined ? { customerId: task.customerId } : {}),
    ...(task.roleId !== undefined ? { roleId: task.roleId } : {}),
    authoritativeStage: task.stage,
    ...(task.completedStepIds !== undefined ? { completedStepIds: [...task.completedStepIds] } : {}),
    stationId: task.stationId ?? defaultStationOf(venue, service),
    issuedAtServerMs: task.issuedAtMs,
    ...(task.expiresAtMs !== undefined && task.expiresAtMs !== null ? { expiresAtServerMs: task.expiresAtMs } : {}),
  };
}

function readDocumentVisible(doc: VisibilityDocumentTarget | null | undefined): boolean {
  if (!doc) return true;
  if (typeof doc.visibilityState === 'string') {
    return doc.visibilityState !== 'hidden';
  }
  if (typeof doc.hidden === 'boolean') {
    return !doc.hidden;
  }
  return true;
}

export class SceneServiceHost {
  readonly venueId: string;
  readonly venue: VenueDefinition;
  readonly scope: SceneScope;
  readonly registry: ServiceRegistry;
  readonly actorId: string | undefined;
  readonly visibleClock: VisibleScopeClock;
  readonly serverClock: ServerWallClock;
  readonly resources: ServiceResourceCoordinator;
  readonly queueManager: QueueManager;
  readonly runtime: ServiceTaskRuntime;

  private disposed = false;
  private closeReason: HostCloseReason | null = null;
  private readonly detachVisibility: Disposer;
  private readonly detachExit: Disposer;
  private readonly listeners = new Set<SceneServiceEventListener>();
  /** 本地已经释放、服务端的取消还没确认的工单（重试期间内核里还留着那条记录） */
  private readonly released = new Set<string>();
  private readonly pendingCancels = new Map<string, PendingCancel>();
  private sweepInFlight = false;
  private lastNowMs: number | null = null;

  constructor(options: SceneServiceHostOptions) {
    const venue = options.registry.getVenue(options.venueId);
    if (!venue) {
      throw new Error(`SceneServiceHost needs venue "${options.venueId}" to be registered in the ServiceRegistry`);
    }
    this.venueId = options.venueId;
    this.venue = venue;
    this.scope = options.scope;
    this.registry = options.registry;
    this.actorId = options.actorId;
    this.visibleClock = new VisibleScopeClock(true);
    this.serverClock = new ServerWallClock(options.initialServerMs ?? worldClock.realNow(), options.initialServerMs === undefined ? () => worldClock.now() : undefined);
    this.resources = new ServiceResourceCoordinator();
    this.runtime = new ServiceTaskRuntime({
      registry: options.registry,
      visibleClock: this.visibleClock,
      serverClock: this.serverClock,
      resources: this.resources,
      ...(options.actorId !== undefined ? { actorId: options.actorId } : {}),
      domainEventBus: options.domainEventBus ?? domainEvents,
    });
    this.queueManager = this.runtime.queueManager;
    // 叫号 / 过号 / 离场缓冲的计时来自场所目录，进店时就登记好，不等第一次入队
    this.runtime.configureQueueFromVenue(venue);
    // 队列里的每次变化（入队 / 叫号 / 过号 / 重叫 / 走位……）原样转给宿主的监听者：场景只订阅宿主这一处
    this.queueManager.on((event) => this.emitQueue(event));

    const doc: VisibilityDocumentTarget | null =
      options.documentTarget !== undefined
        ? options.documentTarget
        : typeof document !== 'undefined'
          ? document
          : null;

    this.visibleClock.setVisible(readDocumentVisible(doc));

    if (doc) {
      const onVisibilityChange = () => {
        if (this.disposed) return;
        this.visibleClock.setVisible(readDocumentVisible(doc));
      };
      this.detachVisibility = this.scope.listen(doc, 'visibilitychange', onVisibilityChange);
    } else {
      this.detachVisibility = () => undefined;
    }

    this.detachExit = this.scope.own(() => {
      if (this.disposed) return;
      this.disposed = true;
      this.runtime.simulateSceneExit(this.venueId);
      this.visibleClock.clearAll();
    });
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  /** 这家店被关掉的原因（打烊 / 被接管）；还开着为 null */
  get closedReason(): HostCloseReason | null {
    return this.closeReason;
  }

  /** 本地已释放、等服务端取消确认的工单号 */
  get releasedTaskIds(): ReadonlySet<string> {
    return this.released;
  }

  // ───────────────────── 场景循环 ─────────────────────

  /**
   * 由现有单一场景循环驱动，不创建第二个 rAF。消费场景在自己的 tick 回调里调用：
   * - dtMs：这一帧的可见时间（SceneScope.raf 已钳制到 100ms、隐藏时不推进）→ 可见时钟，队列的叫号 / 过号截止随之触发；
   * - nowMs：tick 回调拿到的 performance 时间戳。墙钟按两次 nowMs 之差推进——页面藏起来期间 rAF 不跑，恢复后 dt 被钳制成
   *   很小，但服务端时间真的过去了那么多，过期 / 打烊要按真实流逝判；不单调或省略时退回按 dtMs 推进。
   */
  tick(dtMs: number, nowMs?: number): void {
    if (this.disposed) return;
    this.tickVisible(dtMs);
    let wallDtMs = dtMs;
    if (nowMs !== undefined && Number.isFinite(nowMs)) {
      if (this.lastNowMs !== null && nowMs > this.lastNowMs) wallDtMs = nowMs - this.lastNowMs;
      this.lastNowMs = nowMs;
    }
    this.serverClock.advanceWallMs(wallDtMs);
    this.retireOrphanTickets();
    this.sweepExpired();
    this.retryPendingCancels();
    if (this.hasOpenBusiness()) this.emit('tick');
  }

  /**
   * 只推进可见时钟（不推进墙钟、不清扫）。当页面隐藏/锁屏或宿主已销毁时自动冻结。
   */
  tickVisible(dtMs: number): number {
    if (this.disposed) {
      return this.visibleClock.elapsedMs();
    }
    return this.visibleClock.advanceVisible(dtMs);
  }

  /** 进店 / 重连答复里的服务端时刻：校准墙钟（单调守卫：比上一次收下的样本早的不收，服务端时钟绝不倒退） */
  syncFromVisit(visit: { readonly serverTimeMs: number }): ServerTimeSyncResult {
    return this.serverClock.syncFromVisit(visit);
  }

  // ───────────────────── 事件 ─────────────────────

  /** 宿主里的每次状态变化都通知一次（issued / arrived / step / ready / settled / finished / cancelled / expired / rehydrated / released / closed / queue），有未结业务时每个 tick 也通知一次（倒计时用）；返回取消函数 */
  on(listener: SceneServiceEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(type: SceneServiceEventType, taskId = '', extra: { reason?: RollbackReason; error?: unknown } = {}): void {
    const event: SceneServiceEvent = {
      type,
      venueId: this.venueId,
      taskId,
      ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
      ...(extra.error !== undefined ? { error: extra.error } : {}),
    };
    for (const listener of [...this.listeners]) listener(event);
  }

  /** 宿主销毁时的清场也会让队列发事件：场景已经卸载，不再转给它们 */
  private emitQueue(event: QueueEvent): void {
    if (this.disposed) return;
    const full: SceneServiceEvent = {
      type: 'queue',
      venueId: this.venueId,
      taskId: event.ticket.taskId ?? '',
      queue: event.type,
      ticketId: event.ticket.ticketId,
    };
    for (const listener of [...this.listeners]) listener(full);
  }

  // ───────────────────── 工单 ─────────────────────

  private assertLive(): void {
    if (this.disposed) {
      throw new Error(`SceneServiceHost for venue "${this.venueId}" is already disposed`);
    }
    if (this.closeReason !== null) {
      throw new Error(`SceneServiceHost for venue "${this.venueId}" is closed (${this.closeReason})`);
    }
  }

  private findWorkOrder(taskId: string): ActiveServiceTaskRecord | undefined {
    if (this.released.has(taskId)) return undefined;
    return this.runtime.getActiveTask(taskId);
  }

  private requireWorkOrder(taskId: string): ActiveServiceTaskRecord {
    const record = this.findWorkOrder(taskId);
    if (!record) {
      throw new Error(`Active task "${taskId}" not found in venue "${this.venueId}"`);
    }
    return record;
  }

  /** 这家店此刻手上未结的工单（本地已释放、等服务端取消确认的不算） */
  listWorkOrders(): readonly ActiveServiceTaskRecord[] {
    return this.runtime.listActiveTasks(this.venueId).filter((record) => !this.released.has(record.taskId));
  }

  getWorkOrder(taskId: string): ActiveServiceTaskRecord | undefined {
    return this.findWorkOrder(taskId);
  }

  /** 补记服务端签发回执带回的截止时刻（见 ServiceTaskRuntime.noteServerDeadline）；本地已释放的工单不再改 */
  noteWorkOrderExpiry(taskId: string, expiresAtServerMs: number): void {
    if (!this.findWorkOrder(taskId)) return;
    this.runtime.noteServerDeadline(taskId, expiresAtServerMs);
  }

  /**
   * 接单（59 号 §5.1「enter/start」行）：就是内核的 issueTask——营业中、岗位没过班次截止、按 commandId 幂等、
   * 资源按固定顺序申请。场所固定为宿主这家店。onRelease* 是场景真实的释放动作（租约结束、座位 / 工位释放、动作锁），
   * 由回滚协调器在逆序释放时调用。
   */
  async startWorkOrder(options: Omit<IssueTaskOptions, 'venueId'>): Promise<ActiveServiceTaskRecord> {
    this.assertLive();
    const record = await this.runtime.issueTask({ ...options, venueId: this.venueId });
    this.emit('issued', record.taskId);
    return record;
  }

  /**
   * 把一项真实的释放动作绑到工单的资源包上（租约结束、座位 / 工位释放、动作锁）。租约要凭 taskId 去申请，所以场景总是
   * 签发之后才拿得到句柄：这里允许事后绑，与签发时给的 onRelease* 依次执行。资源已经释放（或工单不存在）就立刻调用，
   * 不留悬挂的租约。
   */
  bindRelease(taskId: string, kind: HostLockKind, release: () => void): void {
    const bundle = this.runtime.resources.getBundle(taskId);
    const entry = bundle?.[kind];
    if (!bundle || !entry || entry.released || bundle.finalized) {
      release();
      return;
    }
    const previous = entry.release;
    entry.release = () => {
      previous();
      release();
    };
  }

  /**
   * 到位（§5.1「arrived」行）：顾客 / 员工真的走到了工位——有票的先把票确认到工位（called → serving；未叫号而工位空着
   * 也可以直接到），再 issued → active。未到达不服务：票还没到工位时内核拒绝推进。
   */
  confirmArrival(taskId: string, opts?: TaskGuardOptions): ActiveServiceTaskRecord {
    this.assertLive();
    this.requireWorkOrder(taskId);
    const ticket = this.openTicketOf(taskId);
    if (ticket && ticket.status !== 'serving') {
      if (ticket.status === 'waiting' && ticket.policy === 'physical_fifo' && ticket.arrivedAtVisibleMs === undefined) {
        this.queueManager.markArrived(this.venueId, ticket.ticketId);
      }
      this.queueManager.confirmArrival(this.venueId, ticket.ticketId);
    }
    const arrived = this.runtime.advanceStage(taskId, 'active', opts);
    this.emit('arrived', taskId);
    return arrived;
  }

  /** 记一步（§5.1「step」行）：只能按顺序、只能在 active 阶段；结算类步骤由 settleWorkOrder 办 */
  completeStep(taskId: string, stepId: string, opts?: TaskGuardOptions): ActiveServiceTaskRecord {
    this.assertLive();
    this.requireWorkOrder(taskId);
    const record = this.runtime.completeStep(taskId, stepId, opts);
    this.emit('step', taskId);
    return record;
  }

  /** 就绪（§5.1「ready」行）：所有「必做且不是结算」的步骤都完成了才允许；带 completedStepId 时先记这一步 */
  markReady(taskId: string, opts?: TaskGuardOptions & { readonly completedStepId?: string }): ActiveServiceTaskRecord {
    this.assertLive();
    this.requireWorkOrder(taskId);
    const record = this.runtime.advanceStage(taskId, 'ready', opts);
    this.emit('ready', taskId);
    return record;
  }

  /** 权威结算（§5.1「settling / settled」行）：只能从 ready；回执失败回到 ready，不伪造成功 */
  async settleWorkOrder(taskId: string, payload?: Readonly<Record<string, unknown>>, opts?: TaskGuardOptions): Promise<SettlementReceipt> {
    this.assertLive();
    this.requireWorkOrder(taskId);
    const receipt = await this.runtime.settleTask(taskId, payload, opts);
    this.closeTicketOf(taskId, 'completed');
    this.emit('settled', taskId);
    return receipt;
  }

  /** 不需要权威结算的业务从 ready 直接办结（四域都用不到；测试夹具场所用） */
  finishWorkOrder(taskId: string, opts?: TaskGuardOptions): ActiveServiceTaskRecord {
    this.assertLive();
    this.requireWorkOrder(taskId);
    const record = this.runtime.finishTask(taskId, opts);
    this.closeTicketOf(taskId, 'completed');
    this.emit('finished', taskId);
    return record;
  }

  /**
   * 取消 / 过期（§5.1「cancel / expire」行）：只能从未结阶段，已结算的只能结束展示（cancelled: false）。
   * 服务端拒绝或断网时：本地立刻按逆序释放（租约、预览、队列位、工位、动作锁），服务端那笔稍后重试取消，错误如实抛出。
   */
  async cancelWorkOrder(taskId: string, reason: HostCancelReason = 'cancelled', opts?: TaskGuardOptions): Promise<CancelOutcome> {
    this.assertLive();
    const record = this.findWorkOrder(taskId);
    if (!record) return { cancelled: false, stage: 'settled', reason };
    const target = reason === 'expired' ? 'expired' : 'cancelled';
    if (!canTransitionTask(record.authoritativeStage, target)) {
      return { cancelled: false, stage: record.authoritativeStage, reason };
    }
    try {
      const outcome = await this.runtime.cancelTask(taskId, reason, opts);
      if (outcome.cancelled) {
        this.closeTicketOf(taskId, target);
        this.emit(target, taskId, { reason });
      }
      return outcome;
    } catch (error) {
      this.releaseLocally(taskId, reason, error);
      throw error;
    }
  }

  // ───────────────────── 水合（补充 1） ─────────────────────

  /**
   * 进店 / 重连的答复：校准墙钟，并把答复里属于本店的未结工单逐个恢复。别的场所的工单由它们自己的宿主恢复；
   * 单个工单恢复不了（服务端时钟下已过期、业务没登记在目录里——比如公交乘车，它的站位不在大厅）只记在结果里，不抛错。
   */
  rehydrateFromVisit(visit: ShopVisitLike, opts: SceneRehydrateOptions = {}): RehydrateVisitResult {
    this.assertLive();
    const clock = this.syncFromVisit(visit);
    const tasks: RehydrateTaskOutcome[] = [];
    for (const task of visit.activeTasks ?? []) {
      if (task.venueId !== this.venueId) continue;
      const before = this.runtime.getActiveTask(task.taskId);
      try {
        const record = this.rehydrateFromServer(task, opts);
        tasks.push({ taskId: task.taskId, ok: true, record, reused: before !== undefined });
      } catch (error) {
        if (error instanceof RehydrateSkip) {
          tasks.push({ taskId: task.taskId, ok: false, reason: error.reason, message: error.message });
        } else {
          throw error;
        }
      }
    }
    return { clock, tasks };
  }

  /**
   * 恢复一张服务端未结的工单（issued / active / ready）：跳过签发，按权威阶段把顾客放回合法的等候 / 服务位置，
   * 绑上资源包，有排队流程的把票重新排进队列（等候：叫号计时重新约在可见时钟上；已在服务：票直接到工位）。
   * 手上已经有这张工单就原样返回，不会再排一张票。
   */
  rehydrateFromServer(task: ActiveTaskProjection | RehydrateTaskSnapshot, opts: SceneRehydrateOptions = {}): ActiveServiceTaskRecord {
    this.assertLive();
    const snapshot = this.snapshotOf(task, opts);
    const existing = this.runtime.getActiveTask(snapshot.taskId);
    if (existing) {
      // 手上已经有这张工单（含本地已释放、等服务端取消确认的那条）：原样返回，不再排票、不改它的资源包
      return existing;
    }
    if (this.serverClock.isTaskExpired(snapshot.expiresAtServerMs)) {
      throw new RehydrateSkip('expired', `Task "${snapshot.taskId}" is already expired on server wall clock`);
    }
    // 先排票再水合：票排不进（队满）时什么都不改；水合失败就把刚排的票撤掉
    const ticket = this.enqueueRehydratedTicket(snapshot);
    let record: ActiveServiceTaskRecord;
    try {
      record = this.runtime.rehydrateActiveTask(snapshot, opts);
    } catch (error) {
      if (ticket) this.queueManager.cancelTicket(this.venueId, ticket.ticketId);
      throw error;
    }
    if (ticket) this.placeRehydratedTicket(ticket, record.authoritativeStage);
    this.emit('rehydrated', record.taskId);
    return record;
  }

  private snapshotOf(task: ActiveTaskProjection | RehydrateTaskSnapshot, opts: SceneRehydrateOptions): RehydrateTaskSnapshot {
    if (task.venueId !== this.venueId) {
      throw new Error(`Cannot rehydrate task "${task.taskId}" for venue "${task.venueId}" into host for "${this.venueId}"`);
    }
    if (!isTaskProjection(task)) {
      return opts.previewAppearanceKeys && !task.previewAppearanceKeys ? { ...task, previewAppearanceKeys: opts.previewAppearanceKeys } : task;
    }
    const service = this.registry.getService(task.serviceId);
    if (!service) {
      throw new RehydrateSkip('unregistered_service', `Service "${task.serviceId}" of task "${task.taskId}" is not registered`);
    }
    const snapshot = snapshotFromActiveTask(task, this.venue, service);
    // 顾客业务（没有岗位要求的业务）的服务端投影不带顾客（shop_operations 没有这一列）：顾客就是这位角色，
    // 这样银行取号这类业务重载后票才能重新排进队列
    const customerIsPlayer = snapshot.customerId === undefined && service.actorRequirements.length === 0 && this.actorId !== undefined;
    return {
      ...snapshot,
      ...(customerIsPlayer ? { customerId: this.actorId } : {}),
      ...(opts.previewAppearanceKeys ? { previewAppearanceKeys: opts.previewAppearanceKeys } : {}),
    };
  }

  /** 有排队流程且服务对象明确的工单：在队列里重新排一张带 taskId 的票；没有顾客 / none 策略 / 队里已经有它的票就不排 */
  private enqueueRehydratedTicket(snapshot: RehydrateTaskSnapshot): QueueTicket | undefined {
    if (snapshot.customerId === undefined) return undefined;
    const service = this.registry.getService(snapshot.serviceId);
    if (!service) return undefined;
    const policy = service.queuePolicyId ?? this.venue.queuePolicy;
    if (policy === 'none') return undefined;
    if (this.openTicketOf(snapshot.taskId)) return undefined;
    const counterNo = service.metadata?.counterNo;
    return this.queueManager.enqueue({
      venueId: this.venueId,
      actorRef: snapshot.customerId,
      serviceId: snapshot.serviceId,
      policy,
      taskId: snapshot.taskId,
      ...(snapshot.sessionId !== undefined ? { sessionId: snapshot.sessionId } : {}),
      ...(typeof counterNo === 'number' ? { counterNo } : {}),
    });
  }

  /** 已在服务中（active / ready）的工单：顾客本来就在工位上，票直接跟过去；前一位还没走就留在队里，由运行层接着叫 */
  private placeRehydratedTicket(ticket: QueueTicket, stage: AuthoritativeTaskStage): void {
    if (stage === 'issued') return;
    let current = this.queueManager.getTicket(this.venueId, ticket.ticketId);
    if (!current || current.status === 'serving') return;
    if (current.status === 'waiting' && current.policy === 'physical_fifo' && current.arrivedAtVisibleMs === undefined) {
      this.queueManager.markArrived(this.venueId, ticket.ticketId);
      current = this.queueManager.getTicket(this.venueId, ticket.ticketId);
      if (!current || current.status === 'serving') return;
    }
    if (current.status === 'waiting' && this.stationTaken(current)) return;
    this.queueManager.confirmArrival(this.venueId, ticket.ticketId);
  }

  /** 一张还没叫的票要去的工位上是否有人（叫号 / 服务中的票占着它）：有人在就不能直接到工位 */
  private stationTaken(ticket: QueueTicket): boolean {
    const station =
      ticket.stationRef ?? this.venue.serviceStationIds?.[Math.max(0, (ticket.counterNo ?? 1) - 1)] ?? this.venue.serviceAnchorId;
    return (this.queueManager.occupancy(this.venueId)[station]?.length ?? 0) > 0;
  }

  // ───────────────────── 打烊 / 被接管 ─────────────────────

  /**
   * 这家店的营业会话到此为止（打烊 / 切换角色 / 退出 / 被接管）：本地按逆序释放全部未结工单的预览效果与占用
   * （外观先还原——绝不让居民顶着半成品妆发回小镇——再退钱、取出商品，再逆序释放动作锁、工位、队列位、租约），
   * 清掉这家店的队列；不调服务端取消——服务端任务按既有政策保留（下次进店水合）或由服务端自己过期。
   * 关掉之后不能再接单 / 水合；已有的工单都不能再推进。重复调用无效。
   */
  close(reason: HostCloseReason): void {
    if (this.disposed || this.closeReason !== null) return;
    this.closeReason = reason;
    for (const record of this.runtime.listActiveTasks(this.venueId)) {
      this.runtime.resources.rollbackTaskResources(record.taskId, reason);
      this.released.add(record.taskId);
      this.pendingCancels.delete(record.taskId);
      this.emit('released', record.taskId, { reason });
    }
    // 只清内存态与队列：资源包上面已经按 reason 定稿，这里不会再按 scene_exit 记一遍
    this.runtime.simulateSceneExit(this.venueId);
    this.emit('closed');
  }

  /**
   * 主动卸载本宿主（不会销毁外部共享的 SceneScope，仅触发本宿主的离场回滚与监听解绑）。
   */
  dispose(): void {
    this.detachVisibility();
    this.detachExit();
  }

  // ───────────────────── 内部：票、清扫、重试 ─────────────────────

  /** 工单此刻未结的票：签发时内核挂上的那张，或水合时按 taskId 重排的那张 */
  openTicketOf(taskId: string): QueueTicket | undefined {
    const record = this.runtime.getActiveTask(taskId);
    const linked = record?.queueTicketId !== undefined ? this.queueManager.getTicket(this.venueId, record.queueTicketId) : undefined;
    if (linked && isOpenQueueTicketStatus(linked.status)) return linked;
    return this.queueManager.listTickets(this.venueId).find((ticket) => ticket.taskId === taskId && isOpenQueueTicketStatus(ticket.status));
  }

  private closeTicketOf(taskId: string, terminal: 'completed' | 'cancelled' | 'expired'): void {
    const ticket = this.openTicketOf(taskId);
    if (ticket) this.queueManager.finishTicket(this.venueId, ticket.ticketId, terminal);
  }

  /** 水合计票的工单已经不在了（场景直接用了记录上的 safeCancel）：票撤掉，不占着队列位 / 工位 */
  private retireOrphanTickets(): void {
    for (const ticket of this.queueManager.listTickets(this.venueId)) {
      if (ticket.taskId !== undefined && isOpenQueueTicketStatus(ticket.status) && this.runtime.getActiveTask(ticket.taskId) === undefined) {
        this.queueManager.finishTicket(this.venueId, ticket.ticketId, 'cancelled');
      }
    }
  }

  private hasOpenBusiness(): boolean {
    return this.runtime.listActiveTasks(this.venueId).length > 0 || this.queueManager.listTickets(this.venueId).some((ticket) => isOpenQueueTicketStatus(ticket.status));
  }

  /**
   * 服务端时钟到了截止时刻的工单按过期处理（§5.1「expire」行）。先在本地按逆序释放——过期是未结算终态，孩子这边
   * 立刻看到座位 / 柜台空出来——再让内核向适配器确认取消；确认不回来（断网 / 被拒）的稍后重试。上一次清扫还没回来就不重复发。
   */
  private sweepExpired(): void {
    if (this.sweepInFlight) return;
    const expired = this.listWorkOrders().filter((record) => this.serverClock.isTaskExpired(record.expiresAtServerMs));
    if (expired.length === 0) return;
    this.sweepInFlight = true;
    for (const record of expired) this.runtime.resources.rollbackTaskResources(record.taskId, 'expired');
    void this.runtime
      .sweepExpiredTasks()
      .then(() => {
        for (const record of expired) {
          this.closeTicketOf(record.taskId, 'expired');
          this.emit('expired', record.taskId, { reason: 'expired' });
        }
      })
      .catch((error: unknown) => {
        for (const record of expired) this.releaseLocally(record.taskId, 'expired', error);
      })
      .finally(() => {
        this.sweepInFlight = false;
      });
  }

  /**
   * 服务端的取消没确认：本地已经释放了，票撤掉。断网 / 5xx 稍后重试（重试耗尽就留着：内核里那条记录不再推进，切图时清掉）；
   * 服务端明确拒绝（4xx：那笔已经不在了、或这位角色已被接管）就不重试——以服务端为准。
   */
  private releaseLocally(taskId: string, reason: HostCancelReason, error: unknown): void {
    this.runtime.resources.rollbackTaskResources(taskId, reason);
    this.closeTicketOf(taskId, reason === 'expired' ? 'expired' : 'cancelled');
    this.released.add(taskId);
    if (!isDefinitiveRejection(error)) {
      this.pendingCancels.set(taskId, { reason, dueAtServerMs: this.serverClock.nowMs() + CANCEL_RETRY_MS, attempts: 0 });
    }
    this.emit('released', taskId, { reason, error });
  }

  private retryPendingCancels(): void {
    if (this.pendingCancels.size === 0) return;
    const now = this.serverClock.nowMs();
    for (const [taskId, pending] of this.pendingCancels) {
      if (pending.attempts >= CANCEL_RETRY_LIMIT) {
        this.pendingCancels.delete(taskId);
        continue;
      }
      if (now < pending.dueAtServerMs) continue;
      pending.attempts += 1;
      pending.dueAtServerMs = now + CANCEL_RETRY_MS;
      const target = pending.reason === 'expired' ? 'expired' : 'cancelled';
      void this.runtime
        .cancelTask(taskId, pending.reason)
        .then((outcome) => {
          if (!outcome.cancelled) return;
          this.pendingCancels.delete(taskId);
          this.released.delete(taskId);
          this.closeTicketOf(taskId, target);
          this.emit(target, taskId, { reason: pending.reason });
        })
        .catch(() => undefined);
    }
  }
}

export function createSceneServiceHost(options: SceneServiceHostOptions): SceneServiceHost {
  return new SceneServiceHost(options);
}
