import { ROOM_H } from '../../home/room';

export interface ActorArtFrame {
  readonly width: number;
  readonly height: number;
  readonly footX: number;
  readonly footY: number;
  readonly scale: number;
}

export interface IndoorActorProfile {
  readonly id: string;
  readonly human: ActorArtFrame;
  readonly pet: ActorArtFrame;
  readonly camera: { readonly viewH: number; readonly minViewW: number; readonly maxViewW: number };
}

export const HOME_INDOOR_PROFILE = {
  id: 'home-indoor-v1',
  human: { width: 320, height: 400, footX: 160, footY: 360, scale: 0.33 },
  pet: { width: 100, height: 100, footX: 50, footY: 100, scale: 0.54 },
  camera: { viewH: ROOM_H, minViewW: 320, maxViewW: 1680 },
} as const satisfies IndoorActorProfile;

export function actorArtTransform(frame: ActorArtFrame): string {
  return `scale(${frame.scale}) translate(${-frame.footX} ${-frame.footY})`;
}
