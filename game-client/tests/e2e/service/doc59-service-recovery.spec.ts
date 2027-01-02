/**
 * 59 号 H-06：真实浏览器刷新恢复与后续结算（独立 doc59 端到端）。
 *
 * 钉住的是「会话状态不是只活在前端内存里」，以及恢复后能真的接着办、不会重复发钱、终态不会复活：
 * - 银行：取号（叫号中）刷新 → 仍是同一张票同一笔业务 → 走到柜台继续存钱拿存单 → 离店注销业务 → 刷新 / 再进店不复活；
 * - 美容院：应聘洗护助理 → 顾客进店 / 服务步骤完成（ready_checkout）两次刷新都接回同一张工单 → 收银台继续结算只发一次工资；
 *   顾客租约在结算后真实离场，终态刷新不复活，之后还能接下一单；取消工单后刷新不复活、顾客租约立即释放并可重新接单；
 * - 公交公司：第一单结算后（进度 1/3）自动派下一单 → 刷新接回下一张工单与制服 → 继续结算只多一份工资；
 *   终态刷新不复活；在办任务下班放回后刷新不复活，访客离场且名额释放可再次入职。
 *
 * 过期（服务端墙钟到点）在 E2E 固定营业时钟下不能真实等待 15–20 分钟，由 game-server/tests/service/doc59ServiceLifecycle.test.ts
 * 的注入时钟用例与客户端单测覆盖；本文件覆盖取消 / 放回 / 已结算终态和真实租约释放。
 * 和现有 hair_salon.spec.ts / bus_company.spec.ts 一样读服务端权威经济投影（readEconomy），不改本机存档。
 */
import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { BUS_CLERK_TASKS, type BusClerkTaskDef } from '../../../../shared/bus_company/bus';
import { decomposeAmountGreedy } from '../../../../shared/economy/economy';
import type { EconomyProjectionDto } from '../../../../shared/protocol';
import {
  closeAllDialogs,
  expect,
  expectInvariant,
  gotoScene,
  readEconomy,
  reloadAndContinue,
  tapWhenClear,
  test,
  waitAnimationFrames,
  waitForSceneCameraSettled,
} from '../helpers';
import { openScene, whenSettled } from '../domains/fixture';

const BUS_SCENE = '[data-bus-company-scene="true"]';
const BUS_WORLD = '.bus-company-world';
const SALON_SCENE = '[data-beauty-salon-scene="true"]';
const SALON_WORLD = '.beauty-world';
const busStatus = (page: Page) => page.locator('[data-scene-status-slot="true"]');
const salonStatus = (page: Page) => page.locator('[data-scene-status-slot="true"]');
const busPlayer = (page: Page) => page.locator('[data-bus-company-player="true"]');
const busTicket = (page: Page) => page.locator('[data-bus-ticket-modal="true"]');
const beautyCustomer = (page: Page) => page.locator('[data-beauty-customer]');
const beautyMenu = (page: Page) => page.locator('[data-object-menu="true"]');

async function busZone(page: Page, zone: string): Promise<void> {
  await page.locator(`[data-zone-nav-target="${zone}"]`).tap();
  await waitForSceneCameraSettled(page, BUS_WORLD, 'transform');
}

/** 银行线性分区导航：左右按钮只显示相邻分区，按顺序一站站移到目标分区 */
const BANK_ZONE_ORDER = ['entrance', 'ticket', 'waiting', 'counters', 'exit'];
const BANK_WORLD = '[data-bank-stage] .bank-world';

async function goBankZone(page: Page, target: string): Promise<void> {
  const goal = BANK_ZONE_ORDER.indexOf(target);
  for (let step = 0; step < 8; step += 1) {
    const targets = await page
      .locator('[data-zone-nav-target]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-zone-nav-target') ?? ''));
    if (targets.includes(target)) {
      await page.locator(`[data-zone-nav-target="${target}"]`).tap();
      await waitForSceneCameraSettled(page, BANK_WORLD, 'transform');
      return;
    }
    const next = targets
      .filter((zone) => BANK_ZONE_ORDER.includes(zone))
      .sort((a, b) => Math.abs(BANK_ZONE_ORDER.indexOf(a) - goal) - Math.abs(BANK_ZONE_ORDER.indexOf(b) - goal))[0];
    if (!next) throw new Error(`银行分区导航里找不到通往 ${target} 的按钮`);
    await page.locator(`[data-zone-nav-target="${next}"]`).tap();
    await waitForSceneCameraSettled(page, BANK_WORLD, 'transform');
  }
  throw new Error(`银行分区导航没有到达 ${target}`);
}

async function tapBusProp(page: Page, id: string): Promise<void> {
  await tapWhenClear(page, page.locator(`[data-bus-prop="${id}"]`), { message: `bus_company:${id} 点击点被挡或不在镜头里` });
}

function clerkDefOf(taskKey: string): BusClerkTaskDef {
  const def = BUS_CLERK_TASKS.find((task) => task.id === taskKey);
  if (!def) throw new Error(`服务端派的售票订单不在 C01–C05 里：${taskKey}`);
  return def;
}

/** 在已打开的售票弹窗里按目录订单凑出正确找零、递对商品并交回 */
async function serveBusOrder(page: Page, expectedKey: string): Promise<void> {
  const ticket = busTicket(page);
  await expect(ticket).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(ticket.locator('[data-bus-order]')).toHaveAttribute('data-bus-order', expectedKey);
  const def = clerkDefOf(expectedKey);
  for (const [denom, count] of Object.entries(decomposeAmountGreedy(def.change)) as Array<[string, number]>) {
    for (let i = 0; i < count; i += 1) await ticket.locator(`[data-bus-drawer="${denom}"]`).tap();
  }
  await expect(ticket.locator('[data-bus-change-total]')).toHaveText(String(def.change));
  await ticket.locator(`[data-bus-give="${def.productId}"]`).tap();
  await ticket.locator('[data-bus-serve]').tap();
  await expect(ticket).toBeHidden({ timeout: scaledTimeout('SAVE_CLOUD', 20_000) });
}

/** 读经济投影里当前角色的未结任务（按来源过滤） */
function activeTasksOf(projection: EconomyProjectionDto, source: string, venueId: string): string[] {
  return (projection.activeTasks ?? [])
    .filter((task) => task.source === source && task.venueId === venueId)
    .map((task) => task.taskId);
}

// ───────────────────── 美容院：真实分区导航（四角按钮只有当前分区的邻居） ─────────────────────

const BEAUTY_NEIGHBORS: Readonly<Record<string, readonly string[]>> = {
  reception: ['wash', 'color', 'makeup'],
  wash: ['reception', 'style', 'color', 'makeup'],
  style: ['wash', 'checkout', 'makeup', 'waiting_exit'],
  checkout: ['style', 'makeup', 'waiting_exit'],
  color: ['reception', 'wash', 'makeup'],
  makeup: ['wash', 'style', 'color', 'waiting_exit'],
  waiting_exit: ['style', 'checkout', 'makeup'],
};

function distanceToZone(from: string, goal: string): number {
  if (from === goal) return 0;
  const queue: Array<[string, number]> = [[from, 0]];
  const seen = new Set([from]);
  while (queue.length > 0) {
    const [current, dist] = queue.shift()!;
    for (const next of BEAUTY_NEIGHBORS[current] ?? []) {
      if (next === goal) return dist + 1;
      if (!seen.has(next)) {
        seen.add(next);
        queue.push([next, dist + 1]);
      }
    }
  }
  return Number.POSITIVE_INFINITY;
}

async function goBeautyZone(page: Page, target: string): Promise<void> {
  for (let step = 0; step < 12; step += 1) {
    const targets = await page
      .locator('[data-zone-nav-target]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-zone-nav-target') ?? ''));
    if (targets.includes(target)) {
      await page.locator(`[data-zone-nav-target="${target}"]`).tap();
      await waitForSceneCameraSettled(page, SALON_WORLD, 'transform');
      return;
    }
    const next = targets
      .filter(Boolean)
      .sort((a, b) => distanceToZone(a, target) - distanceToZone(b, target))[0];
    if (!next) throw new Error(`美容院分区导航里找不到通往 ${target} 的按钮`);
    await page.locator(`[data-zone-nav-target="${next}"]`).tap();
    await waitForSceneCameraSettled(page, SALON_WORLD, 'transform');
  }
  throw new Error(`美容院分区导航没有到达 ${target}`);
}

async function hireBeautyRole(page: Page): Promise<string> {
  await page.locator('[data-beauty-prop="reception_desk"]').click();
  const menu = beautyMenu(page);
  await expect(menu).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  await menu.locator('[data-oam-action="apply_work"]').click();
  const roleBtn = page.locator('[data-beauty-role="wash_assistant"]');
  await expect(roleBtn).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  await roleBtn.click();
  await expect(salonStatus(page)).toContainText(/Wash Assistant|洗护助理/, { timeout: scaledTimeout('UI_READY', 15_000) });
  await expect
    .poll(async () => (await readEconomy(page)).serviceWork?.taskId ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
    .not.toBeNull();
  return (await readEconomy(page)).serviceWork!.taskId;
}

/** 第一位顾客走进接待区并停稳（data-activity=queue）；点她 → 主角去接待台打招呼 → 顾客去服务椅坐稳 */
async function greetBeautyCustomer(page: Page): Promise<void> {
  const customer = beautyCustomer(page);
  // 借来的居民顾客从她此刻所在的镇上位置真实走过来（跨门户步行进美容院），路上的时间比场景内走位长
  await expect(customer).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 120_000) });
  await expect(customer).toHaveAttribute('data-activity', 'queue', { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });
  await tapWhenClear(page, customer, { message: '美容院：点到接待区的顾客' });
  await expect(customer).toHaveClass(/is-seated/, { timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });
}

/** 顾客坐稳后，走到对应服务区点顾客打开工位选项，选对当前步骤的服务卡，等这一步可见动画走完 */
async function performBeautyServiceStep(page: Page, taskId: string): Promise<string> {
  const projection = await readEconomy(page);
  const dto = projection.serviceWork;
  expect(dto?.taskId).toBe(taskId);
  const step = dto!.steps.find((item) => !item.done);
  expect(step, '工单应该还有未完成的服务步骤').toBeTruthy();
  // 等顾客真的坐稳、内核确认到位后再点（未到位点顾客只会提示稍等）；坐稳判定在某帧结束后才写进 DOM，留一拍给到位确认
  await expect(beautyCustomer(page)).toHaveClass(/is-seated/, { timeout: scaledTimeout('ACTOR_ARRIVED', 35_000) });
  await waitAnimationFrames(page, 6, 400);
  await goBeautyZone(page, step!.zone);
  let pickerOpen = false;
  for (let attempt = 0; attempt < 5 && !pickerOpen; attempt += 1) {
    const customer = beautyCustomer(page);
    if ((await customer.count()) === 0) throw new Error('美容院：服务步骤操作时顾客不在场');
    await tapWhenClear(page, customer, { message: '美容院：点到坐稳的顾客打开工位选项' });
    pickerOpen = await page
      .locator(`[data-work-option="${step!.serviceId}"]`)
      .waitFor({ state: 'visible', timeout: scaledTimeout('UI_READY', 8_000) })
      .then(() => true)
      .catch(() => false);
  }
  expect(pickerOpen, '点顾客没有打开工位选项弹窗').toBe(true);
  await page.locator(`[data-work-option="${step!.serviceId}"]`).click();
  const total = dto!.steps.length;
  await expect(salonStatus(page).locator('[data-status-progress]')).toHaveText(`${total}/${total}`, { timeout: scaledTimeout('ACTION', 25_000) });
  await expect
    .poll(async () => (await readEconomy(page)).serviceWork?.status ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
    .toBe('ready_checkout');
  return step!.serviceId;
}

/**
 * 点一块没有道具、人物和面板的空地板（美容院镜头里找一条）：主角点空地会派一程新的步行，把正在走的这一程取消掉（onCancel）。
 * 点位每次现挑——人物会走动，挑的时候用 elementFromPoint 确认落点到的是地面。
 */
async function tapSalonFloor(page: Page): Promise<void> {
  // 按看得见的舞台范围挑点（世界本身比镜头大）：屏幕下半部的几个点，落到 SVG 地面且不在任何道具 / 人物 / 浮层上就用它
  const stage = await page.locator(SALON_SCENE).boundingBox();
  if (!stage) throw new Error('美容院：看不到场景画面，点不了空地');
  for (const [fx, fy] of [[0.3, 0.8], [0.35, 0.7], [0.55, 0.65], [0.2, 0.85], [0.45, 0.75], [0.15, 0.6]] as const) {
    const x = stage.x + stage.width * fx;
    const y = stage.y + stage.height * fy;
    const free = await page.evaluate(([px, py]) => {
      const el = document.elementFromPoint(px, py);
      if (!el) return false;
      if (el.closest('[data-beauty-prop], [data-npc], [data-beauty-customer], [data-beauty-anna], [data-entity], [data-beauty-pet], .object-action-menu, .scene-zone-nav, .modal-backdrop, .world-bubble, .top-hud')) return false;
      return Boolean(el.closest('svg'));
    }, [x, y]);
    if (!free) continue;
    await page.mouse.click(x, y);
    return;
  }
  throw new Error('美容院：找不到一块空地板来点');
}

/** 在已打开的打工收银台里输入总价、从钱箱凑出找零，点确认领工资 */
async function settleBeautyWorkCheckout(page: Page, expectedTaskId: string): Promise<void> {
  const checkout = page.locator('.checkout-counter');
  await expect(checkout).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 40_000) });
  const dto = (await readEconomy(page)).serviceWork;
  expect(dto?.taskId).toBe(expectedTaskId);
  const total = dto!.total;
  const expectedChange = dto!.expectedChange;
  for (const ch of String(total)) {
    await checkout.locator('.checkout-key').filter({ hasText: new RegExp(`^${ch}$`) }).tap();
  }
  await expect(checkout.locator('[data-checkout-input]')).toHaveText(String(total));
  await checkout.locator('.checkout-confirm-btn').tap();
  if (expectedChange > 0) {
    await expect(checkout.locator('[data-drawer-denom]').first()).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    let remaining = expectedChange;
    for (const denom of [50, 20, 10, 5, 2, 1]) {
      const count = Math.floor(remaining / denom);
      remaining -= count * denom;
      for (let i = 0; i < count; i += 1) await checkout.locator(`[data-drawer-denom="${denom}"]`).tap();
    }
    expect(remaining).toBe(0);
    await checkout.locator('.checkout-pay-btn').tap();
  }
  await expect(checkout.locator('.checkout-done-box')).toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD', 25_000) });
}

test.describe('59 号服务会话刷新恢复与终态（1180×820）', () => {
  test('银行：叫号中刷新接回同一张票，继续办完存款；离店注销后刷新 / 再进店不复活、票据只记一次 @bank', async ({ page }, testInfo) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
    await openScene(page, 'bank');
    await expect(page.locator('[data-bank-scene="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    await expect(page.locator('[data-bank-actor="guard"]')).toBeVisible();
    const status = page.locator('[data-scene-status-slot="true"]');
    const before = await readEconomy(page);

    await page.locator('[data-zone-nav-target="ticket"]').tap();
    const kiosk = page.locator('[data-bank-hotspot="ticket_kiosk"]');
    await whenSettled(kiosk);
    await kiosk.click({ force: true });
    await page.locator('[data-oam-action="ticket_deposit"]').tap();
    await expect(status).toContainText(/B\d+/, { timeout: scaledTimeout('UI_READY', 20_000) });
    const ticketText = (await status.innerText()).match(/B\d+/)![0];
    const bankTasksBefore = activeTasksOf(await readEconomy(page), 'shop_operations', 'bank');
    expect(bankTasksBefore).toHaveLength(1);
    const ticketTaskId = bankTasksBefore[0]!;
    await page.screenshot({ path: testInfo.outputPath('doc59-bank-ticket-before-reload.png'), animations: 'disabled' });

    // 叫号中刷新：服务端营业记录仍在，进店答复 activeTasks 让 BankQueueSession 接回同一张票（不是重新取号）
    await reloadAndContinue(page, '[data-bank-scene="true"]');
    await expect(status).toContainText(ticketText, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
    await expect
      .poll(async () => activeTasksOf(await readEconomy(page), 'shop_operations', 'bank'), { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
      .toEqual([ticketTaskId]);
    await expect(status).toContainText(/Counter #2|2 号柜台/, { timeout: scaledTimeout('UI_READY', 20_000) });
    await page.screenshot({ path: testInfo.outputPath('doc59-bank-ticket-after-reload.png'), animations: 'disabled' });

    // 恢复后继续办业务：到 2 号柜台存 10 币，权威收据到账、余额只扣一次
    await goBankZone(page, 'counters');
    const counterSpot = page.locator('[data-bank-hotspot="counter_2"]');
    await whenSettled(counterSpot);
    await counterSpot.click({ force: true });
    const counter = page.locator('[data-bank-counter-modal="2"]');
    await expect(counter).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
    await counter.locator('[data-bank-tab="deposit"]').tap();
    await counter.locator('.piggy-denom-card', { hasText: '10 币纸币' }).locator('button', { hasText: '+' }).tap();
    await counter.locator('[data-bank-deposit-submit="true"]').tap();
    await expect.poll(async () => (await readEconomy(page)).walletReceipts.length, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBe(before.walletReceipts.length + 1);
    const deposited = await readEconomy(page);
    expect(deposited.cashWallet.bill_10).toBe(before.cashWallet.bill_10 - 1);
    expect(deposited.coins).toBe(before.coins - 10);
    const newReceipt = deposited.walletReceipts.find((id) => !before.walletReceipts.includes(id));
    expect(deposited.bankDeposits).toContainEqual(expect.objectContaining({ principal: 10, receiptId: newReceipt, status: 'active' }));
    await page.screenshot({ path: testInfo.outputPath('doc59-bank-deposit-after-recovery.png'), animations: 'disabled' });

    // 离开柜台并走出银行：出口门只有一个动作（走出银行），点门即自动走近并回小镇；离店注销这家店未办完的业务记录
    await closeAllDialogs(page);
    await goBankZone(page, 'exit');
    const exitDoor = page.locator('[data-bank-hotspot="exit_door"]');
    await whenSettled(exitDoor);
    await exitDoor.click({ force: true });
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });
    await expect
      .poll(async () => activeTasksOf(await readEconomy(page), 'shop_operations', 'bank'), { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
      .toEqual([]);

    // 刷新后终态 / 已注销业务不复活，资产不重复记账
    await reloadAndContinue(page, '[data-town-2d="true"]');
    const afterReload = await readEconomy(page);
    expect(activeTasksOf(afterReload, 'shop_operations', 'bank')).toEqual([]);
    expect(afterReload.coins).toBe(deposited.coins);
    expect(afterReload.walletReceipts).toEqual(deposited.walletReceipts);
    await page.screenshot({ path: testInfo.outputPath('doc59-bank-town-after-reload.png'), animations: 'disabled' });

    // 再进银行：干净队列，没有接回旧票
    await gotoScene(page, 'bank');
    await expect(page.locator('[data-bank-scene="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 20_000) });
    await expect(status).not.toContainText(ticketText);
    expect(activeTasksOf(await readEconomy(page), 'shop_operations', 'bank')).toEqual([]);
  });

  test('美容院：服务步骤完成后刷新恢复工单并继续收银结算，工资只发一次、终态不复活，顾客离场后可接下一单 @hair_salon', async ({ page }, testInfo) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 600_000));
    await openScene(page, 'hair_salon');
    await expect(page.locator(SALON_SCENE)).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    const before = await readEconomy(page);
    const taskId = await hireBeautyRole(page);
    await expect(salonStatus(page).locator('[data-status-progress]')).toHaveText('0/1', { timeout: scaledTimeout('UI_READY', 10_000) });
    await greetBeautyCustomer(page);
    await page.screenshot({ path: testInfo.outputPath('doc59-salon-customer-seated.png'), animations: 'disabled' });

    // 中间步骤刷新（一）：顾客已进店、工单尚未完成时刷新，仍接回同一张工单并重新安排同一顾客进店
    await reloadAndContinue(page, SALON_SCENE);
    await expect(salonStatus(page)).toContainText(/Wash Assistant|洗护助理/, { timeout: scaledTimeout('UI_READY', 25_000) });
    await expect
      .poll(async () => (await readEconomy(page)).serviceWork?.taskId ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
      .toBe(taskId);
    await expect(beautyCustomer(page)).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 120_000) });
    await page.screenshot({ path: testInfo.outputPath('doc59-salon-work-after-reload.png'), animations: 'disabled' });

    // 刷新后顾客重新走进来：再点她打招呼、去服务椅坐稳，完成 L1 唯一一步服务（服务端 ready_checkout）
    await greetBeautyCustomer(page);
    await performBeautyServiceStep(page, taskId);
    await page.screenshot({ path: testInfo.outputPath('doc59-salon-ready-after-step.png'), animations: 'disabled' });

    // 中间步骤刷新（二）：全部服务完成、待收银结算时刷新；内容从经济投影 serviceWork 确定性重建，可直接结算
    await reloadAndContinue(page, SALON_SCENE);
    await expect(salonStatus(page)).toContainText(/Wash Assistant|洗护助理/, { timeout: scaledTimeout('UI_READY', 25_000) });
    await expect
      .poll(async () => (await readEconomy(page)).serviceWork?.status ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
      .toBe('ready_checkout');
    const readyDto = (await readEconomy(page)).serviceWork!;
    const salary = readyDto.salary;
    const customer = beautyCustomer(page);
    await expect(customer).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 120_000) });
    await expect(customer).toHaveAttribute('data-activity', 'queue', { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });
    // 走到收银台的半路点地板改主意：这一程作废、「结账中」要放回来——再点收银台照样能结账（以前一直卡在结账中，工单拖到过期）
    await tapWhenClear(page, customer, { message: '美容院：点到接待区顾客开始走向收银台' });
    await tapSalonFloor(page);
    await expect(page.locator('.checkout-counter')).toHaveCount(0);
    await goBeautyZone(page, 'checkout');
    await whenSettled(page.locator('[data-beauty-prop="checkout_counter"]'));
    await page.locator('[data-beauty-prop="checkout_counter"]').click({ force: true });
    await settleBeautyWorkCheckout(page, taskId);

    // 工资只认服务端回执：恰好只多这一份工资；工单 settled 不再出现在投影 / activeTasks
    const coinsAfter = before.coins + salary;
    await expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBe(coinsAfter);
    await expect.poll(async () => (await readEconomy(page)).serviceWork ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBeNull();
    await expect
      .poll(async () => activeTasksOf(await readEconomy(page), 'service_work_tasks', 'hair_salon'), { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
      .toEqual([]);
    await page.screenshot({ path: testInfo.outputPath('doc59-salon-settled.png'), animations: 'disabled' });

    // 结算后顾客租约走 complete 结束：真实从出口离场，场景里不再留着这位顾客
    await expect(beautyCustomer(page)).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });
    await expect(salonStatus(page).locator('[data-status-progress]')).toHaveCount(0);

    // 终态刷新不复活、不重复发工资
    await reloadAndContinue(page, SALON_SCENE);
    await expect(page.locator(SALON_SCENE)).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    const afterReload = await readEconomy(page);
    expect(afterReload.serviceWork ?? null).toBeNull();
    expect(activeTasksOf(afterReload, 'service_work_tasks', 'hair_salon')).toEqual([]);
    expect(afterReload.coins).toBe(coinsAfter);
    await expect(beautyCustomer(page)).toHaveCount(0);
    await expect(salonStatus(page)).not.toContainText(/Wash Assistant|洗护助理/);
    await expectInvariant(
      page,
      async () => {
        expect((await readEconomy(page)).coins, '刷新后不应重复发工资').toBe(coinsAfter);
      },
      { durationMs: 800 },
    );

    // 租约与工位释放后能重新应聘接下一张工单（同一班可继续接单）
    const nextTaskId = await hireBeautyRole(page);
    expect(nextTaskId).not.toBe(taskId);
    await expect(beautyCustomer(page)).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 120_000) });
    await page.screenshot({ path: testInfo.outputPath('doc59-salon-next-task.png'), animations: 'disabled' });
  });

  test('美容院：取消工单后刷新不复活，顾客租约立即释放并可重新接单 @hair_salon', async ({ page }, testInfo) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 420_000));
    await openScene(page, 'hair_salon');
    await expect(page.locator(SALON_SCENE)).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    const taskId = await hireBeautyRole(page);
    const customer = beautyCustomer(page);
    await expect(customer).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 120_000) });
    await expect(customer).toHaveAttribute('data-activity', 'queue', { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });

    // 安娜菜单取消当前工单：服务端 cancel_service_work，顾客租约立刻结束
    await page.locator('[data-beauty-prop="reception_desk"]').click();
    const menu = beautyMenu(page);
    await expect(menu).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await menu.locator('[data-oam-action="cancel_order"]').click();
    await expect
      .poll(async () => (await readEconomy(page)).serviceWork ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
      .toBeNull();
    await expect
      .poll(async () => activeTasksOf(await readEconomy(page), 'service_work_tasks', 'hair_salon'), { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
      .toEqual([]);
    await expect(beautyCustomer(page)).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
    await page.screenshot({ path: testInfo.outputPath('doc59-salon-cancelled.png'), animations: 'disabled' });

    // 刷新后已取消的工单不复活、顾客不会留在场里
    await reloadAndContinue(page, SALON_SCENE);
    await expect(page.locator(SALON_SCENE)).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    const afterReload = await readEconomy(page);
    expect(afterReload.serviceWork ?? null).toBeNull();
    expect(activeTasksOf(afterReload, 'service_work_tasks', 'hair_salon')).toEqual([]);
    await expect(beautyCustomer(page)).toHaveCount(0);
    await expect(salonStatus(page)).not.toContainText(/Wash Assistant|洗护助理/);

    // 取消释放了顾客与工单名额：重新应聘拿到新的工单号，顾客能再次进店
    const nextTaskId = await hireBeautyRole(page);
    expect(nextTaskId).not.toBe(taskId);
    await expect(beautyCustomer(page)).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 120_000) });
  });

  test('公交公司：第一单后刷新（进度 1/3）接回下一张工单继续结算，工资只发一次、终态不复活 @bus_company', async ({ page }, testInfo) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 360_000));
    await openScene(page, 'bus_company');
    await expect(page.locator(BUS_SCENE)).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    const initial = await readEconomy(page);
    expect(initial.busWork).toBeNull();

    await busZone(page, 'counter');
    await tapBusProp(page, 'staff_locker');
    await expect(busStatus(page)).toContainText(/Ticket Clerk|售票员/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
    await expect(busPlayer(page)).not.toHaveClass(/is-walking/);
    const hired = await readEconomy(page);
    expect(hired.busWork?.job).toBe('clerk');
    const task1 = hired.busWork!;
    await page.screenshot({ path: testInfo.outputPath('doc59-bus-clerk-before-reload.png'), animations: 'disabled' });

    // 第一单：真实找零结算 → 工资只多这一单，进度 1/3
    await tapBusProp(page, 'cash_register');
    await serveBusOrder(page, task1.taskKey);
    const coins1 = initial.coins + task1.wage;
    await expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBe(coins1);
    await expect(busStatus(page).locator('[data-status-progress]')).toHaveText('1/3');

    // 等 1.8 秒后自动派下一张（中间进度刷新：手上是第二张工单）
    await expect
      .poll(
        async () => {
          const projection = await readEconomy(page);
          const id = projection.busWork?.taskId ?? null;
          return id && id !== task1.taskId ? id : null;
        },
        { timeout: scaledTimeout('SAVE_CLOUD', 30_000) },
      )
      .not.toBeNull();
    const mid = await readEconomy(page);
    const task2 = mid.busWork!;
    expect(task2.taskKey).not.toBe(task1.taskKey);
    expect(activeTasksOf(mid, 'bus_work_tasks', 'bus_company')).toEqual([task2.taskId]);

    // 刷新：经济投影 busWork 恢复售票员岗位与第二张工单，第一单已结算不在 activeTasks、工资没有重复入账
    await reloadAndContinue(page, BUS_SCENE);
    await expect(busStatus(page)).toContainText(/Ticket Clerk|售票员/, { timeout: scaledTimeout('UI_READY', 25_000) });
    await expect
      .poll(async () => (await readEconomy(page)).busWork?.taskId ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
      .toBe(task2.taskId);
    await expect
      .poll(async () => (await busPlayer(page).getAttribute('data-bus-uniform')) ?? '', { timeout: scaledTimeout('UI_READY', 15_000) })
      .toBe('bus_clerk');
    const recovered = await readEconomy(page);
    expect(recovered.busWork?.taskKey).toBe(task2.taskKey);
    expect(recovered.coins).toBe(coins1);
    expect(activeTasksOf(recovered, 'bus_work_tasks', 'bus_company')).toEqual([task2.taskId]);
    await page.screenshot({ path: testInfo.outputPath('doc59-bus-clerk-after-reload.png'), animations: 'disabled' });

    // 恢复后继续结算第二单：总工资 = 两单工资之和，只发一次
    await busZone(page, 'counter');
    await tapBusProp(page, 'cash_register');
    const ticket = busTicket(page);
    await expect(ticket).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
    await expect(ticket.locator('[data-bus-order]')).toHaveAttribute('data-bus-order', task2.taskKey);
    await serveBusOrder(page, task2.taskKey);
    const coins2 = coins1 + task2.wage;
    await expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBe(coins2);
    const settled = await readEconomy(page);
    expect(activeTasksOf(settled, 'bus_work_tasks', 'bus_company')).not.toContain(task1.taskId);
    expect(activeTasksOf(settled, 'bus_work_tasks', 'bus_company')).not.toContain(task2.taskId);
    await page.screenshot({ path: testInfo.outputPath('doc59-bus-clerk-second-settled.png'), animations: 'disabled' });

    // 终态 / 已结算任务刷新不复活、不重复发工资（下一单可能已由自动派单接上，但绝不会是已结算的 task2）
    await reloadAndContinue(page, BUS_SCENE);
    await expect(page.locator(BUS_SCENE)).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    await waitAnimationFrames(page, 6, 400);
    const afterReload = await readEconomy(page);
    expect(afterReload.coins).toBe(coins2);
    expect(afterReload.busWork?.taskId ?? null).not.toBe(task2.taskId);
    expect(afterReload.busWork?.taskId ?? null).not.toBe(task1.taskId);
    expect(activeTasksOf(afterReload, 'bus_work_tasks', 'bus_company')).not.toContain(task1.taskId);
    expect(activeTasksOf(afterReload, 'bus_work_tasks', 'bus_company')).not.toContain(task2.taskId);
    if (afterReload.busWork) {
      await expect
        .poll(async () => (await busPlayer(page).getAttribute('data-bus-uniform')) ?? '', { timeout: scaledTimeout('UI_READY', 15_000) })
        .toBe('bus_clerk');
    } else {
      await expect(busStatus(page)).not.toContainText(/Ticket Clerk|售票员/);
    }
    await expectInvariant(
      page,
      async () => {
        expect((await readEconomy(page)).coins, '刷新后不应重复发工资').toBe(coins2);
      },
      { durationMs: 1000 },
    );
  });

  test('公交公司：在办任务下班放回后刷新不复活，访客离场且名额释放可再次入职 @bus_company', async ({ page }, testInfo) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
    await openScene(page, 'bus_company');
    await expect(page.locator(BUS_SCENE)).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    const initial = await readEconomy(page);

    await busZone(page, 'counter');
    await tapBusProp(page, 'staff_locker');
    await expect(busStatus(page)).toContainText(/Ticket Clerk|售票员/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
    await expect(busPlayer(page)).not.toHaveClass(/is-walking/);
    const first = (await readEconomy(page)).busWork!;
    expect(first.job).toBe('clerk');

    // 请顾客到柜台：访客真实进店排队（租约占用），弹窗出现后先离开柜台但任务留着
    await tapBusProp(page, 'cash_register');
    await expect(busTicket(page)).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
    await expect(page.locator(`${BUS_SCENE} [data-bus-customer="true"]`)).toHaveCount(1);
    await page.screenshot({ path: testInfo.outputPath('doc59-bus-customer-at-counter.png'), animations: 'disabled' });
    await closeAllDialogs(page);

    // 下班：release_bus_work_task 放回任务（作废、不发工资），制服脱下，访客走回大门离场
    await tapBusProp(page, 'staff_locker');
    const lockerMenu = page.locator('[data-object-menu="true"][data-target-id="bus_company:staff_locker"]');
    await expect(lockerMenu).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await lockerMenu.locator('[data-oam-action="quit_clerk"]').tap();
    await expect(busStatus(page)).toContainText(/Customer|顾客/, { timeout: scaledTimeout('UI_READY', 10_000) });
    await expect(busPlayer(page)).toHaveAttribute('data-bus-uniform', '');
    await expect
      .poll(async () => (await readEconomy(page)).busWork ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) })
      .toBeNull();
    const afterQuit = await readEconomy(page);
    expect(afterQuit.coins).toBe(initial.coins);
    expect(activeTasksOf(afterQuit, 'bus_work_tasks', 'bus_company')).toEqual([]);
    await expect(page.locator(`${BUS_SCENE} [data-bus-customer="true"]`)).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });
    await page.screenshot({ path: testInfo.outputPath('doc59-bus-clerk-quit.png'), animations: 'disabled' });

    // 刷新：放回（expired）的任务不复活，角色回到顾客、访客不残留
    await reloadAndContinue(page, BUS_SCENE);
    await expect(busStatus(page)).toContainText(/Customer|顾客/, { timeout: scaledTimeout('UI_READY', 20_000) });
    await expect(busPlayer(page)).toHaveAttribute('data-bus-uniform', '');
    const afterReload = await readEconomy(page);
    expect(afterReload.busWork ?? null).toBeNull();
    expect(afterReload.coins).toBe(initial.coins);
    expect(activeTasksOf(afterReload, 'bus_work_tasks', 'bus_company')).toEqual([]);
    await expect(page.locator(`${BUS_SCENE} [data-bus-customer="true"]`)).toHaveCount(0);

    // 名额与访客资源释放：同班再次入职拿到新的任务号，顾客能再次进店
    await busZone(page, 'counter');
    await tapBusProp(page, 'staff_locker');
    await expect(busStatus(page)).toContainText(/Ticket Clerk|售票员/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
    await expect
      .poll(
        async () => {
          const projection = await readEconomy(page);
          const id = projection.busWork?.taskId ?? null;
          return id && id !== first.taskId ? id : null;
        },
        { timeout: scaledTimeout('SAVE_CLOUD', 20_000) },
      )
      .not.toBeNull();
    const second = (await readEconomy(page)).busWork!;
    expect(second.taskId).not.toBe(first.taskId);
    await tapBusProp(page, 'cash_register');
    await expect(busTicket(page)).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
    await expect(busTicket(page).locator('[data-bus-order]')).toHaveAttribute('data-bus-order', second.taskKey);
  });
});
