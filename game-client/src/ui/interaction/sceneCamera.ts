/**
 * 统一一维/二维响应式场景镜头计算（纯几何，零 DOM 依赖，Doc 37 §9.2）。
 *
 * 原则：
 * - 小屋、超市、银行、二维小镇及未来多排店铺共享同一套双轴镜头与世界↔舞台变换；
 * - cameraAxes: 'x' | 'y' | 'xy' | 'fixed' 仅约束镜头浏览轴，不限制有效地面内角色二维移动；
 * - 保持既有世界高度 ROOM_H = 360 与 1280 世界宽（[-480..800]），100% 兼容旧坐标与旧 API；
 * - 保持等比不拉伸人物与建筑；世界小于视口时自动居中留合理环境背景；
 * - 统一提供一维邻接（left/right）与二维四角邻接（upLeft/upRight/downLeft/downRight）推导。
 */
import {
  HOME_VIEW_W,
  HOME_WORLD_MAX_X,
  HOME_WORLD_MIN_X,
  HOME_ZONES,
  ROOM_H,
  zoneForX,
  type HomeZoneId,
} from '../../core/home/room';
import type { CameraAxes, CameraWorldBounds, SceneZoneDef, ZoneDirection } from '../../core/scene/contracts';

import { HOME_INDOOR_PROFILE } from '../../core/scene/actor/indoorActorProfile';

export type { CameraWorldBounds };

export const INDOOR_CAMERA_HOLD_MS = { pan: 4000, focus: 4500 } as const;

export function indoorFollowTarget(actor: { x: number; y: number }, metrics: CameraMetrics): { x: number; y: number } {
  return {
    x: clampCameraX(actor.x - metrics.viewW * 0.5, metrics),
    y: clampCameraY(actor.y - metrics.viewH * 0.62, metrics),
  };
}

export const HOME_CAMERA_BOUNDS: CameraWorldBounds = {
  worldMinX: HOME_WORLD_MIN_X,
  worldMaxX: HOME_WORLD_MAX_X,
  worldMinY: 0,
  worldMaxY: ROOM_H,
  cameraAxes: 'x',
  ...HOME_INDOOR_PROFILE.camera,
  defaultViewW: HOME_VIEW_W,
};

export interface CameraMetrics {
  stageW: number;
  stageH: number;
  viewW: number;
  viewH: number;
  viewY: number;
  /** CSS 像素 / 世界单位 */
  scale: number;
  minCamX: number;
  maxCamX: number;
  minCamY: number;
  maxCamY: number;
  worldMinX: number;
  worldMaxX: number;
  worldMinY: number;
  worldMaxY: number;
  cameraAxes: CameraAxes;
}

export const DEFAULT_CAMERA_METRICS: CameraMetrics = computeCameraMetrics(HOME_VIEW_W, ROOM_H);

/** Convert the stage's client rectangle, independent of the changing camera viewBox (xMidYMid meet). */
export function stageClientToLogical(
  point: { clientX: number; clientY: number },
  rect: Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>,
  metrics: CameraMetrics,
  rotation: 0 | 90,
): { x: number; y: number } | null {
  const rotated = rotation === 90;
  const width = rotated ? rect.height : rect.width;
  const height = rotated ? rect.width : rect.height;
  const scale = Math.min(width / metrics.viewW, height / metrics.viewH);
  if (!(scale > 0) || !Number.isFinite(scale)) return null;
  const x = rotated ? point.clientY - rect.top : point.clientX - rect.left;
  const y = rotated ? height - (point.clientX - rect.left) : point.clientY - rect.top;
  return {
    x: metrics.stageW * (0.5 + (x - width / 2) / (metrics.viewW * scale)),
    y: metrics.stageH * (0.5 + (y - height / 2) / (metrics.viewH * scale)),
  };
}

/**
 * 根据逻辑舞台尺寸计算一维或二维世界可视窗口与夹取边界（小屋、超市、银行、二维小镇共用）。
 */
export function computeCameraMetrics(
  stageW: number,
  stageH: number,
  bounds: CameraWorldBounds = HOME_CAMERA_BOUNDS,
): CameraMetrics {
  const cameraAxes: CameraAxes = bounds.cameraAxes ?? 'x';
  const defaultViewW = bounds.defaultViewW ?? HOME_VIEW_W;
  const baseViewH = bounds.viewH ?? ROOM_H;
  const worldMinX = bounds.worldMinX;
  const worldMaxX = bounds.worldMaxX;
  const worldMinY = bounds.worldMinY ?? 0;
  const worldMaxY = bounds.worldMaxY ?? worldMinY + baseViewH;
  const worldW = Math.max(1, worldMaxX - worldMinX);
  const worldH = Math.max(1, worldMaxY - worldMinY);
  const minViewW = bounds.minViewW ?? 320;
  const maxViewW = bounds.maxViewW ?? 1680;
  const minViewH = bounds.minViewH ?? 240;
  const maxViewH = bounds.maxViewH ?? 1200;

  const safeW = Number.isFinite(stageW) && stageW > 40 ? stageW : defaultViewW;
  const safeH = Number.isFinite(stageH) && stageH > 40 ? stageH : baseViewH;

  const scale = safeH / baseViewH;
  const rawViewW = safeW / scale;
  const viewW = Math.max(minViewW, Math.min(maxViewW, rawViewW));
  const viewH = cameraAxes === 'xy' || cameraAxes === 'y'
    ? Math.max(minViewH, Math.min(maxViewH, baseViewH))
    : baseViewH;

  let minCamX: number;
  let maxCamX: number;
  if (cameraAxes === 'y' || cameraAxes === 'fixed' || viewW >= worldW) {
    const centered = worldMinX - (viewW - worldW) * 0.5;
    minCamX = centered;
    maxCamX = centered;
  } else {
    minCamX = worldMinX;
    maxCamX = worldMaxX - viewW;
  }

  let minCamY: number;
  let maxCamY: number;
  if (cameraAxes === 'x' || cameraAxes === 'fixed' || viewH >= worldH) {
    const centeredY = cameraAxes === 'x' ? worldMinY : worldMinY - (viewH - worldH) * 0.5;
    minCamY = centeredY;
    maxCamY = centeredY;
  } else {
    minCamY = worldMinY;
    maxCamY = worldMaxY - viewH;
  }

  return {
    stageW: safeW,
    stageH: safeH,
    viewW,
    viewH,
    viewY: minCamY,
    scale,
    minCamX,
    maxCamX,
    minCamY,
    maxCamY,
    worldMinX,
    worldMaxX,
    worldMinY,
    worldMaxY,
    cameraAxes,
  };
}

export function clampCameraX(camX: number, metrics: CameraMetrics): number {
  if (!Number.isFinite(camX)) return metrics.minCamX;
  return Math.max(metrics.minCamX, Math.min(metrics.maxCamX, camX));
}

export function clampCameraY(camY: number, metrics: CameraMetrics): number {
  if (!Number.isFinite(camY)) return metrics.minCamY;
  return Math.max(metrics.minCamY, Math.min(metrics.maxCamY, camY));
}

export function clampCameraPose(
  camX: number,
  camY: number,
  metrics: CameraMetrics,
): { x: number; y: number } {
  return {
    x: clampCameraX(camX, metrics),
    y: clampCameraY(camY, metrics),
  };
}

/**
 * 计算平滑切到某小屋区域时的目标 camX，让该房间稳稳落在视野中心（并夹在世界范围内）。
 */
export function zoneCameraX(zoneId: HomeZoneId, metrics: CameraMetrics): number {
  const z = HOME_ZONES.find((it) => it.id === zoneId);
  if (!z) return clampCameraX(-90, metrics);
  return clampCameraX(z.centerX - metrics.viewW * 0.5, metrics);
}

/** 聚焦某世界点 X 时的目标 camX。 */
export function focusPointCameraX(worldX: number, metrics: CameraMetrics): number {
  return clampCameraX(worldX - metrics.viewW * 0.5, metrics);
}

/** 聚焦某世界点 Y 时的目标 camY。 */
export function focusPointCameraY(worldY: number, metrics: CameraMetrics): number {
  return clampCameraY(worldY - metrics.viewH * 0.5, metrics);
}

/** 聚焦二维世界点 (x, y) 时的目标镜头位置。 */
export function focusPointCamera2D(
  worldX: number,
  worldY: number,
  metrics: CameraMetrics,
): { x: number; y: number } {
  return {
    x: focusPointCameraX(worldX, metrics),
    y: focusPointCameraY(worldY, metrics),
  };
}

/** 聚焦某个通用 SceneZoneDef（自动取 focusAnchor 或区域中心） */
export function focusZoneCamera2D(
  zone: SceneZoneDef,
  metrics: CameraMetrics,
): { x: number; y: number } {
  const fx = zone.focusAnchor?.x ?? zone.centerX;
  const fy =
    zone.focusAnchor?.y ??
    zone.centerY ??
    (zone.minY !== undefined && zone.maxY !== undefined ? (zone.minY + zone.maxY) * 0.5 : metrics.minCamY + metrics.viewH * 0.5);
  return focusPointCamera2D(fx, fy, metrics);
}

/**
 * 根据当前镜头左边界与可视宽度判断小屋主区域；若存在用户刚选中的区域且仍在画面内，则优先保留。
 */
export function zoneForCamera(
  camX: number,
  metrics: CameraMetrics,
  preferredZone?: HomeZoneId | null,
): HomeZoneId {
  const left = camX;
  const right = camX + metrics.viewW;
  if (preferredZone) {
    const z = HOME_ZONES.find((it) => it.id === preferredZone);
    if (z && z.centerX >= left + 24 && z.centerX <= right - 24) {
      return preferredZone;
    }
  }
  if (left <= metrics.minCamX + 8 && preferredZone === 'bathroom') return 'bathroom';
  if (left >= metrics.maxCamX - 8 && preferredZone === 'garden') return 'garden';
  return zoneForX(left + metrics.viewW * 0.5);
}

/** The camera and resident location labels use the same inclusive district boundaries. */
export function zoneForPoint(zones: readonly SceneZoneDef[], point: { x: number; y: number }, horizontal = false): SceneZoneDef | undefined {
  return zones.find((z) => point.x >= z.minX && point.x <= z.maxX &&
    (horizontal || z.minY === undefined || z.maxY === undefined || (point.y >= z.minY && point.y <= z.maxY)));
}

/** 通用一维/二维镜头浏览分区判定（仅依据镜头焦点，绝不因主角移动切换导航） */
export function zoneForCamera2D(
  camX: number,
  camY: number,
  metrics: CameraMetrics,
  zones: readonly SceneZoneDef[],
  preferredZoneId?: string | null,
): string {
  if (!zones.length) return '';
  const cx = camX + metrics.viewW * 0.5;
  const cy = camY + metrics.viewH * 0.5;

  // 若用户刚显式切到某个分区且该分区中心仍在视野内，稳定保留避免抖动
  if (preferredZoneId) {
    const pref = zones.find((z) => z.id === preferredZoneId);
    if (pref) {
      const fx = pref.focusAnchor?.x ?? pref.centerX;
      const fy = pref.focusAnchor?.y ?? pref.centerY ?? cy;
      const inX = fx >= camX + 20 && fx <= camX + metrics.viewW - 20;
      const inY = metrics.cameraAxes === 'x' || (fy >= camY + 20 && fy <= camY + metrics.viewH - 20);
      if (inX && inY) return pref.id;
    }
  }

  const zone = zoneForPoint(zones, { x: cx, y: cy }, metrics.cameraAxes === 'x');
  if (zone) return zone.id;

  // 兜底：取焦点距离最近的分区
  let best = zones[0];
  let bestDist = Infinity;
  for (const z of zones) {
    const fx = z.focusAnchor?.x ?? z.centerX;
    const fy = z.focusAnchor?.y ?? z.centerY ?? cy;
    const d = metrics.cameraAxes === 'x' ? Math.abs(fx - cx) : Math.hypot(fx - cx, fy - cy);
    if (d < bestDist) {
      bestDist = d;
      best = z;
    }
  }
  return best.id;
}

/**
 * 返回当前小屋区域的上一间 / 下一间（向后兼容）。
 */
export function adjacentZones(zoneId: HomeZoneId): { prev: HomeZoneId | null; next: HomeZoneId | null } {
  const idx = HOME_ZONES.findIndex((z) => z.id === zoneId);
  if (idx < 0) return { prev: null, next: null };
  return {
    prev: idx > 0 ? HOME_ZONES[idx - 1].id : null,
    next: idx < HOME_ZONES.length - 1 ? HOME_ZONES[idx + 1].id : null,
  };
}

/**
 * 统一解析某分区的相邻方向目的地：
 * - 线性模式：left / right（优先读取 zone.neighbors，缺失时按 zones 顺序推导，首尾不循环）；
 * - 二维模式：upLeft / upRight / downLeft / downRight（优先读取配置的有向邻接图，缺失时按焦点向量确定性去重分配）。
 */
export function resolveZoneNeighbors(
  zoneId: string,
  zones: readonly SceneZoneDef[],
  mode: 'linear' | 'corners',
): Partial<Record<ZoneDirection, SceneZoneDef>> {
  const idx = zones.findIndex((z) => z.id === zoneId);
  if (idx < 0) return {};
  const cur = zones[idx];
  const byId = new Map(zones.map((z) => [z.id, z]));
  const result: Partial<Record<ZoneDirection, SceneZoneDef>> = {};

  if (mode === 'linear') {
    const leftId = cur.neighbors?.left ?? (idx > 0 ? zones[idx - 1].id : undefined);
    const rightId = cur.neighbors?.right ?? (idx < zones.length - 1 ? zones[idx + 1].id : undefined);
    if (leftId && leftId !== cur.id && byId.has(leftId)) result.left = byId.get(leftId);
    if (rightId && rightId !== cur.id && byId.has(rightId)) result.right = byId.get(rightId);
    return result;
  }

  // 二维四角模式：先尊重明确配置的邻接图，保证拓扑可达、双向返回、不抖动
  const cornerDirs: readonly ZoneDirection[] = ['upLeft', 'upRight', 'downLeft', 'downRight'];
  const usedIds = new Set<string>([cur.id]);
  if (cur.neighbors) {
    for (const dir of cornerDirs) {
      const targetId = cur.neighbors[dir];
      if (!targetId || usedIds.has(targetId)) continue;
      const target = byId.get(targetId);
      if (target) {
        result[dir] = target;
        usedIds.add(target.id);
      }
    }
    return result;
  }

  // 无显式邻接表时的确定性几何推导（去重，防止同一目的地占两个角）
  const cx = cur.focusAnchor?.x ?? cur.centerX;
  const cy = cur.focusAnchor?.y ?? cur.centerY ?? 0;
  const candidates = zones
    .filter((z) => z.id !== cur.id)
    .map((z) => {
      const zx = z.focusAnchor?.x ?? z.centerX;
      const zy = z.focusAnchor?.y ?? z.centerY ?? 0;
      const dx = zx - cx;
      const dy = zy - cy;
      return { z, dx, dy, dist: Math.hypot(dx, dy) };
    })
    .sort((a, b) => a.dist - b.dist || a.z.id.localeCompare(b.z.id));

  for (const item of candidates) {
    if (usedIds.has(item.z.id)) continue;
    let preferredDirs: ZoneDirection[];
    if (Math.abs(item.dy) <= 16) {
      // 纯水平邻居：确定性映射到同侧上角优先，其次同侧下角
      preferredDirs = item.dx >= 0 ? ['upRight', 'downRight'] : ['upLeft', 'downLeft'];
    } else if (Math.abs(item.dx) <= 16) {
      // 纯垂直邻居：确定性映射到左角优先，其次右角
      preferredDirs = item.dy >= 0 ? ['downLeft', 'downRight'] : ['upLeft', 'upRight'];
    } else {
      const primary: ZoneDirection =
        item.dy < 0 ? (item.dx < 0 ? 'upLeft' : 'upRight') : item.dx < 0 ? 'downLeft' : 'downRight';
      preferredDirs = [primary];
    }
    const chosenDir = preferredDirs.find((d) => !result[d]);
    if (chosenDir) {
      result[chosenDir] = item.z;
      usedIds.add(item.z.id);
    }
  }
  return result;
}

/**
 * 世界坐标 → 舞台容器百分比（一维与二维共用，与 SVG viewBox 严格一致）。
 */
export function worldToStagePercent(
  worldX: number,
  worldY: number,
  camX: number,
  metrics: CameraMetrics,
  camY: number = metrics.viewY,
): { xPct: number; yPct: number } {
  const xPct = ((worldX - camX) / metrics.viewW) * 100;
  const yPct = ((worldY - camY) / metrics.viewH) * 100;
  return { xPct, yPct };
}

/** 舞台百分比 → 世界坐标逆变换（确保点击/拖拽/命中与渲染完全同一契约） */
export function stagePercentToWorld(
  xPct: number,
  yPct: number,
  camX: number,
  metrics: CameraMetrics,
  camY: number = metrics.viewY,
): { x: number; y: number } {
  return {
    x: camX + (xPct / 100) * metrics.viewW,
    y: camY + (yPct / 100) * metrics.viewH,
  };
}
