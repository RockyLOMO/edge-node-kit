import { isPixelPassable, type NavGrid, type NavMask, type Vec2 } from '../../home/roomNav';
import { collisionIgnoreFor, stepActorMotion, type ActorMotion, type MotionCollisionContext } from '../movement/actorMovement';
import { actorColliderOf, canOccupy, isSegmentClear, sweepQueryBounds, type ActorFootprint } from '../navigation/collision';
import { buildApproachCandidates } from '../navigation/spatialAnchors';

/** Only an open, stationary vehicle may provide this link. It is never part of the pedestrian graph. */
export interface TransitDoor {
  readonly boarding: Vec2;
  readonly threshold: Vec2;
  readonly tolerance: number;
  /** Registered pavement stands for a cancelled crossing if another traveller took the original one. */
  readonly refuges?: readonly Vec2[];
}

const near = (p: Vec2, q: Vec2, tolerance: number) => Math.hypot(p.x - q.x, p.y - q.y) <= tolerance;

export type PassageStage = 'entering' | 'atDoor' | 'returning' | 'returned';

/** Retry under the host's visible time. A closed door always invalidates the current attempt. */
export const nextTransitRetry = (previous = 125): number => Math.min(2000, previous * 2);

/**
 * Own the existing actor for the last, reversible step. Follow the real path with the normal
 * stride, collision sweeps, dynamic actor registry and frame trace. No timer grants arrival.
 */
export class TransitDoorPassage {
  private stage: PassageStage = 'entering';
  private retryIn = 0;
  private delay?: number;

  private constructor(private readonly actor: ActorMotion, readonly door: TransitDoor) {}

  static begin(actor: ActorMotion, door: TransitDoor): TransitDoorPassage | null {
    if (actor.path.length || !near(actor, door.boarding, door.tolerance)) return null;
    return new TransitDoorPassage(actor, door);
  }

  get state(): PassageStage { return this.stage; }

  atDoor(open: TransitDoor | null): boolean {
    return this.stage === 'atDoor' && !!open && near(this.actor, open.threshold, open.tolerance);
  }

  cancel(): void {
    if (this.stage === 'returned' || this.stage === 'returning') return;
    this.actor.path = [];
    this.stage = near(this.actor, this.door.boarding, this.door.tolerance) ? 'returned' : 'returning';
  }

  step(dtMs: number, open: TransitDoor | null, grid: NavGrid, collision?: MotionCollisionContext, groundSpeed?: number): PassageStage {
    if (!open || !near(open.threshold, this.door.threshold, this.door.tolerance)) this.cancel();
    if (this.stage === 'atDoor' || this.stage === 'returned' || dtMs <= 0) return this.stage;
    const retreat = this.stage === 'returning';
    const actor = this.actor;
    if (!actor.path.length && retreat && collision) {
      if ((this.retryIn -= dtMs) <= 0) {
        const landing = transitLanding({
          threshold: actor, alight: this.door.boarding, waiting: this.door.refuges ?? [], grid,
          collision: { ...collision, ignoreInstanceIds: collisionIgnoreFor(actor, collision) },
        }, false);
        if (landing) actor.path = [landing.point];
        else {
          this.delay = nextTransitRetry(this.delay);
          this.retryIn = this.delay;
        }
      }
      if (!actor.path.length) {
        stepActorMotion(actor, dtMs, { grid, collision });
        return this.stage;
      }
    }
    if (!actor.path.length) actor.path = [retreat ? this.door.boarding : this.door.threshold];
    const target = actor.path[0];
    const result = stepActorMotion(actor, dtMs, { grid, collision, groundSpeed, allowNearArrival: false });
    if (result.arrived && near(actor, target, this.door.tolerance)) {
      this.stage = retreat ? 'returned' : 'atDoor';
    } else if (result.blocked && retreat) {
      actor.path = []; // An arriving pedestrian invalidated our stand. Recheck from the actual feet.
    } else if (result.blocked) {
      // A pedestrian entered the link. Return under collision control before handing back free walking.
      this.cancel();
    }
    return this.stage;
  }
}

export interface TransitLanding {
  readonly point: Vec2;
  readonly companion?: Vec2;
}

export interface TransitPlatform {
  readonly threshold: Vec2;
  readonly alight: Vec2;
  readonly waiting: readonly Vec2[];
  readonly grid: NavGrid;
  readonly mask?: NavMask;
  readonly collision: MotionCollisionContext;
  readonly companion?: ActorFootprint;
}

/**
 * Choose the whole party atomically. A free endpoint across another passenger or wall is
 * not an exit. The optional second row is one standard approach ring, still on this platform.
 */
export function transitLanding(platform: TransitPlatform, nearby: boolean, reserved: readonly TransitLanding[] = []): TransitLanding | null {
  const { threshold, alight, waiting, grid, mask, collision, companion } = platform;
  const { registry, mapId, footprint, ignoreInstanceIds } = collision;
  const stands = nearby ? buildApproachCandidates(alight, grid, waiting, mask) : [alight, ...waiting];
  const allocated = reserved.flatMap((landing, i) => [
    actorColliderOf({ id: 'rider:' + i, pos: landing.point, footprint }),
    ...(landing.companion ? [actorColliderOf({ id: 'companion:' + i, pos: landing.companion, footprint })] : []),
  ]);
  const usable = (point: Vec2, body: ActorFootprint) => {
    if (!isPixelPassable(grid, point.x, point.y, mask) ||
        (collision.segmentAllowed && !collision.segmentAllowed(threshold, point))) return false;
    const bounds = sweepQueryBounds(threshold, { x: point.x - threshold.x, y: point.y - threshold.y }, body);
    const obstacles = registry.queryMapColliders(mapId, bounds, { includeDynamic: true });
    const clear = (colliders: typeof obstacles) => canOccupy(point, body, colliders, ignoreInstanceIds) &&
      isSegmentClear(threshold, point, body, colliders, ignoreInstanceIds);
    return clear(obstacles) && clear(allocated);
  };
  for (const point of stands) {
    if (!usable(point, footprint)) continue;
    if (!companion) return { point };
    const passenger = actorColliderOf({ id: 'passenger', pos: point, footprint });
    for (let i = stands.length - 1; i >= 0; i--) {
      const pet = stands[i];
      if (canOccupy(pet, companion, [passenger]) && usable(pet, companion)) return { point, companion: pet };
    }
  }
  return null;
}
