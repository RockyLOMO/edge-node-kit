import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FASHION_DESIGN as FIRST_DESIGN, FASHION_COLORS, FASHION_CUTS, FASHION_FABRIC_IDS, FASHION_MATERIAL_PRICES, FASHION_PET_VARIANT_FOR_KIND,
  accessoryReference, fashionMaterialCost, fashionRequirements, fashionTags, isFashionDesign, pieceReference,
  type FashionCutId, type FashionDesign, type FashionPiece,
} from '../../../../shared/actor/fashionDesign';
import { defaultPhysicalInventory, STARTER_BACKPACK_ID, STARTER_TOTE_ID } from '../../../../shared/inventory/inventory';
import { fabricSupply } from '../../../src/core/interaction/fashionSupply';
import { designItem, residentDesignKey } from '../../../src/core/interaction/fashionPieces';
import { trialLook } from '../../../src/core/interaction/tryOn';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { renderPet4DirInner } from '../../../src/renderers/actor/pets';
import { renderItemIconSVG } from '../../../src/renderers/inventory/items';
import { apply, freshSave, loadContent } from '../../helpers';
import { readModel } from '../../../src/storage/save/playSession';
import { openFixture } from '../helpers/play';

const cuts = Object.keys(FASHION_CUTS) as FashionCutId[];
const strawberry = { ...FIRST_DESIGN, pattern: 9, ornament: 1, edge: 2 };
function piece(design: FashionDesign, id = design.cutId as string): FashionPiece {
  return { ...design, version: 1, pieceId: id, ownerId: 'clientA', createdAt: 1, operationId: 'made_'+id, remnantStatus: 'unused', petVariant: null };
}

describe('Design catalogue and owner-scoped production art', () => {
  it('validates the complete parameter space without generating a SKU list', () => {
    expect(cuts).toHaveLength(12);
    expect(new Set(FASHION_COLORS).size).toBe(24);
    let valid = 0;
    for (const cutId of cuts) for (const fabric of FASHION_FABRIC_IDS) for (let edge = 0; edge < 6; edge++) {
      const excluded = cutId === 'D02' && fabric === 'denim' || cutId === 'B03' && fabric === 'satin' ||
        ['B02','B03'].includes(cutId) && [2,4].includes(edge) || cutId.startsWith('O') && edge === 4;
      expect(isFashionDesign({ ...FIRST_DESIGN, cutId, fabric, edge })).toBe(!excluded);
      for (let colorIndex = 0; colorIndex < 24; colorIndex++) for (let pattern = 0; pattern < 16; pattern++)
        for (let ornament = 0; ornament < 12; ornament++)
          valid += Number(isFashionDesign({ cutId, fabric, colorIndex, pattern, ornament, edge }));
    }
    expect(valid).toBe(188 * 24 * 16 * 12);
    for (const invalid of [{ extra:1 },{ cutId:'__proto__' }, { colorIndex:24 }, { pattern:16 }, { edge:-1 }, { ornament:1.2 }, { fabric:'silk' }])
      expect(isFashionDesign({ ...FIRST_DESIGN, ...invalid })).toBe(false);
  });

  it('prices cloth exactly once, shares trim and derives distinct theme tags', () => {
    expect(fashionRequirements(strawberry)).toEqual({ fabric_cotton:3, thread_card:1, trim_pack:1 });
    expect(fashionMaterialCost(strawberry)).toBe(9);
    expect(fashionMaterialCost(strawberry, true)).toBe(10);
    expect(fashionMaterialCost(strawberry, false, { ...FASHION_MATERIAL_PRICES, fabric_cotton:4 })).toBe(15);
    expect(fashionTags({ ...strawberry, ornament:8 })).toEqual(['pink','candy','ball']);
    expect(fashionRequirements(FIRST_DESIGN)).toEqual({ fabric_cotton:3, thread_card:1 });
  });

  it('uses only the owner’s carried material stacks and quotes the exact remainder', () => {
    const state = defaultPhysicalInventory('clientA');
    const bag = { kind:'bag', bagId:STARTER_BACKPACK_ID } as const;
    const cotton = { itemKind:'material', stackId:'cotton1', sku:'fabric_cotton', quantity:1, ownerId:'clientA', location:bag } as const;
    state.stacks.push(cotton,
      { ...cotton, stackId:'stored', quantity:10, location:{kind:'bag',bagId:STARTER_TOTE_ID} },
      { ...cotton, stackId:'elsewhere', quantity:3, location:{kind:'pickup_counter',mapId:'boutique',orderId:'p'} },
      { ...cotton, stackId:'food', itemKind:'pantry', quantity:3 },
      { ...cotton, stackId:'other', ownerId:'clientB', quantity:3 },
      { ...cotton, stackId:'hand', quantity:4, location:{kind:'hand',slot:'right_hand'} },
      { ...cotton, stackId:'thread', sku:'thread_card' },
      { ...cotton, stackId:'trims', sku:'trim_pack' });
    expect(fabricSupply(strawberry,false,'clientA',state).sources).toEqual([]);
    state.backBagId = STARTER_BACKPACK_ID;
    state.bags[0]={ ...state.bags[0], location:{kind:'equipped',slot:'back'} };
    const short = fabricSupply(strawberry,false,'clientA',state);
    expect(short.ready).toBe(false);
    expect(short.rows[0]).toMatchObject({have:1,need:3,missing:2});
    state.hands.right_hand={kind:'stack',stackId:'hand'};
    const full = fabricSupply(strawberry,false,'clientA',state);
    expect(full.ready).toBe(true);
    expect(full.sources).toEqual([{stackId:'cotton1',quantity:1},{stackId:'hand',quantity:2},
      {stackId:'thread',quantity:1},{stackId:'trims',quantity:1}]);
    expect(fabricSupply(strawberry,true,'clientA',state).ready).toBe(false);
    expect(state.stacks.find(s=>s.stackId==='hand')?.quantity).toBe(4);
  });

  it('resolves only valid current pieces, preserves unique IDs and clears the cache on profile changes', () => {
    const content = loadContent(), a = freshSave(content,'clientA'), b = freshSave(content,'clientB');
    const capacity = content.items.size;
    a.inventory.fashionPieces = [piece(strawberry, 'first'),piece(strawberry,'second'),
      { ...piece(strawberry,'other'), ownerId: 'clientB' }, { ...piece(strawberry,'bad'), colorIndex:25 }];
    let active = a;
    content.bindFashionPieces(() => active.inventory);
    expect(content.fashionItems().map(i=>i.id)).toEqual(['fashion_first','fashion_second']);
    apply(a, { type: 'setOutfit', subject:'self', outfit:trialLook(a.profile,content.item('fashion_first')!).outfit }, content);
    expect(a.profile.outfit.dress).toBe('fashion_first');
    expect(content.items.size).toBe(capacity);
    active = b;
    expect(content.item('fashion_first')).toBeUndefined();
    expect(content.fashionItems()).toEqual([]);
  });

  it('accepts only a current owner’s signed collection at entry and restores both worn references', () => {
    const content = loadContent(), opened = openFixture(content,'clientA');
    const made = { ...piece(strawberry, 'worn'), remnantStatus:'used', petVariant:'cat_bow' } as const;
    const view = opened.view;
    view.inventory.fashionPieces = [made];
    view.pet.kind = 'cat';
    const model = readModel(view,'clientA','home',opened.version);
    content.bindFashionPieces(()=>model.inventory);
    expect(model.inventory.ownedItems).not.toContain('fashion_worn');
    apply(model,{type:'setOutfit',subject:'self',outfit:trialLook(model.profile,content.item('fashion_worn')!).outfit},content);
    apply(model,{type:'petAccessory',itemId:'fashion_pet_worn'},content);
    expect(model.profile.outfit.dress).toBe('fashion_worn');
    expect(model.pet.accessory).toBe('fashion_pet_worn');
    model.pet.kind = 'dog';
    expect(()=>apply(model,{type:'petAccessory',itemId:'fashion_pet_worn'},content)).toThrow();
    for (const invalid of [[made,made], [{ ...made,ownerId:'clientB' }],[{...made,version:2}],[{...made,edge:22}]]) {
      expect(()=>readModel({...view,inventory:{...view.inventory,fashionPieces:invalid}},'clientA','home',2)).toThrow();
    }
  });

  it('renders a customer design through the same dress pipeline without creating a player item', () => {
    const content = loadContent(), s = freshSave(content,'clientA');
    const id = residentDesignKey('order1');
    s.inventory.fashionNpcProofs = [{ characterId:'clientA', npcId:'anna', jobId:'order1', role:'boutique_designer',
      createdAtMs:1, expiresAtMs:5000, look:{kind:'designer', design:strawberry, summary:'Pink dress'} }];
    content.bindFashionPieces(()=>s.inventory);
    const look = trialLook(s.profile,content.item(id)!);
    look.outfit.outerwear = 'outerwear_none';
    const art = renderCharacterSVG(look,content,{facing:'down'});
    expect(art).toContain('data-garment="'+id+'"');
    expect(art).toContain('data-pattern="9"');
    expect(art.indexOf('data-ornament="1"')).toBeGreaterThan(art.indexOf('layer-dress-body'));
    expect(content.fashionItems()).toHaveLength(0);
    expect(()=>apply(s,{type:'setOutfit',subject:'self',outfit:look.outfit},content)).toThrow();
  });

  it.each(cuts)('%s uses the production four-view layered renderer and the same wardrobe icon', cutId => {
    const content = loadContent(), s = freshSave(content,'clientA');
    const garment = piece({ ...FIRST_DESIGN, cutId, pattern:9, ornament:1, edge:1 });
    s.inventory.fashionPieces = [garment];
    content.bindFashionPieces(() => s.inventory);
    const item = content.item(pieceReference(garment.pieceId))!;
    expect(item.slot).toBe(FASHION_CUTS[cutId].slot);
    expect(renderItemIconSVG(item)).toContain('data-pattern="9"');
    const look = trialLook(s.profile,item);
    look.outfit.outerwear = item.slot === 'outerwear' ? item.id : 'outerwear_none';
    for (const bodyType of ['girl','boy'] as const) for (const facing of ['down','up','left','right'] as const) {
      const svg = renderCharacterSVG({ ...look, appearance:{ ...look.appearance, bodyType } }, content, { facing });
      expect(svg).toContain('data-fabric="cotton"');
      if (cutId === 'B02' || cutId === 'B03') {
        expect(svg).toContain('class="rig-pants"');
        expect(svg).toContain('data-garment="' + item.id + '" data-kind="' + (cutId === 'B03' ? 'pants' : 'shorts') + '"');
      } else expect(svg).toContain('data-geometry="pattern_' + cutId + '"');
      expect(svg).not.toMatch(/NaN|undefined|Infinity/);
      const ids = [...svg.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
      expect(new Set(ids).size).toBe(ids.length);
      for (const match of svg.matchAll(/url\(#([^)]+)\)/g)) expect(ids).toContain(match[1]);
    }
  });

  it('composes each finish on demand and never exposes a remnant on another species', () => {
    const content = loadContent(), s = freshSave(content,'clientA');
    const keys = Object.keys(FASHION_PET_VARIANT_FOR_KIND) as Array<keyof typeof FASHION_PET_VARIANT_FOR_KIND>;
    s.inventory.fashionPieces = keys.map(kind => ({ ...piece(strawberry,kind), remnantStatus:'used', petVariant:FASHION_PET_VARIANT_FOR_KIND[kind] }));
    content.bindFashionPieces(() => s.inventory);
    for (const kind of keys) for (const other of keys) {
      const art = renderPet4DirInner(kind,content.petDef(kind)!,{ accessory:accessoryReference(other) });
      expect(art.includes('data-fashion-pet')).toBe(kind===other);
    }
    for (const fabric of FASHION_FABRIC_IDS) for (let pattern = 0; pattern < 16; pattern++) {
      const item = designItem({ ...strawberry, fabric, pattern, ornament:pattern%12, edge:pattern%6 });
      expect(renderItemIconSVG(item)).not.toMatch(/NaN|undefined|Infinity/);
    }
  });
});

