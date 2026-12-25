import { fashionRoleSteps, type FashionEvidence, type FashionJob } from '../../../../shared/service/fashionWork';
import { BOUTIQUE_BY_ID } from '../../core/scene/boutique/boutiqueMap';
import { boutiqueStationSvg } from '../../renderers/boutique/boutiqueScene';
import { Rng } from '../../core/rng';
import type { Look } from '../../core/types';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { onDressForm } from '../../renderers/boutique/studioArt';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { h, mount, svgNode, type Child } from '../../ui/dom';
import { candyBtn } from '../../ui/feedback';
import { nearestWorkbenchTarget } from '../../ui/interaction/workbenchPointer';
import { fittingBench } from './fittingBench';

/** One physical table serves scanning, hanging, dressing and wrapping. Drops use the hand layer's 1180 × 820 transform. */
export function openWorkBench(ctx:BoutiqueContext,job:FashionJob,styled:Look,signal:AbortSignal,commit:(evidence:FashionEvidence)=>Promise<void>) {
  const step=fashionRoleSteps(job.role)[job.sequence];
  const {game}=ctx;
  const r=job.requirements;
  const ui=fittingBench(ctx,'job',step.labelEn,step.labelZh);
  const {center,left,right,bottom,label,close}=ui;
  ui.scope.listen(signal,'abort',close);
  const ready=()=>ui.active() && !busy;
  const rack=step.id==='hang_hooks' && r.kind==='stock' ? [...r.hooks].sort((a,b)=>a.hook-b.hook).map(h=>h.itemId) : [];
  const goods=step.id==='scan_items' && r.kind==='cashier' ? r.goods.map(g=>g.itemId) : [];
  const sources=goods.length ? goods : new Rng(job.seed).shuffle(rack);
  const targets=(rack.length ? rack : ['target']).map((_,index)=>({
    id:String(index),x:590+(rack.length ? index-(rack.length-1)/2 : 0)*188,y:425,width:rack.length?166:350,height:248,
  }));
  const used=new Set<number>();
  const placed:string[]=[];
  let selected=-1;
  let busy=false;
  const caption=h('div',{role:'status'});
  const room='roomIndex' in r ? r.roomIndex : undefined;
  const icon=(id:string,size=94)=> {
    const item=game.content.item(id);
    return item ? svgNode(renderItemIconSVG(item,size)) : null;
  };
  const finish=async (evidence:FashionEvidence) => {
    if (!ready()) return;
    busy=true;
    close();
    await commit(evidence);
  };
  const help=()=>mount(caption,label(step.labelEn,step.labelZh));
  const activate=(sourceIndex:number,targetIndex:number)=>{
    if (!ready() || targetIndex<0 || !targets[targetIndex] || used.has(sourceIndex)) return;
    const itemId=sources[sourceIndex];
    if (!itemId) return;
    if (rack.length && (placed[targetIndex] || itemId!==rack[targetIndex])) {
      game.audio.gentle();
      mount(caption,label('Match the hanger picture.','看看衣钩上的图案。'));
      return;
    }
    if (rack.length) placed[targetIndex]=itemId; else placed.push(itemId);
    used.add(sourceIndex);
    selected=-1;
    game.audio.pop();
    draw();
    ui.motion.serve(center);
    if (used.size===sources.length) {
      mount(caption,label('Ready to hand over.','已经准备好啦。'));
      bottom.append(candyBtn(label('Hand over','递过去'),'gold',()=>void finish(placed),{'data-work-deliver':''}));
    }
  };
  const action = () => {
    const evidence=step.actionIndex ?? room;
    if (evidence!==undefined) void finish(evidence);
  };
  const control = (name:string,contents:Child,title:string) =>
    h('button',{type:'button','data-grab':name,'aria-label':title,class:'work-contact'},contents);
  function draw() {
    help();
    mount(bottom,caption);
    const npc=game.content.npcs.get(job.customerId);
    mount(right, npc && r.kind!=='stock' ? h('strong',null,label(npc.en,npc.name)):null,
      h('strong',null,(job.sequence+1)+' / '+job.steps.length),
      h('small',null,label('Drag or tap','拖动或点选')));
    if (sources.length) {
      mount(left,...sources.map((id,index)=>{
        const item=game.content.item(id);
        const btn=control('piece:'+index,[icon(id,74),label(item?.en??id,item?.zh??'')],item?.en??id);
        btn.dataset.workItem=id;
        btn.toggleAttribute('disabled',used.has(index));
        btn.setAttribute('aria-pressed',String(selected===index));
        return btn;
      }));
      mount(center,h('div',{class:'work-contact-zone'},...targets.map((target,i)=>
        control('place:'+target.id, rack.length ?
          [h('span',{class:'work-hanger'},'∩'),icon(rack[i]),h('b',null,placed[i]?'✓':String(i+1))] :
          [h('span',{class:'work-scanner'},'▌▍▌▐▎▌'),h('b',null,label('Scan','扫码')),h('strong',null,used.size+' / '+goods.length)],
        rack.length?'Hook '+(i+1):'Scan'))));
      if (rack.length) center.querySelectorAll<HTMLElement>('[data-grab^="place:"]').forEach((node,i)=>{ node.dataset.workHook=rack[i]; });
      return;
    }
    if (r.kind==='pack') {
      const count=job.sequence;
      const pack=svgNode(`<svg viewBox="0 0 500 380" xmlns="http://www.w3.org/2000/svg" class="work-wrap">
        <rect x="20" y="12" width="460" height="350" rx="34" fill="#f8d9bd" stroke="#c0806b" stroke-width="4"/>
        <rect x="45" y="34" width="410" height="302" rx="15" fill="#fff8f1" stroke="#edaf80" stroke-width="3" stroke-dasharray="6 6"/>
        ${count<4 ? `<path d="M160 60L${count===0?'67 121 108 178':'160 145'} 170 152V${count>=3?246:308}H330V152L${count<2?'392 178 433 121':'340 145'} 340 60H292Q250 132 208 60Z"
          fill="#ec90ac" stroke="#ad5277" stroke-width="4"/>
          <path d="M177 85V277M323 85V277M180 243H320" stroke="#fff" stroke-dasharray="7 6" stroke-width="4"/>`
          : `<rect x="133" y="90" width="234" height="210" rx="10" fill="#ffe7d8" stroke="#bb7749" stroke-width="4"/>
          <path d="M133 92L250 205L367 92" fill="#fff9e4" stroke="#bb7749" stroke-width="4"/>`}
        ${count>=5 ? '<path d="M120 292V110H380V292Z" fill="#ffbcda" stroke="#ae5277" stroke-width="4"/><path d="M196 130V92Q250 25 304 92V130" fill="none" stroke="#ae5277" stroke-width="9"/>' : ''}
        ${count>=6 ? '<path d="M250 112C114 33 135 167 250 112C365 167 386 33 250 112L290 185L250 112L210 185" fill="#f25586" stroke="#b43a70" stroke-width="6"/>' : ''}
      </svg>`);
      mount(center,h('div',{class:'work-contact-zone'},control('action',pack,step.labelEn)));
      mount(left,icon(r.itemId,122),h('strong',null,label('Gift order','礼物订单')));
      if (count<3) right.append(h('b',{class:'fold-arrow'},['→','←','↑'][count]));
    } else if (r.kind==='stock') {
      const cart=BOUTIQUE_BY_ID.get('cart')!;
      const display=step.id==='return_cart'?[]:r.hooks.flatMap(hook=>game.content.item(hook.itemId)??[]);
      const trolley=svgNode(`<svg viewBox="-5 -18 ${cart.w+10} ${cart.h+33}">${boutiqueStationSvg(cart,display,game.content,[])}</svg>`);
      mount(center,h('div',{class:'work-contact-zone'},control('action',[trolley,label(step.labelEn,step.labelZh)],step.labelEn)));
      mount(left,...r.hooks.map(h=>icon(h.itemId,85)));
    } else {
      const portrait=r.kind==='designer'
        ? svgNode(`<svg viewBox="350 120 480 500">${onDressForm(r.design,styled,game.content)}</svg>`)
        : svgNode(renderCharacterSVG(styled,game.content,{still:true,expression:'happy',pose:'wave'}));
      mount(center,h('div',{class:'work-contact-zone'},control('action',portrait,step.labelEn)));
      mount(left,...(job.progress.selectedItemIds ?? []).map(id=>icon(id)),room===undefined?null:label('Fitting room '+(room+1),'试衣间 '+(room+1)));
    }
    bottom.append(candyBtn(label(step.labelEn,step.labelZh),'gold',action,{'data-work-action':step.id}));
  }

  ui.onSample(sample=>{
    if (!ready()) return;
    const {source,phase,point,origin}=sample;
    const [kind,raw]=source.split(':');
    const index=Number(raw);
    if (phase==='down' && kind==='piece') {
      const node=icon(sources[index],68);
      if (node) ui.prop.append(node);
    }
    if (phase!=='up' && phase!=='tap') return;
    if (source==='action') {
      if (phase==='up' && r.kind==='pack' && job.sequence<3) {
        const travel=[point.x-origin.x,origin.x-point.x,origin.y-point.y][job.sequence];
        if (travel<50) { game.audio.gentle();return; }
      }
      action();
      return;
    }
    if (kind==='piece') {
      if (phase==='tap') {
        if (goods.length) activate(index,0); else {selected=index;draw();}
      } else {
        const id=nearestWorkbenchTarget(point,targets);
        if (id!==undefined) activate(index,Number(id));
      }
    } else if (kind==='place' && selected>=0) activate(selected,index);
  });
  draw();
  game.speakAction(step.labelEn);
}
