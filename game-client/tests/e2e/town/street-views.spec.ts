import { join } from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { TOWN_BUS_STOPS, TOWN_CENTER, TOWN_ZONES, townBuildingById } from '../../../src/core/scene/town/townLayout';
import { BUS_STOP_SEEDS } from '../../../src/core/scene/bus_company/busContracts';
import { townProps } from '../../../src/core/scene/town/townProps';
import { townFacadeArt } from '../../../src/renderers/town/townFacades';
import { testWithClock } from '../clock/fixture';
import { openScene } from '../domains/fixture';
import { frameForecourt } from '../domains/portals';
import { playerWorld } from '../domains/townWalk';
import { expect, expectHealthyPage, waitForSceneCameraSettled } from '../helpers';
import { injectWeather, weatherDto } from '../weatherFixture';

// Every step is a physical one-hop neighbour of the preceding camera zone.
const route = [
  ['market_square', 'supermarket'], ['east_home_n', 'res_princess'], ['east_home_mid', 'res_apartment'],
  ['east_future', null], ['south_home', 'res_brown'], ['garden_park', 'garden'],
  ['civic_plaza', 'bank'], ['home_lane', 'theatre_preview'],
] as const;
const world = '.town-2d-svg';

async function enter(page: Page, phase: string, condition = 'clear', expected = 'sunny') {
  const snow = condition === 'snow', rain = condition === 'rain';
  await injectWeather(page, weatherDto(condition, condition === 'clear' ? 0 : 2, snow ? -4 : 18, '上海'),
    { snow: snow ? 50 : 0, wet: rain ? 55 : 0, puddle: rain ? 40 : 0, ageMin: 0 });
  await openScene(page, 'town');
  await expect(page.locator('[data-town-2d]')).toHaveAttribute('data-weather', expected);
  await expect(page.locator(world)).toHaveAttribute('data-town-phase', phase);
  await expect(page.locator('[data-town-player="true"]')).toBeVisible();
  await waitForSceneCameraSettled(page, world, 'viewBox');
}

async function navigate(page: Page, id: string) {
  const button = page.locator('[data-zone-nav-target="' + id + '"]:not(.is-occluded)');
  const zone = TOWN_ZONES.find(z => z.id === id)!;
  await expect(button.locator('.szn-en')).toHaveText(zone.en);
  await expect(button.locator('.szn-zh')).toHaveText(zone.zh);
  const previous = await page.locator(world).getAttribute('viewBox');
  await button.tap();
  await expect(page.locator(world)).not.toHaveAttribute('viewBox', previous!);
  await waitForSceneCameraSettled(page, world, 'viewBox');
}

async function capture(page: Page, info: TestInfo, id: string, selector: string) {
  await waitForSceneCameraSettled(page, world, 'viewBox');
  await expect(page.locator(selector)).toBeInViewport({ ratio: .2 });
  await expect(page.locator('[data-object-menu="true"]:visible')).toHaveCount(0);
  await expect(page.locator('.modal-backdrop.open')).toHaveCount(0);
  const name = 'street-' + id + '.png';
  const path = process.env.PLAN74_STREET_SHOTS ? join(process.env.PLAN74_STREET_SHOTS, name) : info.outputPath(name);
  await page.screenshot({ path, scale: 'css' });
  await info.attach(id, { path, contentType: 'image/png' });
}

async function building(page: Page, info: TestInfo, label: string, id: string) {
  const b = townBuildingById(id)!;
  await frameForecourt(page, { x: b.x + b.width / 2, y: b.top + b.height * .73 });
  const selector = '[data-town-building="' + b.id + '"]';
  await expect(page.locator(selector + ' .tw-bld-hit')).toHaveAttribute('width', String(b.width + 20));
  if (label.startsWith('night-')) {
    const pane = page.locator('.tw-win-lit rect').first();
    await expect.poll(async () => pane.evaluate(el => Number(getComputedStyle(el).fillOpacity))).toBeLessThan(1);
  }
  await capture(page, info, label, selector);
}

for (const [time, phase] of [['10:30', 'day'], ['20:00', 'night']] as const) {
  const test = testWithClock(time);
  test('街景实拍 · 八区双语导航与固定门户 · ' + phase + ' @town', async ({ page }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
    await enter(page, phase);
    const start = await playerWorld(page);
    // The exterior remains mounted while distant decoration leaves paint and hit testing.
    const lights = page.locator('.tw-light [data-light-area]');
    const hidden = await page.locator('.tw-light [data-light-area][data-offscreen="true"]').count();
    expect(hidden).toBeGreaterThan((await lights.count()) / 2);
    await expect(page.locator('[data-street="step-area"][data-offscreen="true"]').first()).toBeAttached();
    await expect(page.locator('.town-2d-star[data-offscreen="true"]').first()).toBeAttached();
    const kite = page.locator('[data-street="kite"]');
    await expect(kite).toHaveAttribute('data-offscreen', 'true');
    await expect(kite).toBeHidden();
    expect(new Set(route.map(([zone]) => zone))).toEqual(new Set(TOWN_ZONES.map(zone => zone.id)));
    for (const [zone, id] of route) {
      await navigate(page, zone);
      if (id) await building(page, info, phase + '-' + zone, id);
      else {
        await expect(kite).not.toHaveAttribute('data-offscreen', 'true');
        await capture(page, info, phase + '-' + zone, '[data-street="kite"] [data-spool]');
      }
      if (zone === 'east_home_mid') {
        const windows = page.locator('.tw-light [data-light-area]:not([data-offscreen]) .tw-win-unit[data-unit]');
        expect(await windows.count()).toBeGreaterThanOrEqual(14);
      }
      expect(await playerWorld(page)).toEqual(start);
    }
    await expect(kite).toHaveAttribute('data-offscreen', 'true');
    if (phase === 'day') {
      const home = townBuildingById('home')!;
      const selector = '[data-town-building="' + home.id + '"]';
      await frameForecourt(page, { x: home.x + home.width / 2, y: home.top + home.height * .66 });
      const facade = page.locator(selector);
      await expect(facade.locator('.twf-roof')).toBeInViewport({ ratio: .7 });
      await expect(facade.locator('.twf-door')).toBeInViewport({ ratio: .9 });
      await expect(facade.locator('.twf-window')).toHaveCount(2);
      for (const pane of await facade.locator('.twf-window').all()) await expect(pane).toBeInViewport({ ratio: .9 });
      await expect(facade.locator('.twf-sign')).toContainText(home.signEn);
      await capture(page, info, 'day-home-porch', selector);
      expect(await playerWorld(page)).toEqual(start);
    }
    await expectHealthyPage(page);
  });
}

const day = testWithClock('10:30');
day('街景实拍 · 八座候车亭与十四户窗饰 @town', async ({ page }, info) => {
  day.setTimeout(scaledTimeout('TEST_TOTAL', 180_000));
  await enter(page, 'day');
  const start = await playerWorld(page);
  const shelters = townProps().byKind('town.bus_shelter');
  expect(shelters).toHaveLength(8);
  const itinerary = ['bus_magic', 'bus_market', 'bus_plaza', 'bus_bank', 'bus_park', 'bus_home_s', 'bus_company', 'bus_home_e'];
  expect(new Set(itinerary)).toEqual(new Set(TOWN_BUS_STOPS.map(stop => stop.id)));
  for (const id of itinerary) {
    const stop = TOWN_BUS_STOPS.find(s => s.id === id)!;
    const service = BUS_STOP_SEEDS.find(s => s.id === id)!;
    const shelter = shelters.find(s => s.busStopId === id)!;
    await frameForecourt(page, { x: shelter.x, y: shelter.y - 36 });
    const root = '[data-prop="' + shelter.id + '"]';
    const sign = root + ' [data-shelter-motif]';
    const plaque = page.locator(sign);
    await expect(page.locator(root)).toHaveAttribute('role', 'button');
    await expect(plaque).toHaveAttribute('data-shelter-motif', stop.shelterMotif);
    await expect(plaque.locator('text')).toHaveText([service.en, service.zh]);
    await expect(plaque).toBeInViewport({ ratio: .95 });
    // Confirm that both visible eave ornaments resolve through the scoped, shared SVG definitions.
    const badges = await plaque.locator('use').evaluateAll(nodes => nodes.slice(1).map(node => {
      const { width, height } = (node as SVGUseElement).getBBox();
      return width > 0 && height > 0;
    }));
    expect(badges).toEqual([true, true]);
    await capture(page, info, id, sign);
  }

  const apartment = townBuildingById('res_apartment')!;
  const windows = townFacadeArt(apartment).windows.filter(w => w.group);
  expect(windows).toHaveLength(14);
  // The apartment is wider than one iPad camera. Photograph the full row in two overlapping views.
  for (const panes of [windows.slice(0, 7), windows.slice(7)]) {
    const middle = panes[3];
    await frameForecourt(page, { x: middle.x + middle.w / 2, y: middle.y + middle.h });
    const facade = '[data-town-building="' + apartment.id + '"]';
    await Promise.all(panes.map(async pane => {
      const home = apartment.homes!.find(h => h.unitId === pane.group)!;
      const window = page.locator(facade + ' [data-window-home="' + home.unitId + '"]');
      await expect(window).toHaveAttribute('data-window-motif', home.look.windowMotif!);
      await expect(window).toBeInViewport({ ratio: .9 });
      await expect(page.locator('.tw-light .tw-win-unit[data-unit="' + home.unitId + '"]')).toHaveCount(1);
    }));
    await capture(page, info, 'apartment-' + middle.group, facade);
  }
  expect(await playerWorld(page)).toEqual(start);
  await expectHealthyPage(page);
});

day('街景实拍 · 下雨的喷泉广场 @town', async ({ page }, info) => {
  await enter(page, 'day', 'rain', 'rainy');
  await frameForecourt(page, TOWN_CENTER);
  await expect(page.locator('.town-2d-stage .weather-layer')).toHaveAttribute('data-weather', 'rain');
  await expect(page.locator('[data-street="pigeons"]')).toBeHidden();
  await capture(page, info, 'rain-plaza', '[data-prop="fountain"]');
  await expectHealthyPage(page);
});

day('街景实拍 · 雪中的市集 @town', async ({ page }, info) => {
  await enter(page, 'day', 'snow', 'snowy');
  await navigate(page, 'market_square');
  await expect(page.locator('.town-2d-stage .weather-layer')).toHaveAttribute('data-weather', 'snow');
  await building(page, info, 'snow-market', 'bakery');
  await expectHealthyPage(page);
});

day('街景实拍 · 雾中的候车亭 @town', async ({ page }, info) => {
  await enter(page, 'day', 'fog', 'foggy');
  await frameForecourt(page, TOWN_BUS_STOPS.find(stop => stop.id === 'bus_magic')!.wait);
  await capture(page, info, 'fog-stop', '[data-prop="bus_stop_magic_shelter"]');
  await expectHealthyPage(page);
});

const dusk = testWithClock('18:30');
dusk('街景实拍 · 住宅黄昏逐户亮灯 @town', async ({ page }, info) => {
  await enter(page, 'dusk');
  await navigate(page, 'market_square');
  await navigate(page, 'east_home_n');
  await navigate(page, 'east_home_mid');
  await expect(page.locator('.tw-win-unit[data-unit]')).toHaveCount(25);
  await expect(page.locator('.tw-win-unit[data-unit]').first()).toHaveCSS('opacity', '1');
  await building(page, info, 'dusk-east-homes', 'res_apartment');
  await expectHealthyPage(page);
});
