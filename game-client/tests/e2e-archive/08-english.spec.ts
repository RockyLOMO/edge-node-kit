import { content, createCharacter, dismissGuide, expect, expectHealthyPage, expectNoHorizontalScroll, gotoScene, lastClipAfter, openApp, saveUntil, skillsOf, test } from '../e2e/helpers';

test('小镇英语屋：从听音到选图、跟读，保存提示后完成的记录', async ({ page }) => {
  await openApp(page);
  await createCharacter(page, { nickname: '小莓' });
  await dismissGuide(page);
  await gotoScene(page, 'town');
  await page.getByRole('button', { name: /星光英语屋/ }).click();

  const board = page.getByRole('region', { name: '英语练习' });
  await expect(board.locator('.english-question [lang="zh-CN"]')).toHaveText('听完再选一选');
  await expect(board.getByRole('button', { name: /听题目/ })).toBeEnabled();
  await board.getByRole('button', { name: '看英文' }).click();
  const shown = await board.locator('.english-question [lang="en"]').innerText();
  const word = content.raw.skills.words.find((entry) => entry.en === shown)!;
  const wrong = board.locator('.english-option').filter({ visible: true }).and(board.getByRole('button', { name: new RegExp(`^(?!${word.zh}$)`) })).first();
  await wrong.click();
  await expect(board.getByRole('status')).toContainText('再试一次');
  await board.getByRole('button', { name: word.zh, exact: true }).click();
  await expect(board.locator('.english-question [lang="en"]')).toContainText(shown);
  await expect(board.getByRole('button', { name: /听示范/ })).toBeVisible();
  const saved = await saveUntil(page, (save) => skillsOf(save)[`en.word.${word.id}`]?.hinted === 1);
  expect(skillsOf(saved)[`en.word.${word.id}`]).toEqual({ hinted: 1, independent: 0, skipped: 0 });
  expect(await lastClipAfter(page, () => board.getByRole('button', { name: '下一题' }).click())).toMatch(/^voice\./);
  await expect(board.locator('.english-progress')).toHaveText('2 / 4');
  await page.getByRole('button', { name: /礼貌对话/ }).click();
  await expect(board.locator('.english-progress')).toHaveText('1 / 4');
  await expect(board.locator('.english-option [lang="en"]')).toHaveCount(3);
  await expectNoHorizontalScroll(page);
  await expectHealthyPage(page);
  await page.reload();
  await expect(board).toBeVisible();
});
