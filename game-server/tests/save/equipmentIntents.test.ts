/**
 * 69 号 T10/T13/T14：装备类补充进度意图纯规则单测。
 *
 * 覆盖：未持有钱包、钱包纸币/票据容量上限、无伞操作、手部占用/重复拿伞、
 * 拿伞-收伞-撑伞-归还全链路，以及非相关意图返回 false 且不改动存档。
 */
import { describe, expect, it } from 'vitest';
import { decomposeAmountGreedy, emptyCashBag, sumCash } from '../../../shared/economy/economy.ts';
import { defaultPhysicalInventory } from '../../../shared/inventory/inventory.ts';
import type { ProgressIntent } from '../../../shared/save/progressIntents.ts';
import { INVALID_ACTION, ProgressIntentError } from '../../src/save/progress/errors.ts';
import { applyEquipmentIntent } from '../../src/save/progress/equipmentIntents.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { makeBundle } from '../fixtures.ts';

const NOW = 1_700_000_000_000;
const MAP = 'home';

function makeSave(mutate: (save: AnyRecord) => void = () => {}): AnyRecord {
  const save = makeBundle('c_equip_1').profiles[0] as AnyRecord;
  save.inventory.walletTier = 'starter';
  save.inventory.ownedWallets = ['starter'];
  save.inventory.walletReceipts = [];
  save.inventory.piggyReceipts = [];
  save.inventory.walletMigratedV2 = true;
  save.inventory.cashWallet = decomposeAmountGreedy(save.inventory.coins, false);
  save.inventory.physical = defaultPhysicalInventory('c_equip_1');
  mutate(save);
  return save;
}

function expectInvalidAction(run: () => unknown): ProgressIntentError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ProgressIntentError);
    expect((error as ProgressIntentError).code).toBe(INVALID_ACTION);
    expect((error as Error).message).toMatch(/[\u4e00-\u9fff]/);
    return error as ProgressIntentError;
  }
  throw new Error('预期抛出 ProgressIntentError，但实际未抛出');
}

describe('applyEquipmentIntent: equipWallet', () => {
  it('装备已持有的 medium 钱包成功，不改动现金总额与票据', () => {
    const save = makeSave((s) => {
      s.inventory.ownedWallets = ['starter', 'medium'];
      s.inventory.walletReceipts = ['rcpt_1', 'rcpt_2'];
    });
    const coinsBefore = save.inventory.coins;
    const cashBefore = sumCash(save.inventory.cashWallet);

    const handled = applyEquipmentIntent(save, { type: 'equipWallet', tier: 'medium' }, MAP, NOW);

    expect(handled).toBe(true);
    expect(save.inventory.walletTier).toBe('medium');
    expect(save.inventory.coins).toBe(coinsBefore);
    expect(sumCash(save.inventory.cashWallet)).toBe(cashBefore);
    expect(save.inventory.walletReceipts).toEqual(['rcpt_1', 'rcpt_2']);
  });

  it('未持有钱包（medium / large）一律拒绝且不改变 walletTier', () => {
    for (const tier of ['medium', 'large'] as const) {
      const save = makeSave((s) => {
        s.inventory.ownedWallets = ['starter'];
      });
      const err = expectInvalidAction(() =>
        applyEquipmentIntent(save, { type: 'equipWallet', tier }, MAP, NOW),
      );
      expect(err.message).toBe('还没有这个钱包哦');
      expect(save.inventory.walletTier).toBe('starter');
    }
  });

  it('ownedWallets 缺省时仅默认持有 starter', () => {
    const save = makeSave((s) => {
      delete s.inventory.ownedWallets;
    });
    expect(applyEquipmentIntent(save, { type: 'equipWallet', tier: 'starter' }, MAP, NOW)).toBe(true);
    expectInvalidAction(() =>
      applyEquipmentIntent(save, { type: 'equipWallet', tier: 'large' }, MAP, NOW),
    );
  });

  it('当前票据数超过小钱包上限时拒绝换入小钱包，但允许留在中钱包', () => {
    const save = makeSave((s) => {
      s.inventory.walletTier = 'medium';
      s.inventory.ownedWallets = ['starter', 'medium'];
      s.inventory.walletReceipts = ['r1', 'r2', 'r3', 'r4', 'r5'];
    });

    const err = expectInvalidAction(() =>
      applyEquipmentIntent(save, { type: 'equipWallet', tier: 'starter' }, MAP, NOW),
    );
    expect(err.message).toContain('存单');
    expect(save.inventory.walletTier).toBe('medium');

    expect(applyEquipmentIntent(save, { type: 'equipWallet', tier: 'medium' }, MAP, NOW)).toBe(true);
    expect(save.inventory.walletTier).toBe('medium');
  });

  it('当前纸币张数超过小钱包容量时拒绝换入小钱包', () => {
    const save = makeSave((s) => {
      const bag = emptyCashBag();
      bag.bill_50 = 13; // 13 张纸币 > starter.maxBills(12)，0 枚硬币
      s.inventory.cashWallet = bag;
      s.inventory.coins = 650;
      s.inventory.walletTier = 'medium';
      s.inventory.ownedWallets = ['starter', 'medium'];
    });

    expectInvalidAction(() =>
      applyEquipmentIntent(save, { type: 'equipWallet', tier: 'starter' }, MAP, NOW),
    );
    expect(save.inventory.walletTier).toBe('medium');
  });

  it('非法钱包档位即使绕过上游形状校验也被拒绝', () => {
    const save = makeSave();
    const bogus = { type: 'equipWallet', tier: 'huge' } as unknown as ProgressIntent;
    expectInvalidAction(() => applyEquipmentIntent(save, bogus, MAP, NOW));
  });
});

describe('applyEquipmentIntent: umbrella', () => {
  it('空手从伞架拿伞到右手成功，随后收伞、撑伞、归还全链路正确', () => {
    const save = makeSave();

    expect(applyEquipmentIntent(save, { type: 'umbrella', action: 'take', slot: 'right_hand' }, MAP, NOW)).toBe(true);
    expect(save.inventory.physical.hands.right_hand).toEqual({
      kind: 'umbrella',
      itemId: 'umbrella_basic',
      open: true,
    });
    const revAfterTake = save.inventory.physical.revision;

    expect(applyEquipmentIntent(save, { type: 'umbrella', action: 'close', slot: 'right_hand' }, MAP, NOW)).toBe(true);
    expect(save.inventory.physical.hands.right_hand).toEqual({
      kind: 'umbrella',
      itemId: 'umbrella_basic',
      open: false,
    });
    expect(save.inventory.physical.revision).toBeGreaterThan(revAfterTake);

    expect(applyEquipmentIntent(save, { type: 'umbrella', action: 'open', slot: 'right_hand' }, MAP, NOW)).toBe(true);
    expect(save.inventory.physical.hands.right_hand?.kind).toBe('umbrella');
    expect(save.inventory.physical.hands.right_hand?.open).toBe(true);

    expect(applyEquipmentIntent(save, { type: 'umbrella', action: 'return', slot: 'right_hand' }, MAP, NOW)).toBe(true);
    expect(save.inventory.physical.hands.right_hand).toBeNull();
  });

  it('无伞时 open / close / return 均抛 INVALID_ACTION，且不写坏实体库存', () => {
    for (const op of ['open', 'close', 'return'] as const) {
      const save = makeSave();
      const before = JSON.stringify(save.inventory.physical);
      const err = expectInvalidAction(() =>
        applyEquipmentIntent(save, { type: 'umbrella', action: op, slot: 'left_hand' }, MAP, NOW),
      );
      expect(err.message).toBe('请检查手里的物品和伞架。');
      expect(JSON.stringify(save.inventory.physical)).toBe(before);
    }
  });

  it('无伞但指定手已拿非伞物品（场景小物）时同样不能执行伞操作', () => {
    const save = makeSave((s) => {
      s.inventory.physical.hands.left_hand = { kind: 'scene_item', instanceId: 'scene_toy_1' };
    });
    expectInvalidAction(() =>
      applyEquipmentIntent(save, { type: 'umbrella', action: 'open', slot: 'left_hand' }, MAP, NOW),
    );
    expect(save.inventory.physical.hands.left_hand).toEqual({ kind: 'scene_item', instanceId: 'scene_toy_1' });
  });

  it('目标手被占用或另一手已持伞时拒绝 take', () => {
    const occupied = makeSave((s) => {
      s.inventory.physical.hands.left_hand = { kind: 'scene_item', instanceId: 'scene_book_1' };
    });
    expectInvalidAction(() =>
      applyEquipmentIntent(occupied, { type: 'umbrella', action: 'take', slot: 'left_hand' }, MAP, NOW),
    );
    expect(occupied.inventory.physical.hands.left_hand).toEqual({ kind: 'scene_item', instanceId: 'scene_book_1' });

    const alreadyHeld = makeSave((s) => {
      s.inventory.physical.hands.right_hand = { kind: 'umbrella', itemId: 'umbrella_basic', open: true };
    });
    expectInvalidAction(() =>
      applyEquipmentIntent(alreadyHeld, { type: 'umbrella', action: 'take', slot: 'left_hand' }, MAP, NOW),
    );
    expect(alreadyHeld.inventory.physical.hands.left_hand).toBeNull();
    expect(alreadyHeld.inventory.physical.hands.right_hand).toEqual({
      kind: 'umbrella',
      itemId: 'umbrella_basic',
      open: true,
    });
  });

  it('非法伞操作或手部位即使绕过上游形状校验也被拒绝', () => {
    const save = makeSave();
    expectInvalidAction(() =>
      applyEquipmentIntent(
        save,
        { type: 'umbrella', action: 'burn', slot: 'left_hand' } as unknown as ProgressIntent,
        MAP,
        NOW,
      ),
    );
    expectInvalidAction(() =>
      applyEquipmentIntent(
        save,
        { type: 'umbrella', action: 'take', slot: 'head' } as unknown as ProgressIntent,
        MAP,
        NOW,
      ),
    );
  });
});

describe('applyEquipmentIntent: 非相关意图', () => {
  it('不支持的意图返回 false 且不改动存档', () => {
    const intents: ProgressIntent[] = [
      { type: 'buy', kind: 'item', id: 'apple' },
      { type: 'messageRead', messageId: 'msg_1', guideStepKey: 'welcome' },
      { type: 'recommendHome' },
      { type: 'claimWelcomeFurniture' },
    ];
    for (const intent of intents) {
      const save = makeSave();
      const snapshot = JSON.stringify(save);
      expect(applyEquipmentIntent(save, intent, MAP, NOW)).toBe(false);
      expect(applyEquipmentIntent(save, intent, 'supermarket', NOW)).toBe(false);
      expect(JSON.stringify(save)).toBe(snapshot);
    }
  });
});
