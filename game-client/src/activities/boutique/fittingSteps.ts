import type { ItemDef } from '../../core/types';
import type { EquipmentSlot } from '../../core/inventory/inventory';
import { sampleBag } from '../../core/interaction/tryOn';
import { contactTransition, createContact } from '../../core/interaction/workbenchContact';
import type { WorkbenchPointerSample } from '../../ui/interaction/workbenchPointer';
import { h, mount, svgNode } from '../../ui/dom';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import { fittingLimbSvg } from '../../renderers/boutique/boutiqueScene';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { candyBtn } from '../../ui/feedback';
import { createDoorMotion } from '../../ui/motion/workbenchMotion';
import type { fittingBench } from './fittingBench';

type Side='left'|'right';
type Step='lid'|'paper'|'shoes'|'gloves'|'laces'|'strap'|'hands'|'back'|'hair'|'wings';
const names:Record<Step,[string,string]>={
  lid:['Lift the lid','向上提盒盖'],paper:['Fold the tissue','掀开薄纸'],
  shoes:['Put on the shoes','穿好左右脚'],gloves:['Put on the gloves','戴好左右手'],
  laces:['Pull both laces','拉紧两根鞋带'],strap:['Fasten the strap','扣好搭扣'],
  hands:['Choose a hand','选一只手'],back:['On your back','背上试试'],
  hair:['At the hairline','放在发际'],wings:['Spread your wings','戴上翅膀'],
};
const sideName:Record<Side,[string,string]>={left:['Left','左'],right:['Right','右']};
const sides=['right','left'] as const;
const sidex=(side:Side)=>side==='left'?675:505;
function fittingSequence(item:ItemDef):Step[] {
  switch(item.slot) {
    case 'shoes': {
      const kind = (item.variant??'')+' '+item.en;
      const end:Step[]=/sneaker|lace|trainer|sport/i.test(kind)?['laces']:/buckle|strap|sandal/i.test(kind)?['strap']:[];
      return ['lid','paper','shoes',...end];
    }
    case 'gloves': return ['gloves'];
    case 'bag': return sampleBag(item)?.grip==='back'?['back']:['hands'];
    case 'wand': return ['hands'];
    case 'wings': return ['wings'];
    case 'crown': return ['hair'];
    default:return [];
  }
}

export function fittingSteps(ui:ReturnType<typeof fittingBench>,item:ItemDef,
  done:(slot?:EquipmentSlot)=>void, cancel:()=>void, speak:(line:string)=>void) {
  const sequence=fittingSequence(item);
  if (!sequence.length) { done();return; }
  const {label,left,right,center,bottom,motion}=ui;
  const finished=new Set<Side>();
  let phase=0, misses=0;
  const current=()=>sequence[phase];
  let cover:HTMLElement|undefined;
  const hinge=createDoorMotion(center,ui.scope,t=>{
    if (!cover) return;
    cover.style.transform=current()==='lid'?`perspective(720px) rotateX(${t*78}deg)`:`translateY(${-t*72}%) rotate(${-t*8}deg)`;
  });
  function advance(side?:Side) {
    const step=current();
    if (side) finished.add(side);
    if (side && step!=='hands' && finished.size<2) { draw();return; }
    misses=0; phase++; finished.clear();
    if (!current()) {
      hinge.dispose();
      done(step==='back'?'back':step==='hands'?(side==='left'?'left_hand':'right_hand'):undefined);
      return;
    }
    draw();motion.turnPage(center);
  }
  function miss(side?:Side) {
    misses++;
    speak(side?sideName[side][0]+(current()==='shoes'?' foot.':' hand.'):names[current()][0]);
    draw();motion.bindGrip(center);
    if (misses>=2) guide(side);
  }
  function guide(side?:Side) {
    const step=current();
    const [x,y]=side?[sidex(side),573]:step==='lid'||step==='paper'?[590,420]:[354,571];
    const target=side?(step==='laces'?[x+(side==='left'?78:-78),y]:[x,352])
      :step==='hair'?[590,236]:step==='wings'||step==='back'?[590,431]:[590,318];
    const line=svgNode(`<svg class="btq-demo" viewBox="261 159 658 528" aria-hidden="true">
      <path d="M${x} ${y} L${target.join(' ')}" stroke="#B83F6C" stroke-width="5" stroke-dasharray="9 7" fill="none"/>
      <circle cx="${target[0]}" cy="${target[1]}" r="11" stroke="#B83F6C" stroke-width="3" fill="#FFEF98"/>
    </svg>`);
    center.append(line);
    motion.followGuide(line.querySelector('path')!,line.querySelector('circle')!);
  }
  function draw() {
    const step=current();
    const paired=['shoes','gloves','laces','hands'].includes(step);
    const isFoot=step==='shoes'||step==='laces';
    const prompt=label(...names[step]);
    const reach=h('div',{class:'btq-reach','data-boutique-step':step});
    const tool=(key:Side,en:string,zh:string)=>h('button',{type:'button',class:'btq-piece',
      'data-grab':'place:'+key,'aria-label':en+' '+zh},
      svgNode(fittingLimbSvg(ui.preview(),ui.content,item,key,'piece')),label(en,zh));
    if (paired) {
      for (const side of sides) {
        const [en,zh]=sideName[side];
        const complete=finished.has(side);
        const target=h('button',{type:'button',class:'btq-limb '+side,'data-grab':'place:'+side,
          'data-boutique-limb':side,'aria-label':en+(isFoot?' foot':' hand'),disabled:complete},
          svgNode(fittingLimbSvg(ui.preview(),ui.content,item,side,complete||step==='laces'?'after':'before')),label(en,zh));
        reach.append(target);
        if (!complete) reach.append(h('div',{class:'btq-place '+side},tool(side,en,zh)));
      }
    } else if (step==='back'||step==='hair'||step==='wings') {
      const look=ui.preview();
      const facing=step==='hair'?'down':'up';
      reach.append(h('div',{class:'btq-fit-target '+step},
        svgNode(renderCharacterSVG(look,ui.content,{facing,still:true})),h('span',{'aria-hidden':'true'})),
        h('button',{type:'button',class:'btq-fit-piece','data-grab':'place:one','aria-label':names[step].join(' ')},
          svgNode(renderItemIconSVG(item,104)),label(...names[step])));
    } else {
      const lift=step==='lid'||step==='paper';
      cover=h('button',{type:'button',class:'btq-shoe-top '+step,
        'data-grab':'place:one','aria-label':names[step].join(' ')},lift?'↑':'✓',label(...names[step]));
      reach.append(h('div',{class:'btq-shoe-box'},
        h('div',{class:'btq-pair'},...sides.map(side=>svgNode(fittingLimbSvg(ui.preview(),ui.content,item,side,'piece')))),cover));
    }
    mount(left,label(item.en,item.zh),svgNode(renderItemIconSVG(item,120)));
    mount(center,reach);mount(right,candyBtn(label('Put back','收回'),'cream',()=>{hinge.dispose();cancel();}));
    mount(bottom,prompt,label(misses>=2?'Tap each matching side.':'Drag or tap.','拖动或点按都可以。'));
    if (misses>=3) right.append(candyBtn(label('Help','帮我一下'),'mint',()=>{
      const side=paired?sides.find(s=>!finished.has(s)):undefined; advance(side);
    }));
  }
  let contact=createContact(false);
  ui.onSample((s:WorkbenchPointerSample)=>{
    if (!s.source.startsWith('place:')) return;
    const side=s.source.endsWith('one')?undefined:s.source.slice(6) as Side;
    if (side&&finished.has(side)) return;
    const step=current();
    contact=contactTransition(contact,{type:s.phase,at:s.at,...s.point},(state,input)=>{
      const dx=input.x-state.origin.x,dy=input.y-state.origin.y;
      if (input.type==='tap') return true;
      if (input.type!=='up') return false;
      if (step==='lid') return dy<=-60;
      if (step==='paper') return Math.hypot(dx,dy)>=70;
      if (step==='laces') return Math.abs(dx)>=40;
      if (side) return Math.hypot(input.x-sidex(side),input.y-352)<=(step==='shoes'?28:54);
      if (step==='hair') return Math.hypot(input.x-590,input.y-236)<=82;
      if (step==='wings'||step==='back') return Math.hypot(input.x-590,input.y-431)<=78;
      return Math.hypot(input.x-590,input.y-375)<=120;
    });
    if (step==='lid'||step==='paper') {
      const dx=s.point.x-s.origin.x,dy=s.point.y-s.origin.y;
      const ratio=step==='lid'?-dy/60:Math.hypot(dx,dy)/70;
      hinge.seek(s.phase==='move'?Math.max(0,Math.min(1,ratio)):0);
    } else if (s.phase==='move'&&!ui.prop.childElementCount) {
      const art=svgNode(side?fittingLimbSvg(ui.preview(),ui.content,item,side,'piece'):renderItemIconSVG(item,78));
      art.setAttribute('width','78');art.setAttribute('height','78');ui.prop.append(art);
    }
    if (s.phase==='tap'||s.phase==='up') {
      if (contact.data) advance(side); else miss(side);
    }
  });
  draw(); motion.openStorage(center,true);
}
