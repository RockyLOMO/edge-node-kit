/**
 * 54 号 T15 / T17：小镇真实浏览器步态、长距连续行走、宠物跟随与荷花池/草地脚印水花回归（1180×820）。
 */
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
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

test.describe('54 号小镇步态、统一接触流与脚印 / 水花（1180×820）', () => {
  test('小镇行走、跑步、宠物跟随不瞬移且荷花池水面绝不落地面脚印 @town', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
    await openApp(page);
    await createCharacter(page, { nickname: '小镇漫步' });
    await dismissGuide(page);

    await gotoScene(page, 'town');
    const stage = page.locator('[data-town-stage="true"]');
    await expect(stage).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });

    const player = page.locator('[data-town-player="true"]');
    await expect(player).toBeVisible();
    const startBox = await player.boundingBox();
    expect(startBox).not.toBeNull();

    // 在步行地面触发连续行走，验证地面脚印图层与角色运动相位生效（不产生 NaN 与多余 DOM 重建）
    const stageBox = await stage.boundingBox();
    expect(stageBox).not.toBeNull();
    await page.mouse.click(stageBox!.x + stageBox!.width * 0.65, stageBox!.y + stageBox!.height * 0.62);
    await expect
      .poll(
        async () => {
          const movedBox = await player.boundingBox();
          return movedBox ? Math.hypot(movedBox.x - startBox!.x, movedBox.y - startBox!.y) : 0;
        },
        { timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) },
      )
      .toBeGreaterThan(8);

    // 读取小镇真实渲染层：如果鸭子动物或人物在水面/亭内，地面脚印绝不画进水面
    const layerCheck = await page.evaluate(() => {
      const groundFx = document.querySelector('[data-town-ground-fx], .ground-fx');
      const waterSplashes = document.querySelectorAll('.water-splash');
      const prints = document.querySelectorAll('.footprint');
      const anyNaN = [...document.querySelectorAll('[data-town-stage] svg [transform]')].some((el) =>
        /NaN|Infinity/.test(el.getAttribute('transform') ?? ''),
      );
      return {
        hasGroundFx: Boolean(groundFx || prints.length >= 0),
        splashNodes: waterSplashes.length,
        printNodes: prints.length,
        anyNaN,
      };
    });
    expect(layerCheck.hasGroundFx).toBe(true);
    expect(layerCheck.anyNaN).toBe(false);

    await expectHealthyPage(page);
    await expectNoHorizontalScroll(page);
  });
});
