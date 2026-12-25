/**
 * 59 号 U59-04：ServiceTaskRuntime（game-client/src/core/service/serviceRuntime.ts）——显式转换表 + 守卫的工单内核。
 *
 * 按方案 §5.1 的表逐行：所有状态 / 事件组合（合法的通过、非法跳步拒绝）、未到达不服务、未完成不结账、已结算不能再结算、
 * 签发按 commandId 幂等、没有顾客的工单、岗位 / 班次 / 营业时间守卫、动作令牌与原状态守卫、过期、适配器失败回到 ready、
 * 结算后领域事件恰好一次；最后用固定种子跑 ≥1000 个事件（合法与非法交错），核对终态、资源与「结算恰好一次」。
 * 全部用真实四域目录（fourVenuesAdapter）加三个 §8 夹具，时钟注入，不等真实时间。
 */
import { describe, expect, it } from 'vitest';
import type { CommittedDomainEvent, DomainEventBus } from '../../../src/core/domainEvents';
import type { AuthoritativeTaskStage, ServiceSettlementAdapter } from '../../../src/core/service/contracts';
import { TASK_TRANSITIONS, canTransitionTask, isReadyForSettlement, requiredStepsBeforeReady, ServiceRegistry, ServiceTaskRuntime } from '../../../src/core/service/serviceRuntime';
import { FOUR_CORE_SERVICE_DEFINITIONS, registerFourCoreVenues, type FourCoreVenueAdapters } from '../../../src/core/service/fourVenuesAdapter';
import { ServerWallClock, VisibleScopeClock } from '../../../src/core/service/serviceClocks';
import { createLibraryDemoBundle, registerDemoBundle } from '../../fixtures/serviceDemoFixtures';

/** 小镇当地 2026-12-14（Asia/Shanghai）HH:mm 的 UTC 毫秒 */
const at = (hour: number, minute = 0): number => Date.UTC(2026, 11, 14, hour - 8, minute, 0);
const OPEN = at(10, 0); // 四家都在营业

interface AdapterLog {
  readonly issued: Array<{ taskId: string; commandId: string; expectedVersion: number | null; roleId?: string }>;
  readonly settled: Array<{ taskId: string; commandId: string; expectedVersion: number | null; payload?: Readonly<Record<string, unknown>> }>;
  readonly cancelled: Array<{ taskId: string; reason: string }>;
}

function makeAdapters(log: AdapterLog, opts: { reward?: number; failSettleOnce?: Set<string>; issueStage?: AuthoritativeTaskStage } = {}): FourCoreVenueAdapters {
  const make = (venueId: keyof FourCoreVenueAdapters): ServiceSettlementAdapter => ({
    adapterId: `auth:${venueId}`,
    venueId,
    isAuthoritative: true,
    async issue(input) {
      log.issued.push({ taskId: input.taskId, commandId: input.command.commandId, expectedVersion: input.command.expectedVersion, ...(input.roleId !== undefined ? { roleId: input.roleId } : {}) });
      return { taskId: input.taskId, stage: opts.issueStage ?? 'issued' };
    },
    async settle(input) {
      if (opts.failSettleOnce?.has(input.taskId)) {
        opts.failSettleOnce.delete(input.taskId);
        throw new Error('network: receipt lost');
      }
      log.settled.push({ taskId: input.taskId, commandId: input.command.commandId, expectedVersion: input.command.expectedVersion, ...(input.payload !== undefined ? { payload: input.payload } : {}) });
      return { taskId: input.taskId, authoritative: true, stage: 'settled', settledAtMs: 1, rewardCoins: opts.reward ?? 3, serverRevision: 7, commandId: input.command.commandId };
    },
    async cancel(input) {
      log.cancelled.push({ taskId: input.taskId, reason: input.reason });
      return { taskId: input.taskId, stage: input.reason === 'expired' ? 'expired' : 'cancelled', cancelledAtMs: 1, reason: input.reason };
    },
  });
  return { supermarket: make('supermarket'), bank: make('bank'), hair_salon: make('hair_salon'), bus_company: make('bus_company'), boutique: make('boutique') };
}

function setup(opts: { nowMs?: number; actorId?: string; adapters?: FourCoreVenueAdapters } = {}) {
  const registry = new ServiceRegistry('production');
  const adapters = opts.adapters ?? makeAdapters({ issued: [], settled: [], cancelled: [] });
  registerFourCoreVenues(registry, adapters);
  registerDemoBundle(registry, createLibraryDemoBundle());
  const visibleClock = new VisibleScopeClock(true);
  const serverClock = new ServerWallClock(opts.nowMs ?? OPEN);
  const published: CommittedDomainEvent[] = [];
  const bus: Pick<DomainEventBus, 'publish'> = {
    publish: (ev) => {
      published.push(ev);
      return true;
    },
  };
  const runtime = new ServiceTaskRuntime({ registry, visibleClock, serverClock, actorId: opts.actorId ?? 'c1', domainEventBus: bus });
  return { registry, adapters, visibleClock, serverClock, runtime, published };
}

/** 让有排队票的工单「到达」：票被叫后走到工位 */
function arrive(runtime: ServiceTaskRuntime, taskId: string): void {
  const record = runtime.getActiveTask(taskId)!;
  if (record.queueTicketId === undefined) return;
  const ticket = runtime.queueManager.getTicket(record.venueId, record.queueTicketId)!;
  if (ticket.status === 'waiting') runtime.queueManager.callNext(record.venueId);
  runtime.queueManager.confirmArrival(record.venueId, record.queueTicketId);
}

/** 把一张工单推进到 ready：到达 → active → 按顺序完成所有非结算步骤 */
async function toReady(runtime: ServiceTaskRuntime, taskId: string): Promise<void> {
  arrive(runtime, taskId);
  runtime.advanceStage(taskId, 'active');
  const record = runtime.getActiveTask(taskId)!;
  for (const step of record.service.steps) {
    if (step.kind !== 'pay') runtime.completeStep(taskId, step.stepId);
  }
  runtime.advanceStage(taskId, 'ready');
}

describe('59 U59-04：转换表', () => {
  it('合法转换只有表里那些：issued→active→ready→settling→settled；cancelled / expired 只从未结阶段进入；终态不可再变', () => {
    expect(TASK_TRANSITIONS).toEqual({
      issued: ['active', 'cancelled', 'expired'],
      active: ['ready', 'cancelled', 'expired'],
      ready: ['settling', 'cancelled', 'expired'],
      settling: ['settled'],
      settled: [],
      cancelled: [],
      expired: [],
    });
    const stages: readonly AuthoritativeTaskStage[] = ['issued', 'active', 'ready', 'settling', 'settled', 'cancelled', 'expired'];
    const legal = new Set(['issued>active', 'issued>cancelled', 'issued>expired', 'active>ready', 'active>cancelled', 'active>expired', 'ready>settling', 'ready>cancelled', 'ready>expired', 'settling>settled']);
    for (const from of stages) {
      for (const to of stages) expect(canTransitionTask(from, to), `${from}>${to}`).toBe(legal.has(`${from}>${to}`));
    }
    // 就绪守卫只看「必做且不是结算」的步骤
    const salonWork = FOUR_CORE_SERVICE_DEFINITIONS.hair_salon.find((service) => service.serviceId === 'hair_stylist')!;
    expect(requiredStepsBeforeReady(salonWork).map((step) => step.stepId)).toEqual(['advance_service_work']);
    expect(isReadyForSettlement(salonWork, ['advance_service_work'])).toBe(true);
    expect(isReadyForSettlement(salonWork, ['complete_service_work'])).toBe(false);
    // 超市收银：接单是走位、交回是结算，到 ready 之前没有必做步骤（领域验证在 complete_market_work 里）
    const cashier = FOUR_CORE_SERVICE_DEFINITIONS.supermarket.find((service) => service.serviceId === 'cashier')!;
    expect(requiredStepsBeforeReady(cashier)).toEqual([]);
  });
});

describe('59 U59-04：工单生命周期与守卫', () => {
  it('完整走一遍：签发 → 到达 → 进行中 → 逐步 → ready → 结算；结算后发布 JobCompleted、预览转正、占用释放、票办结', async () => {
    const log: AdapterLog = { issued: [], settled: [], cancelled: [] };
    const { runtime, published } = setup({ adapters: makeAdapters(log, { reward: 6 }), actorId: 'c1' });
    const released: string[] = [];
    const record = await runtime.issueTask({
      taskId: 'task-salon-1',
      venueId: 'hair_salon',
      serviceId: 'hair_stylist',
      customerId: 'npc_claire',
      commandId: 'cmd-issue-1',
      expectedVersion: 4,
      onReleaseLease: () => released.push('participantLease'),
      onReleaseQueueSlot: () => released.push('queueSlot'),
      onReleaseStation: () => released.push('stationOccupancy'),
      onReleaseActionLock: () => released.push('actionLock'),
    });
    expect(record).toMatchObject({ authoritativeStage: 'issued', clientDisplayStage: 'requested', roleId: 'hair_stylist', customerId: 'npc_claire', commandId: 'cmd-issue-1', anchorId: 'waiting_bench', rehydrated: false });
    expect(log.issued).toEqual([{ taskId: 'task-salon-1', commandId: 'cmd-issue-1', expectedVersion: 4, roleId: 'hair_stylist' }]);
    expect(record.bundle.acquiredOrder).toEqual(['participantLease', 'queueSlot', 'stationOccupancy', 'actionLock']);

    // 未到达不服务：票还没到工位
    expect(() => runtime.advanceStage('task-salon-1', 'active')).toThrow(/has not arrived yet/);
    arrive(runtime, 'task-salon-1');
    runtime.advanceStage('task-salon-1', 'active');
    expect(record).toMatchObject({ authoritativeStage: 'active', clientDisplayStage: 'performing', anchorId: 'seat_style' });
    // 推进一步（核验）：显示阶段 verifying
    runtime.completeStep('task-salon-1', 'advance_service_work');
    expect(record).toMatchObject({ clientDisplayStage: 'verifying', completedStepIds: ['advance_service_work'] });
    runtime.advanceStage('task-salon-1', 'ready');
    expect(record.clientDisplayStage).toBe('ready_checkout');

    // 预览外观绑在回滚链上：结算后转正，不还原
    let reverted = false;
    runtime.resources.acquirePreviewAppearanceOverride('task-salon-1', 'preview:npc_claire', 'npc_claire', ['hair_curly'], () => {
      reverted = true;
    });
    const receipt = await runtime.settleTask('task-salon-1', { changeGiven: 2 }, { command: { commandId: 'cmd-settle-1', expectedVersion: 5 } });
    expect(receipt).toMatchObject({ taskId: 'task-salon-1', stage: 'settled', rewardCoins: 6 });
    expect(log.settled).toEqual([{ taskId: 'task-salon-1', commandId: 'cmd-settle-1', expectedVersion: 5, payload: { changeGiven: 2 } }]);
    expect(reverted).toBe(false);
    expect(record.bundle.previewAppearanceOverride?.promoted).toBe(true);
    expect(record.bundle.finalizedBy).toBe('settled');
    expect(released).toEqual(['actionLock', 'stationOccupancy', 'queueSlot', 'participantLease']);
    expect(runtime.getActiveTask('task-salon-1')).toBeUndefined();
    expect(runtime.queueManager.getTicket('hair_salon', record.queueTicketId!)?.status).toBe('completed');
    expect(runtime.resources.listOpenBundles()).toEqual([]);
    // 领域事件：工作任务 → JobCompleted，eventId 与服务端 economy.ts 同一条（ev:${commandId}:job），只发一次
    expect(published).toEqual([
      {
        eventId: 'ev:cmd-settle-1:job',
        actorId: 'c1',
        commandId: 'cmd-settle-1',
        type: 'JobCompleted',
        payload: { taskId: 'task-salon-1', jobKind: 'hair_stylist', venueId: 'hair_salon', amount: 6 },
        revision: 7,
        at: 1,
        source: 'service_runtime',
      },
    ]);
    // 已结算：再结算找不到工单；取消是空操作
    await expect(runtime.settleTask('task-salon-1')).rejects.toThrow(/not found/);
    expect(await runtime.cancelTask('task-salon-1')).toEqual({ cancelled: false, stage: 'settled', reason: 'cancelled' });
    expect(log.settled).toHaveLength(1);
    expect(log.cancelled).toEqual([]);
  });

  it('非法跳步一律拒绝且不留痕迹：issued→ready、跳过必做步骤、active 时结算、settling 时取消、终态后再推进', async () => {
    const { runtime } = setup();
    await runtime.issueTask({ taskId: 't-jump', venueId: 'bank', serviceId: 'deposit', customerId: 'c1', commandId: 'c1' });
    const before = runtime.getActiveTask('t-jump')!;
    expect(() => runtime.advanceStage('t-jump', 'ready')).toThrow(/cannot move from "issued" to "ready"/);
    await expect(runtime.settleTask('t-jump')).rejects.toThrow(/cannot be settled from "issued"/);
    expect(runtime.getActiveTask('t-jump')!.token).toBe(before.token);
    expect(runtime.getActiveTask('t-jump')!.completedStepIds).toEqual([]);

    // 到达后 active；deposit 没有到 ready 之前的必做步骤，但未到达时连 active 都进不去
    expect(() => runtime.completeStep('t-jump', 'bank_deposit')).toThrow(/only be done while .* is active/);
    arrive(runtime, 't-jump');
    runtime.advanceStage('t-jump', 'active');
    await expect(runtime.settleTask('t-jump')).rejects.toThrow(/cannot be settled from "active"/);

    // 美容院工单：没做完核验步骤就不能 ready
    await runtime.issueTask({ taskId: 't-salon', venueId: 'hair_salon', serviceId: 'wash_assistant', customerId: 'npc_lily', commandId: 'c2' });
    arrive(runtime, 't-salon');
    runtime.advanceStage('t-salon', 'active');
    expect(() => runtime.advanceStage('t-salon', 'ready')).toThrow(/not ready: required steps \[advance_service_work\]/);
    await expect(runtime.settleTask('t-salon')).rejects.toThrow(/cannot be settled from "active"/);

    // 终态：取消后不能再推进
    await runtime.cancelTask('t-jump', 'cancelled');
    expect(runtime.getActiveTask('t-jump')).toBeUndefined();
    expect(() => runtime.advanceStage('t-jump', 'active')).toThrow(/not found/);
  });

  it('步骤守卫：按顺序、只能是这项业务的步骤、结算步骤由 settleTask 办、重复提交不重复记、可选步骤可跳过', async () => {
    const { runtime, registry } = setup();
    await runtime.issueTask({ taskId: 't-steps', venueId: 'hair_salon', serviceId: 'hair_stylist', customerId: 'npc_claire', commandId: 'c-steps' });
    expect(() => runtime.completeStep('t-steps', 'wash_hair')).toThrow(/only be done while .* is active/);
    arrive(runtime, 't-steps');
    runtime.advanceStage('t-steps', 'active');
    expect(() => runtime.completeStep('t-steps', 'wash_hair')).toThrow(/not part of service/);
    // 结算步骤（pay）就是 settleTask 本身，不作为步骤记录
    expect(() => runtime.completeStep('t-steps', 'complete_service_work')).toThrow(/is the settlement itself/);
    expect(runtime.getActiveTask('t-steps')!.completedStepIds).toEqual([]);
    // 走位步骤（接单）可以记，重复提交不重复记
    runtime.completeStep('t-steps', 'issue_service_work');
    runtime.completeStep('t-steps', 'issue_service_work');
    expect(runtime.getActiveTask('t-steps')!.completedStepIds).toEqual(['issue_service_work']);
    runtime.completeStep('t-steps', 'advance_service_work');
    // token：签发 0 → active 1 → 记两步各 +1
    expect(runtime.getActiveTask('t-steps')!.token).toBe(3);
    await runtime.cancelTask('t-steps');

    // 一项自造的三步业务（必做 → 可选 → 必做）：可选步骤可跳过，但后面的必做步骤不能越过前面没做的必做步骤
    registry.registerVenue({
      venueId: 'steps_demo',
      mapId: 'steps_demo',
      nameZh: '步骤夹具',
      nameEn: 'Steps Demo',
      queuePolicy: 'none',
      participantPolicyId: 'steps_demo',
      operatingHours: { openMinute: 0, closeMinute: 1440 },
      roleIds: [],
      serviceIds: ['steps_demo_flow'],
      stationRefs: [{ mapId: 'steps_demo', entityId: 'desk' }],
      waitingAnchorId: 'desk',
      serviceAnchorId: 'desk',
    });
    registry.registerService({
      serviceId: 'steps_demo_flow',
      venueId: 'steps_demo',
      kind: 'service',
      nameZh: '三步流程',
      nameEn: 'Three-step flow',
      steps: [
        { stepId: 'listen', kind: 'listen', labelZh: '听', labelEn: 'Listen', stationKind: 'desk', verificationId: 'listen', required: true },
        { stepId: 'optional_pick', kind: 'pick', labelZh: '取（可选）', labelEn: 'Pick (optional)', stationKind: 'desk', verificationId: 'optional_pick', required: false },
        { stepId: 'deliver', kind: 'deliver', labelZh: '交付', labelEn: 'Deliver', stationKind: 'desk', verificationId: 'deliver', required: true },
      ],
      actorRequirements: [],
      workflowId: 'venue_task',
      requiresSettlementAuthority: false,
    });
    await runtime.issueTask({ taskId: 't-flow', venueId: 'steps_demo', serviceId: 'steps_demo_flow', commandId: 'c-flow' });
    runtime.advanceStage('t-flow', 'active');
    expect(() => runtime.completeStep('t-flow', 'deliver')).toThrow(/out of order: \[listen\] must be completed first/);
    runtime.completeStep('t-flow', 'listen');
    runtime.completeStep('t-flow', 'deliver'); // 跳过可选的 optional_pick
    expect(() => runtime.advanceStage('t-flow', 'ready')).not.toThrow();
    runtime.finishTask('t-flow');
    // 可选步骤只能按它所在的位置做：排在必做步骤 listen 后面，就不能抢在 listen 前；listen 之后做是可以的
    await runtime.issueTask({ taskId: 't-flow-2', venueId: 'steps_demo', serviceId: 'steps_demo_flow', commandId: 'c-flow-2' });
    runtime.advanceStage('t-flow-2', 'active');
    expect(() => runtime.completeStep('t-flow-2', 'optional_pick')).toThrow(/out of order: \[listen\] must be completed first/);
    runtime.completeStep('t-flow-2', 'listen');
    runtime.completeStep('t-flow-2', 'optional_pick');
    runtime.completeStep('t-flow-2', 'deliver');
    runtime.advanceStage('t-flow-2', 'ready');
    expect(runtime.getActiveTask('t-flow-2')!.completedStepIds).toEqual(['listen', 'optional_pick', 'deliver']);
    runtime.finishTask('t-flow-2');
  });

  it('签发幂等：同 taskId + 同 commandId 原样返回（适配器只签一次）；同 taskId 换 commandId、同 commandId 换 taskId 都拒绝', async () => {
    const log: AdapterLog = { issued: [], settled: [], cancelled: [] };
    const { runtime } = setup({ adapters: makeAdapters(log) });
    const first = await runtime.issueTask({ taskId: 't-idem', venueId: 'bus_company', serviceId: 'driver', commandId: 'cmd-A' });
    const again = await runtime.issueTask({ taskId: 't-idem', venueId: 'bus_company', serviceId: 'driver', commandId: 'cmd-A' });
    expect(again).toBe(first);
    expect(log.issued).toHaveLength(1);
    await expect(runtime.issueTask({ taskId: 't-idem', venueId: 'bus_company', serviceId: 'driver', commandId: 'cmd-B' })).rejects.toThrow(/already active under commandId "cmd-A"/);
    await expect(runtime.issueTask({ taskId: 't-other', venueId: 'bus_company', serviceId: 'driver', commandId: 'cmd-A' })).rejects.toThrow(/Command "cmd-A" already issued task "t-idem"/);
    expect(runtime.findActiveTaskByCommand('cmd-A')).toBe(first);
    // 省略 commandId：用工单号派生，重复提交同样幂等
    const derived = await runtime.issueTask({ taskId: 't-derived', venueId: 'bank', serviceId: 'exchange', customerId: 'c1' });
    expect(derived.commandId).toBe('issue:t-derived');
    expect(await runtime.issueTask({ taskId: 't-derived', venueId: 'bank', serviceId: 'exchange', customerId: 'c1' })).toBe(derived);
    expect(log.issued).toHaveLength(2);
  });

  it('岗位守卫：工作任务省略岗位按目录的唯一岗位算、错的岗位拒绝；顾客业务不能带岗位；班次截止与打烊后不能签发', async () => {
    const { runtime } = setup();
    await expect(runtime.issueTask({ taskId: 't-wrong', venueId: 'bus_company', serviceId: 'driver', roleId: 'clerk', commandId: 'c' })).rejects.toThrow(/requires one of roles \[driver\]/);
    await expect(runtime.issueTask({ taskId: 't-cust', venueId: 'bank', serviceId: 'deposit', customerId: 'c1', roleId: 'cashier', commandId: 'c' })).rejects.toThrow(/customer business and takes no role/);
    const implied = await runtime.issueTask({ taskId: 't-implied', venueId: 'supermarket', serviceId: 'stock_clerk', commandId: 'c' });
    expect(implied.roleId).toBe('stock_clerk');
    await runtime.cancelTask('t-implied');

    // 公交司机 21:45 班次截止只约束司机：售票 21:50 照常能接
    const evening = setup({ nowMs: at(21, 50) });
    await expect(evening.runtime.issueTask({ taskId: 't-late-driver', venueId: 'bus_company', serviceId: 'driver', commandId: 'c' })).rejects.toThrow(/Shift cutoff passed/);
    const clerk = await evening.runtime.issueTask({ taskId: 't-late-clerk', venueId: 'bus_company', serviceId: 'clerk', commandId: 'c' });
    expect(clerk.roleId).toBe('clerk');
    // 打烊后：没有宽限（运行层不知道来访记录，营业时间由场景在进店时确认）
    const closed = setup({ nowMs: at(21, 0) });
    await expect(closed.runtime.issueTask({ taskId: 't-closed', venueId: 'supermarket', serviceId: 'cashier', commandId: 'c' })).rejects.toThrow(/currently closed/);
    // 截止时刻已过的工单不能签发
    await expect(runtime.issueTask({ taskId: 't-expired-issue', venueId: 'bank', serviceId: 'deposit', customerId: 'c1', commandId: 'c', expiresAtServerMs: OPEN - 1 })).rejects.toThrow(/already be expired/);
  });

  it('动作令牌与原状态守卫：异步回调拿旧 token 推进被拒；expectedStage 不符被拒；都不改变状态', async () => {
    const { runtime } = setup();
    await runtime.issueTask({ taskId: 't-token', venueId: 'hair_salon', serviceId: 'hair_stylist', customerId: 'npc_claire', commandId: 'c' });
    const tokenAtIssue = runtime.getActiveTask('t-token')!.token;
    arrive(runtime, 't-token');
    runtime.advanceStage('t-token', 'active');
    expect(runtime.getActiveTask('t-token')!.token).toBe(tokenAtIssue + 1);
    expect(() => runtime.advanceStage('t-token', 'ready', { token: tokenAtIssue })).toThrow(/Stale token/);
    expect(() => runtime.advanceStage('t-token', 'ready', { expectedStage: 'issued' })).toThrow(/is active, expected issued/);
    expect(runtime.getActiveTask('t-token')!.authoritativeStage).toBe('active');
    runtime.completeStep('t-token', 'advance_service_work', { token: tokenAtIssue + 1 });
    const tokenNow = runtime.getActiveTask('t-token')!.token;
    expect(() => runtime.completeStep('t-token', 'advance_service_work', { token: tokenNow - 1 })).toThrow(/Stale token/);
    expect(runtime.getActiveTask('t-token')!.completedStepIds).toEqual(['advance_service_work']);
  });

  it('适配器结算失败：回到 ready 可以重试，不留下卡在 settling 的工单；重试带同一个 commandId；结算恰好一次', async () => {
    const log: AdapterLog = { issued: [], settled: [], cancelled: [] };
    const failOnce = new Set(['t-retry']);
    const { runtime } = setup({ adapters: makeAdapters(log, { failSettleOnce: failOnce }) });
    await runtime.issueTask({ taskId: 't-retry', venueId: 'supermarket', serviceId: 'cashier', customerId: 'npc_shopper', commandId: 'c-retry' });
    await toReady(runtime, 't-retry');
    await expect(runtime.settleTask('t-retry', undefined, { command: { commandId: 'cmd-settle', expectedVersion: null } })).rejects.toThrow(/receipt lost/);
    expect(runtime.getActiveTask('t-retry')).toMatchObject({ authoritativeStage: 'ready', clientDisplayStage: 'ready_checkout' });
    // settling 进行中不能取消（这里已经回到 ready，可以）
    const receipt = await runtime.settleTask('t-retry', undefined, { command: { commandId: 'cmd-settle', expectedVersion: null } });
    expect(receipt.stage).toBe('settled');
    expect(log.settled.map((entry) => entry.commandId)).toEqual(['cmd-settle']);
    expect(runtime.settledEvents()).toHaveLength(1);
    expect(runtime.settledEvents()[0]).toMatchObject({ type: 'JobCompleted', payload: { taskId: 't-retry', jobKind: 'cashier' } });
    // 购物业务发 ItemPurchased（与服务端 economy.ts 的 ev:${commandId}:purchase 同一条）
    await runtime.issueTask({ taskId: 't-buy', venueId: 'supermarket', serviceId: 'checkout_purchase', customerId: 'npc_shopper', commandId: 'c-buy' });
    await toReady(runtime, 't-buy');
    await runtime.settleTask('t-buy', undefined, { command: { commandId: 'cmd-buy', expectedVersion: null } });
    expect(runtime.settledEvents()[1]).toMatchObject({ type: 'ItemPurchased', eventId: 'ev:cmd-buy:purchase', payload: { orderId: 't-buy', scene: 'supermarket', total: 3 } });
  });

  it('过期：到点 sweepExpiredTasks 按 expired 取消（回滚链 reason = expired、适配器 cancel 收到 expired）；结算时已过期先取消再拒绝', async () => {
    const log: AdapterLog = { issued: [], settled: [], cancelled: [] };
    const { runtime, serverClock } = setup({ adapters: makeAdapters(log) });
    let reverted = '';
    await runtime.issueTask({ taskId: 't-ttl', venueId: 'hair_salon', serviceId: 'hair_stylist', customerId: 'npc_claire', commandId: 'c', expiresAtServerMs: OPEN + 60_000 });
    runtime.resources.acquirePreviewAppearanceOverride('t-ttl', 'preview:npc_claire', 'npc_claire', ['hair_curly'], (reason) => {
      reverted = reason;
    });
    serverClock.advanceWallMs(59_999);
    expect(await runtime.sweepExpiredTasks()).toEqual([]);
    serverClock.advanceWallMs(1);
    expect(await runtime.sweepExpiredTasks()).toEqual(['t-ttl']);
    expect(runtime.getActiveTask('t-ttl')).toBeUndefined();
    expect(reverted).toBe('expired');
    expect(log.cancelled).toEqual([{ taskId: 't-ttl', reason: 'expired' }]);
    expect(runtime.resources.listOpenBundles()).toEqual([]);
    // 结算时刚好过期
    await runtime.issueTask({ taskId: 't-ttl-2', venueId: 'bank', serviceId: 'deposit', customerId: 'c1', commandId: 'c', expiresAtServerMs: OPEN + 120_000 });
    await toReady(runtime, 't-ttl-2');
    serverClock.advanceWallMs(120_000);
    await expect(runtime.settleTask('t-ttl-2')).rejects.toThrow(/has expired on server wall clock/);
    expect(runtime.getActiveTask('t-ttl-2')).toBeUndefined();
    expect(log.settled).toEqual([]);
  });

  it('没有顾客的工单：补货 / 公交驾驶 / 图书借阅不占租约与队列位、不用到达、到 ready 后图书借阅直接办结（不碰钱、不发事件）', async () => {
    const { runtime, published } = setup();
    const stock = await runtime.issueTask({ taskId: 't-stock', venueId: 'supermarket', serviceId: 'stock_clerk', commandId: 'c' });
    expect(stock).toMatchObject({ roleId: 'stock_clerk', anchorId: 'checkout_counter' });
    expect(stock).not.toHaveProperty('customerId');
    expect(stock).not.toHaveProperty('queueTicketId');
    expect(stock.bundle.acquiredOrder).toEqual(['stationOccupancy', 'actionLock']);
    runtime.advanceStage('t-stock', 'active'); // 不用到达：none 策略没有票
    runtime.advanceStage('t-stock', 'ready');
    expect(stock.authoritativeStage).toBe('ready');
    await runtime.cancelTask('t-stock');

    // 图书借阅：不要求权威结算，没有适配器；settleTask 拒绝、finishTask 办结
    const library = await runtime.issueTask({ taskId: 't-library', venueId: 'library_demo', serviceId: 'library_book_checkout', commandId: 'c' });
    expect(library.bundle.acquiredOrder).toEqual(['stationOccupancy', 'actionLock']);
    runtime.advanceStage('t-library', 'active');
    expect(() => runtime.advanceStage('t-library', 'ready')).toThrow(/not ready: required steps \[scan_book\]/);
    runtime.completeStep('t-library', 'scan_book');
    runtime.advanceStage('t-library', 'ready');
    await expect(runtime.settleTask('t-library')).rejects.toThrow(/no settlement adapter; use finishTask/);
    const finished = runtime.finishTask('t-library');
    expect(finished.authoritativeStage).toBe('settled');
    expect(runtime.getActiveTask('t-library')).toBeUndefined();
    expect(published).toEqual([]);
    expect(runtime.resources.listOpenBundles()).toEqual([]);
    // 要求权威结算的业务不能走 finishTask 绕过结算
    await runtime.issueTask({ taskId: 't-cashier', venueId: 'supermarket', serviceId: 'cashier', customerId: 'npc_shopper', commandId: 'c' });
    await toReady(runtime, 't-cashier');
    expect(() => runtime.finishTask('t-cashier')).toThrow(/requires authoritative settlement/);
  });

  it('切图：simulateSceneExit 不调服务端 cancel、逆序释放本地资源、还原预览、清掉排队；进店水合后可以继续完成', async () => {
    const log: AdapterLog = { issued: [], settled: [], cancelled: [] };
    const { runtime } = setup({ adapters: makeAdapters(log) });
    const order: string[] = [];
    await runtime.issueTask({ taskId: 't-exit', venueId: 'hair_salon', serviceId: 'hair_stylist', customerId: 'npc_mia', commandId: 'c', onReleaseLease: () => order.push('participantLease'), onReleaseQueueSlot: () => order.push('queueSlot'), onReleaseStation: () => order.push('stationOccupancy'), onReleaseActionLock: () => order.push('actionLock') });
    runtime.resources.acquirePreviewAppearanceOverride('t-exit', 'preview:npc_mia', 'npc_mia', ['hair_curly'], (reason) => order.push(`previewAppearanceOverride:${reason}`));
    runtime.simulateSceneExit('hair_salon');
    expect(order).toEqual(['previewAppearanceOverride:scene_exit', 'actionLock', 'stationOccupancy', 'queueSlot', 'participantLease']);
    expect(log.cancelled).toEqual([]);
    expect(runtime.getActiveTask('t-exit')).toBeUndefined();
    expect(runtime.queueManager.occupancy('hair_salon')).toEqual({});
    expect(runtime.queueManager.pendingTimerCount()).toBe(0);
    expect(runtime.resources.listOpenBundles()).toEqual([]);

    // 重进店：服务端投影（active、已完成一步、带外观预览）水合到造型椅，继续推进并结算
    const placements: unknown[] = [];
    const hydrated = runtime.rehydrateActiveTask(
      { taskId: 't-exit', venueId: 'hair_salon', serviceId: 'hair_stylist', customerId: 'npc_mia', roleId: 'hair_stylist', authoritativeStage: 'active', completedStepIds: ['advance_service_work'], previewAppearanceKeys: ['hair_curly'], issuedAtServerMs: OPEN, commandId: 'c' },
      { onHydrateCustomer: (placement) => placements.push(placement), onRevertPreviewAppearance: (reason) => order.push(`preview:${reason}`) },
    );
    expect(hydrated).toMatchObject({ rehydrated: true, anchorId: 'seat_style', clientDisplayStage: 'performing', completedStepIds: ['advance_service_work'], roleId: 'hair_stylist' });
    expect(placements).toEqual([{ customerId: 'npc_mia', venueId: 'hair_salon', anchorId: 'seat_style', stage: 'active' }]);
    runtime.advanceStage('t-exit', 'ready');
    const receipt = await runtime.settleTask('t-exit');
    expect(receipt.stage).toBe('settled');
    expect(log.settled).toHaveLength(1);
    // 没有顾客的水合（公交驾驶）：不占租约 / 队列位，也不回调顾客
    const driver = runtime.rehydrateActiveTask({ taskId: 't-driver', venueId: 'bus_company', serviceId: 'driver', roleId: 'driver', authoritativeStage: 'issued', issuedAtServerMs: OPEN });
    expect(driver.bundle.acquiredOrder).toEqual(['stationOccupancy', 'actionLock']);
    expect(driver.anchorId).toBe('dispatch_board');
    runtime.advanceStage('t-driver', 'active');
    runtime.advanceStage('t-driver', 'ready');
    await runtime.settleTask('t-driver');
    expect(runtime.settledEvents().map((event) => event.type)).toEqual(['JobCompleted', 'JobCompleted']);
  });

  it('切图 20 次、取消 / 完成交错 100 次：监听（计时器）、资源包、排队占用都回到基线；旧回调凭旧 token 操作不了新角色的新工单', async () => {
    const log: AdapterLog = { issued: [], settled: [], cancelled: [] };
    const { runtime, visibleClock } = setup({ adapters: makeAdapters(log), actorId: 'c1' });
    for (let round = 0; round < 20; round += 1) {
      for (const [venueId, serviceId] of [['hair_salon', 'hair_stylist'], ['bank', 'deposit'], ['bus_company', 'driver']] as const) {
        const record = await runtime.issueTask({ taskId: `t-${round}-${venueId}`, venueId, serviceId, ...(venueId === 'bus_company' ? {} : { customerId: `npc_${round}` }), commandId: `c-${round}-${venueId}` });
        runtime.resources.acquirePreviewAppearanceOverride(record.taskId, `preview:${record.taskId}`, 'npc', ['hair_curly'], () => undefined);
      }
      // 可见时钟走过叫号延迟，再切图
      visibleClock.advanceVisible(2500);
      runtime.simulateSceneExit('hair_salon');
      runtime.simulateSceneExit('bank');
      runtime.simulateSceneExit('bus_company');
      expect(runtime.resources.listOpenBundles()).toEqual([]);
      expect(runtime.listActiveTasks()).toEqual([]);
      for (const venueId of ['hair_salon', 'bank', 'bus_company']) expect(runtime.queueManager.occupancy(venueId)).toEqual({});
      expect(runtime.queueManager.pendingTimerCount()).toBe(0);
    }
    // 100 次取消 / 完成交错：每张工单只被结算或取消其中之一，结算恰好一次
    let settledCount = 0;
    let cancelledCount = 0;
    for (let i = 0; i < 100; i += 1) {
      const taskId = `t-mix-${i}`;
      const record = await runtime.issueTask({ taskId, venueId: 'bank', serviceId: i % 2 === 0 ? 'deposit' : 'exchange', customerId: 'c1', commandId: `c-mix-${i}` });
      const staleToken = record.token;
      if (i % 3 === 0) {
        const outcome = await runtime.cancelTask(taskId, i % 2 === 0 ? 'cancelled' : 'scene_exit');
        expect(outcome.cancelled).toBe(true);
        cancelledCount += 1;
        // 取消后旧回调凭旧 token 想推进：工单已经不在了
        expect(() => runtime.advanceStage(taskId, 'active', { token: staleToken })).toThrow(/not found/);
      } else {
        await toReady(runtime, taskId);
        const receipt = await runtime.settleTask(taskId);
        expect(receipt.stage).toBe('settled');
        settledCount += 1;
        expect(await runtime.cancelTask(taskId)).toEqual({ cancelled: false, stage: 'settled', reason: 'cancelled' });
      }
    }
    expect(settledCount + cancelledCount).toBe(100);
    expect(log.settled).toHaveLength(settledCount);
    expect(log.cancelled).toHaveLength(cancelledCount);
    expect(new Set(log.settled.map((entry) => entry.taskId)).size).toBe(settledCount);
    expect(runtime.settledEvents()).toHaveLength(0); // 银行业务不发领域事件
    expect(runtime.resources.listOpenBundles()).toEqual([]);
    expect(runtime.listActiveTasks()).toEqual([]);
    expect(runtime.queueManager.pendingTimerCount()).toBe(0);
  });
});

/** 固定种子的伪随机（mulberry32）：让下面的事件序列可复现 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('59 U59-04：固定种子的事件序列（每个种子 ≥1000 个事件，合法与非法交错）', () => {
  it('每个事件要么按转换表通过、要么被拒绝且状态不变；终态一致、资源归零、每张工单结算恰好一次（非法资产变化 0）', async () => {
    const services: ReadonlyArray<[string, string, boolean]> = [
      ['bank', 'deposit', true],
      ['bank', 'exchange', true],
      ['hair_salon', 'hair_stylist', true],
      ['hair_salon', 'wash_assistant', true],
      ['supermarket', 'stock_clerk', false],
      ['supermarket', 'cashier', true],
      ['bus_company', 'driver', false],
      ['bus_company', 'clerk', false],
      ['library_demo', 'library_book_checkout', false],
    ];
    for (const seed of [1, 2, 3]) {
      const random = seededRandom(seed);
      const log: AdapterLog = { issued: [], settled: [], cancelled: [] };
      const { runtime, visibleClock } = setup({ adapters: makeAdapters(log), actorId: 'c1' });
      let events = 0;
      let issued = 0;
      let issuedThroughAdapter = 0;
      let rejected = 0;
      const live = new Set<string>();
      const closed = new Map<string, 'settled' | 'cancelled'>();
      const stateOf = (taskId: string): string => {
        const record = runtime.getActiveTask(taskId);
        return record ? JSON.stringify([record.authoritativeStage, record.token, record.completedStepIds]) : 'gone';
      };
      while (events < 1000) {
        const roll = random();
        if ((roll < 0.2 && live.size < 6) || live.size === 0) {
          const [venueId, serviceId, hasCustomer] = services[Math.floor(random() * services.length)];
          issued += 1;
          const taskId = `s${seed}-t${issued}`;
          const record = await runtime.issueTask({ taskId, venueId, serviceId, ...(hasCustomer ? { customerId: `npc_${issued}` } : {}), commandId: `cmd-${taskId}` });
          if (record.service.requiresSettlementAuthority) issuedThroughAdapter += 1;
          live.add(taskId);
          events += 1;
          continue;
        }
        const taskId = [...live][Math.floor(random() * live.size)];
        const before = stateOf(taskId);
        const action = random();
        let ok = true;
        try {
          if (action < 0.25) {
            // 到达并开始服务（有票就先叫号、确认到达）
            arrive(runtime, taskId);
            runtime.advanceStage(taskId, 'active');
          } else if (action < 0.55) {
            const current = runtime.getActiveTask(taskId)!;
            const step = current.service.steps[Math.floor(random() * current.service.steps.length)];
            runtime.completeStep(taskId, step.stepId);
          } else if (action < 0.7) {
            runtime.advanceStage(taskId, 'ready');
          } else if (action < 0.9) {
            const current = runtime.getActiveTask(taskId)!;
            if (current.authoritativeStage === 'ready' && !current.service.requiresSettlementAuthority) runtime.finishTask(taskId);
            else await runtime.settleTask(taskId);
            live.delete(taskId);
            closed.set(taskId, 'settled');
          } else {
            const outcome = await runtime.cancelTask(taskId, random() < 0.5 ? 'cancelled' : 'scene_exit');
            if (outcome.cancelled) {
              live.delete(taskId);
              closed.set(taskId, 'cancelled');
            }
          }
        } catch {
          ok = false;
          rejected += 1;
          // 被拒绝的事件不改变状态
          expect(stateOf(taskId), `seed ${seed} ${taskId} action ${action.toFixed(3)}`).toBe(before);
        }
        events += 1;
        if (ok) {
          const after = runtime.getActiveTask(taskId);
          if (after) {
            expect(['issued', 'active', 'ready']).toContain(after.authoritativeStage);
            // 推进合法：ready 只可能在必做步骤完成后，active 只能从 issued 来（token 恰好 +1）
            if (after.authoritativeStage === 'ready') expect(isReadyForSettlement(after.service, after.completedStepIds)).toBe(true);
          } else {
            expect(closed.has(taskId)).toBe(true);
          }
        }
      }
      expect(rejected).toBeGreaterThan(0); // 固定种子下确实有非法事件被拒
      // 收尾：剩下的按合法路径全部办结
      for (const taskId of [...live]) {
        const current = runtime.getActiveTask(taskId)!;
        if (current.authoritativeStage === 'issued') {
          arrive(runtime, taskId);
          runtime.advanceStage(taskId, 'active');
        }
        if (current.authoritativeStage === 'active') {
          for (const step of requiredStepsBeforeReady(current.service)) runtime.completeStep(taskId, step.stepId);
          runtime.advanceStage(taskId, 'ready');
        }
        if (current.service.requiresSettlementAuthority) await runtime.settleTask(taskId);
        else runtime.finishTask(taskId);
        live.delete(taskId);
        closed.set(taskId, 'settled');
      }
      expect(events).toBeGreaterThanOrEqual(1000);
      expect(closed.size).toBe(issued);
      expect(runtime.listActiveTasks()).toEqual([]);
      expect(runtime.resources.listOpenBundles()).toEqual([]);
      // 每张要求结算的工单适配器恰好结算一次；已取消的从未结算；不存在既结算又取消的
      const settledIds = log.settled.map((entry) => entry.taskId);
      expect(new Set(settledIds).size).toBe(settledIds.length);
      for (const entry of log.cancelled) expect(closed.get(entry.taskId)).toBe('cancelled');
      for (const id of settledIds) expect(closed.get(id)).toBe('settled');
      // 要求权威结算的工单都经过适配器签发（图书借阅没有适配器，不计）
      expect(log.issued).toHaveLength(issuedThroughAdapter);
      visibleClock.advanceVisible(100_000);
      expect(runtime.queueManager.pendingTimerCount()).toBe(0);
      for (const venueId of ['bank', 'hair_salon', 'supermarket', 'bus_company', 'library_demo']) expect(runtime.queueManager.occupancy(venueId)).toEqual({});
    }
  });
});
