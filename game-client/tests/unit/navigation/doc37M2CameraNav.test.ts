import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { build2DNavGrid, findPath, isPixelWalkable } from '../../../src/core/home/roomNav';
import type { SceneZoneDef } from '../../../src/core/scene/contracts';
import {
  computeCameraMetrics,
  focusPointCamera2D,
  resolveZoneNeighbors,
  stageClientToLogical,
  stagePercentToWorld,
  worldToStagePercent,
  zoneForCamera2D,
} from '../../../src/ui/interaction/sceneCamera';
import { computeOffscreenIndicatorPose } from '../../../src/ui/scene/navigation/offscreenIndicator';

describe('Doc 37 M2 — 统一二维世界、NavGrid、镜头、四角导航与屏外主角指示器', () => {
  it('通用二维 NavGrid 支持上下左右与斜向寻路，严格绕开实心建筑并拒绝越界坐标', () => {
    const nav = build2DNavGrid({
      originX: 0,
      originY: 0,
      cols: 20,
      rows: 15,
      cellSize: 40,
      defaultWalkable: true,
      blockedRects: [
        { id: 'bldg_center', x: 240, y: 160, width: 240, height: 200 },
      ],
    });

    expect(isPixelWalkable(nav, 100, 100)).toBe(true);
    expect(isPixelWalkable(nav, 320, 240)).toBe(false);
    expect(isPixelWalkable(nav, -50, 100)).toBe(false);
    expect(isPixelWalkable(nav, 900, 100)).toBe(false);

    const path = findPath(nav, { x: 100, y: 260 }, { x: 640, y: 260 });
    expect(path.length).toBeGreaterThan(1);
    for (const pt of path) {
      expect(isPixelWalkable(nav, pt.x, pt.y)).toBe(true);
      const insideBuilding = pt.x >= 240 && pt.x <= 480 && pt.y >= 160 && pt.y <= 360;
      expect(insideBuilding).toBe(false);
    }
  });

  it('镜头移动、滚动、旋转和等比缩放后，舞台四角映射保持一致；退化矩阵不命中', () => {
    const m = computeCameraMetrics(1180, 820, { worldMinX: 0, worldMaxX: 2400, viewH: 360 });
    const rect = { left: 12, top: -34, width: 590, height: 410 };
    for (const [x, y] of [[0, 0], [1180, 820], [1180, 0], [0, 820], [440, 713]]) {
      const landscape = stageClientToLogical({ clientX: 12 + x / 2, clientY: -34 + y / 2 }, rect, m, 0)!;
      const portrait = stageClientToLogical({ clientX: 422 - y / 2, clientY: -34 + x / 2 },
        { ...rect, width: 410, height: 590 }, m, 90)!;
      for (const point of [landscape, portrait]) {
        expect(point.x).toBeCloseTo(x);
        expect(point.y).toBeCloseTo(y);
      }
    }
    expect(stageClientToLogical({ clientX: 12, clientY: 13 }, { ...rect, height: 0 }, m, 0)).toBeNull();
  });

  it('二维镜头投影与逆变换双轴精度一致，且世界小于视口时自动居中', () => {
    const bounds = {
      worldMinX: 0,
      worldMaxX: 1600,
      worldMinY: 0,
      worldMaxY: 1100,
      cameraAxes: 'xy' as const,
      viewH: 480,
      defaultViewW: 850,
    };
    const metrics = computeCameraMetrics(720, 320, bounds);
    const cam = focusPointCamera2D(920, 620, metrics);
    const pct = worldToStagePercent(920, 620, cam.x, metrics, cam.y);
    const back = stagePercentToWorld(pct.xPct, pct.yPct, cam.x, metrics, cam.y);
    expect(Math.abs(back.x - 920)).toBeLessThan(0.01);
    expect(Math.abs(back.y - 620)).toBeLessThan(0.01);

    // 世界小于视口时自动居中
    const tiny = computeCameraMetrics(1200, 600, {
      worldMinX: 0,
      worldMaxX: 400,
      worldMinY: 0,
      worldMaxY: 300,
      cameraAxes: 'xy',
      viewH: 480,
      defaultViewW: 800,
    });
    expect(tiny.minCamX).toBe(tiny.maxCamX);
    expect(tiny.minCamY).toBe(tiny.maxCamY);
  });

  it('二维四角邻接导航动态更新、双向可返回且无重复目标（含二维多排超市配置夹具）', () => {
    const zones: SceneZoneDef[] = [
      {
        id: 'home_lane',
        en: 'Home Lane',
        zh: '小屋街区',
        icon: '🏡',
        minX: 0,
        maxX: 500,
        centerX: 250,
        minY: 500,
        maxY: 1000,
        centerY: 750,
        neighbors: { upRight: 'garden_plaza', right: 'bank_square' },
      },
      {
        id: 'garden_plaza',
        en: 'Magic Garden',
        zh: '魔法花园',
        icon: '🌸',
        minX: 500,
        maxX: 1000,
        centerX: 750,
        minY: 250,
        maxY: 650,
        centerY: 450,
        neighbors: { downLeft: 'home_lane', upRight: 'market_square', downRight: 'bank_square' },
      },
      {
        id: 'market_square',
        en: 'Supermarket',
        zh: '超市广场',
        icon: '🛒',
        minX: 1000,
        maxX: 1600,
        centerX: 1300,
        minY: 0,
        maxY: 450,
        centerY: 225,
        neighbors: { downLeft: 'garden_plaza', downRight: 'bank_square' },
      },
      {
        id: 'bank_square',
        en: 'Starlight Bank',
        zh: '星光银行',
        icon: '🏦',
        minX: 900,
        maxX: 1500,
        centerX: 1200,
        minY: 550,
        maxY: 1000,
        centerY: 780,
        neighbors: { upLeft: 'garden_plaza', upRight: 'market_square', downLeft: 'home_lane' },
      },
    ];

    const fromHome = resolveZoneNeighbors('home_lane', zones, 'corners');
    expect(fromHome.upRight?.id).toBe('garden_plaza');
    const fromGarden = resolveZoneNeighbors('garden_plaza', zones, 'corners');
    expect(fromGarden.downLeft?.id).toBe('home_lane');
    expect(fromGarden.upRight?.id).toBe('market_square');
    expect(fromGarden.downRight?.id).toBe('bank_square');
    const ids = Object.values(fromGarden).map((z) => z?.id);
    expect(new Set(ids).size).toBe(ids.length);

    // 二维多排超市夹具（V2-08：不改组件代码，仅靠配置驱动 2D 相机和四角邻接）
    const market2DRows: SceneZoneDef[] = [
      { id: 'row1_left', en: 'Produce', zh: '蔬果区', icon: '🥕', minX: 0, maxX: 600, centerX: 300, minY: 0, maxY: 400, centerY: 200 },
      { id: 'row1_right', en: 'Dairy', zh: '乳品区', icon: '🥛', minX: 600, maxX: 1200, centerX: 900, minY: 0, maxY: 400, centerY: 200 },
      { id: 'row2_left', en: 'Bakery', zh: '烘焙区', icon: '🥐', minX: 0, maxX: 600, centerX: 300, minY: 400, maxY: 800, centerY: 600 },
      { id: 'row2_right', en: 'Checkout', zh: '收银台', icon: '💳', minX: 600, maxX: 1200, centerX: 900, minY: 400, maxY: 800, centerY: 600 },
    ];
    const m2d = computeCameraMetrics(720, 320, { worldMinX: 0, worldMaxX: 1200, worldMinY: 0, worldMaxY: 800, cameraAxes: 'xy', viewH: 360 });
    expect(zoneForCamera2D(620, 420, m2d, market2DRows)).toBe('row2_right');
    const autoCorners = resolveZoneNeighbors('row1_left', market2DRows, 'corners');
    expect(Object.keys(autoCorners).length).toBeGreaterThanOrEqual(2);
  });

  it('屏外主角指示器在视口内隐藏、在视口外贴安全边显示并指向准确方向', () => {
    const inside = computeOffscreenIndicatorPose({
      playerLogicalX: 360,
      playerLogicalY: 160,
      stageW: 720,
      stageH: 320,
      isMoving: true,
      hudBottom: 46,
    });
    expect(inside.visible).toBe(false);

    const offLeft = computeOffscreenIndicatorPose({
      playerLogicalX: -140,
      playerLogicalY: 180,
      stageW: 720,
      stageH: 320,
      isMoving: true,
      hudBottom: 46,
    });
    expect(offLeft.visible).toBe(true);
    expect(offLeft.edge).toBe('left');
    expect(offLeft.y).toBeGreaterThanOrEqual(58);

    const offTopRight = computeOffscreenIndicatorPose({
      playerLogicalX: 1100,
      playerLogicalY: -220,
      stageW: 720,
      stageH: 320,
      isMoving: true,
      hudBottom: 46,
    });
    expect(offTopRight.visible).toBe(true);
    expect(offTopRight.arrow).toBe('↗');
    expect(offTopRight.y).toBeGreaterThanOrEqual(58);
  });

  it('小屋与超市仿真器已彻底移除普通走路自动追镜 followWalkCamera', () => {
    const roomSim = readFileSync(resolve(__dirname, '../../../src/activities/home/roomSimulation.ts'), 'utf8');
    const marketSim = readFileSync(resolve(__dirname, '../../../src/activities/supermarket/marketSimulation.ts'), 'utf8');
    expect(roomSim).not.toContain('followWalkCamera');
    expect(marketSim).not.toContain('followWalkCamera');
  });
});
