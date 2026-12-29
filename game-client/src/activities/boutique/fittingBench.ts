import type { BoutiqueContext } from '../../scenes/boutique/context';
import { h, svgGroup, svgNode } from '../../ui/dom';
import { bilingual } from '../../ui/education/bilingual';
import { candyBtn, hasOpenModal } from '../../ui/feedback';
import { createFirstPersonHands } from '../../ui/interaction/firstPersonHands';
import { bindWorkbenchPointer, type WorkbenchPointerSample } from '../../ui/interaction/workbenchPointer';
import { createWorkbenchMotion } from '../../ui/motion/motionTimeline';
import { ORIENTATION_PAUSE_EVENT } from '../../ui/platform/orientationGuard';
import { SceneScope } from '../../ui/scope';

/** Shared rack / mirror capture, art and motion have the same logical coordinate system. */
export function fittingBench(ctx:BoutiqueContext,name:string,en:string,zh:string) {
  const scope=new SceneScope();
  const unlock=ctx.closeup();
  ctx.setWorldCovered?.(true);
  const close=ctx.scope.own(()=>scope.dispose());
  const label=(a:string,b:string)=>bilingual(a,b,ctx.game.s.settings.languageMode);
  const exit=candyBtn(label('Back','返回'),'cream',close,{'data-boutique-close':name});
  const title=h('h2',null,label(en,zh));
  const left=h('div',{class:'btq-palette'});
  const right=h('div',{class:'btq-options'});
  const center=h('div',{class:'btq-object'});
  const bottom=h('div',{class:'btq-controls'});
  const world=svgNode('<svg viewBox="0 0 1180 820" class="btq-hand-world" aria-hidden="true"></svg>');
  const root=h('section',{class:'btq-bench btq-'+name,role:'dialog','aria-label':en,'data-boutique-view':name},
    h('header',null,title,exit),left,center,right,bottom,world);
  ctx.stage.append(root);
  let clock=0;
  let action:(s:WorkbenchPointerSample)=>void=()=>undefined;
  let hold:((source:string)=>void)|undefined;
  const motion=createWorkbenchMotion(root,scope,()=>clock);
  const hands=createFirstPersonHands(world,ctx.game.s.profile,ctx.game.content);
  const prop=svgGroup('');
  world.insertBefore(prop,hands.frontLayer);
  hands.release();
  const active=()=>scope.active&&ctx.active();
  const pointer=bindWorkbenchPointer(world,scope,{
    inputRoot:root,clock:()=>clock,enabled:()=>active()&&!hasOpenModal(),
    resolveSource:target=>target?.closest<HTMLElement>('[data-grab]')?.dataset.grab,
    allowLongPress:source=>!!hold&&source.startsWith('clip:'),
    onLongPress:source=>hold?.(source),
    onSample:s=>{
      if (s.phase==='hold') return;
      if (s.phase==='move') {
        hands.pose({...s.point,pose:'pinch'},undefined,s.origin.x<590);
        prop.setAttribute('transform',`translate(${s.point.x-36} ${s.point.y-12})`);
      } else if (s.phase!=='down') {hands.release();prop.replaceChildren();}
      action(s);
    },
  });
  scope.own(ctx.runtime.onTick(dt=>{clock+=dt;pointer.tick();motion.seek();}));
  scope.own(()=>{hands.dispose();root.remove();ctx.game.voice.stop();unlock();ctx.setWorldCovered?.(false);});
  scope.listen(window,ORIENTATION_PAUSE_EVENT,close);
  scope.listen(window,'keydown',event=>{
    if (event.key==='Escape'&&!hasOpenModal()) {event.preventDefault();close();}
  });
  scope.listen(root,'click',event=>{
    const source=(event.target as Element)?.closest<HTMLElement>('[data-grab]')?.dataset.grab;
    if (!source || event.detail!==0 || !active()) return;
    const point={x:0,y:0};
    action({phase:'tap',source,point,origin:point,at:clock,dragging:false});
  });
  return { scope,close,active,root,left,right,center,bottom,title,label,prop,motion,
    preview:ctx.preview,content:ctx.game.content,
    onSample:(fn:typeof action)=>{action=fn;},onHold:(fn:typeof hold)=>{hold=fn;},
    get clock(){return clock;} };
}
