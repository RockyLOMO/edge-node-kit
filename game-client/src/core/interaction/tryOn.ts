import {
  applyClothingSelection, isEmptySlotId, isFreeToUse, isPlayerGrantable, isPurchasable, resolveVisibleOutfit,
} from '../../../../shared/actor/clothing';
import { BAG_DEF_MAP, WEARABLE_BAG_SKIN_MAP, type PhysicalInventoryState, type EquipmentSlot } from '../inventory/inventory';
import type { ItemDef, Look, Outfit } from '../types';

export const SAMPLE_LIMIT = 6;
export const BASKET_LIMIT = 12;
export const CLIPS = ['A','B','C'] as const;
export type Clip = typeof CLIPS[number];
export type TrialFailure = 'restricted' | 'full' | 'occupied' | 'wrong-slot' | 'stale';

export function trialLook(look: Look, item: ItemDef): Look {
  return { appearance: { ...look.appearance }, outfit: item.slot === 'petAcc' ? { ...look.outfit }
    : applyClothingSelection(look.outfit, item.slot, item.id) };
}
/** Apply samples to the current look. Removing the selection reveals any newer style underneath. */
export function trialSelection(look: Look, items: readonly ItemDef[]): Look {
  return items.reduce(trialLook, look);
}
export function sampleBag(item: ItemDef) {
  const skin = WEARABLE_BAG_SKIN_MAP[item.id];
  return skin && BAG_DEF_MAP.get(skin.defId);
}
export function copyLook(look: Look): Look {
  return { appearance: { ...look.appearance }, outfit: { ...look.outfit } };
}
export interface TrialShot {
  look: Look;
  petAcc?: string;
  grips: Partial<Record<EquipmentSlot, string>>;
}
function copyShot(shot: TrialShot): TrialShot {
  return { look:copyLook(shot.look), grips:{...shot.grips}, petAcc:shot.petAcc };
}
export interface TrialSource {
  look: Look;
  physical: Pick<PhysicalInventoryState, 'revision'|'hands'|'backBagId'>;
  item: (id: string) => ItemDef | undefined;
  owned: ReadonlySet<string>;
  petAcc?: string;
}

/** A purely local dressing rail. A selected sample is never an equipment instance. */
export class TryOnSession {
  private readonly samples = new Map<string, ItemDef>();
  private readonly photos = new Map<Clip, TrialShot>();
  private shot: TrialShot;
  private currentRevision: number;
  private savedPetAccessory?:string;
  get revision(){return this.currentRevision;}
  constructor(private readonly source:TrialSource) {
    this.currentRevision = source.physical.revision;
    this.savedPetAccessory=source.petAcc;
    this.shot = {look:copyLook(source.look),grips:{},petAcc:source.petAcc};
  }
  get look():Look { return copyLook(this.shot.look); }
  get snapshot():TrialShot { return copyShot(this.shot); }
  get rail():readonly ItemDef[] { return Array.from(this.samples.values()); }
  get held():ItemDef|undefined {
    let sample:ItemDef|undefined;
    for (const item of this.samples.values()) sample=item;
    return sample;
  }
  get petAccessory():string | undefined { return this.shot.petAcc; }
  get missing():ItemDef[] {
    const ids = new Set([...Object.values(resolveVisibleOutfit(this.shot.look.outfit)), ...Object.values(this.shot.grips), this.shot.petAcc]);
    return Array.from(ids).flatMap(id => {
      const item = id && this.source.item(id);
      return item && isPurchasable(item) && !this.source.owned.has(item.id) ? [item] : [];
    });
  }
  /** Never transfer preview-only grips, hidden garments or an unpaid item into a real outfit. */
  wearOwned(base:Outfit, owned:ReadonlySet<string>):Outfit {
    const outfit = resolveVisibleOutfit(this.shot.look.outfit);
    let next = {...base};
    for (const key of Object.keys(outfit) as (keyof Outfit)[]) {
      const id = outfit[key];
      if (key === 'bag' || key === 'wand' || isEmptySlotId(id)) continue;
      const item = this.source.item(id);
      if (item?.slot === key && (owned.has(id) || isFreeToUse(item))) next = applyClothingSelection(next,key,id);
    }
    return next;
  }
  borrow(item:ItemDef):TrialFailure | null {
    if (!isPlayerGrantable(item)) return 'restricted';
    if (!this.samples.has(item.id) && this.samples.size >= SAMPLE_LIMIT) return 'full';
    this.samples.delete(item.id);
    this.samples.set(item.id,item);
    return null;
  }
  returnSample(id:string):void {
    this.samples.delete(id);
    if (this.shot.petAcc === id) this.shot.petAcc = this.source.petAcc;
    for (const [key,value] of Object.entries(this.shot.grips)) if (value === id) delete this.shot.grips[key as EquipmentSlot];
    const item = this.source.item(id);
    if (item && item.slot !== 'petAcc' && this.shot.look.outfit[item.slot] === id) {
      const base=this.source.look.outfit, next=this.shot.look.outfit;
      next[item.slot]=base[item.slot];
      if ((item.slot==='top' || item.slot==='bottom') && isEmptySlotId(next.dress)
        && next.top===base.top && next.bottom===base.bottom) next.dress=base.dress;
    }
  }
  revalidate():void {
    if (this.savedPetAccessory!==this.source.petAcc) {
      if (this.shot.petAcc===this.savedPetAccessory) this.shot.petAcc=this.source.petAcc;
      this.savedPetAccessory=this.source.petAcc;
    }
    if (this.currentRevision===this.source.physical.revision) return;
    this.currentRevision=this.source.physical.revision;
    this.shot.grips={};
    this.shot.look.outfit.bag=this.source.look.outfit.bag;
    this.shot.look.outfit.wand=this.source.look.outfit.wand;
    for (const [key,photo] of this.photos) if (Object.keys(photo.grips).length) this.photos.delete(key);
  }
  reset():void { this.shot = { look:copyLook(this.source.look), grips:{}, petAcc:this.source.petAcc }; }
  clear():void { this.reset(); this.discardSamples(); }
  /** On teardown the profile may already be closed. Only release the session's own collections. */
  discardSamples():void { this.samples.clear(); this.photos.clear(); }
  replace(look:Look):void {
    const previous=this.shot.look.outfit;
    for (const [slot,id] of Object.entries(this.shot.grips)) {
      const item=this.source.item(id);
      if (!item || item.slot==='petAcc' || previous[item.slot]!==look.outfit[item.slot])
        delete this.shot.grips[slot as EquipmentSlot];
    }
    this.shot.look = copyLook(look);
  }
  save(clip:Clip, replace = false):boolean {
    if (!replace && this.photos.has(clip)) return false;
    this.photos.set(clip,this.snapshot);
    return true;
  }
  saved(clip:Clip):boolean { return this.photos.has(clip); }
  restore(clip:Clip):boolean {
    const shot = this.photos.get(clip);
    if (!shot) return false;
    this.shot = copyShot(shot);
    return true;
  }
  try(item:ItemDef, slot?:EquipmentSlot):TrialFailure | null {
    if (!isPlayerGrantable(item)) return 'restricted';
    if (this.source.physical.revision !== this.revision) return 'stale';
    if (item.slot === 'petAcc') {
      this.shot.petAcc = item.id;
      return null;
    }
    if (item.slot === 'wand' || item.slot === 'bag') {
      const bag = item.slot === 'bag' ? sampleBag(item) : undefined;
      if (item.slot === 'bag' && !bag) return 'restricted';
      const hands = this.source.physical.hands;
      const grip = slot ?? (bag?.grip === 'back' ? 'back' : (!hands.left_hand && !this.shot.grips.left_hand ? 'left_hand' : 'right_hand'));
      if ((grip === 'back') !== (bag?.grip === 'back')) return 'wrong-slot';
      if (grip === 'back' ? this.source.physical.backBagId : hands.twoHandTool || hands[grip]) return 'occupied';
      if (this.shot.grips[grip] && this.shot.grips[grip] !== item.id) return 'occupied';
      for (const [key,id] of Object.entries(this.shot.grips)) if (id === item.id) delete this.shot.grips[key as EquipmentSlot];
      this.shot.grips[grip] = item.id;
    }
    this.shot.look = trialLook(this.shot.look,item);
    return null;
  }
}

/** Every paid fashion SKU is placed on exactly one rack. Hair stays at the beauty salon. */
export function rackOf(item:ItemDef):string | undefined {
  if (!isPlayerGrantable(item)) return;
  switch (item.slot) {
    case 'hairStyle': case 'hairColor': return;
    case 'lips': case 'blush': case 'eyeshadow': return 'makeup';
    case 'top': case 'outerwear': return 'tops';
    case 'bottom': return 'bottoms';
    case 'shoes': case 'socks': return 'shoes';
    case 'bag': return 'bags';
    case 'dress': return 'gowns';
    default: return 'accessories';
  }
}
/** The fixture, its interactive rail and a visiting shopper draw from the same catalogue. */
export function rackItems(items:readonly ItemDef[], station:{kind:string;id:string}):ItemDef[] {
  const row=station.kind==='gown'?'gowns':station.id;
  return items.filter(item=>!item.none && rackOf(item)===row);
}

/** Only ordinary wearables can be borrowed without an equipment or pet transaction. */
export function preferredSample(items:readonly ItemDef[], likes:readonly string[], look:Look):ItemDef|undefined {
  let best:ItemDef|undefined, score=-1;
  for (const item of items) {
    if (item.none || item.fashionDesign || !isFreeToUse(item) && !isPurchasable(item) ||
        item.slot==='bag' || item.slot==='wand' || item.slot==='petAcc' || !rackOf(item) ||
        look.outfit[item.slot]===item.id) continue;
    const tags=new Set([item.id,item.slot,...item.words,...item.tags,...item.outfitTags??[]]);
    const matches=likes.filter(like=>tags.has(like)).length;
    if (matches>score) { best=item;score=matches; }
  }
  return best;
}
export function curtainClosed(ratio:number): boolean { return ratio >= 0.8; }
export function rackSwipe(dx:number, dy:number): 'lift'|number {
  return dy >= 56 && dy > Math.abs(dx) ? 'lift' : Math.abs(dx) < 36 ? 0 : -Math.sign(dx)*Math.min(3,Math.floor(Math.abs(dx)/36));
}
