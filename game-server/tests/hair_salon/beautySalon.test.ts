/**
 * 52 号服务端权威测试：MAX_CHARACTERS 默认 4、DB v11 迁移、顾客美容原子消费、玩家动作保护权威外观、
 * 三岗位服务工单（签发/按序推进/收银结算/取消/防通用 claim_reward 绕过/按角色接管拒绝）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EconomyCommandResult, EconomyProjectionDto } from '../../../shared/protocol.ts';
import type { GetCharacterMapResult, SubmitActionsResult } from '../../../shared/save/playProtocol.ts';
import { loadConfig } from '../../src/config.ts';
import { LATEST_DB_VERSION, openDb } from '../../src/db.ts';
import { createPlayCharacter, registerAccount, openPlaySession, type PlaySession } from '../playCharacterFixture.ts';
import { createBody } from '../characterFixture.ts';
import { createTestApp, errorOf, sendWithObservedClock as send, sessionCookieOf, type TestApp } from '../helpers.ts';

const ctxs: TestApp[] = [];
afterEach(async () => {
  while (ctxs.length) await ctxs.pop()!.cleanup();
});

let seq = 0;
const cid = (prefix = 'cmd'): string => `${prefix}_${(++seq).toString(36).padStart(6, '0')}`;
/** 2026-12-12 10:00 Asia/Shanghai（美容院营业时间 08:00–21:00 内） */
const OPEN_TIME_MS = Date.UTC(2026, 11, 12, 2, 0, 0);

const actionEnvelope = (opId: string, sequence: number, action: Record<string, unknown>): Record<string, unknown> => ({
  opId,
  sequence,
  mapId: 'home',
  dependsOn: [],
  action,
});

async function setupSalon() {
  const now = OPEN_TIME_MS;
  const ctx = await createTestApp(
    { maxCharacters: 4, registerPerHour: 1000, loginPerQuarterHour: 1000, takeoverPerQuarterHour: 1000 },
    { nowMs: () => now, weather: { upstreamEnabled: false } },
  );
  ctxs.push(ctx);
  const app = ctx.app;
  const username = `bs_user_${(++seq).toString(36)}`;
  const password = 'correct horse battery';
  const { cookie } = await registerAccount(app, username, password);
  const writers = new Map<string, PlaySession>();
  const writerOf = (characterId = 'c1'): PlaySession => {
    const writer = writers.get(characterId);
    if (!writer) throw new Error(`角色 ${characterId} 没有打开的写入会话`);
    return writer;
  };
  const addCharacter = async (characterId: string) => {
    await createPlayCharacter(app, cookie, characterId);
    const sessionId = 'sess_bs_' + (++seq).toString(36) + '_' + characterId;
    writers.set(characterId, await openPlaySession(app, cookie, characterId, sessionId));
  };
  await addCharacter('c1');

  const exec = (command: Record<string, unknown>, opts: { cookie?: string; characterId?: string; commandId?: string } = {}) => {
    const characterId = opts.characterId ?? 'c1';
    return send(
      app,
      'POST',
      `/api/v1/saves/${characterId}/economy/commands`,
      { commandId: opts.commandId ?? cid('ec'), expectedServerRevision: null, command },
      { cookie: opts.cookie ?? cookie, headers: writerOf(characterId).headers },
    );
  };
  const projection = async (characterId = 'c1'): Promise<EconomyProjectionDto> =>
    (await send(app, 'GET', `/api/v1/saves/${characterId}/economy`, undefined, { cookie })).json<EconomyProjectionDto>();
  const submitActions = (characterId: string, version: number, batchId: string, actions: Array<Record<string, unknown>>) => {
    const writer = writerOf(characterId);
    return send(
      app,
      'POST',
      `/api/v1/characters/${characterId}/actions`,
      {
        sessionId: writer.sessionId,
        writerEpoch: writer.writerEpoch,
        dataEpoch: writer.dataEpoch,
        version,
        batchId,
        actions,
      },
      { cookie, headers: writer.headers },
    );
  };
  return { app, cookie, username, password, addCharacter, exec, projection, submitActions };
}

describe('52 号配置与 DB v11 迁移', () => {
  it('默认每个账号最多创建 4 个角色（可由 MAX_CHARACTERS 配置），第 5 个角色被 409 SAVE_LIMIT 拒绝', async () => {
    expect(loadConfig({}).maxCharacters).toBe(4);
    expect(loadConfig({ MAX_CHARACTERS: '6' }).maxCharacters).toBe(6);

    const ctx = await setupSalon();
    for (const id of ['c2', 'c3', 'c4']) {
      const r = await send(ctx.app, 'POST', '/api/v1/characters', createBody(id), { cookie: ctx.cookie });
      expect(r.statusCode, r.body).toBe(200);
    }
    const fifth = await send(ctx.app, 'POST', '/api/v1/characters', createBody('c5'), { cookie: ctx.cookie });
    expect(fifth.statusCode, fifth.body).toBe(409);
    expect(errorOf(fifth.json()).code).toBe('SAVE_LIMIT');
  });

  it('数据库迁移至 v11：存在 service_work_tasks 表且重复打开幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'xw-v11-'));
    try {
      const file = join(dir, 'test.sqlite');
      const db1 = openDb(file);
      expect(db1.version).toBe(LATEST_DB_VERSION);
      expect(LATEST_DB_VERSION).toBeGreaterThanOrEqual(11);
      const tbl = db1.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'service_work_tasks'").get();
      expect(tbl).toBeDefined();
      db1.close();
      const db2 = openDb(file);
      expect(db2.version).toBe(LATEST_DB_VERSION);
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('52 号 T06 / T07 / T10 / T12 / T18: 美容院顾客权威消费、防绕过与三岗位工单', () => {
  it('T06 / T07：顾客消费原子扣款+找零+写入权威外观；普通玩家动作不得篡改发型/发色/瞳色，但仍允许改衣服与免费肤色', async () => {
    const ctx = await setupSalon();
    const econBefore = await ctx.projection();
    expect(econBefore.coins).toBe(60);
    // 用随身钱包里的全部 60 币购买波波头(6) + 星河银发(12) + 蓝色瞳孔(5) = 23 币，找 37 币
    const buy = await ctx.exec({
      kind: 'beauty_service_purchase',
      orderId: 'ord_1',
      serviceIds: ['svc:hair_bob', 'svc:hairc_silver', 'svc:eyeColor_blue'],
      paid: econBefore.cashWallet,
    });
    expect(buy.statusCode, buy.body).toBe(200);
    const body = buy.json<EconomyCommandResult>();
    expect(body.detail?.total).toBe(23);
    expect(body.detail?.change).toBe(37);
    expect(body.projection.coins).toBe(60 - 23);
    expect(body.projection.beautyAppearance).toMatchObject({
      hairStyle: 'hair_bob',
      hairColor: 'hairc_silver',
      eyes: 'blue',
    });

    // 重复买完全相同的当前外观应被拒绝
    const sameAgain = await ctx.exec({
      kind: 'beauty_service_purchase',
      orderId: 'ord_2',
      serviceIds: ['svc:hair_bob'],
      paid: { bill_10: 1 },
    });
    expect(sameAgain.statusCode).toBe(400);

    // 现行业务写入走 /characters/:id/actions：尝试用旧发型/旧瞳色覆盖权威美容字段，
    // 同时合法改蓝裙与免费肤色。衣服与肤色生效，受保护发型/发色/瞳色绝不被动作改写。
    const actRes = await ctx.submitActions('c1', body.serverRevision, 'batch_beauty_guard', [
      actionEnvelope('op_outfit_tamper', 1, {
        type: 'setOutfit',
        subject: 'self',
        outfit: { dress: 'dress_blue', hairStyle: 'hair_twin', hairColor: 'hairc_pink' },
      }),
      actionEnvelope('op_skin_free', 2, { type: 'setAppearance', appearance: { skin: 'honey' } }),
      actionEnvelope('op_eyes_tamper', 3, { type: 'setAppearance', appearance: { eyes: 'green' } }),
    ]);
    expect(actRes.statusCode, actRes.body).toBe(200);
    const act = actRes.json<SubmitActionsResult>();
    expect(act.results).toEqual([
      { opId: 'op_outfit_tamper', status: 'applied', version: body.serverRevision + 1 },
      { opId: 'op_skin_free', status: 'applied', version: body.serverRevision + 2 },
      { opId: 'op_eyes_tamper', status: 'rejected', reason: 'not_authorized' },
    ]);
    expect(act.version).toBe(body.serverRevision + 2);

    const mapRes = await send(ctx.app, 'GET', '/api/v1/characters/c1/maps/home', undefined, { cookie: ctx.cookie });
    expect(mapRes.statusCode, mapRes.body).toBe(200);
    const profile = mapRes.json<GetCharacterMapResult>().view.profile as {
      appearance: Record<string, string>;
      outfit: Record<string, string>;
    };
    expect(profile.appearance.skin).toBe('honey');
    expect(profile.outfit.dress).toBe('dress_blue');
    // 受保护美容字段绝不被普通动作回滚或绕过
    expect(profile.appearance.eyes).toBe('blue');
    expect(profile.outfit.hairStyle).toBe('hair_bob');
    expect(profile.outfit.hairColor).toBe('hairc_silver');
    const after = await ctx.projection();
    expect(after.coins).toBe(37);
    expect(after.beautyAppearance).toMatchObject({
      hairStyle: 'hair_bob',
      hairColor: 'hairc_silver',
      eyes: 'blue',
    });
  });

  it('T10 / T12：打工工单完整闭环（签发→顺序推进→收银结算发薪→NPC 外观持久化）；未完成/错找零/重复领薪/通用 claim_reward 绕过全部拒绝', async () => {
    const ctx = await setupSalon();

    // 通用 claim_reward 试图伪造美容院工资：必须拒绝
    const fakeClaim = await ctx.exec({ kind: 'claim_reward', eventId: 'work:hair_salon:fake_1', rewardKind: 'work', amount: 15 });
    expect(fakeClaim.statusCode).toBe(400);

    // 签发发型师 L2 工单：长卷发 + 樱花粉
    const issued = await ctx.exec({
      kind: 'issue_service_work',
      shop: 'hair_salon',
      role: 'hair_stylist',
      npcId: 'claire',
      level: 2,
      serviceIds: ['svc:hair_curly', 'svc:hairc_pink'],
      mathLevel: 2,
    });
    expect(issued.statusCode, issued.body).toBe(200);
    const task = issued.json<{ detail: { task: { taskId: string; total: number; expectedChange: number; salary: number; steps: Array<{ serviceId: string }> } } }>().detail.task;
    expect(task.total).toBe(18);
    expect(task.salary).toBeGreaterThanOrEqual(12);
    expect(task.salary).toBeLessThanOrEqual(15);

    // 同角色重复领单返回原单（幂等，一角色最多一活动单）
    const dupIssue = await ctx.exec({
      kind: 'issue_service_work',
      shop: 'hair_salon',
      role: 'hair_stylist',
      npcId: 'lily',
      level: 1,
      serviceIds: ['svc:hair_bob'],
    });
    expect(dupIssue.statusCode).toBe(200);
    expect(dupIssue.json<{ detail: { reused: boolean; task: { taskId: string } } }>().detail).toMatchObject({ reused: true, task: { taskId: task.taskId } });

    // 服务未完成时直接结算：必须拒绝
    const earlyComplete = await ctx.exec({ kind: 'complete_service_work', taskId: task.taskId, changeGiven: task.expectedChange });
    expect(earlyComplete.statusCode).toBe(400);

    // 错步序推进（跳过第 0 步直接推第 1 步）：必须拒绝
    const badStep = await ctx.exec({ kind: 'advance_service_work', taskId: task.taskId, stepIndex: 1, serviceId: task.steps[1].serviceId });
    expect(badStep.statusCode).toBe(400);

    // 按正确顺序推进全部步骤
    const s0 = await ctx.exec({ kind: 'advance_service_work', taskId: task.taskId, stepIndex: 0, serviceId: task.steps[0].serviceId });
    expect(s0.statusCode).toBe(200);
    const s1 = await ctx.exec({ kind: 'advance_service_work', taskId: task.taskId, stepIndex: 1, serviceId: task.steps[1].serviceId });
    expect(s1.statusCode).toBe(200);
    expect(s1.json<{ detail: { task: { status: string } } }>().detail.task.status).toBe('ready_checkout');

    // 找零算错：必须拒绝且不发薪
    const badChange = await ctx.exec({ kind: 'complete_service_work', taskId: task.taskId, changeGiven: task.expectedChange + 1 });
    expect(badChange.statusCode).toBe(400);

    // 正确找零结算：只发工资（店铺收入 18 币绝不进入员工钱包），且持久化 Claire 新外观
    const done = await ctx.exec({ kind: 'complete_service_work', taskId: task.taskId, changeGiven: task.expectedChange });
    expect(done.statusCode).toBe(200);
    const doneBody = done.json<EconomyCommandResult>();
    expect(doneBody.detail?.creditedAmount).toBe(task.salary);
    expect(doneBody.projection.coins).toBe(60 + task.salary);
    expect(doneBody.projection.npcBeautyOverrides?.claire).toMatchObject({
      hairStyle: 'hair_curly',
      hairColor: 'hairc_pink',
    });

    // 重复结算同一工单被 409 拒绝
    const again = await ctx.exec({ kind: 'complete_service_work', taskId: task.taskId, changeGiven: task.expectedChange });
    expect(again.statusCode).toBe(409);
  });

  it('T18：按角色被另一台设备接管后，旧设备对美容院消费与工单命令均返回 409 CHARACTER_KICKED', async () => {
    const ctx = await setupSalon();
    const claimA = await send(ctx.app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c1', takeover: false }, { cookie: ctx.cookie });
    expect(claimA.statusCode, claimA.body).toBe(200);
    const loginB = await send(ctx.app, 'POST', '/api/v1/auth/login', { username: ctx.username, password: ctx.password });
    expect(loginB.statusCode, loginB.body).toBe(200);
    const cookieB = sessionCookieOf(loginB.headers['set-cookie']);
    const claimB = await send(ctx.app, 'POST', '/api/v1/auth/character/claim', { characterId: 'c1', takeover: true }, { cookie: cookieB });
    expect(claimB.statusCode, claimB.body).toBe(200);

    const kickedBuy = await ctx.exec({ kind: 'beauty_service_purchase', orderId: 'k1', serviceIds: ['wash_bubble'], paid: { bill_10: 1 } }, { cookie: ctx.cookie });
    expect(kickedBuy.statusCode).toBe(409);
    expect(errorOf(kickedBuy.json()).code).toBe('CHARACTER_KICKED');

    const kickedWork = await ctx.exec(
      { kind: 'issue_service_work', shop: 'hair_salon', role: 'wash_assistant', npcId: 'claire', level: 1, serviceIds: ['wash_bubble'] },
      { cookie: ctx.cookie },
    );
    expect(kickedWork.statusCode).toBe(409);
    expect(errorOf(kickedWork.json()).code).toBe('CHARACTER_KICKED');
  });

  it('T23：发薪重复 commandId 幂等、结算后美容消费只扣一次款并持久化权威外观、玩家动作不回滚发型与余额', async () => {
    const ctx = await setupSalon();
    const issue = await ctx.exec({
      kind: 'issue_service_work',
      shop: 'hair_salon',
      role: 'wash_assistant',
      npcId: 'claire',
      level: 1,
      serviceIds: ['wash_bubble'],
    });
    expect(issue.statusCode).toBe(200);
    const task = issue.json<{ detail: { task: { taskId: string; expectedChange: number; salary: number; steps: Array<{ serviceId: string }> } } }>().detail.task;
    await ctx.exec({ kind: 'advance_service_work', taskId: task.taskId, stepIndex: 0, serviceId: task.steps[0].serviceId });

    const settleCmdId = cid('settle_idem');
    const firstSettle = await ctx.exec({ kind: 'complete_service_work', taskId: task.taskId, changeGiven: task.expectedChange }, { commandId: settleCmdId });
    expect(firstSettle.statusCode, firstSettle.body).toBe(200);
    const body1 = firstSettle.json<EconomyCommandResult>();
    expect(body1.replayed).toBe(false);
    expect(body1.projection.coins).toBe(60 + task.salary);

    // 响应丢失后以完全相同的 commandId 重试：replayed=true，工资绝不双发
    const replaySettle = await ctx.exec({ kind: 'complete_service_work', taskId: task.taskId, changeGiven: task.expectedChange }, { commandId: settleCmdId });
    expect(replaySettle.statusCode, replaySettle.body).toBe(200);
    const body2 = replaySettle.json<EconomyCommandResult>();
    expect(body2.replayed).toBe(true);
    expect(body2.serverRevision).toBe(body1.serverRevision);
    expect(body2.projection.coins).toBe(60 + task.salary);

    // 先让玩家花钱改发型，再用携带旧发型的玩家动作与关窗帘动作合并：权威发型与工资余额绝不被回滚
    const buyHair = await ctx.exec({
      kind: 'beauty_service_purchase',
      orderId: cid('hair_buy'),
      serviceIds: ['svc:hair_bob'],
      paid: body1.projection.cashWallet,
    });
    expect(buyHair.statusCode, buyHair.body).toBe(200);
    const afterBuy = buyHair.json<EconomyCommandResult>();
    expect(afterBuy.projection.beautyAppearance?.hairStyle).toBe('hair_bob');
    expect(afterBuy.projection.coins).toBe(body1.projection.coins - 6);
    const actRes = await ctx.submitActions('c1', afterBuy.serverRevision, 'batch_beauty_stale', [
      actionEnvelope('op_stale_hair', 1, { type: 'setOutfit', subject: 'self', outfit: { hairStyle: 'hair_ponytail' } }),
      actionEnvelope('op_close_curtains', 2, { type: 'setCurtains', room: 'home', open: false }),
    ]);
    expect(actRes.statusCode, actRes.body).toBe(200);
    const act = actRes.json<SubmitActionsResult>();
    expect(act.results).toEqual([
      { opId: 'op_stale_hair', status: 'applied', version: afterBuy.serverRevision + 1 },
      { opId: 'op_close_curtains', status: 'applied', version: afterBuy.serverRevision + 2 },
    ]);
    const homeRes = await send(ctx.app, 'GET', '/api/v1/characters/c1/maps/home', undefined, { cookie: ctx.cookie });
    expect(homeRes.statusCode, homeRes.body).toBe(200);
    const homeView = homeRes.json<GetCharacterMapResult>().view;
    const homeProfile = homeView.profile as { outfit: Record<string, string> };
    expect(homeProfile.outfit.hairStyle).toBe('hair_bob');
    const rooms = homeView.rooms as Array<Record<string, unknown>>;
    expect(rooms[0].curtainsOpen).toBe(false);
    const readAfter = await ctx.projection();
    expect(readAfter.beautyAppearance?.hairStyle).toBe('hair_bob');
    expect(readAfter.coins).toBe(afterBuy.projection.coins);
  });

  it('T23：钱包空间装满时领薪返回 400 WALLET_CAPACITY_EXCEEDED 且不结算工单；存入银行腾出空间后重试只发一次工资', async () => {
    const ctx = await setupSalon();

    // 先经真实超市打工任务赚 30 币（3 笔完成），再在银行柜台把 90 币等额换成
    // 12 张 5 币纸币 + 30 枚 1 币硬币，正好占满基础钱包的纸币夹与硬币袋（均为 12 / 30 格）。
    for (let i = 0; i < 3; i++) {
      const issueMarket = await ctx.exec({
        kind: 'issue_market_work_task',
        shiftId: `shift_0${i}`,
        jobKind: 'stock_clerk',
        difficultyTier: 1,
        targets: [{ sku: 'milk', qty: 1 }],
      });
      expect(issueMarket.statusCode, issueMarket.body).toBe(200);
      const marketTaskId = issueMarket.json<{ detail: { taskId: string } }>().detail.taskId;
      const doneMarket = await ctx.exec({
        kind: 'complete_market_work',
        taskId: marketTaskId,
        jobKind: 'stock_clerk',
        completedTargets: [{ sku: 'milk', qty: 1 }],
        independent: true,
        hintsUsed: 0,
      });
      expect(doneMarket.statusCode, doneMarket.body).toBe(200);
    }
    const earned = await ctx.projection();
    expect(earned.coins).toBe(90);
    const fillWallet = await ctx.exec({
      kind: 'bank_exchange',
      give: earned.cashWallet,
      receive: { bill_5: 12, coin_1: 30 },
    });
    expect(fillWallet.statusCode, fillWallet.body).toBe(200);
    const fullWallet = fillWallet.json<EconomyCommandResult>().projection;
    expect(fullWallet.coins).toBe(90);
    expect(fullWallet.cashWallet).toMatchObject({ bill_5: 12, coin_1: 30 });

    const issue = await ctx.exec({
      kind: 'issue_service_work',
      shop: 'hair_salon',
      role: 'wash_assistant',
      npcId: 'claire',
      level: 1,
      serviceIds: ['wash_bubble'],
    });
    expect(issue.statusCode).toBe(200);
    const task = issue.json<{ detail: { task: { taskId: string; expectedChange: number; salary: number; steps: Array<{ serviceId: string }> } } }>().detail.task;
    await ctx.exec({ kind: 'advance_service_work', taskId: task.taskId, stepIndex: 0, serviceId: task.steps[0].serviceId });

    const rejected = await ctx.exec({ kind: 'complete_service_work', taskId: task.taskId, changeGiven: task.expectedChange });
    expect(rejected.statusCode).toBe(400);
    expect(errorOf(rejected.body).code).toBe('WALLET_CAPACITY_EXCEEDED');
    const afterReject = await ctx.projection();
    expect(afterReject.coins).toBe(90);
    expect(afterReject.serviceWork?.status).toBe('ready_checkout');

    // 存银行 25 币（5 张 5 元纸币）+ 存钱罐 10 枚 1 元硬币，腾出纸币与硬币格后重试结算
    const dep = await ctx.exec({ kind: 'bank_deposit', cash: { bill_5: 5 } });
    expect(dep.statusCode).toBe(200);
    const piggy = await ctx.exec({ kind: 'piggy_deposit', cash: { coin_1: 10 } });
    expect(piggy.statusCode).toBe(200);

    const settled = await ctx.exec({ kind: 'complete_service_work', taskId: task.taskId, changeGiven: task.expectedChange });
    expect(settled.statusCode).toBe(200);
    const body = settled.json<{ projection: { coins: number } }>();
    expect(body.projection.coins).toBe(90 - 35 + task.salary);

    // 已结清工单再领仍返回 409
    const dup = await ctx.exec({ kind: 'complete_service_work', taskId: task.taskId, changeGiven: task.expectedChange });
    expect(dup.statusCode).toBe(409);
  });
});
