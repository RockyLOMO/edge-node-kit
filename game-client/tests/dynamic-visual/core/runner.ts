import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createFixedClock, createSeededRng } from './clock.js';
import {
  MIN_CONTINUOUS_CYCLES,
  MIN_NON_CYCLE_FRAMES,
  computeCaseKey,
  requiredProbes as requiredProbesOf,
  resolveSampleMode as resolveSampleModeOf,
} from './registry.js';
import {
  VALID_SPACES,
  VISUAL_REVIEW_ASSERTION_ID,
  type ArtifactEntry,
  type AssertionFn,
  type AssertionContext,
  type AssertionResult,
  type CaptureSink,
  type CaseDef,
  type CaseRunReport,
  type FixedClock,
  type FrameSample,
  type Point,
  type ReviewRecord,
  type RunContext,
  type ScenarioAdapter,
  type Timeline,
  type Verdict,
} from './types.js';

/** runner 自己合成的那条「时间轴事件覆盖」结果：Timeline.events 缺任何一个 = FAIL，并点名缺的事件 */
export const RUNNER_EVENT_COVERAGE_ID = 'Runner_EventCoverage';

/** 审阅断言能拿到的额外上下文（协议 60.2.0 的 AssertionContext 之外、runner 知道而 adapter 不知道的事实） */
export interface ReviewAssertionContext extends AssertionContext {
  /** 这一趟的输入指纹；review.inputFingerprint 必须与之一致 */
  inputFingerprint?: string;
}

export type SampleMode = 'fixed-phase' | 'continuous';

/** 连续采样时 runner 填在每一帧上的时序：协议的三个字段 + 「与上一帧同一次渲染提交」的重复帧标记 */export interface RecordedFrameTiming {
  scheduledMs: number;
  actualMs: number;
  droppedBefore: number;
  duplicate: boolean;
}

export type RecordedFrameSample = Omit<FrameSample, 'timing'> & { timing?: RecordedFrameTiming };

/** 连续采样的帧时序汇总：掉帧 / 重复帧如实记录，不删帧、不补帧 */
export interface FrameTimingSummary {
  nominalFrameRate: 60 | 30;
  frameIntervalMs: number;
  scheduledFrames: number;
  recordedFrames: number;
  /** 所有帧的 droppedBefore 之和 */
  droppedFrameCount: number;
  /** droppedBefore > 0 的帧号 */
  droppedFrames: readonly number[];
  /** 与上一帧 renderSeq 相同的帧号 */
  duplicateFrames: readonly number[];
  /** 有效帧率 = 不同渲染提交数 / 实际时长（秒）；录像能力不足时低于 nominal，manifest 必须如实记录 */
  effectiveFrameRate?: number;
}

export interface RunCaseReport extends CaseRunReport {
  frames: readonly RecordedFrameSample[];
  frameTiming?: FrameTimingSummary;
}

export interface RunCaseOptions {
  review?: ReviewRecord;
  /** 没有画面通道时调用方已有的产物（先采集、后审阅的第二阶段）；有 capture 时以 sink 实际产出为准 */
  artifacts?: readonly ArtifactEntry[];
  /** 连续采样每一步的模拟毫秒数；不传 = 1000 / frameRate */
  stepDtMs?: number;
  /** 产物根目录：runner 用 <outRoot>/<caseHash> 并建好目录 */
  outRoot?: string;
  /** 直接给这一个 case 的产物目录（优先于 outRoot） */
  outDir?: string;
  /** 画面通道：有它时每个 FrameSample.artifactId 必须是它为这个 case 产出的 artifact id */
  capture?: CaptureSink;
  /** 这一趟的输入指纹：给了就要求 review.inputFingerprint 与之一致 */
  inputFingerprint?: string;
  /** 整个 case 的时限（毫秒）：超时 = 阻塞，仍 reset / dispose，保留已采证据 */
  timeoutMs?: number;
  /** 连续采样的帧数上限（防止 adapter 永远到不了周期数）；默认 18000 = 60fps 五分钟 */
  maxContinuousFrames?: number;
}

const DEFAULT_MAX_CONTINUOUS_FRAMES = 18_000;
const VALID_FRAME_RATES: readonly number[] = [60, 30];

// 采样模式规则、最少周期 / 采样数、探针需求都只有一份定义（registry.ts），runner 在这里转出给调用方
export {
  MIN_CONTINUOUS_CYCLES,
  MIN_NON_CYCLE_FRAMES,
  resolveSampleModeOf as resolveSampleMode,
  requiredProbesOf as requiredProbes,
};

export function isValidPoint(p: Point): boolean {
  return (
    Number.isFinite(p.x) &&
    Number.isFinite(p.y) &&
    (VALID_SPACES as readonly string[]).includes(p.space)
  );
}

export function validateFrameSample(sample: FrameSample, prev?: FrameSample): string | null {
  if (!Number.isInteger(sample.frame) || sample.frame < 0) {
    return `Invalid frame index: ${String(sample.frame)}`;
  }
  if (!Number.isFinite(sample.tMs) || sample.tMs < 0) {
    return `Invalid timestamp tMs: ${String(sample.tMs)}`;
  }
  if (sample.phase !== undefined && !Number.isFinite(sample.phase)) {
    return `Non-finite phase at frame ${sample.frame}`;
  }
  if (sample.cycle !== undefined && !Number.isFinite(sample.cycle)) {
    return `Non-finite cycle at frame ${sample.frame}`;
  }
  if (sample.renderSeq !== undefined && (!Number.isInteger(sample.renderSeq) || sample.renderSeq < 0)) {
    return `Invalid renderSeq at frame ${sample.frame}: ${String(sample.renderSeq)}`;
  }
  if (typeof sample.artifactId !== 'string') {
    return `Invalid artifactId at frame ${sample.frame}`;
  }
  if (!Array.isArray(sample.events)) {
    return `Invalid events at frame ${sample.frame}`;
  }
  if (sample.timing) {
    const { scheduledMs, actualMs, droppedBefore } = sample.timing;
    if (!Number.isFinite(scheduledMs) || !Number.isFinite(actualMs) || !Number.isInteger(droppedBefore) || droppedBefore < 0) {
      return `Invalid frame timing at frame ${sample.frame}`;
    }
  }
  if (prev) {
    if (sample.frame <= prev.frame) {
      return `Non-monotonic frame index: ${sample.frame} after ${prev.frame}`;
    }
    if (sample.tMs < prev.tMs) {
      return `Non-monotonic timestamp: ${sample.tMs}ms after ${prev.tMs}ms`;
    }
    // 相位允许回卷（0.99 → 0.01），累计周期只能前进
    if (sample.cycle !== undefined && prev.cycle !== undefined && sample.cycle < prev.cycle) {
      return `Cycle regressed from ${prev.cycle} to ${sample.cycle}`;
    }
  }
  if (sample.root && !isValidPoint(sample.root)) {
    return `Invalid root point at frame ${sample.frame}`;
  }
  for (const anchor of sample.anchors) {
    if (!isValidPoint(anchor.p)) {
      return `Invalid anchor "${anchor.id}" point at frame ${sample.frame}`;
    }
  }
  if (sample.trace) {
    for (const pt of sample.trace) {
      if (!isValidPoint(pt)) {
        return `Invalid trace point at frame ${sample.frame}`;
      }
    }
  }
  if (sample.plannedTrace) {
    for (const pt of sample.plannedTrace) {
      if (!isValidPoint(pt)) {
        return `Invalid plannedTrace point at frame ${sample.frame}`;
      }
    }
  }
  return null;
}

export function combineVerdicts(results: readonly AssertionResult[]): Verdict {
  if (results.length === 0) return 'BLOCKED';
  if (results.some((r) => r.verdict === 'FAIL')) return 'FAIL';
  if (results.some((r) => r.verdict === 'BLOCKED')) return 'BLOCKED';
  if (results.every((r) => r.verdict === 'NA')) return 'NA';
  return 'PASS';
}

/**
 * 能力预检：主体 / 动作 / 时间轴 / 朝向 / 探针，缺任何一项 = BLOCKED（在 setup 之前，不浪费采集）。
 * 朝向：case 要了朝向，adapter 必须在 supportedFacings 里声明它；一个朝向都不声明的 adapter 也不能跑有朝向的 case。
 */
export function checkCapabilities(testCase: CaseDef, adapter: ScenarioAdapter): string | null {
  const caps = adapter.capabilities;
  if (!caps.supportedKinds.includes(testCase.subject.kind)) {
    return `Adapter "${adapter.id}" does not support subject kind "${testCase.subject.kind}"`;
  }
  if (!caps.supportedActions.includes(testCase.actionId)) {
    return `Adapter "${adapter.id}" does not support action "${testCase.actionId}"`;
  }
  if (!caps.supportedTimelines.includes(testCase.timeline.kind)) {
    return `Adapter "${adapter.id}" does not support timeline "${testCase.timeline.kind}"`;
  }
  if (testCase.view.facing) {
    const facings = caps.supportedFacings ?? [];
    if (facings.length === 0) {
      return `Adapter "${adapter.id}" declares no supportedFacings; case requires facing "${testCase.view.facing}"`;
    }
    if (!facings.includes(testCase.view.facing)) {
      return `Adapter "${adapter.id}" does not support facing "${testCase.view.facing}"`;
    }
  }
  for (const assertionId of testCase.assertionIds) {
    for (const probe of requiredProbesOf(assertionId)) {
      if (!caps.probes.includes(probe)) {
        return `Adapter "${adapter.id}" does not declare probe "${probe}" required by assertion "${assertionId}"`;
      }
    }
  }
  return null;
}

export interface RunContextInit {
  signal: AbortSignal;
  /** 绝对路径；runner 已建好 */
  outDir: string;
  capture?: CaptureSink;
  clock?: FixedClock;
}

export interface RunContextBundle {
  ctx: RunContext;
  clock: FixedClock;
  notes: string[];
  /** sink 为这个 case 实际产出的每一件产物（帧、局部放大、录像、帧时序），按写入顺序 */
  artifacts: ArtifactEntry[];
}

/**
 * sink 自己记的产物清单（capture/frames.ts 的两种 sink 都有：BaseCaptureSink.artifacts）；协议的 CaptureSink 没要求这个属性，
 * 别的实现可能没有——没有就退回只记 saveFrame / endClip 返回的那一件。
 */
function artifactListOf(sink: CaptureSink): ArtifactEntry[] | null {
  const list = (sink as { artifacts?: unknown }).artifacts;
  return Array.isArray(list) ? (list as ArtifactEntry[]) : null;
}

/**
 * 组装交给 adapter 的 RunContext：固定时钟、由 seed 播种的随机数、记录备注的 note()、
 * 以及一层薄包装的画面通道——caller 的 sink 原样转发，只是把每一件产出记下来，之后用来核对 artifactId。
 *
 * 协议的 saveFrame / endClip 一次调用只返回一件产物，可 sink 在这一次调用里往往写出好几件：saveFrame 顺带落的局部放大
 * （frame-detail）、endClip 顺带落的 frame-timing JSON 都没有返回值。只记返回值的话这些文件在盘上、却不在
 * CaseRunReport.artifacts 里——manifest 的证据合同要求列出目录里的每一个文件，所以有清单的 sink 按它自己的清单转发
 * （写入顺序、整帧在前局部放大在后），每件产物只经一处登记，不会和返回值重复。
 */
export function buildRunContext(testCase: CaseDef, init: RunContextInit): RunContextBundle {
  const { caseKey, caseHash } = computeCaseKey(testCase);
  const clock = init.clock ?? createFixedClock();
  const notes: string[] = [];
  const artifacts: ArtifactEntry[] = [];
  let capture: CaptureSink | undefined;
  if (init.capture) {
    const sink = init.capture;
    const sinkArtifacts = artifactListOf(sink);
    // 同一个 sink 实例可能先后给几个 case 用（清单是它整个生命期的）：只转发这一次 setup 之后新增的条目
    let forwarded = sinkArtifacts?.length ?? 0;
    const collect = (returned: ArtifactEntry): ArtifactEntry => {
      if (sinkArtifacts) {
        for (; forwarded < sinkArtifacts.length; forwarded++) artifacts.push(sinkArtifacts[forwarded]!);
      } else {
        artifacts.push(returned);
      }
      return returned;
    };
    capture = {
      dpr: sink.dpr,
      saveFrame(req) {
        return collect(sink.saveFrame(req));
      },
      beginClip(clipId, meta) {
        sink.beginClip(clipId, meta);
      },
      endClip(clipId, clip) {
        return collect(sink.endClip(clipId, clip));
      },
    };
  }
  const ctx: RunContext = {
    caseKey,
    caseHash,
    outDir: init.outDir,
    clock,
    rng: createSeededRng(testCase.seed),
    ...(capture ? { capture } : {}),
    note(message) {
      notes.push(message);
    },
    signal: init.signal,
  };
  return { ctx, clock, notes, artifacts };
}

/** 决定产物目录：给了 outDir 用它；否则 <outRoot>/<caseHash>；都不给 = 系统临时目录下的 <caseHash>。总是建好并返回绝对路径 */
export function resolveOutDir(caseHash: string, options: Pick<RunCaseOptions, 'outRoot' | 'outDir'> = {}): string {
  const root = options.outDir ?? options.outRoot ?? resolve(tmpdir(), 'xiaowang-dynamic-visual');
  // 给了 outDir：root 就是 case 目录；给了 outRoot（或都没给）：case 目录是 <root>/<caseHash>
  const dir = options.outDir !== undefined ? resolve(root) : resolve(root, caseHash);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = (signal as { reason?: unknown }).reason;
  if (reason instanceof Error) return reason;
  return new Error(`Aborted${typeof reason === 'string' && reason ? `: ${reason}` : ''}`);
}

/** 把 caller 的 signal 和超时合成一个信号；stop() 必须在 finally 里调用，释放监听和计时器 */
function combineSignals(signal: AbortSignal, timeoutMs?: number): { signal: AbortSignal; stop(): void } {
  const ctrl = new AbortController();
  const relay = (): void => ctrl.abort(signal.reason);
  if (signal.aborted) relay();
  else signal.addEventListener('abort', relay, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => ctrl.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
  }
  return {
    signal: ctrl.signal,
    stop(): void {
      signal.removeEventListener('abort', relay);
      if (timer) clearTimeout(timer);
    },
  };
}

/** 一次 adapter 调用：已取消就不再调用；调用挂起时取消也能立刻返回；取消那一刻已经完成的调用结果仍然保留 */
async function callWithSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  const work = fn();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } catch (err) {
    if (signal.aborted) {
      // 取消发生时 adapter 的调用可能其实已经完成（比如截图刚落盘）：同一轮事件循环里完成的结果算采到的证据，不丢
      const outcome = await Promise.race([
        work.then(
          () => 'done' as const,
          () => 'failed' as const,
        ),
        new Promise<'pending'>((r) => setImmediate(() => r('pending'))),
      ]);
      if (outcome === 'done') return work;
    }
    throw err;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function samePhase(actual: number | undefined, target: number): boolean {
  if (actual === undefined) return false;
  if (Math.abs(actual - target) <= 1e-4) return true;
  // 接缝帧 phase 1 与下一周期的 0 是同一个语义相位
  return target === 1 && Math.abs(actual) <= 1e-4;
}

function frameRateOf(timeline: Timeline): number | string {
  const rate = timeline.frameRate ?? 60;
  if (!VALID_FRAME_RATES.includes(rate)) {
    return `Timeline.frameRate must be 60 or 30 (recorded honestly when the machine can only do 30), got ${String(timeline.frameRate)}`;
  }
  return rate;
}

export async function runDynamicVisualCase(
  testCase: CaseDef,
  adapter: ScenarioAdapter,
  assertions: ReadonlyMap<string, AssertionFn> | Record<string, AssertionFn>,
  signal: AbortSignal,
  options: RunCaseOptions = {},
): Promise<RunCaseReport> {
  const startTime = Date.now();
  const { caseKey, caseHash } = computeCaseKey(testCase);
  const assertionMap = assertions instanceof Map ? assertions : new Map(Object.entries(assertions));

  const base = {
    caseKey,
    caseHash,
    caseDef: testCase,
    adapterId: adapter.id,
    adapterVersion: adapter.version,
    review: options.review,
  };
  const finish = (report: Omit<RunCaseReport, keyof typeof base | 'durationMs'>): RunCaseReport => ({
    ...base,
    ...report,
    durationMs: Date.now() - startTime,
  });

  // ---- 能力预检：不满足就不碰 adapter，也就不需要 reset / dispose ----
  const capabilityBlock = checkCapabilities(testCase, adapter);
  if (capabilityBlock) {
    return finish({
      frames: [],
      assertions: [],
      artifacts: options.artifacts ?? [],
      autoVerdict: 'BLOCKED',
      finalVerdict: 'BLOCKED',
      blockedReason: capabilityBlock,
      sampleMode: testCase.timeline.sampleMode,
    });
  }
  const modeResult = resolveSampleModeOf(testCase.timeline, adapter);
  if ('error' in modeResult) {
    return finish({
      frames: [],
      assertions: [],
      artifacts: options.artifacts ?? [],
      autoVerdict: 'BLOCKED',
      finalVerdict: 'BLOCKED',
      blockedReason: modeResult.error,
      sampleMode: testCase.timeline.sampleMode,
    });
  }
  const sampleMode = modeResult.mode;

  const outDir = resolveOutDir(caseHash, options);
  const combined = combineSignals(signal, options.timeoutMs);
  const runSignal = combined.signal;
  const bundle = buildRunContext(testCase, { signal: runSignal, outDir, capture: options.capture, clock: createFixedClock() });
  const { ctx, clock, notes, artifacts } = bundle;

  const samples: RecordedFrameSample[] = [];
  let blockedReason: string | undefined;
  let frameTiming: FrameTimingSummary | undefined;
  let samplingComplete = false;

  try {
    if (runSignal.aborted) throw abortError(runSignal);
    await callWithSignal(runSignal, () => adapter.setup(testCase, runSignal, ctx));
    await callWithSignal(runSignal, () => adapter.start(testCase.actionId));

    const timeline = testCase.timeline;
    if (sampleMode === 'fixed-phase') {
      const phases = timeline.phases ?? 32;
      if (!Number.isInteger(phases) || phases < 1) {
        throw new Error(`Timeline.phases must be a positive integer, got ${String(timeline.phases)}`);
      }
      // 接缝帧只对循环有意义：cycle 默认带，其它时间轴默认不带
      const includeSeam = timeline.kind === 'cycle' ? timeline.seamCheck !== false : timeline.seamCheck === true;
      const targets: number[] = [];
      for (let i = 0; i < phases; i++) targets.push(i / phases);
      if (includeSeam) targets.push(1);
      const seek = (phase: number): Promise<void> => adapter.seek!(phase);
      for (let i = 0; i < targets.length; i++) {
        const phase = targets[i];
        await callWithSignal(runSignal, () => seek(phase));
        const sample = await callWithSignal(runSignal, () => adapter.observe());
        const err = validateFrameSample(sample, samples[samples.length - 1]);
        if (err) {
          blockedReason = err;
          break;
        }
        if (!samePhase(sample.phase, phase)) {
          blockedReason = `Missing or mismatched phase: expected ${phase}, got ${String(sample.phase)}`;
          break;
        }
        if (sample.renderSeq !== undefined && samples.some((s) => s.renderSeq === sample.renderSeq)) {
          blockedReason = `Phases ${samples.find((s) => s.renderSeq === sample.renderSeq)!.phase} and ${phase} share render commit ${sample.renderSeq}: every phase must be its own render`;
          break;
        }
        // 固定相位帧不带帧时序：它不是连续状态，报告里不能被当成连续帧读
        const { timing: _notContinuous, ...fixedPhaseSample } = sample;
        samples.push(fixedPhaseSample);
      }
      const expectedCount = targets.length;
      if (!blockedReason && samples.length < expectedCount) {
        blockedReason = `Missing cycle phases: got ${samples.length}, expected ${expectedCount}`;
      }
    } else {
      const rate = frameRateOf(timeline);
      if (typeof rate === 'string') throw new Error(rate);
      const frameRate = rate as 60 | 30;
      const interval = 1000 / frameRate;
      const stepMs = options.stepDtMs ?? interval;
      if (!Number.isFinite(stepMs) || stepMs <= 0) throw new Error(`stepDtMs must be positive, got ${String(options.stepDtMs)}`);
      const step = (dtMs: number): Promise<void> => adapter.step!(dtMs);
      const maxFrames = options.maxContinuousFrames ?? DEFAULT_MAX_CONTINUOUS_FRAMES;

      let targetFrames: number | undefined;
      let requiredCycles: number | undefined;
      if (timeline.kind === 'cycle') {
        requiredCycles = timeline.cycles ?? MIN_CONTINUOUS_CYCLES;
        if (!Number.isInteger(requiredCycles) || requiredCycles < MIN_CONTINUOUS_CYCLES) {
          throw new Error(`Continuous cycle needs at least ${MIN_CONTINUOUS_CYCLES} complete cycles, Timeline.cycles asks for ${String(timeline.cycles)}`);
        }
      } else {
        const fromDuration = timeline.durationMs ? Math.ceil(timeline.durationMs / stepMs) + 1 : 0;
        targetFrames = Math.max(timeline.minFrames, MIN_NON_CYCLE_FRAMES, fromDuration);
        if (!Number.isInteger(targetFrames) || targetFrames > maxFrames) {
          throw new Error(`Continuous timeline needs ${targetFrames} frames, above the cap of ${maxFrames}`);
        }
      }

      let droppedFrameCount = 0;
      const droppedFrames: number[] = [];
      const duplicateFrames: number[] = [];
      let firstActual: number | undefined;
      let prevSlots = 0;
      for (let i = 0; i < maxFrames; i++) {
        if (targetFrames !== undefined && i >= targetFrames) break;
        if (i > 0) {
          clock.advance(stepMs);
          await callWithSignal(runSignal, () => step(stepMs));
        }
        const raw = await callWithSignal(runSignal, () => adapter.observe());
        const err = validateFrameSample(raw, samples[samples.length - 1]);
        if (err) {
          blockedReason = err;
          break;
        }
        // 连续模式的时间戳必须来自这一趟的固定时钟：adapter 自己按帧号乘出来的时间轴不允许冒充
        if (Math.abs(raw.tMs - clock.tMs) > 1e-6) {
          blockedReason = `Frame ${raw.frame} timestamp ${raw.tMs}ms does not come from the run clock (${clock.tMs}ms): use ctx.clock.tMs`;
          break;
        }
        const prev = samples[samples.length - 1];
        if (prev && prev.phase !== undefined && raw.phase !== undefined && raw.phase < prev.phase - 1e-9) {
          if (raw.cycle === undefined || prev.cycle === undefined || raw.cycle <= prev.cycle) {
            blockedReason = `Phase wrapped at frame ${raw.frame} but the cumulative cycle did not advance (${String(prev.cycle)} → ${String(raw.cycle)})`;
            break;
          }
        }
        // 到达时刻由 adapter 报（浏览器里的录制时钟）；没报 = 理想到达。计划时刻和掉帧数由 runner 按标称帧率算，
        // adapter 给的 scheduledMs / droppedBefore 不采信——排计划表的是 runner，不是被测对象
        const actualMs = raw.timing?.actualMs ?? raw.tMs;
        if (firstActual === undefined) firstActual = actualMs;
        const slots = Math.floor((actualMs - firstActual) / interval + 1e-9);
        const droppedBefore = Math.max(0, slots - prevSlots - 1);
        prevSlots = Math.max(prevSlots, slots);
        const duplicate =
          prev !== undefined &&
          ((raw.renderSeq !== undefined && prev.renderSeq === raw.renderSeq) ||
            (raw.timing !== undefined && prev.timing !== undefined && prev.timing.actualMs === raw.timing.actualMs));
        if (droppedBefore > 0) {
          droppedFrames.push(raw.frame);
          droppedFrameCount += droppedBefore;
        }
        if (duplicate) duplicateFrames.push(raw.frame);
        const sample: RecordedFrameSample = {
          ...raw,
          timing: { scheduledMs: i * interval, actualMs, droppedBefore, duplicate },
        };
        samples.push(sample);
        if (requiredCycles !== undefined) {
          if (raw.cycle === undefined) {
            blockedReason = `Continuous cycle sample at frame ${raw.frame} has no cumulative cycle: cycles cannot be counted`;
            break;
          }
          if (raw.cycle >= requiredCycles) break;
        }
      }
      if (!blockedReason) {
        if (requiredCycles !== undefined && samples.length > 0) {
          const reached = (samples[samples.length - 1].cycle ?? -1) >= requiredCycles;
          if (!reached) {
            blockedReason = `Only ${String(samples[samples.length - 1].cycle ?? 0)} of ${requiredCycles} complete cycles observed within ${maxFrames} frames`;
          }
        } else if (targetFrames !== undefined && samples.length < targetFrames) {
          blockedReason = `Insufficient frames: got ${samples.length}, required ${targetFrames}`;
        }
      }
      if (samples.length > 0) {
        const distinctCommits = new Set(samples.map((s) => s.renderSeq ?? s.frame)).size;
        const lastActual = samples[samples.length - 1].timing!.actualMs;
        const spanSec = (lastActual - samples[0].timing!.actualMs) / 1000;
        frameTiming = {
          nominalFrameRate: frameRate,
          frameIntervalMs: interval,
          scheduledFrames: samples.length,
          recordedFrames: samples.length,
          droppedFrameCount,
          droppedFrames,
          duplicateFrames,
          ...(spanSec > 0 ? { effectiveFrameRate: Number((distinctCommits / spanSec).toFixed(2)) } : {}),
        };
      }
    }
    samplingComplete = !blockedReason;
  } catch (err) {
    blockedReason = err instanceof Error ? err.message : String(err);
  } finally {
    combined.stop();
    // 任何路径（取消、超时、异常）都释放资源；reset 失败也照样 dispose，错误记下来
    try {
      await adapter.reset();
    } catch (err) {
      notes.push(`reset() failed: ${err instanceof Error ? err.message : String(err)}`);
      blockedReason ??= `reset() failed: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      try {
        await adapter.dispose();
      } catch (err) {
        notes.push(`dispose() failed: ${err instanceof Error ? err.message : String(err)}`);
        blockedReason ??= `dispose() failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  const produced = options.capture ? artifacts : (options.artifacts ?? []);
  if (samplingComplete && options.capture) {
    const byId = new Map(produced.map((a) => [a.id, a] as const));
    for (const sample of samples) {
      const entry = byId.get(sample.artifactId);
      if (!entry || (entry.kind !== 'frame' && entry.kind !== 'frame-detail')) {
        blockedReason = `Frame ${sample.frame} artifactId "${sample.artifactId}" is not a frame the capture sink produced for this case`;
        break;
      }
      if ((entry.frame !== undefined && entry.frame !== sample.frame) || (entry.tMs !== undefined && entry.tMs !== sample.tMs)) {
        blockedReason = `Frame ${sample.frame} artifactId "${sample.artifactId}" belongs to frame ${String(entry.frame)} @ ${String(entry.tMs)}ms: geometry and image are not the same render`;
        break;
      }
    }
  }

  if (!samplingComplete) {
    return finish({
      frames: samples,
      assertions: [],
      artifacts: produced,
      autoVerdict: 'BLOCKED',
      finalVerdict: 'BLOCKED',
      blockedReason,
      sampleMode,
      notes: notes.length > 0 ? notes : undefined,
      ...(frameTiming ? { frameTiming } : {}),
    });
  }

  // ---- 采样完整：runner 自己的事件覆盖检查 + 场景声明的断言 ----
  const results: AssertionResult[] = [];
  const requiredEvents = testCase.timeline.events ?? [];
  const observed = new Set(samples.flatMap((s) => s.events));
  const missing = requiredEvents.filter((e) => !observed.has(e));
  if (requiredEvents.length > 0) {
    results.push(
      missing.length > 0
        ? {
            id: RUNNER_EVENT_COVERAGE_ID,
            verdict: 'FAIL',
            metric: 'missing_events',
            actual: missing.length,
            limit: 0,
            unit: 'events',
            frameIds: [],
            reason: `Missing required timeline events: ${missing.map((e) => `"${e}"`).join(', ')}`,
          }
        : {
            id: RUNNER_EVENT_COVERAGE_ID,
            verdict: 'PASS',
            metric: 'missing_events',
            actual: 0,
            limit: 0,
            unit: 'events',
            frameIds: [],
          },
    );
  }
  const actx: ReviewAssertionContext = {
    testCase,
    samples,
    review: options.review,
    artifacts: produced,
    ...(options.inputFingerprint !== undefined ? { inputFingerprint: options.inputFingerprint } : {}),
  };
  for (const assertionId of testCase.assertionIds) {
    const fn = assertionMap.get(assertionId);
    if (!fn) {
      results.push({ id: assertionId, verdict: 'BLOCKED', frameIds: [], reason: `Unregistered assertion "${assertionId}"` });
      continue;
    }
    try {
      results.push(fn(actx));
    } catch (err) {
      // 断言自己抛异常 = 工具问题，记成 BLOCKED，不让一个检测器拖垮整份报告
      results.push({
        id: assertionId,
        verdict: 'BLOCKED',
        frameIds: [],
        reason: `Assertion threw: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // ---- 结论：自动层没有任何检测 = BLOCKED；没有 D12 的 PASS 永远不是 PASS。blockedReason 保留最早的阻塞原因 ----
  const automatic = results.filter((r) => r.id !== VISUAL_REVIEW_ASSERTION_ID);
  const autoVerdict = automatic.length === 0 ? 'BLOCKED' : combineVerdicts(automatic);
  const reviewResult = results.find((r) => r.id === VISUAL_REVIEW_ASSERTION_ID);
  let finalVerdict: Verdict;
  let reason = blockedReason;
  if (results.some((r) => r.verdict === 'FAIL')) {
    finalVerdict = 'FAIL';
  } else if (!reviewResult) {
    finalVerdict = 'BLOCKED';
    reason ??= 'visual review pending: the case does not require the visual review assertion';
  } else if (reviewResult.verdict !== 'PASS') {
    finalVerdict = 'BLOCKED';
    reason ??= `visual review pending: ${reviewResult.reason ?? reviewResult.verdict}`;
  } else if (autoVerdict === 'BLOCKED') {
    finalVerdict = 'BLOCKED';
    reason ??=
      automatic.find((r) => r.verdict === 'BLOCKED')?.reason ?? 'no automatic assertion ran: nothing was measured';
  } else if (reason) {
    finalVerdict = 'BLOCKED';
  } else {
    finalVerdict = combineVerdicts(results);
  }

  return finish({
    frames: samples,
    assertions: results,
    artifacts: produced,
    autoVerdict,
    finalVerdict,
    ...(reason ? { blockedReason: reason } : {}),
    sampleMode,
    notes: notes.length > 0 ? notes : undefined,
    ...(frameTiming ? { frameTiming } : {}),
  });
}
