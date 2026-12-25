/**
 * 59 号方案（V1，§3.2 serviceProjection.ts / F13）：服务运行状态的只读投影 + 一个小渲染挂钩。
 *
 * - 纯函数 projectService：把宿主（SceneServiceHost）上的内核状态投影成界面直接能用的数据——岗位、队列位置 / 票号 / 叫号状态、
 *   当前步骤与进度、中英双语标签、付款 / 结算状态、儿童友好的可见倒计时。不保存任何权威数据的第二份：金额、进度、余额都
 *   只来自内核记录与服务端回执，这里只读；
 * - 补充 3（双时钟分离）：可见倒计时只看 VisibleScopeClock（叫号后到工位的秒数，页面隐藏即冻结）；服务端墙钟只决定
 *   「有效性」——营业中 / 已打烊、工单是否过期（过期由宿主清扫，工单从投影里消失）。墙钟被拨快 / 拨慢、迟到样本被单调守卫
 *   拒掉，都不会改动孩子看到的倒计时秒数；它能改的只有这两件事（文档化的规则）；
 * - 双语标签都是显示文字，不朗读：不调用 speakEn / speakAction，不触发语音再生成；
 * - 渲染挂钩 createServiceProjectionBinding：把投影放进现有的 sceneStatusSlot（顶部只读状态槽）和 objectActionMenu
 *   （实体互动面板的字幕 / 轻提醒条），不新增 HUD 组件、不新增 CSS。面板里的动作仍由场景自己给——结账走原有的
 *   checkoutCounter，这里不放第二个支付入口。
 */
import type {
  ActiveServiceTaskRecord,
  QueueManager,
  ServiceTaskRuntime,
} from '../../../core/service/serviceRuntime';
import type {
  AuthoritativeTaskStage,
  ClientDisplayStage,
  QueuePolicyId,
  QueueTicket,
  QueueTicketStatus,
  ServiceKind,
  ServiceStepKind,
  VenueDefinition,
} from '../../../core/service/contracts';
import { isOpenQueueTicketStatus } from '../../../core/service/contracts';
import type { ServerWallClock, VisibleScopeClock } from '../../../core/service/serviceClocks';
import type { EntityInteractionPanel, ObjectMenuConfig } from '../interaction/objectActionMenu';
import type { SceneStatus } from '../sceneStatusSlot';
import { registerSceneStatusSource } from '../sceneStatusSlot';
import type { HostCloseReason, SceneServiceHost } from './serviceRuntime';
import { busClerkShiftKey } from '../../../../../shared/bus_company/bus';
import { localDateTime } from '../../../../../shared/clock/worldSchedule';

// ───────────────────── 投影的类型 ─────────────────────

export type PayState = 'not_ready' | 'ready' | 'settling' | 'settled' | 'cancelled' | 'expired';

export interface StepProjection {
  readonly stepId: string;
  readonly kind: ServiceStepKind;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly required: boolean;
  /** 做这一步的工位（真实设施 ID） */
  readonly stationId: string;
  readonly done: boolean;
  /** 此刻该做的那一步（第一个没做完的「必做且不是结算」步骤） */
  readonly current: boolean;
}

/** 儿童友好的可见倒计时（补充 3：来自可见时钟，页面隐藏即冻结） */
export interface VisibleTimerProjection {
  /** arrive = 叫号后到工位的倒计时；到点没去就过号 */
  readonly kind: 'arrive';
  readonly totalMs: number;
  readonly remainingMs: number;
  /** 向上取整的整秒，给界面显示 */
  readonly remainingSeconds: number;
  readonly labelZh: string;
  readonly labelEn: string;
}

export interface TicketProjection {
  readonly ticketId: string;
  readonly ticketNumber: number;
  readonly status: QueueTicketStatus;
  readonly policy: QueuePolicyId;
  readonly actorRef: string;
  /** 这张票挂在哪张工单上（场景自己排的 NPC 顾客的票没有） */
  readonly taskId?: string;
  readonly stationId?: string;
  readonly counterNo?: number;
  /** 前面还有几位（正在叫 / 正在办的算在内） */
  readonly ahead: number;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly visibleTimer: VisibleTimerProjection | null;
}

export interface RoleUniformProjection {
  /** 制服只读投影的 ID（55 号外观与 48 号岗位制服同一条） */
  readonly id: string;
  /** 绘制时用的制服 ID（core/types.ts 的 NpcUniform；与场景渲染同源） */
  readonly uniform: string;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly source: 'npc-uniform';
}

/** 59 号 M3 / H-05：岗位投影（venueId / roleId / shiftKey / activeTaskRef / status / uniformRef / 工作区权限 / 步骤进度） */
export interface RoleProjection {
  readonly venueId: string;
  readonly roleId: string;
  readonly labelZh: string;
  readonly labelEn: string;
  /** 岗位班次键：真实班次合同只有公交售票（shared/bus_company/bus.ts 的 busClerkShiftKey，按 server 墙钟的当地时刻）；没有班次的岗位为 null */
  readonly shiftKey: string | null;
  /** 此刻挂在这位岗位上的工单引用（工作任务的投影一定带一张工单） */
  readonly activeTaskRef: { readonly taskId: string; readonly sessionId?: string } | null;
  /** 权威阶段（issued / active / ready / settling） */
  readonly status: AuthoritativeTaskStage;
  /** 岗位对应的制服只读投影（55 号；不改永久衣柜） */
  readonly uniformRef: RoleUniformProjection | null;
  /** 允许进入的工作区权限（来自场所登记表的 metadata.workZones；只读） */
  readonly workZonePermissions: readonly string[];
  /** 步骤进度（必做非结算步骤）：已验收数 / 总数与已验收步骤 ID */
  readonly stepProgress: { readonly done: number; readonly total: number; readonly completedStepIds: readonly string[] };
}

export interface PayProjection {
  readonly state: PayState;
  /** 可以发起结算 / 付款（ready 且这家店还开着）；真正办结仍走场景原有的收银台 */
  readonly canSettle: boolean;
  readonly labelZh: string;
  readonly labelEn: string;
  /** 付款 / 交回那一步的工位（去哪里办）；没有结算步骤的业务不带 */
  readonly stationId?: string;
}

export interface WorkOrderProjection {
  readonly taskId: string;
  readonly venueId: string;
  readonly serviceId: string;
  readonly serviceNameZh: string;
  readonly serviceNameEn: string;
  readonly kind: ServiceKind;
  /** 工作任务 = 它的岗位；顾客业务没有 */
  readonly role: RoleProjection | null;
  readonly customerId?: string;
  readonly authoritativeStage: AuthoritativeTaskStage;
  readonly clientDisplayStage: ClientDisplayStage;
  readonly stageLabelZh: string;
  readonly stageLabelEn: string;
  readonly rehydrated: boolean;
  readonly steps: readonly StepProjection[];
  /** 当前该做的步骤（第一个没做完的必做非结算步骤）；都做完了为 null */
  readonly currentStep: StepProjection | null;
  /** 必做非结算步骤的进度 */
  readonly progress: { readonly done: number; readonly total: number };
  readonly ticket: TicketProjection | null;
  readonly visibleTimer: VisibleTimerProjection | null;
  readonly pay: PayProjection;
  readonly stationId: string;
  readonly anchorId: string;
  readonly expiresAtServerMs?: number;
}

export interface ServiceProjection {
  readonly venueId: string;
  readonly venueNameZh: string;
  readonly venueNameEn: string;
  /** 服务端墙钟下这家店此刻营业中 */
  readonly open: boolean;
  /** 宿主被关掉的原因（打烊 / 被接管）；还开着为 null */
  readonly closedReason: HostCloseReason | null;
  /** 本店未结的工单（本地已释放、等服务端取消确认的不在内），按签发顺序 */
  readonly workOrders: readonly WorkOrderProjection[];
  /** 本店队列里未结的票（含场景自己排的、没有工单的票），按服务顺序 */
  readonly tickets: readonly TicketProjection[];
}

/** 投影的来源：SceneServiceHost 满足它（宿主直接传进来即可） */
export interface ServiceProjectionSource {
  readonly venue: VenueDefinition;
  readonly runtime: ServiceTaskRuntime;
  readonly queueManager: QueueManager;
  readonly visibleClock: VisibleScopeClock;
  readonly serverClock: ServerWallClock;
  readonly closedReason: HostCloseReason | null;
  readonly releasedTaskIds: ReadonlySet<string>;
}

// ───────────────────── 双语标签（只显示，不朗读） ─────────────────────

type Label = { readonly zh: string; readonly en: string };

const STAGE_LABELS: Readonly<Record<AuthoritativeTaskStage, Label>> = {
  issued: { zh: '已签发', en: 'Issued' },
  active: { zh: '进行中', en: 'In progress' },
  ready: { zh: '可以结算', en: 'Ready to settle' },
  settling: { zh: '结算中', en: 'Settling' },
  settled: { zh: '已结算', en: 'Settled' },
  cancelled: { zh: '已取消', en: 'Cancelled' },
  expired: { zh: '已过期', en: 'Expired' },
};

const DISPLAY_LABELS: Readonly<Record<ClientDisplayStage, Label>> = {
  idle: { zh: '空闲', en: 'Idle' },
  hired: { zh: '已入职', en: 'Hired' },
  requesting: { zh: '正在申请', en: 'Requesting' },
  arriving: { zh: '正在走位', en: 'On the way' },
  requested: { zh: '等待接待', en: 'Waiting to be served' },
  seated: { zh: '已入座', en: 'Seated' },
  performing: { zh: '服务中', en: 'Serving' },
  verifying: { zh: '核验中', en: 'Checking' },
  ready_checkout: { zh: '可以结账', en: 'Ready to check out' },
  checking_out: { zh: '结算中', en: 'Checking out' },
  reconciling: { zh: '核对中', en: 'Reconciling' },
  departing: { zh: '离场中', en: 'Leaving' },
};

const TICKET_LABELS: Readonly<Record<QueueTicketStatus, Label>> = {
  waiting: { zh: '等待叫号', en: 'Waiting' },
  called: { zh: '请到柜台', en: 'Called' },
  serving: { zh: '服务中', en: 'Being served' },
  completed: { zh: '已完成', en: 'Completed' },
  missed: { zh: '过号', en: 'Missed' },
  cancelled: { zh: '已取消', en: 'Cancelled' },
  expired: { zh: '已过期', en: 'Expired' },
};

const KIND_ICONS: Readonly<Record<ServiceKind, string>> = {
  purchase: '🛒',
  service: '💆',
  work: '💼',
  transport: '🚌',
  bank: '🎫',
};

/** 结算 / 付款在这类业务里叫什么：购物 / 服务 / 运输是付款，打工是结算（领工资），银行是办理 */
const PAY_VERBS: Readonly<Record<ServiceKind, Label>> = {
  purchase: { zh: '付款', en: 'pay' },
  service: { zh: '付款', en: 'pay' },
  work: { zh: '结算', en: 'settle' },
  transport: { zh: '付款', en: 'pay' },
  bank: { zh: '办理', en: 'transact' },
};

/** 结算进行中的英文动名词：打工结算、购物付款、银行办理各一个 */
const PAY_ING: Readonly<Record<ServiceKind, string>> = {
  purchase: 'Paying',
  service: 'Paying',
  work: 'Settling',
  transport: 'Paying',
  bank: 'Processing',
};

function payLabel(state: PayState, kind: ServiceKind): Label {
  const verb = PAY_VERBS[kind];
  switch (state) {
    case 'not_ready':
      return { zh: '还没到这一步', en: 'Not yet' };
    case 'ready':
      return { zh: `可以${verb.zh}了`, en: `Ready to ${verb.en}` };
    case 'settling':
      return { zh: `${verb.zh}中…`, en: `${PAY_ING[kind]}…` };
    case 'settled':
      return { zh: '已完成', en: 'Done' };
    case 'cancelled':
      return STAGE_LABELS.cancelled;
    case 'expired':
      return STAGE_LABELS.expired;
  }
}

export const SERVICE_LABELS = {
  stage: STAGE_LABELS,
  display: DISPLAY_LABELS,
  ticket: TICKET_LABELS,
  kindIcons: KIND_ICONS,
} as const;

// ───────────────────── 投影 ─────────────────────

function visibleTimerOf(ticket: QueueTicket, visibleNowMs: number): VisibleTimerProjection | null {
  // 只有叫号后的过号截止是票上真实存在的截止时刻；等候中的票什么时候叫取决于柜台空不空，不编一个倒计时
  if (ticket.status !== 'called' || ticket.callDeadlineVisibleMs === undefined || ticket.calledAtVisibleMs === undefined) return null;
  const totalMs = Math.max(0, ticket.callDeadlineVisibleMs - ticket.calledAtVisibleMs);
  const remainingMs = Math.max(0, ticket.callDeadlineVisibleMs - visibleNowMs);
  const where = ticket.counterNo !== undefined ? `${ticket.counterNo}` : '';
  return {
    kind: 'arrive',
    totalMs,
    remainingMs,
    remainingSeconds: Math.ceil(remainingMs / 1000),
    labelZh: where ? `请到 ${where} 号柜台` : '请到柜台',
    labelEn: where ? `Go to counter ${where}` : 'Go to the counter',
  };
}

/** 队列的服务顺序：重叫的票最前，其余按入队先后；正在叫 / 正在办的排在所有等候的前面 */
function serviceOrder(tickets: readonly QueueTicket[]): readonly QueueTicket[] {
  return [...tickets].sort((a, b) => {
    const servingA = a.status === 'called' || a.status === 'serving' ? 0 : 1;
    const servingB = b.status === 'called' || b.status === 'serving' ? 0 : 1;
    if (servingA !== servingB) return servingA - servingB;
    const recallA = a.recalledAtVisibleMs !== undefined ? 0 : 1;
    const recallB = b.recalledAtVisibleMs !== undefined ? 0 : 1;
    if (recallA !== recallB) return recallA - recallB;
    return a.enqueuedAtVisibleMs - b.enqueuedAtVisibleMs || a.ticketNumber - b.ticketNumber;
  });
}

function projectTicket(ticket: QueueTicket, order: readonly QueueTicket[], visibleNowMs: number): TicketProjection {
  const index = order.indexOf(ticket);
  const label = TICKET_LABELS[ticket.status];
  return {
    ticketId: ticket.ticketId,
    ticketNumber: ticket.ticketNumber,
    status: ticket.status,
    policy: ticket.policy,
    actorRef: ticket.actorRef,
    ...(ticket.taskId !== undefined ? { taskId: ticket.taskId } : {}),
    ...(ticket.stationRef !== undefined ? { stationId: ticket.stationRef } : {}),
    ...(ticket.counterNo !== undefined ? { counterNo: ticket.counterNo } : {}),
    ahead: Math.max(0, index),
    labelZh: label.zh,
    labelEn: label.en,
    visibleTimer: visibleTimerOf(ticket, visibleNowMs),
  };
}

function payStateOf(stage: AuthoritativeTaskStage): { state: PayState; canSettle: boolean } {
  switch (stage) {
    case 'issued':
    case 'active':
      return { state: 'not_ready', canSettle: false };
    case 'ready':
      // 宿主关掉（打烊 / 被接管）时工单已经全部释放、不在投影里，所以列在这里的 ready 工单都可以办结；
      // 真正办结仍走场景原有的收银台，这里只是只读状态
      return { state: 'ready', canSettle: true };
    case 'settling':
      return { state: 'settling', canSettle: false };
    case 'settled':
      return { state: 'settled', canSettle: false };
    case 'cancelled':
      return { state: 'cancelled', canSettle: false };
    case 'expired':
      return { state: 'expired', canSettle: false };
  }
}

function projectPay(record: ActiveServiceTaskRecord): PayProjection {
  const { state, canSettle } = payStateOf(record.authoritativeStage);
  const label = payLabel(state, record.service.kind);
  const payStep = record.service.steps.find((step) => step.kind === 'pay');
  return {
    state,
    canSettle,
    labelZh: label.zh,
    labelEn: label.en,
    ...(payStep !== undefined ? { stationId: payStep.stationKind } : {}),
  };
}


const UNIFORM_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  supermarket_staff: { zh: '超市员工制服', en: 'Supermarket Uniform' },
  hair_salon: { zh: '美容院围裙', en: 'Salon Apron' },
  bus_clerk: { zh: '售票员制服', en: 'Clerk Uniform' },
  bus_driver: { zh: '公交司机制服', en: 'Driver Uniform' },
};

/** 岗位 → 制服只读投影（与各场景渲染角色时的 uniform 同一条映射；不改存档穿搭） */
function uniformOfRole(venueId: string, roleId: string): RoleUniformProjection | null {
  const uniform =
    venueId === 'supermarket'
      ? 'supermarket_staff'
      : venueId === 'hair_salon'
        ? 'hair_salon'
        : venueId === 'bus_company' && roleId === 'clerk'
          ? 'bus_clerk'
          : venueId === 'bus_company' && roleId === 'driver'
            ? 'bus_driver'
            : null;
  if (!uniform) return null;
  const label = UNIFORM_LABELS[uniform];
  if (!label) return null;
  return { id: 'uniform:' + uniform, uniform, labelZh: label.zh, labelEn: label.en, source: 'npc-uniform' };
}

/** 岗位允许的工作区权限：读场所登记表的 metadata.workZones（没有配置 = 空数组，不猜） */
function workZonePermissionsOf(venue: VenueDefinition, roleId: string): readonly string[] {
  const table = venue.metadata?.workZones;
  if (!table || typeof table !== 'object') return [];
  const zones = (table as Record<string, unknown>)[roleId];
  return Array.isArray(zones) ? zones.filter((z): z is string => typeof z === 'string') : [];
}

/** 岗位班次键：公交售票按 server 墙钟的当地时刻归班（与场景 shiftKeyNow 同一条 shared 规则）；其它岗位没有班次合同 */
function shiftKeyOfRole(venueId: string, roleId: string, serverNowMs: number): string | null {
  if (venueId !== 'bus_company' || roleId !== 'clerk') return null;
  const local = localDateTime(serverNowMs);
  return busClerkShiftKey(local.dateKey, local.minuteOfDay);
}

function projectWorkOrder(record: ActiveServiceTaskRecord, order: readonly QueueTicket[], visibleNowMs: number, venue: VenueDefinition, serverNowMs: number): WorkOrderProjection {
  const required = record.service.steps.filter((step) => step.required !== false && step.kind !== 'pay');
  const current = required.find((step) => !record.completedStepIds.includes(step.stepId)) ?? null;
  const ticket =
    record.queueTicketId !== undefined
      ? order.find((t) => t.ticketId === record.queueTicketId)
      : order.find((t) => t.taskId === record.taskId);
  const ticketProjection = ticket ? projectTicket(ticket, order, visibleNowMs) : null;
  const stageLabel = STAGE_LABELS[record.authoritativeStage];
  return {
    taskId: record.taskId,
    venueId: record.venueId,
    serviceId: record.serviceId,
    serviceNameZh: record.service.nameZh,
    serviceNameEn: record.service.nameEn,
    kind: record.service.kind,
    role:
      record.roleId !== undefined
        ? {
            venueId: record.venueId,
            roleId: record.roleId,
            labelZh: record.service.nameZh,
            labelEn: record.service.nameEn,
            shiftKey: shiftKeyOfRole(record.venueId, record.roleId, serverNowMs),
            activeTaskRef: { taskId: record.taskId, ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}) },
            status: record.authoritativeStage,
            uniformRef: uniformOfRole(record.venueId, record.roleId),
            workZonePermissions: workZonePermissionsOf(venue, record.roleId),
            stepProgress: (() => {
              const stepIds = new Set(record.service.steps.map((step) => step.stepId));
              const completed = record.completedStepIds.filter((id) => stepIds.has(id));
              return { done: completed.length, total: record.service.steps.length, completedStepIds: completed };
            })(),
          }
        : null,
    ...(record.customerId !== undefined ? { customerId: record.customerId } : {}),
    authoritativeStage: record.authoritativeStage,
    clientDisplayStage: record.clientDisplayStage,
    stageLabelZh: stageLabel.zh,
    stageLabelEn: stageLabel.en,
    rehydrated: record.rehydrated,
    steps: record.service.steps.map((step) => ({
      stepId: step.stepId,
      kind: step.kind,
      labelZh: step.labelZh,
      labelEn: step.labelEn,
      required: step.required !== false,
      stationId: step.stationKind,
      done: record.completedStepIds.includes(step.stepId),
      current: current?.stepId === step.stepId,
    })),
    currentStep:
      current !== null
        ? {
            stepId: current.stepId,
            kind: current.kind,
            labelZh: current.labelZh,
            labelEn: current.labelEn,
            required: true,
            stationId: current.stationKind,
            done: false,
            current: true,
          }
        : null,
    progress: { done: required.filter((step) => record.completedStepIds.includes(step.stepId)).length, total: required.length },
    ticket: ticketProjection,
    visibleTimer: ticketProjection?.visibleTimer ?? null,
    pay: projectPay(record),
    stationId: record.stationId,
    anchorId: record.anchorId,
    ...(record.expiresAtServerMs !== undefined ? { expiresAtServerMs: record.expiresAtServerMs } : {}),
  };
}

/**
 * 把宿主此刻的状态投影成只读数据。纯函数：不改任何状态，不读 DOM；每个 tick 调一次也很便宜（只看本店的工单和未结的票）。
 */
export function projectService(source: ServiceProjectionSource): ServiceProjection {
  const { venue, runtime, queueManager, visibleClock, serverClock, closedReason } = source;
  const visibleNowMs = visibleClock.elapsedMs();
  const openTickets = queueManager.listTickets(venue.venueId).filter((ticket) => isOpenQueueTicketStatus(ticket.status));
  const order = serviceOrder(openTickets);
  const tickets = order.map((ticket) => projectTicket(ticket, order, visibleNowMs));
  const workOrders = runtime
    .listActiveTasks(venue.venueId)
    .filter((record) => !source.releasedTaskIds.has(record.taskId))
    .map((record) => projectWorkOrder(record, order, visibleNowMs, venue, serverClock.nowMs()));
  return {
    venueId: venue.venueId,
    venueNameZh: venue.nameZh,
    venueNameEn: venue.nameEn,
    open: !serverClock.isShopClosed(venue.operatingHours),
    closedReason,
    workOrders,
    tickets,
  };
}

// ───────────────────── 状态槽内容 ─────────────────────

function aheadText(ahead: number): Label | null {
  if (ahead <= 0) return null;
  return { zh: `前面 ${ahead} 位`, en: `${ahead} ahead` };
}

/**
 * 这位角色此刻最该看的那张工单：自己打工的（有岗位的；打工的总是这位角色）优先，其次是自己作为顾客的业务。
 * 别的顾客的业务（比如排在她后面那位）不上她的状态槽。
 */
export function primaryWorkOrderOf(projection: ServiceProjection, actorId?: string): WorkOrderProjection | null {
  const asWorker = projection.workOrders.find((order) => order.role !== null);
  if (asWorker) return asWorker;
  if (actorId === undefined) return null;
  return projection.workOrders.find((order) => order.customerId === actorId) ?? null;
}

/**
 * 顶部只读状态槽（sceneStatusSlot）的内容：有工单显示「岗位 / 业务 · 第几步 · 这一步是什么」或票号与叫号状态，
 * 叫号后 detail 带到柜台的倒计时整秒；没有工单但这位角色在排队，显示票号与前面几位；都没有返回 null（场景自己的状态照旧）。
 */
export function serviceStatusOf(projection: ServiceProjection, actorId?: string): SceneStatus | null {
  const mine = primaryWorkOrderOf(projection, actorId);
  if (mine) {
    const icon = KIND_ICONS[mine.kind];
    const progress = mine.progress.total > 0 ? { done: mine.progress.done, total: mine.progress.total } : undefined;
    const ticket = mine.ticket;
    if (ticket && ticket.status === 'called' && ticket.visibleTimer) {
      return {
        icon: '🔔',
        en: `Ticket ${ticket.ticketNumber} · ${ticket.visibleTimer.labelEn}`,
        zh: `号码 ${ticket.ticketNumber} · ${ticket.visibleTimer.labelZh}`,
        detailEn: `${ticket.visibleTimer.remainingSeconds}s`,
        detailZh: `${ticket.visibleTimer.remainingSeconds} 秒`,
        ...(progress ? { progress } : {}),
      };
    }
    if (ticket && ticket.status === 'waiting') {
      const ahead = aheadText(ticket.ahead);
      return {
        icon,
        en: `Ticket ${ticket.ticketNumber} · ${ticket.labelEn}${ahead ? ` · ${ahead.en}` : ''}`,
        zh: `号码 ${ticket.ticketNumber} · ${ticket.labelZh}${ahead ? ` · ${ahead.zh}` : ''}`,
        ...(progress ? { progress } : {}),
      };
    }
    if (mine.authoritativeStage === 'ready') {
      return {
        icon: '✅',
        en: `${mine.serviceNameEn} · ${mine.pay.labelEn}`,
        zh: `${mine.serviceNameZh} · ${mine.pay.labelZh}`,
        ...(progress ? { progress } : {}),
      };
    }
    if (mine.currentStep) {
      const index = mine.progress.done + 1;
      return {
        icon,
        en: `${mine.serviceNameEn} · Step ${index}/${mine.progress.total}`,
        zh: `${mine.serviceNameZh} · 第 ${index}/${mine.progress.total} 步`,
        detailEn: mine.currentStep.labelEn,
        detailZh: mine.currentStep.labelZh,
        ...(progress ? { progress } : {}),
      };
    }
    const display = DISPLAY_LABELS[mine.clientDisplayStage];
    return { icon, en: `${mine.serviceNameEn} · ${display.en}`, zh: `${mine.serviceNameZh} · ${display.zh}`, ...(progress ? { progress } : {}) };
  }
  const myTicket = actorId !== undefined ? projection.tickets.find((ticket) => ticket.actorRef === actorId) : undefined;
  if (myTicket) {
    const ahead = aheadText(myTicket.ahead);
    const text = ahead ? ` · ${ahead.en}` : '';
    const textZh = ahead ? ` · ${ahead.zh}` : '';
    if (myTicket.visibleTimer) {
      return {
        icon: '🔔',
        en: `Ticket ${myTicket.ticketNumber} · ${myTicket.visibleTimer.labelEn}`,
        zh: `号码 ${myTicket.ticketNumber} · ${myTicket.visibleTimer.labelZh}`,
        detailEn: `${myTicket.visibleTimer.remainingSeconds}s`,
        detailZh: `${myTicket.visibleTimer.remainingSeconds} 秒`,
      };
    }
    return { icon: '🎫', en: `Ticket ${myTicket.ticketNumber} · ${myTicket.labelEn}${text}`, zh: `号码 ${myTicket.ticketNumber} · ${myTicket.labelZh}${textZh}` };
  }
  return null;
}

function statusKeyOf(status: SceneStatus | null): string {
  if (!status) return '';
  return `${status.icon}|${status.en}|${status.zh}|${status.detailEn ?? ''}|${status.detailZh ?? ''}|${status.progress ? `${status.progress.done}/${status.progress.total}` : ''}`;
}

// ───────────────────── 互动面板的字幕 / 轻提醒 ─────────────────────

export interface ServiceMenuParts {
  readonly subtitleEn?: string;
  readonly subtitleZh?: string;
  /** 轻提醒条：叫号了 / 店关了 */
  readonly banner?: { readonly tone: 'info' | 'warn'; readonly en: string; readonly zh: string };
}

/**
 * 某个互动目标（设施实例 ID，或队列里的 actorRef）上的服务状态。字幕按「这件设施和这张工单是什么关系」写：
 * 此刻该做的那一步的工位 → 这一步；票所在的工位 / 排队的人 → 票号与叫号状态；付款 / 交回的工位 → 付款状态；
 * 工单本身的工位 → 阶段。叫到号是 info 轻提醒，店关了（打烊 / 被接管）是 warn 轻提醒。没有相关的工单返回空对象（面板照旧）。
 */
export function serviceMenuParts(projection: ServiceProjection, targetId: string): ServiceMenuParts {
  const parts: { subtitleEn?: string; subtitleZh?: string; banner?: ServiceMenuParts['banner'] } = {};
  if (projection.closedReason !== null) {
    parts.banner =
      projection.closedReason === 'takeover'
        ? { tone: 'warn', en: "This character's session has ended", zh: '这位角色的会话已经结束了' }
        : { tone: 'warn', en: 'The shop is closed', zh: '店铺已经打烊了' };
  }
  // 场景的面板 targetId 可能带地图前缀（如 bus_company:ticket_counter），场所目录的工位 ID 是裸设施 ID
  const bareTargetId = targetId.includes(':') ? targetId.slice(targetId.indexOf(':') + 1) : targetId;
  const matches = (id: string | undefined): boolean => id === targetId || id === bareTargetId;
  const ticketText = (ticket: TicketProjection): Label => ({
    en: `${ticket.labelEn}${ticket.ahead > 0 ? ` · ${ticket.ahead} ahead` : ''}`,
    zh: `${ticket.labelZh}${ticket.ahead > 0 ? ` · 前面 ${ticket.ahead} 位` : ''}`,
  });
  const callBanner = (ticket: TicketProjection): void => {
    if (ticket.status === 'called' && ticket.visibleTimer && parts.banner === undefined) {
      parts.banner = { tone: 'info', en: `Ticket ${ticket.ticketNumber} called, go to the counter`, zh: `号码 ${ticket.ticketNumber} 叫到了，请到柜台` };
    }
  };
  const related = projection.workOrders.find(
    (order) =>
      matches(order.stationId) ||
      matches(order.anchorId) ||
      matches(order.currentStep?.stationId) ||
      matches(order.pay.stationId) ||
      matches(order.ticket?.stationId) ||
      matches(order.customerId),
  );
  if (related) {
    const ticket = related.ticket;
    if (ticket) callBanner(ticket);
    const atPayStation = matches(related.pay.stationId) || matches(related.stationId) || matches(related.anchorId);
    let subtitle: Label;
    if (related.authoritativeStage === 'ready' && atPayStation) {
      subtitle = { en: related.pay.labelEn, zh: related.pay.labelZh };
    } else if (matches(related.currentStep?.stationId)) {
      subtitle = { en: `Step ${related.progress.done + 1}/${related.progress.total} · ${related.currentStep!.labelEn}`, zh: `第 ${related.progress.done + 1}/${related.progress.total} 步 · ${related.currentStep!.labelZh}` };
    } else if (ticket && (matches(ticket.stationId) || matches(related.customerId) || matches(ticket.actorRef))) {
      subtitle = ticketText(ticket);
    } else if (matches(related.pay.stationId)) {
      subtitle = { en: related.pay.labelEn, zh: related.pay.labelZh };
    } else {
      const display = DISPLAY_LABELS[related.clientDisplayStage];
      subtitle = { en: display.en, zh: display.zh };
    }
    parts.subtitleEn = subtitle.en;
    parts.subtitleZh = subtitle.zh;
    return parts;
  }
  const ticket = projection.tickets.find((t) => matches(t.stationId) || matches(t.actorRef));
  if (ticket) {
    callBanner(ticket);
    const text = ticketText(ticket);
    parts.subtitleEn = text.en;
    parts.subtitleZh = text.zh;
  }
  return parts;
}

/** 把服务状态合进场景自己的面板配置：场景已经写了字幕 / 提醒的保留场景的，服务状态只补空位 */
export function decorateServiceMenu(config: ObjectMenuConfig, parts: ServiceMenuParts): ObjectMenuConfig {
  return {
    ...config,
    ...(config.subtitleEn === undefined && parts.subtitleEn !== undefined ? { subtitleEn: parts.subtitleEn } : {}),
    ...(config.subtitleZh === undefined && parts.subtitleZh !== undefined ? { subtitleZh: parts.subtitleZh } : {}),
    ...(config.banner === undefined && parts.banner !== undefined ? { banner: parts.banner } : {}),
  };
}

// ───────────────────── 渲染挂钩 ─────────────────────

export interface ServiceProjectionBindingOptions {
  /** 这位角色（领域事件的 actorId）：状态槽优先显示她的工单 / 她的票；省略用宿主的 actorId */
  readonly actorId?: string;
  /** 场景的互动面板：宿主状态变化时，面板正开在带服务状态的目标上就就地刷新（update 不是激活入口，没开就一直关着） */
  readonly panel?: Pick<EntityInteractionPanel, 'isOpen' | 'targetId' | 'update'>;
}

export interface ServiceProjectionBinding {
  /** 此刻的只读投影（每次现算，很便宜） */
  projection(): ServiceProjection;
  /** 状态槽此刻显示的内容（与注册给 sceneStatusSlot 的一致） */
  status(): SceneStatus | null;
  /** 把服务状态合进场景的面板配置（字幕 / 轻提醒）；之后宿主状态变化时会按这份配置就地刷新 */
  decorate(config: ObjectMenuConfig): ObjectMenuConfig;
  /** 现在就重算一次并通知状态槽 */
  refresh(): void;
  dispose(): void;
}

/**
 * 把投影接到现有的两个界面上（不新增 HUD 组件、不新增 CSS）：
 * - sceneStatusSlot：注册成只读状态源（宿主的 scope 负责注销），内容变化（含倒计时整秒变化）才通知重画；
 * - objectActionMenu：场景建面板配置时调 decorate()；宿主状态变化（非 tick）时，面板正开在相关目标上就 update 它。
 *   倒计时的秒数只在状态槽里走，面板不跟着每秒重画。
 */
export function createServiceProjectionBinding(host: SceneServiceHost, opts: ServiceProjectionBindingOptions = {}): ServiceProjectionBinding {
  const actorId = opts.actorId ?? host.actorId ?? undefined;
  let cachedStatus: SceneStatus | null = serviceStatusOf(projectService(host), actorId);
  let statusKey = statusKeyOf(cachedStatus);
  let lastConfig: ObjectMenuConfig | null = null;
  let disposed = false;
  const statusListeners = new Set<() => void>();

  const decorate = (config: ObjectMenuConfig): ObjectMenuConfig => {
    lastConfig = config;
    return decorateServiceMenu(config, serviceMenuParts(projectService(host), config.targetId));
  };

  const recompute = (): boolean => {
    const next = serviceStatusOf(projectService(host), actorId);
    const key = statusKeyOf(next);
    const changed = key !== statusKey;
    cachedStatus = next;
    statusKey = key;
    return changed;
  };
  const notifyStatus = (): void => {
    for (const fn of [...statusListeners]) fn();
  };
  const refreshPanel = (): void => {
    const panel = opts.panel;
    if (!panel || !lastConfig || !panel.isOpen || panel.targetId !== lastConfig.targetId) return;
    panel.update(decorate(lastConfig));
  };

  const offStatus = host.scope.own(
    registerSceneStatusSource({
      getStatus: () => cachedStatus,
      subscribe: (fn) => {
        statusListeners.add(fn);
        return () => statusListeners.delete(fn);
      },
    }),
  );
  const offHost = host.scope.own(
    host.on((event) => {
      if (disposed) return;
      const changed = recompute();
      if (changed) notifyStatus();
      if (event.type !== 'tick') refreshPanel();
    }),
  );

  return {
    projection: () => projectService(host),
    status: () => cachedStatus,
    decorate,
    refresh(): void {
      if (recompute()) notifyStatus();
      refreshPanel();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      offStatus();
      offHost();
    },
  };
}
