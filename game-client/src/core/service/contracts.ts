/**
 * 59 号方案（V1）：统一职业、服务工单、顾客调度及教育任务核心契约（纯 TS，零 DOM 依赖）。
 *
 * 审计修正（59 号）：场所 / 岗位 / 业务 / 会话 / 工单 / 步骤的引用与权威生命周期只有一份定义，
 * 在 shared/service/service-contracts.ts（游戏客户端、服务端共用）；这里只再导出，并补上纯客户端才需要的类型
 * （展示阶段、队列票据、运行层管理的资源、结算适配器、水合快照）。shared/ 不 import game-client/。
 *
 * §3.3 的 VenueDefinition / ServiceDefinition / QueueTicket 在这里落地；与方案字段名的出入逐条写在类型注释里
 * （原则：名字沿用仓库里已经过测试的那一个，含义不变；只有真实存在的数据才设为必填）。
 */
import type {
  AuthoritativeTaskStage,
  OpenAuthoritativeTaskStage,
  ResourceRef,
  RoleId,
  ServiceId,
  ServiceStepKind,
  ServiceStepSpec,
} from '../../../../shared/service/service-contracts';

export type {
  ActiveTaskProjection,
  AuthoritativeTaskStage,
  JobId,
  OpenAuthoritativeTaskStage,
  ResourceRef,
  RoleId,
  ServiceId,
  ServiceStepKind,
  ServiceStepSpec,
  SessionRef,
  TaskRef,
  VenueId,
} from '../../../../shared/service/service-contracts';

import { SHOP_IDS } from '../../../../shared/clock/worldSchedule';

export const CORE_VENUES = SHOP_IDS;
export type CoreVenueId = typeof CORE_VENUES[number];

/** 客户端展示/演出阶段（展示阶段无法产生权威工资） */
export type ClientDisplayStage =
  | 'idle'
  | 'hired'
  | 'requesting'
  | 'arriving'
  | 'requested'
  | 'seated'
  | 'performing'
  | 'verifying'
  | 'ready_checkout'
  | 'checking_out'
  | 'reconciling'
  | 'departing';

/** 顾客排队策略标识（59 号 §4.2） */
export const QUEUE_POLICY_IDS = ['ticketed', 'single_customer', 'physical_fifo', 'none', 'appointment'] as const;
export type QueuePolicyId = (typeof QUEUE_POLICY_IDS)[number];

/** 队列叫号票状态（§4.2：waiting → called → serving → completed；missed / cancelled / expired 各是独立分支） */
export const QUEUE_TICKET_STATUSES = ['waiting', 'called', 'serving', 'completed', 'missed', 'cancelled', 'expired'] as const;
export type QueueTicketStatus = (typeof QUEUE_TICKET_STATUSES)[number];
/** 还在队里 / 还在工位上的票（未到终态） */
export type OpenQueueTicketStatus = Extract<QueueTicketStatus, 'waiting' | 'called' | 'serving'>;
/** 终态：completed 是办完了；其余三个都没办成 */
export type TerminalQueueTicketStatus = Exclude<QueueTicketStatus, OpenQueueTicketStatus>;

export function isOpenQueueTicketStatus(status: QueueTicketStatus): status is OpenQueueTicketStatus {
  return status === 'waiting' || status === 'called' || status === 'serving';
}

/**
 * 运行层管理的一项资源种类：人员租约、队列位、工位占用、动作锁，以及三类预览效果（外观 / 库存 / 金钱）。
 * 申请顺序与逆序释放只在 serviceRollback.ts 的 RESOURCE_ACQUIRE_ORDER 写一份。
 */
export type ManagedResourceKind =
  | 'participantLease'
  | 'queueSlot'
  | 'stationOccupancy'
  | 'actionLock'
  | 'inventoryPreview'
  | 'moneyPreview'
  | 'previewAppearanceOverride';

/** 运行层里一项被管理资源的句柄（与 §3.3 指向真实设施的 ResourceRef 不是一回事：这是客户端临时占用） */
export interface ManagedResourceRef {
  readonly kind: ManagedResourceKind;
  readonly id: string;
  readonly ownerId?: string;
}

/** 场所营业时间配置（使用 24 小时制分钟数，如 21:00 = 21 * 60 = 1260）；真实场所的数值来自 shared/clock/worldSchedule.ts 的营业表 */
export interface VenueOperatingHours {
  readonly openMinute: number;
  readonly closeMinute: number;
  /** 可选班次截止时间（例如公交司机 21:45 = 1305）；只约束 shiftCutoffRoleIds 里的岗位 */
  readonly shiftCutoffMinute?: number;
  /** 班次截止约束哪些岗位（公交公司只有司机）；省略 = 有截止就约束全部岗位 */
  readonly shiftCutoffRoleIds?: readonly string[];
}

/** 场所定义（§3.3 VenueDefinition） */
export interface VenueDefinition {
  /** §3.3 id：场所 ID。首批四个地点沿用 ShopId（= 原场景 mapId） */
  readonly venueId: string;
  /** 所属场景的地图 id（VenueId 与 mapId 是两个字段；首批四域同值）。测试夹具场所可以没有 */
  readonly mapId?: string;
  readonly nameZh: string;
  readonly nameEn: string;
  /** §3.3 queuePolicyId：场所默认的排队策略；某项业务可以用 ServiceDefinition.queuePolicyId 覆盖 */
  readonly queuePolicy: QueuePolicyId;
  /** §3.3 participantPolicyId：谁能在这家店当员工 / 顾客的资格策略 ID（人员租约层按它筛候选；四域 = 场所 ID） */
  readonly participantPolicyId: string;
  /**
   * §3.3 scheduleId 的落地：营业时间与班次截止。四个真实场所的日程就是 shared 营业表按场所 ID 的那一条
   * （没有第二张日程表可以指），所以直接带解析后的营业时间，不再存一个只有一种解析结果的键。
   */
  readonly operatingHours: VenueOperatingHours;
  /** §3.3 roles：这家店的既有工作岗位（shared 的岗位清单） */
  readonly roleIds: readonly RoleId[];
  /** §3.3 services：这家店的业务 ID（都登记在 ServiceRegistry 里） */
  readonly serviceIds: readonly ServiceId[];
  /** §3.3 stationRefs：这家店全部真实设施 / 站位 */
  readonly stationRefs: readonly ResourceRef[];
  /** 物理队列的排队位（队首在前，都是 stationRefs 之一）；没有物理队列的场所不带 */
  readonly queueSpotIds?: readonly string[];
  /** 叫号后去的工位，按柜台号 1..n 排（都是 stationRefs 之一）；省略 = 只有 serviceAnchorId 一个 */
  readonly serviceStationIds?: readonly string[];
  /** 顾客等候的设施（stationRefs 之一） */
  readonly waitingAnchorId: string;
  /** 默认服务工位（stationRefs 之一） */
  readonly serviceAnchorId: string;
  readonly exitAnchorId?: string;
  readonly supportsPreviewAppearance?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** 业务的种类（§3.3 ServiceDefinition.kind）：购物、顾客接受服务、打工、运输、银行业务 */
export const SERVICE_KINDS = ['purchase', 'service', 'work', 'transport', 'bank'] as const;
export type ServiceKind = (typeof SERVICE_KINDS)[number];

/**
 * §3.3 workflowId：合法转换表的名字。首批只有一张 venue_task（serviceRuntime.ts 的 TASK_TRANSITIONS：
 * issued → active → ready → settling → settled，cancelled / expired 只从未结阶段进入）。
 */
export const SERVICE_WORKFLOW_IDS = ['venue_task'] as const;
export type ServiceWorkflowId = (typeof SERVICE_WORKFLOW_IDS)[number];

/** §3.3 的七种步骤种类（值在 shared/service/service-contracts.ts 的 ServiceStepKind；这里列出用于审计） */
export const SERVICE_STEP_KINDS = ['listen', 'pick', 'operate', 'move', 'verify', 'pay', 'deliver'] as const satisfies readonly ServiceStepKind[];

/** 服务定义（§3.3 ServiceDefinition） */
export interface ServiceDefinition {
  /** §3.3 id：业务 ID（真实目录里就是岗位、取号业务或开始它的权威命令） */
  readonly serviceId: string;
  readonly venueId: string;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly kind: ServiceKind;
  readonly steps: readonly ServiceStepSpec[];
  /** §3.3 actorRequirements：能承接这项业务的岗位（工作任务 = 它的岗位；顾客业务为空 = 任何顾客） */
  readonly actorRequirements: readonly string[];
  /** §3.3 stationCapability：做这项业务的工位需要的能力名（57 号设施能力合同）；四域用工位 ID 表达，暂不填 */
  readonly stationCapability?: string;
  /** §3.3 queuePolicyId：覆盖场所默认的排队策略；省略 = 用场所的 */
  readonly queuePolicyId?: QueuePolicyId;
  readonly workflowId: ServiceWorkflowId;
  /**
   * §3.3 settlementAdapterId：结算走哪个适配器。适配器按场所注册（ServiceRegistry），所以四域 = 场所 ID；
   * 不需要权威结算的业务（图书借阅这类）不填，运行层也就不向它要适配器。
   */
  readonly settlementAdapterId?: string;
  /**
   * §3.3 learningProfileId：这项业务的学习模板。首批就是 core/difficulty.ts 五个既有难度维度里它真实记录的那一个
   * （超市收银 / 采购帮手 math_checkout、补货 math_restock、美容院工单 english_listen）；不记学习证据的业务不带。
   */
  readonly learningProfileId?: string;
  /** 需要服务端权威结算（工资 / 扣款只认回执） */
  readonly requiresSettlementAuthority: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** 队列票据（§4.2 QueueTicket） */
export interface QueueTicket {
  readonly ticketId: string;
  /** §4.2 稳定序号：同一家场所内从 1 递增，不回收 */
  readonly ticketNumber: number;
  readonly venueId: string;
  readonly serviceId: string;
  /** §4.2 actorRef：排队的人（NPC 顾客 / 访客 / 玩家）的 ID */
  readonly actorRef: string;
  readonly policy: QueuePolicyId;
  readonly sessionId?: string;
  readonly taskId?: string;
  /** §4.2 stationRef：这张票此刻占着的工位（柜台 / 服务椅 / 排队位的设施 ID）；同一张票最多一个 */
  stationRef?: string;
  /** 取号机分到的柜台（银行双柜台）；其它策略不带 */
  readonly counterNo?: number;
  status: QueueTicketStatus;
  readonly enqueuedAtVisibleMs: number;
  /** §4.2 callDeadline：叫号后过了这个可见时刻还没到工位就算过号（可见时钟，页面隐藏时冻结） */
  callDeadlineVisibleMs?: number;
  calledAtVisibleMs?: number;
  servingAtVisibleMs?: number;
  finishedAtVisibleMs?: number;
  /** 物理队列：顾客走到自己排队位的可见时刻（队首到位才接待） */
  arrivedAtVisibleMs?: number;
  /** 过号重叫的时刻：重叫的票排在所有等候的票前面 */
  recalledAtVisibleMs?: number;
  /** 物理队列里的位置（0 = 队首）；不在物理队列里为 undefined */
  spotIndex?: number;
}

/** 工作流事件携带的稳定命令引用（§3.3：stable commandId + expectedVersion） */
export interface WorkflowCommandRef {
  /** 稳定的命令 ID：丢包重试、双击都复用同一个（就是服务端 economy_operations 的幂等键） */
  readonly commandId: string;
  /** 客户端认为的云端资产版本（CAS）；null = 不做版本比对 */
  readonly expectedVersion: number | null;
}

/** 权威结算回执 */
export interface SettlementReceipt {
  readonly taskId: string;
  readonly authoritative: true;
  readonly stage: 'settled';
  readonly settledAtMs: number;
  /** 实际到账的工资 / 花掉的总额（只来自服务端回执；场所数据里没有金额） */
  readonly rewardCoins?: number;
  /** 结算后的云端资产版本（领域事件的 revision 用；回执里没有就不带） */
  readonly serverRevision?: number;
  readonly commandId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** 权威取消回执 */
export interface CancelReceipt {
  readonly taskId: string;
  readonly stage: 'cancelled' | 'expired';
  readonly cancelledAtMs: number;
  readonly reason: string;
}

/** 服务端权威结算适配器契约 */
export interface ServiceSettlementAdapter {
  readonly adapterId: string;
  readonly venueId: string;
  /** 是否为生产权威适配器（非权威适配器在生产模式下将被拒绝） */
  readonly isAuthoritative: boolean;
  issue?(input: {
    taskId: string;
    venueId: string;
    serviceId: string;
    customerId?: string;
    roleId?: string;
    sessionId?: string;
    command: WorkflowCommandRef;
  }): Promise<{ taskId: string; stage: AuthoritativeTaskStage }>;
  settle(input: {
    taskId: string;
    venueId: string;
    serviceId: string;
    customerId?: string;
    roleId?: string;
    payload?: Readonly<Record<string, unknown>>;
    command: WorkflowCommandRef;
  }): Promise<SettlementReceipt>;
  cancel(input: {
    taskId: string;
    venueId: string;
    reason: string;
    command?: WorkflowCommandRef;
  }): Promise<CancelReceipt>;
}

/** 活跃工单水合快照（补充 1：进店恢复服务端未结工单；由 ActiveTaskProjection 转换而来） */
export interface RehydrateTaskSnapshot {
  readonly taskId: string;
  readonly venueId: string;
  readonly serviceId: string;
  /** 服务的对象；没有顾客的工单（补货、公交驾驶、借阅）不带 */
  readonly customerId?: string;
  readonly roleId?: string;
  readonly sessionId?: string;
  readonly authoritativeStage: OpenAuthoritativeTaskStage;
  readonly completedStepIds?: readonly string[];
  readonly previewAppearanceKeys?: readonly string[];
  readonly stationId?: string;
  readonly queueSlotId?: string;
  readonly issuedAtServerMs: number;
  readonly expiresAtServerMs?: number;
  /** 签发这张工单的稳定命令 ID（重复提交时凭它幂等） */
  readonly commandId?: string;
}

// ───────────────────── 权威命令提交失败的分类（59 号 §5.3「网络异常分清明确拒绝和结果未知」） ─────────────────────

/**
 * 一条权威命令提交失败的结果（与 storage/economyGateway 的失败结果、场所适配器抛给运行层的失败同形：只看这几个字段）。
 * 分类放在内核契约里写成纯函数：场所适配器（core/service/venues/*）不 import storage / ui，网关再导出同一份——
 * 「结果未知」只判一次，不在网关和每个场所各抄一遍。
 */
export interface CommandFailureLike {
  readonly code: string;
  readonly retryable: boolean;
  readonly offline: boolean;
  /**
   * 服务端拒绝时的 HTTP 状态（ApiError.status）；没有收到服务端答复的（本地挡下 / 断网 / 超时 / 结果未知）不带。
   * 服务端的约定：同一个失败码靠它分情形——COMMAND_REJECTED 的 409 是「这笔已是终态」，400 是「请求内容不对、业务还在」。
   */
  readonly status?: number;
}

/**
 * 结果未知：网关标了 retryable 或 offline（IN_FLIGHT / OFFLINE / NETWORK_TIMEOUT / UNKNOWN / SAVE_CONFLICT / TEMPORARY_UNAVAILABLE）。
 * 未知结果下服务端可能已经办了：不清句柄、不重新签发、不本地发薪，同一 commandId 再试由服务端幂等重放。
 */
export function isUnknownCommandResult(failure: CommandFailureLike): boolean {
  return failure.retryable || failure.offline;
}

/**
 * 服务端明确拒绝（不是结果未知）里「这笔已经是终态」的那种：COMMAND_REJECTED 且不是 400。
 * 服务端各处 COMMAND_REJECTED 的约定：409 = 已结算 / 已领过 / 已超时 / 已取消（economy.ts 的 complete_market_work、claim_reward，
 * beauty.ts 的工单），重发也不会变；400 = 请求内容不对（清单没完成、工种与凭据不一致、找零不对），业务还在服务端，改正后再试。
 * 没带 HTTP 状态的（不是服务端的答复）分不开两种情形，按终态算：宁可本地放掉（服务端那行按自己的截止时刻过期），不让一笔
 * 办不成的工单永远挂着。
 */
export function isSettledCommandRejection(failure: CommandFailureLike): boolean {
  return failure.code === 'COMMAND_REJECTED' && failure.status !== 400;
}
