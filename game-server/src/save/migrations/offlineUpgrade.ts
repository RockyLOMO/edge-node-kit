/**
 * 69 号 T15：服务端存档存储的一次性离线拆分与后续格式升级。
 *
 * 本模块只提供**离线运维函数**，不注册路由、不监听启动、不自动扫描或修改
 * `game-server/data` 等真实数据目录；只能在服务停写、由运维在副本/备份上明确调用。
 *
 * 职责：
 * - 校验升级前 SQLite 备份确实可打开、完整、与当前待升级数据一致（只读校验，不改备份）；
 * - 对 `saves` 中的旧服务端角色（含删除标记、照片引用、待结订单与权威资产表）逐角色
 *   在一个 SQLite 事务里拆分 `character_domains`、写入 `character_heads` 与
 *   `domain_migrations`，并在提交前逐角色对账（余额、物品、容器位置、房间布局、任务领取、
 *   照片引用、待结订单、权威账本与删除标记）；每批最多 100 个角色；
 * - 坏记录只回滚该角色并留下 `domain_migrations.status = 'failed'`，其余角色继续；
 *   重跑时已完成角色净变化为 0，失败角色仅在原失败记录上续跑；
 * - 已有 head 但尚未拆分的角色升级时提升 `data_epoch` 与 `writer_epoch`、关闭活动写入会话，
 *   旧代次回执与旧写入者被代次隔离；不覆盖/删除任何未知数据或未来版本数据。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { LATEST_DB_VERSION, type Db } from '../../db.ts';
import {
  DOMAIN_FORMAT_VERSION,
  albumIndexOf,
  assertPlayBundle,
  mergeDomainsToBundle,
  splitBundleToDomains,
  type DomainRow,
  type DomainSlice,
  type PlayBundleRoot,
} from '../projection.ts';
import { isPlayDomainKey, isPlayMapId } from '../mapRegistry.ts';
import {
  readDomainRows,
  readHead,
  readSaveMirror,
  summarizeBundle as summarizeBundleForMirror,
  type CharacterHeadRow,
  type WriterSessionRow,
} from '../domainStore.ts';
import {
  MAX_PHOTO_BYTES,
  MAX_SAVE_BYTES,
  SAVE_SCHEMA_VERSION,
  photoRefsOf,
  validateSaveBundle,
} from '../../../../shared/save/save-schema.ts';
import { inspectPng } from '../../../../shared/save/png.ts';
import {
  PLAY_DOMAIN_KEYS,
  PLAY_GLOBAL_DOMAIN_MAP,
  type PlayDomainKey,
  type PlayMapId,
} from '../../../../shared/save/playProtocol.ts';

export const DEFAULT_OFFLINE_UPGRADE_BATCH_SIZE = 100;
export const MAX_OFFLINE_UPGRADE_BATCH_SIZE = 100;
/** 旧存储没有持久域行；升级写入目标格式版本（只增不减）。 */
export const OFFLINE_UPGRADE_FROM_VERSION = 0 as const;
export const OFFLINE_UPGRADE_TO_VERSION = DOMAIN_FORMAT_VERSION;

export class OfflineUpgradeError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'OfflineUpgradeError';
    this.code = code;
    this.details = details;
  }
}

class CharacterIsolationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CharacterIsolationError';
    this.code = code;
  }
}

export interface FullSaveRow {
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

export interface OfflineUpgradeOptions {
  /**
   * 必填：升级前生成的 SQLite 一致性备份。函数会只读校验它可打开、完整，并且与当前库的
   * 未变异数据/待迁移角色原始行一致；不会自动创建或修改备份。
   */
  backupFile: string;
  /** 每批角色数，默认且最大 100。 */
  batchSize?: number;
  /** 本次最多处理多少个角色（批量演练/中断后续跑用）；默认处理全部。 */
  maxCharacters?: number;
  /** 续跑游标：只处理排序在该 (user_id, character_id) 之后的角色。 */
  after?: { userId: string; characterId: string } | null;
  /** 固定时间戳（测试/演练用）；省略时使用当前 UTC 时间。 */
  nowIso?: string;
}

export interface OfflineUpgradeBackupCheck {
  file: string;
  userVersion: number;
  tablesVerified: number;
  rowsVerified: number;
  savesVerified: number;
}

export interface OfflineUpgradeAssetSummary {
  coins: number;
  ownedItems: number;
  ownedThemes: number;
  inventoryFurniture: number;
  placedFurniture: number;
  rooms: number;
  stacks: number;
  bags: number;
  questsClaimed: number;
  photoRefs: number;
  pendingOrders: number;
}

export interface OfflineUpgradeReconcileSummary extends OfflineUpgradeAssetSummary {
  protectedTables: number;
  assetSummaryUnchanged: boolean;
  protectedTablesUnchanged: boolean;
  pendingOrdersUnchanged: boolean;
}

export interface OfflineUpgradeCharacterReport {
  userId: string;
  characterId: string;
  outcome: 'migrated' | 'already_current' | 'failed';
  kind: 'active' | 'deleted' | 'unknown';
  version?: number;
  dataEpoch?: number;
  mapId?: string;
  domains?: number;
  reconcile?: OfflineUpgradeReconcileSummary;
  error?: string;
}

export interface OfflineUpgradeFailure {
  userId: string;
  characterId: string;
  error: string;
}

export interface OfflineUpgradeReport {
  targetFormatVersion: number;
  databaseVersion: number;
  backup: OfflineUpgradeBackupCheck;
  batchSize: number;
  totalCharacters: number;
  batches: number;
  attempted: number;
  migrated: number;
  alreadyCurrent: number;
  failed: number;
  tombstoned: number;
  empty: boolean;
  hasMore: boolean;
  resumeAfter: { userId: string; characterId: string } | null;
  reconciled: boolean;
  startedAt: string;
  finishedAt: string;
  characters: OfflineUpgradeCharacterReport[];
  failures: OfflineUpgradeFailure[];
}

// ───────────────────── 通用辅助（同时供 restoreCharacter.ts 复用） ─────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function sha256HexOf(data: string | Uint8Array): string {
  const hash = createHash('sha256');
  if (typeof data === 'string') hash.update(data);
  else hash.update(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  return hash.digest('hex');
}

/** 与键顺序无关的稳定 JSON，用于深比较与审计（不用于落盘格式）。 */
export function canonicalJson(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (input === null || typeof input === 'string' || typeof input === 'number' || typeof input === 'boolean') return input;
    if (input instanceof Uint8Array) return { $blobBase64: Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString('base64') };
    if (Array.isArray(input)) return input.map((item) => (item === undefined ? null : normalize(item)));
    if (typeof input === 'object') {
      const source = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) {
        const item = source[key];
        if (item !== undefined) out[key] = normalize(item);
      }
      return out;
    }
    return String(input);
  };
  return JSON.stringify(normalize(value));
}

export function sanitizeErrorText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 500);
}

function describeError(error: unknown): string {
  if (error instanceof CharacterIsolationError) return sanitizeErrorText(`${error.code}: ${error.message}`);
  if (error instanceof OfflineUpgradeError) return sanitizeErrorText(`${error.code}: ${error.message}`);
  if (error instanceof Error) return sanitizeErrorText(`UNEXPECTED: ${error.message}`);
  return sanitizeErrorText('UNEXPECTED: unknown error');
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function userTables(raw: DatabaseSync): string[] {
  return (
    raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function rowCount(raw: DatabaseSync, table: string): number {
  const row = raw.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).get() as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

interface DigestResult {
  rows: number;
  digest: string;
}

function digestStatement(stmt: ReturnType<DatabaseSync['prepare']>, params: Array<string | number | null>): DigestResult {
  interface Step<T> {
    done?: boolean;
    value?: T;
  }
  const iterator = stmt.iterate(...params) as unknown as { next(): Step<Record<string, unknown>> };
  const acc = new Uint8Array(32);
  let rows = 0;
  for (;;) {
    const step = iterator.next();
    if (step.done) break;
    const row = step.value ?? {};
    const hash = createHash('sha256');
    for (const key of Object.keys(row).sort()) {
      hash.update(key);
      hash.update('\u0000');
      const value = row[key];
      if (value === null || value === undefined) {
        hash.update('n');
      } else if (value instanceof Uint8Array) {
        hash.update(`b:${value.byteLength}:`);
        hash.update(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      } else if (typeof value === 'number') {
        hash.update(`d:${String(value)}`);
      } else if (typeof value === 'bigint') {
        hash.update(`i:${value.toString()}`);
      } else if (typeof value === 'string') {
        hash.update(`s:${value}`);
      } else {
        hash.update(`?:${String(value)}`);
      }
      hash.update('\u001f');
    }
    hash.update('\u001e');
    const rowDigest = hash.digest();
    for (let i = 0; i < 32; i += 1) acc[i] = ((acc[i] ?? 0) + (rowDigest[i] ?? 0)) & 0xff;
    rows += 1;
  }
  return { rows, digest: Buffer.from(acc).toString('hex') };
}

function tableDigest(raw: DatabaseSync, table: string): DigestResult {
  return digestStatement(raw.prepare(`SELECT * FROM ${quoteIdent(table)}`), []);
}

/**
 * 迁移/恢复绝不允许改动的按角色权威数据表（照片、备份、账本、待结订单、消息、学习/环境记录、
 * 动作回执、切图记录、登录会话等）。任何写操作完成前的对账都会比对整表摘要。
 */
export const PROTECTED_CHARACTER_TABLES: readonly string[] = [
  'save_backups',
  'save_requests',
  'photos',
  'photo_refs',
  'economy_operations',
  'economy_claimed_events',
  'bank_deposits',
  'bank_interest_ledger',
  'phone_messages',
  'phone_chats',
  'market_work_tasks',
  'shop_visits',
  'shop_operations',
  'bus_cards',
  'bus_rides',
  'bus_work_tasks',
  'bus_work_progress',
  'bus_driver_shift_closures',
  'weather_wish_days',
  'weather_wishes',
  'weather_wish_receipts',
  'weather_environments',
  'service_work_tasks',
  'action_receipts',
  'action_cancellations',
  'character_transitions',
  'map_prep_tickets',
  'character_sessions',
  'character_kicks',
];

export type ProtectedTableSnapshot = Record<string, DigestResult>;

/** 读取一个角色在指定受保护表里的行摘要（默认全部受保护表；对 BLOB 逐字节参与摘要，内存有界）。 */
export function captureProtectedTables(
  db: Db,
  userId: string,
  characterId: string,
  tables: readonly string[] = PROTECTED_CHARACTER_TABLES,
): ProtectedTableSnapshot {
  const snapshot: ProtectedTableSnapshot = {};
  for (const table of tables) {
    snapshot[table] = digestStatement(
      db.raw.prepare(`SELECT * FROM ${quoteIdent(table)} WHERE user_id = ? AND character_id = ?`),
      [userId, characterId],
    );
  }
  return snapshot;
}

export function protectedSnapshotEquals(a: ProtectedTableSnapshot, b: ProtectedTableSnapshot): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

export function protectedRowCount(snapshot: ProtectedTableSnapshot): number {
  let total = 0;
  for (const entry of Object.values(snapshot)) total += entry.rows;
  return total;
}

export interface PendingOrderSnapshot {
  rows: number;
  digest: string;
  byTable: Record<string, number>;
}

const PENDING_ORDER_QUERIES: ReadonlyArray<{ table: string; where: string }> = [
  { table: 'shop_operations', where: "status = 'started'" },
  { table: 'market_work_tasks', where: "status = 'active'" },
  { table: 'service_work_tasks', where: "status IN ('issued', 'servicing', 'ready_checkout')" },
  { table: 'bus_work_tasks', where: "status = 'issued'" },
  { table: 'bus_rides', where: "status IN ('reserved', 'paid', 'aboard')" },
];

/** 待结订单/工单快照：只用只读查询，逐表与整体摘要都必须保持不变。 */
export function capturePendingOrders(db: Db, userId: string, characterId: string): PendingOrderSnapshot {
  const lines: string[] = [];
  const byTable: Record<string, number> = {};
  for (const query of PENDING_ORDER_QUERIES) {
    const rows = db.raw
      .prepare(`SELECT * FROM ${quoteIdent(query.table)} WHERE user_id = ? AND character_id = ? AND ${query.where}`)
      .all(userId, characterId) as Array<Record<string, unknown>>;
    byTable[query.table] = rows.length;
    for (const row of rows) lines.push(`${query.table}:${canonicalJson(row)}`);
  }
  lines.sort();
  return { rows: lines.length, digest: sha256HexOf(lines.join('\n')), byTable };
}

export function pendingOrderSnapshotEquals(a: PendingOrderSnapshot, b: PendingOrderSnapshot): boolean {
  return a.rows === b.rows && a.digest === b.digest && canonicalJson(a.byTable) === canonicalJson(b.byTable);
}

/** 该角色在回执/切图记录里出现过的最大代次与版本（用于提升版本/代次时永不回退）。 */
export function readEpochHighWaterMarks(db: Db, userId: string, characterId: string): { maxEpoch: number; maxVersion: number } {
  const receipt = db.raw
    .prepare('SELECT MAX(data_epoch) AS max_epoch, MAX(result_version) AS max_version FROM action_receipts WHERE user_id = ? AND character_id = ?')
    .get(userId, characterId) as { max_epoch?: number | null; max_version?: number | null } | undefined;
  const transition = db.raw
    .prepare('SELECT MAX(data_epoch) AS max_epoch, MAX(result_version) AS max_version FROM character_transitions WHERE user_id = ? AND character_id = ?')
    .get(userId, characterId) as { max_epoch?: number | null; max_version?: number | null } | undefined;
  const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
  return {
    maxEpoch: Math.max(num(receipt?.max_epoch), num(transition?.max_epoch)),
    maxVersion: Math.max(num(receipt?.max_version), num(transition?.max_version)),
  };
}

/** 当前数据库连接对应的文件路径是否就是传入的备份/快照文件（防止把当前库当成备份）。 */
export function isLiveDatabaseFile(db: Db, file: string): boolean {
  let live: string | null = null;
  try {
    live = db.raw.location();
  } catch {
    live = null;
  }
  if (!live || live === ':memory:' || live === '') return false;
  const normalized = (input: string): string => {
    let abs = resolve(input);
    try {
      abs = realpathSync.native(abs);
    } catch {
      /* 文件可能还不存在：保留 resolve 结果 */
    }
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  };
  return normalized(live) === normalized(file);
}

export function readFullSaveRow(db: Db, userId: string, characterId: string): FullSaveRow | undefined {
  return db.raw
    .prepare(
      `SELECT user_id, character_id, server_revision, schema_version, content_version, save_json, summary_json, size_bytes, created_at, updated_at, deleted_at
       FROM saves WHERE user_id = ? AND character_id = ?`,
    )
    .get(userId, characterId) as FullSaveRow | undefined;
}

function readAllSaveRows(raw: DatabaseSync): FullSaveRow[] {
  return raw
    .prepare(
      `SELECT user_id, character_id, server_revision, schema_version, content_version, save_json, summary_json, size_bytes, created_at, updated_at, deleted_at
       FROM saves ORDER BY user_id, character_id`,
    )
    .all() as unknown as FullSaveRow[];
}

/**
 * 原样读取持久域行（不调用 readDomainRows 的 parseDomainRow）：
 * 未知 domain_key 或非当前格式版本的行必须能被原样保留/隔离，而不能先被通用解析器拒绝或改写。
 */
export function readRawDomainRows(db: Db, userId: string, characterId: string): DomainRow[] {
  return db.raw
    .prepare(
      `SELECT domain_key, map_id, format_version, domain_version, content_json, content_hash, last_changed_version, updated_at
       FROM character_domains WHERE user_id = ? AND character_id = ? ORDER BY domain_key, map_id`,
    )
    .all(userId, characterId) as unknown as DomainRow[];
}

const MAX_PHOTO_SIDE = 4096;
const SHA256_RE = /^[a-f0-9]{64}$/;

export type InlinePhotoCheck = { ok: true } | { ok: false; code: string; message: string };
export type BundlePhotoCheck = { ok: true; photoRefs: string[] } | { ok: false; code: string; message: string };

/** 校验存档正文里的内嵌 pngDataUrl 是可解码且尺寸受控的真实 PNG（不修改任何数据）。 */
export function checkInlinePhotos(bundle: PlayBundleRoot): InlinePhotoCheck {
  const profile = bundle.profiles[0] ?? {};
  const album = Array.isArray(profile.album) ? profile.album : [];
  for (const entry of album) {
    if (!isRecord(entry) || typeof entry.pngDataUrl !== 'string') continue;
    const comma = entry.pngDataUrl.indexOf(',');
    if (comma < 0) return { ok: false, code: 'PHOTO_DATA_INVALID', message: '内嵌照片 dataURL 格式不正确' };
    const data = Buffer.from(entry.pngDataUrl.slice(comma + 1), 'base64');
    if (data.byteLength <= 0 || data.byteLength > MAX_PHOTO_BYTES) {
      return { ok: false, code: 'PHOTO_DATA_INVALID', message: '内嵌照片字节数超出合法范围' };
    }
    const info = inspectPng(data);
    if (!info || info.width > MAX_PHOTO_SIDE || info.height > MAX_PHOTO_SIDE) {
      return { ok: false, code: 'PHOTO_DATA_INVALID', message: '内嵌照片不是有效 PNG 或尺寸超限' };
    }
  }
  return { ok: true };
}

/**
 * 校验存档内嵌照片可读、pngRef 在当前库 photos 表中存在且字节数/SHA-256/PNG 头全部一致。
 * 只读 photos，不删除也不复制图片；返回排序去重后的照片 sha256 列表。
 */
export function checkBundlePhotos(db: Db, userId: string, characterId: string, bundle: PlayBundleRoot): BundlePhotoCheck {
  const inline = checkInlinePhotos(bundle);
  if (!inline.ok) return inline;
  const unique = new Map<string, number>();
  for (const ref of photoRefsOf(bundle.profiles[0] ?? {})) {
    if (!SHA256_RE.test(ref.sha256)) return { ok: false, code: 'PHOTO_REF_INVALID', message: '照片引用 sha256 格式不正确' };
    unique.set(ref.sha256, ref.bytes);
  }
  const stmt = db.raw.prepare('SELECT bytes, data FROM photos WHERE user_id = ? AND character_id = ? AND sha256 = ?');
  for (const sha256 of unique.keys()) {
    const row = stmt.get(userId, characterId, sha256) as { bytes?: number; data?: Uint8Array } | undefined;
    const blob = row?.data instanceof Uint8Array ? Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength) : null;
    if (!row || !blob || blob.byteLength <= 0 || Number(row.bytes) !== blob.byteLength) {
      return { ok: false, code: 'PHOTO_REF_MISSING', message: `照片引用缺少可读取的图片 ${sha256.slice(0, 12)}` };
    }
    if (sha256HexOf(blob) !== sha256) {
      return { ok: false, code: 'PHOTO_REF_HASH_MISMATCH', message: `照片内容哈希与引用不一致 ${sha256.slice(0, 12)}` };
    }
    const info = inspectPng(blob);
    if (!info || info.width > MAX_PHOTO_SIDE || info.height > MAX_PHOTO_SIDE) {
      return { ok: false, code: 'PHOTO_REF_INVALID', message: `引用图片不是合法 PNG 或尺寸超限 ${sha256.slice(0, 12)}` };
    }
  }
  return { ok: true, photoRefs: [...unique.keys()].sort() };
}

// ───────────────────── 备份生成与校验 ─────────────────────

const REQUIRED_BACKUP_TABLES: readonly string[] = [
  'users',
  'saves',
  'save_backups',
  'save_requests',
  'photos',
  'photo_refs',
  'economy_operations',
  'economy_claimed_events',
  'bank_deposits',
  'bank_interest_ledger',
  'phone_messages',
  'phone_chats',
  'market_work_tasks',
  'shop_visits',
  'shop_operations',
  'bus_cards',
  'bus_rides',
  'bus_work_tasks',
  'bus_work_progress',
  'weather_wish_days',
  'weather_wishes',
  'weather_wish_receipts',
  'weather_environments',
  'service_work_tasks',
];

/** 升级会写/关闭的表：续跑时与升级前备份相比允许不同（其余表必须与备份摘要完全一致）。 */
const UPGRADE_TARGET_TABLES: ReadonlySet<string> = new Set([
  'character_heads',
  'character_domains',
  'domain_migrations',
  'character_writer_sessions',
]);

/**
 * 活跃迁移只在原版本上刷新 saves 镜像的 summary_json / updated_at（save_json、size_bytes、server_revision 等原样保留）。
 * 备份校验仍要求版本、正文、结构/内容版本、体积、创建时间与删除标记逐字段等于备份；
 * summary_json 允许等于备份值或该未变 save_json 的标准摘要，updated_at 允许等于备份值或同事务写入的 head.updated_at，
 * 以便续跑/重跑继续使用同一份升级前备份，同时拒绝任何真实写入或外部改动。
 */
function savesRowCoveredByBackup(db: Db, live: FullSaveRow, backupRow: FullSaveRow): boolean {
  if (
    live.user_id !== backupRow.user_id ||
    live.character_id !== backupRow.character_id ||
    live.server_revision !== backupRow.server_revision ||
    live.schema_version !== backupRow.schema_version ||
    live.content_version !== backupRow.content_version ||
    live.save_json !== backupRow.save_json ||
    live.size_bytes !== backupRow.size_bytes ||
    live.created_at !== backupRow.created_at ||
    live.deleted_at !== backupRow.deleted_at
  ) {
    return false;
  }
  if (live.summary_json !== backupRow.summary_json) {
    if (typeof live.save_json !== 'string') return false;
    try {
      const parsed: unknown = JSON.parse(live.save_json);
      if (!isRecord(parsed) || !Array.isArray(parsed.profiles)) return false;
      if (live.summary_json !== JSON.stringify(summarizeBundleForMirror(parsed as unknown as PlayBundleRoot))) return false;
    } catch {
      return false;
    }
  }
  if (live.updated_at !== backupRow.updated_at) {
    const head = readHead(db, live.user_id, live.character_id);
    if (!head || head.deleted_at !== null || head.version !== live.server_revision || head.updated_at !== live.updated_at) {
      return false;
    }
  }
  return true;
}

/**
 * 只读校验升级前备份：可打开、完整性 ok、外键一致、版本不高于当前、必要表齐全；
 * 备份内所有非升级目标表与当前库摘要一致；`saves` 的正文/版本等关键字段与备份逐字段一致
 * （仅允许上次离线迁移刷新 summary_json / updated_at），确保备份确实完整覆盖了当前待迁移角色的原始数据。
 * 任何不一致都拒绝开始升级。
 */
export function verifyUpgradeBackup(db: Db, backupFile: string): OfflineUpgradeBackupCheck {
  if (typeof backupFile !== 'string' || backupFile.trim() === '') {
    throw new OfflineUpgradeError('BACKUP_NOT_FOUND', '必须提供升级前 SQLite 备份文件');
  }
  const backupPath = resolve(backupFile);
  if (!existsSync(backupPath)) throw new OfflineUpgradeError('BACKUP_NOT_FOUND', `找不到备份文件：${backupPath}`);
  if (!statSync(backupPath).isFile()) throw new OfflineUpgradeError('BACKUP_NOT_FOUND', `备份路径不是文件：${backupPath}`);
  if (isLiveDatabaseFile(db, backupPath)) {
    throw new OfflineUpgradeError('BACKUP_IS_LIVE_DATABASE', '备份文件不能是当前正在升级的数据库本身');
  }
  let backupRaw: DatabaseSync;
  try {
    backupRaw = new DatabaseSync(backupPath, { readOnly: true });
  } catch (error) {
    throw new OfflineUpgradeError('BACKUP_UNREADABLE', `备份文件无法以只读方式打开：${sanitizeErrorText(error instanceof Error ? error.message : String(error))}`);
  }
  try {
    const integrity = backupRaw.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    if (integrity?.integrity_check !== 'ok') {
      throw new OfflineUpgradeError('BACKUP_CORRUPT', `备份完整性检查失败：${String(integrity?.integrity_check ?? 'unknown')}`);
    }
    const fkProblems = backupRaw.prepare('PRAGMA foreign_key_check').all() as unknown[];
    if (fkProblems.length > 0) {
      throw new OfflineUpgradeError('BACKUP_FOREIGN_KEY_VIOLATION', '备份存在外键不一致，不能作为可恢复备份');
    }
    const versionRow = backupRaw.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const version = Number(versionRow?.user_version ?? 0);
    if (!Number.isInteger(version) || version < 1) {
      throw new OfflineUpgradeError('BACKUP_SCHEMA_UNSUPPORTED', '备份没有可识别的数据库版本');
    }
    if (version > LATEST_DB_VERSION) {
      throw new OfflineUpgradeError('BACKUP_FUTURE', `备份来自更新的服务端（迁移版本 ${version}，当前最多 ${LATEST_DB_VERSION}）`);
    }
    const backupTables = userTables(backupRaw);
    const backupTableSet = new Set(backupTables);
    const missingRequired = REQUIRED_BACKUP_TABLES.filter((table) => !backupTableSet.has(table));
    if (missingRequired.length > 0) {
      throw new OfflineUpgradeError('BACKUP_INCOMPLETE_SCHEMA', `备份缺少必要的数据表：${missingRequired.join(', ')}`);
    }
    const liveTables = userTables(db.raw);
    const liveTableSet = new Set(liveTables);
    let tablesVerified = 0;
    let rowsVerified = 0;
    for (const table of backupTables) {
      if (table === 'saves' || UPGRADE_TARGET_TABLES.has(table)) continue;
      if (!liveTableSet.has(table)) {
        throw new OfflineUpgradeError('BACKUP_SCHEMA_MISMATCH', `备份含当前库没有的表：${table}`);
      }
      const fromBackup = tableDigest(backupRaw, table);
      const fromLive = tableDigest(db.raw, table);
      if (fromBackup.rows !== fromLive.rows || fromBackup.digest !== fromLive.digest) {
        throw new OfflineUpgradeError('BACKUP_DOES_NOT_MATCH_LIVE', `备份与当前库的表 ${table} 不一致；请停止写入后重新生成备份`, { table });
      }
      tablesVerified += 1;
      rowsVerified += fromLive.rows;
    }
    for (const table of liveTables) {
      if (table === 'saves' || UPGRADE_TARGET_TABLES.has(table) || backupTableSet.has(table)) continue;
      if (rowCount(db.raw, table) > 0) {
        throw new OfflineUpgradeError('BACKUP_DOES_NOT_MATCH_LIVE', `当前库的表 ${table} 有备份未覆盖的数据；请重新生成备份`, { table });
      }
    }
    const liveSaves = readAllSaveRows(db.raw);
    const backupSaves = readAllSaveRows(backupRaw);
    if (liveSaves.length !== backupSaves.length) {
      throw new OfflineUpgradeError('BACKUP_SAVES_MISMATCH', '备份里的角色记录数量与当前库不一致；请重新生成备份');
    }
    const backupByKey = new Map(backupSaves.map((row) => [`${row.user_id}\u0000${row.character_id}`, row]));
    let savesVerified = 0;
    for (const live of liveSaves) {
      const key = `${live.user_id}\u0000${live.character_id}`;
      const fromBackup = backupByKey.get(key);
      if (!fromBackup || !savesRowCoveredByBackup(db, live, fromBackup)) {
        throw new OfflineUpgradeError('BACKUP_SAVES_MISMATCH', `备份里的角色 ${live.character_id} 与当前库不一致；请停止写入后重新生成备份`, {
          characterId: live.character_id,
        });
      }
      savesVerified += 1;
    }
    return { file: backupPath, userVersion: version, tablesVerified, rowsVerified, savesVerified };
  } finally {
    backupRaw.close();
  }
}

/**
 * 生成一份 SQLite 在线一致性备份并立即做只读校验。目标文件必须不存在（不覆盖任何已有文件）。
 * 调用方应已停止写入；生成后在副本预演，再对原位库调用 runOfflineUpgrade。
 */
export async function createUpgradeBackup(db: Db, destination: string): Promise<OfflineUpgradeBackupCheck> {
  if (typeof destination !== 'string' || destination.trim() === '') {
    throw new OfflineUpgradeError('INVALID_BACKUP_DESTINATION', '需要指定备份输出文件');
  }
  const target = resolve(destination);
  if (isLiveDatabaseFile(db, target)) {
    throw new OfflineUpgradeError('BACKUP_IS_LIVE_DATABASE', '备份输出不能覆盖当前数据库');
  }
  if (existsSync(target)) throw new OfflineUpgradeError('BACKUP_DESTINATION_EXISTS', `备份目标已存在，拒绝覆盖：${target}`);
  mkdirSync(dirname(target), { recursive: true });
  try {
    await backup(db.raw, target);
  } catch (error) {
    throw new OfflineUpgradeError('BACKUP_FAILED', `生成备份失败：${sanitizeErrorText(error instanceof Error ? error.message : String(error))}`);
  }
  return verifyUpgradeBackup(db, target);
}

// ───────────────────── 角色检查与迁移 ─────────────────────

const ALL_DOMAIN_TARGETS: ReadonlyArray<{ domainKey: PlayDomainKey; mapId: string }> = PLAY_DOMAIN_KEYS.map((domainKey) => ({
  domainKey,
  mapId: domainKey === 'core' ? PLAY_GLOBAL_DOMAIN_MAP : domainKey,
}));

interface MigrationRecordRow {
  domain_key: string;
  map_id: string;
  from_version: number;
  to_version: number;
  status: string;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}

interface AlreadyCurrentInspection {
  action: 'already_current';
  kind: 'active' | 'deleted';
  version: number;
  dataEpoch: number;
  mapId: string;
  domains: number;
}

interface LegacyActiveInspection {
  action: 'migrate_legacy_active';
  saves: FullSaveRow;
  bundle: PlayBundleRoot;
  slices: DomainSlice[];
  mapId: PlayMapId;
  dataEpoch: number;
  writerEpoch: number;
  domainRowsBefore: DomainRow[];
}

interface ExistingHeadActiveInspection {
  action: 'migrate_existing_head_active';
  saves: FullSaveRow;
  bundle: PlayBundleRoot;
  slices: DomainSlice[];
  mapId: PlayMapId;
  head: CharacterHeadRow;
  dataEpoch: number;
  writerEpoch: number;
  domainRowsBefore: DomainRow[];
}

interface LegacyDeletedInspection {
  action: 'migrate_legacy_deleted';
  saves: FullSaveRow;
  mapId: PlayMapId;
  dataEpoch: number;
}

type CharacterInspection =
  | AlreadyCurrentInspection
  | LegacyActiveInspection
  | ExistingHeadActiveInspection
  | LegacyDeletedInspection;

function isolate(code: string, message: string): never {
  throw new CharacterIsolationError(code, message);
}

function parseBundleForMigration(rawJson: string, characterId: string): PlayBundleRoot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    isolate('INVALID_SAVE_JSON', '存档正文不是合法 JSON');
  }
  const validation = validateSaveBundle(parsed);
  if (!validation.ok) {
    const first = validation.errors[0] ?? '存档内容不正确';
    isolate(validation.tooNew ? 'SAVE_TOO_NEW' : 'INVALID_SAVE_BUNDLE', first);
  }
  if (validation.profiles.length !== 1) isolate('INVALID_SAVE_BUNDLE', '一次只能保存一个角色');
  const bundle = parsed as PlayBundleRoot;
  const profile = bundle.profiles[0];
  if (!isRecord(profile) || !isRecord(profile.profile)) isolate('INVALID_SAVE_BUNDLE', '缺少角色 profile');
  if (String(profile.profile.characterId) !== characterId) isolate('CHARACTER_ID_MISMATCH', '存档里的角色 id 和记录不一致');
  const profileSchemaVersion = profile.profile.schemaVersion;
  if (typeof profileSchemaVersion === 'number' && profileSchemaVersion > SAVE_SCHEMA_VERSION) {
    isolate('SAVE_TOO_NEW', `角色存档结构版本 ${profileSchemaVersion} 高于当前支持的 ${SAVE_SCHEMA_VERSION}`);
  }
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_SAVE_BYTES) isolate('SAVE_TOO_LARGE', '存档超过服务端体积上限');
  try {
    assertPlayBundle(bundle, characterId);
  } catch (error) {
    isolate('INVALID_SAVE_BUNDLE', sanitizeErrorText(error instanceof Error ? error.message : String(error)));
  }
  return bundle;
}

function expectedMapIdOf(bundle: PlayBundleRoot): PlayMapId {
  const profile = bundle.profiles[0];
  const lastScene = isRecord(profile) && isRecord(profile.profile) ? profile.profile.lastScene : undefined;
  return isPlayMapId(lastScene) ? lastScene : 'home';
}

function tombstoneMapId(db: Db, userId: string, characterId: string): PlayMapId {
  const rows = db.raw
    .prepare(
      `SELECT save_json FROM save_backups
       WHERE user_id = ? AND character_id = ? AND save_json IS NOT NULL
       ORDER BY created_at DESC, rowid DESC LIMIT 5`,
    )
    .all(userId, characterId) as Array<{ save_json: string }>;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.save_json) as { profiles?: Array<{ profile?: { lastScene?: unknown } }> };
      const last = parsed?.profiles?.[0]?.profile?.lastScene;
      if (isPlayMapId(last)) return last;
    } catch {
      /* 备份正文损坏时继续看更早的备份 */
    }
  }
  // 删除标记角色没有当前存档正文，map_id 只是 head 的合法占位；不读取/不推断任何进度。
  return 'home';
}

function readMigrationRecords(db: Db, userId: string, characterId: string): MigrationRecordRow[] {
  return db.raw
    .prepare(
      `SELECT domain_key, map_id, from_version, to_version, status, started_at, finished_at, error
       FROM domain_migrations WHERE user_id = ? AND character_id = ? ORDER BY domain_key, map_id, to_version`,
    )
    .all(userId, characterId) as unknown as MigrationRecordRow[];
}

export function readWriterSessionRows(db: Db, userId: string, characterId: string): WriterSessionRow[] {
  return db.raw
    .prepare(
      `SELECT user_id, character_id, session_id, writer_epoch, active, created_at, last_seen_at, closed_at
       FROM character_writer_sessions WHERE user_id = ? AND character_id = ? ORDER BY session_id`,
    )
    .all(userId, characterId) as unknown as WriterSessionRow[];
}

function maxSessionWriterEpoch(db: Db, userId: string, characterId: string): number {
  const row = db.raw
    .prepare('SELECT MAX(writer_epoch) AS m FROM character_writer_sessions WHERE user_id = ? AND character_id = ?')
    .get(userId, characterId) as { m?: number | null } | undefined;
  return typeof row?.m === 'number' && Number.isSafeInteger(row.m) && row.m > 0 ? row.m : 0;
}

function knownRowsMismatch(rows: DomainRow[], slices: DomainSlice[]): string | null {
  if (rows.length !== slices.length) return '持久域行数与当前拆分不一致';
  for (const slice of slices) {
    const row = rows.find((entry) => entry.domain_key === slice.domainKey && entry.map_id === slice.mapId);
    if (!row) return `缺少持久域 ${slice.domainKey}`;
    if (row.format_version !== DOMAIN_FORMAT_VERSION) return `持久域 ${slice.domainKey} 格式版本 ${row.format_version} 与目标不一致`;
    if (row.content_json !== slice.contentJson || row.content_hash !== slice.contentHash) {
      return `持久域 ${slice.domainKey} 的内容与当前存档不一致`;
    }
    if (sha256HexOf(row.content_json) !== row.content_hash) return `持久域 ${slice.domainKey} 的内容摘要损坏`;
    if (!Number.isSafeInteger(row.domain_version) || row.domain_version < 1) return `持久域 ${slice.domainKey} 域版本不合法`;
    if (!Number.isSafeInteger(row.last_changed_version) || row.last_changed_version < 0) return `持久域 ${slice.domainKey} 变更版本不合法`;
  }
  return null;
}

function inspectCharacter(db: Db, userId: string, characterId: string): CharacterInspection {
  const user = db.raw.prepare('SELECT 1 AS ok FROM users WHERE id = ?').get(userId) as { ok?: number } | undefined;
  if (!user) isolate('USER_MISSING', '角色所属账号不存在');
  const saves = readFullSaveRow(db, userId, characterId);
  if (!saves) isolate('CHARACTER_MISSING', '找不到角色存档记录');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(characterId))) isolate('INVALID_CHARACTER_ID', '角色编号不合法');
  const head = readHead(db, userId, characterId);
  const domainRows = readRawDomainRows(db, userId, characterId);
  const migrationRows = readMigrationRecords(db, userId, characterId);
  if (migrationRows.some((row) => row.to_version > DOMAIN_FORMAT_VERSION)) {
    isolate('FUTURE_MIGRATION_VERSION', `角色已有更新的迁移记录（到版本 ${Math.max(...migrationRows.map((row) => row.to_version))}），拒绝降级`);
  }
  const completedRecords = migrationRows.filter((row) => row.status === 'completed');

  if (saves.deleted_at !== null) {
    if (typeof saves.deleted_at !== 'string' || !saves.deleted_at) isolate('DELETION_MARKER_INVALID', '删除标记不合法');
    if (!Number.isSafeInteger(saves.server_revision) || saves.server_revision < 1) {
      isolate('INVALID_REVISION', '角色版本号不合法');
    }
    if (!head) {
      if (domainRows.length > 0) isolate('ORPHAN_DOMAIN_ROWS', '角色无 head 但存在持久域行，无法确认数据归属');
      if (completedRecords.length > 0) isolate('COMPLETED_RECORD_WITHOUT_STATE', '已有完成记录但缺少 head，不重复执行或覆盖记录');
      const marks = readEpochHighWaterMarks(db, userId, characterId);
      if (marks.maxEpoch + 1 > Number.MAX_SAFE_INTEGER) isolate('DATA_EPOCH_OVERFLOW', '数据代次超出安全整数');
      return {
        action: 'migrate_legacy_deleted',
        saves,
        mapId: tombstoneMapId(db, userId, characterId),
        dataEpoch: Math.max(1, marks.maxEpoch + 1),
      };
    }
    if (head.deleted_at !== saves.deleted_at) isolate('DELETION_MARKER_MISMATCH', '删除标记与角色记录不一致');
    if (head.version !== saves.server_revision) isolate('VERSION_MISMATCH', 'head 版本与角色记录不一致');
    if (!isPlayMapId(head.map_id) || !Number.isSafeInteger(head.data_epoch) || head.data_epoch < 1 || !Number.isSafeInteger(head.writer_epoch) || head.writer_epoch < 0) {
      isolate('HEAD_STATE_INVALID', 'head 状态字段不合法');
    }
    return {
      action: 'already_current',
      kind: 'deleted',
      version: head.version,
      dataEpoch: head.data_epoch,
      mapId: head.map_id,
      domains: domainRows.length,
    };
  }

  // 活跃角色：完整白名单校验 + 图片可读取校验 + 持久域原样分类（未知域绝不改写）。
  if (typeof saves.save_json !== 'string' || saves.save_json.length === 0) {
    isolate('SAVE_JSON_MISSING', '活跃角色缺少存档正文');
  }
  if (!Number.isSafeInteger(saves.server_revision) || saves.server_revision < 1) {
    isolate('INVALID_REVISION', '角色版本号不合法');
  }
  if (!Number.isSafeInteger(saves.schema_version) || saves.schema_version < 1) isolate('INVALID_SCHEMA_VERSION', 'saves 结构版本不合法');
  if (saves.schema_version > SAVE_SCHEMA_VERSION) {
    isolate('SAVE_TOO_NEW', `saves 结构版本 ${saves.schema_version} 高于当前支持的 ${SAVE_SCHEMA_VERSION}`);
  }
  const bundle = parseBundleForMigration(saves.save_json, characterId);
  const photoCheck = checkBundlePhotos(db, userId, characterId, bundle);
  if (!photoCheck.ok) isolate(photoCheck.code, photoCheck.message);
  const slices = splitBundleToDomains(bundle);

  const knownRows: DomainRow[] = [];
  for (const row of domainRows) {
    if (!isPlayDomainKey(row.domain_key)) continue; // 未知域原样保留，不触碰也不参与跳过判定
    const expectedMap = row.domain_key === 'core' ? PLAY_GLOBAL_DOMAIN_MAP : row.domain_key;
    if (row.map_id !== expectedMap) isolate('DOMAIN_MAP_MISMATCH', `持久域 ${row.domain_key} 的地图键不匹配`);
    if (!Number.isSafeInteger(row.format_version) || row.format_version < 1) isolate('DOMAIN_FORMAT_INVALID', `持久域 ${row.domain_key} 格式版本不合法`);
    if (row.format_version > DOMAIN_FORMAT_VERSION) {
      isolate('FUTURE_DOMAIN_FORMAT', `角色已有更新格式（版本 ${row.format_version}）的持久域，拒绝覆盖或降级`);
    }
    knownRows.push(row);
  }

  if (head) {
    if (head.deleted_at !== null) isolate('DELETION_MARKER_MISMATCH', 'head 已标记删除但角色记录未删除');
    if (head.version !== saves.server_revision) isolate('VERSION_MISMATCH', 'head 版本与角色记录不一致');
    if (!Number.isSafeInteger(head.data_epoch) || head.data_epoch < 1 || !Number.isSafeInteger(head.writer_epoch) || head.writer_epoch < 0 || !isPlayMapId(head.map_id)) {
      isolate('HEAD_STATE_INVALID', 'head 状态字段不合法');
    }

    if (knownRows.length === slices.length) {
      const mismatch = knownRowsMismatch(knownRows, slices);
      if (mismatch) isolate('EXISTING_DOMAIN_STATE_MISMATCH', mismatch);
      return {
        action: 'already_current',
        kind: 'active',
        version: head.version,
        dataEpoch: head.data_epoch,
        mapId: head.map_id,
        domains: knownRows.length,
      };
    }
    if (knownRows.length > 0) {
      isolate('EXISTING_DOMAIN_STATE_MISMATCH', '角色已有部分持久域行但不完整或与当前正文不一致，拒绝覆盖');
    }
    if (completedRecords.length > 0) isolate('COMPLETED_RECORD_WITHOUT_STATE', '已有完成记录但缺少持久域行，不重复执行或覆盖记录');

    const marks = readEpochHighWaterMarks(db, userId, characterId);
    const nextEpoch = Math.max(head.data_epoch, marks.maxEpoch) + 1;
    const nextWriterEpoch = Math.max(head.writer_epoch, maxSessionWriterEpoch(db, userId, characterId)) + 1;
    if (!Number.isSafeInteger(nextEpoch) || !Number.isSafeInteger(nextWriterEpoch)) isolate('DATA_EPOCH_OVERFLOW', '代次超出安全整数');
    return {
      action: 'migrate_existing_head_active',
      saves,
      bundle,
      slices,
      mapId: head.map_id,
      head,
      dataEpoch: nextEpoch,
      writerEpoch: nextWriterEpoch,
      domainRowsBefore: domainRows,
    };
  }

  // 从未拆分的旧服务端角色：绝不触碰任何已存在的域行。
  if (domainRows.length > 0) isolate('ORPHAN_DOMAIN_ROWS', '角色无 head 但存在持久域行，不能覆盖未知数据');
  if (completedRecords.length > 0) isolate('COMPLETED_RECORD_WITHOUT_STATE', '已有完成记录但缺少 head，不重复执行或覆盖记录');
  const marks = readEpochHighWaterMarks(db, userId, characterId);
  const nextEpoch = Math.max(1, marks.maxEpoch + 1);
  const nextWriterEpoch = maxSessionWriterEpoch(db, userId, characterId) + 1;
  if (!Number.isSafeInteger(nextEpoch) || !Number.isSafeInteger(nextWriterEpoch)) isolate('DATA_EPOCH_OVERFLOW', '代次超出安全整数');
  return {
    action: 'migrate_legacy_active',
    saves,
    bundle,
    slices,
    mapId: expectedMapIdOf(bundle),
    dataEpoch: nextEpoch,
    writerEpoch: nextWriterEpoch,
    domainRowsBefore: domainRows,
  };
}

function assetSummaryOfBundle(bundle: PlayBundleRoot, pendingOrders: number): OfflineUpgradeAssetSummary {
  const profile = bundle.profiles[0] ?? {};
  const inv = isRecord(profile.inventory) ? profile.inventory : {};
  const physical = isRecord(inv.physical) ? inv.physical : {};
  const progress = isRecord(profile.progress) ? profile.progress : {};
  const rooms = Array.isArray(profile.rooms) ? profile.rooms : [];
  let placedFurniture = 0;
  for (const room of rooms) {
    const rec = isRecord(room) ? room : {};
    if (Array.isArray(rec.furniture)) placedFurniture += rec.furniture.length;
  }
  return {
    coins: Number(inv.coins ?? 0),
    ownedItems: Array.isArray(inv.ownedItems) ? inv.ownedItems.length : 0,
    ownedThemes: Array.isArray(inv.ownedThemes) ? inv.ownedThemes.length : 0,
    inventoryFurniture: Array.isArray(inv.furniture) ? inv.furniture.length : 0,
    placedFurniture,
    rooms: rooms.length,
    stacks: Array.isArray(physical.stacks) ? physical.stacks.length : 0,
    bags: Array.isArray(physical.bags) ? physical.bags.length : 0,
    questsClaimed: Array.isArray(progress.claimedEventIds) ? progress.claimedEventIds.length : 0,
    photoRefs: albumIndexOf(profile.album).filter((item) => item.pngRef !== undefined).length,
    pendingOrders,
  };
}

function completeMigrationRows(
  db: Db,
  userId: string,
  characterId: string,
  targets: ReadonlyArray<{ domainKey: string; mapId: string }>,
  startedAt: string,
  finishedAt: string,
): void {
  const stmt = db.raw.prepare(
    `INSERT INTO domain_migrations
       (user_id, character_id, domain_key, map_id, from_version, to_version, status, started_at, finished_at, error)
     VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, NULL)
     ON CONFLICT(user_id, character_id, domain_key, map_id, to_version) DO UPDATE SET
       from_version = excluded.from_version,
       status = 'completed',
       started_at = excluded.started_at,
       finished_at = excluded.finished_at,
       error = NULL
     WHERE domain_migrations.status = 'failed' AND domain_migrations.from_version = excluded.from_version`,
  );
  for (const target of targets) {
    const result = stmt.run(userId, characterId, target.domainKey, target.mapId, OFFLINE_UPGRADE_FROM_VERSION, OFFLINE_UPGRADE_TO_VERSION, startedAt, finishedAt);
    if (Number(result.changes) !== 1) {
      isolate('MIGRATION_RECORD_CONFLICT', `迁移记录 ${target.domainKey} 已存在且不是可续跑的失败记录`);
    }
  }
}

function recordFailureRows(db: Db, userId: string, characterId: string, startedAt: string, finishedAt: string, errorText: string): void {
  // 未来版本或已有完成记录的角色绝不写入低版本失败行（既不降级也不污染未知状态）。
  const blockedMigration = db.raw
    .prepare("SELECT 1 AS x FROM domain_migrations WHERE user_id = ? AND character_id = ? AND (status = 'completed' OR to_version > ?) LIMIT 1")
    .get(userId, characterId, OFFLINE_UPGRADE_TO_VERSION);
  if (blockedMigration) return;
  const futureDomain = db.raw
    .prepare('SELECT 1 AS x FROM character_domains WHERE user_id = ? AND character_id = ? AND format_version > ? LIMIT 1')
    .get(userId, characterId, DOMAIN_FORMAT_VERSION);
  if (futureDomain) return;

  const stmt = db.raw.prepare(
    `INSERT INTO domain_migrations
       (user_id, character_id, domain_key, map_id, from_version, to_version, status, started_at, finished_at, error)
     VALUES (?, ?, ?, ?, ?, ?, 'failed', ?, ?, ?)
     ON CONFLICT(user_id, character_id, domain_key, map_id, to_version) DO UPDATE SET
       status = 'failed',
       started_at = excluded.started_at,
       finished_at = excluded.finished_at,
       error = excluded.error
     WHERE domain_migrations.status = 'failed'
       AND domain_migrations.from_version = excluded.from_version
       AND domain_migrations.error IS NOT excluded.error`,
  );
  for (const target of ALL_DOMAIN_TARGETS) {
    stmt.run(userId, characterId, target.domainKey, target.mapId, OFFLINE_UPGRADE_FROM_VERSION, OFFLINE_UPGRADE_TO_VERSION, startedAt, finishedAt, errorText);
  }
}

function assertMigrationRecordsComplete(
  db: Db,
  userId: string,
  characterId: string,
  targets: ReadonlyArray<{ domainKey: string; mapId: string }>,
  startedAt: string,
  finishedAt: string,
): void {
  const rows = readMigrationRecords(db, userId, characterId);
  for (const target of targets) {
    const row = rows.find(
      (entry) => entry.domain_key === target.domainKey && entry.map_id === target.mapId && entry.to_version === OFFLINE_UPGRADE_TO_VERSION,
    );
    if (
      !row ||
      row.status !== 'completed' ||
      row.from_version !== OFFLINE_UPGRADE_FROM_VERSION ||
      row.error !== null ||
      row.started_at !== startedAt ||
      row.finished_at !== finishedAt
    ) {
      isolate('RECONCILE_FAILED', `迁移完成记录 ${target.domainKey} 未正确写入`);
    }
  }
}

function reconcileFailure(message: string): never {
  isolate('RECONCILE_FAILED', message);
}

/**
 * 校验写入会话在代次隔离后的预期状态：expectClosed 时原活动会话必须已关闭且保留其它字段，
 * 其余会话行必须逐字段不变；否则所有行都必须逐字段不变。
 */
export function writerSessionsClosedAsExpected(
  before: WriterSessionRow[],
  after: WriterSessionRow[],
  expectClosed: boolean,
  closedAt: string,
): boolean {
  if (before.length !== after.length) return false;
  for (let i = 0; i < before.length; i += 1) {
    const prev = before[i]!;
    const next = after[i]!;
    if (prev.session_id !== next.session_id) return false;
    if (!expectClosed || prev.active !== 1) {
      if (canonicalJson(prev) !== canonicalJson(next)) return false;
      continue;
    }
    if (
      next.active !== 0 ||
      next.closed_at !== closedAt ||
      next.user_id !== prev.user_id ||
      next.character_id !== prev.character_id ||
      next.writer_epoch !== prev.writer_epoch ||
      next.created_at !== prev.created_at ||
      next.last_seen_at !== prev.last_seen_at
    ) {
      return false;
    }
  }
  return true;
}

function checkWriterSessions(
  before: WriterSessionRow[],
  after: WriterSessionRow[],
  expectClosed: boolean,
  finishedAt: string,
): void {
  if (!writerSessionsClosedAsExpected(before, after, expectClosed, finishedAt)) {
    reconcileFailure('写入会话状态未按代次隔离关闭或发生意外变化');
  }
}

interface ReconcileActiveInput {
  userId: string;
  characterId: string;
  originalBundle: PlayBundleRoot;
  originalSaves: FullSaveRow;
  slices: DomainSlice[];
  mapId: PlayMapId;
  version: number;
  dataEpoch: number;
  writerEpoch: number;
  finishedAt: string;
  protectedBefore: ProtectedTableSnapshot;
  pendingBefore: PendingOrderSnapshot;
  assetsBefore: OfflineUpgradeAssetSummary;
  sessionsBefore: WriterSessionRow[];
  expectSessionsClosed: boolean;
}

function reconcileActiveMigration(db: Db, input: ReconcileActiveInput): OfflineUpgradeReconcileSummary {
  const { userId, characterId } = input;
  const head = readHead(db, userId, characterId);
  if (!head) reconcileFailure('缺少升级后的 head');
  if (head.deleted_at !== null) reconcileFailure('活跃角色升级后出现删除标记');
  if (head.version !== input.version) reconcileFailure('head 版本与旧存档版本不一致');
  if (head.data_epoch !== input.dataEpoch) reconcileFailure('head 数据代次未按预期写入');
  if (head.writer_epoch !== input.writerEpoch) reconcileFailure('head 写入代次未按预期写入');
  if (head.writer_session_id !== null) reconcileFailure('head 仍绑定写入会话');
  if (head.map_id !== input.mapId) reconcileFailure('head 地图键与存档不一致');

  const mirror = readSaveMirror(db, userId, characterId);
  if (!mirror) reconcileFailure('缺少 saves 镜像');
  if (mirror.deleted_at !== null) reconcileFailure('活跃角色的删除标记被改变');
  if (mirror.server_revision !== input.originalSaves.server_revision) reconcileFailure('saves 版本被改变');
  if (mirror.schema_version !== input.originalSaves.schema_version) reconcileFailure('saves schema 版本被改变');
  if (mirror.content_version !== input.originalSaves.content_version) reconcileFailure('saves 内容版本被改变');
  if (mirror.created_at !== input.originalSaves.created_at) reconcileFailure('saves 创建时间被改变');
  if (mirror.updated_at !== input.finishedAt) reconcileFailure('saves 更新时间未写入');
  if (typeof mirror.save_json !== 'string') reconcileFailure('saves 缺少存档正文');
  let mirrorBundle: unknown;
  try {
    mirrorBundle = JSON.parse(mirror.save_json);
  } catch {
    reconcileFailure('saves 正文无法解析');
  }
  if (canonicalJson(mirrorBundle) !== canonicalJson(input.originalBundle)) reconcileFailure('saves 正文与升级前不一致');
  if (mirror.size_bytes !== Buffer.byteLength(mirror.save_json, 'utf8')) reconcileFailure('saves 体积字段不正确');
  let mirrorSummary: unknown;
  try {
    mirrorSummary = JSON.parse(mirror.summary_json);
  } catch {
    reconcileFailure('saves 摘要无法解析');
  }
  if (canonicalJson(mirrorSummary) !== canonicalJson(summarizeBundleForMirror(input.originalBundle))) {
    reconcileFailure('saves 摘要与正文不一致');
  }

  const rowsAfter = readDomainRows(db, userId, characterId);
  if (rowsAfter.length !== input.slices.length) reconcileFailure('持久域行数与目标拆分不一致（可能混入未知域行）');
  for (const slice of input.slices) {
    const row = rowsAfter.find((entry) => entry.domain_key === slice.domainKey && entry.map_id === slice.mapId);
    if (!row) reconcileFailure(`缺少持久域 ${slice.domainKey}`);
    if (row.format_version !== DOMAIN_FORMAT_VERSION) reconcileFailure(`持久域 ${slice.domainKey} 格式版本不正确`);
    if (row.content_json !== slice.contentJson || row.content_hash !== slice.contentHash) reconcileFailure(`持久域 ${slice.domainKey} 内容不一致`);
    if (sha256HexOf(row.content_json) !== row.content_hash) reconcileFailure(`持久域 ${slice.domainKey} 摘要校验失败`);
    if (!Number.isInteger(row.domain_version) || row.domain_version < 1) reconcileFailure(`持久域 ${slice.domainKey} 域版本不合法`);
    if (row.last_changed_version !== input.version) reconcileFailure(`持久域 ${slice.domainKey} 最后变更版本不正确`);
    if (row.updated_at !== input.finishedAt) reconcileFailure(`持久域 ${slice.domainKey} 更新时间不正确`);
  }

  const merged = mergeDomainsToBundle(characterId, rowsAfter, {
    exportedAt: typeof input.originalBundle.exportedAt === 'string' ? input.originalBundle.exportedAt : new Date(0).toISOString(),
    contentVersion: input.originalSaves.content_version,
    appSchemaVersion: input.originalSaves.schema_version,
  });
  const originalProfile = input.originalBundle.profiles[0];
  const mergedProfile = merged.profiles[0];
  for (const field of ['profile', 'progress', 'inventory', 'pet', 'npcs', 'quests', 'settings'] as const) {
    if (canonicalJson(mergedProfile[field] ?? null) !== canonicalJson(originalProfile[field] ?? null)) {
      reconcileFailure(`持久域还原后核心字段 ${field} 不一致`);
    }
  }
  if (canonicalJson(mergedProfile.rooms ?? []) !== canonicalJson(originalProfile.rooms ?? [])) reconcileFailure('持久域还原后房间布局不一致');
  if (isRecord(originalProfile.garden)) {
    if (canonicalJson(mergedProfile.garden ?? null) !== canonicalJson(originalProfile.garden)) reconcileFailure('持久域还原后花园不一致');
  } else {
    const gardenRow = rowsAfter.find((row) => row.domain_key === 'garden');
    let storedGarden: unknown = null;
    try {
      const parsed = JSON.parse(gardenRow?.content_json ?? '{}') as { garden?: unknown };
      storedGarden = parsed.garden ?? null;
    } catch {
      reconcileFailure('花园持久域无法解析');
    }
    if (storedGarden !== null) reconcileFailure('持久域还原后花园不一致');
  }
  if (canonicalJson(mergedProfile.learning ?? null) !== canonicalJson(originalProfile.learning ?? null)) reconcileFailure('持久域还原后学习记录不一致');
  const originalAlbum = albumIndexOf(originalProfile.album);
  const mergedAlbum = albumIndexOf(mergedProfile.album);
  if (canonicalJson(mergedAlbum) !== canonicalJson(originalAlbum)) reconcileFailure('持久域还原后相册索引不一致');

  const pendingAfter = capturePendingOrders(db, userId, characterId);
  if (!pendingOrderSnapshotEquals(input.pendingBefore, pendingAfter)) reconcileFailure('待结订单/工单在升级中被改动');
  const protectedAfter = captureProtectedTables(db, userId, characterId);
  if (!protectedSnapshotEquals(input.protectedBefore, protectedAfter)) reconcileFailure('受保护的照片/资产账本/回执/备份数据被改动');
  const sessionsAfter = readWriterSessionRows(db, userId, characterId);
  checkWriterSessions(input.sessionsBefore, sessionsAfter, input.expectSessionsClosed, input.finishedAt);

  const assetsAfter = assetSummaryOfBundle(input.originalBundle, pendingAfter.rows);
  if (canonicalJson(input.assetsBefore) !== canonicalJson(assetsAfter)) reconcileFailure('逐角色资产摘要不一致');
  const mergedAssets = assetSummaryOfBundle(merged, pendingAfter.rows);
  if (canonicalJson(input.assetsBefore) !== canonicalJson(mergedAssets)) reconcileFailure('拆分域还原后的资产摘要与升级前不一致');

  // 相册引用照片必须仍可读取（受保护表已经证明字节未变，这里再核对一次引用存在）。
  const originalPhotoCheck = checkBundlePhotos(db, userId, characterId, input.originalBundle);
  if (!originalPhotoCheck.ok) isolate(originalPhotoCheck.code, originalPhotoCheck.message);

  return {
    ...assetsAfter,
    protectedTables: protectedRowCount(protectedAfter),
    assetSummaryUnchanged: true,
    protectedTablesUnchanged: true,
    pendingOrdersUnchanged: true,
  };
}

function migrateTombstoneInTx(
  db: Db,
  userId: string,
  characterId: string,
  inspection: LegacyDeletedInspection,
  startedAt: string,
  finishedAt: string,
): OfflineUpgradeCharacterReport {
  const saveRowBefore = readFullSaveRow(db, userId, characterId);
  const protectedBefore = captureProtectedTables(db, userId, characterId);
  const pendingBefore = capturePendingOrders(db, userId, characterId);
  const sessionsBefore = readWriterSessionRows(db, userId, characterId);

  const inserted = db.raw
    .prepare(
      `INSERT INTO character_heads
         (user_id, character_id, map_id, version, data_epoch, writer_epoch, writer_session_id, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
    )
    .run(
      userId,
      characterId,
      inspection.mapId,
      inspection.saves.server_revision,
      inspection.dataEpoch,
      inspection.saves.deleted_at,
      inspection.saves.created_at,
      finishedAt,
    );
  if (Number(inserted.changes) !== 1) isolate('HEAD_INSERT_FAILED', '写入删除标记 head 失败');
  completeMigrationRows(db, userId, characterId, ALL_DOMAIN_TARGETS, startedAt, finishedAt);

  const head = readHead(db, userId, characterId);
  if (!head) reconcileFailure('删除标记角色缺少 head');
  if (head.map_id !== inspection.mapId) reconcileFailure('删除标记角色 head 地图键不正确');
  if (head.version !== inspection.saves.server_revision) reconcileFailure('删除标记角色版本不一致');
  if (head.data_epoch !== inspection.dataEpoch) reconcileFailure('删除标记角色数据代次不正确');
  if (head.writer_epoch !== 0 || head.writer_session_id !== null) reconcileFailure('删除标记角色写入会话状态不正确');
  if (head.deleted_at !== inspection.saves.deleted_at) reconcileFailure('删除标记被改变');
  if (head.created_at !== inspection.saves.created_at || head.updated_at !== finishedAt) reconcileFailure('删除标记角色时间字段不正确');

  const saveRowAfter = readFullSaveRow(db, userId, characterId);
  if (!saveRowBefore || !saveRowAfter || canonicalJson(saveRowBefore) !== canonicalJson(saveRowAfter)) {
    reconcileFailure('删除标记角色的 saves 原始记录被改动');
  }
  const domainRows = readDomainRows(db, userId, characterId);
  if (domainRows.length !== 0) reconcileFailure('删除标记角色不应生成持久域正文');
  const pendingAfter = capturePendingOrders(db, userId, characterId);
  if (!pendingOrderSnapshotEquals(pendingBefore, pendingAfter)) reconcileFailure('删除标记角色的待结订单被改动');
  const protectedAfter = captureProtectedTables(db, userId, characterId);
  if (!protectedSnapshotEquals(protectedBefore, protectedAfter)) reconcileFailure('删除标记角色的受保护数据被改动');
  const sessionsAfter = readWriterSessionRows(db, userId, characterId);
  checkWriterSessions(sessionsBefore, sessionsAfter, false, finishedAt);
  assertMigrationRecordsComplete(db, userId, characterId, ALL_DOMAIN_TARGETS, startedAt, finishedAt);

  return {
    userId,
    characterId,
    outcome: 'migrated',
    kind: 'deleted',
    version: head.version,
    dataEpoch: head.data_epoch,
    mapId: head.map_id,
    domains: 0,
    reconcile: {
      coins: 0,
      ownedItems: 0,
      ownedThemes: 0,
      inventoryFurniture: 0,
      placedFurniture: 0,
      rooms: 0,
      stacks: 0,
      bags: 0,
      questsClaimed: 0,
      photoRefs: 0,
      pendingOrders: pendingAfter.rows,
      protectedTables: protectedRowCount(protectedAfter),
      assetSummaryUnchanged: true,
      protectedTablesUnchanged: true,
      pendingOrdersUnchanged: true,
    },
  };
}

function migrateCharacterInTx(
  db: Db,
  userId: string,
  characterId: string,
  startedAt: string,
  finishedAt: string,
): OfflineUpgradeCharacterReport {
  const inspection = inspectCharacter(db, userId, characterId);
  if (inspection.action === 'already_current') {
    return {
      userId,
      characterId,
      outcome: 'already_current',
      kind: inspection.kind,
      version: inspection.version,
      dataEpoch: inspection.dataEpoch,
      mapId: inspection.mapId,
      domains: inspection.domains,
    };
  }
  if (inspection.action === 'migrate_legacy_deleted') {
    return migrateTombstoneInTx(db, userId, characterId, inspection, startedAt, finishedAt);
  }

  const sessionsBefore = readWriterSessionRows(db, userId, characterId);
  const protectedBefore = captureProtectedTables(db, userId, characterId);
  const pendingBefore = capturePendingOrders(db, userId, characterId);
  const assetsBefore = assetSummaryOfBundle(inspection.bundle, pendingBefore.rows);
  const expectSessionsClosed = inspection.action === 'migrate_existing_head_active';

  if (expectSessionsClosed) {
    db.raw
      .prepare('UPDATE character_writer_sessions SET active = 0, closed_at = ? WHERE user_id = ? AND character_id = ? AND active = 1')
      .run(finishedAt, userId, characterId);
  }

  // 离线升级不走线上 writeCharacterBundleInTx（其要求已有 head、版本递增且代次不变）：
  // 直接插入已核验的 inspection.slices（检查阶段已确认这些已知域行不存在），
  // 并写入或按同身份/同版本/未删除条件提升已有 head，两个分支统一使用 inspection 的代次且 writer_session_id = NULL。
  const version = inspection.saves.server_revision;
  if (inspection.action === 'migrate_legacy_active') {
    const insertedHead = db.raw
      .prepare(
        `INSERT INTO character_heads
           (user_id, character_id, map_id, version, data_epoch, writer_epoch, writer_session_id, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        userId,
        characterId,
        inspection.mapId,
        version,
        inspection.dataEpoch,
        inspection.writerEpoch,
        inspection.saves.created_at,
        finishedAt,
      );
    if (Number(insertedHead.changes) !== 1) isolate('HEAD_INSERT_FAILED', '写入升级后 head 失败');
  } else {
    const updatedHead = db.raw
      .prepare(
        `UPDATE character_heads
         SET map_id = ?, version = ?, data_epoch = ?, writer_epoch = ?, writer_session_id = NULL, deleted_at = NULL, updated_at = ?
         WHERE user_id = ? AND character_id = ? AND version = ? AND data_epoch = ? AND writer_epoch = ? AND deleted_at IS NULL`,
      )
      .run(
        inspection.mapId,
        version,
        inspection.dataEpoch,
        inspection.writerEpoch,
        finishedAt,
        userId,
        characterId,
        inspection.head.version,
        inspection.head.data_epoch,
        inspection.head.writer_epoch,
      );
    if (Number(updatedHead.changes) !== 1) isolate('HEAD_UPDATE_FAILED', '已有 head 状态与升级前核验不一致，拒绝覆盖');
  }

  const insertDomain = db.raw.prepare(
    `INSERT INTO character_domains
       (user_id, character_id, domain_key, map_id, format_version, domain_version, content_json, content_hash, last_changed_version, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
  );
  for (const slice of inspection.slices) {
    if (slice.contentHash !== sha256HexOf(slice.contentJson)) isolate('DOMAIN_SLICE_HASH_MISMATCH', `持久域 ${slice.domainKey} 拆分摘要校验失败`);
    const insertedDomain = insertDomain.run(
      userId,
      characterId,
      slice.domainKey,
      slice.mapId,
      DOMAIN_FORMAT_VERSION,
      slice.contentJson,
      slice.contentHash,
      version,
      finishedAt,
    );
    if (Number(insertedDomain.changes) !== 1) isolate('DOMAIN_INSERT_FAILED', `写入持久域 ${slice.domainKey} 失败`);
  }

  const mirrorSummaryJson = JSON.stringify(summarizeBundleForMirror(inspection.bundle));
  const updatedMirror = db.raw
    .prepare('UPDATE saves SET summary_json = ?, updated_at = ? WHERE user_id = ? AND character_id = ? AND server_revision = ? AND deleted_at IS NULL')
    .run(mirrorSummaryJson, finishedAt, userId, characterId, version);
  if (Number(updatedMirror.changes) !== 1) isolate('SAVE_MIRROR_UPDATE_FAILED', '更新 saves 镜像摘要/时间失败');

  completeMigrationRows(
    db,
    userId,
    characterId,
    inspection.slices.map((slice) => ({ domainKey: slice.domainKey, mapId: slice.mapId })),
    startedAt,
    finishedAt,
  );

  const reconcile = reconcileActiveMigration(db, {
    userId,
    characterId,
    originalBundle: inspection.bundle,
    originalSaves: inspection.saves,
    slices: inspection.slices,
    mapId: inspection.mapId,
    version: inspection.saves.server_revision,
    dataEpoch: inspection.dataEpoch,
    writerEpoch: inspection.writerEpoch,
    finishedAt,
    protectedBefore,
    pendingBefore,
    assetsBefore,
    sessionsBefore,
    expectSessionsClosed,
  });
  assertMigrationRecordsComplete(
    db,
    userId,
    characterId,
    inspection.slices.map((slice) => ({ domainKey: slice.domainKey, mapId: slice.mapId })),
    startedAt,
    finishedAt,
  );

  return {
    userId,
    characterId,
    outcome: 'migrated',
    kind: 'active',
    version: inspection.saves.server_revision,
    dataEpoch: inspection.dataEpoch,
    mapId: inspection.mapId,
    domains: inspection.slices.length,
    reconcile,
  };
}

function safeCharacterKind(db: Db, userId: string, characterId: string): 'active' | 'deleted' | 'unknown' {
  try {
    const row = db.raw.prepare('SELECT deleted_at FROM saves WHERE user_id = ? AND character_id = ?').get(userId, characterId) as
      | { deleted_at: string | null }
      | undefined;
    if (!row) return 'unknown';
    return row.deleted_at !== null ? 'deleted' : 'active';
  } catch {
    return 'unknown';
  }
}

function processCharacterWithIsolation(
  db: Db,
  userId: string,
  characterId: string,
  nextNow: () => string,
): OfflineUpgradeCharacterReport {
  const startedAt = nextNow();
  try {
    const pre = inspectCharacter(db, userId, characterId);
    if (pre.action === 'already_current') {
      return {
        userId,
        characterId,
        outcome: 'already_current',
        kind: pre.kind,
        version: pre.version,
        dataEpoch: pre.dataEpoch,
        mapId: pre.mapId,
        domains: pre.domains,
      };
    }
    return db.tx(() => migrateCharacterInTx(db, userId, characterId, startedAt, nextNow()));
  } catch (error) {
    const finishedAt = nextNow();
    const errorText = describeError(error);
    const kind = safeCharacterKind(db, userId, characterId);
    try {
      db.tx(() => recordFailureRows(db, userId, characterId, startedAt, finishedAt, errorText));
    } catch (recordError) {
      throw new OfflineUpgradeError(
        'FAILURE_RECORD_FAILED',
        `无法记录角色 ${userId}/${characterId} 的失败状态：${sanitizeErrorText(recordError instanceof Error ? recordError.message : String(recordError))}`,
      );
    }
    return { userId, characterId, outcome: 'failed', kind, error: errorText };
  }
}

function normalizeBatchSize(value: number | undefined): number {
  if (value === undefined) return DEFAULT_OFFLINE_UPGRADE_BATCH_SIZE;
  if (!Number.isInteger(value) || value < 1 || value > MAX_OFFLINE_UPGRADE_BATCH_SIZE) {
    throw new OfflineUpgradeError('INVALID_BATCH_SIZE', `batchSize 必须是 1–${MAX_OFFLINE_UPGRADE_BATCH_SIZE} 的整数`);
  }
  return value;
}

function normalizeMaxCharacters(value: number | undefined): number | null {
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new OfflineUpgradeError('INVALID_MAX_CHARACTERS', 'maxCharacters 必须是正整数');
  }
  return value;
}

function normalizeAfter(value: { userId: string; characterId: string } | null | undefined): { userId: string; characterId: string } | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value) || typeof value.userId !== 'string' || value.userId === '' || typeof value.characterId !== 'string' || value.characterId === '') {
    throw new OfflineUpgradeError('INVALID_CURSOR', '续跑游标 after 需要非空的 userId 与 characterId');
  }
  return { userId: value.userId, characterId: value.characterId };
}

function assertToolDatabase(db: Db): number {
  const versionRow = db.raw.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const rawVersion = Number(versionRow?.user_version ?? 0);
  if (rawVersion !== LATEST_DB_VERSION || db.version !== LATEST_DB_VERSION) {
    throw new OfflineUpgradeError(
      'DB_VERSION_UNSUPPORTED',
      `离线升级需要数据库迁移版本 ${LATEST_DB_VERSION}（当前 ${rawVersion}）；请先在副本上用当前服务端迁移结构`,
    );
  }
  const integrity = db.raw.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
  if (integrity?.integrity_check !== 'ok') {
    throw new OfflineUpgradeError('DATABASE_CORRUPT', `当前数据库完整性检查失败：${String(integrity?.integrity_check ?? 'unknown')}`);
  }
  return rawVersion;
}

function fetchCharacterKeys(
  db: Db,
  after: { userId: string; characterId: string } | null,
  limit: number,
): Array<{ userId: string; characterId: string }> {
  const rows = after
    ? (db.raw
        .prepare(
          `SELECT user_id, character_id FROM saves
           WHERE user_id > ? OR (user_id = ? AND character_id > ?)
           ORDER BY user_id, character_id LIMIT ?`,
        )
        .all(after.userId, after.userId, after.characterId, limit) as Array<{ user_id: string; character_id: string }>)
    : (db.raw
        .prepare('SELECT user_id, character_id FROM saves ORDER BY user_id, character_id LIMIT ?')
        .all(limit) as Array<{ user_id: string; character_id: string }>);
  return rows.map((row) => ({ userId: row.user_id, characterId: row.character_id }));
}

/**
 * 执行一次离线升级（同步、显式调用）。调用前必须已停写并生成/校验升级前备份；
 * 空库不写入任何行，直接返回 empty 报告。每个角色独立事务；失败角色只回滚自己并记录失败，
 * 不影响同批/后续角色；重跑已完成角色不产生任何数据库变化。
 */
export function runOfflineUpgrade(db: Db, options: OfflineUpgradeOptions): OfflineUpgradeReport {
  if (!isRecord(options)) throw new OfflineUpgradeError('INVALID_OPTIONS', '缺少离线升级选项');
  const fixedNow = typeof options.nowIso === 'string' && options.nowIso.length > 0 ? options.nowIso : null;
  const nextNow = (): string => fixedNow ?? new Date().toISOString();
  const startedAt = nextNow();
  const databaseVersion = assertToolDatabase(db);
  const batchSize = normalizeBatchSize(options.batchSize);
  const maxCharacters = normalizeMaxCharacters(options.maxCharacters);
  const after = normalizeAfter(options.after);
  const backupCheck = verifyUpgradeBackup(db, options.backupFile);
  const totalCharacters = rowCount(db.raw, 'saves');

  const characters: OfflineUpgradeCharacterReport[] = [];
  const failures: OfflineUpgradeFailure[] = [];
  const runLimit = maxCharacters ?? Number.POSITIVE_INFINITY;
  let cursor = after;
  let attempted = 0;
  let migrated = 0;
  let alreadyCurrent = 0;
  let failed = 0;
  let tombstoned = 0;
  let batches = 0;
  let hasMore = false;

  while (attempted < runLimit) {
    const remaining = Number.isFinite(runLimit) ? (runLimit as number) - attempted : batchSize;
    const want = Math.min(batchSize, remaining);
    if (want <= 0) break;
    const keys = fetchCharacterKeys(db, cursor, want);
    if (keys.length === 0) break;
    batches += 1;
    for (const key of keys) {
      const report = processCharacterWithIsolation(db, key.userId, key.characterId, nextNow);
      characters.push(report);
      if (report.outcome === 'migrated') {
        migrated += 1;
        if (report.kind === 'deleted') tombstoned += 1;
      } else if (report.outcome === 'already_current') {
        alreadyCurrent += 1;
      } else {
        failed += 1;
        failures.push({ userId: key.userId, characterId: key.characterId, error: report.error ?? 'failed' });
      }
      attempted += 1;
      cursor = key;
    }
    if (attempted >= runLimit) {
      hasMore = fetchCharacterKeys(db, cursor, 1).length > 0;
      break;
    }
    if (keys.length < want) break;
  }

  const finishedAt = nextNow();
  const reconciled = failures.length === 0;
  return {
    targetFormatVersion: DOMAIN_FORMAT_VERSION,
    databaseVersion,
    backup: backupCheck,
    batchSize,
    totalCharacters,
    batches,
    attempted,
    migrated,
    alreadyCurrent,
    failed,
    tombstoned,
    empty: totalCharacters === 0,
    hasMore,
    resumeAfter: hasMore ? cursor : null,
    reconciled,
    startedAt,
    finishedAt,
    characters,
    failures,
  };
}
