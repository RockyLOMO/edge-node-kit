import { mkdtempSync, rmSync } from 'node:fs';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDb } from '../../src/db.ts';
import { currentTraceId, newTraceId, normalizeTraceId, runWithTrace } from '../../src/trace-context.ts';
import { createTestApp, send, type TestApp } from '../helpers.ts';

const TRACE_RE = /^[0-9a-f]{32}$/;

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

describe('72 trace-context 基础契约', () => {
  it('normalizeTraceId 接受 16/32 hex 统一小写，拒绝全零/空/数组/逗号/64 位与非法字符', () => {
    expect(normalizeTraceId('7DE29E6FB9404E1D9765B7B9FCB48860')).toBe('7de29e6fb9404e1d9765b7b9fcb48860');
    expect(normalizeTraceId(' 7de29e6fb9404e1d ')).toBe('7de29e6fb9404e1d');
    const bad: unknown[] = [
      '', '   ', '0'.repeat(16), '0'.repeat(32), 'g'.repeat(32), 'a'.repeat(31), 'a'.repeat(33),
      'a'.repeat(64), `${'a'.repeat(16)},${'b'.repeat(16)}`, ['a'.repeat(32)], 123456, null, undefined, {}, 'trace-1',
    ];
    for (const value of bad) expect(normalizeTraceId(value)).toBeUndefined();
  });

  it('runWithTrace 32 路并发（Promise/await/setTimeout/throw）隔离，退出后无残留 ID，不凭空生成', async () => {
    expect(currentTraceId()).toBeUndefined();
    const ids = Array.from({ length: 32 }, () => newTraceId());
    const observed = await Promise.all(ids.map(async (id, index) => {
      return runWithTrace(id, async () => {
        await Promise.resolve();
        expect(currentTraceId()).toBe(id);
        await new Promise((resolve) => setTimeout(resolve, 1 + (index % 5)));
        expect(currentTraceId()).toBe(id);
        if (index % 4 === 0) {
          try {
            await new Promise((_resolve, reject) => setTimeout(() => reject(new Error('probe')), 1));
          } catch {
            expect(currentTraceId()).toBe(id);
          }
        }
        // 嵌套作用域退出后恢复外层 ID
        runWithTrace(newTraceId(), () => expect(currentTraceId()).not.toBe(id));
        expect(currentTraceId()).toBe(id);
        return currentTraceId();
      });
    }));
    expect(observed).toEqual(ids);
    expect(currentTraceId()).toBeUndefined();
  });
});

describe('72 game-server HTTP traceId 接入', () => {
  it('无头/合法头/非法头与业务失败：响应头契约、原状态码与 body 不变，logger:false 静默', async () => {
    ctx = await createTestApp();
    const r1 = await send(ctx.app, 'GET', '/healthz');
    expect(r1.statusCode).toBe(200);
    const id1 = r1.headers['x-b3-traceid'] as string;
    expect(id1).toMatch(TRACE_RE);

    const upper = '7DE29E6FB9404E1D9765B7B9FCB48860';
    const r2 = await send(ctx.app, 'GET', '/healthz', undefined, { headers: { 'x-b3-traceid': upper } });
    expect(r2.headers['x-b3-traceid']).toBe(upper.toLowerCase());

    const short16 = '0123456789ABCDEF';
    const r3 = await send(ctx.app, 'GET', '/healthz', undefined, { headers: { 'x-b3-traceid': short16 } });
    expect(r3.headers['x-b3-traceid']).toBe(short16.toLowerCase());

    for (const bad of ['0'.repeat(32), 'not-a-trace', 'a,b', 'a'.repeat(64)]) {
      const r = await send(ctx.app, 'GET', '/healthz', undefined, { headers: { 'x-b3-traceid': bad } });
      const tid = r.headers['x-b3-traceid'] as string;
      expect(r.statusCode).toBe(200);
      expect(tid).toMatch(TRACE_RE);
      expect(tid).not.toBe(bad);
    }

    // 业务失败（404 与 415）仍带 traceId 响应头，安全头与错误 body 契约不变
    const notFound = await send(ctx.app, 'GET', '/api/v1/definitely-missing', undefined, {
      headers: { 'x-b3-traceid': '7de29e6fb9404e1d9765b7b9fcb48860' },
    });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.headers['x-b3-traceid']).toBe('7de29e6fb9404e1d9765b7b9fcb48860');
    expect(notFound.headers['x-content-type-options']).toBeDefined();

    const compressed = await ctx.app.inject({
      method: 'POST', url: '/api/v1/auth/login',
      headers: { 'content-encoding': 'gzip', 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(compressed.statusCode).toBe(415);
    expect(compressed.headers['x-b3-traceid']).toMatch(TRACE_RE);
  });

  it('logger:true 时 request.log 自动带唯一 traceId，无重复键、不泄漏 Cookie/Authorization', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dreamtown-trace-log-'));
    const config = loadConfig({ PORT: '0', DATA_DIR: dir, STATIC_DIR: '0', LOG_LEVEL: 'info' });
    const db = openDb(join(dir, 'trace.sqlite'));
    const app = await buildApp({ config, db, logger: true });
    await app.ready();

    const origWs = fs.writeSync.bind(fs);
    const origW = fs.write.bind(fs);
    const origOut = process.stdout.write.bind(process.stdout);
    const chunks: string[] = [];
    const keepFd1 = (data: unknown): number => {
      const text = typeof data === 'string' ? data : (data as Buffer).toString('utf8');
      chunks.push(text);
      return Buffer.byteLength(text);
    };
    fs.writeSync = ((fd: number, ...rest: unknown[]) => {
      if (fd === 1) return keepFd1(rest[0]);
      return (origWs as (...a: unknown[]) => number)(fd, ...rest);
    }) as typeof fs.writeSync;
    fs.write = ((fd: number, ...rest: unknown[]) => {
      if (fd === 1) {
        const n = keepFd1(rest[0]);
        const cb = [...rest].reverse().find((item) => typeof item === 'function') as ((err: null, written: number) => void) | undefined;
        if (cb) queueMicrotask(() => cb(null, n));
        return undefined as unknown as void;
      }
      return (origW as (...a: unknown[]) => void)(fd, ...rest);
    }) as typeof fs.write;
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      chunks.push(String(chunk));
      if (typeof rest[rest.length - 1] === 'function') (rest[rest.length - 1] as () => void)();
      return true;
    }) as typeof process.stdout.write;

    try {
      const tid = '7de29e6fb9404e1d9765b7b9fcb48860';
      const res = await app.inject({
        method: 'GET', url: '/healthz',
        headers: { 'x-b3-traceid': tid, cookie: 'dt_session=super-secret-cookie', authorization: 'Bearer super-secret-auth' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-b3-traceid']).toBe(tid);

      // 深层非 request.log 日志在 ALS 作用域内也带 traceId（不覆盖已有子 logger 绑定）
      runWithTrace(tid, () => {
        app.log.info('deep log inside scope');
      });
      app.log.info('root log outside scope');
      const loggerWithFlush = app.log as unknown as { flush?: (cb: () => void) => void };
      if (loggerWithFlush.flush) await new Promise((resolve) => loggerWithFlush.flush!(() => resolve(undefined)));
      await new Promise((resolve) => setTimeout(resolve, 30));
    } finally {
      fs.writeSync = origWs;
      fs.write = origW;
      process.stdout.write = origOut;
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }

    const lines = chunks.join('').split('\n').map((line) => line.trim()).filter((line) => line.startsWith('{'));
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const reqLines = parsed.filter((entry) => entry.msg === 'incoming request' || entry.msg === 'request completed');
    expect(reqLines.length).toBeGreaterThanOrEqual(2);
    for (const entry of reqLines) expect(entry.traceId).toBe('7de29e6fb9404e1d9765b7b9fcb48860');
    for (const line of lines) {
      expect(line.split('"traceId":').length - 1).toBeLessThanOrEqual(1);
      expect(line).not.toContain('super-secret-cookie');
      expect(line).not.toContain('super-secret-auth');
    }
    const deep = parsed.find((entry) => entry.msg === 'deep log inside scope');
    const root = parsed.find((entry) => entry.msg === 'root log outside scope');
    expect(deep?.traceId).toBe('7de29e6fb9404e1d9765b7b9fcb48860');
    expect(root && 'traceId' in root).toBe(false);
  });
});
