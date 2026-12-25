import type { NavGrid, Vec2 } from '../../home/roomNav';
import { stepDraggedMotion, type ActorMotion, type MotionCollisionContext, type StallGridSwitch } from './actorMovement';
import { perspectiveSpeedScale } from './biomechanics';
import { ACTOR_WALK_SPEED } from '../navigation/spatialAnchors';
import type { EntityNavGrid } from '../navigation/entityNav';

/** Pull an actor toward the hand target at the indoor walk limit, through the standard sweep. */
export function stepIndoorHandHold(
  motion: ActorMotion,
  target: Vec2,
  dtMs: number,
  grid: NavGrid,
  collision: MotionCollisionContext,
): number {
  const dx = target.x - motion.x;
  const dy = target.y - motion.y;
  const distance = Math.hypot(dx, dy);
  if (distance <= 4) {
    return stepDraggedMotion(motion, { x: 0, y: 0 }, dtMs, { grid, collision }).moved;
  }
  const step = Math.min(distance, ACTOR_WALK_SPEED * 1.15 * perspectiveSpeedScale(dx, dy) * dtMs / 1000);
  return stepDraggedMotion(motion, { x: dx / distance * step, y: dy / distance * step }, dtMs, { grid, collision }).moved;
}

export function indoorStallFallback(
  nav: EntityNavGrid,
  candidates: readonly Vec2[],
  canStand: (point: Vec2) => boolean,
): StallGridSwitch {
  const standable: Vec2[] = [];
  const legal = (point: Vec2) => !nav.isInflatedBlocked(point) && canStand(point);
  for (const point of candidates) {
    if (legal(point)) {
      standable.push(point);
      continue;
    }
    findStand: for (let radius = 2; radius <= 20; radius += 2) {
      const samples = Math.max(8, Math.round(Math.PI * radius / 2));
      for (let index = 0; index < samples; index++) {
        const angle = 2 * Math.PI * index / samples;
        const candidate = { x: point.x + Math.cos(angle) * radius, y: point.y + Math.sin(angle) * radius };
        if (legal(candidate)) {
          standable.push(candidate);
          break findStand;
        }
      }
    }
  }
  return { grid: nav.inflated, candidates: standable.length ? standable : undefined };
}
