import { BOUTIQUE_MAP_ID, BOUTIQUE_STATIONS, type BoutiqueStation } from '../../core/scene/boutique/boutiqueMap';
import { occupancySlotKey, type OccupancyManager } from '../../core/scene/navigation/spatialAnchors';
import type { SceneScope } from '../../ui/scope';

const rooms=BOUTIQUE_STATIONS.filter(p=>p.kind==='fitting');
const key=(room:BoutiqueStation)=>occupancySlotKey({kind:'station',sceneId:BOUTIQUE_MAP_ID,id:room.id});
export type FittingRooms=ReturnType<typeof fittingRooms>;
export type RoomBooking=NonNullable<ReturnType<FittingRooms['book']>>;

/** A guest with a numbered ticket keeps that room. Walk-ins can use the next free bay. */
export function fittingRooms(scope:SceneScope, occupancy:OccupancyManager,
  door:(id:string,openness:number)=>void, light:(id:string,busy:boolean)=>void) {
  let serial=0;
  function book(requested:BoutiqueStation,actor:string,allowNearest:boolean) {
    if (!scope.active || requested.kind!=='fitting') return;
    const available=rooms.filter(room=>(allowNearest || requested.id===room.id) && occupancy.statusOf(key(room))==='free');
    const room=available.sort((a,b)=>Math.abs(a.x-requested.x)-Math.abs(b.x-requested.x))[0];
    if (!room) return;
    const slot=key(room);
    const token=--serial;
    if (!occupancy.reserve(slot,actor,token).ok) return;
    light(room.id,true);
    const release=scope.own(()=>{
      if (occupancy.holderOf(slot)?.token!==token) return;
      door(room.id,1);
      occupancy.release(slot,token);
      light(room.id,false);
    });
    return {
      room, inside:Object.keys(room.anchors)[0], release,
      occupy:()=>occupancy.holderOf(slot)?.token===token && occupancy.occupy(slot,actor,token),
      move:(closed:number)=>{if (occupancy.holderOf(slot)?.token===token) door(room.id,1-closed);},
    };
  }
  return {book};
}
