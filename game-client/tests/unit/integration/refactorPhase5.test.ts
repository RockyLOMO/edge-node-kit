import { describe, expect, it } from 'vitest';
import { loadContent } from '../../helpers';
import { HOME_DISHES, SUPERMARKET_ITEMS, canCookDish } from '../../../src/core/inventory/shopCatalog';
import { createShopWalkState, setShopWalkTarget, stepShopWalk } from '../../../src/core/town/shopRoom';
import { applyAction, createNewSave } from '../../../src/core/rules';
import { sumWallet } from '../../../src/core/economy/currency';
import { RuleError, type Action, type SaveData } from '../../../src/core/types';
import { petCanEatMeal } from '../../../src/activities/home/diningStage';
import { isHumanHomeMeal } from '../../../src/activities/home/mealVisit';
import {
  HOME_DISH_MAP,
  STARTER_BACKPACK_ID,
  bagStacks,
  deriveHomePantryProjection,
  deriveHomeTreatsProjection,
  type DishLook,
} from '../../../../shared/inventory/inventory';
import { kitchenSteps } from '../../../../shared/kitchen/kitchenRecipes';
import { applyKitchenCommand, type KitchenCommandResult } from '../../../../shared/kitchen/kitchen';
import type { EconomyCommandPayload, KitchenDeliverDest } from '../../../../shared/protocol';

const ACCESS = 'p5_home_access';

function cookWithKitchen(save: SaveData, dishId: string, sessionId: string, now: number, dest: KitchenDeliverDest): string {
  const dish = HOME_DISH_MAP.get(dishId)!;
  const characterId = save.profile.characterId;
  let state = save.inventory.physical!;
  let rev = 0;
  const step = (res: KitchenCommandResult) => {
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(`kitchen failed: ${res.code}`);
    return res;
  };
  const ctx = (commandId: string, newId: string) => ({ characterId, commandId, newId, now });

  Object.keys(dish.ingredients).forEach((sku, index) => {
    const source = state.stacks.find(
      (s) => s.ownerId === characterId && s.itemKind === 'pantry' && s.sku === sku &&
        s.location.kind === 'home_container' && s.quantity > 0,
    );
    expect(source, `source ${sku}`).toBeDefined();
    const res = step(applyKitchenCommand(state, {
      kind: 'kitchen_take',
      accessId: ACCESS,
      sourceStackId: source!.stackId,
      mode: 'guide',
      recipeKey: dish.key,
      ...(index === 0 ? {} : { sessionId, rev }),
    }, ctx(`p5_take_${dishId}_${index}`, index === 0 ? sessionId : `p5_tray_${dishId}_${sku}`)));
    expect(res.detail).toMatchObject({ sessionId, rev: index + 1, phase: 'collect', anchor: 'fridge' });
    state = res.state;
    rev = Number(res.detail.rev);
  });

  const hands = step(applyKitchenCommand(state, {
    kind: 'kitchen_move', accessId: ACCESS, sessionId, rev, to: 'hands',
  }, ctx(`p5_hands_${dishId}`, `p5_unused_hands_${dishId}`)));
  state = hands.state;
  rev = Number(hands.detail.rev);
  expect(state.hands.twoHandTool).toMatchObject({ kind: 'tray', refId: sessionId });

  const counter = step(applyKitchenCommand(state, {
    kind: 'kitchen_move', accessId: ACCESS, sessionId, rev, to: 'counter', recipeKey: dish.key,
  }, ctx(`p5_counter_${dishId}`, `p5_unused_counter_${dishId}`)));
  expect(counter.detail).toMatchObject({ phase: 'prepared', anchor: 'counter', rev: rev + 1 });
  state = counter.state;
  rev = Number(counter.detail.rev);

  const completedIds = kitchenSteps(dishId).map((s) => s.id);
  expect(completedIds.length).toBeGreaterThan(0);
  const outputId = `p5_out_${dishId}`;
  const look: DishLook = { plate: 0, pieces: 4, mix: 0, browning: 0, water: 0, points: [{ x: 40, y: 50 }] };
  const cooked = step(applyKitchenCommand(state, {
    kind: 'cook_recipe', accessId: ACCESS, dishId, sessionId, rev, look, completedIds,
  }, ctx(`p5_cook_${dishId}`, outputId)));
  expect(cooked.detail).toMatchObject({ dishId, dishKey: dish.key, firstTime: true, outputId, rev: rev + 1 });
  state = cooked.state;
  rev = Number(cooked.detail.rev);
  expect(state.kitchenV1?.session).toMatchObject({ id: sessionId, phase: 'cooked', anchor: 'counter', outputId });

  const delivered = step(applyKitchenCommand(state, {
    kind: 'kitchen_deliver', accessId: ACCESS, sessionId, rev, outputId, dest,
  }, ctx(`p5_deliver_${dishId}`, `p5_unused_deliver_${dishId}`)));
  expect(delivered.detail).toMatchObject({ outputId, actualLocation: dest, session: null });
  expect(delivered.state.kitchenV1?.session ?? null).toBeNull();
  expect(delivered.state.stacks.find((s) => s.stackId === outputId)).toMatchObject({
    itemKind: 'treat', sku: dishId, quantity: 1, ownerId: characterId, location: dest,
  });
  save.inventory.physical = delivered.state;
  save.inventory.pantry = deriveHomePantryProjection(delivered.state);
  save.inventory.treats = deriveHomeTreatsProjection(delivered.state);
  return outputId;
}

describe('Phase 5: 活房间店铺引擎、星光超市采购 → 家庭厨房烹饪 → 喂宠物完整闭环', () => {
  const content = loadContent();

  it('星光超市元数据为 29 SKU + 21 道菜，免费基础食材仅自来水；四向行走引擎平滑移动并更新朝向', () => {
    expect(SUPERMARKET_ITEMS).toHaveLength(29);
    expect(SUPERMARKET_ITEMS.find((item) => item.id === 'flour')).toMatchObject({
      price: 3,
      storageTarget: 'pantry_cabinet',
      readyToEat: false,
    });
    expect(HOME_DISHES).toHaveLength(21);
    expect([...new Set(HOME_DISHES.flatMap((d) => d.freeStaples ?? []))]).toEqual(['water']);
    expect(HOME_DISHES.filter((d) => d.freeStaples?.includes('water'))).toHaveLength(9);
    for (const dish of HOME_DISHES) {
      expect(dish.freeStaples ?? [], dish.id).toEqual((dish.freeStaples ?? []).filter((s) => s === 'water'));
      expect(dish.ingredients, dish.id).not.toHaveProperty('staple:water');
      expect(dish.ingredients, dish.id).not.toHaveProperty('staple:flour');
    }
    expect(HOME_DISHES.find((d) => d.id === 'sausage_pancake')?.ingredients).toMatchObject({ flour: 1 });

    const s0 = createShopWalkState(100, 280);
    const s1 = setShopWalkTarget(s0, 420, 280);
    expect(s1.moving).toBe(true);
    expect(s1.facingDir).toBe('right');
    let cur = s1;
    let arrived = false;
    for (let i = 0; i < 60; i++) {
      const r = stepShopWalk(cur, 60);
      cur = r.state;
      if (r.arrived) {
        arrived = true;
        break;
      }
    }
    expect(arrived).toBe(true);
    expect(cur.x).toBe(420);
    expect(cur.facingDir).toBe('down');
  });

  it('完整闭环：超市购买装包→回家入冰箱→厨房合法备菜/托盘/完整步骤/交付→人食消费；宠物餐喂食涨亲密度，人食不能喂宠', () => {
    const save = createNewSave(
      { characterId: 'p5_c1', nickname: '小莓', appearance: { skin: 'peach', eyes: 'violet' }, outfit: {}, petKind: 'cat', petName: '小橘', themeId: 'strawberry' },
      content,
      1000,
    );
    const ctx = (now: number) => ({ now, journal: [] });
    const tomatoEgg = HOME_DISHES.find((d) => d.id === 'tomato_egg')!;
    const petDish = HOME_DISHES.find((d) => d.id === 'pet_fish_feast')!;
    expect(canCookDish(save.inventory.pantry, tomatoEgg)).toBe(false);

    // 1. 背着基础双肩包去超市：番茄 3 + 鸡蛋 2 + 小鱼干 4 = 9 币，用 5 币硬币 + 2 枚 2 币硬币付清
    applyAction(save, {
      type: 'equipBag', bagId: STARTER_BACKPACK_ID, slot: 'back', allowedSourceLocations: ['home_rack'],
    }, content, ctx(1500));
    applyAction(save, {
      type: 'checkoutPurchase',
      orderId: 'p5-order-1',
      total: 9,
      paid: {},
      paidCash: { coin_5: 1, coin_2: 2 },
      scene: 'supermarket',
      goods: [
        { kind: 'pantry', id: 'tomato', qty: 1 },
        { kind: 'pantry', id: 'egg', qty: 1 },
        { kind: 'pantry', id: 'dried_fish', qty: 1 },
      ],
      packing: {
        buyShoppingBags: 0,
        allocations: [
          { itemKind: 'pantry', sku: 'tomato', qty: 1, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
          { itemKind: 'pantry', sku: 'egg', qty: 1, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
          { itemKind: 'pantry', sku: 'dried_fish', qty: 1, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
        ],
      },
    }, content, ctx(2000));
    expect(save.inventory.coins).toBe(51);
    expect(sumWallet(save.inventory.wallet)).toBe(51);
    expect(save.inventory.pantry).toEqual({});
    expect(bagStacks(save.inventory.physical!, STARTER_BACKPACK_ID).map((s) => `${s.sku}:${s.quantity}`).sort())
      .toEqual(['dried_fish:1', 'egg:1', 'tomato:1']);

    // 2. 回家把生鲜与干货从双肩包分别收进冰箱 / 食品柜
    const storageOf = (sku: string) => SUPERMARKET_ITEMS.find((item) => item.id === sku)!.storageTarget;
    const bagItems = bagStacks(save.inventory.physical!, STARTER_BACKPACK_ID);
    for (const containerId of ['fridge', 'pantry_cabinet'] as const) {
      const items = bagItems
        .filter((s) => storageOf(s.sku) === containerId)
        .map((s) => ({ stackId: s.stackId, quantity: s.quantity }));
      if (!items.length) continue;
      applyAction(save, {
        type: 'transferInventory',
        source: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
        target: { kind: 'home_container', containerId },
        expectedRevision: save.inventory.physical!.revision,
        items,
      }, content, ctx(2100));
    }
    expect(bagStacks(save.inventory.physical!, STARTER_BACKPACK_ID)).toEqual([]);
    expect(save.inventory.pantry).toEqual({ tomato: 1, egg: 1, dried_fish: 1 });
    expect(canCookDish(save.inventory.pantry, tomatoEgg)).toBe(true);
    expect(canCookDish(save.inventory.pantry, petDish)).toBe(true);

    // 3. 旧客户端本地直扣 / 裸做菜入口必须拒绝且零改动
    const rejectedCode = (action: Action, now: number): string | null => {
      const before = JSON.stringify(save);
      try {
        applyAction(save, action, content, ctx(now));
        return null;
      } catch (e) {
        expect(JSON.stringify(save)).toBe(before);
        return e instanceof RuleError ? e.code : null;
      }
    };
    expect(rejectedCode({
      type: 'cookHomeDish',
      dishId: 'tomato_egg',
      ingredients: [{ id: 'tomato', count: 1 }, { id: 'egg', count: 1 }],
    }, 2200)).toBe('UPDATE_REQUIRED');
    expect(rejectedCode({ type: 'consumeTreat', treatId: 'tomato_egg', feedPet: true }, 2300)).toBe('UPDATE_REQUIRED');
    const bareCook = applyKitchenCommand(
      save.inventory.physical!,
      { kind: 'cook_recipe', dishId: 'tomato_egg' } as unknown as EconomyCommandPayload,
      { characterId: 'p5_c1', commandId: 'p5_bare_cook', now: 2400, newId: 'p5_bare_out' },
    );
    expect(bareCook).toEqual({ ok: false, code: 'UPDATE_REQUIRED' });

    // 4. 灶台合法做番茄炒蛋：取料入托盘 → 端起 → 就位 → 完整步骤 → 交付餐桌 → 人吃掉
    const humanOutputId = cookWithKitchen(save, 'tomato_egg', 'p5_ks_tomato', 3000, {
      kind: 'home_container', containerId: 'dining_table',
    });
    expect(save.inventory.pantry?.tomato ?? 0).toBe(0);
    expect(save.inventory.pantry?.egg ?? 0).toBe(0);
    expect(save.inventory.pantry?.dried_fish).toBe(1);
    expect(save.inventory.treats?.tomato_egg).toBe(1);
    const humanStack = save.inventory.physical!.stacks.find((s) => s.stackId === humanOutputId)!;
    expect(isHumanHomeMeal(humanStack)).toBe(true);
    expect(HOME_DISH_MAP.get('tomato_egg')?.petSpecies).toBeUndefined();
    expect(petCanEatMeal(humanStack, 'cat')).toBe(false);
    applyAction(save, {
      type: 'consumePhysicalItem', stackId: humanOutputId, currentMapId: 'home',
    }, content, ctx(4000));
    expect(save.inventory.treats?.tomato_egg ?? 0).toBe(0);
    expect(save.inventory.physical?.stacks.some((s) => s.stackId === humanOutputId)).toBe(false);

    // 5. 做宠物鲜鱼餐并真的喂给猫：只剩猫可吃的宠物餐，吃掉后亲密度 +2
    const petOutputId = cookWithKitchen(save, 'pet_fish_feast', 'p5_ks_pet', 5000, {
      kind: 'home_container', containerId: 'dining_table',
    });
    expect(save.inventory.pantry?.dried_fish ?? 0).toBe(0);
    expect(save.inventory.treats?.pet_fish_feast).toBe(1);
    const petStack = save.inventory.physical!.stacks.find((s) => s.stackId === petOutputId)!;
    expect(petCanEatMeal(petStack, 'cat')).toBe(true);
    expect(isHumanHomeMeal(petStack)).toBe(false);
    expect(save.inventory.physical?.kitchenV1?.counts).toEqual({
      'home:tomato_egg': 1,
      'home:pet_fish_feast': 1,
    });
    const beforeAffinity = save.pet.affinity;
    applyAction(save, {
      type: 'consumePhysicalItem', stackId: petOutputId, currentMapId: 'home', feedPet: true,
    }, content, ctx(6000));
    expect(save.inventory.treats?.pet_fish_feast ?? 0).toBe(0);
    expect(save.inventory.physical?.stacks.some((s) => s.stackId === petOutputId)).toBe(false);
    expect(save.pet.affinity).toBe(beforeAffinity + 2);
  });
});
