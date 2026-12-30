/**
 * 28 号方案批次 F：弱网、下载失败、配额、版本更新、声包切换。
 * 这些用例都会让请求失败或断网，所以不用带「零错误」断言的 test。
 */
import { expect as rawExpect, test as rawTest, type Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SUB, closeAllDialogs, content, createCharacter, dismissGuide, expectClip, gotoScene, lastClipAfter, listProfiles, openApp, openParentCenter, passStartGate, readSave, registerAccount, selectCharacter, waitAnimationFrames } from '../helpers';
import { repoRoot } from '../start-server.mjs';
import { blueDressHanger } from '../boutique/visit';
import { sprintTownNearBuilding, viewTownBuilding } from '../domains/portals';

const VOICE = content.defaultVoice();
const downloads = (page: Page) => page.locator('.resource-download');
const barValue = (page: Page): Promise<number> => downloads(page).locator('progress').evaluate((bar: HTMLProgressElement) => bar.value);
const waitForPack = (page: Page) => rawExpect(downloads(page)).toBeHidden({ timeout: scaledTimeout('RESOURCE_READY', 420_000) });
const shellCaches = (page: Page): Promise<string[]> =>
  page.evaluate(() => caches.keys().then((keys) => keys.filter((key) => key.startsWith('dreamtown-shell-')).sort()));
const swVersion = (page: Page): Promise<string> =>
  page.evaluate(async () => {
    const text = await (await fetch('sw.js', { cache: 'no-store' })).text();
    return /const VERSION = "([a-f0-9]+)"/.exec(text)?.[1] ?? '';
  });

/** 在线重新选角进场：现行选角按钮是「继续扮演」，必要时走正式接管弹层「切换到这台设备」 */
const continueCharacter = async (page: Page): Promise<void> => {
  await rawExpect(page.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('NAVIGATION') });
  const profiles = await listProfiles(page);
  rawExpect(profiles.length, '测试账号应该只有刚创建的一个角色').toBe(1);
  await selectCharacter(page, profiles[0].characterId);
  await passStartGate(page);
  await page.waitForSelector('#app[data-game-scene]', { timeout: scaledTimeout('NAVIGATION') });
  await closeAllDialogs(page);
};

/** 刷新 / 重新加载途中执行环境会销毁：poll 的回调不吞异常，自己兜住 */
const safe = <T>(p: Promise<T>, fallback: T): Promise<T> => p.catch(() => fallback);

/**
 * 现行七步建角向导（第 0 步先选性别，否则「下一步 →」禁用）并进入首屏。
 * 现行 passGate 自动放行，声音包在后台下载到浮动进度胶囊：这里不等整包下完，留给各用例验证下载过程。
 */
async function completeWizardAndEnter(page: Page): Promise<void> {
  await page.getByRole('button', { name: /开始创建我的角色|新建角色/ }).first().click();
  await rawExpect(page.locator('.create-layout')).toBeVisible();
  await page.getByRole('radio', { name: /女孩/ }).click();
  const next = page.getByRole('button', { name: '下一步 →' });
  for (let step = 0; step < 6; step++) await next.click();
  await page.getByRole('button', { name: /拿到钥匙/ }).click();
  await passStartGate(page);
  await rawExpect(page.locator('.room-editor')).toBeVisible({ timeout: scaledTimeout('NAVIGATION') });
  await dismissGuide(page);
}

const createAndEnter = async (page: Page): Promise<void> => {
  await openApp(page);
  await completeWizardAndEnter(page);
};

rawTest('单个 MP3 下载失败：仍能开始游戏，可展开进度并重试', { tag: '@q-mp3-retry' }, async ({ page, context }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 600_000));
  let fail = true;
  await context.route('**/assets/audio/voice/*/blue-dress.mp3', (route) => (fail ? route.abort('failed') : route.continue()));
  await createAndEnter(page);
  const panel = downloads(page);
  await rawExpect(panel.locator('.rd-label')).toContainText('部分资源暂未下载成功', { timeout: scaledTimeout('RESOURCE_READY', 240_000) });
  await panel.locator('summary').click();
  await rawExpect(panel.getByRole('progressbar')).toBeVisible();
  rawExpect(await barValue(page)).toBeLessThan(100);
  const retryButton = panel.getByRole('button', { name: /重试/ });
  await rawExpect(retryButton).toBeVisible();
  fail = false;
  await retryButton.click();
  await waitForPack(page);
  const {dress} = await blueDressHanger(page);
  rawExpect(await lastClipAfter(page, () => dress.tap())).toBe(`voice.${VOICE}.blue-dress`);
});

rawTest('单个分包下载失败：离线外壳装不上（不假装能离线重开）；进这个场景时提示并回到小镇，网络恢复后可以正常进入', { tag: '@q-bundle-retry' }, async ({ page, context }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 420_000));
  let fail = true;
  await context.route('**/assets/english-*.js', (route) => (fail ? route.abort('failed') : route.continue()));
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await rawExpect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker?.controller)), { timeout: scaledTimeout('UI_READY', 15_000) }).toBe(false);

  await gotoScene(page, 'town');
  await sprintTownNearBuilding(page, 'english');
  const target = await viewTownBuilding(page, 'english');
  await target.tap();

  // 现行跨图分包加载失败由 changeMap 拦下：地址恢复回小镇、不切进 english，弹出「先留在这里」说明出门未成行
  const notice = page.getByRole('dialog', { name: 'Stay here / 先留在这里' });
  await rawExpect(notice).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 60_000) });
  await rawExpect(notice).toContainText('网络断开了');
  await rawExpect(page.locator('#app')).toHaveAttribute('data-game-scene', 'town');
  await rawExpect(page).toHaveURL(/#\/town$/);
  await notice.getByRole('button', { name: 'Stay / 继续玩' }).click();
  await rawExpect(notice).toHaveCount(0);
  await rawExpect(page.locator('.town-2d-svg')).toBeVisible();

  fail = false;
  await gotoScene(page, 'english');
  await rawExpect(page.locator('.english-room')).toBeVisible();
  // 刷新一次：这次离线外壳能装上了
  await page.reload();
  await rawExpect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker?.controller)), { timeout: scaledTimeout('UI_READY', 30_000) }).toBe(true);
});

rawTest('下载超时：超过 15 秒的请求会被中止并自动重试，最终正常进入', { tag: '@q-download-timeout' }, async ({ page, context }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 420_000));
  let delayed = true;
  let delayedAt = 0;
  await context.route('**/assets/audio/voice/*/blue-dress.mp3', async (route) => {
    if (delayed) {
      delayed = false;
      delayedAt = Date.now();
      // 真实时间语义：测试自己注入的网络延迟，要压过产品 15 秒的请求超时才会被中止并重试；不套倍率
      await new Promise((resolve) => setTimeout(resolve, 20_000));
    }
    await route.continue().catch(() => undefined);
  });
  await createAndEnter(page);
  await waitForPack(page);
  rawExpect(delayedAt).toBeGreaterThan(0);
  rawExpect(Date.now() - delayedAt, '确实等过一次超过 15 秒的超时中止与自动重试').toBeGreaterThan(15_000);
  const {dress} = await blueDressHanger(page);
  rawExpect(await lastClipAfter(page, () => dress.tap())).toBe(`voice.${VOICE}.blue-dress`);
});

rawTest('弱网（每个声音片段慢 30 毫秒）：进度照常前进，最终正常进入', { tag: '@q-slow-audio' }, async ({ page, context }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 600_000));
  await context.route('**/assets/audio/voice/**/*.mp3', async (route) => {
    // 真实时间语义：用例标题里的「每个声音片段慢 30 毫秒」，是测试注入的网络延迟；不套倍率
    await new Promise((resolve) => setTimeout(resolve, 30));
    await route.continue();
  });
  await createAndEnter(page);
  const samples: number[] = [];
  for (let i = 0; i < 6; i++) {
    samples.push(await barValue(page));
    // 每 3 秒采一次进度，验证弱网下真实渲染帧推进时进度单调不倒退
    await waitAnimationFrames(page, 6, 3000);
  }
  rawExpect(samples.every((value, i) => i === 0 || value >= samples[i - 1])).toBe(true);
  await waitForPack(page);
});

rawTest('Cache Storage 配额不足：预加载退化成普通下载，游戏照常进入；重新打开时不会假装已经缓存', { tag: '@q-cache-quota' }, async ({ page, context, baseURL }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 600_000));
  const cdp = await context.newCDPSession(page);
  const origin = new URL(baseURL!).origin;
  // 在打开页面之前压低配额，因为登录页会开始下载。
  await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 16 * 1024 * 1024 });
  try {
    await page.goto(SUB);
    await registerAccount(page);
    let requested = 0;
    page.on('request', (request) => {
      if (/\/assets\/audio\/voice\/[^/]+\/[^/]+\.mp3$/.test(request.url())) requested += 1;
    });
    await completeWizardAndEnter(page);
    await waitForPack(page);
    const cached = await page.evaluate(async () => (await (await caches.open('dreamtown-assets-v1')).keys()).length);
    rawExpect(cached).toBeLessThan(3000); // 远少于整包数千段：缓存放不下，后面的片段没存进去

    // 联网重新打开、在线选角继续玩：没有缓存的片段要重新下载（走网络），游戏照常
    requested = 0;
    await page.goto(SUB);
    await continueCharacter(page);
    await waitForPack(page);
    rawExpect(requested).toBeGreaterThan(500);
    const {rack} = await blueDressHanger(page);
    await rawExpect(page.locator('.modal-backdrop[data-overlay="notice"]')).toHaveCount(0);
    // 翻面只改样衣的预览方向，不写存档。校验重新下载的整句动作提示能播。
    await expectClip(page, 'Turn around.', () => rack.locator('[data-grab="turn"]').tap());
  } finally {
    await cdp.send('Storage.overrideQuotaForOrigin', { origin });
  }
});

rawTest('Service Worker 版本更新：新版本装好后出现不能操作的遮罩层，倒计时 3 秒自动刷新到新版本；另一个开着的页签也跟着更新，旧缓存保留一份', { tag: '@q-service-worker-update' }, async ({ page, context }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 420_000));
  const gameDir = join(repoRoot, 'game-client');
  const indexFile = join(gameDir, 'dist', 'index.html');
  const original = readFileSync(indexFile, 'utf8');
  const rebuildSw = () => execFileSync(process.execPath, ['scripts/build-sw.mjs'], { cwd: gameDir, stdio: 'pipe' });
  const hasMarker = (target: Page): Promise<boolean> =>
    safe(target.evaluate(() => document.documentElement.outerHTML.includes('e2e-update-marker')), false);
  try {
    await openApp(page);
    await createCharacter(page);
    await dismissGuide(page);
    await rawExpect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker?.controller)), { timeout: scaledTimeout('UI_READY', 20_000) }).toBe(true);
    const oldVersion = await swVersion(page);
    rawExpect((await shellCaches(page)).some((name) => name.endsWith(oldVersion))).toBe(true);
    // 心愿板已收口进星光手机，顶部栏用现行「星光手机」按钮验证遮罩层拦截点击（被挡住就不应打开手机弹窗）
    const phoneButton = page.locator('[data-hud="phone"]');
    const phoneBox = await phoneButton.boundingBox();
    rawExpect(phoneBox, '顶部栏应该有星光手机按钮').not.toBeNull();

    // 另一个页签开着（停在角色选择页）：它自己不去检查更新，新版本接管以后要跟着刷新
    const other = await context.newPage();
    await other.goto(SUB);
    await rawExpect(other.locator('.profiles')).toBeVisible();
    await rawExpect.poll(() => safe(other.evaluate(() => Boolean(navigator.serviceWorker?.controller)), false), { timeout: scaledTimeout('UI_READY', 20_000) }).toBe(true);

    // 发布一个「新版本」：index.html 多一行注释，重新生成 sw.js
    // 标记插在 </body> 之前：追加到 </html> 之后的注释不在 documentElement.outerHTML 里
    writeFileSync(indexFile, original.replace('</body>', '<!-- e2e-update-marker -->\n</body>'));
    rebuildSw();
    const newVersion = await swVersion(page);
    rawExpect(newVersion).not.toBe(oldVersion);

    // 页面发现有新版本（回到前台时检查）：遮罩层出现，挡住整个页面
    // 产品前台检查更新有 60 秒节流（offline.ts CHECK_INTERVAL_MS），给足一个检查周期的余量
    await page.bringToFront();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const overlay = page.locator('#update-overlay');
    await rawExpect(overlay).toBeVisible({ timeout: scaledTimeout('UI_READY', 90_000) });
    const shownAt = Date.now();
    rawExpect(await hasMarker(page)).toBe(false);
    await rawExpect(overlay).toContainText('游戏有新版本');
    await rawExpect(overlay.locator('.update-count')).toHaveText(/^[32]$/);
    // 不能取消、不能操作：遮罩层里没有任何按钮，Esc 和回车都不起作用；下面的页面是 inert，点顶部栏也不会有反应
    rawExpect(await overlay.locator('button, a, input').count()).toBe(0);
    rawExpect(await page.locator('#app').getAttribute('inert')).toBe('');
    await page.mouse.click(phoneBox!.x + phoneBox!.width / 2, phoneBox!.y + phoneBox!.height / 2);
    rawExpect(await page.locator('.modal-backdrop.open').count()).toBe(0);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Enter');
    rawExpect(await overlay.isVisible()).toBe(true);
    // 没有人点任何东西，倒计时自己在走（真实时间语义：产品的 3 秒倒计时每秒跳一格，等它自己跳到 2 或 1；不套倍率）
    await rawExpect(overlay.locator('.update-count')).toHaveText(/^[21]$/, { timeout: 5000 });

    // 3 秒到了自动刷新：新版本接管，页面换成新的 index.html。刷新会真的重新加载页面，
    // 加载途中执行环境会短暂销毁、poll 的回调抛错不会被吞：之后的检查全部用 safe() 兜住
    await rawExpect.poll(() => hasMarker(page), { timeout: scaledTimeout('NAVIGATION', 30_000) }).toBe(true);
    const waited = Date.now() - shownAt;
    rawExpect(waited, '倒计时 3 秒后才刷新').toBeGreaterThanOrEqual(2500);
    rawExpect(waited, '倒计时结束就该刷新').toBeLessThan(20_000);
    // 刷新之后就是新版本了：现行流程先回在线角色选择页，遮罩层不会再来回重载；重新选角也能正常进场
    await rawExpect(page.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 60_000) });
    rawExpect(await page.locator('#update-overlay').count()).toBe(0);
    const resumed = await listProfiles(page);
    rawExpect(resumed.length).toBe(1);
    await selectCharacter(page, resumed[0].characterId);
    await passStartGate(page);
    await rawExpect(page.locator('#app[data-game-scene]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 60_000) });
    rawExpect(await page.locator('#update-overlay').count()).toBe(0);

    // 另一个页签：被新版本接管后同样出现遮罩层、自动刷新到新版本
    await rawExpect.poll(() => hasMarker(other), { timeout: scaledTimeout('NAVIGATION', 60_000), message: '另一个页签没有跟着更新' }).toBe(true);
    await rawExpect(other.locator('.profiles')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 60_000) });
    rawExpect(await other.locator('#update-overlay').count()).toBe(0);

    await rawExpect.poll(async () => (await safe(shellCaches(page), [] as string[])).some((name) => name.endsWith(newVersion)), { timeout: scaledTimeout('RESOURCE_READY', 30_000) }).toBe(true);
    await rawExpect.poll(async () => (await safe(shellCaches(page), [] as string[])).some((name) => name.endsWith(oldVersion)), { timeout: scaledTimeout('RESOURCE_READY', 30_000) }).toBe(true);
    await rawExpect.poll(async () => {
      const keys = await safe(shellCaches(page), [] as string[]);
      const active = await safe(
        page.evaluate(async () => {
          const names = await caches.keys();
          return names.filter((key) => key.startsWith('dreamtown-shell-')).sort().pop() ?? '';
        }),
        '',
      );
      return keys.length > 0 && keys.includes(active);
    }).toBe(true);
  } finally {
    writeFileSync(indexFile, original);
    rebuildSw();
  }
});

rawTest('声音包切换：先下载好新声音再切换；断网时切不了（保留原来的声音），已下载的声音断网也能读', { tag: '@q-voice-pack-switch' }, async ({ page, context }) => {
  rawTest.setTimeout(scaledTimeout('TEST_TOTAL', 600_000));
  await openApp(page);
  // 现行 createCharacter 已等默认声音整包下好并写入 Cache Storage
  await createCharacter(page);
  await dismissGuide(page);
  await closeAllDialogs(page); // 建号后的向导和奖励弹窗会挡住家长中心的入口
  const voices = content.voices();
  const main = voices.find((v) => v.role === 'main')!;
  const legacy = voices.find((v) => v.role === 'legacy') ?? voices.find((v) => v.id !== main.id);
  rawExpect(legacy, '清单里应该还有另一套声音').toBeTruthy();

  // 先切换并确认写入。把较小的声音包留给断网场景，验证未缓存的包下载失败时保留用户选择。
  const selected = voices.find(v => v.id !== main.id && v.id !== legacy!.id)!;
  rawExpect(selected, '清单里应有独立于默认与待下载声音的第三套声音').toBeTruthy();
  await openParentCenter(page);
  await page.getByRole('button', { name: selected.label, exact: true }).click();
  await rawExpect.poll(async () => (await readSave(page))!.settings?.voiceEn, { timeout: scaledTimeout('RESOURCE_READY', 180_000) }).toBe(selected.id);
  await page.getByRole('button', { name: '回到小镇地图' }).click();
  await rawExpect(page.locator('#app')).toHaveAttribute('data-game-scene', 'home');

  // 在线经真实门户走到时尚馆并打开蓝裙衣架（取衣架只本地朗读预览，不购买、不写经济资产）
  const {rack, dress} = await blueDressHanger(page);

  // 断网：刚选中的声音断网从缓存播放；断网切到从未下载过的 legacy：
  // 离线请求立即失败，单段重试后不再做批次退避，失败提示「新声音没有下载成功」并保留原来的声音。
  await context.setOffline(true);
  try {
    rawExpect(await lastClipAfter(page, () => dress.tap())).toBe(`voice.${selected.id}.blue-dress`);
    await rack.locator('[data-boutique-close]').tap();

    await openParentCenter(page);
    await page.locator('.mini-chip', { hasText: legacy!.label }).click();
    const notice = page.getByRole('dialog', { name: '提示' });
    await rawExpect(notice).toContainText('新声音没有下载成功', { timeout: scaledTimeout('RESOURCE_READY', 300_000) });
    await notice.getByRole('button', { name: /知道啦/ }).click();
    await rawExpect(notice).toHaveCount(0);
    await rawExpect(page.locator('.mini-chip', { hasText: selected.label })).toHaveAttribute('aria-pressed', 'true');
    await rawExpect(page.locator('.mini-chip', { hasText: legacy!.label })).toHaveAttribute('aria-pressed', 'false');
  } finally {
    await context.setOffline(false);
  }
  // 恢复联网后从服务端只读投影复核：失败的离线切换从未写进设置
  rawExpect((await readSave(page))!.settings?.voiceEn).toBe(selected.id);
});
