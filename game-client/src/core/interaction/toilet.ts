/** Local dimensions are relative to the bottom of the porcelain base. */
export const TOILET = {
  noun: { en: 'Toilet', zh: '马桶' },
  assetId: 'fixture_bath_toilet',
  width: 52, height: 76,
  floor: { x: -18, y: -24, width: 36, height: 24 },
  standY: 34,
  seatY: 4,
  rimY: -32,
  flushMs: 1500,
} as const;

export type ToiletUse = 'pee' | 'pupu';
