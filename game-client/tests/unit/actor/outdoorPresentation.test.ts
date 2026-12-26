import { describe,expect,it } from 'vitest';
import { isFreeToUse } from '../../../../shared/actor/clothing';
import { loadContent } from '../../helpers';
import { ALL_HUMAN_BODY_PROFILES,residentLook } from '../../../src/core/actor/humanLooks';
import { outdoorWeather,residentOutdoors } from '../../../src/core/scene/actor/outdoorPresentation';
import type { NpcPlacement } from '../../../src/core/scene/actor/npcRuntime';
import { TOWN_ACTIVITY_ANCHORS,townProps } from '../../../src/core/scene/town/townProps';
import { renderTownPropInner } from '../../../src/renderers/town/townProps';
import { resolveLimbPose } from '../../../src/renderers/actor/limbs';
import { renderCharacterSVG } from '../../../src/renderers/actor/character';
import { humanActorArtKey,outdoorActorArt,type HumanActorArt } from '../../../src/ui/scene/actor/worldActorNode';

const content=loadContent();
const anchor=TOWN_ACTIVITY_ANCHORS.find(a=>a.id==='t_garden_view')!;
const at={mapId:'town',anchorId:anchor.id,x:anchor.x,y:anchor.y};
const visit:NpcPlacement={
  kind:'act',mapId:at.mapId,x:at.x,y:at.y,facing:'up',activity:'garden_care',alpha:1,entryId:'garden1',legIndex:0,
  leg:{kind:'act',mapId:at.mapId,at,activity:'garden_care',facing:'up',start:27000,end:32400,entryId:'garden1'},
};
const lily=residentLook(content,'lily')!;
const original:HumanActorArt={look:lily.look,bodyProfile:lily.bodyProfile};
const art=(state:ReturnType<typeof residentOutdoors>)=>outdoorActorArt(original,state);

describe('Shared outdoor appearance and hand contacts',()=>{
  it('responds to real heat in daytime only, precipitation and the return to dry weather',()=>{
    const warm={effective:{phenomenon:'clear',intensity:0},effectiveTemperatureC:32} as const;
    expect(outdoorWeather(warm,10*60)).toBe('sun');
    expect(outdoorWeather(warm,19*60)).toBeUndefined();
    expect(outdoorWeather({...warm,effectiveTemperatureC:null},12*60)).toBeUndefined();
    expect(outdoorWeather({...warm,effectiveTemperatureC:24},12*60)).toBeUndefined();
    for(const phenomenon of ['rain','sleet','snow'] as const) {
      expect(outdoorWeather({...warm,effective:{phenomenon,intensity:2}},20*60)).toBe(phenomenon==='snow'?'snow':'rain');
    }
    const base=structuredClone(lily);
    for(const id of content.npcs.keys()) for(const weather of ['sun','rain','snow'] as const) {
      const style=residentOutdoors(id,visit,weather,false,false)!;
      const jacket=content.item(style.outerwear!)!;
      expect(jacket.slot).toBe('outerwear');
      expect(isFreeToUse(jacket)).toBe(true);
      const model=art(style);
      expect(model.look?.outfit?.outerwear).toBe(jacket.id);
      expect(model.look?.outfit?.hairStyle).toBe(lily.look.outfit.hairStyle);
      expect(model.look?.appearance).toEqual(lily.look.appearance);
      expect(humanActorArtKey(model)).toBe(humanActorArtKey(art(residentOutdoors(id,{...visit,x:visit.x+2},weather,false,false))));
    }
    expect(art(residentOutdoors('lily',visit,undefined,false,false))).toBe(original);
    expect(lily).toEqual(base);
  });

  it('folds away the projected umbrella under a roof and never displaces a real item, job or seat',()=>{
    const rain=residentOutdoors('lily',visit,'rain',false,true)!;
    const umbrella=art(rain);
    expect(umbrella.equippedBags?.rightHandheldId).toBe('umbrella_basic');
    expect(umbrella.gesture).toBeUndefined();
    const under=art(residentOutdoors('lily',visit,'rain',true,true));
    expect(under.equippedBags).toBeUndefined();
    expect(under.look).toEqual(umbrella.look);
    expect(humanActorArtKey(under)).not.toBe(humanActorArtKey(umbrella));
    for(const override of [{seated:true},{prop:'cart'},{uniform:'bus_driver'},{cargoSkus:['apple']}] as const) {
      const input:HumanActorArt={...original,...override};
      expect(outdoorActorArt(input,rain)).toBe(input);
    }
    const loaded={...original,equippedBags:{leftHandheldId:'wand_star',rightHandheldId:'umbrella_folded'}};
    expect(outdoorActorArt(loaded,rain).equippedBags).toBe(loaded.equippedBags);
    expect(outdoorActorArt(loaded,{watering:true})).toBe(loaded);
    expect(outdoorActorArt({...original,handItems:{left:'sample'}},rain).equippedBags).toBeUndefined();
    expect(outdoorActorArt({...original,gesture:'point'},rain).gesture).toBe('point');
    const backBag={instanceId:'bag_1',defId:'carry.backpack.basic' as const,skinId:'bag_unicorn_backpack'};
    const handBag={instanceId:'bag_2',defId:'carry.handbag.small' as const,skinId:'bag_butterfly'};
    const wearingBackpack:HumanActorArt={
      ...original,
      look:{...original.look,outfit:{...original.look!.outfit!,bag:'bag_unicorn_backpack'}},
      equippedBags:{backBag,leftHandBag:null,rightHandBag:null,leftHandheldId:null,rightHandheldId:null},
    };
    const backpackWater=outdoorActorArt(wearingBackpack,{watering:true});
    expect(backpackWater.gesture).toBe('water');
    expect(backpackWater.directionalGesture).toBe(true);
    expect(backpackWater.equippedBags).toBe(wearingBackpack.equippedBags);
    const backpackRain=outdoorActorArt(wearingBackpack,rain);
    expect(backpackRain.equippedBags).toMatchObject({backBag,rightHandheldId:'umbrella_basic'});
    for (const busyHand of [{leftHandBag:handBag},{rightHandBag:handBag}] as const) {
      const held:HumanActorArt={...wearingBackpack,equippedBags:{...wearingBackpack.equippedBags,...busyHand}};
      expect(outdoorActorArt(held,{watering:true}).gesture).toBeUndefined();
      expect(outdoorActorArt(held,rain).equippedBags?.rightHandheldId).toBeNull();
    }
    for (const state of [{entryId:'lease'},{activity:'work'},{kind:'fade'},{kind:'offstage'}] as const) {
      expect(residentOutdoors('lily',{...visit,...state},'rain',false,false)).toBeUndefined();
    }
  });

  it('uses the exact hand projection for the spout pivot and the existing umbrella for all body profiles and views',()=>{
    const can=art(residentOutdoors('lily',visit,undefined,false,true));
    expect(can.gesture).toBe('water');
    expect(can.directionalGesture).toBe(true);
    const rain=art(residentOutdoors('lily',visit,'rain',false,false));
    for(const bodyProfile of ALL_HUMAN_BODY_PROFILES) for (const facing of ['left','right','up','down'] as const) {
      const svg=renderCharacterSVG(can.look,content,{bodyProfile,facing,gesture:can.gesture});
      const palm=resolveLimbPose({facing,pose:'stand',gesture:'water',bodyProfile,bodyType:lily.look.appearance.bodyType??'girl'}).hands.right.palm;
      const pos=svg.match(/data-gesture-prop="watering_can" data-hand-side="right" transform="translate\(([-\d.]+) ([-\d.]+)\)/);
      expect(pos).not.toBeNull();
      expect(Number(pos![1])).toBeCloseTo(palm.x,3);
      expect(Number(pos![2])).toBeCloseTo(palm.y,3);
      expect(svg.match(/data-spout=/g)).toHaveLength(1);
      expect(svg.match(/class="layer-hand"/g)).toHaveLength(2);
      const shelter=renderCharacterSVG(rain.look,content,{bodyProfile,facing,equippedBags:rain.equippedBags});
      expect(shelter.match(/data-handheld-id="umbrella_basic"/g)).toHaveLength(1);
      expect(shelter.match(/class="layer-hand"/g)).toHaveLength(2);
    }
    expect(art(residentOutdoors('lily',{...visit,kind:'walk'},undefined,false,true)).gesture).toBeUndefined();
    expect(art(residentOutdoors('lily',visit,'snow',false,true)).gesture).toBeUndefined();
  });

  it('provides a separate per-instance stem contact on the registered garden bed and each flower box',()=>{
    const props=townProps();
    expect(props.byId(anchor.owner!)?.kind).toBe('town.flowerbed.long');
    for (const kind of ['town.flowerbed.round','town.flowerbed.long','town.planter'] as const) {
      const markup=renderTownPropInner(props.byKind(kind)[0]);
      expect(markup.match(/data-flower-stems=/g)).toHaveLength(1);
      expect(markup).toMatch(/data-soil-y="-?\d+"/);
    }
  });
});
