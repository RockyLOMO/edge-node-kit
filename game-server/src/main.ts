/**
 * 正式入口：读配置 → 打开数据库 → 起服务 → 收到退出信号时安全关闭。
 * 用法：node src/main.ts（或构建后的 dist/game-server/src/main.js）
 */
import { existsSync } from 'node:fs';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';

const config = loadConfig();
const db = openDb(config.dbFile);
const app = await buildApp({ config, db, logger: true });

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
  } finally {
    process.exit(0);
  }
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

export let listeningAddress: string;
try {
  listeningAddress = await app.listen({ host: config.host, port: config.port });
  app.log.info(
    {
      db: config.dbFile,
      api: ['/api/v1', ...(config.basePath ? [`${config.basePath}/api/v1`] : [])],
      static: config.staticDir && existsSync(config.staticDir) ? config.staticDir : null,
    },
    'dream town server ready',
  );
} catch (error) {
  app.log.error({ err: error }, 'failed to start');
  await app.close();
  process.exit(1);
}
