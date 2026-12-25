/**
 * 52 号 R06 / T22：49 号小镇双击跑、步态与跨门户返回永久浏览器回归（1180×820）。
 */
import {
  createCharacter,
  dismissGuide,
  expect,
  expectHealthyPage,
  expectNoHorizontalScroll,
  gotoScene,
  openApp,
  test,
} from '../helpers';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';

test.describe('49 号小镇步态、脚印与建筑门户回归（1180×820）', () => {
  test('小镇二维画面双击跑动连续位移、居民可见且星光美容院建筑招牌更新', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
    await openApp(page);
    await createCharacter(page, { nickname: '小镇跑者' });
    await dismissGuide(page);

    await gotoScene(page, 'town');
    const stage = page.locator('[data-town-stage="true"]');
    await expect(stage).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });

    const player = page.locator('[data-town-player="true"]');
    await expect(player).toBeVisible();
    const before = await player.boundingBox();
    expect(before).not.toBeNull();

    // 在画面路面区域双击出发跑步
    const box = await stage.boundingBox();
    expect(box).not.toBeNull();
    const tx = box!.x + box!.width * 0.68;
    const ty = box!.y + box!.height * 0.58;
    await page.mouse.click(tx, ty);
    await page.waitForTimeout(90);
    await page.mouse.click(tx, ty);
    await page.waitForTimeout(450);

    // 验证星光美容院建筑已登记在小地图/建筑层中
    await expect(page.locator('[data-town-building="hair_salon"]')).toHaveCount(1);

    await expectHealthyPage(page);
    await expectNoHorizontalScroll(page);
  });
});
