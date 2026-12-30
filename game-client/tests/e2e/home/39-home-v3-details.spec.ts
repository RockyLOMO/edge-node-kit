import type { Page, TestInfo } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { createCharacter, dismissGuide, expect, fastTest as test, goHomeZone, openApp, readSave, registerAccount, tapHomeProp, waitActorArrived, waitAnimationFrames, waitForHomeCameraSettled, waitForViewport } from '../helpers';

/** 设了 PLAN45_SHOT_DIR 就把 M7 的两张截图（小伙伴睡着 / 叫醒）额外存到这个目录，供人工看画面；不设只留在本次运行的产物目录里 */
const SHOT_DIR = process.env.PLAN45_SHOT_DIR ?? '';
if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });
const shotPath = (info: TestInfo, name: string): string => (SHOT_DIR ? join(SHOT_DIR, `${name}.png`) : info.outputPath(`${name}.png`));

async function saveShot(page: Page, info: TestInfo, name: string): Promise<void> {
  await page.screenshot({ path: info.outputPath(`${name}.png`) });
}

async function homeDetails(page: Page, info: TestInfo, phone: boolean) {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });

  // 1) iPad 横屏（1180×820）进入秘密小屋
  await page.setViewportSize({ width: 1180, height: 820 });
  await openApp(page);
  await registerAccount(page);
  await createCharacter(page, { nickname: 'V3Detail' });
  await dismissGuide(page);
  await expect(page.locator('.live-room-canvas')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });

  // 2) 五区域地板纹理与边界一致（B02）
  await expect(page.locator('[data-floor-zone="bathroom"]')).toHaveAttribute('data-floor-pattern', 'tile-grid');
  await expect(page.locator('[data-floor-zone="bedroom"]')).toHaveAttribute('data-floor-pattern', 'wood-staggered');
  await expect(page.locator('[data-floor-zone="living"]')).toHaveAttribute('data-floor-pattern', 'wood-staggered');
  await expect(page.locator('[data-floor-zone="entryway"]')).toHaveAttribute('data-floor-pattern', 'wood-staggered');
  await expect(page.locator('[data-floor-zone="kitchen"]')).toHaveAttribute('data-floor-pattern', 'tile-grid');

  // 3) 玄关门墙底贴合与 Welcome 欢迎地垫（B05 / B14）
  await goHomeZone(page, 'entryway');
  await expect(page.locator('[data-home-prop="front-door"]')).toBeVisible();
  const mat = page.locator('[data-home-prop="entryway_mat"]');
  await expect(mat).toBeVisible();
  await expect(mat).toContainText('Welcome');
  await mat.dispatchEvent('click');
  // 点了东西要先走过去才有气泡：按 ACTOR_ARRIVED 等（30 秒 × 机器倍率）。2026-12-09 在测试机上 10 秒不够。
  await expect(page.locator('.world-bubble')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await saveShot(page, info, '01-ipad-entryway-door-mat');

  // 4) 跨区走到卫生间：无瞬移，连续接近打开马桶就近菜单（Pee / Poop / Flush / Stand Up）
  await goHomeZone(page, 'bathroom');
  await tapHomeProp(page, 'bath_toilet');
  // 远距离行走期间目标脚下出现目的地高亮圈；走到了、菜单开了、脚下没有待执行的意图才算到
  await waitActorArrived(page, 'builtin:bath_toilet');
  const toiletMenu = page.locator('[data-object-menu="true"]');
  await expect(toiletMenu).not.toContainText(/Pupu/i);
  await expect(toiletMenu.locator('[data-oam-action="poop"]')).toBeVisible();
  // 站立状态先 Flush 冲水一次（§6.4 坐立皆可；Doc 37 §2.1 #4 动作提交后自动关闭面板）
  await toiletMenu.locator('[data-oam-action="flush"]').click();
  // 重新点马桶本体 → 点 Poop 坐上马桶 → 真实屈膝坐姿（data-pose="sit"）
  await page.locator('[data-home-prop="bath_toilet"]').dispatchEvent('click');
  await waitActorArrived(page, 'builtin:bath_toilet');
  await toiletMenu.locator('[data-oam-action="poop"]').click();
  await expect(page.locator('[data-seat-kind="toilet"]')).toBeVisible();
  await expect(page.locator('[data-entity="player"] .is-seated-front[data-pose="sit"]')).toBeVisible();
  await saveShot(page, info, '02-ipad-bathroom-toilet-sit');
  // 重新点马桶本体 → 点 Stand Up 站起并恢复自由
  await page.locator('[data-home-prop="bath_toilet"]').dispatchEvent('click');
  await waitActorArrived(page, 'builtin:bath_toilet');
  await toiletMenu.locator('[data-oam-action="stand"]').click();
  await expect(page.locator('[data-seat-kind="toilet"]')).toHaveCount(0);

  // 5) 台盆明确区分 Wash hands 与 Wash face（B12 / T20）
  await tapHomeProp(page, 'bath_sink');
  await waitActorArrived(page, 'builtin:bath_sink');
  await expect(page.locator('[data-oam-action="wash_hands"]')).toBeVisible();
  await expect(page.locator('[data-oam-action="wash_face"]')).toBeVisible();
  await page.locator('[data-oam-action="wash_face"]').click();
  await expect(page.locator('[data-sink-fx="wash_face"]')).toBeVisible();
  await saveShot(page, info, '03-ipad-bathroom-wash-face');

  // 6) 单浴缸分层 + 临时泳衣（B07 / B08）：不改写存档穿搭
  const outfitBefore = JSON.stringify(((await readSave(page))!.profile as Record<string, unknown>).outfit);
  await tapHomeProp(page, 'bath_tub');
  await waitActorArrived(page, 'builtin:bath_tub');
  await page.locator('[data-oam-action="bath"]').click();
  await expect(page.locator('[data-seat-kind="bathtub"]')).toBeVisible();
  await expect(page.locator('[data-bathtub-shell="1"]')).toHaveCount(1);
  await expect(page.locator('[data-bath-swimwear="true"]')).toBeVisible();
  const outfitDuringBath = JSON.stringify(((await readSave(page))!.profile as Record<string, unknown>).outfit);
  expect(outfitDuringBath).toBe(outfitBefore);
  await saveShot(page, info, '04-ipad-bathroom-single-tub-swimwear');
  // 出浴恢复原衣（Doc 37 动作后菜单自动关闭，重新点击浴缸弹出出浴选项）
  await page.locator('[data-home-prop="bath_tub"]').dispatchEvent('click');
  await waitActorArrived(page, 'builtin:bath_tub');
  await page.locator('[data-oam-action="bath_end"]').click();
  await expect(page.locator('[data-seat-kind="bathtub"]')).toHaveCount(0);
  await expect(page.locator('[data-bath-swimwear="true"]')).toHaveCount(0);

  // 7) 卧室近距离镜面反射（B09）：无人时为空，走近镜前才出现人物镜像
  await goHomeZone(page, 'bedroom');
  const mirror = page.locator('[data-home-prop="mirror"]');
  await expect(mirror).toHaveAttribute('data-mirror-reflection', /^(empty|pet)$/);
  await tapHomeProp(page, 'mirror');
  await expect(mirror).toHaveAttribute('data-mirror-reflection', /^(player|both)$/, { timeout: scaledTimeout('ACTOR_ARRIVED') });
  await saveShot(page, info, '05-ipad-bedroom-mirror-reflection');

  // 8) 厨房冰箱/灶台/餐桌就近菜单（含 More 入口；Doc 37 非完整菜单无独立关闭按钮，按 Esc/点空白关闭）
  await goHomeZone(page, 'kitchen');
  await tapHomeProp(page, 'fridge');
  await waitActorArrived(page, 'builtin:fridge');
  await expect(page.locator('[data-oam-action="take_food"]')).toBeVisible();
  await expect(page.locator('[data-oam-more="true"]')).toBeVisible();
  await saveShot(page, info, '06-ipad-kitchen-fridge-menu');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();

  if (!phone) {
    expect(errors, '控制台或运行异常').toEqual([]);
    return;
  }

  // 9) Galaxy S10 竖屏 90° 逻辑横屏（360×760）与矮横屏（720×320）就近分页菜单验证
  await page.setViewportSize({ width: 360, height: 760 });
  await waitForViewport(page, 360, 760);
  await expect(page.locator('html')).toHaveAttribute('data-home-landscape', 'rotated');
  const offBtnRot = page.locator('[data-offscreen-player="true"]');
  if (await offBtnRot.isVisible()) {
    await offBtnRot.click();
    await waitForHomeCameraSettled(page);
  }
  await page.locator('[data-entity="player"]').click({ force: true });
  const s10Menu = page.locator('[data-object-menu="true"][data-target-id="actor:player"]');
  await expect(s10Menu).toBeVisible({ timeout: scaledTimeout('UI_READY', 5_000) });
  await expect(s10Menu.locator('[data-oam-next="true"]')).toBeVisible();
  // 校验触控按钮热区（逻辑尺寸 >= 44px）
  const btnMetrics = await s10Menu.locator('.oam-btn').first().evaluate((el) => ({
    w: (el as HTMLElement).offsetWidth,
    h: (el as HTMLElement).offsetHeight,
  }));
  expect(btnMetrics.w).toBeGreaterThanOrEqual(44);
  expect(btnMetrics.h).toBeGreaterThanOrEqual(44);
  await saveShot(page, info, '07-s10-portrait-rotated-menu');
  await s10Menu.locator('[data-oam-next="true"]').click();
  await expect(s10Menu.locator('[data-oam-page]')).toHaveAttribute('data-oam-page', /^2\//);
  await page.keyboard.press('Escape');
  await expect(s10Menu).toBeHidden();

  // S10 矮横屏（720×320）：直接点击宠物本体弹出贴近宠物的统一多标签分页菜单
  await page.setViewportSize({ width: 720, height: 320 });
  await waitForViewport(page, 720, 320);
  await page.locator('[data-pet]').dispatchEvent('click');
  const petMenu = page.locator('[data-object-menu="true"][data-target-id="actor:pet"]');
  await expect(petMenu).toBeVisible({ timeout: scaledTimeout('UI_READY', 5_000) });
  await expect(petMenu.locator('[data-oam-tab="play"]')).toBeVisible();
  await saveShot(page, info, '08-s10-short-landscape-pet-menu');

  expect(errors, `控制台或运行异常：\n${errors.join('\n')}`).toEqual([]);
}

test('M6 秘密小屋：五区地板、门垫、寻路、卫生间姿态、镜像与就近菜单（iPad）', ({ page }, info) =>
  homeDetails(page, info, false));
test('M6 秘密小屋：S10 90°横屏、就近分页和触控热区 @frozen-device', ({ page }, info) =>
  homeDetails(page, info, true));

/**
 * M6b 点按途中整屋重绘，这一下仍然算点到。
 * 冲水动画 1.5 秒后结束，那一刻会整屋重绘（房间 SVG 整个换掉）。按住浴缸等它过去再松开：
 * 修复前，按下和抬起落在不同的节点上，浏览器不派发 click，浴缸菜单不出现——39 M6 偶发失败（点洗手台没反应）就是它。
 * 浴缸离马桶比洗手台远，冲水后的泡泡飘不到它的中心，所以用它来复现。
 */
test('M6b 点按途中整屋重绘，这一下仍然算点到（iPad）', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
  await page.setViewportSize({ width: 1180, height: 820 });
  await openApp(page);
  await registerAccount(page);
  await createCharacter(page, { nickname: 'V3Redraw' });
  await dismissGuide(page);
  await expect(page.locator('.live-room-canvas')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });
  await goHomeZone(page, 'bathroom');
  await tapHomeProp(page, 'bath_toilet');
  await waitActorArrived(page, 'builtin:bath_toilet');

  const tub = page.locator('[data-home-prop="bath_tub"]');
  const box = (await tub.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  expect(await page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.closest('[data-home-prop]')?.getAttribute('data-home-prop') ?? null, [x, y]), '浴缸中心被别的东西挡着').toBe('bath_tub');

  const flushedAt = Date.now();
  await page.locator('[data-object-menu="true"] [data-oam-action="flush"]').click();
  await page.mouse.move(x, y);
  await page.mouse.down();
  // 冲水动画 1.5 秒结束时触发整屋重绘，按住期间推进真实渲染帧覆盖整个冲水结束窗口后再松开
  await waitAnimationFrames(page, 4, Math.max(0, flushedAt + 2_100 - Date.now()));
  await page.mouse.up();
  await waitActorArrived(page, 'builtin:bath_tub');
});

/**
 * M7（43 号 H10）小伙伴在房间里真的睡着：点「睡觉」→ 小伙伴侧躺、头顶冒 Zzz，存档里 pet.sleeping = true；
 * 再点一次（按钮变成「叫醒」）→ 站起来、Zzz 没了。
 * 看的是真实房间里的状态和姿势（data-mode、Zzz、样式表算出来的旋转角），不是单独的渲染图；
 * 截图留在本次运行的产物目录里（pet-sleep-lying.png / pet-awake.png），画面本身要人工看。
 * 「睡觉」要亲密度到 2 才解锁，所以先摸两下。
 */
test('M7 小伙伴睡觉：在房间里点「睡觉」后侧躺冒 Zzz，点「叫醒」后站起来（iPad）', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.setViewportSize({ width: 1180, height: 820 });
  await openApp(page);
  await registerAccount(page);
  await createCharacter(page, { nickname: 'V3PetSleep' });
  await dismissGuide(page);
  await expect(page.locator('.live-room-canvas')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });

  const pet = page.locator('.room-pet');
  // 小伙伴的照顾面板是就近菜单（每页 4 个动作，提交后自动关闭）：睡觉解锁后叫 pet_sleep，睡着后同一个位置换成 pet_wake
  const menu = page.locator('[data-object-menu="true"]');
  const petState = async (): Promise<{ sleeping?: boolean; affinity?: number }> => (await readSave(page))!.pet as { sleeping?: boolean; affinity?: number };
  const openMenu = async (): Promise<void> => {
    if (!(await menu.isVisible())) await page.locator('.orb-pet').click();
    await expect(menu).toBeVisible();
  };

  await expect(pet).toHaveAttribute('data-mode', 'awake');
  expect((await petState()).sleeping).toBe(false);
  // 摸两下把亲密度升到 2，「睡觉」解锁
  for (let n = 1; n <= 2; n++) {
    await openMenu();
    await menu.locator('[data-oam-action="pet_pet"]').click();
    await expect.poll(async () => (await petState()).affinity, { timeout: scaledTimeout('SAVE_LOCAL'), message: `第 ${n} 次摸摸没有落进存档` }).toBe(n);
  }
  await openMenu();
  const sleepButton = menu.locator('[data-oam-action="pet_sleep"]');
  await expect(sleepButton, '亲密度到 2 后「睡觉」应解锁').toBeEnabled();

  await sleepButton.click();
  await expect(pet).toHaveAttribute('data-mode', 'sleep', { timeout: scaledTimeout('UI_READY') });
  await expect(pet.locator('.pet-prop-zzz')).toBeVisible();
  await expect.poll(async () => (await petState()).sleeping, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(true);
  // 卧姿：由宠物 SVG 自身绘制趴卧睡姿（data-pose="lying"），不再叠加奇怪的 -78° 侧翻旋转
  await expect(pet.locator('.pet-view-front')).toHaveAttribute('data-pose', 'lying', {
    timeout: scaledTimeout('UI_READY'),
  });
  const lyingAngle = async (): Promise<number> => {
    const matrix = await pet.locator('.pet-body-anim').evaluate((el) => getComputedStyle(el).transform);
    const m = /matrix\(([^)]+)\)/.exec(matrix);
    if (!m) return 0;
    const [a, b] = m[1].split(',').map((value) => Number(value));
    return (Math.atan2(b, a) * 180) / Math.PI;
  };
  expect(Math.abs(await lyingAngle())).toBeLessThan(5);
  await page.screenshot({ path: shotPath(info, 'pet-sleep-lying') });

  // 再点开：同一个位置换成「叫醒」；点了之后站起来
  await openMenu();
  await expect(menu.locator('[data-oam-action="pet_wake"]')).toContainText(/叫醒|Wake Up/);
  await menu.locator('[data-oam-action="pet_wake"]').click();
  await expect(pet).toHaveAttribute('data-mode', 'awake', { timeout: scaledTimeout('UI_READY') });
  await expect(pet.locator('.pet-prop-zzz')).toHaveCount(0);
  await expect.poll(async () => (await petState()).sleeping, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(false);
  await page.screenshot({ path: shotPath(info, 'pet-awake') });
  expect(errors, `运行异常：\n${errors.join('\n')}`).toEqual([]);
});
