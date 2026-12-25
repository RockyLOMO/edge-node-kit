import {
  FASHION_BOUTIQUE_CATALOG, fashionRoleSteps, fashionPayableWage,
  validateFashionAdvance, type FashionDailyQuota, type FashionEvidence, type FashionJob,
} from '../../../../shared/service/fashionWork';
import { FASHION_ROLE_IDS } from '../../../../shared/service/service-contracts';
import { FASHION_POSTS } from '../../core/service/fashionPosts';
import { fashionSession } from '../../core/service/venues/boutique';
import { worldClock } from '../../core/scene/clock/worldClock';
import { BOUTIQUE_BY_ID } from '../../core/scene/boutique/boutiqueMap';
import { decomposeCoinsToWallet } from '../../core/economy/currency';
import { subjectLook } from '../../core/education/quests';
import { sampleRequest, pickSample } from '../../core/interaction/fashionOrder';
import { trialLook } from '../../core/interaction/tryOn';
import type { ItemDef } from '../../core/types';
import { economyGateway } from '../../storage/economyGateway';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { candyBtn, showSuccessToast, toast } from '../../ui/feedback';
import { h, mount, svgNode } from '../../ui/dom';
import { coinIcon } from '../../ui/kit';
import { renderCharacterSVG } from '../../renderers/actor/character';
import { openCheckoutCounter } from '../supermarket/checkoutCounter';
import { fittingBench } from './fittingBench';
import { pausePublicShow } from './stageSession';
import { openDesignStudio } from './designStudio';
import { openPhoto } from './photo';
import { openWorkBench } from './workBench';
import './work.css';

type Session = ReturnType<typeof fashionSession>;
type WorkOwner = Pick<BoutiqueContext,'scope'|'active'|'moveStockCart'> & { host: Pick<BoutiqueContext['host'],'on'> };

/** The host clears session.job before a cancellation event. The visit retains its own receipt id. */
export function watchWorkOrder(ctx: WorkOwner, taskId: string, onRelease: () => void) {
  const controller = new AbortController();
  let settled = false, cartOut = false;
  let moving: Promise<boolean> | undefined;
  const moveCart = (out: boolean): Promise<boolean> => {
    if (moving || controller.signal.aborted || settled || !ctx.active()) return Promise.resolve(false);
    if (cartOut === out) return Promise.resolve(true);
    moving = ctx.moveStockCart(out).then(ok => {
      if (ok) cartOut = out;
      return ok;
    }).finally(() => { moving = undefined; });
    return moving;
  };
  const unbind = ctx.host.on(event => {
    if (event.taskId !== taskId) return;
    if (event.type === 'expired' || event.type === 'cancelled' || event.type === 'released') release();
  });
  const release = ctx.scope.own(() => {
    unbind();
    if (!settled) controller.abort();
    onRelease();
    // A cancellation while the trolley is crossing the doorway must await that movement.
    const returnCart = () => {
      if (cartOut && ctx.scope.active && ctx.active()) void ctx.moveStockCart(false);
    };
    if (moving) void moving.then(returnCart);
    else returnCart();
  });
  return { taskId, signal: controller.signal, moveCart, settle() { settled = true; release(); } };
}

interface Visit {
  session: Session;
  order?: ReturnType<typeof watchWorkOrder>;
  recovering: boolean;
  action: boolean;
  waiting: boolean;
  samples: string[];
  misses: number;
  ownedGuest?: string;
  quota?: FashionDailyQuota;
}
const visits = new WeakMap<BoutiqueContext,Visit>();
export const workSignal = (ctx:BoutiqueContext) => visits.get(ctx)?.order?.signal;
const stepOf = (job:FashionJob) => fashionRoleSteps(job.role)[job.sequence];
const current = (ctx:BoutiqueContext,job:FashionJob) => {
  const visit=visits.get(ctx);
  return ctx.active() && visit?.session.job === job && visit.order?.taskId===job.jobId;
};
const labelError = (e:unknown) => e instanceof Error ? e.message : 'Try again · 请重试';

function requestText(job:FashionJob) {
  const r=job.requirements;
  return stepOf(job)?.kind==='pick' && (r.kind==='guide' || r.kind==='stylist') ? sampleRequest(r) : stepOf(job)?.labelEn ?? 'Back to checkout.';
}

function taskHint(job:FashionJob) {
  const r=job.requirements;
  if (job.stage==='ready') return 'Checkout · 到收银台交单';
  const step=stepOf(job);
  if (!step) return 'Check the order · 请查看工单';
  if (step.kind==='pick' && (r.kind==='guide' || r.kind==='stylist')) return requestText(job);
  if (step.id==='hang_hooks') return 'Stockroom · Find the three hooks · 找到仓库三个挂衣钩';
  if ('roomIndex' in r && step.id!=='make_design') return step.labelEn+' · '+step.labelZh+' '+(r.roomIndex+1);
  return step.labelEn+' · '+step.labelZh;
}

function showHint(ctx:BoutiqueContext,job:FashionJob) {
  if (!current(ctx,job)) return;
  toast(taskHint(job),'info',4300);
  ctx.game.speakAction(requestText(job));
}

function trackOrder(ctx:BoutiqueContext,visit:Visit,job:FashionJob) {
  if (!ctx.active() || visit.session.job!==job || visit.order) return;
  visit.order=watchWorkOrder(ctx,job.jobId,()=>clearVisit(ctx,visit));
}

function clearVisit(ctx:BoutiqueContext,visit:Visit) {
  visit.order=undefined;
  if (visit.ownedGuest && (!ctx.guestId() || ctx.guestId()===visit.ownedGuest)) {
    ctx.guestPose();
    ctx.releaseGuest();
  }
  visit.ownedGuest=undefined;
  visit.samples.length=0;
  visit.misses=0;
  visit.waiting=false;
  ctx.parkPet(false);
  if (ctx.active()) ctx.refresh();
}

async function guestArrival(ctx:BoutiqueContext,job:FashionJob) {
  const v=visits.get(ctx)!;
  if (job.requirements.kind==='stock') return true;
  if (!current(ctx,job) || v.waiting || v.ownedGuest && v.ownedGuest!==job.customerId) return false;
  if (ctx.guestId()===job.customerId && v.ownedGuest) return true;
  pausePublicShow.get(ctx)?.();
  if (ctx.guestPending() && !v.ownedGuest) return false;
  v.waiting=true;
  v.ownedGuest=job.customerId;
  const npc=ctx.game.content.npcs.get(job.customerId);
  toast('Waiting for '+(npc?.en ?? 'a customer')+' · 等客人到店','info');
  try {
    const arrived=await ctx.requestGuest(job.customerId);
    if (!current(ctx,job) || !arrived || ctx.guestId()!==job.customerId) {
      if (current(ctx,job)) toast('Still waiting. Return to Work to retry. · 客人正在忙，回工作台重试。','gentle');
      return false;
    }
    return true;
  } finally { v.waiting=false; }
}

async function startVisit(ctx:BoutiqueContext, job:FashionJob) {
  if (!current(ctx,job)) return;
  ctx.parkPet(true);
  ctx.refresh();
  if (job.stage==='ready') { showHint(ctx,job); return; }
  // A recovered stock order needs its rail in the same physical bay as the accepted step.
  if (job.requirements.kind==='stock' && job.sequence>0) {
    const restored=await visits.get(ctx)!.order!.moveCart(true);
    if (!current(ctx,job) || !restored) return;
  }
  if (!await guestArrival(ctx,job) || !current(ctx,job)) return;
  if (ctx.station==='checkout' && ['cashier','pack'].includes(job.requirements.kind)) route(ctx,job);
  else showHint(ctx,job);
}

/** Projections are character-scoped. No guest, payment or progress is restored from a local draft. */
export function mountWork(ctx:BoutiqueContext) {
  if (visits.has(ctx)) return;
  const session=fashionSession(ctx.host);
  const visit:Visit={ session,recovering:true,action:false,waiting:false,samples:[],misses:0 };
  visits.set(ctx,visit);
  const owner=ctx.game.play;
  ctx.scope.own(()=>{ visits.delete(ctx); });
  void economyGateway.readProjection(ctx.game).then(projection=>{
    if (!ctx.active() || owner!==ctx.game.play || visits.get(ctx)!==visit) return;
    visit.quota=projection?.fashionDailyQuota;
    session.recover(projection?.fashionJob ?? null);
    const job=session.job;
    if (job) {
      trackOrder(ctx,visit,job);
      void startVisit(ctx,job);
    }
  }).catch(e=>{if (ctx.active()) toast(labelError(e),'gentle');}).finally(()=>{visit.recovering=false;});
}

async function advance(ctx:BoutiqueContext, job:FashionJob, evidence:FashionEvidence) {
  const v=visits.get(ctx)!;
  if (!current(ctx,job) || v.session.busy || v.action) return;
  const result=validateFashionAdvance({ role:job.role, requirements:job.requirements,stepId:job.steps[job.sequence],
    sequence:job.sequence+1,progress:job.progress,evidence });
  if (!result.ok) {
    v.misses++;
    ctx.game.audio.gentle();
    toast('Try again · '+result.error,'gentle');
    return;
  }
  v.action=true;
  try {
    const updated=await v.session.advance(evidence);
    if (!current(ctx,updated)) return;
    ctx.game.audio.pop();
    ctx.refresh();
    return updated;
  } catch (e) {
    if (ctx.active()) toast(labelError(e),'gentle');
    return;
  } finally { v.action=false; }
}

async function settle(ctx:BoutiqueContext,job:FashionJob) {
  const v=visits.get(ctx)!;
  if (!current(ctx,job) || job.stage!=='ready' || ctx.station!=='checkout' || v.action) return;
  v.action=true;
  try {
    const receipt=await v.session.settleCurrent();
    if (!ctx.active() || receipt.taskId!==job.jobId || receipt.stage!=='settled') return;
    v.order?.settle();
    const amount=receipt.rewardCoins;
    // The receipt's current quota is authoritative even for a capped or unpaid practice shift.
    v.quota=receipt.metadata?.daily as FashionDailyQuota|undefined;
    showSuccessToast(amount===undefined ? 'Order complete · 交单完成' : 'Paid '+amount+' coins · 到账 '+amount+' 币');
    return receipt;
  } catch (e) {
    if (ctx.active()) toast(labelError(e),'gentle');
    return;
  } finally { v.action=false; }
}

export function openWork(ctx:BoutiqueContext) {
  if (!ctx.active()) return;
  if (!visits.has(ctx)) mountWork(ctx);
  const v=visits.get(ctx)!;
  const {session}=v;
  if (session.busy || v.action || v.recovering) { toast('Checking your order… · 正在核对工单…','info'); return; }
  const currentJob=session.job;
  const ui=fittingBench(ctx,'work','My shift','来帮忙');
  const { label,center,bottom,close,active}=ui;
  const icons=['🛍️','👗','🧾','🧺','🎁','📸','🧵'];
  if (!currentJob) {
    const positions=h('div',{class:'work-posts'});
    const note=h('p',{role:'status'},label('Choose an apron.','挑一条围裙，来帮忙吧。'));
    center.append(positions);
    bottom.append(note);
    FASHION_ROLE_IDS.forEach((role,index)=>{
      const post=FASHION_POSTS[role];
      const rate=worldClock.settings.fashion.wages[role];
      const wage=v.quota?fashionPayableWage(rate,v.quota.paidCount,v.quota.paidTotal):undefined;
      const pay=wage===undefined?label('Up to '+rate+' coins','最多 '+rate+' 币'):
        wage===0?label('Practice','今天只练习'):label(wage+' coins','预计 '+wage+' 币');
      const button=candyBtn([h('span',{class:'work-apron'},icons[index]),label(post.en,post.zh),
        h('small',null,pay)], 'cream',async()=>{
          if (!active() || session.busy || session.job || v.action) return;
          pausePublicShow.get(ctx)?.();
          positions.inert=true;
          mount(note,label('Getting the order…','领取工单中…'));
          try {
            const job=await session.issue(role);
            trackOrder(ctx,v,job);
            if (!current(ctx,job)) return;
            ctx.refresh();
            if (!active()) return;
            close();
            await startVisit(ctx,job);
          } catch (e) {
            if (active()) { positions.inert=false; mount(note,labelError(e)); }
          }
        }, { 'data-work-role':role });
      positions.append(button);
    });
    return;
  }
  const job=currentJob;
  if (!current(ctx,job)) { close(); return; }
  ui.scope.listen(v.order!.signal,'abort',close);
  const npc=ctx.game.content.npcs.get(job.customerId);
  const post=FASHION_POSTS[job.role];
  const expected=v.quota?fashionPayableWage(job.wage,v.quota.paidCount,v.quota.paidTotal):job.wage;
  const paper=h('div',{class:'work-ticket','data-work-step':job.steps[job.sequence] ?? job.stage},
    h('strong',null,label(post.en,post.zh)),
    npc && job.requirements.kind!=='stock' ? svgNode(renderCharacterSVG(subjectLook(ctx.game.s,npc.id,ctx.game.content),ctx.game.content,{still:true})) : null,
    h('strong',null,taskHint(job)),h('small',{'aria-label':`${job.sequence} / ${job.steps.length} · ${expected} 星星币`},job.sequence+' / '+job.steps.length+' · ',coinIcon(14),expected));
  center.append(paper);
  bottom.append(candyBtn(label('Cancel order','取消工单'),'cream',async()=>{
    if (!current(ctx,job) || v.action || session.busy) return;
    try {
      await session.cancelCurrent();
    } catch (e) { if (active()) toast(labelError(e),'gentle'); }
  },{'data-work-cancel':''}),
  candyBtn(label('Listen','再听一次'),'cream',()=>ctx.game.speakEn(requestText(job))),
  candyBtn(job.stage==='ready'?label('Hand in','交单'):label('Continue','继续'),'gold',async()=>{
    if (!active() || !current(ctx,job)) return;
    close();
    if (job.stage==='ready') { await settle(ctx,job); return; }
    await startVisit(ctx,job);
  },{'data-work-continue':''}));
}

/** While fitting a guest, choosing a sample must never change personal gear or the shopping bag. */
export function takeWorkItem(ctx:BoutiqueContext, item:ItemDef):boolean {
  const v=visits.get(ctx);
  const job=v?.session.job;
  if (!v || !job) return false;
  const req=job.requirements;
  if (req.kind!=='guide' && req.kind!=='stylist') return false;
  if (stepOf(job)?.evidenceKind!=='item_ids' || v.action || !current(ctx,job)) { showHint(ctx,job);return true; }
  if (v.waiting || ctx.guestId()!==job.customerId || !v.ownedGuest) { toast('Wait for the guest · 请等客人到店','gentle'); return true; }
  const choice=pickSample(req,v.samples,item.id);
  if (!choice.accepted) {
    v.misses++;
    ctx.game.audio.gentle();
    ctx.game.speakEn(requestText(job));
    const hint=choice.hint;
    const match=hint && FASHION_BOUTIQUE_CATALOG.find(i=>i.slot===hint.slot && i.tags.includes(hint.color));
    const first=match && ctx.game.content.item(match.id);
    toast(v.misses<2 ? 'Listen again · 再听一听' : !hint ? 'Pick a different piece · 选一件能搭配的单品' :
      v.misses===2 || !first ? 'Look for '+hint.color+' '+hint.slot : first.en+' · '+first.zh,'gentle');
    return true;
  }
  if (!choice.complete && req.kind==='stylist') {
    v.samples=choice.selected;
    ctx.game.speakEn(item.en);
    showSuccessToast(item.en+' · '+v.samples.length+' / '+req.itemCount);
  } else {
    void advance(ctx,job,choice.selected).then(next=>{
      if (next) { v.samples.length=0;showHint(ctx,next); }
    });
  }
  return true;
}

async function deliver(ctx:BoutiqueContext,job:FashionJob,values:readonly number[]) {
  let next:FashionJob|undefined=job;
  while (next && current(ctx,next) && next.sequence<values.length) {
    next=await advance(ctx,next,values[next.sequence]);
  }
  if (next) showHint(ctx,next);
}

function cash(ctx:BoutiqueContext,job:FashionJob) {
  const r=job.requirements;
  if (r.kind!=='cashier') return;
  const { game }=ctx;
  const guest=game.content.npcs.get(job.customerId)!;
  const items=r.goods.map(row=>{
    const item=game.content.item(row.itemId)!;
    return { kind:'item' as const,id:item.id,qty:row.qty,price:row.price,en:item.en,zh:item.zh };
  });
  const signal=workSignal(ctx)!;
  const checkout=openCheckoutCounter(game,{
    mode:'work', receiptOnly:true, shop:'boutique',shopNameEn:'Fashion House',shopNameZh:'星光时尚馆',bossNameEn:'Iris',bossNameZh:'艾莉',
    customerNameEn:guest.en,customerNameZh:guest.name,orderId:job.jobId,items,customerPaid:decomposeCoinsToWallet(r.paid),
    customWorkSubmit:async ({changeGiven,commandId})=>{
      const values:Record<string,number>={quote_total:items.reduce((sum,i)=>sum+i.price*i.qty,0),collect_payment:r.paid,make_change:changeGiven};
      let next=visits.get(ctx)?.session.job;
      while (next && next.jobId===job.jobId && current(ctx,next) && next.stage!=='ready') {
        const value=values[next.steps[next.sequence]];
        if (value===undefined) break;
        next=await advance(ctx,next,value);
      }
      const receipt=next?.jobId===job.jobId && next.stage==='ready' && ctx.active() && await settle(ctx,next);
      if (receipt) return { ok:true, commandId:receipt.commandId };
      return { ok:false,commandId,retryable:true,offline:false,code:'UNCONFIRMED',messageEn:'Check the order again.',messageZh:'请重试原工单。' };
    },onComplete:()=>{if(ctx.active())ctx.refresh();},
    onCancel:()=>signal.removeEventListener('abort',checkout.close),
  });
  signal.addEventListener('abort',checkout.close,{once:true});
}

async function route(ctx:BoutiqueContext,job:FashionJob) {
  if (!current(ctx,job)) return;
  const r=job.requirements;
  const step=stepOf(job);
  if (!step) { showHint(ctx,job); return; }
  if (r.kind!=='stock' && (ctx.guestId()!==job.customerId || !visits.get(ctx)?.ownedGuest)) {
    if (!await guestArrival(ctx,job) || !current(ctx,job)) return;
  }
  const order=visits.get(ctx)!.order!;
  if (r.kind==='photographer') {
    void openPhoto(ctx,{ request:r, signal:order.signal, deliver:values=>void deliver(ctx,job,values) });
    return;
  }
  if (r.kind==='designer' && step.id==='make_design') {
    openDesignStudio(ctx,undefined,{design:r.design,signal:order.signal,complete:design=>void advance(ctx,job,design).then(next=>{if (next) showHint(ctx,next);})});
    return;
  }
  if (r.kind==='cashier' && step.id!=='scan_items') { cash(ctx,job); return; }
  if ('roomIndex' in r) {
    if (ctx.station!=='fitting'+(r.roomIndex+1)) { showHint(ctx,job); return; }
    const at=ctx.station;
    const unlock=ctx.closeup();
    let arrived=false;
    try { arrived=await ctx.guestWalk(at); } finally { unlock(); }
    if (!current(ctx,job) || !arrived || ctx.station!==at) return;
  }
  const look=subjectLook(ctx.game.s,job.customerId,ctx.game.content);
  const styled=(job.progress.selectedItemIds ?? []).reduce((worn,id)=>{
    const item=ctx.game.content.item(id);
    return item ? trialLook(worn,item):worn;
  },look);
  openWorkBench(ctx,job,styled,order.signal,async evidence=>{
    if (!current(ctx,job)) return;
    if (step.id==='receive_cart' || step.id==='return_cart') {
      const ok=await order.moveCart(step.id==='receive_cart');
      if (!ok || !current(ctx,job)) return;
    }
    const next=await advance(ctx,job,evidence);
    if (!next) return;
    if (step.id==='try_on_customer') ctx.guestPose(styled);
    if (next.stage==='ready') {
      if (r.kind==='stylist') {
        const unlock=ctx.closeup();
        try {
          for (const mark of ['backstage','opening','turn','finale','guest']) {
            if (!current(ctx,next) || !await ctx.guestWalk(mark)) break;
          }
        } finally { unlock(); }
      }
      if (current(ctx,next) && ctx.station==='checkout') openWork(ctx);
      else showHint(ctx,next);
      return;
    }
    if (r.kind==='stock') showHint(ctx,next);
    else void route(ctx,next);
  });
}

export function handleWorkStation(ctx:BoutiqueContext):boolean {
  const v=visits.get(ctx);
  const job=v?.session.job;
  if (!v || !job || !ctx.active()) return false;
  const station=ctx.station;
  if (station==='checkout') { openWork(ctx);return true; }
  const kind=BOUTIQUE_BY_ID.get(station)?.kind;
  if (kind==='door') return false;
  if (v.action || v.waiting || v.session.busy) {
    toast('Please wait · 请稍等','info');return true;
  }
  if (job.stage==='ready') { showHint(ctx,job);return true; }
  const r=job.requirements;
  const step=stepOf(job);
  if ((r.kind==='guide' || r.kind==='stylist') && step?.kind==='pick') {
    if (kind==='window') { showHint(ctx,job);return true; }
    if (kind && ['rack','gown','shoes','accessories','bags'].includes(kind)) return false;
  }
  if (r.kind==='stock' && (step.id==='hang_hooks' ? station==='stockHooks' : kind==='stock' || kind==='cart' || kind==='chest')
    || r.kind==='photographer' && (kind==='photo' || kind==='camera')
    || r.kind==='designer' && step.id==='make_design' && kind==='studio'
    || 'roomIndex' in r && step.id!=='make_design' && kind==='fitting') void route(ctx,job);
  else showHint(ctx,job);
  return true;
}
