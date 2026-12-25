import { expect, test } from '@playwright/test';
import { scaledTimeout } from '../../../tools/playwright/shared-config';
import { openApp, passStartGate } from './helpers';

test('桌面端 1280x720：开始页、创建角色全步骤、房间时钟与3类互动均无滚动条 @frozen-device', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openApp(page);

  await expect(page.locator('.profiles')).toBeVisible();
  const startScroll = await page.evaluate(() => document.documentElement.scrollHeight > document.documentElement.clientHeight);
  expect(startScroll).toBe(false);
  await page.screenshot({ path: 'test-results/verify-start-profiles.png' });

  await page.getByRole('button', { name: /开始创建我的角色/ }).click();
  await page.screenshot({ path: 'test-results/verify-create-step1.png' });

  await page.getByRole('button', { name: '下一步 →' }).click();
  await expect(page.locator('.step-grid-2x2')).toBeVisible();

  const noCreateScroll = () => page.evaluate(() => ({
    doc: document.documentElement.scrollHeight > document.documentElement.clientHeight,
    steps: (() => {
      const el = document.querySelector('.create-steps');
      return el ? el.scrollHeight > el.clientHeight : false;
    })(),
  }));

  expect(await noCreateScroll()).toEqual({ doc: false, steps: false });
  await page.screenshot({ path: 'test-results/verify-create-step2.png' });

  // Step 3: 我的穿搭
  await page.getByRole('button', { name: '下一步 →' }).click();
  await expect(page.locator('.step-grid-2x3')).toBeVisible();
  expect(await noCreateScroll()).toEqual({ doc: false, steps: false });
  await page.screenshot({ path: 'test-results/verify-create-step3.png' });

  // Step 4: 我的小屋 (验证预览背景不溢出)
  await page.getByRole('button', { name: '下一步 →' }).click();
  expect(await noCreateScroll()).toEqual({ doc: false, steps: false });
  await page.screenshot({ path: 'test-results/verify-create-step4.png' });

  // Step 5: 第一位伙伴 (验证小黄鸭与毛色选择)
  await page.getByRole('button', { name: '下一步 →' }).click();
  await page.getByRole('radio', { name: /小黄鸭/ }).click();
  expect(await noCreateScroll()).toEqual({ doc: false, steps: false });
  await page.screenshot({ path: 'test-results/verify-create-step5.png' });

  // Step 6 -> 完成创建
  await page.getByRole('button', { name: '下一步 →' }).click();
  await page.getByRole('button', { name: /拿到钥匙/ }).click();
  await passStartGate(page);

  const guide = page.getByRole('dialog', { name: '新家的钥匙' });
  await guide.waitFor({ state: 'visible', timeout: scaledTimeout('UI_READY', 2500) }).catch(() => {});
  if (await guide.isVisible()) {
    await guide.getByRole('button', { name: /你好呀/ }).click();
    await guide.getByRole('button', { name: /去我的秘密小屋/ }).click();
    await expect(guide).toBeHidden();
  }

  await expect(page.locator('.room-editor')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });
  await expect(page.locator('[data-def="clock"]')).toBeVisible();
  await expect(page.locator('[data-character="1"]')).toBeVisible();
  await expect(page.locator('.room-controls-3')).toBeVisible();

  // 测试点床时人物消失，再点一次恢复
  await page.locator('[data-def="bed"]').click();
  await expect(page.locator('[data-character="1"]')).toHaveCount(0);
  await page.locator('[data-def="bed"]').click();
  await expect(page.locator('[data-character="1"]')).toBeVisible();

  // 测试切换：雪天、跳舞、傍晚
  await page.getByRole('button', { name: /下雪/ }).click();
  await expect(page.locator('.room-svg.is-snowy .snow-flake').first()).toBeAttached();
  await page.getByRole('button', { name: /跳舞/ }).click();
  await expect(page.locator('.room-character.char-action-dance')).toBeVisible();
  await page.getByRole('button', { name: /傍晚/ }).click();
  await expect(page.locator('.room-svg.is-evening')).toBeVisible();

  const playScroll = await page.evaluate(() => {
    const tray = document.querySelector('.room-tray');
    return {
      doc: document.documentElement.scrollHeight > document.documentElement.clientHeight,
      tray: tray ? tray.scrollHeight > tray.clientHeight : false,
    };
  });
  expect(playScroll).toEqual({ doc: false, tray: false });
  await page.screenshot({ path: 'test-results/verify-home-play.png' });

  // 切换到房间模式，验证分页无滚动条
  await page.getByRole('tab', { name: /房间/ }).click();
  await expect(page.locator('.room-themes-grid')).toBeVisible();
  const roomScroll = await page.evaluate(() => {
    const tray = document.querySelector('.room-tray');
    return {
      doc: document.documentElement.scrollHeight > document.documentElement.clientHeight,
      tray: tray ? tray.scrollHeight > tray.clientHeight : false,
      themes: document.querySelectorAll('.room-themes-grid .theme-option').length,
    };
  });
  expect(roomScroll.doc).toBe(false);
  expect(roomScroll.tray).toBe(false);
  expect(roomScroll.themes).toBeLessThanOrEqual(4);
  await page.screenshot({ path: 'test-results/verify-home-room.png' });
});
