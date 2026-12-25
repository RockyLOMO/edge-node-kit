import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { PhysicalInventoryState } from '../../../../shared/inventory/inventory';
import { closeAllDialogs, expect, expectHealthyPage, goHomeZone, gotoScene, readEconomy, saveUntil, test } from '../helpers';
import { openScene, wearStarterBackpack } from '../domains/fixture';
import { buyMarketItems } from '../domains/shopping';

test('66 号自由厨房检查普通面粉并只在完成后结算一次 @bakery', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 118_000));
  await page.clock.setFixedTime(new Date('2026-12-21T03:43:00.000Z'));
  await openScene(page);
  await goHomeZone(page, 'entryway');
  await wearStarterBackpack(page);
  await gotoScene(page, 'supermarket');
  await buyMarketItems(page, [['flour', 1]]);
  await closeAllDialogs(page);
  await gotoScene(page, 'bakery');
  await closeAllDialogs(page);
  await page.getByRole('button', { name: /Free Kitchen|自由厨房/ }).tap();

  const flourQty = async () => {
    const physical = (await readEconomy(page)).physical as PhysicalInventoryState;
    return physical.stacks.filter(stack => stack.sku === 'flour' && stack.location.kind === 'bag')
      .reduce((sum, stack) => sum + stack.quantity, 0);
  };
  const cake = page.locator('[data-bakery-personal-recipe="cake"]');
  const cupcake = page.locator('[data-bakery-personal-recipe="cupcake"]');
  await expect(cake).toHaveAttribute('data-bakery-flour-count', '2');
  await expect(cupcake).toHaveAttribute('data-bakery-flour-count', '1');
  await cake.tap();
  await expect(page.locator('[data-bakery-flour-missing="1"]')).toBeVisible();
  await expect(page.locator('.bakery-work .kitchen')).toHaveCount(0);
  expect(await flourQty()).toBe(1);

  await cupcake.tap();
  const kitchen = page.locator('.bakery-work .kitchen');
  await kitchen.getByRole('button', { name: /Take a plate/i }).tap();
  for (const id of ['flour', 'egg', 'milk']) await kitchen.locator(`[data-kitchen-ingredient="${id}"]`).tap();
  await kitchen.getByRole('button', { name: /^Stir/i }).tap();
  const bake = kitchen.getByRole('button', { name: /^Bake/i });
  await expect(bake).toBeEnabled();
  await bake.tap();
  const serve = kitchen.getByRole('button', { name: /Ready to Serve/i });
  await expect(serve).toBeVisible();
  expect(await flourQty()).toBe(1);
  await serve.tap();
  await expect(page.locator('[data-bakery-personal-complete="cupcake"]')).toBeVisible();
  expect(await flourQty()).toBe(0);
  const save = page.locator('[data-bakery-save-personal]');
  await save.tap();
  await expect(save).toBeDisabled();
  await saveUntil(page, data => {
    const recipes = data.inventory?.customRecipes;
    return Array.isArray(recipes) && recipes.filter((recipe: { recipe?: string }) => recipe.recipe === 'cupcake').length === 1;
  });
  expect(await flourQty()).toBe(0);
  await page.screenshot({ path: info.outputPath('cupcake-after-flour-commit.png'), scale: 'css' });
  await page.getByRole('button', { name: /Make Another|再做一个/ }).tap();
  await expect(page.locator('[data-bakery-flour-missing="1"]')).toBeVisible();
  await expectHealthyPage(page);
});
