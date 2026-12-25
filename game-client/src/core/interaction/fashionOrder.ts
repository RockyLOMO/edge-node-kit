import {
  fashionBoutiqueItem, canCompleteFashionOutfit, FASHION_PHOTO_BACKGROUNDS, FASHION_PHOTO_PROPS,
  type FashionCondition, type FashionGuideRequirements, type FashionStylistRequirements,
  type FashionPhotographerRequirements,
} from '../../../../shared/service/fashionWork';
import { articleFor } from '../education/english';

type RackRequest = FashionGuideRequirements | FashionStylistRequirements;
export const requestParts = (order:RackRequest) => order.kind === 'guide' ? [order.condition] : order.conditions;
const count = (order:RackRequest) => order.kind === 'guide' ? 1 : order.itemCount;
const fits = (id:string, rule:FashionCondition) => {
  const item=fashionBoutiqueItem(id);
  return item?.slot===rule.slot && item.tags.includes(rule.color);
};

export function sampleRequest(order:RackRequest):string {
  const names = requestParts(order).map(c => {
    const phrase=c.color+' '+(c.slot==='bottom'?'skirt':c.slot);
    return [articleFor(phrase),phrase].filter(Boolean).join(' ');
  });
  if (names.length<count(order)) names.push('one more matching piece');
  const pieces=names.length<3?names.join(' and '):names.slice(0,-1).join(', ')+' and '+names.at(-1);
  const budget=order.kind==='stylist' ? ' for up to '+order.budget+' coins' : '';
  return "I'd like "+pieces+budget+'.';
}

/** Keep a correct sample after a miss. A one-condition order has one free choice, in either order. */
export function pickSample(order:RackRequest, previous:readonly string[], id:string) {
  const item=fashionBoutiqueItem(id);
  const rules=requestParts(order);
  const selected=previous.filter(key=>fashionBoutiqueItem(key)?.slot!==item?.slot).concat(id);
  const accepted=!!item && (order.kind==='guide' ? fits(id,order.condition) : canCompleteFashionOutfit(order,selected));
  return { accepted, selected:accepted?selected:[...previous], complete:accepted && selected.length===count(order),
    hint:rules.find(rule=>!previous.some(key=>fits(key,rule))) };
}

export const PHOTO_POSITIONS=['left','centre','right'] as const;
export type PhotoMark=typeof PHOTO_POSITIONS[number];
export interface PhotoDelivery {
  background: string;
  props: readonly string[];
  mark: PhotoMark;
  customerId: string;
}

/** Validate the whole print before moving any steps, including steps preceding a resumed shutter. */
export function orderPhotoValues(r:FashionPhotographerRequirements, photo:PhotoDelivery) {
  if (photo.customerId!==r.customerId || photo.background!==r.backgroundId || !photo.props.includes(r.propId)
    || photo.mark!==PHOTO_POSITIONS[r.markerIndex]) return;
  return [FASHION_PHOTO_BACKGROUNDS.indexOf(photo.background),FASHION_PHOTO_PROPS.indexOf(r.propId),
    PHOTO_POSITIONS.indexOf(photo.mark),0];
}
