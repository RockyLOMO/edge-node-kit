import type { TownPropDef } from '../../../src/core/scene/town/townProps';
import { townBuildingById } from '../../../src/core/scene/town/townLayout';

// The 48 baseline is frozen. Check each new position before comparing the historical
// signature, so unrelated movement or a missing fixture still fails the audit.
type Move = readonly [fromX: number, fromY: number, toX: number, toY: number];
const transitMoves = new Map<string, Move>([
  ['lamp_09', [940, 774, 1012, 774]],
  ['lamp_15', [3260, 774, 3462, 774]],
  ['lamp_25', [2880, 1584, 2682, 1584]],
  ['lamp_29', [1000, 2724, 902, 2724]],
  ['lamp_32', [2552, 2724, 2382, 2724]],
  ['lamp_33', [2800, 2724, 2812, 2724]],
  ['lamp_east_south_s_5', [5770, 2723, 5582, 2723]],
  ['lamp_south_residential_s_10', [2870, 4303, 2682, 4303]],
  ['lamp_south_residential_s_12', [3390, 4303, 3352, 4303]],
  ['lamp_south_residential_s_13', [3690, 4303, 3782, 4303]],
  ['lamp_south_residential_n_13', [4130, 3997, 4090, 3997]],
  // The park route board moved north. Its former footprint no longer forces
  // the lamp 60 units west of the design point, so the nearest free ring wins.
  ['lamp48_mushroom_03', [1110, 2820, 1170, 2800]],
]);
// Stop centre, signpost ground line, former seat and route board offsets.
for (const [key, x, y, bench, board] of [
  ['magic', 790, 773, -64, 34], ['market', 3240, 773, -56, 40],
  ['plaza', 2890, 1583, -88, 10], ['bank', 2590, 2723, 135, -60],
  ['park', 1110, 2723, -26, 66], ['home_e', 5790, 2723, -98, -4],
  ['home_s', 2890, 4303, -98, -4], ['company', 3560, 4303, -44, 52],
] as const) {
  const id = `bus_stop_${key}`;
  transitMoves.set(id, [x + 60, y, x + 168, y]);
  transitMoves.set(`${id}_bench`, [x + bench, y + 2, x - 108, y + 2]);
  transitMoves.set(`${id}_shelter`, [x + bench, y + 42, x - 108, y + 46]);
  transitMoves.set(`${id}_board`, [x + board, y + 44, x + 102, y + 20]);
}

/** Preserve the historical 47/48 landscape signatures. Current plate locations are audited in doc43TownExpansion. */
export function beforeExtraApartments(props: readonly TownPropDef[]): TownPropDef[] {
  const entrance = townBuildingById('res_apartment')!.door.x;
  const previous = ['101', '102', '103', '201', '202', '203'];
  return props.flatMap(p => {
    const move = transitMoves.get(p.id);
    if (move) {
      const [x, y, expectedX, expectedY] = move;
      if (p.x !== expectedX || p.y !== expectedY) throw new Error(`${p.id}: expected (${expectedX}, ${expectedY}), got (${p.x}, ${p.y})`);
      return [{ ...p, x, y }];
    }
    if (p.kind !== 'town.doorplate' || p.variant === 0) return [p];
    if (['301', '302', '401', '402', '403', '501', '502', '503'].includes(p.plateText ?? '')) return [];
    const index = previous.indexOf(p.plateText ?? '');
    if (index < 0) throw new Error('Missing expected apartment plate ' + p.id);
    return [{ ...p, x: entrance + 118 + (index % 3) * 54, variant: index < 3 ? 1 : 2 }];
  });
}
