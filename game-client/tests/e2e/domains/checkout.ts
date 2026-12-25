import type { Locator } from '@playwright/test';
import { DENOM_SPECS } from '../../../src/core/economy/currency';
import { expect } from '../helpers';

/** Pay a confirmed total with the denominations actually available at the counter. */
export async function payWalletExact(checkout: Locator, total: number): Promise<void> {
  let remaining = total;
  for (const { id, value } of [...DENOM_SPECS].sort((a, b) => b.value - a.value)) {
    const button = checkout.locator(`[data-wallet-denom-id="${id}"]`);
    while (remaining >= value && !(await button.isDisabled())) {
      await button.tap();
      remaining -= value;
    }
  }
  expect(remaining, 'Wallet can pay the displayed total exactly').toBe(0);
  await checkout.locator('.checkout-pay-btn').tap();
}
