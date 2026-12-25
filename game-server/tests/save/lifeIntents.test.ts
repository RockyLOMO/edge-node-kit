/**
 * 69 号 T10/T13/T14：生活类补充进度意图纯规则单测。
 *
 * 覆盖：
 * - home 地图合法 petAction（目录与解锁校验、心情/亲密度/学习记录/动作解锁推进）；
 * - 首奖只发一次、claimedEventIds 永久幂等键去重、重复互动不再发金币；
 * - 错地图、未解锁动作、未知动作/宠物、非法 practice、损坏的存档进度字段拒绝且无部分修改；
 * - englishSet / gardenBouquet 在无可信凭证/发单前一律返回 false 且完全无副作用。
 */
import { describe, expect, it } from 'vitest';
import type { ProgressIntent } from '../../../shared/save/progressIntents.ts';
import { gameContent } from '../../src/save/progress/content.ts';
import { INVALID_ACTION, ProgressIntentError } from '../../src/save/progress/errors.ts';
import { applyLifeIntent } from '../../src/save/progress/lifeIntents.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { makeBundle } from '../fixtures.ts';

const NOW = 1_700_000_000_000;
const HOME = 'home';
const CHAR_ID = 'c_life_1';

function makeSave(mutate: (save: AnyRecord) => void = () => {}): AnyRecord {
  const save = makeBundle(CHAR_ID).profiles[0] as AnyRecord;
  // 与 starterProfile 初始宠物一致：默认已解锁 feed / pet / play。
  save.pet.kind = 'rabbit';
  save.pet.affinity = 0;
  save.pet.mood = 80;
  save.pet.firstActions = [];
  save.pet.unlockedActions = ['feed', 'pet', 'play'];
  save.pet.favoriteFound = false;
  save.pet.sleeping = false;
  mutate(save);
  return save;
}

function expectInvalidAction(run: () => unknown): ProgressIntentError {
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

function petCoins(): number {
  return Number(gameContent().economy.petFirstAction.coins);
}

describe('applyLifeIntent: petAction 合法互动', () => {
  it('home 地图首次喂食成功：发 economy.petFirstAction 首奖、记录 firstActions 与亲密度心情', () => {
    const save = makeSave();
    const coinsBefore = save.inventory.coins;

    const handled = applyLifeIntent(save, { type: 'petAction', action: 'feed' }, HOME, NOW);

    expect(handled).toBe(true);
    expect(save.inventory.coins).toBe(coinsBefore + petCoins());
    expect(save.pet.firstActions).toEqual(['feed']);
    expect(save.pet.affinity).toBe(1);
    expect(save.pet.mood).toBe(100);
    expect(save.progress.metrics.petActions).toBe(1);
    expect(save.progress.claimedEventIds).toContain(`pet:${CHAR_ID}:first:feed`);
    // rabbit 的 favorite 是 feed，首次命中后解锁 wash。
    expect(save.pet.favoriteFound).toBe(true);
    expect(save.pet.unlockedActions).toContain('wash');
    // 未传 practice 时不写学习记录。
    expect(save.learning.recent).toEqual([]);
  });

  it('携带 practice 时记录对应宠物英语学习结果，且不重复发未参与动作的首奖', () => {
    const save = makeSave();
    expect(applyLifeIntent(save, { type: 'petAction', action: 'pet', practice: 'independent' }, HOME, NOW)).toBe(true);
    expect(applyLifeIntent(save, { type: 'petAction', action: 'pet', practice: 'hinted' }, HOME, NOW)).toBe(true);

    expect(save.learning.skills['en.pet.pet']).toEqual({ independent: 1, hinted: 1, skipped: 0 });
    expect(save.learning.recent).toHaveLength(2);
    expect(save.learning.recent[0]).toMatchObject({ skillId: 'en.pet.pet', outcome: 'independent', at: NOW });
    expect(save.pet.firstActions).toEqual(['pet']);
  });

  it('亲密度达到阈值逐步解锁 sleep / brush，sleep 动作切换 sleeping 状态', () => {
    const save = makeSave((s) => {
      s.pet.affinity = 4;
      s.pet.unlockedActions = ['feed', 'pet', 'play', 'wash'];
      s.pet.favoriteFound = true;
    });

    // affinity 4 -> 5：解锁 sleep（>=2）与 brush（>=5）。
    expect(applyLifeIntent(save, { type: 'petAction', action: 'play' }, HOME, NOW)).toBe(true);
    expect(save.pet.affinity).toBe(5);
    expect(save.pet.unlockedActions).toContain('sleep');
    expect(save.pet.unlockedActions).toContain('brush');

    // sleep 本身尚未作为首次动作完成，首次执行会发它自己的首奖并翻转 sleeping。
    const coinsBeforeSleep = save.inventory.coins;
    expect(applyLifeIntent(save, { type: 'petAction', action: 'sleep' }, HOME, NOW)).toBe(true);
    expect(save.pet.sleeping).toBe(true);
    expect(save.inventory.coins).toBe(coinsBeforeSleep + petCoins());
    expect(applyLifeIntent(save, { type: 'petAction', action: 'sleep' }, HOME, NOW)).toBe(true);
    expect(save.pet.sleeping).toBe(false);
  });
});

describe('applyLifeIntent: petAction 首奖与幂等', () => {
  it('同一动作重复执行只加亲密度，不重复发首奖也不重复写 claimedEventIds', () => {
    const save = makeSave();
    expect(applyLifeIntent(save, { type: 'petAction', action: 'feed' }, HOME, NOW)).toBe(true);
    const coinsAfterFirst = save.inventory.coins;
    const claimedCount = save.progress.claimedEventIds.length;

    expect(applyLifeIntent(save, { type: 'petAction', action: 'feed' }, HOME, NOW + 1000)).toBe(true);
    expect(applyLifeIntent(save, { type: 'petAction', action: 'feed' }, HOME, NOW + 2000)).toBe(true);

    expect(save.inventory.coins).toBe(coinsAfterFirst);
    expect(save.progress.claimedEventIds).toHaveLength(claimedCount);
    expect(save.pet.firstActions).toEqual(['feed']);
    expect(save.pet.affinity).toBe(3);

    // 换一个动作仍有自己的首奖，再重复则不再发。
    expect(applyLifeIntent(save, { type: 'petAction', action: 'play' }, HOME, NOW + 3000)).toBe(true);
    expect(save.inventory.coins).toBe(coinsAfterFirst + petCoins());
    expect(applyLifeIntent(save, { type: 'petAction', action: 'play' }, HOME, NOW + 4000)).toBe(true);
    expect(save.inventory.coins).toBe(coinsAfterFirst + petCoins());
  });

  it('即使 firstActions 漏记，claimedEventIds 中的永久幂等键仍阻止重复发钱', () => {
    const rewardKey = `pet:${CHAR_ID}:first:feed`;
    const save = makeSave((s) => {
      s.progress.claimedEventIds.push(rewardKey);
      s.inventory.coins = 50;
    });
    const claimedBefore = [...save.progress.claimedEventIds];

    expect(applyLifeIntent(save, { type: 'petAction', action: 'feed' }, HOME, NOW)).toBe(true);

    expect(save.inventory.coins).toBe(50);
    expect(save.pet.firstActions).toEqual(['feed']);
    expect(save.progress.claimedEventIds).toEqual(claimedBefore);
  });
});

describe('applyLifeIntent: petAction 拒绝非法场景', () => {
  it('非 home 地图一律拒绝且不产生任何修改', () => {
    for (const map of ['supermarket', 'garden', 'english', 'town', 'salon', '']) {
      const save = makeSave();
      const snapshot = JSON.stringify(save);
      const err = expectInvalidAction(() => applyLifeIntent(save, { type: 'petAction', action: 'feed' }, map, NOW));
      expect(err.message).toContain('home');
      expect(JSON.stringify(save)).toBe(snapshot);
    }
  });

  it('未解锁动作（即使在宠物与目录中合法）拒绝且不发钱', () => {
    const save = makeSave((s) => {
      s.pet.unlockedActions = ['feed'];
    });
    const snapshot = JSON.stringify(save);
    const err = expectInvalidAction(() => applyLifeIntent(save, { type: 'petAction', action: 'wash' }, HOME, NOW));
    expect(err.message).toContain('解锁');
    expect(JSON.stringify(save)).toBe(snapshot);
  });

  it('目录外动作、未知宠物种类、practice 非法值均拒绝', () => {
    const unknownAction = makeSave();
    expectInvalidAction(() => applyLifeIntent(unknownAction, { type: 'petAction', action: 'fly' }, HOME, NOW));
    expect(unknownAction.pet.affinity).toBe(0);

    const badKind = makeSave((s) => {
      s.pet.kind = 'dragon';
    });
    expectInvalidAction(() => applyLifeIntent(badKind, { type: 'petAction', action: 'feed' }, HOME, NOW));
    expect(badKind.pet.affinity).toBe(0);

    const badPractice = makeSave();
    expectInvalidAction(() =>
      applyLifeIntent(
        badPractice,
        { type: 'petAction', action: 'feed', practice: 'skipped' } as unknown as ProgressIntent,
        HOME,
        NOW,
      ),
    );
    expect(badPractice.pet.affinity).toBe(0);
    expect(badPractice.pet.firstActions).toEqual([]);
  });

  it('claimedEventIds 为对象而非数组或缺失时拒绝（验证 Array.isArray 校验）且不修改存档', () => {
    for (const corrupt of [
      (s: AnyRecord) => { s.progress.claimedEventIds = { 0: 'pet:x:first:feed' }; },
      (s: AnyRecord) => { delete s.progress.claimedEventIds; },
      (s: AnyRecord) => { s.progress.claimedEventIds = null; },
    ]) {
      const save = makeSave(corrupt);
      const snapshot = JSON.stringify(save);
      expectInvalidAction(() => applyLifeIntent(save, { type: 'petAction', action: 'feed' }, HOME, NOW));
      expect(JSON.stringify(save)).toBe(snapshot);
    }
  });

  it('宠物 firstActions / unlockedActions 非数组时拒绝，绝不重置后重发首奖', () => {
    const save = makeSave((s) => {
      s.pet.firstActions = 'broken';
    });
    expectInvalidAction(() => applyLifeIntent(save, { type: 'petAction', action: 'feed' }, HOME, NOW));
    expect(save.pet.firstActions).toBe('broken');
    expect(save.inventory.coins).toBe(25);
  });
});

describe('applyLifeIntent: 未接入可信凭证的生活意图', () => {
  it('englishSet 即使自报 independent=true 且在 english 地图也返回 false 且无任何副作用', () => {
    for (const map of ['english', 'home']) {
      for (const independent of [true, false]) {
        const save = makeSave((s) => {
          s.progress.metrics.englishSets = 3;
        });
        const snapshot = JSON.stringify(save);
        const intent: ProgressIntent = { type: 'englishSet', topic: 'food', mode: 'word', independent };
        expect(applyLifeIntent(save, intent, map, NOW)).toBe(false);
        expect(JSON.stringify(save)).toBe(snapshot);
      }
    }
  });

  it('gardenBouquet 即使订单格式合法、花材充足且自报 outcome 也返回 false 且不扣花不发钱', () => {
    for (const map of ['garden', 'home']) {
      const save = makeSave((s) => {
        s.garden.flowers = { rose: 10, tulip: 10 };
        s.garden.bouquets = 0;
      });
      const snapshot = JSON.stringify(save);
      const intent: ProgressIntent = {
        type: 'gardenBouquet',
        orderId: 'random_order_12345',
        tier: 2,
        used: { rose: 2, tulip: 1 },
        outcome: 'independent',
        skillIds: ['math.count'],
      };
      expect(applyLifeIntent(save, intent, map, NOW)).toBe(false);
      expect(JSON.stringify(save)).toBe(snapshot);
    }
  });

  it('其他无关进度意图返回 false 且不改动存档', () => {
    const save = makeSave();
    const snapshot = JSON.stringify(save);
    expect(applyLifeIntent(save, { type: 'buy', kind: 'item', id: 'apple' }, HOME, NOW)).toBe(false);
    expect(applyLifeIntent(save, { type: 'recommendHome' }, HOME, NOW)).toBe(false);
    expect(JSON.stringify(save)).toBe(snapshot);
  });
});
