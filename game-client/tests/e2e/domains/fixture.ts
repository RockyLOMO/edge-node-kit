import type { Locator, Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { createCharacter, dismissGuide, expect, goHomeZone, gotoScene, openApp, readSave, saveUntil } from '../helpers';
import { visitFromTown, leaveHome } from './portals';

export async function openScene(page: Page, scene = 'home') {
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  if (scene === 'supermarket') {
    await goHomeZone(page, 'entryway');
    await leaveHome(page);
    await expect(page.locator('.town-2d-svg')).toBeVisible();
    await visitFromTown(page, scene);
    await expect(page.locator('.market-2d-svg')).toBeVisible();
  } else if (scene !== 'home') await gotoScene(page, scene);
}

/**
 * 切区后镜头还在移动：等目标的屏幕位置连续三次采样不变，再做带 force 的点击。
 * 镜头动画期间热点可能只有一部分在视口里，force 点击会点空。
 */
export async function whenSettled(locator: Locator, timeout = scaledTimeout('UI_READY')): Promise<void> {
  let previous = '';
  let same = 0;
  await expect.poll(async () => {
    const box = await locator.boundingBox();
    const now = box ? `${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.width)}` : '';
    same = now !== '' && now === previous ? same + 1 : 0;
    previous = now;
    return same;
  }, { timeout, message: '镜头未停稳' }).toBeGreaterThanOrEqual(2);
}

export async function wearStarterBackpack(page: Page) {
  const hook = page.locator('[data-rack-hook="0"][data-rack-bag-id="bag_starter_backpack"]');
  await expect(hook).toBeVisible();
  // 跨房间走近若途中被偶发阻挡判了不可达，按目标状态是否达成做有界重试：
  // 每次点之前先查服务端存档，已背上绝不重复点；只重发走近，不重放任何已提交交易。
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await readSave(page);
    if ((current?.inventory?.physical as { backBagId?: string } | undefined)?.backBagId === 'bag_starter_backpack') break;
    await whenSettled(hook);
    // 47 号 §3.1：挂着的双肩包只有一个可执行动作（背上），点一次直接背上
    await hook.click({ force: true });
    try {
      await saveUntil(page, (save) =>
        (save.inventory?.physical as { backBagId?: string } | undefined)?.backBagId === 'bag_starter_backpack',
      '背上双肩包后存档未更新', scaledTimeout('ACTOR_ARRIVED', 12_000));
      break;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
  await expect(hook).toHaveCount(0);
}

/**
 * 主角还在走向目标时，脚下有目的地高亮圈；上一步的走近、动作没结束就发下一个意图，面板会被顶掉。
 */
export async function whenIdle(page: Page): Promise<void> {
  await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
}
