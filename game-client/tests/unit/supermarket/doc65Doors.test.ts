import { MARKET_GATE_OPENINGS, MARKET_RESTROOM_STALLS } from '../../../src/core/scene/supermarket/marketLayout';
import { circleFootprint, isSegmentClear } from '../../../src/core/scene/navigation/collision';
import { describe, expect, it } from 'vitest';
import { build2DNavGrid, chosenGateMask, findPathDetailed, isPixelPassable, type Vec2 } from '../../../src/core/home/roomNav';
import { MARKET_CART_FORWARD_REACH, MarketDoors, type MarketDoorActor } from '../../../src/core/scene/supermarket/marketDoors';
import { MARKET_DIRECTED_GATES, MARKET_SKU_SLOT_MAP, MARKET_STATION_MAP, buildMarketEntityNav, buildMarketEntityRegistry } from '../../../src/core/scene/supermarket/marketCatalog';
import { checkGates, evaluateDirectedGate, gateCrossDirection } from '../../../src/core/scene/mapRegistry';

import { NPC_FOOTPRINT, PUSHING_PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { PlayerWalker } from '../../../src/core/scene/movement/actorMovement';
import { MoveSession } from '../../../src/core/scene/movement/movementIntent';

const DOOR = 'gate_warehouse';
const threshold = MARKET_GATE_OPENINGS.gate_warehouse;
const normal = (delta: number, side = 0) => ({
  x: (threshold.spanMin + threshold.spanMax) / 2 + side,
  y: threshold.linePos + delta,
});
const near = normal(32);
const across = normal(-32);
const actor = (over: Partial<MarketDoorActor> = {}): MarketDoorActor => ({
  id: 'player', position: near, path: [across], radius: 11, speed: 90, allowed: id => id === DOOR, ...over,
});

function advance(door: MarketDoors, duration: number, actors: readonly MarketDoorActor[]): void {
  for (let t = 0; t < duration; t += 10) door.tick(Math.min(10, duration - t), actors);
}

function lineCrossings(points: readonly Vec2[], axis: 'x' | 'y', line: number): number[] {
  const out: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const ca = axis === 'x' ? a.x : a.y;
    const cb = axis === 'x' ? b.x : b.y;
    if ((ca - line) * (cb - line) > 0 || ca === cb) continue;
    const t = (line - ca) / (cb - ca);
    const oa = axis === 'x' ? a.y : a.x;
    const ob = axis === 'x' ? b.y : b.x;
    out.push(oa + (ob - oa) * t);
  }
  return out;
}

function marketXDividerGrid() {
  const staff = MARKET_GATE_OPENINGS.gate_staff_link;
  const checkout = MARKET_GATE_OPENINGS.gate_checkout_exit;
  return build2DNavGrid({
    originX: 1600,
    originY: 100,
    cols: 40,
    rows: 60,
    cellSize: 10,
    blockedRects: [
      { x: 1786, y: 100, width: 12, height: staff.spanMin - 100 },
      { x: 1786, y: staff.spanMax, width: 12, height: checkout.spanMin - staff.spanMax },
      { x: 1786, y: checkout.spanMax, width: 12, height: 700 - checkout.spanMax },
    ],
  });
}

function marketYDividerGrid() {
  const northIds = ['gate_warehouse', 'gate_restroom_men', 'gate_restroom_women'] as const;
  const northOpenings = northIds.map(id => MARKET_GATE_OPENINGS[id]).sort((a, b) => a.spanMin - b.spanMin);
  const blockedRects: Array<{ x: number; y: number; width: number; height: number }> = [];
  let cursor = 1400;
  for (const g of northOpenings) {
    if (g.spanMin > cursor) blockedRects.push({ x: cursor, y: 110, width: g.spanMin - cursor, height: 12 });
    cursor = Math.max(cursor, g.spanMax);
  }
  if (cursor < 2450) blockedRects.push({ x: cursor, y: 110, width: 2450 - cursor, height: 12 });
  return build2DNavGrid({
    originX: 1400,
    originY: 0,
    cols: 105,
    rows: 30,
    cellSize: 10,
    blockedRects,
  });
}

describe('65 号超市门面、预约和有向寻路', () => {
  it.each(MARKET_RESTROOM_STALLS)('$stationId 有独立动态门碰撞，双向开门，使用期间闭门且不连开邻门', ({ opening, stand, outside }) => {
    const registry = buildMarketEntityRegistry();
    const doors = new MarketDoors(registry);
    const canCross = () => isSegmentClear(outside, stand, circleFootprint(11, 'player'), registry.queryMapColliders('supermarket'));
    const othersClosed = () => MARKET_RESTROOM_STALLS.every(s => s.opening === opening || doors.openness(s.opening.id) === 0);
    const edge = { x: stand.x, y: opening.linePos + 20 };
    expect(canCross()).toBe(false);
    advance(doors, 400, [actor({ id: 'pet:follower', position: edge, path: [stand] })]);
    expect(canCross()).toBe(false);
    advance(doors, 400, [actor({ canUseStalls: true, position: edge, path: [stand] })]);
    expect(canCross()).toBe(true);
    expect(othersClosed()).toBe(true);
    advance(doors, 400, [actor({ position: stand, path: [] })]);
    expect(doors.openness(opening.id)).toBe(0);
    expect(canCross()).toBe(false);
    advance(doors, 400, [actor({ canUseStalls: true, position: { x: stand.x, y: opening.linePos - 20 }, path: [outside] })]);
    expect(doors.blocks('player', stand, outside, 11)).toBe(false);
    expect(canCross()).toBe(true);
    expect(othersClosed()).toBe(true);
    doors.dispose();
  });

  it('at 0.59 blocks crossing, at 0.60 permits the center, and fully opens in 350 ms', () => {
    const doors = new MarketDoors();
    advance(doors, 207, [actor()]);
    expect(doors.openness(DOOR)).toBeCloseTo(207 / 350);
    expect(doors.blocks('player', near, across, 11)).toBe(true);
    advance(doors, 4, [actor()]);
    expect(doors.blocks('player', near, across, 11)).toBe(false);
    expect(doors.blocks('player', normal(32, -58), normal(-32, -58), 11)).toBe(true);
    advance(doors, 139, [actor()]);
    expect(doors.openness(DOOR)).toBe(1);
  });

  it('opens on permitted proximity without reserving passage, and releases only beyond the outer radius', () => {
    const doors = new MarketDoors();
    const idle = (distance: number) => actor({ path: [], position: normal(distance), speed: 0 });
    advance(doors, 400, [idle(33)]);
    expect(doors.openness(DOOR)).toBe(0);
    advance(doors, 400, [idle(25)]);
    expect(doors.openness(DOOR)).toBe(1);
    expect(doors.blocks('visitor', near, across, 11)).toBe(true);
    advance(doors, 2600, [idle(33)]);
    expect(doors.openness(DOOR)).toBe(1);
    advance(doors, 2600, [idle(40)]);
    expect(doors.openness(DOOR)).toBe(0);
  });

  it('only grants the reserved group and keeps the door open while a cart tail occupies the seam', () => {
    const doors = new MarketDoors();
    advance(doors, 360, [actor()]);
    const queued = actor({ id: 'viewer', allowed: () => false, position: normal(-2), path: [] });
    const cart = actor({ position: normal(-40), tail: normal(-4), path: [normal(-60)] });
    advance(doors, 2400, [cart, queued]);
    expect(doors.openness(DOOR)).toBe(1);
    expect(doors.blocks('viewer', near, across, 11)).toBe(true);
    advance(doors, 1990, []);
    expect(doors.openness(DOOR)).toBe(1);
    advance(doors, 410, []);
    expect(doors.openness(DOOR)).toBeCloseTo(0);
  });

  it('does not sense sideways motion or an unauthorized visitor at the aperture', () => {
    const doors = new MarketDoors();
    advance(doors, 400, [actor({ path: [normal(32, 280), across] }),
      actor({ id: 'unauthorized', position: normal(10), allowed: () => false })]);
    expect(doors.openness(DOOR)).toBe(0);
  });

  it('lets a lateral approach reach the mouth before applying the timed stop', () => {
    const doors = new MarketDoors();
    const position = normal(20, 90);
    const path = [normal(20), across];
    doors.tick(50, [actor({ position, path })]);
    expect(doors.waits('player', position, path, 11)).toBe(false);
    expect(doors.openness(DOOR)).toBe(0);
    const aligned = normal(20);
    doors.tick(16, [actor({ position: aligned, path: [across] })]);
    expect(doors.waits('player', aligned, [across], 11)).toBe(true);
  });

  it('opens for a cart whose front edge reaches the sensor 110u from the door line', () => {
    const doors = new MarketDoors();
    const cart = actor({
      position: normal(110), path: [across], radius: PUSHING_PLAYER_FOOTPRINT.radius,
      forwardReach: MARKET_CART_FORWARD_REACH,
    });
    doors.tick(16, [cart]);
    expect(doors.openness(DOOR)).toBeGreaterThan(0);
    advance(doors, 350, [cart]);
    expect(doors.openness(DOOR)).toBe(1);
  });

  it('does not sense a pedestrian or an unauthorized cart at the same distance', () => {
    const pedestrianDoors = new MarketDoors();
    advance(pedestrianDoors, 400, [actor({ position: normal(110), path: [across] })]);
    expect(pedestrianDoors.openness(DOOR)).toBe(0);
    const lockedDoors = new MarketDoors();
    advance(lockedDoors, 400, [actor({
      position: normal(110), path: [across], radius: PUSHING_PLAYER_FOOTPRINT.radius,
      forwardReach: MARKET_CART_FORWARD_REACH, allowed: () => false,
    })]);
    expect(lockedDoors.openness(DOOR)).toBe(0);
    const apertureDoors = new MarketDoors();
    advance(apertureDoors, 400, [actor({
      position: normal(20), path: [across], radius: PUSHING_PLAYER_FOOTPRINT.radius,
      forwardReach: MARKET_CART_FORWARD_REACH, allowed: () => false,
    })]);
    expect(apertureDoors.openness(DOOR)).toBe(0);
  });

  it('clamps the cart front sensor just before the line when the foot point is closer than its reach', () => {
    const doors = new MarketDoors();
    const cart = actor({
      position: normal(40), path: [across], radius: PUSHING_PLAYER_FOOTPRINT.radius,
      forwardReach: MARKET_CART_FORWARD_REACH,
    });
    doors.tick(16, [cart]);
    expect(doors.openness(DOOR)).toBeGreaterThan(0);
  });

  it('waits earlier for a cart front so it stops short of the closed door leaf', () => {
    const doors = new MarketDoors();
    const position = normal(90);
    const path = [across];
    const radius = PUSHING_PLAYER_FOOTPRINT.radius;
    const cart = actor({ position, path, radius, forwardReach: MARKET_CART_FORWARD_REACH });
    doors.tick(16, [cart]);
    expect(doors.waits('player', position, path, radius)).toBe(true);
    expect(doors.waits('player', normal(110), path, radius)).toBe(false);
    const pedestrianDoors = new MarketDoors();
    pedestrianDoors.tick(16, [actor({ position, path })]);
    expect(pedestrianDoors.waits('player', position, path, 11)).toBe(false);
    advance(doors, 400, [cart]);
    expect(doors.openness(DOOR)).toBe(1);
    expect(doors.waits('player', position, path, radius)).toBe(false);
  });

  it('does not sense a far cart, a retreating cart, or a sideways cart', () => {
    const doors = new MarketDoors();
    const radius = PUSHING_PLAYER_FOOTPRINT.radius;
    const forwardReach = MARKET_CART_FORWARD_REACH;
    const actors = [
      actor({ id: 'far', position: normal(200), path: [across], radius, forwardReach }),
      actor({ id: 'away', position: normal(40), path: [normal(120)], radius, forwardReach }),
      actor({ id: 'sideways', position: normal(20), path: [normal(20, 120)], radius, forwardReach }),
      actor({ id: 'outside', position: normal(110, 300), path: [normal(-32, 300)], radius, forwardReach }),
    ];
    advance(doors, 400, actors);
    expect(doors.openness(DOOR)).toBe(0);
  });

  it('does not treat a cart front near the seam as doorway occupancy', () => {
    const doors = new MarketDoors();
    advance(doors, 360, [actor()]);
    expect(doors.openness(DOOR)).toBe(1);
    const parked = actor({
      id: 'cart', position: normal(30), path: [], radius: PUSHING_PLAYER_FOOTPRINT.radius,
      forwardReach: MARKET_CART_FORWARD_REACH,
    });
    advance(doors, 1000, [parked]);
    expect(doors.openness(DOOR)).toBe(1);
    advance(doors, 2500, [parked]);
    expect(doors.openness(DOOR)).toBe(0);
  });

  it('does not re-trigger after the cart foot point has passed the door line', () => {
    const doors = new MarketDoors();
    const cart = actor({
      position: normal(-0.0005), path: [normal(-60)], radius: PUSHING_PLAYER_FOOTPRINT.radius,
      forwardReach: MARKET_CART_FORWARD_REACH,
    });
    doors.tick(16, [cart]);
    expect(doors.openness(DOOR)).toBe(0);
  });

  it('projects the cart front reach onto the door normal for diagonal approaches', () => {
    const doors = new MarketDoors();
    const diagonal = actor({
      position: normal(126, -46), path: [normal(-16, 48)], radius: PUSHING_PLAYER_FOOTPRINT.radius,
      forwardReach: MARKET_CART_FORWARD_REACH,
    });
    doors.tick(16, [diagonal]);
    expect(doors.openness(DOOR)).toBe(0);
  });

  it('does not stall early on a diagonal multi-segment path outside the sensor range', () => {
    const doors = new MarketDoors();
    const radius = PUSHING_PLAYER_FOOTPRINT.radius;
    const position = normal(90);
    const path = [normal(70, 98), across];
    const cart = actor({ position, path, radius, forwardReach: MARKET_CART_FORWARD_REACH });
    doors.tick(16, [cart]);
    expect(doors.openness(DOOR)).toBe(0);
    expect(doors.waits('player', position, path, radius)).toBe(false);
    expect(doors.waits('stranger', position, path, radius)).toBe(false);
    expect(doors.waits('player', position, [across], radius)).toBe(true);
  });

  it('waits for the restroom door in its horizontal local frame', () => {
    const doors = new MarketDoors();
    const gate = MARKET_GATE_OPENINGS.gate_restroom_women;
    const position = { x: gate.after.x, y: gate.linePos + 32 };
    const destination = { x: gate.before.x, y: gate.linePos - 32 };
    const person = actor({ position, path: [destination], allowed: id => id === 'gate_restroom_women' });
    doors.tick(16, [person]);
    expect(doors.waits(person.id, position, person.path, 11)).toBe(true);
    advance(doors, 350, [person]);
    expect(doors.blocks(person.id, position, destination, 11)).toBe(false);
  });

  it('revocation while occupying a door retains safe retreat and denies forward movement', () => {
    const doors = new MarketDoors();
    advance(doors, 360, [actor()]);
    const revoked = actor({ position: normal(3), path: [across], allowed: () => false });
    doors.tick(16, [revoked]);
    expect(doors.openness(DOOR)).toBe(1);
    expect(doors.blocks('player', near, across, 11)).toBe(true);
    expect(doors.blocks('player', normal(0), near, 11)).toBe(false);
  });

  it('grants only outbound warehouse evacuation and leaves the other staff door locked', () => {
    const gate = MARKET_DIRECTED_GATES.find(candidate => candidate.id === DOOR)!;
    const other = MARKET_DIRECTED_GATES.find(candidate => candidate.id === 'gate_staff_link')!;
    const context = { actorKind: 'player', role: 'customer', warehouseEvacuating: true } as const;
    expect(evaluateDirectedGate(gate, across, near, context).allowed).toBe(true);
    expect(evaluateDirectedGate(gate, near, across, context).allowed).toBe(false);
    expect(evaluateDirectedGate(other, MARKET_GATE_OPENINGS.gate_staff_link.after, MARKET_GATE_OPENINGS.gate_staff_link.before, context).allowed).toBe(false);
  });

  it('registers an exact seam crossing once and rejects a diagonal at its edge', () => {
    const gate = MARKET_DIRECTED_GATES.find(candidate => candidate.id === 'gate_warehouse')!;
    const seam = normal(0);
    expect(gateCrossDirection(gate, near, seam)).toBe(0);
    expect(gateCrossDirection(gate, seam, across)).toBe(-1);
    expect(evaluateDirectedGate(gate, near, normal(-32, -114), { actorKind: 'player', role: 'employee' })).toMatchObject({
      allowed: false, code: 'GATE_CLEARANCE',
    });
  });

  it.each(['clear', 'occupied', 'yields'] as const)('replays cart from borrow through G1 with route %s', (scenario) => {
    const occupied = scenario === 'occupied';
    const yields = scenario === 'yields';
    const registry = buildMarketEntityRegistry();
    const nav = buildMarketEntityNav(registry, PUSHING_PLAYER_FOOTPRINT);
    const rack = MARKET_STATION_MAP.get('cart_rack')!;
    // The borrowed cart action uses the lateral slot 24 units left of the cart stand.
    const start = { x: rack.standX - 24, y: rack.standY };
    const apple = MARKET_SKU_SLOT_MAP.get('apple')!;
    const target = { x: apple.standX, y: apple.standY };
    const visitorSpot = { x: target.x - 32, y: target.y };
    if (occupied || yields) registry.upsertActor({
      id: 'visitor', mapId: 'supermarket', footprint: NPC_FOOTPRINT, pos: occupied ? target : visitorSpot,
    });
    const context = { actorKind: 'player', role: 'customer', hasCart: true, actorRadius: PUSHING_PLAYER_FOOTPRINT.radius } as const;
    const gateCheck = (from: typeof start, path: readonly typeof start[]) => checkGates(MARKET_DIRECTED_GATES, from, path, context);
    const segmentAllowed = (from: typeof start, to: typeof start) => !gateCheck(from, [to]);
    let clock = 0;
    const player = new PlayerWalker(start, {
      grid: nav.gridFor(start, target), session: new MoveSession(() => clock), gateCheck, segmentAllowed,
    });
    player.setMoveAction('cart');
    player.setCollisionContext({ registry, mapId: 'supermarket', footprint: PUSHING_PLAYER_FOOTPRINT, actorId: 'player', segmentAllowed });
    // Deliberately offer a displaced fallback. A strict walk still retries the authored position.
    player.setStallGridSource(() => ({ grid: nav.exact, candidates: [{ x: target.x + 60, y: target.y }] }));
    let arrivals = 0;
    let failures = 0;
    let cancels = 0;
    const dispatch = player.walkToSpot(target, {
      strictArrival: true,
      reachTolerance: 6,
      onArrive: () => arrivals++,
      onUnreachable: () => failures++,
      onCancel: () => cancels++,
    });
    expect(dispatch).toBe('walking');
    const gate = MARKET_DIRECTED_GATES.find(candidate => candidate.id === 'gate_one_way_entry')!;
    let gateCrossings = 0;
    let blockedAt: number | undefined;
    let yielded = false;
    for (; clock < 18_000; clock += 1000 / 60) {
      const previous = player.pos;
      player.tick(1000 / 60);
      if (yields && !yielded && player.motion.traceInfo?.hitInstanceIds.includes('visitor')) {
        blockedAt ??= clock;
        expect(Math.hypot(player.pos.x - visitorSpot.x, player.pos.y - visitorSpot.y))
          .toBeGreaterThanOrEqual(PUSHING_PLAYER_FOOTPRINT.radius + NPC_FOOTPRINT.radius - 0.01);
      }
      if (blockedAt !== undefined && clock - blockedAt >= 1500 && !yielded) {
        registry.moveActor('visitor', { x: visitorSpot.x, y: visitorSpot.y + 42 });
        yielded = true;
      }
      if (gateCrossDirection(gate, previous, player.pos, PUSHING_PLAYER_FOOTPRINT.radius) === 1) gateCrossings++;
    }
    expect({ position: player.pos, target, arrivals, failures, cancels, gateCrossings, trace: player.motion.traceInfo }).toMatchObject({
      arrivals: occupied ? 0 : 1, failures: occupied ? 1 : 0, cancels: 0, gateCrossings: 1,
    });
    if (!occupied) expect(player.pos).toEqual(target);
    if (yields) expect(yielded).toBe(true);
  });

  it('routes around a denied edge and keeps the detour after smoothing', () => {
    const grid = build2DNavGrid({ originX: 0, originY: 0, cols: 12, rows: 12, cellSize: 20 });
    const from = { x: 50, y: 90 }, goal = { x: 190, y: 90 };
    const segmentAllowed = (a: typeof from, b: typeof goal) => {
      if ((a.x < 120) === (b.x < 120)) return true;
      const y = a.y + (b.y - a.y) * (120 - a.x) / (b.x - a.x);
      return y > 140;
    };
    const result = findPathDetailed(grid, from, goal, { segmentAllowed });
    expect(result.status).toBe('path');
    if (result.status !== 'path') return;
    expect(result.path.length).toBeGreaterThan(1);
    expect(result.path.every((point, i) => segmentAllowed(i === 0 ? from : result.path[i - 1], point))).toBe(true);
  });

  it.each([
    ['gate_staff_link', 'gate_checkout_exit'],
    ['gate_checkout_exit', 'gate_staff_link'],
  ] as const)('x 轴同线开口选择 %s 时不会绕走 %s', (selectedId, otherId) => {
    const grid = marketXDividerGrid();
    const selected = MARKET_DIRECTED_GATES.find(gate => gate.id === selectedId)!;
    const other = MARKET_GATE_OPENINGS[otherId];
    const opening = MARKET_GATE_OPENINGS[selectedId];
    const mask = chosenGateMask(grid, selected, MARKET_DIRECTED_GATES);
    expect(mask).toBeDefined();
    expect(isPixelPassable(grid, other.linePos, (other.spanMin + other.spanMax) / 2, mask)).toBe(false);
    expect(isPixelPassable(grid, opening.linePos, (opening.spanMin + opening.spanMax) / 2, mask)).toBe(true);

    const from = { ...other.before };
    const to = { ...other.after };
    const unmasked = findPathDetailed(grid, from, to);
    expect(unmasked.status).toBe('path');
    if (unmasked.status === 'path') {
      const direct = lineCrossings([from, ...unmasked.path], 'x', other.linePos);
      expect(direct.length).toBeGreaterThan(0);
      expect(direct.every(y => y >= other.spanMin && y <= other.spanMax)).toBe(true);
    }
    const routed = findPathDetailed(grid, from, to, { mask });
    expect(routed.status).toBe('path');
    if (routed.status !== 'path') return;
    const crossings = lineCrossings([from, ...routed.path], 'x', opening.linePos);
    expect(crossings.length).toBeGreaterThan(0);
    for (const y of crossings) {
      expect(y).toBeGreaterThanOrEqual(opening.spanMin);
      expect(y).toBeLessThanOrEqual(opening.spanMax);
    }
  });

  it.each([
    ['gate_warehouse', 'gate_restroom_men'],
    ['gate_warehouse', 'gate_restroom_women'],
    ['gate_restroom_men', 'gate_warehouse'],
    ['gate_restroom_women', 'gate_warehouse'],
    ['gate_restroom_men', 'gate_restroom_women'],
    ['gate_restroom_women', 'gate_restroom_men'],
  ] as const)('y 轴同线开口选择 %s 时不会绕走 %s', (selectedId, otherId) => {
    const grid = marketYDividerGrid();
    const selected = MARKET_DIRECTED_GATES.find(gate => gate.id === selectedId)!;
    const other = MARKET_GATE_OPENINGS[otherId];
    const opening = MARKET_GATE_OPENINGS[selectedId];
    const mask = chosenGateMask(grid, selected, MARKET_DIRECTED_GATES);
    expect(mask).toBeDefined();
    expect(isPixelPassable(grid, (other.spanMin + other.spanMax) / 2, other.linePos, mask)).toBe(false);
    expect(isPixelPassable(grid, (opening.spanMin + opening.spanMax) / 2, opening.linePos, mask)).toBe(true);

    const from = { ...other.before };
    const to = { ...other.after };
    const unmasked = findPathDetailed(grid, from, to);
    expect(unmasked.status).toBe('path');
    if (unmasked.status === 'path') {
      const direct = lineCrossings([from, ...unmasked.path], 'y', other.linePos);
      expect(direct.length).toBeGreaterThan(0);
      expect(direct.every(x => x >= other.spanMin && x <= other.spanMax)).toBe(true);
    }
    const routed = findPathDetailed(grid, from, to, { mask });
    expect(routed.status).toBe('path');
    if (routed.status !== 'path') return;
    const crossings = lineCrossings([from, ...routed.path], 'y', opening.linePos);
    expect(crossings.length).toBeGreaterThan(0);
    for (const x of crossings) {
      expect(x).toBeGreaterThanOrEqual(opening.spanMin);
      expect(x).toBeLessThanOrEqual(opening.spanMax);
    }
  });

  it('returns undefined when no other opening shares the same map, axis and line', () => {
    const grid = build2DNavGrid({ originX: 0, originY: 0, cols: 60, rows: 40, cellSize: 20 });
    const single = MARKET_DIRECTED_GATES.find(gate => gate.id === 'gate_one_way_entry')!;
    expect(chosenGateMask(grid, single, MARKET_DIRECTED_GATES)).toBeUndefined();
    expect(chosenGateMask(grid, single, [single])).toBeUndefined();
    const foreignMap = { ...single, id: 'gate_other_map', mapId: 'home' };
    const differentAxis = { ...single, id: 'gate_other_axis', axis: 'y' as const };
    const differentLine = { ...single, id: 'gate_other_line', linePos: single.linePos + 200 };
    expect(chosenGateMask(grid, single, [single, foreignMap, differentAxis, differentLine])).toBeUndefined();
  });

  it('returns a fresh mask without changing the grid or resident masks', () => {
    const grid = marketXDividerGrid();
    const resident = Array.from({ length: grid.rows }, () => Array<boolean>(grid.cols).fill(true));
    const residentSnapshot = resident.map(row => [...row]);
    const walkableSnapshot = grid.walkable.map(row => [...row]);
    const gridWithMask = { ...grid, masks: { resident } };
    const masksBefore = gridWithMask.masks;
    const selected = MARKET_DIRECTED_GATES.find(gate => gate.id === 'gate_staff_link')!;
    const mask = chosenGateMask(gridWithMask, selected, MARKET_DIRECTED_GATES);
    expect(mask).toBeDefined();
    expect(gridWithMask.masks).toBe(masksBefore);
    expect(Object.keys(gridWithMask.masks)).toEqual(['resident']);
    expect(gridWithMask.masks.resident).toBe(resident);
    expect(resident).toEqual(residentSnapshot);
    expect(grid.walkable).toEqual(walkableSnapshot);
    expect(grid.masks).toBeUndefined();
    expect(mask).not.toBe(resident);
    expect(mask?.[0]).not.toBe(resident[0]);
  });
});
