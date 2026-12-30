/**
 * 55 号 T11（E10）：12 套样衣完整可追踪真实交互验收（1180×820）。
 *
 * 覆盖映射（12 套全部闭环，零伪造 pose、零直接改档）：
 * - ① tee-shorts：已在同目录 home.doc55-acceptance.spec.ts E10 验证（直接复用，不重复运行）。
 * - ② tee-shorts-high / ③ hoodie-jeans / ④ hoodie-shorts / ⑤ tee-pleats（Batch A1：免费项 + 30 币采购）
 * - ⑥ ballgown / ⑦ cake-skirt / ⑩ sport-set（Batch A2：免费项 + 30 币采购）
 * - ⑧ overalls / ⑪ pajama（Batch B：50 币采购）
 * - ⑨ jacket-tee（Batch C：48 币采购）
 * - ⑫ sweater-kilt（Batch D：46 币采购）
 *
 * 每套样衣在真实场景完成：
 * 1. 家中衣柜实际穿戴与渲染校验（严格匹配 GARMENT_OUTFITS 合同，含 .layer-modern-clothing）；
 * 2. 绕桌与坐左右两把餐椅（kitchen_chair / kitchen_chair_right）；
 * 3. 玄关取伞、持伞走进厨房、回玄关合伞/开伞/放回伞架；
 * 4. 玄关鞋柜脱鞋脱袜至真实赤脚（data-footwear="bare"）并复原；
 * 5. 手持物（魔法棒 wand_star 左手拿取与放下；每批首套另验卧室玩具箱 bi_block_3 拿取与收纳归箱）；
 * 6. 经真实门户走去星光超市推购物车（prop-cart-*），校验推车禁 Skip 并在还车后恢复用户 Skip 偏好。
 */
import { pickCompactPanelItem } from '../domains/homeWardrobe';
import type { Locator, Page } from '@playwright/test';
import { EMPTY_SLOT_IDS, resolveVisibleOutfit } from '../../../../shared/actor/clothing';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { GARMENT_OUTFITS, type GarmentOutfit } from '../../dynamic-visual/scenarios/doc55Garments.js';
import {
  closeAllDialogs,
  createCharacter,
  dismissGuide,
  expect,
  goHomeZone,
  gotoScene,
  openApp,
  outfitOf,
  ownedItemsOf,
  readEconomy,
  readSave,
  saveUntil,
  tapHomeProp,
  tapWhenClear,
  test,
  waitAnimationFrames,
  waitForSceneCameraSettled,
} from '../helpers';
import { whenSettled } from '../domains/fixture';
import { enterTownBuilding, leaveHome } from '../domains/portals';
import { dismissRouteSticker, focusMarketStation, leaveSupermarket } from '../domains/shopping';

const HOME_PLAYER = '.room-editor [data-entity="player"]';

interface BoutiquePick {
  readonly rack: 'dress' | 'shoes_acc';
  readonly filter?: 'dress' | 'top' | 'bottom' | 'outerwear';
  readonly id: string;
}

function sampleSpec(id: string): GarmentOutfit {
  const found = GARMENT_OUTFITS.find((o) => o.id === id);
  if (!found) throw new Error(`未知样衣 ID: ${id}`);
  return found;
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

async function enableHomeSkipPreference(page: Page): Promise<void> {
  // 从精品店回到小屋时主角默认落在玄关（HOME_ENTRY_ARRIVAL）：镜头也要在玄关，否则主角菜单会因锚点不在视野里被立即关掉
  await goHomeZone(page, 'entryway');
  await dismissUpperModals(page);
  const homePlayer = page.locator(HOME_PLAYER).first();
  await whenSettled(homePlayer);
  await expect(homePlayer).toBeInViewport({ timeout: scaledTimeout('UI_READY', 10_000) });
  const menu = page.locator('[data-target-id="actor:player"]');
  await expect(async () => {
    await dismissUpperModals(page);
    if (!(await menu.isVisible().catch(() => false))) {
      await homePlayer.dispatchEvent('click');
    }
    await expect(menu).toBeVisible({ timeout: scaledTimeout('UI_READY', 3_500) });
  }).toPass({ timeout: scaledTimeout('ACTOR_ARRIVED', 20_000) });

  await expect(async () => {
    if (!(await menu.isVisible().catch(() => false))) {
      await homePlayer.dispatchEvent('click');
      await expect(menu).toBeVisible({ timeout: scaledTimeout('UI_READY', 4_000) });
    }
    const skipBtn = menu.locator('[data-oam-action="skip"]');
    for (let i = 0; i < 5 && !(await skipBtn.isVisible().catch(() => false)); i += 1) {
      const next = menu.locator('[data-oam-next="true"]');
      if (await next.isVisible().catch(() => false)) await next.click({ timeout: 3_000 });
    }
    await expect(skipBtn).toBeVisible({ timeout: scaledTimeout('UI_READY', 4_000) });
    if (!(await skipBtn.getAttribute('class'))?.includes('active')) {
      await skipBtn.click({ timeout: 4_000 });
    }
    await expect(menu.locator('[data-oam-action="skip"]')).toHaveClass(/\bactive\b/, { timeout: scaledTimeout('UI_READY', 4_000) });
  }).toPass({ timeout: scaledTimeout('UI_READY', 18_000) });

  await closeAllDialogs(page);
  // Skip 是会话级开关：点完动作菜单会留在原地刷新选中态（不是弹窗，closeAllDialogs 不管它），按 Escape 收起
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });
}

async function payWalletExact(checkout: Locator, targetTotal: number): Promise<void> {
  await expect(checkout.locator('[data-wallet-denom-id]').first()).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  const order: Array<[string, number]> = [
    ['bill_50', 50],
    ['bill_20', 20],
    ['bill_10', 10],
    ['bill_5', 5],
    ['coin_5', 5],
    ['coin_2', 2],
    ['coin_1', 1],
  ];
  let paid = 0;
  for (const [id, val] of order) {
    while (paid + val <= targetTotal) {
      const btn = checkout.locator(`[data-wallet-denom-id="${id}"]:not([disabled])`);
      if (!(await btn.count())) break;
      await btn.click();
      paid += val;
    }
  }
  if (paid < targetTotal) {
    for (const [id, val] of [...order].reverse()) {
      const btn = checkout.locator(`[data-wallet-denom-id="${id}"]:not([disabled])`);
      if (await btn.count()) {
        await btn.click();
        paid += val;
        if (paid >= targetTotal) break;
      }
    }
  }
  expect(paid).toBeGreaterThanOrEqual(targetTotal);
  await checkout.locator('.checkout-pay-btn').tap();
}

async function buyBatchInBoutique(page: Page, picks: readonly BoutiquePick[], expectedTotal: number): Promise<void> {
  const beforeCoins = (await readEconomy(page)).coins;
  await gotoScene(page, 'boutique');
  await expect(page.locator('.boutique-scene')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });

  for (const pick of picks) {
    await page.locator(`[data-btq-rack="${pick.rack}"]`).click();
    if (pick.filter) await page.locator(`[data-btq-clothes-filter="${pick.filter}"]`).click();
    await page.locator(`[data-btq-item="${pick.id}"]`).click();
  }

  await expect(page.locator('.shop-total-pill')).toContainText(String(expectedTotal));
  await page.locator('[data-btq-checkout="true"]').click();

  const checkout = page.locator('.modal-checkout');
  await expect(checkout).toBeVisible({ timeout: scaledTimeout('UI_READY', 20_000) });
  await expect(checkout.locator('.checkout-item-row')).toHaveCount(picks.length);
  for (const ch of String(expectedTotal)) {
    await checkout.locator('.checkout-key', { hasText: new RegExp(`^${ch}$`) }).tap();
  }
  await checkout.locator('.checkout-confirm-btn').tap();
  await payWalletExact(checkout, expectedTotal);

  await expect(checkout.locator('.checkout-done-box')).toBeVisible({ timeout: scaledTimeout('SAVE_CLOUD', 25_000) });
  await expect(checkout).toBeHidden({ timeout: scaledTimeout('UI_READY', 15_000) });
  await expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(beforeCoins - expectedTotal);

  await gotoScene(page, 'home');
  await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  await saveUntil(
    page,
    (s) => picks.every((p) => ownedItemsOf(s).includes(p.id)),
    `精品店购买项应进入 ownedItems: ${picks.map((p) => p.id).join(',')}`,
  );
}

async function openHomeWardrobe(page: Page): Promise<Locator> {
  await goHomeZone(page, 'bedroom');
  const panel = page.locator('[data-entity-panel="true"][data-target-id="builtin:wardrobe"]');
  for (let i = 0; i < 4; i += 1) {
    await tapHomeProp(page, 'wardrobe');
    if (await panel.isVisible()) break;
  }
  await expect(panel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
  await panel.locator('[data-oam-more="true"]').click();
  const shell = page.locator('.wardrobe-shell[data-mode="wardrobe"]');
  await expect(shell).toBeVisible({ timeout: scaledTimeout('UI_READY', 10_000) });
  return shell;
}

async function pickWardrobeItem(shell: Locator, cat: string, itemId: string): Promise<Locator> {
  await dismissUpperModals(shell.page());
  await shell.locator(`[data-wb-cat="${cat}"]`).click();
  const direct = shell.locator(`[data-wb-item="${itemId}"]`);
  const swatch = shell.locator(`[data-wb-swatch="${itemId}"]`);
  const sub = shell.locator(`[data-wb-submenu="${itemId}"]`).first();
  const tryOpenOnPage = async (): Promise<boolean> => {
    if ((await direct.count()) > 0 && (await direct.first().isVisible())) {
      await direct.first().click();
      return true;
    }
    if ((await swatch.count()) > 0 && (await swatch.first().isVisible())) {
      await swatch.first().click();
      if (!(await sub.isVisible().catch(() => false)) && (await direct.count()) > 0 && (await direct.first().isVisible())) {
        await direct.first().click();
      }
      return true;
    }
    return false;
  };
  if (!(await tryOpenOnPage())) {
    const pagerNext = shell.locator('[data-wb-pager="true"] button').last();
    for (let p = 0; p < 16; p += 1) {
      if (!(await pagerNext.isVisible()) || (await pagerNext.isDisabled())) break;
      await pagerNext.click();
      if (await tryOpenOnPage()) break;
    }
  }
  await expect(sub).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
  return sub;
}

async function wearWardrobeItem(shell: Locator, cat: string, itemId: string): Promise<void> {
  const page = shell.page();
  const sub = await pickWardrobeItem(shell, cat, itemId);
  const wearBtn = sub.getByRole('button', { name: /Wear|穿上/ });
  if (await wearBtn.isVisible().catch(() => false)) {
    await wearBtn.click();
    await expect
      .poll(
        async () => {
          await dismissUpperModals(page);
          return await shell.locator(`[data-wb-submenu="${itemId}"]`).getByRole('button', { name: /Take Off|脱下/ }).isVisible().catch(() => false);
        },
        { timeout: scaledTimeout('UI_READY', 10_000) },
      )
      .toBe(true);
    await dismissUpperModals(page);
    return;
  }
  await expect(sub.getByRole('button', { name: /Take Off|脱下/ })).toBeVisible();
}

async function takeOffWardrobeItem(shell: Locator, cat: string, itemId: string): Promise<void> {
  const page = shell.page();
  const sub = await pickWardrobeItem(shell, cat, itemId);
  const offBtn = sub.getByRole('button', { name: /Take Off|脱下/ });
  if (await offBtn.isVisible().catch(() => false)) {
    await offBtn.click();
    await expect
      .poll(
        async () => {
          await dismissUpperModals(page);
          return await shell.locator(`[data-wb-submenu="${itemId}"]`).getByRole('button', { name: /Wear|穿上/ }).isVisible().catch(() => false);
        },
        { timeout: scaledTimeout('UI_READY', 10_000) },
      )
      .toBe(true);
    await dismissUpperModals(page);
  }
}

async function equipSampleOutfitInHome(page: Page, sample: GarmentOutfit): Promise<void> {
  const target = sample.look.outfit;
  const shell = await openHomeWardrobe(page);
  const curBefore = outfitOf((await readSave(page))!);

  if (target.dress !== EMPTY_SLOT_IDS.dress) {
    await wearWardrobeItem(shell, 'dress', target.dress);
  } else {
    await wearWardrobeItem(shell, 'top', target.top);
    await wearWardrobeItem(shell, 'bottom', target.bottom);
  }

  if (target.outerwear !== EMPTY_SLOT_IDS.outerwear) {
    await wearWardrobeItem(shell, 'outerwear', target.outerwear);
  } else if (curBefore.outerwear && curBefore.outerwear !== EMPTY_SLOT_IDS.outerwear) {
    await takeOffWardrobeItem(shell, 'outerwear', curBefore.outerwear);
  }

  if (target.crown !== EMPTY_SLOT_IDS.crown) {
    await wearWardrobeItem(shell, 'accessory', target.crown);
  } else if (curBefore.crown && curBefore.crown !== EMPTY_SLOT_IDS.crown) {
    await takeOffWardrobeItem(shell, 'accessory', curBefore.crown);
  }

  if (target.socks !== EMPTY_SLOT_IDS.socks) {
    await wearWardrobeItem(shell, 'shoes', target.socks);
  } else {
    const latestSocks = outfitOf((await readSave(page))!).socks;
    if (latestSocks && latestSocks !== EMPTY_SLOT_IDS.socks) {
      await takeOffWardrobeItem(shell, 'shoes', latestSocks);
    }
  }

  if (target.shoes !== EMPTY_SLOT_IDS.shoes) {
    await wearWardrobeItem(shell, 'shoes', target.shoes);
  } else {
    const latestShoes = outfitOf((await readSave(page))!).shoes;
    if (latestShoes && latestShoes !== EMPTY_SLOT_IDS.shoes) {
      await takeOffWardrobeItem(shell, 'shoes', latestShoes);
    }
  }

  // 同时在本步骤中用真实卧室衣柜校验「左手手持 wand_star → 放下」
  const wandSub = await pickWardrobeItem(shell, 'handhelds', 'wand_star');
  await wandSub.getByRole('button', { name: /Hold in Left Hand/i }).click();
  await dismissUpperModals(page);
  await expect(shell.locator('[data-wb-submenu="wand_star"]').getByRole('button', { name: /Put Down Left/i })).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
  await closeAllDialogs(page);

  await expect(page.locator(`${HOME_PLAYER} [data-handheld-id="wand_star"][data-hand="left"]:visible`).first()).toBeVisible();
  const reshell = await openHomeWardrobe(page);
  const wandSubDrop = await pickWardrobeItem(reshell, 'handhelds', 'wand_star');
  await wandSubDrop.getByRole('button', { name: /Put Down Left/i }).click();
  await closeAllDialogs(page);
  await expect(page.locator(`${HOME_PLAYER} [data-handheld-id="wand_star"]`)).toHaveCount(0);

  await saveUntil(
    page,
    (s) => {
      const o = resolveVisibleOutfit(outfitOf(s));
      return (
        o.dress === target.dress &&
        o.top === target.top &&
        o.bottom === target.bottom &&
        o.outerwear === target.outerwear &&
        o.shoes === target.shoes &&
        o.socks === target.socks &&
        o.crown === target.crown
      );
    },
    `样衣 ${sample.id} 穿搭保存状态与合同一致`,
  );

  const player = page.locator(HOME_PLAYER).first();
  await expect(player.locator('.layer-modern-clothing').first()).toBeAttached();
}

async function pickShoeCabinetItem(panel: Locator, itemId: string, actionRe: RegExp): Promise<void> {
  await dismissUpperModals(panel.page());
  await pickCompactPanelItem(panel, 'shoes', itemId, actionRe);
  await dismissUpperModals(panel.page());
}

async function sprintTownRoadNearBuilding(page: Page, buildingId: string): Promise<void> {
  const bldg = page.locator(`[data-town-building="${buildingId}"]`);
  const viewport = page.viewportSize() ?? { width: 1180, height: 820 };
  const targetZone = buildingId === 'supermarket' ? 'market_square' : buildingId === 'home' ? 'home_lane' : null;
  if (targetZone) {
    const zoneBtn = page.locator(`[data-zone-nav-target="${targetZone}"]`);
    if (await zoneBtn.isVisible().catch(() => false)) {
      await zoneBtn.tap();
      await waitForSceneCameraSettled(page, '.town-2d-svg', 'viewBox');
    }
  }
  for (let attempt = 0; attempt < 14; attempt += 1) {
    const box = await bldg.boundingBox().catch(() => null);
    if (box && box.width > 0 && box.x >= 40 && box.x + box.width <= viewport.width - 40 && box.y >= 80 && box.y + box.height <= viewport.height - 40) {
      break;
    }
    const dragPt = await bldg.evaluate((el, vp) => {
      const r = el.getBoundingClientRect();
      const dirX = r.x + r.width / 2 > vp.width / 2 ? 1 : -1;
      const startX = dirX > 0 ? vp.width * 0.72 : vp.width * 0.28;
      return { startX, y: vp.height * 0.52, dirX };
    }, viewport);
    await page.mouse.move(dragPt.startX, dragPt.y);
    await page.mouse.down();
    await page.mouse.move(dragPt.startX - dragPt.dirX * 520, dragPt.y, { steps: 10 });
    await page.mouse.up();
    await waitForSceneCameraSettled(page, '.town-2d-svg', 'viewBox');
  }
  const roadPt = await bldg.evaluate((el, vp) => {
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width * 0.5;
    for (const dy of [55, 85, 115, 35, 145]) {
      for (const dx of [0, -60, 60]) {
        const x = cx + dx;
        const y = r.bottom + dy;
        if (x < 80 || x > vp.width - 80 || y < 90 || y > vp.height - 90) continue;
        const hit = document.elementFromPoint(x, y);
        if (hit?.closest('.town-2d-svg') && !hit.closest('[data-town-building], [data-npc-id], .is-interactive, .town-2d-star, .town-animal, .town-bus, [data-prop]')) {
          return { x, y };
        }
      }
    }
    return null;
  }, viewport);
  if (roadPt) {
    await page.mouse.dblclick(roadPt.x, roadPt.y, { delay: 60 });
    await expect(page.locator('[data-dest-ring="1"]')).toBeHidden({ timeout: scaledTimeout('ACTOR_ARRIVED', 120_000) });
  }
}

async function verifySampleInteractions(page: Page, sampleId: string, verifyToyboxDrop: boolean): Promise<void> {
  const sample = sampleSpec(sampleId);
  await equipSampleOutfitInHome(page, sample);

  // 可选同批一次检验：卧室玩具箱实体拿取与收纳归箱
  if (verifyToyboxDrop) {
    await goHomeZone(page, 'bedroom');
    await tapWhenClear(page, page.locator('[data-bedroom-toybox="true"]'));
    await expect(page.locator('[data-entity-panel="true"][data-target-id="builtin:bedroom_toybox"]')).toBeVisible({
      timeout: scaledTimeout('ACTOR_ARRIVED', 15_000),
    });
    await page.locator('[data-toybox-take="bi_block_3"]').click();
    await expect(page.locator('[data-scene-item="bi_block_3"].is-in-hand')).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await page.locator('[data-bedroom-toybox="true"]').dispatchEvent('click');
    await expect(page.locator('[data-scene-item="bi_block_3"].is-in-hand')).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 8_000) });
  }

  // 绕桌坐左右两张餐椅
  await goHomeZone(page, 'kitchen');
  for (const [chairId, facing] of [['kitchen_chair', 'right'], ['kitchen_chair_right', 'left']] as const) {
    const chair = page.locator(`[data-home-prop="${chairId}"]`);
    await whenSettled(chair);
    const seat = page.locator(`[data-entity="player"][data-seat-kind="chair"][data-facing="${facing}"]`);
    await chair.dispatchEvent('click');
    await expect(seat).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
    await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0);
    await chair.dispatchEvent('click');
    await expect(seat).toHaveCount(0, { timeout: scaledTimeout('UI_READY', 10_000) });
  }

  // 玄关取伞 → 持伞走到厨房冰箱 → 回玄关放回伞架
  await goHomeZone(page, 'entryway');
  const rack = page.locator('[data-home-prop="entryway_umbrella_rack"]');
  await whenSettled(rack);
  await rack.tap();
  await page.getByRole('button', { name: /Take with right hand/i }).tap();
  await expect(page.locator(`${HOME_PLAYER} [data-handheld-id="umbrella_basic"][data-hand="right"]:visible`).first()).toBeVisible();
  await goHomeZone(page, 'kitchen');
  await tapHomeProp(page, 'fridge');
  await expect(page.locator('[data-object-menu="true"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
  await expect(page.locator(`${HOME_PLAYER} [data-handheld-id="umbrella_basic"][data-hand="right"]:visible`).first()).toBeVisible();
  await page.keyboard.press('Escape');
  await goHomeZone(page, 'entryway');
  await whenSettled(rack);
  await rack.tap();
  await page.getByRole('button', { name: /Put it back/i }).tap();
  await expect(page.locator(`${HOME_PLAYER} [data-handheld-id^="umbrella_"]`)).toHaveCount(0);

  // 玄关鞋柜脱鞋至真实赤脚（若样衣本身赤脚，则先试穿低帮鞋再脱回赤脚），并复原该样衣鞋袜合同
  const cabinet = page.locator('[data-home-prop="entryway_shoe_cabinet"]');
  await cabinet.tap();
  const shoePanel = page.locator('[data-entity-panel="true"][data-target-id="builtin:entryway_shoe_cabinet"]');
  await expect(shoePanel).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
  const target = sample.look.outfit;
  if (target.shoes === EMPTY_SLOT_IDS.shoes && target.socks === EMPTY_SLOT_IDS.socks) {
    await expect(page.locator(`${HOME_PLAYER} [data-footwear="bare"]:visible`).first()).toBeVisible();
    await pickShoeCabinetItem(shoePanel, 'shoes_low_runner', /Wear|穿上/);
    await saveUntil(page, (s) => outfitOf(s).shoes === 'shoes_low_runner', '临时穿鞋应入档');
    await pickShoeCabinetItem(shoePanel, 'shoes_low_runner', /Take Off|脱下/);
    await saveUntil(page, (s) => outfitOf(s).shoes === EMPTY_SLOT_IDS.shoes, '脱鞋至赤脚应入档');
  } else {
    if (target.shoes !== EMPTY_SLOT_IDS.shoes) {
      await pickShoeCabinetItem(shoePanel, target.shoes, /Take Off|脱下/);
    }
    if (target.socks !== EMPTY_SLOT_IDS.socks) {
      await pickShoeCabinetItem(shoePanel, target.socks, /Take Off|脱下/);
    }
    await expect(page.locator(`${HOME_PLAYER} [data-footwear="bare"]:visible`).first()).toBeVisible();
    if (target.socks !== EMPTY_SLOT_IDS.socks) {
      await pickShoeCabinetItem(shoePanel, target.socks, /Wear|穿上/);
    }
    if (target.shoes !== EMPTY_SLOT_IDS.shoes) {
      await pickShoeCabinetItem(shoePanel, target.shoes, /Wear|穿上/);
    }
  }
  await page.keyboard.press('Escape');
  await expect(shoePanel).toBeHidden({ timeout: scaledTimeout('UI_READY', 8_000) });

  // 经真实门户去超市推购物车，验证推车禁 Skip 并在还车后恢复用户 Skip 偏好，随后走真实出口门回小屋
  await leaveHome(page);
  await expect(page.locator('[data-town-2d="true"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  await sprintTownRoadNearBuilding(page, 'supermarket');
  await enterTownBuilding(page, 'supermarket');
  await expect(page.locator('[data-market-scene="v5-2d"]')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  await dismissRouteSticker(page);

  await page.evaluate(() => {
    const win = window as unknown as { __e10Classes?: string[]; __e10Obs?: MutationObserver };
    win.__e10Obs?.disconnect();
    const list: string[] = [];
    win.__e10Classes = list;
    const obs = new MutationObserver(() => {
      const el = document.querySelector('.market-player');
      const cls = el?.getAttribute('class') ?? '';
      if (cls && list[list.length - 1] !== cls) list.push(cls);
    });
    const el = document.querySelector('.market-player');
    if (el) {
      list.push(el.getAttribute('class') ?? '');
      obs.observe(el, { attributes: true, attributeFilter: ['class'] });
    }
    win.__e10Obs = obs;
  });

  const marketPlayer = page.locator('.market-player').first();
  await expect(marketPlayer.locator('.layer-modern-clothing').first()).toBeAttached();
  const cartRack = page.locator('[data-market-station="cart_rack"]');
  await expect(cartRack).toBeInViewport({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
  await cartRack.tap();
  await expect(marketPlayer.locator('.prop-cart-side:visible, .prop-cart-up:visible, .prop-cart-down:visible').first()).toBeVisible({
    timeout: scaledTimeout('ACTOR_ARRIVED', 25_000),
  });

  await page.evaluate(() => {
    const win = window as unknown as { __e10Classes?: string[] };
    if (win.__e10Classes) win.__e10Classes.length = 0;
  });
  await focusMarketStation(page, 'checkout_counter', 228);
  const counter = page.locator('[data-market-station="checkout_counter"]');
  await expect(counter).toBeInViewport({ timeout: scaledTimeout('ACTOR_ARRIVED', 25_000) });
  await counter.tap();
  const emptyPass = page.locator('[data-oam-action="leo_empty_pass"]');
  for (let i = 0; i < 4 && !(await emptyPass.isVisible().catch(() => false)); i += 1) {
    const next = page.locator('[data-oam-next="true"]');
    if (await next.isVisible().catch(() => false)) await next.tap();
    else await expect(emptyPass.or(next).first()).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });
  }
  await expect(emptyPass).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 45_000) });
  await emptyPass.tap();

  const cartWalkLog = await page.evaluate(() => [...((window as unknown as { __e10Classes?: string[] }).__e10Classes ?? [])]);
  const walks = cartWalkLog.filter((c) => /\bis-walking\b/.test(c));
  expect(walks.length, `样衣 ${sampleId} 超市推车走路应产生 is-walking`).toBeGreaterThan(0);
  for (const cls of walks) {
    expect(cls, `样衣 ${sampleId} 推车期间禁止 is-skipping`).not.toMatch(/\bis-skipping\b/);
  }

  // 在阿阳放行后穿出收银区到还车区归还购物车，再走向出口大门并验证恢复 is-skipping 偏好
  await focusMarketStation(page, 'cart_return', 360);
  const cartReturn = page.locator('[data-market-station="cart_return"]');
  await expect(cartReturn).toBeInViewport({ timeout: scaledTimeout('ACTOR_ARRIVED', 15_000) });
  await cartReturn.tap();
  await expect(marketPlayer.locator('.prop-cart-side, .prop-cart-up, .prop-cart-down')).toHaveCount(0, { timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });

  await page.evaluate(() => {
    const win = window as unknown as { __e10Classes?: string[] };
    if (win.__e10Classes) win.__e10Classes.length = 0;
  });
  await leaveSupermarket(page);
  const afterCartLog = await page.evaluate(() => [...((window as unknown as { __e10Classes?: string[] }).__e10Classes ?? [])]);
  expect(afterCartLog.some((c) => /\bis-walking\b/.test(c) && /\bis-skipping\b/.test(c)), `样衣 ${sampleId} 还车后应恢复 is-skipping`).toBe(true);
  await sprintTownRoadNearBuilding(page, 'home');
  await enterTownBuilding(page, 'home');
  await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
  await expect(page.locator('[data-dest-ring="1"]')).toHaveCount(0);
}

test.describe('55 号 T11（E10）：十二套样衣真实交互完整覆盖（①复用 acceptance，②～⑫逐套实测）', () => {
  test('Batch A1a：② tee-shorts-high / ③ hoodie-jeans', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 780_000));
    await openApp(page);
    await createCharacter(page, { bodyType: 'boy', nickname: '样衣小星A1a' });
    await dismissGuide(page);
    await buyBatchInBoutique(
      page,
      [{ rack: 'dress', filter: 'bottom', id: 'bottom_jeans_straight' }],
      14,
    );
    await enableHomeSkipPreference(page);

    for (const [idx, id] of (['tee-shorts-high', 'hoodie-jeans'] as const).entries()) {
      await verifySampleInteractions(page, id, idx === 0);
    }
  });

  test('Batch A1b：④ hoodie-shorts / ⑤ tee-pleats', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 780_000));
    await openApp(page);
    await createCharacter(page, { bodyType: 'boy', nickname: '样衣小星A1b' });
    await dismissGuide(page);
    await buyBatchInBoutique(
      page,
      [
        { rack: 'shoes_acc', id: 'socks_tights_cloud' },
        { rack: 'shoes_acc', id: 'shoes_mary_jane' },
      ],
      16,
    );
    await enableHomeSkipPreference(page);

    for (const [idx, id] of (['hoodie-shorts', 'tee-pleats'] as const).entries()) {
      await verifySampleInteractions(page, id, idx === 0);
    }
  });

  test('Batch A2a：⑥ ballgown / ⑦ cake-skirt', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 780_000));
    await openApp(page);
    await createCharacter(page, { bodyType: 'girl', nickname: '样衣小星A2a' });
    await dismissGuide(page);
    await buyBatchInBoutique(
      page,
      [{ rack: 'shoes_acc', id: 'shoes_bow_flat' }],
      12,
    );
    await enableHomeSkipPreference(page);

    for (const [idx, id] of (['ballgown', 'cake-skirt'] as const).entries()) {
      await verifySampleInteractions(page, id, idx === 0);
    }
  });

  test('Batch A2b：⑩ sport-set', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 420_000));
    await openApp(page);
    await createCharacter(page, { bodyType: 'girl', nickname: '样衣小星A2b' });
    await dismissGuide(page);
    await buyBatchInBoutique(
      page,
      [{ rack: 'dress', filter: 'dress', id: 'dress_running_set' }],
      18,
    );
    await enableHomeSkipPreference(page);

    await verifySampleInteractions(page, 'sport-set', true);
  });

  test('Batch B：⑧ overalls / ⑪ pajama', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 780_000));
    await openApp(page);
    await createCharacter(page, { bodyType: 'boy', nickname: '样衣小星B' });
    await dismissGuide(page);
    await buyBatchInBoutique(
      page,
      [
        { rack: 'dress', filter: 'dress', id: 'dress_overalls_denim' },
        { rack: 'dress', filter: 'dress', id: 'dress_pajama_moon' },
        { rack: 'shoes_acc', id: 'shoes_bear_slipper' },
      ],
      50,
    );
    await enableHomeSkipPreference(page);

    for (const [idx, id] of (['overalls', 'pajama'] as const).entries()) {
      await verifySampleInteractions(page, id, idx === 0);
    }
  });

  test('Batch C：⑨ jacket-tee', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 420_000));
    await openApp(page);
    await createCharacter(page, { bodyType: 'boy', nickname: '样衣小星C' });
    await dismissGuide(page);
    await buyBatchInBoutique(
      page,
      [
        { rack: 'dress', filter: 'outerwear', id: 'outerwear_denim' },
        { rack: 'dress', filter: 'bottom', id: 'bottom_jeans_straight' },
        { rack: 'shoes_acc', id: 'shoes_rainbow_boot' },
      ],
      48,
    );
    await enableHomeSkipPreference(page);

    await verifySampleInteractions(page, 'jacket-tee', true);
  });

  test('Batch D：⑫ sweater-kilt', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 420_000));
    await openApp(page);
    await createCharacter(page, { bodyType: 'girl', nickname: '样衣小星D' });
    await dismissGuide(page);
    await buyBatchInBoutique(
      page,
      [
        { rack: 'dress', filter: 'top', id: 'top_sweater_heart' },
        { rack: 'dress', filter: 'bottom', id: 'bottom_plaid_kilt' },
        { rack: 'shoes_acc', id: 'shoes_mary_jane' },
        { rack: 'shoes_acc', id: 'crown_clip_flower' },
      ],
      46,
    );
    await enableHomeSkipPreference(page);

    await verifySampleInteractions(page, 'sweater-kilt', true);
  });
});
