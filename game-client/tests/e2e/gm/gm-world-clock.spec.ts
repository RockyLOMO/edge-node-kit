import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { isShopOpenAt, localDateTime } from '../../../../shared/clock/worldSchedule';
import { GM_CONFIRMATION, type GmClockWrite, type GmOverview, type GmSettingsWrite, type GmWriteReceipt } from '../../../../shared/gm/adminProtocol';
import type { WorldClockSnapshot } from '../../../../shared/gm/gmClock';
import { createCharacter, dismissGuide, goHomeZone, gotoScene, newIpadContext, openApp } from '../helpers';
import { capture, evidencePath, headers, signIn, test } from './fixture';

const boundaries = [['05:59', 'late_night'], ['06:00', 'dawn'], ['18:30', 'dusk'], ['19:00', 'night'],
  ['22:00', 'night'], ['10:00', 'day']];
const scenarios = [
  { title: '两位前台玩家 · 连续十次全服调时与银行延时、恢复', views: ['town', 'town'], samples: 'gm-two-player' },
  { title: '小屋窗景和院子 · 六个昼夜边界与实时光照', views: ['bedroom', 'garden'], samples: 'gm-home' },
] as const;
type View = typeof scenarios[number]['views'][number];
type Sample = { change: string; player: number; view: View; elapsedMs: number; phase: string; bankOpen?: boolean; sky?: string };

async function preparePlayer(page: Page, base: string, view: View) {
  await openApp(page, base);
  await createCharacter(page);
  await dismissGuide(page);
  if (view === 'town') {
    await gotoScene(page, 'town');
    await expect(page.locator('[data-town-phase]').first()).toBeVisible();
  } else {
    await goHomeZone(page, view);
    await expect(page.locator(view === 'garden' ? '[data-home-prop="garden_wish_fountain"]' : '[data-window="bedroom"]')).toBeInViewport();
  }
  expect(await page.evaluate(() => document.visibilityState)).toBe('visible');
}

async function readChange(page: Page, revision: number, settingsRevision: number): Promise<WorldClockSnapshot> {
  const response = await page.waitForResponse(async res => {
    if (!res.ok() || !res.url().endsWith('/api/v1/world-clock')) return false;
    const value: WorldClockSnapshot = await res.json();
    return value.global.revision === revision && value.settingsRevision === settingsRevision;
  }, { timeout: 6000 });
  return response.json();
}

async function observe(page: Page, view: View, player: number, started: number, change: string, phase: string, target: GmOverview, clock: WorldClockSnapshot) {
  expect(clock.worldTimeMs).toBe(target.worldTimeMs);
  expect(clock.self).toBeNull();
  const sample: Sample = { change, player, view, elapsedMs: 0, phase };
  if (view === 'town') {
    sample.bankOpen = isShopOpenAt('bank', localDateTime(clock.worldTimeMs).minuteOfDay, target.settings.hours);
    const town = page.locator('[data-town-phase]').first();
    await expect(town).toHaveAttribute('data-town-phase', phase, { timeout: 1000 });
    await expect(town).toHaveCSS('--tw-shop-bank', sample.bankOpen ? '1' : '0', { timeout: 1000 });
  } else {
    const home = page.locator('.room-editor');
    await expect(home).toHaveAttribute('data-outdoor-phase', phase, { timeout: 1000 });
    sample.sky = await home.evaluate(el => getComputedStyle(el).getPropertyValue('--ov-sky-top').trim());
    expect(sample.sky).not.toBe('');
    if (view === 'bedroom') {
      const glass = page.locator('[data-window="bedroom"] linearGradient stop').first();
      const rgb = sample.sky.match(/[0-9a-f]{2}/gi)!.map(part => parseInt(part, 16));
      await expect(glass).toHaveCSS('stop-color', 'rgb(' + rgb.join(', ') + ')');
    }
  }
  sample.elapsedMs = Math.round(performance.now() - started);
  expect(sample.elapsedMs, '玩家 ' + player + ' 同步 ' + change).toBeLessThanOrEqual(6000);
  return sample;
}

// Home visuals are an explicit supplement to the two-player world-clock check.
for (const scenario of scenarios.filter(s => s.views[0] === 'town' || process.env.GM_HOME_VISUAL === '1')) test(scenario.title, async ({ browser, playwright, request, gm }, info) => {
  const town = scenario.views[0] === 'town';
  const publisher = town ? await playwright.request.newContext() : undefined;
  const contexts = await Promise.all(scenario.views.map(() => newIpadContext(browser)));
  const samples: Sample[] = [], errors: string[] = [];
  let failed = false;
  try {
    await signIn(request, gm, 'admin');
    if (publisher) await signIn(publisher, gm, 'publisher');
    const players = await Promise.all(contexts.map(async (context, i) => {
      const page = await context.newPage();
      page.on('pageerror', e => errors.push(e.message));
      await preparePlayer(page, gm.base, scenario.views[i]);
      return page;
    }));
    let current: GmOverview = await (await request.get(gm.api + 'gm/overview')).json();
    const defaults = current.settings;
    async function write(user: APIRequestContext, data: GmClockWrite | GmSettingsWrite, change: string, phase: string) {
      const isClock = 'scope' in data;
      const started = performance.now();
      // Arm both readers before the PUT so a poll during its round trip is never lost.
      const reads = players.map(page => readChange(page, current.global.revision + Number(isClock), current.settingsRevision + Number(!isClock)));
      const commit = user.put(gm.api + (isClock ? 'gm/clock' : 'gm/settings'), { headers, data }).then(async response => {
        expect(response.status()).toBe(200);
        const receipt: GmWriteReceipt = await response.json();
        return receipt.overview;
      });
      samples.push(...await Promise.all(players.map(async (page, i) => {
        const [target, clock] = await Promise.all([commit, reads[i]]);
        return observe(page, scenario.views[i], i + 1, started, change, phase, target, clock);
      })));
      current = await commit;
      for (const [i, page] of players.entries()) {
        if (town && i === 1) continue;
        await capture(page, info, scenario.views[i] + '-' + change.replace(':', ''));
      }
    }
    const base = () => ({ requestId: randomUUID(), confirmation: GM_CONFIRMATION, reason: '验证两个前台玩家的营业和昼夜状态' });
    const times = town ? [...boundaries, ['23:59', 'night'], ['00:00', 'late_night'], ['12:00', 'day'], ['19:30', 'night']] : boundaries;
    for (const [time, phase] of times) {
      await write(request, { ...base(), scope: 'global', expectedRevision: current.global.revision,
        expectedLocalDate: localDateTime(current.serverTimeMs).dateKey, mode: 'fixed', time, ttlMinutes: 15 }, time, phase);
    }
    if (publisher) {
      const extended = { ...defaults, hours: { ...defaults.hours, bank: { ...defaults.hours.bank, closeMinute: 20 * 60 } } };
      for (const values of [extended, defaults]) {
        await write(publisher, { ...base(), values, schemaVersion: 1, expectedRevision: current.settingsRevision },
          values === defaults ? 'bank-restored' : 'bank-extended', 'night');
      }
    }
    expect(errors).toEqual([]);
    expect(samples).toHaveLength(town ? 24 : 12);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // Playwright archives each context during close. Serialize archive writes and retain the first test failure.
    const cleanupErrors: unknown[] = [];
    for (const context of contexts) await context.close().catch(e => cleanupErrors.push(e));
    await publisher?.dispose().catch(e => cleanupErrors.push(e));
    writeFileSync(evidencePath(info, scenario.samples + '.json'), JSON.stringify(samples, null, 2));
    if (!failed && cleanupErrors.length) throw new AggregateError(cleanupErrors, '清理双端测试失败');
  }
});

test('GM 诊断选项随世界快照生效，当前小屋不用重载即可分开显示两种轮廓', async ({ page, request, gm }, info) => {
  await signIn(request, gm, 'admin');
  await openApp(page, gm.base);
  await createCharacter(page);
  await dismissGuide(page);
  await goHomeZone(page, 'kitchen');
  const fridge = page.locator('[data-home-prop="fridge"]').first();
  await expect(fridge).toBeInViewport();
  const touch = await page.context().newCDPSession(page);
  let current: GmOverview = await (await request.get(gm.api + 'gm/overview')).json();
  try {
    for (const [press, collision] of [[true, true], [false, true], [true, false], [false, false]]) {
      const diagnostics = { ...current.settings.diagnostics, press, collision };
      if (press !== current.settings.diagnostics.press || collision !== current.settings.diagnostics.collision) {
        const change = readChange(page, current.global.revision, current.settingsRevision + 1);
        const data: GmSettingsWrite = {
          requestId: randomUUID(), confirmation: GM_CONFIRMATION, reason: '核对两种物品轮廓独立显示',
          expectedRevision: current.settingsRevision, schemaVersion: 1, values: { ...current.settings, diagnostics },
        };
        const [response, snapshot] = await Promise.all([request.put(gm.api + 'gm/settings', { headers, data }), change]);
        expect(response.status()).toBe(200);
        current = ((await response.json()) as GmWriteReceipt).overview;
        expect(snapshot.settings.diagnostics).toEqual(diagnostics);
      }
      const point = await fridge.evaluate(node => {
        const r = node.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...point, id: 1 }] });
      try {
        const outlines = page.locator('[data-scene-outline][data-item-id="fridge"]');
        await expect(outlines).toHaveCount(Number(press) + Number(collision));
        expect(await outlines.evaluateAll(nodes => nodes.map(n => n.getAttribute('data-scene-outline')).sort()))
          .toEqual(Object.entries({ press, collision }).filter(([, active]) => active).map(([key]) => key).sort());
        await capture(page, info, 'home-outline-' + Number(press) + Number(collision));
      } finally {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      }
      await expect(page.locator('[data-scene-outline]')).toHaveCount(0);
    }
  } finally { await touch.detach(); }
});
