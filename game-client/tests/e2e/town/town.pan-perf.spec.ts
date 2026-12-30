import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { busStopAnchors48 } from '../../../src/core/scene/town/townProps';
import { openScene } from '../domains/fixture';
import { expect, swipeTouch, test, waitForSceneCameraSettled } from '../helpers';
import { checkTownCamera, startTownFrames, stopTownFrames, townDiagnostics, townGraphics } from './townPerformance';

const isolation = process.env.TOWN_PAN_ISOLATE;
const isolate = isolation === '1' || isolation === '2' || isolation === '3';
const road = busStopAnchors48()[0].stopS;
const world = 'svg.town-2d-svg';
const weather = '.town-2d-stage .weather-layer';
const layers = [
  ['environment', 'svg.town-2d-svg [data-layer="environment"]'],
  ['y-sorted', 'svg.town-2d-svg [data-layer="y-sorted"]'],
] as const;
const filters = ['.top-hud.is-home-hud .hud-left', '.top-hud.is-home-hud .hud-right-group', '.szn-edge-btn'];
const controls = isolation === '3' ? [
  ['main-svg', world], ['street-weather', world + ', ' + weather],
  ['hud', '.top-hud, .scene-zone-nav, .offscreen-player-indicator, .game-fps, .scene-subtitle-pill, .dialogue-aside'],
] as const : isolation === '2' ? [
  ...layers, ['weather', weather], ['svg-children', 'svg.town-2d-svg > *'],
] as const : [
  ...layers, ['filters', ['.town-2d-stage', '.town-2d-stage *', ...filters].join(', ')],
] as const;

async function pan(page: Page, mode: string) {
  const stage = page.locator('[data-town-stage="true"]');
  const box = (await stage.boundingBox())!;
  const y = box.y + box.height * .54;
  const strokes: Awaited<ReturnType<typeof stopTownFrames>>[] = [];
  const strokeCount = isolation === '3' ? 4 : 6;
  const normal = mode === 'normal' || mode === 'normal-warm';
  if (normal) await waitForSceneCameraSettled(page, world, 'viewBox');
  const alignment = normal ? [await checkTownCamera(page, road, true)] : [];
  const diagnostics = await townDiagnostics(page);
  let cdp;
  try {
    for (let i = 0; i < strokeCount; i++) {
      const x = box.width * (i % 2 === 0 ? .78 : .22);
      await swipeTouch(page, { x: box.x + x, y }, { x: box.x + box.width - x, y }, 42, {
        // The touch is already down. Each stroke has its own clock, excluding release, setup and any pauses.
        afterPress: async () => { await Promise.all([startTownFrames(page, 'pan'), diagnostics.begin()]); },
        beforeRelease: async () => {
          const [stroke] = await Promise.all([stopTownFrames(page, true), diagnostics.end()]);
          strokes.push(stroke);
          if (normal) alignment.push(await checkTownCamera(page, road));
        },
      });
      if (normal) alignment.push(await checkTownCamera(page, road));
    }
  } finally {
    cdp = await diagnostics.finish();
  }
  if (normal) {
    await waitForSceneCameraSettled(page, world, 'viewBox');
    alignment.push(await checkTownCamera(page, road, true));
  }
  const dt = strokes.flatMap(s => s.intervals!).sort((a, b) => a - b);
  const elapsedMs = dt.reduce((sum, e) => sum + e, 0);
  const report = {
    mode, diagnosticOnly: isolate || cdp.traced, graphics: await townGraphics(page), cdp, elapsedMs, alignment,
    fps: 1000 * dt.length / elapsedMs, frames: dt.length,
    frameMs: { p50: dt[Math.ceil(dt.length * .5) - 1], p95: dt[Math.ceil(dt.length * .95) - 1] },
    cameraChanges: strokes.reduce((sum, s) => sum + s.cameraChanges, 0),
    projectionChanges: strokes.reduce((sum, s) => sum + s.projectionChanges, 0),
    movingFrames: strokes.reduce((sum, s) => sum + s.movingFrames, 0),
    distance: strokes.reduce((sum, s) => sum + Math.hypot(s.dx, s.dy), 0),
    strokes: strokes.map(({ intervals, ...summary }) => summary),
  };
  const out = process.env.PLAN48_PERF_OUT;
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, `town-pan-${mode}.json`), JSON.stringify(report, null, 2) + '\n');
  }
  console.log(`[TOWN_PAN] ${mode} fps=${report.fps.toFixed(1)} p95=${report.frameMs.p95}ms dx=${report.distance}`);
  expect(strokes).toHaveLength(strokeCount);
  for (const [i, stroke] of strokes.entries()) {
    expect(stroke.busCount).toBe(4);
    expect(stroke.movingFrames).toBeGreaterThan(0);
    expect(stroke.projectionChanges).toBeGreaterThan(0);
    expect(stroke.staleFrames, '镜头移动必须带动实际图层').toBe(0);
    expect(stroke.weatherChanges).toBeGreaterThan(0);
    expect(stroke.dx * (i % 2 === 0 ? 1 : -1), '每次真实触摸必须带动镜头').toBeGreaterThan(10);
  }
}

test('小镇连续手指拖动镜头的帧率和浏览器开销 @town', async ({ page }) => {
  await openScene(page, 'town');
  await expect(page.locator('.town-bus')).toHaveCount(4);
  await pan(page, 'normal');
  if (isolate) for (const [name, selector] of controls) {
    const hide = isolation !== '1';
    const rule = name === 'filters' ? 'filter: none !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important;'
      : hide ? 'display: none !important;' : 'opacity: 0 !important;';
    const targets = page.locator(selector);
    await expect(targets.first()).toBeAttached();
    const style = await page.addStyleTag({ content: selector + ' { ' + rule + ' }' });
    try {
      if (name === 'filters') {
        for (const filter of filters) {
          await expect(page.locator(filter).first()).toHaveCSS('backdrop-filter', 'none');
        }
      } else {
        const effective = await targets.evaluateAll((els, hidden) => els.length > 0 && els.every(el => {
          const css = getComputedStyle(el);
          return hidden ? css.display === 'none' : css.opacity === '0';
        }), hide);
        expect(effective, '确认本轮临时隔离生效 ' + name).toBe(true);
      }
      await pan(page, hide ? 'no-' + name : name);
    } finally {
      await style.evaluate(el => { el.parentNode?.removeChild(el); });
    }
  }
  if (isolate) await pan(page, 'normal-warm');
  const shots = process.env.PLAN48_SHOTS;
  if (shots) {
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: join(shots, 'town-pan-street.png') });
  }
});
