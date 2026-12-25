/**
 * 69 号 §8 / §10 业务接入专项：经济、厨房、手机与店铺业务共用唯一存档写入会话。
 *
 * 只通过真实 Fastify 接口（app.inject）+ 独立临时 SQLite 目录验证：
 * - 经济 / 手机 / 厨房写入必须同时具备当前登录、账号角色访问权、x-play-session、
 *   x-writer-epoch、x-data-epoch；接管后旧标签页不得新写；
 * - 读写走 loadBundle / mirrorExternalBundleWriteInTx，同一事务只写一份 saves/head/域；
 * - 已提交业务回执可经 /receipts/query 查得，/receipts/cancel 已执行优先、未执行登记撤销并拒绝迟到请求；
 * - 手机零花钱领取保持容量/账单规则与 commandId 原子幂等；
 * - 厨房访问票据绑定 writer 会话/代次/数据代次；
 * - 只有同名旧 saves 行、没有 character_heads 的旧数据显式报错，不自动覆盖；跨账号越权拒绝。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type {
  EconomyCommandResult,
  EconomyProjectionDto,
  OpenCharacterResult,
  PhoneClaimResultDto,
  PhoneSyncResultDto,
  PhoneThreadPageDto,
  PlayReceiptQueryResult,
} from '../../../shared/protocol.ts';
import {
  createTestApp,
  errorOf,
  send,
  sessionCookieOf,
  type TestApp,
} from '../helpers.ts';
import { openDb } from '../../src/db.ts';
import { KITCHEN_ACCESS_TTL_MS, KitchenAccessStore } from '../../src/kitchen/kitchenAccess.ts';

const PASSWORD = 'correct horse battery';
const FIXED_NOW = Date.parse('2026-12-07T04:00:00.000Z'); // 2026-12-07 12:00 Asia/Shanghai

let activeCtx: TestApp | null = null;
afterEach(async () => {
  await activeCtx?.cleanup();
  activeCtx = null;
});

function headersFor(sessionId: string, writerEpoch: number, dataEpoch: number): Record<string, string> {
  return {
    'x-play-session': sessionId,
    'x-writer-epoch': String(writerEpoch),
    'x-data-epoch': String(dataEpoch),
  };
}

async function registerUser(t: TestApp, username: string): Promise<string> {
  const res = await send(t.app, 'POST', '/api/v1/auth/register', { username, password: PASSWORD });
  expect(res.statusCode, res.body).toBe(201);
  return sessionCookieOf(res.headers['set-cookie']);
}

async function createCharacter(t: TestApp, cookie: string, characterId = 'c1'): Promise<void> {
  const res = await send(
    t.app,
    'POST',
    '/api/v1/characters',
    {
      characterId,
      nickname: '小莓',
      appearance: { skin: 'peach', eyes: 'violet' },
      pet: { kind: 'rabbit', name: '棉花糖' },
    },
    { cookie },
  );
  expect(res.statusCode, res.body).toBe(200);
}

async function openCharacter(
  t: TestApp,
  cookie: string,
  characterId: string,
  sessionId: string,
  takeover = false,
): Promise<OpenCharacterResult> {
  const res = await send(
    t.app,
    'POST',
    `/api/v1/characters/${characterId}/open`,
    takeover ? { sessionId, takeover: true } : { sessionId },
    { cookie },
  );
  expect(res.statusCode, res.body).toBe(200);
  return res.json<OpenCharacterResult>();
}

function rewardCommand(commandId: string, expectedServerRevision: number, eventId = `ev:${commandId}`) {
  return {
    commandId,
    expectedServerRevision,
    command: { kind: 'claim_reward', eventId, rewardKind: 'work', amount: 1 },
  };
}

async function withDb<T>(t: TestApp, fn: (db: ReturnType<typeof openDb>) => T): Promise<T> {
  const db = openDb(t.config.dbFile);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

describe('69 号业务接入：写入会话、唯一存档与回执撤销', () => {
  it('经济命令校验登录身份与 x-play-session/x-writer-epoch/x-data-epoch，接管后旧标签页不得新写，且只写一份领域事务', async () => {
    const ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => FIXED_NOW });
    activeCtx = ctx;
    const cookie = await registerUser(ctx, 'bs_alice');
    await createCharacter(ctx, cookie, 'c1');
    const opened = await openCharacter(ctx, cookie, 'c1', 'session_tab_a_01');
    expect(opened.writerEpoch).toBe(1);
    expect(opened.dataEpoch).toBe(1);
    expect(opened.version).toBe(1);
    const activeHeaders = headersFor(opened.sessionId, opened.writerEpoch, opened.dataEpoch);

    // 缺少写入头：明确 400，不执行命令
    const missing = await send(ctx.app, 'POST', '/api/v1/saves/c1/economy/commands', rewardCommand('cmd_missing_1', 1), { cookie });
    expect(missing.statusCode).toBe(400);
    expect(errorOf(missing.body).code).toBe('VALIDATION_FAILED');

    // 错误 writer / 错误 data epoch：409，不写档
    const badWriter = await send(
      ctx.app,
      'POST',
      '/api/v1/saves/c1/economy/commands',
      rewardCommand('cmd_bad_writer_1', 1),
      { cookie, headers: headersFor(opened.sessionId, opened.writerEpoch + 1, opened.dataEpoch) },
    );
    expect(badWriter.statusCode).toBe(409);
    expect(errorOf(badWriter.body).code).toBe('WRITER_EPOCH_STALE');

    const badData = await send(
      ctx.app,
      'POST',
      '/api/v1/saves/c1/economy/commands',
      rewardCommand('cmd_bad_data_1', 1),
      { cookie, headers: headersFor(opened.sessionId, opened.writerEpoch, opened.dataEpoch + 1) },
    );
    expect(badData.statusCode).toBe(409);
    expect(errorOf(badData.body).code).toBe('DATA_EPOCH_STALE');

    await withDb(ctx, (db) => {
      const head = db.raw.prepare('SELECT version, data_epoch FROM character_heads WHERE user_id = (SELECT id FROM users WHERE username_normalized = ?) AND character_id = ?').get('bs_alice', 'c1') as { version: number; data_epoch: number };
      expect(head).toMatchObject({ version: 1, data_epoch: 1 });
      const ops = db.raw.prepare('SELECT COUNT(*) AS n FROM economy_operations WHERE character_id = ?').get('c1') as { n: number };
      expect(ops.n).toBe(0);
    });

    // 合法写入：一次事务同步 saves / head / character_domains
    const okRes = await send(ctx.app, 'POST', '/api/v1/saves/c1/economy/commands', rewardCommand('cmd_ok_1', 1), {
      cookie,
      headers: activeHeaders,
    });
    expect(okRes.statusCode, okRes.body).toBe(200);
    const ok = okRes.json<EconomyCommandResult>();
    expect(ok.replayed).toBe(false);
    expect(ok.serverRevision).toBe(2);
    expect(ok.projection.coins).toBe(61);

    await withDb(ctx, (db) => {
      const head = db.raw.prepare('SELECT version, data_epoch FROM character_heads WHERE character_id = ?').get('c1') as { version: number; data_epoch: number };
      expect(head).toMatchObject({ version: 2, data_epoch: 1 });
      const save = db.raw.prepare('SELECT server_revision, save_json FROM saves WHERE character_id = ?').get('c1') as { server_revision: number; save_json: string };
      expect(save.server_revision).toBe(2);
      const bundle = JSON.parse(save.save_json) as { profiles: Array<{ inventory: { coins: number } }> };
      expect(bundle.profiles[0].inventory.coins).toBe(61);
      const core = db.raw.prepare("SELECT domain_version, last_changed_version FROM character_domains WHERE character_id = ? AND domain_key = 'core'").get('c1') as { domain_version: number; last_changed_version: number };
      expect(core).toMatchObject({ domain_version: 2, last_changed_version: 2 });
      const home = db.raw.prepare("SELECT domain_version, last_changed_version FROM character_domains WHERE character_id = ? AND domain_key = 'home'").get('c1') as { domain_version: number; last_changed_version: number };
      expect(home).toMatchObject({ domain_version: 1, last_changed_version: 1 });
      const ops = db.raw.prepare('SELECT COUNT(*) AS n FROM economy_operations WHERE character_id = ?').get('c1') as { n: number };
      expect(ops.n).toBe(1);
    });

    // 同 commandId 同 payload 幂等重放：即使旧 epoch 头也只返回原回执，不再写
    const replay = await send(ctx.app, 'POST', '/api/v1/saves/c1/economy/commands', rewardCommand('cmd_ok_1', 1), {
      cookie,
      headers: headersFor(opened.sessionId, 999, 999),
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json<EconomyCommandResult>()).toMatchObject({ replayed: true, serverRevision: 2 });

    // 同 commandId 不同内容：409，不写
    const reused = await send(
      ctx.app,
      'POST',
      '/api/v1/saves/c1/economy/commands',
      rewardCommand('cmd_ok_1', 2, 'ev:different'),
      { cookie, headers: activeHeaders },
    );
    expect(reused.statusCode).toBe(409);
    expect(errorOf(reused.body).code).toBe('REQUEST_ID_REUSED');

    // 另一标签页接管：writerEpoch 提升，旧标签页不得新写
    const openedB = await openCharacter(ctx, cookie, 'c1', 'session_tab_b_01', true);
    expect(openedB.writerEpoch).toBe(2);
    expect(openedB.version).toBe(2);
    const headersB = headersFor(openedB.sessionId, openedB.writerEpoch, openedB.dataEpoch);
    const staleTab = await send(
      ctx.app,
      'POST',
      '/api/v1/saves/c1/economy/commands',
      rewardCommand('cmd_old_tab_1', 2),
      { cookie, headers: activeHeaders },
    );
    expect(staleTab.statusCode).toBe(409);
    expect(errorOf(staleTab.body).code).toBe('WRITER_EPOCH_STALE');

    const newTab = await send(ctx.app, 'POST', '/api/v1/saves/c1/economy/commands', rewardCommand('cmd_new_tab_1', 2), {
      cookie,
      headers: headersB,
    });
    expect(newTab.statusCode, newTab.body).toBe(200);
    expect(newTab.json<EconomyCommandResult>().serverRevision).toBe(3);

    // 关闭当前写入会话后，原标签页的新写同样被拒绝
    const closed = await send(
      ctx.app,
      'POST',
      '/api/v1/characters/c1/close',
      { sessionId: openedB.sessionId, writerEpoch: openedB.writerEpoch },
      { cookie },
    );
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json<{ closed: boolean }>().closed).toBe(true);
    const closedWrite = await send(
      ctx.app,
      'POST',
      '/api/v1/saves/c1/economy/commands',
      rewardCommand('cmd_after_close_1', 3),
      { cookie, headers: headersB },
    );
    expect(closedWrite.statusCode).toBe(409);
    expect(errorOf(closedWrite.body).code).toBe('WRITER_EPOCH_STALE');
  });

  it('已发送业务回执：提交后可查、撤销已执行优先、未执行登记撤销并拒绝迟到请求', async () => {
    const ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => FIXED_NOW });
    activeCtx = ctx;
    const cookie = await registerUser(ctx, 'bs_cancel');
    await createCharacter(ctx, cookie, 'c1');
    const opened = await openCharacter(ctx, cookie, 'c1', 'session_tab_a_02');
    const headers = headersFor(opened.sessionId, opened.writerEpoch, opened.dataEpoch);

    const first = await send(ctx.app, 'POST', '/api/v1/saves/c1/economy/commands', rewardCommand('cmd_biz_1', 1), {
      cookie,
      headers,
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json<EconomyCommandResult>().serverRevision).toBe(2);

    // 已发送业务回执查询
    const queried = await send(
      ctx.app,
      'POST',
      '/api/v1/characters/c1/receipts/query',
      { ids: ['cmd_biz_1'] },
      { cookie },
    );
    expect(queried.statusCode, queried.body).toBe(200);
    expect(queried.json<PlayReceiptQueryResult>().receipts[0]).toMatchObject({
      id: 'cmd_biz_1',
      kind: 'business',
      status: 'applied',
      version: 2,
    });

    // 已执行的业务撤销不改变结果
    const cancelDone = await send(
      ctx.app,
      'POST',
      '/api/v1/characters/c1/receipts/cancel',
      { id: 'cmd_biz_1', sessionId: opened.sessionId, writerEpoch: opened.writerEpoch },
      { cookie },
    );
    expect(cancelDone.statusCode, cancelDone.body).toBe(200);
    expect(cancelDone.json()).toMatchObject({ cancelled: false, alreadyExecuted: true });
    expect(cancelDone.json<{ receipt: { status: string } }>().receipt.status).toBe('applied');

    // 尚未到达的已发送业务：登记撤销，迟到请求不得生效
    const cancelLate = await send(
      ctx.app,
      'POST',
      '/api/v1/characters/c1/receipts/cancel',
      { id: 'cmd_late_1', sessionId: opened.sessionId, writerEpoch: opened.writerEpoch },
      { cookie },
    );
    expect(cancelLate.statusCode, cancelLate.body).toBe(200);
    expect(cancelLate.json()).toMatchObject({ cancelled: true, alreadyExecuted: false });

    const late = await send(ctx.app, 'POST', '/api/v1/saves/c1/economy/commands', rewardCommand('cmd_late_1', 2), {
      cookie,
      headers,
    });
    expect(late.statusCode).toBe(409);
    expect(errorOf(late.body)).toMatchObject({
      code: 'COMMAND_REJECTED',
      details: { code: 'CANCELLED', reason: 'cancelled', cancelled: true },
    });

    const projection = await send(ctx.app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie });
    expect(projection.statusCode, projection.body).toBe(200);
    expect(projection.json<EconomyProjectionDto>()).toMatchObject({ serverRevision: 2, coins: 61 });

    const queriedAfter = await send(
      ctx.app,
      'POST',
      '/api/v1/characters/c1/receipts/query',
      { ids: ['cmd_biz_1', 'cmd_late_1'] },
      { cookie },
    );
    expect(queriedAfter.statusCode, queriedAfter.body).toBe(200);
    const receipts = queriedAfter.json<PlayReceiptQueryResult>().receipts;
    expect(receipts.find((r) => r.id === 'cmd_biz_1')).toMatchObject({ kind: 'business', status: 'applied' });
    expect(receipts.find((r) => r.id === 'cmd_late_1')).toMatchObject({ status: 'cancelled' });
  });

  it('手机短信：sync/read/claim 需当前 writer，零花钱领取保持容量规则、commandId 幂等与撤销拒绝', async () => {
    const ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => FIXED_NOW });
    activeCtx = ctx;
    const cookie = await registerUser(ctx, 'bs_phone');
    await createCharacter(ctx, cookie, 'c1');
    const opened = await openCharacter(ctx, cookie, 'c1', 'session_tab_a_03');
    const headers = headersFor(opened.sessionId, opened.writerEpoch, opened.dataEpoch);

    const syncMissing = await send(ctx.app, 'POST', '/api/v1/saves/c1/phone/sync', {}, { cookie });
    expect(syncMissing.statusCode).toBe(400);
    expect(errorOf(syncMissing.body).code).toBe('VALIDATION_FAILED');

    const syncBadWriter = await send(ctx.app, 'POST', '/api/v1/saves/c1/phone/sync', {}, {
      cookie,
      headers: headersFor(opened.sessionId, opened.writerEpoch + 1, opened.dataEpoch),
    });
    expect(syncBadWriter.statusCode).toBe(409);
    expect(errorOf(syncBadWriter.body).code).toBe('WRITER_EPOCH_STALE');

    const sync = await send(ctx.app, 'POST', '/api/v1/saves/c1/phone/sync', {}, { cookie, headers });
    expect(sync.statusCode, sync.body).toBe(200);
    expect(sync.json<PhoneSyncResultDto>().createdMessageIds).toHaveLength(3);
    const sync2 = await send(ctx.app, 'POST', '/api/v1/saves/c1/phone/sync', {}, { cookie, headers });
    expect(sync2.statusCode, sync2.body).toBe(200);
    expect(sync2.json<PhoneSyncResultDto>().createdMessageIds).toHaveLength(0);

    const thread = await send(ctx.app, 'GET', '/api/v1/saves/c1/phone/threads/claire?limit=20', undefined, { cookie });
    expect(thread.statusCode, thread.body).toBe(200);
    const messages = thread.json<PhoneThreadPageDto>().messages;
    const allowance = messages.find((m) => m.kind === 'allowance');
    const welcome = messages.find((m) => m.kind === 'welcome');
    expect(allowance, '应有当日零花钱短信').toBeTruthy();
    expect(welcome, '应有镇长欢迎短信').toBeTruthy();

    const readMissing = await send(ctx.app, 'POST', `/api/v1/saves/c1/phone/messages/${allowance!.id}/read`, {}, { cookie });
    expect(readMissing.statusCode).toBe(400);
    const read = await send(ctx.app, 'POST', `/api/v1/saves/c1/phone/messages/${allowance!.id}/read`, {}, { cookie, headers });
    expect(read.statusCode, read.body).toBe(200);

    // 撤销未到达的领取：迟到请求不得发钱
    const cancelClaim = await send(
      ctx.app,
      'POST',
      '/api/v1/characters/c1/receipts/cancel',
      { id: 'claim_late_1', sessionId: opened.sessionId, writerEpoch: opened.writerEpoch },
      { cookie },
    );
    expect(cancelClaim.statusCode, cancelClaim.body).toBe(200);
    expect(cancelClaim.json()).toMatchObject({ cancelled: true, alreadyExecuted: false });
    const lateClaim = await send(
      ctx.app,
      'POST',
      `/api/v1/saves/c1/phone/messages/${allowance!.id}/claim`,
      { commandId: 'claim_late_1' },
      { cookie, headers },
    );
    expect(lateClaim.statusCode).toBe(409);
    expect(errorOf(lateClaim.body)).toMatchObject({ code: 'COMMAND_REJECTED', details: { reason: 'cancelled' } });

    // 合法领取：60 起始 + 15 零花钱 = 75，版本 +1，只写一次
    const claim = await send(
      ctx.app,
      'POST',
      `/api/v1/saves/c1/phone/messages/${allowance!.id}/claim`,
      { commandId: 'claim_ok_1' },
      { cookie, headers },
    );
    expect(claim.statusCode, claim.body).toBe(200);
    const claimed = claim.json<PhoneClaimResultDto>();
    expect(claimed).toMatchObject({ replayed: false, creditedAmount: 15, remainingAmount: 0, fullyClaimed: true });
    expect(claimed.projection.coins).toBe(75);
    expect(claimed.projection.serverRevision).toBe(2);

    // 同 commandId 重放幂等：钱不再增加，版本不变
    const replay = await send(
      ctx.app,
      'POST',
      `/api/v1/saves/c1/phone/messages/${allowance!.id}/claim`,
      { commandId: 'claim_ok_1' },
      { cookie, headers },
    );
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json<PhoneClaimResultDto>()).toMatchObject({
      replayed: true,
      creditedAmount: 15,
      remainingAmount: 0,
      projection: { coins: 75, serverRevision: 2 },
    });

    // 同 commandId 不同消息内容：409，不再领取
    const mismatch = await send(
      ctx.app,
      'POST',
      `/api/v1/saves/c1/phone/messages/${welcome!.id}/claim`,
      { commandId: 'claim_ok_1' },
      { cookie, headers },
    );
    expect(mismatch.statusCode).toBe(409);
    expect(errorOf(mismatch.body).code).toBe('COMMAND_REJECTED');

    const receipt = await send(
      ctx.app,
      'POST',
      '/api/v1/characters/c1/receipts/query',
      { ids: ['claim_ok_1'] },
      { cookie },
    );
    expect(receipt.statusCode, receipt.body).toBe(200);
    expect(receipt.json<PlayReceiptQueryResult>().receipts[0]).toMatchObject({
      id: 'claim_ok_1',
      kind: 'business',
      status: 'applied',
      version: 2,
    });

    await withDb(ctx, (db) => {
      const head = db.raw.prepare('SELECT version, writer_epoch FROM character_heads WHERE character_id = ?').get('c1') as { version: number; writer_epoch: number };
      expect(head).toMatchObject({ version: 2, writer_epoch: 1 });
      const save = db.raw.prepare('SELECT server_revision, save_json FROM saves WHERE character_id = ?').get('c1') as { server_revision: number; save_json: string };
      expect(save.server_revision).toBe(2);
      const bundle = JSON.parse(save.save_json) as { profiles: Array<{ inventory: { coins: number } }> };
      expect(bundle.profiles[0].inventory.coins).toBe(75);
      const ops = db.raw.prepare("SELECT COUNT(*) AS n FROM economy_operations WHERE character_id = ? AND command_id IN ('claim_ok_1', 'claim_late_1')").get('c1') as { n: number };
      expect(ops.n).toBe(1);
      const msg = db.raw.prepare('SELECT read_at, claimed_at, claim_remaining_json FROM phone_messages WHERE id = ?').get(allowance!.id) as { read_at: string | null; claimed_at: string | null; claim_remaining_json: string | null };
      expect(msg.read_at).not.toBeNull();
      expect(msg.claimed_at).not.toBeNull();
      expect(JSON.parse(msg.claim_remaining_json ?? '{}')).toMatchObject({ bill_10: 0, coin_5: 0 });
    });

    // 接管后旧标签页连短信写入也不能做
    const openedB = await openCharacter(ctx, cookie, 'c1', 'session_tab_b_03', true);
    expect(openedB.writerEpoch).toBe(2);
    const staleSync = await send(ctx.app, 'POST', '/api/v1/saves/c1/phone/sync', {}, { cookie, headers });
    expect(staleSync.statusCode).toBe(409);
    expect(errorOf(staleSync.body).code).toBe('WRITER_EPOCH_STALE');
    const staleRead = await send(ctx.app, 'POST', `/api/v1/saves/c1/phone/messages/${welcome!.id}/read`, {}, { cookie, headers });
    expect(staleRead.statusCode).toBe(409);
    expect(errorOf(staleRead.body).code).toBe('WRITER_EPOCH_STALE');
    await withDb(ctx, (db) => {
      const row = db.raw.prepare('SELECT read_at FROM phone_messages WHERE id = ?').get(welcome!.id) as { read_at: string | null };
      expect(row.read_at).toBeNull();
    });
  });

  it('厨房访问票据绑定 writer 会话/代次/数据代次，接管后旧票据不能用于新 writer', async () => {
    const ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => FIXED_NOW });
    activeCtx = ctx;
    const cookie = await registerUser(ctx, 'bs_kitchen');
    await createCharacter(ctx, cookie, 'c1');
    const opened = await openCharacter(ctx, cookie, 'c1', 'session_tab_a_04');
    const headers = headersFor(opened.sessionId, opened.writerEpoch, opened.dataEpoch);

    const entered = await send(
      ctx.app,
      'POST',
      '/api/v1/saves/c1/economy/commands',
      {
        commandId: 'cmd_kitchen_enter_1',
        expectedServerRevision: 1,
        command: { kind: 'kitchen_access', op: 'enter', mapId: 'home' },
      },
      { cookie, headers },
    );
    expect(entered.statusCode, entered.body).toBe(200);
    const accessId = String((entered.json<EconomyCommandResult>().detail ?? {}).accessId ?? '');
    expect(accessId).toMatch(/^[0-9a-f-]{36}$/i);

    const openedB = await openCharacter(ctx, cookie, 'c1', 'session_tab_b_04', true);
    expect(openedB.writerEpoch).toBe(2);
    expect(openedB.version).toBe(2);
    const headersB = headersFor(openedB.sessionId, openedB.writerEpoch, openedB.dataEpoch);
    const takeCommand = (commandId: string) => ({
      commandId,
      expectedServerRevision: 2,
      command: {
        kind: 'kitchen_take',
        accessId,
        sourceStackId: 'stk_test_1',
        mode: 'guide',
        recipeKey: 'home:test_dish',
      },
    });

    // 旧 writer 头：直接按写入权拒绝
    const stale = await send(ctx.app, 'POST', '/api/v1/saves/c1/economy/commands', takeCommand('cmd_take_old_1'), {
      cookie,
      headers,
    });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale.body).code).toBe('WRITER_EPOCH_STALE');

    // 新 writer 头拿接管前签发的票据：票据绑定不匹配，拒绝
    const oldTicket = await send(ctx.app, 'POST', '/api/v1/saves/c1/economy/commands', takeCommand('cmd_take_new_1'), {
      cookie,
      headers: headersB,
    });
    expect(oldTicket.statusCode).toBe(409);
    expect(errorOf(oldTicket.body).code).toBe('WRONG_PLACE');

    // 新 writer 重新进入厨房签发新票据，版本继续推进
    const reentered = await send(
      ctx.app,
      'POST',
      '/api/v1/saves/c1/economy/commands',
      {
        commandId: 'cmd_kitchen_enter_2',
        expectedServerRevision: 2,
        command: { kind: 'kitchen_access', op: 'enter', mapId: 'home' },
      },
      { cookie, headers: headersB },
    );
    expect(reentered.statusCode, reentered.body).toBe(200);
    const newAccessId = String((reentered.json<EconomyCommandResult>().detail ?? {}).accessId ?? '');
    expect(newAccessId).not.toBe(accessId);
  });

  it('同名旧 saves 行与越权账号显式拒绝；业务校验失败整笔回滚不留部分写入', async () => {
    const ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => FIXED_NOW });
    activeCtx = ctx;
    const cookie = await registerUser(ctx, 'bs_legacy');
    await createCharacter(ctx, cookie, 'c1');
    const opened = await openCharacter(ctx, cookie, 'c1', 'session_tab_a_05');
    const headers = headersFor(opened.sessionId, opened.writerEpoch, opened.dataEpoch);
    const bobCookie = await registerUser(ctx, 'bs_bob');

    // 跨账号越权：bob 不能对 alice 的角色执行经济/手机业务
    const crossEconomy = await send(ctx.app, 'POST', '/api/v1/saves/c1/economy/commands', rewardCommand('cmd_cross_1', 1), {
      cookie: bobCookie,
      headers,
    });
    expect(crossEconomy.statusCode).toBe(404);
    expect(errorOf(crossEconomy.body).code).toBe('NOT_FOUND');
    const crossPhone = await send(ctx.app, 'POST', '/api/v1/saves/c1/phone/sync', {}, { cookie: bobCookie, headers });
    expect(crossPhone.statusCode).toBe(404);

    // 同名旧存档：只有 saves.save_json、没有 character_heads，不得自动升级/覆盖
    await withDb(ctx, (db) => {
      const alice = db.raw.prepare('SELECT id FROM users WHERE username_normalized = ?').get('bs_legacy') as { id: string };
      const now = new Date(FIXED_NOW).toISOString();
      db.raw
        .prepare(
          `INSERT INTO saves (user_id, character_id, server_revision, schema_version, content_version, save_json, summary_json, size_bytes, created_at, updated_at, deleted_at)
           VALUES (?, ?, 1, 2, 'old', ?, '{}', 2, ?, ?, NULL)`,
        )
        .run(alice.id, 'c_legacy', '{}', now, now);
    });
    const legacyEconomy = await send(
      ctx.app,
      'POST',
      '/api/v1/saves/c_legacy/economy/commands',
      rewardCommand('cmd_legacy_1', 1),
      { cookie, headers },
    );
    expect(legacyEconomy.statusCode).toBe(409);
    expect(errorOf(legacyEconomy.body)).toMatchObject({
      code: 'DATA_EPOCH_STALE',
      details: { reason: 'legacy_save_not_supported' },
    });
    const legacyPhone = await send(ctx.app, 'POST', '/api/v1/saves/c_legacy/phone/sync', {}, { cookie, headers });
    expect(legacyPhone.statusCode).toBe(409);
    expect(errorOf(legacyPhone.body).code).toBe('DATA_EPOCH_STALE');
    await withDb(ctx, (db) => {
      const legacy = db.raw.prepare('SELECT save_json, server_revision FROM saves WHERE character_id = ?').get('c_legacy') as { save_json: string; server_revision: number };
      expect(legacy).toMatchObject({ save_json: '{}', server_revision: 1 });
      const ops = db.raw.prepare('SELECT COUNT(*) AS n FROM economy_operations WHERE character_id = ?').get('c_legacy') as { n: number };
      expect(ops.n).toBe(0);
    });

    // 业务规则失败（奖励金额超上限）整笔回滚：无版本推进、无账单、无域变更
    const invalid = await send(
      ctx.app,
      'POST',
      '/api/v1/saves/c1/economy/commands',
      {
        commandId: 'cmd_invalid_1',
        expectedServerRevision: 1,
        command: { kind: 'claim_reward', eventId: 'ev:too_big', rewardKind: 'work', amount: 999 },
      },
      { cookie, headers },
    );
    expect(invalid.statusCode).toBe(400);
    await withDb(ctx, (db) => {
      const head = db.raw.prepare('SELECT version FROM character_heads WHERE character_id = ?').get('c1') as { version: number };
      expect(head.version).toBe(1);
      const save = db.raw.prepare('SELECT server_revision FROM saves WHERE character_id = ?').get('c1') as { server_revision: number };
      expect(save.server_revision).toBe(1);
      const ops = db.raw.prepare('SELECT COUNT(*) AS n FROM economy_operations WHERE character_id = ?').get('c1') as { n: number };
      expect(ops.n).toBe(0);
      const core = db.raw.prepare("SELECT domain_version FROM character_domains WHERE character_id = ? AND domain_key = 'core'").get('c1') as { domain_version: number };
      expect(core.domain_version).toBe(1);
    });
  });

  it('KitchenAccessStore 票据绑定：writer 会话/代次/数据代次任一不符都拒绝，过期清理', () => {
    let id = 0;
    const store = new KitchenAccessStore({ newId: () => `access_${++id}` });
    const base = {
      userId: 'u1',
      characterId: 'c1',
      sessionTokenHash: 'token_hash_1',
      generation: 1,
      playSessionId: 'session_tab_a_01',
      writerEpoch: 1,
      dataEpoch: 1,
      mapId: 'home' as const,
      nowMs: 10_000,
    };
    const issued = store.issue(base);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    const accessId = issued.record.accessId;
    expect(issued.record).toMatchObject({
      playSessionId: 'session_tab_a_01',
      writerEpoch: 1,
      dataEpoch: 1,
    });

    const verifyBase = { ...base, accessId };
    expect(store.verify(verifyBase)).not.toBeNull();
    // 同一登录 Cookie 下的新标签页 / 新 writer 代次 / 新数据代次都拿不到旧票据
    expect(store.verify({ ...verifyBase, playSessionId: 'session_tab_b_01' })).toBeNull();
    expect(store.verify({ ...verifyBase, writerEpoch: 2 })).toBeNull();
    expect(store.verify({ ...verifyBase, dataEpoch: 2 })).toBeNull();
    // 不匹配的 release 不注销当前有效票据
    expect(store.release({ ...verifyBase, writerEpoch: 2 })).toBe(false);
    expect(store.current('u1', 'c1')?.accessId).toBe(accessId);
    expect(store.release(verifyBase)).toBe(true);
    expect(store.current('u1', 'c1')).toBeUndefined();

    // 过期票据无法校验与释放
    const second = store.issue({ ...base, playSessionId: 'session_tab_a_02', nowMs: 20_000 });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const expiredAt = 20_000 + KITCHEN_ACCESS_TTL_MS + 1;
    expect(store.verify({ ...base, accessId: second.record.accessId, playSessionId: 'session_tab_a_02', nowMs: expiredAt })).toBeNull();
    expect(store.current('u1', 'c1')).toBeUndefined();
  });
});
