import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { Locator, Page } from '@playwright/test';
import { payWalletExact } from '../domains/checkout';
import { whenSettled } from '../domains/fixture';
import { expect, waitForSceneCameraSettled } from '../helpers';

/** 从营业中时尚馆入口滑到摄影棚。人物仍需在点击摄影棚后自己走过去。 */
export async function viewFashionStage(page: Page) {
  return viewFashionArea(page, ['clothes','gowns','fitting','beauty','stage'], 'photo');
}

export async function viewFashionArea(page: Page, zones: readonly string[], station?: string) {
  const room=page.locator('.immersive-scene-root[data-map-id="boutique"]');
  await expect(room).toBeVisible();
  for (const zone of zones) {
    const button=room.locator('[data-zone-nav-target="'+zone+'"][aria-hidden="false"]');
    await expect(button).toBeVisible();
    await button.tap();
    await waitForSceneCameraSettled(page,'.btq-world','viewBox');
  }
  if (station) await whenSettled(room.locator('[data-boutique-station="'+station+'"]'));
  return room;
}

/** Both clothing and material purchases go through the same till and real cash drawer. */
export async function payFashionBasket(page: Page, receipt: Locator): Promise<number> {
  const pay = receipt.getByRole('button', { name: /Pay \d/ });
  const amount = Number((await pay.innerText()).match(/\d+/)?.[0]);
  expect(amount).toBeGreaterThan(0);
  await pay.tap();
  const checkout = page.locator('.checkout-counter');
  await expect(checkout).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 75_000) });
  const answer = async (value: number) => {
    for (const digit of String(value)) {
      await checkout.locator('.checkout-key', { hasText: new RegExp('^' + digit + '$') }).tap();
    }
    await checkout.locator('.checkout-confirm-btn').tap();
  };
  await answer(amount);
  const bill = checkout.locator('[data-wallet-denom-id="bill_20"]:not([disabled])');
  if (amount <= 20 && await bill.count()) {
    await bill.tap();
    await checkout.locator('.checkout-pay-btn').tap();
    if (amount < 20) await answer(20 - amount);
  } else {
    await payWalletExact(checkout, amount);
  }
  await expect(checkout).toBeHidden({ timeout: scaledTimeout('SAVE_CLOUD') });
  return amount;
}
