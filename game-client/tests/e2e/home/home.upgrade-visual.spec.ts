import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  closeCelebrations,
  createCharacter,
  dismissGuide,
  expect,
  goHomeZone,
  gotoScene,
  holdParentButton,
  openApp,
  openParentCenter,
  registerAccount,
  tapHomeProp,
  tapWhenClear,
  test,
  waitAnimationFrames,
  waitForHomeCameraSettled,
  waitForSceneCameraSettled,
} from '../helpers';

const shotDir = process.env.UPGRADE_SHOT_DIR || join(tmpdir(), 'ai', '20261227', 'home-garden-phone-upgrade', 'screenshots');

test.describe('Home / Garden / HUD / Phone / Bags Upgrade Visual Audit (iPad 1180x820)', () => {
  test('captures all upgraded visual states on iPad Air 11 landscape', async ({ page }) => {
    test.setTimeout(180_000);
    mkdirSync(shotDir, { recursive: true });
    const shot = (name: string) => page.screenshot({ path: join(shotDir, name) });
    const menuBtn = (re: RegExp) => page.locator('.object-action-menu button').filter({ hasText: re }).first();
    const waitSeatedAt = (minX: number, timeout = 16_000) =>
      page.waitForFunction(
        (xMin: number) => {
          const p = document.querySelector('[data-entity="player"].char-seat-chair');
          if (!p) return false;
          const m = (p.getAttribute('transform') || '').match(/translate\(\s*([-\d.]+)/);
          return Boolean(m && Number(m[1]) > xMin);
        },
        minX,
        { timeout },
      );

    await openApp(page);
    await registerAccount(page);
    await createCharacter(page, { nickname: '苏小莓', pet: /小鸭|鸭|Duck/i, petName: '果果' });
    await dismissGuide(page);
    await closeCelebrations(page);

    // 1. Kitchen dining chairs & table spacing (idle + seated)
    await goHomeZone(page, 'kitchen');
    await expect(page.locator('[data-home-prop="kitchen_chair"]')).toBeVisible();
    await expect(page.locator('[data-home-prop="kitchen_chair_right"]')).toBeVisible();
    await shot('01-kitchen-dining.png');

    await tapHomeProp(page, 'kitchen_chair');
    const sitKitchen = menuBtn(/Sit|坐/i);
    await sitKitchen.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
    if (await sitKitchen.isVisible().catch(() => false)) {
      await sitKitchen.click();
      await waitSeatedAt(880, 12_000).catch(() => undefined);
      await waitAnimationFrames(page, 4, 300);
    }
    await shot('01b-kitchen-dining-seated.png');

    // 2. Simplified Top HUD (no sound button) + Scrollable Settings modal (Sound tab + Parent Center tab)
    await expect(page.locator('[data-hud="sound"]')).toHaveCount(0);
    await holdParentButton(page);
    await expect(page.locator('.modal-settings')).toBeVisible();
    await expect(page.locator('[data-settings-tab="audio"]')).toBeVisible();
    await shot('06-hud-and-settings.png');
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal-settings')).toBeHidden();

    await openParentCenter(page);
    await expect(page.locator('.settings-parent-pane')).toBeVisible();
    await shot('06b-settings-parent.png');
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal-settings')).toBeHidden();

    // 3. WoW-inspired My Bags modal (empty first, then equip a bag at Entryway Bag Rack for 16-slot grid)
    await page.locator('[data-open-bags="true"]').click();
    await expect(page.locator('.modal-my-bags .mb-wow-layout')).toBeVisible();
    await expect(page.locator('.mb-equip-sidebar [data-mb-slot="back"]')).toBeVisible();
    await shot('10-wow-bags-empty.png');
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal-my-bags')).toBeHidden();

    await goHomeZone(page, 'entryway');
    await tapHomeProp(page, 'entryway_bag_rack');
    const wearBagBtn = menuBtn(/Wear Backpack|背上双肩包|Carry in Left Hand|左手带上/i);
    await wearBagBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => undefined);
    if (await wearBagBtn.isVisible().catch(() => false)) {
      await wearBagBtn.click();
      await page.locator('[data-open-bags="true"][data-equipped-bags="1"]').waitFor({ state: 'visible', timeout: 8000 }).catch(() => undefined);
      await waitAnimationFrames(page, 4, 400);
    }
    await page.locator('[data-open-bags="true"]').click();
    await expect(page.locator('.modal-my-bags .mb-wow-layout')).toBeVisible();
    await expect(page.locator('.mb-wow-grid .mb-wow-slot').first()).toBeVisible();
    await waitAnimationFrames(page, 4, 350);
    await shot('10-wow-bags.png');
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal-my-bags')).toBeHidden();

    // 4. Feed duck pet while on entryway (duck spawns right beside player here!)
    const pet = page.locator('[data-entity="pet"]');
    const petHud = page.locator('.pet-dock-btn, .dock-pet-btn, button[aria-label*="果果"], button[aria-label*="小伙伴"]').first();
    if (await petHud.isVisible().catch(() => false)) {
      await petHud.click();
    } else if (await pet.isVisible().catch(() => false)) {
      await tapWhenClear(page, pet, { message: 'duck pet click' }).catch(() => undefined);
    }
    const feedBtn = menuBtn(/Feed|喂/i);
    await feedBtn.waitFor({ state: 'visible', timeout: 4000 }).catch(() => undefined);
    if (await feedBtn.isVisible().catch(() => false)) {
      await feedBtn.click();
      await page.locator('[data-entity="pet"] .pet-prop-bowl').first().waitFor({ state: 'visible', timeout: 4000 }).catch(() => undefined);
      await waitAnimationFrames(page, 4, 500);
    }
    await shot('05-pet-feed-duck.png');

    // 5. Bedroom small items (teddy_bear + white_bunny visibly on top of bed)
    await goHomeZone(page, 'bedroom');
    await expect(page.locator('[data-scene-item="bi_teddy_1"]')).toBeVisible();
    await expect(page.locator('[data-scene-item="bi_bunny_1"]')).toBeVisible();
    await shot('09-small-items-placed.png');

    // 6. Yard upper flower beds + live pollinators + south-facing bench + swing
    await goHomeZone(page, 'garden');
    await expect(page.locator('.garden-flower-bed')).toHaveCount(7);
    await expect(page.locator('[data-pollinator-layer="true"]')).toBeVisible();
    await expect(page.locator('[data-home-prop="garden_bench"][data-facing="down"]')).toBeVisible();
    await expect(page.locator('[data-home-prop="garden_swing"]')).toBeVisible();
    await waitAnimationFrames(page, 6, 700);
    await shot('02-yard-bench-and-flowers.png');

    // Sit on south-facing bench (garden_bench sits directly on click without opening a menu)
    await tapHomeProp(page, 'garden_bench');
    await waitSeatedAt(1400, 28_000);
    await waitAnimationFrames(page, 4, 300);
    await shot('03-yard-bench-seated.png');

    // Sit & swing on yard swing (wait until seated at x > 1750, then Push Higher!)
    await tapHomeProp(page, 'garden_swing');
    const swingBtn = menuBtn(/Swing|荡秋千/i);
    await swingBtn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined);
    if (await swingBtn.isVisible().catch(() => false)) {
      await swingBtn.click();
      await waitSeatedAt(1750, 12_000).catch(() => undefined);
      await tapHomeProp(page, 'garden_swing').catch(() => undefined);
      const pushBtn = menuBtn(/Push Higher|荡高一点/i);
      if (await pushBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
        await pushBtn.click();
        await waitAnimationFrames(page, 6, 450);
      }
    }
    await shot('04-yard-swing.png');

    // 7. Star Phone: polished Messages/Contacts + Camera Booth -> Save to Album
    await page.locator('[data-open-phone="true"]').click();
    await expect(page.locator('[data-star-phone-modal="true"]')).toBeVisible();
    await page.locator('[data-sp-app="messages"]').click();
    await waitAnimationFrames(page, 4, 400);
    await shot('07-phone-polished.png');

    await page.locator('[data-sp-home="true"]').click();
    await page.locator('[data-sp-app="contacts"]').click();
    await waitAnimationFrames(page, 4, 300);
    await shot('07b-phone-contacts.png');

    await page.locator('[data-sp-home="true"]').click();
    await page.locator('[data-sp-app="camera"]').click();
    await expect(page.locator('[data-sp-screen="camera"]')).toBeVisible();
    await page.locator('[data-sp-cam-avatar="true"]').click().catch(() => undefined);
    await page.locator('[data-sp-cam-tab="frame"]').click().catch(() => undefined);
    await page.locator('[data-sp-cam-frame="heart"]').click().catch(() => undefined);
    await page.locator('[data-sp-cam-tab="sticker"]').click().catch(() => undefined);
    await page.locator('[data-sp-cam-emoji="emoji:crown"]').click().catch(() => undefined);
    await page.locator('[data-sp-cam-emoji="emoji:sparkle"]').click().catch(() => undefined);
    await waitAnimationFrames(page, 4, 300);
    await shot('08-phone-camera-booth.png');

    await page.locator('[data-sp-cam-shutter="true"]').click();
    await page.locator('[data-sp-cam-save="true"]').click();
    const openAlbumBtn = page.locator('[data-sp-cam-album="true"]');
    if (await openAlbumBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
      await openAlbumBtn.click();
      await waitAnimationFrames(page, 4, 500);
    } else {
      await page.locator('[data-sp-home="true"]').click();
      await page.locator('[data-sp-app="photos"]').click();
      await waitAnimationFrames(page, 4, 500);
    }
    await page.waitForFunction(() => {
      const cell = document.querySelector<HTMLElement>('.sp-photo-cell');
      if (!cell) return false;
      const img = cell.querySelector('img');
      if (img) {
        const r = img.getBoundingClientRect();
        return img.complete && img.naturalWidth > 0 && r.width > 40 && r.height > 60;
      }
      const svg = cell.querySelector('svg');
      if (svg) {
        const r = svg.getBoundingClientRect();
        return r.width > 40 && r.height > 60;
      }
      return false;
    }, null, { timeout: 10_000 });
    await shot('08b-phone-album-saved.png');
    await page.keyboard.press('Escape');

    // 8. Town pollinators on flowerbeds
    await gotoScene(page, 'town');
    await waitForSceneCameraSettled(page, '.town-2d-svg', 'viewBox').catch(() => waitForHomeCameraSettled(page).catch(() => undefined));
    await waitAnimationFrames(page, 6, 400);
    const townPollinators = page.locator('[data-pollinator-layer="true"]');
    await expect(townPollinators).toHaveCount(1, { timeout: 10_000 });
    await expect(townPollinators).toBeVisible();
    const agentCount = await townPollinators.locator('[data-pollinator]').count();
    expect(agentCount).toBeGreaterThanOrEqual(9);
    const parkNav = page.getByRole('button', { name: /Garden & Park|花园与公园/i }).first();
    if (await parkNav.isVisible().catch(() => false)) {
      await parkNav.click();
      await waitForSceneCameraSettled(page, '.town-2d-svg', 'viewBox').catch(() => undefined);
      await waitAnimationFrames(page, 6, 400);
    }
    await shot('11-town-pollinators.png');
  });
});
