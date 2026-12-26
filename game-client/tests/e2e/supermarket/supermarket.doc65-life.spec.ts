import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { isHumanNpcId } from '../../../src/core/actor/humanNpcs';
import { closeAllDialogs, createCharacter, dismissGuide, expect, openApp, readEconomy, test } from '../helpers';
import { testWithClock } from '../clock/fixture';
import { enterTownBuilding, leaveHome } from '../domains/portals';
import { dismissRouteSticker, focusMarketSku, focusMarketStation, panMarketTo, tapMarketGround, tapMarketStation } from '../domains/shopping';

const clockTest = testWithClock('10:07');

clockTest('65 号超市真实入店轮换访客，离店回收，同店员工保留居民身份 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await leaveHome(page);
  const visitors = page.locator('[data-market-npc="shopper"]');
  const read = () => visitors.evaluateAll((nodes) => nodes.map(node => ({
    id: node.getAttribute('data-npc-id')!,
    preset: node.getAttribute('data-npc-preset')!,
    kind: node.getAttribute('data-npc-kind'),
    route: node.getAttribute('data-market-route'),
  })));
  const enterAndMeet = async () => {
    await enterTownBuilding(page, 'supermarket');
    await dismissRouteSticker(page);
    // Move clear of the shared portal so people can walk in from town.
    await panMarketTo(page, 270, 266);
    await tapMarketGround(page, 197, 399);
    await expect.poll(() => visitors.count(), { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) }).toBeGreaterThanOrEqual(1);
    const group = await read();
    expect(group.length).toBeGreaterThan(0);
    expect(group.length).toBeLessThanOrEqual(3);
    await expect(page.locator('[data-npc-id^="visitor:"]')).toHaveCount(0);
    for (const { id, preset, kind, route } of group) {
      expect(isHumanNpcId(id)).toBe(true);
      expect(kind).toBe('resident');
      expect(preset).toBe(`npc:${id}`);
      expect(route).toMatch(/^V[1-4]$/);
      await expect(page.locator(`[data-npc-id="${id}"]`)).toHaveCount(1);
    }
    return group;
  };
  const visibleVisitor = () => visitors.evaluateAll((nodes) => nodes.some(node => {
    const box = node.getBoundingClientRect();
    return node.hasAttribute('transform') && box.width > 0 && box.height > 0 &&
      box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight;
  }));
  const visitorWorld = () => visitors.evaluateAll((nodes) => {
    for (const node of nodes) {
      const match = /translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/.exec(node.getAttribute('transform') ?? '');
      if (match) return { x: Number(match[1]), y: Number(match[2]) };
    }
    return null;
  });
  const captureVisitor = async (file: string) => {
    // Off-screen actors have stable nodes, but the renderer defers their view transforms.
    // Pan across the store until a visitor is on screen; a visitor standing along the viewport edge
    // (box clipped) is centred on its own world transform so the captured frame shows a whole actor.
    const stations = ['stand_produce', 'shelf_grocery', 'stand_decor', 'fridge_meat', 'freezer_seafood', 'fridge_dairy', 'checkout_counter', 'cart_rack', 'locker_bank'] as const;
    for (const id of stations) {
      if (await visibleVisitor()) break;
      await focusMarketStation(page, id, 255);
      const point = await visitorWorld();
      if (point && !(await visibleVisitor())) await panMarketTo(page, point.x, point.y);
    }
    await expect.poll(visibleVisitor, { timeout: scaledTimeout('UI_READY') }).toBe(true);
    await page.screenshot({ path: info.outputPath(file) });
  };
  const first = await enterAndMeet();
  for (const id of ['leo', 'sam', 'mia']) await expect(page.locator(`[data-npc-id="${id}"]`)).toHaveCount(1);
  await captureVisitor('market-visit-1.png');
  await focusMarketStation(page, 'entrance_door');
  await tapMarketStation(page, 'entrance_door');
  await expect(page).toHaveURL(/#\/town$/, { timeout: scaledTimeout('ACTOR_ARRIVED', 60_000) });
  await expect(visitors).toHaveCount(0);
  const second = await enterAndMeet();
  expect(second.some(({ preset }) => first.every((visitor) => visitor.preset !== preset))).toBe(true);
  await info.attach('visit-instances', { body: JSON.stringify({ first, second }), contentType: 'application/json' });
  await captureVisitor('market-visit-2.png');
});

clockTest('65 号采购帮手错取、重听、少取和补齐，只结算一次工资 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  const action = (id: string) => page.locator(`[data-oam-action="${id}"]`);
  const station = (id: string) => page.locator(`[data-market-station="${id}"]`);
  const progress = page.locator('[data-scene-status-slot] [data-status-progress]');
  const status = page.locator('[data-scene-status-slot="true"]');
  const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`) });
  const arrivals = { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) };
  const wallet = () => readEconomy(page);
  // 一张工单在服务端有两行记录：shop_operations 的业务记录（先出现，不带内容）和 market_work_tasks 的工单（带工作目标）。
  // 这里要的是带工作目标的那一行，和 doc59 用例按 source:serviceId 认的是同一条
  const workOrder = async () => (await wallet()).activeTasks?.find(({ source, serviceId }) => source === 'market_work_tasks' && serviceId === 'shopping_assistant');
  const ledgerWrites: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST' || !request.url().includes('/economy')) return;
    try {
      const body = request.postDataJSON() as { command?: { kind?: string; taskId?: string } };
      const order = body.command;
      if (order?.kind === 'complete_market_work' && order.taskId) ledgerWrites.push(order.taskId);
    } catch { /* Only structured economy commands count here. */ }
  });

  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await leaveHome(page);
  await enterTownBuilding(page, 'supermarket');
  await dismissRouteSticker(page);
  const initial = await wallet();
  await station('cart_rack').tap();
  await expect(status).toContainText(/Cart \(0\)|购物车\(0\)/);

  const findLeoAction = async (id: string) => {
    const button = action(id);
    const next = page.locator('[data-oam-next="true"]');
    if (!(await button.isVisible())) {
      await closeAllDialogs(page);
      await focusMarketStation(page, 'checkout_counter', 228);
      // 主角 / 排队的顾客常站在柜台正前，直接点设施的中心会点在人物身上：用公共助手找柜台上真正可点的位置
      await tapMarketStation(page, 'checkout_counter');
    }
    for (let index = 0; index < 4 && !(await button.isVisible()); index++) {
      await expect(button.or(next).first()).toBeVisible(arrivals);
      if (await button.isVisible() || !(await next.isVisible())) break;
      await next.tap();
    }
    await expect(button).toBeVisible(arrivals);
    return button;
  };

  await (await findLeoAction('leo_hire')).tap();
  await expect(status).toContainText(/Employee|员工/);
  await (await findLeoAction('job_shop_asst')).tap();
  await expect.poll(workOrder, { timeout: scaledTimeout('SAVE_CLOUD') }).toMatchObject({ serviceId: 'shopping_assistant' });
  const order = (await workOrder())!;
  const targets = order.targets!;
  expect(targets.length).toBeGreaterThan(0);
  const total = targets.reduce((sum, line) => sum + line.qty, 0);
  expect(total).toBeGreaterThan(1);
  await expect(progress).toHaveAttribute('data-status-progress', `0/${total}`);
  await expect(status).toContainText(/Shopping Assistant.*Serving|采购帮手.*服务中/, arrivals);

  const skuNode = (skuId: string) => page.locator(`[data-market-sku="${skuId}"]`);
  const findSku = async (skuId: string) => {
    await closeAllDialogs(page);
    const sku = skuNode(skuId);
    await focusMarketSku(page, sku);
    await expect(sku).toBeInViewport();
    await sku.tap();
    return action('pick_for_cust');
  };
  const skuIds = await page.locator('[data-market-sku]').evaluateAll((nodes) => nodes.map(node => node.getAttribute('data-market-sku')!));
  const originalStock = new Map(await Promise.all(targets.map(async ({ sku }) => [sku, await skuNode(sku).getAttribute('data-stock')] as const)));
  const wrongSku = skuIds.find((id) => !targets.some(({ sku }) => sku === id))!;
  await expect(await findSku(wrongSku)).toBeDisabled(arrivals);
  await expect(progress).toHaveAttribute('data-status-progress', `0/${total}`);
  await shot('order-wrong-item-disabled');

  await (await findLeoAction('job_repeat_order')).tap();
  const firstItem = skuNode(targets[0].sku);
  const english = (await firstItem.getAttribute('data-word-en'))!;
  const chinese = (await firstItem.getAttribute('data-word-zh'))!;
  expect(english && chinese).toBeTruthy();
  const repeated = page.locator('.world-bubble[data-bubble-tag="assistant-order"]');
  await expect(repeated).toContainText(chinese, arrivals);
  await expect(repeated).toContainText(english);
  await shot('order-repeat');

  await (await findSku(targets[0].sku)).tap(arrivals);
  await expect(progress).toHaveAttribute('data-status-progress', `1/${total}`);
  await (await findLeoAction('job_deliver_order')).tap();
  await expect(page.locator('#toast')).toContainText(/还差一点点/);
  await expect(progress).toHaveAttribute('data-status-progress', `1/${total}`);
  expect((await wallet()).coins).toBe(initial.coins);
  expect(ledgerWrites).toEqual([]);

  let picked = 1;
  for (const [index, { sku, qty }] of targets.entries()) {
    for (let i = index === 0 ? 1 : 0; i < qty; i++) {
      await (await findSku(sku)).tap(arrivals);
      await expect(progress).toHaveAttribute('data-status-progress', `${++picked}/${total}`);
    }
    await expect(await findSku(sku)).toBeDisabled(arrivals);
  }
  await expect(status).toContainText(/Ready to|可以|已备齐/, arrivals);
  const deliver = await findLeoAction('job_deliver_order');
  await expect(deliver).toContainText(/Deliver Order|交付采购清单/);
  const box = (await deliver.boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);

  const wage = [0, 8, 12, 16][order.difficultyTier ?? 1];
  await expect.poll(async () => (await wallet()).coins, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(initial.coins + wage);
  await expect.poll(workOrder, { timeout: scaledTimeout('SAVE_CLOUD') }).toBeUndefined();
  const settled = await wallet();
  expect(settled.physical).toEqual(initial.physical);
  expect(settled.pantry).toEqual(initial.pantry);
  // 采购扣掉的货架库存由理货员从仓库补回：要等山姆走一趟仓库和货架，慢机上比默认 15 秒的断言等待久，按 NPC 到达的超时等
  await expect.poll(async () => Object.fromEntries(await Promise.all(
    [...originalStock.keys()].map(async sku => [sku, await skuNode(sku).getAttribute('data-stock')] as const),
  )), { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000), message: '理货员把采购扣掉的货架库存补回采购前' })
    .toEqual(Object.fromEntries(originalStock));
  expect(ledgerWrites).toEqual([order.taskId]);

  await (await findLeoAction('job_shop_asst')).tap();
  await expect.poll(workOrder, { timeout: scaledTimeout('SAVE_CLOUD') }).toMatchObject({ serviceId: 'shopping_assistant' });
  const nextOrder = (await workOrder())!;
  expect(nextOrder.taskId).not.toBe(order.taskId);
  await (await findLeoAction('leo_quit')).tap();
  await expect(status).not.toContainText(/Employee|员工/);
  expect((await wallet()).coins).toBe(initial.coins + wage);
  expect(ledgerWrites).toEqual([order.taskId]);
  await shot('order-settled-and-next-cancelled');
});
