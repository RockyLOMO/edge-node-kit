import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, goHomeZone, readEconomy, test } from '../helpers';
import { openScene, wearStarterBackpack } from '../domains/fixture';
import { enterTownBuilding, leaveBank, leaveHome } from '../domains/portals';
import { buyAppleAndWater, leaveSupermarket } from '../domains/shopping';

test('真实门户：小屋背包采购，经小镇与银行回家存入冰箱 @integration', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  await openScene(page);
  await goHomeZone(page, 'entryway');
  await wearStarterBackpack(page);
  await leaveHome(page);
  await enterTownBuilding(page, 'supermarket');
  await buyAppleAndWater(page);
  await leaveSupermarket(page);

  await enterTownBuilding(page, 'bank');
  await page.locator('[data-zone-nav-target="ticket"]').tap();
  const kiosk = page.locator('[data-bank-hotspot="ticket_kiosk"]');
  await expect(kiosk).toBeInViewport();
  await kiosk.tap();
  await page.locator('[data-oam-action="ticket_exchange"]').tap();
  await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/A02/);
  await leaveBank(page, 'ticket');

  await enterTownBuilding(page, 'home');
  await goHomeZone(page, 'kitchen');
  const fridge = page.locator('[data-home-prop="fridge"]');
  await expect(fridge).toBeInViewport();
  await fridge.tap();
  await page.locator('[data-oam-more="true"]').tap();
  await page.locator('[data-open-fridge-transfer="true"]').tap();
  const transfer = page.locator('[data-transfer-view="true"]');
  await expect(transfer).toBeVisible();
  const before = await readEconomy(page);
  await transfer.getByRole('button', { name: /Store All|全部放进去/ }).first().tap();
  // 放进冰箱是服务端权威结算：等权威经济状态真的有了（SAVE_CLOUD）
  await expect.poll(async () => (await readEconomy(page)).pantry.apple ?? 0, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe((before.pantry.apple ?? 0) + 1);
  const after = await readEconomy(page);
  expect(after.coins).toBe(before.coins);
  expect(after.physical).toHaveProperty('backBagId', 'bag_starter_backpack');
});
