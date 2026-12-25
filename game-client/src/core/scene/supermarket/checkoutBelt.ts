/**
 * 收银台传送带推进规则（纯逻辑，零 DOM）。
 *
 * 台面从左往右：左侧传送带放商品 → 商品随传送带向右滚到老板凹位旁的扫码位 → 扫码计数 → 继续向右到打包端离带。
 * 由场景可见时钟 / runtime.onTick 驱动（只推 transform，不改价格与经济结算，金额仍走 startRealCheckout / economyGateway）。
 */

export const CHECKOUT_BELT_SCAN_PROGRESS = 0.68;
export const CHECKOUT_BELT_EXIT_PROGRESS = 0.97;

/** 商品在台面上的局部 X 起止（相对 CHECKOUT_STATION 原点 at.x）：从传送带左端滚到 POS 旁打包端，扫码进度 0.68 恰好经过扫码台 */
export const CHECKOUT_BELT_ITEM_FROM_X = -100;
export const CHECKOUT_BELT_ITEM_TO_X = 72;
export const CHECKOUT_BELT_ITEM_Y = -81;

export function checkoutBeltItemLocalX(progress: number): number {
  const p = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
  return CHECKOUT_BELT_ITEM_FROM_X + (CHECKOUT_BELT_ITEM_TO_X - CHECKOUT_BELT_ITEM_FROM_X) * p;
}

export interface CheckoutBeltItemSpec {
  readonly key: string;
  readonly skuId: string;
  readonly icon: string;
  readonly artwork: string;
  /** 单件真实单价（可选，传入后 POS 按已扫商品真实价格累加，不再按件数等比估算） */
  readonly price?: number;
}

export interface CheckoutBeltItem extends CheckoutBeltItemSpec {
  readonly progress: number;
  readonly scanned: boolean;
}

export interface CheckoutBeltState {
  readonly items: readonly CheckoutBeltItem[];
  readonly slatPhase: number;
  readonly scanned: number;
  readonly totalToScan: number;
  /** 已经扫过码的商品单价累计（不含环保袋等非商品附加费，末件扫完后由场景显示含附加费的订单总额） */
  readonly scannedValue: number;
}

export function createCheckoutBeltState(): CheckoutBeltState {
  return { items: [], slatPhase: 0, scanned: 0, totalToScan: 0, scannedValue: 0 };
}

/** 把这一单商品依次摆上传送带左端（相邻留出不重叠间距）。 */
export function startCheckoutBelt(
  items: readonly CheckoutBeltItemSpec[],
  prevSlatPhase = 0,
  spacing?: number,
): CheckoutBeltState {
  // FIFO：先放上来的排在前方（progress 更大、离扫码位更近），按放入顺序依次过扫码位，与小票逐行相加顺序一致；
  // 默认间距同时保证最大起始 progress <= 0.48 < 0.68，每件都真实滚到扫码位才计一次。
  const n = Math.max(1, items.length);
  const gap = spacing ?? Math.min(0.12, 0.48 / Math.max(1, n - 1));
  return {
    items: items.map((spec, i) => ({ ...spec, progress: (n - 1 - i) * gap, scanned: false })),
    slatPhase: ((prevSlatPhase % 16) + 16) % 16,
    scanned: 0,
    totalToScan: items.length,
    scannedValue: 0,
  };
}

/** 推进 dtMs：active = false（未扫码作业 / 暂停）时物品停在带上不前进。 */
export function stepCheckoutBelt(state: CheckoutBeltState, dtMs: number, active: boolean): CheckoutBeltState {
  const dt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 0;
  if (!active || dt <= 0) return state;
  const slatPhase = (state.slatPhase + dt * 0.022) % 16;
  let scanned = state.scanned;
  let scannedValue = state.scannedValue;
  const next: CheckoutBeltItem[] = [];
  for (const item of state.items) {
    // 传送带匀速滚动（每件过带约 3.8 秒），已扫过且在前方拥挤时隔开距离由初始间距保证
    const progress = Math.min(1.2, item.progress + dt * 0.00026);
    let isScanned = item.scanned;
    if (!isScanned && progress >= CHECKOUT_BELT_SCAN_PROGRESS) {
      isScanned = true;
      scanned += 1;
      scannedValue += item.price ?? 0;
    }
    if (progress < CHECKOUT_BELT_EXIT_PROGRESS) next.push({ ...item, progress, scanned: isScanned });
  }
  return { items: next, slatPhase, scanned, totalToScan: state.totalToScan, scannedValue };
}
