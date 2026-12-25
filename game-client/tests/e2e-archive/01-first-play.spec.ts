/**
 * 第一次打开游戏：孩子自己走完「建号 → 认识向导 → 摆家具 → 认识小伙伴 → 领奖励」，
 * 中途关掉页面再打开能接着来。全程不依赖任何已有存档。
 */
import {
  createCharacter,
  currentCharacterId,
  dismissGuide,
  dragBedAcross,
  expect,
  openApp,
  ownedFurnitureOf,
  passStartGate,
  placedIn,
  readSave,
  reloadAndContinue,
  roomOfSave,
  test,
} from '../e2e/helpers';

test('创建步骤导航在桌面和窄屏不遮挡标题 @frozen-device', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1302, height: 617 });
  await openApp(page);
  await page.getByRole('button', { name: /开始创建我的角色/ }).click();
  const progress = page.getByRole('list', { name: '创建进度' });
  await expect(progress.getByRole('listitem')).toHaveCount(6);

  for (const width of [1302, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1302 ? 617 : 844 });
    const labels = progress.locator('.step-dot-t:visible');
    await expect(labels).toHaveCount(width === 1302 ? 6 : 1);
    const fits = await progress.evaluate((list) => {
      const bounds = list.getBoundingClientRect();
      const title = list.nextElementSibling!.getBoundingClientRect();
      return bounds.bottom <= title.top && [...list.children].every((item) => {
        const pill = item.getBoundingClientRect();
        return item.scrollWidth <= item.clientWidth && item.scrollHeight <= item.clientHeight
          && pill.right <= bounds.right + 1 && pill.bottom <= bounds.bottom + 1;
      });
    });
    expect(fits, `${width}px 创建导航超出布局`).toBe(true);
    if (width !== 320) await page.screenshot({ path: testInfo.outputPath(`create-${width}.png`), animations: 'disabled' });
  }
});

test.describe('第一次进入（iPad）', () => {

  test('全新浏览器建号 → 向导带着摆家具、认识小伙伴 → 第一份奖励 → 刷新后回到原来的地方', async ({ page }) => {
    await openApp(page);
    await expect(page.getByRole('heading', { name: '星光公主梦幻小镇' })).toBeVisible();
    await expect(page.locator('.profile-card[data-profile]')).toHaveCount(0);
    // 角色选择页现在是标题 hero，不再有「进度默认保存在账号里」这句说明；云保存说明在登录页和家长中心（05、32 号用例）
    await expect(page.getByText('My Princess · My Room · My Pet · My Bakery')).toBeVisible();

    // ── 创建向导：名字、上一步、跳过可选项 ──
    await page.getByRole('button', { name: /开始创建我的角色/ }).click();
    await expect(page.locator('.step-title')).toHaveText('1. 我是谁');
    await page.locator('#nickname').fill('小草莓');
    await page.getByRole('button', { name: /随机童话名/ }).click();
    const randomName = await page.locator('#nickname').inputValue();
    expect(randomName.length).toBeGreaterThan(0);
    expect(randomName).not.toBe('小草莓');
    await page.locator('#nickname').fill('小草莓');
    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.step-title')).toHaveText('2. 我的样子');
    await page.getByRole('radio', { name: '可可' }).click();
    await page.getByRole('radio', { name: '双马尾' }).click();

    // 中途关掉页面：地址还在创建页，草稿自动保存，回来还在原来的那一步、选过的都还在
    await page.reload();
    await expect(page.locator('.create-layout')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.step-title')).toHaveText('2. 我的样子');
    await expect(page.locator('#nickname')).toHaveCount(0);
    await expect(page.getByRole('radio', { name: '可可' })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('radio', { name: '双马尾' })).toHaveAttribute('aria-checked', 'true');

    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.step-title')).toHaveText('3. 我的穿搭');
    await page.getByRole('radio', { name: '蓝色星河裙' }).click();
    await page.getByRole('radio', { name: '白色小皮鞋' }).click();
    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.step-title')).toHaveText('4. 我的小屋');
    await page.getByRole('button', { name: /上一步/ }).click();
    await expect(page.locator('.step-title')).toHaveText('3. 我的穿搭');
    await expect(page.getByRole('radio', { name: '蓝色星河裙' })).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: '跳过这一步 →' }).click();
    await expect(page.locator('.step-title')).toHaveText('4. 我的小屋');
    await page.getByRole('radio', { name: '花园小屋' }).click();

    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.step-title')).toHaveText('5. 第一位伙伴');
    await page.getByRole('radio', { name: /小狗/ }).click();
    await page.locator('#petname').fill('豆豆');
    await page.getByRole('button', { name: '下一步 →' }).click();
    await expect(page.locator('.summary')).toContainText('小草莓');
    await expect(page.locator('.summary')).toContainText('豆豆');
    await expect(page.locator('.summary')).toContainText('花园小屋');

    // 确认之前没有生成正式角色
    expect(await readSave(page)).toBeNull();
    await page.getByRole('button', { name: /拿到钥匙/ }).click();
    await passStartGate(page);
    await expect(page.locator('.room-editor')).toBeVisible({ timeout: 15_000 });

    const id = await currentCharacterId(page);
    expect(id).toBeTruthy();
    const save = (await readSave(page))!;
    expect(save.profile).toMatchObject({ characterId: id, nickname: '小草莓', themeId: 'garden' });
    expect(save.profile?.outfit).toMatchObject({ dress: 'dress_blue', shoes: 'shoes_white', hairStyle: 'hair_twin' });
    expect(save.profile?.appearance).toEqual({ skin: 'cocoa', eyes: 'violet' });
    expect(save.inventory).toMatchObject({ coins: 25, stars: 0 });
    expect(save.pet).toMatchObject({ kind: 'dog', name: '豆豆' });
    // 草稿已经用掉了（草稿按账号分键保存）
    expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('dreamtown.createDraft')).length)).toBe(0);
    // 新家自带的基础家具 + 挂钟都在房间里
    expect(roomOfSave(save, 'home').furniture.map((p) => p.furnitureId).sort()).toEqual(['bed', 'clock', 'lamp', 'rug', 'table']);
    expect(ownedFurnitureOf(save)).toHaveLength(14);

    // ── 向导自动出来打招呼 ──
    const guide = page.getByRole('dialog', { name: '新家的钥匙' });
    await expect(guide).toBeVisible({ timeout: 8000 });
    await expect(guide).toContainText('你好呀！我是米米兔');
    await guide.getByRole('button', { name: /你好呀/ }).click();
    await expect(guide).toContainText('先把小床');
    await guide.getByRole('button', { name: /去我的秘密小屋/ }).click();
    await expect(guide).toBeHidden();

    // ── 摆家具：拖动时只是预览，松手才保存 ──
    await page.getByRole('tab', { name: /摆家具/ }).click();
    const bedStart = placedIn((await readSave(page))!, 'home', 'f_bed')!;
    await dragBedAcross(page);
    // 撤销回到原来的位置
    await page.getByRole('button', { name: /撤销/ }).click();
    await expect.poll(async () => placedIn((await readSave(page))!, 'home', 'f_bed')).toMatchObject({ x: bedStart.x, y: bedStart.y });

    // ── 认识小伙伴 ──
    await page.getByRole('tab', { name: /互动/ }).click();
    await page.getByRole('button', { name: '照顾小伙伴豆豆' }).click();
    const pet = page.getByRole('dialog', { name: '我的小伙伴' });
    await expect(pet).toContainText('豆豆');
    await pet.getByRole('button', { name: /摸摸/ }).click();
    const reward = page.getByRole('dialog', { name: /完成：新家的钥匙/ });
    await expect(reward).toBeVisible();
    // 这一次操作里同时到账两笔奖励：新手故事 5 + 第一次和小伙伴互动 2
    await expect(reward).toContainText('+7 星星币');
    await expect(reward).toContainText('获得贴纸「新家钥匙」');

    // 建号 25 + 新手故事 5 + 第一次和小伙伴互动 2
    await expect(page.locator('[data-hud="coins"]')).toHaveText('32');
    const afterStory = (await readSave(page))!;
    expect(afterStory.inventory?.coins).toBe(32);
    expect(afterStory.pet?.affinity).toBe(1);
    // 讲完的故事从「进行中」移走，并记下完成标记（以后不能重复领奖）
    expect(afterStory.quests).toEqual([]);
    expect((afterStory.progress?.storyFlags as Record<string, boolean>)['done:story_new_home']).toBe(true);

    // ── 选「去做第一份甜品」，去魔法屋；刷新后故事停在这一步 ──
    await reward.getByRole('button', { name: /去做第一份甜品/ }).click();
    await expect(page.locator('.bakery')).toBeVisible();
    await expect(page.locator('.kitchen')).toBeVisible();

    await reloadAndContinue(page, '.bakery');
    const resumed = (await readSave(page))!;
    expect(resumed.quests.map((q) => q.templateId)).toEqual(['story_new_home_cook']);
    // 前三步已经做过（带着 3 步进度开始），到了魔法屋算完成第 4 步，现在等的是「做一份甜品」
    expect(resumed.quests[0]).toMatchObject({ status: 'active', scene: 'bakery', stepIndex: 4 });
    expect(resumed.profile?.lastScene).toBe('bakery');
    await expect(page.locator('.kitchen')).toBeVisible();
    await expect(page.locator('[data-hud="coins"]')).toHaveText('32');
  });

  test('回到角色选择页：角色卡片显示上次的场景和星星币，点「继续」回到那里', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小云朵' });
    await dismissGuide(page);
    await page.reload();
    await expect(page.locator('.room-editor')).toBeVisible();
    // 通过地址回到角色选择
    await page.evaluate(() => {
      window.location.hash = '/';
    });
    await expect(page.locator('.profile-card[data-profile]')).toHaveCount(1);
    const card = page.locator('.profile-card[data-profile]');
    await expect(card).toContainText('小云朵');
    await expect(card).toContainText('25 星星币');
    await expect(card.getByRole('button', { name: '继续扮演小云朵' })).toBeVisible();
    await card.getByRole('button', { name: /继续/ }).click();
    await passStartGate(page);
    await expect(page.locator('.room-editor')).toBeVisible();
  });
});
