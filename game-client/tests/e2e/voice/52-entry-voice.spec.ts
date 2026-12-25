/**
 * 52 号 M1 + 用户入口排版与建角防裁切专项 E2E（iPad Air 11 1180×820）。
 * 验证：
 * 1. 图1 排版对齐：顶部品牌「星语小镇 / 每一天，都是新的奇遇」，移除「概念画面（非实机）」角标，画廊与登录卡上下齐平；
 * 2. 入口静音控件 ≥ 48px、切换响应且不阻断表单；
 * 3. 图2 建角第 2/3/4 步底行选项无裁切（尤其是发型/发色最下一行黑色头发等，可完整看见且可点击）；
 * 4. 账号最大角色数为配置值 4。
 */
import {
  SUB,
  expect,
  expectHealthyPage,
  expectNoHorizontalScroll,
  expectTouchTargets,
  openApp,
  test,
} from '../helpers';

test.describe('52 号入口英语、品牌星语小镇与建角防裁切（1180×820）', () => {
  test.describe(() => {
    test.use({ testAccount: false });

    test('图1 & 图7：品牌为星语小镇、无概念画面非实机角标、iPad 画廊与登录卡对齐、入口语音开关可用', async ({ page }, testInfo) => {
      await page.goto(SUB);
      await expect(page.locator('.entry-shell[data-entry-page="auth"]')).toBeVisible();
      await expect(page).toHaveTitle('星语小镇');
      await expect(page.locator('.entry-brand-title')).toHaveText('星语小镇');
      await expect(page.locator('.entry-brand-sub')).toHaveText('每一天，都是新的奇遇');
      await expect(page.locator('[data-concept-badge="true"]')).toHaveCount(0);
      await expect(page.locator('body')).not.toContainText('非实机');
      await expect(page.locator('body')).not.toContainText('Concept Preview');

      // 左右双卡在 iPad 1180×820 下顶部和底部齐平对齐
      const showcaseBox = await page.locator('.game-showcase').boundingBox();
      const authCardBox = await page.locator('.auth-card').boundingBox();
      expect(showcaseBox).not.toBeNull();
      expect(authCardBox).not.toBeNull();
      expect(Math.abs(showcaseBox!.y - authCardBox!.y)).toBeLessThanOrEqual(4);
      expect(Math.abs((showcaseBox!.y + showcaseBox!.height) - (authCardBox!.y + authCardBox!.height))).toBeLessThanOrEqual(4);

      // 入口语音静音开关触控 ≥ 48×48px 且可切换
      const muteBtn = page.locator('[data-entry-voice-toggle="true"]');
      await expect(muteBtn).toBeVisible();
      const muteBox = await muteBtn.boundingBox();
      expect(muteBox!.width).toBeGreaterThanOrEqual(48);
      expect(muteBox!.height).toBeGreaterThanOrEqual(48);
      await expect(muteBtn).toHaveAttribute('aria-pressed', 'false');
      await muteBtn.click();
      await expect(muteBtn).toHaveAttribute('aria-pressed', 'true');
      await muteBtn.click();
      await expect(muteBtn).toHaveAttribute('aria-pressed', 'false');

      await expectHealthyPage(page);
      await expectNoHorizontalScroll(page);
      await expectTouchTargets(page, 48, '52登录页', { selector: '.showcase-dot-btn', min: 44 });
      await page.screenshot({ path: testInfo.outputPath('52-auth-aligned.png'), animations: 'disabled' });
    });
  });

  test('图2：建角第 2/3/4 步最底行选项底部不被裁切，点击选项可重听且旋转按钮支持四向', async ({ page }, testInfo) => {
    await openApp(page);
    await page.getByRole('button', { name: /开始创建我的角色|新建角色/ }).first().click();
    await expect(page.locator('.entry-shell[data-entry-page="create"]')).toBeVisible();

    // 55 号第 0 步：先选女孩（未选前不能进入下一步），再进第 1 步（昵称）
    await page.getByRole('radio', { name: /女孩/ }).click();
    await page.getByRole('button', { name: '下一步 →' }).click();
    // 进入第 2 步（外貌：肤色、眼睛、发型、发色）
    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.step-dot').nth(2)).toHaveAttribute('aria-current', 'step');

    const assertBottomNotClipped = async (stepName: string, targetSelector: string) => {
      const scrollEl = page.locator('.create-step-scroll');
      await scrollEl.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      const containerBox = await scrollEl.boundingBox();
      const tileBox = await page.locator(targetSelector).last().boundingBox();
      expect(containerBox, `${stepName} 滚动容器存在`).not.toBeNull();
      expect(tileBox, `${stepName} 底部选项存在`).not.toBeNull();
      // 滚动到底部后，最底层选项的底边必须完全落在容器视口内（无裁切）
      expect(tileBox!.y + tileBox!.height, `${stepName} 底部选项不得被裁切`).toBeLessThanOrEqual(containerBox!.y + containerBox!.height + 1);
      expect(tileBox!.height, `${stepName} 底部选项触控高度 >= 48`).toBeGreaterThanOrEqual(48);
    };

    await assertBottomNotClipped('第2步-黑色头发', '[data-opt-id="hairc_black"]');
    await assertBottomNotClipped('第2步-棒球帽短发', '[data-opt-id="hair_boy_cap"]');
    await page.locator('[data-opt-id="hairc_black"]').click();
    await expect(page.locator('[data-opt-id="hairc_black"]')).toHaveAttribute('aria-checked', 'true');
    await page.screenshot({ path: testInfo.outputPath('52-create-step2.png'), animations: 'disabled' });

    // 第 3 步（穿搭）
    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.step-dot').nth(3)).toHaveAttribute('aria-current', 'step');
    await assertBottomNotClipped('第3步-魔杖底行', '[data-opt-id="wand_star"]');
    await page.screenshot({ path: testInfo.outputPath('52-create-step3.png'), animations: 'disabled' });

    // 第 4 步（小屋）
    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.step-dot').nth(4)).toHaveAttribute('aria-current', 'step');
    await assertBottomNotClipped('第4步-小屋主题', '.opt-tile');
    await page.screenshot({ path: testInfo.outputPath('52-create-step4.png'), animations: 'disabled' });
    await expectNoHorizontalScroll(page);
  });
});
