import { describe, expect, it } from 'vitest';
import { compileBusNetwork } from '../../../src/core/scene/bus_company/busRoutes';
import { toWorldPoint } from '../../../src/core/scene/navigation/entityGeometry';
import { TOWN_BUILDINGS, buildingBaseY } from '../../../src/core/scene/town/townLayout';
import {
  windowProjection, type WindowCamera, type WindowLayout, type WindowProjection,
} from '../../../src/core/scene/transit/windowProjection';

const glass: WindowLayout = {
  centerX: 280, baseY: 126, scale: 0.3, depthScale: 0.11, width: 560, near: 20, far: 680,
};
const half = glass.width / (2 * glass.scale);
const eye = { x: 3240, y: 663, heading: 0 };
const world = (pose: WindowCamera, along: number, depth: number) =>
  toWorldPoint({ x: along, y: -depth }, { x: pose.x, y: pose.y, rotation: pose.heading * 180 / Math.PI, scaleX: 1, scaleY: 1 });

function checkFoot(view: WindowProjection, x: number, y: number): void {
  const [a, b, c, d, e, f] = view.matrix;
  const foot = view.project(x, y, 0);
  expect(foot.x).toBeCloseTo(a * x + c * y + e, 8);
  expect(foot.y).toBeCloseTo(b * x + d * y + f, 8);
}

describe('Transit windows follow one world pose', () => {
  it.each([0, 45, 90, 135, 180, 225, 270, 315])('keeps front right and looks left at %i°', degrees => {
    const pose = { ...eye, heading: degrees * Math.PI / 180 };
    const view = windowProjection(pose, glass);
    const point = world(pose, 130, 244);
    const mark = view.project(point.x, point.y, 0);
    expect(mark.x).toBeCloseTo(glass.centerX + 130 * glass.scale, 9);
    expect(mark.y).toBeCloseTo(glass.baseY - 244 * glass.depthScale, 9);
    expect(mark.depth).toBeCloseTo(244, 9);
    expect(mark.visible).toBe(true);
    checkFoot(view, point.x, point.y);
    const corners = [glass.near, glass.far].flatMap(z => [-half, half].map(d => world(pose, d, z)));
    for (const p of corners) expect(view.project(p.x, p.y, 0).visible).toBe(true);
    for (const axis of ['x', 'y'] as const) {
      const values = corners.map(p => p[axis]);
      expect(axis === 'x' ? view.bounds.minX : view.bounds.minY).toBeCloseTo(Math.min(...values), 8);
      expect(axis === 'x' ? view.bounds.maxX : view.bounds.maxY).toBeCloseTo(Math.max(...values), 8);
    }
  });

  it('clips by the oriented strip and accounts for the visible part of a wide object', () => {
    const pose = { ...eye, heading: -0.733 };
    const view = windowProjection(pose, glass);
    const seen = (along: number, depth: number, radius = 0) => {
      const p = world(pose, along, depth);
      return view.project(p.x, p.y, radius).visible;
    };
    for (const sign of [-1, 1]) {
      expect(seen(sign * (half + 23), 156, 23)).toBe(true);
      expect(seen(sign * (half + 23.001), 156, 23)).toBe(false);
    }
    expect(seen(0, -100)).toBe(false);
    expect(seen(0, glass.near - 0.001)).toBe(false);
    expect(seen(0, glass.far + 0.001, 100)).toBe(false);
  });

  it('stops with the vehicle and never wraps a departed building by one window width', () => {
    const camera = { ...eye };
    const stopped = windowProjection(camera, glass);
    const before = stopped.project(eye.x, eye.y - 120, 35);
    expect(windowProjection(camera, glass).project(eye.x, eye.y - 120, 35)).toEqual(before);
    camera.x += glass.width / glass.scale;
    const after = windowProjection(camera, glass).project(eye.x, eye.y - 120, 35);
    expect(after.x).toBeCloseTo(before.x - glass.width, 9);
    expect(after.visible).toBe(false);
    expect(stopped.project(eye.x, eye.y - 120, 35)).toEqual(before);
  });

  it('keeps buildings rooted to the actual roads through turns on both routes', () => {
    const net = compileBusNetwork();
    for (const { loop, stops } of Object.values(net.routes)) {
      for (const { s, stopId } of stops) {
        const stop = net.stops[stopId];
        const view = windowProjection(loop.pointAt(s), glass);
        const road = view.project(stop.stopS.x, stop.stopS.y - net.laneOffset, 0);
        expect(Math.abs(road.depth - net.laneOffset)).toBeLessThan(0.6);
        expect(road.visible).toBe(true);
        expect(view.project(stop.wait.x, stop.wait.y, 0).visible).toBe(false);
      }
      const turn = loop.cum.find(s => Math.abs(Math.sin(2 * loop.pointAt(s).heading)) > 0.98);
      if (turn === undefined) throw new Error('Route has no diagonal turn');
      const landmark = world(loop.pointAt(turn), 90, 185);
      const before = windowProjection(loop.pointAt(turn - 0.01), glass).project(landmark.x, landmark.y, 0);
      const after = windowProjection(loop.pointAt(turn + 0.01), glass).project(landmark.x, landmark.y, 0);
      expect(Math.hypot(after.x - before.x, after.y - before.y)).toBeLessThan(0.1);
      const seen = new Set<string>();
      for (let s = 0; s < loop.length; s += 120) {
        const view = windowProjection(loop.pointAt(s), glass);
        for (const building of TOWN_BUILDINGS) {
          const x = building.x + building.width / 2;
          const y = buildingBaseY(building);
          if (seen.has(building.id) || !view.project(x, y, building.width / 2).visible) continue;
          checkFoot(view, x, y);
          seen.add(building.id);
        }
      }
      expect(seen.size).toBeGreaterThan(1);
    }
  });
});
