import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isPurchasable } from '../../../../shared/actor/clothing';
import { TryOnSession, curtainClosed, rackOf, rackSwipe, sampleBag, trialLook } from '../../../src/core/interaction/tryOn';
import { defaultPhysicalInventory } from '../../../src/core/inventory/inventory';
import { DEFAULT_APPEARANCE, DEFAULT_OUTFIT } from '../../../src/core/save/default';
import type { ItemDef } from '../../../src/core/types';
import { groupCatalogByGeometry } from '../../../src/ui/actor/wardrobeCatalogView';

const items:ItemDef[]=JSON.parse(readFileSync(new URL('../../../public/content/items.json',import.meta.url),'utf8')).items;
const catalog=new Map(items.map(i=>[i.id,i]));
const paid=(slot:ItemDef['slot'])=>items.filter(item=>item.slot===slot && isPurchasable(item) && !item.none);
function fixture() {
  const owned=new Set(Object.values(DEFAULT_OUTFIT));
  const physical=defaultPhysicalInventory('child');
  const original={appearance:{...DEFAULT_APPEARANCE},outfit:{...DEFAULT_OUTFIT}};
  const trial=new TryOnSession({look:original,physical,item:id=>catalog.get(id),owned});
  return {owned,original,physical,trial};
}

describe('Try-on rail',()=>{
  it('puts purchasable clothes on their own rack, never hair or restricted uniforms',()=>{
    for (const item of items.filter(isPurchasable)) {
      const hair=['hairStyle','hairColor'].includes(item.slot);
      expect(Boolean(rackOf(item)),item.id).toEqual(!hair);
    }
    expect(rackOf({...paid('dress')[0],grantPolicy:'npc_only'} as ItemDef)).toBeUndefined();
  });
  it('does not grant or equip unpaid samples and restores an individual copy per clip',()=>{
    const {trial,owned,original}=fixture();
    const [a,b]=paid('dress');
    trial.try(a); expect(trial.missing).toEqual([a]);
    expect(trial.save('A')).toBe(true); trial.try(b);expect(trial.save('A')).toBe(false);
    expect(trial.save('B')).toBe(true);
    expect(trial.restore('A')).toBe(true);expect(trial.look.outfit.dress).toBe(a.id);
    const changed=trial.look;changed.outfit.dress=b.id;
    expect(trial.look.outfit.dress).toBe(a.id);
    expect(trial.wearOwned(original.outfit,owned)).toEqual(DEFAULT_OUTFIT);
    owned.add(a.id);expect(trial.wearOwned(original.outfit,owned).dress).toEqual(a.id);
    expect(original.outfit).toEqual(DEFAULT_OUTFIT);
    trial.clear(); expect(trial.saved('A')).toBe(false);expect(trial.rail).toHaveLength(0);
  });
  it('retains only six samples and reuses a hook for the very same color',()=>{
    const {trial}=fixture();
    const dresses=paid('dress');
    dresses.slice(0,6).forEach(item=>expect(trial.borrow(item)).toBeNull());
    expect(trial.borrow(dresses[2])).toBeNull();
    expect(trial.held?.id).toBe(dresses[2].id);
    expect(trial.borrow(dresses[6])).toBe('full');
    trial.returnSample(dresses[0].id);
    expect(trial.borrow(dresses[6])).toBeNull(); expect(trial.rail).toHaveLength(6);
  });
  it('alternates three clips 30 times without sharing grips, granting samples or changing real outfits',()=>{
    const {trial,owned,physical,original}=fixture();
    const before=structuredClone({physical,original,owned});
    const samples=[paid('dress')[0],paid('top')[0],paid('outerwear')[0],paid('gloves')[0],
      paid('bag').find(item=>sampleBag(item)?.grip==='back')!];
    for (const sample of samples) expect(trial.borrow(sample)).toBeNull();
    const clips=['A','B','C'] as const;
    const shots=clips.map((clip,i)=>{
      const choices=[[samples[0]],[samples[1],samples[2]],[samples[3],samples[4]]][i];
      trial.reset();
      for (const sample of choices) expect(trial.try(sample)).toBeNull();
      expect(trial.save(clip)).toBe(true);
      return trial.snapshot;
    });
    for (let i=0;i<30;i++) {
      expect(trial.restore(clips[i%3])).toBe(true);
      expect(trial.snapshot).toEqual(shots[i%3]);
      expect(trial.wearOwned(original.outfit,owned)).toEqual(original.outfit);
    }
    trial.clear();
    expect({physical,original,owned}).toEqual(before);
  });
  it('syncs new pet accessories without overwriting a different unpaid fitting',()=>{
    const {original,owned,physical}=fixture();
    const source={look:original,owned,physical,item:(id:string)=>catalog.get(id),petAcc:'petacc_bow'};
    const trial=new TryOnSession(source);
    source.petAcc='petacc_hat'; trial.revalidate();
    expect(trial.petAccessory).toBe('petacc_hat');
    const sample=paid('petAcc').find(i=>i.id!=='petacc_hat')!;
    expect(trial.try(sample)).toBeNull();
    source.petAcc='petacc_flower';trial.revalidate();
    expect(trial.petAccessory).toBe(sample.id);
    trial.reset();expect(trial.petAccessory).toBe('petacc_flower');
  });
  it('shares the same full-body versus separates resolver with home',()=>{
    const {trial,original}=fixture();
    const top=paid('top')[0],dress=paid('dress')[0];
    trial.try(top);
    expect(trial.look).toEqual(trialLook(original,top));
    expect(trial.look.outfit.dress).toEqual('dress_none');
    trial.try(dress);
    expect(trial.missing).toContain(dress);expect(trial.missing).not.toContain(top);
  });
  it('restores a displaced dress only after returning the last separate',()=>{
    const {trial,original}=fixture();
    original.outfit.dress=paid('dress')[0].id;
    trial.reset();
    const top=paid('top')[0],bottom=paid('bottom')[0];
    trial.try(top); trial.try(bottom);
    trial.returnSample(top.id);
    expect(trial.look.outfit.dress).toEqual('dress_none');
    expect(trial.look.outfit.bottom).toEqual(bottom.id);
    trial.returnSample(bottom.id);
    expect(trial.look).toEqual(original);
  });
  it('retains grips for makeup changes and clears replaced accessory previews',()=>{
    const {trial,original}=fixture();
    const wand=paid('wand')[0];
    trial.try(wand,'left_hand');
    trial.replace(trialLook(trial.look,paid('blush')[0]));
    expect(trial.snapshot.grips.left_hand).toBe(wand.id);
    trial.replace(original);
    expect(trial.snapshot.grips).toEqual({});
  });
  it('a real object blocks its hand, both temporary grips and the back remain separate, no physical item is created',()=>{
    const {trial,physical}=fixture();
    const handbag=paid('bag').find(i=>sampleBag(i)?.grip==='one_hand')!;
    const backpack=paid('bag').find(i=>sampleBag(i)?.grip==='back')!;
    const wand=paid('wand')[0];
    physical.hands.left_hand={kind:'umbrella',itemId:'umbrella_basic',open:true};
    const before=structuredClone(physical);
    expect(trial.try(handbag,'left_hand')).toBe('occupied');
    expect(trial.try(handbag,'right_hand')).toBeNull();
    expect(trial.try(wand,'right_hand')).toBe('occupied');
    expect(trial.try(backpack,'left_hand')).toBe('wrong-slot');
    expect(trial.try(backpack,'back')).toBeNull();
    expect(trial.snapshot.grips).toEqual({right_hand:handbag.id,back:backpack.id});
    expect(physical).toEqual(before);
    trial.save('A'); physical.revision++;
    expect(trial.try(wand,'right_hand')).toBe('stale');
    trial.revalidate();
    expect(trial.snapshot.grips).toEqual({});expect(trial.saved('A')).toBe(false);
    expect(trial.try(wand,'right_hand')).toBeNull();
  });
  it('never bypasses a two-handed tool or a bag on the back',()=>{
    const {trial,physical}=fixture();
    physical.hands.twoHandTool={kind:'cart',refId:'cart',mapId:'supermarket'};
    physical.backBagId='bag_starter_backpack';
    expect(trial.try(paid('wand')[0])).toBe('occupied');
    expect(trial.try(paid('bag').find(i=>sampleBag(i)?.grip==='back')!)).toBe('occupied');
  });
  it('uses palette order, then price and ID, across both catalogues',()=>{
    const base={...paid('top')[0],geometryId:'card'};
    const choices=[['c','P02',5],['d','P01',9],['b','P01',8],['a','P01',8]] as const;
    const cards=groupCatalogByGeometry(choices.map(([id,paletteId,price])=>({...base,id,paletteId,price})),[]);
    expect(cards).toHaveLength(1);
    expect(cards[0].swatches.map(s=>s.itemId)).toEqual(['a','b','d','c']);
  });
  it('uses logical travel and a bounded swipe with a cancellable curtain',()=>{
    expect(rackSwipe(35,20)).toBe(0);expect(rackSwipe(-36,0)).toBe(1);
    expect(rackSwipe(420,0)).toBe(-3);expect(rackSwipe(4,56)).toBe('lift');
    expect(curtainClosed(.799)).toBe(false);expect(curtainClosed(.8)).toBe(true);
  });
});
