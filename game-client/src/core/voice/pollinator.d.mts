export const POLLINATOR_VOICE_SCENE: 'garden';
export const POLLINATOR_VOICE_FEATURE: 'pollinator';

export interface PollinatorVoiceLine {
  readonly id: string;
  readonly clipId: string;
  readonly en: string;
  readonly zh: string;
}

export const POLLINATOR_LINES: Readonly<{
  bee: readonly PollinatorVoiceLine[];
  butterfly: readonly PollinatorVoiceLine[];
}>;

export function pollinatorSpeechId(variantId: string): string;
