/**
 * 66 号 §2 / §5 / §6：手机食谱、21 道家常菜步骤图、28+1 SKU、免费自来水/付费面粉、
 * 四样板（番茄炒蛋、香蕉奶昔、白米饭、香肠松饼）、必经步骤作弊/重复/遗漏与合法顺序。
 *
 * 所有断言直接对照当前真实 API：
 * - shared/inventory/inventory.ts：SKU/菜品目录、来源筛选、购物清单、容器与库存规范化；
 * - shared/kitchen/kitchenRecipes.ts：KitchenStep 步骤规格（CookSpec 契约）、kitchenSteps/validKitchenSteps/kitchenTools/元信息；
 * - shared/kitchen/kitchen.ts：resolveKitchenSources/recommendKitchenSource/applyKitchenCommand。
 * 注意：当前代码没有导出名为 CookSpec 的独立符号，食谱/工序规格由 KitchenStep + KitchenRecipeMeta
 * 与其真实函数承载，本文件按实际 API 覆盖同等规格字段与行为。
 */
import { describe, expect, it } from 'vitest';
import {
  HOME_DISH_CATALOG,
  HOME_DISH_MAP,
  STARTER_BACKPACK_ID,
  STARTER_TOTE_ID,
  SUPERMARKET_SKU_CATALOG,
  SUPERMARKET_SKU_MAP,
  defaultPhysicalInventory,
  defaultKitchenState,
  deriveRecipeShoppingList,
  equipBagInState,
  formatSkuQuantityEn,
  isHomeDishKey,
  kitchenSourceStacks,
  normalizePhysicalInventory,
  resolveSupermarketSku,
  type DishLook,
  type InventoryStack,
  type PhysicalInventoryState,
  type StackLocation,
} from '../../../../shared/inventory/inventory';
import {
  KITCHEN_ACTIONS,
  KITCHEN_DISH_IDS,
  KITCHEN_STATIONS,
  kitchenCategory,
  kitchenRecipeMeta,
  kitchenSteps,
  kitchenTools,
  validKitchenSteps,
  type KitchenStep,
} from '../../../../shared/kitchen/kitchenRecipes';
import {
  applyKitchenCommand,
  recommendKitchenSource,
  resolveKitchenSources,
  type KitchenCommandContext,
  type KitchenCommandResult,
} from '../../../../shared/kitchen/kitchen';
import type {
  CookRecipeCommandPayload,
  EconomyCommandPayload,
  KitchenDeliverCommandPayload,
  KitchenDeliverDest,
  KitchenMoveCommandPayload,
  KitchenTakeCommandPayload,
} from '../../../../shared/protocol';

const CHAR = 'c_kitchen66';
const OTHER = 'c_other66';
const ACCESS = 'visit_home_66';
const NOW = 1766300000000;
const FRIDGE: StackLocation = { kind: 'home_container', containerId: 'fridge' };
const PANTRY: StackLocation = { kind: 'home_container', containerId: 'pantry_cabinet' };

const OLD_28_SKUS = [
  'apple', 'carrot', 'tomato', 'strawberry', 'banana', 'egg', 'sausage', 'chicken',
  'fish', 'shrimp', 'dried_fish', 'milk', 'cheese', 'orange_juice', 'pear', 'grape',
  'cucumber', 'potato', 'broccoli', 'pork', 'beef', 'salmon', 'crab', 'yogurt',
  'bottled_water', 'bread', 'rice', 'noodles',
];
const ALL_29_SKUS = [...OLD_28_SKUS, 'flour'];
const ALL_21_DISHES = [
  'tomato_egg', 'fruit_salad', 'banana_milkshake', 'carrot_soup', 'pet_fish_feast',
  'sausage_pancake', 'crispy_chicken', 'seafood_noodles', 'pear_grape_salad',
  'cucumber_salad', 'potato_broccoli_soup', 'pork_rice', 'beef_noodles',
  'salmon_broccoli', 'crab_rice', 'yogurt_fruit_bowl', 'bread_cheese_sandwich',
  'steamed_rice', 'berry_banana_shake', 'egg_cheese_sandwich', 'carrot_egg_rice',
];
const WATER_FREE_DISHES = [
  'carrot_soup', 'seafood_noodles', 'potato_broccoli_soup', 'pork_rice',
  'beef_noodles', 'salmon_broccoli', 'crab_rice', 'steamed_rice', 'carrot_egg_rice',
];
const CREATION_DISHES = ['berry_banana_shake', 'egg_cheese_sandwich', 'carrot_egg_rice'];
const BRANCH_DISHES = [
  'tomato_egg', 'sausage_pancake', 'seafood_noodles', 'potato_broccoli_soup',
  'pork_rice', 'crab_rice', 'berry_banana_shake', 'egg_cheese_sandwich', 'carrot_egg_rice',
];
const EXPECTED_LOOPS: Record<string, Record<string, number>> = {
  seafood_noodles: { knead: 3 },
  pork_rice: { rinse: 2 },
  crab_rice: { rinse: 2 },
  steamed_rice: { rinse: 2 },
  carrot_egg_rice: { rinse: 2 },
};

interface ExpectedDishSpec {
  readonly ingredients: Record<string, number>;
  readonly freeWater: boolean;
  readonly sizeUnits: 1 | 2;
  readonly catalogCategory: 'home' | 'drink' | 'pet';
  readonly category: 'breakfast' | 'meals' | 'drinks' | 'pet' | 'creation';
  readonly mealCategory: 'breakfast' | 'meals' | 'drinks' | 'pet';
  readonly isCreation: boolean;
  readonly petFavorite?: boolean;
  readonly petSpecies?: readonly ('cat' | 'rabbit' | 'dog' | 'duck')[];
}

const EXPECTED_DISH_SPECS: Record<string, ExpectedDishSpec> = {
  tomato_egg: { ingredients: { tomato: 1, egg: 1 }, freeWater: false, sizeUnits: 1, catalogCategory: 'home', category: 'meals', mealCategory: 'meals', isCreation: false },
  fruit_salad: { ingredients: { apple: 1, strawberry: 1 }, freeWater: false, sizeUnits: 1, catalogCategory: 'home', category: 'breakfast', mealCategory: 'breakfast', isCreation: false },
  banana_milkshake: { ingredients: { banana: 1, milk: 1 }, freeWater: false, sizeUnits: 1, catalogCategory: 'drink', category: 'drinks', mealCategory: 'drinks', isCreation: false },
  carrot_soup: { ingredients: { carrot: 1 }, freeWater: true, sizeUnits: 1, catalogCategory: 'home', category: 'meals', mealCategory: 'meals', isCreation: false },
  pet_fish_feast: { ingredients: { dried_fish: 1 }, freeWater: false, sizeUnits: 1, catalogCategory: 'pet', category: 'pet', mealCategory: 'pet', isCreation: false, petFavorite: true, petSpecies: ['cat', 'dog', 'duck'] },
  sausage_pancake: { ingredients: { sausage: 1, egg: 1, flour: 1 }, freeWater: false, sizeUnits: 1, catalogCategory: 'home', category: 'breakfast', mealCategory: 'breakfast', isCreation: false },
  crispy_chicken: { ingredients: { chicken: 1, cheese: 1 }, freeWater: false, sizeUnits: 2, catalogCategory: 'home', category: 'meals', mealCategory: 'meals', isCreation: false },
  seafood_noodles: { ingredients: { shrimp: 1, fish: 1, flour: 1 }, freeWater: true, sizeUnits: 2, catalogCategory: 'home', category: 'meals', mealCategory: 'meals', isCreation: false, petFavorite: true, petSpecies: ['cat', 'dog'] },
  pear_grape_salad: { ingredients: { pear: 1, grape: 1 }, freeWater: false, sizeUnits: 1, catalogCategory: 'home', category: 'breakfast', mealCategory: 'breakfast', isCreation: false },
  cucumber_salad: { ingredients: { cucumber: 1 }, freeWater: false, sizeUnits: 1, catalogCategory: 'home', category: 'meals', mealCategory: 'meals', isCreation: false },
  potato_broccoli_soup: { ingredients: { potato: 1, broccoli: 1 }, freeWater: true, sizeUnits: 1, catalogCategory: 'home', category: 'meals', mealCategory: 'meals', isCreation: false },
  pork_rice: { ingredients: { pork: 1, rice: 1 }, freeWater: true, sizeUnits: 2, catalogCategory: 'home', category: 'meals', mealCategory: 'meals', isCreation: false },
  beef_noodles: { ingredients: { beef: 1, noodles: 1 }, freeWater: true, sizeUnits: 2, catalogCategory: 'home', category: 'meals', mealCategory: 'meals', isCreation: false },
  salmon_broccoli: { ingredients: { salmon: 1, broccoli: 1 }, freeWater: true, sizeUnits: 2, catalogCategory: 'home', category: 'meals', mealCategory: 'meals', isCreation: false, petFavorite: true, petSpecies: ['cat', 'dog'] },
  crab_rice: { ingredients: { crab: 1, rice: 1 }, freeWater: true, sizeUnits: 2, catalogCategory: 'home', category: 'meals', mealCategory: 'meals', isCreation: false },
  yogurt_fruit_bowl: { ingredients: { yogurt: 1, grape: 1 }, freeWater: false, sizeUnits: 1, catalogCategory: 'home', category: 'breakfast', mealCategory: 'breakfast', isCreation: false },
  bread_cheese_sandwich: { ingredients: { bread: 1, cheese: 1 }, freeWater: false, sizeUnits: 1, catalogCategory: 'home', category: 'breakfast', mealCategory: 'breakfast', isCreation: false },
  steamed_rice: { ingredients: { rice: 1 }, freeWater: true, sizeUnits: 1, catalogCategory: 'home', category: 'meals', mealCategory: 'meals', isCreation: false },
  berry_banana_shake: { ingredients: { strawberry: 1, banana: 1, milk: 1 }, freeWater: false, sizeUnits: 1, catalogCategory: 'drink', category: 'creation', mealCategory: 'drinks', isCreation: true },
  egg_cheese_sandwich: { ingredients: { bread: 1, cheese: 1, egg: 1 }, freeWater: false, sizeUnits: 2, catalogCategory: 'home', category: 'creation', mealCategory: 'breakfast', isCreation: true },
  carrot_egg_rice: { ingredients: { carrot: 1, egg: 1, rice: 1 }, freeWater: true, sizeUnits: 2, catalogCategory: 'home', category: 'creation', mealCategory: 'meals', isCreation: true },
};

const SAMPLE_LOOKS: Record<string, DishLook> = {
  tomato_egg: { plate: 2, pieces: 6, mix: 1, browning: 0, water: 0, points: [{ x: 20, y: 30 }, { x: 70, y: 60 }] },
  banana_milkshake: { plate: 1, pieces: 4, mix: 1, browning: 0, water: 0, points: [] },
  steamed_rice: { plate: 0, pieces: 4, mix: 0, browning: 0, water: 1, points: [{ x: 50, y: 50 }] },
  sausage_pancake: { plate: 2, pieces: 4, mix: 0, browning: 1, water: 0, points: [{ x: 10, y: 10 }, { x: 50, y: 50 }, { x: 90, y: 90 }] },
};
const SAMPLE_DESTS: Record<string, KitchenDeliverDest> = {
  tomato_egg: { kind: 'home_container', containerId: 'fridge' },
  banana_milkshake: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
  steamed_rice: { kind: 'home_container', containerId: 'dining_table' },
  sausage_pancake: { kind: 'home_container', containerId: 'fridge' },
};

// ───────────────────── 测试辅助 ─────────────────────

type OkResult = Extract<KitchenCommandResult, { ok: true }>;

function ctxOf(commandId: string, newId: string, now = NOW): KitchenCommandContext {
  return { characterId: CHAR, commandId, newId, now };
}

function okOf(res: KitchenCommandResult): OkResult {
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`expected ok but got ${res.code}`);
  return res;
}

function failCode(
  state: PhysicalInventoryState,
  command: EconomyCommandPayload,
  expectedCode: string,
  opts: Partial<KitchenCommandContext> = {},
): void {
  const before = JSON.stringify(state);
  const res = applyKitchenCommand(state, command, { ...ctxOf('cmd_fail', 'id_fail'), ...opts });
  expect(res.ok, expectedCode).toBe(false);
  if (!res.ok) expect(res.code).toBe(expectedCode);
  expect('state' in res).toBe(false);
  expect(JSON.stringify(state)).toBe(before);
}

function addStack(
  state: PhysicalInventoryState,
  stackId: string,
  sku: string,
  quantity = 1,
  location: StackLocation = FRIDGE,
  ownerId = CHAR,
  itemKind: 'pantry' | 'treat' = 'pantry',
): void {
  const stack: InventoryStack = { stackId, itemKind, sku, quantity, ownerId, location };
  state.stacks.push(stack);
}

function storageOf(sku: string): StackLocation {
  const def = SUPERMARKET_SKU_MAP.get(sku);
  if (!def) throw new Error(`unknown sku ${sku}`);
  return { kind: 'home_container', containerId: def.storageTarget };
}

function stateWithIngredients(dishId: string): PhysicalInventoryState {
  const dish = HOME_DISH_MAP.get(dishId);
  if (!dish) throw new Error(`unknown dish ${dishId}`);
  const state = defaultPhysicalInventory(CHAR);
  for (const sku of Object.keys(dish.ingredients)) {
    addStack(state, `stk_${sku}`, sku, 1, storageOf(sku));
  }
  return state;
}

interface TakeFlow {
  readonly state: PhysicalInventoryState;
  readonly sessionId: string;
  readonly rev: number;
  readonly sourceIds: readonly string[];
  readonly trayStackIds: readonly string[];
  readonly takes: readonly OkResult[];
}

interface PreparedFlow extends TakeFlow {
  readonly hands: OkResult;
  readonly counter: OkResult;
}

function takeIngredients(
  initial: PhysicalInventoryState,
  dishId: string,
  sessionId: string,
  opts: { readonly sourceIds?: readonly string[] } = {},
): TakeFlow {
  const dish = HOME_DISH_MAP.get(dishId);
  if (!dish) throw new Error(`unknown dish ${dishId}`);
  const sourceIds = opts.sourceIds ?? Object.keys(dish.ingredients).map((sku) => `stk_${sku}`);
  let state = initial;
  let rev = 0;
  const takes: OkResult[] = [];
  const trayStackIds: string[] = [];
  sourceIds.forEach((sourceStackId, index) => {
    const sourceBefore = state.stacks.find((s) => s.stackId === sourceStackId);
    expect(sourceBefore, `${dishId} source ${sourceStackId}`).toBeDefined();
    const cmd: KitchenTakeCommandPayload = {
      kind: 'kitchen_take',
      accessId: ACCESS,
      sourceStackId,
      mode: 'guide',
      recipeKey: dish.key,
      ...(index === 0 ? {} : { sessionId, rev }),
    };
    const res = okOf(
      applyKitchenCommand(
        state,
        cmd,
        ctxOf(`cmd_take_${dishId}_${index}`, index === 0 ? sessionId : `tray_${dishId}_${index}_id`),
      ),
    );
    takes.push(res);
    expect(res.detail).toMatchObject({
      sessionId,
      rev: index + 1,
      mode: 'guide',
      recipeKey: dish.key,
      phase: 'collect',
      anchor: 'fridge',
    });
    const trayStackId = String(res.detail.trayStackId);
    trayStackIds.push(trayStackId);
    rev = Number(res.detail.rev);
    expect(rev).toBe(index + 1);
    state = res.state;
    const trayStack = state.stacks.find((s) => s.stackId === trayStackId);
    expect(trayStack, `${dishId} tray stack ${trayStackId}`).toMatchObject({
      stackId: trayStackId,
      itemKind: 'pantry',
      quantity: 1,
      ownerId: CHAR,
      location: { kind: 'kitchen_tray', sessionId },
    });
    const session = state.kitchenV1?.session;
    expect(session, `${dishId} session after take ${index}`).not.toBeNull();
    expect(session?.id).toBe(sessionId);
    expect(session?.lines).toHaveLength(index + 1);
    const line = session!.lines[index]!;
    expect(line.stackId).toBe(trayStackId);
    expect(line.originalStackId).toBe(sourceStackId);
    const sourceLocation = sourceBefore?.location;
    if (sourceLocation?.kind === 'home_container') {
      expect(line.origin).toEqual({
        kind: 'home_container',
        containerId: sourceLocation.containerId,
      });
    }
    if (sourceBefore && sourceBefore.quantity > 1) {
      expect(state.stacks.find((s) => s.stackId === sourceStackId)).toMatchObject({
        quantity: sourceBefore.quantity - 1,
        location: sourceBefore.location,
      });
    }
  });
  return { state, sessionId, rev, sourceIds, trayStackIds, takes };
}

function moveTrayToPrepared(flow: TakeFlow, dishId: string): PreparedFlow {
  const dish = HOME_DISH_MAP.get(dishId);
  if (!dish) throw new Error(`unknown dish ${dishId}`);
  const handsCmd: KitchenMoveCommandPayload = {
    kind: 'kitchen_move',
    accessId: ACCESS,
    sessionId: flow.sessionId,
    rev: flow.rev,
    to: 'hands',
  };
  const hands = okOf(
    applyKitchenCommand(flow.state, handsCmd, ctxOf(`cmd_hands_${dishId}`, `unused_hands_${dishId}`)),
  );
  expect(hands.detail).toMatchObject({
    sessionId: flow.sessionId,
    rev: flow.rev + 1,
    anchor: 'hands',
    phase: 'collect',
    recipeKey: dish.key,
  });
  let state = hands.state;
  expect(state.hands).toEqual({
    left_hand: null,
    right_hand: null,
    twoHandTool: { kind: 'tray', refId: flow.sessionId, mapId: 'home' },
  });
  const counterCmd: KitchenMoveCommandPayload = {
    kind: 'kitchen_move',
    accessId: ACCESS,
    sessionId: flow.sessionId,
    rev: Number(hands.detail.rev),
    to: 'counter',
    recipeKey: dish.key,
  };
  const counter = okOf(
    applyKitchenCommand(state, counterCmd, ctxOf(`cmd_counter_${dishId}`, `unused_counter_${dishId}`)),
  );
  expect(counter.detail).toMatchObject({
    sessionId: flow.sessionId,
    rev: flow.rev + 2,
    anchor: 'counter',
    phase: 'prepared',
    recipeKey: dish.key,
  });
  state = counter.state;
  expect(state.hands).toEqual({ left_hand: null, right_hand: null, twoHandTool: null });
  expect(state.kitchenV1?.session).toMatchObject({
    id: flow.sessionId,
    rev: flow.rev + 2,
    phase: 'prepared',
    anchor: 'counter',
    recipeKey: dish.key,
  });
  return { ...flow, state, rev: flow.rev + 2, hands, counter };
}

function alternateOrder(steps: readonly KitchenStep[], pickLast: boolean): string[] {
  const remaining = new Set(steps.map((s) => s.id));
  const done = new Set<string>();
  const out: string[] = [];
  while (remaining.size > 0) {
    const ready = steps.filter((s) => remaining.has(s.id) && s.requires.every((r) => done.has(r)));
    if (ready.length === 0) throw new Error('step graph contains a cycle');
    const chosen = pickLast ? ready[ready.length - 1]! : ready[0]!;
    out.push(chosen.id);
    done.add(chosen.id);
    remaining.delete(chosen.id);
  }
  return out;
}

function lineOf(list: NonNullable<ReturnType<typeof deriveRecipeShoppingList>>, sku: string) {
  const line = list.lines.find((l) => l.sku === sku);
  if (!line) throw new Error(`missing shopping line ${sku}`);
  return line;
}

// ───────────────────── 商品目录：28+1 SKU、免费水与付费面粉 ─────────────────────

describe('66 号 §2.1 商品目录：28 原有 + 1 面粉、免费仅自来水', () => {
  it('29 个 SKU 顺序/唯一性稳定，第 29 种面粉字段、价格、货架归属严格按方案', () => {
    expect(SUPERMARKET_SKU_CATALOG).toHaveLength(29);
    expect(SUPERMARKET_SKU_CATALOG.map((s) => s.id)).toEqual(ALL_29_SKUS);
    expect(SUPERMARKET_SKU_MAP.size).toBe(29);
    expect(new Set(SUPERMARKET_SKU_CATALOG.map((s) => s.assetId)).size).toBe(29);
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
    for (const sku of SUPERMARKET_SKU_CATALOG) {
      expect(SUPERMARKET_SKU_MAP.get(sku.id), sku.id).toBe(sku);
      expect(sku.price, sku.id).toBeGreaterThan(0);
      expect(Number.isInteger(sku.price), sku.id).toBe(true);
      expect(sku.en.trim().length, sku.id).toBeGreaterThan(0);
      expect(sku.zh.trim().length, sku.id).toBeGreaterThan(0);
      expect(sku.icon.trim().length, sku.id).toBeGreaterThan(0);
      expect(sku.assetId, sku.id).toBe(`sku.${sku.id}`);
      expect([1, 2, 3]).toContain(sku.sizeUnits);
      expect(['fridge', 'pantry_cabinet']).toContain(sku.storageTarget);
      expect(sku.tags.length, sku.id).toBeGreaterThan(0);
      expect(sku.deliveryKind, sku.id).toBe('portable');
    }
    expect(SUPERMARKET_SKU_MAP.get('flour')?.readyToEat).toBe(false);
    expect(SUPERMARKET_SKU_MAP.get('flour')?.petEdible).toBeUndefined();
    expect(SUPERMARKET_SKU_MAP.get('flour')?.isDrink).toBeUndefined();
    expect(SUPERMARKET_SKU_MAP.get('flour')?.tags).toEqual(['food', 'dry_food', 'cook_ingredient']);
    // 付费面粉低于面条 4 币；瓶装水仍为独立付费即饮品
    expect(SUPERMARKET_SKU_MAP.get('flour')!.price).toBeLessThan(SUPERMARKET_SKU_MAP.get('noodles')!.price);
    expect(SUPERMARKET_SKU_MAP.get('bottled_water')!.price).toBe(2);
    expect(SUPERMARKET_SKU_MAP.get('bottled_water')!.readyToEat).toBe(true);
    expect(resolveSupermarketSku('flour')).toBe(SUPERMARKET_SKU_MAP.get('flour'));
    expect(resolveSupermarketSku('water')).toBe(SUPERMARKET_SKU_MAP.get('bottled_water'));
    expect(resolveSupermarketSku('staple:water')).toBeUndefined();
    expect(resolveSupermarketSku('staple:flour')).toBeUndefined();
    expect(formatSkuQuantityEn('flour', 1)).toBe('one bag of flour');
    expect(formatSkuQuantityEn('flour', 2)).toBe('two bags of flour');
    expect(formatSkuQuantityEn('bottled_water', 1)).toBe('one bottle of water');
  });

  it('21 道菜目录与旧 ID 稳定，免费仅 9 道 Water 菜；松饼/海鲜面改用付费面粉且成本 10/19', () => {
    expect(HOME_DISH_CATALOG).toHaveLength(21);
    expect(HOME_DISH_CATALOG.map((d) => d.id)).toEqual(ALL_21_DISHES);
    expect(KITCHEN_DISH_IDS).toEqual(ALL_21_DISHES);
    expect(HOME_DISH_MAP.size).toBe(21);
    expect(HOME_DISH_CATALOG.filter((d) => (d.freeStaples ?? []).includes('water')).map((d) => d.id)).toEqual(WATER_FREE_DISHES);
    expect(HOME_DISH_CATALOG.filter((d) => EXPECTED_DISH_SPECS[d.id]?.isCreation).map((d) => d.id)).toEqual(CREATION_DISHES);
    const usedInRecipes = new Set<string>();
    for (const dish of HOME_DISH_CATALOG) {
      const expected = EXPECTED_DISH_SPECS[dish.id];
      expect(expected, dish.id).toBeDefined();
      expect(HOME_DISH_MAP.get(dish.id), dish.id).toBe(dish);
      expect(dish.key, dish.id).toBe(`home:${dish.id}`);
      expect(isHomeDishKey(dish.key), dish.id).toBe(true);
      expect(dish.assetId, dish.id).toBe(`dish.${dish.id}`);
      expect(dish.ingredients, dish.id).toEqual(expected.ingredients);
      expect(dish.sizeUnits, dish.id).toBe(expected.sizeUnits);
      expect(dish.category, dish.id).toBe(expected.catalogCategory);
      expect(dish.petFavorite, dish.id).toBe(expected.petFavorite);
      expect(dish.petSpecies, dish.id).toEqual(expected.petSpecies);
      expect(dish.en.trim().length, dish.id).toBeGreaterThan(0);
      expect(dish.zh.trim().length, dish.id).toBeGreaterThan(0);
      expect(dish.icon.trim().length, dish.id).toBeGreaterThan(0);
      expect(dish.steps, dish.id).toHaveLength(3);
      expect(dish.stepsZh, dish.id).toHaveLength(3);
      for (const legacy of dish.steps) expect(legacy.trim().length, dish.id).toBeGreaterThan(0);
      for (const legacy of dish.stepsZh) expect(legacy.trim().length, dish.id).toBeGreaterThan(0);
      if (expected.freeWater) expect(dish.freeStaples, dish.id).toEqual(['water']);
      else expect(dish.freeStaples, dish.id).toBeUndefined();
      expect((dish.freeStaples ?? []).every((s) => s === 'water'), dish.id).toBe(true);
      for (const sku of Object.keys(dish.ingredients)) {
        expect(SUPERMARKET_SKU_MAP.has(sku), `${dish.id}:${sku}`).toBe(true);
        expect(SUPERMARKET_SKU_MAP.get(sku)!.tags, `${dish.id}:${sku}`).toContain('cook_ingredient');
        usedInRecipes.add(sku);
      }
    }
    for (const sku of SUPERMARKET_SKU_CATALOG) {
      expect(sku.readyToEat || usedInRecipes.has(sku.id), sku.id).toBe(true);
    }
    // 面粉没有免费分支，只在两道原菜中作为付费原料出现各 1 份
    expect(HOME_DISH_CATALOG.filter((d) => 'flour' in d.ingredients).map((d) => d.id).sort()).toEqual(['sausage_pancake', 'seafood_noodles']);
    for (const dish of HOME_DISH_CATALOG) {
      expect('staple:water' in dish.ingredients, dish.id).toBe(false);
      expect('staple:flour' in dish.ingredients, dish.id).toBe(false);
      expect('bottled_water' in dish.ingredients, dish.id).toBe(false);
    }
    const pancake = HOME_DISH_MAP.get('sausage_pancake')!;
    expect(pancake.ingredients).toEqual({ sausage: 1, egg: 1, flour: 1 });
    expect(pancake.freeStaples).toBeUndefined();
    const noodles = HOME_DISH_MAP.get('seafood_noodles')!;
    expect(noodles.ingredients).toEqual({ shrimp: 1, fish: 1, flour: 1 });
    expect(noodles.freeStaples).toEqual(['water']);
    const priceOf = (id: string) => SUPERMARKET_SKU_MAP.get(id)!.price;
    expect(Object.entries(pancake.ingredients).reduce((sum, [id, qty]) => sum + priceOf(id) * qty, 0)).toBe(10);
    expect(Object.entries(noodles.ingredients).reduce((sum, [id, qty]) => sum + priceOf(id) * qty, 0)).toBe(19);
    expect(isHomeDishKey('home:tomato_egg')).toBe(true);
    expect(isHomeDishKey('tomato_egg')).toBe(false);
    expect(isHomeDishKey('home:not_real')).toBe(false);
    expect(isHomeDishKey('bakery:donut')).toBe(false);
  });

  it('新角色与伪堆栈：不赠送面粉，staple:flour/staple:water 规范化丢弃且不能取料', () => {
    expect(defaultPhysicalInventory(CHAR).stacks.some((s) => s.sku === 'flour')).toBe(false);
    expect(defaultKitchenState()).toEqual({ v: 1, session: null, counts: {}, works: [], visit: null });

    const fake = defaultPhysicalInventory(CHAR);
    addStack(fake, 'stk_fake_flour', 'staple:flour', 1, FRIDGE);
    addStack(fake, 'stk_fake_water', 'staple:water', 1, FRIDGE);
    expect(kitchenSourceStacks(fake, CHAR)).toEqual([]);
    expect(lineOf(deriveRecipeShoppingList(fake, 'home:sausage_pancake', undefined, CHAR)!, 'flour')).toMatchObject({
      need: 1, missing: 1, buy: 1, pick: 0, pay: 0,
    });
    const resolved = resolveKitchenSources(fake, CHAR, 'home:sausage_pancake')!;
    expect(resolved.totalMissing).toBe(3);
    expect(resolved.lines.find((l) => l.sku === 'flour')).toMatchObject({ missing: 1, buy: 1, owned: 0 });
    failCode(
      fake,
      { kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_fake_flour', mode: 'guide', recipeKey: 'home:sausage_pancake' },
      'WRONG_SOURCE',
      { commandId: 'cmd_fake_take', newId: 'ks_fake' },
    );
    const normalized = normalizePhysicalInventory(fake, CHAR);
    expect(normalized.stacks.some((s) => s.sku === 'staple:flour' || s.sku === 'staple:water')).toBe(false);
  });
});

// ───────────────────── CookSpec：21 道菜步骤图与四样板 ─────────────────────

describe('66 号 §5 CookSpec：21 道菜 KitchenStep 步骤规格与四样板', () => {
  it('21 道菜步骤图完整：ID 格式、动作/工位/工具/双语朗读、依赖拓扑、无孤点、原料恰好引入一次、循环与装盘', () => {
    expect(SUPERMARKET_SKU_MAP.size).toBe(29);
    for (const dishId of KITCHEN_DISH_IDS) {
      const dish = HOME_DISH_MAP.get(dishId);
      expect(dish, dishId).toBeDefined();
      if (!dish) continue;
      const expected = EXPECTED_DISH_SPECS[dishId]!;
      const steps = kitchenSteps(dishId);
      expect(steps, dishId).toEqual(kitchenSteps(dish.key));
      expect(steps.length, dishId).toBeGreaterThan(0);
      const ids = steps.map((s) => s.id);
      expect(new Set(ids).size, dishId).toBe(ids.length);
      const indexById = new Map(steps.map((s, i) => [s.id, i]));

      steps.forEach((step, index) => {
        const label = `${dishId}:${step.id}`;
        expect(step.id, label).toBe(`${dishId}/${String(index + 1).padStart(2, '0')}/${step.loop?.index ?? 0}`);
        expect(KITCHEN_ACTIONS as readonly string[], label).toContain(step.action);
        expect(KITCHEN_STATIONS as readonly string[], label).toContain(step.station);
        for (const field of ['tool', 'object', 'target', 'en', 'zh', 'enAlt', 'zhAlt', 'variant'] as const) {
          expect(step[field]?.trim().length ?? 0, `${label}.${field}`).toBeGreaterThan(0);
        }
        expect(['prep', 'mix', 'heat', 'plate'], label).toContain(step.phase);
        expect(step.en, label).toMatch(/[.!]$/);
        expect(step.enAlt, label).toMatch(/^Let's .+[.!]$/);
        expect(step.zh, label).toMatch(/[。！]$/);
        expect(step.zhAlt, label).toMatch(/^一起.*[。！]$/);
        if (step.durationMs !== undefined) {
          expect(Number.isFinite(step.durationMs) && step.durationMs > 0, `${label}.durationMs`).toBe(true);
        }
        expect(new Set(step.requires).size, `${label}.requires`).toBe(step.requires.length);
        for (const dep of step.requires) {
          expect(indexById.has(dep), `${label} requires ${dep}`).toBe(true);
          expect(indexById.get(dep)!, `${label} dep index`).toBeLessThan(index);
        }
        if (step.look) {
          if (step.look.plate !== undefined) expect([0, 1, 2], label).toContain(step.look.plate);
          if (step.look.pieces !== undefined) expect([4, 6], label).toContain(step.look.pieces);
          for (const key of ['mix', 'browning', 'water'] as const) {
            if (step.look[key] !== undefined) expect([0, 1], `${label}.${key}`).toContain(step.look[key]);
          }
          if (step.look.points) {
            expect(step.look.points.length, `${label}.points`).toBeGreaterThanOrEqual(1);
            expect(step.look.points.length, `${label}.points`).toBeLessThanOrEqual(6);
            for (const p of step.look.points) {
              expect(Number.isSafeInteger(p.x) && p.x >= 0 && p.x <= 100, `${label}.point.x`).toBe(true);
              expect(Number.isSafeInteger(p.y) && p.y >= 0 && p.y <= 100, `${label}.point.y`).toBe(true);
            }
          }
        }
        if (step.materialFrom !== undefined) expect(step.materialFrom.trim().length, `${label}.materialFrom`).toBeGreaterThan(0);
        if (step.materialTo !== undefined) expect(step.materialTo.trim().length, `${label}.materialTo`).toBeGreaterThan(0);
        if (step.branch !== undefined) expect(step.branch.trim().length, `${label}.branch`).toBeGreaterThan(0);
        if (step.introduces !== undefined) {
          expect(step.action, `${label}.introduces`).toBe('take');
          expect(SUPERMARKET_SKU_MAP.has(step.introduces), `${label}.introduces`).toBe(true);
          expect(dish.ingredients[step.introduces], `${label}.introduces`).toBeGreaterThan(0);
          expect(step.introduces === 'water' || step.introduces.startsWith('staple:'), `${label}.introduces`).toBe(false);
        }
      });

      // 收尾固定装盘与目的地确认
      const last = steps[steps.length - 1]!;
      expect(last.station, dishId).toBe('plate');
      expect(last.action, dishId).toBe('place');
      expect(last.target, dishId).toBe('servingPlate');
      expect(last.variant, dishId).toContain('destination=serve|chill|pack');
      expect(last.variant, dishId).toContain('plate:0-2');

      // 无孤点：每个节点都可沿 requires 到达最后装盘
      const reaching = new Set<string>([last.id]);
      const stack = [last.id];
      while (stack.length > 0) {
        const current = steps[indexById.get(stack.pop()!)!]!;
        for (const dep of current.requires) {
          if (!reaching.has(dep)) {
            reaching.add(dep);
            stack.push(dep);
          }
        }
      }
      expect(reaching.size, dishId).toBe(steps.length);

      // 每种付费原料恰好由一次 take 引入；免费自来水不引入库存
      const introduced = steps.filter((s) => s.introduces !== undefined).map((s) => s.introduces!);
      expect(introduced.slice().sort(), dishId).toEqual(Object.keys(dish.ingredients).sort());
      expect(new Set(introduced).size, dishId).toBe(introduced.length);
      expect(introduced).not.toContain('water');
      expect(introduced).not.toContain('staple:water');

      // 循环组完整：每 key 的各迭代 1..count 至少出现一次，count 一致
      const loops = new Map<string, { count: number; indices: Set<number> }>();
      for (const step of steps) {
        if (!step.loop) continue;
        const group = loops.get(step.loop.key) ?? { count: step.loop.count, indices: new Set<number>() };
        expect(group.count, `${dishId}:${step.loop.key}`).toBe(step.loop.count);
        expect(step.loop.count, `${dishId}:${step.loop.key}`).toBeGreaterThanOrEqual(2);
        expect(step.loop.index, `${dishId}:${step.loop.key}`).toBeGreaterThanOrEqual(1);
        expect(step.loop.index, `${dishId}:${step.loop.key}`).toBeLessThanOrEqual(step.loop.count);
        group.indices.add(step.loop.index);
        loops.set(step.loop.key, group);
      }
      const expectedLoops = EXPECTED_LOOPS[dishId] ?? {};
      expect(Object.fromEntries([...loops.entries()].map(([key, group]) => [key, group.count])), dishId).toEqual(expectedLoops);
      for (const [key, group] of loops) {
        expect([...group.indices].sort((a, b) => a - b), `${dishId}:${key}`).toEqual(
          Array.from({ length: group.count }, (_, i) => i + 1),
        );
      }

      // 工具按首次使用顺序去重且不含 hand
      const tools = kitchenTools(dishId);
      expect(tools, dishId).not.toContain('hand');
      expect(new Set(tools).size, dishId).toBe(tools.length);
      const expectedTools: string[] = [];
      for (const step of steps) {
        if (step.tool !== 'hand' && !expectedTools.includes(step.tool)) expectedTools.push(step.tool);
      }
      expect(tools, dishId).toEqual(expectedTools);

      // 元信息与目录同源；3 种创作组合只在成功后进入 creation
      const meta = kitchenRecipeMeta(dishId);
      expect(meta, dishId).toEqual({
        id: dishId,
        key: dish.key,
        en: dish.en,
        zh: dish.zh,
        category: expected.category,
        mealCategory: expected.mealCategory,
        isCreation: expected.isCreation,
        sizeUnits: dish.sizeUnits,
      });
      expect(kitchenCategory(dishId), dishId).toBe(expected.category);
      expect(validKitchenSteps(dishId, ids), dishId).toBe(true);
      expect(validKitchenSteps(dish.key, ids), dishId).toBe(true);
    }
    expect(kitchenSteps('not_a_dish')).toEqual([]);
    expect(kitchenSteps('home:not_a_dish')).toEqual([]);
    expect(kitchenSteps('')).toEqual([]);
    expect(kitchenTools('not_a_dish')).toEqual([]);
    expect(kitchenRecipeMeta('not_a_dish')).toBeUndefined();
    expect(() => kitchenCategory('not_a_dish')).toThrow(RangeError);
    expect(validKitchenSteps('not_a_dish', [])).toBe(false);
    expect(validKitchenSteps('tomato_egg', null as unknown as string[])).toBe(false);
  });

  it('四样板步骤规格：番茄炒蛋 16、香蕉奶昔 10、白米饭 18、香肠松饼 17', () => {
    // 1) 番茄炒蛋：[洗切番茄＋敲蛋打散] → 开锅倒蛋液 → 炒凝 → 盛蛋到小盘 → 倒番茄炒出汁 → 鸡蛋回锅合炒 → 关火
    const tomato = kitchenSteps('tomato_egg');
    expect(tomato).toHaveLength(16);
    expect(tomato[0]).toMatchObject({ action: 'take', object: 'tomato', target: 'sink', introduces: 'tomato', branch: 'tomato', phase: 'prep' });
    expect(tomato[1]).toMatchObject({ action: 'wash', station: 'sink', object: 'tomato', variant: 'wash:900ms-60px-3spots' });
    expect(tomato[2]).toMatchObject({ action: 'cut', station: 'board', tool: 'knife', look: { pieces: 4 }, variant: 'cut:3cuts-4pieces-or-5cuts-6pieces' });
    expect(tomato[3]).toMatchObject({ action: 'take', object: 'egg', introduces: 'egg', branch: 'egg', phase: 'prep' });
    expect(tomato[4]).toMatchObject({ action: 'crack', station: 'bowl', variant: 'crack:2rim-taps-64px' });
    expect(tomato[5]).toMatchObject({
      action: 'stir', station: 'bowl', tool: 'whisk', target: 'beaten egg', phase: 'mix',
      en: 'Whisk the egg!', zh: '搅一搅蛋液！', enAlt: "Let's whisk the egg!", zhAlt: '一起搅一搅蛋液吧！',
      variant: 'whisk:540-900', materialFrom: 'cracked-egg', materialTo: 'beaten-egg',
    });
    expect(tomato[0]!.requires).toEqual([]);
    expect(tomato[3]!.requires).toEqual([]);
    expect(tomato[6]).toMatchObject({
      action: 'rotate', station: 'pan', object: 'stove', target: 'pan', phase: 'heat', variant: 'rotate:stove-on-55',
      requires: [tomato[2]!.id, tomato[5]!.id],
    });
    expect(tomato[7]).toMatchObject({ action: 'pour', object: 'beaten egg', target: 'pan', requires: [tomato[6]!.id] });
    expect(tomato[8]).toMatchObject({ action: 'heat', tool: 'spatula', materialFrom: 'beaten-egg', materialTo: 'cooked-egg' });
    expect(tomato[9]).toMatchObject({ action: 'scoop', tool: 'spatula', target: 'small plate' });
    expect(tomato[10]).toMatchObject({ action: 'place', object: 'tomato pieces', target: 'pan' });
    expect(tomato[11]).toMatchObject({ action: 'heat', materialFrom: 'tomato-pieces', materialTo: 'juicy-tomato' });
    expect(tomato[12]).toMatchObject({
      action: 'place', object: 'cooked egg', target: 'pan', variant: 'place:return-egg',
      en: 'Put the egg back in.', zh: '鸡蛋放回锅里。', enAlt: "Let's put the egg back in.", zhAlt: '一起把鸡蛋放回锅里吧。',
    });
    expect(tomato[13]).toMatchObject({ action: 'heat', variant: 'heat:fry-3x90px;combined' });
    expect(tomato[14]).toMatchObject({
      action: 'rotate', object: 'stove', variant: 'rotate:stove-off-55',
      en: 'Turn off the stove.', zh: '关掉灶台。', enAlt: "Let's turn off the stove.", zhAlt: '一起关掉灶台吧。',
    });
    expect(tomato[15]).toMatchObject({
      action: 'place', station: 'plate', object: 'tomato and egg', target: 'servingPlate', look: { plate: 0 },
      variant: 'plate:0-2;points-1-6;destination=serve|chill|pack', requires: [tomato[14]!.id],
    });
    expect(kitchenTools('tomato_egg')).toEqual(['knife', 'whisk', 'spatula']);

    // 2) 香蕉奶昔：剥香蕉 → 掰段入杯 → 倒奶 → 盖盖搅打 → 开盖倒杯
    const banana = kitchenSteps('banana_milkshake');
    expect(banana).toHaveLength(10);
    expect(banana[0]).toMatchObject({ action: 'take', object: 'banana', introduces: 'banana' });
    expect(banana[1]).toMatchObject({ action: 'peel', object: 'banana', variant: 'peel:3strips-84px', materialTo: 'peeled-banana' });
    expect(banana[2]).toMatchObject({ action: 'take', object: 'banana', target: 'blender cup', variant: 'take:break-2x56px', look: { pieces: 4 } });
    expect(banana[2]!.introduces).toBeUndefined();
    expect(banana[3]).toMatchObject({ action: 'take', object: 'milk', introduces: 'milk' });
    expect(banana[4]).toMatchObject({ action: 'pour', object: 'milk', target: 'blender cup' });
    expect(banana[5]).toMatchObject({ action: 'rotate', object: 'lid', variant: 'rotate:lid-close-64' });
    expect(banana[6]).toMatchObject({
      action: 'blend', station: 'blender', tool: 'blender', object: 'milkshake', target: 'blender',
      durationMs: 1500, look: { mix: 1 }, variant: 'blend:1500ms;foam', phase: 'mix',
      materialFrom: 'banana-and-milk', materialTo: 'foamy-milkshake', requires: [banana[5]!.id],
    });
    expect(banana[7]).toMatchObject({ action: 'rotate', object: 'lid', variant: 'rotate:lid-open-64', requires: [banana[6]!.id] });
    expect(banana[8]).toMatchObject({ action: 'pour', station: 'plate', object: 'milkshake', target: 'cup', look: { mix: 1 } });
    expect(banana[9]).toMatchObject({ action: 'place', station: 'plate', target: 'servingPlate', look: { plate: 0, mix: 1 } });
    expect(kitchenTools('banana_milkshake')).toEqual(['blender']);

    // 3) 白米饭：煮饭流程（两轮淘洗 100/55/15% 浊度）→ 饭勺翻松 → 盛饭
    const rice = kitchenSteps('steamed_rice');
    expect(rice).toHaveLength(18);
    expect(rice[0]).toMatchObject({ action: 'take', object: 'rice', introduces: 'rice', station: 'riceCooker' });
    expect(rice[1]).toMatchObject({ action: 'peel', object: 'rice bag', variant: 'peel:single-84px' });
    expect(rice[2]).toMatchObject({ action: 'pour', object: 'rice', target: 'innerPot' });
    expect(rice[3]).toMatchObject({ action: 'pour', object: 'water', loop: { key: 'rinse', index: 1, count: 2 } });
    expect(rice[3]!.variant).toContain('turbidity-100');
    expect(rice[4]).toMatchObject({ action: 'stir', loop: { key: 'rinse', index: 1, count: 2 } });
    expect(rice[5]).toMatchObject({ action: 'pour', target: 'sink', loop: { key: 'rinse', index: 1, count: 2 } });
    expect(rice[6]).toMatchObject({ action: 'pour', object: 'water', loop: { key: 'rinse', index: 2, count: 2 } });
    expect(rice[6]!.variant).toContain('turbidity-55');
    expect(rice[7]).toMatchObject({ action: 'stir', loop: { key: 'rinse', index: 2, count: 2 } });
    expect(rice[8]).toMatchObject({ action: 'pour', target: 'sink', loop: { key: 'rinse', index: 2, count: 2 } });
    expect(rice[9]).toMatchObject({ action: 'pour', object: 'water', look: { water: 1 } });
    expect(rice[9]!.variant).toContain('line-80-100');
    expect(rice[9]!.variant).toContain('turbidity-15');
    expect(rice[10]).toMatchObject({ action: 'place', object: 'inner pot', target: 'riceCooker' });
    expect(rice[11]).toMatchObject({ action: 'rotate', object: 'lid', variant: 'rotate:lid-close-64' });
    expect(rice[12]).toMatchObject({
      action: 'squeeze', object: 'rice button', target: 'riceCooker', durationMs: 600, phase: 'heat',
      variant: 'squeeze:press-600ms;select-rice',
    });
    expect(rice[13]).toMatchObject({
      action: 'heat', station: 'riceCooker', tool: 'riceCooker', durationMs: 5000, phase: 'heat',
      variant: 'heat:steam-5000ms;keep-warm', materialFrom: 'rinsed-rice', materialTo: 'cooked-rice',
    });
    expect(rice[14]).toMatchObject({ action: 'rotate', object: 'lid', variant: 'rotate:lid-open-64;vent-steam' });
    expect(rice[15]).toMatchObject({ action: 'scoop', tool: 'ricePaddle', target: 'riceCooker', variant: 'scoop:fluff' });
    expect(rice[16]).toMatchObject({ action: 'scoop', tool: 'ricePaddle', target: 'bowl', variant: 'scoop:serve;grains-visible' });
    expect(rice[17]).toMatchObject({ action: 'place', station: 'plate', target: 'servingPlate', look: { plate: 0 } });
    expect(kitchenTools('steamed_rice')).toEqual(['measuringCup', 'riceCooker', 'ricePaddle']);

    // 4) 香肠松饼：[切香肠＋撕面粉袋倒粉、敲蛋搅糊] → 倒糊摊圆 → 摆香肠片 → 煎面 → 翻面煎熟
    const pancake = kitchenSteps('sausage_pancake');
    expect(pancake).toHaveLength(17);
    expect(pancake[0]).toMatchObject({ action: 'take', object: 'sausage', introduces: 'sausage', branch: 'sausage' });
    expect(pancake[1]).toMatchObject({ action: 'cut', tool: 'knife', object: 'sausage', branch: 'sausage', look: { pieces: 4 } });
    expect(pancake[2]).toMatchObject({ action: 'take', object: 'flour', introduces: 'flour', branch: 'batter' });
    expect(pancake[3]).toMatchObject({ action: 'peel', object: 'flour bag', branch: 'batter', variant: 'peel:single-84px' });
    expect(pancake[4]).toMatchObject({ action: 'pour', tool: 'flourBag', object: 'flour', target: 'bowl', variant: 'pour:flour-from-bag' });
    expect(pancake[5]).toMatchObject({ action: 'take', object: 'egg', introduces: 'egg', branch: 'batter' });
    expect(pancake[6]).toMatchObject({ action: 'crack', object: 'egg', branch: 'batter' });
    expect(pancake[7]).toMatchObject({
      action: 'stir', tool: 'whisk', object: 'batter', branch: 'batter', phase: 'mix',
      materialFrom: 'flour-and-egg', materialTo: 'batter', variant: 'whisk:540-900',
    });
    expect(pancake[8]).toMatchObject({
      action: 'rotate', object: 'stove', phase: 'heat', variant: 'rotate:stove-on-55',
      requires: [pancake[1]!.id, pancake[7]!.id],
    });
    expect(pancake[9]).toMatchObject({ action: 'pour', object: 'batter', target: 'pan' });
    expect(pancake[10]).toMatchObject({
      action: 'spread', tool: 'offsetSpatula', object: 'batter', variant: 'spread:6of9;round',
      materialFrom: 'batter', materialTo: 'raw-pancake',
    });
    expect(pancake[11]).toMatchObject({ action: 'place', tool: 'tongs', object: 'sausage slices', target: 'pancake' });
    expect(pancake[12]).toMatchObject({
      action: 'heat', object: 'pancake', durationMs: 2000, look: { browning: 0 }, variant: 'heat:sear-2000ms-light',
    });
    expect(pancake[13]).toMatchObject({ action: 'flip', object: 'pancake', variant: 'flip:80px' });
    expect(pancake[14]).toMatchObject({
      action: 'heat', object: 'pancake', durationMs: 3000, look: { browning: 1 }, variant: 'heat:sear-3000ms-deep',
      materialFrom: 'raw-pancake', materialTo: 'golden-pancake',
    });
    expect(pancake[15]).toMatchObject({ action: 'rotate', object: 'stove', variant: 'rotate:stove-off-55' });
    expect(pancake[16]).toMatchObject({
      action: 'place', station: 'plate', target: 'servingPlate', look: { plate: 0, pieces: 4, browning: 1 },
      variant: 'plate:0-2;points-1-6;destination=serve|chill|pack',
    });
    expect(kitchenTools('sausage_pancake')).toEqual(['knife', 'flourBag', 'whisk', 'offsetSpatula', 'tongs', 'spatula']);
  });
});

// ───────────────────── 合法顺序 / 作弊 / 重复 / 遗漏 ─────────────────────

describe('66 号 §6.3 合法顺序与必做步骤作弊/重复/遗漏', () => {
  it('validKitchenSteps：21 道菜 builder 顺序与另一拓扑序通过；缺步/重复/乱序/外来/多余/未知全部拒绝', () => {
    const otherDishId = 'fruit_salad';
    for (const dishId of KITCHEN_DISH_IDS) {
      const steps = kitchenSteps(dishId);
      const ids = steps.map((s) => s.id);
      expect(validKitchenSteps(dishId, ids), dishId).toBe(true);
      const alt = alternateOrder(steps, true);
      expect(new Set(alt).size, dishId).toBe(steps.length);
      expect(validKitchenSteps(dishId, alt), `${dishId} alternate order`).toBe(true);
      if (BRANCH_DISHES.includes(dishId)) {
        expect(alt, `${dishId} 独立分支应可换序`).not.toEqual(ids);
      } else {
        expect(alt, dishId).toEqual(ids);
      }
      // 缺少首/中/尾任一必做节点
      const missingLast = ids.slice(0, -1);
      expect(validKitchenSteps(dishId, missingLast), `${dishId} missing last`).toBe(false);
      const mid = Math.floor(ids.length / 2);
      const missingMid = ids.filter((_, i) => i !== mid);
      expect(validKitchenSteps(dishId, missingMid), `${dishId} missing mid`).toBe(false);
      const missingFirst = ids.slice(1);
      expect(validKitchenSteps(dishId, missingFirst), `${dishId} missing first`).toBe(false);
      // 重复节点（替换掉末步或直接追加）
      const dupLast = [...ids.slice(0, -1), ids[0]!];
      expect(validKitchenSteps(dishId, dupLast), `${dishId} duplicate last`).toBe(false);
      expect(validKitchenSteps(dishId, [...ids, ids[0]!]), `${dishId} duplicate extra`).toBe(false);
      // 完整倒序
      expect(validKitchenSteps(dishId, [...ids].reverse()), `${dishId} reversed`).toBe(false);
      // 把某个有依赖的节点挪到它的前置之前
      const depIndex = steps.findIndex((s) => s.requires.length > 0);
      expect(depIndex, dishId).toBeGreaterThan(0);
      const depStep = steps[depIndex]!;
      const depId = depStep.requires[0]!;
      const withoutDepStep = ids.filter((id) => id !== depStep.id);
      const depPos = withoutDepStep.indexOf(depId);
      const beforePrereq = [...withoutDepStep.slice(0, depPos), depStep.id, ...withoutDepStep.slice(depPos)];
      expect(validKitchenSteps(dishId, beforePrereq), `${dishId} before prereq`).toBe(false);
      // 外来菜步骤 / 未知步骤
      const foreignId = kitchenSteps(otherDishId === dishId ? 'tomato_egg' : otherDishId)[0]!.id;
      expect(validKitchenSteps(dishId, [...ids.slice(0, -1), foreignId]), `${dishId} foreign`).toBe(false);
      expect(validKitchenSteps(dishId, [...ids.slice(0, -1), 'unknown/00/0']), `${dishId} unknown`).toBe(false);
      expect(validKitchenSteps(dishId, []), dishId).toBe(false);
      expect(validKitchenSteps(dishId, [42] as unknown as string[]), dishId).toBe(false);
    }

    // 番茄炒蛋独立分支可任意换序/交错，但鸡蛋回锅必须在番茄出汁之后且关火前
    const t = kitchenSteps('tomato_egg').map((s) => s.id);
    expect(validKitchenSteps('tomato_egg', [t[3]!, t[4]!, t[5]!, t[0]!, t[1]!, t[2]!, ...t.slice(6)])).toBe(true);
    expect(validKitchenSteps('tomato_egg', [t[0]!, t[3]!, t[1]!, t[4]!, t[2]!, t[5]!, ...t.slice(6)])).toBe(true);
    const earlyReturn = [...t];
    [earlyReturn[11], earlyReturn[12]] = [earlyReturn[12]!, earlyReturn[11]!];
    expect(validKitchenSteps('tomato_egg', earlyReturn)).toBe(false);
    const stoveTooEarly = [t[0]!, t[1]!, t[6]!, t[2]!, t[3]!, t[4]!, t[5]!, ...t.slice(7)];
    expect(validKitchenSteps('tomato_egg', stoveTooEarly)).toBe(false);
    expect(validKitchenSteps('tomato_egg', [...t.slice(0, -1), t[14]!])).toBe(false);

    // 香肠松饼肉料与面糊两支先换序仍合法
    const p = kitchenSteps('sausage_pancake').map((s) => s.id);
    expect(validKitchenSteps('sausage_pancake', [p[2]!, p[3]!, p[4]!, p[5]!, p[6]!, p[7]!, p[0]!, p[1]!, ...p.slice(8)])).toBe(true);

    // 白米饭两轮淘洗严格按顺序，不能跳过第一轮或对调第二遍加水与第一遍倒水
    const r = kitchenSteps('steamed_rice').map((s) => s.id);
    expect(validKitchenSteps('steamed_rice', [r[0]!, r[1]!, r[2]!, r[6]!, r[7]!, r[8]!, r[3]!, r[4]!, r[5]!, ...r.slice(9)])).toBe(false);
    expect(validKitchenSteps('steamed_rice', [r[0]!, r[1]!, r[2]!, r[3]!, r[4]!, r[5]!, r[7]!, r[6]!, ...r.slice(8)])).toBe(false);
    expect(validKitchenSteps('steamed_rice', [r[0]!, r[1]!, r[2]!, ...r.slice(6)])).toBe(false);
  });

  it.each(['tomato_egg', 'banana_milkshake', 'steamed_rice', 'sausage_pancake'])(
    '四样板真实命令流 %s：取料入盘→端起→就位→合法成菜→落位，作弊/重复/遗漏均 WRONG_STEP 且零部分写入',
    (dishId) => {
      const dish = HOME_DISH_MAP.get(dishId)!;
      const steps = kitchenSteps(dishId);
      const ids = steps.map((s) => s.id);
      const look = SAMPLE_LOOKS[dishId]!;
      const dest = SAMPLE_DESTS[dishId]!;
      let initial = stateWithIngredients(dishId);
      if (dest.kind === 'bag') {
        const eq = equipBagInState(initial, STARTER_BACKPACK_ID, 'back');
        expect(eq.ok, `${dishId} equip backpack`).toBe(true);
        if (!eq.ok) return;
        initial = eq.next;
      }

      const sourcesBefore = resolveKitchenSources(initial, CHAR, dish.key)!;
      expect(sourcesBefore.canPrepare, dishId).toBe(true);
      expect(sourcesBefore.readyToCook, dishId).toBe(true);
      expect(sourcesBefore.totalMissing, dishId).toBe(0);
      if (dish.freeStaples?.includes('water')) {
        expect(sourcesBefore.waterLine, dishId).toMatchObject({
          sku: 'staple:water', en: 'Tap water', zh: '自来水', need: 1, missing: 0, freeStaple: true,
        });
      } else {
        expect(sourcesBefore.waterLine, dishId).toBeNull();
      }

      const taken = takeIngredients(initial, dishId, `ks_${dishId}`);
      expect(taken.state.revision, dishId).toBe(initial.revision + Object.keys(dish.ingredients).length);
      // 未端盘/未就位前不能成菜
      failCode(
        taken.state,
        {
          kind: 'cook_recipe', accessId: ACCESS, dishId, sessionId: taken.sessionId, rev: taken.rev,
          look, completedIds: ids,
        },
        'WRONG_PLACE',
        { commandId: `cmd_early_cook_${dishId}`, newId: `out_early_${dishId}` },
      );

      // 端盘前单手被占用 → NEED_BOTH_HANDS，原状态不变
      taken.state.hands.left_hand = { kind: 'umbrella', itemId: 'umbrella_basic', open: false };
      failCode(
        taken.state,
        { kind: 'kitchen_move', accessId: ACCESS, sessionId: taken.sessionId, rev: taken.rev, to: 'hands' },
        'NEED_BOTH_HANDS',
        { commandId: `cmd_blocked_hands_${dishId}`, newId: `unused_blocked_${dishId}` },
      );
      taken.state.hands.left_hand = null;

      const prepared = moveTrayToPrepared(taken, dishId);
      const preparedSources = resolveKitchenSources(prepared.state, CHAR, dish.key)!;
      expect(preparedSources.canPrepare, dishId).toBe(true);
      expect(preparedSources.trayMatches, dishId).toBe(true);
      expect(preparedSources.handsFree, dishId).toBe(true);
      expect(preparedSources.canStart, dishId).toBe(true);
      for (const line of preparedSources.lines) {
        expect(line.tray, `${dishId}:${line.sku}`).toBe(dish.ingredients[line.sku]);
        expect(line.missing, `${dishId}:${line.sku}`).toBe(0);
      }

      const baseCook: CookRecipeCommandPayload = {
        kind: 'cook_recipe',
        accessId: ACCESS,
        dishId,
        sessionId: prepared.sessionId,
        rev: prepared.rev,
        look,
        completedIds: ids,
      };
      const otherDishId = dishId === 'tomato_egg' ? 'banana_milkshake' : 'tomato_egg';
      const foreignStepId = kitchenSteps(otherDishId)[0]!.id;
      const swapsLastTwo = [...ids.slice(0, -2), ids[ids.length - 1]!, ids[ids.length - 2]!];
      const cheats: Array<{ name: string; command: EconomyCommandPayload; code: string }> = [
        { name: 'missing_step', command: { ...baseCook, completedIds: ids.slice(0, -1) }, code: 'WRONG_STEP' },
        { name: 'missing_middle', command: { ...baseCook, completedIds: ids.filter((_, i) => i !== Math.floor(ids.length / 2)) }, code: 'WRONG_STEP' },
        { name: 'duplicate_step', command: { ...baseCook, completedIds: [...ids.slice(0, -1), ids[0]!] }, code: 'WRONG_STEP' },
        { name: 'duplicate_extra', command: { ...baseCook, completedIds: [...ids, ids[0]!] }, code: 'WRONG_STEP' },
        { name: 'reordered_step', command: { ...baseCook, completedIds: swapsLastTwo }, code: 'WRONG_STEP' },
        { name: 'foreign_step', command: { ...baseCook, completedIds: [...ids.slice(0, -1), foreignStepId] }, code: 'WRONG_STEP' },
        { name: 'unknown_step', command: { ...baseCook, completedIds: [...ids, 'unknown/00/0'] }, code: 'WRONG_STEP' },
        { name: 'empty_steps', command: { ...baseCook, completedIds: [] }, code: 'WRONG_STEP' },
        { name: 'bad_steps_type', command: { ...baseCook, completedIds: 'all' as unknown as string[] }, code: 'INVALID_COMMAND' },
        { name: 'wrong_dish', command: { ...baseCook, dishId: otherDishId }, code: 'WRONG_STEP' },
        { name: 'stale_rev', command: { ...baseCook, rev: prepared.rev - 1 }, code: 'KITCHEN_STALE' },
        { name: 'legacy_bare', command: { kind: 'cook_recipe', dishId } as unknown as EconomyCommandPayload, code: 'UPDATE_REQUIRED' },
        {
          name: 'legacy_no_steps',
          command: { kind: 'cook_recipe', accessId: ACCESS, dishId, sessionId: prepared.sessionId, rev: prepared.rev, look } as unknown as EconomyCommandPayload,
          code: 'UPDATE_REQUIRED',
        },
        { name: 'look_plate', command: { ...baseCook, look: { ...look, plate: 3 } as unknown as DishLook }, code: 'INVALID_COMMAND' },
        { name: 'look_pieces', command: { ...baseCook, look: { ...look, pieces: 5 } as unknown as DishLook }, code: 'INVALID_COMMAND' },
        { name: 'look_mix', command: { ...baseCook, look: { ...look, mix: 2 } as unknown as DishLook }, code: 'INVALID_COMMAND' },
        { name: 'look_point', command: { ...baseCook, look: { ...look, points: [{ x: 101, y: 0 }] } as DishLook }, code: 'INVALID_COMMAND' },
        { name: 'look_extra', command: { ...baseCook, look: { ...look, cheat: 1 } as unknown as DishLook }, code: 'INVALID_COMMAND' },
      ];
      for (const cheat of cheats) {
        failCode(prepared.state, cheat.command, cheat.code, {
          commandId: `cmd_cheat_${dishId}_${cheat.name}`,
          newId: `out_cheat_${dishId}`,
        });
      }

      // 合法顺序与合法 look 成功成菜
      const cookCommandId = `cmd_cook_${dishId}`;
      const outputId = `out_${dishId}`;
      const cookRes = okOf(
        applyKitchenCommand(prepared.state, baseCook, ctxOf(cookCommandId, outputId, NOW + 1000)),
      );
      expect(cookRes.detail).toMatchObject({
        dishId,
        dishKey: dish.key,
        recipeKey: dish.key,
        firstTime: true,
        outputId,
        workId: cookCommandId,
        actualLocation: { kind: 'kitchen_tray', sessionId: prepared.sessionId },
        rev: prepared.rev + 1,
      });
      expect(cookRes.detail.domainEvent).toEqual({
        eventId: `ev:${cookCommandId}:cook`,
        type: 'RecipeCompleted',
        recipeKey: dish.key,
        dishKey: dish.key,
        dishId,
        firstTime: true,
        workId: cookCommandId,
        look,
      });
      const cooked = cookRes.state;
      expect(cooked.revision, dishId).toBe(prepared.state.revision + 1);
      expect(cooked.stacks, dishId).toHaveLength(1);
      expect(cooked.stacks[0], dishId).toEqual({
        stackId: outputId,
        itemKind: 'treat',
        sku: dishId,
        quantity: 1,
        ownerId: CHAR,
        location: { kind: 'kitchen_tray', sessionId: prepared.sessionId },
        dishLook: { workId: cookCommandId, look },
      });
      expect(cooked.kitchenV1?.session, dishId).toMatchObject({
        id: prepared.sessionId,
        rev: prepared.rev + 1,
        mode: 'guide',
        recipeKey: dish.key,
        phase: 'cooked',
        anchor: 'counter',
        lines: [],
        outputId,
        createdAt: NOW,
      });
      expect(cooked.kitchenV1?.counts, dishId).toEqual({ [dish.key]: 1 });
      expect(cooked.kitchenV1?.works, dishId).toEqual([
        { workId: cookCommandId, recipeKey: dish.key, at: NOW + 1000, look },
      ]);
      expect(cooked.completedHomeRecipes, dishId).toEqual([dish.key]);
      expect(cooked.hands, dishId).toEqual({ left_hand: null, right_hand: null, twoHandTool: null });
      // 再提交同一命令/更新 rev 的重复请求都不能产生第二份菜
      failCode(cooked, baseCook, 'KITCHEN_STALE', {
        commandId: `cmd_cook_again_${dishId}`,
        newId: `out_again_${dishId}`,
      });
      failCode(cooked, { ...baseCook, rev: prepared.rev + 1 }, 'WRONG_PLACE', {
        commandId: `cmd_cook_again2_${dishId}`,
        newId: `out_again2_${dishId}`,
      });
      // 出锅后输入原料已被消耗，无法立刻再做第二份
      const afterCookSources = resolveKitchenSources(cooked, CHAR, dish.key)!;
      expect(afterCookSources.canPrepare, dishId).toBe(false);
      expect(afterCookSources.readyToCook, dishId).toBe(false);
      expect(afterCookSources.totalMissing, dishId).toBe(
        Object.values(dish.ingredients).reduce((sum, n) => sum + n, 0),
      );

      const deliverCmd: KitchenDeliverCommandPayload = {
        kind: 'kitchen_deliver',
        accessId: ACCESS,
        sessionId: prepared.sessionId,
        rev: prepared.rev + 1,
        outputId,
        dest,
      };
      const deliverRes = okOf(
        applyKitchenCommand(cooked, deliverCmd, ctxOf(`cmd_deliver_${dishId}`, `unused_deliver_${dishId}`, NOW + 2000)),
      );
      expect(deliverRes.detail).toMatchObject({
        outputId,
        actualLocation: dest,
        session: null,
        remainingFreeUnits: dest.kind === 'bag' ? 15 : dest.containerId === 'fridge' ? 95 : 11,
      });
      const delivered = deliverRes.state;
      expect(delivered.kitchenV1?.session, dishId).toBeNull();
      expect(delivered.kitchenV1?.counts, dishId).toEqual({ [dish.key]: 1 });
      expect(delivered.kitchenV1?.works, dishId).toHaveLength(1);
      expect(delivered.completedHomeRecipes, dishId).toEqual([dish.key]);
      expect(delivered.hands, dishId).toEqual({ left_hand: null, right_hand: null, twoHandTool: null });
      expect(delivered.stacks, dishId).toHaveLength(1);
      expect(delivered.stacks[0], dishId).toMatchObject({
        stackId: outputId,
        itemKind: 'treat',
        sku: dishId,
        quantity: 1,
        ownerId: CHAR,
        location: dest,
        dishLook: { workId: cookCommandId, look },
      });
      if (dest.kind === 'bag') {
        expect(delivered.bags.find((b) => b.instanceId === dest.bagId)?.location, dishId).toEqual({
          kind: 'equipped',
          slot: 'back',
        });
      }
    },
  );

  it('同一道菜第二次制作：仍需新食材，次数累加到 2、firstTime=false、作品与完成记录不重复', () => {
    const dish = HOME_DISH_MAP.get('tomato_egg')!;
    const steps = kitchenSteps('tomato_egg');
    const ids = steps.map((s) => s.id);
    const flow1 = moveTrayToPrepared(takeIngredients(stateWithIngredients('tomato_egg'), 'tomato_egg', 'ks_tomato_1'), 'tomato_egg');
    const cook1 = okOf(
      applyKitchenCommand(
        flow1.state,
        { kind: 'cook_recipe', accessId: ACCESS, dishId: 'tomato_egg', sessionId: flow1.sessionId, rev: flow1.rev, look: SAMPLE_LOOKS.tomato_egg!, completedIds: ids },
        ctxOf('cmd_cook_t1', 'out_t1', NOW + 10),
      ),
    );
    const delivered1 = okOf(
      applyKitchenCommand(
        cook1.state,
        { kind: 'kitchen_deliver', accessId: ACCESS, sessionId: flow1.sessionId, rev: Number(cook1.detail.rev), outputId: 'out_t1', dest: { kind: 'home_container', containerId: 'fridge' } },
        ctxOf('cmd_deliver_t1', 'unused_d1', NOW + 20),
      ),
    );
    const stateAfter1 = delivered1.state;
    const noLeft = resolveKitchenSources(stateAfter1, CHAR, dish.key)!;
    expect(noLeft.totalMissing).toBe(2);
    expect(noLeft.canPrepare).toBe(false);
    failCode(
      stateAfter1,
      { kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_tomato', mode: 'guide', recipeKey: dish.key },
      'WRONG_SOURCE',
      { commandId: 'cmd_second_no_source', newId: 'ks_second_no' },
    );

    // 第二份真实新食材
    const state2 = stateAfter1;
    addStack(state2, 'stk_tomato', 'tomato', 1, FRIDGE);
    addStack(state2, 'stk_egg', 'egg', 1, FRIDGE);
    const flow2 = moveTrayToPrepared(takeIngredients(state2, 'tomato_egg', 'ks_tomato_2'), 'tomato_egg');
    const look2: DishLook = { plate: 1, pieces: 4, mix: 0, browning: 1, water: 0, points: [{ x: 33, y: 44 }] };
    const cook2 = okOf(
      applyKitchenCommand(
        flow2.state,
        { kind: 'cook_recipe', accessId: ACCESS, dishId: 'tomato_egg', sessionId: flow2.sessionId, rev: flow2.rev, look: look2, completedIds: ids },
        ctxOf('cmd_cook_t2', 'out_t2', NOW + 30),
      ),
    );
    expect(cook2.detail.firstTime).toBe(false);
    expect(cook2.state.kitchenV1?.counts).toEqual({ 'home:tomato_egg': 2 });
    expect(cook2.state.completedHomeRecipes).toEqual(['home:tomato_egg']);
    expect(cook2.state.kitchenV1?.works).toEqual([
      { workId: 'cmd_cook_t1', recipeKey: 'home:tomato_egg', at: NOW + 10, look: SAMPLE_LOOKS.tomato_egg! },
      { workId: 'cmd_cook_t2', recipeKey: 'home:tomato_egg', at: NOW + 30, look: look2 },
    ]);
    // 旧成品仍在冰箱，新成品在托盘上且带各自独立造型
    expect(cook2.state.stacks).toHaveLength(2);
    expect(cook2.state.stacks.find((s) => s.stackId === 'out_t1')).toMatchObject({
      sku: 'tomato_egg', quantity: 1, location: { kind: 'home_container', containerId: 'fridge' },
      dishLook: { workId: 'cmd_cook_t1', look: SAMPLE_LOOKS.tomato_egg! },
    });
    expect(cook2.state.stacks.find((s) => s.stackId === 'out_t2')).toMatchObject({
      sku: 'tomato_egg', quantity: 1, location: { kind: 'kitchen_tray', sessionId: flow2.sessionId },
      dishLook: { workId: 'cmd_cook_t2', look: look2 },
    });
    expect(resolveKitchenSources(cook2.state, CHAR, dish.key)?.totalMissing).toBe(2);
  });

  it('付费面粉真实扣库存：两袋取一袋拆栈，多取同一配方被拒，成菜只消耗托盘 1 袋并保留余量', () => {
    let state = defaultPhysicalInventory(CHAR);
    addStack(state, 'stk_sausage', 'sausage', 1, FRIDGE);
    addStack(state, 'stk_egg', 'egg', 1, FRIDGE);
    addStack(state, 'stk_flour', 'flour', 2, PANTRY);
    const before = resolveKitchenSources(state, CHAR, 'home:sausage_pancake')!;
    expect(before.lines.find((l) => l.sku === 'flour')).toMatchObject({
      need: 1, owned: 2, pantry_cabinet: 2, missing: 0, buy: 0,
    });
    const taken = takeIngredients(state, 'sausage_pancake', 'ks_flour_split');
    // 前两件数量 1 整栈入盘；面粉 2 袋拆出 1 袋独立托盘栈
    expect(taken.trayStackIds[0]).toBe('stk_sausage');
    expect(taken.trayStackIds[1]).toBe('stk_egg');
    expect(taken.trayStackIds[2]).not.toBe('stk_flour');
    const trayFlourId = taken.trayStackIds[2]!;
    expect(taken.state.stacks.find((s) => s.stackId === 'stk_flour')).toMatchObject({
      quantity: 1, location: PANTRY, ownerId: CHAR,
    });
    expect(taken.state.stacks.find((s) => s.stackId === trayFlourId)).toMatchObject({
      itemKind: 'pantry', sku: 'flour', quantity: 1, ownerId: CHAR,
      location: { kind: 'kitchen_tray', sessionId: taken.sessionId },
    });
    expect(taken.takes[2]!.detail.sourceRemaining).toBe(1);
    // 配方只需要 1 份面粉，后续再取第二袋属于超投，拒绝且不改状态
    failCode(
      taken.state,
      {
        kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_flour', mode: 'guide',
        recipeKey: 'home:sausage_pancake', sessionId: taken.sessionId, rev: taken.rev,
      },
      'WRONG_SOURCE',
      { commandId: 'cmd_flour_over', newId: 'stk_flour_over' },
    );
    const prepared = moveTrayToPrepared(taken, 'sausage_pancake');
    const cooked = okOf(
      applyKitchenCommand(
        prepared.state,
        {
          kind: 'cook_recipe', accessId: ACCESS, dishId: 'sausage_pancake', sessionId: prepared.sessionId, rev: prepared.rev,
          look: SAMPLE_LOOKS.sausage_pancake!, completedIds: kitchenSteps('sausage_pancake').map((s) => s.id),
        },
        ctxOf('cmd_flour_cook', 'out_flour_cook', NOW + 500),
      ),
    );
    expect(cooked.state.stacks).toHaveLength(2);
    expect(cooked.state.stacks.find((s) => s.stackId === 'stk_flour')).toMatchObject({ quantity: 1, location: PANTRY });
    expect(cooked.state.stacks.find((s) => s.stackId === trayFlourId)).toBeUndefined();
    expect(cooked.state.stacks.find((s) => s.stackId === 'out_flour_cook')).toMatchObject({
      itemKind: 'treat', sku: 'sausage_pancake', quantity: 1,
    });
    // 再做第二份仍缺 1 袋面粉（余下 1 袋不足 1 份？够 1 份，但已无香肠与蛋）
    const after = resolveKitchenSources(cooked.state, CHAR, 'home:sausage_pancake')!;
    expect(after.lines.find((l) => l.sku === 'sausage')).toMatchObject({ missing: 1, buy: 1 });
    expect(after.lines.find((l) => l.sku === 'egg')).toMatchObject({ missing: 1, buy: 1 });
    expect(after.lines.find((l) => l.sku === 'flour')).toMatchObject({ need: 1, owned: 1, missing: 0, buy: 0 });
  });
});

// ───────────────────── §2.2 来源核算、清单与隔离 ─────────────────────

describe('66 号 §2.2 来源核算：免费水、付费面粉、购物清单与隔离', () => {
  it('21 道菜空库存下 deriveRecipeShoppingList 与 resolveKitchenSources 逐行数字一致，水单列、无免费面粉', () => {
    const state = defaultPhysicalInventory(CHAR);
    for (const dish of HOME_DISH_CATALOG) {
      const list = deriveRecipeShoppingList(state, dish.key, undefined, CHAR);
      const resolved = resolveKitchenSources(state, CHAR, dish.key);
      expect(list, dish.id).not.toBeNull();
      expect(resolved, dish.id).not.toBeNull();
      if (!list || !resolved) continue;
      expect(list.recipeKey, dish.id).toBe(dish.key);
      expect(list.recipeEn, dish.id).toBe(dish.en);
      expect(list.recipeZh, dish.id).toBe(dish.zh);
      expect(resolved.recipeKey, dish.id).toBe(dish.key);
      expect(resolved.recipeId, dish.id).toBe(dish.id);
      expect(resolved.en, dish.id).toBe(dish.en);
      expect(resolved.zh, dish.id).toBe(dish.zh);

      const waterExpected = (dish.freeStaples ?? []).includes('water');
      if (waterExpected) {
        expect(resolved.waterLine, dish.id).toMatchObject({
          sku: 'staple:water', en: 'Tap water', zh: '自来水', need: 1, owned: 0, missing: 0, buy: 0, pick: 0, pay: 0,
          freeStaple: true,
        });
        expect(lineOf(list, 'staple:water'), dish.id).toMatchObject({
          en: 'Tap water', zh: '自来水', need: 1, missing: 0, freeStaple: true,
          fridge: 0, pantry: 0, bags: 0, hands: 0, tray: 0, inPickup: 0, inUnpaidCart: 0, buy: 0, pick: 0, pay: 0,
        });
      } else {
        expect(resolved.waterLine, dish.id).toBeNull();
        expect(list.lines.some((l) => l.sku === 'staple:water'), dish.id).toBe(false);
      }
      expect(list.lines.some((l) => l.sku === 'staple:flour'), dish.id).toBe(false);
      expect(list.lines.filter((l) => l.freeStaple).map((l) => l.sku), dish.id).toEqual(
        waterExpected ? ['staple:water'] : [],
      );

      const paidKeys = Object.keys(dish.ingredients);
      expect(resolved.lines.map((l) => l.sku), dish.id).toEqual(paidKeys);
      const listPaid = list.lines.filter((l) => !l.freeStaple);
      expect(listPaid.map((l) => l.sku), dish.id).toEqual(paidKeys);
      for (const rl of resolved.lines) {
        const ll = listPaid.find((l) => l.sku === rl.sku);
        expect(ll, `${dish.id}:${rl.sku}`).toBeDefined();
        expect(ll, `${dish.id}:${rl.sku}`).toMatchObject({
          need: rl.need,
          missing: rl.missing,
          buy: rl.buy,
          pick: rl.pick,
          pay: rl.pay,
          tray: rl.tray,
          hands: rl.hand,
          fridge: rl.fridge,
          pantry: rl.pantry_cabinet,
          bags: rl.bag,
          inPickup: rl.inPickup,
          inUnpaidCart: rl.inUnpaidCart,
          freeStaple: false,
        });
        expect(rl.need, `${dish.id}:${rl.sku}`).toBe(dish.ingredients[rl.sku]);
        expect(rl.missing, `${dish.id}:${rl.sku}`).toBe(rl.need);
        expect(rl.buy, `${dish.id}:${rl.sku}`).toBe(rl.need);
        expect(rl.pick, `${dish.id}:${rl.sku}`).toBe(0);
        expect(rl.pay, `${dish.id}:${rl.sku}`).toBe(0);
        expect(rl.owned, `${dish.id}:${rl.sku}`).toBe(0);
        expect(rl.freeStaple, `${dish.id}:${rl.sku}`).toBe(false);
      }
      const expectedMissing = Object.values(dish.ingredients).reduce((sum, n) => sum + n, 0);
      expect(list.totalMissing, dish.id).toBe(expectedMissing);
      expect(resolved.totalMissing, dish.id).toBe(expectedMissing);
      expect(resolved.totalBuy, dish.id).toBe(expectedMissing);
      expect(resolved.totalPick, dish.id).toBe(0);
      expect(resolved.totalPay, dish.id).toBe(0);
      expect(list.readyToCook, dish.id).toBe(false);
      expect(resolved.canPrepare, dish.id).toBe(false);
      expect(resolved.readyToCook, dish.id).toBe(false);
      expect(resolved.trayMatches, dish.id).toBe(false);
      expect(resolved.handsFree, dish.id).toBe(true);
      expect(resolved.canStart, dish.id).toBe(false);
    }
    expect(deriveRecipeShoppingList(state, 'home:not_real', undefined, CHAR)).toBeNull();
    expect(deriveRecipeShoppingList(state, 'tomato_egg', undefined, CHAR)).toBeNull();
    expect(resolveKitchenSources(state, CHAR, 'home:not_real')).toBeNull();
    expect(resolveKitchenSources(state, '', 'home:tomato_egg')).toBeNull();
  });

  it('免费自来水不计数量、瓶装水不替代；付费面粉缺失时不能备菜，灰色购物车/领取台不改守恒', () => {
    const state = defaultPhysicalInventory(CHAR);
    addStack(state, 'stk_sausage', 'sausage', 1, FRIDGE);
    addStack(state, 'stk_egg', 'egg', 1, FRIDGE);
    const list = deriveRecipeShoppingList(state, 'home:sausage_pancake', undefined, CHAR)!;
    expect(list.totalMissing).toBe(1);
    expect(lineOf(list, 'sausage')).toMatchObject({ need: 1, fridge: 1, missing: 0, buy: 0 });
    expect(lineOf(list, 'egg')).toMatchObject({ need: 1, fridge: 1, missing: 0, buy: 0 });
    expect(lineOf(list, 'flour')).toMatchObject({
      need: 1, fridge: 0, pantry: 0, bags: 0, hands: 0, tray: 0, inPickup: 0, inUnpaidCart: 0,
      missing: 1, buy: 1, pick: 0, pay: 0, freeStaple: false,
    });
    expect(list.lines.some((l) => l.freeStaple || l.sku === 'staple:water' || l.sku === 'staple:flour')).toBe(false);
    const resolved = resolveKitchenSources(state, CHAR, 'home:sausage_pancake')!;
    expect(resolved.waterLine).toBeNull();
    expect(resolved.lines.map((l) => l.sku)).toEqual(['sausage', 'egg', 'flour']);
    expect(resolved.lines.find((l) => l.sku === 'flour')).toMatchObject({
      need: 1, owned: 0, missing: 1, buy: 1, pick: 0, pay: 0,
    });
    expect(resolved.canPrepare).toBe(false);
    expect(resolved.readyToCook).toBe(false);
    expect(resolved.totalMissing).toBe(1);
    expect(resolved.totalBuy).toBe(1);

    const waterState = defaultPhysicalInventory(CHAR);
    addStack(waterState, 'stk_rice', 'rice', 1, PANTRY);
    addStack(waterState, 'stk_bottled', 'bottled_water', 2, FRIDGE);
    const wList = deriveRecipeShoppingList(waterState, 'home:steamed_rice', undefined, CHAR)!;
    expect(wList.totalMissing).toBe(0);
    expect(wList.readyToCook).toBe(true);
    expect(lineOf(wList, 'rice')).toMatchObject({ need: 1, pantry: 1, missing: 0, readyToStore: 0 });
    expect(lineOf(wList, 'staple:water')).toMatchObject({
      en: 'Tap water', zh: '自来水', need: 1, missing: 0, buy: 0, pick: 0, pay: 0, freeStaple: true,
      fridge: 0, pantry: 0, bags: 0, hands: 0, tray: 0, inPickup: 0, inUnpaidCart: 0,
    });
    expect(wList.lines.some((l) => l.sku === 'bottled_water' || l.sku === 'staple:flour')).toBe(false);
    const wResolved = resolveKitchenSources(waterState, CHAR, 'home:steamed_rice')!;
    expect(wResolved.lines.map((l) => l.sku)).toEqual(['rice']);
    expect(wResolved.lines[0]).toMatchObject({
      need: 1, fridge: 0, pantry_cabinet: 1, bag: 0, hand: 0, tray: 0, missing: 0, buy: 0, pick: 0, pay: 0, owned: 1,
    });
    expect(wResolved.waterLine).toMatchObject({
      sku: 'staple:water', en: 'Tap water', zh: '自来水', need: 1, owned: 0, missing: 0, buy: 0, pick: 0, pay: 0, freeStaple: true,
    });
    expect(wResolved.lines.some((l) => l.sku === 'bottled_water')).toBe(false);
    expect(wResolved.canPrepare).toBe(true);
    expect(wResolved.readyToCook).toBe(true);
    expect(wResolved.totalMissing).toBe(0);
    expect(wResolved.trayMatches).toBe(false);
    expect(wResolved.canStart).toBe(false);
    expect(waterState.stacks.find((s) => s.stackId === 'stk_bottled')?.quantity).toBe(2);
  });

  it('面粉从购物车→领取台→装备包→托盘：清单与来源核算一致，并区分 pay/pick/buy 与 canStart', () => {
    let state = defaultPhysicalInventory(CHAR);
    addStack(state, 'stk_sausage', 'sausage', 1, FRIDGE);
    addStack(state, 'stk_egg', 'egg', 1, FRIDGE);

    const list0 = deriveRecipeShoppingList(state, 'home:sausage_pancake', undefined, CHAR)!;
    expect(lineOf(list0, 'flour')).toMatchObject({ need: 1, missing: 1, buy: 1, pick: 0, pay: 0 });
    const res0 = resolveKitchenSources(state, CHAR, 'home:sausage_pancake')!;
    expect(res0.lines.find((l) => l.sku === 'flour')).toMatchObject({ need: 1, missing: 1, buy: 1, pick: 0, pay: 0 });

    // 未付款车：buy=0、pay=1、missing=1，不能下锅
    const list1 = deriveRecipeShoppingList(state, 'home:sausage_pancake', { flour: 1 }, CHAR)!;
    expect(lineOf(list1, 'flour')).toMatchObject({
      missing: 1, inCarriedBags: 0, inUnpaidCart: 1, buy: 0, pick: 0, pay: 1,
    });
    expect(list1.totalMissing).toBe(1);
    expect(list1.readyToCook).toBe(false);
    const res1 = resolveKitchenSources(state, CHAR, 'home:sausage_pancake', { flour: 1 })!;
    expect(res1.lines.find((l) => l.sku === 'flour')).toMatchObject({
      missing: 1, inUnpaidCart: 1, buy: 0, pick: 0, pay: 1,
    });
    expect(res1.totalPay).toBe(1);
    expect(res1.totalBuy).toBe(0);
    expect(res1.canPrepare).toBe(false);
    // 他人购物车不计入当前玩家
    const resOtherCart = resolveKitchenSources(state, CHAR, 'home:sausage_pancake', {
      characterId: OTHER,
      counts: { flour: 1 },
    })!;
    expect(resOtherCart.lines.find((l) => l.sku === 'flour')).toMatchObject({
      inUnpaidCart: 0, pay: 0, buy: 1,
    });

    // 结账后进入领取台：pick=1、pay=0、buy=0，不催重买也不能直接下锅
    addStack(state, 'stk_flour_pickup', 'flour', 1, {
      kind: 'pickup_counter', mapId: 'supermarket', orderId: 'ord_66',
    });
    const list2 = deriveRecipeShoppingList(state, 'home:sausage_pancake', { flour: 1 }, CHAR)!;
    expect(lineOf(list2, 'flour')).toMatchObject({
      missing: 1, inPickup: 1, inUnpaidCart: 1, buy: 0, pick: 1, pay: 0,
    });
    const res2 = resolveKitchenSources(state, CHAR, 'home:sausage_pancake', { flour: 1 })!;
    expect(res2.lines.find((l) => l.sku === 'flour')).toMatchObject({
      missing: 1, inPickup: 1, inUnpaidCart: 1, buy: 0, pick: 1, pay: 0, pickupMaps: ['supermarket'],
    });
    expect(res2.totalPick).toBe(1);
    expect(res2.totalPay).toBe(0);
    expect(res2.canPrepare).toBe(false);

    // 取回放进已装备双肩包：missing=0，可备菜但不能直接开做
    const eq = equipBagInState(state, STARTER_BACKPACK_ID, 'back');
    expect(eq.ok).toBe(true);
    if (!eq.ok) return;
    state = eq.next;
    const pickupIdx = state.stacks.findIndex((s) => s.stackId === 'stk_flour_pickup');
    state.stacks[pickupIdx] = {
      ...state.stacks[pickupIdx]!,
      location: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
    };
    const list3 = deriveRecipeShoppingList(state, 'home:sausage_pancake', { flour: 1 }, CHAR)!;
    expect(lineOf(list3, 'flour')).toMatchObject({
      missing: 0, bags: 1, inPickup: 0, inUnpaidCart: 1, buy: 0, pick: 0, pay: 0,
    });
    expect(list3.totalMissing).toBe(0);
    expect(list3.readyToCook).toBe(true);
    const res3 = resolveKitchenSources(state, CHAR, 'home:sausage_pancake', { flour: 1 })!;
    expect(res3.lines.find((l) => l.sku === 'flour')).toMatchObject({
      missing: 0, bag: 1, inPickup: 0, inUnpaidCart: 1, buy: 0, pick: 0, pay: 0,
    });
    expect(res3.canPrepare).toBe(true);
    expect(res3.readyToCook).toBe(true);
    expect(res3.trayMatches).toBe(false);
    expect(res3.canStart).toBe(false);

    // 移至当前会话托盘：T=1、B=0；托盘精确匹配且手空才 canStart
    state.stacks[pickupIdx] = {
      ...state.stacks[pickupIdx]!,
      location: { kind: 'kitchen_tray', sessionId: 'ks_tray_runtime' },
    };
    state.kitchenV1 = {
      v: 1,
      session: {
        id: 'ks_tray_runtime', rev: 1, mode: 'guide', recipeKey: 'home:sausage_pancake',
        phase: 'collect', anchor: 'fridge',
        lines: [{
          stackId: 'stk_flour_pickup', origin: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
          originalStackId: 'stk_flour_orig',
        }],
        createdAt: NOW,
      },
      counts: {}, works: [], visit: null,
    };
    const list4 = deriveRecipeShoppingList(state, 'home:sausage_pancake', undefined, CHAR)!;
    expect(lineOf(list4, 'flour')).toMatchObject({ missing: 0, tray: 1, bags: 0 });
    const res4 = resolveKitchenSources(state, CHAR, 'home:sausage_pancake')!;
    expect(res4.lines.find((l) => l.sku === 'flour')).toMatchObject({ missing: 0, tray: 1, bag: 0 });
    expect(res4.trayMatches).toBe(false);
    expect(res4.canStart).toBe(false);
    const res5 = resolveKitchenSources(state, CHAR, 'home:sausage_pancake', undefined, {
      sausage: 1, egg: 1, flour: 1,
    })!;
    expect(res5.trayMatches).toBe(true);
    expect(res5.handsFree).toBe(true);
    expect(res5.canStart).toBe(true);
    state.hands.left_hand = { kind: 'umbrella', itemId: 'umbrella_basic', open: false };
    const res6 = resolveKitchenSources(state, CHAR, 'home:sausage_pancake', undefined, {
      sausage: 1, egg: 1, flour: 1,
    })!;
    expect(res6.handsFree).toBe(false);
    expect(res6.canStart).toBe(false);
  });

  it('来源隔离：他人/未装备包/餐桌/地面/领取台/托盘/错位手槽/成品排除；推荐按 T→H→F→P→B 与 stackId', () => {
    const state = defaultPhysicalInventory(CHAR);
    addStack(state, 'stk_h_b', 'flour', 1, { kind: 'hand', slot: 'left_hand' });
    addStack(state, 'stk_h_a', 'egg', 1, { kind: 'hand', slot: 'right_hand' });
    state.hands.left_hand = { kind: 'stack', stackId: 'stk_h_b' };
    state.hands.right_hand = { kind: 'stack', stackId: 'stk_h_a' };
    addStack(state, 'stk_f_2', 'flour', 1, FRIDGE);
    addStack(state, 'stk_f_1', 'flour', 1, FRIDGE);
    addStack(state, 'stk_p_1', 'flour', 1, PANTRY);
    // 已装备双肩包 + 未装备帆布包
    const eq = equipBagInState(state, STARTER_BACKPACK_ID, 'back');
    expect(eq.ok).toBe(true);
    if (!eq.ok) return;
    const s = eq.next;
    addStack(s, 'stk_b_1', 'flour', 1, { kind: 'bag', bagId: STARTER_BACKPACK_ID });
    addStack(s, 'stk_b_uneq', 'flour', 1, { kind: 'bag', bagId: STARTER_TOTE_ID });
    addStack(s, 'stk_t_1', 'flour', 1, { kind: 'kitchen_tray', sessionId: 'ks_rec' });
    s.kitchenV1 = {
      v: 1,
      session: {
        id: 'ks_rec', rev: 1, mode: 'guide', recipeKey: 'home:sausage_pancake',
        phase: 'collect', anchor: 'fridge',
        lines: [{
          stackId: 'stk_t_1', origin: { kind: 'home_container', containerId: 'fridge' },
          originalStackId: 'stk_orig',
        }],
        createdAt: NOW,
      },
      counts: {}, works: [], visit: null,
    };
    addStack(s, 'stk_other_flour', 'flour', 1, FRIDGE, OTHER);
    addStack(s, 'stk_table_flour', 'flour', 1, { kind: 'home_container', containerId: 'dining_table' });
    addStack(s, 'stk_pick_flour', 'flour', 1, { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'ord_2' });
    addStack(s, 'stk_world_flour', 'flour', 1, { kind: 'world', mapId: 'home', x: 1, y: 2 });
    addStack(s, 'stk_treat', 'tomato_egg', 1, FRIDGE, CHAR, 'treat');
    addStack(s, 'stk_ghost_hand', 'flour', 1, { kind: 'hand', slot: 'right_hand' });

    expect(kitchenSourceStacks(s, CHAR).map((x) => x.stackId)).toEqual([
      'stk_h_a', 'stk_h_b', 'stk_f_1', 'stk_f_2', 'stk_p_1', 'stk_b_1',
    ]);
    expect(kitchenSourceStacks(s, OTHER).map((x) => x.stackId)).toEqual(['stk_other_flour']);
    expect(kitchenSourceStacks(s, 'c_nobody')).toEqual([]);

    const resolved = resolveKitchenSources(s, CHAR, 'home:sausage_pancake')!;
    expect(resolved.lines.find((l) => l.sku === 'sausage')).toMatchObject({ need: 1, missing: 1, buy: 1 });
    expect(resolved.lines.find((l) => l.sku === 'egg')).toMatchObject({
      need: 1, hand: 1, owned: 1, missing: 0, buy: 0,
    });
    const flour = resolved.lines.find((l) => l.sku === 'flour')!;
    expect(flour).toMatchObject({
      need: 1, owned: 6, fridge: 2, pantry_cabinet: 1, bag: 1, hand: 1, tray: 1,
      inPickup: 1, missing: 0, buy: 0, pick: 0, pay: 0,
    });
    expect(flour.candidates.map((c) => `${c.origin}:${c.stackId}`)).toEqual([
      'T:stk_t_1', 'H:stk_h_b', 'F:stk_f_1', 'F:stk_f_2', 'P:stk_p_1', 'B:stk_b_1',
    ]);
    // 清单同口径：他人栈/未装备包/餐桌/地面/错位手槽/成品都不计入
    const list = deriveRecipeShoppingList(s, 'home:sausage_pancake', undefined, CHAR)!;
    expect(lineOf(list, 'flour')).toMatchObject({
      need: 1, fridge: 2, pantry: 1, bags: 1, hands: 1, tray: 1, inPickup: 1,
      missing: 0, buy: 0, pick: 0, pay: 0,
    });
    expect(lineOf(list, 'egg')).toMatchObject({ need: 1, hands: 1, missing: 0 });
    expect(lineOf(list, 'sausage')).toMatchObject({ need: 1, missing: 1, buy: 1 });

    const first = recommendKitchenSource(s, CHAR, 'home:sausage_pancake', 'flour');
    expect(first).toMatchObject({ stackId: 'stk_t_1', sku: 'flour', origin: 'T' });
    expect(first?.location).toEqual({ kind: 'kitchen_tray', sessionId: 'ks_rec' });
    expect(recommendKitchenSource(s, CHAR, 'home:sausage_pancake', 'flour', 'stk_f_2')).toMatchObject({
      stackId: 'stk_f_2', origin: 'F', location: { kind: 'home_container', containerId: 'fridge' },
    });
    // 手选不存在/不属于本人来源时回退首个合法来源
    expect(recommendKitchenSource(s, CHAR, 'home:sausage_pancake', 'flour', 'stk_other_flour')).toMatchObject({
      stackId: 'stk_t_1', origin: 'T',
    });
    expect(recommendKitchenSource(s, CHAR, 'home:sausage_pancake', 'flour', 'stk_b_uneq')).toMatchObject({
      stackId: 'stk_t_1', origin: 'T',
    });
    expect(recommendKitchenSource(s, CHAR, 'home:sausage_pancake', 'egg')).toMatchObject({
      stackId: 'stk_h_a', origin: 'H',
    });
    expect(recommendKitchenSource(s, CHAR, 'home:sausage_pancake', 'staple:water')).toBeNull();
    expect(recommendKitchenSource(s, CHAR, 'home:sausage_pancake', 'bottled_water')).toBeNull();
    expect(recommendKitchenSource(s, CHAR, 'home:not_real', 'flour')).toBeNull();
    expect(recommendKitchenSource(s, '', 'home:sausage_pancake', 'flour')).toBeNull();
  });
});
