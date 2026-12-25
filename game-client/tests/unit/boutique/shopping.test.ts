import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isPurchasable } from '../../../../shared/actor/clothing';
import { FASHION_MATERIAL_IDS } from '../../../../shared/actor/fashionDesign';
import { createShopping, FashionBasket, fashionPrice } from '../../../src/activities/boutique/shopping';
import { DEFAULT_APPEARANCE, DEFAULT_OUTFIT } from '../../../src/core/save/default';
import type { Game } from '../../../src/game';
import { buildCheckoutPackingPlan, defaultPhysicalInventory } from '../../../src/core/inventory/inventory';
import type { ItemDef } from '../../../src/core/types';

const items:ItemDef[]=JSON.parse(readFileSync(new URL('../../../public/content/items.json',import.meta.url),'utf8')).items;
const dresses=items.filter(item=>item.slot==='dress'&&isPurchasable(item));
describe('Fashion purchase',()=>{
  it('releases the fitting rail and basket after the profile closes without reopening it',()=>{
    const save={
      profile:{characterId:'child',appearance:DEFAULT_APPEARANCE,outfit:DEFAULT_OUTFIT},
      inventory:{physical:defaultPhysicalInventory('child'),ownedItems:Object.values(DEFAULT_OUTFIT)},
      pet:{},
    };
    let closed=false;
    const shop=createShopping({
      get s(){ if(closed) throw new Error('NO_PROFILE'); return save; },
      content:{fashionItems:()=>[],item:(id:string)=>items.find(item=>item.id===id)},
    } as unknown as Game,()=>{throw new Error('scene has unmounted');});
    expect(shop.basket.add(dresses[0])).toBe(true);
    expect(shop.trial.borrow(dresses[0])).toBeNull();
    shop.trial.try(dresses[0]);
    expect(shop.trial.save('A')).toBe(true);
    closed=true;
    shop.dispose();
    expect(shop.basket.size).toBe(0);
    expect(shop.trial.rail).toHaveLength(0);
    expect(shop.trial.saved('A')).toBe(false);
  });
  it('keeps the same order until an actual edit and never accepts duplicate clothing',()=>{
    const cart=new FashionBasket();
    expect(cart.add(dresses[0])).toBe(true);
    const id=cart.orderId;
    expect(cart.add(dresses[0])).toBe(false);expect(cart.orderId).toBe(id);
    expect(cart.total).toBe(dresses[0].price);
    cart.items[0].price=0;expect(cart.total).toBe(dresses[0].price);
    cart.remove('absent');expect(cart.orderId).toBe(id);
    cart.remove(dresses[0].id);expect(cart.orderId).not.toBe(id);expect(cart.size).toBe(0);
  });
  it('combines the same material and enforces order capacity and actual packability',()=>{
    const cart=new FashionBasket();
    const id=FASHION_MATERIAL_IDS[0];
    expect(cart.addMaterial(id,7)).toBe(true);expect(cart.addMaterial(id,3)).toBe(true);
    expect(cart.addMaterial(id,1)).toBe(false);
    expect(cart.addMaterial('water',1)).toBe(false);expect(cart.addMaterial(id,-1)).toBe(false);
    expect(cart.total).toBe(fashionPrice(id)*10);
    const orderId=cart.orderId;
    cart.remove(id,0);expect(cart.orderId).toBe(orderId);
    cart.remove(id,1);expect(cart.orderId).not.toBe(orderId);
    expect(cart.quantity(id)).toBe(9);expect(cart.total).toBe(fashionPrice(id)*9);
    expect(cart.addMaterial(id,1)).toBe(true);
    dresses.slice(0,11).forEach(item=>expect(cart.add(item)).toBe(true));
    expect(cart.size).toBe(12);expect(cart.add(dresses[12])).toBe(false);
    const state=defaultPhysicalInventory('child');
    const packing=buildCheckoutPackingPlan(state,cart.items,{mapId:'boutique',usePickupCounter:true});
    expect(packing.fits).toBe(true);
    expect(packing.allocations).toHaveLength(1);
    expect(packing.allocations[0]).toMatchObject({itemKind:'material',sku:id,qty:10,target:{kind:'pickup_counter',mapId:'boutique'}});
    cart.clear();expect(cart.size).toBe(0);
  });
});
