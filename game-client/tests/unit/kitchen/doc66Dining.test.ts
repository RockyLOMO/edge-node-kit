import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BAKERY_TREAT_PRICES, HOME_CONTAINER_SPECS, HOME_DISH_MAP, SUPERMARKET_SKU_CATALOG, containerAcceptsStack,
  defaultKitchenState, defaultPhysicalInventory, type InventoryStack,
} from '../../../../shared/inventory/inventory';
import { petCanEatMeal, picnicMeals } from '../../../src/activities/home/diningStage';
import { bindMealVisits, carriedHumanMeals, giftTableMeal, guestChair, inviteMeal, isHumanHomeMeal, mealInvitationStatus, seatedMealGuest, tableFoodStacks, tableMealStacks, type MealRoom } from '../../../src/activities/home/mealVisit';
import { buildHomeEntityRegistry, HOME_CALIBRATED_INSTANCES, homeChairsFor } from '../../../src/core/scene/home/homeEntities';
import { HOME_DINING_SEATS } from '../../../src/core/scene/navigation/worldAnchors';
import { chooseChair, seatedFacingToward } from '../../../src/core/interaction/seats';
import { humanActorInnerMarkup } from '../../../src/ui/scene/actor/worldActorNode';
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

function diningRoom() {
  const registry = buildHomeEntityRegistry({ extendedHome: true, placed: [], defs: new Map() });
  const host = { position: HOME_DINING_SEATS[0].seat, chair: undefined as string | undefined };
  const room = {
    hostPosition: () => host.position,
    hostChair: () => host.chair,
    registry: () => registry,
    onMoment: vi.fn(),
  } satisfies MealRoom;
  return { registry, host, room };
}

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
    vi.spyOn(worldNpcs, 'visitAvailability').mockReturnValue('ready');
    const leave = vi.spyOn(kitchenGateway, 'leaveKitchen').mockResolvedValue(undefined);
    const submit = vi.spyOn(kitchenGateway, 'submitKitchen');
    const participant = vi.spyOn(worldNpcs, 'requestParticipant');
    let finishAccess!: (receipt: EconomyGatewayResult) => void;
    const access = new Promise<EconomyGatewayResult>((resolve) => { finishAccess = resolve; });
    vi.spyOn(kitchenGateway, 'enterKitchen').mockReturnValue(access);
    bindMealVisits(game, scope, diningRoom().room);
    const pending = inviteMeal(game, 'claire');
    scope.dispose();
    const projection = {} as Extract<EconomyGatewayResult, { ok: true }>['projection'];
    finishAccess({ ok: true, commandId: 'access', replayed: false, projection });
    await expect(pending).resolves.toBe(false);
    expect(leave).toHaveBeenCalledExactlyOnceWith(game, 'home');
    expect(submit).not.toHaveBeenCalled();
    expect(participant).not.toHaveBeenCalled();
  });

  it('邀请回执迟到只取消本次邀约，离开时不借人、不消耗餐食', async () => {
    const { game, inventory } = gameWithMeals();
    const scope = new SceneScope();
    vi.stubGlobal('window', { location: { hash: '#/home' } });
    vi.spyOn(worldNpcs, 'visitAvailability').mockReturnValue('ready');
    const participant = vi.spyOn(worldNpcs, 'requestParticipant');
    const leave = vi.spyOn(kitchenGateway, 'leaveKitchen').mockResolvedValue(undefined);
    const receipt = { ok: true, commandId: 'invitation', replayed: false, projection: {} } as EconomyGatewayResult;
    vi.spyOn(kitchenGateway, 'enterKitchen').mockResolvedValue(receipt);
    const submit = vi.spyOn(kitchenGateway, 'submitKitchen').mockImplementation(async (_, command) => {
      if (command.kind !== 'kitchen_visit') throw new Error('Unexpected meal command');
      if (command.op === 'invite') {
        scope.dispose();
        inventory.kitchenV1 = defaultKitchenState();
        inventory.kitchenV1.visit = { id: 'late', npcId: command.npcId, status: 'invited', expiresAt: Date.now() + 600_000 };
      }
      return receipt;
    });
    bindMealVisits(game, scope, diningRoom().room);
    await expect(inviteMeal(game, 'claire')).resolves.toBe(false);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenLastCalledWith(game, { kind: 'kitchen_visit', op: 'cancel', npcId: 'claire', visitId: 'late' });
    expect(leave).toHaveBeenCalledExactlyOnceWith(game, 'home');
    expect(participant).not.toHaveBeenCalled();
    expect(tableMealStacks(game).filter(isHumanHomeMeal)).toHaveLength(1);
  });
});

describe('74 小屋餐访与实际座位', () => {
  it('主客用同一份实体选座，拒绝未关联、已搬走、占用或不可达的椅子', () => {
    const [left, right] = HOME_DINING_SEATS;
    const { registry, host, room } = diningRoom();
    expect(homeChairsFor('vanity')).toEqual([]);
    const availability = vi.spyOn(worldNpcs, 'visitAvailability').mockReturnValue('ready');
    expect(chooseChair(HOME_DINING_SEATS, registry, host.position, 'sit', () => true)).toBe(left);
    expect(guestChair(room, 'claire').chair).toBe(right);
    host.position = right.seat;
    expect(guestChair(room, 'claire').chair).toBe(left);
    expect(seatedFacingToward(left.seat, right.seat)).toBe('right');
    expect(seatedFacingToward(right.seat, left.seat)).toBe('left');
    host.chair = right.owner;
    availability.mockImplementation((_, stop) => stop.anchorId === left.approachId ? 'route' : 'ready');
    expect(guestChair(room, 'claire')).toEqual({ state: 'route', chair: undefined });
    host.chair = undefined;
    expect(guestChair(room, 'claire').chair).toBe(right);
    availability.mockReturnValue('ready');
    const instance = HOME_CALIBRATED_INSTANCES.find(c => c.instanceId === left.instanceId)!;
    registry.updateInstance({ ...instance, transform: { ...instance.transform, x: instance.transform.x - 45 } });
    expect(guestChair(room, 'claire').chair).toBe(right);
    registry.removeInstance(right.instanceId);
    expect(guestChair(room, 'claire')).toEqual({ state: 'seat', chair: undefined });
  });

  it.each(['left','right'] as const)('坐姿 %s 侧的勺子握在近手，不抢双手已有物品，告别保持坐姿', facing => {
    const art = { look: null, seated: true, seatedFacing: facing, seatContact: true } as const;
    for (const gesture of ['scoop', 'taste'] as const) {
      const html = humanActorInnerMarkup(content, { ...art, gesture });
      expect(html).toContain('data-pose="sit"');
      expect(html.match(/data-gesture-prop="spoon"/g)).toHaveLength(1);
      expect(html).toContain(`data-hand-side="${facing}"`);
      const occupied = humanActorInnerMarkup(content, { ...art, gesture, prop: 'tray' });
      expect(occupied).not.toContain('data-gesture-prop="spoon"');
    }
    const waving = humanActorInnerMarkup(content, { ...art, gesture: 'wave' });
    expect(waving).toContain('data-pose="sit"');
    expect(waving).toContain('data-gesture="wave"');
    expect(waving).not.toContain('data-gesture-prop="spoon"');
  });

  function invited() {
    const { game, inventory } = gameWithMeals();
    const { room, registry, host } = diningRoom();
    const scope = new SceneScope();
    vi.stubGlobal('window', { location: { hash: '#/home' } });
    const lease = { npcId: 'claire', owner: 'home-meal', taskId: 'guest', serial: 47, kind: 'resident_customer', roleId: 'meal_guest' } as const;
    vi.spyOn(worldNpcs, 'visitAvailability').mockReturnValue('ready');
    const request = vi.spyOn(worldNpcs, 'requestParticipant').mockReturnValue({ ok: true, handle: lease });
    vi.spyOn(worldNpcs, 'leaseHandle').mockReturnValue(lease);
    const seated = vi.spyOn(worldNpcs, 'leaseSeated').mockReturnValue(false);
    const release = vi.spyOn(worldNpcs, 'endLease').mockReturnValue(true);
    const receipt = { ok: true, commandId: 'accepted', replayed: false, projection: {} } as EconomyGatewayResult;
    vi.spyOn(kitchenGateway, 'enterKitchen').mockResolvedValue(receipt);
    vi.spyOn(kitchenGateway, 'leaveKitchen').mockResolvedValue(undefined);
    vi.spyOn(kitchenGateway, 'hasPendingKitchen').mockReturnValue(false);
    const kitchen = inventory.kitchenV1 = defaultKitchenState();
    const submit = vi.spyOn(kitchenGateway, 'submitKitchen').mockImplementation(async (_, command) => {
      if (command.kind === 'kitchen_visit') {
        if (command.op === 'invite') kitchen.visit = { id: lease.taskId, npcId: lease.npcId, status: 'invited', expiresAt: Date.now() + 600_000 };
        else if (command.op === 'arrive') kitchen.visit = { ...kitchen.visit!, status: 'seated' };
        else kitchen.visit = null;
      } else if (command.kind === 'kitchen_gift') {
        kitchen.visit = { ...kitchen.visit!, status: 'served' };
        inventory.stacks = inventory.stacks.filter(s => s.stackId !== command.stackId);
      }
      return receipt;
    });
    const meals = bindMealVisits(game, scope, room);
    return { game, scope, host, registry, room, request, meals, submit, release, seated, lease };
  }

  it('邀请后换椅立即撤销原预留，不能提前送餐或切图重复取消', async () => {
    const { game, host, registry, meals, scope, request, submit, release, lease } = invited();
    const [left, right] = HOME_DINING_SEATS;
    host.position = right.seat;
    host.chair = right.owner;
    expect(await inviteMeal(game, lease.npcId)).toBe(true);
    expect(request.mock.calls[0][0].stops[0].seat).toEqual(left.reservation);
    expect(meals.reserved(left.owner)).toBe(true);
    expect(meals.reserved(right.owner)).toBe(false);
    expect(await giftTableMeal(game, 'table')).toBe(false);
    registry.removeInstance(left.instanceId);
    meals.tick(100);
    expect(meals.reserved(left.owner)).toBe(false);
    expect(release).toHaveBeenCalledExactlyOnceWith(lease.npcId, lease);
    expect(submit).toHaveBeenLastCalledWith(game, expect.objectContaining({ op: 'cancel', visitId: lease.taskId }));
    expect(tableMealStacks(game).filter(isHumanHomeMeal)).toHaveLength(1);
    scope.dispose();
    await Promise.resolve();
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('主人变向，来客跟随；已坐稳才可赠餐，等回执后用勺、告别、只起身交还一次', async () => {
    const { game, scope, host, room, meals, submit, release, seated, lease } = invited();
    const [left, right] = HOME_DINING_SEATS;
    const contact = () => meals.seatContact(right.reservation, lease.npcId);
    expect(await inviteMeal(game, lease.npcId)).toBe(true);
    expect(contact()?.facing).toBe('left');
    host.position = { ...right.seat, x: right.seat.x + 80 };
    expect(contact()?.facing).toBe('right');
    expect(meals.seatContact(left.reservation, lease.npcId)).toBeUndefined();
    seated.mockReturnValue(true);
    meals.tick(100);
    await vi.waitFor(() => expect(seatedMealGuest(game)?.status).toBe('seated'));
    expect(mealInvitationStatus(game, lease.npcId).state).toBe('seated');
    expect(contact()?.gesture).toBeUndefined();
    const served = giftTableMeal(game, 'table');
    expect(await giftTableMeal(game, 'table')).toBe(false);
    expect(await served).toBe(true);
    meals.tick(100);
    expect(contact()?.gesture).toBe('taste');
    meals.tick(1700);
    expect(contact()?.gesture).toBe('scoop');
    meals.tick(26_000);
    expect(contact()?.gesture).toBe('wave');
    expect(room.onMoment.mock.calls).toEqual([[lease.npcId, 'eating'], [lease.npcId, 'farewell']]);
    expect(release).not.toHaveBeenCalled();
    meals.tick(2300);
    expect(release).toHaveBeenCalledExactlyOnceWith(lease.npcId, lease);
    expect(meals.reserved(right.owner)).toBe(false);
    expect(submit.mock.calls.map(([, c]) => c.kind === 'kitchen_visit' ? c.op : c.kind)).toEqual(['invite','arrive','kitchen_gift','leave']);
    scope.dispose();
    expect(release).toHaveBeenCalledTimes(1);
  });
});

