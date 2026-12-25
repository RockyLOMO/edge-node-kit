import { expect, test } from 'vitest';
import { activityRng, bouquetSequence, findSpots, matchesSequence, pairDeck, petRoute, plateMathAnswer, plateMathRound, routeNeighbors, sharingTargets, shuffledPieces, SORT_THINGS, sortTargets, treasureTargets } from '../../../src/core/education/playActivities';
import { PLAY_QUEST_SCENES, TIERS } from '../../../src/core/types';
import { Rng } from '../../../src/core/rng';
import { apply, freshSave, loadContent, reload } from '../../helpers';

function solve(pieces: number[]): number[] {
  const swaps: number[] = [];
  for (let index = 0; index < pieces.length; index++) {
    if (pieces[index] === index) continue;
    const other = pieces.indexOf(index);
    swaps.push(index, other);
    [pieces[index], pieces[other]] = [pieces[other], pieces[index]];
  }
  return swaps;
}

test('米米兔的拼图验证真实交换并且只能领奖一次', () => {
  const content = loadContent();
  const save = freshSave(content);
  apply(save, { type: 'visit', scene: 'town' }, content);
  const templateId = 'challenge_stage_puzzle';
  apply(save, { type: 'startQuest', templateId, seed: 'picture' }, content);
  const quest = save.quests.find((entry) => entry.templateId === templateId)!;
  const values = solve(shuffledPieces(4, activityRng(quest.questId, 0)));
  const action = { type: 'completeActivity', mode: 'puzzle', questId: quest.questId, stepIndex: 0, values } as const;
  expect(() => apply(save, { ...action, values: [0, 12] }, content)).toThrow();
  expect(() => apply(save, { ...action, values: [2, 2] }, content)).toThrow();
  const before = save.inventory.coins;
  apply(save, action, content);
  expect(save.inventory.coins - before).toBeGreaterThanOrEqual(5);
  const restored = reload(save, content);
  expect(() => apply(restored, action, content)).toThrow();
  expect(restored.inventory.coins).toBe(save.inventory.coins);
});

test('活动生成稳定可解，覆盖相等、减到零和十进制数量', () => {
  const rng = new Rng('play-activities');
  expect(plateMathAnswer('compare', [4, 4])).toBe(0);
  expect(plateMathAnswer('sub', [60, 60])).toBe(0);
  for (const tier of [1, 2, 3] as const) {
    for (let i = 0; i < 30; i++) {
      const sub = plateMathRound('sub', tier, rng);
      expect(sub[1]).toBeLessThanOrEqual(sub[0]);
      expect(sub[0]).toBeLessThanOrEqual([10, 20, 99][tier - 1]);
      const round = bouquetSequence(tier, rng);
      expect(round.target.length).toBeGreaterThan(round.cue);
      expect(matchesSequence(round.target, round.target)).toBe(true);
      expect(matchesSequence([...round.target.slice(0, -1), null], round.target)).toBe(false);
      const blocked = petRoute(tier, rng);
      const reachable = new Set([0]);
      for (const cell of reachable) for (const next of routeNeighbors(cell)) if (!blocked.has(next)) reachable.add(next);
      expect(reachable.has(15)).toBe(true);
      const size = [4, 9, 12][tier - 1];
      const pieces = shuffledPieces(size, rng);
      const solved = Array.from({ length: size }, (_, index) => index);
      expect(pieces).not.toEqual(solved);
      expect([...pieces].sort((a, b) => a - b)).toEqual(solved);
    }
  }
});

test('找物房间的落点：九件东西各占一格，怎么洗牌都不会互相压住', () => {
  const rng = new Rng('find-spots');
  const arts = SORT_THINGS.map((thing) => thing.art);
  for (let round = 0; round < 300; round++) {
    const spots = findSpots(rng.shuffle(arts));
    expect(spots).toHaveLength(9);
    // 宽屏：三层，每层每侧有偏左 / 偏右两个落点——九个格子各不相同
    expect(new Set(spots.map((spot) => `${spot.layer}:${spot.side}:${spot.offset}`)).size).toBe(9);
    // 窄屏：每侧只有一列，地上那层拆成前后两排——九件东西仍然各占一格
    expect(new Set(spots.map((spot) => `${spot.layer === 'floor' && spot.front ? 'front' : spot.layer}:${spot.side}`)).size).toBe(9);
    for (const side of [0, 1, 2]) {
      const onSide = spots.filter((spot) => spot.side === side);
      expect(onSide, `第 ${side} 侧应该正好三件`).toHaveLength(3);
      expect(onSide.filter((spot) => spot.layer === 'wall').length).toBeLessThanOrEqual(1);
      expect(onSide.filter((spot) => spot.layer === 'table')).toHaveLength(1);
      expect(onSide.filter((spot) => spot.layer === 'floor').length).toBeLessThanOrEqual(2);
    }
    // 墙上那件和它正下方地上的东西横向错开，不会上下对齐
    const wall = spots.find((spot) => spot.layer === 'wall')!;
    expect(spots.filter((spot) => spot.layer === 'floor' && spot.side === wall.side).every((spot) => spot.offset !== wall.offset)).toBe(true);
  }
});

test('同一活动只推进绑定的任务，重载后也不能重领', () => {
  const content = loadContent();
  const save = freshSave(content);
  apply(save, { type: 'visit', scene: 'home' }, content);
  apply(save, { type: 'startQuest', templateId: 'challenge_p2_tidy', seed: 'tidy' }, content);
  const quest = save.quests.find((entry) => entry.templateId === 'challenge_p2_tidy')!;
  const values = sortTargets(activityRng(quest.questId, quest.stepIndex).shuffle(SORT_THINGS), 1);
  const proof = { type: 'completeActivity', questId: quest.questId, stepIndex: quest.stepIndex, mode: 'sorting', values } as const;
  expect(() => apply(save, { type: 'event', event: { type: 'activity', mode: 'sorting' } }, content)).toThrowError(/ACTIVITY_PROOF_REQUIRED/);
  expect(() => apply(save, { ...proof, values: [0] }, content)).toThrowError(/心愿要求/);
  const before = save.inventory.coins;
  apply(save, proof, content);
  expect(save.inventory.coins - before).toBeGreaterThanOrEqual(5);
  expect(save.progress.metrics['activity.sorting']).toBe(1);
  const loaded = reload(save, content);
  expect(() => apply(loaded, proof, content)).toThrowError(/已换/);
  expect(loaded.inventory.coins).toBe(save.inventory.coins);
});

test('五条跨场景故事的步骤能推进，完成后写一次性标记与贴纸', () => {
  const content = loadContent();
  const stories = content.raw.quests.templates.filter((template) => template.id.startsWith('story_p2_'));
  expect(stories).toHaveLength(5);
  for (const story of stories) {
    const save = freshSave(content, story.id);
    save.quests = [];
    save.progress.unlocks.push('shop', 'garden');
    for (const old of content.raw.quests.templates.filter((template) => template.kind === 'story' && !template.id.startsWith('story_p2_'))) {
      save.progress.storyFlags[`done:${old.id}`] = true;
    }
    apply(save, { type: 'startQuest', templateId: story.id, seed: story.id }, content);
    const quest = save.quests.find((entry) => entry.templateId === story.id)!;
    expect(() => apply(save, { type: 'skipQuestStep', questId: quest.questId }, content), story.id).toThrow();
    for (const [i, step] of story.steps.entries()) {
      switch (step.type) {
        case 'talk': case 'harvest': case 'petPlace': case 'catwalk':
          apply(save, { type: 'event', event: step }, content);
          break;
        case 'photo': apply(save, { type: 'event', event: { type: 'photo', background: step.background! } }, content); break;
        case 'cook': apply(save, { type: 'event', event: { type: 'cook', recipe: step.recipe!, toppings: step.toppings ?? [] } }, content); break;
        case 'pay': apply(save, { type: 'event', event: { type: 'pay', templateId: 'change', outcome: 'independent' } }, content); break;
        case 'place': apply(save, { type: 'event', event: { type: 'place', room: 'bakery', furniture: 'menu' } }, content); break;
        case 'activity': {
          apply(save, { type: 'visit', scene: PLAY_QUEST_SCENES[step.mode] }, content);
          const round = activityRng(quest.questId, i);
          let values: readonly (string | number)[];
          switch (step.mode) {
            case 'sharing': values = sharingTargets(step.tier, round.chance(0.5)); break;
            case 'sorting': values = sortTargets(round.shuffle(SORT_THINGS), step.tier); break;
            case 'bouquet': values = bouquetSequence(step.tier, round).target; break;
            case 'treasure': values = treasureTargets(step.tier, round); break;
            case 'puzzle': values = solve(shuffledPieces([4, 9, 12][step.tier - 1], round)); break;
            case 'pairs': {
              const deck = pairDeck(step.tier, round);
              values = Array.from(new Set(deck)).flatMap((card) => deck.flatMap((entry, index) => entry === card ? [index] : []));
              break;
            }
          }
          apply(save, { type: 'completeActivity', mode: step.mode, questId: quest.questId, stepIndex: i, values: [...values] }, content);
          break;
        }
        default: throw new Error(`${story.id} has an untested step: ${step.type}`);
      }
      expect(quest.stepIndex, `${story.id} step ${i}`).toBe(i + 1);
    }
    expect(save.progress.storyFlags[`done:${story.id}`]).toBe(true);
    expect(save.progress.stickers).toContain(story.reward.sticker);
    const restored = reload(save, content);
    expect(() => apply(restored, { type: 'startQuest', templateId: story.id }, content)).toThrowError(/已经完成/);
  }
});

test('经济抽样：每档十单，重复订单与无奖励练习不抬高收入', () => {
  const content = loadContent();
  const amounts: number[] = [];
  for (const tier of TIERS) {
    const save = freshSave(content, `tier-${tier}`);
    const beginning = save.inventory.coins;
    for (let i = 1; i <= 10; i++) {
      const order = { type: 'orderServed', orderId: `tier-${tier}-${i}`, source: 'walkin', recipe: 'cake', toppings: [], tier } as const;
      apply(save, { type: 'event', event: { type: 'cook', recipe: 'cookie', toppings: [] } }, content);
      apply(save, { type: 'learning', skillIds: ['math.count'], outcome: 'hinted' }, content);
      apply(save, { ...order, toppings: [] }, content);
      const coins = save.inventory.coins;
      apply(save, { ...order, toppings: [] }, content);
      expect(save.inventory.coins).toBe(coins);
    }
    amounts.push(save.inventory.coins - beginning);
    expect(save.inventory.coins).toBeGreaterThanOrEqual(75);
  }
  expect(amounts).toEqual([66, 116, 190]);
});
