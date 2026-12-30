/**
 * 59 号 M5（Lane F part 1）：超市三个岗位的打工在服务运行层上走（T-E59-01 的 doc59 部分）。
 *
 * 真实界面（iPad 1180×820）+ 正式服务端：
 * 1. 入职后连着接三个岗位：补货理货员（没有顾客、不排队）→ 换到收银员（服务端上一张没交回的到点自己过期，activeTasks 里两张都在）；
 * 2. 收银员服务一位真实走进店的居民顾客：算总价、从钱箱找零；交回就是 complete_market_work，工资只认服务端回执
 *    （activeTasks 里收银员那张没了，随身钱包多了工单工资）；
 * 3. 再接采购帮手，不做完就真实点顶栏「回到小镇地图」：当班员工被超市 HUD 出口拦截器拦下并弹 Hint「请先找阿阳老板结束打工再离开超市哦！」，
 *    仍在超市、岗位与工单都保留（上班禁止离场是现行契约，不再假设 HUD 能自动离店）；
 * 4. 用共享 reloadAndContinue 刷新并选回原角色恢复（未放弃就不是取消）：回到超市后由进店答复 activeTasks 接回同一张服务端工单
 *    （按投影 targets / difficultyTier 重建货单、进度 0/N、顾客重新从入口走进店），老板菜单仍能查看还差哪些货；
 *    服务端 exit 只取消 shop_operations 的业务记录，打工任务（market_work_tasks）留到截止时刻；
 * 5. 显式 leo_quit 下班：本地的工单按逆序放掉（顾客从出口走出去），顶部状态槽回到顾客；
 * 6. 真正从出口走出到小镇、再从正门进店：本次页面会话里已显式放弃的采购帮手工单不复活（cancelledMarketWorkTaskIds 过滤），
 *    尽管服务端那行仍留在 activeTasks 里等到期。
 * 选择器都是场景真实渲染出来的：设施 data-market-station、面板动作 data-oam-action、顶部状态槽 data-scene-status-slot、
 * 顶栏按钮「回到小镇地图」、提示弹窗 role=dialog「提示」、收银台 .modal-checkout 里的键盘 / 找零钱箱；权威资产用 readEconomy 读正式接口。
 */
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { Page } from '@playwright/test';
import { closeAllDialogs, dismissNotice, expect, gotoScene, readEconomy, reloadAndContinue } from '../helpers';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { MARKET_CHECKOUT_WORKSPACE, MARKET_PORTAL_POINTS } from '../../../src/core/scene/supermarket/marketLayout';
import { HUMANOID_RADIUS, NPC_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { MARKET_SHELF_CAPACITY } from '../../../src/core/scene/supermarket/marketNpcWork';
import { dismissRouteSticker, focusMarketStation, openMarketCounterMenu, panMarketTo, tapMarketGround, tapMarketStation } from '../domains/shopping';

const status = (page: Page) => page.locator('[data-scene-status-slot="true"]');

async function goCheckoutZone(page: Page): Promise<void> {
  await focusMarketStation(page, 'checkout_counter', 228);
}

/**
 * 点老板菜单里的一个动作：面板没开就先点收银台把玩家带过去（47 号 §3.1：单一可执行动作直接执行，不弹菜单）。
 * 老板菜单的动作多，一页放不下：在后面几页的（下班等）先翻页（47 号 §3 的分页按钮）再点。
 */
async function leoAction(page: Page, id: string): Promise<void> {
  const button = page.locator(`[data-oam-action="${id}"]`);
  if (!(await button.isVisible())) await openMarketCounterMenu(page);
  const next = page.locator('[data-oam-next="true"]');
  for (let page_ = 0; page_ < 4 && !(await button.isVisible()); page_++) {
    await expect(button.or(next).first()).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
    if (!(await next.isVisible())) break;
    await next.tap();
  }
  await expect(button).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await button.tap({ timeout: scaledTimeout('ACTION') });
}

/** 收银台的「实付 N 币」与商品行：算出总价（qty × price 或单价），再把总价点到键盘上 */
async function typeTotal(page: Page): Promise<number> {
  const checkout = page.locator('.modal-checkout');
  await expect(checkout).toBeVisible({ timeout: scaledTimeout('UI_READY', 12_000) });
  const rows = checkout.locator('.checkout-item-row');
  await expect(rows.first()).toBeVisible();
  let total = 0;
  for (let i = 0; i < (await rows.count()); i += 1) {
    const text = (await rows.nth(i).locator('.checkout-item-price').innerText()).trim();
    const multi = /^(\d+)\s*×\s*(\d+)$/.exec(text);
    const single = /^(\d+)\s*币$/.exec(text);
    if (multi) total += Number(multi[1]) * Number(multi[2]);
    else if (single) total += Number(single[1]);
    else throw new Error(`看不懂收银台的商品行价格：${text}`);
  }
  for (const ch of String(total)) {
    await checkout.locator('.checkout-key', { hasText: new RegExp(`^${ch}$`) }).tap();
  }
  await expect(checkout.locator('[data-checkout-input]')).toHaveText(String(total));
  await checkout.locator('.checkout-confirm-btn').tap();
  return total;
}

/** 从收银机钱箱按面额从大到小凑出找零，交回领工资（实付正好不用找零时，确认总价后收银台自己就交回了） */
async function giveChange(page: Page, paid: number, total: number): Promise<void> {
  if (paid === total) return;
  const checkout = page.locator('.modal-checkout');
  const eq = checkout.locator('.checkout-eq-line');
  await expect(eq).toContainText(`${paid} − ${total} = ?`, { timeout: scaledTimeout('UI_READY', 12_000) });
  let change = paid - total;
  for (const denom of [50, 20, 10, 5, 2, 1]) {
    while (change >= denom) {
      await checkout.locator(`[data-drawer-denom="${denom}"]`).tap();
      change -= denom;
    }
  }
  await checkout.locator('.checkout-pay-btn').tap();
}

// 11:40–12:00 理货员轮休。顾客实际拿走商品后才会留下缺口，不与员工自动补货竞速。
const test = testWithClock('11:43');
test('59 号超市打工：三个岗位在运行层上接单、收银员服务一位顾客并结算、离店再进来工单还在 @supermarket', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 600_000));
  await openScene(page);
  await gotoScene(page, 'supermarket');
  await expect(page.locator('[data-market-scene="v5-2d"]')).toBeVisible();
  await expect(page.locator('[data-market-sku]')).toHaveCount(29);
  await dismissRouteSticker(page);
  await expect(status(page)).toContainText(/Customer · Entrance|入口未借车/);

  // 顾客先从入口借车通过单向闸，再到收银台向老板入职。
  await tapMarketStation(page, 'cart_rack');
  await expect(status(page)).toContainText(/Cart \(0\)|购物车\(0\)/, { timeout: scaledTimeout('ACTOR_ARRIVED') });
  await openMarketCounterMenu(page);
  await leoAction(page, 'leo_hire');
  await expect(status(page)).toContainText(/Employee · On Duty|当班中/, { timeout: scaledTimeout('UI_READY', 15_000) });
  const before = await readEconomy(page);
  // 借车本身就是一笔购物业务（43 号 §11.5：服务端 shop_operations 里记一笔 shopping，结账或离店才结束）；
  // 这里要钉的是「还没选岗位，手上没有任何超市工单」，不是「没有任何业务」
  expect((before.activeTasks ?? []).map((t) => `${t.source}:${t.serviceId}`)).toEqual(['shop_operations:shopping']);

  // 1) 满架不能签补货单。玩家空车入职，等到在店实名顾客取货后再向老板申请。
  const shelves = page.locator('[data-market-sku][data-stock]');
  await expect.poll(() => shelves.evaluateAll((nodes, capacity) =>
    nodes.filter(node => Number(node.getAttribute('data-stock')) < capacity).length, MARKET_SHELF_CAPACITY),
  { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000), message: '在店顾客应当实际取走商品，形成可补库存缺口' }).toBeGreaterThan(0);
  await leoAction(page, 'job_stock_clerk');
  await expect(status(page)).toContainText(/Stock Clerk|补货理货员/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(status(page).locator('[data-status-progress]')).toHaveAttribute('data-status-progress', /^0\/[1-9]\d*$/);
  await expect(page.locator('[data-market-sku].is-task-target').first()).toBeAttached();
  await expect(page.locator('[data-market-work-customer]')).toHaveCount(0);
  await expect
    .poll(async () => (await readEconomy(page)).activeTasks?.map((t) => `${t.source}:${t.serviceId}`), { timeout: scaledTimeout('SAVE_CLOUD') })
    .toContain('market_work_tasks:stock_clerk');

  // 2) 换到收银员：本地放掉补货那张（不向服务端发取消），签发收银员那张；顾客真的走进店、走到收银台前
  //    （镜头已在收银区时这一步什么都不做；主角中途走去别的区时把镜头带回收银区）
  await goCheckoutZone(page);
  await leoAction(page, 'job_cashier');
  await expect(status(page)).toContainText(/Cashier · Waiting to be served|收银员 · 等待接待/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(page.locator('[data-market-work-customer]')).toHaveCount(1, { timeout: scaledTimeout('ACTOR_ARRIVED', 60_000) });
  await expect(status(page)).toContainText(/Cashier · Serving|收银员 · 服务中/, { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });
  // 主角真的走到收银台后方站好：收银员的脚点在注册表的 staff 锚点上（以前那个点在收银台碰撞体里，走不过去还会抛脚本错误）
  await expect.poll(() => page.locator('.market-player').evaluate((actor: SVGGElement, stand) => {
    const foot = actor.transform.baseVal.getItem(0).matrix;
    return Math.abs(foot.e - stand.x) <= 45 && Math.abs(foot.f - stand.y) <= 16;
  }, MARKET_CHECKOUT_WORKSPACE.cashier), { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) }).toBe(true);
  await expect
    .poll(async () => (await readEconomy(page)).activeTasks?.map((t) => `${t.source}:${t.serviceId}`), { timeout: scaledTimeout('SAVE_CLOUD') })
    .toEqual(expect.arrayContaining(['market_work_tasks:stock_clerk', 'market_work_tasks:cashier']));

  // 服务一位顾客：算总价、从钱箱找零；交回就是 complete_market_work
  await openMarketCounterMenu(page);
  await leoAction(page, 'job_run_cashier');
  const checkout = page.locator('.modal-checkout');
  await expect(checkout).toBeVisible({ timeout: scaledTimeout('UI_READY', 12_000) });
  const paidText = (await checkout.locator('.checkout-paid-chip').innerText()).trim();
  const paid = Number(/(\d+)/.exec(paidText)![1]);
  const total = await typeTotal(page);
  await giveChange(page, paid, total);
  // 结算后：工单从运行层上清掉（状态槽回到当班中），服务端那张 market_work_tasks 已交回，工资到账
  await expect(status(page)).toContainText(/Employee · On Duty|当班中/, { timeout: scaledTimeout('SAVE_CLOUD', 60_000) });
  await expect
    .poll(async () => (await readEconomy(page)).activeTasks?.map((t) => `${t.source}:${t.serviceId}`), { timeout: scaledTimeout('SAVE_CLOUD') })
    .not.toContain('market_work_tasks:cashier');
  await expect
    .poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD') })
    .toBeGreaterThanOrEqual(before.coins + 8);
  await expect(page.locator('[data-market-work-customer]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 60_000) });
  await closeAllDialogs(page);

  // 3) 采购帮手：顾客到位、服务中后不做完，真实点顶栏「回到小镇地图」——员工当班被 HUD 出口拦截器拦下并弹 Hint
  await leoAction(page, 'job_shop_asst');
  await expect(status(page)).toContainText(/Shopping Assistant · Waiting to be served|采购帮手 · 等待接待/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(status(page)).toContainText(/Shopping Assistant · Serving|采购帮手 · 服务中/, { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });
  await expect
    .poll(async () => (await readEconomy(page)).activeTasks?.map((t) => `${t.source}:${t.serviceId}`), { timeout: scaledTimeout('SAVE_CLOUD') })
    .toContain('market_work_tasks:shopping_assistant');
  const assistantTaskId = ((await readEconomy(page)).activeTasks ?? [])
    .find((t) => t.source === 'market_work_tasks' && t.serviceId === 'shopping_assistant')?.taskId;
  expect(assistantTaskId, '服务端应有这张采购帮手工单号').toBeTruthy();

  await page.locator('[data-scene-hud="supermarket"]').getByRole('button', { name: '回到小镇地图', exact: true }).tap();
  await dismissNotice(page, '请先找阿阳老板结束打工再离开超市哦！');
  await expect(page).toHaveURL(/#\/supermarket$/);
  await expect(page.locator('#app')).toHaveAttribute('data-game-scene', 'supermarket');
  await expect(page.locator('[data-market-scene="v5-2d"]')).toBeVisible();
  await expect(status(page)).toContainText(/Shopping Assistant · Serving|采购帮手 · 服务中/, { timeout: scaledTimeout('UI_READY', 15_000) });
  await expect(page.locator('[data-market-work-customer]')).toHaveCount(1);
  expect(((await readEconomy(page)).activeTasks ?? []).map((t) => t.taskId)).toContain(assistantTaskId);

  // 4) 用共享 reloadAndContinue 刷新并选回原角色恢复（刷新/掉线不属于放弃工单）：未放弃的这单由进店答复 activeTasks 接回。
  //    服务端 character_heads.map_id 仍是 supermarket，正常直接落回超市；若落点不在超市，再走正式门户路线回店。
  await reloadAndContinue(page, '#app[data-game-scene]');
  const marketRoot = page.locator('.market-scene-root');
  if (!(await marketRoot.isVisible())) {
    await gotoScene(page, 'supermarket');
  }
  await expect(page).toHaveURL(/#\/supermarket$/);
  await expect(marketRoot).toBeVisible({ timeout: scaledTimeout('NAVIGATION') });
  await dismissRouteSticker(page);
  await closeAllDialogs(page);

  // 确认恢复了原工单，且没有重复发单。
  await expect
    .poll(
      async () => ((await readEconomy(page)).activeTasks ?? []).filter((t) => t.source === 'market_work_tasks' && t.serviceId === 'shopping_assistant').map((t) => t.taskId),
      { timeout: scaledTimeout('SAVE_CLOUD') },
    )
    .toEqual([assistantTaskId]);
  // 重登出生点和顾客进门落点是同一处。实际走开并从脚点确认腾出入口，让顾客按原路线过门。
  await panMarketTo(page, 270, 266);
  await tapMarketGround(page, 197, 399);
  await expect.poll(() => page.locator('.market-player').evaluate((actor: SVGGElement, landing) => {
    const foot = actor.transform.baseVal.getItem(0).matrix;
    return Math.hypot(foot.e - landing.x, foot.f - landing.y);
  }, MARKET_PORTAL_POINTS.entrance.approach), { timeout: scaledTimeout('ACTOR_ARRIVED') })
    .toBeGreaterThan(HUMANOID_RADIUS + NPC_FOOTPRINT.radius);
  // 初次接单已验证等待阶段。恢复时顾客可能已在柜台，必须是同一张工单且有一位真实顾客。
  await expect(page.locator('[data-market-work-customer]')).toHaveCount(1, { timeout: scaledTimeout('SAVE_CLOUD', 60_000) });
  await expect(status(page)).toContainText(/Shopping Assistant · Serving|采购帮手 · 服务中/, { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });
  await expect(status(page).locator('[data-status-progress]')).toHaveAttribute('data-status-progress', /^0\/\d+$/);
  await openMarketCounterMenu(page);
  await expect(page.locator('[data-oam-action="job_deliver_order"]')).toContainText(/Check List|查看还差哪些货/);
  await leoAction(page, 'job_deliver_order');
  await expect(page.locator('#toast')).toContainText(/还差一点点/);
  await closeAllDialogs(page);

  // 5) 显式下班：本地的工单按逆序放掉（顾客从出口走出去），回到顾客身份；服务端那张 market_work_tasks 没有取消命令，到截止时刻自己过期
  await leoAction(page, 'leo_quit');
  await expect(status(page)).not.toContainText(/Shopping Assistant|采购帮手|Employee|员工/, { timeout: scaledTimeout('UI_READY', 15_000) });
  await expect(status(page)).toContainText(/Customer · Entrance|入口未借车/);
  await expect(page.locator('[data-market-work-customer]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 60_000) });

  // 6) 真正走出、再进店：先向阿阳拿「空车无购物放行」走正规出口回小镇，再从正门走回超市（不刷新页面，保留本会话显式取消名单）
  await leoAction(page, 'leo_empty_pass');
  await expect(status(page)).toContainText(/No-Purchase Exit|空车放行/);
  await gotoScene(page, 'town');
  await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION') });
  await gotoScene(page, 'supermarket');
  await expect(page.locator('[data-market-scene="v5-2d"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION') });
  await dismissRouteSticker(page);

  // 刷新前的补货单仍有效。等它接回再检查采购单未复活，避免把进店前的空状态当作成功。
  await expect(status(page)).toContainText(/Stock Clerk|补货理货员/, { timeout: scaledTimeout('SAVE_CLOUD', 30_000) });
  await expect(status(page)).not.toContainText(/Shopping Assistant|采购帮手/);
  await expect(page.locator('[data-market-work-customer]')).toHaveCount(0);
  expect(((await readEconomy(page)).activeTasks ?? []).filter((t) => t.source === 'market_work_tasks').map((t) => t.taskId)).toContain(assistantTaskId);

  // 把这张跨刷新接回的旧补货工单也在本会话显式下班放掉，最终回到干净顾客状态（无岗位、无未放弃工单顾客）
  await leoAction(page, 'leo_quit');
  await expect(status(page)).not.toContainText(/Shopping Assistant|采购帮手|Stock Clerk|补货理货员|Employee|员工/, { timeout: scaledTimeout('UI_READY', 15_000) });
  await expect(status(page)).toContainText(/Customer · Entrance|入口未借车/);
  await expect(page.locator('[data-market-work-customer]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 60_000) });
});
