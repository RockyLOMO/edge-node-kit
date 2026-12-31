import { worldClock } from '../../../core/scene/clock/worldClock';
import type { Game } from '../../../game';
import { GAME_SETTINGS_CONSTRAINTS } from '../../../../../shared/gm/gameSettings';
import { h } from '../../dom';
import { onModalChange } from '../../feedback';
import { ORIENTATION_PAUSE_EVENT } from '../../platform/orientationGuard';
import type { FrameTimingInfo, ManagedRaf, SceneScope } from '../../scope';
import type { ShellScene } from '../../shell';
import { COMPACT_MAX_SAMPLES, computeAvgFps } from '../rendering/renderDiagnostics';
import { FPS_WINDOW_MS, LowFpsEpisodes, buildRelease, postLowFps, reportScene } from './lowFps';

const EMPTY = 'FPS —';
const episodes = new LowFpsEpisodes();

/** Read the top modal only at mount or on a modal transition, never in the frame loop. */
function visibleScene(scene: ShellScene): ReturnType<typeof reportScene> {
  const modal = document.getElementById('modal-root')?.lastElementChild?.firstElementChild;
  if (modal?.classList.contains('modal-star-phone')) return 'phone';
  if (modal?.classList.contains('kitchen66-shell')) return 'kitchen';
  return reportScene(scene);
}

/**
 * One read-only browser frame sample per visible game HUD. It also covers modal and
 * static scenes with no world clock. Never advances a simulation or enables profiling.
 */
export function mountGameFps(
  scope: SceneScope,
  game: Game,
  sceneId: ShellScene,
  opts: { reportable?: boolean } = {},
): void {
  const reportable = opts.reportable ?? true;
  const badge = h('div', { class: 'game-fps', 'data-game-fps': '', 'aria-live': 'off', text: EMPTY });
  const intervals: number[] = [];
  const generation = game.sessionGeneration;
  let elapsed = 0;
  let probe: ManagedRaf | undefined;
  let scene = visibleScene(sceneId);
  let display = false;
  let reporting = false;
  let threshold = 0;
  let suspended = false;
  let rotating = false;
  let focused = document.hasFocus();

  function canReport() {
    return focused && document.hasFocus() && document.visibilityState === 'visible' && navigator.onLine !== false
      && !suspended && !rotating && reportable && game.hasProfile && game.sessionGeneration === generation
      && game.account.canSync && !!game.account.user && !game.account.signingOut;
  }
  function resetWindow() {
    elapsed = 0;
    intervals.length = 0;
  }
  function interrupt() {
    resetWindow();
    episodes.interrupt();
    probe?.pause();
    probe?.resume();
  }
  function stop() {
    probe?.stop();
    probe = undefined;
    display = reporting = false;
    badge.remove();
    resetWindow();
    episodes.interrupt();
  }
  function sample(_dt: number, now: number, timing?: FrameTimingInfo) {
    const ms = timing?.rawIntervalMs;
    // Discard a suspended tab's first tick even when the browser skipped visibility events.
    if (!timing || timing.boundary || ms == null || !Number.isFinite(ms) || ms < 0 ||
        ms >= GAME_SETTINGS_CONSTRAINTS.lowFpsDurationMs) {
      resetWindow();
      episodes.interrupt();
      if (display && badge.textContent !== EMPTY) badge.textContent = EMPTY;
      return;
    }
    if (ms === 0) return;
    intervals.push(ms);
    elapsed += ms;
    if (elapsed < FPS_WINDOW_MS && intervals.length < COMPACT_MAX_SAMPLES) return;
    if (display) {
      const fps = computeAvgFps(intervals);
      const text = fps === null ? EMPTY : 'FPS ' + (fps < 1 ? '<1' : Math.round(fps));
      if (badge.textContent !== text) badge.textContent = text;
    }
    if (reporting && canReport() && !worldClock.syncing) {
      const report = episodes.observe(scene, threshold, intervals.length, elapsed, now);
      if (report) void postLowFps(game.account.api.root, { ...report, release: buildRelease() });
    } else {
      episodes.interrupt();
    }
    resetWindow();
  }
  function sync() {
    const { fps, lowFpsReport, lowFpsThreshold } = worldClock.settings.diagnostics;
    const enabled = lowFpsReport && canReport();
    if (suspended || rotating || document.visibilityState !== 'visible' || (!fps && !enabled)) {
      stop();
      return;
    }
    if (threshold !== lowFpsThreshold || reporting !== enabled) interrupt();
    threshold = lowFpsThreshold;
    reporting = enabled;
    if (display !== fps) {
      display = fps;
      if (display) {
        badge.textContent = EMPTY;
        document.body.appendChild(badge);
      } else badge.remove();
    }
    probe ??= scope.raf(sample);
  }

  scope.own(worldClock.onClockChange(sync));
  scope.own(game.account.subscribe(sync));
  scope.own(onModalChange(() => {
    const next = visibleScene(sceneId);
    if (next !== scene) {
      scene = next;
      interrupt();
    }
  }));
  scope.listen(document, 'visibilitychange', sync);
  scope.listen(window, 'blur', () => { focused = false; sync(); });
  scope.listen(window, 'focus', () => { focused = true; sync(); });
  scope.listen(window, 'offline', sync);
  scope.listen(window, 'online', sync);
  scope.listen(window, 'pagehide', () => { suspended = true; sync(); });
  scope.listen(window, 'pageshow', () => { suspended = false; focused = document.hasFocus(); sync(); });
  scope.listen(window, ORIENTATION_PAUSE_EVENT, (event: Event) => {
    rotating = !!(event as CustomEvent<{ paused?: boolean }>).detail?.paused;
    sync();
  });
  scope.own(stop);
  sync();
}
