import { afterEach, describe, expect, it } from 'vitest';
import { DEVICE_ACTIVE_WINDOW_MS } from '../../../shared/protocol.ts';
import { normalizeUsername, passwordProblem, verifyPassword } from '../../src/auth/auth.ts';
import { resetPassword } from '../../src/admin.ts';
import { openDb } from '../../src/db.ts';
import { createTestApp, errorOf, send, sessionCookieOf, type TestApp } from '../helpers.ts';

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

const PASSWORD = 'correct horse battery';
const WIDE = { registerPerHour: 1000, loginPerQuarterHour: 1000, loginFailuresPerQuarterHour: 1000, takeoverPerQuarterHour: 1000 };

async function register(app: TestApp['app'], username = 'alice', password = PASSWORD) {
  const res = await send(app, 'POST', '/api/v1/auth/register', { username, password });
  return { res, cookie: res.statusCode === 201 ? sessionCookieOf(res.headers['set-cookie']) : '' };
}

async function login(app: TestApp['app'], username = 'alice', password = PASSWORD, remember = false, cookie?: string) {
  const res = await send(app, 'POST', '/api/v1/auth/login', { username, password, remember }, { cookie });
  return { res, cookie: res.statusCode === 200 && res.json<{ status: string }>().status === 'ok' ? sessionCookieOf(res.headers['set-cookie']) : '' };
}

describe('用户名和密码的规则', () => {
  it('用户名：标准化后比较，3–24 个字母数字下划线点减号', () => {
    expect(normalizeUsername('  Alice_01 ')).toBe('alice_01');
    expect(normalizeUsername('ＢＯＢ')).toBe('bob'); // 全角字母经 NFKC 变成半角
    expect(normalizeUsername('ab')).toBeNull();
    expect(normalizeUsername('a'.repeat(25))).toBeNull();
    expect(normalizeUsername('has space')).toBeNull();
    expect(normalizeUsername('猫')).toBeNull();
    expect(normalizeUsername(42)).toBeNull();
  });

  it('密码：8–128 个字符，不能只有空格或带控制字符', () => {
    expect(passwordProblem('12345678')).toBeNull();
    expect(passwordProblem('a'.repeat(128))).toBeNull();
    expect(passwordProblem('1234567')).toMatch(/至少 8/);
    expect(passwordProblem('a'.repeat(129))).toMatch(/最多 128/);
    expect(passwordProblem('        ')).toMatch(/空格/);
    expect(passwordProblem('abcdefgh\u0000ij')).toMatch(/控制字符/);
    expect(passwordProblem(undefined)).toMatch(/请输入密码/);
  });
});

describe('注册', () => {
  it('注册是开放的：不需要邀请码；注册成功直接是登录状态，Cookie 是 HttpOnly + SameSite=Lax', async () => {
    ctx = await createTestApp(WIDE);
    const { res, cookie } = await register(ctx.app);
    expect(res.statusCode).toBe(201);
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Path=\//i);
    expect(setCookie).not.toMatch(/Secure/i); // 本地 HTTP：auto 模式不加 Secure
    const session = res.json<{ session: { user: { username: string }; remember: boolean } }>().session;
    expect(session.user.username).toBe('alice');
    expect(session.remember).toBe(false);

    const me = await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie });
    expect(me.statusCode).toBe(200);
    expect(me.json<{ session: { user: { username: string } } }>().session.user.username).toBe('alice');
  });

  it('密码只存 scrypt 哈希，不存明文', async () => {
    ctx = await createTestApp(WIDE);
    await register(ctx.app);
    const db = openDb(ctx.config.dbFile);
    try {
      const row = db.raw.prepare('SELECT password_hash FROM users WHERE username_normalized = ?').get('alice') as { password_hash: string };
      expect(row.password_hash).toMatch(/^scrypt\$32768\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
      expect(row.password_hash).not.toContain(PASSWORD);
      expect(await verifyPassword(PASSWORD, row.password_hash)).toBe(true);
      expect(await verifyPassword(`${PASSWORD}x`, row.password_hash)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('用户名标准化后唯一：Alice 和 alice 是同一个账号', async () => {
    ctx = await createTestApp(WIDE);
    expect((await register(ctx.app, 'Alice')).res.statusCode).toBe(201);
    const again = await register(ctx.app, 'alice');
    expect(again.res.statusCode).toBe(409);
    expect(errorOf(again.res.body).code).toBe('USERNAME_TAKEN');
    expect((await register(ctx.app, 'bob')).res.statusCode).toBe(201);
  });

  it('不合法的用户名、密码和多余字段都拒绝', async () => {
    ctx = await createTestApp(WIDE);
    expect(errorOf((await register(ctx.app, 'ab')).res.body).code).toBe('VALIDATION_FAILED');
    expect(errorOf((await register(ctx.app, 'carol', 'short')).res.body).code).toBe('VALIDATION_FAILED');
    const extra = await send(ctx.app, 'POST', '/api/v1/auth/register', { username: 'dave', password: PASSWORD, role: 'admin' });
    expect(extra.statusCode).toBe(400);
    expect(errorOf(extra.body).code).toBe('VALIDATION_FAILED');
  });

  it('限流：同一个 IP 一小时注册超过次数后拒绝', async () => {
    ctx = await createTestApp({ ...WIDE, registerPerHour: 2 });
    expect((await register(ctx.app, 'user1')).res.statusCode).toBe(201);
    expect((await register(ctx.app, 'user2')).res.statusCode).toBe(201);
    const third = await register(ctx.app, 'user3');
    expect(third.res.statusCode).toBe(429);
    expect(errorOf(third.res.body).code).toBe('RATE_LIMITED');
  });
});

describe('登录和注销', () => {
  it('密码对就登录；记住登录时 Cookie 的有效期更长', async () => {
    ctx = await createTestApp(WIDE);
    const registered = await register(ctx.app);
    // 带着注册时的 Cookie = 同一台设备重新登录，不需要接管确认
    const normal = await login(ctx.app, 'alice', PASSWORD, false, registered.cookie);
    expect(normal.res.statusCode).toBe(200);
    expect(normal.res.json<{ status: string }>().status).toBe('ok');
    const remember = await login(ctx.app, 'alice', PASSWORD, true, normal.cookie);
    const maxAge = (cookie: string): number => Number(/Max-Age=(\d+)/i.exec(String(cookie))?.[1] ?? 0);
    expect(maxAge(String(remember.res.headers['set-cookie']))).toBeGreaterThan(maxAge(String(normal.res.headers['set-cookie'])));
    expect(remember.res.json<{ session: { remember: boolean } }>().session.remember).toBe(true);
  });

  it('密码错、账号不存在：同一个错误，不泄露账号是否存在', async () => {
    ctx = await createTestApp(WIDE);
    await register(ctx.app);
    const wrong = await login(ctx.app, 'alice', 'wrong password!!');
    const unknown = await login(ctx.app, 'nobody', PASSWORD);
    expect(wrong.res.statusCode).toBe(401);
    expect(unknown.res.statusCode).toBe(401);
    expect(errorOf(wrong.res.body)).toEqual(errorOf(unknown.res.body));
    expect(errorOf(wrong.res.body).code).toBe('INVALID_CREDENTIALS');
  });

  it('同一个用户名连续失败太多次会被限流', async () => {
    ctx = await createTestApp({ ...WIDE, loginFailuresPerQuarterHour: 2 });
    await register(ctx.app);
    expect((await login(ctx.app, 'alice', 'bad password 1')).res.statusCode).toBe(401);
    expect((await login(ctx.app, 'alice', 'bad password 2')).res.statusCode).toBe(401);
    const third = await login(ctx.app, 'alice', 'bad password 3');
    expect(third.res.statusCode).toBe(429);
    expect(errorOf(third.res.body).code).toBe('RATE_LIMITED');
    // 密码是对的也进不去：限流按用户名算
    expect((await login(ctx.app, 'alice', PASSWORD)).res.statusCode).toBe(429);
  });

  it('注销：会话立即失效，Cookie 被清掉', async () => {
    ctx = await createTestApp(WIDE);
    const { cookie } = await register(ctx.app);
    const out = await send(ctx.app, 'POST', '/api/v1/auth/logout', undefined, { cookie });
    expect(out.statusCode).toBe(204);
    expect(String(out.headers['set-cookie'])).toMatch(/dt_session=;/);
    const after = await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual({ session: null, revoked: true, serverTimeMs: expect.any(Number) });
    // 没有 Cookie 时注销也成功（幂等）
    expect((await send(ctx.app, 'POST', '/api/v1/auth/logout')).statusCode).toBe(204);
  });

  it('没有 Cookie、Cookie 无效、已过期：/auth/session 都是 200 + session: null（不是 401、不是 500）', async () => {
    ctx = await createTestApp(WIDE);
    expect((await send(ctx.app, 'GET', '/api/v1/auth/session')).json()).toEqual({ session: null, revoked: false, serverTimeMs: expect.any(Number) });
    expect((await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie: 'dt_session=not-a-real-token-value' })).json()).toEqual({ session: null, revoked: false, serverTimeMs: expect.any(Number) });
    const { cookie } = await register(ctx.app);
    const db = openDb(ctx.config.dbFile);
    db.raw.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    db.close();
    const expired = await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie });
    expect(expired.statusCode).toBe(200);
    expect(expired.json()).toEqual({ session: null, revoked: false, serverTimeMs: expect.any(Number) });
  });

  it('登录接口同样受 CSRF 保护', async () => {
    ctx = await createTestApp(WIDE);
    await register(ctx.app);
    const noHeader = await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'alice', password: PASSWORD } });
    expect(noHeader.statusCode).toBe(403);
    const evil = await send(ctx.app, 'POST', '/api/v1/auth/login', { username: 'alice', password: PASSWORD }, { headers: { origin: 'https://evil.example' } });
    expect(evil.statusCode).toBe(403);
    expect(errorOf(evil.body).code).toBe('CSRF_FAILED');
  });

  it('会话续期同步更新 HttpOnly Cookie 的有效期', async () => {
    ctx = await createTestApp(WIDE);
    const { cookie } = await register(ctx.app);
    const before = new Date(Date.now() + 60_000).toISOString();
    const db = openDb(ctx.config.dbFile);
    db.raw.prepare('UPDATE sessions SET expires_at = ?').run(before);
    db.close();
    const renewed = await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie });
    expect((renewed.json() as { session: { expiresAt: string } }).session.expiresAt > before).toBe(true);
    const header = String(renewed.headers['set-cookie']);
    expect(header).toContain(cookie);
    expect(header).toContain(`Max-Age=${Math.floor(ctx.config.sessionTtlMs / 1000)}`);
    expect(header).toContain('HttpOnly');
    const next = await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie });
    expect(next.headers['set-cookie']).toBeUndefined();
  });

  it('反代后面（信任回环代理 + X-Forwarded-Proto: https）：Cookie 带 Secure', async () => {
    ctx = await createTestApp({ ...WIDE, trustProxy: 'loopback' });
    const res = await send(ctx.app, 'POST', '/api/v1/auth/register', { username: 'alice', password: PASSWORD }, { headers: { 'x-forwarded-proto': 'https' } });
    expect(res.statusCode).toBe(201);
    expect(String(res.headers['set-cookie'])).toMatch(/Secure/i);
  });

  it('服务器重启后会话还在（存在数据库里，不是内存）', async () => {
    ctx = await createTestApp(WIDE);
    const { cookie } = await register(ctx.app);
    ctx = await ctx.reopen();
    const me = await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie });
    expect(me.statusCode).toBe(200);
  });
});

describe('多设备在线、按角色互踢与设备列表管理', () => {
  it('同一账号允许多个设备同时登录在线，互不踢掉账号', async () => {
    ctx = await createTestApp(WIDE);
    const deviceA = await register(ctx.app);
    const deviceB = await login(ctx.app, 'alice', PASSWORD, true);
    expect(deviceB.res.statusCode).toBe(200);
    expect(deviceB.res.json<{ status: string }>().status).toBe('ok');
    expect(deviceB.cookie).toBeTruthy();

    // 两个设备的会话都同时有效
    const a = await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie: deviceA.cookie });
    const b = await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie: deviceB.cookie });
    expect(a.json<{ session: unknown; revoked: boolean }>().session).not.toBeNull();
    expect(b.json<{ session: unknown; revoked: boolean }>().session).not.toBeNull();
    expect(b.json<{ session: { remember: boolean } }>().session.remember).toBe(true);
  });

  it('同一账号下允许不同角色同时在线，打开同一角色才提示接管并踢出旧设备的该角色（旧设备账号不断线）', async () => {
    ctx = await createTestApp(WIDE);
    const deviceA = await register(ctx.app);
    const deviceB = await login(ctx.app, 'alice', PASSWORD, true);

    // A 玩 c1，B 玩 c2：同时在线互不打扰
    expect((await send(ctx.app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c1' }, { cookie: deviceA.cookie })).json()).toEqual({ status: 'ok', characterId: 'c1' });
    expect((await send(ctx.app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c2' }, { cookie: deviceB.cookie })).json()).toEqual({ status: 'ok', characterId: 'c2' });
    expect((await send(ctx.app, 'GET', '/api/v1/auth/session?characterId=c1', undefined, { cookie: deviceA.cookie })).json()).toMatchObject({ characterKicked: false });
    expect((await send(ctx.app, 'GET', '/api/v1/auth/session?characterId=c2', undefined, { cookie: deviceB.cookie })).json()).toMatchObject({ characterKicked: false });

    // B 想打开 c1：不传 takeover 时提示接管，不直接踢掉 A
    const attempt = await send(ctx.app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c1' }, { cookie: deviceB.cookie });
    expect(attempt.statusCode).toBe(200);
    expect(attempt.json()).toMatchObject({ status: 'takeover_required', characterId: 'c1' });
    expect((await send(ctx.app, 'GET', '/api/v1/auth/session?characterId=c1', undefined, { cookie: deviceA.cookie })).json()).toMatchObject({ characterKicked: false });

    // B 确认接管 c1
    const taken = await send(ctx.app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c1', takeover: true }, { cookie: deviceB.cookie });
    expect(taken.statusCode).toBe(200);
    expect(taken.json()).toEqual({ status: 'ok', characterId: 'c1' });

    // A 检测到 c1 被踢出，但 A 的账号会话仍然有效（没有被撤销登录）
    const checkA = await send(ctx.app, 'GET', '/api/v1/auth/session?characterId=c1', undefined, { cookie: deviceA.cookie });
    expect(checkA.statusCode).toBe(200);
    expect(checkA.json()).toMatchObject({ revoked: false, characterKicked: true });
    expect(checkA.json<{ session: unknown }>().session).not.toBeNull();
  });

  it('设备列表展示在线设备与正在游玩的角色；可单独注销其他设备或当前设备', async () => {
    ctx = await createTestApp(WIDE);
    const deviceA = await register(ctx.app);
    const deviceB = await login(ctx.app, 'alice', PASSWORD, true);
    await send(ctx.app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c1' }, { cookie: deviceA.cookie });
    await send(ctx.app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c2' }, { cookie: deviceB.cookie });

    const listOnB = await send(ctx.app, 'GET', '/api/v1/auth/devices', undefined, { cookie: deviceB.cookie });
    expect(listOnB.statusCode).toBe(200);
    const devices = listOnB.json<{ devices: Array<{ deviceId: string; current: boolean; remember: boolean; activeCharacters: Array<{ characterId: string }> }> }>().devices;
    expect(devices).toHaveLength(2);
    const remote = devices.find((d) => !d.current)!;
    const current = devices.find((d) => d.current)!;
    expect(current.remember).toBe(true);
    expect(current.activeCharacters.map((c) => c.characterId)).toEqual(['c2']);
    expect(remote.activeCharacters.map((c) => c.characterId)).toEqual(['c1']);

    // 在 B 上注销 A：只有 A 失效，B 仍保持在线
    const del = await send(ctx.app, 'DELETE', `/api/v1/auth/devices/${remote.deviceId}`, undefined, { cookie: deviceB.cookie });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ revoked: true, isCurrent: false });

    const afterA = await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie: deviceA.cookie });
    expect(afterA.json()).toEqual({ session: null, revoked: true, serverTimeMs: expect.any(Number) });
    const afterB = await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie: deviceB.cookie });
    expect(afterB.json<{ session: unknown; revoked: boolean }>().session).not.toBeNull();
    expect(afterB.json<{ revoked: boolean }>().revoked).toBe(false);
  });

  it('同一台设备重新登录：旧 Cookie 立刻作废，不会留下重复设备记录', async () => {
    ctx = await createTestApp(WIDE);
    const first = await register(ctx.app);
    const second = await login(ctx.app, 'alice', PASSWORD, false, first.cookie);
    expect(second.res.json<{ status: string }>().status).toBe('ok');
    expect((await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie: first.cookie })).json()).toEqual({ session: null, revoked: true, serverTimeMs: expect.any(Number) });
    expect((await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie: second.cookie })).statusCode).toBe(200);
    const list = await send(ctx.app, 'GET', '/api/v1/auth/devices', undefined, { cookie: second.cookie });
    expect(list.json<{ devices: unknown[] }>().devices).toHaveLength(1);
  });

  it('非活跃设备/角色不阻塞认领；设备列表展示 active 与 character_writer_sessions 角色；注销设备释放其角色写入权', async () => {
    ctx = await createTestApp(WIDE);
    const deviceA = await register(ctx.app);
    const deviceB = await login(ctx.app, 'alice', PASSWORD, false);

    // 1) deviceA 认领 c1 但将其 last_seen_at 置为过期：deviceB 直接认领不弹 takeover
    expect((await send(ctx.app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c1' }, { cookie: deviceA.cookie })).json()).toEqual({ status: 'ok', characterId: 'c1' });
    const db = openDb(ctx.config.dbFile);
    try {
      const staleIso = new Date(Date.now() - DEVICE_ACTIVE_WINDOW_MS - 10_000).toISOString();
      db.raw.prepare('UPDATE character_sessions SET last_seen_at = ? WHERE character_id = ?').run(staleIso, 'c1');
      db.raw.prepare('UPDATE sessions SET last_seen_at = ? WHERE remember = 0 AND token_hash IN (SELECT session_token_hash FROM character_sessions WHERE character_id = ?)').run(staleIso, 'c1');
    } finally {
      db.close();
    }
    const claimB = await send(ctx.app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c1' }, { cookie: deviceB.cookie });
    expect(claimB.statusCode).toBe(200);
    expect(claimB.json()).toEqual({ status: 'ok', characterId: 'c1' });

    // 2) deviceA 打开真实游玩角色 c_play：listDevices 展示 activeCharacters 与 active 状态，注销后立即释放 writer 会话
    const created = await send(ctx.app, 'POST', '/api/v1/characters', {
      characterId: 'c_play',
      nickname: '小测试',
      appearance: { skin: 'peach', eyes: 'violet' },
      pet: { kind: 'cat', name: '咪咪' },
    }, { cookie: deviceA.cookie });
    expect(created.statusCode).toBe(200);
    const opened = await send(ctx.app, 'POST', '/api/v1/characters/c_play/open', { sessionId: 'sess_dev_a_001' }, { cookie: deviceA.cookie });
    expect(opened.statusCode).toBe(200);

    const listRes = await send(ctx.app, 'GET', '/api/v1/auth/devices', undefined, { cookie: deviceB.cookie });
    const devices = listRes.json<{ devices: Array<{ deviceId: string; current: boolean; active: boolean; activeCharacters: Array<{ characterId: string }> }> }>().devices;
    const remoteA = devices.find((d) => !d.current)!;
    expect(remoteA.active).toBe(true);
    expect(remoteA.activeCharacters.map((c) => c.characterId)).toContain('c_play');

    expect((await send(ctx.app, 'DELETE', `/api/v1/auth/devices/${remoteA.deviceId}`, undefined, { cookie: deviceB.cookie })).statusCode).toBe(200);
    const reopenedByB = await send(ctx.app, 'POST', '/api/v1/characters/c_play/open', { sessionId: 'sess_dev_b_001' }, { cookie: deviceB.cookie });
    expect(reopenedByB.statusCode).toBe(200);
  });
});

describe('管理员重置密码', () => {
  it('旧密码失效、新密码可用，全部会话被吊销', async () => {
    ctx = await createTestApp(WIDE);
    const deviceA = await register(ctx.app);
    const db = openDb(ctx.config.dbFile);
    const result = await resetPassword(db, 'Alice', 'brand new password');
    db.close();
    expect(result).toMatchObject({ username: 'alice', revoked: 1 });
    expect((await send(ctx.app, 'GET', '/api/v1/auth/session', undefined, { cookie: deviceA.cookie })).json()).toEqual({ session: null, revoked: true, serverTimeMs: expect.any(Number) });
    expect((await login(ctx.app, 'alice', PASSWORD)).res.statusCode).toBe(401);
    // 旧设备用旧密码重新登录成功后，它的旧会话也已经作废：这里登录成功拿到的是新会话
    expect((await login(ctx.app, 'alice', 'brand new password')).res.statusCode).toBe(200);
  });

  it('账号不存在、密码不合规则时报错，不改任何东西', async () => {
    ctx = await createTestApp(WIDE);
    const db = openDb(ctx.config.dbFile);
    let registered: Awaited<ReturnType<typeof register>>;
    try {
      await expect(resetPassword(db, 'nobody', PASSWORD)).rejects.toThrow(/没有这个账号/);
      registered = await register(ctx.app);
      await expect(resetPassword(db, 'alice', 'short')).rejects.toThrow(/至少 8/);
    } finally {
      db.close();
    }
    // 密码没有变：带着原来的 Cookie 在同一台设备上登录成功
    const { res, cookie } = await login(ctx.app, 'alice', PASSWORD, false, registered.cookie);
    expect(res.json<{ status: string }>().status).toBe('ok');
    expect(cookie).toBeTruthy();
  });
});
