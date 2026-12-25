/**
 * 70 号 T1：星光时尚馆真实客人心愿的 setOutfit 服务端权威推进回归。
 *
 * 覆盖：
 * - guestWish 提交的真实 active boutique dress 心愿：换装后完成、发一次模板奖励、
 *   补发一次 serve 并累计 dressChanges / customersServed / wishes；
 * - 多请求物品必须全部真实持有且匹配，本次确实换上至少一件请求物品；
 * - 一次换装匹配多条真实心愿只补一次 serve，各心愿按各自模板奖励只发一次；
 * - 重复提交同一套穿搭、claimedEventIds 已有奖励键时不重复发币或重复 serve；
 * - 非真人 NPC、未拥有/空槽请求物品、场景/任务元数据不匹配的伪造匹配心愿不推进、
 *   不 settle、不发奖也不产生部分事件；
 * - self 换装与普通非心愿 NPC 换装保持原有行为；
 * - 导出 applyFashionIntent 的直接调用语义。
 */
import { describe, expect, it } from 'vitest';
import { validateSaveBundle } from '../../../shared/save/save-schema.ts';
import { applyPlayAction } from '../../src/save/actionService.ts';
import { gameContent } from '../../src/save/progress/content.ts';
import { applyFashionIntent } from '../../src/save/progress/fashionIntents.ts';
import { startQuestInternal } from '../../src/save/progress/quests.ts';
import type { AnyRecord } from '../../src/save/progress/state.ts';
import { rewardCoins } from '../../src/save/progress/wallet.ts';
import { makeBundle } from '../fixtures.ts';

const NOW = 1_800_000_000_000;
const CHAR_ID = 'c_wish_1';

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

function apply(bundle: AnyRecord, action: unknown): void {
  applyPlayAction(bundle as any, action as any, 'boutique', NOW);
}

function fullNpcOutfit(npcId: string, patch: Record<string, string> = {}): Record<string, string> {
  const npc = gameContent().npcs.get(npcId);
  const look = npc && typeof npc.look === 'object' && npc.look !== null ? npc.look : undefined;
  const raw = look && typeof look.outfit === 'object' && look.outfit !== null ? look.outfit : undefined;
  const base: Record<string, string> = raw ? { ...(raw as Record<string, string>) } : {};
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

describe('70 号 T1 时尚馆客人心愿 setOutfit 推进', () => {
  it('真实 active 客人裙装心愿：换装后完成、只发一次模板奖励并补一次 serve', () => {
    const bundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue'];
      save.quests = [wishQuest()];
    });
    const save = profileOf(bundle);
    const coinsBefore = save.inventory.coins;
    const expectedCoins = questCoins('wish_dress_one', 'q_wish_1');
    expect(expectedCoins).toBeGreaterThan(0);
    const outfit = fullNpcOutfit('anna', { dress: 'dress_blue' });

    apply(bundle, { type: 'setOutfit', subject: 'anna', outfit });

    expect(save.npcs.outfits.anna).toEqual(outfit);
    expect(save.quests).toEqual([]);
    expect(save.inventory.coins).toBe(coinsBefore + expectedCoins);
    expect(save.progress.claimedEventIds).toContain('quest:q_wish_1');
    expect(save.progress.metrics.dressChanges).toBe(1);
    expect(save.progress.metrics.customersServed).toBe(1);
    expect(save.progress.metrics.wishes).toBe(1);
    expect(validateSaveBundle(bundle).ok).toBe(true);

    // 重复提交同一套已穿好的穿搭：没有真实变化，不重复发奖、不重复 serve。
    apply(bundle, { type: 'setOutfit', subject: 'anna', outfit });
    expect(save.inventory.coins).toBe(coinsBefore + expectedCoins);
    expect(save.progress.claimedEventIds.filter((id: string) => id === 'quest:q_wish_1')).toHaveLength(1);
    expect(save.progress.metrics.dressChanges).toBe(1);
    expect(save.progress.metrics.customersServed).toBe(1);
    expect(save.progress.metrics.wishes).toBe(1);
    expect(save.quests).toEqual([]);
  });

  it('真实故事从到访后的第 4 步与真实匹配客人心愿被一次合法 setOutfit 共同完成，shop 只解锁一次', () => {
    let storyQuestId = '';
    const bundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue'];
      save.progress.storyFlags['done:story_new_home'] = true;
      const template = gameContent().templates.get('story_new_home_dress');
      expect(template, '权威内容应包含 story_new_home_dress').toBeDefined();
      const story = startQuestInternal(save, template!, 'story_dress_visit_4_seed', 4, gameContent(), NOW);
      expect(story).toMatchObject({
        templateId: 'story_new_home_dress',
        kind: 'story',
        scene: 'boutique',
        status: 'active',
        stepIndex: 4,
      });
      storyQuestId = String(story.questId);
      save.quests.push(wishQuest());
    });
    const save = profileOf(bundle);
    expect(save.quests.map((quest: AnyRecord) => quest.questId)).toEqual(expect.arrayContaining([storyQuestId, 'q_wish_1']));
    const coinsBefore = save.inventory.coins;
    const storyReward = questCoins('story_new_home_dress', storyQuestId);
    const wishReward = questCoins('wish_dress_one', 'q_wish_1');
    expect(storyReward).toBeGreaterThan(0);
    const outfit = fullNpcOutfit('anna', { dress: 'dress_blue' });

    apply(bundle, { type: 'setOutfit', subject: 'anna', outfit });

    expect(save.npcs.outfits.anna).toEqual(outfit);
    expect(save.quests.find((quest: AnyRecord) => quest.questId === storyQuestId)).toBeUndefined();
    expect(save.quests.find((quest: AnyRecord) => quest.questId === 'q_wish_1')).toBeUndefined();
    expect(save.progress.storyFlags['done:story_new_home_dress']).toBe(true);
    expect(save.progress.unlocks.filter((id: string) => id === 'shop')).toEqual(['shop']);
    expect(save.progress.claimedEventIds).toEqual(
      expect.arrayContaining([`quest:${storyQuestId}`, 'quest:q_wish_1']),
    );
    expect(save.inventory.coins).toBe(coinsBefore + storyReward + wishReward);
    expect(save.progress.metrics.dressChanges).toBe(1);
    expect(save.progress.metrics.customersServed).toBe(1);
    expect(save.progress.metrics.wishes).toBe(1);
    expect(validateSaveBundle(bundle).ok).toBe(true);

    // 正常 autoStart：完成 story_new_home_dress 并开放 shop 后，后续故事只接取一次。
    expect(save.quests.filter((quest: AnyRecord) => quest.templateId === 'story_first_decor')).toHaveLength(1);
    expect(save.quests.find((quest: AnyRecord) => quest.templateId === 'story_first_decor')).toMatchObject({
      status: 'active',
      stepIndex: 0,
    });

    // 重复提交同一套穿搭：无实际变化，不重复发奖、解锁或接取后续故事。
    apply(bundle, { type: 'setOutfit', subject: 'anna', outfit });
    expect(save.inventory.coins).toBe(coinsBefore + storyReward + wishReward);
    expect(save.progress.unlocks.filter((id: string) => id === 'shop')).toEqual(['shop']);
    expect(save.progress.claimedEventIds.filter((id: string) => id === `quest:${storyQuestId}`)).toHaveLength(1);
    expect(save.quests.filter((quest: AnyRecord) => quest.templateId === 'story_first_decor')).toHaveLength(1);
    expect(validateSaveBundle(bundle).ok).toBe(true);
  });

  it('多请求物品必须全部匹配；多条真实心愿匹配时只补一次 serve 且各奖一次', () => {
    const bundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue', 'crown_bow', 'crown_gold'];
      save.quests = [
        wishQuest({
          questId: 'q_two_dress',
          templateId: 'wish_dress_two',
          npc: 'anna',
          params: { npc: 'anna', dress: 'dress_blue', acc: 'crown_gold' },
        }),
      ];
    });
    const save = profileOf(bundle);
    const coinsBefore = save.inventory.coins;

    // 只满足裙子，配饰未换：心愿保持 active，不服务也不发奖。
    apply(bundle, {
      type: 'setOutfit',
      subject: 'anna',
      outfit: fullNpcOutfit('anna', { dress: 'dress_blue' }),
    });
    expect(save.quests).toHaveLength(1);
    expect(save.quests[0]).toMatchObject({ questId: 'q_two_dress', status: 'active', stepIndex: 0 });
    expect(save.inventory.coins).toBe(coinsBefore);
    expect(save.progress.claimedEventIds).toEqual([]);
    expect(save.progress.metrics.customersServed ?? 0).toBe(0);
    expect(validateSaveBundle(bundle).ok).toBe(true);

    // 再换上真实持有的配饰：两件都匹配后完成，奖励一次。
    apply(bundle, {
      type: 'setOutfit',
      subject: 'anna',
      outfit: fullNpcOutfit('anna', { dress: 'dress_blue', crown: 'crown_gold' }),
    });
    const twoCoins = questCoins('wish_dress_two', 'q_two_dress');
    expect(twoCoins).toBeGreaterThan(0);
    expect(save.quests).toEqual([]);
    expect(save.inventory.coins).toBe(coinsBefore + twoCoins);
    expect(save.progress.claimedEventIds).toContain('quest:q_two_dress');
    expect(save.progress.metrics.dressChanges).toBe(1);
    expect(save.progress.metrics.customersServed).toBe(1);
    expect(save.progress.metrics.wishes).toBe(1);
    expect(validateSaveBundle(bundle).ok).toBe(true);

    // 两条真实心愿（裙子 + 配饰）在一次换装中同时匹配：一次 serve，两条各自奖励一次。
    const multi = makeWishBundle((s) => {
      s.inventory.ownedItems = ['dress_blue', 'crown_bow'];
      s.quests = [
        wishQuest({
          questId: 'q_dress',
          templateId: 'wish_dress_one',
          npc: 'princess',
          params: { npc: 'princess', dress: 'dress_blue' },
        }),
        wishQuest({
          questId: 'q_acc',
          templateId: 'wish_accessory_one',
          npc: 'princess',
          params: { npc: 'princess', acc: 'crown_bow' },
        }),
      ];
    });
    const multiSave = profileOf(multi);
    const multiBefore = multiSave.inventory.coins;
    apply(multi, {
      type: 'setOutfit',
      subject: 'princess',
      outfit: fullNpcOutfit('princess', { dress: 'dress_blue', crown: 'crown_bow' }),
    });
    expect(multiSave.quests).toEqual([]);
    expect(multiSave.progress.metrics.customersServed).toBe(1);
    expect(multiSave.progress.metrics.dressChanges).toBe(2);
    expect(multiSave.progress.metrics.wishes).toBe(2);
    expect(multiSave.inventory.coins).toBe(
      multiBefore +
        questCoins('wish_dress_one', 'q_dress') +
        questCoins('wish_accessory_one', 'q_acc'),
    );
    expect(multiSave.progress.claimedEventIds).toEqual(
      expect.arrayContaining(['quest:q_dress', 'quest:q_acc']),
    );
    expect(validateSaveBundle(multi).ok).toBe(true);
  });

  it('claimedEventIds 已含该心愿奖励键时不重复发币（永久幂等）', () => {
    const bundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue'];
      save.quests = [wishQuest()];
      save.progress.claimedEventIds = ['quest:q_wish_1'];
    });
    const save = profileOf(bundle);
    const coinsBefore = save.inventory.coins;

    apply(bundle, {
      type: 'setOutfit',
      subject: 'anna',
      outfit: fullNpcOutfit('anna', { dress: 'dress_blue' }),
    });

    expect(save.quests).toEqual([]);
    expect(save.inventory.coins).toBe(coinsBefore);
    expect(save.progress.claimedEventIds.filter((id: string) => id === 'quest:q_wish_1')).toHaveLength(1);
    expect(save.progress.metrics.customersServed).toBe(1);
    expect(validateSaveBundle(bundle).ok).toBe(true);
  });

  it('非真人 NPC、未拥有/空槽请求物品、伪造场景或任务元数据匹配时均不推进不发奖', () => {
    const cases: Array<{ label: string; setup: () => AnyRecord; subject: string; outfit: Record<string, string> }> = [
      {
        label: 'non-human npc',
        subject: 'mimi',
        outfit: fullNpcOutfit('mimi', { dress: 'dress_blue' }),
        setup: () =>
          makeWishBundle((save) => {
            save.inventory.ownedItems = ['dress_blue'];
            save.quests = [wishQuest({ npc: 'mimi', params: { npc: 'mimi', dress: 'dress_blue' } })];
          }),
      },
      {
        label: 'unowned request item',
        subject: 'anna',
        outfit: fullNpcOutfit('anna', { dress: 'dress_blue' }),
        setup: () => makeWishBundle((save) => { save.quests = [wishQuest()]; }),
      },
      {
        label: 'empty none item requested',
        subject: 'anna',
        outfit: fullNpcOutfit('anna', { dress: 'dress_none' }),
        setup: () =>
          makeWishBundle((save) => {
            save.inventory.ownedItems = ['dress_none'];
            save.quests = [wishQuest({ params: { npc: 'anna', dress: 'dress_none' } })];
          }),
      },
      {
        label: 'forged quest scene',
        subject: 'anna',
        outfit: fullNpcOutfit('anna', { dress: 'dress_blue' }),
        setup: () =>
          makeWishBundle((save) => {
            save.inventory.ownedItems = ['dress_blue'];
            save.quests = [wishQuest({ scene: 'home' })];
          }),
      },
      {
        label: 'forged quest kind',
        subject: 'anna',
        outfit: fullNpcOutfit('anna', { dress: 'dress_blue' }),
        setup: () =>
          makeWishBundle((save) => {
            save.inventory.ownedItems = ['dress_blue'];
            save.quests = [wishQuest({ kind: 'story' })];
          }),
      },
    ];

    for (const entry of cases) {
      const bundle = entry.setup();
      const save = profileOf(bundle);
      const coinsBefore = save.inventory.coins;
      apply(bundle, { type: 'setOutfit', subject: entry.subject, outfit: entry.outfit });

      expect(save.npcs.outfits[entry.subject], entry.label).toEqual(entry.outfit);
      expect(save.quests, entry.label).toHaveLength(1);
      expect(save.quests[0], entry.label).toMatchObject({ status: 'active', stepIndex: 0 });
      expect(save.inventory.coins, entry.label).toBe(coinsBefore);
      expect(save.progress.claimedEventIds, entry.label).toEqual([]);
      expect(save.progress.metrics.dressChanges ?? 0, entry.label).toBe(0);
      expect(save.progress.metrics.customersServed ?? 0, entry.label).toBe(0);
      expect(save.progress.metrics.wishes ?? 0, entry.label).toBe(0);
      expect(validateSaveBundle(bundle).ok, entry.label).toBe(true);
    }
  });

  it('self 换装与普通非心愿 NPC 换装保持原有行为，不触发客人 serve 或任务奖励', () => {
    const selfBundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue'];
      save.quests = [wishQuest()];
    });
    const selfSave = profileOf(selfBundle);
    const selfCoins = selfSave.inventory.coins;
    apply(selfBundle, { type: 'setOutfit', subject: 'self', outfit: { dress: 'dress_blue' } });

    expect(selfSave.profile.outfit.dress).toBe('dress_blue');
    expect(selfSave.profile.outfit.bag).toBe('bag_none');
    expect(selfSave.profile.outfit.wand).toBe('wand_none');
    expect(selfSave.profile.outfit.hairStyle).toBe('hair_long');
    expect(selfSave.profile.outfit.hairColor).toBe('hairc_yellow');
    expect(selfSave.inventory.coins).toBe(selfCoins);
    expect(selfSave.quests).toHaveLength(1);
    expect(selfSave.quests[0].status).toBe('active');
    expect(selfSave.progress.claimedEventIds).toEqual([]);
    expect(selfSave.progress.metrics.customersServed ?? 0).toBe(0);
    expect(selfSave.progress.metrics.dressChanges ?? 0).toBe(0);
    expect(validateSaveBundle(selfBundle).ok).toBe(true);

    const npcBundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue'];
    });
    const npcSave = profileOf(npcBundle);
    const npcCoins = npcSave.inventory.coins;
    const leoOutfit = fullNpcOutfit('leo', { dress: 'dress_blue' });
    apply(npcBundle, { type: 'setOutfit', subject: 'leo', outfit: leoOutfit });

    expect(npcSave.npcs.outfits.leo).toEqual(leoOutfit);
    expect(npcSave.inventory.coins).toBe(npcCoins);
    expect(npcSave.quests).toEqual([]);
    expect(npcSave.progress.claimedEventIds).toEqual([]);
    expect(npcSave.progress.metrics.customersServed ?? 0).toBe(0);
    expect(npcSave.progress.metrics.dressChanges ?? 0).toBe(0);
    expect(validateSaveBundle(npcBundle).ok).toBe(true);
  });

  it('导出 applyFashionIntent：无变化/self 返回 false 不改档，合法换装返回 true', () => {
    const idleBundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue'];
      save.npcs.outfits.anna = fullNpcOutfit('anna', { dress: 'dress_blue' });
    });
    const idleSave = profileOf(idleBundle);
    const before = JSON.stringify(idleSave);
    expect(applyFashionIntent(idleSave, 'self', {}, NOW)).toBe(false);
    expect(applyFashionIntent(idleSave, 'anna', fullNpcOutfit('anna', { dress: 'dress_blue' }), NOW)).toBe(false);
    expect(JSON.stringify(idleSave)).toBe(before);

    const readyBundle = makeWishBundle((save) => {
      save.inventory.ownedItems = ['dress_blue'];
      save.quests = [wishQuest()];
      save.npcs.outfits.anna = fullNpcOutfit('anna', { dress: 'dress_blue' });
    });
    const readySave = profileOf(readyBundle);
    const readyCoins = readySave.inventory.coins;
    expect(applyFashionIntent(readySave, 'anna', fullNpcOutfit('anna'), NOW)).toBe(true);
    expect(readySave.quests).toEqual([]);
    expect(readySave.inventory.coins).toBe(readyCoins + questCoins('wish_dress_one', 'q_wish_1'));
    expect(validateSaveBundle(readyBundle).ok).toBe(true);
  });
});
