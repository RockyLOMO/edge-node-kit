import { closeAllDialogs, createCharacter, dismissGuide, expect, expectHealthyPage, openApp, readSave, test } from './helpers';

test('桌面五个尺寸同时显示 HUD、房间、核心动作，目录在场景上分页 @frozen-device', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);

  for (const [width, height] of [[1280, 600], [1366, 650], [1366, 768], [1600, 900], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    const boxes = await Promise.all(['.top-hud', '.room-canvas', '.room-bar .tab-bar', '.room-tray button'].map((selector) => page.locator(selector).first().boundingBox()));
    for (const box of boxes) {
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
      expect(box!.y + box!.height).toBeLessThanOrEqual(height + 1);
    }
    expect(boxes[1]!.width / boxes[1]!.height).toBeCloseTo(400 / 360, 1);
    expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath(`home-${width}x${height}.png`), animations: 'disabled' });
  }

  await page.setViewportSize({ width: 1280, height: 600 });
  await page.getByRole('button', { name: /^照顾小伙伴/ }).click();
  const pet = page.getByRole('dialog', { name: '我的小伙伴' });
  await expect(pet.locator('.pet-svg')).toHaveAttribute('data-expression', 'awake');
  await pet.getByRole('button', { name: /陪小伙伴玩/ }).hover();
  expect(await pet.locator('.modal-body').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath('pet-awake.png'), animations: 'disabled' });
  await pet.getByRole('button', { name: /喂食/ }).click();
  await expect(page.getByText('它看起来很开心！', { exact: true })).toBeAttached();
  await closeAllDialogs(page);
  await page.getByRole('button', { name: /^照顾小伙伴/ }).click();
  await pet.getByRole('button', { name: /喂食/ }).click();
  await expect(pet.locator('.pet-stage')).toHaveAttribute('data-action', 'feed');
  await expect(pet.locator('.pet-svg')).toHaveAttribute('data-expression', 'happy');
  expect(await pet.locator('.pet-svg').evaluate((el) => (el as SVGSVGElement).getBBox().y)).toBeGreaterThan(0);
  await page.screenshot({ path: info.outputPath('pet-feed.png') });
  await closeAllDialogs(page);
  await page.getByRole('tab', { name: /摆家具/ }).click();
  await page.getByRole('button', { name: /打开家具目录/ }).click();
  const catalogue = page.getByRole('dialog', { name: '家具目录' });
  await catalogue.getByRole('button', { name: /全部家具/ }).click();
  await expect(catalogue.locator('.furn-tile')).toHaveCount(8);
  await catalogue.getByRole('button', { name: /下一页/ }).click();
  await expect(catalogue.getByRole('status')).toHaveText('2 / 7');
  await page.screenshot({ path: info.outputPath('furniture.png'), animations: 'disabled' });
  const before = await readSave(page);
  await catalogue.getByRole('button', { name: /待购买/ }).click();
  await catalogue.locator('.furn-tile').first().click();
  const preview = catalogue.getByRole('complementary', { name: '家具预览' });
  await expect(preview.locator('svg')).toBeVisible();
  expect(await catalogue.locator('.modal-body').evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath('furniture-preview.png'), animations: 'disabled' });
  await preview.getByRole('button', { name: /试摆/ }).click();
  await expect(catalogue).toBeHidden();
  await expect(page.locator('.room-overlay > rect')).toBeVisible();
  await page.getByRole('button', { name: /取消/ }).click();
  expect((await readSave(page))!.inventory).toEqual(before!.inventory);
  expect((await readSave(page))!.rooms).toEqual(before!.rooms);
  await page.getByRole('tab', { name: /房间/ }).click();
  const saveLayout = page.getByRole('button', { name: /保存现在的摆法/ });
  expect(await saveLayout.evaluate((button) => {
    const box = button.getBoundingClientRect();
    return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('button') === button;
  })).toBe(true);
  await page.screenshot({ path: info.outputPath('room-tools.png'), animations: 'disabled' });
  await expectHealthyPage(page);
});
