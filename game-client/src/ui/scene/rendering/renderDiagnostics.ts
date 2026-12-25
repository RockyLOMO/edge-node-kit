/**
 * 公共 SVG 世界渲染诊断与性能统计入口（Doc 39 §4.3 / M1 · 61 号 V1 扩展）。
 *
 * 设计约束：
 * - 生产环境默认关闭采样（enabled === false），热路径只做 O(1) 布尔判断；
 * - 精简窗口 240 有效帧；详细窗口 2048 帧（≈10s）；录制窗口最多 16384 帧（30/60s，超限标 truncated）；
 * - 明确区分真实 rAF 帧间隔（rawIntervalMs）与钳制后的模拟步长（simulationDtMs）；
 * - 保留既有 snapshot() / reset() / enable() / disable() / setBusRuntime() 100% 向后兼容；
 * - fastSnapshot() 绝不遍历 DOM；DOM/SVG 节点慢指标每 2 秒最多扫一次；
 * - 可选 longtask / long-animation-frame observer 仅在启用且浏览器支持时挂载，关闭立即断开；
 * - 不记录任何真实用户名、消息、存档、IP 或 token。
 */
import { SceneScope, type FrameTimingInfo } from '../../scope';

export const DIAGNOSTICS_SCHEMA_VERSION = 2;
export const COMPACT_MAX_SAMPLES = 240;
export const DETAIL_MAX_SAMPLES = 2048;
export const RECORDING_MAX_SAMPLES = 16384;
const POINTER_SAMPLE_LIMIT = 8192;
export const SLOW_FRAME_HISTORY_MAX = 20;
export const EVENT_RING_MAX = 128;
export const DOM_SCAN_THROTTLE_MS = 2000;
export const TARGET_60HZ_PERIOD_MS = 1000 / 60;

export const PERF_SPAN_IDS = [
  'camera',
  'simulation',
  'player.move',
  'pet.move',
  'animal.behavior',
  'npc.sim',
  'npc.route',
  'npc.render',
  'collision',
  'bus',
  'footprint',
  'actor.art',
  'actor.pose',
  'commit',
  'render.queue',
  'render.cull',
  'render.sort',
  'render.flush',
  'weather',
  'lighting',
  'hud',
  'mount',
  'lifecycle',
] as const;

export type PerfSpanId = (typeof PERF_SPAN_IDS)[number] | (string & {});

export type PerfEventKind =
  | 'scene.enter'
  | 'scene.first_commit'
  | 'scene.interactive'
  | 'scene.exit'
  | 'input'
  | 'camera.zone'
  | 'route'
  | 'outfit.change'
  | 'shop.state'
  | 'resource.dispose'
  | 'pause'
  | 'resume'
  | 'slow_frame';

export interface PercentileStats {
  readonly count: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
  readonly avg: number;
}

export interface SlowFrameBuckets {
  readonly over1_5x: number;
  readonly over50ms: number;
  readonly over100ms: number;
  readonly over250ms: number;
  readonly scriptOver8ms: number;
  readonly flushOver8ms: number;
  readonly estimatedMissedPeriods: number;
}

export interface FrameRecord {
  readonly frameId: number;
  readonly timestampMs: number;
  readonly rawIntervalMs: number;
  readonly simulationDtMs: number;
  readonly scriptMs: number;
  readonly commitMs: number;
  readonly flushMs: number;
}

export interface PerfSpanStats {
  readonly id: string;
  readonly count: number;
  readonly totalInclusiveMs: number;
  readonly totalExclusiveMs: number;
  readonly avgInclusiveMs: number;
  readonly avgExclusiveMs: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly p99: number | null;
  readonly max: number | null;
  readonly topSlowFrames: readonly { readonly frameId: number; readonly durationMs: number }[];
}

export interface PerfEventRecord {
  readonly kind: PerfEventKind;
  readonly atMs: number;
  readonly durationMs?: number;
  readonly count?: number;
  readonly tag?: string;
}

export interface LongTaskRecord {
  readonly entryType: 'longtask' | 'long-animation-frame';
  readonly startTimeMs: number;
  readonly durationMs: number;
}

export interface SceneRenderStatsSnapshot {
  readonly schemaVersion?: number;
  readonly sceneId: string;
  readonly sessionId: string;
  readonly enabled: boolean;
  readonly flushDurationMs: PercentileStats;
  /** 43 号 §7：每帧脚本总耗时（世界模拟 + 相机 + 提交），不含浏览器的样式 / 布局 / 绘制 */
  readonly scriptDurationMs: PercentileStats;
  /** 61 号：真实 raw FPS（1000*N/sum(raw)），无样本为 null */
  readonly avgFps: number | null;
  /** 61 号：1% Low FPS（样本 <100 时为 null） */
  readonly low1Fps: number | null;
  readonly rawFrameIntervalMs: PercentileStats;
  readonly pointerToCommitMs?: PercentileStats;
  /** Event timestamp to the point the indoor input handler accepts the sample (includes browser delivery). */
  readonly pointerDeliveryMs?: PercentileStats;
  /** Accepted sample to the end of the next world view commit, including any wait for the frame. */
  readonly pointerHandlerToCommitMs?: PercentileStats;
  readonly pointerEvents?: Readonly<Record<string, number>>;
  readonly pointerHits?: Readonly<Record<string, number>>;
  readonly pointerCommits?: number;
  readonly slowFrames: SlowFrameBuckets;
  readonly invalidTimestampCount: number;
  readonly boundaryFrameCount: number;
  readonly sampleTruncated: boolean;
  readonly diagnosticOnly: boolean;
  readonly longFrameCount: number;
  readonly fullRebuildCount: number;
  readonly subtreeRebuildCount: number;
  readonly attrWriteCount: number;
  readonly attrSkipCount: number;
  readonly dirtyEntityFlushCount: number;
  readonly sortMoveCount: number;
  readonly sortSkipCount: number;
  readonly visibleEntityCount: number;
  readonly totalEntityCount: number;
  readonly culledEntityCount: number;
  readonly cullCandidateCount: number;
  readonly cullOnScreenCount: number;
  readonly indexedStaticCount: number;
  readonly indexedDynamicCount: number;
  readonly indexedCellCount: number;
  readonly domNodeCount: number;
  readonly svgElementCount: number;
  readonly activeWorldRafCount: number;
  readonly activeScopeCount: number;
  readonly cacheEntries: number;
  readonly cacheEstimatedBytes: number;
  readonly resourcesCreated: number;
  readonly resourcesDisposed: number;
  readonly jsHeapUsedBytes: number | null;
  readonly metrics: Readonly<Record<string, number>>;
  readonly spans?: readonly PerfSpanStats[];
  readonly events?: readonly PerfEventRecord[];
  readonly topSlowFrames?: readonly FrameRecord[];
  readonly longTaskSupported?: boolean;
  readonly longTaskCount?: number;
}

export interface GlobalRenderDebugSnapshot {
  readonly schemaVersion?: number;
  readonly enabled: boolean;
  readonly activeWorldRafCount: number;
  readonly activeScopeCount: number;
  readonly totalResourcesCreated: number;
  readonly totalResourcesDisposed: number;
  readonly cacheEntries: number;
  readonly cacheEstimatedBytes: number;
  readonly scenes: readonly SceneRenderStatsSnapshot[];
  readonly metrics: Readonly<Record<string, number>>;
}

/** 计算 nearest-rank 分位数（ceil(p * N) - 1），空样本返回零或 null */
export function computeNearestRankPercentiles(values: readonly number[]): PercentileStats {
  const valid: number[] = [];
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      valid.push(v);
      sum += v;
    }
  }
  const n = valid.length;
  if (n === 0) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, avg: 0 };
  valid.sort((a, b) => a - b);
  const rank = (p: number) => valid[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))];
  return {
    count: n,
    p50: Number(rank(0.5).toFixed(2)),
    p95: Number(rank(0.95).toFixed(2)),
    p99: Number(rank(0.99).toFixed(2)),
    max: Number(valid[n - 1].toFixed(2)),
    avg: Number((sum / n).toFixed(2)),
  };
}

export function computeAvgFps(rawIntervals: readonly number[]): number | null {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < rawIntervals.length; i++) {
    const v = rawIntervals[i];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      sum += v;
      n += 1;
    }
  }
  if (n === 0 || sum <= 0) return null;
  return Number(((1000 * n) / sum).toFixed(1));
}

export function computeLow1Fps(rawIntervals: readonly number[]): number | null {
  const valid: number[] = [];
  for (let i = 0; i < rawIntervals.length; i++) {
    const v = rawIntervals[i];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) valid.push(v);
  }
  if (valid.length < 100) return null;
  valid.sort((a, b) => a - b);
  const k = Math.max(1, Math.ceil(valid.length * 0.01));
  let sum = 0;
  for (let i = valid.length - k; i < valid.length; i++) sum += valid[i];
  const mean = sum / k;
  return mean > 0 ? Number((1000 / mean).toFixed(1)) : null;
}

class BoundedRing<T = number> {
  private readonly buf: T[] = [];
  private cursor = 0;
  private filled = false;
  truncated = false;

  constructor(private readonly maxSize: number) {}

  get length(): number {
    return this.filled ? this.maxSize : this.buf.length;
  }

  push(val: T): void {
    if (this.buf.length < this.maxSize) {
      this.buf.push(val);
    } else {
      this.buf[this.cursor] = val;
      this.cursor = (this.cursor + 1) % this.maxSize;
      this.filled = true;
      this.truncated = true;
    }
  }

  clear(): void {
    this.buf.length = 0;
    this.cursor = 0;
    this.filled = false;
    this.truncated = false;
  }

  values(): T[] {
    if (!this.filled) return this.buf.slice();
    return this.buf.slice(this.cursor).concat(this.buf.slice(0, this.cursor));
  }
}

interface SpanAccumulator {
  count: number;
  totalInclusiveMs: number;
  totalExclusiveMs: number;
  samples: BoundedRing<number>;
  topSlow: { frameId: number; durationMs: number }[];
}

interface ActiveSpanFrame {
  readonly id: string;
  readonly startedAt: number;
  childInclusiveMs: number;
}

export class SceneRenderStatsCollector {
  private isolationAtReset = isolationVersion();
  readonly rawFrameIntervals = new BoundedRing<number>(DETAIL_MAX_SAMPLES);
  readonly flushDurations = new BoundedRing<number>(COMPACT_MAX_SAMPLES);
  readonly scriptDurations = new BoundedRing<number>(COMPACT_MAX_SAMPLES);
  readonly commitDurations = new BoundedRing<number>(COMPACT_MAX_SAMPLES);
  readonly events = new BoundedRing<PerfEventRecord>(EVENT_RING_MAX);
  private readonly topSlowFramesBuf: FrameRecord[] = [];
  private readonly spanStats = new Map<string, SpanAccumulator>();
  private readonly spanStack: ActiveSpanFrame[] = [];
  private frameSeq = 0;
  private targetPeriodMs = TARGET_60HZ_PERIOD_MS;

  longFrameCount = 0;
  over1_5xCount = 0;
  over50msCount = 0;
  over100msCount = 0;
  over250msCount = 0;
  scriptOver8msCount = 0;
  flushOver8msCount = 0;
  estimatedMissedPeriods = 0;
  invalidTimestampCount = 0;
  boundaryFrameCount = 0;

  fullRebuildCount = 0;
  subtreeRebuildCount = 0;
  attrWriteCount = 0;
  attrSkipCount = 0;
  dirtyEntityFlushCount = 0;
  sortMoveCount = 0;
  sortSkipCount = 0;
  visibleEntityCount = 0;
  totalEntityCount = 0;
  culledEntityCount = 0;
  cullCandidateCount = 0;
  cullOnScreenCount = 0;
  indexedStaticCount = 0;
  indexedDynamicCount = 0;
  indexedCellCount = 0;
  resourcesCreated = 0;
  resourcesDisposed = 0;

  private readonly metrics: Record<string, number> = {};
  private pointerTiming?: {
    pending: { timeStamp: number; handledAt: number }[];
    samples: BoundedRing<number>;
    delivery: BoundedRing<number>;
    handlerToCommit: BoundedRing<number>;
    counts: Record<string, number>;
    hits: Record<string, number>;
    commits: number;
  };
  private rootElProvider: (() => Element | null) | null = null;
  private lastDomScanAt = -Infinity;
  private cachedDomNodeCount = 0;
  private cachedSvgElementCount = 0;
  private recordingSpans: Map<string, SpanAccumulator> | null = null;
  private recordingListener: ((rec: FrameRecord) => void) | null = null;

  constructor(
    readonly sceneId: string,
    readonly sessionId: string,
  ) {}

  setRootProvider(fn: (() => Element | null) | null): void {
    this.rootElProvider = fn;
    this.lastDomScanAt = -Infinity;
  }

  setTargetPeriodMs(periodMs: number): void {
    if (Number.isFinite(periodMs) && periodMs > 0) this.targetPeriodMs = periodMs;
  }

  setRecordingListener(fn: ((rec: FrameRecord) => void) | null): void {
    this.recordingListener = fn;
    this.recordingSpans = fn ? new Map() : null;
  }

  get currentFrameId(): number {
    return this.frameSeq;
  }

  /** 开始一个命名 span（嵌套时自动扣除子 span 耗时得到 exclusive） */
  beginSpan(id: PerfSpanId): number {
    if (!diagnosticsState.enabled) return 0;
    const now = performance.now();
    this.spanStack.push({ id, startedAt: now, childInclusiveMs: 0 });
    return now;
  }

  /** 结束最近的命名 span；即使异常 throw 也必须通过 finally 调用确保栈平衡 */
  endSpan(id: PerfSpanId): number {
    if (!diagnosticsState.enabled || this.spanStack.length === 0) return 0;
    const now = performance.now();
    let idx = this.spanStack.length - 1;
    while (idx >= 0 && this.spanStack[idx].id !== id) idx -= 1;
    if (idx < 0) return 0;
    const frame = this.spanStack[idx];
    this.spanStack.length = idx;
    const inclusive = Math.max(0, now - frame.startedAt);
    const exclusive = Math.max(0, inclusive - frame.childInclusiveMs);
    if (this.spanStack.length > 0) {
      this.spanStack[this.spanStack.length - 1].childInclusiveMs += inclusive;
    }
    this.recordSpanSample(id, inclusive, exclusive);
    return inclusive;
  }

  /** 安全包裹同步函数执行并统计命名 span（异常 throw 时保证闭合） */
  measureSpan<T>(id: PerfSpanId, fn: () => T): T {
    if (!diagnosticsState.enabled) return fn();
    this.beginSpan(id);
    try {
      return fn();
    } finally {
      this.endSpan(id);
    }
  }

  private recordSpanSample(id: string, inclusive: number, exclusive: number): void {
    this.accumulateSpan(this.spanStats, id, inclusive, exclusive);
    if (this.recordingSpans) this.accumulateSpan(this.recordingSpans, id, inclusive, exclusive);
  }

  private accumulateSpan(stats: Map<string, SpanAccumulator>, id: string, inclusive: number, exclusive: number): void {
    let acc = stats.get(id);
    if (!acc) {
      acc = {
        count: 0,
        totalInclusiveMs: 0,
        totalExclusiveMs: 0,
        samples: new BoundedRing<number>(COMPACT_MAX_SAMPLES),
        topSlow: [],
      };
      stats.set(id, acc);
    }
    acc.count += 1;
    acc.totalInclusiveMs += inclusive;
    acc.totalExclusiveMs += exclusive;
    acc.samples.push(inclusive);
    if (acc.topSlow.length < 5 || inclusive > acc.topSlow[acc.topSlow.length - 1].durationMs) {
      acc.topSlow.push({ frameId: this.frameSeq, durationMs: Number(inclusive.toFixed(2)) });
      acc.topSlow.sort((a, b) => b.durationMs - a.durationMs);
      if (acc.topSlow.length > 5) acc.topSlow.length = 5;
    }
  }

  recordEvent(kind: PerfEventKind, info?: { durationMs?: number; count?: number; tag?: string }): void {
    if (!diagnosticsState.enabled) return;
    this.events.push({
      kind,
      atMs: Number(performance.now().toFixed(2)),
      ...(info?.durationMs !== undefined ? { durationMs: Number(info.durationMs.toFixed(2)) } : {}),
      ...(info?.count !== undefined ? { count: info.count } : {}),
      ...(info?.tag ? { tag: info.tag } : {}),
    });
  }

  /** Capture timing, claim and surface category. Never record positions, identifiers or payloads. */
  recordPointer(timeStamp: number, claim: string, hit: string): void {
    if (!diagnosticsState.enabled || !Number.isFinite(timeStamp)) return;
    const timing = this.pointerTiming ??= {
      pending: [], counts: {}, hits: {}, commits: 0,
      samples: new BoundedRing<number>(POINTER_SAMPLE_LIMIT),
      delivery: new BoundedRing<number>(POINTER_SAMPLE_LIMIT),
      handlerToCommit: new BoundedRing<number>(POINTER_SAMPLE_LIMIT),
    };
    timing.counts[claim] = (timing.counts[claim] ?? 0) + 1;
    timing.hits[hit] = (timing.hits[hit] ?? 0) + 1;
    if (timing.pending.length < POINTER_SAMPLE_LIMIT) timing.pending.push({ timeStamp, handledAt: performance.now() });
  }

  discardPointerSamples(): void {
    if (this.pointerTiming) this.pointerTiming.pending.length = 0;
  }

  clearPointerTiming(): void {
    this.pointerTiming = undefined;
  }

  /** 61 号：分离 rawIntervalMs 与 simulationDtMs，排除首帧/暂停恢复边界 */
  recordFrameTimed(timing: FrameTimingInfo, scriptMs: number, commitMs: number, flushMs: number): void {
    if (!diagnosticsState.enabled) return;
    const input = this.pointerTiming;
    if (input?.pending.length) {
      if (timing.boundary === null) {
        const end = performance.now();
        input.commits++;
        for (const { timeStamp, handledAt } of input.pending) {
          if (timeStamp <= end) input.samples.push(end - timeStamp);
          if (timeStamp <= handledAt && handledAt <= end) {
            input.delivery.push(handledAt - timeStamp);
            input.handlerToCommit.push(end - handledAt);
          }
        }
      }
      input.pending.length = 0;
    }
    // 清理异常遗留未闭合 span
    this.spanStack.length = 0;

    if (timing.boundary === 'invalid') {
      this.invalidTimestampCount += 1;
      return;
    }
    if (timing.boundary !== null || timing.rawIntervalMs === null) {
      this.boundaryFrameCount += 1;
      if (timing.boundary === 'resume' || timing.boundary === 'hidden' || timing.boundary === 'overlay') {
        this.recordEvent('resume', { tag: timing.boundary });
      }
      return;
    }

    const raw = timing.rawIntervalMs;
    if (!Number.isFinite(raw) || raw < 0) {
      this.invalidTimestampCount += 1;
      return;
    }

    this.frameSeq += 1;
    const fid = this.frameSeq;
    this.rawFrameIntervals.push(raw);
    this.flushDurations.push(Math.max(0, flushMs));
    this.scriptDurations.push(Math.max(0, scriptMs));
    this.commitDurations.push(Math.max(0, commitMs));

    const period = this.targetPeriodMs;
    if (raw > period * 1.5) this.over1_5xCount += 1;
    if (raw > 50) this.over50msCount += 1;
    if (raw > 100) this.over100msCount += 1;
    if (raw > 250) this.over250msCount += 1;
    if (scriptMs > 8) this.scriptOver8msCount += 1;
    if (flushMs > 8) this.flushOver8msCount += 1;
    const missed = Math.max(0, Math.round(raw / period) - 1);
    this.estimatedMissedPeriods += missed;

    if (raw > 25 || flushMs > 8 || scriptMs > 8) {
      this.longFrameCount += 1;
    }

    const rec: FrameRecord = {
      frameId: fid,
      timestampMs: Number(timing.frameTimestamp.toFixed(2)),
      rawIntervalMs: Number(raw.toFixed(2)),
      simulationDtMs: Number(timing.simulationDtMs.toFixed(2)),
      scriptMs: Number(Math.max(0, scriptMs).toFixed(2)),
      commitMs: Number(Math.max(0, commitMs).toFixed(2)),
      flushMs: Number(Math.max(0, flushMs).toFixed(2)),
    };
    if (
      this.topSlowFramesBuf.length < SLOW_FRAME_HISTORY_MAX ||
      rec.rawIntervalMs > this.topSlowFramesBuf[this.topSlowFramesBuf.length - 1].rawIntervalMs
    ) {
      this.topSlowFramesBuf.push(rec);
      this.topSlowFramesBuf.sort((a, b) => b.rawIntervalMs - a.rawIntervalMs);
      if (this.topSlowFramesBuf.length > SLOW_FRAME_HISTORY_MAX) {
        this.topSlowFramesBuf.length = SLOW_FRAME_HISTORY_MAX;
      }
    }
    if (raw > 50) {
      this.recordEvent('slow_frame', { durationMs: raw, tag: `f${fid}` });
    }
    this.recordingListener?.(rec);
  }

  recordFullRebuild(): void {
    this.fullRebuildCount += 1;
  }

  recordSubtreeRebuild(): void {
    this.subtreeRebuildCount += 1;
  }

  recordAttrWrite(written: boolean): void {
    if (!diagnosticsState.enabled) return;
    if (written) this.attrWriteCount += 1;
    else this.attrSkipCount += 1;
  }

  recordDirtyFlush(count: number): void {
    if (!diagnosticsState.enabled) return;
    this.dirtyEntityFlushCount += count;
  }

  recordSort(movedCount: number): void {
    if (!diagnosticsState.enabled) return;
    if (movedCount > 0) this.sortMoveCount += movedCount;
    else this.sortSkipCount += 1;
  }

  setEntityCounts(total: number, visible: number, culled: number): void {
    this.totalEntityCount = total;
    this.visibleEntityCount = visible;
    this.culledEntityCount = culled;
  }

  setMetrics(patch: Readonly<Record<string, number>>): void {
    for (const [name, value] of Object.entries(patch)) if (Number.isFinite(value)) this.metrics[name] = value;
  }

  setCullStats(candidates: number, onScreen: number, staticCount: number, dynamicCount: number, cells: number): void {
    this.cullCandidateCount = candidates;
    this.cullOnScreenCount = onScreen;
    this.indexedStaticCount = staticCount;
    this.indexedDynamicCount = dynamicCount;
    this.indexedCellCount = cells;
  }

  reset(): void {
    this.isolationAtReset = isolationVersion();
    this.clearPointerTiming();
    this.rawFrameIntervals.clear();
    this.flushDurations.clear();
    this.scriptDurations.clear();
    this.commitDurations.clear();
    this.events.clear();
    this.topSlowFramesBuf.length = 0;
    this.spanStats.clear();
    this.spanStack.length = 0;
    this.frameSeq = 0;
    this.longFrameCount = 0;
    this.over1_5xCount = 0;
    this.over50msCount = 0;
    this.over100msCount = 0;
    this.over250msCount = 0;
    this.scriptOver8msCount = 0;
    this.flushOver8msCount = 0;
    this.estimatedMissedPeriods = 0;
    this.invalidTimestampCount = 0;
    this.boundaryFrameCount = 0;
    this.fullRebuildCount = 0;
    this.subtreeRebuildCount = 0;
    this.attrWriteCount = 0;
    this.attrSkipCount = 0;
    this.dirtyEntityFlushCount = 0;
    this.sortMoveCount = 0;
    this.sortSkipCount = 0;
  }

  /** 读取跨度统计（含未执行项 count=0 / null） */
  readSpanStats(recording = false): PerfSpanStats[] {
    const out: PerfSpanStats[] = [];
    for (const [id, acc] of (recording && this.recordingSpans || this.spanStats).entries()) {
      const stats = acc.count > 0 ? computeNearestRankPercentiles(acc.samples.values()) : null;
      out.push({
        id,
        count: acc.count,
        totalInclusiveMs: Number(acc.totalInclusiveMs.toFixed(2)),
        totalExclusiveMs: Number(acc.totalExclusiveMs.toFixed(2)),
        avgInclusiveMs: acc.count > 0 ? Number((acc.totalInclusiveMs / acc.count).toFixed(2)) : 0,
        avgExclusiveMs: acc.count > 0 ? Number((acc.totalExclusiveMs / acc.count).toFixed(2)) : 0,
        p50: stats ? stats.p50 : null,
        p95: stats ? stats.p95 : null,
        p99: stats ? stats.p99 : null,
        max: stats ? stats.max : null,
        topSlowFrames: acc.topSlow.slice(),
      });
    }
    return out.sort((a, b) => b.totalInclusiveMs - a.totalInclusiveMs);
  }

  /** 61 号：不遍历 DOM 的快速快照（供 500ms 面板刷新与高频读取） */
  fastSnapshot(): SceneRenderStatsSnapshot {
    return this.buildSnapshot(false, false);
  }

  /** 兼容旧 API：慢 DOM/SVG 指标节流（默认 2 秒最多扫一次；可通过 forceScan 强制刷新） */
  snapshot(forceScan = false): SceneRenderStatsSnapshot {
    return this.buildSnapshot(true, forceScan);
  }

  private buildSnapshot(allowDomScan: boolean, forceScan: boolean): SceneRenderStatsSnapshot {
    const rawVals = this.rawFrameIntervals.values();
    const rfi = computeNearestRankPercentiles(rawVals);
    const fl = computeNearestRankPercentiles(this.flushDurations.values());
    const sc = computeNearestRankPercentiles(this.scriptDurations.values());
    const avgFps = computeAvgFps(rawVals);
    const low1Fps = computeLow1Fps(rawVals);

    if (allowDomScan) {
      const now = performance.now();
      if (forceScan || now - this.lastDomScanAt >= DOM_SCAN_THROTTLE_MS) {
        this.lastDomScanAt = now;
        const root = this.rootElProvider?.();
        if (root) {
          this.cachedDomNodeCount = root.getElementsByTagName('*').length + 1;
          this.cachedSvgElementCount =
            root.namespaceURI === 'http://www.w3.org/2000/svg'
              ? this.cachedDomNodeCount
              : root.querySelectorAll('svg, svg *').length;
        } else {
          this.cachedDomNodeCount = 0;
          this.cachedSvgElementCount = 0;
        }
      }
    }

    const perfMem = (typeof performance !== 'undefined' ? (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory : undefined);
    const jsHeapUsedBytes = typeof perfMem?.usedJSHeapSize === 'number' ? perfMem.usedJSHeapSize : null;
    const cache = readGlobalCacheMetrics();

    return {
      schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
      sceneId: this.sceneId,
      sessionId: this.sessionId,
      enabled: diagnosticsState.enabled,
      rawFrameIntervalMs: rfi,
      ...(this.pointerTiming ? {
        pointerToCommitMs: computeNearestRankPercentiles(this.pointerTiming.samples.values()),
        pointerDeliveryMs: computeNearestRankPercentiles(this.pointerTiming.delivery.values()),
        pointerHandlerToCommitMs: computeNearestRankPercentiles(this.pointerTiming.handlerToCommit.values()),
        pointerEvents: { ...this.pointerTiming.counts },
        pointerHits: { ...this.pointerTiming.hits },
        pointerCommits: this.pointerTiming.commits,
      } : {}),
      flushDurationMs: fl,
      scriptDurationMs: sc,
      avgFps,
      low1Fps,
      slowFrames: {
        over1_5x: this.over1_5xCount,
        over50ms: this.over50msCount,
        over100ms: this.over100msCount,
        over250ms: this.over250msCount,
        scriptOver8ms: this.scriptOver8msCount,
        flushOver8ms: this.flushOver8msCount,
        estimatedMissedPeriods: this.estimatedMissedPeriods,
      },
      invalidTimestampCount: this.invalidTimestampCount,
      boundaryFrameCount: this.boundaryFrameCount,
      sampleTruncated: this.rawFrameIntervals.truncated,
      diagnosticOnly: this.isolationAtReset !== isolationVersion() || !runtimeSwitches.bus,
      longFrameCount: this.longFrameCount,
      fullRebuildCount: this.fullRebuildCount,
      subtreeRebuildCount: this.subtreeRebuildCount,
      attrWriteCount: this.attrWriteCount,
      attrSkipCount: this.attrSkipCount,
      dirtyEntityFlushCount: this.dirtyEntityFlushCount,
      sortMoveCount: this.sortMoveCount,
      sortSkipCount: this.sortSkipCount,
      visibleEntityCount: this.visibleEntityCount,
      totalEntityCount: this.totalEntityCount,
      culledEntityCount: this.culledEntityCount,
      cullCandidateCount: this.cullCandidateCount,
      cullOnScreenCount: this.cullOnScreenCount,
      indexedStaticCount: this.indexedStaticCount,
      indexedDynamicCount: this.indexedDynamicCount,
      indexedCellCount: this.indexedCellCount,
      domNodeCount: this.cachedDomNodeCount,
      svgElementCount: this.cachedSvgElementCount,
      activeWorldRafCount: diagnosticsState.activeWorldRafCount,
      activeScopeCount: SceneScope.aliveCount,
      cacheEntries: cache.entries,
      cacheEstimatedBytes: cache.bytes,
      resourcesCreated: this.resourcesCreated,
      resourcesDisposed: this.resourcesDisposed,
      jsHeapUsedBytes,
      metrics: { ...this.metrics },
      spans: this.readSpanStats(),
      events: this.events.values(),
      topSlowFrames: this.topSlowFramesBuf.slice(),
      longTaskSupported: longTaskState.supported,
      longTaskCount: longTaskState.records.length,
    };
  }
}

interface CacheMetricsProvider {
  readonly entries: number;
  readonly bytes: number;
}

const longTaskState: {
  supported: boolean;
  observer: PerformanceObserver | null;
  records: BoundedRing<LongTaskRecord>;
} = {
  supported: false,
  observer: null,
  records: new BoundedRing<LongTaskRecord>(64),
};

function startLongTaskObserver(): void {
  if (longTaskState.observer || typeof PerformanceObserver === 'undefined') {
    longTaskState.supported = false;
    return;
  }
  const supportedTypes = (PerformanceObserver as unknown as { supportedEntryTypes?: readonly string[] }).supportedEntryTypes;
  const targetType =
    supportedTypes?.includes('long-animation-frame')
      ? 'long-animation-frame'
      : supportedTypes?.includes('longtask')
        ? 'longtask'
        : null;
  if (!targetType) {
    longTaskState.supported = false;
    return;
  }
  try {
    const obs = new PerformanceObserver((list) => {
      if (!diagnosticsState.enabled) return;
      for (const entry of list.getEntries()) {
        longTaskState.records.push({
          entryType: targetType,
          startTimeMs: Number(entry.startTime.toFixed(2)),
          durationMs: Number(entry.duration.toFixed(2)),
        });
      }
    });
    obs.observe({ type: targetType, buffered: false });
    longTaskState.observer = obs;
    longTaskState.supported = true;
  } catch {
    longTaskState.supported = false;
    longTaskState.observer = null;
  }
}

function stopLongTaskObserver(): void {
  if (longTaskState.observer) {
    try {
      longTaskState.observer.disconnect();
    } catch {
      /* ignore */
    }
    longTaskState.observer = null;
  }
}

export function getLongTaskRecords(): readonly LongTaskRecord[] {
  return longTaskState.records.values();
}

const diagnosticsState = {
  enabled: false,
  activeWorldRafCount: 0,
  totalResourcesCreated: 0,
  totalResourcesDisposed: 0,
  collectors: new Map<string, SceneRenderStatsCollector>(),
  cacheProviders: new Set<() => CacheMetricsProvider>(),
  metricProviders: new Set<() => Record<string, number>>(),
};

export function registerMetricsProvider(provider: () => Record<string, number>): () => void {
  diagnosticsState.metricProviders.add(provider);
  return () => {
    diagnosticsState.metricProviders.delete(provider);
  };
}

function readGlobalMetrics(): Record<string, number> {
  const metrics: Record<string, number> = {};
  for (const provider of diagnosticsState.metricProviders) {
    for (const [name, value] of Object.entries(provider())) if (Number.isFinite(value)) metrics[name] = value;
  }
  return metrics;
}

function readGlobalCacheMetrics(): CacheMetricsProvider {
  let entries = 0;
  let bytes = 0;
  for (const fn of diagnosticsState.cacheProviders) {
    const m = fn();
    entries += m.entries;
    bytes += m.bytes;
  }
  return { entries, bytes };
}

/** 48 号 §9 性能对照用的运行时开关（默认全开） */
let busEnabled = true;
let isolationRevision = 0;
export const isolationVersion = () => isolationRevision;
export function markIsolated(): void { isolationRevision++; }
export const runtimeSwitches = {
  get bus(): boolean { return busEnabled; },
  set bus(enabled: boolean) {
    if (!enabled && busEnabled) markIsolated();
    busEnabled = enabled;
  },
};

export function isRenderDiagnosticsEnabled(): boolean {
  return diagnosticsState.enabled;
}

let manualDiagnostics = false;
let recordingUsers = 0;
export function setRenderDiagnosticsEnabled(enabled: boolean): void {
  manualDiagnostics = enabled;
  applyDiagnostics();
}

export function acquireRecordingDiagnostics(): () => void {
  recordingUsers++;
  applyDiagnostics();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    recordingUsers--;
    applyDiagnostics();
  };
}

function applyDiagnostics(): void {
  const enabled = manualDiagnostics || recordingUsers > 0;
  if (diagnosticsState.enabled === enabled) return;
  diagnosticsState.enabled = enabled;
  if (enabled) startLongTaskObserver();
  else {
    stopLongTaskObserver();
    for (const collector of diagnosticsState.collectors.values()) collector.clearPointerTiming();
  }
}

export function getRegisteredCollectors(): readonly SceneRenderStatsCollector[] {
  return [...diagnosticsState.collectors.values()];
}

export function trackWorldRafDelta(delta: 1 | -1): void {
  diagnosticsState.activeWorldRafCount = Math.max(0, diagnosticsState.activeWorldRafCount + delta);
}

export function getActiveWorldRafCount(): number {
  return diagnosticsState.activeWorldRafCount;
}

export function trackResourceLifecycle(kind: 'created' | 'disposed', collector?: SceneRenderStatsCollector): void {
  if (kind === 'created') {
    diagnosticsState.totalResourcesCreated += 1;
    if (collector) collector.resourcesCreated += 1;
  } else {
    diagnosticsState.totalResourcesDisposed += 1;
    if (collector) collector.resourcesDisposed += 1;
  }
}

export function registerCacheMetricsProvider(fn: () => CacheMetricsProvider): () => void {
  diagnosticsState.cacheProviders.add(fn);
  return () => diagnosticsState.cacheProviders.delete(fn);
}

export function registerSceneDiagnostics(collector: SceneRenderStatsCollector): () => void {
  diagnosticsState.collectors.set(collector.sessionId, collector);
  return () => {
    diagnosticsState.collectors.delete(collector.sessionId);
  };
}

export function resetRenderDiagnostics(sceneId?: string): void {
  for (const c of diagnosticsState.collectors.values()) {
    if (!sceneId || c.sceneId === sceneId) c.reset();
  }
  longTaskState.records.clear();
}

export function getRenderDebugFastSnapshot(sceneId?: string): GlobalRenderDebugSnapshot {
  const scenes: SceneRenderStatsSnapshot[] = [];
  for (const c of diagnosticsState.collectors.values()) {
    if (!sceneId || c.sceneId === sceneId) scenes.push(c.fastSnapshot());
  }
  const cache = readGlobalCacheMetrics();
  return {
    schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
    enabled: diagnosticsState.enabled,
    activeWorldRafCount: diagnosticsState.activeWorldRafCount,
    activeScopeCount: SceneScope.aliveCount,
    totalResourcesCreated: diagnosticsState.totalResourcesCreated,
    totalResourcesDisposed: diagnosticsState.totalResourcesDisposed,
    cacheEntries: cache.entries,
    cacheEstimatedBytes: cache.bytes,
    scenes,
    metrics: readGlobalMetrics(),
  };
}

export function getRenderDebugSnapshot(sceneId?: string): GlobalRenderDebugSnapshot {
  const scenes: SceneRenderStatsSnapshot[] = [];
  for (const c of diagnosticsState.collectors.values()) {
    if (!sceneId || c.sceneId === sceneId) {
      scenes.push(c.snapshot(true));
    }
  }
  const cache = readGlobalCacheMetrics();
  return {
    schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
    enabled: diagnosticsState.enabled,
    activeWorldRafCount: diagnosticsState.activeWorldRafCount,
    activeScopeCount: SceneScope.aliveCount,
    totalResourcesCreated: diagnosticsState.totalResourcesCreated,
    totalResourcesDisposed: diagnosticsState.totalResourcesDisposed,
    cacheEntries: cache.entries,
    cacheEstimatedBytes: cache.bytes,
    scenes,
    metrics: readGlobalMetrics(),
  };
}

export interface WindowRenderDebugApi {
  enable: () => void;
  disable: () => void;
  isEnabled: () => boolean;
  reset: (sceneId?: string) => void;
  snapshot: (sceneId?: string) => GlobalRenderDebugSnapshot;
  fastSnapshot: (sceneId?: string) => GlobalRenderDebugSnapshot;
  setBusRuntime: (on: boolean) => void;
  startRecording?: (durationSec?: 30 | 60) => boolean;
  stopRecording?: (reason?: string) => unknown;
  exportRecording?: (index?: number) => string | null;
}

declare global {
  interface Window {
    __xiaowangRenderDebug?: WindowRenderDebugApi;
  }
}

if (typeof window !== 'undefined') {
  window.__xiaowangRenderDebug = {
    enable: () => setRenderDiagnosticsEnabled(true),
    disable: () => setRenderDiagnosticsEnabled(false),
    isEnabled: () => isRenderDiagnosticsEnabled(),
    reset: (sceneId?: string) => resetRenderDiagnostics(sceneId),
    snapshot: (sceneId?: string) => getRenderDebugSnapshot(sceneId),
    fastSnapshot: (sceneId?: string) => getRenderDebugFastSnapshot(sceneId),
    setBusRuntime: (on: boolean) => {
      runtimeSwitches.bus = on;
    },
  };
}
