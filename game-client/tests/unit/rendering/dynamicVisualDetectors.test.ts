import { describe, expect, it } from 'vitest';
import type { Anchor, AssertionContext, CaseDef, FrameSample, Point, ScenarioAdapter } from '../../dynamic-visual/core/types.js';
import { DynamicVisualRegistry } from '../../dynamic-visual/core/registry.js';
import {
  ALL_ASSERTIONS,
  ASSERTION_PROBES,
  D13_GarmentAttachmentCheck,
  D13_ID,
  D14_CoordinationCheck,
  D14_ID,
  D15_ID,
  D15_SupportWindowsCheck,
} from '../../dynamic-visual/assertions/index.js';
import { ActorTrajectoryAdapter } from '../../dynamic-visual/adapters/baselineAdapters.js';

const REVIEW = 'D12_VisualReviewCheck';

function pt(x: number, y: number, space: Point['space'] = 'world'): Point {
  return { x, y, space } as Point;
}

function anchor(id: string, x: number, y: number, space: Point['space'] = 'world'): Anchor {
  return { id, p: pt(x, y, space), ownerId: 'subject', visible: true };
}

function sample(overrides: Partial<FrameSample> & { frame: number }): FrameSample {
  return {
    tMs: overrides.frame * 16,
    events: [],
    anchors: [],
    state: {},
    artifactId: `frame-${String(overrides.frame).padStart(3, '0')}`,
    ...overrides,
  };
}

function caseDef(parameters: Record<string, unknown>, assertionIds: readonly string[]): CaseDef {
  return {
    id: 'detector-case',
    subject: { kind: 'human', id: 'player_f', geometryKey: 'human-f-v1' },
    actionId: 'walk',
    view: { id: 'down-1x', facing: 'down', zoom: 1 },
    timeline: { kind: 'cycle', phases: 8, minFrames: 8, seamCheck: true },
    seed: 1,
    adapterId: 'adapter-actor-trajectory',
    dependencies: [],
    assertionIds,
    parameters,
  };
}

function ctx(parameters: Record<string, unknown>, samples: FrameSample[], assertionIds: readonly string[] = []): AssertionContext {
  return { testCase: caseDef(parameters, assertionIds), samples };
}

// ---------------------------------------------------------------------------
// 注册：检测器进 ALL_ASSERTIONS，探针需求进 ASSERTION_PROBES（registry / planner / runner 共用一份）
// ---------------------------------------------------------------------------
describe('D13/D14/D15 registration', () => {
  it('registers the three detectors and their probe requirements', () => {
    expect(ALL_ASSERTIONS.get(D13_ID)).toBe(D13_GarmentAttachmentCheck);
    expect(ALL_ASSERTIONS.get(D14_ID)).toBe(D14_CoordinationCheck);
    expect(ALL_ASSERTIONS.get(D15_ID)).toBe(D15_SupportWindowsCheck);
    expect(ASSERTION_PROBES.get(D13_ID)).toEqual(['anchors']);
    expect(ASSERTION_PROBES.get(D14_ID)).toEqual(['pose']);
    expect(ASSERTION_PROBES.get(D15_ID)).toEqual(['anchors', 'contact']);
  });

  it('accepts them on an adapter declaring the probes and rejects an adapter that cannot feed D14 pose', () => {
    const good = new DynamicVisualRegistry();
    good.registerAdapter(new ActorTrajectoryAdapter());
    const visual = [
      {
        id: 'sc-d13-15',
        domain: 'human',
        dependencies: [],
        cases: [
          caseDef({}, [D13_ID, D14_ID, D15_ID, REVIEW]),
        ],
      },
    ];
    expect(() => good.registerScenario(visual[0])).not.toThrow();

    const noPose: ScenarioAdapter = {
      id: 'adapter-no-pose',
      version: '1.0.0',
      capabilities: {
        supportedKinds: ['human'],
        supportedActions: ['walk'],
        supportedFacings: ['down'],
        supportedTimelines: ['cycle'],
        probes: ['anchors', 'contact', 'state'],
      },
      async setup() {},
      async start() {},
      async seek() {},
      async observe() {
        return sample({ frame: 0 });
      },
      async reset() {},
      async dispose() {},
    };
    const bad = new DynamicVisualRegistry();
    bad.registerAdapter(noPose);
    expect(() =>
      bad.registerScenario({
        id: 'sc-d14-no-pose',
        domain: 'human',
        dependencies: [],
        cases: [{ ...caseDef({}, [D14_ID, REVIEW]), adapterId: 'adapter-no-pose' }],
      }),
    ).toThrow(/probe "pose"/);
  });
});

// ---------------------------------------------------------------------------
// D13 GarmentAttachmentCheck
// ---------------------------------------------------------------------------
describe('D13_GarmentAttachmentCheck', () => {
  const binding = { pointAnchorId: 'cuff', boneStartAnchorId: 'shoulder', boneEndAnchorId: 'elbow' };
  const params = { garmentBindings: [binding] };
  const run = (samples: FrameSample[], extra: Record<string, unknown> = {}) =>
    D13_GarmentAttachmentCheck(ctx({ ...params, ...extra }, samples, [D13_ID]));

  it('PASS: garment point keeps its normalized distance and bone offset while the bone moves', () => {
    const res = run([
      sample({ frame: 0, anchors: [anchor('shoulder', 0, 0), anchor('elbow', 10, 0), anchor('cuff', 5, 1)] }),
      sample({ frame: 1, anchors: [anchor('shoulder', 100, 50), anchor('elbow', 110, 50), anchor('cuff', 105, 51)] }),
    ]);
    expect(res.verdict).toBe('PASS');
    expect(res.metric).toBe('garment_bone_offset');
    expect(res.frameIds).toEqual([]);
    expect(res.actual).toBeCloseTo(0.1, 4);
    expect(res.limit).toBe(0.25);
  });

  it('PASS: follows a bone that rotates and shortens, keeping t constant (normalized by bone length)', () => {
    const res = run([
      sample({ frame: 0, anchors: [anchor('shoulder', 0, 0), anchor('elbow', 10, 0), anchor('cuff', 5, 0.5)] }),
      sample({ frame: 1, anchors: [anchor('shoulder', 0, 0), anchor('elbow', 0, 6), anchor('cuff', 0, 3)] }),
    ]);
    expect(res.verdict).toBe('PASS');
    expect(res.frameIds).toEqual([]);
  });

  it('FAIL: point farther than maxDistBoneLengths from its bone', () => {
    const res = run([sample({ frame: 0, anchors: [anchor('shoulder', 0, 0), anchor('elbow', 10, 0), anchor('cuff', 5, 5)] })]);
    expect(res.verdict).toBe('FAIL');
    expect(res.metric).toBe('garment_bone_offset');
    expect(res.actual).toBeCloseTo(0.5, 4);
    expect(res.frameIds).toEqual([0]);
    expect(res.reason).toMatch(/off shoulder → elbow/);
  });

  it('FAIL: point jumps along its bone between adjacent frames', () => {
    const res = run([
      sample({ frame: 0, anchors: [anchor('shoulder', 0, 0), anchor('elbow', 10, 0), anchor('cuff', 1, 0)] }),
      sample({ frame: 1, anchors: [anchor('shoulder', 0, 0), anchor('elbow', 10, 0), anchor('cuff', 9, 0)] }),
    ]);
    expect(res.verdict).toBe('FAIL');
    expect(res.frameIds).toEqual([1]);
    expect(res.reason).toMatch(/jumped/);
  });

  it('FAIL: collapsed bone (start === end) cannot carry a garment point', () => {
    const res = run([sample({ frame: 0, anchors: [anchor('shoulder', 5, 5), anchor('elbow', 5, 5), anchor('cuff', 5, 5)] })]);
    expect(res.verdict).toBe('FAIL');
    expect(res.reason).toMatch(/degenerated/);
  });

  it('FAIL: coordinate space mismatch between garment point and bone', () => {
    const res = run([sample({ frame: 0, anchors: [anchor('shoulder', 0, 0), anchor('elbow', 10, 0), anchor('cuff', 5, 0, 'svg')] })]);
    expect(res.verdict).toBe('FAIL');
    expect(res.reason).toMatch(/Coordinate space mismatch/);
  });

  it('BLOCKED: missing spec, samples or required anchors', () => {
    expect(D13_GarmentAttachmentCheck(ctx({}, [sample({ frame: 0 })])).verdict).toBe('BLOCKED');
    expect(D13_GarmentAttachmentCheck(ctx(params, [])).verdict).toBe('BLOCKED');
    const missing = run([sample({ frame: 0, anchors: [anchor('shoulder', 0, 0), anchor('elbow', 10, 0)] })]);
    expect(missing.verdict).toBe('BLOCKED');
    expect(missing.reason).toMatch(/Missing garment\/bone anchor at frame 0/);
  });
});

// ---------------------------------------------------------------------------
// D14 CoordinationCheck
// ---------------------------------------------------------------------------
describe('D14_CoordinationCheck', () => {
  const anglesSamples = (series: Record<string, readonly number[]>) => {
    const length = Object.values(series)[0]!.length;
    return Array.from({ length }, (_, frame) => {
      const angles: Record<string, number> = {};
      for (const [key, values] of Object.entries(series)) angles[key] = values[frame]!;
      return sample({ frame, state: { angles } });
    });
  };
  const run = (samples: FrameSample[], coordination?: Record<string, unknown>) =>
    D14_CoordinationCheck(ctx(coordination ? { coordination } : {}, samples, [D14_ID]));

  const wave = [10, 24.14, 30, 24.14, 10, -4.14, -10, -4.14];
  const counter = wave.map((v) => 20 - v);

  it('PASS: anti-phase pair swings in opposite directions', () => {
    const res = run(anglesSamples({ arm: wave, leg: counter }), { antiPhase: [{ a: 'arm', b: 'leg' }] });
    expect(res.verdict).toBe('PASS');
    expect(res.metric).toBe('antiphase_agreement');
    expect(res.actual).toBe(1);
    expect(res.frameIds).toEqual([]);
  });

  it('FAIL: in-phase pair (agreement below minAgreement)', () => {
    const res = run(anglesSamples({ arm: wave, leg: wave }), { antiPhase: [{ a: 'arm', b: 'leg' }] });
    expect(res.verdict).toBe('FAIL');
    expect(res.metric).toBe('antiphase_agreement');
    expect(res.actual).toBe(0);
    expect(res.reason).toMatch(/swing in phase/);
  });

  it('PASS: lag chain peaks in order with lag inside [minLagFrames, maxLagFrac × N]', () => {
    const samples = anglesSamples({
      k1: [30, 20, 10, 0, 0, 0, 0, 0, 0, 0],
      k2: [0, 30, 20, 10, 0, 0, 0, 0, 0, 0],
      k3: [0, 0, 30, 20, 10, 0, 0, 0, 0, 0],
    });
    const res = run(samples, { lagChains: [{ keys: ['k1', 'k2', 'k3'] }] });
    expect(res.verdict).toBe('PASS');
    expect(res.metric).toBe('chain_lag_frames');
    expect(res.actual).toBe(1);
    expect(res.limit).toBe(4);
  });

  it('FAIL: lag chain whose downstream joint peaks too late (out of order)', () => {
    const samples = anglesSamples({
      k1: [0, 0, 0, 0, 30, 0, 0, 0, 0, 0],
      k2: [30, 29, 28, 27, 26, 25, 24, 23, 22, 21],
    });
    const res = run(samples, { lagChains: [{ keys: ['k1', 'k2'] }] });
    expect(res.verdict).toBe('FAIL');
    expect(res.metric).toBe('chain_lag_frames');
    expect(res.actual).toBe(6);
    expect(res.limit).toBe(4);
    expect(res.reason).toMatch(/peaks 6 frames after/);
  });

  it('FAIL: orphan jump on a single key while the other declared keys stay quiet', () => {
    const samples = anglesSamples({
      arm: [0, 0, 90, 90, 90],
      leg: [10, 10, 11, 11, 11],
    });
    const res = run(samples, { lagChains: [{ keys: ['arm', 'leg'] }] });
    expect(res.verdict).toBe('FAIL');
    expect(res.metric).toBe('orphan_delta_deg');
    expect(res.actual).toBeCloseTo(90, 1);
    expect(res.frameIds).toContain(2);
    expect(res.reason).toMatch(/Orphan jump: "arm"/);
  });

  it('BLOCKED: missing coordination params, too few samples, flat signal or missing declared key', () => {
    const samples = anglesSamples({ arm: wave, leg: counter });
    expect(D14_CoordinationCheck(ctx({}, samples)).verdict).toBe('BLOCKED');
    expect(run(samples.slice(0, 3), { antiPhase: [{ a: 'arm', b: 'leg' }] }).verdict).toBe('BLOCKED');
    const flat = run(anglesSamples({ arm: [10, 10, 10, 10, 10], leg: [20, 20, 20, 20, 20] }), {
      antiPhase: [{ a: 'arm', b: 'leg' }],
    });
    expect(flat.verdict).toBe('BLOCKED');
    expect(flat.reason).toMatch(/too flat/);
    const missingKey = run(samples, { antiPhase: [{ a: 'arm', b: 'tail' }] });
    expect(missingKey.verdict).toBe('BLOCKED');
    expect(missingKey.reason).toMatch(/No angle samples for declared key "tail"/);
  });
});

// ---------------------------------------------------------------------------
// D15 SupportWindowsCheck
// ---------------------------------------------------------------------------
describe('D15_SupportWindowsCheck', () => {
  const params = (extra: Record<string, unknown> = {}) => ({
    supportWindows: { footAnchorIds: ['foot_a', 'foot_b'], ...extra },
  });
  const footSample = (frame: number, groundedFeet: string[], anchors: Anchor[], events: string[] = []) =>
    sample({ frame, anchors, events, state: { groundedFeet } });

  it('PASS: each foot has its own window, drift within limit and plant/lift events aligned', () => {
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['plant:foot_a']),
      footSample(1, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(2, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(3, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['lift:foot_a', 'plant:foot_b']),
      footSample(4, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(5, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['lift:foot_b']),
    ];
    const res = D15_SupportWindowsCheck(ctx(params(), samples, [D15_ID]));
    expect(res.verdict).toBe('PASS');
    expect(res.metric).toBe('support_window_drift');
    expect(res.actual).toBe(0);
    expect(res.reason).toMatch(/2 support window\(s\) over 2 foot\/feet/);
  });

  it('PASS: event names map through the support_foot_ anchor prefix', () => {
    const samples = [
      sample({
        frame: 0,
        events: ['plant:foot_a'],
        anchors: [anchor('support_foot_foot_a', 10, 0)],
        state: { groundedFeet: ['support_foot_foot_a'] },
      }),
      sample({
        frame: 1,
        events: ['lift:foot_a'],
        anchors: [anchor('support_foot_foot_a', 10, 0)],
        state: { groundedFeet: ['support_foot_foot_a'] },
      }),
    ];
    const res = D15_SupportWindowsCheck(
      ctx({ supportWindows: { footAnchorIds: ['support_foot_foot_a'] } }, samples, [D15_ID]),
    );
    expect(res.verdict).toBe('PASS');
  });

  it('FAIL: a window drifts past maxDriftPerWindow (per-foot, per-window)', () => {
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 0, 0), anchor('foot_b', 30, 0)]),
      footSample(1, ['foot_a'], [anchor('foot_a', 0.6, 0), anchor('foot_b', 30, 0)]),
      footSample(2, ['foot_a'], [anchor('foot_a', 1.2, 0), anchor('foot_b', 30, 0)]),
      footSample(3, ['foot_b'], [anchor('foot_a', 1.2, 0), anchor('foot_b', 30, 0)]),
      footSample(4, ['foot_b'], [anchor('foot_a', 1.2, 0), anchor('foot_b', 30, 0)]),
    ];
    const res = D15_SupportWindowsCheck(ctx(params(), samples, [D15_ID]));
    expect(res.verdict).toBe('FAIL');
    expect(res.actual).toBeCloseTo(1.2, 4);
    expect(res.reason).toMatch(/Support window #1 of "foot_a" drifted/);
  });

  it('FAIL: a declared foot never touches the ground (floating limb)', () => {
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(1, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
    ];
    const res = D15_SupportWindowsCheck(ctx(params(), samples, [D15_ID]));
    expect(res.verdict).toBe('FAIL');
    expect(res.reason).toMatch(/Foot "foot_b" never touched the ground/);
  });

  it('FAIL: window opening has no plant event within tolerance', () => {
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 10, 0)], []),
      footSample(1, ['foot_a'], [anchor('foot_a', 10, 0)]),
      footSample(2, ['foot_a'], [anchor('foot_a', 10, 0)]),
      footSample(3, [], [anchor('foot_a', 10, 0)]),
      footSample(4, [], [anchor('foot_a', 10, 0)], ['plant:foot_a']),
    ];
    const res = D15_SupportWindowsCheck(
      ctx({ supportWindows: { footAnchorIds: ['foot_a'] } }, samples, [D15_ID]),
    );
    expect(res.verdict).toBe('FAIL');
    expect(res.reason).toMatch(/no plant event within 1 frame/);
  });

  it('PASS: a window still open when sampling ends needs no lift event (its end is not a lift)', () => {
    // 固定相位循环采样（32 相位 + 接缝）里落地相位靠后的脚在最后一帧仍撑着：窗尾是采样结束，不是抬起
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['plant:foot_a']),
      footSample(1, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(2, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['lift:foot_a', 'plant:foot_b']),
      footSample(3, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(4, ['foot_a', 'foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['plant:foot_a']),
    ];
    const res = D15_SupportWindowsCheck(ctx(params(), samples, [D15_ID]));
    expect(res.verdict).toBe('PASS');
    // 两只脚都真的落地过（requireWindowPerFoot 仍生效），漂移照查
    expect(res.reason).toMatch(/support window\(s\) over 2 foot\/feet/);
  });

  it('FAIL: a window that ends because the foot lifted still needs its lift event', () => {
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['plant:foot_a']),
      footSample(1, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(2, [], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(3, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['plant:foot_b']),
      footSample(4, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['lift:foot_a']),
    ];
    const res = D15_SupportWindowsCheck(ctx(params(), samples, [D15_ID]));
    expect(res.verdict).toBe('FAIL');
    expect(res.reason).toMatch(/closes at frame 2 but no lift event within 1 frame/);
  });

  it('FAIL: a window still open at the end of sampling is still measured — drift past the limit is not excused by the end', () => {
    // 采样结束合上的窗（end）只是不要求 lift 事件：漂移、plant 对齐照查，不能因为「没抬起」就漏判滑步
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 0, 0), anchor('foot_b', 30, 0)], ['plant:foot_a']),
      footSample(1, ['foot_a'], [anchor('foot_a', 0.8, 0), anchor('foot_b', 30, 0)]),
      footSample(2, ['foot_a', 'foot_b'], [anchor('foot_a', 1.6, 0), anchor('foot_b', 30, 0)], ['plant:foot_b']),
      footSample(3, ['foot_a', 'foot_b'], [anchor('foot_a', 1.6, 0), anchor('foot_b', 30, 0)]),
    ];
    const res = D15_SupportWindowsCheck(ctx(params(), samples, [D15_ID]));
    expect(res.verdict).toBe('FAIL');
    // foot_a 的窗是按 end 合上的（最后一帧仍撑着）：不要求 lift 事件，但漂移照查
    expect(res.reason).toMatch(/Support window #1 of "foot_a" drifted 1\.600u over frames 0\.\.3/);
    expect(res.reason).not.toMatch(/no lift event/);
  });

  it('FAIL: a window still open at the end of sampling still needs its plant event', () => {
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(1, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(2, ['foot_a', 'foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['plant:foot_b']),
      footSample(3, ['foot_a', 'foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['plant:foot_a']),
    ];
    const res = D15_SupportWindowsCheck(ctx(params(), samples, [D15_ID]));
    expect(res.verdict).toBe('FAIL');
    // 事件链里有 foot_a 的 plant，但它在第 3 帧：窗在第 0 帧就开了，对不上
    expect(res.reason).toMatch(/opens at frame 0 but no plant event within 1 frame\(s\) \(plants at 3\)/);
  });

  it('FAIL: the foot really lifted but the event chain has no lift event for it at all (no silent pass)', () => {
    // 以前只有「这只脚有 lift 事件」时才查对齐；整只脚一个 lift 都没有会被静默放行——这是漏判
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['plant:foot_a']),
      footSample(1, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(2, [], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(3, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['plant:foot_b']),
      footSample(4, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
    ];
    const res = D15_SupportWindowsCheck(ctx(params(), samples, [D15_ID]));
    expect(res.verdict).toBe('FAIL');
    expect(res.reason).toMatch(/closes at frame 2 because the foot lifted, but the contact event chain has no lift event for this foot at all/);
  });

  it('FAIL: a window opens but the event chain has no plant event for that foot at all', () => {
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['plant:foot_b']),
      footSample(1, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(2, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(3, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(4, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(5, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['lift:foot_a']),
      footSample(6, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
    ];
    const res = D15_SupportWindowsCheck(ctx(params(), samples, [D15_ID]));
    expect(res.verdict).toBe('FAIL');
    expect(res.reason).toMatch(/no plant event for this foot at all/);
  });

  it('PASS: a window that ends because the foot left the observation (lost:<foot>) needs no lift event', () => {
    // 接触探针对「这一帧没出现的脚」记 lost:<foot>，不是抬起——以前会被当 lift 硬要 lift 事件（误判）
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)], ['plant:foot_a']),
      footSample(1, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(2, ['foot_b'], [anchor('foot_b', 30, 0)], ['lost:foot_a', 'plant:foot_b']),
      footSample(3, ['foot_b'], [anchor('foot_b', 30, 0)]),
      footSample(4, ['foot_b'], [anchor('foot_b', 30, 0)], ['lift:foot_b']),
    ];
    const res = D15_SupportWindowsCheck(ctx(params(), samples, [D15_ID]));
    expect(res.verdict).toBe('PASS');
    expect(res.reason).toMatch(/2 support window\(s\) over 2 foot\/feet/);
  });

  it('PASS: no contact events at all = alignment not applicable, and the verdict says so', () => {
    const samples = [
      footSample(0, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(1, ['foot_a'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(2, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
      footSample(3, ['foot_b'], [anchor('foot_a', 10, 0), anchor('foot_b', 30, 0)]),
    ];
    const res = D15_SupportWindowsCheck(ctx(params(), samples, [D15_ID]));
    expect(res.verdict).toBe('PASS');
    expect(res.reason).toMatch(/no plant \/ lift \/ lost events in this sample: window-vs-event alignment was not applicable/);
  });

  it('BLOCKED: missing params, no window observed or foot in contact without anchor', () => {
    expect(D15_SupportWindowsCheck(ctx({}, [footSample(0, ['foot_a'], [anchor('foot_a', 0, 0)])])).verdict).toBe('BLOCKED');
    const noWindow = D15_SupportWindowsCheck(ctx(params(), [footSample(0, [], [anchor('foot_a', 0, 0), anchor('foot_b', 0, 0)])], [D15_ID]));
    expect(noWindow.verdict).toBe('BLOCKED');
    expect(noWindow.reason).toMatch(/No support window observed/);
    const missing = D15_SupportWindowsCheck(ctx(params(), [footSample(0, ['foot_a'], [anchor('foot_b', 0, 0)])], [D15_ID]));
    expect(missing.verdict).toBe('BLOCKED');
    expect(missing.reason).toMatch(/no anchor at frame 0/);
  });
});
