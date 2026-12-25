import { describe, expect, it } from 'vitest';
import {
  applyCheckoutPackingToState,
  bagFreeUnits,
  bagStacks,
  buildCheckoutPackingPlan,
  checkItemActionPrecondition,
  clonePhysicalInventory,
  commitContainerTransferPlan,
  consumeItemInState,
  cookHomeRecipeInState,
  defaultPhysicalInventory,
  deriveCarriedItemCounts,
  deriveHomePantryProjection,
  deriveRecipeShoppingList,
  equipBagInState,
  handSlotsAfterSceneItemTransfer,
  HOME_DISH_CATALOG,
  HOME_DISH_MAP,
  kitchenSourceStacks,
  mergeOrAddStack,
  moveBagInState,
  normalizePhysicalInventory,
  planContainerTransfer,
  STARTER_BACKPACK_ID,
  STARTER_TOTE_ID,
  SUPERMARKET_SKU_CATALOG,
  SUPERMARKET_SKU_MAP,
  type ContainerEndpoint,
  type DishLook,
  type InventoryStack,
  type PhysicalInventoryState,
  type RecipeShoppingList,
} from '../../../src/core/inventory/inventory';
import { domainEvents } from '../../../src/core/domainEvents';
import { renderBagIconSVG, renderEquippedBagsLayers } from '../../../src/renderers/inventory/bagArt';
import { resolveLimbPose } from '../../../src/renderers/actor/limbs';

const OLD_28_SKUS = [
  'apple', 'carrot', 'tomato', 'strawberry', 'banana', 'egg', 'sausage', 'chicken',
  'fish', 'shrimp', 'dried_fish', 'milk', 'cheese', 'orange_juice', 'pear', 'grape',
  'cucumber', 'potato', 'broccoli', 'pork', 'beef', 'salmon', 'crab', 'yogurt',
  'bottled_water', 'bread', 'rice', 'noodles',
];
const ALL_29_SKUS = [...OLD_28_SKUS, 'flour'];
const OLD_17_DISHES = [
  'tomato_egg', 'fruit_salad', 'banana_milkshake', 'carrot_soup', 'pet_fish_feast',
  'sausage_pancake', 'crispy_chicken', 'seafood_noodles', 'pear_grape_salad',
  'cucumber_salad', 'potato_broccoli_soup', 'pork_rice', 'beef_noodles',
  'salmon_broccoli', 'crab_rice', 'yogurt_fruit_bowl', 'bread_cheese_sandwich',
];
const ALL_21_DISHES = [...OLD_17_DISHES, 'steamed_rice', 'berry_banana_shake', 'egg_cheese_sandwich', 'carrot_egg_rice'];
const WATER_FREE_DISHES = [
  'carrot_soup', 'seafood_noodles', 'potato_broccoli_soup', 'pork_rice',
  'beef_noodles', 'salmon_broccoli', 'crab_rice', 'steamed_rice', 'carrot_egg_rice',
];

const SAMPLE_LOOK: DishLook = { plate: 2, pieces: 6, mix: 1, browning: 1, water: 0, points: [{ x: 12, y: 34 }, { x: 100, y: 0 }] };

function pushStack(
  state: PhysicalInventoryState,
  stack: Omit<InventoryStack, 'ownerId'> & { ownerId?: string },
): void {
  state.stacks.push({ ownerId: state.bags[0]?.ownerId ?? '', ...stack } as InventoryStack);
}

function lineOf(list: RecipeShoppingList, sku: string) {
  const line = list.lines.find((l) => l.sku === sku);
  if (!line) throw new Error(`missing shopping line ${sku}`);
  return line;
}

function expectNumericLineFields(list: RecipeShoppingList): void {
  for (const line of list.lines) {
    for (const field of ['fridge', 'pantry', 'bags', 'hands', 'tray', 'inPickup', 'buy', 'pick', 'pay'] as const) {
      expect(Number.isInteger(line[field]), `${line.sku}.${field}`).toBe(true);
      expect(line[field], `${line.sku}.${field}`).toBeGreaterThanOrEqual(0);
    }
    // 每行公式守恒：pay + buy = max(0, missing - 已付待领)；pick <= inPickup
    expect(line.pay + line.buy, `${line.sku}.pay+buy`).toBe(Math.max(0, line.missing - line.inPickup));
    expect(line.pick, `${line.sku}.pick`).toBeLessThanOrEqual(line.inPickup);
  }
}

describe('Doc 38 M0b — 随身背包、双手占用、权威库存流转、双容器批量、食谱清单与领域事件', () => {
  it('T61–T64: 双手各1+背部1双肩包、禁止包套包与现金入普通包、换小包不吞货、双手推车阻挡再拿包', () => {
    let state = defaultPhysicalInventory('c_test');
    expect(state.bags.length).toBe(2);

    // 背上基础双肩包（16格）+ 右手拿帆布包（12格）
    const r1 = equipBagInState(state, STARTER_BACKPACK_ID, 'back');
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    state = r1.next;

    const r2 = equipBagInState(state, STARTER_TOTE_ID, 'right_hand');
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    state = r2.next;

    // 禁止把双肩包放进手里
    const badSlot = equipBagInState(state, STARTER_BACKPACK_ID, 'left_hand');
    expect(badSlot.ok).toBe(false);

    // 禁止包套包、现金/存单放普通包、丢弃贵重物品
    expect(
      checkItemActionPrecondition({
        action: 'store',
        state,
        currentMapId: 'home',
        ownerId: 'c_test',
        actorId: 'c_test',
        itemKind: 'bag',
        targetContainer: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
      }).allowed,
    ).toBe(false);
    expect(
      checkItemActionPrecondition({
        action: 'store',
        state,
        currentMapId: 'home',
        ownerId: 'c_test',
        actorId: 'c_test',
        itemKind: 'cash',
        targetContainer: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
      }).allowed,
    ).toBe(false);
    expect(
      checkItemActionPrecondition({
        action: 'discard',
        state,
        currentMapId: 'home',
        ownerId: 'c_test',
        actorId: 'c_test',
        itemKind: 'bag',
      }).allowed,
    ).toBe(false);

    // 放回包架时包内物品完好保留
    const unequip = moveBagInState(state, STARTER_TOTE_ID, { kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack' });
    expect(unequip.ok).toBe(true);
  });

  it('T76/T77/T80/T86: 4蛋2奶结账入包不入冰箱→回家双容器全部收纳→食谱清单分来源→旧裸做菜入口拒绝', () => {
    let state = defaultPhysicalInventory('c_t76');
    const eq = equipBagInState(state, STARTER_BACKPACK_ID, 'back');
    expect(eq.ok).toBe(true);
    if (!eq.ok) return;
    state = eq.next;

    const goods = [
      { kind: 'pantry' as const, id: 'egg', qty: 4 },
      { kind: 'pantry' as const, id: 'milk', qty: 2 },
      { kind: 'pantry' as const, id: 'tomato', qty: 2 },
    ];
    const plan = buildCheckoutPackingPlan(state, goods, { mapId: 'supermarket', allowNewShoppingBags: 0 });
    expect(plan.fits).toBe(true);
    expect(plan.totalPortableUnits).toBe(4 * 1 + 2 * 2 + 2 * 1); // 10 <= 16

    let seq = 1;
    const packed = applyCheckoutPackingToState(
      state,
      'c_t76',
      'ord_1',
      goods,
      { buyShoppingBags: 0, allocations: plan.allocations },
      () => `s_${seq++}`,
      Date.now(),
    );
    expect(packed.ok).toBe(true);
    if (!packed.ok) return;
    state = packed.next;

    // 结账后冰箱 0 新增，全在随身包里
    expect(deriveHomePantryProjection(state)).toEqual({});
    expect(deriveCarriedItemCounts(state, 'pantry')).toEqual({ egg: 4, milk: 2, tomato: 2 });
    expect(bagFreeUnits(state, STARTER_BACKPACK_ID)).toBe(6);

    // 食谱清单区分家中与随身待收纳，并给出分位置数字字段（66 号 §2.2）
    const listBeforeStore = deriveRecipeShoppingList(state, 'home:tomato_egg');
    expect(listBeforeStore?.totalMissing).toBe(0);
    expect(listBeforeStore?.totalToStore).toBe(2);
    expectNumericLineFields(listBeforeStore!);
    expect(lineOf(listBeforeStore!, 'egg')).toMatchObject({
      need: 1, inHome: 0, inCarriedBags: 4, inUnpaidCart: 0, missing: 0, readyToStore: 1,
      fridge: 0, pantry: 0, bags: 4, hands: 0, tray: 0, inPickup: 0, buy: 0, pick: 0, pay: 0,
    });
    expect(lineOf(listBeforeStore!, 'tomato')).toMatchObject({
      need: 1, inHome: 0, inCarriedBags: 2, missing: 0, readyToStore: 1,
      fridge: 0, pantry: 0, bags: 2, hands: 0, tray: 0, inPickup: 0, buy: 0, pick: 0, pay: 0,
    });

    // 回家双容器 Store All -> 冰箱（克隆/提交保留 kitchenV1）
    const transferPreview = planContainerTransfer(state, {
      source: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
      target: { kind: 'home_container', containerId: 'fridge' },
      mode: 'store_all',
    });
    expect(transferPreview.totalQuantity).toBe(8);
    expect(transferPreview.skipped).toHaveLength(0);

    const moved = commitContainerTransferPlan(
      state,
      {
        source: transferPreview.source,
        target: transferPreview.target,
        expectedRevision: transferPreview.expectedRevision,
        items: transferPreview.items.map((i) => ({ stackId: i.stackId, quantity: i.quantity })),
      },
      () => `s_${seq++}`,
    );
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    state = moved.next;
    expect(state.kitchenV1?.v).toBe(1);
    expect(bagStacks(state, STARTER_BACKPACK_ID)).toHaveLength(0);
    expect(deriveHomePantryProjection(state)).toEqual({ egg: 4, milk: 2, tomato: 2 });

    const listAfterStore = deriveRecipeShoppingList(state, 'home:tomato_egg');
    expect(listAfterStore?.totalMissing).toBe(0);
    expect(listAfterStore?.totalToStore).toBe(0);
    expect(lineOf(listAfterStore!, 'egg')).toMatchObject({ fridge: 4, pantry: 0, bags: 0, hands: 0, tray: 0, missing: 0 });
    expect(lineOf(listAfterStore!, 'tomato')).toMatchObject({ fridge: 2, pantry: 0, bags: 0, missing: 0 });

    // 66 号 §6.1：旧裸 dishId 做菜入口禁止成功（即便冰箱食材齐全），也不改动库存
    const beforeCook = clonePhysicalInventory(state);
    const bare = cookHomeRecipeInState(state, 'c_t76', 'tomato_egg', () => 's_never');
    expect(bare.ok).toBe(false);
    if (!bare.ok) expect(bare.code).toBe('UPDATE_REQUIRED');
    const unknown = cookHomeRecipeInState(state, 'c_t76', 'not_a_dish', () => 's_never');
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.code).toBe('UNKNOWN_RECIPE');
    expect(state).toEqual(beforeCook);

    // 非小屋场景远程吃家中成品被拦截；在家消费成功并删栈
    mergeOrAddStack(state, 'treat', 'tomato_egg', 1, 'c_t76', { kind: 'home_container', containerId: 'fridge' }, () => 's_treat_1');
    const treatStack = state.stacks.find((s) => s.itemKind === 'treat' && s.sku === 'tomato_egg')!;
    expect(consumeItemInState(state, { stackId: treatStack.stackId, currentMapId: 'town' }).ok).toBe(false);
    const eaten = consumeItemInState(state, { stackId: treatStack.stackId, currentMapId: 'home' });
    expect(eaten.ok).toBe(true);
    if (eaten.ok) expect(eaten.next.stacks.some((s) => s.stackId === treatStack.stackId)).toBe(false);
  });

  it('T56/T84/T89 + 66 T01: 29 SKU / 21 家常菜、旧 ID 稳定、免费仅自来水、四向包具渲染与领域事件幂等', () => {
    expect(SUPERMARKET_SKU_CATALOG).toHaveLength(29);
    expect(HOME_DISH_CATALOG).toHaveLength(21);
    expect(SUPERMARKET_SKU_CATALOG.map((s) => s.id)).toEqual(ALL_29_SKUS);
    expect(HOME_DISH_CATALOG.map((d) => d.id)).toEqual(ALL_21_DISHES);
    expect(new Set(SUPERMARKET_SKU_CATALOG.map((s) => s.id)).size).toBe(29);
    expect(new Set(HOME_DISH_CATALOG.map((d) => d.key)).size).toBe(21);

    // 第 29 种付费商品面粉字段严格按 66 号 §2.1
    expect(SUPERMARKET_SKU_MAP.get('flour')).toEqual({
      id: 'flour',
      zone: 'grocery',
      en: 'Flour',
      pluralEn: 'bags of flour',
      zh: '面粉',
      price: 3,
      icon: '🌾',
      color: '#FFF4D6',
      assetId: 'sku.flour',
      unitKind: 'bag',
      sizeUnits: 1,
      storageTarget: 'pantry_cabinet',
      tags: ['food', 'dry_food', 'cook_ingredient'],
      readyToEat: false,
      deliveryKind: 'portable',
    });

    // 每种 SKU 要么可即食、要么至少出现在 1 道家常菜配方中；所有配方食材都有对应 SKU
    const usedInRecipes = new Set<string>();
    for (const d of HOME_DISH_CATALOG) {
      for (const ing of Object.keys(d.ingredients)) {
        expect(SUPERMARKET_SKU_MAP.has(ing), `${d.id} ingredient ${ing}`).toBe(true);
        usedInRecipes.add(ing);
      }
      // 免费原料只允许自来水，面粉已移除免费分支
      expect((d.freeStaples ?? []).every((s) => s === 'water'), d.id).toBe(true);
    }
    for (const sku of SUPERMARKET_SKU_CATALOG) {
      expect(sku.readyToEat || usedInRecipes.has(sku.id), sku.id).toBe(true);
    }
    expect(HOME_DISH_CATALOG.filter((d) => (d.freeStaples ?? []).includes('water')).map((d) => d.id)).toEqual(WATER_FREE_DISHES);

    const pancake = HOME_DISH_MAP.get('sausage_pancake')!;
    expect(pancake.ingredients).toEqual({ sausage: 1, egg: 1, flour: 1 });
    expect(pancake.freeStaples).toBeUndefined();
    const noodles = HOME_DISH_MAP.get('seafood_noodles')!;
    expect(noodles.ingredients).toEqual({ shrimp: 1, fish: 1, flour: 1 });
    expect(noodles.freeStaples).toEqual(['water']);
    const priceOf = (id: string) => SUPERMARKET_SKU_MAP.get(id)!.price;
    expect(Object.entries(pancake.ingredients).reduce((sum, [id, qty]) => sum + priceOf(id) * qty, 0)).toBe(10);
    expect(Object.entries(noodles.ingredients).reduce((sum, [id, qty]) => sum + priceOf(id) * qty, 0)).toBe(19);

    // 所有 21 道菜的清单都不出现免费面粉；自来水单列且不参与数量相加
    for (const dish of HOME_DISH_CATALOG) {
      const list = deriveRecipeShoppingList(defaultPhysicalInventory('c_free'), dish.key);
      expect(list, dish.id).not.toBeNull();
      expect(list!.lines.some((l) => l.sku === 'staple:flour'), dish.id).toBe(false);
      expect(list!.lines.filter((l) => l.freeStaple).map((l) => l.sku)).toEqual(
        (dish.freeStaples ?? []).includes('water') ? ['staple:water'] : [],
      );
      expectNumericLineFields(list!);
    }
    const waterState = defaultPhysicalInventory('c_water');
    const waterList = deriveRecipeShoppingList(waterState, 'home:steamed_rice')!;
    expect(lineOf(waterList, 'staple:water')).toMatchObject({
      en: 'Tap water', zh: '自来水', need: 1, missing: 0, freeStaple: true,
      fridge: 0, pantry: 0, bags: 0, hands: 0, tray: 0, inPickup: 0, buy: 0, pick: 0, pay: 0,
    });
    expect(lineOf(waterList, 'rice')).toMatchObject({ need: 1, missing: 1, buy: 1 });
    expect(waterList.totalMissing).toBe(1);
    expect(waterList.readyToCook).toBe(false);
    pushStack(waterState, {
      stackId: 'stk_rice_fridge',
      itemKind: 'pantry',
      sku: 'rice',
      quantity: 1,
      location: { kind: 'home_container', containerId: 'pantry_cabinet' },
    });
    const waterReady = deriveRecipeShoppingList(waterState, 'home:steamed_rice')!;
    expect(waterReady.totalMissing).toBe(0);
    expect(waterReady.readyToCook).toBe(true);
    expect(lineOf(waterReady, 'staple:water').missing).toBe(0);

    // 4 向包具附件 SVG 均正常输出
    const sampleState = defaultPhysicalInventory('c_art');
    const bp = sampleState.bags[0];
    const tote = sampleState.bags[1];
    expect(renderBagIconSVG('carry.backpack.basic')).toContain('<svg');
    for (const dir of ['down', 'up', 'left', 'right'] as const) {
      const layers = renderEquippedBagsLayers(dir, { backBag: bp, rightHandBag: tote }, resolveLimbPose({ facing: dir, pose: 'stand', bodyType: 'girl' }).hands);
      expect(layers.backLayer.length + layers.frontLayer.length).toBeGreaterThan(20);
    }

    // 领域事件幂等去重
    domainEvents.resetForCharacter();
    let calls = 0;
    const off = domainEvents.subscribeCharacter(() => {
      calls += 1;
    });
    const ev = {
      eventId: 'ev_dup_1',
      actorId: 'c_art',
      type: 'ItemPurchased' as const,
      payload: { orderId: 'o1' },
      revision: 1,
      at: Date.now(),
    };
    expect(domainEvents.publish(ev)).toBe(true);
    expect(domainEvents.publish(ev)).toBe(false);
    expect(calls).toBe(1);
    off();
  });

  it('66 §2.2: 购物清单分 F/P/B/H/T/L/C 与 buy/pick/pay，严格排除他人、未装备包、错位手槽与错位位置', () => {
    let s = defaultPhysicalInventory('c_kitchen');
    const eq = equipBagInState(s, STARTER_BACKPACK_ID, 'back');
    expect(eq.ok).toBe(true);
    if (!eq.ok) return;
    s = eq.next;
    pushStack(s, { stackId: 'stk_sausage', itemKind: 'pantry', sku: 'sausage', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' } });
    pushStack(s, { stackId: 'stk_egg', itemKind: 'pantry', sku: 'egg', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' } });

    const l0 = deriveRecipeShoppingList(s, 'home:sausage_pancake', undefined, 'c_kitchen')!;
    expectNumericLineFields(l0);
    expect(lineOf(l0, 'sausage')).toMatchObject({ fridge: 1, missing: 0, buy: 0, pick: 0, pay: 0 });
    expect(lineOf(l0, 'egg')).toMatchObject({ fridge: 1, missing: 0, buy: 0, pick: 0, pay: 0 });
    expect(lineOf(l0, 'flour')).toMatchObject({
      need: 1, fridge: 0, pantry: 0, bags: 0, hands: 0, tray: 0, inPickup: 0, missing: 1, buy: 1, pick: 0, pay: 0,
    });
    expect(l0.totalMissing).toBe(1);
    expect(l0.readyToCook).toBe(false);

    // 拿一袋入未付车：buy=0、pay=1、missing=1，不能下锅
    const l1 = deriveRecipeShoppingList(s, 'home:sausage_pancake', { flour: 1 }, 'c_kitchen')!;
    expect(lineOf(l1, 'flour')).toMatchObject({ missing: 1, inCarriedBags: 0, inUnpaidCart: 1, buy: 0, pick: 0, pay: 1 });
    expect(l1.totalMissing).toBe(1);
    expect(l1.readyToCook).toBe(false);

    // 结账进入领取台：pick=1、pay=0，不催重买
    pushStack(s, { stackId: 'stk_flour_pickup', itemKind: 'pantry', sku: 'flour', quantity: 1, location: { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'ord_1' } });
    const l2 = deriveRecipeShoppingList(s, 'home:sausage_pancake', { flour: 1 }, 'c_kitchen')!;
    expect(lineOf(l2, 'flour')).toMatchObject({ inPickup: 1, missing: 1, buy: 0, pick: 1, pay: 0 });
    const l2b = deriveRecipeShoppingList(s, 'home:sausage_pancake', undefined, 'c_kitchen')!;
    expect(lineOf(l2b, 'flour')).toMatchObject({ inPickup: 1, missing: 1, buy: 0, pick: 1, pay: 0, inUnpaidCart: 0 });

    // 取到已装备包后 missing=0
    const flourIdx = s.stacks.findIndex((x) => x.stackId === 'stk_flour_pickup');
    s.stacks[flourIdx] = { ...s.stacks[flourIdx], location: { kind: 'bag', bagId: STARTER_BACKPACK_ID } };
    const l3 = deriveRecipeShoppingList(s, 'home:sausage_pancake', { flour: 1 }, 'c_kitchen')!;
    expect(lineOf(l3, 'flour')).toMatchObject({ bags: 1, inPickup: 0, missing: 0, buy: 0, pick: 0, pay: 0 });
    expect(l3.totalMissing).toBe(0);
    expect(l3.readyToCook).toBe(true);

    // 移至当前会话托盘后 T=1、B=0，仍是合法可备菜来源
    s.stacks[flourIdx] = { ...s.stacks[flourIdx], location: { kind: 'kitchen_tray', sessionId: 'ks_1' } };
    s.kitchenV1 = {
      v: 1,
      session: {
        id: 'ks_1', rev: 2, mode: 'guide', recipeKey: 'home:sausage_pancake',
        phase: 'collect', anchor: 'fridge',
        lines: [{ stackId: 'stk_flour_pickup', origin: { kind: 'bag', bagId: STARTER_BACKPACK_ID }, originalStackId: 'stk_flour_orig' }],
        createdAt: 1000,
      },
      counts: {}, works: [], visit: null,
    };
    const l4 = deriveRecipeShoppingList(s, 'home:sausage_pancake', { flour: 1 }, 'c_kitchen')!;
    expect(lineOf(l4, 'flour')).toMatchObject({ tray: 1, bags: 0, missing: 0, buy: 0, pick: 0, pay: 0 });
    expect(l4.readyToCook).toBe(true);

    // 排除：他人栈、未装备包、世界/餐桌、错位手槽、异会话托盘
    let ex = defaultPhysicalInventory('c_kitchen');
    const eqEx = equipBagInState(ex, STARTER_BACKPACK_ID, 'back');
    expect(eqEx.ok).toBe(true);
    if (!eqEx.ok) return;
    ex = eqEx.next;
    pushStack(ex, { stackId: 'stk_bag_egg', itemKind: 'pantry', sku: 'egg', quantity: 2, location: { kind: 'bag', bagId: STARTER_BACKPACK_ID } });
    pushStack(ex, { stackId: 'stk_pick_tomato', itemKind: 'pantry', sku: 'tomato', quantity: 1, location: { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'ord_2' } });
    pushStack(ex, { stackId: 'stk_tote_tomato', itemKind: 'pantry', sku: 'tomato', quantity: 5, location: { kind: 'bag', bagId: STARTER_TOTE_ID } });
    pushStack(ex, { stackId: 'stk_other_tomato', itemKind: 'pantry', sku: 'tomato', quantity: 10, ownerId: 'c_other', location: { kind: 'home_container', containerId: 'fridge' } });
    pushStack(ex, { stackId: 'stk_other_egg', itemKind: 'pantry', sku: 'egg', quantity: 10, ownerId: 'c_other', location: { kind: 'home_container', containerId: 'fridge' } });
    pushStack(ex, { stackId: 'stk_table_egg', itemKind: 'pantry', sku: 'egg', quantity: 4, location: { kind: 'home_container', containerId: 'dining_table' } });
    pushStack(ex, { stackId: 'stk_world_tomato', itemKind: 'pantry', sku: 'tomato', quantity: 3, location: { kind: 'world', mapId: 'home', x: 10, y: 20 } });
    pushStack(ex, { stackId: 'stk_hand_bad', itemKind: 'pantry', sku: 'egg', quantity: 5, location: { kind: 'hand', slot: 'left_hand' } });
    pushStack(ex, { stackId: 'stk_hand_ok', itemKind: 'pantry', sku: 'egg', quantity: 1, location: { kind: 'hand', slot: 'right_hand' } });
    ex.hands.right_hand = { kind: 'stack', stackId: 'stk_hand_ok' };
    pushStack(ex, { stackId: 'stk_tray_other', itemKind: 'pantry', sku: 'egg', quantity: 3, location: { kind: 'kitchen_tray', sessionId: 'ks_other' } });
    ex.kitchenV1 = {
      v: 1,
      session: { id: 'ks_live', rev: 1, mode: 'guide', recipeKey: 'home:tomato_egg', phase: 'collect', anchor: 'fridge', lines: [], createdAt: 1 },
      counts: {}, works: [], visit: null,
    };

    const exList = deriveRecipeShoppingList(ex, 'home:tomato_egg', undefined, 'c_kitchen')!;
    expectNumericLineFields(exList);
    expect(lineOf(exList, 'tomato')).toMatchObject({
      need: 1, fridge: 0, pantry: 0, bags: 0, hands: 0, tray: 0, inPickup: 1,
      inHome: 0, inCarriedBags: 0, missing: 1, buy: 0, pick: 1, pay: 0,
    });
    expect(lineOf(exList, 'egg')).toMatchObject({
      need: 1, fridge: 0, pantry: 0, bags: 2, hands: 1, tray: 0, inPickup: 0,
      inHome: 0, inCarriedBags: 3, missing: 0, buy: 0, pick: 0, pay: 0, readyToStore: 1,
    });
    expect(exList.totalMissing).toBe(1);
    expect(exList.readyToCook).toBe(false);

    // 双手工具占用时手持 H 不算可用来源
    ex.hands.twoHandTool = { kind: 'tray', refId: 'ks_live', mapId: 'home' };
    const exTool = deriveRecipeShoppingList(ex, 'home:tomato_egg', undefined, 'c_kitchen')!;
    expect(lineOf(exTool, 'egg')).toMatchObject({ bags: 2, hands: 0, missing: 0 });
  });

  it('66 §2.2: kitchenSourceStacks 仅返回合法 H→F→P→B，按组内 stackId 字典序并排除他人/未装备/错位/托盘', () => {
    let state = defaultPhysicalInventory('c_src');
    const eq = equipBagInState(state, STARTER_BACKPACK_ID, 'back');
    expect(eq.ok).toBe(true);
    if (!eq.ok) return;
    state = eq.next;
    pushStack(state, { stackId: 'stk_h_b', itemKind: 'pantry', sku: 'flour', quantity: 1, location: { kind: 'hand', slot: 'left_hand' } });
    pushStack(state, { stackId: 'stk_h_a', itemKind: 'pantry', sku: 'egg', quantity: 1, location: { kind: 'hand', slot: 'right_hand' } });
    state.hands.left_hand = { kind: 'stack', stackId: 'stk_h_b' };
    state.hands.right_hand = { kind: 'stack', stackId: 'stk_h_a' };
    pushStack(state, { stackId: 'stk_f_2', itemKind: 'pantry', sku: 'flour', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' } });
    pushStack(state, { stackId: 'stk_f_1', itemKind: 'pantry', sku: 'egg', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' } });
    pushStack(state, { stackId: 'stk_p_1', itemKind: 'pantry', sku: 'rice', quantity: 1, location: { kind: 'home_container', containerId: 'pantry_cabinet' } });
    pushStack(state, { stackId: 'stk_b_1', itemKind: 'pantry', sku: 'bread', quantity: 1, location: { kind: 'bag', bagId: STARTER_BACKPACK_ID } });
    pushStack(state, { stackId: 'stk_b_uneq', itemKind: 'pantry', sku: 'apple', quantity: 1, location: { kind: 'bag', bagId: STARTER_TOTE_ID } });
    pushStack(state, { stackId: 'stk_other', itemKind: 'pantry', sku: 'milk', quantity: 1, ownerId: 'c_other', location: { kind: 'home_container', containerId: 'fridge' } });
    pushStack(state, { stackId: 'stk_other_table', itemKind: 'pantry', sku: 'egg', quantity: 1, ownerId: 'c_other', location: { kind: 'home_container', containerId: 'dining_table' } });
    pushStack(state, { stackId: 'stk_other_treat', itemKind: 'treat', sku: 'tomato_egg', quantity: 1, ownerId: 'c_other', location: { kind: 'home_container', containerId: 'fridge' } });
    pushStack(state, { stackId: 'stk_other_pickup', itemKind: 'pantry', sku: 'flour', quantity: 1, ownerId: 'c_other', location: { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'o' } });
    pushStack(state, { stackId: 'stk_table', itemKind: 'pantry', sku: 'cheese', quantity: 1, location: { kind: 'home_container', containerId: 'dining_table' } });
    pushStack(state, { stackId: 'stk_pick', itemKind: 'pantry', sku: 'shrimp', quantity: 1, location: { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'o' } });
    pushStack(state, { stackId: 'stk_tray', itemKind: 'pantry', sku: 'fish', quantity: 1, location: { kind: 'kitchen_tray', sessionId: 'ks_1' } });
    pushStack(state, { stackId: 'stk_world', itemKind: 'pantry', sku: 'banana', quantity: 1, location: { kind: 'world', mapId: 'home', x: 1, y: 2 } });
    pushStack(state, { stackId: 'stk_treat_fridge', itemKind: 'treat', sku: 'tomato_egg', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' } });

    expect(kitchenSourceStacks(state, 'c_src').map((s) => s.stackId)).toEqual([
      'stk_h_a', 'stk_h_b', 'stk_f_1', 'stk_f_2', 'stk_p_1', 'stk_b_1',
    ]);
    // 传 c_other 时只返回属于 c_other 的合法本人栈（冰箱里的 stk_other），
    // 同一角色在餐桌的原料、成品以及领取台待领物都排除；c_src 的栈不能串给 c_other。
    const otherSources = kitchenSourceStacks(state, 'c_other');
    expect(otherSources.map((s) => s.stackId)).toEqual(['stk_other']);
    expect(otherSources.every((s) => s.ownerId === 'c_other')).toBe(true);
    expect(otherSources[0]).toMatchObject({
      stackId: 'stk_other', ownerId: 'c_other', itemKind: 'pantry', sku: 'milk', quantity: 1,
      location: { kind: 'home_container', containerId: 'fridge' },
    });
    // 没有任何本人栈的角色（包括空 ID）返回空数组
    expect(kitchenSourceStacks(state, 'c_nobody')).toEqual([]);
    expect(kitchenSourceStacks(state, '')).toEqual([]);

    // 双手工具占用时手槽来源不合法
    state.hands.twoHandTool = { kind: 'tray', refId: 'ks_1', mapId: 'home' };
    expect(kitchenSourceStacks(state, 'c_src').map((s) => s.stackId)).toEqual([
      'stk_f_1', 'stk_f_2', 'stk_p_1', 'stk_b_1',
    ]);
  });

  it('66 §6.1: kitchenV1 类型字段、normalize/clone 深拷贝、上限与非法字段保护', () => {
    // 新档默认空厨房
    const fresh = defaultPhysicalInventory('c_new');
    expect(fresh.kitchenV1).toEqual({ v: 1, session: null, counts: {}, works: [], visit: null });

    expect(fresh.stacks.some((s) => s.sku === 'flour')).toBe(false);
    const invalid = normalizePhysicalInventory({ ...fresh, selectedRecipeKey: 'home:missing_dish' }, 'c_new');
    expect(invalid.selectedRecipeKey).toBeNull();

    // 完整厨房状态 round-trip：会话/tray/twoHandTool/作品/来客访问/dishLook 全部保留
    const raw = defaultPhysicalInventory('c_norm');
    raw.stacks.push(
      { stackId: 'stk_tray_1', itemKind: 'pantry', sku: 'flour', quantity: 1, ownerId: 'c_norm', location: { kind: 'kitchen_tray', sessionId: 'ks_1' } },
      {
        stackId: 'stk_dish_1', itemKind: 'treat', sku: 'tomato_egg', quantity: 1, ownerId: 'c_norm',
        location: { kind: 'home_container', containerId: 'fridge' },
        dishLook: { workId: 'cmd_1', look: SAMPLE_LOOK },
      },
    );
    raw.kitchenV1 = {
      v: 1,
      session: {
        id: 'ks_1', rev: 3, mode: 'guide', recipeKey: 'home:sausage_pancake',
        phase: 'collect', anchor: 'hands',
        lines: [
          { stackId: 'stk_tray_1', origin: { kind: 'home_container', containerId: 'fridge' }, originalStackId: 'stk_fridge_old' },
          { stackId: 'stk_missing', origin: { kind: 'bag', bagId: 'bag_x' }, originalStackId: 'stk_orig' },
        ],
        createdAt: 1700000000000,
      },
      counts: { 'home:tomato_egg': 5, 'home:not_real': 3 },
      works: [{ workId: 'cmd_1', recipeKey: 'home:tomato_egg', at: 1234, look: SAMPLE_LOOK }],
      visit: { id: 'visit_1', npcId: 'leo', status: 'invited', expiresAt: 1700000600000 },
    };
    raw.hands.twoHandTool = { kind: 'tray', refId: 'ks_1', mapId: 'home' };
    const norm = normalizePhysicalInventory(raw, 'c_norm');
    expect(norm.hands.twoHandTool).toEqual({ kind: 'tray', refId: 'ks_1', mapId: 'home' });
    expect(norm.hands.left_hand).toBeNull();
    expect(norm.hands.right_hand).toBeNull();
    expect(norm.kitchenV1?.session).toMatchObject({
      id: 'ks_1', rev: 3, mode: 'guide', recipeKey: 'home:sausage_pancake', phase: 'collect', anchor: 'hands',
      createdAt: 1700000000000,
      lines: [{ stackId: 'stk_tray_1', origin: { kind: 'home_container', containerId: 'fridge' }, originalStackId: 'stk_fridge_old' }],
    });
    expect(norm.kitchenV1?.counts).toEqual({ 'home:tomato_egg': 5 });
    expect(norm.kitchenV1?.works).toEqual([{ workId: 'cmd_1', recipeKey: 'home:tomato_egg', at: 1234, look: SAMPLE_LOOK }]);
    expect(norm.kitchenV1?.visit).toEqual({ id: 'visit_1', npcId: 'leo', status: 'invited', expiresAt: 1700000600000 });
    expect(norm.stacks.find((s) => s.stackId === 'stk_tray_1')!.location).toEqual({ kind: 'kitchen_tray', sessionId: 'ks_1' });
    expect(norm.stacks.find((s) => s.stackId === 'stk_dish_1')!.dishLook).toEqual({ workId: 'cmd_1', look: SAMPLE_LOOK });

    // clone 是深拷贝（作品坐标、计数、成品造型、托盘行互不共享）
    const copy = clonePhysicalInventory(norm);
    copy.kitchenV1!.works[0].look.points[0]!.x = 99;
    copy.kitchenV1!.counts['home:tomato_egg'] = 77;
    copy.stacks.find((s) => s.stackId === 'stk_dish_1')!.dishLook!.look.points[0]!.x = 99;
    expect(norm.kitchenV1!.works[0].look.points[0]!.x).toBe(12);
    expect(norm.kitchenV1!.counts['home:tomato_egg']).toBe(5);
    expect(norm.stacks.find((s) => s.stackId === 'stk_dish_1')!.dishLook!.look.points[0]!.x).toBe(12);
    const copyLine = copy.kitchenV1!.session!.lines[0]!;
    (copyLine as unknown as { stackId: string }).stackId = 'changed';
    expect(norm.kitchenV1!.session!.lines[0]!.stackId).toBe('stk_tray_1');

    // 非法 session 保留托盘栈但绝不兜底归到冰箱；counts 饱和、works 保留最近 30、非法 visit 清空
    const bad = defaultPhysicalInventory('c_bad');
    bad.stacks.push({ stackId: 'stk_orphan_tray', itemKind: 'pantry', sku: 'egg', quantity: 1, ownerId: 'c_bad', location: { kind: 'kitchen_tray', sessionId: 'ks_ghost' } });
    bad.hands.twoHandTool = { kind: 'tray', refId: 'ks_ghost', mapId: 'home' };
    bad.kitchenV1 = {
      v: 1,
      session: { id: 'ks_ghost', rev: 1, mode: 'guide', recipeKey: 'home:tomato_egg', phase: 'cooked', anchor: 'counter', lines: [], createdAt: 1 },
      counts: { 'home:tomato_egg': 1000005, 'home:bad': 1 },
      works: Array.from({ length: 32 }, (_, i) => ({ workId: `w_${i}`, recipeKey: 'home:tomato_egg', at: i, look: SAMPLE_LOOK })),
      visit: { id: 'v', npcId: 'leo', status: 'bad' as never, expiresAt: 1 },
    };
    const bn = normalizePhysicalInventory(bad, 'c_bad');
    expect(bn.stacks.find((s) => s.stackId === 'stk_orphan_tray')!.location).toEqual({ kind: 'kitchen_tray', sessionId: 'ks_ghost' });
    expect(bn.kitchenV1?.counts).toEqual({ 'home:tomato_egg': 999999 });
    expect(bn.kitchenV1?.works).toHaveLength(30);
    expect(bn.kitchenV1?.works[0]!.workId).toBe('w_2');
    expect(bn.kitchenV1?.visit).toBeNull();
    expect(bn.hands.twoHandTool).toBeNull(); // anchor=counter 与携带托盘不符

    // guide/solo 必须绑定合法 home key；create 可为 null；非法 mode/字段丢弃 session
    const badSession = defaultPhysicalInventory('c_bad2');
    badSession.kitchenV1 = {
      v: 1,
      session: { id: 'ks_2', rev: 1, mode: 'guide', recipeKey: null, phase: 'collect', anchor: 'fridge', lines: [], createdAt: 1 },
      counts: {}, works: [], visit: null,
    };
    expect(normalizePhysicalInventory(badSession, 'c_bad2').kitchenV1?.session).toBeNull();
    const createState = defaultPhysicalInventory('c_create');
    createState.kitchenV1 = {
      v: 1,
      session: { id: 'ks_3', rev: 1, mode: 'create', recipeKey: null, phase: 'collect', anchor: 'fridge', lines: [], createdAt: 1 },
      counts: {}, works: [], visit: null,
    };
    expect(normalizePhysicalInventory(createState, 'c_create').kitchenV1?.session?.recipeKey).toBeNull();

    // 成品阶段：lines 清空、outputId 与成品栈 dishLook 保留
    const cookedRaw = defaultPhysicalInventory('c_cooked');
    cookedRaw.stacks.push({
      stackId: 'stk_out', itemKind: 'treat', sku: 'steamed_rice', quantity: 1, ownerId: 'c_cooked',
      location: { kind: 'home_container', containerId: 'fridge' },
      dishLook: { workId: 'cmd_9', look: SAMPLE_LOOK },
    });
    cookedRaw.kitchenV1 = {
      v: 1,
      session: {
        id: 'ks_c', rev: 2, mode: 'guide', recipeKey: 'home:steamed_rice', phase: 'cooked', anchor: 'counter',
        lines: [{ stackId: 'stk_stale', origin: { kind: 'home_container', containerId: 'fridge' }, originalStackId: 'stk_orig' }],
        outputId: 'stk_out', createdAt: 10,
      },
      counts: { 'home:steamed_rice': 1 }, works: [], visit: null,
    };
    const normCooked = normalizePhysicalInventory(cookedRaw, 'c_cooked');
    expect(normCooked.kitchenV1?.session?.lines).toEqual([]);
    expect(normCooked.kitchenV1?.session?.outputId).toBe('stk_out');
    expect(normCooked.stacks.find((s) => s.stackId === 'stk_out')?.dishLook).toEqual({ workId: 'cmd_9', look: SAMPLE_LOOK });

    // dishLook 只允许 treat 新菜 quantity=1 且 workId 合法；无效时丢造型保留栈；look 字段钳制/缺省
    const lookBad = defaultPhysicalInventory('c_lookbad');
    lookBad.stacks.push(
      { stackId: 'stk_l1', itemKind: 'treat', sku: 'tomato_egg', quantity: 2, ownerId: 'c_lookbad', location: { kind: 'home_container', containerId: 'fridge' }, dishLook: { workId: 'w1', look: SAMPLE_LOOK } },
      { stackId: 'stk_l2', itemKind: 'pantry', sku: 'egg', quantity: 1, ownerId: 'c_lookbad', location: { kind: 'home_container', containerId: 'fridge' }, dishLook: { workId: 'w1', look: SAMPLE_LOOK } },
      { stackId: 'stk_l3', itemKind: 'treat', sku: 'pink_donut', quantity: 1, ownerId: 'c_lookbad', location: { kind: 'home_container', containerId: 'fridge' }, dishLook: { workId: 'w1', look: SAMPLE_LOOK } },
      { stackId: 'stk_l4', itemKind: 'treat', sku: 'tomato_egg', quantity: 1, ownerId: 'c_lookbad', location: { kind: 'home_container', containerId: 'fridge' }, dishLook: { workId: 'bad id!', look: SAMPLE_LOOK } },
    );
    const ln = normalizePhysicalInventory(lookBad, 'c_lookbad');
    for (const id of ['stk_l1', 'stk_l2', 'stk_l3', 'stk_l4']) {
      expect(ln.stacks.find((s) => s.stackId === id)!.dishLook, id).toBeUndefined();
    }
    const clampedRaw = defaultPhysicalInventory('c_clamp');
    clampedRaw.kitchenV1 = {
      v: 1,
      session: null,
      counts: {},
      works: [{
        workId: 'w_c', recipeKey: 'home:tomato_egg', at: 5,
        look: { plate: 9, pieces: 5, mix: 1, browning: 2, water: -1, points: [{ x: 105, y: -5 }, [40, 60]] } as unknown as DishLook,
      }],
      visit: null,
    };
    const clamped = normalizePhysicalInventory(clampedRaw, 'c_clamp');
    expect(clamped.kitchenV1?.works[0]!.look).toEqual({
      plate: 0, pieces: 4, mix: 1, browning: 0, water: 0, points: [{ x: 100, y: 0 }, { x: 40, y: 60 }],
    });

    // 双手托盘工具占用时，手上包安全回落衣柜，不丢包内容
    const conflictRaw = defaultPhysicalInventory('c_tc');
    const eqT = equipBagInState(conflictRaw, STARTER_TOTE_ID, 'right_hand');
    expect(eqT.ok).toBe(true);
    if (!eqT.ok) return;
    const cs = eqT.next;
    cs.kitchenV1 = {
      v: 1,
      session: { id: 'ks_conf', rev: 1, mode: 'guide', recipeKey: 'home:tomato_egg', phase: 'collect', anchor: 'hands', lines: [], createdAt: 1 },
      counts: {}, works: [], visit: null,
    };
    cs.hands.twoHandTool = { kind: 'tray', refId: 'ks_conf', mapId: 'home' };
    const cn = normalizePhysicalInventory(cs, 'c_tc');
    expect(cn.hands.twoHandTool).toEqual({ kind: 'tray', refId: 'ks_conf', mapId: 'home' });
    expect(cn.hands.left_hand).toBeNull();
    expect(cn.hands.right_hand).toBeNull();
    expect(cn.bags.find((b) => b.instanceId === STARTER_TOTE_ID)!.location).toEqual({ kind: 'home_storage', containerId: 'wardrobe' });
  });

  it('66 §6.1: 成品造型独立合并/转移保留/消费删栈，非厨房命令禁止触碰托盘与两手工具，手槽匹配修复', () => {
    let state = defaultPhysicalInventory('c_lookops');
    const eq = equipBagInState(state, STARTER_BACKPACK_ID, 'back');
    expect(eq.ok).toBe(true);
    if (!eq.ok) return;
    state = eq.next;
    const fridge = { kind: 'home_container' as const, containerId: 'fridge' as const };
    const lookA: DishLook = { plate: 0, pieces: 4, mix: 0, browning: 1, water: 0, points: [{ x: 1, y: 2 }] };
    const lookB: DishLook = { plate: 1, pieces: 6, mix: 1, browning: 0, water: 1, points: [{ x: 3, y: 4 }] };
    let idSeq = 1;
    const gen = () => `stk_gen_${idSeq++}`;

    // 不同作品禁止按 SKU 合并；成品造型栈也不与普通同 SKU 栈合并
    mergeOrAddStack(state, 'treat', 'tomato_egg', 1, 'c_lookops', fridge, gen, { dishLook: { workId: 'w_a', look: lookA } });
    mergeOrAddStack(state, 'treat', 'tomato_egg', 1, 'c_lookops', fridge, gen, { dishLook: { workId: 'w_b', look: lookB } });
    mergeOrAddStack(state, 'treat', 'tomato_egg', 1, 'c_lookops', fridge, gen);
    mergeOrAddStack(state, 'treat', 'tomato_egg', 1, 'c_lookops', fridge, gen);
    const treatsInFridge = state.stacks.filter((s) => s.itemKind === 'treat' && s.sku === 'tomato_egg');
    expect(treatsInFridge).toHaveLength(3);
    expect(state.stacks.filter((s) => s.dishLook).map((s) => s.dishLook!.workId).sort()).toEqual(['w_a', 'w_b']);
    expect(state.stacks.filter((s) => s.dishLook).every((s) => s.quantity === 1)).toBe(true);
    expect(state.stacks.find((s) => s.itemKind === 'treat' && s.sku === 'tomato_egg' && !s.dishLook)!.quantity).toBe(2);

    // 通用转移整份移动成品造型栈时保留 dishLook；成品不可拆分
    const stackA = state.stacks.find((s) => s.dishLook?.workId === 'w_a')!;
    const splitTrayPlan = planContainerTransfer(state, {
      source: fridge,
      target: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
      mode: 'quantity',
      selections: [{ stackId: stackA.stackId, quantity: 1 }],
    });
    expect(splitTrayPlan.items).toHaveLength(1);
    const preview = planContainerTransfer(state, {
      source: fridge,
      target: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
      mode: 'single',
      selections: [{ stackId: stackA.stackId, quantity: 1 }],
    });
    expect(preview.items).toHaveLength(1);
    const moved = commitContainerTransferPlan(
      state,
      {
        source: preview.source,
        target: preview.target,
        expectedRevision: preview.expectedRevision,
        items: preview.items.map((i) => ({ stackId: i.stackId, quantity: i.quantity })),
      },
      () => `stk_mv_${idSeq++}`,
    );
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    state = moved.next;
    const movedLook = state.stacks.find((s) => s.dishLook?.workId === 'w_a')!;
    expect(movedLook.location).toEqual({ kind: 'bag', bagId: STARTER_BACKPACK_ID });
    expect(movedLook.dishLook?.look).toEqual(lookA);
    expect(movedLook.quantity).toBe(1);
    expect(state.stacks.some((s) => s.stackId === stackA.stackId)).toBe(false);

    // 消费成品只删栈，不影响 kitchenV1.works 中的作品记录
    const workRecord = { workId: 'w_a', recipeKey: 'home:tomato_egg', at: 10, look: lookA };
    state.kitchenV1 = { v: 1, session: null, counts: { 'home:tomato_egg': 1 }, works: [workRecord], visit: null };
    const eaten = consumeItemInState(state, { stackId: movedLook.stackId, currentMapId: 'home' });
    expect(eaten.ok).toBe(true);
    if (eaten.ok) {
      expect(eaten.next.stacks.some((s) => s.dishLook?.workId === 'w_a')).toBe(false);
      expect(eaten.next.kitchenV1?.works).toEqual([workRecord]);
    }

    // 托盘保护：不能吃、卖、丢、叠包或迁移；inspect 仍允许
    const trayState = defaultPhysicalInventory('c_tray');
    trayState.stacks.push({
      stackId: 'stk_tray_egg', itemKind: 'pantry', sku: 'egg', quantity: 1, ownerId: 'c_tray',
      location: { kind: 'kitchen_tray', sessionId: 'ks_t' },
    });
    trayState.kitchenV1 = {
      v: 1,
      session: {
        id: 'ks_t', rev: 1, mode: 'guide', recipeKey: 'home:tomato_egg',
        phase: 'collect', anchor: 'fridge',
        lines: [{ stackId: 'stk_tray_egg', origin: { kind: 'home_container', containerId: 'fridge' }, originalStackId: 'stk_egg_old' }],
        createdAt: 1,
      },
      counts: {}, works: [], visit: null,
    };
    const eatTray = consumeItemInState(trayState, { stackId: 'stk_tray_egg', currentMapId: 'home' });
    expect(eatTray.ok).toBe(false);
    if (!eatTray.ok) expect(eatTray.code).toBe('KITCHEN_TRAY_LOCKED');
    for (const action of ['eat', 'drink', 'store', 'give', 'return', 'pick_up', 'put_down', 'discard'] as const) {
      const pre = checkItemActionPrecondition({
        action, state: trayState, currentMapId: 'home', ownerId: 'c_tray', actorId: 'c_tray',
        itemKind: 'pantry', sku: 'egg', stackId: 'stk_tray_egg',
        targetContainer: { kind: 'home_container', containerId: 'fridge' },
      });
      expect(pre.allowed, action).toBe(false);
      expect(pre.reasonCode, action).toBe('KITCHEN_TRAY_LOCKED');
    }
    expect(checkItemActionPrecondition({
      action: 'inspect', state: trayState, currentMapId: 'home', ownerId: 'c_tray', actorId: 'c_tray',
      itemKind: 'pantry', sku: 'egg', stackId: 'stk_tray_egg',
    }).allowed).toBe(true);
    const trayEp = { kind: 'kitchen_tray', sessionId: 'ks_t' } as unknown as ContainerEndpoint;
    expect(checkItemActionPrecondition({
      action: 'store', state: trayState, currentMapId: 'home', ownerId: 'c_tray', actorId: 'c_tray',
      itemKind: 'pantry', sku: 'egg', targetContainer: trayEp,
    })).toMatchObject({ allowed: false, reasonCode: 'KITCHEN_TRAY_LOCKED' });

    const trayPlan = planContainerTransfer(trayState, {
      source: trayEp,
      target: { kind: 'home_container', containerId: 'fridge' },
      mode: 'take_all',
    });
    expect(trayPlan.items).toEqual([]);
    expect(trayPlan.skipped).toHaveLength(1);
    expect(trayPlan.skipped[0]).toMatchObject({ stackId: 'stk_tray_egg', reasonCode: 'NOT_ACCEPTED' });
    const trayCommit = commitContainerTransferPlan(trayState, {
      source: { kind: 'home_container', containerId: 'fridge' },
      target: trayEp,
      expectedRevision: trayState.revision,
      items: [{ stackId: 'stk_tray_egg', quantity: 1 }],
    });
    expect(trayCommit.ok).toBe(false);
    if (!trayCommit.ok) expect(trayCommit.code).toBe('KITCHEN_TRAY_LOCKED');
    const fridgePlan = planContainerTransfer(trayState, {
      source: { kind: 'home_container', containerId: 'fridge' },
      target: { kind: 'bag', bagId: STARTER_TOTE_ID },
      mode: 'store_all',
    });
    expect(fridgePlan.items).toHaveLength(0);
    const tryMove = commitContainerTransferPlan(trayState, {
      source: { kind: 'home_container', containerId: 'fridge' },
      target: { kind: 'bag', bagId: STARTER_TOTE_ID },
      expectedRevision: trayState.revision,
      items: [{ stackId: 'stk_tray_egg', quantity: 1 }],
    });
    expect(tryMove.ok).toBe(false);

    // 双手工具占用时不写两份手引用
    const nextHands = handSlotsAfterSceneItemTransfer(
      {
        left_hand: { kind: 'stack', stackId: 'stk_x' },
        right_hand: null,
        twoHandTool: { kind: 'tray', refId: 'ks_t', mapId: 'home' },
      },
      [{ instanceId: 'ball', location: { kind: 'hand', actorId: 'player', slot: 'right' } }],
    );
    expect(nextHands).toEqual({
      left_hand: null,
      right_hand: null,
      twoHandTool: { kind: 'tray', refId: 'ks_t', mapId: 'home' },
    });

    // 手槽逻辑：匹配才计入；取走最后一件清手槽；错位不计数也不能消费；清掉悬挂旧引用
    const hs = defaultPhysicalInventory('c_hand');
    pushStack(hs, { stackId: 'stk_hand_apple', itemKind: 'pantry', sku: 'apple', quantity: 1, location: { kind: 'hand', slot: 'left_hand' } });
    hs.hands.left_hand = { kind: 'stack', stackId: 'stk_hand_apple' };
    expect(deriveCarriedItemCounts(hs, 'pantry')).toEqual({ apple: 1 });
    expect(lineOf(deriveRecipeShoppingList(hs, 'home:fruit_salad', undefined, 'c_hand')!, 'apple')).toMatchObject({ hands: 1, missing: 0 });
    const handEaten = consumeItemInState(hs, { stackId: 'stk_hand_apple', currentMapId: 'home' });
    expect(handEaten.ok).toBe(true);
    if (handEaten.ok) {
      expect(handEaten.next.hands.left_hand).toBeNull();
      expect(handEaten.next.stacks).toHaveLength(0);
    }
    const hsBad = defaultPhysicalInventory('c_hand2');
    pushStack(hsBad, { stackId: 'stk_hand_apple2', itemKind: 'pantry', sku: 'apple', quantity: 1, location: { kind: 'hand', slot: 'left_hand' } });
    expect(deriveCarriedItemCounts(hsBad, 'pantry')).toEqual({});
    const badEat = consumeItemInState(hsBad, { stackId: 'stk_hand_apple2', currentMapId: 'home' });
    expect(badEat.ok).toBe(false);
    if (!badEat.ok) expect(badEat.code).toBe('NOT_HELD');
    const staleRaw = defaultPhysicalInventory('c_hand3');
    staleRaw.hands.left_hand = { kind: 'stack', stackId: 'stk_ghost' };
    expect(normalizePhysicalInventory(staleRaw, 'c_hand3').hands.left_hand).toBeNull();
  });
});
