import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, expect, goHomeZone, gotoScene, test, waitAnimationFrames } from '../helpers';
import { openScene, wearStarterBackpack } from '../domains/fixture';
import { MARKET_GATE_OPENINGS } from '../../../src/core/scene/supermarket/marketLayout';
import { borrowRestockTrolley, buyAppleAndWater, focusMarketStation, openMarketCounterMenu, panMarketTo, tapMarketStation } from '../domains/shopping';

test('超市借车、未结账拦截、权威付款装入随身包、入职及离职 @supermarket', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  await openScene(page);
  // 测试前置只装备合法可用的容器。购物、付款与工作均由超市界面执行。
  await goHomeZone(page, 'entryway');
  await wearStarterBackpack(page);
  await gotoScene(page, 'supermarket');
  await buyAppleAndWater(page);
  await closeAllDialogs(page);

  const counter = page.locator('[data-market-station="checkout_counter"]');
  const status = page.locator('[data-scene-status-slot="true"]');
  await openMarketCounterMenu(page);
  await page.locator('[data-oam-action="leo_hire"]').tap();
  await expect(status).toContainText(/Employee|员工/);
  // E56-A02 复用实际借车、支付、入职。换岗后只允许保留当前工作的手持物。
  const arrived = scaledTimeout('ACTOR_ARRIVED', 30_000);
  const job = async (name: string) => {
    const button = page.locator('[data-oam-action="job_' + name + '"]');
    if (!(await button.isVisible())) await openMarketCounterMenu(page);
    await button.tap({ timeout: arrived });
  };
  const prop = (id: string) => page.locator('.market-player .prop-' + id + ':visible');
  await job('shop_asst');
  await expect(prop('basket')).toHaveCount(1, { timeout: arrived });
  await job('stock_clerk');
  await expect(prop('basket')).toHaveCount(0);
  const door = page.locator('[data-market-door="gate_warehouse"]');
  const room = page.locator('.market-scene-root');
  const unreachable = page.locator('.world-bubble').filter({ hasText: /reach that spot|那里过不去/ });
  // 理货员（山姆）或顾客正好堵在仓库门洞时，推着货车的角色顶住走不动，会按「无假到达」停在原地并弹「那里过不去哦」。
  // 等挡路的人走开再点一次门就能重新走；最多试三次，仍过不去就把原来那条断言原样交给测试报错。
  const crossDoor = async (target: 'warehouse' | 'main') => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await door.tap();
      const outcome = await Promise.race([
        expect(room).toHaveAttribute('data-market-room', target, { timeout: arrived }).then(() => 'arrived' as const, () => 'timeout' as const),
        unreachable.first().waitFor({ state: 'visible', timeout: arrived }).then(() => 'blocked' as const, () => 'timeout' as const),
      ]);
      if (outcome === 'arrived') return;
      if (outcome === 'blocked') {
        await unreachable.first().waitFor({ state: 'hidden', timeout: arrived }).catch(() => undefined);
        await waitAnimationFrames(page, 8, 1_000);
      }
    }
    await expect(room).toHaveAttribute('data-market-room', target, { timeout: arrived });
  };
  await panMarketTo(page, MARKET_GATE_OPENINGS.gate_warehouse.before.x, 180);
  await crossDoor('warehouse');
  const rack = page.locator('[data-market-station="warehouse_rack"]');
  await expect(rack).toBeInViewport({ timeout: arrived });
  await tapMarketStation(page, 'warehouse_rack');
  const load = page.locator('[data-oam-action^="load_"]:enabled').first();
  await expect(load.or(prop('box')).first()).toBeVisible({ timeout: arrived });
  if (await load.isVisible()) await load.tap();
  await expect(prop('box')).toHaveCount(1);
  await page.keyboard.press('Escape');
  const trolley = page.locator('[data-market-station="warehouse_trolley"]');
  await expect(trolley).toBeInViewport({ timeout: arrived });
  await borrowRestockTrolley(page);
  await expect(prop('trolley')).toHaveCount(1, { timeout: arrived });
  await expect(prop('box')).toHaveCount(0);
  await crossDoor('main');
  await focusMarketStation(page, 'checkout_counter', 228);
  await expect(counter).toBeInViewport({ ratio: 1, timeout: arrived });
  const quit = page.locator('[data-oam-action="leo_quit"]');
  if (!(await quit.isVisible())) await openMarketCounterMenu(page);
  const next = page.locator('[data-oam-next="true"]');
  await expect(quit.or(next).first()).toBeVisible({ timeout: arrived });
  for (let i = 0; i < 3 && !(await quit.isVisible()); i++) {
    if (await next.isVisible()) await next.tap();
    else break;
  }
  await quit.tap({ timeout: arrived });
  await expect(status).not.toContainText(/Employee|员工/);
  await expect(prop('trolley')).toHaveCount(0);
});
