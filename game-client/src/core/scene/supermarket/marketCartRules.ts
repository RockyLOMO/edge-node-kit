/**
 * 顾客购物车 / 补货手推车的玩家使用资格（纯规则，零 DOM）。
 *
 * 图2 校验：员工（不论当前是采购帮手、补货理货员还是收银员岗位）在职期间不得借、推顾客购物车；
 * 补货手推车只允许「补货理货员（stock_clerk）」岗位使用。顾客在正常借还后推车不受此限。
 */

import { shelfKind, type MarketShelfItem } from '../../inventory/shopCatalog';
import { stockRevision, takeStock, type StockRecord } from '../../interaction/stockTransfer';
import { applyCountedTransfer, type CountedCartLine } from '../interaction/containerTransfer';

export const MAX_CART_ITEMS = 24;
export const MAX_PER_SKU = 5;

export interface ShelfPickup {
  readonly item: MarketShelfItem;
  readonly loanId: number | undefined;
  readonly stockVersion: number;
}

export function shelfLine(item: MarketShelfItem): Omit<CountedCartLine, 'qty'> {
  const kind = shelfKind(item);
  return { key: kind + ':' + item.id, sku:item.id, kind, unitPrice:item.price, en:item.en, zh:item.zh, icon:item.icon, color:item.color };
}

/** Local shopping session only. The order and the player's owned inventory are untouched. */
export function transferShelfToCart(
  request: ShelfPickup, qty: number,
  current: {
    role: 'customer' | 'employee'; loanId: number | undefined; parked: boolean;
    open: boolean; busy: boolean; shelf: StockRecord; cart: ReadonlyMap<string, CountedCartLine>;
  },
): { ok: true; lines: Map<string, CountedCartLine> } | { ok: false; reason: 'cart' | 'busy' | 'changed' | 'empty' | 'full' } {
  const { item, loanId, stockVersion } = request;
  if (!canPlayerPushShoppingCart(current.role, current.loanId !== undefined, current.parked) || loanId !== current.loanId)
    return { ok: false, reason: 'cart' };
  if (!current.open || current.busy) return { ok: false, reason: 'busy' };
  if (!current.shelf[item.id]) return { ok: false, reason: 'empty' };
  if (stockVersion !== stockRevision(current.shelf, item.id)) return { ok: false, reason: 'changed' };
  const result = applyCountedTransfer(current.cart, {
    kind: 'counted', direction: 'shelf_to_cart',
    line: shelfLine(item),
    deltaQty: qty, maxPerSku: MAX_PER_SKU, maxTotalItems: MAX_CART_ITEMS,
  });
  if (!result.ok || !result.data) return { ok: false, reason: 'full' };
  if (!takeStock(current.shelf, item.id, qty)) return { ok: false, reason: 'changed' };
  return { ok: true, lines: result.data.lines };
}

export interface CartRuleOk {
  readonly ok: true;
}

export interface CartRuleDeny {
  readonly ok: false;
  readonly code: 'EMPLOYEE_NO_CART' | 'ALREADY_HAS_CART' | 'CART_PICKUP_BUSY' | 'RESTOCK_TROLLEY_STOCK_CLERK_ONLY' | 'CUSTOMER_ONLY';
  readonly messageEn: string;
  readonly messageZh: string;
}

export type CartRuleVerdict = CartRuleOk | CartRuleDeny;

export const EMPLOYEE_NO_CART_TEXT = {
  messageEn: "Staff on shift don't push shopping carts! Finish your shift first.",
  messageZh: '员工上班期间不能推顾客购物车哦，下班换回便装后再借车吧！',
} as const;

export function canPlayerBorrowShoppingCart(state: {
  readonly role: 'customer' | 'employee';
  readonly hasCart: boolean;
  readonly cartPickupActive?: boolean;
}): CartRuleVerdict {
  if (state.role === 'employee') return { ok: false, code: 'EMPLOYEE_NO_CART', ...EMPLOYEE_NO_CART_TEXT };
  if (state.cartPickupActive) {
    return {
      ok: false,
      code: 'CART_PICKUP_BUSY',
      messageEn: 'Already getting a cart.',
      messageZh: '正在推购物车过来，请稍等一下～',
    };
  }
  if (state.hasCart) {
    return {
      ok: false,
      code: 'ALREADY_HAS_CART',
      messageEn: 'You already have a cart.',
      messageZh: '你已经推着一辆购物车啦～',
    };
  }
  return { ok: true };
}

/** 场景是否允许此刻以推购物车动作前进（供 gateProvider.pushingCart 使用，保证员工不会进入推车步态） */
export function canPlayerPushShoppingCart(role: 'customer' | 'employee', hasCart: boolean, cartParked: boolean): boolean {
  return role === 'customer' && hasCart && !cartParked;
}

export function canPlayerUseRestockTrolley(state: {
  readonly role: 'customer' | 'employee';
  readonly job: string | null;
}): CartRuleVerdict {
  if (state.role !== 'employee') {
    return {
      ok: false,
      code: 'CUSTOMER_ONLY',
      messageEn: 'The restock trolley is for staff only.',
      messageZh: '补货手推车仅供员工使用哦！',
    };
  }
  if (state.job !== 'stock_clerk') {
    return {
      ok: false,
      code: 'RESTOCK_TROLLEY_STOCK_CLERK_ONLY',
      messageEn: 'Only a Stock Clerk uses the restock trolley. Pick Stock Clerk at Leo first!',
      messageZh: '补货手推车只有「补货理货员」岗位能用哦，先找阿阳老板选补货理货员吧！',
    };
  }
  return { ok: true };
}
