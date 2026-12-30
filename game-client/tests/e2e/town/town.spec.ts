import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, expectInvariant, gotoScene, reloadAndContinue, test } from '../helpers';
import { openScene, whenSettled } from '../domains/fixture';
import { enterTownBuilding, leaveBank } from '../domains/portals';

test('小镇镜头独立，银行门成对进入和返回 @town', async ({ page }) => {
  await openScene(page, 'town');
  await expect(page.locator('[data-town-2d="true"]')).toBeVisible();
  const player = page.locator('[data-town-player="true"]');
  const start = await player.getAttribute('transform');
  const market = page.locator('[data-zone-nav-target="market_square"]');
  await expect(market.locator('.szn-en')).toBeVisible();
  await expect(market.locator('.szn-zh')).toBeVisible();
  await market.tap();
  // Check the actor after the camera reaches the destination. The controls can
  // render the new target before movement lands, then reflect the old frame.
  await expect(page.locator('[data-town-building="supermarket"]')).toBeInViewport({ ratio: 0.3 });
  await expect(player).toHaveAttribute('transform', start!);
  await enterTownBuilding(page, 'bank');
  await leaveBank(page, 'entrance');
  await expect(page.locator('[data-town-building="album"]')).toHaveCount(0);
});

test('57 号 H-07：新迁场景（面包房 / 超市 / 公交公司）走途取消不触发、刷新恢复与离场释放 @town', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
  await openScene(page, 'bakery');
  const bakeryStage = page.locator('[data-shop-stage="bakery"]');
  await expect(bakeryStage).toBeVisible();

  // 面包房：先点远处收银台，走到一半立刻点地面取消，不得打开结账弹窗
  const checkout = page.locator('[data-shop-checkout="true"]');
  await expect(checkout).toBeVisible();
  await checkout.tap({ force: true });
  await bakeryStage.locator('svg').click({ position: { x: 200, y: 310 }, force: true });
  await expectInvariant(
    page,
    async () => {
      await expect(page.locator('.modal-card, [data-checkout-modal="true"]')).toHaveCount(0);
    },
    { durationMs: 350 },
  );

  // 超市：经右下到收银区 → 餐饮区，点饮水机后立刻点另一侧地面取消，不触发 "Refreshing free water!"
  await gotoScene(page, 'supermarket');
  await expect(page.locator('[data-market-scene="v5-2d"]')).toBeVisible();
  // 超市分区导航是 linear 四区（entrance → market → checkout → dining），只渲染当前区的相邻按钮：
  // 初始在 entrance 时相邻按钮只有 market，没有 checkout / dining。沿真实边缘导航逐跳点到餐饮区；
  // 镜头移动中按钮会被 mount 重建，短超时重试重新解析当前按钮，最终以饮水机真实入镜确认到达餐饮区。
  const tapZoneNav = async (id: string): Promise<void> => {
    const btn = page.locator(`[data-zone-nav-target="${id}"]`).first();
    await expect.poll(async () => {
      if (!(await btn.isVisible().catch(() => false))) return false;
      try {
        await btn.tap({ timeout: 2000 });
        return true;
      } catch {
        return false;
      }
    }, { timeout: scaledTimeout('UI_READY', 15_000), intervals: [100, 250, 500] }).toBe(true);
  };
  await expect(page.locator('[data-zone-nav-target]').first()).toBeVisible({ timeout: scaledTimeout('UI_READY', 12_000) });
  if (await page.locator('[data-zone-nav-target="market"]').isVisible().catch(() => false)) await tapZoneNav('market');
  await tapZoneNav('checkout');
  await tapZoneNav('dining');
  const water = page.locator('[data-market-station="water_dispenser"]');
  await expect(water).toBeInViewport({ timeout: scaledTimeout('ACTOR_ARRIVED', 20_000) });
  await whenSettled(water);
  await water.click({ force: true });
  await page.locator('[data-market-scene="v5-2d"] svg.room-svg').click({ position: { x: 180, y: 300 }, force: true });
  await expectInvariant(
    page,
    async () => {
      await expect(page.locator('.world-bubble', { hasText: /Refreshing free water!/ })).toHaveCount(0);
    },
    { durationMs: 350 },
  );

  // 公交公司：刷新后可正常继续进入
  await gotoScene(page, 'bus_company');
  await expect(page.locator('[data-bus-company-scene="true"]')).toBeVisible();
  await reloadAndContinue(page, '[data-bus-company-scene="true"]');
  await expect(page.locator('[data-bus-company-scene="true"]')).toBeVisible();

  // 回小镇无残留动作面板
  await gotoScene(page, 'town');
  await expect(page.locator('[data-town-2d="true"]')).toBeVisible();
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
});
