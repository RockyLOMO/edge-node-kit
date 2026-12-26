/**
 * 69 号 §8 / §10：经济、厨房、手机与店铺业务共用的写入会话校验。
 *
 * 角色全局存档只有一份（character_heads + saves 镜像 + character_domains）。
 * 旧业务的所有写入都必须在同一个 SQLite 事务内：
 * 1. 重新确认当前登录身份与现有账号角色访问权（auth.assertCurrent / assertCharacterAccess）；
 * 2. 查同一命令 ID 的历史回执（仅对幂等重放）；
 * 3. 对本事务真正要写的新命令校验 x-play-session / x-writer-epoch / x-data-epoch；
 * 4. 核对已发送业务的撤销标记（action_cancellations），拒绝撤销后的迟到请求；
 * 5. 通过 domainStore.loadBundle / mirrorExternalBundleWriteInTx 读写当前存档。
 *
 * 不直接读写 saves.save_json；旧版本只留下同名 saves 行、没有 character_heads 的数据
 * 显式报 DATA_EPOCH_STALE，不当作可自动升级或可覆盖的空档。
 */
import type { Auth, Session } from '../auth/auth.ts';
import type { Db } from '../db.ts';
import { AppError, notFound, validationFailed } from '../errors.ts';
import {
  loadBundle,
  readHead,
  readSaveMirror,
  type CharacterHeadRow,
} from './domainStore.ts';
import type { PlayBundleRoot } from './projection.ts';
import { isCancelled } from './receipts.ts';

export const PLAY_SESSION_HEADER = 'x-play-session' as const;
export const WRITER_EPOCH_HEADER = 'x-writer-epoch' as const;
export const DATA_EPOCH_HEADER = 'x-data-epoch' as const;

export type HeaderSource = Readonly<Record<string, string | string[] | undefined>>;

export interface BusinessSessionHeaders {
  readonly playSessionId: string;
  readonly writerEpoch: number;
  readonly dataEpoch: number;
}

export interface BusinessWriteContext {
  readonly headers: BusinessSessionHeaders;
  readonly head: CharacterHeadRow;
  readonly bundle: PlayBundleRoot;
}

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SESSION_RE = /^[A-Za-z0-9_-]{8,80}$/;
const WRITER_EPOCH_RE = /^(?:0|[1-9]\d{0,9})$/;
const DATA_EPOCH_RE = /^[1-9]\d{0,9}$/;
const MAX_EPOCH = 1_000_000_000;

function headerValue(source: HeaderSource | undefined, name: string): string | undefined {
  if (!source) return undefined;
  for (const [key, value] of Object.entries(source)) {
    if (key.toLowerCase() !== name) continue;
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

/** 严格解析三个写入资格头；缺失、数组或格式不合法一律 400，不猜默认值。 */
export function parseBusinessHeaders(source: HeaderSource | undefined): BusinessSessionHeaders {
  const playSessionId = headerValue(source, PLAY_SESSION_HEADER);
  if (typeof playSessionId !== 'string' || !SESSION_RE.test(playSessionId)) {
    throw validationFailed('缺少合法的 x-play-session 请求头，请重新进入角色');
  }
  const writerRaw = headerValue(source, WRITER_EPOCH_HEADER);
  if (typeof writerRaw !== 'string' || !WRITER_EPOCH_RE.test(writerRaw) || Number(writerRaw) > MAX_EPOCH) {
    throw validationFailed('缺少合法的 x-writer-epoch 请求头，请重新进入角色');
  }
  const dataRaw = headerValue(source, DATA_EPOCH_HEADER);
  if (typeof dataRaw !== 'string' || !DATA_EPOCH_RE.test(dataRaw) || Number(dataRaw) > MAX_EPOCH) {
    throw validationFailed('缺少合法的 x-data-epoch 请求头，请重新读取角色');
  }
  return {
    playSessionId,
    writerEpoch: Number(writerRaw),
    dataEpoch: Number(dataRaw),
  };
}

/**
 * 当前角色 head。没有 head 但同名 saves 行还在 = 尚未升级的旧数据，
 * 响亮拒绝并提示刷新，绝不按同名旧档写回或自动生成空档。
 */
export function requireBusinessHead(db: Db, userId: string, characterId: string): CharacterHeadRow {
  if (!ID_RE.test(characterId)) throw validationFailed('角色编号不正确');
  const head = readHead(db, userId, characterId);
  if (head) {
    if (head.deleted_at) throw notFound('云端找不到这个角色');
    return head;
  }
  const mirror = readSaveMirror(db, userId, characterId);
  if (mirror && !mirror.deleted_at && mirror.save_json) {
    throw new AppError('DATA_EPOCH_STALE', 409, '角色数据尚未完成服务端存储升级，请刷新后重试', {
      characterId,
      reason: 'legacy_save_not_supported',
    });
  }
  throw notFound('云端找不到这个角色');
}

/** 事务内的登录身份与现有账号角色访问权校验（新 writer 校验之前始终先做这一步）。 */
export function assertBusinessAccountInTx(auth: Auth, session: Session, characterId: string): void {
  if (!ID_RE.test(characterId)) throw validationFailed('角色编号不正确');
  auth.assertCurrent(session);
  auth.assertCharacterAccess(session, characterId);
}

/**
 * 校验标签页写入资格与数据代次（与 playService 的 writer 规则一致）：
 * head 当前 writer_session_id、writer_epoch、活跃写入会话行与 x-data-epoch 必须全部匹配。
 */
export function assertBusinessWriterForHead(
  db: Db,
  userId: string,
  characterId: string,
  head: CharacterHeadRow,
  headers: BusinessSessionHeaders,
): void {
  if (head.writer_session_id !== headers.playSessionId) {
    throw new AppError('WRITER_EPOCH_STALE', 409, '这个角色的写入权已转到新的会话，请重新进入', {
      reason: head.writer_session_id ? 'session_not_current' : 'session_closed',
      writerEpoch: head.writer_epoch,
      version: head.version,
      dataEpoch: head.data_epoch,
    });
  }
  const row = db.raw
    .prepare(
      `SELECT session_id, writer_epoch, active
       FROM character_writer_sessions
       WHERE user_id = ? AND character_id = ? AND session_id = ?`,
    )
    .get(userId, characterId, headers.playSessionId) as
    | { session_id: string; writer_epoch: number; active: number }
    | undefined;
  if (
    !row ||
    row.active !== 1 ||
    row.writer_epoch !== headers.writerEpoch ||
    head.writer_epoch !== headers.writerEpoch
  ) {
    throw new AppError('WRITER_EPOCH_STALE', 409, '这个页面的写入权已失效，请重新进入角色', {
      reason: 'writer_epoch_stale',
      writerEpoch: head.writer_epoch,
      version: head.version,
      dataEpoch: head.data_epoch,
    });
  }
  if (headers.dataEpoch !== head.data_epoch) {
    throw new AppError('DATA_EPOCH_STALE', 409, '角色数据已升级或恢复，请重新读取当前进度', {
      dataEpoch: head.data_epoch,
      version: head.version,
      mapId: head.map_id,
    });
  }
  db.raw
    .prepare('UPDATE character_writer_sessions SET last_seen_at = ? WHERE user_id = ? AND character_id = ? AND session_id = ?')
    .run(new Date().toISOString(), userId, characterId, headers.playSessionId);
}

/** 只校验写入权（不需要读取完整正文的业务，如店铺来访登记），返回当前 head。 */
export function assertBusinessWriteAuthorityInTx(
  db: Db,
  auth: Auth,
  session: Session,
  characterId: string,
  headers: BusinessSessionHeaders,
): CharacterHeadRow {
  assertBusinessAccountInTx(auth, session, characterId);
  const head = requireBusinessHead(db, session.userId, characterId);
  assertBusinessWriterForHead(db, session.userId, characterId, head, headers);
  return head;
}

/** 校验写入权并读取当前唯一角色正文（事务内）。 */
export function openBusinessWriteInTx(
  db: Db,
  auth: Auth,
  session: Session,
  characterId: string,
  headers: BusinessSessionHeaders,
): BusinessWriteContext {
  const head = assertBusinessWriteAuthorityInTx(db, auth, session, characterId, headers);
  const bundle = loadBundle(db, session.userId, characterId);
  return { headers, head, bundle };
}

/** 撤销后迟到的新命令统一拒绝码（不改写任何存档或账本）。 */
export function businessCancelledError(commandId: string): AppError {
  return new AppError('COMMAND_REJECTED', 409, '这次操作已取消，不会再生效', {
    code: 'CANCELLED',
    reason: 'cancelled',
    commandId,
    cancelled: true,
  });
}

/** 已发送业务若被撤销，后到请求不得再生效；已提交的历史回执由幂等分支先返回。 */
export function assertBusinessNotCancelled(
  db: Db,
  userId: string,
  characterId: string,
  commandId: string,
): void {
  if (isCancelled(db, userId, characterId, commandId)) throw businessCancelledError(commandId);
}
