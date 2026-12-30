/**
 * 57 号 T14 / T15 · 60 号 §6「实际路径」行：doc57.worldTrace adapter 在 Node 里驱动真实的移动核心。
 *
 * - 每条路线 × 16 / 33 / 100 / 250 ms 帧长都走一遍 runDynamicVisualCase：自动层（D03 / D04 / D05 / D10 / D11）全部 PASS，
 *   最终结论因为没有人看画面而 BLOCKED（视觉审阅按设计留给浏览器采集 lane）；
 * - 速度同步只用框架自带的 D10（没有自定义副本）：样本带 state.moveTimeMs，到达那一帧只走了帧的一部分也按移动时间判，
 *   路程按 parameters.perspectiveYScale 还原成地面路程——竖向 / 斜向 / 拐角的路线都是合同里的地面速度 60；
 * - 分片纯规则对照：同一条路线的终点、路程、经过的拐点必须和 16 ms 参考一致（容差带理由，写在 scenarios/doc57Traces.ts）；
 * - 反例证明检测器在真实 trace 上咬得住：瞬移 → D03 点名帧号；脚点进桌腿 → D04；漏掉转向事件 → runner 的事件覆盖 FAIL；
 *   速度和合同矛盾 → D10 FAIL；去掉 state.moveTimeMs（旧的按帧长算法）→ 真实水平路线的 D10 恰好只在到达帧 FAIL；
 * - 夹具 fixtures/doc57-trace.json 是这些运行真实录下的 trace（root / 经过的路径点 / 计划 / 事件，带帧长）：默认断言它和现在
 *   录出来的一致（回归基线），也是框架故障注入测试要用的真实数据；UPDATE_DOC57_TRACE_FIXTURE=1 时重新生成。
 *
 * 期望值的来源只有独立合同（scenarios/doc57Traces.ts 的公布常量字面值 + 独立障碍 fixture），不读 solver 自己的预期值。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../../src/core/scene/navigation/spatialAnchors';
import { PERSPECTIVE_Y_SCALE, perspectiveSpeedScale } from '../../../src/core/scene/movement/biomechanics';
import { HUMANOID_RADIUS } from '../../../src/core/scene/movement/actorFootprints';
import { buildHomeEntityRegistry, HOME_MAP_ID } from '../../../src/core/scene/home/homeEntities';
import { BANK_MAP_ID, buildBankEntityRegistry } from '../../../src/core/scene/bank/bankSceneDef';
import type { PlacedFurniture } from '../../../src/core/types';
import { loadContent } from '../../helpers';
import { runDynamicVisualCase, RUNNER_EVENT_COVERAGE_ID, type RunCaseReport } from '../../dynamic-visual/core/runner.js';
import { DynamicVisualRegistry } from '../../dynamic-visual/core/registry.js';
import { ALL_ASSERTIONS, D10_SpeedSyncCheck } from '../../dynamic-visual/assertions/index.js';
import { penetrationAt, type Obstacle } from '../../dynamic-visual/probes/trajectory.js';
import { PROTOCOL_VERSION, VISUAL_REVIEW_ASSERTION_ID, type CaseDef, type Point, type Verdict } from '../../dynamic-visual/core/types.js';
import type { FrameBody } from '../../dynamic-visual/adapters/contracts.js';
import { WorldTraceAdapter, screenFactor, type SpeedContractSpec } from '../../dynamic-visual/adapters/worldTrace.js';
import {
  BANK_OBSTACLES,
  CONTRACT,
  DOC57_TRACES_SCENARIO,
  FRAME_SLICES,
  HOME_OBSTACLES,
  SOFA_OBSTACLE,
  TABLE_CONTACT_Y,
  WORLD_TRACE_ROUTES,
  type WorldTraceRouteDef,
} from '../../dynamic-visual/scenarios/doc57Traces.js';

const FIXTURE_PATH = fileURLToPath(new URL('../../dynamic-visual/fixtures/doc57-trace.json', import.meta.url));
const UPDATE = process.env.UPDATE_DOC57_TRACE_FIXTURE === '1';
/** 夹具里录哪几种帧长：最细的参考 + 最粗的 */
const RECORDED_SLICES: readonly number[] = [16, 250];
/** 夹具数值的比较容差：夹具存 4 位小数，现场值和它相差不超过 1e-3 */
const FIXTURE_TOLERANCE = 1e-3;
const D10 = 'D10_SpeedSyncCheck';

/** 这一帧走过的路程：按 trace 折线逐段 hypot(dx, dy / yScale)（yScale = 1 就是屏幕路程）；没有 trace 就按首尾直线 */
function frameLength(prev: { root?: { x: number; y: number } }, curr: { root?: { x: number; y: number }; trace?: readonly { x: number; y: number }[] }, yScale: number): number {
  const pts = curr.trace && curr.trace.length >= 2 ? curr.trace : [prev.root!, curr.root!];
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i]!.x - pts[i - 1]!.x, (pts[i]!.y - pts[i - 1]!.y) / yScale);
  return len;
}

// ---------------------------------------------------------------------------
// 故障注入：在真实 trace 上动手脚（只改测试里这一份 adapter，生产 adapter 不带任何故障开关）
// ---------------------------------------------------------------------------
interface Faults {
  teleport?: { frame: number; dx: number; dy: number };
  intoObstacle?: { frame: number; x: number; y: number; radius: number; obstacles: readonly Obstacle[] };
  dropEvents?: readonly string[];
  /** 每帧位移按倍数放大（伪造一条更快的 trace） */
  stretch?: number;
}

class TamperingWorldTraceAdapter extends WorldTraceAdapter {
  readonly faults: Faults = {};
  private stretchFrom: { x: number; y: number } | null = null;

  protected override observeFrame(): FrameBody {
    const body = super.observeFrame();
    const f = this.nextFrame;
    if (this.faults.dropEvents && body.events) body.events = body.events.filter((e) => !this.faults.dropEvents!.includes(e));
    if (body.root) {
      if (this.faults.stretch !== undefined) {
        if (!this.stretchFrom) this.stretchFrom = { x: body.root.x, y: body.root.y };
        else {
          // 整条 trace 一致地拉长（root 和折线一起）：看起来像一个走得更快、但自洽的运动，只有速度合同能抓出来
          const k = this.faults.stretch;
          const o = this.stretchFrom;
          const scale = (pt: Point): Point => ({ ...pt, x: o.x + (pt.x - o.x) * k, y: o.y + (pt.y - o.y) * k });
          body.root = scale(body.root);
          if (body.trace) body.trace = body.trace.map(scale);
        }
      }
      if (this.faults.teleport && f === this.faults.teleport.frame) {
        body.root = { x: body.root.x + this.faults.teleport.dx, y: body.root.y + this.faults.teleport.dy, space: 'world' };
      }
      const into = this.faults.intoObstacle;
      if (into && f === into.frame) {
        body.root = { x: into.x, y: into.y, space: 'world' };
        body.state = { ...body.state, penetration: penetrationAt(into.x, into.y, into.radius, into.obstacles) };
      }
    }
    return body;
  }
}

// ---------------------------------------------------------------------------
// 夹具：真实 trace 的紧凑记录
// ---------------------------------------------------------------------------
interface FixturePlan {
  t0: number;
  pts: number[][];
  tMs: number[];
}
interface FixtureFrame {
  t: number;
  x: number;
  y: number;
  m?: 1;
  b?: 1;
  r?: 1;
  p?: number;
  wp?: number[][];
  e?: string[];
}
interface FixtureCase {
  route: string;
  slice: number;
  role: string;
  frames: number;
  durationMs: number;
  end: number[];
  pathLength: number;
  dispatchStatus: string;
  replans: number;
  verdicts: Record<string, Verdict>;
  plans: FixturePlan[];
  samples: FixtureFrame[];
}
interface Fixture {
  kind: string;
  protocol: string;
  adapter: string;
  generator: string;
  slices: number[];
  contract: Record<string, number>;
  obstacles: { home: number[][]; bank: number[][]; sofa: number[] };
  cases: Record<string, FixtureCase>;
}

const r4 = (v: number): number => Math.round(v * 1e4) / 1e4;
const dist = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.hypot(a.x - b.x, a.y - b.y);

/** 实际走过的屏幕路程：按每帧的 trace 折线逐段累加（拐弯那一帧是 L 形，不能按帧首尾的直线算） */
function pathLength(report: RunCaseReport): number {
  let len = 0;
  for (let i = 1; i < report.frames.length; i++) len += frameLength(report.frames[i - 1]!, report.frames[i]!, 1);
  return len;
}

/** 这一帧真的走到的路径点（trace 去掉帧首位置和当前帧位置） */
function waypointsOf(sample: RunCaseReport['frames'][number]): number[][] {
  const trace = sample.trace ?? [];
  if (trace.length < 3) return [];
  return trace.slice(1, -1).map((p) => [r4(p.x), r4(p.y)]);
}

function recordCase(def: WorldTraceRouteDef, testCase: CaseDef, report: RunCaseReport): FixtureCase {
  const plans: FixturePlan[] = [];
  const seenPlan = new Map<number, number>();
  const samples: FixtureFrame[] = [];
  for (const s of report.frames) {
    const planIndex = s.state.planIndex as number;
    let planRef: number | undefined;
    if (s.plannedTrace && planIndex > 0) {
      if (!seenPlan.has(planIndex)) {
        seenPlan.set(planIndex, plans.length);
        plans.push({
          t0: r4((s.state.plannedTraceTMs as readonly number[])[0]),
          pts: s.plannedTrace.map((p) => [r4(p.x), r4(p.y)]),
          tMs: (s.state.plannedTraceTMs as readonly number[]).map(r4),
        });
      }
      planRef = seenPlan.get(planIndex)! + 1;
    }
    const frame: FixtureFrame = { t: s.tMs, x: r4(s.root!.x), y: r4(s.root!.y) };
    if (s.state.moving === true) frame.m = 1;
    if (s.state.blocked === true) frame.b = 1;
    if (s.state.replanned === true) frame.r = 1;
    if (planRef !== undefined) frame.p = planRef;
    const wp = waypointsOf(s);
    if (wp.length) frame.wp = wp;
    const events = s.events.filter((e) => !e.startsWith('plant:') && !e.startsWith('lift:') && !e.startsWith('lost:'));
    if (events.length) frame.e = [...events];
    samples.push(frame);
  }
  const last = report.frames[report.frames.length - 1];
  const verdicts: Record<string, Verdict> = {};
  for (const a of report.assertions) verdicts[a.id] = a.verdict;
  return {
    route: def.route.id,
    slice: testCase.parameters.frameSliceMs as number,
    role: testCase.parameters.sliceRole as string,
    frames: report.frames.length,
    durationMs: r4(report.frames[report.frames.length - 1].tMs - report.frames[0].tMs),
    end: [r4(last.root!.x), r4(last.root!.y)],
    pathLength: r4(pathLength(report)),
    dispatchStatus: (last.state.dispatchStatus as string) ?? '',
    replans: (last.state.replans as number) ?? 0,
    verdicts,
    plans,
    samples,
  };
}

/** 一行一帧：机器读、git diff 不至于一行几十 KB */
function serializeFixture(fixture: Fixture): string {
  const lines: string[] = ['{'];
  lines.push(`  "kind": ${JSON.stringify(fixture.kind)},`);
  lines.push(`  "protocol": ${JSON.stringify(fixture.protocol)},`);
  lines.push(`  "adapter": ${JSON.stringify(fixture.adapter)},`);
  lines.push(`  "generator": ${JSON.stringify(fixture.generator)},`);
  lines.push(`  "slices": ${JSON.stringify(fixture.slices)},`);
  lines.push(`  "contract": ${JSON.stringify(fixture.contract)},`);
  lines.push(`  "obstacles": {"home": ${JSON.stringify(fixture.obstacles.home)}, "bank": ${JSON.stringify(fixture.obstacles.bank)}, "sofa": ${JSON.stringify(fixture.obstacles.sofa)}},`);
  lines.push('  "cases": {');
  const ids = Object.keys(fixture.cases);
  ids.forEach((id, i) => {
    const c = fixture.cases[id]!;
    const { samples, ...head } = c;
    // 头部字段一行、samples 一行一帧：head 的最后一个 } 去掉，让 samples 留在同一个对象里
    lines.push(`    ${JSON.stringify(id)}: ${JSON.stringify(head).slice(0, -1)}, "samples": [`);
    samples.forEach((s, k) => lines.push(`      ${JSON.stringify(s)}${k < samples.length - 1 ? ',' : ''}`));
    lines.push(`    ]}${i < ids.length - 1 ? ',' : ''}`);
  });
  lines.push('  }', '}', '');
  return lines.join('\n');
}

/** 现场记录 vs 夹具：数值容差 FIXTURE_TOLERANCE，其余逐字相等；返回差异清单 */
function diffRecorded(live: unknown, stored: unknown, path: string, out: string[]): void {
  if (Array.isArray(live) && Array.isArray(stored)) {
    if (live.length !== stored.length) {
      out.push(`${path}: length ${live.length} != ${stored.length}`);
      return;
    }
    live.forEach((v, i) => diffRecorded(v, stored[i], `${path}[${i}]`, out));
    return;
  }
  if (typeof live === 'number' && typeof stored === 'number') {
    if (Math.abs(live - stored) > FIXTURE_TOLERANCE) out.push(`${path}: ${live} != ${stored}`);
    return;
  }
  if (live && stored && typeof live === 'object' && typeof stored === 'object') {
    const a = live as Record<string, unknown>;
    const b = stored as Record<string, unknown>;
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[k] === undefined || b[k] === undefined) {
        if (a[k] !== b[k]) out.push(`${path}.${k}: ${JSON.stringify(a[k])} != ${JSON.stringify(b[k])}`);
        continue;
      }
      diffRecorded(a[k], b[k], `${path}.${k}`, out);
    }
    return;
  }
  if (live !== stored) out.push(`${path}: ${JSON.stringify(live)} != ${JSON.stringify(stored)}`);
}

const rectTuple = (o: Obstacle): number[] => (o.kind === 'rect' ? [o.minX, o.minY, o.maxX, o.maxY] : [NaN]);
const aabbTuples = (colliders: ReadonlyArray<{ aabb: { minX: number; minY: number; maxX: number; maxY: number } }>): number[][] =>
  colliders.map((c) => [c.aabb.minX, c.aabb.minY, c.aabb.maxX, c.aabb.maxY]).sort((p, q) => p[0] - q[0] || p[1] - q[1] || p[2] - q[2] || p[3] - q[3]);

// ---------------------------------------------------------------------------
// 全部 case 只跑一遍，下面各组断言共用这些报告
// ---------------------------------------------------------------------------
const reports = new Map<string, RunCaseReport>();
let outDir = '';
let suiteMs = 0;

/** 跑一个 case：runner 每一步推进的毫秒数就是 case 的帧长（不传 runner 会按 60fps 走 16.67 ms） */
async function run(testCase: CaseDef, adapter: WorldTraceAdapter, params: Record<string, unknown> = {}): Promise<RunCaseReport> {
  const ctrl = new AbortController();
  const tc: CaseDef = { ...testCase, parameters: { ...testCase.parameters, ...params } };
  return runDynamicVisualCase(tc, adapter, ALL_ASSERTIONS, ctrl.signal, { outDir, stepDtMs: tc.parameters.frameSliceMs as number });
}

function automatic(report: RunCaseReport): string {
  return report.assertions
    .filter((a) => a.id !== VISUAL_REVIEW_ASSERTION_ID)
    .map((a) => `${a.id}=${a.verdict}${a.reason ? ` (${a.reason})` : ''}`)
    .join('; ');
}

function assertionOf(report: RunCaseReport, id: string) {
  const a = report.assertions.find((x) => x.id === id);
  if (!a) throw new Error(`assertion ${id} did not run`);
  return a;
}

function caseId(routeId: string, slice: number, role: 'full' | 'cruise' = 'full'): string {
  return `doc57.trace.${routeId}.${slice}ms${role === 'cruise' ? '.cruise' : ''}`;
}

beforeAll(async () => {
  const started = Date.now();
  outDir = mkdtempSync(join(tmpdir(), 'doc57-traces-'));
  for (const c of DOC57_TRACES_SCENARIO.cases) {
    reports.set(c.id, await run(c, new WorldTraceAdapter()));
  }
  suiteMs = Date.now() - started;
});

afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. 合同 pin：场景里的字面值就是生产里的公布常量；独立算的透视系数 = 生产函数
// ---------------------------------------------------------------------------
describe('57 T14/T15: 独立合同 pin（公布常量）', () => {
  it('ACTOR_WALK_SPEED / ACTOR_JOG_SPEED / PERSPECTIVE_Y_SCALE / HUMANOID_RADIUS 仍是场景合同里的数', () => {
    expect(ACTOR_WALK_SPEED, 'CONTRACT.walk（spatialAnchors.ts）').toBe(CONTRACT.walk);
    expect(ACTOR_JOG_SPEED, 'CONTRACT.jog（spatialAnchors.ts）').toBe(CONTRACT.jog);
    expect(PERSPECTIVE_Y_SCALE, 'CONTRACT.perspectiveYScale（biomechanics.ts）').toBe(CONTRACT.perspectiveYScale);
    expect(HUMANOID_RADIUS, '身位（actorFootprints.ts）').toBe(11);
  });

  it('按文档公式独立算的透视速度系数和生产 perspectiveSpeedScale 一致（横 1、竖 0.78、45° 0.8696）', () => {
    expect(screenFactor(100, 0, CONTRACT.perspectiveYScale)).toBeCloseTo(1, 12);
    expect(screenFactor(0, 100, CONTRACT.perspectiveYScale)).toBeCloseTo(CONTRACT.perspectiveYScale, 12);
    for (const [dx, dy] of [[150, -150], [50, -51], [20, 40], [1, 0.3], [-7, 11]]) {
      expect(screenFactor(dx, dy, CONTRACT.perspectiveYScale), `(${dx},${dy})`).toBeCloseTo(perspectiveSpeedScale(dx, dy), 12);
    }
    expect(screenFactor(150, -150, CONTRACT.perspectiveYScale) * CONTRACT.walk).toBeCloseTo(52.187, 3);
  });

  it('独立障碍 fixture 和生产几何一一相等（小屋现有 34 块含门后墙与新增 3 花坛、秋千，银行 6 块、沙发）', () => {
    const content = loadContent();
    const home = buildHomeEntityRegistry({ defs: content.furniture, placed: [], extendedHome: true });
    expect(aabbTuples(home.queryMapColliders(HOME_MAP_ID))).toEqual(HOME_OBSTACLES.map(rectTuple).sort((p, q) => p[0] - q[0] || p[1] - q[1] || p[2] - q[2] || p[3] - q[3]));
    // 原 30 块（含 garden_door_back_wall）+ 院子上方 3 座新花坛（garden_flower_05..07）+ 秋千（garden_swing）= 34 块
    expect(HOME_OBSTACLES).toHaveLength(34);
    const bank = buildBankEntityRegistry();
    expect(aabbTuples(bank.queryMapColliders(BANK_MAP_ID))).toEqual(BANK_OBSTACLES.map(rectTuple).sort((p, q) => p[0] - q[0] || p[1] - q[1] || p[2] - q[2] || p[3] - q[3]));
    const placed: PlacedFurniture = { instanceId: 'doc57_sofa_on_path', furnitureId: 'sofa', x: 5, y: 4, rotation: 0, z: 0, state: {}, placedAt: 1 };
    const placedHome = buildHomeEntityRegistry({ defs: content.furniture, placed: [placed], extendedHome: true });
    expect(aabbTuples(placedHome.getResolved(placed.instanceId)!.colliders)).toEqual([rectTuple(SOFA_OBSTACLE)]);
    // 右餐椅南沿的接触线 = 椅腿下沿 + 身位 + sweepMove 的推出余量
    const chair = HOME_OBSTACLES.find((o) => o.kind === 'rect' && o.minX === 1090)!;
    if (chair.kind !== 'rect') throw new Error('chair fixture must be a rect');
    expect(TABLE_CONTACT_Y).toBe(chair.maxY + HUMANOID_RADIUS + 0.01);
  });

  it('场景在框架自带的登记表里合法（只用自带检测器，没有自定义副本）：adapter 能力、探针、必带 D12、case id 不重复；除滑移外的每条路线都声明自带的 D10', () => {
    // 默认登记表只认 ALL_ASSERTIONS：case 引用了任何自定义断言 id 都登记不上
    const reg = new DynamicVisualRegistry();
    reg.registerAdapter(new WorldTraceAdapter());
    reg.registerScenario(DOC57_TRACES_SCENARIO);
    expect(reg.expandCases()).toHaveLength(DOC57_TRACES_SCENARIO.cases.length);
    expect(new Set(DOC57_TRACES_SCENARIO.cases.map((c) => c.id)).size).toBe(DOC57_TRACES_SCENARIO.cases.length);
    for (const c of DOC57_TRACES_SCENARIO.cases) expect(c.assertionIds, c.id).toContain(VISUAL_REVIEW_ASSERTION_ID);
    // 速度同步只有一条规则、一个检测器：完整路线和巡航 case 都是自带的 D10；滑移的速度是切向分量（不是合同量），按场景声明不做
    for (const c of DOC57_TRACES_SCENARIO.cases) {
      const route = (c.parameters.route as WorldTraceRouteDef['route']).id;
      expect(c.assertionIds.includes(D10), `${c.id} 声明 D10`).toBe(route !== 'slide');
    }
  });
});

// ---------------------------------------------------------------------------
// 2. 路线 × 帧长矩阵：自动层 PASS，视觉 BLOCKED
// ---------------------------------------------------------------------------
describe('57 T14/T15: 实际路径矩阵（每条路线 × 16 / 33 / 100 / 250 ms）', () => {
  it.each(DOC57_TRACES_SCENARIO.cases.map((c) => [c.id, c] as const))('%s：自动层 PASS，最终结论 BLOCKED（等人看画面）', (_id, c) => {
    const report = reports.get(c.id)!;
    expect(report.frames.length, '采样帧数').toBeGreaterThanOrEqual(16);
    expect(report.sampleMode).toBe('continuous');
    for (const a of report.assertions) {
      if (a.id === VISUAL_REVIEW_ASSERTION_ID) continue;
      expect(a.verdict, `${c.id}: ${a.id} ${a.reason ?? ''} frames=${a.frameIds.join(',')}`).toBe('PASS');
    }
    expect(report.autoVerdict, `${c.id}: ${automatic(report)}`).toBe('PASS');
    expect(report.finalVerdict).toBe('BLOCKED');
    expect(report.blockedReason ?? '').toContain('visual review pending');
    expect(assertionOf(report, VISUAL_REVIEW_ASSERTION_ID).verdict).toBe('BLOCKED');
    expect(assertionOf(report, RUNNER_EVENT_COVERAGE_ID).verdict, assertionOf(report, RUNNER_EVENT_COVERAGE_ID).reason).toBe('PASS');
    // 帧时序如实记录：每一帧都记了、没有重复帧。掉帧数不在这里断言：runner 按标称 60fps 的帧间隔排计划表，
    // 33 / 100 / 250 ms 的模拟步长本来就会跨过若干个标称帧槽，被如实记成「掉帧」——这是帧长切片和采集帧率两个概念的差别，不是丢采集
    expect(report.frameTiming?.recordedFrames).toBe(report.frames.length);
    expect(report.frameTiming?.duplicateFrames).toEqual([]);
    for (let i = 1; i < report.frames.length; i++) {
      expect(report.frames[i]!.tMs - report.frames[i - 1]!.tMs).toBeCloseTo(c.parameters.frameSliceMs as number, 9);
    }
  });

  it('全部 case 的实测耗时', () => {
    console.log(`[doc57.traces] ${reports.size} 个 case 跑完 runDynamicVisualCase 用时 ${suiteMs}ms`);
    expect(suiteMs).toBeLessThan(15_000);
    expect(reports.size).toBe(DOC57_TRACES_SCENARIO.cases.length);
  });
});

// ---------------------------------------------------------------------------
// 3. 分片纯规则对照：终点、路程、拐点、相位 —— 和 16 ms 参考比
// ---------------------------------------------------------------------------
describe('57 T11 分片对照：同一条路线在四种帧长下', () => {
  const reachedWaypoints = (report: RunCaseReport): string[] => report.frames.flatMap((s) => waypointsOf(s)).map((wp) => wp.join(','));
  const totalPhase = (report: RunCaseReport): number => (report.frames[report.frames.length - 1]!.state.walkPhase as number) ?? 0;

  it.each(WORLD_TRACE_ROUTES.map((d) => [d.route.id, d] as const))('%s：终点 / 路程 / 拐点 / 相位和 16 ms 参考一致', (id, def) => {
    const ref = reports.get(caseId(id, FRAME_SLICES[0]))!;
    const refEnd = ref.frames[ref.frames.length - 1]!.root!;
    const refLen = pathLength(ref);
    const tol = def.crossSlice;
    for (const slice of FRAME_SLICES.slice(1)) {
      const r = reports.get(caseId(id, slice))!;
      const end = r.frames[r.frames.length - 1]!.root!;
      const tag = `${id} ${slice}ms`;
      expect(dist(end, refEnd), `${tag}: 终点 ${end.x.toFixed(3)},${end.y.toFixed(3)} vs 参考 ${refEnd.x.toFixed(3)},${refEnd.y.toFixed(3)}（${tol.note}）`).toBeLessThanOrEqual(tol.endpoint);
      const len = pathLength(r);
      expect(Math.abs(len - refLen) / refLen, `${tag}: 路程 ${len.toFixed(3)} vs 参考 ${refLen.toFixed(3)}（${tol.note}）`).toBeLessThanOrEqual(tol.pathLengthRatio);
      if (def.route.actor === 'player') {
        expect(reachedWaypoints(r), `${tag}: 经过的路径点`).toEqual(reachedWaypoints(ref));
      }
      // 步态相位 = 真实移动时间 × 相位速率：帧切分不影响总相位（57 §4.1）；路程本来就不等的路线按各自声明的绝对容差
      const phaseRef = totalPhase(ref);
      const phase = totalPhase(r);
      const phaseTol = tol.pathLengthRatio < 1e-3 ? 1e-3 : (tol.phase ?? Number.POSITIVE_INFINITY);
      if (Number.isFinite(phaseTol)) {
        expect(Math.abs(phase - phaseRef), `${tag}: 相位 ${phase.toFixed(4)} vs 参考 ${phaseRef.toFixed(4)}`).toBeLessThanOrEqual(phaseTol);
      }
    }
  });

  it('到达的路线终点就是目标点；被挡的路线停在餐桌接触壳上、脚点不进桌腿', () => {
    for (const def of WORLD_TRACE_ROUTES) {
      const r = def.route;
      const blocked = r.id === 'obstacle-stop' || r.id === 'slide';
      if (r.actor === 'pet' || blocked || r.recover || r.door) continue;
      for (const slice of FRAME_SLICES) {
        const end = reports.get(caseId(r.id, slice))!.frames.slice(-1)[0]!.root!;
        expect(dist(end, r.target), `${r.id} ${slice}ms 终点`).toBeLessThanOrEqual(1e-6);
      }
    }
    for (const id of ['obstacle-stop', 'slide']) {
      for (const slice of FRAME_SLICES) {
        const report = reports.get(caseId(id, slice))!;
        const last = report.frames.slice(-1)[0]!;
        expect(last.root!.y, `${id} ${slice}ms 停在接触壳`).toBeCloseTo(TABLE_CONTACT_Y, 1);
        expect(last.root!.y, `${id} ${slice}ms 不进桌腿`).toBeGreaterThanOrEqual(TABLE_CONTACT_Y - 0.1);
        expect(assertionOf(report, 'D04_CollisionCheck').actual, `${id} ${slice}ms 最大残余穿透`).toBeLessThanOrEqual(0.1);
        expect(last.events ?? [], '停住以后不再动').not.toContain('start');
      }
    }
    // 门：四种帧长下都真的等过门（holdTotalMs > 0）、都穿过了门线（door_pass），终点在院子一侧
    for (const slice of FRAME_SLICES) {
      const report = reports.get(caseId('door', slice))!;
      const last = report.frames.slice(-1)[0]!;
      expect(last.state.holdTotalMs as number, `door ${slice}ms 等门时长`).toBeGreaterThan(0);
      expect(report.frames.flatMap((s) => s.events)).toContain('door_pass');
      expect(last.root!.x).toBeCloseTo(1320, 6);
    }
  });

  it('巡航 case（只有整帧）：框架自带的 D10 SpeedSyncCheck 在真实 trace 上 PASS', () => {
    for (const slice of FRAME_SLICES) {
      const report = reports.get(caseId('walk-east', slice, 'cruise'))!;
      const d10 = assertionOf(report, D10);
      expect(d10.verdict, `${slice}ms: ${d10.reason ?? ''}`).toBe('PASS');
      expect(d10.actual, `${slice}ms 最大速度误差比`).toBeLessThan(1e-6);
      expect(report.frames.every((s) => s.events.every((e) => e !== 'arrive' && e !== 'stop')), '窗口内没有到达').toBe(true);
    }
  });

  it('真实到达帧只走了帧的一部分：框架 D10 按 state.moveTimeMs 判 → PASS；同一组样本去掉 moveTimeMs（旧的按帧长算法），水平路线恰好只在到达帧 FAIL', () => {
    for (const [routeId, slice] of [
      ['walk-east', 250],
      ['walk-east', 100],
      ['walk-west', 33],
      ['jog-east', 16],
    ] as const) {
      const id = caseId(routeId, slice);
      const report = reports.get(id)!;
      const arrive = report.frames.find((s) => s.events.includes('arrive'))!;
      const movingMs = arrive.state.moveTimeMs as number;
      expect(movingMs, `${id} 到达帧 ${arrive.frame} 真的走过`).toBeGreaterThan(0);
      expect(movingMs, `${id} 到达帧只走了帧的一部分`).toBeLessThan(slice);
      const stock = assertionOf(report, D10);
      expect(stock.verdict, `${id}: ${stock.reason ?? ''}`).toBe('PASS');
      expect(stock.actual, `${id} 最大速度误差比`).toBeLessThan(1e-6);
      const legacy = D10_SpeedSyncCheck({
        testCase: DOC57_TRACES_SCENARIO.cases.find((c) => c.id === id)!,
        samples: report.frames.map((s) => ({ ...s, state: Object.fromEntries(Object.entries(s.state).filter(([k]) => k !== 'moveTimeMs')) })),
      });
      expect(legacy.verdict, `${id} 旧算法`).toBe('FAIL');
      expect(legacy.frameIds, `${id} 旧算法只错在到达帧`).toEqual([arrive.frame]);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. 反例：检测器在真实 trace 上咬得住
// ---------------------------------------------------------------------------
describe('57 T14/T15: 反例（在真实 trace 上注入故障）', () => {
  it('观测到的 trace 里瞬移 → D03 FAIL 并点名帧号', async () => {
    const tc = DOC57_TRACES_SCENARIO.cases.find((c) => c.id === caseId('corner-nw', 16))!;
    const adapter = new TamperingWorldTraceAdapter();
    adapter.faults.teleport = { frame: 40, dx: 120, dy: -35 };
    const report = await run(tc, adapter);
    const d03 = assertionOf(report, 'D03_TrajectoryCheck');
    expect(d03.verdict).toBe('FAIL');
    expect(d03.frameIds).toEqual([40, 41]);
    expect(d03.reason).toContain('Unexpected jump');
    expect(d03.reason).toContain('frame 41');
    expect(report.autoVerdict).toBe('FAIL');
    expect(report.finalVerdict).toBe('FAIL');
  });

  it('脚点落在右餐椅椅腿里 → D04 FAIL（残余穿透按独立 fixture 算）', async () => {
    const tc = DOC57_TRACES_SCENARIO.cases.find((c) => c.id === caseId('obstacle-stop', 16))!;
    const adapter = new TamperingWorldTraceAdapter();
    adapter.faults.intoObstacle = { frame: 12, x: 1106, y: 270, radius: HUMANOID_RADIUS, obstacles: HOME_OBSTACLES };
    const report = await run(tc, adapter);
    const d04 = assertionOf(report, 'D04_CollisionCheck');
    expect(penetrationAt(1106, 270, HUMANOID_RADIUS, HOME_OBSTACLES), '椅腿里的穿透深度').toBeGreaterThan(10);
    expect(d04.verdict).toBe('FAIL');
    expect(d04.frameIds).toEqual([12]);
    expect(d04.reason).toContain('Penetration');
    // 真实 trace 上同一条路线本来是 PASS 的
    expect(assertionOf(reports.get(tc.id)!, 'D04_CollisionCheck').verdict).toBe('PASS');
  });

  it('漏掉转向事件 → runner 的事件覆盖 FAIL（点名缺的事件），D11 序列 FAIL', async () => {
    const tc = DOC57_TRACES_SCENARIO.cases.find((c) => c.id === caseId('corner-nw', 16))!;
    const adapter = new TamperingWorldTraceAdapter();
    adapter.faults.dropEvents = ['turn:left'];
    const report = await run(tc, adapter);
    const coverage = assertionOf(report, RUNNER_EVENT_COVERAGE_ID);
    expect(coverage.verdict).toBe('FAIL');
    expect(coverage.reason).toContain('"turn:left"');
    const d11 = assertionOf(report, 'D11_StateTransitionCheck');
    expect(d11.verdict).toBe('FAIL');
    expect(d11.reason).toContain('turn:left');
  });

  it('速度和合同矛盾 → 框架 D10 FAIL：巡航 case 换一份错的合同；完整路线（带到达帧）也一样，到达帧按移动时间量出 60', async () => {
    const cruise = DOC57_TRACES_SCENARIO.cases.find((c) => c.id === caseId('walk-east', 33, 'cruise'))!;
    const wrong = { ...(cruise.parameters.speedContract as SpeedContractSpec), value: 50 };
    const report = await run(cruise, new WorldTraceAdapter(), { speedContract: wrong });
    const d10 = assertionOf(report, D10);
    expect(d10.verdict).toBe('FAIL');
    expect(d10.frameIds).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(d10.reason).toContain('Speed mismatch 20.0% at frame 1');
    expect(d10.reason).toContain('vs contract 50');
    const full = DOC57_TRACES_SCENARIO.cases.find((c) => c.id === caseId('walk-east', 250))!;
    const fullReport = await run(full, new WorldTraceAdapter(), { speedContract: wrong });
    const d10full = assertionOf(fullReport, D10);
    const arriveFrame = fullReport.frames.find((s) => s.events.includes('arrive'))!.frame;
    expect(d10full.verdict).toBe('FAIL');
    expect(d10full.frameIds, '出发到到达的每一帧（到达帧也在内）都是 60 ≠ 50').toEqual(Array.from({ length: arriveFrame }, (_, i) => i + 1));
  });

  it('伪造一条更快的 trace（位移 ×1.3）→ D10 FAIL；竖向路线把合同写成屏幕速度 60 × 0.78 → D10 FAIL（没按透视折算的地面速度对不上）', async () => {
    const tc = DOC57_TRACES_SCENARIO.cases.find((c) => c.id === caseId('walk-south', 16))!;
    const adapter = new TamperingWorldTraceAdapter();
    adapter.faults.stretch = 1.3;
    const report = await run(tc, adapter);
    const d10 = assertionOf(report, D10);
    expect(d10.verdict).toBe('FAIL');
    expect(d10.frameIds.length).toBeGreaterThan(100);
    expect(d10.reason).toContain('Speed mismatch 30.0%');
    const north = DOC57_TRACES_SCENARIO.cases.find((c) => c.id === caseId('walk-north', 33))!;
    const noPerspective = await run(north, new WorldTraceAdapter(), { speedContract: { ...(north.parameters.speedContract as SpeedContractSpec), value: 60 * PERSPECTIVE_Y_SCALE } });
    const d10n = assertionOf(noPerspective, D10);
    expect(d10n.verdict, '地面速度合同写成了竖向屏幕速度：真实地面速度 60 对不上').toBe('FAIL');
    expect(assertionOf(reports.get(caseId('walk-north', 33))!, D10).verdict).toBe('PASS');
  });

  it('合同缺失 → adapter 在 setup 就拒绝（整趟 BLOCKED，点名 speedContract）；合同非法 → D10 BLOCKED，不默认 PASS', async () => {
    const tc = DOC57_TRACES_SCENARIO.cases.find((c) => c.id === caseId('walk-west', 16))!;
    const none = await run(tc, new WorldTraceAdapter(), { speedContract: undefined });
    expect(none.autoVerdict).toBe('BLOCKED');
    expect(none.blockedReason).toContain('speedContract');
    expect(none.assertions).toEqual([]);
    const negative = await run(tc, new WorldTraceAdapter(), { speedContract: { ...(tc.parameters.speedContract as SpeedContractSpec), value: -1 } });
    expect(assertionOf(negative, D10).verdict).toBe('BLOCKED');
    const noSource = await run(tc, new WorldTraceAdapter(), { speedContract: { value: 60, unit: 'world-units/s' } });
    expect(assertionOf(noSource, D10).verdict, '合同没有出处').toBe('BLOCKED');
  });
});

// ---------------------------------------------------------------------------
// 5. 夹具：真实 trace 的回归基线
// ---------------------------------------------------------------------------
describe('57 T14: 真实 trace 夹具 fixtures/doc57-trace.json', () => {
  function liveFixture(): Fixture {
    const cases: Record<string, FixtureCase> = {};
    for (const def of WORLD_TRACE_ROUTES) {
      for (const slice of RECORDED_SLICES) {
        const id = caseId(def.route.id, slice);
        cases[id] = recordCase(def, DOC57_TRACES_SCENARIO.cases.find((c) => c.id === id)!, reports.get(id)!);
      }
    }
    return {
      kind: 'doc57-worldtrace-fixture',
      protocol: PROTOCOL_VERSION,
      adapter: 'doc57.worldTrace@1.0.0',
      generator: 'game-client/tests/unit/rendering/dynamicVisualTraces.test.ts（UPDATE_DOC57_TRACE_FIXTURE=1）',
      slices: [...RECORDED_SLICES],
      contract: { ...CONTRACT },
      obstacles: {
        home: HOME_OBSTACLES.map(rectTuple),
        bank: BANK_OBSTACLES.map(rectTuple),
        sofa: rectTuple(SOFA_OBSTACLE),
      },
      cases,
    };
  }

  it(UPDATE ? '重新生成夹具' : '已提交的夹具 = 现在录出来的 trace（容差 1e-3）', () => {
    const live = liveFixture();
    if (UPDATE) {
      const text = serializeFixture(live);
      expect(() => JSON.parse(text), '写出的夹具必须是合法 JSON').not.toThrow();
      writeFileSync(FIXTURE_PATH, text);
      return;
    }
    expect(existsSync(FIXTURE_PATH), '夹具不存在：UPDATE_DOC57_TRACE_FIXTURE=1 npx vitest run tests/unit/rendering/dynamicVisualTraces.test.ts').toBe(true);
    const stored = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Fixture;
    expect(stored.kind).toBe(live.kind);
    expect(stored.protocol).toBe(live.protocol);
    expect(stored.slices).toEqual(live.slices);
    expect(stored.contract).toEqual(live.contract);
    expect(stored.obstacles).toEqual(live.obstacles);
    const out: string[] = [];
    diffRecorded(live, stored, 'fixture', out);
    expect(out.slice(0, 20), `${out.length} 处差异`).toEqual([]);
    // 夹具里每条 trace 都是自动层 PASS 的真实运行，事件序列符合场景声明
    for (const [id, c] of Object.entries(stored.cases)) {
      expect(c.verdicts[D10] ?? (c.route === 'slide' ? 'NA' : 'FAIL'), `${id} D10`).not.toBe('FAIL');
      expect(c.verdicts.D03_TrajectoryCheck).toBe('PASS');
      expect(c.verdicts.D04_CollisionCheck).toBe('PASS');
      const def = WORLD_TRACE_ROUTES.find((d) => d.route.id === c.route)!;
      const events = c.samples.flatMap((s) => s.e ?? []);
      for (const e of def.events) expect(events, `${id} 事件 ${e}`).toContain(e);
    }
  });
});
