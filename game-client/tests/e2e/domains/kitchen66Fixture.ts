import type { Page } from '@playwright/test';
import { kitchenCategory } from '../../../../shared/kitchen/kitchenRecipes';
import type { PhysicalInventoryState } from '../../../../shared/inventory/inventory';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { createCharacter, dismissGuide, expect, goHomeZone, openApp, readEconomy } from '../helpers';
import { wearStarterBackpack } from './fixture';
import { visitFromTown, leaveHome } from './portals';
import { buyMarketItems, leaveSupermarket } from './shopping';

export async function tapKitchenControl(page: Page, selector: string): Promise<void> {
  await page.waitForFunction(css => {
    const node = document.querySelector(css);
    return node instanceof Element && !node.hasAttribute('disabled') && node.getClientRects().length > 0;
  }, selector, { timeout: scaledTimeout('ACTION') });
  await page.locator(selector).first().tap();
}

export async function readKitchenEconomy(page: Page) {
  const result = await readEconomy(page);
  const physical = result.physical as PhysicalInventoryState;
  expect(Array.isArray(physical?.stacks)).toBe(true);
  return { ...result, physical };
}

export async function openFridgeForDish(
  page: Page,
  recipeKey: string,
  ingredients: ReadonlyArray<readonly [string, number]>,
  hooks: { beforeShopping?: (page: Page) => Promise<void>; beforePick?: (page: Page) => Promise<void>; storeInFridge?: boolean } = {},
) {
  // The local world clock keeps the real shopping route outside the morning rush.
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await hooks.beforeShopping?.(page);
  await goHomeZone(page, 'entryway');
  await wearStarterBackpack(page);
  await leaveHome(page);
  await visitFromTown(page, 'supermarket');
  await buyMarketItems(page, ingredients);
  await leaveSupermarket(page);
  await visitFromTown(page, 'home');
  const afterPurchase = await readKitchenEconomy(page);
  await goHomeZone(page, 'kitchen');
  await tapKitchenControl(page, '[data-home-prop="fridge"]');
  await tapKitchenControl(page, '[data-oam-action="take_food"]');
  if (kitchenCategory(recipeKey.replace(/^home:/, '')) === 'creation') {
    await tapKitchenControl(page, '[data-kitchen-mode="create"]');
    await expect(page.locator('.fridge66')).toHaveAttribute('data-recipe', '');
  } else {
    await tapKitchenControl(page, '[data-kitchen-recipe]');
    await hooks.beforePick?.(page);
    await pickKitchenRecipe(page, recipeKey);
  }
  await tapKitchenControl(page, '[data-kitchen-source="carried"]');
  if (hooks.storeInFridge) {
    await tapKitchenControl(page, '[data-kitchen-store-carried]');
    await expect.poll(async () => {
      const { physical } = await readKitchenEconomy(page);
      return ingredients.every(([sku, count]) => (physical?.stacks.filter(stack => stack.sku === sku
        && stack.location.kind === 'home_container' && stack.location.containerId === 'fridge')
        .reduce((sum, stack) => sum + stack.quantity, 0) ?? 0) >= count);
    }, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(true);
  }
  const source = hooks.storeInFridge ? 'fridge' : 'carried';
  await expect(page.locator(`[data-kitchen-source="${source}"]`)).toHaveAttribute('aria-pressed', 'true');
  return afterPurchase;
}

export async function pickKitchenRecipe(page: Page, recipeKey: string) {
  const pick = `[data-pick-dish="${recipeKey}"]`;
  const next = '[data-recipe-next]';
  while (!await page.locator(pick).count() && await page.locator(next).isEnabled()) {
    await tapKitchenControl(page, next);
  }
  await tapKitchenControl(page, pick);
  await expect(page.locator('[data-recipe-book]')).toHaveCount(0);
}

export async function openStageForDish(
  page: Page,
  recipeKey: string,
  ingredients: ReadonlyArray<readonly [string, number]>,
  hooks: { beforeShopping?: (page: Page) => Promise<void>; afterPrep?: (page: Page) => Promise<void>; storeInFridge?: boolean } = {},
) {
  const afterPurchase = await openFridgeForDish(page, recipeKey, ingredients, hooks);
  for (const [sku, count] of ingredients) {
    for (let i = 1; i <= count; i++) {
      await tapKitchenControl(page, `[data-source-stack][data-sku="${sku}"][data-can-take="true"]`);
      await tapKitchenControl(page, `[data-put-on-tray][data-tray-slot="${sku}"]`);
      await page.waitForFunction(({ id, required }) =>
        document.querySelectorAll(`[data-tray-stack][data-sku="${id}"]`).length === required, { id: sku, required: i },
        { timeout: scaledTimeout('SAVE_CLOUD') });
    }
  }
  await hooks.afterPrep?.(page);
  await tapKitchenControl(page, '[data-carry-kitchen-tray]');
  await expect(page.locator('.fridge66')).toHaveCount(0, { timeout: scaledTimeout('SAVE_CLOUD') });
  await expect(page.locator('[data-entity="player"] .prop-tray').first()).toBeAttached();
  await tapKitchenControl(page, '[data-home-prop="stove"]');
  const stoveAction = '[data-oam-action="cook"]';
  const stovePrep = '.fridge66[data-kitchen-view="cook"]';
  const workbench = '[data-k66-assist]';
  const whenVisible = (selectors: string) => page.waitForFunction(
    css => Array.from(document.querySelectorAll(css)).some(node => node.getClientRects().length > 0),
    selectors, { timeout: scaledTimeout('ACTOR_ARRIVED') },
  );
  await whenVisible(`${stoveAction},${stovePrep},${workbench}`);
  if (await page.locator(stoveAction).first().isVisible()) {
    await tapKitchenControl(page, stoveAction);
    await whenVisible(`${stovePrep},${workbench}`);
  }
  if (await page.locator(stovePrep).first().isVisible()) {
    await page.locator(stovePrep).getByRole('button', { name: /Start cooking/ }).tap();
  }
  await whenVisible(workbench);
  return afterPurchase;
}
