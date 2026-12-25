import { writeFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { MARKET_CHECKOUT_WORKSPACE, MARKET_GATE_OPENINGS, MARKET_CHECKOUT_PARTS } from '../../../src/core/scene/supermarket/marketLayout';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, gotoScene, test, waitForSceneCameraSettled, waitForViewport } from '../helpers';
import { openScene } from '../domains/fixture';
import { dismissRouteSticker, focusMarketStation, goMarketZone, panMarketTo, tapMarketStation } from '../domains/shopping';

const marketSvg = '.market-2d-svg';

async function measureActor(page: Page, world: string) {
  return page.locator(world + ' [data-entity="player"]').evaluate((root) => {
    const art = root.querySelector<SVGGElement>('.char-art,[data-actor-scale]')!;
    const bodyMatrix = art.getScreenCTM()!;
    const rootMatrix = (root as SVGGElement).getScreenCTM()!;
    const world = (root as SVGGElement).ownerSVGElement!;
    const worldMatrix = world.getScreenCTM()!;
    const relative = worldMatrix.inverse().multiply(bodyMatrix);
    const foot = worldMatrix.inverse().multiply(rootMatrix);
    return {
      scale: Math.hypot(relative.a, relative.b),
      foot: { x: foot.e, y: foot.f },
      artOffset: { x: relative.e - foot.e, y: relative.f - foot.f },
      viewBox: world.getAttribute('viewBox'),
    };
  });
}

test('65 号小屋与超市站立比例、四区镜头实拍 @supermarket', async ({ page, browser }, info) => {
  await page.clock.setFixedTime(new Date('2026-12-21T02:07:00.000Z'));
  await openScene(page);
  expect(page.viewportSize()).toEqual({ width: 1180, height: 820 });
  await waitForSceneCameraSettled(page, '.room-canvas', 'viewBox');
  const home = await measureActor(page, '.room-canvas');
  await page.screenshot({ path: info.outputPath('00-home.png') });

  await gotoScene(page, 'supermarket');
  await dismissRouteSticker(page);
  await expect(page.locator(marketSvg)).toBeVisible();
  const capture = async (id: string) => {
    await waitForSceneCameraSettled(page, marketSvg, 'viewBox');
    await page.screenshot({ path: info.outputPath(id + '.png') });
    return measureActor(page, marketSvg);
  };
  const entry = await capture('01-entrance');
  const moveCamera = async (id: 'entrance' | 'market' | 'checkout' | 'dining', image: string) => {
    await goMarketZone(page, id);
    return capture(image);
  };
  const market = await moveCamera('market', '02-market');
  const checkout = await moveCamera('checkout', '03-checkout');
  const dining = await moveCamera('dining', '04-dining');
  const entrance = await moveCamera('entrance', '05-entrance-focus');
  const portrait = await page.setViewportSize({ width: 820, height: 1180 })
    .then(async () => {
      await waitForViewport(page, 820, 1180);
      return measureActor(page, marketSvg);
    });
  await page.setViewportSize({ width: 1180, height: 820 });
  await waitForViewport(page, 1180, 820);
  const restored = await capture('08-landscape-restored');
  const evidencePath = info.outputPath('actor-camera.json');
  await writeFile(evidencePath, JSON.stringify({ browser: browser.version(), home, entry, market, checkout, entrance, dining, portrait, restored }, null, 2));
  await info.attach('actor-camera', { path: evidencePath, contentType: 'application/json' });
  expect(home.scale).toBeCloseTo(0.33, 4);
  expect(entry.scale).toBeCloseTo(home.scale, 4);
  const marketFootY = -entry.artOffset.y / entry.scale;
  const homeFootY = -home.artOffset.y / home.scale;
  expect(marketFootY).toBeCloseTo(360, 2);
  expect(marketFootY).toBeCloseTo(homeFootY, 2);
  expect(portrait.scale).toBeCloseTo(home.scale, 4);
  expect(restored.scale).toBeCloseTo(home.scale, 4);
  for (const frame of [market, checkout, entrance, dining, portrait, restored]) {
    expect(frame.foot.x).toBeCloseTo(entry.foot.x, 3);
    expect(frame.foot.y).toBeCloseTo(entry.foot.y, 3);
  }
});


test('65 号 A 版设施在实景中对齐、遮挡和触控 @supermarket', async ({ page, browser }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 165_000));
  await page.clock.setFixedTime(new Date('2026-12-21T02:07:00.000Z'));
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);
  expect(page.viewportSize()).toEqual({ width: 1180, height: 820 });
  await waitForSceneCameraSettled(page, marketSvg, 'viewBox');

  await tapMarketStation(page, 'cart_rack');
  await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/Cart \(0\)|购物车\(0\)/);
  await focusMarketStation(page, 'checkout_counter', 228);

  const fixture = page.locator('[data-market-station="checkout_counter"]');
  const leo = page.locator('[data-npc-id="leo"]');
  const emptyCart = page.locator('[data-oam-action="leo_empty_pass"]');
  await tapMarketStation(page, 'checkout_counter');
  await expect(emptyCart).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  const checkout = await fixture.evaluate(counter => {
    const station = counter as SVGGElement;
    const stage = station.ownerSVGElement!;
    const boss = stage.querySelector<SVGGElement>('[data-npc-id="leo"]')!;
    const worktop = station.querySelector<SVGGraphicsElement>('[data-market-checkout-worktop]')!;
    const rearRim = stage.querySelector<SVGGraphicsElement>('[data-market-checkout-rear-rim]')!;
    const scanner = station.querySelector<SVGGraphicsElement>('[data-market-scan-pad]')!;
    const toWorld = stage.getScreenCTM()!.inverse();
    const worldPoint = (node: SVGGraphicsElement) => new DOMPoint(0, 0).matrixTransform(toWorld.multiply(node.getScreenCTM()!));
    const scannerPoint = worldPoint(scanner);
    const foot = worldPoint(boss);
    const surface = worktop.getBoundingClientRect();
    const rim = rearRim.getBoundingClientRect();
    // 扫码点仍须完整落在后沿与前工作面之间，保留原有包含检查。
    const onDeck = (box: DOMRect) => box.left >= rim.left && box.right <= rim.right &&
      box.top >= rim.top && box.bottom <= surface.bottom;
    // rear-rim 还含地垫、立板与凹口空白，不能把它的外接矩形当成连续台面。
    // 只检查绘制在 Leo 前层的前柜真实工作面；接触边不算压上，正面积相交才算。
    const conveyor = station.querySelector<SVGRectElement>('[data-market-conveyor] > rect')!;
    const deckSurfaces = [...station.querySelectorAll('[data-market-checkout-worktop]'), conveyor]
      .filter((node): node is SVGRectElement => node instanceof SVGRectElement);
    const deckBoxes = deckSurfaces.map(node => node.getBoundingClientRect());
    const overlaps = (a: DOMRect, b: DOMRect) => Math.min(a.right, b.right) > Math.max(a.left, b.left) &&
      Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);
    const handGeometry = [...boss.querySelectorAll('.layer-hand[data-hand]')]
      .map(hand => {
        const box = hand.getBoundingClientRect();
        return {
          hand: hand.getAttribute('data-hand'),
          width: box.width,
          height: box.height,
          deckContacts: deckBoxes.filter(deck => overlaps(box, deck)).length,
        };
      })
      .filter(hand => hand.width > 0 && hand.height > 0);
    return {
      foot: { x: foot.x, y: foot.y },
      scanner: { x: scannerPoint.x, y: scannerPoint.y },
      inFrontOfLeo: station.parentNode === boss.parentNode &&
        Boolean(boss.compareDocumentPosition(station) & Node.DOCUMENT_POSITION_FOLLOWING),
      rearRimBehindLeo: Boolean(rearRim.compareDocumentPosition(boss) & Node.DOCUMENT_POSITION_FOLLOWING),
      scanPadOnDeck: onDeck(scanner.getBoundingClientRect()),
      deckSurfaceCount: deckBoxes.length,
      handGeometry,
      handsOnDeck: handGeometry.filter(hand => hand.deckContacts > 0).length,
    };
  });
  expect(checkout.foot.x).toBeCloseTo(MARKET_CHECKOUT_WORKSPACE.leo.x, 1);
  expect(checkout.foot.y).toBeCloseTo(MARKET_CHECKOUT_WORKSPACE.leo.y, 1);
  // 老板和收银员同在 U 形柜台凹位，老板位于收银员左侧。
  const { notch } = MARKET_CHECKOUT_PARTS;
  expect(checkout.foot.x).toBeGreaterThan(notch.x0);
  expect(checkout.foot.x).toBeLessThan(notch.x1);
  expect(checkout.foot.x).toBeLessThan(MARKET_CHECKOUT_WORKSPACE.cashier.x);
  expect(checkout.scanner.x).toBeCloseTo(MARKET_CHECKOUT_WORKSPACE.scanner.x, 2);
  expect(checkout.scanner.y).toBeCloseTo(MARKET_CHECKOUT_WORKSPACE.scanner.y, 2);
  expect(checkout.inFrontOfLeo).toBe(true);
  expect(checkout.rearRimBehindLeo).toBe(true);
  // 扫码点落在后沿与台面组成的台面上；老板的双手不压在台面上
  expect(checkout.scanPadOnDeck).toBe(true);
  expect(checkout.deckSurfaceCount).toBe(3);
  expect(checkout.handGeometry).toHaveLength(2);
  expect(checkout.handsOnDeck).toBe(0);
  await writeFile(info.outputPath('a-style-checkout.json'), JSON.stringify({ browser: browser.version(), checkout }, null, 2));
  await page.keyboard.press('Escape');
  await expect(emptyCart).toBeHidden();
  await expect(leo).toBeInViewport();
  await page.screenshot({ path: info.outputPath('01-checkout.png') });

  await focusMarketStation(page, 'stand_produce', 360);
  const apple = page.locator('[data-market-sku="apple"]');
  await expect(apple).toBeInViewport();
  await page.screenshot({ path: info.outputPath('02-produce.png') });
  await apple.tap();
  await expect(page.locator('[data-oam-action="add_cart"]')).toBeVisible({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await page.keyboard.press('Escape');

  const captureClosedDoor = async (id: string, image: string) => {
    const panel = page.locator(`[data-market-door="${id}"] [data-sliding-door="${id}"]`);
    await expect(panel).toHaveAttribute('data-door-open', '0');
    await expect(panel).toBeInViewport({ ratio: .9 });
    await page.screenshot({ path: info.outputPath(image + '.png') });
  };
  await panMarketTo(page, MARKET_GATE_OPENINGS.gate_warehouse.before.x, 180);
  await captureClosedDoor('gate_warehouse', '03-stock-room');
  let panError: unknown;
  try {
    await panMarketTo(page, MARKET_GATE_OPENINGS.gate_restroom_women.before.x, 180);
  } catch (error) {
    panError = error;
  }
  try {
    await captureClosedDoor('gate_restroom_women', '04-restroom');
  } catch (error) {
    throw panError ?? error;
  }
});
