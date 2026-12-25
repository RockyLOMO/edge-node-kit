import { describe,expect,it } from 'vitest';
import { freshSave,loadContent } from '../../helpers';
import { BOUTIQUE_ANCHORS,BOUTIQUE_STATIONS,BOUTIQUE_PARTITIONS,BOUTIQUE_MANIFEST,BOUTIQUE_BOUNDS,buildBoutiqueEntityNav } from '../../../src/core/scene/boutique/boutiqueMap';
import { boutiqueWindowLooks,WINDOW_LOOK_NAMES } from '../../../src/core/scene/boutique/windowLooks';
import { boutiqueRoomSvg,boutiqueStationSvg,fittingLimbSvg,sampleHangerSvg,wrappedGiftSvg } from '../../../src/renderers/boutique/boutiqueScene';
import { rackOf } from '../../../src/core/interaction/tryOn';
import { WORLD_LAYER_ORDER } from '../../../src/ui/scene/rendering/sceneRenderer';
import { stockRail } from '../../../src/scenes/boutique/stock';
import { SceneScope } from '../../../src/ui/scope';
import { humanActorArtKey, humanActorInnerMarkup, petActorArtKey, updatePetArt } from '../../../src/ui/scene/actor/worldActorNode';
import { SceneRuntime } from '../../../src/ui/scene/sceneRuntime';
import { SceneRenderer } from '../../../src/ui/scene/rendering/sceneRenderer';
import { DynamicDoorController } from '../../../src/core/scene/interaction/dynamicDoors';

const content=loadContent();
const save=freshSave(content);
describe('Indoor shop cutaways and shared windows',()=>{
  it('updates a four-direction companion in place and restores its real accessory after a preview',()=>{
    const real={kind:'cat' as const,accessory:'petacc_bow',color:'#eec77e'};
    const sample={...real,accessory:'petacc_hat'};
    const writes:string[]=[];
    let key=petActorArtKey(real);
    const renderer:Pick<SceneRenderer,'updateAppearance'>={
      updateAppearance(id,next,render) {
        expect(id).toBe('pet');
        if (key===next) return;
        key=next;writes.push(render());
      },
    };
    updatePetArt(renderer,'pet',content,real);
    updatePetArt(renderer,'pet',content,sample);
    updatePetArt(renderer,'pet',content,sample);
    updatePetArt(renderer,'pet',content,real);
    expect(writes).toHaveLength(2);
    expect(key).toBe(petActorArtKey(real));
    expect(writes[0]).toContain('M32 26 C32 12');
    expect(writes[1]).toContain('M33 24 C24 18');
  });
  it('renders a single physical shoe per side and uses the catalog artwork on the hanger',()=>{
    const shoe=content.item('shoes_pink')!;
    for (const side of ['left','right'] as const) {
      const bare=fittingLimbSvg(save.profile,content,shoe,side,'before');
      expect(bare).toContain('data-foot="'+side+'"');
      expect(bare).not.toContain('data-shoe=');
      const worn=fittingLimbSvg(save.profile,content,shoe,side,'after');
      expect(worn.match(/data-shoe="shoes_pink"/g)).toHaveLength(1);
      expect(worn).not.toMatch(/NaN|undefined/);
    }
    expect(sampleHangerSvg(shoe)).toContain('svg');
    expect(wrappedGiftSvg()).toContain('data-wrap-tag');
  });
  it('keys the hanger by its actual hand, retaining the physical grip on the other side',()=>{
    const prop={look:save.profile,handItems:{right:'dress_purple'},equippedBags:{leftHandheldId:'wand_star'}};
    const markup=humanActorInnerMarkup(content,prop);
    expect(markup).toContain('data-slot-item="dress_purple"');
    expect(markup).toContain('wand_star');
    const blocked={...prop,handItems:{left:'dress_purple'}};
    expect(humanActorArtKey(prop)).not.toBe(humanActorArtKey(blocked));
    expect(humanActorInnerMarkup(content,blocked)).not.toContain('data-slot-item="dress_purple"');
  });
  it('mounts a single depth pipeline and distinct, scoped assets for all the physical stations',()=>{
    const backdrop=boutiqueRoomSvg();
    const looks=boutiqueWindowLooks(save,content);
    let markup=backdrop;
    expect(Array.from(backdrop.matchAll(/data-layer="([^"]+)"/g),match=>match[1])).toEqual(WORLD_LAYER_ORDER);
    for (const p of BOUTIQUE_STATIONS) {
      const items=content.raw.items.items.filter(item=>rackOf(item)===(p.kind==='gown'?'gowns':p.id));
      const body=boutiqueStationSvg(p,items,content,looks);
      expect(body,p.id).toContain('<');
      markup+=body;
      if (p.kind==='fitting') markup+=boutiqueStationSvg(p,[],content,looks,true);
    }
    expect(markup).not.toMatch(/NaN|undefined|\[object Object\]/);
    const ids=Array.from(markup.matchAll(/\sid="([^"]+)"/g),m=>m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(markup).toContain('data-boutique-spotlight');
    expect(markup.match(/data-sliding-door="/g)).toHaveLength(5);
  });
  it('resolves all three mannequin slots from the same saved outfits and never borrows the real hands',()=>{
    const s=freshSave(content);
    const before=boutiqueWindowLooks(s,content);
    expect(before).toHaveLength(3);
    const choices=before.map(look=>content.item(look.outfit.dress)!);
    expect(new Set(choices.map(item=>item.color)).size).toBe(3);
    expect(new Set(choices.map(item=>item.garmentKind)).size).toBe(3);
    const outfit={...s.profile.outfit,bag:'bag_ribbon',wand:'wand_star'};
    s.inventory.presets.push({id:'own',name:WINDOW_LOOK_NAMES[1],outfit});
    const after=boutiqueWindowLooks(s,content);
    expect(after[0]).toEqual(before[0]);expect(after[2]).toEqual(before[2]);
    expect(after[1].outfit).toEqual({...outfit,bag:'bag_none',wand:'wand_none'});
    expect(outfit.bag).toBe('bag_ribbon');
  });
  it('rolls the rail through the door, vacates the box stand and puts it back on the same solids',async()=>{
    const scope=new SceneScope();
    const runtime=new SceneRuntime({sceneId:'boutique',sessionId:'rail',scope,cameraBounds:BOUTIQUE_BOUNDS});
    const renderer=new SceneRenderer();
    for (const def of BOUTIQUE_MANIFEST.defs) runtime.geometry.registerDefinition(def);
    runtime.geometry.registerEntities(BOUTIQUE_MANIFEST.instances);
    const registry=runtime.geometry.registry;
    const door=new DynamicDoorController(BOUTIQUE_PARTITIONS,registry);door.setOpenness('stock',1);
    const blocked=()=>buildBoutiqueEntityNav(registry).isInflatedBlocked(BOUTIQUE_ANCHORS.stockPick);
    expect(blocked()).toBe(true);
    let tick:(dt:number)=>void=()=>undefined;
    let commit:()=>void=()=>undefined;
    const runtimePort=Object.assign(runtime,{
      onTick:(fn:typeof tick)=>{tick=fn;return ()=>{};},onCommit:(fn:typeof commit)=>{commit=fn;return ()=>{};},
    });
    const rail=stockRail(runtimePort,renderer,scope,()=>undefined);
    try {
      for (const outward of [true,false]) {
        const moved=rail.move(outward);
        for(let n=0;n<150;n++){tick(20);commit();}
        expect(rail.outside,JSON.stringify(runtime.geometry.entityOf('boutique:cart')?.transform)).toBe(outward);
        expect(await moved).toBe(true);
        expect(blocked()).toBe(!outward);
      }
    } finally {scope.dispose();door.dispose();runtime.dispose();renderer.dispose();}
  });
});
