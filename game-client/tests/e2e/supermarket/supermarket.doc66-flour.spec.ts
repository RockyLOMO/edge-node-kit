import { testWithClock } from '../clock/fixture';
import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, expect, expectHealthyPage, goHomeZone, readEconomy, test } from '../helpers';
import { openScene, wearStarterBackpack } from '../domains/fixture';
import { enterTownBuilding, leaveHome } from '../domains/portals';
import { buyMarketItems, dismissRouteSticker, focusMarketStation, leaveSupermarket, tapMarketGround, tapMarketStation, takeMarketItems } from '../domains/shopping';
import { MARKET_PORTAL_POINTS } from '../../../src/core/scene/supermarket/marketLayout';
import { marketShelfStaffAnchor } from '../../../src/core/scene/supermarket/marketNpcWork';
import { anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';

const sku = (id: string) => `[data-market-sku="${id}"]`;

async function expectFrontOfPortal(page: Page, portal: 'entrance' | 'exit') {
  const { wall, approach } = MARKET_PORTAL_POINTS[portal];
  const result = await page.waitForFunction(({ id, at, foot }) => {
    const door = document.querySelector<SVGGElement>(`[data-market-station="${id}_door"][data-market-portal-face]`);
    const player = document.querySelector<SVGGElement>('.market-player');
    const transforms = player?.transform.baseVal;
    const pose = transforms?.numberOfItems ? transforms.getItem(0).matrix : null;
    if (!door || !player || !pose || Math.hypot(pose.e - at.x, pose.f - at.y) > 8) return false;
    if (player.closest('svg.market-2d-svg')?.querySelector('[data-dest-ring="1"]')) return false;
    const art = door.querySelector('.market-station-art')?.getBoundingClientRect();
    const actor = player.getBoundingClientRect();
    if (!art) return false;
    return {
      feet: { x: pose.e, y: pose.f },
      doorY: Number(door.dataset.sortY),
      actorY: Number(player.dataset.sortY),
      expectedDoorY: foot.y,
      sameLayer: door.parentElement === player.parentElement && door.parentElement?.getAttribute('data-layer') === 'y-sorted',
      overlap: Math.min(art.right, actor.right) > Math.max(art.left, actor.left)
        && Math.min(art.bottom, actor.bottom) > Math.max(art.top, actor.top),
      actorAfterDoor: Boolean(door.compareDocumentPosition(player) & Node.DOCUMENT_POSITION_FOLLOWING),
    };
  }, { id: portal, at: approach, foot: wall }, { timeout: scaledTimeout('ACTOR_ARRIVED') });
  const depth = await result.jsonValue();
  await result.dispose();
  if (!depth) throw new Error(`Portal approach unavailable: ${portal}`);
  expect(depth.sameLayer).toBe(true);
  expect(depth.doorY).toBe(depth.expectedDoorY);
  // The renderer writes tenths, while the SVG matrix rounds them to Float32.
  expect(depth.actorY).toBeCloseTo(depth.feet.y, 2);
  expect(depth.actorY).toBeGreaterThan(depth.doorY);
  expect(depth.overlap).toBe(true);
  expect(depth.actorAfterDoor).toBe(true);
  return depth;
}

test('66 号手机置顶、真实面粉货位和付费入包 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 114_000));
  await openScene(page);
  await goHomeZone(page, 'entryway');
  await wearStarterBackpack(page);

  const phone = page.locator('.modal-star-phone');
  await page.locator('[data-open-phone="true"]').tap();
  await phone.locator('[data-sp-app="recipes"]').tap();
  await phone.locator('[data-recipe-filter="breakfast"]').tap();
  await phone.locator('[data-sp-home-dish="sausage_pancake"]').tap();
  await expect(phone.locator('[data-sp-shop-sku="flour"]')).toHaveAttribute('data-recipe-buy', '1');
  await expect(phone.locator('[data-sp-shop-sku="staple:flour"]')).toHaveCount(0);
  await phone.locator('[data-sp-pin-recipe="home:sausage_pancake"]').tap();
  await expect(phone.locator('[data-sp-pin-recipe="home:sausage_pancake"]')).toContainText(/Unpin|取消置顶/);
  await expect(page).toHaveURL(/#\/home$/);
  await page.screenshot({ path: info.outputPath('phone-pancake-shopping.png'), scale: 'css' });
  await closeAllDialogs(page);
  await leaveHome(page);
  await enterTownBuilding(page, 'supermarket');
  await dismissRouteSticker(page);
  const entrance = await expectFrontOfPortal(page, 'entrance');
  await page.screenshot({ path: info.outputPath('arrival-in-front-of-entrance-door.png'), scale: 'css' });

  const flour = page.locator(sku('flour'));
  await page.waitForFunction(() => document.querySelector('[data-market-sku="flour"]') !== null);
  await expect(flour).toHaveAttribute('data-station', 'shelf_grocery');
  await expect(flour.locator('[data-market-stock-copy]')).toHaveCount(10);
  await expect(flour).toHaveAttribute('data-recipe-need', '1');
  await expect(flour.locator('[data-market-recipe-marker]')).toHaveCount(1);
  const before = await readEconomy(page);
  const stockTrace = await flour.evaluateHandle((node) => {
    const read = () => ({ stock: node.getAttribute('data-stock'), need: node.getAttribute('data-recipe-need') });
    const changes = [read()];
    const observer = new MutationObserver(() => changes.push(read()));
    observer.observe(node, { attributes: true, attributeFilter: ['data-stock', 'data-recipe-need'] });
    return { observer, changes };
  });
  try {
    await buyMarketItems(page, [['flour', 1]], async () => {
      expect((await readEconomy(page)).coins).toBe(before.coins);
      await page.screenshot({ path: info.outputPath('flour-checkout.png'), scale: 'css' });
    }, async () => {
      // Stock can be replenished before checkout. The cart change must have
      // removed one real bag and cleared the recipe shortage in the same update.
      const changes = await stockTrace.evaluate(({ changes }) => changes);
      expect(changes, JSON.stringify(changes)).toEqual(expect.arrayContaining([{ stock: '9', need: '0' }]));
      expect(changes[0]).toEqual({ stock: '10', need: '1' });
      await expect(flour).toHaveAttribute('data-recipe-need', '0');
      await expect(flour.locator('[data-market-recipe-marker]')).toHaveCount(0);
      const tag = page.locator('.market-recipe-board');
      await expect(tag).toBeVisible();
      // The test may measure actual rendered artwork. The game computes the same point without layout reads.
      const alignment = await tag.evaluate((el: HTMLElement) => {
        const basket = [...document.querySelectorAll<SVGGraphicsElement>('.market-player [data-cart-cargo-anchor]')]
          .find(node => node.getBoundingClientRect().width > 0);
        const anchor = basket?.getScreenCTM();
        const rect = el.getBoundingClientRect();
        if (!anchor) throw new Error('Missing rendered shopping cart');
        return {
          x: (el.classList.contains('is-left') ? rect.right + 12 : rect.left - 12) - anchor.e,
          y: rect.top + 65 - anchor.f,
          transform: el.style.transform, left: el.style.left, top: el.style.top,
        };
      });
      expect(alignment).toMatchObject({ left: '', top: '', transform: expect.stringContaining('translate3d(') });
      expect(Math.abs(alignment.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(alignment.y)).toBeLessThanOrEqual(1);
      await page.locator('[data-market-open-recipe="true"]').tap();
      const bought = page.locator('.market-recipe-sheet [data-sp-shop-sku="flour"]');
      await expect(bought).toHaveAttribute('data-recipe-buy', '0');
      await expect(bought).toHaveAttribute('data-recipe-pay', '1');
      await page.screenshot({ path: info.outputPath('flour-unpaid-cart-list.png'), scale: 'css' });
      await closeAllDialogs(page);
    });
  } finally {
    await stockTrace.evaluate(({ observer }) => observer.disconnect());
    await stockTrace.dispose();
  }
  expect((await readEconomy(page)).coins).toBe(before.coins - 3);
  await closeAllDialogs(page);
  await focusMarketStation(page, 'exit_door');
  const exitApproach = MARKET_PORTAL_POINTS.exit.approach;
  await tapMarketGround(page, exitApproach.x, exitApproach.y);
  const exit = await expectFrontOfPortal(page, 'exit');
  await page.screenshot({ path: info.outputPath('standing-in-front-of-exit-door.png'), scale: 'css' });
  await info.attach('portal-paint-order', { body: JSON.stringify({ entrance, exit }), contentType: 'application/json' });
  await leaveSupermarket(page);
  await expectHealthyPage(page);
});

testWithClock('10:07')('超市居民补货只响应真实货架缺口 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);
  const slots = page.locator('[data-market-sku]');
  await expect(slots).toHaveCount(29);
  const flour = page.locator(sku('flour'));
  await expect(flour).toHaveAttribute('data-stock', '10');
  // Other shoppers take real products. This trace is isolated to the flour bin,
  // which is the last bin visitors would reach when the grocery shelf has stock.
  const trace = await flour.evaluateHandle((node) => {
    const changes: Array<{ count: number; x?: number; y?: number }> = [];
    const observer = new MutationObserver(() => {
      const sam = document.querySelector<SVGGElement>('[data-npc-id="sam"]');
      const foot = sam?.transform.baseVal.getItem(0).matrix;
      changes.push({ count: Number(node.getAttribute('data-stock')), x: foot?.e, y: foot?.f });
    });
    observer.observe(node, { attributes: true, attributeFilter: ['data-stock'] });
    return { observer, changes };
  });
  await tapMarketStation(page, 'cart_rack');
  await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/Cart \(0\)|购物车\(0\)/);
  try {
    await takeMarketItems(page, 'flour', 2);
    await expect(flour).toHaveAttribute('data-stock', '8');
    // 补货员可能先还车、进仓装货，再到目标货架。按完整往返等待，每次上架都必须有真实接触。
    await expect(flour).toHaveAttribute('data-stock', '10', { timeout: scaledTimeout('ACTOR_ARRIVED', 90_000) });
    const events = await trace.evaluate(({ changes }) => changes);
    expect(events.map(event => event.count)).toEqual([8, 9, 10]);
    const anchorId = marketShelfStaffAnchor('shelf_grocery');
    const at = anchorPoint('supermarket', anchorId);
    if (!at) throw new Error(`No supermarket employee anchor named ${anchorId}`);
    for (const placed of events.slice(1)) {
      expect(typeof placed.x).toBe('number');
      expect(typeof placed.y).toBe('number');
      expect(Math.hypot((placed.x ?? Infinity) - at.x, (placed.y ?? Infinity) - at.y)).toBeLessThanOrEqual(8);
    }
    await expect(page.locator('[data-scene-status-slot="true"]')).toContainText(/Cart \(2\)|购物车\(2\)/);
    await page.screenshot({ path: info.outputPath('refilled-after-real-pick.png'), scale: 'css' });
  } finally {
    const events = await trace.evaluate(({ observer, changes }) => {
      observer.disconnect();
      return changes;
    });
    await info.attach('sam-restock-position', { body: JSON.stringify({ anchor: marketShelfStaffAnchor('shelf_grocery'), events }), contentType: 'application/json' });
    await trace.dispose();
  }
});

test('70 号缝纫抽屉拿放棉布，原收银台一次支付入包 @supermarket',async({page},info)=>{
  test.setTimeout(scaledTimeout('TEST_TOTAL',120_000));
  await openScene(page);
  await goHomeZone(page,'entryway');
  await wearStarterBackpack(page);
  await leaveHome(page);
  await enterTownBuilding(page,'supermarket');
  await dismissRouteSticker(page);
  const before=await readEconomy(page);
  await buyMarketItems(page,[['fabric_cotton',1]],undefined,undefined,async()=>{
    await expect(page.locator('[data-market-material]')).toHaveCount(6);
    await page.locator('[data-market-material="fabric_cotton"]').tap();
    const remove=page.locator('[data-sewing-return="fabric_cotton"]');
    await expect(remove).toBeVisible();
    await page.screenshot({path:info.outputPath('sewing-drawer.png'),scale:'css'});
    await remove.tap();
    await expect(remove).toHaveCount(0);
    expect((await readEconomy(page)).coins).toBe(before.coins);
  });
  const after=await readEconomy(page);
  expect(after.coins).toBe(before.coins-2);
  expect(after.physical).toMatchObject({stacks:expect.arrayContaining([
    expect.objectContaining({sku:'fabric_cotton',itemKind:'material',quantity:1}),
  ])});
  await expectHealthyPage(page);
});
