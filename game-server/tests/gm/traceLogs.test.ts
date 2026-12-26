/**
 * 只读 TraceId 日志查询接口（GET /api/v1/gm/logs/trace/:traceId）测试：
 * - 鉴权与权限：未登录 401，普通玩家 / viewer / operator 403，仅 admin 200；
 * - 参数校验：非法 traceId / 超范围 days / limit / 多余查询键一律 400；
 * - 内容检索：按 UTC 日文件倒序扫描、同时匹配 traceId 与 sourceTraceId、跳过坏行并计数、
 *   敏感字段递归脱敏、超限置 truncated=true、空命中返回 200。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestApp, errorOf, send, sessionCookieOf, type TestApp } from '../helpers.ts';

const PASSWORD = 'correct horse battery';
const WIDE = { registerPerHour: 1000, loginPerQuarterHour: 1000, loginFailuresPerQuarterHour: 1000, takeoverPerQuarterHour: 1000 };
const TID = 'be9f1c7423bf48a3eca01f6b53054143';
const OTHER = '11111111111111111111111111111111';

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

async function register(app: TestApp['app'], username: string) {
  const res = await send(app, 'POST', '/api/v1/auth/register', { username, password: PASSWORD });
  expect(res.statusCode).toBe(201);
  const body = res.json<{ session: { user: { id: string } } }>();
  return { userId: body.session.user.id, cookie: sessionCookieOf(res.headers['set-cookie']) };
}

describe('GET /api/v1/gm/logs/trace/:traceId', () => {
  it('严格鉴权：未登录 401，非 admin（普通 / viewer / operator）403；admin 仅能用合法参数检索', async () => {
    const gmRoles = new Map<string, 'viewer' | 'operator' | 'admin'>();
    ctx = await createTestApp({ ...WIDE, gmRoles });
    const plain = await register(ctx.app, 'plain_user');
    const viewer = await register(ctx.app, 'gm_viewer');
    const op = await register(ctx.app, 'gm_operator');
    const admin = await register(ctx.app, 'gm_admin');
    gmRoles.set(viewer.userId, 'viewer');
    gmRoles.set(op.userId, 'operator');
    gmRoles.set(admin.userId, 'admin');

    expect((await send(ctx.app, 'GET', `/api/v1/gm/logs/trace/${TID}`)).statusCode).toBe(401);
    for (const u of [plain, viewer, op]) {
      const denied = await send(ctx.app, 'GET', `/api/v1/gm/logs/trace/${TID}`, undefined, { cookie: u.cookie });
      expect(denied.statusCode).toBe(403);
      expect(errorOf(denied.body).code).toBe('GM_FORBIDDEN');
    }

    for (const bad of ['not-hex', '00000000000000000000000000000000', 'abc123']) {
      expect((await send(ctx.app, 'GET', `/api/v1/gm/logs/trace/${bad}`, undefined, { cookie: admin.cookie })).statusCode).toBe(400);
    }
    expect((await send(ctx.app, 'GET', `/api/v1/gm/logs/trace/${TID}?days=0`, undefined, { cookie: admin.cookie })).statusCode).toBe(400);
    expect((await send(ctx.app, 'GET', `/api/v1/gm/logs/trace/${TID}?days=32`, undefined, { cookie: admin.cookie })).statusCode).toBe(400);
    expect((await send(ctx.app, 'GET', `/api/v1/gm/logs/trace/${TID}?limit=201`, undefined, { cookie: admin.cookie })).statusCode).toBe(400);
    expect((await send(ctx.app, 'GET', `/api/v1/gm/logs/trace/${TID}?extra=1`, undefined, { cookie: admin.cookie })).statusCode).toBe(400);

    const logDir = ctx.config.logDir ?? join(ctx.config.dataDir, 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, 'game-server-2026-12-25.jsonl'),
      [
        JSON.stringify({ level: 50, traceId: TID, msg: 'older error', cookie: 'secret-cookie', nested: { token: 'secret-token' } }),
        JSON.stringify({ level: 30, traceId: OTHER, msg: 'noise' }),
        `{"traceId":"${TID}",broken`,
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(logDir, 'game-server-2026-12-26.jsonl'),
      [
        JSON.stringify({ level: 40, traceId: OTHER, sourceTraceId: TID.toUpperCase(), event: 'client_error', msg: 'browser report' }),
        JSON.stringify({ level: 30, traceId: TID, msg: 'incoming request' }),
      ].join('\n') + '\n',
    );
    // 非标准命名文件必须忽略
    writeFileSync(join(logDir, 'other.log'), JSON.stringify({ traceId: TID, msg: 'should ignore' }) + '\n');

    const res = await send(ctx.app, 'GET', `/api/v1/gm/logs/trace/${TID.toUpperCase()}?days=2&limit=10`, undefined, { cookie: admin.cookie });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      traceId: string;
      days: number;
      scannedFiles: string[];
      totalMatches: number;
      truncated: boolean;
      invalidLines: number;
      entries: Array<Record<string, unknown>>;
    }>();
    expect(body.traceId).toBe(TID);
    expect(body.scannedFiles).toEqual(['game-server-2026-12-26.jsonl', 'game-server-2026-12-25.jsonl']);
    expect(body.totalMatches).toBe(3);
    expect(body.truncated).toBe(false);
    expect(body.invalidLines).toBe(1);
    const older = body.entries.find((e) => e.msg === 'older error')!;
    expect(older.cookie).toBe('[REDACTED]');
    expect((older.nested as Record<string, unknown>).token).toBe('[REDACTED]');
    expect(body.entries.some((e) => e.event === 'client_error' && e.sourceTraceId === TID.toUpperCase())).toBe(true);

    // limit 截断
    const limited = await send(ctx.app, 'GET', `/api/v1/gm/logs/trace/${TID}?days=2&limit=1`, undefined, { cookie: admin.cookie });
    expect(limited.statusCode).toBe(200);
    expect(limited.json<{ totalMatches: number; truncated: boolean }>()).toMatchObject({ totalMatches: 1, truncated: true });

    // days=1 只扫最新一天；空结果返回 200
    const empty = await send(ctx.app, 'GET', `/api/v1/gm/logs/trace/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa?days=1`, undefined, { cookie: admin.cookie });
    expect(empty.statusCode).toBe(200);
    expect(empty.json<{ totalMatches: number; entries: unknown[]; scannedFiles: string[] }>()).toMatchObject({
      totalMatches: 0,
      entries: [],
      scannedFiles: ['game-server-2026-12-26.jsonl'],
    });
  });
});
