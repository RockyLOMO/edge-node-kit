/**
 * 69 号 T15：单角色离线恢复演练（`game-server/src/save/migrations/restoreCharacter.ts`）与备份/快照来源测试。
 *
 * 覆盖：授权条件与目标库版本检查、save-backup 与 snapshot-file 来源校验、删除事实保护、
 * 当前核心/持久域损坏保护、只恢复非核心非权威域（home/garden/english/album）而保留当前 core
 * 与其它域、权威表/照片/回执不变、版本与数据/写入代次提升及旧代次写入拒绝、审计记录。
 *
 * 所有数据库与快照文件均建在系统临时目录的独立子文件夹中，绝不接触真实数据目录或 user.db。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LATEST_DB_VERSION, openDb } from '../../src/db.ts';
import type { Db } from '../../src/db.ts';
import { AppError } from '../../src/errors.ts';
import { SAVE_SCHEMA_VERSION } from '../../../shared/save/save-schema.ts';
import type { DomainRow, PlayBundleRoot } from '../../src/save/projection.ts';
import {
  buildMapView,
  createCharacterRecordInTx,
  getDomainRow,
  readDomainRows,
  readHead,
  readSaveMirror,
  writeCharacterBundleInTx,
} from '../../src/save/domainStore.ts';
import {
  canonicalJson,
  captureProtectedTables,
  createUpgradeBackup,
  protectedSnapshotEquals,
  readFullSaveRow,
  sha256HexOf,
} from '../../src/save/migrations/offlineUpgrade.ts';
import {
  RESTORABLE_DOMAIN_KEYS,
  RestoreCharacterError,
  restoreCharacter,
} from '../../src/save/migrations/restoreCharacter.ts';
import type {
  RestoreAuthorization,
  RestoreCharacterOptions,
  RestoreSource,
} from '../../src/save/migrations/restoreCharacter.ts';
import { OUTFIT, PNG_1X1, makeBundle } from '../fixtures.ts';

const NOW = '2026-01-01T00:00:00.000Z';
const RESTORE_NOW = '2026-02-01T08:00:00.000Z';

let db: Db;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dreamtown-t15-restore-'));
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

function restoreErrorOf(fn: () => unknown): RestoreCharacterError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RestoreCharacterError);
    return error as RestoreCharacterError;
  }
  throw new Error('expected RestoreCharacterError');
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

function restoreOpts(source: RestoreSource, extra: Partial<RestoreCharacterOptions> = {}): RestoreCharacterOptions {
  return {
    userId: 'u1',
    characterId: 'c1',
    source,
    authorization: { kind: 'isolated-copy' },
    operator: 'ops.tester',
    reason: '69 T15 离线恢复演练测试',
    nowIso: RESTORE_NOW,
    ...extra,
  };
}

function insertRawBackup(id: string, userId: string, characterId: string, revision: number, saveJson: string): void {
  db.raw
    .prepare(
      `INSERT INTO save_backups (id, user_id, character_id, server_revision, reason, save_json, size_bytes, created_at)
       VALUES (?, ?, ?, ?, 'restore-source', ?, ?, ?)`,
    )
    .run(id, userId, characterId, revision, saveJson, Buffer.byteLength(saveJson, 'utf8'), NOW);
}

function insertBackup(id: string, characterId: string, bundle: PlayBundleRoot, revision = 1): void {
  insertRawBackup(id, 'u1', characterId, revision, JSON.stringify(bundle));
}

function insertLegacySave(
  userId: string,
  characterId: string,
  saveJson: string | null,
  deletedAt: string | null = null,
  revision = 1,
): void {
  db.raw
    .prepare(
      `INSERT INTO saves (user_id, character_id, server_revision, schema_version, content_version, save_json, summary_json, size_bytes, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, 'test', ?, '{}', ?, ?, ?, ?)`,
    )
    .run(userId, characterId, revision, SAVE_SCHEMA_VERSION, saveJson, saveJson === null ? 0 : Buffer.byteLength(saveJson, 'utf8'), NOW, NOW, deletedAt);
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

function snapshotRow(row: unknown): string {
  return canonicalJson(row);
}

function nonRestorableRows(rows: DomainRow[]): Map<string, string> {
  const restorable = RESTORABLE_DOMAIN_KEYS as readonly string[];
  return new Map(rows.filter((r) => !restorable.includes(r.domain_key)).map((r) => [`${r.domain_key}:${r.map_id}`, snapshotRow(r)]));
}

function buildRestoreFixtures(): { current: PlayBundleRoot; source: PlayBundleRoot; photoSha: string } {
  const ref = seedPhoto('u1', 'c1');
  const current = makeBundle('c1', (p) => {
    p.profile.nickname = '现昵称';
    p.profile.lastScene = 'town';
    p.inventory.coins = 888;
    p.inventory.ownedItems = ['dress_blue'];
    p.inventory.furniture = [
      { instanceId: 'f_cur_t', furnitureId: 'table_cur' },
      { instanceId: 'f_src_c', furnitureId: 'chair_src' },
    ];
    p.settings.sound = false;
    p.rooms[0].themeId = 'cur_home_theme';
    p.rooms[0].furniture = [
      { instanceId: 'f_cur_t', furnitureId: 'table_cur', x: 0, y: 0, rotation: 0, z: 0, state: {}, placedAt: 5 },
    ];
    p.rooms.push({
      ...structuredClone(p.rooms[0]),
      roomId: 'c1:bakery',
      themeId: 'cur_bakery_theme',
      furniture: [],
    });
    p.garden.bouquets = 1;
    p.garden.plots[0] = { id: 0, flower: 'tulip', stage: 1 };
    p.learning.levels = { math: 1 };
  }) as PlayBundleRoot;

  const source = makeBundle('c1', (p) => {
    p.profile.nickname = '旧昵称';
    p.profile.lastScene = 'home';
    p.inventory.coins = 10;
    p.inventory.furniture = structuredClone(p.inventory.furniture);
    p.inventory.furniture.push(
      { instanceId: 'f_cur_t', furnitureId: 'table_cur' },
      { instanceId: 'f_src_c', furnitureId: 'chair_src' },
    );
    p.settings.sound = true;
    p.rooms[0].themeId = 'src_home_theme';
    p.rooms[0].furniture = [
      { instanceId: 'f_src_c', furnitureId: 'chair_src', x: 2, y: 3, rotation: 1, z: 0, state: {}, placedAt: 99 },
    ];
    p.rooms[0].photoWall = { frame_main: ['p_src_1', null, null] };
    p.rooms.push({
      ...structuredClone(p.rooms[0]),
      roomId: 'c1:bakery',
      themeId: 'src_bakery_should_not_restore',
      furniture: [],
      photoWall: {},
    });
    p.album = [photoWithRef('c1', 'p_src_1', ref)];
    p.garden.bouquets = 5;
    p.garden.plots[0] = { id: 0, flower: 'rose', stage: 2 };
    p.garden.flowers = { rose: 2 };
    p.learning.levels = { math: 3, english: 2 };
    p.learning.skills = { 'math.add20': { independent: 6, hinted: 1, skipped: 0 } };
  }) as PlayBundleRoot;

  return { current, source, photoSha: ref.sha256 };
}

describe('恢复授权、目标库版本与删除事实保护', () => {
  it('必须显式声明 isolated-copy 或 pre-write(writesStopped)，operator/reason/ID 必填且格式合法', () => {
    createCharacterRecordInTx(db, 'u1', 'c1', makeBundle('c1') as PlayBundleRoot, NOW);
    const headBefore = readHead(db, 'u1', 'c1');
    const src: RestoreSource = { kind: 'save-backup', backupId: 'unused' };

    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts(src, { authorization: undefined as unknown as RestoreAuthorization }))).code).toBe('RESTORE_UNAUTHORIZED');
    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts(src, { authorization: { kind: 'other' } as unknown as RestoreAuthorization }))).code).toBe('RESTORE_UNAUTHORIZED');
    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts(src, { authorization: { kind: 'pre-write', writesStopped: false } as unknown as RestoreAuthorization }))).code).toBe('WRITES_NOT_STOPPED');
    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts(src, { operator: '   ' }))).code).toBe('INVALID_ARGUMENT');
    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts(src, { reason: '' }))).code).toBe('INVALID_ARGUMENT');
    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts(src, { userId: 'bad user!' }))).code).toBe('INVALID_ARGUMENT');
    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts(src, { characterId: 'c1;drop' }))).code).toBe('INVALID_ARGUMENT');

    expect(readHead(db, 'u1', 'c1')).toEqual(headBefore);
  });

  it('目标数据库迁移版本不等于当前版本时拒绝恢复且不写入', () => {
    createCharacterRecordInTx(db, 'u1', 'c1', makeBundle('c1') as PlayBundleRoot, NOW);
    db.raw.exec('PRAGMA user_version = 1');
    try {
      expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'b1' }))).code).toBe('TARGET_VERSION_UNSUPPORTED');
    } finally {
      db.raw.exec(`PRAGMA user_version = ${LATEST_DB_VERSION}`);
    }
    expect(readHead(db, 'u1', 'c1')!.version).toBe(1);
  });

  it('pre-write 声明停写但仍有活动写入会话时拒绝恢复', () => {
    const { source } = buildRestoreFixtures();
    createCharacterRecordInTx(db, 'u1', 'c1', makeBundle('c1') as PlayBundleRoot, NOW);
    insertBackup('bk_pre', 'c1', source);
    db.raw
      .prepare("INSERT INTO character_writer_sessions (user_id, character_id, session_id, writer_epoch, active, created_at, last_seen_at, closed_at) VALUES ('u1', 'c1', 'sess_live', 0, 1, ?, ?, NULL)")
      .run(NOW, NOW);
    const beforeHead = readHead(db, 'u1', 'c1');
    const beforeMirror = readSaveMirror(db, 'u1', 'c1');

    const err = restoreErrorOf(() =>
      restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'bk_pre' }, { authorization: { kind: 'pre-write', writesStopped: true } })),
    );
    expect(err.code).toBe('WRITES_NOT_STOPPED');
    expect(readHead(db, 'u1', 'c1')).toEqual(beforeHead);
    expect(readSaveMirror(db, 'u1', 'c1')).toEqual(beforeMirror);
  });

  it('已删除目标角色禁止恢复复活、未迁移旧角色先升级、目标缺失均安全报错', () => {
    // 1) 目标 saves 已删除
    insertLegacySave('u1', 'c_del', null, NOW, 4);
    insertRawBackup('bk_del_target', 'u1', 'c_del', 3, JSON.stringify(makeBundle('c_del')));
    expect(restoreErrorOf(() =>
      restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'bk_del_target' }, { characterId: 'c_del' })),
    ).code).toBe('CHARACTER_DELETED');
    expect(readFullSaveRow(db, 'u1', 'c_del')!.deleted_at).toBe(NOW);
    expect(readHead(db, 'u1', 'c_del')).toBeUndefined();

    // 2) 目标未迁移（无 head 的旧 saves）
    const legacyJson = JSON.stringify(makeBundle('c_legacy'));
    insertLegacySave('u1', 'c_legacy', legacyJson, null, 2);
    insertRawBackup('bk_legacy_target', 'u1', 'c_legacy', 2, legacyJson);
    expect(restoreErrorOf(() =>
      restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'bk_legacy_target' }, { characterId: 'c_legacy' })),
    ).code).toBe('CHARACTER_NOT_MIGRATED');
    expect(readHead(db, 'u1', 'c_legacy')).toBeUndefined();

    // 3) 目标角色不存在
    insertRawBackup('bk_missing_target', 'u1', 'c_none', 1, JSON.stringify(makeBundle('c_none')));
    expect(restoreErrorOf(() =>
      restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'bk_missing_target' }, { characterId: 'c_none' })),
    ).code).toBe('CHARACTER_NOT_FOUND');
  });
});

describe('恢复来源（save-backup 与快照文件）校验', () => {
  it('备份不存在、跨角色备份、backupId 不一致与未知来源类型都拒绝', () => {
    createCharacterRecordInTx(db, 'u1', 'c1', makeBundle('c1') as PlayBundleRoot, NOW);
    insertBackup('bk_c2', 'c2', makeBundle('c2') as PlayBundleRoot);
    insertRawBackup('bk_u2', 'u2', 'c1', 1, JSON.stringify(makeBundle('c1'))); // 同角色名但属于 u2
    insertBackup('bk_c1', 'c1', makeBundle('c1') as PlayBundleRoot);
    const beforeHead = readHead(db, 'u1', 'c1');
    const beforeMirror = readSaveMirror(db, 'u1', 'c1');

    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'no_such_backup' }))).code).toBe('SOURCE_NOT_FOUND');
    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'bk_c2' }))).code).toBe('SOURCE_NOT_FOUND');
    // u2 名下的备份不能被 u1 的角色读到
    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'bk_u2' }))).code).toBe('SOURCE_NOT_FOUND');
    expect(restoreErrorOf(() =>
      restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'bk_c1' }, { backupId: 'another-id' })),
    ).code).toBe('BACKUP_ID_MISMATCH');
    expect(restoreErrorOf(() =>
      restoreCharacter(db, restoreOpts({ kind: 'mystery' } as unknown as RestoreSource)),
    ).code).toBe('SOURCE_UNSUPPORTED');

    expect(readHead(db, 'u1', 'c1')).toEqual(beforeHead);
    expect(readSaveMirror(db, 'u1', 'c1')).toEqual(beforeMirror);
  });

  it('来源 JSON 损坏、角色不符、缺 garden、多角色或未来格式都被拒绝且不写入', () => {
    createCharacterRecordInTx(db, 'u1', 'c1', makeBundle('c1') as PlayBundleRoot, NOW);
    const beforeHead = readHead(db, 'u1', 'c1');
    const beforeMirror = readSaveMirror(db, 'u1', 'c1');
    const beforeDomains = readDomainRows(db, 'u1', 'c1').map(snapshotRow);

    insertRawBackup('b_json', 'u1', 'c1', 1, '{broken-json');
    insertBackup('b_char', 'c1', makeBundle('c_other') as PlayBundleRoot);
    const noGarden = makeBundle('c1') as PlayBundleRoot;
    delete (noGarden.profiles[0] as Record<string, unknown>).garden;
    insertBackup('b_garden', 'c1', noGarden);
    insertBackup('b_new', 'c1', { ...makeBundle('c1'), formatVersion: 99 } as PlayBundleRoot);
    const multi = makeBundle('c1') as PlayBundleRoot;
    multi.profiles.push(makeBundle('c2').profiles[0]);
    insertBackup('b_multi', 'c1', multi);

    const cases: Array<[string, string]> = [
      ['b_json', 'SOURCE_INVALID'],
      ['b_char', 'SOURCE_CHARACTER_MISMATCH'],
      ['b_garden', 'SOURCE_INCOMPLETE'],
      ['b_new', 'SOURCE_TOO_NEW'],
      ['b_multi', 'SOURCE_INVALID'],
    ];
    for (const [backupId, code] of cases) {
      expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId }))).code, backupId).toBe(code);
    }

    expect(readHead(db, 'u1', 'c1')).toEqual(beforeHead);
    expect(readSaveMirror(db, 'u1', 'c1')).toEqual(beforeMirror);
    expect(readDomainRows(db, 'u1', 'c1').map(snapshotRow)).toEqual(beforeDomains);
  });

  it('快照路径不存在、为当前实时库、SHA 不符、不可读、缺表或未来版本快照都拒绝', async () => {
    createCharacterRecordInTx(db, 'u1', 'c1', makeBundle('c1') as PlayBundleRoot, NOW);
    const snapFile = join(dir, 'snap-valid.sqlite');
    await createUpgradeBackup(db, snapFile);
    const beforeMirror = readSaveMirror(db, 'u1', 'c1');

    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts({ kind: 'snapshot-file', file: join(dir, 'missing-snap.sqlite') }))).code).toBe('SNAPSHOT_NOT_FOUND');
    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts({ kind: 'snapshot-file', file: String(db.raw.location()) }))).code).toBe('SNAPSHOT_IS_LIVE_DATABASE');
    expect(restoreErrorOf(() =>
      restoreCharacter(db, restoreOpts({ kind: 'snapshot-file', file: snapFile, expectedSha256: '0'.repeat(64) })),
    ).code).toBe('SNAPSHOT_SHA_MISMATCH');

    // 非 SQLite 文件：无论报 SNAPSHOT_UNREADABLE 还是底层只读打开/查询错误，都必须拒绝且不写入
    const garbageFile = join(dir, 'snap-garbage.sqlite');
    writeFileSync(garbageFile, 'definitely not a sqlite database file, just plain text padding....');
    expect(() => restoreCharacter(db, restoreOpts({ kind: 'snapshot-file', file: garbageFile }))).toThrow();

    // 只有 users 表、缺 saves 表 -> SNAPSHOT_INCOMPLETE
    const incompleteFile = join(dir, 'snap-incomplete.sqlite');
    const inc = new DatabaseSync(incompleteFile);
    inc.exec('CREATE TABLE users (id TEXT PRIMARY KEY); PRAGMA user_version = 13;');
    inc.close();
    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts({ kind: 'snapshot-file', file: incompleteFile }))).code).toBe('SNAPSHOT_INCOMPLETE');

    // 未来版本快照 -> SNAPSHOT_FUTURE
    const futureFile = join(dir, 'snap-future.sqlite');
    await createUpgradeBackup(db, futureFile);
    const fut = new DatabaseSync(futureFile);
    fut.exec(`PRAGMA user_version = ${LATEST_DB_VERSION + 1};`);
    fut.close();
    expect(restoreErrorOf(() => restoreCharacter(db, restoreOpts({ kind: 'snapshot-file', file: futureFile }))).code).toBe('SNAPSHOT_FUTURE');

    expect(readSaveMirror(db, 'u1', 'c1')).toEqual(beforeMirror);
  });

  it('快照内角色不存在、已删除或 head 已删除均拒绝（保留删除事实）', async () => {
    createCharacterRecordInTx(db, 'u1', 'c1', makeBundle('c1') as PlayBundleRoot, NOW);
    const snapPath = join(dir, 'snap-deleted.sqlite');
    const snap = openDb(snapPath);
    try {
      snap.raw.prepare("INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES ('u1', 'u1', 'U1', 'h', ?, ?)").run(NOW, NOW);
      snap.raw
        .prepare("INSERT INTO saves (user_id, character_id, server_revision, schema_version, content_version, save_json, summary_json, size_bytes, created_at, updated_at, deleted_at) VALUES ('u1', 'c_del', 2, 2, 't', NULL, '{}', 0, ?, ?, ?)")
        .run(NOW, NOW, NOW);
      // saves 未删但 head 已删除
      snap.raw
        .prepare("INSERT INTO saves (user_id, character_id, server_revision, schema_version, content_version, save_json, summary_json, size_bytes, created_at, updated_at, deleted_at) VALUES ('u1', 'c1', 2, 2, 't', ?, '{}', 10, ?, ?, NULL)")
        .run(JSON.stringify(makeBundle('c1')), NOW, NOW);
      snap.raw
        .prepare("INSERT INTO character_heads (user_id, character_id, map_id, version, data_epoch, writer_epoch, deleted_at, created_at, updated_at) VALUES ('u1', 'c1', 'home', 2, 1, 0, ?, ?, ?)")
        .run(NOW, NOW, NOW);
    } finally {
      snap.close();
    }

    const optsDel = restoreOpts({ kind: 'snapshot-file', file: snapPath }, { characterId: 'c_del' });
    expect(restoreErrorOf(() => restoreCharacter(db, optsDel)).code).toBe('SNAPSHOT_DELETED');
    const optsHeadDel = restoreOpts({ kind: 'snapshot-file', file: snapPath }, { characterId: 'c1' });
    expect(restoreErrorOf(() => restoreCharacter(db, optsHeadDel)).code).toBe('SNAPSHOT_DELETED');
    const optsMissing = restoreOpts({ kind: 'snapshot-file', file: snapPath }, { characterId: 'c_absent' });
    expect(restoreErrorOf(() => restoreCharacter(db, optsMissing)).code).toBe('SNAPSHOT_CHARACTER_NOT_FOUND');
  });

  it('新格式快照的 saves 正文与核心持久域不一致时拒绝（SNAPSHOT_INCONSISTENT）', async () => {
    createCharacterRecordInTx(db, 'u1', 'c1', makeBundle('c1', (p) => { p.inventory.coins = 50; }) as PlayBundleRoot, NOW);
    const snapFile = join(dir, 'snap-inconsistent.sqlite');
    await createUpgradeBackup(db, snapFile);

    const raw = new DatabaseSync(snapFile);
    raw
      .prepare("UPDATE saves SET save_json = ? WHERE user_id = 'u1' AND character_id = 'c1'")
      .run(JSON.stringify(makeBundle('c1', (p) => { p.inventory.coins = 77777; })));
    raw.close();

    expect(restoreErrorOf(() =>
      restoreCharacter(db, restoreOpts({ kind: 'snapshot-file', file: snapFile })),
    ).code).toBe('SNAPSHOT_INCONSISTENT');
  });
});

describe('当前状态损坏保护', () => {
  it('当前核心持久域内容与 saves 不一致时拒绝覆盖（CORE_STATE_MISMATCH）', () => {
    const { source } = buildRestoreFixtures();
    createCharacterRecordInTx(db, 'u1', 'c1', makeBundle('c1') as PlayBundleRoot, NOW);
    insertBackup('bk_ok', 'c1', source);

    const coreRow = getDomainRow(db, 'u1', 'c1', 'core')!;
    const tampered = JSON.parse(coreRow.content_json);
    tampered.inventory.coins = 999999;
    const json = JSON.stringify(tampered);
    db.raw
      .prepare("UPDATE character_domains SET content_json = ?, content_hash = ? WHERE user_id = 'u1' AND character_id = 'c1' AND domain_key = 'core'")
      .run(json, sha256HexOf(json));

    const beforeHead = readHead(db, 'u1', 'c1');
    const beforeMirror = readSaveMirror(db, 'u1', 'c1');
    expect(restoreErrorOf(() =>
      restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'bk_ok' })),
    ).code).toBe('CORE_STATE_MISMATCH');

    // 失败不改 saves/head，也不擅自把损坏核心域改写回其它值
    expect(readHead(db, 'u1', 'c1')).toEqual(beforeHead);
    expect(readSaveMirror(db, 'u1', 'c1')).toEqual(beforeMirror);
    expect(getDomainRow(db, 'u1', 'c1', 'core')!.content_json).toBe(json);
  });

  it('当前其它持久域正文损坏时回滚整次恢复（不留下半恢复状态）', () => {
    const { source } = buildRestoreFixtures();
    createCharacterRecordInTx(db, 'u1', 'c1', makeBundle('c1') as PlayBundleRoot, NOW);
    insertBackup('bk_ok', 'c1', source);
    db.raw
      .prepare("UPDATE character_domains SET content_json = '{corrupted' WHERE user_id = 'u1' AND character_id = 'c1' AND domain_key = 'garden'")
      .run();

    const beforeHead = readHead(db, 'u1', 'c1');
    const beforeMirror = readSaveMirror(db, 'u1', 'c1');
    const err = restoreErrorOf(() => restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'bk_ok' })));
    // readDomainRows 对坏行抛 AppError(TEMPORARY_UNAVAILABLE)，restoreCharacter 包装为 RESTORE_FAILED 并回滚
    expect(err.code).toBe('RESTORE_FAILED');
    expect(readHead(db, 'u1', 'c1')).toEqual(beforeHead);
    expect(readSaveMirror(db, 'u1', 'c1')).toEqual(beforeMirror);
  });
});

describe('备份与快照恢复、核心保留与代次隔离', () => {
  it('从 save-backup 恢复非核心四域：保留当前 core/其它域/受保护表，提升代次并拒绝旧代次写入', () => {
    const { current, source, photoSha } = buildRestoreFixtures();
    createCharacterRecordInTx(db, 'u1', 'c1', current, NOW);
    insertBackup('bk_restore', 'c1', source, 1);

    // 当前有绑定写入会话与活动 writer session、旧代次回执
    db.raw.prepare("UPDATE character_heads SET writer_epoch = 1, writer_session_id = 'sess_cur' WHERE user_id = 'u1' AND character_id = 'c1'").run();
    db.raw
      .prepare("INSERT INTO character_writer_sessions (user_id, character_id, session_id, writer_epoch, active, created_at, last_seen_at, closed_at) VALUES ('u1', 'c1', 'sess_cur', 1, 1, ?, ?, NULL)")
      .run(NOW, NOW);
    db.raw
      .prepare("INSERT INTO action_receipts (user_id, character_id, data_epoch, op_id, batch_id, sequence, map_id, payload_hash, status, result_version, created_at) VALUES ('u1', 'c1', 1, 'op_old', 'b_old', 1, 'town', 'ph', 'applied', 1, ?)")
      .run(NOW);

    const beforeHead = readHead(db, 'u1', 'c1')!;
    const beforeSaves = readFullSaveRow(db, 'u1', 'c1')!;
    const coreBefore = snapshotRow(getDomainRow(db, 'u1', 'c1', 'core'));
    const nonCoreNonRestBefore = nonRestorableRows(readDomainRows(db, 'u1', 'c1'));
    const protectedBefore = captureProtectedTables(db, 'u1', 'c1');

    const result = restoreCharacter(db, restoreOpts({ kind: 'save-backup', backupId: 'bk_restore' }));

    expect(result.before).toEqual({ version: 1, dataEpoch: 1, writerEpoch: 1, mapId: 'town', deletedAt: null });
    expect(result.after.version).toBe(beforeHead.version + 1);
    expect(result.after.dataEpoch).toBe(beforeHead.data_epoch + 1);
    expect(result.after.writerEpoch).toBe(beforeHead.writer_epoch + 1);
    expect(result.after.writerSessionId).toBeNull();
    expect(result.after.mapId).toBe('town');
    expect(result.after.deletedAt).toBeNull();
    expect(result.preservedCoreDomain).toBe('core');
    expect([...result.restoredDomains].sort()).toEqual([...RESTORABLE_DOMAIN_KEYS].sort());
    expect(result.unchangedDomains).toEqual([]);
    expect(result.photoRefs).toEqual([photoSha]);

    // head 与 saves 镜像同步提升，map_id 保持当前值
    const headAfter = readHead(db, 'u1', 'c1')!;
    expect(headAfter.version).toBe(result.after.version);
    expect(headAfter.data_epoch).toBe(result.after.dataEpoch);
    expect(headAfter.writer_epoch).toBe(result.after.writerEpoch);
    expect(headAfter.writer_session_id).toBeNull();
    expect(headAfter.map_id).toBe('town');
    expect(headAfter.created_at).toBe(beforeHead.created_at);

    const savesAfter = readFullSaveRow(db, 'u1', 'c1')!;
    expect(savesAfter.server_revision).toBe(result.after.version);
    expect(savesAfter.created_at).toBe(beforeSaves.created_at);
    expect(savesAfter.summary_json).toBe(beforeSaves.summary_json);
    expect(savesAfter.updated_at).toBe(RESTORE_NOW);
    const mirrorJson = JSON.parse(savesAfter.save_json!) as PlayBundleRoot;
    expect(mirrorJson.profiles[0].inventory.coins).toBe(888); // 当前 core 余额保留，未被来源 10 覆盖
    expect(mirrorJson.profiles[0].profile.nickname).toBe('现昵称');
    expect(mirrorJson.profiles[0].settings.sound).toBe(false);
    expect(mirrorJson.profiles[0].garden.bouquets).toBe(5);
    expect(mirrorJson.profiles[0].learning.levels).toEqual({ math: 3, english: 2 });

    // core 与所有不可恢复域（含 bakery 的 cur_bakery_theme 而非来源 bakery）逐行未变
    expect(snapshotRow(getDomainRow(db, 'u1', 'c1', 'core'))).toBe(coreBefore);
    const nonRestAfter = nonRestorableRows(readDomainRows(db, 'u1', 'c1'));
    expect(nonRestAfter.size).toBe(nonCoreNonRestBefore.size);
    for (const [key, value] of nonCoreNonRestBefore) expect(nonRestAfter.get(key), key).toBe(value);

    // 四域与当前持久域投影一致
    expect(buildMapView(db, 'u1', 'c1', 'home').view.rooms![0]!.themeId).toBe('src_home_theme');
    expect(buildMapView(db, 'u1', 'c1', 'bakery').view.rooms![0]!.themeId).toBe('cur_bakery_theme');
    expect((buildMapView(db, 'u1', 'c1', 'garden').view.garden as { bouquets: number }).bouquets).toBe(5);
    expect((buildMapView(db, 'u1', 'c1', 'town').view.inventory as { coins: number }).coins).toBe(888);

    // 活动写入会话被关闭
    const sess = db.raw.prepare("SELECT active, closed_at FROM character_writer_sessions WHERE user_id = 'u1' AND character_id = 'c1' AND session_id = 'sess_cur'").get() as { active: number; closed_at: string | null };
    expect(sess.active).toBe(0);
    expect(sess.closed_at).toBe(RESTORE_NOW);

    // 受保护表（照片、备份、回执等）完全未变；旧回执留在旧代次，新代次无回执
    expect(protectedSnapshotEquals(captureProtectedTables(db, 'u1', 'c1'), protectedBefore)).toBe(true);
    const receipts = db.raw.prepare('SELECT data_epoch FROM action_receipts WHERE user_id = ? AND character_id = ?').all('u1', 'c1') as Array<{ data_epoch: number }>;
    expect(receipts).toEqual([{ data_epoch: 1 }]);

    // 拒绝旧代次写入与旧版本覆盖，head 不受影响
    expect(appErrorOf(() =>
      writeCharacterBundleInTx(db, 'u1', 'c1', makeBundle('c1') as PlayBundleRoot, { version: headAfter.version + 1, dataEpoch: beforeHead.data_epoch }),
    ).code).toBe('DATA_EPOCH_STALE');
    expect(appErrorOf(() =>
      writeCharacterBundleInTx(db, 'u1', 'c1', makeBundle('c1') as PlayBundleRoot, { version: headAfter.version, dataEpoch: headAfter.data_epoch }),
    ).code).toBe('VERSION_CONFLICT');
    expect(readHead(db, 'u1', 'c1')).toEqual(headAfter);

    // 审计记录完整可追溯
    expect(result.audit).toMatchObject({
      action: 'restore-character',
      result: 'restored',
      operator: 'ops.tester',
      reason: '69 T15 离线恢复演练测试',
      backupId: 'bk_restore',
      authorization: 'isolated-copy',
      userId: 'u1',
      characterId: 'c1',
      beforeVersion: result.before.version,
      afterVersion: result.after.version,
      beforeDataEpoch: result.before.dataEpoch,
      afterDataEpoch: result.after.dataEpoch,
      beforeWriterEpoch: result.before.writerEpoch,
      afterWriterEpoch: result.after.writerEpoch,
      finishedAt: RESTORE_NOW,
    });
    expect(result.audit.source).toEqual({ kind: 'save-backup', backupId: 'bk_restore', serverRevision: 1 });
  });

  it('带 head/domains 的一致快照可恢复，并记录来源和摘要', async () => {
    const { current, source } = buildRestoreFixtures();
    createCharacterRecordInTx(db, 'u1', 'c1', current, NOW);

    const srcDbPath = join(dir, 'source-account.sqlite');
    const srcDb = openDb(srcDbPath);
    try {
      srcDb.raw.prepare("INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES ('u1', 'u1', 'U1', 'h', ?, ?)").run(NOW, NOW);
      createCharacterRecordInTx(srcDb, 'u1', 'c1', source, NOW);
      const snapFile = join(dir, 'snap-new-format.sqlite');
      await createUpgradeBackup(srcDb, snapFile);
      const fileSha = sha256HexOf(readFileSync(snapFile));

      const result = restoreCharacter(db, restoreOpts({ kind: 'snapshot-file', file: snapFile, expectedSha256: fileSha }));
      expect(result.audit.backupId).toBe(`sha256:${fileSha}`);
      expect(result.audit.source).toMatchObject({ kind: 'snapshot-file', sha256: fileSha, userVersion: LATEST_DB_VERSION });
      expect(result.after.mapId).toBe('town');
      expect(result.after.dataEpoch).toBeGreaterThan(result.before.dataEpoch);
      expect(buildMapView(db, 'u1', 'c1', 'home').view.rooms![0]!.themeId).toBe('src_home_theme');
      expect((buildMapView(db, 'u1', 'c1', 'town').view.inventory as { coins: number }).coins).toBe(888);
    } finally {
      srcDb.close();
    }
  });
});
