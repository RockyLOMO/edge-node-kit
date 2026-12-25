import {
  fashionRequirements, isFashionMaterialId, type FashionDesign, type FashionMaterialId,
} from '../../../../shared/actor/fashionDesign';
import { carriedStacks, type PhysicalInventoryState } from '../../../../shared/inventory/inventory';

/** Quote and commit use exactly the same carried stack selection. Leave all actual deductions to the server. */
export function fabricSupply(design: FashionDesign, wrap: boolean, ownerId: string, physical?: PhysicalInventoryState) {
  const requirements = fashionRequirements(design, wrap);
  const available = physical ? carriedStacks(physical,'material').filter(stack => stack.ownerId === ownerId && isFashionMaterialId(stack.sku)) : [];
  const sources: {stackId:string; quantity:number}[] = [];
  const rows = (Object.keys(requirements) as FashionMaterialId[]).map(sku => {
    const need = requirements[sku]!;
    let have = 0;
    const locations = new Set<string>();
    for (const stack of available) {
      if (stack.sku !== sku) continue;
      const quantity = Math.min(stack.quantity, need - have);
      if (quantity > 0) sources.push({ stackId: stack.stackId, quantity });
      have += stack.quantity;
      if (stack.location.kind === 'bag') locations.add(stack.location.bagId);
      if (stack.location.kind === 'hand') locations.add(stack.location.slot);
    }
    return { sku, need, have, missing: Math.max(0, need - have), locations: Array.from(locations) };
  });
  return { sources, rows, ready: rows.every(row => !row.missing) };
}

