import type { Page, TestInfo } from '@playwright/test';
import {
  answerCashier, closeAllDialogs, coinsOf, cookDish, cookWholeOrder, createCharacter, expect,
  expectHealthyPage, gotoScene, openApp, outfitOf, ownedFurnitureOf, ownedItemsOf, playIntroStory,
  readSave, reloadAndContinue, roomOfSave, saveUntil, test,
} from '../e2e/helpers';

async function screenshot(page: Page, info: TestInfo, name: string): Promise<void> {
  await expectHealthyPage(page);
  await page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' });
}

test('原版纵向试玩：试穿购买、摆放开灯、采摘与自由厨房均可保存', async ({ page }, info) => {
  await openApp(page);
  await createCharacter(page, { nickname: '小莓' });
  await playIntroStory(page, 'cook');
  await cookWholeOrder(page);
  await page.getByRole('button', { name: /算一算账/ }).click();
  await answerCashier(page);
  await page.getByRole('button', { name: /继续故事：挑一件心爱的小物/ }).click();
  await expect(page.locator('.shop')).toBeVisible();

  const buy = async (pattern: RegExp, screenshotName?: string) => {
    const before = (await readSave(page))!;
    await page.getByRole('button', { name: pattern }).click();
    const preview = page.getByRole('dialog');
    if (screenshotName) await screenshot(page, info, screenshotName);
    expect(coinsOf((await readSave(page))!)).toBe(coinsOf(before));
    await preview.getByRole('button', { name: /买下/ }).click();
    await expect(preview).toBeHidden();
  };
  await buy(/^小熊背带裙，/, 'ipad-wardrobe');
  await page.getByRole('tab', { name: /家具/ }).click();
  await buy(/^贝壳灯，/);
  await gotoScene(page, 'home');
  await page.getByRole('tab', { name: /摆家具/ }).click();
  await page.getByRole('button', { name: /打开家具目录/ }).click();
  await page.getByRole('button', { name: '拿起贝壳灯' }).click();
  await page.getByRole('button', { name: /放下$/ }).click();
  const withLamp = await saveUntil(page, (save) => roomOfSave(save, 'home').furniture.some((p) => p.furnitureId === 'shell_lamp'));
  const lamp = ownedFurnitureOf(withLamp).find((f) => f.furnitureId === 'shell_lamp')!;
  await page.getByRole('tab', { name: /互动/ }).click();
  await page.locator('.furn[data-id="' + lamp.instanceId + '"]').click();
  await saveUntil(page, (save) => roomOfSave(save, 'home').furniture.some((p) => p.instanceId === lamp.instanceId && Boolean(p.state.on)));

  await gotoScene(page, 'salon');
  await page.locator('button', { hasText: '小熊背带裙' }).click();
  await saveUntil(page, (save) => outfitOf(save).dress === 'dress_bear_pinafore');
  await gotoScene(page, 'bakery');
  await page.getByRole('tab', { name: /自由厨房/ }).click();
  await page.locator('.recipe-tile', { hasText: '星星吐司' }).click();
  const preCook = (await readSave(page))!;
  await expect(page.locator('.kitchen')).not.toContainText('搅拌均匀');
  await cookDish(page);
  await expect(page.getByText('星星吐司做好啦！')).toBeVisible();
  expect(coinsOf((await readSave(page))!)).toBe(coinsOf(preCook));
  await saveUntil(page, (s) => (s.inventory?.recipes as string[]).includes('toast'));
  await closeAllDialogs(page);
  await page.getByRole('button', { name: /存进我的食谱册/ }).click();
  await saveUntil(page, (s) => (s.inventory?.customRecipes as { recipe: string }[]).some((r) => r.recipe === 'toast'));
  await closeAllDialogs(page);
  await page.setViewportSize({ width: 820, height: 1180 });
  await screenshot(page, info, 'ipad-recipes');
  await page.locator('.order-done').scrollIntoViewIfNeeded();
  await screenshot(page, info, 'ipad-toast');

  await gotoScene(page, 'garden');
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.getByRole('button', { name: /^白雏菊的种子/ }).click();
  const plot = page.locator('.plot-tile[data-plot="0"]');
  for (const action of [/该浇水/, /该晒太阳/, /快来采摘/]) {
    await plot.click();
    await expect(plot).toHaveAccessibleName(action);
  }
  await screenshot(page, info, 'ipad-garden');
  await plot.click();
  await saveUntil(page, (s) => (s.garden?.flowers as Record<string, number>).daisy === 2);
  await reloadAndContinue(page, '.garden');
  const refreshed = (await readSave(page))!;
  expect(ownedItemsOf(refreshed)).toContain('dress_bear_pinafore');
  expect(outfitOf(refreshed).dress).toBe('dress_bear_pinafore');
  expect((refreshed.garden?.flowers as Record<string, number>).daisy).toBe(2);
  expect(roomOfSave(refreshed, 'home').furniture).toContainEqual(expect.objectContaining({ instanceId: lamp.instanceId }));
});


test('新主题、服饰目录、免烤水果拼盘、花束订单与拍照都用原版入口', async ({ page }, info) => {
  await openApp(page);
  await createCharacter(page, { nickname: '糖果小厨' });
  await playIntroStory(page, 'cook');
  await cookWholeOrder(page);
  await page.getByRole('button', { name: /算一算账/ }).click();
  await answerCashier(page);
  await page.getByRole('button', { name: /继续故事：挑一件心爱的小物/ }).click();
  await page.getByRole('tab', { name: /发型/ }).click();
  await expect(page.getByRole('button', { name: /^侧马尾，/ }).getByRole('img', { name: '侧马尾' })).toBeVisible();
  await page.getByRole('tab', { name: /房间主题/ }).click();
  const themeTile = page.getByRole('button', { name: /^糖果乐园，/ });
  await themeTile.click();
  const preview = page.getByRole('dialog', { name: '房间主题预览' });
  await screenshot(page, info, '360-theme-preview');
  await preview.getByRole('button', { name: /买下/ }).click();
  await expect(preview).toBeHidden();
  await themeTile.click();
  await preview.getByRole('button', { name: /应用到我的小屋/ }).click();
  await saveUntil(page, (s) => roomOfSave(s, 'home').themeId === 'candyland');

  await gotoScene(page, 'salon');
  await page.getByRole('tab', { name: /拍照/ }).click();
  const candyBackdrop = page.getByRole('button', { name: '糖果店', exact: true });
  await candyBackdrop.click();
  await expect(candyBackdrop).toHaveAttribute('aria-pressed', 'true');
  await page.locator('.photo-wrap').scrollIntoViewIfNeeded();
  await screenshot(page, info, '360-photo');
  await page.getByRole('button', { name: /咔嚓！保存到相册/ }).click();
  await saveUntil(page, (s) => s.album.some((p) => p.background === 'candy_shop' && p.hasPng));
  await closeAllDialogs(page);

  await gotoScene(page, 'bakery');
  await page.getByRole('tab', { name: /自由厨房/ }).click();
  await page.locator('.recipe-tile', { hasText: '水果拼盘' }).click();
  const kitchen = page.locator('.kitchen');
  await kitchen.getByRole('button', { name: /拿一个/ }).click();
  const addStrawberry = kitchen.getByRole('button', { name: /^加入草莓（/ });
  await addStrawberry.click();
  await kitchen.getByRole('button', { name: /拿回一颗草莓$/ }).click();
  await addStrawberry.click();
  for (const name of ['香蕉', '芒果', '苹果']) await kitchen.getByRole('button', { name: new RegExp('^加入' + name + '（') }).click();
  await expect(kitchen.getByRole('button', { name: /搅拌均匀|放进烤箱/ })).toHaveCount(0);
  await kitchen.locator('.toppings-grid').getByRole('button', { name: /星星糖/ }).click();
  await kitchen.getByRole('button', { name: /做好啦，端出去/ }).click();
  await expect(page.getByText('水果拼盘做好啦！')).toBeVisible();
  await saveUntil(page, (s) => (s.inventory?.recipes as string[]).includes('fruit_salad'));
  await closeAllDialogs(page);
  await page.getByRole('button', { name: /存进我的食谱册/ }).click();
  await saveUntil(page, (s) => (s.inventory?.customRecipes as { recipe: string; toppings: string[] }[]).some((r) => r.recipe === 'fruit_salad' && r.toppings.includes('star_candy')));
  await closeAllDialogs(page);

  await gotoScene(page, 'garden');
  await page.getByRole('button', { name: /^蓝风铃花的种子/ }).click();
  const plot = page.locator('.plot-tile[data-plot="0"]');
  for (const action of [/该浇水/, /该晒太阳/, /快来采摘/]) {
    await plot.click();
    await expect(plot).toHaveAccessibleName(action);
  }
  await plot.click();
  await saveUntil(page, (s) => (s.garden?.flowers as Record<string, number>).bluebell === 2);
  await page.getByRole('tab', { name: /花束包装台/ }).click();
  await page.getByRole('button', { name: /接一单轻松花束/ }).click();
  const plus = page.getByRole('button', { name: '放进去一朵蓝风铃花' });
  await plus.click();
  await plus.click();
  const before = (await readSave(page))!;
  await page.getByRole('button', { name: /包装送给客人/ }).click();
  const delivered = await saveUntil(page, (s) => (s.garden?.flowers as Record<string, number>).bluebell === 0);
  expect(coinsOf(delivered) - coinsOf(before)).toBeGreaterThanOrEqual(6);
  expect(coinsOf(delivered) - coinsOf(before)).toBeLessThanOrEqual(9);
});
