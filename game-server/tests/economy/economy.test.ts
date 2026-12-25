import { afterEach, describe, expect, it } from 'vitest';
import {
  computeCapacityAwarePayout,
  MS_PER_DAY,
  payCashFromWallet,
  sumCash,
} from '../../../shared/economy/economy.ts';
import type { EconomyCommandResult, EconomyProjectionDto } from '../../../shared/protocol.ts';
import { registerAccount, createPlayCharacter, openPlaySession } from '../playCharacterFixture.ts';
import { createTestApp, errorOf, sendWithObservedClock as send, type TestApp } from '../helpers.ts';

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

let seq = 0;
const rid = (): string => `eco_${(++seq).toString(36).padStart(8, '0')}`;

describe('Doc 37 M4/M6 — 权威经济、容量感知找零、星光银行存单与服务器时间单利', () => {
  it('容量感知最优出钞：28/30 枚硬币付 50 买 41 找零 9 自动出 5 纸币 + 2×2 硬币不卡死', () => {
    const wallet = {
      coin_1: 28,
      coin_2: 0,
      coin_5: 0,
      bill_5: 0,
      bill_10: 0,
      bill_20: 0,
      bill_50: 1,
    };
    const res = payCashFromWallet(wallet, 41, { bill_50: 1 }, 'starter', 0);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.changeAmount).toBe(9);
      expect(res.change.bill_5).toBe(1);
      expect(res.change.coin_2).toBe(2);
      expect(res.change.coin_5).toBe(0);
      expect(sumCash(res.nextWallet)).toBe(sumCash(wallet) - 41);
    }

    // 真正装不下时给出明确引导语（例如 30/30 硬币满且要找 3 币）
    const fullFail = computeCapacityAwarePayout(3, 10, 0);
    expect(fullFail.ok).toBe(false);
    if (!fullFail.ok) {
      expect(fullFail.reason).toBe('COINS_FULL');
      expect(fullFail.guidanceEn).toContain('piggy bank');
    }
  });

  it('服务端权威银行：等额兑换、存单存入/放家不能赎/满24h计息0.5+0.5整币/回退时钟不增息/幂等/过期版本写入拒绝', async () => {
    let clockMs = Date.UTC(2026, 11, 7, 10, 0, 0);
    const testApp = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => clockMs });
    ctx = testApp;
    const app = testApp.app;

    const { cookie } = await registerAccount(app, 'alice_eco');
    const { cookie: bob } = await registerAccount(app, 'bob_user');
    await createPlayCharacter(app, cookie, 'c1');
    const { headers } = await openPlaySession(app, cookie, 'c1', 'sess_eco_' + rid());
    const command = (commandId: string, expectedServerRevision: number, payload: Record<string, unknown>) =>
      send(
        app,
        'POST',
        '/api/v1/saves/c1/economy/commands',
        { commandId, expectedServerRevision, command: payload },
        { cookie, headers },
      );

    // 2) 银行柜台等额兑换：5 枚 1 币硬币 -> 1 张 5 币纸币
    const exCmdId = rid();
    const exRes = await command(exCmdId, 1, { kind: 'bank_exchange', give: { coin_1: 5 }, receive: { bill_5: 1 } });
    expect(exRes.statusCode, exRes.body).toBe(200);
    const exBody = exRes.json<EconomyCommandResult>();
    expect(exBody.projection.cashWallet.coin_1).toBe(1);
    expect(exBody.projection.cashWallet.bill_5).toBe(2);
    expect(exBody.projection.cashWallet.coin_5).toBe(1);
    expect(exBody.projection.coins).toBe(60);

    // 同 commandId 重试返回原结果不重复扣钱；不同 payload 报 409 REQUEST_ID_REUSED
    const replayRes = await command(exCmdId, 1, { kind: 'bank_exchange', give: { coin_1: 5 }, receive: { bill_5: 1 } });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json<EconomyCommandResult>().replayed).toBe(true);

    const mismatchRes = await command(exCmdId, 2, { kind: 'bank_exchange', give: { coin_5: 1 }, receive: { bill_5: 1 } });
    expect(mismatchRes.statusCode).toBe(409);

    // 非等值兑换直接拒绝
    const badEx = await command(rid(), 2, { kind: 'bank_exchange', give: { bill_5: 1 }, receive: { bill_10: 1 } });
    expect(badEx.statusCode).toBe(400);

    // 3) 银行存入 50 星光币（全部纸币）-> 生成存单并放入随身钱包
    const depRes = await command(rid(), 2, { kind: 'bank_deposit', cash: { bill_5: 2, bill_10: 2, bill_20: 1 } });
    expect(depRes.statusCode, depRes.body).toBe(200);
    const depBody = depRes.json<EconomyCommandResult>();
    const receiptId = String(depBody.detail?.receiptId);
    expect(depBody.projection.coins).toBe(10);
    expect(depBody.projection.walletReceipts).toContain(receiptId);

    // 4) 把存单放进家里存钱罐 -> 在银行尝试赎回必须被拒绝 RECEIPT_NOT_IN_WALLET
    const moveToPiggy = await command(rid(), depBody.serverRevision, { kind: 'piggy_transfer_receipt', receiptId, direction: 'to_piggy' });
    expect(moveToPiggy.statusCode, moveToPiggy.body).toBe(200);
    const revAfterPiggy = moveToPiggy.json<EconomyCommandResult>().serverRevision;

    const failRedeem = await command(rid(), revAfterPiggy, { kind: 'bank_withdraw_deposit', receiptId });
    expect(failRedeem.statusCode).toBe(400);

    // 5) 推进 1 天（50 币 * 1% = 0.50 币 = 50 cents，不足 1 币不能领整币）；时钟回退绝不增加利息
    clockMs += MS_PER_DAY;
    const day1 = (await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie })).json<EconomyProjectionDto>();
    expect(day1.fractionalInterestCents).toBe(50);
    expect(day1.claimableInterestCoins).toBe(0);

    // 再推进 1 天 -> 累计 100 cents = 1 整币，先拿回存单再赎回本金 + 整币利息
    clockMs += MS_PER_DAY;
    const moveBack = await command(rid(), revAfterPiggy, { kind: 'piggy_transfer_receipt', receiptId, direction: 'to_wallet' });
    expect(moveBack.statusCode, moveBack.body).toBe(200);
    const revBeforeRedeem = moveBack.json<EconomyCommandResult>().serverRevision;

    const redeemRes = await command(rid(), revBeforeRedeem, { kind: 'bank_withdraw_deposit', receiptId });
    expect(redeemRes.statusCode, redeemRes.body).toBe(200);
    const redeemBody = redeemRes.json<EconomyCommandResult>();
    expect(redeemBody.detail?.interestPaid).toBe(1);
    expect(redeemBody.projection.coins).toBe(61);
    expect(redeemBody.projection.walletReceipts).not.toContain(receiptId);

    // 6) 时钟回退一天，利息不再凭空增加
    clockMs -= MS_PER_DAY;
    const afterRollback = (await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie })).json<EconomyProjectionDto>();
    expect(afterRollback.fractionalInterestCents).toBe(0);

    // 7) 普通整档 PUT 已退役；现行业务写入只经经济命令且必须匹配服务端权威版本：
    // 携带过期版本试图存款被 409 SAVE_CONFLICT 拒绝，余额不变
    const stale = await command(rid(), redeemBody.serverRevision - 1, { kind: 'bank_deposit', cash: { coin_1: 1 } });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale.json()).code).toBe('SAVE_CONFLICT');
    const afterStale = (await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie })).json<EconomyProjectionDto>();
    expect(afterStale.coins).toBe(61);

    // 8) 跨用户访问被拒绝
    const crossUser = await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie: bob });
    expect(crossUser.statusCode).toBe(404);
  });
});
