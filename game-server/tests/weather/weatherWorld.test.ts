/**
 * 50 号 §7.3、§8：天气仙女的祈愿和户外环境记录（服务端权威）。全部走真实接口（app.inject），时钟注入，不等真实时间。
 * 断言的是状态：每天最多 2 次、30 分钟到期、跨午夜不延长、提前结束不退次数、重试不重复扣、两台设备同时点只成功一次、
 * 环境记录只往前不回滚、角色删除后清干净。另外覆盖端到端测试用的天气夹具（WEATHER_UPSTREAM=fixture）。
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { WeatherDto, WeatherWorldStateDto } from '../../../shared/protocol.ts';
import type { ListCharactersResult } from '../../../shared/save/playProtocol.ts';
import { WEATHER_ENVIRONMENT_CITY_LIMIT, WEATHER_WISH_DURATION_MS, WEATHER_WISH_PER_DAY, townDayKey } from '../../../shared/weather/weatherWish.ts';
import { buildApp } from '../../src/app.ts';
import type { WeatherServiceOptions } from '../../src/weather/weather.ts';
import { LATEST_DB_VERSION, openDb, type Db } from '../../src/db.ts';
import { loadConfig } from '../../src/config.ts';
import { createTestApp, errorOf, send, sessionCookieOf, type InjectResult } from '../helpers.ts';
import { createBody } from '../characterFixture.ts';

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

let seq = 0;
const rid = (): string => `ww_${(++seq).toString(36).padStart(8, '0')}`;
/** 小镇当地 2026-12-09（Asia/Shanghai）HH:mm:ss 的 UTC 毫秒 */
const local = (h: number, m: number, dayOffset = 0, sec = 0): number => Date.UTC(2026, 11, 9 + dayOffset, h - 8, m, sec);
const MINUTE = 60_000;

interface World {
  readonly app: FastifyInstance;
  readonly cookie: string;
  readonly db: Db;
  clock(): number;
  setClock(ms: number): void;
  restart(): Promise<void>;
  state(characterId?: string, cookie?: string): Promise<{ status: number; body: WeatherWorldStateDto | null; code: string | null; details: Record<string, unknown> | null }>;
  wish(body: Record<string, unknown>, characterId?: string, cookie?: string): Promise<{ status: number; body: WeatherWorldStateDto | null; code: string | null; details: Record<string, unknown> | null }>;
  end(commandId: string, characterId?: string, who?: string): Promise<{ status: number; body: WeatherWorldStateDto | null; code: string | null }>;
  env(body: Record<string, unknown>, characterId?: string): Promise<{ status: number; body: Record<string, unknown> | null; code: string | null }>;
  addCharacter(characterId: string, cookie?: string): Promise<void>;
}

function parse(res: InjectResult): { status: number; body: WeatherWorldStateDto | null; code: string | null; details: Record<string, unknown> | null } {
  if (res.statusCode === 200) return { status: 200, body: res.json<WeatherWorldStateDto>(), code: null, details: null };
  const err = errorOf(res.json());
  return { status: res.statusCode, body: null, code: err.code, details: err.details ?? null };
}

async function setup(): Promise<World> {
  const base = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 });
  await base.app.close();
  let clockMs = local(10, 0);
  let db = openDb(base.config.dbFile);
  // 上游关着：这些用例只关心祈愿和环境记录，不去连真实天气
  const weather: WeatherServiceOptions = { upstreamEnabled: false };
  let app = await buildApp({ config: base.config, db, nowMs: () => clockMs, weatherOptions: weather });
  await app.ready();
  apps.push(app);
  const reg = await send(app, 'POST', '/api/v1/auth/register', { username: `ww_user_${(++seq).toString(36)}`, password: 'correct horse battery' });
  expect(reg.statusCode).toBe(201);
  const cookie = sessionCookieOf(reg.headers['set-cookie']);
  const created = await send(app, 'POST', '/api/v1/characters', createBody('c1'), { cookie });
  expect(created.statusCode).toBe(200);
  const as = (characterId?: string, who?: string) => ({ characterId: characterId ?? 'c1', cookie: who ?? cookie });
  return {
    get app() {
      return app;
    },
    cookie,
    get db() {
      return db;
    },
    clock: () => clockMs,
    setClock: (ms) => {
      clockMs = ms;
    },
    restart: async () => {
      await app.close();
      apps.splice(apps.indexOf(app), 1);
      db = openDb(base.config.dbFile);
      app = await buildApp({ config: base.config, db, nowMs: () => clockMs, weatherOptions: weather });
      await app.ready();
      apps.push(app);
    },
    state: async (characterId, who) => {
      const c = as(characterId, who);
      return parse(await send(app, 'GET', `/api/v1/saves/${c.characterId}/weather-world`, undefined, { cookie: c.cookie }));
    },
    wish: async (body, characterId, who) => {
      const c = as(characterId, who);
      return parse(await send(app, 'POST', `/api/v1/saves/${c.characterId}/weather-world/wish`, body, { cookie: c.cookie }));
    },
    end: async (commandId, characterId, who) => {
      const c = as(characterId, who);
      return parse(await send(app, 'POST', `/api/v1/saves/${c.characterId}/weather-world/wish/end`, { commandId }, { cookie: c.cookie }));
    },
    env: async (body, characterId) => {
      const res = await send(app, 'PUT', `/api/v1/saves/${as(characterId).characterId}/weather-world/environment`, body, { cookie: as(characterId).cookie });
      return res.statusCode === 200 ? { status: 200, body: res.json<Record<string, unknown>>(), code: null } : { status: res.statusCode, body: null, code: errorOf(res.json()).code };
    },
    addCharacter: async (characterId, who) => {
      const res = await send(app, 'POST', '/api/v1/characters', createBody(characterId), { cookie: who ?? cookie });
      expect(res.statusCode).toBe(200);
    },
  };
}

describe('服务端入口用 Node 直接加载（不编译）', () => {
  it('shared 里被服务端运行时用到的文件都能被 Node 加载：除类型以外不 import 别的 shared 文件（./x.js 在磁盘上不存在）', () => {
    // 正式入口是 `node src/main.ts`（Node 自己去掉类型），和 vitest 的解析不一样：
    // shared/*.ts 里如果有 `import { x } from './y.js'`，vitest 能跑，正式启动却会 ERR_MODULE_NOT_FOUND
    const serverRoot = fileURLToPath(new URL('../..', import.meta.url));
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', "const m = await import('./src/app.ts'); const w = await import('./src/weather/weatherWorld.ts'); const f = await import('../shared/weather/weatherWish.ts'); if (typeof f.townDayKey !== 'function' || typeof m.buildApp !== 'function' || typeof w.WeatherWorldService !== 'function') process.exit(3); console.log('loaded')"],
      { cwd: serverRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(out.trim()).toBe('loaded');
  });
});

describe('50 号 §8：天气祈愿的次数、有效期和幂等', () => {
  it('一开始：今天 0 次、每天 2 次、没有进行中的祈愿、没有环境记录；迁移版本到了 9', async () => {
    const w = await setup();
    expect(w.db.version).toBe(LATEST_DB_VERSION);
    expect(LATEST_DB_VERSION).toBeGreaterThanOrEqual(9);
    const s = await w.state();
    expect(s.status).toBe(200);
    // 测试默认关着上游：真实天气没有，但这个接口照样 200（游戏环境当「不知道」，不是一次失败的请求）
    expect(s.body).toMatchObject({ usedToday: 0, perDay: WEATHER_WISH_PER_DAY, wishDurationMs: WEATHER_WISH_DURATION_MS, wish: null, environments: [], real: null, realUnavailable: true, pending: false });
    expect(s.body!.dayKey).toBe(townDayKey(w.clock()));
    expect(s.body!.dayKey).toBe('2026-12-09');
    expect(s.body!.serverTimeMs).toBe(w.clock());
  });

  it('祈愿一次：进行中、30 分钟后到期、今天用掉 1 次；到期以后状态里不再有它，次数不退', async () => {
    const w = await setup();
    const first = await w.wish({ commandId: rid(), phenomenon: 'rain', intensity: 2 });
    expect(first.status).toBe(200);
    expect(first.body!.wish).toMatchObject({ phenomenon: 'rain', intensity: 2, startedAt: w.clock(), expiresAt: w.clock() + 30 * MINUTE });
    expect(first.body!.usedToday).toBe(1);

    w.setClock(w.clock() + 29 * MINUTE);
    expect((await w.state()).body!.wish?.wishId).toBe(first.body!.wish!.wishId);
    w.setClock(w.clock() + MINUTE);
    const after = await w.state();
    expect(after.body!.wish).toBeNull();
    expect(after.body!.usedToday, '到期不退次数').toBe(1);
  });

  it('上一次还在生效：不带 replace 被拒绝（409 WEATHER_WISH_ACTIVE）；明确替换再消耗 1 次，旧的那条结束', async () => {
    const w = await setup();
    const first = (await w.wish({ commandId: rid(), phenomenon: 'snow', intensity: 3 })).body!;
    const blocked = await w.wish({ commandId: rid(), phenomenon: 'clear', intensity: 0 });
    expect(blocked.status).toBe(409);
    expect(blocked.code).toBe('WEATHER_WISH_ACTIVE');
    expect(blocked.details).toMatchObject({ wish: { wishId: first.wish!.wishId } });
    expect((await w.state()).body!.usedToday).toBe(1);

    const replaced = await w.wish({ commandId: rid(), phenomenon: 'clear', intensity: 0, replace: true });
    expect(replaced.status).toBe(200);
    expect(replaced.body!.usedToday).toBe(2);
    expect(replaced.body!.wish).toMatchObject({ phenomenon: 'clear', intensity: 0, startedAt: w.clock() });
    expect(replaced.body!.wish!.wishId).not.toBe(first.wish!.wishId);
    const rows = w.db.raw.prepare("SELECT wish_id, ended_at FROM weather_wishes WHERE user_id = (SELECT id FROM users LIMIT 1) ORDER BY started_at").all() as { wish_id: string; ended_at: number | null }[];
    expect(rows.find((r) => r.wish_id === first.wish!.wishId)!.ended_at).toBe(w.clock());
  });

  it('每天 2 次：第 3 次被拒绝（409 WEATHER_WISH_LIMIT）；提前结束不退次数；第二天次数重置', async () => {
    const w = await setup();
    expect((await w.wish({ commandId: rid(), phenomenon: 'rain', intensity: 1 })).status).toBe(200);
    expect((await w.end(rid())).body!.wish).toBeNull();
    expect((await w.wish({ commandId: rid(), phenomenon: 'fog', intensity: 1 })).body!.usedToday).toBe(2);
    const third = await w.wish({ commandId: rid(), phenomenon: 'rain', intensity: 1, replace: true });
    expect(third.status).toBe(409);
    expect(third.code).toBe('WEATHER_WISH_LIMIT');
    expect(third.details).toMatchObject({ usedToday: 2, perDay: 2 });

    // 还在同一天稍晚：依然不行
    w.setClock(local(22, 0));
    expect((await w.wish({ commandId: rid(), phenomenon: 'rain', intensity: 1 })).status).toBe(409);
    // 第二天（小镇日界）：次数重来，日期键变了
    w.setClock(local(0, 5, 1));
    const nextDay = await w.wish({ commandId: rid(), phenomenon: 'rain', intensity: 1, replace: true });
    expect(nextDay.status).toBe(200);
    expect(nextDay.body!.usedToday).toBe(1);
    expect(nextDay.body!.dayKey).toBe('2026-12-10');
  });

  it('跨午夜：23:50 祈愿，00:20 才到期；午夜只重置次数，不截断也不延长进行中的那一条', async () => {
    const w = await setup();
    w.setClock(local(23, 50));
    const late = (await w.wish({ commandId: rid(), phenomenon: 'snow', intensity: 2 })).body!;
    expect(late.dayKey).toBe('2026-12-09');
    w.setClock(local(0, 10, 1));
    const middle = await w.state();
    expect(middle.body!.dayKey).toBe('2026-12-10');
    expect(middle.body!.usedToday).toBe(0);
    expect(middle.body!.wish).toMatchObject({ wishId: late.wish!.wishId, expiresAt: late.wish!.expiresAt });
    // 新的一天可以先结束旧的再祈愿（旧的还在，不带 replace 仍然拒绝）
    expect((await w.wish({ commandId: rid(), phenomenon: 'clear', intensity: 0 })).code).toBe('WEATHER_WISH_ACTIVE');
    const replaced = await w.wish({ commandId: rid(), phenomenon: 'clear', intensity: 0, replace: true });
    expect(replaced.body!.usedToday).toBe(1);
    // 新的那条从 00:10 开始，到 00:40
    expect(replaced.body!.wish).toMatchObject({ startedAt: local(0, 10, 1), expiresAt: local(0, 10, 1) + 30 * MINUTE });
  });

  it('同一个 commandId 重试：参数一样返回同一结果、不再扣次数；参数不一样 409 REQUEST_ID_REUSED；结束也是幂等的', async () => {
    const w = await setup();
    const commandId = rid();
    const body = { commandId, phenomenon: 'snow', intensity: 1 };
    const one = await w.wish(body);
    const two = await w.wish(body);
    expect(two.status).toBe(200);
    expect(two.body!.usedToday).toBe(1);
    expect(two.body!.wish!.wishId).toBe(one.body!.wish!.wishId);
    const clash = await w.wish({ ...body, intensity: 3 });
    expect(clash.status).toBe(409);
    expect(clash.code).toBe('REQUEST_ID_REUSED');
    expect((await w.state()).body!.usedToday).toBe(1);

    const endId = rid();
    expect((await w.end(endId)).body!.wish).toBeNull();
    expect((await w.end(endId)).status).toBe(200);
    expect((await w.end(rid())).status, '没有进行中的祈愿：结束也不报错').toBe(200);
  });

  it('只能祈愿 9 项里的一项：雨夹雪、强度 0 的雨、乱写的现象、缺 commandId 都是 400', async () => {
    const w = await setup();
    for (const bad of [
      { phenomenon: 'sleet', intensity: 1 },
      { phenomenon: 'rain', intensity: 0 },
      { phenomenon: 'rain', intensity: 4 },
      { phenomenon: 'hail', intensity: 1 },
      { phenomenon: 'clear', intensity: 2 },
      { phenomenon: 'snow', intensity: 1.5 },
      { phenomenon: 'unknown', intensity: 0 },
    ]) {
      const res = await w.wish({ commandId: rid(), ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    expect((await w.wish({ phenomenon: 'rain', intensity: 1 })).status).toBe(400);
    expect((await w.state()).body!.usedToday).toBe(0);
  });

  it('两台设备同时点：只有一台成功，另一台看到 WEATHER_WISH_ACTIVE，次数只扣 1', async () => {
    const w = await setup();
    const [a, b] = await Promise.all([w.wish({ commandId: rid(), phenomenon: 'rain', intensity: 2 }), w.wish({ commandId: rid(), phenomenon: 'snow', intensity: 1 })]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const failed = a.status === 409 ? a : b;
    expect(failed.code).toBe('WEATHER_WISH_ACTIVE');
    const s = await w.state();
    expect(s.body!.usedToday).toBe(1);
    const open = w.db.raw.prepare("SELECT COUNT(*) AS n FROM weather_wishes WHERE ended_at IS NULL").get() as { n: number };
    expect(open.n).toBe(1);
  });

  it('只能是自己的角色：写别人 / 不存在的角色都是 404，没登录 401；读别人的角色只得到一份空状态，不透露任何数据；角色之间次数互不影响', async () => {
    const w = await setup();
    await w.addCharacter('c2');
    await w.wish({ commandId: rid(), phenomenon: 'snow', intensity: 3 }, 'c2');
    await w.env({ cityKey: '上海', snow: 9, wet: 9, puddle: 0, updatedAt: w.clock() }, 'c2');
    const reg = await send(w.app, 'POST', '/api/v1/auth/register', { username: `ww_other_${(++seq).toString(36)}`, password: 'correct horse battery' });
    const other = sessionCookieOf(reg.headers['set-cookie']);
    // 别人：不能替它祈愿、不能改它的环境
    expect((await w.wish({ commandId: rid(), phenomenon: 'rain', intensity: 1 }, 'c2', other)).status).toBe(404);
    const foreignEnv = await send(w.app, 'PUT', '/api/v1/saves/c2/weather-world/environment', { cityKey: '上海', snow: 1, wet: 1, puddle: 0, updatedAt: w.clock() }, { cookie: other });
    expect(foreignEnv.statusCode).toBe(404);
    // 读状态永远 200：别人读它、读一个不存在的角色，得到的都是同一份空状态（所以看不出它存不存在）
    const stranger = await w.state('c2', other);
    expect(stranger.status).toBe(200);
    expect(stranger.body).toMatchObject({ pending: true, usedToday: 0, wish: null, environments: [], real: null, realUnavailable: true });
    const missing = await w.state('nope');
    expect(missing.status).toBe(200);
    expect(missing.body).toEqual({ ...stranger.body, serverTimeMs: missing.body!.serverTimeMs });
    expect((await w.wish({ commandId: rid(), phenomenon: 'rain', intensity: 1 }, 'nope')).status).toBe(404);
    expect((await w.env({ cityKey: '上海', snow: 1, wet: 1, puddle: 0, updatedAt: w.clock() }, 'nope')).status).toBe(404);
    const anon = await send(w.app, 'GET', '/api/v1/saves/c1/weather-world');
    expect(anon.statusCode).toBe(401);
    // 自己看自己的 c2：祈愿和环境都在；c1 的次数不受 c2 影响
    const mine = await w.state('c2');
    expect(mine.body).toMatchObject({ pending: false, usedToday: 1, environments: [{ cityKey: '上海', snow: 9 }] });
    expect(mine.body!.wish?.phenomenon).toBe('snow');
    expect((await w.state()).body!.usedToday).toBe(0);
  });

  it('服务重启（同一个数据库文件）：进行中的祈愿、今天的次数和环境记录都还在', async () => {
    const w = await setup();
    const commandId = rid();
    const wish = (await w.wish({ commandId, phenomenon: 'snow', intensity: 2 })).body!;
    await w.env({ cityKey: '上海', snow: 12.5, wet: 40, puddle: 3, updatedAt: w.clock() - 1000, lastCondition: { phenomenon: 'snow', intensity: 2 }, lastTemperatureC: -1 });
    await w.restart();
    const s = await w.state();
    expect(s.body!.wish).toEqual(wish.wish);
    expect(s.body!.usedToday).toBe(1);
    expect(s.body!.environments).toEqual([
      { cityKey: '上海', snow: 12.5, wet: 40, puddle: 3, updatedAt: w.clock() - 1000, lastCondition: { phenomenon: 'snow', intensity: 2 }, lastTemperatureC: -1 },
    ]);
    // 重启以后同一个 commandId 重试仍然不重复扣
    const again = await w.wish({ commandId, phenomenon: 'snow', intensity: 2 });
    expect(again.status).toBe(200);
    expect(again.body!.usedToday).toBe(1);
    expect(again.body!.wish!.wishId).toBe(wish.wish!.wishId);
  });
});

describe('50 号 §7.3：环境记录（雪 / 湿 / 积水）只往前', () => {
  it('报一份就收一份；时间更旧的不收、原值不变；数值夹到 0..100，积水不超过湿润', async () => {
    const w = await setup();
    const t = w.clock() - 60_000;
    const first = await w.env({ cityKey: '上海', snow: 150, wet: 20, puddle: 90, updatedAt: t });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ accepted: true, updatedAt: t, serverTimeMs: w.clock() });
    let s = await w.state();
    expect(s.body!.environments).toEqual([{ cityKey: '上海', snow: 100, wet: 20, puddle: 20, updatedAt: t, lastCondition: null, lastTemperatureC: null }]);

    const older = await w.env({ cityKey: '上海', snow: 0, wet: 0, puddle: 0, updatedAt: t - 1000 });
    expect(older.body).toMatchObject({ accepted: false, updatedAt: t });
    const same = await w.env({ cityKey: '上海', snow: 0, wet: 0, puddle: 0, updatedAt: t });
    expect(same.body).toMatchObject({ accepted: false, updatedAt: t });
    s = await w.state();
    expect(s.body!.environments[0]).toMatchObject({ snow: 100, updatedAt: t });

    const newer = await w.env({ cityKey: '上海', snow: -5, wet: 30, puddle: 10, updatedAt: t + 30_000, lastCondition: { phenomenon: 'clear', intensity: 0 }, lastTemperatureC: 4 });
    expect(newer.body).toMatchObject({ accepted: true, updatedAt: t + 30_000 });
    s = await w.state();
    expect(s.body!.environments[0]).toMatchObject({ snow: 0, wet: 30, puddle: 10, lastCondition: { phenomenon: 'clear', intensity: 0 }, lastTemperatureC: 4 });
  });

  it('客户端的钟快太多就按服务端的现在算；不知道城市、缺时刻、不是自己的角色都不收', async () => {
    const w = await setup();
    const future = await w.env({ cityKey: '上海', snow: 1, wet: 1, puddle: 0, updatedAt: w.clock() + 60 * MINUTE });
    expect(future.body).toMatchObject({ accepted: true, updatedAt: w.clock() + 5 * MINUTE });
    expect((await w.env({ cityKey: '  ', snow: 1, wet: 1, puddle: 0, updatedAt: w.clock() })).status).toBe(400);
    expect((await w.env({ cityKey: '上海', snow: 1, wet: 1, puddle: 0 })).status).toBe(400);
    expect((await w.env({ cityKey: 'x'.repeat(80), snow: 1, wet: 1, puddle: 0, updatedAt: w.clock() })).status).toBe(400);
    expect((await w.env({ cityKey: '上海', snow: 1, wet: 1, puddle: 0, updatedAt: w.clock() }, 'nope')).status).toBe(404);
  });

  it(`一座城市一份，最多留 ${WEATHER_ENVIRONMENT_CITY_LIMIT} 座：最久没更新的先扔`, async () => {
    const w = await setup();
    const t = w.clock() - 10 * MINUTE;
    for (const [i, city] of ['上海', '苏州', '北京', '广州', '成都'].entries()) {
      expect((await w.env({ cityKey: city, snow: i, wet: i, puddle: 0, updatedAt: t + i * MINUTE })).status).toBe(200);
    }
    const s = await w.state();
    expect(s.body!.environments.map((e) => e.cityKey)).toEqual(['成都', '广州', '北京', '苏州']);
    expect(s.body!.environments.map((e) => e.snow)).toEqual([4, 3, 2, 1]);
  });

  it('角色被删除：它的祈愿、次数、回执和环境记录一起清掉；他人或版本不对的删除被拒绝且不误删', async () => {
    const w = await setup();
    await w.addCharacter('c2');
    // 先写成功：c2 的祈愿、当日次数、回执和环境各留一份真实数据
    const c2Wish = await w.wish({ commandId: rid(), phenomenon: 'rain', intensity: 1 }, 'c2');
    expect(c2Wish.status).toBe(200);
    expect(c2Wish.body).toMatchObject({ pending: false, usedToday: 1, wish: { phenomenon: 'rain', intensity: 1 } });
    const c2Env = await w.env({ cityKey: '上海', snow: 1, wet: 1, puddle: 0, updatedAt: w.clock() }, 'c2');
    expect(c2Env.status).toBe(200);
    expect(c2Env.body).toMatchObject({ accepted: true });
    // 另一个角色 c1 也各留一份
    const c1Wish = await w.wish({ commandId: rid(), phenomenon: 'snow', intensity: 2 }, 'c1');
    expect(c1Wish.status).toBe(200);
    expect(c1Wish.body).toMatchObject({ pending: false, usedToday: 1, wish: { phenomenon: 'snow', intensity: 2 } });
    const c1Env = await w.env({ cityKey: '苏州', snow: 4, wet: 2, puddle: 1, updatedAt: w.clock() }, 'c1');
    expect(c1Env.status).toBe(200);
    expect(c1Env.body).toMatchObject({ accepted: true });

    const weatherTables = ['weather_wishes', 'weather_wish_days', 'weather_wish_receipts', 'weather_environments'] as const;
    const count = (table: string, characterId: string): number =>
      (w.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE character_id = ?`).get(characterId) as { n: number }).n;
    // 删除前四张天气表都真的有 c2 和 c1 的数据
    for (const table of weatherTables) {
      expect(count(table, 'c2'), table).toBeGreaterThan(0);
      expect(count(table, 'c1'), table).toBeGreaterThan(0);
    }
    const c1CountsBefore = weatherTables.map((table) => count(table, 'c1'));

    // 当前版本从 /characters 列表取，删除走现行 /characters 接口
    const listRes = await send(w.app, 'GET', '/api/v1/characters', undefined, { cookie: w.cookie });
    expect(listRes.statusCode).toBe(200);
    const c2 = listRes.json<ListCharactersResult>().characters.find((x) => x.characterId === 'c2');
    expect(c2, '删除前 c2 在角色列表里').toBeDefined();
    const c2Version = c2!.version;

    // 别人不能删 c2：404 且四张天气表里的数据一条都不能少
    const reg = await send(w.app, 'POST', '/api/v1/auth/register', { username: `ww_del_other_${(++seq).toString(36)}`, password: 'correct horse battery' });
    expect(reg.statusCode).toBe(201);
    const other = sessionCookieOf(reg.headers['set-cookie']);
    const foreignDel = await send(w.app, 'DELETE', '/api/v1/characters/c2', { requestId: rid(), expectedVersion: c2Version }, { cookie: other });
    expect(foreignDel.statusCode).toBe(404);
    expect(errorOf(foreignDel.json()).code).toBe('NOT_FOUND');
    for (const table of weatherTables) expect(count(table, 'c2'), table).toBeGreaterThan(0);
    // 没登录更不能删
    const anonDel = await send(w.app, 'DELETE', '/api/v1/characters/c2', { requestId: rid(), expectedVersion: c2Version });
    expect(anonDel.statusCode).toBe(401);
    for (const table of weatherTables) expect(count(table, 'c2'), table).toBeGreaterThan(0);
    // 版本对不上被拒绝（409 VERSION_CONFLICT），也不误删
    const staleDel = await send(w.app, 'DELETE', '/api/v1/characters/c2', { requestId: rid(), expectedVersion: c2Version + 1 }, { cookie: w.cookie });
    expect(staleDel.statusCode).toBe(409);
    expect(errorOf(staleDel.json()).code).toBe('VERSION_CONFLICT');
    for (const table of weatherTables) expect(count(table, 'c2'), table).toBeGreaterThan(0);

    const del = await send(w.app, 'DELETE', '/api/v1/characters/c2', { requestId: rid(), expectedVersion: c2Version }, { cookie: w.cookie });
    expect(del.statusCode).toBe(200);
    // 删掉以后读它是 200 + pending（和从没传过一样）
    expect((await w.state('c2')).body).toMatchObject({ pending: true, wish: null, environments: [] });
    for (const table of weatherTables) expect(count(table, 'c2'), table).toBe(0);
    // 另一个角色不受影响：四张表里 c1 的数据一条不少，状态也还在
    weatherTables.forEach((table, i) => expect(count(table, 'c1'), table).toBe(c1CountsBefore[i]));
    expect((await w.state()).body).toMatchObject({
      pending: false,
      usedToday: 1,
      wish: { phenomenon: 'snow', intensity: 2 },
      environments: [{ cityKey: '苏州', snow: 4, wet: 2, puddle: 1 }],
    });
  });

  it('52 号 R03 / T18：按角色接管后，旧设备对被接管角色的祈愿、结束、环境和状态读取均被 CHARACTER_KICKED 拒绝，且不改配额/记录；新设备成功；旧设备玩另一角色仍合法', async () => {
    const base = await createTestApp({ maxCharacters: 4, registerPerHour: 1000, loginPerQuarterHour: 1000, takeoverPerQuarterHour: 1000 });
    await base.app.close();
    const clockMs = local(10, 0);
    const db = openDb(base.config.dbFile);
    const app = await buildApp({ config: base.config, db, nowMs: () => clockMs, weatherOptions: { upstreamEnabled: false } });
    await app.ready();
    apps.push(app);
    const username = `ww_takeover_${(++seq).toString(36)}`;
    const password = 'correct horse battery';
    const regA = await send(app, 'POST', '/api/v1/auth/register', { username, password });
    expect(regA.statusCode).toBe(201);
    const cookieA = sessionCookieOf(regA.headers['set-cookie']);
    expect((await send(app, 'POST', '/api/v1/characters', createBody('c1'), { cookie: cookieA })).statusCode).toBe(200);
    expect((await send(app, 'POST', '/api/v1/characters', createBody('c2'), { cookie: cookieA })).statusCode).toBe(200);
    // 设备 A 占有 c1 和 c2
    expect((await send(app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c1', takeover: false }, { cookie: cookieA })).json()).toMatchObject({ status: 'ok' });
    expect((await send(app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c2', takeover: false }, { cookie: cookieA })).json()).toMatchObject({ status: 'ok' });

    // 设备 B 登录同一账号并接管 c1
    const loginB = await send(app, 'POST', '/api/v1/auth/login', { username, password });
    expect(loginB.statusCode).toBe(200);
    const cookieB = sessionCookieOf(loginB.headers['set-cookie']);
    expect((await send(app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c1', takeover: true }, { cookie: cookieB })).json()).toMatchObject({ status: 'ok' });

    // 设备 A 对被接管角色 c1 的全部天气接口均应被拒绝且返回 CHARACTER_KICKED
    const kickedWish = parse(await send(app, 'POST', '/api/v1/saves/c1/weather-world/wish', { commandId: rid(), phenomenon: 'rain', intensity: 1 }, { cookie: cookieA }));
    expect(kickedWish.status).toBe(409);
    expect(kickedWish.code).toBe('CHARACTER_KICKED');

    const kickedEnd = parse(await send(app, 'POST', '/api/v1/saves/c1/weather-world/wish/end', { commandId: rid() }, { cookie: cookieA }));
    expect(kickedEnd.status).toBe(409);
    expect(kickedEnd.code).toBe('CHARACTER_KICKED');

    const kickedEnvRes = await send(app, 'PUT', '/api/v1/saves/c1/weather-world/environment', { cityKey: '上海', snow: 50, wet: 50, puddle: 10, updatedAt: clockMs }, { cookie: cookieA });
    expect(kickedEnvRes.statusCode).toBe(409);
    expect(errorOf(kickedEnvRes.json()).code).toBe('CHARACTER_KICKED');

    const kickedState = parse(await send(app, 'GET', '/api/v1/saves/c1/weather-world', undefined, { cookie: cookieA }));
    expect(kickedState.status).toBe(409);
    expect(kickedState.code).toBe('CHARACTER_KICKED');

    // c1 的配额和环境未被 A 改写；设备 B 可以正常写 c1
    const bStateBefore = parse(await send(app, 'GET', '/api/v1/saves/c1/weather-world', undefined, { cookie: cookieB }));
    expect(bStateBefore.status).toBe(200);
    expect(bStateBefore.body).toMatchObject({ usedToday: 0, wish: null, environments: [] });

    const bWish = parse(await send(app, 'POST', '/api/v1/saves/c1/weather-world/wish', { commandId: rid(), phenomenon: 'snow', intensity: 2 }, { cookie: cookieB }));
    expect(bWish.status).toBe(200);
    expect(bWish.body).toMatchObject({ usedToday: 1 });
    expect(bWish.body!.wish?.phenomenon).toBe('snow');

    const bEnv = await send(app, 'PUT', '/api/v1/saves/c1/weather-world/environment', { cityKey: '上海', snow: 25, wet: 10, puddle: 0, updatedAt: clockMs }, { cookie: cookieB });
    expect(bEnv.statusCode).toBe(200);

    // 设备 A 玩未被接管的 c2 仍然完全合法
    const aC2Wish = parse(await send(app, 'POST', '/api/v1/saves/c2/weather-world/wish', { commandId: rid(), phenomenon: 'rain', intensity: 1 }, { cookie: cookieA }));
    expect(aC2Wish.status).toBe(200);
    expect(aC2Wish.body!.usedToday).toBe(1);
  });
});

describe('端到端测试用的天气夹具（WEATHER_UPSTREAM=fixture）', () => {
  async function fixtureApp(fixture: boolean, weather: Record<string, unknown> = {}): Promise<{ app: FastifyInstance; headers: Record<string, string> }> {
    const db = openDb(':memory:');
    const app = await buildApp({ config: loadConfig(), db, weatherOptions: { fixture, ...weather } });
    apps.push(app);
    const reg = await send(app, 'POST', '/api/v1/auth/register', { username: `fx_${(++seq).toString(36)}`, password: 'password123' });
    return { app, headers: { cookie: sessionCookieOf(reg.headers['set-cookie']) } };
  }

  it('夹具模式：默认晴 20℃；切换成雨以后同一个接口回雨（和真实上游同一份字段与归一化）；不是夹具模式时没有这个接口', async () => {
    const fx = await fixtureApp(true);
    const before = (await send(fx.app, 'GET', '/api/v1/weather', undefined, { headers: fx.headers })).json<WeatherDto>();
    expect(before.normalizedCurrent).toMatchObject({ phenomenon: 'clear', intensity: 0, temperatureC: 20, confidence: 'observed', provider: 'fixture' });
    expect(before.city).toBe('测试城市');
    expect(before.source).toBe('fixture');

    const set = await send(fx.app, 'POST', '/api/v1/weather/fixture', { phenomenon: 'rain', intensity: 2, temperatureC: -1.5, city: '上海' }, { headers: fx.headers });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ ok: true, phenomenon: 'rain', intensity: 2, temperatureC: -1.5, city: '上海' });
    const rainy = (await send(fx.app, 'GET', '/api/v1/weather', undefined, { headers: fx.headers })).json<WeatherDto>();
    expect(rainy.normalizedCurrent).toMatchObject({ phenomenon: 'rain', intensity: 2, temperatureC: -1.5 });
    expect(rainy.city).toBe('上海');
    expect(rainy.current.weatherText).toBe('中雨');
    // 不带城市和温度：沿用上一次的城市，温度记成不知道
    expect((await send(fx.app, 'POST', '/api/v1/weather/fixture', { phenomenon: 'snow', intensity: 3 }, { headers: fx.headers })).statusCode).toBe(200);
    const snowy = (await send(fx.app, 'GET', '/api/v1/weather', undefined, { headers: fx.headers })).json<WeatherDto>();
    expect(snowy.normalizedCurrent).toMatchObject({ phenomenon: 'snow', intensity: 3, temperatureC: null });
    expect(snowy.city).toBe('上海');
    expect(snowy.current.weatherText).toBe('大雪');

    for (const bad of [{ phenomenon: 'hail', intensity: 1 }, { phenomenon: 'rain', intensity: 0 }, { phenomenon: 'clear', intensity: 1 }, { phenomenon: 'fog', intensity: 4 }, { phenomenon: 'snow' }]) {
      expect((await send(fx.app, 'POST', '/api/v1/weather/fixture', bad, { headers: fx.headers })).statusCode, JSON.stringify(bad)).toBe(400);
    }
    const anon = await send(fx.app, 'POST', '/api/v1/weather/fixture', { phenomenon: 'rain', intensity: 1 });
    expect(anon.statusCode).toBe(401);

    const plain = await fixtureApp(false);
    const missing = await send(plain.app, 'POST', '/api/v1/weather/fixture', { phenomenon: 'rain', intensity: 1 }, { headers: plain.headers });
    expect(missing.statusCode, '生产没有这个接口').toBe(404);
  });

  it('读状态带上真实天气：存档还没传上来是 200 + pending（不去问上游）；上游关着是 200 + realUnavailable；?city= 原样交给天气服务', async () => {
    let upstreamCalls = 0;
    const off = await fixtureApp(false, { upstreamEnabled: false, fetcher: async (url: string) => {
      upstreamCalls += 1;
      throw new Error(`should not fetch ${url}`);
    } });
    const created = await send(off.app, 'POST', '/api/v1/characters', createBody('c1'), { headers: off.headers });
    expect(created.statusCode).toBe(200);
    // 角色还没传上来
    const pending = await send(off.app, 'GET', '/api/v1/saves/c9/weather-world', undefined, { headers: off.headers });
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toMatchObject({ pending: true, usedToday: 0, wish: null, environments: [], real: null, realUnavailable: true });
    // 手机那条接口如实 503；游戏环境用的这一条照样 200，只是没有真实天气
    expect((await send(off.app, 'GET', '/api/v1/weather', undefined, { headers: off.headers })).statusCode).toBe(503);
    const state = await send(off.app, 'GET', '/api/v1/saves/c1/weather-world', undefined, { headers: off.headers });
    expect(state.statusCode).toBe(200);
    expect(state.json()).toMatchObject({ pending: false, real: null, realUnavailable: true });
    expect(upstreamCalls, '上游关着：一次都不去问').toBe(0);

    const seen: string[] = [];
    const on = await fixtureApp(false, {
      fetcher: async (url: string) => {
        seen.push(url);
        return { ok: true, status: 200, json: async () => ({ code: 1, msg: null, data: { city: new URL(url).searchParams.get('city') ?? '苏州', date: '2026-12-11', weatherText: '小雨', currentWeatherText: '雾', currentTemperature: 3, hourly: [] } }) };
      },
    });
    await send(on.app, 'POST', '/api/v1/characters', createBody('c1'), { headers: on.headers });
    const withCity = await send(on.app, 'GET', '/api/v1/saves/c1/weather-world?city=' + encodeURIComponent('上海'), undefined, { headers: on.headers });
    expect(withCity.statusCode).toBe(200);
    expect(withCity.json()).toMatchObject({ pending: false, realUnavailable: false, real: { city: '上海', normalizedCurrent: { phenomenon: 'fog', intensity: 1, temperatureC: 3, confidence: 'observed' } } });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((url) => new URL(url).searchParams.get('city') === '上海')).toBe(true);
    // 手之后再读：同一份缓存（不再去问上游）
    const before = seen.length;
    await send(on.app, 'GET', '/api/v1/saves/c1/weather-world?city=' + encodeURIComponent('上海'), undefined, { headers: on.headers });
    expect(seen.length).toBe(before);
  });
});
