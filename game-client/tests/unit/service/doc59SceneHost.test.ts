/**
 * 59 号 M-UIRT / SUP-1 / SUP-3：UI 层场景服务宿主（ui/scene/serviceRuntime.ts 的 SceneServiceHost）。
 *
 * - 宿主拥有内核实例（可见时钟、服务端墙钟、队列、资源协调器、工单运行层），由现有场景 tick 驱动：可见时钟按 dt、墙钟按真实流逝；
 * - 可见时钟绑定 visibilitychange：隐藏即冻结，恢复不重复触发；
 * - scope 销毁自动离场回滚（逆序）且不取消服务端任务；
 * - 补充 1：进店 / 重载后从服务端投影恢复工单、队列票与可见计时；
 * - 补充 3：过号 / 叫号截止只在可见时钟上；墙钟只管有效性（过期清扫，且不重复发取消）；
 * - 打烊 / 被接管（close）按逆序释放；带 actorId 时结算后的领域事件经总线发布。
 * 全部时间注入，不等真实时间。
 */
import { describe, expect, it, vi } from 'vitest';
import type { CommittedDomainEvent } from '../../../src/core/domainEvents';
import type {
  ActiveTaskProjection,
  RehydrateTaskSnapshot,
  ServiceSettlementAdapter,
} from '../../../src/core/service/contracts';
import { VISIBLE_TIMING_PRESETS } from '../../../src/core/service/serviceClocks';
import { ServiceRegistry } from '../../../src/core/service/serviceRuntime';
import { registerFourCoreVenues, type FourCoreVenueAdapters } from '../../../src/core/service/fourVenuesAdapter';
import { SceneScope } from '../../../src/ui/scope';
import {
  SceneServiceHost,
  createSceneServiceHost,
  defaultStationOf,
  snapshotFromActiveTask,
  type VisibilityDocumentTarget,
} from '../../../src/ui/scene/service/serviceRuntime';

class FakeVisibilityDocument extends EventTarget implements VisibilityDocumentTarget {
  visibilityState: DocumentVisibilityState = 'visible';
  hidden = false;

  setHidden(nextHidden: boolean): void {
    this.hidden = nextHidden;
    this.visibilityState = nextHidden ? 'hidden' : 'visible';
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

/** 2026-12-14 10:00 北京时间（02:00 UTC）—— 四家店都在营业 */
const OPEN_AT = Date.UTC(2026, 11, 14, 2, 0, 0);

interface AdapterLog {
  readonly issued: string[];
  readonly settled: string[];
  readonly cancelled: Array<{ taskId: string; reason: string }>;
}

interface AdapterOptions {
  /** 这些工单的取消被服务端拒绝 */
  rejectCancel?: ReadonlySet<string>;
  /** 取消的答复悬着（用 resolveCancel 让它落地） */
  deferCancel?: boolean;
  cancelError?: (taskId: string) => unknown;
}

function makeAdapters(log: AdapterLog, opts: AdapterOptions = {}): FourCoreVenueAdapters {
  let resolveCancel: (() => void) | null = null;
  const make = (venueId: keyof FourCoreVenueAdapters): ServiceSettlementAdapter => ({
    adapterId: `auth:${venueId}`,
    venueId,
    isAuthoritative: true,
    async issue(input) {
      log.issued.push(input.taskId);
      return { taskId: input.taskId, stage: 'issued' };
    },
    async settle(input) {
      log.settled.push(input.taskId);
      return {
        taskId: input.taskId,
        authoritative: true,
        stage: 'settled',
        settledAtMs: Date.UTC(2026, 11, 14, 2, 30, 0),
        rewardCoins: 20,
      };
    },
    async cancel(input) {
      log.cancelled.push({ taskId: input.taskId, reason: input.reason });
      if (opts.cancelError && opts.cancelError(input.taskId) !== undefined) throw opts.cancelError(input.taskId);
      if (opts.deferCancel) await new Promise<void>((resolve) => {
        resolveCancel = resolve;
      });
      return {
        taskId: input.taskId,
        stage: input.reason === 'expired' ? 'expired' : 'cancelled',
        cancelledAtMs: Date.UTC(2026, 11, 14, 2, 35, 0),
        reason: input.reason,
      };
    },
  });
  const adapters = { supermarket: make('supermarket'), bank: make('bank'), hair_salon: make('hair_salon'), bus_company: make('bus_company'), boutique: make('boutique') };
  return Object.assign(adapters, {
    resolveCancel: () => resolveCancel?.(),
  });
}

type TestAdapters = FourCoreVenueAdapters & { resolveCancel(): void };

function createRegistry(adapters: FourCoreVenueAdapters): ServiceRegistry {
  const registry = new ServiceRegistry('production');
  registerFourCoreVenues(registry, adapters);
  return registry;
}

interface HostSetup {
  readonly registry: ServiceRegistry;
  readonly adapters: TestAdapters;
  readonly log: AdapterLog;
  readonly published: CommittedDomainEvent[];
  readonly bus: { publish: (ev: CommittedDomainEvent) => boolean };
}

function setup(opts: AdapterOptions = {}): HostSetup {
  const log: AdapterLog = { issued: [], settled: [], cancelled: [] };
  const adapters = makeAdapters(log, opts) as TestAdapters;
  const published: CommittedDomainEvent[] = [];
  const bus = {
    publish: (ev: CommittedDomainEvent): boolean => {
      published.push(ev);
      return true;
    },
  };
  return { registry: createRegistry(adapters), adapters, log, published, bus };
}

interface HostOptions {
  readonly documentTarget?: VisibilityDocumentTarget;
  readonly actorId?: string;
  readonly initialServerMs?: number;
  readonly setup?: HostSetup;
}

function createHost(venueId: 'supermarket' | 'bank' | 'hair_salon' | 'bus_company', scope: SceneScope, opts: HostOptions = {}): SceneServiceHost {
  const kernel = opts.setup ?? setup();
  return createSceneServiceHost({
    venueId,
    scope,
    registry: kernel.registry,
    ...(opts.actorId !== undefined ? { actorId: opts.actorId } : {}),
    initialServerMs: opts.initialServerMs ?? OPEN_AT,
    domainEventBus: kernel.bus,
    documentTarget: opts.documentTarget ?? new FakeVisibilityDocument(),
  });
}

describe('doc59 SceneServiceHost', () => {
  it('freezes VisibleScopeClock on visibilitychange hidden and resumes without duplicate firing', () => {
    const scope = new SceneScope();
    const fakeDoc = new FakeVisibilityDocument();
    const host = createHost('bank', scope, { documentTarget: fakeDoc });

    const onBankCall = vi.fn();
    const onBankMiss = vi.fn();
    const onBusDepart = vi.fn();

    host.visibleClock.scheduleAfter(VISIBLE_TIMING_PRESETS.BANK_CALL_DELAY_MS, onBankCall);
    host.visibleClock.scheduleAfter(VISIBLE_TIMING_PRESETS.BANK_MISS_TIMEOUT_MS, onBankMiss);
    host.visibleClock.scheduleAfter(VISIBLE_TIMING_PRESETS.BUS_DEPARTURE_BUFFER_MS, onBusDepart);

    // Advance 400ms while visible: none due yet
    host.tickVisible(400);
    expect(onBusDepart).not.toHaveBeenCalled();
    expect(onBankCall).not.toHaveBeenCalled();
    expect(host.visibleClock.elapsedMs()).toBe(400);

    // Hide page / lock screen: clock freezes completely even if large dt arrives
    fakeDoc.setHidden(true);
    expect(host.visibleClock.isVisible()).toBe(false);
    host.tickVisible(60_000);
    expect(host.visibleClock.elapsedMs()).toBe(400);
    expect(onBusDepart).not.toHaveBeenCalled();
    expect(onBankCall).not.toHaveBeenCalled();
    expect(onBankMiss).not.toHaveBeenCalled();

    // Restore visibility: bus 500ms fires after +100ms, bank 2200ms after +1800ms
    fakeDoc.setHidden(false);
    expect(host.visibleClock.isVisible()).toBe(true);
    host.tickVisible(100);
    expect(onBusDepart).toHaveBeenCalledTimes(1);
    expect(onBankCall).not.toHaveBeenCalled();

    host.tickVisible(1700);
    expect(onBankCall).toHaveBeenCalledTimes(1);
    expect(onBankMiss).not.toHaveBeenCalled();

    // Hide & show again: already-fired callbacks must never duplicate
    fakeDoc.setHidden(true);
    fakeDoc.setHidden(false);
    host.tickVisible(VISIBLE_TIMING_PRESETS.BANK_MISS_TIMEOUT_MS);
    expect(onBusDepart).toHaveBeenCalledTimes(1);
    expect(onBankCall).toHaveBeenCalledTimes(1);
    expect(onBankMiss).toHaveBeenCalledTimes(1);

    scope.dispose();
  });

  it('auto-reverts unsettled hair_salon previewAppearanceOverride and releases resources on scope.dispose without cancelling server task', async () => {
    const kernel = setup();
    const scope = new SceneScope();
    const fakeDoc = new FakeVisibilityDocument();
    const host = createHost('hair_salon', scope, { documentTarget: fakeDoc, setup: kernel });

    const releaseOrder: string[] = [];
    const record = await host.runtime.issueTask({
      taskId: 'salon-task-1',
      venueId: 'hair_salon',
      serviceId: 'hair_stylist',
      customerId: 'npc_mia',
      onReleaseLease: () => releaseOrder.push('participantLease'),
      onReleaseQueueSlot: () => releaseOrder.push('queueSlot'),
      onReleaseStation: () => releaseOrder.push('stationOccupancy'),
      onReleaseActionLock: () => releaseOrder.push('actionLock'),
    });

    const revertedReasons: string[] = [];
    host.runtime.resources.acquirePreviewAppearanceOverride(
      record.taskId,
      'preview:npc_mia:salon-task-1',
      'npc_mia',
      ['hair_style_bob', 'hair_color_pink'],
      (reason) => {
        revertedReasons.push(reason);
        releaseOrder.push('previewAppearanceOverride');
      },
    );

    // Scene switch / unmount via SceneScope.dispose()
    scope.dispose();

    expect(host.isDisposed()).toBe(true);
    expect(revertedReasons).toEqual(['scene_exit']);
    expect(releaseOrder).toEqual([
      'previewAppearanceOverride',
      'actionLock',
      'stationOccupancy',
      'queueSlot',
      'participantLease',
    ]);
    expect(host.runtime.getActiveTask('salon-task-1')).toBeUndefined();
    // Local scene exit must NOT cancel the authoritative server task
    expect(kernel.log.cancelled).toEqual([]);
  });

  it('rehydrates active server task cleanly upon re-entering the venue', () => {
    const kernel = setup();
    const firstScope = new SceneScope();
    const firstHost = createHost('hair_salon', firstScope, { setup: kernel });

    // Leave venue first
    firstScope.dispose();
    expect(firstHost.isDisposed()).toBe(true);

    // Re-enter venue with a fresh SceneScope and SceneServiceHost
    const secondScope = new SceneScope();
    const secondHost = createHost('hair_salon', secondScope, { setup: kernel });

    const snapshot: RehydrateTaskSnapshot = {
      taskId: 'salon-task-rehydrate-1',
      venueId: 'hair_salon',
      serviceId: 'hair_stylist',
      customerId: 'npc_mia',
      authoritativeStage: 'active',
      completedStepIds: ['wash'],
      previewAppearanceKeys: ['hair_style_bob'],
      issuedAtServerMs: Date.UTC(2026, 11, 14, 1, 55, 0),
    };

    const hydratedPlacements: Array<{ customerId: string; anchorId: string; stage: string }> = [];
    const revertOnSecondExit = vi.fn();

    const restored = secondHost.rehydrateFromServer(snapshot, {
      onHydrateCustomer: (placement) => {
        hydratedPlacements.push({
          customerId: placement.customerId,
          anchorId: placement.anchorId,
          stage: placement.stage,
        });
      },
      onRevertPreviewAppearance: revertOnSecondExit,
    });

    expect(restored.rehydrated).toBe(true);
    expect(restored.authoritativeStage).toBe('active');
    expect(restored.clientDisplayStage).toBe('performing');
    expect(restored.completedStepIds).toEqual(['wash']);
    expect(hydratedPlacements).toEqual([
      {
        customerId: 'npc_mia',
        anchorId: 'seat_style',
        stage: 'active',
      },
    ]);

    // Disposing the second scope also cleanly rolls back the rehydrated preview override
    secondScope.dispose();
    expect(revertOnSecondExit).toHaveBeenCalledWith('scene_exit');
  });

  it('owns the kernel instances and is driven by the scene tick: queue deadlines on the visible clock, the wall clock on real elapsed time, a stale server sample refused', async () => {
    const kernel = setup();
    const scope = new SceneScope();
    const fakeDoc = new FakeVisibilityDocument();
    const host = createHost('bank', scope, { documentTarget: fakeDoc, setup: kernel });
    expect(host.visibleClock).toBe(host.runtime.visibleClock);
    expect(host.serverClock).toBe(host.runtime.serverClock);
    expect(host.queueManager).toBe(host.runtime.queueManager);
    expect(host.resources).toBe(host.runtime.resources);
    expect(host.venue.venueId).toBe('bank');
    expect(host.serverClock.nowMs()).toBe(OPEN_AT);

    const events: string[] = [];
    host.on((event) => {
      if (event.type === 'queue') events.push(`${event.queue}:${event.ticketId}`);
      else if (event.type !== 'tick') events.push(event.type);
    });

    const record = await host.startWorkOrder({ taskId: 'bank-dep-1', serviceId: 'deposit', customerId: 'c1' });
    // 内核先排票再落工单记录，所以队列事件先于 issued 到达
    expect(events).toEqual(['enqueued:bank-q-1', 'issued']);
    const ticketId = record.queueTicketId!;

    // 取号后 2200ms 叫号：差 1ms 不叫；到点叫到 2 号柜台（存取款去 2 号），队列事件经宿主转给监听者
    host.tick(1000, 1000);
    host.tick(1199, 2199);
    expect(host.queueManager.getTicket('bank', ticketId)!.status).toBe('waiting');
    host.tick(1, 2200);
    expect(host.queueManager.getTicket('bank', ticketId)).toMatchObject({ status: 'called', stationRef: 'counter_2', callDeadlineVisibleMs: 2200 + VISIBLE_TIMING_PRESETS.BANK_MISS_TIMEOUT_MS });
    expect(events).toContain('called:bank-q-1');

    // 墙钟按 nowMs 的真实流逝走：页面藏了 60 秒（rAF 不跑、恢复后 dt 被钳制），可见时钟冻结、服务端时间照走
    fakeDoc.setHidden(true);
    host.tick(16, 60_000 + 2216);
    expect(host.visibleClock.elapsedMs()).toBe(2200);
    expect(host.serverClock.nowMs()).toBe(OPEN_AT + 62_216);
    // 叫号后的过号倒计时在隐藏期间不走：恢复后还要再等满 35000ms
    fakeDoc.setHidden(false);
    host.tick(VISIBLE_TIMING_PRESETS.BANK_MISS_TIMEOUT_MS - 1, 60_000 + 2216 + 35_000 - 1);
    expect(host.queueManager.getTicket('bank', ticketId)!.status).toBe('called');
    host.tick(1, 60_000 + 2216 + 35_000);
    expect(host.queueManager.getTicket('bank', ticketId)!.status).toBe('missed');
    expect(events).toContain('missed:bank-q-1');

    // nowMs 不单调（或省略）时墙钟退回按 dt 推进，绝不倒退
    const before = host.serverClock.nowMs();
    host.tick(5, 100);
    expect(host.serverClock.nowMs()).toBe(before + 5);

    // 不早于上一次样本的服务端时刻照收（本地估计的纠偏）；比上一次样本还早的迟到样本不收，可见时钟完全不受影响
    const visibleBefore = host.visibleClock.elapsedMs();
    expect(host.syncFromVisit({ serverTimeMs: OPEN_AT + 100_000 })).toEqual({ accepted: true, serverNowMs: OPEN_AT + 100_000 });
    expect(host.syncFromVisit({ serverTimeMs: OPEN_AT + 1000 })).toEqual({ accepted: false, reason: 'stale', serverNowMs: OPEN_AT + 100_000 });
    expect(host.visibleClock.elapsedMs()).toBe(visibleBefore);
    scope.dispose();
  });

  it('sweeps expired work orders once per tick guard: local release first, the server cancel is not duplicated while in flight, tickets retire', async () => {
    const kernel = setup({ deferCancel: true });
    const scope = new SceneScope();
    const host = createHost('hair_salon', scope, { setup: kernel });
    const events: string[] = [];
    host.on((event) => {
      if (event.type !== 'tick' && event.type !== 'queue') events.push(`${event.type}${event.reason ? `:${event.reason}` : ''}`);
    });
    const order: string[] = [];
    const record = await host.startWorkOrder({
      taskId: 'salon-exp-1',
      serviceId: 'hair_stylist',
      customerId: 'npc_mia',
      expiresAtServerMs: OPEN_AT + 1000,
      onReleaseLease: () => order.push('participantLease'),
      onReleaseQueueSlot: () => order.push('queueSlot'),
      onReleaseStation: () => order.push('stationOccupancy'),
      onReleaseActionLock: () => order.push('actionLock'),
    });
    const bundle = host.resources.getBundle(record.taskId)!;

    // 没到截止时刻（差 1ms）：不清扫
    host.tick(999, 999);
    expect(kernel.log.cancelled).toEqual([]);
    expect(bundle.finalized).toBe(false);

    // 到点（时刻已到 = 过期）：本地先按逆序释放（expired），服务端的取消只发一次；上一次还没回来时再 tick 不重复发
    host.tick(1, 1000);
    expect(bundle.finalizedBy).toBe('expired');
    expect(order).toEqual(['actionLock', 'stationOccupancy', 'queueSlot', 'participantLease']);
    expect(kernel.log.cancelled).toEqual([{ taskId: 'salon-exp-1', reason: 'expired' }]);
    host.tick(500, 1501);
    host.tick(500, 2001);
    expect(kernel.log.cancelled).toHaveLength(1);
    await Promise.resolve();
    kernel.adapters.resolveCancel();
    await vi.waitFor(() => expect(host.listWorkOrders()).toEqual([]));
    expect(host.queueManager.listTickets('hair_salon').map((ticket) => ticket.status)).toEqual(['expired']);
    expect(events).toEqual(['issued', 'expired:expired']);
    scope.dispose();
  });

  it('cancel rejected by the server releases locally at once: 4xx is final, a network failure is retried on later ticks', async () => {
    let networkDown = true;
    const kernel = setup({ cancelError: (taskId) => (taskId === 'stylist-gone' ? { status: 404 } : taskId === 'stylist-net' && networkDown ? new Error('network down') : undefined) });
    const scope = new SceneScope();
    const host = createHost('hair_salon', scope, { setup: kernel });
    const order: string[] = [];
    const gone = await host.startWorkOrder({ taskId: 'stylist-gone', serviceId: 'hair_stylist', customerId: 'npc_mia', onReleaseLease: () => order.push('participantLease') });
    await expect(host.cancelWorkOrder('stylist-gone')).rejects.toMatchObject({ status: 404 });
    // 本地已释放：资源包定稿（cancelled）、租约回调已调用、工单不再列出；服务端拒绝了就不再重试
    expect(host.resources.getBundle(gone.taskId)).toMatchObject({ finalized: true, finalizedBy: 'cancelled' });
    expect(order).toEqual(['participantLease']);
    expect(host.releasedTaskIds.has('stylist-gone')).toBe(true);
    expect(host.listWorkOrders()).toEqual([]);
    expect(host.getWorkOrder('stylist-gone')).toBeUndefined();
    host.tick(10_000, 10_000);
    expect(kernel.log.cancelled.filter((entry) => entry.taskId === 'stylist-gone')).toHaveLength(1);
    // 已释放的工单不能再推进
    expect(() => host.completeStep('stylist-gone', 'advance_service_work')).toThrow(/not found/);
    expect(await host.cancelWorkOrder('stylist-gone')).toEqual({ cancelled: false, stage: 'settled', reason: 'cancelled' });

    // 断网：同样本地立刻释放；之后每隔 5 秒（墙钟）重试一次，回答回来就清掉
    const net = await host.startWorkOrder({ taskId: 'stylist-net', serviceId: 'hair_stylist', customerId: 'npc_sam', onReleaseLease: () => order.push('lease:net') });
    await expect(host.cancelWorkOrder('stylist-net')).rejects.toThrow('network down');
    expect(host.resources.getBundle(net.taskId)!.finalizedBy).toBe('cancelled');
    expect(order).toEqual(['participantLease', 'lease:net']);
    expect(host.releasedTaskIds.has('stylist-net')).toBe(true);
    // 释放时刻墙钟在 OPEN_AT + 10_000，下次重试在 +5 秒；差 1ms 不重试，到点重试一次
    host.tick(4999, 14_999);
    expect(kernel.log.cancelled.filter((entry) => entry.taskId === 'stylist-net')).toHaveLength(1);
    networkDown = false;
    host.tick(1, 15_000);
    expect(kernel.log.cancelled.filter((entry) => entry.taskId === 'stylist-net')).toHaveLength(2);
    await vi.waitFor(() => expect(host.releasedTaskIds.has('stylist-net')).toBe(false));
    expect(host.runtime.getActiveTask('stylist-net')).toBeUndefined();
    scope.dispose();
  });

  it('close (shop_closed / takeover) releases every open work order in rollback order without touching the server, then refuses new work', async () => {
    const kernel = setup();
    const scope = new SceneScope();
    const host = createHost('hair_salon', scope, { setup: kernel });
    const events: string[] = [];
    host.on((event) => {
      if (event.type !== 'tick' && event.type !== 'queue') events.push(`${event.type}${event.reason ? `:${event.reason}` : ''}`);
    });
    const order: string[] = [];
    const first = await host.startWorkOrder({
      taskId: 'salon-a',
      serviceId: 'hair_stylist',
      customerId: 'npc_mia',
      onReleaseLease: () => order.push('participantLease'),
      onReleaseQueueSlot: () => order.push('queueSlot'),
      onReleaseStation: () => order.push('stationOccupancy'),
      onReleaseActionLock: () => order.push('actionLock'),
    });
    host.resources.acquirePreviewAppearanceOverride(first.taskId, 'preview:npc_mia:salon-a', 'npc_mia', ['hair_style_bob'], (reason) => {
      order.push(`previewAppearanceOverride:${reason}`);
    });
    await host.startWorkOrder({ taskId: 'salon-b', serviceId: 'makeup_artist', customerId: 'npc_grace', onReleaseLease: () => order.push('participantLease:b') });
    // 绑定事后拿到的真实释放动作（租约句柄在签发之后才申请得到）
    host.bindRelease(first.taskId, 'participantLease', () => order.push('worldNpcs.endLease'));

    host.close('takeover');

    expect(host.closedReason).toBe('takeover');
    expect(order).toEqual([
      'previewAppearanceOverride:takeover',
      'actionLock',
      'stationOccupancy',
      'queueSlot',
      'participantLease',
      'worldNpcs.endLease',
      'participantLease:b',
    ]);
    expect(kernel.log.cancelled).toEqual([]);
    expect(host.listWorkOrders()).toEqual([]);
    expect(host.runtime.listActiveTasks('hair_salon')).toEqual([]);
    expect(events).toEqual(['issued', 'issued', 'released:takeover', 'released:takeover', 'closed']);
    expect(host.resources.getBundle(first.taskId)).toMatchObject({ finalized: true, finalizedBy: 'takeover' });
    await expect(host.startWorkOrder({ taskId: 'salon-c', serviceId: 'hair_stylist' })).rejects.toThrow(/closed \(takeover\)/);
    expect(() => host.rehydrateFromServer({ taskId: 'x', venueId: 'hair_salon', serviceId: 'hair_stylist', authoritativeStage: 'active', issuedAtServerMs: OPEN_AT })).toThrow(/closed \(takeover\)/);
    // 重复关闭无效；宿主还活着（场景可能还挂着），只是不能再办业务
    host.close('shop_closed');
    expect(host.closedReason).toBe('takeover');
    expect(host.isDisposed()).toBe(false);
    expect(() => host.close('shop_closed')).not.toThrow();
    scope.dispose();
  });

  it('bindRelease composes with the release given at issue time and fires at once when the bundle is already released', async () => {
    const kernel = setup();
    const scope = new SceneScope();
    const host = createHost('supermarket', scope, { setup: kernel });
    const order: string[] = [];
    const record = await host.startWorkOrder({ taskId: 'stock-1', serviceId: 'stock_clerk', onReleaseStation: () => order.push('station') });
    host.bindRelease(record.taskId, 'stationOccupancy', () => order.push('seat'));
    host.bindRelease(record.taskId, 'actionLock', () => order.push('lock'));
    host.close('shop_closed');
    // 同一种占用：签发时给的释放先执行，事后绑定的接着执行
    expect(order).toEqual(['lock', 'station', 'seat']);
    // 包已经释放：事后绑定的释放动作立刻执行，不留悬挂租约
    host.bindRelease(record.taskId, 'participantLease', () => order.push('late'));
    host.bindRelease('unknown-task', 'participantLease', () => order.push('unknown'));
    expect(order).toEqual(['lock', 'station', 'seat', 'late', 'unknown']);
    scope.dispose();
  });

  it('confirmArrival gates service: a called ticket must reach the counter before the work order can go active, and a busy counter refuses', async () => {
    const kernel = setup();
    const scope = new SceneScope();
    const host = createHost('bank', scope, { setup: kernel });
    const a = await host.startWorkOrder({ taskId: 'bank-a', serviceId: 'deposit', customerId: 'c1' });
    const b = await host.startWorkOrder({ taskId: 'bank-b', serviceId: 'deposit', customerId: 'c2' });
    expect(() => host.completeStep(a.taskId, 'bank_deposit')).toThrow(/only be done while task .* is active/);
    host.tick(2200, 2200);
    // 两位都去 2 号柜台：先到的被叫，后到的等柜台空出来
    expect(host.queueManager.getTicket('bank', a.queueTicketId!)!.status).toBe('called');
    expect(host.queueManager.getTicket('bank', b.queueTicketId!)!.status).toBe('waiting');
    expect(() => host.confirmArrival(b.taskId)).toThrow(/busy/);
    expect(host.getWorkOrder(b.taskId)!.authoritativeStage).toBe('issued');
    const arrived = host.confirmArrival(a.taskId);
    expect(arrived.authoritativeStage).toBe('active');
    expect(arrived.clientDisplayStage).toBe('performing');
    expect(host.queueManager.getTicket('bank', a.queueTicketId!)!.status).toBe('serving');
    // 再次到位：已经 active，内核拒绝跳转
    expect(() => host.confirmArrival(a.taskId)).toThrow(/cannot move from "active" to "active"/);
    scope.dispose();
  });

  it('a work task driven through the host publishes its settled domain event on the bus with the actorId (not only recorded)', async () => {
    const kernel = setup();
    const scope = new SceneScope();
    const host = createHost('hair_salon', scope, { setup: kernel, actorId: 'c1' });
    const events: string[] = [];
    host.on((event) => {
      if (event.type !== 'tick' && event.type !== 'queue') events.push(event.type);
    });
    await host.startWorkOrder({ taskId: 'stylist-1', serviceId: 'hair_stylist', customerId: 'npc_mia', commandId: 'cmd-stylist-1' });
    host.confirmArrival('stylist-1');
    const stepped = host.completeStep('stylist-1', 'advance_service_work');
    expect(stepped.completedStepIds).toEqual(['advance_service_work']);
    expect(stepped.clientDisplayStage).toBe('verifying');
    const ready = host.markReady('stylist-1');
    expect(ready.authoritativeStage).toBe('ready');
    const receipt = await host.settleWorkOrder('stylist-1', { wage: 20 });
    expect(receipt).toMatchObject({ taskId: 'stylist-1', stage: 'settled', rewardCoins: 20 });
    expect(kernel.published).toEqual([
      expect.objectContaining({
        eventId: 'ev:cmd-stylist-1:job',
        actorId: 'c1',
        commandId: 'cmd-stylist-1',
        type: 'JobCompleted',
        payload: { taskId: 'stylist-1', jobKind: 'hair_stylist', venueId: 'hair_salon', amount: 20 },
      }),
    ]);
    expect(events).toEqual(['issued', 'arrived', 'step', 'ready', 'settled']);
    expect(host.listWorkOrders()).toEqual([]);
    expect(host.queueManager.listTickets('hair_salon').every((ticket) => ticket.status === 'completed')).toBe(true);
    // 结算后的工单不能再取消（只能结束展示）
    expect(await host.cancelWorkOrder('stylist-1')).toEqual({ cancelled: false, stage: 'settled', reason: 'cancelled' });
    scope.dispose();
  });

  it('snapshotFromActiveTask resolves the station from the catalogue and drops a null expiry', () => {
    const { registry } = setup();
    const bank = registry.getVenue('bank')!;
    const deposit = registry.getService('deposit')!;
    const salon = registry.getVenue('hair_salon')!;
    const wash = registry.getService('wash_assistant')!;
    const base = { venueId: 'bank' as const, serviceId: 'deposit', source: 'shop_operations' as const, rawStatus: 'started', issuedAtMs: OPEN_AT, serverRevision: 3 };
    expect(snapshotFromActiveTask({ ...base, taskId: 'op_1', stage: 'active', expiresAtMs: null }, bank, deposit)).toEqual({
      taskId: 'op_1',
      venueId: 'bank',
      serviceId: 'deposit',
      authoritativeStage: 'active',
      stationId: 'counter_2',
      issuedAtServerMs: OPEN_AT,
    });
    expect(snapshotFromActiveTask({ ...base, taskId: 'op_2', stage: 'active', stationId: 'counter_1', expiresAtMs: OPEN_AT + 5 }, bank, deposit)).toMatchObject({ stationId: 'counter_1', expiresAtServerMs: OPEN_AT + 5 });
    expect(defaultStationOf(salon, wash)).toBe('seat_wash');
    expect(defaultStationOf(bank, registry.getService('exchange')!)).toBe('counter_1');
  });

  it('rehydrateFromVisit: a visit DTO with activeTasks restores this venue\'s work orders, their queue tickets and the visible timer; other venues, expired and unregistered tasks are skipped, stale time refused', async () => {
    const kernel = setup();
    const scope = new SceneScope();
    const host = createHost('bank', scope, { setup: kernel, actorId: 'c1' });
    const activeTask = (over: Partial<ActiveTaskProjection> = {}): ActiveTaskProjection => ({
      taskId: 'op_bank_1',
      venueId: 'bank',
      serviceId: 'deposit',
      stage: 'active',
      source: 'shop_operations',
      rawStatus: 'started',
      issuedAtMs: OPEN_AT - 60_000,
      serverRevision: 3,
      ...over,
    });
    const events: string[] = [];
    host.on((event) => {
      if (event.type !== 'tick') events.push(`${event.type}${event.queue ? `:${event.queue}` : ''}`);
    });

    const result = host.rehydrateFromVisit({
      serverTimeMs: OPEN_AT + 5000,
      activeTasks: [
        activeTask(),
        // 别的场所的工单不归这家宿主；乘车不在大厅办理（线路 ID 没有登记成业务）；服务端时钟下已过期的也不恢复
        { taskId: 'salon_1', venueId: 'hair_salon', serviceId: 'hair_stylist', stage: 'active', source: 'service_work_tasks', rawStatus: 'servicing', roleId: 'hair_stylist', customerId: 'npc_mia', issuedAtMs: OPEN_AT },
        { taskId: 'ride_1', venueId: 'bus_company', serviceId: 'bus_1', stage: 'active', source: 'bus_rides', rawStatus: 'paid', issuedAtMs: OPEN_AT },
        activeTask({ taskId: 'op_bank_old', expiresAtMs: OPEN_AT + 1000 }),
      ],
    });
    expect(result.clock).toEqual({ accepted: true, serverNowMs: OPEN_AT + 5000 });
    expect(host.serverClock.nowMs()).toBe(OPEN_AT + 5000);
    expect(result.tasks).toHaveLength(2);
    expect(result.tasks[0]).toMatchObject({ taskId: 'op_bank_1', ok: true, reused: false, record: { authoritativeStage: 'active', rehydrated: true, stationId: 'counter_2' } });
    expect(host.getWorkOrder('op_bank_1')!.roleId).toBeUndefined();
    expect(host.getWorkOrder('op_bank_1')!.customerId).toBe('c1');
    expect(result.tasks[1]).toMatchObject({ taskId: 'op_bank_old', ok: false, reason: 'expired' });
    // 顾客业务的投影不带顾客：顾客就是这位角色（c1），票才能重新排进队列
    expect(events).toEqual(['queue:enqueued', 'queue:served', 'rehydrated']);
    // 已在服务中的工单：顾客本来就在 2 号柜台上，票直接到工位
    const record = host.getWorkOrder('op_bank_1')!;
    const ticket = host.queueManager.listTickets('bank').find((t) => t.taskId === 'op_bank_1')!;
    expect(ticket).toMatchObject({ status: 'serving', stationRef: 'counter_2', counterNo: 2 });
    expect(host.queueManager.getTicket('bank', record.queueTicketId ?? '')).toBeUndefined();
    expect(host.getWorkOrder('ride_1')).toBeUndefined();
    expect(host.getWorkOrder('salon_1')).toBeUndefined();

    // 不可恢复的那类：没登记的业务只记在结果里
    const unregistered = host.rehydrateFromVisit({
      serverTimeMs: OPEN_AT + 5000,
      activeTasks: [{ taskId: 'ride_2', venueId: 'bank', serviceId: 'mystery', stage: 'issued', source: 'shop_operations', rawStatus: 'started', issuedAtMs: OPEN_AT }],
    });
    expect(unregistered.tasks).toEqual([{ taskId: 'ride_2', ok: false, reason: 'unregistered_service', message: expect.stringContaining('mystery') }]);
    // 没有岗位要求的顾客业务在没有 actorId 的宿主里没有顾客，也就不排票
    const anonymous = createHost('bank', new SceneScope(), { setup: kernel });
    const anonymousTask = anonymous.rehydrateFromVisit({ serverTimeMs: OPEN_AT + 8000, activeTasks: [activeTask({ taskId: 'op_bank_3' })] }).tasks[0];
    expect(anonymousTask?.ok).toBe(true);
    expect(anonymousTask?.ok && anonymousTask.record.customerId).toBeUndefined();
    expect(anonymous.queueManager.listTickets('bank')).toEqual([]);
    expect(() => host.rehydrateFromServer({ taskId: 'salon_9', venueId: 'hair_salon', serviceId: 'hair_stylist', stage: 'issued', source: 'service_work_tasks', rawStatus: 'issued', issuedAtMs: OPEN_AT })).toThrow(/into host for "bank"/);

    // 等候中的工单（issued）：票回到队里，叫号计时重新约在可见时钟上——2.2 秒后叫号、过号倒计时从叫号那一刻重新开始
    const waiting = host.rehydrateFromVisit({
      serverTimeMs: OPEN_AT + 6000,
      activeTasks: [activeTask({ taskId: 'op_bank_2', stage: 'issued', serviceId: 'exchange', rawStatus: 'started' })],
    });
    expect(waiting.tasks[0]).toMatchObject({ ok: true, record: { authoritativeStage: 'issued', anchorId: 'bench_1' } });
    const waitingTicket = host.queueManager.listTickets('bank').find((t) => t.taskId === 'op_bank_2')!;
    expect(waitingTicket).toMatchObject({ status: 'waiting', counterNo: 1 });
    host.tick(2199, 2199);
    expect(waitingTicket.status).toBe('waiting');
    host.tick(1, 2200);
    expect(waitingTicket).toMatchObject({ status: 'called', stationRef: 'counter_1', callDeadlineVisibleMs: 2200 + VISIBLE_TIMING_PRESETS.BANK_MISS_TIMEOUT_MS });
    // 同一张工单再来一次答复（重连补登记）：原样返回，不再排第二张票
    const again = host.rehydrateFromVisit({ serverTimeMs: OPEN_AT + 7000, activeTasks: [activeTask({ taskId: 'op_bank_2', stage: 'issued', serviceId: 'exchange' })] });
    expect(again.tasks[0]).toMatchObject({ ok: true, reused: true });
    expect(host.queueManager.listTickets('bank').filter((t) => t.taskId === 'op_bank_2')).toHaveLength(1);
    // 迟到的样本不收
    expect(host.rehydrateFromVisit({ serverTimeMs: OPEN_AT + 1000 }).clock).toEqual({ accepted: false, reason: 'stale', serverNowMs: OPEN_AT + 7000 });
    scope.dispose();
  });

  it('rehydrateFromServer with a projection and preview keys binds the appearance preview to the rollback bundle (reverted on scene exit)', () => {
    const kernel = setup();
    const scope = new SceneScope();
    const host = createHost('hair_salon', scope, { setup: kernel });
    const reverted: string[] = [];
    const record = host.rehydrateFromServer(
      {
        taskId: 'svc_1',
        venueId: 'hair_salon',
        serviceId: 'wash_assistant',
        stage: 'active',
        source: 'service_work_tasks',
        rawStatus: 'servicing',
        roleId: 'wash_assistant',
        customerId: 'npc_leo',
        issuedAtMs: OPEN_AT - 1000,
        expiresAtMs: OPEN_AT + 600_000,
        completedStepIds: ['wash_bubble'],
      },
      { previewAppearanceKeys: ['hair_style_wet'], onRevertPreviewAppearance: (reason) => reverted.push(reason) },
    );
    expect(record).toMatchObject({ authoritativeStage: 'active', stationId: 'seat_wash', roleId: 'wash_assistant', customerId: 'npc_leo', completedStepIds: ['wash_bubble'], expiresAtServerMs: OPEN_AT + 600_000 });
    expect(host.resources.getBundle('svc_1')!.previewAppearanceOverride).toMatchObject({ appliedKeys: ['hair_style_wet'], ownerId: 'npc_leo' });
    scope.dispose();
    expect(reverted).toEqual(['scene_exit']);
  });

  it('dispose() detaches without destroying the shared scope; a host for an unregistered venue is refused', () => {
    const kernel = setup();
    const scope = new SceneScope();
    const fakeDoc = new FakeVisibilityDocument();
    const host = createHost('bank', scope, { documentTarget: fakeDoc, setup: kernel });
    expect(scope.active).toBe(true);
    host.dispose();
    expect(host.isDisposed()).toBe(true);
    expect(scope.active).toBe(true);
    host.tick(100, 100);
    expect(host.visibleClock.elapsedMs()).toBe(0);
    expect(() => new SceneServiceHost({ venueId: 'boutique', scope, registry: new ServiceRegistry('production'), initialServerMs: OPEN_AT, documentTarget: null })).toThrow(/registered/);
    scope.dispose();
  });
});
