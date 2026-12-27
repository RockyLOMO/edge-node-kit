import { describe, expect, it } from 'vitest';
import { isPixelPassable } from '../../../src/core/home/roomNav';
import { registryFromManifest } from '../../../src/core/scene/entityAudit';
import { EntityGeometryRegistry } from '../../../src/core/scene/entityRegistry';
import { busStopAnchors48 } from '../../../src/core/scene/town/townProps';
import { buildTownNavGrid, townEntityBuild, TOWN_PROFILE_PEDESTRIAN } from '../../../src/core/scene/town/townSceneDef';
import { BUS_VEHICLE, boardingDoor, busDoorAt, type BusAtDoor, type BusStopId } from '../../../src/core/scene/bus_company/busContracts';
import { createActorMotion } from '../../../src/core/scene/movement/actorMovement';
import { PLAYER_FOOTPRINT, PET_FOOTPRINT, NPC_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { ACTOR_WALK_SPEED, buildApproachCandidates } from '../../../src/core/scene/navigation/spatialAnchors';
import { transitLanding, TransitDoorPassage, type TransitDoor, type TransitPlatform } from '../../../src/core/scene/transit/transitDoor';

const stops = busStopAnchors48();
const grid = buildTownNavGrid();
const mask = grid.masks![TOWN_PROFILE_PEDESTRIAN];
const mapId = 'town';
const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

function platform(stop = stops[0], registry = new EntityGeometryRegistry()): TransitPlatform {
  return {
    threshold: busDoorAt({ ...stop.stopS, heading: 0 }), grid, mask,
    alight: stop.alight, waiting: [stop.wait, ...stop.queue],
    collision: { registry, mapId, footprint: PLAYER_FOOTPRINT, actorId: 'rider' },
  };
}

describe('74 · reversible transit doorway', () => {
  const registered = registryFromManifest(townEntityBuild());
  it.each(stops)('$id must be stationary, open and aligned before any threshold crossing', stop => {
    const bus: BusAtDoor = { id: 'bus_101', routeId: 'bus_1', ...stop.stopS, phase: 'boarding', doorOpen: true,
      atStop: stop.id as BusStopId, speed: 0, heading: 0 };
    const link = boardingDoor(bus, stop)!;
    expect(link.threshold).toEqual(busDoorAt(bus));
    expect(boardingDoor({ ...bus, doorOpen: false }, stop)).toBeNull();
    expect(boardingDoor({ ...bus, speed: .1 }, stop)).toBeNull();
    expect(boardingDoor({ ...bus, heading: Math.PI }, stop)).toBeNull();
    expect(boardingDoor({ ...bus, x: bus.x + BUS_VEHICLE.stopTolerance + 1 }, stop)).toBeNull();
    expect(TransitDoorPassage.begin(createActorMotion(stop.wait), link)).toBeNull();
    expect(isPixelPassable(grid, link.threshold.x, link.threshold.y, mask)).toBe(false);
    const actor = createActorMotion(stop.boarding);
    const passage = TransitDoorPassage.begin(actor, link)!;
    const p = platform(stop, registered);
    let samples = 0;
    for (; samples < 120 && !passage.atDoor(link); samples++) {
      const prior = { x: actor.x, y: actor.y };
      passage.step(50, link, grid, p.collision, ACTOR_WALK_SPEED);
      expect(distance(actor, prior)).toBeLessThanOrEqual(ACTOR_WALK_SPEED * .05 + .01);
      expect(actor.y).toBeLessThan(prior.y);
      expect(registered.getActor('rider')!.pos).toEqual({ x: actor.x, y: actor.y });
    }
    expect(samples).toBeGreaterThan(2);
    expect(passage.atDoor(link)).toBe(true);
    expect(distance(actor, link.threshold)).toBeLessThan(.01);
    expect(passage.atDoor(null)).toBe(false);
    registered.removeActor('rider');
    expect(isPixelPassable(grid, link.threshold.x, link.threshold.y, mask)).toBe(false);
    const result = transitLanding({ ...p, companion: PET_FOOTPRINT }, false);
    expect(result?.point).toEqual(stop.alight);
    expect(distance(result!.point, result!.companion!)).toBeGreaterThan(PLAYER_FOOTPRINT.radius + PET_FOOTPRINT.radius);
  });

  it('supports a second boarding axis, pauses on a zero delta and walks back after cancellation', () => {
    const link: TransitDoor = { boarding: { x: 300, y: 300 }, threshold: { x: 245, y: 300 }, tolerance: 2 };
    const actor = createActorMotion(link.boarding);
    const walk = TransitDoorPassage.begin(actor, link)!;
    walk.step(0, link, grid);
    expect(actor.x).toBe(300);
    for (let i = 0; i < 6; i++) walk.step(50, link, grid);
    const mid = actor.x;
    expect(mid).toBeGreaterThan(link.threshold.x);
    expect(mid).toBeLessThan(link.boarding.x);
    expect(walk.step(50, null, grid)).toBe('returning');
    expect(actor.x).toBeGreaterThan(mid);
    expect(actor.x).toBeLessThan(link.boarding.x);
    for (let i = 0; i < 12; i++) walk.step(50, link, grid);
    expect(walk.state).toBe('returned');
    expect(distance(actor, link.boarding)).toBeLessThan(.01);
    expect(walk.atDoor(link)).toBe(false);
  });

  it('a live blocker on the threshold prevents a false arrival and restores the original pavement position', () => {
    const p = platform();
    const link = { boarding: stops[0].boarding, threshold: p.threshold, tolerance: 2 };
    const actor = createActorMotion(link.boarding);
    const walk = TransitDoorPassage.begin(actor, link)!;
    p.collision.registry.upsertActor({ id: 'blocker', pos: p.threshold, footprint: NPC_FOOTPRINT, mapId });
    for (let i = 0; i < 100; i++) {
      walk.step(50, link, grid, p.collision);
      expect(distance(actor, p.threshold)).toBeGreaterThanOrEqual(PLAYER_FOOTPRINT.radius + NPC_FOOTPRINT.radius - .1);
      expect(walk.atDoor(link)).toBe(false);
    }
    expect(walk.state).toBe('returned');
    expect(distance(actor, link.boarding)).toBeLessThan(.01);
  });

  it('rechecks a crowded return path and walks to another registered stand after the door closes', () => {
    const stop = stops[0];
    const p = platform(stop);
    const open: BusAtDoor = { id: 'bus_101', routeId: 'bus_1', ...stop.stopS, phase: 'boarding',
      atStop: stop.id as BusStopId, doorOpen: true, speed: 0, heading: 0 };
    const link = boardingDoor(open, stop)!;
    const actor = createActorMotion(link.boarding);
    const walk = TransitDoorPassage.begin(actor, link)!;
    for (let i = 0; i < 50 && walk.state === 'entering'; i++) walk.step(50, link, grid, p.collision);
    expect(walk.atDoor(link)).toBe(true);
    for (const [index, pos] of [stop.boarding, stop.alight, stop.wait, ...stop.queue].entries()) {
      p.collision.registry.upsertActor({ id: 'queue' + index, mapId, pos, footprint: NPC_FOOTPRINT });
    }
    expect(walk.step(50, null, grid, p.collision)).toBe('returning');
    p.collision.registry.removeActor('queue1');
    walk.step(249, null, grid, p.collision);
    expect(distance(actor, p.threshold)).toBeLessThan(.01);
    walk.step(1, null, grid, p.collision);
    expect(walk.state).toBe('returning');
    expect(actor.path).toEqual([stop.alight]);
    for (let i = 0; i < 50 && walk.state !== 'returned'; i++) {
      walk.step(50, null, grid, p.collision);
      expect(distance(actor, stop.boarding)).toBeGreaterThan(PLAYER_FOOTPRINT.radius + NPC_FOOTPRINT.radius - .1);
    }
    expect(walk.state).toBe('returned');
    expect(distance(actor, stop.alight)).toBeLessThan(.01);
    expect(walk.atDoor(link)).toBe(false);
  });

  it('requires two free, reachable stands for a player and pet and protects reservations from other riders', () => {
    const p = platform();
    const registry = p.collision.registry;
    const waiting = [...p.waiting];
    const candidates = buildApproachCandidates(p.alight, grid, waiting, mask);
    for (const [i, pos] of candidates.entries()) registry.upsertActor({ id: 'wait' + i, mapId, footprint: NPC_FOOTPRINT, pos });
    const party = { ...p, companion: PET_FOOTPRINT };
    expect(transitLanding(party, false)).toBeNull();
    expect(transitLanding(party, true)).toBeNull();
    registry.removeActor('wait0');
    // The 18-unit approach ring also physically overlaps the primary stand. Clear the
    // whole approach, keeping all named waiting points occupied.
    for (let i = waiting.length + 1; i < candidates.length; i++) registry.removeActor('wait' + i);
    expect(transitLanding(party, false)).toBeNull();
    const solo = transitLanding(p, false)!;
    expect(solo.point).toEqual(p.alight);
    expect(transitLanding(p, false, [solo])).toBeNull();
    registry.removeActor('wait1');
    expect(transitLanding(party, false)).toEqual({ point: p.alight, companion: waiting[0] });
    registry.upsertActor({ id: 'in-the-way', mapId, footprint: NPC_FOOTPRINT, pos: p.threshold });
    expect(transitLanding(party, true)).toBeNull();
    registry.removeActor('in-the-way');
    expect(transitLanding(party, false)?.point).toEqual(p.alight);
  });

  it('only a bounded extra pavement stand is allowed, with a clear segment back to the door', () => {
    const p = platform();
    const offset = { x: p.alight.x - PLAYER_FOOTPRINT.radius, y: p.alight.y + PLAYER_FOOTPRINT.radius };
    p.collision.registry.upsertActor({ id: 'crowd', mapId, pos: offset, footprint: NPC_FOOTPRINT });
    const limited = { ...p, waiting: [] };
    expect(transitLanding(limited, false)).toBeNull();
    const extra = transitLanding(limited, true)!;
    expect(distance(extra.point, p.alight)).toBeLessThanOrEqual(24);
    expect(isPixelPassable(grid, extra.point.x, extra.point.y, mask)).toBe(true);
    expect(distance(extra.point, offset)).toBeGreaterThan(PLAYER_FOOTPRINT.radius + NPC_FOOTPRINT.radius);
  });
});
