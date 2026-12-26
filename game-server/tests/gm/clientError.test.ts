import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { CSRF_HEADER, CSRF_VALUE } from '../../../shared/protocol.ts';
import { AppError } from '../../src/errors.ts';
import { createDailyLogStream } from '../../src/gm/log-stream.ts';
import { CLIENT_ERROR_LIMITS, computeClientErrorFingerprint, createClientErrorLimiter, parseClientErrorReport } from '../../src/gm/clientError.ts';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDb } from '../../src/db.ts';
import { createTestApp, send } from '../helpers.ts';

const api = '/api/v1';
const subApi = '/xiaowang/api/v1';
const release = 'b19c12d520f76f4152ef2a843d376623b6bf2e74';
const tidReport = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const tidSource = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const CLIENT_TEST_MAX_KEYS = 16;

function validReport(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    release,
    scene: 'other',
    surface: 'game',
    kind: 'boot',
    errorType: 'TypeError',
    frames: [{ file: 'index-AbCdEf_1.js', line: 42, column: 13 }],
    group: 'other',
    ...over,
  };
}

function apiReport(over: Record<string, unknown> = {}): Record<string, unknown> {
  return validReport({ kind: 'api', errorType: 'Error', frames: [], group: 'save', status: 503, sourceTraceId: tidSource, ...over });
}

async function loginPlayer(app: Parameters<typeof send>[0], username: string) {
  const r = await send(app, 'POST', api + '/auth/register', { username, password: 'correct horse battery' });
  expect(r.statusCode).toBe(201);
  const raw = r.headers['set-cookie'];
  const set = (Array.isArray(raw) ? raw : [raw]).find((v) => v?.includes('='));
  return set!.split(';', 1)[0];
}

describe('73 号 T-03 client-error 路由、严格清洗与限流', () => {
  it('双前缀注册、CSRF、额外键/敏感原文拒绝、帧字段正则与位置边界、api status 规则与 sourceTraceId 非法丢弃', async () => {
    let now = Date.UTC(2026, 11, 26, 4, 0, 0);
    const ctx = await createTestApp({ basePath: '/xiaowang' }, { nowMs: () => now });
    const { app } = ctx;
    const warn = [] as unknown[][];
    app.log.warn = ((obj: unknown, msg: string) => { warn.push([obj, msg]); }) as never;

    const post = (path: string, body: unknown, cookie?: string, headers?: Record<string, string>, remoteAddress?: string) =>
      app.inject({
        method: 'POST', url: path, payload: JSON.stringify(body),
        remoteAddress: remoteAddress ?? '127.0.0.1',
        headers: {
          'content-type': 'application/json',
          [CSRF_HEADER]: CSRF_VALUE,
          ...(cookie ? { cookie } : {}),
          ...headers,
        },
      });

    try {
      // 未登录 + 无 CSRF → 403（沿用原 CSRF 错误）
      const noCsrf = await app.inject({ method: 'POST', url: api + '/diagnostics/client-error', payload: validReport() });
      expect(noCsrf.statusCode).toBe(403);
      expect(warn).toHaveLength(0);

      // 匿名：boot + scene=other 放行并写日志；非 other 或非启动三类静默 204 且不写
      expect((await post(api + '/diagnostics/client-error', validReport())).statusCode).toBe(204);
      expect(warn).toHaveLength(1);
      expect((await post(api + '/diagnostics/client-error', validReport({ scene: 'kitchen' }))).statusCode).toBe(204);
      expect((await post(api + '/diagnostics/client-error', validReport({ kind: 'promise' }))).statusCode).toBe(204);
      expect(warn).toHaveLength(1);

      // 双前缀共享限流：匿名同 IP 第 3 条内可写，第 4 条 204 丢弃（前面已经写了 1 条，换 IP 干净测 3/4）
      const ipA = '203.0.113.10';
      for (let i = 0; i < 3; i++) {
        const r = await post(api + '/diagnostics/client-error', validReport({ group: i === 0 ? 'script' : 'stylesheet', kind: 'resource' }), undefined, undefined, ipA);
        expect(r.statusCode).toBe(204);
      }
      expect(warn).toHaveLength(4); // 前面 1 + 这 3 = 4
      // 第 4 条换前缀依然命中同 IP 计数
      expect((await post(subApi + '/diagnostics/client-error', validReport({ kind: 'script', group: 'script' }), undefined, undefined, ipA)).statusCode).toBe(204);
      expect(warn).toHaveLength(4);

      // 换分钟恢复
      now += 60_000;
      expect((await post(subApi + '/diagnostics/client-error', validReport({ kind: 'script', group: 'script' }), undefined, undefined, ipA)).statusCode).toBe(204);
      expect(warn).toHaveLength(5);

      // 登录后按用户每分钟 10 条，11th 静默 204 不写日志
      const cookie1 = await loginPlayer(app, 'ceuser1');
      const beforeUser = warn.length;
      for (let i = 0; i < 10; i++) {
        const r = await post(api + '/diagnostics/client-error', validReport({ scene: ['home', 'town', 'kitchen'][i % 3] }), cookie1);
        expect(r.statusCode).toBe(204);
      }
      expect(warn.length).toBe(beforeUser + 10);
      expect((await post(subApi + '/diagnostics/client-error', apiReport(), cookie1)).statusCode).toBe(204); // 第 11 条跨前缀也不写
      expect(warn.length).toBe(beforeUser + 10);
      now += 60_000; // 换分钟恢复

      // 全局每分钟 120：用 130 个不同 IP 的匿名启动记录（每 IP 只发 1 条不触发 IP 限制），第 121 条起被全局限流
      const beforeGlobal = warn.length;
      let loggedGlobal = 0;
      for (let i = 0; i < 125; i++) {
        const ip = `198.51.${Math.floor(i / 250) + 100}.${(i % 250) + 1}`;
        const body = validReport({ scene: 'other', kind: i % 2 === 0 ? 'boot' : 'script', group: i % 2 === 0 ? 'other' : 'script', errorType: i < 120 ? 'Error' : 'RangeError' });
        // 前 110 用 Error、之后用 RangeError 保证每个请求即使同指纹也不被（服务端本来也不按指纹去重）影响
        const r = await post(i % 2 === 0 ? api + '/diagnostics/client-error' : subApi + '/diagnostics/client-error', body, undefined, undefined, ip);
        expect(r.statusCode).toBe(204);
        loggedGlobal = warn.length - beforeGlobal;
        if (i === 119) expect(loggedGlobal).toBe(120);
      }
      expect(warn.length - beforeGlobal).toBe(120); // 121..125 全被全局限流丢弃且仍回 204

      now += 60_000; // 恢复后登录用户测试严格字段拒绝
      const badBodies: unknown[] = [
        null, [], 'x', 1, {}, { ...validReport(), extra: 1 },
        { ...validReport(), message: 'SENSITIVE_MESSAGE_MARKER' },
        { ...validReport(), stack: 'SENSITIVE_STACK_MARKER' },
        { ...validReport(), url: 'https://secret.example/path' },
        { ...validReport(), userId: 'u_secret' },
        { ...validReport(), release: 'ABCDEF' },
        { ...validReport(), scene: 'private/url' },
        { ...validReport(), surface: 'admin' },
        { ...validReport(), kind: 'console' },
        { ...validReport(), errorType: 'DOMException' },
        { ...validReport(), group: 'network' },
        { ...validReport(), frames: Array.from({ length: 6 }, () => ({ file: 'a.js', line: 1, column: 1 })) },
        { ...validReport(), frames: [{ file: '../secret.js', line: 1, column: 1 }] },
        { ...validReport(), frames: [{ file: 'vendor.min.js', line: 1, column: 1 }] },
        { ...validReport(), frames: [{ file: '/abs/a.js', line: 1, column: 1 }] },
        { ...validReport(), frames: [{ file: 'a.js', line: 0, column: 1 }] },
        { ...validReport(), frames: [{ file: 'a.js', line: 1.5, column: 1 }] },
        { ...validReport(), frames: [{ file: 'a.js', line: 10_000_001, column: 1 }] },
        { ...validReport(), frames: [{ file: 'a.js', line: 1, column: 1, extra: true }] },
        validReport({ status: 503 }), // 非 api 带 status 拒绝
        apiReport({ status: undefined }), // api 缺 status 拒绝
        apiReport({ status: 499 }), apiReport({ status: 600 }), apiReport({ status: 503.5 }), apiReport({ status: '503' }),
        apiReport({ kind: 'timeout', status: 503 }), // timeout 不能带响应状态
        validReport({ sourceTraceId: tidSource }), // 非 api 带 sourceTraceId 拒绝
      ];
      for (const body of badBodies) {
        const r = await post(api + '/diagnostics/client-error', body, cookie1);
        expect(r.statusCode, JSON.stringify(body) + ' => ' + r.body).toBe(400);
      }
      const r413 = await post(api + '/diagnostics/client-error', validReport({ pad: 'x'.repeat(9000), extraBig: 'y'.repeat(9000) }), cookie1);
      expect(r413.statusCode).toBe(413);

      // sourceTraceId 非法值丢弃字段（不 400），合法保留，且日志里 sourceTraceId 绝不等同上报请求 traceId
      const beforeDrop = warn.length;
      const badTid = await post(api + '/diagnostics/client-error', apiReport({ sourceTraceId: 'not-a-valid-trace-id' }), cookie1, { 'x-b3-traceid': tidReport });
      expect(badTid.statusCode).toBe(204);
      expect(warn.length).toBe(beforeDrop + 1);
      expect(warn.at(-1)![0]).not.toHaveProperty('sourceTraceId');

      expect((await post(subApi + '/diagnostics/client-error', apiReport(), cookie1, { 'x-b3-traceid': tidReport })).statusCode).toBe(204);
      const logged = warn.at(-1)![0] as Record<string, unknown>;
      expect(logged.event).toBe('client_error');
      expect(logged.sourceTraceId).toBe(tidSource);
      expect(logged.traceId).toBeUndefined(); // vi.spyOn 拦截在 logger 参数层，traceId 在 Pino 序列化阶段附加（下文真实落盘验证）
      expect(logged.status).toBe(503);
      expect(logged.fingerprint).toBe(computeClientErrorFingerprint(parseClientErrorReport(apiReport())));
      expect(String(logged.fingerprint)).toMatch(/^[0-9a-f]{16}$/);

      // 虚构敏感标记绝不进入任何日志参数
      expect(JSON.stringify(warn)).not.toContain('SENSITIVE_MESSAGE_MARKER');
      expect(JSON.stringify(warn)).not.toContain('SENSITIVE_STACK_MARKER');
    } finally {
      await ctx.cleanup();
    }
  });

  it('限流器键表上限满时拒绝新键且保留已有键、换分钟懒清理恢复，服务端 fingerprint 固定 SHA-256 前 16 hex', () => {
    expect(CLIENT_ERROR_LIMITS.maxKeys).toBe(4096);
    const maxKeys = CLIENT_TEST_MAX_KEYS;
    const limiter = createClientErrorLimiter({ maxKeys, globalPerMin: 10_000 });
    const now = 1_700_000_000_000;
    for (let i = 0; i < maxKeys - 1; i++) {
      expect(limiter.hit(null, `10.0.${Math.floor(i / 256)}.${i % 256}`, now)).toBe(true);
    }
    expect(limiter.hit(null, '11.0.0.1', now)).toBe(false); // 需要新键，表满拒绝
    expect(limiter.hit(null, '10.0.0.1', now)).toBe(true); // 已有键不受影响
    expect(limiter.hit(null, '11.0.0.1', now + 60_000)).toBe(true); // 下一分钟懒清理后恢复

    const r1 = parseClientErrorReport(apiReport());
    const fp = computeClientErrorFingerprint(r1);
    const expected = createHash('sha256').update(JSON.stringify([
      release, 'game', 'other', 'api', 'Error', null, null, null, 503, 'save',
    ])).digest('hex').slice(0, 16);
    expect(fp).toBe(expected);
  });
});

describe('服务端 JSONL 按日持久化落盘 + 5xx AppError 与 TraceId 关联（生产排障闭环）', () => {
  it('createDailyLogStream 按 UTC 日切文件、清理 31 天前日志且保留非日志文件，跨日正常写入', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xw-log-rotate-'));
    onTestFinished(async () => {
      const { rmSync } = await import('node:fs');
      rmSync(dir, { recursive: true, force: true });
    });
    const day1 = Date.UTC(2026, 11, 25, 23, 59, 0);
    const day2 = Date.UTC(2026, 11, 26, 0, 1, 0);
    let fakeNow = day1;
    const oldDate = new Date(day1 - 40 * 86_400_000).toISOString().slice(0, 10);
    writeFileSync(join(dir, `game-server-${oldDate}.jsonl`), '{"old":1}\n');
    writeFileSync(join(dir, 'keep-other.log'), 'keep');
    writeFileSync(join(dir, 'game-server-2026-12-25.jsonl'), '{"existing":true}\n');

    const s = createDailyLogStream(dir, () => fakeNow);
    s.write('{"line":"day1"}\n');
    fakeNow = day2;
    s.write('{"line":"day2"}\n');
    await new Promise<void>((resolve, reject) => s.end(() => resolve()).on('error', reject));

    expect(existsSync(join(dir, `game-server-${oldDate}.jsonl`))).toBe(false);
    expect(existsSync(join(dir, 'keep-other.log'))).toBe(true);
    const f1 = readFileSync(join(dir, 'game-server-2026-12-25.jsonl'), 'utf8').trim().split('\n');
    const f2 = readFileSync(join(dir, 'game-server-2026-12-26.jsonl'), 'utf8').trim().split('\n');
    expect(f1).toHaveLength(2);
    expect(JSON.parse(f1[0])).toEqual({ existing: true });
    expect(JSON.parse(f1[1])).toEqual({ line: 'day1' });
    expect(f2).toEqual(['{"line":"day2"}']);
  });

  it('真实 Pino 按日落盘文件可按响应头 x-b3-traceid 检索到 5xx AppError / 未捕获异常，client_error 的 traceId 与 sourceTraceId 正确区分', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xw-log-live-'));
    onTestFinished(async () => {
      const { rmSync } = await import('node:fs');
      rmSync(dir, { recursive: true, force: true });
    });
    const config = loadConfig({ PORT: '0', DATA_DIR: dir, STATIC_DIR: '0', LOG_LEVEL: 'info', BASE_PATH: '/xiaowang' });
    const logDir = config.logDir!;
    const logStream = createDailyLogStream(logDir);
    const app = await buildApp({ config, db: openDb(config.dbFile), logger: true, logStream });
    app.get('/__test_app_5xx', async () => { throw new AppError('TEMPORARY_UNAVAILABLE', 503, 'app 5xx upstream down'); });
    app.get('/__test_unhandled', async () => { throw new Error('plain internal explosion'); });
    await app.ready();

    const tid5xx = '3'.repeat(32);
    const tid500 = '4'.repeat(32);
    const tidReq = '5'.repeat(32);
    const tidSrc = '6'.repeat(32);

    const r5 = await app.inject({ method: 'GET', url: '/__test_app_5xx', headers: { 'x-b3-traceid': tid5xx } });
    expect(r5.statusCode).toBe(503);
    expect(r5.headers['x-b3-traceid']).toBe(tid5xx);
    const r500 = await app.inject({ method: 'GET', url: '/__test_unhandled', headers: { 'x-b3-traceid': tid500 } });
    expect(r500.statusCode).toBe(500);
    expect(r500.headers['x-b3-traceid']).toBe(tid500);

    const reg = await send(app, 'POST', api + '/auth/register', { username: 'logwriter', password: 'correct horse battery' });
    expect(reg.statusCode).toBe(201);
    const setCookie = reg.headers['set-cookie'];
    const cookie = (Array.isArray(setCookie) ? setCookie : [setCookie]).find((v) => v?.includes('='))!.split(';', 1)[0];

    const ceRes = await app.inject({
      method: 'POST', url: subApi + '/diagnostics/client-error', payload: apiReport({ sourceTraceId: tidSrc }),
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: CSRF_VALUE, cookie, 'x-b3-traceid': tidReq },
    });
    expect(ceRes.statusCode).toBe(204);
    expect(ceRes.headers['x-b3-traceid']).toBe(tidReq);

    const lfRes = await app.inject({
      method: 'POST', url: api + '/diagnostics/low-fps',
      payload: { scene: 'home', avgFps: 18, minFps: 9, durationMs: 3100, threshold: 40 },
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: CSRF_VALUE, cookie },
    });
    expect(lfRes.statusCode).toBe(204);

    await app.inject({ method: 'GET', url: '/assets/audio/voice/noise-test.mp3' });
    await app.close();
    await new Promise<void>((resolve) => logStream.end(() => resolve()));

    const today = new Date().toISOString().slice(0, 10);
    const file = join(logDir, `game-server-${today}.jsonl`);
    expect(existsSync(file)).toBe(true);
    const rawText = readFileSync(file, 'utf8');
    expect(rawText).not.toContain(cookie.split('=')[1]); // 敏感会话 token 绝不写进日志文件
    const lines = rawText.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    // /assets/ 下静态/音频请求不写 incoming request，但业务/API 请求保留 72 号 request.log traceId 行
    expect(lines.filter((l) => l.msg === 'incoming request' && String((l.req as Record<string, unknown>)?.url || '').includes('noise-test.mp3'))).toHaveLength(0);
    expect(lines.filter((l) => l.msg === 'incoming request' && typeof l.traceId === 'string').length).toBeGreaterThan(0);

    const l5 = lines.find((l) => l.traceId === tid5xx && l.msg === 'app error');
    expect(l5).toBeDefined();
    expect(l5!.code).toBe('TEMPORARY_UNAVAILABLE');
    expect((l5!.err as Record<string, unknown>).message).toBe('app 5xx upstream down');

    const l500 = lines.find((l) => l.traceId === tid500 && l.msg === 'unhandled error');
    expect(l500).toBeDefined();
    expect((l500!.err as Record<string, unknown>).message).toBe('plain internal explosion');

    const ce = lines.find((l) => l.event === 'client_error');
    expect(ce).toBeDefined();
    expect(ce!.traceId).toBe(tidReq);
    expect(ce!.sourceTraceId).toBe(tidSrc);
    expect(ce!.traceId).not.toBe(ce!.sourceTraceId);
    expect(String(ce!.fingerprint)).toMatch(/^[0-9a-f]{16}$/);

    const lf = lines.find((l) => l.event === 'low_fps');
    expect(lf).toBeDefined();
    expect(lf!.severity).toBe('severe');
    expect(lf!.release).toBe('unknown');
    expect(typeof lf!.traceId).toBe('string');
  });
});

describe("clientError shared runtime module packaging contract", () => {
  it("shares limiter from shared/ (never tools/) so built dist layout resolves inside game-server/dist", () => {
    const src = readFileSync(fileURLToPath(new URL("../../src/gm/clientError.ts", import.meta.url)), "utf8");
    expect(src).not.toContain("tools/diagnostics");
    expect(src).toContain("../../../shared/gm/client-error-core.mjs");
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.build).toBe("node scripts/build.mjs");
    const buildScript = readFileSync(fileURLToPath(new URL("../../scripts/build.mjs", import.meta.url)), "utf8");
    expect(buildScript).toContain("client-error-core.mjs");
    expect(existsSync(fileURLToPath(new URL("../../../shared/gm/client-error-core.mjs", import.meta.url)))).toBe(true);
  });
});
