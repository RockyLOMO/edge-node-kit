import type { FacingDir } from '../../types';
import type { ActorArtFrame } from '../actor/indoorActorProfile';
import { seatedVisualSortY } from '../contracts';

/** Shared seat kind union kept free of UI dependencies (re-exported by actorPoseController). */
export type SeatedKind = 'chair' | 'toilet' | 'bathtub' | 'sink' | 'pool';

/** The common seated rig puts the pelvis on this line. Soles and headwear vary with body size. */
export const SEAT_HIP_CANVAS_Y = 300;

export function seatHipRise(frame: ActorArtFrame): number {
  return Math.round((frame.footY - SEAT_HIP_CANVAS_Y) * frame.scale * 100) / 100;
}

/** 统一椅子朝向：只允许四向枚举，缺省或非法值一律按正朝南（down）处理。 */
export function canonicalChairFacing(facing?: FacingDir): FacingDir {
  return facing === 'up' || facing === 'down' || facing === 'left' || facing === 'right' ? facing : 'down';
}

export interface ChairSeatPoseInput {
  readonly chairFacing?: FacingDir;
  readonly seatX: number;
  /** 已换算好的角色节点脚点 Y（与 surfaceY 二选一） */
  readonly seatY?: number;
  /** 座面顶面世界 Y（搭配 hipRise 换算脚点 Y） */
  readonly surfaceY?: number;
  readonly hipRise?: number;
  /** 椅子 / 长椅自身的视觉 sortY（确保朝南坐姿永远画在靠背前，朝北永远画在靠背后） */
  readonly chairSortY: number;
  readonly seatKind?: SeatedKind;
}

export interface ResolvedSeatPose {
  readonly facing: FacingDir;
  readonly x: number;
  readonly y: number;
  readonly sortY: number;
}

/**
 * 统一座椅落座姿态契约：椅子朝哪，人就面向哪，且前后遮挡层序由朝向与椅子 sortY 联合决定。
 * - 朝南（down）：靠背在人身后，sortY 严格大于 chairSortY；
 * - 朝北（up）：靠背在人身前，sortY 严格小于 chairSortY；
 * - 朝左 / 朝右：沿用 seatedVisualSortY 侧坐层序。
 */
export function resolveChairSeatPose(input: ChairSeatPoseInput): ResolvedSeatPose {
  const facing = canonicalChairFacing(input.chairFacing);
  const kind = input.seatKind ?? 'chair';
  const y = input.seatY !== undefined
    ? input.seatY
    : Math.round(((input.surfaceY ?? 0) + (input.hipRise ?? 0)) * 100) / 100;
  let sortY: number;
  if (kind === 'chair' && facing === 'down') {
    sortY = Math.max(input.chairSortY + 2, y + 1);
  } else if (kind === 'chair' && facing === 'up') {
    sortY = Math.min(input.chairSortY - 2, y - 1);
  } else {
    sortY = seatedVisualSortY(kind, y, facing);
  }
  return { facing, x: input.seatX, y, sortY };
}
