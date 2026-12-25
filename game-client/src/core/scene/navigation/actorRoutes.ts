/**
 * 统一角色路线策略推进器（纯逻辑，零 DOM 依赖）。
 *
 * 供小屋宠物与超市老板 Leo / 路人 / 打工顾客共用（§15.3）：
 * - RoutePolicy 只产出目标坐标与等待时间，绝不直接瞬移坐标；
 * - 所有移动均经 NavGrid 真实 A* 寻路，推进走 actorMovement.stepActorMotion（57 号 §4.3：逐段透视折算、扫掠、真实 trace，
 *   不再自己调 advanceAlongPath）；给了 collision 还对实体几何扫掠；
 * - 支持注入确定性 RNG（seeded RNG），确保 T30 可复现回放。
 */
import type { FacingDir } from '../../types';
import {
  clampFloorPoint,
  findPath,
  isPixelWalkable,
  pickRandomWalkablePoint,
  type NavGrid,
  type Vec2,
} from '../../home/roomNav';
import type { RoutePolicy } from '../contracts';
import { createActorMotion, stepActorMotion, type ActorMotion, type MotionCollisionContext } from '../movement/actorMovement';
import { segmentPointDistance } from './collision';

export interface RouteActorState {
  readonly id: string;
  x: number;
  y: number;
  facing: 1 | -1;
  facingDir: FacingDir;
  path: Vec2[];
  walkPhase: number;
  dwellMs: number;
  waypointIndex: number;
  policy: RoutePolicy;
  /** 是否正处于目标阻塞重试冷却 */
  blockedWaitMs: number;
  /** 57 号：真实走路的状态（第一次走路时建）；x / y / facing / walkPhase / path 是它的投影 */
  motion?: ActorMotion;
}

export interface RouteZoneRange {
  readonly minX: number;
  readonly maxX: number;
  readonly minY?: number;
  readonly maxY?: number;
}

export interface RouteStepContext {
  readonly nav: NavGrid;
  readonly anchors: ReadonlyMap<string, Vec2>;
  readonly zoneBounds: ReadonlyMap<string, RouteZoneRange>;
  readonly actorPositions: ReadonlyMap<string, Vec2>;
  readonly queueSlotFor?: (queueId: string, actorId: string) => Vec2 | null;
  readonly walkSpeed: number;
  readonly dtMs: number;
  readonly rng: () => number;
  /** 57 号 §4.3：实体几何碰撞（给了就对实体扫掠，不穿货架 / 柜台） */
  readonly collision?: MotionCollisionContext;
}

export interface RouteStepResult {
  readonly state: RouteActorState;
  readonly moved: number;
  readonly arrivedWaypoint: boolean;
  readonly blocked: boolean;
}

export function createRouteActorState(
  id: string,
  pos: Vec2,
  policy: RoutePolicy,
  facingDir: FacingDir = 'down',
): RouteActorState {
  return {
    id,
    x: pos.x,
    y: pos.y,
    facing: facingDir === 'left' ? -1 : 1,
    facingDir,
    path: [],
    walkPhase: 0,
    dwellMs: 0,
    waypointIndex: 0,
    policy,
    blockedWaitMs: 0,
  };
}

function pickPointInZones(
  nav: NavGrid,
  zoneIds: readonly string[],
  zoneBounds: ReadonlyMap<string, RouteZoneRange>,
  rng: () => number,
  from: Vec2,
): Vec2 | null {
  if (!zoneIds.length) {
    return pickRandomWalkablePoint(nav, rng, { point: from, minDist: 48 });
  }
  const activeRanges = zoneIds
    .map((id) => zoneBounds.get(id))
    .filter((b): b is RouteZoneRange => Boolean(b));
  if (!activeRanges.length) {
    return pickRandomWalkablePoint(nav, rng, { point: from, minDist: 48 });
  }
  for (let tries = 0; tries < 24; tries++) {
    const pt = pickRandomWalkablePoint(nav, rng, { point: from, minDist: 40 });
    if (!pt) return null;
    if (
      activeRanges.some(
        (r) =>
          pt.x >= r.minX &&
          pt.x <= r.maxX &&
          (r.minY === undefined || pt.y >= r.minY) &&
          (r.maxY === undefined || pt.y <= r.maxY),
      )
    ) {
      return pt;
    }
  }
  // 兜底：取目标区中点附近可行走点
  const range = activeRanges[Math.floor(rng() * activeRanges.length) % activeRanges.length];
  const fallbackY =
    range.minY !== undefined && range.maxY !== undefined ? (range.minY + range.maxY) * 0.5 : 260;
  const mid = clampFloorPoint({ x: (range.minX + range.maxX) * 0.5, y: fallbackY }, nav);
  return isPixelWalkable(nav, mid.x, mid.y) ? mid : null;
}

export function stepRouteActor(prev: RouteActorState, ctx: RouteStepContext): RouteStepResult {
  const next: RouteActorState = {
    ...prev,
    path: prev.path.map((p) => ({ ...p })),
  };

  if (next.policy.kind === 'manual') {
    if (!next.path.length) {
      return { state: next, moved: 0, arrivedWaypoint: false, blocked: false };
    }
    return advanceActor(next, ctx);
  }

  // 若仍在行进中，继续沿当前路径平滑前进
  if (next.path.length > 0) {
    return advanceActor(next, ctx);
  }

  // 停顿计时
  if (next.dwellMs > 0) {
    next.dwellMs = Math.max(0, next.dwellMs - ctx.dtMs);
    return { state: next, moved: 0, arrivedWaypoint: false, blocked: false };
  }

  if (next.blockedWaitMs > 0) {
    next.blockedWaitMs = Math.max(0, next.blockedWaitMs - ctx.dtMs);
    return { state: next, moved: 0, arrivedWaypoint: false, blocked: true };
  }

  const pos: Vec2 = { x: next.x, y: next.y };
  let target: Vec2 | null = null;

  if (next.policy.kind === 'stationary') {
    const anchor = ctx.anchors.get(next.policy.anchorId);
    if (anchor && Math.hypot(anchor.x - pos.x, anchor.y - pos.y) > 12) {
      target = anchor;
    }
  } else if (next.policy.kind === 'fixed') {
    const wps = next.policy.waypoints;
    if (wps.length > 0 && next.waypointIndex < wps.length) {
      const anchor = ctx.anchors.get(wps[next.waypointIndex]);
      if (anchor) {
        if (Math.hypot(anchor.x - pos.x, anchor.y - pos.y) <= 14) {
          if (next.waypointIndex + 1 < wps.length) {
            next.waypointIndex += 1;
            next.dwellMs = 900 + Math.floor(ctx.rng() * 1200);
          } else if (next.policy.loop) {
            next.waypointIndex = 0;
            next.dwellMs = 1100 + Math.floor(ctx.rng() * 1400);
          }
          return { state: next, moved: 0, arrivedWaypoint: true, blocked: false };
        }
        target = anchor;
      }
    }
  } else if (next.policy.kind === 'wander') {
    target = pickPointInZones(ctx.nav, next.policy.zoneIds, ctx.zoneBounds, ctx.rng, pos);
    const [minDwell, maxDwell] = next.policy.dwellMs;
    next.dwellMs = minDwell + Math.floor(ctx.rng() * Math.max(1, maxDwell - minDwell));
  } else if (next.policy.kind === 'follow') {
    const leader = ctx.actorPositions.get(next.policy.actorId);
    if (leader) {
      const dist = Math.hypot(leader.x - pos.x, leader.y - pos.y);
      if (dist > next.policy.distance + 18) {
        const dx = pos.x - leader.x;
        const dy = pos.y - leader.y;
        const len = Math.max(1, Math.hypot(dx, dy));
        target = clampFloorPoint(
          {
            x: leader.x + (dx / len) * next.policy.distance,
            y: leader.y + (dy / len) * next.policy.distance,
          },
          ctx.nav,
        );
      }
    }
  } else if (next.policy.kind === 'queue') {
    const slot = ctx.queueSlotFor?.(next.policy.queueId, next.id) ?? null;
    if (slot && Math.hypot(slot.x - pos.x, slot.y - pos.y) > 10) {
      target = slot;
    }
  }

  if (!target) {
    return { state: next, moved: 0, arrivedWaypoint: false, blocked: false };
  }

  const dest = clampFloorPoint(target, ctx.nav);
  if (!isPixelWalkable(ctx.nav, dest.x, dest.y)) {
    next.blockedWaitMs = 600;
    return { state: next, moved: 0, arrivedWaypoint: false, blocked: true };
  }

  const path = findPath(ctx.nav, pos, dest);
  if (!path.length) {
    if (Math.hypot(dest.x - pos.x, dest.y - pos.y) <= 14) {
      return { state: next, moved: 0, arrivedWaypoint: true, blocked: false };
    }
    next.blockedWaitMs = 700;
    return { state: next, moved: 0, arrivedWaypoint: false, blocked: true };
  }

  next.path = path;
  // 刚拿到新路径，等待清零马上走
  if (next.policy.kind === 'wander') {
    // 保留到达后再停顿
    next.dwellMs = 0;
  }
  return advanceActor(next, ctx);
}

function advanceActor(next: RouteActorState, ctx: RouteStepContext): RouteStepResult {
  const m = next.motion ?? (next.motion = createActorMotion({ x: next.x, y: next.y }, next.facingDir));
  if (Math.abs(m.x - next.x) > 1e-9 || Math.abs(m.y - next.y) > 1e-9) {
    // 外面改过坐标（换场、被传送）：走路状态跟着归位
    m.x = next.x;
    m.y = next.y;
    m.facing = next.facing;
    m.facingDir = next.facingDir;
    m.walkPhase = next.walkPhase;
  }
  m.path = next.path;
  m.facing = next.facing;
  // 57 号 §4.1：透视前的地面速度，stepActorMotion 逐段按各自方向折算（一帧跨拐点时第二段用自己的系数）
  const step = stepActorMotion(m, ctx.dtMs, { grid: ctx.nav, groundSpeed: ctx.walkSpeed, collision: ctx.collision });
  next.x = m.x;
  next.y = m.y;
  next.facing = m.facing;
  next.path = m.path;
  next.walkPhase = m.walkPhase;
  if (step.moved > 0.08) next.facingDir = m.facingDir;
  let arrivedWaypoint = false;
  if (step.arrived) {
    arrivedWaypoint = true;
    next.facingDir = 'down';
    if (next.policy.kind === 'fixed') {
      const wps = next.policy.waypoints;
      if (next.waypointIndex + 1 < wps.length) {
        next.waypointIndex += 1;
        next.dwellMs = 900 + Math.floor(ctx.rng() * 1400);
      } else if (next.policy.loop && wps.length > 0) {
        next.waypointIndex = 0;
        next.dwellMs = 1100 + Math.floor(ctx.rng() * 1400);
      }
    } else if (next.policy.kind === 'wander') {
      const [minDwell, maxDwell] = next.policy.dwellMs;
      next.dwellMs = minDwell + Math.floor(ctx.rng() * Math.max(1, maxDwell - minDwell));
    }
  }
  return { state: next, moved: step.moved, arrivedWaypoint, blocked: false };
}

/**
 * 玩家前方路线被 point 挡住时的让路方向（公共几何，clearance / lookAhead 由业务传入）。
 *
 * 从 start 沿 path 折线向前看 lookAhead 距离：point 到这段前瞻折线的最近距离 < clearance 时，
 * 返回被挡那一段的单位前进方向（沿它的垂向让开最有效）；否则返回 undefined。
 * 零长线段跳过；前瞻耗尽即停；投影距离复用 collision.segmentPointDistance。
 */
export function routeBlockingDirection(
  point: Vec2,
  start: Vec2,
  path: readonly Vec2[],
  clearance: number,
  lookAhead: number,
): Vec2 | undefined {
  let from = start;
  let remaining = lookAhead;
  for (const to of path) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const distance = Math.hypot(dx, dy);
    if (!distance) continue;
    const direction = { x: dx / distance, y: dy / distance };
    const span = Math.min(remaining, distance);
    const end = span > 0 ? { x: from.x + direction.x * span, y: from.y + direction.y * span } : from;
    if (segmentPointDistance(from, end, point) < clearance) return direction;
    remaining -= span;
    if (remaining <= 0) return undefined;
    from = to;
  }
  return undefined;
}

export interface YieldRouteOptions<T extends { length: number }> {
  /** 让路者当前位置 */
  readonly position: Vec2;
  /** 玩家位置（没有 heading 时用它指向 position 的方向） */
  readonly player: Vec2;
  /** 玩家前方路线折线（routeBlockingDirection 的 path） */
  readonly route: readonly Vec2[];
  /** 路线被挡方向（routeBlockingDirection 的结果）；省略时从玩家指向让路者 */
  readonly heading?: Vec2;
  /** 离路线多近算挡路 */
  readonly clearance: number;
  /** 路线投影向前看多远 */
  readonly lookAhead: number;
  /** 让路落脚点离当前位置的距离 */
  readonly offset: number;
  /** 规划路线长度上限（超过算绕远） */
  readonly maxLength: number;
  /** 候选落脚点是否已被占用 */
  readonly occupied: (point: Vec2) => boolean;
  /** 规划到候选点的路线；不可达返回 null / undefined */
  readonly plan: (point: Vec2) => T | null | undefined;
}

export interface YieldRouteResult<T extends { length: number }> {
  readonly point: Vec2;
  /** plan 返回的原对象（不复制，保留原型） */
  readonly path: T;
}

/**
 * 给站在玩家路线上的角色挑一个让路落脚点（公共层，无场景特判）：
 * 候选方向依次是路线的垂向正 / 反，再同向 / 反向；每个候选点过滤：
 * 占用（occupied）、仍挡玩家路线（routeBlockingDirection）、不可达（plan 空）、绕远（length > maxLength）。
 * 返回第一个通过的点与 plan 原对象；全被过滤返回 undefined。
 */
export function findYieldRoute<T extends { length: number }>(
  options: YieldRouteOptions<T>,
): YieldRouteResult<T> | undefined {
  const { position, player, route, heading, clearance, lookAhead, offset, maxLength, occupied, plan } = options;
  let direction = heading;
  if (!direction) {
    const dx = position.x - player.x;
    const dy = position.y - player.y;
    const distance = Math.hypot(dx, dy);
    direction = distance > 0 ? { x: dx / distance, y: dy / distance } : { x: 1, y: 0 };
  }
  const perpendicular = { x: -direction.y, y: direction.x };
  const candidates = [
    perpendicular,
    { x: -perpendicular.x, y: -perpendicular.y },
    direction,
    { x: -direction.x, y: -direction.y },
  ];
  for (const candidate of candidates) {
    const point = { x: position.x + candidate.x * offset, y: position.y + candidate.y * offset };
    if (occupied(point)) continue;
    if (routeBlockingDirection(point, player, route, clearance, lookAhead)) continue;
    const path = plan(point);
    if (!path || path.length > maxLength) continue;
    return { point, path };
  }
  return undefined;
}
