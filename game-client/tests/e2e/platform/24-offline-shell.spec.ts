import { expect as rawExpect, test as rawTest } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { installFastVoicePack } from '../fast-voice-pack';
import { newIpadContext, createCharacter, dismissGuide, openApp, SUB, test, waitResourcesReady } from '../helpers';

test.use({ fastVoicePack: false });

rawTest('静态资源已缓存时断网可在当前页玩，刷新或新标签页只到联网入口', async ({ page, context }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await waitResourcesReady(page);
  await rawExpect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker?.controller)),
    { timeout: scaledTimeout('UI_READY', 20_000) }).toBe(true);
  await context.setOffline(true);
  try {
    await rawExpect(page.locator('.room-editor')).toBeVisible();
    await page.reload();
    const second = await context.newPage();
    await second.goto(SUB);
    for (const current of [page, second]) {
      await rawExpect(current.locator('.auth')).toContainText('连上网络后再进小镇', { timeout: scaledTimeout('NAVIGATION') });
      await rawExpect(current.locator('.profile-card, .room-editor, .save-chip')).toHaveCount(0);
      await rawExpect(current.locator('#loading-root')).toBeHidden();
      const leaked = await current.evaluate(async () => {
        const entries = await Promise.all((await caches.keys()).map(async key => (await caches.open(key)).keys()));
        return entries.flat().map(req => req.url).filter(url => url.includes('/api/'));
      });
      rawExpect(leaked).toEqual([]);
    }
    await second.close();
  } finally { await context.setOffline(false); }
});

// 第一次就断网、没有任何缓存：连 index.html 都取不到，浏览器直接显示自己的断网页（应用没有机会显示任何东西）。
// 这一条会有意失败的网络请求，所以不用带「零错误」断言的 test。
// 根作用域游戏 SW 不能劫持同域其它应用（如 /testhub/ 看板）的导航：
// 生产正式入口游戏挂在根 `/`（SW 作用域 `/`），E2E 根路径同样挂 dist。
// 若 SW 仍回退缓存的游戏 index.html，Playwright 的 route 收不到请求且页面不会渲染 stub 标记。
rawTest('根作用域游戏 Service Worker 接管后，访问同域 /testhub/ 直达服务端而不是游戏 app shell', async ({ page }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 120_000));
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('./sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
  });
  await rawExpect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker?.controller)),
    { timeout: scaledTimeout('UI_READY', 20_000) }).toBe(true);

  const seenUrls: string[] = [];
  await page.context().route('**/testhub/**', async route => {
    seenUrls.push(route.request().url());
    await route.fulfill({
      status: 200, contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><head><title>TestHub Stub</title></head><body><div id="th-direct-marker">testhub-network</div></body></html>',
    });
  });

  // 确认游戏外壳 ./index.html 确实已进 SW 预缓存（保证「走缓存路径就能返回游戏 HTML」的前提成立）
  const shellHit = await page.evaluate(async () => {
    const keys = await caches.keys();
    for (const key of keys) {
      if (!key.startsWith('dreamtown-shell-')) continue;
      if (await (await caches.open(key)).match('./index.html')) return true;
    }
    return false;
  });
  rawExpect(shellHit).toBe(true);

  await page.goto('/testhub/');
  await rawExpect(page.locator('#th-direct-marker')).toHaveText('testhub-network');
  await rawExpect(page.locator('#loading-root, .room-editor, .profiles')).toHaveCount(0);
  rawExpect(seenUrls.some(url => url.endsWith('/testhub/'))).toBe(true);
});

rawTest('第一次就断网、没有任何缓存：打不开（浏览器报断网），不会假装成功', async ({ browser, baseURL }) => {
  const context = await newIpadContext(browser);
  try {
    await context.setOffline(true);
    const page = await context.newPage();
    await rawExpect(page.goto(`${baseURL}${SUB}`)).rejects.toThrow(/ERR_INTERNET_DISCONNECTED/);
  } finally {
    await context.close();
  }
});

rawTest('延迟非入口预缓存时登录已可操作，首次接管只报告离线就绪', async ({ page, context }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 90_000));
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let requested = false;
  await context.route('**/assets/english-*.js', async route => {
    if (!route.request().serviceWorker()) return route.continue();
    requested = true;
    await Promise.all([held, new Promise(resolve => setTimeout(resolve, 3000))]);
    await route.continue();
  });
  const username = page.locator('#auth-username');
  try {
    await page.goto(SUB + '#/auth', { waitUntil: 'domcontentloaded' });
    await rawExpect.poll(() => requested, {
      timeout: scaledTimeout('UI_READY', 20_000), message: '没有拦截到 Service Worker 预缓存英语分包的请求',
    }).toBe(true);
    await username.click();
    await username.fill('offline-check');
    await rawExpect(username).toHaveValue('offline-check');
    const ready = await page.evaluate(() => [
      performance.getEntriesByName('dreamtown:login-ready').length,
      performance.getEntriesByName('dreamtown:offline-ready').length,
      Boolean(navigator.serviceWorker.controller),
    ]);
    rawExpect(ready).toEqual([1, 0, false]);
  } finally {
    release();
  }
  await rawExpect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)
    && performance.getEntriesByName('dreamtown:offline-ready').length === 1), {
    timeout: scaledTimeout('RESOURCE_READY', 30_000),
  }).toBe(true);
  await rawExpect(username).toHaveValue('offline-check');
  await rawExpect(page.locator('#update-overlay')).toHaveCount(0);
});

rawTest('预缓存被阻断仍可登录，恢复后首次接管，已有控制器的两个页签都跟随更新', async ({ context, page }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 90_000));
  // 此用例只测应用外壳。声音包的真实下载和断网播放由上面的离线刷新用例覆盖。
  if (process.env.E2E_FAST_VOICE_PACK !== '0') await installFastVoicePack(context);
  const timeout = scaledTimeout('RESOURCE_READY', 30_000);
  let blocked = false;
  await context.route('**/assets/english-*.js', async route => {
    if (route.request().serviceWorker() && !blocked) {
      blocked = true;
      await route.abort('failed');
    } else await route.continue();
  });
  await page.goto(SUB + '#/auth', { waitUntil: 'domcontentloaded' });
  await rawExpect.poll(() => blocked, { timeout }).toBe(true);
  await rawExpect.poll(() => page.evaluate(async () => Boolean(await navigator.serviceWorker.getRegistration())), { timeout }).toBe(false);
  const username = page.locator('#auth-username');
  await username.click();
  await username.fill('offline-recovery');
  rawExpect(await page.evaluate(() => [
    Boolean(navigator.serviceWorker.controller),
    performance.getEntriesByName('dreamtown:offline-ready').length,
  ])).toEqual([false, 0]);

  // 在同一页面重新安装，确认原来注册失败的页面也能收到迟到的首次接管。
  await page.evaluate(async () => { await navigator.serviceWorker.register('./sw.js'); });
  const controlled = () => Boolean(navigator.serviceWorker.controller)
    && performance.getEntriesByName('dreamtown:offline-ready').length === 1;
  await page.waitForFunction(controlled, undefined, { timeout });
  await rawExpect(username).toHaveValue('offline-recovery');
  await rawExpect(page.locator('#update-overlay')).toHaveCount(0);

  const second = await context.newPage();
  await second.goto(SUB + '#/auth', { waitUntil: 'domcontentloaded' });
  await second.waitForFunction(controlled, undefined, { timeout });
  await rawExpect(second.locator('#update-overlay')).toHaveCount(0);
  // 同作用域改用新脚本 URL 触发真实安装，避免改动共享 dist。两个页签均须显示遮罩，并由游戏发起接管和重载。
  const pages = [page, second];
  await second.evaluate(async () => { await navigator.serviceWorker.register('./sw.js?offline-update'); });
  await Promise.all(pages.map(tab => rawExpect(tab.locator('#update-overlay')).toBeVisible({ timeout })));
  await Promise.all(pages.map(tab => tab.waitForFunction(() => {
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
    return navigation.type === 'reload' && navigator.serviceWorker.controller?.scriptURL.endsWith('sw.js?offline-update')
      && performance.getEntriesByName('dreamtown:login-ready').length === 1;
  }, undefined, { timeout })));
  for (const tab of pages) {
    await rawExpect(tab.locator('#auth-username')).toBeEditable();
    await rawExpect(tab.locator('#update-overlay')).toHaveCount(0);
  }
});
