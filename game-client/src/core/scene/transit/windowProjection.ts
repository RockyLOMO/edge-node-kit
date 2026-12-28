import type { Vec2 } from '../../home/roomNav';
import type { WorldBounds } from '../contracts';
import { computeWorldShapeAabb } from '../navigation/entityGeometry';

export interface WindowCamera extends Readonly<Vec2> {
  /** Continuous road tangent in radians, clockwise in the world's down-positive Y axis. */
  readonly heading: number;
}

export interface WindowLayout {
  readonly centerX: number;
  readonly baseY: number;
  /** Cabin units per world unit along the vehicle and across its left side. */
  readonly scale: number;
  readonly depthScale: number;
  readonly width: number;
  /** Visible distance from the vehicle centre, in world units. */
  readonly near: number;
  readonly far: number;
}

export interface WindowProjection {
  /** Ground plane affine transform [a, b, c, d, e, f]. */
  readonly matrix: readonly [number, number, number, number, number, number];
  /** World-space bounds of the viewing strip, before adding object extents. */
  readonly bounds: WorldBounds;
  project(x: number, y: number, halfWidth: number): Readonly<Vec2> & { readonly depth: number; readonly visible: boolean };
}

/**
 * Left-hand view, with the vehicle pointing right in the cabin. A road and an upright
 * object rooted on it use the same basis. Snapshot the pose, since the simulator mutates it.
 */
export function windowProjection(camera: WindowCamera, layout: WindowLayout): WindowProjection {
  const { x, y, heading } = camera;
  const { centerX, baseY, scale, depthScale, width, near, far } = layout;
  if (!(scale > 0 && depthScale > 0 && width > 0 && far >= near)) throw new RangeError('Invalid transit window layout');
  const cos = Math.cos(heading);
  const sin = Math.sin(heading);
  const half = width / (2 * scale);
  const corner = (along: number, depth: number): Vec2 => ({
    x: x + along * cos + depth * sin,
    y: y + along * sin - depth * cos,
  });
  // Allow only floating-point roundoff at the closed edges of a rotated window pane.
  const epsilon = 16 * Number.EPSILON * Math.max(1, Math.abs(x), Math.abs(y), half, Math.abs(near), Math.abs(far));
  return {
    matrix: [
      cos * scale, -sin * depthScale, sin * scale, cos * depthScale,
      centerX - (x * cos + y * sin) * scale, baseY + (x * sin - y * cos) * depthScale,
    ],
    bounds: computeWorldShapeAabb({
      kind: 'polygon',
      points: [corner(-half, near), corner(half, near), corner(half, far), corner(-half, far)],
    }),
    project(worldX, worldY, halfWidth) {
      const dx = worldX - x;
      const dy = worldY - y;
      const along = dx * cos + dy * sin;
      const depth = dx * sin - dy * cos;
      return {
        x: centerX + along * scale,
        y: baseY - depth * depthScale,
        depth,
        visible: depth >= near - epsilon && depth <= far + epsilon && Math.abs(along) <= half + halfWidth + epsilon,
      };
    },
  };
}
