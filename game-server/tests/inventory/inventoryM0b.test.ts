import { afterEach, describe, expect, it } from 'vitest';
import {
  bagStacks,
  deriveCarriedItemCounts,
  deriveHomePantryProjection,
  STARTER_BACKPACK_ID,
  type DishLook,
  type PhysicalInventoryState,
} from '../../../shared/inventory/inventory.ts';
import { kitchenSteps, validKitchenSteps } from '../../../shared/kitchen/kitchenRecipes.ts';
import type { EconomyCommandResult, EconomyProjectionDto } from '../../../shared/protocol.ts';
import { expectInventoryProtected } from './guards.ts';
import { registerAccount, createPlayCharacter, openPlaySession } from '../playCharacterFixture.ts';
import { createTestApp, errorOf, sendWithObservedClock as send, type TestApp } from '../helpers.ts';

let ctx: TestApp | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

let seq = 0;
const rid = (): string => `m0b_${(++seq).toString(36).padStart(8, '0')}`;

describe('Doc 38 M0b Server — 权威实体背包库存、结账装包、双容器原子转移、做菜/消费与工作凭据', () => {
  it('T76/T77/T80/T81: 买4蛋2奶入包不自动进冰箱→手动入冰箱→消耗校验→满包前置拒扣→拒旧整档与防篡改→工作凭据防重', async () => {
    ctx = await createTestApp({ maxCharacters: 5, registerPerHour: 1000 }, { nowMs: () => Date.UTC(2026, 11, 10, 4, 0) });
    const app = ctx.app;
    const cookie = (await registerAccount(app, 'berry_m0b')).cookie;
    await createPlayCharacter(app, cookie, 'c1');
    const opened = await openPlaySession(app, cookie, 'c1', 'sess_m0b_tab_01');
    const { headers } = opened;
    let rev = opened.version;

    const postCommand = (commandId: string, command: Record<string, unknown>, expectedServerRevision = rev) =>
      send(
        app,
        'POST',
        '/api/v1/saves/c1/economy/commands',
        { commandId, expectedServerRevision, command },
        { cookie, headers },
      );

    // 1) 背上免费基础双肩包（16 格）
    const equipRes = await postCommand(rid(), { kind: 'equip_bag', bagId: STARTER_BACKPACK_ID, slot: 'back' });
    expect(equipRes.statusCode).toBe(200);
    rev = equipRes.json<EconomyCommandResult>().serverRevision;

    // 2) 超容装包校验：4 蛋(4格) + 10 牛奶(20格) = 24 格 > 16 格，扣款前拒绝，一分不扣
    const overflowRes = await postCommand(rid(), {
      kind: 'checkout_purchase',
      orderId: 'ord_overflow',
      scene: 'supermarket',
      paid: { bill_20: 1, bill_10: 2, bill_5: 1, coin_5: 1, coin_2: 2, coin_1: 6 },
      goods: [
        { kind: 'pantry', id: 'egg', qty: 4 },
        { kind: 'pantry', id: 'milk', qty: 10 },
      ],
      packing: {
        buyShoppingBags: 0,
        allocations: [
          { itemKind: 'pantry', sku: 'egg', qty: 4, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
          { itemKind: 'pantry', sku: 'milk', qty: 10, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
        ],
      },
    });
    expect(overflowRes.statusCode).toBe(400);
    const afterFail = (await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie })).json<EconomyProjectionDto>();
    expect(afterFail.coins).toBe(60);

    // 3) 正常购买 4 蛋（4×2=8 币）+ 2 牛奶（2×5=10 币）+ 1 番茄（3 币）+ 1 瓶装水（2 币）= 23 币 -> 装进双肩包
    const buyRes = await postCommand(rid(), {
      kind: 'checkout_purchase',
      orderId: 'ord_t76',
      scene: 'supermarket',
      paid: { bill_20: 1, coin_5: 1 }, // 付 25 找 2
      goods: [
        { kind: 'pantry', id: 'egg', qty: 4 },
        { kind: 'pantry', id: 'milk', qty: 2 },
        { kind: 'pantry', id: 'tomato', qty: 1 },
        { kind: 'pantry', id: 'bottled_water', qty: 1 },
      ],
      packing: {
        buyShoppingBags: 0,
        allocations: [
          { itemKind: 'pantry', sku: 'egg', qty: 4, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
          { itemKind: 'pantry', sku: 'milk', qty: 2, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
          { itemKind: 'pantry', sku: 'tomato', qty: 1, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
          { itemKind: 'pantry', sku: 'bottled_water', qty: 1, target: { kind: 'bag', bagId: STARTER_BACKPACK_ID } },
        ],
      },
    });
    expect(buyRes.statusCode).toBe(200);
    const buyBody = buyRes.json<EconomyCommandResult>();
    rev = buyBody.serverRevision;
    expect(buyBody.projection.coins).toBe(37);
    const physAfterBuy = buyBody.projection.physical as PhysicalInventoryState;
    // 关键验证 T76：结账后家中冰箱 0 新增，全部在随身双肩包内
    expect(deriveHomePantryProjection(physAfterBuy)).toEqual({});
    expect(buyBody.projection.pantry).toEqual({});
    expect(deriveCarriedItemCounts(physAfterBuy, 'pantry')).toEqual({ egg: 4, milk: 2, tomato: 1, bottled_water: 1 });

    // 4) 回家全部收纳进冰箱（atomic inventory_transfer + expectedRevision 校验）
    const inBag = bagStacks(physAfterBuy, STARTER_BACKPACK_ID);
    const staleRes = await postCommand(rid(), {
      kind: 'inventory_transfer',
      source: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
      target: { kind: 'home_container', containerId: 'fridge' },
      expectedRevision: 999,
      items: inBag.map((s) => ({ stackId: s.stackId, quantity: s.quantity })),
    });
    expect(staleRes.statusCode).toBe(409);

    const storeRes = await postCommand(rid(), {
      kind: 'inventory_transfer',
      source: { kind: 'bag', bagId: STARTER_BACKPACK_ID },
      target: { kind: 'home_container', containerId: 'fridge' },
      expectedRevision: physAfterBuy.revision,
      items: inBag.map((s) => ({ stackId: s.stackId, quantity: s.quantity })),
    });
    expect(storeRes.statusCode).toBe(200);
    const storeBody = storeRes.json<EconomyCommandResult>();
    rev = storeBody.serverRevision;
    const physAfterStore = storeBody.projection.physical as PhysicalInventoryState;
    expect(deriveCarriedItemCounts(physAfterStore, 'pantry')).toEqual({});
    expect(storeBody.projection.pantry).toEqual({ egg: 4, milk: 2, tomato: 1, bottled_water: 1 });

    // 5) 非小屋场景禁止远程喝家中冰箱的瓶装水（T81）
    const waterStack = physAfterStore.stacks.find((s) => s.sku === 'bottled_water')!;
    const remoteConsume = await postCommand(rid(), {
      kind: 'consume_item',
      stackId: waterStack.stackId,
      currentMapId: 'supermarket',
    });
    expect(remoteConsume.statusCode).toBe(400);

    // 6) 66 号厨房闭环：先证明旧裸 cook_recipe（仅 dishId）被 400 拒绝且零改动；
    //    再走合法 kitchen_access enter → kitchen_take（两件入盘，collect）→ kitchen_move 端起/就位（prepared）
    //    → 完整合法工序图 + look 的 cook_recipe（cooked，只扣一次料）→ 幂等重放不重复扣料 → 交付餐桌
    const tomatoStackId = physAfterStore.stacks.find((s) => s.sku === 'tomato')!.stackId;
    const eggStackId = physAfterStore.stacks.find((s) => s.sku === 'egg')!.stackId;
    const totalPantry = (physical: PhysicalInventoryState, sku: string): number =>
      physical.stacks
        .filter((s) => s.itemKind === 'pantry' && s.sku === sku)
        .reduce((sum, s) => sum + s.quantity, 0);

    const bareCookRes = await postCommand(rid(), { kind: 'cook_recipe', dishId: 'tomato_egg' });
    expect(bareCookRes.statusCode).toBe(400);
    const bareCookErr = errorOf(bareCookRes.body);
    expect(bareCookErr.code).toBe('ITEM_ACTION_BLOCKED');
    expect(bareCookErr.details?.code).toBe('UPDATE_REQUIRED');
    const afterBare = (await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie })).json<EconomyProjectionDto>();
    expect(afterBare.serverRevision).toBe(rev);
    expect(afterBare.coins).toBe(37);
    expect(afterBare.pantry).toEqual({ egg: 4, milk: 2, tomato: 1, bottled_water: 1 });
    expect(afterBare.treats).toEqual({});
    const afterBarePhys = afterBare.physical as PhysicalInventoryState;
    expect(afterBarePhys.revision).toBe(physAfterStore.revision);
    expect(afterBarePhys.stacks).toEqual(physAfterStore.stacks);
    expect(afterBarePhys.completedHomeRecipes).toEqual(physAfterStore.completedHomeRecipes);
    expect(afterBarePhys.kitchenV1?.session ?? null).toBeNull();

    const enterRes = await postCommand(rid(), { kind: 'kitchen_access', op: 'enter', mapId: 'home' });
    expect(enterRes.statusCode).toBe(200);
    const enterBody = enterRes.json<EconomyCommandResult>();
    rev = enterBody.serverRevision;
    expect(enterBody.detail).toMatchObject({ op: 'enter', mapId: 'home' });
    const accessId = String(enterBody.detail?.accessId);
    expect(accessId).toMatch(/^[A-Za-z0-9_-]{1,80}$/);

    const takeTomatoRes = await postCommand(rid(), {
      kind: 'kitchen_take',
      accessId,
      sourceStackId: tomatoStackId,
      mode: 'guide',
      recipeKey: 'home:tomato_egg',
    });
    expect(takeTomatoRes.statusCode).toBe(200);
    const takeTomatoBody = takeTomatoRes.json<EconomyCommandResult>();
    rev = takeTomatoBody.serverRevision;
    const sessionId = String(takeTomatoBody.detail?.sessionId);
    let sessionRev = Number(takeTomatoBody.detail?.rev);
    const tomatoTrayId = String(takeTomatoBody.detail?.trayStackId);
    expect(sessionId).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
    expect(sessionRev).toBe(1);
    expect(tomatoTrayId).toBe(tomatoStackId);
    expect(takeTomatoBody.detail).toMatchObject({
      sourceRemaining: 0,
      mode: 'guide',
      recipeKey: 'home:tomato_egg',
      phase: 'collect',
      anchor: 'fridge',
    });
    const physAfterTakeTomato = takeTomatoBody.projection.physical as PhysicalInventoryState;
    expect(deriveHomePantryProjection(physAfterTakeTomato)).toEqual({ egg: 4, milk: 2, bottled_water: 1 });
    expect(physAfterTakeTomato.stacks.find((s) => s.stackId === tomatoTrayId)?.location).toEqual({
      kind: 'kitchen_tray',
      sessionId,
    });
    expect(physAfterTakeTomato.kitchenV1?.session).toMatchObject({
      id: sessionId,
      rev: 1,
      mode: 'guide',
      recipeKey: 'home:tomato_egg',
      phase: 'collect',
      anchor: 'fridge',
    });

    const takeEggRes = await postCommand(rid(), {
      kind: 'kitchen_take',
      accessId,
      sourceStackId: eggStackId,
      mode: 'guide',
      recipeKey: 'home:tomato_egg',
      sessionId,
      rev: sessionRev,
    });
    expect(takeEggRes.statusCode).toBe(200);
    const takeEggBody = takeEggRes.json<EconomyCommandResult>();
    rev = takeEggBody.serverRevision;
    sessionRev = Number(takeEggBody.detail?.rev);
    const eggTrayId = String(takeEggBody.detail?.trayStackId);
    expect(takeEggBody.detail?.sessionId).toBe(sessionId);
    expect(sessionRev).toBe(2);
    expect(takeEggBody.detail?.sourceRemaining).toBe(3);
    expect(eggTrayId).not.toBe(eggStackId);
    const physOnTray = takeEggBody.projection.physical as PhysicalInventoryState;
    expect(physOnTray.kitchenV1?.session?.phase).toBe('collect');
    expect(physOnTray.kitchenV1?.session?.anchor).toBe('fridge');
    expect(physOnTray.kitchenV1?.session?.lines.map((l) => l.stackId).sort()).toEqual(
      [tomatoTrayId, eggTrayId].sort(),
    );
    expect(physOnTray.stacks.find((s) => s.stackId === eggStackId)?.quantity).toBe(3);
    expect(physOnTray.stacks.find((s) => s.stackId === eggTrayId)?.location).toEqual({
      kind: 'kitchen_tray',
      sessionId,
    });
    expect(takeEggBody.projection.pantry).toEqual({ egg: 3, milk: 2, bottled_water: 1 });
    // 取料到盘只搬位置：总数仍为蛋 4、番茄 1，尚未扣料
    expect(totalPantry(physOnTray, 'egg')).toBe(4);
    expect(totalPantry(physOnTray, 'tomato')).toBe(1);

    const liftRes = await postCommand(rid(), { kind: 'kitchen_move', accessId, sessionId, rev: sessionRev, to: 'hands' });
    expect(liftRes.statusCode).toBe(200);
    const liftBody = liftRes.json<EconomyCommandResult>();
    rev = liftBody.serverRevision;
    sessionRev = Number(liftBody.detail?.rev);
    expect(sessionRev).toBe(3);
    expect(liftBody.detail).toMatchObject({ sessionId, anchor: 'hands', phase: 'collect' });
    const physInHands = liftBody.projection.physical as PhysicalInventoryState;
    expect(physInHands.hands.twoHandTool).toEqual({ kind: 'tray', refId: sessionId, mapId: 'home' });
    expect(physInHands.kitchenV1?.session).toMatchObject({
      id: sessionId,
      rev: 3,
      phase: 'collect',
      anchor: 'hands',
    });

    const placeRes = await postCommand(rid(), { kind: 'kitchen_move', accessId, sessionId, rev: sessionRev, to: 'counter' });
    expect(placeRes.statusCode).toBe(200);
    const placeBody = placeRes.json<EconomyCommandResult>();
    rev = placeBody.serverRevision;
    sessionRev = Number(placeBody.detail?.rev);
    expect(sessionRev).toBe(4);
    expect(placeBody.detail).toMatchObject({ sessionId, anchor: 'counter', phase: 'prepared' });
    const physPrepared = placeBody.projection.physical as PhysicalInventoryState;
    expect(physPrepared.hands.twoHandTool).toBeNull();
    expect(physPrepared.kitchenV1?.session).toMatchObject({
      id: sessionId,
      rev: 4,
      phase: 'prepared',
      anchor: 'counter',
      recipeKey: 'home:tomato_egg',
    });
    expect(totalPantry(physPrepared, 'egg')).toBe(4);
    expect(totalPantry(physPrepared, 'tomato')).toBe(1);

    const completedIds = kitchenSteps('tomato_egg').map((step) => step.id);
    expect(completedIds.length).toBeGreaterThan(0);
    expect(validKitchenSteps('home:tomato_egg', completedIds)).toBe(true);
    const dishLook: DishLook = {
      plate: 1,
      pieces: 4,
      mix: 0,
      browning: 0,
      water: 0,
      points: [
        { x: 40, y: 50 },
        { x: 60, y: 50 },
      ],
    };
    const cookCommandId = rid();
    const cookCommand = {
      kind: 'cook_recipe',
      accessId,
      dishId: 'tomato_egg',
      sessionId,
      rev: sessionRev,
      look: dishLook,
      completedIds,
    };
    const cookRes = await postCommand(cookCommandId, cookCommand);
    expect(cookRes.statusCode).toBe(200);
    const cookBody = cookRes.json<EconomyCommandResult>();
    expect(cookBody.replayed).toBe(false);
    rev = cookBody.serverRevision;
    sessionRev = Number(cookBody.detail?.rev);
    const outputId = String(cookBody.detail?.outputId);
    const workId = String(cookBody.detail?.workId);
    expect(outputId).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
    expect(workId).toBe(cookCommandId);
    expect(sessionRev).toBe(5);
    expect(cookBody.detail).toMatchObject({
      dishId: 'tomato_egg',
      dishKey: 'home:tomato_egg',
      recipeKey: 'home:tomato_egg',
      firstTime: true,
      outputId,
      workId,
      actualLocation: { kind: 'kitchen_tray', sessionId },
      domainEvent: {
        eventId: `ev:${cookCommandId}:cook`,
        type: 'RecipeCompleted',
        recipeKey: 'home:tomato_egg',
        dishKey: 'home:tomato_egg',
        dishId: 'tomato_egg',
        firstTime: true,
        workId,
        look: dishLook,
      },
    });
    expect(cookBody.projection.pantry).toEqual({ egg: 3, milk: 2, bottled_water: 1 });
    // 成品还在厨房托盘，尚未交付到家中容器；旧口径的 treats 投影要等 kitchen_deliver
    expect(cookBody.projection.treats).toEqual({});
    const physCooked = cookBody.projection.physical as PhysicalInventoryState;
    // 只扣一次料：4 蛋 → 3 蛋，1 番茄 → 0
    expect(totalPantry(physCooked, 'egg')).toBe(3);
    expect(totalPantry(physCooked, 'tomato')).toBe(0);
    expect(physCooked.completedHomeRecipes).toContain('home:tomato_egg');
    expect(physCooked.kitchenV1?.counts['home:tomato_egg']).toBe(1);
    expect(physCooked.kitchenV1?.session).toMatchObject({
      id: sessionId,
      rev: 5,
      phase: 'cooked',
      anchor: 'counter',
      outputId,
      lines: [],
    });
    expect(physCooked.kitchenV1?.works).toHaveLength(1);
    expect(physCooked.kitchenV1?.works?.[0]).toMatchObject({
      workId,
      recipeKey: 'home:tomato_egg',
      look: dishLook,
    });
    expect(physCooked.stacks.some((s) => s.stackId === tomatoTrayId || s.stackId === eggTrayId)).toBe(false);
    expect(physCooked.stacks.find((s) => s.stackId === outputId)).toMatchObject({
      itemKind: 'treat',
      sku: 'tomato_egg',
      quantity: 1,
      ownerId: 'c1',
      location: { kind: 'kitchen_tray', sessionId },
      dishLook: { workId, look: dishLook },
    });

    // 同一 commandId 同载荷重放：返回原回执，不再扣料 / 再记完成 / 多生成品
    const replayRes = await postCommand(cookCommandId, cookCommand);
    expect(replayRes.statusCode).toBe(200);
    const replayBody = replayRes.json<EconomyCommandResult>();
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.serverRevision).toBe(rev);
    expect(replayBody.projection.pantry).toEqual({ egg: 3, milk: 2, bottled_water: 1 });
    expect(replayBody.projection.treats).toEqual({});
    const physReplayed = replayBody.projection.physical as PhysicalInventoryState;
    expect(totalPantry(physReplayed, 'egg')).toBe(3);
    expect(totalPantry(physReplayed, 'tomato')).toBe(0);
    expect(physReplayed.completedHomeRecipes.filter((key) => key === 'home:tomato_egg')).toHaveLength(1);
    expect(physReplayed.kitchenV1?.counts['home:tomato_egg']).toBe(1);
    expect(physReplayed.kitchenV1?.works?.filter((w) => w.workId === workId)).toHaveLength(1);
    expect(physReplayed.stacks.filter((s) => s.itemKind === 'treat' && s.sku === 'tomato_egg')).toHaveLength(1);

    const deliverRes = await postCommand(rid(), {
      kind: 'kitchen_deliver',
      accessId,
      sessionId,
      rev: sessionRev,
      outputId,
      dest: { kind: 'home_container', containerId: 'dining_table' },
    });
    expect(deliverRes.statusCode).toBe(200);
    const deliverBody = deliverRes.json<EconomyCommandResult>();
    rev = deliverBody.serverRevision;
    expect(deliverBody.detail).toMatchObject({
      outputId,
      actualLocation: { kind: 'home_container', containerId: 'dining_table' },
      session: null,
    });
    expect(deliverBody.projection.pantry).toEqual({ egg: 3, milk: 2, bottled_water: 1 });
    expect(deliverBody.projection.treats).toEqual({ tomato_egg: 1 });
    const physDelivered = deliverBody.projection.physical as PhysicalInventoryState;
    expect(physDelivered.kitchenV1?.session ?? null).toBeNull();
    expect(physDelivered.hands.twoHandTool).toBeNull();
    expect(physDelivered.completedHomeRecipes).toContain('home:tomato_egg');
    expect(physDelivered.kitchenV1?.counts['home:tomato_egg']).toBe(1);
    expect(physDelivered.kitchenV1?.works).toHaveLength(1);
    expect(physDelivered.stacks.find((s) => s.stackId === outputId)).toMatchObject({
      itemKind: 'treat',
      sku: 'tomato_egg',
      quantity: 1,
      ownerId: 'c1',
      location: { kind: 'home_container', containerId: 'dining_table' },
      dishLook: { workId, look: dishLook },
    });

    // 交付后换新 commandId 再提交同一旧会话成菜：被 409 KITCHEN_STALE 拒绝，不再扣料或产出
    const duplicateCookRes = await postCommand(rid(), cookCommand);
    expect(duplicateCookRes.statusCode).toBe(409);
    expect(errorOf(duplicateCookRes.body).code).toBe('KITCHEN_STALE');

    await expectInventoryProtected(app, opened, rev, { kind: 'consume_item', stackId: waterStack.stackId, currentMapId: 'home' });
    const afterTamper = (await send(app, 'GET', '/api/v1/saves/c1/economy', undefined, { cookie })).json<EconomyProjectionDto>();
    expect(afterTamper.serverRevision).toBe(rev);
    expect(afterTamper.coins).toBe(37);
    expect(afterTamper.pantry).toEqual({ egg: 3, milk: 2, bottled_water: 1 });
    expect(afterTamper.treats).toEqual({ tomato_egg: 1 });
    const afterTamperPhys = afterTamper.physical as PhysicalInventoryState;
    expect(afterTamperPhys.completedHomeRecipes).toContain('home:tomato_egg');
    expect(afterTamperPhys.kitchenV1?.counts['home:tomato_egg']).toBe(1);
    expect(afterTamperPhys.kitchenV1?.works?.map((w) => w.workId)).toEqual([workId]);
    expect(afterTamperPhys.kitchenV1?.session ?? null).toBeNull();
    expect(afterTamperPhys.stacks.find((s) => s.stackId === eggStackId)?.quantity).toBe(3);
    expect(afterTamperPhys.stacks.some((s) => s.sku === 'tomato')).toBe(false);
    expect(afterTamperPhys.stacks.find((s) => s.stackId === outputId)).toMatchObject({
      itemKind: 'treat',
      sku: 'tomato_egg',
      quantity: 1,
      location: { kind: 'home_container', containerId: 'dining_table' },
      dishLook: { workId, look: dishLook },
    });

    // 8) 超市工作凭据：签发补货任务 → 未完成拒领 → 完成后一次发薪 → 重复领被拒
    const issueRes = await postCommand(rid(), {
      kind: 'issue_market_work_task',
      shiftId: 'shift_01',
      jobKind: 'stock_clerk',
      difficultyTier: 2,
      targets: [{ sku: 'milk', qty: 3 }, { sku: 'pear', qty: 2 }],
    });
    expect(issueRes.statusCode).toBe(200);
    const issueBody = issueRes.json<EconomyCommandResult>();
    rev = issueBody.serverRevision;
    const taskId = String(issueBody.detail?.taskId);

    const badWork = await postCommand(rid(), {
      kind: 'complete_market_work',
      taskId,
      jobKind: 'stock_clerk',
      completedTargets: [{ sku: 'milk', qty: 1 }],
      independent: true,
      hintsUsed: 0,
    });
    expect(badWork.statusCode).toBe(400);

    const goodWork = await postCommand(rid(), {
      kind: 'complete_market_work',
      taskId,
      jobKind: 'stock_clerk',
      completedTargets: [{ sku: 'milk', qty: 3 }, { sku: 'pear', qty: 2 }],
      independent: true,
      hintsUsed: 0,
    });
    expect(goodWork.statusCode).toBe(200);
    const goodBody = goodWork.json<EconomyCommandResult>();
    rev = goodBody.serverRevision;
    expect(goodBody.detail?.creditedAmount).toBe(14); // tier 2 (12) + independent bonus (2)
    expect(goodBody.projection.coins).toBe(51);

    const dupWork = await postCommand(rid(), {
      kind: 'complete_market_work',
      taskId,
      jobKind: 'stock_clerk',
      completedTargets: [{ sku: 'milk', qty: 3 }, { sku: 'pear', qty: 2 }],
      independent: true,
      hintsUsed: 0,
    });
    expect(dupWork.statusCode).toBe(409);
  });
});
