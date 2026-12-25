import { isFreeToUse, isPurchasable } from '../../../../shared/actor/clothing';
import {
  FASHION_MATERIAL_NAMES, fashionMaterialPrice, isFashionMaterialId, type FashionMaterialId,
} from '../../../../shared/actor/fashionDesign';
import { BASKET_LIMIT, TryOnSession, rackOf } from '../../core/interaction/tryOn';
import { equippedBagsViewOfSave, isWearableHandheldId, physicalOfSave, WEARABLE_BAG_SKIN_MAP } from '../../core/inventory/inventory';
import { makeId } from '../../core/rng';
import { worldClock } from '../../core/scene/clock/worldClock';
import type { ItemDef } from '../../core/types';
import type { Game } from '../../game';
import type { CharacterEquippedBagsView } from '../../renderers/inventory/bagArt';
import { showSuccessToast, toast } from '../../ui/feedback';
import type { CheckoutItem } from '../supermarket/checkoutCounter';

export const fashionPrice = (id: FashionMaterialId): number =>
  fashionMaterialPrice(id, worldClock.settings.fashion.materialPrices);

export function owns(game: Game, item: ItemDef) {
  return isFreeToUse(item) || game.s.inventory.ownedItems.includes(item.id)
    || game.content.fashionItems().some(piece => piece.id === item.id);
}

/** The basket is independent of the rail and the preview. Only the receipt settles an order. */
export class FashionBasket {
  private readonly goods = new Map<string, CheckoutItem>();
  private key?: string;
  get size() { return this.goods.size; }
  get orderId() { return this.key ??= makeId('btq'); }
  get items() { return Array.from(this.goods.values(), item => ({ ...item })); }
  get total() { let result = 0; for (const line of this.goods.values()) result += line.price * line.qty; return result; }
  has(id:string) { return this.goods.has(id); }
  quantity(id:string) { return this.goods.get(id)?.qty??0; }
  add(item:ItemDef):boolean {
    if (!rackOf(item) || !isPurchasable(item) || this.goods.has(item.id) || this.size >= BASKET_LIMIT) return false;
    this.goods.set(item.id,{ kind:'item', id:item.id, en:item.en, zh:item.zh, price:item.price, qty:1 });
    this.key = undefined;
    return true;
  }
  addMaterial(id:string, qty:number):boolean {
    if (!isFashionMaterialId(id) || !Number.isSafeInteger(qty) || qty < 1) return false;
    const old = this.goods.get(id);
    if (!old && this.size >= BASKET_LIMIT) return false;
    const amount = (old?.qty ?? 0) + qty;
    if (amount > 10) return false;
    const [en,zh] = FASHION_MATERIAL_NAMES[id];
    this.goods.set(id,{ kind:'material',id,en,zh,qty:amount,price:fashionPrice(id) });
    this.key = undefined;
    return true;
  }
  reprice():boolean {
    let changed = false;
    for (const line of this.goods.values()) {
      if (line.kind !== 'material' || !isFashionMaterialId(line.id)) continue;
      const price = fashionPrice(line.id);
      if (line.price !== price) { line.price = price; changed = true; }
    }
    if (changed) this.key = undefined;
    return changed;
  }
  remove(id:string,quantity?:number) {
    const line=this.goods.get(id);
    if (!line || (quantity!==undefined && (!Number.isSafeInteger(quantity)||quantity<1))) return;
    if (quantity!==undefined && quantity<line.qty) line.qty-=quantity;
    else this.goods.delete(id);
    this.key=undefined;
  }
  clear() { this.goods.clear(); this.key = undefined; }
}

export function createShopping(game:Game, refresh:()=>void) {
  const basket = new FashionBasket();
  const owned = new Set([...game.s.inventory.ownedItems,...game.content.fashionItems().map(item=>item.id)]);
  let physical = physicalOfSave(game.s);
  const trial = new TryOnSession({
    get look() { return game.s.profile; },
    get physical() { return physical; }, item:id => game.content.item(id),
    owned, get petAcc() {return game.s.pet.accessory;},
  });
  // Cache a read-only drawing projection. A ribbon bag is a shop prop only, never a BagInstance.
  let revision=game.s.inventory.physical?.revision;
  let projection=game.s.inventory.physical;
  let equipment:CharacterEquippedBagsView=equippedBagsViewOfSave(game.s);
  let ribbon: 'left_hand'|'right_hand'|undefined;
  let ribbonView:CharacterEquippedBagsView|undefined;
  let hanger:Partial<Record<'left'|'right',string>>|undefined;
  function sampleHand() {
    const {hands}=physical;
    if (hands.twoHandTool) return;
    if (!hands.right_hand && ribbon!=='right_hand') return 'right';
    if (!hands.left_hand && ribbon!=='left_hand') return 'left';
  }
  function updateHanger() {
    const sample=trial.held, hand=sampleHand();
    hanger=sample&&hand ? {[hand]:sample.id}:undefined;
  }
  function syncEquipment() {
    const next=game.s.inventory.physical;
    if (projection===next && revision===next?.revision) return;
    revision=next?.revision;projection=next;
    physical=physicalOfSave(game.s);
    equipment=equippedBagsViewOfSave(game.s);
    if (ribbon && (physical.hands[ribbon]||physical.hands.twoHandTool)) ribbon=undefined;
    ribbonView=undefined;
    trial.revalidate();
    updateHanger();
  }
  function takeRibbon() {
    syncEquipment();
    if (ribbon) return true;
    const {hands}=physical;
    if (hands.twoHandTool || (hands.left_hand||hanger?.left) && (hands.right_hand||hanger?.right)) {
      toast('Free one hand first · 先腾出一只手吧','gentle');return false;
    }
    ribbon=hands.left_hand||hanger?.left?'right_hand':'left_hand';
    ribbonView=undefined;
    game.speakActionSpeech('boutique-actions-bag-1');
    refresh();
    return true;
  }
  function putRibbonBack() {
    ribbon=undefined; ribbonView=undefined; refresh();
    game.speakActionSpeech('boutique-actions-bag-2');
  }
  function carried():CharacterEquippedBagsView {
    syncEquipment();
    if (!ribbon) return equipment;
    return ribbonView??={...equipment,[ribbon==='left_hand'?'leftHandBag':'rightHandBag']:{
      instanceId:'sample.ribbon',defId:WEARABLE_BAG_SKIN_MAP.bag_ribbon.defId,skinId:'bag_ribbon',
    }};
  }
  function synchronize() {
    syncEquipment();
    trial.revalidate();
    updateHanger();
    owned.clear();
    for (const id of game.s.inventory.ownedItems) owned.add(id);
    for (const piece of game.content.fashionItems()) owned.add(piece.id);
  }
  function finish(ok:boolean,message:string) {
    if (!ok) { toast(message,'gentle'); return false; }
    game.audio.click(); showSuccessToast('In your bag · 放进购物袋了');
    refresh(); return true;
  }
  function previewEquipment() {
    syncEquipment();
    const actual=equipment;
    const {grips}=trial.snapshot;
    function bag(id?:string) {
      const skin=id && WEARABLE_BAG_SKIN_MAP[id];
      return skin ? { defId:skin.defId,skinId:id,instanceId:'sample.'+id } : undefined;
    }
    const left=grips.left_hand,right=grips.right_hand;
    return {
      backBag:actual.backBag??bag(grips.back), leftHandBag:actual.leftHandBag??bag(left),rightHandBag:actual.rightHandBag??bag(right),
      leftHandheldId:actual.leftHandheldId??(left&&isWearableHandheldId(left)?left:undefined),
      rightHandheldId:actual.rightHandheldId??(right&&isWearableHandheldId(right)?right:undefined),
    };
  }
  return { basket, trial, owned, synchronize, previewEquipment, carried, takeRibbon, putRibbonBack, sampleHand,
    get hanger(){return hanger;},
    get hasRibbon(){return !!ribbon;},
    addItem(item: ItemDef) {
      const actual = game.content.item(item.id);
      if (!actual || owns(game,actual)) return finish(false,'Already yours · 已经拥有了');
      return finish(basket.add(actual),basket.has(item.id) ? 'One of each · 购物袋里已经有啦' : 'Bag full · 购物袋装满啦');
    },
    addMaterial(id:string, quantity:number) {
      return finish(basket.addMaterial(id,quantity),'Bag full · 每种最多十件，购物袋最多十二种');
    },
    dispose() { trial.discardSamples(); basket.clear(); },
  };
}
export type Shopping = ReturnType<typeof createShopping>;
