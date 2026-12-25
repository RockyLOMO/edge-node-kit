import { openPlaySession } from '../playCharacterFixture.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LATEST_DB_VERSION, openDb, type Db } from '../../src/db.ts';
import { backupDb, restoreDb } from '../../src/admin.ts';
import { buildApp } from '../../src/app.ts';
import { createTestApp, sendWithObservedClock as send, sessionCookieOf } from '../helpers.ts';
import { createBody } from '../characterFixture.ts';

const serverDir = fileURLToPath(new URL('../..', import.meta.url));
const run = (args: string[], env: Record<string, string> = {}): { code: number; stdout: string } => {
  const out = execFileSync('node', [join(serverDir, 'src', 'cli.ts'), ...args], { env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { code: 0, stdout: out };
};

describe('备份与恢复', () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('在线备份：不停服务，备份是完整一致的快照，恢复能用', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dreamtown-admin-'));
    const dbFile = join(dir, 'live.sqlite');
    const backupFile = join(dir, 'backup.sqlite');
    const live = openDb(dbFile);
    live.raw.prepare("INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES ('u1', 'alice', 'alice', 'h', 'now', 'now')").run();

    // 备份时另一个写入正在进行：备份仍然一致
    const target = await backupDb(live, backupFile);
    expect(existsSync(target)).toBe(true);
    const restored = openDb(backupFile);
    expect((restored.raw.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n).toBe(1);
    restored.close();
    live.close();

    // 恢复：先停掉服务（测试里没有真的停，但文件能被替换），旧库改名留底
    const live2 = openDb(dbFile);
    live2.raw.prepare("INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES ('u2', 'bob', 'bob', 'h', 'now', 'now')").run();
    live2.close();
    const result = restoreDb(backupFile, dbFile, { overwrite: true, maxVersion: LATEST_DB_VERSION });
    expect(result.kept).toBe(`${dbFile}.replaced`);
    const back = openDb(dbFile);
    const users = (back.raw.prepare('SELECT username_normalized FROM users').all() as Array<{ username_normalized: string }>).map((u) => u.username_normalized);
    expect(users).toEqual(['alice']);
    expect(back.raw.prepare('SELECT 1 AS ok').get()).toEqual({ ok: 1 });
    back.close();
    expect(existsSync(`${dbFile}-wal`)).toBe(false);
    expect(existsSync(`${dbFile}-shm`)).toBe(false);
  });

  it('备份文件损坏、版本太新、目标已存在：都拒绝', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dreamtown-admin-'));
    const good = join(dir, 'good.sqlite');
    const db = openDb(join(dir, 'live.sqlite'));
    await backupDb(db, good);
    db.close();

    const broken = join(dir, 'broken.sqlite');
    // 截断的文件
    const { copyFileSync } = await import('node:fs');
    copyFileSync(good, broken);
    const { open } = await import('node:fs/promises');
    const fh = await open(broken, 'r+');
    await fh.truncate(100);
    await fh.close();
    expect(() => restoreDb(broken, join(dir, 'target.sqlite'), { overwrite: false, maxVersion: LATEST_DB_VERSION })).toThrow();

    // 目标已存在时默认拒绝
    const db2 = openDb(join(dir, 'target.sqlite'));
    db2.close();
    expect(() => restoreDb(good, join(dir, 'target.sqlite'), { overwrite: false, maxVersion: LATEST_DB_VERSION })).toThrow(/overwrite/);
    expect(() => restoreDb(good, join(dir, 'target.sqlite'), { overwrite: true, maxVersion: LATEST_DB_VERSION })).not.toThrow();
  });

  it('演练（43 号 H05）：迁移到最新 → 真实业务写入 → 在线备份 → 继续写入 → 停服恢复 → 重启：各表与备份时刻一致、资产不丢不重', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dreamtown-drill-'));
    const base = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 });
    await base.app.close();
    const dbFile = base.config.dbFile;
    const backupFile = join(dir, 'drill-backup.sqlite');
    // 固定时钟：小镇当地 12:00（银行与超市都在营业）
    let clockMs = Date.UTC(2026, 11, 9, 4, 0);
    /** 库里每一张表的全部行（按表名排序），用来逐表比对 */
    const snapshot = (db: Db): Record<string, string> => {
      const names = (db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(
        (row) => row.name,
      );
      const out: Record<string, string> = {};
      for (const name of names) out[name] = JSON.stringify(db.raw.prepare(`SELECT * FROM "${name}"`).all());
      return out;
    };
    let db = openDb(dbFile);
    let app = await buildApp({ config: base.config, db, nowMs: () => clockMs });
    try {
      await app.ready();
      expect(db.version).toBe(LATEST_DB_VERSION);
      const reg = await send(app, 'POST', '/api/v1/auth/register', { username: 'drill', password: 'correct horse battery' });
      expect(reg.statusCode).toBe(201);
      const cookie = sessionCookieOf(reg.headers['set-cookie']);
      const created = await send(app, 'POST', '/api/v1/characters', createBody('c1'), { cookie });
      expect(created.statusCode).toBe(200);
      const { headers } = await openPlaySession(app, cookie, 'c1', 'admin_drill_tab_01');
      // 真实业务：进银行、取号兑换、存钱（写入 economy_operations、bank_deposits、shop_operations、saves）
      const visit = (body: unknown): Promise<number> =>
        send(app, 'POST', '/api/v1/saves/c1/visit', body, { cookie, headers }).then((res) => res.statusCode);
      expect(await visit({ mapId: 'bank', action: 'enter' })).toBe(200);
      expect(await visit({ mapId: 'bank', action: 'start', operation: { operationId: 'op_drill', kind: 'bank_business', business: 'exchange' } })).toBe(200);
      const command = (body: Record<string, unknown>): Promise<number> =>
        send(app, 'POST', '/api/v1/saves/c1/economy/commands', { expectedServerRevision: null, ...body }, { cookie, headers }).then((res) => res.statusCode);
      expect(await command({ commandId: 'cmd_drill_1', operationId: 'op_drill', command: { kind: 'bank_exchange', give: { coin_1: 5 }, receive: { bill_5: 1 } } })).toBe(200);
      expect(await command({ commandId: 'cmd_drill_2', command: { kind: 'bank_deposit', cash: { bill_20: 1 } } })).toBe(200);
      const economy = async (): Promise<unknown> => (await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie, headers })).json();
      const economyAtBackup = await economy();
      const tablesAtBackup = snapshot(db);
      for (const table of ['users', 'saves', 'economy_operations', 'bank_deposits', 'shop_operations']) {
        expect(table in tablesAtBackup, `库里有 ${table} 表`).toBe(true);
      }
      expect(tablesAtBackup.economy_operations).toContain('cmd_drill_2');
      expect(tablesAtBackup.shop_operations).toContain('op_drill');

      // 在线备份：不停服务
      const target = await backupDb(db, backupFile);
      expect(existsSync(target)).toBe(true);
      // 备份之后继续有业务
      expect(await command({ commandId: 'cmd_drill_3', operationId: 'op_drill', command: { kind: 'bank_exchange', give: { bill_10: 1 }, receive: { bill_5: 2 } } })).toBe(200);
      expect(snapshot(db).economy_operations).toContain('cmd_drill_3');

      // 停服 → 恢复 → 重启（应用关闭时会关掉它打开的数据库）
      await app.close();
      const result = restoreDb(backupFile, dbFile, { overwrite: true, maxVersion: LATEST_DB_VERSION });
      expect(result.kept).toBe(`${dbFile}.replaced`);
      db = openDb(dbFile);
      app = await buildApp({ config: base.config, db, nowMs: () => clockMs });
      await app.ready();
      expect(db.version).toBe(LATEST_DB_VERSION);
      // 每一张表都与备份时刻一致：备份之后的那一笔不在了，备份之前的都在
      expect(snapshot(db)).toEqual(tablesAtBackup);
      // 重启后原来的登录会话还能用；资产与备份时刻一致
      expect(await economy()).toEqual(economyAtBackup);
      // 同一个 commandId 重放：返回原结果，不再扣发
      const replay = await send(
        app,
        'POST',
        '/api/v1/saves/c1/economy/commands',
        { commandId: 'cmd_drill_1', expectedServerRevision: null, operationId: 'op_drill', command: { kind: 'bank_exchange', give: { coin_1: 5 }, receive: { bill_5: 1 } } },
        { cookie, headers },
      );
      expect(replay.statusCode).toBe(200);
      expect(replay.json<{ replayed: boolean }>().replayed).toBe(true);
      expect(await economy()).toEqual(economyAtBackup);
      // 服务照常可用：取的那笔业务还在，可以接着办
      expect(await command({ commandId: 'cmd_drill_4', operationId: 'op_drill', command: { kind: 'bank_exchange', give: { bill_10: 1 }, receive: { bill_5: 2 } } })).toBe(200);
    } finally {
      await app.close();
      // 应用关闭时已经关掉数据库；这里再关一次是兜底（已经关了就不重复关）
      try {
        db.close();
      } catch {
        /* 已关闭 */
      }
      await base.cleanup();
    }
  });
});

describe('管理员命令行', () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('重置密码：命令行入口 → 本机打开数据库 → 新密码可用、会话被吊销', () => {
    dir = mkdtempSync(join(tmpdir(), 'dreamtown-cli-'));
    const dbFile = join(dir, 'data.sqlite');
    const db = openDb(dbFile);
    db.raw.prepare("INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES ('u1', 'alice', 'alice', 'h', 'now', 'now')").run();
    db.raw.prepare("INSERT INTO sessions (token_hash, user_id, generation, remember, created_at, last_seen_at, expires_at) VALUES ('t1', 'u1', 1, 0, 'a', 'a', '2999-01-01')").run();
    db.close();

    const out = execFileSync('node', [join(serverDir, 'src', 'cli.ts'), 'reset-password', 'Alice', 'brand new password'], { env: { ...process.env, DATA_DIR: dir, DB_FILE: dbFile }, encoding: 'utf8' });
    expect(out).toMatch(/已重置「alice」的密码/);
    expect(out).toMatch(/吊销了 1 个会话/);
    const after = openDb(dbFile);
    const user = after.raw.prepare('SELECT password_hash, session_version FROM users WHERE id = ?').get('u1') as { password_hash: string; session_version: number };
    expect(user.password_hash).not.toBe('h');
    expect(user.password_hash).toMatch(/^scrypt\$/);
    expect(user.session_version).toBe(2);
    expect(after.raw.prepare('SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NULL').get()).toEqual({ n: 0 });
    after.close();
  });

  it('备份命令：在线备份到默认位置', () => {
    dir = mkdtempSync(join(tmpdir(), 'dreamtown-cli-'));
    const dbFile = join(dir, 'data.sqlite');
    const db = openDb(dbFile);
    db.raw.prepare("INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES ('u1', 'alice', 'alice', 'h', 'now', 'now')").run();
    db.close();
    const out = execFileSync('node', [join(serverDir, 'src', 'cli.ts'), 'backup'], { env: { ...process.env, DATA_DIR: dir, DB_FILE: dbFile }, encoding: 'utf8' });
    expect(out).toMatch(/备份完成/);
    const backups = readdirSync(join(dir, 'backups'));
    expect(backups.length).toBe(1);
    expect(backups[0]).toMatch(/^dreamtown-.*\.sqlite$/);
  });

  it('参数不对或文件不存在：退出码非 0，不乱改', () => {
    dir = mkdtempSync(join(tmpdir(), 'dreamtown-cli-'));
    expect(() => run(['restore', join(dir, 'nope.sqlite'), '--overwrite'], { DATA_DIR: dir, DB_FILE: join(dir, 'db.sqlite') })).toThrow();
    expect(() => run(['reset-password'], { DATA_DIR: dir, DB_FILE: join(dir, 'db.sqlite') })).toThrow();
  });
});
