/**
 * 70 号 T11 手机时尚馆预约/邀请（只读第一页投影）：
 * - 仅认证账号读取自己角色的真实未结工单，跨账号/同角色名不泄漏，超时即清且不返回；
 * - 周末演出邀请来自 Iris，只读实际 GM 世界时钟/营业与时尚馆设置、共享 fashionStageProgramme；
 * - 只提示 npc/地点/世界时开始与结束（及工单岗位），不建新工单/短信、不发奖，字段有界；
 * - 分页后续页不带该第一页字段。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { GmRole } from '../../../shared/gm/adminProtocol.ts';
import { type PhoneInboxDto } from '../../../shared/protocol.ts';
import { SHOP_IDS } from '../../../shared/clock/worldSchedule.ts';
import { DEFAULT_GAME_SETTINGS, validateGameSettings, type GameSettings } from '../../../shared/gm/gameSettings.ts';
import { defaultPhysicalInventory } from '../../../shared/inventory/inventory.ts';
import type { FashionJob } from '../../../shared/service/fashionWork.ts';
import { buildApp } from '../../src/app.ts';
import { executeFashionCommand } from '../../src/boutique/fashion.ts';
import { loadConfig, type ServerConfig } from '../../src/config.ts';
import { openDb, type Db } from '../../src/db.ts';
import { send, sessionCookieOf } from '../helpers.ts';

const api = '/api/v1';
const PASSWORD = 'correct horse battery';
const WIDE = {
  registerPerHour: 1000,
  loginPerQuarterHour: 1000,
  loginFailuresPerQuarterHour: 1000,
  takeoverPerQuarterHour: 1000,
};

/** Asia/Shanghai（UTC+8）当刻的 UTC 毫秒。 */
const shanghai = (year: number, month: number, day: number, hour: number, minute = 0): number =>
  Date.UTC(year, month - 1, day, hour - 8, minute);

interface Account {
  cookie: string;
  userId: string;
}

interface Harness {
  app: FastifyInstance;
  db: Db;
  cleanup(): Promise<void>;
}

const harnesses: Harness[] = [];
afterEach(async () => {
  while (harnesses.length) await harnesses.pop()!.cleanup();
});

async function makeHarness(nowMs: () => number, gmEnabled = false): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'dreamtown-boutique-inbox-'));
  const base = loadConfig({ PORT: '0', DATA_DIR: dir, STATIC_DIR: '0', LOG_LEVEL: 'silent' });
  const config: ServerConfig = {
    ...base,
    ...WIDE,
    gmRoles: gmEnabled ? new Map<string, GmRole>([['fixture_gm', 'viewer']]) : new Map<string, GmRole>(),
  };
  const db = openDb(config.dbFile);
  const app = await buildApp({ config, db, nowMs });
  await app.ready();
  const harness: Harness = {
    app,
    db,
    async cleanup() {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}

async function registerAndCreate(app: FastifyInstance, username: string, characterId: string): Promise<Account> {
  const reg = await send(app, 'POST', `${api}/auth/register`, { username, password: PASSWORD });
  expect(reg.statusCode, reg.body).toBe(201);
  const cookie = sessionCookieOf(reg.headers['set-cookie']);
  const userId = reg.json<{ session: { user: { id: string } } }>().session.user.id;
  const created = await send(app, 'POST', `${api}/characters`, {
    characterId,
    nickname: '小莓',
    appearance: { skin: 'peach', eyes: 'violet' },
    pet: { kind: 'cat', name: '布丁' },
  }, { cookie });
  expect(created.statusCode, created.body).toBe(200);
  return { cookie, userId };
}

let opSeq = 0;
function issueJob(
  ctx: Harness,
  userId: string,
  characterId: string,
  nowMs: number,
  role: 'boutique_designer' | 'boutique_stylist' | 'boutique_guide' = 'boutique_designer',
): FashionJob {
  opSeq += 1;
  const result = executeFashionCommand({
    db: ctx.db.raw,
    userId,
    characterId,
    commandId: `cmd_inbox_test_${opSeq}`,
    command: { kind: 'issue_fashion_work', role, requestId: `req_inbox_test_${opSeq}` },
    nowMs,
    settings: DEFAULT_GAME_SETTINGS,
    physical: defaultPhysicalInventory(characterId),
    credit: () => {},
    level: 1,
  });
  return result.job as FashionJob;
}

function seedGlobalClock(
  ctx: Harness,
  realNowMs: number,
  worldTimeMs: number,
  mode: 'run' | 'fixed' = 'run',
): void {
  ctx.db.raw
    .prepare(
      `INSERT INTO gm_clock_state (scope_key, revision, mode, anchor_real_ms, anchor_world_ms, expires_real_ms, updated_by)
       VALUES ('global', 1, ?, ?, ?, ?, 'test')
       ON CONFLICT(scope_key) DO UPDATE SET
         revision = gm_clock_state.revision + 1,
         mode = excluded.mode,
         anchor_real_ms = excluded.anchor_real_ms,
         anchor_world_ms = excluded.anchor_world_ms,
         expires_real_ms = excluded.expires_real_ms,
         updated_by = excluded.updated_by`,
    )
    .run(mode, realNowMs, worldTimeMs, realNowMs + 60 * 60_000);
}

function seedFashionSettings(ctx: Harness, overrides: { weekendShowMinute: number }, realNowMs: number): void {
  const values: GameSettings = {
    ...DEFAULT_GAME_SETTINGS,
    fashion: { ...DEFAULT_GAME_SETTINGS.fashion, ...overrides },
  };
  expect(validateGameSettings(values)).toEqual(values);
  const revisions = Object.fromEntries(SHOP_IDS.map((shop) => [shop, 0]));
  const current = ctx.db.raw.prepare('SELECT revision FROM game_settings WHERE id = 1').get() as
    | { revision: number }
    | undefined;
  const revision = (current?.revision ?? 0) + 1;
  ctx.db.raw
    .prepare(
      `INSERT INTO game_settings
       (id, revision, schema_version, values_json, venue_revisions_json, driver_revision, updated_by, updated_real_ms)
       VALUES (1, ?, 1, ?, ?, 0, 'test', ?)
       ON CONFLICT(id) DO UPDATE SET
         revision = excluded.revision,
         schema_version = excluded.schema_version,
         values_json = excluded.values_json,
         venue_revisions_json = excluded.venue_revisions_json,
         driver_revision = excluded.driver_revision,
         updated_by = excluded.updated_by,
         updated_real_ms = excluded.updated_real_ms`,
    )
    .run(revision, JSON.stringify(values), JSON.stringify(revisions), realNowMs);
}

async function getInbox(
  ctx: Harness,
  characterId: string,
  cookie: string,
  query = '',
): Promise<{ statusCode: number; body: string; json(): PhoneInboxDto }> {
  const res = await send(ctx.app, 'GET', `${api}/saves/${characterId}/phone/inbox${query}`, undefined, { cookie });
  return { statusCode: res.statusCode, body: res.body, json: () => res.json<PhoneInboxDto>() };
}

function countFor(ctx: Harness, table: string, userId: string, characterId: string): number {
  const row = ctx.db.raw
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ? AND character_id = ?`)
    .get(userId, characterId) as { n: number };
  return Number(row.n);
}

describe('70 号 T11 手机收件箱：时尚馆预约只读第一页', () => {
  it('只返回认证账号自己角色的真实未结工单；跨账号/超时/后续页均不泄漏，且不新建消息、工单或奖励', async () => {
    const now = { value: shanghai(2026, 12, 14, 10, 0) }; // 周一，无周末演出干扰
    const ctx = await makeHarness(() => now.value);
    const alice = await registerAndCreate(ctx.app, 'inbox_alice', 'char_inbox_alice');
    const bob = await registerAndCreate(ctx.app, 'inbox_bob', 'char_inbox_bob');

    const job = issueJob(ctx, alice.userId, 'char_inbox_alice', now.value, 'boutique_designer');
    // 同一角色名但属于另一账号的工单不能出现在 Alice 的收件箱里（也不能被 Bob 的角色读到）
    issueJob(ctx, bob.userId, 'char_inbox_alice', now.value, 'boutique_guide');
    const beforeMessages = countFor(ctx, 'phone_messages', alice.userId, 'char_inbox_alice');
    const beforeOps = countFor(ctx, 'economy_operations', alice.userId, 'char_inbox_alice');

    // 未登录不可读
    const anonymous = await send(ctx.app, 'GET', `${api}/saves/char_inbox_alice/phone/inbox`);
    expect(anonymous.statusCode).toBe(401);

    // 其他账号不能读取 Alice 的角色，也不泄漏工单字段
    const cross = await getInbox(ctx, 'char_inbox_alice', bob.cookie);
    expect(cross.statusCode).toBe(404);
    expect(cross.body).not.toContain(job.jobId);
    expect(cross.body).not.toContain(job.customerId);

    // Bob 自己的角色没有工单
    const bobInbox = await getInbox(ctx, 'char_inbox_bob', bob.cookie);
    expect(bobInbox.statusCode).toBe(200);
    expect(bobInbox.json().fashionAppointments).toEqual([]);

    // Alice 第一页只返回自己的那一条真实工单，按当前世界时（此处=真实时间）给出窗口
    const first = await getInbox(ctx, 'char_inbox_alice', alice.cookie);
    expect(first.statusCode).toBe(200);
    const inbox = first.json();
    expect(inbox.fashionAppointments).toEqual([{
      npcId: job.customerId,
      venueId: 'boutique',
      startWorldMs: job.issuedAtMs,
      endWorldMs: job.expiresAtMs,
      role: 'boutique_designer',
    }]);
    expect(Object.keys(inbox.fashionAppointments![0]).sort()).toEqual([
      'endWorldMs', 'npcId', 'role', 'startWorldMs', 'venueId',
    ]);

    // 后续页（带 cursor）不再重复携带第一页的预约字段
    const later = await getInbox(ctx, 'char_inbox_alice', alice.cookie, '?cursor=999');
    expect(later.statusCode).toBe(200);
    expect(Object.hasOwn(later.json(), 'fashionAppointments')).toBe(false);

    // 只读：未新增短信、经济操作或作品，工单仍只有 Alice 自己的一张
    expect(countFor(ctx, 'phone_messages', alice.userId, 'char_inbox_alice')).toBe(beforeMessages);
    expect(countFor(ctx, 'economy_operations', alice.userId, 'char_inbox_alice')).toBe(beforeOps);
    expect(countFor(ctx, 'fashion_pieces', alice.userId, 'char_inbox_alice')).toBe(0);
    expect(countFor(ctx, 'fashion_jobs', alice.userId, 'char_inbox_alice')).toBe(1);

    // 到达确切到期时刻即超时：不再返回旧邀请，权威工单被清理为 expired
    now.value = job.expiresAtMs;
    const expired = await getInbox(ctx, 'char_inbox_alice', alice.cookie);
    expect(expired.statusCode).toBe(200);
    expect(expired.json().fashionAppointments).toEqual([]);
    const stage = ctx.db.raw.prepare('SELECT stage FROM fashion_jobs WHERE job_id = ?').get(job.jobId) as {
      stage: string;
    };
    expect(stage.stage).toBe('expired');
    expect(countFor(ctx, 'phone_messages', alice.userId, 'char_inbox_alice')).toBe(beforeMessages);
  });

  it('使用 GM 运行时钟的世界时：未结工单按偏移换算；周末 Iris 演出仅当天未结束时出现且总数有界', async () => {
    const realNow = shanghai(2026, 12, 19, 12, 0); // 周六中午
    const worldNow = shanghai(2026, 12, 19, 18, 20); // 世界时 18:20
    const now = { value: realNow };
    const ctx = await makeHarness(() => now.value, true);
    const alice = await registerAndCreate(ctx.app, 'inbox_world', 'char_inbox_world');
    seedGlobalClock(ctx, realNow, worldNow, 'run');
    const job = issueJob(ctx, alice.userId, 'char_inbox_world', realNow, 'boutique_stylist');
    const offset = worldNow - realNow;

    const first = await getInbox(ctx, 'char_inbox_world', alice.cookie);
    expect(first.statusCode).toBe(200);
    const appointments = first.json().fashionAppointments;
    expect(appointments).toHaveLength(2); // 工单 + 今日周末演出，有界
    expect(appointments).toEqual([
      {
        npcId: job.customerId,
        venueId: 'boutique',
        startWorldMs: job.issuedAtMs + offset,
        endWorldMs: job.expiresAtMs + offset,
        role: 'boutique_stylist',
      },
      {
        npcId: 'iris',
        venueId: 'boutique',
        startWorldMs: shanghai(2026, 12, 19, 18, 30),
        endWorldMs: shanghai(2026, 12, 19, 18, 45),
      },
    ]);
    expect(Object.hasOwn(appointments![1], 'role')).toBe(false);

    // 25 分钟后：工单（30 真实分钟）仍有效；世界时已到 18:45，演出结束不再邀请
    now.value = realNow + 25 * 60_000;
    const afterShow = await getInbox(ctx, 'char_inbox_world', alice.cookie);
    expect(afterShow.statusCode).toBe(200);
    expect(afterShow.json().fashionAppointments).toEqual([{
      npcId: job.customerId,
      venueId: 'boutique',
      startWorldMs: job.issuedAtMs + offset,
      endWorldMs: job.expiresAtMs + offset,
      role: 'boutique_stylist',
    }]);

    // 到达工单 30 分钟到期：全部清空
    now.value = realNow + 30 * 60_000;
    const allGone = await getInbox(ctx, 'char_inbox_world', alice.cookie);
    expect(allGone.statusCode).toBe(200);
    expect(allGone.json().fashionAppointments).toEqual([]);
  });

  it('Iris 周末邀请严格按真实 GM 设置与营业时间：改开演时间跟随设置，越出营业时间停演不邀请；工作日不出现', async () => {
    const realNow = shanghai(2026, 12, 19, 12, 0); // 周六
    const worldNow = shanghai(2026, 12, 19, 17, 50); // 周六 17:50
    const now = { value: realNow };
    const ctx = await makeHarness(() => now.value, true);
    const owner = await registerAndCreate(ctx.app, 'inbox_settings_owner', 'char_inbox_show');
    seedGlobalClock(ctx, realNow, worldNow, 'run');

    // GM 把周末开演改到 18:00：邀请窗口跟随设置为 18:00–18:15
    seedFashionSettings(ctx, { weekendShowMinute: 18 * 60 }, realNow);
    const early = await getInbox(ctx, 'char_inbox_show', owner.cookie);
    expect(early.statusCode).toBe(200);
    expect(early.json().fashionAppointments).toEqual([{
      npcId: 'iris',
      venueId: 'boutique',
      startWorldMs: shanghai(2026, 12, 19, 18, 0),
      endWorldMs: shanghai(2026, 12, 19, 18, 15),
    }]);

    // 改到 19:50，结束 20:05 越过时尚馆 20:00 打烊：整场停演，不返回邀请
    seedFashionSettings(ctx, { weekendShowMinute: 19 * 60 + 50 }, realNow);
    const cancelled = await getInbox(ctx, 'char_inbox_show', owner.cookie);
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().fashionAppointments).toEqual([]);
  });

  it('工作日即使世界时钟在 18:20 也没有周末演出邀请', async () => {
    const realNow = shanghai(2026, 12, 14, 18, 20); // 周一
    const now = { value: realNow };
    const ctx = await makeHarness(() => now.value);
    const alice = await registerAndCreate(ctx.app, 'inbox_weekday', 'char_inbox_weekday');
    const inbox = await getInbox(ctx, 'char_inbox_weekday', alice.cookie);
    expect(inbox.statusCode).toBe(200);
    expect(inbox.json().fashionAppointments).toEqual([]);
  });
});
