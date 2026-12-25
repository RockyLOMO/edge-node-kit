/**
 * 70 号 T1 商店分工（服务端进度购买意图）：
 * - 家居生活馆 shop 只卖家具与房间主题，旧 buy kind:'item' 直购服饰在任何地图都被拒绝，
 *   即使商品真实存在、可授予、价格足够且伪造了金额字段，也绝不扣款/发货/改存档；
 *   服饰与发型只由时尚馆 / 美容院经权威 checkout_purchase 结算；
 * - 家具与主题的合法直购（shop / home / bakery 适配规则）与新家欢迎家具包保持原行为。
 */
import { describe, expect, it } from 'vitest';
import { emptyCashBag, starterCashBag, sumCash, type CashBag } from '../../../shared/economy/economy.ts';
import { defaultPhysicalInventory } from '../../../shared/inventory/inventory.ts';
import type { ProgressIntent } from '../../../shared/save/progressIntents.ts';
import { gameContent } from '../../src/save/progress/content.ts';
import { INVALID_ACTION, ProgressIntentError } from '../../src/save/progress/errors.ts';
import { applyPurchaseIntent } from '../../src/save/progress/purchaseIntents.ts';
import { applyProgressIntent } from '../../src/save/progressIntents.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { WELCOME_FURNITURE_FLAG } from '../../src/save/starter/defaults.ts';
import { makeBundle } from '../fixtures.ts';

const NOW = 1_700_000_000_000;

function makeSave(mutate: (save: AnyRecord) => void = () => {}): AnyRecord {
  const save = makeBundle('c_home_goods_1').profiles[0] as AnyRecord;
  save.inventory.coins = sumCash(starterCashBag());
  save.inventory.cashWallet = starterCashBag();
  save.inventory.walletTier = 'starter';
  save.inventory.ownedWallets = ['starter'];
  save.inventory.walletReceipts = [];
  save.inventory.piggyReceipts = [];
  save.inventory.piggyBank = emptyCashBag();
  save.inventory.walletMigratedV2 = true;
  save.inventory.physical = defaultPhysicalInventory(String(save.profile.characterId));
  save.inventory.ownedItems = [];
  save.inventory.ownedThemes = [];
  save.inventory.furniture = [];
  save.progress.storyFlags = {};
  save.progress.metrics = {};
  save.quests = [];
  mutate(save);
  return save;
}

function setWalletCash(save: AnyRecord, bag: CashBag): void {
  save.inventory.cashWallet = { ...bag };
  save.inventory.coins = sumCash(bag);
  save.inventory.walletMigratedV2 = true;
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

describe('70 号 T1 家居生活馆只卖家具与主题：拒绝 buy item 直购服饰', () => {
  it('shop 及其他地图的 buy kind:item 一律拒绝，合法静态服饰与伪造金额都不能绕过', () => {
    const item = [...gameContent().items.values()].find(
      (entry) =>
        entry.none !== true &&
        entry.grantPolicy !== 'npc_only' &&
        entry.grantPolicy !== 'service_only' &&
        Number(entry.price) > 0,
    );
    expect(item, '内容目录应至少有一件可购买服饰').toBeTruthy();
    const id = String(item!.id);

    const forgedSave = makeSave((s) => {
      const bag = emptyCashBag();
      bag.bill_50 = 10;
      setWalletCash(s, bag);
    });
    const physicalBefore = JSON.stringify(forgedSave.inventory.physical);
    const forged = { type: 'buy', kind: 'item', id, price: 1, coins: 999_999 } as unknown as ProgressIntent;
    const forgedSnap = JSON.stringify(forgedSave);
    const error = expectInvalid(() => applyPurchaseIntent(forgedSave, forged, 'shop', NOW));
    expect(error.message).toMatch(/时尚馆|美容院/);
    expect(JSON.stringify(forgedSave)).toBe(forgedSnap);

    for (const map of ['shop', 'boutique', 'hair_salon', 'home', 'supermarket', 'bakery', 'town']) {
      const save = makeSave((s) => {
        const bag = emptyCashBag();
        bag.bill_50 = 10;
        setWalletCash(s, bag);
      });
      const snapshot = JSON.stringify(save);
      expectInvalid(() => applyPurchaseIntent(save, buy('item', id), map, NOW));
      expectInvalid(() => applyProgressIntent(save, buy('item', id), map, NOW));
      expect(JSON.stringify(save)).toBe(snapshot);
      expect(save.inventory.ownedItems).toEqual([]);
      expect(JSON.stringify(save.inventory.physical)).toBe(physicalBefore);
    }
  });
});

describe('70 号 T1 保留家具、主题直购与新家欢迎家具包', () => {
  it('home 地图买家具仍按服务端目录价扣随身钱包并生成唯一实例，不动服饰所有权', () => {
    const sofa = gameContent().furniture.get('sofa')!;
    const price = Number(sofa.price);
    expect(price).toBeGreaterThan(0);
    const save = makeSave();
    const before = sumCash(save.inventory.cashWallet);
    const physicalBefore = JSON.stringify(save.inventory.physical);

    expect(applyProgressIntent(save, buy('furniture', 'sofa'), 'home', NOW)).toBe(true);

    const owned = save.inventory.furniture.filter((entry: AnyRecord) => entry.furnitureId === 'sofa');
    expect(owned).toHaveLength(1);
    expect(typeof owned[0].instanceId).toBe('string');
    expect(owned[0].instanceId.length).toBeGreaterThan(0);
    expect(save.inventory.coins).toBe(before - price);
    expect(sumCash(save.inventory.cashWallet)).toBe(before - price);
    expect(save.inventory.ownedItems).toEqual([]);
    expect(JSON.stringify(save.inventory.physical)).toBe(physicalBefore);
    expect(save.progress.metrics.bought ?? 0).toBe(0);
  });

  it('shop 地图买主题仍按目录价扣款、拒绝重复购买且不二次扣款', () => {
    const theme = gameContent().roomThemes.get('ocean')!;
    const price = Number(theme.price);
    expect(price).toBeGreaterThan(0);
    const save = makeSave((s) => {
      const bag = emptyCashBag();
      bag.bill_50 = 3;
      setWalletCash(s, bag);
    });
    const before = sumCash(save.inventory.cashWallet);

    expect(applyProgressIntent(save, buy('theme', 'ocean'), 'shop', NOW)).toBe(true);
    expect(save.inventory.ownedThemes).toEqual(['ocean']);
    expect(save.inventory.coins).toBe(before - price);
    expect(sumCash(save.inventory.cashWallet)).toBe(before - price);
    expect(save.inventory.ownedItems).toEqual([]);
    expect(save.progress.metrics.bought ?? 0).toBe(0);

    const snapshot = JSON.stringify(save);
    expectInvalid(() => applyPurchaseIntent(save, buy('theme', 'ocean'), 'shop', NOW));
    expect(JSON.stringify(save)).toBe(snapshot);

    for (const map of ['home', 'boutique', 'supermarket', 'bakery', 'town']) {
      const other = makeSave();
      const otherSnap = JSON.stringify(other);
      expectInvalid(() => applyPurchaseIntent(other, buy('theme', 'ocean'), map, NOW));
      expect(JSON.stringify(other)).toBe(otherSnap);
    }
  });

  it('家具仍按 shop / home / bakery 合法地图与 rooms 适配，超范围拒绝且不改存档', () => {
    const counter = gameContent().furniture.get('counter')!;
    expect(counter.rooms).not.toContain('home');

    const atHome = makeSave();
    const homeSnap = JSON.stringify(atHome);
    expectInvalid(() => applyPurchaseIntent(atHome, buy('furniture', 'counter'), 'home', NOW));
    expect(JSON.stringify(atHome)).toBe(homeSnap);

    expect(applyPurchaseIntent(makeSave(), buy('furniture', 'counter'), 'bakery', NOW)).toBe(true);
    expect(applyPurchaseIntent(makeSave(), buy('furniture', 'counter'), 'shop', NOW)).toBe(true);

    const supermarket = makeSave();
    const supermarketSnap = JSON.stringify(supermarket);
    expectInvalid(() => applyPurchaseIntent(supermarket, buy('furniture', 'counter'), 'supermarket', NOW));
    expect(JSON.stringify(supermarket)).toBe(supermarketSnap);
  });

  it('新家欢迎家具包仍仅在 home 地图领取、幂等且不扣款', () => {
    const save = makeSave();
    const before = save.inventory.coins;

    expect(applyProgressIntent(save, { type: 'claimWelcomeFurniture' }, 'home', NOW)).toBe(true);
    expect(save.progress.storyFlags[WELCOME_FURNITURE_FLAG]).toBe(true);
    expect(save.inventory.furniture.length).toBeGreaterThan(0);
    expect(save.inventory.coins).toBe(before);

    const after = JSON.stringify(save);
    expect(applyPurchaseIntent(save, { type: 'claimWelcomeFurniture' }, 'home', NOW)).toBe(true);
    expect(JSON.stringify(save)).toBe(after);

    for (const map of ['shop', 'supermarket', 'bakery', 'town']) {
      const other = makeSave();
      const snapshot = JSON.stringify(other);
      expectInvalid(() => applyProgressIntent(other, { type: 'claimWelcomeFurniture' }, map, NOW));
      expect(JSON.stringify(other)).toBe(snapshot);
    }
  });
});
