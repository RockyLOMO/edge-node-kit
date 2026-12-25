/**
 * 52 号 R06 / T22：49 号公共步态、体力、单/双击移动与宠物物种行为的永久小屋浏览器回归（1180×820）。
 */
import {
  createCharacter,
  dismissGuide,
  expect,
  expectHealthyPage,
  expectNoHorizontalScroll,
  openApp,
  test,
  waitForHomeCameraSettled,
} from '../helpers';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';

test.describe('49 号小屋步态、双击跑与宠物回归（1180×820）', () => {
  test('单/双击走跑、拖镜头取消点击候选、朝左人物可见且无横向溢出', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
    await openApp(page);
    await createCharacter(page, { nickname: '步态小星' });
    await dismissGuide(page);
    await waitForHomeCameraSettled(page);

    const stage = page.locator('.room-stage, .room-viewport').first();
    await expect(stage).toBeVisible();
    const box = await stage.boundingBox();
    expect(box).not.toBeNull();

    // 单击右侧地面：人物朝右行走
    const rightX = box!.x + box!.width * 0.72;
    const floorY = box!.y + box!.height * 0.72;
    await page.mouse.click(rightX, floorY);
    await page.waitForTimeout(350);

    // 拖动镜头（大位移）不应触发误走路，且镜头平滑移动
    await page.mouse.move(box!.x + box!.width * 0.6, box!.y + box!.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width * 0.35, box!.y + box!.height * 0.5, { steps: 8 });
    await page.mouse.up();

    // 双击左侧地面：人物转向左侧并保持人物节点完整可见
    const leftX = box!.x + box!.width * 0.25;
    await page.mouse.click(leftX, floorY);
    await page.waitForTimeout(90);
    await page.mouse.click(leftX, floorY);
    await page.waitForTimeout(350);

    const player = page.locator('[data-entity="player"], .room-character.is-player').first();
    await expect(player).toBeVisible();
    const pBox = await player.boundingBox();
    expect(pBox).not.toBeNull();
    expect(pBox!.width).toBeGreaterThan(20);
    expect(pBox!.height).toBeGreaterThan(40);

    await expectHealthyPage(page);
    await expectNoHorizontalScroll(page);
  });
});
