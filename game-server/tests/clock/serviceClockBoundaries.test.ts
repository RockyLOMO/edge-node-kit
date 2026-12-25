import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUS_LAST_DRIVER_TASK_MINUTE } from '../../../shared/bus_company/bus.ts';
import {
  BUS_DRIVER_SHIFT_CUTOFF,
  SHOP_CLOSE_GRACE_MINUTES,
  SHOP_HOURS,
  VENUE_HOURS,
  canStartCommand,
  commandOperation,
  isShopOpenAtInstant,
  isShopVisitValid,
  isVenueOpen,
  localMinuteOfDay,
  operationAllowsCommand,
  shopHoursSpan,
  shopOfOperationKind,
  venueMinuteOfDay,
  type ShopId,
} from '../../../shared/clock/worldSchedule.ts';
import { canAcceptNewVenueTask } from '../../src/service/serviceLifecycle.ts';
import { local, legacyVisitStillValid } from './serviceClockFixture.ts';

describe('59 生命周期：营业时间与班次截止（单一来源）', () => {
  const at = (h: number, m: number, sec = 0, ms = 0): number => local(h, m, sec, ms);

  it('59 生命周期: 五家营业时间与公交司机 21:45 截止都读自 shared/worldSchedule 的同一张表（边界前后 1ms）', () => {
    // 值：与 shared/bus_company/bus.ts 里司机任务自己的那个常量同值
    expect(BUS_DRIVER_SHIFT_CUTOFF).toBe(21 * 60 + 45);
    expect(BUS_DRIVER_SHIFT_CUTOFF).toBe(BUS_LAST_DRIVER_TASK_MINUTE);
    // 营业表只有一张：SHOP_HOURS 是 VENUE_HOURS 的旧名（同一个对象）
    expect(SHOP_HOURS).toBe(VENUE_HOURS);
    expect(VENUE_HOURS).toEqual({
      supermarket: { openMinute: 8 * 60, closeMinute: 21 * 60 },
      bank: { openMinute: 9 * 60, closeMinute: 19 * 60 },
      bus_company: { openMinute: 7 * 60, closeMinute: 22 * 60 }, // 07:00 开门（旧版 serviceLifecycle 手抄成了 06:00）
      hair_salon: { openMinute: 8 * 60, closeMinute: 21 * 60 },
      boutique: { openMinute: 9 * 60, closeMinute: 20 * 60 }, // 70 号时尚馆 09:00–20:00
    });
    // 当日分钟数走 Asia/Shanghai 投影：21:45 小镇时间 = 13:45 UTC
    expect(venueMinuteOfDay(Date.UTC(2026, 11, 9, 13, 45, 0))).toBe(21 * 60 + 45);
    expect(venueMinuteOfDay(Date.UTC(2026, 11, 9, 16, 5, 0))).toBe(5); // 跨 UTC 日界 = 次日 00:05
    // 每家店：开门前 1ms 关、开门那一刻开、打烊前 1ms 开、打烊那一刻关
    const hours: Array<[ShopId, number, number]> = [
      ['supermarket', 8 * 60, 21 * 60],
      ['bank', 9 * 60, 19 * 60],
      ['hair_salon', 8 * 60, 21 * 60],
      ['bus_company', 7 * 60, 22 * 60],
      ['boutique', 9 * 60, 20 * 60],
    ];
    for (const [shopId, open, close] of hours) {
      expect(VENUE_HOURS[shopId], shopId).toEqual({ openMinute: open, closeMinute: close });
      expect(isVenueOpen(shopId, at(Math.floor(open / 60), open % 60, 0, -1)), `${shopId} 开门前 1ms`).toBe(false);
      expect(isVenueOpen(shopId, at(Math.floor(open / 60), open % 60)), `${shopId} 开门`).toBe(true);
      expect(isShopOpenAtInstant(shopId, at(Math.floor(close / 60), close % 60, 0, -1)), `${shopId} 打烊前 1ms`).toBe(true);
      expect(isVenueOpen(shopId, at(Math.floor(close / 60), close % 60)), `${shopId} 打烊`).toBe(false);
    }

    // 单店准入：只看服务端时钟，营业表与班次截止都来自上面那一份
    const closed = (reason: string) => ({ allowed: false, reason });
    expect(canAcceptNewVenueTask('bus_company', at(6, 59, 59, 999))).toEqual(closed('venue_closed'));
    expect(canAcceptNewVenueTask('bus_company', at(7, 0))).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('bus_company', at(21, 59, 59, 999))).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('bus_company', at(22, 0))).toEqual(closed('venue_closed'));
    expect(canAcceptNewVenueTask('bank', at(8, 59, 59, 999))).toEqual(closed('venue_closed'));
    expect(canAcceptNewVenueTask('bank', at(9, 0))).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('bank', at(18, 59, 59, 999))).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('bank', at(19, 0))).toEqual(closed('venue_closed'));
    expect(canAcceptNewVenueTask('supermarket', at(7, 59, 59, 999))).toEqual(closed('venue_closed'));
    expect(canAcceptNewVenueTask('supermarket', at(8, 0))).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('supermarket', at(21, 0))).toEqual(closed('venue_closed'));
    expect(canAcceptNewVenueTask('hair_salon', at(7, 59, 59, 999))).toEqual(closed('venue_closed'));
    expect(canAcceptNewVenueTask('hair_salon', at(8, 0))).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('hair_salon', at(21, 0))).toEqual(closed('venue_closed'));
    expect(canAcceptNewVenueTask('boutique', at(8, 59, 59, 999))).toEqual(closed('venue_closed'));
    expect(canAcceptNewVenueTask('boutique', at(9, 0))).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('boutique', at(19, 59, 59, 999))).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('boutique', at(20, 0))).toEqual(closed('venue_closed'));
    // 司机班次截止只管司机：21:44:59.999 还能接，21:45:00.000 起不能；售票不受它限制
    expect(canAcceptNewVenueTask('bus_company', at(21, 44, 59, 999), { roleId: 'driver' })).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('bus_company', at(21, 45), { roleId: 'driver' })).toEqual(closed('shift_cutoff'));
    expect(canAcceptNewVenueTask('bus_company', at(21, 59, 59, 999), { roleId: 'clerk' })).toEqual({ allowed: true });
    expect(canAcceptNewVenueTask('bus_company', at(21, 45))).toEqual({ allowed: true }); // 不带岗位 = 不看班次截止
    // 不认识的场所 / 时钟不是有限数：不允许
    expect(canAcceptNewVenueTask('unknown_venue', at(10, 0))).toEqual(closed('unknown_venue'));
    expect(canAcceptNewVenueTask('', at(10, 0))).toEqual(closed('unknown_venue'));
    expect(canAcceptNewVenueTask('bus_company', Number.NaN)).toEqual(closed('invalid_clock'));

    // 命令归类：公交 / 美容院不再一律 null——归各自的店并标明记在哪张表；超市 / 银行原样
    expect(commandOperation('board_bus_ride')).toEqual({ shop: 'bus_company', kind: 'bus_ride', record: 'bus_rides' });
    expect(commandOperation('cancel_bus_ride')).toEqual({ shop: 'bus_company', kind: 'bus_ride', record: 'bus_rides' });
    expect(commandOperation('complete_bus_work_task')).toEqual({ shop: 'bus_company', kind: 'bus_work', record: 'bus_work_tasks' });
    expect(commandOperation('release_bus_work_task')).toEqual({ shop: 'bus_company', kind: 'bus_work', record: 'bus_work_tasks' });
    expect(commandOperation('advance_service_work')).toEqual({ shop: 'hair_salon', kind: 'beauty_work', record: 'service_work_tasks' });
    expect(commandOperation('complete_service_work')).toEqual({ shop: 'hair_salon', kind: 'beauty_work', record: 'service_work_tasks' });
    expect(commandOperation('cancel_service_work')).toEqual({ shop: 'hair_salon', kind: 'beauty_work', record: 'service_work_tasks' });
    expect(commandOperation('checkout_purchase', 'supermarket')).toEqual({ shop: 'supermarket', kind: 'shopping' });
    expect(commandOperation('complete_market_work')).toEqual({ shop: 'supermarket', kind: 'work_order' });
    expect(commandOperation('bank_withdraw_deposit')).toEqual({ shop: 'bank', kind: 'bank_business' });
    // 纯新开一笔的业务和 buy_bag 一样不需要业务记录
    for (const kind of ['buy_bag', 'purchase_bus_pass', 'issue_bus_work_task', 'reserve_bus_ride', 'pay_bus_ride', 'beauty_service_purchase', 'issue_service_work']) {
      expect(commandOperation(kind), kind).toBeNull();
    }
    expect(shopOfOperationKind('shopping')).toBe('supermarket');
    expect(shopOfOperationKind('work_order')).toBe('supermarket');
    expect(shopOfOperationKind('bank_business')).toBe('bank');
    expect(shopOfOperationKind('bus_ride')).toBe('bus_company');
    expect(shopOfOperationKind('bus_work')).toBe('bus_company');
    expect(shopOfOperationKind('beauty_work')).toBe('hair_salon');
    // shop_operations 里的记录（超市 / 银行）不能用来办公交 / 美容院的命令，反过来也不行
    const bankTicket = { shopId: 'bank', kind: 'bank_business', business: 'deposit', operationId: 'op_x' };
    expect(operationAllowsCommand(bankTicket, { kind: 'bank_deposit' })).toBe(true);
    expect(operationAllowsCommand(bankTicket, { kind: 'board_bus_ride' })).toBe(false);
    expect(operationAllowsCommand(bankTicket, { kind: 'advance_service_work' })).toBe(false);
    // 哪张表记着一条命令「已开始的事」：就是 commandOperation 给出的 record（没写 = shop_operations）。
    // 旧版把这条查询包成 startedRecordOfCommand，除测试外没有调用方，59 号已删除；需要时直接读 commandOperation
    const recordOf = (kind: string, scene?: string): string | null => commandOperation(kind, scene)?.record ?? (commandOperation(kind, scene) ? 'shop_operations' : null);
    expect(recordOf('complete_market_work')).toBe('shop_operations');
    expect(recordOf('bank_deposit')).toBe('shop_operations');
    expect(recordOf('checkout_purchase', 'supermarket')).toBe('shop_operations');
    expect(recordOf('board_bus_ride')).toBe('bus_rides');
    expect(recordOf('finish_bus_ride')).toBe('bus_rides');
    expect(recordOf('complete_bus_work_task')).toBe('bus_work_tasks');
    expect(recordOf('advance_service_work')).toBe('service_work_tasks');
    for (const kind of ['issue_market_work_task', 'purchase_bus_pass', 'issue_service_work', 'piggy_deposit', 'checkout_purchase']) {
      expect(recordOf(kind), kind).toBeNull();
    }
    // 删除是永久的：serviceLifecycle.ts 里不再有这个只有测试在用的包装
    const lifecycleSrcForDeleted = readFileSync(fileURLToPath(new URL('../../src/service/serviceLifecycle.ts', import.meta.url)), 'utf8');
    expect(lifecycleSrcForDeleted).not.toMatch(/startedRecordOfCommand/);

    // 服务端的 serviceLifecycle.ts 不再自己手抄营业表或时区偏移：只从 shared 读
    const lifecycleSrc = readFileSync(fileURLToPath(new URL('../../src/service/serviceLifecycle.ts', import.meta.url)), 'utf8');
    expect(lifecycleSrc).toContain("from '../../../shared/clock/worldSchedule.ts'");
    expect(lifecycleSrc).toContain("from '../../../shared/service/service-contracts.ts'");
    expect(lifecycleSrc).not.toMatch(/tzOffsetMinutes|serverMinuteOfDay|\b\d+ \* 60\b/);
  });
});

describe('59 生命周期：canStartCommand 与打烊校验', () => {
  const bankPolicy = { shop: 'bank', afterClose: 'started' } as const;

  it('59 生命周期: 来访有效性与「命令能不能开始」的纯判定（营业中 / 已开始 / 2 分钟宽限 / 打烊），边界前后 1ms', () => {
    const visit = { enteredAtMs: local(18, 50), lastActiveAtMs: local(18, 50) };
    expect(isShopVisitValid('bank', null, local(10, 0))).toBe(false);
    expect(isShopVisitValid('bank', visit, local(19, 5))).toBe(true);
    // 打烊后进店不算有效来访
    expect(isShopVisitValid('bank', { enteredAtMs: local(19, 10), lastActiveAtMs: local(19, 10) }, local(19, 11))).toBe(false);
    // 在店里 60 分钟没有任何活动才失效（正好 60 分钟还有效）
    const idle = { enteredAtMs: local(17, 50), lastActiveAtMs: local(17, 50) };
    expect(isShopVisitValid('bank', idle, local(18, 50))).toBe(true);
    expect(isShopVisitValid('bank', idle, local(18, 50, 0, 1))).toBe(false);
    // 过了下一次开门之后的 15 分钟才彻底失效（dayOffset = 1：第二天）
    const night = { enteredAtMs: local(18, 59), lastActiveAtMs: local(9, 14, 59, 0, 1) };
    expect(isShopVisitValid('bank', night, local(9, 14, 59, 999, 1))).toBe(true);
    expect(isShopVisitValid('bank', night, local(9, 15, 0, 0, 1))).toBe(false);
    expect(SHOP_CLOSE_GRACE_MINUTES).toBe(2);

    const decide = (nowMs: number, extra: Partial<Parameters<typeof canStartCommand>[0]> = {}) =>
      canStartCommand({ kind: 'bank_exchange', nowMs, visit, ...extra });
    expect(decide(local(18, 55))).toEqual({ allowed: true, policy: bankPolicy, reason: 'open' });
    // 打烊后 120000 ms 仍允许，120001 ms 拒绝
    expect(decide(local(19, 1, 59, 999))).toEqual({ allowed: true, policy: bankPolicy, reason: 'close_grace' });
    expect(decide(local(19, 2))).toEqual({ allowed: true, policy: bankPolicy, reason: 'close_grace' });
    expect(decide(local(19, 2, 0, 1))).toEqual({ allowed: false, policy: bankPolicy, reason: 'shop_closed' });
    expect(decide(local(19, 3))).toEqual({ allowed: false, policy: bankPolicy, reason: 'shop_closed' });
    expect(decide(local(19, 3, 0, 1))).toEqual({ allowed: false, policy: bankPolicy, reason: 'shop_closed' });
    // 来访失效了（进店太晚 / 早就离店）就没有宽限
    expect(decide(local(19, 1), { visit: null })).toMatchObject({ allowed: false, reason: 'shop_closed' });
    expect(decide(local(19, 1), { visit: { enteredAtMs: local(19, 0, 30), lastActiveAtMs: local(19, 0, 30) } })).toMatchObject({ allowed: false, reason: 'shop_closed' });
    // 「把已开始的事办完」：服务端确认过那笔事仍在进行中，打烊后多久都能办；没确认过就还是打烊
    expect(decide(local(21, 30), { visit: null, startedInProgress: true })).toEqual({ allowed: true, policy: bankPolicy, reason: 'started' });
    expect(decide(local(21, 30), { visit: null, startedInProgress: false })).toEqual({ allowed: false, policy: bankPolicy, reason: 'shop_closed' });
    // 「新开业务」类命令不走已开始分支，只有营业中或宽限；宽限对所有带店铺规则的命令一视同仁
    const marketVisit = { enteredAtMs: local(20, 50), lastActiveAtMs: local(20, 50) };
    expect(canStartCommand({ kind: 'issue_market_work_task', nowMs: local(21, 1), visit: marketVisit })).toMatchObject({ allowed: true, reason: 'close_grace' });
    expect(canStartCommand({ kind: 'issue_market_work_task', nowMs: local(21, 2), visit: marketVisit })).toMatchObject({ allowed: true, reason: 'close_grace' });
    expect(canStartCommand({ kind: 'issue_market_work_task', nowMs: local(21, 3), visit: marketVisit })).toMatchObject({ allowed: false, reason: 'shop_closed' });
    expect(canStartCommand({ kind: 'issue_market_work_task', nowMs: local(21, 30), visit: null, startedInProgress: true })).toMatchObject({ allowed: false, reason: 'shop_closed' });
    // 公交、美容院同理
    expect(canStartCommand({ kind: 'board_bus_ride', nowMs: local(22, 30), startedInProgress: true })).toMatchObject({ allowed: true, reason: 'started' });
    expect(canStartCommand({ kind: 'advance_service_work', nowMs: local(21, 30), startedInProgress: true })).toMatchObject({ allowed: true, reason: 'started' });
    expect(canStartCommand({ kind: 'purchase_bus_pass', nowMs: local(22, 0, 0, 1) })).toMatchObject({ allowed: false, reason: 'shop_closed' });
    // 不是店铺业务、或不受营业表限制的收尾命令（取消乘车、放回任务）：不拦
    for (const kind of ['piggy_deposit', 'cancel_bus_ride', 'release_bus_work_task']) {
      expect(canStartCommand({ kind, nowMs: local(23, 30) }), kind).toEqual({ allowed: true, policy: null, reason: 'not_shop_business' });
    }
  });
});

describe('59 生命周期：来访与营业边界使用统一规则', () => {
  it('59 生命周期: 纯判定——isShopVisitValid 在四家店每个边界的 ±1ms 上逐一核对（进店 / 最近活动 / 此刻的全组合，共 1440 组）', () => {
    // shop_visits 的两列都是 INTEGER NOT NULL、时钟是 Date.now()：能进到这两个函数里的只有有限数，所以这里只比有限数
    const shops: readonly ShopId[] = ['supermarket', 'bank', 'bus_company', 'hair_salon'];
    let compared = 0;
    for (const shopId of shops) {
      const { openMinute, closeMinute } = SHOP_HOURS[shopId];
      const at = (minute: number, sec = 0, ms = 0, dayOffset = 0): number => local(Math.floor(minute / 60), minute % 60, sec, ms, dayOffset);
      // 进店时刻：开门前 1ms / 开门那一刻 / 开门后 1 小时 / 打烊前 1ms / 打烊那一刻 / 打烊后 1 小时（后两个本就不算有效来访）
      const enteredTimes = [at(openMinute, 0, -1), at(openMinute), at(openMinute + 60), at(closeMinute, 0, -1), at(closeMinute), at(closeMinute + 60)];
      // 基准的「此刻」：开门前 1ms / 开门 / 打烊前 1ms / 打烊那一刻 / 宽限最后一毫秒 / 3 分钟整 / 3 分钟 + 1ms / 打烊后 1 小时 / 次日中午
      const baseNows = [
        at(openMinute, 0, -1), at(openMinute), at(closeMinute, 0, -1), at(closeMinute),
        at(closeMinute + 2, 59, 999), at(closeMinute + 3), at(closeMinute + 3, 0, 1), at(closeMinute + 60), at(12 * 60, 0, 0, 1),
      ];
      for (const enteredAt of enteredTimes) {
        // 下一次开门之后的 15 分钟：按旧版公式算出那个时刻，再取前后 1ms
        const nextOpenBoundary = enteredAt + (closeMinute - localMinuteOfDay(enteredAt) + (1440 - shopHoursSpan(shopId))) * 60_000 + 15 * 60_000;
        for (const lastActiveAt of [enteredAt, enteredAt + 3600_000 - 1, enteredAt + 3600_000, enteredAt + 3600_000 + 1]) {
          // 在店里 60 分钟没有任何活动：正好 60 分钟还有效、多 1ms 失效——以最近活动时刻为基准取前后 1ms
          const nows = [
            ...baseNows,
            nextOpenBoundary - 1, nextOpenBoundary, nextOpenBoundary + 1,
            lastActiveAt + 3600_000 - 1, lastActiveAt + 3600_000, lastActiveAt + 3600_000 + 1,
          ];
          for (const nowMs of nows) {
            // 回拨到来访前时失效。下一次开门边界按整分，不受进店时刻秒数影响。
            const expected = nowMs >= enteredAt && legacyVisitStillValid(shopId, Math.floor(enteredAt / 60_000) * 60_000, lastActiveAt, nowMs);
            expect(isShopVisitValid(shopId, { enteredAtMs: enteredAt, lastActiveAtMs: lastActiveAt }, nowMs), `${shopId} 进店 ${enteredAt} 活动 ${lastActiveAt} 此刻 ${nowMs}`).toBe(expected);
            compared += 1;
          }
        }
      }
    }
    // 确实比了这么多组（4 家 × 6 个进店时刻 × 4 个活动时刻 × 15 个此刻），不是空转
    expect(compared).toBe(4 * 6 * 4 * 15);
  });
});
