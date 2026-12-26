/**
 * 50 号方案永久回归用例：
 * 1. 小屋连续六区院子、自动玻璃门双向感应与关严、窗帘遮挡窗外雨雪、天气仙女祈愿（同天气不扣次、每日 2 次、替换 / 结束二次确认）；
 * 2. 户外粒子层裁切（院子 x ≥ 960 下雨、室内干燥）、大雪积雪帽与宠物留室内、湿润积水；
 * 3. 小镇同步大雪（树冠 / 屋顶 / 地面 / 4 动物小屋 / 3 公园动物避雨 / 白天行驶公交开灯）、真实室内（星光超市）零天气层、家长中心环境音开关。
 */
import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { createCharacter, dismissGuide, dismissNotice, expect, goHomeZone, gotoScene, newIpadContext, openApp, openParentCenter, readSave, test, waitForHomeCameraSettled } from '../helpers';
import { openScene } from '../domains/fixture';

import { weatherDto, injectWeather } from '../weatherFixture';

async function waitCloudSynced(page: Page): Promise<void> {
  await expect
    .poll(
      async () => {
        const save = await readSave(page);
        if (!save?.profile) return 'nosave';
        const res = await page.request.get(`xiaowang/api/v1/saves/${save.profile.characterId}/weather-world`, { headers: { 'x-dreamtown-request': '1' } });
        return res.ok() ? ((await res.json()) as { pending?: boolean }).pending : 'http';
      },
      { timeout: 90_000, message: '等待角色存档首次上传到云端' },
    )
    .toBe(false);
}

test.describe('50 号方案：院子自动门、真实天气与户外渲染', () => {
  test('小屋自动门、窗帘遮雨、天气仙女祈愿、院子与小镇积雪避雨、室内干燥与环境音开关', async ({ page }) => {
    test.setTimeout(300_000);
    await openScene(page, 'home');
    await expect(page.locator('[data-home-prop="garden_auto_door"]')).toHaveCount(1);
    await expect(page.locator('[data-home-prop="garden_wish_fountain"]')).toHaveCount(1);

    // 1) 真实中雨：客厅 / 卧室窗显示雨滴；拉上客厅窗帘后客厅窗停止绘制雨滴
    await injectWeather(page, weatherDto('rain', 2, 8, '上海'));
    await expect(page.locator('.room-editor')).toHaveAttribute('data-weather', 'rainy', { timeout: 15_000 });
    await expect(page.locator('.window-rain')).toHaveCount(2);
    await page.locator('[data-curtains="1"]').dispatchEvent('click');
    await expect(page.locator('[data-curtains="1"]')).toHaveAttribute('data-open', 'false', { timeout: 30_000 });
    await expect(page.locator('[data-window="1"] .window-rain')).toHaveCount(0);
    await expect(page.locator('[data-window="bedroom"] .window-rain')).toHaveCount(1);
    await page.locator('[data-curtains="1"]').dispatchEvent('click');
    await expect(page.locator('[data-curtains="1"]')).toHaveAttribute('data-open', 'true', { timeout: 30_000 });

    // 2) 户外雨雪雾层严格裁切到院子 x ≥ 1240
    await goHomeZone(page, 'garden');
    const rainLayer = page.locator('.live-canvas-wrap .weather-layer');
    await expect(rainLayer).toHaveAttribute('data-weather', 'rain');
    await expect(rainLayer).toHaveAttribute('data-particles', '80');
    const clipX = await rainLayer.locator('clipPath rect').getAttribute('x');
    expect(Number(clipX)).toBe(1240);

    // 3) 自动玻璃门：从厨房门前走到院子，门开启并顺利通过后自动关严
    await goHomeZone(page, 'kitchen');
    const tapWorld = async (wx: number, wy: number) => {
      const c = await page.evaluate(([x, y]) => {
        const svg = document.querySelector('.room-canvas') as SVGSVGElement;
        const s = new DOMPoint(x, y).matrixTransform(svg.getScreenCTM()!);
        return { x: s.x, y: s.y };
      }, [wx, wy]);
      await page.mouse.click(c.x, c.y);
    };
    await tapWorld(1196, 200);
    await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: 35_000 });
    await goHomeZone(page, 'garden');
    await tapWorld(1380, 200);
    await expect.poll(async () => Number((await page.locator('[data-home-prop="garden_auto_door"]').getAttribute('data-door-open')) ?? '0'), { timeout: 15_000 }).toBeGreaterThanOrEqual(60);
    await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0, { timeout: 35_000 });
    await expect.poll(async () => Number((await page.locator('[data-home-prop="garden_auto_door"]').getAttribute('data-door-open')) ?? '100'), { timeout: 15_000 }).toBe(0);

    // 4) 天气仙女：同天气不扣次；祈愿大雪消耗 1 次（剩 1/2）；结束魔法需确认且不退次数
    await waitCloudSynced(page);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await goHomeZone(page, 'garden');
    await page.locator('[data-home-prop="garden_wish_fountain"]').dispatchEvent('click');
    const modal = page.locator('.weather-fairy-modal');
    await expect(modal).toBeVisible({ timeout: 35_000 });
    await modal.locator('[data-wish="rain2"]').click();
    await expect(modal.locator('[data-wf-left]')).toHaveAttribute('data-wf-left', '2');
    await modal.locator('[data-wish="snow3"]').click();
    await modal.locator('.wf-start').click();
    await expect(modal.locator('[data-wf-left]')).toHaveAttribute('data-wf-left', '1', { timeout: 15_000 });
    await expect(page.locator('.room-editor')).toHaveAttribute('data-magic-weather', 'true');
    await modal.locator('.wf-end').click();
    const confirmEnd = page.locator('.weather-fairy-confirm');
    await expect(confirmEnd).toBeVisible();
    await confirmEnd.getByRole('button', { name: /结束魔法/ }).click();
    await expect(page.locator('.room-editor')).toHaveAttribute('data-magic-weather', 'false', { timeout: 15_000 });
    await expect(modal.locator('[data-wf-left]')).toHaveAttribute('data-wf-left', '1');
    await modal.getByRole('button', { name: /关闭|Close/ }).click();

    // 5) 哈尔滨大雪 S=82：院子厚雪（level 4，21 雪帽）
    await injectWeather(page, weatherDto('snow', 3, -3, '哈尔滨'), { snow: 82, wet: 30, puddle: 0, ageMin: 3 });
    await expect(page.locator('.garden-backdrop')).toHaveAttribute('data-snow', '4', { timeout: 15_000 });
    await expect(page.locator('.room-canvas .garden-snow-cap')).toHaveCount(21);

    // 6) 小镇大雪：4 处公共动物小屋、树冠/屋顶/地面积雪变量、3 只公园动物避雨、白天行驶公交车灯亮
    await gotoScene(page, 'town');
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: 25_000 });
    await injectWeather(page, weatherDto('snow', 3, -3, '哈尔滨'), { snow: 82, wet: 30, puddle: 0, ageMin: 3 });
    await expect(page.locator('.town-2d-stage .weather-layer')).toHaveAttribute('data-weather', 'snow', { timeout: 15_000 });
    await expect(page.locator('.town-2d-svg')).toHaveAttribute('data-town-snow', '4');
    for (const id of ['shelter_park_01', 'shelter_park_02', 'shelter_east_home', 'shelter_south_home']) {
      await expect(page.locator(`[data-prop="${id}"]`)).toHaveCount(1);
    }
    await expect
      .poll(
        async () =>
          page.evaluate(() => [...document.querySelectorAll('[data-town-animal]')].every((n) => ['exit_water', 'to_shelter', 'sheltered'].includes(n.getAttribute('data-shelter-phase') ?? ''))),
        { timeout: 15_000 },
      )
      .toBe(true);
    await expect
      .poll(
        async () =>
          page.evaluate(() => [...document.querySelectorAll('.town-bus [data-bus-part="headlights"]')].some((n) => Number(n.getAttribute('opacity') ?? '0') > 0)),
        { timeout: 15_000 },
      )
      .toBe(true);

    // 7) 星光超市真实室内：不下雨雪（0 个 weather-layer）
    await gotoScene(page, 'supermarket');
    await expect(page.locator('.market-scene-root')).toBeVisible({ timeout: 25_000 });
    await expect(page.locator('.weather-layer')).toHaveCount(0);

    // 8) 家长中心：雨雪与晨雾环境音开关可切并写入本机 localStorage
    await openParentCenter(page);
    await page.getByRole('tab', { name: /设置/ }).click();
    const row = page.locator('.setting-row', { hasText: /天气环境音|雨雪与晨雾环境音/ });
    await expect(row).toBeVisible();
    const sw = row.locator('input[type="checkbox"], button[role="switch"]').first();
    await sw.click();
    expect(await page.evaluate(() => window.localStorage.getItem('xw:weather-ambient-sound'))).toBe('off');
    await sw.click();
    expect(await page.evaluate(() => window.localStorage.getItem('xw:weather-ambient-sound'))).toBe('on');
    await gotoScene(page, 'home');
    await waitForHomeCameraSettled(page);
  });

  test('布置模式：院子自动门洞与泳池入水 keep-clear 拒绝真实拖拽，合法位置可拖放', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
    await openScene(page, 'home');
    const cushionPos = async () => {
      const save = (await readSave(page)) as unknown as {
        rooms?: Array<{ furniture?: Array<{ furnitureId?: string; x?: number; y?: number }> }>;
      };
      for (const room of save.rooms ?? []) {
        for (const item of room.furniture ?? []) {
          if (item.furnitureId === 'cushion') return { x: item.x!, y: item.y! };
        }
      }
      return null;
    };
    const clientToWorld = (clientX: number, clientY: number) =>
      page.evaluate(([cx, cy]) => {
        const svg = document.querySelector('.room-canvas') as SVGSVGElement;
        const p = new DOMPoint(cx, cy).matrixTransform(svg.getScreenCTM()!.inverse());
        return { x: p.x, y: p.y };
      }, [clientX, clientY]);
    const worldToClient = (wx: number, wy: number) =>
      page.evaluate(([x, y]) => {
        const svg = document.querySelector('.room-canvas') as SVGSVGElement;
        const p = new DOMPoint(x, y).matrixTransform(svg.getScreenCTM()!);
        return { x: p.x, y: p.y };
      }, [wx, wy]);

    // 进布置模式 → 院子 → 从「我的家具」拿起未摆放的草莓坐垫，点放（起手放在树旁合法格 (34,1)）
    await page.locator('.orb-arrange').tap();
    await page.locator('[data-arrange-zone="garden"]').click();
    await waitForHomeCameraSettled(page);
    const tile = page.locator('.drawer-furn-card', { hasText: '坐垫' }).first();
    await expect(tile).toBeVisible();
    await tile.click();
    await expect(page.locator('.drawer-context-bar')).toContainText(/坐垫/);
    const placePoint = await worldToClient(34 * 40 + 20, (1 + 3) * 40 + 20);
    await page.mouse.click(placePoint.x, placePoint.y);
    await expect.poll(cushionPos, { timeout: scaledTimeout('SAVE_LOCAL', 10_000), message: '坐垫没有放到院子合法格 (34,1)' }).toEqual({ x: 34, y: 1 });

    /** 真实鼠标拖拽：从坐垫可见部分按下，拖到目标世界点要求的格子（拖动公式按抓取偏移换算） */
    const dragCushionToCell = async (fromX: number, fromY: number, targetX: number, targetY: number, expectStay = true) => {
      const cushion = page.locator('.room-canvas .furn[data-def="cushion"]').first();
      const box = (await cushion.boundingBox())!;
      const startClient = { x: box.x + box.width * 0.35, y: box.y + box.height * 0.5 };
      const startWorld = await clientToWorld(startClient.x, startClient.y);
      const grabX = startWorld.x - fromX * 40;
      const grabY = startWorld.y - (fromY + 3) * 40;
      const targetClient = await worldToClient(targetX * 40 + grabX + 15, (targetY + 3) * 40 + grabY);
      await page.mouse.move(startClient.x, startClient.y);
      await page.mouse.down();
      await page.mouse.move(targetClient.x, targetClient.y, { steps: 10 });
      await page.mouse.up();
      if (expectStay) {
        await dismissNotice(page, '这里放不下');
        await expect.poll(cushionPos, { timeout: scaledTimeout('SAVE_LOCAL', 10_000), message: '禁区拖拽没有保持原位' }).toEqual({ x: fromX, y: fromY });
      }
    };

    // 泳池入水 keep-clear（列 36..38、行 3 的池边通道）拒绝
    await dragCushionToCell(34, 1, 37, 3);

    // 院子视角做合法位置拖放：真实拖到院子空位 (36,0) 成功并落盘
    await dragCushionToCell(34, 1, 36, 0, false);
    await expect.poll(cushionPos, { timeout: scaledTimeout('SAVE_LOCAL', 10_000), message: '合法位置拖放没有生效' }).toEqual({ x: 36, y: 0 });

    // 切到厨房视角，先用「先收起再点放到厨房合法格 (29,1)」，再真实拖入自动门走廊 keep-clear (30,1) 拒绝
    await page.locator('[data-arrange-zone="kitchen"]').click();
    await waitForHomeCameraSettled(page);
    await page.locator('.room-canvas .furn[data-def="cushion"]').first().waitFor({ state: 'attached' });
    await page.locator('[data-arrange-zone="garden"]').click();
    await waitForHomeCameraSettled(page);
    await page.locator('.room-canvas .furn[data-def="cushion"]').first().click();
    await page.getByRole('button', { name: /收纳/ }).click();
    await expect.poll(cushionPos, { timeout: scaledTimeout('SAVE_LOCAL', 10_000) }).toBeNull();
    await page.locator('[data-arrange-zone="kitchen"]').click();
    await waitForHomeCameraSettled(page);
    await tile.click();
    const kitPlace = await worldToClient(29 * 40 + 20, (1 + 3) * 40 + 20);
    await page.mouse.click(kitPlace.x, kitPlace.y);
    await expect.poll(cushionPos, { timeout: scaledTimeout('SAVE_LOCAL', 10_000), message: '坐垫没有放到厨房合法格 (29,1)' }).toEqual({ x: 29, y: 1 });
    await dragCushionToCell(29, 1, 30, 1);
  });

  test('50 号：猫 / 狗 / 兔 / 鸭四种伙伴在适宜天气里都能自己走到院子户外', async ({ browser }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 900_000));
    for (const pet of [/小猫咪/, /小狗/, /小兔子/, /小黄鸭/]) {
      const context = await newIpadContext(browser);
      const page = await context.newPage();
      try {
        await openApp(page);
        await createCharacter(page, { pet });
        await dismissGuide(page);
        // 固定宠物决策的随机分支：适宜天气下立刻选「去院子」而不是等 35% 概率反复掷骰（慢机器上 120 秒可能只掷中几次）；
        // 行走、自动门、户外表面与渲染仍走完整状态机
        await page.evaluate(() => { Math.random = () => 0.01; });
        // 先等首份存档上云（天气接口在存档 pending 时不应用真实天气），再注入晴天并确认游戏真的收到了这份天气；
        // 进屋时的首次天气刷新若还在路上，visibilitychange 触发的 refresh(true) 会直接复用它而不发新请求，所以要重试到画面变成 sunny
        await waitCloudSynced(page);
        await injectWeather(page, weatherDto('clear', 0, 22, '上海'));
        await expect(async () => {
          if ((await page.locator('.room-editor').getAttribute('data-weather')) !== 'sunny') {
            await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
          }
          await expect(page.locator('.room-editor')).toHaveAttribute('data-weather', 'sunny', { timeout: 2_000 });
        }).toPass({ timeout: 30_000 });
        await expect
          .poll(
            async () => {
              const transform = await page.locator('.room-pet').first().getAttribute('transform');
              const m = /translate\(\s*([-\d.]+)/.exec(transform ?? '');
              return m ? Number(m[1]) : 0;
            },
            { timeout: scaledTimeout('NAVIGATION', 180_000), message: `${pet} 没有自动走到院子（x ≥ 1240）` },
          )
          .toBeGreaterThanOrEqual(1240);
        // 到了院子也照常在家具层里渲染，没有离开房间舞台
        await expect(page.locator('.room-editor.is-live-home .room-pet')).toHaveCount(1);
      } finally {
        await context.close();
      }
    }
  });
});
