import { openSewingDrawer } from '../../ui/interaction/sewingDrawer';
import { BASKET_LIMIT } from '../../core/interaction/tryOn';
import { buildCheckoutPackingPlan, physicalOfSave, resolveFashionMaterial, stacksAtPickupCounter } from '../../core/inventory/inventory';
import { renderSkuThumbnailSVG } from '../../renderers/fixtures/marketFixtures';
import { renderItemIconSVG } from '../../renderers/inventory/items';
import { wrappedGiftSvg } from '../../renderers/boutique/boutiqueScene';
import type { BoutiqueContext } from '../../scenes/boutique/context';
import { h, mount, svgNode } from '../../ui/dom';
import { bilingual } from '../../ui/education/bilingual';
import { candyBtn, motionOn, openModal, showSuccessToast, toast } from '../../ui/feedback';
import { coinIcon } from '../../ui/kit';
import { createKeyframeSampler } from '../../ui/motion/workbenchMotion';
import { SceneScope } from '../../ui/scope';
import { activeOperation, cancelShopOperation, startShopOperation } from '../../ui/scene/service/shopOperation';
import { openTransferView } from '../inventory/transferView';
import { openCheckoutCounter } from '../supermarket/checkoutCounter';
import type { Shopping } from './shopping';

const shopId='boutique';
const labelFor=(ctx:BoutiqueContext)=>(en:string,zh:string)=>bilingual(en,zh,ctx.game.s.settings.languageMode);

/** Nothing in this animation can settle an order. It runs only after an accepted receipt. */
function wrapGift(ctx:BoutiqueContext,showReceipt:(gift:SVGSVGElement)=>void) {
  const art=svgNode(wrappedGiftSvg());
  const tag=art.querySelector<SVGGElement>('[data-wrap-tag]')!;
  const scissors=art.querySelector<SVGGElement>('[data-wrap-scissors]')!;
  const blades=Array.from(art.querySelectorAll<SVGGElement>('[data-blade]'));
  const scope=new SceneScope();
  const close=ctx.scope.own(()=>scope.dispose());
  const finish=()=>{
    if (!scope.active) return;
    close();
    tag.remove(); scissors.remove();
    if (ctx.active()) showReceipt(art);
  };
  if (!motionOn()) {finish();return;}
  const unlock=ctx.closeup();
  const card=h('button',{class:'btq-wrap',type:'button','aria-label':'Open gift · 打开礼盒'},art);
  ctx.stage.append(card);
  const cut=createKeyframeSampler(680,[{phase:0,value:20},{phase:.35,value:0},{phase:.7,value:15},{phase:1,value:15}]);
  const drop=createKeyframeSampler(680,[{phase:0,value:0},{phase:.35,value:0},{phase:1,value:148}]);
  scope.own(()=>{cut.dispose();drop.dispose();card.remove();unlock();});
  scope.listen(card,'click',finish);
  let elapsed=0;
  scope.own(ctx.runtime.onTick(dt=>{
    elapsed+=dt;
    if (!motionOn() || elapsed>=680) {finish();return;}
    const angle=cut.sample(elapsed,true), y=drop.sample(elapsed,true);
    blades.forEach(b=>b.setAttribute('transform',`rotate(${Number(b.dataset.blade)*angle} 226 36)`));
    scissors.setAttribute('transform','translate('+y+' 10)');
    tag.setAttribute('transform','translate(0 '+y+')');
  }));
}

export function openMaterials(ctx:BoutiqueContext,shop:Shopping) {
  openSewingDrawer(ctx.game, {
    quantity:id=>shop.basket.quantity(id),
    take:item=>ctx.addMaterial(item.id,1),
    putBack:item=>{shop.basket.remove(item.id,1);ctx.refresh();},
  });
}

export function openPickup(ctx:BoutiqueContext) {
  openTransferView(ctx.game,{rightEndpoint:{kind:'pickup_counter',mapId:shopId},
    rightTitleEn:'Pickup & packing',rightTitleZh:'打包领取台',onChanged:ctx.refresh});
}
export function needsPickup(ctx:BoutiqueContext) {
  return stacksAtPickupCounter(physicalOfSave(ctx.game.s),shopId).length>0;
}

export function openCheckout(ctx:BoutiqueContext,shop:Shopping,bagOnly=false) {
  const {game}=ctx;
  const {basket,trial}=shop;
  const label=labelFor(ctx);
  const body=h('div',{class:'btq-tags','data-boutique-order':''});
  let busy=false;
  let usePickup=false;
  const receipt=openModal({titleContent:label(bagOnly?'Ribbon bag':'Checkout',bagOnly?'丝带购物袋':'结账'),
    content:body,kind:'catalog'});
  const pack=()=>buildCheckoutPackingPlan(physicalOfSave(game.s),basket.items,
    {mapId:shopId,usePickupCounter:usePickup});
  function review() {
    basket.reprice();
    const packing=pack();
    const actions=[];
    mount(body,...basket.items.map(line=>{
      const item=game.content.item(line.id);
      return h('div',{class:'btq-order-line','data-boutique-line':line.id},
        item?svgNode(renderItemIconSVG(item,56)):svgNode(renderSkuThumbnailSVG(line.id,resolveFashionMaterial(line.id)?.icon,56)),
        label(line.en,line.zh),h('strong',{'aria-label':`${line.qty} × ${line.price} 星星币`},`${line.qty} × `,coinIcon(14),line.price),
        candyBtn(label('Remove','放回'),'cream',()=>{
          if (busy) return;
          basket.remove(line.id); usePickup=false; review(); ctx.refresh();
        }));
    }));
    if (basket.size===0) body.append(label('Choose a style at the racks.','去衣架上选几件喜欢的吧。'));
    const missing=trial.missing.filter(item=>!basket.has(item.id));
    if (missing.length) actions.push({label:label(`Add this look (${missing.length})`,'加入缺少的单品'),keepOpen:true,
      onClick:()=>{
        if (busy) return;
        if (missing.length+basket.size>BASKET_LIMIT) {toast('Make room first · 请先腾出位置','gentle');return;}
        missing.forEach(item=>basket.add(item)); review(); ctx.refresh();
      }});
    if (!bagOnly && basket.size) {
      if (!packing.fits) {
        body.append(label('Your bags are full.','随身包放不下啦。'));
        actions.push({label:label('Use pickup counter','寄放在领取台'),keepOpen:true,
          onClick:()=>{usePickup=true;review();}});
      } else {
        if (usePickup) body.append(label('Collect supplies at this counter.','买好后就在这里领取材料。'));
        actions.push({label:label(`Pay ${basket.total}`,`支付 ${basket.total} 币`),variant:'pink' as const,
          keepOpen:true,onClick:()=>void pay()});
      }
    }
    receipt.setActions(actions);
  }
  async function pay() {
    if (busy || !basket.size) return;
    if (basket.reprice()) {review(); toast('New prices · 价格更新了，请重新看看','gentle');return;}
    const packing=pack();
    if (!packing.fits) {review();return;}
    busy=true;
    const held=activeOperation(game,shopId);
    const request=held?.business==='boutique_checkout' ? {ok:true as const,operation:held}
      : await startShopOperation(game,shopId,'shopping','boutique_checkout');
    busy=false;
    if (!ctx.active()) return;
    if (!request.ok) { toast(request.messageZh,'gentle');return; }
    const op=request.operation;
    if (!receipt.el.isConnected) {void cancelShopOperation(game,shopId,op.operationId);return;}
    receipt.close();
    game.speakActionSpeech('boutique-actions-checkout-1');
    const orderId=basket.orderId;
    openCheckoutCounter(game,{mode:'customer',scene:shopId,shopNameEn:'Starry Fashion House',shopNameZh:'星光时尚馆',
      bossNameEn:'Iris',bossNameZh:'艾莉',items:basket.items,orderId,
      ...(packing.totalPortableUnits>0?{packing}:{}),receiptOnly:true,
      onCancel:()=>{if (ctx.active()) void cancelShopOperation(game,shopId,op.operationId);},
      onComplete:()=>{
        if (!ctx.active() || basket.orderId!==orderId) return;
        basket.clear(); ctx.refresh();
        const next=trial.wearOwned(game.s.profile.outfit,shop.owned);
        wrapGift(ctx,art=>{
          const gift=h('div',{class:'btq-gift'},art,
            label('All wrapped up!','剪下吊牌，打好蝴蝶结啦！'));
          const done=openModal({kind:'reward',titleContent:label('Thank you!','谢谢光临！'),content:gift});
          done.setActions([
            {label:label('Keep it','收好'),variant:'mint'},
            ...(JSON.stringify(next)!==JSON.stringify(game.s.profile.outfit)?[{
              label:label('Wear now','现在穿'),keepOpen:true,onClick:async()=>{
                if (busy || !ctx.active()) return;
                busy=true;
                try {
                  const ok=await game.do({type:'setOutfit',subject:'self',outfit:next});
                  if (!ctx.active()) return;
                  if (ok) {done.close();ctx.refresh();showSuccessToast('New look · 换好啦！');}
                  else toast('Your clothes are safe. Try dressing again. · 已经收好，可以再试穿一次。','gentle');
                } finally {busy=false;}
              },
            }]:[]),
          ]);
        });
      }});
  }
  review();
}
