/**
 * 69 号 §6–§12：服务端唯一存档的游玩服务与同源接口。
 *
 * - 建角/角色列表：只按会话里的账号授权，建角由服务端生成当前正文；
 * - open：标签页 sessionId + writerEpoch 写入权隔离，返回当前可玩投影；
 * - maps / changes / album：按地图与域只读投影，不返回整档、不返回照片正文；
 * - actions：逐项白名单、逐项原子、opId 跨批次幂等、依赖与版本推进；
 * - receipts：查询回执与原子撤销标记；transition/close：合法切图与释放写入权。
 */
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Auth, Session } from '../auth/auth.ts';
import type { Db } from '../db.ts';
import { AppError, notFound, validationFailed } from '../errors.ts';
import type { ServerConfig } from '../config.ts';
import { DEVICE_ACTIVE_WINDOW_MS } from '../../../shared/protocol.ts';
import {
  PLAY_BATCH_MAX_ACTIONS,
  PLAY_BATCH_MAX_BYTES,
  PLAY_RECEIPT_QUERY_MAX_IDS,
  type CharacterSummaryDto,
  type CloseCharacterRequest,
  type CloseCharacterResult,
  type CreateCharacterRequest,
  type CreateCharacterResult,
  type DeleteCharacterRequest,
  type DeleteCharacterResult,
  type GetCharacterChangesResult,
  type GetCharacterMapResult,
  type GetCharacterAlbumResult,
  type ListCharactersResult,
  type OpenCharacterRequest,
  type OpenCharacterResult,
  type PlayActionResultDto,
  type PlayDeltaDto,
  type PlayDomainDeltaDto,
  type PlayDomainKey,
  type PlayMapId,
  type PlayReceiptCancelRequest,
  type PlayReceiptCancelResult,
  type PlayReceiptDto,
  type PlayReceiptQueryRequest,
  type PlayReceiptQueryResult,
  type SubmitActionsRequest,
  type SubmitActionsResult,
  type TransitionRequest,
  type TransitionResult,
} from '../../../shared/save/playProtocol.ts';
import {
  buildNewCharacterBundle,
  validationErrorsOfCreate,
} from './newCharacter.ts';
import {
  validateNewCharacterKitchen,
  validateSaveBundle,
  MAX_PHOTO_BYTES,
  photoRefsOf,
} from '../../../shared/save/save-schema.ts';
import { inspectPng } from '../../../shared/save/png.ts';
import {
  assertEnvelopeShape,
  actionPayloadHash,
  applyPlayAction,
  PlayActionRejected,
  domainsForAction,
  stableStringify,
  type PlayActionEnvelopeShape,
} from './actionService.ts';
import {
  buildDomainDeltaView,
  buildPlayView,
  decodeAlbumCursor,
  pageAlbumIndex,
  type PlayBundleRoot,
} from './projection.ts';
import {
  buildMapView,
  consumePrepTicket,
  createCharacterRecordInTx,
  getDomainRow,
  issuePrepTicket,
  loadBundle,
  markCharacterDeletedInTx,
  petSummaryOf,
  readDomainRows,
  readHead,
  readPetSummaries,
  readSaveMirror,
  requireActiveHead,
  verifyPrepTicket,
  writeCharacterBundleInTx,
  type CharacterHeadRow,
} from './domainStore.ts';
import {
  findLegalPortal,
  isPlayMapId,
  isPortalPair,
  listMapRegistrations,
  mapRegistration,
} from './mapRegistry.ts';
import { cancelReceipt, isCancelled, queryReceipts } from './receipts.ts';
import { withFashionDeltaProjection, withFashionInventoryProjection } from '../boutique/view.ts';
import { forgetWeatherWorld } from '../weather/weatherWorld.ts';
import { gameContent } from './progress/content.ts';
import { applyEvent, settle } from './progress/quests.ts';
import { isRecord } from './progress/state.ts';
import {
  DATA_EPOCH_HEADER,
  PLAY_SESSION_HEADER,
  WRITER_EPOCH_HEADER,
  parseBusinessHeaders,
  type HeaderSource,
} from './businessSession.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SESSION_RE = /^[A-Za-z0-9_-]{8,80}$/;
const MAX_TRANSITION_RESULT_BYTES = 256 * 1024;
const DELETE_CREATE_RECORD_FAR_FUTURE = '9999-12-31T23:59:59.999Z';

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const nowIsoAt = (ms: number): string => new Date(ms).toISOString();

/** 无法解析成合法信封的动作按剩余业务字段做稳定摘要（排除传输用的 opId / sequence）。 */
function rawActionPayloadHash(raw: unknown): string {
  let value: unknown = raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rest: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
    delete rest.opId;
    delete rest.sequence;
    value = rest;
  }
  return sha256(stableStringify(value));
}

interface WriterSessionLookup {
  user_id: string;
  character_id: string;
  session_id: string;
  writer_epoch: number;
  active: number;
  created_at: string;
  last_seen_at: string;
  closed_at: string | null;
  device_id: string | null;
  device_label: string | null;
}

function writerSessionRow(db: Db, userId: string, characterId: string, sessionId: string): WriterSessionLookup | undefined {
  return db.raw
    .prepare(
      `SELECT user_id, character_id, session_id, writer_epoch, active, created_at, last_seen_at, closed_at, device_id, device_label
       FROM character_writer_sessions WHERE user_id = ? AND character_id = ? AND session_id = ?`,
    )
    .get(userId, characterId, sessionId) as WriterSessionLookup | undefined;
}

function assertWriter(
  db: Db,
  head: CharacterHeadRow,
  sessionId: string,
  writerEpoch: number,
  dataEpoch?: number,
): WriterSessionLookup {
  if (head.writer_session_id !== sessionId) {
    throw new AppError('WRITER_EPOCH_STALE', 409, '这个角色的写入权已转到新的会话，请重新进入', {
      reason: 'session_not_current',
      writerEpoch: head.writer_epoch,
      version: head.version,
      dataEpoch: head.data_epoch,
    });
  }
  const row = writerSessionRow(db, head.user_id, head.character_id, sessionId);
  if (!row || row.active !== 1 || row.writer_epoch !== writerEpoch || head.writer_epoch !== writerEpoch) {
    throw new AppError('WRITER_EPOCH_STALE', 409, '这个页面的写入权已失效，请重新进入角色', {
      reason: 'writer_epoch_stale',
      writerEpoch: head.writer_epoch,
      version: head.version,
      dataEpoch: head.data_epoch,
    });
  }
  if (dataEpoch !== undefined && dataEpoch !== head.data_epoch) {
    throw new AppError('DATA_EPOCH_STALE', 409, '角色数据已升级或恢复，请重新读取当前进度', {
      dataEpoch: head.data_epoch,
      version: head.version,
      mapId: head.map_id,
    });
  }
  return row;
}

function assertVersion(head: CharacterHeadRow, version: number): void {
  if (version !== head.version) {
    throw new AppError('VERSION_CONFLICT', 409, '角色进度版本已更新，请先读取变化再继续', {
      version: head.version,
      dataEpoch: head.data_epoch,
      mapId: head.map_id,
    });
  }
}

function parseSummaryJson(raw: string | null | undefined): Record<string, any> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, any> : {};
  } catch {
    return {};
  }
}

function requirePetSummary(pet: CharacterSummaryDto['pet'] | undefined): CharacterSummaryDto['pet'] {
  if (!pet) throw new AppError('TEMPORARY_UNAVAILABLE', 500, '角色存档暂时无法读取');
  return pet;
}

/** 建角/重试与列表共用的摘要映射：以 saves.summary_json 为底，补当前 head 的版本与地图。 */
function summaryDtoOf(
  characterId: string,
  parsed: Record<string, any>,
  meta: { mapIdRaw: unknown; version: number; dataEpoch: number; updatedAtFallback: number },
  pet: CharacterSummaryDto['pet'],
): CharacterSummaryDto {
  const appearance = parsed.appearance && typeof parsed.appearance === 'object'
    ? parsed.appearance
    : { skin: 'peach', eyes: 'violet' };
  const mapId = isPlayMapId(meta.mapIdRaw) ? meta.mapIdRaw : 'home';
  return {
    characterId,
    nickname: String(parsed.nickname ?? ''),
    appearance: {
      skin: appearance.skin ?? 'peach',
      eyes: appearance.eyes ?? 'violet',
      ...(appearance.bodyType ? { bodyType: appearance.bodyType } : {}),
    },
    outfit: parsed.outfit && typeof parsed.outfit === 'object' ? parsed.outfit : {},
    pet,
    createdAt: Number(parsed.createdAt ?? 0),
    updatedAt: Number(parsed.updatedAt ?? meta.updatedAtFallback),
    mapId,
    lastScene: mapId,
    coins: Number(parsed.coins ?? 0),
    version: meta.version,
    dataEpoch: meta.dataEpoch,
  };
}

function updatedAtFallbackOf(value: unknown): number {
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function summaryOf(db: Db, userId: string, characterId: string, head: CharacterHeadRow): CharacterSummaryDto {
  const row = readSaveMirror(db, userId, characterId);
  const parsed = parseSummaryJson(row?.summary_json);
  const pet = petSummaryOf(parsed.pet) ?? readPetSummaries(db, userId, [characterId]).get(characterId);
  return summaryDtoOf(
    characterId,
    parsed,
    {
      mapIdRaw: head.map_id,
      version: head.version,
      dataEpoch: head.data_epoch,
      updatedAtFallback: updatedAtFallbackOf(head.updated_at),
    },
    requirePetSummary(pet),
  );
}

function deltaOf(
  db: Db,
  userId: string,
  characterId: string,
  bundle: PlayBundleRoot,
  head: CharacterHeadRow,
  domains: Iterable<PlayDomainKey>,
): PlayDeltaDto {
  const changed: PlayDomainDeltaDto[] = [];
  const seen = new Set<string>();
  for (const domainKey of domains) {
    if (seen.has(domainKey)) continue;
    seen.add(domainKey);
    const row = getDomainRow(db, userId, characterId, domainKey);
    if (!row) continue;
    changed.push({
      domainKey,
      mapId: domainKey === 'core' ? '*' : (domainKey as PlayMapId),
      version: row.domain_version,
      deleted: false,
      view: buildDomainDeltaView(bundle, domainKey, isPlayMapId(head.map_id) ? head.map_id : 'home'),
    });
  }
  return {
    version: head.version,
    dataEpoch: head.data_epoch,
    mapId: isPlayMapId(head.map_id) ? head.map_id : 'home',
    domains: changed,
  };
}

function recentReceipts(db: Db, userId: string, characterId: string, head: CharacterHeadRow): PlayReceiptDto[] {
  const actions = db.raw
    .prepare(
      `SELECT op_id, status, reason, result_version, created_at
       FROM action_receipts
       WHERE user_id = ? AND character_id = ? AND data_epoch = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 32`,
    )
    .all(userId, characterId, head.data_epoch) as Array<{
    op_id: string;
    status: 'applied' | 'rejected';
    reason: string | null;
    result_version: number;
    created_at: string;
  }>;
  const transitions = db.raw
    .prepare(
      `SELECT transition_id, status, reason, result_version, data_epoch, created_at
       FROM character_transitions
       WHERE user_id = ? AND character_id = ?
       ORDER BY created_at DESC LIMIT 32`,
    )
    .all(userId, characterId) as Array<{
    transition_id: string;
    status: 'applied' | 'rejected';
    reason: string | null;
    result_version: number | null;
    data_epoch: number | null;
    created_at: string;
  }>;
  const list: Array<{ createdAt: string; dto: PlayReceiptDto }> = [];
  for (const r of actions) {
    list.push({
      createdAt: r.created_at,
      dto: {
        id: r.op_id,
        kind: 'action',
        status: r.status,
        ...(r.reason ? { reason: r.reason } : {}),
        version: r.result_version,
        createdAt: r.created_at,
      },
    });
  }
  for (const t of transitions) {
    list.push({
      createdAt: t.created_at,
      dto: {
        id: t.transition_id,
        kind: 'transition',
        status: t.status,
        ...(t.reason ? { reason: t.reason } : {}),
        ...(t.result_version !== null ? { version: t.result_version } : {}),
        ...(t.data_epoch !== null ? { dataEpoch: t.data_epoch } : {}),
        createdAt: t.created_at,
      },
    });
  }
  list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return list.slice(0, 32).map((x) => x.dto);
}

function mapViewFor(
  db: Db,
  userId: string,
  characterId: string,
  mapId: PlayMapId,
  nowMs: number,
  albumPage?: { cursor?: string | null; limit?: number },
) {
  return buildMapView(db, userId, characterId, mapId, albumPage, nowMs);
}

export class PlayService {
  private readonly db: Db;
  private readonly config: ServerConfig;
  private readonly nowMs: () => number;

  constructor(db: Db, config: ServerConfig, opts?: { nowMs?: () => number }) {
    this.db = db;
    this.config = config;
    this.nowMs = opts?.nowMs ?? (() => Date.now());
  }

  list(auth: Auth, session: Session): ListCharactersResult {
    auth.assertCurrent(session);
    const rows = this.db.raw
      .prepare(
        `SELECT h.character_id, h.map_id, h.version, h.data_epoch, h.updated_at, h.deleted_at, s.summary_json
         FROM character_heads h
         JOIN saves s ON s.user_id = h.user_id AND s.character_id = h.character_id AND s.deleted_at IS NULL
         WHERE h.user_id = ? AND h.deleted_at IS NULL
         ORDER BY h.updated_at DESC`,
      )
      .all(session.userId) as Array<{
      character_id: string;
      map_id: string;
      version: number;
      data_epoch: number;
      updated_at: string;
      deleted_at: string | null;
      summary_json: string;
    }>;
    // 摘要以 saves.summary_json + head 为准，避免列表返回其他地图明细。
    const parsedRows = rows.map((row) => ({ row, parsed: parseSummaryJson(row.summary_json) }));
    // 既有当前库摘要可能缺少 pet：一次性批量读取核心持久域兜底，只取种类与可选颜色。
    const missingPetIds = parsedRows
      .filter(({ parsed }) => !petSummaryOf(parsed.pet))
      .map(({ row }) => row.character_id);
    const fallbackPets = readPetSummaries(this.db, session.userId, missingPetIds);
    const characters: CharacterSummaryDto[] = parsedRows.map(({ row, parsed }) => {
      const pet = petSummaryOf(parsed.pet) ?? fallbackPets.get(row.character_id);
      return summaryDtoOf(
        row.character_id,
        parsed,
        {
          mapIdRaw: row.map_id,
          version: row.version,
          dataEpoch: row.data_epoch,
          updatedAtFallback: updatedAtFallbackOf(row.updated_at),
        },
        requirePetSummary(pet),
      );
    });
    return { characters, serverTimeMs: this.nowMs() };
  }

  create(auth: Auth, session: Session, body: CreateCharacterRequest): CreateCharacterResult {
    const errors = validationErrorsOfCreate(body);
    if (errors.length) throw validationFailed(errors[0] ?? '建角资料不合法');
    const nowMs = this.nowMs();
    const nowIso = nowIsoAt(nowMs);
    const normalized = {
      characterId: body.characterId,
      nickname: body.nickname.trim(),
      appearance: { ...body.appearance },
      pet: { ...body.pet, name: body.pet.name.trim() },
      ...(body.outfit ? { outfit: body.outfit } : {}),
      ...(body.themeId ? { themeId: body.themeId } : {}),
    };
    const payloadHash = sha256(stableStringify(normalized));
    return this.db.tx(() => {
      auth.assertCurrent(session);
      auth.assertCharacterAccess(session, body.characterId);
      const existingSave = readSaveMirror(this.db, session.userId, body.characterId);
      const existingHead = readHead(this.db, session.userId, body.characterId);
      const createRecord = this.db.raw
        .prepare('SELECT payload_hash FROM save_requests WHERE user_id = ? AND character_id = ? AND request_id = ?')
        .get(session.userId, body.characterId, `create:${body.characterId}`) as { payload_hash: string } | undefined;
      if (existingSave || existingHead) {
        if (createRecord && createRecord.payload_hash === payloadHash && existingHead && !existingHead.deleted_at && existingSave && !existingSave.deleted_at) {
          return {
            characterId: body.characterId,
            created: false,
            version: existingHead.version,
            dataEpoch: existingHead.data_epoch,
            mapId: isPlayMapId(existingHead.map_id) ? existingHead.map_id : 'home',
            summary: summaryOf(this.db, session.userId, body.characterId, existingHead),
          };
        }
        throw new AppError('CHARACTER_ALREADY_EXISTS', 409, '这个角色编号已经存在', { characterId: body.characterId });
      }
      const count = (this.db.raw.prepare('SELECT COUNT(*) AS n FROM saves WHERE user_id = ? AND deleted_at IS NULL').get(session.userId) as { n: number }).n;
      if (count >= this.config.maxCharacters) {
        throw new AppError('SAVE_LIMIT', 409, `一个账号最多 ${this.config.maxCharacters} 个角色`);
      }
      const bundle = buildNewCharacterBundle({ ...body, nickname: normalized.nickname, pet: normalized.pet }, nowMs) as unknown as PlayBundleRoot;
      const validation = validateSaveBundle(bundle);
      if (!validation.ok) {
        throw new AppError('INVALID_SAVE', 422, validation.errors[0] ?? '新角色初始化失败', { errors: validation.errors.slice(0, 10) });
      }
      const kitchenErrors = validateNewCharacterKitchen(bundle.profiles[0]);
      if (kitchenErrors.length) throw new AppError('INVALID_SAVE', 422, kitchenErrors[0] ?? '新角色初始化失败');
      const head = createCharacterRecordInTx(this.db, session.userId, body.characterId, bundle, nowIso);
      this.db.raw
        .prepare(
          `INSERT INTO save_requests (user_id, character_id, request_id, generation, payload_hash, result_revision, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(session.userId, body.characterId, `create:${body.characterId}`, session.generation, payloadHash, 1, nowIso, DELETE_CREATE_RECORD_FAR_FUTURE);
      return {
        characterId: body.characterId,
        created: true,
        version: head.version,
        dataEpoch: head.data_epoch,
        mapId: head.map_id as PlayMapId,
        summary: summaryOf(this.db, session.userId, body.characterId, head),
      };
    });
  }

  open(auth: Auth, session: Session, characterId: string, body: OpenCharacterRequest): OpenCharacterResult {
    if (!SESSION_RE.test(body.sessionId)) throw validationFailed('sessionId 格式不对');
    if (body.takeover !== undefined && typeof body.takeover !== 'boolean') throw validationFailed('takeover 必须是布尔值');
    const nowMs = this.nowMs();
    const nowIso = nowIsoAt(nowMs);
    return this.db.tx(() => {
      auth.assertCurrent(session);
      auth.assertCharacterAccess(session, characterId);
      const head = requireActiveHead(this.db, session.userId, characterId);
      const existingSession = writerSessionRow(this.db, session.userId, characterId, body.sessionId);
      let writerEpoch = head.writer_epoch;
      const sameCurrent = head.writer_session_id === body.sessionId && existingSession?.active === 1 && existingSession.writer_epoch === head.writer_epoch;
      if (!sameCurrent) {
        const holder = head.writer_session_id
          ? writerSessionRow(this.db, session.userId, characterId, head.writer_session_id)
          : undefined;
        const lastSeenMs = holder ? Date.parse(holder.last_seen_at) : NaN;
        const holderFresh = Number.isFinite(lastSeenMs) && nowMs - lastSeenMs <= DEVICE_ACTIVE_WINDOW_MS;
        const holderActive = Boolean(
          holder && holder.active === 1 && holder.writer_epoch === head.writer_epoch && holder.session_id !== body.sessionId && holderFresh,
        );
        if (holderActive && body.takeover !== true) {
          const sameDevice = Boolean(holder!.device_id && holder!.device_id === session.deviceId);
          throw new AppError(
            'TAKEOVER_REQUIRED',
            409,
            sameDevice ? '这个角色正在当前设备的另一个标签页写入，需要明确接管才能继续' : '这个角色正在另一台设备上玩，需要明确接管才能继续',
            {
              characterId,
              writerEpoch: head.writer_epoch,
              current: true,
              sameDevice,
              otherDeviceLabel: sameDevice ? '当前设备的另一个标签页' : (holder!.device_label || '另一台设备'),
              otherDeviceLastSeenAt: holder!.last_seen_at,
            },
          );
        }
        writerEpoch = head.writer_epoch + 1;
        this.db.raw
          .prepare('UPDATE character_writer_sessions SET active = 0, closed_at = ? WHERE user_id = ? AND character_id = ? AND active = 1')
          .run(nowIso, session.userId, characterId);
        this.db.raw
          .prepare(
            `INSERT INTO character_writer_sessions (user_id, character_id, session_id, writer_epoch, active, created_at, last_seen_at, closed_at, device_id, device_label)
             VALUES (?, ?, ?, ?, 1, ?, ?, NULL, ?, ?)
             ON CONFLICT(user_id, character_id, session_id) DO UPDATE SET
               writer_epoch = excluded.writer_epoch,
               active = 1,
               last_seen_at = excluded.last_seen_at,
               closed_at = NULL,
               device_id = excluded.device_id,
               device_label = excluded.device_label`,
          )
          .run(session.userId, characterId, body.sessionId, writerEpoch, nowIso, nowIso, session.deviceId, session.deviceLabel);
        this.db.raw
          .prepare('UPDATE character_heads SET writer_epoch = ?, writer_session_id = ?, updated_at = ? WHERE user_id = ? AND character_id = ?')
          .run(writerEpoch, body.sessionId, nowIso, session.userId, characterId);
      } else {
        this.db.raw
          .prepare('UPDATE character_writer_sessions SET last_seen_at = ?, device_id = ?, device_label = ? WHERE user_id = ? AND character_id = ? AND session_id = ?')
          .run(nowIso, session.deviceId, session.deviceLabel, session.userId, characterId, body.sessionId);
      }
      const updatedHead = requireActiveHead(this.db, session.userId, characterId);
      const mapId = isPlayMapId(updatedHead.map_id) ? updatedHead.map_id : 'home';
      const { view } = mapViewFor(this.db, session.userId, characterId, mapId, nowMs);
      return {
        sessionId: body.sessionId,
        writerEpoch,
        dataEpoch: updatedHead.data_epoch,
        version: updatedHead.version,
        mapId,
        view,
        pendingReceipts: recentReceipts(this.db, session.userId, characterId, updatedHead),
        serverTimeMs: nowMs,
      };
    });
  }

  getMap(auth: Auth, session: Session, characterId: string, mapIdRaw: string, albumPage?: { cursor?: string | null; limit?: number }): GetCharacterMapResult {
    auth.assertCurrent(session);
    auth.assertCharacterAccess(session, characterId);
    if (!isPlayMapId(mapIdRaw)) throw new AppError('MAP_NOT_FOUND', 404, '找不到这个地图', { mapId: mapIdRaw });
    const registration = mapRegistration(mapIdRaw);
    if (!registration) throw new AppError('MAP_NOT_FOUND', 404, '找不到这个地图', { mapId: mapIdRaw });
    if (mapIdRaw === 'album' && albumPage?.cursor) {
      if (!decodeAlbumCursor(albumPage.cursor)) throw validationFailed('相册游标不合法');
    }
    const nowMs = this.nowMs();
    const { view, head, domainVersion } = mapViewFor(this.db, session.userId, characterId, mapIdRaw, nowMs, albumPage);
    const prepTicket = issuePrepTicket(this.db, session.userId, characterId, mapIdRaw, nowMs);
    return {
      characterId,
      mapId: mapIdRaw,
      version: head.version,
      dataEpoch: head.data_epoch,
      domainVersion,
      view,
      deleted: false,
      prepTicket,
      serverTimeMs: nowMs,
    };
  }

  getAlbum(auth: Auth, session: Session, characterId: string, cursor: string | undefined, limit: number | undefined): GetCharacterAlbumResult {
    auth.assertCurrent(session);
    auth.assertCharacterAccess(session, characterId);
    if (cursor && !decodeAlbumCursor(cursor)) throw validationFailed('相册游标不合法');
    const head = requireActiveHead(this.db, session.userId, characterId);
    const bundle = loadBundle(this.db, session.userId, characterId);
    const page = pageAlbumIndex(bundle.profiles[0]?.album, cursor, limit);
    return { characterId, items: page.items, total: page.total, nextCursor: page.nextCursor, version: head.version };
  }

  getChanges(
    auth: Auth,
    session: Session,
    characterId: string,
    query: { knownVersion?: string; domains?: string; prepareMapId?: string },
    rawHeaders?: HeaderSource,
  ): GetCharacterChangesResult {
    auth.assertCurrent(session);
    auth.assertCharacterAccess(session, characterId);
    // 任一写入会话头存在即按游戏内重连处理，严格解析三头；三头均不存在时保持只读查询。
    const hasSessionHeader =
      rawHeaders !== undefined &&
      Object.entries(rawHeaders).some(([key, value]) => {
        if (value === undefined) return false;
        const lower = key.toLowerCase();
        return lower === PLAY_SESSION_HEADER || lower === WRITER_EPOCH_HEADER || lower === DATA_EPOCH_HEADER;
      });
    const sessionHeaders =
      hasSessionHeader && rawHeaders !== undefined ? parseBusinessHeaders(rawHeaders) : undefined;
    let knownVersion = 0;
    if (query.knownVersion !== undefined && query.knownVersion !== '') {
      if (!/^\d+$/.test(query.knownVersion)) throw validationFailed('knownVersion 必须是整数');
      knownVersion = Number(query.knownVersion);
      if (!Number.isSafeInteger(knownVersion)) throw validationFailed('knownVersion 不合法');
    }
    let filtered: Set<PlayDomainKey> | null = null;
    if (query.domains !== undefined && query.domains !== '') {
      const parts = query.domains.split(',').map((d) => d.trim()).filter(Boolean);
      if (!parts.length || parts.length > 32) throw validationFailed('domains 不合法');
      filtered = new Set<PlayDomainKey>();
      for (const part of parts) {
        if (part === 'core') {
          filtered.add('core');
          continue;
        }
        const registration = listMapRegistrations().find((m) => m.domainKey === part);
        if (!registration) throw validationFailed(`未知域 ${part}`);
        filtered.add(registration.domainKey);
      }
    }
    const nowMs = this.nowMs();
    const head = readHead(this.db, session.userId, characterId);
    const saveRow = readSaveMirror(this.db, session.userId, characterId);
    if (!head) throw new AppError('NOT_FOUND', 404, '云端找不到这个角色', { resource: 'character' });
    if (head.deleted_at) {
      return {
        characterId,
        version: head.version,
        dataEpoch: head.data_epoch,
        mapId: isPlayMapId(head.map_id) ? head.map_id : 'home',
        deleted: true,
        changed: [],
        serverTimeMs: nowMs,
      };
    }
    if (!saveRow || saveRow.deleted_at) {
      return {
        characterId,
        version: head.version,
        dataEpoch: head.data_epoch,
        mapId: isPlayMapId(head.map_id) ? head.map_id : 'home',
        deleted: true,
        changed: [],
        serverTimeMs: nowMs,
      };
    }
    // 非删除角色：加载投影与签发预备票前校验标签页写入会话、writerEpoch 与 dataEpoch，并刷新活跃时间。
    if (sessionHeaders) {
      assertWriter(
        this.db,
        head,
        sessionHeaders.playSessionId,
        sessionHeaders.writerEpoch,
        sessionHeaders.dataEpoch,
      );
      this.db.raw
        .prepare('UPDATE character_writer_sessions SET last_seen_at = ? WHERE user_id = ? AND character_id = ? AND session_id = ?')
        .run(nowIsoAt(nowMs), session.userId, characterId, sessionHeaders.playSessionId);
    }
    const rows = readDomainRows(this.db, session.userId, characterId);
    const pendingRows = rows.filter((row) => {
      if (row.last_changed_version <= knownVersion) return false;
      return !filtered || filtered.has(row.domain_key as PlayDomainKey);
    });
    const changed: PlayDomainDeltaDto[] = [];
    if (pendingRows.length > 0) {
      const bundle = loadBundle(this.db, session.userId, characterId);
      const mapId = isPlayMapId(head.map_id) ? head.map_id : 'home';
      for (const row of pendingRows) {
        const domainKey = row.domain_key as PlayDomainKey;
        const view = buildDomainDeltaView(bundle, domainKey, mapId);
        changed.push({
          domainKey,
          mapId: row.map_id === '*' ? '*' : (row.map_id as PlayMapId),
          version: row.domain_version,
          deleted: false,
          // 已通过会话/写入代次/数据代次校验；只有核心域差量带 inventory。
          view: withFashionInventoryProjection(this.db, session.userId, characterId, nowMs, view),
        });
      }
    }
    let prepTicket: string | undefined;
    if (query.prepareMapId !== undefined && query.prepareMapId !== '') {
      if (!isPlayMapId(query.prepareMapId) || !mapRegistration(query.prepareMapId)) {
        throw new AppError('MAP_NOT_FOUND', 404, '找不到这个地图', { mapId: query.prepareMapId });
      }
      prepTicket = issuePrepTicket(this.db, session.userId, characterId, query.prepareMapId, nowMs);
    }
    return {
      characterId,
      version: head.version,
      dataEpoch: head.data_epoch,
      mapId: isPlayMapId(head.map_id) ? head.map_id : 'home',
      deleted: false,
      changed,
      ...(prepTicket ? { prepTicket } : {}),
      serverTimeMs: nowMs,
    };
  }

  submitActions(auth: Auth, session: Session, characterId: string, body: SubmitActionsRequest): SubmitActionsResult {
    if (!SESSION_RE.test(body.sessionId)) throw validationFailed('sessionId 格式不对');
    if (!ID_RE.test(body.batchId ?? '')) throw validationFailed('batchId 格式不对');
    if (!Number.isSafeInteger(body.writerEpoch) || body.writerEpoch < 0) throw validationFailed('writerEpoch 不合法');
    if (!Number.isSafeInteger(body.dataEpoch) || body.dataEpoch < 1) throw validationFailed('dataEpoch 不合法');
    if (!Number.isSafeInteger(body.version) || body.version < 1) throw validationFailed('version 不合法');
    if (!Array.isArray(body.actions) || body.actions.length < 1) throw validationFailed('actions 不能为空');
    if (body.actions.length > PLAY_BATCH_MAX_ACTIONS) {
      throw new AppError('BATCH_TOO_LARGE', 413, `一批最多 ${PLAY_BATCH_MAX_ACTIONS} 个动作`);
    }
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > PLAY_BATCH_MAX_BYTES) {
      throw new AppError('BATCH_TOO_LARGE', 413, '这一批动作超过 64 KiB，请拆成更小的批次');
    }
    const nowMs = this.nowMs();
    const nowIso = nowIsoAt(nowMs);
    return this.db.tx((): SubmitActionsResult => {
      auth.assertCurrent(session);
      auth.assertCharacterAccess(session, characterId);
      const head = requireActiveHead(this.db, session.userId, characterId);
      assertWriter(this.db, head, body.sessionId, body.writerEpoch, body.dataEpoch);
      this.db.raw
        .prepare('UPDATE character_writer_sessions SET last_seen_at = ? WHERE user_id = ? AND character_id = ? AND session_id = ?')
        .run(nowIso, session.userId, characterId, body.sessionId);

      // 先在内存里解析每个信封；能识别 opId 的坏动作只拒绝该项，缺 opId 的整批 400。
      interface ParsedItem {
        index: number;
        opId: string;
        payloadHash: string;
        envelope?: PlayActionEnvelopeShape;
        parseReason?: string;
      }
      const parsed: ParsedItem[] = [];
      const seenOpIds = new Set<string>();
      for (let i = 0; i < body.actions.length; i += 1) {
        const raw = body.actions[i] as unknown;
        try {
          const envelope = assertEnvelopeShape(raw, i);
          if (!isPlayMapId(envelope.mapId)) throw new PlayActionRejected('wrong_map', 'unknown map');
          if (seenOpIds.has(envelope.opId)) {
            throw new AppError('OP_ID_REUSED', 409, '同一批动作里出现了重复的 opId', { opId: envelope.opId });
          }
          seenOpIds.add(envelope.opId);
          parsed.push({ index: i, opId: envelope.opId, envelope, payloadHash: actionPayloadHash(envelope) });
        } catch (e) {
          if (e instanceof AppError) throw e;
          const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
          const maybeOpId = rawObj && typeof rawObj.opId === 'string' && ID_RE.test(rawObj.opId) ? rawObj.opId : undefined;
          if (!maybeOpId) {
            throw new AppError('INVALID_ACTION', 400, '动作缺少合法的 opId 或信封字段', { index: i });
          }
          if (seenOpIds.has(maybeOpId)) {
            throw new AppError('OP_ID_REUSED', 409, '同一批动作里出现了重复的 opId', { opId: maybeOpId });
          }
          seenOpIds.add(maybeOpId);
          const reason = e instanceof PlayActionRejected ? e.reason : 'invalid_action';
          parsed.push({
            index: i,
            opId: maybeOpId,
            payloadHash: rawActionPayloadHash(raw),
            parseReason: reason,
          });
        }
      }

      // 幂等预检：同 opId 同内容返回历史结果；同 opId 不同内容整批 409（在任何写入前拒绝）。
      const existingMap = new Map<string, { status: 'applied' | 'rejected'; reason: string | null; result_version: number }>();
      let hasNewItem = false;
      for (const item of parsed) {
        const prev = this.db.raw
          .prepare(
            `SELECT payload_hash, status, reason, result_version
             FROM action_receipts WHERE user_id = ? AND character_id = ? AND data_epoch = ? AND op_id = ?`,
          )
          .get(session.userId, characterId, head.data_epoch, item.opId) as
          | { payload_hash: string; status: 'applied' | 'rejected'; reason: string | null; result_version: number }
          | undefined;
        if (!prev) {
          hasNewItem = true;
          continue;
        }
        if (prev.payload_hash !== item.payloadHash) {
          throw new AppError('OP_ID_REUSED', 409, '同一个 opId 带了不同的业务内容', { opId: item.opId });
        }
        existingMap.set(item.opId, prev);
      }

      const currentMapId: PlayMapId = isPlayMapId(head.map_id) ? head.map_id : 'home';
      if (!hasNewItem) {
        const results: PlayActionResultDto[] = parsed.map((item) => {
          const prev = existingMap.get(item.opId)!;
          return {
            opId: item.opId,
            status: prev.status,
            ...(prev.reason ? { reason: prev.reason as PlayActionResultDto['reason'] } : {}),
            replayed: true,
            version: prev.result_version,
          };
        });
        return {
          version: head.version,
          dataEpoch: head.data_epoch,
          mapId: currentMapId,
          results,
          delta: { version: head.version, dataEpoch: head.data_epoch, mapId: currentMapId, domains: [] },
        };
      }

      assertVersion(head, body.version);
      let bundle = loadBundle(this.db, session.userId, characterId);
      let workingVersion = head.version;
      const statusByOp = new Map<string, 'applied' | 'rejected'>();
      for (const [opId, prev] of existingMap) statusByOp.set(opId, prev.status);
      const resultsByIndex = new Map<number, PlayActionResultDto>();
      const touchedDomains = new Set<PlayDomainKey>();

      const priorStatus = (opId: string): 'applied' | 'rejected' | 'missing' => {
        if (statusByOp.has(opId)) return statusByOp.get(opId)!;
        const prev = this.db.raw
          .prepare('SELECT status FROM action_receipts WHERE user_id = ? AND character_id = ? AND data_epoch = ? AND op_id = ?')
          .get(session.userId, characterId, head.data_epoch, opId) as { status: 'applied' | 'rejected' } | undefined;
        if (prev) {
          statusByOp.set(opId, prev.status);
          return prev.status;
        }
        return 'missing';
      };

      const recordReceipt = (
        opId: string,
        sequence: number,
        mapId: string,
        payloadHash: string,
        status: 'applied' | 'rejected',
        reason: string | null,
        resultVersion: number,
      ): void => {
        this.db.raw
          .prepare(
            `INSERT INTO action_receipts
               (user_id, character_id, data_epoch, op_id, batch_id, sequence, map_id, payload_hash, status, reason, result_version, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(session.userId, characterId, head.data_epoch, opId, body.batchId, sequence, mapId, payloadHash, status, reason, resultVersion, nowIso);
      };

      for (const item of parsed) {
        const opId = item.opId;
        const existing = existingMap.get(opId);
        if (existing) {
          resultsByIndex.set(item.index, {
            opId,
            status: existing.status,
            ...(existing.reason ? { reason: existing.reason as PlayActionResultDto['reason'] } : {}),
            replayed: true,
            version: existing.result_version,
          });
          statusByOp.set(opId, existing.status);
          continue;
        }
        const rejectItem = (
          reason: import('../../../shared/save/playProtocol.ts').PlayActionRejectReason,
          sequence = 1,
          mapId = head.map_id,
          payloadHash = item.payloadHash,
        ): void => {
          resultsByIndex.set(item.index, { opId, status: 'rejected', reason });
          statusByOp.set(opId, 'rejected');
          recordReceipt(opId, sequence, mapId, payloadHash, 'rejected', reason, workingVersion);
        };
        if (item.parseReason || !item.envelope) {
          rejectItem((item.parseReason ?? 'invalid_action') as import('../../../shared/save/playProtocol.ts').PlayActionRejectReason, 1, head.map_id, item.payloadHash);
          continue;
        }
        const envelope = item.envelope;
        if (isCancelled(this.db, session.userId, characterId, opId)) {
          rejectItem('cancelled', envelope.sequence, envelope.mapId, item.payloadHash);
          continue;
        }
        const depFailed = envelope.dependsOn.some((dep) => priorStatus(dep) !== 'applied');
        if (depFailed) {
          rejectItem('dependency_failed', envelope.sequence, envelope.mapId, item.payloadHash);
          continue;
        }
        if (envelope.mapId !== head.map_id) {
          rejectItem('wrong_map', envelope.sequence, envelope.mapId, item.payloadHash);
          continue;
        }
        const snapshot = structuredClone(bundle);
        const versionBefore = workingVersion;
        try {
          applyPlayAction(bundle, envelope.action, envelope.mapId, nowMs, { db: this.db, userId: session.userId });
          const pngRefs = photoRefsOf((bundle.profiles[0] ?? {}) as Record<string, unknown>);
          if (pngRefs.length > 0) {
            const stmt = this.db.raw.prepare('SELECT bytes FROM photos WHERE user_id = ? AND character_id = ? AND sha256 = ?');
            const checked = new Set<string>();
            for (const ref of pngRefs) {
              const key = `${ref.sha256}:${ref.bytes}`;
              if (checked.has(key)) continue;
              checked.add(key);
              const row = stmt.get(session.userId, characterId, ref.sha256) as { bytes: number } | undefined;
              if (!row) throw new PlayActionRejected('not_owned', 'photo image is not uploaded for this character');
              if (Number(row.bytes) !== Number(ref.bytes)) {
                throw new PlayActionRejected('not_owned', 'photo image byte size does not match');
              }
            }
          }
          const validation = validateSaveBundle(bundle);
          if (!validation.ok) throw new PlayActionRejected('invalid_state', validation.errors[0] ?? 'action produced invalid state');
          const profileRevision = bundle.profiles[0]?.profile;
          if (profileRevision && typeof profileRevision === 'object') (profileRevision as Record<string, unknown>).revision = workingVersion + 1;
          workingVersion += 1;
          const domains = domainsForAction(envelope.action.type);
          for (const d of domains) touchedDomains.add(d);
          recordReceipt(opId, envelope.sequence, envelope.mapId, item.payloadHash, 'applied', null, workingVersion);
          resultsByIndex.set(item.index, { opId, status: 'applied', version: workingVersion });
          statusByOp.set(opId, 'applied');
        } catch (e) {
          bundle = snapshot;
          workingVersion = versionBefore;
          const reason = e instanceof PlayActionRejected ? e.reason : 'invalid_state';
          rejectItem(reason, envelope.sequence, envelope.mapId, item.payloadHash);
        }
      }

      let updatedHead = head;
      if (workingVersion > head.version) {
        updatedHead = writeCharacterBundleInTx(this.db, session.userId, characterId, bundle, {
          version: workingVersion,
          dataEpoch: head.data_epoch,
          nowIso,
        });
      }
      const results = body.actions.map((_, i) => {
        const result = resultsByIndex.get(i);
        if (!result) throw new AppError('TEMPORARY_UNAVAILABLE', 500, '动作结果暂时无法生成');
        return result;
      });
      const delta = withFashionDeltaProjection(
        this.db,
        session.userId,
        characterId,
        nowMs,
        deltaOf(this.db, session.userId, characterId, bundle, updatedHead, touchedDomains),
      );
      return {
        version: updatedHead.version,
        dataEpoch: updatedHead.data_epoch,
        mapId: isPlayMapId(updatedHead.map_id) ? updatedHead.map_id : 'home',
        results,
        delta,
      };
    });
  }

  queryReceipts(auth: Auth, session: Session, characterId: string, body: PlayReceiptQueryRequest): PlayReceiptQueryResult {
    auth.assertCurrent(session);
    auth.assertCharacterAccess(session, characterId);
    if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > PLAY_RECEIPT_QUERY_MAX_IDS) {
      throw validationFailed(`一次最多查询 ${PLAY_RECEIPT_QUERY_MAX_IDS} 个回执`);
    }
    for (const id of body.ids) if (typeof id !== 'string' || !ID_RE.test(id)) throw validationFailed('回执 ID 格式不对');
    const head = requireActiveHead(this.db, session.userId, characterId);
    return queryReceipts(this.db, session.userId, characterId, body.ids, head);
  }

  cancelReceipt(auth: Auth, session: Session, characterId: string, body: PlayReceiptCancelRequest): PlayReceiptCancelResult {
    auth.assertCurrent(session);
    if (typeof body.id !== 'string' || !ID_RE.test(body.id)) throw validationFailed('回执 ID 格式不对');
    if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 120)) throw validationFailed('撤销原因太长');
    const nowIso = nowIsoAt(this.nowMs());
    return this.db.tx(() => {
      auth.assertCurrent(session);
      auth.assertCharacterAccess(session, characterId);
      const head = requireActiveHead(this.db, session.userId, characterId);
      if (body.sessionId !== undefined || body.writerEpoch !== undefined) {
        if (typeof body.sessionId !== 'string' || typeof body.writerEpoch !== 'number') throw validationFailed('取消请求的会话字段不完整');
        assertWriter(this.db, head, body.sessionId, body.writerEpoch);
      }
      return cancelReceipt(this.db, session.userId, characterId, body.id, body.reason ?? null, nowIso);
    });
  }

  transition(auth: Auth, session: Session, characterId: string, body: TransitionRequest): TransitionResult {
    if (!ID_RE.test(body.transitionId ?? '')) throw validationFailed('transitionId 格式不对');
    if (!SESSION_RE.test(body.sessionId ?? '')) throw validationFailed('sessionId 格式不对');
    if (!isPlayMapId(body.fromMapId) || !isPlayMapId(body.toMapId)) throw validationFailed('地图键不合法');
    if (typeof body.portalId !== 'string' || !ID_RE.test(body.portalId)) throw validationFailed('出口编号格式不对');
    if (typeof body.prepTicket !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(body.prepTicket)) throw validationFailed('准备票据格式不对');
    if (!Number.isSafeInteger(body.writerEpoch) || body.writerEpoch < 0) throw validationFailed('writerEpoch 不合法');
    if (!Number.isSafeInteger(body.dataEpoch) || body.dataEpoch < 1) throw validationFailed('dataEpoch 不合法');
    if (!Number.isSafeInteger(body.version) || body.version < 1) throw validationFailed('version 不合法');
    const nowMs = this.nowMs();
    const nowIso = nowIsoAt(nowMs);
    const payloadHash = sha256(stableStringify({
      fromMapId: body.fromMapId,
      toMapId: body.toMapId,
      portalId: body.portalId,
      prepTicket: body.prepTicket,
      version: body.version,
      dataEpoch: body.dataEpoch,
    }));
    const outcome = this.db.tx((): TransitionResult | { error: AppError } => {
      auth.assertCurrent(session);
      auth.assertCharacterAccess(session, characterId);
      const head = requireActiveHead(this.db, session.userId, characterId);
      assertWriter(this.db, head, body.sessionId, body.writerEpoch, body.dataEpoch);
      this.db.raw
        .prepare('UPDATE character_writer_sessions SET last_seen_at = ? WHERE user_id = ? AND character_id = ? AND session_id = ?')
        .run(nowIso, session.userId, characterId, body.sessionId);
      const existing = this.db.raw
        .prepare(
          `SELECT payload_hash, status, reason, result_json FROM character_transitions
           WHERE user_id = ? AND character_id = ? AND transition_id = ?`,
        )
        .get(session.userId, characterId, body.transitionId) as
        | { payload_hash: string; status: 'applied' | 'rejected'; reason: string | null; result_json: string | null }
        | undefined;
      if (existing) {
        if (existing.payload_hash !== payloadHash) {
          throw new AppError('REQUEST_ID_REUSED', 409, '同一个切图编号带了不同内容', { transitionId: body.transitionId });
        }
        if (existing.status === 'applied' && existing.result_json) {
          const saved = JSON.parse(existing.result_json) as TransitionResult;
          // 历史回执只存基础投影；重放仍在当前服务器时间与当前角色权威表上补时尚库存投影。
          return {
            ...saved,
            replayed: true,
            view: withFashionInventoryProjection(this.db, session.userId, characterId, nowMs, saved.view),
            delta: withFashionDeltaProjection(this.db, session.userId, characterId, nowMs, saved.delta),
          };
        }
        return { error: new AppError('TRANSITION_INVALID', 409, '这次切图已被拒绝', { reason: existing.reason ?? 'rejected' }) };
      }
      assertVersion(head, body.version);
      if (isCancelled(this.db, session.userId, characterId, body.transitionId)) {
        return { error: new AppError('TRANSITION_CANCELLED', 409, '这次切图已取消，不会再生效') };
      }
      const rejectTransition = (message: string, details?: Record<string, unknown>): { error: AppError } => {
        this.db.raw
          .prepare(
            `INSERT INTO character_transitions
               (user_id, character_id, transition_id, payload_hash, status, reason, from_map, to_map, portal_id, result_version, data_epoch, result_json, created_at)
             VALUES (?, ?, ?, ?, 'rejected', 'transition_invalid', ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(session.userId, characterId, body.transitionId, payloadHash, body.fromMapId, body.toMapId, body.portalId, workingVersionForReceipt(head), head.data_epoch, nowIso);
        return { error: new AppError('TRANSITION_INVALID', 409, message, details) };
      };
      if (body.fromMapId !== head.map_id) return rejectTransition('你已经不在出发地图', { mapId: head.map_id });
      const fromReg = mapRegistration(body.fromMapId);
      const toReg = mapRegistration(body.toMapId);
      if (!fromReg || !toReg || !fromReg.traversable || !toReg.traversable) {
        return rejectTransition('这个地图不能通过门户切换', { fromMapId: body.fromMapId, toMapId: body.toMapId });
      }
      if (body.fromMapId === body.toMapId || !findLegalPortal(body.fromMapId, body.portalId) || !isPortalPair(body.fromMapId, body.portalId, body.toMapId)) {
        return rejectTransition('出口和目标地图不合法', { portalId: body.portalId });
      }
      const ticket = verifyPrepTicket(this.db, session.userId, characterId, body.toMapId, body.prepTicket, nowMs);
      if (!ticket.ok) return rejectTransition('目标地图尚未准备就绪或票据已失效', { reason: ticket.reason });
      const bundle = loadBundle(this.db, session.userId, characterId);
      const content = gameContent();
      const pb = bundle.profiles[0];
      if (!pb || !isRecord(pb.profile) || !isRecord(pb.progress) || !Array.isArray(pb.quests)) {
        return rejectTransition('角色正文暂时无法读取');
      }
      const profile = pb.profile;
      const progress = pb.progress;
      profile.lastScene = body.toMapId;
      profile.updatedAt = nowMs;
      if (!isRecord(progress.visited)) progress.visited = {};
      applyEvent(pb, { type: 'visit', scene: body.toMapId }, content, nowMs);
      const visited = progress.visited as Record<string, number>;
      visited[body.toMapId] = Math.min(1_000_000_000, Number(visited[body.toMapId]) || 0);
      settle(pb, content, nowMs);
      const nextVersion = head.version + 1;
      profile.revision = nextVersion;
      const updatedHead = writeCharacterBundleInTx(this.db, session.userId, characterId, bundle, {
        version: nextVersion,
        dataEpoch: head.data_epoch,
        nowIso,
      });
      consumePrepTicket(this.db, body.prepTicket, body.transitionId);
      const touchedDomains = new Set<PlayDomainKey>(['core', toReg.domainKey]);
      // 回执只保存基础投影（不落盘时尚派生字段）；返回与重放都经共享入口按当前服务器时间补全。
      const baseResult: TransitionResult = {
        transitionId: body.transitionId,
        replayed: false,
        applied: true,
        version: updatedHead.version,
        dataEpoch: updatedHead.data_epoch,
        mapId: body.toMapId,
        fromMapId: body.fromMapId,
        view: buildPlayView(bundle, body.toMapId),
        delta: deltaOf(this.db, session.userId, characterId, bundle, updatedHead, touchedDomains),
      };
      const result: TransitionResult = {
        ...baseResult,
        view: withFashionInventoryProjection(this.db, session.userId, characterId, nowMs, baseResult.view),
        delta: withFashionDeltaProjection(this.db, session.userId, characterId, nowMs, baseResult.delta),
      };
      const resultJson = JSON.stringify(baseResult);
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_TRANSITION_RESULT_BYTES) {
        // 结果合同有界；正常地图视图远低于上限。超出说明投影失控，整笔回滚而不是截断。
        throw new AppError('TEMPORARY_UNAVAILABLE', 500, '目标地图投影过大');
      }
      this.db.raw
        .prepare(
          `INSERT INTO character_transitions
             (user_id, character_id, transition_id, payload_hash, status, reason, from_map, to_map, portal_id, result_version, data_epoch, result_json, created_at)
           VALUES (?, ?, ?, ?, 'applied', NULL, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(session.userId, characterId, body.transitionId, payloadHash, body.fromMapId, body.toMapId, body.portalId, updatedHead.version, updatedHead.data_epoch, resultJson, nowIso);
      return result;
    });
    if ('error' in outcome) throw outcome.error;
    return outcome;
  }

  close(auth: Auth, session: Session, characterId: string, body: CloseCharacterRequest): CloseCharacterResult {
    if (!SESSION_RE.test(body.sessionId ?? '')) throw validationFailed('sessionId 格式不对');
    if (!Number.isSafeInteger(body.writerEpoch) || body.writerEpoch < 0) throw validationFailed('writerEpoch 不合法');
    const nowIso = nowIsoAt(this.nowMs());
    return this.db.tx(() => {
      auth.assertCurrent(session);
      auth.assertCharacterAccess(session, characterId);
      const head = requireActiveHead(this.db, session.userId, characterId);
      // 只释放本人的当前写入资格；迟到关闭不释放其他标签页。
      if (head.writer_session_id !== body.sessionId || head.writer_epoch !== body.writerEpoch) {
        return { closed: false, sessionId: body.sessionId };
      }
      const result = this.db.raw
        .prepare(
          `UPDATE character_writer_sessions SET active = 0, closed_at = ?, last_seen_at = ?
           WHERE user_id = ? AND character_id = ? AND session_id = ? AND writer_epoch = ? AND active = 1`,
        )
        .run(nowIso, nowIso, session.userId, characterId, body.sessionId, body.writerEpoch);
      if (Number(result.changes) !== 1) return { closed: false, sessionId: body.sessionId };
      this.db.raw
        .prepare('UPDATE character_heads SET writer_session_id = NULL, updated_at = ? WHERE user_id = ? AND character_id = ? AND writer_session_id = ? AND writer_epoch = ?')
        .run(nowIso, session.userId, characterId, body.sessionId, body.writerEpoch);
      return { closed: true, sessionId: body.sessionId };
    });
  }

  deleteCharacter(auth: Auth, session: Session, characterId: string, body: DeleteCharacterRequest): DeleteCharacterResult {
    if (typeof body.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(body.requestId)) throw validationFailed('requestId 格式不对');
    if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1) throw validationFailed('expectedVersion 不合法');
    const nowMs = this.nowMs();
    const nowIso = nowIsoAt(nowMs);
    const payloadHash = sha256(`delete:${body.expectedVersion}`);
    return this.db.tx(() => {
      auth.assertCurrent(session);
      auth.assertCharacterAccess(session, characterId);
      const head = readHead(this.db, session.userId, characterId);
      if (!head) throw new AppError('NOT_FOUND', 404, '云端找不到这个角色', { resource: 'character' });
      const prev = this.db.raw
        .prepare('SELECT payload_hash, result_revision FROM save_requests WHERE user_id = ? AND character_id = ? AND request_id = ?')
        .get(session.userId, characterId, body.requestId) as { payload_hash: string; result_revision: number } | undefined;
      if (prev) {
        if (prev.payload_hash !== payloadHash) throw new AppError('REQUEST_ID_REUSED', 409, '这个删除请求编号带了不同内容');
        return { deleted: true as const, version: prev.result_revision, dataEpoch: head.data_epoch };
      }
      if (head.deleted_at) throw new AppError('NOT_FOUND', 404, '云端找不到这个角色', { resource: 'character' });
      if (body.expectedVersion !== head.version) {
        throw new AppError('VERSION_CONFLICT', 409, '角色版本已更新，删除前请先核对', { version: head.version, dataEpoch: head.data_epoch });
      }
      const row = readSaveMirror(this.db, session.userId, characterId);
      if (row?.save_json) {
        const id = `b_${randomBytes(12).toString('hex')}`;
        this.db.raw
          .prepare('INSERT INTO save_backups (id, user_id, character_id, server_revision, reason, save_json, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, session.userId, characterId, head.version, 'delete', row.save_json, Buffer.byteLength(row.save_json, 'utf8'), nowIso);
        try {
          const bundle = JSON.parse(row.save_json) as PlayBundleRoot;
          const insert = this.db.raw.prepare('INSERT OR IGNORE INTO photo_refs (user_id, character_id, sha256, ref_kind, ref_id) VALUES (?, ?, ?, ?, ?)');
          for (const ref of photoRefsOf(bundle.profiles[0] as Record<string, unknown>)) {
            insert.run(session.userId, characterId, ref.sha256, 'backup', id);
          }
        } catch {
          /* 备份正文已保留，照片引用只能尽力 */
        }
      }
      const nextVersion = head.version + 1;
      const nextEpoch = head.data_epoch + 1;
      markCharacterDeletedInTx(this.db, session.userId, characterId, nextVersion, nextEpoch, nowIso);
      // 50 号：它的天气祈愿、当日次数、回执和户外环境记录不在存档里，跟着删除在同一事务里清掉
      forgetWeatherWorld(this.db, session.userId, characterId);
      this.db.raw
        .prepare(
          `INSERT INTO save_requests (user_id, character_id, request_id, generation, payload_hash, result_revision, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(session.userId, characterId, body.requestId, session.generation, payloadHash, nextVersion, nowIso, new Date(nowMs + 24 * 3600_000).toISOString());
      return { deleted: true as const, version: nextVersion, dataEpoch: nextEpoch };
    });
  }

  /** 相册图片单独上传/读取（归属当前账号角色；不经过整档接口）。 */
  uploadPhoto(auth: Auth, session: Session, characterId: string, sha256Expected: string, data: Buffer, kind: 'png' | 'thumbnail'): { sha256: string; bytes: number; created: boolean } {
    if (sha256(data) !== sha256Expected) throw new AppError('INVALID_PHOTO', 400, '图片内容和它的哈希对不上');
    if (data.length > MAX_PHOTO_BYTES) throw new AppError('SAVE_TOO_LARGE', 413, '照片太大');
    const info = inspectPng(data);
    if (!info || info.width > 4096 || info.height > 4096) throw new AppError('INVALID_PHOTO', 400, '这不是有效的 PNG 图片（或尺寸太大）');
    const created = this.db.tx(() => {
      auth.assertCurrent(session);
      auth.assertCharacterAccess(session, characterId);
      requireActiveHead(this.db, session.userId, characterId);
      const result = this.db.raw
        .prepare('INSERT OR IGNORE INTO photos (user_id, character_id, sha256, bytes, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(session.userId, characterId, sha256Expected, data.length, data, nowIsoAt(this.nowMs()));
      void kind;
      return Number(result.changes) === 1;
    });
    return { sha256: sha256Expected, bytes: data.length, created };
  }

  getPhoto(auth: Auth, session: Session, characterId: string, hash: string): Buffer {
    auth.assertCurrent(session);
    auth.assertCharacterAccess(session, characterId);
    requireActiveHead(this.db, session.userId, characterId);
    const row = this.db.raw
      .prepare('SELECT data FROM photos WHERE user_id = ? AND character_id = ? AND sha256 = ?')
      .get(session.userId, characterId, hash) as { data: Uint8Array } | undefined;
    if (!row) throw notFound('找不到这张照片的图片');
    return Buffer.from(row.data);
  }
}

function workingVersionForReceipt(head: CharacterHeadRow): number {
  return head.version;
}

// ───────────────────── 路由 ─────────────────────

const params = (extra: Record<string, unknown> = {}) => ({ type: 'object', additionalProperties: false, required: Object.keys(extra), properties: extra }) as const;
const CHAR_ID = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' } as const;
const MAP_ID = { type: 'string', pattern: '^[a-z_]{1,32}$' } as const;
const HASH = { type: 'string', pattern: '^[a-f0-9]{64}$' } as const;

const createSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['characterId', 'nickname', 'appearance', 'pet'],
  properties: {
    characterId: CHAR_ID,
    nickname: { type: 'string', minLength: 1, maxLength: 24 },
    appearance: {
      type: 'object',
      additionalProperties: false,
      required: ['skin', 'eyes'],
      properties: {
        skin: { type: 'string', enum: ['peach', 'cream', 'honey', 'cocoa'] },
        eyes: { type: 'string', enum: ['violet', 'brown', 'blue', 'green'] },
        bodyType: { type: 'string', enum: ['girl', 'boy'] },
      },
    },
    pet: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'name'],
      properties: {
        kind: { type: 'string', enum: ['cat', 'rabbit', 'dog', 'duck'] },
        name: { type: 'string', minLength: 1, maxLength: 24 },
        color: { type: 'string', maxLength: 24 },
      },
    },
    outfit: {
      type: 'object',
      additionalProperties: { type: 'string', maxLength: 40 },
      maxProperties: 16,
    },
    themeId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,32}$' },
  },
} as const;

const openSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sessionId'],
  properties: {
    sessionId: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,80}$' },
    takeover: { type: 'boolean' },
  },
} as const;

const actionsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sessionId', 'writerEpoch', 'dataEpoch', 'version', 'batchId', 'actions'],
  properties: {
    sessionId: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,80}$' },
    writerEpoch: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
    dataEpoch: { type: 'integer', minimum: 1, maximum: 1_000_000_000 },
    version: { type: 'integer', minimum: 1, maximum: 1_000_000_000 },
    batchId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
    actions: { type: 'array', items: { type: 'object' }, minItems: 1 },
  },
} as const;

const receiptQuerySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['ids'],
  properties: { ids: { type: 'array', items: { type: 'string', maxLength: 80 }, minItems: 1, maxItems: 32 } },
} as const;

const receiptCancelSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: { type: 'string', maxLength: 80 },
    sessionId: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,80}$' },
    writerEpoch: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
    reason: { type: 'string', maxLength: 120 },
  },
} as const;

const transitionSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['transitionId', 'sessionId', 'writerEpoch', 'dataEpoch', 'version', 'fromMapId', 'toMapId', 'portalId', 'prepTicket'],
  properties: {
    transitionId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
    sessionId: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,80}$' },
    writerEpoch: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
    dataEpoch: { type: 'integer', minimum: 1, maximum: 1_000_000_000 },
    version: { type: 'integer', minimum: 1, maximum: 1_000_000_000 },
    fromMapId: MAP_ID,
    toMapId: MAP_ID,
    portalId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
    prepTicket: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,96}$' },
  },
} as const;

const closeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sessionId', 'writerEpoch'],
  properties: {
    sessionId: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,80}$' },
    writerEpoch: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
  },
} as const;

const deleteSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['requestId', 'expectedVersion'],
  properties: {
    requestId: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,80}$' },
    expectedVersion: { type: 'integer', minimum: 1, maximum: 1_000_000_000 },
  },
} as const;

/** 69 号：角色建角、打开、按图读取、动作、回执、切图、关闭与删除。 */
export function playRoutes(app: FastifyInstance, auth: Auth, play: PlayService): void {
  app.get('/characters', async (request) => {
    const session = auth.require(request);
    return play.list(auth, session);
  });

  app.post<{ Body: CreateCharacterRequest }>(
    '/characters',
    { schema: { body: createSchema } },
    async (request) => {
      const session = auth.require(request);
      return play.create(auth, session, request.body);
    },
  );

  app.post<{ Params: { characterId: string }; Body: OpenCharacterRequest }>(
    '/characters/:characterId/open',
    { schema: { params: params({ characterId: CHAR_ID }), body: openSchema } },
    async (request) => {
      const session = auth.require(request);
      return play.open(auth, session, request.params.characterId, request.body);
    },
  );

  app.get<{ Params: { characterId: string; mapId: string }; Querystring: { cursor?: string; limit?: string } }>(
    '/characters/:characterId/maps/:mapId',
    {
      schema: {
        params: params({ characterId: CHAR_ID, mapId: MAP_ID }),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { cursor: { type: 'string', maxLength: 512 }, limit: { type: 'string', maxLength: 4 } },
        },
      },
    },
    async (request) => {
      const session = auth.require(request);
      const mapId = request.params.mapId;
      let limit: number | undefined;
      if (request.query.limit !== undefined) {
        if (!/^\d+$/.test(request.query.limit)) throw validationFailed('limit 不合法');
        limit = Number(request.query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw validationFailed('limit 需要在 1–50 之间');
      }
      if (request.query.cursor !== undefined && mapId !== 'album') throw validationFailed('只有相册地图使用相册游标');
      return play.getMap(auth, session, request.params.characterId, mapId, { cursor: request.query.cursor, limit });
    },
  );

  app.get<{ Params: { characterId: string }; Querystring: { cursor?: string; limit?: string } }>(
    '/characters/:characterId/album',
    {
      schema: {
        params: params({ characterId: CHAR_ID }),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { cursor: { type: 'string', maxLength: 512 }, limit: { type: 'string', maxLength: 4 } },
        },
      },
    },
    async (request) => {
      const session = auth.require(request);
      let limit: number | undefined;
      if (request.query.limit !== undefined) {
        if (!/^\d+$/.test(request.query.limit)) throw validationFailed('limit 不合法');
        limit = Number(request.query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw validationFailed('limit 需要在 1–50 之间');
      }
      return play.getAlbum(auth, session, request.params.characterId, request.query.cursor, limit);
    },
  );

  app.get<{ Params: { characterId: string }; Querystring: { knownVersion?: string; domains?: string; prepareMapId?: string } }>(
    '/characters/:characterId/changes',
    {
      schema: {
        params: params({ characterId: CHAR_ID }),
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            knownVersion: { type: 'string', maxLength: 20 },
            domains: { type: 'string', maxLength: 512 },
            prepareMapId: MAP_ID,
          },
        },
      },
    },
    async (request) => {
      const session = auth.require(request);
      return play.getChanges(auth, session, request.params.characterId, request.query, request.headers);
    },
  );

  app.post<{ Params: { characterId: string }; Body: SubmitActionsRequest }>(
    '/characters/:characterId/actions',
    {
      bodyLimit: PLAY_BATCH_MAX_BYTES + 4096,
      schema: { params: params({ characterId: CHAR_ID }), body: actionsSchema },
    },
    async (request) => {
      const session = auth.require(request);
      return play.submitActions(auth, session, request.params.characterId, request.body);
    },
  );

  app.post<{ Params: { characterId: string }; Body: PlayReceiptQueryRequest }>(
    '/characters/:characterId/receipts/query',
    { schema: { params: params({ characterId: CHAR_ID }), body: receiptQuerySchema } },
    async (request) => {
      const session = auth.require(request);
      return play.queryReceipts(auth, session, request.params.characterId, request.body);
    },
  );

  app.post<{ Params: { characterId: string }; Body: PlayReceiptCancelRequest }>(
    '/characters/:characterId/receipts/cancel',
    { schema: { params: params({ characterId: CHAR_ID }), body: receiptCancelSchema } },
    async (request) => {
      const session = auth.require(request);
      return play.cancelReceipt(auth, session, request.params.characterId, request.body);
    },
  );

  app.post<{ Params: { characterId: string }; Body: TransitionRequest }>(
    '/characters/:characterId/transition',
    {
      bodyLimit: 64 * 1024,
      schema: { params: params({ characterId: CHAR_ID }), body: transitionSchema },
    },
    async (request) => {
      const session = auth.require(request);
      return play.transition(auth, session, request.params.characterId, request.body);
    },
  );

  app.post<{ Params: { characterId: string }; Body: CloseCharacterRequest }>(
    '/characters/:characterId/close',
    { schema: { params: params({ characterId: CHAR_ID }), body: closeSchema } },
    async (request) => {
      const session = auth.require(request);
      return play.close(auth, session, request.params.characterId, request.body);
    },
  );

  app.delete<{ Params: { characterId: string }; Body: DeleteCharacterRequest }>(
    '/characters/:characterId',
    { schema: { params: params({ characterId: CHAR_ID }), body: deleteSchema } },
    async (request) => {
      const session = auth.require(request);
      return play.deleteCharacter(auth, session, request.params.characterId, request.body);
    },
  );

  app.put<{ Params: { characterId: string; sha256: string } }>(
    '/characters/:characterId/photos/:sha256',
    { bodyLimit: MAX_PHOTO_BYTES + 64 * 1024, schema: { params: params({ characterId: CHAR_ID, sha256: HASH }) } },
    async (request, reply) => {
      const session = auth.require(request);
      const { characterId, sha256: hash } = request.params;
      const result = play.uploadPhoto(auth, session, characterId, hash, request.body as Buffer, 'png');
      return reply.status(result.created ? 201 : 200).send({ sha256: result.sha256, bytes: result.bytes });
    },
  );

  app.get<{ Params: { characterId: string; sha256: string } }>(
    '/characters/:characterId/photos/:sha256',
    { schema: { params: params({ characterId: CHAR_ID, sha256: HASH }) } },
    async (request, reply) => {
      const session = auth.require(request);
      const { characterId, sha256: hash } = request.params;
      const data = play.getPhoto(auth, session, characterId, hash);
      return reply.type('image/png').header('content-length', String(data.length)).send(data);
    },
  );
}
