import { describe, expect, it } from 'vitest';
import { apply, freshSave, loadContent, NOW, photoFixture, reload } from '../../helpers';
import {
  advanceQuest,
  canStart,
  draftOf,
  instantiate,
  isQuestSolvable,
  makeQuestRecord,
  offerWishes,
  pruneQuests,
  questStepScene,
  resolveParams,
  stepText,
} from '../../../src/core/education/quests';
import { RuleError } from '../../../src/core/types';
import { Rng } from '../../../src/core/rng';
import { findFreeSpot, HOME_MAX_COL, HOME_MIN_COL } from '../../../src/core/home/room';
import { Content } from '../../../src/core/content';
import type { SaveData } from '../../../src/core/types';

const content = loadContent();
const SEEDS = 1000;
const wishes = content.raw.quests.templates.filter((t) => t.kind === 'wish');

/** 什么都有了的存档：全部衣服、食谱、家具，宠物动作全解锁 */
function richSave(id = 'char_rich'): SaveData {
  const save = freshSave(content, id);
  save.inventory.coins = 500;
  save.inventory.ownedItems = content.raw.items.items.map((i) => i.id);
  // 留一道「星星饼干」没学，这样「学新甜品」类心愿也有对象
  save.inventory.recipes = content.raw.recipes.recipes.filter((r) => r.id !== 'cookie').map((r) => r.id);
  save.pet.unlockedActions = [...content.petDef(save.pet.kind)!.actions];
  const home = save.rooms[0];
  for (const furnitureId of ['sofa', 'petbed', 'teddy', 'painting', 'cushion']) {
    const def = content.furniture.get(furnitureId)!;
    const spot = findFreeSpot(content.furniture, home.furniture, def);
    if (!spot) throw new Error(`no spot for ${furnitureId}`);
    const instanceId = `f_${furnitureId}`;
    save.inventory.furniture.push({ instanceId, furnitureId });
    home.furniture.push({ instanceId, furnitureId, x: spot.x, y: spot.y, rotation: 0, z: 0, state: {}, placedAt: NOW });
  }
  return save;
}

function generate(templateId: string, seed: string, save: SaveData) {
  const template = content.templates.get(templateId)!;
  const params = resolveParams(template, new Rng(seed), save, content);
  if (!params) return null;
  const draft = instantiate(template, params, save, content);
  return { draft, record: makeQuestRecord(draft, save, seed, 0, NOW) };
}

const snapshotWishes = (save: SaveData) => save.quests.filter((q) => q.kind === 'wish').map((q) => `${q.questId}:${q.templateId}:${q.stepIndex}`);

describe('任务生成可解性（每个模板 1000 个固定种子）', () => {
  // 核心性质：生成器要么返回「现在生成不了」，要么给出一个在当前存档下一定可解的任务，绝不生成卡死的任务
  it.each(wishes.map((t) => [t.id, t] as const))('心愿 %s：新存档上要么不生成、要么可解', (_id, template) => {
    const save = freshSave(content);
    let generated = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const key = `${template.id}:${seed}`;
      const gen = generate(template.id, key, save);
      if (!gen) continue;
      generated++;
      expect(JSON.stringify(gen.draft.steps)).not.toContain('$');
      expect(gen.draft.title).not.toContain('{');
      expect(isQuestSolvable(gen.record, save, content), key).toBe(true);
      for (const text of gen.draft.texts) expect(text).not.toMatch(/[{}]/);
    }
    // 新存档上确实「不适用」的模板只有这两个：需要已购买的家具、需要已解锁的宠物动作以外的不适用项
    expect(generated, `${template.id} 应该在新存档上也能生成`).toBe(SEEDS);
  });

  it.each(wishes.map((t) => [t.id, t] as const))('心愿 %s：什么都有的存档上 1000 个种子全部生成且可解', (_id, template) => {
    const save = richSave();
    for (let seed = 1; seed <= SEEDS; seed++) {
      const key = `${template.id}:rich:${seed}`;
      const gen = generate(template.id, key, save);
      expect(gen, key).not.toBeNull();
      expect(isQuestSolvable(gen!.record, save, content), key).toBe(true);
    }
  });

  it.each(content.raw.quests.templates.filter((t) => t.kind !== 'wish').map((t) => [t.id, t] as const))(
    '故事 / 挑战 %s 的内容本身可解',
    (_id, template) => {
      for (const base of [freshSave(content), richSave()]) {
        // 精品店在新手故事完成后才开放；这里只验证内容本身可解
        if (!base.progress.unlocks.includes('shop')) base.progress.unlocks.push('shop');
        for (let seed = 1; seed <= 50; seed++) {
          const gen = generate(template.id, `${template.id}:${seed}`, base);
          expect(gen, `${template.id} ${seed}`).not.toBeNull();
          expect(isQuestSolvable(gen!.record, base, content), `${template.id} ${seed}`).toBe(true);
        }
      }
    },
  );

  it('新手故事的购买步骤在刚建号时立刻买得起（不必先去刷币）', () => {
    // 25 建号币 + 5 新手故事奖励 + 20 第一单奖励 = 50；精品店此时已开放
    const save = freshSave(content);
    save.inventory.coins = 50;
    save.progress.unlocks.push('shop');
    const gen = generate('story_first_decor', 'afford', save)!;
    expect(isQuestSolvable(gen.record, save, content)).toBe(true);
    const step = gen.draft.steps.find((s) => s.type === 'buy');
    expect(step && step.type === 'buy' && step.maxPrice).toBe(20);
    const cheapest = Math.min(...content.raw.items.furniture.map((f) => f.price));
    expect(cheapest).toBeLessThanOrEqual(8); // 第一笔订单（5–8 币）后就能买到至少一件
  });

  it('不同种子给出不同的目标（不是每次都一样）', () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 200; seed++) {
      const gen = generate('wish_dress_two', `s${seed}`, richSave())!;
      seen.add(JSON.stringify(gen.record.params));
    }
    expect(seen.size).toBeGreaterThan(20);
  });

  it('目标不会是对方身上已经穿着的', () => {
    const save = richSave();
    for (const templateId of ['wish_dress_one', 'wish_makeup_one', 'wish_accessory_one', 'wish_dress_two', 'wish_hair_look', 'wish_full_look']) {
      for (let seed = 1; seed <= 500; seed++) {
        const gen = generate(templateId, `w${seed}`, save)!;
        const worn = { ...content.npcs.get(gen.record.npc)!.look.outfit, ...save.npcs.outfits[gen.record.npc] };
        for (const id of Object.values(gen.record.params)) {
          const item = content.item(id);
          if (item && item.slot !== 'petAcc') expect(worn[item.slot], `${templateId} ${seed} ${id}`).not.toBe(id);
        }
      }
    }
  });
});

describe('受约束情况下的可解性', () => {
  it('家具全部收起来后，需要「放在房间里的家具」的心愿不再出现', () => {
    const save = richSave();
    for (const room of save.rooms) room.furniture = [];
    for (let seed = 1; seed <= 200; seed++) expect(generate('wish_pet_preposition', `p${seed}`, save)).toBeNull();
    for (const o of offerWishes(save, content)) expect(o.templateId).not.toBe('wish_pet_preposition');
  });

  it('没有星星币、没有任何已购家具时，相关心愿不生成，其余仍可解', () => {
    const save = freshSave(content);
    save.inventory.coins = 0;
    save.inventory.furniture = [];
    for (let seed = 1; seed <= 200; seed++) expect(generate('wish_decorate', `d${seed}`, save)).toBeNull();
    const offers = offerWishes(save, content);
    expect(offers.length).toBeGreaterThan(0);
    for (const o of offers) {
      const gen = generate(o.templateId, o.seed, save)!;
      expect(isQuestSolvable(gen.record, save, content)).toBe(true);
    }
  });

  it('全部食谱都学会后「学新甜品」不再出现；宠物动作只从已解锁的里面选', () => {
    const save = freshSave(content);
    save.inventory.recipes = content.raw.recipes.recipes.map((r) => r.id);
    for (let seed = 1; seed <= 200; seed++) expect(generate('wish_cook_new', `n${seed}`, save)).toBeNull();

    const basic = freshSave(content);
    for (let seed = 1; seed <= 200; seed++) {
      const gen = generate('wish_pet_care', `a${seed}`, basic)!;
      expect(['feed', 'pet', 'play']).toContain(gen.record.params.action);
    }
  });

  it('数学模板受限的心愿只要求课程范围内的题目', () => {
    const gen = generate('wish_cook_mul', 'm1', freshSave(content))!;
    const step = gen.draft.steps.find((s) => s.type === 'pay');
    expect(step && step.type === 'pay' && step.templates).toEqual(['mul']);
  });
});

describe('心愿板', () => {
  it('最多同时 3 个，互不重复，接取后不会自动完成，并且都能用给出的种子接取', () => {
    const save = freshSave(content);
    const offers = offerWishes(save, content);
    expect(offers.length).toBe(3);
    expect(new Set(offers.map((o) => o.templateId)).size).toBe(3);
    for (const o of offers) apply(save, { type: 'startQuest', templateId: o.templateId, seed: o.seed }, content);
    const active = save.quests.filter((q) => q.kind === 'wish');
    expect(active).toHaveLength(3);
    expect(active.every((q) => q.stepIndex === 0)).toBe(true);
    expect(save.progress.metrics.wishes ?? 0).toBe(0);
    // 心愿板满了：不再提供新的心愿
    expect(offerWishes(save, content)).toEqual([]);
  });

  it('心愿板满时不能接第 4 个；跳过一个后空出的位置补上新心愿', () => {
    const save = freshSave(content);
    for (const o of offerWishes(save, content)) apply(save, { type: 'startQuest', templateId: o.templateId, seed: o.seed }, content);
    expect(save.quests.filter((q) => q.kind === 'wish')).toHaveLength(3);
    const before = snapshotWishes(save);
    expect(() => apply(save, { type: 'startQuest', templateId: 'wish_photo', seed: 'fourth' }, content)).toThrowError(/心愿板满了/);
    expect(snapshotWishes(save)).toEqual(before);

    const skipped = save.quests.filter((q) => q.kind === 'wish')[0];
    apply(save, { type: 'skipQuest', questId: skipped.questId }, content);
    const more = offerWishes(save, content);
    expect(more.length).toBeGreaterThan(0);
    for (const o of more) expect(save.quests.some((q) => q.templateId === o.templateId)).toBe(false);
    const next = more.find((o) => o.templateId === 'wish_photo') ?? more[0];
    apply(save, { type: 'startQuest', templateId: next.templateId, seed: next.seed }, content);
    expect(save.quests.filter((q) => q.kind === 'wish')).toHaveLength(3);
  });

  it('「换一个」会让心愿板变化', () => {
    const save = freshSave(content);
    const key = () => offerWishes(save, content).map((o) => `${o.templateId}:${o.title}:${JSON.stringify(o.seed)}`).join('|');
    const before = key();
    apply(save, { type: 'rotateWishes' }, content);
    expect(key()).not.toBe(before);
    expect(save.progress.wishCursor).toBe(1);
  });

  it('跳过的心愿可以再接，故事不能重复完成', () => {
    const save = freshSave(content);
    const [offer] = offerWishes(save, content);
    apply(save, { type: 'startQuest', templateId: offer.templateId, seed: offer.seed }, content);
    const q = save.quests.find((x) => x.templateId === offer.templateId)!;
    apply(save, { type: 'skipQuest', questId: q.questId }, content);
    expect(save.quests.some((x) => x.questId === q.questId)).toBe(false);
    expect(canStart(content.templates.get(offer.templateId)!, save, content).ok).toBe(true);

    save.progress.storyFlags['done:story_bunny_birthday'] = true;
    expect(canStart(content.templates.get('story_bunny_birthday')!, save, content).ok).toBe(false);
  });
});

describe('任务推进', () => {
  it('只有故事可以跳过步骤', () => {
    const save = freshSave(content);
    const story = save.quests.find((q) => q.templateId === 'story_new_home')!;
    apply(save, { type: 'skipQuestStep', questId: story.questId }, content);
    expect(save.quests.find((q) => q.questId === story.questId)!.stepIndex).toBe(1);

    const [offer] = offerWishes(save, content);
    apply(save, { type: 'startQuest', templateId: offer.templateId, seed: offer.seed }, content);
    const wish = save.quests.find((q) => q.templateId === offer.templateId)!;
    const before = wish.stepIndex;
    expect(() => apply(save, { type: 'skipQuestStep', questId: wish.questId }, content)).toThrowError(RuleError);
    expect(save.quests.find((q) => q.questId === wish.questId)!.stepIndex).toBe(before);
  });

  it('一个事件只推进一步（三份不同的甜品需要三次上菜）', () => {
    const save = freshSave(content);
    save.progress.storyFlags['done:story_bunny_birthday'] = true;
    apply(save, { type: 'startQuest', templateId: 'story_starlight_party', seed: 'sp' }, content);
    const q = save.quests.find((x) => x.templateId === 'story_starlight_party')!;
    apply(save, { type: 'event', event: { type: 'talk', npc: 'princess' } }, content);
    apply(save, { type: 'event', event: { type: 'catwalk', theme: 'starry' } }, content);
    apply(save, { type: 'visit', scene: 'bakery' }, content);
    expect(q.stepIndex).toBe(3);
    apply(save, { type: 'event', event: { type: 'cook', recipe: 'cake', toppings: [] } }, content);
    expect(q.stepIndex).toBe(4);
    apply(save, { type: 'event', event: { type: 'cook', recipe: 'cake', toppings: [] } }, content);
    expect(q.stepIndex).toBe(4); // 同一种不算「不同」
    apply(save, { type: 'event', event: { type: 'cook', recipe: 'juice', toppings: [] } }, content);
    expect(q.stepIndex).toBe(5);
  });

  it('刷新后进度恢复：换装步骤按持久化的造型继续判断', () => {
    let save = freshSave(content);
    apply(save, { type: 'startQuest', templateId: 'wish_full_look', seed: 'reload-test' }, content);
    const q = save.quests.find((x) => x.templateId === 'wish_full_look')!;
    const draft = draftOf(q, save, content)!;
    const items = (draft.steps[0] as { items: string[] }).items;
    const npc = q.npc;

    const partial = { ...content.npcs.get(npc)!.look.outfit, [content.item(items[0])!.slot]: items[0] };
    apply(save, { type: 'setOutfit', subject: npc, outfit: partial }, content);
    const mid = save.quests.find((x) => x.questId === q.questId)!;
    expect(mid.stepState.done).toEqual([items[0]]);
    expect(mid.stepIndex).toBe(0);

    // 模拟保存 → 重新读取 → 继续玩
    save = structuredClone(save);
    const restored = save.quests.find((x) => x.questId === q.questId)!;
    expect(restored.stepState.done).toEqual([items[0]]);
    expect(advanceQuest(restored, save, content)).toBe(false);

    const full = {
      ...partial,
      [content.item(items[1])!.slot]: items[1],
      [content.item(items[2])!.slot]: items[2],
    };
    const journal = apply(save, { type: 'setOutfit', subject: npc, outfit: full }, content);
    expect(save.quests.some((x) => x.questId === q.questId)).toBe(false);
    expect(journal.some((j) => j.kind === 'questDone' && j.templateId === 'wish_full_look')).toBe(true);
    expect(save.progress.metrics.wishes).toBe(1);
  });

  it('已发现的星星在刷新后自动满足「寻找」步骤', () => {
    const local = new Content(content.raw, content.manifest);
    const base = { id: 'test_find_story', kind: 'story' as const, scene: 'town' as const, repeat: 'once' as const, reward: {}, title: '测试' };
    local.templates.set('test_find_story', { ...base, steps: [{ type: 'find', discovery: 'd_town_tree' }, { type: 'talk', npc: 'mimi' }] });
    const save = freshSave(local);
    apply(save, { type: 'startQuest', templateId: 'test_find_story', seed: 'f' }, local);
    const q = save.quests.find((x) => x.templateId === 'test_find_story')!;
    expect(q.stepIndex).toBe(0);
    // 发现星星的事件在同一个事务里推进任务
    apply(save, { type: 'event', event: { type: 'find', discovery: 'd_town_tree' } }, local);
    expect(q.stepIndex).toBe(1);
    // Doc 37 §12.2：发现星星发星光币，不再新增独立 stars
    expect(save.inventory.stars).toBe(0);
    expect(save.inventory.coins).toBe(62);

    // 另一个角色：星星早已找到，任务开始时不靠事件也应直接跨过这一步
    const other = freshSave(local, 'char_other');
    other.progress.discovered.push('d_town_tree');
    apply(other, { type: 'startQuest', templateId: 'test_find_story', seed: 'f2' }, local);
    const q2 = other.quests.find((x) => x.templateId === 'test_find_story')!;
    expect(q2.stepIndex).toBe(1);
    const reloaded = structuredClone(other);
    expect(reloaded.quests.find((x) => x.questId === q2.questId)!.stepIndex).toBe(1);
  });

  it('文案里的占位符全部替换成可读名称', () => {
    const save = freshSave(content);
    apply(save, { type: 'startQuest', templateId: 'wish_pet_care', seed: 'text-1' }, content);
    const q = save.quests.find((x) => x.templateId === 'wish_pet_care')!;
    expect(stepText(q, save, content)).toContain('棉花糖');
    expect(stepText(q, save, content)).not.toMatch(/[{}]/);
    expect(q.title).not.toMatch(/[{}]/);
  });

  it('引用了已不存在内容的任务在整理存档时被丢弃，其余保留', () => {
    const save = freshSave(content);
    apply(save, { type: 'startQuest', templateId: 'wish_dress_one', seed: 'prune' }, content);
    const wish = save.quests.find((x) => x.templateId === 'wish_dress_one')!;
    expect(wish).toBeTruthy();
    // 三种损坏：模板不存在 / 参数指向不存在的物品 / 参数缺失
    save.quests.push({ ...wish, questId: 'q_ghost', templateId: 'no_such_template' });
    save.quests.push({ ...wish, questId: 'q_ghost2', params: { ...wish.params, dress: 'no_such_item' } });
    save.quests.push({ ...wish, questId: 'q_ghost3', params: { npc: wish.params.npc } });
    pruneQuests(save, content);
    expect(save.quests.map((x) => x.questId).sort()).toEqual([wish.questId, save.quests.find((x) => x.templateId === 'story_new_home')!.questId].sort());
  });
});

describe('任务顺序', () => {
  it('心愿接下之后才自动开始的故事排在心愿前面，重新读取后顺序不变', () => {
    let save = freshSave(content);
    apply(save, { type: 'event', event: { type: 'talk', npc: 'claire' } }, content, NOW + 1);
    const bedSpot = findFreeSpot(content.furniture, save.rooms[0].furniture, content.furniture.get('bed')!, 0, { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL })!;
    apply(save, { type: 'place', room: 'home', instanceId: 'f_bed', x: bedSpot.x, y: bedSpot.y, rotation: 0, z: 0 }, content, NOW + 2);
    apply(save, { type: 'petAction', action: 'pet' }, content, NOW + 3);
    apply(save, { type: 'startQuest', templateId: 'story_new_home_dress', seed: 'branch' }, content, NOW + 4);
    apply(save, { type: 'startQuest', templateId: 'wish_dress_one', seed: 'order' }, content, NOW + 5);
    apply(save, { type: 'visit', scene: 'boutique' }, content, NOW + 6);
    expect(save.quests.map((q) => q.templateId)).toEqual(['story_new_home_dress', 'wish_dress_one']);
    // 故事完成的那一刻「挑一件心爱的小物」自动开始：它比心愿晚开始，但排在心愿前面
    apply(save, { type: 'event', event: { type: 'serve', scene: 'boutique' } }, content, NOW + 7);
    const order = ['story_first_decor', 'wish_dress_one'];
    expect(save.quests.map((q) => q.templateId)).toEqual(order);
    save = reload(save, content);
    expect(save.quests.map((q) => q.templateId)).toEqual(order);
  });
});

describe('跨场景的故事', () => {
  it('「当前这一步在哪个场景」跟着步骤走：提示、地图感叹号和「去这里」都指向下一步所在的店', () => {
    let save = freshSave(content);
    const where = (templateId: string): string => questStepScene(save.quests.find((q) => q.templateId === templateId)!, save, content);
    // 新手故事三步都在家里
    expect(where('story_new_home')).toBe('home');
    apply(save, { type: 'event', event: { type: 'talk', npc: 'claire' } }, content);
    const bedSpot = findFreeSpot(content.furniture, save.rooms[0].furniture, content.furniture.get('bed')!, 0, { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL })!;
    apply(save, { type: 'place', room: 'home', instanceId: 'f_bed', x: bedSpot.x, y: bedSpot.y, rotation: 0, z: 0 }, content);
    apply(save, { type: 'petAction', action: 'pet' }, content);

    // 做完第一份甜品，「挑一件心爱的小物」从精品店开始，然后回家摆，再去美妆间拍照
    apply(save, { type: 'startQuest', templateId: 'story_new_home_cook', seed: 'cross', doneSteps: 3 }, content);
    apply(save, { type: 'visit', scene: 'bakery' }, content);
    apply(save, { type: 'orderServed', orderId: 'story-cook-1', source: 'quest', recipe: 'cake', toppings: ['strawberry'] }, content);
    expect(save.quests.map((q) => q.templateId)).toEqual(['story_first_decor']);
    expect(where('story_first_decor')).toBe('shop');
    apply(save, { type: 'visit', scene: 'shop' }, content);
    expect(where('story_first_decor')).toBe('shop');
    apply(save, { type: 'buy', kind: 'furniture', id: 'wallshelf' }, content);
    expect(where('story_first_decor')).toBe('home');
    apply(save, { type: 'visit', scene: 'home' }, content);
    expect(where('story_first_decor')).toBe('home');
    const wallshelf = content.furniture.get('wallshelf')!;
    const spot = findFreeSpot(content.furniture, save.rooms[0].furniture, wallshelf)!;
    apply(save, { type: 'place', room: 'home', instanceId: save.inventory.furniture.find((f) => f.furnitureId === 'wallshelf')!.instanceId, x: spot.x, y: spot.y, rotation: 0, z: 0 }, content);
    expect(where('story_first_decor')).toBe('boutique');
    save = reload(save, content);
    expect(where('story_first_decor')).toBe('boutique');
  });

  it('每个心愿模板的每一步，所在的场景都在场景表里', () => {
    for (const t of wishes) {
      for (let seed = 0; seed < 40; seed++) {
        const made = generate(t.id, `${t.id}:${seed}`, richSave());
        if (!made) continue;
        for (let index = 0; index < made.draft.steps.length; index++) {
          const scene = questStepScene({ ...made.record, stepIndex: index }, richSave(), content);
          expect(content.scene(scene), `${t.id} 第 ${index + 1} 步`).toBeTruthy();
        }
      }
    }
  });
});

describe('完整故事链', () => {
  it('新手故事 → 第一份订单 → 精品店 → 生日派对 → 星光派对，全程可完成且刷新不丢进度', () => {
    let save = freshSave(content);
    expect(save.quests.map((q) => q.templateId)).toEqual(['story_new_home']);

    // ① 认识向导、摆第一件家具、摸摸宠物
    apply(save, { type: 'event', event: { type: 'talk', npc: 'claire' } }, content);
    const bedSpot = findFreeSpot(content.furniture, save.rooms[0].furniture, content.furniture.get('bed')!, 0, { minCol: HOME_MIN_COL, maxCol: HOME_MAX_COL })!;
    apply(save, { type: 'place', room: 'home', instanceId: 'f_bed', x: bedSpot.x, y: bedSpot.y, rotation: 0, z: 0 }, content);
    const journal = apply(save, { type: 'petAction', action: 'pet' }, content);
    expect(journal.some((j) => j.kind === 'questDone' && j.templateId === 'story_new_home' && j.choiceOf?.length === 2)).toBe(true);
    expect(save.inventory.coins).toBe(60 + 5 + 2);
    save = reload(save, content);

    // ② 选择「做甜品」分支，带着已完成的前三步继续
    apply(save, { type: 'startQuest', templateId: 'story_new_home_cook', seed: 'branch' }, content);
    expect(save.quests.find((q) => q.templateId === 'story_new_home_cook')).toMatchObject({
      stepIndex: 3, stepId: 'story_new_home_cook.04',
    });
    apply(save, { type: 'visit', scene: 'bakery' }, content);
    apply(
      save,
      { type: 'orderServed', orderId: 'order-1', source: 'walkin', recipe: 'cake', toppings: ['strawberry'], math: { templateId: 'add20', outcome: 'independent' } },
      content,
    );
    expect(save.progress.unlocks).toContain('shop');
    expect(save.progress.stickers).toEqual(expect.arrayContaining(['st_first_order', 'st_chef_1']));
    expect(save.progress.metrics.orders).toBe(1);
    expect(save.learning.skills['math.add20'].independent).toBe(1);
    expect(save.quests.map((q) => q.templateId)).toContain('story_first_decor');
    save = reload(save, content);

    // ③ 精品店买家具 → 回家摆好 → 拍照
    const before = save.inventory.coins;
    apply(save, { type: 'visit', scene: 'shop' }, content);
    apply(save, { type: 'buy', kind: 'furniture', id: 'wallshelf' }, content);
    expect(save.inventory.coins).toBe(before - 12);
    apply(save, { type: 'visit', scene: 'home' }, content);
    const home = save.rooms.find((r) => r.roomId.endsWith(':home'))!;
    const teddy = save.inventory.furniture.find((f) => f.furnitureId === 'wallshelf')!;
    const spot = findFreeSpot(content.furniture, home.furniture, content.furniture.get('wallshelf')!)!;
    apply(save, { type: 'place', room: 'home', instanceId: teddy.instanceId, x: spot.x, y: spot.y, rotation: 0, z: 0 }, content);
    apply(save, { type: 'savePhoto', photo: photoFixture(save) }, content);
    expect(save.progress.storyFlags['done:story_first_decor']).toBe(true);
    expect(save.progress.milestones).toContain('homeowner');
    expect(save.quests.map((q) => q.templateId)).toContain('story_bunny_birthday');
    save = reload(save, content);

    // ④ 兔兔的生日派对
    apply(save, { type: 'event', event: { type: 'talk', npc: 'claire' } }, content);
    apply(save, { type: 'visit', scene: 'bakery' }, content);
    apply(save, { type: 'orderServed', orderId: 'bday', source: 'quest', recipe: 'cake', toppings: ['strawberry', 'candle'] }, content);
    apply(save, { type: 'visit', scene: 'home' }, content);
    apply(save, { type: 'place', room: 'home', instanceId: 'f_lamp', x: 12, y: 4, rotation: 0, z: 0 }, content);
    apply(save, { type: 'savePhoto', photo: photoFixture(save, 'castle') }, content);
    expect(save.progress.storyFlags['done:story_bunny_birthday']).toBe(true);
    expect(save.progress.milestones).toContain('planner');
    save = reload(save, content);

    // ⑤ 星光派对
    apply(save, { type: 'event', event: { type: 'talk', npc: 'princess' } }, content);
    apply(save, { type: 'event', event: { type: 'catwalk', theme: 'starry' } }, content);
    apply(save, { type: 'visit', scene: 'bakery' }, content);
    for (const [i, recipe] of ['cake', 'juice', 'cookie'].entries()) {
      apply(save, { type: 'orderServed', orderId: `party-${i}`, source: 'walkin', recipe, toppings: [] }, content);
    }
    apply(save, { type: 'savePhoto', photo: photoFixture(save, 'starry') }, content);
    apply(save, { type: 'event', event: { type: 'talk', npc: 'claire' } }, content);
    expect(save.progress.storyFlags['done:story_starlight_party']).toBe(true);
    expect(save.progress.milestones).toContain('dreamer');
    expect(save.progress.stickers).toEqual(expect.arrayContaining(['st_party', 'st_dreamer']));
    expect(save.inventory.recipes.sort()).toEqual(['cake', 'cookie', 'cupcake', 'juice', 'macaron', 'milktea']); // 做过就学会
    expect(save.quests).toEqual([]);
    expect(save.inventory.coins).toBeGreaterThan(0);
    // 全部故事结束后，心愿板仍然有得玩
    expect(offerWishes(save, content).length).toBeGreaterThan(0);
  });

  it('只愿意装扮也能走完新手故事（换装分支 + 跳过可选步骤）', () => {
    const save = freshSave(content);
    const story = save.quests[0].questId;
    apply(save, { type: 'skipQuestStep', questId: story }, content);
    apply(save, { type: 'skipQuestStep', questId: story }, content);
    const j = apply(save, { type: 'skipQuestStep', questId: story }, content);
    expect(j.some((x) => x.kind === 'questDone' && x.templateId === 'story_new_home')).toBe(true);
    expect(save.inventory.coins).toBe(60 + 5); // 跳过的步骤没有宠物互动奖励
    apply(save, { type: 'startQuest', templateId: 'story_new_home_dress', seed: 'dress-branch', doneSteps: 3 }, content);
    apply(save, { type: 'visit', scene: 'boutique' }, content);
    apply(save, { type: 'event', event: { type: 'serve', scene: 'boutique' } }, content);
    expect(save.progress.unlocks).toContain('shop');
    expect(save.quests.map((q) => q.templateId)).toContain('story_first_decor');
  });

  it('所有时装秀挑战都能完成，且只能完成一次', () => {
    for (const t of content.raw.quests.templates.filter((x) => x.kind === 'challenge' && x.steps.some((step) => step.type === 'catwalk'))) {
      const save = freshSave(content);
      apply(save, { type: 'startQuest', templateId: t.id, seed: t.id }, content);
      const step = content.templates.get(t.id)!.steps[0];
      const before = save.inventory.coins;
      apply(save, { type: 'event', event: { type: 'catwalk', theme: step.type === 'catwalk' ? step.theme : '' } }, content);
      expect(save.progress.storyFlags[`done:${t.id}`], t.id).toBe(true);
      expect(save.inventory.coins, t.id).toBeGreaterThan(before);
      expect(() => apply(save, { type: 'startQuest', templateId: t.id, seed: 'again' }, content)).toThrowError(/已经完成/);
    }
  });
});
