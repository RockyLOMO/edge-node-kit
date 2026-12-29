import { expect, goHomeZone, outfitOf, readSave, saveUntil, test } from '../helpers';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { openScene, whenSettled } from '../domains/fixture';
import { openLab } from '../domains/dynamicVisual';
import { GAIT_SPECS } from '../../../src/core/scene/movement/gait';
import { ACTOR_JOG_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';

test('Motion Lab 小跑四向使用真实步长、速度与腾空相位 @motion-lab', async ({ page }, info) => {
  const bridge = await openLab(page);
  await bridge.setWho('boy');
  await bridge.setOutfit({ dress: EMPTY_SLOT_IDS.dress, top: 'top_rainbow_stripe', bottom: EMPTY_SLOT_IDS.bottom });
  await bridge.setMode('run');
  await bridge.setPlaying(false);
  for (const facing of ['right', 'down', 'left', 'up'] as const) {
    await bridge.setView({ facing, zoom: 3, focus: '全身', overlay: '关闭' });
    for (const phase of [0, GAIT_SPECS.run.bobPeak]) {
      await bridge.seek(phase);
      const tel = await page.evaluate(() => (window as unknown as {
        motionLab: { telemetry(): { speedU: number; cadenceHz: number; airborne: boolean } };
      }).motionLab.telemetry());
      expect(tel.speedU).toBe(ACTOR_JOG_SPEED);
      expect(tel.cadenceHz).toBeCloseTo(ACTOR_JOG_SPEED / GAIT_SPECS.run.stride, 3);
      expect(tel.airborne).toBe(phase !== 0);
      await page.locator('.room-character').screenshot({ scale: 'css', path: info.outputPath(`run-${facing}-${phase}.png`) });
    }
  }
});

test('玄关取伞开合归还和鞋柜共用真实装备 @home', async ({ page }, info) => {
  await openScene(page);
  await goHomeZone(page, 'entryway');
  const rack = page.locator('[data-home-prop="entryway_umbrella_rack"]');
  await whenSettled(rack);
  await page.screenshot({ scale: 'css', path: info.outputPath('entry.png') });
  for (const [label, id] of [
    ['Take with right hand', 'umbrella_basic'],
    ['Close umbrella', 'umbrella_folded'],
    ['Open umbrella', 'umbrella_basic'],
    ['Put it back', ''],
  ]) {
    await rack.tap();
    await page.getByRole('button', { name: new RegExp(label, 'i') }).tap();
    if (id) {
      await expect(page.locator('[data-handheld-id="' + id + '"][data-hand="right"]:visible').first()).toBeVisible();
      await expect(rack.locator('[data-rack-umbrella]')).toBeHidden();
    } else {
      await expect(rack.locator('[data-rack-umbrella]')).toBeVisible();
      await expect(page.locator('[data-handheld-id^="umbrella_"]')).toHaveCount(0);
    }
  }
  await page.locator('[data-home-prop="entryway_shoe_cabinet"]').tap();
  const panel = page.locator('[data-entity-panel="true"][data-target-id="builtin:entryway_shoe_cabinet"]');
  await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
  await expect(panel.getByText('Footwear', { exact: true }).first()).toBeVisible();
  const beforeShoes = outfitOf((await readSave(page))!).shoes;
  const shoeIds = await panel.locator('[data-bw-item]').evaluateAll((els) => els.map((el) => el.getAttribute('data-bw-item') ?? ''));
  const nextShoe = shoeIds.find((id) => id.startsWith('shoes_') && id !== beforeShoes);
  expect(nextShoe, '鞋柜里应有另一双已拥有的鞋').toBeDefined();
  await panel.locator(`[data-bw-item="${nextShoe}"]`).click();
  await panel.locator('[data-oam-item-submenu]').getByRole('button', { name: /Wear/ }).click();
  await saveUntil(page, (save) => outfitOf(save).shoes === nextShoe);
});

test('客厅泰迪熊抱抱与背向沙发朝电视坐姿遮挡 @home', async ({ page }, info) => {
  await openScene(page);
  const sofa = page.locator('.furn[data-id="welcome_sofa"]');
  await expect(sofa.locator('[data-sofa-back="true"]')).toHaveCount(1);
  // 点背向沙发坐下：朝上（看电视）且人物 sortY 小于沙发下沿（靠背遮挡下身）
  await sofa.dispatchEvent('click');
  const seated = page.locator('[data-entity="player"][data-seat-kind="chair"][data-facing="up"]');
  await expect(seated).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
  const sofaSortY = Number(await sofa.getAttribute('data-sort-y'));
  const playerSortY = Number(await seated.getAttribute('data-sort-y'));
  expect(playerSortY).toBeLessThan(sofaSortY);
  await page.screenshot({ scale: 'css', path: info.outputPath('sofa-back-sit.png') });
  // 再点一次沙发站起
  await sofa.dispatchEvent('click');
  await expect(seated).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 8_000) });

  // 点客厅泰迪熊 → 单动作直接执行 Hug，期间原家具隐藏、主角双手抱熊，结束后原家具恢复。
  // 抱抱手势窗口固定 1.5s，慢帧软件渲染 CI 上 CDP 轮询间隔可达 ~0.8s，等第 84 行返回后再启动 20s 轮询可能已错过窗口；
  // 改在点击前于页面内挂 30ms 定时器 + MutationObserver，亲眼见证「抱熊标记存在期间泰迪 computed visibility 为 hidden」，断言强度不降。
  await page.evaluate(() => {
    const w = window as unknown as { __teddyHiddenDuringHug?: boolean; __teddyWitnessStop?: () => void };
    w.__teddyHiddenDuringHug = false;
    const check = () => {
      const el = document.querySelector('.furn[data-id="welcome_teddy"]');
      if (el && getComputedStyle(el).visibility === 'hidden' && document.querySelector('[data-hug-teddy="true"]')) {
        w.__teddyHiddenDuringHug = true;
      }
    };
    const mo = new MutationObserver(check);
    mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['style', 'class'] });
    const iv = window.setInterval(check, 30);
    w.__teddyWitnessStop = () => { mo.disconnect(); window.clearInterval(iv); };
    check();
  });
  const teddy = page.locator('.furn[data-id="welcome_teddy"]');
  await teddy.dispatchEvent('click');
  await expect(page.locator('[data-hug-teddy="true"]:visible')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __teddyHiddenDuringHug?: boolean }).__teddyHiddenDuringHug)), { timeout: scaledTimeout('UI_READY', 5_000) }).toBe(true);
  await expect(page.locator('[data-hug-teddy="true"]')).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 5_000) });
  await expect(teddy).toHaveCSS('visibility', 'visible');
  await page.evaluate(() => (window as unknown as { __teddyWitnessStop?: () => void }).__teddyWitnessStop?.());
});

test('54 T18/T16/T19：Motion Lab 实时运动测量、结构化证据导出、35 行为与 point 第 10 种握法 @motion-lab', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 120_000));
  const bridge = await openLab(page);

  await bridge.setWho('player');
  await bridge.setEquipment('left wand');
  await bridge.setView({ facing: 'right', zoom: 3, focus: '全身', overlay: '关闭' });
  await bridge.setPlaying(false);
  await bridge.seek(0.25);

  const walkSnap = await page.evaluate(() => {
    const lab = (window as unknown as {
      motionLab: {
        telemetry: () => Record<string, unknown>;
        exportEvidence: () => Record<string, unknown>;
        setBehavior: (id: string) => void;
        setMode: (id: string) => void;
      };
    }).motionLab;
    return { tel: lab.telemetry(), ev: lab.exportEvidence() };
  });

  expect(walkSnap.tel.speedU).toBeGreaterThan(0);
  expect(walkSnap.tel.cadenceHz).toBeGreaterThan(0);
  expect(Array.isArray(walkSnap.tel.supportLimbs)).toBe(true);
  expect((walkSnap.tel.supportLimbs as string[]).length).toBeGreaterThanOrEqual(1);
  expect(walkSnap.tel.jointConnectionError === null || Number(walkSnap.tel.jointConnectionError) <= 0.5).toBe(true);
  expect(Number(walkSnap.tel.gripPointError ?? 0)).toBeLessThanOrEqual(1.0);
  expect(walkSnap.tel.unprojectedBoneLengths).toBeTruthy();

  expect(walkSnap.ev).toMatchObject({
    profile: 'player',
    bodyType: 'girl',
    gait: 'walk',
    facing: 'right',
  });
  expect(typeof walkSnap.ev.seed).toBe('number');
  expect(walkSnap.ev.outfit).toBeTruthy();
  expect(walkSnap.ev.heldItem).toMatchObject({ left: 'wand_star', equipment: 'left wand' });
  expect(typeof walkSnap.ev.sourceDigest).toBe('string');
  expect(typeof walkSnap.ev.commitSHA).toBe('string');

  // 运动中 SVG 不得重建；完全静止帧零 DOM 写入
  const rebuildsBefore = Number(walkSnap.tel.svgRebuilds);
  await bridge.seek(0.5);
  await bridge.seek(0.75);
  const afterSeek = await page.evaluate(() => (window as unknown as { motionLab: { telemetry: () => Record<string, unknown> } }).motionLab.telemetry());
  expect(afterSeek.svgRebuilds).toBe(rebuildsBefore);

  await page.evaluate(() => {
    const lab = (window as unknown as { motionLab: { setEquipment: (v: string) => void; setMode: (v: string) => void } }).motionLab;
    lab.setEquipment('none');
    lab.setMode('stand');
  });
  // 等待两帧进入完全静止后 DOM 写入必须归 0
  await page.evaluate(() => (window as unknown as { motionLab: { seek: (p: number) => void } }).motionLab.seek(0));
  const idle2 = await page.evaluate(() => {
    const lab = (window as unknown as { motionLab: { seek: (p: number) => void; telemetry: () => Record<string, unknown> } }).motionLab;
    lab.seek(0);
    return lab.telemetry();
  });
  expect(idle2.domWrites).toBe(0);

  // T19：第 10 种握法 point 在真实浏览器 SVG 上挂载且无 NaN
  await bridge.setMode('point');
  await bridge.setView({ facing: 'down', zoom: 3, focus: '全身', overlay: '关闭' });
  await bridge.seek(0);
  const pointGrips = await page.locator('.layer-hand[data-hand="left"][data-grip="point"]:visible').count();
  expect(pointGrips).toBe(1);

  // T16：代表性宠物专属行为（含 binky 蓄力/腾空/落地 & rabbit_hide）在真实浏览器 rig 上可驱且 0 重建
  for (const [id, p, expectAir] of [
    ['rabbit_binky', 0.46, true],
    ['rabbit_hide', 0.5, false],
    ['cat_stretch', 0.5, false],
    ['duck_garden_pool', 0.3, false],
  ] as const) {
    await bridge.setBehavior(id);
    await bridge.seek(p);
    const pt = await page.evaluate(() => (window as unknown as { motionLab: { telemetry: () => Record<string, unknown> } }).motionLab.telemetry());
    expect(pt.airborne, id).toBe(expectAir);
    expect(pt.jointConnectionError === null || Number(pt.jointConnectionError) <= 0.5, id).toBe(true);
  }
});
