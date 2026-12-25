import { closeAllDialogs, cookDish, createCharacter, dismissGuide, expect, expectClip, expectHealthyPage, gotoScene, openApp, readSave, saveUntil, skillsOf, test } from '../e2e/helpers';

test('N1 分餐、搭配记忆、整理与找物用真实物件完成，原存档保留', async ({ page }, info) => {
  await page.addInitScript(() => {
    const speak = speechSynthesis.speak.bind(speechSynthesis);
    speechSynthesis.speak = (utterance) => {
      document.documentElement.dataset.lastUtterance = `${utterance.lang}:${utterance.text}`;
      speak(utterance);
    };
  });
  await page.setViewportSize({ width: 820, height: 1180 });
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  const screenshot = async (name: string) => {
    await expectHealthyPage(page);
    await page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' });
  };

  await page.getByRole('button', { name: /整理玩具/ }).click();
  const sorting = page.getByRole('dialog', { name: /Toy Sorting/ });
  await sorting.getByRole('button', { name: /自由玩/ }).click();
  await sorting.getByRole('button', { name: /小熊玩偶/ }).click();
  await sorting.getByRole('button', { name: /放这里/ }).first().click();
  await expect(sorting.locator('.play-card').first().getByRole('button', { name: /小熊玩偶/ })).toBeVisible();
  await sorting.getByRole('button', { name: /确认/ }).click();
  await expect(page.getByRole('dialog', { name: /Well Done/ })).toContainText('整理好啦');
  await closeAllDialogs(page);
  await page.getByRole('button', { name: /场景找物/ }).click();
  const finding = page.getByRole('dialog', { name: /Find Objects/ });
  const showWords = finding.getByRole('button', { name: /看文字/ });
  if (await showWords.isVisible()) await showWords.click();
  const wanted = (await finding.locator('p .bilingual-label [lang="en"]').first().innerText()).replace(/^Find the /, '').replace(/.$/, '');
  await finding.getByRole('button', { name: new RegExp(wanted + ' ', 'i') }).click();
  await expect(page.getByRole('dialog', { name: /Well Done/ })).toContainText('找到啦');
  await screenshot('ipad-find');
  await closeAllDialogs(page);

  await gotoScene(page, 'salon');
  const beforeMemory = (await readSave(page))!.profile?.outfit;
  await page.getByRole('button', { name: /搭配记忆/ }).click();
  const memory = page.getByRole('dialog', { name: /Outfit Memory/ });
  await expect(memory.locator('.memory-preview')).toHaveAttribute('data-phase', 'reference');
  await memory.getByRole('button', { name: /我记好啦/ }).click();
  await memory.getByRole('button', { name: /确认搭配/ }).click();
  await expect(memory.getByRole('status')).toContainText('再换一件');
  await memory.getByRole('button', { name: /再看一眼/ }).click();
  await expect(memory.locator('.memory-preview')).toHaveAttribute('data-phase', 'reference');
  await memory.getByRole('button', { name: /我记好啦/ }).click();
  await memory.locator('.memory-item').first().click();
  await expect(memory.locator('.memory-item').first()).toHaveAttribute('aria-pressed', 'true');
  await screenshot('ipad-memory');
  const beforePresets = ((await readSave(page))!.inventory?.presets as unknown[]).length;
  await memory.getByRole('button', { name: /自由玩/ }).click();
  await memory.locator('.memory-item').first().click();
  await memory.getByRole('button', { name: /保存搭配/ }).click();
  await saveUntil(page, (s) => (s.inventory?.presets as unknown[]).length === beforePresets + 1);
  await closeAllDialogs(page);
  expect((await readSave(page))!.profile?.outfit).toEqual(beforeMemory);

  await gotoScene(page, 'bakery');
  await page.getByRole('tab', { name: /自由厨房/ }).click();
  await page.locator('.recipe-tile', { hasText: '星星吐司' }).click();
  await cookDish(page);
  await saveUntil(page, (s) => (s.inventory?.recipes as string[]).includes('toast'));
  await closeAllDialogs(page);
  const beforeShare = (await readSave(page))!.inventory;
  await page.getByRole('button', { name: /朋友分餐/ }).click();
  const sharing = page.getByRole('dialog', { name: /Share with Friends/ });
  await sharing.getByRole('button', { name: /一星/ }).click();
  const plates = sharing.locator('.play-card');
  await expectClip(page, 'One for Mimi.', () => plates.first().getByRole('button', { name: /分一份/ }).click());
  await sharing.getByRole('button', { name: /确认/ }).click();
  await expect(sharing.getByRole('status')).toContainText('再数数');
  await expectClip(page, 'Take one back.', () => plates.first().getByRole('button', { name: /取回一份/ }).click());
  await expect(sharing.locator('.play-tray')).toHaveAttribute('data-left', '4');
  for (const plate of await plates.all()) {
    await plate.getByRole('button', { name: /分一份/ }).click();
    await plate.getByRole('button', { name: /分一份/ }).click();
  }
  await sharing.getByRole('button', { name: /确认/ }).click();
  await expect(sharing.getByRole('status')).toContainText('谢谢你分享');
  await expect(sharing.getByRole('button', { name: /确认/ })).toBeDisabled();
  await screenshot('ipad-sharing');
  await sharing.getByRole('button', { name: /数一数盘子/ }).click();
  const maths = page.getByRole('dialog', { name: /Count the Plates/ });
  const mathPlates = maths.locator('.play-card');
  const counts = async () => Promise.all([0, 1].map(async (i) => Number(await mathPlates.nth(i).getAttribute('data-count'))));
  const [left, right] = await counts();
  await maths.getByRole('button', { name: left > right ? /左边多/ : left === right ? /一样多/ : /右边多/ }).click();
  await expect(maths.getByRole('status')).toContainText('答对啦');
  await maths.getByRole('button', { name: /减一减/ }).click();
  const [initial] = await counts();
  const countToShare = Number((await maths.getByText(/分走 \d+ 份/).innerText()).match(/\d+/)?.[0]);
  while ((await counts())[1] < countToShare) {
    const giveOne = maths.getByRole('button', { name: 'Give one / 分走一份' }).first();
    if (await giveOne.count()) await giveOne.click();
    else if (countToShare === 10) await maths.getByRole('button', { name: 'Give ten / 分走十份' }).click();
    else await maths.getByRole('button', { name: /拆开十份/ }).click();
  }
  await maths.getByRole('button', { name: new RegExp(`^${initial - countToShare} `) }).click();
  await expect(maths.getByRole('status')).toContainText('答对啦');
  await screenshot('ipad-take-away');
  const practiced = await saveUntil(page, (s) => skillsOf(s)['math.sub']?.independent === 1 && skillsOf(s)['math.compare']?.independent === 1);
  expect(practiced.inventory).toEqual(beforeShare);
});
