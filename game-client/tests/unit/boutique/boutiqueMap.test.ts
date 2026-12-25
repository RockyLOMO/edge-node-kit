import { describe, expect, it } from 'vitest';
import { BOUTIQUE_ANCHORS, BOUTIQUE_ARRIVAL, BOUTIQUE_MAP_ID, BOUTIQUE_PARTITIONS, BOUTIQUE_PORTAL,
  BOUTIQUE_STATIONS, BOUTIQUE_ZONES, buildBoutiqueEntityNav, buildBoutiqueEntityRegistry } from '../../../src/core/scene/boutique/boutiqueMap';
import { auditPortalGraph, findPairedPortal } from '../../../src/core/scene/mapRegistry';
import { DynamicDoorController } from '../../../src/core/scene/interaction/dynamicDoors';
import { NPC_FOOTPRINT, PET_FOOTPRINT, PLAYER_FOOTPRINT } from '../../../src/core/scene/movement/actorFootprints';
import { OccupancyManager } from '../../../src/core/scene/navigation/spatialAnchors';
import { PlayerWalker } from '../../../src/core/scene/movement/actorMovement';
import { BOUTIQUE_STAFF } from '../../../src/core/scene/actor/npcSchedules';
import { fittingRooms } from '../../../src/scenes/boutique/rooms';
import { SceneScope } from '../../../src/ui/scope';

describe('Fashion House floor plan', () => {
  it('pairs the same door on the square with the registered stand and threshold', () => {
    const outside = findPairedPortal('town', BOUTIQUE_PORTAL.targetPortalId)!;
    const inside = findPairedPortal(BOUTIQUE_MAP_ID, outside.targetPortalId)!;
    expect(inside.targetPortalId).toBe(outside.id);
    expect(inside.arrival).toEqual(BOUTIQUE_ARRIVAL);
    expect(inside.threshold).toEqual(BOUTIQUE_PORTAL.thresholdAnchor);
    expect(auditPortalGraph().errors).toEqual([]);
  });
  it('offers a two-way 6 × 2 navigation graph without wrapping', () => {
    expect(BOUTIQUE_ZONES).toHaveLength(12);
    for (const z of BOUTIQUE_ZONES) for (const id of Object.values(z.neighbors!)) {
      if (!id) continue;
      const to = BOUTIQUE_ZONES.find(zone => zone.id === id)!;
      expect(Object.values(to.neighbors!)).toContain(z.id);
      expect(Math.abs(to.centerX - z.centerX) / 500 + Math.abs(to.centerY! - z.centerY!) / 460).toBe(1);
    }
  });
  for (const fp of [PLAYER_FOOTPRINT, PET_FOOTPRINT, NPC_FOOTPRINT]) {
    it('reaches every public stand around the real fixtures and returns for ' + fp.layer, () => {
      const registry = buildBoutiqueEntityRegistry();
      const nav = buildBoutiqueEntityNav(registry,fp);
      for (const [key,pt] of Object.entries(BOUTIQUE_ANCHORS)) {
        if (key.endsWith('Seat') || ['portal','stockPick','chest'].includes(key)) continue;
        expect(nav.isInflatedBlocked(pt),key).toBe(false);
        for (const [start,stop] of [[BOUTIQUE_ARRIVAL.point,pt],[pt,BOUTIQUE_ARRIVAL.point]]) {
          expect(['path','reached'],key).toContain(nav.planPath(start,stop).status);
        }
      }
    });
  }
  it('keeps the front of all four worktables clear when the tailor is at the fabric station',()=>{
    const registry=buildBoutiqueEntityRegistry();
    const mapId=BOUTIQUE_MAP_ID;
    for (const {id,post} of Object.values(BOUTIQUE_STAFF)) {
      const pos=BOUTIQUE_ANCHORS[post.slice(3)];
      expect(pos,id).toBeDefined();
      registry.upsertActor({id,mapId,footprint:NPC_FOOTPRINT,pos});
    }
    const grid=buildBoutiqueEntityNav(registry).inflated;
    const walker=new PlayerWalker(BOUTIQUE_ARRIVAL.point,{grid});
    walker.setCollisionContext({registry,mapId,footprint:PLAYER_FOOTPRINT,actorId:'player'});
    for (const id of ['fabric','sew','decorate','iron','decorate','sew','fabric','checkout']) {
      const target=BOUTIQUE_ANCHORS[id];
      let arrived=false;
      walker.walkToPoint(target,target.x,()=>{arrived=true;});
      for (let i=0;!arrived&&i<1500;i++) walker.tick(20);
      expect(arrived,id).toBe(true);
    }
    walker.setCollisionContext(undefined);
  });
  it('locks each changing room separately and releases a cancelled reservation', () => {
    const registry = buildBoutiqueEntityRegistry();
    const doors = new DynamicDoorController(BOUTIQUE_PARTITIONS,registry);
    const occupancy = new OccupancyManager();
    const rooms = BOUTIQUE_STATIONS.filter(p => p.kind === 'fitting');
    expect(rooms).toHaveLength(3);
    const scope=new SceneScope();
    const busy=new Set<string>();
    const service=fittingRooms(scope,occupancy,(id,n)=>doors.setOpenness(id,n),
      (id,occupied)=>occupied?busy.add(id):busy.delete(id));
    const bookings=rooms.map((p,i)=>{
      const room=service.book(p,'customer'+i,false)!;
      expect(room.occupy()).toBe(true);
      room.move(1);
      return room;
    });
    expect(busy.size).toBe(3);
    expect(rooms.every(p=>!service.book(p,'player',true) && !doors.isPassable(p.id))).toBe(true);
    bookings[1].release();
    expect(service.book(rooms[0],'guest',false)).toBeUndefined();
    const next=service.book(rooms[0],'player',true)!;
    expect(next.room.id).toBe('fitting2');
    expect(doors.isPassable('fitting2')).toBe(true);
    expect(bookings[1].occupy()).toBe(false);
    scope.dispose();
    expect(occupancy.count()).toBe(0);
    expect(busy.size).toBe(0);
    expect(doors.isPassable('fitting2')).toBe(true);
    doors.dispose();
  });
});
