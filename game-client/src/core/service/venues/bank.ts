import { worldClock } from '../../scene/clock/worldClock';
/**
 * 59 号 M5（§2 F05、§4.2 ticketed、§7.1 银行四行业务、§7.2 FM-BK、补充 1 进店恢复、补充 3 双时钟）：
 * 星光银行的生产场所适配器（ServiceRegistry 里 bank 那一家）与取号排队会话。
 *
 * 业务模型（43 号 §11.5 原设计，59 号不改）：
 * - 取号 = 开始一笔柜台业务：recordShopVisit('start', bank_business) 服务端确认了才出号；银行业务可以连办几条
 *   同类命令（存钱号可以顺带领息），不被单笔命令强制结束（commandCompletesOperation 不含银行命令），业务记录由
 *   离店 / 下一张票顶替 / 显式取消收尾——所以结算适配器没有 issue（签发是营业会话层的来访登记），settle 与 cancel
 *   都只出本地回执：柜台里每一条命令（兑换 / 存钱 / 取款 / 领息）已经各自经 economyGateway 权威提交（带业务编号），
 *   工单的「办结」只是「离开柜台」这一步的生命周期收尾，没有第二条命令可发；服务端那行业务记录按原政策收尾。
 *   与超市场景适配器的 cancel 只出本地回执是同一种情况（服务端没有这条命令），这里如实写清。
 * - 排队走 59 号内核的 ticketed 策略：叫号 2200ms、过号 35000ms 原值保留（目录 metadata，VISIBLE_TIMING_PRESETS），
 *   双柜台分工（存取款去 2 号、兑换 / 查询去 1 号），同一张票只占一个站位；计时全部约在 VisibleScopeClock 上
 *   （页面隐藏 / 锁屏即冻结，恢复后不重复叫号，大步跳变里叫号之后过号窗口重新起算）；
 * - 展示票号是银行自己的领域规则：内核序号从 1 起，展示号 = 序号 + BANK_TICKET_NUMBER_OFFSET——与
 *   bankSceneDef.ts 的 issueBankTicket（Math.max(2, prev + 1)）同一条：第一张 A02 / B02，大屏初始 A01。
 *   纯 reducer（issueBankTicket 等）仍是这条规则的领域来源，这里只做映射，不复制它的状态机；
 * - 进店恢复（补充 1）：服务端的银行业务记录只有「已开始」（shop_operations 没有叫号状态），叫号只是一种表现、
 *   不是资金授权，所以恢复出来的银行业务一律按 issued 交给宿主——票重新排、2200ms 后重新叫，孩子走到柜台接着办；
 * - 正常离店（exit）服务端按原设计取消这家店未办完的业务记录：再进店时投影里没有它，场景从干净的队列开始，
 *   绝不把上一张票显示出来（59 号 lane G 的取舍：票随离店作废，只有刷新 / 断网重连（没有 exit）才把票接回来）。
 *
 * 这里不碰 DOM、场景与 NPC：宿主（ui/scene/serviceRuntime.ts 的 SceneServiceHost）以结构接口注入，
 * 单测在 Node 里用真实四域目录 + 假的「开始业务」提交直接驱动。
 */
import { formatMinuteOfDay } from '../../../../../shared/clock/worldSchedule';
import type { ActiveTaskProjection, SettlementReceipt, CancelReceipt, ServiceSettlementAdapter, VenueDefinition } from '../contracts';
import type {
  ActiveServiceTaskRecord,
  CancelOutcome,
  IssueTaskOptions,
  QueueManager,
} from '../serviceRuntime';
import type { VisibleScopeClock } from '../serviceClocks';
import { makeId } from '../../rng';
import { BANK_SERVICES, issueBankTicket, initialBankQueueState, type BankServiceType } from '../../scene/bank/bankSceneDef';

// ───────────────────── 展示票号的领域映射（59 号 F05：原票号 / 业务前缀保留） ─────────────────────

/**
 * 展示号 = 内核序号 + 1：与 bankSceneDef.ts 的 issueBankTicket（第一张就是 02，大屏初始正在叫 A01）同一条规则。
 * 加载时用纯 reducer 自检一次，两边只要有一个改了这里就抛错，不会悄悄错位。
 */
export const BANK_TICKET_NUMBER_OFFSET = issueBankTicket(initialBankQueueState(), 'exchange', 0).ticketNumber - 1;

/** 内核票号 → 孩子看到的票号（第一张是 2） */
export function bankTicketDisplayNumber(ticketNumber: number): number {
  return ticketNumber + BANK_TICKET_NUMBER_OFFSET;
}

/** 业务 + 展示号 → 票号编码（A02 / B03…）；前缀与 bankSceneDef.ts 的 BANK_SERVICES 同一份 */
export function bankTicketCodeOf(service: BankServiceType, displayNumber: number): string {
  const meta = BANK_SERVICES.find((s) => s.id === service);
  if (!meta) throw new Error(`未知的银行业务 "${service}"`);
  return `${meta.prefix}${String(displayNumber).padStart(2, '0')}`;
}

/** 目录里的业务 ID → 银行业务；不认识返回 null */
export function bankServiceOfId(serviceId: string): BankServiceType | null {
  return (BANK_SERVICES as readonly { id: string }[]).some((s) => s.id === serviceId) ? (serviceId as BankServiceType) : null;
}

/** 银行的营业时间文本（H-SOURCE：只读 shared/clock/worldSchedule.ts 的营业表，不再手写 09:00–19:00） */
export function bankHoursText(): string {
  return `${formatMinuteOfDay(worldClock.settings.hours.bank.openMinute)}–${formatMinuteOfDay(worldClock.settings.hours.bank.closeMinute)}`;
}

// ───────────────────── 结算适配器（见文件头「业务模型」） ─────────────────────

export interface BankSettlementAdapterOptions {
  readonly nowMs?: () => number;
}

/**
 * 银行的结算适配器：settle / cancel 都只出本地回执（原因见文件头），不发任何命令；
 * 柜台里的每条真实银行业务命令经 economyGateway 提交，工单的办结没有第二条命令。
 */
export function createBankSettlementAdapter(opts: BankSettlementAdapterOptions = {}): ServiceSettlementAdapter {
  const nowMs = opts.nowMs ?? (() => Date.now());
  return {
    adapterId: 'bank:shop-operation',
    venueId: 'bank',
    isAuthoritative: true,
    async settle(input) {
      return {
        taskId: input.taskId,
        authoritative: true,
        stage: 'settled',
        settledAtMs: nowMs(),
        commandId: input.command.commandId,
      } satisfies SettlementReceipt;
    },
    async cancel(input) {
      return {
        taskId: input.taskId,
        stage: input.reason === 'expired' ? 'expired' : 'cancelled',
        cancelledAtMs: nowMs(),
        reason: input.reason,
      } satisfies CancelReceipt;
    },
  };
}



// ───────────────────── 取号排队会话 ─────────────────────

/** 开始一笔柜台业务（43 号 §11.5 的 recordShopVisit('start')）的结果——与 ui/scene/shopOperation 的 StartOperationResult 同形（结构兼容，core 不 import ui） */
export type BankOperationStartResult =
  | { readonly ok: true; readonly operation: { readonly operationId: string } }
  | { readonly ok: false; readonly offline: boolean; readonly code: string; readonly messageEn: string; readonly messageZh: string };

/** 场景注入的「开始业务」：就是 startShopOperation(game, 'bank', 'bank_business', service) */
export type BankStartOperation = (service: BankServiceType) => Promise<BankOperationStartResult>;

/** 进店 / 业务登记 / 查询的答复里宿主用得到的两样（ShopVisitDto 满足它） */
export interface BankVisitLike {
  readonly serverTimeMs: number;
  readonly activeTasks?: readonly ActiveTaskProjection[];
}

/** 宿主发给会话的事件（ui/scene/serviceRuntime 的 SceneServiceEvent 结构兼容这一份） */
export interface BankHostEvent {
  readonly type: string;
  readonly taskId: string;
  readonly queue?: string;
  readonly ticketId?: string;
  readonly reason?: string;
  readonly error?: unknown;
}

/** 会话用到的宿主（SceneServiceHost 结构上满足它；core 不 import ui） */
export interface BankQueueHost {
  readonly venue: VenueDefinition;
  readonly closedReason: 'shop_closed' | 'takeover' | null;
  readonly visibleClock: Pick<VisibleScopeClock, 'elapsedMs'>;
  readonly queueManager: QueueManager;
  on(listener: (event: BankHostEvent) => void): () => void;
  getWorkOrder(taskId: string): ActiveServiceTaskRecord | undefined;
  startWorkOrder(options: Omit<IssueTaskOptions, 'venueId'>): Promise<ActiveServiceTaskRecord>;
  confirmArrival(taskId: string): ActiveServiceTaskRecord;
  markReady(taskId: string): ActiveServiceTaskRecord;
  settleWorkOrder(taskId: string): Promise<SettlementReceipt>;
  cancelWorkOrder(taskId: string, reason?: 'cancelled' | 'expired'): Promise<CancelOutcome>;
  rehydrateFromVisit(visit: BankVisitLike): unknown;
  close(reason: 'shop_closed' | 'takeover'): void;
}

/** 取号失败（给场景的双语提示）；kind：unknown = 结果未知（断网 / 超时，先查再办）、refused = 明确拒绝、local = 内核守卫挡下 */
export interface BankIssueFailure {
  readonly kind: 'unknown' | 'refused' | 'local';
  readonly code: string;
  readonly offline: boolean;
  readonly messageEn: string;
  readonly messageZh: string;
}

/** 大屏 / 状态槽 / 叫号条读的队列视图（只读，从内核状态派生；不保存第二份权威状态） */
export interface BankQueueView {
  readonly status: 'idle' | 'waiting' | 'called' | 'serving' | 'missed';
  /** 手上的票办的是哪类业务（业务类别锁：这张票只能办它自己的命令） */
  readonly service: BankServiceType | null;
  /** 手上的票去几号柜台（存取款 2 号、兑换 / 查询 1 号） */
  readonly counterNo: 1 | 2;
  /** 手上的票的编码（A02 / B03…；没有为 ''） */
  readonly code: string;
  /** 手上的票的展示号（内核序号 + 1；没有票为 0） */
  readonly displayNumber: number;
  /** 大屏正在叫的号（初始 A01，叫过号之后是最近一个叫到的） */
  readonly nowServingCode: string;
  /** 大屏正在叫的柜台（初始 1） */
  readonly nowServingCounterNo: 1 | 2;
  readonly taskId: string | null;
  readonly ticketId: string | null;
  /** 叫号后到柜台的剩余可见毫秒（页面隐藏即冻结）；不是 called 为 null */
  readonly arriveRemainingMs: number | null;
}

export type BankQueueSessionEvent =
  | { readonly type: 'issued'; readonly view: BankQueueView }
  /** 重连 / 刷新后从服务端投影接回的票（补充 1） */
  | { readonly type: 'adopted'; readonly view: BankQueueView }
  /** 叫号（含过号重叫后的再次叫号） */
  | { readonly type: 'called'; readonly view: BankQueueView }
  | { readonly type: 'missed'; readonly view: BankQueueView }
  | { readonly type: 'serving'; readonly view: BankQueueView }
  | { readonly type: 'settled'; readonly view: BankQueueView }
  | { readonly type: 'ended'; readonly view: BankQueueView; readonly reason: 'cancelled' | 'expired' | 'shop_closed' | 'takeover' }
  | { readonly type: 'issueFailed'; readonly failure: BankIssueFailure }
  /** 其余视图变化（倒计时走秒等）：场景只刷新，不写文案 */
  | { readonly type: 'changed'; readonly view: BankQueueView };

export interface BankQueueSessionOptions {
  readonly host: BankQueueHost;
  readonly characterId: string;
  /** 是否经服务端开始业务（shouldUseServerEconomy）：false = 本地模式直接在内核签发（43 号前的老路） */
  readonly useServer: () => boolean;
  /** 开始一笔柜台业务（startShopOperation）；useServer 为 true 时必须给 */
  readonly startOperation?: BankStartOperation;
  readonly onEvent: (event: BankQueueSessionEvent) => void;
}

const IDLE_VIEW: BankQueueView = {
  status: 'idle',
  service: null,
  counterNo: 1,
  code: '',
  displayNumber: 0,
  nowServingCode: 'A01',
  nowServingCounterNo: 1,
  taskId: null,
  ticketId: null,
  arriveRemainingMs: null,
};

/**
 * 取号排队会话（59 号 §4.2 ticketed 的一条真实路径）：取号 → 等候 → 叫号 → 到柜台办理 / 过号 → 重叫 → 办完，
 * 全部走在内核的队列与工单上——场景不再有第二张票的状态机、不再有 2200 / 35000 的裸定时器。
 * 一位角色同时只拿一张票（43 号原约束）：换票先把上一张在内核放掉（服务端那笔已被新开始顶替，不再发取消）。
 */
export class BankQueueSession {
  private readonly deps: BankQueueSessionOptions;
  private readonly offHost: () => void;
  private currentTaskId: string | null = null;
  /**
   * takeTicket 在飞：开始业务的答复经营业会话层交给宿主恢复（rehydrated 事件先于 startOperation 返回）时，
   * 凭它认出「恢复出来的这张就是正在取的号」（→ issued），否则是接回上次的号（→ adopted）。
   * 同一位角色同时只有一张银行业务（服务端新开始顶替旧记录），所以不需要再对业务编号。
   */
  private starting = false;
  private lastCalledCode = IDLE_VIEW.nowServingCode;
  private lastCalledCounter: 1 | 2 = IDLE_VIEW.nowServingCounterNo;

  constructor(deps: BankQueueSessionOptions) {
    this.deps = deps;
    this.offHost = deps.host.on((event) => this.onHostEvent(event));
  }

  dispose(): void {
    this.offHost();
  }

  /** 此刻手上的票的内核工单号（没有为 null） */
  get taskId(): string | null {
    return this.currentTaskId;
  }

  /** 大屏 / 状态槽 / 叫号条的只读视图（每次现算，只看内核状态） */
  view(): BankQueueView {
    const taskId = this.currentTaskId;
    const ticket = taskId ? this.ticketOf(taskId) : undefined;
    const status = ticket?.status;
    if (!ticket || status === undefined || status === 'completed' || status === 'cancelled' || status === 'expired') {
      return { ...IDLE_VIEW, nowServingCode: this.lastCalledCode, nowServingCounterNo: this.lastCalledCounter };
    }
    const service = bankServiceOfId(ticket.serviceId);
    const displayNumber = bankTicketDisplayNumber(ticket.ticketNumber);
    const code = service ? bankTicketCodeOf(service, displayNumber) : '';
    const counterNo: 1 | 2 = ticket.counterNo === 2 ? 2 : 1;
    const arriveRemainingMs =
      status === 'called' && ticket.callDeadlineVisibleMs !== undefined
        ? Math.max(0, ticket.callDeadlineVisibleMs - this.deps.host.visibleClock.elapsedMs())
        : null;
    return {
      status,
      service,
      counterNo,
      code,
      displayNumber,
      nowServingCode: this.lastCalledCode,
      nowServingCounterNo: this.lastCalledCounter,
      taskId,
      ticketId: ticket.ticketId,
      arriveRemainingMs,
    };
  }

  /**
   * 取号（43 号 §11.5 + 59 号 §5.1「enter / start」行）：
   * - 服务端模式：先开始业务（服务端确认了才出号；同 commandId / 业务编号重试不多开一笔），答复经营业会话层交给宿主恢复时
   *   手里这张就是它（不重复签发）；宿主没有绑到会话上（单测）才在内核补签发；
   * - 本地模式：直接在内核签发（营业时间由内核按服务端墙钟把关）；
   * - 换票：上一张在内核放掉（服务端那笔已被新开始顶替）；新一张办不出来时上一张原样留着，不会像旧实现那样留下没有计时器的死票。
   */
  async takeTicket(service: BankServiceType): Promise<BankQueueView | null> {
    if (this.starting) return null;
    this.starting = true;
    try {
      if (this.deps.host.closedReason !== null) {
        this.fail('local', 'HOST_CLOSED', false, 'The shop business session has ended.', '店铺的营业会话已经结束了。');
        return null;
      }
      // 换票放掉的是「取号之前手上那张」：服务端模式下新票在开始业务的答复里就恢复了（currentTaskId 已经换成新票），
      // 这里先把旧的工单号记下来，新票落地后再放它
      const previousTaskId = this.currentTaskId;
      if (!this.deps.useServer()) {
        // 本地模式：先签新的一张（签不出来——比如打烊——上一张原样留着），再把上一张放掉；
        // 手上的票先换成新的一张再放旧的：旧票的结束事件按工单号对不上手上这张，不再上报
        const taskId = makeId('bt');
        const record = await this.issueLocal(taskId, service);
        if (!record) return null;
        this.currentTaskId = record.taskId;
        await this.cancelPrevious(previousTaskId, record.taskId);
        this.emit({ type: 'issued', view: this.view() });
        return this.view();
      }
      if (!this.deps.startOperation) throw new Error('BankQueueSession: server mode needs startOperation');
      const started = await this.deps.startOperation(service);
      if (!started.ok) {
        this.fail(
          started.offline ? 'unknown' : 'refused',
          started.code,
          started.offline,
          started.messageEn,
          started.messageZh,
        );
        return null;
      }
      const operationId = started.operation.operationId;
      // 答复经营业会话层交给宿主时这张票已经恢复（rehydrated 事件先到这里）：手里这张就是它，不重复签发
      let record = this.deps.host.getWorkOrder(operationId);
      if (!record) {
        const issued = await this.issueLocal(operationId, service);
        if (!issued) return null;
        record = issued;
        this.currentTaskId = record.taskId;
        this.emit({ type: 'issued', view: this.view() });
      }
      // 换票：上一张在内核放掉（服务端那笔已被新开始顶替，不再发取消）；它的结束事件按工单号对不上手上这张，不再上报
      await this.cancelPrevious(previousTaskId, record.taskId);
      this.currentTaskId = record.taskId;
      return this.view();
    } finally {
      this.starting = false;
    }
  }

  /** 过号重叫：工位空着立刻再叫一次（重新计过号）；没有过号的票返回 false，什么都不改 */
  recallMissed(): boolean {
    const taskId = this.currentTaskId;
    const ticket = taskId ? this.ticketOf(taskId) : undefined;
    if (!taskId || !ticket || ticket.status !== 'missed') return false;
    this.deps.host.queueManager.recall(this.deps.host.venue.venueId, ticket.ticketId);
    return true;
  }

  /** 到柜台了（59 号 §5.1「arrived」行：只有被叫到了、真的走到柜台，服务才开始——called → serving，issued → active） */
  confirmArrival(): void {
    const taskId = this.currentTaskId;
    if (!taskId) return;
    const ticket = this.ticketOf(taskId);
    if (ticket?.status !== 'called') return;
    this.deps.host.confirmArrival(taskId);
  }

  /**
   * 离开柜台（办完 / 不办了关上弹窗）：票正在办理才办结（ready → 结算回执 → completed）；
   * 只取了号还没到柜台的票留着（等叫号或等取消），不会因为关上弹窗被办结。
   */
  async settleOnLeave(): Promise<void> {
    const taskId = this.currentTaskId;
    if (!taskId) return;
    const record = this.deps.host.getWorkOrder(taskId);
    if (!record) {
      this.currentTaskId = null;
      return;
    }
    if (this.ticketOf(taskId)?.status !== 'serving') return;
    if (record.authoritativeStage === 'active') this.deps.host.markReady(taskId);
    if (this.deps.host.getWorkOrder(taskId)?.authoritativeStage !== 'ready') return;
    await this.deps.host.settleWorkOrder(taskId);
  }

  /** 取消手上的票（§5.1「cancel」行：只能从未结阶段；服务端那笔按原政策收尾） */
  async cancel(reason: 'cancelled' | 'expired' = 'cancelled'): Promise<void> {
    const taskId = this.currentTaskId;
    if (!taskId) return;
    await this.deps.host.cancelWorkOrder(taskId, reason);
    if (this.currentTaskId === taskId && !this.deps.host.getWorkOrder(taskId)) this.currentTaskId = null;
  }

  /** 营业会话到此为止（打烊 / 被接管）：宿主按逆序释放全部未结工单与队列，不调服务端取消（服务端任务按既有政策收尾） */
  close(reason: 'shop_closed' | 'takeover'): void {
    this.deps.host.close(reason);
  }

  /**
   * 进店 / 重连答复先经过这里再交给宿主（补充 1）：银行的业务记录只有「已开始」，叫号只是表现、不是授权，
   * 恢复出来的银行业务一律按 issued 交给宿主——票重新排、叫号计时重新约在可见时钟上，孩子走到柜台接着办。
   */
  enrichVisit(visit: BankVisitLike): BankVisitLike {
    return {
      serverTimeMs: visit.serverTimeMs,
      activeTasks: (visit.activeTasks ?? []).map((task) =>
        task.venueId === 'bank' && task.source === 'shop_operations' ? { ...task, stage: 'issued' as const } : task,
      ),
    };
  }

  // ───────────────────── 内部 ─────────────────────

  private ticketOf(taskId: string) {
    return this.deps.host.queueManager.listTickets(this.deps.host.venue.venueId).find((ticket) => ticket.taskId === taskId);
  }

  private async issueLocal(taskId: string, service: BankServiceType): Promise<ActiveServiceTaskRecord | null> {
    try {
      return await this.deps.host.startWorkOrder({
        taskId,
        serviceId: service,
        customerId: this.deps.characterId,
        // 稳定命令号：双击 / 丢包重试都是同一条，内核按它幂等
        commandId: `bank_issue_${taskId}`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.fail('local', 'START_REFUSED', false, message, message);
      return null;
    }
  }

  /** 换票：放掉取号之前手上那张（服务端那笔已被新开始顶替或按原政策收尾，不向服务端发取消） */
  private async cancelPrevious(previousTaskId: string | null, exceptTaskId: string): Promise<void> {
    if (!previousTaskId || previousTaskId === exceptTaskId) return;
    await this.deps.host.cancelWorkOrder(previousTaskId, 'cancelled');
  }

  private fail(kind: BankIssueFailure['kind'], code: string, offline: boolean, messageEn: string, messageZh: string): void {
    this.emit({ type: 'issueFailed', failure: { kind, code, offline, messageEn, messageZh } });
  }

  private emit(event: BankQueueSessionEvent): void {
    this.deps.onEvent(event);
  }

  private onHostEvent(event: BankHostEvent): void {
    switch (event.type) {
      case 'rehydrated': {
        // 进店 / 业务登记的答复让宿主恢复了一张工单：正在取号 = 新取到的号（issued）；其余 = 接回上次的号（adopted）
        if (this.currentTaskId === event.taskId) return;
        this.currentTaskId = event.taskId;
        this.emit({ type: this.starting ? 'issued' : 'adopted', view: this.view() });
        return;
      }
      case 'settled':
      case 'finished': {
        if (event.taskId !== this.currentTaskId) return;
        this.emit({ type: 'settled', view: this.view() });
        this.currentTaskId = null;
        return;
      }
      case 'cancelled':
      case 'expired': {
        if (event.taskId !== this.currentTaskId) return;
        const reason = event.type === 'expired' || event.reason === 'expired' ? 'expired' : 'cancelled';
        this.currentTaskId = null;
        this.emit({ type: 'ended', view: this.view(), reason });
        return;
      }
      case 'released': {
        if (event.taskId !== this.currentTaskId) return;
        const reason = event.reason === 'shop_closed' || event.reason === 'takeover' ? event.reason : event.reason === 'expired' ? 'expired' : 'cancelled';
        this.currentTaskId = null;
        this.emit({ type: 'ended', view: this.view(), reason });
        return;
      }
      case 'closed': {
        if (this.currentTaskId === null) return;
        this.currentTaskId = null;
        this.emit({ type: 'ended', view: this.view(), reason: this.deps.host.closedReason ?? 'cancelled' });
        return;
      }
      case 'queue': {
        const ticketId = event.ticketId;
        if (ticketId === undefined) return;
        const ticket = this.deps.host.queueManager.getTicket(this.deps.host.venue.venueId, ticketId);
        if (!ticket || (ticket.taskId !== this.currentTaskId && ticket.actorRef !== this.deps.characterId)) return;
        if (event.queue === 'called') {
          const service = bankServiceOfId(ticket.serviceId);
          if (service) {
            this.lastCalledCode = bankTicketCodeOf(service, bankTicketDisplayNumber(ticket.ticketNumber));
            this.lastCalledCounter = ticket.counterNo === 2 ? 2 : 1;
          }
          this.emit({ type: 'called', view: this.view() });
          return;
        }
        if (event.queue === 'missed') {
          this.emit({ type: 'missed', view: this.view() });
          return;
        }
        if (event.queue === 'served') {
          this.emit({ type: 'serving', view: this.view() });
          return;
        }
        this.emit({ type: 'changed', view: this.view() });
        return;
      }
      case 'tick': {
        // 倒计时走秒：只在还有未结票时才发（宿主也只在有未结业务时发 tick）
        if (this.currentTaskId !== null) this.emit({ type: 'changed', view: this.view() });
        return;
      }
      default:
    }
  }
}

export function createBankQueueSession(options: BankQueueSessionOptions): BankQueueSession {
  return new BankQueueSession(options);
}
