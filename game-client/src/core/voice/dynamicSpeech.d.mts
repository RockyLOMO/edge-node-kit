export interface DynamicSpeechPlan {
  readonly clips: string[];
  readonly en: string;
  readonly zh: string;
}

export interface DynamicSpeechFragment {
  readonly id: string;
  readonly text: string;
  readonly tier: number;
}

export type DynamicAmountKind =
  | 'have'
  | 'deposit'
  | 'withdraw'
  | 'interest'
  | 'earned_interest'
  | 'balance'
  | 'allowance';

export const DYNAMIC_SPEECH_FRAGMENTS: readonly DynamicSpeechFragment[];
export const DENOM_SPEECH_META: Readonly<
  Record<
    string,
    {
      readonly singularClip: string;
      readonly pluralClip: string;
      readonly singularEn: string;
      readonly pluralEn: string;
      readonly zh: string;
    }
  >
>;

export function numberToEnglishWords(raw: number): string;
export function numberToClipIds(raw: number): string[];
export function planExchangeSpeech(
  fromCount: number,
  fromDenomId: string,
  toCount: number,
  toDenomId: string,
  variant?: 'exchange' | 'change',
): DynamicSpeechPlan;
export function planAmountSpeech(kind: DynamicAmountKind, coins: number): DynamicSpeechPlan;
export function planQueueCallSpeech(ticketNum: number, variant?: 'please' | 'turn'): DynamicSpeechPlan;
