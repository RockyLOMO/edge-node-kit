/**
 * 57 号 R3 / H-07：把实体注册表的站位（entityStandPoints）整理成场景交互可直接消费的候选。
 *
 * 以前场景里各自手写「先试正前方，再试左右」或直接读锚点坐标；小屋里已经能用 entityStandPoints，
 * 但小镇 / 银行等场景没有调用方。这里按目标锚点（seat_1 / seat_2 / approach……）分组：
 * - 一组里的第一个点（entityStandPoints 保证是 approach / 锚点本身）当主站位，其余合法环形点当备选；
 * - 组按离角色当前位置由近到远排序，同距离按 instanceId / anchorId / 坐标稳定排序，结果可复现；
 * - accept 由场景决定（例如按 NPC 占座 / OccupancyManager 预约状态筛掉已占座位）。
 * 不改变 entityStandPoints 的规则：所有点仍然来自注册表锚点 + buildApproachCandidates 的可走校验。
 */
import type { FacingDir } from '../types';
import type { Vec2 } from '../home/roomNav';
import type { LocalAnchorKind } from '../scene/navigation/entityGeometry';
import type { EntityGeometryRegistry } from '../scene/entityRegistry';
import {
  entityStandPoints,
  type EntityStandPoint,
  type EntityStandPointOptions,
} from '../scene/navigation/spatialAnchors';

export interface EntityStandChoice {
  readonly instanceId: string;
  readonly anchorId: string;
  readonly kind: LocalAnchorKind;
  readonly facing?: FacingDir;
  /** 主站位：交给走位层当目标点 */
  readonly stand: EntityStandPoint;
  /** 主站位不可达时的备选合法站位 */
  readonly alternates: readonly EntityStandPoint[];
  /** 主站位到起点的直线距离（多锚点间挑最近；真实行走仍由寻路决定） */
  readonly distance: number;
}

export interface ChooseEntityStandOptions extends EntityStandPointOptions {
  /** 角色当前位置（世界坐标） */
  readonly from: Vec2;
  /** 过滤目标锚点（例如 seat_1 被 NPC 占了就只留 seat_2） */
  readonly accept?: (anchorId: string, kind: LocalAnchorKind) => boolean;
  /** 最多返回几组（省略 = 全部） */
  readonly limit?: number;
}

/** 按目标锚点分组、按离角色就近排序的站位候选（可复现） */
export function chooseEntityStands(
  registry: EntityGeometryRegistry,
  mapId: string,
  opts: ChooseEntityStandOptions,
): EntityStandChoice[] {
  const { from, accept, limit, ...standOpts } = opts;
  const points = entityStandPoints(registry, mapId, standOpts);
  const groups = new Map<string, { points: EntityStandPoint[]; distance: number }>();
  for (const point of points) {
    if (accept && !accept(point.anchorId, point.kind)) continue;
    const key = `${point.instanceId}\u0000${point.anchorId}`;
    const distance = Math.hypot(point.x - from.x, point.y - from.y);
    const group = groups.get(key);
    if (group) {
      group.points.push(point);
      if (distance < group.distance) group.distance = distance;
    } else {
      groups.set(key, { points: [point], distance });
    }
  }
  const ordered = [...groups.values()].sort((a, b) => {
    const delta = a.distance - b.distance;
    if (Math.abs(delta) > 1e-6) return delta;
    const pa = a.points[0]!;
    const pb = b.points[0]!;
    return (
      pa.instanceId.localeCompare(pb.instanceId) ||
      pa.anchorId.localeCompare(pb.anchorId) ||
      pa.x - pb.x ||
      pa.y - pb.y
    );
  });
  const choices = ordered.map(({ points: list, distance }): EntityStandChoice => {
    const first = list[0]!;
    return {
      instanceId: first.instanceId,
      anchorId: first.anchorId,
      kind: first.kind,
      ...(first.facing ? { facing: first.facing } : {}),
      stand: first,
      alternates: list.slice(1),
      distance,
    };
  });
  return limit === undefined ? choices : choices.slice(0, Math.max(0, limit));
}

/** 最近的一组站位（没有可用站位返回 null） */
export function chooseNearestEntityStand(
  registry: EntityGeometryRegistry,
  mapId: string,
  opts: ChooseEntityStandOptions,
): EntityStandChoice | null {
  return chooseEntityStands(registry, mapId, { ...opts, limit: 1 })[0] ?? null;
}
