/**
 * 角度工具（断言层共用）：最短弧角度差，360° 回卷不炸。
 * 独立成模块，避免 assertions/index.ts 与具体检测器（continuity.ts）互相 import 形成循环依赖。
 */
export function shortestAngleDeltaDeg(a: number, b: number): number {
  let diff = ((b - a + 180) % 360 + 360) % 360 - 180;
  if (diff === -180) diff = 180;
  return diff;
}
