import { closeAllDialogs, coinsOf, createCharacter, dismissGuide, expect, expectClip, expectHealthyPage, gotoScene, lastClipAfter, openApp, readSave, saveUntil, test } from '../e2e/helpers';

test('桌面地图可进英语屋，米米兔拼图任务可重载并只奖励一次 @frozen-device', async ({ page }, info) => {
  await page.setViewportSize({ width: 1366, height: 650 });
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await gotoScene(page, 'town');
  const map = page.locator('.town-canvas');
  await expect(map.locator('[data-scene]')).toHaveCount(12);
  await expect(map.locator('[data-npc]')).toHaveCount(5);
  await expect(page.locator('.hud-title > svg')).toBeVisible();
  expect(await map.evaluate((svg) => {
    const buildings = [...svg.querySelectorAll('.bld')];
    return [...svg.querySelectorAll('.town-resident')].flatMap((node) => {
      const resident = node.getBoundingClientRect();
      return buildings.filter((building) => {
        const box = building.getBoundingClientRect();
        return box.left < resident.right && resident.left < box.right && box.top < resident.bottom && resident.top < box.bottom;
      }).map((building) => `${node.getAttribute('data-npc')} / ${building.getAttribute('data-scene')}`);
    });
  })).toEqual([]);
  expect(await map.evaluate((svg) => [...svg.querySelectorAll('.town-resident')].every((resident) => {
    const circle = resident.querySelector('circle')!.getBoundingClientRect();
    const hit = document.elementFromPoint(circle.x + circle.width / 2, circle.y + circle.height / 2);
    return hit?.closest('.town-resident') === resident;
  }))).toBe(true);
  const bounds = (await map.boundingBox())!;
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(651);
  await page.screenshot({ path: info.outputPath('town-1366x650.png'), animations: 'disabled' });
  await map.locator('[data-scene="english"]').click();
  await expect(page.locator('.english-room')).toBeVisible();
  await page.screenshot({ path: info.outputPath('english-1366x650.png'), animations: 'disabled' });
  await gotoScene(page, 'town');
  const mimi = map.locator('[data-npc="mimi"]');
  await mimi.click();
  const story = page.getByRole('dialog', { name: /Mimi/ });
  await expect(story).toContainText('My magic picture fell apart.');
  await page.screenshot({ path: info.outputPath('mimi-dialogue.png'), animations: 'disabled' });
  await story.getByRole('button', { name: /Help Mimi/ }).click();
  const puzzle = page.getByRole('dialog', { name: /Magic Puzzle/ });
  const pieces = puzzle.locator('[data-piece]');
  const values = () => pieces.evaluateAll((nodes) => nodes.map((node) => Number(node.getAttribute('data-piece'))));
  await expect(pieces).toHaveCount(4);
  const original = await values();
  await page.screenshot({ path: info.outputPath('magic-puzzle.png'), animations: 'disabled' });
  await page.reload();
  await mimi.click();
  await story.getByRole('button', { name: /Continue Puzzle/ }).click();
  const coins = coinsOf((await readSave(page))!);
  expect(await values()).toEqual(original);
  for (let index = 0; index < 4; index++) {
    const slot = pieces.nth(index);
    if ((await slot.getAttribute('data-piece')) === String(index)) continue;
    await slot.click();
    await puzzle.locator(`[data-piece="${index}"]`).click();
  }
  const finished = await saveUntil(page, (save) => Boolean((save.progress?.storyFlags as Record<string, boolean>)?.['done:challenge_stage_puzzle']));
  expect(coinsOf(finished) - coins).toBeGreaterThanOrEqual(5);
  await expect(puzzle.getByRole('status')).toContainText('Puzzle complete!');
  await closeAllDialogs(page);
  await mimi.click();
  await expect(story).toContainText('Thank you for fixing my picture!');
  expect(coinsOf((await readSave(page))!)).toBe(coinsOf(finished));
  await expectHealthyPage(page);
});

test('小猫的物件可拖进图形容器，找物可在场景里听指令并选物', async ({ page }, info) => {
  await page.addInitScript(() => {
    const speak = speechSynthesis.speak.bind(speechSynthesis);
    speechSynthesis.speak = (utterance) => {
      document.documentElement.dataset.lastUtterance = utterance.text;
      speak(utterance);
    };
  });
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await gotoScene(page, 'town');
  await page.locator('[data-npc="kitty"]').click();
  await page.getByRole('button', { name: /一起玩/ }).click();
  const toy = page.getByRole('dialog', { name: /Toy Sorting/ });
  await toy.getByRole('button', { name: /小熊玩偶/ }).dragTo(toy.locator('.sort-boxes section').first());
  await expect(toy.locator('.sort-boxes .sorted', { hasText: '小熊玩偶' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('toy-sorting.png'), animations: 'disabled' });
  await toy.getByRole('button', { name: '关闭' }).click();
  await page.locator('[data-npc="kitty"]').click();
  const firstLine = await lastClipAfter(page, () => page.getByRole('button', { name: /场景找物/ }).click());
  expect(firstLine, '打开找物时读的是「Find the …」').toMatch(/^voice\.[a-z-]+\.find-the-/);
  const finding = page.getByRole('dialog', { name: /Find Objects/ });
  // 43 号 H13：房间里固定多放一把云朵椅和一条红裙子（「Find the object behind the chair」「Find the red item」要有真实唯一的答案）
  await expect(finding.locator('.find-room button')).toHaveCount(11);
  await expectClip(page, 'Find two plants.', () => finding.getByRole('button', { name: /三星/ }).click());
  await finding.getByRole('button', { name: /Teddy Bear/ }).click();
  const retry = page.getByRole('dialog', { name: /Try Again/ });
  await expect(retry).toContainText('再仔细找一找');
  await page.screenshot({ path: info.outputPath('find-retry.png'), animations: 'disabled' });
  await retry.getByRole('button', { name: /知道啦/ }).click();
  await finding.getByRole('button', { name: /Flower \/ 花朵/ }).click();
  await finding.getByRole('button', { name: /Plant \/ 盆栽/ }).click();
  const success = page.getByRole('dialog', { name: /Well Done/ });
  await expect(success).toContainText('找到啦');
  await page.screenshot({ path: info.outputPath('find-room.png'), animations: 'disabled' });
  await success.getByRole('button', { name: /知道啦/ }).click();
  await expectClip(page, 'Find two plants.', () => finding.getByRole('button', { name: /下一轮/ }).click());
  await expectHealthyPage(page);
});
