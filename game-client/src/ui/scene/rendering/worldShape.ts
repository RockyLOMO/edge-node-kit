import type { ResolvedWorldShape } from '../../../core/scene/navigation/entityGeometry';

/** Geometry already includes placement, rotation and mirroring. Keep the exact
 * vertices instead of replacing a slanted collider with its bounding box. */
export function worldShapeMarkup(shape: ResolvedWorldShape, paint: string): string {
  if (shape.kind === 'circle') return `<circle cx="${shape.cx}" cy="${shape.cy}" r="${shape.r}" ${paint}/>`;
  return `<polygon points="${shape.points.map(p => `${p.x},${p.y}`).join(' ')}" ${paint}/>`;
}
