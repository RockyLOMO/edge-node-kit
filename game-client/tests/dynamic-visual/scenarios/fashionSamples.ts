import { EMPTY_SLOT_IDS } from '../../../../shared/actor/clothing';
import {
  FASHION_CUT_LIST, FASHION_FABRIC_IDS, isFashionDesign, pieceReference, type FashionPiece,
} from '../../../../shared/actor/fashionDesign';
import type { Content } from '../../../src/core/content';
import type { Outfit } from '../../../src/core/types';
import { getGarmentSpec } from '../../../src/renderers/actor/clothing';
import { designItem } from '../../../src/core/interaction/fashionPieces';

/** Motion Lab specimens belong only to the isolated test catalogue. No browser save or session is created. */
const ownerId = 'motionLab';
const inventory = { characterId:ownerId, fashionPieces:[] as FashionPiece[] };
export const FASHION_SAMPLES = FASHION_CUT_LIST.map((cut,i) => {
  const design = {
    cutId:cut.id, fabric:FASHION_FABRIC_IDS[[0,2,1,1,2,0,2,0,1,0,1,2][i]],
    colorIndex:[0,15,9,13,4,17,11,5,14,8,19,1][i], pattern:[9,7,8,1,13,11,6,3,4,2,5,15][i],
    ornament:i, edge:[2,4,3,1,0,5,2,4,1,5,3,0][i],
  };
  if (!isFashionDesign(design)) throw new Error('Illegal lab sample ' + cut.id);
  const id = 'lab_' + cut.id;
  const piece:FashionPiece = {...design,pieceId:id,ownerId,version:1,createdAt:i,operationId:'sample_'+id,remnantStatus:'unused',petVariant:null};
  inventory.fashionPieces.push(piece);
  const ref = pieceReference(id);
  const patch: Partial<Outfit> = {
    dress: EMPTY_SLOT_IDS.dress, top: 'top_plain_star', bottom:'bottom_academy_pleats',
    outerwear: EMPTY_SLOT_IDS.outerwear, shoes:'shoes_low_runner',
    [cut.slot]:ref,
  };
  return { cut, piece, ref, patch, item:designItem(design,ref) };
});
export const sampleByRef = new Map(FASHION_SAMPLES.map(sample => [sample.ref,sample]));
export function labGarmentSpec(id:string) {
  const sample = sampleByRef.get(id);
  return getGarmentSpec(id, sample && {slot:sample.cut.slot, fashionDesign:sample.item.fashionDesign});
}
export function bindFashionSamples(content:Content) {
  content.bindFashionPieces(()=>inventory);
}
