/**
 * 59 号方案（V1，审计修正）：四大核心业务域真实接入单元测试。
 *
 * 覆盖：
 * 1. supermarket / bank / hair_salon / bus_company 全量注册、营业时间（读 shared/clock/worldSchedule.ts 的营业表，不手抄）与真实站位；
 * 2. 四域各自队列策略——配置由目录自动喂给队列管理器：银行 ticketed + 2200ms 叫号 / 35000ms 过号在锁屏时冻结、
 *    公交 physical_fifo + 3 个真实排队位 + 500ms 离场缓冲、超市 / 美容院 single_customer 后来者等待；
 * 3. 活跃工单水合（rehydrateActiveTask）与安全取消（safeCancel），用的都是目录里真实的服务 ID 和场景定义里真实的站位 ID；
 * 4. 服务端墙钟：单调校准、班次截止只约束司机；
 * 5. boutique 边界审计（仅入口审计、不纳入 59 首批四域迁移）。
 * 目录里每一个 ID 的真实性由 doc59ServiceRegistry.test.ts（U59-01）逐条核对；这里测的是运行层接上这份目录之后的行为。
 */
import { describe, expect, it } from 'vitest';
import { VENUE_HOURS } from '../../../../shared/clock/worldSchedule';
import { CORE_VENUES, type CoreVenueId, type RehydrateTaskSnapshot, type ServiceSettlementAdapter } from '../../../src/core/service/contracts';
import {
  FOUR_CORE_SERVICE_DEFINITIONS,
  FOUR_CORE_VENUE_DEFINITIONS,
  registerFourCoreVenues,
  type FourCoreVenueAdapters,
} from '../../../src/core/service/fourVenuesAdapter';
import { venueOperatingHours, ServerWallClock, VISIBLE_TIMING_PRESETS, VisibleScopeClock } from '../../../src/core/service/serviceClocks';
import { ServiceRegistry, ServiceTaskRuntime } from '../../../src/core/service/serviceRuntime';

/** 小镇当地 2026-12-14（Asia/Shanghai）HH:mm:ss.mmm 的 UTC 毫秒 */
function createBeijingTimestamp(hour: number, minute: number, second = 0, ms = 0): number {
  return Date.UTC(2026, 11, 14, hour - 8, minute, second, ms);
}

function createAuthoritativeAdapters(
  log: { settled: string[]; cancelled: string[] },
): FourCoreVenueAdapters {
  const makeAdapter = (venueId: CoreVenueId): ServiceSettlementAdapter => ({
    adapterId: `server-${venueId}-v1`,
    venueId,
    isAuthoritative: true,
    async issue(input) {
      return { taskId: input.taskId, stage: 'issued' };
    },
    async settle(input) {
      log.settled.push(`${venueId}:${input.taskId}`);
      return {
        taskId: input.taskId,
        authoritative: true,
        stage: 'settled',
        settledAtMs: createBeijingTimestamp(14, 15),
        rewardCoins: 25,
      };
    },
    async cancel(input) {
      log.cancelled.push(`${venueId}:${input.taskId}:${input.reason}`);
      return {
        taskId: input.taskId,
        stage: input.reason === 'expired' ? 'expired' : 'cancelled',
        cancelledAtMs: createBeijingTimestamp(14, 15),
        reason: input.reason,
      };
    },
  });

  return {
    supermarket: makeAdapter('supermarket'),
    bank: makeAdapter('bank'),
    hair_salon: makeAdapter('hair_salon'),
    bus_company: makeAdapter('bus_company'),
    boutique: makeAdapter('boutique'),
  };
}

function createFourVenuesRuntime(hour = 14, minute = 0) {
  const registry = new ServiceRegistry('production');
  const log = { settled: [] as string[], cancelled: [] as string[] };
  const adapters = createAuthoritativeAdapters(log);
  const registration = registerFourCoreVenues(registry, adapters);
  const visibleClock = new VisibleScopeClock(true);
  const serverClock = new ServerWallClock(createBeijingTimestamp(hour, minute));
  const runtime = new ServiceTaskRuntime({
    registry,
    visibleClock,
    serverClock,
    actorId: 'c1',
  });

  return {
    registry,
    runtime,
    visibleClock,
    serverClock,
    registration,
    log,
  };
}

describe('Plan 59 Four Core Venues Adapter', () => {
  it('registers all four core venues with hours read from the shared schedule, queue policies, real roles and real station anchors', () => {
    const { registry, registration } = createFourVenuesRuntime(14, 0);

    expect(registration.registeredVenues).toEqual(CORE_VENUES);

    const expectedPolicies = {
      supermarket: 'single_customer',
      bank: 'ticketed',
      hair_salon: 'single_customer',
      boutique: 'single_customer',
      bus_company: 'physical_fifo',
    } as const;

    for (const venueId of CORE_VENUES) {
      const venue = registry.getVenue(venueId);
      expect(venue).toBeDefined();
      expect(venue?.queuePolicy).toBe(expectedPolicies[venueId]);
      // 营业时间就是 shared 营业表里的那一份（同一个对象，不是手抄的副本）；公交另外带司机班次截止
      expect(venue?.operatingHours).toEqual(venueOperatingHours(venueId));
      expect({ openMinute: venue?.operatingHours.openMinute, closeMinute: venue?.operatingHours.closeMinute }).toEqual(VENUE_HOURS[venueId]);
      expect(venue?.mapId).toBe(venueId);
      expect(venue?.waitingAnchorId).toBe(FOUR_CORE_VENUE_DEFINITIONS[venueId].waitingAnchorId);
      expect(venue?.serviceAnchorId).toBe(FOUR_CORE_VENUE_DEFINITIONS[venueId].serviceAnchorId);
      expect(venue?.exitAnchorId).toBe(FOUR_CORE_VENUE_DEFINITIONS[venueId].exitAnchorId);
      expect(venue?.metadata?.roleIds).toEqual([...FOUR_CORE_VENUE_DEFINITIONS[venueId].roleIds]);
      // 2026-12-14 14:00 四家都在营业
      for (const service of FOUR_CORE_SERVICE_DEFINITIONS[venueId]) {
        const resolved = registry.resolveExecutable(venueId, service.serviceId);
        expect(resolved.venue.venueId).toBe(venueId);
        expect(resolved.adapter?.isAuthoritative).toBe(true);
        // 场所数据里不写任何金额：工资只来自权威结算回执
        expect(resolved.service).not.toHaveProperty('defaultRewardCoins');
        expect(new ServerWallClock(createBeijingTimestamp(14, 0)).isShopClosed(resolved.venue.operatingHours)).toBe(false);
      }
    }
  });

  it('projects the town wall clock through the shared Asia/Shanghai helper (no hand-written +8 offset) with a monotonic sync guard', () => {
    // 2026-12-14 21:45:00 小镇时间 = 13:45:00 UTC
    const clock = new ServerWallClock(Date.UTC(2026, 11, 14, 13, 45, 0));
    expect(clock.minuteOfDay()).toBe(21 * 60 + 45);
    // 跨 UTC 日界：2026-12-15 00:05 小镇时间 = 12-14 16:05 UTC（比上一次样本晚，照收）
    clock.syncServerTime(Date.UTC(2026, 11, 14, 16, 5, 0));
    expect(clock.minuteOfDay()).toBe(5);
    // 单调守卫：比上一次样本早的不收
    expect(clock.syncServerTime(Date.UTC(2026, 11, 14, 13, 45, 0)).accepted).toBe(false);
    expect(clock.minuteOfDay()).toBe(5);

    // 营业 / 打烊 / 班次截止逐毫秒（每个时刻一个新时钟，不依赖校准顺序）
    const closedAt = (venueId: CoreVenueId, ms: number): boolean => new ServerWallClock(ms).isShopClosed(venueOperatingHours(venueId));
    const cutoffAt = (ms: number, roleId?: string): boolean => new ServerWallClock(ms).isPastShiftCutoff(venueOperatingHours('bus_company'), roleId);
    // 服务端墙钟营业 / 打烊：银行 19:00 打烊，超市 21:00 才打烊
    expect(closedAt('bank', createBeijingTimestamp(19, 0))).toBe(true);
    expect(closedAt('supermarket', createBeijingTimestamp(19, 0))).toBe(false);
    expect(closedAt('supermarket', createBeijingTimestamp(21, 0))).toBe(true);
    expect(closedAt('hair_salon', createBeijingTimestamp(21, 0))).toBe(true);
    expect(closedAt('bus_company', createBeijingTimestamp(21, 0))).toBe(false);
    expect(cutoffAt(createBeijingTimestamp(21, 45))).toBe(true);
    // 公交公司 07:00 开门（shared 营业表的值；旧版手抄成了 06:00）、22:00 打烊
    expect(closedAt('bus_company', createBeijingTimestamp(6, 59, 59, 999))).toBe(true);
    expect(closedAt('bus_company', createBeijingTimestamp(7, 0))).toBe(false);
    expect(closedAt('bus_company', createBeijingTimestamp(21, 59, 59, 999))).toBe(false);
    expect(closedAt('bus_company', createBeijingTimestamp(22, 0))).toBe(true);
    // 公交司机 21:45 班次截止：差 1ms 还没截止，到点即截止；只约束司机，售票不受限
    expect(cutoffAt(createBeijingTimestamp(21, 44, 59, 999), 'driver')).toBe(false);
    expect(cutoffAt(createBeijingTimestamp(21, 45), 'driver')).toBe(true);
    expect(cutoffAt(createBeijingTimestamp(21, 59, 59, 999), 'clerk')).toBe(false);
  });

  it('freezes bank 2200ms call delay and 35000ms miss timeout (fed from the venue catalogue) on VisibleScopeClock lock/hide', () => {
    const { runtime, visibleClock } = createFourVenuesRuntime(10, 30);
    runtime.configureQueueFromVenue(FOUR_CORE_VENUE_DEFINITIONS.bank);

    // 存款去 2 号柜台、兑换去 1 号柜台（取号机的双柜台规则来自目录里每项银行业务的 counterNo）
    const t1 = runtime.queueManager.enqueue({ venueId: 'bank', actorRef: 'cust_bank_1', serviceId: 'deposit', policy: 'ticketed', counterNo: 2 });
    const t2 = runtime.queueManager.enqueue({ venueId: 'bank', actorRef: 'cust_bank_2', serviceId: 'exchange', policy: 'ticketed', counterNo: 1 });
    expect(t1.ticketNumber).toBe(1);
    expect(t2.ticketNumber).toBe(2);
    expect(VISIBLE_TIMING_PRESETS.BANK_CALL_DELAY_MS).toBe(2200);
    expect(VISIBLE_TIMING_PRESETS.BANK_MISS_TIMEOUT_MS).toBe(35000);

    // 推进 2199ms，尚未到 2200ms 叫号
    visibleClock.advanceVisible(VISIBLE_TIMING_PRESETS.BANK_CALL_DELAY_MS - 1);
    expect(t1.status).toBe('waiting');
    expect(t2.status).toBe('waiting');
    // 锁屏/切后台：推进 10000ms 必须完全冻结
    visibleClock.setVisible(false);
    visibleClock.advanceVisible(10_000);
    expect(visibleClock.elapsedMs()).toBe(VISIBLE_TIMING_PRESETS.BANK_CALL_DELAY_MS - 1);
    expect(t1.status).toBe('waiting');
    // 恢复可见：再推进 1ms 恰好到达 2200ms，两张票各在自己的柜台被叫一次
    visibleClock.setVisible(true);
    visibleClock.advanceVisible(1);
    expect(t1).toMatchObject({ status: 'called', stationRef: 'counter_2', callDeadlineVisibleMs: 2200 + 35_000 });
    expect(t2).toMatchObject({ status: 'called', stationRef: 'counter_1' });
    expect(runtime.queueManager.occupancy('bank')).toEqual({ counter_2: [t1.ticketId], counter_1: [t2.ticketId] });
    // 叫号后推进 20000ms，然后锁屏 60000ms：绝不触发 35000ms 过号
    visibleClock.advanceVisible(20_000);
    visibleClock.setVisible(false);
    visibleClock.advanceVisible(60_000);
    expect(t1.status).toBe('called');
    // 恢复可见后再推进 15000ms（累计 35000ms），触发过号；到过柜台的 t2 不受影响
    runtime.queueManager.confirmArrival('bank', t2.ticketId);
    visibleClock.setVisible(true);
    visibleClock.advanceVisible(15_000);
    expect(t1.status).toBe('missed');
    expect(t2.status).toBe('serving');
    // 过号可以重叫：柜台空着立刻再叫一次
    runtime.queueManager.recall('bank', t1.ticketId);
    expect(t1).toMatchObject({ status: 'called', stationRef: 'counter_2' });
    expect(runtime.queueManager.pendingTimerCount()).toBeGreaterThan(0);
    runtime.queueManager.clearVenue('bank');
    expect(runtime.queueManager.pendingTimerCount()).toBe(0);
  });

  it('enforces bus_company physical_fifo (3 real queue spots + 500ms departure buffer) and single_customer for supermarket & hair_salon (later arrivals wait)', () => {
    const { runtime, visibleClock } = createFourVenuesRuntime(11, 0);
    for (const venueId of CORE_VENUES) runtime.configureQueueFromVenue(FOUR_CORE_VENUE_DEFINITIONS[venueId]);

    // 公交 physical_fifo：三位访客各占一个真实排队位，队首到位才被叫到售票柜台
    const bus1 = runtime.queueManager.enqueue({ venueId: 'bus_company', actorRef: 'passenger_1', serviceId: 'purchase_bus_pass', policy: 'physical_fifo' });
    const bus2 = runtime.queueManager.enqueue({ venueId: 'bus_company', actorRef: 'passenger_2', serviceId: 'purchase_bus_pass', policy: 'physical_fifo' });
    const bus3 = runtime.queueManager.enqueue({ venueId: 'bus_company', actorRef: 'passenger_3', serviceId: 'purchase_bus_pass', policy: 'physical_fifo' });
    expect(bus1.ticketNumber).toBe(1);
    expect(bus2.ticketNumber).toBe(2);
    expect([bus1.stationRef, bus2.stationRef, bus3.stationRef]).toEqual(['queue_1', 'queue_2', 'queue_3']);
    expect(() => runtime.queueManager.enqueue({ venueId: 'bus_company', actorRef: 'passenger_4', serviceId: 'purchase_bus_pass', policy: 'physical_fifo' })).toThrow(/is full \(3 spots\)/);
    runtime.queueManager.markArrived('bus_company', bus2.ticketId);
    expect(runtime.queueManager.callNext('bus_company')).toBeUndefined();
    runtime.queueManager.markArrived('bus_company', bus1.ticketId);
    expect(bus1).toMatchObject({ status: 'called', stationRef: 'ticket_counter' });
    runtime.queueManager.confirmArrival('bus_company', bus1.ticketId);

    // 500ms 离场缓冲走可见时钟：队首办完后 300ms 内不叫下一位；锁屏期间也不叫；恢复后再 200ms 才叫
    runtime.queueManager.finishTicket('bus_company', bus1.ticketId, 'completed');
    expect(bus2).toMatchObject({ status: 'waiting', spotIndex: 0, stationRef: 'queue_1' });
    visibleClock.advanceVisible(300);
    expect(bus2.status).toBe('waiting');
    visibleClock.setVisible(false);
    visibleClock.advanceVisible(1000);
    expect(bus2.status).toBe('waiting');
    visibleClock.setVisible(true);
    visibleClock.advanceVisible(VISIBLE_TIMING_PRESETS.BUS_DEPARTURE_BUFFER_MS - 300);
    expect(bus2).toMatchObject({ status: 'called', stationRef: 'ticket_counter' });
    expect(bus3).toMatchObject({ status: 'waiting', spotIndex: 1, stationRef: 'queue_2' });
    // 收尾：第二位办完、第三位离队；公交的占用与计时器清零
    runtime.queueManager.confirmArrival('bus_company', bus2.ticketId);
    runtime.queueManager.finishTicket('bus_company', bus2.ticketId, 'completed');
    runtime.queueManager.cancelTicket('bus_company', bus3.ticketId);
    expect(runtime.queueManager.occupancy('bus_company')).toEqual({});
    expect(runtime.queueManager.pendingTimerCount()).toBe(0);

    // 超市 & 美容院 single_customer：同一时间仅 1 位活跃顾客，第二位等待（不抛错），前一位办完再叫
    for (const [venueId, serviceId] of [['supermarket', 'checkout_purchase'], ['hair_salon', 'beauty_service_purchase']] as const) {
      const first = runtime.queueManager.enqueue({ venueId, actorRef: `${venueId}_cust_1`, serviceId, policy: 'single_customer' });
      expect(first.status).toBe('called');
      const station = first.stationRef;
      const second = runtime.queueManager.enqueue({ venueId, actorRef: `${venueId}_cust_2`, serviceId, policy: 'single_customer' });
      expect(second.status).toBe('waiting');
      expect(() => runtime.queueManager.confirmArrival(venueId, second.ticketId)).toThrow(/busy/);
      runtime.queueManager.confirmArrival(venueId, first.ticketId);
      runtime.queueManager.finishTicket(venueId, first.ticketId, 'completed');
      // 办完的前一位离开工位；后一位在同一工位被叫
      expect(first).not.toHaveProperty('stationRef');
      expect(second).toMatchObject({ status: 'called', stationRef: station, ticketNumber: 2 });
      runtime.queueManager.finishTicket(venueId, second.ticketId, 'cancelled');
    }
    for (const venueId of CORE_VENUES) expect(runtime.queueManager.occupancy(venueId)).toEqual({});
  });

  it('rehydrates active server tasks across venues onto real station anchors and supports safeCancel with preview rollback', async () => {
    const { runtime, log } = createFourVenuesRuntime(15, 0);

    const placements: Array<{ venueId: string; anchorId: string; customerId: string }> = [];
    let previewRevertedReason: string | undefined;

    // 美容院：发型师工单做到一半（真实服务 ID = 岗位 hair_stylist；进行中的工单落在造型椅 seat_style）
    const salonSnapshot: RehydrateTaskSnapshot = {
      taskId: 'task-salon-active-1',
      venueId: 'hair_salon',
      serviceId: 'hair_stylist',
      customerId: 'npc_luna',
      roleId: 'hair_stylist',
      authoritativeStage: 'active',
      completedStepIds: ['advance_service_work'],
      previewAppearanceKeys: ['hair_curly'],
      issuedAtServerMs: createBeijingTimestamp(14, 50),
    };

    const salonTask = runtime.rehydrateActiveTask(salonSnapshot, {
      onHydrateCustomer: (p) => placements.push({ venueId: p.venueId, anchorId: p.anchorId, customerId: p.customerId }),
      onRevertPreviewAppearance: (reason) => {
        previewRevertedReason = reason;
      },
    });

    expect(salonTask.rehydrated).toBe(true);
    expect(salonTask.anchorId).toBe('seat_style');
    expect(salonTask.bundle.previewAppearanceOverride?.appliedKeys).toEqual(['hair_curly']);

    // 银行：刚取了存款号还没叫到（真实服务 ID = 取号业务 deposit；已签发的顾客在等候长椅 bench_1）
    const bankSnapshot: RehydrateTaskSnapshot = {
      taskId: 'task-bank-issued-1',
      venueId: 'bank',
      serviceId: 'deposit',
      customerId: 'npc_milo',
      authoritativeStage: 'issued',
      issuedAtServerMs: createBeijingTimestamp(14, 55),
    };
    const bankTask = runtime.rehydrateActiveTask(bankSnapshot, {
      onHydrateCustomer: (p) => placements.push({ venueId: p.venueId, anchorId: p.anchorId, customerId: p.customerId }),
    });
    expect(bankTask.anchorId).toBe('bench_1');
    // 公交驾驶：没有顾客的工单落在接单的调度板上，不占租约 / 队列位
    const driverTask = runtime.rehydrateActiveTask({ taskId: 'task-driver-1', venueId: 'bus_company', serviceId: 'driver', roleId: 'driver', authoritativeStage: 'issued', issuedAtServerMs: createBeijingTimestamp(14, 58) });
    expect(driverTask.anchorId).toBe('dispatch_board');
    expect(driverTask.bundle.acquiredOrder).toEqual(['stationOccupancy', 'actionLock']);
    expect(placements).toEqual([
      { venueId: 'hair_salon', anchorId: 'seat_style', customerId: 'npc_luna' },
      { venueId: 'bank', anchorId: 'bench_1', customerId: 'npc_milo' },
    ]);

    const salonOutcome = await salonTask.safeCancel('scene_exit');
    expect(salonOutcome).toEqual({ cancelled: true, stage: 'cancelled', reason: 'scene_exit' });
    expect(previewRevertedReason).toBe('scene_exit');
    expect(salonTask.bundle.previewAppearanceOverride?.reverted).toBe(true);
    expect(runtime.getActiveTask('task-salon-active-1')).toBeUndefined();

    await bankTask.safeCancel('cancelled');
    await driverTask.safeCancel('cancelled');
    expect(runtime.getActiveTask('task-bank-issued-1')).toBeUndefined();
    expect(log.cancelled).toEqual([
      'hair_salon:task-salon-active-1:scene_exit',
      'bank:task-bank-issued-1:cancelled',
      'bus_company:task-driver-1:cancelled',
    ]);
    expect(runtime.resources.listOpenBundles()).toEqual([]);
  });

  it('checks every fashion role against actual stations and rejects imaginary activities', () => {
    const { registry } = createFourVenuesRuntime(14, 0);
    const venue = registry.getVenue('boutique')!;
    expect(venue.serviceIds).toHaveLength(7);
    for (const id of venue.serviceIds) {
      const { service } = registry.resolveExecutable('boutique', id);
      expect(service.actorRequirements).toEqual([id]);
      expect(service.steps.map(step => step.stepId)).toEqual(['issue_fashion_work', 'advance_fashion_work', 'complete_fashion_work']);
    }
    expect(() => registry.resolveExecutable('boutique', 'boutique_try_on')).toThrow();
  });
});
