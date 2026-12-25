/** Shared by the sample rack and the account's deterministic evidence check. */
export const OUTFIT_MEMORY_SLOTS = ['dress', 'shoes', 'crown', 'hairColor'] as const;
type MemorySlot = typeof OUTFIT_MEMORY_SLOTS[number];
interface Sample {
  readonly id?: string;
  readonly slot?: string;
  readonly none?: boolean;
}
interface RandomSource {
  pick<T>(arr: readonly T[]): T;
  shuffle<T>(arr: readonly T[]): T[];
}

/** Challenge samples are borrowed and never unlock anything. Free play previews owned choices. */
export function outfitMemoryRound<T extends Sample, O extends Record<MemorySlot, string>>(
  base: O, items: readonly T[], level: 'free' | 1 | 2 | 3, rng: RandomSource, ownedItems: readonly string[] = [],
) {
  const slots = OUTFIT_MEMORY_SLOTS.slice(0, level === 'free' ? 3 : level + 1);
  const target = { ...base };
  const choices = slots.flatMap(slot => {
    const available = items.filter(item => item.slot === slot && item.id && !item.none && item.id !== base[slot]
      && (level !== 'free' || ownedItems.includes(item.id)));
    const pair = rng.shuffle(available).slice(0, 2);
    if (level !== 'free' && pair.length) target[slot] = rng.pick(pair).id!;
    return pair;
  });
  return { slots, choices, target };
}
