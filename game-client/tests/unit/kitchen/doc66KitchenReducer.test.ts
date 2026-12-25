/**
 * 66 号 §2.2 / §5 / §6：共享厨房纯 reducer 与来源核算定向回归（shared/kitchen + inventory + protocol）。
 *
 * 覆盖：
 * - resolveKitchenSources / deriveRecipeShoppingList：F/P/B/H/T 合法来源、L/C 分列、自来水单列、
 *   排除未装备包/他人/餐桌生料/地面/错位手槽/异会话托盘；推荐来源顺序与手选优先；
 * - 真实 prepare → cook → deliver：番茄炒蛋从冰箱取料、端到灶台、合法步骤图出锅、落位餐桌/冰箱/包；
 * - 库存缺口与容量：松饼/海鲜面缺少面粉的 buy/pick/pay、用后再次缺粉、餐桌 12 / 冰箱 96 / 包容量、
 *   120 栈上限拆分保护、托盘容量常量；
 * - 双手：端盘前双手必须空闲（包/伞/魔杖/推车均阻挡）、移动后只写双手工具不写两份手引用、
 *   手持鸡蛋可先入盘再端盘、放回/打包清手引用；
 * - 取消无损：整栈/拆栈/手槽/包来源放回、原位合并、原容器满时回退替代位、prepared 退回 collect；
 * - 原子拒绝：过期 rev、非法命令/目标、批量退料一件无处可放整批失败、非法孤儿托盘/会话；
 * - 旧单字段 cook_recipe 拒绝（UPDATE_REQUIRED）。
 */
import { describe, expect, it } from 'vitest';
import {
  applyKitchenCommand,
  planKitchenReturn,
  recommendKitchenSource,
  resolveKitchenSources,
  type KitchenCommandContext,
  type KitchenCommandResult,
} from '../../../../shared/kitchen/kitchen';
import {
  BAG_CATALOG,
  HOME_CONTAINER_SPECS,
  HOME_DISH_MAP,
  KITCHEN_TRAY_MAX_SLOTS,
  KITCHEN_TRAY_MAX_UNITS,
  MAX_STACKS,
  STARTER_BACKPACK_ID,
  STARTER_TOTE_ID,
  SUPERMARKET_SKU_MAP,
  clonePhysicalInventory,
  defaultPhysicalInventory,
  deriveRecipeShoppingList,
  sizeUnitsOfItem,
  type BagDefId,
  type DishLook,
  type HandSlot,
  type InventoryStack,
  type KitchenMode,
  type KitchenSession,
  type PhysicalInventoryState,
  type StackDishLook,
  type StackLocation,
} from '../../../../shared/inventory/inventory';
import type {
  CookRecipeCommandPayload,
  EconomyCommandPayload,
  KitchenDeliverCommandPayload,
  KitchenDeliverDest,
  KitchenMoveCommandPayload,
  KitchenMoveTarget,
  KitchenReturnCommandPayload,
  KitchenTakeCommandPayload,
} from '../../../../shared/protocol';
import { kitchenSteps } from '../../../../shared/kitchen/kitchenRecipes';

const CHAR = 'c_kitchen_66';
const OTHER = 'c_other_66';
const ACCESS = 'access_home_66';
const T0 = 1_700_000_000_000;

const LOOK_A: DishLook = {
  plate: 0,
  pieces: 4,
  mix: 0,
  browning: 1,
  water: 0,
  points: [{ x: 12, y: 34 }],
};

type OkResult = Extract<KitchenCommandResult, { ok: true }>;

function detailOf<T = Record<string, unknown>>(res: OkResult): T {
  return res.detail as T;
}

interface AddStackOptions {
  stackId: string;
  sku: string;
  quantity?: number;
  location: StackLocation;
  itemKind?: InventoryStack['itemKind'];
  ownerId?: string;
  dishLook?: StackDishLook;
}

function addStack(state: PhysicalInventoryState, opts: AddStackOptions): InventoryStack {
  const stack: InventoryStack = {
    stackId: opts.stackId,
    itemKind: opts.itemKind ?? 'pantry',
    sku: opts.sku,
    quantity: opts.quantity ?? 1,
    ownerId: opts.ownerId ?? CHAR,
    location: opts.location,
    ...(opts.dishLook ? { dishLook: opts.dishLook } : {}),
  };
  state.stacks.push(stack);
  return stack;
}

function equipBag(
  state: PhysicalInventoryState,
  bagId: string,
  defId: BagDefId,
  slot: 'left_hand' | 'right_hand' | 'back',
  ownerId = CHAR,
): void {
  const bag = {
    instanceId: bagId,
    defId,
    ownerId,
    location: { kind: 'equipped' as const, slot },
  };
  const idx = state.bags.findIndex((b) => b.instanceId === bagId);
  if (idx >= 0) state.bags[idx] = bag;
  else state.bags.push(bag);
  if (slot === 'back') state.backBagId = bagId;
  else state.hands[slot] = { kind: 'bag', bagId };
}

function recipePrice(dishId: string): number {
  const dish = HOME_DISH_MAP.get(dishId);
  if (!dish) throw new Error(`missing dish ${dishId}`);
  return Object.entries(dish.ingredients).reduce((sum, [sku, qty]) => {
    const def = SUPERMARKET_SKU_MAP.get(sku);
    if (!def) throw new Error(`missing sku ${sku}`);
    return sum + def.price * qty;
  }, 0);
}

function putInHand(
  state: PhysicalInventoryState,
  stackId: string,
  sku: string,
  slot: HandSlot = 'right_hand',
  quantity = 1,
  itemKind: InventoryStack['itemKind'] = 'pantry',
): void {
  addStack(state, { stackId, sku, quantity, itemKind, location: { kind: 'hand', slot } });
  state.hands[slot] = { kind: 'stack', stackId };
}

function stepIds(dishId: string): string[] {
  return kitchenSteps(dishId).map((step) => step.id);
}

/** 断言失败、错误码与「输入状态完全未被修改」。 */
function expectFail(
  state: PhysicalInventoryState,
  command: EconomyCommandPayload,
  code: string,
  ctx: KitchenCommandContext,
): KitchenCommandResult {
  const before = clonePhysicalInventory(state);
  const result = applyKitchenCommand(state, command, ctx);
  expect(result.ok, `${command.kind} 应失败并返回 ${code}`).toBe(false);
  if (!result.ok) expect(result.code, `${command.kind} 错误码`).toBe(code);
  expect(state, `${command.kind} 失败后原状态必须保持不变`).toEqual(before);
  return result;
}

let ctxSeq = 0;
function makeCtx(overrides: Partial<KitchenCommandContext> = {}): KitchenCommandContext {
  ctxSeq += 1;
  return {
    characterId: CHAR,
    commandId: `cmd_test_${ctxSeq}`,
    now: T0 + ctxSeq,
    newId: `new_test_${ctxSeq}`,
    ...overrides,
  };
}

/** 串联真实厨房会话的测试夹具：自动跟踪 sessionId/rev 并记录每步命令编号。 */
class Flow {
  state: PhysicalInventoryState;
  private seq = 0;
  private baseNow: number;

  constructor(state: PhysicalInventoryState, baseNow = T0) {
    this.state = state;
    this.baseNow = baseNow;
  }

  private nextCtx(overrides: Partial<KitchenCommandContext> = {}): KitchenCommandContext {
    this.seq += 1;
    return {
      characterId: CHAR,
      commandId: `cmd_flow_${this.seq}`,
      now: this.baseNow + this.seq,
      newId: `new_flow_${this.seq}`,
      ...overrides,
    };
  }

  ok(command: EconomyCommandPayload, overrides: Partial<KitchenCommandContext> = {}): OkResult {
    const res = applyKitchenCommand(this.state, command, this.nextCtx(overrides));
    if (!res.ok) throw new Error(`expected ok for ${command.kind}, got ${res.code}`);
    this.state = res.state;
    return res;
  }

  fail(command: EconomyCommandPayload, code: string, overrides: Partial<KitchenCommandContext> = {}): KitchenCommandResult {
    const before = clonePhysicalInventory(this.state);
    const res = applyKitchenCommand(this.state, command, this.nextCtx(overrides));
    expect(res.ok, `${command.kind} 应失败并返回 ${code}`).toBe(false);
    if (!res.ok) expect(res.code, `${command.kind} 错误码`).toBe(code);
    expect(this.state, `${command.kind} 失败后原状态必须保持不变`).toEqual(before);
    return res;
  }

  session(): KitchenSession {
    const s = this.state.kitchenV1?.session;
    if (!s) throw new Error('expected active kitchen session');
    return s;
  }

  take(
    sourceStackId: string,
    mode: KitchenMode,
    recipeKey: string | null,
    session?: { sessionId: string; rev: number },
  ): OkResult {
    const cmd: KitchenTakeCommandPayload = {
      kind: 'kitchen_take',
      accessId: ACCESS,
      sourceStackId,
      mode,
      recipeKey,
      ...(session ?? {}),
    };
    return this.ok(cmd);
  }

  move(session: { id: string; rev: number }, to: KitchenMoveTarget, recipeKey?: string | null): OkResult {
    const cmd: KitchenMoveCommandPayload = {
      kind: 'kitchen_move',
      accessId: ACCESS,
      sessionId: session.id,
      rev: session.rev,
      to,
      ...(recipeKey !== undefined ? { recipeKey } : {}),
    };
    return this.ok(cmd);
  }

  cook(
    dishId: string,
    session: { id: string; rev: number },
    look: DishLook = LOOK_A,
    completedIds: string[] = stepIds(dishId.replace(/^home:/, '')),
    overrides: Partial<KitchenCommandContext> = {},
  ): OkResult {
    const cmd: CookRecipeCommandPayload = {
      kind: 'cook_recipe',
      accessId: ACCESS,
      dishId,
      sessionId: session.id,
      rev: session.rev,
      look,
      completedIds,
    };
    return this.ok(cmd, overrides);
  }

  deliver(session: { id: string; rev: number }, outputId: string, dest: KitchenDeliverDest): OkResult {
    const cmd: KitchenDeliverCommandPayload = {
      kind: 'kitchen_deliver',
      accessId: ACCESS,
      sessionId: session.id,
      rev: session.rev,
      outputId,
      dest,
    };
    return this.ok(cmd);
  }

  returnItems(session: { id: string; rev: number }, stackIds: string[], targets: StackLocation[]): OkResult {
    const cmd: KitchenReturnCommandPayload = {
      kind: 'kitchen_return',
      accessId: ACCESS,
      sessionId: session.id,
      rev: session.rev,
      stackIds,
      targets,
    };
    return this.ok(cmd);
  }

  /** 取齐一组食材 → 端起 → 放到灶台 → 完成合法步骤与外观；返回出锅回执。 */
  cookRecipe(
    dishId: string,
    ingredientStackIds: string[],
    mode: KitchenMode = 'guide',
    look: DishLook = LOOK_A,
  ): OkResult {
    const key = `home:${dishId}`;
    this.take(ingredientStackIds[0]!, mode, key);
    for (let i = 1; i < ingredientStackIds.length; i += 1) {
      const s = this.session();
      this.take(ingredientStackIds[i]!, mode, key, { sessionId: s.id, rev: s.rev });
    }
    let session = this.session();
    this.move({ id: session.id, rev: session.rev }, 'hands');
    session = this.session();
    this.move({ id: session.id, rev: session.rev }, 'counter');
    session = this.session();
    return this.cook(dishId, { id: session.id, rev: session.rev }, look, stepIds(dishId));
  }
}

function fridge(): StackLocation {
  return { kind: 'home_container', containerId: 'fridge' };
}

function pantry(): StackLocation {
  return { kind: 'home_container', containerId: 'pantry_cabinet' };
}

function diningTable(): StackLocation {
  return { kind: 'home_container', containerId: 'dining_table' };
}

function bagLocation(bagId: string): StackLocation {
  return { kind: 'bag', bagId };
}

function totalPantryQuantity(state: PhysicalInventoryState, sku: string): number {
  return state.stacks
    .filter((s) => s.itemKind === 'pantry' && s.sku === sku)
    .reduce((sum, s) => sum + s.quantity, 0);
}

function catalogBagCapacity(defId: BagDefId): number {
  const def = BAG_CATALOG.find((b) => b.id === defId);
  if (!def) throw new Error(`missing bag def ${defId}`);
  return def.capacityUnits;
}

// ───────────────────── §2.2 来源核算与缺口 ─────────────────────

describe('66 §2.2 食材来源核算 resolveKitchenSources / deriveRecipeShoppingList', () => {
  it('松饼缺面粉：购物车未付 buy/pay、已付待领 pick、取到已装备包齐备；不催重买也不提前当可下锅', () => {
    const state = defaultPhysicalInventory(CHAR);
    addStack(state, { stackId: 'stk_sausage', sku: 'sausage', location: fridge() });
    addStack(state, { stackId: 'stk_egg', sku: 'egg', location: fridge() });

    const base = resolveKitchenSources(state, CHAR, 'home:sausage_pancake');
    expect(base).not.toBeNull();
    expect(base!.recipeKey).toBe('home:sausage_pancake');
    expect(base!.recipeId).toBe('sausage_pancake');
    expect(base!.en).toBe('Sausage Pancake');
    expect(base!.zh).toBe('香肠松饼');
    expect(base!.icon).toBe('🥞');
    expect(base!.lines.map((l) => l.sku).sort()).toEqual(['egg', 'flour', 'sausage']);
    expect(base!.waterLine).toBeNull();
    const flour0 = base!.lines.find((l) => l.sku === 'flour')!;
    expect(flour0).toMatchObject({
      need: 1, owned: 0, missing: 1, buy: 1, pick: 0, pay: 0,
      fridge: 0, pantry_cabinet: 0, bag: 0, hand: 0, tray: 0, inPickup: 0, inUnpaidCart: 0,
      freeStaple: false,
    });
    expect(flour0.en).toBe('Flour');
    expect(flour0.zh).toBe('面粉');
    expect(flour0.supermarketZoneEn).toBe('Grocery & Dry Food');
    expect(flour0.supermarketZoneZh).toBe('常温货架区');
    expect(base!.totalMissing).toBe(1);
    expect(base!.totalBuy).toBe(1);
    expect(base!.totalPick).toBe(0);
    expect(base!.totalPay).toBe(0);
    expect(base!.canPrepare).toBe(false);
    expect(base!.trayMatches).toBe(false);
    expect(base!.handsFree).toBe(true);
    expect(base!.canStart).toBe(false);
    expect(base!.readyToCook).toBe(false);

    // 拿一袋入未付车：buy=0、pay=1、missing=1，不能下锅
    const inCart = resolveKitchenSources(state, CHAR, 'home:sausage_pancake', { flour: 1 });
    expect(inCart!.lines.find((l) => l.sku === 'flour')).toMatchObject({
      owned: 0, missing: 1, buy: 0, pick: 0, pay: 1, inUnpaidCart: 1,
    });
    expect(inCart!.totalMissing).toBe(1);
    expect(inCart!.totalBuy).toBe(0);
    expect(inCart!.totalPay).toBe(1);
    expect(inCart!.canPrepare).toBe(false);

    // 结账进入领取台：pick=1、pay=0，不催重买；仍未取得实物不能开做
    addStack(state, {
      stackId: 'stk_flour_pickup',
      sku: 'flour',
      location: { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'ord_66' },
    });
    const paidPickup = resolveKitchenSources(state, CHAR, 'home:sausage_pancake', { flour: 1 });
    expect(paidPickup!.lines.find((l) => l.sku === 'flour')).toMatchObject({
      owned: 0, missing: 1, buy: 0, pick: 1, pay: 0, inPickup: 1, inUnpaidCart: 1, pickupMaps: ['supermarket'],
    });
    expect(paidPickup!.totalPick).toBe(1);
    expect(paidPickup!.totalPay).toBe(0);
    expect(paidPickup!.totalBuy).toBe(0);
    expect(paidPickup!.canPrepare).toBe(false);

    // 取到已装备包后 missing=0，可以备菜但还没托盘，不能开始
    state.stacks = state.stacks.filter((s) => s.stackId !== 'stk_flour_pickup');
    equipBag(state, STARTER_BACKPACK_ID, 'carry.backpack.basic', 'back');
    addStack(state, { stackId: 'stk_flour_bag', sku: 'flour', location: bagLocation(STARTER_BACKPACK_ID) });
    const inBag = resolveKitchenSources(state, CHAR, 'home:sausage_pancake');
    expect(inBag!.lines.find((l) => l.sku === 'flour')).toMatchObject({
      owned: 1, missing: 0, buy: 0, pick: 0, pay: 0, bag: 1,
      candidates: [{ stackId: 'stk_flour_bag', origin: 'B', quantity: 1 }],
    });
    expect(inBag!.totalMissing).toBe(0);
    expect(inBag!.canPrepare).toBe(true);
    expect(inBag!.readyToCook).toBe(true);
    expect(inBag!.trayMatches).toBe(false);
    expect(inBag!.handsFree).toBe(true);
    expect(inBag!.canStart).toBe(false);
  });

  it('自来水单列不参与数量相加；瓶装水不替代也不被汤品消耗；无免费面粉', () => {
    const state = defaultPhysicalInventory(CHAR);
    addStack(state, { stackId: 'stk_carrot', sku: 'carrot', location: fridge() });
    addStack(state, { stackId: 'stk_bottle_fridge', sku: 'bottled_water', location: fridge() });
    equipBag(state, STARTER_BACKPACK_ID, 'carry.backpack.basic', 'back');
    addStack(state, { stackId: 'stk_bottle_bag', sku: 'bottled_water', location: bagLocation(STARTER_BACKPACK_ID) });

    const soup = resolveKitchenSources(state, CHAR, 'home:carrot_soup')!;
    expect(soup.lines.map((l) => l.sku)).toEqual(['carrot']);
    expect(soup.lines[0]).toMatchObject({ need: 1, owned: 1, missing: 0, freeStaple: false });
    expect(soup.waterLine).toMatchObject({
      sku: 'staple:water', en: 'Tap water', zh: '自来水', need: 1, owned: 0, missing: 0,
      buy: 0, pick: 0, pay: 0, freeStaple: true, candidates: [],
      supermarketZoneEn: 'Home Kitchen', supermarketZoneZh: '家中厨房',
    });
    expect(soup.totalMissing).toBe(0);
    expect(soup.canPrepare).toBe(true);
    for (const line of soup.lines) expect(line.sku).not.toBe('staple:flour');
    expect(soup.lines.some((l) => l.sku === 'bottled_water')).toBe(false);

    // 清单同口径：水行单列且不计入 totalMissing，瓶装水保持原样
    const list = deriveRecipeShoppingList(state, 'home:carrot_soup', { carrot: 1 }, CHAR)!;
    expect(list.lines.map((l) => l.sku).sort()).toEqual(['carrot', 'staple:water']);
    const water = list.lines.find((l) => l.sku === 'staple:water')!;
    expect(water).toMatchObject({ need: 1, missing: 0, freeStaple: true, buy: 0, pick: 0, pay: 0 });
    expect(list.totalMissing).toBe(0);
    expect(list.readyToCook).toBe(true);
    expect(totalPantryQuantity(state, 'bottled_water')).toBe(2);

    // 海鲜面：水同样只作免费工序存在，面粉仍是必需付费食材
    const empty = defaultPhysicalInventory(OTHER);
    const noodles = resolveKitchenSources(empty, OTHER, 'home:seafood_noodles')!;
    expect(noodles.lines.map((l) => l.sku).sort()).toEqual(['fish', 'flour', 'shrimp']);
    expect(noodles.lines.every((l) => l.missing === 1 && l.buy === 1)).toBe(true);
    expect(noodles.waterLine?.sku).toBe('staple:water');
    expect(noodles.waterLine?.freeStaple).toBe(true);
    expect(noodles.waterLine?.missing).toBe(0);
    expect(noodles.totalMissing).toBe(3);
    expect(noodles.canPrepare).toBe(false);
    // 各自原料总价：香肠松饼 10、海鲜面 19（水免费、无其他免费配料）
    expect(recipePrice('sausage_pancake')).toBe(10);
    expect(recipePrice('seafood_noodles')).toBe(19);
  });

  it('只计本人 F/P/B/H/T；未装备包、他人、餐桌生料、地面、错位手槽、异会话托盘与车/领取口径隔离', () => {
    const state = defaultPhysicalInventory(CHAR);
    equipBag(state, STARTER_BACKPACK_ID, 'carry.backpack.basic', 'back');
    // 番茄：五种合法来源各一份（F 两份测试同处字典序），全部计入 owned
    addStack(state, { stackId: 'stk_tomato_f_b', sku: 'tomato', location: fridge() });
    addStack(state, { stackId: 'stk_tomato_f_a', sku: 'tomato', location: fridge() });
    addStack(state, { stackId: 'stk_tomato_p', sku: 'tomato', location: pantry() });
    addStack(state, { stackId: 'stk_tomato_b', sku: 'tomato', location: bagLocation(STARTER_BACKPACK_ID) });
    addStack(state, { stackId: 'stk_tomato_h', sku: 'tomato', location: { kind: 'hand', slot: 'right_hand' } });
    state.hands.right_hand = { kind: 'stack', stackId: 'stk_tomato_h' };
    addStack(state, { stackId: 'stk_tomato_t', sku: 'tomato', location: { kind: 'kitchen_tray', sessionId: 'ks_src' } });
    state.kitchenV1 = {
      v: 1,
      session: {
        id: 'ks_src', rev: 2, mode: 'guide', recipeKey: 'home:tomato_egg',
        phase: 'collect', anchor: 'fridge',
        lines: [{ stackId: 'stk_tomato_t', origin: { kind: 'home_container', containerId: 'fridge' }, originalStackId: 'stk_tomato_orig' }],
        createdAt: 1,
      },
      counts: {}, works: [], visit: null,
    };
    // 鸡蛋：全部放在不可用位置或属于他人，owned 必须为 0
    addStack(state, { stackId: 'stk_egg_unequipped_bag', sku: 'egg', quantity: 2, location: bagLocation(STARTER_TOTE_ID) });
    addStack(state, { stackId: 'stk_egg_other_owner', sku: 'egg', quantity: 3, ownerId: OTHER, location: fridge() });
    addStack(state, { stackId: 'stk_egg_table', sku: 'egg', quantity: 4, location: diningTable() });
    addStack(state, { stackId: 'stk_egg_world', sku: 'egg', quantity: 5, location: { kind: 'world', mapId: 'home', x: 10, y: 20 } });
    addStack(state, { stackId: 'stk_egg_hand_mismatch', sku: 'egg', quantity: 6, location: { kind: 'hand', slot: 'left_hand' } });
    state.hands.left_hand = { kind: 'stack', stackId: 'stk_ghost_ref' };
    addStack(state, { stackId: 'stk_egg_tray_other', sku: 'egg', quantity: 7, location: { kind: 'kitchen_tray', sessionId: 'ks_other' } });
    addStack(state, {
      stackId: 'stk_egg_pickup_bank', sku: 'egg', quantity: 1,
      location: { kind: 'pickup_counter', mapId: 'bank', orderId: 'ord_b' },
    });
    addStack(state, {
      stackId: 'stk_egg_pickup_market', sku: 'egg', quantity: 1,
      location: { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'ord_s' },
    });
    // 他人领取台不算本人 L
    addStack(state, {
      stackId: 'stk_egg_pickup_other', sku: 'egg', quantity: 9, ownerId: OTHER,
      location: { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'ord_o' },
    });

    const r = resolveKitchenSources(state, CHAR, 'home:tomato_egg', { counts: { egg: 1 }, characterId: CHAR })!;
    const tomato = r.lines.find((l) => l.sku === 'tomato')!;
    expect(tomato).toMatchObject({
      need: 1, owned: 6, missing: 0, buy: 0, pick: 0, pay: 0, tray: 1, hand: 1, fridge: 2, pantry_cabinet: 1, bag: 1,
    });
    expect(tomato.candidates.map((c) => `${c.origin}:${c.stackId}`)).toEqual([
      'T:stk_tomato_t',
      'H:stk_tomato_h',
      'F:stk_tomato_f_a',
      'F:stk_tomato_f_b',
      'P:stk_tomato_p',
      'B:stk_tomato_b',
    ]);
    const egg = r.lines.find((l) => l.sku === 'egg')!;
    expect(egg).toMatchObject({
      need: 1, owned: 0, missing: 1, tray: 0, hand: 0, fridge: 0, pantry_cabinet: 0, bag: 0,
      inPickup: 2, inUnpaidCart: 1, buy: 0, pick: 1, pay: 0,
    });
    expect(egg.pickupMaps).toEqual(['bank', 'supermarket']);
    expect(egg.candidates).toEqual([]);
    expect(r.totalMissing).toBe(1);
    expect(r.canPrepare).toBe(false);
    expect(r.trayMatches).toBe(false);
    expect(r.handsFree).toBe(false);
    expect(r.canStart).toBe(false);

    // 未付车只认当前玩家；错误归属的车被忽略；无领取台时 pay 正好是车中缺口
    const carOnly = defaultPhysicalInventory(CHAR);
    addStack(carOnly, { stackId: 'stk_carrot', sku: 'carrot', location: fridge() });
    const wrongCart = resolveKitchenSources(carOnly, CHAR, 'home:carrot_soup', {
      counts: { carrot: 5 }, characterId: OTHER,
    })!;
    expect(wrongCart.lines.find((l) => l.sku === 'carrot')).toMatchObject({
      owned: 1, missing: 0, inUnpaidCart: 0, buy: 0, pick: 0, pay: 0,
    });
    const emptyKitchen = defaultPhysicalInventory(CHAR);
    const cartPaid = resolveKitchenSources(emptyKitchen, CHAR, 'home:carrot_soup', { carrot: 2 })!;
    expect(cartPaid.lines.find((l) => l.sku === 'carrot')).toMatchObject({
      owned: 0, missing: 1, inUnpaidCart: 2, buy: 0, pick: 0, pay: 1,
    });
    expect(cartPaid.totalPay).toBe(1);
    expect(cartPaid.canPrepare).toBe(false);

    // 托盘覆盖参数（界面预览/测试夹具）与归属校验；托盘不进入候选列表
    const plain = defaultPhysicalInventory(CHAR);
    addStack(plain, { stackId: 'stk_plain_tomato', sku: 'tomato', location: fridge() });
    const withTray = resolveKitchenSources(plain, CHAR, 'home:tomato_egg', undefined, { tomato: 1 })!;
    expect(withTray.lines.find((l) => l.sku === 'tomato')).toMatchObject({ tray: 1, fridge: 1, owned: 2, missing: 0 });
    const wrongTray = resolveKitchenSources(plain, CHAR, 'home:tomato_egg', undefined, {
      characterId: OTHER, counts: { tomato: 1 },
    })!;
    expect(wrongTray.lines.find((l) => l.sku === 'tomato')).toMatchObject({ tray: 0, fridge: 1, owned: 1 });

    // 切角色不串单：另一位角色只看到自己的库存，看不到本角色的合法库存
    const other = resolveKitchenSources(state, OTHER, 'home:tomato_egg')!;
    const otherTomato = other.lines.find((l) => l.sku === 'tomato')!;
    expect(otherTomato).toMatchObject({ owned: 0, missing: 1, buy: 1, pick: 0, pay: 0 });
    expect(otherTomato.candidates).toEqual([]);
    // OTHER 自己冰箱确实有 3 个鸡蛋；只计这一栈，CHAR 的未装备包/餐桌/地面/错位手槽/异会话托盘/领取台都不串入
    const otherEgg = other.lines.find((l) => l.sku === 'egg')!;
    expect(otherEgg).toMatchObject({
      need: 1, owned: 3, missing: 0, buy: 0, pick: 0, pay: 0,
      fridge: 3, pantry_cabinet: 0, bag: 0, hand: 0, tray: 0,
      inPickup: 9, inUnpaidCart: 0, pickupMaps: ['supermarket'],
    });
    expect(otherEgg.candidates).toEqual([
      { stackId: 'stk_egg_other_owner', sku: 'egg', quantity: 3, origin: 'F', location: fridge() },
    ]);
    expect(resolveKitchenSources(state, CHAR, 'home:not_a_dish')).toBeNull();
    expect(resolveKitchenSources(state, CHAR, 'bakery:cake')).toBeNull();
    expect(resolveKitchenSources(state, '', 'home:tomato_egg')).toBeNull();
  });

  it('推荐来源按 T→H→F→P→B、同处 stackId 字典序，手选真实来源优先', () => {
    const state = defaultPhysicalInventory(CHAR);
    equipBag(state, STARTER_BACKPACK_ID, 'carry.backpack.basic', 'back');
    addStack(state, { stackId: 'stk_b_tomato', sku: 'tomato', location: bagLocation(STARTER_BACKPACK_ID) });
    addStack(state, { stackId: 'stk_p_tomato', sku: 'tomato', location: pantry() });
    addStack(state, { stackId: 'stk_f_tomato_z', sku: 'tomato', location: fridge() });
    addStack(state, { stackId: 'stk_f_tomato_a', sku: 'tomato', location: fridge() });
    addStack(state, { stackId: 'stk_h_tomato', sku: 'tomato', location: { kind: 'hand', slot: 'left_hand' } });
    state.hands.left_hand = { kind: 'stack', stackId: 'stk_h_tomato' };

    const first = recommendKitchenSource(state, CHAR, 'home:tomato_egg', 'tomato');
    expect(first).toMatchObject({ stackId: 'stk_h_tomato', origin: 'H', quantity: 1 });
    const preferred = recommendKitchenSource(state, CHAR, 'home:tomato_egg', 'tomato', 'stk_b_tomato');
    expect(preferred).toMatchObject({ stackId: 'stk_b_tomato', origin: 'B' });
    const preferredFridge = recommendKitchenSource(state, CHAR, 'home:tomato_egg', 'tomato', 'stk_f_tomato_a');
    expect(preferredFridge).toMatchObject({ stackId: 'stk_f_tomato_a', origin: 'F' });
    // 手选不存在或不可用的来源时回退推荐首项，不凭空跳过合法来源
    const fallback = recommendKitchenSource(state, CHAR, 'home:tomato_egg', 'tomato', 'stk_not_here');
    expect(fallback).toMatchObject({ stackId: 'stk_h_tomato', origin: 'H' });
    // 只手选一个合法来源，不自动从别处补足
    expect(recommendKitchenSource(state, CHAR, 'home:tomato_egg', 'egg')).toBeNull();
    expect(recommendKitchenSource(state, CHAR, 'home:tomato_egg', 'milk')).toBeNull();
    expect(recommendKitchenSource(state, CHAR, 'home:bad_dish', 'tomato')).toBeNull();
    expect(recommendKitchenSource(state, OTHER, 'home:tomato_egg', 'tomato')).toBeNull();
    expect(recommendKitchenSource(state, '', 'home:tomato_egg', 'tomato')).toBeNull();
  });

  it('deriveRecipeShoppingList 与 resolveKitchenSources 同口径（分位置、缺口、水行、无效 key）', () => {
    const state = defaultPhysicalInventory(CHAR);
    equipBag(state, STARTER_BACKPACK_ID, 'carry.backpack.basic', 'back');
    addStack(state, { stackId: 'stk_sausage_f', sku: 'sausage', location: fridge() });
    addStack(state, { stackId: 'stk_egg_p', sku: 'egg', location: pantry() });
    addStack(state, { stackId: 'stk_egg_hand', sku: 'egg', location: { kind: 'hand', slot: 'right_hand' } });
    state.hands.right_hand = { kind: 'stack', stackId: 'stk_egg_hand' };
    addStack(state, { stackId: 'stk_flour_pick', sku: 'flour', location: { kind: 'pickup_counter', mapId: 'supermarket', orderId: 'o1' } });
    addStack(state, { stackId: 'stk_flour_other', sku: 'flour', ownerId: OTHER, location: fridge() });

    const resolved = resolveKitchenSources(state, CHAR, 'home:sausage_pancake', { flour: 1 })!;
    const list = deriveRecipeShoppingList(state, 'home:sausage_pancake', { flour: 1 }, CHAR)!;
    expect(list.recipeKey).toBe('home:sausage_pancake');
    expect(list.recipeEn).toBe('Sausage Pancake');
    expect(list.recipeZh).toBe('香肠松饼');
    expect(list.totalMissing).toBe(resolved.totalMissing);
    expect(list.readyToCook).toBe(resolved.canPrepare);
    for (const line of list.lines) {
      if (line.freeStaple) {
        expect(resolved.waterLine?.sku).toBe('staple:water');
        expect(line).toMatchObject({ sku: 'staple:water', need: 1, missing: 0, buy: 0, pick: 0, pay: 0 });
        continue;
      }
      const rl = resolved.lines.find((l) => l.sku === line.sku)!;
      expect(line, line.sku).toMatchObject({
        need: rl.need,
        missing: rl.missing,
        buy: rl.buy,
        pick: rl.pick,
        pay: rl.pay,
        fridge: rl.fridge,
        pantry: rl.pantry_cabinet,
        bags: rl.bag,
        hands: rl.hand,
        tray: rl.tray,
        inPickup: rl.inPickup,
        inUnpaidCart: rl.inUnpaidCart,
        freeStaple: false,
      });
      expect(line.inHome).toBe(rl.fridge + rl.pantry_cabinet);
      expect(line.inCarriedBags).toBe(rl.bag + rl.hand);
    }
    expect(list.lines.map((l) => l.sku).sort()).toEqual(['egg', 'flour', 'sausage']);
    expect(list.lines.find((l) => l.sku === 'flour')).toMatchObject({
      buy: 0, pick: 1, pay: 0, inPickup: 1, inUnpaidCart: 1, missing: 1,
    });
    expect(deriveRecipeShoppingList(state, 'home:bad_dish', undefined, CHAR)).toBeNull();
    expect(deriveRecipeShoppingList(state, 'bakery:cake', undefined, CHAR)).toBeNull();
    expect(deriveRecipeShoppingList(state, null, undefined, CHAR)).toBeNull();
  });
});

// ───────────────────── prepare → cook → deliver ─────────────────────

describe('66 §6 prepare / cook / deliver 真实流程', () => {
  it('番茄炒蛋：冰箱取料→托盘→端起→灶台→合法步骤出锅→端上餐桌，全程守恒且记录作品', () => {
    const state = defaultPhysicalInventory(CHAR);
    addStack(state, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(state, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    const f = new Flow(state);
    const initial = clonePhysicalInventory(state);

    const take1 = f.take('stk_tomato', 'guide', 'home:tomato_egg');
    const d1 = detailOf<{
      sessionId: string; rev: number; trayStackId: string; sourceRemaining: number;
      mode: string; recipeKey: string; phase: string; anchor: string;
    }>(take1);
    expect(d1).toMatchObject({
      rev: 1, trayStackId: 'stk_tomato', sourceRemaining: 0,
      mode: 'guide', recipeKey: 'home:tomato_egg', phase: 'collect', anchor: 'fridge',
    });
    const sessionId = d1.sessionId;
    expect(sessionId).toMatch(/^new_flow_/);
    // 原状态对象不被修改；新状态 revision 递增
    expect(initial.stacks.find((s) => s.stackId === 'stk_tomato')!.location).toEqual(fridge());
    expect(f.state.revision).toBe(state.revision + 1);
    expect(f.state.stacks.find((s) => s.stackId === 'stk_tomato')!.location).toEqual({
      kind: 'kitchen_tray', sessionId,
    });

    const mid = resolveKitchenSources(f.state, CHAR, 'home:tomato_egg')!;
    expect(mid.lines.find((l) => l.sku === 'tomato')).toMatchObject({ tray: 1, owned: 1, missing: 0 });
    // 鸡蛋仍在冰箱（owned 1，缺口 0，无需购买），但尚未上盘，所以托盘未匹配、不能开做
    expect(mid.lines.find((l) => l.sku === 'egg')).toMatchObject({
      owned: 1, missing: 0, buy: 0, pick: 0, pay: 0, fridge: 1, tray: 0,
    });
    expect(mid.canPrepare).toBe(true);
    expect(mid.trayMatches).toBe(false);
    expect(mid.handsFree).toBe(true);
    expect(mid.canStart).toBe(false);
    expect(mid.readyToCook).toBe(true);

    const take2 = f.take('stk_egg', 'guide', 'home:tomato_egg', { sessionId, rev: 1 });
    expect(detailOf<{ rev: number; trayStackId: string; sourceRemaining: number }>(take2)).toMatchObject({
      rev: 2, trayStackId: 'stk_egg', sourceRemaining: 0,
    });
    expect(f.session().lines.map((l) => l.stackId).sort()).toEqual(['stk_egg', 'stk_tomato']);
    expect(f.session().lines.every((l) => l.origin.kind === 'home_container' && l.origin.containerId === 'fridge')).toBe(true);
    expect(f.state.stacks.filter((s) => s.location.kind === 'kitchen_tray')).toHaveLength(2);

    const ready = resolveKitchenSources(f.state, CHAR, 'home:tomato_egg')!;
    expect(ready).toMatchObject({
      canPrepare: true, trayMatches: true, handsFree: true, canStart: true, readyToCook: true, totalMissing: 0,
    });
    expect(ready.tray).toEqual({ tomato: 1, egg: 1 });
    expect(ready.lines.find((l) => l.sku === 'tomato')!.candidates[0]).toMatchObject({ origin: 'T', stackId: 'stk_tomato' });

    const toHands = f.move({ id: sessionId, rev: 2 }, 'hands');
    expect(detailOf<{ sessionId: string; rev: number; anchor: string; phase: string; mode: string; recipeKey: string }>(toHands))
      .toMatchObject({ sessionId, rev: 3, anchor: 'hands', phase: 'collect', mode: 'guide', recipeKey: 'home:tomato_egg' });
    expect(f.state.hands.twoHandTool).toEqual({ kind: 'tray', refId: sessionId, mapId: 'home' });
    expect(f.state.hands.left_hand).toBeNull();
    expect(f.state.hands.right_hand).toBeNull();
    expect(resolveKitchenSources(f.state, CHAR, 'home:tomato_egg')!.handsFree).toBe(false);

    const toCounter = f.move({ id: sessionId, rev: 3 }, 'counter');
    expect(detailOf<{ rev: number; anchor: string; phase: string }>(toCounter))
      .toMatchObject({ rev: 4, anchor: 'counter', phase: 'prepared' });
    expect(f.state.hands.twoHandTool).toBeNull();
    expect(resolveKitchenSources(f.state, CHAR, 'home:tomato_egg')!.canStart).toBe(true);

    const cookRes = f.cook('home:tomato_egg', { id: sessionId, rev: 4 }, LOOK_A, stepIds('tomato_egg'));
    const cooked = detailOf<{
      dishId: string; dishKey: string; recipeKey: string; firstTime: boolean; outputId: string; workId: string;
      actualLocation: StackLocation; rev: number;
      domainEvent: { eventId: string; type: string; recipeKey: string; dishKey: string; dishId: string; firstTime: boolean; workId: string; look: DishLook };
    }>(cookRes);
    expect(cooked).toMatchObject({
      dishId: 'tomato_egg', dishKey: 'home:tomato_egg', recipeKey: 'home:tomato_egg', firstTime: true,
      actualLocation: { kind: 'kitchen_tray', sessionId }, rev: 5,
    });
    expect(cooked.workId).toMatch(/^cmd_flow_/);
    const outputId = cooked.outputId;
    expect(cooked.domainEvent).toMatchObject({
      eventId: `ev:${cooked.workId}:cook`, type: 'RecipeCompleted', recipeKey: 'home:tomato_egg',
      dishKey: 'home:tomato_egg', dishId: 'tomato_egg', firstTime: true, workId: cooked.workId, look: LOOK_A,
    });
    const outStack = f.state.stacks.find((s) => s.stackId === outputId)!;
    expect(outStack).toMatchObject({
      itemKind: 'treat', sku: 'tomato_egg', quantity: 1, ownerId: CHAR,
      location: { kind: 'kitchen_tray', sessionId },
      dishLook: { workId: cooked.workId, look: LOOK_A },
    });
    expect(f.state.stacks.filter((s) => s.itemKind === 'pantry')).toHaveLength(0);
    expect(f.state.stacks.filter((s) => s.location.kind === 'kitchen_tray')).toHaveLength(1);
    const afterCookSession = f.session();
    expect(afterCookSession).toMatchObject({
      id: sessionId, rev: 5, phase: 'cooked', anchor: 'counter', lines: [], outputId,
    });
    expect(f.state.kitchenV1!.counts).toEqual({ 'home:tomato_egg': 1 });
    expect(f.state.completedHomeRecipes).toEqual(['home:tomato_egg']);
    expect(f.state.kitchenV1!.works).toHaveLength(1);
    expect(f.state.kitchenV1!.works[0]).toMatchObject({
      workId: cooked.workId, recipeKey: 'home:tomato_egg', look: LOOK_A,
    });
    expect(typeof f.state.kitchenV1!.works[0]!.at).toBe('number');

    // 端上餐桌：只认真实落位，容量与外观保留
    const deliverRes = f.deliver({ id: sessionId, rev: 5 }, outputId, { kind: 'home_container', containerId: 'dining_table' });
    const delivered = detailOf<{
      outputId: string; actualLocation: StackLocation; remainingFreeUnits: number; session: null;
    }>(deliverRes);
    expect(delivered).toMatchObject({
      outputId, actualLocation: { kind: 'home_container', containerId: 'dining_table' },
      remainingFreeUnits: HOME_CONTAINER_SPECS.dining_table.capacityUnits - 1, session: null,
    });
    expect(f.state.kitchenV1!.session).toBeNull();
    expect(f.state.hands.twoHandTool).toBeNull();
    const deliveredStack = f.state.stacks.find((s) => s.stackId === outputId)!;
    expect(deliveredStack.location).toEqual(diningTable());
    expect(deliveredStack.dishLook).toEqual({ workId: cooked.workId, look: LOOK_A });
    expect(f.state.kitchenV1!.works).toHaveLength(1);
    expect(f.state.kitchenV1!.counts).toEqual({ 'home:tomato_egg': 1 });

    // 出锅后不能再次提交 cook 或退生料
    f.fail({
      kind: 'cook_recipe', accessId: ACCESS, dishId: 'tomato_egg', sessionId, rev: 5, look: LOOK_A,
      completedIds: stepIds('tomato_egg'),
    } satisfies CookRecipeCommandPayload, 'KITCHEN_STALE');
  });

  it('旧单字段 cook_recipe 一律拒绝（UPDATE_REQUIRED），不跳过面粉也不改库存', () => {
    const state = defaultPhysicalInventory(CHAR);
    addStack(state, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(state, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    const f = new Flow(state);
    f.take('stk_tomato', 'guide', 'home:tomato_egg');
    const s1 = f.session();
    f.take('stk_egg', 'guide', 'home:tomato_egg', { sessionId: s1.id, rev: s1.rev });
    const s2 = f.session();
    f.move({ id: s2.id, rev: s2.rev }, 'hands');
    const s3 = f.session();
    f.move({ id: s3.id, rev: s3.rev }, 'counter');
    const s4 = f.session();
    expect(s4.phase).toBe('prepared');

    const legacy = { kind: 'cook_recipe', dishId: 'tomato_egg' } as unknown as EconomyCommandPayload;
    f.fail(legacy, 'UPDATE_REQUIRED');
    const missingFields = {
      kind: 'cook_recipe', accessId: ACCESS, dishId: 'tomato_egg', sessionId: s4.id, rev: s4.rev,
    } as unknown as EconomyCommandPayload;
    f.fail(missingFields, 'UPDATE_REQUIRED');
    const missingLook = {
      kind: 'cook_recipe', accessId: ACCESS, dishId: 'tomato_egg', sessionId: s4.id, rev: s4.rev,
      completedIds: stepIds('tomato_egg'),
    } as unknown as EconomyCommandPayload;
    f.fail(missingLook, 'UPDATE_REQUIRED');
    const missingCompleted = {
      kind: 'cook_recipe', accessId: ACCESS, dishId: 'tomato_egg', sessionId: s4.id, rev: s4.rev, look: LOOK_A,
    } as unknown as EconomyCommandPayload;
    f.fail(missingCompleted, 'UPDATE_REQUIRED');
  });

  it('手持鸡蛋先入盘再端盘：单手取料不失败，端盘时双手仍拿包/伞/杖/推车一律 NEED_BOTH_HANDS', () => {
    const state = defaultPhysicalInventory(CHAR);
    addStack(state, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    putInHand(state, 'stk_egg_hand', 'egg', 'right_hand');
    const f = new Flow(state);
    const before = resolveKitchenSources(f.state, CHAR, 'home:tomato_egg')!;
    expect(before.lines.find((l) => l.sku === 'egg')).toMatchObject({ hand: 1, owned: 1, missing: 0 });
    expect(before.canPrepare).toBe(true);
    expect(before.handsFree).toBe(false);
    expect(before.canStart).toBe(false);

    f.take('stk_tomato', 'guide', 'home:tomato_egg');
    const s1 = f.session();
    f.take('stk_egg_hand', 'guide', 'home:tomato_egg', { sessionId: s1.id, rev: s1.rev });
    expect(f.state.hands.right_hand).toBeNull();
    expect(f.state.stacks.find((s) => s.stackId === 'stk_egg_hand')!.location).toEqual({
      kind: 'kitchen_tray', sessionId: s1.id,
    });
    expect(f.session().lines.find((l) => l.stackId === 'stk_egg_hand')!.origin).toEqual({
      kind: 'hand', slot: 'right_hand',
    });
    const ready = resolveKitchenSources(f.state, CHAR, 'home:tomato_egg')!;
    expect(ready).toMatchObject({ canPrepare: true, trayMatches: true, handsFree: true, canStart: true });
    expect(ready.lines.find((l) => l.sku === 'egg')).toMatchObject({ hand: 0, tray: 1, owned: 1, missing: 0 });

    // 以当前托盘状态为母本，逐个占用双手情形都必须被拒绝且不改状态
    const base = clonePhysicalInventory(f.state);
    const session = f.session();
    const moveHandsCmd: KitchenMoveCommandPayload = {
      kind: 'kitchen_move', accessId: ACCESS, sessionId: session.id, rev: session.rev, to: 'hands',
    };
    const blockedVariants: Array<{ label: string; apply: (s: PhysicalInventoryState) => void }> = [
      {
        label: 'hand bag',
        apply: (s) => {
          equipBag(s, 'bag_side', 'carry.handbag.small', 'left_hand');
        },
      },
      {
        label: 'umbrella',
        apply: (s) => {
          s.hands.right_hand = { kind: 'umbrella', itemId: 'umbrella_basic', open: false };
        },
      },
      {
        label: 'wand',
        apply: (s) => {
          s.hands.left_hand = { kind: 'wand', itemId: 'wand_star' };
        },
      },
      {
        label: 'two-hand cart',
        apply: (s) => {
          s.hands.twoHandTool = { kind: 'cart', refId: 'cart_1', mapId: 'supermarket' };
        },
      },
    ];
    for (const variant of blockedVariants) {
      const blocked = clonePhysicalInventory(base);
      variant.apply(blocked);
      expectFail(blocked, moveHandsCmd, 'NEED_BOTH_HANDS', makeCtx());
      expect(resolveKitchenSources(blocked, CHAR, 'home:tomato_egg')!.handsFree, variant.label).toBe(false);
    }

    // 手空后正常端起，且只写一份双手工具引用
    f.move({ id: session.id, rev: session.rev }, 'hands');
    expect(f.state.hands).toEqual({
      left_hand: null, right_hand: null, twoHandTool: { kind: 'tray', refId: session.id, mapId: 'home' },
    });
    expect(f.session().anchor).toBe('hands');
    // 端盘期间不能再到冰箱取料
    const carryState = clonePhysicalInventory(f.state);
    carryState.stacks.push({
      stackId: 'stk_bread', itemKind: 'pantry', sku: 'bread', quantity: 1, ownerId: CHAR, location: fridge(),
    });
    const takeWhileCarrying: KitchenTakeCommandPayload = {
      kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_bread', mode: 'guide',
      recipeKey: 'home:tomato_egg', sessionId: session.id, rev: f.session().rev,
    };
    expectFail(carryState, takeWhileCarrying, 'WRONG_PLACE', makeCtx());
  });

  it('prepare 校验与 create 自由模式：缺料不可端、唯一匹配绑定、非法组合/非食材拒绝', () => {
    const missingState = defaultPhysicalInventory(CHAR);
    addStack(missingState, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(missingState, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    const fm = new Flow(missingState);
    const r1 = fm.take('stk_tomato', 'guide', 'home:tomato_egg');
    const s1 = detailOf<{ sessionId: string; rev: number }>(r1);
    // 缺一份鸡蛋：不能端盘，也不能跳过端起直接上灶台
    fm.fail({
      kind: 'kitchen_move', accessId: ACCESS, sessionId: s1.sessionId, rev: s1.rev, to: 'hands',
    } satisfies KitchenMoveCommandPayload, 'NOT_ENOUGH_INGREDIENTS');
    fm.fail({
      kind: 'kitchen_move', accessId: ACCESS, sessionId: s1.sessionId, rev: s1.rev, to: 'counter',
    } satisfies KitchenMoveCommandPayload, 'WRONG_PLACE');
    // 配方不符立即拒绝第一份之外的错误食材
    fm.fail({
      kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_egg', mode: 'solo', recipeKey: 'home:tomato_egg',
      sessionId: s1.sessionId, rev: s1.rev,
    } satisfies KitchenTakeCommandPayload, 'WRONG_STEP');
    fm.fail({
      kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_egg', mode: 'guide', recipeKey: 'home:sausage_pancake',
      sessionId: s1.sessionId, rev: s1.rev,
    } satisfies KitchenTakeCommandPayload, 'WRONG_STEP');
    // 非法 move.to / 非法 recipeKey 参数
    fm.fail({
      kind: 'kitchen_move', accessId: ACCESS, sessionId: s1.sessionId, rev: s1.rev,
      to: 'table' as unknown as KitchenMoveTarget,
    } as KitchenMoveCommandPayload, 'INVALID_COMMAND');
    fm.fail({
      kind: 'kitchen_move', accessId: ACCESS, sessionId: s1.sessionId, rev: s1.rev, to: 'hands',
      recipeKey: 'home:not_a_dish',
    } satisfies KitchenMoveCommandPayload, 'INVALID_COMMAND');
    // 已配对重新取齐后：带错配方参数端盘也要拒绝
    fm.take('stk_egg', 'guide', 'home:tomato_egg', { sessionId: s1.sessionId, rev: s1.rev });
    const s2 = fm.session();
    fm.fail({
      kind: 'kitchen_move', accessId: ACCESS, sessionId: s2.id, rev: s2.rev, to: 'hands', recipeKey: 'home:fruit_salad',
    } satisfies KitchenMoveCommandPayload, 'WRONG_STEP');
    fm.move({ id: s2.id, rev: s2.rev }, 'hands');
    const s3 = fm.session();
    fm.move({ id: s3.id, rev: s3.rev }, 'counter');
    expect(fm.session()).toMatchObject({ phase: 'prepared', anchor: 'counter', recipeKey: 'home:tomato_egg' });
    // prepared 后不能退回双手端着
    fm.fail({
      kind: 'kitchen_move', accessId: ACCESS, sessionId: fm.session().id, rev: fm.session().rev, to: 'hands',
    } satisfies KitchenMoveCommandPayload, 'WRONG_PLACE');

    // create 未绑定 key：唯一精确匹配自动绑定（白米饭只有 rice + 免费水）
    const riceState = defaultPhysicalInventory(CHAR);
    addStack(riceState, { stackId: 'stk_rice', sku: 'rice', location: fridge() });
    const fc = new Flow(riceState);
    const c1 = detailOf<{ sessionId: string; rev: number; mode: string; recipeKey: null }>(fc.take('stk_rice', 'create', null));
    expect(c1).toMatchObject({ rev: 1, mode: 'create', recipeKey: null });
    expect(fc.session().recipeKey).toBeNull();
    fc.move({ id: c1.sessionId, rev: c1.rev }, 'hands');
    const c2 = fc.move({ id: c1.sessionId, rev: c1.rev + 1 }, 'counter');
    expect(detailOf<{ recipeKey: string; phase: string }>(c2)).toMatchObject({
      recipeKey: 'home:steamed_rice', phase: 'prepared',
    });
    const cooked = fc.cook('steamed_rice', { id: c1.sessionId, rev: c1.rev + 2 });
    expect(detailOf<{ recipeKey: string; firstTime: boolean }>(cooked)).toMatchObject({
      recipeKey: 'home:steamed_rice', firstTime: true,
    });

    // create 绑定配方：多余/无关食材拒绝；未配对不能端盘；绑定与传入 key 不同拒绝
    const boundState = defaultPhysicalInventory(CHAR);
    addStack(boundState, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(boundState, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    addStack(boundState, { stackId: 'stk_bread', sku: 'bread', location: fridge() });
    const fb = new Flow(boundState);
    const b1 = detailOf<{ sessionId: string; rev: number }>(fb.take('stk_tomato', 'create', 'home:tomato_egg'));
    fb.fail({
      kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_bread', mode: 'create', recipeKey: 'home:tomato_egg',
      sessionId: b1.sessionId, rev: b1.rev,
    } satisfies KitchenTakeCommandPayload, 'WRONG_SOURCE');
    fb.fail({
      kind: 'kitchen_move', accessId: ACCESS, sessionId: b1.sessionId, rev: b1.rev, to: 'hands',
    } satisfies KitchenMoveCommandPayload, 'NOT_ENOUGH_INGREDIENTS');
    fb.take('stk_egg', 'create', 'home:tomato_egg', { sessionId: b1.sessionId, rev: b1.rev });
    const b2 = fb.session();
    fb.move({ id: b2.id, rev: b2.rev }, 'hands');
    const b3 = fb.session();
    fb.fail({
      kind: 'kitchen_move', accessId: ACCESS, sessionId: b3.id, rev: b3.rev, to: 'counter', recipeKey: 'home:fruit_salad',
    } satisfies KitchenMoveCommandPayload, 'NOT_ENOUGH_INGREDIENTS');
    const b4 = fb.move({ id: b3.id, rev: b3.rev }, 'counter', 'home:tomato_egg');
    expect(detailOf<{ recipeKey: string; phase: string }>(b4)).toMatchObject({
      recipeKey: 'home:tomato_egg', phase: 'prepared',
    });

    // create 未绑定：超出任何配方的超集拒绝；非 cook_ingredient（瓶装水）不能入盘
    const badCreate = defaultPhysicalInventory(CHAR);
    addStack(badCreate, { stackId: 'stk_dried', sku: 'dried_fish', location: fridge() });
    addStack(badCreate, { stackId: 'stk_egg2', sku: 'egg', location: fridge() });
    const fx = new Flow(badCreate);
    const x1 = detailOf<{ sessionId: string; rev: number }>(fx.take('stk_dried', 'create', null));
    fx.fail({
      kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_egg2', mode: 'create', recipeKey: null,
      sessionId: x1.sessionId, rev: x1.rev,
    } satisfies KitchenTakeCommandPayload, 'WRONG_SOURCE');
    const waterState = defaultPhysicalInventory(CHAR);
    addStack(waterState, { stackId: 'stk_bottle', sku: 'bottled_water', location: fridge() });
    expectFail(
      waterState,
      {
        kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_bottle', mode: 'create', recipeKey: null,
      } satisfies KitchenTakeCommandPayload,
      'WRONG_SOURCE',
      makeCtx(),
    );
  });
});

// ───────────────────── 库存容量、容器边界 ─────────────────────

describe('66 §6.1/6.2 库存容量与容器边界', () => {
  it('常量与 120 栈上限：拆栈需要新栈时满 120 拒绝，整栈移动不额外占槽', () => {
    expect(KITCHEN_TRAY_MAX_SLOTS).toBe(6);
    expect(KITCHEN_TRAY_MAX_UNITS).toBe(8);
    expect(HOME_CONTAINER_SPECS.fridge.capacityUnits).toBe(96);
    expect(HOME_CONTAINER_SPECS.pantry_cabinet.capacityUnits).toBe(80);
    expect(HOME_CONTAINER_SPECS.dining_table.capacityUnits).toBe(12);
    expect(MAX_STACKS).toBe(120);

    const split = defaultPhysicalInventory(CHAR);
    addStack(split, { stackId: 'stk_tomato', sku: 'tomato', quantity: 2, location: fridge() });
    for (let i = 0; i < MAX_STACKS - 1; i += 1) {
      addStack(split, { stackId: `stk_fill_${i}`, sku: 'apple', location: pantry() });
    }
    expect(split.stacks).toHaveLength(MAX_STACKS);
    const splitCmd: KitchenTakeCommandPayload = {
      kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_tomato', mode: 'guide', recipeKey: 'home:tomato_egg',
    };
    expectFail(split, splitCmd, 'NO_SPACE', makeCtx());

    // 空出一个栈位后可拆一份入盘，原栈余 1
    split.stacks.pop();
    expect(split.stacks).toHaveLength(MAX_STACKS - 1);
    const splitOk = applyKitchenCommand(split, splitCmd, makeCtx());
    expect(splitOk.ok).toBe(true);
    if (!splitOk.ok) return;
    expect(splitOk.state.stacks).toHaveLength(MAX_STACKS);
    expect(detailOf<{ sourceRemaining: number; trayStackId: string }>(splitOk)).toMatchObject({ sourceRemaining: 1 });
    expect(splitOk.state.stacks.find((s) => s.stackId === 'stk_tomato')!.quantity).toBe(1);

    // 整栈（数量 1）从冰箱移至托盘只改位置，栈数不变，可在 120 栈时成功
    const whole = defaultPhysicalInventory(CHAR);
    addStack(whole, { stackId: 'stk_tomato_whole', sku: 'tomato', location: fridge() });
    for (let i = 0; i < MAX_STACKS - 1; i += 1) {
      addStack(whole, { stackId: `stk_fill2_${i}`, sku: 'apple', location: pantry() });
    }
    expect(whole.stacks).toHaveLength(MAX_STACKS);
    const wholeRes = applyKitchenCommand(whole, {
      kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_tomato_whole', mode: 'guide', recipeKey: 'home:tomato_egg',
    } satisfies KitchenTakeCommandPayload, makeCtx());
    expect(wholeRes.ok).toBe(true);
    if (wholeRes.ok) expect(wholeRes.state.stacks).toHaveLength(MAX_STACKS);
  });

  it('出锅落位容量：餐桌 12、冰箱 96（含 2 单位成品）、已装备包容量与归属；满位保留盘中熟食', () => {
    expect(catalogBagCapacity('carry.backpack.basic')).toBe(16);
    expect(sizeUnitsOfItem('treat', 'tomato_egg')).toBe(1);
    expect(sizeUnitsOfItem('treat', 'crispy_chicken')).toBe(2);

    // 餐桌恰好剩 11：番茄炒蛋 1 单位成功，剩 0；满 12 时拒绝且保留 cooked 状态
    const tableState = defaultPhysicalInventory(CHAR);
    addStack(tableState, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(tableState, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    const ft = new Flow(tableState);
    const cookT = ft.cookRecipe('tomato_egg', ['stk_tomato', 'stk_egg']);
    const outT = detailOf<{ outputId: string }>(cookT).outputId;
    const sT = ft.session();
    addStack(ft.state, { stackId: 'stk_table_fill', sku: 'apple', quantity: 11, location: diningTable() });
    const tableOk = ft.deliver({ id: sT.id, rev: sT.rev }, outT, { kind: 'home_container', containerId: 'dining_table' });
    expect(detailOf<{ remainingFreeUnits: number; actualLocation: StackLocation }>(tableOk)).toMatchObject({
      remainingFreeUnits: 0, actualLocation: { kind: 'home_container', containerId: 'dining_table' },
    });

    const fullTable = defaultPhysicalInventory(CHAR);
    addStack(fullTable, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(fullTable, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    const fft = new Flow(fullTable);
    const cookT2 = fft.cookRecipe('tomato_egg', ['stk_tomato', 'stk_egg']);
    const outT2 = detailOf<{ outputId: string }>(cookT2).outputId;
    const sT2 = fft.session();
    addStack(fft.state, { stackId: 'stk_table_full', sku: 'apple', quantity: 12, location: diningTable() });
    const tableFullCmd: KitchenDeliverCommandPayload = {
      kind: 'kitchen_deliver', accessId: ACCESS, sessionId: sT2.id, rev: sT2.rev, outputId: outT2,
      dest: { kind: 'home_container', containerId: 'dining_table' },
    };
    fft.fail(tableFullCmd, 'NO_SPACE');
    // 满桌拒绝后熟食仍在托盘、会话仍 cooked；换到冰箱成功，不重复 cook
    expect(fft.state.kitchenV1!.session).toMatchObject({ phase: 'cooked', outputId: outT2 });
    expect(fft.state.stacks.find((s) => s.stackId === outT2)!.location).toEqual({
      kind: 'kitchen_tray', sessionId: sT2.id,
    });
    const fridgeDeliver = fft.deliver({ id: sT2.id, rev: sT2.rev }, outT2, { kind: 'home_container', containerId: 'fridge' });
    expect(detailOf<{ remainingFreeUnits: number }>(fridgeDeliver).remainingFreeUnits).toBe(95);

    // 冰箱：2 单位成品（芝士烤鸡）在只剩 1 单位时拒绝，腾到 2 单位成功
    const fridgeState = defaultPhysicalInventory(CHAR);
    addStack(fridgeState, { stackId: 'stk_chicken', sku: 'chicken', location: fridge() });
    addStack(fridgeState, { stackId: 'stk_cheese', sku: 'cheese', location: fridge() });
    const fr = new Flow(fridgeState);
    const cookC = fr.cookRecipe('crispy_chicken', ['stk_chicken', 'stk_cheese']);
    const outC = detailOf<{ outputId: string }>(cookC).outputId;
    const sC = fr.session();
    addStack(fr.state, { stackId: 'stk_fridge_fill', sku: 'apple', quantity: 95, location: fridge() });
    fr.fail({
      kind: 'kitchen_deliver', accessId: ACCESS, sessionId: sC.id, rev: sC.rev, outputId: outC,
      dest: { kind: 'home_container', containerId: 'fridge' },
    } satisfies KitchenDeliverCommandPayload, 'NO_SPACE');
    const fillC = fr.state.stacks.find((s) => s.stackId === 'stk_fridge_fill')!;
    (fr.state.stacks as InventoryStack[])[fr.state.stacks.indexOf(fillC)] = { ...fillC, quantity: 94 };
    const fridgeOk = fr.deliver({ id: sC.id, rev: sC.rev }, outC, { kind: 'home_container', containerId: 'fridge' });
    expect(detailOf<{ remainingFreeUnits: number; actualLocation: StackLocation }>(fridgeOk)).toMatchObject({
      remainingFreeUnits: 0, actualLocation: { kind: 'home_container', containerId: 'fridge' },
    });

    // 已装备包容量 16、归属与装备校验
    const bagState = defaultPhysicalInventory(CHAR);
    addStack(bagState, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(bagState, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    equipBag(bagState, STARTER_BACKPACK_ID, 'carry.backpack.basic', 'back');
    const fb = new Flow(bagState);
    const cookB = fb.cookRecipe('tomato_egg', ['stk_tomato', 'stk_egg']);
    const outB = detailOf<{ outputId: string }>(cookB).outputId;
    const sB = fb.session();
    addStack(fb.state, { stackId: 'stk_bag_fill', sku: 'flour', quantity: 16, location: bagLocation(STARTER_BACKPACK_ID) });
    fb.fail({
      kind: 'kitchen_deliver', accessId: ACCESS, sessionId: sB.id, rev: sB.rev, outputId: outB,
      dest: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
    } satisfies KitchenDeliverCommandPayload, 'NO_SPACE');
    const bagFill = fb.state.stacks.find((s) => s.stackId === 'stk_bag_fill')!;
    (fb.state.stacks as InventoryStack[])[fb.state.stacks.indexOf(bagFill)] = { ...bagFill, quantity: 15 };
    const bagOk = fb.deliver({ id: sB.id, rev: sB.rev }, outB, { kind: 'bag', bagId: STARTER_BACKPACK_ID });
    expect(detailOf<{ remainingFreeUnits: number; actualLocation: StackLocation }>(bagOk)).toMatchObject({
      remainingFreeUnits: 0, actualLocation: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
    });
    expect(fb.state.kitchenV1!.session).toBeNull();

    // 未装备包 / 他人包 / 非法目的地：拒绝且不改状态
    const badDestState = defaultPhysicalInventory(CHAR);
    addStack(badDestState, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(badDestState, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    badDestState.bags.push({
      instanceId: 'bag_other_owner', defId: 'carry.backpack.basic', ownerId: OTHER,
      location: { kind: 'equipped', slot: 'back' },
    });
    const fbd = new Flow(badDestState);
    const cookBD = fbd.cookRecipe('tomato_egg', ['stk_tomato', 'stk_egg']);
    const outBD = detailOf<{ outputId: string }>(cookBD).outputId;
    const sBD = fbd.session();
    const baseCmd = { kind: 'kitchen_deliver', accessId: ACCESS, sessionId: sBD.id, rev: sBD.rev, outputId: outBD } as const;
    fbd.fail({ ...baseCmd, dest: { kind: 'bag', bagId: STARTER_TOTE_ID } } as KitchenDeliverCommandPayload, 'WRONG_SOURCE');
    fbd.fail({ ...baseCmd, dest: { kind: 'bag', bagId: 'bag_other_owner' } } as KitchenDeliverCommandPayload, 'WRONG_SOURCE');
    fbd.fail({
      ...baseCmd, dest: { kind: 'home_container', containerId: 'pantry_cabinet' },
    } as unknown as KitchenDeliverCommandPayload, 'INVALID_COMMAND');
    fbd.fail({
      ...baseCmd, dest: { kind: 'world', mapId: 'home', x: 1, y: 2 },
    } as unknown as KitchenDeliverCommandPayload, 'INVALID_COMMAND');
    // 非 cooked 阶段 / 错 outputId / 错 rev 都拒绝
    fbd.fail({ ...baseCmd, outputId: 'stk_wrong', dest: { kind: 'home_container', containerId: 'fridge' } } as KitchenDeliverCommandPayload, 'WRONG_SOURCE');
    fbd.fail({ ...baseCmd, rev: sBD.rev + 1, dest: { kind: 'home_container', containerId: 'fridge' } } as KitchenDeliverCommandPayload, 'KITCHEN_STALE');
  });

  it('第二份香肠松饼再次缺面袋：首次出锅消耗一袋，补回香肠鸡蛋后仍缺面粉', () => {
    const state = defaultPhysicalInventory(CHAR);
    addStack(state, { stackId: 'stk_sausage', sku: 'sausage', location: fridge() });
    addStack(state, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    addStack(state, { stackId: 'stk_flour', sku: 'flour', location: fridge() });
    const f = new Flow(state);
    const cookRes = f.cookRecipe('sausage_pancake', ['stk_sausage', 'stk_egg', 'stk_flour']);
    const out = detailOf<{ outputId: string }>(cookRes).outputId;
    const session = f.session();
    f.deliver({ id: session.id, rev: session.rev }, out, { kind: 'home_container', containerId: 'fridge' });
    expect(totalPantryQuantity(f.state, 'flour')).toBe(0);
    expect(totalPantryQuantity(f.state, 'sausage')).toBe(0);
    expect(totalPantryQuantity(f.state, 'egg')).toBe(0);
    // 再买/取回香肠和蛋，但没买第二袋面粉
    addStack(f.state, { stackId: 'stk_sausage_2', sku: 'sausage', location: fridge() });
    addStack(f.state, { stackId: 'stk_egg_2', sku: 'egg', location: fridge() });
    const second = resolveKitchenSources(f.state, CHAR, 'home:sausage_pancake')!;
    expect(second.lines.find((l) => l.sku === 'sausage')).toMatchObject({ owned: 1, missing: 0 });
    expect(second.lines.find((l) => l.sku === 'egg')).toMatchObject({ owned: 1, missing: 0 });
    expect(second.lines.find((l) => l.sku === 'flour')).toMatchObject({
      need: 1, owned: 0, missing: 1, buy: 1, pick: 0, pay: 0,
    });
    expect(second.canPrepare).toBe(false);
    expect(second.totalMissing).toBe(1);
    const cookedStack = f.state.stacks.find((s) => s.sku === 'sausage_pancake');
    expect(cookedStack).toMatchObject({ itemKind: 'treat', quantity: 1 });
    expect(cookedStack!.dishLook).toBeDefined();
    expect(f.state.kitchenV1!.counts).toEqual({ 'home:sausage_pancake': 1 });
  });
});

// ───────────────────── 退料 / 取消无损 / 原子拒绝 ─────────────────────

describe('66 §6.2 退料与取消无损、原子拒绝', () => {
  it('拆栈逐件退料并合并回原栈；prepared 退回 collect；全部退完清会话且食材总数无损', () => {
    const state = defaultPhysicalInventory(CHAR);
    addStack(state, { stackId: 'stk_tomato', sku: 'tomato', quantity: 2, location: fridge() });
    addStack(state, { stackId: 'stk_egg', sku: 'egg', quantity: 2, location: fridge() });
    const f = new Flow(state);

    const t1 = f.take('stk_tomato', 'guide', 'home:tomato_egg');
    const d1 = detailOf<{ sessionId: string; rev: number; trayStackId: string; sourceRemaining: number }>(t1);
    expect(d1).toMatchObject({ rev: 1, sourceRemaining: 1 });
    expect(d1.trayStackId).not.toBe('stk_tomato');
    const trayTomato = d1.trayStackId;
    expect(totalPantryQuantity(f.state, 'tomato')).toBe(2);

    const t2 = f.take('stk_egg', 'guide', 'home:tomato_egg', { sessionId: d1.sessionId, rev: d1.rev });
    const d2 = detailOf<{ sessionId: string; rev: number; trayStackId: string; sourceRemaining: number }>(t2);
    expect(d2).toMatchObject({ rev: 2, sourceRemaining: 1 });
    const trayEgg = d2.trayStackId;
    expect(totalPantryQuantity(f.state, 'egg')).toBe(2);
    expect(f.session().mode).toBe('guide');

    const plan1 = planKitchenReturn(f.state, CHAR, [trayTomato]);
    expect(plan1).toEqual([fridge()]);
    const ret1 = f.returnItems({ id: d1.sessionId, rev: 2 }, [trayTomato], plan1!);
    const rd1 = detailOf<{
      stackIds: string[]; targets: StackLocation[]; locations: StackLocation[];
      session: { id: string; rev: number; phase: string; lines: { stackId: string }[] } | null; rev: number | null;
    }>(ret1);
    expect(rd1.stackIds).toEqual([trayTomato]);
    expect(rd1.targets).toEqual([fridge()]);
    expect(rd1.locations).toEqual([fridge()]);
    expect(rd1.session).toMatchObject({ id: d1.sessionId, rev: 3, phase: 'collect' });
    expect(rd1.session!.lines.map((l) => l.stackId)).toEqual([trayEgg]);
    expect(rd1.rev).toBe(3);
    expect(f.session().lines.map((l) => l.stackId)).toEqual([trayEgg]);
    expect(f.state.stacks.some((s) => s.stackId === trayTomato)).toBe(false);
    expect(f.state.stacks.find((s) => s.stackId === 'stk_tomato')!.quantity).toBe(2);
    expect(f.state.stacks.find((s) => s.stackId === trayEgg)!.location).toEqual({
      kind: 'kitchen_tray', sessionId: d1.sessionId,
    });
    expect(totalPantryQuantity(f.state, 'tomato')).toBe(2);
    expect(totalPantryQuantity(f.state, 'egg')).toBe(2);
    expect(f.state.kitchenV1!.counts).toEqual({});
    expect(f.state.kitchenV1!.works).toEqual([]);

    // 只剩鸡蛋缺番茄：严格拒绝进入 prepared（不能端起、也不能越过双手直接上灶台）
    const revAtCollect = f.state.revision;
    f.fail(
      {
        kind: 'kitchen_move', accessId: ACCESS, sessionId: d1.sessionId, rev: 3, to: 'hands',
      } satisfies KitchenMoveCommandPayload,
      'NOT_ENOUGH_INGREDIENTS',
    );
    f.fail(
      {
        kind: 'kitchen_move', accessId: ACCESS, sessionId: d1.sessionId, rev: 3, to: 'counter',
      } satisfies KitchenMoveCommandPayload,
      'WRONG_PLACE',
    );
    expect(f.state.revision).toBe(revAtCollect);
    expect(f.session()).toMatchObject({ id: d1.sessionId, rev: 3, phase: 'collect', anchor: 'fridge' });
    expect(f.session().lines.map((l) => l.stackId)).toEqual([trayEgg]);
    expect(f.state.hands.twoHandTool).toBeNull();

    // 补回缺的番茄到盘，沿合法流程端起并上灶台进入 prepared
    const t3 = f.take('stk_tomato', 'guide', 'home:tomato_egg', { sessionId: d1.sessionId, rev: 3 });
    const d3 = detailOf<{ sessionId: string; rev: number; trayStackId: string; sourceRemaining: number }>(t3);
    expect(d3).toMatchObject({ sessionId: d1.sessionId, rev: 4, sourceRemaining: 1 });
    expect(d3.trayStackId).not.toBe('stk_tomato');
    const trayTomato2 = d3.trayStackId;
    expect(f.state.revision).toBe(revAtCollect + 1);
    expect(f.session()).toMatchObject({ phase: 'collect', anchor: 'fridge', rev: 4 });
    expect(f.session().lines.map((l) => l.stackId)).toEqual([trayEgg, trayTomato2]);
    expect(totalPantryQuantity(f.state, 'tomato')).toBe(2);
    expect(totalPantryQuantity(f.state, 'egg')).toBe(2);

    const toHands = f.move({ id: d1.sessionId, rev: 4 }, 'hands');
    expect(detailOf<{ rev: number; anchor: string; phase: string }>(toHands)).toMatchObject({
      rev: 5, anchor: 'hands', phase: 'collect',
    });
    expect(f.state.revision).toBe(revAtCollect + 2);
    const toCounter = f.move({ id: d1.sessionId, rev: 5 }, 'counter');
    expect(detailOf<{ rev: number; anchor: string; phase: string }>(toCounter)).toMatchObject({
      rev: 6, anchor: 'counter', phase: 'prepared',
    });
    expect(f.session()).toMatchObject({ phase: 'prepared', anchor: 'counter', rev: 6 });
    expect(f.state.revision).toBe(revAtCollect + 3);

    // prepared 退一件回冰箱：退回 collect（蛋仍在盘），番茄合并回原栈为 2
    expect(planKitchenReturn(f.state, CHAR, [trayTomato2, trayTomato2])).toBeNull();
    const planTomato = planKitchenReturn(f.state, CHAR, [trayTomato2]);
    expect(planTomato).toEqual([fridge()]);
    const retTomato = f.returnItems({ id: d1.sessionId, rev: 6 }, [trayTomato2], planTomato!);
    const rdTomato = detailOf<{
      stackIds: string[]; targets: StackLocation[];
      session: { id: string; rev: number; phase: string; anchor: string; lines: { stackId: string }[] } | null;
      rev: number | null;
    }>(retTomato);
    expect(rdTomato).toMatchObject({
      stackIds: [trayTomato2],
      targets: [fridge()],
      session: { id: d1.sessionId, rev: 7, phase: 'collect', anchor: 'counter' },
      rev: 7,
    });
    expect(rdTomato.session!.lines.map((l) => l.stackId)).toEqual([trayEgg]);
    expect(f.session()).toMatchObject({ phase: 'collect', anchor: 'counter', rev: 7 });
    expect(f.state.revision).toBe(revAtCollect + 4);
    expect(f.state.stacks.some((s) => s.stackId === trayTomato2)).toBe(false);
    expect(f.state.stacks.find((s) => s.stackId === 'stk_tomato')!.quantity).toBe(2);
    expect(f.state.stacks.some((s) => s.stackId === trayEgg)).toBe(true);
    expect(totalPantryQuantity(f.state, 'tomato')).toBe(2);
    expect(totalPantryQuantity(f.state, 'egg')).toBe(2);

    // 退回最后一件：鸡蛋合并回原栈、清会话与双手工具、托盘清空，总量仍为 2/2
    const planEgg = planKitchenReturn(f.state, CHAR, [trayEgg]);
    expect(planEgg).toEqual([fridge()]);
    const retEgg = f.returnItems({ id: d1.sessionId, rev: 7 }, [trayEgg], planEgg!);
    expect(detailOf<{ session: null; rev: null }>(retEgg)).toMatchObject({ session: null, rev: null });
    expect(f.state.revision).toBe(revAtCollect + 5);
    expect(f.state.kitchenV1!.session).toBeNull();
    expect(f.state.hands.twoHandTool).toBeNull();
    expect(f.state.stacks.filter((s) => s.location.kind === 'kitchen_tray')).toHaveLength(0);
    expect(f.state.stacks.find((s) => s.stackId === 'stk_tomato')!.quantity).toBe(2);
    expect(f.state.stacks.find((s) => s.stackId === 'stk_egg')!.quantity).toBe(2);
    expect(totalPantryQuantity(f.state, 'tomato')).toBe(2);
    expect(totalPantryQuantity(f.state, 'egg')).toBe(2);
    expect(f.state.kitchenV1!.counts).toEqual({});
    expect(f.state.kitchenV1!.works).toEqual([]);
  });

  it('原手槽恢复与占用回退冰箱；原已装备包合并、包卸下后回退食品柜', () => {
    // 手槽空闲：退回原右手槽并写回手槽引用
    const s1 = defaultPhysicalInventory(CHAR);
    putInHand(s1, 'stk_tomato_hand', 'tomato', 'right_hand');
    const f1 = new Flow(s1);
    const t1 = f1.take('stk_tomato_hand', 'guide', 'home:tomato_egg');
    const d1 = detailOf<{ sessionId: string; rev: number; trayStackId: string }>(t1);
    expect(f1.state.hands.right_hand).toBeNull();
    expect(planKitchenReturn(f1.state, CHAR, [d1.trayStackId])).toEqual([{ kind: 'hand', slot: 'right_hand' }]);
    f1.returnItems({ id: d1.sessionId, rev: d1.rev }, [d1.trayStackId], [{ kind: 'hand', slot: 'right_hand' }]);
    expect(f1.state.kitchenV1!.session).toBeNull();
    expect(f1.state.hands.right_hand).toEqual({ kind: 'stack', stackId: 'stk_tomato_hand' });
    expect(f1.state.stacks.find((s) => s.stackId === 'stk_tomato_hand')!.location).toEqual({
      kind: 'hand', slot: 'right_hand',
    });

    // 原手槽已被另一件占用：不能挤占，退回原料 storageTarget 冰箱
    const s2 = defaultPhysicalInventory(CHAR);
    putInHand(s2, 'stk_tomato_hand', 'tomato', 'right_hand');
    const f2 = new Flow(s2);
    const t2 = f2.take('stk_tomato_hand', 'guide', 'home:tomato_egg');
    const d2 = detailOf<{ sessionId: string; rev: number; trayStackId: string }>(t2);
    putInHand(f2.state, 'stk_egg_hand', 'egg', 'right_hand');
    expect(planKitchenReturn(f2.state, CHAR, [d2.trayStackId])).toEqual([fridge()]);
    f2.returnItems({ id: d2.sessionId, rev: d2.rev }, [d2.trayStackId], [fridge()]);
    expect(f2.state.kitchenV1!.session).toBeNull();
    expect(f2.state.hands.right_hand).toEqual({ kind: 'stack', stackId: 'stk_egg_hand' });
    expect(f2.state.stacks.find((s) => s.stackId === 'stk_tomato_hand')!.location).toEqual(fridge());
    expect(f2.state.stacks.find((s) => s.stackId === 'stk_egg_hand')!.location).toEqual({
      kind: 'hand', slot: 'right_hand',
    });

    // 已装备包：退回并合并回原堆
    const s3 = defaultPhysicalInventory(CHAR);
    equipBag(s3, STARTER_BACKPACK_ID, 'carry.backpack.basic', 'back');
    addStack(s3, { stackId: 'stk_flour_bag', sku: 'flour', quantity: 2, location: bagLocation(STARTER_BACKPACK_ID) });
    const f3 = new Flow(s3);
    const t3 = f3.take('stk_flour_bag', 'guide', 'home:sausage_pancake');
    const d3 = detailOf<{ sessionId: string; rev: number; trayStackId: string; sourceRemaining: number }>(t3);
    expect(d3).toMatchObject({ rev: 1, sourceRemaining: 1 });
    expect(planKitchenReturn(f3.state, CHAR, [d3.trayStackId])).toEqual([bagLocation(STARTER_BACKPACK_ID)]);
    f3.returnItems({ id: d3.sessionId, rev: d3.rev }, [d3.trayStackId], [bagLocation(STARTER_BACKPACK_ID)]);
    expect(f3.state.kitchenV1!.session).toBeNull();
    expect(f3.state.stacks.find((s) => s.stackId === 'stk_flour_bag')!.quantity).toBe(2);
    expect(f3.state.stacks.some((s) => s.stackId === d3.trayStackId)).toBe(false);

    // 原包卸下后不可退回：改投原料 storageTarget 食品柜，包内余量不动
    const s4 = defaultPhysicalInventory(CHAR);
    equipBag(s4, STARTER_BACKPACK_ID, 'carry.backpack.basic', 'back');
    addStack(s4, { stackId: 'stk_flour_bag', sku: 'flour', quantity: 2, location: bagLocation(STARTER_BACKPACK_ID) });
    const f4 = new Flow(s4);
    const t4 = f4.take('stk_flour_bag', 'guide', 'home:sausage_pancake');
    const d4 = detailOf<{ sessionId: string; rev: number; trayStackId: string }>(t4);
    const bag = f4.state.bags.find((b) => b.instanceId === STARTER_BACKPACK_ID)!;
    (bag as { location: unknown }).location = { kind: 'home_rack', mapId: 'home', rackId: 'home_bag_rack', hookIndex: 0 };
    f4.state.backBagId = null;
    expect(planKitchenReturn(f4.state, CHAR, [d4.trayStackId])).toEqual([pantry()]);
    f4.returnItems({ id: d4.sessionId, rev: d4.rev }, [d4.trayStackId], [pantry()]);
    expect(f4.state.kitchenV1!.session).toBeNull();
    expect(f4.state.stacks.find((s) => s.stackId === 'stk_flour_bag')!.quantity).toBe(1);
    expect(f4.state.stacks.find((s) => s.stackId === d4.trayStackId)!.location).toEqual(pantry());
    expect(totalPantryQuantity(f4.state, 'flour')).toBe(2);
  });

  it('退料拒绝：端盘/双手工具/cooked/错误目标整批拒绝、非法参数；一处无处可放整批原子失败', () => {
    // 端着托盘时不能退料
    const s1 = defaultPhysicalInventory(CHAR);
    addStack(s1, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(s1, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    const f1 = new Flow(s1);
    const d1 = detailOf<{ sessionId: string; rev: number; trayStackId: string }>(f1.take('stk_tomato', 'guide', 'home:tomato_egg'));
    const d1b = detailOf<{ rev: number; trayStackId: string }>(
      f1.take('stk_egg', 'guide', 'home:tomato_egg', { sessionId: d1.sessionId, rev: d1.rev }),
    );
    expect(planKitchenReturn(f1.state, CHAR, [d1.trayStackId])).not.toBeNull();
    f1.move({ id: d1.sessionId, rev: d1b.rev }, 'hands');
    expect(f1.state.hands.twoHandTool).toEqual({ kind: 'tray', refId: d1.sessionId, mapId: 'home' });
    expect(planKitchenReturn(f1.state, CHAR, [d1.trayStackId])).toBeNull();
    f1.fail({
      kind: 'kitchen_return', accessId: ACCESS, sessionId: d1.sessionId, rev: f1.session().rev,
      stackIds: [d1.trayStackId], targets: [fridge()],
    } satisfies KitchenReturnCommandPayload, 'NEED_BOTH_HANDS');

    // 双手拿着推车工具时同样拒绝
    const s2 = defaultPhysicalInventory(CHAR);
    addStack(s2, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(s2, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    const f2 = new Flow(s2);
    const d2 = detailOf<{ sessionId: string; rev: number; trayStackId: string }>(f2.take('stk_tomato', 'guide', 'home:tomato_egg'));
    const d2b = detailOf<{ rev: number; trayStackId: string }>(
      f2.take('stk_egg', 'guide', 'home:tomato_egg', { sessionId: d2.sessionId, rev: d2.rev }),
    );
    f2.state.hands.twoHandTool = { kind: 'cart', refId: 'cart_9', mapId: 'supermarket' };
    expect(planKitchenReturn(f2.state, CHAR, [d2.trayStackId])).toBeNull();
    f2.fail({
      kind: 'kitchen_return', accessId: ACCESS, sessionId: d2.sessionId, rev: d2b.rev,
      stackIds: [d2.trayStackId], targets: [fridge()],
    } satisfies KitchenReturnCommandPayload, 'NEED_BOTH_HANDS');

    // cooked 阶段禁止退生料
    const s3 = defaultPhysicalInventory(CHAR);
    addStack(s3, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(s3, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    const f3 = new Flow(s3);
    const cookRes = f3.cookRecipe('tomato_egg', ['stk_tomato', 'stk_egg']);
    const out = detailOf<{ outputId: string }>(cookRes).outputId;
    const sCooked = f3.session();
    expect(planKitchenReturn(f3.state, CHAR, [out])).toBeNull();
    f3.fail({
      kind: 'kitchen_return', accessId: ACCESS, sessionId: sCooked.id, rev: sCooked.rev,
      stackIds: [out], targets: [fridge()],
    } satisfies KitchenReturnCommandPayload, 'WRONG_PLACE');

    // 合法计划但目标不符：整批拒绝，不能只退第一件
    const s4 = defaultPhysicalInventory(CHAR);
    addStack(s4, { stackId: 'stk_tomato', sku: 'tomato', location: fridge() });
    addStack(s4, { stackId: 'stk_egg', sku: 'egg', location: fridge() });
    const f4 = new Flow(s4);
    const d4 = detailOf<{ sessionId: string; rev: number; trayStackId: string }>(f4.take('stk_tomato', 'guide', 'home:tomato_egg'));
    const d4b = detailOf<{ rev: number; trayStackId: string }>(
      f4.take('stk_egg', 'guide', 'home:tomato_egg', { sessionId: d4.sessionId, rev: d4.rev }),
    );
    const ids = [d4.trayStackId, d4b.trayStackId];
    expect(planKitchenReturn(f4.state, CHAR, ids)).toEqual([fridge(), fridge()]);
    const s4State = f4.session();
    f4.fail({
      kind: 'kitchen_return', accessId: ACCESS, sessionId: s4State.id, rev: s4State.rev,
      stackIds: ids, targets: [fridge(), pantry()],
    } satisfies KitchenReturnCommandPayload, 'WRONG_PLACE');
    expect(f4.state.kitchenV1!.session!.lines.map((l) => l.stackId)).toEqual(ids);

    // 非法参数与过期会话
    const badReturn = (
      patch: Partial<KitchenReturnCommandPayload>,
    ): KitchenReturnCommandPayload => ({
      kind: 'kitchen_return', accessId: ACCESS, sessionId: s4State.id, rev: s4State.rev,
      stackIds: [d4.trayStackId], targets: [fridge()], ...patch,
    });
    f4.fail(badReturn({ stackIds: [], targets: [] }), 'INVALID_COMMAND');
    f4.fail(badReturn({ stackIds: [d4.trayStackId, d4.trayStackId], targets: [fridge(), fridge()] }), 'INVALID_COMMAND');
    f4.fail(badReturn({ stackIds: Array(7).fill(d4.trayStackId), targets: Array(7).fill(fridge()) }), 'INVALID_COMMAND');
    f4.fail(badReturn({ stackIds: ids, targets: [fridge()] }), 'INVALID_COMMAND');
    f4.fail(badReturn({ targets: [{ kind: 'home_container', containerId: 'fridge', extra: 1 } as unknown as StackLocation] }), 'INVALID_COMMAND');
    f4.fail(badReturn({ targets: [{ kind: 'kitchen_tray', sessionId: 'ks_x' } as StackLocation] }), 'INVALID_COMMAND');
    f4.fail(badReturn({ rev: s4State.rev + 1 }), 'KITCHEN_STALE');
    f4.fail(badReturn({ stackIds: ['stk_not_in_tray'], targets: [fridge()] }), 'WRONG_SOURCE');

    // 一处无处可放整批原子失败：番茄原位手槽可放，鸡蛋冰箱/食品柜/餐桌/包全部不可用
    const atomic = defaultPhysicalInventory(CHAR);
    addStack(atomic, { stackId: 'stk_fridge_full', sku: 'apple', quantity: 96, location: fridge() });
    addStack(atomic, { stackId: 'stk_pantry_full', sku: 'rice', quantity: 40, location: pantry() });
    addStack(atomic, { stackId: 'stk_table_full', sku: 'apple', quantity: 12, location: diningTable() });
    addStack(atomic, { stackId: 'stk_tray_tomato', sku: 'tomato', location: { kind: 'kitchen_tray', sessionId: 'ks_atomic' } });
    addStack(atomic, { stackId: 'stk_tray_egg', sku: 'egg', location: { kind: 'kitchen_tray', sessionId: 'ks_atomic' } });
    atomic.kitchenV1 = {
      v: 1,
      session: {
        id: 'ks_atomic', rev: 1, mode: 'guide', recipeKey: 'home:tomato_egg',
        phase: 'collect', anchor: 'fridge',
        lines: [
          { stackId: 'stk_tray_tomato', origin: { kind: 'hand', slot: 'left_hand' }, originalStackId: 'stk_orig_tomato' },
          { stackId: 'stk_tray_egg', origin: { kind: 'home_container', containerId: 'fridge' }, originalStackId: 'stk_orig_egg' },
        ],
        createdAt: 1,
      },
      counts: {}, works: [], visit: null,
    };
    expect(planKitchenReturn(atomic, CHAR, ['stk_tray_tomato'])).toEqual([{ kind: 'hand', slot: 'left_hand' }]);
    expect(planKitchenReturn(atomic, CHAR, ['stk_tray_egg'])).toBeNull();
    expect(planKitchenReturn(atomic, CHAR, ['stk_tray_tomato', 'stk_tray_egg'])).toBeNull();
    const atomicCmd: KitchenReturnCommandPayload = {
      kind: 'kitchen_return', accessId: ACCESS, sessionId: 'ks_atomic', rev: 1,
      stackIds: ['stk_tray_tomato', 'stk_tray_egg'],
      targets: [{ kind: 'hand', slot: 'left_hand' }, fridge()],
    };
    expectFail(atomic, atomicCmd, 'NO_SPACE', makeCtx());
    expect(atomic.hands.left_hand).toBeNull();
    expect(atomic.stacks.find((s) => s.stackId === 'stk_tray_tomato')!.location.kind).toBe('kitchen_tray');
    expect(atomic.stacks.find((s) => s.stackId === 'stk_tray_egg')!.location.kind).toBe('kitchen_tray');
    expect(atomic.stacks.find((s) => s.stackId === 'stk_fridge_full')!.quantity).toBe(96);
    expect(atomic.stacks.find((s) => s.stackId === 'stk_pantry_full')!.quantity).toBe(40);
  });

  it('非法托盘/会话完整性：孤儿托盘与缺失会话引用整条命令拒绝，不静默归到冰箱', () => {
    const orphan = defaultPhysicalInventory(CHAR);
    addStack(orphan, { stackId: 'stk_orphan', sku: 'egg', location: { kind: 'kitchen_tray', sessionId: 'ks_x' } });
    expectFail(
      orphan,
      {
        kind: 'kitchen_take', accessId: ACCESS, sourceStackId: 'stk_orphan', mode: 'guide', recipeKey: 'home:tomato_egg',
      } satisfies KitchenTakeCommandPayload,
      'INVALID_STATE',
      makeCtx(),
    );
    expect(orphan.stacks[0]!.location).toEqual({ kind: 'kitchen_tray', sessionId: 'ks_x' });

    const brokenLine = defaultPhysicalInventory(CHAR);
    addStack(brokenLine, { stackId: 'stk_real_tray', sku: 'tomato', location: { kind: 'kitchen_tray', sessionId: 'ks_bad' } });
    brokenLine.kitchenV1 = {
      v: 1,
      session: {
        id: 'ks_bad', rev: 1, mode: 'guide', recipeKey: 'home:tomato_egg', phase: 'collect', anchor: 'fridge',
        lines: [{ stackId: 'stk_ghost_line', origin: { kind: 'home_container', containerId: 'fridge' }, originalStackId: 'stk_orig' }],
        createdAt: 1,
      },
      counts: {}, works: [], visit: null,
    };
    const badMove: KitchenMoveCommandPayload = {
      kind: 'kitchen_move', accessId: ACCESS, sessionId: 'ks_bad', rev: 1, to: 'fridge',
    };
    expectFail(brokenLine, badMove, 'INVALID_STATE', makeCtx());
  });
});

