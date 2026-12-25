import { writeFile } from 'node:fs/promises';
import { cpus, platform, release } from 'node:os';
import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { MARKET_STATION_LAYOUT } from '../../../src/core/scene/supermarket/marketLayout';
import { MARKET_SKU_SLOTS } from '../../../src/core/scene/supermarket/marketCatalog';
import { renderMarketSceneSVG } from '../../../src/renderers/supermarket/marketScene';
import { computeAvgFps, computeNearestRankPercentiles } from '../../../src/ui/scene/rendering/renderDiagnostics';
import { expect, expectHealthyPage, swipeTouch, waitForSceneCameraSettled } from '../helpers';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { clearMarketGround, dismissRouteSticker, panMarketTo, tapMarketStation, waitClearMarketPoint, waitClearSkuPoint } from '../domains/shopping';

const test = testWithClock('10:07');
test.use({ trace: 'off', screenshot: 'off', video: 'off' });
const stage = '.market-2d-svg';
const status = '[data-scene-status-slot]';
const arrivals = { timeout: scaledTimeout('ACTOR_ARRIVED') };

// Query graphics information outside the timed portion. Initializing the probe can stall a frame.
function graphicsAdapter(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl');
    const renderer = gl?.getExtension('WEBGL_debug_renderer_info');
    const name = gl && renderer ? String(gl.getParameter(renderer.UNMASKED_RENDERER_WEBGL)) : null;
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return name;
  });
}

function beginRoute(page: Page, gpu: string | null) {
  return page.evaluate(gpu => {
    const api = window.__xiaowangRenderDebug!;
    api.enable();
    api.reset('supermarket');
    const svg = document.querySelector('.market-2d-svg')!;
    const recording = api.startRecording?.(30);
    return {
      gpu,
      dpr: devicePixelRatio, visibility: document.visibilityState, language: navigator.language,
      reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
      actors: svg.querySelectorAll('[data-npc-id]').length, pets: svg.querySelectorAll('[data-entity="pet"]').length,
      stocks: [...svg.querySelectorAll('[data-market-sku]')].map(node => node.getAttribute('data-stock')),
      at: performance.now(), recording, stats: api.snapshot('supermarket').scenes[0],
    };
  }, gpu);
}

function endRoute(page: Page) {
  return page.evaluate(() => {
    const api = window.__xiaowangRenderDebug!;
    const recording = api.stopRecording?.('touch-route') ?? api.exportRecording?.();
    const stats = api.snapshot('supermarket').scenes[0];
    api.disable();
    return { stats, recording: typeof recording === 'string' ? JSON.parse(recording) : recording, visibility: document.visibilityState };
  });
}

async function swipeAcross(page: Page, repetitions: number, getPoint: () => Promise<{ x: number; y: number }>) {
  const moves = [];
  for (let i = 0; i < repetitions; i++) {
    const point = await getPoint();
    const dx = i % 2 === 0 ? -120 : 120;
    const start = await camera(page);
    await swipeTouch(page, point, { x: point.x + dx, y: point.y });
    await waitForSceneCameraSettled(page, stage, 'viewBox');
    const end = await camera(page);
    moves.push({ dx, point, start, end, errorPx: Math.abs((start.x - end.x) * start.scale - dx) });
  }
  return moves;
}

const camera = (page: Page) => page.locator(stage).evaluate((svg: SVGSVGElement) => ({
  x: svg.viewBox.baseVal.x, y: svg.viewBox.baseVal.y, scale: svg.getScreenCTM()!.a,
  player: svg.querySelector('[data-entity="player"]')!.getAttribute('transform'),
}));

test('69 号商品表面真实触屏起滑，十次往返且不加货、不走路、不弹菜单 @supermarket', async ({ page, browser }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 100_000));
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);
  await tapMarketStation(page, 'cart_rack');
  await expect(page.locator(status)).toContainText(/Cart \(0\)|购物车\(0\)/, arrivals);
  await panMarketTo(page, MARKET_STATION_LAYOUT.stand_produce.at.x, 360);
  await waitForSceneCameraSettled(page, stage, 'viewBox');
  // The first bin is also the NPC purchase target. This left-edge bin remains unchanged.
  const distantWall = page.locator('[data-market-wall-zone][data-offscreen="true"]');
  expect(await distantWall.count()).toBeGreaterThan(0);
  await expect(distantWall.first()).toBeHidden();
  expect(await page.locator('[data-market-north-window][data-offscreen="true"]').count()).toBeGreaterThan(0);
  const carrot = page.locator('[data-market-sku="carrot"]');
  const original = await carrot.elementHandle();
  const gpu = await graphicsAdapter(page);
  const before = await camera(page);
  await page.screenshot({ path: info.outputPath('produce-before.png'), scale: 'css' });
  const observer = await page.evaluateHandle(() => {
    const mutations = { idleBelt: 0, unchangedArt: 0 };
    const belt = document.querySelector('[data-market-belt-slats]')!;
    const carrot = document.querySelector('[data-market-sku="carrot"] [data-market-sku-art]')!;
    const watcher = new MutationObserver(records => {
      for (const record of records) {
        if (record.target === belt) mutations.idleBelt++;
        else mutations.unchangedArt++;
      }
    });
    watcher.observe(belt, { attributes: true, attributeFilter: ['transform'] });
    watcher.observe(carrot, { childList: true, subtree: true });
    return { watcher, mutations };
  });
  const initial = await beginRoute(page, gpu);
  const moves = await swipeAcross(page, 20, () => waitClearSkuPoint(page, 'carrot'));
  const mutations = await observer.evaluate(({ watcher, mutations }) => {
    watcher.disconnect();
    return mutations;
  });
  await observer.dispose();
  const result = await endRoute(page);
  await writeFile(info.outputPath('touch-route.json'), JSON.stringify({
    browser: browser.version(), viewport: page.viewportSize(), os: [platform(), release()], cpu: cpus()[0].model,
    initial, moves, result, mutations,
  }, null, 2));
  await page.screenshot({ path: info.outputPath('produce-after.png'), scale: 'css' });
  expect(moves.map(m => m.errorPx).filter(error => error > 1)).toEqual([]);
  expect(moves.every(m => m.end.player === before.player)).toBe(true);
  expect(await carrot.evaluate((node, target) => node === target, original)).toBe(true);
  await expect(carrot).toHaveAttribute('data-stock', '10');
  await expect(page.locator(status)).toContainText(/Cart \(0\)|购物车\(0\)/);
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
  expect(result.stats.fullRebuildCount).toBe(0);
  expect(result.stats.indexedStaticCount).toBeGreaterThanOrEqual(29);
  expect(result.stats.pointerEvents?.camera_pan).toBeGreaterThanOrEqual(20);
  expect(result.stats.pointerToCommitMs?.count).toBeGreaterThan(0);
  expect(result.recording).toBeTruthy();
  expect(mutations).toEqual({ idleBelt: 0, unchangedArt: 0 });
  await expectHealthyPage(page);
});

test('69 号NPC 身上起滑，收银台往返与离屏货格的焦点和节点身份 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 100_000));
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);
  await panMarketTo(page, MARKET_STATION_LAYOUT.stand_produce.at.x, 360);
  const apple = page.locator('[data-market-sku="apple"]');
  const original = await apple.elementHandle();
  await expect(apple).toHaveAttribute('tabindex', '0');
  await apple.focus();
  await expect(apple).toBeFocused();
  await panMarketTo(page, MARKET_STATION_LAYOUT.checkout_counter.at.x, 228);
  await expect(apple).toHaveAttribute('data-offscreen', 'true');
  await expect(apple).toHaveAttribute('aria-hidden', 'true');
  await expect(apple).toHaveAttribute('tabindex', '-1');
  await expect(apple).not.toBeFocused();
  await expect(apple).toBeHidden();
  const leo = '[data-npc-id="leo"]';
  await expect(page.locator(leo)).toBeInViewport();
  const before = await camera(page);
  const moves = await swipeAcross(page, 10, () => waitClearMarketPoint(page, leo, '.actor-hit'));
  await writeFile(info.outputPath('npc-route.json'), JSON.stringify(moves, null, 2));
  await page.screenshot({ path: info.outputPath('npc-checkout.png'), scale: 'css' });
  expect(moves.every(m => m.errorPx <= 1 && m.end.player === before.player)).toBe(true);
  await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
  await panMarketTo(page, MARKET_STATION_LAYOUT.stand_produce.at.x, 360);
  expect(await apple.evaluate((node, target) => node === target, original)).toBe(true);
  await expect(apple).toHaveAttribute('tabindex', '0');
  await expect(apple).toHaveAttribute('aria-hidden', 'false');
  await expect(apple).toBeVisible();
  await expectHealthyPage(page);
});

test.describe('69 号独立绘制诊断', () => {

  test('S0 同一静态 SVG 重放 91 个镜头位置，分离后排滤镜成本 @supermarket', async ({ page, browser }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 100_000));
    const markup = renderMarketSceneSVG({
      camX: 540, camY: 80, viewW: 360 * 1180 / 820, viewH: 360,
      shelfStocks: Object.fromEntries(MARKET_SKU_SLOTS.map(({ item }) => [item.id, 10])),
      cartRackCount: 5, returnedCartCount: 1,
    });
    await page.setContent(`<style>body {margin:0} .room-svg {width:100vw;height:100vh;display:block}
      .tw-night {display:none} .isolate-filter [data-market-stock-copy="back"] {filter:none !important}</style>${markup}`);
    // A pure draw-cost probe, not a replacement asset or a gameplay performance acceptance run.
    // Exercise the exact same nodes and every camera position once per leg, including on slow displays.
    const raw = await page.evaluate(async () => {
      const svg = document.querySelector<SVGSVGElement>('.market-2d-svg')!;
      const width = svg.viewBox.baseVal.width;
      const sku = [...svg.querySelectorAll('[data-market-sku]')];
      const frames = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
      const passes = [];
      for (const isolateFilter of [false, true, false, true, true, false, false, true]) {
        svg.classList.toggle('isolate-filter', isolateFilter);
        await frames();
        let previous = await frames();
        const intervals = [];
        for (let step = 1; step <= 180; step++) {
          if (document.hidden) throw new Error('S0 visibility changed');
          const i = step <= 90 ? step : 180 - step;
          svg.setAttribute('viewBox', `${540 + 12 * i} 80 ${width} 360`);
          const now = await frames();
          intervals.push(now - previous);
          previous = now;
        }
        passes.push({ isolateFilter, intervals });
      }
      return {
        skuCount: sku.length, stable: sku.every(node => node.isConnected),
        references: svg.querySelectorAll('use').length,
        back: svg.querySelectorAll('[data-market-stock-copy="back"]').length,
        elements: svg.getElementsByTagName('*').length + 1, dpr: devicePixelRatio,
        language: navigator.language, passes: passes.slice(2),
      };
    });
    const passes = raw.passes.map(({ isolateFilter, intervals }) => ({
      isolateFilter, intervals, avgFps: computeAvgFps(intervals), rawFrameIntervalMs: computeNearestRankPercentiles(intervals),
      over25: intervals.filter(t => t > 25).length, over50: intervals.filter(t => t > 50).length,
    }));
    await writeFile(info.outputPath('static-route.json'), JSON.stringify({
      browser: browser.version(), viewport: page.viewportSize(), os: [platform(), release()], cpu: cpus()[0].model,
      ...raw, passes,
    }, null, 2));
    expect(raw.stable).toBe(true);
    expect(raw.skuCount).toBe(MARKET_SKU_SLOTS.length);
    expect(raw.back).toBe(2 * raw.skuCount);
    expect(passes.every(p => p.intervals.length === 180)).toBe(true);
  });

  test('B1 纯地面 30 秒 20 次真实 420 px 滑动，逐次检查视图提交 @supermarket', async ({ page, browser }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 140_000));
    await openScene(page, 'supermarket');
    await dismissRouteSticker(page);
    await tapMarketStation(page, 'cart_rack');
    await expect(page.locator(status)).toContainText(/Cart \(0\)|购物车\(0\)/, arrivals);
    await panMarketTo(page, 540 + 180 * 1180 / 820, 260);
    await waitForSceneCameraSettled(page, stage, 'viewBox');
    const gpu = await graphicsAdapter(page);
    const ready = await page.evaluate(() => performance.now() + 10_000);
    await page.waitForFunction(end => performance.now() >= end, ready, { timeout: 20_000 });
    const initial = await beginRoute(page, gpu);
    const moves: { dx: number; point: { x: number; y: number }; start: Awaited<ReturnType<typeof camera>>; end: Awaited<ReturnType<typeof camera>>; errorPx: number }[] = [];
    const save = async () => {
      const result = await endRoute(page);
      await writeFile(info.outputPath('ground-route.json'), JSON.stringify({
        browser: browser.version(), viewport: page.viewportSize(), os: [platform(), release()], cpu: cpus()[0].model,
        initial, moves, result,
      }, null, 2));
      return result;
    };
    try {
      for (let i = 0; i < 20; i++) {
        await page.waitForFunction(at => performance.now() >= at, initial.at + i * 1500);
        const start = await camera(page);
        const dx = Math.floor(i / 3) % 2 === 0 ? -420 : 420;
        let point = null;
        // A walking customer can fill an entire vertical strip. Keep the displacement fixed
        // and search laterally for a clear fingertip-sized patch of the same aisle.
        for (const left of [750, 550, 935, 1030, 635, 845]) {
          const x = start.x + (dx < 0 ? left : 1180 - left) / start.scale;
          for (const y of [266, 242, 282, 304]) {
            const center = await clearMarketGround(page, x, y);
            if (!center) continue;
            const radius = 18 / start.scale;
            const edges = await Promise.all([[1, 0], [-1, 0], [0, 1], [0, -1]].map(([sx, sy]) =>
              clearMarketGround(page, x + sx * radius, y + sy * radius)));
            if (edges.every(Boolean)) { point = center; break; }
          }
          if (point) break;
        }
        if (!point) throw new Error(`B1 aisle blocked at slide ${i}`);
        await swipeTouch(page, point, { x: point.x + dx, y: point.y });
        await waitForSceneCameraSettled(page, stage, 'viewBox');
        const end = await camera(page);
        moves.push({ dx, point, start, end, errorPx: Math.abs((start.x - end.x) * start.scale - dx) });
      }
      await page.waitForFunction(at => performance.now() >= at, initial.at + 30_000);
    } catch (failure) {
      await save();
      throw failure;
    }
    const result = await save();
    expect(initial.recording).toBe(true);
    expect(result.recording).toBeTruthy();
    expect(result.visibility).toBe('visible');
    expect(result.stats.pointerHits?.ground).toBeGreaterThanOrEqual(20);
    expect(result.stats.pointerDeliveryMs?.count).toBe(result.stats.pointerToCommitMs?.count);
    expect(result.stats.pointerHandlerToCommitMs?.count).toBe(result.stats.pointerToCommitMs?.count);
    expect(result.stats.fullRebuildCount).toBe(0);
    expect(moves.filter(m => m.errorPx > 1)).toEqual([]);
    expect(moves.every(m => m.start.player === m.end.player)).toBe(true);
    await expect(page.locator(status)).toContainText(/Cart \(0\)|购物车\(0\)/);
    await expect(page.locator('[data-object-menu="true"]')).toBeHidden();
    await expectHealthyPage(page);
  });
});
