import { isPlayerGrantable } from '../../../../shared/actor/clothing';
import { BASKET_LIMIT, CLIPS, curtainClosed, type Clip } from '../../core/interaction/tryOn';
import { createContact, contactTransition } from '../../core/interaction/workbenchContact';
import { hasBothHandsFree, physicalOfSave, type EquipmentSlot } from '../../core/inventory/inventory';
import { makeId, Rng } from '../../core/rng';
import type { BoutiqueStation } from '../../core/scene/boutique/boutiqueMap';
import { boutiqueWindowLooks, WINDOW_LOOK_NAMES } from '../../core/scene/boutique/windowLooks';
import type { Expression, FacingDir, ItemDef, Pose } from '../../core/types';
import { renderCharacter4DirInner } from '../../renderers/actor/character';
import { renderPetSVG } from '../../renderers/actor/pets';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { h, mount, svgNode } from '../../ui/dom';
import { openOutfitPresetsModal } from '../../ui/actor/outfitPresets';
import { candyBtn, motionOn, openModal, showSuccessToast, toast } from '../../ui/feedback';
import { nearestWorkbenchTarget, type WorkbenchPointerSample } from '../../ui/interaction/workbenchPointer';
import { fittingBench } from './fittingBench';
import { fittingSteps } from './fittingSteps';
import { sharedScreenFx } from '../../ui/scene/rendering/pixiScreenFx';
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
  let cycle: 'twirl' | undefined;
  let began=0, lastTwirlStep=-1, poseToken=0;
  let selected:ItemDef|undefined;
  let sort='any';
  const model=h('button',{class:'btq-reflection',type:'button','data-grab':'mirror','aria-label':'Mirror 试衣镜'});
  const mirror=h('div',{class:'btq-mirror'},model);
  const wardrobe=h('div',{class:'btq-minirail'});
  const props=h('div',{class:'btq-clips'});
  const lookbook=boutiqueWindowLooks(game.s,game.content);
  const pet=game.content.petDef(game.s.pet.kind);
  // 76 号试衣帘：帘布视觉层（pointer-events:none）与透明抓握按钮分离，让开合/拉合不再被按钮背景遮挡模特
  const pleats=h('div',{class:'btq-pleats'});
  const curtainTag=h('span',{class:'btq-curtain-tag'},label('Pull to reveal · 拉帘看新造型','✨'));
  const curtainVeil=h('div',{class:'btq-curtain-veil','aria-hidden':'true'},pleats,curtainTag);
  const handle=h('button',{type:'button',class:'btq-curtain','data-grab':'curtain','aria-label':'Pull the curtain 拉开试衣帘'});
  let curtainHandleInDom=true;
  let curtainRatio=0;
  let curtainTween:{cancel():void}|null=null;
  if (room) scope.own(()=>{room.move(0);room.release();ctx.previewGait?.(null);});
  scope.own(()=>{curtainTween?.cancel();});

  // 面板内仅做四向视图切换与 GSAP 弹性反馈；真实 2.5D 步态/动作在主世界 Pixi ActorPixiRig 上呈现（单轨，不再跑 DOM 关节补丁）
  scope.own(ctx.runtime.onTick(()=>{
    if (!cycle) return;
    const elapsed=ui.clock-began;
    if (elapsed>1100 || !motionOn()) {
      cycle=undefined;
      setFacing(direction);
      return;
    }
    if (cycle==='twirl') {
      const turn=Math.floor(elapsed/245)%4;
      if (turn!==lastTwirlStep) { lastTwirlStep=turn; direction=turn; syncFacingDom(); }
    }
  }));
  function syncFacingDom() {
    const svg=model.querySelector('svg');
    svg?.setAttribute('data-facing',directions[direction]);
    svg?.querySelector('.char-flip')?.setAttribute('transform',direction===3?'translate(320 0) scale(-1 1)':'translate(0 0)');
  }
  function setFacing(index:number) {
    direction=(index+4)%4;
    if (direction && hugging) {hugging=false;paint();return;}
    syncFacingDom();
  }
  function paint() {
    const look=trial.look;
    const art=renderCharacter4DirInner(look,game.content,{pose,expression,equippedBags:shop.previewEquipment(),
      ...(hugging?{gesture:'hug_teddy' as const,heldPet:{...game.s.pet,accessory:trial.petAccessory??game.s.pet.accessory}}:{})});
    const svg=svgNode(`<svg viewBox="0 0 320 400" class="character-svg room-character" data-facing="${directions[direction]}">
      <g class="char-flip" transform="${direction===3?'translate(320 0) scale(-1 1)':'translate(0 0)'}"><g class="char-anim"><g data-actor-scale=".33">${art}</g></g></g></svg>`);
    mount(model,svg);
    setFacing(direction);
    const missing=trial.missing;
    if (missing.length) model.append(h('span',{class:'btq-paper-tag','data-boutique-unpaid':missing.length},
      label(`Try on · ${missing.length}`,'试穿小吊牌')));
    if (pet && !room && !hugging) model.append(h('span',{class:'btq-pet'},
      svgNode(renderPetSVG(game.s.pet.kind,pet,{accessory:trial.petAccessory,color:game.s.pet.color,happy:true,size:112}))));
  }
  function animate(kind:'walk'|'run'|'twirl'|'wave'|'wink'|'pet') {
    cycle=undefined;
    const myToken=++poseToken;
    ctx.previewGait?.(null);
    const {grips}=trial.snapshot;
    hugging=kind==='pet' && hasBothHandsFree(physicalOfSave(game.s)) && !grips.left_hand && !grips.right_hand;
    pose=kind==='wave'?'wave':kind==='pet'&&!hugging?'sit':'stand';
    expression=kind==='wink'?'wink':'happy';
    paint();
    if (kind==='walk'||kind==='run') {
      // 主世界 Pixi 2.5D ActorPixiRig 原地播放走/跑真步态；面板内给弹性微动反馈
      direction=0; setFacing(0);
      if (motionOn()) ctx.previewGait?.(kind); else ctx.previewGait?.(null);
      motion.serve(model);
      scope.after(1500,()=>{ if (myToken===poseToken && ui.active()) ctx.previewGait?.(null); });
    } else if (kind==='twirl') {
      if (!motionOn()) { setFacing(2); ctx.pose('twirl'); scope.after(300,()=>{ if (ui.active()) ctx.pose(); }); }
      else {
        began=ui.clock; lastTwirlStep=-1; cycle='twirl';
        ctx.pose('twirl');
        scope.after(1120,()=>{ if (myToken!==poseToken || !ui.active()) return; cycle=undefined; ctx.pose('stand'); });
      }
    } else {
      motion.serve(model);
      if (kind==='wave'||kind==='pet') {
        ctx.pose(kind==='wave'?'wave':'sit');
        scope.after(1250,()=>{ if (myToken===poseToken && ui.active()) ctx.pose(); });
      }
    }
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
    mount(center,...room ? (curtainHandleInDom ? [mirror,curtainVeil,handle] : [mirror,curtainVeil]) : [mirror]);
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
      candyBtn(label(room?'Done & step out':'Done',room?'完成并走出':'完成'),'pink',close));
    ui.onHold(source=>saveClip(source.slice(5) as Clip,true));
    ui.onSample(s=>{
      if (room && s.source==='curtain') { handleCurtainSample(s); return; }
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
  function applyCurtainVisual(ratio:number) {
    curtainRatio=ratio;
    const clamped=Math.max(0,Math.min(1,ratio));
    pleats.style.width=`${15+clamped*85}%`;
    curtainTag.style.opacity=String(Math.max(0,Math.min(1,(clamped-0.45)*2)));
    if (room) room.move(clamped);
  }
  function handleCurtainSample(s:WorkbenchPointerSample) {
    if (!room || s.source!=='curtain') return;
    curtainContact=contactTransition(curtainContact,{type:s.phase,at:s.at,...s.point},(state,input)=>
      input.type==='tap'?1:input.type==='down'?0:Math.max(0,Math.min(1,(input.x-state.origin.x)/420)));
    const done=s.phase==='tap'||s.phase==='up';
    const ratio=done&&!curtainClosed(curtainContact.data)?0:curtainContact.data;
    curtainTween?.cancel();
    if (!done) {
      applyCurtainVisual(ratio);
      if (s.phase==='cancel') {
        curtainTween=ui.motion.tweenValue(curtainRatio,0,320,r=>applyCurtainVisual(r),'power2.out');
      }
      return;
    }
    if (curtainClosed(ratio)) {
      // 拉上帘子：先把帘布拉合遮满（E2E 立即看到 [data-grab="curtain"] 移除），随后 GSAP 弹性拉开并绽放星光变身
      curtainHandleInDom=false;
      applyCurtainVisual(ratio);
      draw();
      room.move(1);
      game.speakActionSpeech('boutique-actions-curtain-1');
      const myToken=++poseToken;
      curtainTween=ui.motion.tweenValue(curtainRatio,1,160,v=>applyCurtainVisual(v),'power2.in');
      scope.after(170,()=>{
        if (!ui.active() || myToken!==poseToken) return;
        // 弹性拉开帘布（back.out 软布过冲）
        curtainTween=ui.motion.tweenValue(1,0,460,v=>applyCurtainVisual(v),'back.out(1.35)');
        motion.transition(mirror);
        ctx.previewGait?.(null);
        ctx.pose('twirl');
        scope.after(1150,()=>{ if (myToken===poseToken && ui.active()) ctx.pose('stand'); });
        // 星光变身绽放：镜子前方屏幕 GPU 星光 + 主世界 PixiFxLayer 变身粒子 + 柔金闪光
        const mr=mirror.getBoundingClientRect();
        sharedScreenFx.transformBurstAtClient(mr.left+mr.width*0.5, mr.top+mr.height*0.44);
        const pw=ctx.getPixiWorld?.();
        if (pw) {
          const pn=ctx.stage.querySelector('svg [data-entity="player"]');
          const ownerSvg=pw.worldSvg;
          if (pn && ownerSvg) {
            const b=pn.getBoundingClientRect(), sRect=ownerSvg.getBoundingClientRect(), vb=ownerSvg.viewBox.baseVal;
            const wx=vb.x+((b.left+b.width*0.5-sRect.left)/Math.max(1,sRect.width))*vb.width;
            const wy=vb.y+((b.top-sRect.top)/Math.max(1,sRect.height))*vb.height;
            pw.worldFx.emitTransformBurst(wx,wy+20);
          }
          pw.playFlash(0xfff2cf,0.3,260);
        }
      });
      return;
    }
    // 拉到一半松手：弹性收回打开，帘子手柄保留可继续拉
    curtainHandleInDom=true;
    draw();
    curtainTween=ui.motion.tweenValue(curtainRatio,0,320,r=>applyCurtainVisual(r),'back.out(1.4)');
  }
  let curtainContact=createContact(0);
  if (room) {
    applyCurtainVisual(0);
    draw();
  } else if ('item' in options) start(options.item);
  else draw();
}
