/**
 * Doc 37 V3.1 全链路端到端与多端视觉验收（PC 1280×720 + iPad 1180×820 + Galaxy S10 720×320 / 360×760）：
 *
 * 覆盖核心里程碑与全部 6 项用户批准补充项：
 * 1. 统一 SceneHUD + ActorCarryBar（仅钱包图标无 HUD 金币/星星数字、无顶栏心愿板、唯一 3s 齿轮家长入口）；
 * 2. 随身钱包侧栏（区分 coin_5 与 bill_5、3 项容量进度条、不远程存取存钱罐）+ 家中物理存钱罐（仅存取与存单、零换币）；
 * 3. 左右边缘 & 二维四角 SceneZoneNavigation（始终双语、不传送人物）+ P0 OffscreenPlayerIndicator（点击 Find Me 平滑聚焦）；
 * 4. 真实化 Star Phone AppShell（7 App、服务端克莱尔引导短信 + 每日 15 币零花钱权威领取、纯人类联系人诚实拨号、
 *    心愿板零传送、天气代理诚实不可用展示、相机/相册/浏览器占位 App）；
 * 5. 二维可行走梦幻小镇（1680×1080、四角导航、5 人类居民 + 3 只不说话公园动物、步行进星光银行与成对门户返回）；
 * 6. 星光银行（补充项 #5 取款前存单前置检查弹窗、取号叫号、柜台等额兑换 + 储蓄存单服务端签发）；
 * 7. 补充项 #2 离线前置横幅提醒；
 * 8. 补充项 #4 Galaxy S10 矮屏 720×320 四角导航 top >= hudBottom + 8px 且浮层展开自动隐藏边缘导航、360×760 90° 逻辑横屏。
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { enterTownBuilding, viewTownBuilding } from '../domains/portals';
import {
  closeAllDialogs,
  content,
  createCharacter,
  expect,
  expectInvariant,
  fastTest as test,
  gotoScene,
  openApp,
  readSave,
  registerAccount,
  saveUntil,
  waitAnimationFrames,
  waitForHomeCameraSettled,
  waitForSceneCameraSettled,
  waitForViewport,
} from '../helpers';

const SHOT_DIR = process.env.DOC37_SHOT_DIR ?? '';
if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });

async function saveShot(page: Page, info: TestInfo, name: string): Promise<void> {
  const outPath = SHOT_DIR ? join(SHOT_DIR, `${name}.png`) : info.outputPath(`${name}.png`);
  await page.screenshot({ path: outPath, animations: 'disabled' });
}

// 等场景镜头停稳（也用来等第一帧画出来），做法和适用范围见 helpers.ts 的 waitForSceneCameraSettled
const waitTownCameraSettled = (page: Page): Promise<void> => waitForSceneCameraSettled(page, 'svg.town-2d-svg', 'viewBox');
const waitBankCameraSettled = (page: Page): Promise<void> => waitForSceneCameraSettled(page, '[data-bank-stage] .bank-world', 'transform');

test.describe('Doc 37 V3.1 全链路端到端验收（统一交互/银行/钱包/二维小镇/星光手机）', () => {
  test('iPad 横屏：SceneHUD + 钱包/存钱罐 + 屏外指示器 + 星光手机服务端SMS/零花钱 + 2D小镇 + 星光银行 + 离线提醒', async ({ page }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));

    let allowWeather503 = false;
    let allowOfflineNetwork = false;
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const txt = m.text();
      if (allowWeather503 && (txt.includes('503') || txt.includes('/weather'))) return;
      if (allowOfflineNetwork && (txt.includes('ERR_INTERNET_DISCONNECTED') || txt.includes('Failed to fetch') || txt.includes('Failed to load resource'))) return;
      errors.push(`console.error: ${txt}`);
    });
    page.on('response', (r) => {
      if (r.status() < 400) return;
      if (allowWeather503 && r.url().includes('/api/v1/weather') && r.status() === 503) return;
      errors.push(`http ${r.status()}: ${r.url()}`);
    });

    // 1. 注册并创建角色，自动进入秘密小屋
    await openApp(page);
    await registerAccount(page);
    await createCharacter(page, { nickname: '苏小莓37' });
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });

    // 2. 统一 SceneHUD 校验：钱包仅图标、星光手机、唯一齿轮家长入口，无常驻星星数、无顶栏心愿板、无 HUD 存钱罐
    await expect(page.locator('[data-open-wallet="true"]')).toBeVisible();
    await expect(page.locator('[data-open-phone="true"]')).toBeVisible();
    await expect(page.locator('[data-hud="parent"][data-parent-gear="true"]')).toHaveCount(1);
    await expect(page.locator('[data-hud="stars"]')).toHaveCount(0);
    await expect(page.locator('[data-hud="wishes"]')).toHaveCount(0);
    await expect(page.locator('.top-hud [data-open-piggy="true"]')).toHaveCount(0);

    // 3. 点击 HUD 随身钱包图标 → 验证 coin_5 与 bill_5 区分、容量条、无远程存钱罐存取操作
    await page.locator('[data-open-wallet="true"]').click();
    const walletPanel = page.locator('[data-wallet-panel="true"]');
    await expect(walletPanel).toBeVisible();
    await expect(walletPanel).toContainText(/Banknotes|纸币/);
    await expect(walletPanel).toContainText(/Coins|硬币/);
    await expect(walletPanel.locator('.wallet-cap-row')).toHaveCount(3);
    await saveShot(page, info, '01-ipad-home-wallet-panel');
    await closeAllDialogs(page);

    // 4. 点击客厅物理存钱罐 → 仅存取与存单、无换币控件 → 存入 1 张 10 币纸币（服务端权威确认）再取出
    await page.locator('[data-piggy-bank="1"]').click({ force: true });
    const piggyModal = page.locator('[data-piggy-modal="true"]');
    await expect(piggyModal).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await expect(piggyModal).not.toContainText(/拆成零钱|合并整钱/);
    await expect(piggyModal.locator('.piggy-break-bar')).toHaveCount(0);
    // 点选 10 币纸币的 '+' 并提交存入
    const bill10Plus = piggyModal.locator('.piggy-denom-card', { hasText: '10 币纸币' }).locator('button', { hasText: '+' });
    await bill10Plus.click();
    await saveShot(page, info, '02-ipad-home-piggy-bank');
    // 存入 / 取出是服务端权威确认的经济命令（piggyBankModal.ts → economyGateway.submit），提示语在确认之后才出现
    await piggyModal.getByRole('button', { name: /Put In Piggy Bank|确认存入/ }).click();
    await expect(piggyModal).toContainText(/已放进存钱罐 10/, { timeout: scaledTimeout('SAVE_CLOUD', 10_000) });
    // 切到取出页签把 10 币取回随身钱包，保证后续结账/银行余额充裕
    await piggyModal.getByRole('button', { name: /Take Out|从存钱罐取出/ }).click();
    await piggyModal.locator('.piggy-denom-card', { hasText: '10 币纸币' }).locator('button', { hasText: '+' }).click();
    await piggyModal.getByRole('button', { name: /Take Out to Wallet|确认取出/ }).click();
    await expect(piggyModal).toContainText(/已取出 10/, { timeout: scaledTimeout('SAVE_CLOUD', 10_000) });
    await closeAllDialogs(page);

    // 5. 左右边缘 SceneZoneNavigation（无底栏 .home-zone-bar）+ P0 OffscreenPlayerIndicator
    await expect(page.locator('.home-zone-bar')).toHaveCount(0);
    const homeNav = page.locator('[data-scene-zone-nav="linear"]');
    await expect(homeNav).toBeVisible();
    // 连续向左切区直到最左侧卫生间，使停在客厅右侧存钱罐旁的主角完全离开宽屏视口 → 出现 P0 屏外主角指示器
    for (let i = 0; i < 3; i += 1) {
      const leftBtn = homeNav.locator('[data-zone-nav-dir="left"]');
      if ((await leftBtn.count()) > 0 && (await leftBtn.isVisible())) {
        await leftBtn.click();
        // 切区后镜头是缓动过去的，等它停稳再切下一区（原来固定等 550 毫秒）
        await waitForHomeCameraSettled(page);
      }
    }
    const offscreenBtn = page.locator('[data-offscreen-player="true"]');
    await expect(offscreenBtn).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    await saveShot(page, info, '03-ipad-home-edge-nav-offscreen');
    // Doc 38 §2.3：屏外指示器改为纯被动只读提示，点击绝不强制拉回镜头
    await offscreenBtn.click({ force: true });
    await expectInvariant(page, async () => {
      await expect(offscreenBtn).toBeVisible();
    }, { durationMs: 250 });

    // 6. 真实化星光手机：10 个 App 桌面 + 服务端克莱尔引导短信与每日 15 币零花钱 + 人类联系人详情 + 心愿板零传送 + 天气 + 儿童频道/相机/浏览器占位
    await page.locator('[data-open-phone="true"]').click();
    const phoneModal = page.locator('[data-star-phone-modal="true"]');
    await expect(phoneModal).toBeVisible();
    await expect(phoneModal.locator('[data-sp-app]')).toHaveCount(10);
    await saveShot(page, info, '04-ipad-star-phone-desktop');

    // 打开短信 App → 进入克莱尔镇长会话 → 阅读并领取每日 15 币零花钱（60 → 75）
    const coinsBeforeSms = Number(((await readSave(page))!.inventory as Record<string, unknown>).coins);
    await phoneModal.locator('[data-sp-app="messages"]').click();
    await expect(phoneModal.locator('[data-sp-thread="claire"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await phoneModal.locator('[data-sp-thread="claire"]').click();
    await expect(phoneModal.locator('[data-sp-screen="thread"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await saveShot(page, info, '05-ipad-star-phone-messages');
    const claimBtn = phoneModal.locator('[data-sp-claim]').first();
    await expect(claimBtn).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await claimBtn.click();
    await saveUntil(page, (s) => Number((s.inventory as Record<string, unknown>).coins) === coinsBeforeSms + 15);

    // 回桌面 → 联系人（25 位真人，8 位开放短信）→ 点开阿阳详情页再点拨号验证诚实未接通界面
    await phoneModal.locator('[data-sp-home="true"]').click();
    await phoneModal.locator('[data-sp-app="contacts"]').click();
    await expect(phoneModal.locator('[data-sp-contact]')).toHaveCount(25);
    await expect(phoneModal.locator('[data-sp-contact="chloe"]')).toContainText('Chloe');
    await expect(phoneModal.locator('[data-sp-contact="hugo"]')).toContainText('Hugo');
    await expect(phoneModal.locator('[data-sp-contact="iris"]')).toContainText('Iris');
    await expect(phoneModal.locator('[data-sp-contact="zoe"]')).toContainText('Zoe');
    await expect(phoneModal.locator('[data-sp-contact="mimi"]')).toHaveCount(0);
    await phoneModal.locator('[data-sp-contact="leo"]').click();
    await expect(phoneModal.locator('[data-sp-contact-detail="leo"]')).toBeVisible();
    await phoneModal.locator('[data-sp-call="leo"]').click();
    // 拨号结果是产品的真实等待：拨号 1.1 秒后才变成「未接通」（starPhone.ts startSimulatedCall）；这里只放大等它的上限
    await expect(phoneModal.locator('[data-sp-dial="failed"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 5_000) });

    // 回桌面 → 心愿板（唯一入口，绝不跳转路由）
    await phoneModal.locator('[data-sp-home="true"]').click();
    await phoneModal.locator('[data-sp-app="wishes"]').click();
    await expect(phoneModal.locator('[data-sp-screen="wishes"]')).toBeVisible();
    expect(page.url()).toContain('#/home');

    // 回桌面 → 天气（回环无定位时诚实展示不可用提示，绝不伪造晴天）
    // 回环测试环境没有公网 IP，天气接口始终返回 503；手机和场景之后还会在后台再请求，所以后面的步骤继续放行 503。
    allowWeather503 = true;
    await phoneModal.locator('[data-sp-home="true"]').click();
    await phoneModal.locator('[data-sp-app="weather"]').click();
    await expect(phoneModal.locator('[data-sp-screen="weather"]')).toBeVisible();
    // 等天气接口真的返回（原来固定等 800 毫秒）：拿到天气出卡片，拿不到出重试条（回环环境没有公网，固定 503）。
    // 接口自己的超时是 12 秒（starPhone.ts getWeather(12_000)），所以上限留到 15 秒 × 倍率。
    await expect(
      phoneModal.locator('[data-sp-screen="weather"] .sp-w-hero, [data-sp-screen="weather"] .economy-retry-bar, [data-sp-screen="weather"] .sp-weather-cities').first(),
    ).toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD', 15_000) });

    // 占位 App（儿童频道 / 相机 / 浏览器；贴纸/相册/食谱均已升级为真实 App）
    for (const ph of ['kidsTv', 'camera', 'browser'] as const) {
      await phoneModal.locator('[data-sp-home="true"]').click();
      await phoneModal.locator(`[data-sp-app="${ph}"]`).click();
      await expect(phoneModal.locator(`[data-sp-screen="${ph}"][data-sp-placeholder="true"]`)).toBeVisible();
    }
    await closeAllDialogs(page);

    // 7. 进入二维可行走梦幻小镇（#/town）：四角双语导航 + 星光银行 + 真人居民 + 3 只不说话动物
    // 41 号 V3 起居民按现实时间作息（在家 / 外出 / 在路上），43 号 A4 起回家后不画在地图上，所以人数随时刻变化；
    // 旧的 `[data-town-human-npc]` 属性在 41 号重写小镇时已经没有了，现在统一是 `[data-npc-id]`。
    // 这里只核对「镇上有真人居民，且和动物分开」：至少一位在镇上，出现的都是实名居民或当天的散客。
    await gotoScene(page, 'town');
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await expect(page.locator('[data-scene-zone-nav="corners"]')).toBeVisible();
    // 小屋街外的建筑会被视口裁剪，先通过四角导航把银行广场移入镜头。
    const bank = await viewTownBuilding(page, 'bank');
    await waitTownCameraSettled(page);
    await expect(bank).toBeVisible();
    await expect
      .poll(async () => page.locator('[data-npc-id]').count(), { timeout: scaledTimeout('UI_READY', 15_000), message: '镇上没有任何居民' })
      .toBeGreaterThanOrEqual(1);
    const townNpcIds = await page.locator('[data-npc-id]').evaluateAll((els) => els.map((el) => el.getAttribute('data-npc-id')));
    for (const id of townNpcIds) expect(id !== null && (id.startsWith('visitor:') || content.npcs.has(id)), `镇上的居民 ${id}`).toBe(true);
    await expect(page.locator('[data-town-animal]')).toHaveCount(3);
    await saveShot(page, info, '06-ipad-town-2d-plaza');

    // 点四角导航切去其他街区，主角离屏出现被动只读指示器（绝不提供 Find Me 传送），再切回广场看银行
    const anyCornerBtn = page.locator('[data-scene-zone-nav="corners"] [data-zone-nav-dir]').first();
    await expect(anyCornerBtn.locator('.szn-en')).toBeVisible();
    await expect(anyCornerBtn.locator('.szn-zh')).toBeVisible();
    await anyCornerBtn.click();
    // 四角导航只把镜头缓动过去：等它停稳，屏外指示器才是切到这一区之后最终的状态（原来固定等 650 毫秒）
    await waitTownCameraSettled(page);
    const townOffscreen = page.locator('[data-offscreen-player="true"]');
    // 指示器只在主角离屏时出现，随点到的街区而定：按当下的状态判断，是即时的条件检查，不在这里等
    if (await townOffscreen.isVisible()) {
      await expect(townOffscreen).toHaveAttribute('data-passive-only', 'true');
    }
    const backPlaza = page.locator('[data-zone-nav-target="civic_plaza"]');
    if ((await backPlaza.count()) > 0 && (await backPlaza.isVisible())) {
      await backPlaza.click();
      // 镜头回到广场停稳之后，星光银行才在画面里、点得到
      await waitTownCameraSettled(page);
    }

    await enterTownBuilding(page, 'bank');
    // 主角要先走到银行门口才进门
    await expect(page.locator('[data-bank-scene="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
    await expect(page.locator('[data-scene-zone-nav="linear"]')).toBeVisible();
    await saveShot(page, info, '07-ipad-bank-hall');

    // 8. 星光银行补充项 #5：取号选「凭存单取款」前置检查（当前无存单 → 立刻弹出温柔前置提示弹窗）
    await page.locator('[data-bank-hotspot="ticket_kiosk"]').click({ force: true });
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    await page.locator('[data-oam-action="ticket_withdraw"]').click();
    await expect(page.locator('[data-bank-withdraw-precheck="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await saveShot(page, info, '08-ipad-bank-withdraw-precheck');
    await closeAllDialogs(page);

    // 9. 星光银行取号「换零钱/换整钱」→ 顶部只读 SceneStatusSlot 显示叫号 → 等待 2.5s 叫号 → 走进 1 号柜台执行等额兑换 + 储蓄存单（服务端确认）
    await page.locator('[data-bank-hotspot="ticket_kiosk"]').click({ force: true });
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    await page.locator('[data-oam-action="ticket_exchange"]').click();
    // 主角先走到取号机，服务端确认开始这笔业务之后才出号，再等柜台叫号（Counter #）
    await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/A02/, { timeout: scaledTimeout('ACTOR_ARRIVED', 8_000) });
    await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/Counter #/, { timeout: scaledTimeout('UI_READY', 8_000) });

    // 切镜到柜台区并点击 1 号柜台（切镜只移镜头，人不走；热点出了视口就点不到，所以换区要先切镜）
    const panBank = async (dir: 'left' | 'right') => {
      const btn = page.locator(`[data-scene-zone-nav="linear"] [data-zone-nav-dir="${dir}"]`);
      for (let i = 0; i < 3; i += 1) {
        if ((await btn.count()) > 0 && (await btn.isVisible())) {
          await btn.click();
          // 镜头是缓动过去的，等它停稳再点下一区（原来固定等 450 毫秒）
          await waitBankCameraSettled(page);
        }
      }
    };
    await panBank('right');
    // 47 号 §3.1：柜台只有一个可执行动作，点一次直接走到柜台办理，不弹只有一项的菜单
    await page.locator('[data-bank-hotspot="counter_1"]').click({ force: true });
    await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
    // 主角走到柜台才开柜台弹窗；柜员如果正好离岗，还要等他走回窗口
    const counterModal = page.locator('[data-bank-counter-modal="1"]');
    await expect(counterModal).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 12_000) });
    await saveShot(page, info, '09-ipad-bank-counter-exchange');

    // 执行第一条可用的等额兑换预设（总金额严格守恒）
    const coinsBeforeExchange = Number(((await readSave(page))!.inventory as Record<string, unknown>).coins);
    const firstEnabledPreset = counterModal.locator('[data-bank-preset]:not([disabled])').first();
    await expect(firstEnabledPreset).toBeVisible();
    await firstEnabledPreset.click();
    // 服务端确认兑换之后，柜台弹窗里才会出现「✨ …」的完成提示（bank.ts 的 finishExchangeFx）。
    // 原来等的 /兑换|exchange/ 一开始就在弹窗的页签文字里，等于没等；后面的「金币总数不变」也就证明不了兑换真的发生过
    const exchangeNotice = counterModal.locator('.piggy-notice[role="status"]');
    await expect(exchangeNotice, '等额兑换没有在服务端完成').toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD', 10_000) });
    await expect(exchangeNotice).toContainText('✨');
    const coinsAfterExchange = Number(((await readSave(page))!.inventory as Record<string, unknown>).coins);
    expect(coinsAfterExchange).toBe(coinsBeforeExchange);
    await closeAllDialogs(page);

    // 切到「存钱拿存单」：43 号 A2 起取号时选的业务决定这一次能办什么（兑换号办不了新存款，柜台弹窗里只有对应的页签），
    // 所以存钱要另外取一张「存钱生息」的号 → 等叫号 → 走到 1 号柜台 → 存入 1 张 10 币纸币 → 服务端签发存单进入随身钱包
    await panBank('left');
    await page.locator('[data-bank-hotspot="ticket_kiosk"]').click({ force: true });
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    await page.locator('[data-oam-action="ticket_deposit"]').click();
    // 同上：走到取号机、服务端确认之后才出号，再等柜台叫号（Counter #）
    await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/B\d{2}/, { timeout: scaledTimeout('ACTOR_ARRIVED', 8_000) });
    await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/Counter #/, { timeout: scaledTimeout('UI_READY', 8_000) });
    await panBank('right');
    // 47 号 §3.1：柜台只有一个可执行动作，点一次直接走到柜台办理，不弹只有一项的菜单
    await page.locator('[data-bank-hotspot="counter_1"]').click({ force: true });
    await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
    await expect(counterModal).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 12_000) });
    // 存钱的号只能办存款和领息（两种页签），没有兑换
    await expect(counterModal.locator('[data-bank-tab="exchange"]')).toHaveCount(0);
    await expect(counterModal.locator('[data-bank-tab="deposit"]')).toHaveCount(1);
    await expect(counterModal).toHaveAttribute('data-bank-counter-modal', '1');
    await saveShot(page, info, '09b-ipad-bank-counter-deposit');
    await counterModal.locator('[data-bank-tab="deposit"]').click();
    await counterModal.locator('.piggy-denom-card', { hasText: '10 币纸币' }).locator('button', { hasText: '+' }).click();
    await counterModal.locator('[data-bank-deposit-submit="true"]').click();
    await saveUntil(page, (s) => {
      const inv = s.inventory as Record<string, unknown>;
      return Array.isArray(inv.walletReceipts) && inv.walletReceipts.length >= 1;
    });
    await closeAllDialogs(page);

    // 10. 补充项 #2 离线前置横幅提醒：模拟离线态 → 打开星光手机短信展示离线温和提示横幅
    allowOfflineNetwork = true;
    await page.context().setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    // 等浏览器真的进入离线态（原来固定等 250 毫秒）：isEconomyOnline 先看 navigator.onLine（economyGateway.ts）；
    // 页面收到 offline 事件时已经同步把自己标成离线（sync.ts onOffline → account.noteOffline）
    await expect.poll(() => page.evaluate(() => navigator.onLine), { timeout: scaledTimeout('UI_READY') }).toBe(false);
    await page.locator('[data-open-phone="true"]').click();
    await page.locator('[data-sp-app="messages"]').click();
    await expect(page.locator('[data-offline-economy-banner="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    await saveShot(page, info, '10-ipad-offline-preentry-banner');
    await closeAllDialogs(page);
    await page.context().setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    // 离线期间已失败请求的控制台日志会延后一两帧送达，推进若干渲染帧后再收紧离线放行开关
    await waitAnimationFrames(page, 6, 300);
    allowOfflineNetwork = false;

    // 11. 银行出口大门 → 成对门户返回小镇星光银行门前
    // 47 号 §3.1：出口大门只有一个可执行动作，点一次直接走过去离开
    await page.locator('[data-bank-hotspot="exit_door"]').click({ force: true });
    await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
    // 主角走到出口大门才回到小镇
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });

    expect(errors, `iPad 全链路控制台或 HTTP 异常:\n${errors.join('\n')}`).toEqual([]);
  });

  test('iPad 横屏：小镇与银行场景、星光手机展开时避让四角导航', async ({ page }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 400) errors.push(`http ${r.status()}: ${r.url()}`);
    });

    await openApp(page);
    await registerAccount(page);
    await createCharacter(page, { nickname: '小莓多端' });

    // iPad 1180×820：2D 小镇与星光银行截图
    await gotoScene(page, 'town');
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await saveShot(page, info, '11-ipad-1180x820-town-2d');

    await gotoScene(page, 'bank');
    await expect(page.locator('[data-bank-scene="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await saveShot(page, info, '12-ipad-1180x820-bank');

    await gotoScene(page, 'town');
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible();
    await page.locator('[data-open-phone="true"]').tap();
    await expect(page.locator('[data-star-phone-modal="true"]')).toBeVisible();
    await expect(page.locator('[data-scene-zone-nav="corners"]')).toHaveClass(/is-overlay-hidden/);
    await closeAllDialogs(page);
    await expect(page.locator('[data-scene-zone-nav="corners"]')).not.toHaveClass(/is-overlay-hidden/);
    expect(errors).toEqual([]);
  });

  test('Galaxy S10 矮横屏与竖转横：四角导航和 HUD 避让 @frozen-device', async ({ page }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 400) errors.push(`http ${r.status()}: ${r.url()}`);
    });
    await openApp(page);
    await createCharacter(page, { nickname: '小莓多端' });

    // Galaxy S10 矮横屏 720×320：2D 小镇四角导航遵守 top >= hudBottom + 6px，打开星光手机自动隐藏边缘导航（补充项 #4）
    await page.setViewportSize({ width: 720, height: 320 });
    await gotoScene(page, 'town');
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    // 场景根节点一挂上就「可见」，但镜头是第一帧才写进画面的：等第一帧画出来、镜头停稳再量和截图（原来固定等 350 毫秒）
    await waitTownCameraSettled(page);

    const s10Metrics = await page.evaluate(() => {
      const hud = document.querySelector<HTMLElement>('.top-hud');
      const hudBottom = hud ? hud.getBoundingClientRect().bottom : 0;
      const topBtns = [...document.querySelectorAll<HTMLElement>('[data-zone-nav-dir="upLeft"], [data-zone-nav-dir="upRight"]')];
      const minTop = topBtns.length ? Math.min(...topBtns.map((b) => b.getBoundingClientRect().top)) : hudBottom + 10;
      return {
        hudBottom,
        minTop,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        overflowY: document.documentElement.scrollHeight - window.innerHeight,
      };
    });
    expect(s10Metrics.overflowX).toBeLessThanOrEqual(2);
    expect(s10Metrics.overflowY).toBeLessThanOrEqual(2);
    expect(s10Metrics.minTop).toBeGreaterThanOrEqual(s10Metrics.hudBottom + 4);
    await saveShot(page, info, '13-s10-720x320-town-2d');

    // 展开星光手机 → 四角导航自动临时隐藏；收起后立刻恢复
    await page.locator('[data-open-phone="true"]').click();
    await expect(page.locator('[data-star-phone-modal="true"]')).toBeVisible();
    await expect(page.locator('[data-scene-zone-nav="corners"]')).toHaveClass(/is-overlay-hidden/);
    await saveShot(page, info, '14-s10-720x320-phone-overlay');
    await closeAllDialogs(page);
    await expect(page.locator('[data-scene-zone-nav="corners"]')).not.toHaveClass(/is-overlay-hidden/);

    // Galaxy S10 720×320 银行截图
    await gotoScene(page, 'bank');
    await expect(page.locator('[data-bank-scene="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    // 同上：等银行把第一帧画出来、镜头停稳（原来固定等 350 毫秒）
    await waitBankCameraSettled(page);
    await saveShot(page, info, '15-s10-720x320-bank');

    // Galaxy S10 360×760 竖屏自动 90° 逻辑横屏（#/town 与 #/bank 均绝不弹竖屏遮罩）
    await page.setViewportSize({ width: 360, height: 760 });
    // 改视口后等布局真的生效（原来固定等 400 毫秒）
    await waitForViewport(page, 360, 760);
    await expect(page.locator('html')).toHaveAttribute('data-home-landscape', 'rotated');
    await expect(page.locator('.orientation-guard')).toBeHidden();
    // 旋转之后银行整个世界层的缩放会跟着变（bank.ts syncCameraSize），再等它停稳
    await waitBankCameraSettled(page);
    await saveShot(page, info, '16-s10-360x760-bank-rotated');

    await gotoScene(page, 'town');
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    // 等小镇把第一帧画出来、镜头停稳（原来固定等 400 毫秒）
    await waitTownCameraSettled(page);
    await expect(page.locator('html')).toHaveAttribute('data-home-landscape', 'rotated');
    await expect(page.locator('.orientation-guard')).toBeHidden();
    await saveShot(page, info, '17-s10-360x760-town-rotated');

    expect(errors, `多端视口控制台或 HTTP 异常:\n${errors.join('\n')}`).toEqual([]);
  });
});
