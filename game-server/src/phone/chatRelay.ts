/**
 * 短信里居民聊天的上游配置：relay-hub 的大模型对话接口（/api/llm/**）。
 *
 * 2026-12-29 起聊天能力从家庭中枢（xiaofan-home-hub）迁到 relay-hub：
 * - 会话历史、上下文压缩、关键词召回与模型选择都在 relay-hub；游戏服务端带一个长期 Bearer 凭证直连，不再走 hub 登录；
 * - 天气仍然走家庭中枢（配置在同目录 `hub.ts` 的 `readHubConfig` / `HUB_*`），两者互不影响。
 *
 * 取值优先级：显式环境变量 > `services.json` 的项目项 > 服务级 `defaults` > 内置默认值。
 * 凭据文件结构（第一层是服务名 `"relay-hub"`）：
 *
 * ```json
 * {
 *   "relay-hub": {
 *     "defaults": { "baseUrl": "https://git.example.invalid:6015" },
 *     "projects": { "xiaowang": { "token": "…" } }
 *   }
 * }
 * ```
 *
 * - 凭据文件路径：`CHAT_RELAY_CREDENTIALS_FILE` 或 `HUB_CREDENTIALS_FILE`，默认 `.ci-keys\services.json`；
 * - 项目名：`CHAT_RELAY_PROJECT`（默认 `xiaowang`）；
 * - 地址：`CHAT_RELAY_BASE_URL` → `RELAY_HUB_BASE_URL` → 文件 `baseUrl` → 默认 `https://git.example.invalid:6015`；
 * - 凭证：`CHAT_RELAY_TOKEN` → `RELAY_HUB_TOKEN` → `LLM_RELAY_API_KEY` → 文件 `token` / `apiKey`（也认 `RELAY_HUB_TOKEN` 写法）；
 *   `token` 只需在 relay-hub key 池文件 `keys.json` 的 `keys` 或 `allow` 里即可通过 relay-hub 鉴权；
 * - 文件不存在或没配 token 时当作「未配置」，聊天接口如实返回 503，不会拖垮服务启动；文件路径和内容绝不写日志。
 */
import { readFileSync } from 'node:fs';

export interface ChatRelayConfig {
  /** relay-hub 基地址，如 https://git.example.invalid:6015（公网入口 6015 经 frp 转到 relay-hub） */
  baseUrl: string;
  /** relay-hub 认可（keys ∪ allow）的长期 Bearer 凭证 */
  token: string | null;
}

export const RELAY_CHAT_SERVICE_NAME = 'relay-hub';
export const RELAY_CHAT_DEFAULT_BASE_URL = 'https://git.example.invalid:6015';
export const RELAY_CHAT_DEFAULT_PROJECT = 'xiaowang';
export const RELAY_CHAT_CREDENTIALS_DEFAULT_FILE = '.ci-keys\\services.json';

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
  const path = (env.CHAT_RELAY_CREDENTIALS_FILE ?? env.HUB_CREDENTIALS_FILE ?? RELAY_CHAT_CREDENTIALS_DEFAULT_FILE).trim();
  const project = (env.CHAT_RELAY_PROJECT ?? RELAY_CHAT_DEFAULT_PROJECT).trim();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as CredentialsFile;
    const service = parsed?.[RELAY_CHAT_SERVICE_NAME];
    return { defaults: stringValues(service?.defaults), project: stringValues(service?.projects?.[project]) };
  } catch {
    return { defaults: {}, project: {} };
  }
}

export function readChatRelayConfig(env: NodeJS.ProcessEnv = process.env): ChatRelayConfig {
  const { defaults, project } = readCredentials(env);
  const fromEnv = (name: string): string | null => env[name]?.trim() || null;
  /** 文件里的键名：baseUrl / token / apiKey，也认 RELAY_HUB_ 前缀的写法 */
  const fromFile = (names: string[], source: KeyValues): string | null => {
    for (const name of names) {
      const upper = name.toUpperCase();
      const hit = source[name] ?? source[`RELAY_HUB_${upper}`];
      if (hit) return hit;
    }
    return null;
  };
  const baseUrl = fromEnv('CHAT_RELAY_BASE_URL')
    ?? fromEnv('RELAY_HUB_BASE_URL')
    ?? fromFile(['baseUrl'], project)
    ?? fromFile(['baseUrl'], defaults)
    ?? RELAY_CHAT_DEFAULT_BASE_URL;
  const token = fromEnv('CHAT_RELAY_TOKEN')
    ?? fromEnv('RELAY_HUB_TOKEN')
    ?? fromEnv('LLM_RELAY_API_KEY')
    ?? fromFile(['token', 'apiKey'], project)
    ?? fromFile(['token', 'apiKey'], defaults);
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token };
}
