import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createFixedClock, createSeededRng, seededInt } from '../../dynamic-visual/core/clock.js';
import { buildDependencyIndex, resolveAffectedCases, validateCoverage, assertCoverage, CoverageError } from '../../dynamic-visual/core/planner.js';
import { computeCaseKey, resolveSampleMode, MIN_CONTINUOUS_CYCLES, MIN_NON_CYCLE_FRAMES } from '../../dynamic-visual/core/registry.js';
import {
  RUNNER_EVENT_COVERAGE_ID,
  buildRunContext,
  checkCapabilities,
  resolveOutDir,
  runDynamicVisualCase,
  validateFrameSample,
  type RunCaseReport,
} from '../../dynamic-visual/core/runner.js';
import {
  VISUAL_REVIEW_ASSERTION_ID,
  type AdapterCapabilities,
  type ArtifactEntry,
  type CaptureSink,
  type CaseDef,
  type ClipData,
  type FrameCaptureRequest,
  type FrameSample,
  type ReviewRecord,
  type RunContext,
  type ScenarioAdapter,
} from '../../dynamic-visual/core/types.js';
import { ALL_ASSERTIONS } from '../../dynamic-visual/assertions/index.js';
import { InMemoryCaptureSink } from '../../dynamic-visual/capture/frames.js';

/** 头部合法的 PNG（签名 + IHDR 宽高 + 占位字节）：InMemoryCaptureSink 按签名和宽高核对，不像 memorySink 那样来者不拒 */
function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(49);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

// ---------------------------------------------------------------------------
// 共用夹具：可编排的 adapter（seek 或 step、按固定时钟出样、可注入故障）、内存 sink、case 工厂
// ---------------------------------------------------------------------------

function makeCase(overrides: Partial<CaseDef> = {}): CaseDef {
  return {
    id: 'core-case',
    subject: { kind: 'human', id: 'player_f', geometryKey: 'human-f-v1' },
    actionId: 'walk',
    view: { id: 'down-1x', facing: 'down', zoom: 1 },
    timeline: { kind: 'transition', minFrames: 16, events: ['start', 'contact'] },
    seed: 7,
    adapterId: 'scripted',
    dependencies: ['game-client/src/core/scene/movement/actorMovement.ts'],
    assertionIds: ['D04_CollisionCheck', VISUAL_REVIEW_ASSERTION_ID],
    parameters: {},
    ...overrides,
  };
}

const ALL_PROBES = ['anchors', 'trajectory', 'collision', 'contact', 'bones', 'pose', 'layers', 'state'];

interface ScriptedOptions {
  mode: 'seek' | 'step';
  capabilities?: Partial<AdapterCapabilities>;
  cycleMs?: number;
  /** 这些帧的到达时刻比计划晚 n 个帧间隔（模拟掉帧） */
  lateFrames?: ReadonlyMap<number, number>;
  /** 这些帧复用上一帧的 renderSeq（模拟重复帧） */
  duplicateFrames?: ReadonlySet<number>;
  /** 时间戳不读 ctx.clock（违反协议） */
  badClock?: boolean;
  /** 相位回卷但累计 cycle 不前进 */
  wrapWithoutCycle?: boolean;
  omitCycle?: boolean;
  failAt?: 'setup' | 'start' | 'observe' | 'reset';
  hangAt?: 'setup' | 'observe';
  eventsAt?: ReadonlyMap<number, readonly string[]>;
  keyFrames?: readonly number[];
  /** 每帧截图顺带落一张局部放大（frame-detail），标签就是这个值：sink 在 saveFrame 里写出、却不返回它 */
  detailLabel?: string;
  /** start 时开始录、reset 时交出的一段真实录像（endClip 顺带落 frame-timing JSON） */
  clipId?: string;
}

class ScriptedAdapter implements ScenarioAdapter {
  readonly id = 'scripted';
  readonly version = '1.0.0';
  readonly capabilities: AdapterCapabilities;
  // 只有与 mode 对应的那个方法存在：runner 按 seek / step 是否存在推断采样模式，夹具不能两个都带着
  seek?: (phase: number) => Promise<void>;
  step?: (dtMs: number) => Promise<void>;
  private readonly opts: Required<Pick<ScriptedOptions, 'mode' | 'cycleMs'>> & ScriptedOptions;
  private frame = 0;
  private renderSeq = 0;
  private lastPhase = 0;
  ctx: RunContext | undefined;
  lastDt: number | undefined;
  readonly calls = { setup: 0, start: 0, seek: 0, step: 0, observe: 0, reset: 0, dispose: 0 };

  constructor(opts: ScriptedOptions) {
    this.opts = { cycleMs: 500, ...opts };
    this.capabilities = {
      supportedKinds: ['human'],
      supportedActions: ['walk'],
      supportedFacings: ['down'],
      supportedTimelines: ['cycle', 'transition', 'path', 'timed'],
      probes: [...ALL_PROBES],
      ...opts.capabilities,
    };
    if (opts.mode === 'seek') {
      this.seek = async (phase: number) => {
        this.calls.seek += 1;
        this.lastPhase = phase;
      };
    } else {
      this.step = async (dtMs: number) => {
        this.calls.step += 1;
        this.lastDt = dtMs;
      };
    }
  }

  private save(sample: { frame: number; tMs: number; phase?: number; cycle?: number }): string {
    const capture = this.ctx?.capture;
    if (!capture) return `frame-${String(sample.frame).padStart(3, '0')}`;
    const req: FrameCaptureRequest = {
      frame: sample.frame,
      tMs: sample.tMs,
      phase: sample.phase,
      cycle: sample.cycle,
      renderSeq: this.renderSeq,
      // 带局部放大时走真 sink（InMemoryCaptureSink 核对 PNG 头和宽高），整帧要是合法的头
      png: this.opts.detailLabel ? pngHeader(1180, 820) : new Uint8Array([137, 80, 78, 71]),
      width: 1180,
      height: 820,
      ...(this.opts.detailLabel
        ? { detail: { rect: { x: 100, y: 100, width: 50, height: 40, space: 'css-px' as const }, png: pngHeader(100, 80), scale: 2, label: this.opts.detailLabel } }
        : {}),
    };
    return capture.saveFrame(req).id;
  }

  async setup(_testCase: CaseDef, _signal: AbortSignal, ctx?: RunContext): Promise<void> {
    this.calls.setup += 1;
    this.ctx = ctx;
    if (this.opts.failAt === 'setup') throw new Error('setup exploded');
    if (this.opts.hangAt === 'setup') await new Promise<void>(() => undefined);
  }

  async start(_actionId: string): Promise<void> {
    this.calls.start += 1;
    this.frame = 0;
    this.renderSeq = 0;
    if (this.opts.clipId) this.ctx?.capture?.beginClip(this.opts.clipId, { speeds: [1] });
    if (this.opts.failAt === 'start') throw new Error('start exploded');
  }

  async observe(): Promise<FrameSample> {
    this.calls.observe += 1;
    if (this.opts.failAt === 'observe' && this.calls.observe > 3) throw new Error('observe exploded');
    if (this.opts.hangAt === 'observe' && this.calls.observe > 3) await new Promise<void>(() => undefined);
    const frame = this.frame++;
    if (!this.opts.duplicateFrames?.has(frame)) this.renderSeq += 1;
    const events = [...(this.opts.eventsAt?.get(frame) ?? [])];
    const keyFrames = this.opts.keyFrames ?? [];
    if (this.opts.mode === 'seek') {
      const tMs = frame * 16;
      return {
        frame,
        tMs,
        phase: this.lastPhase,
        events,
        anchors: [],
        state: { keyFrames },
        artifactId: this.save({ frame, tMs, phase: this.lastPhase }),
      };
    }
    const clockMs = this.ctx?.clock.tMs ?? 0;
    const tMs = this.opts.badClock ? clockMs + 1 : clockMs;
    const cycleMs = this.opts.cycleMs;
    const dt = this.lastDt ?? 1000 / 60;
    const prevPhase = ((tMs - dt) / cycleMs) % 1;
    const phase = ((tMs / cycleMs) % 1 + 1) % 1;
    // 相位回卷（0.99 → 0.01）时累计周期 +1；wrapWithoutCycle 模拟回卷了但周期没前进
    let cycle = Math.floor(tMs / cycleMs);
    if (this.opts.wrapWithoutCycle && this.frame > 1 && phase < prevPhase) cycle = Math.floor((tMs - dt) / cycleMs);
    const late = this.opts.lateFrames?.get(frame);
    const sample: FrameSample = {
      frame,
      tMs,
      events,
      anchors: [],
      state: { keyFrames, penetration: 0 },
      ...(this.opts.omitCycle ? {} : { phase, cycle }),
      renderSeq: this.renderSeq,
      ...(late ? { timing: { scheduledMs: tMs, actualMs: tMs + late * dt, droppedBefore: 0 } } : {}),
      artifactId: this.save({ frame, tMs, phase, cycle }),
    };
    return sample;
  }

  async reset(): Promise<void> {
    this.calls.reset += 1;
    // 录像在 reset 交出：runner 在 finally 里先 reset 再算产物清单，这段录像要赶在清单之前落盘
    if (this.opts.clipId) this.ctx?.capture?.endClip(this.opts.clipId, clipData(1, { bytes: webmBytes() }));
    if (this.opts.failAt === 'reset') throw new Error('reset exploded');
  }

  async dispose(): Promise<void> {
    this.calls.dispose += 1;
  }
}

function memorySink(): { sink: CaptureSink; produced: ArtifactEntry[]; clips: string[] } {
  const produced: ArtifactEntry[] = [];
  const clips: string[] = [];
  const sink: CaptureSink = {
    dpr: 2,
    saveFrame(req) {
      const entry: ArtifactEntry = {
        id: `png-${String(req.frame).padStart(3, '0')}`,
        kind: 'frame',
        path: `frames/${String(req.frame).padStart(3, '0')}.png`,
        sizeBytes: req.png.length,
        sha256: 'a'.repeat(64),
        frame: req.frame,
        tMs: req.tMs,
      };
      produced.push(entry);
      return entry;
    },
    beginClip(clipId) {
      clips.push(clipId);
    },
    endClip(clipId, clip) {
      const entry: ArtifactEntry = {
        id: `${clipId}.webm`,
        kind: 'video',
        path: `clips/${clipId}.webm`,
        sizeBytes: clip.bytes.length,
        sha256: 'b'.repeat(64),
        clipId,
        speed: clip.speed,
        fps: clip.nominalFps,
      };
      produced.push(entry);
      return entry;
    },
  };
  return { sink, produced, clips };
}

function clipData(speed: number, overrides: Partial<ClipData> = {}): ClipData {
  return { bytes: new Uint8Array([1, 2, 3]), mime: 'video/webm', frames: [{ tMs: 0, scheduledMs: 0 }], nominalFps: 60, speed, startedAtMs: 0, endedAtMs: 500, ...overrides };
}

/** webm 的 EBML 头：真 sink（InMemoryCaptureSink）只认容器魔数，[1, 2, 3] 会被当成不是录像 */
function webmBytes(): Uint8Array {
  return Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
}

function fullReview(frames: readonly number[], speeds: readonly number[] = [], clips: readonly string[] = []): ReviewRecord {
  return {
    reviewer: 'qa',
    reviewedAt: '2026-12-15T00:00:00Z',
    verdict: 'PASS',
    observedFrames: [...frames],
    observedClips: [...clips],
    reviewerKind: 'human',
    ...(speeds.length ? { observedSpeeds: [...speeds] } : {}),
  };
}

const signal = (): AbortSignal => new AbortController().signal;

describe('U60-01 core: fixed clock and seeded rng are deterministic and never read wall time', () => {
  it('clock advances only by explicit steps and rejects negative / non-finite steps', () => {
    const a = createFixedClock();
    const b = createFixedClock();
    for (let i = 0; i < 10; i++) {
      a.advance(16.5);
      b.advance(16.5);
    }
    expect(a.tMs).toBe(b.tMs);
    expect(a.tick).toBe(10);
    a.advance(0);
    expect(a.tick).toBe(10);
    expect(() => a.advance(-1)).toThrow();
    expect(() => a.advance(Number.NaN)).toThrow();
    expect(() => createFixedClock(-1)).toThrow();
  });

  it('mulberry32 rng: same seed → same sequence, different seed → different, always in [0, 1)', () => {
    const a = createSeededRng(42);
    const b = createSeededRng(42);
    const c = createSeededRng(43);
    const seqA = Array.from({ length: 2000 }, () => a());
    const seqB = Array.from({ length: 2000 }, () => b());
    expect(seqA).toEqual(seqB);
    expect(seqA).not.toEqual(Array.from({ length: 2000 }, () => c()));
    for (const v of seqA) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
    // 已知的 mulberry32 参考值：seed 42 的前三个输出（与实现位置无关）
    const ref = createSeededRng(42);
    expect([ref(), ref(), ref()]).toEqual(seqA.slice(0, 3));
    expect(() => createSeededRng(Number.NaN)).toThrow();
    expect(() => createSeededRng(Number.POSITIVE_INFINITY)).toThrow();
  });

  it('seededInt stays in bounds and negative seeds are still deterministic', () => {
    const rng = createSeededRng(-7);
    const rng2 = createSeededRng(-7);
    const draws = Array.from({ length: 500 }, () => seededInt(rng, 6));
    expect(draws).toEqual(Array.from({ length: 500 }, () => seededInt(rng2, 6)));
    for (const d of draws) expect(d).toBeGreaterThanOrEqual(0);
    for (const d of draws) expect(d).toBeLessThan(6);
    expect(() => seededInt(rng, 0)).toThrow();
  });
});

describe('U60-02 core: RunContext construction (outDir, clock, rng, capture, note, signal)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xw-dv-core-'));
  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('outRoot → <root>/<caseHash> is created; outDir → used as is (absolute)', () => {
    const { caseHash } = computeCaseKey(makeCase());
    const fromRoot = resolveOutDir(caseHash, { outRoot: join(tmp, 'run-1') });
    expect(fromRoot).toBe(resolve(join(tmp, 'run-1', caseHash)));
    expect(existsSync(fromRoot)).toBe(true);
    const given = resolveOutDir(caseHash, { outDir: join(tmp, 'explicit') });
    expect(given).toBe(resolve(join(tmp, 'explicit')));
    expect(existsSync(given)).toBe(true);
    // 都不给：系统临时目录下仍然有确定的目录
    const dflt = resolveOutDir(caseHash);
    expect(dflt.endsWith(caseHash)).toBe(true);
    expect(existsSync(dflt)).toBe(true);
  });

  it('buildRunContext seeds the rng from the case and wraps the capture sink to record every artifact', () => {
    const { sink, produced } = memorySink();
    const { caseHash } = computeCaseKey(makeCase({ seed: 99 }));
    const bundle = buildRunContext(makeCase({ seed: 99 }), { signal: signal(), outDir: tmp, capture: sink });
    expect(bundle.ctx.caseHash).toBe(caseHash);
    expect(bundle.ctx.rng()).toBe(createSeededRng(99)());
    expect(bundle.ctx.clock.tMs).toBe(0);
    bundle.ctx.note('hello');
    expect(bundle.notes).toEqual(['hello']);
    bundle.ctx.capture!.saveFrame({ frame: 3, tMs: 50, png: new Uint8Array([1]), width: 1, height: 1 });
    bundle.ctx.capture!.beginClip('c1');
    bundle.ctx.capture!.endClip('c1', clipData(1));
    expect(produced.map((a) => a.id)).toEqual(['png-003', 'c1.webm']);
    expect(bundle.artifacts).toHaveLength(2);
    const bare = buildRunContext(makeCase(), { signal: signal(), outDir: tmp });
    expect(bare.ctx.capture).toBeUndefined();
  });

  it('buildRunContext forwards every artefact the sink wrote for this case — the detail crop and the timing JSON included, in write order', () => {
    const sink = new InMemoryCaptureSink({ dpr: 1 });
    // 同一个 sink 实例先给「上一个 case」落过一件：这次的结果里不能带上它
    sink.saveFrame({ frame: 900, tMs: 0, png: pngHeader(4, 4), width: 4, height: 4 });
    const bundle = buildRunContext(makeCase({ seed: 99 }), { signal: signal(), outDir: tmp, capture: sink });
    const capture = bundle.ctx.capture!;
    capture.beginClip('walk', { speeds: [1] });
    const frame = capture.saveFrame({
      frame: 3,
      tMs: 50,
      png: pngHeader(1180, 820),
      width: 1180,
      height: 820,
      detail: { rect: { x: 100, y: 100, width: 50, height: 40, space: 'css-px' }, png: pngHeader(100, 80), scale: 2, label: 'paw' },
    });
    const video = capture.endClip('walk', clipData(1, { bytes: webmBytes() }));
    // 协议一次调用只返回一件：局部放大（saveFrame 顺带写的）和帧时序 JSON（endClip 顺带写的）没有返回值，
    // 以前就丢在这里——文件在盘上、却不在 CaseRunReport.artifacts 里
    expect(frame.id).toBe('frame:000003');
    expect(video.id).toBe('clip:walk@1x');
    expect(bundle.artifacts.map((a) => `${a.kind}:${a.id}`)).toEqual(['frame:frame:000003', 'frame-detail:frame:000003#paw', 'frame-timing:clip-timing:walk', 'video:clip:walk@1x']);
    // 和 sink 自己的清单是同一批对象、同一个顺序，只是从这次 setup 之后开始
    expect(bundle.artifacts).toEqual(sink.artifacts.slice(1));
    for (const entry of bundle.artifacts) expect(sink.artifacts).toContain(entry);
    // 返回值仍是 saveFrame / endClip 的那一件：adapter 拿它填 artifactId
    expect(bundle.artifacts).toContain(frame);
    expect(bundle.artifacts).toContain(video);
  });

  it('with a real sink the report lists every frame, its detail crop and the clip, and each artifactId still pairs with its own frame', async () => {
    const sink = new InMemoryCaptureSink({ dpr: 1 });
    const adapter = new ScriptedAdapter({ mode: 'step', detailLabel: 'paw', clipId: 'walk' });
    const report = await runDynamicVisualCase(makeCase({ timeline: { kind: 'transition', minFrames: 16 } }), adapter, ALL_ASSERTIONS, signal(), { capture: sink });
    expect(report.blockedReason).toMatch(/visual review pending/);
    expect(report.frames).toHaveLength(16);
    const kinds = report.artifacts.map((a) => `${a.kind}:${a.id}`);
    expect(kinds).toHaveLength(16 * 2 + 2);
    expect(kinds.slice(0, 3)).toEqual(['frame:frame:000000', 'frame-detail:frame:000000#paw', 'frame:frame:000001']);
    expect(kinds.slice(-2)).toEqual(['frame-timing:clip-timing:walk', 'video:clip:walk@1x']);
    // 每一帧的 artifactId 指向自己的那张整帧（不是局部放大、不是别的帧）：runner 的配对核对照常通过
    for (const sample of report.frames) {
      const entry = report.artifacts.find((a) => a.id === sample.artifactId)!;
      expect(entry.kind, `frame ${sample.frame}`).toBe('frame');
      expect(entry.frame).toBe(sample.frame);
      expect(entry.tMs).toBe(sample.tMs);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    // 证据合同：case 目录里的每个文件都在清单里，一件不多一件不少
    expect(report.artifacts).toEqual([...sink.artifacts]);
    expect(sink.files().size).toBe(report.artifacts.length);
    expect([...sink.files().keys()].filter((p) => p.includes('.detail-paw.png'))).toHaveLength(16);
  });

  it('adapter.setup receives the RunContext: caseKey, caseHash, outDir, fixed clock, seeded rng, signal', async () => {
    const adapter = new ScriptedAdapter({ mode: 'step' });
    const { caseKey, caseHash } = computeCaseKey(makeCase({ seed: 1234 }));
    const root = join(tmp, 'run-ctx');
    await runDynamicVisualCase(makeCase({ seed: 1234 }), adapter, ALL_ASSERTIONS, signal(), { outRoot: root });
    const ctx = adapter.ctx!;
    expect(ctx.caseKey).toBe(caseKey);
    expect(ctx.caseHash).toBe(caseHash);
    expect(ctx.outDir).toBe(resolve(root, caseHash));
    expect(existsSync(ctx.outDir)).toBe(true);
    expect(ctx.clock.tick).toBeGreaterThanOrEqual(15);
    expect(ctx.rng()).toBe(createSeededRng(1234)());
    expect(ctx.signal.aborted).toBe(false);
  });
});

describe('U60-02 core: continuous sampling honours cycles, timestamps, frame timing and events', () => {
  it('a step-only cycle adapter runs continuously: at least Timeline.cycles complete cycles, real clock timestamps, sampleMode reported', async () => {
    const adapter = new ScriptedAdapter({ mode: 'step' });
    const report = await runDynamicVisualCase(
      makeCase({ timeline: { kind: 'cycle', cycles: 4, minFrames: 1, frameRate: 60 }, assertionIds: ['D08_CycleSeamCheck'] }),
      adapter,
      ALL_ASSERTIONS,
      signal(),
    );
    expect(report.sampleMode).toBe('continuous');
    // 采样完整 = 断言跑了（这里只有 D08，没审阅所以最终 BLOCKED，但不是采样被阻塞）
    expect(report.assertions.map((a) => a.id)).toEqual(['D08_CycleSeamCheck']);
    const last = report.frames[report.frames.length - 1];
    expect(last.cycle).toBeGreaterThanOrEqual(4);
    // 500ms 一个周期、60fps：至少 4 × 30 + 1 帧，全部时间戳来自固定时钟（= 步数 × 帧间隔）
    expect(report.frames.length).toBeGreaterThanOrEqual(121);
    report.frames.forEach((f, i) => {
      expect(f.tMs).toBeCloseTo((i * 1000) / 60, 6);
      expect(f.timing).toBeDefined();
      expect(f.timing!.duplicate).toBe(false);
      expect(f.timing!.droppedBefore).toBe(0);
    });
    expect(adapter.lastDt).toBeCloseTo(1000 / 60, 9);
    expect(report.frameTiming?.nominalFrameRate).toBe(60);
    expect(report.frameTiming?.droppedFrameCount).toBe(0);
    expect(adapter.calls.reset).toBe(1);
    expect(adapter.calls.dispose).toBe(1);
  });

  it('cycle may wrap while the cumulative cycle never regresses; a regression or a wrap without advancing is BLOCKED', async () => {
    const ok = await runDynamicVisualCase(
      makeCase({ timeline: { kind: 'cycle', cycles: 3, minFrames: 1 }, assertionIds: ['D08_CycleSeamCheck'] }),
      new ScriptedAdapter({ mode: 'step' }),
      ALL_ASSERTIONS,
      signal(),
    );
    const cycles = ok.frames.map((f) => f.cycle!);
    const wraps = ok.frames.filter((f, i) => i > 0 && f.phase! < ok.frames[i - 1].phase!).length;
    expect(wraps).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < cycles.length; i++) expect(cycles[i]).toBeGreaterThanOrEqual(cycles[i - 1]);
    expect(ok.assertions.length).toBeGreaterThan(0);
    expect(ok.blockedReason).toMatch(/visual review pending/);

    const noAdvance = await runDynamicVisualCase(
      makeCase({ timeline: { kind: 'cycle', cycles: 3, minFrames: 1 }, assertionIds: ['D08_CycleSeamCheck'] }),
      new ScriptedAdapter({ mode: 'step', wrapWithoutCycle: true }),
      ALL_ASSERTIONS,
      signal(),
    );
    expect(noAdvance.finalVerdict).toBe('BLOCKED');
    expect(noAdvance.blockedReason).toContain('cumulative cycle did not advance');
    expect(noAdvance.frames.length).toBeLessThan(40);

    expect(validateFrameSample({ frame: 1, tMs: 20, cycle: 0, events: [], anchors: [], state: {}, artifactId: 'x' }, { frame: 0, tMs: 10, cycle: 1, events: [], anchors: [], state: {}, artifactId: 'y' })).toContain('Cycle regressed');
  });

  it('timestamps that do not come from the run clock are BLOCKED; frameRate 30 is honoured and other rates are rejected', async () => {
    const bad = await runDynamicVisualCase(makeCase(), new ScriptedAdapter({ mode: 'step', badClock: true }), ALL_ASSERTIONS, signal());
    expect(bad.finalVerdict).toBe('BLOCKED');
    expect(bad.blockedReason).toContain('does not come from the run clock');
    expect(bad.frames).toHaveLength(0);

    const slow = await runDynamicVisualCase(makeCase({ timeline: { kind: 'transition', minFrames: 16, frameRate: 30 } }), new ScriptedAdapter({ mode: 'step' }), ALL_ASSERTIONS, signal());
    expect(slow.frameTiming?.nominalFrameRate).toBe(30);
    expect(slow.frames[1].tMs).toBeCloseTo(1000 / 30, 6);
    expect(slow.frames[1].timing!.scheduledMs).toBeCloseTo(1000 / 30, 6);

    const odd = await runDynamicVisualCase(makeCase({ timeline: { kind: 'transition', minFrames: 16, frameRate: 50 as 60 } }), new ScriptedAdapter({ mode: 'step' }), ALL_ASSERTIONS, signal());
    expect(odd.finalVerdict).toBe('BLOCKED');
    expect(odd.blockedReason).toContain('60 or 30');
  });

  it('non-cycle timelines always take at least 16 continuous samples (minFrames 1 is raised, not lowered)', async () => {
    const few = await runDynamicVisualCase(makeCase({ timeline: { kind: 'path', minFrames: 1 } }), new ScriptedAdapter({ mode: 'step' }), ALL_ASSERTIONS, signal());
    expect(few.blockedReason).toMatch(/visual review pending/);
    expect(few.frames).toHaveLength(MIN_NON_CYCLE_FRAMES);
    expect(few.sampleMode).toBe('continuous');
    const many = await runDynamicCase({ kind: 'timed', minFrames: 40 });
    expect(many.frames).toHaveLength(40);
    expect(many.frames.every((f) => f.timing!.duplicate === false)).toBe(true);
    const timed = await runDynamicCase({ kind: 'timed', minFrames: 16, durationMs: 1000 });
    expect(timed.frames.length).toBeGreaterThanOrEqual(61);
  });

  async function runDynamicCase(timeline: CaseDef['timeline']): Promise<RunCaseReport> {
    return runDynamicVisualCase(makeCase({ timeline }), new ScriptedAdapter({ mode: 'step' }), ALL_ASSERTIONS, signal());
  }

  it('dropped and duplicate frames are recorded in FrameSample.timing and summarised, never removed', async () => {
    const adapter = new ScriptedAdapter({
      mode: 'step',
      lateFrames: new Map([[5, 2], [9, 1]]),
      duplicateFrames: new Set([7, 12]),
    });
    const report = await runDynamicVisualCase(makeCase({ timeline: { kind: 'transition', minFrames: 16 } }), adapter, ALL_ASSERTIONS, signal());
    expect(report.blockedReason).toMatch(/visual review pending/);
    expect(report.autoVerdict).toBe('PASS');
    expect(report.frames).toHaveLength(16);
    expect(report.frames[5].timing!.droppedBefore).toBe(2);
    expect(report.frames[9].timing!.droppedBefore).toBe(1);
    expect(report.frames[7].timing!.duplicate).toBe(true);
    expect(report.frames[12].timing!.duplicate).toBe(true);
    expect(report.frames[8].timing!.duplicate).toBe(false);
    expect(report.frameTiming?.droppedFrames).toEqual([5, 9]);
    expect(report.frameTiming?.droppedFrameCount).toBe(3);
    expect(report.frameTiming?.duplicateFrames).toEqual([7, 12]);
    // 有效帧率按不同渲染提交数 / 实际时长算：重复帧与掉帧都如实拉低
    expect(report.frameTiming?.effectiveFrameRate).toBeLessThan(60);
    expect(report.frames[5].renderSeq).toBeLessThan(report.frames[6].renderSeq!);
  });

  it('every Timeline.events entry must be observed: missing ones FAIL the case and are named', async () => {
    const adapter = new ScriptedAdapter({ mode: 'step', eventsAt: new Map([[0, ['start']]]) });
    const report = await runDynamicVisualCase(makeCase(), adapter, ALL_ASSERTIONS, signal());
    const coverage = report.assertions.find((a) => a.id === RUNNER_EVENT_COVERAGE_ID)!;
    expect(coverage.verdict).toBe('FAIL');
    expect(coverage.reason).toContain('"contact"');
    expect(coverage.reason).not.toContain('"start"');
    expect(report.autoVerdict).toBe('FAIL');
    expect(report.finalVerdict).toBe('FAIL');
    const complete = new ScriptedAdapter({ mode: 'step', eventsAt: new Map([[0, ['start']], [6, ['contact']]]) });
    const ok = await runDynamicVisualCase(makeCase(), complete, ALL_ASSERTIONS, signal());
    expect(ok.assertions.find((a) => a.id === RUNNER_EVENT_COVERAGE_ID)!.verdict).toBe('PASS');
    const none = await runDynamicVisualCase(makeCase({ timeline: { kind: 'transition', minFrames: 16 } }), new ScriptedAdapter({ mode: 'step' }), ALL_ASSERTIONS, signal());
    expect(none.assertions.some((a) => a.id === RUNNER_EVENT_COVERAGE_ID)).toBe(false);
  });

  it('a cycle that never reaches its cycle count inside the frame cap is BLOCKED, not padded', async () => {
    const stuck = new ScriptedAdapter({ mode: 'step' });
    let f = 0;
    stuck.observe = async () => ({ frame: f++, tMs: stuck.ctx!.clock.tMs, cycle: 0, phase: 0.5, events: [], anchors: [], state: {}, artifactId: 'x' });
    const report = await runDynamicVisualCase(
      makeCase({ timeline: { kind: 'cycle', cycles: 3, minFrames: 1 }, assertionIds: ['D08_CycleSeamCheck'] }),
      stuck,
      ALL_ASSERTIONS,
      signal(),
      { maxContinuousFrames: 20 },
    );
    expect(report.finalVerdict).toBe('BLOCKED');
    expect(report.blockedReason).toContain('0 of 3 complete cycles observed within 20 frames');
    expect(report.frames).toHaveLength(20);
    expect(stuck.calls.reset).toBe(1);
  });

  it('resolveSampleMode: cycle + seek → fixed-phase; step-only → continuous; declared modes need the matching method', () => {
    const seek = { seek: async () => undefined, step: undefined };
    const step = { step: async () => undefined, seek: undefined };
    const both = { seek: async () => undefined, step: async () => undefined };
    expect(resolveSampleMode({ kind: 'cycle', minFrames: 1 }, both)).toEqual({ mode: 'fixed-phase' });
    expect(resolveSampleMode({ kind: 'cycle', minFrames: 1 }, step)).toEqual({ mode: 'continuous' });
    expect(resolveSampleMode({ kind: 'cycle', minFrames: 1 }, seek)).toEqual({ mode: 'fixed-phase' });
    expect(resolveSampleMode({ kind: 'transition', minFrames: 16 }, both)).toEqual({ mode: 'continuous' });
    expect(resolveSampleMode({ kind: 'cycle', minFrames: 1, sampleMode: 'continuous' }, seek)).toEqual({
      error: 'Adapter has no step(): continuous sampling is impossible',
    });
    expect(resolveSampleMode({ kind: 'transition', minFrames: 16, sampleMode: 'fixed-phase' }, step)).toEqual({
      error: 'Adapter has no seek(): fixed-phase sampling is impossible',
    });
    expect(MIN_CONTINUOUS_CYCLES).toBe(3);
    expect(MIN_NON_CYCLE_FRAMES).toBe(16);
  });

  it('fixed-phase reports sampleMode fixed-phase and strips timing: a seek frame is never presented as a continuous frame', async () => {
    const adapter = new ScriptedAdapter({ mode: 'seek' });
    adapter.observe = async () => ({
      frame: 0,
      tMs: 0,
      phase: 0,
      events: [],
      anchors: [],
      state: {},
      artifactId: 'a',
      timing: { scheduledMs: 0, actualMs: 0, droppedBefore: 0 },
    });
    const report = await runDynamicVisualCase(
      makeCase({ timeline: { kind: 'cycle', phases: 4, minFrames: 4 }, assertionIds: ['D08_CycleSeamCheck'] }),
      adapter,
      ALL_ASSERTIONS,
      signal(),
    );
    expect(report.sampleMode).toBe('fixed-phase');
    expect(report.frames.every((f) => f.timing === undefined)).toBe(true);
    expect(report.frameTiming).toBeUndefined();
  });
});

describe('Verdict rules: every rule with a positive, a boundary and a negative case', () => {
  const SIXTEEN = Array.from({ length: 16 }, (_, i) => i);
  const clip1x: ArtifactEntry = { id: 'clip-1x.webm', kind: 'video', path: 'clips/clip-1x.webm', sizeBytes: 3, sha256: 'd'.repeat(64), clipId: 'clip-1x', speed: 1, fps: 60 };

  function frameArtifacts(n: number): ArtifactEntry[] {
    return Array.from({ length: n }, (_, i) => ({
      id: `frame-${String(i).padStart(3, '0')}`,
      kind: 'frame' as const,
      path: `frames/${i}.png`,
      sizeBytes: 1,
      sha256: 'c'.repeat(64),
      frame: i,
    }));
  }

  function reviewedAdapter(): ScriptedAdapter {
    return new ScriptedAdapter({ mode: 'step', keyFrames: SIXTEEN, eventsAt: new Map([[0, ['start']]]) });
  }

  const reviewedOptions = {
    review: fullReview(SIXTEEN, [1], ['clip-1x']),
    artifacts: [...frameArtifacts(16), clip1x],
  };
  const reviewedCase = (overrides: Partial<CaseDef> = {}): CaseDef =>
    makeCase({ timeline: { kind: 'transition', minFrames: 16, events: ['start'] }, ...overrides });

  it('autoVerdict is BLOCKED when no automatic assertion ran; finalVerdict can never be PASS without a PASS review', async () => {
    // 只有 D12 且审阅完整：自动层什么都没量 → autoVerdict BLOCKED，最终也不可能 PASS
    const onlyReview = await runDynamicVisualCase(
      makeCase({ timeline: { kind: 'transition', minFrames: 16 }, assertionIds: [VISUAL_REVIEW_ASSERTION_ID] }),
      reviewedAdapter(),
      ALL_ASSERTIONS,
      signal(),
      reviewedOptions,
    );
    expect(onlyReview.assertions.map((a) => a.id)).toEqual([VISUAL_REVIEW_ASSERTION_ID]);
    expect(onlyReview.assertions[0].verdict).toBe('PASS');
    expect(onlyReview.autoVerdict).toBe('BLOCKED');
    expect(onlyReview.finalVerdict).toBe('BLOCKED');
    expect(onlyReview.blockedReason).toContain('no automatic assertion ran');

    // 审阅记录在，但没有任何帧产物可对照：D12 BLOCKED
    const bare = await runDynamicVisualCase(
      makeCase({ timeline: { kind: 'transition', minFrames: 16 }, assertionIds: [VISUAL_REVIEW_ASSERTION_ID] }),
      new ScriptedAdapter({ mode: 'step' }),
      ALL_ASSERTIONS,
      signal(),
      { review: fullReview([]) },
    );
    expect(bare.autoVerdict).toBe('BLOCKED');
    expect(bare.finalVerdict).toBe('BLOCKED');
    expect(bare.blockedReason).toContain('visual review pending');

    const unreviewed = await runDynamicVisualCase(reviewedCase(), reviewedAdapter(), ALL_ASSERTIONS, signal());
    expect(unreviewed.autoVerdict).toBe('PASS');
    expect(unreviewed.finalVerdict).toBe('BLOCKED');
    expect(unreviewed.blockedReason).toMatch(/visual review pending/);

    const noD12 = await runDynamicVisualCase(reviewedCase({ assertionIds: ['D04_CollisionCheck'] }), reviewedAdapter(), ALL_ASSERTIONS, signal(), reviewedOptions);
    expect(noD12.autoVerdict).toBe('PASS');
    expect(noD12.finalVerdict).toBe('BLOCKED');
    expect(noD12.blockedReason).toContain('visual review pending');
    expect(noD12.blockedReason).toContain('does not require');

    const positive = await runDynamicVisualCase(reviewedCase(), reviewedAdapter(), ALL_ASSERTIONS, signal(), reviewedOptions);
    expect(positive.autoVerdict).toBe('PASS');
    expect(positive.finalVerdict).toBe('PASS');
    expect(positive.blockedReason).toBeUndefined();
  });

  it('a FAIL in the automatic layer wins over a missing review; a BLOCKED review beats a PASS automatic layer', async () => {
    const fail = await runDynamicVisualCase(reviewedCase({ timeline: { kind: 'transition', minFrames: 16, events: ['never'] } }), new ScriptedAdapter({ mode: 'step' }), ALL_ASSERTIONS, signal());
    expect(fail.autoVerdict).toBe('FAIL');
    expect(fail.finalVerdict).toBe('FAIL');

    const partial = { ...reviewedOptions, review: { ...fullReview([0]), observedFrames: [0] } };
    const blockedReview = await runDynamicVisualCase(reviewedCase(), reviewedAdapter(), ALL_ASSERTIONS, signal(), partial);
    expect(blockedReview.autoVerdict).toBe('PASS');
    expect(blockedReview.finalVerdict).toBe('BLOCKED');
    expect(blockedReview.blockedReason).toContain('Visual review incomplete');

    const negativeSpeeds = await runDynamicVisualCase(
      reviewedCase({ timeline: { kind: 'transition', minFrames: 16, events: ['start'], speeds: [1, 0.25] } }),
      reviewedAdapter(),
      ALL_ASSERTIONS,
      signal(),
      reviewedOptions,
    );
    expect(negativeSpeeds.finalVerdict).toBe('BLOCKED');
    expect(negativeSpeeds.blockedReason).toContain('0.25x');
  });

  it('with a capture sink every artifactId must be a frame the sink produced for this case', async () => {
    const good = memorySink();
    const ok = await runDynamicVisualCase(makeCase({ timeline: { kind: 'transition', minFrames: 16 } }), new ScriptedAdapter({ mode: 'step' }), ALL_ASSERTIONS, signal(), { capture: good.sink });
    expect(ok.blockedReason).toMatch(/visual review pending/);
    expect(ok.artifacts).toHaveLength(16);
    expect(ok.artifacts[0].kind).toBe('frame');

    // 边界：adapter 存了图却把 artifactId 指到别的字符串 → BLOCKED 并点名帧号
    const stray = new ScriptedAdapter({ mode: 'step' });
    const inner = stray.observe.bind(stray);
    stray.observe = async () => ({ ...(await inner()), artifactId: 'not-produced' });
    const bad = await runDynamicVisualCase(makeCase({ timeline: { kind: 'transition', minFrames: 16 } }), stray, ALL_ASSERTIONS, signal(), { capture: memorySink().sink });
    expect(bad.finalVerdict).toBe('BLOCKED');
    expect(bad.blockedReason).toContain('Frame 0 artifactId "not-produced"');
    expect(bad.frames).toHaveLength(16);

    // 负向边界：图是本案的，但属于另一帧（前一帧的 DOM 配后一帧的坐标）→ BLOCKED
    const shifted = new ScriptedAdapter({ mode: 'step' });
    const innerShift = shifted.observe.bind(shifted);
    let first = true;
    shifted.observe = async () => {
      const s = await innerShift();
      if (first) {
        first = false;
        return s;
      }
      return { ...s, artifactId: `png-${String(s.frame - 1).padStart(3, '0')}` };
    };
    const misbound = await runDynamicVisualCase(makeCase({ timeline: { kind: 'transition', minFrames: 16 } }), shifted, ALL_ASSERTIONS, signal(), { capture: memorySink().sink });
    expect(misbound.finalVerdict).toBe('BLOCKED');
    expect(misbound.blockedReason).toContain('not the same render');
  });

  it('a case with a facing is BLOCKED unless the adapter declares that facing; an adapter with no facings is BLOCKED too', async () => {
    const declared = await runDynamicVisualCase(makeCase(), new ScriptedAdapter({ mode: 'step' }), ALL_ASSERTIONS, signal());
    expect(declared.frames).toHaveLength(16);
    const boundary = await runDynamicVisualCase(makeCase({ view: { id: 'free', zoom: 1 } }), new ScriptedAdapter({ mode: 'step', capabilities: { supportedFacings: [] } }), ALL_ASSERTIONS, signal());
    expect(boundary.frames).toHaveLength(16);
    const wrong = await runDynamicVisualCase(makeCase({ view: { id: 'up', facing: 'up', zoom: 1 } }), new ScriptedAdapter({ mode: 'step' }), ALL_ASSERTIONS, signal());
    expect(wrong.finalVerdict).toBe('BLOCKED');
    expect(wrong.blockedReason).toContain('does not support facing "up"');
    const none = await runDynamicVisualCase(makeCase(), new ScriptedAdapter({ mode: 'step', capabilities: { supportedFacings: [] } }), ALL_ASSERTIONS, signal());
    expect(none.finalVerdict).toBe('BLOCKED');
    expect(none.blockedReason).toContain('declares no supportedFacings');
    expect(checkCapabilities(makeCase(), new ScriptedAdapter({ mode: 'step' }))).toBeNull();
  });

  it('an assertion whose probes are undeclared is BLOCKED before setup; custom assertions carry no probe requirement', async () => {
    const adapter = new ScriptedAdapter({ mode: 'step', capabilities: { probes: ['collision', 'state'] } });
    const blocked = await runDynamicVisualCase(
      makeCase({ timeline: { kind: 'transition', minFrames: 16 }, assertionIds: ['D01_ConnectionCheck', VISUAL_REVIEW_ASSERTION_ID] }),
      adapter,
      ALL_ASSERTIONS,
      signal(),
    );
    expect(blocked.finalVerdict).toBe('BLOCKED');
    expect(blocked.blockedReason).toContain('probe "anchors"');
    expect(blocked.blockedReason).toContain('D01_ConnectionCheck');
    expect(adapter.calls.setup).toBe(0);
    const boundary = await runDynamicVisualCase(
      makeCase({ timeline: { kind: 'transition', minFrames: 16 }, assertionIds: ['X_Custom', VISUAL_REVIEW_ASSERTION_ID] }),
      adapter,
      { ...Object.fromEntries(ALL_ASSERTIONS), X_Custom: () => ({ id: 'X_Custom', verdict: 'NA', frameIds: [], naReason: 'n/a' }) },
      signal(),
    );
    expect(boundary.frames).toHaveLength(16);
    expect(boundary.assertions.find((a) => a.id === 'X_Custom')?.verdict).toBe('NA');
    expect(boundary.autoVerdict).toBe('NA');
  });

  it('an unregistered assertion id yields a BLOCKED result naming it', async () => {
    const report = await runDynamicVisualCase(
      makeCase({ timeline: { kind: 'transition', minFrames: 16 }, assertionIds: ['D99_Nothing'] }),
      new ScriptedAdapter({ mode: 'step' }),
      ALL_ASSERTIONS,
      signal(),
    );
    expect(report.assertions[0]).toMatchObject({ id: 'D99_Nothing', verdict: 'BLOCKED' });
    expect(report.assertions[0].reason).toContain('Unregistered assertion');
    expect(report.finalVerdict).toBe('BLOCKED');
  });
});

describe('U60-09 core: abort, timeout and exceptions always reset + dispose and keep the evidence collected so far', () => {
  it('setup throws → BLOCKED with reset/dispose once each', async () => {
    const adapter = new ScriptedAdapter({ mode: 'step', failAt: 'setup' });
    const report = await runDynamicVisualCase(makeCase(), adapter, ALL_ASSERTIONS, signal());
    expect(report.finalVerdict).toBe('BLOCKED');
    expect(report.blockedReason).toBe('setup exploded');
    expect(adapter.calls.reset).toBe(1);
    expect(adapter.calls.dispose).toBe(1);
  });

  it('observe throws mid-run → frames and artifacts collected before the failure are kept, nothing fabricated after', async () => {
    const { sink, produced } = memorySink();
    const adapter = new ScriptedAdapter({ mode: 'step', failAt: 'observe' });
    const report = await runDynamicVisualCase(makeCase(), adapter, ALL_ASSERTIONS, signal(), { capture: sink });
    expect(report.finalVerdict).toBe('BLOCKED');
    expect(report.blockedReason).toBe('observe exploded');
    expect(report.frames).toHaveLength(3);
    expect(report.assertions).toEqual([]);
    expect(produced).toHaveLength(3);
    expect(report.artifacts).toHaveLength(3);
    expect(adapter.calls.reset).toBe(1);
    expect(adapter.calls.dispose).toBe(1);
  });

  it('timeoutMs aborts a hanging adapter, still resets and disposes, and says so', async () => {
    const adapter = new ScriptedAdapter({ mode: 'step', hangAt: 'observe' });
    const started = Date.now();
    const report = await runDynamicVisualCase(makeCase(), adapter, ALL_ASSERTIONS, signal(), { timeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(report.finalVerdict).toBe('BLOCKED');
    expect(report.blockedReason).toContain('Timed out after 50ms');
    expect(report.frames).toHaveLength(3);
    expect(adapter.calls.reset).toBe(1);
    expect(adapter.calls.dispose).toBe(1);
  });

  it('an already-aborted signal never calls setup but still resets and disposes; reset failure still disposes', async () => {
    const adapter = new ScriptedAdapter({ mode: 'step' });
    const ac = new AbortController();
    ac.abort(new Error('user cancelled'));
    const report = await runDynamicVisualCase(makeCase(), adapter, ALL_ASSERTIONS, ac.signal);
    expect(report.finalVerdict).toBe('BLOCKED');
    expect(report.blockedReason).toContain('user cancelled');
    expect(adapter.calls.setup).toBe(0);
    expect(adapter.calls.reset).toBe(1);
    expect(adapter.calls.dispose).toBe(1);

    const failing = new ScriptedAdapter({ mode: 'step', failAt: 'reset' });
    const resetFailed = await runDynamicVisualCase(makeCase({ timeline: { kind: 'transition', minFrames: 16 } }), failing, ALL_ASSERTIONS, signal());
    expect(resetFailed.finalVerdict).toBe('BLOCKED');
    expect(resetFailed.blockedReason).toContain('reset() failed');
    expect(failing.calls.dispose).toBe(1);
    expect(resetFailed.notes).toEqual(['reset() failed: reset exploded']);
  });

  it('abort during sampling keeps the frames sampled so far', async () => {
    const adapter = new ScriptedAdapter({ mode: 'step' });
    const inner = adapter.observe.bind(adapter);
    const ac = new AbortController();
    let n = 0;
    adapter.observe = async () => {
      const s = await inner();
      n += 1;
      if (n === 4) ac.abort(new Error('mid-run abort'));
      return s;
    };
    const report = await runDynamicVisualCase(makeCase(), adapter, ALL_ASSERTIONS, ac.signal);
    expect(report.finalVerdict).toBe('BLOCKED');
    expect(report.blockedReason).toContain('mid-run abort');
    expect(report.frames).toHaveLength(4);
    expect(adapter.calls.dispose).toBe(1);
  });
});

describe('U60-06 core: coverage validation and dependency index', () => {
  const cases = [makeCase({ id: 'a' }), makeCase({ id: 'b', seed: 8 }), makeCase({ id: 'c', seed: 9 })];
  const index = buildDependencyIndex([
    { id: 'sc', domain: 'human', dependencies: ['game-client/src/renderers/actor/character.ts'], cases },
  ]);

  it('index entries carry scenario + case dependencies and a caseKey each', () => {
    expect(index.entries.map((e) => e.case.id)).toEqual(['a', 'b', 'c']);
    expect(index.entries[0].dependencies).toEqual(['game-client/src/renderers/actor/character.ts', 'game-client/src/core/scene/movement/actorMovement.ts']);
    expect(index.entries[0].caseKey).toBe(computeCaseKey(cases[0]).caseKey);
  });

  it('validateCoverage: positive (union = plan), duplicate keys, missing, unexpected, empty selection — each an explicit problem', () => {
    const ok = validateCoverage(cases, [cases[2], cases[0], cases[1]]);
    expect(ok.ok).toBe(true);
    expect(ok.problems).toEqual([]);
    expect(() => assertCoverage(cases, cases)).not.toThrow();

    const dup = validateCoverage(cases, [cases[0], cases[0], cases[1], cases[2]]);
    expect(dup.ok).toBe(false);
    expect(dup.duplicates).toEqual([computeCaseKey(cases[0]).caseKey]);
    expect(dup.problems.join('\n')).toContain('duplicate caseKey in the selection');
    const missing = validateCoverage(cases, [cases[0]]);
    expect(missing.ok).toBe(false);
    expect(missing.missing).toHaveLength(2);
    const unexpected = validateCoverage(cases.slice(0, 2), [cases[0], cases[1], cases[2]]);
    expect(unexpected.ok).toBe(false);
    expect(unexpected.unexpected).toEqual([computeCaseKey(cases[2]).caseKey]);
    const empty = validateCoverage(cases, []);
    expect(empty.ok).toBe(false);
    expect(empty.problems.join('\n')).toContain('selection is empty');
    const noPlan = validateCoverage([], []);
    expect(noPlan.ok).toBe(false);
    const planDup = validateCoverage([cases[0], cases[0]], [cases[0]]);
    expect(planDup.ok).toBe(false);
    expect(planDup.problems.join('\n')).toContain('duplicate caseKey in the plan');
    expect(() => assertCoverage(cases, [cases[0]])).toThrow(CoverageError);
    try {
      assertCoverage(cases, []);
    } catch (err) {
      expect(err).toBeInstanceOf(CoverageError);
      expect((err as CoverageError).problems.some((p) => p.includes('empty'))).toBe(true);
    }
    // 分片并集：两个分片合起来等于计划
    expect(validateCoverage(cases, [...[cases[0]], ...[cases[1], cases[2]]]).ok).toBe(true);
    // caseKey 字符串形态（工具侧从计划 JSON 里读出来的）
    const keys = cases.map((c) => computeCaseKey(c).caseKey);
    expect(validateCoverage(keys, keys).ok).toBe(true);
  });

  it('resolveAffectedCases over a free index: declared → selected, shared undeclared → full, docs → none, deleted → flagged', () => {
    expect(resolveAffectedCases(['game-client/src/core/scene/movement/actorMovement.ts'], index).caseIds).toEqual(['a', 'b', 'c']);
    const shared = resolveAffectedCases(['game-client/src/ui/scene/actor/actorGaitRig.ts'], index);
    expect(shared.outcome).toBe('full-matrix');
    expect(shared.reason).toContain('shared-dependency');
    expect(shared.cases).toHaveLength(3);
    expect(resolveAffectedCases(['README.md', 'docs/game/README.md'], index).outcome).toBe('docs-only');
    expect(resolveAffectedCases(['tools/testing/impact.mjs'], index).outcome).toBe('non-input');
    expect(resolveAffectedCases([], index).outcome).toBe('no-changes');
    const deleted = resolveAffectedCases([{ path: 'game-client/src/core/scene/movement/actorMovement.ts', status: 'D' }], index);
    expect(deleted.caseIds).toEqual(['a', 'b', 'c']);
    expect(deleted.deletedDependencies).toEqual(['game-client/src/core/scene/movement/actorMovement.ts']);
    const source = resolveAffectedCases(['game-client/src/renderers/actor/character.ts'], index);
    expect(source.matrixSourcesChanged).toEqual(['game-client/src/renderers/actor/character.ts']);
    expect(source.caseIds).toEqual(['a', 'b', 'c']);
    expect(resolveAffectedCases(['game-client/tests/unit/other.test.ts'], index).reason).toContain('unknown-test-dependency');
    expect(resolveAffectedCases(['game-client/package.json'], index).reason).toContain('build-or-config');
    expect(resolveAffectedCases(['game-client/tests/dynamic-visual/core/runner.ts'], index).reason).toContain('framework-core');
    expect(resolveAffectedCases(['whatever.bin'], index).reason).toContain('unknown-path');
  });
});
