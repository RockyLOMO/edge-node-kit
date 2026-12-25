/**
 * 59 号方案（V1）：服务端纯生命周期路由与状态投影辅助。
 *
 * - 无损投影现有四张旧表（shop_operations / market_work_tasks / bus_work_tasks / service_work_tasks）和乘车表（bus_rides）的
 *   原始状态到 59 公共权威生命周期：状态表只在 shared/service/service-contracts.ts 写一份，这里再导出，不修改任何数据库表枚举；
 * - 营业时间、班次截止、小镇时区投影一律读 shared/clock/worldSchedule.ts（单一来源），这里不再手抄营业表或时区偏移；
 * - 提供基于服务端墙钟的过期判定与「单店」准入判定；不新增任何跨店的全局任务上限（59 号 §5.1：单任务槽是各场景已有的约束，
 *   服务端现有的唯一索引与互斥规则照旧，由各域作为单店规则传进来）；
 * - 进店恢复用的只读投影（补充 1 的水合来源）：`projectActiveTasksFor` 把六张表（shop_operations / market_work_tasks /
 *   service_work_tasks / bus_work_tasks / bus_rides / fashion_jobs）里同一角色的未结记录一次投影成 `activeTasks`，
 *   各表的读取器由各自的域提供（美容院 beauty.ts、公交 bus.ts、时尚馆 boutique/activeTasks.ts、超市 / 银行 economy.ts），
 *   这里不查业务语义。
 *
 * 判定与投影都是纯函数；读取器只做「按角色读出未结记录」这一件事，不写库。
 */
import {
  BUS_DRIVER_SHIFT_CUTOFF,
  isHoursOpenAt,
  isShopId,
  withinShopCloseGrace,
  venueMinuteOfDay,
  VENUE_HOURS,
  type ShopVisitTimes,
  type ShopHoursTable,
} from '../../../shared/clock/worldSchedule.ts';
import {
  projectOpenTaskStage,
  TASK_SOURCES,
  type ActiveTaskProjection,
  type AuthoritativeTaskSource,
  type MarketWorkTargetRef,
  type OpenAuthoritativeTaskStage,
  type RoleId,
  type VenueId,
} from '../../../shared/service/service-contracts.ts';
import type { Db } from '../db.ts';

// 公共生命周期与旧表状态表只有一份定义（shared/service/service-contracts.ts）；这里再导出，服务端调用方不必再各自 import shared。
export { projectAuthoritativeTaskStage, isOpenTaskStage, projectOpenTaskStage } from '../../../shared/service/service-contracts.ts';
export type {
  ActiveTaskProjection,
  AuthoritativeTaskSource,
  AuthoritativeTaskStage,
  OpenAuthoritativeTaskStage,
  RoleId,
  VenueId,
} from '../../../shared/service/service-contracts.ts';

/**
 * 基于服务端权威墙钟判定工单是否已过期（时刻已到 = 过期：serverNowMs >= expiresAt）。
 * 兼容 epoch 毫秒数（bus_rides / bus_work_tasks）与 ISO 字符串（market_work_tasks / service_work_tasks）；没有截止时刻、
 * 或截止时刻写坏了，都按「未过期」处理，与各处理器原来的写法一致。
 */
export function isTaskExpiredByWallClock(
  expiresAtMs: number | string | null | undefined,
  serverNowMs: number,
): boolean {
  if (expiresAtMs === null || expiresAtMs === undefined || !Number.isFinite(serverNowMs)) {
    return false;
  }
  const parsed = typeof expiresAtMs === 'number' ? expiresAtMs : Date.parse(expiresAtMs);
  if (!Number.isFinite(parsed)) {
    return false;
  }
  return serverNowMs >= parsed;
}

function toEpochMs(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** 一条权威记录投影成未结工单所需要的字段（都是各旧表 / 旧 DTO 里已经有的） */
export interface ActiveTaskInput {
  readonly taskId: string;
  readonly venueId: VenueId;
  /** 这笔业务是什么：银行业务、岗位、乘车的线路…… */
  readonly serviceId: string;
  /** 表里的原始状态，原样传入 */
  readonly rawStatus: string;
  readonly roleId?: RoleId;
  readonly customerId?: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs?: number | string | null;
  readonly completedStepIds?: readonly string[];
  readonly stationId?: string;
  readonly serverRevision?: number;
  /** 超市打工工单的工作目标与难度档（market_work_tasks.targets_json / difficulty_tier）；其它表没有 */
  readonly targets?: readonly MarketWorkTargetRef[];
  readonly difficultyTier?: 1 | 2 | 3;
}

/**
 * 把一条旧表记录投影成进店恢复用的只读工单（59 号补充 1 的水合来源）：
 * 状态已结（settled / cancelled / expired）→ null；状态还没结但服务端时钟已过截止时刻 → 也算过期，返回 null。
 * 状态不属于这张表是调用方的错误，直接抛错。
 */
export function projectActiveTask(
  source: AuthoritativeTaskSource,
  input: ActiveTaskInput,
  serverNowMs: number,
): ActiveTaskProjection | null {
  const stage: OpenAuthoritativeTaskStage | null = projectOpenTaskStage(source, input.rawStatus);
  if (!stage) return null;
  if (isTaskExpiredByWallClock(input.expiresAtMs, serverNowMs)) return null;
  const expiresAtMs = toEpochMs(input.expiresAtMs);
  return {
    taskId: input.taskId,
    venueId: input.venueId,
    serviceId: input.serviceId,
    stage,
    source,
    rawStatus: input.rawStatus,
    ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
    ...(input.customerId !== undefined ? { customerId: input.customerId } : {}),
    issuedAtMs: input.issuedAtMs,
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    ...(input.completedStepIds !== undefined ? { completedStepIds: [...input.completedStepIds] } : {}),
    ...(input.stationId !== undefined ? { stationId: input.stationId } : {}),
    ...(input.serverRevision !== undefined ? { serverRevision: input.serverRevision } : {}),
    ...(input.targets !== undefined ? { targets: input.targets.map((t) => ({ sku: t.sku, qty: t.qty })) } : {}),
    ...(input.difficultyTier !== undefined ? { difficultyTier: input.difficultyTier } : {}),
  };
}

// ───────────────────── 进店恢复：六张表的未结记录一次投影（补充 1 的传输） ─────────────────────

/**
 * 一张权威表的读取器：按角色读出这张表里此刻未结的记录，原样装进 ActiveTaskInput（不判过期、不改状态——投影会判）。
 * 返回空数组 = 这张表里没有。只读，不写库。
 */
export type ActiveTaskSourceReader = (
  db: Db,
  userId: string,
  characterId: string,
  nowMs: number,
) => readonly ActiveTaskInput[];

/** 哪几张表由谁读；没传的表 = 那个来源没有记录（比如只读美容院与公交时，超市 / 银行 / 时尚馆那几张表就不在结果里） */
export type ActiveTaskSources = Readonly<Partial<Record<AuthoritativeTaskSource, ActiveTaskSourceReader>>>;

/**
 * 把一位角色在六张权威表里的未结记录一次投影成 `activeTasks`（ShopVisitDto / EconomyProjectionDto 的字段）：
 * 按 TASK_SOURCES 的固定顺序（shop_operations → market_work_tasks → service_work_tasks → bus_work_tasks → bus_rides → fashion_jobs），
 * 同一张表内按读取器给出的顺序；已结、已取消、已过期（按服务端时钟）的记录都不出现。
 * 没传读取器的表 = 那个来源没有记录（部分来源投影可直接省略该键）。
 * economy.ts 的两处调用（recordShopVisit 的返回、buildProjection）只需把六组读取器交给它：
 *   projectActiveTasksFor({ ...SUPERMARKET_BANK_ACTIVE_TASK_SOURCES, ...BEAUTY_ACTIVE_TASK_SOURCES, ...BUS_ACTIVE_TASK_SOURCES, ...BOUTIQUE_ACTIVE_TASK_SOURCES }, db, userId, characterId, nowMs)
 */
export function projectActiveTasksFor(
  sources: ActiveTaskSources,
  db: Db,
  userId: string,
  characterId: string,
  nowMs: number,
): ActiveTaskProjection[] {
  const out: ActiveTaskProjection[] = [];
  for (const source of TASK_SOURCES) {
    const read = sources[source];
    if (!read) continue;
    for (const input of read(db, userId, characterId, nowMs)) {
      const projected = projectActiveTask(source, input, nowMs);
      if (projected) out.push(projected);
    }
  }
  return out;
}

// ── 超市 / 银行的两张表：行 → ActiveTaskInput（纯映射，economy.ts 查出旧行后直接用） ──

/** shop_operations 的一行（economy.ts 的 OperationRow 同一组列） */
export interface ShopOperationRowLike {
  readonly operation_id: string;
  readonly shop_id: string;
  readonly kind: string;
  readonly business: string;
  readonly status: string;
  readonly started_at: number;
  readonly server_revision: number;
}

/**
 * shop_operations 的一行 → 工单投影输入：业务编号即工单号，业务细分即业务 ID（work_order = 岗位，bank_business = 取号业务）。
 * 这张表没有截止时刻（已开始的事办完或取消为止，43 号 §11.5）；工位由客户端按场所目录解析，不带。
 */
export function shopOperationTaskInput(row: ShopOperationRowLike): ActiveTaskInput {
  return {
    taskId: row.operation_id,
    venueId: row.shop_id as VenueId,
    serviceId: row.business,
    rawStatus: row.status,
    ...(row.kind === 'work_order' ? { roleId: row.business as RoleId } : {}),
    issuedAtMs: row.started_at,
    serverRevision: row.server_revision,
  };
}

/** market_work_tasks 的一行（economy.ts 签发 / 交回时读写的那几列） */
export interface MarketWorkRowLike {
  readonly task_id: string;
  readonly job_kind: string;
  readonly status: string;
  readonly created_at: string;
  readonly expires_at: string;
  /** 签发时归一过的目标清单（economy.ts 写的 JSON 数组 [{ sku, qty }]） */
  readonly targets_json: string;
  readonly difficulty_tier: number;
}

/**
 * market_work_tasks.targets_json → 投影里的工作目标。economy.ts 签发时写的一定是 [{ sku, qty }]（sku 已归一、数量 1..12 的整数）；
 * 万一写坏了（不是数组、条目缺字段），当这张工单没有内容：不带 targets，客户端只能按「进行中但没有内容」恢复（给放弃），不抛错。
 */
export function marketWorkTargetsOf(targetsJson: string | null | undefined): MarketWorkTargetRef[] | undefined {
  if (typeof targetsJson !== 'string' || targetsJson.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(targetsJson);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
  const out: MarketWorkTargetRef[] = [];
  for (const entry of parsed as unknown[]) {
    const sku = (entry as { sku?: unknown } | null)?.sku;
    const qty = (entry as { qty?: unknown } | null)?.qty;
    if (typeof sku !== 'string' || !sku || typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1) return undefined;
    out.push({ sku, qty });
  }
  return out;
}

/** market_work_tasks.difficulty_tier → 投影里的难度档（1 / 2 / 3；别的值当没带） */
export function marketWorkTierOf(tier: unknown): 1 | 2 | 3 | undefined {
  return tier === 1 || tier === 2 || tier === 3 ? tier : undefined;
}

/**
 * market_work_tasks 的一行 → 工单投影输入：岗位即业务 ID；表里状态一直是 active，过没过期只能看服务端时钟（投影会判）。
 * 带上工作目标与难度档（补充 1：客户端刷新页面后据此重建货单 / 补货清单），都是签发时写进表里的原值。
 */
export function marketWorkTaskInput(row: MarketWorkRowLike): ActiveTaskInput {
  const targets = marketWorkTargetsOf(row.targets_json);
  const difficultyTier = marketWorkTierOf(row.difficulty_tier);
  return {
    taskId: row.task_id,
    venueId: 'supermarket',
    serviceId: row.job_kind,
    rawStatus: row.status,
    roleId: row.job_kind as RoleId,
    issuedAtMs: Date.parse(row.created_at),
    expiresAtMs: row.expires_at,
    ...(targets !== undefined ? { targets } : {}),
    ...(difficultyTier !== undefined ? { difficultyTier } : {}),
  };
}

/**
 * 超市 / 银行两张表的读取器（只读 SQL）：shop_operations 里 status = 'started' 的业务、market_work_tasks 里 status = 'active' 的工单。
 * 由 economy.ts 交给 projectActiveTasksFor（economy.ts 归 55 号，这里是给它直接用的实现）。
 */
export const SUPERMARKET_BANK_ACTIVE_TASK_SOURCES: ActiveTaskSources = {
  shop_operations: (db, userId, characterId) =>
    (
      db.raw
        .prepare(
          `SELECT operation_id, shop_id, kind, business, status, started_at, server_revision
           FROM shop_operations WHERE user_id = ? AND character_id = ? AND status = 'started' ORDER BY started_at`,
        )
        .all(userId, characterId) as unknown as ShopOperationRowLike[]
    ).map(shopOperationTaskInput),
  market_work_tasks: (db, userId, characterId) =>
    (
      db.raw
        .prepare(
          `SELECT task_id, job_kind, status, created_at, expires_at, targets_json, difficulty_tier
           FROM market_work_tasks WHERE user_id = ? AND character_id = ? AND status = 'active' ORDER BY created_at`,
        )
        .all(userId, characterId) as unknown as MarketWorkRowLike[]
    ).map(marketWorkTaskInput),
};

// ───────────────────── 单店准入 ─────────────────────

/** 这位角色在这家店的来访时刻（shop_visits 的 entered_at / last_active_at）；没有登记过返回 null */
export function shopVisitTimesOf(db: Db, userId: string, characterId: string, venueId: VenueId): ShopVisitTimes | null {
  const row = db.raw
    .prepare('SELECT entered_at, last_active_at FROM shop_visits WHERE user_id = ? AND character_id = ? AND map_id = ?')
    .get(userId, characterId, venueId) as { entered_at: number; last_active_at: number } | undefined;
  return row ? { enteredAtMs: row.entered_at, lastActiveAtMs: row.last_active_at } : null;
}

export const VENUE_TASK_REJECT_REASONS = [
  'unknown_venue',
  'invalid_clock',
  'venue_closed',
  'shift_cutoff',
] as const;
export type VenueTaskRejectReason = (typeof VENUE_TASK_REJECT_REASONS)[number];

export interface CanAcceptNewVenueTaskResult {
  readonly allowed: boolean;
  /** 不允许时的原因：公共层给出的四种之一，或单店规则自己给出的原因 */
  readonly reason?: string;
}

export interface VenueTaskAdmissionContext {
  readonly venueId: VenueId;
  readonly serverNowMs: number;
  readonly roleId?: string;
  /** 这个角色此刻在这家店手上未结的工单数：只给单店规则用 */
  readonly activeTaskCount: number;
}

export interface VenueTaskAdmissionOptions {
  /** 以什么岗位接单；省略表示不看岗位（只看营业时间） */
  readonly roleId?: string;
  /** 这个角色此刻在这家店手上未结的工单数（只传给单店规则） */
  readonly activeTaskCount?: number;
  /**
   * 这位角色在这家店的来访时刻（shop_visits）。传了就认打烊宽限：打烊后仍有有效来访、且距打烊不超过
   * SHOP_CLOSE_GRACE_MINUTES 的新任务放行——与 economy.ts assertShopVisit 对「新开业务」的同一条规则；
   * 不传 = 只看营业表，打烊即拒。
   */
  readonly visit?: ShopVisitTimes | null;
  readonly worldNowMs?: number;
  readonly shopHours?: ShopHoursTable;
  readonly withinCloseGrace?: boolean;
  readonly driverCutoff?: number;
  /**
   * 单店准入规则：各域自己的约束——同店同时只允许一张、售票每班最多 3 单、司机与售票员互斥……
   * 返回 null = 不额外限制。公共层不替任何店铺做跨店的全局任务上限（59 号 §5.1）。
   */
  readonly venueRule?: (ctx: VenueTaskAdmissionContext) => CanAcceptNewVenueTaskResult | null;
}

/** 哪家店的哪个岗位有班次截止：公交公司只有司机有（21:45），售票只受打烊限制 */
const SHIFT_CUTOFF_ROLE: Readonly<Partial<Record<VenueId, string>>> = { bus_company: 'driver' };

/**
 * 判定指定场所此刻是否允许签发新工单（只看服务端时钟，不查库）：
 * - 不认识的场所、时钟不是有限数：不允许；
 * - 营业时间 [open, close) 之外：venue_closed——除非传了来访时刻且仍在打烊宽限内（请求在打烊前已发出、路上耽误了几秒）；
 * - 有班次截止的岗位（公交司机）到了截止时刻（>= BUS_DRIVER_SHIFT_CUTOFF，21:45）：shift_cutoff；
 * - 最后交给单店规则（如果有）裁决；没有单店规则 = 允许。
 * 这里不代替 economy.ts 的来访 / 宽限判定（那是 canStartCommand 的事），也不做任何跨店的任务数限制。
 */
export function canAcceptNewVenueTask(
  venueId: string,
  serverNowMs: number,
  options: VenueTaskAdmissionOptions = {},
): CanAcceptNewVenueTaskResult {
  if (!isShopId(venueId)) return { allowed: false, reason: 'unknown_venue' };
  if (!Number.isFinite(serverNowMs)) return { allowed: false, reason: 'invalid_clock' };
  const worldNowMs = options.worldNowMs ?? serverNowMs;
  if (!Number.isFinite(worldNowMs)) return { allowed: false, reason: 'invalid_clock' };
  const minute = venueMinuteOfDay(worldNowMs);
  const hours = options.shopHours ?? VENUE_HOURS;
  if (!isHoursOpenAt(hours[venueId], minute)) {
    const withinGrace = options.withinCloseGrace ?? withinShopCloseGrace(venueId, options.visit, serverNowMs, worldNowMs, hours);
    if (!withinGrace) return { allowed: false, reason: 'venue_closed' };
  }
  const roleId = options.roleId;
  if (roleId !== undefined && roleId === SHIFT_CUTOFF_ROLE[venueId] && minute >= (options.driverCutoff ?? BUS_DRIVER_SHIFT_CUTOFF)) {
    return { allowed: false, reason: 'shift_cutoff' };
  }
  const ctx: VenueTaskAdmissionContext = {
    venueId,
    serverNowMs,
    ...(roleId !== undefined ? { roleId } : {}),
    activeTaskCount: options.activeTaskCount ?? 0,
  };
  return options.venueRule?.(ctx) ?? { allowed: true };
}
