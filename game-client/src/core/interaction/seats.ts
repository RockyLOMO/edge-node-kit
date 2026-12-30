/**
 * 全场景通用座椅能力（纯逻辑，零 DOM）——图3「凳子可以坐下，所有凳子底层抽象复用，新凳子继承坐下」。
 *
 * 任何家具 / 凳子只要满足两点就能直接坐下，不需要在场景里写任何 sit switch：
 * 1. 在实体几何注册表里带 `kind: 'seat'` 的座位锚点（point = 坐下后角色脚底世界锚点，facing = 坐下朝向）
 *    以及可走的 approach 锚点（approach / buildApproachCandidates 派生主站位与备选站位）；
 * 2. 构造一份 SeatSpec 交给 SeatSessionController.sit(spec)。
 *
 * 统一保证（取代小镇 / 银行 / 超市各自手写的局部 seated 布尔值）：
 * - 用 OccupancyManager 按 (owner, anchorId) 预约 → 到达 occupy → 起身按 token releaseToken，绝不泄漏；
 * - 座位被其他角色 / NPC 占用时不进入候选；
 * - 坐下通过 SeatActorPort.applySeated 提交锁定脚点 + 视觉 sortY + 坐姿画面，离开座位 applyStanding 回到
 *   choice.stand 这个「经过可走校验的接近站位」，绝不把角色留在长椅 / 桌子 solid 碰撞体里站起来。
 */
import type { FacingDir } from '../types';
import type { Vec2 } from '../home/roomNav';
import type { NavGrid } from '../home/roomNav';
import { seatedVisualSortY, type SceneEntityRef } from '../scene/contracts';
import { canonicalChairFacing, resolveChairSeatPose, seatHipRise, type ChairSeatPoseInput, type ResolvedSeatPose, type SeatedKind } from '../scene/interaction/seatTypes';
export { canonicalChairFacing, resolveChairSeatPose, type ChairSeatPoseInput, type ResolvedSeatPose };
import type { EntityGeometryRegistry } from '../scene/entityRegistry';
import { OccupancyManager, occupancySlotKey } from '../scene/navigation/spatialAnchors';
import { HOME_INDOOR_PROFILE } from '../scene/actor/indoorActorProfile';
import { chooseEntityStands, type EntityStandChoice } from './sceneStands';
import { bindInteractionVoice } from './voiceBinding';
import type { InteractionLifecycle, InteractionVoiceRefs } from './lifecycle';

/** 角色坐姿臀底在画布上的高度（character.ts sit 臀片底部约 y=300），换算到世界单位高出脚点的距离 */
export { SEAT_HIP_CANVAS_Y } from '../scene/interaction/seatTypes';
export const SEAT_HIP_RISE = seatHipRise(HOME_INDOOR_PROFILE.human);

/** 座面顶面世界 Y → 角色节点脚点世界 Y（让臀底正好落在座面上） */
export function seatNodeFootY(surfaceY: number, hipRise: number = SEAT_HIP_RISE): number {
  return Math.round((surfaceY + hipRise) * 100) / 100;
}

/** A single physical chair. The approach belongs to the same instance as the seat. */
export interface EntityChair {
  readonly instanceId: string;
  readonly owner: string;
  readonly seat: Vec2 & { readonly facing: FacingDir };
  readonly approach: Vec2;
}

/** A stale position must never reserve a removed, moved, or turned chair. */
export function chairIsCurrent(registry: EntityGeometryRegistry, chair: EntityChair): boolean {
  const anchors = registry.getResolved(chair.instanceId)?.anchors;
  const seat = anchors?.find(a => a.kind === 'seat');
  const approach = anchors?.find(a => a.kind === 'approach');
  return !!seat && !!approach && seat.point.x === chair.seat.x && seat.point.y === chair.seat.y
    && seat.facing === chair.seat.facing && approach.point.x === chair.approach.x && approach.point.y === chair.approach.y;
}

/** Keep the seated rig on its chair's axis. A person across the table may change sides. */
export function seatedFacingToward(seat: EntityChair['seat'], other: Vec2): FacingDir {
  const horizontal = seat.facing === 'left' || seat.facing === 'right';
  const delta = horizontal ? other.x - seat.x : other.y - seat.y;
  if (delta === 0) return seat.facing;
  return horizontal ? delta > 0 ? 'right' : 'left' : delta > 0 ? 'down' : 'up';
}

/** Prefer the nearest open chair for oneself, or a chair facing one's companion for a guest.
 * The caller owns reservations and checks reachability with the actor's normal path planner. */
export function chooseChair<T extends EntityChair>(
  chairs: readonly T[], registry: EntityGeometryRegistry, person: Vec2,
  intent: 'sit' | 'host', available: (chair: T) => boolean,
): T | undefined {
  const score = (c: T) => {
    const distance = Math.hypot(c.approach.x - person.x, c.approach.y - person.y);
    return intent === 'sit' ? distance : seatedFacingToward(c.seat, person) === c.seat.facing ? -distance : distance;
  };
  return chairs.filter(c => chairIsCurrent(registry, c))
    .sort((a, b) => score(a) - score(b) || a.instanceId.localeCompare(b.instanceId))
    .find(available);
}

export interface SeatSpec {
  readonly id: string;
  /** 实体几何注册表里的实例 id（seat 锚点必须挂在这个实例上） */
  readonly instanceId: string;
  readonly stationId?: string;
  /** OccupancyManager 预约用的归属引用 */
  readonly owner: SceneEntityRef;
  readonly noun: { readonly en: string; readonly zh: string };
  readonly seatKind?: SeatedKind;
  /** 限定可用座位锚点 id（省略 = 该实例上所有 kind='seat' 锚点） */
  readonly anchorIds?: readonly string[];
  /** 座面顶面世界 Y（校验与诊断用） */
  readonly surfaceY?: number;
  /** 坐姿视觉排序高度（或函数）；省略按 seatedVisualSortY 计算 */
  readonly visualSortY?: number | ((seat: Vec2, anchorId: string) => number);
  readonly voiceDefId?: string | null;
  readonly bubble?: { readonly en: string; readonly zh: string; readonly icon?: string };
}

export interface ActiveSeat {
  readonly spec: SeatSpec;
  readonly anchorId: string;
  readonly token: number;
  readonly seatPoint: Vec2;
  readonly exitPoint: Vec2;
  readonly facing: FacingDir;
  readonly sortY: number;
}

export interface SeatActorPort {
  readonly pos: Vec2;
  applySeated(state: {
    readonly x: number;
    readonly y: number;
    readonly sortY: number;
    readonly facing: FacingDir;
    readonly seatKind: SeatedKind;
    readonly spec: SeatSpec;
  }): void;
  applyStanding(exit: Vec2, facing: FacingDir): void;
}

export interface SeatSessionControllerOptions {
  readonly actorId?: string;
  readonly interaction: InteractionLifecycle;
  readonly occupancy: OccupancyManager;
  readonly geometry: EntityGeometryRegistry;
  readonly mapId: string;
  readonly grid: () => NavGrid;
  readonly actor: SeatActorPort;
  readonly isCurrent?: () => boolean;
  /** 场景额外占座条件（例如 NPC 日程已坐的位子） */
  readonly isSeatTakenByOther?: (spec: SeatSpec, anchorId: string) => boolean;
  readonly voiceFor?: (spec: SeatSpec) => InteractionVoiceRefs;
  readonly onChange?: (active: ActiveSeat | null) => void;
  readonly onBusy?: (spec: SeatSpec) => void;
  readonly onRejected?: (spec: SeatSpec, messageEn?: string) => void;
}

export class SeatSessionController {
  private current: ActiveSeat | null = null;

  constructor(private readonly opts: SeatSessionControllerOptions) {}

  get active(): ActiveSeat | null {
    return this.current;
  }

  get isSeated(): boolean {
    return this.current !== null;
  }

  seatAvailable(spec: SeatSpec, anchorId: string): boolean {
    if (spec.anchorIds && !spec.anchorIds.includes(anchorId)) return false;
    const slotKey = occupancySlotKey(spec.owner, anchorId);
    if (this.opts.occupancy.statusOf(slotKey) !== 'free') return false;
    if (this.opts.isSeatTakenByOther?.(spec, anchorId)) return false;
    return true;
  }

  availableSeats(spec: SeatSpec): EntityStandChoice[] {
    return chooseEntityStands(this.opts.geometry, this.opts.mapId, {
      from: this.opts.actor.pos,
      grid: this.opts.grid(),
      instanceIds: [spec.instanceId],
      kinds: ['seat'],
      accept: (anchorId) => this.seatAvailable(spec, anchorId),
    });
  }

  hasFreeSeat(spec: SeatSpec): boolean {
    return this.availableSeats(spec).length > 0;
  }

  /** 发起一次「走到座位旁 → 预约占座 → 坐下」；已有坐姿先起身再选新座位。 */
  sit(spec: SeatSpec, action?: { id: string; onSeated(): void }): boolean {
    this.standUp();
    const choice = this.availableSeats(spec)[0];
    if (!choice) {
      this.opts.onBusy?.(spec);
      return false;
    }
    const seatRow = this.opts.geometry
      .queryMapAnchors(this.opts.mapId)
      .find(r => r.instanceId === spec.instanceId && r.anchor.id === choice.anchorId);
    const seatPoint: Vec2 = seatRow
      ? { x: seatRow.anchor.point.x, y: seatRow.anchor.point.y }
      : { x: choice.stand.x, y: choice.stand.y };
    const facing: FacingDir = (seatRow?.anchor.facing ?? choice.facing ?? 'down') as FacingDir;
    const exitPoint: Vec2 = { x: choice.stand.x, y: choice.stand.y };
    const seatKind: SeatedKind = spec.seatKind ?? 'chair';
    const sortY = typeof spec.visualSortY === 'function'
      ? spec.visualSortY(seatPoint, choice.anchorId)
      : spec.visualSortY ?? seatedVisualSortY(seatKind, seatPoint.y, facing);
    const voice = action ? undefined : this.opts.voiceFor
      ? this.opts.voiceFor(spec)
      : bindInteractionVoice({
          defId: spec.voiceDefId ?? null,
          noun: spec.noun,
          actionId: 'sit',
          declaredActions: ['sit', 'stand'],
        });
    const slotKey = occupancySlotKey(spec.owner, choice.anchorId);

    const outcome = this.opts.interaction.run({
      actorId: this.opts.actorId ?? 'player',
      target: spec.owner,
      actionId: action?.id ?? 'sit',
      stand: exitPoint,
      faceX: seatPoint.x,
      alternates: choice.alternates.map(a => ({ x: a.x, y: a.y })),
      reachTolerance: 6,
      reserve: { owner: spec.owner, anchorId: choice.anchorId, priority: 3 },
      voice,
      isCurrent: this.opts.isCurrent,
      onSettled: (outcome) => {
        if (outcome.status === 'rejected' || outcome.status === 'blocked') {
          this.opts.onRejected?.(spec, outcome.messageEn);
        }
      },
      perform: ({ token }) => {
        if (this.opts.isCurrent && !this.opts.isCurrent()) return false;
        const holder = this.opts.occupancy.holderOf(slotKey);
        if (holder && holder.token !== token) return false;
        const next: ActiveSeat = { spec, anchorId: choice.anchorId, token, seatPoint, exitPoint, facing, sortY };
        this.current = next;
        this.opts.actor.applySeated({ x: seatPoint.x, y: seatPoint.y, sortY, facing, seatKind, spec });
        this.opts.onChange?.(next);
        action?.onSeated();
        return true;
      },
    });
    return outcome.status === 'pending' || outcome.status === 'committed' || this.current !== null;
  }

  /** 起身：释放座位占用 token；reposition !== false（默认）时把角色放回可走脱离站位并解除坐姿锁定。 */
  standUp(opts?: { reposition?: boolean }): boolean {
    const active = this.current;
    if (!active) return false;
    this.current = null;
    this.opts.occupancy.releaseToken(active.token);
    if (opts?.reposition !== false) this.opts.actor.applyStanding(active.exitPoint, active.facing);
    this.opts.onChange?.(null);
    return true;
  }

  dispose(): void {
    this.standUp();
  }
}
