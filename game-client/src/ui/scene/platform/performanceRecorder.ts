/**
 * 61 号 §3.1 / §4：性能录制器（30 / 60 秒有界会话，最多 3 份历史报告且总计 ≤16 MiB）。
 *
 * 严格约束：
 * - 同一时间最多一个活跃录制会话；
 * - 帧上限 16384，超限明确标记 truncated=true（不得视为 PASS）；
 * - 切场景自动结束并保留该场景片段，禁止跨场景拼分位数；
 * - 后台/隐藏时长记录到 excludedMs，不计入有效时长；
 * - 导出报告仅包含稳定指标与环境摘要，绝不包含真实用户名、消息、存档、IP 或 token。
 */
import {
  DIAGNOSTICS_SCHEMA_VERSION,
  RECORDING_MAX_SAMPLES,
  computeAvgFps,
  computeLow1Fps,
  computeNearestRankPercentiles,
  getLongTaskRecords,
  getRegisteredCollectors,
  acquireRecordingDiagnostics,
  isolationVersion,
  type FrameRecord,
  type PerfEventRecord,
  type PerfSpanStats,
  type PercentileStats,
  type SceneRenderStatsCollector,
  type SlowFrameBuckets,
} from '../rendering/renderDiagnostics';
import { isAnyIsolationActive } from './performanceIsolation';

export const RECORDING_POLICY_VERSION = '61-perf-v1';
export const MAX_FINISHED_REPORTS = 3;
export const MAX_TOTAL_REPORT_BYTES = 16 * 1024 * 1024;

export type RecordingDurationSec = 30 | 60;
export type RecordingStatus = 'idle' | 'recording' | 'paused' | 'stopped' | 'completed' | 'truncated';

export interface PerformanceReport {
  readonly schemaVersion: number;
  readonly policyVersion: string;
  readonly reportId: string;
  readonly sceneId: string;
  readonly sessionId: string;
  readonly caseId: string | null;
  readonly diagnosticOnly: boolean;
  readonly targetDurationSec: RecordingDurationSec;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly effectiveDurationMs: number;
  readonly excludedMs: number;
  readonly sampleCount: number;
  readonly truncated: boolean;
  readonly avgFps: number | null;
  readonly low1Fps: number | null;
  readonly rawFrameIntervalMs: PercentileStats;
  readonly scriptDurationMs: PercentileStats;
  readonly commitDurationMs: PercentileStats;
  readonly flushDurationMs: PercentileStats;
  readonly slowFrames: SlowFrameBuckets;
  readonly frames: readonly FrameRecord[];
  readonly spans: readonly PerfSpanStats[];
  readonly events: readonly PerfEventRecord[];
  readonly longTaskCount: number;
  readonly env: {
    readonly userAgent: string;
    readonly viewportW: number;
    readonly viewportH: number;
    readonly dpr: number;
    readonly refreshTarget: '60Hz-target';
  };
  readonly result: 'RECORDED' | 'TRUNCATED' | 'INSUFFICIENT_SAMPLES';
  readonly reason: string;
}

export interface RecorderStateSnapshot {
  readonly status: RecordingStatus;
  readonly sceneId: string;
  readonly targetDurationSec: RecordingDurationSec;
  readonly effectiveDurationMs: number;
  readonly remainingMs: number;
  readonly excludedMs: number;
  readonly sampleCount: number;
  readonly truncated: boolean;
  readonly reportCount: number;
}

interface ActiveSession {
  readonly collector: SceneRenderStatsCollector;
  readonly targetDurationSec: RecordingDurationSec;
  readonly targetMs: number;
  readonly startedAt: string;
  readonly startedPerfMs: number;
  readonly caseId: string | null;
  readonly release: () => void;
  readonly isolation: number;
  readonly initiallyIsolated: boolean;
  readonly frames: FrameRecord[];
  effectiveMs: number;
  excludedMs: number;
  hiddenStartedAt: number | null;
  truncated: boolean;
  paused: boolean;
}

function estimateBytes(report: PerformanceReport): number {
  return JSON.stringify(report).length * 2;
}

export class PerformanceRecorder {
  private active: ActiveSession | null = null;
  private reports: PerformanceReport[] = [];
  private reportSeq = 0;
  private onChange: ((snap: RecorderStateSnapshot) => void) | null = null;
  private boundVisHandler: (() => void) | null = null;

  setChangeListener(fn: ((snap: RecorderStateSnapshot) => void) | null): void {
    this.onChange = fn;
  }

  get isRecording(): boolean {
    return this.active !== null;
  }

  getReports(): readonly PerformanceReport[] {
    return this.reports.slice();
  }

  getState(): RecorderStateSnapshot {
    if (!this.active) {
      return {
        status: this.reports.length > 0 ? (this.reports[this.reports.length - 1].truncated ? 'truncated' : 'completed') : 'idle',
        sceneId: this.reports.length > 0 ? this.reports[this.reports.length - 1].sceneId : '',
        targetDurationSec: 30,
        effectiveDurationMs: 0,
        remainingMs: 0,
        excludedMs: 0,
        sampleCount: this.reports.length > 0 ? this.reports[this.reports.length - 1].sampleCount : 0,
        truncated: this.reports.length > 0 ? this.reports[this.reports.length - 1].truncated : false,
        reportCount: this.reports.length,
      };
    }
    return {
      status: this.active.truncated ? 'truncated' : this.active.paused ? 'paused' : 'recording',
      sceneId: this.active.collector.sceneId,
      targetDurationSec: this.active.targetDurationSec,
      effectiveDurationMs: Math.round(this.active.effectiveMs),
      remainingMs: Math.max(0, Math.round(this.active.targetMs - this.active.effectiveMs)),
      excludedMs: Math.round(this.active.excludedMs),
      sampleCount: this.active.frames.length,
      truncated: this.active.truncated,
      reportCount: this.reports.length,
    };
  }

  /** 启动指定 collector 上的 30/60 秒录制；未传时取最近活跃场景 */
  start(durationSec: RecordingDurationSec = 30, opts?: { collector?: SceneRenderStatsCollector; caseId?: string | null }): boolean {
    if (this.active) this.stop('replaced');
    const collector = opts?.collector ?? getRegisteredCollectors().at(-1);
    if (!collector) return false;
    const session: ActiveSession = {
      collector,
      targetDurationSec: durationSec,
      targetMs: durationSec * 1000,
      startedAt: new Date().toISOString(),
      startedPerfMs: performance.now(),
      caseId: opts?.caseId ?? null,
      release: acquireRecordingDiagnostics(),
      isolation: isolationVersion(),
      initiallyIsolated: isAnyIsolationActive(),
      frames: [],
      effectiveMs: 0,
      excludedMs: 0,
      hiddenStartedAt: null,
      truncated: false,
      paused: false,
    };
    this.active = session;
    collector.setRecordingListener((rec) => this.onFrame(session, rec));
    this.attachVisibility();
    this.notify();
    return true;
  }

  private onFrame(session: ActiveSession, rec: FrameRecord): void {
    if (this.active !== session || session.paused) return;
    if (session.frames.length >= RECORDING_MAX_SAMPLES) {
      session.truncated = true;
      this.stop('frame-limit-truncated');
      return;
    }
    session.frames.push(rec);
    session.effectiveMs += rec.rawIntervalMs;
    if (session.effectiveMs >= session.targetMs) {
      this.stop('target-duration-reached');
    }
  }

  /** 切场景时调用：自动结束当前录制并保留本场景片段 */
  onSessionDisposed(sessionId: string): void {
    if (this.active?.collector.sessionId === sessionId) this.stop('scene-disposed');
  }

  onSceneChange(nextSceneId: string): void {
    if (this.active && this.active.collector.sceneId !== nextSceneId) {
      this.stop('scene-changed');
    }
  }

  stop(reason = 'manual-stop'): PerformanceReport | null {
    const session = this.active;
    if (!session) return null;
    this.active = null;
    this.detachVisibility();
    const spans = session.collector.readSpanStats(true);
    session.collector.setRecordingListener(null);
    session.release();
    if (session.hiddenStartedAt !== null) {
      session.excludedMs += Math.max(0, performance.now() - session.hiddenStartedAt);
      session.hiddenStartedAt = null;
    }
    const rawVals = session.frames.map((f) => f.rawIntervalMs);
    const scriptVals = session.frames.map((f) => f.scriptMs);
    const commitVals = session.frames.map((f) => f.commitMs);
    const flushVals = session.frames.map((f) => f.flushMs);
    const snap = session.collector.fastSnapshot();
    const truncated = session.truncated;
    const sampleCount = session.frames.length;
    const result: PerformanceReport['result'] = truncated
      ? 'TRUNCATED'
      : sampleCount < 10
        ? 'INSUFFICIENT_SAMPLES'
        : 'RECORDED';

    this.reportSeq += 1;
    const report: PerformanceReport = {
      schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
      policyVersion: RECORDING_POLICY_VERSION,
      reportId: `perf-${Date.now().toString(36)}-${this.reportSeq}`,
      sceneId: session.collector.sceneId,
      sessionId: session.collector.sessionId,
      caseId: session.caseId,
      diagnosticOnly: session.initiallyIsolated || session.isolation !== isolationVersion(),
      targetDurationSec: session.targetDurationSec,
      startedAt: session.startedAt,
      endedAt: new Date().toISOString(),
      effectiveDurationMs: Math.round(session.effectiveMs),
      excludedMs: Math.round(session.excludedMs),
      sampleCount,
      truncated,
      avgFps: computeAvgFps(rawVals),
      low1Fps: computeLow1Fps(rawVals),
      rawFrameIntervalMs: computeNearestRankPercentiles(rawVals),
      scriptDurationMs: computeNearestRankPercentiles(scriptVals),
      commitDurationMs: computeNearestRankPercentiles(commitVals),
      flushDurationMs: computeNearestRankPercentiles(flushVals),
      slowFrames: {
        over1_5x: rawVals.filter((v) => v > (1000 / 60) * 1.5).length,
        over50ms: rawVals.filter((v) => v > 50).length,
        over100ms: rawVals.filter((v) => v > 100).length,
        over250ms: rawVals.filter((v) => v > 250).length,
        scriptOver8ms: scriptVals.filter((v) => v > 8).length,
        flushOver8ms: flushVals.filter((v) => v > 8).length,
        estimatedMissedPeriods: rawVals.reduce((acc, v) => acc + Math.max(0, Math.round(v / (1000 / 60)) - 1), 0),
      },
      frames: session.frames,
      spans,
      events: (snap.events ?? []).filter(e => e.atMs >= session.startedPerfMs),
      longTaskCount: getLongTaskRecords().filter(t => t.startTimeMs >= session.startedPerfMs).length,
      env: {
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'node',
        viewportW: typeof window !== 'undefined' ? window.innerWidth : 0,
        viewportH: typeof window !== 'undefined' ? window.innerHeight : 0,
        dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
        refreshTarget: '60Hz-target',
      },
      result,
      reason,
    };

    this.pushReportBounded(report);
    this.notify();
    return report;
  }

  private pushReportBounded(report: PerformanceReport): void {
    this.reports.push(report);
    while (this.reports.length > MAX_FINISHED_REPORTS) {
      this.reports.shift();
    }
    while (this.reports.length > 1) {
      let total = 0;
      for (const r of this.reports) total += estimateBytes(r);
      if (total <= MAX_TOTAL_REPORT_BYTES) break;
      this.reports.shift();
    }
  }

  exportLatestJson(index = -1): string | null {
    const resolved = index < 0 ? this.reports.length + index : index;
    const report = this.reports[resolved];
    return report ? JSON.stringify(report, null, 2) : null;
  }

  reset(): void {
    if (this.active) this.stop('reset');
    this.reports = [];
    this.notify();
  }

  dispose(): void {
    if (this.active) this.stop('disposed');
    this.detachVisibility();
    this.onChange = null;
  }

  private attachVisibility(): void {
    if (typeof document === 'undefined' || this.boundVisHandler) return;
    this.boundVisHandler = () => {
      const session = this.active;
      if (!session) return;
      if (document.visibilityState === 'hidden') {
        session.paused = true;
        session.hiddenStartedAt = performance.now();
      } else if (session.paused) {
        session.paused = false;
        if (session.hiddenStartedAt !== null) {
          session.excludedMs += Math.max(0, performance.now() - session.hiddenStartedAt);
          session.hiddenStartedAt = null;
        }
      }
      this.notify();
    };
    document.addEventListener('visibilitychange', this.boundVisHandler);
  }

  private detachVisibility(): void {
    if (typeof document !== 'undefined' && this.boundVisHandler) {
      document.removeEventListener('visibilitychange', this.boundVisHandler);
      this.boundVisHandler = null;
    }
  }

  private notify(): void {
    this.onChange?.(this.getState());
  }
}

export const sharedPerformanceRecorder = new PerformanceRecorder();
