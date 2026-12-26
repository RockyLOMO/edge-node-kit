import type { Content } from '../../core/content';
import type { FacingDir, ItemDef } from '../../core/types';
import type { HumanPresetLook } from '../../core/actor/humanLooks';
import { preferredSample, rackItems, trialSelection } from '../../core/interaction/tryOn';
import { advanceNpcContact, type NpcStopContact } from '../../core/scene/actor/npcActual';
import { BOUTIQUE_MAP_ID as venue, BOUTIQUE_STATIONS } from '../../core/scene/boutique/boutiqueMap';
import type { SceneScope } from '../../ui/scope';
import type { ScheduledBooking, WorldNpcService } from '../../ui/scene/actor/worldNpcs';
import type { FittingRooms, RoomBooking } from './rooms';

const stations=new Map(BOUTIQUE_STATIONS.map(s=>['bt_'+s.id,s]));
const rails=new Set(['rack','gown','shoes','accessories']);
const tryOnMs=10_000;
type Step='carry'|'change'|'mirror'|'show'|'restore'|'ready';
interface Visit {
  entry:string;
  rack:string;
  fitting:string;
  sample:ItemDef;
  step:Step;
  booking?:RoomBooking;
  contact?:NpcStopContact;
}

/** Samples belong to an individual visit, never to an inventory, lease extension or saved outfit. */
export function residentFittings(scope:SceneScope, service:WorldNpcService, rooms:FittingRooms, content:Content,
  effective:(id:string,now:number)=>HumanPresetLook|null, clock:()=>number) {
  const visits=new Map<string,Visit>();
  const trials=new Map<string,readonly ItemDef[]>();

  function dress(id:string,items:readonly ItemDef[]) {
    if (items.length) trials.set(id,items);
    else trials.delete(id);
  }
  function appearance(id:string,now:number) {
    const person=effective(id,now);
    const items=trials.get(id);
    return person && items ? {...person,look:trialSelection(person.look,items)} : person;
  }
  function cancel(id:string,visit:Visit) {
    visit.booking?.release();
    if (visits.get(id)!==visit) return;
    visits.delete(id);
    trials.delete(id);
  }
  function reserve(id:string,anchor:string):ScheduledBooking|undefined {
    const station=stations.get(anchor);
    if (!station || !rails.has(station.kind) && station.kind!=='fitting') return;
    const now=clock(), at=service.schedulePlacement(id,now);
    if (at?.mapId!==venue || service.hasLease(id,now)) return;
    const entry=service.timelineOf(id)?.schedule.entries.find(e=>e.id===at.entryId && e.visit?.shop===venue);
    if (!entry) return;
    const stops=entry.stops;
    const stop=stops.findIndex(s=>s.at===anchor);
    if (stop<0) return;
    // Only pair a rail with its following changing room. A window-shopping trip takes nothing.
    const rack=station.kind==='fitting'?stops[stop-1]?.at:anchor;
    const fitting=station.kind==='fitting'?anchor:stops[stop+1]?.at;
    const rail=stations.get(rack);
    if (!rail || !rails.has(rail.kind) || stations.get(fitting)?.kind!=='fitting') return;
    const pick=()=>{
      const npc=content.npcs.get(id), person=effective(id,clock());
      if (!npc || !person) return;
      const sample=preferredSample(rackItems(content.raw.items.items,rail),npc.likes,person.look);
      if (sample) {
        const visit:Visit={entry:entry.id,rack,fitting,sample,step:'carry'};
        visits.set(id,visit);
        return visit;
      }
    };
    if (anchor===rack) return {
      anchorId:rack,
      occupy(){ pick(); return true; },
      // The sample travels with the shopper when the approach to the room begins.
      release(){},
    };
    let visit=visits.get(id);
    if (visit && (visit.entry!==entry.id || visit.rack!==rack || visit.fitting!==anchor)) {
      cancel(id,visit);
      visit=undefined;
    }
    const room=rooms.book(station,id,false,1);
    if (!room) return; // The world service waits outside, retrying for the duration of this stop.
    const inside='bt_'+room.inside;
    if (visit) visit.booking=room;
    return {
      // If the scene was first mounted mid-stop, physically collect the missing hanger first.
      get anchorId(){return room.valid() ? visit ? inside : rack : anchor;},
      occupy() {
        if (!room.valid()) return false;
        if (!visit) {
          visit=pick();
          if (visit) visit.booking=room;
          else room.release();
          return false;
        }
        if (!room.occupy(true)) return false;
        visit.step='change';
        visit.contact=advanceNpcContact(undefined,inside,'browse',tryOnMs,0);
        return true;
      },
      release(){ if (visit) cancel(id,visit); else room.release(); },
    };
  }
  const unbind=service.bindVisitStations(venue,reserve);
  scope.own(()=>{
    unbind();
    for (const [id,visit] of visits) cancel(id,visit);
    trials.clear();
  });

  /** Called on the scene tick only. A room switch, a skipped stop or a lost token tears down the projection. */
  function advance(now:number,dt:number) {
    for (const [id,visit] of visits) {
      const planned=service.schedulePlacement(id,now);
      const room=visit.booking;
      const leg=planned?.leg;
      const target=leg?.kind==='walk'?leg.to.anchorId:leg?.kind==='act'?leg.at.anchorId:undefined;
      if (planned?.mapId!==venue || planned.entryId!==visit.entry || service.hasLease(id,now) ||
          target!==visit.rack && target!==visit.fitting || room && !room.valid()) {
        cancel(id,visit);
        continue;
      }
      if (!room || !visit.contact || visit.step==='ready') continue;
      const actual=service.placement(id,now);
      if (actual?.mapId!==venue || actual.leg.kind!=='act' || actual.leg.at.anchorId!==visit.contact.key) {
        cancel(id,visit);
        continue;
      }
      const contact=advanceNpcContact(visit.contact,visit.contact.key,'browse',tryOnMs,dt);
      visit.contact=contact;
      const next:Step=contact.phase==='reach'?'change':contact.phase==='contact'
        ? contact.elapsedMs<tryOnMs/2?'mirror':'show':contact.phase==='release'?'restore':'ready';
      if (visit.step===next) continue;
      visit.step=next;
      if (next==='mirror' || next==='show') {
        if (!trials.has(id)) { dress(id,[visit.sample]); room.move(0); }
      } else if (next==='restore') {
        room.move(1);
        trials.delete(id);
      } else if (next==='ready') {
        trials.delete(id);
        room.move(0); // Keep the occupied bay until the service actually routes the shopper out.
      }
    }
  }
  function facing(id:string):FacingDir|undefined {
    const step=visits.get(id)?.step;
    if (step==='mirror') return 'up';
    if (step==='show' || step==='ready') return 'down';
  }
  function attrs(id:string):Record<string,string> {
    const visit=visits.get(id);
    return visit ? {'data-fitting-step':visit.step,'data-fitting-sample':visit.sample.id} : {};
  }
  function hanger(id:string) {
    const visit=visits.get(id);
    return visit?.step==='carry' ? {left:visit.sample.id} : undefined;
  }
  return {advance,appearance,dress,facing,attrs,hanger,visits};
}
