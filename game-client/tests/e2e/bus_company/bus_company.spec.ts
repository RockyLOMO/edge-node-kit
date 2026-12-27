/**
 * 48 号公交公司室内实测（按文件名归入 bus_company 域，门禁按域自动选中）。
 *
 * 全部走真实界面：建号 → 进公交公司 → 四角导航移镜头 → 真实点按设施、走近、在面板 / 弹窗里操作；
 * 钱、卡、任务、工资一律读服务端的权威经济投影（readEconomy），不看也不改本机存档里的数字。
 * 端到端的时钟固定在 10:30（公司 07:00–22:00 营业）。乘车、车辆和司机在小镇里的那一圈见 town.doc48.spec.ts。
 *
 * - 售票柜台：只有整数套餐；买到的卡是服务端签发的，钱包如实扣款，再买一份充到同一张卡上；
 * - 售票员：储物柜一次点按直接入职、上班穿制服；订单由服务端派；找错不扣钱可以重来，找对只多出工资；
 * - 调度板：两条线路、工资 8 / 12；接单后是司机、穿司机制服；员工门和车库门拦住非员工并给提示。
 */
import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { BUS_CLERK_TASKS, BUS_DRIVER_TASKS, BUS_PRODUCTS, busOfferText } from '../../../../shared/bus_company/bus';
import { decomposeAmountGreedy } from '../../../../shared/economy/economy';
import type { EconomyProjectionDto } from '../../../../shared/protocol';
import {
  closeAllDialogs,
  gotoScene,
  expect,
  expectModalsFit,
  expectNoHorizontalScroll,
  expectTouchTargets,
  outfitOf,
  readEconomy,
  readSave,
  tapWhenClear,
  test,
  waitForSceneCameraSettled,
} from '../helpers';
import { openScene } from '../domains/fixture';
import { playerWorld, walkToMagicStreetStop, walkTownTo } from '../domains/townWalk';
import { busStopAnchors48 } from '../../../src/core/scene/town/townProps';

/**
 * 顶部悬浮 HUD 的图标按钮和标题按 44px 设计（AGENTS §2.1 第 5 条的下限是 44 CSS px、尽量 48，和小屋 37 号用例同一口径）；
 * 面板标题是对象名兼重听入口，按文字行高排版，不参与热区门禁。其余控件一律按 48 断言。
 */
const HUD_TOUCH_44 = {
  selector: '.top-hud.is-home-hud .hud-btn, .top-hud.is-home-hud .hud-title-btn, [data-object-menu="true"] .oam-nav-btn',
  min: 44,
  ignore: '[data-object-menu="true"] .oam-title-btn',
};

const SCENE = '[data-bus-company-scene="true"]';
const WORLD = '.bus-company-world';
const player = (page: Page) => page.locator('[data-bus-company-player="true"]');
const statusSlot = (page: Page) => page.locator('[data-scene-status-slot="true"]');
const propMenu = (page: Page, id: string) => page.locator(`[data-object-menu="true"][data-target-id="bus_company:${id}"]`);
const hint = (page: Page) => page.locator('[data-entity-hint="true"]:not([hidden])');

/** 真实点一下室内设施：点它的中心，被主角、顾客或飘着的泡泡挡住时等它们让开 */
async function tapProp(page: Page, id: string, position?: { x: number; y: number }): Promise<void> {
  await tapWhenClear(page, page.locator(`[data-bus-prop="${id}"]`), { message: `${id} 的点击点一直被别的东西挡着，或者不在镜头里`, position });
}

/** 点四角导航把镜头移到目标分区（只移镜头，不传送人物），等镜头停稳 */
async function goZone(page: Page, zone: string): Promise<void> {
  await page.locator(`[data-zone-nav-target="${zone}"]`).tap();
  await waitForSceneCameraSettled(page, WORLD, 'transform');
}

/** 等主角真的走到位：不再在走，也没有待执行的走近 */
async function whenPlayerIdle(page: Page): Promise<void> {
  await expect(player(page)).not.toHaveClass(/is-walking/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
}

/** 人物此刻朝向那一面里真实画出来的制服层（正面 / 背面 / 侧面各带一个 data-uniform 标记，没穿的朝向不显示） */
const wornUniform = (page: Page, uniform: string) => page.locator(`${SCENE} [data-bus-company-player="true"] [data-uniform="${uniform}"]:visible`).first();

test('48 公交公司：售票柜台只写整数套餐；4 次卡是服务端签发的，再买一份充到同一张卡上；时刻表营业中 @bus_company', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  await openScene(page, 'bus_company');
  await expect(page.locator(SCENE)).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expectTouchTargets(page, 48, '公交公司大厅', HUD_TOUCH_44);
  const before = await readEconomy(page);
  expect(before.busCard).toBeNull();
  expect(before.busWork).toBeNull();

  // 镜头从入口移到售票柜台；柜台只有一个可执行动作：点一次直接走过去打开套餐，不弹只有一项的菜单
  await goZone(page, 'counter');
  await tapProp(page, 'ticket_counter');
  const modal = page.locator('[data-bus-pass-modal="true"]');
  await expect(modal).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
  await expect(modal.locator('[data-bus-passes]')).toBeVisible();

  // 48 号 §11.2：正好三份次数卡套餐，每份只写「次数 · 总价 · 立省」三个整数；文案和公共票卡目录逐字一致
  const passes = BUS_PRODUCTS.filter((p) => p.id !== 'bus_cash_single');
  await expect(modal.locator('[data-bus-offer]')).toHaveCount(passes.length);
  for (const pass of passes) {
    const offer = busOfferText(pass);
    await expect(modal.locator(`[data-bus-offer="${pass.id}"]`)).toContainText(offer.en);
    await expect(modal.locator(`[data-bus-offer="${pass.id}"]`)).toContainText(offer.zh);
  }
  await expect(modal.locator('[data-bus-offer="bus_pass_4"]')).toContainText('4 rides · 10 coins (Save 2)');
  await expect(modal.locator('[data-bus-offer="bus_pass_10"]')).toContainText('10 rides · 22 coins (Save 8)');
  await expect(modal.locator('[data-bus-offer="bus_pass_20"]')).toContainText('20 rides · 40 coins (Save 20)');
  // 面向 1–2 年级：整个面板不出现 2.5、2.2 这类均价小数
  await expect(modal).not.toContainText(/\d+\.\d+/);
  await expectModalsFit(page, '公交卡套餐');
  await expectTouchTargets(page, 48, '公交卡套餐', HUD_TOUCH_44);

  // 买 4 次卡；弹窗不关，再买一份：同一张卡充到 8 次，钱包每次如实少 10 币
  let cardId = '';
  for (const [rides, spent] of [
    [4, 10],
    [8, 20],
  ] as const) {
    await modal.locator('[data-bus-offer="bus_pass_4"]').tap();
    await expect(modal.locator('[data-bus-confirm]')).toContainText('Pay 10 coins from your wallet?');
    await modal.locator('[data-bus-pay]').tap();
    // 卡是服务端发的：等权威投影里真的到账
    await expect.poll(async () => (await readEconomy(page)).busCard?.rides, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(rides);
    const after: EconomyProjectionDto = await readEconomy(page);
    expect(after.busCard?.cardId, '服务端要给出卡号').toBeTruthy();
    if (cardId) expect(after.busCard?.cardId, '再买一份是给同一张卡充次数，不另发新卡').toBe(cardId);
    cardId = after.busCard?.cardId ?? '';
    expect(after.coins, `买到 ${rides} 次后钱包只少 ${spent} 币`).toBe(before.coins - spent);
    await expect(modal.locator('[data-bus-card-status]')).toContainText(`${rides} rides`);
  }
  await closeAllDialogs(page);

  // 时刻表：端到端时钟 10:30，服务在营业
  await goZone(page, 'routes');
  await tapProp(page, 'timetable_board');
  const timetable = page.locator('[data-bus-timetable]');
  await expect(timetable).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(timetable.locator('[data-bus-service-open="true"]')).toBeVisible();
  await expect(timetable).toContainText('Buses are running now');
  await expect(timetable.locator('[data-bus-timetable-bus]')).toHaveCount(4);
  await expect(timetable).not.toContainText(/\d+\.\d+/);
  await expectModalsFit(page, '时刻表');
  await closeAllDialogs(page);
});

test('48 公交公司：储物柜一次点按入职售票员、上班穿制服；订单是服务端派的，找错不扣钱、找对只多工资；下班换回自己的穿搭 @bus_company', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 360_000));
  await openScene(page, 'bus_company');
  await expect(page.locator(SCENE)).toBeVisible();
  const before = await readEconomy(page);
  expect(before.busWork).toBeNull();
  const ownOutfit = outfitOf((await readSave(page))!);
  expect(Object.keys(ownOutfit).length, '角色自己的穿搭要先读得到').toBeGreaterThan(0);

  // 入职只有一个动作：点一下储物柜，直接走过员工门去办，不弹只有一项的菜单
  await goZone(page, 'counter');
  await tapProp(page, 'staff_locker');
  await expect(statusSlot(page)).toContainText(/Ticket Clerk|售票员/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
  const hired = await readEconomy(page);
  expect(hired.busWork?.job).toBe('clerk');
  const order = BUS_CLERK_TASKS.find((t) => t.id === hired.busWork?.taskKey);
  expect(order, `服务端派的订单要在 C01–C05 里，实际是 ${hired.busWork?.taskKey}`).toBeTruthy();
  expect(hired.busWork?.wage).toBe(order!.wage);
  expect(hired.busWork?.order).toEqual({ productId: order!.productId, tender: order!.tender, price: order!.price });
  // 上班时穿售票员制服（不写进存档：这是渲染期的工作服覆盖）
  await whenPlayerIdle(page);
  await expect(player(page)).toHaveAttribute('data-bus-uniform', 'bus_clerk');
  await expect(wornUniform(page, 'bus_clerk')).toBeVisible();
  await expect(statusSlot(page).locator('[data-status-progress]')).toHaveText('0/3');

  // 收银机：接待顾客。顾客从大门沿排队位走到柜台前，接待面板才打开
  await tapProp(page, 'cash_register');
  const ticket = page.locator('[data-bus-ticket-modal="true"]');
  await expect(ticket).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
  await expect(ticket.locator('[data-bus-order]')).toHaveAttribute('data-bus-order', order!.id);
  await expect(ticket).toContainText(`Pays ${order!.tender}`);
  await expect(ticket).toContainText(`Price ${order!.price}`);
  // 找多少要玩家自己算：面板里只给算式，不给答案
  await expect(ticket.locator('[data-bus-change-eq]')).toHaveText(`${order!.tender} − ${order!.price} = ?`);
  await expectModalsFit(page, '售票');
  await expectTouchTargets(page, 48, '售票', HUD_TOUCH_44);

  // 先故意找错一次：只是本地看一眼，不发给服务端、不扣任何东西，托盘清空可以重来
  const wrongDenom = order!.change === 1 ? 'coin_2' : 'coin_1';
  await ticket.locator(`[data-bus-drawer="${wrongDenom}"]`).tap();
  await ticket.locator(`[data-bus-give="${order!.productId}"]`).tap();
  await ticket.locator('[data-bus-serve]').tap();
  await expect(ticket.locator('.checkout-feedback')).toContainText(/Count the coins again|数一数/, { timeout: scaledTimeout('UI_READY', 8_000) });
  const afterWrong = await readEconomy(page);
  expect(afterWrong.coins, '找错不扣钱').toBe(before.coins);
  expect(afterWrong.busWork?.taskId, '找错后这一单还在手上').toBe(hired.busWork?.taskId);
  await expect(ticket.locator('[data-bus-change-total]')).toHaveText('0');
  await expect(ticket).toBeVisible();

  // 按公共面额规则凑出正确的找零，递对东西
  for (const [denom, count] of Object.entries(decomposeAmountGreedy(order!.change)) as Array<[string, number]>) {
    for (let i = 0; i < count; i += 1) await ticket.locator(`[data-bus-drawer="${denom}"]`).tap();
  }
  await expect(ticket.locator('[data-bus-change-total]')).toHaveText(String(order!.change));
  await ticket.locator(`[data-bus-give="${order!.productId}"]`).tap();
  await ticket.locator('[data-bus-serve]').tap();
  // 工资是服务端发的：钱包只多出这一单的工资；顾客递来的钱从不经过玩家的钱包
  await expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(before.coins + order!.wage);
  const paid = await readEconomy(page);
  expect(paid.busWork?.taskId ?? null, '交回后手上不再是这一单（之后的下一单另算）').not.toBe(hired.busWork?.taskId);
  await expect(ticket).toBeHidden();
  await expect(statusSlot(page).locator('[data-status-progress]')).toHaveText('1/3');

  // 下班：这时储物柜不止一个动作，走公共面板
  await tapProp(page, 'staff_locker');
  await expect(propMenu(page, 'staff_locker')).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
  await propMenu(page, 'staff_locker').locator('[data-oam-action="quit_clerk"]').tap();
  await expect(statusSlot(page)).toContainText(/Customer|顾客/, { timeout: scaledTimeout('UI_READY', 8_000) });
  await expect(statusSlot(page)).not.toContainText(/Ticket Clerk|售票员/);
  await expect(player(page)).toHaveAttribute('data-bus-uniform', '');
  await expect(page.locator(`${SCENE} [data-bus-company-player="true"] [data-uniform]`)).toHaveCount(0);
  // 存档里的穿搭从头到尾是角色自己的那一份
  expect(outfitOf((await readSave(page))!)).toEqual(ownOutfit);
});

test('48 公交公司：调度板两条线路 8 / 12 币；接单后是司机、穿司机制服；员工门和车库门拦住非员工并给提示 @bus_company', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  await openScene(page, 'bus_company');
  await expect(page.locator(SCENE)).toBeVisible();
  const before = await readEconomy(page);
  expect(before.busWork).toBeNull();

  // 还不是员工：员工门只给提示，不放行、不开面板
  await goZone(page, 'counter');
  await tapProp(page, 'staff_door', { x: 20, y: 24 });
  await expect(hint(page)).toHaveAttribute('data-target-id', 'bus_company:staff_door', { timeout: scaledTimeout('UI_READY', 8_000) });
  const staffDoorHint = await hint(page).innerText();
  expect(staffDoorHint).toMatch(/Staff Door/);
  expect(staffDoorHint).toMatch(/Bus staff only/);
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
  await expect(player(page)).toHaveAttribute('data-bus-uniform', '');

  // 车库门同理：不是公交员工不能走
  await goZone(page, 'depot');
  await tapProp(page, 'exit_to_depot');
  await expect(hint(page)).toHaveAttribute('data-target-id', 'bus_company:exit_to_depot', { timeout: scaledTimeout('UI_READY', 8_000) });
  const depotHint = await hint(page).innerText();
  expect(depotHint).toMatch(/Bus Depot/);
  expect(depotHint).toMatch(/Bus staff only/);
  expect((await readEconomy(page)).busWork, '只看提示，不会被派任务').toBeNull();
  await expect(page.locator(SCENE)).toBeVisible();

  // 调度板：两条线路一起选（多动作 → 公共面板），工资写全、不被省略号吃掉
  await tapProp(page, 'dispatch_board');
  await expect(propMenu(page, 'dispatch_board')).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
  const board = propMenu(page, 'dispatch_board');
  await expect(board.locator('[data-oam-action]')).toHaveCount(BUS_DRIVER_TASKS.length);
  await expect(board.locator('[data-oam-action="drive_bus_1"]')).toContainText('8 coins');
  await expect(board.locator('[data-oam-action="drive_bus_2"]')).toContainText('12 coins');
  const clippedLabels = await board.locator('.oam-btn-lbl').evaluateAll((els) =>
    els.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent ?? ''),
  );
  expect(clippedLabels, '面板里的动作名要读得全').toEqual([]);
  await expectTouchTargets(page, 48, '调度板', HUD_TOUCH_44);

  // 接生活环线：先走到调度板前，服务端签发这一圈的任务
  await board.locator('[data-oam-action="drive_bus_1"]').tap();
  await expect.poll(async () => (await readEconomy(page)).busWork?.job, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe('driver');
  const task = (await readEconomy(page)).busWork;
  expect(task).toMatchObject({ job: 'driver', taskKey: 'D01', routeId: 'bus_1', wage: 8, order: null });
  await expect(statusSlot(page)).toContainText(/Driver|司机/, { timeout: scaledTimeout('UI_READY', 8_000) });
  await expect(player(page)).toHaveAttribute('data-bus-uniform', 'bus_driver');
  await expect(wornUniform(page, 'bus_driver')).toBeVisible();
  // 接单不替玩家走路：人还在大厅里，去车库由玩家自己从车库门走过去；接单本身不动钱包
  await expect(page.locator(SCENE)).toBeVisible();
  expect((await readEconomy(page)).coins).toBe(before.coins);
});

test('48 公交公司：售票员没办完订单就下班，手上的任务放回服务端（作废、不发工资），名额让出来后能接司机班 @bus_company', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  await openScene(page, 'bus_company');
  await expect(page.locator(SCENE)).toBeVisible();
  const before = await readEconomy(page);
  expect(before.busWork).toBeNull();

  // 入职：服务端派了一单
  await goZone(page, 'counter');
  await tapProp(page, 'staff_locker');
  await expect(statusSlot(page)).toContainText(/Ticket Clerk|售票员/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  const hired = await readEconomy(page);
  expect(hired.busWork?.job).toBe('clerk');
  expect(hired.busWork?.taskId).toBeTruthy();
  await whenPlayerIdle(page);

  // 顾客还没走到柜台就下班：手上的订单放回服务端，不发工资
  await tapProp(page, 'staff_locker');
  await expect(propMenu(page, 'staff_locker')).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
  await propMenu(page, 'staff_locker').locator('[data-oam-action="quit_clerk"]').tap();
  await expect(statusSlot(page)).toContainText(/Customer|顾客/, { timeout: scaledTimeout('UI_READY', 8_000) });
  await expect.poll(async () => (await readEconomy(page)).busWork?.taskId ?? null, { timeout: scaledTimeout('SAVE_CLOUD') }).toBeNull();
  const quit = await readEconomy(page);
  expect(quit.coins, '下班不发工资').toBe(before.coins);

  // 名额让出来了：现在能接司机班（以前要等那张单 15 分钟过期）。调度板在车库分区，先把镜头移过去
  await goZone(page, 'depot');
  await tapProp(page, 'dispatch_board');
  await expect(propMenu(page, 'dispatch_board')).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
  await propMenu(page, 'dispatch_board').locator('[data-oam-action="drive_bus_1"]').tap();
  await expect.poll(async () => (await readEconomy(page)).busWork?.job, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe('driver');
  expect((await readEconomy(page)).busWork).toMatchObject({ job: 'driver', taskKey: 'D01', routeId: 'bus_1', wage: 8 });
  await expect(statusSlot(page)).toContainText(/Driver|司机/, { timeout: scaledTimeout('UI_READY', 8_000) });
  await expect(player(page)).toHaveAttribute('data-bus-uniform', 'bus_driver');
  expect((await readEconomy(page)).coins, '接单本身不动钱包').toBe(before.coins);
});

test('E56-A02 买卡、走到车门、夹卡上车只扣一次 @bus_company', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 540_000));
  await openScene(page, 'bus_company');
  await goZone(page, 'counter');
  await tapProp(page, 'ticket_counter');
  const modal = page.locator('[data-bus-pass-modal="true"]');
  await modal.locator('[data-bus-offer="bus_pass_4"]').tap({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await modal.locator('[data-bus-pay]').tap();
  await expect.poll(async () => (await readEconomy(page)).busCard?.rides, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(4);
  await closeAllDialogs(page);
  await gotoScene(page, 'town');
  await walkToMagicStreetStop(page);
  const bus = page.locator('.town-bus[data-bus-route="bus_1"][data-bus-stop="bus_magic"][data-door-open="true"][data-tappable="true"]');
  await expect(bus).toBeVisible({ timeout: scaledTimeout('START_GATE', 240_000) });
  const panel = page.locator('[data-bus-stop-panel][data-bus-stop="bus_magic"]');
  // 车门只在靠站窗口开着：tapWhenClear 用短超时 boundingBox 在预算内跨到站窗口轮询，
  // 一旦 click 真正落在车门热区（mouse.click，车门根节点监听 click）就返回，绝不盲重复点把面板再关掉。
  await tapWhenClear(page, bus.locator('.town-bus-hit').first(), { timeoutMs: scaledTimeout('START_GATE', 240_000), message: '点公交车门上车' });
  await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await panel.locator('[data-oam-action="to_bus_market"]').tap({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
  // 服务端本机响应可能比 Playwright 轮询快，在提交前订阅渲染节点。
  const pinch = page.evaluate(() => new Promise<boolean>((resolve) => {
    const observer = new MutationObserver((changes) => {
      for (const change of changes) for (const node of change.addedNodes) {
        if (node instanceof Element && node.querySelector('[data-gesture="tap_card"] .layer-hand[data-hand="right"][data-grip="pinch"]')) {
          observer.disconnect();
          resolve(true);
        }
      }
    });
    observer.observe(document.body, { subtree: true, childList: true });
    setTimeout(() => { observer.disconnect(); resolve(false); }, 15_000);
  }));
  await panel.locator('[data-oam-action="pay_card"]').tap();
  await expect(page.locator('[data-bus-ride-hud]')).toHaveAttribute('data-ride-state', 'aboard', { timeout: scaledTimeout('SAVE_CLOUD', 30_000) });
  expect(await pinch).toBe(true);
  await expect.poll(async () => (await readEconomy(page)).busCard?.rides).toBe(3);
});

test('E56-A02 接班、出车库门、驾驶座双手握轮 @bus_company', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 660_000));
  await openScene(page, 'bus_company');
  await goZone(page, 'depot');
  await tapProp(page, 'dispatch_board');
  await propMenu(page, 'dispatch_board').locator('[data-oam-action="drive_bus_2"]').tap();
  await expect.poll(async () => (await readEconomy(page)).busWork?.job, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe('driver');
  await tapProp(page, 'exit_to_depot');
  await expect(page.locator('[data-bus-depot-door="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 30_000) });
  // 司机提示「请到公交公司站等」（d.where === 'stop' 时 2 路在公交公司站交接，原只点在车库院里 (340,410) 会让主角与镜头
  // 离公交公司站候车点约 760 世界单位、车停站时完全在屏幕外）：按提示真实走到公交公司站候车点等交接车。
  const companyWait = busStopAnchors48().find((s) => s.id === 'bus_company')!.wait;
  for (let leg = 0; leg < 4; leg += 1) {
    const at = await playerWorld(page);
    if (Math.hypot(at.x - companyWait.x, at.y - companyWait.y) <= 56) break;
    try {
      await walkTownTo(page, companyWait, { sprint: true, arriveWithin: 56, settleMs: scaledTimeout('ACTOR_ARRIVED', 45_000) });
    } catch (err) {
      const now = await playerWorld(page);
      if (leg === 3 && Math.hypot(now.x - companyWait.x, now.y - companyWait.y) > 56) throw err;
    }
  }
  await expect(page.locator('[data-driver-state="ready"]')).toHaveCount(1, { timeout: scaledTimeout('TEST_TOTAL', 420_000) });
  const handoff = page.locator('.town-bus[data-bus-route="bus_2"][data-tappable="true"]:is([data-bus-phase="ready"],[data-bus-stop="bus_company"][data-door-open="true"])');
  const seat = page.locator('[data-oam-action="take_driver_seat"]');
  const wheel = page.locator('[data-gesture-prop="steering_wheel"]:visible');
  // [data-driver-state="ready"] 只代表司机任务已接单待上车，车仍可能绕圈在途（HUD 提示“请到公交公司站等”）；
  // 定位器带 data-tappable=true 只在车门可交接窗口匹配；tapWhenClear 短超时重试并确认 click 落到车门热区，
  // 只点开交接面板一次（后续取驾驶座按钮并点坐下由下面原断言完成）。
  await tapWhenClear(page, handoff.locator('.town-bus-hit').first(), { timeoutMs: scaledTimeout('TEST_TOTAL', 420_000), message: '点就绪的 2 路交接车' });
  await expect(seat.or(wheel).first()).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  if (await seat.isVisible()) await seat.tap();
  await expect(wheel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  // 驾驶时画面上同时存在两处合法的司机形象：顶部驾驶卡的「车内小视图」（.bus-cabin[data-driving="driver"]），
  // 以及小镇道路上行驶中巴士车窗里的司机小人（busVehicleView window="driver"），镜头里还可能带进其他在跑巴士的司机。
  // 因此不能用页面级选择器把所有司机的手数加总：先精确断言驾驶卡内视图恰好 2 只可见握轮手，
  // 再逐组断言每一个可见 [data-gesture="steer"] 标记组各自都恰好含 2 只可见握轮手（不跨角色累加，也不放过任何一处多手/少手）。
  const cabinSteerHands = page.locator('[data-bus-hud="driver"] .bus-cabin[data-driving="driver"] [data-gesture="steer"] .layer-hand[data-grip="steering"]:visible');
  await expect(cabinSteerHands).toHaveCount(2);
  await expect.poll(async () => page.evaluate(() => {
    const visible = (el: Element) => {
      const r = (el as SVGGraphicsElement).getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
    };
    const groups = Array.from(document.querySelectorAll('[data-gesture="steer"]')).filter(visible);
    return groups.length > 0 && groups.every((g) =>
      Array.from(g.querySelectorAll('.layer-hand[data-grip="steering"]')).filter(visible).length === 2);
  }), { message: '每个可见 steer 司机标记组都恰好有 2 只可见握轮手' }).toBe(true);
});
