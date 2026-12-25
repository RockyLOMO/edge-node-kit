import { fashionBoutiqueItem } from '../../../../shared/service/fashionWork';
import { fashionSession } from '../../core/service/venues/boutique';
import { rackOf, rackSwipe, SAMPLE_LIMIT, trialLook } from '../../core/interaction/tryOn';
import type { BoutiqueStation } from '../../core/scene/boutique/boutiqueMap';
import type { ItemDef } from '../../core/types';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { groupCatalogByGeometry, WARDROBE_CATS, WARDROBE_TAB_BY_SLOT } from '../../ui/actor/wardrobeCatalogView';
import { h, mount, svgNode } from '../../ui/dom';
import { candyBtn, motionOn, showSuccessToast, toast } from '../../ui/feedback';
import { coinIcon } from '../../ui/kit';
import { createDoorMotion, createKeyframeSampler } from '../../ui/motion/workbenchMotion';
import { openDesignStudio } from './designStudio';
import { fittingBench } from './fittingBench';
import { owns, type Shopping } from './shopping';
import { cutForTag } from './studioControls';
import { takeWorkItem, workSignal } from './work';

const hooks=8;
const hookSVG='<svg viewBox="0 0 120 70" aria-hidden="true" class="btq-hook"><path d="M49 20a11 11 0 1 1 16 10L60 35V40M60 40L8 61Q3 67 13 67H107Q117 67 112 61Z" fill="none" stroke="#bd7e4a" stroke-width="5" stroke-linecap="round"/><path d="M12 61L60 42L108 61" stroke="#fff0bb" stroke-width="4" fill="none"/></svg>';

export function openRack(ctx:BoutiqueContext,shop:Shopping,p:BoutiqueStation,trySample:(item:ItemDef)=>void) {
  const {game}=ctx;
  const ui=fittingBench(ctx,'rack',p.en,p.zh);
  const {close,left,center,right,bottom,label,motion}=ui;
  const row=p.kind==='gown'?'gowns':p.id;
  const job=fashionSession(ctx.host).job;
  const working=job && ['choose_item','choose_outfit'].includes(job.steps[job.sequence]);
  const signal=working && workSignal(ctx);
  if (signal) ui.scope.listen(signal,'abort',close);
  const catalog=game.content.raw.items.items.filter(item=>!item.none && rackOf(item)===row &&
    (working ? !!fashionBoutiqueItem(item.id) : item.price>0 || owns(game,item)));
  const groups=groupCatalogByGeometry(catalog,shop.owned);
  const tabs=WARDROBE_CATS.filter(cat=>groups.some(card=>WARDROBE_TAB_BY_SLOT[card.slot]===cat.id));
  const rail=h('div',{class:'btq-rail'});
  const glass=h('button',{class:'btq-glass',type:'button','data-grab':'drawer'},label('Slide to open','滑开玻璃柜'));
  let slideSide=1;
  const sliding=createDoorMotion(rail,ui.scope,t=>{glass.style.transform=`translateX(${t*100*slideSide}%)`;});
  const swing=createKeyframeSampler(180,[{phase:0,value:0},{phase:.24,value:-6},{phase:.72,value:3},{phase:1,value:0}]);
  ui.scope.own(swing.dispose);
  let swungAt:number|undefined, sign=1;
  ui.scope.own(ctx.runtime.onTick(()=>{
    if (swungAt===undefined) return;
    const elapsed=ui.clock-swungAt;
    if (elapsed>=180 || !motionOn()) {swungAt=undefined;rail.style.removeProperty('--hook-angle');return;}
    rail.style.setProperty('--hook-angle',swing.sample(elapsed,true)*sign+'deg');
  }));
  const thumbnails=new Map<number,Map<string,SVGSVGElement>>();
  function thumbnail(index:number,item:ItemDef) {
    const page=Math.floor(index/hooks);
    const cache=thumbnails.get(page)??new Map<string,SVGSVGElement>();
    thumbnails.set(page,cache);
    const art=cache.get(item.id)??svgNode(renderItemIconSVG(item,104));
    cache.set(item.id,art);
    return art;
  }
  const preview=h('div',{class:'btq-tailor'});
  const swatches=h('div',{class:'btq-swatches'});
  const notice=h('div',{class:'btq-rack-note'});
  const foot=h('div',{class:'btq-pages'});
  center.append(rail,preview,swatches,notice);
  let cards=groups;
  let start=p.id==='gown2'?Math.max(0,Math.floor(groups.length/2)):0;
  let chosen=start;
  let color=0;
  let back=false;
  let shutter=p.kind==='bags'||p.kind==='accessories';
  let activeTab='';
  const selected=()=>game.content.item(cards[chosen]?.swatches[color]?.itemId);
  const say=(item:ItemDef)=>game.speakAction(item.en);
  function borrow(item:ItemDef,now:boolean) {
    if (working) {close();takeWorkItem(ctx,item);return;}
    if (!shop.trial.rail.length && !shop.sampleHand()) {
      toast('Free one hand first · 先腾出一只手吧','gentle');return;
    }
    const reason=shop.trial.borrow(item);
    if (reason) {toast('Six hooks are full · 试衣架满了，先放回一件吧','gentle');return;}
    ctx.refresh();
    if (now) {close();trySample(item);}
    else { showSuccessToast('On your rail · 挂到试衣架上啦'); draw(); }
  }
  function change(dx:number) {
    if (shutter) return;
    const next=Math.max(0,Math.min(Math.max(0,cards.length-1),start+dx));
    if (start===next) return;
    start=next;
    chosen=start;color=0;
    game.audio.click();draw();sign=Math.sign(dx);swungAt=ui.clock;
  }
  function reveal() {
    shutter=!shutter;
    sliding.seek(0);
    draw(); game.audio.click();
    if (!shutter) motion.openStorage(rail,true);
  }
  function draw() {
    if (!ui.active()) return;
    for (const page of thumbnails.keys()) if (Math.abs(page-Math.floor(start/hooks))>1) thumbnails.delete(page);
    mount(left,
      ...tabs.map(tab=>candyBtn(label(tab.en,tab.zh),activeTab===tab.id?'pink':'cream',()=>{
        activeTab=activeTab===tab.id?'':tab.id;
        cards=activeTab?groups.filter(card=>WARDROBE_TAB_BY_SLOT[card.slot]===activeTab):groups;
        thumbnails.clear();start=chosen=color=0;draw();
      },{'data-boutique-filter':tab.id})),
      h('div',{class:'btq-rail-count'},label(`Try ${shop.trial.rail.length}/${SAMPLE_LIMIT}`,'试衣架')),
      h('div',{class:'btq-hooks'},...shop.trial.rail.map(item=>h('button',{type:'button',
        'aria-label':'Return '+item.en+' 放回',onclick:()=>{shop.trial.returnSample(item.id);ctx.refresh();draw();}},
        svgNode(renderItemIconSVG(item,52)),h('span',null,'×')))));
    mount(rail,...Array.from({length:hooks},(_,i)=>{
      const index=start+i,card=cards[index];
      const item=card && game.content.item(index===chosen ? card.swatches[color].itemId:card.defaultItemId);
      const hanger=svgNode(hookSVG);
      if (!item) return h('span',{class:'btq-rail-empty'},hanger);
      return h('button',{type:'button',class:'btq-hanger','aria-pressed':String(index===chosen),'aria-label':item.en+' '+item.zh,
        'data-grab':'tag:'+index,'data-boutique-item':item.id,disabled:shutter},hanger,thumbnail(index,item),
        h('span',{class:'btq-amount'},String(item.price)));
    }));
    if (shutter) {
      rail.append(glass);
      mount(right); mount(preview); mount(swatches); mount(notice); mount(bottom);
      return;
    }
    const current=selected();
    if (!current) {
      mount(notice,label('An empty rail · Bring it back','空衣架，可以归还试衣')); return;
    }
    const card=cards[chosen];
    const owned=owns(game,current);
    const held=shop.trial.rail.some(item=>item.id===current.id);
    mount(preview,h('button',{type:'button',class:'btq-model','data-grab':'turn','aria-label':'Turn 旋转'},
      svgNode(renderCharacterSVG(trialLook(shop.trial.look,current),game.content,
        {facing:back?'up':'down',pose:'stand',expression:'smile',still:true}))));
    mount(swatches,...card.swatches.map((sw,i)=>{
      const item=game.content.item(sw.itemId)!;
      return h('button',{type:'button',class:'btq-swatch','data-boutique-color':sw.itemId,
        'aria-pressed':String(i===color),'aria-label':(item.paletteEn??item.en)+' '+(item.paletteZh??item.zh),
        onclick:()=>{color=i;draw();say(item);motion.bindGrip(preview);}},
        h('i',{style:{backgroundColor:sw.color,borderColor:sw.accent??'#fff'}}));
    }));
    mount(notice,label(current.en,current.zh),
      label(current.paletteEn??'Original',current.paletteZh??'原色'),
      owned ? h('strong',null,'✓ '+(game.s.settings.languageMode==='en'?'Yours':'已拥有')) : h('strong',{'aria-label':`${current.price} 星星币`},coinIcon(14),current.price));
    const cut=cutForTag(current);
    mount(right,
      candyBtn(working?label('For guest','为客人挑选'):label(owned?'Wear':'Try on',owned?'试穿已拥有':'免费试穿'),'pink',()=>borrow(current,true),{'data-boutique-try':current.id}),
      ...(working?[]:[candyBtn(label(held?'Return':'On my rail',held?'放回':'挂试衣架'),'cream',()=>{
        if (!held) borrow(current,false);
        else {shop.trial.returnSample(current.id);ctx.refresh();draw();}
      },{'data-boutique-rail':current.id})]),
      ...(owned||job?[]:[candyBtn(label(shop.basket.has(current.id)?'In bag':'Add to bag',shop.basket.has(current.id)?'已加购':'装进购物袋'),
        'gold',()=>{if (ctx.addItem(current)) draw();},{'data-boutique-add':current.id,disabled:shop.basket.has(current.id)})]),
      ...(cut&&!job?[candyBtn(label('Make one',cut.similar?'做相似款':'做同款'),'mint',async()=>{
        close(); if (await ctx.walk('fabric')) openDesignStudio(ctx,current);
      },{'data-boutique-design':current.id})]:[]),
      candyBtn(label('Turn','翻面'),'cream',turn),
      ...(p.kind==='bags'||p.kind==='accessories'?[candyBtn(label('Close case','关柜门'),'cream',reveal)]:[]));
    mount(foot,candyBtn('‹','cream',()=>change(-hooks),{disabled:start===0,'aria-label':'Previous 上一页'}),
      label(`${start+1} – ${Math.min(start+hooks,cards.length)} / ${cards.length}`,'左右拨衣，向下取衣'),
      candyBtn('›','cream',()=>change(hooks),{disabled:start+hooks>=cards.length,'aria-label':'Next 下一页'}));
    mount(bottom,foot,label('Swipe across, or pull down to try.','左右滑动挑选，向下拉来试穿。'));
  }
  function turn() {back=!back;draw();motion.flip(preview);game.speakActionSpeech('boutique-actions-turn-1');}
  ui.onSample(s=>{
    const dx=s.point.x-s.origin.x,dy=s.point.y-s.origin.y;
    if (s.source==='drawer') {
      if (s.phase==='move') {
        slideSide=Math.sign(dx)||1;
        sliding.seek(Math.min(1,Math.abs(dx)/176));
      }
      if (s.phase==='tap'||s.phase==='up'&&Math.abs(dx)>=48) reveal();
      else if (s.phase==='up'||s.phase==='cancel') sliding.seek(0);
      return;
    }
    if (s.phase==='move'&&s.source.startsWith('tag:') && !ui.prop.childElementCount) {
      const item=game.content.item(cards[Number(s.source.slice(4))].defaultItemId);
      if (item) ui.prop.append(svgNode(renderItemIconSVG(item,72)));
    }
    if (s.phase!=='tap'&&s.phase!=='up') return;
    if (s.source==='turn') {turn(); return;}
    const index=Number(s.source.slice(4));
    const gesture=rackSwipe(dx,dy);
    if (typeof gesture==='number' && gesture!==0) {change(gesture);return;}
    if (index!==chosen) color=0;
    chosen=index;
    const item=selected();
    if (!item) return;
    if (gesture==='lift') borrow(item,true);
    else {say(item);draw();motion.bindGrip(preview);}
  });
  ui.scope.listen(window,'keydown',e=>{
    if (e.key==='ArrowLeft'||e.key==='ArrowRight') {e.preventDefault();change(e.key==='ArrowLeft'?-1:1);}
  });
  draw();
  game.speakActionSpeech('boutique-actions-rack-1');
}
