import { writeFile } from 'node:fs/promises';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import type { PhysicalInventoryState } from '../../../../shared/inventory/inventory';
import { closeAllDialogs, expect, goHomeZone, gotoScene, readEconomy, test } from '../helpers';
import { openScene, wearStarterBackpack } from '../domains/fixture';
import { MARKET_GATE_OPENINGS } from '../../../src/core/scene/supermarket/marketLayout';
import { buyAppleAndWater, focusMarketStation, leaveSupermarket, panMarketTo, tapMarketStation } from '../domains/shopping';

test('64 号付款入包、还车、取消用餐、餐饮和卫浴反馈、离场 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 240_000));
  const arrived = scaledTimeout('ACTOR_ARRIVED');
  const station = (id: string) => page.locator(`[data-market-station="${id}"]`);
  const shot = (name: string) => page.screenshot({ path: info.outputPath(name + '.png') });
  const contents = async () => {
    const { physical, coins } = await readEconomy(page);
    const bag = (physical as PhysicalInventoryState).stacks.filter(s =>
      s.location.kind === 'bag' && s.location.bagId === 'bag_starter_backpack');
    return { coins, items: bag.map(s => [s.sku, s.quantity]).sort() };
  };
  await openScene(page);
  await goHomeZone(page, 'entryway');
  await wearStarterBackpack(page);
  await gotoScene(page, 'supermarket');
  const before = await contents();
  const measureV2 = process.env.XW65_MEASURE_BUSINESS === '1';
  const flashEvidence = measureV2 ? page.waitForFunction(() => {
    type Sample = { duration: number | string; firstAt: number; firstTime: number; finalAt?: number; cancelled?: boolean };
    const state = window as typeof window & { onMarketFlash?: Sample };
    if (state.onMarketFlash?.finalAt !== undefined) return state.onMarketFlash;
    const light = document.querySelector('[data-market-checkout-success]');
    const animation = light?.getAnimations().find(candidate => candidate.playState === 'running' && candidate.effect instanceof KeyframeEffect &&
      candidate.effect.getKeyframes().some(frame => frame.opacity !== undefined));
    if (!animation?.effect || state.onMarketFlash) return null;
    const configured = animation.effect.getTiming().duration;
    const sample: Sample = {
      duration: typeof configured === 'number' ? configured : String(configured),
      firstAt: performance.now(), firstTime: Number(animation.currentTime ?? 0),
    };
    state.onMarketFlash = sample;
    animation.finished.then(
      () => { sample.finalAt = performance.now(); },
      () => { sample.finalAt = performance.now(); sample.cancelled = true; },
    );
    return null;
  }, undefined, { timeout: scaledTimeout('TEST_TOTAL', 120_000) }).then(handle => handle.jsonValue()).catch(error => ({ unavailable: String(error) })) : null;
  // 结账单和包卡沿用目录图标。只观察支付页，不截断真实付款。
  const [, labels] = await Promise.all([
    buyAppleAndWater(page),
    page.waitForFunction(() => {
      const names = [...document.querySelectorAll('.modal-checkout .checkout-item-name')];
      return names.length === 2 && names.map(n => n.textContent);
    }, undefined, { timeout: scaledTimeout('TEST_TOTAL', 120_000) }),
  ]);
  expect(await labels.jsonValue()).toEqual(expect.arrayContaining([expect.stringContaining('🍎'), expect.stringContaining('💧')]));
  await closeAllDialogs(page);
  const paid = { coins: before.coins - 5, items: [['apple', 1], ['bottled_water', 1]] };
  expect(await contents()).toEqual(paid);
  if (flashEvidence) {
    const observed = await flashEvidence;
    await writeFile(info.outputPath('v2-checkout-flash.json'), JSON.stringify(observed, null, 2), 'utf8');
    expect(observed).toMatchObject({ duration: 450 });
  }
  await page.locator('[data-open-bags="true"]').tap();
  const cards = page.locator('[data-my-bags-panel] [data-mb-stack]');
  await expect(cards).toHaveCount(2);
  for (const [name, icon] of [['Apple', '🍎'], ['Bottled Water', '💧']]) {
    const card = cards.filter({ hasText: name });
    await expect(card.locator('.mb-item-ico')).toHaveText(icon);
    await expect(card.locator('.mb-item-qty')).toHaveText('×1');
  }
  await shot('paid-bag');
  await closeAllDialogs(page);
  const cart = page.locator('.market-player .prop-cart-side, .market-player .prop-cart-up, .market-player .prop-cart-down');
  await expect(cart.filter({ visible: true }).first()).toBeVisible();
  await focusMarketStation(page, 'cart_return', 360);
  await tapMarketStation(page, 'cart_return');
  await expect(cart).toHaveCount(0, { timeout: arrived });

  await focusMarketStation(page, 'dining_table', 220);
  const table = station('dining_table');
  const apple = page.locator('[data-oam-action^="eat_"]').filter({ hasText: 'Apple' });
  await tapMarketStation(page, 'dining_table');
  await apple.waitFor({ state: 'visible', timeout: arrived });
  await page.keyboard.press('Escape');
  await expect(apple).toBeHidden();
  expect(await contents()).toEqual(paid);
  await tapMarketStation(page, 'dining_table');
  await apple.tap({ timeout: arrived });
  await expect(table).toContainText('🍎');
  await shot('dining');
  const eaten = { coins: paid.coins, items: [['bottled_water', 1]] };
  expect(await contents()).toEqual(eaten);
  await tapMarketStation(page, 'trash_bin');
  await expect(table).not.toContainText('🍎', { timeout: arrived });

  // 实际到达后才有短暂的水流、冲水或风线，每一项都要回到原图。
  const feedback = async (id: string, message: string | RegExp) => {
    const target = station(id);
    const art = target.locator('.market-station-art');
    const initial = await art.innerHTML();
    await tapMarketStation(page, id);
    if (id.startsWith('restroom_toilet_')) await page.locator('[data-oam-action="flush"]').tap({ timeout: arrived });
    await page.locator('.world-bubble').filter({ hasText: message }).waitFor({ state: 'visible', timeout: arrived });
    expect(await art.innerHTML()).not.toBe(initial);
    await shot(id);
    await expect.poll(() => art.innerHTML(), { timeout: scaledTimeout('ACTION') }).toBe(initial);
  };
  await focusMarketStation(page, 'water_dispenser');
  await feedback('water_dispenser', 'Refreshing free water!');
  await panMarketTo(page, MARKET_GATE_OPENINGS.gate_restroom_women.before.x, 180);
  await expect(station('restroom_toilet_w1')).toBeHidden();
  const d2 = page.locator('[data-market-door="gate_restroom_women"]');
  if (measureV2) await page.emulateMedia({ reducedMotion: 'reduce' });
  const panel = d2.locator('[data-sliding-door]');
  const doorSample = () => panel.evaluate(node => ({
    systemReducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    open: Number(node.getAttribute('data-door-open')), transitionDuration: getComputedStyle(node).transitionDuration,
    animationDuration: getComputedStyle(node).animationDuration,
  }));
  const beforeDoor = measureV2 ? await doorSample() : null;
  await d2.tap();
  await expect(station('restroom_toilet_w1')).toBeVisible({ timeout: arrived });
  if (measureV2) {
    const afterDoor = await doorSample();
    await writeFile(info.outputPath('v2-d2-reduced-motion.json'), JSON.stringify({ beforeDoor, afterDoor }, null, 2), 'utf8');
    expect(beforeDoor).toMatchObject({ systemReducedMotion: true, open: 0 });
    expect(afterDoor.open).toBeGreaterThanOrEqual(60);
    await shot('v2-restroom-reduced-motion');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  }
  await feedback('restroom_toilet_w1', /flush the toilet/i);
  await feedback('restroom_sink_women', 'Wash my hands!');
  await feedback('restroom_dryer_women', 'Warm hand dryer!');
  await d2.tap();
  await expect(page.locator('.market-scene-root')).toHaveAttribute('data-market-room', 'main', { timeout: arrived });
  await leaveSupermarket(page);
  expect(await contents()).toEqual(eaten);
});
