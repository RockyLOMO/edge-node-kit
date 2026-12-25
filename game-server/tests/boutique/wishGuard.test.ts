/**
 * 70 号 T1 修正：时尚馆 guestWish 推进边界回归。
 *
 * - 只有权威 currentMap === 'boutique' 才能计入服务/心愿推进，其他地图仍正常保存 NPC 穿搭；
 * - 只推进本次实际换装的人类 NPC 对应 active 心愿，不推进/不结算其他 NPC 同槽位或
 *   同一 NPC 预先已匹配但本次未换上的心愿；
 * - 无关的已完成待结算任务保持原状态，不被顺带领取奖励，也不阻塞本次合法心愿结算。
 */
import { describe, expect, it } from 'vitest';
import { validateSaveBundle } from '../../../shared/save/save-schema.ts';
import { applyPlayAction } from '../../src/save/actionService.ts';
import { gameContent } from '../../src/save/progress/content.ts';
import { rewardCoins } from '../../src/save/progress/wallet.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { makeBundle } from '../fixtures.ts';

const NOW = 1_800_000_000_000;
const CHAR_ID = 'c_wish_guard_1';

function profileOf(bundle: AnyRecord): AnyRecord {
  return bundle.profiles[0] as AnyRecord;
}

function makeWishBundle(mutate: (save: AnyRecord) => void = () => {}): AnyRecord {
  const bundle = makeBundle(CHAR_ID) as AnyRecord;
  const save = profileOf(bundle);
  save.inventory.ownedItems = [];
  save.quests = [];
  save.npcs.outfits = {};
  save.progress.metrics = {};
  save.progress.claimedEventIds = [];
  mutate(save);
  return bundle;
}

function fullNpcOutfit(npcId: string, patch: Record<string, string> = {}): Record<string, string> {
  const npc = gameContent().npcs.get(npcId);
  const look = npc && typeof npc.look === 'object' && npc.look !== null ? npc.look : undefined;
  const raw = look && typeof look.outfit === 'object' && look.outfit !== null ? look.outfit : undefined;
  const base = raw ? { ...(raw as Record<string, string>) } : {};
  return { ...base, ...patch };
}

function wishQuest(overrides: Partial<AnyRecord> = {}): AnyRecord {
  return {
    questId: 'q_wish_1',
    characterId: CHAR_ID,
    templateId: 'wish_dress_one',
    kind: 'wish',
    title: '安娜姐姐想要一条新裙子',
    scene: 'boutique',
    npc: 'anna',
    params: { npc: 'anna', dress: 'dress_blue' },
    seed: 1,
    stepIndex: 0,
    stepState: { done: [], flag: false },
    cooked: [],
    status: 'active',
    createdAt: NOW,
    ...overrides,
  };
}

function questCoins(templateId: string, questId: string): number {
  const template = gameContent().templates.get(templateId);
  const reward = template && typeof template.reward === 'object' && template.reward !== null ? template.reward : undefined;
  const coins = reward && Array.isArray(reward.coins) ? (reward.coins as [number, number]) : undefined;
  return rewardCoins(coins, `quest:${questId}`);
}

describe('70 号 T1 guestWish 推进边界', () => {
  it('非 boutique 地图换装只保存穿搭，不完成心愿、不发奖也不产生 serve/dress 指标', () => {
    const bundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue'];
      save.quests = [wishQuest()];
    });
    const save = profileOf(bundle);
    const coinsBefore = save.inventory.coins;
    const outfit = fullNpcOutfit('anna', { dress: 'dress_blue' });

    applyPlayAction(bundle as any, { type: 'setOutfit', subject: 'anna', outfit } as any, 'home', NOW);

    expect(save.npcs.outfits.anna).toEqual(outfit);
    expect(save.quests).toHaveLength(1);
    expect(save.quests[0]).toMatchObject({ questId: 'q_wish_1', status: 'active', stepIndex: 0 });
    expect(save.inventory.coins).toBe(coinsBefore);
    expect(save.progress.claimedEventIds).toEqual([]);
    expect(save.progress.metrics.dressChanges ?? 0).toBe(0);
    expect(save.progress.metrics.customersServed ?? 0).toBe(0);
    expect(save.progress.metrics.wishes ?? 0).toBe(0);
    expect(validateSaveBundle(bundle).ok).toBe(true);
  });

  it('不信用其他 NPC 同槽位的预先匹配心愿，也不顺带推进它', () => {
    const bundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue', 'dress_red'];
      save.npcs.outfits.lin = fullNpcOutfit('lin', { dress: 'dress_red' });
      save.quests = [
        wishQuest(),
        wishQuest({
          questId: 'q_lin',
          title: '琳姐姐想要一条新裙子',
          npc: 'lin',
          params: { npc: 'lin', dress: 'dress_red' },
        }),
      ];
    });
    const save = profileOf(bundle);
    const coinsBefore = save.inventory.coins;

    applyPlayAction(
      bundle as any,
      { type: 'setOutfit', subject: 'anna', outfit: fullNpcOutfit('anna', { dress: 'dress_blue' }) } as any,
      'boutique',
      NOW,
    );

    expect(save.quests).toHaveLength(1);
    expect(save.quests[0]).toMatchObject({ questId: 'q_lin', status: 'active', stepIndex: 0 });
    expect(save.inventory.coins).toBe(coinsBefore + questCoins('wish_dress_one', 'q_wish_1'));
    expect(save.progress.claimedEventIds).toEqual(['quest:q_wish_1']);
    expect(save.progress.metrics.dressChanges).toBe(1);
    expect(save.progress.metrics.customersServed).toBe(1);
    expect(save.progress.metrics.wishes).toBe(1);
    expect(validateSaveBundle(bundle).ok).toBe(true);
  });

  it('同一 NPC 预先已匹配但本次未换上的心愿保持 active，不因全局 settle 被推进', () => {
    const bundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue', 'crown_bow'];
      save.npcs.outfits.anna = fullNpcOutfit('anna', { crown: 'crown_bow' });
      save.quests = [
        wishQuest({
          questId: 'q_crown_old',
          templateId: 'wish_accessory_one',
          title: '安娜姐姐想要一件配饰',
          params: { npc: 'anna', acc: 'crown_bow' },
        }),
        wishQuest(),
      ];
    });
    const save = profileOf(bundle);
    const coinsBefore = save.inventory.coins;

    applyPlayAction(
      bundle as any,
      {
        type: 'setOutfit',
        subject: 'anna',
        outfit: fullNpcOutfit('anna', { crown: 'crown_bow', dress: 'dress_blue' }),
      } as any,
      'boutique',
      NOW,
    );

    expect(save.quests).toHaveLength(1);
    expect(save.quests[0]).toMatchObject({ questId: 'q_crown_old', status: 'active', stepIndex: 0 });
    expect(save.inventory.coins).toBe(coinsBefore + questCoins('wish_dress_one', 'q_wish_1'));
    expect(save.progress.claimedEventIds).toEqual(['quest:q_wish_1']);
    expect(save.progress.metrics.dressChanges).toBe(1);
    expect(save.progress.metrics.customersServed).toBe(1);
    expect(save.progress.metrics.wishes).toBe(1);
    expect(validateSaveBundle(bundle).ok).toBe(true);
  });

  it('不阻塞于无关的已完成待结算任务，也不改变它的状态或替它领取奖励', () => {
    const bundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue', 'crown_bow'];
      save.quests = [
        wishQuest(),
        wishQuest({
          questId: 'q_pending_other',
          templateId: 'wish_accessory_one',
          title: '安娜姐姐想要一件配饰',
          params: { npc: 'anna', acc: 'crown_bow' },
          status: 'completed',
        }),
      ];
    });
    const save = profileOf(bundle);
    const coinsBefore = save.inventory.coins;

    applyPlayAction(
      bundle as any,
      { type: 'setOutfit', subject: 'anna', outfit: fullNpcOutfit('anna', { dress: 'dress_blue' }) } as any,
      'boutique',
      NOW,
    );

    expect(save.quests).toHaveLength(1);
    expect(save.quests[0]).toMatchObject({ questId: 'q_pending_other', status: 'completed' });
    expect(save.inventory.coins).toBe(coinsBefore + questCoins('wish_dress_one', 'q_wish_1'));
    expect(save.progress.claimedEventIds).toEqual(['quest:q_wish_1']);
    expect(save.progress.metrics.dressChanges).toBe(1);
    expect(save.progress.metrics.customersServed).toBe(1);
    expect(save.progress.metrics.wishes).toBe(1);
    expect(validateSaveBundle(bundle).ok).toBe(true);
  });
});
