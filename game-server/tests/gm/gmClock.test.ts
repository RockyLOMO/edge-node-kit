import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CSRF_HEADER } from '../../../shared/protocol.ts';
import { GM_CONFIRMATION, type GmAuditPage, type GmClockWrite, type GmOverview, type GmRole, type GmSettingsView, type GmSettingsWrite, type GmWriteReceipt } from '../../../shared/gm/adminProtocol.ts';
import { inheritedClock, resolveClock, type WorldClockSnapshot } from '../../../shared/gm/gmClock.ts';
import { DEFAULT_GAME_SETTINGS, validateGameSettings, validateStoredGameSettings, type GameSettings } from '../../../shared/gm/gameSettings.ts';
import { openDb } from '../../src/db.ts';
import { loadConfig } from '../../src/config.ts';
import { GmClock } from '../../src/gm/gmClock.ts';
import { backupDb } from '../../src/admin.ts';
import { createTestApp, errorOf, send, type TestApp } from '../helpers.ts';

const local = (hour: number, minute = 0, day = 9): number => Date.UTC(2026, 11, day, hour - 8, minute);
const day = '2026-12-09';
const api = '/api/v1';

async function setup(cookieName?: string) {
  let now = local(20);
  const roles = new Map<string, GmRole>();
  const { sessionCookieName } = loadConfig({ SESSION_COOKIE_NAME: cookieName });
  let ctx = await createTestApp({ gmRoles: roles, sessionCookieName, registerPerHour: 20 }, { nowMs: () => now });
  async function player(username: string, role?: GmRole, action: 'register' | 'login' = 'register') {
    const response = await send(ctx.app, 'POST', api + '/auth/' + action, { username, password: 'correct horse battery' });
    expect(response.statusCode, response.body).toBe(action === 'register' ? 201 : 200);
    const id = response.json<{ session: { user: { id: string } } }>().session.user.id;
    if (role) roles.set(id, role);
    const raw = response.headers['set-cookie'];
    const set = (Array.isArray(raw) ? raw : [raw]).find(value => value?.startsWith(sessionCookieName + '='));
    expect(set).toBeDefined();
    return { id, cookie: set!.split(';', 1)[0] };
  }
  const get = (path: string, cookie?: string) => send(ctx.app, 'GET', api + path, undefined, { cookie });
  const put = (path: string, cookie: string, payload: unknown, headers?: Record<string, string>) =>
    send(ctx.app, 'PUT', api + path, payload, { cookie, headers });
  const clock = (extra: Partial<GmClockWrite> = {}): GmClockWrite => ({
    requestId: randomUUID(), expectedRevision: 0, expectedLocalDate: day,
    scope: 'self', mode: 'fixed', time: '10:00', ttlMinutes: 15, reason: '', confirmation: '', ...extra,
  });
  const settings = (extra: Partial<GmSettingsWrite> = {}): GmSettingsWrite => ({
    requestId: randomUUID(), expectedRevision: 0, schemaVersion: 1,
    reason: '核对营业时间', confirmation: GM_CONFIRMATION,
    values: {
      ...DEFAULT_GAME_SETTINGS,
      hours: { ...DEFAULT_GAME_SETTINGS.hours, bank: { openMinute: 9 * 60, closeMinute: 20 * 60 } },
    }, ...extra,
  });
  return { player, get, put, clock, settings, roles, context: () => ctx, setNow: (ms: number) => { now = ms; },
    reopen: async () => { ctx = await ctx.reopen(); } };
}

describe('68 号世界时钟', () => {
  it('纯规则按服务端实时时刻运行、在毫秒边界过期并分层回落', () => {
    const now = local(20);
    const global = { ...inheritedClock('global', 3), mode: 'run', anchorRealMs: now, anchorWorldMs: local(23, 59), expiresRealMs: now + 30 * 60_000 } as const;
    const self = { ...global, scopeKey: 'user:admin', revision: 1, mode: 'fixed', anchorWorldMs: local(10), expiresRealMs: now + 15 * 60_000 } as const;
    expect(resolveClock(now + 90_000, global, null).worldTimeMs).toBe(local(0, 0, 10) + 30_000);
    expect(resolveClock(self.expiresRealMs - 1, global, self)).toEqual({ effectiveScope: 'self', revision: 4, worldTimeMs: local(10) });
    expect(resolveClock(self.expiresRealMs, global, self)).toMatchObject({ effectiveScope: 'global', revision: 4 });
    expect(resolveClock(global.expiresRealMs, global, self)).toEqual({ effectiveScope: 'real', revision: 4, worldTimeMs: global.expiresRealMs });
  });

  it('本人配置在同账号重启后有效，玩家无权限、旧 GM 请求头不能改时间，撤权立即回落', async () => {
    const w = await setup();
    const { id, cookie } = await w.player('clock_admin', 'operator');
    const other = await w.player('clock_player');
    expect((await w.get('/world-clock')).statusCode).toBe(401);
    expect((await w.get('/gm/overview', other.cookie)).statusCode).toBe(403);
    const set = await w.put('/gm/clock', cookie, w.clock());
    expect(set.statusCode, set.body).toBe(200);
    expect(set.headers['cache-control']).toBe('no-store');
    expect(set.json<GmWriteReceipt>().overview.worldTimeMs).toBe(local(10));
    const ordinary = await send(w.context().app, 'GET', api + '/world-clock', undefined, {
      cookie: other.cookie, headers: { 'x-dreamtown-gm-key': 'ignored', 'x-dreamtown-world-time': String(local(10)) },
    });
    expect(ordinary.json()).toMatchObject({ serverTimeMs: local(20), worldTimeMs: local(20), self: null });
    expect(ordinary.body).not.toContain(id);
    w.setNow(local(20, 1));
    await w.reopen();
    expect((await w.get('/world-clock', cookie)).json()).toMatchObject({ worldTimeMs: local(10), serverTimeMs: local(20, 1) });
    w.roles.delete(id);
    expect((await w.get('/world-clock', cookie)).json()).toMatchObject({ worldTimeMs: local(20, 1), self: null });
    expect((await w.put('/gm/clock', cookie, w.clock())).statusCode).toBe(403);
  });

  it('同一稳定账号在两个独立站点的时钟、营业规则、授权和审计双向隔离', async () => {
    const first = await setup('fixture_session_a');
    const second = await setup('fixture_session_b');
    const a = await first.player('same_account', 'admin');

    // Clone the seeded account before GM writes. Each site creates its own session.
    const source = openDb(first.context().config.dbFile);
    const destination = join(second.context().dir, 'cloned-account.sqlite');
    try { await backupDb(source, destination); } finally { source.close(); }
    const isolated = openDb(destination);
    try { isolated.raw.exec('DELETE FROM sessions'); } finally { isolated.close(); }
    second.context().config.dbFile = destination;
    await second.reopen();
    const b = await second.player('same_account', 'viewer', 'login');

    expect(a.id).toBe(b.id);
    expect(a.cookie.split('=', 1)[0]).not.toBe(b.cookie.split('=', 1)[0]);
    expect((await second.get('/gm/overview', a.cookie)).statusCode).toBe(401);
    const pClock = first.clock({ scope: 'global', reason: '核对站点甲隔离', confirmation: '全服' });
    expect((await first.put('/gm/clock', a.cookie, pClock)).statusCode).toBe(200);
    expect((await first.put('/gm/settings', a.cookie, first.settings())).statusCode).toBe(200);
    expect((await second.get('/gm/overview', b.cookie)).json()).toMatchObject({
      role: 'viewer', worldTimeMs: local(20), global: { revision: 0 },
      settingsRevision: 0, settings: DEFAULT_GAME_SETTINGS,
    });
    const rClock = second.clock({ scope: 'global', time: '11:00', reason: '核对站点乙隔离', confirmation: GM_CONFIRMATION });
    expect((await second.put('/gm/clock', b.cookie, rClock)).statusCode).toBe(403);
    expect((await second.put('/gm/settings', b.cookie, second.settings())).statusCode).toBe(403);
    second.roles.set(b.id, 'admin');
    expect((await second.get('/gm/audit', b.cookie)).json()).toMatchObject({ items: [] });
    first.roles.set(a.id, 'operator');

    expect((await second.put('/gm/clock', b.cookie, rClock)).statusCode).toBe(200);
    const rSettings = second.settings();
    const productionValues = {
      ...rSettings.values,
      hours: { ...rSettings.values.hours, bank: { openMinute: 540, closeMinute: 1230 } },
    };
    expect((await second.put('/gm/settings', b.cookie, { ...rSettings, values: productionValues })).statusCode).toBe(200);
    expect((await first.get('/gm/overview', a.cookie)).json()).toMatchObject({
      role: 'operator', worldTimeMs: local(10), global: { revision: 1 },
      settingsRevision: 1, settings: first.settings().values,
    });
    expect((await first.put('/gm/clock', a.cookie, { ...pClock, expectedRevision: 1 })).statusCode).toBe(403);
    first.roles.set(a.id, 'admin');
    for (const [w, cookie, ownRequestId] of [
      [first, a.cookie, pClock.requestId],
      [second, b.cookie, rClock.requestId],
    ] as const) {
      const page = (await w.get('/gm/audit', cookie)).json<GmAuditPage>();
      expect(page.items.map(row => row.kind)).toEqual(['settings', 'clock']);
      expect(page.items[1].requestId).toBe(ownRequestId);
      expect(page.items.every(row => row.actorId === a.id)).toBe(true);
    }
  });

  it('无角色的后台登录和退出不挤掉同账号的游戏角色，已退出页面不能写入', async () => {
    const w = await setup();
    const player = await w.player('playing_admin', 'admin');
    const app = w.context().app;
    const game = { cookie: player.cookie };
    const created = await send(app, 'POST', api + '/characters', {
      characterId: 'c1', nickname: '小莓', appearance: { skin: 'peach', eyes: 'violet' }, pet: { kind: 'cat', name: '布丁' },
    }, game);
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({ characterId: 'c1', created: true, version: 1 });
    const playSession = 'sess_gm_clock_1';
    const opened = await send(app, 'POST', api + '/characters/c1/open', { sessionId: playSession }, game);
    expect(opened.statusCode, opened.body).toBe(200);
    expect(opened.json()).toMatchObject({ sessionId: playSession, writerEpoch: 1, mapId: 'home', view: { characterId: 'c1' } });

    const gm = await w.player('playing_admin', undefined, 'login');
    expect(gm.cookie).not.toBe(player.cookie);
    expect((await w.get('/gm/overview', gm.cookie)).statusCode).toBe(200);
    const logout = await send(app, 'POST', api + '/auth/logout', {}, { cookie: gm.cookie });
    expect(logout.statusCode).toBe(204);
    expect((await w.put('/gm/clock', gm.cookie, w.clock())).statusCode).toBe(401);
    expect((await w.get('/auth/session?characterId=c1', player.cookie)).json())
      .toMatchObject({ session: { user: { id: player.id } }, characterKicked: false });
    const stillPlaying = await send(app, 'GET', api + '/characters/c1/maps/home', undefined, {
      cookie: player.cookie, headers: { 'x-play-session': playSession, 'x-writer-epoch': '1', 'x-data-epoch': '1' },
    });
    expect(stillPlaying.statusCode, stillPlaying.body).toBe(200);
    expect(stillPlaying.json()).toMatchObject({ characterId: 'c1', mapId: 'home', deleted: false });
  });

  it('同版本并发只成功一次，审计写入失败时状态回滚，重放不延长到期', async () => {
    const w = await setup();
    const a = await w.player('first_admin', 'admin');
    const b = await w.player('second_admin', 'admin');
    const input = w.clock({ scope: 'global', reason: '验证世界时钟', confirmation: '全服', mode: 'run', time: '23:59' });
    const [aa, bb] = await Promise.all([
      w.put('/gm/clock', a.cookie, input),
      w.put('/gm/clock', b.cookie, { ...input, requestId: randomUUID() }),
    ]);
    expect([aa.statusCode, bb.statusCode].sort()).toEqual([200, 409]);
    const winner = aa.statusCode === 200 ? a : b;
    const { requestId } = (await w.get('/gm/audit', winner.cookie)).json<GmAuditPage>().items[0];
    const written = { ...input, requestId };
    w.setNow(local(20, 1));
    const retry = await w.put('/gm/clock', winner.cookie, written);
    expect(retry.statusCode).toBe(200);
    expect(retry.json<GmWriteReceipt>()).toMatchObject({ expiresRealMs: local(20, 15), revision: 1, overview: { worldTimeMs: local(0, 0, 10) } });
    expect((await w.put('/gm/clock', winner.cookie, { ...written, time: '10:00' })).statusCode).toBe(409);
    const db = openDb(w.context().config.dbFile);
    db.raw.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON gm_audit BEGIN SELECT RAISE(ABORT, 'test'); END");
    db.close();
    const failed = await w.put('/gm/clock', a.cookie, { ...input, requestId: randomUUID(), expectedRevision: 1, mode: 'inherit', time: null, ttlMinutes: null });
    expect(failed.statusCode, failed.body).toBe(503);
    expect((await w.get('/gm/overview', a.cookie)).json<GmOverview>().global.revision).toBe(1);
    expect((await w.get('/gm/audit', a.cookie)).json<GmAuditPage>().items).toHaveLength(1);
    w.setNow(local(0, 0, 10));
    expect((await w.put('/gm/clock', a.cookie, { ...input, requestId: randomUUID(), expectedRevision: 1 })).statusCode).toBe(409);
  });

  it('按真实时间计算限流，审计游标分页无重复，无权角色拒绝筛选全服', async () => {
    const w = await setup();
    const { cookie } = await w.player('audit_admin', 'admin');
    const viewer = await w.player('audit_viewer', 'viewer');
    const global = w.clock({ scope: 'global', reason: '检查分页过滤', confirmation: GM_CONFIRMATION });
    expect((await w.put('/gm/clock', cookie, { ...global, confirmation: '无效确认' })).statusCode).toBe(400);
    expect((await w.put('/gm/clock', viewer.cookie, w.clock())).statusCode).toBe(403);
    const crossOrigin = await w.put('/gm/clock', cookie, global, { origin: 'https://other.example' });
    expect(crossOrigin.statusCode).toBe(403);
    expect(errorOf(crossOrigin.body).code).toBe('CSRF_FAILED');
    expect((await w.put('/gm/clock', cookie, global, { [CSRF_HEADER]: '' })).statusCode).toBe(403);
    for (let revision = 0; revision < 21; revision++) {
      if (revision === 10) {
        const denied = await w.put('/gm/clock', cookie, { ...global, requestId: randomUUID(), expectedRevision: revision });
        expect(denied.statusCode).toBe(429);
      }
      w.setNow(local(20) + Math.floor(revision / 10) * 60_000);
      const ok = await w.put('/gm/clock', cookie, { ...global, requestId: randomUUID(), expectedRevision: revision });
      expect(ok.statusCode, ok.body).toBe(200);
    }
    const first = (await w.get('/gm/audit?scope=global&kind=clock', cookie)).json<GmAuditPage>();
    const second = (await w.get('/gm/audit?scope=global&beforeId=' + first.nextBeforeId, cookie)).json<GmAuditPage>();
    expect(first.items).toHaveLength(20);
    expect(second.items).toHaveLength(1);
    expect([...first.items, ...second.items].map(x => x.id)).toEqual(Array.from({ length: 21 }, (_, i) => 21 - i));
    expect((await w.get('/gm/audit?scope=global', viewer.cookie)).statusCode).toBe(403);
  });
});

describe('68 号营业规则和恢复', () => {
  it('严格验证五店和班次边界', () => {
    const hours = { ...DEFAULT_GAME_SETTINGS.hours, bank: { openMinute: 540, closeMinute: 569 } };
    const base = { driver: DEFAULT_GAME_SETTINGS.driver, diagnostics: DEFAULT_GAME_SETTINGS.diagnostics, fashion: DEFAULT_GAME_SETTINGS.fashion };
    expect(validateGameSettings({ ...base, hours })).toBeNull();
    expect(validateGameSettings({
      ...base, hours: { ...hours, bank: { openMinute: 540, closeMinute: 570 } },
    })).not.toBeNull();
    for (const cutoff of [419, 420, 1321]) expect(validateGameSettings({ ...DEFAULT_GAME_SETTINGS, driver: { cutoff } })).toBeNull();
    expect(validateGameSettings({ ...DEFAULT_GAME_SETTINGS, driver: { cutoff: 1320 } })).not.toBeNull();
    expect(validateGameSettings({ ...DEFAULT_GAME_SETTINGS, unknown: 1 })).toBeNull();
  });

  it('诊断开关默认全开且逐项独立，写入必填完整诊断组，旧存储缺新键或整组缺失才取默认', () => {
    const diag = DEFAULT_GAME_SETTINGS.diagnostics;
    expect(diag).toEqual({ press: true, collision: true, fps: true, lowFpsReport: true, lowFpsThreshold: 40 });
    const base = {
      hours: DEFAULT_GAME_SETTINGS.hours, driver: DEFAULT_GAME_SETTINGS.driver, fashion: DEFAULT_GAME_SETTINGS.fashion,
    };
    const custom = { ...diag, press: false, fps: false, lowFpsReport: false, lowFpsThreshold: 10 };
    const customMax = { ...diag, collision: false, lowFpsThreshold: 60 };
    expect(validateGameSettings({ ...base, diagnostics: custom })).toEqual({ ...base, diagnostics: custom });
    expect(validateGameSettings({ ...base, diagnostics: customMax })).toEqual({ ...base, diagnostics: customMax });
    for (const invalid of [
      base,
      { ...base, diagnostics: null },
      { ...base, diagnostics: [] },
      { ...base, diagnostics: { press: false, collision: true } },
      { ...base, diagnostics: { press: false, collision: true, fps: true } },
      { ...base, diagnostics: { collision: true, fps: true, lowFpsReport: true, lowFpsThreshold: 40 } },
      { ...base, diagnostics: { press: false, fps: true, lowFpsReport: true, lowFpsThreshold: 40 } },
      { ...base, diagnostics: { press: false, collision: true, lowFpsReport: true, lowFpsThreshold: 40 } },
      { ...base, diagnostics: { press: false, collision: true, fps: true, lowFpsThreshold: 40 } },
      { ...base, diagnostics: { press: false, collision: true, fps: true, lowFpsReport: true } },
      { ...base, diagnostics: { ...diag, extra: false } },
      { ...base, diagnostics: { press: false, collision: true, extra: false } },
      { ...base, diagnostics: { ...diag, press: 0 } },
      { ...base, diagnostics: { ...diag, collision: 'true' } },
      { ...base, diagnostics: { ...diag, fps: 'true' } },
      { ...base, diagnostics: { ...diag, fps: 1 } },
      { ...base, diagnostics: { ...diag, lowFpsReport: 'true' } },
      { ...base, diagnostics: { ...diag, lowFpsReport: 0 } },
      { ...base, diagnostics: { ...diag, lowFpsThreshold: '40' } },
      { ...base, diagnostics: { ...diag, lowFpsThreshold: true } },
      { ...base, diagnostics: { ...diag, lowFpsThreshold: 0 } },
      { ...base, diagnostics: { ...diag, lowFpsThreshold: 9 } },
      { ...base, diagnostics: { ...diag, lowFpsThreshold: 61 } },
      { ...base, diagnostics: { ...diag, lowFpsThreshold: 10.5 } },
      { ...base, diagnostics: { ...diag, lowFpsThreshold: 59.5 } },
    ]) expect(validateGameSettings(invalid), JSON.stringify(invalid)).toBeNull();

    expect(validateStoredGameSettings(base)).toEqual({ ...base, diagnostics: { ...diag } });
    expect(validateStoredGameSettings({ ...base, diagnostics: { press: false, collision: false } })).toEqual({
      ...base, diagnostics: { ...diag, press: false, collision: false },
    });
    expect(validateStoredGameSettings({ ...base, diagnostics: { press: false, collision: false, fps: false } })).toEqual({
      ...base, diagnostics: { ...diag, press: false, collision: false, fps: false },
    });
    expect(validateStoredGameSettings({ ...base, diagnostics: custom })).toEqual({ ...base, diagnostics: custom });
    expect(validateStoredGameSettings({ ...base, diagnostics: customMax })).toEqual({ ...base, diagnostics: customMax });
    for (const invalid of [
      { ...base, diagnostics: null },
      { ...base, diagnostics: [] },
      { ...base, diagnostics: { press: false } },
      { ...base, diagnostics: { press: false, fps: false } },
      { ...base, diagnostics: { collision: true, fps: true, lowFpsReport: true, lowFpsThreshold: 40 } },
      { ...base, diagnostics: { ...diag, extra: false } },
      { ...base, diagnostics: { press: false, collision: true, extra: false } },
      { ...base, diagnostics: { press: false, collision: 1 } },
      { ...base, diagnostics: { press: 'false', collision: true } },
      { ...base, diagnostics: { ...diag, fps: 'true' } },
      { ...base, diagnostics: { ...diag, fps: 0 } },
      { ...base, diagnostics: { ...diag, lowFpsReport: 'true' } },
      { ...base, diagnostics: { ...diag, lowFpsReport: 1 } },
      { ...base, diagnostics: { ...diag, lowFpsThreshold: '40' } },
      { ...base, diagnostics: { ...diag, lowFpsThreshold: 9 } },
      { ...base, diagnostics: { ...diag, lowFpsThreshold: 61 } },
      { ...base, diagnostics: { ...diag, lowFpsThreshold: 40.5 } },
    ]) expect(validateStoredGameSettings(invalid), JSON.stringify(invalid)).toBeNull();
  });

  it('管理员独立切换诊断项，只递增设置版本且不改营业/班次版本，拒绝非法字段与越权写入', async () => {
    const w = await setup();
    const diag = DEFAULT_GAME_SETTINGS.diagnostics;
    const admin = await w.player('diag_admin', 'admin');
    const operator = await w.player('diag_operator', 'operator');
    const viewer = await w.player('diag_viewer', 'viewer');
    const ordinary = await w.player('diag_ordinary');
    const initial = (await w.get('/gm/settings', viewer.cookie)).json<GmSettingsView>();
    expect(initial.values.diagnostics).toEqual(diag);
    expect(initial.defaults.diagnostics).toEqual(diag);

    for (const payload of [
      { ...w.settings(), values: { hours: DEFAULT_GAME_SETTINGS.hours, driver: DEFAULT_GAME_SETTINGS.driver } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { press: false, collision: true, fps: true } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { collision: true, fps: true, lowFpsReport: true, lowFpsThreshold: 40 } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { press: false, collision: true, lowFpsReport: true, lowFpsThreshold: 40 } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { press: false, collision: true, fps: true, lowFpsThreshold: 40 } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { press: false, collision: true, fps: true, lowFpsReport: true } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, extra: true } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { press: false, collision: true, fps: true, extra: true } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, press: 'false' } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, collision: 1 } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, fps: 0 } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, fps: 'false' } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, lowFpsReport: 'false' } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, lowFpsReport: 0 } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, lowFpsThreshold: '40' } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, lowFpsThreshold: 9 } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, lowFpsThreshold: 61 } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, lowFpsThreshold: 35.5 } } },
      { ...w.settings(), values: { ...DEFAULT_GAME_SETTINGS, diagnostics: [] } },
      w.settings({ confirmation: '不是确认词' }),
    ]) expect((await w.put('/gm/settings', admin.cookie, payload)).statusCode).toBe(400);

    const validFpsToggle = () => w.settings({ values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, fps: false } } });
    expect((await send(w.context().app, 'PUT', api + '/gm/settings', validFpsToggle())).statusCode).toBe(401);
    for (const cookie of [operator.cookie, viewer.cookie, ordinary.cookie]) {
      expect((await w.put('/gm/settings', cookie, validFpsToggle())).statusCode).toBe(403);
    }
    expect((await w.put('/gm/settings', operator.cookie, w.settings({
      values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...diag, lowFpsThreshold: 10 } },
    }))).statusCode).toBe(403);
    expect((await w.get('/gm/overview', admin.cookie)).json<GmOverview>().settingsRevision).toBe(0);
    expect((await w.get('/gm/audit?kind=settings', admin.cookie)).json<GmAuditPage>().items).toHaveLength(0);

    const write = (expectedRevision: number, diagnostics: GameSettings['diagnostics']) => w.put('/gm/settings', admin.cookie,
      w.settings({ expectedRevision, values: { ...DEFAULT_GAME_SETTINGS, diagnostics } }));
    const steps: [number, GameSettings['diagnostics']][] = [
      [0, { ...diag, press: false }],
      [1, { ...diag, press: false, fps: false }],
      [2, { ...diag, press: false, fps: false, lowFpsReport: false }],
      [3, { ...diag, press: false, fps: false, lowFpsReport: false, lowFpsThreshold: 10 }],
      [4, { ...diag, press: false, collision: false, fps: false, lowFpsReport: false, lowFpsThreshold: 60 }],
    ];
    for (const [expectedRevision, diagnostics] of steps) {
      const response = await write(expectedRevision, diagnostics);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json<GmWriteReceipt>().overview).toMatchObject({
        settingsRevision: expectedRevision + 1, hoursRevisions: { supermarket: 0, bank: 0, bus_company: 0, hair_salon: 0, boutique: 0 }, driverRevision: 0,
        settings: { ...DEFAULT_GAME_SETTINGS, diagnostics },
      });
      // Online player snapshot channel carries each published diagnostics state without admin role.
      expect((await w.get('/world-clock', ordinary.cookie)).json<WorldClockSnapshot>()).toMatchObject({
        settingsRevision: expectedRevision + 1, settings: { diagnostics },
      });
    }
    expect((await write(5, steps[4][1])).statusCode).toBe(400);

    await w.reopen();
    expect((await w.get('/world-clock', viewer.cookie)).json<WorldClockSnapshot>()).toMatchObject({
      settingsRevision: 5, settings: { ...DEFAULT_GAME_SETTINGS, diagnostics: steps[4][1] },
      hoursRevisions: { supermarket: 0, bank: 0, bus_company: 0, hair_salon: 0, boutique: 0 }, driverRevision: 0,
    });
    const audit = (await w.get('/gm/audit?kind=settings', admin.cookie)).json<GmAuditPage>();
    expect(audit.items).toHaveLength(5);
    expect(audit.items[0]).toMatchObject({
      kind: 'settings', actorId: admin.id,
      before: { revision: 4, values: { diagnostics: steps[3][1] } },
      after: { revision: 5, values: { diagnostics: steps[4][1] } },
    });
    expect(audit.items[2]).toMatchObject({
      kind: 'settings', actorId: admin.id,
      before: { revision: 2, values: { diagnostics: steps[1][1] } },
      after: { revision: 3, values: { diagnostics: steps[2][1] } },
    });
    const verify = openDb(w.context().config.dbFile);
    try {
      const row = verify.raw.prepare('SELECT values_json FROM game_settings WHERE id = 1').get() as { values_json: string };
      expect(JSON.parse(row.values_json)).toEqual({ ...DEFAULT_GAME_SETTINGS, diagnostics: steps[4][1] });
    } finally { verify.close(); }
  });

  it('旧库存的合法自定义营业与司机设置缺少时尚馆、第五店和诊断整组时仍可用，诊断变更不改其版本并持久化', async () => {
    const w = await setup();
    const storedHours = {
      supermarket: { openMinute: 7 * 60 + 15, closeMinute: 20 * 60 + 30 },
      bank: { openMinute: 9 * 60 + 30, closeMinute: 18 * 60 + 30 },
      bus_company: { openMinute: 6 * 60 + 30, closeMinute: 22 * 60 },
      hair_salon: { openMinute: 8 * 60 + 15, closeMinute: 20 * 60 + 15 },
    };
    const customHours = { ...storedHours, boutique: DEFAULT_GAME_SETTINGS.hours.boutique };
    const customDriver = { cutoff: 21 * 60 + 30 };
    const legacy = { hours: storedHours, driver: customDriver };
    const effective = {
      hours: customHours, driver: customDriver, diagnostics: DEFAULT_GAME_SETTINGS.diagnostics, fashion: DEFAULT_GAME_SETTINGS.fashion,
    };
    const defaultDiag = DEFAULT_GAME_SETTINGS.diagnostics;
    const publishedDiag = { ...defaultDiag, press: false, collision: false, fps: false, lowFpsReport: false, lowFpsThreshold: 25 };
    const storedRevisions = { supermarket: 1, bank: 1, bus_company: 1, hair_salon: 1 };
    const revisions = { ...storedRevisions, boutique: 0 };
    const db = openDb(w.context().config.dbFile);
    try {
      db.raw.prepare(`INSERT INTO game_settings
        (id, revision, schema_version, values_json, venue_revisions_json, driver_revision, updated_by, updated_real_ms)
        VALUES (1, 1, 1, ?, ?, 1, 'legacy', ?)`)
        .run(JSON.stringify(legacy), JSON.stringify(storedRevisions), local(20));
    } finally { db.close(); }

    const reader = await w.player('legacy_viewer', 'viewer');
    const snapshot = await w.get('/world-clock', reader.cookie);
    expect(snapshot.statusCode, snapshot.body).toBe(200);
    expect(snapshot.json<WorldClockSnapshot>()).toMatchObject({
      settingsRevision: 1, hoursRevisions: revisions, driverRevision: 1, settings: effective,
    });
    expect((await w.get('/gm/settings', reader.cookie)).json<GmSettingsView>().values).toEqual(effective);
    // Reading defaults never rewrites the stored row on its own.
    const beforeRead = openDb(w.context().config.dbFile);
    try {
      const row = beforeRead.raw.prepare('SELECT values_json, revision FROM game_settings WHERE id = 1').get() as { values_json: string; revision: number };
      expect(row.revision).toBe(1);
      expect(JSON.parse(row.values_json)).toEqual(legacy);
    } finally { beforeRead.close(); }

    const admin = await w.player('legacy_admin', 'admin');
    const published = { ...effective, diagnostics: publishedDiag };
    const publish = await w.put('/gm/settings', admin.cookie, {
      requestId: randomUUID(), expectedRevision: 1, schemaVersion: 1, reason: '调整诊断开关',
      confirmation: GM_CONFIRMATION, values: published,
    });
    expect(publish.statusCode, publish.body).toBe(200);
    expect(publish.json<GmWriteReceipt>().overview).toMatchObject({
      settingsRevision: 2, hoursRevisions: revisions, driverRevision: 1, settings: published,
    });

    await w.reopen();
    expect((await w.get('/world-clock', reader.cookie)).json<WorldClockSnapshot>()).toMatchObject({
      settingsRevision: 2, hoursRevisions: revisions, driverRevision: 1, settings: published,
    });
    const audit = (await w.get('/gm/audit?kind=settings', admin.cookie)).json<GmAuditPage>();
    expect(audit.items).toHaveLength(1);
    expect(audit.items[0]).toMatchObject({
      kind: 'settings', before: { revision: 1, values: effective },
      after: { revision: 2, values: published },
    });
    const verify = openDb(w.context().config.dbFile);
    try {
      expect(verify.raw.prepare('SELECT COUNT(*) AS n FROM gm_driver_shift_closures').get()).toEqual({ n: 0 });
      const row = verify.raw.prepare('SELECT values_json FROM game_settings WHERE id = 1').get() as { values_json: string };
      expect(JSON.parse(row.values_json)).toEqual(published);
    } finally { verify.close(); }
  });

  it('已存 fps 三字段记录仅缺新诊断键时按缺省补新值，不改原值、不回写库、不改版本', async () => {
    const w = await setup();
    const storedHours = {
      supermarket: { openMinute: 8 * 60 + 10, closeMinute: 20 * 60 + 20 },
      bank: { openMinute: 9 * 60 + 15, closeMinute: 19 * 60 + 15 },
      bus_company: { openMinute: 6 * 60 + 30, closeMinute: 21 * 60 + 30 },
      hair_salon: { openMinute: 10 * 60, closeMinute: 18 * 60 + 45 },
    };
    const customHours = { ...storedHours, boutique: DEFAULT_GAME_SETTINGS.hours.boutique };
    const customDriver = { cutoff: 20 * 60 + 50 };
    const storedRevisions = { supermarket: 4, bank: 4, bus_company: 4, hair_salon: 4 };
    const revisions = { ...storedRevisions, boutique: 0 };
    const stored = { hours: storedHours, driver: customDriver, diagnostics: { press: false, collision: true, fps: false } };
    const effectiveDiag = { ...DEFAULT_GAME_SETTINGS.diagnostics, ...stored.diagnostics };
    const nextDiag = { ...effectiveDiag, lowFpsReport: false, lowFpsThreshold: 55 };
    const effective = {
      hours: customHours, driver: customDriver, diagnostics: effectiveDiag, fashion: DEFAULT_GAME_SETTINGS.fashion,
    };
    const published = { ...effective, diagnostics: nextDiag };
    const db = openDb(w.context().config.dbFile);
    try {
      db.raw.prepare(`INSERT INTO game_settings
        (id, revision, schema_version, values_json, venue_revisions_json, driver_revision, updated_by, updated_real_ms)
        VALUES (1, 5, 1, ?, ?, 4, 'pre_fps', ?)`)
        .run(JSON.stringify(stored), JSON.stringify(storedRevisions), local(19));
    } finally { db.close(); }

    const viewer = await w.player('fps_legacy_viewer', 'viewer');
    const playerSnap = (await w.get('/world-clock', viewer.cookie)).json<WorldClockSnapshot>();
    expect(playerSnap).toMatchObject({ settingsRevision: 5, hoursRevisions: revisions, driverRevision: 4 });
    expect(playerSnap.settings).toEqual(effective);
    const view = (await w.get('/gm/settings', viewer.cookie)).json<GmSettingsView>();
    expect(view.values).toEqual(playerSnap.settings);
    expect(view.defaults.diagnostics).toEqual(DEFAULT_GAME_SETTINGS.diagnostics);

    const admin = await w.player('fps_legacy_admin', 'admin');
    // Publishing the effective defaults is a no-op and does not rewrite stored JSON.
    const noOp = await w.put('/gm/settings', admin.cookie, w.settings({
      expectedRevision: 5, values: effective,
    }));
    expect(noOp.statusCode).toBe(400);
    // Non-admins still cannot toggle new diagnostics even when stored snapshot omits them.
    expect((await w.put('/gm/settings', viewer.cookie, w.settings({
      expectedRevision: 5, values: published,
    }))).statusCode).toBe(403);

    const rawBefore = openDb(w.context().config.dbFile);
    try {
      const row = rawBefore.raw.prepare('SELECT values_json, revision, updated_by FROM game_settings WHERE id = 1').get();
      expect(row).toMatchObject({ revision: 5, updated_by: 'pre_fps' });
      expect(JSON.parse((row as { values_json: string }).values_json)).toEqual(stored);
    } finally { rawBefore.close(); }

    // Toggle new fields only: press/collision/fps/hours/driver and venue/driver revisions stay intact and persist across restart.
    const toggled = await w.put('/gm/settings', admin.cookie, w.settings({
      expectedRevision: 5, values: published,
    }));
    expect(toggled.statusCode, toggled.body).toBe(200);
    await w.reopen();
    expect((await w.get('/world-clock', viewer.cookie)).json<WorldClockSnapshot>()).toMatchObject({
      settingsRevision: 6, hoursRevisions: revisions, driverRevision: 4, settings: published,
    });
    const audit = (await w.get('/gm/audit?kind=settings', admin.cookie)).json<GmAuditPage>();
    expect(audit.items).toHaveLength(1);
    expect(audit.items[0]).toMatchObject({
      kind: 'settings',
      before: { revision: 5, values: effective },
      after: { revision: 6, values: published },
    });
    const verify = openDb(w.context().config.dbFile);
    try {
      const row = verify.raw.prepare('SELECT values_json FROM game_settings WHERE id = 1').get() as { values_json: string };
      expect(JSON.parse(row.values_json)).toEqual(published);
    } finally { verify.close(); }
  });

  it('已存诊断组含多余字段、缺 press/collision 或 fps/新字段类型与阈值错误时不做默认兜底而按损坏拒绝', async () => {
    const diag = DEFAULT_GAME_SETTINGS.diagnostics;
    for (const [index, badDiagnostics] of [
      { press: false },
      { press: false, fps: false },
      { collision: true, fps: true, lowFpsReport: true, lowFpsThreshold: 40 },
      { ...diag, extra: false },
      { press: false, collision: true, extra: false },
      { ...diag, fps: 'true' },
      { ...diag, fps: 1 },
      { ...diag, lowFpsReport: 'true' },
      { ...diag, lowFpsReport: 0 },
      { ...diag, lowFpsThreshold: '40' },
      { ...diag, lowFpsThreshold: 9 },
      { ...diag, lowFpsThreshold: 61 },
      { ...diag, lowFpsThreshold: 40.5 },
      { press: 'false', collision: true },
    ].entries()) {
      const w = await setup();
      const db = openDb(w.context().config.dbFile);
      try {
        db.raw.prepare(`INSERT INTO game_settings
          (id, revision, schema_version, values_json, venue_revisions_json, driver_revision, updated_by, updated_real_ms)
          VALUES (1, 1, 1, ?, ?, 0, 'bad_diag', ?)`)
          .run(JSON.stringify({ ...DEFAULT_GAME_SETTINGS, diagnostics: badDiagnostics }),
            JSON.stringify({ supermarket: 0, bank: 0, bus_company: 0, hair_salon: 0 }), local(20));
      } finally { db.close(); }
      const reader = await w.player('bad_diag_reader_' + index, 'viewer');
      expect((await w.get('/world-clock', reader.cookie)).statusCode).toBe(503);
      expect((await w.get('/gm/settings', reader.cookie)).statusCode).toBe(503);
      expect((await w.get('/gm/overview', reader.cookie)).statusCode).toBe(503);
    }
  });

  it('发布只更新实际影响门店版本，重启保持，回滚经 CAS 与审计并不改时钟', async () => {
    const w = await setup();
    const { cookie } = await w.player('rules_admin', 'admin');
    const lower = await w.player('rules_view', 'operator');
    const draft = w.settings();
    expect((await w.put('/gm/settings', lower.cookie, draft)).statusCode).toBe(403);
    expect((await w.put('/gm/settings', cookie, { ...draft, unknown: 1 })).statusCode).toBe(400);
    expect((await w.put('/gm/clock', cookie, w.clock())).statusCode).toBe(200);
    const set = await w.put('/gm/settings', cookie, draft);
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json<GmWriteReceipt>().overview).toMatchObject({ settingsRevision: 1, hoursRevisions: { bank: 1, supermarket: 0 }, worldTimeMs: local(10) });
    const stale = await w.put('/gm/settings', cookie, { ...draft, requestId: randomUUID() });
    expect(errorOf(stale.body).code).toBe('GM_CONFLICT');
    await w.reopen();
    const snap = (await w.get('/world-clock', cookie)).json<WorldClockSnapshot>();
    expect(snap.settings.hours.bank.closeMinute).toBe(1200);
    const db = openDb(w.context().config.dbFile);
    try {
      const gm = new GmClock(db, w.context().config, () => local(20, 2));
      expect(() => gm.resetSettings(0, '恢复默认设置')).toThrow();
      expect(gm.resetSettings(1, '恢复默认设置')).toBe(2);
      const active = (await w.get('/world-clock', cookie)).json<WorldClockSnapshot>();
      expect(active).toMatchObject({ settingsRevision: 2, hoursRevisions: { bank: 2, supermarket: 0 }, settings: DEFAULT_GAME_SETTINGS, worldTimeMs: local(10) });
      expect(gm.resetClocks('紧急解除覆盖')).toBe(1);
      expect((await w.get('/world-clock', cookie)).json()).toMatchObject({ settingsRevision: 2, effectiveScope: 'real' });
    } finally {
      db.close();
    }
  });

  it('两名管理员同时发布同一个设置版本时只增加一次版本和审计', async () => {
    const w = await setup();
    const a = await w.player('settings_first', 'admin');
    const b = await w.player('settings_second', 'admin');
    const first = w.settings();
    const alternate = w.settings({ values: {
      ...first.values,
      hours: { ...first.values.hours, bank: { openMinute: 540, closeMinute: 1230 } },
    } });
    const [left, right] = await Promise.all([
      w.put('/gm/settings', a.cookie, first),
      w.put('/gm/settings', b.cookie, alternate),
    ]);
    expect([left.statusCode, right.statusCode].sort()).toEqual([200, 409]);
    const [success, winner, failed] = left.statusCode === 200 ? [left, first, right] : [right, alternate, left];
    expect(errorOf(failed.body).code).toBe('GM_CONFLICT');
    expect(success.json<GmWriteReceipt>()).toMatchObject({ revision: 1, overview: { settingsRevision: 1, settings: winner.values } });
    expect((await w.get('/world-clock', b.cookie)).json()).toMatchObject({ settingsRevision: 1, settings: winner.values, hoursRevisions: { bank: 1, supermarket: 0 } });
    const audit = (await w.get('/gm/audit?kind=settings', a.cookie)).json<GmAuditPage>();
    expect(audit.items).toHaveLength(1);
    expect(audit.items[0]).toMatchObject({ kind: 'settings', requestId: winner.requestId, before: { revision: 0 }, after: { revision: 1, values: winner.values } });
  });

  it('已读合法快照在配置损坏时保留，重启后首读报错，明确恢复后重新生效', async () => {
    const w = await setup();
    const { cookie } = await w.player('corrupt_admin', 'admin');
    expect((await w.put('/gm/settings', cookie, w.settings())).statusCode).toBe(200);
    const db = openDb(w.context().config.dbFile);
    try {
      db.raw.exec("UPDATE game_settings SET values_json = '{}' WHERE id = 1");
      expect((await w.get('/world-clock', cookie)).json()).toMatchObject({ settingsRevision: 1 });
      expect((await w.get('/gm/settings', cookie)).statusCode).toBe(503);
      await w.reopen();
      expect((await w.get('/world-clock', cookie)).statusCode).toBe(503);
      const gm = new GmClock(db, w.context().config, () => local(20));
      expect(gm.resetSettings(1, '恢复损坏配置')).toBe(2);
      expect((await w.get('/world-clock', cookie)).json()).toMatchObject({ settingsRevision: 2, settings: DEFAULT_GAME_SETTINGS });
    } finally { db.close(); }
  });
});

it('独立 GM 页面可从根和子路径访问，HTML 禁止缓存', async () => {
  const test: TestApp = await createTestApp();
  const root = join(test.dir, 'dist');
  mkdirSync(join(root, 'gm'), { recursive: true });
  writeFileSync(join(root, 'index.html'), '<title>Game fixture</title>');
  writeFileSync(join(root, 'gm', 'index.html'), '<title>GM fixture</title>');
  test.config.staticDir = root;
  const { app } = await test.reopen();
  for (const prefix of ['', '/xiaowang']) {
    const redirect = await app.inject({ method: 'GET', url: prefix + '/gm' });
    expect(redirect.statusCode).toBe(301);
    const html = await app.inject({ method: 'GET', url: prefix + '/gm/' });
    expect(html.statusCode, html.body).toBe(200);
    expect(html.body).toContain('GM fixture');
    expect(html.headers['cache-control']).toBe('no-store');
  }
});

it('低帧上报校验白名单与数值边界，按开关、当前阈值与每用户 60 秒冷却写无身份 warn', async () => {
  const w = await setup();
  const { cookie } = await w.player('fpscheck', 'admin');
  const app = w.context().app;
  const warn = vi.spyOn(app.log, 'warn');
  const path = api + '/diagnostics/low-fps';
  const threshold = DEFAULT_GAME_SETTINGS.diagnostics.lowFpsThreshold;
  const post = (body: unknown, options?: { cookie?: string; headers?: Record<string, string> }) =>
    send(app, 'POST', path, body, options);
  const valid = { scene: 'home', avgFps: 28.5, minFps: 12, durationMs: 3200, threshold };
  const lowFpsCalls = () => warn.mock.calls.filter(call => call[1] === 'low_fps');
  const expectedArgs = (payloads: { event: string; scene: string; avgFps: number; minFps: number; durationMs: number; threshold: number }[]) =>
    payloads.map(({ event, ...rest }) => [{ event, ...rest, release: 'unknown', severity: rest.avgFps < 25 ? 'severe' : 'low' }, 'low_fps']);

  try {
    // 未登录 401，CSRF 沿用既有校验
    expect((await post(valid)).statusCode).toBe(401);
    expect(warn).not.toHaveBeenCalled();
    expect((await post(valid, { cookie, headers: { [CSRF_HEADER]: '' } })).statusCode).toBe(403);
    expect(warn).not.toHaveBeenCalled();

    // 未知字段、非对象、非法场景、非数值与范围/关系错误一律 400 且不写日志
    const invalidBodies: unknown[] = [
      null, [], 'low-fps', 7, true, {},
      { ...valid, extra: true },
      { ...valid, field: 'lowFps' },
      { ...valid, userId: 'intruder' },
      { ...valid, scene: undefined },
      { ...valid, scene: 'Home' },
      { ...valid, scene: 'market' },
      { ...valid, scene: 'salon' },
      { ...valid, scene: '' },
      { ...valid, scene: 1 },
      { ...valid, scene: null },
      { ...valid, scene: ['home'] },
      { ...valid, avgFps: '28.5' },
      { ...valid, avgFps: null },
      { ...valid, avgFps: true },
      { ...valid, avgFps: undefined },
      { ...valid, minFps: '12' },
      { ...valid, minFps: null },
      { ...valid, minFps: false },
      { ...valid, minFps: -0.1 },
      { ...valid, minFps: 29 },
      { ...valid, avgFps: threshold, minFps: 10 },
      { ...valid, avgFps: threshold + 1, minFps: 10 },
      { ...valid, durationMs: 2999 },
      { ...valid, durationMs: 120001 },
      { ...valid, durationMs: 3000.25 },
      { ...valid, durationMs: '3000' },
      { ...valid, durationMs: null },
      { ...valid, threshold: String(threshold) },
      { ...valid, threshold: threshold + 0.5 },
      { ...valid, threshold: null },
      { ...valid, threshold: true },
    ];
    for (const body of invalidBodies) {
      const response = await post(body, { cookie });
      expect(response.statusCode, JSON.stringify(body) + ' => ' + response.body).toBe(400);
    }
    expect(warn).not.toHaveBeenCalled();

    // 过时阈值（合法范围内但非当前设置的整数阈值）静默 204，不写日志也不占冷却
    for (const stale of [threshold - 5, threshold + 5]) {
      const staleBody = { scene: 'town', avgFps: 20, minFps: 10, durationMs: 5000, threshold: stale };
      expect((await post(staleBody, { cookie })).statusCode).toBe(204);
    }
    expect(warn).not.toHaveBeenCalled();

    // 完整 14 个场景白名单全部上报成功，logger.warn 参数严格相等且无身份；冷却 60 秒后可再报
    const scenes = [
      'home', 'town', 'supermarket', 'bank', 'bus_company', 'hair_salon', 'bakery', 'garden',
      'shop', 'boutique', 'english', 'kitchen', 'phone', 'other',
    ];
    const expectedPayloads: { event: string; scene: string; avgFps: number; minFps: number; durationMs: number; threshold: number }[] = [];
    w.setNow(local(20));
    for (const [index, scene] of scenes.entries()) {
      if (index === 0) w.setNow(local(20));
      else if (index === 1) w.setNow(local(20, 1));
      else w.setNow(local(20) + index * 60_000);
      const body = { scene, avgFps: 35.25, minFps: 9, durationMs: index === 0 ? 3000 : 4500, threshold };
      const response = await post(body, { cookie });
      expect(response.statusCode, response.body).toBe(204);
      expectedPayloads.push({ event: 'low_fps', ...body });
      expect(lowFpsCalls()).toEqual(expectedArgs(expectedPayloads));

      // 冷却期内重复告警（同场景与跨场景）均静默 204
      const callsBeforeRepeat = warn.mock.calls.length;
      expect((await post(body, { cookie })).statusCode).toBe(204);
      expect((await post({ ...body, scene: 'garden' }, { cookie })).statusCode).toBe(204);
      expect(warn.mock.calls).toHaveLength(callsBeforeRepeat);
    }
    for (const call of lowFpsCalls()) {
      expect(call).toHaveLength(2);
      expect(Object.keys((call as unknown[])[0] as Record<string, unknown>).sort())
        .toEqual(['avgFps', 'durationMs', 'event', 'minFps', 'release', 'scene', 'severity', 'threshold']);
    }

    // 冷却是按用户而非全局：普通已登录用户在相同时刻可上报，且边界 minFps=0、durationMs=120000 通过
    const peer = await w.player('fpspeer');
    const peerBody = { scene: 'other', avgFps: threshold - 0.5, minFps: 0, durationMs: 120000, threshold };
    expect((await post(valid, { cookie })).statusCode).toBe(204);
    expect((await post(peerBody, { cookie: peer.cookie })).statusCode).toBe(204);
    expectedPayloads.push({ event: 'low_fps', ...peerBody });
    expect(lowFpsCalls()).toEqual(expectedArgs(expectedPayloads));

    // GM 关闭 lowFpsReport 后，即使超过 60 秒冷却也静默 204 且不记录
    const disable = await w.put('/gm/settings', cookie, w.settings({
      values: { ...DEFAULT_GAME_SETTINGS, diagnostics: { ...DEFAULT_GAME_SETTINGS.diagnostics, lowFpsReport: false } },
    }));
    expect(disable.statusCode, disable.body).toBe(200);
    w.setNow(local(20, 16));
    expect((await post(valid, { cookie })).statusCode).toBe(204);
    w.setNow(local(20, 18));
    expect((await post({ ...valid, scene: 'kitchen' }, { cookie })).statusCode).toBe(204);
    expect((await post(peerBody, { cookie: peer.cookie })).statusCode).toBe(204);
    expect(lowFpsCalls()).toEqual(expectedArgs(expectedPayloads));
  } finally {
    warn.mockRestore();
    await w.context().cleanup();
  }
});

it('A-02 低帧 release 旧五字段/合法/非法校验、24.9/25 severity 分界与跨前缀共享冷却', async () => {
  const w = await setup();
  const { cookie } = await w.player('fps-rel-check', 'admin');
  const app = w.context().app;
  const warn = vi.spyOn(app.log, 'warn');
  const threshold = DEFAULT_GAME_SETTINGS.diagnostics.lowFpsThreshold;
  const pRoot = api + '/diagnostics/low-fps';
  const pSub = '/xiaowang/api/v1/diagnostics/low-fps';
  const post = (path: string, body: unknown) => send(app, 'POST', path, body, { cookie });
  const calls = () => warn.mock.calls.filter((c) => c[1] === 'low_fps');
  let now = local(19);
  w.setNow(now);

  try {
    // 1) 五字段旧包仍可用：落 release='unknown'，severity 按 avgFps 推算
    expect((await post(pRoot, { scene: 'kitchen', avgFps: 30, minFps: 12, durationMs: 3000, threshold })).statusCode).toBe(204);
    expect(calls()).toHaveLength(1);
    expect((calls()[0][0] as Record<string, unknown>)).toMatchObject({ event: 'low_fps', release: 'unknown', severity: 'low' });

    // 2) 合法 40 位小写 hex release 透传落日志
    now += 60_000; w.setNow(now);
    const sha = 'b'.repeat(40);
    expect((await post(pRoot, { scene: 'kitchen', avgFps: 30, minFps: 12, durationMs: 3000, threshold, release: sha })).statusCode).toBe(204);
    expect(calls()).toHaveLength(2);
    expect((calls()[1][0] as Record<string, unknown>).release).toBe(sha);

    // 3) 非法 release / 额外身份字段一律 400 且不写日志（每次推进 61s 排除冷却干扰）
    for (const badRel of ['a'.repeat(39), 'A'.repeat(40), 'Unknown', 'b'.repeat(41), '', 'abcd', 123, null, true]) {
      now += 61_000; w.setNow(now);
      const r = await post(pRoot, { scene: 'kitchen', avgFps: 30, minFps: 12, durationMs: 3000, threshold, release: badRel });
      expect(r.statusCode, `release=${String(badRel)} should 400`).toBe(400);
    }
    now += 61_000; w.setNow(now);
    expect((await post(pRoot, { scene: 'kitchen', avgFps: 30, minFps: 12, durationMs: 3000, threshold, userId: 'nope' })).statusCode).toBe(400);
    expect(calls()).toHaveLength(2);

    // 4) 24.9 → severe，25 → low（25 是分类线不触发第二次请求，仍受阈值 40 与冷却约束）
    now += 61_000; w.setNow(now);
    expect((await post(pRoot, { scene: 'home', avgFps: 24.9, minFps: 10, durationMs: 3000, threshold: 40 })).statusCode).toBe(204);
    expect((calls().at(-1)![0] as Record<string, unknown>).severity).toBe('severe');
    now += 61_000; w.setNow(now);
    expect((await post(pRoot, { scene: 'home', avgFps: 25, minFps: 10, durationMs: 3000, threshold: 40 })).statusCode).toBe(204);
    expect((calls().at(-1)![0] as Record<string, unknown>).severity).toBe('low');
    expect(calls()).toHaveLength(4);

    // 5) 跨前缀共享冷却：/api/v1 报了后 /xiaowang/api/v1 60 秒内静默 204 不重复写日志，满 60 秒后正常写
    now += 61_000; w.setNow(now);
    expect((await post(pRoot, { scene: 'town', avgFps: 22, minFps: 8, durationMs: 3000, threshold })).statusCode).toBe(204);
    expect(calls()).toHaveLength(5);
    now += 30_000; w.setNow(now);
    expect((await post(pSub, { scene: 'bank', avgFps: 20, minFps: 8, durationMs: 3000, threshold })).statusCode).toBe(204);
    expect(calls()).toHaveLength(5);
    now += 30_000; w.setNow(now); // 刚好距上次写日志满 60s
    expect((await post(pSub, { scene: 'bank', avgFps: 20, minFps: 8, durationMs: 3000, threshold })).statusCode).toBe(204);
    expect(calls()).toHaveLength(6);

    for (const c of calls()) {
      expect(c).toHaveLength(2);
      const keys = Object.keys(c[0] as Record<string, unknown>);
      for (const k of ['userId', 'ip', 'cookie', 'user', 'session']) expect(keys).not.toContain(k);
    }
  } finally {
    warn.mockRestore();
    await w.context().cleanup();
  }
});
