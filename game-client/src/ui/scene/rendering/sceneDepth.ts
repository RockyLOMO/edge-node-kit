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
