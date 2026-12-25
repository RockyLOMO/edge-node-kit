/**
 * 全镇生活化重构 & 5 区域大宅深度专项端到端测试（1180×820 iPad Air 11" 横屏 + 820×1180 竖屏旋转遮罩）：
 * 1. 无阻塞启动（自动入场无需卡在手动点开始）、横屏全舞台零滚动条、开局 60 币存钱罐；
 * 2. 星光手机克莱尔镇长欢迎来电（非阻塞响铃且无顶部穿帮手机）；
 * 3. 5 区域横向卷轴大宅（最左侧卫生间洗脸/马桶 Pee+Pupu+Flush/泡泡浴缸、卧室大床精确睡该床并盖被子、衣柜锁性别、无墙壁/家具静态文字、主角动作去换装+坐地上/躺地上、Find Me 定位按钮与镜头不自动弹回）；
 * 4. 宠物条顶部按钮无截断、Sleep↔Wake Up 切换并立刻清除 Zzz、Pet's Wish 提示条不与宠物条重叠；
 * 5. 环境面板去掉主题购买、布置抽屉去掉待购且支持 5 房间选择+独立墙地主题；
 * 6. 星光超市新增第 5 展台「家居主题展台」买墙地主题 + 买菜 → 统一自主收银台找零 → 家庭厨房冰箱/灶台/高餐桌/高餐椅独立交互；
 * 7. 闪亮理发店 + 魔法服饰店 + 魔法面包房 + 星光手机零花钱 + 竖屏旋转遮罩；
 * 8. 全程输出真实截图供人工视觉验收。
 */
import { join } from 'node:path';
import {
  closeAllDialogs,
  createCharacter,
  expect,
  expectHealthyPage,
  gotoScene,
  openApp,
  readSave,
  roomOfSave,
  saveUntil,
  test,
} from '../e2e/helpers';

const SHOT_DIR = process.env.REFACTOR_SHOT_DIR ?? '';

test.use({
  viewport: { width: 1180, height: 820 },
  hasTouch: true,
});

test('iPad Air 11" 横屏全流程：5区大宅含卫生间、统一物品交互、无遮挡宠物条、超市家居展台与全镇店铺', async ({ page }, info) => {
  const shot = async (name: string) => {
    await expectHealthyPage(page);
    const outPath = SHOT_DIR ? join(SHOT_DIR, `${name}.png`) : info.outputPath(`${name}.png`);
    await page.screenshot({ path: outPath, animations: 'disabled' });
  };

  // 1. 建角自动进入 5 区域横向卷轴大宅（无手动点开始卡顿、首次进入星光手机轻柔响铃；Doc 37 升级为边缘 SceneZoneNavigation）
  const goZone = async (zoneId: string) => {
    const direct = page.locator(`[data-zone-nav-target="${zoneId}"]`);
    if ((await direct.count()) > 0 && (await direct.isVisible())) {
      await direct.click();
    } else {
      await page.locator('[data-zone-index-toggle="true"]').click();
      await page.locator(`[data-zone-index-item="${zoneId}"]`).click();
    }
    await page.waitForTimeout(550);
  };
  await openApp(page);
  await createCharacter(page, { nickname: '星小莓' });
  await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('[data-open-phone="true"].is-ringing')).toBeVisible();
  await expect(page.locator('[data-scene-zone-nav="linear"]')).toBeVisible();
  await expect(page.locator('[data-open-wallet="true"]')).toBeVisible();

  // 校验横屏无页面滚动条
  const overflow = await page.evaluate(() => ({
    x: document.documentElement.scrollWidth - window.innerWidth,
    y: document.documentElement.scrollHeight - window.innerHeight,
  }));
  expect(overflow.x).toBeLessThanOrEqual(2);
  expect(overflow.y).toBeLessThanOrEqual(2);

  // 校验开局 60 币、镜头自动跟随默认关闭、无重复墙壁/家具静态文字
  const initial = (await readSave(page))!;
  expect((initial.inventory as Record<string, unknown>).coins).toBe(60);
  expect((initial.settings as Record<string, unknown>).autoFollowCamera).toBe(false);
  expect('chineseNarration' in ((initial.settings ?? {}) as Record<string, unknown>)).toBe(false);
  const svgText = (await page.locator('.live-room-canvas').textContent()) ?? '';
  expect(svgText).not.toContain('Bedroom');
  expect(svgText).not.toContain('Cozy Bed');
  await shot('01-home-panoramic');

  // 2. 点击星光手机查收克莱尔镇长欢迎短信（Doc 37 M8 改为服务端短信引导）
  await page.locator('[data-open-phone="true"]').click();
  await expect(page.locator('[data-star-phone-modal="true"]')).toBeVisible();
  await page.locator('[data-sp-app="messages"]').click();
  await expect(page.locator('[data-sp-thread="claire"]')).toBeVisible({ timeout: 10_000 });
  await page.locator('[data-sp-thread="claire"]').click();
  await expect(page.locator('[data-sp-screen="thread"]')).toBeVisible({ timeout: 10_000 });
  await shot('02-star-phone-call');
  await page.locator('.sp-sms-bubble').first().click();
  await saveUntil(page, (s) => Boolean(((s.progress as Record<string, unknown>).storyFlags as Record<string, unknown>)?.star_phone_welcomed));
  await closeAllDialogs(page);

  // 3. 点击 HUD 随身钱包图标查看 7 面额与容量，再点客厅物理存钱罐（Doc 37 存钱罐仅存取不换币）
  await page.locator('[data-open-wallet="true"]').click();
  await expect(page.locator('[data-wallet-panel="true"]')).toBeVisible();
  await closeAllDialogs(page);
  await page.locator('[data-piggy-bank="1"]').dispatchEvent('click');
  await expect(page.locator('.piggy-bank-modal')).toBeVisible({ timeout: 8_000 });
  await shot('03-piggy-bank');
  await closeAllDialogs(page);

  // 4. 点击客厅大窗窗帘拉上再拉开，验证持久化 curtainsOpen（V3：各房间窗帘独立，拉客厅帘不关卧室帘）
  await page.locator('[data-curtains="1"]').click({ force: true });
  await saveUntil(page, (s) => (roomOfSave(s, 'home') as Record<string, unknown>).curtainsOpen === false);
  await expect(page.locator('[data-curtains="1"][data-open="false"]')).toBeVisible();
  await expect(page.locator('[data-curtains="bedroom"][data-open="true"]')).toHaveCount(1);
  await page.locator('[data-curtains="1"]').click({ force: true });
  await saveUntil(page, (s) => (roomOfSave(s, 'home') as Record<string, unknown>).curtainsOpen === true);

  // 5. 最左侧卫生间 Bathroom：就近分页菜单（马桶 Pee/Poop/Flush/Stand Up → 台盆 Wash hands/Wash face → 浴缸泡泡澡 + 临时泳衣）
  await goZone('bathroom');
  await expect(page.locator('[data-home-prop="bath_sink"]')).toBeVisible();
  await expect(page.locator('[data-home-prop="bath_toilet"]')).toBeVisible();
  await expect(page.locator('[data-home-prop="bath_tub"]')).toBeVisible();
  await page.locator('[data-home-prop="bath_toilet"]').click({ force: true });
  await expect(page.locator('[data-object-menu="true"][data-target-id="builtin:bath_toilet"]')).toBeVisible({ timeout: 8_000 });
  await page.locator('[data-oam-action="pee"]').click();
  // Doc 37 §2.1 #4：实际动作确认后交互面板自动关闭，再次点击马桶水箱继续冲水与起立（避免点中前景坐着的主角）
  await page.locator('[data-home-prop="bath_toilet"]').dispatchEvent('click');
  await expect(page.locator('[data-object-menu="true"][data-target-id="builtin:bath_toilet"]')).toBeVisible({ timeout: 6_000 });
  await page.locator('[data-oam-action="flush"]').click();
  await page.locator('[data-home-prop="bath_toilet"]').dispatchEvent('click');
  await expect(page.locator('[data-object-menu="true"][data-target-id="builtin:bath_toilet"]')).toBeVisible({ timeout: 6_000 });
  await page.locator('[data-oam-action="stand"]').click();
  await page.locator('[data-home-prop="bath_sink"]').click({ force: true });
  await expect(page.locator('[data-object-menu="true"][data-target-id="builtin:bath_sink"]')).toBeVisible({ timeout: 6_000 });
  await page.locator('[data-oam-action="wash_hands"]').click();
  await page.waitForTimeout(350);
  await page.locator('[data-home-prop="bath_tub"]').click({ force: true });
  await expect(page.locator('[data-object-menu="true"][data-target-id="builtin:bath_tub"]')).toBeVisible({ timeout: 6_000 });
  await page.locator('[data-oam-action="bath"]').click();
  await expect(page.locator('[data-seat-kind="bathtub"]')).toBeVisible({ timeout: 6_000 });
  await shot('04-bathroom-bath');

  // 6. 卧室 Bedroom：点击卧室大床精确睡在这张床上并盖上被子（图 2 & 图 3）；衣柜内无性别切换
  await goZone('bedroom');
  await page.locator('[data-home-prop="bedroom_bed"]').click({ force: true });
  await expect(page.locator('[data-bed-quilt="true"]')).toBeVisible({ timeout: 5_000 });
  await shot('05-bedroom-bed-quilt');
  await page.locator('[data-home-prop="wardrobe"]').click({ force: true });
  await expect(page.locator('[data-home-prop="wardrobe"][data-wardrobe-open="true"]')).toBeVisible();
  await expect(page.locator('[data-entity-panel="true"] [data-bw-item]').first()).toBeVisible();
  await page.locator('[data-entity-panel="true"] [data-oam-more="true"]').click();
  await expect(page.locator('[data-wardrobe-modal="true"]')).toBeVisible();
  await expect(page.locator('[data-body-type]')).toHaveCount(0);
  await shot('06-wardrobe-modal');
  await closeAllDialogs(page);

  // 7. 屏外主角定位指示器 + 主角就近分页动作菜单（无自由换装，翻页含坐地上/躺地上）
  await goZone('kitchen');
  await expect(page.locator('[data-offscreen-player="true"]')).toBeVisible({ timeout: 6_000 });
  await page.locator('[data-offscreen-player="true"]').click();
  await expect(page.locator('[data-offscreen-player="true"]')).toBeHidden({ timeout: 6_000 });
  await page.waitForTimeout(250);
  await page.locator('[data-entity="player"]').dispatchEvent('click');
  await expect(page.locator('[data-object-menu="true"][data-target-id="actor:player"]')).toBeVisible();
  await expect(page.locator('[data-oam-action="wardrobe"]')).toHaveCount(0);
  await page.locator('[data-oam-next="true"]').click();
  await expect(page.locator('[data-oam-action="sit_floor"]')).toBeVisible();
  await expect(page.locator('[data-oam-action="lie_floor"]')).toBeVisible();
  await page.locator('[data-oam-action="sit_floor"]').click();
  await shot('07-player-dock-sit');

  // 8. 宠物统一 EntityInteractionPanel（Doc 37 收口 Care / Play / Dress / Wish 标签页，取消旧顶部 action-dock）
  const openPetPanel = async () => {
    await page.locator('.stage-orb.orb-pet').click();
    await expect(page.locator('[data-object-menu="true"][data-target-id="actor:pet"]')).toBeVisible({ timeout: 6_000 });
  };
  const clickPetAction = async (actionId: string) => {
    await openPetPanel();
    const btn = page.locator(`[data-oam-action="${actionId}"]`);
    if ((await btn.count()) === 0) {
      await page.locator('[data-oam-next="true"]').click();
    }
    await expect(btn).toBeVisible({ timeout: 5_000 });
    await btn.click();
  };
  // 摸摸 & 喂食两次解锁 Sleep（affinity >= 2）
  await clickPetAction('pet_pet');
  await saveUntil(page, (s) => Number((s.pet as Record<string, unknown>).affinity) >= 1);
  await closeAllDialogs(page);
  await clickPetAction('pet_feed');
  await saveUntil(page, (s) => Number((s.pet as Record<string, unknown>).affinity) >= 2);
  await closeAllDialogs(page);
  // 点击 Sleep → 再次打开宠物面板变为 Wake Up 叫醒 & 出现 Zzz → 再点 Wake Up 立即清除 Zzz
  await clickPetAction('pet_sleep');
  await saveUntil(page, (s) => (s.pet as Record<string, unknown>).sleeping === true);
  await closeAllDialogs(page);
  await clickPetAction('pet_wake');
  await saveUntil(page, (s) => (s.pet as Record<string, unknown>).sleeping === false);
  await closeAllDialogs(page);
  await expect(page.locator('.pet-prop-zzz')).toHaveCount(0);
  // 切到 Wish 观察小伙伴标签并触发观察心愿
  await openPetPanel();
  await page.locator('[data-oam-tab="wish"]').click();
  await page.locator('[data-oam-action="pet_wish_start"]').click();
  await expect(page.locator('.pet-wish-banner')).toBeVisible();
  await shot('08-pet-dock-wish');
  await page.locator('.pet-wish-banner').getByRole('button', { name: /Free Care|退出心愿/ }).click();

  // 9. 环境面板无主题购买（图 5）；布置模式无「待购」、5 房间选择器与单房间主题套用（图 6）
  await page.locator('.stage-orb.orb-env').click();
  await expect(page.locator('.home-env-popover.is-open')).toBeVisible();
  await expect(page.locator('.home-env-popover')).not.toContainText('🔒');
  await page.locator('.env-close-btn').click();

  await page.locator('.stage-orb.orb-arrange').click();
  await expect(page.locator('.room-drawer.is-open')).toBeVisible();
  await expect(page.locator('.room-drawer')).not.toContainText('待购');
  await expect(page.locator('[data-arrange-zone]')).toHaveCount(5);
  await page.locator('[data-arrange-zone="bathroom"]').click();
  await page.locator('[data-arrange-tab="themes"]').click();
  await page.locator('[data-apply-zone-theme="strawberry"]').click();
  await saveUntil(page, (s) => {
    const r = roomOfSave(s, 'home') as Record<string, unknown>;
    const zt = (r.zoneThemes ?? {}) as Record<string, string>;
    return zt.bathroom === 'strawberry' && r.themeId === 'strawberry';
  });
  await shot('09-arrange-5room-drawer');
  await page.locator('.room-drawer').getByRole('button', { name: /Done|完成布置/ }).click();

  // 10. 星光超市（共享 SceneRuntime 全景版）：家居主题展台买薄荷瓷砖主题(30) + 实景番茄(3) + 鸡蛋(2) = 35 币 → 收银台自主结账
  await gotoScene(page, 'supermarket');
  await expect(page.locator('[data-market-scene="v3"]')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.living-shop-tray')).toHaveCount(0);
  await expect(page.locator('[data-entity="pet"]')).toBeVisible();
  // 跳转到家居主题展台，点击实景展台打开订单卡弹窗并选中 bath_mint（显示真实名称而非 "Room Theme"）
  await goZone('decor');
  await page.locator('[data-market-station="stand_decor"]').click({ force: true });
  await expect(page.locator('[data-market-decor-modal="true"]')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('[data-sm-theme="bath_mint"]')).toBeVisible();
  await expect(page.locator('[data-sm-theme="bath_mint"]')).not.toContainText('Room Theme');
  await page.locator('[data-sm-theme="bath_mint"] button').click();
  await shot('10-supermarket-decor');
  await closeAllDialogs(page);
  // 跳转到蔬果区，点击实景番茄 SKU → 走近弹出就近菜单 → 加入购物车
  await goZone('produce');
  await page.locator('[data-market-sku="tomato"]').click({ force: true });
  await expect(page.locator('[data-object-menu="true"][data-target-id="sku:tomato"]')).toBeVisible({ timeout: 10_000 });
  await page.locator('[data-oam-action="add_cart"]').click();
  await page.waitForTimeout(650);
  // 跳转到肉蛋区，点击实景鸡蛋 SKU → 走近弹出就近菜单 → 加入购物车
  await goZone('meat');
  await page.locator('[data-market-sku="egg"]').click({ force: true });
  await expect(page.locator('[data-object-menu="true"][data-target-id="sku:egg"]')).toBeVisible({ timeout: 10_000 });
  await page.locator('[data-oam-action="add_cart"]').click();
  await page.waitForTimeout(650);
  // 跳转到收银区，点击收银台走近并打开结账弹窗
  await goZone('checkout');
  await page.locator('[data-market-station="checkout_counter"]').click({ force: true });
  await expect(page.locator('.modal-checkout')).toBeVisible({ timeout: 12_000 });
  // Step 1: 输入总价 35 并确认
  await page.locator('.modal-checkout .checkout-key', { hasText: /^3$/ }).click();
  await page.locator('.modal-checkout .checkout-key', { hasText: /^5$/ }).click();
  await page.locator('.modal-checkout .checkout-confirm-btn').click();
  // Step 2: 从随身钱包点选 20 + 10 + 5 = 35 币付清（区分 5 元纸币与 5 元硬币）
  await page.locator('.modal-checkout [data-wallet-denom-id="bill_20"]').click();
  await page.locator('.modal-checkout [data-wallet-denom-id="bill_10"]').click();
  await page.locator('.modal-checkout [data-wallet-denom-id="bill_5"]').click();
  await page.locator('.modal-checkout .checkout-pay-btn').click();
  await saveUntil(page, (s) => {
    const inv = s.inventory as Record<string, unknown>;
    const pantry = (inv.pantry ?? {}) as Record<string, number>;
    const themes = (inv.ownedThemes ?? []) as string[];
    return (pantry.tomato ?? 0) >= 1 && (pantry.egg ?? 0) >= 1 && themes.includes('bath_mint');
  });
  await closeAllDialogs(page);

  // 11. 回到家厨房：分别验证冰箱（只开冰箱）、高餐椅（朝向右坐上）、灶台（只开灶台→做好摆上高餐桌）、高餐桌（只开餐桌→喂宠物）
  await gotoScene(page, 'home');
  await goZone('kitchen');
  // 点冰箱 → 走近弹出就近菜单 → 点 More 只开冰箱，无合并标签
  await page.locator('[data-home-prop="fridge"]').click({ force: true });
  await expect(page.locator('[data-object-menu="true"][data-target-id="builtin:fridge"]')).toBeVisible({ timeout: 8_000 });
  await page.locator('[data-oam-more="true"]').click();
  await expect(page.locator('[data-kitchen-view="fridge"]')).toBeVisible();
  await expect(page.locator('.kitchen-nav')).toHaveCount(0);
  await closeAllDialogs(page);
  // 点厨房高餐椅 → 主角按椅子朝向坐下
  await page.locator('[data-home-prop="kitchen_chair"]').click({ force: true });
  await page.waitForTimeout(350);
  // 点灶台 → 就近菜单 → 点 Cook 开灶台 → 3 步做番茄炒蛋 → 关框后菜出现在高餐桌上
  await page.locator('[data-home-prop="stove"]').click({ force: true });
  await expect(page.locator('[data-object-menu="true"][data-target-id="builtin:stove"]')).toBeVisible({ timeout: 6_000 });
  await page.locator('[data-oam-action="cook"]').click();
  await expect(page.locator('[data-kitchen-view="cook"]')).toBeVisible();
  await expect(page.locator('.kitchen-nav')).toHaveCount(0);
  await page.locator('[data-dish="tomato_egg"]').click();
  await page.locator('[data-cook-step-btn="0"]').click();
  await page.locator('[data-cook-step-btn="1"]').click();
  await page.locator('[data-cook-step-btn="2"]').click();
  await expect(page.locator('[data-home-kitchen="true"]')).toBeHidden();
  await shot('11-kitchen-chair-table');
  // 点高餐桌 → 就近菜单 → 点 More 开餐桌 → 喂宠物
  await page.locator('[data-home-prop="dining"]').click({ force: true });
  await expect(page.locator('[data-object-menu="true"][data-target-id="builtin:dining"]')).toBeVisible({ timeout: 6_000 });
  await page.locator('[data-oam-more="true"]').click();
  await expect(page.locator('[data-kitchen-view="dining"]')).toBeVisible();
  await page.locator('[data-treat="tomato_egg"]').getByRole('button', { name: /Feed Pet|喂宠物/ }).click();
  await saveUntil(page, (s) => {
    const treats = ((s.inventory as Record<string, unknown>).treats ?? {}) as Record<string, number>;
    return (treats.tomato_egg ?? 0) === 0;
  });
  await closeAllDialogs(page);

  // 12. 巡游另外三大生活店铺 + 星光手机每日零花钱 + 竖屏守卫
  await gotoScene(page, 'hair_salon');
  await expect(page.locator('[data-shop-stage="hair_salon"]')).toBeVisible({ timeout: 15_000 });
  await gotoScene(page, 'boutique');
  await expect(page.locator('[data-shop-stage="boutique"]')).toBeVisible({ timeout: 15_000 });
  await gotoScene(page, 'bakery');
  await expect(page.locator('[data-shop-stage="bakery"]')).toBeVisible({ timeout: 15_000 });

  const coinsBeforeAllowance = Number(((await readSave(page))!.inventory as Record<string, unknown>).coins);
  await page.locator('[data-open-phone="true"]').click();
  await expect(page.locator('[data-star-phone-modal="true"]')).toBeVisible();
  await page.locator('[data-sp-app="messages"]').click();
  await expect(page.locator('[data-sp-thread="claire"]')).toBeVisible({ timeout: 10_000 });
  await page.locator('[data-sp-thread="claire"]').click();
  await page.locator('[data-sp-claim]').first().click();
  await saveUntil(page, (s) => Number((s.inventory as Record<string, unknown>).coins) === coinsBeforeAllowance + 15);
  await closeAllDialogs(page);

  await page.setViewportSize({ width: 820, height: 1180 });
  await expect(page.locator('.orientation-guard')).toBeVisible();
  await page.setViewportSize({ width: 1180, height: 820 });
  await expect(page.locator('.orientation-guard')).toBeHidden();
});
