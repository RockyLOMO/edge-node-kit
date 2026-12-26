import type { Vec2 } from '../../home/roomNav';
import { build2DNavGrid, isPixelWalkable } from '../../home/roomNav';
import { InteractionLifecycle, type InteractionVoicePort } from '../../interaction/lifecycle';
import { SeatSessionController, seatNodeFootY, type SeatSpec } from '../../interaction/seats';
import { EntityGeometryRegistry } from '../entityRegistry';
import type { ActionTransactionController } from '../interaction/actionTransaction';
import { PLAYER_FOOTPRINT, PET_FOOTPRINT } from '../movement/actorFootprints';
import { PlayerWalker, PetFollower } from '../movement/actorMovement';
import { buildEntityNavGrid } from '../navigation/entityNav';
import { occupancySlotKey, type OccupancyManager } from '../navigation/spatialAnchors';
import type { FacingDir, PetKind } from '../../types';

export interface TransitSeat {
  readonly id: string;
  readonly x: number;
  readonly surfaceY: number;
  readonly facing: FacingDir;
  /** Offset from the cushion to the aisle on either side of the row. */
  readonly approachY: number;
}

export interface TransitCabinMap {
  readonly width: number;
  readonly height: number;
  readonly floor: { x: number; y: number; width: number; height: number };
  readonly entry: Vec2;
  readonly companion: Vec2;
  readonly exit: Vec2;
  readonly seats: readonly TransitSeat[];
}

/** Stable seat indices are a projection of the simulation manifest, never another passenger list. */
export class TransitSeatProjection {
  readonly places: (string | null)[];
  constructor(capacity: number) {
    this.places = Array<string | null>(capacity).fill(null);
  }

  reconcile(riders: readonly string[], player: string, reserved: number | null): void {
    for (let i = 0; i < this.places.length; i++) {
      const id = this.places[i];
      if (id && (!riders.includes(id) || (id === player && reserved !== i))) this.places[i] = null;
    }
    if (reserved !== null && reserved >= 0 && reserved < this.places.length && !this.places[reserved] && riders.includes(player)) this.places[reserved] = player;
    for (const id of riders) {
      if (id === player || this.places.includes(id)) continue;
      const i = this.places.indexOf(null);
      if (i !== -1) this.places[i] = id;
    }
  }

  occupiedByOther(index: number, actorId: string): boolean {
    const id = this.places[index];
    return id !== null && id !== actorId;
  }
}

/** A stop request only authorises a walk to a real open door. Recheck the same stop on arrival. */
export class TransitExit<Stop extends string> {
  requested: Stop | null = null;
  private walkingTo: Stop | null = null;
  constructor(private readonly currentDoor: () => Stop | null, private readonly leave: (stop: Stop) => void) {}

  toggle(next: Stop | null): void {
    this.requested = this.requested ? null : next;
  }

  approach(session: TransitCabinSession, door: Vec2, manual = false): boolean {
    const stop = this.currentDoor();
    if (this.walkingTo && this.walkingTo !== stop) this.walkingTo = null;
    if (!stop || (!manual && stop !== this.requested)) return false;
    if (this.walkingTo === stop && session.walker.walking) return true;
    this.walkingTo = stop;
    const walking = session.walk(door, () => {
      if (this.walkingTo !== stop || this.currentDoor() !== stop) return;
      this.walkingTo = this.requested = null;
      this.leave(stop);
    });
    if (walking) this.requested = null;
    else this.walkingTo = null;
    return walking;
  }
}

interface TransitCabinOptions {
  readonly map: TransitCabinMap;
  readonly mapId: string;
  readonly actorId: string;
  readonly occupancy: OccupancyManager;
  readonly actions: ActionTransactionController;
  readonly voice?: InteractionVoicePort;
  readonly seats: TransitSeatProjection;
  readonly pet?: PetKind;
  readonly isCurrent: () => boolean;
  readonly onChange: () => void;
}

/** A moving room has local floor coordinates and shares its host's action tokens and clock. */
export class TransitCabinSession {
  readonly walker: PlayerWalker;
  readonly companion?: PetFollower;
  readonly chairs: readonly SeatSpec[];
  readonly seating: SeatSessionController;
  readonly geometry = new EntityGeometryRegistry();
  private disposed = false;

  constructor(private readonly o: TransitCabinOptions) {
    const { map, mapId, occupancy, actions, actorId } = o;
    const registry = this.geometry;
    const floor = map.floor;
    const bounds = build2DNavGrid({
      originX: floor.x, originY: floor.y, cellSize: 8,
      cols: Math.floor(floor.width / 8), rows: Math.floor(floor.height / 8), defaultWalkable: true,
    });
    this.chairs = map.seats.map(({ id, x, surfaceY, approachY, facing }) => {
      const defId = 'transit.cushion.' + facing + '.' + approachY;
      if (!registry.resolveDefinition(defId)) registry.registerDefinition({
        defId, assetId: 'transit.seat', origin: 'ground-anchor',
        colliders: [{ id: 'frame', mode: 'solid', group: 'seat', blocks: ['*'], shape: { kind: 'rect', cx: 0, cy: 4, w: 58, h: 24 } }],
        anchors: [
          { id: 'sit', kind: 'seat', point: { x: 0, y: seatNodeFootY(0) }, facing },
          { id: 'aisle', kind: 'approach', point: { x: 0, y: approachY } },
        ],
        placement: [], depthOffset: 0,
      });
      const instanceId = mapId + ':' + id;
      registry.registerInstance({ instanceId, defId, mapId, transform: { x, y: surfaceY, rotation: 0, scaleX: 1, scaleY: 1 } });
      return {
        id, instanceId, owner: { sceneId: mapId, kind: 'station', id }, surfaceY,
        noun: { en: 'Chair', zh: '座椅' }, seatKind: 'chair', voiceDefId: 'chair', visualSortY: surfaceY + 17,
      };
    });
    const grid = buildEntityNavGrid({ registry, mapId, bounds, footprint: PLAYER_FOOTPRINT }).inflated;
    this.walker = new PlayerWalker(map.entry, {
      grid, autoJog: false,
      actorYield: request => {
        if (request) return this.companion?.requestYield(request) ?? false;
        this.companion?.releaseYield();
        return false;
      },
    });
    this.walker.setCollisionContext({ registry, mapId, footprint: PLAYER_FOOTPRINT, actorId });
    if (o.pet) {
      const petGrid = buildEntityNavGrid({ registry, mapId, bounds, footprint: PET_FOOTPRINT }).inflated;
      this.companion = new PetFollower(map.companion, { species: o.pet, grid: petGrid });
      this.companion.setCollisionContext({ registry, mapId, footprint: PET_FOOTPRINT, actorId: actorId + ':pet' });
    }
    const walker = this.walker;
    const interaction = new InteractionLifecycle({
      occupancy, actions, voice: o.voice,
      walk: req => req.stand ? walker.walkToSpot(req.stand, {
        strictArrival: true, reachTolerance: req.reachTolerance, onCancel: req.onCancel,
        onUnreachable: req.onUnreachable, onArrive: req.onArrive,
      }) : 'unreachable',
    });
    this.seating = new SeatSessionController({
      actorId, occupancy, geometry: registry, mapId, grid: () => grid, interaction,
      isCurrent: () => !this.disposed && o.isCurrent(),
      isSeatTakenByOther: spec => o.seats.occupiedByOther(this.chairs.indexOf(spec), actorId),
      actor: {
        get pos() { return walker.pos; },
        applySeated: seat => walker.setPose(seat.x, seat.y, seat.facing, { lock: true }),
        applyStanding: (at, facing) => walker.setPose(at.x, at.y, facing, { lock: false }),
      },
      onChange: o.onChange,
    });
    this.walkable = point => isPixelWalkable(grid, point.x, point.y);
  }

  readonly walkable: (point: Vec2) => boolean;

  get reservedSeat(): number | null {
    const i = this.chairs.findIndex(spec => this.o.occupancy.holderOf(occupancySlotKey(spec.owner, 'sit'))?.actorId === this.o.actorId);
    return i < 0 ? null : i;
  }

  choose(index: number): boolean {
    const spec = this.chairs[index];
    if (this.disposed || !this.o.isCurrent() || !spec || this.o.seats.occupiedByOther(index, this.o.actorId)) return false;
    if (this.seating.active?.spec === spec) {
      const stood = this.seating.standUp();
      if (stood) this.o.voice?.action?.({ actionGroupId: 'stand' });
      return stood;
    }
    if (this.reservedSeat === index) return true;
    return this.seating.sit(spec);
  }

  walk(point: Vec2, onArrive?: () => void): boolean {
    if (this.disposed || !this.o.isCurrent() || !this.walkable(point)) return false;
    this.seating.standUp();
    const status = this.walker.walkToSpot(point, { strictArrival: true, onArrive });
    return status === 'walking' || status === 'already_in_range';
  }

  tick(dtMs: number): void {
    if (this.disposed) return;
    this.walker.tick(dtMs);
    this.companion?.tick(dtMs, this.seating.active?.exitPoint ?? this.walker.pos, this.walker.facing);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.walker.cancel('scene');
    this.seating.standUp({ reposition: false });
    this.walker.setCollisionContext(undefined);
    this.companion?.setCollisionContext(undefined);
  }
}
