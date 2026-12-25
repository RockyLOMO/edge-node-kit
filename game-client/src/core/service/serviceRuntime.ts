/**
 * 59 号方案（V1）：统一服务运行层——ServiceRegistry / QueueManager / ServiceTaskRuntime。
 *
 * 纯内核：不 import DOM、场景、NPC、网络。场景（ui/scene/serviceRuntime.ts 的 SceneServiceHost）负责驱动可见时钟、
 * 把真实的到达 / 走位 / 结算网关接到这里；这里只认事件与守卫。
 *
 * - ServiceRegistry：注册场所定义、服务定义与权威结算适配器；注册时自检（站位都在 stationRefs 里、步骤 / 转换表合法），
 *   生产模式严格拒绝未注册或无权威 adapter 的服务；不需要权威结算的业务（图书借阅）可以没有 adapter；
 * - QueueManager：ticketed / single_customer / physical_fifo / none / appointment 五种队列策略的纯状态机——
 *   叫号 / 过号 / 重叫 / 双柜台 / 物理排队位 / 到位才接待；叫号与过号的截止都约在 VisibleScopeClock 上（页面隐藏即冻结）；
 * - ServiceTaskRuntime：显式转换表（TASK_TRANSITIONS）+ 守卫的工单内核：只能走到下一阶段、settle 只能从 ready、
 *   签发按 commandId 幂等、没有顾客的工单可以不排队、结算后发布既有领域事件（JobCompleted / ItemPurchased），
 *   以及补充 1 的活跃工单水合 rehydrateActiveTask。
 */
import { isOpenTaskStage } from '../../../../shared/service/service-contracts';
import type {
  AuthoritativeTaskStage,
  ClientDisplayStage,
  OpenAuthoritativeTaskStage,
  QueuePolicyId,
  QueueTicket,
  RehydrateTaskSnapshot,
  ServiceDefinition,
  ServiceSettlementAdapter,
  ServiceStepSpec,
  SettlementReceipt,
  VenueDefinition,
  WorkflowCommandRef,
} from './contracts';
import {
  isOpenQueueTicketStatus,
  QUEUE_POLICY_IDS,
  SERVICE_STEP_KINDS,
  SERVICE_WORKFLOW_IDS,
  type TerminalQueueTicketStatus,
} from './contracts';
import type { CommittedDomainEvent, DomainEventBus } from '../domainEvents';
import { domainEvents } from '../domainEvents';
import { ServerWallClock, VisibleScopeClock, type ScheduledTimerHandle } from './serviceClocks';
import {
  ServiceResourceCoordinator,
  type RollbackReason,
  type TaskResourceBundle,
} from './serviceRollback';

export type RuntimeEnvironmentMode = 'production' | 'test';

// ───────────────────── 注册表 ─────────────────────

/**
 * 场所定义自检：三个常用站位都必须是 stationRefs 里的真实设施；人员资格策略不能为空。返回问题清单（空 = 合法）。
 * 注册时必须为空——「非法 anchor = 0」在这里守，而不是等场景跑起来才发现站位不存在。
 */
export function validateVenueDefinition(venue: VenueDefinition): readonly string[] {
  const problems: string[] = [];
  const ids = new Set(venue.stationRefs.map((ref) => ref.entityId));
  if (typeof venue.venueId !== 'string' || venue.venueId.length === 0) problems.push('场所缺少 venueId');
  if (typeof venue.participantPolicyId !== 'string' || venue.participantPolicyId.length === 0) {
    problems.push(`场所 "${venue.venueId}" 缺少人员资格策略 participantPolicyId`);
  }
  if (!QUEUE_POLICY_IDS.includes(venue.queuePolicy)) problems.push(`场所 "${venue.venueId}" 的队列策略 "${String(venue.queuePolicy)}" 不存在`);
  for (const [purpose, id] of [
    ['waitingAnchorId', venue.waitingAnchorId],
    ['serviceAnchorId', venue.serviceAnchorId],
    ['exitAnchorId', venue.exitAnchorId],
  ] as const) {
    if (id !== undefined && !ids.has(id)) problems.push(`场所 "${venue.venueId}" 的 ${purpose} "${id}" 不在它的 stationRefs 里`);
  }
  if (venue.mapId !== undefined) {
    for (const ref of venue.stationRefs) {
      if (ref.mapId !== venue.mapId) problems.push(`场所 "${venue.venueId}" 的站位 "${ref.entityId}" 不在它的地图 ${venue.mapId} 上`);
    }
  }
  return problems;
}

/** 服务定义自检：步骤非空且种类合法、核验器齐全、工位是本场所的真实设施、转换表存在、需要权威结算的业务指向本场所的结算适配器 */
export function validateServiceDefinition(service: ServiceDefinition, venue: VenueDefinition): readonly string[] {
  const problems: string[] = [];
  const what = `业务 "${service.serviceId}"`;
  const stationIds = new Set(venue.stationRefs.map((ref) => ref.entityId));
  if (service.venueId !== venue.venueId) problems.push(`${what} 登记在别的场所 "${service.venueId}"`);
  if (service.steps.length === 0) problems.push(`${what} 没有步骤`);
  for (const step of service.steps) {
    if (!SERVICE_STEP_KINDS.includes(step.kind)) problems.push(`${what} 的步骤 "${step.stepId}" 的种类 "${String(step.kind)}" 不合法`);
    if (typeof step.verificationId !== 'string' || step.verificationId.length === 0) problems.push(`${what} 的步骤 "${step.stepId}" 缺少核验器 verificationId`);
    if (!stationIds.has(step.stationKind)) problems.push(`${what} 的步骤 "${step.stepId}" 的工位 "${step.stationKind}" 不在场所 "${venue.venueId}" 的 stationRefs 里`);
    if (step.anchor !== undefined && step.anchor.entityId !== step.stationKind) {
      problems.push(`${what} 的步骤 "${step.stepId}" 的锚点不是它的工位 "${step.stationKind}" 上的`);
    }
    if (step.anchor !== undefined && venue.mapId !== undefined && step.anchor.mapId !== venue.mapId) {
      problems.push(`${what} 的步骤 "${step.stepId}" 的锚点不在场所 "${venue.venueId}" 的地图上`);
    }
  }
  if (!SERVICE_WORKFLOW_IDS.includes(service.workflowId)) problems.push(`${what} 的转换表 "${String(service.workflowId)}" 不存在`);
  if (service.queuePolicyId !== undefined && !QUEUE_POLICY_IDS.includes(service.queuePolicyId)) {
    problems.push(`${what} 的队列策略 "${String(service.queuePolicyId)}" 不存在`);
  }
  if (service.requiresSettlementAuthority && service.settlementAdapterId !== venue.venueId) {
    problems.push(`${what} 需要权威结算，却指向 "${String(service.settlementAdapterId)}" 的结算适配器`);
  }
  if (!service.requiresSettlementAuthority && service.settlementAdapterId !== undefined) {
    problems.push(`${what} 不需要权威结算却指定了结算适配器`);
  }
  return problems;
}

export class ServiceRegistry {
  private readonly mode: RuntimeEnvironmentMode;
  private readonly venues = new Map<string, VenueDefinition>();
  private readonly services = new Map<string, ServiceDefinition>();
  private readonly adapters = new Map<string, ServiceSettlementAdapter>();

  constructor(mode: RuntimeEnvironmentMode = 'production') {
    this.mode = mode;
  }

  getMode(): RuntimeEnvironmentMode {
    return this.mode;
  }

  /** 登记场所：定义不自检通过就不登记 */
  registerVenue(venue: VenueDefinition): void {
    const problems = validateVenueDefinition(venue);
    if (problems.length > 0) throw new Error(`Invalid venue definition "${venue.venueId}":\n- ${problems.join('\n- ')}`);
    this.venues.set(venue.venueId, venue);
  }

  registerService(service: ServiceDefinition): void {
    const venue = this.venues.get(service.venueId);
    if (!venue) {
      throw new Error(
        `Cannot register service "${service.serviceId}": venue "${service.venueId}" is not registered`,
      );
    }
    const problems = validateServiceDefinition(service, venue);
    if (problems.length > 0) throw new Error(`Invalid service definition "${service.serviceId}":\n- ${problems.join('\n- ')}`);
    this.services.set(service.serviceId, service);
  }

  registerSettlementAdapter(adapter: ServiceSettlementAdapter): void {
    if (this.mode === 'production' && !adapter.isAuthoritative) {
      throw new Error(
        `Production mode rejects non-authoritative settlement adapter "${adapter.adapterId}" for venue "${adapter.venueId}"`,
      );
    }
    this.adapters.set(adapter.venueId, adapter);
  }

  getVenue(venueId: string): VenueDefinition | undefined {
    return this.venues.get(venueId);
  }

  getService(serviceId: string): ServiceDefinition | undefined {
    return this.services.get(serviceId);
  }

  getSettlementAdapter(venueId: string): ServiceSettlementAdapter | undefined {
    return this.adapters.get(venueId);
  }

  /**
   * 解析一项可执行的业务：场所、业务、结算适配器。
   * 需要权威结算的业务必须有适配器（生产模式还要求权威）；不需要权威结算的业务 adapter 可以为 null——运行层不会向它要结算。
   */
  resolveExecutable(venueId: string, serviceId: string): {
    venue: VenueDefinition;
    service: ServiceDefinition;
    adapter: ServiceSettlementAdapter | null;
  } {
    const venue = this.venues.get(venueId);
    if (!venue) {
      throw new Error(`Unregistered venue: "${venueId}"`);
    }
    const service = this.services.get(serviceId);
    if (!service || service.venueId !== venueId) {
      throw new Error(`Unregistered service "${serviceId}" for venue "${venueId}"`);
    }
    if (!service.requiresSettlementAuthority) {
      return { venue, service, adapter: this.adapters.get(venueId) ?? null };
    }
    const adapter = this.adapters.get(venueId);
    if (!adapter) {
      throw new Error(
        `Missing settlement adapter for venue "${venueId}" (service "${serviceId}")`,
      );
    }
    if (this.mode === 'production' && !adapter.isAuthoritative) {
      throw new Error(
        `Production mode requires an authoritative settlement adapter for service "${serviceId}"`,
      );
    }
    return { venue, service, adapter };
  }
}

// ───────────────────── 队列 ─────────────────────

/** 队列计时（全部是可见时钟上的毫秒；省略 = 不设） */
export interface QueueTiming {
  /** 取号 / 入队后多久叫号（银行取号后 2200ms 叫号） */
  readonly callDelayMs?: number;
  /** 叫号后多久没到工位算过号（银行 35000ms）；不设 = 永不过号 */
  readonly missTimeoutMs?: number;
  /** 前一位办完 / 离开后多久再叫下一位（公交 500ms 离场缓冲；银行 / 单顾客 immediate = 0） */
  readonly nextCallDelayMs?: number;
}

export interface QueueVenueConfig {
  readonly venueId: string;
  readonly policy: QueuePolicyId;
  readonly timing?: QueueTiming;
  /** 物理队列的排队位（队首在前）；容量 = 个数，满了再入队就抛 QueueFullError */
  readonly queueSpotIds?: readonly string[];
  /** 叫号后去的工位：柜台 / 服务椅。ticketed 票的 counterNo = n 对应第 n 个（从 1 数）；其它策略用第一个 */
  readonly serviceStationIds?: readonly string[];
}

export type QueueEventType =
  | 'enqueued'
  | 'called'
  | 'served'
  | 'completed'
  | 'missed'
  | 'recalled'
  | 'cancelled'
  | 'expired'
  | 'moved';

export interface QueueEvent {
  readonly type: QueueEventType;
  readonly venueId: string;
  readonly ticket: QueueTicket;
}

export type QueueEventListener = (event: QueueEvent) => void;

/** 队伍满了：不再生成访客（容量就是排队位的个数） */
export class QueueFullError extends Error {
  readonly venueId: string;
  constructor(venueId: string, capacity: number) {
    super(`Queue for venue "${venueId}" is full (${capacity} spots)`);
    this.name = 'QueueFullError';
    this.venueId = venueId;
  }
}

export interface EnqueueInput {
  readonly venueId: string;
  readonly actorRef: string;
  readonly serviceId: string;
  readonly policy: QueuePolicyId;
  readonly taskId?: string;
  readonly sessionId?: string;
  /** 取号机分到的柜台（1 起）；省略 = 第一个工位 */
  readonly counterNo?: number;
  /** appointment：预约的时间窗（可见时钟）；只在测试夹具里用 */
  readonly window?: { readonly startVisibleMs: number; readonly endVisibleMs: number };
}

function serviceStationOf(config: QueueVenueConfig, counterNo: number | undefined): string | undefined {
  return config.serviceStationIds?.[Math.max(0, (counterNo ?? 1) - 1)] ?? config.serviceStationIds?.[0];
}

function finiteMeta(meta: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = meta[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * 场所定义 → 队列配置：策略、排队位、叫号后去的工位，计时读场所 metadata 的 callDelayMs / missTimeoutMs / departureBufferMs
 * （四大场所填的就是 VISIBLE_TIMING_PRESETS 的值）。运行层在第一次用到这家店的队列时自动登记。
 */
export function queueConfigOfVenue(venue: VenueDefinition): QueueVenueConfig {
  const meta = venue.metadata ?? {};
  const callDelayMs = finiteMeta(meta, 'callDelayMs');
  const missTimeoutMs = finiteMeta(meta, 'missTimeoutMs');
  const nextCallDelayMs = finiteMeta(meta, 'departureBufferMs');
  return {
    venueId: venue.venueId,
    policy: venue.queuePolicy,
    ...(callDelayMs !== undefined || missTimeoutMs !== undefined || nextCallDelayMs !== undefined
      ? {
          timing: {
            ...(callDelayMs !== undefined ? { callDelayMs } : {}),
            ...(missTimeoutMs !== undefined ? { missTimeoutMs } : {}),
            ...(nextCallDelayMs !== undefined ? { nextCallDelayMs } : {}),
          },
        }
      : {}),
    ...(venue.queueSpotIds !== undefined && venue.queueSpotIds.length > 0 ? { queueSpotIds: venue.queueSpotIds } : {}),
    serviceStationIds: venue.serviceStationIds ?? [venue.serviceAnchorId],
  };
}

/**
 * 队列纯状态机（59 号 §4.2）。每张票同一时刻最多占一个站位（stationRef）：取号后在等候区不算占工位，
 * 叫号后占柜台 / 服务椅，物理队列里占自己的排队位；到工位（confirmArrival）才开始服务。
 * 所有截止都约在 VisibleScopeClock 上：页面隐藏 / 锁屏时冻结，恢复后不会重复叫号。
 */
export class QueueManager {
  private readonly visibleClock: VisibleScopeClock;
  private readonly ticketsByVenue = new Map<string, QueueTicket[]>();
  private readonly seqByVenue = new Map<string, number>();
  private readonly configs = new Map<string, QueueVenueConfig>();
  private readonly timers = new Map<string, ScheduledTimerHandle>();
  private readonly listeners = new Set<QueueEventListener>();

  constructor(visibleClock: VisibleScopeClock) {
    this.visibleClock = visibleClock;
  }

  /** 登记一家场所的队列配置（策略、计时、排队位、工位）；同一家重复登记以最后一次为准 */
  configureVenue(config: QueueVenueConfig): void {
    this.configs.set(config.venueId, config);
  }

  on(listener: QueueEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(type: QueueEventType, ticket: QueueTicket): void {
    const event: QueueEvent = { type, venueId: ticket.venueId, ticket };
    for (const listener of [...this.listeners]) listener(event);
  }

  private configOf(venueId: string, policy: QueuePolicyId): QueueVenueConfig {
    const configured = this.configs.get(venueId);
    if (configured) {
      // 队列配置按场所登记：入队时的策略必须与登记的一致，否则计时会张冠李戴（单顾客的票借到银行的 35 秒过号）
      if (configured.policy !== policy) {
        throw new Error(`Queue policy mismatch for venue "${venueId}": configured "${configured.policy}", asked "${policy}"`);
      }
      return configured;
    }
    // 没登记过的场所：只用入队时给的策略，没有计时 / 排队位 / 工位
    return { venueId, policy };
  }

  private openTickets(venueId: string): QueueTicket[] {
    return (this.ticketsByVenue.get(venueId) ?? []).filter((t) => isOpenQueueTicketStatus(t.status));
  }

  /** 某个工位上是否有正在被叫 / 正在服务的人（等候区与排队位不算） */
  private stationBusy(venueId: string, stationRef: string | undefined): boolean {
    if (stationRef === undefined) return false;
    return this.openTickets(venueId).some((t) => t.stationRef === stationRef && (t.status === 'called' || t.status === 'serving'));
  }

  /** 约一个计时器（同一个键重复约就替换旧的）。延迟为 0 时可能当场就触发——触发过的不再留在表里 */
  private setTimer(key: string, delayMs: number, cb: () => void): void {
    this.cancelTimer(key);
    let fired = false;
    const handle = this.visibleClock.scheduleAfter(Math.max(0, delayMs), () => {
      fired = true;
      this.timers.delete(key);
      cb();
    });
    if (!fired) this.timers.set(key, handle);
  }

  private cancelTimer(key: string): void {
    const handle = this.timers.get(key);
    if (handle) {
      handle.cancel();
      this.timers.delete(key);
    }
  }

  /** 某张票的叫号 / 过号 / 预约窗计时器 */
  private cancelTicketTimers(venueId: string, ticketId: string): void {
    for (const prefix of ['call', 'miss', 'window', 'window-end']) this.cancelTimer(`${prefix}:${venueId}:${ticketId}`);
  }

  /**
   * 入队。按策略：
   * - none：立刻视为在工位上（serving），不排计时；
   * - single_customer：前面还有人就 waiting（不抛错），前一位办完后按 nextCallDelayMs 叫号；
   * - ticketed：waiting，按 callDelayMs 叫号；柜台有人就等柜台空出来；
   * - physical_fifo：waiting，占一个排队位（满了抛 QueueFullError），走到位（markArrived）且排到队首才被叫；
   * - appointment：waiting，只在预约窗口内会被叫；窗口过了还没叫就过期。
   */
  enqueue(input: EnqueueInput): QueueTicket {
    const list = this.ticketsByVenue.get(input.venueId) ?? [];
    this.ticketsByVenue.set(input.venueId, list);
    const config = this.configOf(input.venueId, input.policy);
    const open = this.openTickets(input.venueId);
    const now = this.visibleClock.elapsedMs();

    if (input.policy === 'physical_fifo') {
      const spots = config.queueSpotIds ?? [];
      if (spots.length === 0) throw new Error(`Queue policy "physical_fifo" for venue "${input.venueId}" needs queueSpotIds`);
      if (open.length >= spots.length) throw new QueueFullError(input.venueId, spots.length);
    }

    const nextSeq = (this.seqByVenue.get(input.venueId) ?? 0) + 1;
    this.seqByVenue.set(input.venueId, nextSeq);
    const serviceStation = serviceStationOf(config, input.counterNo);

    const ticket: QueueTicket = {
      ticketId: `${input.venueId}-q-${nextSeq}`,
      ticketNumber: nextSeq,
      venueId: input.venueId,
      serviceId: input.serviceId,
      actorRef: input.actorRef,
      policy: input.policy,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.counterNo !== undefined ? { counterNo: input.counterNo } : {}),
      status: 'waiting',
      enqueuedAtVisibleMs: now,
    };

    if (input.policy === 'none') {
      ticket.status = 'serving';
      ticket.servingAtVisibleMs = now;
      if (serviceStation !== undefined) ticket.stationRef = serviceStation;
      list.push(ticket);
      this.emit('served', ticket);
      return ticket;
    }

    if (input.policy === 'physical_fifo') {
      ticket.spotIndex = open.length;
      const spot = config.queueSpotIds?.[ticket.spotIndex];
      if (spot !== undefined) ticket.stationRef = spot;
    }
    list.push(ticket);
    this.emit('enqueued', ticket);

    if (input.policy === 'appointment') {
      const window = input.window;
      if (!window) throw new Error('Queue policy "appointment" needs a time window');
      if (now >= window.endVisibleMs) {
        return this.expireTicket(input.venueId, ticket.ticketId);
      }
      if (now < window.startVisibleMs) {
        this.setTimer(`window:${input.venueId}:${ticket.ticketId}`, window.startVisibleMs - now, () => this.tryCall(input.venueId, ticket.ticketId));
      } else {
        this.tryCall(input.venueId, ticket.ticketId);
      }
      // 窗口关了还没开始服务（等候中、或叫了没到）就过期，把位置让出来
      this.setTimer(`window-end:${input.venueId}:${ticket.ticketId}`, window.endVisibleMs - now, () => {
        const current = this.requireTicket(input.venueId, ticket.ticketId);
        if (isOpenQueueTicketStatus(current.status)) this.finishTicket(input.venueId, ticket.ticketId, 'expired');
      });
      return ticket;
    }

    const callDelay = config.timing?.callDelayMs ?? 0;
    if (input.policy === 'ticketed' || input.policy === 'single_customer') {
      this.setTimer(`call:${input.venueId}:${ticket.ticketId}`, callDelay, () => this.tryCall(input.venueId, ticket.ticketId));
    }
    return ticket;
  }

  /** 物理队列：顾客走到了自己的排队位（队首到位才接待）；到自己的位且排到队首、柜台空着就立刻被叫 */
  markArrived(venueId: string, ticketId: string): QueueTicket {
    const ticket = this.requireTicket(venueId, ticketId);
    if (ticket.policy !== 'physical_fifo') throw new Error(`Queue policy "${ticket.policy}" has no walking arrival`);
    if (!isOpenQueueTicketStatus(ticket.status)) throw new Error(`Ticket "${ticketId}" is already ${ticket.status}`);
    if (ticket.arrivedAtVisibleMs === undefined) {
      ticket.arrivedAtVisibleMs = this.visibleClock.elapsedMs();
      if (ticket.spotIndex === 0 && !this.openTickets(venueId).some((t) => t.status === 'called' || t.status === 'serving')) {
        this.tryCall(venueId, ticketId);
      }
    }
    return ticket;
  }

  /** 叫号（场景在柜台空出来时调用）：按策略挑下一张能叫的票；没有返回 undefined */
  callNext(venueId: string, opts?: { readonly counterNo?: number }): QueueTicket | undefined {
    const waiting = this.openTickets(venueId).filter((t) => t.status === 'waiting' && (opts?.counterNo === undefined || t.counterNo === opts.counterNo));
    for (const ticket of waiting) {
      if (this.tryCall(venueId, ticket.ticketId)) return this.requireTicket(venueId, ticket.ticketId);
    }
    return undefined;
  }

  /**
   * 试着叫一张票：柜台 / 工位空着、物理队列要排到队首且已到位。叫到了返回 true。
   * 叫号时记 callDeadlineVisibleMs（§4.2 callDeadline）并约过号计时。
   */
  private tryCall(venueId: string, ticketId: string): boolean {
    const ticket = this.requireTicket(venueId, ticketId);
    if (ticket.status !== 'waiting') return false;
    const config = this.configOf(venueId, ticket.policy);
    const serviceStation = serviceStationOf(config, ticket.counterNo);
    if (ticket.policy === 'physical_fifo') {
      if (this.openTickets(venueId).some((t) => t.status === 'called' || t.status === 'serving')) return false;
      if (ticket.spotIndex !== 0 || ticket.arrivedAtVisibleMs === undefined) return false;
    } else if (this.stationBusy(venueId, serviceStation)) {
      return false;
    }
    this.cancelTimer(`call:${venueId}:${ticketId}`);
    this.cancelTimer(`window:${venueId}:${ticketId}`);
    ticket.status = 'called';
    ticket.calledAtVisibleMs = this.visibleClock.elapsedMs();
    if (serviceStation !== undefined) ticket.stationRef = serviceStation;
    const missTimeout = config.timing?.missTimeoutMs;
    if (missTimeout !== undefined && missTimeout > 0) {
      ticket.callDeadlineVisibleMs = ticket.calledAtVisibleMs + missTimeout;
      this.setTimer(`miss:${venueId}:${ticketId}`, missTimeout, () => {
        const current = this.requireTicket(venueId, ticketId);
        if (current.status === 'called') this.finishTicket(venueId, ticketId, 'missed');
      });
    }
    this.emit('called', ticket);
    return true;
  }

  /** 到了工位（柜员 / 理发师面前、坐下）：called → serving，过号计时取消；同一张票只能占它叫号时那个工位 */
  confirmArrival(venueId: string, ticketId: string): QueueTicket {
    const ticket = this.requireTicket(venueId, ticketId);
    if (!isOpenQueueTicketStatus(ticket.status)) {
      throw new Error(`Ticket "${ticketId}" is already ${ticket.status}`);
    }
    if (ticket.status === 'waiting') {
      if (ticket.policy === 'physical_fifo') throw new Error(`Ticket "${ticketId}" has not been called yet (queue head must be called first)`);
      // 没叫号就直奔工位：工位必须空着（单顾客 / 柜台都不能同时站两个人）
      const config = this.configOf(venueId, ticket.policy);
      const station = ticket.stationRef ?? serviceStationOf(config, ticket.counterNo);
      if (this.stationBusy(venueId, station)) throw new Error(`Station "${String(station)}" is busy; ticket "${ticketId}" must wait to be called`);
      if (ticket.stationRef === undefined && station !== undefined) ticket.stationRef = station;
    }
    this.cancelTicketTimers(venueId, ticketId);
    ticket.status = 'serving';
    ticket.servingAtVisibleMs = this.visibleClock.elapsedMs();
    delete ticket.callDeadlineVisibleMs;
    this.emit('served', ticket);
    return ticket;
  }

  /** 过号重叫：工位空着就立刻再叫一次（重新计过号）；工位还有人就回到队首等候，空出来自动叫 */
  recall(venueId: string, ticketId: string): QueueTicket {
    const ticket = this.requireTicket(venueId, ticketId);
    if (ticket.status !== 'missed') throw new Error(`Only missed tickets can be recalled (ticket "${ticketId}" is ${ticket.status})`);
    ticket.status = 'waiting';
    ticket.finishedAtVisibleMs = undefined;
    // 重叫的票排在所有等候的票前面：把同场所其它 waiting 票的入队时刻整体后移一位做不到（时刻不可改），所以用 recallRank
    ticket.recalledAtVisibleMs = this.visibleClock.elapsedMs();
    const config = this.configOf(venueId, ticket.policy);
    if (ticket.policy === 'physical_fifo') {
      const open = this.openTickets(venueId).filter((t) => t !== ticket).sort((a, b) => (a.spotIndex ?? 0) - (b.spotIndex ?? 0));
      ticket.spotIndex = 0;
      const spot = config.queueSpotIds?.[0];
      if (spot !== undefined) ticket.stationRef = spot;
      open.forEach((other, index) => {
        other.spotIndex = index + 1;
        const otherSpot = config.queueSpotIds?.[index + 1];
        if (otherSpot !== undefined && other.status === 'waiting') other.stationRef = otherSpot;
        this.emit('moved', other);
      });
    }
    this.emit('recalled', ticket);
    if (ticket.policy !== 'physical_fifo') this.setTimer(`call:${venueId}:${ticketId}`, 0, () => this.tryCall(venueId, ticketId));
    return ticket;
  }

  /** 办完 / 取消 / 过期 / 过号：从任一未结状态进入终态，离开工位（等候中的票本来就不占工位）；后面等着的按策略接着叫 */
  finishTicket(venueId: string, ticketId: string, terminal: TerminalQueueTicketStatus): QueueTicket {
    const ticket = this.requireTicket(venueId, ticketId);
    if (!isOpenQueueTicketStatus(ticket.status)) {
      throw new Error(`Ticket "${ticketId}" is already ${ticket.status}`);
    }
    this.cancelTicketTimers(venueId, ticketId);
    this.leaveStation(ticket);
    ticket.status = terminal;
    ticket.finishedAtVisibleMs = this.visibleClock.elapsedMs();
    delete ticket.callDeadlineVisibleMs;
    this.emit(terminal, ticket);
    if (ticket.policy === 'physical_fifo') this.shiftQueue(venueId);
    this.scheduleNextCall(venueId, ticket.policy, ticket.policy === 'ticketed' ? ticket.counterNo : undefined);
    return ticket;
  }

  cancelTicket(venueId: string, ticketId: string): QueueTicket {
    return this.finishTicket(venueId, ticketId, 'cancelled');
  }

  private expireTicket(venueId: string, ticketId: string): QueueTicket {
    const ticket = this.requireTicket(venueId, ticketId);
    if (!isOpenQueueTicketStatus(ticket.status)) return ticket;
    this.cancelTicketTimers(venueId, ticketId);
    this.leaveStation(ticket);
    ticket.status = 'expired';
    ticket.finishedAtVisibleMs = this.visibleClock.elapsedMs();
    delete ticket.callDeadlineVisibleMs;
    this.emit('expired', ticket);
    this.scheduleNextCall(venueId, ticket.policy, ticket.policy === 'ticketed' ? ticket.counterNo : undefined);
    return ticket;
  }

  /** 被叫到 / 正在服务的人离开了柜台：工位让出来（物理队列里等候的人还站在自己的排队位上，不动） */
  private leaveStation(ticket: QueueTicket): void {
    if (ticket.status === 'called' || ticket.status === 'serving') delete ticket.stationRef;
  }

  /** 前一位办完后，把下一位叫上来：按策略等 nextCallDelayMs（公交离场缓冲），并且只叫重叫优先、再按等候顺序 */
  private scheduleNextCall(venueId: string, policy: QueuePolicyId, counterNo: number | undefined): void {
    const config = this.configOf(venueId, policy);
    const candidates = this.openTickets(venueId).filter((t) => t.status === 'waiting' && (counterNo === undefined || t.counterNo === counterNo));
    const key = `next:${venueId}:${counterNo ?? 'any'}`;
    // 已经没人在等：之前约好的「下一位」计时器撤掉，清场后不留计时器
    if (candidates.length === 0) {
      this.cancelTimer(key);
      return;
    }
    if (this.timers.has(key)) return;
    this.setTimer(key, config.timing?.nextCallDelayMs ?? 0, () => {
      // 重叫的票排在最前，其余按入队先后
      const ordered = this.openTickets(venueId)
        .filter((t) => t.status === 'waiting' && (counterNo === undefined || t.counterNo === counterNo))
        .sort((a, b) => Number(b.recalledAtVisibleMs !== undefined) - Number(a.recalledAtVisibleMs !== undefined) || a.enqueuedAtVisibleMs - b.enqueuedAtVisibleMs);
      for (const t of ordered) {
        if (this.tryCall(venueId, t.ticketId)) break;
      }
    });
  }

  /** 物理队列：队首走了，后面的人各前进一位（发出 moved 事件，场景据此走位）；叫号交给 scheduleNextCall 的离场缓冲 */
  private shiftQueue(venueId: string): void {
    const config = this.configOf(venueId, 'physical_fifo');
    const open = this.openTickets(venueId).sort((a, b) => (a.spotIndex ?? 0) - (b.spotIndex ?? 0));
    open.forEach((ticket, index) => {
      if (ticket.spotIndex !== index) {
        ticket.spotIndex = index;
        const spot = config.queueSpotIds?.[index];
        if (spot !== undefined && ticket.status === 'waiting') ticket.stationRef = spot;
        this.emit('moved', ticket);
      }
    });
  }

  listTickets(venueId: string): readonly QueueTicket[] {
    return this.ticketsByVenue.get(venueId) ?? [];
  }

  getTicket(venueId: string, ticketId: string): QueueTicket | undefined {
    return this.listTickets(venueId).find((t) => t.ticketId === ticketId);
  }

  /** 此刻每张未结的票占着哪个工位：工位 → 票号。全部办完 / 清场后应为空 */
  occupancy(venueId: string): Readonly<Record<string, readonly string[]>> {
    const out: Record<string, string[]> = {};
    for (const ticket of this.openTickets(venueId)) {
      if (ticket.stationRef === undefined) continue;
      (out[ticket.stationRef] ??= []).push(ticket.ticketId);
    }
    return out;
  }

  /** 清场（切图 / 卸载）：未结的票全部取消、这家店的计时器全部撤掉 */
  clearVenue(venueId: string): readonly QueueTicket[] {
    const cleared: QueueTicket[] = [];
    for (const ticket of this.openTickets(venueId)) {
      this.leaveStation(ticket);
      ticket.status = 'cancelled';
      ticket.finishedAtVisibleMs = this.visibleClock.elapsedMs();
      delete ticket.callDeadlineVisibleMs;
      cleared.push(ticket);
    }
    const prefix = `:${venueId}:`;
    for (const key of [...this.timers.keys()]) {
      if (key.includes(prefix)) this.cancelTimer(key);
    }
    return cleared;
  }

  pendingTimerCount(): number {
    return this.timers.size;
  }

  private requireTicket(venueId: string, ticketId: string): QueueTicket {
    const found = this.getTicket(venueId, ticketId);
    if (!found) {
      throw new Error(`Queue ticket "${ticketId}" not found in venue "${venueId}"`);
    }
    return found;
  }
}

// ───────────────────── 工单 ─────────────────────

/**
 * 权威生命周期的合法转换表（59 号 §5.1）：
 * issued → active → ready → settling → settled；cancelled / expired 只能从未结阶段进入；终态不可再变。
 * 只能走到「下一个」阶段（issued 不能直接 ready），其余转换一律拒绝。
 */
export const TASK_TRANSITIONS: Readonly<Record<AuthoritativeTaskStage, readonly AuthoritativeTaskStage[]>> = {
  issued: ['active', 'cancelled', 'expired'],
  active: ['ready', 'cancelled', 'expired'],
  ready: ['settling', 'cancelled', 'expired'],
  settling: ['settled'],
  settled: [],
  cancelled: [],
  expired: [],
};

export function canTransitionTask(from: AuthoritativeTaskStage, to: AuthoritativeTaskStage): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

export interface ActiveServiceTaskRecord {
  readonly taskId: string;
  readonly venueId: string;
  readonly serviceId: string;
  readonly service: ServiceDefinition;
  readonly customerId?: string;
  readonly roleId?: string;
  readonly sessionId?: string;
  /** 签发这张工单的稳定命令 ID（重复提交凭它幂等；省略时由工单号派生） */
  readonly commandId: string;
  /** 排队票（没有顾客的工单 / none 策略没有） */
  readonly queueTicketId?: string;
  /** 在哪个工位做（真实设施 ID） */
  readonly stationId: string;
  authoritativeStage: AuthoritativeTaskStage;
  clientDisplayStage: ClientDisplayStage;
  /** 每次状态变化 +1；异步回调（走位 / 计时）凭签发时拿到的 token 推进，旧 token 一律拒绝 */
  token: number;
  anchorId: string;
  readonly completedStepIds: string[];
  readonly issuedAtServerMs: number;
  /** 服务端截止时刻：签发时给不出（适配器 issue 回来才知道）时由 noteServerDeadline 补记 */
  expiresAtServerMs?: number;
  readonly rehydrated: boolean;
  readonly bundle: TaskResourceBundle;
  readonly safeCancel: (reason?: RollbackReason) => Promise<CancelOutcome>;
}

export interface IssueTaskOptions {
  readonly taskId: string;
  readonly venueId: string;
  readonly serviceId: string;
  /** 服务的对象；没有顾客的工单（补货、公交驾驶、图书借阅）不带 */
  readonly customerId?: string;
  /** 以什么岗位接单：工作任务必填、顾客业务不填 */
  readonly roleId?: string;
  readonly sessionId?: string;
  /**
   * 稳定命令 ID：丢包重试 / 双击都用同一个（服务端 economy_operations 的幂等键）。
   * 省略 = `issue:${taskId}`：工单号本身就是稳定 ID，同一张工单的重复提交照样幂等。
   */
  readonly commandId?: string;
  /** 客户端认为的云端资产版本（CAS）；省略 / null = 不做版本比对 */
  readonly expectedVersion?: number | null;
  readonly expiresAtServerMs?: number;
  /** 在哪个工位做（真实设施 ID）；省略 = 场所的默认服务工位 */
  readonly stationId?: string;
  /** 顾客已经在排队（场景先 enqueue 了）：直接挂上那张票，不再新发一张 */
  readonly queueTicketId?: string;
  readonly onReleaseLease?: () => void;
  readonly onReleaseQueueSlot?: () => void;
  readonly onReleaseStation?: () => void;
  readonly onReleaseActionLock?: () => void;
}

export interface RehydrateTaskOptions {
  readonly onHydrateCustomer?: (placement: {
    customerId: string;
    venueId: string;
    anchorId: string;
    stage: AuthoritativeTaskStage;
  }) => void;
  readonly onRevertPreviewAppearance?: (reason: RollbackReason) => void;
  readonly onReleaseLease?: () => void;
  readonly onReleaseQueueSlot?: () => void;
  readonly onReleaseStation?: () => void;
  readonly onReleaseActionLock?: () => void;
}

/** 推进 / 结算 / 取消时可选的守卫参数 */
export interface TaskGuardOptions {
  /** 动作令牌：异步回调凭它推进；与当前 token 不符 = 这之间状态已经变过（旧回调拒绝） */
  readonly token?: number;
  /** 期望的原状态（CAS 式守卫）；不符就拒绝 */
  readonly expectedStage?: AuthoritativeTaskStage;
  /** 这一步提交的稳定命令（settle / cancel 发给适配器） */
  readonly command?: WorkflowCommandRef;
}

export interface CancelOutcome {
  readonly cancelled: boolean;
  readonly stage: AuthoritativeTaskStage;
  readonly reason: RollbackReason;
}

function mapStageToClientDisplay(stage: AuthoritativeTaskStage): ClientDisplayStage {
  switch (stage) {
    case 'issued':
      return 'requested';
    case 'active':
      return 'performing';
    case 'ready':
      return 'ready_checkout';
    case 'settling':
      return 'checking_out';
    case 'settled':
    case 'cancelled':
    case 'expired':
      return 'departing';
  }
}

function resolveAnchorForStage(venue: VenueDefinition, service: ServiceDefinition, stage: OpenAuthoritativeTaskStage, explicitStationId?: string): string {
  // 已签发、还在等：有排队流程的业务落在等候区；没有排队流程（none）的业务落在接单的那一步（调度板 / 储物柜 / 收银台）
  if (stage === 'issued' && (service.queuePolicyId ?? venue.queuePolicy) !== 'none') {
    return venue.waitingAnchorId;
  }
  if (stage === 'issued') {
    return service.steps[0]?.stationKind ?? explicitStationId ?? venue.serviceAnchorId;
  }
  return explicitStationId ?? venue.serviceAnchorId;
}

/** 到 ready 之前必须做完的步骤：必做、且不是结算命令（pay 在 ready 之后由 settleTask 办） */
export function requiredStepsBeforeReady(service: ServiceDefinition): readonly ServiceStepSpec[] {
  return service.steps.filter((step) => step.required !== false && step.kind !== 'pay');
}

/** 就绪守卫：所有「必做且不是结算」的步骤都完成了 */
export function isReadyForSettlement(service: ServiceDefinition, completedStepIds: readonly string[]): boolean {
  return requiredStepsBeforeReady(service).every((step) => completedStepIds.includes(step.stepId));
}

/**
 * 结算后发布的领域事件（59 号 §5.1 / §6.2）：工作任务发 JobCompleted、购物发 ItemPurchased；银行 / 运输 /
 * 不需要结算的业务不发。eventId 与服务端 economy.ts 给的同一条（ev:${commandId}:job / ev:${commandId}:purchase），
 * 总线按 actorId + eventId 幂等——网关从回执里发出同一条时只有一次；美容院与公交的结算服务端不带领域事件，这一条就是唯一的一条。
 */
export function settledTaskDomainEvent(record: ActiveServiceTaskRecord, receipt: SettlementReceipt, actorId: string): CommittedDomainEvent | null {
  const commandId = receipt.commandId ?? record.commandId;
  switch (record.service.kind) {
    case 'work':
      return {
        eventId: `ev:${commandId}:job`,
        actorId,
        commandId,
        type: 'JobCompleted',
        payload: { taskId: record.taskId, jobKind: record.roleId ?? record.serviceId, venueId: record.venueId, amount: receipt.rewardCoins ?? 0 },
        revision: receipt.serverRevision ?? 0,
        at: receipt.settledAtMs,
        source: 'service_runtime',
      };
    case 'purchase':
      return {
        eventId: `ev:${commandId}:purchase`,
        actorId,
        commandId,
        type: 'ItemPurchased',
        payload: { orderId: record.taskId, scene: record.venueId, total: receipt.rewardCoins ?? 0 },
        revision: receipt.serverRevision ?? 0,
        at: receipt.settledAtMs,
        source: 'service_runtime',
      };
    default:
      return null;
  }
}

export interface ServiceTaskRuntimeDeps {
  readonly registry: ServiceRegistry;
  readonly visibleClock: VisibleScopeClock;
  readonly serverClock: ServerWallClock;
  readonly queueManager?: QueueManager;
  readonly resources?: ServiceResourceCoordinator;
  /** 这位运行时驱动的角色：结算后发布的领域事件以它为 actorId；省略 = 只记录（settledEvents）不发布 */
  readonly actorId?: string;
  /** 领域事件总线（只要能 publish）；默认是游戏里那一条（core/domainEvents），测试可以注入自己的 */
  readonly domainEventBus?: Pick<DomainEventBus, 'publish'>;
}

export class ServiceTaskRuntime {
  readonly registry: ServiceRegistry;
  readonly visibleClock: VisibleScopeClock;
  readonly serverClock: ServerWallClock;
  readonly queueManager: QueueManager;
  readonly resources: ServiceResourceCoordinator;
  private readonly actorId: string | undefined;
  private readonly domainEventBus: Pick<DomainEventBus, 'publish'>;
  private readonly published: CommittedDomainEvent[] = [];
  private readonly queueConfigured = new Set<string>();

  private readonly activeTasks = new Map<string, ActiveServiceTaskRecord>();

  constructor(deps: ServiceTaskRuntimeDeps) {
    this.registry = deps.registry;
    this.visibleClock = deps.visibleClock;
    this.serverClock = deps.serverClock;
    this.queueManager = deps.queueManager ?? new QueueManager(deps.visibleClock);
    this.resources = deps.resources ?? new ServiceResourceCoordinator();
    this.actorId = deps.actorId;
    this.domainEventBus = deps.domainEventBus ?? domainEvents;
  }

  /** 把场所定义里的队列配置（策略、计时、排队位、工位）登记到队列管理器；场景进店时可以主动调，运行层第一次用到时也会自动调 */
  configureQueueFromVenue(venue: VenueDefinition): QueueVenueConfig {
    const config = queueConfigOfVenue(venue);
    this.queueManager.configureVenue(config);
    this.queueConfigured.add(venue.venueId);
    return config;
  }

  private ensureQueueConfigured(venue: VenueDefinition): void {
    if (!this.queueConfigured.has(venue.venueId)) this.configureQueueFromVenue(venue);
  }

  /** 结算后产生过的领域事件（按结算顺序） */
  settledEvents(): readonly CommittedDomainEvent[] {
    return this.published;
  }

  getActiveTask(taskId: string): ActiveServiceTaskRecord | undefined {
    return this.activeTasks.get(taskId);
  }

  /**
   * 补记服务端签发回执带回的截止时刻：适配器在 issue 时才知道服务端给到什么时候，签发时传不进 IssueTaskOptions。
   * 只更新过期清扫 / 结算守卫读的截止时刻，不推进阶段、不动 token；工单已经不在内核里（已结算 / 已取消）时忽略。
   */
  noteServerDeadline(taskId: string, expiresAtServerMs: number): void {
    const record = this.activeTasks.get(taskId);
    if (!record) return;
    record.expiresAtServerMs = expiresAtServerMs;
  }

  /** 这位运行时此刻手上按某条命令签发的工单（丢包重试时凭 commandId 找回同一张） */
  findActiveTaskByCommand(commandId: string): ActiveServiceTaskRecord | undefined {
    return [...this.activeTasks.values()].find((task) => task.commandId === commandId);
  }

  listActiveTasks(venueId?: string): readonly ActiveServiceTaskRecord[] {
    const all = [...this.activeTasks.values()];
    return venueId ? all.filter((t) => t.venueId === venueId) : all;
  }

  /**
   * 签发工单。守卫按 59 号 §5.1「enter / start」行：
   * - 同一 taskId + 同一 commandId 重复提交：原样返回手上那张（幂等，不再调适配器、不再占资源）；同 taskId 换 commandId、
   *   或同 commandId 换 taskId：拒绝；
   * - 场所在营业中、岗位有班次截止的没过截止；工作任务必须带它自己的岗位、顾客业务不能带岗位；
   * - 截止时刻不能已经过去；
   * - 资源按固定顺序申请：人员租约（有顾客才占）→ 队列位（策略不是 none 才占）→ 工位 → 动作锁。
   */
  async issueTask(options: IssueTaskOptions): Promise<ActiveServiceTaskRecord> {
    const commandId = options.commandId ?? `issue:${options.taskId}`;
    const existing = this.activeTasks.get(options.taskId);
    if (existing) {
      if (existing.commandId === commandId) return existing;
      throw new Error(`Task "${options.taskId}" is already active under commandId "${existing.commandId}"`);
    }
    const byCommand = this.findActiveTaskByCommand(commandId);
    if (byCommand) {
      throw new Error(`Command "${commandId}" already issued task "${byCommand.taskId}"`);
    }

    const { venue, service, adapter } = this.registry.resolveExecutable(options.venueId, options.serviceId);

    if (this.serverClock.isShopClosed(venue.operatingHours)) {
      throw new Error(`Venue "${options.venueId}" is currently closed`);
    }
    const isWork = service.actorRequirements.length > 0;
    // 工作任务 = 它的岗位：目录里每项工作业务恰好一个岗位，省略 roleId 就按它算；给了不对的岗位照样拒绝
    const roleId =
      options.roleId ?? (isWork && service.actorRequirements.length === 1 ? service.actorRequirements[0] : undefined);
    if (isWork && (roleId === undefined || !service.actorRequirements.includes(roleId))) {
      throw new Error(`Service "${service.serviceId}" requires one of roles [${service.actorRequirements.join(', ')}]`);
    }
    if (!isWork && roleId !== undefined) {
      throw new Error(`Service "${service.serviceId}" is a customer business and takes no role`);
    }
    if (roleId !== undefined && this.serverClock.isPastShiftCutoff(venue.operatingHours, roleId)) {
      throw new Error(`Shift cutoff passed for role "${roleId}" at venue "${options.venueId}"`);
    }
    if (this.serverClock.isTaskExpired(options.expiresAtServerMs)) {
      throw new Error(`Task "${options.taskId}" would already be expired on server wall clock`);
    }
    // 默认工位 = 这项业务第一个非走位步骤的工位（补货在仓库架、售票在收银机）；场景可以用 stationId 指定
    const stationId = options.stationId ?? service.steps.find((step) => step.kind !== 'move')?.stationKind ?? venue.serviceAnchorId;

    let stage: AuthoritativeTaskStage = 'issued';
    if (adapter && adapter.issue) {
      const res = await adapter.issue({
        taskId: options.taskId,
        venueId: options.venueId,
        serviceId: options.serviceId,
        ...(options.customerId !== undefined ? { customerId: options.customerId } : {}),
        ...(roleId !== undefined ? { roleId } : {}),
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        command: { commandId, expectedVersion: options.expectedVersion ?? null },
      });
      stage = res.stage;
      if (!isOpenTaskStage(stage)) {
        throw new Error(`Adapter returned a closed stage "${stage}" for task "${options.taskId}"`);
      }
    }

    const policy = service.queuePolicyId ?? venue.queuePolicy;
    let queueTicket: QueueTicket | undefined;
    if (options.queueTicketId !== undefined) {
      queueTicket = this.queueManager.getTicket(options.venueId, options.queueTicketId);
      if (!queueTicket || !isOpenQueueTicketStatus(queueTicket.status)) {
        throw new Error(`Queue ticket "${options.queueTicketId}" is not open in venue "${options.venueId}"`);
      }
    } else if (options.customerId !== undefined && policy !== 'none') {
      this.ensureQueueConfigured(venue);
      queueTicket = this.queueManager.enqueue({
        venueId: options.venueId,
        actorRef: options.customerId,
        serviceId: options.serviceId,
        policy,
        taskId: options.taskId,
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(typeof service.metadata?.counterNo === 'number' ? { counterNo: service.metadata.counterNo } : {}),
      });
    }

    this.resources.createBundle(options.taskId);
    try {
      if (options.customerId !== undefined) {
        this.resources.acquireParticipantLease(options.taskId, `lease:${options.customerId}`, options.onReleaseLease ?? (() => {}), options.customerId);
      }
      if (queueTicket) {
        this.resources.acquireQueueSlot(options.taskId, `queue:${options.venueId}:${queueTicket.ticketId}`, options.onReleaseQueueSlot ?? (() => {}), options.customerId);
      }
      this.resources.acquireStationOccupancy(options.taskId, `station:${stationId}`, options.onReleaseStation ?? (() => {}), options.customerId);
      this.resources.acquireActionLock(options.taskId, `lock:${options.taskId}`, options.onReleaseActionLock ?? (() => {}), options.customerId);
    } catch (error) {
      this.resources.rollbackTaskResources(options.taskId, 'cancelled');
      if (queueTicket && options.queueTicketId === undefined) this.queueManager.cancelTicket(options.venueId, queueTicket.ticketId);
      throw error;
    }

    const record: ActiveServiceTaskRecord = {
      taskId: options.taskId,
      venueId: options.venueId,
      serviceId: options.serviceId,
      service,
      ...(options.customerId !== undefined ? { customerId: options.customerId } : {}),
      ...(roleId !== undefined ? { roleId } : {}),
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      commandId,
      ...(queueTicket ? { queueTicketId: queueTicket.ticketId } : {}),
      stationId,
      authoritativeStage: stage,
      clientDisplayStage: mapStageToClientDisplay(stage),
      token: 0,
      anchorId: resolveAnchorForStage(venue, service, stage, stationId),
      completedStepIds: [],
      issuedAtServerMs: this.serverClock.nowMs(),
      expiresAtServerMs: options.expiresAtServerMs,
      rehydrated: false,
      bundle: this.resources.getBundle(options.taskId)!,
      safeCancel: async (reason: RollbackReason = 'cancelled') => this.cancelTask(options.taskId, reason),
    };

    this.activeTasks.set(options.taskId, record);
    return record;
  }

  /**
   * 补充 1：活跃工单水合（进店恢复服务端未结工单）。
   * 若服务端返回活跃未结工单（issued / active / ready），直接跳过签发，
   * 按当前权威阶段把对应顾客 / 访客水合到合法等待或服务锚点，绑定 TaskResourceBundle，
   * 并提供安全取消入口，消除「服务端卡未结工单但店里无顾客」的死锁。没有顾客的工单（补货 / 驾驶 / 借阅）不水合顾客、不占租约与队列位。
   */
  rehydrateActiveTask(snapshot: RehydrateTaskSnapshot, options: RehydrateTaskOptions = {}): ActiveServiceTaskRecord {
    const existing = this.activeTasks.get(snapshot.taskId);
    if (existing) {
      return existing;
    }
    const { venue, service } = this.registry.resolveExecutable(snapshot.venueId, snapshot.serviceId);

    const anchorId = resolveAnchorForStage(venue, service, snapshot.authoritativeStage, snapshot.stationId);
    const policy = service.queuePolicyId ?? venue.queuePolicy;
    this.ensureQueueConfigured(venue);

    this.resources.createBundle(snapshot.taskId);
    if (snapshot.customerId !== undefined) {
      this.resources.acquireParticipantLease(snapshot.taskId, `lease:${snapshot.customerId}`, options.onReleaseLease ?? (() => {}), snapshot.customerId);
    }
    if (snapshot.customerId !== undefined && policy !== 'none') {
      this.resources.acquireQueueSlot(snapshot.taskId, snapshot.queueSlotId ?? `queue:${snapshot.venueId}:${snapshot.taskId}`, options.onReleaseQueueSlot ?? (() => {}), snapshot.customerId);
    }
    this.resources.acquireStationOccupancy(snapshot.taskId, snapshot.stationId ?? `station:${anchorId}`, options.onReleaseStation ?? (() => {}), snapshot.customerId);
    this.resources.acquireActionLock(snapshot.taskId, `lock:${snapshot.taskId}`, options.onReleaseActionLock ?? (() => {}), snapshot.customerId);

    if (snapshot.previewAppearanceKeys && snapshot.previewAppearanceKeys.length > 0 && snapshot.customerId !== undefined) {
      this.resources.acquirePreviewAppearanceOverride(
        snapshot.taskId,
        `preview:${snapshot.customerId}:${snapshot.taskId}`,
        snapshot.customerId,
        snapshot.previewAppearanceKeys,
        options.onRevertPreviewAppearance ?? (() => {}),
      );
    }

    if (snapshot.customerId !== undefined) {
      options.onHydrateCustomer?.({
        customerId: snapshot.customerId,
        venueId: snapshot.venueId,
        anchorId,
        stage: snapshot.authoritativeStage,
      });
    }

    const record: ActiveServiceTaskRecord = {
      taskId: snapshot.taskId,
      venueId: snapshot.venueId,
      serviceId: snapshot.serviceId,
      service,
      ...(snapshot.customerId !== undefined ? { customerId: snapshot.customerId } : {}),
      ...(snapshot.roleId !== undefined ? { roleId: snapshot.roleId } : {}),
      ...(snapshot.sessionId !== undefined ? { sessionId: snapshot.sessionId } : {}),
      commandId: snapshot.commandId ?? `rehydrated:${snapshot.taskId}`,
      stationId: snapshot.stationId ?? venue.serviceAnchorId,
      authoritativeStage: snapshot.authoritativeStage,
      clientDisplayStage: mapStageToClientDisplay(snapshot.authoritativeStage),
      token: 0,
      anchorId,
      completedStepIds: [...(snapshot.completedStepIds ?? [])],
      issuedAtServerMs: snapshot.issuedAtServerMs,
      expiresAtServerMs: snapshot.expiresAtServerMs,
      rehydrated: true,
      bundle: this.resources.getBundle(snapshot.taskId)!,
      safeCancel: async (reason: RollbackReason = 'cancelled') => this.cancelTask(snapshot.taskId, reason),
    };
    this.activeTasks.set(snapshot.taskId, record);
    return record;
  }

  /**
   * 推进到下一阶段（59 号 §5.1「arrived / requested」与「ready」两行）：
   * - → active：只能从 issued；有排队票的工单必须等到票已到工位（serving）——未到达不服务；none 策略没有票，走到工位即可；
   * - → ready：只能从 active，且所有「必做且不是结算」的步骤都完成——未完成不结账；带 completedStepId 时先按步骤守卫记一步。
   */
  advanceStage(
    taskId: string,
    nextStage: Extract<AuthoritativeTaskStage, 'active' | 'ready'>,
    opts?: TaskGuardOptions & { completedStepId?: string; clientDisplayStage?: ClientDisplayStage },
  ): ActiveServiceTaskRecord {
    const record = this.requireActiveTask(taskId);
    this.assertGuard(record, opts);
    if (!canTransitionTask(record.authoritativeStage, nextStage)) {
      throw new Error(`Task "${taskId}" cannot move from "${record.authoritativeStage}" to "${nextStage}"`);
    }
    if (opts?.completedStepId !== undefined) this.completeStep(taskId, opts.completedStepId);
    if (nextStage === 'active') {
      this.assertArrived(record);
      record.anchorId = record.stationId;
    }
    if (nextStage === 'ready' && !isReadyForSettlement(record.service, record.completedStepIds)) {
      throw new Error(`Task "${taskId}" is not ready: required steps [${requiredStepsBeforeReady(record.service).map((s) => s.stepId).join(', ')}] are not all completed`);
    }
    record.authoritativeStage = nextStage;
    record.clientDisplayStage = opts?.clientDisplayStage ?? mapStageToClientDisplay(nextStage);
    record.token += 1;
    return record;
  }

  /**
   * 记一步完成（§5.1「step」行）：只能在 active 阶段；步骤必须是这项业务的；按顺序——它前面的必做步骤都得已完成；
   * 结算类步骤（pay）不在这里记，它就是 settleTask 本身；同一步重复提交是空操作（重复播放 / 刷新不重复计分）。
   */
  completeStep(taskId: string, stepId: string, opts?: TaskGuardOptions): ActiveServiceTaskRecord {
    const record = this.requireActiveTask(taskId);
    this.assertGuard(record, opts);
    if (record.authoritativeStage !== 'active') {
      throw new Error(`Step "${stepId}" can only be done while task "${taskId}" is active (now ${record.authoritativeStage})`);
    }
    const index = record.service.steps.findIndex((s) => s.stepId === stepId);
    if (index < 0) throw new Error(`Step "${stepId}" is not part of service "${record.service.serviceId}"`);
    if (record.service.steps[index].kind === 'pay') {
      throw new Error(`Step "${stepId}" is the settlement itself; it is done by settleTask, not recorded as a step`);
    }
    if (record.completedStepIds.includes(stepId)) return record;
    const missing = record.service.steps
      .slice(0, index)
      .filter((s) => s.required !== false && !record.completedStepIds.includes(s.stepId))
      .map((s) => s.stepId);
    if (missing.length > 0) {
      throw new Error(`Step "${stepId}" is out of order: [${missing.join(', ')}] must be completed first`);
    }
    record.completedStepIds.push(stepId);
    record.clientDisplayStage = record.service.steps[index].kind === 'verify' ? 'verifying' : 'performing';
    record.token += 1;
    return record;
  }

  /**
   * 权威结算（§5.1「settling / settled」两行）：只能从 ready；过期先取消；带稳定 commandId 交给适配器。
   * 适配器失败时回到 ready（客户端展示回到收银台），不伪造成功，也不留下卡在 settling 的工单；丢回执的结果由场景从
   * 服务端投影确认。成功后发布领域事件、转正预览效果、释放占用、办结排队票。
   */
  async settleTask(taskId: string, payload?: Readonly<Record<string, unknown>>, opts?: TaskGuardOptions): Promise<SettlementReceipt> {
    const record = this.requireActiveTask(taskId);
    this.assertGuard(record, opts);
    if (!canTransitionTask(record.authoritativeStage, 'settling')) {
      throw new Error(`Task "${taskId}" cannot be settled from "${record.authoritativeStage}" (must be ready)`);
    }
    if (this.serverClock.isTaskExpired(record.expiresAtServerMs)) {
      await this.cancelTask(taskId, 'expired');
      throw new Error(`Task "${taskId}" has expired on server wall clock`);
    }
    const { adapter } = this.registry.resolveExecutable(record.venueId, record.serviceId);
    if (!adapter) {
      throw new Error(`Service "${record.serviceId}" has no settlement adapter; use finishTask for settlement-free services`);
    }
    record.authoritativeStage = 'settling';
    record.clientDisplayStage = 'checking_out';
    record.token += 1;
    const command: WorkflowCommandRef = opts?.command ?? { commandId: record.commandId, expectedVersion: null };

    let receipt: SettlementReceipt;
    try {
      receipt = await adapter.settle({
        taskId: record.taskId,
        venueId: record.venueId,
        serviceId: record.serviceId,
        ...(record.customerId !== undefined ? { customerId: record.customerId } : {}),
        ...(record.roleId !== undefined ? { roleId: record.roleId } : {}),
        payload,
        command,
      });
    } catch (error) {
      this.backToReady(record);
      throw error;
    }
    if (receipt.taskId !== record.taskId || receipt.stage !== 'settled' || receipt.authoritative !== true) {
      this.backToReady(record);
      throw new Error(`Settlement adapter returned an unexpected receipt for task "${taskId}"`);
    }
    this.finishSettled(record, receipt);
    return receipt;
  }

  /**
   * 不需要权威结算的业务（图书借阅、体检）从 ready 直接办结：没有钱、没有适配器，也不发领域事件。
   */
  finishTask(taskId: string, opts?: TaskGuardOptions): ActiveServiceTaskRecord {
    const record = this.requireActiveTask(taskId);
    this.assertGuard(record, opts);
    if (record.service.requiresSettlementAuthority) {
      throw new Error(`Service "${record.serviceId}" requires authoritative settlement; use settleTask`);
    }
    if (!canTransitionTask(record.authoritativeStage, 'settling')) {
      throw new Error(`Task "${taskId}" cannot be finished from "${record.authoritativeStage}" (must be ready)`);
    }
    record.authoritativeStage = 'settled';
    record.clientDisplayStage = 'departing';
    record.token += 1;
    this.resources.commitSettled(taskId);
    this.closeTicket(record, 'completed');
    this.activeTasks.delete(taskId);
    return record;
  }

  /**
   * 取消 / 过期（§5.1「cancel / expire」行）：只能从未结阶段；结算进行中（settling）不能取消；已结算的工单只能结束展示——
   * 不调适配器、不回滚已提交的交易，返回 cancelled: false。
   */
  async cancelTask(taskId: string, reason: RollbackReason = 'cancelled', opts?: TaskGuardOptions): Promise<CancelOutcome> {
    const record = this.activeTasks.get(taskId);
    if (!record) return { cancelled: false, stage: 'settled', reason };
    this.assertGuard(record, opts);
    const target: AuthoritativeTaskStage = reason === 'expired' ? 'expired' : 'cancelled';
    if (!canTransitionTask(record.authoritativeStage, target)) {
      return { cancelled: false, stage: record.authoritativeStage, reason };
    }
    const adapter = this.registry.getSettlementAdapter(record.venueId);
    if (adapter && record.service.requiresSettlementAuthority) {
      await adapter.cancel({
        taskId: record.taskId,
        venueId: record.venueId,
        reason,
        ...(opts?.command ? { command: opts.command } : {}),
      });
    }
    record.authoritativeStage = target;
    record.clientDisplayStage = 'departing';
    record.token += 1;
    this.resources.rollbackTaskResources(record.taskId, reason);
    this.closeTicket(record, target);
    this.activeTasks.delete(record.taskId);
    return { cancelled: true, stage: target, reason };
  }

  /**
   * 服务端时钟到了截止时刻的工单按过期处理（场景每个逻辑 tick 调一次；只看自己手上的工单，不做全世界扫描）。
   * 返回被过期掉的工单号。
   */
  async sweepExpiredTasks(): Promise<readonly string[]> {
    const expired: string[] = [];
    for (const record of this.listActiveTasks()) {
      if (this.serverClock.isTaskExpired(record.expiresAtServerMs)) expired.push(record.taskId);
    }
    for (const taskId of expired) await this.cancelTask(taskId, 'expired');
    return expired;
  }

  /**
   * 仅清空客户端内存态（用于切出小镇 / 刷新场景后，重进店触发水合）。
   * 不调用服务端 cancel，但会通过 scene_exit 回滚本地临时资源与未转正预览效果，并清掉这家店的排队。
   */
  simulateSceneExit(venueId: string): void {
    this.queueManager.clearVenue(venueId);
    for (const record of this.listActiveTasks(venueId)) {
      this.resources.rollbackTaskResources(record.taskId, 'scene_exit');
      this.activeTasks.delete(record.taskId);
    }
  }

  private backToReady(record: ActiveServiceTaskRecord): void {
    record.authoritativeStage = 'ready';
    record.clientDisplayStage = 'ready_checkout';
    record.token += 1;
  }

  private finishSettled(record: ActiveServiceTaskRecord, receipt: SettlementReceipt): void {
    record.authoritativeStage = 'settled';
    record.clientDisplayStage = 'departing';
    record.token += 1;
    if (this.actorId !== undefined) {
      const event = settledTaskDomainEvent(record, receipt, this.actorId);
      if (event) {
        this.published.push(event);
        this.domainEventBus.publish(event);
      }
    }
    this.resources.commitSettled(record.taskId);
    this.closeTicket(record, 'completed');
    this.activeTasks.delete(record.taskId);
  }

  private closeTicket(record: ActiveServiceTaskRecord, terminal: TerminalQueueTicketStatus): void {
    if (record.queueTicketId === undefined) return;
    const ticket = this.queueManager.getTicket(record.venueId, record.queueTicketId);
    if (ticket && isOpenQueueTicketStatus(ticket.status)) this.queueManager.finishTicket(record.venueId, ticket.ticketId, terminal);
  }

  private assertGuard(record: ActiveServiceTaskRecord, opts?: TaskGuardOptions): void {
    if (opts?.token !== undefined && opts.token !== record.token) {
      throw new Error(`Stale token ${opts.token} for task "${record.taskId}" (now ${record.token})`);
    }
    if (opts?.expectedStage !== undefined && opts.expectedStage !== record.authoritativeStage) {
      throw new Error(`Task "${record.taskId}" is ${record.authoritativeStage}, expected ${opts.expectedStage}`);
    }
  }

  /** 未到达不服务：有排队票的工单，票必须已经到工位（serving） */
  private assertArrived(record: ActiveServiceTaskRecord): void {
    if (record.queueTicketId === undefined) return;
    const ticket = this.queueManager.getTicket(record.venueId, record.queueTicketId);
    if (!ticket || ticket.status !== 'serving') {
      throw new Error(`Task "${record.taskId}" has not arrived yet (queue ticket is ${ticket?.status ?? 'gone'})`);
    }
  }

  private requireActiveTask(taskId: string): ActiveServiceTaskRecord {
    const record = this.activeTasks.get(taskId);
    if (!record) {
      throw new Error(`Active task "${taskId}" not found`);
    }
    return record;
  }
}
