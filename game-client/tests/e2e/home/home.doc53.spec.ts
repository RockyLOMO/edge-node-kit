import { HOME_ENTRY_ARRIVAL } from '../../../src/core/scene/mapRegistry';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  SUB,
  coinsOf,
  createCharacter,
  closeAllDialogs,
  dismissGuide,
  expect,
  gotoScene,
  lastClipAfter,
  openApp,
  ownedFurnitureOf,
  readSave,
  registerAccount,
  reloadAndContinue,
  test,
  waitCloudSaved,
} from '../helpers';
import { openScene } from '../domains/fixture';
import { weatherDto, injectWeather } from '../weatherFixture';

test.beforeEach(async ({ page }) => {
  const noon = new Date().setHours(12, 0, 0, 0);
  await page.clock.install({ time: noon });
  await injectWeather(page, weatherDto('clear', 0, 24, '上海'), undefined, noon);
});


test('新家和四张只读绘本地图 @home', async ({ page }, info) => {
  await page.addLocatorHandler(page.getByRole('dialog', { name: /获得新贴纸/ }), async dialog => {
    await dialog.getByRole('button', { name: /关闭/ }).tap();
  });
  await openScene(page);
  await expect(page.locator('.room-editor [data-tv-screen]').first()).toBeInViewport();
  await page.screenshot({ scale: 'css', path: info.outputPath('arrival.png') });
  let totalOverviewSvgBytes = 0;
  for (const scene of ['home', 'town', 'supermarket', 'bank']) {
    if (scene !== 'home') await gotoScene(page, scene);
    await page.locator('[data-open-map="true"]').tap();
    const map = page.locator('[data-map-overview][data-readonly="true"]');
    await expect(map).toHaveAttribute('data-map-overview', scene);
    await expect(map.locator('[data-mo-player]')).toBeVisible();
    await expect(map.locator('[data-mo-landmark]').first()).toBeVisible();
    await map.evaluate(async node => {
      await Promise.all(node.closest('.modal-backdrop')!.getAnimations({ subtree: true })
        .filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})));
    });
    await page.screenshot({ scale: 'css', path: info.outputPath(scene + '.png') });
    totalOverviewSvgBytes += await map.locator('.mo-svg-node').evaluate((svg) => {
      (window as unknown as { __moSvgCheckNode?: Element }).__moSvgCheckNode = svg;
      return svg.outerHTML.length * 2;
    });
    const spoken = await lastClipAfter(page, () => map.locator('[data-mo-speak-zone]').first().tap());
    expect(spoken).not.toBe('');
    const marker = map.locator('[data-mo-player]');
    const x = await marker.getAttribute('data-player-x');
    await map.getByRole('button', { name: /Zoom in/ }).tap();
    await expect(map.locator('.mo-canvas-inner')).toHaveAttribute('style', /125%/);
    await expect(marker).toHaveAttribute('data-player-x', x!);
    // 缩放不得重建完整 SVG 节点
    const sameSvgNode = await map.locator('.mo-svg-node').evaluate((svg) => svg === (window as unknown as { __moSvgCheckNode?: Element }).__moSvgCheckNode);
    expect(sameSvgNode).toBe(true);
    await map.locator('[data-mo-speak-zone]').last().tap();
    await closeAllDialogs(page);
    await expect(map).toHaveCount(0);
  }
  expect(totalOverviewSvgBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
});

const starters = [
  ['小猫咪', 'cat_tree'], ['小兔子', 'toy_tunnel'], ['小狗', 'dog_cushion'], ['小黄鸭', 'duck_nest'],
] as const;
for (const theme of ['草莓小屋', '星空小屋', '花园小屋']) {
  for (const [pet, target] of starters) {
    test(`53 ${theme} · ${pet} 初次客厅 @home`, async ({ page }, info) => {
      await openApp(page);
      await createCharacter(page, { theme: new RegExp(theme), pet: new RegExp(pet) });
      const room = page.locator('.room-editor.is-live-home');
      for (const id of ['sofa', 'tv_console', 'rug', target]) {
        await expect(room.locator(`.furn[data-def="${id}"]`).first()).toBeInViewport();
      }
      await expect(room.locator('.furn[data-def="bed"], .furn[data-def="wardrobe"]')).toHaveCount(0);
      await page.screenshot({ scale: 'css', path: info.outputPath('first.png') });
      await room.locator('[data-tv-screen]').first().tap();
      await expect(room.locator('video,iframe')).toHaveCount(0);
    });
  }
}

test('53 号 E02 / E04 / E06 / E07 / E08：新老档不覆盖、推荐布局取消应用、10 次开关地图零泄漏与切角缓存隔离 @home', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  await page.addLocatorHandler(page.getByRole('dialog', { name: /获得新贴纸/ }), async (dialog) => {
    await dialog.getByRole('button', { name: /关闭/ }).tap();
  });

  await page.goto(SUB);
  await registerAccount(page);
  await createCharacter(page, { nickname: '茶茶', theme: /草莓小屋/, pet: /小猫咪/ });
  await dismissGuide(page);
  await closeAllDialogs(page);
  const room = page.locator('.room-editor.is-live-home');
  await expect(room.locator('.furn[data-def="tv_console"]').first()).toBeInViewport();
  await expect(room.locator('.furn[data-def="cat_tree"]').first()).toBeInViewport();

  // E02/E03：点电视读英文且不放视频，不额外发币
  const snap0 = (await readSave(page))!;
  const coins0 = coinsOf(snap0);
  const furnInv0 = ownedFurnitureOf(snap0).length;
  const tvClip = await lastClipAfter(page, () => room.locator('[data-tv-screen]').first().tap());
  expect(tvClip).not.toBe('');
  await expect(room.locator('video,iframe')).toHaveCount(0);
  expect(coinsOf((await readSave(page))!)).toBe(coins0);

  // E04：退出重进不重播客厅首次欢迎（走登记的玄关入口）且原布局保留
  await waitCloudSaved(page);
  await reloadAndContinue(page, '.room-editor.is-live-home');
  await closeAllDialogs(page);
  await page.locator('[data-open-map="true"]').tap();
  await expect(page.locator('[data-map-overview="home"] [data-mo-player]')).toHaveAttribute('data-player-x', String(HOME_ENTRY_ARRIVAL.point.x));
  await expect(page.locator('[data-map-overview="home"] [data-mo-player]')).toHaveAttribute('data-player-y', String(HOME_ENTRY_ARRIVAL.point.y));
  await closeAllDialogs(page);
  const afterReloadRooms = (await readSave(page))?.rooms as Array<{ roomId?: string; furniture?: unknown[] }> | undefined;
  const reloadedHome = afterReloadRooms?.find((r) => String(r.roomId ?? '').endsWith(':home'));
  expect((reloadedHome?.furniture ?? []).length).toBeGreaterThanOrEqual(19);

  // E06：10 次开关地图零残留与位置不跳变
  for (let i = 0; i < 10; i++) {
    await page.locator('[data-open-map="true"]').tap();
    await expect(page.locator('[data-map-overview="home"]')).toBeVisible();
    await closeAllDialogs(page);
  }
  await expect(page.locator('.modal-backdrop')).toHaveCount(0);

  // E04 & E07：布置模式切换客厅后收起电视 → 重开地图实时同步移除 → 推荐布局 Cancel 无变化 / Apply 恢复且同步地图
  await page.locator('.orb-arrange').tap();
  await page.locator('[data-arrange-zone="living"]').click();
  await room.locator('.furn[data-def="tv_console"]').first().click();
  await page.getByRole('button', { name: '📦 收纳' }).click();
  await expect(room.locator('.furn[data-def="tv_console"]')).toHaveCount(0);
  await page.locator('.orb-arrange').tap();

  await page.locator('[data-open-map="true"]').tap();
  await expect(page.locator('[data-map-overview="home"] [data-mo-landmark="starter_tv_console"]')).toHaveCount(0);
  await closeAllDialogs(page);

  await page.locator('.orb-arrange').tap();
  await page.locator('[data-arrange-zone="living"]').click();
  await page.locator('[data-recommend-home="true"]').click();
  await expect(page.getByRole('dialog', { name: /Recommended Layout/ })).toBeVisible();
  await page.getByRole('button', { name: /Cancel/ }).click();
  await expect(room.locator('.furn[data-def="tv_console"]')).toHaveCount(0);

  await page.locator('[data-recommend-home="true"]').click();
  await page.getByRole('button', { name: /Apply/ }).click();
  await expect(room.locator('.furn[data-def="tv_console"]').first()).toBeVisible();
  const snapAfterRec = (await readSave(page))!;
  expect(coinsOf(snapAfterRec)).toBe(coins0);
  expect(ownedFurnitureOf(snapAfterRec).length).toBe(furnInv0);

  // E04 老档/定制布局不被覆盖：再收起 floor_lamp 并刷新确认不会强恢复
  await room.locator('.furn[data-def="floor_lamp"]').first().click();
  await page.getByRole('button', { name: '📦 收纳' }).click();
  await expect(room.locator('.furn[data-def="floor_lamp"]')).toHaveCount(0);
  await page.locator('.orb-arrange').tap();
  await waitCloudSaved(page);
  await reloadAndContinue(page, '.room-editor.is-live-home');
  await closeAllDialogs(page);
  await expect(room.locator('.furn[data-def="floor_lamp"]')).toHaveCount(0);

  await page.locator('[data-open-map="true"]').tap();
  await expect(page.locator('[data-map-overview="home"] [data-mo-landmark="starter_tv_console"]')).toHaveCount(1);
  await closeAllDialogs(page);

  // E07 切角色创建新宠物，新小屋地图不得复用上一个角色的底图缓存
  await page.goto(SUB);
  await expect(page.locator('.profiles')).toBeVisible();
  await createCharacter(page, { nickname: '可可', theme: /星空小屋/, pet: /小黄鸭/ });
  await dismissGuide(page);
  await closeAllDialogs(page);
  await page.locator('[data-open-map="true"]').tap();
  const map2 = page.locator('[data-map-overview="home"]');
  await expect(map2.locator('[data-mo-landmark="starter_duck_nest"]')).toHaveCount(1);
  await expect(map2.locator('[data-mo-landmark="starter_cat_tree"]')).toHaveCount(0);
  await closeAllDialogs(page);
});

