import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BAKERY_TREAT_PRICES, HOME_CONTAINER_SPECS, HOME_DISH_MAP, SUPERMARKET_SKU_CATALOG, containerAcceptsStack,
  defaultPhysicalInventory, type InventoryStack,
} from '../../../../shared/inventory/inventory';
import { petCanEatMeal, picnicMeals } from '../../../src/activities/home/diningStage';
import { bindMealVisits, carriedHumanMeals, inviteMeal, isHumanHomeMeal, tableFoodStacks, tableMealStacks } from '../../../src/activities/home/mealVisit';
import { diningTableLabel, renderTableSettings } from '../../../src/renderers/home/roomScene';
import { renderServedFoodSVG, type ServedFood } from '../../../src/renderers/inventory/servedFood';
import type { Game } from '../../../src/game';
import type { EconomyGatewayResult } from '../../../src/storage/economyGateway';
import * as kitchenGateway from '../../../src/storage/kitchenGateway';
import { SceneScope } from '../../../src/ui/scope';
import { worldNpcs } from '../../../src/ui/scene/actor/worldNpcs';
import { freshSave, loadContent } from '../../helpers';

const content = loadContent();
const ownerId = 'dining-test';

function portion(stackId: string, location: InventoryStack['location'], sku = 'tomato_egg'): InventoryStack {
  return { stackId, location, sku, ownerId, itemKind: 'treat', quantity: 1 };
}

function gameWithMeals() {
  const save = freshSave(content, ownerId);
  const inventory = defaultPhysicalInventory(ownerId);
  inventory.bags = [
    { instanceId: 'carried', ownerId, defId: 'carry.backpack.basic', location: { kind: 'equipped', slot: 'back' } },
    { instanceId: 'at_home', ownerId, defId: 'carry.backpack.basic', location: { kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack' } },
  ];
  inventory.backBagId = 'carried';
  inventory.stacks = [
    portion('table', { kind: 'home_container', containerId: 'dining_table' }),
    portion('fridge', { kind: 'home_container', containerId: 'fridge' }),
    portion('pet_table', { kind: 'home_container', containerId: 'dining_table' }, 'pet_fish_feast'),
    portion('bag_meal', { kind: 'bag', bagId: 'carried' }),
    portion('pet_bag', { kind: 'bag', bagId: 'carried' }, 'pet_fish_feast'),
    portion('home_bag_meal', { kind: 'bag', bagId: 'at_home' }),
    portion('hand_meal', { kind: 'hand', slot: 'left_hand' }),
    portion('hand_mismatch', { kind: 'hand', slot: 'right_hand' }),
    portion('prepared_tray', { kind: 'kitchen_tray', sessionId: 'active' }),
  ];
  inventory.hands.left_hand = { kind: 'stack', stackId: 'hand_meal' };
  save.inventory.physical = inventory;
  save.npcs.friendship.claire = 2;
  return { game: { save, sessionGeneration: 1 } as unknown as Game, inventory };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('66 号真实用餐入口', () => {
  it('餐桌接收的每个合法 SKU 都有实物美术，七款面包房作品各有区分', () => {
    const table = { kind: 'home_container', containerId: 'dining_table' } as const;
    const foods: ServedFood[] = [
      ...[...HOME_DISH_MAP.keys(), ...Object.keys(BAKERY_TREAT_PRICES)].map(sku => ({ itemKind: 'treat' as const, sku, quantity: 1 })),
      ...SUPERMARKET_SKU_CATALOG.filter(({ id }) => containerAcceptsStack(table, 'pantry', id).ok)
        .map(({ id }) => ({ itemKind: 'pantry' as const, sku: id, quantity: 1 })),
    ];
    const desserts = new Set<string>();
    for (const food of foods) {
      const art = renderServedFoodSVG(content, food, 48);
      expect(art, food.sku).toMatch(/<path|<rect|<ellipse/);
      const served = renderTableSettings(content, [food]);
      expect(served, food.sku).toContain('data-table-portion="0"');
      expect(served, food.sku).toContain('data-table-count="1"');
      if (food.itemKind === 'pantry') expect(art).toContain(`data-kitchen-sku="${food.sku}"`);
      else if (HOME_DISH_MAP.has(food.sku)) expect(art).toContain('data-k66-dish-subject=');
      else desserts.add(art.replace(/aria-label="[^"]*"/g, ''));
    }
    expect(desserts.size).toBe(Object.keys(BAKERY_TREAT_PRICES).length);
  });

  it('满桌十二份逐盘可辨，图案不重叠、不越出桌面，桌沿份数与双语说明同步', () => {
    const quantity = HOME_CONTAINER_SPECS.dining_table.capacityUnits;
    const stacks = [{ itemKind: 'pantry' as const, sku: 'apple', quantity }];
    const table = renderTableSettings(content, stacks);
    const tiles = [...table.matchAll(/data-table-portion="\d+" transform="translate\(([-\d.]+) ([-\d.]+)\)"><svg[^>]*width="([\d.]+)"/g)]
      .map(([, x, y, size]) => ({ x: +x, y: +y, size: +size }));
    expect(tiles).toHaveLength(12);
    expect(table).toContain('data-table-count="12"');
    expect(table).toContain('×12');
    expect(diningTableLabel(stacks)).toBe('Dining Table · 12 servings · 高餐桌，共 12 份');
    for (const [i, tile] of tiles.entries()) {
      expect(tile.x).toBeGreaterThanOrEqual(-54);
      expect(tile.x + tile.size).toBeLessThanOrEqual(54);
      expect(tile.y).toBeGreaterThanOrEqual(-79);
      expect(tile.y + tile.size).toBeLessThanOrEqual(-30);
      for (const other of tiles.slice(0, i)) {
        expect(Math.max(Math.abs(tile.x - other.x), Math.abs(tile.y - other.y))).toBeGreaterThanOrEqual(tile.size);
      }
    }
  });

  it('每份餐保留各自的摆盘与外观，超出三盘继续排布，转出后按剩余份数重画', () => {
    const { game, inventory } = gameWithMeals();
    const meal: InventoryStack = {
      ...inventory.stacks[0]!,
      dishLook: {
        workId: 'dining-look',
        look: { plate: 0, pieces: 4, mix: 0, browning: 1, water: 0, points: [{ x: 12, y: 34 }] },
      },
    };
    inventory.stacks[0] = meal;
    inventory.stacks.push(
      { ...meal, stackId: 'second-work', dishLook: { ...meal.dishLook!, workId: 'second-work' } },
      { ...portion('bread', meal.location, 'bread'), itemKind: 'pantry', quantity: 2 },
      { ...portion('foreign', meal.location), ownerId: 'other' },
    );
    const render = () => renderTableSettings(content, tableFoodStacks(game));
    const first = render();
    expect(first.match(/data-table-portion="/g)).toHaveLength(5);
    expect(first.match(/data-k66-dish-subject="tomato-egg"/g)).toHaveLength(2);
    expect(first.match(/data-k66-dish-subject="fish-feast"/g)).toHaveLength(1);
    expect(first.match(/#e5a442/g)).toHaveLength(2);
    expect(first.match(/viewBox="-48 -48 96 96"/g)).toHaveLength(2);
    expect(new Set(Array.from(first.matchAll(/ id="([^"]+)"/g), hit => hit[1])).size).toBe(first.match(/ id="/g)?.length);
    expect(tableMealStacks(game).map(stack => stack.stackId)).toEqual(['table', 'pet_table', 'second-work']);
    inventory.stacks = inventory.stacks.filter(stack => stack.stackId !== 'second-work');
    expect(render().match(/data-table-portion="/g)).toHaveLength(4);
    inventory.stacks = inventory.stacks.filter(stack => !tableFoodStacks(game).includes(stack));
    expect(render()).toContain('data-table-empty');
    expect(render()).not.toContain('data-table-portion');
  });

  it('桌上只展示本桌已落位的餐，冷藏、托盘与包内食物各留在原位', () => {
    const { game, inventory } = gameWithMeals();
    inventory.stacks.push({ ...portion('other_owner', { kind: 'home_container', containerId: 'dining_table' }), ownerId: 'other' });
    expect(tableMealStacks(game).map((stack) => stack.stackId)).toEqual(['table', 'pet_table']);
    expect(tableMealStacks(game).filter(isHumanHomeMeal).map((stack) => stack.stackId)).toEqual(['table']);
  });

  it('同场赠餐只取真实手持和已装备包，野餐只取选中的实际随身包', () => {
    const { game } = gameWithMeals();
    expect(carriedHumanMeals(game).map((stack) => stack.stackId)).toEqual(['bag_meal', 'hand_meal']);
    expect(picnicMeals(game, 'carried').map((stack) => stack.stackId)).toEqual(['bag_meal']);
    expect(picnicMeals(game, 'at_home')).toEqual([]);
  });

  it('宠物餐按菜谱物种白名单，不能作为人类赠餐', () => {
    const { game } = gameWithMeals();
    const treat = tableMealStacks(game).find((stack) => stack.stackId === 'pet_table')!;
    expect(petCanEatMeal(treat, 'cat')).toBe(true);
    expect(petCanEatMeal(treat, 'duck')).toBe(true);
    expect(petCanEatMeal(treat, 'rabbit')).toBe(false);
    expect(isHumanHomeMeal(treat)).toBe(false);
  });

  it('离开小屋后到达的访问回执不会发布邀请或借调居民', async () => {
    const { game } = gameWithMeals();
    const scope = new SceneScope();
    vi.stubGlobal('window', { location: { hash: '#/home' } });
    vi.spyOn(worldNpcs, 'hasLease').mockReturnValue(false);
    vi.spyOn(worldNpcs, 'placement').mockReturnValue({
      kind: 'act', mapId: 'town', x: 0, y: 0, facing: 'down', activity: 'observe', alpha: 1,
      legIndex: 0, entryId: 'observe',
      leg: { kind: 'act', mapId: 'town', at: { mapId: 'town', anchorId: 'door_home', x: 0, y: 0, facing: 'down' },
        facing: 'down', activity: 'observe', start: 0, end: 10, entryId: 'observe' },
    });
    const submit = vi.spyOn(kitchenGateway, 'submitKitchen');
    const participant = vi.spyOn(worldNpcs, 'requestParticipant');
    let finishAccess!: (receipt: EconomyGatewayResult) => void;
    const access = new Promise<EconomyGatewayResult>((resolve) => { finishAccess = resolve; });
    vi.spyOn(kitchenGateway, 'enterKitchen').mockReturnValue(access);
    bindMealVisits(game, scope);
    const pending = inviteMeal(game, 'claire');
    scope.dispose();
    const projection = {} as Extract<EconomyGatewayResult, { ok: true }>['projection'];
    finishAccess({ ok: true, commandId: 'access', replayed: false, projection });
    await expect(pending).resolves.toBe(false);
    expect(submit).not.toHaveBeenCalled();
    expect(participant).not.toHaveBeenCalled();
  });
});

