export interface SpeechVariant {
  readonly id: string;
  readonly en: string;
  readonly zh: string;
}

export interface SpeechGroupDef {
  readonly id: string;
  readonly speaker: 'player' | 'pet' | 'npc' | 'system';
  readonly phase: 'start' | 'result' | 'wish' | 'greet';
  readonly nounTemplate?: boolean;
  readonly variants: readonly SpeechVariant[];
}

export const ACTION_SPEECH_GROUPS: Readonly<Record<string, SpeechGroupDef>>;
export const SUPERMARKET_SKU_UNITS: Readonly<
  Record<string, { readonly singular: string; readonly plural: (n: string) => string; readonly unitEn: string }>
>;
export const HOME_FURNITURE_ACTION_MAP: Readonly<
  Record<string, { readonly kind: string; readonly actions: readonly string[] }>
>;
export const EXTRA_OBJECT_NOUNS: ReadonlyArray<{
  readonly key: string;
  readonly en: string;
  readonly zh: string;
  readonly tier: 1 | 2;
}>;

export function formatSkuQuantityPhrase(skuId: string, qty: number): string;
export function formatSkuRequestVariants(skuId: string, qty: number): readonly SpeechVariant[];
export function formatCoinPriceVariants(coins: number): readonly SpeechVariant[];

export class SpeechVariantRotator {
  constructor(rng?: () => number);
  next(groupId: string, opts?: { firstOnly?: boolean }): SpeechVariant | null;
  nextVariant(groupId: string, variants: readonly SpeechVariant[], opts?: { firstOnly?: boolean }): SpeechVariant | null;
  peekLast(): { readonly groupId: string; readonly variant: SpeechVariant } | null;
}

export function registerUnifiedHomeSpeech(r: unknown): void;
export function registerUnifiedMarketSpeech(r: unknown): void;
