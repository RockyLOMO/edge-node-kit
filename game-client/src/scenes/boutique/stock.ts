import { BOUTIQUE_ANCHORS, BOUTIQUE_BY_ID, BOUTIQUE_MAP_ID, buildBoutiqueEntityNav } from '../../core/scene/boutique/boutiqueMap';
import { createActorMotion, stepActorMotion } from '../../core/scene/movement/actorMovement';
import { circleFootprint } from '../../core/scene/navigation/collision';
import { ACTOR_JOG_SPEED } from '../../core/scene/navigation/spatialAnchors';
import type { SceneRuntime } from '../../ui/scene/sceneRuntime';
import type { SceneRenderer } from '../../ui/scene/rendering/sceneRenderer';
import type { SceneScope } from '../../ui/scope';

/** The trolley's solid and artwork move together. The detachable parking bay becomes a legal stand after commit. */
export function stockRail(runtime:SceneRuntime,renderer:SceneRenderer,scope:SceneScope,rebuild:()=>void) {
  const base=BOUTIQUE_BY_ID.get('cart')!;
  const id=BOUTIQUE_MAP_ID+':'+base.id;
  const home={x:base.x+base.w/2,y:base.y+base.h/2};
  const yard=BOUTIQUE_ANCHORS.stockCart;
  const corner={ x:home.x, y:yard.y };
  const grid=buildBoutiqueEntityNav(runtime.geometry.registry).inflated;
  const motion=createActorMotion(home,'up');
  const collision={registry:runtime.geometry.registry,mapId:BOUTIQUE_MAP_ID,footprint:circleFootprint(base.w/2),
    ignoreInstanceIds:new Set([id])};
  let outside=false;
  let pending:((success:boolean)=>void)|undefined;
  let arrived:boolean|undefined;
  scope.own(()=>pending?.(false));
  scope.own(runtime.onTick(dt=>{
    if (!pending || arrived!==undefined) return;
    const step=stepActorMotion(motion,dt,{speed:ACTOR_JOG_SPEED,grid,collision,allowNearArrival:false});
    const x=motion.x-base.w/2,y=motion.y-base.h/2;
    runtime.geometry.updateEntity(id,{transform:{x,y}});
    renderer.update(id,{x,y,sortY:y+base.h});
    if (step.arrived||step.replanNeeded) arrived=step.arrived;
  }));
  scope.own(runtime.onCommit(()=>{
    if (!pending || arrived===undefined) return;
    rebuild();
    if (arrived) outside=!outside;
    const settle=pending; pending=undefined;
    settle(arrived); arrived=undefined;
  }));
  return {
    get outside(){return outside;},
    move(out:boolean):Promise<boolean> {
      if (pending || !scope.active) return Promise.resolve(false);
      if (out===outside) return Promise.resolve(true);
      motion.path=[corner,out?yard:home];
      return new Promise(resolve=>{pending=resolve;});
    },
  };
}
