/**
 * 61 号 §8（U01–U10）：全场景性能诊断核心、录制器、隔离开关与浮层生命周期单测。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  COMPACT_MAX_SAMPLES,
  DETAIL_MAX_SAMPLES,
  RECORDING_MAX_SAMPLES,
  SceneRenderStatsCollector,
  computeAvgFps,
  computeLow1Fps,
  computeNearestRankPercentiles,
  isRenderDiagnosticsEnabled,
  registerSceneDiagnostics,
  resetRenderDiagnostics,
  setRenderDiagnosticsEnabled,
} from '../../../src/ui/scene/rendering/renderDiagnostics';
import {
  PerformanceRecorder,
  MAX_FINISHED_REPORTS,
} from '../../../src/ui/scene/platform/performanceRecorder';
import {
  isAnyIsolationActive,
  isIsolationSwitchEnabled,
  resetPerformanceIsolations,
  setDiagnosticIsolationAllowed,
  setIsolationSwitch,
  withPerformanceIsolation,
} from '../../../src/ui/scene/platform/performanceIsolation';
import { SceneScope } from '../../../src/ui/scope';

afterEach(() => {
  setRenderDiagnosticsEnabled(false);
  setDiagnosticIsolationAllowed(false);
  resetPerformanceIsolations();
  resetRenderDiagnostics();
});

describe('Plan 61 M1–M2: 性能诊断核心、录制器与隔离单测 (U01–U10)', () => {
  it('一次视图提交能对应多个手势样本，取消与可见性边界不算延迟，关闭立即释放', () => {
    const col = new SceneRenderStatsCollector('supermarket', 'pointer');
    const release = registerSceneDiagnostics(col);
    try {
      const frame = { rawIntervalMs: 16.7, simulationDtMs: 16.7, frameTimestamp: performance.now(), boundary: null };
      const sample = () => col.recordPointer(performance.now() - 2, 'camera_pan', 'hold');
      sample();
      expect(col.fastSnapshot().pointerEvents).toBeUndefined();
      setRenderDiagnosticsEnabled(true);
      sample();
      sample();
      col.recordFrameTimed(frame, 1, 0.5, 0.3);
      sample();
      col.discardPointerSamples();
      col.recordFrameTimed(frame, 1, 0.5, 0.3);
      sample();
      col.recordFrameTimed({ ...frame, boundary: 'hidden' }, 0, 0, 0);
      const result = col.fastSnapshot();
      expect(result.pointerEvents).toEqual({ camera_pan: 4 });
      expect(result.pointerHits).toEqual({ hold: 4 });
      expect(result.pointerToCommitMs?.count).toBe(2);
      expect(result.pointerDeliveryMs?.count).toBe(2);
      expect(result.pointerHandlerToCommitMs?.count).toBe(2);
      expect(result.pointerDeliveryMs?.p95).toBeGreaterThanOrEqual(2);
      expect(result.pointerHandlerToCommitMs!.p95).toBeLessThanOrEqual(result.pointerToCommitMs!.p95);
      expect(result.pointerCommits).toBe(1);
      setRenderDiagnosticsEnabled(false);
      expect(col.fastSnapshot().pointerToCommitMs).toBeUndefined();
      expect(col.fastSnapshot().pointerEvents).toBeUndefined();
    } finally {
      release();
    }
  });

  it('U01: rawInterval 保留真实大帧间隔，慢帧分桶精确，不以模拟钳制 dt 掩盖卡顿', () => {
    setRenderDiagnosticsEnabled(true);
    const col = new SceneRenderStatsCollector('town', 'u01');
    const samples = [16, 33, 250, 500];
    let ts = 1000;
    for (const raw of samples) {
      ts += raw;
      col.recordFrameTimed({ rawIntervalMs: raw, simulationDtMs: Math.min(100, raw), frameTimestamp: ts, boundary: null }, 2, 1, 0.5);
    }
    const snap = col.fastSnapshot();
    expect(snap.rawFrameIntervalMs.count).toBe(4);
    expect(snap.rawFrameIntervalMs.max).toBe(500);
    expect(snap.slowFrames.over1_5x).toBe(3);
    expect(snap.slowFrames.over50ms).toBe(2);
    expect(snap.slowFrames.over100ms).toBe(2);
    expect(snap.slowFrames.over250ms).toBe(1);
    expect(snap.topSlowFrames?.[0]?.rawIntervalMs).toBe(500);
    expect(snap.topSlowFrames?.[0]?.simulationDtMs).toBe(100);
  });

  it('U02: 首帧、隐藏恢复、暂停边界与非法时间戳不计入 FPS 样本', () => {
    setRenderDiagnosticsEnabled(true);
    const col = new SceneRenderStatsCollector('town', 'u02');
    col.recordFrameTimed({ rawIntervalMs: null, simulationDtMs: 16.67, frameTimestamp: 10, boundary: 'initial' }, 1, 0.5, 0.2);
    col.recordFrameTimed({ rawIntervalMs: 9999, simulationDtMs: 16.67, frameTimestamp: 10009, boundary: 'hidden' }, 1, 0.5, 0.2);
    col.recordFrameTimed({ rawIntervalMs: 5000, simulationDtMs: 16.67, frameTimestamp: 15009, boundary: 'resume' }, 1, 0.5, 0.2);
    col.recordFrameTimed({ rawIntervalMs: Number.NaN, simulationDtMs: 0, frameTimestamp: 0, boundary: 'invalid' }, 0, 0, 0);
    col.recordFrameTimed({ rawIntervalMs: 16.5, simulationDtMs: 16.5, frameTimestamp: 15025.5, boundary: null }, 1.2, 0.4, 0.2);
    const snap = col.fastSnapshot();
    expect(snap.rawFrameIntervalMs.count).toBe(1);
    expect(snap.boundaryFrameCount).toBe(3);
    expect(snap.invalidTimestampCount).toBe(1);
    expect(snap.rawFrameIntervalMs.max).toBe(16.5);
  });

  it('U03: FPS、1% Low 与 nearest-rank 分位数在 100/240 样本、空样本与 NaN 下准确', () => {
    expect(computeNearestRankPercentiles([]).count).toBe(0);
    expect(computeAvgFps([])).toBeNull();
    expect(computeAvgFps([Number.NaN, -5, 0])).toBeNull();
    expect(computeLow1Fps(Array(99).fill(16.67))).toBeNull();

    const arr100 = Array.from({ length: 99 }, () => 16).concat([40]);
    const p = computeNearestRankPercentiles(arr100);
    expect(p.count).toBe(100);
    expect(p.p50).toBe(16);
    expect(p.p95).toBe(16);
    expect(p.p99).toBe(16);
    expect(p.max).toBe(40);
    expect(computeLow1Fps(arr100)).toBe(25);
    expect(computeAvgFps(arr100)).toBeCloseTo(100000 / (99 * 16 + 40), 1);

    const arr240 = Array.from({ length: 240 }, (_, i) => i + 1);
    const p240 = computeNearestRankPercentiles(arr240);
    expect(p240.p50).toBe(120);
    expect(p240.p95).toBe(228);
    expect(p240.p99).toBe(238);
  });

  it('U04: 环形缓冲有界 (240/2048/16384)，录制超限明确标记 truncated', () => {
    setRenderDiagnosticsEnabled(true);
    const col = new SceneRenderStatsCollector('town', 'u04');
    const recorder = new PerformanceRecorder();
    expect(recorder.start(60, { collector: col })).toBe(true);
    for (let i = 0; i < RECORDING_MAX_SAMPLES + 10; i++) {
      col.recordFrameTimed({ rawIntervalMs: 1, simulationDtMs: 1, frameTimestamp: i + 1, boundary: null }, 0.2, 0.1, 0.05);
    }
    expect(col.scriptDurations.length).toBe(COMPACT_MAX_SAMPLES);
    expect(col.rawFrameIntervals.length).toBe(DETAIL_MAX_SAMPLES);
    const reports = recorder.getReports();
    expect(reports.length).toBe(1);
    expect(reports[0].truncated).toBe(true);
    expect(reports[0].result).toBe('TRUNCATED');
    expect(reports[0].sampleCount).toBe(RECORDING_MAX_SAMPLES);

    // 最多保留 3 份结束报告
    for (let r = 0; r < MAX_FINISHED_REPORTS + 2; r++) {
      recorder.start(30, { collector: col });
      for (let i = 0; i < 12; i++) {
        col.recordFrameTimed({ rawIntervalMs: 16, simulationDtMs: 16, frameTimestamp: i * 16, boundary: null }, 0.5, 0.2, 0.1);
      }
      recorder.stop('done');
    }
    expect(recorder.getReports().length).toBe(MAX_FINISHED_REPORTS);
  });

  it('U05: 嵌套 span 正确扣除子耗时得到 exclusive，异常 throw 时保证闭合不漏栈', () => {
    setRenderDiagnosticsEnabled(true);
    const col = new SceneRenderStatsCollector('town', 'u05');
    col.beginSpan('simulation');
    col.beginSpan('bus');
    col.endSpan('bus');
    col.endSpan('simulation');

    expect(() =>
      col.measureSpan('render.flush', () => {
        throw new Error('boom');
      }),
    ).toThrow('boom');

    // 后续 span 仍可正常闭合统计
    col.measureSpan('camera', () => 42);
    const spans = col.readSpanStats();
    const sim = spans.find((s) => s.id === 'simulation');
    const bus = spans.find((s) => s.id === 'bus');
    const fl = spans.find((s) => s.id === 'render.flush');
    const cam = spans.find((s) => s.id === 'camera');
    expect(sim?.count).toBe(1);
    expect(bus?.count).toBe(1);
    expect(sim!.totalExclusiveMs).toBeLessThanOrEqual(sim!.totalInclusiveMs);
    expect(fl?.count).toBe(1);
    expect(cam?.count).toBe(1);
  });

  it('U06: 关闭诊断时不采样、不污染，重开后正常统计且兼容旧 snapshot()', () => {
    const col = new SceneRenderStatsCollector('home', 'u06');
    expect(isRenderDiagnosticsEnabled()).toBe(false);
    col.recordFrameTimed({ rawIntervalMs: 16.7, simulationDtMs: 16.7, frameTimestamp: performance.now(), boundary: null }, 1.2, 0.5, 0.5);
    col.recordAttrWrite(true);
    col.measureSpan('simulation', () => 1);
    expect(col.snapshot().rawFrameIntervalMs.count).toBe(0);
    expect(col.snapshot().attrWriteCount).toBe(0);
    expect(col.snapshot().spans?.length).toBe(0);

    setRenderDiagnosticsEnabled(true);
    col.recordFrameTimed({ rawIntervalMs: 20, simulationDtMs: 20, frameTimestamp: performance.now(), boundary: null }, 2, 1, 1);
    expect(col.snapshot().rawFrameIntervalMs.count).toBe(1);
    col.reset();
    expect(col.snapshot().rawFrameIntervalMs.count).toBe(0);
  });

  it('U07: fastSnapshot() 绝不调用 DOM 遍历；snapshot() 受节流保护', () => {
    setRenderDiagnosticsEnabled(true);
    const col = new SceneRenderStatsCollector('town', 'u07');
    let domCalls = 0;
    col.setRootProvider(() => {
      domCalls += 1;
      return {
        namespaceURI: 'http://www.w3.org/2000/svg',
        getElementsByTagName: () => ({ length: 123 }),
        querySelectorAll: () => ({ length: 123 }),
      } as unknown as Element;
    });
    col.fastSnapshot();
    col.fastSnapshot();
    expect(domCalls).toBe(0);

    const s1 = col.snapshot(false);
    const s2 = col.snapshot(false);
    expect(domCalls).toBe(1);
    expect(s1.domNodeCount).toBe(124);
    expect(s2.domNodeCount).toBe(124);
  });

  it('U08: 报告导出不包含隐私字段，无 LongTask API 时安全降级', () => {
    setRenderDiagnosticsEnabled(true);
    const col = new SceneRenderStatsCollector('town', 'u08');
    const recorder = new PerformanceRecorder();
    recorder.start(30, { collector: col });
    col.recordEvent('scene.enter', { tag: 'town' });
    for (let i = 0; i < 12; i++) {
      col.recordFrameTimed({ rawIntervalMs: 16.6, simulationDtMs: 16.6, frameTimestamp: i * 16.6, boundary: null }, 1, 0.5, 0.2);
    }
    const report = recorder.stop('ok');
    expect(report).not.toBeNull();
    const json = recorder.exportLatestJson();
    expect(json).toBeTruthy();
    expect(json).not.toMatch(/username|password|token|cookie|characterId/i);
  });

  it('U09: 切场景自动结束录制并保留片段，Scope 销毁无泄漏', () => {
    setRenderDiagnosticsEnabled(true);
    const beforeScopes = SceneScope.aliveCount;
    const scope = new SceneScope();
    const col = new SceneRenderStatsCollector('town', 'u09');
    const recorder = new PerformanceRecorder();
    recorder.start(30, { collector: col });
    for (let i = 0; i < 12; i++) {
      col.recordFrameTimed({ rawIntervalMs: 16.6, simulationDtMs: 16.6, frameTimestamp: i * 16.6, boundary: null }, 1, 0.5, 0.2);
    }
    recorder.onSceneChange('home');
    expect(recorder.isRecording).toBe(false);
    expect(recorder.getReports()[0].sceneId).toBe('town');
    expect(recorder.getReports()[0].reason).toBe('scene-changed');
    scope.dispose();
    expect(SceneScope.aliveCount).toBe(beforeScopes);
  });

  it('U10: 正式环境拒绝禁用隔离开关；测试会话异常退出 finally 自动恢复', async () => {
    setDiagnosticIsolationAllowed(false);
    expect(() => setIsolationSwitch('bus', false)).toThrow(/disabled in production/i);

    setDiagnosticIsolationAllowed(true);
    await expect(
      withPerformanceIsolation({ bus: false, npcRender: false }, async () => {
        expect(isAnyIsolationActive()).toBe(true);
        expect(isIsolationSwitchEnabled('bus')).toBe(false);
        expect(isIsolationSwitchEnabled('npcRender')).toBe(false);
        throw new Error('aborted');
      }),
    ).rejects.toThrow('aborted');

    expect(isAnyIsolationActive()).toBe(false);
    expect(isIsolationSwitchEnabled('bus')).toBe(true);
    expect(isIsolationSwitchEnabled('npcRender')).toBe(true);
  });
});
