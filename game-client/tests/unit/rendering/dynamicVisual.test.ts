import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  POLICY_VERSION,
  type CaseDef,
  type FrameSample,
  type ReviewManifest,
  type ReviewRecord,
  type ScenarioAdapter,
} from '../../dynamic-visual/core/types.js';
import {
  DynamicVisualRegistry,
  computeCaseKey,
  resolveSampleMode,
} from '../../dynamic-visual/core/registry.js';
import { runDynamicVisualCase } from '../../dynamic-visual/core/runner.js';
import { createSeededRng } from '../../dynamic-visual/core/clock.js';
import {
  ALL_ASSERTIONS,
  ASSERTION_PROBES,
  D01_ConnectionCheck,
  D02_AttachmentCheck,
  D03_TrajectoryCheck,
  D04_CollisionCheck,
  D05_GroundContactCheck,
  D06_BoneLengthCheck,
  D07_MotionContinuityCheck,
  D08_CycleSeamCheck,
  D09_OcclusionCheck,
  D10_SpeedSyncCheck,
  D11_StateTransitionCheck,
  D12_VisualReviewCheck,
  pointAtTime,
  shortestAngleDeltaDeg,
} from '../../dynamic-visual/assertions/index.js';
import {
  buildOfflineHtmlReport,
  escapeHtml,
} from '../../dynamic-visual/report/html.js';
import {
  ActorTrajectoryAdapter,
  AutoDoorAdapter,
  BusVehicleAdapter,
} from '../../dynamic-visual/adapters/baselineAdapters.js';

const REVIEW = 'D12_VisualReviewCheck';

function makeBaseCase(overrides: Partial<CaseDef> = {}): CaseDef {
  return {
    id: 'case-base',
    subject: { kind: 'human', id: 'player_f', geometryKey: 'human-f-v1' },
    actionId: 'walk',
    view: { id: 'down-1x', facing: 'down', zoom: 1 },
    timeline: { kind: 'cycle', phases: 32, minFrames: 32, seamCheck: true },
    seed: 1001,
    adapterId: 'adapter-actor-trajectory',
    dependencies: ['game-client/src/render/character.ts'],
    assertionIds: ['D01_ConnectionCheck'],
    parameters: {},
    ...overrides,
  };
}

/** 进 runner / registry 的循环 case 必须要求视觉审阅（登记规则） */
function makeVisualCase(overrides: Partial<CaseDef> = {}): CaseDef {
  return makeBaseCase({ assertionIds: ['D01_ConnectionCheck', REVIEW], ...overrides });
}

function makeSample(overrides: Partial<FrameSample> = {}): FrameSample {
  return {
    frame: 0,
    tMs: 0,
    events: [],
    anchors: [],
    state: {},
    artifactId: 'frame-000',
    ...overrides,
  };
}

function frameArtifacts(prefix: string, n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${String(i).padStart(3, '0')}`,
    kind: 'frame' as const,
    path: `frames/${String(i).padStart(3, '0')}.png`,
    sizeBytes: 10,
    sha256: '0'.repeat(64),
    frame: i,
  }));
}

function clipArtifact(clipId: string, speed: number) {
  return { id: `${clipId}.webm`, kind: 'video' as const, path: `clips/${clipId}.webm`, sizeBytes: 10, sha256: '1'.repeat(64), clipId, speed, fps: 60 };
}

// ---------------------------------------------------------------------------
// U60-01: CaseKey determinism, sensitivity & validation
// ---------------------------------------------------------------------------
describe('U60-01: CaseKey determinism and registry validation', () => {
  it('produces identical CaseKey/SHA-256 regardless of parameter key insertion order', () => {
    const a = makeBaseCase({ parameters: { z: 1, a: { y: 2, x: 3 } } });
    const b = makeBaseCase({ parameters: { a: { x: 3, y: 2 }, z: 1 } });
    expect(computeCaseKey(a)).toEqual(computeCaseKey(b));
  });

  it('changes CaseKey when seed, view, action, dependency or any timeline sampling field changes', () => {
    const base = computeCaseKey(makeBaseCase()).caseHash;
    expect(computeCaseKey(makeBaseCase({ seed: 1002 })).caseHash).not.toBe(base);
    expect(computeCaseKey(makeBaseCase({ actionId: 'run' })).caseHash).not.toBe(base);
    expect(
      computeCaseKey(makeBaseCase({ view: { id: 'up-1x', facing: 'up', zoom: 1 } })).caseHash,
    ).not.toBe(base);
    expect(
      computeCaseKey(makeBaseCase({ dependencies: ['game-client/src/render/other.ts'] })).caseHash,
    ).not.toBe(base);
    const continuous = makeBaseCase({
      timeline: { kind: 'cycle', cycles: 3, minFrames: 1, sampleMode: 'continuous', frameRate: 60, speeds: [1, 0.25] },
    });
    const hash = computeCaseKey(continuous).caseHash;
    expect(hash).not.toBe(base);
    expect(computeCaseKey({ ...continuous, timeline: { ...continuous.timeline, sampleMode: undefined } }).caseHash).not.toBe(hash);
    expect(computeCaseKey({ ...continuous, timeline: { ...continuous.timeline, frameRate: 30 } }).caseHash).not.toBe(hash);
    expect(computeCaseKey({ ...continuous, timeline: { ...continuous.timeline, speeds: [1] } }).caseHash).not.toBe(hash);
    // 显式写默认值 = 未声明（帧率 60 是 runner 默认）：两者是同一个 case 定义
    expect(computeCaseKey(continuous).caseHash).toBe(
      computeCaseKey(makeBaseCase({ timeline: { ...continuous.timeline, speeds: [1, 0.25] } })).caseHash,
    );
  });

  it('U60-01: 1000 fixed-seed permutations are reproducible, pairwise distinct and independent of key order', () => {
    const rng = createSeededRng(20261215);
    const hashes = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const seed = Math.floor(rng() * 1e9);
      const phases = 8 + Math.floor(rng() * 56);
      const facing = (['up', 'down', 'left', 'right'] as const)[Math.floor(rng() * 4)];
      const timeline = {
        kind: 'cycle' as const,
        phases,
        minFrames: phases,
        seamCheck: rng() < 0.5,
        ...(rng() < 0.3 ? { sampleMode: 'continuous' as const, cycles: 3 + Math.floor(rng() * 3), frameRate: rng() < 0.5 ? (60 as const) : (30 as const), speeds: rng() < 0.5 ? ([1, 0.25] as const) : ([1] as const) } : {}),
      };
      const p1 = { z: rng(), a: rng(), nested: { y: rng(), x: rng() }, list: [rng(), rng()] };
      const p2 = { list: [...p1.list], nested: { x: p1.nested.x, y: p1.nested.y }, a: p1.a, z: p1.z };
      const a = computeCaseKey(makeVisualCase({ id: `perm-${i}`, seed, view: { id: `${facing}-1x`, facing, zoom: 1 }, timeline, parameters: p1 }));
      const b = computeCaseKey(makeVisualCase({ id: `perm-${i}`, seed, view: { id: `${facing}-1x`, facing, zoom: 1 }, timeline, parameters: p2 }));
      expect(b.caseKey).toBe(a.caseKey);
      expect(b.caseHash).toMatch(/^[0-9a-f]{64}$/);
      hashes.add(a.caseHash);
    }
    expect(hashes.size).toBe(1000);
  });

  it('rejects NaN, Infinity, invalid space, duplicate IDs, and unknown adapters', () => {
    expect(() => computeCaseKey(makeBaseCase({ seed: Number.NaN }))).toThrow();
    expect(() => computeCaseKey(makeBaseCase({ parameters: { bad: Infinity } }))).toThrow();
    expect(() => computeCaseKey(makeBaseCase({ parameters: { bad: Number.NaN } }))).toThrow();
    expect(() => computeCaseKey(makeBaseCase({ timeline: { kind: 'cycle', minFrames: 32, frameRate: Number.NaN as 60 } }))).toThrow();
    expect(() =>
      computeCaseKey(
        makeBaseCase({
          view: {
            id: 'bad-crop',
            zoom: 1,
            crop: { x: 0, y: 0, width: 10, height: 10, space: 'invalid' as 'svg' },
          },
        }),
      ),
    ).toThrow();

    const reg = new DynamicVisualRegistry();
    const actorAdapter = new ActorTrajectoryAdapter();
    reg.registerAdapter(actorAdapter);
    expect(() => reg.registerAdapter(actorAdapter)).toThrow();

    expect(() =>
      reg.registerScenario({
        id: 'sc-bad-adapter',
        domain: 'human',
        dependencies: [],
        cases: [makeVisualCase({ id: 'c1', adapterId: 'missing-adapter' })],
      }),
    ).toThrow(/unregistered adapter/);

    reg.registerScenario({
      id: 'sc-ok',
      domain: 'human',
      dependencies: [],
      cases: [makeVisualCase({ id: 'c-dup' })],
    });
    expect(() =>
      reg.registerScenario({
        id: 'sc-dup-case',
        domain: 'human',
        dependencies: [],
        cases: [makeVisualCase({ id: 'c-dup' })],
      }),
    ).toThrow(/Duplicate/);
    // 登记失败的场景不能留下半份：重复 id 的场景没有进登记表
    expect(reg.expandCases().map((c) => c.id)).toEqual(['c-dup']);
  });

  it('registerScenario rejects unsupported action / facing / timeline / kind, missing probes, bad sampling and visual cases without D12', () => {
    const reg = new DynamicVisualRegistry();
    reg.registerAdapter(new ActorTrajectoryAdapter());
    reg.registerAdapter(new AutoDoorAdapter());
    const rejects = (scenario: Parameters<DynamicVisualRegistry['registerScenario']>[0], pattern: RegExp): void => {
      expect(() => reg.registerScenario(scenario)).toThrow(pattern);
    };
    const sc = (id: string, c: Partial<CaseDef>) => ({ id, domain: 'x', dependencies: [] as readonly string[], cases: [makeVisualCase({ id: `case-${id}`, ...c })] });
    rejects(sc('action', { actionId: 'fly' }), /unsupported action "fly"/);
    // 门 adapter 一个朝向都不声明：有朝向的 case 不能靠它跑
    rejects(
      { id: 'facing', domain: 'x', dependencies: [], cases: [makeVisualCase({ id: 'case-facing', adapterId: 'adapter-auto-door', subject: { kind: 'environment', id: 'd', geometryKey: 'd' }, actionId: 'auto_door_cycle', view: { id: 'f', facing: 'up', zoom: 1 }, timeline: { kind: 'transition', minFrames: 16 }, assertionIds: ['D04_CollisionCheck', REVIEW] })] },
      /declares no supportedFacings/,
    );
    rejects(sc('facing-actor', { view: { id: 'up-1x', facing: 'diagonal' as 'up', zoom: 1 } }), /unsupported facing "diagonal"/);
    rejects(sc('timeline', { timeline: { kind: 'timed', minFrames: 16 } }), /unsupported timeline "timed"/);
    rejects(sc('kind', { subject: { kind: 'entity', id: 'bus', geometryKey: 'b' } }), /unsupported subject kind "entity"/);
    // 探针：actor adapter 没有 collision，D04 喂不到
    rejects(sc('probe', { assertionIds: ['D04_CollisionCheck', REVIEW] }), /probe "collision"/);
    // 采样：声明了 fixed-phase 但 adapter 没有 seek（门 adapter 只有 step）
    rejects(
      { id: 'mode', domain: 'x', dependencies: [], cases: [makeVisualCase({ id: 'case-mode', adapterId: 'adapter-auto-door', subject: { kind: 'environment', id: 'd', geometryKey: 'd' }, actionId: 'auto_door_cycle', view: { id: 'front', zoom: 1 }, timeline: { kind: 'transition', minFrames: 16, sampleMode: 'fixed-phase' }, assertionIds: ['D04_CollisionCheck', REVIEW] })] },
      /no seek\(\)/,
    );
    rejects(sc('cycles', { timeline: { kind: 'cycle', minFrames: 1, sampleMode: 'continuous', cycles: 2 }, assertionIds: ['D08_CycleSeamCheck', REVIEW] }), /at least 3 complete cycles/);
    rejects(sc('frames', { timeline: { kind: 'path', minFrames: 4 }, assertionIds: ['D03_TrajectoryCheck', REVIEW] }), /at least 16 continuous samples/);
    rejects(sc('rate', { timeline: { kind: 'cycle', minFrames: 1, sampleMode: 'continuous', cycles: 3, frameRate: 50 as 60 }, assertionIds: ['D08_CycleSeamCheck', REVIEW] }), /frameRate 50/);
    rejects(sc('unknown-assertion', { assertionIds: ['D99_Nothing', REVIEW] }), /unknown assertion "D99_Nothing"/);
    rejects(sc('no-assertions', { assertionIds: [] }), /declares no assertions/);
    // 视觉 case（循环或连续）不要求 D12 = 拒绝
    rejects(sc('no-d12-cycle', { assertionIds: ['D01_ConnectionCheck'] }), /must require "D12_VisualReviewCheck"/);
    rejects(
      { id: 'no-d12-continuous', domain: 'x', dependencies: [], cases: [makeVisualCase({ id: 'case-no-d12c', adapterId: 'adapter-auto-door', subject: { kind: 'environment', id: 'd', geometryKey: 'd' }, actionId: 'auto_door_cycle', view: { id: 'front', zoom: 1 }, timeline: { kind: 'transition', minFrames: 16, sampleMode: 'continuous' }, assertionIds: ['D04_CollisionCheck'] })] },
      /must require "D12_VisualReviewCheck"/,
    );
    // 每条检测器的探针需求都登记在 ASSERTION_PROBES，runner 与 registry 共用一份
    expect(ASSERTION_PROBES.get('D01_ConnectionCheck')).toEqual(['anchors']);
    expect(ASSERTION_PROBES.get('D03_TrajectoryCheck')).toEqual(['trajectory']);
    expect(ASSERTION_PROBES.get('D05_GroundContactCheck')).toEqual(['contact']);
    expect(ASSERTION_PROBES.get('D10_SpeedSyncCheck')).toEqual(['trajectory', 'state']);
    expect(ASSERTION_PROBES.get(REVIEW)).toEqual([]);
    expect(reg.expandCases()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// U60-02: Runner sampling (32 phases + seam, non-cycle >=16 frames, missing phase -> BLOCKED)
// ---------------------------------------------------------------------------
describe('U60-02: Runner cycle/transition sampling and missing-phase blocking', () => {
  it('samples 32 phases + 0/1 seam frame (33 frames total) for cycle timeline', async () => {
    const adapter = new ActorTrajectoryAdapter();
    const testCase = makeVisualCase({
      assertionIds: ['D01_ConnectionCheck', 'D08_CycleSeamCheck'],
      parameters: {
        connections: [{ parentAnchorId: 'wrist_socket', childAnchorId: 'hand_root' }],
      },
    });
    const report = await runDynamicVisualCase(testCase, adapter, ALL_ASSERTIONS, new AbortController().signal);
    expect(report.frames).toHaveLength(33);
    expect(report.frames[0].phase).toBe(0);
    expect(report.frames[32].phase).toBe(1);
    expect(report.autoVerdict).toBe('PASS');
    // 没有审阅：自动层过了，最终仍是 BLOCKED，并且报告标明这是固定相位采样
    expect(report.finalVerdict).toBe('BLOCKED');
    expect(report.sampleMode).toBe('fixed-phase');
    expect(report.frames.every((f) => f.timing === undefined)).toBe(true);
    expect(adapter.resetCount).toBe(1);
    expect(adapter.disposeCount).toBe(1);
  });

  it('marks case BLOCKED when a cycle phase is missing or mismatched', async () => {
    const brokenAdapter: ScenarioAdapter = {
      id: 'broken-cycle',
      version: '1.0.0',
      capabilities: {
        supportedKinds: ['human'],
        supportedActions: ['walk'],
        supportedFacings: ['down'],
        supportedTimelines: ['cycle'],
        probes: ['anchors'],
      },
      async setup() {},
      async start() {},
      async seek() {},
      async observe() {
        return makeSample({ frame: 0, tMs: 0, phase: 0.999 });
      },
      async reset() {},
      async dispose() {},
    };
    const report = await runDynamicVisualCase(
      makeVisualCase({ adapterId: 'broken-cycle' }),
      brokenAdapter,
      ALL_ASSERTIONS,
      new AbortController().signal,
    );
    expect(report.finalVerdict).toBe('BLOCKED');
    expect(report.blockedReason).toContain('phase');
  });

  it('a cycle timeline on a step-only adapter samples continuously: ≥3 complete cycles, clock timestamps, 0/1 seam never faked', async () => {
    let frame = 0;
    const stepping: ScenarioAdapter = {
      id: 'stepping',
      version: '1.0.0',
      capabilities: { supportedKinds: ['human'], supportedActions: ['walk'], supportedFacings: ['down'], supportedTimelines: ['cycle'], probes: ['pose'] },
      async setup() {},
      async start() {
        frame = 0;
      },
      async step() {},
      async observe() {
        // 30 帧一个周期：相位回卷时累计周期 +1；时间戳读这一趟的固定时钟
        const f = frame++;
        const phase = (f % 30) / 30;
        return makeSample({ frame: f, tMs: f * (1000 / 60), phase, cycle: Math.floor(f / 30), state: { angles: { leg: phase * 360 } } });
      },
      async reset() {},
      async dispose() {},
    };
    const report = await runDynamicVisualCase(
      makeVisualCase({ adapterId: 'stepping', timeline: { kind: 'cycle', cycles: 4, minFrames: 1 }, assertionIds: ['D08_CycleSeamCheck', REVIEW] }),
      stepping,
      ALL_ASSERTIONS,
      new AbortController().signal,
    );
    expect(report.sampleMode).toBe('continuous');
    expect(report.assertions.map((a) => a.id)).toEqual(['D08_CycleSeamCheck', REVIEW]);
    expect(report.frames.length).toBeGreaterThanOrEqual(4 * 30 + 1);
    expect(report.frames[report.frames.length - 1].cycle).toBeGreaterThanOrEqual(4);
    // 时间戳是固定时钟给出的（步数 × 帧间隔），不是帧号 × 16 的近似
    report.frames.forEach((f, i) => expect(f.tMs).toBeCloseTo((i * 1000) / 60, 6));
    expect(report.frameTiming?.nominalFrameRate).toBe(60);
    expect(resolveSampleMode({ kind: 'cycle', minFrames: 1 }, { seek: undefined, step: async () => undefined })).toEqual({ mode: 'continuous' });
  });

  it('missing timeline events FAIL the case and are named; dropped and duplicate frames are recorded in timing', async () => {
    let frame = 0;
    let seq = 0;
    const stepping: ScenarioAdapter = {
      id: 'stepping',
      version: '1.0.0',
      capabilities: { supportedKinds: ['human'], supportedActions: ['walk'], supportedFacings: ['down'], supportedTimelines: ['transition'], probes: ['state'] },
      async setup() {},
      async start() {
        frame = 0;
      },
      async step() {},
      async observe() {
        const f = frame++;
        if (f !== 4) seq += 1;
        const late = f === 6 ? { scheduledMs: 0, actualMs: f * (1000 / 60) + 3 * (1000 / 60), droppedBefore: 0 } : undefined;
        return makeSample({ frame: f, tMs: f * (1000 / 60), renderSeq: seq, events: f === 0 ? ['start'] : [], state: {}, timing: late });
      },
      async reset() {},
      async dispose() {},
    };
    const report = await runDynamicVisualCase(
      makeVisualCase({ adapterId: 'stepping', timeline: { kind: 'transition', minFrames: 16, events: ['start', 'contact'] }, assertionIds: ['D11_StateTransitionCheck', REVIEW] }),
      stepping,
      ALL_ASSERTIONS,
      new AbortController().signal,
    );
    const coverage = report.assertions.find((a) => a.id === 'Runner_EventCoverage')!;
    expect(coverage.verdict).toBe('FAIL');
    expect(coverage.reason).toContain('"contact"');
    expect(coverage.reason).not.toContain('"start"');
    expect(report.autoVerdict).toBe('FAIL');
    expect(report.frames).toHaveLength(16);
    expect(report.frames[4].timing!.duplicate).toBe(true);
    expect(report.frames[6].timing!.droppedBefore).toBe(3);
    expect(report.frameTiming?.duplicateFrames).toEqual([4]);
    expect(report.frameTiming?.droppedFrames).toEqual([6]);
  });
});

// ---------------------------------------------------------------------------
// U60-03 & U60-04: All 12 detectors (48 assertions: pass / boundary / fail / missing) + wraparound
// ---------------------------------------------------------------------------
describe('U60-03 & U60-04: 12 detectors (D01-D12) normal/boundary/fail/missing', () => {
  it('D01_ConnectionCheck: pass, boundary (0.5), fail (0.6), missing input (BLOCKED)', () => {
    const tc = makeBaseCase({
      parameters: { connections: [{ parentAnchorId: 'p', childAnchorId: 'c', maxDist: 0.5 }] },
    });
    const sampleAt = (dx: number) =>
      makeSample({
        anchors: [
          { id: 'p', p: { x: 0, y: 0, space: 'svg' }, ownerId: 'a', visible: true },
          { id: 'c', p: { x: dx, y: 0, space: 'svg' }, ownerId: 'a', visible: true },
        ],
      });
    expect(D01_ConnectionCheck({ testCase: tc, samples: [sampleAt(0.2)] }).verdict).toBe('PASS');
    expect(D01_ConnectionCheck({ testCase: tc, samples: [sampleAt(0.5)] }).verdict).toBe('PASS');
    expect(D01_ConnectionCheck({ testCase: tc, samples: [sampleAt(0.6)] }).verdict).toBe('FAIL');
    expect(D01_ConnectionCheck({ testCase: makeBaseCase(), samples: [sampleAt(0)] }).verdict).toBe('BLOCKED');
  });

  it('D02_AttachmentCheck: pass, boundary (1.0 static / 1.5 moving), fail, missing (BLOCKED)', () => {
    const tc = makeBaseCase({
      parameters: { attachments: [{ parentAnchorId: 'hand', itemAnchorId: 'prop' }] },
    });
    const sampleAt = (dx: number, moving: boolean) =>
      makeSample({
        state: { moving },
        anchors: [
          { id: 'hand', p: { x: 0, y: 0, space: 'svg' }, ownerId: 'a', visible: true },
          { id: 'prop', p: { x: dx, y: 0, space: 'svg' }, ownerId: 'i', visible: true },
        ],
      });
    expect(D02_AttachmentCheck({ testCase: tc, samples: [sampleAt(0.8, false)] }).verdict).toBe('PASS');
    expect(D02_AttachmentCheck({ testCase: tc, samples: [sampleAt(1.5, true)] }).verdict).toBe('PASS');
    expect(D02_AttachmentCheck({ testCase: tc, samples: [sampleAt(1.2, false)] }).verdict).toBe('FAIL');
    expect(D02_AttachmentCheck({ testCase: makeBaseCase(), samples: [sampleAt(0, false)] }).verdict).toBe('BLOCKED');
  });

  it('D03_TrajectoryCheck: pass, boundary, fail (jump/out-of-bounds), missing (BLOCKED)', () => {
    const tc = makeBaseCase({
      parameters: { maxStepDist: 5, bounds: { minX: 0, maxX: 100, minY: 0, maxY: 100 } },
    });
    const s0 = makeSample({ frame: 0, tMs: 0, root: { x: 0, y: 0, space: 'world' } });
    const s1Ok = makeSample({ frame: 1, tMs: 16, root: { x: 3, y: 0, space: 'world' } });
    const s1Bound = makeSample({ frame: 1, tMs: 16, root: { x: 5, y: 0, space: 'world' } });
    const s1Jump = makeSample({ frame: 1, tMs: 16, root: { x: 50, y: 0, space: 'world' } });
    expect(D03_TrajectoryCheck({ testCase: tc, samples: [s0, s1Ok] }).verdict).toBe('PASS');
    expect(D03_TrajectoryCheck({ testCase: tc, samples: [s0, s1Bound] }).verdict).toBe('PASS');
    expect(D03_TrajectoryCheck({ testCase: tc, samples: [s0, s1Jump] }).verdict).toBe('FAIL');
    expect(D03_TrajectoryCheck({ testCase: tc, samples: [makeSample()] }).verdict).toBe('BLOCKED');
  });

  it('D03 aligns planned and actual traces by time: a shorter planned trace, uneven sampling, missing time axis (BLOCKED), wrong space (FAIL)', () => {
    const tc = makeBaseCase({ parameters: { maxDeviation: 2, maxStepDist: 1000 } });
    const w = (x: number, y: number) => ({ x, y, space: 'world' as const });
    // 计划：0ms 在 (0,0)，100ms 在 (10,0)，200ms 在 (20,0)，之后没有计划点（计划比实际短）
    const planned = [w(0, 0), w(10, 0), w(20, 0)];
    const times = [0, 100, 200];
    const at = (frame: number, tMs: number, x: number) =>
      makeSample({ frame, tMs, root: w(x, 0), plannedTrace: planned, state: { plannedTraceTMs: times } });
    // 实际采样不均匀（0 / 50 / 150 / 300ms），位置严格按时间落在计划线上
    const aligned = [at(0, 0, 0), at(1, 50, 5), at(2, 150, 15), at(3, 300, 20)];
    expect(D03_TrajectoryCheck({ testCase: tc, samples: aligned }).verdict).toBe('PASS');
    // 下标对齐会把 frame 1 (t=50ms) 配到计划点 1 (t=100ms, x=10)：实际 x=5 会被误判偏差 5；按时间对齐是 0
    expect(pointAtTime(planned, times, 50)).toEqual(w(5, 0));
    // 计划结束之后仍停在过去的位置（终点是 20）= 偏离
    const stuck = [at(0, 0, 0), at(1, 50, 5), at(2, 150, 15), at(3, 300, 15)];
    const dev = D03_TrajectoryCheck({ testCase: tc, samples: stuck });
    expect(dev.verdict).toBe('FAIL');
    expect(dev.frameIds).toEqual([3]);
    // 计划点没有时间轴 = 无法对齐 = BLOCKED（不再按下标配）
    const noAxis = makeSample({ frame: 0, tMs: 0, root: w(0, 0), plannedTrace: planned, state: {} });
    const blocked = D03_TrajectoryCheck({ testCase: tc, samples: [noAxis] });
    expect(blocked.verdict).toBe('BLOCKED');
    expect(blocked.reason).toContain('plannedTraceTMs');
    // 时间轴长度不对 / 递减同样是 BLOCKED
    expect(D03_TrajectoryCheck({ testCase: tc, samples: [{ ...noAxis, state: { plannedTraceTMs: [0, 100] } }] }).verdict).toBe('BLOCKED');
    expect(D03_TrajectoryCheck({ testCase: tc, samples: [{ ...noAxis, state: { plannedTraceTMs: [0, 200, 100] } }] }).verdict).toBe('BLOCKED');
    // 坐标空间误用：计划在 svg、实际在 world → FAIL 并说明
    const mixed = makeSample({ frame: 0, tMs: 0, root: w(0, 0), plannedTrace: [{ x: 0, y: 0, space: 'svg' }], state: { plannedTraceTMs: [0] } });
    const space = D03_TrajectoryCheck({ testCase: tc, samples: [mixed] });
    expect(space.verdict).toBe('FAIL');
    expect(space.reason).toContain('differs from root space');
  });

  it('D04_CollisionCheck: pass, boundary (0.1), fail (0.2), missing (BLOCKED)', () => {
    const tc = makeBaseCase();
    expect(D04_CollisionCheck({ testCase: tc, samples: [makeSample({ state: { penetration: 0 } })] }).verdict).toBe('PASS');
    expect(D04_CollisionCheck({ testCase: tc, samples: [makeSample({ state: { penetration: 0.1 } })] }).verdict).toBe('PASS');
    expect(D04_CollisionCheck({ testCase: tc, samples: [makeSample({ state: { penetration: 0.2 } })] }).verdict).toBe('FAIL');
    expect(D04_CollisionCheck({ testCase: tc, samples: [makeSample()] }).verdict).toBe('BLOCKED');
  });

  it('D05_GroundContactCheck: pass, boundary (1.0u), fail (1.5u), missing (BLOCKED)', () => {
    const tc = makeBaseCase({ parameters: { supportFootAnchorId: 'foot', maxDrift: 1.0 } });
    const makePair = (drift: number) => [
      makeSample({
        frame: 0,
        tMs: 0,
        state: { grounded: true },
        anchors: [{ id: 'foot', p: { x: 0, y: 0, space: 'world' }, ownerId: 'a', visible: true }],
      }),
      makeSample({
        frame: 1,
        tMs: 16,
        state: { grounded: true },
        anchors: [{ id: 'foot', p: { x: drift, y: 0, space: 'world' }, ownerId: 'a', visible: true }],
      }),
    ];
    expect(D05_GroundContactCheck({ testCase: tc, samples: makePair(0.3) }).verdict).toBe('PASS');
    expect(D05_GroundContactCheck({ testCase: tc, samples: makePair(1.0) }).verdict).toBe('PASS');
    expect(D05_GroundContactCheck({ testCase: tc, samples: makePair(1.5) }).verdict).toBe('FAIL');
    expect(D05_GroundContactCheck({ testCase: makeBaseCase(), samples: makePair(0) }).verdict).toBe('BLOCKED');
  });

  it('D05 checks every supporting foot per frame: one paw sliding while the other is planted is caught (single-foot spec would hide it)', () => {
    const tc = makeBaseCase({ parameters: { supportFootAnchorIds: ['left', 'right'], maxDrift: 1.0 } });
    const foot = (id: string, x: number) => ({ id, p: { x, y: 0, space: 'world' as const }, ownerId: 'a', visible: true });
    const samples = [
      makeSample({ frame: 0, tMs: 0, state: { groundedFeet: ['left', 'right'] }, anchors: [foot('left', 0), foot('right', 0)] }),
      makeSample({ frame: 1, tMs: 16, state: { groundedFeet: ['left', 'right'] }, anchors: [foot('left', 0.2), foot('right', 0)] }),
      makeSample({ frame: 2, tMs: 32, state: { groundedFeet: ['left', 'right'] }, anchors: [foot('left', 0.2), foot('right', 0.2)] }),
      makeSample({ frame: 3, tMs: 48, state: { groundedFeet: ['left', 'right'] }, anchors: [foot('left', 0.2), foot('right', 0.4)] }),
      // 左脚离地后再落地：接触窗重新开始计
      makeSample({ frame: 4, tMs: 64, state: { groundedFeet: ['right'] }, anchors: [foot('left', 5), foot('right', 0.4)] }),
      makeSample({ frame: 5, tMs: 80, state: { groundedFeet: ['left', 'right'] }, anchors: [foot('left', 5.2), foot('right', 0.4)] }),
    ];
    const ok = D05_GroundContactCheck({ testCase: tc, samples });
    expect(ok.verdict).toBe('PASS');
    expect(ok.actual).toBeCloseTo(0.4, 5);
    // 边界：右脚累计 0.2+0.8 = 1.0 恰好等于阈值 → PASS（之后保持在 1.0 不再动）
    const rightAt = (x: number) => samples.map((s, i) => (i >= 3 ? { ...s, anchors: [foot('left', i === 3 ? 0.2 : s.anchors[0]!.p.x), foot('right', x)] } : s));
    const boundary = D05_GroundContactCheck({ testCase: tc, samples: rightAt(1.0) });
    expect(boundary.verdict).toBe('PASS');
    expect(boundary.actual).toBeCloseTo(1.0, 5);
    // 右脚多滑 0.1 → FAIL，理由点名是哪只脚
    const drift = D05_GroundContactCheck({ testCase: tc, samples: rightAt(1.1) });
    expect(drift.verdict).toBe('FAIL');
    // 支撑窗内从滑步那一帧起每一帧都超限，和单脚版一致
    expect(drift.frameIds).toEqual([3, 4, 5]);
    expect(drift.reason).toContain('"right"');
    // 旧的 单脚参数只盯左脚时，这次滑步是看不见的——这就是缺陷本身
    const single = D05_GroundContactCheck({
      testCase: makeBaseCase({ parameters: { supportFootAnchorId: 'left', maxDrift: 1.0 } }),
      samples,
    });
    expect(single.verdict).toBe('PASS');
    // 在支撑却缺锚点 → BLOCKED；没列任何足 → BLOCKED
    const missingAnchor = D05_GroundContactCheck({
      testCase: tc,
      samples: [{ ...samples[0], anchors: [foot('left', 0)] }],
    });
    expect(missingAnchor.verdict).toBe('BLOCKED');
    expect(D05_GroundContactCheck({ testCase: makeBaseCase(), samples }).verdict).toBe('BLOCKED');
  });

  it('D06_BoneLengthCheck: pass (3D non-projected), boundary (1%), fail (5%), missing (BLOCKED)', () => {
    const tc = makeBaseCase({
      parameters: { bones: [{ startAnchorId: 'a', endAnchorId: 'b', restLength: 100, maxErrorRatio: 0.01 }] },
    });
    // 3D non-projected length: sqrt(60^2 + 0^2 + 80^2) = 100
    const s3d = makeSample({
      anchors: [
        { id: 'a', p: { x: 0, y: 0, space: 'svg' }, ownerId: 'p', visible: true, meta: { z: 0 } },
        { id: 'b', p: { x: 60, y: 0, space: 'svg' }, ownerId: 'p', visible: true, meta: { z: 80 } },
      ],
    });
    const sBound = makeSample({
      anchors: [
        { id: 'a', p: { x: 0, y: 0, space: 'svg' }, ownerId: 'p', visible: true },
        { id: 'b', p: { x: 101, y: 0, space: 'svg' }, ownerId: 'p', visible: true },
      ],
    });
    const sFail = makeSample({
      anchors: [
        { id: 'a', p: { x: 0, y: 0, space: 'svg' }, ownerId: 'p', visible: true },
        { id: 'b', p: { x: 105, y: 0, space: 'svg' }, ownerId: 'p', visible: true },
      ],
    });
    expect(D06_BoneLengthCheck({ testCase: tc, samples: [s3d] }).verdict).toBe('PASS');
    expect(D06_BoneLengthCheck({ testCase: tc, samples: [sBound] }).verdict).toBe('PASS');
    expect(D06_BoneLengthCheck({ testCase: tc, samples: [sFail] }).verdict).toBe('FAIL');
    expect(D06_BoneLengthCheck({ testCase: makeBaseCase(), samples: [s3d] }).verdict).toBe('BLOCKED');
  });

  it('D07_MotionContinuityCheck: handles 180°/-180° wraparound, boundary, fail, missing (BLOCKED)', () => {
    expect(shortestAngleDeltaDeg(179, -179)).toBeCloseTo(2, 5);
    expect(shortestAngleDeltaDeg(-179, 179)).toBeCloseTo(-2, 5);

    const tc = makeBaseCase({ parameters: { angleKeys: ['heading'], maxDeltaDeg: 10 } });
    const pair = (a: number, b: number) => [
      makeSample({ frame: 0, tMs: 0, state: { angles: { heading: a } } }),
      makeSample({ frame: 1, tMs: 16, state: { angles: { heading: b } } }),
    ];
    expect(D07_MotionContinuityCheck({ testCase: tc, samples: pair(179, -179) }).verdict).toBe('PASS');
    expect(D07_MotionContinuityCheck({ testCase: tc, samples: pair(175, -175) }).verdict).toBe('PASS');
    expect(D07_MotionContinuityCheck({ testCase: tc, samples: pair(0, 45) }).verdict).toBe('FAIL');
    expect(D07_MotionContinuityCheck({ testCase: makeBaseCase(), samples: pair(0, 1) }).verdict).toBe('BLOCKED');
  });

  it('D08_CycleSeamCheck: pass, boundary (3°), fail (5°), missing (BLOCKED)', () => {
    const tc = makeBaseCase({ parameters: { maxSeamDeg: 3 } });
    const pair = (a: number, b: number) => [
      makeSample({ frame: 0, tMs: 0, phase: 0, state: { angles: { leg: a } } }),
      makeSample({ frame: 32, tMs: 512, phase: 1, state: { angles: { leg: b } } }),
    ];
    expect(D08_CycleSeamCheck({ testCase: tc, samples: pair(179, -179.5) }).verdict).toBe('PASS');
    expect(D08_CycleSeamCheck({ testCase: tc, samples: pair(0, 3) }).verdict).toBe('PASS');
    expect(D08_CycleSeamCheck({ testCase: tc, samples: pair(0, 5) }).verdict).toBe('FAIL');
    expect(D08_CycleSeamCheck({ testCase: tc, samples: [makeSample()] }).verdict).toBe('BLOCKED');
  });

  it('D09_OcclusionCheck: pass, NA (facing mismatch), fail (inverted zIndex), missing (BLOCKED)', () => {
    const tc = makeBaseCase({
      view: { id: 'up-1x', facing: 'up', zoom: 1 },
      parameters: {
        occlusionRules: [{ frontAnchorId: 'hand', backAnchorId: 'torso', whenFacing: 'up' }],
      },
    });
    const sampleZ = (handZ: number, torsoZ: number) =>
      makeSample({
        anchors: [
          { id: 'hand', p: { x: 0, y: 0, space: 'svg' }, ownerId: 'a', visible: true, zIndex: handZ },
          { id: 'torso', p: { x: 0, y: 0, space: 'svg' }, ownerId: 'a', visible: true, zIndex: torsoZ },
        ],
      });
    expect(D09_OcclusionCheck({ testCase: tc, samples: [sampleZ(5, 3)] }).verdict).toBe('PASS');
    expect(
      D09_OcclusionCheck({
        testCase: { ...tc, view: { id: 'down-1x', facing: 'down', zoom: 1 } },
        samples: [sampleZ(1, 3)],
      }).verdict,
    ).toBe('NA');
    expect(D09_OcclusionCheck({ testCase: tc, samples: [sampleZ(2, 5)] }).verdict).toBe('FAIL');
    expect(D09_OcclusionCheck({ testCase: makeBaseCase(), samples: [sampleZ(5, 3)] }).verdict).toBe('BLOCKED');
  });

  it('D09 takes pixel / visibility evidence: requirePixel + zIndex-only = FAIL, low alpha = FAIL, pixel coverage decides, invisible layers are skipped', () => {
    const rules = [{ frontAnchorId: 'sleeve', backAnchorId: 'arm' }];
    const base = makeBaseCase({ parameters: { occlusionRules: rules } });
    const sample = (state: Record<string, unknown>, front: Record<string, unknown> = {}) =>
      makeSample({
        state,
        anchors: [
          { id: 'sleeve', p: { x: 0, y: 0, space: 'svg' }, ownerId: 'a', visible: true, zIndex: 5, ...front },
          { id: 'arm', p: { x: 0, y: 0, space: 'svg' }, ownerId: 'a', visible: true, zIndex: 3 },
        ],
      });
    // 没有 requirePixel：只有 zIndex 仍 PASS，但理由说明只有 DOM 序
    const domOnly = D09_OcclusionCheck({ testCase: base, samples: [sample({})] });
    expect(domOnly.verdict).toBe('PASS');
    expect(domOnly.reason).toContain('DOM order only');
    // requirePixel：只有 DOM 序 → FAIL（DOM 序不是充分条件）
    const require = makeBaseCase({ parameters: { occlusionRules: rules, occlusion: { requirePixel: true } } });
    const onlyDom = D09_OcclusionCheck({ testCase: require, samples: [sample({})] });
    expect(onlyDom.verdict).toBe('FAIL');
    expect(onlyDom.reason).toContain('only DOM order is available');
    // 边界：覆盖率正好等于阈值 0.5 → PASS
    const boundary = D09_OcclusionCheck({ testCase: require, samples: [sample({}, { meta: { alpha: 1, pixelCoverage: 0.5 } })] });
    expect(boundary.verdict).toBe('PASS');
    // 负向：覆盖率 0.3 → FAIL；zIndex 对但像素证据说没遮住同样 FAIL
    const thin = D09_OcclusionCheck({ testCase: require, samples: [sample({}, { meta: { alpha: 1, pixelCoverage: 0.3 } })] });
    expect(thin.verdict).toBe('FAIL');
    expect(thin.reason).toContain('Pixel coverage 0.30');
    // 透明度低于阈值 = 没遮住
    const alpha = D09_OcclusionCheck({ testCase: require, samples: [sample({}, { meta: { alpha: 0.2 } })] });
    expect(alpha.verdict).toBe('FAIL');
    expect(alpha.reason).toContain('alpha 0.20');
    // probes/layers.occlusionEvidence() 的输出形态：像素覆盖率 + 画序
    const evidence = D09_OcclusionCheck({
      testCase: require,
      samples: [
        sample({
          occlusion: [
            { frontId: 'sleeve', backId: 'arm', frontPaintsAbove: true, frontVisible: true, backVisible: true, frontOpacity: 1, overlapAlpha: { coverage: 0.9, meanAlpha: 1 } },
          ],
        }),
      ],
    });
    expect(evidence.verdict).toBe('PASS');
    expect(evidence.reason).toContain('pixel evidence (1/1');
    const paintFail = D09_OcclusionCheck({
      testCase: require,
      samples: [
        sample({
          occlusion: [
            { frontId: 'sleeve', backId: 'arm', frontPaintsAbove: false, frontVisible: true, backVisible: true, frontOpacity: 1, overlapAlpha: { coverage: 0.9, meanAlpha: 1 } },
          ],
        }),
      ],
    });
    expect(paintFail.verdict).toBe('FAIL');
    expect(paintFail.reason).toContain('Paint order');
    const noPixels = D09_OcclusionCheck({
      testCase: require,
      samples: [sample({ occlusion: [{ frontId: 'sleeve', backId: 'arm', frontPaintsAbove: true, frontVisible: true, backVisible: true, frontOpacity: 1, overlapAlpha: null }] })],
    });
    expect(noPixels.verdict).toBe('FAIL');
    expect(noPixels.reason).toContain('only DOM order');
    // ProbeResult 形态：PASS / FAIL / BLOCKED / NA
    const probe = (verdict: string) => sample({ probes: [{ id: 'sleeve>arm', verdict: verdict as 'PASS', metric: 'coverage', actual: 0.9 }] });
    expect(D09_OcclusionCheck({ testCase: require, samples: [probe('PASS')] }).verdict).toBe('PASS');
    expect(D09_OcclusionCheck({ testCase: require, samples: [probe('FAIL')] }).verdict).toBe('FAIL');
    expect(D09_OcclusionCheck({ testCase: require, samples: [probe('BLOCKED')] }).verdict).toBe('BLOCKED');
    expect(D09_OcclusionCheck({ testCase: require, samples: [probe('NA')] }).verdict).toBe('FAIL');
    // 这一帧袖子根本没画：规则不适用，不算检查过（全部不适用 = NA）
    const invisible = D09_OcclusionCheck({ testCase: require, samples: [sample({ occlusion: [{ frontId: 'sleeve', backId: 'arm', frontPaintsAbove: null, frontVisible: false, backVisible: true, frontOpacity: 1, overlapAlpha: null }] })] });
    expect(invisible.verdict).toBe('NA');
  });

  it('D10_SpeedSyncCheck: pass, boundary, fail (footstep while stopped), missing (BLOCKED) — expectation from the scenario speed contract', () => {
    const tc = makeBaseCase({ parameters: { maxSpeedErrorRatio: 0.15, speedContract: { value: 100, unit: 'world-units/s', source: 'TESTING.md §6.3.2 walk speed' } } });
    const s0 = makeSample({ frame: 0, tMs: 0, root: { x: 0, y: 0, space: 'world' }, state: { moving: true } });
    const s1Ok = makeSample({ frame: 1, tMs: 100, root: { x: 10, y: 0, space: 'world' }, state: { moving: true } });
    const s1Bound = makeSample({ frame: 1, tMs: 100, root: { x: 11.5, y: 0, space: 'world' }, state: { moving: true } });
    const s1StoppedStep = makeSample({ frame: 1, tMs: 100, root: { x: 0, y: 0, space: 'world' }, events: ['footstep'], state: { moving: false } });
    expect(D10_SpeedSyncCheck({ testCase: tc, samples: [s0, s1Ok] }).verdict).toBe('PASS');
    expect(D10_SpeedSyncCheck({ testCase: tc, samples: [s0, s1Bound] }).verdict).toBe('PASS');
    expect(D10_SpeedSyncCheck({ testCase: tc, samples: [s0, s1StoppedStep] }).verdict).toBe('FAIL');
    expect(D10_SpeedSyncCheck({ testCase: tc, samples: [makeSample()] }).verdict).toBe('BLOCKED');
  });

  it('D10 never trusts adapter-reported expectedSpeed: no contract = BLOCKED, wrong unit = FAIL, moved while stopped = FAIL', () => {
    // adapter 自己报 expectedSpeed = 100，但场景没有合同 → BLOCKED（拿生产输出和它自己比没有意义）
    const noContract = makeBaseCase({ parameters: { maxSpeedErrorRatio: 0.15 } });
    const samples = [
      makeSample({ frame: 0, tMs: 0, root: { x: 0, y: 0, space: 'world' }, state: { moving: true, expectedSpeed: 100 } }),
      makeSample({ frame: 1, tMs: 100, root: { x: 10, y: 0, space: 'world' }, state: { moving: true, expectedSpeed: 100 } }),
    ];
    const blocked = D10_SpeedSyncCheck({ testCase: noContract, samples });
    expect(blocked.verdict).toBe('BLOCKED');
    expect(blocked.reason).toContain('speedContract');
    expect(D10_SpeedSyncCheck({ testCase: makeBaseCase({ parameters: { speedContract: { value: 100, unit: 'world-units/s' } } }), samples }).verdict).toBe('BLOCKED');
    expect(D10_SpeedSyncCheck({ testCase: makeBaseCase({ parameters: { speedContract: { value: -1, unit: 'world-units/s', source: 'x' } } }), samples }).verdict).toBe('BLOCKED');
    // 合同单位与 root 坐标空间不一致 = 坐标误用 → FAIL
    const wrongUnit = makeBaseCase({ parameters: { speedContract: { value: 100, unit: 'svg-units/s', source: 'x' } } });
    const unit = D10_SpeedSyncCheck({ testCase: wrongUnit, samples });
    expect(unit.verdict).toBe('FAIL');
    expect(unit.reason).toContain('does not match root space "world"');
    // 合同 50：实际 100 → 100% 误差 FAIL
    const slow = makeBaseCase({ parameters: { speedContract: { value: 50, unit: 'world-units/s', source: 'x' } } });
    const mismatch = D10_SpeedSyncCheck({ testCase: slow, samples });
    expect(mismatch.verdict).toBe('FAIL');
    expect(mismatch.actual).toBeCloseTo(1, 5);
    expect(mismatch.reason).toContain('contract 50 world-units/s (x)');
    // 停步却还在位移 → FAIL（期望速度 0）
    const moving = makeBaseCase({ parameters: { speedContract: { value: 100, unit: 'world-units/s', source: 'x' } } });
    const stopped = D10_SpeedSyncCheck({
      testCase: moving,
      samples: [s0Stopped(), makeSample({ frame: 1, tMs: 100, root: { x: 2, y: 0, space: 'world' }, state: { moving: false } })],
    });
    expect(stopped.verdict).toBe('FAIL');
    expect(stopped.reason).toContain('while stopped');
    // 停步容差：stoppedMaxSpeed 允许 20 u/s 以下
    const tolerant = makeBaseCase({ parameters: { speedContract: { value: 100, unit: 'world-units/s', source: 'x' }, stoppedMaxSpeed: 20 } });
    expect(D10_SpeedSyncCheck({ testCase: tolerant, samples: [s0Stopped(), makeSample({ frame: 1, tMs: 100, root: { x: 2, y: 0, space: 'world' }, state: { moving: false } })] }).verdict).toBe('PASS');
    function s0Stopped() {
      return makeSample({ frame: 0, tMs: 0, root: { x: 0, y: 0, space: 'world' }, state: { moving: false } });
    }
  });

  it('D10 partial frame: with state.moveTimeMs the frame is judged on its moving time (arrival / blocked / door hold), not the frame length; without it the frame-length verdict stands', () => {
    const WALK = { value: 60, unit: 'world-units/s', source: 'spatialAnchors.ts ACTOR_WALK_SPEED' } as const;
    const tc = (extra: Record<string, unknown> = {}) => makeBaseCase({ parameters: { maxSpeedErrorRatio: 0.15, speedContract: WALK, ...extra } });
    const s0 = makeSample({ frame: 0, tMs: 0, root: { x: 0, y: 0, space: 'world' }, state: { moving: true } });
    const at = (frame: number, tMs: number, x: number, state: Record<string, unknown>) => makeSample({ frame, tMs, root: { x, y: 0, space: 'world' }, state });
    // 250 ms 的到达帧：只走了 166.67 ms（10 单位）就到了——按帧长是 40（差 33.3%），按移动时间是 60
    const byFrameLength = D10_SpeedSyncCheck({ testCase: tc(), samples: [s0, at(1, 250, 10, { moving: true })] });
    expect(byFrameLength.verdict, '样本不带 moveTimeMs：还是按帧长').toBe('FAIL');
    expect(byFrameLength.reason).toContain('Speed mismatch 33.3% at frame 1: 40.00 vs contract 60');
    expect(byFrameLength.frameIds).toEqual([1]);
    const byMovingTime = D10_SpeedSyncCheck({ testCase: tc(), samples: [s0, at(1, 250, 10, { moving: true, moveTimeMs: 1000 / 6 })] });
    expect(byMovingTime.verdict, '到达帧按移动时间判').toBe('PASS');
    expect(byMovingTime.actual).toBeLessThan(1e-9);
    // 被实体挡下的帧（只走了 50 ms、3 单位）、等门 / 顶住不动的帧（没走、也没有移动时间）
    expect(D10_SpeedSyncCheck({ testCase: tc(), samples: [s0, at(1, 250, 3, { moving: true, blocked: true, moveTimeMs: 50 })] }).verdict).toBe('PASS');
    expect(D10_SpeedSyncCheck({ testCase: tc(), samples: [s0, at(1, 250, 3, { moving: true, blocked: true })] }).verdict, '同一帧按帧长：3 / 0.25 = 12').toBe('FAIL');
    expect(D10_SpeedSyncCheck({ testCase: tc(), samples: [s0, at(1, 250, 0, { moving: false, holding: true, moveTimeMs: 0 })] }).verdict).toBe('PASS');
    // 移动时间 0 却有位移 = FAIL（瞬移本身归 D03，速度这一项不能 PASS）
    const teleport = D10_SpeedSyncCheck({ testCase: tc(), samples: [s0, at(1, 250, 120, { moving: true, moveTimeMs: 0 })] });
    expect(teleport.verdict).toBe('FAIL');
    expect(teleport.frameIds).toEqual([1]);
    expect(teleport.reason).toContain('with no moving time');
    expect(D10_SpeedSyncCheck({ testCase: tc(), samples: [s0, at(1, 250, 2, { moving: true, moveTimeMs: 0 })] }).verdict, '停步容差默认 0：挪了 2 单位也是 FAIL').toBe('FAIL');
    expect(D10_SpeedSyncCheck({ testCase: tc({ stoppedMaxSpeed: 20 }), samples: [s0, at(1, 250, 2, { moving: true, moveTimeMs: 0 })] }).verdict, 'stoppedMaxSpeed 同样管没移动时间的帧').toBe('PASS');
    // 整段没动（moveTimeMs 0、位移 0）：没有速度样本可错，PASS；moveTimeMs 非法（负数 / NaN）= FAIL
    const idle = [at(0, 0, 5, { moving: false, moveTimeMs: 0 }), at(1, 250, 5, { moving: false, moveTimeMs: 0 })];
    expect(D10_SpeedSyncCheck({ testCase: tc(), samples: idle }).verdict).toBe('PASS');
    expect(D10_SpeedSyncCheck({ testCase: tc(), samples: [s0, at(1, 250, 10, { moving: true, moveTimeMs: -1 })] }).reason).toContain('state.moveTimeMs must be a finite non-negative number');
    expect(D10_SpeedSyncCheck({ testCase: tc(), samples: [s0, at(1, 250, 10, { moving: true, moveTimeMs: Number.NaN })] }).verdict).toBe('FAIL');
  });

  it('D10 ground distance: with state.moveTimeMs the distance is the frame\'s actual path in ground units (per trace segment ÷ perspectiveYScale; jogging by screen length)', () => {
    const WALK = { value: 60, unit: 'world-units/s', source: 'spatialAnchors.ts ACTOR_WALK_SPEED' } as const;
    const JOG = { value: 184, unit: 'world-units/s', source: 'spatialAnchors.ts ACTOR_JOG_SPEED' } as const;
    const walk = (extra: Record<string, unknown> = {}) => makeBaseCase({ parameters: { speedContract: WALK, ...extra } });
    const s0 = makeSample({ frame: 0, tMs: 0, root: { x: 0, y: 0, space: 'world' }, state: { moving: true } });
    // 竖向 100 ms：屏幕走了 4.68（= 60 × 0.78 × 0.1），地面 6
    const north = (state: Record<string, unknown> = {}) => makeSample({ frame: 1, tMs: 100, root: { x: 0, y: -4.68, space: 'world' }, state: { moving: true, moveTimeMs: 100, ...state } });
    expect(D10_SpeedSyncCheck({ testCase: walk({ perspectiveYScale: 0.78 }), samples: [s0, north()] }).verdict, '地面速度合同 60：按透视还原').toBe('PASS');
    const screenOnly = D10_SpeedSyncCheck({ testCase: walk(), samples: [s0, north()] });
    expect(screenOnly.verdict, '没声明透视：量的还是屏幕路程 46.8').toBe('FAIL');
    expect(screenOnly.reason).toContain('Speed mismatch 22.0% at frame 1: 46.80 vs contract 60');
    expect(D10_SpeedSyncCheck({ testCase: walk({ perspectiveYScale: 0.78, speedContract: { ...WALK, value: 46.8 } }), samples: [s0, north()] }).verdict, '把竖向屏幕速度 46.8 写成地面速度合同 → FAIL').toBe('FAIL');
    // 拐弯的帧是 L 形：先向东 150 ms（9），再向南 100 ms（屏幕 4.68、地面 6）= 地面 15；首尾直线只有 10.82
    const corner = (traceSpace?: 'world' | 'svg') =>
      makeSample({
        frame: 1,
        tMs: 250,
        root: { x: 9, y: 4.68, space: 'world' },
        ...(traceSpace ? { trace: [{ x: 0, y: 0, space: traceSpace }, { x: 9, y: 0, space: traceSpace }, { x: 9, y: 4.68, space: traceSpace }] } : {}),
        state: { moving: true, moveTimeMs: 250 },
      });
    const lShape = D10_SpeedSyncCheck({ testCase: walk({ perspectiveYScale: 0.78 }), samples: [s0, corner('world')] });
    expect(lShape.verdict, '沿折线逐段量').toBe('PASS');
    expect(lShape.actual).toBeLessThan(1e-9);
    expect(D10_SpeedSyncCheck({ testCase: walk({ perspectiveYScale: 0.78 }), samples: [s0, corner()] }).reason).toContain('Speed mismatch 27.9% at frame 1: 43.27 vs contract 60');
    expect(D10_SpeedSyncCheck({ testCase: walk({ perspectiveYScale: 0.78 }), samples: [s0, corner('svg')] }).reason).toContain('Trace point space differs from root space "world" at frame 1');
    // 人形小跑不折算透视：竖向小跑 100 ms 屏幕 18.4 = 地面 184
    const jogNorth = (state: Record<string, unknown>) => makeSample({ frame: 1, tMs: 100, root: { x: 0, y: -18.4, space: 'world' }, state: { moving: true, moveTimeMs: 100, ...state } });
    const jog = makeBaseCase({ parameters: { speedContract: JOG, perspectiveYScale: 0.78 } });
    expect(D10_SpeedSyncCheck({ testCase: jog, samples: [s0, jogNorth({ jogging: true })] }).verdict).toBe('PASS');
    expect(D10_SpeedSyncCheck({ testCase: jog, samples: [s0, jogNorth({})] }).verdict, '步行就折算：236 对不上 184').toBe('FAIL');
    // 透视系数非法 → BLOCKED（不默认 PASS）；声明了 1 = 屏幕路程
    for (const bad of [0, -1, 1.5, Number.NaN, '0.78']) {
      expect(D10_SpeedSyncCheck({ testCase: walk({ perspectiveYScale: bad }), samples: [s0, north()] }).verdict, `perspectiveYScale ${String(bad)}`).toBe('BLOCKED');
    }
    expect(D10_SpeedSyncCheck({ testCase: walk({ perspectiveYScale: 1 }), samples: [s0, north()] }).verdict).toBe('FAIL');
  });

  it('D11_StateTransitionCheck: pass, boundary (extra non-tracked event), fail (out-of-order/dup), missing (BLOCKED)', () => {
    const tc = makeBaseCase({ parameters: { expectedEvents: ['open', 'pass', 'close'] } });
    const okSamples = [
      makeSample({ frame: 0, tMs: 0, events: ['open'] }),
      makeSample({ frame: 1, tMs: 16, events: ['pass'] }),
      makeSample({ frame: 2, tMs: 32, events: ['close'] }),
    ];
    const extraEventSamples = [
      makeSample({ frame: 0, tMs: 0, events: ['open', 'chime'] }),
      makeSample({ frame: 1, tMs: 16, events: ['pass'] }),
      makeSample({ frame: 2, tMs: 32, events: ['close'] }),
    ];
    const dupSamples = [
      makeSample({ frame: 0, tMs: 0, events: ['open'] }),
      makeSample({ frame: 1, tMs: 16, events: ['open', 'pass', 'close'] }),
    ];
    expect(D11_StateTransitionCheck({ testCase: tc, samples: okSamples }).verdict).toBe('PASS');
    expect(D11_StateTransitionCheck({ testCase: tc, samples: extraEventSamples }).verdict).toBe('PASS');
    expect(D11_StateTransitionCheck({ testCase: tc, samples: dupSamples }).verdict).toBe('FAIL');
    expect(D11_StateTransitionCheck({ testCase: makeBaseCase(), samples: okSamples }).verdict).toBe('BLOCKED');
  });

  it('D12_VisualReviewCheck: unreviewed=BLOCKED, incomplete=BLOCKED, review FAIL=FAIL, signed-off full-coverage PASS=PASS', () => {
    const tc = makeBaseCase();
    const samples = Array.from({ length: 33 }, (_, i) => makeSample({ frame: i, tMs: i * 16, artifactId: `frame-${String(i).padStart(3, '0')}` }));
    const artifacts = frameArtifacts('frame', 33);
    const all = samples.map((s) => s.frame);
    // Unreviewed MUST be BLOCKED
    expect(D12_VisualReviewCheck({ testCase: tc, samples, artifacts }).verdict).toBe('BLOCKED');
    // Missing observedClips on a fixed-phase case is fine (no clip needed), but missing reviewerKind is not
    const record = (overrides: Partial<ReviewRecord>): ReviewRecord => ({
      reviewer: 'human-qa',
      reviewedAt: '2026-12-14T10:00:00Z',
      verdict: 'PASS',
      observedFrames: all,
      observedClips: [],
      reviewerKind: 'human',
      ...overrides,
    });
    expect(D12_VisualReviewCheck({ testCase: tc, samples, artifacts, review: record({ reviewerKind: undefined }) }).verdict).toBe('BLOCKED');
    expect(D12_VisualReviewCheck({ testCase: tc, samples, artifacts, review: record({ reviewer: ' ' }) }).verdict).toBe('BLOCKED');
    expect(D12_VisualReviewCheck({ testCase: tc, samples, artifacts, review: record({ reviewedAt: '' }) }).verdict).toBe('BLOCKED');
    // The old defect: one frame + one clip id signed as PASS → now BLOCKED (33 frames were sampled, 1 seen)
    const partial = D12_VisualReviewCheck({ testCase: tc, samples, artifacts, review: record({ observedFrames: [0], observedClips: ['clip-1x.webm'] }) });
    expect(partial.verdict).toBe('BLOCKED');
    expect(partial.reason).toContain('1/33 frames observed');
    // Boundary: 32 of 33 observed → still BLOCKED (never PASS on a partial review)
    const almost = D12_VisualReviewCheck({ testCase: tc, samples, artifacts, review: record({ observedFrames: all.slice(0, 32) }) });
    expect(almost.verdict).toBe('BLOCKED');
    // Visual FAIL
    expect(
      D12_VisualReviewCheck({
        testCase: tc,
        samples,
        artifacts,
        review: record({ reviewer: 'human-qa', verdict: 'FAIL', observedFrames: [0], defectFrames: [0], notes: 'Sleeve clipping' }),
      }).verdict,
    ).toBe('FAIL');
    // Complete signed-off PASS (all 33 phases observed, bound to the frames of this case)
    expect(D12_VisualReviewCheck({ testCase: tc, samples, artifacts, review: record({}) }).verdict).toBe('PASS');
    // No frame artifacts at all → nothing to look at → BLOCKED even with a full record
    expect(D12_VisualReviewCheck({ testCase: tc, samples, review: record({}) }).verdict).toBe('BLOCKED');
  });

  it('D12 strict bindings: foreign frames, missing images, fingerprint mismatch, continuous key frames, clips and speeds', () => {
    const fixed = makeBaseCase();
    const samples = Array.from({ length: 4 }, (_, i) => makeSample({ frame: i, tMs: i * 16, artifactId: `frame-${String(i).padStart(3, '0')}` }));
    const artifacts = frameArtifacts('frame', 4);
    const record = (overrides: Partial<ReviewRecord>): ReviewRecord => ({
      reviewer: 'kimi-k3-vision',
      reviewedAt: '2026-12-15T00:00:00Z',
      verdict: 'PASS',
      observedFrames: [0, 1, 2, 3],
      observedClips: [],
      reviewerKind: 'vision-agent',
      inputFingerprint: 'fp-1',
      ...overrides,
    });
    // 看了不属于本案的帧 = 绑错记录
    const foreign = D12_VisualReviewCheck({ testCase: fixed, samples, artifacts, review: record({ observedFrames: [0, 1, 2, 3, 99] }) });
    expect(foreign.verdict).toBe('BLOCKED');
    expect(foreign.reason).toContain('99');
    // 指纹：run 给了 fp-1，review 是 fp-0 → BLOCKED；一致 → PASS；review 没带指纹 → BLOCKED
    const ctxWith = (review: ReviewRecord) => ({ testCase: fixed, samples, artifacts, review, inputFingerprint: 'fp-1' });
    expect(D12_VisualReviewCheck({ ...ctxWith(record({ inputFingerprint: 'fp-0' })) } as never).verdict).toBe('BLOCKED');
    expect(D12_VisualReviewCheck({ ...ctxWith(record({ inputFingerprint: undefined })) } as never).verdict).toBe('BLOCKED');
    expect(D12_VisualReviewCheck({ ...ctxWith(record({})) } as never).verdict).toBe('PASS');
    // 有一帧没有图 → BLOCKED
    const noImage = D12_VisualReviewCheck({ testCase: fixed, samples: samples.map((s, i) => (i === 2 ? { ...s, artifactId: 'missing' } : s)), artifacts, review: record({}) });
    expect(noImage.verdict).toBe('BLOCKED');
    expect(noImage.reason).toContain('Frame 2 has no saved image');

    // 连续 case：关键帧来自 state.keyFrames；必须看完关键帧 + 每档倍率的真实录像
    const cont = makeBaseCase({ timeline: { kind: 'cycle', cycles: 3, minFrames: 1, sampleMode: 'continuous', speeds: [1, 0.25] } });
    const contSamples = Array.from({ length: 12 }, (_, i) =>
      makeSample({ frame: i, tMs: i * 16, artifactId: `frame-${String(i).padStart(3, '0')}`, timing: { scheduledMs: i * 16, actualMs: i * 16, droppedBefore: 0 }, state: { keyFrames: i === 0 ? [0, 5, 11] : [] } }),
    );
    const contArtifacts = [...frameArtifacts('frame', 12), clipArtifact('clip-1x', 1), clipArtifact('clip-025x', 0.25)];
    const contRecord = (overrides: Partial<ReviewRecord>): ReviewRecord => record({ observedFrames: [0, 5, 11], observedClips: ['clip-1x', 'clip-025x'], observedSpeeds: [1, 0.25], ...overrides });
    const contCtx = (review: ReviewRecord, tc = cont, s = contSamples, a = contArtifacts) => ({ testCase: tc, samples: s, artifacts: a, review });
    expect(D12_VisualReviewCheck(contCtx(contRecord({}))).verdict).toBe('PASS');
    // 关键帧漏一个
    expect(D12_VisualReviewCheck(contCtx(contRecord({ observedFrames: [0, 5] }))).verdict).toBe('BLOCKED');
    // 连续 case 没列关键帧 → BLOCKED（无法核覆盖）
    const noKeys = contSamples.map((s) => ({ ...s, state: {} }));
    const noKeyResult = D12_VisualReviewCheck(contCtx(contRecord({ observedFrames: contSamples.map((x) => x.frame) }), cont, noKeys));
    expect(noKeyResult.verdict).toBe('BLOCKED');
    expect(noKeyResult.reason).toContain('no key frames');
    // 关键帧列表里有没采到的帧
    expect(D12_VisualReviewCheck(contCtx(contRecord({}), cont, contSamples.map((s, i) => (i === 0 ? { ...s, state: { keyFrames: [0, 99] } } : s)))).verdict).toBe('BLOCKED');
    // 没看任何录像 / 看的录像不是本案的 / 缺 0.25x 录像 / observedSpeeds 缺 0.25
    expect(D12_VisualReviewCheck(contCtx(contRecord({ observedClips: [] }))).verdict).toBe('BLOCKED');
    expect(D12_VisualReviewCheck(contCtx(contRecord({ observedClips: ['clip-1x', 'clip-025x', 'other.webm'] }))).verdict).toBe('BLOCKED');
    expect(D12_VisualReviewCheck(contCtx(contRecord({ observedClips: ['clip-1x'] }))).verdict).toBe('BLOCKED');
    expect(D12_VisualReviewCheck(contCtx(contRecord({ observedSpeeds: [1] }))).verdict).toBe('BLOCKED');
    // 没有任何录像产物 → 连续 case 不可能被审过
    expect(D12_VisualReviewCheck(contCtx(contRecord({}), cont, contSamples, frameArtifacts('frame', 12))).verdict).toBe('BLOCKED');
    // Timeline.speeds 默认 [1]：只看 1x 录像即可
    const oneSpeed = makeBaseCase({ timeline: { kind: 'cycle', cycles: 3, minFrames: 1, sampleMode: 'continuous' } });
    const one = D12_VisualReviewCheck(contCtx(record({ observedFrames: [0, 5, 11], observedClips: ['clip-1x'], observedSpeeds: [1] }), oneSpeed, contSamples, [...frameArtifacts('frame', 12), clipArtifact('clip-1x', 1)]));
    expect(one.verdict).toBe('PASS');
    // 审阅 FAIL：即使覆盖不全，缺陷仍是 FAIL
    expect(D12_VisualReviewCheck(contCtx(contRecord({ verdict: 'FAIL', observedFrames: [0], defectFrames: [5], notes: 'paw sinks' }))).verdict).toBe('FAIL');
  });
});

// ---------------------------------------------------------------------------
// U60-05: Incremental impact selector (real repository paths)
// ---------------------------------------------------------------------------
describe('U60-05: Incremental impact selector (resolveAffectedCases)', () => {
  const reg = new DynamicVisualRegistry();
  reg.registerAdapter(new ActorTrajectoryAdapter());
  reg.registerAdapter(new AutoDoorAdapter());
  reg.registerAdapter(new BusVehicleAdapter());

  // 真实存在的生产路径（2026-12-15 核对）：人物 / 衣装 / 宠物渲染、上下肢与求解器、实际位移与碰撞、门、公交
  const HUMAN = 'game-client/src/renderers/actor/character.ts';
  const GARMENT = 'game-client/src/renderers/actor/clothing.ts';
  const PET = 'game-client/src/renderers/actor/pets.ts';
  const LIMB = 'game-client/src/core/scene/movement/upperLimb.ts';
  const DOOR = 'game-client/src/core/scene/interaction/autoDoor.ts';
  const BUS = 'game-client/src/core/scene/bus_company/busSim.ts';
  reg.registerScenario({
    id: 'sc-human',
    domain: 'human',
    dependencies: [HUMAN],
    cases: [makeVisualCase({ id: 'human-walk', dependencies: [HUMAN] }), makeVisualCase({ id: 'human-hold-walk', actionId: 'hold_walk', dependencies: [HUMAN, LIMB] })],
  });
  reg.registerScenario({
    id: 'sc-garment-dress',
    domain: 'garment',
    dependencies: [GARMENT],
    cases: [makeVisualCase({ id: 'garment-dress01', dependencies: [GARMENT, HUMAN] })],
  });
  reg.registerScenario({
    id: 'sc-pet-cat',
    domain: 'pet',
    dependencies: [PET],
    cases: [
      makeVisualCase({
        id: 'pet-cat-walk',
        subject: { kind: 'animal', id: 'cat', geometryKey: 'cat-v1' },
        dependencies: [PET, 'game-client/src/core/scene/movement/animalSolver.ts'],
      }),
    ],
  });
  reg.registerScenario({
    id: 'sc-door',
    domain: 'home',
    dependencies: [DOOR],
    cases: [
      makeVisualCase({
        id: 'door-cycle',
        subject: { kind: 'environment', id: 'auto_door', geometryKey: 'door-v1' },
        actionId: 'auto_door_cycle',
        view: { id: 'front-1x', zoom: 1 },
        timeline: { kind: 'transition', minFrames: 16 },
        adapterId: 'adapter-auto-door',
        assertionIds: ['D04_CollisionCheck', 'D11_StateTransitionCheck', REVIEW],
        dependencies: [DOOR],
      }),
    ],
  });
  reg.registerScenario({
    id: 'sc-bus',
    domain: 'town',
    dependencies: [BUS],
    cases: [
      makeVisualCase({
        id: 'bus-route',
        subject: { kind: 'entity', id: 'town_bus', geometryKey: 'bus-v1' },
        actionId: 'bus_route_segment',
        view: { id: 'map-1x', zoom: 1 },
        timeline: { kind: 'path', minFrames: 20 },
        adapterId: 'adapter-bus-vehicle',
        assertionIds: ['D01_ConnectionCheck', 'D03_TrajectoryCheck', 'D04_CollisionCheck', 'D07_MotionContinuityCheck', 'D11_StateTransitionCheck', REVIEW],
        dependencies: [BUS],
      }),
    ],
  });

  it('selects only affected cases for single garment, limb, pet, door, or bus change (real paths exist in the repo)', () => {
    const ids = (paths: Parameters<DynamicVisualRegistry['resolveAffectedCases']>[0]) => reg.resolveAffectedCases(paths).cases.map((c) => c.id);
    expect(ids([GARMENT])).toEqual(['garment-dress01']);
    expect(ids([LIMB])).toEqual(['human-hold-walk']);
    expect(ids([PET])).toEqual(['pet-cat-walk']);
    expect(ids(['game-client/src/core/scene/movement/animalSolver.ts'])).toEqual(['pet-cat-walk']);
    expect(ids([DOOR])).toEqual(['door-cycle']);
    expect(ids([BUS])).toEqual(['bus-route']);
    // 人物渲染是人和衣装共同的依赖：一次改动选出两组
    expect(ids([HUMAN])).toEqual(['human-walk', 'human-hold-walk', 'garment-dress01']);
    const result = reg.resolveAffectedCases([HUMAN]);
    expect(result.outcome).toBe('selected');
    expect(result.fullFallback).toBe(false);
    expect(result.paths[0]).toMatchObject({ path: HUMAN, kind: 'scenario-source', caseIds: ['human-walk', 'human-hold-walk', 'garment-dress01'] });
    // clothing.ts 是文件不是目录：它旁边新增的文件没有 case 声明 → 不算命中，保守全量
    expect(reg.resolveAffectedCases(['game-client/src/renderers/clothing/newDesign.ts']).outcome).toBe('full-matrix');
  });

  it('returns empty for pure docs / tooling changes, full matrix for shared solver or unknown production deps, and flags deleted or renamed dependencies', () => {
    const docsRes = reg.resolveAffectedCases(['docs/60-plan.md', 'README.md']);
    expect(docsRes.cases).toHaveLength(0);
    expect(docsRes.fullFallback).toBe(false);
    expect(docsRes.outcome).toBe('docs-only');
    expect(reg.resolveAffectedCases(['tools/testing/impact.mjs', 'tools/agent/state.mjs']).outcome).toBe('non-input');
    expect(reg.resolveAffectedCases([]).outcome).toBe('no-changes');

    // 公共 solver / 骨架：没有 case 声明它们 → 保守全量（reason 说明是公共依赖）
    const solverRes = reg.resolveAffectedCases(['game-client/src/core/scene/movement/gait.ts']);
    expect(solverRes.cases).toHaveLength(6);
    expect(solverRes.fullFallback).toBe(true);
    expect(solverRes.outcome).toBe('full-matrix');
    expect(solverRes.reason).toContain('shared-dependency:game-client/src/core/scene/movement/gait.ts');
    expect(solverRes.unmatched).toEqual(['game-client/src/core/scene/movement/gait.ts']);
    // 真实存在但不认识的生产文件 → 未知生产依赖，同样全量
    const unknownRes = reg.resolveAffectedCases(['game-client/src/core/scene/town/townLayout.ts']);
    expect(unknownRes.cases).toHaveLength(6);
    expect(unknownRes.fullFallback).toBe(true);
    expect(unknownRes.reason).toContain('unknown-production-dependency');
    // 框架核心 / 构建 / 测试 helper（adapter 用的 fakeSvg）→ 全量
    expect(reg.resolveAffectedCases(['game-client/tests/dynamic-visual/core/runner.ts']).reason).toContain('framework-core');
    expect(reg.resolveAffectedCases(['game-client/tests/fakeSvg.ts']).reason).toContain('unknown-test-dependency');
    expect(reg.resolveAffectedCases(['game-client/package.json']).reason).toContain('build-or-config');

    // 删除被声明的依赖：依赖它的 case 必跑，并明确标出定义已失效
    const deleted = reg.resolveAffectedCases([{ path: GARMENT, status: 'D' }]);
    expect(deleted.caseIds).toEqual(['garment-dress01']);
    expect(deleted.deletedDependencies).toEqual([GARMENT]);
    expect(deleted.outcome).toBe('selected');
    // 改名到新文件：旧路径是被删掉的声明依赖（标出），新路径没人声明 → 保守全量
    const renamed = reg.resolveAffectedCases([{ path: 'game-client/src/core/scene/upperLimb2.ts', status: 'R100', oldPath: LIMB }]);
    expect(renamed.outcome).toBe('full-matrix');
    expect(renamed.deletedDependencies).toEqual([LIMB]);
    expect(renamed.paths.map((p) => `${p.kind}:${p.path}`)).toEqual(['unknown-production:game-client/src/core/scene/upperLimb2.ts', 'declared:game-client/src/core/scene/movement/upperLimb.ts']);
    expect(renamed.paths[1].caseIds).toEqual(['human-hold-walk']);
    // 声明它的场景一个 case 都没有 → 不悄悄空选
    const empty = new DynamicVisualRegistry();
    empty.registerAdapter(new AutoDoorAdapter());
    empty.registerScenario({ id: 'sc-empty', domain: 'home', dependencies: [DOOR], cases: [] });
    const none = empty.resolveAffectedCases([DOOR]);
    expect(none.outcome).toBe('full-matrix');
    expect(none.reason).toContain('declared-but-no-cases');
    // 新主体 / 新动作：场景级依赖（矩阵生成器的输入）变了 → 明确要求重建矩阵
    expect(reg.resolveAffectedCases([PET]).matrixSourcesChanged).toEqual([PET]);
  });
});

// ---------------------------------------------------------------------------
// U60-06..U60-09: Non-actor reuse (AutoDoor & Bus), visual sign-off, offline HTML, abort cleanup
// ---------------------------------------------------------------------------
describe('U60-06..U60-09: Non-actor reuse, review sign-off, offline HTML, and abort cleanup', () => {
  it('runs AutoDoorAdapter and BusVehicleAdapter through the exact same runner and assertions', async () => {
    const doorAdapter = new AutoDoorAdapter();
    const doorCase = makeBaseCase({
      id: 'e2e-auto-door',
      subject: { kind: 'environment', id: 'home_auto_door', geometryKey: 'door-v1' },
      actionId: 'auto_door_cycle',
      view: { id: 'front-1x', zoom: 1 },
      timeline: { kind: 'transition', minFrames: 16 },
      adapterId: doorAdapter.id,
      assertionIds: ['D04_CollisionCheck', 'D11_StateTransitionCheck', REVIEW],
      parameters: { expectedEvents: ['approach', 'door_open', 'pass_through', 'door_close'] },
    });

    // Unreviewed -> autoVerdict PASS, finalVerdict BLOCKED
    const unreviewedDoor = await runDynamicVisualCase(doorCase, doorAdapter, ALL_ASSERTIONS, new AbortController().signal);
    expect(unreviewedDoor.autoVerdict).toBe('PASS');
    expect(unreviewedDoor.finalVerdict).toBe('BLOCKED');
    expect(unreviewedDoor.sampleMode).toBe('continuous');

    // Signed-off review bound to the frames and the 1x clip of this case -> finalVerdict PASS
    const doorArtifacts = [...frameArtifacts('door-frame', 16), clipArtifact('door-1x', 1)];
    const signedReview: ReviewRecord = {
      reviewer: 'kimi-k3-vision',
      reviewedAt: '2026-12-14T12:00:00Z',
      verdict: 'PASS',
      observedFrames: [0, 4, 8, 15],
      observedClips: ['door-1x'],
      observedSpeeds: [1],
      reviewerKind: 'vision-agent',
    };
    const reviewedDoor = await runDynamicVisualCase(doorCase, doorAdapter, ALL_ASSERTIONS, new AbortController().signal, {
      review: signedReview,
      artifacts: doorArtifacts,
    });
    expect(reviewedDoor.finalVerdict).toBe('PASS');

    // A review that only glanced at frame 0 cannot sign the door off
    const glanced = await runDynamicVisualCase(doorCase, doorAdapter, ALL_ASSERTIONS, new AbortController().signal, {
      review: { ...signedReview, observedFrames: [0] },
      artifacts: doorArtifacts,
    });
    expect(glanced.finalVerdict).toBe('BLOCKED');
    expect(glanced.blockedReason).toContain('key frames observed');

    // Bus non-actor adapter
    const busAdapter = new BusVehicleAdapter();
    const busCase = makeBaseCase({
      id: 'e2e-town-bus',
      subject: { kind: 'entity', id: 'town_bus_01', geometryKey: 'bus-v1' },
      actionId: 'bus_route_segment',
      view: { id: 'map-1x', zoom: 1 },
      timeline: { kind: 'path', minFrames: 20, events: ['depart', 'turn', 'stop_arrive', 'door_open', 'depart_stop'] },
      adapterId: busAdapter.id,
      assertionIds: [
        'D01_ConnectionCheck',
        'D03_TrajectoryCheck',
        'D04_CollisionCheck',
        'D07_MotionContinuityCheck',
        'D11_StateTransitionCheck',
        REVIEW,
      ],
      parameters: {
        connections: [{ parentAnchorId: 'bus_chassis', childAnchorId: 'bus_wheel_front' }],
        angleKeys: ['heading'],
        maxDeltaDeg: 15,
        expectedEvents: ['depart', 'turn', 'stop_arrive', 'door_open', 'depart_stop'],
      },
    });
    const busReview: ReviewRecord = { ...signedReview, observedFrames: [0, 8, 14, 16, 19], observedClips: ['bus-1x'] };
    const reviewedBus = await runDynamicVisualCase(busCase, busAdapter, ALL_ASSERTIONS, new AbortController().signal, {
      review: busReview,
      artifacts: [...frameArtifacts('bus-frame', 20), clipArtifact('bus-1x', 1)],
    });
    expect(reviewedBus.autoVerdict).toBe('PASS');
    expect(reviewedBus.finalVerdict).toBe('PASS');
    expect(reviewedBus.assertions.find((a) => a.id === 'Runner_EventCoverage')?.verdict).toBe('PASS');

    // Offline HTML report: zero external links, XSS escaped, BLOCKED banner present
    const manifest: ReviewManifest = {
      protocolVersion: PROTOCOL_VERSION,
      policyVersion: POLICY_VERSION,
      runId: 'run-<script>alert(1)</script>',
      generatedAt: '2026-12-14T12:00:00Z',
      cases: [unreviewedDoor, reviewedBus],
    };
    const html = buildOfflineHtmlReport(manifest);
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain(escapeHtml('run-<script>alert(1)</script>'));
    expect(html).toContain('filter-subject');
    expect(html).toContain('filter-verdict');
    expect(html).toContain('BLOCKED');
  });

  it('always calls reset() and dispose() on AbortSignal cancellation or adapter error', async () => {
    const adapter = new AutoDoorAdapter();
    const ac = new AbortController();
    ac.abort();

    const tc = makeBaseCase({
      subject: { kind: 'environment', id: 'door', geometryKey: 'door-v1' },
      actionId: 'auto_door_cycle',
      view: { id: 'front-1x', zoom: 1 },
      timeline: { kind: 'transition', minFrames: 16 },
      adapterId: adapter.id,
      assertionIds: ['D04_CollisionCheck', REVIEW],
    });
    const report = await runDynamicVisualCase(tc, adapter, ALL_ASSERTIONS, ac.signal);
    expect(report.finalVerdict).toBe('BLOCKED');
    expect(adapter.resetCount).toBe(1);
    expect(adapter.disposeCount).toBe(1);
  });
});
