import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { MARKET_CHECKOUT_WORKSPACE, MARKET_GATE_OPENINGS, MARKET_STATION_LAYOUT } from '../../../src/core/scene/supermarket/marketLayout';
import { testWithClock } from '../clock/fixture';
import { expect, expectHealthyPage, goHomeZone, gotoScene, test } from '../helpers';
import { openScene } from '../domains/fixture';
import { dismissRouteSticker, focusMarketSku, openMarketCounterMenu, panMarketTo, tapMarketGround, tapMarketSku, tapMarketStation } from '../domains/shopping';

test('The market entrance opens for the approaching cart, not for checkout status or a distant cart @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 80_000));
  await page.clock.setFixedTime(new Date('2026-12-21T02:07:00.000Z'));
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);

  const entry = MARKET_GATE_OPENINGS.gate_one_way_entry;
  const gate = page.locator('[data-market-gate-art="gate_one_way_entry"] [data-gate-open]');
  const player = page.locator('.market-player');
  const playerPoint = () => player.evaluate((node: SVGGElement) => {
    const foot = node.transform.baseVal.getItem(0).matrix;
    return { x: foot.e, y: foot.f };
  });
  const playerX = async () => (await playerPoint()).x;
  const arrival = { timeout: scaledTimeout('ACTOR_ARRIVED') };

  const status = page.locator('[data-scene-status-slot]');
  await expect(status).toContainText(/Customer · Entrance|入口未借车/);
  await expect(gate).toHaveAttribute('data-gate-open', 'false');
  const crossed = entry.after.x + 39;
  await panMarketTo(page, 380, 266);
  await tapMarketGround(page, crossed, entry.after.y);
  await expect(page.locator('[data-bubble-tag="gate"]')).toContainText('Please take a shopping cart first!', arrival);
  expect(await playerX()).toBeLessThan(entry.linePos);
  await panMarketTo(page, 270, 266);
  const motion = await page.locator('.market-2d-svg [data-layer="y-sorted"]').evaluateHandle(fx => {
    const transforms = new Set<string>();
    const observer = new MutationObserver(() => {
      const current = fx.querySelector('[data-motion-item="market:shopping-cart:pickup"]')?.getAttribute('transform');
      if (current) transforms.add(current);
    });
    observer.observe(fx, { childList: true, subtree: true, attributes: true, attributeFilter: ['transform'] });
    return { observer, transforms };
  });
  try {
    await tapMarketStation(page, 'cart_rack');
    await expect(status).toContainText(/Cart \(0\)|购物车\(0\)/, arrival);
    expect(await motion.evaluate(({ transforms }) => transforms.size)).toBeGreaterThan(1);
  } finally {
    await motion.evaluate(({ observer }) => observer.disconnect());
    await motion.dispose();
  }
  expect(await playerX()).toBeLessThan(entry.before.x - 60);
  expect(await gate.getAttribute('data-gate-open')).toBe('false');
  await page.screenshot({ path: info.outputPath('cart-borrowed-away-from-closed-gate.png'), scale: 'css' });

  for (const [direction, x, y] of [['down', 215, 437], ['up', 174, 266]] as const) {
    const startY = (await playerPoint()).y;
    await tapMarketGround(page, x, y);
    await page.waitForFunction(({ direction, startY, targetY }) => {
      const actor = document.querySelector<SVGGElement>('.market-player');
      if (actor?.dataset.facing !== direction) return false;
      const y = actor.transform.baseVal.getItem(0).matrix.f;
      const sign = direction === 'down' ? 1 : -1;
      return (y - startY) * sign >= 20 && (targetY - y) * sign >= 25;
    }, { direction, startY, targetY: y }, arrival);
    await page.screenshot({ path: info.outputPath(`cart-facing-${direction}.png`), scale: 'css' });
    await expect.poll(async () => Math.abs((await playerPoint()).y - y), arrival).toBeLessThanOrEqual(5);
  }

  await panMarketTo(page, 380, 266);
  await tapMarketGround(page, crossed, entry.after.y);
  await expect(gate).toHaveAttribute('data-gate-open', 'true', arrival);
  await page.screenshot({ path: info.outputPath('cart-at-opening-gate.png'), scale: 'css' });
  await expect.poll(playerX, arrival).toBeGreaterThan(crossed - 10);
  await expect(gate).toHaveAttribute('data-gate-open', 'false', arrival);
  await page.screenshot({ path: info.outputPath('cart-past-closed-gate.png'), scale: 'css' });

  const checkout = MARKET_STATION_LAYOUT.checkout_counter;
  await openMarketCounterMenu(page);
  await expect(page.locator('[data-oam-action="leo_hire"]')).toBeVisible(arrival);
  const leo = page.locator('[data-npc-id="leo"]');
  const post = await leo.evaluate((node: SVGGElement) => {
    const foot = node.transform.baseVal.getItem(0).matrix;
    return { x: foot.e, y: foot.f };
  });
  expect(Math.hypot(post.x - MARKET_CHECKOUT_WORKSPACE.leo.x, post.y - MARKET_CHECKOUT_WORKSPACE.leo.y)).toBeLessThanOrEqual(6);
  expect(post.x).toBeGreaterThan(checkout.at.x + checkout.floor.x);
  expect(post.x).toBeLessThan(checkout.at.x + checkout.floor.x + checkout.floor.width);
  expect(post.y).toBeLessThan(checkout.at.y + checkout.floor.y);
  await page.screenshot({ path: info.outputPath('leo-at-checkout-edge.png'), scale: 'css' });

  await page.locator('[data-oam-action="leo_hire"]').tap();
  await expect(status).toContainText(/Employee|员工/, arrival);
  await expect(page.locator('[data-oam-action="job_shop_asst"]')).toBeVisible(arrival);
  const staffDoor = page.locator('[data-market-door="gate_staff_link"]');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-oam-action="job_shop_asst"]')).toBeHidden();
  await staffDoor.locator(':scope > rect[fill="transparent"]').tap();
  const opening = MARKET_GATE_OPENINGS.gate_staff_link;
  const inDoorway = await page.waitForFunction(line => {
    const character = document.querySelector<SVGGElement>('.market-player');
    const rear = document.querySelector('[data-market-gate-rear="gate_staff_link"]');
    const front = document.querySelector('[data-market-door-front-jamb="gate_staff_link"]');
    const panel = document.querySelector('[data-market-door="gate_staff_link"] [data-sliding-door]');
    if (!character || !rear || !front || !panel) return false;
    const foot = character.transform.baseVal.getItem(0).matrix;
    if (Math.abs(foot.e - line) > 10) return false;
    return {
      rearBehind: Boolean(rear.compareDocumentPosition(character) & Node.DOCUMENT_POSITION_FOLLOWING),
      frontAhead: Boolean(character.compareDocumentPosition(front) & Node.DOCUMENT_POSITION_FOLLOWING),
      openness: Number(panel.getAttribute('data-door-open')),
      y: foot.f,
    };
  }, opening.linePos, arrival);
  const near = await inDoorway.jsonValue();
  expect(near && near.y).toBeGreaterThanOrEqual(opening.spanMin);
  expect(near && near.y).toBeLessThanOrEqual(opening.spanMax);
  expect(near).toMatchObject({ rearBehind: true, frontAhead: true });
  expect(near && near.openness).toBeGreaterThanOrEqual(60);
  await page.screenshot({ path: info.outputPath('staff-crossing-open-door.png'), scale: 'css' });
  await expect.poll(playerX, arrival).toBeGreaterThan(opening.linePos + 20);
  await expectHealthyPage(page);
});

testWithClock('10:07')('Reconnecting with a started visit does not borrow a physical shopping cart @supermarket', async ({ page, context }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
  await page.clock.install({ time: new Date('2026-12-21T02:07:00.000Z') });
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);
  await panMarketTo(page, 270, 266);
  const status = page.locator('[data-scene-status-slot]');
  const rolling = page.locator('[data-motion-item="market:shopping-cart:pickup"]');
  const arrival = { timeout: scaledTimeout('ACTOR_ARRIVED') };
  const heldCart = page.locator('.market-player [data-shopping-cart]');
  await tapMarketGround(page, 197, 399);
  await page.waitForFunction(() => Boolean(
    document.querySelector('[data-market-npc="shopper"][data-npc-kind="resident"] [data-shopping-cart]'),
  ), undefined, { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });
  await expect(heldCart).toHaveCount(0);

  await tapMarketStation(page, 'cart_rack');
  await page.waitForFunction(() => Boolean(
    document.querySelector('[data-motion-item="market:shopping-cart:pickup"]'),
  ), undefined, arrival);
  const pauseAt = await page.evaluate(() => Date.now() + 120);
  await page.clock.pauseAt(pauseAt);
  try {
    // Interrupt after the server accepted the operation, while the cart is still in transit.
    await expect(rolling).toBeAttached();
    await tapMarketGround(page, 197, 399);
    await expect(rolling).toHaveCount(0);
  } finally {
    await page.clock.resume();
  }
  await expect(status).toContainText(/Customer · Entrance|入口未借车/);
  const rackCarts = page.locator('[data-market-station="cart_rack"] [data-market-rack-cart]');
  const afterCancelCount = await rackCarts.count();
  expect(afterCancelCount).toBeGreaterThanOrEqual(3);

  const entered = page.waitForResponse(response =>
    response.url().endsWith('/visit') && response.ok() && response.request().postDataJSON()?.action === 'enter',
  );
  await context.setOffline(true);
  await context.setOffline(false);
  const receipt = await (await entered).json();
  expect(receipt.operation).toMatchObject({ kind: 'shopping', status: 'started' });
  await expect(status).toContainText(/Customer · Entrance|入口未借车/);
  await expect(heldCart).toHaveCount(0);

  const beforeFinalBorrow = await rackCarts.count();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await tapMarketStation(page, 'cart_rack');
  await expect(status).toContainText(/Cart \(0\)|购物车\(0\)/, arrival);
  await expect(rolling).toHaveCount(0);
  await expect(heldCart.filter({ visible: true })).toHaveCount(1);
  await expect.poll(() => rackCarts.count()).toBeLessThan(beforeFinalBorrow);
  await expectHealthyPage(page);
});

testWithClock('14:15')('Cart docks and scene outlines use physical shapes and floor depth @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 90_000));
  const shot = (name: string) => page.screenshot({ path: info.outputPath(name + '.png'), scale: 'css' });
  await openScene(page);
  await goHomeZone(page, 'kitchen');
  const checkOutlines = async (id: string) => {
    const outlines = await page.locator(`[data-scene-outline][data-item-id="${id}"]`).evaluateAll(nodes =>
      nodes.map(node => [node.getAttribute('data-scene-outline'), node.getAttribute('stroke'),
        node.getAttribute('stroke-dasharray'), getComputedStyle(node).pointerEvents]));
    expect(outlines).toEqual([['press', '#0057FF', null, 'none'], ['collision', '#FF00B8', '7 4', 'none']]);
  };
  await page.locator('[data-home-prop="fridge"]').tap();
  await checkOutlines('fridge');
  await shot('home-fridge-outlines');
  await gotoScene(page, 'supermarket');
  await dismissRouteSticker(page);
  await panMarketTo(page, 260, 227);
  const svg = page.locator('.market-2d-svg');
  const checkMarketOutline = async (id: string, selector: string, collision: boolean) => {
    const result = await page.evaluate(({ id, selector }) => {
      const outline = document.querySelector(`[data-scene-outline="press"][data-item-id="${id}"]`);
      const rect = (element: Element | null) => {
        if (!element) return null;
        const { x, y, width, height } = element.getBoundingClientRect();
        return [x, y, width, height];
      };
      return {
        hit: rect(document.querySelector(selector)), edge: rect(outline?.querySelector('rect') ?? null),
        press: outline?.getAttribute('stroke'), pointer: outline && getComputedStyle(outline).pointerEvents,
        solids: [...document.querySelectorAll('[data-scene-outline="collision"]')].map(node => [
          node.getAttribute('data-item-id'), node.getAttribute('stroke'), node.getAttribute('stroke-dasharray'),
        ]),
      };
    }, { id, selector });
    expect(result.press).toBe('#0057FF');
    expect(result.pointer).toBe('none');
    expect(result.solids).toEqual(collision ? [[id, '#FF00B8', '7 4']] : []);
    // SVG getBoundingClientRect measures both paths along their centerline.
    expect(result.edge).not.toBeNull();
    expect(result.hit).not.toBeNull();
    result.edge!.forEach((value, i) => expect(value).toBeCloseTo(result.hit![i], 2));
  };
  await tapMarketStation(page, 'locker_bank');
  await Promise.all([
    checkMarketOutline('locker_bank', '[data-market-station="locker_bank"] [data-market-station-hit]', true),
    shot('market-locker-outlines'),
  ]);
  await panMarketTo(page, 260, 280);
  const rack = MARKET_STATION_LAYOUT.cart_rack;
  const status = page.locator('[data-scene-status-slot]');
  const arrival = { timeout: scaledTimeout('ACTOR_ARRIVED') };
  const recording = await svg.evaluateHandle(node => {
    const tracks = { pickup: [] as number[][], return: [] as number[][] };
    const observer = new MutationObserver(() => {
      const cart = node.querySelector<SVGGElement>('[data-motion-item^="market:shopping-cart:"]');
      if (!cart || !cart.transform.baseVal.length) return;
      const part = cart.dataset.motionItem!.endsWith(':pickup') ? 'pickup' : 'return';
      const m = cart.transform.baseVal.getItem(0).matrix;
      if (m.e !== tracks[part].at(-1)?.[0]) tracks[part].push([m.e, m.f]);
    });
    observer.observe(node, { subtree: true, attributes: true, attributeFilter: ['transform'] });
    return { tracks, observer };
  });
  try {
    await tapMarketStation(page, 'cart_rack');
    await expect(svg.locator('[data-layer="ground-fx"] [data-dest-ring]')).toBeAttached(arrival);
    await expect(status).toContainText(/Cart \(0\)|购物车\(0\)/, arrival);
    const foot = () => svg.locator('.market-player').evaluate((node: SVGGElement) => {
      const { e, f } = node.transform.baseVal.getItem(0).matrix;
      return { x: e, y: f, facing: node.dataset.facing };
    });
    const atRack = await foot();
    expect(atRack.y).toBeGreaterThan(rack.at.y);
    expect(Math.hypot(atRack.x - rack.stand.x, atRack.y - rack.stand.y)).toBeLessThanOrEqual(6.1);
    expect(atRack.facing).toBe('right');
    await shot('market-picked-up');
    await tapMarketStation(page, 'cart_rack');
    await expect(status).toContainText(/Customer · Entrance|入口未借车/, arrival);
    expect(await foot()).toEqual(atRack);
    const tracks = await recording.evaluate(({ tracks }) => tracks);
    await info.attach('dock-motion', { body: JSON.stringify(tracks), contentType: 'application/json' });
    for (const path of [tracks.pickup, tracks.return]) expect(path.length).toBeGreaterThan(2);
    expect(tracks.pickup.at(-1)![0]).toBeLessThan(tracks.pickup[0][0] - 8);
    expect(tracks.return.at(-1)![0]).toBeGreaterThan(tracks.return[0][0] + 8);
    for (const [a, b] of [[tracks.pickup[0], tracks.return.at(-1)!], [tracks.return[0], tracks.pickup.at(-1)!]]) {
      expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeLessThan(4);
    }
    await shot('market-returned');
    await panMarketTo(page, MARKET_STATION_LAYOUT.cart_return.at.x, 360);
    await expect(svg.locator('[data-layer="ground-fx"] [data-cart-count="cart_return"]')).toBeVisible();
    await expect(svg.locator('[data-layer="y-sorted"] [data-cart-dock="cart_return"]')).toBeVisible();
    await shot('checkout-return-bay');
    const item = svg.locator('[data-market-sku="tomato"]');
    await focusMarketSku(page, item);
    await tapMarketSku(page, 'tomato');
    await Promise.all([
      checkMarketOutline('tomato', '[data-market-sku="tomato"] [data-market-sku-hit]', false),
      shot('market-sku-press'),
    ]);
    await expectHealthyPage(page);
  } finally {
    await recording.evaluate(({ observer }) => observer.disconnect());
    await recording.dispose();
  }
});
