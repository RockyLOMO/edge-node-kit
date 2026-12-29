export interface SceneDepthOrder {
  /** Ground contact in the projected world coordinate system, before the camera transform. */
  readonly sortY: number;
  readonly priority?: number;
  readonly order: number;
}

export function compareSceneDepth(a: SceneDepthOrder, b: SceneDepthOrder): number {
  return a.sortY - b.sortY
    || (a.priority ?? 0) - (b.priority ?? 0)
    || a.order - b.order;
}

/**
 * Pixi `zIndex` 对 compareSceneDepth 三级键 (sortY, priority, order) 的无损单值编码：
 * Pixi sortableChildren 只按 zIndex 排，直接用 `sortY + priority*0.01` 会丢掉 order 与 priority 精度，
 * 导致同 sortY 的货架/冷柜外壳盖住自家 SKU 商品。此处按位段打包成安全整数，字典序严格等价于 compareSceneDepth。
 * 位段：sortY 精度 0.1（×1e9）> priority∈[-50,500]（×1e5，偏移 +50）> order∈[0,99999]（DOM 兄弟序号）。
 */
export function sceneDepthZIndex(sortY: number, priority = 0, order = 0): number {
  const s = Math.round((Number.isFinite(sortY) ? sortY : 0) * 10);
  const p = Math.max(-50, Math.min(500, Math.round(Number.isFinite(priority) ? priority : 0))) + 50;
  const o = Math.max(0, Math.min(99_999, Math.round(Number.isFinite(order) ? order : 0)));
  return s * 1_000_000_000 + p * 100_000 + o;
}

export interface ProjectedOccluder extends SceneDepthOrder {
  readonly x: number;
  readonly y: number;
  readonly bounds: { readonly offsetX: number; readonly offsetY: number; readonly width: number; readonly height: number };
}

/** Projection and depth must both agree. A low canopy behind the actor does not cover a face. */
export function occludesProjection(front: ProjectedOccluder, subject: ProjectedOccluder): boolean {
  if (compareSceneDepth(front, subject) <= 0) return false;
  const a = front.bounds, b = subject.bounds;
  const dx = subject.x + b.offsetX - front.x - a.offsetX;
  const dy = subject.y + b.offsetY - front.y - a.offsetY;
  return dx < a.width && dy < a.height && dx > -b.width && dy > -b.height;
}

/** Anchor an independently drawn span to the middle of its real floor contact. */
export function groundSpanSortY(fromY: number, toY: number): number {
  return (fromY + toY) / 2;
}

/** A pocket door sorts by the span still exposed, never by the hidden glass. */
export function slidingLeafSortY(edge: number, seam: number, travelY: number, openness: number): number {
  const exposed = Math.max(0, Math.abs(seam - edge) - Math.abs(travelY) * Math.max(0, Math.min(1, openness)));
  return groundSpanSortY(edge, edge + Math.sign(seam - edge) * exposed);
}
