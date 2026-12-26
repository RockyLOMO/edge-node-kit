export type CameraProjectionAttr = 'viewBox' | 'transform';

export interface CameraSettledProbeArgs {
  sel: string;
  attr: CameraProjectionAttr;
  minStableFrames?: number;
  windowFrames?: number;
}

/**
 * 浏览器内单窗口镜头稳定探测（T01）：
 * - 仅同一 connected 节点且投影属性语法/数值有效、连续 minStableFrames 帧不变时才返回 true；
 * - 节点缺失、断开、重建或属性无效时立即将稳定计数清零；
 * - 超过内部观察窗口 windowFrames 仍未稳定时返回 false，交由外层等待继续检查或产生明确超时错误，绝不超时返回 true。
 * 注意：此函数会被注入到浏览器上下文执行，函数体内使用独立 function 声明保持自包含，避免编译期闭包/辅助函数名污染。
 */
export function probeCameraSettledOnce(args: CameraSettledProbeArgs): Promise<boolean> {
  const minStableFrames = args.minStableFrames ?? 3;
  const windowFrames = args.windowFrames ?? 120;

  function isValidAttr(raw: string | null | undefined): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (args.attr === 'viewBox') {
      const parts = trimmed.split(/[\s,]+/);
      if (parts.length !== 4) return null;
      const nums = parts.map((p) => Number(p));
      if (!nums.every((n) => Number.isFinite(n))) return null;
      if (nums[2] <= 0 || nums[3] <= 0) return null;
      return trimmed;
    }
    const lower = trimmed.toLowerCase();
    if (lower === 'none' || /\b(?:nan|infinity)\b/i.test(trimmed)) return null;
    const fnPattern = /(?:translate(?:3d|x|y)?|scale(?:3d|x|y)?|rotate|skew[xy]?|matrix(?:3d)?)\(([^()]+)\)/gi;
    let count = 0;
    const stripped = trimmed.replace(fnPattern, (_full, inner: string) => {
      count += 1;
      const tokens = inner.split(',');
      if (!tokens.length) return 'INVALID';
      for (const token of tokens) {
        const cleaned = token.trim().replace(/(?:px|%|deg|rad|grad|turn|rem|em)$/i, '');
        if (!cleaned || !Number.isFinite(Number(cleaned))) return 'INVALID';
      }
      return '';
    });
    if (count === 0 || stripped.trim() !== '') return null;
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && !CSS.supports('transform', trimmed)) {
      return null;
    }
    return trimmed;
  }

  function read(): { node: Element | null; value: string | null } {
    const node = document.querySelector(args.sel);
    if (!node || !node.isConnected) return { node: null, value: null };
    const raw = args.attr === 'viewBox' ? node.getAttribute('viewBox') : (node as HTMLElement).style?.transform;
    // A camera can keep its base viewBox fixed while moving the SVG over the stage.
    // Count stable frames only after it has committed the actual viewport again.
    const camera = args.attr === 'viewBox' ? node.getAttribute('data-camera-rect') : null;
    if (camera !== null && raw !== camera) return { node: null, value: null };
    const valid = isValidAttr(raw);
    return { node: valid !== null ? node : null, value: valid };
  }

  return new Promise<boolean>((resolve) => {
    let last = read();
    let stable = 0;
    let frames = 0;
    function tick() {
      frames += 1;
      const now = read();
      if (now.node !== null && now.node === last.node && now.value !== null && now.value === last.value) {
        stable += 1;
      } else {
        stable = 0;
      }
      last = now;
      if (stable >= minStableFrames) {
        resolve(true);
        return;
      }
      if (frames >= windowFrames) {
        resolve(false);
        return;
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  });
}
