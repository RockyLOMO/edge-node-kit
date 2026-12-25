/**
 * 69 号购买意图 / 70 号 T1 商店分工纯规则单测。
 *
 * 期望金额均读取服务端 gameContent() 目录价格，绝不采用客户端提交金额；
 * 70 号 T1：shop 只直购主题与家具，服饰 item 直购一律拒绝（由时尚馆/美容院权威结算）；
 * 衣柜 MAX_OWNED_ITEMS 及合法服饰购买已在 doc55 真实 HTTP 用例覆盖，实体包购买与 MAX_BAGS
 * 已在 doc40 真实 HTTP 经济用例覆盖，本文件不再保留对应直购或容量断言。
 * 其余覆盖目录价扣款与现金守恒、余额不足/存钱罐禁动、找零超容量拒绝、家具地图/房间适配、
 * 重复购买拒绝、未知/跨种类商品拒绝、欢迎家具包补缺幂等以及非本模块动作返回 false。
 */
import { describe, expect, it } from 'vitest';
import {
  debitAmountFromWallet,
  emptyCashBag,
  starterCashBag,
  sumCash,
  walletUsage,
  type CashBag,
} from '../../../shared/economy/economy.ts';
import { defaultPhysicalInventory } from '../../../shared/inventory/inventory.ts';
import type { ProgressIntent } from '../../../shared/save/progressIntents.ts';
import { gameContent } from '../../src/save/progress/content.ts';
import { INVALID_ACTION, ProgressIntentError } from '../../src/save/progress/errors.ts';
import { applyPurchaseIntent } from '../../src/save/progress/purchaseIntents.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { WELCOME_FURNITURE, WELCOME_FURNITURE_FLAG } from '../../src/save/starter/defaults.ts';
import { makeBundle } from '../fixtures.ts';
import { setCashWallet } from '../playCharacterFixture.ts';

const NOW = 1_700_000_000_000;

function makeSave(mutate: (save: AnyRecord) => void = () => {}): AnyRecord {
  const save = makeBundle('c_purchase_1').profiles[0] as AnyRecord;
  save.inventory.walletTier = 'starter';
  save.inventory.ownedWallets = ['starter'];
  save.inventory.walletReceipts = [];
  save.inventory.piggyReceipts = [];
  save.inventory.piggyBank = emptyCashBag();
  save.inventory.physical = defaultPhysicalInventory(String(save.profile.characterId));
  save.progress.storyFlags = {};
  save.progress.metrics = {};
  save.quests = [];
  setCashWallet(save, starterCashBag());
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

function buy(kind: 'item' | 'furniture' | 'theme', id: string): ProgressIntent {
  return { type: 'buy', kind, id };
}

describe('applyPurchaseIntent: buy 目录价、扣款与发货', () => {
  it('home 地图买家具按服务端目录价扣随身钱包并生成唯一实例，不增加 bought 指标', () => {
    const def = gameContent().furniture.get('sofa')!;
    const price = Number(def.price);
    expect(price).toBeGreaterThan(0);
    const save = makeSave();
    const beforeCoins = sumCash(save.inventory.cashWallet);
    expect(beforeCoins).toBeGreaterThanOrEqual(price);

    expect(applyPurchaseIntent(save, buy('furniture', 'sofa'), 'home', NOW)).toBe(true);

    const entries = save.inventory.furniture.filter((f: AnyRecord) => f.furnitureId === 'sofa');
    expect(entries).toHaveLength(1);
    expect(typeof entries[0].instanceId).toBe('string');
    expect(entries[0].instanceId.length).toBeGreaterThan(0);
    expect(save.inventory.coins).toBe(beforeCoins - price);
    expect(sumCash(save.inventory.cashWallet)).toBe(beforeCoins - price);
    expect(save.progress.metrics.bought ?? 0).toBe(0);
  });

  it('shop 地图买主题与家具按目录价扣款，重复购买拒绝且不二次扣款', () => {
    const theme = gameContent().roomThemes.get('ocean')!;
    const furniture = gameContent().furniture.get('sofa')!;
    const themePrice = Number(theme.price);
    const furniturePrice = Number(furniture.price);
    expect(themePrice).toBeGreaterThan(0);
    expect(furniturePrice).toBeGreaterThan(0);
    const bag = emptyCashBag();
    bag.bill_50 = 3; // 150，足够两件合计
    const save = makeSave((s) => {
      setCashWallet(s, bag);
      s.inventory.ownedItems = [];
      s.inventory.ownedThemes = [];
      s.inventory.furniture = [];
    });
    const before = sumCash(save.inventory.cashWallet);

    expect(applyPurchaseIntent(save, buy('theme', 'ocean'), 'shop', NOW)).toBe(true);
    expect(applyPurchaseIntent(save, buy('furniture', 'sofa'), 'shop', NOW)).toBe(true);
    expect(save.inventory.ownedThemes).toEqual(['ocean']);
    const boughtFurniture = save.inventory.furniture.filter((f: AnyRecord) => f.furnitureId === 'sofa');
    expect(boughtFurniture).toHaveLength(1);
    expect(typeof boughtFurniture[0].instanceId).toBe('string');
    expect(boughtFurniture[0].instanceId.length).toBeGreaterThan(0);
    expect(save.inventory.ownedItems).toEqual([]);
    expect(save.inventory.coins).toBe(before - themePrice - furniturePrice);
    expect(sumCash(save.inventory.cashWallet)).toBe(before - themePrice - furniturePrice);
    expect(save.progress.metrics.bought ?? 0).toBe(0);

    const snapshot = JSON.stringify(save);
    expectInvalid(() => applyPurchaseIntent(save, buy('theme', 'ocean'), 'shop', NOW));
    expectInvalid(() => applyPurchaseIntent(save, buy('furniture', 'sofa'), 'shop', NOW));
    expect(JSON.stringify(save)).toBe(snapshot);
  });

  it('伪造客户端金额字段被忽略，只按目录价扣款；服饰 item 直购一律拒绝，未知/跨种类/非法 id 也拒绝', () => {
    const theme = gameContent().roomThemes.get('ocean')!;
    const price = Number(theme.price);
    expect(price).toBeGreaterThan(0);

    const forgedSave = makeSave((s) => {
      const bag = emptyCashBag();
      bag.bill_50 = 2; // 100，足够买 55 的主题并找零
      setCashWallet(s, bag);
      s.inventory.ownedThemes = [];
    });
    const before = sumCash(forgedSave.inventory.cashWallet);
    const forged = { type: 'buy', kind: 'theme', id: 'ocean', price: 1, coins: 999_999 } as unknown as ProgressIntent;
    expect(applyPurchaseIntent(forgedSave, forged, 'shop', NOW)).toBe(true);
    expect(forgedSave.inventory.coins).toBe(before - price);
    expect(sumCash(forgedSave.inventory.cashWallet)).toBe(before - price);
    expect(forgedSave.inventory.ownedThemes).toEqual(['ocean']);
    expect(forgedSave.inventory.ownedItems).toEqual([]);

    const paidItem = gameContent().items.get('dress_red')!;
    const noneItem = [...gameContent().items.values()].find((it) => it.none === true)!;
    const serviceItem = [...gameContent().items.values()].find(
      (it) => it.grantPolicy === 'service_only' && Number(it.price) > 0,
    )!;
    const bagItem = gameContent().items.get('bag_star')!;
    expect(paidItem).toBeTruthy();
    expect(noneItem).toBeTruthy();
    expect(serviceItem).toBeTruthy();
    expect(bagItem).toBeTruthy();
    for (const rawId of [paidItem.id, noneItem.id, serviceItem.id, bagItem.id]) {
      const save = makeSave();
      const snapshot = JSON.stringify(save);
      const error = expectInvalid(() => applyPurchaseIntent(save, buy('item', String(rawId)), 'shop', NOW));
      expect(error.message).toMatch(/时尚馆|美容院/);
      expect(JSON.stringify(save)).toBe(snapshot);
    }

    const badActions: Array<{ action: ProgressIntent; message: RegExp }> = [
      { action: buy('furniture', 'no_such_furniture'), message: /没有这件家具/ },
      { action: buy('theme', 'no_such_theme'), message: /没有这个房间主题/ },
      { action: buy('furniture', 'dress_red'), message: /没有这件家具/ },
      { action: buy('theme', 'sofa'), message: /没有这个房间主题/ },
      { action: { type: 'buy', kind: 'bogus', id: 'sofa' } as unknown as ProgressIntent, message: /购买商品种类不合法/ },
      { action: buy('furniture', ''), message: /商品编号不合法/ },
      { action: buy('theme', ''), message: /商品编号不合法/ },
    ];
    for (const { action, message } of badActions) {
      const save = makeSave((s) => {
        const bag = emptyCashBag();
        bag.bill_50 = 10;
        setCashWallet(s, bag);
      });
      const snapshot = JSON.stringify(save);
      const error = expectInvalid(() => applyPurchaseIntent(save, action, 'shop', NOW));
      expect(error.message).toMatch(message);
      expect(JSON.stringify(save)).toBe(snapshot);
    }
  });

  it('权限与地图：服饰 item 在任何地图都拒绝，主题仅限 shop，家具限 shop 与适配房间', () => {
    for (const map of ['shop', 'home', 'bakery', 'supermarket', 'boutique', 'hair_salon', 'bank', 'town']) {
      const itemSave = makeSave();
      const itemSnap = JSON.stringify(itemSave);
      const error = expectInvalid(() => applyPurchaseIntent(itemSave, buy('item', 'dress_red'), map, NOW));
      expect(error.message).toMatch(/时尚馆|美容院/);
      expect(JSON.stringify(itemSave)).toBe(itemSnap);
    }

    for (const map of ['home', 'bakery', 'supermarket', 'boutique', 'hair_salon', 'bank', 'town']) {
      const themeSave = makeSave();
      const themeSnap = JSON.stringify(themeSave);
      const error = expectInvalid(() => applyPurchaseIntent(themeSave, buy('theme', 'ocean'), map, NOW));
      expect(error.message).toMatch(/家居生活馆/);
      expect(JSON.stringify(themeSave)).toBe(themeSnap);
    }

    // bakery 专属柜台不能从 home 房间目录买，但可在 shop 或 bakery 买
    const counter = gameContent().furniture.get('counter')!;
    expect(counter.rooms).not.toContain('home');
    const atHome = makeSave();
    const homeSnap = JSON.stringify(atHome);
    const homeError = expectInvalid(() => applyPurchaseIntent(atHome, buy('furniture', 'counter'), 'home', NOW));
    expect(homeError.message).toMatch(/不属于当前房间/);
    expect(JSON.stringify(atHome)).toBe(homeSnap);

    expect(applyPurchaseIntent(makeSave(), buy('furniture', 'counter'), 'bakery', NOW)).toBe(true);
    expect(applyPurchaseIntent(makeSave(), buy('furniture', 'counter'), 'shop', NOW)).toBe(true);
    const supermarket = makeSave();
    const supermarketSnap = JSON.stringify(supermarket);
    expectInvalid(() => applyPurchaseIntent(supermarket, buy('furniture', 'counter'), 'supermarket', NOW));
    expect(JSON.stringify(supermarket)).toBe(supermarketSnap);
  });
});

describe('applyPurchaseIntent: 容量、找零与防越权', () => {
  it('余额不足时不能动用存钱罐或银行，整笔拒绝且存档不变', () => {
    const sofaPrice = Number(gameContent().furniture.get('sofa')!.price);
    const save = makeSave((s) => {
      const bag = emptyCashBag();
      bag.coin_1 = Math.max(0, sofaPrice - 1);
      setCashWallet(s, bag);
      s.inventory.piggyBank = { ...emptyCashBag(), bill_50: 20 };
      s.inventory.bankMirror = {
        deposits: [{
          depositId: 'dep_purchase_1',
          receiptId: 'rcpt_purchase_1',
          principal: 500,
          openedAt: NOW,
          lastAccruedAt: NOW,
          status: 'active',
        }],
        fractionalInterestCents: 0,
        lastSyncedAt: NOW,
      };
    });
    const snapshot = JSON.stringify(save);
    const error = expectInvalid(() => applyPurchaseIntent(save, buy('furniture', 'sofa'), 'home', NOW));
    expect(error.message).toMatch(/还差 1 个星星币/);
    expect(JSON.stringify(save)).toBe(snapshot);
  });

  it('现金总额够但钱包容量放不下找零时拒绝，且不扣钱不发货', () => {
    const def = gameContent().furniture.get('vanity')!;
    const price = Number(def.price);
    // 12 张 20 币纸币 + 30 枚 5 币硬币：只能超额付出 20+5=25，找零受硬币/纸币槽位挤压
    const bag: CashBag = { ...emptyCashBag(), bill_20: 12, coin_5: 30 };
    const precheck = debitAmountFromWallet(bag, price, 'starter', 0);
    expect(precheck.ok).toBe(false);
    if (!precheck.ok) {
      expect(precheck.reason).toBe('COINS_FULL');
    }

    const save = makeSave((s) => setCashWallet(s, bag));
    const snapshot = JSON.stringify(save);
    const error = expectInvalid(() => applyPurchaseIntent(save, buy('furniture', 'vanity'), 'home', NOW));
    expect(error.message).toMatch(/硬币袋装满/);
    expect(JSON.stringify(save)).toBe(snapshot);
  });

  it('合法购买后钱包纸币/硬币不超档位上限（按目录价扣款且现金守恒）', () => {
    const furniture = gameContent().furniture.get('bookshelf')!;
    const price = Number(furniture.price);
    expect(price).toBeGreaterThan(0);
    const startBag = starterCashBag();
    const save = makeSave((s) => setCashWallet(s, startBag));

    expect(applyPurchaseIntent(save, buy('furniture', String(furniture.id)), 'shop', NOW)).toBe(true);
    const expectedLeft = sumCash(startBag) - price;
    expect(save.inventory.coins).toBe(expectedLeft);
    expect(sumCash(save.inventory.cashWallet)).toBe(expectedLeft);
    expect(save.inventory.ownedItems).toEqual([]);
    expect(save.inventory.furniture.filter((f: AnyRecord) => f.furnitureId === furniture.id)).toHaveLength(1);
    const usage = walletUsage(save.inventory.cashWallet, 0, 'starter');
    expect(usage.bills).toBeLessThanOrEqual(usage.maxBills);
    expect(usage.coins).toBeLessThanOrEqual(usage.maxCoins);
  });
});

describe('applyPurchaseIntent: claimWelcomeFurniture', () => {
  it('首次领取只补缺少的目录内家具、不扣钱、不推进购买指标，重复领取幂等', () => {
    const save = makeSave((s) => {
      // 已有一件沙发（非 welcome 实例 id）以及基础家具；欢迎包旗标缺失
      s.inventory.furniture = [{ instanceId: 'custom_sofa_1', furnitureId: 'sofa' }];
      s.rooms[0].furniture = [];
    });
    const beforeCoins = save.inventory.coins;
    const validIds = new Set(
      WELCOME_FURNITURE.map((entry) => entry.furnitureId).filter((fid) => gameContent().furniture.has(fid)),
    );

    expect(applyPurchaseIntent(save, { type: 'claimWelcomeFurniture' }, 'home', NOW)).toBe(true);

    const ownedIds = save.inventory.furniture.map((entry: AnyRecord) => entry.furnitureId);
    for (const fid of validIds) expect(ownedIds.filter((id: string) => id === fid)).toHaveLength(1);
    expect(ownedIds).toHaveLength(validIds.size); // sofa 已由 custom_sofa_1 持有，仅补其余 9 件
    expect(save.inventory.furniture[0]).toEqual({ instanceId: 'custom_sofa_1', furnitureId: 'sofa' });
    const instanceIds = save.inventory.furniture.map((entry: AnyRecord) => entry.instanceId);
    expect(new Set(instanceIds).size).toBe(instanceIds.length);
    expect(save.progress.storyFlags[WELCOME_FURNITURE_FLAG]).toBe(true);
    expect(save.inventory.coins).toBe(beforeCoins);
    expect(save.progress.metrics.bought ?? 0).toBe(0);

    const afterFirst = JSON.stringify(save);
    expect(applyPurchaseIntent(save, { type: 'claimWelcomeFurniture' }, 'home', NOW)).toBe(true);
    expect(JSON.stringify(save)).toBe(afterFirst);
  });

  it('初始已拥有全部欢迎家具或已置标记时不重复发放；非 home 地图拒绝且不置标记', () => {
    const fullOwned = makeSave((s) => {
      s.inventory.furniture = WELCOME_FURNITURE.map((entry) => ({ ...entry }));
    });
    expect(applyPurchaseIntent(fullOwned, { type: 'claimWelcomeFurniture' }, 'home', NOW)).toBe(true);
    expect(fullOwned.inventory.furniture).toHaveLength(WELCOME_FURNITURE.length);
    expect(fullOwned.progress.storyFlags[WELCOME_FURNITURE_FLAG]).toBe(true);

    const alreadyFlagged = makeSave((s) => {
      s.progress.storyFlags[WELCOME_FURNITURE_FLAG] = true;
      s.inventory.furniture = [];
    });
    expect(applyPurchaseIntent(alreadyFlagged, { type: 'claimWelcomeFurniture' }, 'home', NOW)).toBe(true);
    expect(alreadyFlagged.inventory.furniture).toHaveLength(0);

    for (const map of ['shop', 'supermarket', 'bakery', 'town']) {
      const save = makeSave();
      const snapshot = JSON.stringify(save);
      expectInvalid(() => applyPurchaseIntent(save, { type: 'claimWelcomeFurniture' }, map, NOW));
      expect(JSON.stringify(save)).toBe(snapshot);
    }
  });
});

describe('applyPurchaseIntent: 非本模块意图', () => {
  it('其它进度意图与未知动作一律返回 false 且不改动存档', () => {
    const others: Array<Record<string, unknown>> = [
      { type: 'equipWallet', tier: 'starter' },
      { type: 'petAction', action: 'feed' },
      { type: 'startQuest', templateId: 'story_new_home' },
      { type: 'messageRead', messageId: 'm1', guideStepKey: 'g1' },
      { type: 'recommendHome' },
      { type: 'unknownAction' },
    ];
    for (const raw of others) {
      const save = makeSave();
      const snapshot = JSON.stringify(save);
      expect(applyPurchaseIntent(save, raw as unknown as ProgressIntent, 'home', NOW)).toBe(false);
      expect(applyPurchaseIntent(save, raw as unknown as ProgressIntent, 'shop', NOW)).toBe(false);
      expect(JSON.stringify(save)).toBe(snapshot);
    }
  });
});
