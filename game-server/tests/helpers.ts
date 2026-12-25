/**
 * 测试公共部分：每个用例一个临时数据目录、一份独立的数据库和一个 Fastify 实例（用 app.inject 发请求，不占端口）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { onTestFinished } from 'vitest';
import { CSRF_HEADER, CSRF_VALUE, type ApiErrorBody, type ApiErrorCode } from '../../shared/protocol.ts';
import { buildApp } from '../src/app.ts';
import { commandShopPolicy } from '../../shared/clock/worldSchedule.ts';
import { observeClock, type WorldClockSnapshot } from '../../shared/gm/gmClock.ts';
import type { ChatServiceOptions } from '../src/phone/chat.ts';
import { loadConfig, type ServerConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import type { TtsServiceOptions } from '../src/phone/tts.ts';
import type { WeatherServiceOptions } from '../src/weather/weather.ts';

export interface TestApp {
  app: FastifyInstance;
  config: ServerConfig;
  dir: string;
  /** 重新打开同一个数据库文件（模拟服务器重启） */
  reopen(): Promise<TestApp>;
  cleanup(): Promise<void>;
}

/**
 * 测试应用。opts.nowMs：注入服务端时钟。凡是会用到营业时段校验的用例都要给一个固定的营业内时刻，
 * 否则结果取决于跑测试的钟点（超市 08:00–21:00、银行 09:00–19:00）。
 */
export async function createTestApp(
  overrides: Partial<ServerConfig> = {},
  opts?: { nowMs?: () => number; weather?: WeatherServiceOptions; chat?: ChatServiceOptions; tts?: TtsServiceOptions },
): Promise<TestApp> {
  const dir = mkdtempSync(join(tmpdir(), 'dreamtown-server-'));
  const base = loadConfig({ PORT: '0', DATA_DIR: dir, STATIC_DIR: '0', LOG_LEVEL: 'silent' });
  const config: ServerConfig = { ...base, ...overrides };
  const make = async (): Promise<TestApp> => {
    const app = await buildApp({
      config,
      db: openDb(config.dbFile),
      nowMs: opts?.nowMs,
      weatherOptions: opts?.weather,
      chatOptions: opts?.chat,
      ttsOptions: opts?.tts,
    });
    await app.ready();
    const self: TestApp = {
      app,
      config,
      dir,
      reopen: async () => {
        await app.close();
        return make();
      },
      cleanup: async () => {
        await app.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
    // 用例结束时自动收掉这个临时目录（没过、超时都算）：以前只靠用例自己调 cleanup()，哪条忘了或者中途断了，临时目录里就多一个
    // dreamtown-server-*（2026-12-18 在测试服2 的 %TEMP% 里见到前几轮留下的）。在 beforeAll 这种用例上下文之外建的不挂，由那个文件自己的收尾负责
    try {
      onTestFinished(() => self.cleanup().catch(() => {}));
    } catch {
      // 不在用例上下文里：没有可挂的钩子
    }
    return self;
  };
  return make();
}

/** app.inject 的响应（只用到这几项） */
export interface InjectResult {
  statusCode: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
  json<T = unknown>(): T;
}

/** 带安全标记的 JSON 请求 */
export function send(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: unknown,
  extra: { cookie?: string; headers?: Record<string, string> } = {},
): Promise<InjectResult> {
  const headers: Record<string, string> = { [CSRF_HEADER]: CSRF_VALUE, ...(extra.headers ?? {}) };
  if (extra.cookie) headers.cookie = extra.cookie;
  const options: { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; headers: Record<string, string>; payload?: string } = { method, url, headers };
  if (payload !== undefined) {
    options.payload = JSON.stringify(payload);
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
  }
  return app.inject(options) as unknown as Promise<InjectResult>;
}

export function errorOf(body: unknown): { code: ApiErrorCode; message: string; details?: Record<string, unknown> } {
  const parsed = (typeof body === 'string' ? JSON.parse(body) : body) as ApiErrorBody;
  return parsed.error;
}

/** Follow the normal client flow for a shop action. Explicit observedClock (including undefined) supports stale/missing-proof cases. */
export const sendWithObservedClock: typeof send = async (app, method, url, payload, extra) => {
  if (method === 'POST' && extra?.cookie && payload && typeof payload === 'object' && !('observedClock' in payload)) {
    const body = payload as { action?: string; command?: { kind?: string; scene?: string } };
    const visit = url.endsWith('/visit') && (body.action === 'enter' || body.action === 'start');
    const shopCmd = url.endsWith('/economy/commands') && body.command?.kind && commandShopPolicy(body.command.kind, body.command.scene);
    if (visit || shopCmd) {
      const result = await send(app, 'GET', '/api/v1/world-clock', undefined, { cookie: extra.cookie });
      if (result.statusCode === 200) payload = { ...payload, observedClock: observeClock(result.json<WorldClockSnapshot>()) };
    }
  }
  return send(app, method, url, payload, extra);
};

/** 从 set-cookie 响应头里取出 dt_session 的值 */
export function sessionCookieOf(setCookie: string | string[] | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const found = list.map((line) => /^dt_session=([^;]*)/.exec(line)).find((m) => m);
  if (!found) throw new Error('响应里没有会话 Cookie');
  return `dt_session=${found[1]}`;
}
