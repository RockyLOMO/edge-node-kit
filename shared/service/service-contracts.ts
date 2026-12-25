/**
 * 59 号方案 §3.3 / §5.1 / §5.3：统一职业、服务工单与顾客调度的公共契约（游戏客户端、服务端共用）。
 *
 * - 这里只放类型和少量纯数据。除 `import type` 以外不依赖任何其它模块（shared 模块在运行时互不 import，
 *   所以服务端可以用 Node 直接加载本文件）；`shared/` 不 import game/ 或 server/；
 * - 与 shared/protocol.ts 的旧 DTO 兼容：不改任何旧表、旧 DTO。四张旧任务表 + 乘车表的原始状态由这里的状态表
 *   无损投影到 59 公共权威生命周期（issued / active / ready / settling / settled / cancelled / expired）；
 * - 同一定义只写一份：game/src/core/service/contracts.ts 与 server/src/service/serviceLifecycle.ts 都从这里再导出。
 *   各状态的取值逐条对照过 server/src/economy/economy.ts、beauty.ts、bus.ts 与 server/src/db.ts 的表定义。
 */
import type { BeautyRoleId } from '../actor/appearance.ts';
import type { BusRideStatusDto, BusWorkJobDto, ServiceWorkStatusDto, ShopOperationStatus } from '../protocol.ts';
import type { ShopId } from '../clock/worldSchedule.ts';
import type { FashionJobStage } from './fashionWork.ts';

// ───────────────────── 标识 ─────────────────────

/**
 * 营业场所。首批四个地点沿用现有 ShopId（= 原场景 mapId）与原任务 ID，兼容旧 DTO；
 * VenueId 与 mapId 是两个字段（未来一张地图可以有多个服务站），现在四者同值。
 */
export type VenueId = ShopId;

/** 超市三个岗位：服务端 issue_market_work_task 的 jobKind（与 game/src/core/scene/supermarket/marketCommerce.ts 的 SupermarketJobType 同值） */
export type MarketRoleId = 'shopping_assistant' | 'stock_clerk' | 'cashier';
/** 美容院三个岗位：issue_service_work 的 role（目录在 shared/actor/appearance.ts） */
export type SalonRoleId = BeautyRoleId;
/** 公交两个岗位：issue_bus_work_task 的 job（bus_work_tasks.job 的 CHECK 约束） */
export type BusRoleId = BusWorkJobDto;
/** 59 号首批 8 个既有工作岗位（超市 3 + 美容院 3 + 公交 2）。银行没有玩家岗位：保安、柜员是 NPC */
export const FASHION_CUSTOMERS = ['chloe', 'lin', 'brown', 'lucas', 'nora', 'timmy'] as const;
export const FASHION_ROLE_IDS = [
  'boutique_guide', 'boutique_stylist', 'boutique_cashier', 'boutique_stock',
  'boutique_pack', 'boutique_photographer', 'boutique_designer',
] as const;
export type FashionRoleId = typeof FASHION_ROLE_IDS[number];
/** 时尚馆岗位对应的学习难度维度：收银用数学结算，其余岗位用英语听力。 */
export function fashionLearningDimension(role: FashionRoleId): 'math_checkout' | 'english_listen' {
  return role === 'boutique_cashier' ? 'math_checkout' : 'english_listen';
}
export type RoleId = MarketRoleId | SalonRoleId | BusRoleId | FashionRoleId;

/**
 * 工作任务的工种标识——服务端签发任务时认的那个字段，与岗位一一对应：
 * 超市 issue_market_work_task.jobKind、美容院 issue_service_work.role、公交 issue_bus_work_task.job。
 */
export type JobId = RoleId;

/**
 * 一项业务的标识，取真实目录里已有的 ID（见 game/src/core/service/fourVenuesAdapter.ts 的四大场所目录）：
 * 顾客业务用它开始的那条权威命令（checkout_purchase / beauty_service_purchase / purchase_bus_pass / reserve_bus_ride），
 * 工作任务用工种（shopping_assistant … / wash_assistant … / clerk、driver），银行业务用取号时选的业务（exchange / deposit / withdraw / inquiry）。
 */
export type ServiceId = string;

export const MARKET_ROLE_IDS: readonly MarketRoleId[] = ['shopping_assistant', 'stock_clerk', 'cashier'];
export const SALON_ROLE_IDS: readonly SalonRoleId[] = ['wash_assistant', 'hair_stylist', 'makeup_artist'];
export const BUS_ROLE_IDS: readonly BusRoleId[] = ['clerk', 'driver'];
/** 每个营业场所的既有工作岗位（与 shared/actor/appearance.ts 的 BEAUTY_ROLE_IDS 同值，由测试核对） */
export const VENUE_ROLE_IDS: Readonly<Record<VenueId, readonly RoleId[]>> = {
  supermarket: MARKET_ROLE_IDS,
  bank: [],
  hair_salon: SALON_ROLE_IDS,
  bus_company: BUS_ROLE_IDS,
  boutique: FASHION_ROLE_IDS,
};
export const ROLE_IDS: readonly RoleId[] = Object.values(VENUE_ROLE_IDS).flat();

export function isRoleId(value: unknown): value is RoleId {
  return typeof value === 'string' && (ROLE_IDS as readonly string[]).includes(value);
}

// ───────────────────── 会话、工单与步骤引用 ─────────────────────

/** 场所会话引用（一次进店办事：谁、在哪家店、以什么岗位；会话由服务端营业会话 / 原来访记录标识） */
export interface SessionRef {
  readonly sessionId: string;
  readonly venueId: VenueId;
  readonly characterId: string;
  readonly roleId?: RoleId;
}

/**
 * 工单引用 = 会话 + 工单号、岗位与业务。
 * 没有顾客的工单（补货、公交驾驶）不带 customerId。
 */
export interface TaskRef extends SessionRef {
  readonly taskId: string;
  readonly roleId: RoleId;
  readonly serviceId: ServiceId;
  readonly customerId?: string;
}

// ───────────────────── 设施引用与服务步骤规格（59 号 §3.3） ─────────────────────

/**
 * 一处真实设施 / 站位的引用（§3.3 ResourceRef）：哪张地图、哪个设施实例（场景定义 SceneDef.objects 的 instanceId）、
 * 设施上的哪个交互锚点。§3.3 把 anchorId 列为必填，这里是可选——已核对的例外：超市的站位（marketCatalog.ts 的
 * standX / standY）和银行的锚点（bankSceneDef.ts 的 approachX / approachY）只有坐标没有锚点 ID，无处可填；
 * 有真实锚点 ID 的地方（美容院服务椅的 approachAnchorId、公交排队位与设施的锚点）都填上，省略 = 该设施的默认接近点。
 */
export interface ResourceRef {
  readonly mapId: string;
  readonly entityId: string;
  readonly anchorId?: string;
}

/**
 * 一步服务的种类（§3.3）：听需求、取货、操作、走位、核验、付款、交付。
 * 付款类的步骤就是结算本身，在 ready 之后办，不计入「到 ready 之前必须做完」的步骤（运行层的就绪守卫按这条算）。
 */
export type ServiceStepKind = 'listen' | 'pick' | 'operate' | 'move' | 'verify' | 'pay' | 'deliver';

/**
 * 服务步骤规格（§3.3 ServiceStepSpec）：这一步是什么种类、在哪做、由谁核验、双语标签、是否必做；
 * 预览外观键只用于美容院这类有临时外观的服务。
 * 四个真实场所里 stepId 就是那一步的权威命令种类（见 game/src/core/service/fourVenuesAdapter.ts）。
 */
export interface ServiceStepSpec {
  readonly stepId: string;
  readonly kind: ServiceStepKind;
  readonly labelZh: string;
  readonly labelEn: string;
  /** 做这一步的工位：真实设施的实例 ID（场景定义里的 entityId） */
  readonly stationKind: string;
  /** 工位上具体哪个锚点；省略 = 该设施的默认接近点 */
  readonly anchor?: ResourceRef;
  /** 这一步对应的公共动作事务 ID（57 号动作层的 actionId）；纯命令步骤没有 */
  readonly actionId?: string;
  /** 这一步由谁核验：领域验证器的 ID。四域里就是这一步的权威命令种类；服务端才是权威，这里只指名 */
  readonly verificationId: string;
  /** 学习证据规格 ID（教育任务模板用，59 号 §6.1）；没有教育内容的步骤不带 */
  readonly evidenceSpecId?: string;
  /** 省略 = 必做 */
  readonly required?: boolean;
  readonly previewAppearanceKey?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

// ───────────────────── 权威生命周期与旧表状态投影 ─────────────────────

/**
 * 59 公共权威生命周期（服务端各旧表的实际状态由下面的状态表映射进来，不改表枚举）：
 * issued 已签发 → active 进行中 → ready 可以结算 → settling 结算中 → settled 已结算；
 * cancelled 取消、expired 过期是两个独立终态。旧表里没有 settling：服务端的结算是同一事务里一步完成的。
 */
export const AUTHORITATIVE_TASK_STAGES = [
  'issued',
  'active',
  'ready',
  'settling',
  'settled',
  'cancelled',
  'expired',
] as const;
export type AuthoritativeTaskStage = (typeof AUTHORITATIVE_TASK_STAGES)[number];
/** 仍未结、进店 / 重连时需要恢复的阶段 */
export type OpenAuthoritativeTaskStage = Extract<AuthoritativeTaskStage, 'issued' | 'active' | 'ready'>;

export function isOpenTaskStage(stage: AuthoritativeTaskStage): stage is OpenAuthoritativeTaskStage {
  return stage === 'issued' || stage === 'active' || stage === 'ready';
}

/** 记着「已开始的事」的权威表（都不改结构） */
export type AuthoritativeTaskSource =
  | 'shop_operations'
  | 'market_work_tasks'
  | 'service_work_tasks'
  | 'bus_work_tasks'
  | 'bus_rides'
  | 'fashion_jobs';

export const TASK_SOURCES: readonly AuthoritativeTaskSource[] = [
  'shop_operations',
  'market_work_tasks',
  'service_work_tasks',
  'bus_work_tasks',
  'bus_rides',
  'fashion_jobs',
];

/** 超市打工任务表 market_work_tasks 的原始状态（server/src/economy/economy.ts：签发写 active，交回写 done；过期不改状态，看 expires_at） */
export type MarketWorkStatus = 'active' | 'done';
/** 公交工作任务表 bus_work_tasks 的原始状态（server/src/db.ts 的 CHECK 约束；放回 / 过期都是 expired） */
export type BusWorkStatus = 'issued' | 'completed' | 'expired';

// ── 逐表对照（左：表里的原始状态；右：59 公共阶段）──

/** shop_operations（超市购物 / 超市工单 / 银行业务的业务记录） */
export const SHOP_OPERATION_STATUS_TO_STAGE: Readonly<Record<ShopOperationStatus, AuthoritativeTaskStage>> = {
  started: 'active',
  completed: 'settled',
  cancelled: 'cancelled',
};

/** market_work_tasks（超市三岗位的打工任务） */
export const MARKET_WORK_STATUS_TO_STAGE: Readonly<Record<MarketWorkStatus, AuthoritativeTaskStage>> = {
  active: 'active',
  done: 'settled',
};

/** service_work_tasks（美容院三岗位的服务工单；与协议 ServiceWorkStatusDto 同一组值） */
export const SERVICE_WORK_STATUS_TO_STAGE: Readonly<Record<ServiceWorkStatusDto, AuthoritativeTaskStage>> = {
  issued: 'issued',
  servicing: 'active',
  ready_checkout: 'ready',
  settled: 'settled',
  cancelled: 'cancelled',
  expired: 'expired',
};

/** bus_work_tasks（公交售票 / 司机工作任务） */
export const BUS_WORK_STATUS_TO_STAGE: Readonly<Record<BusWorkStatus, AuthoritativeTaskStage>> = {
  issued: 'issued',
  completed: 'settled',
  expired: 'expired',
};

/**
 * bus_rides（公交乘车：顾客的运输业务）。reserved 占座未付款 = 已签发；paid 车费已付、aboard 在车上 = 进行中；
 * alighted 到站下车 = 已结算；cancelled = 取消（已付款而取消的是退款后取消）。
 */
export const BUS_RIDE_STATUS_TO_STAGE: Readonly<Record<BusRideStatusDto, AuthoritativeTaskStage>> = {
  reserved: 'issued',
  paid: 'active',
  aboard: 'active',
  alighted: 'settled',
  cancelled: 'cancelled',
};

/**
 * fashion_jobs（70 号星光时尚馆七岗位工单）：阶段值本身就是 59 公共生命周期；
 * settling 仍在服务端结算事务里，不是进店恢复的未结阶段（OpenAuthoritativeTaskStage 不含 settling）。
 */
export const FASHION_JOB_STATUS_TO_STAGE: Readonly<Record<FashionJobStage, AuthoritativeTaskStage>> = {
  issued: 'issued',
  active: 'active',
  ready: 'ready',
  settling: 'settling',
  settled: 'settled',
  cancelled: 'cancelled',
  expired: 'expired',
};

export const TASK_STATUS_TO_STAGE: Readonly<Record<AuthoritativeTaskSource, Readonly<Record<string, AuthoritativeTaskStage>>>> = {
  shop_operations: SHOP_OPERATION_STATUS_TO_STAGE,
  market_work_tasks: MARKET_WORK_STATUS_TO_STAGE,
  service_work_tasks: SERVICE_WORK_STATUS_TO_STAGE,
  bus_work_tasks: BUS_WORK_STATUS_TO_STAGE,
  bus_rides: BUS_RIDE_STATUS_TO_STAGE,
  fashion_jobs: FASHION_JOB_STATUS_TO_STAGE,
};

/**
 * 59 标准阶段名 + 全部权威表原始状态 → 公共阶段。各表里同名的原始状态含义一致（completed / cancelled / expired / issued 在每张表里
 * 都映射到同一个阶段），所以可以合并成一张表；万一将来某张表新增了同名异义的状态，加载时就在这里抛错，而不是悄悄映射错。
 */
const FLAT_STATUS_TO_STAGE: ReadonlyMap<string, AuthoritativeTaskStage> = (() => {
  const flat = new Map<string, AuthoritativeTaskStage>();
  for (const stage of AUTHORITATIVE_TASK_STAGES) flat.set(stage, stage);
  for (const [source, table] of Object.entries(TASK_STATUS_TO_STAGE) as [AuthoritativeTaskSource, Readonly<Record<string, AuthoritativeTaskStage>>][]) {
    for (const [rawStatus, stage] of Object.entries(table)) {
      const previous = flat.get(rawStatus);
      if (previous !== undefined && previous !== stage) {
        throw new Error(`Task status "${rawStatus}" of ${source} maps to "${stage}" but already maps to "${previous}" elsewhere`);
      }
      flat.set(rawStatus, stage);
    }
  }
  return flat;
})();

/** 把旧表里的原始状态无损映射到 59 公共权威生命周期；不认识的状态直接抛错，不猜 */
export function projectAuthoritativeTaskStage(rawStatus: string): AuthoritativeTaskStage {
  const normalized = rawStatus.trim().toLowerCase();
  const mapped = FLAT_STATUS_TO_STAGE.get(normalized);
  if (!mapped) {
    throw new Error(`Unknown legacy service task status: "${rawStatus}"`);
  }
  return mapped;
}

/**
 * 某张表里的一条记录现在对应哪个「仍未结」的阶段；已结算 / 已取消 / 已过期返回 null。
 * 状态不属于这张表（比如把乘车状态传给任务表）是调用方的错误：直接抛错。
 */
export function projectOpenTaskStage(source: AuthoritativeTaskSource, rawStatus: string): OpenAuthoritativeTaskStage | null {
  const table = TASK_STATUS_TO_STAGE[source];
  if (!table) throw new Error(`Unknown task source: "${source}"`);
  const stage = table[rawStatus];
  if (stage === undefined) throw new Error(`Status "${rawStatus}" does not belong to table ${source}`);
  return isOpenTaskStage(stage) ? stage : null;
}

// ───────────────────── 进店恢复用的只读投影 ─────────────────────

/** 超市打工工单的工作目标（market_work_tasks.targets_json 的一条：在架商品的 sku 与数量，交回时服务端逐条核对） */
export interface MarketWorkTargetRef {
  readonly sku: string;
  readonly qty: number;
}

/**
 * 服务端把一张旧表里的记录投影成 59 公共生命周期的只读结果，供进店 / 重连时恢复未结的工单（补充 1 的水合）。
 * 只读：不带任何可被客户端改写的金额或进度；工资 / 资产只认服务端回执。
 * 各字段都能从现有 DTO / 表得到，所以不需要给 shared/protocol.ts 加字段。
 */
export interface ActiveTaskProjection {
  readonly taskId: string;
  readonly venueId: VenueId;
  /** 这笔业务是什么：银行业务 exchange…；超市 / 美容院 / 公交岗位；乘车的线路 */
  readonly serviceId: ServiceId;
  readonly stage: OpenAuthoritativeTaskStage;
  /** 投影来自哪张权威表 */
  readonly source: AuthoritativeTaskSource;
  /** 表里的原始状态，原样保留 */
  readonly rawStatus: string;
  /** 以什么岗位在做（顾客业务没有） */
  readonly roleId?: RoleId;
  /** 服务的对象（美容院工单是实名 NPC 顾客；没有顾客的工单不带） */
  readonly customerId?: string;
  readonly issuedAtMs: number;
  /** 服务端时钟下过了这个时刻就过期；表里没有截止时刻则不带 */
  readonly expiresAtMs?: number | null;
  /** 已经完成的步骤 */
  readonly completedStepIds?: readonly string[];
  /** 这笔业务此刻应该在的工位（真实设施 / 站位 ID） */
  readonly stationId?: string;
  /** 开始这笔业务时的云端资产版本（shop_operations 有） */
  readonly serverRevision?: number;
  /**
   * 超市打工工单（source = market_work_tasks）的工作目标：market_work_tasks.targets_json 原样拆开（服务端签发时按
   * resolveSupermarketSku 归一过的 sku 与数量），客户端刷新页面后据此重建货单 / 补货清单接着做。其它业务不带。
   */
  readonly targets?: readonly MarketWorkTargetRef[];
  /** 超市打工工单的难度档（market_work_tasks.difficulty_tier）；其它业务不带 */
  readonly difficultyTier?: 1 | 2 | 3;
}
