import { isPlayerGrantable } from '../../../../../shared/actor/clothing';
import type { Content } from '../../content';
import { trialLook } from '../../interaction/tryOn';
import type { ItemDef, Look, SaveData } from '../../types';

export const WINDOW_LOOK_NAMES = ['Window A','Window B','Window C'] as const;
const showcase=[['dress','P02'],['overalls','P04'],['sport_set','P06']] as const;
const sampleDresses=new WeakMap<Content,(ItemDef|undefined)[]>();
function displaySamples(content:Content) {
  const cached=sampleDresses.get(content);
  if (cached) return cached;
  const dresses=content.raw.items.items.filter(item=>item.slot==='dress' && !item.none && isPlayerGrantable(item));
  const samples=showcase.map(([shape,hue],i)=>dresses.find(item=>item.garmentKind===shape && item.paletteId===hue)??dresses[i]);
  sampleDresses.set(content,samples);
  return samples;
}
/** Interior and street windows always use the same owner-bound garments. */
export function boutiqueWindowLooks(save: SaveData, content: Content): Look[] {
  const inventory = save.inventory;
  const refs = WINDOW_LOOK_NAMES.map(name => inventory.presets.find(p => p.name === name));
  const samples = displaySamples(content);
  return refs.map((ref, i) => {
    const sample = samples[i];
    const base = { appearance: save.profile.appearance, outfit: { ...save.profile.outfit, bag:'bag_none', wand:'wand_none' } };
    if (ref) return { appearance:base.appearance, outfit:{...ref.outfit, bag:base.outfit.bag, wand:base.outfit.wand} };
    return sample ? trialLook(base, sample) : base;
  });
}
