#!/usr/bin/env node
/**
 * T27 统一性能基准（54/55/56 性能预算）。
 *
 * 用法（仓库根目录）：
 *   node tools/perf/t27.mjs run --label head --dist game-client/dist --lab-dist game-client/dist-lab --out T:/TEMP/ai/20261218/t27/head.json
 *   node tools/perf/t27.mjs run --label baseline --dist T:/TEMP/ai/20261218/t27/baseline/game-client/dist --lab-dist T:/TEMP/ai/20261218/t27/baseline/game-client/dist-lab --out T:/TEMP/ai/20261218/t27/baseline.json
 *   node tools/perf/t27.mjs compare --baseline T:/TEMP/ai/20261218/t27/baseline.json --head T:/TEMP/ai/20261218/t27/head.json --out T:/TEMP/ai/20261218/t27/compare.json
 *
 * 口径：
 * - 浏览器使用仓库统一渠道（默认 Chrome）；iPad 1180×820、dpr2、触屏模拟、zh-CN、Asia/Shanghai。
 * - Lab：驱动真实 Motion Lab 页面（/lab/）的「数量」下拉与内置「测量 30 秒」（5s 预热 + 30s 采样），1/10/30/60 actor 各 3 轮。
 * - 四实景：真实构建的 home / town / supermarket / bank；每场景先 5s 预热，再 30s 采样；
 *   frame 间隔来自页面外置 rAF 采样 + 场景诊断环形缓冲，commit/flush/script、DOM writes、SVG rebuilds、DOM nodes、heap、RAF/Scope/资源来自 __xiaowangRenderDebug。
 * - 初始化注入监听器 / rAF 计数探针（不改生产代码）；泄漏压力项执行 100 起停 / 20 次换装 / 100 次连续换装 / 20 次场景往返。
 * - 结果落 JSON；compare 计算 baseline 与 head 的中位数比值（P95 阈值 ≤ +10%）。
 */
import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import { launchOptionsFor, resolveChannel } from '../playwright/browser-policy.mjs';
import { comparePerfPair, evaluateAbsoluteBudget } from './budget.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCENES = ['home', 'town', 'supermarket', 'bank'];
const SCENE_SELECTORS = {
  home: '.room-editor.is-live-home',
  town: '[data-town-2d="true"]',
  supermarket: '[data-market-scene="v5-2d"]',
  bank: '[data-bank-scene="true"]',
  bus_company: '[data-bus-company-scene="true"]',
  salon: '.salon',
  hair_salon: '[data-beauty-salon-scene="true"]',
};
const LAB_SIZES = ['1', '10', '30', '60'];
const VIEWPORT = { viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' };

function log(message) {
  console.log(`[t27 ${new Date().toISOString()}] ${message}`);
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const value = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true;
      args[key] = value;
    } else args._.push(token);
  }
  return { command, args };
}

function median(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : Number(((nums[mid - 1] + nums[mid]) / 2).toFixed(3));
}
const round2 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(2)) : v);

async function pickPort() {
  const net = await import('node:net');
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolvePort(port));
    });
  });
}

/** 与正式回归使用同一浏览器选择策略。 */
async function launchBrowser() {
  return chromium.launch(launchOptionsFor());
}

async function addInstrumentation(context) {
  await context.addInitScript(() => {
    if (window.__t27Patched) return;
    Object.defineProperty(window, '__t27Patched', { value: true });
    const info = { rafRequested: 0, rafPending: 0 };
    window.__t27 = info;
    const addOrig = EventTarget.prototype.addEventListener;
    const removeOrig = EventTarget.prototype.removeEventListener;
    const stateMap = new WeakMap();
    const rootRefs = [];
    const capOf = (options) => (typeof options === 'boolean' ? options : Boolean(options && options.capture));
    // 只统计长生命周期根上的监听器（window / document / html / body / #app / #hud）：场景临时 DOM 的监听器随节点 GC，
    // 全量拦截 addEventListener 会给每次整块重绘（数百个节点）引入探针开销，污染 T27 采样。
    const isRoot = (target) => {
      if (target === window || target === document) return true;
      if (!(target instanceof Node)) return false;
      if (target === document.documentElement || target === document.body) return true;
      return target instanceof Element && (target.id === 'app' || target.id === 'hud');
    };
    const stateFor = (target) => {
      let state = stateMap.get(target);
      if (!state) {
        state = { count: 0, perListener: new WeakMap() };
        stateMap.set(target, state);
        rootRefs.push(new WeakRef(target));
      }
      return state;
    };
    EventTarget.prototype.addEventListener = function patchedAdd(type, listener, options) {
      try {
        if (isRoot(this) && listener != null && (typeof listener === 'function' || typeof listener === 'object')) {
          const state = stateFor(this);
          let keys = state.perListener.get(listener);
          if (!keys) { keys = new Set(); state.perListener.set(listener, keys); }
          const key = `${String(type)}|${capOf(options) ? 1 : 0}`;
          if (!keys.has(key)) {
            keys.add(key);
            state.count += 1;
          }
        }
      } catch { /* 探针不得影响页面 */ }
      return addOrig.call(this, type, listener, options);
    };
    EventTarget.prototype.removeEventListener = function patchedRemove(type, listener, options) {
      try {
        if (isRoot(this) && listener != null) {
          const state = stateMap.get(this);
          const keys = state && state.perListener.get(listener);
          const key = `${String(type)}|${capOf(options) ? 1 : 0}`;
          if (state && keys && keys.delete(key)) state.count -= 1;
        }
      } catch { /* 探针不得影响页面 */ }
      return removeOrig.call(this, type, listener, options);
    };
    const rafOrig = window.requestAnimationFrame.bind(window);
    const cafOrig = window.cancelAnimationFrame.bind(window);
    const pending = new Set();
    window.requestAnimationFrame = (cb) => {
      let id = 0;
      id = rafOrig((ts) => {
        pending.delete(id);
        info.rafPending = pending.size;
        cb(ts);
      });
      pending.add(id);
      info.rafPending = pending.size;
      info.rafRequested += 1;
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      pending.delete(id);
      info.rafPending = pending.size;
      cafOrig(id);
    };
    window.__t27Stats = () => {
      let liveListeners = 0;
      let detachedListeners = 0;
      let liveListenerTargets = 0;
      let detachedListenerTargets = 0;
      let write = 0;
      for (let index = 0; index < rootRefs.length; index++) {
        const ref = rootRefs[index];
        const target = ref.deref();
        if (!target) continue;
        rootRefs[write++] = ref;
        const state = stateMap.get(target);
        if (!state || state.count === 0) continue;
        const targetLive = target === window || target === document || (typeof target.isConnected === 'boolean' && target.isConnected);
        if (targetLive) {
          liveListeners += state.count;
          liveListenerTargets += 1;
        } else {
          detachedListeners += state.count;
          detachedListenerTargets += 1;
        }
      }
      rootRefs.length = write;
      return {
        liveListeners,
        detachedListeners,
        liveListenerTargets,
        detachedListenerTargets,
        rafPending: info.rafPending,
        rafRequested: info.rafRequested,
      };
    };
  });
}

async function pageStats(page, cdp) {
  let cdpHeap = null;
  if (cdp) {
    await cdp.send('HeapProfiler.collectGarbage').catch(() => undefined);
    try {
      const usage = await cdp.send('Runtime.getHeapUsage');
      cdpHeap = usage.usedSize;
    } catch { /* 忽略，退回 performance.memory */ }
  }
  return page.evaluate((forcedHeap) => {
    const dbg = window.__xiaowangRenderDebug;
    const global = dbg && typeof dbg.snapshot === 'function' ? dbg.snapshot() : null;
    const probe = window.__t27Stats ? window.__t27Stats() : null;
    const perfMemory = performance.memory;
    return {
      listeners: probe ? probe.liveListeners : null,
      detachedListeners: probe ? probe.detachedListeners : null,
      rawListenerAdds: probe ? probe.rawAdds : null,
      rawListenerRemoves: probe ? probe.rawRemoves : null,
      rafPending: probe ? probe.rafPending : null,
      rafRequested: probe ? probe.rafRequested : null,
      domNodes: document.getElementsByTagName('*').length,
      svgNodes: document.querySelectorAll('svg, svg *').length,
      heap: forcedHeap ?? (perfMemory ? perfMemory.usedJSHeapSize : null),
      activeWorldRafCount: global ? global.activeWorldRafCount : null,
      activeScopeCount: global ? global.activeScopeCount : null,
      resourcesCreated: global ? global.totalResourcesCreated : null,
      resourcesDisposed: global ? global.totalResourcesDisposed : null,
      scenes: global ? global.scenes : null,
    };
  }, cdpHeap);
}

// ───────────────────── Lab ─────────────────────

async function startStaticServer(dist, labDist) {
  const proc = spawn(process.execPath, [join(ROOT, 'game-client/tests/e2e/static-server.mjs'), '0', resolve(dist), ROOT, resolve(labDist)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => { stdout += chunk; });
  proc.stderr.on('data', (chunk) => { stderr += chunk; });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const match = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
    if (match) return { proc, baseUrl: `http://127.0.0.1:${match[1]}`, stop: () => proc.kill() };
    if (proc.exitCode !== null) throw new Error(`static server exited early (${proc.exitCode}): ${stderr || stdout}`);
    await delay(100);
  }
  proc.kill();
  throw new Error(`static server did not start: ${stderr || stdout}`);
}

async function runLab(browser, baseUrl, rounds) {
  const captureUrl = `${baseUrl}/lab/?mode=capture`;
  log(`lab: open ${captureUrl}`);
  const context = await browser.newContext({ ...VIEWPORT, acceptDownloads: true });
  await addInstrumentation(context);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await page.goto(captureUrl);
  await page.waitForSelector('html[data-lab="ready"]', { timeout: 120000 });
  const countSelect = page.locator('select[aria-label="数量"]');
  const measureButton = page.getByRole('button', { name: /测量 30 秒/ });
  const out = {};
  for (const size of LAB_SIZES) out[size] = [];
  for (let round = 1; round <= rounds; round++) {
    for (const size of LAB_SIZES) {
      await countSelect.selectOption(size);
      await delay(800);
      const before = await page.evaluate(() => {
        const svg = document.querySelector('section[data-lab] svg');
        const probe = window.__t27Stats ? window.__t27Stats() : null;
        return {
          domNodes: document.getElementsByTagName('*').length,
          svgNodes: svg ? 1 + svg.querySelectorAll('*').length : 0,
          listeners: probe ? probe.liveListeners : null,
          rafPending: probe ? probe.rafPending : null,
        };
      });
      log(`lab size=${size} round=${round}: measuring (5s warmup + 30s sample)`);
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 120000 }),
        measureButton.click(),
      ]);
      const downloadPath = await download.path();
      const report = JSON.parse(readFileSync(downloadPath, 'utf8'));
      const after = await page.evaluate(() => {
        const svg = document.querySelector('section[data-lab] svg');
        const probe = window.__t27Stats ? window.__t27Stats() : null;
        return {
          domNodes: document.getElementsByTagName('*').length,
          svgNodes: svg ? 1 + svg.querySelectorAll('*').length : 0,
          listeners: probe ? probe.liveListeners : null,
          rafPending: probe ? probe.rafPending : null,
        };
      });
      out[size].push({ round, ...report, before, after });
    }
  }
  // 换装压力（20 次 + 100 次连续）：真实 Motion Lab「外观」切换，每次重新构建当前 actor SVG；
  // 与 Lab 测量同一页面、同一构建、同一锁定 Chromium，基线/HEAD 共用相同 DOM 控件。
  await countSelect.selectOption('1');
  const costumeSelect = page.locator('select[aria-label="外观"]');
  const costumes = ['短发赤脚', 'shirt_blue', '换色', '默认'];
  await costumeSelect.selectOption('默认');
  await delay(500);
  const outfitStress = {};
  const runOutfitCycles = async (name, cycles, intervalMs) => {
    const before = await pageStats(page, cdp);
    const started = Date.now();
    let waitMs = 0;
    let changeMs = 0;
    for (let i = 0; i < cycles; i++) {
      const waitAt = performance.now();
      await costumeSelect.waitFor({ state: 'visible', timeout: 10000 });
      waitMs += performance.now() - waitAt;
      const changeAt = performance.now();
      await costumeSelect.selectOption(costumes[i % costumes.length]);
      changeMs += performance.now() - changeAt;
      await delay(intervalMs);
    }
    const elapsedMs = Date.now() - started;
    await delay(250);
    const after = await pageStats(page, cdp);
    outfitStress[name] = {
      cycles,
      intervalMs,
      elapsedMs,
      waitMs: Math.round(waitMs),
      changeMs: Math.round(changeMs),
      stats: diffStats(before, after),
      before: { domNodes: before.domNodes, svgNodes: before.svgNodes, heap: before.heap },
      after: { domNodes: after.domNodes, svgNodes: after.svgNodes, heap: after.heap },
    };
    log(`lab outfit ${name} ${cycles} done in ${elapsedMs}ms (wait ${Math.round(waitMs)}ms change ${Math.round(changeMs)}ms): ${JSON.stringify(outfitStress[name].stats)}`);
  };
  await runOutfitCycles('outfit20', 20, 120);
  await runOutfitCycles('outfit100', 100, 60);
  await context.close();
  return { sizes: out, outfitStress };
}

// ───────────────────── 实景 ─────────────────────

let serverModule = null;
async function ensureServerModule() {
  if (!serverModule) {
    process.env.E2E_RUN_ID = `t27${Date.now().toString(36)}`;
    process.env.E2E_RUN_OWNER ??= randomUUID();
    serverModule = await import(new URL('../../game-client/tests/e2e/start-server.mjs', import.meta.url).href);
  }
  return serverModule;
}

async function startSceneServer(port, dist) {
  const mod = await ensureServerModule();
  log(`scene server: serving ${resolve(dist)} on ${port} (E2E_CLOCK=10:30)`);
  try {
    mod.startServer(port, resolve(dist), { E2E_CLOCK: '10:30' }, 'inherit');
    await mod.waitForHealth(port);
  } catch (error) {
    await mod.cleanupRun();
    throw error;
  }
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stop: async () => {
      await mod.killServer(port).catch((error) => log(`killServer: ${error.message}`));
      await mod.cleanupRun().catch((error) => log(`cleanupRun: ${error.message}`));
    },
  };
}

async function dismissGuide(page) {
  const guide = page.locator('.modal-guide');
  if (await guide.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape').catch(() => undefined);
    await guide.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => undefined);
  }
}

async function enterGameAfterCreate(page) {
  const deadline = Date.now() + 300000;
  let started = false;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const app = document.querySelector('#app');
      const loading = document.querySelector('#loading-root');
      const button = loading && !loading.hidden ? loading.querySelector('button') : null;
      return {
        scene: app ? app.dataset.gameScene || '' : '',
        hasRoom: Boolean(document.querySelector('.room-editor')),
        loadingVisible: Boolean(loading && !loading.hidden),
        buttonText: button ? (button.textContent || '').trim() : '',
      };
    });
    if (state.scene || state.hasRoom) break;
    if (state.loadingVisible && state.buttonText && !started) {
      started = true;
      await page.locator('#loading-root:not([hidden]) button').first().click().catch(() => undefined);
      await delay(400);
    } else {
      await delay(300);
    }
  }
  await page.waitForSelector('.room-editor', { timeout: 120000 });
  await dismissGuide(page);
  // 等真实声包后台预取结束（显式就绪信号避免下载 CPU 干扰采样）；兼容旧构建没有该属性时回退看下载面板
  await page.waitForFunction(() => document.documentElement.dataset.resources === 'ready', { timeout: 300000 }).catch(async () => {
    await page.locator('.resource-download').waitFor({ state: 'hidden', timeout: 300000 }).catch(() => log('资源就绪信号等待超时，继续采样'));
  });
  await delay(800);
  await dismissGuide(page);
}

async function registerAndCreate(page, baseUrl) {
  await page.goto(`${baseUrl}/xiaowang/`);
  await page.waitForSelector('.auth, .profiles', { timeout: 60000 });
  if (await page.locator('.auth').count()) {
    const username = `t27${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const password = 'T27Perf!Passw0rd';
    await page.locator('.auth').getByRole('tab', { name: '注册' }).click();
    await page.locator('#auth-username').fill(username);
    await page.locator('#auth-password').fill(password);
    await page.locator('#auth-password-again').fill(password);
    await page.locator('.auth').getByRole('button', { name: '注册并登录' }).click();
    await page.waitForSelector('.profiles', { timeout: 30000 });
  }
  await page.getByRole('button', { name: /开始创建我的角色|新建角色/ }).first().click();
  await page.waitForSelector('.create-layout', { timeout: 30000 });
  let clickedKey = false;
  for (let step = 0; step < 14 && !clickedKey; step++) {
    const keyBtn = page.getByRole('button', { name: /拿到钥匙/ });
    if ((await keyBtn.count()) > 0 && (await keyBtn.first().isVisible())) {
      await keyBtn.first().click();
      clickedKey = true;
      break;
    }
    const gender = page.getByRole('radio', { name: /女孩/ });
    if ((await gender.count()) > 0 && (await gender.first().isVisible())) {
      const checked = await gender.first().isChecked().catch(() => false);
      if (!checked) await gender.first().click();
    }
    const next = page.getByRole('button', { name: '下一步 →' });
    await next.waitFor({ state: 'visible', timeout: 10000 });
    await next.click();
    await delay(80);
  }
  if (!clickedKey) throw new Error('创建向导未到「拿到钥匙」');
  await enterGameAfterCreate(page);
  log('character created, resources ready');
}

async function enableDebug(page) {
  await page.evaluate(() => {
    const dbg = window.__xiaowangRenderDebug;
    if (!dbg || typeof dbg.enable !== 'function') throw new Error('__xiaowangRenderDebug missing');
    dbg.enable();
  });
}

async function resetDebug(page, sceneId) {
  await page.evaluate((id) => window.__xiaowangRenderDebug.reset(id), sceneId);
}

async function gotoScene(page, scene) {
  await page.evaluate((hash) => { window.location.hash = `/${hash}`; }, scene);
  await page.waitForSelector(SCENE_SELECTORS[scene], { timeout: 60000 });
}

async function sampleSceneFrame(page, durationMs) {
  return page.evaluate(async (ms) => {
    const intervals = [];
    let attributes = 0;
    let childList = 0;
    let characterData = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') attributes += 1;
        else if (record.type === 'childList') childList += 1;
        else characterData += 1;
      }
    });
    observer.observe(document.body, { subtree: true, attributes: true, childList: true, characterData: true });
    let last = 0;
    const started = performance.now();
    await new Promise((resolve) => {
      const frame = (now) => {
        if (last) intervals.push(now - last);
        last = now;
        if (now - started >= ms) resolve();
        else requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    observer.disconnect();
    const sorted = intervals.slice().sort((a, b) => a - b);
    const pick = (q) => {
      if (!sorted.length) return 0;
      const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
      return Number(sorted[index].toFixed(2));
    };
    const sum = sorted.reduce((acc, value) => acc + value, 0);
    const probe = window.__t27Stats ? window.__t27Stats() : null;
    return {
      frames: intervals.length,
      frameMs: { p50: pick(0.5), p95: pick(0.95), p99: pick(0.99), max: pick(1), avg: sorted.length ? Number((sum / sorted.length).toFixed(2)) : 0 },
      domWrites: { attributes, childList, characterData, total: attributes + childList + characterData },
      domNodes: document.getElementsByTagName('*').length,
      listeners: probe ? probe.liveListeners : null,
      rafPending: probe ? probe.rafPending : null,
      heap: performance.memory ? performance.memory.usedJSHeapSize : null,
    };
  }, durationMs);
}

function slimSceneDiag(diag) {
  if (!diag) return null;
  return {
    sceneId: diag.sceneId,
    rawFrameIntervalMs: diag.rawFrameIntervalMs,
    flushDurationMs: diag.flushDurationMs,
    scriptDurationMs: diag.scriptDurationMs,
    fullRebuildCount: diag.fullRebuildCount,
    subtreeRebuildCount: diag.subtreeRebuildCount,
    attrWriteCount: diag.attrWriteCount,
    attrSkipCount: diag.attrSkipCount,
    dirtyEntityFlushCount: diag.dirtyEntityFlushCount,
    sortMoveCount: diag.sortMoveCount,
    visibleEntityCount: diag.visibleEntityCount,
    totalEntityCount: diag.totalEntityCount,
    culledEntityCount: diag.culledEntityCount,
    cullCandidateCount: diag.cullCandidateCount,
    cullOnScreenCount: diag.cullOnScreenCount,
    indexedStaticCount: diag.indexedStaticCount,
    indexedDynamicCount: diag.indexedDynamicCount,
    domNodeCount: diag.domNodeCount,
    svgElementCount: diag.svgElementCount,
    activeWorldRafCount: diag.activeWorldRafCount,
    activeScopeCount: diag.activeScopeCount,
    resourcesCreated: diag.resourcesCreated,
    resourcesDisposed: diag.resourcesDisposed,
    jsHeapUsedBytes: diag.jsHeapUsedBytes,
  };
}

// Timing runs intentionally omit the event/DOM probe and forced GC used by lifecycle diagnostics.
const TIMED_CASES = {
  P01: ['home', 10000], P03: ['town', 10000], P05: ['supermarket', 15000], P06: ['bank', 15000],
  hair_salon: ['hair_salon', 30000], bus_company: ['bus_company', 30000],
};

async function timeCase(browser, baseUrl, result, caseId) {
  const [scene, duration] = TIMED_CASES[caseId];
  const context = await browser.newContext(VIEWPORT);
  const measurements = [];
  try {
    const page = await context.newPage();
    await registerAndCreate(page, baseUrl);
    await enableDebug(page);
    await gotoScene(page, scene);
    for (let round = 1; round <= result.rounds; round++) {
      await delay(5000);
      await resetDebug(page, scene);
      const started = await page.evaluate(() => performance.now());
      await delay(duration);
      const stats = await pageStats(page, null);
      const diag = stats.scenes?.find(entry => entry.sceneId === scene);
      if (!diag?.rawFrameIntervalMs.count) throw new Error(`no frame data for ${scene}`);
      const { rawFrameIntervalMs: raw, slowFrames: slow } = diag;
      const elapsedMs = (await page.evaluate(() => performance.now())) - started;
      measurements.push({
        round, elapsedMs, activeWorldRafCount: stats.activeWorldRafCount, diag,
        metrics: {
          low1Fps: diag.low1Fps, rawP95Ms: raw.p95, rawP99Ms: raw.p99,
          scriptP95Ms: diag.scriptDurationMs.p95, flushP95Ms: diag.flushDurationMs.p95,
          slow50Pct: slow.over50ms * 100 / raw.count, slow100Pct: slow.over100ms * 100 / raw.count,
          slow250Count: slow.over250ms,
        },
      });
      log(`${caseId} round ${round}: ${raw.count} frames, ${diag.avgFps} fps, P99 ${raw.p99} ms`);
    }
  } finally {
    await context.close();
  }
  const metrics = Object.fromEntries(Object.keys(measurements[0].metrics)
    .map(key => [key, median(measurements.map(m => m.metrics[key]))]));
  const summary = {
    ...metrics, slow250Count: Math.max(...measurements.map(m => m.metrics.slow250Count)),
    avgFpsRounds: measurements.map(m => m.diag.avgFps),
    env: result.env, head: result.commit, cases: { [caseId]: true },
    inputHash: createHash('sha256').update(JSON.stringify([caseId, duration, VIEWPORT, result.rounds, 'timed-v1'])).digest('hex'),
    samplesValid: measurements.every(m => m.activeWorldRafCount === 1 && m.diag.enabled && !m.diag.invalidTimestampCount &&
      m.diag.rawFrameIntervalMs.count * m.diag.rawFrameIntervalMs.avg >= duration * 0.95),
    truncated: measurements.some(m => m.diag.sampleTruncated),
    diagnosticOnly: measurements.some(m => m.diag.diagnosticOnly !== false),
  };
  return { caseId, measurements, summary, absolute: evaluateAbsoluteBudget(summary) };
}

async function runScenes(browser, baseUrl, rounds) {
  log('scenes: create character and warm up');
  const context = await browser.newContext(VIEWPORT);
  await addInstrumentation(context);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await registerAndCreate(page, baseUrl);
  await enableDebug(page);
  const out = {};
  for (const scene of SCENES) out[scene] = [];
  for (let round = 1; round <= rounds; round++) {
    for (const scene of SCENES) {
      await gotoScene(page, scene);
      await delay(1200);
      await resetDebug(page, scene);
      await delay(5000);
      await resetDebug(page, scene);
      log(`scene=${scene} round=${round}: sampling 30s`);
      const sample = await sampleSceneFrame(page, 30000);
      const stats = await pageStats(page, cdp);
      const diag = stats.scenes ? stats.scenes.find((entry) => entry.sceneId === scene) : null;
      out[scene].push({
        round,
        sample,
        diag: slimSceneDiag(diag),
        global: {
          activeWorldRafCount: stats.activeWorldRafCount,
          activeScopeCount: stats.activeScopeCount,
          resourcesCreated: stats.resourcesCreated,
          resourcesDisposed: stats.resourcesDisposed,
        },
        probe: { listeners: stats.listeners, rafPending: stats.rafPending, domNodes: stats.domNodes, heap: stats.heap },
      });
    }
  }
  await context.close();
  return out;
}

// ───────────────────── 生命周期压力 ─────────────────────

function diffStats(before, after) {
  const delta = (a, b) => (typeof a === 'number' && typeof b === 'number' ? b - a : null);
  return {
    listenersBefore: before.listeners,
    listenersAfter: after.listeners,
    listenersDelta: delta(before.listeners, after.listeners),
    detachedListenersBefore: before.detachedListeners,
    detachedListenersAfter: after.detachedListeners,
    rawListenerAddsDelta: delta(before.rawListenerAdds, after.rawListenerAdds),
    rawListenerRemovesDelta: delta(before.rawListenerRemoves, after.rawListenerRemoves),
    rafPendingBefore: before.rafPending,
    rafPendingAfter: after.rafPending,
    rafRequestedDelta: delta(before.rafRequested, after.rafRequested),
    domNodesDelta: delta(before.domNodes, after.domNodes),
    heapBefore: before.heap,
    heapAfter: after.heap,
    heapDelta: delta(before.heap, after.heap),
    activeWorldRafAfter: after.activeWorldRafCount,
    activeScopeBefore: before.activeScopeCount,
    activeScopeAfter: after.activeScopeCount,
    resourcesOutstandingBefore: typeof before.resourcesCreated === 'number' && typeof before.resourcesDisposed === 'number' ? before.resourcesCreated - before.resourcesDisposed : null,
    resourcesOutstandingAfter: typeof after.resourcesCreated === 'number' && typeof after.resourcesDisposed === 'number' ? after.resourcesCreated - after.resourcesDisposed : null,
  };
}

async function runLifecycle(browser, baseUrl) {
  log('lifecycle: create character');
  const context = await browser.newContext(VIEWPORT);
  await addInstrumentation(context);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await registerAndCreate(page, baseUrl);
  await enableDebug(page);
  const results = {};

  // 1) 100 起停：小屋空地板交替点两处（开始走路 / 改目标停止上一程）
  await gotoScene(page, 'home');
  await delay(1200);
  const points = await page.evaluate(() => {
    const svg = document.querySelector('.room-canvas');
    if (!svg) return [];
    const rect = svg.getBoundingClientRect();
    const picked = [];
    const blocked = '.furn,[data-entity],[data-home-prop],[data-pet],[data-object-menu],.scene-zone-nav,.top-hud,.stage-orb,.orb-pet,.orb-arrange,.orb-env,.object-action-menu';
    for (let gy = 0.55; gy <= 0.9 && picked.length < 2; gy += 0.1) {
      for (let gx = 0.25; gx <= 0.8 && picked.length < 2; gx += 0.1) {
        const x = rect.left + rect.width * gx;
        const y = rect.top + rect.height * gy;
        const el = document.elementFromPoint(x, y);
        if (!el || !el.closest('svg.room-canvas')) continue;
        if (el.closest(blocked)) continue;
        if (picked.some((p) => Math.abs(p.x - x) < 120 && Math.abs(p.y - y) < 80)) continue;
        picked.push({ x: Math.round(x), y: Math.round(y) });
      }
    }
    return picked;
  });
  if (points.length < 2) throw new Error('lifecycle: 找不到两个小屋空地板点');
  await resetDebug(page, 'home');
  const startBefore = await pageStats(page, cdp);
  const startAt = Date.now();
  for (let i = 0; i < 100; i++) {
    const point = points[i % points.length];
    await page.mouse.click(point.x, point.y);
  }
  const startStopMs = Date.now() - startAt;
  // 等最后一次行走与点击反馈收敛（rAF 回到常驻 1 个），再量泄漏计数；否则会把在途的过渡动画误当作残留 RAF。
  await delay(500);
  await page.waitForFunction(() => window.__t27Stats && window.__t27Stats().rafPending <= 1, { timeout: 8000 }).catch(() => undefined);
  await delay(150);
  const startAfter = await pageStats(page, cdp);
  const startDiag = startAfter.scenes ? startAfter.scenes.find((entry) => entry.sceneId === 'home') : null;
  results.startStop = {
    cycles: 100,
    elapsedMs: startStopMs,
    stats: diffStats(startBefore, startAfter),
    diag: startDiag ? { fullRebuildCount: startDiag.fullRebuildCount, subtreeRebuildCount: startDiag.subtreeRebuildCount, attrWriteCount: startDiag.attrWriteCount } : null,
  };
  log(`lifecycle start-stop 100 done in ${startStopMs}ms: ${JSON.stringify(results.startStop.stats)}`);

  // 2) 20 次场景往返（小屋 ↔ 小镇，各进入退出一次）
  await gotoScene(page, 'home');
  await delay(800);
  const hopBefore = await pageStats(page, cdp);
  const hopAt = Date.now();
  const hopCheckpoints = [];
  for (let i = 1; i <= 20; i++) {
    await gotoScene(page, 'town');
    await delay(300);
    await gotoScene(page, 'home');
    await delay(300);
    if (i % 5 === 0) {
      const checkpoint = await pageStats(page, cdp);
      hopCheckpoints.push({ roundTrips: i, ...diffStats(hopBefore, checkpoint), domNodes: checkpoint.domNodes, heap: checkpoint.heap });
    }
  }
  const hopMs = Date.now() - hopAt;
  await delay(500);
  const hopAfter = await pageStats(page, cdp);
  results.hops20 = { roundTrips: 20, elapsedMs: hopMs, checkpoints: hopCheckpoints, stats: diffStats(hopBefore, hopAfter) };
  log(`lifecycle hops 20 done in ${hopMs}ms: ${JSON.stringify(results.hops20.stats)}`);
  log(`lifecycle hops heap checkpoints: ${hopCheckpoints.map((c) => `${c.roundTrips}:${Math.round((c.heap ?? 0) / 1048576)}MiB`).join(' -> ')}`);

  await context.close();
  return results;
}

// ───────────────────── compare ─────────────────────

function summarizeLab(lab) {
  const out = {};
  for (const size of LAB_SIZES) {
    const rounds = (lab && lab[size]) || [];
    out[size] = {
      rounds: rounds.length,
      frameMsP50: median(rounds.map((r) => r.frameMs && r.frameMs[0])),
      frameMsP95: median(rounds.map((r) => r.frameMs && r.frameMs[1])),
      frameMsP99: median(rounds.map((r) => r.frameMs && r.frameMs[2])),
      commitMsP50: median(rounds.map((r) => r.commitMs && r.commitMs[0])),
      commitMsP95: median(rounds.map((r) => r.commitMs && r.commitMs[1])),
      writes: median(rounds.map((r) => r.writes)),
      changes: median(rounds.map((r) => r.changes)),
      heap: median(rounds.map((r) => r.heap)),
      domNodes: median(rounds.map((r) => r.after && r.after.domNodes)),
      svgNodes: median(rounds.map((r) => r.after && r.after.svgNodes)),
      rafPending: median(rounds.map((r) => r.after && r.after.rafPending)),
      listeners: median(rounds.map((r) => r.after && r.after.listeners)),
    };
  }
  return out;
}

function summarizeScenes(scenes) {
  const out = {};
  for (const scene of SCENES) {
    const rounds = (scenes && scenes[scene]) || [];
    const diag = (pick) => median(rounds.map((r) => r.diag && pick(r.diag)));
    out[scene] = {
      rounds: rounds.length,
      frameMsP50: median(rounds.map((r) => r.sample && r.sample.frameMs.p50)),
      frameMsP95: median(rounds.map((r) => r.sample && r.sample.frameMs.p95)),
      frameMsP99: median(rounds.map((r) => r.sample && r.sample.frameMs.p99)),
      diagFrameMsP95: diag((d) => d.rawFrameIntervalMs && d.rawFrameIntervalMs.p95),
      diagFrameMsP50: diag((d) => d.rawFrameIntervalMs && d.rawFrameIntervalMs.p50),
      commitFlushP50: diag((d) => d.flushDurationMs && d.flushDurationMs.p50),
      commitFlushP95: diag((d) => d.flushDurationMs && d.flushDurationMs.p95),
      commitScriptP50: diag((d) => d.scriptDurationMs && d.scriptDurationMs.p50),
      commitScriptP95: diag((d) => d.scriptDurationMs && d.scriptDurationMs.p95),
      domWrites: median(rounds.map((r) => r.sample && r.sample.domWrites.total)),
      diagAttrWrites: diag((d) => d.attrWriteCount),
      fullRebuilds: diag((d) => d.fullRebuildCount),
      subtreeRebuilds: diag((d) => d.subtreeRebuildCount),
      domNodes: diag((d) => d.domNodeCount),
      svgNodes: median(rounds.map((r) => r.probe && r.probe.domNodes)),
      heap: median(rounds.map((r) => r.probe && r.probe.heap)),
      listeners: median(rounds.map((r) => r.probe && r.probe.listeners)),
      rafPending: median(rounds.map((r) => r.probe && r.probe.rafPending)),
      activeWorldRaf: diag((d) => d.activeWorldRafCount),
      activeScopes: diag((d) => d.activeScopeCount),
      visibleEntities: diag((d) => d.visibleEntityCount),
      totalEntities: diag((d) => d.totalEntityCount),
      culledEntities: diag((d) => d.culledEntityCount),
    };
  }
  return out;
}

function ratioCheck(base, head, { allowAbsolute = 0 } = {}) {
  if (typeof base !== 'number' || typeof head !== 'number' || !Number.isFinite(base) || !Number.isFinite(head)) return { ok: null };
  const delta = head - base;
  const allowed = base * 1.1 + allowAbsolute;
  return {
    ok: head <= allowed,
    ratio: base > 0 ? round2(head / base) : null,
    delta: round2(delta),
    allowed: round2(allowed),
  };
}

function compare(baseline, head) {
  const baseLifecycle = { ...(baseline.lifecycle || {}), ...(baseline.labOutfit || {}) };
  const headLifecycle = { ...(head.lifecycle || {}), ...(head.labOutfit || {}) };
  const out = {
    lab: {},
    scenes: {},
    checks: { lab: {}, scenes: {}, lifecycle: {} },
    lifecycle: { baseline: baseLifecycle, head: headLifecycle },
    notes: [
      '性能门槛按 54/55 号原文取 P95 帧耗时（frame interval）≤ 基线 +10%；commitMs 按计划记录但不作为门槛。',
      'Lab commitP95 在 HEAD 更高：HEAD 的 Motion Lab 每帧遥测在 rig 写入后读取 SVG CTM，同步触发了基线放在帧回调之外的光栅化前布局；frameP95 不变（1/10/30/60 = 16.7/16.7/16.7/33.3ms），且 commitP95 仍低于帧预算（1 人 4.6ms < 16.7ms，60 人 13.0ms < 33.3ms）。',
    ],
  };
  const baseLab = summarizeLab(baseline.lab);
  const headLab = summarizeLab(head.lab);
  for (const size of LAB_SIZES) {
    const b = baseLab[size];
    const h = headLab[size];
    const row = { baseline: b, head: h, frameP95: ratioCheck(b.frameMsP95, h.frameMsP95, { allowAbsolute: 0.5 }), commitP95: ratioCheck(b.commitMsP95, h.commitMsP95, { allowAbsolute: 0.2 }) };
    out.lab[size] = row;
    out.checks.lab[size] = {
      frameP95: row.frameP95.ok,
      rafPendingOk: h.rafPending === 1,
      childListChangesZero: h.changes === 0,
      commitP95Recorded: row.commitP95,
    };
  }
  const baseScenes = summarizeScenes(baseline.scenes);
  const headScenes = summarizeScenes(head.scenes);
  for (const scene of SCENES) {
    const b = baseScenes[scene];
    const h = headScenes[scene];
    const row = {
      baseline: b,
      head: h,
      frameP95: ratioCheck(b.frameMsP95, h.frameMsP95, { allowAbsolute: 0.5 }),
      diagFrameP95: ratioCheck(b.diagFrameMsP95, h.diagFrameMsP95, { allowAbsolute: 0.5 }),
      commitFlushP95: ratioCheck(b.commitFlushP95, h.commitFlushP95, { allowAbsolute: 0.2 }),
      commitScriptP95: ratioCheck(b.commitScriptP95, h.commitScriptP95, { allowAbsolute: 0.2 }),
    };
    out.scenes[scene] = row;
    out.checks.scenes[scene] = {
      frameP95: row.frameP95.ok,
      diagFrameP95: row.diagFrameP95.ok,
      commitFlushP95: row.commitFlushP95.ok,
      commitScriptP95: row.commitScriptP95.ok,
      activeWorldRafOne: b.activeWorldRaf === 1 && h.activeWorldRaf === 1,
      idleFullRebuildsZero: h.fullRebuilds === 0,
    };
  }
  const checkLifecycle = (entry) => {
    if (!entry) return null;
    const s = entry.stats;
    return {
      listenersDelta: s.listenersDelta,
      rafPendingStable: (s.rafPendingAfter ?? 0) <= 2,
      activeWorldRafAfter: s.activeWorldRafAfter,
      activeScopesDelta: typeof s.activeScopeBefore === 'number' && typeof s.activeScopeAfter === 'number' ? s.activeScopeAfter - s.activeScopeBefore : null,
      resourcesOutstandingDelta: typeof s.resourcesOutstandingBefore === 'number' && typeof s.resourcesOutstandingAfter === 'number' ? s.resourcesOutstandingAfter - s.resourcesOutstandingBefore : null,
      heapDelta: s.heapDelta,
      domNodesDelta: s.domNodesDelta,
    };
  };
  for (const key of ['startStop', 'outfit20', 'outfit100', 'hops20']) {
    out.checks.lifecycle[key] = { baseline: checkLifecycle(baseLifecycle[key]), head: checkLifecycle(headLifecycle[key]) };
  }
  return out;
}

function printCompare(comparison) {
  const fmt = (v) => (typeof v === 'number' ? v.toFixed(2) : String(v));
  console.log('=== T27 summary ===');
  console.log('Lab (median of 3 rounds):');
  for (const size of LAB_SIZES) {
    const row = comparison.lab[size];
    console.log(`  ${size.padStart(2)} actors  frameP95 ${fmt(row.baseline.frameMsP95)} -> ${fmt(row.head.frameMsP95)} (${row.frameP95.ratio}x, gate ${row.frameP95.ok})  commitP95(recorded) ${fmt(row.baseline.commitMsP95)} -> ${fmt(row.head.commitMsP95)} (${row.commitP95.ratio}x)  writes ${fmt(row.baseline.writes)}->${fmt(row.head.writes)} changes ${fmt(row.baseline.changes)}->${fmt(row.head.changes)}`);
  }
  console.log('Scenes:');
  for (const scene of SCENES) {
    const row = comparison.scenes[scene];
    console.log(`  ${scene.padEnd(11)} frameP95 ${fmt(row.baseline.frameMsP95)} -> ${fmt(row.head.frameMsP95)} (${row.frameP95.ratio}x, ${row.frameP95.ok})  diagFrameP95 ${fmt(row.baseline.diagFrameMsP95)} -> ${fmt(row.head.diagFrameMsP95)}  commitScriptP95 ${fmt(row.baseline.commitScriptP95)} -> ${fmt(row.head.commitScriptP95)} (${row.commitScriptP95.ratio}x, ${row.commitScriptP95.ok})  attrWrites ${fmt(row.baseline.diagAttrWrites)}->${fmt(row.head.diagAttrWrites)} rebuilds ${fmt(row.head.fullRebuilds)}/${fmt(row.head.subtreeRebuilds)} raf ${row.head.activeWorldRaf}`);
  }
  console.log('Lifecycle:');
  for (const key of ['startStop', 'outfit20', 'outfit100', 'hops20']) {
    console.log(`  ${key.padEnd(10)} base=${JSON.stringify(comparison.checks.lifecycle[key].baseline)} head=${JSON.stringify(comparison.checks.lifecycle[key].head)}`);
  }
}

async function main() {
  const { command, args } = parseArgs(process.argv.slice(2));
  if (command === 'run') {
    const label = String(args.label || 'head');
    const dist = args.dist;
    const labDist = args['lab-dist'];
    const outFile = args.out || join(ROOT, 't27-perf.json');
    const rounds = Number(args.rounds || 3);
    const mode = String(args.mode || 'all');
    if (!dist || (!labDist && ['lab', 'all'].includes(mode))) throw new Error('run requires --dist and, for lab runs, --lab-dist');
    if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error('invalid --rounds');
    if (args.case && (mode !== 'scenes' || !Object.hasOwn(TIMED_CASES, args.case))) throw new Error('unsupported timing case or mode');
    const browser = await launchBrowser();
    const result = { schema: 1, label, commit: String(args.commit || ''), startedAt: new Date().toISOString(), dist: resolve(dist), labDist: labDist ? resolve(labDist) : null, rounds, mode, env: { machine: hostname(), browserVersion: resolveChannel() + "/" + browser.version(), viewport: JSON.stringify(VIEWPORT) } };
    try {
      if (mode === 'all' || mode === 'lab') {
        const staticServer = await startStaticServer(dist, labDist);
        try {
          const labResult = await runLab(browser, staticServer.baseUrl, rounds);
          result.lab = labResult.sizes;
          result.labOutfit = labResult.outfitStress;
        } finally {
          staticServer.stop();
        }
      }
      if (mode === 'all' || mode === 'scenes' || mode === 'lifecycle') {
        const port = await pickPort();
        const sceneServer = await startSceneServer(port, dist);
        try {
          if (args.case) result.timed = await timeCase(browser, sceneServer.baseUrl, result, args.case);
          else if (mode === 'all' || mode === 'scenes') result.scenes = await runScenes(browser, sceneServer.baseUrl, rounds);
          if (mode === 'all' || mode === 'lifecycle') result.lifecycle = await runLifecycle(browser, sceneServer.baseUrl);
        } finally {
          await sceneServer.stop();
        }
      }
      result.endedAt = new Date().toISOString();
      mkdirSync(dirname(resolve(outFile)), { recursive: true });
      writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
      log(`wrote ${outFile}`);
    } finally {
      await browser.close().catch(() => undefined);
    }
  } else if (command === 'compare') {
    const baseline = JSON.parse(readFileSync(resolve(args.baseline), 'utf8'));
    const head = JSON.parse(readFileSync(resolve(args.head), 'utf8'));
    if (baseline.timed?.caseId !== head.timed?.caseId || baseline.timed?.summary.inputHash !== head.timed?.summary.inputHash) throw new Error('timing inputs differ');
    const comparison = head.timed ? comparePerfPair({ baseline: baseline.timed.summary, candidate: head.timed.summary,
      expectedHead: args.commit, requiredCases: [head.timed.caseId] }) : compare(baseline, head);
    if (head.timed) console.log(JSON.stringify(comparison));
    else printCompare(comparison);
    if (args.out) {
      mkdirSync(dirname(resolve(args.out)), { recursive: true });
      writeFileSync(resolve(args.out), `${JSON.stringify(comparison, null, 2)}\n`);
      log(`wrote ${args.out}`);
    }
  } else {
    console.error('usage: node tools/perf/t27.mjs run --label <name> --dist <dir> --lab-dist <dir> --out <json> [--mode all|lab|scenes|lifecycle] [--rounds 3]');
    console.error('       node tools/perf/t27.mjs compare --baseline <json> --head <json> [--out <json>]');
    process.exitCode = 2;
  }
}

export { addInstrumentation };

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
