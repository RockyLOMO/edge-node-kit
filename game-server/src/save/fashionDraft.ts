/**
 * 70 号 T7：单份无价值设计草稿的服务端权威执行。
 *
 * 由 actionService 在既有角色写入会话/版本/opId 幂等事务内调用：
 * - 只接受 { type:'saveFashionDraft', draft:FashionDraft|null, expectedRevision:number }；
 * - inventory.fashionDraftRevision 初始按 0 处理，每次成功保存（含清空为 null）+1；
 * - expectedRevision 必须等于当前版本（否则走 conflict 冲突路径）；
 * - 非空草稿必须通过共享 isFashionDraft 且 draft.revision === expectedRevision + 1；
 * - 只写 inventory.fashionDraft / inventory.fashionDraftRevision，不触碰经济、库存价值或其他字段；
 * - 权威成衣完成用同一版本规则只清当前匹配的 draftId（见 clearMatchingFashionDraft）。
 */
import type { PlayActionRejectReason } from '../../../shared/save/playProtocol.ts';
import {
  copyFashionDraft,
  isFashionDraft,
  type FashionDraft,
} from '../../../shared/save/fashionDraft.ts';

export const FASHION_DRAFT_FIELD = 'fashionDraft' as const;
export const FASHION_DRAFT_REVISION_FIELD = 'fashionDraftRevision' as const;

const ACTION_KEYS = ['type', 'draft', 'expectedRevision'] as const;

export type FashionDraftReject = (reason: PlayActionRejectReason, message: string) => never;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readCurrentRevision(inventory: Record<string, unknown>): number | null {
  const rawCurrent = Object.hasOwn(inventory, FASHION_DRAFT_REVISION_FIELD)
    ? inventory[FASHION_DRAFT_REVISION_FIELD]
    : 0;
  return isNonNegativeSafeInt(rawCurrent) ? rawCurrent : null;
}

/**
 * 对当前角色存档应用 saveFashionDraft 动作（就地修改 save.inventory）。
 * 任何校验失败都先于写入抛错（通过 reject），不留下部分修改。
 */
export function applySaveFashionDraft(
  save: Record<string, unknown>,
  action: unknown,
  reject: FashionDraftReject,
): void {
  if (!isPlainRecord(action) || !hasExactKeys(action, ACTION_KEYS)) {
    return reject('invalid_action', 'saveFashionDraft action has unknown or missing fields');
  }
  if (action.type !== 'saveFashionDraft') return reject('invalid_action', 'action type is invalid');
  if (!Object.hasOwn(action, 'expectedRevision') || !isNonNegativeSafeInt(action.expectedRevision)) {
    return reject('invalid_action', 'expectedRevision must be a non-negative safe integer');
  }
  if (!Object.hasOwn(action, 'draft')) return reject('invalid_action', 'draft is required');

  const inventory = save.inventory;
  if (!isPlainRecord(inventory)) return reject('invalid_state', 'inventory is missing');

  const rawCurrent = readCurrentRevision(inventory);
  if (rawCurrent === null) {
    return reject('invalid_state', 'fashionDraftRevision is invalid');
  }
  const expectedRevision = action.expectedRevision;
  if (expectedRevision !== rawCurrent) {
    return reject('conflict', 'fashion draft revision is stale');
  }
  const nextRevision = rawCurrent + 1;
  if (!Number.isSafeInteger(nextRevision)) {
    return reject('limit_exceeded', 'fashion draft revision overflow');
  }

  const rawDraft = action.draft;
  let nextDraft: FashionDraft | null = null;
  if (rawDraft !== null) {
    if (!isFashionDraft(rawDraft)) return reject('invalid_action', 'fashion draft is invalid');
    if (rawDraft.revision !== nextRevision) {
      return reject('invalid_action', 'draft revision must equal expectedRevision + 1');
    }
    nextDraft = copyFashionDraft(rawDraft);
  }

  inventory[FASHION_DRAFT_FIELD] = nextDraft;
  inventory[FASHION_DRAFT_REVISION_FIELD] = nextRevision;
}

/**
 * 70 号 T7：权威成衣完成后清掉同一份草稿。
 *
 * 只有当前 inventory.fashionDraft 通过共享白名单、草稿 id 与权威结果匹配且 revision 与
 * inventory.fashionDraftRevision 一致时才写入；只清这一份并沿用 saveFashionDraft 的单调版本 +1。
 * 草稿为空、属于别的（更新的）项目、损坏或版本不可递增时返回 false，不触碰任何字段。
 */
export function clearMatchingFashionDraft(
  save: Record<string, unknown>,
  draftId: string,
): boolean {
  if (typeof draftId !== 'string' || draftId.length === 0) return false;
  if (!isPlainRecord(save)) return false;
  const inventory = save.inventory;
  if (!isPlainRecord(inventory)) return false;

  const rawDraft = inventory[FASHION_DRAFT_FIELD];
  if (!isFashionDraft(rawDraft) || rawDraft.id !== draftId) return false;
  const rawRevision = readCurrentRevision(inventory);
  if (rawRevision === null || rawDraft.revision !== rawRevision) return false;
  const nextRevision = rawRevision + 1;
  if (!Number.isSafeInteger(nextRevision)) return false;

  inventory[FASHION_DRAFT_FIELD] = null;
  inventory[FASHION_DRAFT_REVISION_FIELD] = nextRevision;
  return true;
}
