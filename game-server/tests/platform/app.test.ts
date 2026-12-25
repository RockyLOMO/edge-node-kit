import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { CSRF_HEADER } from '../../../shared/protocol.ts';
import { loadConfig } from '../../src/config.ts';
import { AppError } from '../../src/errors.ts';
import { checkCsrf } from '../../src/auth/security.ts';
import { createTestApp, errorOf, send, type TestApp } from '../helpers.ts';

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

describe('配置', () => {
  it('默认值：只监听回环地址、子路径 /xiaowang、不信任代理头', () => {
    const config = loadConfig({});
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(4180);
    expect(config.basePath).toBe('/xiaowang');
    expect(config.trustProxy).toBe(false);
    expect(config.cookieSecure).toBe('auto');
  });

  it('不合法的值直接报错，不悄悄用默认值', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ BASE_PATH: '/a/b' })).toThrow(/BASE_PATH/);
    expect(() => loadConfig({ COOKIE_SECURE: 'maybe' })).toThrow(/COOKIE_SECURE/);
    expect(() => loadConfig({ MAX_CHARACTERS: '0' })).toThrow(/MAX_CHARACTERS/);
  });

  it('BASE_PATH=/ 表示只有根路径', () => {
    expect(loadConfig({ BASE_PATH: '/' }).basePath).toBe('');
    expect(loadConfig({ BASE_PATH: '' }).basePath).toBe('');
  });

  it('GM 只读取明确授权账号，同域多站可以配置独立会话名', () => {
    const withGm = loadConfig({ GM_VIEWER_IDS: ' beta, alpha, , beta ', GM_OPERATOR_IDS: 'alpha', GM_ADMIN_IDS: 'alpha', SESSION_COOKIE_NAME: 'site_session' });
    expect(withGm.gmRoles).toEqual(new Map([['beta', 'viewer'], ['alpha', 'admin']]));
    expect(withGm.sessionCookieName).toBe('site_session');
    expect(loadConfig({}).gmRoles.size).toBe(0);
    expect(loadConfig({}).sessionCookieName).toBe('dt_session');
  });
});

describe('健康检查与接口外壳', () => {
  it('三个入口都返回最小健康信息（不暴露数据）', async () => {
    ctx = await createTestApp();
    for (const url of ['/healthz', '/xiaowang/healthz', '/api/v1/healthz', '/xiaowang/api/v1/healthz']) {
      const res = await ctx.app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
      expect(res.json()).toEqual({ ok: true });
    }
  });

  it('不存在的接口：JSON 404，带统一错误格式和 no-store', async () => {
    ctx = await createTestApp();
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/nope' });
    expect(res.statusCode).toBe(404);
    expect(errorOf(res.body).code).toBe('NOT_FOUND');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  it('压缩的请求体不接受', async () => {
    ctx = await createTestApp();
    const res = await send(ctx.app, 'POST', '/api/v1/anything', {}, { headers: { 'content-encoding': 'gzip' } });
    expect(res.statusCode).toBe(415);
  });

  it('不配置静态目录时：页面地址是纯文本 404，不会拿 HTML 冒充', async () => {
    ctx = await createTestApp();
    const res = await ctx.app.inject({ method: 'GET', url: '/assets/missing.js' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('text/plain');
  });
});

describe('静态文件', () => {
  it('根路径和子路径都提供同一份构建产物；缺失的 JS 是 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dreamtown-static-'));
    try {
      mkdirSync(join(dir, 'assets'));
      writeFileSync(join(dir, 'index.html'), '<!doctype html><title>town</title>');
      writeFileSync(join(dir, 'assets', 'app-abc123.js'), 'console.log(1)');
      writeFileSync(join(dir, 'sw.js'), '/* sw */');
      ctx = await createTestApp({ staticDir: dir });
      for (const url of ['/', '/xiaowang/']) {
        const res = await ctx.app.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(200);
        expect(res.body).toContain('<title>town</title>');
        expect(res.headers['cache-control']).toBe('no-cache');
      }
      const js = await ctx.app.inject({ method: 'GET', url: '/xiaowang/assets/app-abc123.js' });
      expect(js.statusCode).toBe(200);
      expect(js.headers['content-type']).toContain('javascript');
      expect(js.headers['cache-control']).toContain('immutable');
      const missing = await ctx.app.inject({ method: 'GET', url: '/xiaowang/assets/gone.js' });
      expect(missing.statusCode).toBe(404);
      expect(missing.headers['content-type']).toContain('text/plain');
      expect(missing.body).not.toContain('<title>');
      const sw = await ctx.app.inject({ method: 'GET', url: '/sw.js' });
      expect(sw.headers['cache-control']).toBe('no-cache');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('声音片段走快车道：整文件、Range、路径穿越和别的文件都按规矩处理', async () => {
    const outer = mkdtempSync(join(tmpdir(), 'dreamtown-static-'));
    const dir = join(outer, 'public');
    try {
      const audio = join(dir, 'assets', 'audio', 'voice', 'cori-bright');
      mkdirSync(audio, { recursive: true });
      const bytes = Buffer.from('0123456789abcdefghij');
      writeFileSync(join(audio, 'apple.mp3'), bytes);
      writeFileSync(join(dir, 'assets', 'secret.txt'), 'public file inside the static root');
      writeFileSync(join(outer, 'outside.txt'), 'top secret outside the static root');
      ctx = await createTestApp({ staticDir: dir });

      const whole = await ctx.app.inject({ method: 'GET', url: '/xiaowang/assets/audio/voice/cori-bright/apple.mp3' });
      expect(whole.statusCode).toBe(200);
      expect(whole.headers['content-type']).toContain('audio/mpeg');
      expect(whole.headers['accept-ranges']).toBe('bytes');
      expect(whole.body).toBe(bytes.toString());

      const part = await ctx.app.inject({ method: 'GET', url: '/assets/audio/voice/cori-bright/apple.mp3', headers: { range: 'bytes=2-5' } });
      expect(part.statusCode).toBe(206);
      expect(part.headers['content-range']).toBe('bytes 2-5/20');
      expect(part.body).toBe('2345');
      const suffix = await ctx.app.inject({ method: 'GET', url: '/assets/audio/voice/cori-bright/apple.mp3', headers: { range: 'bytes=-3' } });
      expect(suffix.statusCode).toBe(206);
      expect(suffix.body).toBe('hij');
      const open = await ctx.app.inject({ method: 'GET', url: '/assets/audio/voice/cori-bright/apple.mp3', headers: { range: 'bytes=15-' } });
      expect(open.statusCode).toBe(206);
      expect(open.body).toBe('fghij');
      const beyond = await ctx.app.inject({ method: 'GET', url: '/assets/audio/voice/cori-bright/apple.mp3', headers: { range: 'bytes=50-60' } });
      expect(beyond.statusCode).toBe(416);
      expect(beyond.headers['content-range']).toBe('bytes */20');

      // 只接受 `<声音包>/<名字>.mp3`；编码后的 .. 不会被路由归一化掉，解码后必须被拒绝
      // （没编码的 .. 在到达路由之前就被归一化成部署目录里的正常路径，交给静态文件处理）
      for (const url of [
        '/assets/audio/voice/cori-bright/missing.mp3',
        '/assets/audio/voice/cori-bright/%2e%2e/%2e%2e/secret.txt',
        '/assets/audio/voice/cori-bright/apple.txt',
        '/assets/audio/voice/secret.txt',
      ]) {
        const res = await ctx.app.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(404);
        expect(res.body, url).not.toContain('public file inside');
      }
      // 静态文件本身也不能被带出部署目录
      for (const url of ['/%2e%2e/outside.txt', '/assets/%2e%2e/%2e%2e/outside.txt', '/assets/../../outside.txt', '/assets/audio/voice/cori-bright/../../../../outside.txt']) {
        const res = await ctx.app.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(404);
        expect(res.body, url).not.toContain('top secret');
      }
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });
});

describe('CSRF 检查', () => {
  // 这个检查挂在每个接口作用域的 preHandler 上：只有真实存在的写接口才会走到这里（不存在的地址直接 404，没有状态可改）
  const req = (method: string, headers: Record<string, string>, host = '127.0.0.1:4180', protocol = 'http') =>
    ({ method, headers, host, protocol }) as unknown as FastifyRequest;
  const code = (fn: () => void): string | null => {
    try {
      fn();
      return null;
    } catch (e) {
      return e instanceof AppError ? e.code : 'OTHER';
    }
  };

  it('写请求必须有约定的安全标记，值也要对', () => {
    expect(code(() => checkCsrf(req('POST', {})))).toBe('CSRF_FAILED');
    expect(code(() => checkCsrf(req('PUT', { [CSRF_HEADER]: '0' })))).toBe('CSRF_FAILED');
    expect(code(() => checkCsrf(req('DELETE', { [CSRF_HEADER]: '1' })))).toBeNull();
  });

  it('读请求不需要标记', () => {
    expect(code(() => checkCsrf(req('GET', {})))).toBeNull();
    expect(code(() => checkCsrf(req('HEAD', {})))).toBeNull();
  });

  it('Origin 和当前站点不一致就拒绝（协议或主机不同都算）', () => {
    const ok = { [CSRF_HEADER]: '1' };
    expect(code(() => checkCsrf(req('POST', { ...ok, origin: 'http://127.0.0.1:4180' })))).toBeNull();
    expect(code(() => checkCsrf(req('POST', { ...ok, origin: 'https://127.0.0.1:4180' })))).toBe('CSRF_FAILED');
    expect(code(() => checkCsrf(req('POST', { ...ok, origin: 'http://evil.example' })))).toBe('CSRF_FAILED');
    expect(code(() => checkCsrf(req('POST', { ...ok, origin: 'not a url' })))).toBe('CSRF_FAILED');
  });
});
