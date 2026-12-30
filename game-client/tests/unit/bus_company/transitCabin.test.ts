import { describe, expect, it } from 'vitest';
import { ActionTransactionController } from '../../../src/core/scene/interaction/actionTransaction';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { TransitCabinSession, TransitExit, TransitSeatProjection, type TransitCabinMap } from '../../../src/core/scene/transit/transitCabin';
import { BUS_CABIN_MAP } from '../../../src/core/scene/bus_company/busCabinMap';
import { BUS_STOP_SEEDS, BUS_VEHICLE } from '../../../src/core/scene/bus_company/busContracts';
import { busStopAnchors48 } from '../../../src/core/scene/town/townProps';
import { nearbyPlatform, platformLanding } from '../../../src/ui/scene/bus_company/townBusController';
import { busCabinScene } from '../../../src/renderers/bus_company/busCabinArt';

function room(map = BUS_CABIN_MAP) {
  const occupancy = new OccupancyManager();
  const actions = new ActionTransactionController('town', 'ride', occupancy);
  const seats = new TransitSeatProjection(map.seats.length);
  const session = new TransitCabinSession({
    map, mapId: 'vehicle', actorId: 'player', occupancy, actions, seats, pet: 'cat',
    onChange: () => {}, isCurrent: () => true,
  });
  const settle = () => { for (let i = 0; i < 240; i++) session.tick(35); };
  return { session, seats, settle };
}

describe('transit room projections and real seat actions', () => {
  it('boards on foot and follows the same seat transaction for each row, switching and leaving', () => {
    const { session, settle } = room();
    expect(session.walker.pos).toEqual(BUS_CABIN_MAP.entry);
    expect(session.companion).toBeDefined();
    for (const i of [3, 0, 6, 2, 7, 4, 1, 5]) {
      const id = BUS_CABIN_MAP.seats[i].id;
      expect(session.choose(i), 'choose ' + id).toBe(true);
      expect(session.reservedSeat, 'reserved ' + id).toBe(i);
      settle();
      expect(session.seating.active?.spec.id, 'sit ' + id).toBe(id);
      expect(session.seating.active?.facing, 'seat direction ' + id).toBe('right');
      expect(session.walker.facingDir).toBe('right');
      expect(session.walker.pos.x).toBe(BUS_CABIN_MAP.seats[i].x);
    }
    expect(session.choose(5)).toBe(true);
    expect(session.seating.isSeated).toBe(false);
    expect(session.reservedSeat).toBeNull();
    expect(session.walk(BUS_CABIN_MAP.exit)).toBe(true);
    settle();
    expect(Math.abs(session.walker.pos.x - BUS_CABIN_MAP.exit.x)).toBeLessThan(8);
    session.dispose();
    expect(session.choose(0)).toBe(false);
  });

  it('preserves riders on manifest changes and cancellation never releases another passenger', () => {
    const { session, seats } = room();
    seats.reconcile(['kai', 'player', 'finn'], 'player', null);
    expect(seats.places.slice(0, 3)).toEqual(['kai', 'finn', null]);
    expect(session.choose(1)).toBe(false);
    expect(session.choose(2)).toBe(true);
    seats.reconcile(['finn', 'player'], 'player', session.reservedSeat);
    expect(seats.places.slice(0, 3)).toEqual([null, 'finn', 'player']);
    session.dispose();
    expect(session.reservedSeat).toBeNull();
    seats.reconcile(['finn'], 'player', null);
    expect(seats.places.slice(0, 3)).toEqual([null, 'finn', null]);
  });

  it('uses configured entry, chair and exit points and revalidates the stop after walking', () => {
    const map: TransitCabinMap = {
      ...BUS_CABIN_MAP, seats: [{ id: 'window', facing: 'left', x: 183, surfaceY: 152, approachY: 46 }],
      entry: { x: 56, y: 202 }, exit: { x: 398, y: 244 },
    };
    const { session, settle } = room(map);
    expect(session.choose(0)).toBe(true);
    settle();
    expect(session.seating.active?.spec.id).toBe('window');
    expect(session.seating.active?.facing).toBe('left');
    expect(session.walk({ x: 183, y: 152 })).toBe(false);
    let door: string | null = null;
    const alighted: string[] = [];
    const request = new TransitExit<string>(() => door, stop => alighted.push(stop));
    request.toggle('west');
    request.toggle('west');
    expect(request.requested).toBeNull();
    request.toggle('west');
    expect(request.approach(session, map.exit)).toBe(false);
    door = 'east';
    expect(request.approach(session, map.exit)).toBe(false);
    door = 'west';
    expect(request.approach(session, map.exit)).toBe(true);
    expect(alighted).toEqual([]);
    door = null;
    settle();
    expect(alighted).toEqual([]);
    door = 'south';
    expect(request.approach(session, map.exit, true)).toBe(true);
    settle();
    expect(alighted).toEqual(['south']);
    session.dispose();
  });

  it('builds one accessible hit target per seat and exposes the real stop and exit controls', () => {
    const svg = busCabinScene('#80C9B3');
    expect(svg.match(/data-transit-seat=/g)).toHaveLength(BUS_VEHICLE.seats);
    expect(svg).toContain('class="transit-bell" role="button"');
    expect(svg).toContain('class="transit-exit" role="button"');
    expect(svg).toContain('Get off next');
    expect(svg).toContain('按铃 · 下一站下车');
    expect(svg).toContain('Tap to cancel');
    expect(svg).toContain('已按铃 · 点此取消');
    expect(svg).not.toContain('>STOP<');
    expect(svg).toContain('data-window-ground');
    expect(svg).toContain('data-window-landmarks');
    expect(svg).toContain('data-window-weather');
    expect(svg).not.toContain('data-passing-street');
  });
});

describe('curb approach', () => {
  it('maps only platform lip taps onto the safe pavement at all eight stops', () => {
    const anchors = busStopAnchors48();
    for (const stop of anchors) {
      const seed = BUS_STOP_SEEDS.find(s => s.id === stop.id)!;
      const point = { x: stop.wait.x - 32, y: stop.roadCenterY + 88 };
      const landing = platformLanding(anchors, point);
      expect(landing).toEqual({ x: point.x, y: stop.wait.y });
      expect(nearbyPlatform(anchors, landing)).toEqual(stop);
      for (const at of [landing, ...stop.queue]) {
        expect(at.y - stop.laneY).toBeGreaterThan(BUS_VEHICLE.width / 2 + BUS_VEHICLE.margin);
      }
      const road = { ...point, y: stop.laneY };
      const away = { ...point, x: seed.sign.x - 1 };
      expect(platformLanding(anchors, road)).toBe(road);
      expect(platformLanding(anchors, away)).toBe(away);
      expect(platformLanding(anchors, stop.wait)).toBe(stop.wait);
    }
    expect(anchors).toHaveLength(8);
  });
});
