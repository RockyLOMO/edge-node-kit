import type { SpeechVariant } from '../scene/voice/speechGroups.mjs';

export type StreetCue = 'morning' | 'afternoon' | 'pet' | 'bakery' | 'flowers' | 'duck' | 'rain'
  | 'directions' | 'bus' | 'route' | 'evening' | 'farewell';
export type StreetAction = 'wave' | 'nod' | 'look' | 'smell' | 'point';
export type StreetLine = SpeechVariant & { readonly speaker: 'player' | 'npc' };
export interface StreetPair {
  readonly first: StreetLine;
  readonly reply: StreetLine;
  readonly negative?: StreetLine;
}
export interface StreetExchange {
  readonly id: string;
  readonly cue: StreetCue;
  readonly action: StreetAction;
  readonly variants: readonly [StreetPair, StreetPair];
}
export const STREET_DIALOGUE: Readonly<Record<StreetCue, StreetExchange>>;
export type StreetObject = 'kite' | 'puddle' | 'flowers' | 'pond' | 'fountain' | 'apple' | 'ribbon' | 'mailbox';
export const STREET_OBJECTS: Readonly<Record<StreetObject, readonly (readonly [string, string])[]>>;
