import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { closeAllDialogs, createCharacter, dismissGuide, expect, goHomeZone, gotoScene, openApp, tapWhenClear, test, waitAnimationFrames } from '../helpers';
import { testWithClock } from '../clock/fixture';
import { openScene, whenIdle, wearStarterBackpack } from '../domains/fixture';
import { MARKET_GATE_OPENINGS, type MarketStationId } from '../../../src/core/scene/supermarket/marketLayout';
import { borrowRestockTrolley, buyMarketItems, dismissRouteSticker, expectMarketStations, focusMarketSku, focusMarketStation, panMarketTo, tapMarketGround, tapMarketSku, tapMarketStation } from '../domains/shopping';

const station = (id: string) => `[data-market-station="${id}"]`;
const sku = (id: string) => `[data-market-sku="${id}"]`;

async function enter(page: Page) {
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);
  expect(page.viewportSize()).toEqual({ width: 1180, height: 820 });
  await expectMarketStations(page);
  await expect(page.locator('[data-market-sku]')).toHaveCount(29);
}

test('65 号卖场触控货格、柜台轮廓和房间遮挡 @supermarket', async ({ page }, info) => {
  // 179 个货格触点 + 逐架切镜头截图在慢机/并发机上实测约 150–170s；只放宽测试总预算，单点等待与全部断言不变。
  test.setTimeout(scaledTimeout('TEST_TOTAL', 200_000));
  await enter(page);
  const shot = (name: string) => page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' });
  const hits = await page.evaluateHandle(() => {
    const log: string[] = [];
    document.addEventListener('click', event => {
      const target = event.target as Element;
      if (target.closest('[data-zone-nav-target]') || !target.closest('.market-2d-svg')) return;
      const hit = target.closest<SVGElement>('[data-market-sku],[data-market-station],[data-market-door]');
      log.push(hit?.dataset.marketSku ?? hit?.dataset.marketStation ?? hit?.dataset.marketDoor ?? 'ground');
      // 只拦设施 / 商品的这一下（记完就够，不让场景再按一遍）；点空地要照常交给场景，主角才会走过去
      if (hit) event.stopPropagation();
    }, true);
    return log;
  });
  const evidence: { selector: string; x: number; y: number; expected: string; actual: string | undefined }[] = [];
  const check = async (selector: string, expected: string, fx = .5, fy = .5) => {
    const box = await page.locator(selector).boundingBox();
    if (!box) throw new Error(selector + ' was hidden');
    const x = box.x + box.width * fx;
    const y = box.y + box.height * fy;
    let actual: string | undefined;
    // 店员、顾客、小伙伴都会在卖场里走动：等到这个点上真的是要点的那个货格 / 设施、没有人物挡着再按；
    // 按下那一瞬刚好有人走过就被记成 ground，隔一会儿再按一次
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await page.waitForFunction(({ x, y, expected }) => {
        const hit = document.elementFromPoint(x, y);
        if (!hit || hit.closest('[data-npc-id],.market-player,[data-entity="pet"]')) return false;
        const target = hit.closest('[data-market-sku],[data-market-station],[data-market-door]');
        return Boolean(target && (target.getAttribute('data-market-sku') ?? target.getAttribute('data-market-station') ?? target.getAttribute('data-market-door')) === expected);
      }, { x, y, expected }, { timeout: scaledTimeout('ACTOR_ARRIVED') });
      await hits.evaluate(log => { log.length = 0; });
      await page.touchscreen.tap(x, y);
      actual = await hits.evaluate(log => log.at(-1));
      if (actual === expected) break;
      await waitAnimationFrames(page, 4, 150);
    }
    evidence.push({ selector, x, y, expected, actual });
    expect.soft(actual, `${selector} @ ${Math.round(x)},${Math.round(y)}`).toBe(expected);
  };
  const fixture = async (id: string) => {
    const header = page.locator(station(id) + ' [data-market-shelf-header]');
    await check(station(id) + (await header.count() ? ' [data-market-shelf-header]' : ' [data-market-station-hit]'), id);
  };
  const shelves = [
    ['stand_produce', 360], ['shelf_grocery', 360], ['stand_decor', 360],
    ['fridge_meat', 180], ['freezer_seafood', 180], ['fridge_dairy', 180],
  ] as const;
  await shot('01-arrival');
  // 主角进店时正站在门洞里，挡着入口门触控面的中心：先像孩子那样点一下门前的空地，把他从门口叫出来，再逐个点设施
  const lobby = await page.locator('.market-2d-svg').evaluate((svg: SVGSVGElement) => {
    const door = document.querySelector('[data-market-station="entrance_door"]')!.getBoundingClientRect();
    const world = new DOMPoint(door.x + door.width / 2, door.bottom + door.height * 1.3).matrixTransform(svg.getScreenCTM()!.inverse());
    return { x: world.x, y: world.y };
  });
  await tapMarketGround(page, lobby.x, lobby.y);
  await whenIdle(page);
  const fixtures: readonly [MarketStationId, number][] = [
    ['entrance_door', 180], ['locker_bank', 180], ['cart_rack', 290], ['one_way_gate', 230],
    ['no_purchase_sign', 360], ['checkout_counter', 228], ['pickup_counter', 228],
    ['cart_return', 360], ['exit_door', 180], ['dining_table', 230], ['water_dispenser', 180],
    ['trash_bin', 250], ['cart_parking', 360],
  ];
  for (const [id, centerY] of fixtures) {
    await focusMarketStation(page, id, centerY);
    await fixture(id);
    await shot('facility-' + id);
  }
  const coldTops: number[] = [];
  for (const [id, centerY] of shelves) {
    await focusMarketStation(page, id, centerY);
    await fixture(id);
    const items = await page.locator(`[data-market-sku][data-station="${id}"]`).evaluateAll(nodes =>
      nodes.map(n => n.getAttribute('data-market-sku')!));
    for (const item of items) {
      const hit = sku(item) + ' > rect:first-child';
      const inset = await page.locator(hit).evaluate((rect: SVGRectElement) => ({
        x: 2 / rect.width.baseVal.value, y: 2 / rect.height.baseVal.value,
      }));
      for (const [x,y] of [[.5,.5],[inset.x,.5],[1 - inset.x,.5],[.5,inset.y],[.5,1 - inset.y]]) {
        await check(hit, item, x, y);
      }
    }
    if (id.startsWith('fridge') || id.startsWith('freezer')) {
      const body = station(id) + ' [data-market-station-hit]';
      for (const [x,y] of [[.02,.52],[.98,.52],[.02,.85],[.98,.85],[.50,.83]]) await check(body, id, x, y);
      const top = await page.locator(station(id) + ' [data-market-shelf-header]').evaluate(n =>
        new DOMPoint(0, Number(n.getAttribute('y'))).matrixTransform((n.parentElement as unknown as SVGGElement).transform.baseVal.getItem(0).matrix).y);
      coldTops.push(top);
    }
    await shot('fixture-' + id);
  }
  expect(Math.max(...coldTops) - Math.min(...coldTops)).toBeLessThanOrEqual(1);
  // Hidden fixtures receive their actual taps through the occupied-room business cases.
  for (const id of ['warehouse_rack', 'warehouse_trolley', 'restroom_toilet_m1', 'restroom_sink_men', 'restroom_dryer_men']) {
    await expect(page.locator(station(id))).toBeHidden();
    await expect(page.locator(station(id))).toHaveAttribute('tabindex', '-1');
  }
  await panMarketTo(page, MARKET_GATE_OPENINGS.gate_warehouse.before.x, 180);
  await shot('warehouse-closed');
  await panMarketTo(page, MARKET_GATE_OPENINGS.gate_restroom_women.before.x, 180);
  await shot('restroom-closed');
  await info.attach('touch-results', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
  // 66 号杂货柜加了第四格（面粉）：每格 5 个落点，多 5 条，174 → 179
  expect(evidence).toHaveLength(179);
});

test('65 号葡萄底边真实触摸诊断 @supermarket', async ({ page }, info) => {
  await enter(page);
  await focusMarketStation(page, 'stand_produce', 360);
  const grape = page.locator(sku('grape') + ' > rect:first-child');

  // Capture browser hit retargeting as well as SVG hit-testing at the instant of each tap.
  const taps = await page.evaluateHandle(() => {
    const events: unknown[] = [];
    document.addEventListener('click', event => {
      const target = event.target as Element;
      if (!target.closest('.market-2d-svg')) return;
      const data = (node: Element | null) => ({
        tag: node?.tagName,
        class: node?.getAttribute('class'),
        sku: node?.closest('[data-market-sku]')?.getAttribute('data-market-sku'),
        station: node?.closest('[data-market-station]')?.getAttribute('data-market-station'),
        actor: node?.closest('[data-npc-id],[data-entity]')?.getAttribute('data-npc-id') ??
          node?.closest('[data-entity]')?.getAttribute('data-entity'),
      });
      events.push({ x: event.clientX, y: event.clientY, target: data(target),
        elementAtTap: data(document.elementFromPoint(event.clientX, event.clientY)) });
      event.stopPropagation();
    }, true);
    return events;
  });
  const attempts = [];
  for (let n = 0; n < 3; n += 1) {
    const position = await grape.evaluate((rect: SVGRectElement) => {
      const matrix = rect.getScreenCTM();
      if (!matrix) throw new Error('Grape hit area has no viewport transform');
      const p = new DOMPoint(rect.x.baseVal.value + rect.width.baseVal.value / 2,
        rect.y.baseVal.value + rect.height.baseVal.value - 2).matrixTransform(matrix);
      const before = document.elementFromPoint(p.x, p.y);
      return { x: p.x, y: p.y, before: before?.closest('[data-market-sku]')?.getAttribute('data-market-sku'),
        blockedBy: before?.closest('[data-npc-id],[data-entity]')?.outerHTML.split('>')[0] };
    });
    await page.touchscreen.tap(position.x, position.y);
    attempts.push({ position, event: await taps.evaluate(log => log.at(-1)) });
  }
  await info.attach('grape-touch-diagnostic', { body: JSON.stringify(attempts, null, 2), contentType: 'application/json' });
  expect(attempts.map(a => a.position.before)).toEqual(['grape', 'grape', 'grape']);
  expect(attempts.map(a => (a.event as { target?: { sku?: string } } | undefined)?.target?.sku)).toEqual(['grape', 'grape', 'grape']);
});

async function trackNodes(page: Page) {
  const nodes = await page.evaluateHandle(() => [...document.querySelectorAll(
    '.market-2d-svg, .market-2d-svg .layer-backdrop, [data-market-station], [data-market-sku], [data-market-sku-hit]',
  )]);
  const initialCount = await nodes.evaluate(list => list.length);
  const stable = async () => expect(await nodes.evaluate((list, expected) => list.length === expected && list.every(n => n.isConnected), initialCount)).toBe(true);
  return stable;
}

test('64 号借车、取货、开柜只更新对应图元 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 120_000));
  await enter(page);
  const stable = await trackNodes(page);
  await page.locator(station('cart_rack')).tap();
  await expect(page.locator('[data-scene-status-slot]')).toContainText(/Cart \(0\)|购物车\(0\)/);
  await focusMarketStation(page, 'stand_produce', 360);
  const apple = page.locator(sku('apple'));
  const before = Number(await apple.getAttribute('data-stock'));
  await apple.tap();
  await page.locator('[data-oam-action="add_cart"]').tap({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await expect(apple).toHaveAttribute('data-stock', String(before - 1));
  await stable();
  await apple.tap();
  await page.locator('[data-oam-action="return_shelf"]').tap({ timeout: scaledTimeout('ACTOR_ARRIVED') });
  await expect(apple).toHaveAttribute('data-stock', String(before));
  await stable();
  await focusMarketStation(page, 'freezer_seafood');
  const chiller = page.locator(station('freezer_seafood'));
  await expect(chiller.locator('[data-open]')).toHaveAttribute('data-open', 'false');
  await chiller.locator('[data-market-shelf-header]').tap();
  await expect(chiller.locator('[data-open]')).toHaveAttribute('data-open', 'true', { timeout: scaledTimeout('ACTOR_ARRIVED') });
  await stable();
  await page.screenshot({ path: info.outputPath('10-open.png') });
});

const clockTest = testWithClock('11:43');

clockTest('64 号入职后取箱补货保持底图与货架节点 @supermarket', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
  // 11:43 是日程表上 Sam 休息（11:40–12:00）的时段：买走 2 个番茄才留下一个没人来补的真实缺口。
  // 隔离测试服务和浏览器用同一个时钟。
  await openApp(page);
  await createCharacter(page);
  await dismissGuide(page);
  await goHomeZone(page, 'entryway');
  await wearStarterBackpack(page);
  await gotoScene(page, 'supermarket');
  await buyMarketItems(page, [['tomato', 2]]);
  await closeAllDialogs(page);
  await expect(page.locator(sku('tomato'))).toHaveAttribute('data-stock', '8');
  const arrived = scaledTimeout('ACTOR_ARRIVED', 60_000);
  const stable = await trackNodes(page);
  await focusMarketStation(page, 'checkout_counter', 228);
  const leo = page.locator('[data-npc-id="leo"]');
  await tapWhenClear(page, leo);
  await page.locator('[data-oam-action="leo_hire"]').tap({ timeout: arrived });
  await expect(page.locator('[data-scene-status-slot]')).toContainText(/Employee|员工/);
  const job = page.locator('[data-oam-action="job_stock_clerk"]');
  if (!(await job.isVisible())) await tapWhenClear(page, leo);
  await job.tap({ timeout: arrived });
  const targets = page.locator('[data-market-sku].is-task-target');
  await expect(targets.first()).toBeAttached({ timeout: arrived });
  await expect(page.locator(sku('tomato'))).toHaveClass(/is-task-target/);
  const door = page.locator('[data-market-door="gate_warehouse"]');
  await panMarketTo(page, MARKET_GATE_OPENINGS.gate_warehouse.before.x, 180);
  await door.tap();
  await expect(page.locator('.market-scene-root')).toHaveAttribute('data-market-room', 'warehouse', { timeout: arrived });
  const rack = page.locator(station('warehouse_rack'));
  await expect(rack).toBeVisible({ timeout: arrived });
  await borrowRestockTrolley(page);
  await expect(page.locator('.market-player .prop-trolley').first()).toBeAttached({ timeout: arrived });
  await page.screenshot({ path: info.outputPath('warehouse-trolley-attached.png') });
  await stable();
  await tapMarketStation(page, 'warehouse_trolley');
  await expect(page.locator('.market-player .prop-trolley')).toHaveCount(0, { timeout: arrived });
  await stable();
  await tapMarketStation(page, 'warehouse_rack');
  const load = page.locator('[data-oam-action^="load_"]:enabled').first();
  const box = page.locator('.market-player .prop-box:visible');
  await expect(load.or(box).first()).toBeVisible({ timeout: arrived });
  let id: string;
  if (await load.isVisible()) {
    id = (await load.getAttribute('data-oam-action'))!.slice('load_'.length);
    await load.tap();
  } else {
    // 单一动作直接取箱时，货单只有该商品。
    await expect(targets).toHaveCount(1);
    id = (await targets.first().getAttribute('data-market-sku'))!;
  }
  await expect(box.first()).toBeVisible({ timeout: arrived });
  await page.keyboard.press('Escape');
  await door.tap();
  await expect(page.locator('.market-scene-root')).toHaveAttribute('data-market-room', 'main', { timeout: arrived });
  const item = page.locator(sku(id));
  await focusMarketSku(page, item);
  const before = Number(await item.getAttribute('data-stock'));
  // 站位上主角（背着补货箱）常挡在货格前：等触控面上有没被挡住的那一块再点
  await tapMarketSku(page, id);
  const place = page.locator('[data-oam-action="restock_place"]');
  await expect.poll(async () => (await place.isVisible()) || Number(await item.getAttribute('data-stock')) > before, { timeout: arrived }).toBe(true);
  if (await place.isVisible()) await place.tap();
  await expect.poll(async () => Number(await item.getAttribute('data-stock')), { timeout: arrived }).toBeGreaterThan(before);
  await stable();
  await page.screenshot({ path: info.outputPath('11-restocked-' + id + '.png') });
});
