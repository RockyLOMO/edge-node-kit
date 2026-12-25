/**
 * 61 号 §4：全场景共享性能 Debug 浮层（精简 / 详细 / 录制 / 关闭四状态）。
 *
 * - 默认关闭，仅当前会话有效，刷新或退出账号恢复关闭；
 * - 入口在家长中心「设置 → 开发者调试 → 性能监控」（保留家长验证）；
 *   PC F3 仅在开发模式或家长已解锁会话且焦点不在输入框时切换；
 * - 精简模式 ~180×48px（左上安全区），详细模式 ≤320×360px 可滚动；
 * - 关闭后零 timer、零 observer、零逐帧采样、零 DOM 扫描；无独立世界 RAF；
 * - 所有按钮 ≥44px 触控热区，被动区域 pointer-events: none。
 */
import { h } from '../../dom';
import {
  getRenderDebugFastSnapshot,
  getRegisteredCollectors,
  isRenderDiagnosticsEnabled,
  resetRenderDiagnostics,
  setRenderDiagnosticsEnabled,
  type SceneRenderStatsSnapshot,
} from '../rendering/renderDiagnostics';
import {
  sharedPerformanceRecorder,
  type RecordingDurationSec,
} from './performanceRecorder';

export type PerfOverlayMode = 'off' | 'compact' | 'detail';

const REFRESH_MS = 500;

class PerformanceOverlayController {
  private mode: PerfOverlayMode = 'off';
  private unlockedByParent = false;
  private root: HTMLElement | null = null;
  private timerId: number | null = null;
  private keyListenerBound = false;
  private lastSceneId = '';
  private copyFallbackEl: HTMLTextAreaElement | null = null;
  private windowApiWired = false;

  get currentMode(): PerfOverlayMode {
    return this.mode;
  }

  get isUnlocked(): boolean {
    if (this.unlockedByParent) return true;
    return typeof import.meta !== 'undefined' && Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
  }

  unlockFromParent(): void {
    this.unlockedByParent = true;
    this.ensureKeyShortcut();
    this.wireWindowApi();
  }

  /** 刷新或退出账号时调用，恢复默认关闭状态 */
  resetForSession(): void {
    this.unlockedByParent = false;
    sharedPerformanceRecorder.reset();
    this.setMode('off');
    this.detachKeyShortcut();
  }

  setMode(next: PerfOverlayMode): void {
    this.wireWindowApi();
    if (next === 'off') {
      this.mode = 'off';
      this.stopTimer();
      this.removeRoot();
      if (!sharedPerformanceRecorder.isRecording) {
        setRenderDiagnosticsEnabled(false);
      }
      return;
    }
    this.mode = next;
    if (!isRenderDiagnosticsEnabled()) {
      setRenderDiagnosticsEnabled(true);
    }
    this.ensureKeyShortcut();
    this.ensureRoot();
    this.render();
    this.startTimer();
  }

  startRecording(durationSec: RecordingDurationSec = 30): boolean {
    this.wireWindowApi();
    const ok = sharedPerformanceRecorder.start(durationSec);
    if (ok && this.mode === 'detail') {
      // 录制时默认收起详细面板避免污染基线
      this.setMode('compact');
    } else if (ok && this.mode === 'off') {
      this.setMode('compact');
    } else {
      this.render();
    }
    return ok;
  }

  stopRecording(): void {
    sharedPerformanceRecorder.stop('manual-stop');
    this.render();
  }

  onSceneChanged(sceneId: string): void {
    // Wire the opt-in console recorder without enabling sampling or mounting an overlay.
    this.wireWindowApi();
    if (this.lastSceneId && this.lastSceneId !== sceneId) {
      sharedPerformanceRecorder.onSceneChange(sceneId);
    }
    this.lastSceneId = sceneId;
    if (this.mode !== 'off') this.render();
  }

  dispose(): void {
    this.stopTimer();
    this.removeRoot();
    this.detachKeyShortcut();
  }

  private wireWindowApi(): void {
    if (this.windowApiWired || typeof window === 'undefined' || !window.__xiaowangRenderDebug) return;
    this.windowApiWired = true;
    const api = window.__xiaowangRenderDebug;
    api.startRecording = (sec?: 30 | 60) => sharedPerformanceRecorder.start(sec ?? 30);
    api.stopRecording = (reason?: string) => sharedPerformanceRecorder.stop(reason ?? 'console');
    api.exportRecording = (idx?: number) => sharedPerformanceRecorder.exportLatestJson(idx ?? -1);
  }

  private ensureKeyShortcut(): void {
    if (this.keyListenerBound || typeof window === 'undefined') return;
    this.keyListenerBound = true;
    window.addEventListener('keydown', this.handleKeyDown);
  }

  private detachKeyShortcut(): void {
    if (!this.keyListenerBound || typeof window === 'undefined') return;
    this.keyListenerBound = false;
    window.removeEventListener('keydown', this.handleKeyDown);
  }

  private handleKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== 'F3') return;
    if (!this.isUnlocked) return;
    const target = ev.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
      return;
    }
    ev.preventDefault();
    const order: PerfOverlayMode[] = ['off', 'compact', 'detail'];
    const idx = order.indexOf(this.mode);
    this.setMode(order[(idx + 1) % order.length]);
  };

  private startTimer(): void {
    if (this.timerId !== null || typeof window === 'undefined') return;
    this.timerId = window.setInterval(() => {
      if (this.mode === 'off') {
        this.stopTimer();
        return;
      }
      this.render();
    }, REFRESH_MS);
  }

  private stopTimer(): void {
    if (this.timerId !== null && typeof window !== 'undefined') {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  private ensureRoot(): void {
    if (this.root && this.root.isConnected) return;
    if (typeof document === 'undefined' || !document.body) return;
    const el = h('div', {
      class: 'perf-overlay',
      'data-perf-overlay': 'true',
      role: 'region',
      'aria-label': '性能监控面板',
    });
    document.body.appendChild(el);
    this.root = el;
  }

  private removeRoot(): void {
    this.copyFallbackEl = null;
    if (this.root) {
      this.root.remove();
      this.root = null;
    }
  }

  private pickActiveScene(): SceneRenderStatsSnapshot | null {
    const snap = getRenderDebugFastSnapshot();
    return snap.scenes.at(-1) ?? null;
  }

  private fpsTone(fps: number | null): string {
    if (fps === null) return 'na';
    if (fps >= 58) return 'good';
    if (fps >= 45) return 'warn';
    return 'bad';
  }

  private async exportLatest(): Promise<void> {
    const json = sharedPerformanceRecorder.exportLatestJson(-1);
    if (!json) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(json);
        return;
      } catch {
        /* fallback below */
      }
    }
    this.showCopyFallback(json);
  }

  private showCopyFallback(json: string): void {
    if (!this.root) return;
    if (!this.copyFallbackEl) {
      this.copyFallbackEl = h('textarea', {
        class: 'perf-export-text',
        readonly: 'true',
        rows: '5',
        'aria-label': '性能报告 JSON（可全选复制）',
      }) as HTMLTextAreaElement;
    }
    this.copyFallbackEl.value = json;
    if (!this.copyFallbackEl.isConnected) this.root.appendChild(this.copyFallbackEl);
    this.copyFallbackEl.select();
  }

  private render(): void {
    const root = this.root;
    if (!root || this.mode === 'off') return;
    root.dataset.mode = this.mode;
    const rec = sharedPerformanceRecorder.getState();
    const scene = this.pickActiveScene();
    const fps = scene?.avgFps ?? null;
    const p95 = scene?.rawFrameIntervalMs?.count ? scene.rawFrameIntervalMs.p95 : null;
    const low1 = scene?.low1Fps ?? null;
    const slow = scene ? scene.slowFrames.over50ms + scene.slowFrames.over100ms : 0;

    if (this.mode === 'compact') {
      const compactBtn = h(
        'button',
        {
          type: 'button',
          class: `perf-compact-chip is-${this.fpsTone(fps)}`,
          onclick: () => this.setMode('detail'),
          'aria-label': '展开详细性能监控',
        },
        h('span', { class: 'perf-compact-fps' }, fps === null ? 'FPS NA' : `${fps.toFixed(1)} FPS`),
        h(
          'span',
          { class: 'perf-compact-sub' },
          rec.status === 'recording'
            ? `REC ${Math.ceil(rec.remainingMs / 1000)}s`
            : `P95 ${p95 === null ? 'NA' : `${p95.toFixed(1)}ms`}${slow > 0 ? ` · !${slow}` : ''}`,
        ),
      );
      root.replaceChildren(compactBtn);
      return;
    }

    const fmt = (v: number | null | undefined, unit = ''): string =>
      v === null || v === undefined || !Number.isFinite(v) ? 'NA' : `${v.toFixed(1)}${unit}`;

    const topSpans = (scene?.spans ?? []).slice(0, 6);
    const collectorsCount = getRegisteredCollectors().length;

    const panel = h(
      'div',
      { class: 'perf-detail-card' },
      h(
        'div',
        { class: 'perf-detail-head' },
        h('strong', null, `Perf · ${scene?.sceneId || '—'}`),
        h(
          'div',
          { class: 'perf-detail-actions' },
          h('button', { type: 'button', class: 'perf-btn', onclick: () => this.setMode('compact') }, '收起'),
          h('button', { type: 'button', class: 'perf-btn', onclick: () => this.setMode('off') }, '关闭'),
        ),
      ),
      h(
        'div',
        { class: 'perf-grid' },
        h('div', null, `FPS: ${fps === null ? 'NA' : fps.toFixed(1)}`),
        h('div', null, `1% Low: ${low1 === null ? 'NA' : low1.toFixed(1)}`),
        h('div', null, `P95 raw: ${fmt(p95, 'ms')}`),
        h('div', null, `P99 raw: ${fmt(scene?.rawFrameIntervalMs?.count ? scene.rawFrameIntervalMs.p99 : null, 'ms')}`),
        h('div', null, `JS P95: ${fmt(scene?.scriptDurationMs?.count ? scene.scriptDurationMs.p95 : null, 'ms')}`),
        h('div', null, `Flush P95: ${fmt(scene?.flushDurationMs?.count ? scene.flushDurationMs.p95 : null, 'ms')}`),
        h('div', null, `>50ms: ${scene?.slowFrames.over50ms ?? 0}`),
        h('div', null, `>100ms: ${scene?.slowFrames.over100ms ?? 0}`),
        h('div', null, `实体: ${scene?.visibleEntityCount ?? 0}/${scene?.totalEntityCount ?? 0}`),
        h('div', null, `裁剪: ${scene?.culledEntityCount ?? 0}`),
        h('div', null, `RAF/Scope: ${scene?.activeWorldRafCount ?? 0}/${scene?.activeScopeCount ?? 0}`),
        h('div', null, `节点/SVG: ${scene?.domNodeCount ?? 0}/${scene?.svgElementCount ?? 0}`),
        h('div', null, `采集器: ${collectorsCount}`),
        h('div', null, `60Hz 基准 · ${typeof window !== 'undefined' ? `${window.innerWidth}×${window.innerHeight}@${window.devicePixelRatio || 1}` : 'NA'}`),
      ),
      topSpans.length > 0
        ? h(
            'div',
            { class: 'perf-spans' },
            h('div', { class: 'perf-sub-title' }, '模块耗时 Top'),
            ...topSpans.map((sp) =>
              h('div', { class: 'perf-span-row' }, `${sp.id}: avg ${sp.avgInclusiveMs.toFixed(2)}ms (excl ${sp.avgExclusiveMs.toFixed(2)}ms) ×${sp.count}`),
            ),
          )
        : null,
      h(
        'div',
        { class: 'perf-rec-row' },
        rec.status === 'recording'
          ? h('button', { type: 'button', class: 'perf-btn is-danger', onclick: () => this.stopRecording() }, `停止录制 (${Math.ceil(rec.remainingMs / 1000)}s)`)
          : h(
              'div',
              { class: 'perf-rec-btns' },
              h('button', { type: 'button', class: 'perf-btn', onclick: () => this.startRecording(30) }, '录 30s'),
              h('button', { type: 'button', class: 'perf-btn', onclick: () => this.startRecording(60) }, '录 60s'),
              h('button', { type: 'button', class: 'perf-btn', onclick: () => resetRenderDiagnostics() }, '重置'),
              rec.reportCount > 0
                ? h('button', { type: 'button', class: 'perf-btn', onclick: () => void this.exportLatest() }, `导出(${rec.reportCount})`)
                : null,
            ),
      ),
    );
    root.replaceChildren(panel);
    if (this.copyFallbackEl?.value) root.appendChild(this.copyFallbackEl);
  }
}

export const performanceOverlay = new PerformanceOverlayController();
