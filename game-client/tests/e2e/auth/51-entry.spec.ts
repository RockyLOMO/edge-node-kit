/**
 * 51 号游戏入口美化、概念宣传轮播与角色创建 E2E 回归（iPad Air 11 1180×820 触控视口）。
 * 覆盖：T02 布局/热区/溢出/QA 截图；T03/T04/T05 概念轮播与故障隔离；T07 角色选择卡；T08 七步创建向导与草稿隔离。
 */
import { expect as rawExpect, test as rawTest } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  E2E_PASSWORD,
  SUB,
  createCharacter,
  dismissGuide,
  swipeTouch,
  expect,
  expectHealthyPage,
  expectNoHorizontalScroll,
  expectTouchTargets,
  freshUsername,
  openApp,
  registerAccount,
  passStartGate,
  waitResourcesReady,
  test,
} from '../helpers';

test.describe('51 号入口、概念轮播与建号流程（1180×820）', () => {
  test.describe(() => {
    test.use({ testAccount: false });

    test('T02/T03/T05: 登录注册双栏、6 图轮播交互、无视频元素、切表单保持轮播索引与暂停偏好', async ({ page }, testInfo) => {
      const videoRequests: string[] = [];
      page.on('request', (req) => {
        if (/\.(?:mp4|webm)(?:\?|$)/i.test(req.url())) videoRequests.push(req.url());
      });

      await page.goto(SUB);
      await expect(page.locator('.entry-shell[data-entry-page="auth"]')).toBeVisible();
      const showcase = page.locator('[data-showcase="true"]');
      await expect(showcase).toBeVisible();
      // 52 号调整：去掉「概念画面（非实机）」角标，并统一新游戏名「星语小镇」
      await expect(showcase.locator('[data-concept-badge="true"]')).toHaveCount(0);
      await expect(page.locator('.entry-brand-title')).toHaveText('星语小镇');
      await expect(showcase.locator('img')).toHaveCount(2);
      await expect(page.locator('video')).toHaveCount(0);

      await expectHealthyPage(page);
      await expectNoHorizontalScroll(page);
      await expectTouchTargets(page, 48, '登录页', { selector: '.showcase-dot-btn', min: 44 });
      await page.screenshot({ path: testInfo.outputPath('51-auth-login.png'), animations: 'disabled' });

      // 轮播控制：点第 3 个圆点 + 暂停 + 切注册标签，索引与暂停状态保持不变
      await showcase.locator('.showcase-dot-btn').nth(2).click();
      await expect(showcase).toHaveAttribute('data-current-index', '2');
      await showcase.getByRole('button', { name: '暂停轮播' }).click();
      await expect(showcase.getByRole('button', { name: '继续轮播' })).toHaveAttribute('aria-pressed', 'true');

      await page.locator('.auth').getByRole('tab', { name: '注册' }).click();
      await expect(showcase).toHaveAttribute('data-current-index', '2');
      await expect(showcase.getByRole('button', { name: '继续轮播' })).toHaveAttribute('aria-pressed', 'true');
      await expectNoHorizontalScroll(page);
      await expectTouchTargets(page, 48, '注册页', { selector: '.showcase-dot-btn', min: 44 });
      await page.screenshot({ path: testInfo.outputPath('51-auth-register.png'), animations: 'disabled' });

      expect(videoRequests).toEqual([]);
    });

    test('T03: 概念轮播触控滑动：≥50px 水平滑动切图，短滑 / 竖向滑动不切', async ({ page }) => {
      await page.goto(SUB);
      const showcase = page.locator('[data-showcase="true"]');
      await expect(showcase).toBeVisible();
      await expect(showcase).toHaveAttribute('data-current-index', '0');
      await showcase.getByRole('button', { name: '暂停轮播' }).click();
      const stage = showcase.locator('.showcase-stage');
      const box = (await stage.boundingBox())!;
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const swipe = (dx: number, dy: number) => swipeTouch(page, { x, y }, { x: x + dx, y: y + dy }, 2);
      await swipe(-30, 0);
      await expect(showcase).toHaveAttribute('data-current-index', '0');
      await swipe(-80, 70);
      await expect(showcase).toHaveAttribute('data-current-index', '0');
      await swipe(-60, 8);
      await expect(showcase).toHaveAttribute('data-current-index', '1');
      await swipe(70, 8);
    });
  });

  rawTest('T04: 拦截所有概念宣传图返回 404 时不白屏、不阻塞注册/登录', async ({ page, context }) => {
    await context.route(/\/assets\/entry\/showcase\//, (route) => route.fulfill({ status: 404, body: 'Not Found' }));
    await page.goto(SUB);
    await rawExpect(page.locator('.auth-card')).toBeVisible();
    await rawExpect(page.locator('.showcase-fallback')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    // 轮播图片全挂时依然能正常注册进入角色选择页
    const username = freshUsername();
    await page.locator('.auth').getByRole('tab', { name: '注册' }).click();
    await page.locator('#auth-username').fill(username);
    await page.locator('#auth-password').fill(E2E_PASSWORD);
    await page.locator('#auth-password-again').fill(E2E_PASSWORD);
    await page.locator('.auth').getByRole('button', { name: '注册并登录' }).click();
    await rawExpect(page.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
  });

  test('T02/T07/T08: 角色选择全身卡与七步创建向导（随机、跳过、页内草稿、焦点保持、账号隔离、真实进屋）', async ({ page }, testInfo) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
    await openApp(page);

    // 0 角色空状态
    await expect(page.locator('.entry-shell[data-entry-page="profiles"]')).toBeVisible();
    await expectNoHorizontalScroll(page);
    await expectTouchTargets(page, 48, '角色选择-空状态');
    await page.screenshot({ path: testInfo.outputPath('51-profiles-empty.png'), animations: 'disabled' });

    // 进入 7 步创建向导（55 号：第 0 步先明确选择男孩 / 女孩，新档无默认已选）
    await page.getByRole('button', { name: /开始创建我的角色|新建角色/ }).first().click();
    await expect(page.locator('.entry-shell[data-entry-page="create"]')).toBeVisible();
    await expect(page.locator('.step-dot').first()).toHaveAttribute('aria-current', 'step');
    // 第 0 步必须明确选择：未选前「下一步」不可用
    const nextBtn = page.getByRole('button', { name: '下一步 →' });
    await expect(nextBtn).toBeDisabled();
    await page.getByRole('radio', { name: /女孩/ }).click();
    await expect(nextBtn).toBeEnabled();
    await nextBtn.click();
    await expect(page.locator('.step-dot').nth(1)).toHaveAttribute('aria-current', 'step');

    // Step 1：输入昵称不丢焦点
    const nick = page.locator('#nickname');
    await nick.click();
    await nick.fill('临时昵称');
    await page.reload();
    await expect(page.locator('.step-dot').first()).toHaveAttribute('aria-current', 'step');
    await expect(nextBtn).toBeDisabled();
    await page.getByRole('radio', { name: /女孩/ }).click();
    await nextBtn.click();
    await expect(nick).not.toHaveValue('临时昵称');
    await nick.fill('小糖果');
    await expect(nick).toBeFocused();
    await expect(page.locator('[data-preview="name"]')).toHaveText('小糖果');
    await expectNoHorizontalScroll(page);
    await expectTouchTargets(page, 48, '创建-第1步');
    await page.screenshot({ path: testInfo.outputPath('51-create-step1.png'), animations: 'disabled' });

    // Step 2：外貌 + 随机 + 旋转预览
    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.step-dot').nth(2)).toHaveAttribute('aria-current', 'step');
    await page.getByRole('button', { name: '切换角色预览朝向' }).click();
    await expect(page.locator('.create-preview')).toHaveAttribute('data-facing', 'right');
    await page.getByRole('button', { name: /随机一下/ }).click();
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: testInfo.outputPath('51-create-step2.png'), animations: 'disabled' });

    // Step 3：穿搭 + 随机 + 可跳过
    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.step-dot').nth(3)).toHaveAttribute('aria-current', 'step');
    await page.getByRole('button', { name: /随机穿搭/ }).click();
    await expectNoHorizontalScroll(page);
    await expectTouchTargets(page, 48, '创建-第3步');
    await page.screenshot({ path: testInfo.outputPath('51-create-step3.png'), animations: 'disabled' });

    // 同页前后切换保留选择，刷新不会把未提交的输入带到新会话。
    const selected = page.locator('[data-opt-id][aria-checked="true"]');
    const outfit = await selected.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-opt-id')));
    expect(outfit.length).toBeGreaterThan(0);
    await page.getByRole('button', { name: '← 上一步 Back' }).click();
    await expect(page.locator('.step-dot').nth(2)).toHaveAttribute('aria-current', 'step');
    await nextBtn.click();
    await expect.poll(() => selected.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-opt-id')))).toEqual(outfit);
    await expect(page.locator('.step-dot').nth(3)).toHaveAttribute('aria-current', 'step');
    await expect(page.locator('[data-preview="name"]')).toHaveText('小糖果');

    // 跳过第 3 步 → 第 4 步（小屋主题）→ 第 5 步（宠物）→ 第 6 步（小镇确认）
    await page.getByRole('button', { name: '跳过这一步 →' }).click();
    await expect(page.locator('.step-dot').nth(4)).toHaveAttribute('aria-current', 'step');
    await page.getByRole('radio', { name: /星空|Starry/ }).click();
    await page.screenshot({ path: testInfo.outputPath('51-create-step4.png'), animations: 'disabled' });

    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.step-dot').nth(5)).toHaveAttribute('aria-current', 'step');
    await page.getByRole('radio', { name: /小猫咪/ }).click();
    await page.locator('#petname').fill('布丁');
    await page.screenshot({ path: testInfo.outputPath('51-create-step5.png'), animations: 'disabled' });

    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.step-dot').nth(6)).toHaveAttribute('aria-current', 'step');
    await expect(page.locator('.summary')).toContainText('小糖果');
    await page.screenshot({ path: testInfo.outputPath('51-create-step6.png'), animations: 'disabled' });

    // 完成创建进入小屋，并回到角色选择页核对全身/宠物卡
    await page.getByRole('button', { name: /拿到钥匙/ }).click();
    await passStartGate(page);
    await waitResourcesReady(page);
    await expect(page.locator('.room-editor')).toBeVisible({ timeout: scaledTimeout('UI_READY', 30_000) });
    await dismissGuide(page);

    await page.goto(SUB);
    await expect(page.locator('.profile-card[data-profile]')).toHaveCount(1);
    await expect(page.locator('.profile-card[data-profile] .profile-art-char svg')).toHaveCount(1);
    await expect(page.locator('.profile-card[data-profile] .profile-art-pet svg')).toHaveCount(1);
    await expectHealthyPage(page);
    await expectNoHorizontalScroll(page);
    await expectTouchTargets(page, 48, '角色选择-有角色');
    await page.screenshot({ path: testInfo.outputPath('51-profiles-filled.png'), animations: 'disabled' });

    // 换新账号验证建号草稿隔离（再建一个角色不串前一个账号）
    await page.getByRole('button', { name: '退出登录' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '退出登录' }).click();
    await expect(page.locator('.auth')).toBeVisible();
    await registerAccount(page);
    await createCharacter(page, { nickname: '新账号角色' });
    await dismissGuide(page);
  });
});
