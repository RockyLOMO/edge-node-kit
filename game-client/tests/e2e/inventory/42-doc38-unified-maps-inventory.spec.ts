import { focusMarketSku, focusMarketStation } from '../domains/shopping';
import { viewTownBuilding } from '../domains/portals';
/**
 * Doc 38 V5 统一地图内核、实体背包库存与 iPad Air 11 (1180×820) 拟真全链路验收：
 *
 * 覆盖核心里程碑 M0b–M7b 与全部 5 项已采纳体验增强：
 * 1. 小屋首次进入客厅后查看玄关 + 挂包架/My Bags（背双肩包优先）+ 玄关实体居民手册（book.town_guide）+ 只读地图总览；
 * 2. 星光手机固定竖屏设备壳（无外层标题/Put Away、顶部返回 + 底部回桌面）+ 10 个 App（4 列）真可用贴纸/相册/食谱（实时购物清单 + 置顶灶台待做）+
 *    单行联系人进详情页（合并好友好感度）+ 短信领每日 15 币零花钱与滚动位置稳定 + 仅相机/浏览器占位；
 * 3. 旧 `#/album` 路由安全重定向至 `#/home` 不白屏；
 * 4. 大尺度 2D 梦幻小镇（2800×1840，无 album 建筑，超市>银行>小屋，6 体型行走市民）+ 成对门户进超市；
 * 5. 2D 拟真星光超市（1680×1120，无推车入场，29 SKU，顺手放包借车/借车，无购物出口路标，结账进真实背包不瞬移冰箱，
 *    餐饮区消耗随身饮品，找阿阳老板入职穿制服/离职，出口门回小镇）；
 * 6. 同尺度升级星光银行（1620×360，保安大叔 + 玻璃后一女一男柜员，取号在顶部只读 SceneStatusSlot 展示，出口回小镇）；
 * 7. 回到小屋冰箱打开双容器 TransferView 儿童极简默认层（点一下=1个 / Store All）把随身食材放进冰箱；
 * 8. PC 1440×900 同 1180:820 逻辑画布等比居中无滚动条。
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  closeAllDialogs,
  closeCelebrations,
  createCharacter,
  goHomeZone,
  expect,
  fastTest as test,
  gotoScene,
  openApp,
  readSave,
  registerAccount,
  saveUntil,
  tapHomeProp,
  tapWhenClear,
  waitForHomeCameraSettled,
  waitForSceneCameraSettled,
  waitForViewport,
} from '../helpers';

const SHOT_DIR = process.env.DOC38_SHOT_DIR ?? '';
if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });

async function saveShot(page: Page, info: TestInfo, name: string): Promise<void> {
  const outPath = SHOT_DIR ? join(SHOT_DIR, `${name}.png`) : info.outputPath(`${name}.png`);
  await page.screenshot({ path: outPath, animations: 'disabled' });
}

async function inputMathDigits(page: Page, value: number): Promise<void> {
  for (const ch of String(value)) {
    await page.locator('.modal-checkout .checkout-key', { hasText: new RegExp(`^${ch}$`) }).click();
  }
  await page.locator('.modal-checkout .checkout-confirm-btn').click();
}

async function payExactWithWallet(page: Page, total: number): Promise<void> {
  let rem = total;
  const order: Array<[string, number]> = [
    ['bill_50', 50],
    ['bill_20', 20],
    ['bill_10', 10],
    ['bill_5', 5],
    ['coin_5', 5],
    ['coin_2', 2],
    ['coin_1', 1],
  ];
  for (const [id, denom] of order) {
    while (rem >= denom) {
      const btn = page.locator(`.modal-checkout [data-wallet-denom-id="${id}"]`);
      if (await btn.isDisabled()) break;
      await btn.click();
      rem -= denom;
    }
  }
  await page.locator('.modal-checkout .checkout-pay-btn').click();
}

type Save = NonNullable<Awaited<ReturnType<typeof readSave>>>;

/** 存档里背在背上的包（inventory.physical.backBagId）；没背时是 null */
const backBagIdOf = (save: Save): string | null => ((save.inventory as Record<string, unknown>).physical as { backBagId: string | null } | undefined)?.backBagId ?? null;

/** 顶部只读 SceneStatusSlot 此刻的状态：无障碍名称里同时有中英文，不受界面语言影响 */
const sceneStatusOf = async (page: Page): Promise<string> => (await page.locator('[data-scene-status-slot="true"]').getAttribute('aria-label')) ?? '';

/** 状态槽里的购物车件数（「Customer · Cart (2)」）；还没借到车时是 -1 */
const cartCountOf = async (page: Page): Promise<number> => Number(/Cart \((\d+)\)/.exec(await sceneStatusOf(page))?.[1] ?? -1);

test.describe('Doc 38 V5 统一地图、实体库存与四大场景拟真端到端验收', () => {
  test('iPad Air 11 (1180×820)：小屋玄关/背包/手册 → 手机9宫格 → 2D大尺度小镇 → 2D超市29SKU/入职 → 同尺度银行 → 冰箱TransferView', async ({
    page,
  }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL'));
    await page.setViewportSize({ width: 1180, height: 820 });

    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
    });
    page.on('response', (r) => {
      if (r.status() >= 400) errors.push(`http ${r.status()}: ${r.url()}`);
    });

    // 1. 注册登录创建角色 → 从小屋客厅开始探索
    await openApp(page);
    await registerAccount(page);
    await createCharacter(page, { nickname: '苏小莓38', petName: '小橘' });
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });
    // 进屋后等房间镜头停稳（连续 3 帧 viewBox 不变）再往下量、往下点
    await waitForHomeCameraSettled(page);

    // 验证 HUD 顺序与精简：钱包、手机、我的包、只读地图、唯一齿轮；绝无顶部 album 入口、绝无常驻圆球
    await expect(page.locator('[data-open-wallet="true"]')).toBeVisible();
    await expect(page.locator('[data-open-phone="true"]')).toBeVisible();
    await expect(page.locator('[data-open-bags="true"]')).toBeVisible();
    await expect(page.locator('[data-open-map="true"]')).toBeVisible();
    await expect(page.locator('[data-hud="album"]')).toHaveCount(0);
    await expect(page.locator('[data-zone-index-toggle="true"]')).toHaveCount(0);

    await expect(page.locator('.live-room-canvas [data-tv-screen]').first()).toBeInViewport();
    await goHomeZone(page, 'entryway');
    await waitForHomeCameraSettled(page);
    // 验证玄关挂包架与实体居民手册可见
    await expect(page.locator('[data-home-prop="entryway_bag_rack"]')).toBeVisible();
    await expect(page.locator('[data-home-prop="town_guide_book"]')).toBeVisible();
    await saveShot(page, info, '01-ipad-home-entryway');

    // 2. Doc 40 沉浸式玄关真实 2 挂钩架：点击挂钩 0 上的基础双肩包 → 在轻量菜单中现场背上双肩包；再打开 HUD「我的包」核对已背上且无远程装备按钮
    await tapWhenClear(page, page.locator('[data-rack-hook="0"]'));
    // 47 号 §3.1：挂着的双肩包只有一个可执行动作（背上），主角走到挂架旁边后直接背上，不弹只有一项的菜单
    await expect(page.locator('[data-object-menu="true"]')).toBeHidden({ timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) });
    // 「背上双肩包」是一次存档提交（equipBag）：等存档里真的背上了再打开「我的包」核对
    await saveUntil(page, (s) => backBagIdOf(s) !== null, '双肩包没有背上');

    await page.locator('[data-open-bags="true"]').click();
    const bagsModal = page.locator('[data-my-bags-panel="true"]');
    await expect(bagsModal).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await expect(bagsModal).toContainText(/Backpack|双肩包/);
    await expect(bagsModal).not.toContainText(/Bags at Home Rack/);
    await saveShot(page, info, '02-ipad-home-bags-panel');
    await closeAllDialogs(page);

    // 3. 点击玄关实体居民手册 book.town_guide → 打开大幅图书弹窗，切换章节，零传送
    await tapHomeProp(page, 'town_guide_book');
    const bookModal = page.locator('[data-town-guide-book="true"]');
    await expect(bookModal).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) });
    await bookModal.locator('[data-tgb-tab="shopping"]').click();
    await expect(bookModal.locator('[data-tgb-chapter="shopping"]')).toBeVisible();
    await bookModal.locator('[data-tgb-tab="milestones"]').click();
    await expect(bookModal.locator('[data-tgb-chapter="milestones"]')).toBeVisible();
    await saveShot(page, info, '03-ipad-home-town-guide-book');
    await closeAllDialogs(page);

    // 4. 打开只读地图总览（绝无传送/Find Me）
    await page.locator('[data-open-map="true"]').click();
    const mapOverview = page.locator('[data-map-overview][data-readonly="true"]');
    await expect(mapOverview).toBeVisible({ timeout: scaledTimeout('UI_READY', 6_000) });
    await expect(mapOverview).not.toContainText(/Find Me|传送/);
    await closeAllDialogs(page);

    // 5. 打开固定竖屏星光手机：10 个 App（4 列）、顶部返回键 + 底部回桌面横条、真实贴纸/相册/食谱与联系人详情
    await page.locator('[data-open-phone="true"]').click();
    const phone = page.locator('[data-star-phone-modal="true"]');
    await expect(phone).toBeVisible();
    await expect(phone.locator('[data-sp-app]')).toHaveCount(10);
    await saveShot(page, info, '04-ipad-phone-9app-desktop');

    // 5a. 短信领 15 币每日零花钱
    const coinsBeforeSms = Number(((await readSave(page))!.inventory as Record<string, unknown>).coins);
    await phone.locator('[data-sp-app="messages"]').click();
    await expect(phone.locator('[data-sp-thread="claire"]')).toBeVisible({ timeout: scaledTimeout('UI_READY') });
    await phone.locator('[data-sp-thread="claire"]').click();
    await expect(phone.locator('[data-sp-screen="thread"]')).toBeVisible({ timeout: scaledTimeout('UI_READY') });
    const claimBtn = phone.locator('[data-sp-claim]').first();
    await expect(claimBtn).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await claimBtn.click();
    await saveUntil(page, (s) => Number((s.inventory as Record<string, unknown>).coins) === coinsBeforeSms + 15);

    // 5b. 单行联系人 → 详情页（合并好友好感度）
    await phone.locator('[data-sp-home="true"]').click();
    await phone.locator('[data-sp-app="contacts"]').click();
    await phone.locator('[data-sp-contact="leo"]').click();
    await expect(phone.locator('[data-sp-contact-detail="leo"]')).toBeVisible();
    await saveShot(page, info, '05-ipad-phone-contact-detail');

    // 5c. 贴纸 & 相册 & 食谱（实时购物清单 + 置顶灶台待做，零传送）
    await phone.locator('[data-sp-home="true"]').click();
    await phone.locator('[data-sp-app="stickers"]').click();
    await expect(phone.locator('[data-sp-screen="stickers"]')).toBeVisible();

    await phone.locator('[data-sp-home="true"]').click();
    await phone.locator('[data-sp-app="photos"]').click();
    await expect(phone.locator('[data-sp-screen="photos"]')).toBeVisible();

    await phone.locator('[data-sp-home="true"]').click();
    await phone.locator('[data-sp-app="recipes"]').click();
    await expect(phone.locator('[data-sp-screen="recipes"]')).toBeVisible();
    await phone.locator('[data-sp-home-dish]').first().click();
    await expect(phone.locator('[data-sp-screen="recipe-detail"]')).toBeVisible();
    await expect(phone.locator('[data-sp-shop-sku]').first()).toBeVisible();
    await phone.locator('[data-sp-pin-recipe]').click();
    await saveShot(page, info, '06-ipad-phone-recipes-shopping');

    // 儿童频道、相机与浏览器为占位 App
    for (const ph of ['kidsTv', 'camera', 'browser'] as const) {
      await phone.locator('[data-sp-home="true"]').click();
      await phone.locator(`[data-sp-app="${ph}"]`).click();
      await expect(phone.locator(`[data-sp-screen="${ph}"][data-sp-placeholder="true"]`)).toBeVisible();
    }
    await phone.locator('[data-sp-home="true"]').click();
    await phone.locator('[data-sp-back="true"]').click();
    await expect(phone).toBeHidden();

    // 6. 旧 #/album 路由安全重定向至 #/home 不崩溃
    await page.evaluate(() => {
      window.location.hash = '#/album';
    });
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 10_000) });
    expect(page.url()).toContain('#/home');

    // 7. 进入大尺度 2D 梦幻小镇（2800×1840，无 album 建筑，超市>银行>小屋）
    await gotoScene(page, 'town');
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await expect(page.locator('[data-town-building="album"]')).toHaveCount(0);
    await closeCelebrations(page);
    await viewTownBuilding(page, 'supermarket');
    await viewTownBuilding(page, 'bank');
    await saveShot(page, info, '07-ipad-town-fullscale');

    // 8. 进入 2D 拟真星光超市（2400×540 主卖场，入场时未借车，29 SKU）
    await gotoScene(page, 'supermarket');
    await expect(page.locator('[data-market-scene="v5-2d"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await expect(page.locator('[data-market-sku]')).toHaveCount(29);
    await expect(page.locator('.market-mode-bar')).toHaveCount(0);
    await expect(page.locator('.living-shop-tray')).toHaveCount(0);
    // 43 号 H20：第一次走完「小屋 → 小镇 → 超市」会弹「获得新贴纸」的庆祝弹窗，盖着时场景不响应点击；
    // 「到访」一落盘它就弹出来（贴纸 town_route_first）：等它真的出现再收掉
    await expect(page.locator('.modal-backdrop.open .modal-reward')).toBeVisible({ timeout: scaledTimeout('UI_READY') });
    await closeCelebrations(page);
    await saveShot(page, info, '08-ipad-supermarket-entrance');

    // 8a. 在入口借一辆购物车（cart_rack → take_cart）
    await tapWhenClear(page, page.locator('[data-market-station="cart_rack"]'));
    // 47 号 §3.1：车架只有一个可执行动作（借车），走到位之后直接执行
    await expect(page.locator('[data-object-menu="true"]')).toBeHidden({ timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) });
    // 借车要等服务器确认这笔购物才算借到：等顶部状态槽从「入口未借车」变成「Customer · Cart (0)」
    await expect.poll(() => cartCountOf(page), { timeout: scaledTimeout('UI_READY') }).toBe(0);

    // 8b. 滑动镜头到前排拿 1 个苹果 (apple, 3★)，再滑到后排拿 1 瓶矿泉水 (bottled_water, 2★)
    await focusMarketSku(page, page.locator('[data-market-sku="apple"]'));
    await tapWhenClear(page, page.locator('[data-market-sku="apple"]'));
    // 点商品后主角先走到货架边，菜单才打开
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 14_000) });
    await page.locator('[data-oam-action="add_cart"]').click();
    // 放进购物车后顶部状态槽的件数加一
    await expect.poll(() => cartCountOf(page), { timeout: scaledTimeout('UI_READY') }).toBe(1);
    await saveShot(page, info, '09-ipad-supermarket-shelves');

    await focusMarketSku(page, page.locator('[data-market-sku="bottled_water"]'));
    await tapWhenClear(page, page.locator('[data-market-sku="bottled_water"]'));
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 14_000) });
    await page.locator('[data-oam-action="add_cart"]').click();
    await expect.poll(() => cartCountOf(page), { timeout: scaledTimeout('UI_READY') }).toBe(2);

    // 8c. 切到收银区去收银台结账（apple 3 + bottled_water 2 = 5★），验证先弹装包预览再收银，且装入随身背包而非自动进冰箱
    await focusMarketStation(page, 'checkout_counter', 228);
    await tapWhenClear(page, page.locator('[data-market-station="checkout_counter"]'));
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 12_000) });
    await page.locator('[data-oam-action="leo_checkout"]').click();
    const packConfirmBtn = page.locator('[data-pack-confirm="true"]');
    await expect(packConfirmBtn).toBeVisible({ timeout: scaledTimeout('UI_READY') });
    await saveShot(page, info, '10-ipad-supermarket-checkout');
    await packConfirmBtn.click();
    await expect(page.locator('.modal-checkout')).toBeVisible({ timeout: scaledTimeout('UI_READY', 12_000) });
    await inputMathDigits(page, 5);
    await payExactWithWallet(page, 5);
    await saveUntil(page, (s) => {
      const phys = (s.inventory as Record<string, unknown>)?.physical as { stacks?: Array<{ sku: string }> } | undefined;
      return Boolean(phys?.stacks?.some((st) => st.sku === 'apple') && phys?.stacks?.some((st) => st.sku === 'bottled_water'));
    });
    await closeAllDialogs(page);

    // 验证刚买的 apple 还在随身包里，并未自动瞬移进家里冰箱（pantry.apple === 0）
    const saveAfterBuy = (await readSave(page))!;
    const homePantryAfterBuy = ((saveAfterBuy.inventory as Record<string, unknown>).pantry ?? {}) as Record<string, number>;
    expect(homePantryAfterBuy.apple ?? 0).toBe(0);

    // 8d. 找阿阳老板入职穿上制服，核对顶部只读 SceneStatusSlot 显示员工状态，再离职
    await focusMarketStation(page, 'checkout_counter', 228);
    await tapWhenClear(page, page.locator('[data-npc-id="leo"]'));
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) });
    await page.locator('[data-oam-action="leo_hire"]').click();
    await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/Employee|员工/, { timeout: scaledTimeout('UI_READY') });
    await saveShot(page, info, '11-ipad-supermarket-employee');
    await tapWhenClear(page, page.locator('[data-npc-id="leo"]'));
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 10_000) });
    await page.locator('[data-oam-action="leo_quit"]').click();
    // 离职后顶部状态槽不再显示员工身份：等它真的换回去再离开超市
    await expect(page.locator('[data-scene-status-slot="true"]')).not.toContainText(/Employee|员工/, { timeout: scaledTimeout('UI_READY') });

    // 9. 进入升级后的同尺度星光银行（1620×360），验证取号后在顶部只读 SceneStatusSlot 展示
    await gotoScene(page, 'bank');
    await expect(page.locator('[data-bank-scene="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await expect(page.locator('[data-bank-actor="guard"]')).toBeVisible();
    await page.locator('[data-zone-nav-target="ticket"]').tap();
    await waitForSceneCameraSettled(page, '[data-bank-stage] .bank-world', 'transform');
    await tapWhenClear(page, page.locator('[data-bank-hotspot="ticket_kiosk"]'));
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('UI_READY') });
    await page.locator('[data-oam-action="ticket_exchange"]').click();
    await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/A02/, { timeout: scaledTimeout('UI_READY') });
    // 银行入口只显示保安。进入柜台区后再检查两位柜员，屏外人物会被裁剪。
    for (const zone of ['waiting', 'counters']) {
      await page.locator(`[data-zone-nav-target="${zone}"]`).tap();
      await waitForSceneCameraSettled(page, '[data-bank-stage] .bank-world', 'transform');
    }
    for (const id of ['teller_1', 'teller_2']) {
      const teller = page.locator(`[data-bank-actor="${id}"]`);
      await expect(teller).toBeVisible();
      await expect(teller).toBeInViewport();
    }
    await saveShot(page, info, '12-ipad-bank-upgraded');

    // 10. 回家厨房冰箱 → 打开双容器 TransferView 儿童极简默认层 → 点 Store All 把随身苹果存入冰箱
    await gotoScene(page, 'home');
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 15_000) });
    await goHomeZone(page, 'kitchen');
    await tapHomeProp(page, 'fridge');
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 12_000) });
    await page.locator('[data-oam-more="true"]').click();
    await expect(page.locator('[data-kitchen-view="fridge"]')).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await page.locator('[data-open-fridge-transfer="true"]').click();
    const transferView = page.locator('[data-transfer-view="true"]');
    await expect(transferView).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await saveShot(page, info, '13-ipad-home-transfer-view');
    const storeAllBtn = transferView.locator('button', { hasText: /Store All|全部放进去/ }).first();
    await expect(storeAllBtn).toBeVisible();
    await storeAllBtn.click();
    await saveUntil(page, (s) => {
      const pantry = ((s.inventory as Record<string, unknown>).pantry ?? {}) as Record<string, number>;
      return (pantry.apple ?? 0) >= 1;
    });
    await closeAllDialogs(page);

    expect(errors, `Doc 38 iPad 全链路异常:\n${errors.join('\n')}`).toEqual([]);
  });

  test('PC 1440×900：同 1180:820 逻辑画布等比居中无页面滚动条 @frozen-device', async ({ page }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 90_000));
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
    });

    await openApp(page);
    await registerAccount(page);
    await createCharacter(page, { nickname: '小莓PC', petName: '小橘' });
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('UI_READY', 15_000) });
    // 量页面滚动条之前等布局真的生效：视口到位后再过两帧（ResizeObserver 和场景自己的重排）
    await waitForViewport(page, 1440, 900);

    const metrics = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      overflowY: document.documentElement.scrollHeight - window.innerHeight,
    }));
    expect(metrics.overflowX).toBeLessThanOrEqual(2);
    expect(metrics.overflowY).toBeLessThanOrEqual(2);
    await saveShot(page, info, '14-pc-1440x900-proportional-home');

    expect(errors, `PC 等比渲染异常:\n${errors.join('\n')}`).toEqual([]);
  });
});
