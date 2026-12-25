import type { Vec2 } from '../../home/roomNav';
import { MARKET_STATION_LAYOUT } from './marketLayout';

/**
 * 购物车架固定槽位坐标（局部坐标，相对 cart_rack 设施原点）：
 * - slotFromFront = 0 是最前头车（左侧开口、把手向外）；
 * - 槽位坐标与当前车辆总数无关：后面叠放的车不会随总数变化整列重排跳动。
 */
export const MARKET_RACK_SLOT_PITCH = 11.5;
export const MARKET_RACK_LEAD_X = -34;
export const MARKET_RACK_CAPACITY = 7;
export const CART_DOCK_IDS = ['cart_rack', 'cart_return'] as const;
export type CartDockId = typeof CART_DOCK_IDS[number];
/** Local to each slot. Both the renderer and the transfer use this wheel origin. */
export const PARKED_CART_ORIGIN = { x: -22, y: 0 } as const;

export function rackSlotLocalX(slotFromFront: number): number {
  return Math.round((MARKET_RACK_LEAD_X + slotFromFront * MARKET_RACK_SLOT_PITCH) * 100) / 100;
}

/**
 * 车架槽位 DOM 组的平滑局部 X 坐标推进：返回长度 = targetCount 的数组，每个元素从 previousX[i]
 * 以帧率无关指数平滑逼近固定目标 rackSlotLocalX(i)，不跳变、不超调；dtMs <= 0 时不移动。
 */
export function stepRackSlotPositions(
  previousX: readonly number[],
  targetCount: number,
  dtMs: number,
  settleTimeMs = 130,
): number[] {
  const count = Math.max(0, Math.floor(targetCount));
  const alpha = dtMs <= 0 ? 0 : 1 - Math.exp(-dtMs / Math.max(16, settleTimeMs));
  return Array.from({ length: count }, (_, i) => {
    const target = rackSlotLocalX(i);
    const from = previousX[i];
    if (from === undefined || !Number.isFinite(from) || alpha <= 0) return from === undefined || !Number.isFinite(from) ? target : from;
    const next = from + (target - from) * alpha;
    return Math.abs(target - next) < 0.05 ? target : Math.round(next * 1000) / 1000;
  });
}

export function rackSlotWorldGround(id: CartDockId, slotFromFront: number): Vec2 {
  const { at } = MARKET_STATION_LAYOUT[id];
  return { x: at.x + rackSlotLocalX(slotFromFront) + PARKED_CART_ORIGIN.x, y: at.y + PARKED_CART_ORIGIN.y };
}
