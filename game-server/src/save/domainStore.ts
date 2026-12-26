/**
 * 69 号 §10：SQLite 持久域存储。
 *
 * 每个角色有唯一 head（当前地图、总版本、数据代次、写入会话与代次、删除标记），
 * 每个持久域一行（全局域使用 map_id='*'，地图域使用各自地图键）。
 * 所有写入都在调用方的 SQLite 事务内完成；域版本只在域内容真正变化时递增，未变化的域完全不触碰。
 * 读取投影按需只取核心域、目标地图域和提供 learning 摘要的 english 域；
 * 缺失、损坏或格式不一致的持久数据安全报错，绝不拿空档替代。
 */
import { randomBytes } from 'node:crypto';
import { PET_KINDS } from './starter/defaults.ts';
import type { Db } from '../db.ts';
import { AppError, notFound, validationFailed } from '../errors.ts';
import {
  PLAY_GLOBAL_DOMAIN_MAP,
  type CharacterSummaryDto,
  type PlayDomainKey,
  type PlayMapId,
  type PlayViewDto,
} from '../../../shared/save/playProtocol.ts';
import { SAVE_SCHEMA_VERSION } from '../../../shared/save/save-schema.ts';
import { normalizeLoadedQuestRecords } from '../../../shared/education/questRules.ts';
import { gameContent } from './progress/content.ts';
import {
  DOMAIN_FORMAT_VERSION,
  assertPlayBundle,
  buildPlayViewFromDomains,
  decodeAlbumCursor,
  mergeDomainsToBundle,
  pageAlbumIndex,
  parseDomainRow,
  splitBundleToDomains,
  type DomainRow,
  type DomainSlice,
  type ParsedDomainRow,
  type PlayBundleRoot,
  type PlayDomainContents,
} from './projection.ts';
import { isPlayDomainKey, isPlayMapId, mapRegistration } from './mapRegistry.ts';
import { withFashionInventoryProjection } from '../boutique/view.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const PREP_TICKET_TTL_MS = 120_000;

export interface CharacterHeadRow {
  user_id: string;
  character_id: string;
  map_id: string;
  version: number;
  data_epoch: number;
  writer_epoch: number;
  writer_session_id: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WriterSessionRow {
  user_id: string;
  character_id: string;
  session_id: string;
  writer_epoch: number;
  active: number;
  created_at: string;
  last_seen_at: string;
  closed_at: string | null;
  device_id?: string | null;
  device_label?: string | null;
}

export interface SaveMirrorRow {
  user_id: string;
  character_id: string;
  server_revision: number;
  schema_version: number;
  content_version: string;
  save_json: string | null;
  summary_json: string;
  size_bytes: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

const isRecord = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function corruptError(message = '角色存档暂时无法读取'): AppError {
  return new AppError('TEMPORARY_UNAVAILABLE', 500, message);
}

function assertCharacterId(characterId: string): void {
  if (typeof characterId !== 'string' || !ID_RE.test(characterId)) throw validationFailed('角色编号不正确');
}

function nowIsoOf(value?: string): string {
  return value ?? new Date().toISOString();
}

function safeNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

type PetSummary = CharacterSummaryDto['pet'];

/** 摘要宠物白名单：只保留种类与可选颜色，绝不带名字、配饰或状态。 */
export function petSummaryOf(source: unknown): PetSummary | undefined {
  if (!isRecord(source)) return undefined;
  const kind = source.kind;
  if (typeof kind !== 'string' || !(PET_KINDS as readonly string[]).includes(kind)) return undefined;
  return typeof source.color === 'string'
    ? { kind: kind as PetSummary['kind'], color: source.color }
    : { kind: kind as PetSummary['kind'] };
}

/** 批量读取当前核心持久域里的宠物摘要（仅种类/颜色），供缺少 pet 的既有摘要兜底。 */
export function readPetSummaries(db: Db, userId: string, characterIds: readonly string[]): Map<string, PetSummary> {
  const result = new Map<string, PetSummary>();
  const ids = [...new Set(characterIds)].filter((id) => typeof id === 'string' && ID_RE.test(id));
  if (ids.length === 0) return result;
  const placeholders = ids.map(() => '?').join(', ');
  const rows = db.raw
    .prepare(
      `SELECT character_id, domain_key, map_id, format_version, domain_version, content_json, content_hash, last_changed_version, updated_at
       FROM character_domains
       WHERE user_id = ? AND domain_key = 'core' AND map_id = ? AND character_id IN (${placeholders})`,
    )
    .all(userId, PLAY_GLOBAL_DOMAIN_MAP, ...ids) as unknown as Array<DomainRow & { character_id: string }>;
  for (const row of rows) {
    const parsed = parseDomainRow(row, 'core', PLAY_GLOBAL_DOMAIN_MAP);
    const pet = petSummaryOf(parsed.content.pet);
    if (pet) result.set(row.character_id, pet);
  }
  return result;
}

export function summarizeBundle(bundle: PlayBundleRoot): Record<string, unknown> {
  const profile: Record<string, any> = isRecord(bundle.profiles?.[0]) ? bundle.profiles[0] : {};
  const p: Record<string, any> = isRecord(profile.profile) ? profile.profile : {};
  const inv: Record<string, any> = isRecord(profile.inventory) ? profile.inventory : {};
  const appearance: Record<string, unknown> = isRecord(p.appearance) ? structuredClone(p.appearance) : { skin: 'peach', eyes: 'violet' };
  const outfit: Record<string, unknown> = isRecord(p.outfit) ? structuredClone(p.outfit) : {};
  const pet = petSummaryOf(profile.pet);
  return {
    characterId: typeof p.characterId === 'string' ? p.characterId : '',
    nickname: typeof p.nickname === 'string' ? p.nickname : '',
    appearance,
    outfit,
    ...(pet ? { pet } : {}),
    createdAt: safeNumber(p.createdAt, 0),
    updatedAt: safeNumber(p.updatedAt, 0),
    lastScene: typeof p.lastScene === 'string' ? p.lastScene : 'home',
    coins: safeNumber(inv.coins, 0),
  };
}

export function readHead(db: Db, userId: string, characterId: string): CharacterHeadRow | undefined {
  return db.raw
    .prepare(
      `SELECT user_id, character_id, map_id, version, data_epoch, writer_epoch, writer_session_id, deleted_at, created_at, updated_at
       FROM character_heads WHERE user_id = ? AND character_id = ?`,
    )
    .get(userId, characterId) as unknown as CharacterHeadRow | undefined;
}

export function requireActiveHead(db: Db, userId: string, characterId: string): CharacterHeadRow {
  if (typeof characterId !== 'string' || !ID_RE.test(characterId)) throw notFound('找不到这个角色');
  const head = readHead(db, userId, characterId);
  if (!head || head.deleted_at) {
    throw new AppError('NOT_FOUND', 404, '云端找不到这个角色', { resource: 'character' });
  }
  if (
    !Number.isSafeInteger(head.version) || head.version < 1 ||
    !Number.isSafeInteger(head.data_epoch) || head.data_epoch < 1 ||
    !Number.isSafeInteger(head.writer_epoch) || head.writer_epoch < 0 ||
    !isPlayMapId(head.map_id)
  ) {
    throw corruptError();
  }
  return head;
}

export function readSaveMirror(db: Db, userId: string, characterId: string): SaveMirrorRow | undefined {
  return db.raw
    .prepare(
      `SELECT user_id, character_id, server_revision, schema_version, content_version, save_json, summary_json, size_bytes, created_at, updated_at, deleted_at
       FROM saves WHERE user_id = ? AND character_id = ?`,
    )
    .get(userId, characterId) as unknown as SaveMirrorRow | undefined;
}

/** 读取全部持久域并逐行校验；坏行直接安全报错，不交给上层当空数据。 */
export function readDomainRows(db: Db, userId: string, characterId: string): DomainRow[] {
  const rows = db.raw
    .prepare(
      `SELECT domain_key, map_id, format_version, domain_version, content_json, content_hash, last_changed_version, updated_at
       FROM character_domains WHERE user_id = ? AND character_id = ?
       ORDER BY domain_key, map_id`,
    )
    .all(userId, characterId) as unknown as DomainRow[];
  for (const row of rows) parseDomainRow(row);
  return rows;
}

function readSingleDomainRow(
  db: Db,
  userId: string,
  characterId: string,
  domainKey: PlayDomainKey,
  mapId: string,
): ParsedDomainRow {
  const row = db.raw
    .prepare(
      `SELECT domain_key, map_id, format_version, domain_version, content_json, content_hash, last_changed_version, updated_at
       FROM character_domains WHERE user_id = ? AND character_id = ? AND domain_key = ? AND map_id = ?`,
    )
    .get(userId, characterId, domainKey, mapId) as unknown as DomainRow | undefined;
  if (!row) throw corruptError('角色存档缺少必需的持久域');
  return parseDomainRow(row, domainKey, mapId);
}

/** 读取当前角色正文：内部完整快照用于经济/厨房等权威业务；新接口只投影可玩视图。 */
export function loadBundle(db: Db, userId: string, characterId: string): PlayBundleRoot {
  if (typeof characterId !== 'string' || !ID_RE.test(characterId)) throw notFound('云端找不到这个角色');
  const head = readHead(db, userId, characterId);
  if (head?.deleted_at) throw notFound('云端找不到这个角色');
  const row = db.raw
    .prepare('SELECT deleted_at FROM saves WHERE user_id = ? AND character_id = ?')
    .get(userId, characterId) as unknown as { deleted_at: string | null } | undefined;
  if (!row || row.deleted_at) {
    if (!head) throw notFound('云端找不到这个角色');
    throw corruptError();
  }
  if (!head) {
    // 旧服务端留下的角色必须先经过 T15 离线拆分；不能把不明数据自动升级成空档。
    throw new AppError('DATA_EPOCH_STALE', 409, '角色数据尚未完成服务端存储升级，请刷新后重试', { characterId });
  }
  const bundle = assertPlayBundle(mergeDomainsToBundle(characterId, readDomainRows(db, userId, characterId)), characterId);
  // 74 号 §2C 唯一授权迁移：旧 active 任务缺 stepId 时按模板原顺序 stepIndex 映射一次；保留原进度、不信任不一致的客户端 stepId。
  const profileBundle = bundle.profiles[0];
  if (profileBundle && Array.isArray(profileBundle.quests)) {
    normalizeLoadedQuestRecords(profileBundle.quests, gameContent().templates);
  }
  return bundle;
}

function writeDomainsInTx(
  db: Db,
  userId: string,
  characterId: string,
  bundle: PlayBundleRoot,
  version: number,
  nowIso: string,
  updating: boolean,
): DomainSlice[] {
  const slices = splitBundleToDomains(bundle);
  const existingRows = db.raw
    .prepare(
      `SELECT domain_key, map_id, format_version, domain_version, content_hash, last_changed_version
       FROM character_domains WHERE user_id = ? AND character_id = ?`,
    )
    .all(userId, characterId) as unknown as Array<{
    domain_key: string;
    map_id: string;
    format_version: number;
    domain_version: number;
    content_hash: string;
    last_changed_version: number;
  }>;
  const existing = new Map<string, {
    domain_key: string;
    map_id: string;
    format_version: number;
    domain_version: number;
    content_hash: string;
    last_changed_version: number;
  }>();
  for (const row of existingRows) {
    if (!isPlayDomainKey(row.domain_key)) throw corruptError();
    const expectedMap = row.domain_key === 'core' ? PLAY_GLOBAL_DOMAIN_MAP : row.domain_key;
    if (row.map_id !== expectedMap) throw corruptError();
    if (row.format_version !== DOMAIN_FORMAT_VERSION) throw corruptError('角色存档格式版本不一致');
    if (!Number.isSafeInteger(row.domain_version) || row.domain_version < 0) throw corruptError();
    if (!Number.isSafeInteger(row.last_changed_version) || row.last_changed_version < 0) throw corruptError();
    existing.set(row.domain_key, row);
  }
  if (updating) {
    for (const slice of slices) {
      if (!existing.has(slice.domainKey)) throw corruptError('角色存档缺少必需的持久域');
    }
  } else if (existing.size > 0) {
    throw corruptError('角色存档包含与角色不一致的持久域');
  }

  const upsert = db.raw.prepare(
    `INSERT INTO character_domains
       (user_id, character_id, domain_key, map_id, format_version, domain_version, content_json, content_hash, last_changed_version, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, character_id, domain_key, map_id) DO UPDATE SET
       format_version = excluded.format_version,
       domain_version = excluded.domain_version,
       content_json = excluded.content_json,
       content_hash = excluded.content_hash,
       last_changed_version = excluded.last_changed_version,
       updated_at = excluded.updated_at`,
  );
  for (const slice of slices) {
    const prev = existing.get(slice.domainKey);
    const changed = !prev || prev.content_hash !== slice.contentHash;
    if (!changed) continue;
    const domainVersion = (prev?.domain_version ?? 0) + 1;
    upsert.run(
      userId,
      characterId,
      slice.domainKey,
      slice.mapId,
      DOMAIN_FORMAT_VERSION,
      domainVersion,
      slice.contentJson,
      slice.contentHash,
      version,
      nowIso,
    );
  }
  return slices;
}

/**
 * 写完整角色快照（新建/动作/经济/手机/切图统一走这里）：
 * 同一事务里同步 saves 内部快照与 summary、character_heads、character_domains（只触碰变更域）。
 * 不改写入会话/代次；这些由 open/takeover/close/迁移显式处理。
 */
export function writeCharacterBundleInTx(
  db: Db,
  userId: string,
  characterId: string,
  bundle: PlayBundleRoot,
  opts: {
    version: number;
    mapId?: PlayMapId;
    dataEpoch?: number;
    nowIso?: string;
    created?: boolean;
    keepDeleted?: boolean;
    contentVersion?: string;
    schemaVersion?: number;
  },
): CharacterHeadRow {
  if (typeof userId !== 'string' || !userId) throw validationFailed('账号编号不正确');
  assertCharacterId(characterId);
  if (!Number.isSafeInteger(opts.version) || opts.version < 1) throw validationFailed('版本不正确');
  if (opts.dataEpoch !== undefined && (!Number.isSafeInteger(opts.dataEpoch) || opts.dataEpoch < 1)) {
    throw validationFailed('数据代次不正确');
  }
  if (opts.nowIso !== undefined && (typeof opts.nowIso !== 'string' || !opts.nowIso)) throw validationFailed('时间不正确');
  if (opts.mapId !== undefined && !isPlayMapId(opts.mapId)) {
    throw new AppError('MAP_NOT_FOUND', 404, '找不到这个地图', { mapId: String(opts.mapId) });
  }
  const nowIso = nowIsoOf(opts.nowIso);
  const validated = assertPlayBundle(bundle, characterId);
  const profileBundle = validated.profiles[0];
  const prof: Record<string, any> = isRecord(profileBundle.profile) ? profileBundle.profile : {};
  const app: Record<string, any> = isRecord(validated.app) ? validated.app : {};

  if (opts.schemaVersion !== undefined && (!Number.isInteger(opts.schemaVersion) || opts.schemaVersion < 1)) {
    throw validationFailed('存档结构版本不正确');
  }
  if (opts.contentVersion !== undefined && typeof opts.contentVersion !== 'string') {
    throw validationFailed('存档内容版本不正确');
  }
  const rawSchemaVersion = opts.schemaVersion
    ?? (typeof prof.schemaVersion === 'number' ? prof.schemaVersion : 2);
  if (!Number.isInteger(rawSchemaVersion) || rawSchemaVersion < 1) throw validationFailed('存档结构版本不正确');
  if (rawSchemaVersion > SAVE_SCHEMA_VERSION) {
    throw new AppError('SAVE_TOO_NEW', 422, '存档结构版本比当前支持的新，请先更新游戏');
  }

  const existing = readSaveMirror(db, userId, characterId);
  const existingHead = readHead(db, userId, characterId);
  const isUpdate = Boolean(existing || existingHead);
  if (opts.created && isUpdate) {
    throw new AppError('CHARACTER_ALREADY_EXISTS', 409, '这个角色编号已经存在', { characterId });
  }
  if (!isUpdate) {
    if (opts.version !== 1) throw validationFailed('新角色的初始版本必须为 1');
    if (opts.dataEpoch !== undefined && opts.dataEpoch !== 1) throw validationFailed('新角色的数据代次必须为 1');
  } else {
    if (existingHead?.deleted_at) throw notFound('云端找不到这个角色');
    if (existing && !existingHead) {
      throw new AppError('DATA_EPOCH_STALE', 409, '角色数据尚未完成服务端存储升级，请刷新后重试', { characterId });
    }
    if (existingHead && !existing) throw corruptError();
    if (existing?.deleted_at) throw corruptError();
    if (existingHead && opts.version <= existingHead.version) {
      throw new AppError('VERSION_CONFLICT', 409, '角色进度版本已更新，请先读取变化再继续', { version: existingHead.version });
    }
    if (existing && opts.version <= existing.server_revision) {
      throw new AppError('VERSION_CONFLICT', 409, '角色进度版本已更新，请先读取变化再继续', { version: existingHead?.version ?? existing.server_revision });
    }
  }

  const dataEpoch = opts.dataEpoch ?? existingHead?.data_epoch ?? 1;
  if (existingHead && dataEpoch !== existingHead.data_epoch) {
    throw new AppError('DATA_EPOCH_STALE', 409, '角色数据已升级或恢复，请重新读取当前进度', { dataEpoch: existingHead.data_epoch });
  }

  const contentVersion = opts.contentVersion
    ?? (typeof app.contentVersion === 'string' ? app.contentVersion : existing?.content_version ?? '');
  const mapId: PlayMapId = opts.mapId
    ?? (isPlayMapId(prof.lastScene)
      ? prof.lastScene
      : (existingHead && isPlayMapId(existingHead.map_id) ? existingHead.map_id : 'home'));

  const summary = summarizeBundle(validated);
  const json = JSON.stringify(validated);
  const bytes = Buffer.byteLength(json, 'utf8');
  const createdAt = existing?.created_at ?? nowIso;
  if (existing) {
    db.raw
      .prepare(
        `UPDATE saves SET server_revision = ?, schema_version = ?, content_version = ?, save_json = ?, summary_json = ?, size_bytes = ?, updated_at = ?, deleted_at = ?
         WHERE user_id = ? AND character_id = ?`,
      )
      .run(
        opts.version,
        rawSchemaVersion,
        contentVersion,
        json,
        JSON.stringify(summary),
        bytes,
        nowIso,
        opts.keepDeleted ? existing.deleted_at : null,
        userId,
        characterId,
      );
  } else {
    db.raw
      .prepare(
        `INSERT INTO saves (user_id, character_id, server_revision, schema_version, content_version, save_json, summary_json, size_bytes, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        userId,
        characterId,
        opts.version,
        rawSchemaVersion,
        contentVersion,
        json,
        JSON.stringify(summary),
        bytes,
        createdAt,
        nowIso,
        opts.keepDeleted ? nowIso : null,
      );
  }
  if (!opts.keepDeleted) {
    db.raw
      .prepare(
        `INSERT INTO character_heads (user_id, character_id, map_id, version, data_epoch, writer_epoch, writer_session_id, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?)
         ON CONFLICT(user_id, character_id) DO UPDATE SET
           map_id = excluded.map_id,
           version = excluded.version,
           data_epoch = excluded.data_epoch,
           deleted_at = NULL,
           updated_at = excluded.updated_at`,
      )
      .run(userId, characterId, mapId, opts.version, dataEpoch, createdAt, nowIso);
  }
  writeDomainsInTx(db, userId, characterId, validated, opts.version, nowIso, isUpdate);
  const head = readHead(db, userId, characterId);
  if (!head) throw corruptError();
  if (opts.keepDeleted) return head;
  return requireActiveHead(db, userId, characterId);
}

/** 新建角色：写空写入会话的 head（版本 1，数据代次 1）。 */
export function createCharacterRecordInTx(
  db: Db,
  userId: string,
  characterId: string,
  bundle: PlayBundleRoot,
  nowIso: string,
): CharacterHeadRow {
  if (typeof userId !== 'string' || !userId) throw validationFailed('账号编号不正确');
  assertCharacterId(characterId);
  if (typeof nowIso !== 'string' || !nowIso) throw validationFailed('时间不正确');
  if (readHead(db, userId, characterId) || readSaveMirror(db, userId, characterId)) {
    throw new AppError('CHARACTER_ALREADY_EXISTS', 409, '这个角色编号已经存在', { characterId });
  }
  const validated = assertPlayBundle(bundle, characterId);
  const prof: Record<string, any> = isRecord(validated.profiles[0].profile) ? validated.profiles[0].profile : {};
  const app: Record<string, any> = isRecord(validated.app) ? validated.app : {};
  const mapId: PlayMapId = isPlayMapId(prof.lastScene) ? prof.lastScene : 'home';
  const rawSchemaVersion = typeof app.schemaVersion === 'number'
    ? app.schemaVersion
    : (typeof prof.schemaVersion === 'number' ? prof.schemaVersion : 2);
  const schemaVersion = Number.isInteger(rawSchemaVersion) && rawSchemaVersion >= 1 ? rawSchemaVersion : 2;
  return writeCharacterBundleInTx(db, userId, characterId, validated, {
    version: 1,
    mapId,
    dataEpoch: 1,
    nowIso,
    created: true,
    contentVersion: typeof app.contentVersion === 'string' ? app.contentVersion : '',
    schemaVersion,
  });
}

/** 经济/手机等已有权威业务在事务内改写完整快照后同步 head 与域（版本沿用 nextRevision）。 */
export function mirrorExternalBundleWriteInTx(
  db: Db,
  userId: string,
  characterId: string,
  bundle: PlayBundleRoot,
  nextRevision: number,
  nowIso: string,
): void {
  assertCharacterId(characterId);
  if (!Number.isSafeInteger(nextRevision) || nextRevision < 1) throw validationFailed('版本不正确');
  const head = readHead(db, userId, characterId);
  if (!head) {
    // 旧服务端留下的角色必须先经过 T15 离线拆分；新运行时不会把不明数据自动升级成空档。
    throw new AppError('DATA_EPOCH_STALE', 409, '角色数据尚未完成服务端存储升级，请刷新后重试', { characterId });
  }
  if (head.deleted_at) throw notFound('云端找不到这个角色');
  if (nextRevision <= head.version) {
    throw new AppError('VERSION_CONFLICT', 409, '角色进度版本已更新，请先读取变化再继续', { version: head.version });
  }
  writeCharacterBundleInTx(db, userId, characterId, bundle, {
    version: nextRevision,
    dataEpoch: head.data_epoch,
    nowIso,
  });
}

/**
 * 按需读取某个地图的当前投影：只查 core、目标地图域和 english（learning 摘要用），
 * 不读 saves 整档镜像、不碰其他地图域；缺失/损坏一律安全报错。
 */
export function buildMapView(
  db: Db,
  userId: string,
  characterId: string,
  mapId: PlayMapId,
  albumPage?: { cursor?: string | null; limit?: number },
  nowMs: number = Date.now(),
): { view: PlayViewDto; head: CharacterHeadRow; domainVersion: number } {
  const registration = mapRegistration(mapId);
  if (!registration) throw new AppError('MAP_NOT_FOUND', 404, '找不到这个地图', { mapId });
  const head = requireActiveHead(db, userId, characterId);
  if (mapId === 'album' && albumPage?.cursor) {
    if (typeof albumPage.cursor !== 'string' || !decodeAlbumCursor(albumPage.cursor)) {
      throw validationFailed('相册游标不合法');
    }
  }
  const coreRow = readSingleDomainRow(db, userId, characterId, 'core', PLAY_GLOBAL_DOMAIN_MAP);
  const targetRow = readSingleDomainRow(db, userId, characterId, registration.domainKey, registration.domainKey);
  const englishRow = registration.domainKey === 'english'
    ? targetRow
    : readSingleDomainRow(db, userId, characterId, 'english', 'english');
  const domains: PlayDomainContents = {
    core: coreRow.content,
    english: englishRow.content,
  };
  domains[registration.domainKey] = targetRow.content;
  const projected = buildPlayViewFromDomains(domains, mapId, albumPage, characterId);
  normalizeLoadedQuestRecords(projected.quests, gameContent().templates);
  // 70 号：只在权威鉴权/归属/域校验通过后的返回边界补时尚库存投影，不写入域内容。
  const view = withFashionInventoryProjection(db, userId, characterId, nowMs, projected);
  return { view, head, domainVersion: targetRow.domainVersion };
}

export function getDomainRow(db: Db, userId: string, characterId: string, domainKey: PlayDomainKey): DomainRow | undefined {
  if (typeof characterId !== 'string' || !ID_RE.test(characterId)) return undefined;
  if (!isPlayDomainKey(domainKey)) return undefined;
  const mapId = domainKey === 'core' ? PLAY_GLOBAL_DOMAIN_MAP : domainKey;
  const row = db.raw
    .prepare(
      `SELECT domain_key, map_id, format_version, domain_version, content_json, content_hash, last_changed_version, updated_at
       FROM character_domains WHERE user_id = ? AND character_id = ? AND domain_key = ? AND map_id = ?`,
    )
    .get(userId, characterId, domainKey, mapId) as unknown as DomainRow | undefined;
  if (!row) return undefined;
  parseDomainRow(row, domainKey, mapId);
  return row;
}

/** 相册按页读取：只读 album 域索引，不读整档和照片正文。 */
export function albumPageFor(
  db: Db,
  userId: string,
  characterId: string,
  cursor: string | null | undefined,
  limit: number | undefined,
): { page: ReturnType<typeof pageAlbumIndex>; version: number } {
  const head = requireActiveHead(db, userId, characterId);
  if (cursor !== null && cursor !== undefined && cursor !== '') {
    if (typeof cursor !== 'string' || !decodeAlbumCursor(cursor)) throw validationFailed('相册游标不合法');
  }
  const row = readSingleDomainRow(db, userId, characterId, 'album', 'album');
  if (!Object.hasOwn(row.content, 'items') || !Array.isArray(row.content.items)) throw corruptError();
  const page = pageAlbumIndex(row.content.items, cursor, limit);
  return { page, version: head.version };
}

export function issuePrepTicket(db: Db, userId: string, characterId: string, mapId: PlayMapId, nowMs: number): string {
  if (typeof userId !== 'string' || !userId) throw validationFailed('账号编号不正确');
  assertCharacterId(characterId);
  if (!Number.isFinite(nowMs)) throw validationFailed('时间不正确');
  const registration = mapRegistration(mapId);
  if (!registration) throw new AppError('MAP_NOT_FOUND', 404, '找不到这个地图', { mapId });
  const ticketId = `pt_${randomBytes(16).toString('hex')}`;
  db.raw.prepare('DELETE FROM map_prep_tickets WHERE expires_at <= ?').run(nowMs);
  db.raw
    .prepare('INSERT INTO map_prep_tickets (ticket_id, user_id, character_id, map_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(ticketId, userId, characterId, mapId, nowMs + PREP_TICKET_TTL_MS, nowMs);
  return ticketId;
}

export function verifyPrepTicket(
  db: Db,
  userId: string,
  characterId: string,
  mapId: PlayMapId,
  ticketId: string,
  nowMs: number,
): { ok: true } | { ok: false; reason: string } {
  if (typeof ticketId !== 'string' || !ticketId) return { ok: false, reason: 'ticket_not_found' };
  const row = db.raw
    .prepare('SELECT map_id, expires_at, consumed_transition_id FROM map_prep_tickets WHERE ticket_id = ? AND user_id = ? AND character_id = ?')
    .get(ticketId, userId, characterId) as unknown as { map_id: string; expires_at: number; consumed_transition_id: string | null } | undefined;
  if (!row) return { ok: false, reason: 'ticket_not_found' };
  if (row.map_id !== mapId) return { ok: false, reason: 'ticket_map_mismatch' };
  if (row.expires_at <= nowMs) return { ok: false, reason: 'ticket_expired' };
  if (row.consumed_transition_id) return { ok: false, reason: 'ticket_used' };
  return { ok: true };
}

export function consumePrepTicket(db: Db, ticketId: string, transitionId: string): void {
  const result = db.raw
    .prepare('UPDATE map_prep_tickets SET consumed_transition_id = ? WHERE ticket_id = ? AND consumed_transition_id IS NULL')
    .run(transitionId, ticketId);
  if (Number(result.changes) !== 1) {
    throw new AppError('TRANSITION_INVALID', 409, '切图准备票据已经使用或失效');
  }
}

export function markCharacterDeletedInTx(
  db: Db,
  userId: string,
  characterId: string,
  version: number,
  dataEpoch: number,
  nowIso: string,
): void {
  const head = requireActiveHead(db, userId, characterId);
  if (!Number.isSafeInteger(version) || version <= head.version) {
    throw new AppError('VERSION_CONFLICT', 409, '角色进度版本已更新，删除前请先核对', { version: head.version });
  }
  if (!Number.isSafeInteger(dataEpoch) || dataEpoch < 1 || dataEpoch < head.data_epoch) {
    throw new AppError('DATA_EPOCH_STALE', 409, '角色数据代次已变化，删除前请先核对', { dataEpoch: head.data_epoch });
  }
  if (typeof nowIso !== 'string' || !nowIso) throw validationFailed('时间不正确');
  db.raw
    .prepare('UPDATE character_heads SET version = ?, data_epoch = ?, deleted_at = ?, writer_session_id = NULL, writer_epoch = writer_epoch + 1, updated_at = ? WHERE user_id = ? AND character_id = ?')
    .run(version, dataEpoch, nowIso, nowIso, userId, characterId);
  db.raw.prepare('UPDATE character_writer_sessions SET active = 0, closed_at = ? WHERE user_id = ? AND character_id = ? AND active = 1').run(nowIso, userId, characterId);
  db.raw
    .prepare("UPDATE saves SET server_revision = ?, save_json = NULL, size_bytes = 0, updated_at = ?, deleted_at = ? WHERE user_id = ? AND character_id = ?")
    .run(version, nowIso, nowIso, userId, characterId);
  db.raw.prepare("DELETE FROM photo_refs WHERE user_id = ? AND character_id = ? AND ref_kind = 'current'").run(userId, characterId);
  db.raw.prepare('DELETE FROM character_sessions WHERE user_id = ? AND character_id = ?').run(userId, characterId);
  db.raw.prepare('DELETE FROM character_kicks WHERE user_id = ? AND character_id = ?').run(userId, characterId);
}

export { nowIsoOf, ID_RE };
