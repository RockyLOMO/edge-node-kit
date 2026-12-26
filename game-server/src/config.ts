/**
 * 服务端配置：全部来自环境变量，带默认值和校验。不读取任何密钥文件。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SESSION_COOKIE } from '../../shared/protocol.ts';
import type { GmRole } from '../../shared/gm/adminProtocol.ts';

/** game-server/ 目录（package.json 所在处）：默认路径相对它解析，和从哪个目录启动、跑的是源码还是构建产物无关 */
export const SERVER_ROOT = (() => {
  let dir = fileURLToPath(new URL('.', import.meta.url));
  for (let i = 0; i < 6; i++) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        if ((JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name === 'dream-town-server') return dir;
      } catch {
        /* 继续往上找 */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fileURLToPath(new URL('..', import.meta.url));
})();

export interface ServerConfig {
  host: string;
  port: number;
  /** SQLite 文件的目录（备份也放在这里） */
  dataDir: string;
  dbFile: string;
  /** 游戏构建产物目录；null = 不提供静态文件（只跑接口） */
  staticDir: string | null;
  /** 额外的子路径部署（默认 /xiaowang）：接口和静态文件在这里再挂一份；空字符串 = 只有根路径 */
  basePath: string;
  /** Cookie 的 Secure 标记：auto = 请求是 HTTPS 时才加 */
  cookieSecure: 'auto' | boolean;
  sessionTtlMs: number;
  rememberTtlMs: number;
  /** Fastify 的 trustProxy（反代后面时填 loopback 或网段）；false = 不信任任何代理头 */
  trustProxy: string | false;
  maxCharacters: number;
  /** 每个角色保留多少份历史备份 */
  backupKeep: number;
  /** 限流：每个 IP 每 15 分钟允许多少次登录尝试（成功和失败都算） */
  loginPerQuarterHour: number;
  /** 限流：同一个用户名每 15 分钟允许多少次登录尝试（成功会清零） */
  loginFailuresPerQuarterHour: number;
  /** 限流：每个 IP 每小时能注册多少个账号 */
  registerPerHour: number;
  /** 限流：每个 IP 每 15 分钟能尝试多少次接管 */
  takeoverPerQuarterHour: number;
  logLevel: string;
  /** JSONL 日志目录（可选覆盖 LOG_DIR；默认 dataDir/logs，main.ts 按 UTC 日期写 game-server-YYYY-MM-DD.jsonl） */
  logDir?: string;
  isProduction: boolean;
  gmRoles: ReadonlyMap<string, GmRole>;
  sessionCookieName: string;
}

function intOf(raw: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`配置 ${name} 应是 ${min}–${max} 的整数，收到 ${JSON.stringify(raw)}`);
  return n;
}

const fromServerRoot = (p: string): string => (isAbsolute(p) ? p : resolve(SERVER_ROOT, p));
const fromCwd = (p: string): string => resolve(p);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const gmRoles = new Map<string, GmRole>();
  for (const [role, raw] of [['viewer', env.GM_VIEWER_IDS], ['operator', env.GM_OPERATOR_IDS], ['admin', env.GM_ADMIN_IDS]] as const) {
    for (const part of (raw ?? '').split(',')) {
      const id = part.trim();
      if (id) gmRoles.set(id, role);
    }
  }
  const sessionCookieName = env.SESSION_COOKIE_NAME?.trim() || SESSION_COOKIE;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(sessionCookieName)) throw new Error('SESSION_COOKIE_NAME 格式无效');
  const dataDir = env.DATA_DIR ? fromCwd(env.DATA_DIR) : fromServerRoot('data');
  const staticDir = env.STATIC_DIR === '0' ? null : env.STATIC_DIR ? fromCwd(env.STATIC_DIR) : fromServerRoot('../game-client/dist');
  let basePath = (env.BASE_PATH ?? '/xiaowang').trim();
  if (basePath === '/' || basePath === '') basePath = '';
  else if (!/^\/[A-Za-z0-9_-]+$/.test(basePath)) throw new Error(`配置 BASE_PATH 只能是空或一段路径（如 /xiaowang），收到 ${JSON.stringify(env.BASE_PATH)}`);
  const secure = (env.COOKIE_SECURE ?? 'auto').toLowerCase();
  if (secure !== 'auto' && secure !== 'true' && secure !== 'false' && secure !== '1' && secure !== '0') {
    throw new Error('配置 COOKIE_SECURE 只能是 auto / true / false');
  }
  return {
    host: env.HOST || '127.0.0.1',
    port: intOf(env.PORT, 4180, 0, 65535, 'PORT'),
    dataDir,
    dbFile: env.DB_FILE ? fromCwd(env.DB_FILE) : resolve(dataDir, 'dreamtown.sqlite'),
    staticDir,
    basePath,
    cookieSecure: secure === 'auto' ? 'auto' : secure === 'true' || secure === '1',
    sessionTtlMs: intOf(env.SESSION_TTL_HOURS, 24, 1, 24 * 30, 'SESSION_TTL_HOURS') * 3600_000,
    rememberTtlMs: intOf(env.REMEMBER_TTL_DAYS, 30, 1, 365, 'REMEMBER_TTL_DAYS') * 86400_000,
    trustProxy: env.TRUST_PROXY ? env.TRUST_PROXY : false,
    maxCharacters: intOf(env.MAX_CHARACTERS, 4, 1, 20, 'MAX_CHARACTERS'),
    backupKeep: intOf(env.BACKUP_KEEP, 5, 1, 50, 'BACKUP_KEEP'),
    loginPerQuarterHour: intOf(env.LOGIN_PER_QUARTER_HOUR, 20, 1, 10_000, 'LOGIN_PER_QUARTER_HOUR'),
    loginFailuresPerQuarterHour: intOf(env.LOGIN_FAILURES_PER_QUARTER_HOUR, 5, 1, 10_000, 'LOGIN_FAILURES_PER_QUARTER_HOUR'),
    registerPerHour: intOf(env.REGISTER_PER_HOUR, 5, 1, 10_000, 'REGISTER_PER_HOUR'),
    takeoverPerQuarterHour: intOf(env.TAKEOVER_PER_QUARTER_HOUR, 10, 1, 10_000, 'TAKEOVER_PER_QUARTER_HOUR'),
    logLevel: env.LOG_LEVEL || 'info',
    logDir: env.LOG_DIR ? fromCwd(env.LOG_DIR) : resolve(dataDir, 'logs'),
    isProduction: env.NODE_ENV === 'production',
    gmRoles,
    sessionCookieName,
  };
}
