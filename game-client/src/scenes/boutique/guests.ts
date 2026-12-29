import { makeId } from '../../core/rng';
import type { Game } from '../../game';
import type { ItemDef } from '../../core/types';
import { resolveEffectiveNpcLook } from '../../core/actor/humanLooks';
import { BOUTIQUE_ANCHORS, BOUTIQUE_MAP_ID as venue, BOUTIQUE_STATIONS, BOUTIQUE_BY_ID } from '../../core/scene/boutique/boutiqueMap';
import type { FittingRooms, RoomBooking } from './rooms';
import { worldClock } from '../../core/scene/clock/worldClock';
import { occupancySlotKey } from '../../core/scene/navigation/spatialAnchors';
import type { SceneScope } from '../../ui/scope';
import type { SceneRuntime } from '../../ui/scene/sceneRuntime';
import {
  leaseOwnerOf, registerLeaseOwner, worldNpcs, type LeaseHandle, type LeaseStop,
} from '../../ui/scene/actor/worldNpcs';
import type { SceneNpcLayer } from '../../ui/scene/actor/npcProjection';
import { svgGroup } from '../../ui/dom';
import { matrixRelativeTo } from '../../ui/scene/rendering/svgRasterSerializer';
import type { MirrorResident } from '../../ui/scene/rendering/mirrorLayer';
import { residentFittings } from './residentFitting';

const chairSlot = (id:string) => occupancySlotKey({ kind:'station', id, sceneId:venue }, id + 'Seat');
const chairs = BOUTIQUE_STATIONS.filter(p=>p.kind==='seat' && p.id.startsWith('audience'));
const stop = (anchor:string): LeaseStop => ({
  mapId:venue, anchorId:'bt_' + anchor, activity:'queue', facing:'down',
});

/** Ownership stays with worldNpcs. Only the current physical lease can acknowledge arrival. */
export function boutiqueGuests(scope:SceneScope,runtime:SceneRuntime,layer:SceneNpcLayer,svg:SVGSVGElement,rooms:FittingRooms,game:Game,getPixiWorld?:()=>import('../../ui/scene/rendering/pixiWorldRenderer').PixiWorldRenderer|null) {
  if (!leaseOwnerOf(venue)) registerLeaseOwner({id:venue,labelEn:'Starry Fashion House',labelZh:'星光时尚馆',
    staff:{ dutyMapId:venue },customer:{ kind:'residents', includeNeighbours:true },participantPolicyId:venue});
  const fittings=residentFittings(scope,worldNpcs,rooms,game.content,
    (id,now)=>resolveEffectiveNpcLook(game.content,id,game.s,now),()=>worldClock.now());
  let guest:LeaseHandle|undefined;
  let room:RoomBooking|undefined;
  const audience = new Map<string, LeaseHandle>();
  const hearts: SVGGElement[] = [];
  let cancelWait:(()=>void)|undefined;
  function releaseGuest() {
    cancelWait?.();
    room?.release();room=undefined;
    if (guest) {
      fittings.dress(guest.npcId,[]);
      worldNpcs.endLease(guest.npcId,guest);
    }
    guest = undefined;
  }
  function advanceGuests(now:number,dt:number) {
    if (guest && (worldNpcs.leaseHandle(guest.npcId,now)?.serial!==guest.serial || room && !room.valid())) releaseGuest();
    fittings.advance(now,dt);
  }
  function guestPose(items:readonly ItemDef[]) {
    if (!guest || !room?.valid() || !worldNpcs.leaseArrived(guest.npcId,worldClock.now(),guest)) return;
    fittings.dress(guest.npcId,items);
    room.move(0);
  }
  const reflections:MirrorResident[]=[];
  function mirrorGuests(now:number) {
    reflections.length=0;
    const reflect=(id:string)=>{
      const view=layer.viewOf(id);
      if (!view || view.walking || view.seated) return;
      const person=fittings.appearance(id,now);
      if (person) reflections.push({...person,pose:{x:view.x,y:view.y,facingDir:view.facing}});
    };
    for (const [id,visit] of fittings.visits) if (visit.contact) reflect(id);
    if (guest && room?.valid() && worldNpcs.leaseArrived(guest.npcId,now,guest)) reflect(guest.npcId);
    return reflections;
  }
  function waitFor(handle:LeaseHandle) {
    cancelWait?.();
    return new Promise<boolean>(resolve=>{
      let elapsed=0;
      const done = (ok:boolean) => { off(); cancelWait=undefined; resolve(ok); };
      const off = runtime.onTick(dt=>{
        elapsed += dt;
        if (guest !== handle || !scope.active || elapsed>150_000) {
          done(false);
          if (guest === handle) releaseGuest();
        } else if (layer.viewOf(handle.npcId) && worldNpcs.leaseArrived(handle.npcId,worldClock.now(),handle)) done(true);
      });
      cancelWait = () => done(false);
    });
  }
  function request(id:string, roleId:string, destination:LeaseStop) {
    const res = worldNpcs.requestParticipant({venueId:venue,taskId:makeId('btq'),roleId,
      kind:'resident_customer', eligiblePolicyId:venue, candidates:[id], stops:[destination], final:'stay'});
    return res.ok ? res.handle : undefined;
  }
  async function requestGuest(id:string):Promise<boolean> {
    if (!scope.active || (guest && guest.npcId !== id)) return false;
    guest ??= request(id,'guest',stop('guest'));
    return guest ? waitFor(guest) : false;
  }
  async function guestWalk(anchor:string):Promise<boolean> {
    if (!guest || !BOUTIQUE_ANCHORS[anchor] || !scope.active) return false;
    const p=BOUTIQUE_BY_ID.get(anchor);
    if (room?.room.id===anchor && worldNpcs.leaseArrived(guest.npcId,worldClock.now(),guest)) return true;
    room?.release();room=undefined;
    const booking=p?.kind==='fitting'?rooms.book(p,guest.npcId,false,2):undefined;
    if (!booking && p?.kind==='fitting') return false;
    const res = worldNpcs.extendLease(guest.npcId,{owner:venue,handle:guest,stops:[stop(booking?.inside??anchor)],final:'stay'});
    if (!res.ok) {booking?.release();return false;}
    room=booking;
    guest = res.handle;
    if (!await waitFor(guest) || (booking && !booking.occupy(true))) {
      booking?.release();if (room===booking) room=undefined;
      return false;
    }
    return true;
  }
  function cheerAudience(value:boolean) {
    for (const heart of hearts.splice(0)) heart.remove();
    const pw = getPixiWorld?.() ?? null;
    for (const {npcId} of audience.values()) {
      if (!value) {
        worldNpcs.resume(npcId,'hail');
        svg.querySelector<SVGGElement>(`[data-npc="${npcId}"]`)?.removeAttribute('data-boutique-cheer');
        continue;
      }
      if (!layer.viewOf(npcId)) continue;
      worldNpcs.pause(npcId,'hail',worldClock.now()+3200);
      const node = svg.querySelector<SVGGElement>(`[data-npc="${npcId}"]`);
      if (!node) continue;
      if (pw) {
        // 76 号单轨：观众微跳走 Pixi 容器矩阵（GSAP hop），爱心星光走 PixiFxLayer GPU 对象池；DOM 只留一个轻量标记属性
        node.setAttribute('data-boutique-cheer','');
        const juice = pw.getEntityJuiceNodeByDomRoot(node);
        if (juice) pw.motion.hop(juice, 13, 380);
        const m = matrixRelativeTo(node, svg);
        pw.worldFx.emitCheerHearts(m.e, m.f - 92, 4);
      } else {
        const heart = svgGroup('<path d="M0 7Q-16 -3 -6 -9Q-2 -11 0 -6Q3 -11 8 -9Q17 -3 0 7Z" fill="#ed4381" stroke="#fff8ef" stroke-width="2"/>',
          {transform:'translate(14 -128)','pointer-events':'none','data-boutique-cheer':''});
        node.append(heart); hearts.push(heart);
      }
    }
  }
  function releaseAudience() {
    cheerAudience(false);
    for (const [key,handle] of audience) {
      worldNpcs.endLease(handle.npcId,handle);
      runtime.occupancy.release(key,-handle.serial);
    }
    audience.clear();
  }
  function reserveAudience(ids:string[]) {
    for (const id of new Set(ids)) {
      if (id === guest?.npcId || audience.size===6 || Array.from(audience.values()).some(h=>h.npcId===id)) continue;
      const chair = chairs.find(p=>runtime.occupancy.statusOf(chairSlot(p.id))==='free');
      if (!chair) break;
      const key = chairSlot(chair.id);
      const handle = request(id,'audience',{...stop(chair.id),activity:'sit',facing:chair.x<2700?'right':'left',
        seat:{benchId:chair.id,seat:1,fallback:'bt_'+chair.id}});
      if (!handle) continue;
      if (runtime.occupancy.occupy(key,id,-handle.serial)) audience.set(key,handle);
      else worldNpcs.endLease(id,handle);
    }
  }
  scope.own(()=>{ releaseAudience(); releaseGuest(); });
  return {requestGuest,guestWalk,guestPose,releaseGuest,reserveAudience,releaseAudience,cheerAudience,
    fittings,advanceGuests,mirrorGuests,
    guestPending:()=>!!guest, guestId:()=>guest && layer.viewOf(guest.npcId) ? guest.npcId : undefined};
}
