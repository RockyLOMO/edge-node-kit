/**
 * P1 玩法扩容（docs/old-game/03）：难度星级与奖励、星光英语屋的奖励、魔法花园、
 * 两个新的数学模板、花园记录的存储 / 导入导出，以及新增素材和界面美化用到的渲染结果。
 */
import { describe, expect, it } from 'vitest';
import type { Action, RuleContext, SaveData, Tier } from '../../../src/core/types';
import { FLOWER_IDS, RuleError } from '../../../src/core/types';
import { applyAction } from '../../../src/core/rules';
import { DEFAULT_APPEARANCE, DEFAULT_OUTFIT } from '../../../src/core/save/default';
import { bouquetSentence, bouquetSkillIds, bouquetZh, defaultGarden, FLOWERS, makeBouquetOrder, normalizeGarden, type FlowerSpec } from '../../../src/core/home/garden';
import { ENGLISH_TOPICS, cardsOfTopic } from '../../../src/core/education/englishTopics';
import { makeEnglishWish } from '../../../src/core/education/english';
import { offeredStories, questStepScene } from '../../../src/core/education/quests';
import { gardenReady } from '../../../src/core/education/progress';
import { generateMathTask, validateMathTask, SHAPE_ZH } from '../../../src/core/education/mathgen';
import { rewardText, tierLabel, tierLevel, tierOf, tierPool, tierReward } from '../../../src/core/education/tiers';
import { Rng } from '../../../src/core/rng';
import { isSafeSvg } from '../../../src/core/save/sanitize';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { dessertBodySVG, renderFoodSVG, renderIngredientSVG } from '../../../src/renderers/kitchen/food';
import { renderFurnitureSVG } from '../../../src/renderers/home/furniture';
import { renderItemIconSVG } from '../../../src/renderers/inventory/items';
import { renderRoomSVG } from '../../../src/renderers/home/roomScene';
import { renderBouquetSVG, renderFlowerSVG, renderPaintSVG, renderPlotSVG } from '../../../src/renderers/home/flowers';
import { fakePathBBox, parseFakeSvg } from '../../fakeSvg';
import { apply, freshSave, loadContent, NOW, photoFixture, reload, snapshot } from '../../helpers';

const content = loadContent();
const eco = content.raw.economy;

function tryApply(save: SaveData, action: Action): { ok: boolean; error: RuleError | null; journal: unknown[] } {
  const ctx: RuleContext = { now: NOW, journal: [] };
  try {
    applyAction(save, action, content, ctx);
    return { ok: true, error: null, journal: ctx.journal };
  } catch (e) {
    return { ok: false, error: e as RuleError, journal: ctx.journal };
  }
}

const gardenReadySave = (id = 'char_garden'): SaveData => {
  const save = freshSave(content, id);
  save.progress.unlocks.push('garden');
  return save;
};

/** 把一块空花圃从播种种到开花、再采下来（花进花篮，花圃回到空地） */
const grow = (save: SaveData, plot: number, flower: string): void => {
  apply(save, { type: 'gardenPlant', plot, flower: flower as never }, content);
  apply(save, { type: 'gardenCare', plot }, content);
  apply(save, { type: 'gardenCare', plot }, content);
  apply(save, { type: 'gardenHarvest', plot }, content);
};

describe('P1 内容', () => {
  it('新增的单词、衣物、家具、主题、食谱都在，引用一致', () => {
    for (const id of ['rose', 'tulip', 'sunflower', 'lily', 'seed', 'water', 'sun', 'basket', 'donut', 'honey', 'waffle', 'jelly', 'smoothie', 'star', 'circle', 'square', 'triangle', 'rectangle', 'tent', 'tub']) {
      expect(content.word(id), id).toBeTruthy();
    }
    expect(content.raw.items.items.length).toBeGreaterThanOrEqual(61);
    expect(content.raw.items.furniture.length).toBeGreaterThanOrEqual(32);
    expect(content.raw.items.roomThemes.length).toBeGreaterThanOrEqual(5);
    expect(content.raw.recipes.recipes.length).toBeGreaterThanOrEqual(12);
    expect(content.raw.recipes.toppings).toEqual(expect.arrayContaining(['rose_petal', 'honey']));
    expect(content.raw.skills.patterns.map((p) => p.id)).toEqual(expect.arrayContaining(['dress_party', 'garden_pick']));
    expect(content.raw.scenes.stickers.map((s) => s.id)).toContain('st_garden_tea');
    // 每件新家具都有互动，而且互动都在代码认识的范围内
    for (const id of ['flower_stand', 'star_tent', 'pet_tub', 'dessert_case']) {
      expect(content.furniture.get(id)?.interactive.length, id).toBeGreaterThan(0);
    }
  });

  it('魔法花园是正式场景：去过时尚馆和甜品魔法屋后开放，不再在「即将开放」里', () => {
    expect(content.scene('garden')?.name).toBe('魔法花园');
    expect(content.raw.scenes.comingSoon.some((c) => c.id === 'garden')).toBe(false);
    // 共享场景协议：salon 已退役，现行场景是 boutique（时尚馆）与 hair_salon（美容院）
    expect(content.scene('salon')).toBeUndefined();
    expect(content.scene('boutique')?.name).toBe('星光时尚馆');
    expect(content.scene('hair_salon')?.name).toBe('星光美容院');
    expect(content.sceneUnlocked('garden', [])).toEqual({ ok: false, hint: '去过时尚馆和甜品魔法屋后开放' });
    expect(content.sceneUnlocked('garden', ['garden']).ok).toBe(true);
    expect(gardenReady({})).toBe(false);
    expect(gardenReady({ salon: 1 })).toBe(false);
    expect(gardenReady({ salon: 1, bakery: 2 })).toBe(false);
    expect(gardenReady({ hair_salon: 1, bakery: 2 })).toBe(false);
    expect(gardenReady({ boutique: 1 })).toBe(false);
    expect(gardenReady({ boutique: 1, bakery: 2 })).toBe(true);
  });

  it('每个心愿都有难度星级，奖励和 economy.json 里那一档完全一致；三档一档比一档多', () => {
    const wishes = content.raw.quests.templates.filter((t) => t.kind === 'wish');
    expect(wishes.length).toBeGreaterThanOrEqual(21);
    for (const t of wishes) {
      expect([1, 2, 3], t.id).toContain(tierOf(content, t.id));
      expect(t.reward.coins, t.id).toEqual(tierReward(content, tierOf(content, t.id)).coins);
      expect(t.reward.stars, t.id).toBe(tierReward(content, tierOf(content, t.id)).stars);
    }
    expect([1, 2, 3].map((tier) => tierReward(content, tier as Tier).coins)).toEqual([[5, 8], [10, 14], [16, 22]]);
    expect([1, 2, 3].map((tier) => tierReward(content, tier as Tier).stars)).toEqual([1, 2, 3]);
    // 三星单：全套造型、派对大订单、礼物丝带、图形饼干
    expect(wishes.filter((t) => tierOf(content, t.id) === 3).map((t) => t.id)).toEqual(expect.arrayContaining(['wish_full_look', 'wish_bakery_party_big', 'wish_ribbon_measure', 'wish_shape_cookies']));
    expect(tierLabel(3)).toBe('★★★ 派对大单');
    expect(rewardText(eco.englishRound.word)).toBe('6 币');
    expect(rewardText(tierReward(content, 1))).toBe('5–8 币');
  });

  it('建号时只能免费选 starter 的三套主题，新主题要在精品店买', () => {
    expect(content.starterThemes().map((t) => t.id)).toEqual(['strawberry', 'starry', 'garden']);
    for (const id of ['ocean', 'patisserie']) expect(content.roomThemes.get(id)?.price, id).toBe(55);
  });

  it('英语屋有 14 个主题，每个 3–4 张卡片；单词都在词表里，用到的素材都在清单里', () => {
    expect(ENGLISH_TOPICS).toHaveLength(14);
    expect(new Set(ENGLISH_TOPICS.map((t) => t.id)).size).toBe(14);
    expect(ENGLISH_TOPICS.slice(0, 4).map((t) => t.title)).toEqual(['甜品点餐', '五官认读', '动物朋友', '五颜六色']);
    for (const topic of ENGLISH_TOPICS) {
      expect(topic.cards.length, topic.id).toBeGreaterThanOrEqual(3);
      expect(topic.cards.length, topic.id).toBeLessThanOrEqual(4);
      const pool = cardsOfTopic(topic);
      expect(new Set(pool.map((c) => c.word)).size, topic.id).toBe(pool.length);
      for (const card of pool) {
        expect(content.word(card.word), `${topic.id}/${card.word}`).toBeTruthy();
        expect(card.line, `${topic.id}/${card.word}`).toMatch(/[A-Za-z]/);
        if (card.asset) expect(content.assets.has(card.asset), card.asset).toBe(true);
        if (card.flower) expect(FLOWER_IDS, card.flower).toContain(card.flower);
        if (card.color) expect(card.color).toMatch(/^#[0-9A-F]{6}$/i);
        if (card.pattern) expect(content.pattern(card.pattern)?.kinds).toEqual(['english-room']);
      }
    }
    // 新增的四个主题
    expect(ENGLISH_TOPICS.slice(3, 7).map((t) => t.id)).toEqual(['colors', 'clothes', 'furniture', 'garden']);
  });
});

describe('三件东西的心愿：英文和中文都说全', () => {
  const target = (slot: string, itemId: string) => {
    const item = content.item(itemId)!;
    return { slot, itemId, en: item.en, zh: item.zh };
  };

  it('三件（★★★ 全套造型）：英文念全三样、顺序和中文提示一致，用的是三槽位的句型', () => {
    const targets = [target('hairStyle', 'hair_twin'), target('dress', 'dress_blue'), target('crown', 'crown_bow')];
    const rng = new Rng('three');
    const used = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const wish = makeEnglishWish(targets, rng, content);
      used.add(wish.patternId);
      const at = targets.map((t) => wish.sentence.indexOf(t.en));
      expect(at.every((pos) => pos >= 0), wish.sentence).toBe(true);
      expect(at[0], wish.sentence).toBeLessThan(at[1]);
      expect(at[1], wish.sentence).toBeLessThan(at[2]);
      expect(wish.sentence).not.toMatch(/[{}]|\s{2,}/);
      expect(wish.parts.filter((p) => p.key).map((p) => p.text)).toEqual(['twin tails', 'blue dress', 'pink bow']);
      // 中文提示和英文说的是同样的三样（以前第三样念不出来，中文提示还是错的）
      for (const t of targets) expect(wish.zh, wish.zh).toContain(t.zh);
      expect(wish.zh).not.toMatch(/[{}]/);
      expect(wish.zh.indexOf('双马尾')).toBeLessThan(wish.zh.indexOf('蓝色星河裙'));
      expect(wish.zh.indexOf('蓝色星河裙')).toBeLessThan(wish.zh.indexOf('粉色蝴蝶结'));
      expect(wish.skillIds).toEqual(expect.arrayContaining(['en.word.blue', 'en.word.dress', 'en.word.pink', 'en.word.bow']));
    }
    expect([...used].sort()).toEqual(['party3', 'want3']);
  });

  it('四件（没有现成句型）：并成一句，四样都在；两件的心愿照旧', () => {
    const four = [target('hairStyle', 'hair_twin'), target('dress', 'dress_blue'), target('shoes', 'shoes_white'), target('crown', 'crown_bow')];
    const wish = makeEnglishWish(four, new Rng('four'), content);
    expect(wish.patternId).toBe('wantall');
    // 冠词：twin tails、white shoes 是复数，前面不加 a
    expect(wish.sentence).toBe('I want twin tails, a blue dress, white shoes and a pink bow!');
    expect(wish.zh).toBe('我想要双马尾、蓝色星河裙、白色小皮鞋、粉色蝴蝶结！');
    expect(wish.parts.filter((p) => p.key).map((p) => p.text)).toEqual(['twin tails', 'blue dress', 'white shoes', 'pink bow']);
    const two = makeEnglishWish([target('dress', 'dress_red'), target('wings', 'wings_pink')], new Rng('two'), content);
    expect(two.sentence).toContain('red dress');
    expect(two.sentence).toContain('pink wings');
    expect(two.zh).toContain('红莓舞会裙');
    expect(two.zh).toContain('粉色精灵翅');
  });
});

describe('难度星级：魔法屋和美妆间的订单', () => {
  it('散客订单按星级发奖：一星 5–8 币 1 星、二星 10–14 币 2 星、三星 16–22 币 3 星；不写星级按一星', () => {
    const table: Array<[Tier | undefined, [number, number], number]> = [[1, [5, 8], 1], [2, [10, 14], 2], [3, [16, 22], 3], [undefined, [5, 8], 1]];
    for (const [tier, range, stars] of table) {
      const seen = new Set<number>();
      for (let seed = 1; seed <= 120; seed++) {
        const save = freshSave(content, `t${tier ?? 'x'}-${seed}`);
        save.inventory.coins = 100;
        const before = save.inventory.stars;
        apply(save, { type: 'orderServed', orderId: `o${seed}`, source: 'walkin', recipe: 'cake', toppings: [], tier }, content);
        const gained = save.inventory.coins - 100;
        expect(gained, `tier ${tier} seed ${seed}`).toBeGreaterThanOrEqual(range[0]);
        expect(gained, `tier ${tier} seed ${seed}`).toBeLessThanOrEqual(range[1]);
        // Doc 37 §12.2：停止新增独立星星奖励，保留历史值不递增
        expect(save.inventory.stars, `tier ${tier} seed ${seed}`).toBe(before);
        seen.add(gained);
      }
      void stars;
      expect(seen.size, `tier ${tier} 的金额有变化`).toBeGreaterThan(2);
    }
  });

  it('同一张订单重复提交只发一次；星级写错了整单不算，存档一个字节都不变', () => {
    const save = freshSave(content);
    apply(save, { type: 'orderServed', orderId: 'big-1', source: 'walkin', recipe: 'cake', toppings: [], tier: 3 }, content);
    const coins = save.inventory.coins;
    const stars = save.inventory.stars;
    apply(save, { type: 'orderServed', orderId: 'big-1', source: 'walkin', recipe: 'cake', toppings: [], tier: 1 }, content);
    expect(save.inventory.coins).toBe(coins);
    expect(save.inventory.stars).toBe(stars);
    const before = snapshot(save);
    expect(tryApply(save, { type: 'orderServed', orderId: 'bad', source: 'walkin', recipe: 'cake', toppings: [], tier: 4 as never }).error!.code).toBe('INVALID_TIER');
    expect(snapshot(save)).toBe(before);
    // 心愿 / 故事的订单不发散客奖励
    const quest = freshSave(content, 'quest');
    apply(quest, { type: 'orderServed', orderId: 'q-1', source: 'quest', recipe: 'cake', toppings: [], tier: 3 }, content);
    expect(quest.inventory.coins).toBe(60);
  });

  it('美妆间的临时客人按星级发一次奖励；三星单一次听对另有听音辨词的额外奖励，用了提示就没有', () => {
    for (const [tier, range] of [[1, [5, 8]], [2, [10, 14]], [3, [16, 22]]] as Array<[Tier, [number, number]]>) {
      const save = freshSave(content, `lo-${tier}`);
      const { journal } = tryApply(save, { type: 'localOrder', orderId: `lo-${tier}`, tier, outcome: 'hinted', skillIds: ['en.word.pink', 'en.word.dress', 'not-a-word', 'math.add20'] });
      expect(journal.some((j) => (j as { kind: string }).kind === 'reward'), `tier ${tier}`).toBe(true);
      const gained = save.inventory.coins - 60;
      expect(gained).toBeGreaterThanOrEqual(range[0]);
      expect(gained).toBeLessThanOrEqual(range[1]);
      // 只记真实存在的英语单词
      expect(Object.keys(save.learning.skills).sort()).toEqual(['en.word.dress', 'en.word.pink']);
      expect(save.learning.skills['en.word.pink']).toEqual({ independent: 0, hinted: 1, skipped: 0 });
      expect(save.progress.metrics.customersServed).toBe(1);
      // 同一位客人重复提交：拒绝，什么都不变
      const again = tryApply(save, { type: 'localOrder', orderId: `lo-${tier}`, tier, outcome: 'hinted', skillIds: [] });
      expect(again.ok).toBe(false);
      expect((again.error as RuleError).code).toBe('ORDER_DONE');
      expect(save.inventory.coins - 60).toBe(gained);
      expect(save.progress.metrics.customersServed).toBe(1);
    }
    const bonus = eco.listenBonus.coins;
    // 三星、独立完成：基础奖励 + 额外奖励
    const star3 = freshSave(content, 'lo-3-independent');
    apply(star3, { type: 'localOrder', orderId: 'solo', tier: 3, outcome: 'independent', skillIds: [] }, content);
    const total3 = star3.inventory.coins - 60;
    expect(total3).toBeGreaterThanOrEqual(16 + bonus[0]);
    expect(total3).toBeLessThanOrEqual(22 + bonus[1]);
    // Doc 37 §12.2：星光币为唯一货币奖励，不再递增独立 stars
    expect(star3.inventory.stars).toBe(0);
    // 一星、二星即使独立完成也没有额外奖励
    for (const tier of [1, 2] as Tier[]) {
      const save = freshSave(content, `lo-${tier}-independent`);
      apply(save, { type: 'localOrder', orderId: `i${tier}`, tier, outcome: 'independent', skillIds: [] }, content);
      const range = eco.tierRewards[tier].coins;
      expect(save.inventory.coins - 60).toBeGreaterThanOrEqual(range[0]);
      expect(save.inventory.coins - 60).toBeLessThanOrEqual(range[1]);
    }
    // 写错结果或星级：不算
    const bad = freshSave(content, 'lo-bad');
    const before = snapshot(bad);
    expect(tryApply(bad, { type: 'localOrder', orderId: 'b', tier: 1, outcome: 'perfect' as never, skillIds: [] }).error!.code).toBe('INVALID_OUTCOME');
    expect(tryApply(bad, { type: 'localOrder', orderId: '', tier: 1, outcome: 'independent', skillIds: [] }).error!.code).toBe('INVALID_ORDER');
    expect(snapshot(bad)).toBe(before);
  });

  it('心愿里的三星单：独立完成才有听音辨词奖励，同一单只发一次；用了提示时什么都不发也不报错', () => {
    const save = gardenReadySave('bonus');
    apply(save, { type: 'startQuest', templateId: 'wish_full_look', seed: 'bonus' }, content);
    const q = save.quests.find((x) => x.templateId === 'wish_full_look')!;
    expect(tierOf(content, q.templateId)).toBe(3);
    // 用了提示：不发
    const coins = save.inventory.coins;
    apply(save, { type: 'orderBonus', key: q.questId, outcome: 'hinted' }, content);
    expect(save.inventory.coins).toBe(coins);
    // 独立完成：发一次
    const { journal } = tryApply(save, { type: 'orderBonus', key: q.questId, outcome: 'independent' });
    const gained = save.inventory.coins - coins;
    expect(gained).toBeGreaterThanOrEqual(eco.listenBonus.coins[0]);
    expect(gained).toBeLessThanOrEqual(eco.listenBonus.coins[1]);
    expect(journal.some((j) => (j as { label?: string }).label === '听音辨词奖励')).toBe(true);
    apply(save, { type: 'orderBonus', key: q.questId, outcome: 'independent' }, content);
    expect(save.inventory.coins - coins).toBe(gained);
  });

  it('每一档出的数学题都在这一档的范围里（三种课程范围 × 300 个种子）', () => {
    for (const curriculum of ['g1', 'g2', 'both'] as const) {
      for (const tier of [1, 2, 3] as Tier[]) {
        const pool = tierPool(tier, curriculum);
        expect(pool.length, `${curriculum}/${tier}`).toBeGreaterThan(0);
        const total = pool.reduce((n, [, w]) => n + w, 0);
        for (let seed = 1; seed <= 300; seed++) {
          const rng = new Rng(`${curriculum}:${tier}:${seed}`);
          let roll = rng.next() * total;
          let id = pool[0][0];
          for (const [candidate, weight] of pool) {
            roll -= weight;
            if (roll <= 0) {
              id = candidate;
              break;
            }
          }
          const task = generateMathTask(id, rng, tierLevel(tier, id, rng.int(0, 2)));
          expect(validateMathTask(task), `${curriculum}/${tier}/${id}/${seed}`).toEqual([]);
          const hint = task.hint as { paid?: number; unit?: number; a?: number; b?: number; need?: number };
          if (tier === 1) {
            if (id === 'add20') expect(task.answer, '一星：简单凑十加').toBeLessThanOrEqual(15);
            if (id === 'change') expect(hint.paid, '一星：10 元内找零').toBe(10);
            if (id === 'count') expect(hint.need, '一星：20 以内数一数').toBeLessThanOrEqual(12);
          }
          if (tier === 2) {
            if (id === 'change') expect([20, 50], '二星：20 / 50 元找零').toContain(hint.paid);
            if (id === 'mul') expect(hint.unit, '二星：表内乘法 2–6').toBeLessThanOrEqual(6);
          }
          if (tier === 3 && id === 'mul') expect(hint.unit, '三星：乘法大单').toBeLessThanOrEqual(9);
        }
      }
    }
    // 家长的课程范围和这一档没有交集时，也不至于出不了题
    expect(tierPool(1, 'g2').map(([id]) => id)).toEqual(['change']);
    expect(tierPool(3, 'g1').map(([id]) => id)).toEqual(['shape']);
    expect(tierLevel(1, 'add20', 2)).toBe(0);
    expect(tierLevel(3, 'mul', 0)).toBe(2);
    expect(tierLevel(2, 'mul', 2)).toBe(1);
    expect(tierLevel(2, 'change', 0)).toBe(1);
  });
});

describe('两个新的数学模板', () => {
  it('图形分类：题目问到哪种图形、答案就是那种图形的数量；难度 2 问两种的和', () => {
    for (let level = 0; level <= 2; level++) {
      for (let seed = 1; seed <= 300; seed++) {
        const task = generateMathTask('shape', new Rng(`s${level}:${seed}`), level);
        const hint = task.hint as Extract<typeof task.hint, { kind: 'shape' }>;
        expect(hint.ask.length).toBe(level === 2 ? 2 : 1);
        for (const kind of hint.ask) expect(task.question, `${kind}`).toContain(SHAPE_ZH[kind]);
        expect(task.question).toContain('图形小饼干');
        expect(task.answer).toBe(hint.ask.reduce((n, kind) => n + hint.counts[kind], 0));
        expect(hint.shapes.filter((kind) => hint.ask.includes(kind)).length, '排列里要数的图形和数量一致').toBe(task.answer);
        expect(task.input).toEqual(['shapes', 'keypad']);
        expect(task.unit).toBe('块');
        // 只数一种时要数的那一种至少有 2 块；数两种时每一种都至少有 2 块
        if (level < 2) expect(task.answer, '要数的图形至少 2 块').toBeGreaterThanOrEqual(2);
        else expect(hint.ask.every((kind) => hint.counts[kind] >= 2), '难度 2 的两种图形都至少有 2 块').toBe(true);
      }
    }
  });

  it('厘米测量：6–18 厘米；难度 0、1 从 0 刻度量，难度 2 从别的刻度量', () => {
    for (let level = 0; level <= 2; level++) {
      const starts = new Set<number>();
      for (let seed = 1; seed <= 300; seed++) {
        const task = generateMathTask('measure', new Rng(`m${level}:${seed}`), level);
        const hint = task.hint as Extract<typeof task.hint, { kind: 'measure' }>;
        expect(hint.end - hint.start).toBe(task.answer);
        expect(task.answer).toBeGreaterThanOrEqual(6);
        expect(task.answer).toBeLessThanOrEqual(18);
        if (level < 2) expect(hint.start).toBe(0);
        else expect(hint.start).toBeGreaterThan(0);
        starts.add(hint.start);
        expect(task.input).toEqual(['ruler', 'keypad']);
        expect(task.unit).toBe('厘米');
      }
      if (level === 2) expect(starts.size).toBeGreaterThan(1);
    }
  });
});

describe('星光英语屋的奖励', () => {
  it('一组题全部独立完成才有奖励：单词 6 币 1 星、短句 10 币 2 星；用过提示的这一组没有', () => {
    const save = freshSave(content);
    apply(save, { type: 'englishSet', topic: 'food', mode: 'word', independent: false }, content);
    expect(save.inventory.coins).toBe(60);
    const { journal } = tryApply(save, { type: 'englishSet', topic: 'food', mode: 'word', independent: true });
    expect(save.inventory.coins).toBe(66);
    expect(save.inventory.stars).toBe(0);
    expect(save.progress.metrics['en:food']).toBe(1);
    expect(save.progress.metrics.englishSets).toBe(1);
    expect(journal.some((j) => (j as { label?: string }).label === '英语屋 · 甜品点餐')).toBe(true);
    // 下一组是另一组，照常有奖励
    apply(save, { type: 'englishSet', topic: 'food', mode: 'word', independent: true }, content);
    expect(save.inventory.coins).toBe(72);
    expect(save.progress.metrics['en:food']).toBe(2);
    // 礼貌对话按短句算
    apply(save, { type: 'englishSet', topic: 'manners', mode: 'sentence', independent: true }, content);
    expect(save.inventory.coins).toBe(82);
    expect(save.inventory.stars).toBe(0);
    // 不认识的主题：不算
    const before = snapshot(save);
    expect(tryApply(save, { type: 'englishSet', topic: 'no-such-topic', mode: 'word', independent: true }).error!.code).toBe('UNKNOWN_TOPIC');
    expect(snapshot(save)).toBe(before);
  });

  it('同一组不会发两次（异常存档里已经领过这一组，但组数没记上）', () => {
    const save = freshSave(content);
    save.progress.claimedEventIds.push('en-set:colors:1');
    apply(save, { type: 'englishSet', topic: 'colors', mode: 'word', independent: true }, content);
    expect(save.inventory.coins).toBe(60);
    expect(save.progress.metrics['en:colors'] ?? 0).toBe(0);
    // 重新读取后奖励记录还在
    expect(reload(save, content).progress.claimedEventIds).toContain('en-set:colors:1');
  });
});

describe('魔法花园', () => {
  it('新角色有 4 块空花圃，异常花园数据按当前字段校正', () => {
    const save = freshSave(content);
    expect(save.garden).toEqual(defaultGarden('char_test'));
    // 花园记录里的脏数据被整理干净
    const dirty = JSON.parse(
      '{"characterId":"x","plots":[{"id":0,"flower":"rose","stage":3},{"id":1,"flower":"cactus","stage":2},{"id":2,"flower":"lily","stage":9},7],"flowers":{"rose":-3,"tulip":2.7,"sunflower":1e9},"bouquets":-1}',
    );
    expect(normalizeGarden(dirty, 'x')).toEqual({
      characterId: 'x',
      plots: [
        { id: 0, flower: 'rose', stage: 3 },
        { id: 1, flower: null, stage: 0 },
        { id: 2, flower: null, stage: 0 },
        { id: 3, flower: null, stage: 0 },
      ],
      flowers: { rose: 0, tulip: 2, sunflower: 999, lily: 0, daisy: 0, lavender: 0, carnation: 0, bluebell: 0 },
      bouquets: 0,
    });
  });

  it('播种 → 浇水 → 晒太阳 → 采摘，每一步都存下来；顺序不对的操作不算', () => {
    const save = gardenReadySave();
    const g = () => save.garden!;
    expect(tryApply(save, { type: 'gardenCare', plot: 0 }).error!.code).toBe('PLOT_NOT_READY');
    expect(tryApply(save, { type: 'gardenHarvest', plot: 0 }).error!.code).toBe('PLOT_NOT_READY');
    apply(save, { type: 'gardenPlant', plot: 0, flower: 'rose' }, content);
    expect(g().plots[0]).toEqual({ id: 0, flower: 'rose', stage: 1 });
    expect(tryApply(save, { type: 'gardenPlant', plot: 0, flower: 'tulip' }).error!.code).toBe('PLOT_BUSY');
    apply(save, { type: 'gardenCare', plot: 0 }, content);
    expect(g().plots[0].stage).toBe(2);
    expect(tryApply(save, { type: 'gardenHarvest', plot: 0 }).error!.code).toBe('PLOT_NOT_READY');
    apply(save, { type: 'gardenCare', plot: 0 }, content);
    expect(g().plots[0].stage).toBe(3);
    expect(tryApply(save, { type: 'gardenCare', plot: 0 }).error!.code).toBe('PLOT_NOT_READY');
    const { journal } = tryApply(save, { type: 'gardenHarvest', plot: 0 });
    expect(g().plots[0]).toEqual({ id: 0, flower: null, stage: 0 });
    expect(g().flowers.rose).toBe(2);
    expect(save.progress.metrics.harvests).toBe(1);
    expect(journal).toEqual([]);
    // 写错的花、不存在的花圃：不算
    const before = snapshot(save);
    expect(tryApply(save, { type: 'gardenPlant', plot: 0, flower: 'cactus' as never }).error!.code).toBe('UNKNOWN_FLOWER');
    expect(tryApply(save, { type: 'gardenPlant', plot: 4, flower: 'rose' }).error!.code).toBe('NO_SUCH_PLOT');
    expect(tryApply(save, { type: 'gardenPlant', plot: 1.5, flower: 'rose' }).error!.code).toBe('NO_SUCH_PLOT');
    expect(JSON.stringify(save.garden)).toBe(JSON.stringify(g()));
    expect(snapshot(save)).toBe(before);
    // 刷新后都在
    const again = reload(save, content);
    expect(again.garden?.flowers.rose).toBe(2);
    expect(again.progress.metrics.harvests).toBe(1);
  });

  it('花束订单：花篮里的花才拿得出来，包一次扣一次花、发一次奖；数量不对或花不够都不算', () => {
    const save = gardenReadySave();
    for (const plot of [0, 1, 2]) grow(save, plot, 'rose');
    expect(save.garden!.flowers.rose).toBe(6);
    const before = snapshot(save);
    // 花不够
    expect(tryApply(save, { type: 'gardenBouquet', orderId: 'b1', tier: 1, used: { rose: 7 }, outcome: 'independent' }).error!.code).toBe('NOT_ENOUGH_FLOWERS');
    // 空花束
    expect(tryApply(save, { type: 'gardenBouquet', orderId: 'b1', tier: 1, used: {}, outcome: 'independent' }).error!.code).toBe('EMPTY_BOUQUET');
    // 数量不是整数
    expect(tryApply(save, { type: 'gardenBouquet', orderId: 'b1', tier: 1, used: { rose: 1.5 }, outcome: 'independent' }).error!.code).toBe('INVALID_BOUQUET');
    expect(tryApply(save, { type: 'gardenBouquet', orderId: 'b1', tier: 3 as never, used: { rose: 1 }, outcome: 'independent' }).error!.code).toBe('INVALID_TIER');
    expect(snapshot(save)).toBe(before);

    const coins = save.inventory.coins;
    const { journal } = tryApply(save, { type: 'gardenBouquet', orderId: 'b1', tier: 1, used: { rose: 3, tulip: 0 }, outcome: 'independent', skillIds: ['en.word.rose', 'en.word.red', 'math.count', 'en.word.nope'] });
    expect(save.garden!.flowers.rose).toBe(3);
    expect(save.garden!.bouquets).toBe(1);
    expect(save.progress.metrics.bouquets).toBe(1);
    expect(save.inventory.coins - coins).toBeGreaterThanOrEqual(6);
    expect(save.inventory.coins - coins).toBeLessThanOrEqual(9);
    expect(save.inventory.stars).toBe(0);
    expect(save.learning.skills['en.word.rose']).toEqual({ independent: 1, hinted: 0, skipped: 0 });
    expect(save.learning.skills['math.count']).toEqual({ independent: 1, hinted: 0, skipped: 0 });
    expect(save.learning.skills['en.word.nope']).toBeUndefined();
    expect(journal.some((j) => (j as { label?: string }).label === '花束订单')).toBe(true);
    // 同一单再交一次：拒绝，花不再扣
    const after = snapshot(save);
    expect(tryApply(save, { type: 'gardenBouquet', orderId: 'b1', tier: 1, used: { rose: 3 }, outcome: 'independent' }).error!.code).toBe('ORDER_DONE');
    expect(snapshot(save)).toBe(after);
    // 二色大花束给得多
    grow(save, 0, 'tulip');
    const coins2 = save.inventory.coins;
    const stars2 = save.inventory.stars;
    apply(save, { type: 'gardenBouquet', orderId: 'b2', tier: 2, used: { rose: 2, tulip: 2 }, outcome: 'hinted', skillIds: ['math.count'] }, content);
    expect(save.inventory.coins - coins2).toBeGreaterThanOrEqual(12);
    expect(save.inventory.coins - coins2).toBeLessThanOrEqual(16);
    expect(save.inventory.stars).toBe(stars2);
    expect(save.learning.skills['math.count']).toEqual({ independent: 1, hinted: 1, skipped: 0 });
    expect(save.garden!.flowers).toEqual({ rose: 1, tulip: 0, sunflower: 0, lily: 0, daisy: 0, lavender: 0, carnation: 0, bluebell: 0 });
    expect(reload(save, content).garden?.bouquets).toBe(2);
  });

  it('去过时尚馆和甜品魔法屋后花园自动开放，只开放一次', () => {
    const save = freshSave(content);
    expect(save.progress.unlocks).not.toContain('garden');
    // 旧 salon 入口已退役：visit 明确拒绝且不记访问、不发解锁
    expect(tryApply(save, { type: 'visit', scene: 'salon' }).error!.code).toBe('UNKNOWN_SCENE');
    expect(save.progress.visited.salon).toBeUndefined();
    expect(save.progress.unlocks).not.toContain('garden');
    // hair_salon（美容院）与 boutique（时尚馆）不混用：只去美容院、或只去时尚馆都不够
    apply(save, { type: 'visit', scene: 'hair_salon' }, content);
    expect(save.progress.unlocks).not.toContain('garden');
    apply(save, { type: 'visit', scene: 'boutique' }, content);
    expect(save.progress.unlocks).not.toContain('garden');
    const { journal } = tryApply(save, { type: 'visit', scene: 'bakery' });
    expect(save.progress.unlocks).toContain('garden');
    expect(journal).toContainEqual({ kind: 'unlock', id: 'garden' });
    // 再去多少次也不会重复提示
    const again = tryApply(save, { type: 'visit', scene: 'bakery' });
    expect(again.journal.some((j) => (j as { kind: string; id?: string }).kind === 'unlock')).toBe(false);
  });

  it('花束订单的生成：一星 1 种花 2–4 朵，二星 2 种不同的花；花篮里已有的花会被优先点到', () => {
    for (let seed = 1; seed <= 500; seed++) {
      const one = makeBouquetOrder(new Rng(`a${seed}`), 1, {});
      expect(one.lines).toHaveLength(1);
      expect(one.total).toBeGreaterThanOrEqual(2);
      expect(one.total).toBeLessThanOrEqual(4);
      const two = makeBouquetOrder(new Rng(`b${seed}`), 2, {});
      expect(two.lines).toHaveLength(2);
      expect(two.lines[0].flower.id).not.toBe(two.lines[1].flower.id);
      expect(two.lines[0].count).toBeGreaterThanOrEqual(2);
      expect(two.lines[0].count).toBeLessThanOrEqual(6);
      expect(two.lines[1].count).toBeGreaterThanOrEqual(2);
      expect(two.lines[1].count).toBeLessThanOrEqual(5);
      expect(two.total).toBe(two.lines[0].count + two.lines[1].count);
      // Doc 37 §12.1：花束订单顾客迁移为真实人类居民
      expect(['lily', 'anna', 'princess', 'claire']).toContain(two.npc);
      expect(bouquetSentence(two, content)).toMatch(/^Pick \d+ (red|pink|yellow|white|purple|blue) (roses|tulips|sunflowers|lilies|daisies|lavender sprigs|carnations|bluebells) and \d+ /);
      expect(bouquetSentence(one, content)).toMatch(/^I want \d+ /);
      expect(bouquetZh(two)).toContain(`（共 ${two.total} 朵）`);
      expect(bouquetSkillIds(two)).toContain('math.count');
    }
    // 花篮里只有 3 朵玫瑰：一星订单一定是玫瑰、而且不超过 3 朵
    for (let seed = 1; seed <= 200; seed++) {
      const order = makeBouquetOrder(new Rng(`s${seed}`), 1, { rose: 3 });
      expect(order.lines[0].flower.id).toBe('rose');
      expect(order.lines[0].count).toBeLessThanOrEqual(3);
    }
  });

  it('「魔法花园下午茶」：打招呼 → 采玫瑰 → 玫瑰果冻 → 森林时装秀 → 花园照片，全程可完成并发奖', () => {
    const save = freshSave(content);
    // 前置故事没完成、花园没开放时不能开始，心愿板也不会列出它
    expect(offeredStories(content, save).map((t) => t.id)).not.toContain('story_garden_tea');
    expect(tryApply(save, { type: 'startQuest', templateId: 'story_garden_tea' }).ok).toBe(false);
    save.progress.storyFlags['done:story_first_decor'] = true;
    save.progress.unlocks.push('garden');
    // 新手故事的两个分支不是「等着接的故事」
    expect(offeredStories(content, save).map((t) => t.id)).toContain('story_garden_tea');
    apply(save, { type: 'startQuest', templateId: 'story_garden_tea', seed: 'tea' }, content);
    expect(offeredStories(content, save).map((t) => t.id)).not.toContain('story_garden_tea');
    const q = save.quests.find((x) => x.templateId === 'story_garden_tea')!;
    expect(questStepScene(q, save, content)).toBe('garden');
    const coins = save.inventory.coins;
    const stars = save.inventory.stars;
    // 还在「打招呼」这一步时采花不算；采的是别的花也不算
    grow(save, 0, 'tulip');
    expect(save.garden!.flowers.tulip).toBe(2);
    expect(q.stepIndex).toBe(0);
    apply(save, { type: 'event', event: { type: 'talk', npc: 'fox' } }, content);
    expect(q.stepIndex).toBe(1);
    expect(save.npcs.friendship.fox).toBe(1);
    expect(questStepScene(q, save, content)).toBe('garden');
    // 采下一朵玫瑰，这一步才完成；花留在花篮里，接下来带去魔法屋
    grow(save, 1, 'rose');
    expect(q.stepIndex).toBe(2);
    expect(save.garden!.flowers.rose).toBe(2);
    expect(questStepScene(q, save, content)).toBe('bakery');
    // 果冻没加玫瑰花瓣不算
    apply(save, { type: 'orderServed', orderId: 'tea-1', source: 'quest', recipe: 'jelly', toppings: [] }, content);
    expect(q.stepIndex).toBe(2);
    apply(save, { type: 'orderServed', orderId: 'tea-2', source: 'quest', recipe: 'jelly', toppings: ['rose_petal', 'mint'] }, content);
    expect(q.stepIndex).toBe(3);
    expect(save.inventory.recipes).toContain('jelly');
    // 初始衣柜就凑得出森林主题（棕色头发 + 橘色口红）
    apply(save, { type: 'event', event: { type: 'catwalk', theme: 'forest' } }, content);
    expect(q.stepIndex).toBe(4);
    // 换了背景不算
    apply(save, { type: 'savePhoto', photo: photoFixture(save, 'castle') }, content);
    expect(q.stepIndex).toBe(4);
    apply(save, { type: 'savePhoto', photo: photoFixture(save, 'garden') }, content);
    expect(save.progress.storyFlags['done:story_garden_tea']).toBe(true);
    expect(save.progress.stickers).toContain('st_garden_tea');
    expect(save.inventory.coins).toBe(coins + 35);
    expect(save.inventory.stars).toBe(stars);
    expect(save.quests.some((x) => x.templateId === 'story_garden_tea')).toBe(false);
    // 只能完成一次
    expect(tryApply(save, { type: 'startQuest', templateId: 'story_garden_tea' }).error!.code).toBe('QUEST_BLOCKED');
  });
});

describe('P1 的画面', () => {
  const look = { appearance: DEFAULT_APPEARANCE, outfit: DEFAULT_OUTFIT };

  it('星星魔法棒是金黄色的，只有彩虹魔法棒用极光渐变', () => {
    const wandPart = (wand: string): string => {
      const svg = renderCharacterSVG({ ...look, outfit: { ...DEFAULT_OUTFIT, wand } }, content, { still: true, shadow: false });
      const start = svg.indexOf('class="layer-wand"');
      return svg.slice(start, svg.indexOf('</g>', start));
    };
    expect(wandPart('wand_star')).toContain('fill="#FDE047"');
    expect(wandPart('wand_star')).not.toContain('auroraDress');
    expect(wandPart('wand_rainbow')).toContain('fill="url(#auroraDress_');
    expect(wandPart('wand_heart')).not.toContain('auroraDress');
    // 物品图标也是同样的规则
    expect(renderItemIconSVG(content.item('wand_star')!)).not.toContain('url(#miniRainbow');
    expect(renderItemIconSVG(content.item('wand_rainbow')!)).toContain('fill="url(#miniRainbowwand_rainbow_');
  });

  it('角色默认会眨眼（照片和缩略图不眨）；腮红是晕开的渐变，头发有一层柔光，眼睛里有下眼睑的反光', () => {
    expect(renderCharacterSVG(look, content)).toContain('class="blink"');
    expect(renderCharacterSVG(look, content, { still: false })).toContain('class="blink"');
    expect(renderCharacterSVG(look, content, { still: true })).toContain('class=""');
    const svg = renderCharacterSVG(look, content, { still: true, shadow: false });
    expect(svg).toContain('fill="url(#blushGrad_');
    expect(svg).toContain('id="hairSheen_');
    expect(svg).toContain('fill="url(#hairSheen_');
    // 每只眼睛都要在自己的眼眶裁片内绘制虹膜、下缘暖色反光和一大一小两点高光。
    const root = parseFakeSvg(svg);
    const irisId = root.querySelectorAll('linearGradient').map(g => g.getAttribute('id')).find(id => id?.startsWith('eyeIris_'));
    expect(irisId).toBeTruthy();
    const uid = irisId!.slice('eyeIris_'.length);
    for (const side of ['left', 'right']) {
      const clipId = `eyeClip_${uid}_${side}`;
      expect(root.querySelector(`clipPath#${clipId}`)?.querySelector('path')?.getAttribute('d')).toBeTruthy();
      const eyes = root.querySelectorAll(`g[clip-path="url(#${clipId})"]`);
      expect(eyes, side).toHaveLength(1);
      const eye = eyes[0];
      expect(eye.querySelectorAll(`ellipse[fill="url(#${irisId})"]`), side).toHaveLength(1);
      const arc = eye.querySelector('path[fill="#FFDFAC"]');
      const d = arc?.getAttribute('d');
      expect(d, side).toMatch(/Q.*C/);
      expect(fakePathBBox(d)?.[1], side).toBeGreaterThan(0);
      expect(Number(arc?.getAttribute('opacity')), side).toBeGreaterThan(0);
      expect(Number(arc?.getAttribute('opacity')), side).toBeLessThan(1);
      const glints = eye.querySelectorAll('circle[fill="#FFF"]').sort((a, b) => Number(a.getAttribute('cy')) - Number(b.getAttribute('cy')));
      expect(glints, side).toHaveLength(2);
      expect(Number(glints[0].getAttribute('cy')), side).toBeLessThan(0);
      expect(Number(glints[1].getAttribute('cy')), side).toBeGreaterThan(0);
      expect(Number(glints[0].getAttribute('r')), side).toBeGreaterThan(Number(glints[1].getAttribute('r')));
      expect(Number(glints[1].getAttribute('r')), side).toBeGreaterThan(0);
    }
    // 卸了腮红就没有腮红渐变，别的高光还在
    const noBlush = renderCharacterSVG({ ...look, outfit: { ...DEFAULT_OUTFIT, blush: 'blush_none' } }, content, { still: true });
    expect(noBlush).not.toContain('fill="url(#blushGrad_');
    expect(noBlush).toContain('fill="url(#hairSheen_');
  });

  it('新家具、新甜品、新食材、新衣服都画得出来，而且不是拿别的图形顶替的', () => {
    const body = (svg: string): string => svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
    for (const id of ['flower_stand', 'star_tent', 'pet_tub', 'dessert_case']) {
      const def = content.furniture.get(id)!;
      const art = body(renderFurnitureSVG(def));
      expect(art.length, id).toBeGreaterThan(500);
      // 开关互动会改变画面
      const on = body(renderFurnitureSVG(def, { state: { bloom: true, bubbles: true, on: true } }));
      expect(on, id).not.toBe(art);
    }
    const bodies = ['donut', 'waffle', 'smoothie', 'jelly'].map((id) => dessertBodySVG(id));
    expect(new Set([...bodies, dessertBodySVG('cookie'), dessertBodySVG('cake')]).size).toBe(6);
    for (const id of ['donut', 'waffle', 'smoothie', 'jelly']) {
      const svg = renderFoodSVG(content.recipes.get(id)!, ['rose_petal', 'honey'], 64);
      expect(isSafeSvg(svg), id).toBe(true);
      expect(body(svg)).toContain(dessertBodySVG(id));
    }
    expect(renderIngredientSVG('rose_petal', 'rose', '玫瑰花瓣', 40)).toContain('玫瑰花瓣');
    expect(body(renderIngredientSVG('honey', 'honey', '蜂蜜', 40))).not.toBe(body(renderIngredientSVG('sugar', 'sugar', '糖', 40)));
    for (const id of ['dress_fairy_forest', 'dress_mermaid', 'dress_strawberry_cake', 'dress_cloud_rainbow', 'bag_basket', 'crown_star_moon', 'wings_butterfly', 'shoes_ribbon']) {
      const svg = renderItemIconSVG(content.item(id)!, 54);
      expect(svg.startsWith('<svg'), id).toBe(true);
      expect(isSafeSvg(svg), id).toBe(true);
    }
    expect(renderItemIconSVG(content.item('crown_star_moon')!)).toContain('A19 19 0 1 0 30 44');
    expect(renderItemIconSVG(content.item('wings_butterfly')!)).toContain('url(#miniWingwings_butterfly_');
  });

  it('花、花圃、花束、颜料都是安全的静态图形，不带 id', () => {
    const marks = [
      ...FLOWERS.map((f: FlowerSpec) => renderFlowerSVG(f.id, 48)),
      renderPlotSVG(null, 0),
      renderPlotSVG('rose', 1),
      renderPlotSVG('tulip', 2),
      renderPlotSVG('sunflower', 3),
      renderBouquetSVG({}),
      renderBouquetSVG({ rose: 3, tulip: 2, sunflower: 2, lily: 1 }, 100),
      renderBouquetSVG({ lily: 40 }),
      renderPaintSVG('#EF4444', 60),
    ];
    for (const svg of marks) {
      expect(svg.startsWith('<svg')).toBe(true);
      expect(svg.trim().endsWith('</svg>')).toBe(true);
      expect(svg).toContain('viewBox=');
      expect(isSafeSvg(svg)).toBe(true);
      expect(svg).not.toContain(' id="');
    }
    // 四个阶段的花圃各不相同；花束最多画 12 朵，按各种花在花篮里的比例来
    expect(new Set([renderPlotSVG('rose', 0), renderPlotSVG('rose', 1), renderPlotSVG('rose', 2), renderPlotSVG('rose', 3)]).size).toBe(4);
    const heads = (svg: string): number => (svg.match(/<g transform="translate\(/g) ?? []).length;
    expect(heads(renderBouquetSVG({}))).toBe(0);
    expect(heads(renderBouquetSVG({ rose: 3 }))).toBe(3);
    expect(heads(renderBouquetSVG({ rose: 7, tulip: 7 }))).toBe(12);
    expect(heads(renderBouquetSVG({ lily: 40 }))).toBe(12);
    // 7 朵玫瑰、7 朵郁金香：花束里各 6 朵
    const mixed = renderBouquetSVG({ rose: 7, tulip: 7 });
    expect((mixed.match(/<circle cx="-?[\d.]+" cy="-?[\d.]+" r="7" fill="#FB7185"/g) ?? []).length).toBe(36);
    expect(FLOWERS.map((f) => renderFlowerSVG(f.id, 40))).toEqual(FLOWERS.map((f) => expect.stringContaining(f.zh)));
  });

  it('房间：晴天白天有一束阳光洒进来，下雨和夜晚没有；夜晚开着的灯有一圈晕开的光晕', () => {
    const room = (time: 'day' | 'night', weather: 'sunny' | 'rainy', lampOn = false) =>
      renderRoomSVG(content, {
        roomId: 'r',
        characterId: 'c',
        themeId: 'strawberry',
        furniture: [{ instanceId: 'f_lamp', furnitureId: 'lamp', x: 9, y: 1, rotation: 0, z: 0, state: { on: lampOn }, placedAt: NOW }],
        ambience: { time, weather },
        petSpot: { kind: 'floor', x: 0.5, y: 0.86 },
        layouts: [],
      });
    expect(room('day', 'sunny')).toContain('fill="url(#sunbeam_');
    expect(room('day', 'rainy')).not.toContain('sunbeam_');
    expect(room('night', 'sunny')).not.toContain('sunbeam_');
    expect(room('night', 'sunny', false)).not.toContain('url(#lampGlow_');
    const lit = room('night', 'sunny', true);
    expect(lit).toContain('id="lampGlow_');
    expect((lit.match(/url\(#lampGlow_/g) ?? []).length).toBe(1);
    expect(lit).toContain('stop-color="#FEF08A" stop-opacity="0.42"');
    // 同一页里画两个房间，渐变和图案的 id 不重复
    const ids = [...(room('night', 'sunny', true) + room('day', 'sunny')).matchAll(/id="((?:lampGlow|sunbeam|roomSky|wallpat)_[^"]+)"/g)].map((m) => m[1]);
    expect(ids.length).toBe(6);
    expect(new Set(ids).size).toBe(6);
  });

  it('初始衣柜就能凑出故事里要的森林主题', () => {
    const owned = content.raw.items.items.filter((i) => i.price === 0 && !i.none);
    const theme = content.fashionTheme('forest')!;
    const slots = new Set(owned.filter((i) => i.tags.some((t) => theme.tags.includes(t))).map((i) => i.slot));
    expect(slots.size).toBeGreaterThanOrEqual(theme.need);
  });
});

describe('存档不变量（随机操作，含花园和星级）', () => {
  it('1500 步随机操作后花园记录始终合法，星星币不为负', () => {
    const rng = new Rng('p1-fuzz');
    const save = gardenReadySave('p1-fuzz');
    for (let step = 0; step < 1500; step++) {
      try {
        const plot = rng.int(-1, 5);
        switch (rng.int(0, 8)) {
          case 0:
            applyAction(save, { type: 'gardenPlant', plot, flower: rng.pick(FLOWER_IDS) }, content, { now: NOW + step, journal: [] });
            break;
          case 1:
            applyAction(save, { type: 'gardenCare', plot }, content, { now: NOW + step, journal: [] });
            break;
          case 2:
            applyAction(save, { type: 'gardenHarvest', plot }, content, { now: NOW + step, journal: [] });
            break;
          case 3:
            applyAction(
              save,
              { type: 'gardenBouquet', orderId: `b${rng.int(0, 400)}`, tier: rng.pick([1, 2] as const), used: { rose: rng.int(0, 5), tulip: rng.int(0, 5) }, outcome: rng.pick(['independent', 'hinted'] as const), skillIds: ['math.count'] },
              content,
              { now: NOW + step, journal: [] },
            );
            break;
          case 4:
            applyAction(save, { type: 'orderServed', orderId: `o${rng.int(0, 600)}`, source: 'walkin', recipe: 'cake', toppings: [], tier: rng.pick([1, 2, 3] as const) }, content, { now: NOW + step, journal: [] });
            break;
          case 5:
            applyAction(save, { type: 'englishSet', topic: rng.pick(ENGLISH_TOPICS).id, mode: rng.pick(['word', 'sentence'] as const), independent: rng.chance(0.6) }, content, { now: NOW + step, journal: [] });
            break;
          case 6:
            applyAction(save, { type: 'localOrder', orderId: `l${rng.int(0, 500)}`, tier: rng.pick([1, 2, 3] as const), outcome: rng.pick(['independent', 'hinted'] as const), skillIds: [] }, content, { now: NOW + step, journal: [] });
            break;
          default:
            applyAction(save, { type: 'visit', scene: rng.pick(['town', 'home', 'boutique', 'hair_salon', 'bakery', 'garden'] as const) }, content, { now: NOW + step, journal: [] });
        }
      } catch (e) {
        expect(e, `step ${step}`).toBeInstanceOf(RuleError);
      }
      const g = save.garden!;
      expect(g.plots.length).toBe(4);
      for (const [index, plotState] of g.plots.entries()) {
        expect(plotState.id).toBe(index);
        expect(plotState.stage).toBeGreaterThanOrEqual(0);
        expect(plotState.stage).toBeLessThanOrEqual(3);
        if (plotState.stage === 0) expect(plotState.flower).toBeNull();
        else expect(FLOWER_IDS, `step ${step}`).toContain(plotState.flower);
      }
      for (const id of FLOWER_IDS) {
        expect(g.flowers[id], `step ${step}`).toBeGreaterThanOrEqual(0);
        expect(g.flowers[id]).toBeLessThanOrEqual(999);
        expect(Number.isInteger(g.flowers[id])).toBe(true);
      }
      expect(save.inventory.coins).toBeGreaterThanOrEqual(0);
      // 记下来的组数和领过奖的组数对得上
      for (const topic of ENGLISH_TOPICS) {
        const claimed = save.progress.claimedEventIds.filter((id) => id.startsWith(`en-set:${topic.id}:`)).length;
        expect(claimed, `${topic.id} @${step}`).toBe(save.progress.metrics[`en:${topic.id}`] ?? 0);
      }
    }
  });
});
