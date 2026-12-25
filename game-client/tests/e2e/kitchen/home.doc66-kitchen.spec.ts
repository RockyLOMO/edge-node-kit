import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, test } from '../helpers';
import { openStageForDish, readKitchenEconomy, tapKitchenControl } from '../domains/kitchen66Fixture';

test('66 号：真实采购，冰箱备菜，端盘到灶台，做成番茄炒蛋后实际端到餐桌', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  const afterPurchase = await openStageForDish(page, 'home:tomato_egg', [['tomato', 1], ['egg', 1]], {
    storeInFridge: true,
    afterPrep: async () => {
      await expect(page.locator('.fridge66 :is(select,option,meter,progress)')).toHaveCount(0);
      await expect(page.locator('[data-ingredient][data-ready="true"]')).toHaveCount(2);
      await page.screenshot({ path: info.outputPath('prep-tray.png'), scale: 'css' });
    },
  });
  const workbench = page.locator('[data-k66-ready="true"]');
  const assist = workbench.locator('[data-k66-assist]');
  await expect(workbench.locator('select,option,meter,progress')).toHaveCount(0);
  await page.waitForFunction(() => {
    const stage = document.querySelector('[data-k66-ready="true"]');
    const world = stage?.querySelector<SVGSVGElement>('.k66-art');
    const target = stage?.querySelector<HTMLButtonElement>('[data-k66-assist]');
    if (!world?.getScreenCTM() || !target || target.disabled) return false;
    const { x, y, width, height } = target.getBoundingClientRect();
    return width > 0 && height > 0
      && target.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }, undefined, { timeout: scaledTimeout('ACTION') });
  await expect(workbench).toHaveAttribute('data-k66-action', 'take');
  await page.screenshot({ path: info.outputPath('workbench.png'), scale: 'css' });

  await workbench.locator('[data-k66-back]').tap();
  const sheet = workbench.locator('.k66-sheet');
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: /Resume/ }).tap();
  await expect(sheet).toHaveCount(0);
  let atServing = false;
  for (let i = 0; i < 100; i++) {
    if ((await assist.textContent())?.includes('Choose where to serve')) {
      atServing = true;
      break;
    }
    await assist.tap();
  }
  expect(atServing).toBe(true);
  const dish = workbench.locator('[data-k66-presentation] > svg');
  await expect(dish).toBeVisible();
  await expect(dish).toHaveAttribute('data-k66-dish-subject', 'tomato-egg');
  expect(await dish.evaluate((svg: SVGSVGElement) => ({
    x: svg.x.baseVal.value, y: svg.y.baseVal.value,
    width: svg.width.baseVal.value, height: svg.height.baseVal.value,
  }))).toEqual({ x: 363, y: 210, width: 455, height: 400 });
  await page.screenshot({ path: info.outputPath('plating.png'), scale: 'css' });

  await assist.tap();
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: /Keep plating/ }).tap();
  await expect(sheet).toHaveCount(0);
  await assist.tap();
  await tapKitchenControl(page, '[data-k66-serve="table"]');
  await expect(assist).toContainText('Carry your dish', { timeout: scaledTimeout('SAVE_CLOUD') });
  await assist.tap();
  await expect(page.locator('[data-k66-session]')).toHaveCount(0, { timeout: scaledTimeout('SAVE_CLOUD') });
  await tapKitchenControl(page, '[data-home-prop="dining"]');
  const tableMenu = page.locator('[data-oam-action="table_dishes"]');
  if (await tableMenu.count()) await tableMenu.first().tap();
  await expect.poll(async () => {
    const { physical } = await readKitchenEconomy(page);
    return physical?.stacks.filter(stack => stack.sku === 'tomato_egg'
      && stack.location.kind === 'home_container' && stack.location.containerId === 'dining_table')
      .reduce((sum, stack) => sum + stack.quantity, 0);
  }, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(1);
  const served = await readKitchenEconomy(page);
  expect(served.coins).toBe(afterPurchase.coins);
  expect(served.physical?.kitchenV1?.session).toBeNull();
  expect(served.physical?.kitchenV1?.counts['home:tomato_egg']).toBe(1);
  expect(served.physical?.hands.twoHandTool).toBeNull();
  const table = page.locator('[data-home-prop="dining"]');
  const portions = table.locator('[data-table-portion]');
  await expect(portions).toHaveCount(1);
  await expect(page.locator('[data-kitchen-view="dining"],.kitchen66-overlay')).toHaveCount(0);
  await expect(portions.locator('[data-k66-dish-subject="tomato-egg"]')).toBeVisible();
  await expect(table.locator('[data-table-count]')).toHaveText('×1');
  await expect(table).toHaveAccessibleName('Dining Table · 1 serving · 高餐桌，共 1 份');
  await page.screenshot({ path: info.outputPath('served-table.png'), scale: 'css' });
  await tapKitchenControl(page, '[data-home-prop="dining"]');
  if (await tableMenu.count()) await tableMenu.first().tap();
  await page.locator('[data-meal-plate]').tap({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
  await page.locator('[data-meal-action="eat"]').tap({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
  await expect(portions).toHaveCount(0, { timeout: scaledTimeout('SAVE_CLOUD') });
  await expect(table.locator('[data-table-empty]')).toHaveCount(1);
  await expect(table.locator('[data-table-count]')).toHaveCount(0);
  await expect(table).toHaveAccessibleName('Dining Table 高餐桌');
  await expect(page.locator('[data-meal-plate]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-kitchen-view="dining"]')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('cleared-table.png'), scale: 'css' });
  const afterMeal = await readKitchenEconomy(page);
  expect(afterMeal.physical?.stacks.some(stack => stack.sku === 'tomato_egg'
    && stack.location.kind === 'home_container' && stack.location.containerId === 'dining_table')).toBe(false);
  expect(afterMeal.coins).toBe(afterPurchase.coins);
});
