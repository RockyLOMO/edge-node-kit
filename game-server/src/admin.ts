/**
 * 管理员在本机执行的维护操作：重置密码、在线备份、从备份恢复。
 * 只能在本机直接打开数据库使用（不需要也不接受网络请求）；真正的入口是 src/cli.ts。
 */
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { hashPassword, normalizeUsername, passwordProblem } from './auth/auth.ts';
import type { Db } from './db.ts';

/** 重置密码并吊销这个账号的全部会话和接管确认。账号不存在时抛错。 */
export async function resetPassword(db: Db, username: string, newPassword: string): Promise<{ username: string; revoked: number }> {
  const normalized = normalizeUsername(username);
  if (!normalized) throw new Error('用户名格式不对');
  const problem = passwordProblem(newPassword);
  if (problem) throw new Error(problem);
  const hash = await hashPassword(newPassword);
  return db.tx(() => {
    const user = db.raw.prepare('SELECT id, username_display FROM users WHERE username_normalized = ?').get(normalized) as { id: string; username_display: string } | undefined;
    if (!user) throw new Error(`没有这个账号：${username}`);
    const now = new Date().toISOString();
    db.raw.prepare('UPDATE users SET password_hash = ?, session_version = session_version + 1, updated_at = ? WHERE id = ?').run(hash, now, user.id);
    const revoked = Number(db.raw.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, user.id).changes);
    db.raw.prepare('DELETE FROM character_sessions WHERE user_id = ?').run(user.id);
    db.raw.prepare('DELETE FROM character_kicks WHERE user_id = ?').run(user.id);
    db.raw.prepare('DELETE FROM takeovers WHERE user_id = ?').run(user.id);
    return { username: user.username_display, revoked };
  });
}

/** SQLite 在线备份：边运行边备份，得到一份一致的快照 */
export async function backupDb(db: Db, destination: string): Promise<string> {
  const target = resolve(destination);
  mkdirSync(dirname(target), { recursive: true });
  await backup(db.raw, target);
  return target;
}

/** 备份文件是否是完整的、这个版本能用的 SQLite 数据库 */
export function verifyBackup(file: string, maxVersion: number): { version: number } {
  const raw = new DatabaseSync(resolve(file), { readOnly: true });
  try {
    const check = raw.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    if (check.integrity_check !== 'ok') throw new Error(`备份文件损坏：${check.integrity_check}`);
    const version = Number((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (version > maxVersion) throw new Error(`备份来自更新的服务端（迁移版本 ${version}，当前最多 ${maxVersion}）`);
    return { version };
  } finally {
    raw.close();
  }
}

/**
 * 用备份替换正在使用的数据库文件。先停掉服务端再执行。
 * 步骤：校验备份 → 复制成临时文件 → 旧库改名留底 → 临时文件改名生效 → 删掉旧库的 WAL / SHM。
 */
export function restoreDb(file: string, target: string, options: { overwrite: boolean; maxVersion: number }): { target: string; kept: string | null } {
  const source = resolve(file);
  const dbFile = resolve(target);
  if (!existsSync(source)) throw new Error(`找不到备份文件：${source}`);
  if (existsSync(dbFile) && !options.overwrite) throw new Error('数据库文件已经存在：先停掉服务端，再加 --overwrite');
  verifyBackup(source, options.maxVersion);
  const temp = `${dbFile}.restore-tmp`;
  const kept = `${dbFile}.replaced`;
  mkdirSync(dirname(dbFile), { recursive: true });
  rmSync(temp, { force: true });
  copyFileSync(source, temp);
  let keptPath: string | null = null;
  if (existsSync(dbFile)) {
    rmSync(kept, { force: true });
    renameSync(dbFile, kept);
    keptPath = kept;
  }
  renameSync(temp, dbFile);
  // 旧数据库留下的 WAL / SHM 不能带到新文件上
  rmSync(`${dbFile}-wal`, { force: true });
  rmSync(`${dbFile}-shm`, { force: true });
  return { target: dbFile, kept: keptPath };
}
