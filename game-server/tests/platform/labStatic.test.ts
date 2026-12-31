/**
 * 线上 GM 专属 Motion Lab（/lab/ 与 <BASE_PATH>/lab/）静态门禁：
 * - 产物在 staticDir 同级 dist-lab/（发布 tar 含 game-client/dist-lab）；
 * - 仅登录会话 userId 在服务端 gmRoles（viewer / operator / admin 任一）里的 GM 账号可访问；
 * - 未登录、非 GM、伪造请求头或查询参数一律拿不到 /lab/ HTML 与 /lab/assets/ 分包（404，不回退游戏首页）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GmRole } from '../../../shared/gm/adminProtocol.ts';
import { createTestApp, send, sessionCookieOf, type TestApp } from '../helpers.ts';

const LAB_MARK = 'gm-motion-lab-host-marker';
const CHUNK_MARK = 'gm-motion-lab-chunk-marker';

describe('线上 /lab/ GM 角色门禁', () => {
  let fixtureRoot = '';
  let ctx: TestApp;
  const roles = new Map<string, GmRole>();

  beforeAll(async () => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'xw-lab-static-gate-'));
    const dist = join(fixtureRoot, 'game-client', 'dist');
    const lab = join(fixtureRoot, 'game-client', 'dist-lab');
    mkdirSync(join(lab, 'assets'), { recursive: true });
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>game shell</title>', 'utf8');
    writeFileSync(join(lab, 'index.html'), `<!doctype html><title>${LAB_MARK}</title>`, 'utf8');
    writeFileSync(join(lab, 'assets', 'index-abc123.js'), `console.log('${CHUNK_MARK}');`, 'utf8');
    ctx = await createTestApp({
      staticDir: dist,
      basePath: '/xiaowang',
      gmRoles: roles,
      registerPerHour: 50,
    });
  });

  afterAll(async () => {
    await ctx?.cleanup();
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  async function player(username: string, role?: GmRole): Promise<string> {
    const res = await send(ctx.app, 'POST', '/api/v1/auth/register', { username, password: 'correct horse battery' });
    expect(res.statusCode, res.body).toBe(201);
    if (role) {
      const body = res.json<{ session: { user: { id: string } } }>();
      roles.set(body.session.user.id, role);
    }
    return sessionCookieOf(res.headers['set-cookie']);
  }

  async function expectBlocked(cookie?: string, extraHeaders?: Record<string, string>): Promise<void> {
    for (const url of ['/lab/', '/lab/index.html', '/lab/assets/index-abc123.js', '/xiaowang/lab/', '/xiaowang/lab/assets/index-abc123.js']) {
      const res = await send(ctx.app, 'GET', url, undefined, { ...(cookie ? { cookie } : {}), ...(extraHeaders ? { headers: extraHeaders } : {}) });
      expect(res.statusCode, `${url} 应拒绝`).toBe(404);
      expect(res.body).not.toContain(LAB_MARK);
      expect(res.body).not.toContain(CHUNK_MARK);
    }
    const noSlash = await send(ctx.app, 'GET', '/lab', undefined, cookie ? { cookie } : {});
    expect(noSlash.body).not.toContain(LAB_MARK);
    if (noSlash.statusCode !== 404) {
      // 若框架做了 /lab → /lab/ 尾斜杠跳转，跟随后的最终页面仍必须被 404 拦下
      expect([301, 302, 307, 308]).toContain(noSlash.statusCode);
      const follow = await send(ctx.app, 'GET', '/lab/', undefined, cookie ? { cookie } : {});
      expect(follow.statusCode).toBe(404);
    }
  }

  it('未登录、非 GM 玩家与伪造头/参数访问 /lab/ 一律拿不到内容，普通游戏首页照常 200', async () => {
    await expectBlocked();
    await expectBlocked(undefined, { 'x-dreamtown-gm-key': 'Rxfli824' });
    const nonGm = await player('lab_plain_player');
    await expectBlocked(nonGm);
    await expectBlocked(nonGm, { 'x-dreamtown-gm-key': 'Rxfli824' });
    const spoofQuery = await send(ctx.app, 'GET', '/lab/?gm=1', undefined, { cookie: nonGm });

    expect(spoofQuery.statusCode).toBe(404);
    for (const url of ['/', '/index.html', '/xiaowang/']) {
      const home = await send(ctx.app, 'GET', url);
      expect(home.statusCode, url).toBe(200);
      expect(home.body).toContain('game shell');
    }
  });

  it('GM viewer / operator / admin 三种角色都能访问 /lab/、分包与子路径，且响应禁止缓存', async () => {
    const adminCookie = await player('lab_gm_admin', 'admin');
    const viewerCookie = await player('lab_gm_viewer', 'viewer');
    const operatorCookie = await player('lab_gm_operator', 'operator');

    for (const cookie of [adminCookie, viewerCookie, operatorCookie]) {
      for (const url of ['/lab/', '/lab/index.html', '/xiaowang/lab/']) {
        const res = await send(ctx.app, 'GET', url, undefined, { cookie });
        expect(res.statusCode, url).toBe(200);
        expect(res.body).toContain(LAB_MARK);
        expect(String(res.headers['cache-control'])).toBe('no-store');
      }
      for (const url of ['/lab/assets/index-abc123.js', '/xiaowang/lab/assets/index-abc123.js']) {
        const js = await send(ctx.app, 'GET', url, undefined, { cookie });
        expect(js.statusCode, url).toBe(200);
        expect(js.body).toContain(CHUNK_MARK);
        expect(String(js.headers['cache-control'])).toBe('no-store');
      }
    }
  });
});
