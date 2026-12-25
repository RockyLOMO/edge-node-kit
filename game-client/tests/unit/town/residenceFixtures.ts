import type { TownPropDef } from '../../../src/core/scene/town/townProps';
import { townBuildingById } from '../../../src/core/scene/town/townLayout';

/**
 * Preserve the historical 47/48 landscape signatures. Only the apartment plates
 * moved in 70, their current positions and pairs are tested in doc43TownExpansion.
 */
export function beforeExtraApartments(props: readonly TownPropDef[]): TownPropDef[] {
  const entrance = townBuildingById('res_apartment')!.door.x;
  const previous = ['101', '102', '103', '201', '202', '203'];
  return props.flatMap(p => {
    if (p.kind !== 'town.doorplate' || p.variant === 0) return [p];
    if (p.plateText === '301' || p.plateText === '302') return [];
    const index = previous.indexOf(p.plateText ?? '');
    if (index < 0) throw new Error('Missing expected apartment plate ' + p.id);
    return [{ ...p, x: entrance + 118 + (index % 3) * 54, variant: index < 3 ? 1 : 2 }];
  });
}
