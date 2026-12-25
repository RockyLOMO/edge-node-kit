/**
 * 家庭中枢（xiaofan-home-hub）的接入配置：地址和账号。
 *
 * 统一从凭据文件读（默认 `.ci-keys\services.json`，可用 `HUB_CREDENTIALS_FILE` 改路径）。
 * 文件结构（第一层是服务名）：
 *
 * ```json
 * {
 *   "xiaofan-home-hub": {
 *     "defaults": { "baseUrl": "https://git.example.invalid:6410" },
 *     "projects": { "xiaowang": { "username": "…", "password": "…" } }
 *   }
 * }
 * ```
 *
 * - `defaults` 是服务级公共键值，`projects` 是「项目名 → 该项目用到的键值」；项目名默认 `xiaowang`，可用 `HUB_PROJECT` 改；
 * - 文件里的键名：`baseUrl`、`username`、`password`、`token`（也认 `HUB_` 前缀的写法）；
 *   显式设了的环境变量 `HUB_BASE_URL` / `HUB_USERNAME` / `HUB_PASSWORD` / `HUB_TOKEN` 优先于文件；
 * - 文件不存在或读不懂时当它没有：只剩环境变量和内置默认地址，不会因为少一个文件而起不来；
 * - 整个文件路径和内容都不写日志。
 */
import { readFileSync } from 'node:fs';

export interface HubConfig {
  /** 家庭中枢的基地址，如 https://git.example.invalid:6410 */
  baseUrl: string;
  /** 长期令牌（可选）；没有就用下面的账号密码登录 */
  token: string | null;
  username: string | null;
  password: string | null;
}

export const HUB_SERVICE_NAME = 'xiaofan-home-hub';
export const HUB_DEFAULT_BASE_URL = 'https://git.example.invalid:6410';
export const HUB_DEFAULT_PROJECT = 'xiaowang';
export const HUB_CREDENTIALS_DEFAULT_FILE = '.ci-keys\\services.json';

type KeyValues = Record<string, string>;

interface CredentialsFile {
  [service: string]: { defaults?: Record<string, unknown>; projects?: Record<string, Record<string, unknown>> } | undefined;
}

/** 只取非空字符串；其它类型（数字、对象）一律忽略，避免把奇怪的值带进请求 */
function stringValues(raw: Record<string, unknown> | undefined): KeyValues {
  const out: KeyValues = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  }
  return out;
}

function readCredentials(env: NodeJS.ProcessEnv): { defaults: KeyValues; project: KeyValues } {
  const path = (env.HUB_CREDENTIALS_FILE ?? HUB_CREDENTIALS_DEFAULT_FILE).trim();
  const project = (env.HUB_PROJECT ?? HUB_DEFAULT_PROJECT).trim();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as CredentialsFile;
    const service = parsed?.[HUB_SERVICE_NAME];
    return { defaults: stringValues(service?.defaults), project: stringValues(service?.projects?.[project]) };
  } catch {
    return { defaults: {}, project: {} };
  }
}

export function readHubConfig(env: NodeJS.ProcessEnv = process.env): HubConfig {
  const { defaults, project } = readCredentials(env);
  const fromEnv = (name: string): string | null => env[name]?.trim() || null;
  /** 文件里的键名（baseUrl / username / password / token），也认 HUB_ 前缀的写法 */
  const fromFile = (name: string, source: KeyValues): string | null => source[name] ?? source[`HUB_${name.toUpperCase()}`] ?? null;
  return {
    baseUrl: (fromEnv('HUB_BASE_URL') ?? fromFile('baseUrl', project) ?? fromFile('baseUrl', defaults) ?? HUB_DEFAULT_BASE_URL).replace(/\/+$/, ''),
    token: fromEnv('HUB_TOKEN') ?? fromFile('token', project),
    username: fromEnv('HUB_USERNAME') ?? fromFile('username', project),
    password: fromEnv('HUB_PASSWORD') ?? fromFile('password', project),
  };
}
