/**
 * 部署方式（站点根目录 / 子路径、刷新场景地址）、各种屏幕尺寸、键盘操作、系统「减少动效」。
 */
import {
  ROOT,
  SUB,
  closeAllDialogs,
  cookWholeOrder,
  createCharacter,
  dismissGuide,
  expect,
  expectHealthyPage,
  expectNoHorizontalScroll,
  expectTouchTargets,
  gotoScene,
  openApp,
  openParentCenter,
  parentTab,
  passStartGate,
  playIntroStory,
  readSave,
  test,
  trackInto,
} from '../e2e/helpers';

const SCENE_ROOT: Record<string, string> = {
  town: '.town-canvas',
  home: '.room-editor',
  salon: '.salon',
  bakery: '.bakery',
  album: '.album',
  shop: '.shop',
};

test.describe('部署方式', () => {

  for (const [label, base] of [
    ['子路径 /xiaowang/', SUB],
    ['站点根目录 /', ROOT],
  ] as const) {
    test(`${label}：资源全部同源、相对路径加载；直接打开或刷新任何场景地址都不会 404`, async ({ page }) => {
      const requests: string[] = [];
      page.on('request', (request) => requests.push(request.url()));
      await openApp(page, base);
      await createCharacter(page, { nickname: '小莓' });
      await dismissGuide(page);

      // 只向自己的部署目录发请求：没有第三方 CDN，也不写死根路径或子路径
      const origin = new URL(page.url()).origin;
      expect(requests.length).toBeGreaterThan(5);
      for (const url of requests) {
        const parsed = new URL(url);
        // 预加载之后音频从缓存里播放：浏览器读取的是内存里的 blob: 地址，不是网络请求
        if (parsed.protocol === 'blob:' || parsed.protocol === 'data:') continue;
        expect(parsed.origin, `只允许同源请求：${url}`).toBe(origin);
        if (base !== ROOT) expect(parsed.pathname.startsWith(base), `${url} 不在 ${base} 下`).toBe(true);
        else expect(parsed.pathname.includes('xiaowang'), `${url} 不应写死子路径`).toBe(false);
      }
      expect(requests.some((url) => url.endsWith(`${base}content/quests.json`))).toBe(true);
      expect(requests.some((url) => url.endsWith(`${base}assets/manifest.json`))).toBe(true);

      // 直接打开或刷新每个场景的地址：服务器都返回页面，游戏回到那个场景
      for (const [scene, selector] of Object.entries(SCENE_ROOT)) {
        if (scene === 'shop') continue; // 精品店要先完成新手故事
        await page.goto(`${base}#/${scene}`);
        const response = await page.reload();
        expect(response?.status(), `刷新 #/${scene}`).toBe(200);
        await expect(page.locator(selector), `刷新后回到 #/${scene}`).toBeVisible({ timeout: 20_000 });
        await expect(page.locator('[data-hud="coins"]')).toHaveText('25');
      }
      // 不认识的地址回角色选择；还没开放的场景带回小镇，都不报 404
      await page.goto(`${base}#/no-such-place`);
      await expect(page.locator('.profiles')).toBeVisible({ timeout: 15_000 });
      await page.goto(`${base}#/shop`);
      await expect(page.locator('.town-canvas')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.shop')).toHaveCount(0);

      // 基本的页面设置：中文、可缩放
      expect(await page.title()).toBe('星光公主梦幻小镇');
      expect(await page.locator('html').getAttribute('lang')).toBe('zh-CN');
      expect(await page.locator('meta[name="viewport"]').getAttribute('content')).not.toMatch(/user-scalable\s*=\s*no|maximum-scale\s*=\s*1/);
    });
  }
});

interface Device {
  name: string;
  viewport: { width: number; height: number };
  touch?: boolean;
  mobile?: boolean;
  frozen?: boolean;
  /** 全面检查（先把精品店解锁），还是只看基础页面 */
  full?: boolean;
}

const DEVICES: Device[] = [
  { name: '小屏手机 360×740', viewport: { width: 360, height: 740 }, touch: true, mobile: true, full: true, frozen: true },
  { name: '手机横屏 844×390', viewport: { width: 844, height: 390 }, touch: true, mobile: true, full: true, frozen: true },
  { name: '大屏手机 430×932', viewport: { width: 430, height: 932 }, touch: true, mobile: true, frozen: true },
  { name: 'iPad 竖屏 820×1180', viewport: { width: 820, height: 1180 }, touch: true, mobile: true, full: true },
  { name: 'iPad 横屏 1180×820', viewport: { width: 1180, height: 820 }, touch: true, mobile: true },
  { name: '桌面 1280×800', viewport: { width: 1280, height: 800 }, full: true, frozen: true },
  { name: '宽屏桌面 1920×1080', viewport: { width: 1920, height: 1080 }, frozen: true },
];

test.describe('各种屏幕', () => {
  for (const device of DEVICES) {
    test(`${device.name}：每个页面都没有横向滚动条，可点击的热区不小于 48px，没有 SVG 源码外露和重复 id${device.frozen ? ' @frozen-device' : ''}`, async ({ browser }) => {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.mobile ? 2 : 1,
        hasTouch: !!device.touch,
        isMobile: !!device.mobile,
        locale: 'zh-CN',
      });
      const issues: string[] = [];
      try {
        const page = await context.newPage();
        trackInto(issues, page);
        /** 走到一个页面就把该查的都查一遍 */
        const visit = async (where: string, open: () => Promise<void>) => {
          await open();
          await expectNoHorizontalScroll(page);
          await expectHealthyPage(page);
          await expectTouchTargets(page, 48, where);
        };
        const tab = async (name: RegExp) => page.getByRole('tab', { name }).click();

        await openApp(page);
        await expectTouchTargets(page, 48, '角色选择');
        await expectNoHorizontalScroll(page);

        // 创建向导 6 步
        await page.getByRole('button', { name: /开始创建我的角色/ }).click();
        for (let step = 1; step <= 6; step++) {
          await expectNoHorizontalScroll(page);
          await expectHealthyPage(page);
          await expectTouchTargets(page, 48, `创建角色第 ${step} 步`);
          await page.getByRole('button', { name: step < 6 ? '下一步 →' : /拿到钥匙/ }).click();
        }
        await passStartGate(page);
        await expect(page.locator('.room-editor')).toBeVisible({ timeout: 15_000 });
        await dismissGuide(page);

        await visit('小屋 · 互动', () => tab(/互动/));
        await visit('小屋 · 摆家具', () => tab(/摆家具/));
        await visit('小屋 · 摆家具（选中家具）', () => page.locator('.room-canvas .furn[data-id="f_bed"]').click());
        await visit('小屋 · 房间', () => tab(/房间/));
        // 内容最长的弹窗之一：6 个动作按钮 + 饰品栏，小屏上底部的「好了」容易被挤出屏幕
        await visit('小屋 · 我的小伙伴', async () => {
          await tab(/互动/);
          await page.getByRole('button', { name: /^照顾小伙伴/ }).click();
        });
        await closeAllDialogs(page);
        await visit('小镇', () => gotoScene(page, 'town'));
        await visit('小镇 · 未开放的建筑', () => page.locator('.town-canvas [data-scene="party"]').click());
        await closeAllDialogs(page);
        await visit('向导', () => page.getByRole('button', { name: '向导提示' }).click());
        await closeAllDialogs(page);
        await visit('心愿板', () => page.getByRole('button', { name: '心愿板' }).click());
        await closeAllDialogs(page);

        if (device.full) {
          // 走一遍新手故事，把精品店解锁，这样每个店都能进去看
          await page.getByRole('button', { name: '向导提示' }).click();
          await playIntroStory(page, 'cook');
          await visit('魔法屋 · 营业', () => tab(/营业/));
          await visit('魔法屋 · 自由厨房', () => tab(/自由厨房/));
          await visit('魔法屋 · 自由厨房（选了配方）', () => page.locator('.recipe-tile').first().click());
          await visit('魔法屋 · 店铺布置', () => tab(/店铺布置/));
          await visit('魔法屋 · 上菜前的选择', async () => {
            await tab(/营业/);
            await cookWholeOrder(page);
          });
          await visit('魔法屋 · 收银台', () => page.getByRole('button', { name: /算一算账/ }).click());
          // 这道题支持几种输入方式是随机的：有多种时把每种都点开看一眼
          for (const mode of ['纸币硬币', '草莓数一数', '数字键盘']) {
            const button = page.locator('.cashier .input-mode-btn', { hasText: mode });
            if (!(await button.count())) continue;
            await button.click();
            await expectNoHorizontalScroll(page);
            await expectHealthyPage(page);
            await expectTouchTargets(page, 48, `魔法屋 · 收银台（${mode}）`);
          }
          await page.getByRole('button', { name: /跳过算账，直接上菜/ }).click();
          await expect(page.getByRole('dialog', { name: /完成：第一份甜品/ })).toBeVisible();
          await expectHealthyPage(page);
          await closeAllDialogs(page);
          await expect(page.locator('[data-hud="coins"]')).toHaveText('52');

          for (const name of [/自由装扮/, /接待客人/, /时装秀/, /拍照/]) {
            await visit(`美妆间 · ${name.source}`, () => gotoScene(page, 'salon').then(() => tab(name)));
          }
          // P1：魔法花园（去过美妆间和魔法屋后开放）、星光英语屋
          for (const name of [/种花苗圃/, /花束包装台/]) {
            await visit(`魔法花园 · ${name.source}`, () => gotoScene(page, 'garden').then(() => tab(name)));
          }
          await visit('魔法花园 · 花束订单', () => page.getByRole('button', { name: /接一单双色大花束/ }).click());
          await visit('星光英语屋', () => gotoScene(page, 'english'));
          await visit('魔法屋 · 上菜后的选择（难度星级）', async () => {
            await gotoScene(page, 'bakery');
            await cookWholeOrder(page);
            await page.getByRole('button', { name: /直接端给客人/ }).click();
            await closeAllDialogs(page);
          });
          for (const name of [/裙子/, /美妆/, /配饰/, /鞋子/, /发型/, /家具/, /房间主题/]) {
            await visit(`精品店 · ${name.source}`, () => gotoScene(page, 'shop').then(() => tab(name)));
          }
          await visit('精品店 · 商品预览', () => page.locator('.shop-tile').first().click());
          await closeAllDialogs(page);
          for (const name of [/贴纸/, /照片/, /食谱/, /朋友/, /居民手册/]) {
            await visit(`图鉴 · ${name.source}`, () => gotoScene(page, 'album').then(() => tab(name)));
          }
        }

        // 家长中心的四个页签
        await openParentCenter(page);
        for (const name of [/角色/, /练习报告/, /设置/, /数据/]) {
          await parentTab(page, name);
          await expectNoHorizontalScroll(page);
          await expectHealthyPage(page);
          await expectTouchTargets(page, 48, `家长中心 · ${name.source}`);
        }
        // 家长中心里的两个弹窗（删除确认、设置 PIN）在每种屏幕上也要看得到标题和底部按钮
        await parentTab(page, /角色/);
        await page.getByRole('button', { name: '删除', exact: true }).first().click();
        await expect(page.getByRole('dialog', { name: /^删除角色/ })).toBeVisible();
        await expectHealthyPage(page);
        await closeAllDialogs(page);
        await parentTab(page, /设置/);
        await page.getByRole('button', { name: '设置 PIN' }).click();
        await expect(page.getByRole('dialog', { name: '设置家长 PIN' })).toBeVisible();
        await expectHealthyPage(page);
        await closeAllDialogs(page);
        expect(issues).toEqual([]);
      } finally {
        await context.close();
      }
    });
  }
});

test.describe('键盘与减少动效（iPad）', () => {

  test('键盘：回车打开心愿板后焦点留在弹窗里，Esc 关闭并回到原来的按钮；地图上的建筑可以用回车进入', async ({ page }) => {
    await openApp(page);
    await createCharacter(page, { nickname: '小莓' });
    await dismissGuide(page);
    await gotoScene(page, 'town');
    const wishes = page.getByRole('button', { name: '心愿板' });
    await wishes.focus();
    await page.keyboard.press('Enter');
    const board = page.getByRole('dialog', { name: '心愿板' });
    await expect(board).toBeVisible();
    // 一直按 Tab，焦点也不会跑到弹窗后面去
    for (let index = 0; index < 14; index++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => !!document.activeElement?.closest('.modal-box')), `第 ${index + 1} 次 Tab 后焦点应在弹窗里`).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(board).toBeHidden();
    expect(await wishes.evaluate((el) => document.activeElement === el), '关闭后焦点回到打开它的按钮').toBe(true);

    // 回车进入建筑
    const salon = page.locator('.town-canvas [data-scene="salon"]');
    await salon.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.salon')).toBeVisible();
    await gotoScene(page, 'town');
    // 回车打开未开放建筑的预览，Esc 关闭
    await page.locator('.town-canvas [data-scene="library"]').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: /图书馆与邮局/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: /图书馆与邮局/ })).toHaveCount(0);
  });

  test('系统开了「减少动效」：装饰动画停掉、不再撒粒子，游戏照常可玩', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, reducedMotion: 'reduce', locale: 'zh-CN' });
    const issues: string[] = [];
    try {
      const page = await context.newPage();
      trackInto(issues, page);
      await openApp(page);
      await createCharacter(page, { nickname: '小莓' });
      await dismissGuide(page);
      expect(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
      const durations = await page.evaluate(() =>
        [...document.querySelectorAll('.bg-orb, .cloud-a, .pet-wander')].map((el) => {
          const style = getComputedStyle(el);
          return { name: style.animationName, seconds: style.animationDuration.split(',').reduce((total, part) => total + (parseFloat(part) || 0), 0) };
        }),
      );
      expect(durations.length).toBeGreaterThan(0);
      for (const animation of durations) expect(animation.seconds, `${animation.name} 的时长`).toBeLessThan(0.001);
      // 照常可玩：换装、保存
      await gotoScene(page, 'salon');
      await page.locator('.salon-side .item-tile').nth(1).click();
      await expect(page.locator('.salon-side .item-tile').nth(1)).toHaveClass(/selected/);
      expect(await page.locator('.fx-particle').count()).toBe(0);
      // 发奖励时也不飞金币：做完一份散客单直接上菜
      await gotoScene(page, 'bakery');
      await cookWholeOrder(page);
      await page.getByRole('button', { name: /直接端给客人/ }).click();
      await expect(page.locator('.order-done')).toBeVisible();
      expect(await page.locator('.fx-coin-fly, .fx-particle').count()).toBe(0);
      expect((await readSave(page))!.inventory?.coins).toBeGreaterThan(25);
      expect(issues).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
