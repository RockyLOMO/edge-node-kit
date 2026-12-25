import type { Locator, Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { leaveHome, visitFromTown } from '../domains/portals';
import { viewFashionArea } from './fixture';
import {
  coinsOf, expect, expectClip, expectHealthyPage, expectTouchTargets, expectUniqueIds, outfitOf, ownedItemsOf,
  readSave, reloadAndContinue, saveUntil, SUB, swipeTouch, waitForViewport,
} from '../helpers';

const test = testWithClock('10:07');
async function enterMirror(page: Page) {
  await openScene(page);
  await leaveHome(page);
  await visitFromTown(page, 'boutique');
  const room = await viewFashionArea(page, ['clothes', 'gowns', 'fitting', 'beauty'], 'makeup');
  await room.locator('[data-boutique-station="makeup"]').tap();
  const mirror = page.locator('.makeup-mirror');
  await expect(mirror).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 50_000) });
  await expect(mirror).toHaveAttribute('data-tool', 'blush');
  return {
    mirror, tool: (id: string) => mirror.locator(`[data-makeup-tool="${id}"]`),
    item: (id: string) => mirror.locator(`[data-makeup-item="${id}"]`),
    zone: (id: string) => mirror.locator(`[data-makeup-zone="${id}"]`),
    action: (id: string) => mirror.locator(`[data-makeup-action="${id}"]`),
  };
}

async function center(el: Locator) {
  const b = await el.boundingBox();
  if (!b) throw new Error('Missing interactive makeup area ' + el);
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}
async function sweep(page: Page, el: Locator, span: number, opts?: Parameters<typeof swipeTouch>[4]) {
  const { x, y } = await center(el);
  await swipeTouch(page, { x: x - span / 2, y }, { x: x + span / 2, y }, 7, opts);
}

test('Z08 · 蘸色、刷两颊、旋开唇彩、闭眼上色、拍粉、揭贴、发夹和擦除实际触控，只有已有妆容可戴', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
  const { mirror, tool, item, zone, action } = await enterMirror(page);
  const before = (await readSave(page))!;
  await expect(action('wear')).toBeDisabled();
  await expectTouchTargets(page, 44, '近景工具与调色盘');
  await page.screenshot({ path: info.outputPath('70-makeup-open.png') });
  await action('hair').tap();
  await expect(mirror.locator('.makeup-status')).toContainText('Starlight Beauty Salon');
  await expectClip(page, 'Starlight Beauty Salon', () => action('listen').tap());
  await expect(mirror).toHaveAttribute('data-tool', 'blush');
  await action('find').tap();
  await expect(action('find')).toHaveAttribute('aria-pressed', 'true');
  await expect(action('wear')).toBeDisabled();
  await action('listen').tap();
  for (let i = 0; i < 3 && await action('find').getAttribute('aria-pressed') === 'true'; i++) {
    await item('blush_peach').tap();
  }
  if (await action('find').getAttribute('aria-pressed') === 'true') {
    await mirror.locator('[data-makeup-hint="true"]').tap();
  }
  await expect(action('find')).toHaveAttribute('aria-pressed', 'false');
  await item('blush_rose').tap();
  await expect(action('bag')).toBeEnabled();
  await sweep(page, zone('left'), 56, { cancel: true });
  await expect(zone('left')).toBeVisible();
  await sweep(page, zone('left'), 58, { beforeRelease: async () => {
    await expect(mirror.locator('[data-makeup-brush]')).toBeVisible();
    const grip = await center(mirror.locator('[data-k67-grip="left"]'));
    const contact = await center(mirror.locator('[data-k66-contact="left"]'));
    expect(Math.hypot(grip.x - contact.x, grip.y - contact.y)).toBeLessThanOrEqual(3);
    const tip = await mirror.locator('[data-makeup-brush]').evaluate(el => {
      const transform = (el as SVGGraphicsElement).getScreenCTM()!;
      return { x: transform.e, y: transform.f };
    });
    const spot = await center(zone('left'));
    expect(Math.hypot(tip.x - spot.x - 29, tip.y - spot.y)).toBeLessThanOrEqual(3);
    await page.screenshot({ path: info.outputPath('70-makeup-brush.png') });
  } });
  await expect(zone('left')).toHaveCount(0);
  await expect(zone('right')).toBeVisible();
  await sweep(page, zone('right'), 52);
  await expect(mirror).toHaveAttribute('data-complete', 'true');
  await expect(action('wear')).toBeDisabled();
  await action('compare').tap();
  await expect(mirror).toHaveAttribute('data-preview', 'false');
  await action('compare').tap();
  await tool('lips').tap();
  await item('lips_berry').tap();
  const cap = await center(zone('cap'));
  await swipeTouch(page, { x: cap.x + 40, y: cap.y }, { x: cap.x, y: cap.y + 40 }, 7);
  await expect(zone('mouth')).toBeVisible();
  await expect(mirror.locator('.makeup-status')).toContainText('Apply lipstick.');
  await expectClip(page, 'Apply lipstick.', () => action('listen').tap());
  await expectClip(page, 'Apply lipstick.', () => action('listen').tap());
  await sweep(page, zone('mouth'), 50);
  await expect(mirror).toHaveAttribute('data-complete', 'true');
  await tool('eyeshadow').tap();
  await item('eyes_blue').tap();
  await expect(mirror.locator('[data-makeup-portrait]')).toHaveAttribute('data-eyes-closed', 'true');
  await sweep(page, zone('eyeLeft'), 40);
  await page.screenshot({ path: info.outputPath('70-makeup-eyes.png') });
  await sweep(page, zone('eyeRight'), 44);
  await expect(action('wear')).toBeEnabled();
  await tool('powder').tap();
  await zone('left').tap();
  await zone('right').tap();
  await expect(mirror).toHaveAttribute('data-complete', 'true');
  await tool('stars').tap();
  const sheet = await center(zone('sheet'));
  await page.screenshot({ path: info.outputPath('70-makeup-stars.png') });
  await swipeTouch(page, sheet, { ...sheet, y: sheet.y - 45 });
  await zone('left').tap();
  await zone('sheet').tap();
  await zone('right').tap();
  await expect(mirror.locator('[data-makeup-decor] > g')).toHaveCount(4);
  await tool('crown').tap();
  const clip = mirror.locator('[data-makeup-item]').first();
  const from = await center(clip), to = await center(zone('hair'));
  await swipeTouch(page, from, to, 12, { cancel: true });
  await expect(zone('hair')).toBeVisible();
  await expect(mirror.locator('[data-makeup-brush]')).toBeHidden();
  await swipeTouch(page, from, to, 12);
  await expect(mirror).toHaveAttribute('data-complete', 'true');
  await page.screenshot({ path: info.outputPath('70-makeup-portrait.png') });
  await action('undo').tap();
  await tool('wipe').tap();
  await sweep(page, zone('mouth'), 65);
  await expect(zone('mouth')).toHaveCount(0);
  await action('undo').tap();
  await expect(zone('mouth')).toBeVisible();
  await expectUniqueIds(page);
  const trial = (await readSave(page))!;
  expect(outfitOf(trial)).toEqual(outfitOf(before));
  expect(ownedItemsOf(trial)).toEqual(ownedItemsOf(before));
  expect(coinsOf(trial)).toEqual(coinsOf(before));
  await action('wear').tap();
  const after = await saveUntil(page, s => outfitOf(s).eyeshadow === 'eyes_blue');
  expect(outfitOf(after)).toEqual({ ...outfitOf(before), eyeshadow: 'eyes_blue' });
  expect(ownedItemsOf(after)).toEqual(ownedItemsOf(before));
  expect(coinsOf(after)).toBe(coinsOf(before));
  await action('try').tap();
  await expect(mirror).toHaveCount(0);
  // Close this character's writer session through the entry page before
  // refreshing. An abrupt refresh requires a separate cross-device takeover.
  const closed = page.waitForResponse(r => r.url().endsWith('/characters/' + before.profile!.characterId + '/close') && r.ok());
  await page.goto(SUB + '#/');
  await closed;
  await expect(page.locator('.profiles')).toBeVisible();
  await reloadAndContinue(page, '.btq-world');
  const resumed = (await readSave(page))!;
  expect(outfitOf(resumed)).toEqual(outfitOf(after));
  expect(ownedItemsOf(resumed)).toEqual(ownedItemsOf(before));
  expect(coinsOf(resumed)).toBe(coinsOf(before));
  await expectHealthyPage(page);
});

test('Z08 · 降动效下三次失败只示范当前一步，键盘、旋转和取消可退出', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { mirror, tool, item, zone, action } = await enterMirror(page);
  await item('blush_peach').focus();
  await page.keyboard.press('Enter');
  for (let i = 0; i < 2; i++) await sweep(page, zone('left'), 18);
  await expect(mirror.locator('[data-makeup-demo]')).toBeVisible();
  await expect(action('assist')).toBeHidden();
  await sweep(page, zone('left'), 18);
  await action('assist').tap();
  await expect(action('assist')).toBeHidden();
  await expect(zone('left')).toHaveCount(0);
  await zone('right').focus();
  await page.keyboard.press('Enter');
  await expect(mirror).toHaveAttribute('data-complete', 'true');
  await expect(tool('blush')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(mirror).toHaveAttribute('data-tool', 'lips');
  await page.setViewportSize({ width: 820, height: 1180 });
  await waitForViewport(page, 820, 1180);
  await page.screenshot({ path: info.outputPath('70-makeup-rotation.png') });
  await page.setViewportSize({ width: 1180, height: 820 });
  await waitForViewport(page, 1180, 820);
  await zone('cap').tap();
  await zone('mouth').tap();
  await expect(mirror).toHaveAttribute('data-complete', 'true');
  await page.keyboard.press('Escape');
  await expect(mirror).toHaveCount(0);
  await expectHealthyPage(page);
});
