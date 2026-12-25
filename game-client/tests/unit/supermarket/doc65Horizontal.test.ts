import { describe, expect, it } from 'vitest';
import {
  buildMarketEntityRegistry, MARKET_CAMERA_BOUNDS, marketCameraBoundsFor, MARKET_MAP_ID,
  MARKET_PANORAMA_ZONES, MARKET_STATION_MAP, MARKET_ZONE_FOCUS_POINTS,
} from '../../../src/core/scene/supermarket/marketCatalog';
import { MarketDoors } from '../../../src/core/scene/supermarket/marketDoors';
import { MARKET_GATE_OPENINGS, MARKET_RESTROOMS, MARKET_ENCLOSURES, marketRoomsAt } from '../../../src/core/scene/supermarket/marketLayout';
import { NPC_FOOTPRINT, PUSHING_PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { canOccupy, circleFootprint, isSegmentClear } from '../../../src/core/scene/navigation/collision';
import { computeCameraMetrics, resolveZoneNeighbors, zoneForCamera2D } from '../../../src/ui/interaction/sceneCamera';
import { actorPoseSnapshot } from '../../../src/ui/scene/actor/npcProjection';
import { SceneRenderer } from '../../../src/ui/scene/rendering/sceneRenderer';
import { actorSubparts } from '../../../src/ui/scene/actor/worldActorNode';
import { makeEntityNode, makeWorldSvg } from '../../fakeSvg';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneScope } from '../../../src/ui/scope';

describe('65 号超市横向分区与镜头', () => {
  it('入口闸和员工门关闭时，蔬果岛两侧可供推车与访客会车，车架侧仍可通行', () => {
    const registry = buildMarketEntityRegistry();
    const doors = new MarketDoors(registry);
    try {
      const colliders = registry.queryMapColliders(MARKET_MAP_ID);
      const produce = MARKET_STATION_MAP.get('stand_produce')!;
      const island = produce.solid![0];
      const cold = MARKET_STATION_MAP.get('fridge_meat')!;
      // 扫过两排货架间的整段通道，净宽需容纳两副身位，另留 4u 会车余量。
      const passing = circleFootprint(PUSHING_PLAYER_FOOTPRINT.radius + NPC_FOOTPRINT.radius + 2);
      const offset = passing.radius + 1;
      for (const x of [island.x - offset, island.x + island.width + offset]) {
        expect(isSegmentClear({ x, y: cold.standY }, { x, y: produce.standY }, passing, colliders)).toBe(true);
      }
      const rack = MARKET_STATION_MAP.get('cart_rack')!.solid![0];
      const cart = circleFootprint(PUSHING_PLAYER_FOOTPRINT.radius + 1);
      const x = rack.x + rack.width + cart.radius + 1;
      expect(isSegmentClear({ x, y: rack.y }, { x, y: rack.y + rack.height }, cart, colliders)).toBe(true);
      for (const gate of [MARKET_GATE_OPENINGS.gate_one_way_entry, MARKET_GATE_OPENINGS.gate_staff_entry]) {
        for (const point of [gate.before, gate.after]) {
          expect(canOccupy(point, PUSHING_PLAYER_FOOTPRINT, colliders)).toBe(true);
        }
      }
    } finally {
      doors.dispose();
    }
  });

  it('左右分区按购物顺序相邻，首尾不循环，视图纵移不切换分区', () => {
    const zones = MARKET_PANORAMA_ZONES;
    expect(zones.map(zone => zone.id)).toEqual(['entrance', 'market', 'checkout', 'dining']);
    for (let index = 0; index < zones.length; index++) {
      const zone = zones[index];
      const neighbors = resolveZoneNeighbors(zone.id, zones, 'linear');
      expect(neighbors.left?.id).toBe(zones[index - 1]?.id);
      expect(neighbors.right?.id).toBe(zones[index + 1]?.id);
      expect(Object.keys(neighbors).every(direction => direction === 'left' || direction === 'right')).toBe(true);
      const anchor = MARKET_ZONE_FOCUS_POINTS[zone.id][0];
      const metrics = computeCameraMetrics(1180, 820, MARKET_CAMERA_BOUNDS);
      expect(anchor.y).toBe(metrics.viewH / 2);
      const cameraX = anchor.x - metrics.viewW / 2;
      for (const cameraY of [0, 90, 180]) {
        expect(zoneForCamera2D(cameraX, cameraY, metrics, zones)).toBe(zone.id);
      }
    }
  });

  it('卖场手势仅可纵移 180u，松手后无惯性，默认镜头和内室聚焦仍可使用负 Y', () => {
    const scope = new SceneScope();
    try {
      const runtime = new SceneRuntime({
        scope,
        sceneId: 'supermarket',
        sessionId: 'market-camera-test',
        cameraBounds: MARKET_CAMERA_BOUNDS,
        initialCamY: 0,
      });
      runtime.setViewport(1180, 820);
      expect(runtime.camera.metrics.viewH).toBe(360);

      runtime.panCameraByLogical(-320, 600, 0);
      expect(runtime.camera.x).toBeGreaterThan(0);
      expect(runtime.camera.y).toBe(0);
      runtime.panCameraByLogical(0, -600, 0);
      expect(runtime.camera.y).toBe(180);
      expect(runtime.stepCamera(16)).toBe(false);

      runtime.panCameraByLogical(0, 1200);
      expect(runtime.camera.y).toBe(MARKET_CAMERA_BOUNDS.worldMinY);

      for (const room of ['warehouse', 'restroom_men', 'restroom_women'] as const) {
        const gate = MARKET_GATE_OPENINGS[`gate_${room}`];
        expect(marketRoomsAt(room === 'warehouse' ? gate.before : MARKET_RESTROOMS[room].inside)).toBe(room);
        expect(marketRoomsAt(gate.after)).toBeNull();
        const { x0, y0, x1, y1 } = MARKET_ENCLOSURES[room];
        runtime.setViewport(1180, 820, marketCameraBoundsFor(room));
        for (const [w, h] of [[1180, 820], [820, 1180], [1180, 820]]) {
          const { viewW, viewH } = runtime.setViewport(w, h);
          expect(viewH).toBe(360);
          expect(runtime.camera.x + viewW / 2).toBeCloseTo((x0 + x1) / 2);
          expect(runtime.camera.y + viewH / 2).toBeCloseTo((y0 + y1) / 2);
        }
        runtime.setViewport(1180, 820, marketCameraBoundsFor(null));
        runtime.focusCameraOn2D(gate.after.x, 180, true);
        expect(runtime.camera.y).toBe(0);
        expect(runtime.camera.x + runtime.camera.metrics.viewW).toBeLessThanOrEqual(MARKET_CAMERA_BOUNDS.worldMaxX);
      }
    } finally {
      scope.dispose();
    }
  });

  it('仓库居民按真实脚点显示，隐藏期间位置仍更新，切入内室复用原节点', () => {
    const gate = MARKET_GATE_OPENINGS.gate_warehouse;
    const room = marketRoomsAt(gate.before);
    const renderer = new SceneRenderer({ svg: makeWorldSvg() as unknown as SVGSVGElement });
    try {
      const fixture = makeEntityNode('warehouse-employee');
      const pose = actorPoseSnapshot({ id: 'warehouse-employee', ...gate.before, facing: 'up', walking: false });
      renderer.addActor(pose, {
        assetId: 'npc.warehouse-employee',
        subparts: actorSubparts(fixture),
        visible: room === marketRoomsAt(gate.after),
      });
      renderer.flush();
      expect(fixture.rawRoot.style.display).toBe('none');

      const moved = actorPoseSnapshot({ id: pose.id, x: pose.x, y: pose.y - 36, facing: 'up', walking: true });
      renderer.updateActor(moved, false);
      renderer.flush();
      expect(renderer.getSnapshot(pose.id)).toMatchObject({ y: moved.y, visible: false });

      renderer.updateActor(moved, room === marketRoomsAt(gate.before));
      renderer.flush();
      expect(fixture.rawRoot.style.display).toBe('');
      expect(fixture.rawRoot.getAttribute('transform')).toBe(`translate(${moved.x.toFixed(1)} ${moved.y.toFixed(1)})`);
      renderer.updateActor(moved);
      renderer.flush();
      expect(fixture.rawRoot.style.display).toBe('');
    } finally {
      renderer.dispose();
    }
  });
});
