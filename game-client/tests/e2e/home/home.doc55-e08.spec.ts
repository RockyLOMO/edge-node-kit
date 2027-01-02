/**
 * 55 号 T09（E08）：全品类服饰（连衣裙 / 上下装 / 外套 / 鞋袜 / 手套 / 头饰 / 包）
 * 精品店真实购买（单次扣款）+ 家中衣柜穿戴 / 脱下 / 互斥端到端验收（1180×820）。
 */
import type { PhysicalInventoryState } from '../../../../shared/inventory/inventory';
import { purchaseFashionItems } from '../boutique/purchase';
import type { Locator, Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import {
  closeAllDialogs,
  content,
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
  reloadAndContinue,
  saveUntil,
  type SaveSnapshot,
  tapHomeProp,
  test,
  until,
  waitAnimationFrames,
} from '../helpers';

const HOME_PLAYER = '.room-editor [data-entity="player"]';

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

async function dismissUpperModals(page: Page): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    const topBackdrop = page.locator('#modal-root > .modal-backdrop.open').last();
    if (!(await topBackdrop.isVisible().catch(() => false))) break;
    if ((await topBackdrop.locator('.wardrobe-shell').count()) > 0) break;
    const btn = topBackdrop.locator('.modal-actions button, .modal-header button').first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click();
    } else {
      await page.keyboard.press('Escape');
    }
    await expect(topBackdrop).toBeHidden({ timeout: scaledTimeout('UI_READY', 3_000) }).catch(() => waitAnimationFrames(page, 3));
  }
}

async function pickWardrobeItem(shell: Locator, cat: string, itemId: string): Promise<Locator> {
  await dismissUpperModals(shell.page());
  await shell.locator(`[data-wb-cat="${cat}"]`).click();
  const direct = shell.locator(`[data-wb-item="${itemId}"]`);
  const swatch = shell.locator(`[data-wb-swatch="${itemId}"]`);
  const geometry = content.item(itemId)?.geometryId;
  const sub = shell.locator(`[data-wb-submenu="${itemId}"]`).first();
  const tryOpenOnCurrentPage = async (): Promise<boolean> => {
    if ((await direct.count()) > 0 && (await direct.first().isVisible())) {
      await direct.first().click();
      return true;
    }
    if (geometry && !(await swatch.count())) {
      const style = shell.locator(`[data-wb-geo="${geometry}"] [data-wb-item]`);
      if (await style.isVisible()) await style.tap();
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
  if (!(await tryOpenOnCurrentPage())) {
    const pagerNext = shell.locator('[data-wb-pager="true"] button').last();
    for (let p = 0; p < 12; p += 1) {
      if (!(await pagerNext.isVisible()) || (await pagerNext.isDisabled())) break;
      await pagerNext.click();
      if (await tryOpenOnCurrentPage()) break;
    }
  }
  await expect(sub).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
  return sub;
}

async function wearItem(shell: Locator, cat: string, itemId: string): Promise<void> {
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

async function takeOffItem(shell: Locator, cat: string, itemId: string): Promise<void> {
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
    return;
  }
  await expect(sub.getByRole('button', { name: /Wear|穿上/ })).toBeVisible();
}

/** 包具走实例级 physical 装备（手提包占左/右手槽，实例位置与手槽同源），不写 profile.outfit.bag。 */
function starBagEquippedInLeftHand(s: SaveSnapshot): boolean {
  const phys = s.inventory?.physical as PhysicalInventoryState | undefined;
  if (!phys) return false;
  const bagId = 'bag_skin_bag_star';
  const instances = phys.bags.filter((b) => b.instanceId === bagId);
  return (
    instances.length === 1
    && instances[0].skinId === 'bag_star'
    && instances[0].location.kind === 'equipped'
    && instances[0].location.slot === 'left_hand'
    && phys.backBagId !== bagId
    && phys.hands.left_hand?.kind === 'bag'
    && phys.hands.left_hand.bagId === bagId
    && (phys.hands.right_hand?.kind !== 'bag' || phys.hands.right_hand.bagId !== bagId)
  );
}

test.describe('55 号 T09（E08）：精品店多品类采购与卧室衣柜穿戴/脱下/互斥端到端验收（1180×820）', () => {
  test('精品店购买上衣/下装/外套/手套/包包并单次扣款，回小屋实测穿戴、连衣裙与上下装互斥、脱下及持久化', async ({ page }) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 420_000));
    await openApp(page);
    await createCharacter(page, { nickname: '穿搭检验员' });
    await dismissGuide(page);
    const coinsBefore = (await readEconomy(page)).coins;
    expect(coinsBefore).toBe(60);

    // 两次独立支付，检查每篮价款、逐项收据、已拥有的包不能再加购。
    await gotoScene(page, 'boutique');
    const clothes = ['top_sweater_heart', 'bottom_academy_pleats_p02', 'outerwear_denim', 'gloves_white'];
    expect(await purchaseFashionItems(page, clothes)).toBe(48);
    await expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(coinsBefore - 48);
    expect(await purchaseFashionItems(page, ['bag_star'])).toBe(10);
    await expect.poll(async () => (await readEconomy(page)).coins, { timeout: scaledTimeout('SAVE_CLOUD') }).toBe(coinsBefore - 58);
    expect(await purchaseFashionItems(page, ['bag_star'])).toBe(0);
    expect((await readEconomy(page)).coins).toBe(coinsBefore - 58);

    // 2. 回小屋确认 5 件均已在权威 ownedItems 里，并通过卧室衣柜完成互斥切换、全身叠加与卸下
    await gotoScene(page, 'home');
    await expect(page.locator('.room-editor.is-live-home')).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 25_000) });
    await saveUntil(
      page,
      (s) =>
        ['top_sweater_heart', 'bottom_academy_pleats_p02', 'outerwear_denim', 'gloves_white', 'bag_star'].every((id) =>
          ownedItemsOf(s).includes(id),
        ),
      '购买的 5 件多品类服饰应全量进入 ownedItems',
    );

    // 70 号选择「收好」，再经家中衣柜逐件穿上。
    const shell = await openHomeWardrobe(page);
    await wearItem(shell, 'top', 'top_sweater_heart');
    await wearItem(shell, 'bottom', 'bottom_academy_pleats_p02');
    await wearItem(shell, 'outerwear', 'outerwear_denim');
    await wearItem(shell, 'gloves', 'gloves_white');
    await saveUntil(
      page,
      (s) => {
        const o = outfitOf(s);
        return o.top === 'top_sweater_heart' && o.bottom === 'bottom_academy_pleats_p02' && o.outerwear === 'outerwear_denim' && o.gloves === 'gloves_white';
      },
      '家中衣柜穿戴后新购上衣/下装/外套/手套应已穿上并入档',
    );

    // (a) 先改穿连衣裙触发 top/bottom 互斥并脱下可移除的外套与手套，再到 Bags 戴上星星包
    await wearItem(shell, 'dress', 'dress_galaxy_ball');
    await takeOffItem(shell, 'outerwear', 'outerwear_denim');
    await takeOffItem(shell, 'gloves', 'gloves_white');

    await shell.locator('[data-wb-cat="bags"]').click();
    const bagTile = shell.locator('[data-wb-bag="bag_skin_bag_star"]').first();
    await expect(bagTile).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await bagTile.click();
    const bagSub = shell.locator('[data-wb-submenu="bag:bag_skin_bag_star"]').first();
    await expect(bagSub).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
    await bagSub.getByRole('button', { name: /Carry in Left Hand|左手带上/ }).click();
    await dismissUpperModals(page);

    await saveUntil(
      page,
      (s) => {
        const o = outfitOf(s);
        return o.dress === 'dress_galaxy_ball' && o.outerwear === 'outerwear_none' && o.gloves === 'gloves_none' && starBagEquippedInLeftHand(s);
      },
      '切换连衣裙并脱下外套/手套、戴上星星包应落盘',
    );

    // (b) 重新从衣柜穿上上衣/下装（互斥清掉连衣裙）+ 外套 + 袜鞋 + 手套
    await wearItem(shell, 'top', 'top_sweater_heart');
    await wearItem(shell, 'bottom', 'bottom_academy_pleats_p02');
    await wearItem(shell, 'outerwear', 'outerwear_denim');
    await wearItem(shell, 'gloves', 'gloves_white');
    await wearItem(shell, 'shoes', 'socks_knee_ribbon');
    await wearItem(shell, 'shoes', 'shoes_high_canvas');

    await closeAllDialogs(page);
    await saveUntil(
      page,
      (s) => {
        const o = outfitOf(s);
        return (
          o.dress === 'dress_none'
          && o.top === 'top_sweater_heart'
          && o.bottom === 'bottom_academy_pleats_p02'
          && o.outerwear === 'outerwear_denim'
          && o.gloves === 'gloves_white'
          && o.shoes === 'shoes_high_canvas'
          && o.socks === 'socks_knee_ribbon'
          && starBagEquippedInLeftHand(s)
        );
      },
      '全身上下装+外套+袜鞋+手套+包应在存档中正确生效并互斥清掉连衣裙',
    );
    await expect(page.locator(`${HOME_PLAYER} [data-garment="outerwear_denim"]:visible`).first()).toBeVisible();
    await expect(page.locator(`${HOME_PLAYER} [data-bag-id="bag_skin_bag_star"]:visible`).first()).toBeVisible();

    // (c) 再切回连衣裙、脱下外套与手套，刷新确认最终状态与金币守恒
    const shell2 = await openHomeWardrobe(page);
    await wearItem(shell2, 'dress', 'dress_galaxy_ball');
    await takeOffItem(shell2, 'outerwear', 'outerwear_denim');
    await takeOffItem(shell2, 'gloves', 'gloves_white');
    await closeAllDialogs(page);

    await until(
      async () => {
        const s = await readSave(page);
        if (!s) return false;
        const o = outfitOf(s);
        return o.dress === 'dress_galaxy_ball' && o.outerwear === 'outerwear_none' && o.gloves === 'gloves_none' && starBagEquippedInLeftHand(s);
      },
      '二次切换连衣裙并脱下外套/手套应落盘',
    );

    await reloadAndContinue(page, '.room-editor.is-live-home');
    expect((await readEconomy(page)).coins).toBe(coinsBefore - 58);
    await expect(page.locator(`${HOME_PLAYER} [data-garment="dress_galaxy_ball"]:visible`).first()).toBeVisible();
    await expect(page.locator(`${HOME_PLAYER} [data-garment="outerwear_denim"]`)).toHaveCount(0);
    await expect(page.locator(`${HOME_PLAYER} [data-bag-id="bag_skin_bag_star"]:visible`).first()).toBeVisible();
    await saveUntil(page, (s) => starBagEquippedInLeftHand(s), '刷新后星星包实例仍应装备在左手且不复制');
  });
});
