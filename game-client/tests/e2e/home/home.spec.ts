import { closeAllDialogs, expect, goHomeZone, reloadAndContinue, readEconomy, test } from '../helpers';
import { openScene, whenIdle, whenSettled, wearStarterBackpack } from '../domains/fixture';

test('玄关实体背包装备和居民手册，刷新后保留装备 @home', async ({ page }) => {
  await openScene(page);
  await goHomeZone(page, 'entryway');
  await wearStarterBackpack(page);
  await whenIdle(page);
  const bookProp = page.locator('[data-home-prop="town_guide_book"]');
  await whenSettled(bookProp);
  await bookProp.click({ force: true });
  const book = page.locator('[data-town-guide-book="true"]');
  await expect(book).toBeVisible();
  await book.locator('[data-tgb-tab="shopping"]').tap();
  await expect(book.locator('[data-tgb-chapter="shopping"]')).toBeVisible();
  await closeAllDialogs(page);

  await reloadAndContinue(page, '.room-editor.is-live-home');
  await page.locator('[data-open-bags="true"]').tap();
  const bags = page.locator('[data-my-bags-panel="true"]');
  await expect(bags).toContainText(/Backpack|双肩包/);
  await expect(bags).not.toContainText('Bags at Home Rack');
  expect((await readEconomy(page)).physical).toMatchObject({ backBagId: 'bag_starter_backpack' });
});
