import { describe, expect, it, vi } from 'vitest';
import { watchWorkOrder } from '../../../src/activities/boutique/work';
import { SceneScope } from '../../../src/ui/scope';
import type { SceneServiceEventListener, SceneServiceEventType } from '../../../src/ui/scene/service/serviceRuntime';
import {
  FASHION_BOUTIQUE_CATALOG, FASHION_PHOTO_BACKGROUNDS, FASHION_PHOTO_PROPS,
  fashionRoleSteps, generateFashionRequirements, validateFashionAdvance, type FashionStylistRequirements,
} from '../../../../shared/service/fashionWork';
import { FASHION_ROLE_IDS } from '../../../../shared/service/service-contracts';
import { orderPhotoValues, PHOTO_POSITIONS, pickSample, sampleRequest } from '../../../src/core/interaction/fashionOrder';
import { rackOf } from '../../../src/core/interaction/tryOn';
import { BOUTIQUE_BY_ID } from '../../../src/core/scene/boutique/boutiqueMap';
import { FASHION_POSTS } from '../../../src/core/service/fashionPosts';
import { PROPS, propArtwork } from '../../../src/renderers/boutique/portrait';
import { loadContent } from '../../helpers';

const content=loadContent();
describe('Fashion House physical work orders',()=>{
  it('every role has a real work station and every guest request can be picked from a visible rack',()=>{
    for (const role of FASHION_ROLE_IDS) {
      const post=FASHION_POSTS[role];
      expect(post.stations.length).toBeGreaterThan(0);
      for (const id of post.stations) expect(BOUTIQUE_BY_ID.has(id),id).toBe(true);
      expect(fashionRoleSteps(role).length).toBeGreaterThan(1);
    }
    for (const line of FASHION_BOUTIQUE_CATALOG) {
      const item=content.item(line.id)!;
      expect(item,line.id).toMatchObject({slot:line.slot,price:line.price});
      const rack=rackOf(item);
      expect(BOUTIQUE_BY_ID.has(rack==='gowns'?'gown1':rack!),line.id).toBe(true);
    }
  });
  it('one condition plus a matching piece works in either order, without silently losing good selections',()=>{
    const order:FashionStylistRequirements={kind:'stylist',level:1,customerId:'chloe',itemCount:2,
      conditions:[{color:'pink',slot:'dress'}],budget:25,roomIndex:1};
    expect(sampleRequest(order)).toBe("I'd like a pink dress and one more matching piece for up to 25 coins.");
    const wrong=pickSample(order,['dress_pink'],'bottom_academy_pleats');
    expect(wrong).toMatchObject({accepted:false,complete:false,selected:['dress_pink']});
    expect(pickSample(order,[],'dress_blue').accepted).toBe(false);
    // A tempting first choice must still leave room for a dress and the customer's budget.
    expect(pickSample(order,[],'top_plain_star')).toMatchObject({accepted:false,selected:[]});
    expect(pickSample(order,[],'bottom_academy_pleats').accepted).toBe(false);
    const tight={...order,budget:1};
    const paidShoes=FASHION_BOUTIQUE_CATALOG.find(line=>line.slot==='shoes' && line.price>tight.budget)!;
    expect(pickSample(tight,[],paidShoes.id).accepted).toBe(false);
    expect(pickSample(tight,[],'shoes_white').accepted).toBe(true);
    for (const pair of [['dress_pink','shoes_white'],['shoes_white','dress_pink']]) {
      const first=pickSample(order,[],pair[0]);
      expect(first).toMatchObject({accepted:true,complete:false});
      const second=pickSample(order,first.selected,pair[1]);
      expect(second).toMatchObject({accepted:true,complete:true});
      expect(validateFashionAdvance({role:'boutique_stylist',stepId:'choose_outfit',sequence:1,requirements:order,
        evidence:second.selected,progress:{completed:[]}}).ok).toBe(true);
    }
    expect(sampleRequest({...order,level:2,conditions:[...order.conditions,{color:'white',slot:'shoes'}]}))
      .toBe("I'd like a pink dress and white shoes for up to 25 coins.");
  });
  it('guest photos use the same selectable props, backgrounds and marks as the work request',()=>{
    expect(content.raw.scenes.photoBackgrounds.map(bg=>bg.id).sort()).toEqual(FASHION_PHOTO_BACKGROUNDS);
    expect([...PROPS].sort()).toEqual(FASHION_PHOTO_PROPS);
    for (const prop of PROPS) expect(propArtwork(prop)).toContain('<');
    const r=generateFashionRequirements('boutique_photographer','portrait-marker')!;
    if (r.kind!=='photographer') throw new Error('Expected a photo order');
    const shot={background:r.backgroundId,props:[r.propId],customerId:r.customerId,mark:PHOTO_POSITIONS[r.markerIndex]};
    expect(orderPhotoValues(r,shot)).toEqual([r.backgroundIndex,r.propIndex,r.markerIndex,0]);
    expect(orderPhotoValues(r,{...shot,customerId:'other'})).toBeUndefined();
    expect(orderPhotoValues(r,{...shot,background:'other'})).toBeUndefined();
    expect(orderPhotoValues(r,{...shot,props:[]})).toBeUndefined();
    expect(orderPhotoValues(r,{...shot,mark:PHOTO_POSITIONS[(r.markerIndex+1)%3]})).toBeUndefined();
  });
});

describe('Fashion work release',()=>{
  function open(moveStockCart:(out:boolean)=>Promise<boolean>) {
    const scope=new SceneScope();
    const listeners=new Set<SceneServiceEventListener>();
    const release=vi.fn();
    const order=watchWorkOrder({scope,active:()=>scope.active,moveStockCart,host:{
      on(fn) { listeners.add(fn);return ()=>listeners.delete(fn); },
    }},'mine',release);
    const send=(type:SceneServiceEventType,taskId='mine')=>{
      for (const listener of listeners) listener({type,taskId,venueId:'boutique'});
    };
    return {order,send,scope,release,listeners};
  }
  it('returns a cart still in motion once, ignoring other orders, cancellation retries and scene disposal',async()=>{
    let finish!:(ok:boolean)=>void;
    const cart=vi.fn((out:boolean)=>out ? new Promise<boolean>(resolve=>{finish=resolve;}) : Promise.resolve(true));
    const {order,scope,send,release,listeners}=open(cart);
    const moving=order.moveCart(true);
    send('expired','another');
    expect(order.signal.aborted).toBe(false);
    send('released');
    send('expired');
    expect(order.signal.aborted).toBe(true);
    expect(cart.mock.calls).toEqual([[true]]);
    finish(true);
    await moving;
    expect(cart.mock.calls).toEqual([[true],[false]]);
    expect(listeners.size).toBe(0);
    scope.dispose();
    expect(release).toHaveBeenCalledTimes(1);
  });
  it('does not abort a settled receipt or move the trolley a second time',async()=>{
    const cart=vi.fn(async (_out:boolean)=>true);
    const {order,send,scope,release}=open(cart);
    await order.moveCart(true);
    await order.moveCart(false);
    send('settled');
    expect(release).not.toHaveBeenCalled();
    order.settle();
    send('cancelled');
    scope.dispose();
    expect(order.signal.aborted).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
    expect(cart.mock.calls).toEqual([[true],[false]]);
  });
});
