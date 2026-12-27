/**
 * 会话级居民运行服务（WorldNpcService）：25 位实名居民（含超市顾客）与银行来客的时间线、
 * 现实时间投影、暂停 / 招手 / 让路 / 借调，以及按需（空闲分片）编译时间线。
 *
 * 43 号 R01–R03 / R07–R09 的落点：
 * - 时间线按真实时间永远推进：没有「个人时间偏移」，被叫住只是这个人此刻不走（实际状态被冻结）；
 *   交互结束后从实际位置走向此刻时间线上的有效目标；
 * - 借调（玩家业务临时借用某位居民）必须显式给出每一站的地图与锚点、借用方与收尾方式，
 *   锚点不存在 / 身份不允许 / 路线不可达时整笔拒绝，状态不变；借调与恢复都从实际位置出发，跨图走真实门户；
 * - 查询（timelineOf / placement / schedulePlacement）不触发同步编译：没编译好之前返回 null，
 *   由空闲队列或显式 prewarm / ensureResident 编译；
 * - 座位先到先得：被玩家或别的居民占了的人改站到 fallback（真实锚点），同一段日程里不会突然跳上座位；
 * - 25 位居民住在 43 号新增的住宅里：出门从自家门淡入，回家走到自家门口淡出进屋（在家 = 时间线上带 homeUnitId 的
 *   offstage 段，逻辑位置，没有室内地图）；公寓十四户共用一扇门：出门按单元号错峰，进屋按到达先后排队——
 *   时间线由两遍编译排好队，走实际位置的人另有运行层的门闸（npcActual.SharedDoorGate）兜底；
 * - 匿名来客按「日期 + 进店时刻」编号，跨日自动清理；退出登录 / 切换角色时 reset()。
 * - 统一的人员申请 requestParticipant（59 号 §4.1）：地点 + 任务 + 角色借员工 / 居民顾客，或要一位访客（不在名册里的临时人物，
 *   独立实例 ID、真实走路、有上限、按地点规则进场）；沿用租约句柄、任务幂等、到期释放，不另建调度器。
 * - 57 号 §4.3 / §4.5（接在刚合并的移动核心上）：场景挂载时经 registerVenueNpcCollision 登记这张地图的实体注册表，转发给
 *   npcRuntime.registerNpcCollision（走实际位置的人按它扫掠、时间线路线按它绕行），并把这张地图上按时间线走的人（没被叫住 /
 *   借调，没有实际状态）每帧同步进注册表的动态层（npc:<id>）：玩家 / 宠物 / 走实际位置的人把他们当硬碰撞体——以前只有被
 *   disturb 过的人（npcActual 接入）才在动态层里，站在柜台边的路人是可以穿过去的。时间线本身不因此改变一个字节。
 * 这里不做渲染：场景通过 npcProjection 的 SceneNpcLayer 订阅当前地图上的投影。
 */
import { canJoinResidentPool } from '../../../core/actor/humanNpcs';
import { BUS_FLEET_SEEDS, boardingDoor, type BusAtDoor, type BusId, type BusRouteId, type BusStopId, type TransitParticipantPort } from '../../../core/scene/bus_company/busContracts';
import { busStopAnchors48, type BusStopAnchors48 } from '../../../core/scene/town/townProps';
import { TransitDoorPassage } from '../../../core/scene/transit/transitDoor';
import type { FacingDir, NpcDef } from '../../../core/types';
import type { NavGrid, Vec2 } from '../../../core/home/roomNav';
import {
  PORTAL_FADE_SEC,
  TOWN_MAP,
  clearNpcCollision,
  compileResidentTimelines,
  compileVisitor,
  placementAt,
  npcPortalItinerary,
  registerNpcCollision,
  routePlanStats,
  setLandmarkScheduler,
  worldRoutePlanner,
  npcActorId,
  npcGridOf,
  npcSegmentAllowed,
  type NpcPlacement,
  type NpcTimeline,
  type SeatInfo,
} from '../../../core/scene/actor/npcRuntime';
import {
  advanceNpcContact,
  canNpcLand,
  actualPlacement,
  createNpcActual,
  landNpcActor,
  releaseNpcActor,
  DOOR_ENTRY_COOLDOWN_MS,
  scheduledDestination,
  setDestination,
  SharedDoorGate,
  stepNpcActual,
  stepNpcStop,
  withSeatFallback,
  type ActualEnv,
  type NpcActual,
  type NpcDestination,
  type NpcStopContact,
} from '../../../core/scene/actor/npcActual';
import { createActorMotion, type ActorYieldRequest, type MotionCollisionContext } from '../../../core/scene/movement/actorMovement';
import { findYieldRoute, routeBlockingDirection } from '../../../core/scene/navigation/actorRoutes';
import { Rng } from '../../../core/rng';
import { marketVisitorStops, planMarketVisit, type MarketVisitPlan, type MarketVisitor } from '../../../core/scene/supermarket/marketVisitorPlan';
import { MARKET_SHELF_CAPACITY, canBorrowMarketTrolley, MarketTrolleyLease, MARKET_YIELD_DISTANCE, MARKET_YIELD_LOOK_AHEAD, MARKET_YIELD_RETRY_MS, marketRestockStations, marketRestockStop, marketShelfStaffAnchor, marketShelfStationOfBrowseAnchor, marketShelfSkus, marketShouldYield, takeMarketShelfItem, createClerkCargo, clerkCargoUnits, loadClerkCargoFromWarehouse, placeOneClerkCargoItem, returnClerkCargoToWarehouse, MARKET_CLERK_LOAD_CAPACITY, MARKET_CLERK_PLACE_INTERVAL_MS, MARKET_TROLLEY_RESTOCK_LIMIT_SECONDS, type MarketShelfStationId } from '../../../core/scene/supermarket/marketNpcWork';
import { cartGlidePoint } from '../../../core/scene/supermarket/cartGlide';
import { rackSlotLocalX } from '../../../core/scene/supermarket/marketCartSlots';
import type { MarketCartPool } from '../../../core/scene/supermarket/marketCartPool';
import type { OccupancyManager } from '../../../core/scene/navigation/spatialAnchors';
import { MARKET_CART_FORWARD_REACH, type MarketDoorActor, type MarketDoors } from '../../../core/scene/supermarket/marketDoors';
import { MARKET_GATE_OPENINGS, MARKET_STAFF_TROLLEY_PROBE, MARKET_STATION_LAYOUT } from '../../../core/scene/supermarket/marketLayout';
import { NPC_FOOTPRINT, PUSHING_NPC_FOOTPRINT, pushedBodyPoint } from '../../../core/scene/movement/actorFootprints';
import { canOccupy, type ActorFootprint } from '../../../core/scene/navigation/collision';
import type { EntityGeometryRegistry } from '../../../core/scene/entityRegistry';
import { currentGateRevision } from '../../../core/scene/mapRegistry';
import { HOME_DOORS } from '../../../core/scene/town/townHomes';
import {
  BANK_VISITORS,
  RESIDENT_SCHEDULES,
  RIDER_WAIT_SECONDS,
  scheduleForHours,
  npcProfileFor,
  type NpcActivityId,
  type NpcSchedule,
  type VisitorTemplate,
  type ScheduleStop,
} from '../../../core/scene/actor/npcSchedules';
import { anchorPoint } from '../../../core/scene/navigation/worldAnchors';
import { localDaySeconds, worldClock } from '../../../core/scene/clock/worldClock';
import type { ShopId } from '../../../../../shared/clock/worldSchedule';
import { registerMetricsProvider } from '../rendering/renderDiagnostics';

export const RESIDENT_IDS: readonly string[] = RESIDENT_SCHEDULES.map((s) => s.npcId);

export type NpcPauseReason = 'hail' | 'talk' | 'yield' | 'hold' | 'summon';

interface PauseState {
  reason: NpcPauseReason;
  sinceMs: number;
  /** 自动解除的现实时刻（毫秒时间戳）；省略 = 一直等到显式恢复 */
  untilMs?: number;
}

const PAUSE_RANK: Readonly<Record<NpcPauseReason, number>> = { summon: 0, yield: 1, hail: 2, talk: 3, hold: 4 };

/** 实际状态多久没被推进就作废（场景已离开、没人看）：之后回到时间线上的位置 */
export const ACTUAL_TTL_MS = 3000;
/** 匿名来客时间线缓存上限（条） */
const VISITOR_CACHE_MAX = 64;

export const VISITOR_TEMPLATES: Readonly<Record<string, VisitorTemplate>> = {
  bank: BANK_VISITORS,
};

/** 匿名来客的实例 ID：按「日期 + 进店时刻」确定，同一天同一时刻的来客是同一个人，隔天不串号 */
export function visitorId(mapId: string, dateKey: string, startMinute: number): string {
  return `visitor:${mapId}:${dateKey}:${startMinute}`;
}

export function parseVisitorId(id: string): { mapId: string; dateKey: string; minute: number } | null {
  const parts = id.split(':');
  if (parts.length !== 4 || parts[0] !== 'visitor' || !Object.hasOwn(VISITOR_TEMPLATES, parts[1]) || !parts[2] || !parts[3]) return null;
  const minute = Number(parts[3]);
  if (!Number.isInteger(minute) || minute < 0 || minute >= 1440) return null;
  return { mapId: parts[1], dateKey: parts[2], minute };
}

interface MarketVisitSlot {
  readonly visitor: MarketVisitor;
  stops: ScheduleStop[];
  readonly token: number;
  readonly retriedShelves: Set<string>;
  shelfClaim: string | null;
  generation: number;
  id: string | null;
  availableAt: number;
  index: number;
  stopContact?: NpcStopContact;
  reservation: string | null;
  attempts: number;
  checkedOut: boolean;
  /** 66 号：本次到站已经拿过一件的接触键（同一站接触只拿一次，离站 / 再次来访才重置） */
  lastTakeKey: string | null;
}
type ResidentRoster = ReadonlyMap<string, Pick<NpcDef, 'likes'>>;
interface MarketVisitState {
  readonly roster: ResidentRoster;
  readonly used: Set<string>;
  readonly dayKey: string;
  readonly slots: MarketVisitSlot[];
  nextEntryMs: number;
}
const MARKET_MAP = 'supermarket';
const CART_PUSH_IN_DURATION_MS = 780;
const MARKET_QUEUE = ['m_queue_1', 'm_queue_3'] as const;
const marketQueueSlot = (anchor: string): string => `supermarket:npc-anchor:${anchor}`;

// ───────────────────── 借调（租约） ─────────────────────

/**
 * 借调方（租约 owner）：营业地点的 ID，开放取值——由地点登记自己的借调资格（registerLeaseOwner），
 * 这里不按店名分支（59 号 F02）。现有的三家（supermarket / bank / hair_salon）是默认登记。
 */
export type LeaseOwner = ShopId | (string & Record<never, never>);

/** 员工资格：居民日程的工作地（NpcSchedule.duty.mapId）等于它的就是这家店的员工；这家店没有员工写 null */
export interface LeaseStaffEligibility {
  readonly dutyMapId: string;
}

/**
 * 顾客资格：
 * - residents：任何实名居民都可以当这家店的顾客；
 * - none：这家店不借调居民当顾客。
 * excludeStaffOf：这些地点的当班员工不会被借来当顾客（在岗员工离不开自己的岗位；按居民日程的当班归属
 * duty.mapId 判定，被排除的地点即使场景没挂载 / 还没登记也照样排除）。
 */
export type LeaseCustomerEligibility =
  | { readonly kind: 'residents'; readonly includeNeighbours?: boolean; readonly excludeStaffOf?: readonly LeaseOwner[] }
  | { readonly kind: 'none' };

/**
 * 参与者的种类（59 号 §4.1）：员工是这家店的在岗居民；居民顾客是来办事的实名居民；
 * 访客是不在 25 位居民名册里的临时人物（公交公司来客、美容院散客），有独立的实例 ID，不写居民存档。
 */
export type ParticipantKind = 'staff' | 'resident_customer' | 'visitor';

/**
 * 一家地点接待访客的规则（纯数据）：从哪个门的锚点进场、同时在场的上限（满了就 BUSY，不无限生成）、
 * 轮转用的外观预设 ID（渲染层按 appearancePresetId 取外观；公交公司登记现有六个市民预设）。
 * 进场锚点所在地图必须有 NPC 路线图和锚点表（worldAnchors / npcRuntime.graphOf），访客才走得到第一站。
 */
export interface LeaseVisitorPolicy {
  readonly spawn: { readonly mapId: string; readonly anchorId: string };
  readonly maxConcurrent: number;
  readonly appearances: readonly string[];
}

/** 一家地点登记的借调资格：纯数据，leaseRoleOf / requestParticipant 按它判定；不写居民名单 */
export interface LeaseOwnerDef {
  readonly id: LeaseOwner;
  readonly labelEn: string;
  readonly labelZh: string;
  readonly staff: LeaseStaffEligibility | null;
  readonly customer: LeaseCustomerEligibility;
  /** A social invitation keeps normal walking pace, including unmapped stretches. */
  readonly normalCommute?: boolean;
  /** 这家地点的人员资格策略 ID：任务按哪条策略签发（requestParticipant.eligiblePolicyId）要对得上，按旧策略签发的任务不借人 */
  readonly participantPolicyId?: string;
  /** 接待访客的规则；没登记 = 这家店不接待访客（requestParticipant kind='visitor' → FORBIDDEN） */
  readonly visitor?: LeaseVisitorPolicy;
}

/**
 * 默认登记的三家（与 43 / 52 号的判定结果一致，只是资格从居民日程的工作地来，不再写死居民名单）：
 * - 超市：职员是在超市上班的居民；其余居民都能当工单顾客，但银行和时尚馆（boutique）的当班职员不借
 *   （他们走不开；时尚馆员工即使场景没挂载也按日程的当班归属排除）；
 * - 银行：职员是在银行上班的居民；不借调顾客；
 * - 美容院：只有安娜在岗；其余居民都能当顾客。
 *
 * 59 号 §4.1 的人员资格策略：超市登记的 participantPolicyId 就是四域目录里那一条（core/service/fourVenuesAdapter.ts：
 * participantPolicyId = 场所 ID，即 'supermarket'），由 doc59Participant 与目录逐字核对。以前这里没登记，requestParticipant 的
 * 策略检查对超市是空转的——按旧策略签发的工单顾客申请照样借得到人；登记之后对不上一律 POLICY_MISMATCH。
 * 银行 / 美容院的场景还没把策略 ID 写进申请，等它们的场景接入时再登记（现在登记等于把它们的申请全拒掉）。
 */
export const DEFAULT_LEASE_OWNERS: readonly LeaseOwnerDef[] = [
  {
    id: 'supermarket',
    labelEn: 'Star Supermarket',
    labelZh: '星光超市',
    staff: { dutyMapId: 'supermarket' },
    customer: { kind: 'residents', includeNeighbours: true, excludeStaffOf: ['bank', 'boutique'] },
    participantPolicyId: 'supermarket',
  },
  {
    id: 'bank',
    labelEn: 'Starlight Bank',
    labelZh: '星光银行',
    staff: { dutyMapId: 'bank' },
    customer: { kind: 'none' },
  },
  {
    id: 'hair_salon',
    labelEn: 'Starlight Beauty Salon',
    labelZh: '星光美容院',
    staff: { dutyMapId: 'hair_salon' },
    customer: { kind: 'residents' },
  },
];

const leaseOwners = new Map<LeaseOwner, LeaseOwnerDef>();

/** 登记一家地点的借调资格（地点模块加载时 / 单测）；重复登记以最新的一次为准 */
export function registerLeaseOwner(def: LeaseOwnerDef): void {
  leaseOwners.set(def.id, Object.freeze({ ...def }));
}

/** 撤销登记（地点卸载 / 单测清理）：之后这家店的借调一律 FORBIDDEN。返回之前有没有登记过 */
export function unregisterLeaseOwner(owner: LeaseOwner): boolean {
  return leaseOwners.delete(owner);
}

/** 某家地点登记的借调资格（只读；没登记返回 undefined） */
export function leaseOwnerOf(owner: LeaseOwner): Readonly<LeaseOwnerDef> | undefined {
  return leaseOwners.get(owner);
}

/** 恢复成默认登记的三家（单测清理用） */
export function resetLeaseOwners(): void {
  leaseOwners.clear();
  for (const def of DEFAULT_LEASE_OWNERS) registerLeaseOwner(def);
}

resetLeaseOwners();

/**
 * 这位居民的工作地是不是这家店：按那家店登记的员工资格（它登记的工作地）比；
 * 那家店还没登记（场景未挂载，例如只在场景挂载时登记自己的时尚馆）时，地点 ID 就是日程里的工作地（VenueId = mapId），
 * 照样按当班归属判定，不依赖别的场景先加载。
 */
function worksAt(owner: LeaseOwner, dutyMapId: string | undefined): boolean {
  if (dutyMapId === undefined) return false;
  const def = leaseOwners.get(owner);
  if (def) return def.staff != null && dutyMapId === def.staff.dutyMapId;
  return dutyMapId === owner;
}

/**
 * 借用方能把这位居民当什么用：按地点登记的资格数据判，不按店名分支。
 * 先看是不是这家店的员工（工作地相同），再看能不能当顾客；没登记的地点谁也借不了。
 */
export function leaseRoleOf(owner: LeaseOwner, npcId: string, schedules: readonly NpcSchedule[]): 'staff' | 'customer' | null {
  const def = leaseOwners.get(owner);
  if (!def) return null;
  const dutyMapId = schedules.find((s) => s.npcId === npcId)?.duty?.mapId;
  if (def.staff && dutyMapId === def.staff.dutyMapId) return 'staff';
  if (def.customer.kind === 'none') return null;
  if (!canJoinResidentPool(npcId, def.customer.includeNeighbours)) return null;
  // 别家店的在岗员工走不开：这家店登记了不借哪些地点的员工
  if (def.customer.excludeStaffOf?.some((other) => worksAt(other, dutyMapId))) return null;
  return 'customer';
}

export interface LeaseHandle {
  readonly npcId: string;
  readonly owner: LeaseOwner;
  readonly taskId: string;
  readonly serial: number;
}

export interface LeaseStop {
  /** 站位所在地图（必填：没有「默认地图」） */
  readonly mapId: string;
  /** 站位锚点 ID（见 worldAnchors） */
  readonly anchorId: string;
  readonly activity: NpcActivityId;
  /** 到位后停几秒再走下一站；省略 = 立即继续 */
  readonly dwell?: number;
  readonly facing?: FacingDir;
  /** 可选落座信息（复用公共 SeatInfo / sitK 插值） */
  readonly seat?: SeatInfo;
}

export interface LeaseRequest {
  readonly owner: LeaseOwner;
  /** 业务工单 / 召回句柄标识（同 owner + taskId 重复 start 幂等；不同任务冲突返回 BUSY） */
  readonly taskId?: string;
  /** extendLease 时可显式携带原租约句柄做强匹配 */
  readonly handle?: LeaseHandle;
  readonly stops: readonly LeaseStop[];
  /** 最后一位到位后：stay 原地待命（被叫回岗位）；leave 淡出离场（工单顾客出店） */
  readonly final: 'stay' | 'leave';
}

export type LeaseResult =
  | { readonly ok: true; readonly handle: LeaseHandle }
  | { readonly ok: false; readonly code: 'UNKNOWN_NPC' | 'UNKNOWN_ANCHOR' | 'FORBIDDEN' | 'UNREACHABLE' | 'BUSY' | 'INVALID_HANDLE'; readonly detail: string };

/**
 * 统一的人员申请（59 号 §4.1）：谁（地点 + 任务 + 角色）要借人 / 要一位访客。沿用租约的 LeaseHandle、serial、任务幂等和真实路线，
 * 不另建调度器。资格仍按地点登记的数据判（leaseRoleOf）；访客按地点登记的 visitor 规则进场。
 */
export interface ParticipantRequest {
  readonly venueId: LeaseOwner;
  /** 业务任务 ID（必填）：同地点 + 同任务重复申请幂等返回同一个句柄；不同任务冲突 BUSY，不静默抢人 */
  readonly taskId: string;
  readonly kind: ParticipantKind;
  /** 岗位 / 顾客角色 ID（如 shopping_assistant、customer）：记在句柄上给场景核对，资格仍按地点登记的数据判 */
  readonly roleId: string;
  /** 任务按哪条资格策略签发：必须等于地点登记的 participantPolicyId（地点登记了策略 ID 时），对不上 → POLICY_MISMATCH */
  readonly eligiblePolicyId?: string;
  readonly stops: readonly LeaseStop[];
  /**
   * 最后一位到位后：stay 原地待命（接待、服务，直到释放 / 到期）、leave 淡出离场。省略 = stay；
   * 要顾客离场就 extendLease 续一段走到出口并带 final: 'leave'（与 43 号 R03 的工单顾客同一种用法）
   */
  readonly final?: 'stay' | 'leave';
  /** 过期时刻（毫秒时间戳，与 nowMs 同一个时钟）：到了就按持有方自己收尾释放，句柄随之失效；之后的旧回调凭句柄一律拒绝 */
  readonly expiresAtMs?: number;
  /** 候选居民（按优先顺序）；省略 = 按名册顺序找第一位合法且空闲的居民。visitor 不用 */
  readonly candidates?: readonly string[];
}

/** 参与者句柄：就是租约句柄（leaseArrived / extendLease / endLease 都直接用），多带种类 / 角色 / 过期 / 访客外观 */
export interface ParticipantHandle extends LeaseHandle {
  readonly kind: ParticipantKind;
  readonly roleId: string;
  readonly expiresAtMs?: number;
  /** 访客的外观预设（按地点登记的 appearances 轮转）；居民没有 */
  readonly appearancePresetId?: string;
}

export type ParticipantDenyCode =
  | 'UNKNOWN_NPC'
  | 'UNKNOWN_ANCHOR'
  | 'FORBIDDEN'
  | 'UNREACHABLE'
  | 'BUSY'
  | 'INVALID_HANDLE'
  /** 任务的 eligiblePolicyId 与地点登记的 participantPolicyId 对不上 */
  | 'POLICY_MISMATCH'
  /** 申请时 expiresAtMs 已经过去 */
  | 'EXPIRED'
  /** 候选里没有一位合法且空闲的居民（detail 列出每位的失败原因） */
  | 'NO_CANDIDATE';

export type ParticipantResult =
  | { readonly ok: true; readonly handle: ParticipantHandle }
  | { readonly ok: false; readonly code: ParticipantDenyCode; readonly detail: string };

/** 租约上的参与者信息：经 requestParticipant 借走的才有；startLease 的租约没有 */
interface ParticipantInfo {
  readonly kind: ParticipantKind;
  readonly roleId: string;
  readonly expiresAtMs?: number;
  readonly appearancePresetId?: string;
}

const PARTICIPANT_PREFIX = 'participant:';

// ───────────────────── 57 号 §4.3 / §4.5：场所登记的实体注册表 + 时间线上的人在动态层 ─────────────────────

/**
 * 场景挂载时经 registerVenueNpcCollision 登记的注册表（按地图）。记着它，WorldNpcService 每帧才能把这张地图上按时间线走的人
 * （没有实际状态的）同步进它的动态层；npcRuntime.npcCollisions 里那份是给走实际位置的人 / 路线规划用的碰撞上下文，
 * 语义不同（那边是「居民撞谁」，这边是「谁把居民当碰撞体」），不借用。
 */
const venueNpcRegistries = new Map<string, EntityGeometryRegistry>();

/** 访客参与者的实例 ID：地点 + 任务，独立于 25 位居民的 ID（不写居民存档）；同一任务重复申请还是同一个实例 */
export function participantInstanceId(venueId: string, taskId: string): string {
  return `${PARTICIPANT_PREFIX}${venueId}:${taskId}`;
}

/** 这个 ID 是不是访客参与者（而不是居民或按班表来的匿名来客 visitor:*） */
export function isParticipantId(id: string): boolean {
  return id.startsWith(PARTICIPANT_PREFIX);
}

/**
 * 访客的实际状态：在进场锚点以淡入出场（与过门到达同一个表现），没有时间线——去哪由租约的站点给，离场 / 到期 / 释放即撤场。
 * 初始形状与 npcActual.createNpcActual 一致（没有时间线，所以 dest 为空，由紧随其后的租约设目标）；57 号 §2.3 / §4.3 起实际状态
 * 多了「同一毫秒只推进一次」「顶住实体 / 被挤的计时」「此刻走路用的碰撞上下文」几项，访客照同一个初值建，之后和居民一样
 * 只经 stepNpcActual 这一条路推进（接注册表的动态层、撞实体不穿透、让路都在那里，这里不再手写第二套）。
 */
function createGuestActual(id: string, spawn: { readonly mapId: string; readonly x: number; readonly y: number; readonly facing?: FacingDir }, nowMs: number): NpcActual {
  return {
    npcId: id,
    mapId: spawn.mapId,
    motion: createActorMotion({ x: spawn.x, y: spawn.y }, spawn.facing ?? 'down'),
    stage: 'fading_in',
    alpha: 0,
    fadeLeftMs: PORTAL_FADE_SEC * 1000,
    hiddenAt: null,
    portalTo: null,
    dest: null,
    route: [],
    activity: 'leave',
    seat: null,
    seatPos: null,
    sitK: 0,
    walking: false,
    stuck: null,
    retryAtMs: 0,
    gateRev: currentGateRevision(),
    arrived: false,
    waitingForDoor: false,
    arrivals: 0,
    lastTickMs: nowMs,
    steppedAtMs: null,
    stallMs: 0,
    stalledReplanned: false,
    collision: null,
    collisionSource: undefined,
  };
}

interface LeaseState {
  readonly owner: LeaseOwner;
  readonly taskId: string;
  readonly stops: readonly LeaseStop[];
  readonly final: 'stay' | 'leave';
  index: number;
  /** 已经处理过的到位次数 */
  seen: number;
  /** 当前站点的剩余停留（毫秒）；0 = 不在停留 */
  waitMs: number;
  /** 正在等当前站点停留完再走下一站 */
  waiting: boolean;
  serial: number;
  /** 经 requestParticipant 借走的：种类 / 角色 / 过期（extendLease 续租时带走） */
  participant?: ParticipantInfo;
}

interface RuntimeNpc {
  timeline: NpcTimeline;
}

/**
 * 66 号：超市场景把实景货架 / 仓库库存接到运行层（真实引用，设施只读这些记录，不复制快照）。
 * 当班员工只在有真实缺口且仓库够出时才去对应展柜；来访顾客只在带车、在货架前接触时拿一件。
 */
export interface MarketStockBinding {
  readonly shelfStocks: Record<string, number>;
  readonly warehouseStocks: Record<string, number>;
  readonly canRestock: (sku: string) => boolean;
  readonly onChanged: () => void;
}

export interface MarketCartBinding {
  readonly pool: MarketCartPool;
  readonly onChanged: () => void;
}

type MarketClerkPhase = 'work' | 'rack' | 'trolley' | 'shelf' | 'return' | 'cart_collect' | 'cart_deliver';
const NO_CART_GLIDES: readonly never[] = [];

interface MarketClerkState {
  phase: MarketClerkPhase;
  stationId?: MarketShelfStationId;
  pendingStationId?: MarketShelfStationId;
  seq: number;
  destKey: string;
  borrowedAtKey?: string;
  loadedAtKey?: string;
  /** 员工载具里的真实 SKU 库存（全部预置 0 键，走公共 transferStock 与仓库/货架流转） */
  load: Record<string, number>;
  lastPlaceMs?: number;
  shelfDoneKey?: string;
  /** 员工把 1 辆回收购物车推到车架固定槽位的地面平滑推入过程 */
  cartGlide?: { from: Vec2; to: Vec2; startMs: number; durationMs: number; x: number; y: number };
}

export interface ScheduledBooking {
  readonly anchorId: string;
  readonly occupy: () => boolean;
  readonly release: () => void;
}
type ReserveStation = (npcId: string, anchorId: string) => ScheduledBooking | undefined;
interface ShopperProgress {
  checkedOut: boolean;
  lastTakeKey: string | null;
}
interface ActualEntry {
  shopping?: ShopperProgress & { borrowed: boolean; returned: boolean };
  station?: { key: string; reservation: ScheduledBooking; occupied: boolean };
  actual: NpcActual;
  pause: PauseState | null;
  lease: LeaseState | null;
  /** 座位被占、当前站在 fallback */
  seatFallback: boolean;
  marketContact?: NpcStopContact;
  trolleyDecision?: string;
  marketYieldSinceMs?: number;
  marketYieldUntilMs?: number;
  marketYieldRetryAtMs?: number;
  /** 由 PlayerWalker.actorYield 明确请求接手的让路（玩家到达 / 取消 / 放弃时经 releaseMarketActorYield 释放） */
  marketYieldExternal?: boolean;
  /** 途中让路：到达让路点后，玩家路线与近旁都已让开即提前结束让路恢复原站 */
  marketYieldEarlyRelease?: boolean;
  /** 当班员工的实景补货行程。场景临时重绑库存时保留已经完成的站点事务。 */
  clerk?: MarketClerkState;
}

/** 从一个实际位置到另一个位置，按这位居民在各张地图上的通行身份是否走得到 */
type TravelPoint = Vec2 & { mapId: string };

/** Reachability and duty admission share the same route, including every paired doorway. */
function travelSeconds(npcId: string, from: TravelPoint, to: TravelPoint, speed: number, footprint?: ActorFootprint): number {
  const plan = (mapId: string, a: Vec2, b: Vec2): number =>
    (worldRoutePlanner.plan(mapId, a, b, npcProfileFor(npcId, mapId), mapId === MARKET_MAP ? footprint : undefined)?.length ?? Infinity) / speed;
  const portals = npcPortalItinerary(from, to, npcProfileFor(npcId, from.mapId));
  if (!portals) return Infinity;
  let pos = from;
  let time = 0;
  for (const portal of portals) {
    const out = anchorPoint(portal.from.mapId, portal.from.anchorId);
    const inside = anchorPoint(portal.to.mapId, portal.to.anchorId);
    if (!out || !inside) return Infinity;
    time += plan(pos.mapId, pos, out) + PORTAL_FADE_SEC * 2;
    pos = inside;
  }
  return time + plan(pos.mapId, pos, to);
}

export type VisitAvailability = 'ready' | 'working' | 'shift' | 'seat' | 'route' | 'busy' | ResidentTransit['state'];

export interface WorldNpcStats {
  readonly compiled: number;
  readonly queued: number;
  readonly actuals: number;
  readonly leases: number;
  readonly visitorsCached: number;
  readonly compileMs: number;
  readonly stuck: readonly string[];
}

export interface ResidentTransit {
  readonly npcId: string;
  readonly from: BusStopId;
  readonly to: BusStopId;
  readonly routeId: BusRouteId;
  readonly state: 'waiting' | 'riding';
  readonly busId?: BusId;
}

export interface ResidentPresence {
  readonly npcId: string;
  readonly homeUnitId?: string;
  readonly placement: NpcPlacement | null;
  readonly lease: LeaseHandle | null;
  readonly transit?: ResidentTransit;
  readonly version: number;
}

type Journey = ResidentTransit & {
  readonly key: string;
  waitedMs: number;
  approach?: { bus: BusAtDoor; stop: BusStopAnchors48; target: NpcDestination; passage?: TransitDoorPassage };
  returning?: boolean;
  alight?: { point?: Vec2; stopId: BusStopId; retryMs: number };
};

export class WorldNpcService implements TransitParticipantPort {
  private readonly riderIds: readonly string[];
  private readonly stationAdapters = new Map<string, ReserveStation>();
  private readonly journeys = new Map<string, Journey>();
  /** One key per eligible resident. A fixed world clock must never start the same ride twice. */
  private readonly lastRide = new Map<string, string>();
  private lastWorldMs = 0;
  private nextHandoffMs = 0;
  private version = 0;
  private nextPresenceMs = 0;
  private readonly presenceListeners = new Set<() => void>();

  /** Read-only surfaces subscribe to the shared service clock, including the last cold-start compile. */
  onPresenceUpdate(listener: () => void): () => void {
    this.presenceListeners.add(listener);
    return () => { this.presenceListeners.delete(listener); };
  }
  /** 本服务的居民名册（默认 25 位实名居民；压力测试可注入更多） */
  private readonly schedules: readonly NpcSchedule[];
  private readonly ids: readonly string[];
  private readonly npcs = new Map<string, RuntimeNpc>();
  /** 被 disturb 过的居民的实际状态（被叫住、让路、借调）；其余直接读时间线 */
  private readonly actuals = new Map<string, ActualEntry>();
  /** 座位占用：座位键 → 居民 ID */
  private readonly seatOwners = new Map<string, string>();
  /** 每位居民当前这段日程的座位判定（同一段里结果不变） */
  private readonly seatClaims = new Map<string, { key: string; legKey: string; blocked: boolean }>();
  private seatTaken: (benchId: string, seat: 1 | 2, npcId: string) => boolean = () => false;
  private readonly warnings: string[] = [];
  private idleHandle: number | null = null;
  /** 编译队列（按优先级：先编当前地图用得到的居民） */
  private queue: string[] = [];
  private compileMs = 0;
  private leaseSerial = 0;
  /** 每家地点接待过几位访客（外观按它轮转：同一家店的访客依次用 appearances 里的下一个预设，不每帧随机） */
  private readonly guestSeq = new Map<string, number>();
  private visitorDate = '';
  private marketVisit: MarketVisitState | null = null;
  private previousMarketVisit: MarketVisitPlan | undefined;
  private previousMarketShoppers: ReadonlySet<string> = new Set();
  private marketVisitSeq = 0;
  private marketVisitSession: number | undefined;
  private marketVisitSalt = 0;
  private marketDoors?: MarketDoors;
  private readonly marketVisitors = new Map<string, MarketVisitSlot>();
  private marketOccupancy?: OccupancyManager;
  private readonly marketTrolley = new MarketTrolleyLease();
  private marketTrolleyAvailable: () => boolean = () => false;
  /** 场景未绑定实景库存时，员工按固定日程、顾客不改货架计数。 */
  private marketStock: MarketStockBinding | null = null;
  /** 员工、实名顾客和玩家共用真实车池。未绑定时没有借还车行为。 */
  private marketCarts: MarketCartBinding | null = null;
  private trolleyDistances = new Map<string, number>();
  private settingsRevision = worldClock.settingsRevision;
  private lastView: { mapId: string; player: Vec2; playerRoute?: readonly Vec2[] } | null = null;
  private marketYieldTarget?: { point: Vec2; expiresAtMs: number };
  /** 共用入户门的门闸（公寓十四户一扇门）：走实际位置的人进屋时按到达先后排队（43 号 §14.2） */
  private readonly doorGate = new SharedDoorGate(
    HOME_DOORS.filter((d) => d.unitIds.length > 1).map((d) => d.id),
    DOOR_ENTRY_COOLDOWN_MS,
  );
  /**
   * 本层登记进注册表动态层的时间线上的人：npc → 所在地图与那张注册表。只记经 registerVenueNpcCollision 登记过的地图；
   * 有实际状态的人由 npcActual 接入同一个 id（npc:<id>），这里跳过他们（见 syncTimelineActors）。
   */
  private readonly timelineActors = new Map<string, { readonly mapId: string; readonly registry: EntityGeometryRegistry }>();

  /** 时间线是否全部就绪（单测与诊断用） */
  get ready(): boolean {
    return this.ids.every((id) => this.npcs.has(id)) && this.queue.length === 0;
  }

  /** 本服务管理的居民 ID（顺序与名册一致） */
  get residentIds(): readonly string[] {
    return this.ids;
  }

  constructor(
    schedules: readonly NpcSchedule[] = RESIDENT_SCHEDULES,
    private readonly realClock: (worldMs: number) => number = (worldMs) => worldMs,
  ) {
    this.schedules = schedules;
    this.ids = schedules.map((s) => s.npcId);
    this.riderIds = schedules.filter((s) => s.entries.some((e) => e.transit)).map((s) => s.npcId).sort();
  }

  get compileWarnings(): readonly string[] {
    return this.warnings;
  }

  stats(): WorldNpcStats {
    const stuck: string[] = [];
    let leases = 0;
    for (const [id, entry] of this.actuals) {
      if (entry.actual.stuck) stuck.push(`${id}: ${entry.actual.stuck}`);
      if (entry.lease) leases++;
    }
    let visitors = 0;
    for (const id of this.npcs.keys()) if (id.startsWith('visitor:')) visitors++;
    return { compiled: this.npcs.size - visitors, queued: this.queue.length, actuals: this.actuals.size, leases, visitorsCached: visitors, compileMs: this.compileMs, stuck };
  }

  /**
   * 按班表此刻在某张地图上的居民人数（43 号 §7 诊断的「当前图 / 全局居民数」）。
   * 只读时间线，不改座位和实际状态；没编译好的不算。
   */
  scheduledOnMapCount(mapId: string, nowMs: number = worldClock.now()): number {
    let count = 0;
    for (const id of this.ids) {
      if (this.schedulePlacement(id, nowMs)?.mapId === mapId) count += 1;
    }
    return count;
  }

  private install(id: string, timeline: NpcTimeline): RuntimeNpc {
    for (const w of timeline.warnings) this.warnings.push(w);
    const entry: RuntimeNpc = { timeline };
    this.npcs.set(id, entry);
    this.nextHandoffMs = 0;
    // 这一位已经编好了：从空闲队列里撤下（显式预热先编完的，不再等空闲时段；否则没有 window 的环境里队列永远不清空）
    this.queue = this.queue.filter((queued) => queued !== id);
    return entry;
  }

  /** 与某人共用一扇门的同门住户（公寓十四户）；不是共用门的只有自己 */
  private doorGroup(id: string): readonly NpcSchedule[] {
    const me = this.schedules.find((s) => s.npcId === id);
    if (!me) return [];
    if (!me.homeExit || !me.homeUnitId) return [me];
    const mates = this.schedules.filter((s) => s.homeExit === me.homeExit && s.homeUnitId);
    return new Set(mates.map((s) => s.homeUnitId)).size > 1 ? mates : [me];
  }

  /**
   * 同步编译一位居民（交互、显式预热、单测用；查询路径不要用它）。
   * 同门各户一起走两遍编译（npcRuntime.compileResidentTimelines）：进门排队只取决于同门的日程，
   * 所以单独预热一位得到的也是和整镇一起编译完全相同的一份时间线。
   */
  ensureResident(id: string): NpcTimeline | null {
    const cached = this.npcs.get(id);
    if (cached) return cached.timeline;
    const group = this.doorGroup(id);
    if (!group.length) return null;
    for (const [npcId, timeline] of compileResidentTimelines(group.map((schedule) => scheduleForHours(schedule, worldClock.settings.hours)))) {
      if (!this.npcs.has(npcId)) this.install(npcId, timeline);
    }
    return this.npcs.get(id)?.timeline ?? null;
  }

  /** 同步编译一位匿名来客 */
  ensureVisitor(id: string): NpcTimeline | null {
    const cached = this.npcs.get(id);
    if (cached) return cached.timeline;
    const parsed = parseVisitorId(id);
    const template = parsed ? VISITOR_TEMPLATES[parsed.mapId] : undefined;
    if (!parsed || !template) return null;
    if (parsed.dateKey !== this.visitorDate) {
      this.visitorDate = parsed.dateKey;
      this.trimVisitors(parsed.dateKey);
    }
    return this.install(id, compileVisitor(template, parsed.minute, id)).timeline;
  }

  /** 显式编译某一位（居民或来客）；未知 ID 返回 null */
  ensureTimeline(id: string): NpcTimeline | null {
    return id.startsWith('visitor:') ? this.ensureVisitor(id) : this.ensureResident(id);
  }

  /** 把还没编译的居民排进空闲队列；order 靠前的先编（当前地图上的居民优先） */
  scheduleCompile(order: readonly string[] = this.ids): void {
    for (const id of [...order, ...this.ids]) {
      if (!this.npcs.has(id) && !this.queue.includes(id) && this.schedules.some((s) => s.npcId === id)) this.queue.push(id);
    }
    this.armIdle();
  }

  /** 显式预热：同步编译到预算用完为止，剩下的进空闲队列；返回已编译人数 */
  prewarm(ids: readonly string[], budgetMs = 12): number {
    const started = typeof performance !== 'undefined' ? performance.now() : 0;
    const before = this.npcs.size;
    for (const id of ids) {
      if (this.npcs.has(id)) continue;
      // 同门住户一起编译（公寓多户）：返回的是实际新编译的人数，不是请求的人数
      this.ensureResident(id);
      if (typeof performance !== 'undefined' && performance.now() - started >= budgetMs) break;
    }
    this.scheduleCompile(ids);
    return this.npcs.size - before;
  }

  private armIdle(): void {
    if (this.idleHandle !== null || typeof window === 'undefined' || !this.queue.length) return;
    const tick = (): void => {
      this.idleHandle = null;
      // 每个空闲时段只编一位：一次编译不可再切，编完就把帧让出去
      const id = this.queue.shift();
      if (id) {
        const started = typeof performance !== 'undefined' ? performance.now() : 0;
        try {
          this.ensureResident(id);
        } catch (error) {
          this.warnings.push(`${id}: compile failed (${error instanceof Error ? error.message : String(error)})`);
        }
        this.compileMs += typeof performance !== 'undefined' ? performance.now() - started : 0;
      }
      if (this.queue.length) this.armIdle();
      else for (const listener of this.presenceListeners) listener();
    };
    this.idleHandle = window.requestIdleCallback?.(() => tick(), { timeout: 500 }) ?? window.setTimeout(tick, 32);
  }

  /** 丢弃全部时间线与实际状态（切换角色、退出登录、测试或内容数据变化时用） */
  reset(): void {
    if (this.idleHandle !== null && typeof window !== 'undefined') {
      window.cancelIdleCallback?.(this.idleHandle);
      clearTimeout(this.idleHandle);
    }
    this.idleHandle = null;
    this.endMarketVisit();
    this.marketTrolley.reset();
    this.trolleyDistances.clear();
    this.lastWorldMs = 0;
    this.nextPresenceMs = 0;
    this.nextHandoffMs = 0;
    this.journeys.clear();
    this.lastRide.clear();
    this.version++;
    this.marketVisitSeq = 0;
    this.marketVisitSession = undefined;
    this.previousMarketVisit = undefined;
    this.previousMarketShoppers = new Set();
    this.npcs.clear();
    for (const id of this.actuals.keys()) this.dropActual(id);
    this.seatOwners.clear();
    this.seatClaims.clear();
    this.queue = [];
    this.warnings.length = 0;
    this.compileMs = 0;
    this.visitorDate = '';
    this.guestSeq.clear();
    this.lastView = null;
    this.doorGate.reset();
    // 时间线上的人在注册表动态层里的身体一并摘掉：名册都丢了，不留谁也看不见的碰撞体
    this.releaseTimelineActors();
  }

  /** 此刻在某扇共用入户门口排队的人（先到在前；诊断与单测用） */
  doorQueue(anchorId: string): readonly string[] {
    return this.doorGate.queueOf(anchorId);
  }

  /** 某人的时间线（未编译返回 null，不阻塞帧） */
  timelineOf(id: string): NpcTimeline | null {
    return this.npcs.get(id)?.timeline ?? null;
  }

  private seconds(nowMs: number): number {
    return localDaySeconds(nowMs).seconds;
  }

  private isPersistentActual(id: string, entry: ActualEntry): boolean {
    return entry.lease !== null || entry.pause !== null || this.marketVisitors.has(id) ||
      this.journeys.has(id) || entry.actual.waitingForDoor || entry.actual.portalTo != null;
  }

  private liveActual(id: string, nowMs: number): ActualEntry | null {
    const entry = this.actuals.get(id);
    if (!entry) return null;
    if (!this.isPersistentActual(id, entry) && this.realClock(nowMs) - entry.actual.lastTickMs > ACTUAL_TTL_MS) {
      this.dropActual(id);
      return null;
    }
    return entry;
  }

  /** 恢复暂停时刷新所有实际状态的 lastTickMs，避免弹窗超过 3 秒导致 NPC 租约 / 来客被误判超时 */
  touchActive(nowMs: number = worldClock.now()): void {
    for (const entry of this.actuals.values()) {
      entry.actual.lastTickMs = this.realClock(nowMs);
    }
  }

  private dropActual(id: string): void {
    const entry = this.actuals.get(id);
    const actual = entry?.actual;
    entry?.station?.reservation.release();
    if (entry?.shopping) this.marketCarts?.pool.releaseActorToReturn(id);
    if (actual) releaseNpcActor(actual);
    this.actuals.delete(id);
    this.nextHandoffMs = 0;
    const visitor = this.marketVisitors.get(id);
    if (visitor) {
      this.marketVisitors.delete(id);
      if (visitor.id === id) visitor.id = null;
    }
    this.releaseSeats(id);
    this.doorGate.forget(id);
  }

  private env(id: string, nowMs: number, dtMs: number): ActualEnv & { worldNowMs: number } {
    const timeline = this.npcs.get(id)?.timeline;
    const view = this.lastView;
    return {
      nowMs: this.realClock(nowMs),
      worldNowMs: nowMs,
      dtMs,
      speed: timeline?.speed ?? 96,
      player: view ? { mapId: view.mapId, x: view.player.x, y: view.player.y } : null,
      doorGate: this.doorGate,
      ...(this.marketDoors ? { marketDoors: this.marketDoors } : {}),
      marketVisitPermit: this.marketVisitors.get(id)?.checkedOut ?? this.actuals.get(id)?.shopping?.checkedOut,
      marketNpcCart: this.marketVisitorHasCart(id),
      marketNpcTrolley: this.marketTrolleyHeldBy(id),
    };
  }

  /** 最近一次 tick 时玩家所在的地图（诊断用）；还没 tick 过返回 null */
  viewedMapId(): string | null {
    return this.lastView?.mapId ?? null;
  }

  /** 座位判定：先到先得；同一段日程里结果不变（不会从 fallback 突然跳上座位） */
  private claimSeat(npcId: string, seat: SeatInfo | undefined, legKey: string): boolean {
    if (!seat) {
      this.releaseSeats(npcId);
      return true;
    }
    const key = `${seat.benchId}:${seat.seat}`;
    const mine = this.seatClaims.get(npcId);
    if (mine && mine.key === key && mine.legKey === legKey) return !mine.blocked;
    this.releaseSeats(npcId);
    const owner = this.seatOwners.get(key);
    const blocked = (owner !== undefined && owner !== npcId) || this.seatTaken(seat.benchId, seat.seat, npcId);
    if (!blocked) this.seatOwners.set(key, npcId);
    this.seatClaims.set(npcId, { key, legKey, blocked });
    return !blocked;
  }

  private releaseSeats(npcId: string): void {
    const mine = this.seatClaims.get(npcId);
    if (!mine) return;
    if (!mine.blocked && this.seatOwners.get(mine.key) === npcId) this.seatOwners.delete(mine.key);
    this.seatClaims.delete(npcId);
  }

  /** 投影层报告「这个座位是不是被玩家（或场景里别的实体）占了」 */
  setSeatTakenProvider(fn: (benchId: string, seat: 1 | 2, npcId: string) => boolean): void {
    this.seatTaken = fn;
  }

  /** 座位被占时改站到 fallback 的纯时间线投影 */
  private applySeat(p: NpcPlacement, npcId: string): NpcPlacement {
    if (p.kind !== 'act' || !p.seat) {
      if (p.kind !== 'walk' && p.kind !== 'fade') this.releaseSeats(npcId);
      return p;
    }
    if (this.claimSeat(npcId, p.seat, `${p.legIndex}`)) return p;
    const fallback = anchorPoint(p.mapId ?? '', p.seat.fallback);
    return fallback ? { ...p, x: fallback.x, y: fallback.y, facing: fallback.facing ?? p.facing, seat: undefined } : p;
  }

  /** 不考虑借调与交互：按班表此人此刻本该在哪（时间线未编译返回 null） */
  schedulePlacement(id: string, nowMs: number = worldClock.now()): NpcPlacement | null {
    const timeline = this.timelineOf(id);
    if (!timeline) return null;
    return placementAt(timeline, this.seconds(nowMs));
  }

  /** 某人此刻在哪、在做什么（未编译返回 null）；有实际状态时以实际位置为准。访客只在被借走期间存在，离场 / 到期后返回 null */
  placement(id: string, nowMs: number = worldClock.now()): NpcPlacement | null {
    if (this.journeys.get(id)?.state === 'riding') return null;
    const entry = this.liveActual(id, nowMs);
    if (entry) {
      const lease = this.liveLeaseOf(id, entry, nowMs);
      // 刚到期的访客已经撤场
      if (!this.actuals.has(id)) return null;
      const scheduled = this.schedulePlacement(id, nowMs);
      return actualPlacement(entry.actual, scheduled, lease ? 'lease' : (scheduled?.entryId ?? ''), lease != null);
    }
    const scheduled = this.schedulePlacement(id, nowMs);
    return scheduled ? this.applySeat(scheduled, id) : null;
  }

  /** A single read model for doorbells, contacts, the handbook and interaction guards. */
  presence(npcId: string, nowMs: number = worldClock.now()): ResidentPresence | null {
    const timeline = this.timelineOf(npcId);
    if (!timeline) return null;
    const placement = this.placement(npcId, nowMs);
    const lease = this.leaseHandle(npcId, nowMs);
    const transit = this.journeys.get(npcId);
    return { npcId, homeUnitId: timeline.homeUnitId, placement, lease, version: this.version,
      ...(transit ? { transit: { npcId, from: transit.from, to: transit.to, routeId: transit.routeId,
        state: transit.state, busId: transit.busId } } : {}) };
  }

  private updateRiders(nowMs: number, dtMs: number): void {
    const { dayKey } = localDaySeconds(nowMs);
    for (const npcId of this.riderIds) {
      const previous = this.journeys.get(npcId);
      if (previous?.state === 'riding') {
        const pending = previous.alight;
        if (pending && (pending.retryMs -= dtMs) <= 0) this.riderAlighted(npcId, pending.stopId, pending.point);
        continue; // safe alight always wins over a new schedule
      }
      const timeline = this.timelineOf(npcId);
      const p = this.placement(npcId, nowMs);
      const entry = timeline?.schedule.entries.find((e) => e.id === p?.entryId);
      const transit = entry?.transit;
      const key = `${dayKey}/${entry?.id}`;
      const atStop = transit && p?.mapId === TOWN_MAP && p.leg.kind === 'act' && p.activity === 'wait' &&
        p.leg.at.anchorId === `${transit.from}_wait` && !this.hasLease(npcId, nowMs);
      if (previous) {
        if (this.lastView?.mapId === TOWN_MAP) previous.waitedMs += Math.max(0, dtMs);
        if (atStop) previous.returning = false;
        if (previous.key === key && (atStop || previous.approach || previous.returning) &&
            previous.waitedMs < RIDER_WAIT_SECONDS * 1000) continue;
        if (previous.approach?.passage) {
          this.cancelBusApproach(previous.approach.bus.id);
          if (previous.approach) continue; // finish the reverse step before resuming the schedule
        }
        this.finishRide(previous);
        continue;
      }
      if (!atStop || this.lastRide.get(npcId) === key || this.pauseReason(npcId)) continue;
      this.journeys.set(npcId, { ...transit, npcId, key, state: 'waiting', waitedMs: 0 });
    }
  }

  waitingRiders(): readonly ResidentTransit[] {
    return [...this.journeys.values()].filter((r) => r.state === 'waiting' && !r.returning && !this.pauseReason(r.npcId))
      .sort((a, b) => a.npcId.localeCompare(b.npcId));
  }

  private atBusDoor(ride: Journey, busId: BusId): boolean {
    const approach = ride.approach;
    return !!approach?.passage && !ride.returning && approach.bus.id === busId &&
      this.actuals.get(ride.npcId)?.actual.mapId === TOWN_MAP &&
      approach.passage.atDoor(boardingDoor(approach.bus, approach.stop));
  }

  approachBusDoor(npcId: string, bus: Parameters<TransitParticipantPort['approachBusDoor']>[1]): 'walking' | 'ready' | 'blocked' {
    const ride = this.journeys.get(npcId);
    if (!ride || ride.state !== 'waiting' || ride.returning || this.pauseReason(npcId) || this.hasLease(npcId, this.lastWorldMs) ||
        bus.phase !== 'boarding' || !bus.doorOpen || bus.speed !== 0 || bus.atStop !== ride.from || bus.routeId !== ride.routeId ||
        !BUS_FLEET_SEEDS.some(seed => seed.id === bus.id && seed.route === ride.routeId)) return 'blocked';
    if (ride.approach) {
      if (ride.approach.bus.id !== bus.id || !boardingDoor(bus, ride.approach.stop)) return 'blocked';
      ride.approach.bus = bus;
      return this.atBusDoor(ride, bus.id) ? 'ready' : 'walking';
    }
    const stop = busStopAnchors48().find(s => s.id === ride.from);
    if (!stop || !boardingDoor(bus, stop) || !canNpcLand(npcId, TOWN_MAP, stop.boarding, this.env(npcId, this.lastWorldMs, 0).player)) return 'blocked';
    const entry = this.actualFor(npcId, this.lastWorldMs);
    if (!entry || entry.actual.mapId !== TOWN_MAP || entry.actual.stage !== 'present') return 'blocked';
    ride.approach = { bus, stop, target: {
      ...stop.boarding, mapId: TOWN_MAP, key: `board:${bus.id}:${ride.from}`, anchorId: `${ride.from}_boarding`,
      activity: 'wait', then: 'stay', facing: 'up',
    } };
    return 'walking';
  }

  cancelBusApproach(busId: BusId): void {
    for (const ride of this.journeys.values()) {
      if (ride.approach?.bus.id !== busId) continue;
      ride.approach.passage?.cancel();
      if (ride.approach.passage?.state !== 'returning') ride.approach = undefined;
      ride.returning = true; // stepScheduled walks from the actual position back to the timetable.
    }
  }

  riderBoarded(npcId: string, busId: BusId): boolean {
    const ride = this.journeys.get(npcId);
    if (ride?.state !== 'waiting' || !this.atBusDoor(ride, busId) || this.pauseReason(npcId) || this.hasLease(npcId, this.lastWorldMs) ||
        !BUS_FLEET_SEEDS.some((b) => b.id === busId && b.route === ride.routeId)) return false;
    const entry = this.actualFor(npcId, this.lastWorldMs);
    if (!entry) return false;
    this.releaseTimelineActor(npcId);
    releaseNpcActor(entry.actual);
    this.releaseSeats(npcId);
    this.journeys.set(npcId, { ...ride, state: 'riding', busId, approach: undefined });
    this.version++;
    return true;
  }

  riderAlighted(npcId: string, stopId: BusStopId, landing?: Vec2): void {
    const ride = this.journeys.get(npcId);
    if (ride?.state !== 'riding') return;
    const stop = busStopAnchors48().find((s) => s.id === stopId);
    if (!stop) return;
    const player = this.env(npcId, this.lastWorldMs, 0).player;
    const available = (p: Vec2) => canNpcLand(npcId, TOWN_MAP, p, player);
    const point = landing && available(landing) ? landing : [stop.alight, ...stop.queue, stop.wait].find(available);
    if (!point) {
      ride.alight = { point: landing ?? stop.alight, stopId, retryMs: 500 };
      return;
    }
    this.finishRide(ride, point);
  }

  ridersDetached(rides: readonly { npcId: string; stopId: BusStopId; remainingMs: number }[] = []): void {
    for (const ride of this.journeys.values()) if (ride.approach) this.cancelBusApproach(ride.approach.bus.id);
    // The controller knows the last simulated progress. Continue that trip in the world tick.
    for (const { npcId, stopId, remainingMs } of rides) {
      const ride = this.journeys.get(npcId);
      if (ride?.state !== 'riding' || ride.alight || !Number.isFinite(remainingMs)) continue;
      ride.alight = { stopId, retryMs: Math.max(0, remainingMs) };
    }
  }

  private finishRide(ride: Journey, landing?: Vec2): void {
    const id = ride.npcId;
    const entry = this.actualFor(id, this.lastWorldMs);
    this.lastRide.set(id, ride.key);
    this.journeys.delete(id);
    this.version++;
    if (!entry) return;
    const a = entry.actual;
    if (landing) landNpcActor(a, TOWN_MAP, landing, 'down');
    a.lastTickMs = this.realClock(this.lastWorldMs);
    a.dest = null; // replan from the actual street position, never from the timetable
    a.arrived = false;
    a.route = [];
  }

  pauseReason(id: string): NpcPauseReason | null {
    return this.actuals.get(id)?.pause?.reason ?? null;
  }

  private actualFor(id: string, nowMs: number): ActualEntry | null {
    const live = this.liveActual(id, nowMs);
    if (live) return live;
    const timeline = this.ensureTimeline(id);
    if (!timeline) return null;
    const actual = createNpcActual(id, timeline, this.applySeat(placementAt(timeline, this.seconds(nowMs)), id), this.env(id, nowMs, 0));
    const entry: ActualEntry = { actual, pause: null, lease: null, seatFallback: false };
    this.actuals.set(id, entry);
    return entry;
  }

  /**
   * 暂停某人（被叫住 / 聊天 / 让路 / 业务占用）：只冻结这个人此刻的脚步，时间线照常走。
   * reason 相同则只延长；untilMs 到了自动恢复。
   * 已被更高优先级的原因叫住时（聊天 > 招手 > 让路），低优先级的请求不生效。
   */
  pause(id: string, reason: NpcPauseReason, untilMs?: number, nowMs: number = worldClock.now()): void {
    if (this.journeys.get(id)?.state === 'riding') return;
    const realNowMs = this.realClock(nowMs);
    if (untilMs !== undefined) untilMs = realNowMs + Math.max(0, untilMs - nowMs);
    const entry = this.actualFor(id, nowMs);
    if (!entry) return;
    // 营业场景的人员借调优先于问候；实际移动仍沿公共避让和门禁。
    if (entry.lease && entry.actual.mapId === MARKET_MAP && (reason === 'hail' || reason === 'talk')) return;
    const current = entry.pause;
    if (current) {
      if (PAUSE_RANK[reason] < PAUSE_RANK[current.reason]) return;
      if (current.untilMs !== undefined && (untilMs === undefined || untilMs > current.untilMs)) current.untilMs = untilMs;
      if (current.reason === reason && current.untilMs === undefined) return;
      if (PAUSE_RANK[reason] > PAUSE_RANK[current.reason]) {
        entry.pause = { reason, sinceMs: current.sinceMs, untilMs };
      } else if (current.untilMs === undefined) {
        current.untilMs = untilMs;
      }
      return;
    }
    entry.pause = { reason, sinceMs: realNowMs, untilMs };
  }

  /** 恢复：从实际位置继续走向此刻的有效目标 */
  resume(id: string, reason?: NpcPauseReason): void {
    const entry = this.actuals.get(id);
    if (!entry?.pause) return;
    if (reason && entry.pause.reason !== reason) return;
    entry.pause = null;
  }

  /** Start arrivals and departures from their position before the schedule changed. */
  retargetClock(nowMs: number, previousMs: number): void {
    const mapId = this.lastView?.mapId;
    const seconds = this.seconds(previousMs);
    const candidates = new Map<string, { timeline: NpcTimeline; placement: NpcPlacement }>();
    if (mapId) for (const id of this.ids) {
      const timeline = this.npcs.get(id)?.timeline;
      if (timeline && !this.actuals.has(id)) candidates.set(id, { timeline, placement: placementAt(timeline, seconds) });
    }

    if (this.settingsRevision !== worldClock.settingsRevision) {
      this.settingsRevision = worldClock.settingsRevision;
      // Existing actors, conversations and leases survive the itinerary rebuild.
      const compiled = this.ids.filter((id) => this.npcs.has(id));
      for (const id of compiled) this.npcs.delete(id);
      for (const id of compiled) this.ensureResident(id);
    }

    const realNowMs = this.realClock(nowMs);
    for (const entry of this.actuals.values()) {
      // Current paths may still be in use by a lease, pause or paired portal crossing.
      entry.actual.lastTickMs = realNowMs;
    }
    for (const [id, { timeline, placement }] of candidates) {
      const current = this.schedulePlacement(id, nowMs);
      if (placement.mapId !== mapId && current?.mapId !== mapId) continue;
      const origin = this.applySeat(placement, id);
      const actual = createNpcActual(id, timeline, origin, this.env(id, nowMs, 0));
      this.actuals.set(id, { actual, pause: null, lease: null, seatFallback: false });
    }
  }

  /** Ordinary residents stay on the cached timeline until a door transition actually starts.
   * Wake only for the nearest fade. The real actor keeps the source projection until the lock succeeds. */
  private prepareHandoffs(nowMs: number): void {
    if (nowMs >= this.lastWorldMs && nowMs < this.nextHandoffMs) return;
    const seconds = this.seconds(nowMs);
    const gap = Math.max(0, Math.min(ACTUAL_TTL_MS, nowMs - this.lastWorldMs)) / 1000;
    let next = 86400;
    for (const [id, { timeline }] of this.npcs) {
      if (this.actuals.has(id) || !timeline.homeUnitId) continue;
      for (const leg of timeline.legs) {
        if (leg.kind !== 'fade' || (leg.dir !== 'out' && leg.at.anchorId !== timeline.homeExit)) continue;
        if (leg.start > seconds) { next = Math.min(next, leg.start); break; }
        if (leg.end <= seconds - gap) continue;
        const origin = placementAt(timeline, leg.dir === 'out' ? leg.start : Math.max(0, leg.start - 0.001));
        const actual = createNpcActual(id, timeline, origin, this.env(id, nowMs, 0));
        this.actuals.set(id, { actual, pause: null, lease: null, seatFallback: false });
        break;
      }
    }
    this.nextHandoffMs = nowMs + Math.max(1, (next - seconds) * 1000);
  }

  tick(nowMs: number = worldClock.now(), dtMs = 0, view?: { mapId: string; player: Vec2; playerRoute?: readonly Vec2[] }): void {
    this.lastView = view ?? null;
    this.prepareHandoffs(nowMs);
    this.lastWorldMs = nowMs;
    this.version++;
    this.updateRiders(nowMs, dtMs);
    if (view && this.stationAdapters.has(view.mapId)) {
      for (const id of this.ids) {
        if (!this.actuals.has(id) && this.scheduledCustomer(id, view.mapId, nowMs)) this.actualFor(id, nowMs);
      }
    }
    if (view?.mapId === MARKET_MAP) {
      this.advanceMarketVisit(nowMs);
      if (this.marketDoors) for (const id of this.ids) {
        if (!this.actuals.has(id) && this.schedulePlacement(id, nowMs)?.mapId === MARKET_MAP) this.actualFor(id, nowMs);
      }
    }
    for (const [id, entry] of this.actuals) {
      if (this.journeys.get(id)?.state === 'riding') continue;
      if (!this.isPersistentActual(id, entry) && this.realClock(nowMs) - entry.actual.lastTickMs > ACTUAL_TTL_MS) {
        this.dropActual(id);
        continue;
      }
      entry.actual.lastTickMs = this.realClock(nowMs);
      // 到期的租约先释放，即使演员正停下问候，工作权限也不会因此延长。
      const lease = this.liveLeaseOf(id, entry, nowMs);
      if (!this.actuals.has(id)) continue;
      if (entry.pause) {
        if (entry.pause.untilMs !== undefined && entry.pause.untilMs <= this.realClock(nowMs)) entry.pause = null;
        else continue;
      }
      const env = this.env(id, nowMs, dtMs);
      this.syncMarketNpcFootprint(entry.actual, env);
      if (lease) {
        entry.marketContact = undefined;
        if (this.marketTrolley.holder() === id) {
          this.marketTrolley.requestForPlayer();
          if (this.stepTrolleyReturn(entry.actual, env)) {
            if (!this.marketTrolley.holder()) {
              lease.seen = entry.actual.arrivals;
              setDestination(entry.actual, this.destOfStop(lease, lease.index), env);
            }
            continue;
          }
        }
        this.stepLease(entry, env);
      } else {
        const visitor = this.marketVisitors.get(id);
        if (visitor) this.stepMarketVisitor(id, entry, visitor, env);
        else this.stepScheduled(id, entry, env);
      }
    }
    this.syncTimelineActors(nowMs);
    if (this.presenceListeners.size && this.realClock(nowMs) >= this.nextPresenceMs) {
      this.nextPresenceMs = this.realClock(nowMs) + 1000;
      for (const listener of this.presenceListeners) listener();
    }
  }

  // ───────────────────── 57 号 §4.5：时间线上的人进注册表动态层 ─────────────────────

  /**
   * 把当前地图上按时间线走的人同步进注册表的动态层（npcActorId = npc:<id>，身位 NPC_FOOTPRINT，与 npcActual 接入的是同一个 id）：
   * 玩家 / 宠物 / 走实际位置的人把他们当硬碰撞体。规则：
   * - 只同步经 registerVenueNpcCollision 登记过的地图；换图（view.mapId 变了）时上一张地图的全部摘掉，没有视图（没在 scene 里）也全摘；
   * - 有实际状态的人跳过（走实际位置的人由 npcActual 接入同一个 id，站着 / 落座 / 让路都由它写回动态层）；实际状态作废后
   *   人回到时间线，这里从时间线位置接着管（注册表里那条被 npcActual 摘掉了就重新登记）；
   * - 位置就是投影层渲染用的那个 placement（含座位被占时改站的 fallback 站位）；离开这张地图 / 回家（offstage）就摘掉；
   * - 站着不动的人不重排（moveActor 只在位置变了时调）；动态层永不递增 geometryRevision（entityRegistry）。
   * 只读时间线、不碰任何日程：时间线本身不因为这一层改变。
   */
  private syncTimelineActors(nowMs: number): void {
    const mapId = this.lastView?.mapId ?? null;
    for (const [id, entry] of this.timelineActors) {
      if (entry.mapId !== mapId) this.releaseTimelineActor(id);
    }
    if (!mapId) return;
    const registry = venueNpcRegistries.get(mapId);
    if (!registry) return;
    for (const id of this.npcs.keys()) {
      if (this.actuals.has(id)) continue;
      const p = this.placement(id, nowMs);
      const entry = this.timelineActors.get(id);
      if (!p || p.mapId !== mapId || p.kind === 'offstage') {
        if (entry) this.releaseTimelineActor(id);
        continue;
      }
      const actorId = npcActorId(id);
      const registered = entry?.registry === registry ? entry.registry.getActor(actorId) : undefined;
      if (!registered) {
        // 第一次见到 / 换了注册表 / 被 npcActual 摘掉后回到时间线：登记（upsert 按 id 替换，同一个身体不会变成两个）
        if (entry && entry.registry !== registry) entry.registry.removeActor(actorId);
        registry.upsertActor({ id: actorId, mapId, footprint: NPC_FOOTPRINT, pos: { x: p.x, y: p.y } });
        this.timelineActors.set(id, { mapId, registry });
      } else if (registered.pos.x !== p.x || registered.pos.y !== p.y) {
        registry.moveActor(actorId, { x: p.x, y: p.y });
      }
    }
  }

  private releaseTimelineActor(id: string): void {
    const entry = this.timelineActors.get(id);
    if (!entry) return;
    this.timelineActors.delete(id);
    // 有实际状态的人此刻同一个 id 可能已经由 npcActual 接管（它是同一条）：只在人没有实际状态时才摘
    if (!this.actuals.has(id)) entry.registry.removeActor(npcActorId(id));
  }

  /**
   * 摘掉本层登记的时间线上的人（动态层里的 npc:* 条目）。给 mapId = 只摘那张地图的（场景卸载 unregisterVenueNpcCollision）；
   * 不给 = 全部（reset）。有实际状态的人同一个 id 由 npcActual 接管着，不摘。
   */
  releaseTimelineActors(mapId?: string): void {
    for (const id of [...this.timelineActors.keys()]) {
      if (mapId === undefined || this.timelineActors.get(id)?.mapId === mapId) this.releaseTimelineActor(id);
    }
  }

  /** 此刻本层登记在动态层里的时间线上的人（npc id；给 mapId 只看那张地图）——测试 / 诊断读 */
  timelineActorIds(mapId?: string): readonly string[] {
    return [...this.timelineActors].filter(([, entry]) => mapId === undefined || entry.mapId === mapId).map(([id]) => id);
  }

  /**
   * 当班员工的动态补货行程（实景 stocks 绑定时）：
   * - 工作位（m_stock_work）无缺口 = 留在岗位；出现真实缺口且仓库有可出量（canRestock 允许）才出发；
   * - 沿原路线锚点：仓库架 m_rack（装货）→ 补货车位 m_trolley（接触阶段借车，返程预算不够就不借）→ 对应展柜员工位
   *   （不动点 m_produce_staff / m_grocery_staff / m_meat_staff / m_seafood_staff / m_dairy_staff）→ 回补货车位还车 → 工作位；
   * - 每一站都是真实走路 + 物件接触相位（reach / contact / release）：到展柜停稳、进入 contact 时重检当前缺口与仓库，
   *   原子扣仓上架（不超上限、跳过玩家正在补的 SKU）；停站时长走完再按缺口决定下一站 / 回岗；
   * - 途中缺口被取消（顾客放回 / 别人补满 / 玩家接手）立刻放弃该展柜并回工作位（还车后）；同款多次到达会重新走一趟并再补。
   */
  /**
   * 66 号图2/图5/图6：Sam 实景补货与逐辆补购物车状态机。
   * - 购物车：一次只从回收区取 1 辆（staffPick），推到入口车架固定槽位地面平滑推进（cartGlide），
   *   滑到车位那一刻才 staffDeposit 1 辆入账；全程不触发 hold_box 纸箱手势；
   * - 货架补货：先去仓库货架（rack）用公共 transferStock 装真实 SKU 到载具（不凭空增货），可选借补货推车（24s 往返预算），
   *   到展柜接触相位按 MARKET_CLERK_PLACE_INTERVAL_MS 逐件放上货架（每次货架只 +1 件并通知 onChanged），
   *   余货 / 被取消的货全部退回仓库保持库存总量守恒；
   * - 任何载具离手离开补货流程前都会把 load 清空回仓库，绝不残留虚空库存或死循环。
   */
  private stepMarketClerk(id: string, entry: ActualEntry, env: ActualEnv): void {
    const binding = this.marketStock;
    if (!binding) return;
    const a = entry.actual;
    let state = entry.clerk;
    if (!state) {
      const seq = 1;
      state = { phase: 'work', seq, destKey: `clerk:work:-:${seq}`, load: createClerkCargo() };
      entry.clerk = state;
    }
    const clerk = state;
    const retarget = (phase: MarketClerkPhase, stationId?: MarketShelfStationId): void => {
      clerk.phase = phase;
      clerk.stationId = stationId;
      clerk.destKey = `clerk:${phase}:${stationId ?? '-'}:${++clerk.seq}`;
      clerk.lastPlaceMs = undefined;
      clerk.shelfDoneKey = undefined;
      clerk.cartGlide = undefined;
      entry.marketContact = undefined;
    };
    const returnAllCargo = (): void => {
      if (clerkCargoUnits(clerk.load) > 0) {
        returnClerkCargoToWarehouse(undefined, clerk.load, binding.shelfStocks, binding.warehouseStocks);
      }
    };
    const stationsNow = (): readonly MarketShelfStationId[] =>
      marketRestockStations(binding.shelfStocks, binding.warehouseStocks, binding.canRestock);
    const stations = stationsNow();
    const carts = this.marketCarts;
    const holdingTrolley = this.marketTrolley.holder() === id;
    const holdingCartCount = carts?.pool.carryingCount(id) ?? 0;
    const cargoUnits = clerkCargoUnits(clerk.load);
    const canFetchCarts = Boolean(carts?.pool.needsReplenish() && !holdingTrolley && cargoUnits === 0);
    // cartsNeedRun 只看守恒池需求本身（不依赖 Sam 当前是否持推车/余货），用于把持推车补货架的 Sam 安全引导到「还推车 → 收车」
    const cartsNeedRun = Boolean(carts?.pool.needsReplenish());
    const goCartRunAfterUnload = (): void => {
      // 载货已由调用方在调用前 returnAllCargo 清空；holdingTrolley 为 true 时先去 m_trolley 停放补货车，之后由 return 分支转 cart_collect
      if (holdingTrolley) retarget('return');
      else retarget('cart_collect');
    };
    const goIdleOrCarts = (): void => {
      if (canFetchCarts) retarget('cart_collect');
      else if (holdingTrolley) retarget('return');
      else retarget('work');
    };
    const goRestockOrIdle = (excludeStation?: MarketShelfStationId): void => {
      const rem = stationsNow();
      // 图5：回收区待补且车架已偏低（needsReplenish）时空手空闲即优先去补车，不再只在车架清零或货架全满才补车
      if (canFetchCarts) {
        retarget('cart_collect');
        return;
      }
      // 已借补货车但缺车需要补：先停放补货车再转收车，绝不带着手推车无限开新一趟货架补货
      if (cartsNeedRun && holdingTrolley) {
        retarget('return');
        return;
      }
      if (rem.length > 0) {
        const next = (excludeStation ? rem.find(s => s !== excludeStation) : undefined) ?? rem[0]!;
        retarget('rack', next);
        return;
      }
      goIdleOrCarts();
    };

    // ── 1. 购物车：去回收区一次拿 1 辆 ──
    if (clerk.phase === 'cart_collect') {
      if (!carts) { retarget('work'); return; }
      const stopSpec = { at: 'm_cart_return', activity: 'stock' as const, facing: 'up' as const, map: MARKET_MAP, key: clerk.destKey, durationMs: 700 };
      const progress = stepNpcStop(a, env, stopSpec, entry.marketContact);
      entry.marketContact = progress.contact;
      if (!progress.arrived) return;
      if (progress.firstContact && carts.pool.staffPickFromReturn(id)) carts.onChanged();
      if (!progress.complete) return;
      entry.marketContact = undefined;
      if (carts.pool.carryingCount(id) > 0) retarget('cart_deliver');
      else if (carts.pool.needsReplenish()) retarget('cart_collect');
      else goRestockOrIdle();
      return;
    }

    // ── 2. 购物车：推到车架车位，地面平滑推入，到位再 +1 ──
    if (clerk.phase === 'cart_deliver') {
      if (!carts) { retarget('work'); return; }
      const stopSpec = { at: 'm_cart_rack', activity: 'stock' as const, facing: 'right' as const, map: MARKET_MAP, key: clerk.destKey, durationMs: clerk.cartGlide ? 0 : 420 };
      const progress = stepNpcStop(a, env, stopSpec, entry.marketContact);
      entry.marketContact = progress.contact;
      if (!progress.arrived) return;
      if (!clerk.cartGlide) {
        if (!progress.complete) return;
        if (carts.pool.carryingCount(id) === 0) {
          goRestockOrIdle();
          return;
        }
        const rackAt = MARKET_STATION_LAYOUT.cart_rack.at;
        const from = { x: a.motion.x + 32, y: a.motion.y - 12 };
        const to = { x: rackAt.x + rackSlotLocalX(0), y: rackAt.y };
        clerk.cartGlide = { from, to, startMs: env.nowMs, durationMs: CART_PUSH_IN_DURATION_MS, x: from.x, y: from.y };
      }
      // 推入滑行期间不挂 stock 接触，杜绝手上弹出快递箱
      entry.marketContact = undefined;
      const g = clerk.cartGlide!;
      const pt = cartGlidePoint(g.from, g.to, env.nowMs - g.startMs, g.durationMs);
      g.x = pt.x;
      g.y = pt.y;
      if (!pt.done) return;
      if (carts.pool.staffDepositOneToRack(id)) carts.onChanged();
      clerk.cartGlide = undefined;
      if (carts.pool.needsReplenish()) retarget('cart_collect');
      else goRestockOrIdle();
      return;
    }

    // ── 3. 归还补货推车 ──
    // A player request interrupts the restock loop. Keep cargo on the moving trolley until it parks.
    if (holdingTrolley && this.marketTrolley.needsReturn() && clerk.phase !== 'return') retarget('return');
    if (clerk.phase === 'return') {
      if (this.marketTrolley.holder() === id) {
        this.marketTrolley.requestForPlayer();
        this.stepTrolleyReturn(a, env);
        if (!this.marketTrolleyHeldBy(id)) returnAllCargo();
      } else {
        const rem = stationsNow();
        if (canFetchCarts) retarget('cart_collect');
        else if (rem.length > 0) retarget('rack', rem[0]);
        else retarget('work');
      }
      entry.marketContact = undefined;
      return;
    }

    // ── 4. 仓库货架装货（真实从 warehouseStocks 扣到载具 load） ──
    if (clerk.phase === 'rack') {
      if (holdingCartCount > 0) { retarget('cart_deliver'); return; }
      // 还没从仓库装到货（cargoUnits===0 由 canFetchCarts 保证）且待补车条件满足时先去补车，避免空跑一趟仓库装货再回来
      if (canFetchCarts) { retarget('cart_collect'); return; }
      if (cartsNeedRun) { if (cargoUnits > 0) returnAllCargo(); goCartRunAfterUnload(); return; }
      if (!clerk.stationId && stations.length > 0) clerk.stationId = stations[0];
      if (!clerk.stationId || (cargoUnits === 0 && clerk.loadedAtKey !== clerk.destKey && !stations.includes(clerk.stationId))) {
        if (cargoUnits > 0) returnAllCargo();
        goRestockOrIdle(clerk.stationId);
        return;
      }
      const stop = marketRestockStop('rack');
      const progress = stepNpcStop(a, env, { ...stop, map: MARKET_MAP, key: clerk.destKey }, entry.marketContact);
      entry.marketContact = progress.contact;
      if (!progress.arrived) return;
      if (progress.firstContact && clerk.loadedAtKey !== clerk.destKey) {
        clerk.loadedAtKey = clerk.destKey;
        if (clerkCargoUnits(clerk.load) === 0) {
          loadClerkCargoFromWarehouse(clerk.stationId, clerk.load, binding.shelfStocks, binding.warehouseStocks, MARKET_CLERK_LOAD_CAPACITY, binding.canRestock);
        }
      }
      if (!progress.complete) return;
      entry.marketContact = undefined;
      if (clerkCargoUnits(clerk.load) === 0) {
        goIdleOrCarts();
        return;
      }
      const target = clerk.stationId;
      if (holdingTrolley) {
        retarget('shelf', target);
      } else if (this.marketTrolleyAvailable() && target &&
        canBorrowMarketTrolley(this.marketTrolleyReturnLength(marketShelfStaffAnchor(target)), env.speed, MARKET_TROLLEY_RESTOCK_LIMIT_SECONDS)) {
        retarget('trolley', target);
      } else {
        retarget('shelf', target);
      }
      return;
    }

    // ── 5. 借补货推车（载具里的 SKU 放到推车上一起推走） ──
    if (clerk.phase === 'trolley') {
      if (holdingCartCount > 0) { retarget('cart_deliver'); return; }
      // 尚未借到推车且空手（canFetchCarts 内含 cargoUnits===0 && !holdingTrolley）时优先补车，已借车则继续补货并归还推车
      if (canFetchCarts) { retarget('cart_collect'); return; }
      const stop = marketRestockStop('trolley');
      const progress = stepNpcStop(a, env, { ...stop, map: MARKET_MAP, key: clerk.destKey }, entry.marketContact);
      entry.marketContact = progress.contact;
      if (!progress.arrived) return;
      if (progress.firstContact && clerk.borrowedAtKey !== clerk.destKey) {
        clerk.borrowedAtKey = clerk.destKey;
        const target = clerk.stationId ?? stations[0];
        const length = target ? this.marketTrolleyReturnLength(marketShelfStaffAnchor(target)) : Infinity;
        this.marketTrolley.borrow(id, !this.marketTrolleyAvailable(), length, env.speed, MARKET_TROLLEY_RESTOCK_LIMIT_SECONDS);
      }
      if (!progress.complete) return;
      entry.marketContact = undefined;
      if (clerkCargoUnits(clerk.load) > 0 && clerk.stationId) {
        retarget('shelf', clerk.stationId);
      } else {
        returnAllCargo();
        if (this.marketTrolley.holder() === id) retarget('return');
        else goRestockOrIdle();
      }
      return;
    }

    // ── 6. 展柜逐件上架（contact 相位内每次 +1） ──
    if (clerk.phase === 'shelf') {
      if (!clerk.stationId) {
        returnAllCargo();
        goRestockOrIdle();
        return;
      }
      const target = clerk.stationId;
      // 推车去太远的展柜超预算 → 先卸余货回仓、还推车，再由 rack 重新按预算装载
      if (holdingTrolley && !canBorrowMarketTrolley(this.marketTrolleyReturnLength(marketShelfStaffAnchor(target)), env.speed, MARKET_TROLLEY_RESTOCK_LIMIT_SECONDS)) {
        returnAllCargo();
        retarget('return');
        return;
      }
      if (cargoUnits === 0 && clerk.lastPlaceMs === undefined && clerk.shelfDoneKey !== clerk.destKey && !stations.includes(target)) {
        goRestockOrIdle(target);
        return;
      }
      const stop = marketRestockStop('shelf', target);
      const progress = stepNpcStop(a, env, { ...stop, map: MARKET_MAP, key: clerk.destKey }, entry.marketContact);
      entry.marketContact = progress.contact;
      if (!progress.arrived) return;
      if (progress.contact?.phase === 'contact' && clerk.shelfDoneKey !== clerk.destKey && clerkCargoUnits(clerk.load) > 0) {
        const due = clerk.lastPlaceMs === undefined || env.nowMs - clerk.lastPlaceMs >= MARKET_CLERK_PLACE_INTERVAL_MS;
        if (due) {
          const placed = placeOneClerkCargoItem(target, clerk.load, binding.shelfStocks, MARKET_SHELF_CAPACITY, binding.canRestock);
          clerk.lastPlaceMs = env.nowMs;
          if (placed) binding.onChanged();
          if (!placed || clerkCargoUnits(clerk.load) === 0) clerk.shelfDoneKey = clerk.destKey;
        }
      }
      if (!progress.complete) return;
      entry.marketContact = undefined;
      returnAllCargo();
      if (cartsNeedRun) { goCartRunAfterUnload(); return; }
      goRestockOrIdle(target);
      return;
    }

    // ── 7. 工作位待命：回收车待补且空手时优先逐辆补车，其余时间有真实缺口去仓库装货补货架 ──
    if (clerk.phase === 'work') {
      if (holdingCartCount > 0) { retarget('cart_deliver'); return; }
      if (canFetchCarts) { retarget('cart_collect'); return; }
      if (cartsNeedRun && (holdingTrolley || cargoUnits > 0)) { if (cargoUnits > 0) returnAllCargo(); goCartRunAfterUnload(); return; }
      if (stations.length > 0 && cargoUnits === 0) { retarget('rack', stations[0]); return; }
      if (holdingTrolley) { retarget('return'); return; }
    }
    const workStop = marketRestockStop('work');
    const progress = stepNpcStop(a, env, { ...workStop, map: MARKET_MAP, key: clerk.destKey }, entry.marketContact);
    entry.marketContact = progress.contact;
    if (!progress.arrived || !progress.complete) return;
    entry.marketContact = undefined;
    retarget('work');
  }

  /** A scheduled shopper uses the same reservable fitting room as a ticketed guest. */
  bindVisitStations(mapId: string, reserve: ReserveStation): () => void {
    this.stationAdapters.set(mapId, reserve);
    return () => {
      if (this.stationAdapters.get(mapId) !== reserve) return;
      this.stationAdapters.delete(mapId);
      for (const entry of this.actuals.values()) {
        if (entry.station && entry.actual.dest?.mapId === mapId) {
          entry.station.reservation.release();
          entry.station = undefined;
        }
      }
    };
  }

  scheduledCustomer(id: string, mapId: string, nowMs: number = worldClock.now()): boolean {
    const p = this.schedulePlacement(id, nowMs);
    return p?.mapId === mapId && !!this.timelineOf(id)?.schedule.entries.some((e) =>
      e.id === p.entryId && e.visit?.shop === mapId);
  }

  private stationTarget(id: string, entry: ActualEntry, target: NpcDestination): NpcDestination {
    if (entry.station && entry.station.key !== target.key) {
      entry.station.reservation.release();
      entry.station = undefined;
    }
    if (target.activity !== 'browse') return target;
    const reserve = this.stationAdapters.get(target.mapId);
    if (!reserve) return target;
    if (!entry.station) {
      const reservation = reserve(id, target.anchorId);
      if (!reservation) return target;
      entry.station = { key: target.key, reservation, occupied: false };
    }
    const point = anchorPoint(target.mapId, entry.station.reservation.anchorId);
    return point ? { ...target, key: `${target.key}:${point.id}`, x: point.x, y: point.y, anchorId: point.id } : target;
  }

  /** A cart, a shelf item and a checkout permit belong to the arriving actor, never a timetable. */
  private shopperContact(id: string, state: ShopperProgress, anchor: string, key: string): void {
    if (MARKET_QUEUE.some((at) => at === anchor)) state.checkedOut = true;
    const binding = this.marketStock;
    const shelf = binding && marketShelfStationOfBrowseAnchor(anchor);
    if (!binding || !shelf || state.lastTakeKey === key || !this.marketVisitorHasCart(id)) return;
    state.lastTakeKey = key;
    if (takeMarketShelfItem(shelf, binding.shelfStocks)) binding.onChanged();
  }

  private transferCart(id: string, anchor: string): boolean {
    const carts = this.marketCarts;
    if (!carts) return anchor !== 'm_cart_rack' && anchor !== 'm_cart_return';
    if (anchor === 'm_cart_rack') {
      if (carts.pool.hasHeld(id)) return true;
      if (!carts.pool.borrowFromRack(id)) return false;
      carts.onChanged();
    }
    if (anchor === 'm_cart_return' && carts.pool.hasHeld(id)) {
      if (!carts.pool.depositToReturn(id)) return false;
      carts.onChanged();
    }
    return true;
  }

  private scheduledCartTarget(id: string, entry: ActualEntry, p: NpcPlacement, target: NpcDestination): NpcDestination {
    const a = entry.actual;
    if (!this.marketCarts || a.mapId !== MARKET_MAP) {
      if (entry.shopping) { this.marketCarts?.pool.releaseActorToReturn(id); entry.shopping = undefined; }
      return target;
    }
    if (!entry.shopping && this.timelineOf(id)?.schedule.entries.some(e => e.id === p.entryId && e.visit?.shop === MARKET_MAP)) {
      const prior = this.timelineOf(id)!.legs.slice(0, p.legIndex).reverse();
      const seen = (anchor: string) => prior.some((l) => l.kind === 'act' && l.at.anchorId === anchor);
      const returned = seen('m_cart_return');
      entry.shopping = {
        checkedOut: seen('m_queue_3') || seen('m_pickup'), returned, lastTakeKey: null,
        // A store opened mid-visit restores ownership from the finite pool, just like a V1–V4 stop.
        borrowed: !returned && seen('m_cart_rack') && this.transferCart(id, 'm_cart_rack'),
      };
    }
    const trip = entry.shopping;
    if (!trip || trip.returned) return target;
    // Timetable drift must never skip the rack, the checkout queue or the return dock.
    const atExit = target.mapId !== MARKET_MAP || ['m_cart_return','m_exit_out'].includes(target.anchorId);
    const required = !trip.borrowed && target.anchorId !== 'm_entry_in' ? 'm_cart_rack'
      : atExit ? (trip.checkedOut ? 'm_cart_return' : MARKET_QUEUE[0]) : undefined;
    if (!required || target.anchorId === required) return target;
    const at = anchorPoint(MARKET_MAP, required);
    return at ? { key: `shop:${required}`, mapId: MARKET_MAP, anchorId: required, x: at.x, y: at.y,
      activity: 'queue', facing: at.facing ?? 'up', then: 'stay' } : target;
  }

  private stepScheduled(id: string, entry: ActualEntry, env: ActualEnv & { worldNowMs: number }): void {
    const timeline = this.npcs.get(id)?.timeline;
    if (!timeline) return;
    const a = entry.actual;
    const ride = this.journeys.get(id);
    const boarding = ride?.approach;
    if (boarding) {
      const door = boardingDoor(boarding.bus, boarding.stop);
      if (boarding.passage) {
        const grid = npcGridOf(a.mapId);
        if (!grid) return;
        const state = boarding.passage.step(env.dtMs, door, grid, a.collision ?? undefined, env.speed);
        a.walking = a.motion.path.length > 0;
        if (state === 'returned' || state === 'returning') this.cancelBusApproach(boarding.bus.id);
        return;
      }
      if (!door) return this.cancelBusApproach(boarding.bus.id);
      if (a.dest?.key !== boarding.target.key) setDestination(a, boarding.target, env);
      stepNpcActual(a, env);
      if (a.arrived && !a.walking) {
        boarding.passage = TransitDoorPassage.begin(a.motion, door) ?? undefined;
        if (!boarding.passage) this.cancelBusApproach(boarding.bus.id);
      }
      return;
    }
    const p = placementAt(timeline, this.seconds(env.worldNowMs));
    const onRestockShift = p.mapId === MARKET_MAP && p.kind !== 'offstage' &&
      timeline.schedule.entries.some(shift => shift.id === p.entryId && shift.routineId === 'restock');
    if (onRestockShift && this.marketStock && a.stage === 'present' && a.mapId === MARKET_MAP) {
      this.stepMarketClerk(id, entry, env);
      return;
    }
    if (!onRestockShift) {
      if (entry.clerk) {
        if (this.marketStock && clerkCargoUnits(entry.clerk.load) > 0) {
          returnClerkCargoToWarehouse(undefined, entry.clerk.load, this.marketStock.shelfStocks, this.marketStock.warehouseStocks);
        }
        if (entry.clerk.cartGlide) this.marketCarts?.pool.releaseActorToReturn(id);
        entry.clerk = undefined;
      }
    }
    const seat = p.kind === 'act' && p.seat ? p.seat : undefined;
    const blocked = seat ? !this.claimSeat(id, seat, `${p.legIndex}`) : (this.releaseSeats(id), false);
    const dest = scheduledDestination(timeline, p);
    let target = this.scheduledCartTarget(id, entry, p, this.stationTarget(id, entry, blocked ? withSeatFallback(dest) : dest));
    // Fixed GM time can leave the schedule on the wait leg after timeout or a real ride.
    if (this.lastRide.has(id) && p.leg.kind === 'act' && p.activity === 'wait') {
      const trip = timeline.schedule.entries.find((e) => e.id === p.entryId)?.transit;
      if (trip && this.lastRide.get(id) === `${localDaySeconds(env.worldNowMs).dayKey}/${p.entryId}`) {
        const anchorId = `${trip.to}_wait`;
        const point = anchorPoint(TOWN_MAP, anchorId);
        if (point) target = { ...target, x: point.x, y: point.y, activity: 'observe', anchorId, key: `arrive:${anchorId}` };
      }
    }
    if (!env.marketNpcTrolley && p.leg.kind === 'act' && p.activity !== 'rest' &&
        this.stepMarketYield(entry, env, target.anchorId, target.activity, false)) return;
    if (this.marketTrolley.holder() === id) {
      // Never commit the trolley to a destination that exceeds the return-time budget.
      if (target.mapId !== MARKET_MAP || !canBorrowMarketTrolley(this.marketTrolleyReturnLength(target.anchorId), env.speed)) {
        this.marketTrolley.requestForPlayer();
      }
      if (this.stepTrolleyReturn(a, env)) {
        entry.marketContact = undefined;
        return;
      }
    }
    if (!a.dest || a.dest.key !== target.key || blocked !== entry.seatFallback) {
      entry.seatFallback = blocked;
      setDestination(a, target, env);
    }
    stepNpcActual(a, env);
    if (entry.station && !entry.station.occupied && a.arrived && !a.walking &&
        a.mapId === target.mapId && a.dest?.anchorId === entry.station.reservation.anchorId) {
      entry.station.occupied = entry.station.reservation.occupy();
    }
    const reachedContact = this.updateMarketContact(entry, p, env);
    if (entry.shopping && a.arrived && !a.walking && a.stage === 'present' && a.mapId === MARKET_MAP && a.dest?.key === target.key) {
      const anchor = target.anchorId;
      if (anchor === 'm_cart_rack' && !entry.shopping.borrowed) entry.shopping.borrowed = this.transferCart(id, anchor);
      if (anchor === 'm_cart_return' && !entry.shopping.returned) entry.shopping.returned = this.transferCart(id, anchor);
      if (reachedContact || target.key.startsWith('shop:')) this.shopperContact(id, entry.shopping, anchor, target.key);
    }
    if (onRestockShift && a.mapId === MARKET_MAP && a.arrived && reachedContact &&
        p.leg.kind === 'act' && p.activity === 'stock' && target.anchorId === marketRestockStop('trolley').at &&
        entry.trolleyDecision !== target.key) {
      entry.trolleyDecision = target.key;
      const activeTimeline = p.circuitKey ? timeline.idleCircuit?.timeline : timeline;
      const next = activeTimeline?.legs[p.legIndex + 1];
      const length = next?.kind === 'walk' ? this.marketTrolleyReturnLength(next.to.anchorId) : Infinity;
      this.marketTrolley.borrow(id, !this.marketTrolleyAvailable(), length, env.speed);
    }
  }

  marketContactOf(id: string): NpcStopContact | undefined {
    const entry = this.actuals.get(id);
    return entry?.pause ? undefined : entry?.marketContact;
  }

  /** 员工当前载具里的具体 SKU 库存（返回只读副本，供人物美术画真实商品原画） */
  marketClerkCargoOf(id: string): Record<string, number> {
    const load = this.actuals.get(id)?.clerk?.load;
    return load ? { ...load } : {};
  }

  /** 员工正在平滑推入车架的那辆购物车（世界坐标，供场景画地面滑行推车，推入期间员工手上不再重复画同一辆） */
  marketStaffCartGlides(): readonly { id: string; x: number; y: number }[] {
    let out: Array<{ id: string; x: number; y: number }> | undefined;
    for (const entry of this.actuals.values()) {
      const g = entry.clerk?.cartGlide;
      if (g) (out ??= []).push({ id: entry.actual.npcId, x: g.x, y: g.y });
    }
    return out ?? NO_CART_GLIDES;
  }

  marketStaffCartPushingIn(id: string): boolean {
    return Boolean(this.actuals.get(id)?.clerk?.cartGlide);
  }

  marketTrolleyInUse(): boolean { return this.marketTrolley.holder() !== null; }
  marketTrolleyHeldBy(id: string): boolean { return this.marketTrolley.holder() === id; }
  requestMarketTrolley(): boolean { return this.marketTrolley.requestForPlayer(); }

  bindMarketTrolleyAvailability(available: () => boolean): () => void {
    this.marketTrolleyAvailable = available;
    return () => {
      if (this.marketTrolleyAvailable !== available) return;
      this.marketTrolleyAvailable = () => false;
      this.marketTrolley.reset();
      this.trolleyDistances.clear();
    };
  }

  /**
   * 66 号：绑定超市的实景货架 / 仓库库存（前两者是场景的真实引用，运行层原地增减，不复制不改绑）。
   * - 当班员工只在真实缺口且仓库有可出量、该 SKU 允许补（玩家正在补的避开）时去对应展柜；
   *   无缺口留在工作位；离线未绑定时保持旧的纯模拟固定路线契约；
   * - 实名顾客：只有实际带车（marketVisitorHasCart）且在 browse 的实物展柜接触阶段才拿一件，每次到站只拿一件；
   * - 任何改动后调用 onChanged（场景重画）。
   * 临时解绑只清展示接触相位；到站的事务记录随居民日程或顾客这趟路线保留。
   */
  bindMarketStock(binding: MarketStockBinding): () => void {
    this.marketStock = binding;
    this.clearMarketContacts();
    return () => {
      if (this.marketStock !== binding) return;
      this.marketStock = null;
      this.clearMarketContacts();
    };
  }

  /** 绑定超市购物车守恒池：顾客真实借还，理货员在缺车时经员工通道补购物车。 */
  bindMarketCarts(binding: MarketCartBinding): () => void {
    this.marketCarts = binding;
    return () => {
      if (this.marketCarts !== binding) return;
      for (const [id, entry] of this.actuals) if (entry.shopping || this.marketVisitors.has(id)) {
        binding.pool.releaseActorToReturn(id);
        entry.shopping = undefined;
      }
      this.marketCarts = null;
    };
  }

  private clearMarketContacts(): void {
    for (const entry of this.actuals.values()) entry.marketContact = undefined;
  }

  private marketTrolleyReturnLength(anchorId: string): number {
    const key = `${currentGateRevision()}|${anchorId}`;
    const cached = this.trolleyDistances.get(key);
    if (cached !== undefined) return cached;
    const from = anchorPoint(MARKET_MAP, anchorId);
    const parked = anchorPoint(MARKET_MAP, marketRestockStop('trolley').at);
    const distance = from && parked ? worldRoutePlanner.plan(MARKET_MAP, from, parked, 'market_staff', PUSHING_NPC_FOOTPRINT)?.length ?? Infinity : Infinity;
    if (this.trolleyDistances.size >= 32) this.trolleyDistances.clear();
    this.trolleyDistances.set(key, distance);
    return distance;
  }

  private stepTrolleyReturn(actual: NpcActual, env: ActualEnv): boolean {
    if (!this.marketTrolley.needsReturn()) return false;
    const stop = marketRestockStop('trolley');
    if (!anchorPoint(MARKET_MAP, stop.at)) return false;
    const progress = stepNpcStop(actual, env, { ...stop, key: 'market-trolley:return', map: MARKET_MAP, durationMs: 0 }, undefined);
    this.marketTrolley.park(actual.npcId, progress.arrived && progress.complete);
    return true;
  }

  requestMarketYieldAt(point: Vec2): void {
    this.marketYieldTarget = { point, expiresAtMs: this.realClock(worldClock.now()) + 3000 };
  }

  private syncMarketNpcFootprint(actual: NpcActual, env: ActualEnv): void {
    if (actual.mapId !== MARKET_MAP || actual.stage === 'hidden') return;
    const registry = venueNpcRegistries.get(MARKET_MAP);
    if (!registry) return;
    const footprint = env.marketNpcTrolley || env.marketNpcCart ? PUSHING_NPC_FOOTPRINT : NPC_FOOTPRINT;
    const registered = registry.getActor(npcActorId(actual.npcId));
    // collisionActorOf 只在首次登记写 footprint：借车 / 还车后把已登记身体的半径对齐真实身位（不重新登记已摘掉的隐形身体）
    if (registered && registered.footprint.radius !== footprint.radius) {
      registry.upsertActor({ id: registered.id, mapId: MARKET_MAP, footprint, pos: actual.motion });
    }
  }

  /** 玩家途中 / 固定站位被超市来访顾客明确挡住时由公共 actorYield 接入：复用 findYieldRoute 侧移，之后恢复原站。 */
  requestMarketActorYield(req: ActorYieldRequest): boolean {
    let accepted = false;
    for (const [id, entry] of this.actuals) {
      if (!req.blockers.includes(npcActorId(id)) || !this.canMarketVisitorYield(id, entry)) continue;
      const actual = entry.actual;
      const env = this.env(id, worldClock.now(), 0);
      if (entry.marketYieldUntilMs !== undefined && !(actual.stuck && !actual.walking)) {
        entry.marketYieldUntilMs = env.nowMs + MARKET_YIELD_RETRY_MS;
        entry.marketYieldExternal = true;
        entry.marketYieldEarlyRelease = true;
        accepted = true;
        continue;
      }
      if (Math.hypot(actual.motion.x - req.point.x, actual.motion.y - req.point.y) > req.clearance) continue;
      const viewRoute = this.lastView?.mapId === MARKET_MAP ? this.lastView.playerRoute : undefined;
      const route = viewRoute?.length ? viewRoute : [req.point];
      if (!this.startMarketYield(entry, env, actual.dest?.anchorId ?? '', {
        external: true, earlyRelease: true, player: { x: req.from.x, y: req.from.y }, route, requestPoint: req.point,
      })) {
        entry.marketYieldRetryAtMs = env.nowMs + 250;
        continue;
      }
      accepted = true;
    }
    return accepted;
  }

  /** 玩家到达 / 取消 / 放弃时释放由 actorYield 接手的让路，让访客从当前真实位置走回原站。 */
  releaseMarketActorYield(): void {
    for (const entry of this.actuals.values()) {
      entry.marketYieldRetryAtMs = undefined;
      if (!entry.marketYieldExternal) continue;
      entry.marketYieldUntilMs = undefined;
      entry.marketYieldExternal = undefined;
      entry.marketYieldEarlyRelease = undefined;
      entry.marketYieldSinceMs = undefined;
    }
  }

  private canMarketVisitorYield(id: string, entry: ActualEntry): boolean {
    if (!this.marketVisitors.has(id) || entry.lease || entry.pause) return false;
    const actual = entry.actual;
    return actual.mapId === MARKET_MAP && actual.stage === 'present' &&
      !actual.rising && !(actual.seat && actual.sitK > 0) && !actual.waitingForDoor;
  }

  private startMarketYield(
    entry: ActualEntry,
    env: ActualEnv,
    anchorId: string,
    opts: { external?: boolean; earlyRelease?: boolean; heading?: Vec2; player?: Vec2; route?: readonly Vec2[]; requestPoint?: Vec2 },
  ): boolean {
    const actual = entry.actual;
    const player = opts.player ?? env.player;
    if (!player) return false;
    const route = opts.route ?? this.lastView?.playerRoute ?? [];
    const profile = npcProfileFor(actual.npcId, MARKET_MAP);
    const footprint = env.marketNpcTrolley || env.marketNpcCart ? PUSHING_NPC_FOOTPRINT : NPC_FOOTPRINT;
    const radius = footprint.radius;
    const actorId = npcActorId(actual.npcId);
    const registry = venueNpcRegistries.get(MARKET_MAP);
    const occupied = (point: Vec2): boolean => {
      if (this.marketPointOccupied(point, MARKET_YIELD_DISTANCE, actual.npcId)) return true;
      if (opts.requestPoint && Math.hypot(point.x - opts.requestPoint.x, point.y - opts.requestPoint.y) < MARKET_YIELD_DISTANCE) return true;
      if (registry) {
        const bounds = { minX: point.x - radius, minY: point.y - radius, maxX: point.x + radius, maxY: point.y + radius };
        if (!canOccupy(point, footprint, registry.queryMapColliders(MARKET_MAP, bounds))) return true;
      }
      return false;
    };
    const plan = (point: Vec2) => {
      const planned = worldRoutePlanner.plan(MARKET_MAP, actual.motion, point, profile, footprint);
      if (!planned) return null;
      let from: Vec2 = { x: actual.motion.x, y: actual.motion.y };
      for (const to of planned.pts) {
        // 让路落脚点与路径同样受该访客身份 / 结账许可门禁和门扇阻挡约束，不穿闸、不闯门
        if (!npcSegmentAllowed(MARKET_MAP, profile, from, to, env.marketVisitPermit, radius) ||
            this.marketDoors?.blocks(actorId, from, to, radius)) return null;
        from = to;
      }
      return planned;
    };
    // 固定 54 首选；货架与地板之间容不下 54 时退到更近的可站侧移点，由玩家实时扫掠贴边绕过，不把人塞进货架
    for (const offset of [MARKET_YIELD_DISTANCE * 1.5, MARKET_YIELD_DISTANCE * 1.25, MARKET_YIELD_DISTANCE]) {
      const relocation = findYieldRoute({
        position: actual.motion,
        player,
        route,
        heading: opts.heading,
        clearance: radius,
        lookAhead: MARKET_YIELD_LOOK_AHEAD,
        offset,
        maxLength: MARKET_YIELD_DISTANCE * 2,
        occupied,
        plan,
      });
      if (!relocation) continue;
      const { point, path } = relocation;
      entry.marketContact = undefined;
      entry.marketYieldUntilMs = env.nowMs + MARKET_YIELD_RETRY_MS;
      entry.marketYieldSinceMs = undefined;
      entry.marketYieldRetryAtMs = undefined;
      entry.marketYieldExternal = opts.external || undefined;
      entry.marketYieldEarlyRelease = opts.earlyRelease || undefined;
      actual.stallMs = 0;
      actual.stalledReplanned = false;
      setDestination(actual, {
        key: `market-yield:${anchorId}`, mapId: MARKET_MAP, anchorId: '', ...point,
        facing: actual.motion.facingDir, activity: 'wait', then: 'stay',
      }, env, path.pts);
      return true;
    }
    return false;
  }

  private stepMarketYield(entry: ActualEntry, env: ActualEnv, anchorId: string, activity: NpcActivityId, enRoute: boolean): boolean {
    const actual = entry.actual;
    if (actual.mapId !== MARKET_MAP || !env.player || env.player.mapId !== MARKET_MAP) return false;
    if (entry.lease || entry.pause || actual.stage !== 'present') return false;
    if (actual.rising || (actual.seat && actual.sitK > 0) || actual.waitingForDoor) return false;
    if (entry.marketYieldUntilMs !== undefined) {
      if (env.nowMs >= entry.marketYieldUntilMs || (actual.stuck && !actual.walking && !actual.motion.path.length)) {
        entry.marketYieldUntilMs = undefined;
        entry.marketYieldExternal = undefined;
        entry.marketYieldEarlyRelease = undefined;
        entry.marketYieldSinceMs = undefined;
        return false;
      }
      stepNpcActual(actual, env);
      if (entry.marketYieldEarlyRelease && !actual.walking && actual.arrived) {
        const route = this.lastView?.playerRoute ?? [];
        const heading = routeBlockingDirection(actual.motion, env.player, route, MARKET_YIELD_DISTANCE, MARKET_YIELD_LOOK_AHEAD);
        const near = Math.hypot(actual.motion.x - env.player.x, actual.motion.y - env.player.y) <= MARKET_YIELD_DISTANCE;
        if (!heading && !near) {
          entry.marketYieldUntilMs = undefined;
          entry.marketYieldExternal = undefined;
          entry.marketYieldEarlyRelease = undefined;
          return false;
        }
      }
      return true;
    }
    const player = env.player;
    const route = this.lastView?.playerRoute ?? [];
    const heading = routeBlockingDirection(actual.motion, player, route, MARKET_YIELD_DISTANCE, MARKET_YIELD_LOOK_AHEAD);
    const nearby = Math.hypot(actual.motion.x - player.x, actual.motion.y - player.y) <= MARKET_YIELD_DISTANCE;
    if (!actual.arrived || actual.walking) {
      // 途中访客只在挡着玩家当前行走路线时主动让路；玩家站定时路过不应被迫改道，真实碰撞由外部 actorYield 按阻挡者接手。
      // 门闸等待 / 租约 / 暂停不动。
      const radius = env.marketNpcTrolley || env.marketNpcCart ? PUSHING_NPC_FOOTPRINT.radius : NPC_FOOTPRINT.radius;
      if (!enRoute || actual.dest?.mapId !== MARKET_MAP || !heading ||
          env.marketDoors?.waits(npcActorId(actual.npcId), actual.motion, actual.motion.path, radius) ||
          (entry.marketYieldRetryAtMs !== undefined && env.nowMs < entry.marketYieldRetryAtMs)) {
        entry.marketYieldSinceMs = undefined;
        return false;
      }
      if (!this.startMarketYield(entry, env, anchorId, { heading, earlyRelease: true })) {
        entry.marketYieldRetryAtMs = env.nowMs + 250;
        return false;
      }
      stepNpcActual(actual, env);
      return true;
    }
    if (actual.dest?.anchorId !== anchorId || (enRoute && activity !== 'browse')) {
      entry.marketYieldSinceMs = undefined;
      return false;
    }
    const requested = this.marketYieldTarget;
    const standClaimed = requested && requested.expiresAtMs > env.nowMs &&
      Math.hypot(requested.point.x - actual.motion.x, requested.point.y - actual.motion.y) <= MARKET_YIELD_DISTANCE;
    if (!nearby && !heading && !standClaimed) {
      entry.marketYieldSinceMs = undefined;
      return false;
    }
    entry.marketYieldSinceMs ??= env.nowMs;
    if (!heading && !standClaimed && !marketShouldYield(entry.marketYieldSinceMs, env.nowMs, nearby)) return false;
    if (!this.startMarketYield(entry, env, anchorId, { heading })) {
      entry.marketYieldSinceMs = env.nowMs;
      return false;
    }
    stepNpcActual(actual, env);
    return true;
  }

  private updateMarketContact(entry: ActualEntry, planned: NpcPlacement, env: ActualEnv): boolean {
    const actual = entry.actual;
    const leg = planned.leg;
    const active = leg.kind === 'act' && (['work', 'stock', 'clean', 'observe', 'food_service'].includes(leg.activity) ||
      (entry.shopping && (leg.activity === 'browse' || leg.activity === 'queue')));
    if (!active || !actual.arrived || actual.walking || actual.stage !== 'present' ||
        leg.mapId !== MARKET_MAP || actual.mapId !== leg.mapId || actual.dest?.anchorId !== leg.at.anchorId) {
      entry.marketContact = undefined;
      return false;
    }
    const durationMs = Math.min(20_000, (leg.end - leg.start) * 1000);
    const previous = entry.marketContact;
    const contact = advanceNpcContact(previous, actual.dest.key, leg.activity, durationMs, env.dtMs);
    entry.marketContact = contact;
    return contact.phase === 'contact' || (previous?.phase === 'reach' && previous.key === contact.key && contact.phase !== 'reach');
  }

  private destOfStop(lease: LeaseState, index: number): NpcDestination {
    const stop = lease.stops[index];
    const p = anchorPoint(stop.mapId, stop.anchorId)!;
    const last = index >= lease.stops.length - 1;
    return {
      key: `lease:${lease.serial}:${index}`,
      mapId: p.mapId,
      x: p.x,
      y: p.y,
      anchorId: p.id,
      facing: stop.facing ?? p.facing ?? 'down',
      activity: stop.activity,
      then: last && lease.final === 'leave' ? 'hide' : 'stay',
      ...(stop.seat ? { seat: stop.seat } : {}),
    };
  }

  private handleOf(id: string, lease: LeaseState): LeaseHandle {
    return { npcId: id, owner: lease.owner, taskId: lease.taskId, serial: lease.serial };
  }

  private stepLease(entry: ActualEntry, env: ActualEnv): void {
    const lease = entry.lease!;
    const a = entry.actual;
    const curStop = lease.stops[lease.index];
    if (curStop?.seat) {
      this.claimSeat(a.npcId, curStop.seat, `lease:${lease.serial}:${lease.index}`);
    }
    // 屏外赶来的工单参与者（在别的地图朝玩家当前所在地图走）：加快屏外赶路，进门后立即恢复正常步速
    const offscreenApproach =
      !leaseOwnerOf(lease.owner)?.normalCommute &&
      this.lastView !== null &&
      a.mapId !== this.lastView.mapId &&
      curStop?.mapId === this.lastView.mapId;
    const stepEnv = offscreenApproach ? { ...env, speed: Math.max(env.speed, 960) } : env;
    stepNpcActual(a, stepEnv);
    if (lease.final === 'leave' && a.stage === 'hidden') {
      // 最后一位走完并离场：交还给日程并释放座位（访客没有日程可交还，直接撤场）
      this.releaseLease(a.npcId, entry);
      return;
    }
    if (a.arrivals > lease.seen) {
      lease.seen = a.arrivals;
      if (lease.index < lease.stops.length - 1) {
        lease.waitMs = offscreenApproach ? 0 : (lease.stops[lease.index].dwell ?? 0) * 1000;
        lease.waiting = true;
      }
    }
    if (lease.waiting) {
      lease.waitMs -= env.dtMs;
      if (lease.waitMs <= 0) {
        lease.waiting = false;
        lease.index++;
        const nextStop = lease.stops[lease.index];
        if (!nextStop?.seat) this.releaseSeats(a.npcId);
        setDestination(a, this.destOfStop(lease, lease.index), stepEnv);
      }
    }
  }

  /**
   * 这条租约此刻是否还有效：到了过期时刻就像持有方自己收尾一样释放（座位、目标清掉；居民回到日程，访客撤场），返回 null。
   * 查询也走它：不靠 tick 跑过才生效，到期的句柄立刻失效。
   */
  private liveLeaseOf(id: string, entry: ActualEntry, nowMs: number): LeaseState | null {
    const lease = entry.lease;
    if (!lease) return null;
    const expiresAtMs = lease.participant?.expiresAtMs;
    if (expiresAtMs === undefined || this.realClock(nowMs) < expiresAtMs) return lease;
    this.releaseLease(id, entry);
    return null;
  }

  /** 释放租约（endLease / 到期 / 离场共用的收尾）：座位、目标清掉，居民从实际位置回到日程；访客没有日程，直接撤场 */
  private releaseLease(id: string, entry: ActualEntry): void {
    this.releaseSeats(id);
    entry.lease = null;
    this.doorGate.forget(id);
    entry.actual.dest = null;
    if (isParticipantId(id)) this.dropActual(id);
  }

  /** 这个人此刻是否被玩家的业务借调着（到期的租约不算） */
  hasLease(id: string, nowMs: number = worldClock.now()): boolean {
    const entry = this.liveActual(id, nowMs);
    return entry != null && this.liveLeaseOf(id, entry, nowMs) != null;
  }

  /** 读取当前有效租约句柄（没有 / 已过期返回 null） */
  leaseHandle(id: string, nowMs: number = worldClock.now()): LeaseHandle | null {
    const entry = this.liveActual(id, nowMs);
    const lease = entry && this.liveLeaseOf(id, entry, nowMs);
    return lease ? this.handleOf(id, lease) : null;
  }

  /** 经 requestParticipant 借走的参与者句柄（种类 / 角色 / 过期）；不是参与者租约或已过期返回 null */
  leaseParticipant(id: string, nowMs: number = worldClock.now()): ParticipantHandle | null {
    const entry = this.liveActual(id, nowMs);
    const lease = entry && this.liveLeaseOf(id, entry, nowMs);
    return lease?.participant ? this.participantHandleOf(id, lease) : null;
  }

  /** 此刻还在场的参与者（经 requestParticipant 借走的，到期的已经释放）：按地点筛，省略 = 全部 */
  activeParticipants(venueId?: LeaseOwner, nowMs: number = worldClock.now()): readonly ParticipantHandle[] {
    const out: ParticipantHandle[] = [];
    for (const [id, entry] of this.actuals) {
      const lease = this.liveLeaseOf(id, entry, nowMs);
      if (!lease?.participant) continue;
      if (venueId !== undefined && lease.owner !== venueId) continue;
      out.push(this.participantHandleOf(id, lease));
    }
    return out;
  }

  private participantHandleOf(id: string, lease: LeaseState): ParticipantHandle {
    const info = lease.participant!;
    return {
      ...this.handleOf(id, lease),
      kind: info.kind,
      roleId: info.roleId,
      ...(info.expiresAtMs !== undefined ? { expiresAtMs: info.expiresAtMs } : {}),
      ...(info.appearancePresetId !== undefined ? { appearancePresetId: info.appearancePresetId } : {}),
    };
  }

  /** 借调是否已经走到当前这一站（没到之前不提供服务；到期的句柄一律 false） */
  leaseArrived(id: string, nowMs: number = worldClock.now(), handle?: LeaseHandle): boolean {
    const entry = this.liveActual(id, nowMs);
    const lease = entry && this.liveLeaseOf(id, entry, nowMs);
    if (!entry || !lease || !entry.actual.arrived) return false;
    if (handle && (lease.owner !== handle.owner || lease.taskId !== handle.taskId || lease.serial !== handle.serial)) {
      return false;
    }
    return true;
  }

  /** 52 号 R01：美容院等需要真正坐稳的服务，检查地图正确、角色可见、到达目标座位、sitK=1 且句柄仍有效 */
  leaseSeated(id: string, mapId: string, handle?: LeaseHandle, nowMs: number = worldClock.now()): boolean {
    const entry = this.liveActual(id, nowMs);
    const lease = entry && this.liveLeaseOf(id, entry, nowMs);
    if (!entry || !lease) return false;
    if (handle && (lease.owner !== handle.owner || lease.taskId !== handle.taskId || lease.serial !== handle.serial)) {
      return false;
    }
    const a = entry.actual;
    if (a.mapId !== mapId || a.stage === 'hidden' || !a.arrived) return false;
    return Boolean(a.seat && a.sitK >= 0.99);
  }

  /** 站点校验（居民与访客共用）：锚点都存在、座位没被别人占、从出发点走得到（跨图走真实门户） */
  private validateStops(req: LeaseRequest, id: string, from: { mapId: string; x: number; y: number }): { ok: true } | Extract<LeaseResult, { ok: false }> {
    if (!req.stops.length) return { ok: false, code: 'UNKNOWN_ANCHOR', detail: 'no stops' };
    const points: Array<{ mapId: string; x: number; y: number }> = [];
    for (const stop of req.stops) {
      const p = stop.mapId && stop.anchorId ? anchorPoint(stop.mapId, stop.anchorId) : null;
      if (!p) return { ok: false, code: 'UNKNOWN_ANCHOR', detail: `${stop.mapId}:${stop.anchorId}` };
      if (stop.seat) {
        const key = `${stop.seat.benchId}:${stop.seat.seat}`;
        const holder = this.seatOwners.get(key);
        if ((holder && holder !== id) || this.seatTaken(stop.seat.benchId, stop.seat.seat, id)) {
          return { ok: false, code: 'BUSY', detail: `seat ${key} occupied` };
        }
      }
      points.push({ mapId: p.mapId, x: p.x, y: p.y });
    }
    let pos = from;
    const footprint = this.marketTrolleyHeldBy(id) || this.marketVisitorHasCart(id) ? PUSHING_NPC_FOOTPRINT : undefined;
    for (const next of points) {
      if (!Number.isFinite(travelSeconds(id, pos, next, 1, footprint))) return { ok: false, code: 'UNREACHABLE', detail: `${pos.mapId} -> ${next.mapId}:${req.stops[points.indexOf(next)].anchorId}` };
      pos = next;
    }
    return { ok: true };
  }

  private validateLease(id: string, req: LeaseRequest, from: { mapId: string; x: number; y: number }): { ok: true } | Extract<LeaseResult, { ok: false }> {
    if (!this.schedules.some((s) => s.npcId === id)) return { ok: false, code: 'UNKNOWN_NPC', detail: id };
    if (!leaseRoleOf(req.owner, id, this.schedules)) return { ok: false, code: 'FORBIDDEN', detail: `${req.owner} may not lease ${id}` };
    return this.validateStops(req, id, from);
  }

  /** 这个人此刻的实际出发点（有实际状态取实际位置；否则取时间线位置） */
  private startPoint(id: string, nowMs: number): { mapId: string; x: number; y: number } | null {
    const entry = this.liveActual(id, nowMs);
    if (entry) {
      const a = entry.actual;
      if (a.stage === 'hidden') return a.hiddenAt;
      // 坐在长椅上（含落座/起身途中）：座位在长椅的碰撞范围里，走不出去；起身的第一步是回到椅前站位，路线从那里算
      const approach = (a.sitK > 0 || a.rising) && a.seat ? anchorPoint(a.mapId, `${a.seat.benchId}_approach`) : null;
      if (approach) return { mapId: a.mapId, x: approach.x, y: approach.y };
      return { mapId: a.mapId, x: a.motion.x, y: a.motion.y };
    }
    const timeline = this.ensureTimeline(id);
    if (!timeline) return null;
    const p = placementAt(timeline, this.seconds(nowMs));
    if (p.kind === 'offstage') return { mapId: p.leg.kind === 'offstage' ? p.leg.at.mapId : 'town', x: p.x, y: p.y };
    if (p.seat && p.mapId) {
      const approach = anchorPoint(p.mapId, `${p.seat.benchId}_approach`);
      if (approach) return { mapId: p.mapId, x: approach.x, y: approach.y };
    }
    return { mapId: p.mapId ?? 'town', x: p.x, y: p.y };
  }

  /** Preflight for a social visit. Validate again when the actual lease is applied. */
  visitAvailability(id: string, stop: LeaseStop, activitySeconds: number, nowMs: number = worldClock.now()): VisitAvailability {
    const timeline = this.ensureResident(id);
    if (!timeline) return 'busy';
    const transit = this.journeys.get(id);
    if (transit) return transit.state;
    const p = this.placement(id, nowMs);
    const entry = timeline.schedule.entries.find((e) => e.id === p?.entryId);
    if (entry?.transit && p?.activity === 'wait') return 'waiting';
    if (!p || p.kind === 'fade' || this.hasLease(id, nowMs) || this.pauseReason(id) ||
        this.marketVisitors.has(id) || this.marketVisitorHasCart(id) || this.marketTrolleyHeldBy(id)) return 'busy';
    const duty = timeline.schedule.duty;
    const seconds = this.seconds(nowMs);
    if ((duty && seconds >= duty.from * 60 && seconds < duty.to * 60) ||
      ['work','serve','stock','food_service','clean'].includes(p.activity ?? '')) return 'working';
    if (p.activity === 'queue' || (entry?.visit && entry.visit.shop === p.mapId)) return 'busy';
    if (stop.seat) {
      const { benchId, seat } = stop.seat;
      if (this.seatTaken(benchId, seat, id) || this.seatOwners.has(`${benchId}:${seat}`)) return 'seat';
    }
    const from = this.startPoint(id, nowMs);
    const goal = anchorPoint(stop.mapId, stop.seat ? `${stop.seat.benchId}_approach` : stop.anchorId);
    if (!from || !goal) return 'route';
    const out = travelSeconds(id, from, goal, timeline.speed);
    if (!Number.isFinite(out)) return 'route';
    if (duty) {
      const nextShift = duty.from * 60 + (seconds >= duty.to * 60 ? 86400 : 0);
      const planned = placementAt(timeline, duty.from * 60);
      const post = planned.mapId === duty.mapId ? { mapId: duty.mapId, x: planned.x, y: planned.y } : from;
      const back = travelSeconds(id, goal, post, timeline.speed);
      if (seconds + out + activitySeconds + back + 5 * 60 > nextShift) return 'shift';
    }
    return 'ready';
  }

  private beginLease(id: string, req: LeaseRequest, nowMs: number, participant?: ParticipantInfo): LeaseResult {
    const from = this.startPoint(id, nowMs);
    if (!from) return { ok: false, code: 'UNKNOWN_NPC', detail: id };
    // 访客不在居民名册里（资格由地点的 visitor 规则给），只校验站点；居民按登记的资格 + 站点校验
    const check = participant?.kind === 'visitor' ? this.validateStops(req, id, from) : this.validateLease(id, req, from);
    if (!check.ok) return check;
    const entry = this.actualFor(id, nowMs);
    if (!entry) return { ok: false, code: 'UNKNOWN_NPC', detail: id };
    const taskId = req.taskId ?? `default:${req.owner}`;
    // 校验全部通过后才改状态：借用方接管，之前的暂停一律作废
    entry.pause = null;
    const serial = ++this.leaseSerial;
    entry.lease = { owner: req.owner, taskId, stops: req.stops, final: req.final, index: 0, seen: entry.actual.arrivals, waitMs: 0, waiting: false, serial, ...(participant ? { participant } : {}) };
    if (req.stops[0]?.seat) {
      this.claimSeat(id, req.stops[0].seat, `lease:${serial}:0`);
    } else {
      this.releaseSeats(id);
    }
    setDestination(entry.actual, this.destOfStop(entry.lease, 0), this.env(id, nowMs, 0));
    return { ok: true, handle: this.handleOf(id, entry.lease) };
  }

  /** 开一笔租约（startLease 与 requestParticipant 共用）：到期的旧租约先释放；同 owner + 同 taskId 幂等返回当前句柄，不同任务 BUSY，校验不过整笔拒绝 */
  private leaseStart(id: string, req: LeaseRequest, nowMs: number, participant?: ParticipantInfo): LeaseResult {
    const entry = this.liveActual(id, nowMs);
    const existing = entry && this.liveLeaseOf(id, entry, nowMs);
    const taskId = req.taskId ?? `default:${req.owner}`;
    if (existing) {
      if (existing.owner === req.owner && existing.taskId === taskId) return { ok: true, handle: this.handleOf(id, existing) };
      return { ok: false, code: 'BUSY', detail: `${id} is already leased by ${existing.owner}:${existing.taskId}` };
    }
    if (leaseOwnerOf(req.owner)?.normalCommute && req.stops.length &&
        this.visitAvailability(id, req.stops[0], req.stops[0].dwell ?? 0, nowMs) !== 'ready') {
      return { ok: false, code: 'BUSY', detail: `${id} is unavailable for this visit` };
    }
    if (entry?.station || entry?.shopping || this.marketVisitors.has(id) || this.scheduledCustomer(id, req.owner, nowMs)) {
      return { ok: false, code: 'BUSY', detail: `${id} is using a booked station` };
    }
    if (this.journeys.has(id)) return { ok: false, code: 'BUSY', detail: `${id} is in transit` };
    return this.beginLease(id, { ...req, taskId }, nowMs, participant);
  }

  /**
   * 把一位实名居民临时借给玩家当前的业务（哪家店能借谁，看这家店登记的借调资格 leaseOwnerOf）：
   * - 已有其他业务或不同工单租约时直接返回 BUSY，绝不静默取消旧租约；
   * - 同 owner + 同 taskId 重复 start 幂等返回当前句柄；
   * - 任何一项校验不过（未知的人 / 锚点不存在 / 无权 / 座位忙 / 路线不可达）都整笔拒绝，状态不变。
   */
  startLease(id: string, req: LeaseRequest, nowMs: number = worldClock.now()): LeaseResult {
    return this.leaseStart(id, req, nowMs);
  }

  /**
   * 统一的人员申请（59 号 §4.1）：地点 + 任务 + 角色借一位员工 / 居民顾客，或者要一位访客。规则：
   * - 资格按地点登记的数据判：员工必须是在这家店上班的居民，居民顾客必须是这家店肯借的居民，访客看地点有没有登记 visitor 规则；
   * - eligiblePolicyId 必须等于地点登记的 participantPolicyId（地点登记了的话），按旧策略签发的任务不借人（POLICY_MISMATCH）；
   * - 候选按给定顺序（省略 = 名册顺序）找第一位合法且空闲的：资格不对或被别的任务借着的跳过，谁都不行 → NO_CANDIDATE（detail 列出每位的失败原因）；
   *   只指定了一位候选人时原样返回她的失败原因（BUSY / UNREACHABLE / FORBIDDEN…）——要「就是这个人」就别让她被扫描替代；
   * - 同地点 + 同任务重复申请幂等返回同一个句柄；不同任务冲突 BUSY，不静默抢人；
   * - expiresAtMs 到了就释放（见 liveLeaseOf）；申请时已经过期 → EXPIRED；
   * - final 省略 = stay（到位后待命）；要离场就 extendLease 续一段走到出口并带 final: 'leave'；
   * - 访客从登记的进场锚点淡入、真实走到第一站（路线不可达整笔拒绝、不留幽灵），同时在场到了上限 BUSY，外观按 appearances 轮转；
   *   实例 ID = participantInstanceId(地点, 任务)，与居民、按班表来的匿名来客都不同。
   */
  requestParticipant(req: ParticipantRequest, nowMs: number = worldClock.now()): ParticipantResult {
    const def = leaseOwners.get(req.venueId);
    if (!def) return { ok: false, code: 'FORBIDDEN', detail: `${req.venueId} is not a registered lease owner` };
    if (def.participantPolicyId !== undefined && req.eligiblePolicyId !== def.participantPolicyId) {
      return { ok: false, code: 'POLICY_MISMATCH', detail: `${req.venueId} participants follow policy ${def.participantPolicyId}, task ${req.taskId} was issued for ${req.eligiblePolicyId ?? 'none'}` };
    }
    if (req.expiresAtMs !== undefined && req.expiresAtMs <= this.realClock(nowMs)) {
      return { ok: false, code: 'EXPIRED', detail: `task ${req.taskId} expired at ${req.expiresAtMs} (now ${nowMs})` };
    }
    // 没有站点是申请本身写错了：整笔拒绝，不逐个候选人去试
    if (!req.stops.length) return { ok: false, code: 'UNKNOWN_ANCHOR', detail: 'no stops' };
    if (req.kind === 'visitor') return this.requestVisitor(def, req, nowMs);
    const want = req.kind === 'staff' ? 'staff' : 'customer';
    const participant: ParticipantInfo = { kind: req.kind, roleId: req.roleId, ...(req.expiresAtMs !== undefined ? { expiresAtMs: req.expiresAtMs } : {}) };
    const ids = req.candidates ?? this.ids;
    const failures: string[] = [];
    let last: ParticipantResult | null = null;
    for (const id of ids) {
      if (leaseRoleOf(req.venueId, id, this.schedules) !== want) {
        last = { ok: false, code: 'FORBIDDEN', detail: `${id} is not a ${want} of ${req.venueId}` };
        failures.push(`${id}:FORBIDDEN`);
        continue;
      }
      const res = this.leaseStart(id, { owner: req.venueId, taskId: req.taskId, stops: req.stops, final: req.final ?? 'stay' }, nowMs, participant);
      if (res.ok) return { ok: true, handle: this.adoptParticipant(id, participant) };
      last = res;
      failures.push(`${id}:${res.code}`);
    }
    if (req.candidates && ids.length === 1 && last) return last;
    return { ok: false, code: 'NO_CANDIDATE', detail: `${req.venueId} has no free ${want} for task ${req.taskId} (${failures.join(', ') || 'no candidates'})` };
  }

  /** 刚开 / 幂等命中的租约挂上参与者信息（幂等命中 startLease 开的同一任务租约时它还没有），返回参与者句柄 */
  private adoptParticipant(id: string, participant: ParticipantInfo): ParticipantHandle {
    const lease = this.actuals.get(id)!.lease!;
    if (!lease.participant) lease.participant = participant;
    return this.participantHandleOf(id, lease);
  }

  /** 访客申请：按地点登记的 visitor 规则进场（见 requestParticipant） */
  private requestVisitor(def: Readonly<LeaseOwnerDef>, req: ParticipantRequest, nowMs: number): ParticipantResult {
    const policy = def.visitor;
    if (!policy) return { ok: false, code: 'FORBIDDEN', detail: `${def.id} does not host visitors` };
    const id = participantInstanceId(def.id, req.taskId);
    const entry = this.liveActual(id, nowMs);
    const existing = entry && this.liveLeaseOf(id, entry, nowMs);
    if (existing) return { ok: true, handle: this.adoptParticipant(id, { kind: 'visitor', roleId: req.roleId, ...(req.expiresAtMs !== undefined ? { expiresAtMs: req.expiresAtMs } : {}) }) };
    // 同时在场的访客到了上限：不无限生成，让调用方排队 / 友好提示
    const hosting = this.activeParticipants(def.id, nowMs).filter((p) => p.kind === 'visitor').length;
    if (hosting >= policy.maxConcurrent) return { ok: false, code: 'BUSY', detail: `${def.id} already hosts ${hosting} visitor(s), limit ${policy.maxConcurrent}` };
    const spawn = anchorPoint(policy.spawn.mapId, policy.spawn.anchorId);
    if (!spawn) return { ok: false, code: 'UNKNOWN_ANCHOR', detail: `${policy.spawn.mapId}:${policy.spawn.anchorId}` };
    const seq = this.guestSeq.get(def.id) ?? 0;
    this.guestSeq.set(def.id, seq + 1);
    const preset = policy.appearances.length ? policy.appearances[seq % policy.appearances.length] : undefined;
    const participant: ParticipantInfo = {
      kind: 'visitor',
      roleId: req.roleId,
      ...(req.expiresAtMs !== undefined ? { expiresAtMs: req.expiresAtMs } : {}),
      ...(preset ? { appearancePresetId: preset } : {}),
    };
    // 访客在进场锚点淡入，再由租约给目标、真实走到第一站（到位后待命，直到释放 / 到期 / extendLease 续到出口）
    this.actuals.set(id, { actual: createGuestActual(id, spawn, nowMs), pause: null, lease: null, seatFallback: false });
    const res = this.beginLease(id, { owner: def.id, taskId: req.taskId, stops: req.stops, final: req.final ?? 'stay' }, nowMs, participant);
    if (!res.ok) {
      // 校验不过：撤掉刚出现的访客，不留幽灵
      this.dropActual(id);
      return res;
    }
    return { ok: true, handle: this.participantHandleOf(id, this.actuals.get(id)!.lease!) };
  }

  /** 借调续一段（例如从排队位走向出口或下一站）：必须匹配当前租约 owner/句柄，校验不过保留原借调；参与者信息（种类 / 过期）跟着走 */
  extendLease(id: string, req: LeaseRequest, nowMs: number = worldClock.now()): LeaseResult {
    const entry = this.liveActual(id, nowMs);
    const cur = entry && this.liveLeaseOf(id, entry, nowMs);
    if (!entry || !cur) return this.beginLease(id, req, nowMs);
    if (cur.owner !== req.owner) {
      return { ok: false, code: 'BUSY', detail: `${id} is leased by ${cur.owner}, not ${req.owner}` };
    }
    if (req.handle) {
      if (req.handle.npcId !== id || req.handle.owner !== cur.owner || req.handle.taskId !== cur.taskId || req.handle.serial !== cur.serial) {
        return { ok: false, code: 'INVALID_HANDLE', detail: `stale or mismatched lease handle for ${id}` };
      }
    } else if (req.taskId && req.taskId !== cur.taskId) {
      return { ok: false, code: 'INVALID_HANDLE', detail: `taskId ${req.taskId} does not match active lease ${cur.taskId}` };
    }
    const from = this.startPoint(id, nowMs);
    if (!from) return { ok: false, code: 'UNREACHABLE', detail: 'no position' };
    const check = cur.participant?.kind === 'visitor' ? this.validateStops(req, id, from) : this.validateLease(id, req, from);
    if (!check.ok) return check;
    const a = entry.actual;
    entry.pause = null;
    const serial = ++this.leaseSerial;
    entry.lease = { owner: cur.owner, taskId: cur.taskId, stops: req.stops, final: req.final, index: 0, seen: a.arrivals, waitMs: 0, waiting: false, serial, ...(cur.participant ? { participant: cur.participant } : {}) };
    if (req.stops[0]?.seat) {
      this.claimSeat(id, req.stops[0].seat, `lease:${serial}:0`);
    } else {
      this.releaseSeats(id);
    }
    setDestination(a, this.destOfStop(entry.lease, 0), this.env(id, nowMs, 0));
    return { ok: true, handle: this.handleOf(id, entry.lease) };
  }

  /** 结束借调：携带句柄时必须完全匹配当前租约，防止跨业务或过期回调误释放；返回是否确实释放（访客随之撤场） */
  endLease(id: string, handle?: LeaseHandle): boolean {
    const entry = this.actuals.get(id);
    if (!entry?.lease) return false;
    if (handle) {
      if (
        handle.npcId !== id ||
        handle.owner !== entry.lease.owner ||
        handle.taskId !== entry.lease.taskId ||
        handle.serial !== entry.lease.serial
      ) {
        return false;
      }
    }
    this.releaseLease(id, entry);
    return true;
  }

  bindMarketDoorMotion(doors: MarketDoors, occupancy?: OccupancyManager): () => void {
    this.marketDoors = doors;
    this.marketOccupancy = occupancy;
    return () => {
      if (this.marketDoors !== doors) return;
      this.endMarketVisit();
      this.marketYieldTarget = undefined;
      this.marketDoors = undefined;
      this.marketOccupancy = undefined;
      for (const [id, entry] of this.actuals) {
        if (entry.actual.mapId === MARKET_MAP && !entry.lease && !this.ids.includes(id)) this.dropActual(id);
      }
    };
  }

  marketDoorActors(nowMs = worldClock.now()): MarketDoorActor[] {
    const actors: MarketDoorActor[] = [];
    for (const [id, { actual, pause }] of this.actuals) {
      if (actual.mapId !== MARKET_MAP || actual.stage === 'hidden' || this.realClock(nowMs) - actual.lastTickMs > ACTUAL_TTL_MS) continue;
      const profile = npcProfileFor(id, MARKET_MAP);
      const visit = this.marketVisitors.get(id) ?? this.actuals.get(id)?.shopping;
      const carryingTrolley = this.marketTrolleyHeldBy(id);
      const carryingCart = this.marketVisitorHasCart(id);
      const tail = carryingTrolley
        ? pushedBodyPoint(actual.motion, actual.motion.facingDir, MARKET_STAFF_TROLLEY_PROBE)
        : undefined;
      const footprint = carryingTrolley || carryingCart ? PUSHING_NPC_FOOTPRINT : NPC_FOOTPRINT;
      const radius = footprint.radius;
      actors.push({
        id: npcActorId(id), position: actual.motion, path: pause ? [] : actual.motion.path, tail,
        forwardReach: carryingTrolley || carryingCart ? MARKET_CART_FORWARD_REACH : undefined,
        speed: this.npcs.get(id)?.timeline.speed ?? 96, radius,
        allowed: (gate, direction) => {
          if (gate === 'gate_one_way_entry' && visit && !carryingCart) return false;
          const { before, after } = MARKET_GATE_OPENINGS[gate];
          return npcSegmentAllowed(MARKET_MAP, profile, direction === 1 ? before : after,
            direction === 1 ? after : before, visit?.checkedOut, radius);
        },
      });
    }
    return actors;
  }

  beginMarketVisit(
    sessionInstance: number,
    roster: ResidentRoster,
    nowMs = worldClock.now(),
    salt?: number,
  ): () => void {
    this.endMarketVisit();
    if (sessionInstance !== this.marketVisitSession) {
      this.marketVisitSession = sessionInstance;
      this.marketVisitSeq = 0;
      this.previousMarketVisit = undefined;
      this.previousMarketShoppers = new Set();
      this.marketVisitSalt = salt ?? Math.floor(Math.random() * 0x1_0000_0000);
    }
    const { dayKey, seconds } = localDaySeconds(nowMs);
    const plan = planMarketVisit({
      dayKey, seconds, visitSeq: ++this.marketVisitSeq, salt: this.marketVisitSalt,
      capacity: roster.size, previous: this.previousMarketVisit,
    });
    if (plan.visitors.length) this.previousMarketVisit = plan;
    const realNowMs = this.realClock(nowMs);
    const visit: MarketVisitState = {
      dayKey, nextEntryMs: realNowMs, roster, used: new Set(),
      slots: plan.visitors.map((visitor) => ({
        visitor, stops: [...marketVisitorStops(visitor)], token: ++this.leaseSerial,
        retriedShelves: new Set<string>(), shelfClaim: null,
        generation: 0, id: null, index: 0, availableAt: realNowMs + visitor.slot * 6000,
        attempts: 0, reservation: null, checkedOut: false, lastTakeKey: null,
      })),
    };
    this.marketVisit = visit;
    return () => { if (this.marketVisit === visit) this.endMarketVisit(); };
  }

  /** Existing resident ID → current V1–V4 shopping route. Fixed schedules and staff retain their own roles. */
  marketRouteOf(id: string): string | undefined {
    return this.marketVisitors.get(id)?.visitor.routeId;
  }

  /** NPC 持车状态：员工正在搬运回收购物车时也算推车；绑定守恒池后以池内真实登记为准 */
  marketVisitorHasCart(id: string): boolean {
    const pool = this.marketCarts?.pool;
    if (!pool) return false;
    if (pool.carryingCount(id) > 0) return !this.marketStaffCartPushingIn(id);
    return pool.hasHeld(id) && (this.marketVisitors.has(id) || !!this.actuals.get(id)?.shopping);
  }

  private releaseMarketSlot(slot: MarketVisitSlot): void {
    const id = slot.id;
    if (id) this.marketCarts?.pool.releaseActorToReturn(id);
    if (slot.reservation) this.marketOccupancy?.release(marketQueueSlot(slot.reservation), slot.token);
    if (slot.shelfClaim) this.marketOccupancy?.release(marketQueueSlot(slot.shelfClaim), slot.token);
    if (id) {
      this.marketVisitors.delete(id);
      const entry = this.actuals.get(id);
      if (entry) {
        entry.marketContact = undefined;
        entry.actual.dest = null; // resume from the shelf/exit through the paired portal
        this.doorGate.forget(id);
      }
    }
    slot.id = null;
    slot.reservation = null;
    slot.shelfClaim = null;
  }

  private endMarketVisit(): void {
    if (this.marketVisit?.used.size) this.previousMarketShoppers = this.marketVisit.used;
    for (const slot of this.marketVisit?.slots ?? []) this.releaseMarketSlot(slot);
    this.marketVisit = null;
  }

  private marketPointOccupied(at: Vec2, distance: number, except?: string): boolean {
    const player = this.lastView?.player;
    if (player && Math.hypot(player.x - at.x, player.y - at.y) < distance) return true;
    for (const [id, { actual }] of this.actuals) {
      if (id !== except && actual.mapId === MARKET_MAP && actual.stage !== 'hidden' &&
          Math.hypot(actual.motion.x - at.x, actual.motion.y - at.y) < distance) return true;
    }
    return false;
  }

  /** Route slots own the shopping sequence only. A resident enters from their own current map position. */
  private marketShopper(visit: MarketVisitState, slot: MarketVisitSlot, nowMs: number): string | undefined {
    const eligible: { id: string; preference: number; travel: number }[] = [];
    const desired = new Set(slot.visitor.stops.flatMap((stop) => {
      const station = marketShelfStationOfBrowseAnchor(stop.at);
      return station ? [...marketShelfSkus(station)] : [];
    }));
    const entrance = anchorPoint(MARKET_MAP, 'm_entry_in');
    if (!entrance) return;
    const candidates = new Rng(`${visit.dayKey}/${slot.visitor.routeId}/${slot.generation}`).shuffle([...this.ids]);
    for (const id of candidates) {
      const resident = visit.roster.get(id);
      const timeline = this.timelineOf(id);
      if (!resident || !timeline || visit.used.has(id) || this.marketVisitors.has(id) || this.journeys.has(id) ||
          this.hasLease(id, nowMs) || this.pauseReason(id) || timeline.schedule.duty ||
          leaseRoleOf(MARKET_MAP, id, this.schedules) !== 'customer') continue;
      const p = this.placement(id, nowMs);
      if (p?.mapId !== TOWN_MAP || p.kind !== 'act' || !['observe','rest','sit'].includes(p.activity ?? '')) continue;
      // An actual pose can outlive its original stop. Only the real schedule knows the next commitment.
      const scheduled = this.schedulePlacement(id, nowMs);
      if (scheduled?.mapId !== TOWN_MAP || scheduled.kind !== 'act' ||
          !['observe', 'rest', 'sit'].includes(scheduled.activity ?? '')) continue;
      const entry = timeline.schedule.entries.find((item) => item.id === scheduled.entryId);
      if (entry?.visit || entry?.transit) continue;
      const from = this.startPoint(id, nowMs);
      if (!from) continue;
      const travel = travelSeconds(id, from, entrance, timeline.speed);
      if (!Number.isFinite(travel)) continue;
      const until = scheduled.leg.end - this.seconds(nowMs);
      if (until < 2 * travel + 120) continue; // preserve the next fixed stop
      eligible.push({ id, preference: resident.likes.filter((item) => desired.has(item)).length, travel });
    }
    // A shuffled day key breaks equal preference/distance bands without privileging roster order.
    eligible.sort((a, b) => Number(this.previousMarketShoppers.has(a.id)) - Number(this.previousMarketShoppers.has(b.id)) ||
      b.preference - a.preference || Math.floor(a.travel / 30) - Math.floor(b.travel / 30));
    return eligible[0]?.id;
  }

  private advanceMarketVisit(nowMs: number): void {
    const visit = this.marketVisit;
    if (!visit) return;
    const time = localDaySeconds(nowMs);
    if (visit.dayKey !== time.dayKey) {
      this.endMarketVisit();
      return;
    }
    if (time.seconds >= (worldClock.settings.hours.supermarket.closeMinute * 60) - 60) return;
    const leaseVisitors = this.activeParticipants(MARKET_MAP, nowMs).filter((handle) => handle.kind !== 'staff').length;
    const room = Math.max(0, 8 - this.scheduledOnMapCount(MARKET_MAP, nowMs) - leaseVisitors);
    const realNowMs = this.realClock(nowMs);
    let count = this.marketVisitors.size;
    for (const slot of visit.slots) {
      if (slot.id || slot.attempts >= 12 || count >= room || slot.availableAt > realNowMs) continue;
      if (realNowMs < visit.nextEntryMs) continue;
      // Start walking from town now. The paired portal checks the landing when they arrive,
      // once the player has had time to leave the shared entrance.
      const id = this.marketShopper(visit, slot, nowMs);
      if (!id || !this.actualFor(id, nowMs)) {
        slot.attempts++;
        slot.availableAt = realNowMs + 3000;
        continue; // no free real person, no extra body
      }
      visit.used.add(id);
      this.releaseSeats(id);
      slot.id = id;
      slot.index = 0;
      slot.stopContact = undefined;
      slot.attempts = 0;
      slot.checkedOut = false;
      this.marketVisitors.set(id, slot);
      count++;
      visit.nextEntryMs = realNowMs + 6000;
    }
  }

  /** A scheduled resident has a claim while approaching or using an anchor; an active lease supplies its own destination. */
  private scheduledAnchorClaims(mapId: string, nowMs: number): ReadonlySet<string> {
    const anchors = new Set<string>();
    for (const id of this.ids) {
      const entry = this.actuals.get(id);
      if (entry?.lease) {
        const destination = entry.actual.dest;
        if (destination?.mapId === mapId && destination.anchorId) anchors.add(destination.anchorId);
        continue;
      }
      const planned = this.schedulePlacement(id, nowMs);
      if (planned?.mapId !== mapId) continue;
      const leg = planned.leg;
      if (leg.kind === 'walk' && leg.to.anchorId) anchors.add(leg.to.anchorId);
      else if (leg.kind === 'act' && leg.at.anchorId) anchors.add(leg.at.anchorId);
    }
    return anchors;
  }

  private stepMarketVisitor(id: string, entry: ActualEntry, slot: MarketVisitSlot, env: ActualEnv & { worldNowMs: number }): void {
    const actual = entry.actual;
    if (!slot.stops[slot.index]) return;
    // 让路先于货架 / 队列占用处理：侧移期间不推进也不丢弃原站，让路结束由 stepNpcStop 接回原目标
    if (this.stepMarketYield(entry, env, slot.stops[slot.index].at, slot.stops[slot.index].activity, true)) return;
    let queueIndex = slot.stops.findIndex(({ at }) => MARKET_QUEUE.some(anchor => anchor === at));
    if (localDaySeconds(env.worldNowMs).seconds >= (worldClock.settings.hours.supermarket.closeMinute * 60) - 60 && slot.index >= 2 && slot.index < queueIndex) {
      this.releaseMarketShelf(slot);
      slot.index = queueIndex;
      slot.stopContact = undefined;
    }
    let stop = slot.stops[slot.index];
    while (slot.index >= 3 && slot.index < queueIndex && !this.claimMarketShelf(id, slot, stop.at)) {
      slot.stops.splice(slot.index, 1);
      queueIndex--;
      if (!slot.retriedShelves.has(stop.at)) {
        slot.retriedShelves.add(stop.at);
        slot.stops.splice(queueIndex, 0, stop);
        queueIndex++;
      }
      stop = slot.stops[slot.index];
    }
    let at = stop.at;
    let waitingForQueue = false;
    let scheduledClaims: ReadonlySet<string> | undefined;
    if (slot.index === queueIndex) {
      const claims = this.scheduledAnchorClaims(MARKET_MAP, env.worldNowMs);
      scheduledClaims = claims;
      if (slot.reservation && claims.has(slot.reservation)) {
        this.marketOccupancy?.release(marketQueueSlot(slot.reservation), slot.token);
        slot.reservation = null;
      }
      if (!slot.reservation) {
        const choices = MARKET_QUEUE.filter((candidate) =>
          !claims.has(candidate) &&
          ![...this.marketVisitors.values()].some((other) => other.reservation === candidate));
        for (const candidate of choices) {
          const point = anchorPoint(MARKET_MAP, candidate);
          if (!point || this.marketPointOccupied(point, 25, id)) continue;
          if (this.marketOccupancy && !this.marketOccupancy.reserve(marketQueueSlot(candidate), id, slot.token, 1).ok) continue;
          slot.reservation = candidate;
          break;
        }
      }
      if (slot.reservation) {
        this.releaseMarketShelf(slot);
        at = slot.reservation;
      } else {
        at = 'm_queue_wait';
        waitingForQueue = true;
        if (!this.claimMarketShelf(id, slot, at)) {
          entry.marketContact = undefined;
          stepNpcActual(actual, env);
          return;
        }
      }
    }
    const isExit = slot.index === slot.stops.length - 1;
    const key = `market-visit:${slot.generation}:${slot.index}:${at}`;
    const durationMs = waitingForQueue ? 0 : (stop.dwell ?? 0) * 1000;
    const progress = stepNpcStop(actual, env, { ...stop, at, map: MARKET_MAP, key, durationMs }, slot.stopContact);
    if (progress.arrived) slot.stopContact = progress.contact;
    if (isExit && progress.complete) {
      const delay = new Rng(`${id}|reenter`).int(18, 35);
      this.releaseMarketSlot(slot);
      entry.marketContact = undefined;
      slot.generation++;
      slot.stops = [...marketVisitorStops(slot.visitor)];
      slot.retriedShelves.clear();
      slot.stopContact = undefined;
      slot.lastTakeKey = null;
      slot.availableAt = env.nowMs + delay * 1000;
      if (localDaySeconds(env.worldNowMs).seconds >= (worldClock.settings.hours.supermarket.closeMinute * 60) - 300) slot.attempts = 12;
      return;
    }
    if (!progress.arrived || waitingForQueue) {
      entry.marketContact = undefined;
      return;
    }
    // 66 号：来访顾客只有实际带车（marketVisitorHasCart）且在 browse 的实物展柜前进入接触相位时，按一次拿一件；
    // 同一到站用 lastTakeKey 闩住，不逐帧重复扣减；货架计数真实变化并经 onChanged 通知场景。
    const binding = this.marketStock;
    const shelfStation = binding && stop.activity === 'browse' && slot.reservation === null
      ? marketShelfStationOfBrowseAnchor(at)
      : null;
    entry.marketContact = shelfStation ? progress.contact : undefined;
    if (shelfStation && progress.firstContact) this.shopperContact(id, slot, at, key);
    const firstQueueAnchor = MARKET_QUEUE[0];
    if (slot.index === queueIndex && slot.reservation && slot.reservation !== firstQueueAnchor) {
      if (!scheduledClaims?.has(firstQueueAnchor) &&
          ![...this.marketVisitors.values()].some((other) => other.reservation === firstQueueAnchor)) {
        this.marketOccupancy?.release(marketQueueSlot(slot.reservation), slot.token);
        slot.reservation = null;
      }
      return;
    }
    if (!progress.complete) return;
    this.releaseMarketShelf(slot);
    if (!this.transferCart(id, at)) {
      if (progress.contact && durationMs > 0) slot.stopContact = { ...progress.contact, elapsedMs: durationMs * 0.25 };
      entry.marketContact = undefined;
      return;
    }
    if (slot.index === queueIndex) {
      if (slot.reservation) this.marketOccupancy?.release(marketQueueSlot(slot.reservation), slot.token);
      slot.reservation = null;
      this.shopperContact(id, slot, at, key);
    }
    slot.index++;
    slot.stopContact = undefined;
  }

  private claimMarketShelf(id: string, slot: MarketVisitSlot, anchorId: string): boolean {
    if (slot.shelfClaim === anchorId) return true;
    const point = anchorPoint(MARKET_MAP, anchorId);
    if (!point || this.marketPointOccupied(point, 36, id) ||
        [...this.marketVisitors.values()].some((other) => other !== slot && other.shelfClaim === anchorId)) return false;
    if (this.marketOccupancy && !this.marketOccupancy.reserve(marketQueueSlot(anchorId), id, slot.token, 1).ok) return false;
    this.releaseMarketShelf(slot);
    slot.shelfClaim = anchorId;
    return true;
  }

  private releaseMarketShelf(slot: MarketVisitSlot): void {
    if (slot.shelfClaim) this.marketOccupancy?.release(marketQueueSlot(slot.shelfClaim), slot.token);
    slot.shelfClaim = null;
  }

  visitorTemplateOf(mapId: string): VisitorTemplate | undefined {
    return VISITOR_TEMPLATES[mapId];
  }

  private trimVisitors(dateKey: string): void {
    for (const id of [...this.npcs.keys()]) {
      if (!id.startsWith('visitor:')) continue;
      const parsed = parseVisitorId(id);
      if (!parsed || parsed.dateKey !== dateKey) {
        this.npcs.delete(id);
        this.actuals.delete(id);
        this.releaseTimelineActor(id);
      }
    }
    // 同一天里也不无限增长：最久没用的先清
    let visitors = 0;
    for (const id of this.npcs.keys()) if (id.startsWith('visitor:')) visitors++;
    if (visitors <= VISITOR_CACHE_MAX) return;
    for (const id of [...this.npcs.keys()]) {
      if (!id.startsWith('visitor:')) continue;
      this.npcs.delete(id);
      this.releaseTimelineActor(id);
      if (--visitors <= VISITOR_CACHE_MAX) break;
    }
  }

  /**
   * 当前来访路线上的实名顾客，或按到店间隔推算的匿名来客。
   * 营业窗口之外不再进新人；正在离场的最后几分钟里仍会返回，由投影层按 placement 决定去留。
   */
  visitorsNow(mapId: string, nowMs: number = worldClock.now()): string[] {
    if (mapId === MARKET_MAP) {
      return this.marketVisit?.dayKey === localDaySeconds(nowMs).dayKey ? [...this.marketVisitors.keys()] : [];
    }
    const template = VISITOR_TEMPLATES[mapId];
    if (!template) return [];
    const local = localDaySeconds(nowMs);
    const minute = local.seconds / 60;
    const out: string[] = [];
    for (const [from, to] of template.windows) {
      // 只看最近 visitMinutes 分钟内进店的人：更早的已经离店
      const first = Math.ceil((minute - template.visitMinutes - from) / template.interval);
      for (let k = Math.max(0, first); ; k++) {
        const start = from + k * template.interval;
        if (start >= to || start > minute) break;
        if (start < from) continue;
        out.push(visitorId(mapId, local.dayKey, start));
        if (out.length >= template.maxConcurrent + 1) break;
      }
    }
    if (out.length && local.dayKey !== this.visitorDate) {
      this.visitorDate = local.dayKey;
      this.trimVisitors(local.dayKey);
    }
    return out;
  }
}

// ───────────────────── 场景挂载 / 卸载的那一个登记入口 ─────────────────────

/**
 * 场景挂载时调这一个入口（卸载时调 unregisterVenueNpcCollision），在 npcRuntime 的居民碰撞登记之上多记一份注册表：
 * - 转发给 npcRuntime.registerNpcCollision（身体固定是共用的人形身位 NPC_FOOTPRINT）：走实际位置的人（npcActual）按它扫掠实体、
 *   时间线的路线按它绕行——与各场景原来直接调 registerNpcCollision 完全一样，返回的也是同一个上下文；
 * - 记下注册表：这张地图上按时间线走的人（没被叫住 / 借调的）由 WorldNpcService 每帧同步进它的动态层（npc:<id>），
 *   玩家 / 宠物 / 走实际位置的人把他们当硬碰撞体。只经 registerNpcCollision 登记的地图没有这一层（57 号之前的行为）。
 * navGrid 是场景自己的导航格（推进时按它夹坐标；省略 = npcRuntime.graphOf 按地图建的那张）。
 */
export function registerVenueNpcCollision(mapId: string, registry: EntityGeometryRegistry, navGrid?: NavGrid): MotionCollisionContext {
  venueNpcRegistries.set(mapId, registry);
  return registerNpcCollision(mapId, registry, navGrid);
}

/**
 * 场景卸载：先摘掉这张地图上时间线上的人（本层登记的全部 npc:* 条目），再忘掉注册表、清掉 npcRuntime 的居民碰撞登记，
 * 最后把走实际位置的人（npcActual 接入的）留在这张地图动态层里的身体也摘掉——地图都要卸了，不留谁也看不见的碰撞体；
 * 它们下一次推进时地图已经没有登记（npcCollisionOf 为空），不会再登记回来。
 * 别的 WorldNpcService 实例（单测）在下一次 tick 发现登记没了也会自己摘。
 */
export function unregisterVenueNpcCollision(mapId: string): void {
  const registry = venueNpcRegistries.get(mapId);
  worldNpcs.releaseTimelineActors(mapId);
  venueNpcRegistries.delete(mapId);
  clearNpcCollision(mapId);
  if (registry) {
    for (const actor of registry.listActors(mapId)) {
      if (actor.id.startsWith('npc:')) registry.removeActor(actor.id);
    }
  }
}

/** 这张地图经 registerVenueNpcCollision 登记过的注册表（没登记 = undefined；测试 / 诊断读） */
export function venueNpcRegistryOf(mapId: string): EntityGeometryRegistry | undefined {
  return venueNpcRegistries.get(mapId);
}

export const worldNpcs = new WorldNpcService(RESIDENT_SCHEDULES, () => worldClock.realNow());
worldClock.onClockChange((nowMs, previousMs) => worldNpcs.retargetClock(nowMs, previousMs));

// 43 号 §7：路线图的地标表放到空闲时段分片建——每片最多 6 ms，没建完之前也能规划（只是那几条路线展开的节点多一些）。
// 调度器登记在界面层；核心模块（npcRuntime.ts）不知道 window。
if (typeof window !== 'undefined') {
  setLandmarkScheduler((graph) => {
    const later = (fn: () => void): void => {
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(() => fn(), { timeout: 200 });
      else window.setTimeout(fn, 16);
    };
    const step = (): void => {
      if (graph.prepare(6)) return;
      later(step);
    };
    later(step);
  });
}

// 43 号 §7 的全局诊断指标：只有取快照（window.__xiaowangRenderDebug.snapshot()）时才现算，平时零开销
registerMetricsProvider(() => {
  const stats = worldNpcs.stats();
  const route = routePlanStats();
  const currentMap = worldNpcs.viewedMapId();
  return {
    'npc.total': worldNpcs.residentIds.length,
    'npc.compiled': stats.compiled,
    'npc.queued': stats.queued,
    'npc.actuals': stats.actuals,
    'npc.visitorsCached': stats.visitorsCached,
    'npc.leases': stats.leases,
    'npc.stuck': stats.stuck.length,
    'npc.compileMs': stats.compileMs,
    'npc.onCurrentMap': currentMap ? worldNpcs.scheduledOnMapCount(currentMap) : 0,
    'npc.onTown': worldNpcs.scheduledOnMapCount('town'),
    'route.plans': route.plans,
    'route.hits': route.hits,
    'route.cacheSize': route.cacheSize,
    'route.cacheLimit': route.cacheLimit,
    'route.graphs': route.graphs,
    'route.graphBuildMs': route.graphBuildMs,
    'route.landmarksReady': route.landmarksReady ? 1 : 0,
    'route.coldP50Ms': route.coldMs.p50,
    'route.coldP95Ms': route.coldMs.p95,
    'route.coldMaxMs': route.coldMs.max,
    'route.hotP95Ms': route.hotMs.p95,
  };
});
