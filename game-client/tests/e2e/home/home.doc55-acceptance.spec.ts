/**
 * 55 号 H-11 E01 / E02 / E03 / E10 真实浏览器验收（iPad Air 11 1180×820）。
 *
 * 每条用例都只通过孩子实际能点的界面操作：
 * - E01：新男孩创建 → 选裙 → 回退改女孩 → 选短裤 → 页内保留 → 付费款隔离 → 完成建号 → 账号草稿隔离 + 入口语音；
 * - E02：新男孩日常装进小屋 → 真实腿部骨骼 / 遮挡 → 衣柜换短袖 / 长袖 / 裙 → 鞋柜高帮 + 高筒袜 → 坐沙发 / 床 → 持伞行走 → 云保存后重载；
 * - E03：精品店魔镜试穿付费未拥有（不入篮、不扣款、不写存档）→ 购买一次扣款 → 自动穿戴 → 卧室衣柜保存预设 → 断网换装 → 重连同步 → 刷新恢复全部槽；
 * - E10：12 样板装（① 短袖短裤低帮 / 低袜）绕桌坐椅、持伞行走 / 开合 / 归还、脱鞋赤脚、手持魔杖 / 放下、超市推车禁 Skip 且还车后恢复偏好、没有幽灵碰撞。
 *
 * 这些用例证明的是真实交互与 DOM / 存档 / 云端结果，不替代 D12 人工视觉签收。
 */
import { pickCompactPanelItem } from '../domains/homeWardrobe';
import type { Locator, Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  SUB,
  closeAllDialogs,
  cloudRevisionOf,
  content,
  createCharacter,
  currentCharacterId,
  dismissGuide,
  expect,
  expectClip,
  fastTest as offlineTest,
  goHomeZone,
  gotoScene,
  loginAccount,
  openApp,
  outfitOf,
  ownedItemsOf,
  passStartGate,
  readEconomy,
  readSave,
  registerAccount,
  saveUntil,
  tapHomeProp,
  tapWhenClear,
  test,
  waitCloudSaved,
} from '../helpers';
import { whenSettled } from '../domains/fixture';
import { dismissRouteSticker, focusMarketStation, goMarketZone, leaveSupermarket, tapMarketStation } from '../domains/shopping';

const CLOTHING_SLOT_COUNT = 16;

/** 完整衣柜弹窗里选分类并翻页点物品（只负责选中，动作由调用方点二级菜单） */
async function pickWardrobeModalItem(shell: Locator, cat: string, itemId: string): Promise<Locator> {
  const tab = shell.locator(`[data-wb-cat="${cat}"]`);
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: scaledTimeout('UI_READY') });
  let found = false;
  for (let guard = 0; guard < 20; guard += 1) {
    if (await shell.locator(`[data-wb-item="${itemId}"]`).count()) {
      found = true;
      break;
    }
    const pager = shell.locator('[data-wb-pager]');
    if (!(await pager.count())) break;
    const buttons = pager.locator('button');
    const next = buttons.last();
    if (await next.isDisabled().catch(() => true)) break;
    await next.click();
  }
  expect(found, `完整衣柜 ${cat} 分类找不到物品 ${itemId}`).toBe(true);
  const tile = shell.locator(`[data-wb-item="${itemId}"]`).first();
  await tile.click();
  return shell.locator(`[data-wb-submenu="${itemId}"]`);
}

/** 断网 / 恢复场景里监听玩家根节点 class 变化（小屋 [data-entity="player"]，超市 .market-player） */
async function installPlayerClassObserver(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __xwClassLog?: string[]; __xwClassObs?: MutationObserver };
    w.__xwClassLog = [];
    w.__xwClassObs?.disconnect();
    const obs = new MutationObserver((records) => {
      for (const record of records) {
        const el = record.target as Element;
        if (!(el instanceof Element)) continue;
        if (!el.matches?.('[data-entity="player"], .market-player')) continue;
        const cls = el.getAttribute('class') ?? '';
        if (/\b(is-walking|is-skipping)\b/.test(cls)) w.__xwClassLog!.push(cls);
      }
    });
    obs.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
    w.__xwClassObs = obs;
  });
}

async function clearPlayerClassLog(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __xwClassLog?: string[] }).__xwClassLog = [];
  });
}

async function readPlayerClassLog(page: Page): Promise<string[]> {
  return page.evaluate(() => [...((window as unknown as { __xwClassLog?: string[] }).__xwClassLog ?? [])]);
}

/** 当前角色权威经济余额是否已经变成目标值（用于确认一次且仅一次扣款） */
async function waitEconomyCoins(page: Page, expected: number, message: string): Promise<void> {
  await expect
    .poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD'), message })
    .toBe(expected);
}

test.describe('55 号 H-11 E01：创建向导七步、草稿隔离与语音', () => {
  test.use({ testAccount: false });

  test('E01 男孩创建→选裙→改女孩→短裤→页内保留与付费款隔离→账号隔离→完成建号', async ({ page }, testInfo) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 360_000));
    await page.goto(SUB);
    const accountA = await registerAccount(page);
    await expect(page.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    // 账号 A：新档第 0 步必须明确选性别（无默认选中），选男孩 → 填名 → 穿搭选裙并核对预览
    await page.getByRole('button', { name: /开始创建我的角色|新建角色/ }).first().click();
    await expect(page.locator('.entry-shell[data-entry-page="create"]')).toBeVisible();
    await expect(page.locator('.step-dot').first()).toHaveAttribute('aria-current', 'step');
    const next = page.getByRole('button', { name: '下一步 →' });
    await expect(next).toBeDisabled();
    await expect(page.locator('[data-opt-id="boy"]')).toHaveAttribute('aria-checked', 'false');
    await expect(page.locator('[data-opt-id="girl"]')).toHaveAttribute('aria-checked', 'false');
    await page.locator('[data-opt-id="boy"]').click();
    await expect(next).toBeEnabled();
    await next.click();
    await page.locator('#nickname').fill('小草');
    await expect(page.locator('[data-preview="name"]')).toHaveText('小草');
    await next.click(); // 外貌
    await next.click(); // 穿搭
    await expect(page.locator('.step-dot').nth(3)).toHaveAttribute('aria-current', 'step');
    await page.locator('[data-opt-id="dress_galaxy_ball"]').click();
    await expect(page.locator('[data-opt-id="dress_galaxy_ball"]')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.create-preview-stage [data-garment="dress_galaxy_ball"]:visible').first()).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('e01-accountA-draft.png'), scale: 'css' });

    // 退出账号 A，注册账号 B：账号 B 看不到 A 的草稿，也不会带着 A 的选择进入创建
    await page.goto(SUB);
    await expect(page.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    await page.getByRole('button', { name: '退出登录' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '退出登录' }).click();
    await expect(page.locator('.auth')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    await registerAccount(page);
    await expect(page.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    // 账号 B 进入第 0 步：A 的草稿没有泄漏过来；入口语音真实播放 Boy / Choose your character / Girl
    await page.getByRole('button', { name: /开始创建我的角色|新建角色/ }).first().click();
    await expect(page.locator('.entry-shell[data-entry-page="create"]')).toBeVisible();
    await expect(page.locator('.step-dot').first()).toHaveAttribute('aria-current', 'step');
    await expect(page.locator('[data-opt-id="boy"]')).toHaveAttribute('aria-checked', 'false');
    await expect(page.locator('[data-opt-id="girl"]')).toHaveAttribute('aria-checked', 'false');
    await expect(next).toBeDisabled();
    await expect(page.locator('[data-preview="name"]')).not.toHaveText('小草');
    const stage = page.locator('.create-preview-stage');
    await expectClip(page, 'Choose your character.', () => page.locator('.step-title-replay-btn').click());
    await expectClip(page, 'Boy.', () => page.locator('[data-opt-id="boy"]').click());
    await expect(page.locator('[data-opt-id="boy"]')).toHaveAttribute('aria-checked', 'true');
    await expect(next).toBeEnabled();
    await expect(stage.locator('.rig-arm[data-body="boy"]:visible').first()).toBeVisible();
    await expect(stage.locator('.rig-arm[data-body="girl"]:visible')).toHaveCount(0);

    // 走到穿搭步选星河舞会裙 → 回退 3 步改成女孩：昵称 / 已手工选过的裙子保留
    await next.click();
    await page.locator('#nickname').fill('阿星');
    await expect(page.locator('[data-preview="name"]')).toHaveText('阿星');
    await next.click();
    await next.click();
    await expect(page.locator('.step-dot').nth(3)).toHaveAttribute('aria-current', 'step');
    await page.locator('[data-opt-id="dress_galaxy_ball"]').click();
    await expect(stage.locator('[data-garment="dress_galaxy_ball"]:visible').first()).toBeVisible();
    await expect(stage.locator('.rig-arm[data-body="boy"]:visible').first()).toBeVisible();
    const back = page.getByRole('button', { name: '← 上一步 Back' });
    for (let i = 0; i < 3; i += 1) await back.click();
    await expect(page.locator('.step-dot').first()).toHaveAttribute('aria-current', 'step');
    await expectClip(page, 'Girl.', () => page.locator('[data-opt-id="girl"]').click());
    await expect(page.locator('[data-opt-id="girl"]')).toHaveAttribute('aria-checked', 'true');
    await expect(stage.locator('.rig-arm[data-body="girl"]:visible').first()).toBeVisible();
    await expect(stage.locator('.rig-arm[data-body="boy"]:visible')).toHaveCount(0);
    await expect(stage.locator('[data-garment="dress_galaxy_ball"]:visible').first()).toBeVisible();

    // 回到穿搭步：选运动短裤与星星短袖会把隐藏的裙子互斥掉，预览真实显示上下装
    for (let i = 0; i < 3; i += 1) await next.click();
    await expect(page.locator('.step-dot').nth(3)).toHaveAttribute('aria-current', 'step');
    await page.locator('[data-opt-id="bottom_sport_shorts"]').click();
    await page.locator('[data-opt-id="top_plain_star"]').click();
    await expect(stage.locator('[data-garment="top_plain_star"]:visible').first()).toBeVisible();
    await expect(stage.locator('[data-garment="bottom_sport_shorts"]:visible').first()).toBeVisible();
    await expect(stage.locator('[data-garment="dress_galaxy_ball"]:visible')).toHaveCount(0);
    for (const id of ['dress_galaxy_ball', 'top_plain_star', 'bottom_sport_shorts']) {
      expect(content.item(id)?.price, `${id} 创建可用应是免费款`).toBe(0);
    }
    await page.screenshot({ path: testInfo.outputPath('e01-accountB-outfit.png'), scale: 'css' });
    // 未拥有的付费皇冠不进入建角选项；返回再前进后预览仍与本页选择一致。
    await expect(page.locator('[data-opt-id="crown_pearl"]')).toHaveCount(0);
    await back.click();
    await next.click();
    await expect(page.locator('[data-preview="name"]')).toHaveText('阿星');
    await expect(stage.locator('[data-garment="top_plain_star"]:visible').first()).toBeVisible();
    await expect(stage.locator('[data-garment="bottom_sport_shorts"]:visible').first()).toBeVisible();
    await next.click();
    await expect(page.locator('.step-dot').nth(4)).toHaveAttribute('aria-current', 'step');
    await next.click(); // 宠物
    await expect(page.locator('.step-dot').nth(5)).toHaveAttribute('aria-current', 'step');
    await next.click(); // 小镇确认
    await expect(page.locator('.step-dot').nth(6)).toHaveAttribute('aria-current', 'step');
    await expect(page.locator('.summary')).toContainText('阿星');
    await page.screenshot({ path: testInfo.outputPath('e01-accountB-summary.png'), scale: 'css' });
    await page.getByRole('button', { name: /拿到钥匙/ }).click();
    await passStartGate(page);
    await expect(page.locator('.room-editor')).toBeVisible({ timeout: scaledTimeout('UI_READY', 30_000) });
    await dismissGuide(page);
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });

    const saved = await saveUntil(page, (s) => s.profile?.nickname === '阿星', '完成建号后没有写入角色存档');
    expect(saved.profile?.appearance).toMatchObject({ bodyType: 'girl' });
    expect(outfitOf(saved)).toMatchObject({
      dress: 'dress_none',
      top: 'top_plain_star',
      bottom: 'bottom_sport_shorts',
      crown: 'crown_gold',
    });
    expect(ownedItemsOf(saved)).not.toContain('crown_pearl');

    // 重新登录账号 A，不带回任何已离开页面的草稿或 B 的角色。
    await page.goto(SUB);
    await expect(page.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    await page.getByRole('button', { name: '退出登录' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '退出登录' }).click();
    await expect(page.locator('.auth')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    await loginAccount(page, accountA.username, accountA.password);
    await expect(page.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
    await expect(page.locator('[data-profile]')).toHaveCount(0);
    await page.getByRole('button', { name: /开始创建我的角色|新建角色/ }).first().click();
    await expect(page.locator('.entry-shell[data-entry-page="create"]')).toBeVisible();
    await expect(page.locator('.step-dot').first()).toHaveAttribute('aria-current', 'step');
    await expect(next).toBeDisabled();
    await expect(page.locator('[data-preview="name"]')).not.toHaveText(/小草|阿星/);
  });
});

test('E02 新男孩日常装入屋→衣柜换装遮挡→鞋柜高帮高袜→坐沙发/床→持伞行走→重载', async ({ page }, testInfo) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 420_000));
  await openApp(page);
  await createCharacter(page, { bodyType: 'boy', nickname: '小星' });
  await dismissGuide(page);
  await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });

  const created = await saveUntil(page, (s) => s.profile?.nickname === '小星', '新男孩没有写入存档');
  expect(created.profile?.appearance, '新男孩外形应为 boy').toMatchObject({ bodyType: 'boy' });
  expect(outfitOf(created), '男孩默认日常装').toMatchObject({
    dress: 'dress_none',
    top: 'top_plain_star',
    bottom: 'bottom_denim_shorts',
    shoes: 'shoes_low_runner',
    socks: 'socks_crew_stripes',
  });

  const player = page.locator('[data-entity="player"]').first();
  // 腿部真实骨骼与默认衣裤层：两个身形模型来自真实 rig，而不是贴图切换
  await expect(player.locator('.rig-arm[data-body="boy"]:visible').first()).toBeVisible();
  await expect(player.locator('.rig-thigh:visible').first()).toBeVisible();
  await expect(player.locator('.rig-shin:visible').first()).toBeVisible();
  await expect(player.locator('.rig-foot:visible').first()).toBeVisible();
  await expect(player.locator('[data-garment="top_plain_star"]:visible').first()).toBeVisible();
  await expect(player.locator('[data-garment="bottom_denim_shorts"]:visible').first()).toBeVisible();
  await testInfo.attach('e02-boy-default', { body: await page.screenshot({ scale: 'css' }), contentType: 'image/png' });

  // 卧室衣柜：长袖卫衣（双段袖片）→ 短袖 → 裙子（隐藏上下装）→ 选下装清掉裙子并恢复上下装遮挡关系
  await goHomeZone(page, 'bedroom');
  await tapHomeProp(page, 'wardrobe');
  const panel = page.locator('[data-entity-panel="true"][data-target-id="builtin:wardrobe"]');
  await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });

  await pickCompactPanelItem(panel, 'top', 'top_hoodie_star', /Wear/);
  await saveUntil(page, (s) => outfitOf(s).top === 'top_hoodie_star' && outfitOf(s).dress === 'dress_none', '换长袖卫衣没有保存');
  await expect(player.locator('[data-garment="top_hoodie_star"]:visible').first()).toBeVisible();
  await expect(player.locator('.rig-sleeve-stroke[data-garment="top_hoodie_star"]:visible').first()).toBeVisible();
  await expect(player.locator('.rig-arm[data-body="boy"]:visible').first()).toBeVisible();

  await pickCompactPanelItem(panel, 'top', 'top_plain_star', /Wear/);
  await saveUntil(page, (s) => outfitOf(s).top === 'top_plain_star', '换短袖没有保存');
  await expect(player.locator('[data-garment="top_plain_star"]:visible').first()).toBeVisible();
  await expect(player.locator('[data-garment="top_hoodie_star"]:visible')).toHaveCount(0);
  await expect(player.locator('.rig-sleeve-stroke[data-garment="top_hoodie_star"]:visible')).toHaveCount(0);

  await pickCompactPanelItem(panel, 'dress', 'dress_galaxy_ball', /Wear/);
  await saveUntil(page, (s) => outfitOf(s).dress === 'dress_galaxy_ball', '换星河舞会裙没有保存');
  await expect(player.locator('[data-garment="dress_galaxy_ball"]:visible').first()).toBeVisible();
  await expect(player.locator('[data-garment="top_plain_star"]:visible, [data-garment="bottom_denim_shorts"]:visible')).toHaveCount(0);

  await pickCompactPanelItem(panel, 'bottom', 'bottom_sport_shorts', /Wear/);
  await saveUntil(page, (s) => {
    const o = outfitOf(s);
    return o.dress === 'dress_none' && o.bottom === 'bottom_sport_shorts';
  }, '选运动短裤应从裙子切回上下装');
  await expect(player.locator('[data-garment="dress_galaxy_ball"]:visible')).toHaveCount(0);
  await expect(player.locator('[data-garment="top_plain_star"]:visible').first()).toBeVisible();
  await expect(player.locator('[data-garment="bottom_sport_shorts"]:visible').first()).toBeVisible();

  await pickCompactPanelItem(panel, 'bottom', 'bottom_denim_shorts', /Wear/);
  await saveUntil(page, (s) => outfitOf(s).bottom === 'bottom_denim_shorts' && outfitOf(s).dress === 'dress_none', '换回牛仔短裤没有保存');
  await expect(player.locator('[data-garment="top_plain_star"]:visible').first()).toBeVisible();
  await expect(player.locator('[data-garment="bottom_denim_shorts"]:visible').first()).toBeVisible();
  await expect(player.locator('[data-garment="dress_galaxy_ball"]:visible')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('e02-wardrobe-outfit.png'), scale: 'css' });
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });

  // 玄关鞋柜：高帮帆布鞋 + 缎带高筒袜
  await goHomeZone(page, 'entryway');
  const cabinet = page.locator('[data-home-prop="entryway_shoe_cabinet"]');
  await whenSettled(cabinet);
  await cabinet.tap();
  const shoePanel = page.locator('[data-entity-panel="true"][data-target-id="builtin:entryway_shoe_cabinet"]');
  await expect(shoePanel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await pickCompactPanelItem(shoePanel, 'shoes', 'shoes_high_canvas', /Wear/);
  await saveUntil(page, (s) => outfitOf(s).shoes === 'shoes_high_canvas', '鞋柜换高帮帆布鞋没有保存');
  await pickCompactPanelItem(shoePanel, 'shoes', 'socks_knee_ribbon', /Wear/);
  await saveUntil(page, (s) => outfitOf(s).socks === 'socks_knee_ribbon', '鞋柜换缎带高筒袜没有保存');
  await expect(player.locator('.layer-shoe[data-shoe="shoes_high_canvas"]:visible').first()).toBeVisible();
  await expect(player.locator('.rig-shin:visible').first()).toBeVisible();
  await expect(player.locator('.rig-foot:visible').first()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('e02-shoes.png'), scale: 'css' });
  await page.keyboard.press('Escape');
  await expect(shoePanel).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });

  // 客厅背向沙发：朝上坐，靠背挡住下身（playerSortY < sofaSortY），再点站起
  await goHomeZone(page, 'living');
  const sofa = page.locator('.furn[data-id="welcome_sofa"]');
  await expect(sofa.locator('[data-sofa-back="true"]')).toHaveCount(1);
  await sofa.dispatchEvent('click');
  const seated = page.locator('[data-entity="player"][data-seat-kind="chair"][data-facing="up"]');
  await expect(seated).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  const sofaSortY = Number(await sofa.getAttribute('data-sort-y'));
  const playerSortY = Number(await seated.getAttribute('data-sort-y'));
  expect(playerSortY, '沙发靠背应遮挡坐姿下身').toBeLessThan(sofaSortY);
  await page.screenshot({ path: testInfo.outputPath('e02-sofa-sit.png'), scale: 'css' });
  await sofa.dispatchEvent('click');
  await expect(seated).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 8_000) });

  // 卧室大床：点床头躺下盖被子，再点一次起床
  await goHomeZone(page, 'bedroom');
  const bed = page.locator('[data-home-prop="bedroom_bed"]');
  await tapWhenClear(page, bed, { position: { x: 42, y: 18 } });
  await expect(page.locator('.bed-quilt-overlay[data-bed-quilt="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await page.screenshot({ path: testInfo.outputPath('e02-bed-sleep.png'), scale: 'css' });
  await tapWhenClear(page, bed, { position: { x: 42, y: 18 } });
  await expect(page.locator('.bed-quilt-overlay')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED') });

  // 玄关取伞：开伞持伞行走去厨房冰箱，全程手握雨伞；关掉冰箱菜单后云保存并重载
  await goHomeZone(page, 'entryway');
  const rack = page.locator('[data-home-prop="entryway_umbrella_rack"]');
  await whenSettled(rack);
  await rack.tap();
  await page.getByRole('button', { name: /Take with right hand/i }).tap();
  await expect(page.locator('[data-handheld-id="umbrella_basic"][data-hand="right"]:visible').first()).toBeVisible();
  await expect(rack.locator('[data-rack-umbrella]')).toBeHidden();
  await page.evaluate(() => {
    const w = window as unknown as { __xwUmbrellaWalk?: number; __xwUmbrellaTimer?: number };
    w.__xwUmbrellaWalk = 0;
    clearInterval(w.__xwUmbrellaTimer);
    w.__xwUmbrellaTimer = window.setInterval(() => {
      const p = document.querySelector('[data-entity="player"]');
      if (p?.classList.contains('is-walking') && document.querySelector('[data-handheld-id="umbrella_basic"][data-hand="right"]')) {
        w.__xwUmbrellaWalk = (w.__xwUmbrellaWalk ?? 0) + 1;
      }
    }, 30);
  });
  await goHomeZone(page, 'kitchen');
  await tapHomeProp(page, 'fridge');
  await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  const umbrellaWalk = await page.evaluate(() => {
    const w = window as unknown as { __xwUmbrellaWalk?: number; __xwUmbrellaTimer?: number };
    clearInterval(w.__xwUmbrellaTimer);
    return w.__xwUmbrellaWalk ?? 0;
  });
  expect(umbrellaWalk, '持伞行走期间雨伞应一直在手中').toBeGreaterThan(0);
  await expect(page.locator('[data-handheld-id="umbrella_basic"][data-hand="right"]:visible').first()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('e02-umbrella-walk.png'), scale: 'css' });
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });

  await waitCloudSaved(page, 1, { message: 'E02 改衣、鞋袜与持伞没有同步到云端' });
  await page.reload();
  await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  await dismissGuide(page);
  const reloaded = await saveUntil(page, (s) => s.profile?.nickname === '小星', '重载后读不到角色存档');
  expect(reloaded.profile?.appearance, '重载后仍是男孩身形').toMatchObject({ bodyType: 'boy' });
  expect(outfitOf(reloaded), '重载后衣鞋袜保持').toMatchObject({
    dress: 'dress_none',
    top: 'top_plain_star',
    bottom: 'bottom_denim_shorts',
    shoes: 'shoes_high_canvas',
    socks: 'socks_knee_ribbon',
  });
  const playerAfter = page.locator('[data-entity="player"]').first();
  await expect(playerAfter.locator('.rig-arm[data-body="boy"]:visible').first()).toBeVisible();
  await expect(playerAfter.locator('.rig-thigh:visible').first()).toBeVisible();
  await expect(playerAfter.locator('.rig-shin:visible').first()).toBeVisible();
  await expect(playerAfter.locator('.rig-foot:visible').first()).toBeVisible();
  await expect(playerAfter.locator('[data-garment="top_plain_star"]:visible').first()).toBeVisible();
  await expect(playerAfter.locator('[data-garment="bottom_denim_shorts"]:visible').first()).toBeVisible();
  await expect(playerAfter.locator('.layer-shoe[data-shoe="shoes_high_canvas"]:visible').first()).toBeVisible();
  await expect(playerAfter.locator('[data-handheld-id="umbrella_basic"][data-hand="right"]:visible').first()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('e02-reload.png'), scale: 'css' });
});

offlineTest('E03 精品店魔镜试穿不扣款→购买一次扣款→保存预设→断网换装→重连同步→刷新恢复', async ({ page, context }, testInfo) => {
  offlineTest.setTimeout(scaledTimeout('TEST_TOTAL', 480_000));
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await gotoScene(page, 'boutique');
  await expect(page.locator('.boutique-scene')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  await expect(page.locator('[data-btq-rack]')).toHaveCount(4);

  const initial = await saveUntil(page, (s) => !!s.profile?.characterId, '精品店没有读到当前角色存档');
  expect(ownedItemsOf(initial)).not.toContain('top_sweater_heart');
  const initialOutfit = outfitOf(initial);
  const beforeCoins = (await readEconomy(page)).coins;

  // 魔镜试穿付费未拥有毛衣：只改预览，不进购物篮、不改存档、不扣款
  await page.locator('[data-btq-clothes-filter="top"]').click();
  await page.locator('[data-btq-mirror="true"]').click();
  await expect(page.locator('.wardrobe-shell[data-mode="tryon"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  await pickWardrobeModalItem(page.locator('.wardrobe-shell'), 'top', 'top_sweater_heart');
  await expect(page.locator('.wardrobe-stage [data-garment="top_sweater_heart"]:visible').first()).toBeVisible();
  await expect(page.locator('.wardrobe-left-actions').getByRole('button', { name: /Add to Basket|放入购物篮/ })).toBeVisible();
  await expect(page.locator('.cart-chip')).toHaveCount(0);
  await expect(page.locator('.shop-total-pill')).toContainText(/Basket: 0|共 0 件/);
  expect(outfitOf((await readSave(page))!)).toEqual(initialOutfit);
  expect(ownedItemsOf((await readSave(page))!)).not.toContain('top_sweater_heart');
  expect((await readEconomy(page)).coins).toBe(beforeCoins);
  await page.screenshot({ path: testInfo.outputPath('e03-mirror-tryon.png'), scale: 'css' });
  // 试穿取消后同样没有副作用
  await closeAllDialogs(page);
  await expect(page.locator('.wardrobe-shell')).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });
  await expect(page.locator('.cart-chip')).toHaveCount(0);
  expect(outfitOf((await readSave(page))!)).toEqual(initialOutfit);
  expect(ownedItemsOf((await readSave(page))!)).not.toContain('top_sweater_heart');
  expect((await readEconomy(page)).coins).toBe(beforeCoins);

  // 正常购买：加购 → 算总价 14 → 钱包付 14 → 完成弹窗 → 一次扣款 → 自动穿戴
  await page.locator('[data-btq-clothes-filter="top"]').click();
  await page.locator('[data-btq-item="top_sweater_heart"]').click();
  await expect(page.locator('.cart-chip')).toHaveCount(1);
  await expect(page.locator('.shop-total-pill')).toContainText('14');
  await page.locator('[data-btq-checkout="true"]').click();
  const checkout = page.locator('.modal-checkout');
  await expect(checkout).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
  await expect(checkout.locator('.checkout-item-row')).toHaveCount(1);
  expect((await readEconomy(page)).coins, '打开收银台不代表已扣款').toBe(beforeCoins);
  await checkout.locator('.checkout-key', { hasText: /^1$/ }).tap();
  await checkout.locator('.checkout-key', { hasText: /^4$/ }).tap();
  await checkout.locator('.checkout-confirm-btn').tap();
  await expect(checkout.locator('.checkout-pay-btn')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  const denoms: Array<[string, number]> = [
    ['bill_50', 50], ['bill_20', 20], ['bill_10', 10], ['bill_5', 5], ['coin_5', 5], ['coin_2', 2], ['coin_1', 1],
  ];
  let remaining = 14;
  for (const [id, value] of denoms) {
    while (remaining >= value) {
      const btn = checkout.locator(`[data-wallet-denom-id="${id}"]:not([disabled])`);
      if (!(await btn.count())) throw new Error(`钱包里没有可用的 ${id} 面额`);
      await btn.tap();
      remaining -= value;
    }
  }
  expect(remaining).toBe(0);
  await checkout.locator('.checkout-pay-btn').tap();
  await expect(checkout.locator('.checkout-done-box')).toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD') });
  await expect(checkout).toBeHidden({ timeout: scaledTimeout('UI_READY', 15_000) });
  const afterBuy = await saveUntil(
    page,
    (s) => ownedItemsOf(s).includes('top_sweater_heart') && outfitOf(s).top === 'top_sweater_heart',
    '购买后没有写入拥有物品并自动穿戴',
    scaledTimeout('SAVE_CLOUD'),
  );
  expect(outfitOf(afterBuy)).toMatchObject({ top: 'top_sweater_heart', dress: 'dress_none' });
  await waitEconomyCoins(page, beforeCoins - 14, '购买毛衣应只扣款 14 币');
  await expect(page.locator('.cart-chip')).toHaveCount(0);
  const boughtOutfit = outfitOf(afterBuy);
  await page.screenshot({ path: testInfo.outputPath('e03-bought.png'), scale: 'css' });

  // 回小屋卧室完整衣柜：保存搭配方案「毛衣日」，缩略图与 16 槽存档一致
  await gotoScene(page, 'home');
  await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  await dismissGuide(page);
  await goHomeZone(page, 'bedroom');
  await tapHomeProp(page, 'wardrobe');
  const compactPanel = page.locator('[data-entity-panel="true"][data-target-id="builtin:wardrobe"]');
  await expect(compactPanel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await compactPanel.locator('[data-oam-more="true"]').click();
  await expect(page.locator('.wardrobe-shell[data-mode="wardrobe"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  await page.locator('[data-wardrobe-presets="true"]').click();
  const presets = page.locator('[data-outfit-presets-modal="true"]');
  await expect(presets).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  await presets.locator('input[aria-label="Outfit name 搭配方案名称"]').fill('毛衣日');
  await page.locator('[data-outfit-preset-save="true"]').click();
  const savedPreset = await saveUntil(page, (s) => {
    const list = s.inventory?.presets as Array<{ name: string; outfit: Record<string, string> }> | undefined;
    return Array.isArray(list) && list.length === 1 && list[0].name === '毛衣日';
  }, '搭配方案没有保存');
  const presetsList = savedPreset.inventory?.presets as Array<{ id: string; name: string; outfit: Record<string, string> }>;
  expect(presetsList).toHaveLength(1);
  expect(Object.keys(presetsList[0].outfit)).toHaveLength(CLOTHING_SLOT_COUNT);
  expect(presetsList[0].outfit).toEqual(boughtOutfit);
  await expect(presets.locator('.preset-row[data-preset-id]')).toHaveCount(1);
  await expect(presets.locator('.preset-name')).toHaveText('毛衣日');
  await expect(presets.locator('.preset-thumb svg')).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('e03-preset-saved.png'), scale: 'css' });
  await page.getByRole('button', { name: /Got It|知道啦/ }).last().click();
  await expect(presets).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });
  await closeAllDialogs(page);
  await expect(page.locator('.wardrobe-shell')).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });

  // 先把衣服换走（短袖 + 牛仔短裤），再去美容院断网应用预设，证明恢复的是全部 16 槽
  // 人还站在衣柜正前方，点衣柜露出来的右上角（不要求中心无遮挡）
  const wardrobeProp = page.locator('[data-home-prop="wardrobe"]');
  const wardrobeBox = (await wardrobeProp.boundingBox())!;
  await tapWhenClear(page, wardrobeProp, {
    position: { x: wardrobeBox.width * 0.78, y: wardrobeBox.height * 0.2 },
    message: '衣柜露出的右上角点不到',
  });
  await expect(compactPanel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await pickCompactPanelItem(compactPanel, 'top', 'top_plain_star', /Wear/);
  await saveUntil(page, (s) => outfitOf(s).top === 'top_plain_star', '换走毛衣没有保存');
  await pickCompactPanelItem(compactPanel, 'bottom', 'bottom_denim_shorts', /Wear/);
  await saveUntil(page, (s) => outfitOf(s).bottom === 'bottom_denim_shorts', '换牛仔短裤没有保存');
  await page.keyboard.press('Escape');
  await expect(compactPanel).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });

  await gotoScene(page, 'salon');
  await expect(page.locator('.salon')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  await waitCloudSaved(page, 1, { message: '进美容院前本地改动没有同步完成' });
  const characterId = (await currentCharacterId(page))!;
  const revBefore = await cloudRevisionOf(page, characterId);

  await context.setOffline(true);
  await page.getByRole('button', { name: /Outfit Presets|搭配方案/ }).first().click();
  const salonPresets = page.locator('[data-outfit-presets-modal="true"]');
  await expect(salonPresets).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  await expect(salonPresets.locator('.preset-thumb[aria-label="Apply outfit 毛衣日"]')).toBeVisible();
  await salonPresets.locator('.preset-thumb[aria-label="Apply outfit 毛衣日"]').click();
  const matchesPreset = (outfit: Record<string, string>) =>
    Object.keys(boughtOutfit).every((slot) => outfit[slot] === boughtOutfit[slot]);
  const offlineApplied = await saveUntil(page, (s) => matchesPreset(outfitOf(s)), '断网应用预设没有恢复全部槽位');
  expect(outfitOf(offlineApplied)).toEqual(boughtOutfit);
  await page.getByRole('button', { name: /Got It|知道啦/ }).last().click();
  await expect(salonPresets).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });
  await context.setOffline(false);
  await waitCloudSaved(page, revBefore + 1, { message: '重连后断网期间的预设应用没有上传到云端' });
  await waitEconomyCoins(page, beforeCoins - 14, '试穿 / 预设 / 重连后仍应只扣一次 14 币');

  // 刷新美容院：恢复的整套穿搭、预设与拥有物品都还在
  await page.reload();
  await expect(page.locator('.salon')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  const afterReload = await saveUntil(page, (s) => matchesPreset(outfitOf(s)), '刷新后预设恢复的穿搭丢失');
  expect(outfitOf(afterReload)).toEqual(boughtOutfit);
  expect(ownedItemsOf(afterReload)).toContain('top_sweater_heart');
  const presetsAfter = afterReload.inventory?.presets as Array<{ name: string; outfit: Record<string, string> }>;
  expect(presetsAfter).toHaveLength(1);
  expect(presetsAfter[0]).toMatchObject({ name: '毛衣日', outfit: boughtOutfit });
  await page.getByRole('button', { name: /Outfit Presets|搭配方案/ }).first().click();
  await expect(page.locator('[data-outfit-presets-modal="true"] .preset-thumb svg')).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath('e03-reload.png'), scale: 'css' });
  await page.getByRole('button', { name: /Got It|知道啦/ }).last().click();
  await waitEconomyCoins(page, beforeCoins - 14, '刷新后余额应保持只扣一次 14 币');
});

test('E10 样板装绕桌坐椅、持伞、脱鞋、手持落地/收纳、超市推车禁 Skip 并恢复偏好、无幽灵碰撞', async ({ page }, testInfo) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 480_000));
  // 12 样板装①：短袖短裤低帮 / 低袜，用真实男孩角色完成所有实体交互
  await openApp(page);
  await createCharacter(page, { bodyType: 'boy', nickname: '小步' });
  await dismissGuide(page);
  await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
  await saveUntil(page, (s) => s.profile?.nickname === '小步', '样板角色没有保存');
  await installPlayerClassObserver(page);

  // 在人物动作菜单打开 Skip（选中态 aria-pressed=true），关掉菜单后点沙发开始走路
  const player = page.locator('[data-entity="player"]').first();
  const playerMenu = page.locator('[data-target-id="actor:player"]');
  await player.dispatchEvent('click');
  await expect(playerMenu).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  const skipBtn = playerMenu.locator('[data-oam-action="skip"]');
  for (let i = 0; i < 4 && !(await skipBtn.isVisible()); i += 1) await playerMenu.locator('[data-oam-next="true"]').tap();
  await expect(skipBtn).toBeVisible();
  await skipBtn.tap();
  // 执行动作后菜单关闭；重新打开人物菜单确认 Skip 仍为选中态，再关掉
  await expect(playerMenu).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });
  await player.dispatchEvent('click');
  await expect(playerMenu).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  for (let i = 0; i < 4 && !(await skipBtn.isVisible()); i += 1) await playerMenu.locator('[data-oam-next="true"]').tap();
  await expect(skipBtn).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(playerMenu).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });

  await clearPlayerClassLog(page);
  const sofa = page.locator('.furn[data-id="welcome_sofa"]');
  await sofa.dispatchEvent('click');
  const seated = page.locator('[data-entity="player"][data-seat-kind="chair"]');
  await expect(seated).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  const homeWalkLog = await readPlayerClassLog(page);
  expect(homeWalkLog.some((cls) => /\bis-walking\b/.test(cls) && /\bis-skipping\b/.test(cls)), '小屋开 Skip 后走路应同时带 is-skipping').toBe(true);
  await sofa.dispatchEvent('click');
  await expect(seated).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 8_000) });

  // 绕桌坐两张餐椅：左椅朝右、右椅朝左，能坐下也能站起，没有幽灵碰撞或卡住
  await goHomeZone(page, 'kitchen');
  for (const [propId, facing] of [['kitchen_chair', 'right'], ['kitchen_chair_right', 'left']] as const) {
    const chair = page.locator(`[data-home-prop="${propId}"]`);
    await expect(chair).toBeVisible();
    const wantSeat = page.locator(`[data-entity="player"][data-seat-kind="chair"][data-facing="${facing}"]`);
    await chair.dispatchEvent('click');
    await expect(wantSeat).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
    await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`e10-${propId}-sit.png`), scale: 'css' });
    await chair.dispatchEvent('click');
    await expect(wantSeat).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 10_000) });
  }

  // 玄关取伞 → 持伞走到厨房冰箱（握点与人物一致）→ 开合收纳回伞架
  await goHomeZone(page, 'entryway');
  const rack = page.locator('[data-home-prop="entryway_umbrella_rack"]');
  await whenSettled(rack);
  await rack.tap();
  await page.getByRole('button', { name: /Take with right hand/i }).tap();
  await expect(page.locator('[data-handheld-id="umbrella_basic"][data-hand="right"]:visible').first()).toBeVisible();
  await expect(rack.locator('[data-rack-umbrella]')).toBeHidden();
  await goHomeZone(page, 'kitchen');
  await tapHomeProp(page, 'fridge');
  await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await expect(page.locator('[data-handheld-id="umbrella_basic"][data-hand="right"]:visible').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });
  await goHomeZone(page, 'entryway');
  await whenSettled(rack);
  await rack.tap();
  await page.getByRole('button', { name: /Close umbrella/i }).tap();
  await expect(page.locator('[data-handheld-id="umbrella_folded"][data-hand="right"]:visible').first()).toBeVisible();
  await rack.tap();
  await page.getByRole('button', { name: /Open umbrella/i }).tap();
  await expect(page.locator('[data-handheld-id="umbrella_basic"][data-hand="right"]:visible').first()).toBeVisible();
  await rack.tap();
  await page.getByRole('button', { name: /Put it back/i }).tap();
  await expect(page.locator('[data-handheld-id^="umbrella_"]')).toHaveCount(0);
  await expect(rack.locator('[data-rack-umbrella]')).toBeVisible();

  // 玄关鞋柜脱鞋：真实赤脚足部（data-footwear="bare"），再穿回复原
  const cabinet = page.locator('[data-home-prop="entryway_shoe_cabinet"]');
  await cabinet.tap();
  const shoePanel = page.locator('[data-entity-panel="true"][data-target-id="builtin:entryway_shoe_cabinet"]');
  await expect(shoePanel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await pickCompactPanelItem(shoePanel, 'shoes', 'shoes_low_runner', /Take Off/);
  await saveUntil(page, (s) => outfitOf(s).shoes === 'shoes_none', '脱鞋没有保存');
  // 只脱鞋还剩低袜：脚上真实是袜层；连袜子一起脱下才到赤脚 bare
  await expect(page.locator('[data-entity="player"] [data-footwear="sock"]:visible').first()).toBeVisible();
  await pickCompactPanelItem(shoePanel, 'shoes', 'socks_crew_stripes', /Take Off/);
  await saveUntil(page, (s) => outfitOf(s).socks === 'socks_none', '脱袜没有保存');
  await expect(page.locator('[data-entity="player"] [data-footwear="bare"]:visible').first()).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('e10-barefoot.png'), scale: 'css' });
  await pickCompactPanelItem(shoePanel, 'shoes', 'socks_crew_stripes', /Wear/);
  await saveUntil(page, (s) => outfitOf(s).socks === 'socks_crew_stripes', '穿回低袜没有保存');
  await pickCompactPanelItem(shoePanel, 'shoes', 'shoes_low_runner', /Wear/);
  await saveUntil(page, (s) => outfitOf(s).shoes === 'shoes_low_runner', '穿回低帮鞋没有保存');
  await expect(page.locator('[data-entity="player"] [data-footwear="bare"]:visible')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(shoePanel).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });

  // 卧室完整衣柜手持物：左手拿星星魔法棒 → 渲染握持层 → 左手放下 → 握持层消失
  const handsOf = (save: Awaited<ReturnType<typeof readSave>>) =>
    ((save?.inventory as Record<string, unknown> | undefined)?.physical as { hands?: { left_hand?: { kind?: string; itemId?: string } | null } } | undefined)?.hands;
  await goHomeZone(page, 'bedroom');
  await tapHomeProp(page, 'wardrobe');
  const compactPanel = page.locator('[data-entity-panel="true"][data-target-id="builtin:wardrobe"]');
  await expect(compactPanel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await compactPanel.locator('[data-oam-more="true"]').click();
  await expect(page.locator('.wardrobe-shell[data-mode="wardrobe"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  const wandSub = await pickWardrobeModalItem(page.locator('.wardrobe-shell'), 'handhelds', 'wand_star');
  await expect(wandSub).toBeVisible();
  await wandSub.locator('button', { hasText: /Hold in Left Hand/i }).click();
  await saveUntil(page, (s) => {
    const h = handsOf(s);
    return h?.left_hand?.kind === 'wand' && h?.left_hand?.itemId === 'wand_star';
  }, '左手拿星星魔法棒没有保存');
  await expect(wandSub.locator('button', { hasText: /Put Down Left/i })).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
  await expect(page.locator('[data-entity="player"] [data-handheld-id="wand_star"][data-hand="left"]:visible').first()).toBeVisible();
  await wandSub.locator('button', { hasText: /Put Down Left/i }).click();
  await saveUntil(page, (s) => {
    const h = handsOf(s);
    return h?.left_hand?.kind !== 'wand';
  }, '左手放下魔法棒没有保存');
  await expect(page.locator('[data-entity="player"] [data-handheld-id="wand_star"]')).toHaveCount(0);
  await closeAllDialogs(page);
  await expect(page.locator('.wardrobe-shell')).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });

  // 超市：推车时拒绝 Skip（真实走路，无幽灵碰撞），还车后 Skip 偏好恢复
  await gotoScene(page, 'supermarket');
  await expect(page.locator('[data-market-scene="v5-2d"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  await expect(page.locator('[data-market-sku]')).toHaveCount(29);
  await dismissRouteSticker(page);
  const status = page.locator('[data-scene-status-slot="true"]');
  await expect(status).toContainText(/Customer · Entrance|入口未借车/);
  const marketPlayer = page.locator('.market-player');
  await expect(page.locator('[data-market-station="cart_rack"]')).toBeInViewport({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await tapMarketStation(page, 'cart_rack');
  await expect(status).toContainText(/Cart \(0\)|购物车\(0\)/, { timeout: scaledTimeout('SAVE_CLOUD', 30_000) });

  // 推车走到收银台：分区导航是线性模式（只显示相邻分区），入口到收银隔着「双排卖场」，goMarketZone 一站站切过去
  const counter = page.locator('[data-market-station="checkout_counter"]');
  const marketMenu = page.locator('[data-object-menu="true"]');
  await goMarketZone(page, 'checkout');
  await expect(counter).toBeInViewport({ ratio: 1, timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await clearPlayerClassLog(page);
  const startTransform = await marketPlayer.getAttribute('transform');
  await tapMarketStation(page, 'checkout_counter');
  await expect(marketMenu).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0);
  expect(await marketPlayer.getAttribute('transform'), '推车应真实走到收银台，不能卡在原地（幽灵碰撞）').not.toBe(startTransform);
  const cartWalkLog = await readPlayerClassLog(page);
  const cartWalking = cartWalkLog.filter((cls) => /\bis-walking\b/.test(cls));
  expect(cartWalking.length, '推车行走应出现 is-walking').toBeGreaterThan(0);
  for (const cls of cartWalking) expect(cls, '推车时不应同时带 is-skipping').not.toMatch(/\bis-skipping\b/);

  // 空车在阿阳这里拿放行条 → 穿收银出口小门走到出口走廊的还车区还车：状态回到入口未借车、身上的手推车消失
  // （入口单向闸不能逆行，回入口车架还车已走不通；现在的动线是收银台空车放行 → 出口走廊还车）
  const emptyPass = page.locator('[data-oam-action="leo_empty_pass"]');
  for (let i = 0; i < 4 && !(await emptyPass.isVisible().catch(() => false)); i += 1) {
    const next = page.locator('[data-oam-next="true"]');
    if (await next.isVisible().catch(() => false)) await next.tap();
    else await expect(emptyPass.or(next).first()).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  }
  await expect(emptyPass).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await emptyPass.tap();
  await expect(marketMenu).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });
  await focusMarketStation(page, 'cart_return', 360);
  await tapMarketStation(page, 'cart_return');
  // 还车后手推车从身上消失、状态槽不再显示「购物车(n)」；空车放行许可还带着，顶部这时显示「空车放行」
  await expect(marketPlayer.locator('.prop-cart-side, .prop-cart-up, .prop-cart-down')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  await expect(status).not.toContainText(/Cart \(|购物车\(/);
  await page.screenshot({ path: testInfo.outputPath('e10-supermarket.png'), scale: 'css' });

  // 还车后从出口大门回小镇：无手推车走路应恢复 Skip 偏好
  await clearPlayerClassLog(page);
  await leaveSupermarket(page);
  const freeWalkLog = await readPlayerClassLog(page);
  expect(freeWalkLog.some((cls) => /\bis-walking\b/.test(cls) && /\bis-skipping\b/.test(cls)), '还车后无手推车应恢复 Skip 偏好').toBe(true);
});
