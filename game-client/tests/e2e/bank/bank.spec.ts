import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, expect, readEconomy, test } from '../helpers';
import { openScene, whenSettled } from '../domains/fixture';

test('取款前置检查与存款的权威收据、零钱差额 @bank', async ({ page }) => {
  await openScene(page, 'bank');
  await expect(page.locator('[data-bank-actor="guard"]')).toBeVisible();
  const before = await readEconomy(page);

  await page.locator('[data-zone-nav-target="ticket"]').tap();
  const kiosk = page.locator('[data-bank-hotspot="ticket_kiosk"]');
  await whenSettled(kiosk);
  await kiosk.click({ force: true });
  await page.locator('[data-oam-action="ticket_withdraw"]').tap();
  await expect(page.locator('[data-bank-withdraw-precheck="true"]')).toBeVisible();
  await closeAllDialogs(page);
  const rejected = await readEconomy(page);
  expect(rejected.cashWallet).toEqual(before.cashWallet);
  expect(rejected.walletReceipts).toEqual(before.walletReceipts);

  await kiosk.click({ force: true });
  await page.locator('[data-oam-action="ticket_deposit"]').tap();
  const status = page.locator('[data-scene-status-slot="true"]');
  // 取号后要等上一位的业务办完才叫到号（产品里按真实时间走）：等叫号是界面等待，上限跟着机器倍率走
  await expect(status).toContainText(/B02/, { timeout: scaledTimeout('UI_READY', 20_000) });
  await expect(status).toContainText(/Counter #2|2 号柜台/, { timeout: scaledTimeout('UI_READY', 20_000) });
  for (const zone of ['waiting', 'counters']) {
    await page.locator(`[data-zone-nav-target="${zone}"]`).tap();
  }
  const counterSpot = page.locator('[data-bank-hotspot="counter_2"]');
  await whenSettled(counterSpot);
  await counterSpot.click({ force: true });
  // 47 号 §3.1：柜台只有一个可执行动作（到柜台办理业务），点一次直接走过去办理，不再弹只有一项的菜单
  const counter = page.locator('[data-bank-counter-modal="2"]');
  await expect(counter).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await counter.locator('[data-bank-tab="deposit"]').tap();
  await counter.locator('.piggy-denom-card', { hasText: '10 币纸币' }).locator('button', { hasText: '+' }).tap();
  await counter.locator('[data-bank-deposit-submit="true"]').tap();

  // 存单是服务端签发的权威收据：等它真的到账（SAVE_CLOUD）
  await expect.poll(async () => (await readEconomy(page)).walletReceipts.length, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(before.walletReceipts.length + 1);
  const after = await readEconomy(page);
  expect(after.cashWallet.bill_10).toBe(before.cashWallet.bill_10 - 1);
  expect(after.coins).toBe(before.coins - 10);
  expect(after.bankDeposits).toContainEqual(expect.objectContaining({
    principal: 10,
    receiptId: after.walletReceipts.find((id) => !before.walletReceipts.includes(id)),
    status: 'active',
  }));
});
