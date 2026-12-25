/**
 * 统一空间、锚点、占用预约与连续接近寻路校验（纯逻辑，零 DOM 依赖）。
 *
 * 核心约束（§4.1 / §18.3 / 补充 1 儿童耐心阈值）：
 * - 彻底禁止 >260 瞬移、无路径硬就位、无接近点直接回调；
 * - 区分 already_in_range / path_found / unreachable 三种确定结果；
 * - 校验真实路径终点与候选锚点的接触距离（默认 16 世界单位）且可达；
 * - 距离超过 JOG_DISTANCE_THRESHOLD (220 世界单位) 自动标记 shouldJog = true，
 *   以欢快小跑速度（~1.7x）将最远跨区行走压在 3-4 秒内，既保持连续寻路又不耗尽孩子耐心；
 * - 座位/床位/浴缸/货架取货位/排队位统一使用 OccupancyManager 预约与释放；
 * - 57 号 R3 / R6：接近 / 座位 / 门户的站位可以直接来自实体注册表的锚点（entityStandPoints），
 *   候选点照样走 buildApproachCandidates / planApproachPath，手写锚点表的老调用方签名不变。
 */
import type { FacingDir } from '../../types';
import {
  clampFloorPoint,
  findPathDetailed,
  isPixelPassable,
  type NavGrid,
  type NavMask,
  type Vec2,
} from '../../home/roomNav';
import { entityRefKey, type SceneEntityRef } from '../contracts';
import type { GateCheckResult } from '../mapRegistry';
import type { LocalAnchorKind } from './entityGeometry';
import type { EntityGeometryRegistry } from '../entityRegistry';

/** 超过此世界路径长度自动切换欢快小跑（约 1.7x 速度） */
export const JOG_DISTANCE_THRESHOLD = 220;
/** 点击物品/座椅接近时的自动小跑阈值（室内跨区点物品自动跑近再平滑切回步行） */
export const OBJECT_APPROACH_JOG_THRESHOLD = 160;
/** 常规散步速度（世界单位/秒；搭配 25u 步距约 2.40 步/秒——用户 2026-12-14 要求步频在 56 号的 2.24 基础上略微调快） */
export const ACTOR_WALK_SPEED = 60;
/** 跨房轻快小跑速度（世界单位/秒，步距 44u 时约 4.36 步/秒） */
export const ACTOR_JOG_SPEED = 192;
/** 合法直接互动的默认到达容差（世界单位） */
export const DEFAULT_APPROACH_TOLERANCE = 16;

export type UnifiedAnchorKind =
  | 'approach'
  | 'seat'
  | 'bed'
  | 'hand'
  | 'surface'
  | 'containerSlot'
  | 'interaction'
  | 'queue'
  | 'portal'
  | 'menu'
  | 'speech';

export interface UnifiedAnchorSpec {
  readonly owner: SceneEntityRef;
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly facing?: FacingDir;
  readonly kind: UnifiedAnchorKind;
  readonly radius?: number;
  readonly capacity?: number;
  readonly labelEn?: string;
  readonly labelZh?: string;
}

export type PathQueryResult =
  | {
      readonly status: 'already_in_range';
      readonly dest: Vec2;
      readonly dist: number;
      readonly anchorIndex: number;
    }
  | {
      readonly status: 'path_found';
      readonly dest: Vec2;
      readonly path: Vec2[];
      readonly totalLength: number;
      readonly shouldJog: boolean;
      readonly anchorIndex: number;
    }
  | {
      /** 有路，但被门禁或策略边界拦下（未借车、未付款、员工区、宠物门外等待） */
      readonly status: 'blocked';
      readonly reason: 'gate' | 'profile';
      readonly gate?: GateCheckResult;
      readonly dest: Vec2;
    }
  | {
      readonly status: 'unreachable';
      readonly reason: 'no_candidates' | 'blocked' | 'out_of_bounds';
    };

export interface ApproachPlanOptions {
  readonly segmentAllowed?: (from: Vec2, to: Vec2) => boolean;
  readonly reachTolerance?: number;
  readonly jogThreshold?: number;
  readonly maxEndpointDrift?: number;
  /** actor 策略掩码（普通人类 NPC 的人行道约束等） */
  readonly mask?: NavMask;
  /** 逐段校验有向门禁；任一段不允许即返回 blocked，绝不绕过门禁 */
  readonly gateCheck?: (from: Vec2, path: readonly Vec2[]) => GateCheckResult | null;
}

/** 逐段检查一条路径是否穿越了不允许通过的门禁（from 为起点，path 为路径点） */
export function checkPathGates(
  from: Vec2,
  path: readonly Vec2[],
  checkSegment: (a: Vec2, b: Vec2) => GateCheckResult | null,
): GateCheckResult | null {
  let prev = from;
  for (const next of path) {
    const res = checkSegment(prev, next);
    if (res && !res.allowed) return res;
    prev = next;
  }
  return null;
}

/** 计算折线路径总长度（世界单位） */
export function measurePathLength(start: Vec2, path: readonly Vec2[]): number {
  let total = 0;
  let prev = start;
  for (const pt of path) {
    total += Math.hypot(pt.x - prev.x, pt.y - prev.y);
    prev = pt;
  }
  return total;
}

/**
 * 统一接近路径规划：
 * 1. 先检查是否已处于任一合法接近点容差内（且该点在本 actor 策略下可站立）；
 * 2. 否则按候选锚点逐一执行真实 A* 寻路，严格校验终点确实贴近目标锚点（禁止把“停在障碍物另一侧的最近格”误判成到达）；
 * 3. 选择最短有效路径并做门禁校验；全部不可达时返回 unreachable，被门禁拦下返回 blocked，绝不伪造到达或瞬移。
 */
export function planApproachPath(
  grid: NavGrid,
  from: Vec2,
  candidates: readonly Vec2[],
  opts: ApproachPlanOptions = {},
): PathQueryResult {
  if (!candidates.length) {
    return { status: 'unreachable', reason: 'no_candidates' };
  }
  const reachTolerance = opts.reachTolerance ?? DEFAULT_APPROACH_TOLERANCE;
  const jogThreshold = opts.jogThreshold ?? JOG_DISTANCE_THRESHOLD;
  const maxEndpointDrift = opts.maxEndpointDrift ?? Math.max(reachTolerance + 6, 22);
  const mask = opts.mask;

  // 1) 已在合法接触范围内？需保证目标候选点本身在本 actor 策略下可站立且直线距离在容差内
  let bestInRange: { idx: number; dest: Vec2; dist: number } | null = null;
  const standable: Array<{ idx: number; dest: Vec2 } | null> = [];
  for (let i = 0; i < candidates.length; i++) {
    const dest = clampFloorPoint(candidates[i], grid);
    if (!isPixelPassable(grid, dest.x, dest.y, mask)) {
      standable.push(null);
      continue;
    }
    standable.push({ idx: i, dest });
    const dist = Math.hypot(dest.x - from.x, dest.y - from.y);
    if (dist <= reachTolerance && (!opts.segmentAllowed || opts.segmentAllowed(from, dest)) && (!bestInRange || dist < bestInRange.dist)) {
      bestInRange = { idx: i, dest, dist };
    }
  }
  if (bestInRange) {
    return {
      status: 'already_in_range',
      dest: bestInRange.dest,
      dist: bestInRange.dist,
      anchorIndex: bestInRange.idx,
    };
  }

  // 2) 对每个可站立候选锚点做真实 A* 寻路，按路径长度从短到长逐个校验门禁，取最短且真正触达终点的合法路径
  const found: { idx: number; dest: Vec2; path: Vec2[]; totalLength: number }[] = [];
  for (const slot of standable) {
    if (!slot) continue;
    const res = findPathDetailed(grid, from, slot.dest, { mask, segmentAllowed: opts.segmentAllowed });
    // 只有真正寻到的路才算：走不到，或者预算用完只给了半截（budgeted，57 号 A* 预算），都不当成找到
    if (res.status !== 'path' && res.status !== 'reached') continue;
    const drift = Math.hypot(res.dest.x - slot.dest.x, res.dest.y - slot.dest.y);
    if (drift > maxEndpointDrift) continue;
    found.push({ idx: slot.idx, dest: res.dest, path: res.path, totalLength: measurePathLength(from, res.path) });
  }
  found.sort((a, b) => a.totalLength - b.totalLength);
  for (const candidate of found) {
    if (candidate.path.length === 0) {
      return { status: 'already_in_range', dest: candidate.dest, dist: 0, anchorIndex: candidate.idx };
    }
    if (opts.gateCheck) {
      const denial = opts.gateCheck(from, candidate.path);
      if (denial && !denial.allowed) {
        return { status: 'blocked', reason: 'gate', gate: denial, dest: candidate.dest };
      }
    }
    return {
      status: 'path_found',
      dest: candidate.dest,
      path: candidate.path,
      totalLength: candidate.totalLength,
      shouldJog: candidate.totalLength > jogThreshold,
      anchorIndex: candidate.idx,
    };
  }

  // A denied route is useful only as feedback after the directed search.
  if (opts.segmentAllowed && opts.gateCheck) {
    const fallback = planApproachPath(grid, from, candidates, { ...opts, segmentAllowed: undefined });
    if (fallback.status === 'blocked') return fallback;
  }
  return { status: 'unreachable', reason: 'blocked' };
}

/** 围绕目标点生成主锚点 + 邻近备选接近点（用于家具/NPC/设施局部避让，绝不穿模）；primary 也可以直接传注册表锚点（取它的 point） */
export function buildApproachCandidates(
  primary: Vec2 | { readonly point: Vec2 },
  grid: NavGrid,
  offsets: readonly Vec2[] = [],
  mask?: NavMask,
): Vec2[] {
  const target = 'point' in primary ? primary.point : primary;
  const list: Vec2[] = [target, ...offsets];
  const ring = [
    { x: 0, y: 18 },
    { x: -24, y: 0 },
    { x: 24, y: 0 },
    { x: 0, y: -18 },
  ];
  for (const r of ring) {
    list.push({ x: target.x + r.x, y: target.y + r.y });
  }
  const seen = new Set<string>();
  const valid: Vec2[] = [];
  for (const pt of list) {
    const c = clampFloorPoint(pt, grid);
    const key = `${Math.round(c.x)},${Math.round(c.y)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (isPixelPassable(grid, c.x, c.y, mask)) valid.push(c);
  }
  return valid;
}

/** 来自实体注册表的一个站位：世界坐标 + 它是哪个实例哪个锚点的目标（到达后按 facing 转身、按 instanceId#anchorId 预约） */
export interface EntityStandPoint extends Vec2 {
  readonly instanceId: string;
  /** 目标锚点（点的那个：approach / seat_1 / portal……） */
  readonly anchorId: string;
  readonly kind: LocalAnchorKind;
  /** 站在这里该面朝哪：目标锚点的 facing，没有就取所用接近点的 */
  readonly facing?: FacingDir;
}

export interface EntityStandPointOptions {
  readonly grid: NavGrid;
  /** 只要这些实例的（省略 = 这张地图上全部） */
  readonly instanceIds?: readonly string[];
  /** 只要这些锚点种类（省略 = approach / seat / portal 三类；sleep / surface / grip 是附着点，不当行走目标） */
  readonly kinds?: readonly LocalAnchorKind[];
  readonly mask?: NavMask;
  /** 追加到每个目标点后面的备选偏移（和 buildApproachCandidates 的 offsets 同义） */
  readonly offsets?: readonly Vec2[];
}

/** 默认当作行走目标的锚点种类 */
const DEFAULT_STAND_KINDS: readonly LocalAnchorKind[] = ['approach', 'seat', 'portal'];

/**
 * 57 号 R3 / R6：把实例在注册表里的锚点（EntityGeometryRegistry.queryMapAnchors）变成接近候选：
 * - approach：锚点本身就是站位，直接用（被占 / 被挡时退到它周围的合法站位，规则和 walkToPoint 一样）；
 * - seat / portal：座位点和门槛不是站的地方——候选取同一实例的 approach 锚点，没有才退到目标点周围的合法站位；
 *   候选上记的仍是目标锚点（anchorId / kind / facing），planApproachPath 的 anchorIndex 指回这个数组。
 * 返回的每个元素都是 Vec2，直接交给 planApproachPath / walker.walkToPoint(target, …, { alternates })。
 */
export function entityStandPoints(registry: EntityGeometryRegistry, mapId: string, opts: EntityStandPointOptions): EntityStandPoint[] {
  const { grid, mask } = opts;
  const rows = registry.queryMapAnchors(mapId);
  const approachesOf = new Map<string, typeof rows>();
  for (const row of rows) {
    if (row.anchor.kind !== 'approach') continue;
    const list = approachesOf.get(row.instanceId);
    if (list) list.push(row);
    else approachesOf.set(row.instanceId, [row]);
  }
  const kinds = opts.kinds ?? DEFAULT_STAND_KINDS;
  const offsets = opts.offsets ?? [];
  const out: EntityStandPoint[] = [];
  const seen = new Set<string>();
  // 进来的点都是 buildApproachCandidates 的结果：已经落到格子中心、已经过了可走判断，这里只去重和贴标签
  const push = (point: Vec2, target: (typeof rows)[number], facing: FacingDir | undefined): void => {
    const key = `${target.instanceId}:${target.anchor.id}:${Math.round(point.x)},${Math.round(point.y)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ x: point.x, y: point.y, instanceId: target.instanceId, anchorId: target.anchor.id, kind: target.anchor.kind, ...(facing ? { facing } : {}) });
  };
  for (const target of rows) {
    if (!kinds.includes(target.anchor.kind)) continue;
    if (opts.instanceIds && !opts.instanceIds.includes(target.instanceId)) continue;
    const facing = target.anchor.facing;
    if (target.anchor.kind === 'approach') {
      for (const pt of buildApproachCandidates(target.anchor, grid, offsets, mask)) push(pt, target, facing);
      continue;
    }
    const approaches = approachesOf.get(target.instanceId);
    if (approaches) {
      for (const approach of approaches) {
        for (const pt of buildApproachCandidates(approach.anchor, grid, offsets, mask)) push(pt, target, facing ?? approach.anchor.facing);
      }
    } else {
      for (const pt of buildApproachCandidates(target.anchor, grid, offsets, mask)) push(pt, target, facing);
    }
  }
  return out;
}

// ───────────────────── Occupancy / Reservation ─────────────────────

export type OccupancyPriority = 1 | 2 | 3; // 1 = AI wander, 2 = active task, 3 = player explicit
export type OccupancyStatus = 'free' | 'reserved' | 'occupied';

export interface OccupancyClaim {
  readonly slotKey: string;
  readonly actorId: string;
  readonly token: number;
  readonly status: 'reserved' | 'occupied';
  readonly priority: OccupancyPriority;
}

export function occupancySlotKey(owner: SceneEntityRef, anchorId = 'default'): string {
  return `${entityRefKey(owner)}#${anchorId}`;
}

/**
 * 排他锚点预约与占用管理器（床位/座位/浴缸/取货点/排队位共用）。
 * - 玩家显式指令优先级（3）高于 AI 闲逛（1），但不可抢占正在进行的不可中断占用；
 * - 取消、超时或场景销毁时按 token / actorId 立即释放，绝不泄漏死锁。
 */
export class OccupancyManager {
  private readonly claims = new Map<string, OccupancyClaim>();

  statusOf(slotKey: string): OccupancyStatus {
    return this.claims.get(slotKey)?.status ?? 'free';
  }

  holderOf(slotKey: string): OccupancyClaim | null {
    return this.claims.get(slotKey) ?? null;
  }

  reserve(
    slotKey: string,
    actorId: string,
    token: number,
    priority: OccupancyPriority = 3,
  ): { ok: boolean; displaced?: OccupancyClaim } {
    const cur = this.claims.get(slotKey);
    if (cur) {
      if (cur.actorId === actorId && cur.token === token) return { ok: true };
      if (cur.actorId === actorId && cur.status === 'reserved') {
        this.claims.set(slotKey, { slotKey, actorId, token, status: 'reserved', priority });
        return { ok: true, displaced: cur };
      }
      // 仅允许更高优先级抢占尚未进入 occupied 的低优先级预约
      if (cur.status === 'reserved' && priority > cur.priority) {
        this.claims.set(slotKey, { slotKey, actorId, token, status: 'reserved', priority });
        return { ok: true, displaced: cur };
      }
      return { ok: false };
    }
    this.claims.set(slotKey, { slotKey, actorId, token, status: 'reserved', priority });
    return { ok: true };
  }

  occupy(slotKey: string, actorId: string, token: number, priority: OccupancyPriority = 3): boolean {
    const cur = this.claims.get(slotKey);
    if (cur && cur.actorId !== actorId) {
      if (cur.status === 'occupied' || priority <= cur.priority) return false;
    }
    this.claims.set(slotKey, { slotKey, actorId, token, status: 'occupied', priority });
    return true;
  }

  release(slotKey: string, token?: number): void {
    const cur = this.claims.get(slotKey);
    if (!cur) return;
    if (token !== undefined && cur.token !== token) return;
    this.claims.delete(slotKey);
  }

  releaseToken(token: number): void {
    for (const [k, v] of [...this.claims.entries()]) {
      if (v.token === token) this.claims.delete(k);
    }
  }

  releaseActor(actorId: string): void {
    for (const [k, v] of [...this.claims.entries()]) {
      if (v.actorId === actorId) this.claims.delete(k);
    }
  }

  clearAll(): void {
    this.claims.clear();
  }

  count(): number {
    return this.claims.size;
  }
}
