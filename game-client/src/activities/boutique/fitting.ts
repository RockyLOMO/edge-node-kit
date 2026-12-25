import { isPlayerGrantable } from '../../../../shared/actor/clothing';
import { BASKET_LIMIT, CLIPS, curtainClosed, type Clip } from '../../core/interaction/tryOn';
import { createContact, contactTransition } from '../../core/interaction/workbenchContact';
import { hasBothHandsFree, physicalOfSave, type EquipmentSlot } from '../../core/inventory/inventory';
import { makeId, Rng } from '../../core/rng';
import type { BoutiqueStation } from '../../core/scene/boutique/boutiqueMap';
import { boutiqueWindowLooks, WINDOW_LOOK_NAMES } from '../../core/scene/boutique/windowLooks';
import { ActorMotionController } from '../../core/scene/movement/actorMotion';
import { humanFootprintKindOf } from '../../core/scene/movement/footsteps';
import { ACTOR_JOG_SPEED, ACTOR_WALK_SPEED } from '../../core/scene/navigation/spatialAnchors';
import type { Expression, FacingDir, ItemDef, Pose } from '../../core/types';
import { renderCharacter4DirInner } from '../../renderers/actor/character';
import { renderPetSVG } from '../../renderers/actor/pets';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { h, mount, svgNode } from '../../ui/dom';
import { openOutfitPresetsModal } from '../../ui/actor/outfitPresets';
import { candyBtn, motionOn, openModal, showSuccessToast, toast } from '../../ui/feedback';
import { nearestWorkbenchTarget } from '../../ui/interaction/workbenchPointer';
import { ActorGaitRig } from '../../ui/scene/actor/actorGaitRig';
import { fittingBench } from './fittingBench';
import { fittingSteps } from './fittingSteps';
import { owns, type Shopping } from './shopping';

type FittingOptions =
  | { room:BoutiqueStation; move:(ratio:number)=>void; release:()=>void }
  | { item:ItemDef } | { window:true } | { shoes:true };
const directions:FacingDir[]=['down','right','up','left'];

export function openFitting(ctx:BoutiqueContext,shop:Shopping,options:FittingOptions) {
  const {game}=ctx;
  const {trial,basket}=shop;
  const room='room' in options?options:undefined;
  const window='window' in options;
  const ui=fittingBench(ctx,'fitting',window?'Today’s look':'Magic mirror',window?'今日穿搭':'试衣镜');
  const {left,right,center,bottom,close,label,motion,scope}=ui;
  const rng=new Rng(makeId('fitting'));
  const all=game.content.raw.items.items.filter(item=>!item.none && isPlayerGrantable(item) &&
    (item.price>0||owns(game,item)));
  let direction=0, expression:Expression='smile', pose:Pose='stand';
  let hugging=false;
  let cycle: 'walk'|'run'|'twirl'|undefined;
  let began=0, travel=0, selected:ItemDef|undefined;
  let rig:ActorGaitRig|undefined, controller=new ActorMotionController();
  let sort='any';
  const model=h('button',{class:'btq-reflection',type:'button','data-grab':'mirror','aria-label':'Mirror 试衣镜'});
  const mirror=h('div',{class:'btq-mirror'},model);
  const wardrobe=h('div',{class:'btq-minirail'});
  const props=h('div',{class:'btq-clips'});
  const lookbook=boutiqueWindowLooks(game.s,game.content);
  const pet=game.content.petDef(game.s.pet.kind);
  const footKind=()=>humanFootprintKindOf(trial.look.outfit,game.content);
  let gaitFeet=footKind();
  if (room) scope.own(()=>{room.move(0);room.release();});
  scope.own(ctx.runtime.onTick(dt=>{
    if (!cycle || !rig) return;
    const elapsed=ui.clock-began;
    if (elapsed>1100 || !motionOn()) {
      cycle=undefined; rig.apply(null,directions[direction]);return;
    }
    if (cycle==='twirl') {
      const turn=Math.floor(elapsed/245)%4;
      if (turn!==direction) setFacing(turn);
      return;
    }
    travel+=dt*(cycle==='walk'?ACTOR_WALK_SPEED:ACTOR_JOG_SPEED)/1000;
    controller.advance({key:'fitting',kind:gaitFeet,moving:true,visible:true,surface:'indoor_tile',
      gait:cycle,x:travel,y:0},ui.clock);
    rig.apply(controller.state,directions[direction]);
  }));
  function setFacing(index:number) {
    direction=(index+4)%4;
    if (direction && hugging) {hugging=false;paint();return;}
    const svg=model.querySelector('svg');
    svg?.setAttribute('data-facing',directions[direction]);
    svg?.querySelector('.char-flip')?.setAttribute('transform',direction===3?'translate(320 0) scale(-1 1)':'translate(0 0)');
  }
  function paint() {
    const look=trial.look;
    const art=renderCharacter4DirInner(look,game.content,{pose,expression,equippedBags:shop.previewEquipment(),
      ...(hugging?{gesture:'hug_teddy' as const,heldPet:{...game.s.pet,accessory:trial.petAccessory??game.s.pet.accessory}}:{})});
    const svg=svgNode(`<svg viewBox="0 0 320 400" class="character-svg room-character">
      <g class="char-flip"><g class="char-anim"><g data-actor-scale=".33">${art}</g></g></g></svg>`);
    mount(model,svg);
    rig=new ActorGaitRig(svg);
    controller=new ActorMotionController();
    gaitFeet=footKind();
    setFacing(direction);
    const missing=trial.missing;
    if (missing.length) model.append(h('span',{class:'btq-paper-tag','data-boutique-unpaid':missing.length},
      label(`Try on · ${missing.length}`,'试穿小吊牌')));
    if (pet && !room && !hugging) model.append(h('span',{class:'btq-pet'},
      svgNode(renderPetSVG(game.s.pet.kind,pet,{accessory:trial.petAccessory,color:game.s.pet.color,happy:true,size:112}))));
  }
  function animate(kind:'walk'|'run'|'twirl'|'wave'|'wink'|'pet') {
    cycle=undefined; direction=0;
    const {grips}=trial.snapshot;
    hugging=kind==='pet' && hasBothHandsFree(physicalOfSave(game.s)) && !grips.left_hand && !grips.right_hand;
    pose=kind==='wave'?'wave':kind==='pet'&&!hugging?'sit':'stand';
    expression=kind==='wink'?'wink':'happy';
    paint();
    if (kind==='walk'||kind==='run'||kind==='twirl') {
      began=ui.clock;travel=0;cycle=kind;
      if (!motionOn()) {setFacing(kind==='twirl'?2:1);cycle=undefined;}
    } else motion.serve(model);
    game.speakActionSpeech(kind==='twirl'?'boutique-actions-turn-2':'boutique-actions-pose-1');
  }
  function start(item:ItemDef) {
    selected=item;cycle=undefined;
    const apply=(slot?:EquipmentSlot)=>{
      if (!ui.active()) return;
      const failure=trial.try(item,slot);
      if (failure) {
        toast(failure==='occupied'?'Your hands are full · 先腾出手或背部位置':
          failure==='stale'?'Your bag changed. Try again. · 随身物品变了，再试试':'Check this fit · 试试别的位置','gentle');
      } else {
        game.audio.sparkle();
        game.speakActionSpeech(item.slot==='shoes'?'boutique-actions-shoe-1':item.slot==='bag'?'boutique-actions-bag-1':'boutique-actions-try-1');
      }
      direction=slot==='back'?2:0; pose='stand'; expression='happy';
      draw();motion.serve(model);ctx.refresh();
    };
    fittingSteps(ui,item,apply,draw,line=>game.speakEn(line));
  }
  function randomize() {
    const entries=all.filter(item=>sort==='any'||item.outfitTags?.includes(sort));
    for (const slot of ['dress','shoes','crown'] as const) {
      const choices=entries.filter(item=>item.slot===slot);
      if (choices.length) trial.try(rng.pick(choices));
    }
    selected=undefined;draw();motion.flip(model);
  }
  function saveClip(clip:Clip,overwrite=false) {
    if (overwrite&&trial.saved(clip)) {
      openModal({titleContent:label(`Replace ${clip}?`,'替换这张试穿照？'),content:label('Your other looks stay safe.','其他搭配会保留。'),
        actions:[{label:label('Keep','保留')},{label:label('Replace','替换'),variant:'pink',
          onClick:()=>{if (ui.active()) {trial.save(clip,true);draw();}}}]});return;
    }
    if (trial.saved(clip)) {trial.restore(clip);selected=undefined;}
    else trial.save(clip);
    draw();
  }
  async function wear() {
    const outfit=trial.wearOwned(game.s.profile.outfit,shop.owned);
    const ok=await game.do({type:'setOutfit',subject:'self',outfit});
    if (!ui.active()||!ok) return;
    const acc=trial.petAccessory;
    if (acc && acc!==game.s.pet.accessory && shop.owned.has(acc)) await game.do({type:'petAccessory',itemId:acc});
    if (ui.active()) {ctx.refresh();showSuccessToast('Dressed · 换好已拥有的服饰啦！');}
  }
  function display() {
    if (trial.missing.length) {toast('Only your own clothes · 请先购买带吊牌的衣物','gentle');return;}
    const outfit=trial.wearOwned(game.s.profile.outfit,shop.owned);
    if (!window) {
      openOutfitPresetsModal(game,{getOutfit:()=>trial.wearOwned(game.s.profile.outfit,shop.owned),
        applyOutfit:chosen=>{
          if (!ui.active()) return;
          trial.replace({appearance:game.s.profile.appearance,outfit:chosen});
          selected=undefined;draw();
        }});
      return;
    }
    openModal({titleContent:label('My window','我的橱窗'),content:label('Save in which spot?','放在哪个橱窗里？'),
      actions:WINDOW_LOOK_NAMES.map((name,i)=>({label:label(name,'橱窗 '+CLIPS[i]),variant:'cream' as const,
        onClick:async()=>{
          if (!ui.active()) return;
          const old=game.s.inventory.presets.find(p=>p.name===name);
          const ok=await game.do({type:'savePreset',name,outfit,presetId:old?.id});
          if (ok&&ui.active()) {ctx.refresh();lookbook[i]=trial.look;showSuccessToast('In the window · 已放进橱窗');draw();}
        }}))});
  }
  function draw() {
    if (!ui.active()) return;
    cycle=undefined;hugging=false;
    const rail=trial.rail;
    const fallback=window?[]:'shoes' in options ? all.filter(item=>item.slot==='shoes').slice(0,6)
      : all.filter(item=>item.slot==='dress').slice(0,6);
    const list=rail.length?rail:fallback;
    const clips=CLIPS.map(clip=>h('button',{type:'button','data-grab':'clip:'+clip,'aria-pressed':String(trial.saved(clip))},
      clip,h('small',null,trial.saved(clip)?'↩':'＋')));
    mount(wardrobe,...list.map(item=>h('button',{type:'button','data-grab':'sample:'+item.id,
      'data-boutique-sample':item.id,'aria-pressed':String(selected?.id===item.id),'aria-label':item.en+' '+item.zh},
      svgNode(renderItemIconSVG(item,76)),h('span',null,item.en))));
    if (window) mount(wardrobe,...lookbook.map((look,i)=>candyBtn(label(WINDOW_LOOK_NAMES[i],'橱窗 '+CLIPS[i]),'cream',
      ()=>{trial.replace(look);selected=undefined;draw();})));
    const petOptions=all.filter(item=>item.slot==='petAcc');
    mount(left,label(window?'Window':'Clothes rail',window?'模特':'试衣架'),wardrobe,
      ...(petOptions.length&&!room?[candyBtn(label('Pet style','宠物配饰'),'cream',()=>{
        const index=petOptions.findIndex(item=>item.id===trial.petAccessory);
        start(petOptions[(index+1)%petOptions.length]);
      })]:[]),
      ...(selected && rail.some(i=>i.id===selected!.id)?[candyBtn(label('Return','放回'),'cream',()=>{
        trial.returnSample(selected!.id);selected=undefined;ctx.refresh();draw();
      })]:[]));
    mount(center,mirror);
    mount(props,...clips);
    paint();
    const missing=trial.missing.filter(item=>!basket.has(item.id));
    mount(right,label('Look clips','照片夹'),props,
      candyBtn(window?label('Display look','摆进橱窗'):label('Save look','保存常用搭配'),'cream',display,{'data-boutique-save':''}),
      candyBtn(label('Wear mine','穿已拥有的'),'mint',()=>void wear(),{'data-boutique-wear':''}),
      candyBtn(label('Surprise me','随机搭配'),'cream',randomize,{'data-boutique-random':''}),
      candyBtn(label(sort==='any'?'All styles':sort,'切换风格'),'cream',()=>{
        const tags=['any',...new Set(all.flatMap(item=>item.outfitTags??[]))];
        sort=tags[(tags.indexOf(sort)+1)%tags.length];randomize();
      }),
      candyBtn(label('Reset','恢复原搭配'),'cream',()=>{selected=undefined;trial.reset();draw();}),
      ...(missing.length?[candyBtn(label(`Bag +${missing.length}`,'缺件加入购物袋'),'gold',()=>{
        if (basket.size+missing.length>BASKET_LIMIT) {toast('Make room first · 购物袋位置不够','gentle');return;}
        for (const item of missing) basket.add(item);
        ctx.refresh();draw();showSuccessToast('In your bag · 已加入购物袋');
      },{'data-boutique-bag-look':''})]:[]));
    mount(bottom,candyBtn(label('Turn','转身'),'cream',()=>setFacing(direction+1)),
      ...([['walk','Walk','走一走'],['run','Run','跑一跑'],['twirl','Twirl','转圈'],['wave','Wave','挥手'],['wink','Wink','眨眼']] as const)
        .map(([id,en,zh])=>candyBtn(label(en,zh),'cream',()=>animate(id),{'data-boutique-pose':id})),
      ...(!room&&pet?[candyBtn(label('Together','和宠物一起'),'cream',()=>animate('pet'),{'data-boutique-pose':'pet'})]:[]),
      candyBtn(label(room?'Open curtain':'Done',room?'拉开帘子':'完成'),'pink',close));
    ui.onHold(source=>saveClip(source.slice(5) as Clip,true));
    ui.onSample(s=>{
      if (s.phase==='move'&&s.source.startsWith('sample:')&&!ui.prop.childElementCount) {
        const item=game.content.item(s.source.slice(7));
        if (item) ui.prop.append(svgNode(renderItemIconSVG(item,80)));
      }
      if (s.phase!=='tap'&&s.phase!=='up') return;
      if (s.source==='mirror') {
        const dx=s.point.x-s.origin.x;
        if (s.phase==='tap' || Math.abs(dx)>=48) setFacing(direction+(dx<0?-1:1));
      } else if (s.source.startsWith('clip:')) saveClip(s.source.slice(5) as Clip);
      else if (s.source.startsWith('sample:')) {
        const item=game.content.item(s.source.slice(7));
        if (item && (s.phase==='tap'||nearestWorkbenchTarget(s.point,[{id:'mirror',x:590,y:400,width:420,height:520}]))) start(item);
      }
    });
  }
  if (room) {
    const pleats=h('div',{class:'btq-pleats'});
    const handle=h('button',{type:'button',class:'btq-curtain','data-grab':'curtain'},pleats,
      label('Pull the pink curtain →','向右拉上粉色帷幕'));
    mount(center,handle);
    mount(bottom,label('Pull across or tap to close.','拉动或者点一下帘子，就能试衣服了。'));
    let contact=createContact(0);
    ui.onSample(s=>{
      if (s.source!=='curtain') return;
      contact=contactTransition(contact,{type:s.phase,at:s.at,...s.point},(state,input)=>
        input.type==='tap'?1:input.type==='down'?0:Math.max(0,Math.min(1,(input.x-state.origin.x)/420)));
      const done=s.phase==='tap'||s.phase==='up';
      const ratio=done&&!curtainClosed(contact.data)?0:contact.data;
      pleats.style.width=`${15+ratio*85}%`; room.move(ratio);
      if (!done || !curtainClosed(ratio)) return;
      room.move(1);game.speakActionSpeech('boutique-actions-curtain-1');draw();motion.transition(mirror);
    });
  } else if ('item' in options) start(options.item);
  else draw();
}
