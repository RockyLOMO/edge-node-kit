import type { Vec2 } from '../../home/roomNav';

/** 0..1 平滑起步、平滑停稳的三次缓动（地面推车滚动专用，不弹跳、不缩放）。 */
export function smoothstep01(t: number): number {
  if (!Number.isFinite(t) || t <= 0) return 0;
  if (t >= 1) return 1;
  return t * t * (3 - 2 * t);
}

export function cartGlidePoint(from: Vec2, to: Vec2, elapsedMs: number, durationMs: number): { x: number; y: number; done: boolean } {
  const done = durationMs <= 0 || elapsedMs >= durationMs;
  const k = durationMs <= 0 ? 1 : smoothstep01(elapsedMs / durationMs);
  return {
    x: from.x + (to.x - from.x) * k,
    y: from.y + (to.y - from.y) * k,
    done,
  };
}
