/**
 * 55 号 T06（E05）：跨场景角色、4 方向外观、岗位制服与超市推车端到端验收（1180×820）。
 *
 * 真实走完门户链路：小屋 → 小镇 → 公交公司 → 超市 → 银行 → 小屋
 * 验证：
 * - 玩家与真实 NPC 四方向渲染结构齐全；
 * - 小屋穿戴 + 持握物（wand_star）与 Skip 偏好跨场景保留；
 * - 公交公司售票员制服（bus_clerk / hat）与超市员工制服（supermarket_staff）仅作岗位投影，不覆写永久 outfit；
 * - 超市手持/推车姿态及推车禁 Skip，停放推车后恢复用户 Skip 偏好，离职恢复原穿搭；
 * - 全流程钱包/物品与权威投影一致，退场无遗留租约、动作锁或幽灵碰撞。
 */
import type { Locator, Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  closeAllDialogs,
  createCharacter,
  dismissGuide,
  expect,
  goHomeZone,
  openApp,
  outfitOf,
  ownedItemsOf,
  readEconomy,
  readSave,
  tapHomeProp,
  tapWhenClear,
  test,
  waitAnimationFrames,
  waitForSceneCameraSettled,
} from '../helpers';
import { enterTownBuilding, leaveBank, leaveHome, sprintTownNearBuilding } from '../domains/portals';
import { MARKET_GATE_OPENINGS } from '../../../src/core/scene/supermarket/marketLayout';
import { dismissRouteSticker, focusMarketStation, leaveSupermarket, panMarketTo, tapMarketGround, tapMarketStation } from '../domains/shopping';

const handsOf = (s: Parameters<typeof outfitOf>[0]) =>
  (s.inventory as { physical?: { hands?: { left_hand?: { kind?: string; itemId?: string } | null } } } | undefined)?.physical?.hands;

async function installPlayerClassObserver(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as unknown as {
      __doc55E05Classes?: string[];
      __doc55E05Observer?: MutationObserver;
    };
    win.__doc55E05Observer?.disconnect();
    const list: string[] = [];
    win.__doc55E05Classes = list;
    const obs = new MutationObserver(() => {
      const el = document.querySelector('[data-entity="player"]');
      const cls = el?.getAttribute('class') ?? '';
      if (cls && list[list.length - 1] !== cls) list.push(cls);
    });
    const el = document.querySelector('[data-entity="player"]');
    if (el) {
      list.push(el.getAttribute('class') ?? '');
      obs.observe(el, { attributes: true, attributeFilter: ['class'] });
    }
    win.__doc55E05Observer = obs;
  });
}

async function clearPlayerClassLog(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as unknown as { __doc55E05Classes?: string[] };
    if (Array.isArray(win.__doc55E05Classes)) win.__doc55E05Classes.length = 0;
  });
}

async function readPlayerClassLog(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const win = window as unknown as { __doc55E05Classes?: string[] };
    return [...(win.__doc55E05Classes ?? [])];
  });
}

async function assertFourDirectionsRendered(actor: Locator, label: string, uniformId?: string, requireLeft = false): Promise<void> {
  await expect(actor, `${label} 应可见`).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  const info = await actor.evaluate(
    (el, args) => {
      const baseDirs = ['down', 'up', 'side-right'];
      if (args.requireLeft || el.querySelector('.dir-side-left')) baseDirs.push('side-left');
      return baseDirs.map((d) => {
        const g = el.querySelector(`.dir-${d}`);
        const hasUniform = args.uId ? Boolean(g?.querySelector(`[data-uniform="${args.uId}"]`)) : true;
        return { d, present: Boolean(g && g.children.length > 0), hasUniform };
      });
    },
    { uId: uniformId ?? null, requireLeft },
  );
  for (const item of info) {
    expect(item.present, `${label} 应渲染 .dir-${item.d}`).toBe(true);
    expect(item.hasUniform, `${label} .dir-${item.d} 应包含制服 ${uniformId ?? ''}`).toBe(true);
  }
}

async function dismissUpperModals(page: Page): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    const top = page.locator('#modal-root > .modal-backdrop.open').last();
    if (!(await top.isVisible().catch(() => false))) break;
    if ((await top.locator('.wardrobe-shell').count()) > 0) break;
    const btn = top.locator('.modal-actions button, .modal-header button').first();
    if (await btn.isVisible().catch(() => false)) await btn.click();
    else await page.keyboard.press('Escape');
    await expect(top).toBeHidden({ timeout: scaledTimeout('UI_READY', 3_000) }).catch(() => waitAnimationFrames(page, 3));
  }
}

async function panTownUntilBuildingVisible(page: Page, buildingId: string): Promise<void> {
  const bldg = page.locator(`[data-town-building="${buildingId}"]`);
  const viewport = page.viewportSize() ?? { width: 1180, height: 820 };
  for (let attempt = 0; attempt < 14; attempt += 1) {
    const box = await bldg.boundingBox().catch(() => null);
    if (box && box.width > 0 && box.x >= 40 && box.x + box.width <= viewport.width - 40 && box.y >= 80 && box.y + box.height <= viewport.height - 40) {
      return;
    }
    // 屏外建筑被裁剪成 display:none，空矩形无法判断方向。用建筑的世界坐标和当前镜头换算拖动距离。
    const drag = await bldg.evaluate((el) => {
      const building = el as SVGGElement;
      const svg = building.ownerSVGElement!;
      const matrix = svg.getScreenCTM()!;
      const origin = building.transform.baseVal.getItem(0).matrix;
      const rect = building.getBoundingClientRect();
      const center = rect.width ? new DOMPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
        : new DOMPoint(origin.e, origin.f).matrixTransform(matrix);
      const { x, y, width, height } = svg.getBoundingClientRect();
      const cx = x + width / 2;
      const cy = y + height / 2;
      const dx = Math.max(-width * 0.52, Math.min(width * 0.52, cx - center.x));
      const dy = Math.max(-height * 0.48, Math.min(height * 0.48, cy - center.y));
      return { x: cx - dx / 2, y: cy - dy / 2, dx, dy };
    });
    if (Math.hypot(drag.dx, drag.dy) < 10) break;
    await page.mouse.move(drag.x, drag.y);
    await page.mouse.down();
    await page.mouse.move(drag.x + drag.dx, drag.y + drag.dy, { steps: 12 });
    await page.mouse.up();
    await waitForSceneCameraSettled(page, '.town-2d-svg', 'viewBox');
  }
  await expect(bldg).toBeInViewport({ timeout: scaledTimeout('UI_READY', 10_000) });
}

async function tapClearBuilding(page: Page, buildingId: string): Promise<void> {
  const bldg = page.locator(`[data-town-building="${buildingId}"]`);
  const pt = await bldg.evaluate((el) => {
    const r = el.getBoundingClientRect();
    for (const fy of [0.32, 0.45, 0.22, 0.6]) {
      for (const fx of [0.62, 0.5, 0.35, 0.75]) {
        const x = r.left + r.width * fx;
        const y = r.top + r.height * fy;
        const hit = document.elementFromPoint(x, y);
        if (hit && el.contains(hit)) return { x, y };
      }
    }
    return { x: r.left + r.width * 0.62, y: r.top + r.height * 0.32 };
  });
  await page.mouse.click(pt.x, pt.y);
}

async function townNavZones(page: Page, zones: readonly string[]): Promise<void> {
  for (const zone of zones) {
    const btn = page.locator(`[data-zone-nav-target="${zone}"]`);
    if (await btn.isVisible().catch(() => false)) {
      await btn.tap();
      await waitForSceneCameraSettled(page, '.town-2d-svg', 'viewBox');
    }
  }
}

async function leoAction(page: Page, id: string): Promise<void> {
  const button = page.locator(`[data-oam-action="${id}"]`);
  if (!(await button.isVisible().catch(() => false))) {
    await tapMarketStation(page, 'checkout_counter');
    await expect(page.locator('.market-player')).not.toHaveClass(/is-walking/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  }
  const next = page.locator('[data-oam-next="true"]');
  for (let p = 0; p < 5 && !(await button.isVisible().catch(() => false)); p += 1) {
    await expect(button.or(next).first()).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
    if (!(await next.isVisible().catch(() => false))) break;
    await next.tap();
  }
  await expect(button).toBeVisible({ timeout: scaledTimeout('UI_READY', 12_000) });
  await button.tap();
}

test.describe('55 号 T06（E05）：六场景实景门户穿行、四方向、岗位制服投影与超市推车端到端验收', () => {
  test('小屋 → 小镇 → 公交公司 → 超市 → 银行 → 小屋 全程保留穿搭与持物、制服不写存档、推车禁Skip且离场无残余锁', async ({ page }) => {
    // 空闲本机上整条约 546 秒（2026-12-18 实测），六个场景都是真实走门户。机器内并发 2 时 660 秒会不够：
    // 2026-12-18 第三轮它跑到最后一步的 readEconomy 时用满了 660 秒。这是整条用例的技术等待上限，断言和各步等待不变。
    test.setTimeout(scaledTimeout('TEST_TOTAL', 900_000));
    await openApp(page);
    await createCharacter(page, { bodyType: 'boy', nickname: '跨图巡查员' });
    await dismissGuide(page);
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });

    const homePlayer = page.locator('.room-editor [data-entity="player"]').first();
    await expect(homePlayer).toBeVisible();
    await assertFourDirectionsRendered(homePlayer, '小屋玩家');

    // 在人物动作菜单开启 Skip 偏好
    await homePlayer.dispatchEvent('click');
    const playerMenu = page.locator('[data-target-id="actor:player"]');
    await expect(playerMenu).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    const skipBtn = playerMenu.locator('[data-oam-action="skip"]');
    for (let i = 0; i < 4 && !(await skipBtn.isVisible().catch(() => false)); i += 1) {
      await playerMenu.locator('[data-oam-next="true"]').tap();
    }
    await expect(skipBtn).toBeVisible();
    await skipBtn.tap();
    await expect(playerMenu).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });
    await waitAnimationFrames(page, 4, 150);

    // 到卧室衣柜左手拿起星星魔法棒 wand_star
    await goHomeZone(page, 'bedroom');
    await tapHomeProp(page, 'wardrobe');
    const wPanel = page.locator('[data-entity-panel="true"][data-target-id="builtin:wardrobe"]');
    await expect(wPanel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
    await wPanel.locator('[data-oam-more="true"]').click();
    const shell = page.locator('.wardrobe-shell[data-mode="wardrobe"]');
    await expect(shell).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
    await shell.locator('[data-wb-cat="handhelds"]').click();
    await shell.locator('[data-wb-item="wand_star"]').first().click();
    const wandSub = shell.locator('[data-wb-submenu="wand_star"]').first();
    await expect(wandSub).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await wandSub.getByRole('button', { name: /Hold in Left Hand/i }).click();
    await expect
      .poll(
        async () => {
          await dismissUpperModals(page);
          return handsOf((await readSave(page))!)?.left_hand?.itemId === 'wand_star';
        },
        { timeout: scaledTimeout('UI_READY', 12_000) },
      )
      .toBe(true);
    await closeAllDialogs(page);
    await expect(homePlayer.locator('[data-handheld-id="wand_star"][data-hand="left"]:visible').first()).toBeVisible();
    await assertFourDirectionsRendered(homePlayer, '持杖小屋玩家', undefined, true);

    const saveBefore = (await readSave(page))!;
    const ownOutfit = outfitOf(saveBefore);
    const econBefore = await readEconomy(page);
    const ownedBefore = ownedItemsOf(saveBefore);

    // 1. 小屋 → 小镇（真实 Door 门户）
    await goHomeZone(page, 'entryway');
    await leaveHome(page);
    await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });

    const townPlayer = page.locator('[data-town-player="true"]').first();
    await assertFourDirectionsRendered(townPlayer, '小镇玩家');
    await expect(townPlayer.locator('[data-handheld-id="wand_star"][data-hand="left"]:visible').first()).toBeVisible();
    await expect(townPlayer.locator('[data-uniform]')).toHaveCount(0);

    // 2. 小镇 → 公交公司（四角导航进入花园/南区住宅并查验真实小镇NPC四向、拖镜头进公交公司正门）
    await townNavZones(page, ['garden_park']);
    const townNpc = page.locator('[data-town-2d="true"] [data-npc-id]').first();
    await expect(townNpc).toBeAttached();
    const npcDirs = await townNpc.evaluate((el) =>
      ['down', 'up', 'side-right'].every((d) => {
        const g = el.querySelector(`.dir-${d}`);
        return Boolean(g && g.children.length > 0);
      }),
    );
    expect(npcDirs, '小镇真实 NPC 应具备完整四方向层').toBe(true);
    await townNavZones(page, ['south_home']);
    await sprintTownNearBuilding(page, 'bus_company');
    await panTownUntilBuildingVisible(page, 'bus_company');
    await tapClearBuilding(page, 'bus_company');
    await expect(page).toHaveURL(/#\/bus_company$/, { timeout: scaledTimeout('ACTOR_ARRIVED', 140_000) });
    await expect(page.locator('[data-bus-company-scene="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });

    const busPlayer = page.locator('[data-bus-company-player="true"]').first();
    await assertFourDirectionsRendered(busPlayer, '公交公司进门玩家');
    await expect(busPlayer.locator('[data-handheld-id="wand_star"][data-hand="left"]:visible').first()).toBeVisible();
    await expect(busPlayer.locator('[data-uniform]')).toHaveCount(0);

    // 公交公司储物柜入职售票员：验证四向制服层 + 帽子 + 永久穿搭不变
    await page.locator('[data-zone-nav-target="counter"]').tap();
    await waitForSceneCameraSettled(page, '.bus-company-world', 'transform');
    await tapWhenClear(page, page.locator('[data-bus-prop="staff_locker"]'), { message: '点储物柜入职公交售票员' });
    await expect(busPlayer).toHaveAttribute('data-bus-uniform', 'bus_clerk', { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
    await expect(busPlayer).not.toHaveClass(/is-walking/, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
    await assertFourDirectionsRendered(busPlayer, '公交售票员制服玩家', 'bus_clerk');
    await expect(busPlayer.locator('[data-uniform-hat="bus_clerk"]:visible').first()).toBeVisible();
    expect(outfitOf((await readSave(page))!), '公交制服不能写进永久 outfit').toEqual(ownOutfit);

    // 储物柜离职还原个人穿搭与持物，并走正门回小镇
    await tapWhenClear(page, page.locator('[data-bus-prop="staff_locker"]'), { message: '再点储物柜下班' });
    const lockerMenu = page.locator('[data-object-menu="true"][data-target-id="bus_company:staff_locker"]');
    await expect(lockerMenu).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await lockerMenu.locator('[data-oam-action="quit_clerk"]').tap();
    await expect(busPlayer).toHaveAttribute('data-bus-uniform', '');
    await expect(busPlayer.locator('[data-uniform]')).toHaveCount(0);
    await expect(busPlayer.locator('[data-handheld-id="wand_star"][data-hand="left"]:visible').first()).toBeVisible();

    await page.locator('[data-zone-nav-target="lobby"]').tap();
    await waitForSceneCameraSettled(page, '.bus-company-world', 'transform');
    await tapWhenClear(page, page.locator('[data-bus-prop="bus_entry"]'), { message: '走公交公司正门回小镇' });
    await expect(page).toHaveURL(/#\/town$/, { timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });

    // 3. 小镇 → 超市（真实门户走近）
    await townNavZones(page, ['civic_plaza', 'market_square']);
    await sprintTownNearBuilding(page, 'supermarket');
    await enterTownBuilding(page, 'supermarket');
    await expect(page.locator('[data-market-scene="v5-2d"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
    await dismissRouteSticker(page);

    const marketPlayer = page.locator('.market-player').first();
    await assertFourDirectionsRendered(marketPlayer, '超市进门玩家');
    await expect(marketPlayer.locator('[data-handheld-id="wand_star"][data-hand="left"]:visible').first()).toBeVisible();
    await expect(marketPlayer.locator('[data-uniform]')).toHaveCount(0);

    // 借购物车并按单向动线前往餐饮区：校验推车期间禁止 Skip、停放后保持个人穿搭与持物
    await installPlayerClassObserver(page);
    await clearPlayerClassLog(page);
    await tapMarketStation(page, 'cart_rack');
    await expect(marketPlayer.locator('.prop-cart-side:visible, .prop-cart-up:visible, .prop-cart-down:visible').first()).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
    await clearPlayerClassLog(page);
    await focusMarketStation(page, 'checkout_counter', 228);
    await leoAction(page, 'leo_empty_pass');
    await focusMarketStation(page, 'trash_bin', 250);
    // 空车放行后进入餐区，再停进推车停放位。
    await tapMarketStation(page, 'trash_bin');
    await expect(page.locator('.world-bubble[data-bubble-tag="trash"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });
    await tapMarketStation(page, 'cart_parking');
    await expect(marketPlayer.locator('.prop-cart-side, .prop-cart-up, .prop-cart-down')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
    const customerCartLog = await readPlayerClassLog(page);
    const customerCartWalks = customerCartLog.filter((cls) => /\bis-walking\b/.test(cls));
    expect(customerCartWalks.length, '推购物车走路应产生 is-walking').toBeGreaterThan(0);
    for (const cls of customerCartWalks) {
      expect(cls, '推购物车期间必须禁止 is-skipping').not.toMatch(/\bis-skipping\b/);
    }
    await expect(marketPlayer.locator('[data-handheld-id="wand_star"][data-hand="left"]:visible').first()).toBeVisible();

    // 停好购物车后无车走到北侧饮水机，验证离车后恢复 Skip。
    await clearPlayerClassLog(page);
    await tapMarketStation(page, 'water_dispenser');
    await expect(page.locator('.world-bubble[data-bubble-tag="water"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
    const afterCartLog = await readPlayerClassLog(page);
    expect(afterCartLog.some((cls) => /\bis-walking\b/.test(cls) && /\bis-skipping\b/.test(cls)), '停车后无车走路应恢复用户原 Skip 偏好').toBe(true);
    await leaveSupermarket(page);
    await enterTownBuilding(page, 'supermarket');
    await dismissRouteSticker(page);
    await tapMarketStation(page, 'cart_rack');
    await expect(marketPlayer.locator('.prop-cart-side:visible, .prop-cart-up:visible, .prop-cart-down:visible').first()).toBeVisible();
    await focusMarketStation(page, 'checkout_counter', 228);
    await leoAction(page, 'leo_hire');
    await leoAction(page, 'job_stock_clerk');
    await expect(marketPlayer.locator('[data-uniform="supermarket_staff"]:visible').first()).toBeVisible({ timeout: scaledTimeout('UI_READY', 12_000) });
    await assertFourDirectionsRendered(marketPlayer, '超市员工制服玩家', 'supermarket_staff');
    expect(outfitOf((await readSave(page))!), '超市制服不能写进永久 outfit').toEqual(ownOutfit);

    // 去仓库区推补货手推车：推车姿态正确、推车期间禁止 Skip、停车后恢复用户 Skip 偏好
    const door = page.locator('[data-market-door="gate_warehouse"]');
    const room = page.locator('.market-scene-root');
    await panMarketTo(page, MARKET_GATE_OPENINGS.gate_warehouse.before.x, 180);
    await door.tap();
    await expect(room).toHaveAttribute('data-market-room', 'warehouse', { timeout: scaledTimeout('ACTOR_ARRIVED') });
    const trolleyStation = page.locator('[data-market-station="warehouse_trolley"]');
    await expect(trolleyStation).toBeInViewport({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
    await tapWhenClear(page, trolleyStation, { message: '点补货手推车' });
    await expect(marketPlayer.locator('.prop-trolley:visible').first()).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 55_000) });

    await installPlayerClassObserver(page);
    await clearPlayerClassLog(page);
    const interior = MARKET_GATE_OPENINGS.gate_warehouse.before;
    await tapMarketGround(page, interior.x - 64, interior.y - 12);
    await expect(marketPlayer).not.toHaveClass(/is-walking/, { timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
    await page.keyboard.press('Escape');
    const trolleyWalkLog = await readPlayerClassLog(page);
    const trolleyWalks = trolleyWalkLog.filter((cls) => /\bis-walking\b/.test(cls));
    expect(trolleyWalks.length, '推手推车走路应产生 is-walking').toBeGreaterThan(0);
    for (const cls of trolleyWalks) {
      expect(cls, '推车期间必须禁止 is-skipping').not.toMatch(/\bis-skipping\b/);
    }

    // 停放手推车后走回，验证恢复用户的 Skip 偏好与持物显现

    await expect(trolleyStation).toBeInViewport({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
    await tapWhenClear(page, trolleyStation, { message: '点补货手推车还车' });
    await expect(marketPlayer.locator('.prop-trolley')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 55_000) });

    await clearPlayerClassLog(page);
    await door.tap();
    await expect(room).toHaveAttribute('data-market-room', 'main', { timeout: scaledTimeout('ACTOR_ARRIVED') });
    await focusMarketStation(page, 'checkout_counter', 228);
    await tapMarketStation(page, 'checkout_counter');
    await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 55_000) });
    await expect(marketPlayer).not.toHaveClass(/is-walking/, { timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
    const restoredLog = await readPlayerClassLog(page);
    expect(restoredLog.some((cls) => /\bis-walking\b/.test(cls) && /\bis-skipping\b/.test(cls)), '离开推车后应恢复用户原 Skip 偏好').toBe(true);

    // 离职恢复个人衣服并从出口回小镇
    await leoAction(page, 'leo_quit');
    await expect(marketPlayer.locator('[data-uniform]')).toHaveCount(0);
    await expect(marketPlayer.locator('[data-handheld-id="wand_star"][data-hand="left"]:visible').first()).toBeVisible();
    await leoAction(page, 'leo_empty_pass');
    await leaveSupermarket(page);

    // 4. 小镇 → 银行（四向 NPC 与个人穿搭保留、走出口门回小镇）
    await townNavZones(page, ['civic_plaza']);
    await sprintTownNearBuilding(page, 'bank');
    await enterTownBuilding(page, 'bank');
    await expect(page.locator('[data-bank-scene="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
    const bankPlayer = page.locator('[data-bank-player="true"]').first();
    await assertFourDirectionsRendered(bankPlayer, '银行玩家');
    await expect(bankPlayer.locator('[data-handheld-id="wand_star"][data-hand="left"]:visible').first()).toBeVisible();
    await expect(bankPlayer.locator('[data-uniform]')).toHaveCount(0);
    await assertFourDirectionsRendered(page.locator('[data-bank-actor="guard"]').first(), '银行保安NPC');
    await leaveBank(page, 'entrance');

    // 5. 小镇 → 小屋（最终回归校验：穿搭/持物/钱包/ownedItems/零残余锁与零幽灵碰撞）
    await townNavZones(page, ['home_lane']);
    await sprintTownNearBuilding(page, 'home');
    await enterTownBuilding(page, 'home');
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });

    await assertFourDirectionsRendered(homePlayer, '回屋后玩家');
    await expect(homePlayer.locator('[data-handheld-id="wand_star"][data-hand="left"]:visible').first()).toBeVisible();
    await assertFourDirectionsRendered(homePlayer, '持杖小屋玩家', undefined, true);
    await expect(homePlayer.locator('[data-uniform]')).toHaveCount(0);
    await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0);

    const saveAfter = (await readSave(page))!;
    expect(outfitOf(saveAfter)).toEqual(ownOutfit);
    expect(handsOf(saveAfter)?.left_hand?.itemId).toBe('wand_star');
    expect(ownedItemsOf(saveAfter)).toEqual(ownedBefore);

    const econAfter = await readEconomy(page);
    expect(econAfter.coins).toBe(econBefore.coins);
    expect(econAfter.busWork).toBeNull();
    // 超市离岗/出门口会立即关闭 shop_operations 与公交租约；market_work_tasks 服务端按 59 号合同以 2h expires_at 自然过期（无 cancel 命令）
    const leakedTasks = (econAfter.activeTasks ?? []).filter(
      (t: { source?: string; venueId?: string }) => !(t.source === 'market_work_tasks' && t.venueId === 'supermarket'),
    );
    expect(leakedTasks).toHaveLength(0);
    await expect(homePlayer).not.toHaveClass(/is-walking/);
  });
});
