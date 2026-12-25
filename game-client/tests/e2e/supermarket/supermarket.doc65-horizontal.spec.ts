import { writeFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { MARKET_SKU_SLOT_MAP } from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_GATE_OPENINGS, MARKET_STATION_LAYOUT } from '../../../src/core/scene/supermarket/marketLayout';
import {
  closeAllDialogs, createCharacter, dismissGuide, expect, expectHealthyPage, expectTouchTargets, goHomeZone, gotoScene, openApp, openParentCenter,
  parentTab, saveUntil, test, swipeTouch, waitForSceneCameraSettled,
} from '../helpers';
import { testWithClock } from '../clock/fixture';
import { openScene, wearStarterBackpack } from '../domains/fixture';
import { buyMarketItems, dismissRouteSticker, expectMarketStations, focusMarketSku, panMarketTo, takeMarketItems, tapMarketGround, tapMarketStation, waitClearSkuPoint } from '../domains/shopping';

const stage = '.market-2d-svg';
const status = '[data-scene-status-slot]';
const sku = (id: string) => `[data-market-sku="${id}"]`;
const station = (id: string) => `[data-market-station="${id}"]`;
const fixedTime = new Date('2026-12-21T02:07:00.000Z');
const arrivals = { timeout: scaledTimeout('ACTOR_ARRIVED') };

async function camera(page: Page) {
  return page.locator(stage).evaluate((svg: SVGSVGElement) => {
    const v = svg.viewBox.baseVal;
    return { x: v.x, y: v.y, w: v.width, h: v.height };
  });
}

// 取景前后顾客都会真实拿货：货架库存须在容量范围内，且画出的库存图元数与当帧权威库存属性一致。
async function expectStockArtMatches(page: Page) {
  const stock = await page.locator(sku('apple')).evaluate(el => ({
    count: Number(el.getAttribute('data-stock')), copies: el.querySelectorAll('[data-market-stock-copy]').length,
  }));
  expect(stock.count).toBeGreaterThanOrEqual(0);
  expect(stock.count).toBeLessThanOrEqual(10);
  expect(stock.copies).toBe(stock.count);
}

test('65 号横版超市 S1–S5 实拍和设施验证 @supermarket', async ({ page, browser }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 175_000));
  await page.clock.setFixedTime(fixedTime);
  await openScene(page);
  expect(page.viewportSize()).toEqual({ width: 1180, height: 820 });
  await waitForSceneCameraSettled(page, '.room-canvas', 'viewBox');
  await page.screenshot({ path: info.outputPath('home-reference.png'), scale: 'css' });
  await gotoScene(page, 'supermarket');
  await dismissRouteSticker(page);
  await expectMarketStations(page);
  await expect(page.locator('[data-market-sku]')).toHaveCount(29);

  await expectStockArtMatches(page);

  const screenshots: { file: string; view: Awaited<ReturnType<typeof camera>> }[] = [];
  const shot = async (name: string) => {
    await waitForSceneCameraSettled(page, stage, 'viewBox');
    const view = await camera(page);
    expect(view.h).toBe(360);
    expect(view.y).toBeGreaterThanOrEqual(0);
    expect(view.y).toBeLessThanOrEqual(180);
    await page.screenshot({ path: info.outputPath(name + '.png'), scale: 'css' });
    screenshots.push({ file: name + '.png', view });
    await writeFile(info.outputPath('camera-evidence.json'), JSON.stringify({
      browser: browser.version(), viewport: page.viewportSize(), time: fixedTime, screenshots,
    }, null, 2));
  };

  const fixtureShot = async (name: string, id: keyof typeof MARKET_STATION_LAYOUT, y = 180) => {
    await panMarketTo(page, MARKET_STATION_LAYOUT[id].at.x, y);
    await expect(page.locator(station(id))).toBeInViewport({ ratio: 0.75 });
    await shot(name);
  };
  const closedRooms = () => Promise.all([
    expect(page.locator(station('warehouse_rack'))).toBeHidden(),
    expect(page.locator(station('restroom_toilet_w1'))).toBeHidden(),
  ]);

  await shot('S1-entry');
  await tapMarketStation(page, 'cart_rack');
  await expect(page.locator(status)).toContainText(/Cart \(0\)|购物车\(0\)/, arrivals);
  await panMarketTo(page, 259, 270);
  await shot('S1-borrowed');

  const nav = page.locator('[data-zone-nav-target="market"]');
  const player = page.locator('.market-player');
  const before = await player.getAttribute('transform');
  await nav.tap();
  await waitForSceneCameraSettled(page, stage, 'viewBox');
  await expect(player).toHaveAttribute('transform', before!);
  for (const [name, id] of [
    ['west', 'fridge_meat'], ['middle', 'freezer_seafood'], ['east', 'fridge_dairy'],
  ] as const) {
    await fixtureShot('S2-' + name, id);
    expect((await camera(page)).y).toBeLessThanOrEqual(5.3);
  }

  await fixtureShot('S3-produce-middle-depth', 'stand_produce', 275);
  await fixtureShot('S3-produce-cabinet-tops', 'stand_produce', 255);
  await fixtureShot('S3-produce-full', 'stand_produce', 360);

  await fixtureShot('S4-checkout', 'checkout_counter');
  await closedRooms();
  await panMarketTo(page, 1532, 180);
  await expect(page.locator('[data-market-door="gate_warehouse"]')).toBeInViewport();
  await shot('S4-D1-closed');
  await fixtureShot('S4-exit', 'exit_door');
  await fixtureShot('S5-dining-and-D2', 'dining_table');
  await expect(page.locator('[data-market-door="gate_restroom_women"]')).toBeInViewport();
  await closedRooms();
  await fixtureShot('S5-table', 'dining_table', 222);
  await expectStockArtMatches(page);
  await expectHealthyPage(page);
});

test('65 号横版超市三种语言的触控和面板尺寸 @supermarket', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 160_000));
  await page.clock.setFixedTime(fixedTime);
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);

  for (const [mode, button, languages] of [
    ['en-zh', 'English + 中文', ['en', 'zh-CN']],
    ['zh-en', '中文 + English', ['zh-CN', 'en']],
    ['en', 'English only', ['en']],
  ] as const) {
    if (mode !== 'en-zh') {
      await openParentCenter(page);
      await parentTab(page, /设置/);
      await page.getByRole('button', { name: button, exact: true }).tap();
      await saveUntil(page, save => save.settings?.languageMode === mode);
      await gotoScene(page, 'supermarket');
      await dismissRouteSticker(page);
    }
    await tapMarketStation(page, 'cart_rack');
    await expect(page.locator(status)).toContainText(/Cart \(0\)|购物车\(0\)/, arrivals);
    await panMarketTo(page, MARKET_STATION_LAYOUT.stand_produce.at.x, 360);
    await page.locator(sku('apple')).tap();
    const action = page.locator('[data-oam-action="add_cart"]');
    await expect(action).toBeVisible(arrivals);
    const segments = page.locator('.object-action-menu .oam-title-text > .bilingual-label > [lang]');
    expect(await segments.evaluateAll(nodes => nodes.map(node => node.getAttribute('lang')))).toEqual(languages);
    await expectTouchTargets(page, 48, mode);
    await expectHealthyPage(page);
    await page.keyboard.press('Escape');
  }
});

test('65 号同一果蔬柜前后遮挡与最边商品触控 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 130_000));
  await page.clock.install({ time: fixedTime });
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);
  await tapMarketStation(page, 'cart_rack');
  await expect(page.locator(status)).toContainText(/Cart \(0\)|购物车\(0\)/, arrivals);

  const rack = MARKET_STATION_LAYOUT.stand_produce;
  const nextRack = MARKET_STATION_LAYOUT.shelf_grocery;
  const actor = page.locator('.market-player');
  const read = () => actor.evaluate((node: SVGGElement) => {
    const fixture = node.ownerSVGElement!.querySelector('[data-market-station="stand_produce"]')!;
    const foot = node.transform.baseVal.getItem(0).matrix;
    return { x: foot.e, y: foot.f, behind: Boolean(node.compareDocumentPosition(fixture) & Node.DOCUMENT_POSITION_FOLLOWING) };
  });
  const behindY = rack.at.y + rack.floor.y - 24;
  const left = rack.at.x - rack.width / 2 - 18;
  const right = (rack.at.x + rack.width / 2 + nextRack.at.x - nextRack.width / 2) / 2;
  await panMarketTo(page, rack.at.x, 358);
  const entry = MARKET_GATE_OPENINGS.gate_one_way_entry;
  await tapMarketGround(page, entry.after.x + 42, entry.after.y);
  // 地面点按（groundTapTo → moveTo 非严格到达）的公共契约是二维落在目标附近（有效容差 20u）；须同时等 x、y 到位再穿架。
  await expect.poll(async () => {
    const f = await read();
    return Math.hypot(f.x - (entry.after.x + 42), f.y - entry.after.y);
  }, arrivals).toBeLessThanOrEqual(20);
  await tapMarketGround(page, left, behindY);
  await expect.poll(async () => {
    const f = await read();
    return Math.hypot(f.x - left, f.y - behindY);
  }, arrivals).toBeLessThanOrEqual(20);

  // Freeze a real frame while crossing the upper aisle. All movement comes from touch and the live scene.
  const pauseAt = await page.evaluate(() => Date.now() + 120);
  await page.clock.pauseAt(pauseAt);
  let behind;
  try {
    await tapMarketGround(page, right, behindY);
    await expect.poll(async () => {
      await page.clock.runFor(75);
      const frame = await read();
      return frame.x >= rack.at.x - 24 && frame.x <= rack.at.x + 30;
    }, { timeout: scaledTimeout('UI_READY'), intervals: [30] }).toBe(true);
    behind = await read();
    expect(behind.behind).toBe(true);
    expect(Math.abs(behind.y - behindY)).toBeLessThanOrEqual(16);
    await page.screenshot({ path: info.outputPath('produce-behind.png'), scale: 'css' });
  } finally {
    await page.clock.resume();
  }

  await expect.poll(async () => Math.abs((await read()).x - right), arrivals).toBeLessThanOrEqual(10);
  await tapMarketGround(page, rack.at.x, rack.stand.y);
  await expect.poll(async () => Math.abs((await read()).y - rack.stand.y), arrivals).toBeLessThanOrEqual(10);
  const front = await read();
  expect(front.behind).toBe(false);
  await page.screenshot({ path: info.outputPath('produce-front.png'), scale: 'css' });

  const item = page.locator(sku('apple'));
  const hit = item.locator('rect').first();
  const labelTap = await hit.evaluate((node: SVGRectElement) => {
    const b = node.getBoundingClientRect();
    const x = b.left + 4;
    const y = b.top + b.height / 2;
    return { x, y, target: document.elementFromPoint(x, y)?.closest('[data-market-sku]')?.getAttribute('data-market-sku') };
  });
  expect(labelTap.target).toBe('apple');
  await page.touchscreen.tap(labelTap.x, labelTap.y);
  const menu = page.locator('[data-oam-action="add_cart"]');
  await expect(menu).toBeVisible(arrivals);
  const edge = MARKET_SKU_SLOT_MAP.get('apple')!;
  const approach = await read();
  expect(Math.hypot(approach.x - edge.standX, approach.y - edge.standY)).toBeLessThanOrEqual(6);
  await page.screenshot({ path: info.outputPath('produce-edge-item.png'), scale: 'css' });
  await writeFile(info.outputPath('produce-occlusion.json'), JSON.stringify({ behind, front, labelTap, approach }, null, 2));
});

testWithClock('20:56')('69 号苹果起滑，取消与错投不扣货，短按和长按入本车各一件 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 100_000));
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);
  await tapMarketStation(page, 'cart_rack');
  await expect(page.locator(status)).toContainText(/Cart \(0\)|购物车\(0\)/, arrivals);
  // A new visitor in the last five open minutes takes the short grocery route.
  // Keep the real clerk, carts and stock live while measuring the first produce bin.
  const apple = page.locator(sku('apple'));
  await expect(apple).toHaveAttribute('data-stock', '10');
  await focusMarketSku(page, apple);
  const preview = page.locator('[data-item-preview]');
  const motion = page.locator('[data-motion-item]');
  // 营业中的货架库存会因其他顾客真实购买而减少（本顾客入车件数只由车里的状态与图元数精确核对）。
  // 这里守住「取消/错投不扣货（本车 0 件）、短按/长按入本车各一件（本车 1/2 件）」以及玩家操作不产生凭空货架库存。
  const assertQuantity = async (count: number) => {
    const stock = Number(await apple.getAttribute('data-stock'));
    expect(stock).toBeGreaterThanOrEqual(0);
    expect(stock).toBeLessThanOrEqual(10);
    await expect(page.locator(status)).toContainText(new RegExp(`(?:Cart |购物车)\\(${count}\\)`));
    await expect(preview).toHaveCount(0);
    await expect(motion).toHaveCount(0);
    await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
    await expect(page.locator('.market-player [data-cart-product="apple"]:visible')).toHaveCount(count);
  };
  const start = await camera(page);
  for (const dx of [-120, 120]) {
    const point = await waitClearSkuPoint(page, 'apple');
    await swipeTouch(page, point, { x: point.x + dx, y: point.y });
    await waitForSceneCameraSettled(page, stage, 'viewBox');
    const projected = (start.x - (await camera(page)).x) * 1180 / start.w;
    expect(Math.abs(projected - (dx < 0 ? -120 : 0))).toBeLessThanOrEqual(1);
    await assertQuantity(0);
  }
  const held = await waitClearSkuPoint(page, 'apple');
  await swipeTouch(page, held, held, 0, { afterPress: async () => { await expect(preview).toBeVisible(); } });
  await expect(page.locator('[data-oam-action="add_cart"]')).toBeVisible(arrivals);
  await page.keyboard.press('Escape');
  await assertQuantity(0);
  const pose = await camera(page);
  for (const action of ['cancel', 'miss', 'drop'] as const) {
    if (action === 'drop') {
      await takeMarketItems(page, 'apple');
      await assertQuantity(1);
      await page.screenshot({ path: info.outputPath('one-apple.png'), scale: 'css' });
    }
    const cargo = page.locator('.market-player [data-item-drop]:visible');
    const box = await cargo.boundingBox();
    expect(box).toBeTruthy();
    expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(48);
    const basket = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
    const point = await waitClearSkuPoint(page, 'apple');
    await swipeTouch(page, point, action === 'miss' ? { x: point.x + 145, y: point.y } : basket, 10, {
      cancel: action === 'cancel',
      afterPress: async () => {
        await expect(preview).toBeVisible();
        // 起滑预览尚未提交入车：前两项本车仍为 0 件，第三项（此前已短按入车 1 件）本车仍为 1 件。
        await expect(page.locator(status)).toContainText(new RegExp(`(?:Cart |购物车)\\(${action === 'drop' ? 1 : 0}\\)`));
      },
      beforeRelease: async () => {
        if (action !== 'drop') return;
        // 与公共 hitsDropSurface 同一命中口径：车斗投放面在命中栈里可达，不被弹窗等遮挡；压在车斗前的同伴身体不拦截投放。
        expect(await page.evaluate(({ x, y }) => {
          const player = document.querySelector('.market-player');
          for (const el of document.elementsFromPoint(x, y)) {
            const drop = el.closest('[data-item-drop]');
            if (drop) return Boolean(player?.contains(drop));
            if (!player?.contains(el) && (el.closest('[data-entity]') || el.closest('[data-npc-id]'))) continue;
            return false;
          }
          return false;
        }, basket)).toBe(true);
        await page.screenshot({ path: info.outputPath('held-over-basket.png'), scale: 'css' });
      },
    });
    await assertQuantity(action === 'drop' ? 2 : 0);
    expect(await camera(page)).toEqual(pose);
  }
  await page.screenshot({ path: info.outputPath('two-apples.png'), scale: 'css' });
  await expectHealthyPage(page);
});

const clockTest = testWithClock('11:43');

clockTest('65 号真实付款后取空前排商品并显示缺货 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 210_000));
  // 11:43 是日程表上 Sam 在休息（11:40–12:00）、Leo 在收银台的时段，补货员不会来把前排补回去。
  // 隔离测试服务和浏览器用同一个时钟。
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await goHomeZone(page, 'entryway');
  await wearStarterBackpack(page);
  await gotoScene(page, 'supermarket');
  // Paying for five frees the cart's per-item limit so the remaining five can be taken.
  // Visitors take from the front of this display first. Use a different bin so
  // their purchases can continue while this test measures the same five units.
  await buyMarketItems(page, [['tomato', 5]], async () => {
    await page.screenshot({ path: info.outputPath('S4-arrived-before-pay.png'), scale: 'css' });
  });
  await closeAllDialogs(page);
  const item = page.locator(sku('tomato'));
  await expect(item).toHaveAttribute('data-stock', '5');
  await takeMarketItems(page, 'tomato', 4);
  const add = page.locator('[data-oam-action="add_cart"]');
  await expect(item).toHaveAttribute('data-stock', '1');
  await expect(item.locator('[data-market-stock-copy]')).toHaveCount(1);
  await expect(page.locator('[data-motion-item]')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('S3-produce-one-left.png'), scale: 'css' });
  await item.tap();
  const qty = page.locator('[data-oam-qty]');
  await expect(qty).toHaveAttribute('data-oam-qty', '1', arrivals);
  await expect(add).toBeEnabled();
  await add.tap();
  await expect(item).toHaveAttribute('data-stock', '0');
  await expect(item.locator('[data-market-stock-copy]')).toHaveCount(0);
  await expect(item.locator('[data-market-stock-ghost]')).toHaveCount(1);
  await expect(page.locator('[data-motion-item]')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('S3-produce-out-of-stock.png'), scale: 'css' });
  await expectHealthyPage(page);
});
