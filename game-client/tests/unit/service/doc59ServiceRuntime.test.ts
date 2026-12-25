/**
 * 59 号方案（V1）：统一服务运行层、双时钟、回滚链与配置化扩展单元测试（U59-09 的运行层半边 + E59-06 的单元半边）。
 *
 * - 补充 1：活跃工单水合（切出清空内存 → 重进店水合到真实锚点 → 继续完成结算）；水合后安全取消；
 * - 补充 2：回滚链（外观 / 金钱 / 库存预览 + 租约 / 队列位 / 工位 / 动作锁）在取消 / 切图 / 打烊时按逆序还原，只有权威结算回执后转正；
 * - 补充 3：可见计时（银行 2200ms 叫号 / 35000ms 过号）锁屏冻结、恢复不重复；服务端墙钟单调守卫、由来访答复校准；
 * - 生产模式拒绝无权威适配器；
 * - 补充 5：cafe_demo / clinic_demo / library_demo 三个 §8 夹具不改核心跑通完整生命周期——图书馆没有顾客、不结算、没有工资。
 */
import { describe, expect, it } from 'vitest';
import { CORE_VENUES, type RehydrateTaskSnapshot, type ServiceDefinition, type ServiceSettlementAdapter, type VenueDefinition } from '../../../src/core/service/contracts';
import { venueOperatingHours, ServerWallClock, VISIBLE_TIMING_PRESETS, VisibleScopeClock } from '../../../src/core/service/serviceClocks';
import { ServiceResourceCoordinator } from '../../../src/core/service/serviceRollback';
import { ServiceRegistry, ServiceTaskRuntime } from '../../../src/core/service/serviceRuntime';
import {
  CAFE_DEMO_QUEUE_SPOT_IDS,
  CAFE_DEMO_VISITOR,
  CLINIC_DEMO_APPOINTMENT_WINDOW_MS,
  createCafeDemoBundle,
  registerAllDemoVenues,
  registerDemoBundle,
} from '../../fixtures/serviceDemoFixtures';

function createBeijingTimestamp(hour: number, minute: number): number {
  // 2026-12-14 HH:MM:00+08:00
  return Date.UTC(2026, 11, 14, hour - 8, minute, 0, 0);
}

function createHairSalonSetup(mode: 'production' | 'test' = 'production') {
  const registry = new ServiceRegistry(mode);
  const venue: VenueDefinition = {
    venueId: 'hair_salon',
    nameZh: '星语美容院',
    nameEn: 'Hair Salon',
    queuePolicy: 'single_customer',
    participantPolicyId: 'hair_salon',
    operatingHours: venueOperatingHours('hair_salon'),
    roleIds: ['hair_stylist'],
    serviceIds: ['hair_stylist'],
    stationRefs: [
      { mapId: 'hair_salon', entityId: 'waiting_bench' },
      { mapId: 'hair_salon', entityId: 'seat_style', anchorId: 'hs_seat_style_approach' },
      { mapId: 'hair_salon', entityId: 'wash_basin' },
      { mapId: 'hair_salon', entityId: 'styling_chair', anchorId: 'hs_seat_style_approach' },
      { mapId: 'hair_salon', entityId: 'exit_door' },
    ],
    waitingAnchorId: 'waiting_bench',
    serviceAnchorId: 'seat_style',
    exitAnchorId: 'exit_door',
    supportsPreviewAppearance: true,
  };
  const service: ServiceDefinition = {
    serviceId: 'hair_stylist',
    venueId: 'hair_salon',
    nameZh: '剪发造型',
    nameEn: 'Haircut & Styling',
    kind: 'work',
    steps: [
      {
        stepId: 'wash_hair',
        kind: 'operate',
        labelZh: '洗头',
        labelEn: 'Wash hair',
        stationKind: 'wash_basin',
        verificationId: 'wash_hair',
        required: true,
      },
      {
        stepId: 'cut_and_style',
        kind: 'verify',
        labelZh: '剪发造型',
        labelEn: 'Cut and style',
        stationKind: 'styling_chair',
        anchor: { mapId: 'hair_salon', entityId: 'styling_chair', anchorId: 'hs_seat_style_approach' },
        verificationId: 'advance_service_work',
        evidenceSpecId: 'english_listen',
        required: true,
        previewAppearanceKey: 'hair_curly',
      },
    ],
    actorRequirements: ['hair_stylist'],
    workflowId: 'venue_task',
    settlementAdapterId: 'hair_salon',
    learningProfileId: 'english_listen',
    requiresSettlementAuthority: true,
  };

  const cancelledReasons: string[] = [];
  const settledTaskIds: string[] = [];

  const adapter: ServiceSettlementAdapter = {
    adapterId: 'server-hair-salon-v1',
    venueId: 'hair_salon',
    isAuthoritative: true,
    async issue(input) {
      return { taskId: input.taskId, stage: 'issued' };
    },
    async settle(input) {
      settledTaskIds.push(input.taskId);
      return {
        taskId: input.taskId,
        authoritative: true,
        stage: 'settled',
        settledAtMs: createBeijingTimestamp(14, 10),
        rewardCoins: 30,
      };
    },
    async cancel(input) {
      cancelledReasons.push(`${input.taskId}:${input.reason}`);
      return {
        taskId: input.taskId,
        stage: input.reason === 'expired' ? 'expired' : 'cancelled',
        cancelledAtMs: createBeijingTimestamp(14, 10),
        reason: input.reason,
      };
    },
  };

  registry.registerVenue(venue);
  registry.registerService(service);
  registry.registerSettlementAdapter(adapter);

  const visibleClock = new VisibleScopeClock(true);
  const serverClock = new ServerWallClock(createBeijingTimestamp(14, 0));
  const runtime = new ServiceTaskRuntime({
    registry,
    visibleClock,
    serverClock,
  });

  return {
    registry,
    runtime,
    visibleClock,
    serverClock,
    cancelledReasons,
    settledTaskIds,
  };
}

describe('59 号方案 V1: 统一服务运行层、双时钟、回滚链与配置化扩展', () => {
  it('补充 4：CORE_VENUES 包含当前五个核心营业场所（含 boutique），不包含退役 salon 与演示场所', () => {
    expect(CORE_VENUES).toEqual([
      'supermarket',
      'bank',
      'bus_company',
      'hair_salon',
      'boutique',
    ]);
    expect(CORE_VENUES).toHaveLength(5);
    expect((CORE_VENUES as readonly string[]).includes('salon')).toBe(false);
    expect((CORE_VENUES as readonly string[]).includes('cafe_demo')).toBe(false);
  });

  it('补充 1：活跃工单水合（接单 → 切出小镇清空内存 → 重进店水合到锚点 → 继续完成结算）', async () => {
    const { runtime, settledTaskIds } = createHairSalonSetup();

    const issued = await runtime.issueTask({
      taskId: 'task-rehydrate-1',
      venueId: 'hair_salon',
      serviceId: 'hair_stylist',
      customerId: 'npc_claire',
      commandId: 'cmd-rehydrate-1',
    });
    // 顾客被叫到造型椅并坐下，才开始服务
    runtime.queueManager.confirmArrival('hair_salon', issued.queueTicketId!);
    runtime.advanceStage(issued.taskId, 'active');
    runtime.completeStep(issued.taskId, 'wash_hair');

    // 切出小镇，清空客户端内存态
    runtime.simulateSceneExit('hair_salon');
    expect(runtime.getActiveTask('task-rehydrate-1')).toBeUndefined();

    // 重进店：服务端返回活跃未结工单快照，直接水合而不重新签发
    const hydratedPlacements: Array<{ customerId: string; anchorId: string; stage: string }> = [];
    const snapshot: RehydrateTaskSnapshot = {
      taskId: 'task-rehydrate-1',
      venueId: 'hair_salon',
      serviceId: 'hair_stylist',
      customerId: 'npc_claire',
      roleId: 'hair_stylist',
      authoritativeStage: 'active',
      completedStepIds: ['wash_hair'],
      previewAppearanceKeys: ['hair_curly'],
      issuedAtServerMs: createBeijingTimestamp(14, 0),
    };

    const rehydrated = runtime.rehydrateActiveTask(snapshot, {
      onHydrateCustomer(placement) {
        hydratedPlacements.push({
          customerId: placement.customerId,
          anchorId: placement.anchorId,
          stage: placement.stage,
        });
      },
    });

    expect(rehydrated.rehydrated).toBe(true);
    expect(rehydrated.anchorId).toBe('seat_style');
    expect(hydratedPlacements).toEqual([
      {
        customerId: 'npc_claire',
        anchorId: 'seat_style',
        stage: 'active',
      },
    ]);

    // 继续推进并完成权威结算
    runtime.advanceStage(rehydrated.taskId, 'ready', { completedStepId: 'cut_and_style' });
    const receipt = await runtime.settleTask(rehydrated.taskId);
    expect(receipt.authoritative).toBe(true);
    expect(receipt.stage).toBe('settled');
    expect(settledTaskIds).toEqual(['task-rehydrate-1']);
    expect(runtime.getActiveTask('task-rehydrate-1')).toBeUndefined();
  });

  it('补充 1：活跃工单水合后支持安全取消，消除“卡单无顾客”死锁', async () => {
    const { runtime, cancelledReasons } = createHairSalonSetup();
    const revertedReasons: string[] = [];

    const snapshot: RehydrateTaskSnapshot = {
      taskId: 'task-rehydrate-cancel',
      venueId: 'hair_salon',
      serviceId: 'hair_stylist',
      customerId: 'npc_claire',
      authoritativeStage: 'issued',
      previewAppearanceKeys: ['hair_curly'],
      issuedAtServerMs: createBeijingTimestamp(14, 0),
    };

    const rehydrated = runtime.rehydrateActiveTask(snapshot, {
      onRevertPreviewAppearance(reason) {
        revertedReasons.push(reason);
      },
    });

    expect(rehydrated.anchorId).toBe('waiting_bench');

    const outcome = await rehydrated.safeCancel('cancelled');
    expect(outcome).toEqual({ cancelled: true, stage: 'cancelled', reason: 'cancelled' });
    expect(cancelledReasons).toEqual(['task-rehydrate-cancel:cancelled']);
    expect(revertedReasons).toEqual(['cancelled']);
    expect(runtime.getActiveTask('task-rehydrate-cancel')).toBeUndefined();
    expect(runtime.resources.listOpenBundles()).toEqual([]);
  });

  it('补充 2：美容院 previewAppearanceOverride 在取消/切图/打烊时自动还原，仅在 settled 权威回执后转正', async () => {
    for (const reason of ['cancelled', 'scene_exit', 'shop_closed'] as const) {
      const coordinator = new ServiceResourceCoordinator();
      const releaseOrder: string[] = [];
      let revertedBy: string | undefined;

      coordinator.acquireParticipantLease('t-rollback', 'lease-1', () => releaseOrder.push('participantLease'));
      coordinator.acquireQueueSlot('t-rollback', 'queue-1', () => releaseOrder.push('queueSlot'));
      coordinator.acquireStationOccupancy('t-rollback', 'chair-1', () => releaseOrder.push('stationOccupancy'));
      coordinator.acquireActionLock('t-rollback', 'lock-1', () => releaseOrder.push('actionLock'));
      const preview = coordinator.acquirePreviewAppearanceOverride(
        't-rollback',
        'preview-1',
        'npc_claire',
        ['hair_curly'],
        (r) => {
          revertedBy = r;
          releaseOrder.push('previewAppearanceOverride');
        },
      );

      coordinator.rollbackTaskResources('t-rollback', reason);

      expect(preview.promoted).toBe(false);
      expect(preview.reverted).toBe(true);
      expect(revertedBy).toBe(reason);
      expect(releaseOrder).toEqual([
        'previewAppearanceOverride',
        'actionLock',
        'stationOccupancy',
        'queueSlot',
        'participantLease',
      ]);
    }
    // 权威 settled 回执后转正，且不触发 revert
    const { runtime } = createHairSalonSetup();
    let revertCalled = false;
    const record = await runtime.issueTask({
      taskId: 't-settle-promote',
      venueId: 'hair_salon',
      serviceId: 'hair_stylist',
      customerId: 'npc_claire',
      commandId: 'cmd-settle-promote',
    });
    const preview = runtime.resources.acquirePreviewAppearanceOverride(
      't-settle-promote',
      'preview-settle',
      'npc_claire',
      ['hair_curly'],
      () => {
        revertCalled = true;
      },
    );
    runtime.queueManager.confirmArrival('hair_salon', record.queueTicketId!);
    runtime.advanceStage(record.taskId, 'active');
    runtime.completeStep(record.taskId, 'wash_hair');
    runtime.completeStep(record.taskId, 'cut_and_style');
    runtime.advanceStage(record.taskId, 'ready');

    await runtime.settleTask('t-settle-promote');
    expect(preview.promoted).toBe(true);
    expect(preview.reverted).toBe(false);
    expect(revertCalled).toBe(false);
  });

  it('补充 2：回滚链覆盖外观 / 金钱 / 库存三类预览效果——结算时按申请顺序转正，回滚时逆序还原（外观先、钱次之、库存再次），再逆序释放占用', async () => {
    const coordinator = new ServiceResourceCoordinator();
    const order: string[] = [];
    coordinator.acquireParticipantLease('t-chain', 'lease-1', () => order.push('release:participantLease'));
    coordinator.acquireQueueSlot('t-chain', 'queue-1', () => order.push('release:queueSlot'));
    coordinator.acquireStationOccupancy('t-chain', 'chair-1', () => order.push('release:stationOccupancy'));
    coordinator.acquireActionLock('t-chain', 'lock-1', () => order.push('release:actionLock'));
    const inventory = coordinator.acquireInventoryPreview('t-chain', 'inventory-1', 'npc_claire', ['milk', 'bread'], (reason) => order.push(`revert:inventoryPreview:${reason}`));
    const money = coordinator.acquireMoneyPreview('t-chain', 'money-1', 'npc_claire', ['coin_5'], (reason) => order.push(`revert:moneyPreview:${reason}`));
    const look = coordinator.acquirePreviewAppearanceOverride('t-chain', 'preview-1', 'npc_claire', ['hair_curly'], (reason) => order.push(`revert:previewAppearanceOverride:${reason}`));
    expect(inventory.appliedKeys).toEqual(['milk', 'bread']);
    expect(money.ref.kind).toBe('moneyPreview');
    expect(coordinator.getBundle('t-chain')!.acquiredOrder).toEqual(['participantLease', 'queueSlot', 'stationOccupancy', 'actionLock', 'inventoryPreview', 'moneyPreview', 'previewAppearanceOverride']);
    // 申请顺序不能乱：预览之后再想占工位就被拒
    expect(() => coordinator.acquireStationOccupancy('t-chain', 'chair-2', () => undefined)).toThrow(/acquire order violation/);
    expect(() => coordinator.acquireMoneyPreview('t-chain', 'money-2', 'npc_claire', ['coin_1'], () => undefined)).toThrow(/acquire order violation/);

    coordinator.rollbackTaskResources('t-chain', 'shop_closed');
    expect(order).toEqual([
      'revert:previewAppearanceOverride:shop_closed',
      'revert:moneyPreview:shop_closed',
      'revert:inventoryPreview:shop_closed',
      'release:actionLock',
      'release:stationOccupancy',
      'release:queueSlot',
      'release:participantLease',
    ]);
    expect([inventory.reverted, money.reverted, look.reverted]).toEqual([true, true, true]);
    expect(coordinator.listOpenBundles()).toEqual([]);
    // 结算路径：三类预览按申请顺序转正（库存 → 金钱 → 外观），revert 都不触发
    const settled = new ServiceResourceCoordinator();
    const promoted: string[] = [];
    settled.acquireParticipantLease('t-settle', 'lease-1', () => promoted.push('release:participantLease'));
    settled.acquireInventoryPreview('t-settle', 'inv', 'npc', ['milk'], () => promoted.push('revert:inventoryPreview'));
    settled.acquireMoneyPreview('t-settle', 'money', 'npc', ['coin_5'], () => promoted.push('revert:moneyPreview'));
    settled.acquirePreviewAppearanceOverride('t-settle', 'look', 'npc', ['hair_curly'], () => promoted.push('revert:previewAppearanceOverride'));
    settled.commitSettled('t-settle');
    expect(promoted).toEqual(['release:participantLease']);
    expect(settled.getLogs().filter((log) => log.action === 'promote').map((log) => log.kind)).toEqual(['inventoryPreview', 'moneyPreview', 'previewAppearanceOverride']);
    expect(settled.getBundle('t-settle')!.finalizedBy).toBe('settled');
    // 结算后的包再回滚是空操作：不会撤回已转正的效果
    settled.rollbackTaskResources('t-settle', 'cancelled');
    expect(promoted).toEqual(['release:participantLease']);
  });

  it('补充 3：VisibleScopeClock 隐藏期间冻结银行 2200ms 叫号 / 35000ms 过号，恢复后不重复触发，且与 ServerWallClock 独立', () => {
    const visibleClock = new VisibleScopeClock(true);
    const serverClock = new ServerWallClock(createBeijingTimestamp(18, 50));

    let callCount = 0;
    let missCount = 0;

    visibleClock.scheduleAfter(VISIBLE_TIMING_PRESETS.BANK_CALL_DELAY_MS, () => {
      callCount += 1;
    });
    visibleClock.scheduleAfter(VISIBLE_TIMING_PRESETS.BANK_MISS_TIMEOUT_MS, () => {
      missCount += 1;
    });

    // 先推进 1000ms，然后锁屏/隐藏
    visibleClock.advanceVisible(1000);
    expect(callCount).toBe(0);
    expect(missCount).toBe(0);

    visibleClock.setVisible(false);
    // 隐藏期间即便经过 60 秒，可见时钟完全冻结，不会触发叫号或过号
    visibleClock.advanceVisible(60_000);
    expect(visibleClock.elapsedMs()).toBe(1000);
    expect(callCount).toBe(0);
    expect(missCount).toBe(0);

    // 服务端墙钟独立推进 15 分钟到 19:05：银行已打烊（19:00），但超市（21:00）仍营业
    serverClock.advanceWallMs(15 * 60_000);
    expect(serverClock.isShopClosed(venueOperatingHours('bank'))).toBe(true);
    expect(serverClock.isShopClosed(venueOperatingHours('supermarket'))).toBe(false);

    // 公交司机 21:45 班次截止判定：只约束司机（venueOperatingHours.shiftCutoffRoleIds），售票不受限
    serverClock.syncServerTime(createBeijingTimestamp(21, 46));
    expect(serverClock.isPastShiftCutoff(venueOperatingHours('bus_company'))).toBe(true);
    expect(serverClock.isPastShiftCutoff(venueOperatingHours('bus_company'), 'driver')).toBe(true);
    expect(serverClock.isPastShiftCutoff(venueOperatingHours('bus_company'), 'clerk')).toBe(false);
    expect(serverClock.isShopClosed(venueOperatingHours('bus_company'))).toBe(false);

    // 恢复可见：再推进 1200ms 刚好到 2200ms，触发一次叫号
    visibleClock.setVisible(true);
    visibleClock.advanceVisible(1200);
    expect(callCount).toBe(1);
    expect(missCount).toBe(0);

    // 继续推进到 35000ms 及之后，叫号绝不重复触发，过号仅触发一次
    visibleClock.advanceVisible(32_800);
    expect(callCount).toBe(1);
    expect(missCount).toBe(1);

    visibleClock.advanceVisible(10_000);
    expect(callCount).toBe(1);
    expect(missCount).toBe(1);
  });

  it('补充 3：ServerWallClock 的单调守卫——迟到 / 乱序的服务端时刻不收（时钟不倒退），本地估计跑快后的纠偏照收；由来访答复的 serverTimeMs 校准', () => {
    const clock = new ServerWallClock(createBeijingTimestamp(10, 0));
    // 构造参数只有一个：非有限数直接拒绝
    expect(() => new ServerWallClock(Number.NaN)).toThrow(/finite/);
    // 本地按帧推进 5 分钟（估计值），服务端样本 10:04:30 比估计小但比上一次样本大：照收（纠偏）
    clock.advanceWallMs(5 * 60_000);
    expect(clock.syncFromVisit({ serverTimeMs: createBeijingTimestamp(10, 4) + 30_000 })).toEqual({ accepted: true, serverNowMs: createBeijingTimestamp(10, 4) + 30_000 });
    expect(clock.nowMs()).toBe(createBeijingTimestamp(10, 4) + 30_000);
    // 比上一次样本还早的（迟到 / 乱序的响应）：不收，时钟不动
    expect(clock.syncServerTime(createBeijingTimestamp(10, 4))).toEqual({ accepted: false, reason: 'stale', serverNowMs: createBeijingTimestamp(10, 4) + 30_000 });
    expect(clock.nowMs()).toBe(createBeijingTimestamp(10, 4) + 30_000);
    // 相等（同一毫秒的重复答复）照收；非有限数不收
    expect(clock.syncServerTime(createBeijingTimestamp(10, 4) + 30_000).accepted).toBe(true);
    expect(clock.syncServerTime(Number.NaN)).toEqual({ accepted: false, reason: 'not_finite', serverNowMs: createBeijingTimestamp(10, 4) + 30_000 });
    expect(clock.syncServerTime(Number.POSITIVE_INFINITY).accepted).toBe(false);
    // 单调守卫的基准是服务端样本，不是本地推进：本地推进不会挡住之后更早一点的服务端纠偏
    clock.advanceWallMs(60_000);
    expect(clock.syncServerTime(createBeijingTimestamp(10, 5)).accepted).toBe(true);
    expect(clock.nowMs()).toBe(createBeijingTimestamp(10, 5));
    expect(clock.minuteOfDay()).toBe(10 * 60 + 5);
    // 按帧推进的亚毫秒增量只留在内部累计：对外 nowMs() 一律整数毫秒。
    // 否则 serviceRuntime.tick(dtMs, performance.now()) 的差值会把小数带进学习记录，存档校验 learning.recent[].at 整数失败（422）。
    const tickClock = new ServerWallClock(1_000);
    for (let i = 0; i < 60; i += 1) tickClock.advanceWallMs(16.666);
    expect(Number.isInteger(tickClock.nowMs())).toBe(true);
    expect(tickClock.nowMs()).toBe(1_000 + 999);
  });

  it('生产模式严格拒绝未注册服务或无权威 adapter 的服务', () => {
    const prodRegistry = new ServiceRegistry('production');

    // 未注册场所/服务
    expect(() => prodRegistry.resolveExecutable('unknown_venue', 'unknown_service')).toThrow(
      /Unregistered venue/,
    );

    // 注册场所与服务，但未注册 adapter
    const cafe = createCafeDemoBundle(true);
    prodRegistry.registerVenue(cafe.venue);
    prodRegistry.registerService(cafe.services[0]);
    expect(() => prodRegistry.resolveExecutable(cafe.venue.venueId, cafe.services[0].serviceId)).toThrow(
      /Missing settlement adapter/,
    );

    // 生产模式注册非权威 adapter 直接拒绝
    const mock = createCafeDemoBundle(false);
    expect(() => prodRegistry.registerSettlementAdapter(mock.adapter!)).toThrow(
      /Production mode rejects non-authoritative settlement adapter/,
    );
    // 场所定义不自检（常用站位不在 stationRefs 里）就不登记；服务定义不自检（需要权威结算却指向别处的适配器）也不登记
    expect(() => prodRegistry.registerVenue({ ...cafe.venue, serviceAnchorId: 'cafe_nowhere' })).toThrow(/serviceAnchorId "cafe_nowhere" 不在它的 stationRefs 里/);
    expect(() => prodRegistry.registerService({ ...cafe.services[0], settlementAdapterId: 'bank' })).toThrow(/却指向 "bank" 的结算适配器/);
    expect(() => prodRegistry.registerService({ ...cafe.services[0], steps: [{ ...cafe.services[0].steps[0], kind: 'teleport' as never }] })).toThrow(/种类 "teleport" 不合法/);
  });

  it('补充 5 / E59-06（单元半边）：cafe_demo / clinic_demo / library_demo 不改核心跑完整生命周期，形状按 §8；编造数字只在夹具里', async () => {
    // 模拟适配器按「模拟」的本义是非权威的：用测试模式的注册表；生产模式会拒绝它们（上一条用例）
    const registry = new ServiceRegistry('test');
    const bundles = registerAllDemoVenues(registry);
    expect(bundles.map((bundle) => bundle.venue.venueId)).toEqual(['cafe_demo', 'clinic_demo', 'library_demo']);
    // 三个夹具都不在五个核心营业场所里，也不进正式路由（正式路由 = 核心营业场所目录）
    for (const bundle of bundles) expect((CORE_VENUES as readonly string[]).includes(bundle.venue.venueId)).toBe(false);

    const visibleClock = new VisibleScopeClock(true);
    const serverClock = new ServerWallClock(createBeijingTimestamp(10, 30));
    const runtime = new ServiceTaskRuntime({ registry, visibleClock, serverClock, actorId: 'c1' });
    // 夹具数据里没有 defaultRewardCoins 这个字段（工资只来自适配器回执）
    for (const bundle of bundles) {
      expect(JSON.stringify(bundle.venue)).not.toMatch(/defaultRewardCoins|rewardCoins/);
      for (const service of bundle.services) expect(service).not.toHaveProperty('defaultRewardCoins');
      runtime.configureQueueFromVenue(bundle.venue);
    }

    // ── cafe_demo：2 个工作台、2 个排队位、1 个座椅、1 位临时访客；单品与组合两种需求各 1 步；模拟结算 ──
    const cafe = bundles[0];
    expect(cafe.venue.stationRefs.map((ref) => ref.entityId)).toEqual(expect.arrayContaining(['cafe_barista_station', 'cafe_espresso_station', 'cafe_window_seat', ...CAFE_DEMO_QUEUE_SPOT_IDS]));
    expect(cafe.venue.queueSpotIds).toEqual([...CAFE_DEMO_QUEUE_SPOT_IDS]);
    expect(cafe.services.map((service) => [service.serviceId, service.steps.length, service.kind])).toEqual([
      ['cafe_latte_order', 1, 'service'],
      ['cafe_breakfast_combo', 1, 'service'],
    ]);
    expect(cafe.services[0].metadata?.demand).toEqual(['latte']);
    expect(cafe.services[1].metadata?.demand).toEqual(['latte', 'croissant']);
    expect(cafe.adapter?.isAuthoritative).toBe(false);
    for (const [index, serviceId] of ['cafe_latte_order', 'cafe_breakfast_combo'].entries()) {
      const taskId = `demo-cafe-${index}`;
      // 访客入队（物理队列，2 个位，前一位已走所以又是队首）、走到排队位、被叫到咖啡师台、制作、结算
      const ticket = runtime.queueManager.enqueue({ venueId: 'cafe_demo', actorRef: CAFE_DEMO_VISITOR.actorRef, serviceId, policy: 'physical_fifo', taskId });
      expect(ticket.spotIndex).toBe(0);
      const record = await runtime.issueTask({ taskId, venueId: 'cafe_demo', serviceId, customerId: CAFE_DEMO_VISITOR.actorRef, queueTicketId: ticket.ticketId, commandId: `cmd-${taskId}` });
      expect(record.anchorId).toBe(CAFE_DEMO_QUEUE_SPOT_IDS[0]);
      expect(() => runtime.advanceStage(taskId, 'active')).toThrow(/has not arrived yet/);
      runtime.queueManager.markArrived('cafe_demo', ticket.ticketId);
      runtime.queueManager.confirmArrival('cafe_demo', ticket.ticketId);
      runtime.advanceStage(taskId, 'active');
      expect(() => runtime.advanceStage(taskId, 'ready')).toThrow(/not ready/);
      runtime.completeStep(taskId, record.service.steps[0].stepId);
      runtime.advanceStage(taskId, 'ready');
      const receipt = await runtime.settleTask(taskId);
      expect(receipt).toMatchObject({ authoritative: true, stage: 'settled', rewardCoins: index === 0 ? 5 : 8 });
      expect(ticket.status).toBe('completed');
      expect(runtime.getActiveTask(taskId)).toBeUndefined();
      visibleClock.advanceVisible(VISIBLE_TIMING_PRESETS.BUS_DEPARTURE_BUFFER_MS);
    }
    expect(runtime.queueManager.occupancy('cafe_demo')).toEqual({});

    // ── clinic_demo：取号机、1 个站位、2 种服务、仅测试的预约窗口；无需工资 / 消费也跑同一条生命周期 ──
    const clinic = bundles[1];
    expect(clinic.venue).toMatchObject({ queuePolicy: 'appointment', waitingAnchorId: 'clinic_ticket_kiosk', serviceAnchorId: 'clinic_exam_chair' });
    expect(clinic.services.map((service) => service.serviceId)).toEqual(['clinic_checkup', 'clinic_vaccination']);
    expect(clinic.adapter).toBeUndefined();
    for (const service of clinic.services) {
      expect(service.requiresSettlementAuthority).toBe(false);
      expect(service).not.toHaveProperty('settlementAdapterId');
    }
    for (const [index, serviceId] of clinic.services.map((service) => service.serviceId).entries()) {
      const taskId = `demo-clinic-${index}`;
      const start = visibleClock.elapsedMs() + CLINIC_DEMO_APPOINTMENT_WINDOW_MS.openAfterMs;
      const ticket = runtime.queueManager.enqueue({ venueId: 'clinic_demo', actorRef: 'patient', serviceId, policy: 'appointment', taskId, window: { startVisibleMs: start, endVisibleMs: start + CLINIC_DEMO_APPOINTMENT_WINDOW_MS.closeAfterMs } });
      await runtime.issueTask({ taskId, venueId: 'clinic_demo', serviceId, customerId: 'patient', queueTicketId: ticket.ticketId, commandId: `cmd-${taskId}` });
      expect(runtime.getActiveTask(taskId)?.anchorId).toBe('clinic_ticket_kiosk');
      expect(() => runtime.advanceStage(taskId, 'active')).toThrow(/has not arrived yet/);
      visibleClock.advanceVisible(CLINIC_DEMO_APPOINTMENT_WINDOW_MS.openAfterMs);
      expect(ticket.status).toBe('called');
      runtime.queueManager.confirmArrival('clinic_demo', ticket.ticketId);
      runtime.advanceStage(taskId, 'active');
      runtime.completeStep(taskId, runtime.getActiveTask(taskId)!.service.steps[0].stepId);
      runtime.advanceStage(taskId, 'ready');
      // 没有结算适配器：不能 settle，finishTask 办结；全程没有任何金额
      await expect(runtime.settleTask(taskId)).rejects.toThrow(/no settlement adapter; use finishTask/);
      expect(runtime.finishTask(taskId).authoritativeStage).toBe('settled');
      expect(runtime.settledEvents()).toEqual([]);
    }

    // ── library_demo：没有 NPC 顾客、没有支付、一步借阅；验证结账不是所有任务的必经阶段 ──
    const library = bundles[2];
    expect(library.venue).toMatchObject({ queuePolicy: 'none', roleIds: [] });
    expect(library.services).toHaveLength(1);
    expect(library.services[0].steps.map((step) => [step.kind, step.verificationId])).toEqual([['verify', 'scan_book']]);
    expect(library.adapter).toBeUndefined();
    const record = await runtime.issueTask({ taskId: 'demo-library-1', venueId: 'library_demo', serviceId: 'library_book_checkout', commandId: 'cmd-demo-library-1' });
    expect(record).not.toHaveProperty('customerId');
    expect(record).not.toHaveProperty('queueTicketId');
    expect(record.bundle.acquiredOrder).toEqual(['stationOccupancy', 'actionLock']);
    runtime.advanceStage(record.taskId, 'active');
    runtime.completeStep(record.taskId, 'scan_book');
    runtime.advanceStage(record.taskId, 'ready');
    runtime.finishTask(record.taskId);
    expect(runtime.getActiveTask('demo-library-1')).toBeUndefined();
    // 三个夹具跑完：没有残留资源、计时器，也没有发过任何领域事件（没有工资可发）
    expect(runtime.resources.listOpenBundles()).toEqual([]);
    expect(runtime.queueManager.pendingTimerCount()).toBe(0);
    expect(runtime.settledEvents()).toEqual([]);
    // 同一批夹具对象登记到第二个注册表也不需要改核心
    const again = new ServiceRegistry('test');
    for (const bundle of bundles) registerDemoBundle(again, bundle);
    for (const bundle of bundles) expect(again.getVenue(bundle.venue.venueId)).toBe(bundle.venue);
  });
});
