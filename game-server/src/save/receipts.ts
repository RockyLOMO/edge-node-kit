/**
 * 69 号 §10：回执查询与撤销标记。
 *
 * 回执只查当前账号自己的角色；未找到不等于未执行。
 * 撤销只在原操作/切图尚未有终态时生效，已执行/已拒绝的结果优先。
 */
import type { Db } from '../db.ts';
import type {
  PlayReceiptDto,
  PlayReceiptQueryResult,
  PlayReceiptCancelResult,
} from '../../../shared/save/playProtocol.ts';
import type { CharacterHeadRow } from './domainStore.ts';

export function recordCancellationInTx(
  db: Db,
  userId: string,
  characterId: string,
  id: string,
  kind: 'action' | 'transition' | 'business',
  reason: string | null,
  nowIso: string,
): void {
  db.raw
    .prepare(
      `INSERT INTO action_cancellations (user_id, character_id, receipt_id, kind, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, character_id, receipt_id) DO UPDATE SET reason = excluded.reason`,
    )
    .run(userId, characterId, id, kind, reason, nowIso);
}

export function isCancelled(db: Db, userId: string, characterId: string, id: string): boolean {
  return Boolean(
    db.raw
      .prepare('SELECT 1 AS ok FROM action_cancellations WHERE user_id = ? AND character_id = ? AND receipt_id = ?')
      .get(userId, characterId, id),
  );
}

function actionReceipt(db: Db, userId: string, characterId: string, id: string): PlayReceiptDto | undefined {
  const row = db.raw
    .prepare(
      `SELECT op_id, status, reason, result_version, created_at
       FROM action_receipts
       WHERE user_id = ? AND character_id = ? AND op_id = ?
       ORDER BY data_epoch DESC, created_at DESC LIMIT 1`,
    )
    .get(userId, characterId, id) as
    | { op_id: string; status: 'applied' | 'rejected'; reason: string | null; result_version: number; created_at: string }
    | undefined;
  if (!row) return undefined;
  return {
    id: row.op_id,
    kind: 'action',
    status: row.status,
    ...(row.reason ? { reason: row.reason } : {}),
    version: row.result_version,
    createdAt: row.created_at,
  };
}

function transitionReceipt(db: Db, userId: string, characterId: string, id: string): PlayReceiptDto | undefined {
  const row = db.raw
    .prepare(
      `SELECT transition_id, status, reason, result_version, data_epoch, created_at
       FROM character_transitions WHERE user_id = ? AND character_id = ? AND transition_id = ?`,
    )
    .get(userId, characterId, id) as
    | {
        transition_id: string;
        status: 'applied' | 'rejected';
        reason: string | null;
        result_version: number | null;
        data_epoch: number | null;
        created_at: string;
      }
    | undefined;
  if (!row) return undefined;
  return {
    id: row.transition_id,
    kind: 'transition',
    status: row.status,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.result_version !== null ? { version: row.result_version } : {}),
    ...(row.data_epoch !== null ? { dataEpoch: row.data_epoch } : {}),
    createdAt: row.created_at,
  };
}

function businessReceipt(db: Db, userId: string, characterId: string, id: string): PlayReceiptDto | undefined {
  const row = db.raw
    .prepare('SELECT command_id, status, server_revision, created_at FROM economy_operations WHERE user_id = ? AND character_id = ? AND command_id = ?')
    .get(userId, characterId, id) as
    | { command_id: string; status: string; server_revision: number; created_at: string }
    | undefined;
  if (!row) return undefined;
  return {
    id: row.command_id,
    kind: 'business',
    status: row.status === 'committed' || row.status === 'applied' ? 'applied' : row.status === 'rejected' ? 'rejected' : 'pending',
    version: row.server_revision,
    createdAt: row.created_at,
  };
}

export function queryReceipts(
  db: Db,
  userId: string,
  characterId: string,
  ids: string[],
  head: CharacterHeadRow,
): PlayReceiptQueryResult {
  const receipts: PlayReceiptDto[] = [];
  for (const id of ids) {
    const action = actionReceipt(db, userId, characterId, id);
    if (action) {
      receipts.push(action);
      continue;
    }
    const transition = transitionReceipt(db, userId, characterId, id);
    if (transition) {
      receipts.push(transition);
      continue;
    }
    const business = businessReceipt(db, userId, characterId, id);
    if (business) {
      receipts.push(business);
      continue;
    }
    if (isCancelled(db, userId, characterId, id)) {
      receipts.push({ id, kind: 'action', status: 'cancelled' });
      continue;
    }
    receipts.push({ id, kind: 'action', status: 'not_found' });
  }
  return { receipts, version: head.version, dataEpoch: head.data_epoch };
}

export function cancelReceipt(
  db: Db,
  userId: string,
  characterId: string,
  id: string,
  reason: string | null,
  nowIso: string,
): PlayReceiptCancelResult {
  const applied = actionReceipt(db, userId, characterId, id) ?? transitionReceipt(db, userId, characterId, id) ?? businessReceipt(db, userId, characterId, id);
  if (applied && applied.status !== 'cancelled') {
    return { id, cancelled: false, alreadyExecuted: true, receipt: applied };
  }
  recordCancellationInTx(db, userId, characterId, id, applied?.kind ?? 'action', reason, nowIso);
  return {
    id,
    cancelled: true,
    alreadyExecuted: false,
    receipt: { id, kind: applied?.kind ?? 'action', status: 'cancelled', ...(reason ? { reason } : {}) },
  };
}
