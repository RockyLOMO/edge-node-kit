import { describe, expect, it } from 'vitest';
import { armGeometry, armReach, safeKnifeSupport, surfaceContact, toolGripPoint } from '../../../src/core/interaction/handGeometry';
import { eggPlane, soupPlane } from '../../../src/renderers/kitchen/materials';
import { kitchenUtensil } from '../../../src/renderers/kitchen/utensils';
import { nearestWorkbenchTarget } from '../../../src/ui/interaction/workbenchPointer';

describe('First person workbench geometry', () => {
  it('keeps the full immersed head in the liquid and the working hand on its handle throughout a sweep', () => {
    for (const name of ['spoon', 'ladle', 'slottedSpoon', 'whisk']) {
      const { head, gripOffset } = kitchenUtensil(name);
      const plane = name === 'whisk' ? eggPlane : soupPlane;
      const radius = name === 'whisk' ? 144 : 120;
      expect(head).toBeDefined();
      let furthest = 0;
      for (let i = 0; i < 36; i++) for (const r of [0, 96, 152, 290]) {
        const angle = Math.PI * i / 18;
        const input = { x: r * Math.cos(angle), y: r * Math.sin(angle) };
        const tip = surfaceContact(input, plane, head!, radius);
        for (const side of [-1, 1]) {
          for (const dir of [-1, 1]) {
            furthest = Math.max(furthest, Math.hypot((tip.x + side * head!.rx) / plane.rx, (tip.y + dir * head!.ry) / plane.ry));
          }
          const grip = toolGripPoint(tip, gripOffset, side === -1, 0);
          const { wrist, angle: turn } = armReach(side === -1 ? 'left' : 'right', grip, 44);
          expect(wrist.x - 44 * Math.sin(turn)).toBeCloseTo(tip.x + side * gripOffset[0]);
          expect(wrist.y + 44 * Math.cos(turn)).toBeCloseTo(tip.y + gripOffset[1]);
        }
      }
      expect(furthest).toBeLessThanOrEqual(1 + 1e-9);
      expect(furthest).toBeGreaterThan(.9);
    }
  });
  it('bends at a visible elbow and keeps the contact fixed when a wrist turns or swaps sides', () => {
    for (const point of [{ x: 590, y: 416 }, { x: 702, y: 204 }, { x: 590, y: 712 }]) {
      const a = armReach('right', point, 52, .21);
      const b = armReach('left', { x: 1180 - point.x, y: point.y }, 52, -.21);
      expect(a.elbow.x + b.elbow.x).toBeCloseTo(1180);
      expect(a.elbow.y).toBeCloseTo(b.elbow.y);
      expect(a.elbow.y).toBeLessThan(820);
      expect(a.wrist.x - 52 * Math.sin(a.angle)).toBeCloseTo(point.x);
      expect(a.wrist.y + 52 * Math.cos(a.angle)).toBeCloseTo(point.y);
      expect(a.wrist.x + b.wrist.x).toBeCloseTo(1180);
      expect((a.upper[1].x + a.upper[2].x) / 2).toBeCloseTo(a.elbow.x);
      expect((a.upper[1].y + a.upper[2].y) / 2).toBeCloseTo(a.elbow.y);
      const area = (a.elbow.x - a.shoulder.x) * (a.wrist.y - a.shoulder.y)
        - (a.elbow.y - a.shoulder.y) * (a.wrist.x - a.shoulder.x);
      expect(Math.abs(area)).toBeGreaterThan(1000);
    }
  });
  it('maintains consistent directed widths through cross-body reaches and every sleeve length', () => {
    for (const x of [236, 944]) for (const sleeve of ['none', 'short', 'mid', 'long'] as const) {
      for (const [wx, wy] of [[610, 440], [441, 523], [x, 862], ...[0, 590, 1180].flatMap(xx => [0, 410, 820].map(yy => [xx, yy]))]) {
        const g = armGeometry({ x, y: 862 }, { x: wx, y: wy }, sleeve);
        for (const points of [g.arm, g.sleeve]) {
          if (points.length === 0) { expect(sleeve).toBe('none'); continue; }
          for (let n = 0; n < 3; n++) {
            const a = points[n], b = points[5 - n];
            const width = (a.y - b.y) * g.direction.x - (a.x - b.x) * g.direction.y;
            expect(width).toBeGreaterThanOrEqual([103.99, 79.99, 53.99][n]);
          }
        }
      }
    }
  });
  it('mirrors only tool geometry and keeps support outside the blade sweep', () => {
    expect(toolGripPoint({ x: 590, y: 416 }, [155, -71], true, 0)).toEqual({ x: 435, y: 345 });
    for (const left of [true, false]) {
      const p = { x: 415, y: 398 };
      expect(Math.abs(safeKnifeSupport(p, p, left).y - p.y)).toBeGreaterThanOrEqual(102);
    }
  });
  it('uses the nearest legal drop contour, preferring the top layer on ties', () => {
    const target = { x: 0, y: 0, width: 96, height: 48, id: 'back' };
    expect(nearestWorkbenchTarget({ x: 60, y: 0 }, [target, { ...target, id: 'front', layer: 3 }])).toBe('front');
    expect(nearestWorkbenchTarget({ x: 61, y: 0 }, [target])).toBeUndefined();
  });
});

