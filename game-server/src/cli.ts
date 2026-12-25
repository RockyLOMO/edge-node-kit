/**
 * 管理员命令行（只能在本机用，直接打开数据库）。
 *   node src/cli.ts reset-password <用户名> <新密码>     重置密码并吊销全部会话
 *   node src/cli.ts backup [输出文件]                    SQLite 在线备份（不停服务）
 *   node src/cli.ts restore <备份文件> [--overwrite]     用备份替换数据库（先停服务）
 */
import { join } from 'node:path';
import { backupDb, resetPassword, restoreDb } from './admin.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { GmClock } from './gm/gmClock.ts';
import { parseResetOptions } from './gm/gmRoutes.ts';

const [command, ...args] = process.argv.slice(2);

async function main(): Promise<number> {
  if (command === 'gm-reset' || command === 'settings-reset') {
    try {
      const settings = command === 'settings-reset';
      const input = parseResetOptions(args, settings);
      const config = loadConfig();
      const db = openDb(config.dbFile);
      try {
        const gm = new GmClock(db, config);
        const result = settings ? gm.resetSettings(input.revision, input.reason) : gm.resetClocks(input.reason);
        console.log(settings ? `已恢复默认营业规则，版本 ${result}。` : `已解除 ${result} 个时钟覆盖。`);
        return 0;
      } finally {
        db.close();
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : '管理重置失败');
      return 2;
    }
  }

  if (command === 'reset-password') {
    const [username, password] = args;
    if (!username || !password) {
      console.error('用法：node src/cli.ts reset-password <用户名> <新密码>');
      return 2;
    }
    const db = openDb(loadConfig().dbFile);
    try {
      const result = await resetPassword(db, username, password);
      console.log(`已重置「${result.username}」的密码，并吊销了 ${result.revoked} 个会话。`);
      return 0;
    } finally {
      db.close();
    }
  }

  if (command === 'backup') {
    const config = loadConfig();
    const db = openDb(config.dbFile);
    try {
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
      const target = await backupDb(db, args[0] ?? join(config.dataDir, 'backups', `dreamtown-${stamp}.sqlite`));
      console.log(`备份完成：${target}`);
      return 0;
    } finally {
      db.close();
    }
  }

  if (command === 'restore') {
    const file = args.find((a) => !a.startsWith('--'));
    if (!file) {
      console.error('用法：node src/cli.ts restore <备份文件> [--overwrite]（先停掉服务端）');
      return 2;
    }
    const config = loadConfig();
    const result = restoreDb(file, config.dbFile, { overwrite: args.includes('--overwrite'), maxVersion: openDb(':memory:').version });
    console.log(`已恢复：${result.target}${result.kept ? `（原来的数据库留在 ${result.kept}）` : ''}`);
    return 0;
  }

  console.error('用法：node src/cli.ts reset-password <用户名> <新密码> | backup [输出文件] | restore <备份文件> [--overwrite]');
  console.error('管理恢复：gm-reset --all --reason <原因> | settings-reset --expected-revision <版本> --reason <原因>');
  return 2;
}

process.exitCode = await main();
