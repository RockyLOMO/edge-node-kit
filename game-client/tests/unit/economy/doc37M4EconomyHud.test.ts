import { describe, expect, it } from 'vitest';
import { loadContent, freshSave } from '../../helpers';
import {
  accrueDepositInterest,
  canEquipWalletTier,
  claimFixedCashWithCapacity,
  computeCapacityAwarePayout,
  creditWithCapacity,
  emptyCashBag,
  executeBankExchange,
  payCashFromWallet,
  splitInterestCents,
  sumCash,
  walletUsage,
} from '../../../src/core/economy/currency';
import { resolveCarrySlots } from '../../../src/core/inventory/carrySlots';
import { applyAction } from '../../../src/core/rules';
import type { Action } from '../../../src/core/types';

const content = loadContent();

function run(save: ReturnType<typeof freshSave>, action: Action) {
  const ctx = { now: 1_780_000_000_000, journal: [] as never[] };
  applyAction(save, action, content, ctx);
  return ctx;
}

describe('Doc 37 M4: 共享经济规则、容量感知找零与统一 HUD 随身栏', () => {
  it('P0 补充项 #1：硬币接近上限（28/30）时找零 9 优先给 bill_5 + coin_2 + coin_2，不撞上限、不私自换已有硬币', () => {
    const wallet = {
      ...emptyCashBag(),
      coin_1: 28,
      bill_50: 1,
    };
    const res = payCashFromWallet(wallet, 41, { bill_50: 1 }, 'starter', 0);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.changeAmount).toBe(9);
    // 剩余硬币空位只有 2 个：选 bill_5(1纸) + coin_2×2(2币) = 9
    expect(res.change.bill_5).toBe(1);
    expect(res.change.coin_5).toBe(0);
    expect(res.change.coin_2).toBe(2);
    // 原有的 28 枚 coin_1 原封不动保留，绝不私自合币
    expect(res.nextWallet.coin_1).toBe(28);
    expect(sumCash(res.nextWallet)).toBe(sumCash(wallet) - 41);
    expect(walletUsage(res.nextWallet, 0, 'starter').fits).toBe(true);
  });

  it('P0 补充项 #1：硬币袋全满（30/30）且需找零 3（非 5 倍数）时拒绝结账并返回明确行动引导', () => {
    const wallet = {
      ...emptyCashBag(),
      coin_1: 30,
      bill_10: 1,
    };
    const res = payCashFromWallet(wallet, 7, { bill_10: 1 }, 'starter', 0);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe('COINS_FULL');
    expect(res.guidanceEn).toContain('Coins pocket is full');
    expect(res.guidanceZh).toContain('存钱罐');
  });

  it('银行大额赎回优先使用 bill_50 / bill_20 等高面额节省钱包槽位', () => {
    const payout = computeCapacityAwarePayout(125, 10, 10, { preferHighBills: true });
    expect(payout.ok).toBe(true);
    if (!payout.ok) return;
    expect(sumCash(payout.bag)).toBe(125);
    expect(payout.bag.bill_50).toBe(2);
    expect(payout.bag.bill_20).toBe(1);
    expect(payout.bag.bill_5).toBe(1);
    expect(payout.billsUsed).toBe(4);
    expect(payout.coinsUsed).toBe(0);
  });

  it('5 币硬币与 5 币纸币严格分存，银行柜台可等额互换且总额与容量严格守恒', () => {
    const save = freshSave(content);
    expect(save.inventory.cashWallet!.coin_5).toBe(1);
    expect(save.inventory.cashWallet!.bill_5).toBe(1);
    const totalBefore = save.inventory.coins;

    run(save, { type: 'bankExchange', give: { coin_5: 1 }, receive: { bill_5: 1 } });
    expect(save.inventory.cashWallet!.coin_5).toBe(0);
    expect(save.inventory.cashWallet!.bill_5).toBe(2);
    expect(save.inventory.coins).toBe(totalBefore);

    expect(() =>
      run(save, { type: 'bankExchange', give: { bill_5: 1 }, receive: { bill_10: 1 } }),
    ).toThrow();
  });

  it('家中存钱罐仅做真实面额存取与存单转移，取出时严格校验随身钱包容量', () => {
    const save = freshSave(content);
    const startCoins = save.inventory.coins;
    run(save, { type: 'piggyDeposit', cash: { bill_20: 1, coin_1: 2 } });
    expect(save.inventory.coins).toBe(startCoins - 22);
    expect(sumCash(save.inventory.piggyBank)).toBe(22);

    run(save, { type: 'piggyWithdraw', cash: { bill_20: 1 } });
    expect(save.inventory.coins).toBe(startCoins - 2);
    expect(sumCash(save.inventory.piggyBank)).toBe(2);

    // 存单在随身钱包与存钱罐间移动
    save.inventory.walletReceipts = ['rec_1'];
    run(save, { type: 'piggyTransferReceipt', receiptId: 'rec_1', direction: 'to_piggy' });
    expect(save.inventory.walletReceipts).toEqual([]);
    expect(save.inventory.piggyReceipts).toEqual(['rec_1']);
    run(save, { type: 'piggyTransferReceipt', receiptId: 'rec_1', direction: 'to_wallet' });
    expect(save.inventory.walletReceipts).toEqual(['rec_1']);
    expect(save.inventory.piggyReceipts).toEqual([]);
  });

  it('固定面额零花钱领取：钱包满时仅领能装下的面额，剩余面额原样保留在待领中', () => {
    const fullCoinsWallet = { ...emptyCashBag(), coin_1: 30 };
    const allowance = { ...emptyCashBag(), bill_10: 1, coin_5: 1 };
    const claim = claimFixedCashWithCapacity(fullCoinsWallet, allowance, 'starter', 0);
    expect(claim.creditedAmount).toBe(10);
    expect(claim.remainingAmount).toBe(5);
    expect(claim.fullyClaimed).toBe(false);
    expect(claim.credited.bill_10).toBe(1);
    expect(claim.remaining.coin_5).toBe(1);
    expect(claim.guidance?.reason).toBe('COINS_FULL');
  });

  it('银行单利惰性结算与单调时钟防回退：50 币 2 天 100 分 = 1 整币 + 0 分', () => {
    const t0 = 1_700_000_000_000;
    const t2d = t0 + 2 * 86_400_000 + 3600_000;
    const r = accrueDepositInterest(50, t0, t2d);
    expect(r.daysElapsed).toBe(2);
    expect(r.addedCents).toBe(100);
    expect(splitInterestCents(r.addedCents)).toEqual({ wholeCoins: 1, remainingCents: 0 });
    // 时钟回退不倒扣不重复计息
    const back = accrueDepositInterest(50, t2d, t0);
    expect(back.daysElapsed).toBe(0);
    expect(back.addedCents).toBe(0);
  });

  it('切换更小钱包档位时若当前钱币超出容量会被拒绝并给出引导', () => {
    const heavyBag = { ...emptyCashBag(), bill_10: 15 };
    const check = canEquipWalletTier(heavyBag, 0, 'starter');
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toBe('BILLS_FULL');

    const okCheck = canEquipWalletTier(heavyBag, 0, 'medium');
    expect(okCheck.ok).toBe(true);
  });

  it('ActorCarryBar 固定展示已实现的随身物品顺序（wallet → phone → backpack），无包时也始终可见（Doc 38 V5 §18.1）', () => {
    const save = freshSave(content);
    const slots = resolveCarrySlots(save);
    expect(slots.map((s) => s.id)).toEqual(['wallet', 'phone', 'backpack']);
  });

  it('星光币唯一货币与历史 stars 保留：旧档 stars=9 不清零，新奖励不再递增 stars', () => {
    const save = freshSave(content);
    save.inventory.stars = 9;
    run(save, { type: 'event', event: { type: 'find', discovery: 'd_town_tree' } });
    expect(save.inventory.stars).toBe(9);
    expect(save.inventory.coins).toBe(62);

    const creditRes = creditWithCapacity({ ...emptyCashBag(), bill_50: 12, coin_1: 30 }, 10, 'starter', 0);
    expect(creditRes.full).toBe(false);
    expect(creditRes.creditedAmount).toBe(0);
    expect(creditRes.uncreditedAmount).toBe(10);

    // 无效等额兑换拒绝
    const ex = executeBankExchange(emptyCashBag(), { coin_1: 5 }, { bill_5: 1 }, 'starter', 0);
    expect(ex.ok).toBe(false);
  });
});
