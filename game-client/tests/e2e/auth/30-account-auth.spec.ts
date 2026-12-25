import { expect as rawExpect, test as rawTest } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  newIpadContext,
  E2E_PASSWORD,
  SUB,
  readServer,
  openParentCenter,
  createCharacter,
  dismissGuide,
  expect,
  freshUsername,
  loginAccount,
  openApp,
  passStartGate,
  readSave,
  registerAccount,
  test,
} from '../helpers';

const accountId = async (page: import('@playwright/test').Page): Promise<string> =>
  (await readServer<{ session: { user: { id: string } } }>(page, 'auth/session')).session.user.id;

// 这一条验证的正是「没登录过的设备，第一次打开必须先登录」：要用没有会话的上下文，所以关掉默认的专用测试账号（test-accounts.ts）
test.describe(() => {
  test.use({ testAccount: false });

  test('首次打开必须先登录：注册 → 角色选择 → 退出 → 用同一个账号重新登录', async ({ page }) => {
    await page.goto(SUB);
    await expect(page.locator('.auth')).toBeVisible();
    await expect(page.locator('.profiles')).toHaveCount(0);
    const { username } = await registerAccount(page);
    await expect(page.locator('.account-bar')).toHaveAttribute('data-account-status', 'online');
    await expect(page.locator('.account-bar')).toContainText(username);

    await page.getByRole('button', { name: '退出登录' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '退出登录' }).click();
    await expect(page.locator('.auth')).toBeVisible();
    await expect(page.locator('.account-bar')).toHaveCount(0);

    await loginAccount(page, username);
    await expect(page.locator('.profiles')).toBeVisible();
    await expect(page.locator('.account-bar')).toContainText(username);
    // 会话在 HttpOnly Cookie 里：页面脚本读不到
    expect(await page.evaluate(() => document.cookie)).not.toContain('dt_session');
  });
});

test('清除 Cookie 后重开必须重新登录', async ({ page, context }) => {
  await openApp(page);
  await context.clearCookies({ name: 'dt_session' });
  await page.reload();
  await expect(page.locator('.auth')).toBeVisible();
  await expect(page.locator('.profiles')).toHaveCount(0);
});

rawTest('密码不对、两次密码不一样：给出提示，进不了游戏；注册不需要邀请码', async ({ page }) => {
  await page.goto(SUB);
  await loginAccount(page, 'nosuchuser', 'wrong password');
  await rawExpect(page.locator('.auth-message')).toContainText('用户名或密码不对');
  await rawExpect(page.locator('.profiles')).toHaveCount(0);

  const auth = page.locator('.auth');
  await auth.getByRole('tab', { name: '注册' }).click();
  await rawExpect(page.locator('#auth-invite')).toHaveCount(0);

  // 两次密码不一样：根本不发请求
  await page.locator('#auth-username').fill(freshUsername());
  await page.locator('#auth-password').fill(E2E_PASSWORD);
  await page.locator('#auth-password-again').fill('another password');
  await auth.getByRole('button', { name: '注册并登录' }).click();
  await rawExpect(page.locator('.auth-message')).toContainText('两次输入的密码不一样');
  await rawExpect(page.locator('.profiles')).toHaveCount(0);
});

rawTest('同一账号允许不同角色多设备同时在线；打开同一角色时提示接管且记住 30 天不断登录；设备列表可查看并注销设备', async ({ browser }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 420_000));
  const deviceA = await newIpadContext(browser);
  const deviceB = await newIpadContext(browser);
  try {
    const a = await deviceA.newPage();
    await a.goto(SUB);
    const { username, password } = await registerAccount(a);
    // 退出后勾选记住登录 30 天再登录，并创建角色一
    await a.getByRole('button', { name: '退出登录' }).click();
    await a.getByRole('dialog').getByRole('button', { name: '退出登录' }).click();
    await rawExpect(a.locator('.auth')).toBeVisible();
    await loginAccount(a, username, password, true);
    await rawExpect(a.locator('.profiles')).toBeVisible();
    await createCharacter(a, { nickname: '小莓一号' });
    await dismissGuide(a);

    // 设备 B 登录同一账号：不踢掉设备 A，直接进入选角页，并可创建/游玩第二个角色
    const b = await deviceB.newPage();
    await b.goto(SUB);
    await loginAccount(b, username, password, true);
    await rawExpect(b.locator('.profiles')).toBeVisible();
    await rawExpect(b.locator('.account-bar')).toHaveAttribute('data-account-status', 'online');
    await rawExpect(a.locator('#app[data-game-scene]')).toBeVisible();
    await createCharacter(b, { nickname: '小莓二号' });
    await dismissGuide(b);

    // 设备 B 回到选角页并尝试打开设备 A 正在玩的「小莓一号」：先提示接管，点取消不踢设备 A
    await b.goto(SUB);
    await rawExpect(b.locator('.profiles')).toBeVisible();
    await b.getByRole('button', { name: '继续扮演小莓一号' }).click();
    const dialog = b.getByRole('dialog', { name: '这个角色正在另一台设备上玩' });
    await rawExpect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '先不打开' }).click();
    await rawExpect(a.locator('#app[data-game-scene]')).toBeVisible();

    // 设备 B 确认接管「小莓一号」
    await b.getByRole('button', { name: '继续扮演小莓一号' }).click();
    await b.getByRole('dialog', { name: '这个角色正在另一台设备上玩' }).getByRole('button', { name: '切换到这台设备' }).click();
    await passStartGate(b);
    await rawExpect(b.locator('#app[data-game-scene]')).toBeVisible();

    // 旧页保留练习画面，不再拥有当前角色写入资格。
    await rawExpect(a.locator('.room-editor')).toBeVisible();
    await openParentCenter(b);
    await b.locator('.parent').getByRole('tab', { name: /设置/ }).click();
    await b.getByRole('button', { name: /查看设备列表/ }).click();

    const listDialog = b.getByRole('dialog', { name: /已登录设备列表/ });
    await rawExpect(listDialog.locator('[data-device-id]')).toHaveCount(2, { timeout: scaledTimeout('UI_READY', 10_000) });
    const remoteRow = listDialog.locator('[data-device-current="false"]').first();
    await remoteRow.getByRole('button', { name: /注销/ }).click();
    await b.getByRole('dialog', { name: /注销/ }).getByRole('button', { name: '确认注销' }).click();
    await rawExpect(b.getByRole('dialog', { name: /已登录设备列表/ }).locator('[data-device-id]')).toHaveCount(1);

    // 刷新设备 A：确认被设备列表主动注销后下线到登录页，设备 B 仍在线
    await a.reload();
    await rawExpect(a.locator('[data-session-ended="revoked"]')).toContainText('已被注销或撤销', { timeout: scaledTimeout('UI_READY', 25_000) });
    await rawExpect(a.locator('#auth-username')).toHaveValue('');
    await a.screenshot({ path: rawTest.info().outputPath('desktop-takeover.png') });
  } finally {
    await deviceA.close();
    await deviceB.close();
  }
});

test('两个账号的数据完全隔离：互相看不到对方的角色', async ({ page }) => {
  await openApp(page);
  await createCharacter(page, { nickname: '账号一的角色' });
  await dismissGuide(page);
  const idA = await accountId(page);
  const characterA = (await readSave(page))!.profile!.characterId as string;

  await page.goto(SUB);
  await page.getByRole('button', { name: '退出登录' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '退出登录' }).click();
  await expect(page.locator('.auth')).toBeVisible();

  // 同一台设备上注册第二个账号
  await registerAccount(page);
  const idB = await accountId(page);
  expect(idB).not.toBe(idA);
  await expect(page.locator('.profile-card[data-profile]')).toHaveCount(0);
  await expect(page.locator('.account-bar')).not.toContainText('账号一的角色');
  const denied = await page.request.get(new URL('api/v1/characters/' + characterA + '/changes?knownVersion=0', page.url()).href,
    { headers: { 'x-dreamtown-request': '1' } });
  expect([403, 404]).toContain(denied.status());
});
