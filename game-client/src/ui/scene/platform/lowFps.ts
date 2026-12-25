import { GAME_SETTINGS_CONSTRAINTS as limits, isLowFpsThreshold, LOW_FPS_SCENES, type LowFpsReport } from '../../../../../shared/gm/gameSettings';
import { CSRF_HEADER, CSRF_VALUE } from '../../../../../shared/protocol';

export const FPS_WINDOW_MS = 500;
type Scene = LowFpsReport['scene'];

/** Only approved labels can leave the browser. An unknown view never contributes its name or URL. */
export function reportScene(scene: string): Scene {
  return LOW_FPS_SCENES.find(value => value === scene) ?? 'other';
}

/** A single page owns the cooldown. A HUD, focus or config boundary clears the partial run only. */
export class LowFpsEpisodes {
  private duration = 0;
  private frames = 0;
  private minimum = Infinity;
  private scene?: Scene;
  private threshold = 0;
  private armed = true;
  private nextAllowed = 0;

  interrupt(): void {
    this.frames = this.duration = 0;
    this.minimum = Infinity;
  }

  /** Evaluate complete windows before any display rounding. All times use the monotonic rAF clock. */
  observe(scene: Scene, threshold: number, frames: number, elapsedMs: number, now: number): LowFpsReport | null {
    if (!isLowFpsThreshold(threshold) ||
        !Number.isInteger(frames) || frames <= 0 || !Number.isFinite(now) || !Number.isFinite(elapsedMs) ||
        elapsedMs < FPS_WINDOW_MS || elapsedMs >= limits.lowFpsDurationMs + FPS_WINDOW_MS) {
      this.interrupt();
      return null;
    }
    if (scene !== this.scene || threshold !== this.threshold) {
      this.interrupt();
      this.scene = scene;
      this.threshold = threshold;
    }
    const rate = frames * 1000 / elapsedMs;
    if (rate >= threshold) {
      this.interrupt();
      this.armed = true;
      return null;
    }
    if (!this.armed) return null;
    this.frames += frames;
    this.duration += elapsedMs;
    this.minimum = Math.min(this.minimum, rate);
    if (this.duration < limits.lowFpsDurationMs || now < this.nextAllowed) return null;
    const avgFps = this.frames * 1000 / this.duration;
    const report = {
      scene, threshold, avgFps, minFps: Math.min(avgFps, this.minimum), durationMs: Math.floor(this.duration),
    };
    this.interrupt();
    if (report.durationMs > 120_000 || avgFps >= threshold) return null;
    this.armed = false;
    this.nextAllowed = now + limits.lowFpsCooldownMs;
    return report;
  }
}

/** Best effort only. No gameplay side effects, response processing, retry queue or persistence. */
export async function postLowFps(apiRoot: string, report: LowFpsReport): Promise<void> {
  try {
    await fetch(new URL('diagnostics/low-fps', apiRoot), {
      method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
      referrerPolicy: 'no-referrer', cache: 'no-store',
      headers: { 'content-type': 'application/json', [CSRF_HEADER]: CSRF_VALUE },
      body: JSON.stringify(report),
    });
  } catch { /* An unreachable diagnostics endpoint must not change the game session. */ }
}
