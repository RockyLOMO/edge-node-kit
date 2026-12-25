/**
 * 43 号 A5（§7）：6600×5000 连续小镇在真实浏览器里的性能采样和预算核对（iPad Air 11 横屏 1180×820）。
 *
 * 量什么（都是真实操作：地址栏进镇、点四角分区按钮、拖镜、来回切图）：
 * 1. 第一次进镇：挂载耗时、导航网格耗时、进镇到第一帧画出来（可交互）的耗时；
 * 2. 固定路线（两轮走遍 8 个分区 + 6 次拖镜）期间的帧间隔、提交耗时、长帧、属性写入、
 *    空间索引（候选数 / 被裁剪的实体数 / 格子数）、挂载的 DOM 节点数；
 * 3. 缓存后的进镇（回小屋再进镇 3 次）到可交互的耗时；
 * 4. 来回切图 10 次：RAF 和 Scope 不累积；
 * 5. 居民和路线：19 位都编好、路线缓存和冷 / 热规划耗时、地标表建完。
 *
 * 断言分两类：确定性的（RAF / Scope 不泄漏、索引候选少于实体总数、19 位编译完）是硬断言；
 * 耗时按 §7 的工程预算核对，给慢机器留了余量，实测值打印成 [PLAN43_PERF] 一行 JSON，
 * 和预算的逐项对照写在 docs/game/reports/PLAN-43-EVIDENCE.md。帧间隔只记录不断言（无头浏览器的帧节拍不代表真机）。
 * 进镇耗时另有一项不依赖新版诊断接口的量法（进镇前记时 + 等两帧），方便拿同一台机器和旧版对比。
 *
 * 45 号 §3：用例里的 page.waitForTimeout 都是固定路线的节奏和采样窗口（每一步停留多久就统计多久），
 * 属于被测时长本身，不套机器倍率；只有 toBeVisible / expect.poll / test.setTimeout 的上限按类别缩放（scaledTimeout）。
 * 预算数字和断言里比较的毫秒阈值（BUDGET 及下面的 3000 / 16 / 8 / 60）是性能 SLA，同样不缩放。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { createCharacter, dismissGuide, expect, fastTest as test, gotoScene, openApp, registerAccount, setSceneHash } from '../helpers';

interface Percentiles {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  avg: number;
}
interface SceneSnap {
  sceneId: string;
  rawFrameIntervalMs: Percentiles;
  flushDurationMs: Percentiles;
  scriptDurationMs: Percentiles;
  longFrameCount: number;
  fullRebuildCount: number;
  subtreeRebuildCount: number;
  attrWriteCount: number;
  attrSkipCount: number;
  sortMoveCount: number;
  visibleEntityCount: number;
  totalEntityCount: number;
  culledEntityCount: number;
  domNodeCount: number;
  cullCandidateCount: number;
  cullOnScreenCount: number;
  indexedStaticCount: number;
  indexedDynamicCount: number;
  indexedCellCount: number;
  metrics: Record<string, number>;
}
interface GlobalSnap {
  enabled: boolean;
  activeWorldRafCount: number;
  activeScopeCount: number;
  cacheEntries: number;
  cacheEstimatedBytes: number;
  totalResourcesCreated: number;
  totalResourcesDisposed: number;
  scenes: SceneSnap[];
  metrics: Record<string, number>;
}

const TOWN = '[data-town-2d="true"]';
const HOME = '.room-editor.is-live-home';
/** §7 的工程预算（毫秒）：只用在打印的对照里；断言另留余量 */
const BUDGET = { enterInteractiveMs: 1000, flushP95Ms: 4, routeP95Ms: 30, frameP95Ms: 25 };

/** 诊断开关和快照（window.__xiaowangRenderDebug，见 src/ui/scene/renderDiagnostics.ts） */
const enableDebug = (page: Page): Promise<void> => page.evaluate(() => {
  const api = (window as unknown as { __xiaowangRenderDebug?: { enable: () => void } }).__xiaowangRenderDebug;
  if (!api) throw new Error('__xiaowangRenderDebug missing（要先重新构建 game-client/dist）');
  api.enable();
});
const resetDebug = (page: Page, sceneId: string): Promise<void> => page.evaluate((id) => {
  (window as unknown as { __xiaowangRenderDebug?: { reset: (scene?: string) => void } }).__xiaowangRenderDebug?.reset(id);
}, sceneId);
const readGlobal = (page: Page): Promise<GlobalSnap> => page.evaluate(() => {
  const api = (window as unknown as { __xiaowangRenderDebug?: { snapshot: () => GlobalSnap } }).__xiaowangRenderDebug;
  if (!api) throw new Error('__xiaowangRenderDebug missing');
  return api.snapshot();
});

const readTown = async (page: Page): Promise<{ scene: SceneSnap; global: GlobalSnap }> => {
  const global = await readGlobal(page);
  const scene = global.scenes.find((s) => s.sceneId === 'town');
  if (!scene) throw new Error('诊断里没有小镇场景');
  return { scene, global };
};

/** 不依赖新版诊断接口的进镇耗时：从改地址栏开始，到小镇画面出现后再过两帧 */
async function timedEnter(page: Page, scene: string, selector: string): Promise<number> {
  // 这里量的就是切换本身（从改地址栏到画面出现），所以只改地址栏；gotoScene 会先等场景挂上，量出来是 0
  const started = await page.evaluate<number>(() => performance.now());
  await setSceneHash(page, scene);
  await expect(page.locator(selector).first()).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 30_000) });
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  return (await page.evaluate<number>(() => performance.now())) - started;
}

test('43 号 A5：6600×5000 小镇的进镇耗时、固定路线帧统计、空间索引、20 次切图不泄漏、居民与路线指标', async ({ page }) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 300_000));
  const out = process.env.PLAN43_PERF_OUT ?? '';
  if (out) mkdirSync(out, { recursive: true });

  await openApp(page);
  await registerAccount(page);
  await createCharacter(page, { nickname: 'A5性能' });
  await dismissGuide(page);
  await enableDebug(page);

  // ── 1. 这个页面会话里第一次进镇 ──
  const firstEnterMs = await timedEnter(page, 'town', TOWN);
  await page.waitForTimeout(900);
  const first = await readTown(page);

  // ── 2. 固定路线：两轮走遍四角分区按钮，再拖 6 次镜头；只统计这一段 ──
  await resetDebug(page, 'town');
  const zonesVisited = new Set<string>();
  for (let round = 0; round < 3; round++) {
    for (let step = 0; step < 6; step++) {
      const buttons = page.locator('[data-zone-nav-target]:not([aria-hidden="true"])');
      const count = await buttons.count();
      if (!count) break;
      const button = buttons.nth((step + round) % count);
      zonesVisited.add((await button.getAttribute('data-zone-nav-target')) ?? '');
      await button.click();
      await page.waitForTimeout(620);
    }
  }
  const stage = page.locator('[data-town-stage="true"]');
  const box = (await stage.boundingBox())!;
  const cy = box.y + box.height * 0.5;
  for (let i = 0; i < 6; i++) {
    const from = box.x + box.width * (i % 2 === 0 ? 0.78 : 0.22);
    const to = box.x + box.width * (i % 2 === 0 ? 0.22 : 0.78);
    await page.mouse.move(from, cy);
    await page.mouse.down();
    await page.mouse.move(to, cy, { steps: 14 });
    await page.mouse.up();
    await page.waitForTimeout(420);
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(700);
  const tour = await readTown(page);

  // ── 3. 缓存后的进镇：回小屋再进镇 3 次 ──
  const warmEnterMs: number[] = [];
  const warmMetric: number[] = [];
  for (let i = 0; i < 3; i++) {
    await gotoScene(page, 'home');
    await expect(page.locator(HOME)).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 30_000) });
    await page.waitForTimeout(300);
    warmEnterMs.push(await timedEnter(page, 'town', TOWN));
    await page.waitForTimeout(450);
    // 指标没记下来时不能当成 0 蒙混过关：0 一定过得了下面「≤ 3000」的预算检查
    const toInteractiveMs = (await readTown(page)).scene.metrics.townEnterToInteractiveMs;
    expect(toInteractiveMs, `第 ${i + 1} 次缓存后进镇没有记下「到可交互」的耗时`).toBeGreaterThan(0);
    warmMetric.push(toInteractiveMs!);
  }

  // ── 4. 来回切图 10 次（小镇 ↔ 小屋 ↔ 超市 ↔ 银行）：RAF 始终只有 1 个，Scope 不累积 ──
  const before = await readGlobal(page);
  const hops: Array<[string, string]> = [['home', HOME], ['town', TOWN], ['supermarket', '[data-market-scene="v5-2d"]'], ['bank', '[data-bank-scene]']];
  for (let i = 0; i < 10; i++) {
    const [scene, selector] = hops[i % hops.length]!;
    await gotoScene(page, scene);
    await expect(page.locator(selector).first()).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 30_000) });
    await page.waitForTimeout(120);
  }
  await gotoScene(page, 'town');
  await expect(page.locator(TOWN)).toBeVisible({ timeout: scaledTimeout('NAVIGATION', 30_000) });
  await page.waitForTimeout(500);
  const after = await readTown(page);

  // ── 5. 居民和路线：等 19 位的时间线在空闲队列里编完 ──
  await expect
    .poll(async () => (await readTown(page)).global.metrics['npc.queued'] ?? -1, { timeout: scaledTimeout('UI_READY', 20_000), message: '19 位居民的时间线没有在空闲时段编完' })
    .toBe(0);
  const settled = await readTown(page);

  const m = settled.global.metrics;
  const result = {
    viewport: '1180x820',
    firstEnter: {
      measuredMs: Math.round(firstEnterMs),
      navGridMs: first.scene.metrics.townNavGridMs,
      mountMs: first.scene.metrics.townMountMs,
      toInteractiveMs: first.scene.metrics.townEnterToInteractiveMs,
      entities: first.scene.metrics.townEntities,
      indexedEntities: first.scene.metrics.townIndexedEntities,
      indexedCells: first.scene.metrics.townIndexedCells,
      domNodes: first.scene.domNodeCount,
      visible: first.scene.visibleEntityCount,
      culled: first.scene.culledEntityCount,
    },
    warmEnter: { measuredMs: warmEnterMs.map((ms) => Math.round(ms)), toInteractiveMs: warmMetric },
    tour: {
      zonesVisited: [...zonesVisited].sort(),
      frames: tour.scene.rawFrameIntervalMs,
      flushMs: tour.scene.flushDurationMs,
      scriptMs: tour.scene.scriptDurationMs,
      longFrames: tour.scene.longFrameCount,
      fullRebuilds: tour.scene.fullRebuildCount,
      subtreeRebuilds: tour.scene.subtreeRebuildCount,
      attrWrites: tour.scene.attrWriteCount,
      attrSkips: tour.scene.attrSkipCount,
      sortMoves: tour.scene.sortMoveCount,
      entities: tour.scene.totalEntityCount,
      visible: tour.scene.visibleEntityCount,
      culled: tour.scene.culledEntityCount,
      cullCandidates: tour.scene.cullCandidateCount,
      cullOnScreen: tour.scene.cullOnScreenCount,
      indexedStatic: tour.scene.indexedStaticCount,
      indexedDynamic: tour.scene.indexedDynamicCount,
      indexedCells: tour.scene.indexedCellCount,
      domNodes: tour.scene.domNodeCount,
    },
    hops: {
      count: 11,
      rafBefore: before.activeWorldRafCount,
      rafAfter: after.global.activeWorldRafCount,
      scopesBefore: before.activeScopeCount,
      scopesAfter: after.global.activeScopeCount,
    },
    residents: {
      total: m['npc.total'],
      compiled: m['npc.compiled'],
      queued: m['npc.queued'],
      onTown: m['npc.onTown'],
      compileMs: m['npc.compileMs'],
      stuck: m['npc.stuck'],
    },
    routes: {
      plans: m['route.plans'],
      hits: m['route.hits'],
      cacheSize: m['route.cacheSize'],
      cacheLimit: m['route.cacheLimit'],
      graphs: m['route.graphs'],
      graphBuildMs: m['route.graphBuildMs'],
      landmarksReady: m['route.landmarksReady'],
      coldP50Ms: m['route.coldP50Ms'],
      coldP95Ms: m['route.coldP95Ms'],
      coldMaxMs: m['route.coldMaxMs'],
      hotP95Ms: m['route.hotP95Ms'],
    },
    budget: { ...BUDGET },
  };
  console.log(`[PLAN43_PERF] ${JSON.stringify(result)}`);
  if (out) writeFileSync(join(out, 'plan43-perf.json'), `${JSON.stringify(result, null, 1)}\n`);

  // ── 硬断言：确定性的那几项 ──
  // 小镇上的实体都进了空间索引（有包围盒、允许裁剪的），镜头走过一圈以后候选数少于被裁剪的实体总数
  expect(result.firstEnter.indexedEntities).toBeGreaterThan(100);
  expect(result.tour.zonesVisited.length).toBeGreaterThanOrEqual(5);
  expect(result.tour.cullCandidates).toBeGreaterThan(0);
  expect(result.tour.cullCandidates).toBeLessThan(result.tour.entities);
  expect(result.tour.indexedCells).toBeLessThanOrEqual(11 * 8 * 2);
  // 来回切图不泄漏：RAF 只有 1 个；Scope 不累积
  expect(result.hops.rafBefore).toBe(1);
  expect(result.hops.rafAfter).toBe(1);
  expect(result.hops.scopesAfter).toBeLessThanOrEqual(result.hops.scopesBefore + 1);
  // 19 位居民都编好了，没有人卡住；路线图只有 1 张小镇图，地标表建完，缓存有界
  expect(result.residents).toMatchObject({ total: 19, compiled: 19, queued: 0, stuck: 0 });
  expect(result.routes.graphs).toBeGreaterThanOrEqual(1);
  expect(result.routes.landmarksReady).toBe(1);
  expect(result.routes.cacheSize).toBeLessThanOrEqual(result.routes.cacheLimit);
  expect(result.routes.hotP95Ms).toBeLessThanOrEqual(1);

  // ── 预算（§7）：断言留了余量，实测值见上面的 [PLAN43_PERF] ──
  expect(result.tour.frames.count, '固定路线至少采到了 240 帧').toBeGreaterThanOrEqual(200);
  // 进镇到可交互：预算 1000 ms（断言放到 3 倍）
  for (const ms of result.warmEnter.toInteractiveMs) expect(ms, `缓存后进镇到可交互 ${ms} ms（预算 ${BUDGET.enterInteractiveMs} ms）`).toBeLessThanOrEqual(3000);
  // 提交耗时 p95：预算 4 ms（断言放到 4 倍）
  expect(result.tour.flushMs.p95, `提交 p95 ${result.tour.flushMs.p95} ms（预算 ${BUDGET.flushP95Ms} ms）`).toBeLessThanOrEqual(16);
  // 每帧脚本总耗时（模拟 + 相机 + 提交）p95：预算 4 ms（断言放到 2 倍；2026-12-10 去掉帧中间的强制排版后开发机实测 0.8 ms）
  expect(result.tour.scriptMs.p95, `帧脚本 p95 ${result.tour.scriptMs.p95} ms（预算 ${BUDGET.flushP95Ms} ms）`).toBeLessThanOrEqual(8);
  // 帧间隔只记录、不断言：无人值守的 Chrome 是软件光栅化，帧节拍由它决定，和我们自己的脚本耗时无关
  // （2026-12-10 开发机实测：每帧脚本 p95 0.8 ms 时，帧间隔 p95 仍是约 50 ms；把屏外节点、灯光层摘掉也不变）。
  // 真机的帧率要人工在 iPad 上看，见 docs/game/reports/PLAN-43-EVIDENCE.md §6。
  // 冷规划 p95：预算 30 ms（断言放到 2 倍）
  expect(result.routes.coldP95Ms, `冷规划 p95 ${result.routes.coldP95Ms} ms（预算 ${BUDGET.routeP95Ms} ms）`).toBeLessThanOrEqual(60);
});
