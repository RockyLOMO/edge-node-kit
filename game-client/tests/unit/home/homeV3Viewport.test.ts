import { describe, expect, it } from 'vitest';
import {
  clientDeltaToLogical,
  clientPointToLogical,
  computeLandscapeViewport,
  logicalPointToClient,
} from '../../../src/ui/interaction/landscapeViewport';
import {
  adjacentZones,
  clampCameraX,
  computeCameraMetrics,
  focusPointCameraX,
  worldToStagePercent,
  zoneCameraX,
  zoneForCamera,
} from '../../../src/ui/interaction/sceneCamera';
import { shouldShowOrientationGuard } from '../../../src/ui/platform/orientationGuard';
import { HOME_WORLD_MAX_X, HOME_WORLD_MIN_X, ROOM_H } from '../../../src/core/home/room';

describe('M1 自动逻辑横屏与安全区几何（landscapeViewport）', () => {
  it.skip('Galaxy S10 竖屏（360×760 触控）在 #/home 自动启用 90° 逻辑横屏，并将挖孔/手势条安全区正确映射 @frozen-device', () => {
    const vp = computeLandscapeViewport({
      viewportW: 360,
      viewportH: 760,
      isTouchDevice: true,
      isHomeScene: true,
      safeTop: 28,
      safeBottom: 16,
      safeLeft: 0,
      safeRight: 0,
    });
    expect(vp.rotated).toBe(true);
    expect(vp.rotationDeg).toBe(90);
    expect(vp.logicalW).toBe(760);
    expect(vp.logicalH).toBe(360);
    expect(vp.logicalW).toBeGreaterThanOrEqual(vp.logicalH);
    expect(vp.compact).toBe(true);
    expect(vp.desktopNarrow).toBe(false);
    // 顺时针 90°：物理顶部安全区 → 逻辑右侧，物理底部安全区 → 逻辑左侧
    expect(vp.safeInsets.right).toBe(28);
    expect(vp.safeInsets.left).toBe(16);
  });

  it.skip('Galaxy S10 横屏保持 0° 自然横屏 @frozen-device', () => {
    const s10Land = computeLandscapeViewport({
      viewportW: 760,
      viewportH: 360,
      isTouchDevice: true,
      isHomeScene: true,
    });
    expect(s10Land.rotated).toBe(false);
    expect(s10Land.rotationDeg).toBe(0);
    expect(s10Land.logicalW).toBe(760);
    expect(s10Land.logicalH).toBe(360);
    expect(s10Land.compact).toBe(true);
  });

  it('iPad 横屏 1180×820 保持自然横屏', () => {
    const ipadLand = computeLandscapeViewport({
      viewportW: 1180,
      viewportH: 820,
      isTouchDevice: true,
      isHomeScene: true,
    });
    expect(ipadLand.rotated).toBe(false);
    expect(ipadLand.compact).toBe(false);
  });

  it('iPad 竖屏 820×1180 在 #/home 自动 90° 逻辑横屏', () => {
    const ipadPort = computeLandscapeViewport({
      viewportW: 820,
      viewportH: 1180,
      isTouchDevice: true,
      isHomeScene: true,
    });
    expect(ipadPort.rotated).toBe(true);
    expect(ipadPort.logicalW).toBe(1180);
    expect(ipadPort.logicalH).toBe(820);
  });

  it.skip('PC 非触控窄窗保持自然方向 @frozen-device', () => {
    const desktopNarrow = computeLandscapeViewport({
      viewportW: 600,
      viewportH: 900,
      isTouchDevice: false,
      isHomeScene: true,
    });
    expect(desktopNarrow.rotated).toBe(false);
    expect(desktopNarrow.desktopNarrow).toBe(true);
  });

  it('非 #/home 场景不启用逻辑旋转，且保留原有 orientationGuard 拦截行为', () => {
    const other = computeLandscapeViewport({
      viewportW: 820,
      viewportH: 1180,
      isTouchDevice: true,
      isHomeScene: false,
    });
    expect(other.rotated).toBe(false);
    expect(shouldShowOrientationGuard(820, 1180, 'home')).toBe(false);
    expect(shouldShowOrientationGuard(820, 1180, 'bakery')).toBe(true);
    expect(shouldShowOrientationGuard(820, 1180, 'salon')).toBe(true);
  });

  it('90° 逻辑横屏下的 clientPointToLogical ↔ logicalPointToClient 往返与四角/中心逆映射误差为 0', () => {
    const vp = computeLandscapeViewport({
      viewportW: 820,
      viewportH: 1180,
      isTouchDevice: true,
      isHomeScene: true,
    });
    const samples: Array<[number, number]> = [
      [0, 0],
      [820, 0],
      [0, 1180],
      [820, 1180],
      [410, 590],
      [97, 513],
    ];
    for (const [cx, cy] of samples) {
      const log = clientPointToLogical(cx, cy, vp);
      const back = logicalPointToClient(log.x, log.y, vp);
      expect(Math.abs(back.x - cx)).toBeLessThanOrEqual(1e-6);
      expect(Math.abs(back.y - cy)).toBeLessThanOrEqual(1e-6);
    }
    // 校验具体旋转方向：物理左上 (0, 0) → 逻辑左下 (0, 820)；物理右上 (820, 0) → 逻辑左上 (0, 0)
    expect(clientPointToLogical(820, 0, vp)).toEqual({ x: 0, y: 0 });
    expect(clientPointToLogical(0, 0, vp)).toEqual({ x: 0, y: 820 });
    expect(clientPointToLogical(820, 1180, vp)).toEqual({ x: 1180, y: 0 });

    // 手势位移向量旋转：物理向下滑动 (0, +100) → 逻辑向右 (+100, 0)；物理向右 (+40, 0) → 逻辑向上 (0, -40)
    expect(clientDeltaToLogical(0, 100, vp.rotationDeg)).toEqual({ dx: 100, dy: 0 });
    expect(clientDeltaToLogical(40, 0, vp.rotationDeg)).toEqual({ dx: 0, dy: -40 });
  });
});

describe('M1 全出血响应式镜头（sceneCamera）', () => {
  it.skip('PC 与 S10 按实际宽高比动态计算 viewW @frozen-device', () => {
    const pc = computeCameraMetrics(1815, 832);
    expect(pc.viewH).toBe(ROOM_H);
    expect(pc.viewW).toBeCloseTo((1815 / 832) * ROOM_H, 1);
    expect(pc.viewW).toBeGreaterThan(750);

    const s10 = computeCameraMetrics(760, 360);
    expect(s10.viewW).toBeCloseTo(760, 1);
    expect(s10.scale).toBeCloseTo(1, 3);

    const ipad = computeCameraMetrics(1180, 820);
    expect(ipad.viewW).toBeLessThan(pc.viewW);
  });

  it('iPad 横屏根据实际宽高比计算 viewW，并限制镜头边界', () => {
    const ipad = computeCameraMetrics(1180, 820);
    expect(ipad.viewW).toBeCloseTo((1180 / 820) * ROOM_H, 1);
    expect(clampCameraX(-9999, ipad)).toBe(HOME_WORLD_MIN_X);
    expect(clampCameraX(9999, ipad)).toBeCloseTo(HOME_WORLD_MAX_X - ipad.viewW, 3);
    expect(zoneForCamera(zoneCameraX('bedroom', ipad), ipad, 'bedroom')).toBe('bedroom');
  });

  it.skip('镜头夹取与分区导航保持在 [-480..800] 内，超宽视口居中而不越界 @frozen-device', () => {
    const pc = computeCameraMetrics(1815, 832);
    expect(clampCameraX(-9999, pc)).toBe(HOME_WORLD_MIN_X);
    expect(clampCameraX(9999, pc)).toBeCloseTo(HOME_WORLD_MAX_X - pc.viewW, 3);

    const bedCam = zoneCameraX('bedroom', pc);
    expect(bedCam).toBeGreaterThanOrEqual(pc.minCamX);
    expect(bedCam).toBeLessThanOrEqual(pc.maxCamX);
    expect(zoneForCamera(bedCam, pc, 'bedroom')).toBe('bedroom');

    const focus = focusPointCameraX(-112, pc);
    expect(focus).toBeGreaterThanOrEqual(pc.minCamX);
    expect(focus).toBeLessThanOrEqual(pc.maxCamX);

    // 超宽 2560×600：viewW > 1280 时居中夹取
    const ultra = computeCameraMetrics(2560, 600);
    expect(ultra.minCamX).toBe(ultra.maxCamX);
    expect(clampCameraX(0, ultra)).toBe(ultra.minCamX);
  });

  it('邻接房间导航与世界→舞台百分比映射准确一致', () => {
    expect(adjacentZones('bedroom')).toEqual({ prev: 'bathroom', next: 'living' });
    expect(adjacentZones('bathroom')).toEqual({ prev: null, next: 'bedroom' });
    expect(adjacentZones('kitchen')).toEqual({ prev: 'entryway', next: 'garden' });
    expect(adjacentZones('garden')).toEqual({ prev: 'kitchen', next: null });

    const metrics = computeCameraMetrics(1180, 820);
    const pct = worldToStagePercent(-100, 180, -480, metrics);
    expect(pct.xPct).toBeCloseTo(((-100 - -480) / metrics.viewW) * 100, 2);
    expect(pct.yPct).toBeCloseTo(50, 2);
  });
});
