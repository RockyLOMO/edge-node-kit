/**
 * 70 号 T7 / T8 / T9：星光时尚馆服务端权威领域服务。
 *
 * 由既有 EconomyService 事务入口调用（同一 SQLite 事务内）：
 * 所有权威表均以 (user_id, character_id) 为归属范围；character_id 仅由客户端选择、不能单独界定归属。
 *
 * - fashion_pieces：每账号角色唯一 draftId / operationId、每角色最多 120 件、余料 unused→used 仅一次；
 * - fashion_jobs：每账号角色唯一未结工单、30 分钟真实超时、按序步骤证据校验、每日前 10 笔且总额 50 封顶工资；
 * - fashion_npc_proofs：搭配/设计订单结算后的顾客穿搭证明（每账号角色每 NPC 最多一套，24 小时有效）。
 *
 * 本模块不处理会话/版本/幂等回执/普通存档投影（由经济入口与协议层负责），
 * 只做严格白名单校验、权威状态转换与原子写入；任何校验失败都在写入前抛错。
 */

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { GameSettings } from '../../../shared/gm/gameSettings.ts';
import {
  carriedStacks,
  isFashionMaterialStack,
  type InventoryStack,
  type PhysicalInventoryState,
} from '../../../shared/inventory/inventory.ts';
import {
  MAX_FASHION_PIECES,
  accessoryReference,
  canAddFashionPiece,
  designOf,
  fashionRequirements,
  isFashionMaterialId,
  isFashionOperationId,
  isFashionPetKind,
  isFashionPiece,
  isFashionPieceId,
  petVariantForKind,
  pieceReference,
  sortedFashionPieces,
  type FashionDesign,
  type FashionMaterialId,
  type FashionPiece,
} from '../../../shared/actor/fashionDesign.ts';
import { FASHION_CUSTOMERS, FASHION_ROLE_IDS, type FashionRoleId } from '../../../shared/service/service-contracts.ts';
import {
  FASHION_JOB_TTL_MS,
  FASHION_PROOF_TTL_MS,
  fashionBoutiqueItem,
  fashionDailyQuota,
  fashionPayableWage,
  fashionRoleStepIds,
  fashionStylistOutfitValid,
  fashionTargetSignature,
  generateFashionRequirements,
  isFashionCustomerId,
  isFashionCustomerLook,
  isFashionJobProgress,
  isFashionJobRequirements,
  isFashionJobStage,
  isFashionRoleId,
  isOpenFashionJobStage,
  resolveFashionSettings,
  validateFashionAdvance,
  validateFashionCommandShape,
  type FashionCommand,
  type FashionCustomerId,
  type FashionCustomerLook,
  type FashionDailyQuota,
  type FashionJob,
  type FashionJobProgress,
  type FashionJobResult,
  type FashionJobStage,
  type FashionNpcProof,
} from '../../../shared/service/fashionWork.ts';
import { TOWN_TIME_ZONE, localDateTime } from '../../../shared/clock/worldSchedule.ts';
import { AppError, validationFailed as badRequest } from '../errors.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

const ROLE_SQL = FASHION_ROLE_IDS.map((role) => `'${role}'`).join(', ');
const CUSTOMER_SQL = FASHION_CUSTOMERS.map((id) => `'${id}'`).join(', ');

/** 70 号权威表结构：由 db.ts 迁移追加执行；测试可直接 db.exec(FASHION_SCHEMA) */
export const FASHION_SCHEMA = `
CREATE TABLE IF NOT EXISTS fashion_pieces (
  piece_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  piece_json TEXT NOT NULL,
  UNIQUE (user_id, character_id, operation_id),
  UNIQUE (user_id, character_id, draft_id)
);
CREATE INDEX IF NOT EXISTS fashion_pieces_owner ON fashion_pieces(user_id, character_id, created_at DESC, piece_id ASC);

CREATE TABLE IF NOT EXISTS fashion_jobs (
  job_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN (${ROLE_SQL})),
  customer_id TEXT NOT NULL CHECK (customer_id IN (${CUSTOMER_SQL})),
  seed TEXT NOT NULL,
  requirements_json TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('issued', 'active', 'ready', 'settling', 'settled', 'cancelled', 'expired')),
  sequence INTEGER NOT NULL DEFAULT 0 CHECK (sequence >= 0),
  steps_json TEXT NOT NULL,
  progress_json TEXT NOT NULL DEFAULT '{}',
  settings_json TEXT NOT NULL,
  wage INTEGER NOT NULL CHECK (wage >= 0),
  request_id TEXT NOT NULL,
  issued_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER,
  settled_command_id TEXT,
  settled_day_key TEXT,
  paid_wage INTEGER NOT NULL DEFAULT 0 CHECK (paid_wage >= 0),
  result_json TEXT,
  UNIQUE (user_id, character_id, request_id),
  CHECK (stage <> 'settled' OR settled_command_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS fashion_jobs_open ON fashion_jobs(user_id, character_id)
  WHERE stage IN ('issued', 'active', 'ready', 'settling');
CREATE UNIQUE INDEX IF NOT EXISTS fashion_jobs_settled_command ON fashion_jobs(user_id, character_id, settled_command_id)
  WHERE settled_command_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS fashion_jobs_owner ON fashion_jobs(user_id, character_id, stage, issued_at_ms DESC);
CREATE INDEX IF NOT EXISTS fashion_jobs_daily ON fashion_jobs(user_id, character_id, settled_day_key);
CREATE INDEX IF NOT EXISTS fashion_jobs_recent ON fashion_jobs(user_id, character_id, issued_at_ms DESC);

CREATE TABLE IF NOT EXISTS fashion_npc_proofs (
  user_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  npc_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN (${ROLE_SQL})),
  job_id TEXT NOT NULL,
  look_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  PRIMARY KEY (user_id, character_id, npc_id)
);
CREATE INDEX IF NOT EXISTS fashion_npc_proofs_expiry ON fashion_npc_proofs(user_id, character_id, expires_at_ms);
`;

export interface FashionCommandContext {
  readonly db: DatabaseSync;
  /** 认证会话归属账号；与 characterId 同为必填，所有权威表写入与查询按账号 + 角色隔离 */
  readonly userId: string;
  readonly characterId: string;
  readonly commandId: string;
  readonly command: FashionCommand;
  readonly nowMs: number;
  readonly settings: GameSettings;
  readonly physical: PhysicalInventoryState;
  /** 真实容量校验后的工资入账回调：无法全额入账时抛错（整笔事务回滚，工单保持 ready 可重试） */
  readonly credit: (amount: number) => void;
  /** 当前真实宠物种类（fashion_pet 必填；也可通过 pet.kind 传入） */
  readonly petKind?: string | null;
  readonly pet?: { readonly kind?: unknown } | null;
  /** 可选：由经济入口按角色学习难度传入的 1..3 档 */
  readonly level?: 1 | 2 | 3;
}

interface PieceRow {
  piece_json: string;
}

interface JobRow {
  job_id: string;
  user_id: string;
  character_id: string;
  role: string;
  customer_id: string;
  seed: string;
  requirements_json: string;
  stage: string;
  sequence: number;
  steps_json: string;
  progress_json: string;
  settings_json: string;
  wage: number;
  request_id: string;
  issued_at_ms: number;
  expires_at_ms: number;
  updated_at_ms: number;
  completed_at_ms: number | null;
  settled_command_id: string | null;
  settled_day_key: string | null;
  paid_wage: number;
  result_json: string | null;
}

interface ProofRow {
  user_id: string;
  character_id: string;
  npc_id: string;
  role: string;
  job_id: string;
  look_json: string;
  created_at_ms: number;
  expires_at_ms: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameDesign(a: FashionDesign, b: FashionDesign): boolean {
  return a.cutId === b.cutId
    && a.fabric === b.fabric
    && a.colorIndex === b.colorIndex
    && a.pattern === b.pattern
    && a.ornament === b.ornament
    && a.edge === b.edge;
}

function parsePieceJson(raw: string, characterId: string): FashionPiece | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isFashionPiece(parsed, characterId) ? parsed : null;
  } catch {
    return null;
  }
}

function parseJobResult(raw: string | null): FashionJobResult | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isPlainRecord(value)) return null;
    if (value.settled !== true) return null;
    if (typeof value.wage !== 'number' || typeof value.requestedWage !== 'number') return null;
    if (typeof value.dayKey !== 'string' || typeof value.evidenceKey !== 'string') return null;
    if (typeof value.settledAtMs !== 'number' || typeof value.operationId !== 'string') return null;
    return value as unknown as FashionJobResult;
  } catch {
    return null;
  }
}

function parseJobRow(row: JobRow): FashionJob | null {
  if (!isFashionRoleId(row.role) || !isFashionCustomerId(row.customer_id)) return null;
  if (!isFashionJobStage(row.stage)) return null;
  if (!Number.isSafeInteger(row.sequence) || row.sequence < 0) return null;
  let steps: unknown;
  let requirements: unknown;
  let progress: unknown;
  try {
    steps = JSON.parse(row.steps_json);
    requirements = JSON.parse(row.requirements_json);
    progress = JSON.parse(row.progress_json);
  } catch {
    return null;
  }
  if (!Array.isArray(steps) || !steps.every((s) => typeof s === 'string')) return null;
  const expectedSteps = fashionRoleStepIds(row.role);
  if (steps.length !== expectedSteps.length || steps.some((s, i) => s !== expectedSteps[i])) return null;
  if (!isFashionJobRequirements(row.role, requirements)) return null;
  if (requirements.customerId !== row.customer_id) return null;
  if (!isFashionJobProgress(progress)) return null;
  if (progress.completed.length !== row.sequence) return null;
  if (!Number.isSafeInteger(row.wage) || row.wage < 0) return null;
  if (!Number.isSafeInteger(row.expires_at_ms) || !Number.isSafeInteger(row.issued_at_ms)) return null;
  const result = parseJobResult(row.result_json);
  return {
    jobId: row.job_id,
    role: row.role,
    customerId: row.customer_id,
    stage: row.stage,
    sequence: row.sequence,
    steps: [...steps] as string[],
    requirements,
    expiresAtMs: row.expires_at_ms,
    wage: row.wage,
    seed: row.seed,
    requestId: row.request_id,
    level: requirements.level,
    issuedAtMs: row.issued_at_ms,
    updatedAtMs: row.updated_at_ms,
    completedAtMs: row.completed_at_ms,
    progress,
    result,
    paidWage: Number.isSafeInteger(row.paid_wage) ? row.paid_wage : 0,
    settledCommandId: row.settled_command_id,
  };
}

function loadJobRow(db: DatabaseSync, userId: string, characterId: string, jobId: string): JobRow | undefined {
  return db.prepare('SELECT * FROM fashion_jobs WHERE job_id = ? AND user_id = ? AND character_id = ?')
    .get(jobId, userId, characterId) as unknown as JobRow | undefined;
}

function dayKeyOf(nowMs: number): string {
  return localDateTime(nowMs, TOWN_TIME_ZONE).dateKey;
}

function dailyPaidSummary(db: DatabaseSync, userId: string, characterId: string, dayKey: string): {
  paidCount: number;
  paidTotal: number;
} {
  const row = db.prepare(
    `SELECT COUNT(*) AS paid_count, COALESCE(SUM(paid_wage), 0) AS paid_total
     FROM fashion_jobs
     WHERE user_id = ? AND character_id = ? AND settled_day_key = ? AND stage = 'settled' AND paid_wage > 0`,
  ).get(userId, characterId, dayKey) as { paid_count: number; paid_total: number } | undefined;
  return {
    paidCount: Number(row?.paid_count ?? 0),
    paidTotal: Number(row?.paid_total ?? 0),
  };
}

/**
 * 只读读取角色在服务器真实时刻所属上海自然日的权威工资额度（不写表）。
 * 与经济投影 / 工单命令共用 shared/service/fashionWork.ts 的 fashionDailyQuota 计算。
 */
export function readFashionDailyQuota(
  db: DatabaseSync,
  userId: string,
  characterId: string,
  nowMs: number,
): FashionDailyQuota {
  if (typeof userId !== 'string' || !userId || typeof characterId !== 'string' || !characterId || !Number.isSafeInteger(nowMs)) {
    return fashionDailyQuota(0, 0);
  }
  const daily = dailyPaidSummary(db, userId, characterId, dayKeyOf(nowMs));
  return fashionDailyQuota(daily.paidCount, daily.paidTotal);
}

/** 读取角色全部合法作品（先新后旧、同时间按 ID 升序、最多 120 件）；损坏行忽略 */
export function listFashionPieces(db: DatabaseSync, userId: string, characterId: string): FashionPiece[] {
  if (typeof userId !== 'string' || !userId || typeof characterId !== 'string' || !characterId) return [];
  const rows = db.prepare(
    'SELECT piece_json FROM fashion_pieces WHERE user_id = ? AND character_id = ? ORDER BY created_at DESC, piece_id ASC',
  ).all(userId, characterId) as unknown as PieceRow[];
  const pieces: FashionPiece[] = [];
  for (const row of rows) {
    const piece = parsePieceJson(row.piece_json, characterId);
    if (piece) pieces.push(piece);
  }
  return sortedFashionPieces(pieces, characterId);
}

/** 读取单个作品（仅限本账号本角色；跨账号/跨角色返回 null） */
export function getFashionPiece(
  db: DatabaseSync,
  userId: string,
  characterId: string,
  pieceId: string,
): FashionPiece | null {
  if (typeof userId !== 'string' || !userId || typeof characterId !== 'string' || !characterId || !isFashionPieceId(pieceId)) return null;
  const row = db.prepare(
    'SELECT piece_json FROM fashion_pieces WHERE piece_id = ? AND user_id = ? AND character_id = ?',
  ).get(pieceId, userId, characterId) as unknown as PieceRow | undefined;
  return row ? parsePieceJson(row.piece_json, characterId) : null;
}

/** 将角色已超时的未结工单标为 expired（不发工资、不写证明） */
export function expireStaleFashionJobs(
  db: DatabaseSync,
  userId: string,
  characterId: string,
  nowMs: number,
): number {
  if (typeof userId !== 'string' || !userId || typeof characterId !== 'string' || !characterId || !Number.isSafeInteger(nowMs)) return 0;
  const result = db.prepare(
    `UPDATE fashion_jobs
     SET stage = 'expired', completed_at_ms = COALESCE(completed_at_ms, ?), updated_at_ms = ?
     WHERE user_id = ? AND character_id = ? AND stage IN ('issued', 'active', 'ready') AND expires_at_ms <= ?`,
  ).run(nowMs, nowMs, userId, characterId, nowMs);
  return Number(result.changes);
}

/** 当前未结工单（先按服务器真实时间清理超时；没有返回 null） */
export function activeFashionJob(
  db: DatabaseSync,
  userId: string,
  characterId: string,
  nowMs: number,
): FashionJob | null {
  if (typeof userId !== 'string' || !userId || typeof characterId !== 'string' || !characterId || !Number.isSafeInteger(nowMs)) return null;
  expireStaleFashionJobs(db, userId, characterId, nowMs);
  const row = db.prepare(
    `SELECT * FROM fashion_jobs
     WHERE user_id = ? AND character_id = ? AND stage IN ('issued', 'active', 'ready')
     ORDER BY issued_at_ms DESC, job_id DESC LIMIT 1`,
  ).get(userId, characterId) as unknown as JobRow | undefined;
  return row ? parseJobRow(row) : null;
}

/** 读取指定工单（仅限本账号本角色；不改变状态） */
export function getFashionJob(
  db: DatabaseSync,
  userId: string,
  characterId: string,
  jobId: string,
): FashionJob | null {
  if (typeof userId !== 'string' || !userId || typeof characterId !== 'string' || !characterId || typeof jobId !== 'string' || !ID_RE.test(jobId)) return null;
  const row = loadJobRow(db, userId, characterId, jobId);
  return row ? parseJobRow(row) : null;
}

/** 当前有效的顾客穿搭证明（每角色每 NPC 最多一套，24 小时过期） */
export function listFashionNpcProofs(
  db: DatabaseSync,
  userId: string,
  characterId: string,
  nowMs: number,
): FashionNpcProof[] {
  if (typeof userId !== 'string' || !userId || typeof characterId !== 'string' || !characterId || !Number.isSafeInteger(nowMs)) return [];
  const rows = db.prepare(
    `SELECT user_id, character_id, npc_id, role, job_id, look_json, created_at_ms, expires_at_ms
     FROM fashion_npc_proofs
     WHERE user_id = ? AND character_id = ? AND expires_at_ms > ?
     ORDER BY npc_id ASC`,
  ).all(userId, characterId, nowMs) as unknown as ProofRow[];
  const out: FashionNpcProof[] = [];
  for (const row of rows) {
    if (!isFashionRoleId(row.role) || !isFashionCustomerId(row.npc_id)) continue;
    let look: unknown;
    try {
      look = JSON.parse(row.look_json);
    } catch {
      continue;
    }
    if (!isFashionCustomerLook(row.role, look)) continue;
    out.push({
      characterId: row.character_id,
      npcId: row.npc_id,
      role: row.role,
      jobId: row.job_id,
      look,
      createdAtMs: row.created_at_ms,
      expiresAtMs: row.expires_at_ms,
    });
  }
  return out;
}

export function getFashionNpcProof(
  db: DatabaseSync,
  userId: string,
  characterId: string,
  npcId: string,
  nowMs: number,
): FashionNpcProof | null {
  return listFashionNpcProofs(db, userId, characterId, nowMs).find((proof) => proof.npcId === npcId) ?? null;
}

function customerLookValidForJob(job: FashionJob): boolean {
  const look = job.progress.customerLook;
  if (!look || !isFashionCustomerLook(job.role, look)) return false;
  if (job.role === 'boutique_stylist') {
    if (job.requirements.kind !== 'stylist' || look.kind !== 'stylist') return false;
    if (look.itemIds.length !== job.requirements.itemCount) return false;
    if (!fashionStylistOutfitValid(look.itemIds)) return false;
    if (!job.requirements.conditions.every((cond) => look.itemIds.some((id) => {
      const item = fashionBoutiqueItem(id);
      return Boolean(item && item.slot === cond.slot && item.tags.includes(cond.color));
    }))) return false;
    const total = look.itemIds.reduce((sum, id) => sum + (fashionBoutiqueItem(id)?.price ?? 0), 0);
    return total <= job.requirements.budget;
  }
  if (job.role === 'boutique_designer') {
    if (job.requirements.kind !== 'designer' || look.kind !== 'designer') return false;
    return sameDesign(look.design, job.requirements.design);
  }
  return false;
}

function finishFashion(ctx: FashionCommandContext, cmd: Extract<FashionCommand, { kind: 'fashion_finish' }>): Record<string, unknown> {
  const { db, userId, characterId, commandId, nowMs, physical } = ctx;
  if (!isFashionOperationId(commandId)) throw badRequest('commandId 不合法');
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw badRequest('服务器时间无效');

  // 相同账号角色 draftId 唯一：换 commandId 重试不得多产，也不得重复扣料
  const prevRow = db.prepare(
    'SELECT piece_json FROM fashion_pieces WHERE user_id = ? AND character_id = ? AND draft_id = ?',
  ).get(userId, characterId, cmd.draftId) as unknown as PieceRow | undefined;
  if (prevRow) {
    const prev = parsePieceJson(prevRow.piece_json, characterId);
    if (!prev) throw new AppError('COMMAND_REJECTED', 409, '草稿对应的作品记录无效', { reason: 'FASHION_PIECE_CORRUPT' });
    if (!sameDesign(prev, cmd.design)) {
      throw new AppError('COMMAND_REJECTED', 409, '相同草稿已经完成且设计不同', {
        reason: 'DRAFT_CONFLICT',
        draftId: cmd.draftId,
        pieceId: prev.pieceId,
      });
    }
    const wrap = cmd.wrap === true;
    return {
      piece: prev,
      pieceId: prev.pieceId,
      reference: pieceReference(prev.pieceId),
      remnantStatus: prev.remnantStatus,
      petVariant: prev.petVariant,
      design: designOf(prev),
      wrap,
      requirements: fashionRequirements(designOf(prev), wrap),
      draftId: cmd.draftId,
      clearedDraftId: cmd.draftId,
      reused: true,
      physicalRevision: physical.revision,
    };
  }

  // 相同 operationId 不能用于同一账号角色下的另一份作品
  const opRow = db.prepare(
    'SELECT piece_id, draft_id FROM fashion_pieces WHERE user_id = ? AND character_id = ? AND operation_id = ?',
  ).get(userId, characterId, commandId) as { piece_id: string; draft_id: string } | undefined;
  if (opRow) {
    throw new AppError('COMMAND_REJECTED', 409, '相同操作编号已用于另一份作品', {
      reason: 'OPERATION_ID_REUSED',
      pieceId: opRow.piece_id,
    });
  }

  const countRow = db.prepare(
    'SELECT COUNT(*) AS n FROM fashion_pieces WHERE user_id = ? AND character_id = ?',
  ).get(userId, characterId) as { n: number } | undefined;
  const currentCount = Number(countRow?.n ?? 0);
  if (!canAddFashionPiece(currentCount)) {
    throw new AppError('COMMAND_REJECTED', 400, '作品已经达到上限啦，先整理一下衣柜吧', {
      reason: 'FASHION_PIECES_FULL',
      current: currentCount,
      max: MAX_FASHION_PIECES,
      adding: 1,
    });
  }

  const wrap = cmd.wrap === true;
  const requirements = fashionRequirements(cmd.design, wrap);

  // 只允许扣除本人当前随身携带（已装备包内或与手槽双向匹配）的材料栈
  const carried = carriedStacks(physical, 'material');
  const carriedById = new Map<string, InventoryStack>();
  for (const stack of carried) {
    if (stack.ownerId !== characterId) continue;
    if (!isFashionMaterialStack(stack) || !isFashionMaterialId(stack.sku)) continue;
    carriedById.set(stack.stackId, stack);
  }

  const sourceTotals: Partial<Record<FashionMaterialId, number>> = {};
  const sourceStacks: Array<{ readonly stack: InventoryStack; readonly quantity: number }> = [];
  for (const source of cmd.sources) {
    const stack = carriedById.get(source.stackId);
    if (!stack) {
      throw new AppError('COMMAND_REJECTED', 400, '只能使用随身携带的本人缝纫材料', {
        reason: 'FASHION_SOURCE_NOT_CARRIED',
        stackId: source.stackId,
      });
    }
    if (!Number.isSafeInteger(source.quantity) || source.quantity <= 0) {
      throw badRequest('材料数量不合法');
    }
    if (source.quantity > stack.quantity) {
      throw new AppError('COMMAND_REJECTED', 400, '材料数量不足', {
        reason: 'FASHION_MATERIALS_INSUFFICIENT',
        stackId: source.stackId,
        sku: stack.sku,
        have: stack.quantity,
        need: source.quantity,
      });
    }
    const sku = stack.sku as FashionMaterialId;
    sourceTotals[sku] = (sourceTotals[sku] ?? 0) + source.quantity;
    sourceStacks.push({ stack, quantity: source.quantity });
  }

  const requiredIds = Object.keys(requirements) as FashionMaterialId[];
  const missing: Record<string, number> = {};
  let hasExcess = false;
  for (const sku of requiredIds) {
    const need = requirements[sku] ?? 0;
    const have = sourceTotals[sku] ?? 0;
    if (have < need) missing[sku] = need - have;
    else if (have > need) hasExcess = true;
  }
  for (const sku of Object.keys(sourceTotals) as FashionMaterialId[]) {
    if (!Object.hasOwn(requirements, sku)) hasExcess = true;
  }
  if (Object.keys(missing).length > 0) {
    throw new AppError('COMMAND_REJECTED', 400, '材料还不够，先补齐缝纫材料吧', {
      reason: 'FASHION_MATERIALS_INSUFFICIENT',
      missing,
      required: requirements,
    });
  }
  if (hasExcess) {
    throw new AppError('COMMAND_REJECTED', 400, '材料来源与配方不一致', {
      reason: 'FASHION_MATERIALS_MISMATCH',
      required: requirements,
    });
  }

  const pieceId = `p_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  if (!isFashionPieceId(pieceId)) throw new Error('Failed to generate a valid fashion piece id');
  const piece: FashionPiece = {
    version: 1,
    pieceId,
    ownerId: characterId,
    ...designOf(cmd.design),
    createdAt: nowMs,
    operationId: commandId,
    remnantStatus: 'unused',
    petVariant: null,
  };
  if (!isFashionPiece(piece, characterId)) {
    throw new AppError('COMMAND_REJECTED', 400, '作品参数不合法', { reason: 'FASHION_PIECE_INVALID' });
  }

  // 先落库（唯一约束失败不会污染内存库存），再扣减随身材料
  db.prepare(
    `INSERT INTO fashion_pieces (piece_id, user_id, character_id, operation_id, draft_id, created_at, piece_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(pieceId, userId, characterId, commandId, cmd.draftId, nowMs, JSON.stringify(piece));

  for (const entry of sourceStacks) {
    const idx = physical.stacks.findIndex((s) => s.stackId === entry.stack.stackId);
    if (idx < 0) continue;
    const cur = physical.stacks[idx];
    const left = cur.quantity - entry.quantity;
    if (left <= 0) {
      physical.stacks.splice(idx, 1);
      if (cur.location.kind === 'hand') {
        const holding = physical.hands[cur.location.slot];
        if (holding?.kind === 'stack' && holding.stackId === cur.stackId) {
          physical.hands[cur.location.slot] = null;
        }
      }
    } else {
      physical.stacks[idx] = { ...cur, quantity: left };
    }
  }
  physical.revision += 1;

  return {
    piece,
    pieceId,
    reference: pieceReference(pieceId),
    remnantStatus: piece.remnantStatus,
    petVariant: piece.petVariant,
    design: designOf(piece),
    wrap,
    requirements,
    sources: sourceStacks.map((entry) => ({
      stackId: entry.stack.stackId,
      sku: entry.stack.sku,
      quantity: entry.quantity,
    })),
    draftId: cmd.draftId,
    clearedDraftId: cmd.draftId,
    reused: false,
    physicalRevision: physical.revision,
  };
}

function petFashion(ctx: FashionCommandContext, cmd: Extract<FashionCommand, { kind: 'fashion_pet' }>): Record<string, unknown> {
  const { db, userId, characterId } = ctx;
  const actualPetKind = ctx.petKind ?? (ctx.pet && typeof ctx.pet.kind === 'string' ? ctx.pet.kind : undefined);
  if (typeof actualPetKind !== 'string' || !isFashionPetKind(actualPetKind)) {
    throw new AppError('COMMAND_REJECTED', 400, '无法确认当前宠物种类', { reason: 'PET_KIND_MISMATCH' });
  }
  if (actualPetKind !== cmd.petKind) {
    throw new AppError('COMMAND_REJECTED', 400, '宠物种类与当前宠物不一致', {
      reason: 'PET_KIND_MISMATCH',
      actualPetKind,
      requestedPetKind: cmd.petKind,
    });
  }
  const row = db.prepare(
    'SELECT piece_json FROM fashion_pieces WHERE piece_id = ? AND user_id = ? AND character_id = ?',
  ).get(cmd.pieceId, userId, characterId) as unknown as PieceRow | undefined;
  if (!row) throw new AppError('NOT_FOUND', 404, '找不到对应的作品');
  const piece = parsePieceJson(row.piece_json, characterId);
  if (!piece) throw new AppError('COMMAND_REJECTED', 409, '作品记录无效', { reason: 'FASHION_PIECE_CORRUPT' });
  if (piece.remnantStatus !== 'unused' || piece.petVariant !== null) {
    throw new AppError('COMMAND_REJECTED', 409, '这份余料已经用过了', {
      reason: 'REMNANT_USED',
      pieceId: piece.pieceId,
      petVariant: piece.petVariant,
    });
  }
  const variant = petVariantForKind(cmd.petKind);
  const updated: FashionPiece = { ...piece, remnantStatus: 'used', petVariant: variant };
  if (!isFashionPiece(updated, characterId)) {
    throw new AppError('COMMAND_REJECTED', 409, '余料转换结果不合法', { reason: 'FASHION_PIECE_CORRUPT' });
  }
  const res = db.prepare(
    'UPDATE fashion_pieces SET piece_json = ? WHERE piece_id = ? AND user_id = ? AND character_id = ?',
  ).run(JSON.stringify(updated), piece.pieceId, userId, characterId);
  if (Number(res.changes) !== 1) {
    throw new AppError('COMMAND_REJECTED', 409, '作品状态已变化，请刷新后再试', { reason: 'FASHION_PIECE_CHANGED' });
  }
  return {
    piece: updated,
    pieceId: updated.pieceId,
    remnantStatus: 'used',
    petVariant: variant,
    petKind: cmd.petKind,
    reference: pieceReference(updated.pieceId),
    accessoryReference: accessoryReference(updated.pieceId),
    reused: false,
  };
}

function issueFashionWork(ctx: FashionCommandContext, cmd: Extract<FashionCommand, { kind: 'issue_fashion_work' }>): Record<string, unknown> {
  const { db, userId, characterId, nowMs, settings } = ctx;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw badRequest('服务器时间无效');
  expireStaleFashionJobs(db, userId, characterId, nowMs);

  const prevRow = db.prepare(
    'SELECT * FROM fashion_jobs WHERE user_id = ? AND character_id = ? AND request_id = ?',
  ).get(userId, characterId, cmd.requestId) as unknown as JobRow | undefined;
  if (prevRow) {
    if (prevRow.role !== cmd.role) {
      throw new AppError('COMMAND_REJECTED', 409, '相同请求编号已用于其它岗位', { reason: 'REQUEST_ID_REUSED' });
    }
    const job = parseJobRow(prevRow);
    if (!job) throw new AppError('COMMAND_REJECTED', 409, '工单记录无效', { reason: 'FASHION_JOB_CORRUPT' });
    const daily = dailyPaidSummary(db, userId, characterId, dayKeyOf(nowMs));
    return {
      job,
      jobId: job.jobId,
      reused: true,
      wage: job.wage,
      estimatedWage: job.stage === 'settled'
        ? job.paidWage
        : fashionPayableWage(job.wage, daily.paidCount, daily.paidTotal),
      daily: fashionDailyQuota(daily.paidCount, daily.paidTotal),
      expiresAtMs: job.expiresAtMs,
    };
  }

  const openRow = db.prepare(
    `SELECT job_id FROM fashion_jobs
     WHERE user_id = ? AND character_id = ? AND stage IN ('issued', 'active', 'ready', 'settling')
     LIMIT 1`,
  ).get(userId, characterId) as { job_id: string } | undefined;
  if (openRow) {
    throw new AppError('COMMAND_REJECTED', 409, '已经有一张未完成的工单啦', {
      reason: 'FASHION_JOB_ACTIVE',
      activeJobId: openRow.job_id,
    });
  }

  const recentRows = db.prepare(
    `SELECT role, requirements_json FROM fashion_jobs
     WHERE user_id = ? AND character_id = ?
     ORDER BY issued_at_ms DESC, job_id DESC LIMIT 2`,
  ).all(userId, characterId) as unknown as Array<{ role: string; requirements_json: string }>;
  const recentTargets: string[] = [];
  for (const recent of recentRows) {
    if (!isFashionRoleId(recent.role)) continue;
    try {
      const req = JSON.parse(recent.requirements_json) as unknown;
      if (isFashionJobRequirements(recent.role, req)) {
        recentTargets.push(fashionTargetSignature(recent.role, req));
      }
    } catch {
      /* 损坏的旧行不参与去重 */
    }
  }

  const resolved = resolveFashionSettings(settings);
  const wage = resolved.wages[cmd.role];
  const jobId = `btj_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const seed = jobId;
  const level = ctx.level === 1 || ctx.level === 2 || ctx.level === 3 ? ctx.level : undefined;
  const requirements = generateFashionRequirements(cmd.role, seed, {
    ...(level !== undefined ? { level } : {}),
    recentTargets,
  });
  if (!requirements) {
    throw new AppError('COMMAND_REJECTED', 409, '暂时没有可以派发的工单', { reason: 'FASHION_NO_ORDER' });
  }
  if (!isFashionJobRequirements(cmd.role, requirements)) {
    throw new Error('Generated fashion requirements failed validation');
  }
  const steps = fashionRoleStepIds(cmd.role);
  const expiresAtMs = nowMs + FASHION_JOB_TTL_MS;
  const progress: FashionJobProgress = { completed: [] };
  const settingsSnapshot = JSON.stringify({
    wage,
    materialPrices: resolved.materialPrices,
    weeklyThemes: resolved.weeklyThemes,
    weekendShowMinute: resolved.weekendShowMinute,
  });
  db.prepare(
    `INSERT INTO fashion_jobs
     (job_id, user_id, character_id, role, customer_id, seed, requirements_json, stage, sequence, steps_json,
      progress_json, settings_json, wage, request_id, issued_at_ms, expires_at_ms, updated_at_ms,
      completed_at_ms, settled_command_id, settled_day_key, paid_wage, result_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'issued', 0, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, NULL)`,
  ).run(
    jobId,
    userId,
    characterId,
    cmd.role,
    requirements.customerId,
    seed,
    JSON.stringify(requirements),
    JSON.stringify(steps),
    JSON.stringify(progress),
    settingsSnapshot,
    wage,
    cmd.requestId,
    nowMs,
    expiresAtMs,
    nowMs,
  );
  const job = getFashionJob(db, userId, characterId, jobId);
  if (!job) throw new Error('Failed to reload issued fashion job');
  const daily = dailyPaidSummary(db, userId, characterId, dayKeyOf(nowMs));
  return {
    job,
    jobId,
    reused: false,
    wage,
    estimatedWage: fashionPayableWage(wage, daily.paidCount, daily.paidTotal),
    daily: fashionDailyQuota(daily.paidCount, daily.paidTotal),
    expiresAtMs,
  };
}

function advanceFashionWork(ctx: FashionCommandContext, cmd: Extract<FashionCommand, { kind: 'advance_fashion_work' }>): Record<string, unknown> {
  const { db, userId, characterId, nowMs } = ctx;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw badRequest('服务器时间无效');
  const row = loadJobRow(db, userId, characterId, cmd.jobId);
  if (!row) throw new AppError('NOT_FOUND', 404, '找不到对应的时尚馆工单');
  const job = parseJobRow(row);
  if (!job) throw new AppError('COMMAND_REJECTED', 409, '工单记录无效', { reason: 'FASHION_JOB_CORRUPT' });

  if (isOpenFashionJobStage(job.stage) && job.expiresAtMs <= nowMs) {
    db.prepare(
      `UPDATE fashion_jobs SET stage = 'expired', completed_at_ms = COALESCE(completed_at_ms, ?), updated_at_ms = ?
       WHERE job_id = ? AND user_id = ? AND character_id = ? AND stage IN ('issued', 'active', 'ready')`,
    ).run(nowMs, nowMs, job.jobId, userId, characterId);
    throw new AppError('COMMAND_REJECTED', 409, '这份工单已经超时啦', {
      reason: 'FASHION_JOB_EXPIRED',
      jobId: job.jobId,
    });
  }
  if (job.stage === 'expired') {
    throw new AppError('COMMAND_REJECTED', 409, '这份工单已经超时啦', {
      reason: 'FASHION_JOB_EXPIRED',
      jobId: job.jobId,
    });
  }
  if (job.stage !== 'issued' && job.stage !== 'active') {
    throw new AppError('COMMAND_REJECTED', 409, '这份工单当前不能推进步骤', {
      reason: 'FASHION_JOB_STAGE',
      stage: job.stage,
    });
  }
  if (cmd.fromStage !== job.stage) {
    throw new AppError('COMMAND_REJECTED', 409, '工单阶段已经变化，请刷新后再试', {
      reason: 'FASHION_STAGE_MISMATCH',
      stage: job.stage,
      expectedFromStage: job.stage,
    });
  }
  const expectedStepId = job.steps[job.sequence];
  const expectedSequence = job.sequence + 1;
  if (expectedStepId === undefined || cmd.sequence !== expectedSequence || cmd.stepId !== expectedStepId) {
    throw new AppError('COMMAND_REJECTED', 409, '请按顺序完成工单步骤', {
      reason: 'FASHION_STEP_OUT_OF_ORDER',
      stage: job.stage,
      expectedStepId: expectedStepId ?? null,
      expectedSequence,
    });
  }
  const validated = validateFashionAdvance({
    role: job.role,
    requirements: job.requirements,
    stepId: cmd.stepId,
    sequence: cmd.sequence,
    progress: job.progress,
    evidence: cmd.evidence,
  });
  if (!validated.ok) {
    throw new AppError('COMMAND_REJECTED', 400, validated.error, {
      reason: 'FASHION_STEP_REJECTED',
      code: validated.code,
      stepId: cmd.stepId,
      sequence: cmd.sequence,
    });
  }
  const nextStage: FashionJobStage = cmd.sequence >= job.steps.length ? 'ready' : 'active';
  const update = db.prepare(
    `UPDATE fashion_jobs SET stage = ?, sequence = ?, progress_json = ?, updated_at_ms = ?
     WHERE job_id = ? AND user_id = ? AND character_id = ? AND stage = ? AND sequence = ?`,
  ).run(
    nextStage,
    cmd.sequence,
    JSON.stringify(validated.progress),
    nowMs,
    job.jobId,
    userId,
    characterId,
    job.stage,
    job.sequence,
  );
  if (Number(update.changes) !== 1) {
    throw new AppError('COMMAND_REJECTED', 409, '工单状态已变化，请刷新后再试', { reason: 'FASHION_JOB_CHANGED' });
  }
  const updated = getFashionJob(db, userId, characterId, job.jobId);
  if (!updated) throw new Error('Failed to reload advanced fashion job');
  return {
    job: updated,
    jobId: updated.jobId,
    stage: updated.stage,
    sequence: updated.sequence,
    stepId: cmd.stepId,
    ready: nextStage === 'ready',
    customerLook: validated.customerLook ?? null,
    reused: false,
  };
}

function completeFashionWork(ctx: FashionCommandContext, cmd: Extract<FashionCommand, { kind: 'complete_fashion_work' }>): Record<string, unknown> {
  const { db, userId, characterId, commandId, nowMs } = ctx;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw badRequest('服务器时间无效');
  if (!isFashionOperationId(commandId)) throw badRequest('commandId 不合法');
  const row = loadJobRow(db, userId, characterId, cmd.jobId);
  if (!row) throw new AppError('NOT_FOUND', 404, '找不到对应的时尚馆工单');
  const job = parseJobRow(row);
  if (!job) throw new AppError('COMMAND_REJECTED', 409, '工单记录无效', { reason: 'FASHION_JOB_CORRUPT' });

  if (job.stage === 'settled') {
    const daily = dailyPaidSummary(db, userId, characterId, dayKeyOf(nowMs));
    return {
      job,
      jobId: job.jobId,
      stage: 'settled',
      wage: job.paidWage,
      paidWage: job.paidWage,
      requestedWage: job.wage,
      creditedAmount: 0,
      customerLook: job.result?.customerLook ?? null,
      proof: job.result?.proof ?? null,
      evidenceKey: job.result?.evidenceKey ?? `fashion_work:${job.jobId}`,
      daily: fashionDailyQuota(daily.paidCount, daily.paidTotal),
      reused: true,
    };
  }
  if (job.stage === 'settling') {
    throw new AppError('COMMAND_REJECTED', 409, '这份工单正在结算中', { reason: 'FASHION_SETTLING' });
  }
  if (job.stage === 'cancelled' || job.stage === 'expired') {
    throw new AppError('COMMAND_REJECTED', 409, '这份工单已经终结，不能结算', {
      reason: 'FASHION_JOB_TERMINAL',
      stage: job.stage,
    });
  }
  if (job.expiresAtMs <= nowMs) {
    db.prepare(
      `UPDATE fashion_jobs SET stage = 'expired', completed_at_ms = COALESCE(completed_at_ms, ?), updated_at_ms = ?
       WHERE job_id = ? AND user_id = ? AND character_id = ? AND stage IN ('issued', 'active', 'ready')`,
    ).run(nowMs, nowMs, job.jobId, userId, characterId);
    throw new AppError('COMMAND_REJECTED', 409, '这份工单已经超时啦', {
      reason: 'FASHION_JOB_EXPIRED',
      jobId: job.jobId,
    });
  }
  if (job.stage !== 'ready') {
    throw new AppError('COMMAND_REJECTED', 409, '请先完成全部工单步骤再交付', {
      reason: 'FASHION_JOB_NOT_READY',
      stage: job.stage,
      sequence: job.sequence,
      totalSteps: job.steps.length,
    });
  }

  let customerLook: FashionCustomerLook | null = null;
  if (job.role === 'boutique_stylist' || job.role === 'boutique_designer') {
    if (!customerLookValidForJob(job)) {
      throw new AppError('COMMAND_REJECTED', 409, '工单缺少有效的顾客搭配结果', { reason: 'FASHION_LOOK_MISSING' });
    }
    customerLook = job.progress.customerLook ?? null;
  }

  const dayKey = dayKeyOf(nowMs);
  const daily = dailyPaidSummary(db, userId, characterId, dayKey);
  const requestedWage = job.wage;
  const paidWage = fashionPayableWage(requestedWage, daily.paidCount, daily.paidTotal);

  // 真实容量校验的工资入账：失败抛错时整笔事务回滚，工单保持 ready 可重试
  if (paidWage > 0) ctx.credit(paidWage);

  let proof: FashionNpcProof | null = null;
  if (customerLook) {
    const expiresAtMs = nowMs + FASHION_PROOF_TTL_MS;
    proof = {
      characterId,
      npcId: job.customerId,
      role: job.role,
      jobId: job.jobId,
      look: customerLook,
      createdAtMs: nowMs,
      expiresAtMs,
    };
    db.prepare(
      `INSERT INTO fashion_npc_proofs (user_id, character_id, npc_id, role, job_id, look_json, created_at_ms, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, character_id, npc_id) DO UPDATE SET
         role = excluded.role,
         job_id = excluded.job_id,
         look_json = excluded.look_json,
         created_at_ms = excluded.created_at_ms,
         expires_at_ms = excluded.expires_at_ms`,
    ).run(
      userId,
      characterId,
      proof.npcId,
      proof.role,
      proof.jobId,
      JSON.stringify(proof.look),
      proof.createdAtMs,
      proof.expiresAtMs,
    );
  }

  const evidenceKey = `fashion_work:${job.jobId}`;
  const result: FashionJobResult = {
    settled: true,
    wage: paidWage,
    requestedWage,
    dayKey,
    customerLook,
    proof: proof ? { npcId: proof.npcId, role: proof.role, expiresAtMs: proof.expiresAtMs } : null,
    evidenceKey,
    settledAtMs: nowMs,
    operationId: commandId,
  };
  const update = db.prepare(
    `UPDATE fashion_jobs
     SET stage = 'settled', completed_at_ms = ?, updated_at_ms = ?, settled_command_id = ?,
         settled_day_key = ?, paid_wage = ?, result_json = ?
     WHERE job_id = ? AND user_id = ? AND character_id = ? AND stage = 'ready'`,
  ).run(
    nowMs,
    nowMs,
    commandId,
    dayKey,
    paidWage,
    JSON.stringify(result),
    job.jobId,
    userId,
    characterId,
  );
  if (Number(update.changes) !== 1) {
    throw new AppError('COMMAND_REJECTED', 409, '工单状态已变化，请刷新后再试', { reason: 'FASHION_JOB_CHANGED' });
  }
  const settled = getFashionJob(db, userId, characterId, job.jobId);
  if (!settled) throw new Error('Failed to reload settled fashion job');
  const nextDaily = dailyPaidSummary(db, userId, characterId, dayKey);
  return {
    job: settled,
    jobId: job.jobId,
    stage: 'settled',
    wage: paidWage,
    paidWage,
    requestedWage,
    creditedAmount: paidWage,
    customerLook,
    proof,
    evidenceKey,
    daily: fashionDailyQuota(nextDaily.paidCount, nextDaily.paidTotal),
    reused: false,
  };
}

function cancelFashionWork(ctx: FashionCommandContext, cmd: Extract<FashionCommand, { kind: 'cancel_fashion_work' }>): Record<string, unknown> {
  const { db, userId, characterId, nowMs } = ctx;
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw badRequest('服务器时间无效');
  const row = loadJobRow(db, userId, characterId, cmd.jobId);
  if (!row) throw new AppError('NOT_FOUND', 404, '找不到对应的时尚馆工单');
  const job = parseJobRow(row);
  if (!job) throw new AppError('COMMAND_REJECTED', 409, '工单记录无效', { reason: 'FASHION_JOB_CORRUPT' });

  if (job.stage === 'settled') {
    throw new AppError('COMMAND_REJECTED', 409, '已经结算的工单不能取消', { reason: 'FASHION_JOB_SETTLED' });
  }
  if (job.stage === 'settling') {
    throw new AppError('COMMAND_REJECTED', 409, '正在结算的工单不能取消', { reason: 'FASHION_SETTLING' });
  }
  if (job.stage === 'cancelled' || job.stage === 'expired') {
    return {
      job,
      jobId: job.jobId,
      stage: job.stage,
      cancelled: job.stage === 'cancelled',
      expired: job.stage === 'expired',
      reused: true,
    };
  }
  if (job.expiresAtMs <= nowMs) {
    db.prepare(
      `UPDATE fashion_jobs SET stage = 'expired', completed_at_ms = COALESCE(completed_at_ms, ?), updated_at_ms = ?
       WHERE job_id = ? AND user_id = ? AND character_id = ? AND stage IN ('issued', 'active', 'ready')`,
    ).run(nowMs, nowMs, job.jobId, userId, characterId);
    const expired = getFashionJob(db, userId, characterId, job.jobId);
    if (!expired) throw new Error('Failed to reload expired fashion job');
    return {
      job: expired,
      jobId: expired.jobId,
      stage: 'expired',
      cancelled: false,
      expired: true,
      reused: false,
    };
  }
  const update = db.prepare(
    `UPDATE fashion_jobs SET stage = 'cancelled', completed_at_ms = ?, updated_at_ms = ?
     WHERE job_id = ? AND user_id = ? AND character_id = ? AND stage IN ('issued', 'active', 'ready')`,
  ).run(nowMs, nowMs, job.jobId, userId, characterId);
  if (Number(update.changes) !== 1) {
    throw new AppError('COMMAND_REJECTED', 409, '工单状态已变化，请刷新后再试', { reason: 'FASHION_JOB_CHANGED' });
  }
  const cancelled = getFashionJob(db, userId, characterId, job.jobId);
  if (!cancelled) throw new Error('Failed to reload cancelled fashion job');
  return {
    job: cancelled,
    jobId: cancelled.jobId,
    stage: 'cancelled',
    cancelled: true,
    expired: false,
    reused: false,
  };
}

/**
 * 执行一条时尚馆权威命令（必须在既有经济事务内调用）。
 * 返回可直接作为 EconomyCommandResult.detail 的有界结果；失败抛 AppError 由事务整体回滚。
 */
export function executeFashionCommand(ctx: FashionCommandContext): Record<string, unknown> {
  if (!ctx || !ctx.db) throw badRequest('缺少数据库连接');
  if (typeof ctx.userId !== 'string' || !ID_RE.test(ctx.userId)) throw badRequest('用户编号不正确');
  if (typeof ctx.characterId !== 'string' || !ID_RE.test(ctx.characterId)) throw badRequest('角色编号不正确');
  if (typeof ctx.commandId !== 'string' || !isFashionOperationId(ctx.commandId)) throw badRequest('缺少合法的 commandId');
  if (!Number.isSafeInteger(ctx.nowMs) || ctx.nowMs < 0) throw badRequest('服务器时间无效');
  if (!ctx.physical || !Array.isArray(ctx.physical.stacks) || !Array.isArray(ctx.physical.bags) || !ctx.physical.hands) {
    throw badRequest('缺少合法的实体库存状态');
  }
  if (typeof ctx.credit !== 'function') throw badRequest('缺少工资入账回调');
  const shape = validateFashionCommandShape(ctx.command);
  if (!shape.ok) throw badRequest(shape.error);
  const command = shape.command;
  switch (command.kind) {
    case 'fashion_finish':
      return finishFashion(ctx, command);
    case 'fashion_pet':
      return petFashion(ctx, command);
    case 'issue_fashion_work':
      return issueFashionWork(ctx, command);
    case 'advance_fashion_work':
      return advanceFashionWork(ctx, command);
    case 'complete_fashion_work':
      return completeFashionWork(ctx, command);
    case 'cancel_fashion_work':
      return cancelFashionWork(ctx, command);
    default:
      throw badRequest('未知的时尚馆命令');
  }
}

/** 供经济入口快速识别本域命令 */
export function isFashionCommandKind(kind: unknown): boolean {
  return kind === 'fashion_finish'
    || kind === 'fashion_pet'
    || kind === 'issue_fashion_work'
    || kind === 'advance_fashion_work'
    || kind === 'complete_fashion_work'
    || kind === 'cancel_fashion_work';
}

/** 角色/岗位类型再导出，供经济入口与集成共用 */
export type { FashionCustomerId, FashionRoleId };
