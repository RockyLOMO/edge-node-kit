/**
 * 66 号 §2.3 / §6.3：自选甜品普通面粉来源核算（shared/bakerySources）。
 * 覆盖 28 道甜品用量、手持/已装备包来源与稳定顺序、满手、家中未带、未装备包/他人/非携带位置排除。
 */
import { describe, expect, it } from 'vitest';
import { bakeryFlourCount } from '../../../../shared/kitchen/bakeryFlour';
import { bakeryFlourSources } from '../../../../shared/kitchen/bakerySources';
import {
  defaultPhysicalInventory,
  type EquipmentSlot,
  type HandSlot,
  type InventoryStack,
  type PhysicalInventoryState,
  type StackLocation,
} from '../../../../shared/inventory/inventory';
import { loadContent } from '../../helpers';

const content = loadContent();
const CHAR = 'c_bakery_66';
const OTHER = 'c_other_66';

function newState(): PhysicalInventoryState {
  return defaultPhysicalInventory(CHAR);
}

function equipBag(
  state: PhysicalInventoryState,
  bagId: string,
  defId: 'carry.backpack.basic' | 'carry.handbag.large',
  slot: EquipmentSlot,
): void {
  const bag = {
    instanceId: bagId,
    defId,
    ownerId: CHAR,
    location: { kind: 'equipped' as const, slot },
  };
  const idx = state.bags.findIndex((b) => b.instanceId === bagId);
  if (idx >= 0) state.bags[idx] = bag;
  else state.bags.push(bag);
  if (slot === 'back') state.backBagId = bagId;
  else state.hands[slot] = { kind: 'bag', bagId };
}

function addStack(
  state: PhysicalInventoryState,
  stackId: string,
  location: StackLocation,
  quantity = 1,
  opts: { sku?: string; ownerId?: string } = {},
): InventoryStack {
  const st: InventoryStack = {
    stackId,
    itemKind: 'pantry',
    sku: opts.sku ?? 'flour',
    quantity,
    ownerId: opts.ownerId ?? CHAR,
    location,
  };
  state.stacks.push(st);
  return st;
}

function holdStack(
  state: PhysicalInventoryState,
  stackId: string,
  slot: HandSlot,
  opts: { sku?: string } = {},
): void {
  addStack(state, stackId, { kind: 'hand', slot }, 1, opts);
  state.hands[slot] = { kind: 'stack', stackId };
}

function withEquippedBackpack(): PhysicalInventoryState {
  const state = newState();
  equipBag(state, 'bag_pack', 'carry.backpack.basic', 'back');
  return state;
}

describe('66 号 §2.3 面包房自选甜品普通面粉来源', () => {
  it('28 道甜品的 required 与 recipes.json 普通面粉用量逐项一致，合法配方按需取料', () => {
    const recipes = content.raw.recipes.recipes;
    expect(recipes).toHaveLength(28);

    const state = withEquippedBackpack();
    addStack(state, 'stk_pack_flour', { kind: 'bag', bagId: 'bag_pack' }, 5);

    const byRequired = new Map<number, number>();
    for (const recipe of recipes) {
      const flourOf = recipe.ingredients
        .filter((ing) => ing.id === 'flour')
        .reduce((sum, ing) => sum + ing.count, 0);
      expect(bakeryFlourCount(recipe.id), recipe.id).toBe(flourOf);

      const src = bakeryFlourSources(state, CHAR, recipe.id);
      expect(src.required, recipe.id).toBe(flourOf);
      expect(src.carried, recipe.id).toBe(5);
      expect(src.home, recipe.id).toBe(0);
      byRequired.set(src.required, (byRequired.get(src.required) ?? 0) + 1);
      if (flourOf === 0) {
        expect(src.sourceLines, recipe.id).toEqual([]);
      } else {
        const expected = flourOf === 2
          ? [{ stackId: 'stk_pack_flour', qty: 2 as const }]
          : [{ stackId: 'stk_pack_flour', qty: 1 as const }];
        expect(src.sourceLines, recipe.id).toEqual(expected);
      }
    }
    expect(byRequired.get(0)).toBe(17);
    expect(byRequired.get(1)).toBe(4);
    expect(byRequired.get(2)).toBe(7);
  });

  it('手持优先于已装备包，同处按 stackId 字典序稳定取足；单栈最多 2 份且只取所需', () => {
    const state = withEquippedBackpack();
    equipBag(state, 'bag_hand', 'carry.handbag.large', 'left_hand');
    // 双手都拿满：左手装备手提包，右手持面粉；逆序插入验证按 stackId 稳定排序
    holdStack(state, 'stk_hand_z', 'right_hand');
    addStack(state, 'stk_bag_b', { kind: 'bag', bagId: 'bag_hand' }, 2);
    addStack(state, 'stk_bag_a', { kind: 'bag', bagId: 'bag_pack' }, 3);

    const two = bakeryFlourSources(state, CHAR, 'cake'); // required=2
    expect(two.required).toBe(2);
    expect(two.carried).toBe(6);
    expect(two.home).toBe(0);
    expect(two.sourceLines).toEqual([
      { stackId: 'stk_hand_z', qty: 1 },
      { stackId: 'stk_bag_a', qty: 1 },
    ]);

    const one = bakeryFlourSources(state, CHAR, 'cupcake'); // required=1
    expect(one.sourceLines).toEqual([{ stackId: 'stk_hand_z', qty: 1 }]);

    // 同处双手按 stackId 字典序；单栈 2 份合为一行 qty=2
    const hands = withEquippedBackpack();
    holdStack(hands, 'stk_hand_z', 'left_hand');
    holdStack(hands, 'stk_hand_a', 'right_hand');
    expect(bakeryFlourSources(hands, CHAR, 'shortcake').sourceLines).toEqual([
      { stackId: 'stk_hand_a', qty: 1 },
      { stackId: 'stk_hand_z', qty: 1 },
    ]);

    const single = withEquippedBackpack();
    addStack(single, 'stk_bag_only', { kind: 'bag', bagId: 'bag_pack' }, 5);
    expect(bakeryFlourSources(single, CHAR, 'pretzel').sourceLines).toEqual([
      { stackId: 'stk_bag_only', qty: 2 },
    ]);
    expect(bakeryFlourSources(single, CHAR, 'tart').sourceLines).toEqual([
      { stackId: 'stk_bag_only', qty: 1 },
    ]);
  });

  it('满手（手持其他物/双手工具占用）时已装备包仍可用，虚假手位与托盘中的面粉不计', () => {
    const state = withEquippedBackpack();
    addStack(state, 'stk_pack_flour', { kind: 'bag', bagId: 'bag_pack' }, 2);
    holdStack(state, 'stk_apple_l', 'left_hand', { sku: 'apple' });
    equipBag(state, 'bag_hand', 'carry.handbag.large', 'right_hand');
    // 手槽实际拿着苹果与小包，位置却写着手中的面粉栈必须排除
    addStack(state, 'stk_ghost_hand', { kind: 'hand', slot: 'left_hand' }, 2);

    const fullHands = bakeryFlourSources(state, CHAR, 'waffle');
    expect(fullHands).toEqual({
      required: 2,
      carried: 2,
      home: 0,
      sourceLines: [{ stackId: 'stk_pack_flour', qty: 2 }],
    });

    // 双手工具（厨房托盘/推车）占用时，手中的面粉也不可直接使用；已装备包不受影响
    holdStack(state, 'stk_real_hand', 'right_hand');
    // 真实手持 + 包内共 3 份：手持优先
    expect(bakeryFlourSources(state, CHAR, 'waffle').sourceLines).toEqual([
      { stackId: 'stk_real_hand', qty: 1 },
      { stackId: 'stk_pack_flour', qty: 1 },
    ]);
    state.hands.left_hand = null;
    state.hands.right_hand = null;
    state.hands.twoHandTool = { kind: 'tray', refId: 'kitchen_1', mapId: 'home' };
    expect(bakeryFlourSources(state, CHAR, 'waffle')).toEqual({
      required: 2,
      carried: 2,
      home: 0,
      sourceLines: [{ stackId: 'stk_pack_flour', qty: 2 }],
    });
  });

  it('家中冰箱/食品柜只计入 home（未携带不补缺），其他容器、他人与领取台/地面/托盘都不计', () => {
    const state = newState();
    addStack(state, 'stk_fridge', { kind: 'home_container', containerId: 'fridge' }, 2);
    addStack(state, 'stk_pantry', { kind: 'home_container', containerId: 'pantry_cabinet' }, 1);
    addStack(state, 'stk_table', { kind: 'home_container', containerId: 'dining_table' }, 5);
    addStack(state, 'stk_toybox', { kind: 'home_container', containerId: 'toybox' }, 5);
    addStack(state, 'stk_bookshelf', { kind: 'home_container', containerId: 'bookshelf' }, 5);
    addStack(state, 'stk_other_fridge', { kind: 'home_container', containerId: 'fridge' }, 4, { ownerId: OTHER });
    addStack(state, 'stk_pickup', { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'ord_1' }, 4);
    addStack(state, 'stk_world', { kind: 'world', mapId: 'home', x: 1, y: 2 }, 4);
    addStack(state, 'stk_tray', { kind: 'kitchen_tray', sessionId: 'kitchen_1' }, 4);

    const homeOnly = bakeryFlourSources(state, CHAR, 'cake');
    expect(homeOnly).toEqual({ required: 2, carried: 0, home: 3, sourceLines: [] });

    // 手里只带 1 份：家中仍有 3 份也不能补成 2 份
    holdStack(state, 'stk_hand_one', 'left_hand');
    expect(bakeryFlourSources(state, CHAR, 'cake')).toEqual({
      required: 2,
      carried: 1,
      home: 3,
      sourceLines: [],
    });
    expect(bakeryFlourSources(state, CHAR, 'cupcake').sourceLines).toEqual([
      { stackId: 'stk_hand_one', qty: 1 },
    ]);

    // 背包再带 2 份：行只来自手持与已装备包，家中 3 份仍只显示
    equipBag(state, 'bag_pack', 'carry.backpack.basic', 'back');
    addStack(state, 'stk_pack', { kind: 'bag', bagId: 'bag_pack' }, 2);
    const carried = bakeryFlourSources(state, CHAR, 'cake');
    expect(carried.carried).toBe(3);
    expect(carried.home).toBe(3);
    expect(carried.sourceLines).toEqual([
      { stackId: 'stk_hand_one', qty: 1 },
      { stackId: 'stk_pack', qty: 1 },
    ]);
  });

  it('未装备包与归属不符的栈全部排除；装备后才成为可提交来源', () => {
    const state = newState();
    // 默认双肩包挂在玄关挂架（未装备）
    addStack(state, 'stk_rack_bag', { kind: 'bag', bagId: 'bag_starter_backpack' }, 5);
    // 衣柜里的包、地上的包、他人装备的包
    state.bags.push({ instanceId: 'bag_wardrobe', defId: 'carry.handbag.large', ownerId: CHAR, location: { kind: 'home_storage', containerId: 'wardrobe' } });
    addStack(state, 'stk_wardrobe_bag', { kind: 'bag', bagId: 'bag_wardrobe' }, 2);
    state.bags.push({ instanceId: 'bag_floor', defId: 'carry.backpack.basic', ownerId: CHAR, location: { kind: 'world', mapId: 'home', x: 0, y: 0 } });
    addStack(state, 'stk_floor_bag', { kind: 'bag', bagId: 'bag_floor' }, 2);
    state.bags.push({ instanceId: 'bag_other', defId: 'carry.backpack.basic', ownerId: OTHER, location: { kind: 'equipped', slot: 'back' } });
    addStack(state, 'stk_in_other_bag', { kind: 'bag', bagId: 'bag_other' }, 2);
    // 自己已装备包内却属于他人的栈
    equipBag(state, 'bag_pack', 'carry.backpack.basic', 'back');
    addStack(state, 'stk_other_owner_in_pack', { kind: 'bag', bagId: 'bag_pack' }, 2, { ownerId: OTHER });

    expect(bakeryFlourSources(state, CHAR, 'cake')).toEqual({
      required: 2,
      carried: 0,
      home: 0,
      sourceLines: [],
    });

    // 把挂在玄关的基础双肩包真正背上后，原先包内面粉才成为可提交来源
    equipBag(state, 'bag_starter_backpack', 'carry.backpack.basic', 'back');
    expect(bakeryFlourSources(state, CHAR, 'cupcake')).toEqual({
      required: 1,
      carried: 5,
      home: 0,
      sourceLines: [{ stackId: 'stk_rack_bag', qty: 1 }],
    });
  });

  it('非法配方恒无可提交行；调用只读不修改库存状态', () => {
    const state = withEquippedBackpack();
    addStack(state, 'stk_pack_flour', { kind: 'bag', bagId: 'bag_pack' }, 2);
    const before = JSON.stringify(state);

    for (const invalid of [
      '',
      'unknown_recipe',
      'flour',
      'milk',
      'rice_flour',
      '__proto__',
      'constructor',
      'toString',
      'home:cake',
      'bakery:cake',
    ]) {
      expect(bakeryFlourCount(invalid), invalid).toBe(-1);
      expect(bakeryFlourSources(state, CHAR, invalid), invalid).toEqual({
        required: -1,
        carried: 0,
        home: 0,
        sourceLines: [],
      });
    }
    expect(bakeryFlourSources(state, CHAR, 42 as unknown as string)).toEqual({
      required: -1,
      carried: 0,
      home: 0,
      sourceLines: [],
    });

    // 非字符串 characterId 也不得误计
    expect(bakeryFlourSources(state, '', 'cake').sourceLines).toEqual([]);
    expect(bakeryFlourSources(state, OTHER, 'cake').sourceLines).toEqual([]);

    const ok = bakeryFlourSources(state, CHAR, 'cookie');
    expect(ok.sourceLines).toEqual([{ stackId: 'stk_pack_flour', qty: 2 }]);
    expect(JSON.stringify(state)).toBe(before);
  });
});
