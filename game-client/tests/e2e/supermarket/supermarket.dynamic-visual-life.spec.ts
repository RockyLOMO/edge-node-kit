import type { Page } from '@playwright/test';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { MARKET_GATE_OPENINGS, MARKET_STATION_LAYOUT } from '../../../src/core/scene/supermarket/marketLayout';
import { buildMarketEntityRegistry, MARKET_MAP_ID, MARKET_STATIONS, MARKET_SKU_SLOT_MAP } from '../../../src/core/scene/supermarket/marketCatalog';
import { circleVsShape } from '../../../src/core/scene/navigation/collision';
import type { CaseDef, FrameSample, RunContext, ScenarioAdapter } from '../../dynamic-visual/core/types.js';
import {
  MARKET_LIFE_ADAPTER, MARKET_LIFE_DEPENDENCIES, MARKET_LIFE_SCENARIO, MARKET_LIFE_SPEC,
} from '../../dynamic-visual/scenarios/doc65MarketLife.js';
import { expect, test, waitAnimationFrames } from '../helpers';
import { VisualRun, checkFrameArtifacts, dynamicVisualSelectionFor, repoRootOf, selectShard, visualInputFingerprint } from '../domains/dynamicVisual';
import { autoVerdictProblems } from '../domains/dynamicVisualVerdict';
import { openScene } from '../domains/fixture';
import { clearMarketGround, dismissRouteSticker, panMarketTo, tapMarketGround } from '../domains/shopping';

const entryGate = MARKET_GATE_OPENINGS.gate_one_way_entry;
const cartPosition = { x: entryGate.after.x + 42, y: entryGate.after.y };
const footprint = 18;
const market = '.market-2d-svg';

// 本文件帧间隔性能预算（25/50ms，阈值不动）：retain-on-failure 默认 screenshots:true 会全程开着 CDP screencast 抓帧，
// 在软光栅机器上扰动 rAF 节拍；按 drag-performance.spec.ts 的先例在文件顶层关 trace（trace 是 worker 级选项，不能放在 describe 里）。
test.use({ trace: 'off' });

async function borrowCart(page: Page) {
  await openScene(page, 'supermarket');
  await dismissRouteSticker(page);
  await page.locator('[data-market-station="cart_rack"]').tap();
  await expect(page.locator('[data-scene-status-slot]')).toContainText(/Cart \(0\)|购物车\(0\)/,
    { timeout: scaledTimeout('ACTOR_ARRIVED') });
}

class LiveMarketCart implements ScenarioAdapter {
  readonly id = MARKET_LIFE_ADAPTER;
  readonly version = '1.0.0';
  readonly mode = 'scene';
  readonly capabilities = {
    supportedKinds: ['human'], supportedActions: ['push_cart_through_entry'],
    supportedTimelines: ['path'], probes: ['collision', 'state'],
  } as const;
  private ctx?: RunContext;
  private previous?: { x: number; y: number };
  private previousMs = 0;
  private readonly eventFrames = new Set<number>([0]);
  private readonly colliders = buildMarketEntityRegistry().queryMapColliders(MARKET_MAP_ID).filter(c => c.mode === 'solid');
  private started = false;
  private crossed = false;
  private stopped = false;

  constructor(private readonly page: Page) {}

  async setup(_case: CaseDef, _signal: AbortSignal, ctx?: RunContext) {
    if (!ctx?.capture) throw new Error('Market run requires a real frame capture sink');
    this.ctx = ctx;
    await this.page.clock.install();
    await borrowCart(this.page);
    await panMarketTo(this.page, entryGate.linePos - 55, 308);
    const pauseAt = await this.page.evaluate(() => Date.now() + 120);
    await this.page.clock.pauseAt(pauseAt);
  }

  async start(): Promise<void> {
    await tapMarketGround(this.page, cartPosition.x, cartPosition.y);
  }

  async step(): Promise<void> {
    const elapsed = Math.round(this.ctx!.clock.tMs);
    await this.page.clock.runFor(elapsed - this.previousMs);
    this.previousMs = elapsed;
  }

  async observe(): Promise<FrameSample> {
    const { clock, capture } = this.ctx!;
    const current = await this.page.locator('.market-player').evaluate((node: SVGGElement) => {
      const matrix = node.transform.baseVal.getItem(0).matrix;
      const cart = [...node.querySelectorAll<SVGGraphicsElement>('.prop-cart-side,.prop-cart-up,.prop-cart-down')]
        .some(e => e.getBoundingClientRect().width > 0);
      return { x: matrix.e, y: matrix.f, cart, nodes: node.closest('svg')!.querySelectorAll('*').length };
    });
    const travelled = this.previous ? Math.hypot(current.x - this.previous.x, current.y - this.previous.y) : 0;
    this.previous = current;
    const events: string[] = [];
    if (!this.started && travelled > 0.2) {
      this.started = true;
      events.push('push_started');
    }
    if (!this.crossed && current.x > entryGate.linePos) {
      this.crossed = true;
      events.push('passed_entry');
    }
    if (this.crossed && !this.stopped && Math.hypot(current.x - cartPosition.x, current.y - cartPosition.y) <= 6 && travelled < 0.2) {
      this.stopped = true;
      events.push('stopped');
    }
    if (events.length) this.eventFrames.add(clock.tick);
    const penetration = this.colliders.reduce((max, c) => Math.max(max, circleVsShape(current, footprint, c.shape).depth), 0);
    const png = await this.page.screenshot({ scale: 'device', timeout: scaledTimeout('UI_READY') });
    const viewport = this.page.viewportSize()!;
    const frame = capture!.saveFrame({ frame: clock.tick, tMs: clock.tMs, png, ...viewport });
    return {
      frame: clock.tick, tMs: clock.tMs, events, anchors: [],
      root: { x: current.x, y: current.y, space: 'world' },
      state: { penetration, frameTravel: travelled, hasCartArt: current.cart, nodes: current.nodes, keyFrames: [...this.eventFrames] },
      artifactId: frame.id,
    };
  }

  async reset(): Promise<void> {
    await this.page.clock.resume();
  }

  async dispose(): Promise<void> {}
}

/**
 * Same browser/viewport and real player workload on each sample. This is one candidate slice;
 * matching baseline, full NPC occupancy and unload/leak runs are separate observations.
 */
test('65 号候选推车帧间隔与固定图元 @supermarket @market-performance', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
  await borrowCart(page);
  const rack = MARKET_STATION_LAYOUT.cart_rack;
  await panMarketTo(page, rack.at.x - 95, 340);
  const capture = page.locator(market).evaluate(svg => new Promise<{
    p95Ms: number; p99Ms: number; frames: number; svgStable: boolean;
    nodeCount: number; fixedNodesKept: number; actorCountMin: number; actorCountMax: number;
  }>(resolve => {
    const fixed = [...svg.querySelectorAll('[data-market-station],[data-market-sku],[data-layer="backdrop"]')];
    const samples: number[] = [];
    let start = 0;
    let last = 0;
    let actorCountMin = Number.POSITIVE_INFINITY;
    let actorCountMax = 0;
    let nextCount = 0;
    const step = (time: number) => {
      if (!start) start = time;
      const elapsed = time - start;
      if (elapsed >= 15_000) {
        if (last) samples.push(time - last);
        if (elapsed >= nextCount) {
          const actors = svg.querySelectorAll('[data-npc-id],.market-player,[data-entity="pet"]').length;
          actorCountMin = Math.min(actorCountMin, actors);
          actorCountMax = Math.max(actorCountMax, actors);
          nextCount = elapsed + 1000;
        }
      }
      last = time;
      if (elapsed < 75_000) { requestAnimationFrame(step); return; }
      const sorted = [...samples].sort((a,b) => a - b);
      const quantile = (ratio: number) => sorted[Math.ceil(sorted.length * ratio) - 1] ?? Number.POSITIVE_INFINITY;
      resolve({
        p95Ms: quantile(.95), p99Ms: quantile(.99), frames: samples.length,
        svgStable: svg.isConnected && document.querySelector('.market-2d-svg') === svg,
        nodeCount: svg.querySelectorAll('*').length, fixedNodesKept: fixed.filter(n => n.isConnected).length,
        actorCountMin, actorCountMax,
      });
    };
    requestAnimationFrame(step);
  }));
  const movement = (async () => {
    // 在货架前的同一条通道往返。左侧避开长椅和广告牌，右侧留在员工闸以内。
    // 逐次检查该侧全部候选，避免某一点被等候中的角色挡住时原地等待整轮。
    const bench = MARKET_STATION_LAYOUT.entrance_bench;
    const board = MARKET_STATION_LAYOUT.promo_board;
    const left = [bench.at.x - bench.width / 2 - 24, board.at.x, board.at.x - 28];
    const right = [rack.at.x + rack.width / 3, rack.at.x, rack.at.x - rack.width / 4];
    const rows = [rack.stand.y + 54, rack.stand.y + 84, rack.stand.y + 32];
    const findSpot = async (side: number[]) => {
      for (const x of side) for (const y of rows) {
        const point = await clearMarketGround(page, x, y);
        if (point) return point;
      }
      return null;
    };
    for (let i = 0; i < 15; i += 1) {
      let spot: { x: number; y: number } | null = null;
      await expect.poll(async () => {
        spot = await findSpot(i % 2 ? right : left);
        return spot;
      }, { timeout: scaledTimeout('ACTOR_ARRIVED') }).not.toBeNull();
      await page.touchscreen.tap(spot!.x, spot!.y);
      await waitAnimationFrames(page, 6, 4900);
    }
  })();
  const [metrics] = await Promise.all([capture, movement]);
  // 65 号 A-15：帧间隔是性能断言，按 AGENTS.md §6「性能断言不乘倍率」固定 25 / 50 ms，不随等待倍率放大。
  // 预热 15 s + 采样 60 s、帧数下限与固定图元断言均不动，实测值写进 market-frame-intervals 附件。
  const frameBudget = { p95Ms: 25, p99Ms: 50 };
  await info.attach('market-frame-intervals', {
    contentType: 'application/json',
    body: JSON.stringify({
      ...metrics, viewport: page.viewportSize(), browser: page.context().browser()?.version(),
      warmupMs: 15_000, sampleMs: 60_000, dataset: 'candidate-cart-lobby', thresholds: frameBudget,
    }, null, 2),
  });
  expect(metrics.frames).toBeGreaterThan(1_200);
  expect(metrics.svgStable).toBe(true);
  // Every registered fixture, stock slot and the single backdrop must retain its node.
  expect(metrics.fixedNodesKept).toBe(MARKET_STATIONS.length + MARKET_SKU_SLOT_MAP.size + 1);
  expect(metrics.p95Ms).toBeLessThanOrEqual(frameBudget.p95Ms);
  expect(metrics.p99Ms).toBeLessThanOrEqual(frameBudget.p99Ms);
});

const runnerSelection = dynamicVisualSelectionFor(MARKET_LIFE_SPEC);
const cases = runnerSelection ? selectShard(MARKET_LIFE_SCENARIO.cases, runnerSelection, 0) : MARKET_LIFE_SCENARIO.cases;
for (const testCase of cases) {
  test(`65 号真游戏推车进闸逐帧采集 ${testCase.id} @supermarket`, async ({ page }, info) => {
    test.setTimeout(scaledTimeout('TEST_TOTAL', 160_000));
    const run = await VisualRun.open(page, {
      testInfo: info,
      inputFingerprint: await visualInputFingerprint(MARKET_LIFE_DEPENDENCIES, repoRootOf()),
    });
    const report = await run.runCase(testCase, new LiveMarketCart(page));
    const evidence = await run.finish({ testInfo: info });
    // 自动层全过；D12（视觉审阅）没人看过就是 BLOCKED，签收由 visual:review 单独登记（口径见 dynamicVisualVerdict）
    expect(autoVerdictProblems(report)).toEqual([]);
    expect(report.frames.every(f => f.state.hasCartArt)).toBe(true);
    expect(checkFrameArtifacts(evidence.outRoot, report).every(f => f.sizeOk && f.shaOk)).toBe(true);
  });
}
