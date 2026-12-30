import { describe, expect, it } from 'vitest';
import { BUS_FLEET_SEEDS, BUS_STOP_SEEDS, BUS_VEHICLE } from '../../../src/core/scene/bus_company/busContracts';
import { BUS_BODY, BUS_VIEW_POSES, busPanelPoint, resolveBusViewPose } from '../../../src/core/scene/bus_company/busViewPose';
import { compileBusNetwork } from '../../../src/core/scene/bus_company/busRoutes';
import { HUMAN_ART, WORLD_ACTOR_SCALE } from '../../../src/ui/scene/actor/worldActorNode';
import { TOWN_BUS_STOPS } from '../../../src/core/scene/town/townLayout';
import { renderBusInner } from '../../../src/renderers/bus_company/busArt';

const rad = (degrees: number) => degrees * Math.PI / 180;

describe('eight directional views, one physical bus', () => {
  it('chooses clockwise ties, wraps the heading and preserves the parked orientation', () => {
    for (const [i, pose] of BUS_VIEW_POSES.entries()) {
      const next = BUS_VIEW_POSES[(i + 1) % 8];
      expect(resolveBusViewPose(rad(45 * i))).toBe(pose);
      expect(resolveBusViewPose(rad(45 * i + 22.5))).toBe(next);
      expect(resolveBusViewPose(rad(45 * i + 22.5), pose)).toBe(pose);
      expect(resolveBusViewPose(rad(45 * i + 26.5), pose)).toBe(pose);
      expect(resolveBusViewPose(rad(45 * i + 26.51), pose)).toBe(next);
      expect(resolveBusViewPose(rad(45 * i + 45), pose, false)).toBe(pose);
    }
    expect(resolveBusViewPose(rad(-179), resolveBusViewPose(rad(179))).direction).toBe('W');
    expect(resolveBusViewPose(rad(359.99), resolveBusViewPose(rad(-.01))).direction).toBe('E');
  });

  it.each(BUS_FLEET_SEEDS)('keeps $id upright across turns, with doors only on the actual right side', bus => {
    for (const pose of BUS_VIEW_POSES) {
      const svg = renderBusInner({ busId: bus.id, routeId: bus.route, color: bus.color, pose, lights: 'night', doorOpen: true, braking: true });
      const { width, height, offsetY } = pose.bounds;
      expect(width).toBeGreaterThanOrEqual(BUS_VEHICLE.width);
      expect(height).toBeGreaterThan(BUS_VEHICLE.height);
      expect(svg).not.toMatch(/NaN|undefined|Infinity/);
      for (const panel of ['roof', 'underbody', 'street-shadow', 'wheels']) {
        expect(svg).toContain('data-bus-part="' + panel + '"');
      }
      expect(svg.includes('data-bus-part="wheel-arches"')).toBe(!!pose.side);
      expect(pose.ground).toBe(offsetY + height);
      expect(Math.max(...pose.wheels.map(a => a.radius + a.y))).toBe(pose.ground);
      expect(svg).not.toContain('rotate(');
      expect(svg).toContain('dominant-baseline="central">' + bus.route.slice(-1) + '</text>');
      expect(svg.match(/data-bus-part="door"/g) ?? []).toHaveLength(pose.side === 'right' ? 1 : 0);
      expect(svg.includes('data-bus-part="windshield"')).toBe(pose.end === 'front');
      expect(svg.includes('data-bus-part="rear-window"')).toBe(pose.end === 'rear');
      expect(svg.match(/data-bus-part="rounded-body"/g)).toHaveLength(1);
      expect(svg).toMatch(/data-bus-part="bumper" d="[^"]*Q[^"]*Q/);
      for (const panel of ['front-display', 'wraparound-glass', 'mirrors', 'front-fascia']) {
        expect(svg.includes('data-bus-part="' + panel + '"')).toBe(pose.end === 'front');
      }
      expect(svg.includes('data-wiper=""')).toBe(pose.end === 'front');
      expect(svg.includes('data-window="driver"')).toBe(!!pose.driver);
      expect(pose.door.far).toBe(pose.side !== 'right');
      expect(svg.match(/data-bus-leaf=/g) ?? []).toHaveLength(pose.door.far ? 0 : 2);
      expect(svg.match(/data-opening=/g) ?? []).toHaveLength(pose.door.far ? 0 : 1);
      expect(svg).not.toContain('data-occupant');
      expect(pose.polygon.split(' ')).toHaveLength(8);
    }
    expect(BUS_VEHICLE.width).toBe(58);
  });

  it('keeps paired headlights and plate on one shallow rail and includes the curved nose in picking', () => {
    for (const pose of BUS_VIEW_POSES.filter(p => p.end === 'front')) {
      const { fascia, cap, head, bounds } = pose;
      const { width, height } = BUS_VEHICLE;
      const plate = busPanelPoint(fascia, width / 2, BUS_BODY.lampRise);
      expect(head).toHaveLength(2);
      expect((head[0].x + head[1].x) / 2).toBeCloseTo(plate.x);
      expect((head[0].y + head[1].y) / 2).toBeCloseTo(plate.y);
      expect(Math.abs(head[0].y - head[1].y)).toBeLessThan(4);
      const svg = renderBusInner({ pose, color: '#80C9B3', routeId: 'bus_1', lights: 'night', doorOpen: false, braking: false });
      expect(svg).toContain(`data-bus-part="plate" x="${width / 2 - 8}" y="${height - BUS_BODY.lampRise - 4}"`);
      head.forEach((a, i) => {
        const sign = i ? -1 : 1;
        expect(svg).toContain(`matrix(${fascia.axis.x * sign} ${fascia.axis.y * sign} 0 1 ${a.x} ${a.y})`);
        expect(svg).toContain(`<circle cx="${a.x}" cy="${a.y}" r="3.4" fill="#fffbe9"`);
      });
      if (!pose.wall) continue;
      const tip = busPanelPoint(fascia, width);
      const glass = busPanelPoint(cap, width);
      expect(tip.x - glass.x).toBeCloseTo(pose.wall.axis.x * BUS_BODY.noseReach);
      expect(tip.x).toBeGreaterThanOrEqual(bounds.offsetX);
      expect(tip.x).toBeLessThanOrEqual(bounds.offsetX + bounds.width);
      const edge = pose.polygon.split(' ').filter(pt => pt.startsWith(tip.x.toFixed(2) + ',')).map(pt => Number(pt.split(',')[1]));
      expect(Math.min(...edge)).toBeLessThan(head[1].y);
      expect(Math.max(...edge)).toBeGreaterThan(head[1].y);
    }
  });

  it('keeps the open front door at human scale, clear of both real axles and the driving position', () => {
    const pose = BUS_VIEW_POSES[0];
    const { x, y, width, height } = pose.door;
    expect(x).toBeGreaterThan(0);
    expect(width).toBe(BUS_VEHICLE.door.width);
    expect(height).toBe(BUS_VEHICLE.door.height);
    expect(height).toBeGreaterThanOrEqual(HUMAN_ART.height * WORLD_ACTOR_SCALE);
    expect(y + BUS_BODY.step).toBe(pose.ground);
    expect(pose.driver!.x).toBeGreaterThan(x + width / 2);
    expect(pose.windows.every(w => w.x < x - width / 2)).toBe(true);
    expect(BUS_VEHICLE.length).toBe(254);
    expect(BUS_VEHICLE.length / 2 - x).toBe(77);
    expect(pose.driver!.x - x).toBe(52.5);
    expect(pose.windows.map(w => w.x)).toEqual(BUS_BODY.rowCenters);
    for (let i = 1; i < pose.windows.length; i++) expect(pose.windows[i].x - pose.windows[i - 1].x).toBeGreaterThanOrEqual(33);
    expect(pose.wheels[0].x + pose.wheels[0].radius).toBeLessThan(x - width / 2);
    expect(pose.wheels[1].x - pose.wheels[1].radius).toBeGreaterThan(x + width / 2);
    expect(pose.bounds.width).toBeGreaterThan(BUS_VEHICLE.length);
    const svg = renderBusInner({ color: '#80C9B3', routeId: 'bus_1', lights: 'off', doorOpen: true, braking: false });
    expect(svg).toContain('data-bus-leaf="' + width / 2 + '" transform="translate(' + width / 2 + ' 0)"');
    expect(svg).toContain('data-bus-leaf="-' + width / 2 + '" transform="translate(-' + width / 2 + ' 0)"');
  });

  it('checks the compiled arrival and departure tangents at every shared stop', () => {
    const network = compileBusNetwork();
    const visited = new Set<string>();
    for (const route of Object.values(network.routes)) {
      for (const { stopId, s } of route.stops) {
        const seed = BUS_STOP_SEEDS.find(a => a.id === stopId)!;
        const stop = network.stops[stopId];
        expect(TOWN_BUS_STOPS.find(a => a.id === stopId)).toMatchObject({ rect: seed.sign, roadId: seed.roadId, wait: seed.wait });
        for (const offset of [-4, 0, 4]) {
          const pose = resolveBusViewPose(route.loop.pointAt(s + offset).heading);
          expect(pose.direction, stopId).toBe('E');
          expect(pose.door.x).toBe(BUS_VEHICLE.door.x);
          expect(stop.stopS.x + pose.door.x).toBe(stop.door.x);
          expect(stop.stopS.y + pose.door.y + BUS_BODY.step).toBe(stop.door.y);
          expect(stop.door.x).toBeGreaterThanOrEqual(Math.min(stop.boarding.x, stop.alight.x));
          expect(stop.door.x).toBeLessThanOrEqual(Math.max(stop.boarding.x, stop.alight.x));
          expect(stop.boarding.y).toBeGreaterThan(stop.stopS.y + pose.ground);
        }
        visited.add(stopId);
      }
    }
    expect(visited.size).toBe(8);
  });
});
