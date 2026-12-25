import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LATEST_DB_VERSION, openDb } from '../../src/db.ts';

function tempFile(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'dreamtown-db-'));
  return { file: join(dir, 'test.sqlite'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('数据库初始化和迁移', () => {
  it('新库：建表、版本号、WAL、外键都生效', () => {
    const { file, cleanup } = tempFile();
    try {
      const db = openDb(file);
      const tables = (db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
      for (const name of [
        'users',
        'sessions',
        'takeovers',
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
      ]) {
        expect(tables, `应该有表 ${name}`).toContain(name);
      }
      expect(db.version).toBe(LATEST_DB_VERSION);
      expect((db.raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode.toLowerCase()).toBe('wal');
      expect((db.raw.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
      db.close();
    } finally {
      cleanup();
    }
  });

  it('同一个文件再打开：不会重复建表，已有数据还在', () => {
    const { file, cleanup } = tempFile();
    try {
      const first = openDb(file);
      first.raw.prepare("INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES ('u1', 'a', 'A', 'h', 'now', 'now')").run();
      first.close();
      const second = openDb(file);
      expect(second.version).toBe(LATEST_DB_VERSION);
      expect((second.raw.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n).toBe(1);
      second.close();
    } finally {
      cleanup();
    }
  });

  it('外键约束真的生效：会话不能指向不存在的用户', () => {
    const db = openDb(':memory:');
    expect(() =>
      db.raw.prepare("INSERT INTO sessions (token_hash, user_id, generation, remember, created_at, last_seen_at, expires_at) VALUES ('t', 'nobody', 1, 0, 'a', 'a', 'b')").run(),
    ).toThrow();
    db.close();
  });
});

describe('事务', () => {
  it('提交后生效，抛错整体回滚', () => {
    const db = openDb(':memory:');
    const insert = db.raw.prepare("INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'h', 'now', 'now')");
    db.tx(() => insert.run('u1', 'a', 'A'));
    expect(() =>
      db.tx(() => {
        insert.run('u2', 'b', 'B');
        throw new Error('boom');
      }),
    ).toThrow('boom');
    const ids = (db.raw.prepare('SELECT id FROM users ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
    expect(ids).toEqual(['u1']);
    db.close();
  });

  it('嵌套事务：内层失败只回滚内层，外层可以继续并提交', () => {
    const db = openDb(':memory:');
    const insert = db.raw.prepare("INSERT INTO users (id, username_normalized, username_display, password_hash, created_at, updated_at) VALUES (?, ?, ?, 'h', 'now', 'now')");
    db.tx(() => {
      insert.run('u1', 'a', 'A');
      expect(() =>
        db.tx(() => {
          insert.run('u2', 'b', 'B');
          throw new Error('inner');
        }),
      ).toThrow('inner');
      insert.run('u3', 'c', 'C');
    });
    const ids = (db.raw.prepare('SELECT id FROM users ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
    expect(ids).toEqual(['u1', 'u3']);
    db.close();
  });
});
