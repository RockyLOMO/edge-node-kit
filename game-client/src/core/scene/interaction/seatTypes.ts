import type { ActorArtFrame } from '../actor/indoorActorProfile';

/** Shared seat kind union kept free of UI dependencies (re-exported by actorPoseController). */
export type SeatedKind = 'chair' | 'toilet' | 'bathtub' | 'sink' | 'pool';

/** The common seated rig puts the pelvis on this line. Soles and headwear vary with body size. */
export const SEAT_HIP_CANVAS_Y = 300;

export function seatHipRise(frame: ActorArtFrame): number {
  return Math.round((frame.footY - SEAT_HIP_CANVAS_Y) * frame.scale * 100) / 100;
}
