import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { testWithClock } from '../clock/fixture';
import { openScene, whenIdle } from '../domains/fixture';
import { leaveHome, sprintTownNearBuilding, viewTownBuilding, visitFromTown } from '../domains/portals';
import { viewFashionArea } from './fixture';
import {
  answerCashier, closeAllDialogs, coinsOf, expect, expectHealthyPage, expectNoHorizontalScroll, goHomeZone,
  metricsOf, outfitOf, ownedFurnitureOf, ownedItemsOf, readSave, saveUntil, skillsOf, unlocksOf, waitForHomeCameraSettled,
} from '../helpers';

const test = testWithClock('10:07');

async function payAtCounter(page: Page, total: 10 | 20): Promise<void> {
  const counter = page.locator('.checkout-counter');
  await expect(counter).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED', 30_000) });
  for (const digit of String(total)) await counter.getByRole('button', { name: digit, exact: true }).tap();
  await expect(counter.locator('[data-checkout-input]')).toHaveText(String(total));
  await counter.locator('.checkout-confirm-btn').tap();
  await counter.locator('[data-wallet-denom-id="bill_' + total + '"]:not([disabled])').tap();
  await counter.locator('.checkout-pay-btn').tap();
  await expect(counter).toBeHidden({ timeout: scaledTimeout('SAVE_CLOUD', 25_000) });
}

test('家居生活馆未解锁时显示真实新手任务门禁，不能购买', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
  await openScene(page);
  await leaveHome(page);
  await expect(page.locator('.town-2d-svg')).toBeVisible();
  await sprintTownNearBuilding(page, 'shop');
  const shop = await viewTownBuilding(page, 'shop');
  await expect(shop).toHaveClass(/is-locked/);
  const before = (await readSave(page))!;
  await shop.tap();
  await expect(page.locator('[data-entity-hint="true"]')).toContainText(/Locked/);
  await expect(page).toHaveURL(/#\/town$/);
  await expect(page.locator('.shop, .checkout-counter')).toHaveCount(0);
  expect(coinsOf((await readSave(page))!)).toBe(coinsOf(before));
  await expectHealthyPage(page);
});

async function unlockHomeStore(page: Page): Promise<void> {
  await page.locator('[data-open-phone="true"]').tap();
  const phone = page.locator('[data-star-phone-modal="true"]');
  await phone.locator('[data-sp-app="messages"]').tap();
  await phone.locator('[data-sp-thread="claire"]').tap();
  await phone.locator('[data-sp-msg-id] .sp-sms-en').filter({ hasText: /Welcome/i }).tap();
  const atStep = (step: number) => saveUntil(page, save => save.quests.some(q =>
    q.templateId === 'story_new_home' && q.stepIndex === step));
  await atStep(1);
  await closeAllDialogs(page);
  const openWishes = async () => {
    await page.locator('[data-open-phone="true"]').tap();
    await phone.locator('[data-sp-app="wishes"]').tap();
    await expect(phone.locator('[data-sp-screen="wishes"]')).toBeVisible();
  };
  const branch = phone.locator('[data-sp-story-choice="story_new_home"]');
  await openWishes();
  await expect(branch).toHaveCount(0);
  await closeAllDialogs(page);
  await page.locator('.stage-orb.orb-arrange').tap();
  const drawer = page.locator('.room-drawer.is-open');
  await drawer.locator('[data-arrange-zone="living"]').tap();
  await waitForHomeCameraSettled(page);
  const chair = page.locator('.live-room-canvas .furn.furn-interactive[data-id="welcome_cloud_chair"]');
  await chair.press('Enter');
  await chair.press('ArrowDown');
  await atStep(2);
  await drawer.getByRole('button', { name: /Done|完成布置/ }).tap();
  await whenIdle(page);
  await page.locator('.orb-pet').tap();
  await page.locator('[data-object-menu="true"] [data-oam-action="pet_pet"]').tap();
  await saveUntil(page, save => (save.progress?.storyFlags as Record<string, boolean> | undefined)?.['done:story_new_home'] === true);
  await closeAllDialogs(page);
  await openWishes();
  await expect(branch.locator('[data-sp-story]')).toHaveCount(2);
  await branch.locator('[data-sp-story="story_new_home_dress"]').tap();
  const dressing = (step: number) => saveUntil(page, save => save.quests.some(q =>
    q.templateId === 'story_new_home_dress' && q.stepIndex === step));
  await dressing(3);
  await expect(branch).toHaveCount(0);
  await expect(phone).toBeVisible();
  await expect(page).toHaveURL(/#\/home$/);
  await closeAllDialogs(page);
  await goHomeZone(page, 'entryway');
  await leaveHome(page);
  await visitFromTown(page, 'boutique');
  await dressing(4);
  const room = await viewFashionArea(page, [], 'window');
  await room.locator('[data-boutique-station="window"]').tap();
  await page.locator('[data-oam-action]').filter({ hasText: 'Style wish' }).tap();
  const arrival = scaledTimeout('ACTOR_ARRIVED', 75_000);
  const wish = room.locator('[data-look-session="wish"]');
  const choices = wish.locator('[data-wish-item]');
  await expect(choices.first()).toBeVisible({ timeout: arrival });
  const heading = await wish.locator('.look-session-heading').boundingBox();
  const hud = await page.locator('[data-scene-hud="boutique"]').boundingBox();
  expect(heading!.y).toBeGreaterThanOrEqual(hud!.y + hud!.height);
  await page.screenshot({ path: test.info().outputPath('70-customer-wish.png') });
  const request = (await wish.locator('.wish-paper [role="status"]').innerText()).toLowerCase();
  const names = await choices.locator('[lang="en"]').allTextContents();
  const wanted = names.filter(name => request.includes(name.toLowerCase()));
  expect(wanted.length).toBeGreaterThan(0);
  for (const name of wanted) await choices.filter({ has: page.getByText(name, { exact: true }) }).tap();
  await saveUntil(page, save => unlocksOf(save).includes('shop'));
  await wish.getByRole('button', { name: /Finish/ }).tap();
  await room.locator('[data-boutique-station="door"]').tap();
  await expect(page.locator('.town-2d-svg')).toBeVisible({ timeout: arrival });
}

test('手机选择新手分支，步行完成时尚馆心愿，解锁家居生活馆后用星光币购买家具并帮忙收银', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  await openScene(page);
  await unlockHomeStore(page);
  await visitFromTown(page, 'shop');
  const shop = page.locator('.shop');
  await expect(shop.getByRole('tab')).toHaveCount(2);
  await expect(shop.getByRole('tab', { name: /Furniture/ })).toBeVisible();
  await expect(shop.locator('.shop-tile').first()).toBeVisible();
  await page.screenshot({ path: info.outputPath('70-home-and-living.png') });
  const before = (await readSave(page))!;
  const musicBox = shop.getByRole('button', { name: /八音盒，10 星光币/ });
  await musicBox.tap();
  await page.locator('.modal-unlock').getByRole('button', { name: /买下（10 星光币）/ }).tap();
  await payAtCounter(page, 10);
  const after = await saveUntil(page, s => ownedFurnitureOf(s).some(f => f.furnitureId === 'musicbox'));
  expect(ownedFurnitureOf(after).filter(f => f.furnitureId === 'musicbox')).toHaveLength(1);
  expect(coinsOf(after)).toBe(coinsOf(before) - 10);
  expect(ownedItemsOf(after)).toEqual(ownedItemsOf(before));
  await expect(shop.getByRole('button', { name: /八音盒，已拥有/ })).toBeVisible();
  await shop.getByRole('tab', { name: /Room Themes/ }).tap();
  await expect(shop.locator('.shop-tile').first()).toBeVisible();
  const round = metricsOf(after).shopHelp ?? 0;
  const help = shop.getByRole('button', { name: /Help at checkout/ });
  const cashier = page.locator('.cashier');
  await help.tap();
  const question = await cashier.locator('.math-eq').innerText();
  await cashier.getByRole('button', { name: /不算了/ }).tap();
  const skipped = (await readSave(page))!;
  expect(metricsOf(skipped).shopHelp ?? 0).toBe(round);
  expect(coinsOf(skipped)).toBe(coinsOf(after));
  await help.tap();
  await expect(cashier.locator('.math-eq')).toHaveText(question);
  const task = await answerCashier(page, { input: 'keypad', wrongFirst: true });
  expect(task.answer).toBeGreaterThan(0);
  await expect(cashier).toHaveCount(0);
  const helped = await saveUntil(page, save => metricsOf(save).shopHelp === round + 1);
  expect(coinsOf(helped) - coinsOf(after)).toBeGreaterThanOrEqual(2);
  expect(coinsOf(helped) - coinsOf(after)).toBeLessThanOrEqual(4);
  expect(skillsOf(helped)['math.add100'].hinted).toBe((skillsOf(after)['math.add100']?.hinted ?? 0) + 1);
  await expectHealthyPage(page);
});

test('美容院原价永久收藏发型，服务与购买分开结账', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 130_000));
  await openScene(page);
  await leaveHome(page);
  await visitFromTown(page, 'hair_salon');
  const before = (await readSave(page))!;
  await page.locator('[data-beauty-prop="reception_desk"]').tap();
  await page.locator('[data-object-menu="true"] [data-oam-action="customer_service"]').tap();
  await page.locator('[data-beauty-tab="hairStyle"]').tap();
  await page.locator('[data-beauty-service="svc:hair_bob"]').tap();
  await page.locator('[data-beauty-tab="collection"]').tap();
  await expect(page.locator('[data-hair-unlock]')).toHaveCount(6);
  await expect(page.locator('[data-hair-collect]')).toBeDisabled();
  await page.locator('[data-hair-unlock="hair_half_up"]').tap();
  await expect(page.locator('[data-hair-unlock="hair_half_up"]')).toContainText('20 coins');
  await expectNoHorizontalScroll(page);
  await page.screenshot({ path: info.outputPath('70-hair-collection.png') });
  await page.locator('[data-hair-collect]').tap();
  await payAtCounter(page, 20);
  const after = await saveUntil(page, s => ownedItemsOf(s).includes('hair_half_up'));
  expect(coinsOf(after)).toBe(coinsOf(before) - 20);
  expect(outfitOf(after)).toEqual(outfitOf(before));
  await expectHealthyPage(page);
});
