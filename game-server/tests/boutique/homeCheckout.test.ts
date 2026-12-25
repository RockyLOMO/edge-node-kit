/**
 * 70 号 T1 家居生活馆「帮忙收银」：共享确定性题面 + 服务端权威核验单测。
 *
 * 覆盖共享 pair/id 生成、意图白名单与整数字段边界、shop 解锁与地图限制、
 * 权威总价核对、过期/伪造轮次、独立/提示学习记录、奖励钱包幂等与无关待处理数据保持。
 */
import { describe, expect, it } from 'vitest';
import { emptyCashBag, starterCashBag, sumCash } from '../../../shared/economy/economy.ts';
import { defaultPhysicalInventory } from '../../../shared/inventory/inventory.ts';
import { homeCheckoutId, homeCheckoutPair } from '../../../shared/service/homeCheckout.ts';
import { validateProgressIntent, type ProgressIntent } from '../../../shared/save/progressIntents.ts';
import { gameContent } from '../../src/save/progress/content.ts';
import { INVALID_ACTION, ProgressIntentError } from '../../src/save/progress/errors.ts';
import { rewardCoins } from '../../src/save/progress/wallet.ts';
import { applyProgressIntent } from '../../src/save/progressIntents.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { makeBundle } from '../fixtures.ts';

const NOW = 1_700_000_000_000;
const CHAR_ID = 'c_home_checkout_1';

interface TestGood {
  readonly kind: 'furniture' | 'theme';
  readonly id: string;
  readonly unitPrice: number;
}

function good(kind: 'furniture' | 'theme', id: string, unitPrice: number): TestGood {
  return { kind, id, unitPrice };
}

function checkoutCatalog(): TestGood[] {
  const content = gameContent();
  const goods: TestGood[] = [];
  for (const [id, def] of content.furniture) {
    const price = def?.price;
    if (typeof price === 'number' && Number.isFinite(price)) goods.push(good('furniture', id, price));
  }
  for (const [id, def] of content.roomThemes) {
    const price = def?.price;
    if (typeof price === 'number' && Number.isFinite(price)) goods.push(good('theme', id, price));
  }
  return goods;
}

function promptFor(characterId: string, round: number, level: number): { pair: readonly [string, string]; answer: number } {
  const goods = checkoutCatalog();
  const pair = homeCheckoutPair(characterId, round, level, goods);
  if (!pair) throw new Error('测试目录应至少能组成两道收银题');
  const priceOf = (id: string): number => {
    const item = goods.find((entry) => entry.id === id);
    if (!item) throw new Error(`测试目录缺少商品 ${id}`);
    return item.unitPrice;
  };
  return { pair, answer: priceOf(pair[0]) + priceOf(pair[1]) };
}

function shopHelp(round: number, answer: number, outcome: 'independent' | 'hinted' = 'independent'): ProgressIntent {
  return { type: 'shopHelp', round, answer, outcome };
}

function makeSave(mutate: (save: AnyRecord) => void = () => {}): AnyRecord {
  const save = makeBundle(CHAR_ID).profiles[0] as AnyRecord;
  save.inventory.coins = sumCash(starterCashBag());
  save.inventory.cashWallet = starterCashBag();
  save.inventory.walletTier = 'starter';
  save.inventory.ownedWallets = ['starter'];
  save.inventory.walletReceipts = [];
  save.inventory.piggyReceipts = [];
  save.inventory.piggyBank = emptyCashBag();
  save.inventory.walletMigratedV2 = true;
  save.inventory.physical = defaultPhysicalInventory(CHAR_ID);
  save.inventory.ownedItems = [];
  save.inventory.ownedThemes = [];
  save.inventory.furniture = [];
  save.progress.unlocks = ['shop'];
  save.progress.storyFlags = {};
  save.progress.metrics = {};
  save.progress.claimedEventIds = [];
  save.progress.activeOrder = null;
  save.quests = [];
  save.learning.skills = {};
  save.learning.levels = {};
  save.learning.streaks = {};
  save.learning.recent = [];
  save.settings.curriculum = 'both';
  mutate(save);
  return save;
}

function expectInvalid(run: () => unknown): ProgressIntentError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ProgressIntentError);
    expect((error as ProgressIntentError).code).toBe(INVALID_ACTION);
    expect((error as Error).message).toMatch(/[一-鿿]/);
    return error as ProgressIntentError;
  }
  throw new Error('预期抛出 ProgressIntentError，但实际未抛出');
}

function rewardFor(characterId: string, round: number): number {
  const key = `shophelp:${homeCheckoutId(characterId, round)}`;
  const range = gameContent().economy.shopHelp.coins as [number, number];
  return rewardCoins(range, key);
}

describe('共享 homeCheckoutPair / homeCheckoutId', () => {
  it('按 kind/id 排序后用 characterId+round 洗牌，第一档第二件为整十价且两件不同', () => {
    const goods = [
      good('theme', 'b_theme', 30),
      good('furniture', 'z_chair', 35),
      good('furniture', 'a_table', 0),
      good('furniture', 'a_chair', 50),
      good('furniture', 'm_sofa', 49),
      good('theme', 'a_theme', 10),
    ];
    const pair = homeCheckoutPair('char_a', 0, 0, goods);
    expect(pair).not.toBeNull();
    const ids = pair as readonly [string, string];
    expect(homeCheckoutPair('char_a', 0, 0, goods.slice().reverse())).toEqual(ids);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids).not.toContain('a_table');
    expect(ids).not.toContain('a_chair');

    const prices = new Map(goods.map((item) => [item.id, item.unitPrice]));
    const firstPrice = prices.get(ids[0])!;
    const secondPrice = prices.get(ids[1])!;
    expect(firstPrice).toBeGreaterThanOrEqual(10);
    expect(firstPrice).toBeLessThanOrEqual(49);
    expect(secondPrice).toBeGreaterThanOrEqual(10);
    expect(secondPrice).toBeLessThanOrEqual(49);
    expect(secondPrice % 10).toBe(0);
    expect(firstPrice + secondPrice).toBeLessThanOrEqual(89);
  });

  it('需要两件不同商品：不足或第一档无整十第二件时返回 null，非第一档可正常取两件', () => {
    const single = [good('furniture', 'only', 20)];
    expect(homeCheckoutPair('c1', 0, 0, single)).toBeNull();
    expect(homeCheckoutPair('c1', 0, 1, single)).toBeNull();

    const noTens = [good('furniture', 'a', 12), good('theme', 'b', 15)];
    expect(homeCheckoutPair('c1', 0, 0, noTens)).toBeNull();
    const pair = homeCheckoutPair('c1', 0, 1, noTens);
    expect(pair).not.toBeNull();
    expect(new Set(pair as readonly [string, string]).size).toBe(2);

    const duplicateId = [good('furniture', 'same', 20), good('theme', 'same', 10)];
    expect(homeCheckoutPair('c1', 0, 0, duplicateId)).toBeNull();
    expect(homeCheckoutPair('c1', 0, 1, duplicateId)).toBeNull();
  });

  it('homeCheckoutId 稳定、区分角色/轮次且长度有界', () => {
    const id = homeCheckoutId('c1', 2);
    expect(id).toBe(homeCheckoutId('c1', 2));
    expect(id).not.toBe(homeCheckoutId('c1', 3));
    expect(id).not.toBe(homeCheckoutId('c2', 2));

    const longId = homeCheckoutId('x'.repeat(256), 1_000_000_000);
    expect(longId).toBe(homeCheckoutId('x'.repeat(256), 1_000_000_000));
    expect(longId.length).toBeLessThanOrEqual(64);
    expect(`shophelp:${longId}`.length).toBeLessThanOrEqual(96);
    expect(longId).not.toBe(homeCheckoutId(`${'x'.repeat(255)}y`, 1_000_000_000));
  });
});

describe('shared progressIntents shopHelp 形状校验', () => {
  it('接受新字段 round/answer/outcome（仅独立或提示），拒绝旧 orderId、skipped 与越界整数', () => {
    const accepted = validateProgressIntent({ type: 'shopHelp', round: 0, answer: 25, outcome: 'independent' });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.action).toEqual({ type: 'shopHelp', round: 0, answer: 25, outcome: 'independent' });
    expect(validateProgressIntent({ type: 'shopHelp', round: 99, answer: 99, outcome: 'hinted' }).ok).toBe(true);

    const rejected: unknown[] = [
      { type: 'shopHelp', round: 0, answer: 25, outcome: 'independent', orderId: 'old_order' },
      { type: 'shopHelp', orderId: 'old_order', outcome: 'independent' },
      { type: 'shopHelp', round: -1, answer: 25, outcome: 'independent' },
      { type: 'shopHelp', round: 1.5, answer: 25, outcome: 'independent' },
      { type: 'shopHelp', round: 1_000_000_001, answer: 25, outcome: 'independent' },
      { type: 'shopHelp', round: 0, answer: -1, outcome: 'independent' },
      { type: 'shopHelp', round: 0, answer: 20.5, outcome: 'independent' },
      { type: 'shopHelp', round: 0, answer: 100, outcome: 'independent' },
      { type: 'shopHelp', round: 0, answer: 25, outcome: 'skipped' },
      { type: 'shopHelp', round: 0, answer: 25 },
    ];
    for (const value of rejected) expect(validateProgressIntent(value).ok, JSON.stringify(value)).toBe(false);
  });
});

describe('applyProgressIntent shopHelp 服务端权威处理', () => {
  it('shop 已解锁时按真实总价发一次钱包奖励、记录独立学习并推进轮次/结清', () => {
    const save = makeSave();
    const prompt = promptFor(CHAR_ID, 0, 0);
    const before = sumCash(save.inventory.cashWallet);
    const piggyBefore = JSON.stringify(save.inventory.piggyBank);
    const reward = rewardFor(CHAR_ID, 0);

    expect(applyProgressIntent(save, shopHelp(0, prompt.answer, 'independent'), 'shop', NOW)).toBe(true);

    expect(save.inventory.coins).toBe(before + reward);
    expect(sumCash(save.inventory.cashWallet)).toBe(before + reward);
    expect(save.inventory.coins).toBe(sumCash(save.inventory.cashWallet));
    expect(JSON.stringify(save.inventory.piggyBank)).toBe(piggyBefore);
    expect(save.progress.metrics.shopHelp).toBe(1);
    expect(save.progress.claimedEventIds).toContain(`shophelp:${homeCheckoutId(CHAR_ID, 0)}`);
    expect(save.learning.skills['math.add100']).toEqual({ independent: 1, hinted: 0, skipped: 0 });
    expect(save.learning.streaks['math.add100']).toBe(1);
    expect(save.learning.levels['math.add100'] ?? 0).toBe(0);
    expect(save.learning.recent.at(-1)).toMatchObject({
      skillId: 'math.add100',
      outcome: 'independent',
      at: NOW,
      label: '帮忙收银',
    });
  });

  it('连续轮次按权威等级选题并各发一次奖励，独立连续 5 次调整难度', () => {
    const save = makeSave((s) => {
      s.learning.levels['math.add100'] = 0;
      s.learning.streaks['math.add100'] = 4;
    });
    const before = sumCash(save.inventory.cashWallet);
    const pendingOrder = {
      orderId: 'keep_order',
      source: 'walkin',
      npcId: 'claire',
      items: [{ recipe: 'cookie', qty: 1, toppings: [] }],
      mathTemplate: 'add20',
      seed: 7,
      tier: 1,
      level: 0,
      phase: 'math',
      completedSteps: 0,
      commandId: 'keep_order',
      createdAt: NOW,
    };
    save.progress.activeOrder = pendingOrder;
    save.progress.wishCursor = 4;
    save.progress.recentOrderSignatures = ['keep_signature'];

    const first = promptFor(CHAR_ID, 0, 0);
    expect(applyProgressIntent(save, shopHelp(0, first.answer, 'independent'), 'shop', NOW)).toBe(true);
    expect(save.learning.levels['math.add100']).toBe(1);
    expect(save.learning.streaks['math.add100']).toBe(0);
    expect(save.progress.metrics.shopHelp).toBe(1);

    const second = promptFor(CHAR_ID, 1, 1);
    expect(applyProgressIntent(save, shopHelp(1, second.answer, 'independent'), 'shop', NOW)).toBe(true);
    expect(save.progress.metrics.shopHelp).toBe(2);
    expect(save.progress.claimedEventIds).toEqual(
      expect.arrayContaining([`shophelp:${homeCheckoutId(CHAR_ID, 0)}`, `shophelp:${homeCheckoutId(CHAR_ID, 1)}`]),
    );
    expect(save.inventory.coins).toBe(before + rewardFor(CHAR_ID, 0) + rewardFor(CHAR_ID, 1));
    expect(save.progress.activeOrder).toEqual(pendingOrder);
    expect(save.progress.wishCursor).toBe(4);
    expect(save.progress.recentOrderSignatures).toEqual(['keep_signature']);
  });

  it('提示后完成仍发同样的奖励，但学习按 hinted 记录并降低难度', () => {
    const setup = (s: AnyRecord): void => {
      s.learning.levels['math.add100'] = 1;
      s.learning.streaks['math.add100'] = 2;
    };
    const independentSave = makeSave(setup);
    const hintedSave = makeSave(setup);
    const prompt = promptFor(CHAR_ID, 0, 1);
    const before = sumCash(independentSave.inventory.cashWallet);

    expect(applyProgressIntent(independentSave, shopHelp(0, prompt.answer, 'independent'), 'shop', NOW)).toBe(true);
    expect(applyProgressIntent(hintedSave, shopHelp(0, prompt.answer, 'hinted'), 'shop', NOW)).toBe(true);

    expect(independentSave.inventory.coins).toBe(before + rewardFor(CHAR_ID, 0));
    expect(hintedSave.inventory.coins).toBe(independentSave.inventory.coins);
    expect(hintedSave.progress.metrics.shopHelp).toBe(1);
    expect(hintedSave.learning.skills['math.add100']).toEqual({ independent: 0, hinted: 1, skipped: 0 });
    expect(hintedSave.learning.levels['math.add100']).toBe(0);
    expect(hintedSave.learning.streaks['math.add100']).toBe(0);
    expect(hintedSave.learning.recent.at(-1)).toMatchObject({ outcome: 'hinted', label: '帮忙收银' });
    expect(independentSave.learning.levels['math.add100']).toBe(1);
    expect(independentSave.learning.streaks['math.add100']).toBe(3);
  });

  it('拒绝算错的合计且不扣款不改存档', () => {
    const save = makeSave();
    const prompt = promptFor(CHAR_ID, 0, 0);
    const snapshot = JSON.stringify(save);

    const err = expectInvalid(() => applyProgressIntent(save, shopHelp(0, prompt.answer + 1, 'independent'), 'shop', NOW));
    expect(err.message).toMatch(/总价/);
    expect(JSON.stringify(save)).toBe(snapshot);

    expectInvalid(() => applyProgressIntent(save, shopHelp(0, 100, 'independent'), 'shop', NOW));
    expect(JSON.stringify(save)).toBe(snapshot);
  });

  it('拒绝伪造或过期的轮次且不产生任何修改', () => {
    const future = makeSave();
    const futurePrompt = promptFor(CHAR_ID, 1, 0);
    const futureSnapshot = JSON.stringify(future);
    const futureErr = expectInvalid(() =>
      applyProgressIntent(future, shopHelp(1, futurePrompt.answer, 'independent'), 'shop', NOW),
    );
    expect(futureErr.message).toMatch(/轮次/);
    expect(JSON.stringify(future)).toBe(futureSnapshot);

    const stale = makeSave((s) => {
      s.progress.metrics.shopHelp = 2;
    });
    const stalePrompt = promptFor(CHAR_ID, 1, 0);
    const staleSnapshot = JSON.stringify(stale);
    const staleErr = expectInvalid(() =>
      applyProgressIntent(stale, shopHelp(1, stalePrompt.answer, 'independent'), 'shop', NOW),
    );
    expect(staleErr.message).toMatch(/过期|轮次/);
    expect(JSON.stringify(stale)).toBe(staleSnapshot);
  });

  it('只允许已解锁的 shop 地图，其他地图与未解锁店铺全部拒绝', () => {
    const prompt = promptFor(CHAR_ID, 0, 0);

    const locked = makeSave((s) => {
      s.progress.unlocks = [];
    });
    const lockedSnapshot = JSON.stringify(locked);
    const lockedErr = expectInvalid(() =>
      applyProgressIntent(locked, shopHelp(0, prompt.answer, 'independent'), 'shop', NOW),
    );
    expect(lockedErr.message).toMatch(/开放/);
    expect(JSON.stringify(locked)).toBe(lockedSnapshot);

    for (const map of ['home', 'supermarket', 'bakery', 'boutique', 'town', '']) {
      const save = makeSave();
      const snapshot = JSON.stringify(save);
      const err = expectInvalid(() => applyProgressIntent(save, shopHelp(0, prompt.answer, 'independent'), map, NOW));
      expect(err.message).toMatch(/家居生活馆/);
      expect(JSON.stringify(save)).toBe(snapshot);
    }
  });

  it('同一轮重复提交按过期拒绝；已存在的奖励键也不再发钱或改存档', () => {
    const save = makeSave();
    const prompt = promptFor(CHAR_ID, 0, 0);
    expect(applyProgressIntent(save, shopHelp(0, prompt.answer, 'independent'), 'shop', NOW)).toBe(true);
    const afterFirst = JSON.stringify(save);
    const duplicateErr = expectInvalid(() =>
      applyProgressIntent(save, shopHelp(0, prompt.answer, 'independent'), 'shop', NOW),
    );
    expect(duplicateErr.message).toMatch(/过期|轮次/);
    expect(JSON.stringify(save)).toBe(afterFirst);

    const claimedKey = `shophelp:${homeCheckoutId(CHAR_ID, 0)}`;
    const preseeded = makeSave((s) => {
      s.progress.claimedEventIds = [claimedKey];
    });
    const preSnapshot = JSON.stringify(preseeded);
    expect(applyProgressIntent(preseeded, shopHelp(0, prompt.answer, 'independent'), 'shop', NOW)).toBe(true);
    expect(JSON.stringify(preseeded)).toBe(preSnapshot);
  });

  it('处理成功后会调用既有 settle 推进可结清的任务', () => {
    const save = makeSave((s) => {
      s.quests = [
        {
          questId: 'q_shop_help_pay',
          characterId: CHAR_ID,
          templateId: 'wish_bakery_party_big',
          kind: 'wish',
          title: '★★★ 小熊的派对大单',
          scene: 'bakery',
          npc: 'bear',
          params: { npc: 'bear', recipe: 'cookie', recipe2: 'pudding' },
          seed: 1,
          stepIndex: 3,
          stepState: { done: [], flag: false },
          cooked: [],
          status: 'active',
          createdAt: NOW,
        },
      ];
    });
    const prompt = promptFor(CHAR_ID, 0, 0);
    expect(applyProgressIntent(save, shopHelp(0, prompt.answer, 'independent'), 'shop', NOW)).toBe(true);
    expect(save.quests.some((quest: AnyRecord) => quest.questId === 'q_shop_help_pay')).toBe(false);
  });
});
