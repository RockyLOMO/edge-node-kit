import {
  SHOP_CLOSE_GRACE_MINUTES,
  SHOP_HOURS,
  isShopOpenAtInstant,
  localMinuteOfDay,
  msSinceLastClose,
  shopHoursSpan,
  type ShopId,
  type ShopVisitTimes,
} from '../../../shared/clock/worldSchedule.ts';

/** 小镇当地 2026-12-09（Asia/Shanghai，UTC+8，无夏令时）HH:mm:ss.mmm 的 UTC 毫秒（dayOffset 往后数天） */
const local = (h: number, m: number, sec = 0, ms = 0, dayOffset = 0): number => Date.UTC(2026, 11, 9 + dayOffset, h - 8, m, sec, ms);

/**
 * economy.ts 在 59 号之前的 visitStillValid，原文照抄作为对照（旧代码已删，这里是唯一一份旧逻辑）。
 * 新实现只是把 shop_visits 的列名换成字段名后交给 shared/clock/worldSchedule.ts 的 isShopVisitValid。
 */
const legacyVisitStillValid = (shopId: ShopId, enteredAt: number, lastActiveAt: number, nowMs: number): boolean => {
  if (!isShopOpenAtInstant(shopId, enteredAt)) return false;
  if (nowMs - lastActiveAt > 60 * 60_000) return false;
  // 从进店到下一次开门：当天剩余营业分钟 + 闭店分钟（1440 − 营业时长）
  const enteredMinute = localMinuteOfDay(enteredAt);
  const remainingOpen = SHOP_HOURS[shopId].closeMinute - enteredMinute;
  const nextOpenMs = enteredAt + (remainingOpen + (1440 - shopHoursSpan(shopId))) * 60_000;
  return nowMs < nextOpenMs + 15 * 60_000;
};
/** 旧版 assertShopVisit 的结论（判定顺序照抄：营业中 → 已开始（规则有这一分支才认）→ 打烊宽限 → SHOP_CLOSED） */
const legacyAllows = (
  shopId: ShopId,
  visit: ShopVisitTimes | null,
  nowMs: number,
  afterClose: 'started' | 'open',
  startedInProgress: boolean,
): boolean => {
  if (isShopOpenAtInstant(shopId, nowMs)) return true;
  if (afterClose === 'started' && startedInProgress) return true;
  return Boolean(
    visit && legacyVisitStillValid(shopId, visit.enteredAtMs, visit.lastActiveAtMs, nowMs) && msSinceLastClose(shopId, nowMs) <= SHOP_CLOSE_GRACE_MINUTES * 60_000,
  );
};

export { local, legacyVisitStillValid, legacyAllows };
