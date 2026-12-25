/**
 * 69 号 T15：离线域迁移（`game-server/src/save/migrations/offlineUpgrade.ts`）测试。
 *
 * 说明：核对磁盘后 `migrations/` 下实际落盘的域迁移模块为 `offlineUpgrade.ts`（不存在 `domainMigration.ts`），
 * 因此本文件针对其真实导出接口验证：空库、正常库迁移、损坏/未知/未来版本记录不覆盖、
 * 失败隔离与重复运行、分批续跑、备份前置校验、照片引用校验与旧代次隔离。
 *
 * 所有数据库与备份文件均建在系统临时目录的独立子文件夹中，绝不接触真实数据目录。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LATEST_DB_VERSION, openDb } from '../../src/db.ts';
import type { Db } from '../../src/db.ts';
import { AppError } from '../../src/errors.ts';
import {
  PLAY_DOMAIN_KEYS,
  PLAY_GLOBAL_DOMAIN_MAP,
} from '../../../shared/save/playProtocol.ts';
import { SAVE_SCHEMA_VERSION } from '../../../shared/save/save-schema.ts';
import {
  DOMAIN_FORMAT_VERSION,
  mergeDomainsToBundle,
} from '../../src/save/projection.ts';
import type { PlayBundleRoot } from '../../src/save/projection.ts';
import {
  buildMapView,
  createCharacterRecordInTx,
  getDomainRow,
  readDomainRows,
  readHead,
  readSaveMirror,
  summarizeBundle,
  writeCharacterBundleInTx,
} from '../../src/save/domainStore.ts';
import {
  OFFLINE_UPGRADE_FROM_VERSION,
  OFFLINE_UPGRADE_TO_VERSION,
  OfflineUpgradeError,
  canonicalJson,
  checkBundlePhotos,
  checkInlinePhotos,
  createUpgradeBackup,
  readFullSaveRow,
  readRawDomainRows,
  readWriterSessionRows,
  runOfflineUpgrade,
  sha256HexOf,
  verifyUpgradeBackup,
} from '../../src/save/migrations/offlineUpgrade.ts';
import { OUTFIT, PNG_1X1, makeBundle } from '../fixtures.ts';

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-02T00:00:00.000Z';
const LATEST2 = '2026-01-03T00:00:00.000Z';

let db: Db;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dreamtown-t15-domain-mig-'));
  db = openDb(join(dir, 'account.sqlite'));
  const insertUser = db.raw.prepare(
    "INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'h', ?, ?)",
  );
  insertUser.run('u1', 'u1', 'U1', NOW, NOW);
  insertUser.run('u2', 'u2', 'U2', NOW, NOW);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function offlineErrorOf(fn: () => unknown): OfflineUpgradeError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(OfflineUpgradeError);
    return error as OfflineUpgradeError;
  }
  throw new Error('expected OfflineUpgradeError');
}

async function asyncErrorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected promise to reject');
}

function appErrorOf(fn: () => unknown): AppError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return error as AppError;
  }
  throw new Error('expected AppError');
}

interface LegacySaveOptions {
  revision?: number;
  schemaVersion?: number;
  contentVersion?: string;
  deletedAt?: string | null;
  updatedAt?: string;
}

/** 直接写旧服务端形态的 saves 行（不写 head / domains）。 */
function insertLegacySave(
  userId: string,
  characterId: string,
  bundle: PlayBundleRoot | null,
  opts: LegacySaveOptions = {},
  rawJsonOverride?: string,
): void {
  const json = rawJsonOverride ?? (bundle ? JSON.stringify(bundle) : null);
  const summary = bundle ? JSON.stringify(summarizeBundle(bundle)) : '{}';
  db.raw
    .prepare(
      `INSERT INTO saves (user_id, character_id, server_revision, schema_version, content_version, save_json, summary_json, size_bytes, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      userId,
      characterId,
      opts.revision ?? 1,
      opts.schemaVersion ?? SAVE_SCHEMA_VERSION,
      opts.contentVersion ?? 'test',
      json,
      summary,
      json === null ? 0 : Buffer.byteLength(json, 'utf8'),
      NOW,
      opts.updatedAt ?? NOW,
      opts.deletedAt ?? null,
    );
}

function insertSaveBackupRow(id: string, userId: string, characterId: string, revision: number, bundle: PlayBundleRoot): void {
  const json = JSON.stringify(bundle);
  db.raw
    .prepare(
      `INSERT INTO save_backups (id, user_id, character_id, server_revision, reason, save_json, size_bytes, created_at)
       VALUES (?, ?, ?, ?, 'test-backup', ?, ?, ?)`,
    )
    .run(id, userId, characterId, revision, json, Buffer.byteLength(json, 'utf8'), NOW);
}

function seedPhoto(userId: string, characterId: string): { sha256: string; bytes: number } {
  const sha256 = sha256HexOf(PNG_1X1);
  db.raw
    .prepare('INSERT INTO photos (user_id, character_id, sha256, bytes, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, characterId, sha256, PNG_1X1.byteLength, PNG_1X1, NOW);
  return { sha256, bytes: PNG_1X1.byteLength };
}

function photoWithRef(characterId: string, photoId: string, ref: { sha256: string; bytes: number }): Record<string, unknown> {
  return {
    photoId,
    characterId,
    sceneId: 'home',
    createdAt: 1000,
    background: 'castle',
    expression: 'smile',
    pose: 'stand',
    look: { appearance: { skin: 'peach', eyes: 'violet' }, outfit: { ...OUTFIT } },
    subjectName: '小莓',
    stickers: [],
    svg: '<svg><rect width="1" height="1"/></svg>',
    pngRef: { sha256: ref.sha256, bytes: ref.bytes },
  };
}

function insertReceipt(userId: string, characterId: string, dataEpoch: number, resultVersion: number, opId: string): void {
  db.raw
    .prepare(
      `INSERT INTO action_receipts (user_id, character_id, data_epoch, op_id, batch_id, sequence, map_id, payload_hash, status, result_version, created_at)
       VALUES (?, ?, ?, ?, 'batch_1', 1, 'town', 'hash', 'applied', ?, ?)`,
    )
    .run(userId, characterId, dataEpoch, opId, resultVersion, NOW);
}

function insertWriterSession(
  userId: string,
  characterId: string,
  sessionId: string,
  writerEpoch: number,
  active: 0 | 1,
): void {
  db.raw
    .prepare(
      `INSERT INTO character_writer_sessions (user_id, character_id, session_id, writer_epoch, active, created_at, last_seen_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(userId, characterId, sessionId, writerEpoch, active, NOW, NOW, active === 0 ? NOW : null);
}

function migrationRows(userId: string, characterId: string): Array<{
  domain_key: string;
  map_id: string;
  from_version: number;
  to_version: number;
  status: string;
  started_at: string;
  finished_at: string | null;
  error: string | null;
}> {
  return db.raw
    .prepare('SELECT domain_key, map_id, from_version, to_version, status, started_at, finished_at, error FROM domain_migrations WHERE user_id = ? AND character_id = ? ORDER BY domain_key, map_id, to_version')
    .all(userId, characterId) as unknown as Array<{
    domain_key: string;
    map_id: string;
    from_version: number;
    to_version: number;
    status: string;
    started_at: string;
    finished_at: string | null;
    error: string | null;
  }>;
}

function snapshotTable(table: 'character_heads' | 'character_domains' | 'domain_migrations' | 'saves'): unknown[] {
  const rows = db.raw.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all();
  return rows.map((row) => canonicalJson(row)).sort();
}

describe('空库与升级前备份前置校验', () => {
  it('空库升级返回 empty 报告，不写入任何迁移行，且备份文件不被改动', async () => {
    const backupFile = join(dir, 'pre-upgrade.sqlite');
    const check = await createUpgradeBackup(db, backupFile);
    expect(check.savesVerified).toBe(0);
    expect(check.userVersion).toBe(LATEST_DB_VERSION);
    const beforeHash = sha256HexOf(readFileSync(backupFile));

    const report = runOfflineUpgrade(db, { backupFile, nowIso: NOW });
    expect(report.empty).toBe(true);
    expect(report.totalCharacters).toBe(0);
    expect(report.attempted).toBe(0);
    expect(report.migrated).toBe(0);
    expect(report.alreadyCurrent).toBe(0);
    expect(report.failed).toBe(0);
    expect(report.tombstoned).toBe(0);
    expect(report.batches).toBe(0);
    expect(report.reconciled).toBe(true);
    expect(report.hasMore).toBe(false);
    expect(report.resumeAfter).toBeNull();
    expect(report.characters).toEqual([]);
    expect(report.failures).toEqual([]);
    expect(report.databaseVersion).toBe(LATEST_DB_VERSION);
    expect(report.targetFormatVersion).toBe(DOMAIN_FORMAT_VERSION);
    expect(report.backup.file).toBe(backupFile);

    for (const table of ['character_heads', 'character_domains', 'domain_migrations'] as const) {
      const row = db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
      expect(row.n, table).toBe(0);
    }
    // 备份文件保持只读、未被修改，重跑空库结果一致
    expect(sha256HexOf(readFileSync(backupFile))).toBe(beforeHash);
    expect(runOfflineUpgrade(db, { backupFile, nowIso: LATER }).empty).toBe(true);
  });

  it('备份必须存在、不能是当前库自身、绝不覆盖已有文件；非法批量/游标参数拒绝', async () => {
    expect(offlineErrorOf(() => verifyUpgradeBackup(db, join(dir, 'missing.sqlite'))).code).toBe('BACKUP_NOT_FOUND');
    expect(offlineErrorOf(() => verifyUpgradeBackup(db, String(db.raw.location()))).code).toBe('BACKUP_IS_LIVE_DATABASE');

    const backupFile = join(dir, 'backup.sqlite');
    await createUpgradeBackup(db, backupFile);
    const originalHash = sha256HexOf(readFileSync(backupFile));

    const dupErr = await asyncErrorOf(createUpgradeBackup(db, backupFile));
    expect(dupErr).toBeInstanceOf(OfflineUpgradeError);
    expect((dupErr as OfflineUpgradeError).code).toBe('BACKUP_DESTINATION_EXISTS');
    // 拒绝覆盖后原备份内容未变
    expect(sha256HexOf(readFileSync(backupFile))).toBe(originalHash);

    const liveDestErr = await asyncErrorOf(createUpgradeBackup(db, String(db.raw.location())));
    expect((liveDestErr as OfflineUpgradeError).code).toBe('BACKUP_IS_LIVE_DATABASE');

    expect(offlineErrorOf(() => runOfflineUpgrade(db, { backupFile, batchSize: 0 })).code).toBe('INVALID_BATCH_SIZE');
    expect(offlineErrorOf(() => runOfflineUpgrade(db, { backupFile, batchSize: 101 })).code).toBe('INVALID_BATCH_SIZE');
    expect(offlineErrorOf(() => runOfflineUpgrade(db, { backupFile, maxCharacters: 0 })).code).toBe('INVALID_MAX_CHARACTERS');
    expect(offlineErrorOf(() => runOfflineUpgrade(db, { backupFile, after: { userId: '', characterId: 'c1' } })).code).toBe('INVALID_CURSOR');
    expect(offlineErrorOf(() => runOfflineUpgrade(db, { backupFile: '' })).code).toBe('BACKUP_NOT_FOUND');
  });

  it('备份生成后 saves 或其它非目标表发生变化时拒绝开始升级', async () => {
    insertLegacySave('u1', 'c1', null, { revision: 3, deletedAt: NOW });
    insertLegacySave('u1', 'c2', null, { revision: 1, deletedAt: NOW });
    const backupFile = join(dir, 'pre.sqlite');
    await createUpgradeBackup(db, backupFile);

    // 非目标表（save_backups）新增行 -> 备份未覆盖当前数据
    insertSaveBackupRow('bk_late', 'u1', 'c1', 3, makeBundle('c1') as PlayBundleRoot);
    expect(offlineErrorOf(() => verifyUpgradeBackup(db, backupFile)).code).toBe('BACKUP_DOES_NOT_MATCH_LIVE');
    expect(offlineErrorOf(() => runOfflineUpgrade(db, { backupFile })).code).toBe('BACKUP_DOES_NOT_MATCH_LIVE');
    db.raw.prepare("DELETE FROM save_backups WHERE id = 'bk_late'").run();

    // saves 行字段变更 -> 与备份逐字段不一致
    db.raw.prepare("UPDATE saves SET server_revision = 9 WHERE user_id = 'u1' AND character_id = 'c1'").run();
    expect(offlineErrorOf(() => verifyUpgradeBackup(db, backupFile)).code).toBe('BACKUP_SAVES_MISMATCH');
    expect(offlineErrorOf(() => runOfflineUpgrade(db, { backupFile })).code).toBe('BACKUP_SAVES_MISMATCH');

    // 两次拒绝均未迁移任何角色
    expect(readHead(db, 'u1', 'c1')).toBeUndefined();
    expect(readHead(db, 'u1', 'c2')).toBeUndefined();
    expect(migrationRows('u1', 'c1')).toEqual([]);
  });
});

describe('正常库迁移', () => {
  it('旧删除标记角色只写删除态 head 与完成记录，保留删除事实、代次高水位且不生成持久域', async () => {
    const backupBundle = makeBundle('c_del', (p) => {
      p.profile.lastScene = 'garden';
    }) as PlayBundleRoot;
    insertLegacySave('u1', 'c_del', null, { revision: 5, deletedAt: NOW });
    insertSaveBackupRow('bk_del_1', 'u1', 'c_del', 4, makeBundle('c_del') as PlayBundleRoot);
    insertSaveBackupRow('bk_del_2', 'u1', 'c_del', 5, backupBundle);
    insertReceipt('u1', 'c_del', 2, 5, 'op_del_old');

    const backupFile = join(dir, 'pre-del.sqlite');
    await createUpgradeBackup(db, backupFile);
    const savesBefore = readFullSaveRow(db, 'u1', 'c_del')!;

    const report = runOfflineUpgrade(db, { backupFile, nowIso: NOW });
    expect(report.failed).toBe(0);
    expect(report.migrated).toBe(1);
    expect(report.tombstoned).toBe(1);
    expect(report.reconciled).toBe(true);
    expect(report.characters[0]).toMatchObject({
      userId: 'u1',
      characterId: 'c_del',
      outcome: 'migrated',
      kind: 'deleted',
      version: 5,
      mapId: 'garden',
      domains: 0,
    });

    const head = readHead(db, 'u1', 'c_del')!;
    expect(head.deleted_at).toBe(NOW);
    expect(head.map_id).toBe('garden');
    expect(head.version).toBe(5);
    expect(head.data_epoch).toBe(3); // max(1, 回执最大代次 2 + 1)
    expect(head.writer_epoch).toBe(0);
    expect(head.writer_session_id).toBeNull();
    expect(head.created_at).toBe(NOW);

    expect(readDomainRows(db, 'u1', 'c_del')).toEqual([]);
    expect(canonicalJson(readFullSaveRow(db, 'u1', 'c_del'))).toBe(canonicalJson(savesBefore));

    const migs = migrationRows('u1', 'c_del');
    expect(migs).toHaveLength(PLAY_DOMAIN_KEYS.length);
    for (const row of migs) {
      expect(row.status).toBe('completed');
      expect(row.from_version).toBe(OFFLINE_UPGRADE_FROM_VERSION);
      expect(row.to_version).toBe(OFFLINE_UPGRADE_TO_VERSION);
      expect(row.error).toBeNull();
    }
    // 历史回执保留在旧代次，不被迁移删除或改写
    const receipts = db.raw.prepare('SELECT data_epoch, result_version FROM action_receipts WHERE user_id = ? AND character_id = ?').all('u1', 'c_del');
    expect(receipts).toEqual([{ data_epoch: 2, result_version: 5 }]);
  });

  it('旧服务端活跃角色拆分为全部持久域与 head，资产/房间/花园/学习/照片引用完整且可读', async () => {
    const ref = seedPhoto('u1', 'c_act');
    const bundleA = makeBundle('c_act', (p) => {
      p.profile.lastScene = 'town';
      p.inventory.coins = 321;
      p.inventory.ownedItems = ['dress_pink', 'dress_blue'];
      p.rooms[0].furniture = [
        { instanceId: 'f_home_1', furnitureId: 'bed', x: 0, y: 0, rotation: 0, z: 0, state: {}, placedAt: 10 },
      ];
      p.rooms.push({
        ...structuredClone(p.rooms[0]),
        roomId: 'c_act:bakery',
        themeId: 'strawberry',
        furniture: [{ instanceId: 'f_bak_1', furnitureId: 'table', x: 1, y: 1, rotation: 0, z: 0, state: {}, placedAt: 11 }],
      });
      p.garden.bouquets = 4;
      p.garden.plots[0] = { id: 0, flower: 'rose', stage: 2 };
      p.learning.levels = { math: 2 };
      p.album = [photoWithRef('c_act', 'p_act_1', ref)];
    }) as PlayBundleRoot;
    insertLegacySave('u1', 'c_act', bundleA, { revision: 4 });

    // lastScene 不是合法地图时回退到 home
    const bundleB = makeBundle('c_home', (p) => {
      p.profile.lastScene = 'not_a_scene';
      p.inventory.coins = 77;
    }) as PlayBundleRoot;
    insertLegacySave('u1', 'c_home', bundleB, { revision: 2 });

    const backupFile = join(dir, 'pre-active.sqlite');
    await createUpgradeBackup(db, backupFile);
    const report = runOfflineUpgrade(db, { backupFile, nowIso: NOW });

    expect(report.failures).toEqual([]);
    expect(report.failed).toBe(0);
    expect(report.migrated).toBe(2);
    expect(report.reconciled).toBe(true);

    const repA = report.characters.find((c) => c.characterId === 'c_act')!;
    expect(repA).toMatchObject({ outcome: 'migrated', kind: 'active', version: 4, mapId: 'town', domains: PLAY_DOMAIN_KEYS.length });
    expect(repA.reconcile).toMatchObject({
      coins: 321,
      rooms: 2,
      placedFurniture: 2,
      photoRefs: 1,
      assetSummaryUnchanged: true,
      protectedTablesUnchanged: true,
      pendingOrdersUnchanged: true,
    });

    const headA = readHead(db, 'u1', 'c_act')!;
    expect(headA.version).toBe(4);
    expect(headA.map_id).toBe('town');
    expect(headA.deleted_at).toBeNull();
    expect(headA.data_epoch).toBe(repA.dataEpoch);
    expect(headA.data_epoch).toBeGreaterThanOrEqual(1);

    const rowsA = readDomainRows(db, 'u1', 'c_act');
    expect(rowsA).toHaveLength(PLAY_DOMAIN_KEYS.length);
    expect(getDomainRow(db, 'u1', 'c_act', 'core')!.map_id).toBe(PLAY_GLOBAL_DOMAIN_MAP);
    const coreContent = JSON.parse(getDomainRow(db, 'u1', 'c_act', 'core')!.content_json);
    expect(coreContent.inventory.coins).toBe(321);
    expect(coreContent.inventory.ownedItems).toEqual(['dress_pink', 'dress_blue']);

    const homeRooms = JSON.parse(getDomainRow(db, 'u1', 'c_act', 'home')!.content_json).rooms;
    const bakeryRooms = JSON.parse(getDomainRow(db, 'u1', 'c_act', 'bakery')!.content_json).rooms;
    expect(homeRooms.map((r: { roomId: string }) => r.roomId)).toEqual(['c_act:home']);
    expect(bakeryRooms.map((r: { roomId: string }) => r.roomId)).toEqual(['c_act:bakery']);
    for (const row of rowsA) {
      if (row.domain_key === 'core') continue;
      expect(row.content_json, row.domain_key).not.toContain('"coins"');
    }

    const merged = mergeDomainsToBundle('c_act', rowsA);
    expect(merged.profiles[0].inventory.coins).toBe(321);
    expect(merged.profiles[0].rooms).toHaveLength(2);
    expect(merged.profiles[0].garden.bouquets).toBe(4);
    expect(merged.profiles[0].learning.levels).toEqual({ math: 2 });
    expect(merged.profiles[0].album[0]).toMatchObject({ photoId: 'p_act_1', pngRef: ref });
    expect(canonicalJson(JSON.parse(readSaveMirror(db, 'u1', 'c_act')!.save_json!))).toBe(canonicalJson(bundleA));

    // 拆分后的持久域可直接驱动生产地图投影读取
    const homeView = buildMapView(db, 'u1', 'c_act', 'home');
    expect(homeView.view.mapId).toBe('home');
    expect((homeView.view.rooms ?? []).map((r) => r.roomId)).toEqual(['c_act:home']);

    const headB = readHead(db, 'u1', 'c_home')!;
    expect(headB.map_id).toBe('home');
    expect(headB.version).toBe(2);
    expect(JSON.parse(getDomainRow(db, 'u1', 'c_home', 'core')!.content_json).inventory.coins).toBe(77);

    for (const cid of ['c_act', 'c_home']) {
      const migs = migrationRows('u1', cid);
      expect(migs).toHaveLength(PLAY_DOMAIN_KEYS.length);
      expect(migs.every((m) => m.status === 'completed' && m.error === null)).toBe(true);
    }
  });

  it('已有 head 但未拆分的角色升级时提升数据/写入代次、关闭写入会话并拒绝旧代次写入', async () => {
    const bundle = makeBundle('c_eh', (p) => {
      p.inventory.coins = 150;
    }) as PlayBundleRoot;
    createCharacterRecordInTx(db, 'u1', 'c_eh', bundle, NOW);
    // 模拟「有 head 但尚未拆分持久域」的中间态，同时带有旧写入会话和旧代次回执
    db.raw.prepare("DELETE FROM character_domains WHERE user_id = 'u1' AND character_id = 'c_eh'").run();
    insertWriterSession('u1', 'c_eh', 'sess_old', 2, 1);
    insertWriterSession('u1', 'c_eh', 'sess_closed', 1, 0);
    insertReceipt('u1', 'c_eh', 3, 1, 'op_before_mig');

    const backupFile = join(dir, 'pre-eh.sqlite');
    await createUpgradeBackup(db, backupFile);
    const report = runOfflineUpgrade(db, { backupFile, nowIso: NOW });
    const charReport = report.characters.find((c) => c.characterId === 'c_eh')!;
    expect(charReport.outcome).toBe('migrated');
    expect(report.failed).toBe(0);

    const head = readHead(db, 'u1', 'c_eh')!;
    expect(head.data_epoch).toBeGreaterThan(3);
    expect(head.writer_epoch).toBeGreaterThan(2);
    expect(head.writer_session_id).toBeNull();
    expect(head.version).toBe(1);

    const sessions = readWriterSessionRows(db, 'u1', 'c_eh');
    const sessOld = sessions.find((s) => s.session_id === 'sess_old')!;
    const sessClosed = sessions.find((s) => s.session_id === 'sess_closed')!;
    expect(sessOld.active).toBe(0);
    expect(sessOld.closed_at).toBe(NOW);
    expect(sessClosed.closed_at).toBe(NOW);

    // 旧代次回执原样留在旧代次；新代次下没有可重放的回执
    const allReceipts = db.raw.prepare('SELECT data_epoch FROM action_receipts WHERE user_id = ? AND character_id = ?').all('u1', 'c_eh') as Array<{ data_epoch: number }>;
    expect(allReceipts.map((r) => r.data_epoch)).toEqual([3]);
    const newEpochReceipts = db.raw
      .prepare('SELECT COUNT(*) AS n FROM action_receipts WHERE user_id = ? AND character_id = ? AND data_epoch = ?')
      .get('u1', 'c_eh', head.data_epoch) as { n: number };
    expect(newEpochReceipts.n).toBe(0);

    // 旧代次写入与新版本旧代次写入都被拒绝，head 不变
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c_eh', bundle, { version: head.version + 1, dataEpoch: 3 })).code).toBe('DATA_EPOCH_STALE');
    expect(appErrorOf(() => writeCharacterBundleInTx(db, 'u1', 'c_eh', bundle, { version: head.version, dataEpoch: head.data_epoch })).code).toBe('VERSION_CONFLICT');
    expect(readHead(db, 'u1', 'c_eh')).toEqual(head);
    expect(readDomainRows(db, 'u1', 'c_eh')).toHaveLength(PLAY_DOMAIN_KEYS.length);
  });
});

describe('损坏、未知或未来版本记录不覆盖与失败隔离', () => {
  it('坏 JSON 角色只回滚自己并记 failed，不影响其它角色；重跑不累积重复失败行', async () => {
    insertLegacySave('u1', 'c_bad', null, { revision: 1 }, '{not-valid-json');
    insertLegacySave('u1', 'c_ok_del', null, { revision: 2, deletedAt: NOW });

    const backupFile = join(dir, 'pre-bad.sqlite');
    await createUpgradeBackup(db, backupFile);
    const badSavesBefore = readFullSaveRow(db, 'u1', 'c_bad')!;

    const r1 = runOfflineUpgrade(db, { backupFile, nowIso: NOW });
    expect(r1.failed).toBe(1);
    expect(r1.migrated).toBe(1);
    expect(r1.reconciled).toBe(false);
    expect(r1.failures).toHaveLength(1);
    expect(r1.failures[0].characterId).toBe('c_bad');
    const badReport = r1.characters.find((c) => c.characterId === 'c_bad')!;
    expect(badReport.outcome).toBe('failed');
    expect(badReport.kind).toBe('active');
    expect(badReport.error).toContain('INVALID_SAVE_JSON');

    expect(readFullSaveRow(db, 'u1', 'c_bad')).toEqual(badSavesBefore);
    expect(readHead(db, 'u1', 'c_bad')).toBeUndefined();
    expect(readRawDomainRows(db, 'u1', 'c_bad')).toEqual([]);
    const migs1 = migrationRows('u1', 'c_bad');
    expect(migs1).toHaveLength(PLAY_DOMAIN_KEYS.length);
    for (const m of migs1) {
      expect(m.status).toBe('failed');
      expect(m.from_version).toBe(OFFLINE_UPGRADE_FROM_VERSION);
      expect(m.to_version).toBe(OFFLINE_UPGRADE_TO_VERSION);
      expect(m.error).toBeTruthy();
    }

    // 其它角色正常完成
    expect(readHead(db, 'u1', 'c_ok_del')!.deleted_at).toBe(NOW);

    // 重跑：完成角色 already_current，失败角色仍失败且不产生重复主键行、不改 saves
    const r2 = runOfflineUpgrade(db, { backupFile, nowIso: LATER });
    expect(r2.failed).toBe(1);
    expect(r2.migrated).toBe(0);
    expect(r2.alreadyCurrent).toBe(1);
    expect(migrationRows('u1', 'c_bad')).toHaveLength(PLAY_DOMAIN_KEYS.length);
    expect(readFullSaveRow(db, 'u1', 'c_bad')).toEqual(badSavesBefore);
    expect(readHead(db, 'u1', 'c_bad')).toBeUndefined();
  });

  it('无 head 但已有孤儿持久域行：失败隔离，未知域行逐字节保留', async () => {
    const bundle = makeBundle('c_orphan') as PlayBundleRoot;
    insertLegacySave('u1', 'c_orphan', bundle, { revision: 1 });
    const orphanJson = '{"keep":"me","nested":{"v":7}}';
    db.raw
      .prepare(
        `INSERT INTO character_domains (user_id, character_id, domain_key, map_id, format_version, domain_version, content_json, content_hash, last_changed_version, updated_at)
         VALUES ('u1', 'c_orphan', 'legacy_unknown_domain', 'legacy_map', 1, 3, ?, ?, 9, ?)`,
      )
      .run(orphanJson, sha256HexOf(orphanJson), NOW);
    const rawBefore = readRawDomainRows(db, 'u1', 'c_orphan');

    const backupFile = join(dir, 'pre-orphan.sqlite');
    await createUpgradeBackup(db, backupFile);
    const report = runOfflineUpgrade(db, { backupFile, nowIso: NOW });

    const rep = report.characters.find((c) => c.characterId === 'c_orphan')!;
    expect(rep.outcome).toBe('failed');
    expect(rep.error).toContain('ORPHAN_DOMAIN_ROWS');
    expect(readRawDomainRows(db, 'u1', 'c_orphan')).toEqual(rawBefore);
    expect(readRawDomainRows(db, 'u1', 'c_orphan')).toHaveLength(1);
    expect(readHead(db, 'u1', 'c_orphan')).toBeUndefined();
    // 未写入任何 completed 迁移记录覆盖未知状态
    expect(migrationRows('u1', 'c_orphan').some((m) => m.status === 'completed')).toBe(false);
  });

  it('未来格式持久域、未来迁移版本记录与已有 completed 记录绝不被降级或改写', async () => {
    // 1) 已有未来 format_version=99 的持久域
    createCharacterRecordInTx(db, 'u1', 'c_fdom', makeBundle('c_fdom') as PlayBundleRoot, NOW);
    db.raw
      .prepare("UPDATE character_domains SET format_version = 99 WHERE user_id = 'u1' AND character_id = 'c_fdom' AND domain_key = 'garden'")
      .run();
    const fdomDomainsBefore = readRawDomainRows(db, 'u1', 'c_fdom');
    const fdomHeadBefore = readHead(db, 'u1', 'c_fdom');

    // 2) 已有 to_version=99 的迁移记录（无 head 的删除标记角色）
    insertLegacySave('u1', 'c_fmig', null, { revision: 1, deletedAt: NOW });
    db.raw
      .prepare(
        `INSERT INTO domain_migrations (user_id, character_id, domain_key, map_id, from_version, to_version, status, started_at, finished_at, error)
         VALUES ('u1', 'c_fmig', 'core', '*', 0, 99, 'completed', ?, ?, NULL)`,
      )
      .run(NOW, NOW);
    const fmigRowsBefore = migrationRows('u1', 'c_fmig');

    // 3) 无 head 但已有 status='completed' 迁移记录
    insertLegacySave('u1', 'c_done', makeBundle('c_done') as PlayBundleRoot, { revision: 1 });
    db.raw
      .prepare(
        `INSERT INTO domain_migrations (user_id, character_id, domain_key, map_id, from_version, to_version, status, started_at, finished_at, error)
         VALUES ('u1', 'c_done', 'core', '*', 0, ?, 'completed', ?, ?, NULL)`,
      )
      .run(DOMAIN_FORMAT_VERSION, NOW, NOW);
    const doneRowsBefore = migrationRows('u1', 'c_done');

    const backupFile = join(dir, 'pre-future.sqlite');
    await createUpgradeBackup(db, backupFile);
    const report = runOfflineUpgrade(db, { backupFile, nowIso: NOW });
    expect(report.migrated).toBe(0);
    expect(report.failed).toBe(3);

    const byId = new Map(report.characters.map((c) => [c.characterId, c]));
    expect(byId.get('c_fdom')!.error).toContain('FUTURE_DOMAIN_FORMAT');
    expect(readRawDomainRows(db, 'u1', 'c_fdom')).toEqual(fdomDomainsBefore);
    expect(readHead(db, 'u1', 'c_fdom')).toEqual(fdomHeadBefore);
    // 未来持久域行绝不写低版本失败记录污染状态
    expect(migrationRows('u1', 'c_fdom')).toEqual([]);

    expect(byId.get('c_fmig')!.error).toContain('FUTURE_MIGRATION_VERSION');
    expect(migrationRows('u1', 'c_fmig')).toEqual(fmigRowsBefore);
    expect(readHead(db, 'u1', 'c_fmig')).toBeUndefined();

    expect(byId.get('c_done')!.error).toContain('COMPLETED_RECORD_WITHOUT_STATE');
    expect(migrationRows('u1', 'c_done')).toEqual(doneRowsBefore);
    expect(readHead(db, 'u1', 'c_done')).toBeUndefined();
  });

  it('角色 ID 不一致、未来存档格式与过高 schema_version 判失败且不改动原 saves 行', async () => {
    insertLegacySave('u1', 'c_idm', makeBundle('c_other') as PlayBundleRoot, { revision: 2 });
    const tooNewBundle = { ...makeBundle('c_toonew'), formatVersion: 99 } as PlayBundleRoot;
    insertLegacySave('u1', 'c_toonew', tooNewBundle, { revision: 3 });
    insertLegacySave('u1', 'c_schema', makeBundle('c_schema') as PlayBundleRoot, { revision: 4, schemaVersion: SAVE_SCHEMA_VERSION + 50 });

    const before = new Map(['c_idm', 'c_toonew', 'c_schema'].map((cid) => [cid, readFullSaveRow(db, 'u1', cid)]));
    const backupFile = join(dir, 'pre-invalid.sqlite');
    await createUpgradeBackup(db, backupFile);
    const report = runOfflineUpgrade(db, { backupFile, nowIso: NOW });

    expect(report.migrated).toBe(0);
    expect(report.failed).toBe(3);
    const byId = new Map(report.characters.map((c) => [c.characterId, c]));
    expect(byId.get('c_idm')!.error).toContain('CHARACTER_ID_MISMATCH');
    expect(byId.get('c_toonew')!.error).toContain('SAVE_TOO_NEW');
    expect(byId.get('c_schema')!.error).toContain('SAVE_TOO_NEW');

    for (const cid of ['c_idm', 'c_toonew', 'c_schema']) {
      expect(readFullSaveRow(db, 'u1', cid), cid).toEqual(before.get(cid));
      expect(readHead(db, 'u1', cid), cid).toBeUndefined();
      const migs = migrationRows('u1', cid);
      expect(migs.length, cid).toBe(PLAY_DOMAIN_KEYS.length);
      expect(migs.every((m) => m.status === 'failed'), cid).toBe(true);
    }
  });
});

describe('重复运行、分批与续跑游标', () => {
  it('已完成角色与已迁移删除标记角色重复运行净变化为 0（换 nowIso 也不改时间戳）', async () => {
    createCharacterRecordInTx(db, 'u1', 'c_cur', makeBundle('c_cur') as PlayBundleRoot, NOW);
    insertLegacySave('u1', 'c_del', null, { revision: 3, deletedAt: NOW });

    const backupFile = join(dir, 'pre-repeat.sqlite');
    await createUpgradeBackup(db, backupFile);
    const r1 = runOfflineUpgrade(db, { backupFile, nowIso: NOW });
    expect(r1.migrated).toBe(1);
    expect(r1.alreadyCurrent).toBe(1);

    const heads1 = snapshotTable('character_heads');
    const domains1 = snapshotTable('character_domains');
    const migs1 = snapshotTable('domain_migrations');
    const saves1 = snapshotTable('saves');

    const r2 = runOfflineUpgrade(db, { backupFile, nowIso: LATER });
    expect(r2.migrated).toBe(0);
    expect(r2.alreadyCurrent).toBe(2);
    expect(r2.failed).toBe(0);
    expect(r2.reconciled).toBe(true);

    expect(snapshotTable('character_heads')).toEqual(heads1);
    expect(snapshotTable('character_domains')).toEqual(domains1);
    expect(snapshotTable('domain_migrations')).toEqual(migs1);
    expect(snapshotTable('saves')).toEqual(saves1);
  });

  it('分批 maxCharacters/batchSize 与 after 游标续跑不重复不遗漏', async () => {
    for (const cid of ['c1', 'c2', 'c3', 'c4']) {
      insertLegacySave('u1', cid, null, { revision: 1, deletedAt: NOW });
    }
    const backupFile = join(dir, 'pre-batch.sqlite');
    await createUpgradeBackup(db, backupFile);

    const first = runOfflineUpgrade(db, { backupFile, batchSize: 1, maxCharacters: 2, nowIso: NOW });
    expect(first.batches).toBe(2);
    expect(first.attempted).toBe(2);
    expect(first.migrated).toBe(2);
    expect(first.hasMore).toBe(true);
    expect(first.resumeAfter).toEqual({ userId: 'u1', characterId: 'c2' });
    expect(first.characters.map((c) => c.characterId)).toEqual(['c1', 'c2']);

    const second = runOfflineUpgrade(db, {
      backupFile,
      batchSize: 2,
      maxCharacters: 10,
      after: first.resumeAfter,
      nowIso: LATER,
    });
    expect(second.attempted).toBe(2);
    expect(second.migrated).toBe(2);
    expect(second.alreadyCurrent).toBe(0);
    expect(second.hasMore).toBe(false);
    expect(second.resumeAfter).toBeNull();
    expect(second.characters.map((c) => c.characterId)).toEqual(['c3', 'c4']);

    const third = runOfflineUpgrade(db, { backupFile, nowIso: LATEST2 });
    expect(third.migrated).toBe(0);
    expect(third.alreadyCurrent).toBe(4);
    expect(third.attempted).toBe(4);
    for (const cid of ['c1', 'c2', 'c3', 'c4']) {
      expect(migrationRows('u1', cid)).toHaveLength(PLAY_DOMAIN_KEYS.length);
    }
  });

  it('升级成功的活跃角色用新备份重跑时已为当前状态且不再改写任何域或 head', async () => {
    insertLegacySave('u1', 'c_r', makeBundle('c_r') as PlayBundleRoot, { revision: 6 });
    const preBackup = join(dir, 'pre-r1.sqlite');
    await createUpgradeBackup(db, preBackup);
    const r1 = runOfflineUpgrade(db, { backupFile: preBackup, nowIso: NOW });
    expect(r1.migrated).toBe(1);

    const postBackup = join(dir, 'pre-r2.sqlite');
    await createUpgradeBackup(db, postBackup);
    const headBefore = readHead(db, 'u1', 'c_r');
    const domainsBefore = readRawDomainRows(db, 'u1', 'c_r');
    const r2 = runOfflineUpgrade(db, { backupFile: postBackup, nowIso: LATER });
    expect(r2.migrated).toBe(0);
    expect(r2.alreadyCurrent).toBe(1);
    expect(r2.failed).toBe(0);
    expect(readHead(db, 'u1', 'c_r')).toEqual(headBefore);
    expect(readRawDomainRows(db, 'u1', 'c_r')).toEqual(domainsBefore);
  });
});

describe('迁移用照片引用导出校验', () => {
  it('checkInlinePhotos 与 checkBundlePhotos 校验 PNG 头、字节数与 SHA-256', () => {
    const plain = makeBundle('c_p') as PlayBundleRoot;
    expect(checkInlinePhotos(plain)).toEqual({ ok: true });

    const dataUrl = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
    const inlineOk = makeBundle('c_p', (p) => {
      p.album = [{ photoId: 'p_inline', pngDataUrl: dataUrl }];
    }) as PlayBundleRoot;
    expect(checkInlinePhotos(inlineOk)).toEqual({ ok: true });

    const inlineBad = makeBundle('c_p', (p) => {
      p.album = [{ photoId: 'p_bad', pngDataUrl: 'data:image/png;base64,AAAA' }];
    }) as PlayBundleRoot;
    const badCheck = checkInlinePhotos(inlineBad);
    expect(badCheck.ok).toBe(false);
    if (!badCheck.ok) expect(badCheck.code).toBe('PHOTO_DATA_INVALID');

    const ref = seedPhoto('u1', 'c_p');
    const refBundle = makeBundle('c_p', (p) => {
      p.album = [photoWithRef('c_p', 'p_ref', ref)];
    }) as PlayBundleRoot;
    expect(checkBundlePhotos(db, 'u1', 'c_p', refBundle)).toEqual({ ok: true, photoRefs: [ref.sha256] });

    // 另一个角色名下没有这张照片 -> PHOTO_REF_MISSING
    const missingCheck = checkBundlePhotos(db, 'u1', 'c_other', makeBundle('c_other', (p) => {
      p.album = [photoWithRef('c_other', 'p_ref', ref)];
    }) as PlayBundleRoot);
    expect(missingCheck.ok).toBe(false);
    if (!missingCheck.ok) expect(missingCheck.code).toBe('PHOTO_REF_MISSING');

    // 图片字节被篡改（保留 33 字节文件头）-> 哈希不一致
    const tampered = Buffer.from(PNG_1X1);
    tampered[40] = (tampered[40]! ^ 0xff) & 0xff;
    db.raw.prepare("UPDATE photos SET data = ? WHERE user_id = 'u1' AND character_id = 'c_p'").run(tampered);
    const hashMismatch = checkBundlePhotos(db, 'u1', 'c_p', refBundle);
    expect(hashMismatch.ok).toBe(false);
    if (!hashMismatch.ok) expect(hashMismatch.code).toBe('PHOTO_REF_HASH_MISMATCH');
  });
});
