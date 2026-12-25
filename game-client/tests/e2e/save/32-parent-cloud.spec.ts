import { expect, test, type Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, createCharacter, dismissGuide, dismissNotice, openParentCenter, parentTab, registerAccount, saveUntil, SUB } from '../helpers';

async function start(page: Page) {
  await page.goto(SUB);
  const { username } = await registerAccount(page);
  await createCharacter(page, { nickname: '小莓' });
  await dismissGuide(page);
  await closeAllDialogs(page);
  return username;
}
async function signOut(page: Page) {
  await page.locator('[data-account-tab]').getByRole('button', { name: '退出登录' }).tap();
  await page.getByRole('dialog', { name: '退出登录？' }).getByRole('button', { name: '退出登录' }).tap();
}

test('家长中心保留账号、设备和退出登录，页面无存档状态和手动存档入口', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  const username = await start(page);
  await page.locator('[data-hud="sound"]').tap();
  await expect(page.locator('.save-chip,[data-save-state]')).toHaveCount(0);
  await saveUntil(page, s => s.settings?.sound === false);
  await openParentCenter(page);
  await parentTab(page, /账号/);
  const tab = page.locator('[data-account-tab]');
  await expect(tab).toContainText(username);
  await expect(tab).toContainText('同一角色只在一个页面记录进度');
  await expect(tab.getByRole('button', { name: /查看设备列表/ })).toBeVisible();
  await expect(page.locator('.save-chip,[data-sync-state],[data-character-state]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /立即保存|恢复存档|下载本地存档|导入|导出|选择版本/ })).toHaveCount(0);
  await signOut(page);
  await expect(page.locator('.auth')).toBeVisible();
  await expect(page.locator('.room-editor,.parent')).toHaveCount(0);
});

test('家长中心离线退出需先联网，未确认操作留在当前角色', async ({ page, context }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  const username = await start(page);
  const sound = page.locator('[data-hud="sound"]');
  const account = page.locator('[data-account-tab]');
  let logoutRequests = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/auth/logout')) logoutRequests++;
  });
  await context.setOffline(true);
  try {
    await sound.tap();
    await expect(sound).toHaveAttribute('aria-label', /声音：关/);
    await openParentCenter(page);
    await parentTab(page, /账号/);
    await signOut(page);
    // 未确认操作会弹出阻塞提示，家长确认后才可再次操作账号页。
    await dismissNotice(page, '还有操作未确认，请联网后再退出。');
    await expect(page.getByRole('dialog', { name: '提示', exact: true })).toBeHidden();
    await expect(page.locator('.parent')).toBeVisible();
    await expect(account).toContainText(username);
    await expect(page.locator('.auth')).toHaveCount(0);
    expect(logoutRequests).toBe(0);
    await expect(page.locator('.save-chip,[data-sync-state]')).toHaveCount(0);
  } finally { await context.setOffline(false); }
  await saveUntil(page, s => s.settings?.sound === false);
  await expect(sound).toHaveAttribute('aria-label', /声音：关/);
  await expect(account).toContainText(username);
  expect(logoutRequests).toBe(0);
  const logout = page.waitForResponse(response => response.url().endsWith('/auth/logout') && response.request().method() === 'POST');
  await signOut(page);
  expect((await logout).status()).toBe(204);
  expect(logoutRequests).toBe(1);
  await expect(page.locator('.auth')).toBeVisible();
  await expect(page.locator('.room-editor,.parent')).toHaveCount(0);
});
