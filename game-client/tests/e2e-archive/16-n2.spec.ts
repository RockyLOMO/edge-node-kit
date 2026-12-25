import { closeAllDialogs, createCharacter, dismissGuide, expect, expectHealthyPage, gotoScene, openApp, readSave, saveUntil, skillsOf, test, unlocksOf } from '../e2e/helpers';
import { routeNeighbors } from '../../src/core/playActivities';

test.use({ viewport: { width: 820, height: 1180 }, hasTouch: true });

test('N2 触控路线、送玩具、拼图、寻宝和花束规律', async ({ page }, info) => {
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  const screenshot = async (name: string) => {
    await expectHealthyPage(page);
    await page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' });
  };

  await page.getByRole('button', { name: /^照顾小伙伴/ }).tap();
  await page.getByRole('button', { name: /陪小伙伴玩/ }).tap();
  const pet = page.getByRole('dialog', { name: /Play with Your Pet/ });
  await pet.getByRole('button', { name: /第 1 张卡/ }).tap();
  await pet.getByRole('button', { name: /第 2 张卡/ }).tap();
  await expect(pet.getByRole('status')).toBeVisible();
  await pet.getByRole('button', { name: /走路线/ }).tap();
  const path = pet.locator('.pet-play-path button');
  const blocked = new Set(await path.evaluateAll((tiles) => tiles.flatMap((tile, i) => tile.querySelector('svg') && i !== 0 && i !== 15 ? [i] : [])));
  const paths = new Map<number, number[]>([[0, []]]);
  for (const [cell, steps] of paths) for (const next of routeNeighbors(cell)) if (!blocked.has(next) && !paths.has(next)) paths.set(next, [...steps, next]);
  expect(paths.has(15)).toBeTruthy();
  for (const step of paths.get(15)!) await path.nth(step).tap();
  await expect(pet.getByRole('status')).toContainText('完成啦');
  await saveUntil(page, (s) => ((s.pet?.firstActions ?? []) as string[]).includes('play'));
  await closeAllDialogs(page);

  await page.getByRole('button', { name: /^照顾小伙伴/ }).tap();
  await page.getByRole('button', { name: /陪小伙伴玩/ }).tap();
  const coins = (await readSave(page))!.inventory?.coins;
  await pet.getByRole('button', { name: /送玩具/ }).tap();
  const wanted = (await pet.getByText(/可以把/).innerText()).match(/可以把(.+)给我吗/)![1];
  await pet.getByRole('button', { name: new RegExp(wanted) }).tap();
  await expect(pet.getByRole('status')).toContainText('完成啦');
  await screenshot('ipad-pet-give');
  expect((await readSave(page))!.inventory?.coins).toBe(coins);
  await pet.getByRole('button', { name: /找配对/ }).tap();
  const card = (index: number) => pet.getByRole('button', { name: new RegExp(`^Card ${index} `) });
  const matched = new Set<number>();
  for (let first = 1; first < 6; first++) {
    if (matched.has(first)) continue;
    for (let second = first + 1; second <= 6; second++) {
      if (matched.has(second)) continue;
      await card(first).tap();
      await card(second).tap();
      if ((await pet.getByRole('status').innerText()).includes('再试一次')) await pet.getByRole('button', { name: /翻回去/ }).tap();
      else { matched.add(first); matched.add(second); break; }
    }
  }
  await expect(pet.getByRole('status')).toContainText('完成啦');
  await screenshot('ipad-pet-pairs');
  await closeAllDialogs(page);

  await gotoScene(page, 'town');
  await page.locator('[data-npc="mimi"]').tap();
  await page.getByRole('button', { name: /魔法拼图/ }).tap();
  const puzzle = page.getByRole('dialog', { name: /Magic Puzzle/ });
  await puzzle.getByRole('button', { name: /查看参考/ }).tap();
  const board = puzzle.locator('.magic-puzzle-board');
  expect(await board.locator('[data-piece]').evaluateAll((pieces) => pieces.map((piece) => piece.getAttribute('data-piece')))).not.toEqual(['0', '1', '2', '3']);
  await screenshot('ipad-puzzle');
  for (let index = 0; index < 4; index++) {
    const slot = board.locator('button').nth(index);
    if ((await slot.getAttribute('data-piece')) === String(index)) continue;
    await slot.tap();
    await board.locator(`[data-piece="${index}"]`).tap();
  }
  await expect(puzzle.getByRole('status')).toContainText('拼好啦');
  await puzzle.getByRole('button', { name: /寻宝/ }).tap();
  for (let index = 0; index < 2; index++) {
    const asked = (await puzzle.getByText(/^找一找/).innerText()).replace(/^找一找|。$/g, '');
    await puzzle.getByRole('button', { name: new RegExp(asked) }).tap();
  }
  await expect(puzzle.getByRole('status')).toContainText('找齐宝物');
  await closeAllDialogs(page);

  await gotoScene(page, 'salon');
  await expect(page.locator('.salon')).toBeVisible();
  await gotoScene(page, 'bakery');
  await saveUntil(page, (s) => unlocksOf(s).includes('garden'));
  await gotoScene(page, 'garden');
  const before = (await readSave(page))!.garden;
  await page.getByRole('tab', { name: /花束包装台/ }).tap();
  await page.getByRole('button', { name: /彩虹规律花束/ }).tap();
  const bouquet = page.getByRole('dialog', { name: /Rainbow Bouquet/ });
  await bouquet.getByRole('button', { name: /三星/ }).tap();
  const cues = await bouquet.getByRole('group', { name: /规律示范/ }).locator('svg').evaluateAll((flowers) => flowers.map((f) => f.getAttribute('aria-label')!));
  const places = bouquet.getByRole('group', { name: /花束/ }).getByRole('button');
  for (let index = 0; index < 6; index++) {
    await bouquet.getByRole('group', { name: /选花/ }).getByRole('button', { name: new RegExp(cues[index % 3]) }).tap();
    await places.nth(index).tap();
  }
  await places.first().tap();
  await expect(bouquet.getByRole('button', { name: /包好花束/ })).toBeDisabled();
  await bouquet.getByRole('group', { name: /选花/ }).getByRole('button', { name: new RegExp(cues[0]) }).tap();
  await places.first().tap();
  await bouquet.getByRole('button', { name: /包好花束/ }).tap();
  await expect(bouquet.getByRole('status')).toContainText('花束做好啦');
  await screenshot('ipad-bouquet');
  expect((await saveUntil(page, (s) => skillsOf(s)['math.pattern']?.independent === 1)).garden).toEqual(before);
  await closeAllDialogs(page);
  await page.getByRole('button', { name: /茶会时间/ }).tap();
  const clock = page.getByRole('dialog', { name: /Tea Time/ });
  await clock.getByRole('button', { name: /三星/ }).tap();
  const time = (await clock.getByText(/^哪张钟面/).innerText()).match(/\d{1,2}:\d{2}/)![0];
  await clock.locator(`button[data-time]:not([data-time="${time}"])`).first().tap();
  await expect(clock.getByRole('status')).toContainText('再看一看');
  await clock.locator(`button[data-time="${time}"]`).tap();
  await expect(clock.getByRole('status')).toContainText('到茶会时间');
  await saveUntil(page, (s) => skillsOf(s)['math.time']?.hinted === 1);
  await screenshot('ipad-tea-clock');
});
