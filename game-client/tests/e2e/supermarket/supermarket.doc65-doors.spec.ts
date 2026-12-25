import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, createCharacter, dismissGuide, expect, goHomeZone, gotoScene, openApp, test } from '../helpers';
import { wearStarterBackpack } from '../domains/fixture';
import { MARKET_GATE_OPENINGS, MARKET_ENCLOSURES, MARKET_RESTROOMS } from '../../../src/core/scene/supermarket/marketLayout';
import { buyAppleAndWater, focusMarketStation, panMarketTo, tapMarketStation } from '../domains/shopping';

for (const [bodyType, gender, toiletId, side, other] of [
  ['girl', 'women', 'restroom_toilet_w1', 'right', 'men'],
  ['boy', 'men', 'restroom_toilet_m1', 'left', 'women'],
] as const) test(`65 号顾客从收银动线进入卫生间时自动门放行，宠物留在门外 · ${gender} @supermarket`, async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  const arrived = scaledTimeout('ACTOR_ARRIVED');
  await page.clock.setFixedTime(new Date('2026-12-21T02:07:00.000Z'));
  await openApp(page);
  await createCharacter(page, { bodyType });
  await dismissGuide(page);
  await goHomeZone(page, 'entryway');
  await wearStarterBackpack(page);
  await gotoScene(page, 'supermarket');
  await buyAppleAndWater(page);
  await closeAllDialogs(page);

  // 先归还购物车，卫生间门的运动与宠物门禁可单独观察。
  await focusMarketStation(page, 'cart_return', 360);
  await tapMarketStation(page, 'cart_return');
  await expect(page.locator('.market-player .prop-cart-side, .market-player .prop-cart-up, .market-player .prop-cart-down')).toHaveCount(0, { timeout: arrived });

  const roomId = `restroom_${gender}` as const;
  const doorId = `gate_${roomId}` as const;
  const threshold = MARKET_GATE_OPENINGS[doorId];
  await panMarketTo(page, threshold.before.x, 180);
  const room = page.locator('.market-scene-root');
  const door = page.locator(`[data-market-door="${doorId}"]`);
  const panel = door.locator(`[data-sliding-door="${doorId}"]`);
  const player = page.locator('.market-player');
  const pet = page.locator('.market-2d-svg [data-entity="pet"]');
  const worldY = (actor: typeof player) => actor.evaluate((el) => (el as SVGGElement).transform.baseVal.getItem(0).matrix.f);

  await expect(panel).toHaveAttribute('data-door-open', '0');
  await expect(door.locator(`[data-door-leaf="${side}"] [data-market-door-plate]`)).toHaveCount(1);
  await page.screenshot({ path: info.outputPath('restroom-facade.png'), scale: 'css' });
  await expect.poll(() => worldY(player)).toBeGreaterThan(threshold.linePos);
  await door.tap();
  await expect.poll(async () => Number(await panel.getAttribute('data-door-open')), { timeout: arrived }).toBeGreaterThanOrEqual(60);
  await expect.poll(() => worldY(player), { timeout: arrived }).toBeLessThan(threshold.linePos);
  await expect.poll(() => worldY(pet), { timeout: arrived }).toBeGreaterThan(threshold.linePos);
  await expect(room).toHaveAttribute('data-market-room', roomId, { timeout: arrived });
  await expect(pet).toBeHidden();
  await expect(panel).toHaveAttribute('data-door-open', '0', { timeout: arrived });
  await expect(page.locator(`[data-market-enclosed="restroom_${other}"]:visible`)).toHaveCount(0);
  await expect(page.locator(`[data-market-door="gate_restroom_${other}"]`)).toBeHidden();
  await expect(page.locator(`[data-market-room-backdrop="restroom_${other}"]`)).toBeHidden();
  const { x0, x1 } = MARKET_ENCLOSURES[roomId];
  const cameraCenter = () => page.locator('.market-2d-svg').evaluate(el => {
    const view = (el as SVGSVGElement).viewBox.baseVal;
    return view.x + view.width / 2;
  });
  await expect.poll(cameraCenter).toBeCloseTo((x0 + x1) / 2, 0);
  await page.screenshot({ path: info.outputPath('restroom-inside-pet-waits.png'), scale: 'css' });
  await expect(page.locator(`[data-market-enclosed="${roomId}"][data-market-station^="restroom_toilet_"]:visible`)).toHaveCount(2);
  const { sides, stalls } = MARKET_RESTROOMS[roomId];
  await expect(page.locator(`[data-market-enclosed="${roomId}"][data-market-stall-back]:visible`)).toHaveCount(2);
  await expect(page.locator('[data-market-stall]:visible')).toHaveCount(2);
  for (const wall of sides) await expect(page.locator(`[data-market-restroom-partition="${wall.id}"]:visible`)).toHaveCount(3);
  const [firstDoor, secondDoor] = stalls.map(s => page.locator(`[data-market-stall="${s.stationId}"]`));
  const firstPanel = firstDoor.locator('[data-sliding-door]');
  const secondPanel = secondDoor.locator('[data-sliding-door]');
  await expect(firstPanel).toHaveAttribute('data-door-open', '0');
  await expect(secondPanel).toHaveAttribute('data-door-open', '0');
  const toilet = page.locator(`[data-market-station="${toiletId}"]`);
  const use = async (id: string) => {
    if (id !== 'pee') await player.tap();
    await page.locator(`[data-oam-action="${id}"]`).tap({ timeout: arrived });
  };
  // The first stall is entered by tapping its door, the second by tapping
  // the visible toilet. Both routes must physically pass the sliding leaves.
  await firstDoor.tap();
  await expect.poll(async () => Number(await firstPanel.getAttribute('data-door-open')), { timeout: arrived }).toBeGreaterThanOrEqual(60);
  await expect(secondPanel).toHaveAttribute('data-door-open', '0');
  await page.screenshot({ path: info.outputPath('restroom-stall-opening.png'), scale: 'css' });
  await use('pee');
  await expect(toilet.locator('.toilet-pee-fx')).toBeVisible({ timeout: arrived });
  await expect(firstDoor).toHaveAttribute('data-occupied', 'true');
  await expect(firstDoor.locator('[data-stall-locked]')).toBeVisible();
  await expect(secondDoor).toHaveAttribute('data-occupied', 'false');
  await expect(firstPanel).toHaveAttribute('data-door-open', '0');
  expect(await worldY(player)).toBeLessThan(stalls[0].opening.linePos);
  await expect(page.locator('.world-bubble').filter({ hasText: /to pee|the bathroom/i })).toBeVisible();
  await page.screenshot({ path: info.outputPath('restroom-seated.png'), scale: 'css' });
  const seatedY = await worldY(player);
  await use('poop');
  await expect(toilet.locator('.toilet-pupu-fx')).toBeVisible();
  expect(await worldY(player)).toBe(seatedY);
  await use('flush');
  await expect(toilet.locator('[data-toilet-flushing]')).toBeVisible();
  await expect(page.locator('.world-bubble').filter({ hasText: /flush the toilet/i })).toBeVisible();
  await use('stand');
  await expect.poll(() => worldY(player), { timeout: arrived }).toBeGreaterThan(seatedY);
  await expect(firstDoor).toHaveAttribute('data-occupied', 'false');
  const secondId = toiletId.replace(/1$/, '2');
  await tapMarketStation(page, secondId);
  await expect.poll(() => worldY(player), { timeout: arrived }).toBeGreaterThan(stalls[0].opening.linePos);
  await expect.poll(async () => Number(await secondPanel.getAttribute('data-door-open')), { timeout: arrived }).toBeGreaterThanOrEqual(60);
  await page.locator('[data-oam-action="flush"]').tap({ timeout: arrived });
  expect(await worldY(player)).toBeLessThan(stalls[1].opening.linePos);
  const second = page.locator(`[data-market-station="${secondId}"]`);
  await expect(second.locator('[data-toilet-flushing]')).toBeVisible();
  // CSS rotation must not replace the SVG offset to the water surface.
  const offset = await second.evaluate(el => {
    const water = el.querySelector('[data-toilet-water]')!.getBoundingClientRect();
    const swirl = el.querySelector('.toilet-flush-swirl circle')!.getBoundingClientRect();
    return Math.hypot(water.x + water.width / 2 - swirl.x - swirl.width / 2,
      water.y + water.height / 2 - swirl.y - swirl.height / 2);
  });
  expect(offset).toBeLessThan(1);
  await expect(toilet.locator('[data-toilet-flushing]')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('restroom-second-stall.png'), scale: 'css' });
  await tapMarketStation(page, `restroom_sink_${gender}`);
  await expect(page.locator('.world-bubble').filter({ hasText: 'Wash my hands!' })).toBeVisible({ timeout: arrived });
  await page.screenshot({ path: info.outputPath('restroom-sink-running.png'), scale: 'css' });

  await door.tap();
  await expect.poll(() => worldY(player), { timeout: arrived }).toBeGreaterThan(threshold.linePos);
  await expect.poll(() => worldY(pet), { timeout: arrived }).toBeGreaterThan(threshold.linePos);
  await expect(room).toHaveAttribute('data-market-room', 'main', { timeout: arrived });
  await expect.poll(async () => Math.abs(await player.evaluate(el => (el as SVGGElement).transform.baseVal.getItem(0).matrix.e) - threshold.after.x)).toBeLessThan(12);
  await expect(toilet).toBeHidden();
  await expect(page.locator('[data-market-stall]:visible')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('restroom-return.png'), scale: 'css' });
  await expect(page).toHaveURL(/#\/supermarket$/);
});
