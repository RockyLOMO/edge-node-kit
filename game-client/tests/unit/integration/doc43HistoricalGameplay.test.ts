/**
 * 43 号 §8.2 H08–H22：历史方案里缺的真实玩法——照片墙、散客订单快照、主角自己的换装心愿、
 * 找物（颜色 / 形状 / 方位 / 数椅子 / 摆玩具）、结构化学习证据、居民故事、内容审计、拼图和路线贴纸。
 * 这里只测规则核心和纯函数（不碰界面）：界面怎么画、点了以后动不动，要靠浏览器实测。
 */
import { describe, expect, it } from 'vitest';
import { validateSaveBundle } from '../../../../shared/save/save-schema';
import { validationFixture } from '../helpers/validation';
import { functionOfFurniture } from '../../../src/core/home/homeObjects';
import { PUZZLE_THEMES } from '../../../src/activities/education/puzzle';
import { DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { selfDressLine } from '../../../src/core/education/english';
import { ENGLISH_TOPICS, cardsOfTopic, englishTopic } from '../../../src/core/education/englishTopics';
import { MAX_EVIDENCE, MAX_EVIDENCE_SUMMARIES, appendEvidence, normalizeEvidence } from '../../../src/core/education/learning';
import { runLearningContentAudit } from '../../../src/core/education/learningAudit';
import { cashierInstruction, generateMathTask, validateMathTask } from '../../../src/core/education/mathgen';
import {
  SHARING_PATTERN_ID,
  activityRng,
  bouquetSequence,
  findCountOptions,
  findPropName,
  findQuestionLine,
  findRoom,
  outfitMemoryRound,
  pairDeck,
  petRoute,
  routeNeighbors,
  sharingTargets,
  shuffledPieces,
  sortingRound,
  treasureTargets,
  validFindAnswer,
  type FindProp,
} from '../../../src/core/education/playActivities';
import { stickerEarned, stickerUnlockHint } from '../../../src/core/education/progress';
import { selfDressTargets } from '../../../src/core/education/quests';
import { buildActivityEvidence } from '../../../src/core/rules';
import { isSafeSvg } from '../../../src/core/save/sanitize';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { renderItemIconSVG } from '../../../src/renderers/inventory/items';
import { renderPet4DirInner, renderPetSVG } from '../../../src/renderers/actor/pets';
import { SHIRT_COLLAR, SHIRT_SHORTS } from '../../../src/renderers/actor/wardrobe';
import { Rng } from '../../../src/core/rng';
import { TIER_MATH, tierPool } from '../../../src/core/education/tiers';
import { FURNITURE_INTERACTIONS, MATH_TEMPLATE_IDS, SCENE_IDS, type ActiveOrder, type ActivityEvidenceInput, type PlacedFurniture, type SaveData, type Tier } from '../../../src/core/types';
import { appendOrderSignature, orderSignature, pickFreshOrder, walkInOrderProblem } from '../../../src/core/service/walkInOrders';
import { apply, freshSave, loadContent, NOW, photoFixture, reload } from '../../helpers';

const content = loadContent();

const homeOf = (save: SaveData) => save.rooms.find((room) => room.roomId.endsWith(':home'))!;
const evidenceOf = (save: SaveData) => save.learning.evidence ?? [];
const questOf = (save: SaveData, templateId: string) => save.quests.find((quest) => quest.templateId === templateId)!;
/** 拼图的解法：把每一块换回原位 */
const solve = (pieces: number[]): number[] => {
  const swaps: number[] = [];
  const order = [...pieces];
  for (let index = 0; index < order.length; index++) {
    if (order[index] === index) continue;
    const other = order.indexOf(index);
    swaps.push(index, other);
    [order[index], order[other]] = [order[other], order[index]];
  }
  return swaps;
};
/** 走路线的一条合法路径 */
const routePath = (blocked: Set<number>): number[] => {
  const prev = new Map<number, number>([[0, -1]]);
  const queue = [0];
  for (let head = 0; head < queue.length && !prev.has(15); head++) {
    for (const next of routeNeighbors(queue[head])) {
      if (!blocked.has(next) && !prev.has(next)) {
        prev.set(next, queue[head]);
        queue.push(next);
      }
    }
  }
  const path: number[] = [];
  for (let cell = 15; cell !== 0 && prev.has(cell); cell = prev.get(cell)!) path.unshift(cell);
  return path;
};
/** 找物这一局的真实答案（按题目类型） */
const findTruth = (level: Tier, instanceId: string): (string | number)[] => {
  const { props, question } = findRoom(level, instanceId);
  if (question.kind === 'plants') return [...question.answers];
  if (question.kind === 'place') return props.map((prop, index) => (prop.toy ? index : -1)).filter((index) => index >= 0).slice(0, question.count);
  return [question.answer];
};

describe('43 号 H08：照片墙', () => {
  const withWall = (save: SaveData): SaveData => {
    homeOf(save).furniture.push({ instanceId: 'wall_1', furnitureId: 'photo_wall', x: 0, y: 0, rotation: 0, z: 0, state: {}, placedAt: NOW } satisfies PlacedFurniture);
    save.inventory.furniture.push({ instanceId: 'wall_1', furnitureId: 'photo_wall' });
    return save;
  };
  const photo = (save: SaveData, photoId: string, at = NOW): void => {
    apply(save, { type: 'savePhoto', photo: { ...photoFixture(save), photoId, createdAt: at } }, content);
  };

  it('相框里只能挂相册里已有的游戏照片；挂上后重载还在，取下变空', () => {
    const save = withWall(freshSave(content));
    photo(save, 'p_1');
    expect(() => apply(save, { type: 'setPhotoFrame', room: 'home', instanceId: 'wall_1', frame: 0, photoId: 'p_missing' }, content)).toThrow(/相册里没有/);
    expect(() => apply(save, { type: 'setPhotoFrame', room: 'home', instanceId: 'wall_1', frame: 3, photoId: 'p_1' }, content)).toThrow(/没有这个相框/);
    expect(() => apply(save, { type: 'setPhotoFrame', room: 'home', instanceId: 'wall_none', frame: 0, photoId: 'p_1' }, content)).toThrow(/没有照片展示墙/);
    apply(save, { type: 'setPhotoFrame', room: 'home', instanceId: 'wall_1', frame: 2, photoId: 'p_1' }, content);
    expect(homeOf(save).photoWall).toEqual({ wall_1: [null, null, 'p_1'] });
    const restored = reload(save, content);
    expect(homeOf(restored).photoWall?.wall_1).toEqual([null, null, 'p_1']);
    apply(restored, { type: 'setPhotoFrame', room: 'home', instanceId: 'wall_1', frame: 2, photoId: null }, content);
    expect(homeOf(restored).photoWall?.wall_1).toEqual([null, null, null]);
  });

  it('删掉照片、相册满了挤掉最早一张：挂着它的相框同步清空，不留指向不存在照片的引用', () => {
    const save = withWall(freshSave(content));
    photo(save, 'p_old', NOW - 1000);
    photo(save, 'p_new', NOW);
    apply(save, { type: 'setPhotoFrame', room: 'home', instanceId: 'wall_1', frame: 0, photoId: 'p_old' }, content);
    apply(save, { type: 'setPhotoFrame', room: 'home', instanceId: 'wall_1', frame: 1, photoId: 'p_new' }, content);
    // 相册满了再拍一张：最早的那张（p_old）被挤出去
    const max = content.raw.economy.maxPhotos;
    for (let i = save.album.length; i < max; i++) photo(save, `p_fill_${i}`, NOW + i);
    photo(save, `p_one_more`, NOW + max);
    expect(save.album.length).toBe(max);
    expect(save.album.some((entry) => entry.photoId === 'p_old')).toBe(false);
    expect(homeOf(save).photoWall?.wall_1).toEqual([null, 'p_new', null]);
    apply(save, { type: 'deletePhoto', photoId: 'p_new' }, content);
    expect(homeOf(save).photoWall?.wall_1).toEqual([null, null, null]);
    expect(save.album.some((entry) => entry.photoId === 'p_new')).toBe(false);
  });

  it('删除照片即解除对应相框，未知墙引用被拒绝，读模型不补回不存在的照片', () => {
    const save = withWall(freshSave(content));
    photo(save, 'p_1');
    photo(save, 'p_gone');
    const frame = (instanceId: string, index: number, photoId: string) =>
      apply(save, { type: 'setPhotoFrame', room: 'home', instanceId, frame: index, photoId }, content);
    frame('wall_1', 0, 'p_gone');
    frame('wall_1', 1, 'p_1');
    expect(() => frame('wall_gone', 2, 'p_1')).toThrow();
    apply(save, { type: 'deletePhoto', photoId: 'p_gone' }, content);
    const restored = reload(save, content);
    expect(homeOf(restored).photoWall).toEqual({ wall_1: [null, 'p_1', null] });
  });
});

describe('43 号 H11：散客订单快照', () => {
  const order = (orderId: string, over: Partial<ActiveOrder> = {}): ActiveOrder => ({
    orderId,
    source: 'walkin',
    npcId: 'claire',
    items: [{ recipe: 'cookie', qty: 2, toppings: [] }],
    mathTemplate: 'add20',
    seed: 7,
    tier: 2,
    level: 1,
    phase: 'cook',
    completedSteps: 0,
    commandId: orderId,
    createdAt: NOW,
    ...over,
  });

  it('不合法的快照接不了（订单号、食谱、顶料、模板、难度、阶段）', () => {
    expect(walkInOrderProblem(null, content)).toBe('NO_ORDER');
    expect(walkInOrderProblem(order('wo_ok'), content)).toBeNull();
    expect(walkInOrderProblem(order('wo_ok', { commandId: 'other' }), content)).toBe('ORDER_ID');
    expect(walkInOrderProblem(order('bad id!'), content)).toBe('ORDER_ID');
    expect(walkInOrderProblem(order('wo_ok', { source: 'quest' as never }), content)).toBe('ORDER_SOURCE');
    expect(walkInOrderProblem(order('wo_ok', { npcId: 'nobody' }), content)).toBe('ORDER_NPC');
    expect(walkInOrderProblem(order('wo_ok', { items: [] }), content)).toBe('ORDER_ITEMS');
    expect(walkInOrderProblem(order('wo_ok', { items: [{ recipe: 'no_such', qty: 1, toppings: [] }] }), content)).toBe('ORDER_RECIPE');
    expect(walkInOrderProblem(order('wo_ok', { items: [{ recipe: 'cookie', qty: 0, toppings: [] }] }), content)).toBe('ORDER_QTY');
    expect(walkInOrderProblem(order('wo_ok', { items: [{ recipe: 'cookie', qty: 1, toppings: ['ketchup'] }] }), content)).toBe('ORDER_TOPPINGS');
    expect(walkInOrderProblem(order('wo_ok', { mathTemplate: 'hack' as never }), content)).toBe('ORDER_TEMPLATE');
    expect(walkInOrderProblem(order('wo_ok', { seed: -1 }), content)).toBe('ORDER_SEED');
    expect(walkInOrderProblem(order('wo_ok', { tier: 4 as never }), content)).toBe('ORDER_TIER');
    expect(walkInOrderProblem(order('wo_ok', { level: 3 }), content)).toBe('ORDER_LEVEL');
    expect(walkInOrderProblem(order('wo_ok', { phase: 'done' as never }), content)).toBe('ORDER_PHASE');
    expect(walkInOrderProblem(order('wo_ok', { completedSteps: 4 }), content)).toBe('ORDER_STEPS');
  });

  it('接单先落盘；刷新后还是同一单、同一道题、同样的份数；进行中不能再接一张', () => {
    const save = freshSave(content);
    expect(() => apply(save, { type: 'startWalkInOrder', order: order('wo_ok', { npcId: 'nobody' }) }, content)).toThrow(/生成不了/);
    apply(save, { type: 'startWalkInOrder', order: order('wo_ok') }, content);
    expect(save.progress.activeOrder).toEqual(order('wo_ok'));
    const restored = reload(save, content);
    expect(restored.progress.activeOrder).toEqual(order('wo_ok'));
    expect(() => apply(restored, { type: 'startWalkInOrder', order: order('wo_two') }, content)).toThrow(/已经有一张/);
    // 做好一份：只更新进度，不改订单内容
    apply(restored, { type: 'advanceWalkInOrder', orderId: 'wo_ok', completedSteps: 1, phase: 'choose' }, content);
    expect(reload(restored, content).progress.activeOrder).toEqual(order('wo_ok', { completedSteps: 1, phase: 'choose' }));
    expect(() => apply(restored, { type: 'advanceWalkInOrder', orderId: 'wo_ok', completedSteps: 0, phase: 'cook' }, content)).toThrow();
    expect(() => apply(restored, { type: 'advanceWalkInOrder', orderId: 'wo_old', completedSteps: 1, phase: 'cook' }, content)).toThrow(/已经换了/);
  });

  it('完成：端上来的必须就是这一单，奖励按订单号只发一次，完成后清掉快照并留下签名', () => {
    const save = freshSave(content);
    apply(save, { type: 'startWalkInOrder', order: order('wo_ok') }, content);
    expect(() => apply(save, { type: 'serveWalkInOrder', orderId: 'wo_ok', items: [{ recipe: 'cake', toppings: [] }] }, content)).toThrow(/不一样/);
    expect(() => apply(save, { type: 'serveWalkInOrder', orderId: 'wo_ok', items: order('wo_ok').items, math: { templateId: 'mul', outcome: 'independent' } }, content)).toThrow(/对不上/);
    expect(save.progress.activeOrder).not.toBeNull();
    const coins = save.inventory.coins;
    const orders = save.progress.metrics.orders ?? 0;
    apply(save, { type: 'serveWalkInOrder', orderId: 'wo_ok', items: order('wo_ok').items, math: { templateId: 'add20', outcome: 'independent' } }, content);
    expect(save.inventory.coins).toBeGreaterThan(coins);
    expect(save.progress.metrics.orders).toBe(orders + 1);
    expect(save.learning.skills['math.add20']?.independent).toBe(1);
    expect(save.progress.activeOrder).toBeNull();
    expect(save.progress.recentOrderSignatures).toEqual([orderSignature(order('wo_ok').items, 'add20')]);
    // 连点 / 重试 / 刷新后再提交：什么都不再发
    const after = save.inventory.coins;
    apply(save, { type: 'serveWalkInOrder', orderId: 'wo_ok', items: order('wo_ok').items }, content);
    expect(save.inventory.coins).toBe(after);
    expect(save.progress.metrics.orders).toBe(orders + 1);
    const restored = reload(save, content);
    expect(restored.progress.recentOrderSignatures).toEqual([orderSignature(order('wo_ok').items, 'add20')]);
    expect(() => apply(restored, { type: 'serveWalkInOrder', orderId: 'wo_never_started', items: order('wo_never_started').items }, content)).toThrow(/已经换了/);
  });

  it('放弃：清掉快照、留下签名，不发奖励', () => {
    const save = freshSave(content);
    apply(save, { type: 'startWalkInOrder', order: order('wo_ok') }, content);
    const coins = save.inventory.coins;
    apply(save, { type: 'cancelWalkInOrder', orderId: 'wo_ok' }, content);
    expect(save.progress.activeOrder).toBeNull();
    expect(save.inventory.coins).toBe(coins);
    expect(save.progress.recentOrderSignatures).toHaveLength(1);
    // 已经放弃过：再点一次什么都不做
    apply(save, { type: 'cancelWalkInOrder', orderId: 'wo_ok' }, content);
    expect(save.progress.recentOrderSignatures).toHaveLength(1);
  });

  it('签名最多留 5 条，出新单时优先避开最近 3 条；候选都重复时稳定降级到第一个', () => {
    let recent: string[] = [];
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) recent = appendOrderSignature(recent, id);
    expect(recent).toEqual(['b', 'c', 'd', 'e', 'f']);
    expect(appendOrderSignature(recent, 'c')).toEqual(['b', 'd', 'e', 'f', 'c']);
    const signatureOf = (candidate: string) => candidate;
    // b c d e f：最近 3 条是 d e f，第一个不重复的是 a
    expect(pickFreshOrder(['d', 'e', 'f', 'a', 'b'], recent, signatureOf)).toBe('a');
    // b 在最近 3 条之外，算重复过，可以再出
    expect(pickFreshOrder(['f', 'b'], recent, signatureOf)).toBe('b');
    // 候选都在最近 3 条里：稳定降级到第一个
    expect(pickFreshOrder(['e', 'd'], recent, signatureOf)).toBe('e');
    // 签名 = 结账练习 + 每份甜品的食谱、份数和顶料；太长时改用稳定哈希，保证存得进存档（每条最多 96 个字符）
    expect(orderSignature([{ recipe: 'cake', qty: 1, toppings: ['pearl', 'mint'] }], 'add20')).toBe('add20|cakex1+mint.pearl');
    const big = Array.from({ length: 3 }, () => ({ recipe: 'strawberry_cake', qty: 9, toppings: content.raw.recipes.toppings.slice(0, 8) }));
    const hashed = orderSignature(big, 'add20');
    expect(hashed.length).toBeLessThanOrEqual(96);
    expect(hashed).toMatch(/^add20\|[0-9a-z]+$/);
    expect(orderSignature(big, 'add20')).toBe(hashed);
  });
});

describe('43 号 H12：主角自己的换装心愿', () => {
  const startSelfWish = (templateId: string, seed: string): SaveData => {
    const save = freshSave(content);
    apply(save, { type: 'visit', scene: 'home' }, content);
    apply(save, { type: 'startQuest', templateId, seed }, content);
    return save;
  };
  const wear = (save: SaveData, patch: Record<string, string>): void => {
    apply(save, { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, ...patch } }, content);
  };

  it('一件的心愿：只挑自己拥有的、带颜色词的、此刻没穿在身上的东西；说「Wear the …!」', () => {
    // 包包要走真实装备那条路（见下一个用例），这里挑一个不是包包的目标来测「一件的心愿」
    let save: SaveData = freshSave(content);
    let target = content.raw.items.items[0];
    for (let attempt = 0; attempt < 40; attempt++) {
      save = startSelfWish('wish_self_color_one', `one_${attempt}`);
      const picked = selfDressTargets(questOf(save, 'wish_self_color_one'), save, content)[0];
      target = content.item(picked.itemId)!;
      if (target.slot !== 'bag') break;
    }
    expect(target.slot).not.toBe('bag');
    const quest = questOf(save, 'wish_self_color_one');
    expect(quest.status).toBe('active');
    const targets = selfDressTargets(quest, save, content);
    expect(targets).toHaveLength(1);
    expect(save.inventory.ownedItems).toContain(target.id);
    expect(target.words.length).toBeGreaterThan(0);
    expect(save.profile.outfit[target.slot as keyof typeof save.profile.outfit]).not.toBe(target.id);
    const line = selfDressLine(targets, content);
    expect(line.sentence).toBe(`Wear the ${target.en}!`);
    expect(line.zh).toContain(target.zh);
    expect(line.skillIds).toEqual(target.words.map((word) => `en.word.${word}`));
    // 穿别的：不算完成
    const other = content.raw.items.items.find((item) => item.slot === target.slot && !item.none && item.id !== target.id && save.inventory.ownedItems.includes(item.id));
    if (other) {
      wear(save, { [target.slot]: other.id });
      expect(quest.status).toBe('active');
    }
    const coins = save.inventory.coins;
    wear(save, { [target.slot]: target.id });
    // 完成的心愿发完奖就从 save.quests 里移走（规则核心的 settle）：状态看手里这份记录
    expect(quest.status).toBe('claimed');
    expect(save.quests.some((entry) => entry.templateId === 'wish_self_color_one')).toBe(false);
    expect(save.inventory.coins).toBeGreaterThan(coins);
    for (const word of target.words) expect(save.learning.skills[`en.word.${word}`]?.independent ?? 0).toBeGreaterThanOrEqual(1);
    // 看过中文提示的那一次按「提示后完成」记，不算独立完成
    let hinted = freshSave(content);
    let hintedTarget = targets[0];
    for (let attempt = 0; attempt < 40; attempt++) {
      hinted = startSelfWish('wish_self_color_one', `hinted_${attempt}`);
      hintedTarget = selfDressTargets(questOf(hinted, 'wish_self_color_one'), hinted, content)[0];
      if (hintedTarget.slot !== 'bag') break;
    }
    expect(hintedTarget.slot).not.toBe('bag');
    const hintedQuest = questOf(hinted, 'wish_self_color_one');
    apply(hinted, { type: 'questHint', questId: hintedQuest.questId }, content);
    wear(hinted, { [hintedTarget.slot]: hintedTarget.itemId });
    expect(hintedQuest.status).toBe('claimed');
    expect(hinted.learning.skills[`en.word.${content.item(hintedTarget.itemId)!.words[0]}`]?.hinted).toBe(1);
  });

  it('两件的心愿：两件在不同的槽位上，要一起穿在身上才算完成；说「Put on … and … for the party!」', () => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const save = startSelfWish('wish_self_color_two', `two_${attempt}`);
      const quest = questOf(save, 'wish_self_color_two');
      const targets = selfDressTargets(quest, save, content);
      expect(targets).toHaveLength(2);
      // 包包要走真实装备那条路，这里只挑没有包包的组合来测「两件一起穿」
      if (targets.some((target) => target.slot === 'bag')) continue;
      expect(targets[0].slot).not.toBe(targets[1].slot);
      const line = selfDressLine(targets, content);
      expect(line.sentence).toBe(`Put on ${targets[0].en} and ${targets[1].en} for the party!`);
      // 只穿一件：不算完成
      wear(save, { [targets[0].slot]: targets[0].itemId });
      expect(quest.status).toBe('active');
      wear(save, { [targets[1].slot]: targets[1].itemId });
      // 完成的心愿发完奖就从 save.quests 里移走：状态看手里这份记录
      expect(quest.status).toBe('claimed');
      expect(save.quests.some((entry) => entry.templateId === 'wish_self_color_two')).toBe(false);
      return;
    }
    throw new Error('40 次里都没抽到不含包包的两件组合');
  });

  it('包包：只改造型里的包包不算，要真的背在身上 / 拿在手上（40 号的实体装备）才算完成', () => {
    const save = freshSave(content);
    apply(save, { type: 'visit', scene: 'home' }, content);
    // 只留一件没穿在身上、带颜色词的东西：黄色星星包（真实购买，不凭空发）
    apply(save, { type: 'buy', kind: 'item', id: 'bag_star' }, content);
    const worn = new Set(Object.values(save.profile.outfit));
    save.inventory.ownedItems = save.inventory.ownedItems.filter((id) => id === 'bag_star' || worn.has(id) || !content.item(id)?.words.some((word) => content.word(word)?.theme === 'color'));
    apply(save, { type: 'startQuest', templateId: 'wish_self_color_one', seed: 'bag' }, content);
    const quest = questOf(save, 'wish_self_color_one');
    expect(selfDressTargets(quest, save, content).map((target) => target.itemId)).toEqual(['bag_star']);
    expect(selfDressLine(selfDressTargets(quest, save, content), content).sentence).toBe('Wear the yellow bag!');
    // 旧办法：直接改造型里的包包——被拦下，心愿不完成
    apply(save, { type: 'setOutfit', subject: 'self', outfit: { ...save.profile.outfit, bag: 'bag_star' } }, content);
    expect(save.profile.outfit.bag).not.toBe('bag_star');
    expect(quest.status).toBe('active');
    // 真的把包包拿在手上才完成（买来的包先在衣柜的收纳格里）
    const bag = save.inventory.physical?.bags.find((entry) => entry.skinId === 'bag_star');
    expect(bag).toBeTruthy();
    apply(save, { type: 'equipBag', bagId: bag!.instanceId, slot: 'left_hand', allowedSourceLocations: ['home_storage'] }, content);
    expect(save.profile.outfit.bag).toBe('bag_star');
    // 完成的心愿发完奖就从 save.quests 里移走：状态看手里这份记录
    expect(quest.status).toBe('claimed');
    expect(save.quests.some((entry) => entry.templateId === 'wish_self_color_one')).toBe(false);
  });

  it('蓝衬衫和绿帽子是真实的衣物（不再拿蓝裙子、薄荷裙顶替）：买回来才能成为心愿目标，穿上才算完成', () => {
    // 计划 43 §8.2 的五样目标——红裙、蓝衬衫、粉包、白鞋、绿帽——都是内容里真实存在、带颜色词的衣物
    const five = ['dress_red', 'shirt_blue', 'bag_heart', 'shoes_white', 'hat_green'].map((id) => content.item(id)!);
    expect(five.map((item) => item.en)).toEqual(['red dress', 'blue shirt', 'pink bag', 'white shoes', 'green hat']);
    for (const item of five) expect(item.words.some((word) => content.word(word)?.theme === 'color'), item.id).toBe(true);
    // 这两个名字只属于这两件新衣物：蓝色的裙子还叫 blue dress，薄荷裙还叫 green dress
    expect(content.raw.items.items.filter((item) => ['blue shirt', 'green hat'].includes(item.en)).map((item) => item.id)).toEqual(['shirt_blue', 'hat_green']);
    expect(content.item('shirt_blue')!.words).toEqual(['blue', 'shirt']);
    expect(content.item('hat_green')!.words).toEqual(['green', 'hat']);
    // 新存档里没有：要到魔法服饰店里买（不凭空发）；五样里要钱的三件用建号时的星星币就买得起
    const fresh = freshSave(content);
    expect(fresh.inventory.ownedItems).not.toContain('shirt_blue');
    expect(fresh.inventory.ownedItems).not.toContain('hat_green');
    const paid = [content.item('shirt_blue')!, content.item('hat_green')!, content.item('dress_red')!];
    expect(paid.every((item) => item.price > 0)).toBe(true);
    expect(paid.reduce((sum, item) => sum + item.price, 0)).toBeLessThanOrEqual(content.raw.economy.startCoins);

    /** 买下两件新衣物，并且只留这两件「没穿在身上、带颜色词」的东西：心愿只能从它们里挑（真实购买，不凭空发） */
    const realWish = (templateId: string, seed: string): SaveData => {
      const save = freshSave(content);
      apply(save, { type: 'visit', scene: 'home' }, content);
      apply(save, { type: 'buy', kind: 'item', id: 'shirt_blue' }, content);
      apply(save, { type: 'buy', kind: 'item', id: 'hat_green' }, content);
      expect(save.inventory.ownedItems).toEqual(expect.arrayContaining(['shirt_blue', 'hat_green']));
      const worn = new Set(Object.values(save.profile.outfit));
      save.inventory.ownedItems = save.inventory.ownedItems.filter((id) => ['shirt_blue', 'hat_green'].includes(id) || worn.has(id) || !content.item(id)?.words.some((word) => content.word(word)?.theme === 'color'));
      apply(save, { type: 'startQuest', templateId, seed }, content);
      return save;
    };

    // 一件的心愿：两种目标都抽得到；说「Wear the blue shirt!」「Wear the green hat!」；穿上才算完成
    const ones = new Map<string, { save: SaveData; quest: ReturnType<typeof questOf> }>();
    for (let attempt = 0; attempt < 40 && ones.size < 2; attempt++) {
      const save = realWish('wish_self_color_one', `real_one_${attempt}`);
      const quest = questOf(save, 'wish_self_color_one');
      ones.set(selfDressTargets(quest, save, content)[0].itemId, { save, quest });
    }
    expect([...ones.keys()].sort()).toEqual(['hat_green', 'shirt_blue']);
    for (const [itemId, { save, quest }] of ones) {
      const item = content.item(itemId)!;
      const line = selfDressLine(selfDressTargets(quest, save, content), content);
      expect(line.sentence).toBe(`Wear the ${item.en}!`);
      expect(line.zh).toContain(item.zh);
      expect(line.skillIds).toEqual(item.words.map((word) => `en.word.${word}`));
      expect(save.profile.outfit[item.slot as keyof typeof save.profile.outfit]).not.toBe(itemId);
      const coins = save.inventory.coins;
      wear(save, { [item.slot]: itemId });
      expect(quest.status).toBe('claimed');
      expect(save.quests.some((entry) => entry.templateId === 'wish_self_color_one')).toBe(false);
      expect(save.inventory.coins).toBeGreaterThan(coins);
      for (const word of item.words) expect(save.learning.skills[`en.word.${word}`]?.independent ?? 0).toBeGreaterThanOrEqual(1);
    }

    // 两件的心愿：候选只剩这两件（一个在裙子位、一个在头饰位），说「Put on … and … for the party!」
    const two = realWish('wish_self_color_two', 'real_two');
    const twoQuest = questOf(two, 'wish_self_color_two');
    const pair = selfDressTargets(twoQuest, two, content);
    expect(pair.map((target) => target.itemId).sort()).toEqual(['hat_green', 'shirt_blue']);
    expect(pair[0].slot).not.toBe(pair[1].slot);
    expect(selfDressLine(pair, content).sentence).toBe(`Put on ${pair[0].en} and ${pair[1].en} for the party!`);
    wear(two, { [pair[0].slot]: pair[0].itemId });
    expect(twoQuest.status).toBe('active');
    wear(two, { [pair[1].slot]: pair[1].itemId });
    expect(twoQuest.status).toBe('claimed');
    expect(two.progress.metrics.wishes).toBe(1);
  });

  it('蓝衬衫和绿帽子画得出来：衬衫是「上衣 + 短裤」，正面、背面、侧面、坐着都不是裙子；帽子四个朝向都戴在头上', () => {
    const shirt = content.item('shirt_blue')!;
    const hat = content.item('hat_green')!;
    const hatDome = 'M12 37.5C12 3 48 3 48 37.5Z';
    for (const item of [shirt, hat]) {
      const icon = renderItemIconSVG(item, 54);
      expect(icon.startsWith('<svg'), item.id).toBe(true);
      expect(isSafeSvg(icon), item.id).toBe(true);
    }
    expect(renderItemIconSVG(shirt)).toContain(SHIRT_COLLAR);
    expect(renderItemIconSVG(shirt)).toContain(SHIRT_SHORTS);
    expect(renderItemIconSVG(hat)).toContain(hatDome);
    const outfit = { ...DEFAULT_OUTFIT, dress: shirt.id, crown: hat.id };
    for (const bodyType of ['girl', 'boy'] as const) {
      const look = { appearance: { skin: 'peach' as const, eyes: 'violet' as const, bodyType }, outfit };
      for (const facing of ['down', 'up', 'right', 'left'] as const) {
        for (const pose of ['stand', 'sit', 'jump'] as const) {
          for (const floorSit of pose === 'sit' ? [false, true] : [false]) {
            const svg = renderCharacterSVG(look, content, { facing, pose, floorSit });
            const label = `${bodyType} ${facing} ${pose}${floorSit ? ' 盘坐' : ''}`;
            expect(isSafeSvg(svg), label).toBe(true);
            // 帽子：头饰层里就是这顶帽子
            expect(svg, label).toContain('layer-crown');
            expect(svg, label).toContain(hatDome);
            // 衬衫：短裤 + 上衣，没有画成裙子（裙子才用裙摆的渐变）；女生正面和侧面、男生正面都有领子
            expect(svg, label).toContain(SHIRT_SHORTS);
            expect(svg, label).not.toContain('fill="url(#dressGrad_');
            if (facing === 'down' || (bodyType === 'girl' && facing !== 'up')) expect(svg, label).toContain(SHIRT_COLLAR);
          }
        }
      }
    }
  });
});

describe('43 号 H13 / H22：找物房间', () => {
  const colOf = (spot: FindProp['spot']): number => spot.side * 3 + (spot.offset === 0.25 ? 0 : spot.offset === 0.5 ? 1 : 2);

  it('房间里是九件东西 + 云朵椅 + 红裙子：红物、圆物全屋唯一，宽屏窄屏都不互相压住，每道题答案唯一', () => {
    const kinds: Record<number, Set<string>> = { 1: new Set(), 2: new Set(), 3: new Set() };
    for (const level of [1, 2, 3] as const) {
      for (let seed = 0; seed < 200; seed++) {
        const instanceId = `find:${level}:${seed}`;
        const { things, props, question } = findRoom(level, instanceId);
        expect(things).toHaveLength(9);
        expect(props).toHaveLength(11);
        expect(new Set(props.map((prop) => prop.id)).size).toBe(11);
        expect(props.filter((prop) => prop.color === 'red').map((prop) => prop.id)).toEqual(['dress_red']);
        expect(props.filter((prop) => prop.shape === 'round').map((prop) => prop.id)).toEqual(['toy_phone']);
        expect(props.filter((prop) => prop.id === 'cloud_chair')).toHaveLength(1);
        kinds[level].add(question.kind);
        // 宽屏：层 × 前后排 × 落点列，一格一件
        expect(new Set(props.map((prop) => `${prop.spot.layer}:${prop.spot.front}:${colOf(prop.spot)}`)).size).toBe(11);
        // 窄屏：一侧一列，地上的按先后一排一件
        const narrow = new Set<string>();
        const rows = new Map<number, number>();
        for (const prop of props) {
          const row = prop.spot.layer === 'floor' ? rows.get(prop.spot.side) ?? 0 : 0;
          if (prop.spot.layer === 'floor') rows.set(prop.spot.side, row + 1);
          narrow.add(`${prop.spot.side}:${prop.spot.layer}:${row}`);
        }
        expect(narrow.size).toBe(11);
        expect([...rows.values()].every((count) => count <= 3)).toBe(true);
        // 这一道题：真答案通过，别的任何一件都不通过
        const truth = findTruth(level, instanceId);
        expect(validFindAnswer(level, instanceId, truth)).toBe(true);
        for (let other = 0; other < props.length; other++) {
          expect(validFindAnswer(level, instanceId, [other])).toBe(truth.length === 1 && other === truth[0]);
        }
        expect(validFindAnswer(level, instanceId, [99])).toBe(false);
        if (question.kind === 'count') {
          const options = findCountOptions(level, instanceId);
          expect(options).toContain(question.answer);
          expect(new Set(options).size).toBe(options.length);
          expect(options.length).toBeGreaterThanOrEqual(2);
          expect(options.every((value) => Number.isInteger(value) && value >= 1 && value <= 10)).toBe(true);
        }
        if (question.kind === 'place') {
          const line = findQuestionLine(content, level, instanceId);
          // 先示范的那一件真的是玩具，而且和规则核心算出来的一致
          expect(props[line.demo!.index]?.toy).toBe(true);
          expect(line.demo?.en).toMatch(/^Put the .+ on the (left|right)\.$/);
        }
      }
    }
    const expectedKinds: Record<number, string[]> = {
      1: ['name', 'color', 'shape', 'count', 'place'],
      2: ['side', 'relation', 'count', 'color'],
      3: ['plants', 'relation', 'count', 'shape'],
    };
    for (const level of [1, 2, 3] as const) {
      for (const kind of expectedKinds[level]) expect(kinds[level].has(kind), `${level} 星应该出得到 ${kind}`).toBe(true);
    }
  });

  it('题目文字取自词表里的句型：颜色、圆形、数椅子、摆玩具、方位都有，中英一一对应', () => {
    const lines = new Map<string, ReturnType<typeof findQuestionLine>>();
    for (const level of [1, 2, 3] as const) {
      for (let seed = 0; seed < 200; seed++) {
        const line = findQuestionLine(content, level, `find:${level}:${seed}`);
        lines.set(line.en, line);
      }
    }
    const english = [...lines.keys()];
    for (const color of ['red', 'blue', 'purple', 'turquoise', 'green', 'orange']) expect(english).toContain(`Find the ${color} item.`);
    expect(english).toContain('Find the round object.');
    expect(english).toContain('How many chairs are there?');
    expect(english).toContain('Put two toys on the left.');
    expect(english).toContain('Put two toys on the right.');
    expect(english).toContain('Find two plants.');
    expect(english.some((line) => /^Find the object in front of the .+\.$/.test(line))).toBe(true);
    expect(english.some((line) => /^Find the object behind the .+\.$/.test(line))).toBe(true);
    expect(english.some((line) => /^Find the object to the (left|right) of the .+\.$/.test(line))).toBe(true);
    expect(english.some((line) => /^Find the object next to the .+\.$/.test(line))).toBe(true);
    for (const line of lines.values()) {
      // 说明句以句号结尾，问句（有几把椅子？）以问号结尾
      expect(/[。？]$/.test(line.zh), line.en).toBe(true);
      expect(line.skillId === 'math.shape' || line.skillId === 'math.count' || !!content.word(line.skillId.slice('en.word.'.length)), line.en).toBe(true);
      for (const id of line.questionIds) expect(content.word(id) || content.item(id) || content.furniture.has(id) || MATH_TEMPLATE_IDS.includes(id as never), `${line.en}: ${id}`).toBeTruthy();
    }
    // 椅子和红裙子的名字取自内容里的家具 / 衣物，不在代码里另存一份
    const { props } = findRoom(1, 'find:names');
    expect(findPropName(content, props.find((prop) => prop.id === 'cloud_chair')!)).toEqual({ en: content.furniture.get('cloud_chair')!.en, zh: content.furniture.get('cloud_chair')!.zh });
    expect(findPropName(content, props.find((prop) => prop.id === 'dress_red')!)).toEqual({ en: content.item('dress_red')!.en, zh: content.item('dress_red')!.zh });
    expect(findPropName(content, props.find((prop) => prop.id === 'teddy')!)).toEqual({ en: 'Teddy Bear', zh: '小熊玩偶' });
  });
});

describe('43 号 H15：拼图的图片主题', () => {
  it('四个主题里的每样东西都有真实图片，题目 id 是内容里真实有的词 / 物品 / 家具；水果主题是苹果、梨、香蕉，梨是真实的梨图（不再是草莓）', () => {
    expect(PUZZLE_THEMES.map((theme) => theme.id)).toEqual(['food', 'fruit', 'furniture', 'number']);
    for (const theme of PUZZLE_THEMES) {
      // 甜品、水果、家居各三样，数字是 1–5 五张
      expect(theme.subjects.length, theme.id).toBe(theme.id === 'number' ? 5 : 3);
      for (const subject of theme.subjects) {
        const picked = theme.pick(content, subject);
        const label = `${theme.id}/${subject}`;
        // 和甜品图同一种切图方式：152×152、viewBox 0 0 64 64 的底图里放一张真实图片，不是占位图
        expect(picked.art.startsWith('<svg width="152" height="152" viewBox="0 0 64 64"'), label).toBe(true);
        expect(picked.art, label).not.toContain('art-missing');
        expect(isSafeSvg(picked.art), label).toBe(true);
        if (theme.id === 'food') expect(picked.questionId, label).toBe('math.shape');
        else if (theme.id === 'number') expect(picked.questionId, label).toBe(picked.word);
        else {
          // 水果、家居：题目 id 就是图里那一样，而且是内容里真实有的词 / 物品 / 家具
          expect(picked.questionId, label).toBe(subject);
          expect(content.word(subject) || content.item(subject) || content.furniture.has(subject), `${label} 的题目 id`).toBeTruthy();
        }
      }
    }
    const fruit = PUZZLE_THEMES.find((theme) => theme.id === 'fruit')!;
    expect(fruit.subjects).toEqual(['apple', 'pear', 'banana']);
    expect(fruit.subjects).not.toContain('strawberry');
    // 三样水果拼完之后点播的都是词表里的单词
    for (const subject of fruit.subjects) expect(content.word(fruit.pick(content, subject).word)?.en, subject).toBe(fruit.pick(content, subject).word);
    const pear = fruit.pick(content, 'pear');
    expect(pear).toMatchObject({ word: 'pear', questionId: 'pear' });
    expect(content.word('pear')).toMatchObject({ en: 'pear', zh: '梨' });
    // 三张水果图各不相同；梨这张画的是梨（上窄下圆的轮廓），不是草莓
    const arts = new Map(fruit.subjects.map((subject) => [subject, fruit.pick(content, subject).art]));
    expect(new Set(arts.values()).size).toBe(3);
    expect(arts.get('pear')).toContain('M0 -8.5Q-3.2 -6.5 -3.6 -2.5');
    // 拼好一局梨：规则核心按 pear 这道题记证据
    const evidence = buildActivityEvidence({ instanceId: 'puzzle_pear', activityId: 'puzzle', level: 0, skillId: 'math.shape', questionIds: ['pear'], answers: solve(shuffledPieces(4, activityRng('puzzle_pear', 0))), misses: 0, hints: 0 }, content, NOW);
    expect(evidence.questionIds).toEqual(['pear']);
  });
});

describe('43 号 H16：结构化学习证据', () => {
  const sortingEvidence = (instanceId: string, level: Tier, over: Record<string, unknown> = {}) => {
    const round = sortingRound(level, activityRng(instanceId, 0), level === 1);
    return { type: 'activityEvidence' as const, evidence: { instanceId, activityId: 'sorting' as const, level: level - 1, skillId: level === 1 ? 'math.shape' : 'en.word.short', questionIds: round.things.map((thing) => thing.art.slice(5)), answers: round.targets, misses: 0, hints: 0, ...over } };
  };

  it('规则核心按这一局的实例 id 重新出题核对：真答案记一条，同一局重复提交不累计，假答案被拒', () => {
    const save = freshSave(content);
    apply(save, sortingEvidence('sort_round_1', 2), content);
    expect(evidenceOf(save)).toHaveLength(1);
    expect(evidenceOf(save)[0]).toMatchObject({ instanceId: 'sort_round_1', activityId: 'sorting', skillId: 'en.word.short', firstAttempt: true, assisted: false, correctCount: 9 });
    expect(save.progress.metrics['activity.sorting']).toBe(1);
    apply(save, sortingEvidence('sort_round_1', 2), content);
    expect(evidenceOf(save)).toHaveLength(1);
    expect(save.progress.metrics['activity.sorting']).toBe(1);
    // 答案和这一局对不上：拒绝，也不记指标
    const wrong = sortingRound(2, activityRng('sort_round_2', 0)).targets;
    expect(() => apply(save, sortingEvidence('sort_round_2', 2, { answers: [...wrong.slice(0, -1), wrong[wrong.length - 1] === 0 ? 1 : 0] }), content)).toThrow(/还没有真的完成/);
    expect(() => apply(save, sortingEvidence('sort_round_2', 2, { skillId: 'en.word.nosuchword' }), content)).toThrow();
    expect(() => apply(save, sortingEvidence('sort_round_2', 2, { questionIds: ['not_a_thing'] }), content)).toThrow();
    expect(evidenceOf(save)).toHaveLength(1);
    expect(save.progress.metrics['activity.sorting']).toBe(1);
    // 点错过 / 看过提示：按「提示后完成」记，不听界面自报
    apply(save, sortingEvidence('sort_round_3', 2, { misses: 2 }), content);
    apply(save, sortingEvidence('sort_round_4', 2, { hints: 1 }), content);
    expect(evidenceOf(save).slice(1).every((entry) => entry.firstAttempt === false && entry.assisted === true)).toBe(true);
    // 重载后还在
    expect(evidenceOf(reload(save, content))).toHaveLength(3);
    expect(reload(save, content).progress.metrics['activity.sorting']).toBe(3);
  });

  it('找物、拼图、读钟、盘子数学、英语听选：每类活动的真答案都能过，改错一步就被拒；不是心愿玩法的活动只记证据不记活动指标', () => {
    const save = freshSave(content);
    const findId = 'find_round_1';
    apply(save, { type: 'activityEvidence', evidence: { instanceId: findId, activityId: 'find', level: 0, skillId: 'math.shape', questionIds: [], answers: findTruth(1, findId), misses: 0, hints: 0 } }, content);
    // 找物的考点由规则核心自己算：界面随手填的 skillId 被换成这一局真实的词
    expect(evidenceOf(save)[0].skillId).toBe(findQuestionLine(content, 1, findId).skillId);
    expect(evidenceOf(save)[0].questionIds).toEqual(findQuestionLine(content, 1, findId).questionIds);
    expect(save.progress.metrics['activity.find']).toBeUndefined();

    const puzzleId = 'puzzle_round_1';
    apply(save, { type: 'activityEvidence', evidence: { instanceId: puzzleId, activityId: 'puzzle', level: 0, skillId: 'math.shape', questionIds: ['apple'], answers: solve(shuffledPieces(4, activityRng(puzzleId, 0))), misses: 0, hints: 0 } }, content);
    expect(save.progress.metrics['activity.puzzle']).toBe(1);

    const clockId = 'clock_round_1';
    const clockAnswer = generateMathTask('time', activityRng(clockId, 0), 1).answer;
    apply(save, { type: 'activityEvidence', evidence: { instanceId: clockId, activityId: 'clock', level: 1, skillId: 'math.time', questionIds: ['time'], answers: [clockAnswer], misses: 0, hints: 0 } }, content);
    apply(save, { type: 'activityEvidence', evidence: { instanceId: 'plates_round_1', activityId: 'plates', level: 2, skillId: 'math.compare', questionIds: ['compare'], answers: [generateMathTask('compare', activityRng('plates_round_1', 0), 2).answer], misses: 0, hints: 0 } }, content);
    apply(save, { type: 'activityEvidence', evidence: { instanceId: 'english_q_1', activityId: 'english', level: 0, skillId: 'en.word.red', questionIds: ['red'], answers: [1], misses: 0, hints: 0 } }, content);
    expect(evidenceOf(save)).toHaveLength(5);
    // 每一类改错答案 / 换成别的实例 id 都被拒
    const wrong = (evidence: Omit<ActivityEvidenceInput, 'misses' | 'hints'>) => ({ type: 'activityEvidence' as const, evidence: { ...evidence, misses: 0, hints: 0 } });
    expect(() => apply(save, wrong({ instanceId: 'find_round_2', activityId: 'find', level: 0, skillId: 'math.shape', questionIds: [], answers: [99] }), content)).toThrow(/还没有真的完成/);
    expect(() => apply(save, wrong({ instanceId: 'puzzle_round_2', activityId: 'puzzle', level: 0, skillId: 'math.shape', questionIds: ['apple'], answers: solve(shuffledPieces(4, activityRng('puzzle_round_1', 0))) }), content)).toThrow(/还没有真的完成/);
    expect(() => apply(save, wrong({ instanceId: clockId, activityId: 'clock', level: 1, skillId: 'math.time', questionIds: ['time'], answers: [clockAnswer + 1] }), content)).toThrow(/还没有真的完成/);
    expect(() => apply(save, wrong({ instanceId: 'plates_round_2', activityId: 'plates', level: 2, skillId: 'math.sub', questionIds: ['sub'], answers: [-1] }), content)).toThrow(/还没有真的完成/);
    expect(() => apply(save, wrong({ instanceId: 'english_q_2', activityId: 'english', level: 0, skillId: 'en.word.red', questionIds: [], answers: [1] }), content)).toThrow(/还没有真的完成/);
    expect(evidenceOf(save)).toHaveLength(5);
    // 直接调规则核心的核对函数（内容审计用的就是它）：全部 12 类活动、三档难度的真答案都过、假答案都被拒
    for (const activityId of ['sorting', 'sharing', 'pairs', 'puzzle', 'treasure', 'bouquet', 'route', 'find', 'clock', 'plates', 'outfit', 'english'] as const) {
      for (const level of [0, 1, 2]) {
        const instanceId = `direct_${activityId}_${level}`;
        const rng = activityRng(instanceId, 0);
        const base = { instanceId, activityId, level, misses: 0, hints: 0 };
        const npc = content.npcs.get('princess') ?? content.guide();
        const outfit = outfitMemoryRound(npc.look.outfit, content.raw.items.items, (level + 1) as Tier, activityRng(instanceId, 0));
        const inputs: Record<string, Parameters<typeof buildActivityEvidence>[0]> = {
          sorting: { ...base, skillId: 'en.word.short', questionIds: ['teddy'], answers: sortingRound((level + 1) as Tier, activityRng(instanceId, 0), level === 0).targets },
          sharing: { ...base, skillId: 'math.share', questionIds: ['share'], answers: [...sharingTargets((level + 1) as Tier, activityRng(instanceId, 0).chance(0.5))] },
          pairs: (() => {
            const deck = pairDeck((level + 1) as Tier, activityRng(instanceId, 0));
            const used = new Set<number>();
            const answers: number[] = [];
            for (let first = 0; first < deck.length; first++) {
              if (used.has(first)) continue;
              const second = deck.findIndex((value, index) => index > first && value === deck[first]);
              used.add(first);
              used.add(second);
              answers.push(first, second);
            }
            return { ...base, skillId: 'math.shape', questionIds: ['teddy'], answers };
          })(),
          puzzle: { ...base, skillId: 'math.shape', questionIds: ['apple'], answers: solve(shuffledPieces([4, 9, 12][level], activityRng(instanceId, 0))) },
          treasure: { ...base, skillId: 'en.word.rose', questionIds: ['rose'], answers: [...treasureTargets((level + 1) as Tier, activityRng(instanceId, 0))] },
          bouquet: { ...base, skillId: 'math.pattern', questionIds: ['rose'], answers: [...bouquetSequence((level + 1) as Tier, activityRng(instanceId, 0)).target] },
          route: { ...base, skillId: 'en.word.left', questionIds: ['left', 'right'], answers: routePath(petRoute((level + 1) as Tier, activityRng(instanceId, 0))) },
          find: { ...base, skillId: 'math.shape', questionIds: [], answers: findTruth((level + 1) as Tier, instanceId) },
          clock: { ...base, skillId: 'math.time', questionIds: ['time'], answers: [generateMathTask('time', rng, level).answer] },
          plates: { ...base, skillId: level % 2 === 0 ? 'math.sub' : 'math.compare', questionIds: [level % 2 === 0 ? 'sub' : 'compare'], answers: [generateMathTask(level % 2 === 0 ? 'sub' : 'compare', activityRng(instanceId, 0), level).answer] },
          outfit: { ...base, skillId: 'math.shape', questionIds: outfit.slots.map((slot) => outfit.target[slot]), answers: outfit.slots.map((slot) => outfit.target[slot]) },
          english: { ...base, skillId: 'en.word.red', questionIds: ['red'], answers: [1] },
        };
        const truth = inputs[activityId];
        expect(() => buildActivityEvidence(truth, content, NOW), `${activityId} L${level}`).not.toThrow();
        const answers = truth.answers;
        const last = answers[answers.length - 1];
        const fake = { ...truth, answers: [...answers.slice(0, -1), typeof last === 'number' ? last + 1000 : `${last}-wrong`] };
        expect(() => buildActivityEvidence(fake, content, NOW), `${activityId} L${level} 不该接受假答案`).toThrow();
      }
    }
  });

  it('最多保留 300 条：超出的最旧记录按技能折成计数；技能太多时并进「其它」，总条数一定降下来；重载后形状合法', () => {
    const save = freshSave(content);
    for (let i = 0; i < 420; i++) {
      appendEvidence(save.learning, { instanceId: `round_${i}`, at: NOW + i, activityId: 'english', skillId: `en.word.w${i % 60}`, questionIds: [`w${i % 60}`], firstAttempt: true, correctCount: 1, assisted: false });
    }
    expect(evidenceOf(save).length).toBeLessThanOrEqual(MAX_EVIDENCE);
    expect(evidenceOf(save).length).toBeGreaterThan(0);
    const summaries = evidenceOf(save).filter((entry) => entry.activityId === 'summary');
    // 60 个技能 ≤ 计数上限：每个技能一条计数，折掉的局数合计 = 多出来的条数
    expect(summaries.map((entry) => entry.skillId)).toContain('en.word.w0');
    expect(summaries).toHaveLength(new Set(summaries.map((entry) => entry.skillId)).size);
    expect(summaries.reduce((sum, entry) => sum + (entry.summary?.count ?? 0), 0)).toBe(420 - evidenceOf(save).filter((entry) => entry.activityId !== 'summary').length);
    const restored = reload(save, content);
    expect(evidenceOf(restored).length).toBeLessThanOrEqual(MAX_EVIDENCE);
    // 技能比计数上限还多：多出来的并进「其它」那一条
    const many = freshSave(content);
    for (let i = 0; i < 420; i++) {
      appendEvidence(many.learning, { instanceId: `round_${i}`, at: NOW + i, activityId: 'clock', skillId: `math.t${i}`, questionIds: ['time'], firstAttempt: false, correctCount: 1, assisted: true });
    }
    const folded = evidenceOf(many).filter((entry) => entry.activityId === 'summary');
    expect(evidenceOf(many).length).toBeLessThanOrEqual(MAX_EVIDENCE);
    expect(folded.length).toBeLessThanOrEqual(MAX_EVIDENCE_SUMMARIES + 1);
    expect(folded.some((entry) => entry.skillId === 'other')).toBe(true);
    expect(evidenceOf(reload(many, content)).length).toBeLessThanOrEqual(MAX_EVIDENCE);
    // 读进来的证据：形状不对的丢掉，重复的实例只留第一条
    expect(normalizeEvidence([{ instanceId: 'a', at: 1, activityId: 'clock', skillId: 'math.time', questionIds: ['time'], firstAttempt: true, correctCount: 1, assisted: false }, { instanceId: 'a', at: 2, activityId: 'clock', skillId: 'math.time' }, { instanceId: 'bad id', at: 2, activityId: 'clock', skillId: 'math.time' }, null])).toHaveLength(1);
  });
});

describe('43 号 H20：拼图和路线贴纸', () => {
  it('puzzle_first：只有规则核心核对通过的一局拼图才记一次 activity.puzzle，同一局重复提交不重复，不发额外奖励', () => {
    const sticker = content.raw.scenes.stickers.find((entry) => entry.id === 'puzzle_first')!;
    expect(sticker.unlock).toEqual({ type: 'metric', id: 'activity.puzzle', count: 1 });
    const save = freshSave(content);
    expect(stickerEarned(sticker, save, content)).toBe(false);
    const evidence = (instanceId: string, answers: (string | number)[]) => ({ type: 'activityEvidence' as const, evidence: { instanceId, activityId: 'puzzle' as const, level: 0, skillId: 'math.shape', questionIds: ['apple'], answers, misses: 0, hints: 0 } });
    // 假的拼法：被拒，贴纸不解锁
    expect(() => apply(save, evidence('puzzle_fake', [0, 1, 2]), content)).toThrow(/还没有真的完成/);
    expect(stickerEarned(sticker, save, content)).toBe(false);
    const coins = save.inventory.coins;
    const swaps = solve(shuffledPieces(4, activityRng('puzzle_real', 0)));
    apply(save, evidence('puzzle_real', swaps), content);
    expect(save.progress.metrics['activity.puzzle']).toBe(1);
    expect(stickerEarned(sticker, save, content)).toBe(true);
    apply(save, evidence('puzzle_real', swaps), content);
    expect(save.progress.metrics['activity.puzzle']).toBe(1);
    // 贴纸只靠解锁系统发，证据本身不发钱
    expect(save.inventory.coins).toBe(coins);
    expect(stickerUnlockHint(content, sticker.unlock)).toContain('拼图');
  });

  it('心愿里的拼图 / 规律花束 / 超市打工是真实玩法，完成一次后指标只记一次', () => {
    const save = freshSave(content);
    apply(save, { type: 'visit', scene: 'town' }, content);
    // 花园：去过时尚馆和甜品魔法屋才开放（沿用现有的解锁条件，不绕过；旧 salon 入口已拒绝）
    expect(() => apply(save, { type: 'visit', scene: 'salon' }, content)).toThrow('UNKNOWN_SCENE');
    expect(save.progress.visited.salon).toBeUndefined();
    expect(save.progress.unlocks).not.toContain('garden');
    apply(save, { type: 'visit', scene: 'boutique' }, content);
    expect(save.progress.unlocks).not.toContain('garden');
    apply(save, { type: 'visit', scene: 'bakery' }, content);
    expect(save.progress.unlocks).toContain('garden');
    // 拼图心愿在小镇广场上玩（PLAY_QUEST_SCENES.puzzle）：人还在甜品魔法屋时交不了，要真的回到小镇
    apply(save, { type: 'startQuest', templateId: 'challenge_mayor_puzzle', seed: 'mayor' }, content);
    const quest = questOf(save, 'challenge_mayor_puzzle');
    const puzzleMoves = (): number[] => solve(shuffledPieces(4, activityRng(quest.questId, quest.stepIndex)));
    expect(() => apply(save, { type: 'completeActivity', questId: quest.questId, stepIndex: quest.stepIndex, mode: 'puzzle', values: puzzleMoves() }, content)).toThrow(/心愿已换了/);
    expect(save.progress.metrics['activity.puzzle']).toBeUndefined();
    apply(save, { type: 'visit', scene: 'town' }, content);
    apply(save, { type: 'completeActivity', questId: quest.questId, stepIndex: quest.stepIndex, mode: 'puzzle', values: puzzleMoves() }, content);
    // 完成的任务发完奖就从 save.quests 里移走（规则核心的 settle）：状态看手里这份记录，完成事实看 storyFlags
    expect(quest.status).toBe('claimed');
    expect(save.progress.storyFlags['done:challenge_mayor_puzzle']).toBe(true);
    expect(save.quests.some((entry) => entry.templateId === 'challenge_mayor_puzzle')).toBe(false);
    expect(save.progress.metrics['activity.puzzle']).toBe(1);
    const puzzleSticker = content.raw.scenes.stickers.find((entry) => entry.id === 'puzzle_first')!;
    expect(stickerEarned(puzzleSticker, save, content)).toBe(true);

    // 规律花束在魔法花园里玩：接下心愿后也要人到了花园才算
    apply(save, { type: 'startQuest', templateId: 'challenge_flower_pattern_lily', seed: 'lily' }, content);
    const bouquet = questOf(save, 'challenge_flower_pattern_lily');
    const sequence = bouquetSequence(2, activityRng(bouquet.questId, bouquet.stepIndex));
    expect(() => apply(save, { type: 'completeActivity', questId: bouquet.questId, stepIndex: bouquet.stepIndex, mode: 'bouquet', values: [...sequence.target] }, content)).toThrow(/心愿已换了/);
    apply(save, { type: 'visit', scene: 'garden' }, content);
    apply(save, { type: 'completeActivity', questId: bouquet.questId, stepIndex: bouquet.stepIndex, mode: 'bouquet', values: [...sequence.target] }, content);
    expect(bouquet.status).toBe('claimed');
    expect(save.progress.storyFlags['done:challenge_flower_pattern_lily']).toBe(true);

    apply(save, { type: 'visit', scene: 'supermarket' }, content);
    apply(save, { type: 'startQuest', templateId: 'wish_market_work', seed: 'leo' }, content);
    const work = questOf(save, 'wish_market_work');
    // 别的店打工不算这家店的
    apply(save, { type: 'event', event: { type: 'work', shop: 'bank', orderId: 'bank_job_1' } }, content);
    expect(work.status).toBe('active');
    apply(save, { type: 'event', event: { type: 'work', shop: 'supermarket', orderId: 'market_job_1' } }, content);
    expect(work.status).toBe('claimed');
    expect(save.progress.metrics.wishes).toBe(1);
  });

  it('town_route_first：路线上的每个地方都真的走进去过才解锁；少一个都不行；不额外发币', () => {
    const sticker = content.raw.scenes.stickers.find((entry) => entry.id === 'town_route_first')!;
    expect(sticker.unlock).toEqual({ type: 'route', scenes: ['home', 'town', 'supermarket'] });
    const save = freshSave(content);
    save.progress.visited = {};
    const coins = save.inventory.coins;
    expect(stickerEarned(sticker, save, content)).toBe(false);
    apply(save, { type: 'visit', scene: 'town' }, content);
    apply(save, { type: 'visit', scene: 'supermarket' }, content);
    expect(stickerEarned(sticker, save, content)).toBe(false);
    apply(save, { type: 'visit', scene: 'home' }, content);
    expect(stickerEarned(sticker, save, content)).toBe(true);
    expect(save.inventory.coins).toBe(coins);
    const route = sticker.unlock as Extract<typeof sticker.unlock, { type: 'route' }>;
    const hint = stickerUnlockHint(content, route);
    for (const scene of route.scenes) expect(hint).toContain(content.scene(scene)!.name);
  });
});

describe('43 号 H21：四个数学模板和英语屋', () => {
  it('compare / sub / pattern / time：题目带自己的教具输入，三档难度逐道合法，难度池里有合法权重，收银台有题干', () => {
    for (const [templateId, input] of [['compare', 'plates'], ['sub', 'plates'], ['pattern', 'flowers'], ['time', 'clocks']] as const) {
      let weight = 0;
      for (const tier of [1, 2, 3] as const) weight += tierPool(tier, 'both').find(([id]) => id === templateId)?.[1] ?? 0;
      expect(weight, templateId).toBeGreaterThan(0);
      // 家长只选一年级 / 二年级范围时不出这四个（沿用现有的课程过滤，不改全局难度）
      expect(tierPool(1, 'g1').some(([id]) => id === templateId)).toBe(false);
      expect(tierPool(3, 'g2').some(([id]) => id === templateId)).toBe(false);
      for (let level = 0; level <= 2; level++) {
        for (let seed = 0; seed < 40; seed++) {
          const task = generateMathTask(templateId, new Rng(`h21:${templateId}:${level}:${seed}`), level);
          expect(validateMathTask(task), `${templateId} L${level} #${seed}`).toEqual([]);
          expect(task.input, templateId).toContain(input);
          expect(cashierInstruction(task).trim()).not.toBe('');
        }
      }
    }
    expect(cashierInstruction(generateMathTask('compare', new Rng('h21:cmp'), 0))).toBe('Which plate has more, or are they the same?');
    expect(cashierInstruction(generateMathTask('pattern', new Rng('h21:pat'), 0))).toBe('Look at the flower pattern. What comes next?');
    expect(cashierInstruction(generateMathTask('time', new Rng('h21:time'), 0))).toMatch(/^Which clock shows \d{1,2}:\d\d\?$/);
    // 二星、三星订单里这四个模板各占合法权重
    expect(TIER_MATH[1].weights.compare).toBeGreaterThan(0);
    expect(TIER_MATH[1].weights.sub).toBeGreaterThan(0);
    expect(TIER_MATH[2].weights.pattern).toBeGreaterThan(0);
    expect(TIER_MATH[3].weights.time).toBeGreaterThan(0);
    expect(MATH_TEMPLATE_IDS).toEqual(expect.arrayContaining(['compare', 'sub', 'pattern', 'time']));
  });

  it('英语屋六个新主题（水果 / 厨房工具 / 宠物动作 / 方位 / 天气 / 数量）各有 3–4 张互不相同的卡片，词都在词表里；english 场景直接开放', () => {
    for (const id of ['fruit', 'kitchen', 'petActions', 'position', 'weather', 'quantity']) {
      const topic = englishTopic(id);
      expect(topic, id).toBeTruthy();
      const cards = cardsOfTopic(topic!);
      expect(cards.length).toBeGreaterThanOrEqual(3);
      expect(cards.length).toBeLessThanOrEqual(8);
      expect(new Set(cards.map((card) => card.word)).size).toBe(cards.length);
      for (const card of cards) {
        expect(content.word(card.word), `${id}: ${card.word}`).toBeTruthy();
        expect(card.zh.trim()).not.toBe('');
        expect(card.line.trim()).not.toBe('');
      }
    }
    expect(ENGLISH_TOPICS.map((topic) => topic.id)).toEqual(expect.arrayContaining(['fruit', 'kitchen', 'petActions', 'position', 'weather', 'quantity']));
    expect(SCENE_IDS).toContain('english');
    expect(content.scene('english')?.unlock).toBe('always');
  });
});

describe('43 号 H17 / H19 / H09：居民故事、旧句型、宠物饮水', () => {
  it('居民都有两段自我介绍和一句偏好，中文对照和英文条数一样多；问候故事没有奖励、不去没开放的地方', () => {
    const residents = content.raw.npcs.npcs.filter((npc) => npc.story?.length || npc.preference);
    expect(residents.length).toBeGreaterThanOrEqual(17);
    for (const npc of residents) {
      expect(npc.story?.length, npc.id).toBe(2);
      for (const line of npc.story ?? []) {
        expect(line.en.trim(), npc.id).not.toBe('');
        expect(line.zh.trim(), npc.id).not.toBe('');
      }
      expect(npc.preference?.en.trim(), npc.id).not.toBe('');
      expect(npc.preference?.zh.trim(), npc.id).not.toBe('');
      if (npc.helloZh) expect(npc.helloZh.length, `${npc.id} hello`).toBe(npc.hello.length);
      if (npc.linesZh) expect(npc.linesZh.length, `${npc.id} lines`).toBe(npc.lines.length);
      if (npc.byeZh) expect(npc.byeZh.length, `${npc.id} bye`).toBe(npc.bye.length);
    }
    const open = new Set<string>(content.raw.scenes.scenes.map((scene) => scene.id));
    const greetings = content.raw.quests.templates.filter((template) => template.id.startsWith('story43_hello_'));
    expect(greetings.length).toBeGreaterThanOrEqual(10);
    for (const template of greetings) {
      expect(template.reward, template.id).toEqual({});
      expect(open.has(template.scene), template.id).toBe(true);
      for (const step of template.steps) {
        if (step.type === 'visit') expect(open.has(step.scene), template.id).toBe(true);
        if (step.type === 'talk') expect(content.npcs.has(step.npc), template.id).toBe(true);
      }
      // 当面问好：按任务说的走到那位居民在的地方（广场、星光银行或星光超市），和他 / 她说话就完成，什么都不发
      const save = freshSave(content);
      apply(save, { type: 'startQuest', templateId: template.id, seed: template.id }, content);
      const quest = save.quests.find((entry) => entry.templateId === template.id);
      if (!quest) throw new Error(`${template.id} 没能接下`);
      const coins = save.inventory.coins;
      const before = save.inventory.stars;
      apply(save, { type: 'visit', scene: 'town' }, content);
      for (const step of template.steps) if (step.type === 'visit') apply(save, { type: 'visit', scene: step.scene }, content);
      apply(save, { type: 'event', event: { type: 'talk', npc: template.npc! } }, content);
      expect(quest.status, template.id).toBe('claimed');
      expect(save.inventory.coins).toBe(coins);
      expect(save.inventory.stars).toBe(before);
    }
  });

  it('H19：分餐用语和七个新句型在词表里，并真的被活动用到；H09：饮水台登记了 drink 互动', () => {
    expect(content.pattern(SHARING_PATTERN_ID)?.en).toBe('One for you and one for me.');
    for (const id of ['find_the', 'find_color', 'find_round', 'how_many', 'put_on_left', 'put_on_right']) expect(content.pattern(id), id).toBeTruthy();
    for (const id of ['flour', 'sugar', 'cream', 'chocolate', 'sprinkles', 'boba', 'mint', 'candle']) {
      expect(content.word(id)?.theme, id).toBe('kitchen');
    }
    const fountain = content.furniture.get('pet_fountain')!;
    expect(fountain.interactive).toContain('drink');
    expect(FURNITURE_INTERACTIONS).toContain('drink');
    expect(functionOfFurniture(fountain)).toBe('pet_fountain');
  });
});

describe('43 号 H10：宠物睡觉的卧姿', () => {
  it('睡着时是趴卧：身体摊平、头放低枕在身体上、前爪收在头前；醒着时仍是站姿；四个朝向和四种宠物都对', () => {
    for (const kind of ['cat', 'dog', 'rabbit', 'duck'] as const) {
      const def = content.petDef(kind)!;
      const awakeFront = renderPetSVG(kind, def, { facing: 'down' });
      const sleepFront = renderPetSVG(kind, def, { facing: 'down', sleeping: true });
      const sleepSide = renderPetSVG(kind, def, { facing: 'right', sleeping: true });
      const sleepLeft = renderPetSVG(kind, def, { facing: 'left', sleeping: true });
      expect(awakeFront, kind).toContain('data-pose="upright"');
      expect(sleepFront, kind).toContain('data-pose="lying"');
      expect(sleepFront, kind).toContain('data-expression="sleeping"');
      // 正面：趴卧的身体（宽而扁）+ 放低并歪一点的头 + 头前两只前爪
      expect(sleepFront, kind).toContain('<ellipse cx="50" cy="80" rx="31" ry="14"');
      expect(sleepFront, kind).toContain('translate(0 15) rotate(-5 50 46)');
      expect(sleepFront, kind).not.toContain('<ellipse cx="50" cy="76" rx="21" ry="17"');
      // 侧面：摊平的身体 + 放低的头 + 前伸的爪子；跑动的四条腿不再出现
      expect(sleepSide, kind).toContain('<ellipse cx="44" cy="82" rx="33" ry="12.5"');
      expect(sleepSide, kind).toContain('translate(3 18) rotate(6 65 46)');
      expect(sleepSide, kind).not.toContain('奔跑四足');
      expect(sleepLeft, kind).toContain('scale(-1 1)');
      // 闭眼
      expect(sleepFront, kind).toContain('Q40 44 45 48');
      // 房间里的轻四向两层（正面 + 侧面）用的是同一套卧姿
      const both = renderPet4DirInner(kind, def, { sleeping: true });
      expect(both, kind).toContain('pet-view-front');
      expect(both, kind).toContain('pet-view-side');
      expect(both, kind).toContain('<ellipse cx="44" cy="82" rx="33" ry="12.5"');
    }
  });
});

describe('43 号 H18：学习内容审计（现有内容校验的扩展）', () => {
  it('词汇、句型、实际题目、活动、任务、贴纸都过；12 类活动三档难度真答案全过、假答案全拒', () => {
    const report = runLearningContentAudit(content);
    expect(report.errors, report.errors.slice(0, 12).join('\n')).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.scene.ok).toBe(true);
    // 只有被真实引用的才算课程：衣物 / 家具挂的词、英语屋卡片、找物题目
    expect(report.vocabulary.total).toBe(content.raw.skills.words.length);
    expect(report.vocabulary.referenced).toBeGreaterThan(50);
    expect(report.vocabulary.missing).toEqual([]);
    expect(report.patterns.total).toBe(content.raw.skills.patterns.length);
    expect(report.patterns.referenced).toBeGreaterThan(10);
    for (const task of report.tasks) {
      expect(task.generated, task.templateId).toBe(72);
      expect(task.invalid, task.templateId).toBe(0);
    }
    for (const id of ['compare', 'sub', 'pattern', 'time']) {
      const task = report.tasks.find((entry) => entry.templateId === id)!;
      expect(task.poolWeight, id).toBeGreaterThan(0);
      expect(task.curriculum, id).toEqual(['both']);
    }
    expect(report.activities).toHaveLength(12);
    for (const activity of report.activities) {
      expect(activity.rounds).toBe(72);
      expect(activity.accepted, activity.activityId).toBe(72);
      expect(activity.rejected, activity.activityId).toBe(72);
    }
    expect(report.quests.total).toBe(content.raw.quests.templates.length);
    expect(report.stickers.total).toBe(content.raw.scenes.stickers.length);
  });

  it('语音覆盖：内容生成器会念到的每一句英文都有播放计划（43 号新加的找物题、示范句、分餐用语已登记，voice/doc43.mjs）', () => {
    const { voice } = runLearningContentAudit(content);
    expect(voice.sentences).toBeGreaterThan(200);
    for (const line of [
      'Find the teddy bear.',
      'Find two plants.',
      'Find the teddy bear on the left.',
      'Which plate has more, or are they the same?',
      'Wear the pink dress!',
      'Put on pink dress and white shoes for the party!',
      ...ENGLISH_TOPICS.flatMap((topic) => cardsOfTopic(topic).map((card) => card.line)),
      // 43 号新加的题目
      'Find the round object.',
      'How many chairs are there?',
      'Put two toys on the left.',
      'Put two toys on the right.',
      'One for you and one for me.',
    ]) {
      expect(voice.withoutPlan, line).not.toContain(line);
    }
    // 颜色、方位和示范句的具体措辞由这一局决定，所以按句式再核一遍：出现了的都必须有计划
    for (const pattern of [
      /^Find the (red|blue|purple|turquoise|green|orange) item\.$/,
      /^Find the object (to the left of|to the right of|next to|behind|in front of) the .+\.$/,
      /^Put the (teddy bear|toy phone|toy kitchen) on the (left|right)\.$/,
    ]) {
      expect(voice.sentences, pattern.source).toBeGreaterThan(0);
      expect(voice.withoutPlan.filter((text) => pattern.test(text)), pattern.source).toEqual([]);
    }
    // 兜底：审计里的任何一句都不允许没有语音
    expect(voice.withoutPlan, '没有播放计划的句子').toEqual([]);
  });
});

describe('43 号 §14.3：新存档字段', () => {
  async function bundleOf(save: SaveData): Promise<Record<string, any>> {
    return JSON.parse(JSON.stringify(validationFixture(save)));
  }

  it('新角色没有未完成的工单，证据、散客订单和相框引用符合服务端字段约束', async () => {
    const save = freshSave(content);
    expect(evidenceOf(reload(freshSave(content), content))).toEqual([]);
    expect(reload(freshSave(content), content).progress.activeOrder).toBeUndefined();
    const instanceId = 'bundle_sort';
    const round = sortingRound(1, activityRng(instanceId, 0), true);
    apply(save, { type: 'activityEvidence', evidence: { instanceId, activityId: 'sorting', level: 0, skillId: 'math.shape', questionIds: round.things.map((thing) => thing.art.slice(5)), answers: round.targets, misses: 0, hints: 0 } }, content);
    apply(save, { type: 'startWalkInOrder', order: { orderId: 'wo_bundle', source: 'walkin', npcId: 'claire', items: [{ recipe: 'cookie', qty: 1, toppings: ['strawberry'] }], mathTemplate: 'time', seed: 3, tier: 3, level: 2, phase: 'math', completedSteps: 1, commandId: 'wo_bundle', createdAt: NOW } }, content);
    const bundle = await bundleOf(save);
    expect(bundle.profiles[0].progress.activeOrder.orderId).toBe('wo_bundle');
    expect(bundle.profiles[0].learning.evidence).toHaveLength(1);
    expect(validateSaveBundle(bundle).ok).toBe(true);
    // 证据超过 300 条、订单字段越界：共享校验拒绝
    const tooMany = await bundleOf(save);
    tooMany.profiles[0].learning.evidence = Array.from({ length: 301 }, (_, i) => ({ instanceId: `e${i}`, at: NOW, activityId: 'english', skillId: 'en.word.red', questionIds: [], firstAttempt: true, correctCount: 1, assisted: false }));
    expect(validateSaveBundle(tooMany).ok).toBe(false);
    const badOrder = await bundleOf(save);
    badOrder.profiles[0].progress.activeOrder.qty = 99;
    expect(validateSaveBundle(badOrder).ok).toBe(false);
    const badOrder2 = await bundleOf(save);
    badOrder2.profiles[0].progress.activeOrder.items[0].qty = 99;
    expect(validateSaveBundle(badOrder2).ok).toBe(false);
  });

  it('相框引用：导出后通过校验；相框数不对、引用格式不对会被拒', async () => {
    const save = freshSave(content);
    homeOf(save).furniture.push({ instanceId: 'wall_1', furnitureId: 'photo_wall', x: 0, y: 0, rotation: 0, z: 0, state: {}, placedAt: NOW } satisfies PlacedFurniture);
    apply(save, { type: 'savePhoto', photo: { ...photoFixture(save), photoId: 'p_1' } }, content);
    apply(save, { type: 'setPhotoFrame', room: 'home', instanceId: 'wall_1', frame: 1, photoId: 'p_1' }, content);
    const bundle = await bundleOf(save);
    expect(bundle.profiles[0].rooms.find((room: any) => room.roomId.endsWith(':home')).photoWall).toEqual({ wall_1: [null, 'p_1', null] });
    expect(validateSaveBundle(bundle).ok).toBe(true);
    const bad = await bundleOf(save);
    bad.profiles[0].rooms.find((room: any) => room.roomId.endsWith(':home')).photoWall = { wall_1: [null, 'p_1', null, null] };
    expect(validateSaveBundle(bad).ok).toBe(false);
  });
});
