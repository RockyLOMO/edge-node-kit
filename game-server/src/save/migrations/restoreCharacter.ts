/**
 * 69 号 T15 §4：单角色恢复演练（离线运维函数，不注册路由、不自动触发、玩家端不可调用）。
 *
 * 安全边界：
 * - 只允许在两种明确条件下执行：`isolated-copy`（隔离副本）或 `pre-write`
 *   （写入开放前的明确声明 `writesStopped: true`，且确认没有活动写入会话）；
 * - 执行前完整校验（数据库版本/完整性、角色与 head/删除标记、当前核心持久域、来源快照/备份、
 *   重建后的完整存档白名单、相册与照片引用、家具与相框引用、照片 PNG），任何失败都不写入；
 * - 仅重建允许恢复的非核心非权威域（home / garden / english / album），当前 core 域
 *   （余额、随身物品、容器位置、任务领取、设置等）与全部权威账本/订单/回执/照片/备份行
 *   原样保留，未知持久域/非可恢复地图域行也原样保留；
 * - 绝不删除角色、数据库或历史行；保留删除事实（已删除角色拒绝恢复，已删除快照拒绝使用）；
 * - 成功后提升总版本、数据代次与写入代次，清空 head 写入会话并关闭该角色活动写入会话，
 *   旧 `action_receipts` 留在旧代次作为历史但不能在新代次重放或再次发奖；
 * - 返回带操作者、原因、备份标识、前后版本/代次与结果的审计记录，调用方必须持久化到运维日志。
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LATEST_DB_VERSION, type Db } from '../../db.ts';
import {
  DOMAIN_FORMAT_VERSION,
  splitBundleToDomains,
  type DomainRow,
  type DomainSlice,
  type PlayBundleRoot,
} from '../projection.ts';
import { readDomainRows, readHead, type CharacterHeadRow, type WriterSessionRow } from '../domainStore.ts';
import { isPlayMapId } from '../mapRegistry.ts';
import { MAX_SAVE_BYTES, photoRefsOf, validateSaveBundle } from '../../../../shared/save/save-schema.ts';
import { inspectPng } from '../../../../shared/save/png.ts';
import {
  PLAY_DOMAIN_KEYS,
  PLAY_GLOBAL_DOMAIN_MAP,
  type PlayDomainKey,
} from '../../../../shared/save/playProtocol.ts';
import {
  canonicalJson,
  capturePendingOrders,
  captureProtectedTables,
  isLiveDatabaseFile,
  pendingOrderSnapshotEquals,
  protectedSnapshotEquals,
  readEpochHighWaterMarks,
  readFullSaveRow,
  readWriterSessionRows,
  sanitizeErrorText,
  sha256HexOf,
  writerSessionsClosedAsExpected,
  type FullSaveRow,
  type PendingOrderSnapshot,
  type ProtectedTableSnapshot,
} from './offlineUpgrade.ts';

/** 允许从恢复源重建的非核心域；core 与其他地图/未知域不在此列，保持当前值。 */
export const RESTORABLE_DOMAIN_KEYS = ['home', 'garden', 'english', 'album'] as const;
export type RestorableDomainKey = (typeof RESTORABLE_DOMAIN_KEYS)[number];

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_PHOTO_SIDE = 4096;

export class RestoreCharacterError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'RestoreCharacterError';
    this.code = code;
    this.details = details;
  }
}

export type RestoreAuthorization =
  | { readonly kind: 'isolated-copy' }
  | { readonly kind: 'pre-write'; readonly writesStopped: true };

export type RestoreSource =
  | { readonly kind: 'snapshot-file'; readonly file: string; readonly expectedSha256?: string }
  | { readonly kind: 'save-backup'; readonly backupId: string };

export interface RestoreCharacterOptions {
  readonly userId: string;
  readonly characterId: string;
  readonly source: RestoreSource;
  readonly authorization: RestoreAuthorization;
  /** 操作者标识（写入返回的审计记录，调用方负责落运维日志）。 */
  readonly operator: string;
  readonly reason: string;
  /** 备份标识；快照文件省略时使用 `sha256:<文件哈希>`，save-backup 来源必须与 backupId 一致。 */
  readonly backupId?: string;
  /** 固定时间戳（测试/演练用）；省略时使用当前 UTC 时间。 */
  readonly nowIso?: string;
}

export type RestoreAuditSource =
  | { kind: 'snapshot-file'; file: string; sha256: string; userVersion: number }
  | { kind: 'save-backup'; backupId: string; serverRevision: number };

export interface RestoreAuditRecord {
  action: 'restore-character';
  result: 'restored';
  operator: string;
  reason: string;
  backupId: string;
  authorization: RestoreAuthorization['kind'];
  userId: string;
  characterId: string;
  source: RestoreAuditSource;
  beforeVersion: number;
  afterVersion: number;
  beforeDataEpoch: number;
  afterDataEpoch: number;
  beforeWriterEpoch: number;
  afterWriterEpoch: number;
  restoredDomains: RestorableDomainKey[];
  unchangedDomains: RestorableDomainKey[];
  finishedAt: string;
}

export interface RestoreCharacterResult {
  userId: string;
  characterId: string;
  before: { version: number; dataEpoch: number; writerEpoch: number; mapId: string; deletedAt: null };
  after: { version: number; dataEpoch: number; writerEpoch: number; writerSessionId: null; mapId: string; deletedAt: null };
  restoredDomains: RestorableDomainKey[];
  unchangedDomains: RestorableDomainKey[];
  preservedCoreDomain: 'core';
  /** 恢复后相册引用的照片 sha256（均已核对存在于当前 photos 表）。 */
  photoRefs: string[];
  audit: RestoreAuditRecord;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function restoreFail(code: string, message: string, details?: Record<string, unknown>): never {
  throw new RestoreCharacterError(code, message, details);
}

function requireText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') restoreFail('INVALID_ARGUMENT', `恢复需要明确的 ${label}`);
  const trimmed = value.trim();
  if (trimmed.length > max) restoreFail('INVALID_ARGUMENT', `${label} 过长（最多 ${max} 字符）`);
  return trimmed;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) restoreFail('INVALID_ARGUMENT', `${label} 格式不正确`);
  return value;
}

function resolveAuthorization(value: unknown): RestoreAuthorization['kind'] {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    restoreFail('RESTORE_UNAUTHORIZED', '恢复必须明确声明 isolated-copy 或 pre-write 条件');
  }
  if (value.kind === 'isolated-copy') return 'isolated-copy';
  if (value.kind === 'pre-write') {
    if (value.writesStopped !== true) {
      restoreFail('WRITES_NOT_STOPPED', '写入前恢复必须明确声明 writesStopped: true');
    }
    return 'pre-write';
  }
  restoreFail('RESTORE_UNAUTHORIZED', '未知的恢复条件，拒绝执行');
}

function assertTargetDatabase(db: Db): void {
  const versionRow = db.raw.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const rawVersion = Number(versionRow?.user_version ?? 0);
  if (rawVersion !== LATEST_DB_VERSION || db.version !== LATEST_DB_VERSION) {
    restoreFail('TARGET_VERSION_UNSUPPORTED', `恢复目标需要数据库迁移版本 ${LATEST_DB_VERSION}（当前 ${rawVersion}）`);
  }
  const integrity = db.raw.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
  if (integrity?.integrity_check !== 'ok') {
    restoreFail('TARGET_CORRUPT', `恢复目标数据库完整性检查失败：${String(integrity?.integrity_check ?? 'unknown')}`);
  }
}

function sha256OfFile(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (bytes <= 0) break;
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function coreFieldsOfBundle(bundle: PlayBundleRoot): Record<string, unknown> {
  return splitBundleToDomains(bundle).find((s) => s.domainKey === 'core')!.content;
}

function parseSourceBundle(rawJson: string, characterId: string): PlayBundleRoot {
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_SAVE_BYTES) {
    restoreFail('SOURCE_INVALID', '恢复来源的存档正文超过服务端体积上限');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    restoreFail('SOURCE_INVALID', '恢复来源的存档正文不是合法 JSON');
  }
  const validation = validateSaveBundle(parsed);
  if (!validation.ok) {
    restoreFail(validation.tooNew ? 'SOURCE_TOO_NEW' : 'SOURCE_INVALID', validation.errors[0] ?? '恢复来源的存档结构不合法', {
      errors: validation.errors.slice(0, 10),
    });
  }
  if (validation.profiles.length !== 1) restoreFail('SOURCE_INVALID', '一次只能恢复一个角色');
  const bundle = parsed as PlayBundleRoot;
  const profile = bundle.profiles[0];
  const profileRecord = isRecord(profile) ? profile : null;
  const inner = profileRecord && isRecord(profileRecord.profile) ? profileRecord.profile : null;
  if (!profileRecord || !inner) restoreFail('SOURCE_INVALID', '恢复来源缺少角色 profile');
  if (String(inner.characterId) !== characterId) restoreFail('SOURCE_CHARACTER_MISMATCH', '恢复来源里的角色 id 与目标角色不一致');
  if (!Object.hasOwn(profileRecord, 'garden')) {
    restoreFail('SOURCE_INCOMPLETE', '恢复来源缺少花园字段，不能用默认值覆盖当前进度');
  }
  return bundle;
}

function validateSourcePhotos(bundle: PlayBundleRoot): void {
  const profile = bundle.profiles[0];
  const album = Array.isArray(profile.album) ? profile.album : [];
  for (const entry of album) {
    if (!isRecord(entry) || typeof entry.pngDataUrl !== 'string') continue;
    const comma = entry.pngDataUrl.indexOf(',');
    if (comma < 0) restoreFail('SOURCE_INVALID', '恢复来源包含无效的内嵌照片');
    const bytes = Buffer.from(entry.pngDataUrl.slice(comma + 1), 'base64');
    const info = inspectPng(bytes);
    if (!info || info.width > MAX_PHOTO_SIDE || info.height > MAX_PHOTO_SIDE) {
      restoreFail('SOURCE_INVALID', '恢复来源包含无效或尺寸过大的照片图片');
    }
  }
}

interface LoadedSource {
  bundle: PlayBundleRoot;
  serverRevision: number;
  backupId: string;
  auditSource: RestoreAuditSource;
}

interface SourceLoadInput {
  userId: string;
  characterId: string;
  source: unknown;
  backupId: unknown;
}

function loadSource(db: Db, input: SourceLoadInput): LoadedSource {
  const source = input.source;
  if (!isRecord(source) || typeof source.kind !== 'string') restoreFail('SOURCE_INVALID', '恢复来源不合法');
  const explicitBackupId = input.backupId === undefined ? null : requireText(input.backupId, 'backupId', 200);

  if (source.kind === 'snapshot-file') {
    if (typeof source.file !== 'string' || source.file.trim() === '') restoreFail('SNAPSHOT_NOT_FOUND', '需要提供快照文件路径');
    const file = resolve(source.file);
    if (!existsSync(file) || !statSync(file).isFile()) restoreFail('SNAPSHOT_NOT_FOUND', `找不到快照文件：${file}`);
    if (isLiveDatabaseFile(db, file)) restoreFail('SNAPSHOT_IS_LIVE_DATABASE', '恢复快照不能是当前正在恢复的数据库本身');
    let sha256 = '';
    try {
      sha256 = sha256OfFile(file);
    } catch (error) {
      restoreFail('SNAPSHOT_UNREADABLE', `无法读取快照文件：${sanitizeErrorText(error instanceof Error ? error.message : String(error))}`);
    }
    if (source.expectedSha256 !== undefined) {
      if (typeof source.expectedSha256 !== 'string' || !SHA256_RE.test(source.expectedSha256) || source.expectedSha256 !== sha256) {
        restoreFail('SNAPSHOT_SHA_MISMATCH', '快照文件哈希与预期不一致');
      }
    }
    let snap: DatabaseSync;
    try {
      snap = new DatabaseSync(file, { readOnly: true });
    } catch (error) {
      restoreFail('SNAPSHOT_UNREADABLE', `快照无法以只读方式打开：${sanitizeErrorText(error instanceof Error ? error.message : String(error))}`);
    }
    try {
      const integrity = snap.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
      if (integrity?.integrity_check !== 'ok') restoreFail('SNAPSHOT_CORRUPT', '快照完整性检查失败');
      const versionRow = snap.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      const userVersion = Number(versionRow?.user_version ?? 0);
      if (!Number.isInteger(userVersion) || userVersion < 1) restoreFail('SNAPSHOT_INCOMPLETE', '快照没有可识别的数据库版本');
      if (userVersion > LATEST_DB_VERSION) restoreFail('SNAPSHOT_FUTURE', `快照来自更新的服务端（迁移版本 ${userVersion}）`);
      const tables = new Set(
        (
          snap.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>
        ).map((row) => row.name),
      );
      if (!tables.has('users') || !tables.has('saves')) restoreFail('SNAPSHOT_INCOMPLETE', '快照缺少必要的账号/存档表');
      const row = snap
        .prepare('SELECT user_id, character_id, server_revision, save_json, deleted_at FROM saves WHERE user_id = ? AND character_id = ?')
        .get(input.userId, input.characterId) as
        | { user_id: string; character_id: string; server_revision: number; save_json: string | null; deleted_at: string | null }
        | undefined;
      if (!row) restoreFail('SNAPSHOT_CHARACTER_NOT_FOUND', '快照里没有这个角色的记录');
      if (row.deleted_at !== null || row.save_json === null) {
        restoreFail('SNAPSHOT_DELETED', '快照里该角色已删除或没有存档正文，不能用它复活角色');
      }
      if (!Number.isSafeInteger(row.server_revision) || row.server_revision < 1) {
        restoreFail('SNAPSHOT_INVALID', '快照里的角色版本号不合法');
      }
      const bundle = parseSourceBundle(row.save_json, input.characterId);
      validateSourcePhotos(bundle);
      // 若快照本身是切换后的新格式，额外核对它内部一致；旧快照（只有 saves）仍可使用。
      if (tables.has('character_heads')) {
        const headRow = snap
          .prepare('SELECT version, deleted_at FROM character_heads WHERE user_id = ? AND character_id = ?')
          .get(input.userId, input.characterId) as { version: number; deleted_at: string | null } | undefined;
        if (headRow) {
          if (headRow.deleted_at !== null) restoreFail('SNAPSHOT_DELETED', '快照的 head 已标记删除');
          if (headRow.version !== row.server_revision) restoreFail('SNAPSHOT_INCONSISTENT', '快照的 head 版本与存档记录不一致');
          if (tables.has('character_domains')) {
            const domainRows = snap
              .prepare('SELECT domain_key, map_id, format_version, content_json, content_hash FROM character_domains WHERE user_id = ? AND character_id = ?')
              .all(input.userId, input.characterId) as Array<{ domain_key: string; map_id: string; format_version: number; content_json: string; content_hash: string }>;
            if (domainRows.length > 0) {
              if (domainRows.some((entry) => entry.format_version > DOMAIN_FORMAT_VERSION)) {
                restoreFail('SNAPSHOT_FUTURE', '快照里的持久域来自更新的格式版本');
              }
              const coreRow = domainRows.find((entry) => entry.domain_key === 'core');
              if (!coreRow || coreRow.map_id !== PLAY_GLOBAL_DOMAIN_MAP) restoreFail('SNAPSHOT_INCONSISTENT', '快照缺少合法的核心持久域');
              if (sha256HexOf(coreRow.content_json) !== coreRow.content_hash) restoreFail('SNAPSHOT_INCONSISTENT', '快照核心持久域摘要损坏');
              let coreContent: unknown;
              try {
                coreContent = JSON.parse(coreRow.content_json);
              } catch {
                restoreFail('SNAPSHOT_INCONSISTENT', '快照核心持久域无法解析');
              }
              if (canonicalJson(coreContent) !== canonicalJson(coreFieldsOfBundle(bundle))) {
                restoreFail('SNAPSHOT_INCONSISTENT', '快照核心持久域与存档正文不一致');
              }
            }
          }
        }
      }
      return {
        bundle,
        serverRevision: row.server_revision,
        backupId: explicitBackupId ?? `sha256:${sha256}`,
        auditSource: { kind: 'snapshot-file', file, sha256, userVersion },
      };
    } finally {
      snap.close();
    }
  }

  if (source.kind === 'save-backup') {
    if (typeof source.backupId !== 'string' || source.backupId.trim() === '') restoreFail('SOURCE_INVALID', '需要提供备份标识 backupId');
    const backupId = source.backupId.trim();
    if (explicitBackupId !== null && explicitBackupId !== backupId) {
      restoreFail('BACKUP_ID_MISMATCH', 'options.backupId 与恢复来源的备份标识不一致');
    }
    const row = db.raw
      .prepare('SELECT id, user_id, character_id, server_revision, save_json, size_bytes, created_at FROM save_backups WHERE id = ? AND user_id = ? AND character_id = ?')
      .get(backupId, input.userId, input.characterId) as
      | { id: string; user_id: string; character_id: string; server_revision: number; save_json: string; size_bytes: number; created_at: string }
      | undefined;
    if (!row || typeof row.save_json !== 'string' || row.save_json.length === 0) {
      restoreFail('SOURCE_NOT_FOUND', '找不到属于该角色的备份记录');
    }
    if (!Number.isSafeInteger(row.server_revision) || row.server_revision < 1) {
      restoreFail('SOURCE_INVALID', '备份版本号不合法');
    }
    const bundle = parseSourceBundle(row.save_json, input.characterId);
    validateSourcePhotos(bundle);
    return {
      bundle,
      serverRevision: row.server_revision,
      backupId: row.id,
      auditSource: { kind: 'save-backup', backupId: row.id, serverRevision: row.server_revision },
    };
  }

  restoreFail('SOURCE_UNSUPPORTED', '不支持的恢复来源类型');
}

function assertTargetPhotoRefsPresent(db: Db, userId: string, characterId: string, bundle: PlayBundleRoot): string[] {
  const unique = new Set<string>();
  for (const ref of photoRefsOf(bundle.profiles[0])) unique.add(ref.sha256);
  const stmt = db.raw.prepare('SELECT bytes, length(data) AS data_length FROM photos WHERE user_id = ? AND character_id = ? AND sha256 = ?');
  for (const sha256 of unique) {
    const row = stmt.get(userId, characterId, sha256) as { bytes?: number; data_length?: number } | undefined;
    if (!row || !(Number(row.bytes) > 0) || !(Number(row.data_length ?? 0) > 0)) {
      restoreFail('PHOTO_REF_MISSING', `恢复来源引用的照片 ${sha256.slice(0, 12)} 在当前库中不存在`);
    }
  }
  return [...unique].sort();
}

function validateFurnitureAndPhotoWallRefs(bundle: PlayBundleRoot): void {
  const profile = bundle.profiles[0] as Record<string, any>;
  const inv = isRecord(profile.inventory) ? profile.inventory : {};
  const owned = new Map<string, string>();
  for (const item of Array.isArray(inv.furniture) ? inv.furniture : []) {
    if (!isRecord(item) || typeof item.instanceId !== 'string' || typeof item.furnitureId !== 'string') continue;
    owned.set(item.instanceId, item.furnitureId);
  }
  const albumIds = new Set<string>();
  for (const photo of Array.isArray(profile.album) ? profile.album : []) {
    if (isRecord(photo) && typeof photo.photoId === 'string') albumIds.add(photo.photoId);
  }
  for (const room of Array.isArray(profile.rooms) ? profile.rooms : []) {
    if (!isRecord(room)) continue;
    const roomFurnitureIds = new Set<string>();
    const checkPlaced = (placed: unknown): void => {
      if (!isRecord(placed) || typeof placed.instanceId !== 'string' || typeof placed.furnitureId !== 'string') return;
      roomFurnitureIds.add(placed.instanceId);
      if (owned.get(placed.instanceId) !== placed.furnitureId) {
        restoreFail('FURNITURE_REF_MISSING', `恢复的房屋布置引用了当前未持有的家具实例 ${placed.instanceId}`);
      }
    };
    for (const placed of Array.isArray(room.furniture) ? room.furniture : []) checkPlaced(placed);
    for (const layout of Array.isArray(room.layouts) ? room.layouts : []) {
      if (!isRecord(layout)) continue;
      for (const placed of Array.isArray(layout.furniture) ? layout.furniture : []) checkPlaced(placed);
    }
    if (isRecord(room.petSpot) && room.petSpot.kind === 'furniture' && typeof room.petSpot.instanceId === 'string') {
      if (!roomFurnitureIds.has(room.petSpot.instanceId)) {
        restoreFail('FURNITURE_REF_MISSING', `宠物位置引用了房间内不存在的家具 ${room.petSpot.instanceId}`);
      }
    }
    if (isRecord(room.photoWall)) {
      for (const frames of Object.values(room.photoWall)) {
        if (!Array.isArray(frames)) continue;
        for (const frameId of frames) {
          if (frameId === null) continue;
          if (typeof frameId !== 'string' || !albumIds.has(frameId)) {
            restoreFail('PHOTO_WALL_REF_MISSING', '相框引用了恢复后相册里不存在的照片');
          }
        }
      }
    }
  }
}

interface PrepareInput {
  userId: string;
  characterId: string;
  authKind: RestoreAuthorization['kind'];
  nowIso: string;
}

interface PreparedRestore {
  userId: string;
  characterId: string;
  nowIso: string;
  beforeHead: CharacterHeadRow;
  beforeSaves: FullSaveRow;
  nextBundle: PlayBundleRoot;
  nextJson: string;
  coreRow: DomainRow;
  coreContent: Record<string, unknown>;
  domainRowsBefore: DomainRow[];
  restorableRows: Map<RestorableDomainKey, DomainRow>;
  nextSlices: Map<string, DomainSlice>;
  sessionsBefore: WriterSessionRow[];
  protectedBefore: ProtectedTableSnapshot;
  pendingBefore: PendingOrderSnapshot;
  newVersion: number;
  newDataEpoch: number;
  newWriterEpoch: number;
  photoRefs: string[];
}

function parseCurrentBundle(rawJson: string, characterId: string): PlayBundleRoot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    restoreFail('CURRENT_STATE_INVALID', '当前角色存档正文无法解析，拒绝在不可验证状态上恢复');
  }
  const validation = validateSaveBundle(parsed);
  if (!validation.ok) {
    restoreFail('CURRENT_STATE_INVALID', `当前角色存档未通过校验：${validation.errors[0] ?? 'invalid'}`);
  }
  if (validation.profiles.length !== 1) restoreFail('CURRENT_STATE_INVALID', '当前角色存档包含多个角色');
  const bundle = parsed as PlayBundleRoot;
  const inner = bundle.profiles[0] && isRecord(bundle.profiles[0].profile) ? bundle.profiles[0].profile : null;
  if (!inner || String(inner.characterId) !== characterId) restoreFail('CURRENT_STATE_INVALID', '当前角色存档 id 不匹配');
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_SAVE_BYTES) restoreFail('CURRENT_STATE_INVALID', '当前角色存档超过体积上限');
  return bundle;
}

function prepareRestore(db: Db, input: PrepareInput, source: LoadedSource): PreparedRestore {
  const { userId, characterId, nowIso } = input;
  const user = db.raw.prepare('SELECT 1 AS ok FROM users WHERE id = ?').get(userId) as { ok?: number } | undefined;
  if (!user) restoreFail('USER_NOT_FOUND', '角色所属账号不存在');
  const saves = readFullSaveRow(db, userId, characterId);
  if (!saves) restoreFail('CHARACTER_NOT_FOUND', '找不到目标角色');
  if (saves.deleted_at !== null) restoreFail('CHARACTER_DELETED', '目标角色已删除；保留删除事实，禁止通过恢复复活');
  const head = readHead(db, userId, characterId);
  if (!head) restoreFail('CHARACTER_NOT_MIGRATED', '目标角色尚未完成服务端存储升级，先执行离线升级而不是恢复');
  if (head.deleted_at !== null) restoreFail('CHARACTER_DELETED', '目标角色 head 已标记删除；保留删除事实，禁止通过恢复复活');
  if (typeof saves.save_json !== 'string' || saves.save_json.length === 0) restoreFail('CURRENT_STATE_INVALID', '目标角色缺少存档正文');
  if (!Number.isSafeInteger(head.version) || head.version < 1 || head.version !== saves.server_revision) {
    restoreFail('CURRENT_STATE_INVALID', '目标角色 head 版本与存档记录不一致');
  }
  if (!Number.isSafeInteger(head.data_epoch) || head.data_epoch < 1 || !Number.isSafeInteger(head.writer_epoch) || head.writer_epoch < 0) {
    restoreFail('CURRENT_STATE_INVALID', '目标角色 head 的代次字段不合法');
  }
  if (!isPlayMapId(head.map_id)) restoreFail('CURRENT_STATE_INVALID', '目标角色 head 地图键不合法');

  const currentBundle = parseCurrentBundle(saves.save_json, characterId);
  const domainRows = readDomainRows(db, userId, characterId);
  const expectedMapByDomain = new Map<string, string>(PLAY_DOMAIN_KEYS.map((key: PlayDomainKey) => [key, key === 'core' ? PLAY_GLOBAL_DOMAIN_MAP : key]));
  for (const row of domainRows) {
    if (row.format_version > DOMAIN_FORMAT_VERSION) {
      restoreFail('FUTURE_FORMAT_VERSION', `持久域 ${row.domain_key} 来自更新的格式版本 ${row.format_version}，拒绝覆盖或降级`);
    }
    const expectedMap = expectedMapByDomain.get(row.domain_key);
    if (expectedMap !== undefined && row.map_id !== expectedMap) {
      restoreFail('CURRENT_STATE_INVALID', `持久域 ${row.domain_key} 的地图键不匹配`);
    }
  }

  const coreRows = domainRows.filter((row) => row.domain_key === 'core');
  if (coreRows.length !== 1) restoreFail('CURRENT_STATE_INVALID', '目标角色缺少唯一的核心持久域');
  const coreRow = coreRows[0]!;
  if (coreRow.map_id !== PLAY_GLOBAL_DOMAIN_MAP || coreRow.format_version !== DOMAIN_FORMAT_VERSION) {
    restoreFail('CURRENT_STATE_INVALID', '核心持久域的格式版本或地图键不受支持');
  }
  if (sha256HexOf(coreRow.content_json) !== coreRow.content_hash) restoreFail('CURRENT_STATE_INVALID', '核心持久域内容摘要损坏');
  let parsedCore: unknown;
  try {
    parsedCore = JSON.parse(coreRow.content_json);
  } catch {
    restoreFail('CURRENT_STATE_INVALID', '核心持久域内容无法解析');
  }
  if (!isRecord(parsedCore) || canonicalJson(parsedCore) !== canonicalJson(coreFieldsOfBundle(currentBundle))) {
    restoreFail('CORE_STATE_MISMATCH', '当前核心持久域与存档正文不一致，拒绝在不可验证状态上恢复');
  }

  const restorableRows = new Map<RestorableDomainKey, DomainRow>();
  for (const key of RESTORABLE_DOMAIN_KEYS) {
    const matches = domainRows.filter((row) => row.domain_key === key);
    if (matches.length > 1) restoreFail('CURRENT_STATE_INVALID', `持久域 ${key} 存在多条冲突记录`);
    const row = matches[0];
    if (!row) continue;
    if (!Number.isInteger(row.domain_version) || row.domain_version < 0) {
      restoreFail('CURRENT_STATE_INVALID', `持久域 ${key} 的域版本不合法`);
    }
    restorableRows.set(key, row);
  }

  const sessionsBefore = readWriterSessionRows(db, userId, characterId);
  if (input.authKind === 'pre-write' && sessionsBefore.some((session) => session.active === 1)) {
    restoreFail('WRITES_NOT_STOPPED', '检测到活动写入会话；写入前恢复必须先停止服务并关闭页面写入');
  }
  const protectedBefore = captureProtectedTables(db, userId, characterId);
  const pendingBefore = capturePendingOrders(db, userId, characterId);
  const marks = readEpochHighWaterMarks(db, userId, characterId);
  const newDataEpoch = Math.max(head.data_epoch, marks.maxEpoch) + 1;
  const newVersion = Math.max(head.version, saves.server_revision, marks.maxVersion) + 1;
  const newWriterEpoch = head.writer_epoch + 1;
  if (!Number.isSafeInteger(newDataEpoch) || !Number.isSafeInteger(newVersion) || !Number.isSafeInteger(newWriterEpoch)) {
    restoreFail('CURRENT_STATE_INVALID', '版本或代次超出安全整数范围');
  }

  const sourceSlices = new Map<string, DomainSlice>();
  for (const slice of splitBundleToDomains(source.bundle)) sourceSlices.set(slice.domainKey, slice);
  const sourceHome = sourceSlices.get('home');
  const sourceGarden = sourceSlices.get('garden');
  const sourceEnglish = sourceSlices.get('english');
  const sourceAlbum = sourceSlices.get('album');
  if (!sourceHome || !sourceGarden || !sourceEnglish || !sourceAlbum) {
    restoreFail('SOURCE_INCOMPLETE', '恢复来源缺少需要重建的非权威域');
  }

  const core = structuredClone(parsedCore) as Record<string, unknown>;
  const sourceProfile = source.bundle.profiles[0] as Record<string, unknown>;
  const currentRooms: unknown[] = Array.isArray(currentBundle.profiles[0]?.rooms) ? currentBundle.profiles[0]!.rooms : [];
  const sourceHomeRooms: unknown[] = Array.isArray(sourceHome.content.rooms) ? sourceHome.content.rooms : [];
  const homeRoomId = `${characterId}:home`;
  // home 房间取自恢复源；bakery 等不可恢复房间保持当前镜像原值，不能随恢复丢失。
  const keptRooms = currentRooms.filter((room) => !isRecord(room) || room.roomId !== homeRoomId);
  const nextProfile: Record<string, unknown> = {
    profile: structuredClone(core.profile),
    progress: structuredClone(core.progress),
    inventory: structuredClone(core.inventory),
    rooms: [...structuredClone(sourceHomeRooms), ...structuredClone(keptRooms)],
    pet: structuredClone(core.pet),
    npcs: structuredClone(core.npcs),
    quests: structuredClone(core.quests),
    album: structuredClone(sourceProfile.album),
    learning: structuredClone(sourceEnglish.content.learning),
    settings: structuredClone(core.settings),
    garden: structuredClone(sourceGarden.content.garden),
  };
  const formatVersion = currentBundle.formatVersion;
  if (typeof formatVersion !== 'number') restoreFail('CURRENT_STATE_INVALID', '当前角色存档缺少格式版本');
  // 信封整体保留当前 core 记录的原值（含 exportedAt / app / formatVersion），确保 core 域逐字节不变。
  const nextBundle: PlayBundleRoot = {
    format: currentBundle.format,
    formatVersion,
    ...(currentBundle.exportedAt !== undefined ? { exportedAt: currentBundle.exportedAt } : {}),
    ...(currentBundle.app !== undefined ? { app: structuredClone(currentBundle.app) } : {}),
    profiles: [nextProfile],
  };
  const nextValidation = validateSaveBundle(nextBundle);
  if (!nextValidation.ok) {
    restoreFail('RESTORE_VALIDATION_FAILED', `重建后的存档未通过校验：${nextValidation.errors[0] ?? 'invalid'}`, {
      errors: nextValidation.errors.slice(0, 10),
    });
  }
  if (nextValidation.profiles.length !== 1) restoreFail('RESTORE_VALIDATION_FAILED', '重建后的存档角色数量不正确');

  const photoRefs = assertTargetPhotoRefsPresent(db, userId, characterId, nextBundle);
  validateFurnitureAndPhotoWallRefs(nextBundle);

  const nextSlices = new Map<string, DomainSlice>();
  for (const slice of splitBundleToDomains(nextBundle)) nextSlices.set(slice.domainKey, slice);
  for (const key of RESTORABLE_DOMAIN_KEYS) {
    const expected = sourceSlices.get(key);
    const actual = nextSlices.get(key);
    if (!expected || !actual || actual.contentJson !== expected.contentJson || actual.contentHash !== expected.contentHash || actual.mapId !== expected.mapId) {
      restoreFail('RESTORE_INTERNAL_INVARIANT', `重建后的 ${key} 域与恢复来源不一致`);
    }
  }
  const nextCore = nextSlices.get('core');
  if (!nextCore) restoreFail('RESTORE_INTERNAL_INVARIANT', '重建后的存档缺少核心域');
  let nextCoreContent: unknown;
  try {
    nextCoreContent = JSON.parse(nextCore.contentJson);
  } catch {
    restoreFail('RESTORE_INTERNAL_INVARIANT', '重建后的核心域无法解析');
  }
  if (canonicalJson(nextCoreContent) !== canonicalJson(parsedCore)) {
    restoreFail('RESTORE_INTERNAL_INVARIANT', '重建后的核心域与当前核心域不一致');
  }

  const nextJson = JSON.stringify(nextBundle);
  const nextBytes = Buffer.byteLength(nextJson, 'utf8');
  if (nextBytes > MAX_SAVE_BYTES) restoreFail('RESTORE_VALIDATION_FAILED', '重建后的存档超过服务端体积上限');

  return {
    userId,
    characterId,
    nowIso,
    beforeHead: head,
    beforeSaves: saves,
    nextBundle,
    nextJson,
    coreRow,
    coreContent: parsedCore,
    domainRowsBefore: domainRows,
    restorableRows,
    nextSlices,
    sessionsBefore,
    protectedBefore,
    pendingBefore,
    newVersion,
    newDataEpoch,
    newWriterEpoch,
    photoRefs,
  };
}

function applyRestore(
  db: Db,
  prepared: PreparedRestore,
): { restoredDomains: RestorableDomainKey[]; unchangedDomains: RestorableDomainKey[] } {
  const { userId, characterId, nowIso } = prepared;
  if (prepared.sessionsBefore.some((session) => session.active === 1)) {
    db.raw
      .prepare('UPDATE character_writer_sessions SET active = 0, closed_at = ? WHERE user_id = ? AND character_id = ? AND active = 1')
      .run(nowIso, userId, characterId);
  }
  const headUpdate = db.raw
    .prepare(
      `UPDATE character_heads SET version = ?, data_epoch = ?, writer_epoch = ?, writer_session_id = NULL, updated_at = ?
       WHERE user_id = ? AND character_id = ? AND deleted_at IS NULL AND version = ? AND data_epoch = ? AND writer_epoch = ?`,
    )
    .run(
      prepared.newVersion,
      prepared.newDataEpoch,
      prepared.newWriterEpoch,
      nowIso,
      userId,
      characterId,
      prepared.beforeHead.version,
      prepared.beforeHead.data_epoch,
      prepared.beforeHead.writer_epoch,
    );
  if (Number(headUpdate.changes) !== 1) restoreFail('CURRENT_STATE_CHANGED', '角色 head 在恢复过程中发生变化，已回滚');

  const savesUpdate = db.raw
    .prepare(
      `UPDATE saves SET server_revision = ?, save_json = ?, size_bytes = ?, updated_at = ?, deleted_at = NULL
       WHERE user_id = ? AND character_id = ? AND deleted_at IS NULL AND server_revision = ? AND save_json IS NOT NULL`,
    )
    .run(prepared.newVersion, prepared.nextJson, Buffer.byteLength(prepared.nextJson, 'utf8'), nowIso, userId, characterId, prepared.beforeSaves.server_revision);
  if (Number(savesUpdate.changes) !== 1) restoreFail('CURRENT_STATE_CHANGED', '角色存档记录在恢复过程中发生变化，已回滚');

  const insertDomain = db.raw.prepare(
    `INSERT INTO character_domains
       (user_id, character_id, domain_key, map_id, format_version, domain_version, content_json, content_hash, last_changed_version, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateDomain = db.raw.prepare(
    `UPDATE character_domains
     SET format_version = ?, domain_version = ?, content_json = ?, content_hash = ?, last_changed_version = ?, updated_at = ?
     WHERE user_id = ? AND character_id = ? AND domain_key = ? AND map_id = ? AND domain_version = ?`,
  );
  const restoredDomains: RestorableDomainKey[] = [];
  const unchangedDomains: RestorableDomainKey[] = [];
  for (const key of RESTORABLE_DOMAIN_KEYS) {
    const slice = prepared.nextSlices.get(key);
    if (!slice) restoreFail('RESTORE_INTERNAL_INVARIANT', `缺少目标域 ${key}`);
    const existing = prepared.restorableRows.get(key);
    if (
      existing &&
      existing.content_json === slice.contentJson &&
      existing.content_hash === slice.contentHash &&
      existing.format_version === DOMAIN_FORMAT_VERSION
    ) {
      unchangedDomains.push(key);
      continue;
    }
    if (existing) {
      const nextDomainVersion = existing.domain_version + 1;
      const result = updateDomain.run(
        DOMAIN_FORMAT_VERSION,
        nextDomainVersion,
        slice.contentJson,
        slice.contentHash,
        prepared.newVersion,
        nowIso,
        userId,
        characterId,
        key,
        slice.mapId,
        existing.domain_version,
      );
      if (Number(result.changes) !== 1) restoreFail('CURRENT_STATE_CHANGED', `持久域 ${key} 在恢复过程中发生变化，已回滚`);
    } else {
      const result = insertDomain.run(
        userId,
        characterId,
        key,
        slice.mapId,
        DOMAIN_FORMAT_VERSION,
        1,
        slice.contentJson,
        slice.contentHash,
        prepared.newVersion,
        nowIso,
      );
      if (Number(result.changes) !== 1) restoreFail('RECONCILE_FAILED', `写入持久域 ${key} 失败`);
    }
    restoredDomains.push(key);
  }
  return { restoredDomains, unchangedDomains };
}

function reconcileFailure(message: string): never {
  restoreFail('RECONCILE_FAILED', message);
}

function reconcileRestore(
  db: Db,
  prepared: PreparedRestore,
  restoredDomains: RestorableDomainKey[],
  unchangedDomains: RestorableDomainKey[],
): void {
  const { userId, characterId, nowIso } = prepared;
  const head = readHead(db, userId, characterId);
  if (!head) reconcileFailure('恢复后缺少 head');
  if (head.version !== prepared.newVersion) reconcileFailure('恢复后 head 版本不正确');
  if (head.data_epoch !== prepared.newDataEpoch) reconcileFailure('恢复后数据代次不正确');
  if (head.writer_epoch !== prepared.newWriterEpoch) reconcileFailure('恢复后写入代次不正确');
  if (head.writer_session_id !== null) reconcileFailure('恢复后 head 仍绑定写入会话');
  if (head.deleted_at !== null) reconcileFailure('恢复后出现了删除标记');
  if (head.map_id !== prepared.beforeHead.map_id) reconcileFailure('恢复改变了角色当前地图');
  if (head.created_at !== prepared.beforeHead.created_at || head.updated_at !== nowIso) reconcileFailure('恢复后 head 时间字段不正确');

  const saves = readFullSaveRow(db, userId, characterId);
  if (!saves) reconcileFailure('恢复后缺少 saves 记录');
  if (saves.deleted_at !== null) reconcileFailure('恢复后 saves 删除标记被改变');
  if (saves.server_revision !== prepared.newVersion) reconcileFailure('恢复后 saves 版本不正确');
  if (saves.created_at !== prepared.beforeSaves.created_at) reconcileFailure('恢复改变了 saves 创建时间');
  if (saves.summary_json !== prepared.beforeSaves.summary_json) reconcileFailure('恢复改变了当前核心摘要');
  if (saves.schema_version !== prepared.beforeSaves.schema_version || saves.content_version !== prepared.beforeSaves.content_version) {
    reconcileFailure('恢复改变了存档 schema/内容版本');
  }
  if (saves.updated_at !== nowIso) reconcileFailure('恢复后 saves 更新时间不正确');
  if (saves.save_json !== prepared.nextJson) reconcileFailure('恢复后 saves 正文与重建结果不一致');
  if (saves.size_bytes !== prepared.nextJson.length && saves.size_bytes !== Buffer.byteLength(prepared.nextJson, 'utf8')) {
    reconcileFailure('恢复后 saves 体积字段不正确');
  }
  let reparsed: unknown;
  try {
    reparsed = JSON.parse(saves.save_json);
  } catch {
    reconcileFailure('恢复后 saves 正文无法解析');
  }
  if (canonicalJson(reparsed) !== canonicalJson(prepared.nextBundle)) reconcileFailure('恢复后 saves 正文语义不一致');

  const domainRowsAfter = readDomainRows(db, userId, characterId);
  const byKey = new Map(domainRowsAfter.map((row) => [`${row.domain_key}:${row.map_id}`, row]));
  const coreAfter = byKey.get('core:*');
  if (!coreAfter || canonicalJson(coreAfter) !== canonicalJson(prepared.coreRow)) reconcileFailure('恢复改动了核心持久域（权威数据）');
  for (const row of prepared.domainRowsBefore) {
    if ((RESTORABLE_DOMAIN_KEYS as readonly string[]).includes(row.domain_key)) continue;
    const after = byKey.get(`${row.domain_key}:${row.map_id}`);
    if (!after || canonicalJson(after) !== canonicalJson(row)) reconcileFailure(`恢复改动了不可恢复的持久域 ${row.domain_key}`);
  }
  for (const row of domainRowsAfter) {
    if ((RESTORABLE_DOMAIN_KEYS as readonly string[]).includes(row.domain_key)) continue;
    // 已知但不可恢复的域（核心/其它地图）与未知行都必须原样保留，不能新增、改写或丢失。
    if (!prepared.domainRowsBefore.some((before) => canonicalJson(before) === canonicalJson(row))) {
      reconcileFailure(`恢复改动或写入了不可恢复的持久域 ${row.domain_key}`);
    }
  }
  const insertedRestorableCount = RESTORABLE_DOMAIN_KEYS.filter(
    (key) => !prepared.restorableRows.has(key) && restoredDomains.includes(key),
  ).length;
  if (domainRowsAfter.length !== prepared.domainRowsBefore.length + insertedRestorableCount) {
    reconcileFailure('恢复改变了持久域行数量');
  }
  for (const key of RESTORABLE_DOMAIN_KEYS) {
    const slice = prepared.nextSlices.get(key);
    if (!slice) reconcileFailure(`缺少目标域 ${key}`);
    const row = byKey.get(`${key}:${slice.mapId}`);
    if (!row) reconcileFailure(`恢复后缺少持久域 ${key}`);
    if (row.format_version !== DOMAIN_FORMAT_VERSION) reconcileFailure(`恢复后持久域 ${key} 格式版本不正确`);
    if (row.content_json !== slice.contentJson || row.content_hash !== slice.contentHash) reconcileFailure(`恢复后持久域 ${key} 内容不一致`);
    if (sha256HexOf(row.content_json) !== row.content_hash) reconcileFailure(`恢复后持久域 ${key} 摘要校验失败`);
    const existing = prepared.restorableRows.get(key);
    if (unchangedDomains.includes(key)) {
      if (restoredDomains.includes(key)) reconcileFailure(`持久域 ${key} 同时被记录为已恢复与未变化`);
      if (!existing || canonicalJson(row) !== canonicalJson(existing)) reconcileFailure(`恢复改动了未变化的持久域 ${key}`);
      continue;
    }
    if (!restoredDomains.includes(key)) reconcileFailure(`持久域 ${key} 未记录恢复结果`);
    if (row.last_changed_version !== prepared.newVersion) reconcileFailure(`恢复后持久域 ${key} 最后变更版本不正确`);
    if (row.updated_at !== nowIso) reconcileFailure(`恢复后持久域 ${key} 更新时间不正确`);
    const expectedDomainVersion = existing ? existing.domain_version + 1 : 1;
    if (row.domain_version !== expectedDomainVersion) reconcileFailure(`恢复后持久域 ${key} 域版本不正确`);
  }

  const sessionsAfter = readWriterSessionRows(db, userId, characterId);
  if (!writerSessionsClosedAsExpected(prepared.sessionsBefore, sessionsAfter, true, nowIso)) {
    reconcileFailure('恢复后写入会话未按代次隔离关闭或发生意外变化');
  }
  const pendingAfter = capturePendingOrders(db, userId, characterId);
  if (!pendingOrderSnapshotEquals(prepared.pendingBefore, pendingAfter)) reconcileFailure('恢复改动了待结订单/工单');
  const protectedAfter = captureProtectedTables(db, userId, characterId);
  if (!protectedSnapshotEquals(prepared.protectedBefore, protectedAfter)) {
    reconcileFailure('恢复改动了受保护的照片/账本/交易历史/回执/备份数据');
  }
  const marksAfter = readEpochHighWaterMarks(db, userId, characterId);
  if (marksAfter.maxEpoch >= prepared.newDataEpoch || marksAfter.maxVersion >= prepared.newVersion) {
    reconcileFailure('恢复后的数据代次/版本未能隔离旧回执');
  }
}

/**
 * 单角色恢复（同步、显式调用、离线）。只重建 home / garden / english / album 四个非核心域，
 * 保留当前核心资产、待结订单、交易账本、照片/备份与删除事实；成功后提升版本与数据代次。
 */
export function restoreCharacter(db: Db, options: RestoreCharacterOptions): RestoreCharacterResult {
  if (!isRecord(options)) restoreFail('INVALID_ARGUMENT', '缺少恢复选项');
  const authKind = resolveAuthorization((options as unknown as Record<string, unknown>).authorization);
  const operator = requireText(options.operator, 'operator', 200);
  const reason = requireText(options.reason, 'reason', 1000);
  const userId = requireId(options.userId, 'userId');
  const characterId = requireId(options.characterId, 'characterId');
  assertTargetDatabase(db);
  const source = loadSource(db, { userId, characterId, source: options.source, backupId: options.backupId });
  const nowIso = typeof options.nowIso === 'string' && options.nowIso.length > 0 ? options.nowIso : new Date().toISOString();

  try {
    return db.tx(() => {
      const prepared = prepareRestore(db, { userId, characterId, authKind, nowIso }, source);
      const { restoredDomains, unchangedDomains } = applyRestore(db, prepared);
      reconcileRestore(db, prepared, restoredDomains, unchangedDomains);
      const audit: RestoreAuditRecord = {
        action: 'restore-character',
        result: 'restored',
        operator,
        reason,
        backupId: source.backupId,
        authorization: authKind,
        userId,
        characterId,
        source: source.auditSource,
        beforeVersion: prepared.beforeHead.version,
        afterVersion: prepared.newVersion,
        beforeDataEpoch: prepared.beforeHead.data_epoch,
        afterDataEpoch: prepared.newDataEpoch,
        beforeWriterEpoch: prepared.beforeHead.writer_epoch,
        afterWriterEpoch: prepared.newWriterEpoch,
        restoredDomains,
        unchangedDomains,
        finishedAt: nowIso,
      };
      return {
        userId,
        characterId,
        before: {
          version: prepared.beforeHead.version,
          dataEpoch: prepared.beforeHead.data_epoch,
          writerEpoch: prepared.beforeHead.writer_epoch,
          mapId: prepared.beforeHead.map_id,
          deletedAt: null,
        },
        after: {
          version: prepared.newVersion,
          dataEpoch: prepared.newDataEpoch,
          writerEpoch: prepared.newWriterEpoch,
          writerSessionId: null,
          mapId: prepared.beforeHead.map_id,
          deletedAt: null,
        },
        restoredDomains,
        unchangedDomains,
        preservedCoreDomain: 'core',
        photoRefs: prepared.photoRefs,
        audit,
      };
    });
  } catch (error) {
    if (error instanceof RestoreCharacterError) throw error;
    restoreFail('RESTORE_FAILED', `恢复失败并已回滚：${sanitizeErrorText(error instanceof Error ? error.message : String(error))}`);
  }
}
