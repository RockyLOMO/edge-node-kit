import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { busStopAnchors48, townProps } from '../../../src/core/scene/town/townProps';
import { fastTestWithClock, testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { frameForecourt } from '../domains/portals';
import { playerWorld, waitPlayerStill, walkTownTo } from '../domains/townWalk';
import { expect, expectHealthyPage, readEconomy, tapWhenClear, waitAnimationFrames } from '../helpers';
import { watchUnhandled } from './residentQuestHelpers';

const test = testWithClock('10:30');
const faultTest = fastTestWithClock('10:30');
const BUS = '.town-bus';

test('74 公交 A05：双线共站（中央广场站）先选线路，1 路 / 2 路目的站各自准确且可取消 @town', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  await openScene(page, 'town');
  const plaza = busStopAnchors48().find(s => s.id === 'bus_plaza')!;
  const sign = townProps().byKind('town.bus_stop').find(p => p.busStopId === 'bus_plaza')!;
  await frameForecourt(page, { x: (sign.x + plaza.wait.x) / 2, y: plaza.wait.y });
  await walkTownTo(page, plaza.wait, { sprint: true, arriveWithin: 48, settleMs: scaledTimeout('ACTOR_ARRIVED', 80_000) });

  const stopSign = page.locator(`[data-prop="${sign.id}"]`);
  const signBox = (await stopSign.boundingBox())!;
  const panel = page.locator('[data-bus-stop-panel][data-bus-stop="bus_plaza"]');

  await tapWhenClear(page, stopSign, { position: { x: signBox.width / 2, y: 60 }, message: '中央广场站牌一直被挡住' });
  await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(panel).toHaveAttribute('data-bus-stop-panel', 'lines');
  await expect(panel.locator('[data-oam-action="line_bus_1"]')).toBeVisible();
  await expect(panel.locator('[data-oam-action="line_bus_2"]')).toBeVisible();
  await expect(panel.locator('[data-oam-action^="to_"]')).toHaveCount(0);

  await panel.locator('[data-oam-action="line_bus_1"]').tap();
  await expect(panel).toHaveAttribute('data-bus-stop-panel', 'destinations');
  await expect(panel.locator('[data-oam-action^="to_"]')).toHaveCount(4);
  await expect(panel.locator('[data-oam-action="to_bus_park"]')).toBeVisible();
  await expect(panel.locator('[data-oam-action="to_bus_magic"]')).toBeVisible();
  await expect(panel.locator('[data-oam-action="to_bus_plaza"]')).toHaveCount(0);
  await expect(panel.locator('[data-oam-action="to_bus_home_s"]')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);

  await tapWhenClear(page, stopSign, { position: { x: signBox.width / 2, y: 60 }, message: '重新打开中央广场站牌失败' });
  await expect(panel).toHaveAttribute('data-bus-stop-panel', 'lines', { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await panel.locator('[data-oam-action="line_bus_2"]').tap();
  await expect(panel).toHaveAttribute('data-bus-stop-panel', 'destinations');
  await expect(panel.locator('[data-oam-action^="to_"]')).toHaveCount(4);
  await expect(panel.locator('[data-oam-action="to_bus_market"]')).toBeVisible();
  await expect(panel.locator('[data-oam-action="to_bus_home_s"]')).toBeVisible();
  await expect(panel.locator('[data-oam-action="to_bus_company"]')).toBeVisible();
  await expect(panel.locator('[data-oam-action="to_bus_home_e"]')).toBeVisible();
  await expect(panel.locator('[data-oam-action="to_bus_park"]')).toHaveCount(0);
  await expect(panel.locator('[data-oam-action="to_bus_plaza"]')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  expect((await readEconomy(page)).busRide ?? null).toBeNull();
  await expectHealthyPage(page);
});

faultTest('74 公交 A05：2 路南住宅站→公交公司实乘，离线禁付、服务端拒付不扣币且原门重试上车成功 @town', async ({ page, context }) => {
  faultTest.setTimeout(scaledTimeout('TEST_TOTAL', 480_000));
  const problems = watchUnhandled(page);
  await openScene(page, 'town');

  const homeS = busStopAnchors48().find(s => s.id === 'bus_home_s')!;
  const company = busStopAnchors48().find(s => s.id === 'bus_company')!;
  await frameForecourt(page, homeS.wait);
  await walkTownTo(page, homeS.wait, { sprint: true, arriveWithin: 48, settleMs: scaledTimeout('ACTOR_ARRIVED', 140_000) });
  if ((await playerWorld(page)).y < homeS.wait.y - 18) {
    await walkTownTo(page, { x: homeS.wait.x, y: homeS.wait.y + 12 }, { arriveWithin: 20 });
  }
  expect((await playerWorld(page)).y).toBeGreaterThanOrEqual(homeS.wait.y - 18);

  const before = await readEconomy(page);
  expect(before.coins).toBeGreaterThanOrEqual(3);

  const bus = page.locator(`${BUS}[data-bus-route="bus_2"][data-bus-stop="bus_home_s"][data-door-open="true"][data-tappable="true"]`);
  await expect(bus, '4 分钟内没有 2 路在南部住宅站停稳开门').toBeVisible({ timeout: scaledTimeout('START_GATE', 240_000) });

  const panel = page.locator('[data-bus-stop-panel][data-bus-stop="bus_home_s"]');
  let isOffline = false;
  let countingReconnect = false;
  let offlineEconomyPosts = 0;
  let changesAfterReconnect = 0;
  page.on('request', req => {
    if (isOffline && /\/api\/v1\/saves\/[^/]+\/economy\/commands$/.test(req.url())) offlineEconomyPosts += 1;
  });
  page.on('response', res => {
    if (countingReconnect && /\/api\/v1\/characters\/[^/]+\/changes/.test(res.url()) && res.ok()) changesAfterReconnect += 1;
  });

  // Edge A: 离线禁付（两个付款按钮禁用、零扣费请求、人不离地）
  try {
    isOffline = true;
    await context.setOffline(true);
    await tapWhenClear(page, bus.locator('polygon.town-bus-hit'), { message: '离线时点停稳开门的 2 路公交车失败' });
    await expect(panel).toHaveAttribute('data-bus-stop-panel', 'destinations', { timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
    await panel.locator('[data-oam-action="to_bus_company"]').tap();
    await expect(panel).toHaveAttribute('data-bus-stop-panel', 'boarding');
    await expect(panel).toContainText(/Offline|离线/);
    await expect(panel.locator('[data-oam-action="pay_cash"]')).toBeDisabled();
    await expect(panel.locator('[data-oam-action="pay_card"]')).toBeDisabled();
    expect(offlineEconomyPosts).toBe(0);
    await expect(page.locator('[data-town-player]')).toBeVisible();
  } finally {
    isOffline = false;
    countingReconnect = true;
    await context.setOffline(false);
  }

  await expect.poll(() => changesAfterReconnect, { timeout: scaledTimeout('SAVE_CLOUD', 15_000) }).toBeGreaterThanOrEqual(2);
  await waitAnimationFrames(page, 3, 100);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);

  // Re-open boarding after reconnect (wait if dwell ended during recovery)
  await expect(bus, '重连后等待 2 路在南部住宅站停稳开门').toBeVisible({ timeout: scaledTimeout('START_GATE', 240_000) });
  const activeBusId = (await bus.getAttribute('data-bus-id'))!;
  await tapWhenClear(page, bus.locator('polygon.town-bus-hit'), { message: '重连后点 2 路公交车失败' });
  await expect(panel).toHaveAttribute('data-bus-stop-panel', 'destinations', { timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
  await panel.locator('[data-oam-action="to_bus_company"]').tap();
  await expect(panel).toHaveAttribute('data-bus-stop-panel', 'boarding');
  await expect(panel.locator('[data-oam-action="pay_cash"]')).toBeEnabled();
  await expect(panel.locator('[data-oam-action="pay_card"]')).toBeDisabled();

  // Edge B: 服务端拒付一次（HTTP 400），自动取消预约、零扣币并留在上车面板等待重试
  let rejectedOnce = false;
  const economyRoute = '**/api/v1/saves/*/economy/commands';
  await page.route(economyRoute, async route => {
    const req = route.request();
    const post = req.method() === 'POST' ? (req.postDataJSON() as { command?: { kind?: string } } | null) : null;
    if (!rejectedOnce && post?.command?.kind === 'pay_bus_ride') {
      rejectedOnce = true;
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'COMMAND_REJECTED', message: '余额不足，付款未完成' } }),
      });
      return;
    }
    await route.continue();
  });

  const cancelled = page.waitForResponse(res => {
    if (res.request().method() !== 'POST' || !/\/api\/v1\/saves\/[^/]+\/economy\/commands$/.test(res.url())) return false;
    const post = res.request().postDataJSON() as { command?: { kind?: string } } | null;
    return post?.command?.kind === 'cancel_bus_ride' && res.status() === 200;
  }, { timeout: scaledTimeout('SAVE_CLOUD', 15_000) });

  await panel.locator('[data-oam-action="pay_cash"]').tap();
  await cancelled;
  expect(rejectedOnce).toBe(true);
  await expect(panel).toHaveAttribute('data-bus-stop-panel', 'boarding', { timeout: scaledTimeout('UI_READY', 10_000) });
  await expect(panel.locator('[data-oam-action="pay_cash"]')).toBeEnabled();
  await expect(page.locator('[data-town-player]')).toBeVisible();
  expect((await readEconomy(page)).coins).toBe(before.coins);
  expect((await readEconomy(page)).busRide ?? null).toBeNull();
  await page.unroute(economyRoute);

  // Edge C: 原门重试付款并完成 2 路实乘到公交公司站自动下车
  await panel.locator('[data-oam-action="pay_cash"]').tap();
  const hud = page.locator('[data-bus-ride-hud]');
  await expect(hud).toHaveAttribute('data-ride-state', 'aboard', { timeout: scaledTimeout('SAVE_CLOUD', 30_000) });
  await expect(hud.locator('[data-transit-map]')).toBeVisible();
  await expect(page.locator('[data-town-player]')).toBeHidden();
  await expect.poll(async () => {
    const econ = await readEconomy(page);
    return { coins: econ.coins, status: econ.busRide?.status ?? null, routeId: econ.busRide?.routeId ?? null };
  }, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toEqual({
    coins: before.coins - 3,
    status: 'aboard',
    routeId: 'bus_2',
  });

  await expect(
    page.locator(`${BUS}[data-bus-id="${activeBusId}"][data-bus-stop="bus_company"][data-door-open="true"]`),
    '2 路车没有在 2 分钟内开到公交公司站',
  ).toHaveAttribute('data-door-open', 'true', { timeout: scaledTimeout('START_GATE', 120_000) });
  await expect(hud, '到目的站后没有自动安全下车').toHaveAttribute('data-ride-state', 'none', {
    timeout: scaledTimeout('START_GATE', 20_000),
  });
  await expect(page.locator('[data-town-player]')).toBeVisible();
  await expect(page.locator('[data-town-player]')).toBeInViewport();
  await waitPlayerStill(page);
  const landed = await playerWorld(page);
  expect(Math.hypot(landed.x - company.alight.x, landed.y - company.alight.y), `下车后人在 (${landed.x},${landed.y})`).toBeLessThan(35);
  await expect.poll(async () => (await readEconomy(page)).busRide ?? null, { timeout: scaledTimeout('SAVE_CLOUD', 20_000) }).toBeNull();
  expect((await readEconomy(page)).coins).toBe(before.coins - 3);
  expect(problems).toEqual([]);
  await expectHealthyPage(page);
});
