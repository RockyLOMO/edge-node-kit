import { readFile, writeFile } from 'node:fs/promises';
import { MARKET_STATIONS, MARKET_SKU_SLOT_MAP } from '../../../src/core/scene/supermarket/marketCatalog';
import { MARKET_EXTENTS, MARKET_GATE_OPENINGS } from '../../../src/core/scene/supermarket/marketLayout';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { expect, readEconomy, test, waitForSceneCameraSettled } from '../helpers';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { dismissRouteSticker, focusMarketSku, focusMarketStation, goMarketZone, leaveSupermarket, openMarketCounterMenu, openMarketSkuMenu, panMarketTo, takeMarketItems, tapMarketStation } from '../domains/shopping';

const clockTest = testWithClock('10:07');

clockTest('65 号真实触摸先选水再选苹果，取消支付后退空车走正规出口 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);

  const assets = async () => {
    const { serverRevision: _revision, serverTimeMs: _time, ...ledgerAndInventory } = await readEconomy(page);
    return ledgerAndInventory;
  };
  const initial = await assets();
  const status = page.locator('[data-scene-status-slot="true"]');
  const action = (id: string) => page.locator(`[data-oam-action="${id}"]`);
  const station = (id: string) => page.locator(`[data-market-station="${id}"]`);
  const sku = (id: string) => page.locator(`[data-market-sku="${id}"]`);
  const shot = (name: string) => page.screenshot({ path: info.outputPath(name + '.png') });
  const statusCount = (count: number) => expect(status).toContainText(new RegExp(`(?:Cart |购物车)\\(${count}\\)`));

  await shot('01-empty-handed');
  await station('cart_rack').tap();
  await statusCount(0);
  await shot('02-borrowed-cart');

  await takeMarketItems(page, 'bottled_water');
  await statusCount(1);
  await takeMarketItems(page, 'apple');
  await statusCount(2);
  await shot('03-two-products');

  await openMarketCounterMenu(page);
  await action('leo_checkout').tap();
  await expect(page.locator('[data-pack-confirm=true]')).toBeVisible();
  await shot('04-packing');
  await page.keyboard.press('Escape');
  await statusCount(2);
  expect((await readEconomy(page)).coins).toBe(initial.coins);

  await (await openMarketSkuMenu(page, 'bottled_water')).menu.locator('[data-oam-action="return_shelf"]').tap();
  await statusCount(1);
  await (await openMarketSkuMenu(page, 'apple')).menu.locator('[data-oam-action="return_shelf"]').tap();
  await statusCount(0);
  await expect(sku('apple')).toHaveAttribute('data-stock', '10');
  await expect(sku('bottled_water')).toHaveAttribute('data-stock', '10');
  // 借车本身就是一笔购物业务（43 号 §11.5：服务端 shop_operations 里记一笔 shopping，结账或离店才结束）。这里要钉的是
  // 「退完货，账本和持有物跟来的时候一样」，不是「手上什么业务都没有」：只留着借车那一笔，多一笔、少一笔都不行；
  // 离店以后它也结束，最后一行再要求完全一样
  const { activeTasks: _openedAtEntry, ...atEntry } = initial;
  const { activeTasks: stillOpen, ...afterReturn } = await assets();
  expect(afterReturn).toEqual(atEntry);
  expect((stillOpen ?? []).map((task) => `${task.source}:${task.serviceId}`)).toEqual(['shop_operations:shopping']);
  await waitForSceneCameraSettled(page, '.market-2d-svg', 'viewBox');
  await shot('05-returned-products');
  await openMarketCounterMenu(page);
  await action('leo_empty_pass').tap();
  await expect(status).toContainText(/No-Purchase Exit|空车放行/);
  await focusMarketStation(page, 'cart_return', 360);
  await station('cart_return').tap();
  await expect(page.locator('.market-player .prop-cart-side, .market-player .prop-cart-up, .market-player .prop-cart-down')).toHaveCount(0);
  await leaveSupermarket(page);
  expect(await assets()).toEqual(initial);
});

test('65 号 B1–B6 同条件超市画面取样 @supermarket', async ({ page, browser }, info) => {
  // D1 员工仓库门 / D2 厕所门营业中会被店员和顾客真实推开；关门与遮挡断言不放宽，只给安静关窗等待与重拍留足总预算。
  test.setTimeout(scaledTimeout('TEST_TOTAL', 220_000));
  await page.clock.setFixedTime(new Date('2026-12-21T02:07:00.000Z'));
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);
  const stage = '.market-2d-svg';
  const status = page.locator('[data-scene-status-slot="true"]');
  const station = (id: string) => page.locator(`[data-market-station="${id}"]`);
  const sku = (id: string) => page.locator(`[data-market-sku="${id}"]`);
  const userAction = (id: string) => page.locator(`[data-oam-action="${id}"]`);
  const viewport = page.viewportSize();
  expect(viewport).toEqual({ width: 1180, height: 820 });
  const shots: unknown[] = [];
  const mustVerify = process.env.XW65_VISUAL_BASELINE !== '1';
  const failures: string[] = [];
  const navEvents: unknown[] = [];
  await page.locator(stage).evaluate((svg: SVGSVGElement) => {
    const recorded: { event: string; item: string | null; ms: number }[] = [];
    const push = (event: string, item: string | null) => {
      if (recorded.length < 160) recorded.push({ event, item, ms: performance.now() });
    };
    const tracks = '[data-motion-item], [data-cart-product]';
    const changed = (node: Node, kind: 'add' | 'remove') => {
      if (!(node instanceof Element)) return;
      const elements = [...node.querySelectorAll(tracks)];
      if (node.matches(tracks)) elements.unshift(node);
      for (const item of elements) {
        const flight = item.getAttribute('data-motion-item');
        const cargo = item.getAttribute('data-cart-product');
        if (flight) push(`flight-${kind}`, flight);
        if (cargo && kind === 'add' && item.getBoundingClientRect().width > 0) push('visible-cargo', cargo);
      }
    };
    const observer = new MutationObserver(changes => {
      for (const change of changes) {
        if (change.type === 'attributes' && change.target instanceof Element) {
          push(change.target.hasAttribute('data-market-pressed') ? 'press-start' : 'press-end',
            change.target.getAttribute('data-market-sku') ?? change.target.getAttribute('data-market-station'));
        } else {
          for (const node of change.addedNodes) changed(node, 'add');
          for (const node of change.removedNodes) changed(node, 'remove');
        }
      }
    });
    observer.observe(svg, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-market-pressed'] });
    const probe = { observer, recorded, reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches };
    const windowWithProbe = window as typeof window & { marketMotionProbe?: typeof probe };
    windowWithProbe.marketMotionProbe = probe;
  });
  const requireMatchedCenters = process.env.XW65_REQUIRE_MATCHED_CENTERS === '1';
  const representative = new Set(['B1-entrance-empty', 'B2-produce-full', 'B3-cold-label',
    'B4-checkout-barrier', 'B5-stockroom-boundary', 'B6-dining-table', 'B6-restroom-boundary']);
  const operations: { label: string; ok: boolean; reason?: string }[] = [];
  const subset = process.env.XW65_CAPTURE_ONLY?.split('|') ?? [];
  const selected = (label: string) => subset.length === 0 || subset.includes(label);
  const baselineFile = process.env.XW65_BASELINE_CONDITIONS;
  const baseline = baselineFile ? (JSON.parse(await readFile(baselineFile, 'utf8')) as {
    shots: { file: string; view: number[]; center: number[] }[];
  }).shots : [];
  const run = async (label: string, action: () => Promise<void>) => {
    if (!selected(label)) return;
    try { await action(); operations.push({ label, ok: true }); }
    catch (error) { operations.push({ label, ok: false, reason: String(error).slice(0, 500) }); }
  };
  const pointOf = (selector: string) => page.locator(selector).evaluate((node: SVGGraphicsElement) => {
    const svg = node.closest<SVGSVGElement>('.market-2d-svg')!;
    const world = svg.getScreenCTM()!.inverse().multiply(node.getScreenCTM()!);
    const bounds = node.getBBox();
    const center = new DOMPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2).matrixTransform(world);
    return { x: center.x, y: center.y };
  });
  const camera = () => page.locator(stage).evaluate((svg: SVGSVGElement) => {
    const view = svg.viewBox.baseVal;
    return { x: view.x + view.width / 2, y: view.y + view.height / 2, w: view.width, h: view.height };
  });
  const seek = async (x: number, y: number) => {
    try { await panMarketTo(page, x, y); } catch (first) {
      const frame = await camera();
      const clampedX = Math.max(frame.w / 2, Math.min(MARKET_EXTENTS.width - frame.w / 2, x));
      const clampedY = Math.max(frame.h / 2, Math.min(MARKET_EXTENTS.height - frame.h / 2, y));
      if (Math.hypot(frame.x - clampedX, frame.y - clampedY) <= 6) return;
      // Overshoot deliberately with a real swipe to clear the gesture recognizer's small-motion threshold.
      try {
        await panMarketTo(page, x > MARKET_EXTENTS.width / 2 ? x - 48 : x + 48, y > MARKET_EXTENTS.height / 2 ? y - 48 : y + 48);
        await panMarketTo(page, x, y);
      } catch {
        const last = await camera();
        if (Math.hypot(last.x - clampedX, last.y - clampedY) > 6) throw first;
      }
    }
  };
  const focus = async (target: string, ox = 0, oy = 0) => {
    const point = await pointOf(target);
    await seek(point.x + ox, point.y + oy);
  };
  const shot = async (file: string, target?: string): Promise<void> => {
    await waitForSceneCameraSettled(page, stage, 'viewBox');
    const state = await page.locator(stage).evaluate((svg: SVGSVGElement, target) => {
      const box = (node: Element) => {
        const r = node.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      };
      const vb = svg.viewBox.baseVal;
      const targetNode = target ? svg.querySelector(target) : null;
      const water = svg.querySelector('[data-market-sku="bottled_water"]');
      const value = water && [...water.querySelectorAll('text')].find(node => /[★☆]\s*\d+/.test(node.textContent ?? ''));
      const price = value ? box(value) : null;
      const nav = [...document.querySelectorAll('[data-zone-nav-target]')].flatMap(node => {
        const r = box(node);
        return r.w && r.h ? [{ zone: node.getAttribute('data-zone-nav-target'), ...r }] : [];
      });
      const navOnPrice = price && nav.filter(r => price.w > 0 && price.h > 0 &&
        r.x < price.x + price.w && r.x + r.w > price.x && r.y < price.y + price.h && r.y + r.h > price.y);
      const ids = new Map<string, number>();
      for (const node of svg.querySelectorAll('[id]')) ids.set(node.id, (ids.get(node.id) ?? 0) + 1);
      const position = (selector: string) => svg.querySelector(selector)?.getAttribute('transform');
      const d1 = svg.querySelector('[data-sliding-door="gate_warehouse"]');
      const d2 = svg.querySelector('[data-sliding-door="gate_restroom_women"]');
      const toilet = svg.querySelector('[data-market-station="restroom_toilet_w1"]');
      const stockRoom = [...svg.querySelectorAll('[data-market-enclosed="warehouse"]')];
      const cartContents = [...svg.querySelectorAll('[data-entity="player"] [data-shopping-cart] [data-cart-product]')].filter(node => {
        const r = box(node);
        return r.w > 0 && r.h > 0 && getComputedStyle(node).visibility === 'visible';
      }).map(node => node.getAttribute('data-cart-product'));
      return {
        view: [vb.x, vb.y, vb.width, vb.height], center: [vb.x + vb.width / 2, vb.y + vb.height / 2],
        target: targetNode ? box(targetNode) : null,
        player: position('.market-player'), leo: position('[data-npc-id="leo"]'),
        cart: document.querySelector('[data-scene-status-slot]')?.textContent?.trim(),
        items: svg.querySelectorAll('[data-market-sku]').length,
        stations: svg.querySelectorAll('[data-market-station]').length,
        duplicates: [...ids].filter(([, count]) => count > 1).map(([id]) => id),
        price, nav, navOnPrice,
        waterStock: water?.getAttribute('data-stock'),
        appleStock: svg.querySelector('[data-market-sku="apple"]')?.getAttribute('data-stock'),
        d1: d1 ? { open: d1.getAttribute('data-door-open'), bounds: box(d1) } : null,
        d2: d2 ? { open: d2.getAttribute('data-door-open'), bounds: box(d2) } : null,
        restroomVisibility: toilet && getComputedStyle(toilet).visibility,
        warehouseVisibility: stockRoom.map(node => getComputedStyle(node).visibility),
        cartContents,
      };
    }, target ?? null);
    const path = info.outputPath(file + '.png');
    await page.screenshot({ path });
    shots.push({ file, path, ...state });
    if (!mustVerify) return;
    if (state.items !== MARKET_SKU_SLOT_MAP.size || state.stations !== MARKET_STATIONS.length) {
      failures.push(`${file} expected ${MARKET_SKU_SLOT_MAP.size} SKU and ${MARKET_STATIONS.length} stations, got ${state.items} and ${state.stations}`);
    }
    if (state.duplicates.length) failures.push(`${file} duplicate SVG IDs ${state.duplicates.join(', ')}`);
    if (file === 'B3-native-drinks' || file === 'B3-cold-label') {
      const price = state.price;
      if (!price || price.w <= 0 || price.h <= 0 || price.x < 0 || price.y < 0 ||
          price.x + price.w > 1180 || price.y + price.h > 820) failures.push(`${file} bottle price outside visible frame`);
      if (state.navOnPrice?.length) failures.push(`${file} navigation intersects bottle price ${JSON.stringify(state.navOnPrice)}`);
    }
    if (file === 'B5-stockroom-boundary' && (state.d1?.open !== '0' || !state.warehouseVisibility.length ||
        state.warehouseVisibility.some(value => value !== 'hidden'))) failures.push(`${file} closed D1 must conceal the warehouse`);
    if (file === 'B6-restroom-boundary' && (state.d2?.open !== '0' || state.restroomVisibility !== 'hidden')) {
      failures.push(`${file} closed D2 must conceal the toilet`);
    }
    if (file === 'B7-cart-loaded' && (!state.cartContents.includes('apple') || !state.cartContents.includes('bottled_water'))) {
      failures.push(`${file} the actual loaded cart does not display both SKU`);
    }
    if (representative.has(file)) {
      const old = baseline.find(item => item.file === file);
      const offset = old && Math.hypot(old.center[0] - state.center[0], old.center[1] - state.center[1]);
      if (old && (requireMatchedCenters || Math.abs(old.view[2] - state.view[2]) > 1 || (offset ?? 0) > 12)) {
        const [x, y] = old.center;
        try {
          await seek(x, y);
          await shot(file + '-same-world', target);
          const frame = await camera();
          const drift = Math.hypot(frame.x - x, frame.y - y);
          if (requireMatchedCenters && drift > 6) failures.push(`${file} legacy world center differs by ${drift.toFixed(2)} u`);
          if (file === 'B1-entrance-empty') await seek(state.center[0], state.center[1]);
        } catch (error) {
          operations.push({ label: file + ' same-world supplement', ok: false, reason: String(error).slice(0, 500) });
          if (requireMatchedCenters) failures.push(`${file} lacked a matched-world capture`);
        }
      }
    }
  };
  /**
   * 营业中店员/顾客会真实推开 D1/D2；「门关紧（data-door-open='0'）且门内区域 hidden」断言不变。
   * 取景前先等门连续关稳 1.2s 的真实窗口（避免门刚从 0 起开的几帧），再核对 shot 本次采到的门开度与遮挡状态；
   * 截图期间门被重新推开则回滚本次临时记录重拍，最后一次仍失败保留记录并抛错，绝不静默放行。
   */
  const captureClosedDoorBoundary = async (
    file: 'B5-stockroom-boundary' | 'B6-restroom-boundary',
    doorId: 'gate_warehouse' | 'gate_restroom_women',
  ): Promise<void> => {
    const door = page.locator(`[data-market-door="${doorId}"]`);
    const fallbackTarget = file === 'B5-stockroom-boundary' ? '[data-market-station="warehouse_rack"]' : '[data-market-station="restroom_toilet_w1"]';
    if (!(await door.count())) {
      await panMarketTo(page, MARKET_GATE_OPENINGS[doorId].before.x, 180);
      await shot(file, fallbackTarget);
      return;
    }
    const panel = door.locator('[data-sliding-door]');
    const target = `[data-market-door="${doorId}"]`;
    const probeKey = '__xwClosedDoorWatch';
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (file === 'B6-restroom-boundary') {
          try { await seek(MARKET_GATE_OPENINGS[doorId].before.x, 180); } catch { await expect(panel).toBeInViewport({ ratio: 0.9 }); }
          await expect(panel).toBeInViewport({ ratio: 0.9 });
        } else {
          await focus(`[data-market-door="${doorId}"]`, 55, 0);
        }
        await panel.evaluate((el, key) => {
          const w = window as unknown as Record<string, { stop: () => void; closedSince: () => number } | undefined>;
          w[key]?.stop();
          let closedSince = el.getAttribute('data-door-open') === '0' ? performance.now() : Number.POSITIVE_INFINITY;
          const observer = new MutationObserver(() => {
            if (el.getAttribute('data-door-open') !== '0') closedSince = Number.POSITIVE_INFINITY;
            else if (closedSince === Number.POSITIVE_INFINITY) closedSince = performance.now();
          });
          observer.observe(el, { attributes: true, attributeFilter: ['data-door-open'] });
          w[key] = { stop: () => observer.disconnect(), closedSince: () => closedSince };
        }, probeKey);
        let settled = true;
        try {
          await expect.poll(async () => panel.evaluate((el, key) => {
            const w = window as unknown as Record<string, { closedSince: () => number } | undefined>;
            const probe = w[key];
            return probe !== undefined && el.getAttribute('data-door-open') === '0' && performance.now() - probe.closedSince() >= 1_200;
          }, probeKey), { timeout: scaledTimeout('ACTOR_ARRIVED', 20_000) }).toBe(true);
        } catch { settled = false; }
        const shotsBefore = shots.length;
        const failuresBefore = failures.length;
        await shot(file, target);
        const capturedOk = failures.length === failuresBefore;
        if (settled && capturedOk) return;
        const lastOpen = await panel.getAttribute('data-door-open');
        if (attempt < 2) {
          shots.length = shotsBefore;
          failures.length = failuresBefore;
          continue;
        }
        throw new Error(`${file} closed-door capture failed after 3 windows (settled=${settled}, doorOpen=${lastOpen}, capturedOpen=${file === 'B5-stockroom-boundary' ? (shots.at(-1) as { d1?: { open: string } | null })?.d1?.open : (shots.at(-1) as { d2?: { open: string } | null })?.d2?.open})`);
      }
    } finally {
      await panel.evaluate((_el, key) => {
        const w = window as unknown as Record<string, { stop: () => void } | undefined>;
        w[key]?.stop();
        delete w[key];
      }, probeKey).catch(() => undefined);
    }
  };
  try {
    if (selected('B1 borrow cart')) await shot('B1-entrance-empty', '[data-market-station="cart_rack"]');
    await run('B1 borrow cart', async () => {
      await station('cart_rack').tap();
      await expect(status).toContainText(/Cart \(0\)|购物车\(0\)/, { timeout: 16_000 });
      await shot('B1-entrance-borrowed', '[data-market-station="cart_rack"]');
    });
    await run('B2 full produce', async () => {
      await focus('[data-market-sku="apple"]', 100, 5);
      await expect(sku('apple')).toBeInViewport();
      await shot('B2-produce-full', '[data-market-sku="apple"]');
    });
    await run('B2 grocery bread rack supplemental', async () => {
      await focus('[data-market-station="shelf_grocery"]', 0, 5);
      await shot('B2-grocery-bread-rack', '[data-market-station="shelf_grocery"]');
    });
    await run('B3 native fresh navigation', async () => {
      await goMarketZone(page, 'entrance');
      const nav = page.locator('[data-zone-nav-target="market"]');
      await expect(nav).toBeVisible({ timeout: 5000 });
      const before = await camera();
      const events = await nav.evaluate(async element => {
        const buffer: { type: string; trusted: boolean; zone: string | null }[] = [];
        const controller = new AbortController();
        const capture = (event: Event) => buffer.push({
          type: event.type, trusted: event.isTrusted,
          zone: (event.target as Element)?.closest('[data-zone-nav-target]')?.getAttribute('data-zone-nav-target') ?? null,
        });
        for (const type of ['pointerdown', 'pointerup', 'click']) document.addEventListener(type, capture, {
          capture: true, passive: true, signal: controller.signal,
        });
        const record = { buffer, controller };
        const windowWithProbe = window as typeof window & { marketNavProbe?: typeof record };
        windowWithProbe.marketNavProbe = record;
        return element.getAttribute('data-zone-nav-target');
      });
      await nav.tap();
      await waitForSceneCameraSettled(page, stage, 'viewBox');
      navEvents.push({ target: events, events: await page.evaluate(() => {
        const windowWithProbe = window as typeof window & { marketNavProbe?: { buffer: unknown[]; controller: AbortController } };
        const probe = windowWithProbe.marketNavProbe;
        probe?.controller.abort();
        delete windowWithProbe.marketNavProbe;
        return probe?.buffer ?? [];
      }) });
      const after = await camera();
      const moved = Math.hypot(after.x - before.x, after.y - before.y) > 12;
      operations.push({
        label: 'B3 first fresh arrow moves the camera', ok: moved,
        ...(moved ? {} : { reason: `World center stayed ${after.x},${after.y} after the arrow tap` }),
      });
      await shot('B3-cold-native', '[data-market-station="freezer_seafood"]');
      await focusMarketSku(page, sku('bottled_water'));
      await expect(sku('bottled_water')).toBeInViewport();
      await shot('B3-native-drinks', '[data-market-sku="bottled_water"]');
    });
    await run('B3 centered drink label', async () => {
      await focus('[data-market-sku="bottled_water"]', -60, 28);
      await expect(sku('bottled_water')).toBeInViewport();
      await shot('B3-cold-label', '[data-market-sku="bottled_water"]');
    });
    await run('B3 meat and seafood supplemental', async () => {
      const meat = '[data-market-station="fridge_meat"]';
      const seafood = await station('fridge_seafood').count() ? '[data-market-station="fridge_seafood"]' : '[data-market-station="freezer_seafood"]';
      try { await focus(meat, 0, 10); } catch { await expect(page.locator(meat)).toBeInViewport({ ratio: 0.8 }); }
      await shot('B3-meat', meat);
      try { await focus(seafood, 0, 10); } catch { await expect(page.locator(seafood)).toBeInViewport({ ratio: 0.8 }); }
      await shot('B3-seafood', seafood);
    });
    await run('B4 checkout and barrier', async () => {
      await focus('[data-market-station="checkout_counter"]', 58, 25);
      await expect(station('checkout_counter')).toBeInViewport();
      await shot('B4-checkout-barrier', '[data-market-station="checkout_counter"]');
    });
    await run('B5 warehouse boundary', () => captureClosedDoorBoundary('B5-stockroom-boundary', 'gate_warehouse'));
    await run('B6 dining table', async () => {
      await focus('[data-market-station="dining_table"]', 12, 36);
      await expect(station('dining_table')).toBeInViewport();
      await shot('B6-dining-table', '[data-market-station="dining_table"]');
    });
    await run('B6 restroom boundary', () => captureClosedDoorBoundary('B6-restroom-boundary', 'gate_restroom_women'));
    await run('B7 first product', async () => {
      await focus('[data-market-sku="apple"]', 100, 5);
      const { menu } = await openMarketSkuMenu(page, 'apple', { keepCamera: true });
      await menu.locator('[data-oam-action="add_cart"]').tap({ timeout: 6000 });
      await expect(status).toContainText(/Cart \(1\)|购物车\(1\)/, { timeout: 6000 });
    });
    await run('B3 drink menu supplemental', async () => {
      await focus('[data-market-sku="bottled_water"]', -60, 28);
      const { menu } = await openMarketSkuMenu(page, 'bottled_water', { keepCamera: true });
      const add = menu.locator('[data-oam-action="add_cart"]');
      await expect(add).toBeVisible();
      await shot('B3-cold-menu', '[data-market-sku="bottled_water"]');
      await add.tap({ timeout: 6000 });
      await expect(status).toContainText(/Cart \(2\)|购物车\(2\)/, { timeout: 6000 });
    });
    await run('B7 loaded shopping cart', async () => {
      await expect(status).toContainText(/Cart \(2\)|购物车\(2\)/, { timeout: 6000 });
      await expect(page.locator(`${stage} [data-motion-item]`)).toHaveCount(0, { timeout: 8000 });
      await focus('.market-player', 20, -24);
      if (mustVerify && !(await page.locator('.market-player [data-cart-product="bottled_water"]:visible').count())) {
        await focus('[data-market-station="checkout_counter"]', 58, 25);
        await tapMarketStation(page, 'checkout_counter');
        await expect(userAction('leo_checkout')).toBeVisible({ timeout: 16_000 });
        await page.keyboard.press('Escape');
      }
      await expect(page.locator(`${stage} [data-motion-item]`)).toHaveCount(0, { timeout: 8000 });
      await shot('B7-cart-loaded', '.market-player');
    });
    await run('B4 loaded cart reaches checkout supplemental', async () => {
      await focus('[data-market-station="checkout_counter"]', 58, 25);
      await tapMarketStation(page, 'checkout_counter');
      await expect(userAction('leo_checkout')).toBeVisible({ timeout: 16_000 });
      await shot('B4-checkout-approach', '[data-market-station="checkout_counter"]');
      await page.keyboard.press('Escape');
    });
  } finally {
    const motionTrace = await page.evaluate(() => {
      const windowWithProbe = window as typeof window & {
        marketMotionProbe?: { observer: MutationObserver; recorded: unknown[]; reducedMotion: boolean };
      };
      const probe = windowWithProbe.marketMotionProbe;
      probe?.observer.disconnect();
      delete windowWithProbe.marketMotionProbe;
      return probe ? { events: probe.recorded, reducedMotion: probe.reducedMotion } : null;
    });
    await writeFile(info.outputPath('b1-b6-capture.json'), JSON.stringify({
      browser: browser.version(), viewport, time: '10:07', testId: info.testId, operations, shots, failures, navEvents, motionTrace,
    }, null, 2), 'utf8');
  }
  const required = ['B1 borrow cart', 'B2 full produce', 'B3 centered drink label', 'B4 checkout and barrier',
    'B5 warehouse boundary', 'B6 dining table', 'B6 restroom boundary'];
  if (mustVerify) required.push('B2 grocery bread rack supplemental', 'B3 native fresh navigation', 'B3 meat and seafood supplemental',
    'B3 drink menu supplemental', 'B7 first product', 'B7 loaded shopping cart');
  expect(operations.filter(value => selected(value.label) && required.includes(value.label) && !value.ok)).toEqual([]);
  if (mustVerify) expect(failures).toEqual([]);
  if (requireMatchedCenters) expect(operations.find(value => value.label === 'B3 first fresh arrow moves the camera')?.ok).toBe(true);
});
