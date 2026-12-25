import { SORT_THINGS } from '../../src/core/playActivities';
import { closeAllDialogs, createCharacter, dismissGuide, expect, expectHealthyPage, openApp, readSave, saveUntil, test } from '../e2e/helpers';

test('从原心愿板挑战整理，摆错留在原位，完成后只发一次奖励', async ({ page }, info) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await page.getByRole('button', { name: '心愿板' }).click();
  const offer = page.locator('.wish-card', { hasText: '整理玩具挑战' });
  await offer.getByRole('button', { name: /开始挑战/ }).click();
  await saveUntil(page, (s) => s.quests.some((q) => q.templateId === 'challenge_p2_tidy'));
  const before = Number((await readSave(page))!.inventory?.coins);
  await page.getByRole('button', { name: /整理玩具/ }).click();
  const sorting = page.getByRole('dialog', { name: /Toy Sorting/ });
  await sorting.getByRole('button', { name: /心愿挑战/ }).click();
  const boxes = sorting.locator('.play-card');
  const teddy = sorting.getByRole('button', { name: /小熊玩偶/ });
  await teddy.click();
  await boxes.nth(2).getByRole('button', { name: /放这里/ }).click();
  const retry = page.getByRole('dialog', { name: /Try Again/ });
  await expect(retry).toContainText('试试放到别的地方');
  await retry.getByRole('button', { name: /知道啦/ }).click();
  await expect(sorting.locator('.play-tray').getByRole('button', { name: /小熊玩偶/ })).toBeVisible();
  await expect(sorting.getByRole('button', { name: /确认/ })).toBeDisabled();
  for (const item of SORT_THINGS) {
    await sorting.getByRole('button', { name: new RegExp(item.zh) }).click();
    await boxes.nth(item.kind).getByRole('button', { name: /放这里/ }).click();
  }
  await sorting.getByRole('button', { name: /确认/ }).click();
  const paid = await saveUntil(page, (s) => (s.progress?.metrics as Record<string, number>)['activity.sorting'] === 1);
  expect(Number(paid.inventory?.coins) - before).toBeGreaterThanOrEqual(5);
  const reward = page.getByRole('dialog', { name: /完成：整理玩具挑战/ });
  await expect(reward).toBeVisible();
  await reward.getByRole('button', { name: '关闭' }).click();
  await expect(sorting.getByRole('button', { name: /确认/ })).toBeDisabled();
  await expectHealthyPage(page);
  await page.screenshot({ path: info.outputPath('ipad-activity-challenge.png'), animations: 'disabled' });
  await closeAllDialogs(page);
  await page.reload();
  expect((await saveUntil(page, (s) => Number(s.inventory?.coins) === Number(paid.inventory?.coins))).progress?.metrics).toMatchObject({ 'activity.sorting': 1 });
});
