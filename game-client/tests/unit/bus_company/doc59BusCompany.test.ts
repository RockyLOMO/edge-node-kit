import { registerSceneVenue } from '../../../src/core/service/fourVenuesAdapter';
/**
 * 59 号 M5（Lane I，T-U59-02 的公交半边）：公交公司场所登记与售票员会话（core/service/venues/busCompany.ts）。
 *
 * 覆盖：
 * - 只登记大厅两个业务（purchase_bus_pass / clerk）与结算适配器，目录审计照跑；司机不登记；
 * - 售票员会话：内核签发（physical_fifo 票）→ 访客进店走位（队首到位才叫号、柜台前才 active/ready）→ 交回结算 →
 *   资源逆序清空；取消发 release_bus_work_task；每班 3 单客户端门禁；
 * - 失败分类：结果未知保留句柄 / 同 commandId 重试，终态拒绝本地放掉，400 类明确拒绝留在 ready；
 * - 走位安全复查（500ms 可见时钟）隐藏冻结、超时作废；
 * - 访客实例 ID 与 worldNpcs 同一条；visitor 资格策略接入真实 WorldNpcService（同时在场上限 1）。
 * 全部时间注入，不等真实时间；经济提交用脚本化假服务端。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { BusWorkTaskDto } from '../../../../shared/protocol';
import { BUS_CLERK_TASKS, BUS_CLERK_TASKS_PER_SHIFT } from '../../../../shared/bus_company/bus';
import { FOUR_CORE_SERVICE_DEFINITIONS, FOUR_CORE_VENUE_DEFINITIONS } from '../../../src/core/service/fourVenuesAdapter';
import { ServiceRegistry } from '../../../src/core/service/serviceRuntime';
import {
  BUS_CLERK_LEASE_OWNER,
  BUS_CLERK_TIMING,
  busClerkCustomerParticipantRequest,
  busClerkVisitorId,
  createBusClerkSession,
  createBusCompanySettlementAdapter,
  type BusClerkNotice,
  type BusClerkWorkTask,
  type BusCompanySettlementAdapter,
  type BusEconomyOutcome,
  type BusEconomySubmit,
} from '../../../src/core/service/venues/busCompany';
import { SceneScope } from '../../../src/ui/scope';
import { createSceneServiceHost, type SceneServiceHost } from '../../../src/ui/scene/service/serviceRuntime';
import {
  DEFAULT_LEASE_OWNERS,
  WorldNpcService,
  participantInstanceId,
  registerLeaseOwner,
  resetLeaseOwners,
} from '../../../src/ui/scene/actor/worldNpcs';

/** 小镇当地 2026-12-15（Asia/Shanghai）10:00 的 UTC 毫秒——公交公司营业中（07:00–22:00） */
const OPEN_AT = Date.UTC(2026, 11, 15, 2, 0, 0);

class FakeVisibilityDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible';
  hidden = false;
}

type BusCommand = Parameters<BusEconomySubmit>[0];

class ScriptedBusEconomy {
  readonly sent: Array<{ command: BusCommand; commandId: string }> = [];
  private readonly scripts: Array<(command: BusCommand, commandId: string) => BusEconomyOutcome | undefined> = [];
  private seq = 0;
  creditedAmount = 2;
  /** 每次 issue 的 taskKey 轮流取 C01→C05；可指定下一张的 taskKey */
  nextTaskKey: string | null = null;
  /** 指定下一次 issue 返回的 taskId（默认 bwt_1, bwt_2…） */
  nextTaskId: string | null = null;

  queue(fn: (command: BusCommand, commandId: string) => BusEconomyOutcome | undefined): void {
    this.scripts.push(fn);
  }

  dtoOf(taskId: string, taskKey: string): BusWorkTaskDto {
    const def = BUS_CLERK_TASKS.find((t) => t.id === taskKey) ?? BUS_CLERK_TASKS[0]!;
    return {
      taskId,
      job: 'clerk',
      taskKey: def.id,
      wage: def.wage,
      routeId: null,
      busId: null,
      issuedAt: OPEN_AT,
      expiresAt: OPEN_AT + 20 * 60_000,
      order: { productId: def.productId, tender: def.tender, price: def.price },
    };
  }

  readonly submit: BusEconomySubmit = async (command, opts) => {
    this.sent.push({ command, commandId: opts.commandId });
    const scripted = this.scripts.shift();
    const outcome = scripted?.(command, opts.commandId);
    if (outcome !== undefined) return outcome;
    if (command.kind === 'issue_bus_work_task') {
      this.seq += 1;
      const taskId = this.nextTaskId ?? `bwt_${this.seq}`;
      const taskKey = this.nextTaskKey ?? BUS_CLERK_TASKS[(this.seq - 1) % BUS_CLERK_TASKS.length]!.id;
      this.nextTaskId = null;
      this.nextTaskKey = null;
      return { ok: true, detail: { task: this.dtoOf(taskId, taskKey), reused: false } };
    }
    if (command.kind === 'complete_bus_work_task') {
      return { ok: true, detail: { taskId: command.taskId, creditedAmount: this.creditedAmount }, serverRevision: 7 };
    }
    return { ok: true, detail: { taskId: command.taskId, status: 'released', reused: false } };
  };

  issues(): Array<Extract<BusCommand, { kind: 'issue_bus_work_task' }>> {
    return this.sent.map((s) => s.command).filter((c): c is Extract<BusCommand, { kind: 'issue_bus_work_task' }> => c.kind === 'issue_bus_work_task');
  }

  releases(): Array<Extract<BusCommand, { kind: 'release_bus_work_task' }>> {
    return this.sent.map((s) => s.command).filter((c): c is Extract<BusCommand, { kind: 'release_bus_work_task' }> => c.kind === 'release_bus_work_task');
  }

  completes(): Array<Extract<BusCommand, { kind: 'complete_bus_work_task' }>> {
    return this.sent.map((s) => s.command).filter((c): c is Extract<BusCommand, { kind: 'complete_bus_work_task' }> => c.kind === 'complete_bus_work_task');
  }
}

class FakePort {
  readonly enters: string[] = [];
  away: Array<{ thanks: boolean }> = [];
  removed = 0;
  present = false;
  queueSpot = false;
  counter = false;
  toCounterCalls = 0;

  enter(task: BusClerkWorkTask): boolean {
    this.enters.push(task.taskId);
    if (this.present) return false;
    this.present = true;
    this.queueSpot = false;
    this.counter = false;
    return true;
  }

  atQueueSpot(): boolean {
    return this.queueSpot;
  }

  sendToCounter(): void {
    this.toCounterCalls += 1;
    this.queueSpot = false;
    this.counter = false;
  }

  atCounter(): boolean {
    return this.counter;
  }

  sendAway(thanks: boolean): void {
    this.away.push({ thanks });
    this.present = false;
    this.queueSpot = false;
    this.counter = false;
  }

  remove(): void {
    this.removed += 1;
    this.present = false;
    this.queueSpot = false;
    this.counter = false;
  }

  anyPresent(): boolean {
    return this.present;
  }

  /** 访客走到了队首排队位 */
  arriveAtQueueSpot(): void {
    this.queueSpot = true;
  }

  /** 被叫号后走到了柜台前 */
  arriveAtCounter(): void {
    this.counter = true;
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

interface Harness {
  readonly host: SceneServiceHost;
  readonly session: ReturnType<typeof createBusClerkSession>;
  readonly port: FakePort;
  readonly economy: ScriptedBusEconomy;
  readonly adapter: BusCompanySettlementAdapter;
  readonly notices: BusClerkNotice[];
  readonly scope: SceneScope;
  readonly doc: FakeVisibilityDocument;
  readonly sentTypes: () => string[];
  doneCount: number;
  readonly tick: (dtMs: number) => void;
}

const scopes: SceneScope[] = [];
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.dispose();
  resetLeaseOwners();
});

function harness(opts: { makeTaskId?: () => string; doneCount?: number } = {}): Harness {
  const economy = new ScriptedBusEconomy();
  const adapter = createBusCompanySettlementAdapter({ submit: economy.submit, nowMs: () => OPEN_AT });
  const registry = new ServiceRegistry('production');
  registerSceneVenue(registry, 'bus_company', adapter, ['purchase_bus_pass', 'clerk']);
  const scope = new SceneScope();
  scopes.push(scope);
  const doc = new FakeVisibilityDocument();
  const host = createSceneServiceHost({
    venueId: 'bus_company',
    scope,
    registry,
    actorId: 'c1',
    initialServerMs: OPEN_AT,
    domainEventBus: { publish: () => true },
    documentTarget: doc,
  });
  const port = new FakePort();
  const notices: BusClerkNotice[] = [];
  let doneCount = opts.doneCount ?? 0;
  const session = createBusClerkSession({
    host,
    adapter,
    characterId: 'c1',
    port,
    clerkDoneCount: () => doneCount,
    tasksPerShift: BUS_CLERK_TASKS_PER_SHIFT,
    ...(opts.makeTaskId ? { makeTaskId: opts.makeTaskId } : {}),
    notify: (notice) => notices.push(notice),
  });
  return {
    host,
    session,
    port,
    economy,
    adapter,
    notices,
    scope,
    doc,
    get doneCount() {
      return doneCount;
    },
    set doneCount(value: number) {
      doneCount = value;
    },
    sentTypes: () => notices.map((n) => n.type),
    tick: (dtMs: number) => {
      host.tick(dtMs, OPEN_AT + dtMs);
      session.sync();
    },
  };
}

describe('59 公交公司（Lane I）：场所登记与目录一致', () => {
  it('只登记大厅两个业务（purchase_bus_pass / clerk）与结算适配器；司机不登记；重复登记拒绝', () => {
    const adapter = createBusCompanySettlementAdapter({ submit: async () => ({ ok: true }) });
    const registry = new ServiceRegistry('production');
    registerSceneVenue(registry, 'bus_company', adapter, ['purchase_bus_pass', 'clerk']);
    expect(registry.getVenue('bus_company')).toBe(FOUR_CORE_VENUE_DEFINITIONS.bus_company);
    expect(registry.getSettlementAdapter('bus_company')).toBe(adapter);
    expect(registry.getService('purchase_bus_pass')).toBeDefined();
    expect(registry.getService('clerk')).toBeDefined();
    expect(registry.getService('driver')).toBeUndefined();
    expect(FOUR_CORE_SERVICE_DEFINITIONS.bus_company.some((s) => s.serviceId === 'driver')).toBe(true);
    expect(() => registerSceneVenue(registry, 'bus_company', adapter, ['purchase_bus_pass', 'clerk'])).toThrow(/already registered/);
    // 售票员业务：physical_fifo、两步（领单 / 交回）、每班 3 单
    const clerk = registry.getService('clerk')!;
    expect(clerk.queuePolicyId).toBe('physical_fifo');
    expect(clerk.actorRequirements).toEqual(['clerk']);
    expect(clerk.steps.map((s) => s.stepId)).toEqual(['issue_bus_work_task', 'complete_bus_work_task']);
    expect(clerk.metadata).toMatchObject({ tasksPerShift: BUS_CLERK_TASKS_PER_SHIFT });
  });

  it('访客实例 ID 与 worldNpcs 同一条；访客申请走真实 WorldNpcService 的 visitor 规则（同时在场上限 1）', () => {
    expect(busClerkVisitorId('bwt_9')).toBe(participantInstanceId('bus_company', 'bwt_9'));
    const def = DEFAULT_LEASE_OWNERS.find((o) => o.id === 'bus_company') ?? BUS_CLERK_LEASE_OWNER;
    registerLeaseOwner({ ...def, id: 'bus_company', participantPolicyId: 'bus_company', visitor: BUS_CLERK_LEASE_OWNER.visitor });
    const svc = new WorldNpcService();
    const venue = FOUR_CORE_VENUE_DEFINITIONS.bus_company;
    const first = svc.requestParticipant(busClerkCustomerParticipantRequest({ taskId: 'bwt_1', expiresAtMs: OPEN_AT + 600_000 }, venue), OPEN_AT);
    expect(first).toMatchObject({ ok: true, handle: { npcId: busClerkVisitorId('bwt_1'), owner: 'bus_company', kind: 'visitor', roleId: 'clerk' } });
    // 同任务重复申请幂等
    expect(svc.requestParticipant(busClerkCustomerParticipantRequest({ taskId: 'bwt_1' }, venue), OPEN_AT)).toMatchObject({ ok: true, handle: { npcId: busClerkVisitorId('bwt_1') } });
    // 同时在场上限 1：第二位访客被挡下（不是 NO_CANDIDATE，是 BUSY / 上限）
    const second = svc.requestParticipant(busClerkCustomerParticipantRequest({ taskId: 'bwt_2' }, venue), OPEN_AT);
    expect(second.ok).toBe(false);
  });
});

describe('59 公交公司（Lane I）：售票员接单 → 访客到达 → 交回 → 释放逆序', () => {
  it('签发：内核工单 issued、physical_fifo 票占 queue_1、适配器登记服务端任务、访客进店', async () => {
    const h = harness({ makeTaskId: () => 'bclerk_fixed' });
    const task = await h.session.start();
    expect(task).not.toBeNull();
    expect(task!.taskId).toBe('bclerk_fixed');
    expect(task!.serverTaskId).toBe('bwt_1');
    expect(task!.taskKey).toBe('C01');
    expect(task!.order).toEqual({ productId: 'bus_cash_single', tender: 5, price: 3 });
    expect(h.economy.issues()).toEqual([{ kind: 'issue_bus_work_task', job: 'clerk' }]);
    expect(h.economy.sent[0]!.commandId).toBe('issue_bclerk_fixed');
    const record = h.host.getWorkOrder('bclerk_fixed')!;
    expect(record).toMatchObject({ authoritativeStage: 'issued', roleId: 'clerk', customerId: busClerkVisitorId('bclerk_fixed'), expiresAtServerMs: OPEN_AT + 20 * 60_000 });
    const ticket = h.host.queueManager.listTickets('bus_company')[0]!;
    expect(ticket).toMatchObject({ policy: 'physical_fifo', status: 'waiting', stationRef: 'queue_1' });
    expect(h.port.enters).toEqual(['bclerk_fixed']);
    expect(h.session.customerPhase).toBe('entering');
    expect(h.sentTypes()).toEqual(['issued']);
    expect(h.session.stage()).toBe('issued');
  });

  it('队首到位才叫号（waiting→called），被叫后走到柜台前才 active→ready（customerOrdering），交回结算释放资源', async () => {
    const h = harness();
    const task = await h.session.start();
    expect(task).not.toBeNull();
    // 没到队首：一直 waiting，不会叫号
    h.tick(1000);
    expect(h.host.queueManager.listTickets('bus_company')[0]!.status).toBe('waiting');
    // 走到队首：markArrived → called，会话让她去柜台前
    h.port.arriveAtQueueSpot();
    h.tick(0);
    expect(h.host.queueManager.listTickets('bus_company')[0]!.status).toBe('called');
    expect(h.port.toCounterCalls).toBe(1);
    expect(h.session.customerPhase).toBe('toCounter');
    expect(h.host.getWorkOrder(task!.taskId)!.authoritativeStage).toBe('issued');
    // 还没到柜台不能接待
    expect(h.sentTypes()).toEqual(['issued']);
    // 走到柜台前：票 serving、工单 active→ready、进入 ordering
    h.port.arriveAtCounter();
    h.tick(0);
    expect(h.host.getWorkOrder(task!.taskId)!.authoritativeStage).toBe('ready');
    expect(h.host.queueManager.listTickets('bus_company')[0]!.status).toBe('serving');
    expect(h.session.customerPhase).toBe('ordering');
    expect(h.sentTypes()).toEqual(['issued', 'customerOrdering']);
    // 交回：complete_bus_work_task 带上找零与商品；工资只认回执 creditedAmount
    const settled = await h.session.settle({ changeGiven: 2, productIdGiven: 'bus_cash_single' }, { commandId: 'cmd_bus_1' });
    expect(settled).toEqual({ ok: true, receipt: expect.objectContaining({ taskId: task!.taskId, authoritative: true, stage: 'settled', rewardCoins: 2, serverRevision: 7 }) });
    expect(h.economy.completes()).toEqual([{ kind: 'complete_bus_work_task', job: 'clerk', taskId: 'bwt_1', changeGiven: 2, productIdGiven: 'bus_cash_single' }]);
    expect(h.economy.sent.at(-1)!.commandId).toBe('cmd_bus_1');
    expect(h.sentTypes()).toEqual(['issued', 'customerOrdering', 'settled']);
    expect(h.port.away).toEqual([{ thanks: true }]);
    expect(h.session.task).toBeNull();
    expect(h.host.getWorkOrder(task!.taskId)).toBeUndefined();
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.host.resources.listOpenBundles()).toEqual([]);
    expect(h.host.queueManager.listTickets('bus_company')[0]!.status).toBe('completed');
    expect(h.host.queueManager.occupancy('bus_company')).toEqual({});
    expect(h.host.queueManager.pendingTimerCount()).toBe(0);
  });

  it('取消：发真实的 release_bus_work_task，访客不走路直接送走（thanks=false），资源清空', async () => {
    const h = harness();
    const task = await h.session.start();
    expect(task).not.toBeNull();
    await h.session.cancel('cancelled');
    expect(h.economy.releases()).toEqual([{ kind: 'release_bus_work_task', taskId: 'bwt_1' }]);
    expect(h.port.away).toEqual([{ thanks: false }]);
    expect(h.session.task).toBeNull();
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.host.resources.listOpenBundles()).toEqual([]);
    expect(h.host.queueManager.listTickets('bus_company')[0]!.status).toBe('cancelled');
    expect(h.sentTypes()).toEqual(['issued', 'ended']);
    expect(h.notices.at(-1)).toMatchObject({ type: 'ended', reason: 'cancelled' });
  });

  it('每班 3 单客户端门禁：已交回 3 单后再接单直接 SHIFT_FULL，不提交任何命令', async () => {
    const h = harness({ doneCount: BUS_CLERK_TASKS_PER_SHIFT });
    expect(await h.session.start()).toBeNull();
    expect(h.economy.sent).toEqual([]);
    expect(h.notices).toMatchObject([{ type: 'issueFailed', failure: { kind: 'local', code: 'SHIFT_FULL' } }]);
    expect(h.host.listWorkOrders()).toEqual([]);
  });

  it('上一位访客还没走（大厅 BUSY）时新单的访客申请推迟，等大厅空了再请（不重影）', async () => {
    const h = harness();
    // 先造一位还在场的访客（上一位正在走出大门）：新单的 enter 被 BUSY 挡下
    h.port.present = true;
    const task = await h.session.start();
    expect(task).not.toBeNull();
    expect(h.port.enters).toEqual([task!.taskId]);
    expect(h.session.customerPhase).toBeNull();
    // 大厅还占着：反复 sync 也不会再申请
    h.tick(0);
    h.tick(0);
    expect(h.port.enters).toHaveLength(1);
    // 上一位离场后：sync 补请同一位访客（不重影），进入 entering 阶段
    h.port.present = false;
    h.tick(0);
    expect(h.port.enters).toEqual([task!.taskId, task!.taskId]);
    expect(h.session.customerPhase).toBe('entering');
  });
});

describe('59 公交公司（Lane I）：失败分类（§5.3）', () => {
  const failure = (code: string, retryable: boolean, offline: boolean, status?: number): BusEconomyOutcome => ({
    ok: false,
    commandId: 'cmd',
    retryable,
    offline,
    code,
    ...(status !== undefined ? { status } : {}),
    messageEn: code,
    messageZh: code,
  });

  it('签发结果未知（NETWORK_TIMEOUT）：不占任何资源；下次 start 用同一张（同 commandId / 同任务号）重试', async () => {
    const h = harness({ makeTaskId: () => 'bclerk_retry' });
    h.economy.queue(() => failure('NETWORK_TIMEOUT', true, false));
    expect(await h.session.start()).toBeNull();
    expect(h.notices).toMatchObject([{ type: 'issueFailed', failure: { kind: 'unknown', code: 'NETWORK_TIMEOUT' } }]);
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.port.enters).toEqual([]);
    expect(h.economy.issues()).toHaveLength(1);
    // 重试：同 taskId、同 commandId
    const task = await h.session.start();
    expect(task).not.toBeNull();
    expect(task!.taskId).toBe('bclerk_retry');
    expect(h.economy.sent.map((s) => s.commandId)).toEqual(['issue_bclerk_retry', 'issue_bclerk_retry']);
    expect(h.port.enters).toEqual(['bclerk_retry']);
  });

  it('交回结果未知：工单留在 ready、句柄保留，同一 commandId 重试成功；终态拒绝则本地放掉', async () => {
    const h = harness();
    await h.session.start();
    h.port.arriveAtQueueSpot();
    h.tick(0);
    h.port.arriveAtCounter();
    h.tick(0);
    expect(h.session.stage()).toBe('ready');
    h.economy.queue(() => failure('OFFLINE', true, true));
    const first = await h.session.settle({ changeGiven: 2, productIdGiven: 'bus_cash_single' }, { commandId: 'cmd_try' });
    expect(first).toMatchObject({ ok: false, failure: { kind: 'unknown', code: 'OFFLINE', offline: true } });
    expect(h.session.stage()).toBe('ready');
    expect(h.session.task!.serverTaskId).toBe('bwt_1');
    expect(h.host.listWorkOrders()).toHaveLength(1);
    const second = await h.session.settle({ changeGiven: 2, productIdGiven: 'bus_cash_single' }, { commandId: 'cmd_try' });
    expect(second.ok).toBe(true);
    expect(h.session.task).toBeNull();
    expect(h.host.listWorkOrders()).toEqual([]);

    // 终态：409 COMMAND_REJECTED → 本地放掉（发 release_bus_work_task）、不重试
    const t2 = harness();
    await t2.session.start();
    t2.port.arriveAtQueueSpot();
    t2.tick(0);
    t2.port.arriveAtCounter();
    t2.tick(0);
    t2.economy.queue(() => failure('COMMAND_REJECTED', false, false, 409));
    const res = await t2.session.settle({ changeGiven: 2, productIdGiven: 'bus_cash_single' }, { commandId: 'cmd_term' });
    expect(res).toMatchObject({ ok: false, failure: { kind: 'terminal', code: 'COMMAND_REJECTED' } });
    expect(t2.economy.releases()).toHaveLength(1);
    expect(t2.session.task).toBeNull();
    expect(t2.host.listWorkOrders()).toEqual([]);
    expect(t2.host.resources.listOpenBundles()).toEqual([]);
  });
});

describe('59 公交公司（Lane I）：走位安全复查与可见时钟', () => {
  it('访客一直不到队首：可见时钟每 500ms 复查，超 48 次作废（发 release）', async () => {
    const h = harness();
    await h.session.start();
    const checks = BUS_CLERK_TIMING.ARRIVAL_SAFETY_MAX_CHECKS;
    // 还没超限：工单还在
    for (let i = 0; i < checks - 1; i += 1) h.tick(BUS_CLERK_TIMING.ARRIVAL_SAFETY_MS);
    expect(h.session.task).not.toBeNull();
    h.tick(BUS_CLERK_TIMING.ARRIVAL_SAFETY_MS);
    await flush();
    expect(h.session.task).toBeNull();
    expect(h.economy.releases()).toHaveLength(1);
    expect(h.host.listWorkOrders()).toEqual([]);
  });

  it('页面隐藏时安全复查冻结（不按隐藏期间的墙钟算过 24 秒）；恢复可见后正常推进', async () => {
    const h = harness();
    await h.session.start();
    h.doc.visibilityState = 'hidden';
    h.doc.hidden = true;
    h.doc.dispatchEvent(new Event('visibilitychange'));
    // 隐藏中推进很大一档：可见时钟冻结，安全复查一次都不触发
    h.tick(100_000);
    expect(h.session.task).not.toBeNull();
    expect(h.host.visibleClock.elapsedMs()).toBe(0);
    h.doc.visibilityState = 'visible';
    h.doc.hidden = false;
    h.doc.dispatchEvent(new Event('visibilitychange'));
    // 恢复后访客还没到：继续复查到超限才作废
    const checks = BUS_CLERK_TIMING.ARRIVAL_SAFETY_MAX_CHECKS;
    for (let i = 0; i < checks; i += 1) h.tick(BUS_CLERK_TIMING.ARRIVAL_SAFETY_MS);
    await flush();
    expect(h.session.task).toBeNull();
    expect(h.economy.releases()).toHaveLength(1);
  });
});
