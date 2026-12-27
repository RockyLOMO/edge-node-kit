/**
 * 统一角色姿态与占用状态控制器（纯状态管理，可供单测与 UI 运行时共用）。
 *
 * 解决 B06 / B07 / B08（§4.2 / §7.1 / §7.2）：
 * - 单一真实来源维护角色 posture（free / approaching / acting / seated / lying / bathing / exiting）、
 *   锚点坐标、朝向、脱离站位（exitAnchor）与临时洗澡装扮覆盖（render-only，不污染存档）；
 * - 处于 seated / lying / bathing / exiting 期间 isTransformLocked() === true，
 *   RoomSimulation 每帧 tick 绝不覆盖绑定坐标、朝向或 sortY（彻底消灭坐姿位移与双浴缸错位）。
 */
import type { FacingDir } from '../../../core/types';
import type { Vec2 } from '../../../core/home/roomNav';
import { seatedVisualSortY, sleepingVisualSortY, type ActorPosture, type SceneEntityRef } from '../../../core/scene/contracts';

/** pool = 50 号院子泳池里游泳（和泡澡一样换成泳装、只露上半身）；唯一定义在 core/scene/seatTypes.ts */
export type { SeatedKind } from '../../../core/scene/interaction/seatTypes';
import type { SeatedKind } from '../../../core/scene/interaction/seatTypes';

export interface BoundPostureState {
  readonly posture: ActorPosture;
  readonly targetRef: SceneEntityRef | null;
  readonly seatKind: SeatedKind | null;
  readonly anchor: Vec2 | null;
  readonly exitAnchor: Vec2 | null;
  readonly facing: FacingDir;
  readonly fx: string | null;
  /** 仅渲染期有效的洗澡泳衣覆盖，严禁写入存档 */
  readonly bathSwimwearOverride: boolean;
  /** 47 号 §4.1.2：锁定期间的视觉排序高度（与渲染同一份公式）；没有绑定锚点时为 null */
  readonly visualSortY: number | null;
}

const FREE_POSTURE: BoundPostureState = {
  posture: 'free',
  targetRef: null,
  seatKind: null,
  anchor: null,
  exitAnchor: null,
  facing: 'down',
  fx: null,
  bathSwimwearOverride: false,
  visualSortY: null,
};

export class ActorPoseController {
  private state: BoundPostureState = FREE_POSTURE;

  get current(): Readonly<BoundPostureState> {
    return this.state;
  }

  /** 是否锁定世界坐标与朝向（禁止 simulation tick 覆盖） */
  isTransformLocked(): boolean {
    return (
      this.state.posture === 'seated' ||
      this.state.posture === 'lying' ||
      this.state.posture === 'bathing' ||
      this.state.posture === 'exiting'
    );
  }

  isOccupiedOn(targetId: string): boolean {
    return this.state.targetRef?.id === targetId && this.isTransformLocked();
  }

  setApproaching(targetRef: SceneEntityRef | null): void {
    if (this.isTransformLocked()) return;
    this.state = { ...FREE_POSTURE, posture: 'approaching', targetRef };
  }

  setActing(targetRef: SceneEntityRef | null, facing: FacingDir, fx?: string): void {
    this.state = {
      posture: 'acting',
      targetRef,
      seatKind: null,
      anchor: null,
      exitAnchor: null,
      facing,
      fx: fx ?? null,
      bathSwimwearOverride: false,
      visualSortY: null,
    };
  }

  enterSeat(opts: {
    targetRef: SceneEntityRef;
    seatKind: SeatedKind;
    anchor: Vec2;
    exitAnchor: Vec2;
    facing: FacingDir;
    /** 可选：由 resolveChairSeatPose 计算的显式视觉层序 */
    sortY?: number;
    fx?: string;
  }): void {
    const isBath = opts.seatKind === 'bathtub' || opts.seatKind === 'pool';
    this.state = {
      posture: isBath ? 'bathing' : 'seated',
      targetRef: opts.targetRef,
      seatKind: opts.seatKind,
      anchor: { ...opts.anchor },
      exitAnchor: { ...opts.exitAnchor },
      facing: opts.facing,
      fx: opts.fx ?? null,
      bathSwimwearOverride: isBath,
      visualSortY: opts.sortY ?? seatedVisualSortY(opts.seatKind, opts.anchor.y, opts.facing),
    };
  }

  enterBed(opts: {
    targetRef: SceneEntityRef;
    anchor: Vec2;
    exitAnchor: Vec2;
    /** 床尾 y（视觉排序高度由它派生；省略时按锚点） */
    bedBottomY?: number;
  }): void {
    this.state = {
      posture: 'lying',
      targetRef: opts.targetRef,
      seatKind: null,
      anchor: { ...opts.anchor },
      exitAnchor: { ...opts.exitAnchor },
      facing: 'down',
      fx: 'sleep',
      bathSwimwearOverride: false,
      visualSortY: opts.bedBottomY === undefined ? null : sleepingVisualSortY(opts.bedBottomY),
    };
  }

  enterExiting(targetRef: SceneEntityRef, anchor: Vec2, facing: FacingDir = 'up'): void {
    this.state = {
      posture: 'exiting',
      targetRef,
      seatKind: null,
      anchor: { ...anchor },
      exitAnchor: null,
      facing,
      fx: 'exit',
      bathSwimwearOverride: false,
      visualSortY: null,
    };
  }

  /** 锁定期间把锚点挪到别处（50 号：在泳池里游到另一处水面）。脱离站位和其余状态不变，视觉排序高度跟着新锚点走 */
  moveAnchor(to: Vec2): void {
    if (!this.isTransformLocked() || !this.state.anchor) return;
    this.state = {
      ...this.state,
      anchor: { ...to },
      visualSortY: this.state.seatKind ? seatedVisualSortY(this.state.seatKind, to.y, this.state.facing) : this.state.visualSortY,
    };
  }

  setFx(fx: string | null): void {
    if (!this.isTransformLocked() && this.state.posture !== 'acting') return;
    this.state = { ...this.state, fx };
  }

  /** 解除占用并返回应该站回的合法接近点（如无则返回 null），同步清除洗澡临时装扮 */
  release(): Vec2 | null {
    const exit = this.state.exitAnchor ? { ...this.state.exitAnchor } : null;
    this.state = FREE_POSTURE;
    return exit;
  }
}
