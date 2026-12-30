/**
 * 57 号 T14 trace 夹具（fixtures/doc57-trace.json）的唯一记录与序列化纯函数：
 * dynamicVisualTraces.test.ts 与 tools/testing/update-baselines.mjs（dynamic-traces 目标）共用这一份实现。
 */
import { type RunCaseReport } from './core/runner.js';
import { PROTOCOL_VERSION, type CaseDef, type Verdict } from './core/types.js';
import { type Obstacle } from './probes/trajectory.js';
import {
  BANK_OBSTACLES,
  CONTRACT,
  DOC57_TRACES_SCENARIO,
  HOME_OBSTACLES,
  SOFA_OBSTACLE,
  WORLD_TRACE_ROUTES,
  type WorldTraceRouteDef,
} from './scenarios/doc57Traces.js';

export const RECORDED_SLICES: readonly number[] = [16, 250];
const FIXTURE_TOLERANCE = 1e-3;


const r4 = (v: number): number => Math.round(v * 1e4) / 1e4;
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
export interface FixturePlan {
  t0: number;
  pts: number[][];
  tMs: number[];
}
export interface FixtureFrame {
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
export interface FixtureCase {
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
export interface Fixture {
  kind: string;
  protocol: string;
  adapter: string;
  generator: string;
  slices: number[];
  contract: Record<string, number>;
  obstacles: { home: number[][]; bank: number[][]; sofa: number[] };
  cases: Record<string, FixtureCase>;
}


/** 实际走过的屏幕路程：按每帧的 trace 折线逐段累加（拐弯那一帧是 L 形，不能按帧首尾的直线算） */
export function pathLength(report: RunCaseReport): number {
  let len = 0;
  for (let i = 1; i < report.frames.length; i++) len += frameLength(report.frames[i - 1]!, report.frames[i]!, 1);
  return len;
}

/** 这一帧真的走到的路径点（trace 去掉帧首位置和当前帧位置） */
export function waypointsOf(sample: RunCaseReport['frames'][number]): number[][] {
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
export function serializeFixture(fixture: Fixture): string {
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
export function diffRecorded(live: unknown, stored: unknown, path: string, out: string[]): void {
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

export function caseId(routeId: string, slice: number, role: 'full' | 'cruise' = 'full'): string {
  return `doc57.trace.${routeId}.${slice}ms${role === 'cruise' ? '.cruise' : ''}`;
}

/** 从已跑完的 case 报告组装夹具对象（30 个 [16,250] full case，与原测试 liveFixture 完全一致） */
export function buildDoc57TraceFixture(reports: ReadonlyMap<string, RunCaseReport>): Fixture {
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
