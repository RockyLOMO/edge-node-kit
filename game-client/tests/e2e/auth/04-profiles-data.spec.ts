import { SUB, coinsOf, createCharacter, currentCharacterId, dismissGuide, expect, listProfiles, openApp,
  openParentCenter, parentTab, passStartGate, readSave, test, trackInto } from '../helpers';

test.describe('服务端多角色隔离', () => {

  test('第二个角色的进度和第一个互不影响；在家长中心切换角色后，原来那个角色别的窗口可以打开', async ({ page, context, issues }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小草莓' });
    await dismissGuide(page);
    const idA = (await currentCharacterId(page))!;
    const aBefore = (await readSave(page))!;
    expect(coinsOf(aBefore)).toBe(60);

    // ── 家长中心 → 新建第二个角色 ──
    await openParentCenter(page);
    await parentTab(page, /角色/);
    await expect(page.locator('.parent')).toContainText('全部角色（1 / 4）');
    await page.getByRole('button', { name: /新建角色/ }).click();
    await createCharacter(page, { nickname: '小云朵' }, true);
    await dismissGuide(page);
    const idB = (await currentCharacterId(page))!;
    expect(idB).not.toBe(idA);

    // 小云朵从零开始；小草莓的存档一个字节都没变
    await expect(page.locator('[data-hud="wallet"]')).toHaveAttribute('aria-label', /60 星光币/);
    const b = (await readSave(page))!;
    expect(b.profile?.nickname).toBe('小云朵');
    expect(coinsOf(b)).toBe(60);
    expect(b.quests.map((q) => q.templateId)).toEqual(['story_new_home']);
    const aAfter = (await readSave(page, idA))!;
    for (const key of ['profile', 'inventory', 'progress', 'quests', 'rooms', 'learning', 'pet'] as const) {
      expect(aAfter[key], `${key} 不应被第二个角色改动`).toEqual(aBefore[key]);
    }
    expect((await listProfiles(page)).map((p) => p.nickname).sort()).toEqual(['小云朵', '小草莓']);

    // ── 切回小草莓 ──
    await openParentCenter(page);
    await parentTab(page, /角色/);
    await page.locator('.profile-row', { hasText: '小草莓' }).getByRole('button', { name: /切换到这个角色/ }).click();
    await expect(page.locator('.room-editor')).toBeVisible();
    expect(await currentCharacterId(page)).toBe(idA);
    await expect(page.locator('[data-hud="wallet"]')).toHaveAttribute('aria-label', /60 星光币/);
    // 小云朵的存档也没被「切换」这个动作碰到
    expect((await readSave(page, idB))!.profile).toEqual(b.profile);

    // ── 切换角色后，小云朵的页签锁已经放开：另一个窗口能打开她 ──
    const other = await context.newPage();
    trackInto(issues, other);
    await other.goto(SUB);
    await other.getByRole('button', { name: '继续扮演小云朵' }).click();
    await passStartGate(other);
    await expect(other.locator('.room-editor')).toBeVisible();
    await expect(other.locator('[data-hud="wallet"]')).toHaveAttribute('aria-label', /60 星光币/);

    // 另一个窗口不会抢走当前写入资格，单独的接管测试覆盖确认分支。
    await expect(page.locator('.room-editor')).toBeVisible();
    await other.close();
    await page.bringToFront();
  });

  test('角色选择页使用云存档，隐藏存档文件入口', async ({ page }) => {
    await openApp(page);
    await expect(page.locator('.profiles')).toBeVisible();
    await expect(page.getByRole('button', { name: /选择存档文件|导入|恢复/ })).toHaveCount(0);
  });

});
