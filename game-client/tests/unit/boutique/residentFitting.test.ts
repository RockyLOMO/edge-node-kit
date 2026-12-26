import { afterEach, describe, expect, it } from 'vitest';
import { freshSave, loadContent } from '../../helpers';
import { resolveEffectiveNpcLook } from '../../../src/core/actor/humanLooks';
import { preferredSample, rackItems, trialSelection } from '../../../src/core/interaction/tryOn';
import { scheduleOf } from '../../../src/core/scene/actor/npcSchedules';
import { BOUTIQUE_ANCHORS, BOUTIQUE_BY_ID, BOUTIQUE_PARTITIONS, buildBoutiqueEntityNav,
  buildBoutiqueEntityRegistry } from '../../../src/core/scene/boutique/boutiqueMap';
import { DynamicDoorController } from '../../../src/core/scene/interaction/dynamicDoors';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { SceneScope } from '../../../src/ui/scope';
import { registerVenueNpcCollision, unregisterVenueNpcCollision, WorldNpcService } from '../../../src/ui/scene/actor/worldNpcs';
import { residentFittings } from '../../../src/scenes/boutique/residentFitting';
import { fittingRooms } from '../../../src/scenes/boutique/rooms';

const content=loadContent();
const customer='chloe', bay=BOUTIQUE_BY_ID.get('fitting1')!, rack=BOUTIQUE_BY_ID.get('gown2')!;
const midnight=Date.UTC(2026,11,9)-8*3600_000;
let cleanup:(()=>void)|undefined;
afterEach(()=>{cleanup?.();cleanup=undefined;});

function fixture(from:'rack'|'room'='rack') {
  const save=freshSave(content);
  const scope=new SceneScope(), occupancy=new OccupancyManager(), registry=buildBoutiqueEntityRegistry();
  registerVenueNpcCollision('boutique',registry,buildBoutiqueEntityNav(registry).inflated);
  const doors=new DynamicDoorController(BOUTIQUE_PARTITIONS,registry);
  for (const partition of BOUTIQUE_PARTITIONS) doors.setOpenness(partition.id,1);
  const operations:string[]=[];
  const rooms=fittingRooms(scope,occupancy,(id,n)=>{ operations.push(id+':'+n);doors.setOpenness(id,n); },()=>{});
  const service=new WorldNpcService([scheduleOf(customer)!]);
  const timeline=service.ensureResident(customer)!;
  const leg=(name:string)=>timeline.legs.find(l=>l.kind==='act' && l.at.anchorId==='bt_'+name)!;
  const rail=leg(rack.id), fit=leg(bay.id), checkout=leg('checkout');
  const ms=(seconds:number)=>midnight+Math.floor(seconds*1000);
  let now=ms(from==='room'?fit.start+.1:rail.start-.5);
  const active=()=>resolveEffectiveNpcLook(content,customer,save,now)!;
  const flow=residentFittings(scope,service,rooms,content,(id,time)=>resolveEffectiveNpcLook(content,id,save,time),()=>now);
  const view={mapId:'boutique',player:{x:-100,y:-100}};
  function tick() {
    flow.advance(now,50);
    service.tick(now,50,view);
    now+=50;
  }
  function until(step:string,end=fit.end) {
    while (now<ms(end) && flow.visits.get(customer)?.step!==step) tick();
    expect(flow.visits.get(customer)?.step,JSON.stringify({step,at:(now-midnight)/1000,
      pos:service.placement(customer,now),operations})).toBe(step);
  }
  function runTo(seconds:number) {while (now<ms(seconds)) tick();}
  cleanup=()=>{scope.dispose();doors.dispose();unregisterVenueNpcCollision('boutique');};
  return {save,scope,occupancy,rooms,doors,flow,operations,until,runTo,tick,rail,fit,checkout,active,
    borrow:()=>service.startLease(customer,{owner:'boutique',taskId:'another-appointment',final:'stay',
      stops:[{mapId:'boutique',anchorId:'bt_guest',activity:'queue'}]},now),
    actual:()=>service.placement(customer,now)!,look:()=>flow.appearance(customer,now)!};
}

describe('Resident fitting visit',()=>{
  it('chooses by real preference tags from the same rack, excluding restricted, current and physical items',()=>{
    const npc=content.npcs.get(customer)!;
    const items=rackItems(content.raw.items.items,rack);
    const sample=preferredSample(items,npc.likes,npc.look)!;
    expect(sample.slot).toBe('dress');
    expect(sample.id).not.toBe(npc.look.outfit.dress);
    expect(sample.words).toContain('bow');
    expect(sample.words.some(w=>w==='pink' || w==='blue')).toBe(true);
    expect(preferredSample([{...sample,grantPolicy:'npc_only'}, {...sample,slot:'bag'}, {...sample,slot:'wand'},
      {...sample,slot:'petAcc'}, {...sample,none:true}, {...sample,id:npc.look.outfit.dress}],npc.likes,npc.look)).toBeUndefined();
    const other=items.find(i=>i.id==='dress_green')!;
    expect(preferredSample([sample,other],['green'],npc.look)).toBe(other);
  });
  it('walks to the rail and inside the real partition before changing, facing the mirror and turning to show the sample',()=>{
    const f=fixture();
    const original=structuredClone(f.save);
    expect(f.flow.visits.size).toBe(0);
    f.until('carry',f.rail.end);
    expect(f.actual()).toMatchObject({kind:'act',x:rack.stand.x,y:rack.stand.y});
    const sample=f.flow.visits.get(customer)!.sample;
    expect(f.flow.hanger(customer)).toEqual({left:sample.id});
    expect(f.borrow()).toMatchObject({ok:false,code:'BUSY'});
    expect(f.look()).toEqual(f.active());
    f.runTo(f.fit.start);
    expect(f.operations).toEqual([]);
    f.until('change');
    expect(f.actual()).toMatchObject({kind:'act',...BOUTIQUE_ANCHORS.inside1});
    expect(f.flow.hanger(customer)).toBeUndefined();
    expect(f.doors.isPassable(bay.id)).toBe(false);
    expect(f.look()).toEqual(f.active());
    expect(f.rooms.book(bay,'player',false)).toBeUndefined();
    f.until('mirror');
    expect(f.doors.isPassable(bay.id)).toBe(true);
    expect(f.look().look).toEqual(trialSelection(f.active().look,[sample]));
    expect(f.look().look.outfit.dress).toBe(sample.id);
    expect(f.flow.facing(customer)).toBe('up');
    expect(f.borrow()).toMatchObject({ok:false,code:'BUSY'});
    f.until('show');
    expect(f.flow.facing(customer)).toBe('down');
    expect(f.look().look.outfit.dress).toBe(sample.id);
    f.until('restore');
    expect(f.doors.isPassable(bay.id)).toBe(false);
    expect(f.look()).toEqual(f.active());
    f.until('ready');
    expect(f.doors.isPassable(bay.id)).toBe(true);
    expect(f.operations).toEqual(['fitting1:0','fitting1:1','fitting1:0','fitting1:1']);
    f.runTo(f.checkout.start+5);
    expect(f.actual()).toMatchObject({kind:'act',...BOUTIQUE_ANCHORS.checkout});
    expect(f.flow.visits.size).toBe(0);
    expect(f.occupancy.count()).toBe(0);
    expect(f.save).toEqual(original);
  });
  it('waits outside a busy room, then uses the same bay only after its holder releases it',()=>{
    const f=fixture();
    const holder=f.rooms.book(bay,'player',false)!;
    expect(holder.occupy(true)).toBe(true);
    f.runTo(f.fit.start+3);
    expect(f.flow.visits.get(customer)?.step).toBe('carry');
    expect(f.actual()).toMatchObject(bay.stand);
    expect(f.operations).toEqual(['fitting1:0']);
    expect(f.look()).toEqual(f.active());
    holder.release();
    f.until('mirror');
    f.scope.dispose();
    expect(f.occupancy.count()).toBe(0);
    expect(f.doors.isPassable(bay.id)).toBe(true);
    expect(f.look()).toEqual(f.active());
    expect(f.flow.visits.size).toBe(0);
  });
  it('drops the sample at a skipped stop and never touches another actor’s partition',()=>{
    const f=fixture();
    const holder=f.rooms.book(bay,'player',false)!;
    holder.occupy(true);
    f.runTo(f.checkout.start+2);
    expect(f.flow.visits.size).toBe(0);
    expect(f.look()).toEqual(f.active());
    expect(holder.valid()).toBe(true);
    expect(f.operations).toEqual(['fitting1:0']);
  });
  it('does not let a stale approach close a room reassigned to a higher priority task',()=>{
    const f=fixture();
    f.runTo(f.fit.start+.1);
    const prior=f.flow.visits.get(customer)?.booking;
    expect(prior?.valid()).toBe(true);
    const task=f.rooms.book(bay,'work',false,2)!;
    expect(task.occupy(true)).toBe(true);
    f.tick();
    expect(prior?.occupy(true)).toBe(false);
    expect(f.flow.visits.size).toBe(0);
    expect(f.operations).toEqual(['fitting1:0']);
    expect(task.valid()).toBe(true);
    expect(f.look()).toEqual(f.active());
  });
  it('on a mid-visit mount collects a real sample before entering, then reveals later changes to the base appearance',()=>{
    const f=fixture('room');
    f.until('carry');
    expect(f.actual()).toMatchObject(rack.stand);
    f.until('mirror');
    const sample=f.flow.visits.get(customer)!.sample;
    f.save.npcs.outfits[customer]={...f.active().look.outfit,dress:'dress_blue'};
    expect(f.look().look.outfit.dress).toBe(sample.id);
    f.until('ready');
    expect(f.look().look.outfit.dress).toBe('dress_blue');
    expect(f.flow.hanger(customer)).toBeUndefined();
  });
  it('keeps the order preview separate from another shopper and removes both on teardown',()=>{
    const f=fixture();
    f.until('mirror');
    const other='claire';
    const guest=resolveEffectiveNpcLook(content,other,f.save,midnight)!;
    const visitor=f.look();
    const samples=[content.item('dress_green')!,content.item('dress_blue')!];
    f.flow.dress(other,samples);
    expect(f.flow.appearance(other,midnight)?.look).toEqual(trialSelection(guest.look,samples));
    expect(f.look()).toEqual(visitor);
    f.flow.dress(other,[]);
    expect(f.flow.appearance(other,midnight)).toEqual(guest);
    f.flow.dress(other,samples);
    f.scope.dispose();
    expect(f.flow.appearance(other,midnight)).toEqual(guest);
    expect(f.look()).toEqual(f.active());
  });
});
