/**
 * 52 号 §7：美容院顾客权威消费与三岗位服务型工单服务端事务处理器（复用 EconomyService 事务、幂等、钱包与角色占锁）。
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '../db.ts';
import { AppError, validationFailed as badRequest } from '../errors.ts';
import {
  beautyCustomerPaymentDenomCap,
  beautySalaryForTask,
  isBeautyRoleId,
  quoteBeautyServices,
  resolveBeautyService,
  type BeautyRoleId,
  type BeautyServiceEntry,
  type CurrentLookSnapshot,
} from '../../../shared/actor/appearance.ts';
import {
  cloneCashBag,
  creditWithCapacity,
  payCashFromWallet,
  sumCash,
  type CashBag,
  type WalletTierId,
} from '../../../shared/economy/economy.ts';
import { localDateTime, TOWN_TIME_ZONE } from '../../../shared/clock/worldSchedule.ts';
import type {
  BeautyCommandPayload,
  CashBagDto,
  ServiceWorkStatusDto,
  ServiceWorkStepDto,
  ServiceWorkTaskDto,
} from '../../../shared/protocol.ts';
import {
  isTaskExpiredByWallClock,
  projectActiveTask,
  type ActiveTaskInput,
  type ActiveTaskProjection,
  type ActiveTaskSources,
} from '../service/serviceLifecycle.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
/** 合法可作为美容院顾客的实名人类居民白名单（Anna 是店长，不作同店顾客） */
const VALID_BEAUTY_NPC_IDS = new Set([
  'claire', 'lily', 'leo', 'ethan', 'grace', 'david', 'owen', 'sam', 'mia', 'noah',
  'lin', 'brown', 'lucas', 'chloe', 'timmy', 'nora',
]);

const TASK_DEFAULT_TTL_MS = 20 * 60_000;
const TASK_MAX_TTL_MS = 60 * 60_000;

interface ServiceWorkRow {
  task_id: string;
  user_id: string;
  character_id: string;
  shop: string;
  role: string;
  npc_id: string;
  level: number;
  status: string;
  payload_json: string;
  steps_json: string;
  created_at: string;
  expires_at: string;
  completed_at: string | null;
  command_id: string | null;
}

interface StoredTaskPayload {
  total: number;
  customerPaidTotal: number;
  customerPaidBag: Partial<CashBagDto>;
  expectedChange: number;
  salary: number;
}

export interface BeautySaveRoot {
  profile: {
    appearance: { skin: string; eyes: string; bodyType?: string };
    outfit: Record<string, string>;
  };
  inventory: {
    ownedItems?: string[];
    cashWallet?: CashBag;
    walletTier?: WalletTierId;
    walletReceipts?: string[];
  };
  npcs: {
    outfits?: Record<string, Record<string, string>>;
    beautyOverrides?: Record<
      string,
      {
        hairStyle?: string;
        hairColor?: string;
        eyes?: string;
        crown?: string;
        lips?: string;
        blush?: string;
        eyeshadow?: string;
        updatedAt: number;
        makeupExpiresAt?: number;
        sourceTaskId?: string;
      }
    >;
  };
  progress?: {
    mastery?: Record<string, { level?: number }>;
  };
}

export interface BeautyCommandContext {
  readonly db: Db;
  readonly userId: string;
  readonly characterId: string;
  readonly commandId: string;
  readonly nowMs: number;
  readonly nowIso: string;
  readonly cashWallet: CashBag;
  readonly walletTier: WalletTierId;
  readonly walletReceipts: readonly string[];
  readonly saveProfile: BeautySaveRoot;
  readonly setCashWallet: (next: CashBag) => void;
}

/** 计算当前 Asia/Shanghai 日界 24:00 的 UTC 毫秒时间戳（临时妆容午夜到期） */
export function endOfTownDayMs(nowMs: number): number {
  const dt = localDateTime(nowMs, TOWN_TIME_ZONE);
  const remainingSec = (24 * 60 - dt.minuteOfDay) * 60 - dt.second;
  return nowMs + Math.max(60, remainingSec) * 1000;
}

/** 按订单总价与数学等级生成符合生活常识的顾客付款现金袋（补充 #5） */
function buildCustomerCashBag(total: number, mathLevel: 1 | 2 | 3): { totalPaid: number; bag: Partial<CashBagDto> } {
  const cap = beautyCustomerPaymentDenomCap(total, mathLevel);
  if (total <= 0) return { totalPaid: 0, bag: {} };
  if (total <= 5) return { totalPaid: cap >= 20 && mathLevel >= 2 ? 10 : 10, bag: { bill_10: 1 } };
  if (total <= 10) {
    if (cap >= 20 && mathLevel >= 2) return { totalPaid: 20, bag: { bill_20: 1 } };
    return { totalPaid: 10, bag: { bill_10: 1 } };
  }
  if (total <= 20) {
    if (cap >= 50 && mathLevel >= 3) return { totalPaid: 50, bag: { bill_50: 1 } };
    return { totalPaid: 20, bag: { bill_20: 1 } };
  }
  if (total <= 50) return { totalPaid: 50, bag: { bill_50: 1 } };
  const fifties = Math.ceil(total / 50);
  return { totalPaid: fifties * 50, bag: { bill_50: fifties } };
}

function rowToDto(row: ServiceWorkRow): ServiceWorkTaskDto {
  const payload = JSON.parse(row.payload_json) as StoredTaskPayload;
  const steps = JSON.parse(row.steps_json) as ServiceWorkStepDto[];
  return {
    taskId: row.task_id,
    shop: 'hair_salon',
    role: row.role as BeautyRoleId,
    npcId: row.npc_id,
    level: (row.level === 3 ? 3 : row.level === 2 ? 2 : 1) as 1 | 2 | 3,
    status: row.status as ServiceWorkStatusDto,
    steps,
    total: payload.total,
    customerPaidTotal: payload.customerPaidTotal,
    customerPaidBag: payload.customerPaidBag,
    expectedChange: payload.expectedChange,
    salary: payload.salary,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    completedAt: row.completed_at,
  };
}

/** 清理已超时的活动工单（置为 expired，不发工资、不持久化外观） */
export function expireStaleServiceTasks(db: Db, userId: string, characterId: string, nowIso: string): void {
  db.raw
    .prepare(
      `UPDATE service_work_tasks
       SET status = 'expired'
       WHERE user_id = ? AND character_id = ? AND status IN ('issued', 'servicing', 'ready_checkout') AND expires_at <= ?`,
    )
    .run(userId, characterId, nowIso);
}

/** 读取当前进行中的美容院服务工单（没有返回 null） */
export function activeServiceWorkTask(db: Db, userId: string, characterId: string, shop = 'hair_salon', nowIso = new Date().toISOString()): ServiceWorkTaskDto | null {
  expireStaleServiceTasks(db, userId, characterId, nowIso);
  const row = db.raw
    .prepare(
      `SELECT * FROM service_work_tasks
       WHERE user_id = ? AND character_id = ? AND shop = ? AND status IN ('issued', 'servicing', 'ready_checkout')
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(userId, characterId, shop) as ServiceWorkRow | undefined;
  return row ? rowToDto(row) : null;
}

/**
 * 59 号：进店 / 重连时恢复未结的美容院工单——把当前进行中的工单投影成 59 公共权威生命周期
 * （issued / servicing→active / ready_checkout→ready）。没有、或服务端时钟已过截止时刻，返回 null。
 * 只读投影，不改表、不改 DTO；工位由客户端按场所目录解析。
 */
export function activeServiceWorkProjection(
  db: Db,
  userId: string,
  characterId: string,
  nowMs: number,
  shop = 'hair_salon',
): ActiveTaskProjection | null {
  const input = serviceWorkTaskInput(db, userId, characterId, nowMs, shop);
  return input ? projectActiveTask('service_work_tasks', input, nowMs) : null;
}

/**
 * service_work_tasks 的未结记录读取器（59 号补充 1 的传输）：当前进行中的工单原样装进投影输入，交给
 * serviceLifecycle.projectActiveTasksFor；没有返回空数组。已完成的步骤按服务 ID 列出，供场景恢复到对应的工位。
 */
export function serviceWorkTaskInput(
  db: Db,
  userId: string,
  characterId: string,
  nowMs: number,
  shop = 'hair_salon',
): ActiveTaskInput | null {
  const task = activeServiceWorkTask(db, userId, characterId, shop, new Date(nowMs).toISOString());
  if (!task) return null;
  return {
    taskId: task.taskId,
    // 表里记的是场景 id hair_salon（issue_service_work 校验的就是它）；DTO 的 shop 字段是旧写法 'hair-salon'
    venueId: 'hair_salon',
    serviceId: task.role,
    rawStatus: task.status,
    roleId: task.role,
    customerId: task.npcId,
    issuedAtMs: Date.parse(task.createdAt),
    expiresAtMs: task.expiresAt,
    completedStepIds: task.steps.filter((step) => step.done).map((step) => step.serviceId),
  };
}

/** 美容院这一张表在 activeTasks 传输里的读取器（economy.ts 把它和公交、超市 / 银行的读取器一起交给 projectActiveTasksFor） */
export const BEAUTY_ACTIVE_TASK_SOURCES: ActiveTaskSources = {
  service_work_tasks: (db, userId, characterId, nowMs) => {
    const input = serviceWorkTaskInput(db, userId, characterId, nowMs);
    return input ? [input] : [];
  },
};

/** 检查打烊后是否有对应进行中的服务工单 */
export function serviceWorkInProgress(db: Db, userId: string, characterId: string, cmd: { taskId?: string }, nowMs: number): boolean {
  expireStaleServiceTasks(db, userId, characterId, new Date(nowMs).toISOString());
  if (!cmd.taskId || !ID_RE.test(cmd.taskId)) return false;
  const row = db.raw
    .prepare(
      `SELECT 1 FROM service_work_tasks
       WHERE task_id = ? AND user_id = ? AND character_id = ? AND status IN ('issued', 'servicing', 'ready_checkout')`,
    )
    .get(cmd.taskId, userId, characterId);
  return Boolean(row);
}

function roleAllowsService(role: BeautyRoleId, svc: BeautyServiceEntry): boolean {
  if (role === 'wash_assistant') return svc.zone === 'wash';
  if (role === 'hair_stylist') return svc.zone === 'style' || svc.zone === 'color' || svc.id === 'wash_bubble' || svc.actionKind === 'clip';
  if (role === 'makeup_artist') return svc.zone === 'makeup' && !svc.isRemover;
  return false;
}

function cleanBag(input: Partial<CashBagDto> | undefined): CashBag {
  const b = cloneCashBag(input);
  for (const v of Object.values(b)) {
    if (!Number.isInteger(v) || v < 0 || v > 500) throw badRequest('现金面额数量不合法');
  }
  return b;
}

export function isBeautyCommand(cmd: { kind: string }): cmd is BeautyCommandPayload {
  return (
    cmd.kind === 'beauty_service_purchase' ||
    cmd.kind === 'issue_service_work' ||
    cmd.kind === 'advance_service_work' ||
    cmd.kind === 'complete_service_work' ||
    cmd.kind === 'cancel_service_work'
  );
}

export function executeBeautyCommand(ctx: BeautyCommandContext, cmd: BeautyCommandPayload): Record<string, unknown> {
  const { db, userId, characterId, nowMs, nowIso, saveProfile } = ctx;
  expireStaleServiceTasks(db, userId, characterId, nowIso);

  switch (cmd.kind) {
    case 'beauty_service_purchase': {
      if (!cmd.orderId || !ID_RE.test(cmd.orderId)) throw badRequest('订单号不合法');
      if (!Array.isArray(cmd.serviceIds) || cmd.serviceIds.length === 0 || cmd.serviceIds.length > 10) {
        throw badRequest('服务清单不合法');
      }
      const mastery = saveProfile.progress?.mastery;
      const mathLvRaw = Math.max(
        Number(mastery?.math_checkout?.level ?? 1),
        Number(mastery?.math_shop?.level ?? 1),
      );
      const mathCheckoutLevel: 1 | 2 | 3 = mathLvRaw >= 3 ? 3 : mathLvRaw >= 2 ? 2 : 1;

      const curLook: CurrentLookSnapshot = {
        skin: saveProfile.profile.appearance.skin,
        eyes: saveProfile.profile.appearance.eyes,
        hairStyle: saveProfile.profile.outfit.hairStyle,
        hairColor: saveProfile.profile.outfit.hairColor,
        lips: saveProfile.profile.outfit.lips,
        blush: saveProfile.profile.outfit.blush,
        eyeshadow: saveProfile.profile.outfit.eyeshadow,
        crown: saveProfile.profile.outfit.crown,
      };
      const quote = quoteBeautyServices(cmd.serviceIds, curLook, { mathCheckoutLevel });
      if (!quote.ok) throw new AppError('COMMAND_REJECTED', 400, quote.error ?? '美容服务清单不合法');

      const paidBag = cleanBag(cmd.paid);
      const paidTotal = sumCash(paidBag);
      if (paidTotal < quote.total) throw new AppError('INSUFFICIENT_FUNDS', 400, '付款金额不够哦');

      let nextWallet = ctx.cashWallet;
      let change = paidTotal - quote.total;
      let changeBag: CashBag | null = null;
      if (paidTotal > 0 || quote.total > 0) {
        const payRes = payCashFromWallet(nextWallet, quote.total, paidBag, ctx.walletTier, ctx.walletReceipts.length);
        if (!payRes.ok) {
          const isCap = payRes.reason !== 'INSUFFICIENT_FUNDS' && payRes.reason !== 'INVALID_PAID';
          throw new AppError(
            isCap ? 'WALLET_CAPACITY_EXCEEDED' : 'INSUFFICIENT_FUNDS',
            400,
            payRes.guidanceZh ?? '随身钱包付款失败，请检查所选面额或容量哦',
            { reason: payRes.reason, guidanceEn: payRes.guidanceEn },
          );
        }
        nextWallet = payRes.nextWallet;
        change = payRes.changeAmount;
        changeBag = payRes.change;
      }

      // 原子写入最终权威外观（普通发饰不授予未拥有所有权）
      const ownedItems = new Set(saveProfile.inventory.ownedItems ?? []);
      const appliedPatch: Record<string, string> = {};
      for (const svc of quote.services) {
        if (!svc.targetKind || !svc.targetId) continue;
        if (svc.targetKind === 'eyes') {
          saveProfile.profile.appearance.eyes = svc.targetId;
          appliedPatch.eyes = svc.targetId;
        } else if (svc.targetKind === 'crown') {
          if (ownedItems.has(svc.targetId)) {
            saveProfile.profile.outfit.crown = svc.targetId;
            appliedPatch.crown = svc.targetId;
          }
        } else if (
          svc.targetKind === 'hairStyle' ||
          svc.targetKind === 'hairColor' ||
          svc.targetKind === 'lips' ||
          svc.targetKind === 'blush' ||
          svc.targetKind === 'eyeshadow'
        ) {
          saveProfile.profile.outfit[svc.targetKind] = svc.targetId;
          appliedPatch[svc.targetKind] = svc.targetId;
        }
      }

      ctx.setCashWallet(nextWallet);
      return {
        orderId: cmd.orderId,
        subtotal: quote.subtotal,
        bundleDiscount: quote.bundleDiscount,
        mathDiscount: quote.mathDiscount,
        total: quote.total,
        paid: paidTotal,
        change,
        changeBag,
        appliedPatch,
        orderedZones: quote.orderedZones,
        serviceIds: quote.services.map((s) => s.id),
      };
    }

    case 'issue_service_work': {
      if (cmd.shop !== 'hair_salon') throw badRequest('不支持的服务店铺');
      if (!isBeautyRoleId(cmd.role)) throw badRequest('未知美容院岗位');
      if (!VALID_BEAUTY_NPC_IDS.has(cmd.npcId)) throw badRequest('无效的实名顾客');
      const level: 1 | 2 | 3 = cmd.level === 3 ? 3 : cmd.level === 2 ? 2 : 1;
      if (!Array.isArray(cmd.serviceIds) || cmd.serviceIds.length === 0 || cmd.serviceIds.length > 3) {
        throw badRequest('工单服务项数量不合法');
      }

      // 同角色一店只允许一张活动工单（service_work_tasks_one_active 唯一索引）：已有活动单时幂等返回原单，
      // 重复点击 / 丢包重试都拿回同一张，不新开
      const existing = activeServiceWorkTask(db, userId, characterId, cmd.shop, nowIso);
      if (existing) {
        return { task: existing, reused: true };
      }

      // 新工单的营业准入由经济事务入口统一校验。

      const resolved: BeautyServiceEntry[] = [];
      const seenSlots = new Set<string>();
      for (const rawId of cmd.serviceIds) {
        const svc = resolveBeautyService(rawId);
        if (!svc || !roleAllowsService(cmd.role, svc)) {
          throw badRequest(`服务「${rawId}」不适用于当前岗位`);
        }
        if (svc.targetKind) {
          if (seenSlots.has(svc.targetKind)) throw badRequest('工单同一外观部位不能重复');
          seenSlots.add(svc.targetKind);
        }
        resolved.push(svc);
      }

      const quote = quoteBeautyServices(resolved.map((s) => s.id), null, { allowSameLook: true, mathCheckoutLevel: 1 });
      if (!quote.ok) throw badRequest(quote.error ?? '工单服务不合法');

      const mathLv: 1 | 2 | 3 = cmd.mathLevel === 3 ? 3 : cmd.mathLevel === 2 ? 2 : 1;
      const customerCash = buildCustomerCashBag(quote.total, mathLv);
      const taskId = `swt_${randomUUID().replaceAll('-', '').slice(0, 14)}`;
      const salary = beautySalaryForTask(level, taskId);
      const expiresAt = new Date(nowMs + TASK_DEFAULT_TTL_MS).toISOString();

      const steps: ServiceWorkStepDto[] = quote.services.map((s, idx) => ({
        index: idx,
        serviceId: s.id,
        zone: s.zone,
        actionKind: s.actionKind,
        price: s.price,
        done: false,
      }));
      const payload: StoredTaskPayload = {
        total: quote.total,
        customerPaidTotal: customerCash.totalPaid,
        customerPaidBag: customerCash.bag,
        expectedChange: customerCash.totalPaid - quote.total,
        salary,
      };

      db.raw
        .prepare(
          `INSERT INTO service_work_tasks
           (task_id, user_id, character_id, shop, role, npc_id, level, status, payload_json, steps_json, created_at, expires_at, completed_at, command_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'issued', ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          taskId,
          userId,
          characterId,
          cmd.shop,
          cmd.role,
          cmd.npcId,
          level,
          JSON.stringify(payload),
          JSON.stringify(steps),
          nowIso,
          expiresAt,
          ctx.commandId,
        );

      const created = activeServiceWorkTask(db, userId, characterId, cmd.shop, nowIso)!;
      return { task: created, reused: false };
    }

    case 'advance_service_work': {
      if (!cmd.taskId || !ID_RE.test(cmd.taskId)) throw badRequest('工单号不合法');
      const row = db.raw
        .prepare('SELECT * FROM service_work_tasks WHERE task_id = ? AND user_id = ? AND character_id = ?')
        .get(cmd.taskId, userId, characterId) as ServiceWorkRow | undefined;
      if (!row) throw new AppError('NOT_FOUND', 404, '找不到对应的美容院工单');
      if (row.status === 'expired' || isTaskExpiredByWallClock(row.expires_at, nowMs)) {
        throw new AppError('COMMAND_REJECTED', 409, '这份工单已经超时啦');
      }
      if (row.status !== 'issued' && row.status !== 'servicing') {
        throw new AppError('COMMAND_REJECTED', 409, '这份工单当前不能推进服务步骤');
      }
      const steps = JSON.parse(row.steps_json) as ServiceWorkStepDto[];
      const nextIdx = steps.findIndex((s) => !s.done);
      if (nextIdx < 0) throw new AppError('COMMAND_REJECTED', 409, '所有服务步骤都已经完成啦');
      const targetStep = steps[nextIdx];
      const canonicalReq = resolveBeautyService(cmd.serviceId)?.id ?? cmd.serviceId;
      if (cmd.stepIndex !== nextIdx || targetStep.serviceId !== canonicalReq) {
        throw new AppError('COMMAND_REJECTED', 400, '请按顾客要求的顺序完成当前步骤哦');
      }
      steps[nextIdx] = { ...targetStep, done: true, doneAt: nowMs };
      const allDone = steps.every((s) => s.done);
      const nextStatus: ServiceWorkStatusDto = allDone ? 'ready_checkout' : 'servicing';
      // 活动中自动续期，上限为创建时间 + 60 分钟
      const maxExpireMs = new Date(row.created_at).getTime() + TASK_MAX_TTL_MS;
      const nextExpire = new Date(Math.min(maxExpireMs, Math.max(new Date(row.expires_at).getTime(), nowMs + TASK_DEFAULT_TTL_MS))).toISOString();

      db.raw
        .prepare('UPDATE service_work_tasks SET status = ?, steps_json = ?, expires_at = ? WHERE task_id = ?')
        .run(nextStatus, JSON.stringify(steps), nextExpire, row.task_id);

      const updated = db.raw
        .prepare('SELECT * FROM service_work_tasks WHERE task_id = ?')
        .get(row.task_id) as unknown as ServiceWorkRow;
      return { task: rowToDto(updated) };
    }

    case 'complete_service_work': {
      if (!cmd.taskId || !ID_RE.test(cmd.taskId)) throw badRequest('工单号不合法');
      const row = db.raw
        .prepare('SELECT * FROM service_work_tasks WHERE task_id = ? AND user_id = ? AND character_id = ?')
        .get(cmd.taskId, userId, characterId) as ServiceWorkRow | undefined;
      if (!row) throw new AppError('NOT_FOUND', 404, '找不到对应的美容院工单');
      if (row.status === 'settled') throw new AppError('COMMAND_REJECTED', 409, '这份工单工资已经结清啦');
      if (row.status === 'cancelled') throw new AppError('COMMAND_REJECTED', 409, '这份工单已经取消了');
      if (row.status === 'expired' || isTaskExpiredByWallClock(row.expires_at, nowMs)) {
        throw new AppError('COMMAND_REJECTED', 409, '这份工单已经超时啦');
      }
      const steps = JSON.parse(row.steps_json) as ServiceWorkStepDto[];
      if (row.status !== 'ready_checkout' || !steps.every((s) => s.done)) {
        throw new AppError('COMMAND_REJECTED', 400, '请先完成全部美容服务，再请顾客去收银台结账！');
      }
      const payload = JSON.parse(row.payload_json) as StoredTaskPayload;
      if (!Number.isInteger(cmd.changeGiven) || cmd.changeGiven !== payload.expectedChange) {
        throw new AppError('COMMAND_REJECTED', 400, '找零金额不对哦，再算一算吧！');
      }

      const eventId = `service_work:${row.task_id}`;
      const dup = db.raw
        .prepare('SELECT 1 FROM economy_claimed_events WHERE user_id = ? AND character_id = ? AND event_id = ?')
        .get(userId, characterId, eventId);
      if (dup) throw new AppError('COMMAND_REJECTED', 409, '这份工单工资已经发过啦');

      // 顾客付款归店铺，员工只领取冻结等级工资
      const credit = creditWithCapacity(ctx.cashWallet, payload.salary, ctx.walletTier, ctx.walletReceipts.length);
      if (credit.creditedAmount === 0) {
        throw new AppError(
          'WALLET_CAPACITY_EXCEEDED',
          400,
          credit.guidance?.guidanceZh ?? '随身钱包装满啦，先整理钱包再来领工资吧！',
          { reason: credit.guidance?.reason ?? 'WALLET_FULL', guidanceEn: credit.guidance?.guidanceEn },
        );
      }

      // 持久化实名 NPC 的美容外观覆盖（发型/发色/瞳色/发饰持久，妆容当日 24:00 到期）
      const overrides = (saveProfile.npcs.beautyOverrides ??= {});
      const prev = overrides[row.npc_id] ?? { updatedAt: nowMs };
      const nextOverride = { ...prev, updatedAt: nowMs, sourceTaskId: row.task_id };
      let touchedMakeup = false;
      for (const st of steps) {
        const svc = resolveBeautyService(st.serviceId);
        if (!svc?.targetKind || !svc.targetId) continue;
        if (svc.targetKind === 'hairStyle') nextOverride.hairStyle = svc.targetId;
        else if (svc.targetKind === 'hairColor') nextOverride.hairColor = svc.targetId;
        else if (svc.targetKind === 'eyes') nextOverride.eyes = svc.targetId;
        else if (svc.targetKind === 'crown') nextOverride.crown = svc.targetId;
        else if (svc.targetKind === 'lips') {
          nextOverride.lips = svc.targetId;
          touchedMakeup = true;
        } else if (svc.targetKind === 'blush') {
          nextOverride.blush = svc.targetId;
          touchedMakeup = true;
        } else if (svc.targetKind === 'eyeshadow') {
          nextOverride.eyeshadow = svc.targetId;
          touchedMakeup = true;
        }
      }
      if (touchedMakeup) {
        nextOverride.makeupExpiresAt = endOfTownDayMs(nowMs);
      }
      overrides[row.npc_id] = nextOverride;

      ctx.setCashWallet(credit.nextWallet);
      db.raw
        .prepare("UPDATE service_work_tasks SET status = 'settled', completed_at = ?, command_id = ? WHERE task_id = ?")
        .run(nowIso, ctx.commandId, row.task_id);
      db.raw
        .prepare(
          `INSERT INTO economy_claimed_events (user_id, character_id, event_id, command_id, amount, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(userId, characterId, eventId, ctx.commandId, credit.creditedAmount, nowIso);

      return {
        taskId: row.task_id,
        npcId: row.npc_id,
        role: row.role,
        level: row.level,
        salary: payload.salary,
        creditedAmount: credit.creditedAmount,
        uncreditedAmount: credit.uncreditedAmount,
        creditedBag: credit.creditedBag,
        guidanceEn: credit.guidance?.guidanceEn,
        guidanceZh: credit.guidance?.guidanceZh,
        npcBeautyOverride: nextOverride,
      };
    }

    case 'cancel_service_work': {
      if (!cmd.taskId || !ID_RE.test(cmd.taskId)) throw badRequest('工单号不合法');
      const row = db.raw
        .prepare('SELECT * FROM service_work_tasks WHERE task_id = ? AND user_id = ? AND character_id = ?')
        .get(cmd.taskId, userId, characterId) as ServiceWorkRow | undefined;
      if (!row) throw new AppError('NOT_FOUND', 404, '找不到对应的美容院工单');
      if (row.status === 'settled') throw new AppError('COMMAND_REJECTED', 409, '已经结算的工单不能取消');
      if (row.status === 'cancelled' || row.status === 'expired') {
        return { taskId: row.task_id, status: row.status, reused: true };
      }
      db.raw
        .prepare("UPDATE service_work_tasks SET status = 'cancelled', completed_at = ? WHERE task_id = ?")
        .run(nowIso, row.task_id);
      return { taskId: row.task_id, status: 'cancelled', reused: false };
    }
  }
}
