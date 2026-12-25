import { registerSceneVenue } from '../../../src/core/service/fourVenuesAdapter';
/**
 * 59 号 M5（Lane G，T-U59-02 的银行半边）：星光银行取号排队在 59 号运行层上的一条真实路径。
 *
 * 跑在真实的四域目录（fourVenuesAdapter 的 bank 行）与真实的 SceneServiceHost / 内核上，
 * 只有「开始业务」（recordShopVisit('start', bank_business)）是假的（记录发出的请求、按脚本失败）：
 * - 取号 → 等候 → 2200ms 叫号 → 到柜台（confirmArrival）→ 办理 → 离开柜台办结；过号 35000ms → 重叫；
 *   双柜台分工（存取款 2 号、兑换 / 查询 1 号），同一张票只占一个站位；展示号 = 内核序号 + 1（A02 / B02…）；
 * - 2200 / 35000 全部约在 VisibleScopeClock 上：页面隐藏 / 锁屏冻结、恢复不重复叫号、大步跳变不跳过叫号；
 * - 进店恢复（补充 1）：银行业务按 issued 重排票、重新叫号；正常离店后干净开始（服务端取消业务记录，旧票不复活）；
 * - 结果未知先查再办、不重复提交（§5.3）：开始业务断网不出发第二笔，答复已经恢复过的不再签发；
 * - 连续 20 张票后占用 / 计时器 / 工单 / 资源包全部回基线；未叫号 / 未到柜台不能推进（到位才服务）。
 * 全部时间注入，不等真实时间。
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ActiveTaskProjection } from '../../../../shared/service/service-contracts';
import { issueBankTicket, initialBankQueueState, type BankServiceType } from '../../../src/core/scene/bank/bankSceneDef';
import { isOpenQueueTicketStatus } from '../../../src/core/service/contracts';
import { FOUR_CORE_SERVICE_DEFINITIONS, FOUR_CORE_VENUE_DEFINITIONS } from '../../../src/core/service/fourVenuesAdapter';
import { ServiceRegistry } from '../../../src/core/service/serviceRuntime';
import {
  BANK_TICKET_NUMBER_OFFSET,
  BankQueueSession,
  bankHoursText,
  bankTicketCodeOf,
  bankTicketDisplayNumber,
  createBankSettlementAdapter,
  type BankOperationStartResult,
  type BankQueueSessionEvent,
  type BankStartOperation,
} from '../../../src/core/service/venues/bank';
import { SceneScope } from '../../../src/ui/scope';
import { createSceneServiceHost, type SceneServiceHost } from '../../../src/ui/scene/service/serviceRuntime';

/** 小镇当地 2026-12-15（Asia/Shanghai）10:00 的 UTC 毫秒——银行营业中（09:00–19:00） */
const OPEN_AT = Date.UTC(2026, 11, 15, 2, 0, 0);
/** 小镇当地 2026-12-15 20:30 的 UTC 毫秒——银行已打烊 */
const CLOSED_AT = Date.UTC(2026, 11, 15, 12, 30, 0);

class FakeVisibilityDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible';
  hidden = false;
}

/** 脚本化的「开始业务」：记录每次请求；queue 进去的失败按顺序抛出，默认按序号成功（op_1、op_2…） */
class ScriptedOperations {
  readonly calls: BankServiceType[] = [];
  private readonly script: BankOperationStartResult[] = [];
  private seq = 0;

  queue(result: BankOperationStartResult): void {
    this.script.push(result);
  }

  readonly start: BankStartOperation = async (service) => {
    this.calls.push(service);
    const scripted = this.script.shift();
    if (scripted) return scripted;
    this.seq += 1;
    return { ok: true, operation: { operationId: `op_${this.seq}` } };
  };
}

interface Harness {
  readonly host: SceneServiceHost;
  readonly session: BankQueueSession;
  readonly events: BankQueueSessionEvent[];
  readonly operations: ScriptedOperations;
  readonly scope: SceneScope;
  readonly doc: FakeVisibilityDocument;
  readonly registry: ServiceRegistry;
  /** 推进宿主循环（可见时钟按 dt、墙钟按真实流逝）；墙钟在内部累计 */
  readonly tick: (dtMs: number) => void;
}

const scopes: SceneScope[] = [];
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.dispose();
});

function harness(opts: { server?: boolean; initialServerMs?: number; bindStart?: boolean } = {}): Harness {
  const adapter = createBankSettlementAdapter({ nowMs: () => OPEN_AT });
  const registry = new ServiceRegistry('production');
  registerSceneVenue(registry, 'bank', adapter);
  const scope = new SceneScope();
  scopes.push(scope);
  const doc = new FakeVisibilityDocument();
  const operations = new ScriptedOperations();
  const events: BankQueueSessionEvent[] = [];
  let wall = opts.initialServerMs ?? OPEN_AT;
  // 先声明再赋值：bindStart 的「开始业务」要在答复返回前先把工单交给宿主恢复（与生产 handVisitToServiceHost 同一步），
  // 它引用的宿主与会话在闭包第一次被调用时一定已经建好
  let host!: SceneServiceHost;
  let session!: BankQueueSession;
  const boundStart: BankStartOperation = async (service) => {
    const result = await operations.start(service);
    if (result.ok) {
      host.rehydrateFromVisit(
        session.enrichVisit({
          serverTimeMs: wall,
          activeTasks: [bankOperationProjection(result.operation.operationId, service)],
        }),
      );
    }
    return result;
  };
  host = createSceneServiceHost({
    venueId: 'bank',
    scope,
    registry,
    actorId: 'c1',
    initialServerMs: opts.initialServerMs ?? OPEN_AT,
    domainEventBus: { publish: () => true },
    documentTarget: doc,
  });
  session = new BankQueueSession({
    host,
    characterId: 'c1',
    useServer: () => opts.server ?? false,
    startOperation: opts.bindStart ? boundStart : operations.start,
    onEvent: (event) => events.push(event),
  });
  return {
    host,
    session,
    events,
    operations,
    scope,
    doc,
    registry,
    tick: (dtMs) => {
      wall += dtMs;
      host.tick(dtMs, wall);
    },
  };
}

/** 服务端 shop_operations 里一笔银行业务的投影（rawStatus 'started' → 59 公共阶段 'active'） */
function bankOperationProjection(operationId: string, service: BankServiceType): ActiveTaskProjection {
  return {
    taskId: operationId,
    venueId: 'bank',
    serviceId: service,
    stage: 'active',
    source: 'shop_operations',
    rawStatus: 'started',
    issuedAtMs: OPEN_AT,
  };
}

/** 有意义的事件序列（过滤倒计时走秒的 changed） */
function sig(h: Harness): string[] {
  return h.events.filter((e) => e.type !== 'changed').map((e) => (e.type === 'ended' ? `${e.type}:${e.reason}` : e.type));
}

describe('59 号银行取号排队（Lane G）：登记与目录一致', () => {
  it('登记银行场所：四个业务、ticketed 双柜台、2200/35000 计时；重复登记拒绝；展示号规则与纯 reducer 同源', () => {
    const adapter = createBankSettlementAdapter();
    const registry = new ServiceRegistry('production');
    registerSceneVenue(registry, 'bank', adapter);
    expect(registry.getVenue('bank')).toBe(FOUR_CORE_VENUE_DEFINITIONS.bank);
    const venue = registry.getVenue('bank')!;
    expect(venue.queuePolicy).toBe('ticketed');
    // 站位 = 取号机 + 1 / 2 号柜台（目录 metadata 的计时就是 59 号原值 2200 / 35000）
    expect(venue.stationRefs.map((ref) => ref.entityId)).toEqual(expect.arrayContaining(['ticket_kiosk', 'counter_1', 'counter_2']));
    expect(venue.serviceStationIds).toEqual(['counter_1', 'counter_2']);
    expect(venue.metadata).toMatchObject({ callDelayMs: 2200, missTimeoutMs: 35000 });
    expect(venue.participantPolicyId).toBe('bank');
    // 四个业务：取号机的双柜台分工（存取款 2 号、兑换 / 查询 1 号）
    const services = FOUR_CORE_SERVICE_DEFINITIONS.bank;
    expect(registry.getService('exchange')).toBe(services.find((s) => s.serviceId === 'exchange'));
    expect(services.map((s) => [s.serviceId, s.metadata?.counterNo])).toEqual([
      ['exchange', 1],
      ['deposit', 2],
      ['withdraw', 2],
      ['inquiry', 1],
    ]);
    expect(registry.getSettlementAdapter('bank')).toBe(adapter);
    expect(() => registerSceneVenue(registry, 'bank', adapter)).toThrow(/already registered/);
    // 展示号 = 内核序号 + 1：与 bankSceneDef 的 issueBankTicket（第一张 02，大屏初始 A01）同一条
    expect(BANK_TICKET_NUMBER_OFFSET).toBe(1);
    expect(issueBankTicket(initialBankQueueState(), 'exchange', 0).ticketNumber).toBe(1 + BANK_TICKET_NUMBER_OFFSET);
    expect(bankTicketDisplayNumber(1)).toBe(2);
    expect(bankTicketCodeOf('deposit', 2)).toBe('B02');
    expect(bankTicketCodeOf('exchange', 3)).toBe('A03');
    // 营业时间文本只从 shared 营业表投影（H-SOURCE：不再手写 09:00–19:00）
    expect(bankHoursText()).toBe('09:00–19:00');
  });
});

describe('59 号银行取号排队：取号 → 等候 → 叫号 → 到位 → 办完', () => {
  it('本地模式：取号 B02 → 2200ms 叫号 → 到柜台 → serving → 离开柜台办结 → completed；资源逆序清零', async () => {
    const h = harness();
    const view0 = await h.session.takeTicket('deposit');
    expect(view0).toMatchObject({ status: 'waiting', service: 'deposit', counterNo: 2, code: 'B02', displayNumber: 2 });
    expect(sig(h)).toEqual(['issued']);
    const taskId = h.session.taskId!;
    // 叫号前的 2199ms 里一直是等候
    h.tick(2199);
    expect(h.session.view().status).toBe('waiting');
    h.tick(1);
    expect(sig(h)).toEqual(['issued', 'called']);
    const called = h.session.view();
    expect(called.status).toBe('called');
    expect(called.arriveRemainingMs).toBe(35_000);
    // 到柜台：called → serving、issued → active（到位才服务）
    h.session.confirmArrival();
    expect(h.session.view().status).toBe('serving');
    expect(h.host.getWorkOrder(taskId)!.authoritativeStage).toBe('active');
    // 办完（离开柜台）：ready → 结算回执 → 票 completed；办结没有第二条命令（见适配器文件头）
    await h.session.settleOnLeave();
    expect(sig(h)).toEqual(['issued', 'called', 'serving', 'settled']);
    expect(h.session.view()).toMatchObject({ status: 'idle', nowServingCode: 'B02', nowServingCounterNo: 2 });
    const doneTicket = h.host.queueManager.listTickets('bank')[0]!;
    expect(doneTicket).toMatchObject({ status: 'completed', counterNo: 2 });
    // 办结即离柜：票不再占任何站位（同一张票从头到尾只占 2 号柜台一个站位）
    expect(doneTicket.stationRef).toBeUndefined();
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.host.resources.listOpenBundles()).toEqual([]);
    expect(h.host.queueManager.occupancy('bank')).toEqual({});
    expect(h.host.queueManager.pendingTimerCount()).toBe(0);
  });

  it('过号：35000ms 没到柜台 → missed → 重叫 → 立刻再次叫号并重新计过号 → 到位办完', async () => {
    const h = harness();
    await h.session.takeTicket('exchange');
    h.tick(2200);
    expect(h.session.view()).toMatchObject({ status: 'called', code: 'A02', counterNo: 1 });
    h.tick(35_000);
    expect(h.session.view().status).toBe('missed');
    expect(sig(h)).toEqual(['issued', 'called', 'missed']);
    // 重叫：工位空着立刻再叫一次（过号窗口从这一刻重新起算）
    expect(h.session.recallMissed()).toBe(true);
    expect(h.session.view().status).toBe('called');
    expect(h.session.view().arriveRemainingMs).toBe(35_000);
    expect(sig(h)).toEqual(['issued', 'called', 'missed', 'called']);
    h.tick(34_999);
    expect(h.session.view().status).toBe('called');
    h.session.confirmArrival();
    await h.session.settleOnLeave();
    expect(sig(h)).toEqual(['issued', 'called', 'missed', 'called', 'serving', 'settled']);
    expect(h.host.queueManager.listTickets('bank')[0]!.status).toBe('completed');
  });

  it('取消：等候中的票取消 → cancelled，计时器与占用清零，视图回到 idle（大屏回到 A01）', async () => {
    const h = harness();
    await h.session.takeTicket('withdraw');
    expect(h.session.view().code).toBe('B02');
    await h.session.cancel('cancelled');
    expect(sig(h)).toEqual(['issued', 'ended:cancelled']);
    expect(h.session.view()).toMatchObject({ status: 'idle', nowServingCode: 'A01', nowServingCounterNo: 1 });
    expect(h.host.queueManager.listTickets('bank')[0]!.status).toBe('cancelled');
    expect(h.host.queueManager.pendingTimerCount()).toBe(0);
    expect(h.host.queueManager.occupancy('bank')).toEqual({});
    expect(h.host.resources.listOpenBundles()).toEqual([]);
    expect(h.host.listWorkOrders()).toEqual([]);
  });

  it('换票：上一张在内核放掉（cancelled、结束事件不再上报），新一张照常叫号，展示号递增', async () => {
    const h = harness();
    await h.session.takeTicket('exchange');
    await h.session.takeTicket('deposit');
    expect(sig(h)).toEqual(['issued', 'issued']);
    expect(h.session.view()).toMatchObject({ status: 'waiting', code: 'B03', counterNo: 2, displayNumber: 3 });
    const tickets = h.host.queueManager.listTickets('bank');
    expect(tickets).toHaveLength(2);
    expect(tickets[0]).toMatchObject({ status: 'cancelled', serviceId: 'exchange' });
    expect(tickets[1]).toMatchObject({ status: 'waiting', serviceId: 'deposit' });
    h.tick(2200);
    expect(h.session.view().status).toBe('called');
    expect(sig(h)).toEqual(['issued', 'issued', 'called']);
  });

  it('双柜台一张票一个站位：两张票各占自己的柜台；同柜台的第三张等柜台空出来自动叫', async () => {
    const h = harness();
    const q = h.host.queueManager;
    await h.host.startWorkOrder({ taskId: 'tk_a', serviceId: 'exchange', customerId: 'c1' });
    await h.host.startWorkOrder({ taskId: 'tk_b', serviceId: 'deposit', customerId: 'c1' });
    h.tick(2200);
    const ticketA = q.listTickets('bank').find((t) => t.taskId === 'tk_a')!;
    const ticketB = q.listTickets('bank').find((t) => t.taskId === 'tk_b')!;
    expect(ticketA).toMatchObject({ status: 'called', counterNo: 1, stationRef: 'counter_1' });
    expect(ticketB).toMatchObject({ status: 'called', counterNo: 2, stationRef: 'counter_2' });
    expect(q.occupancy('bank')).toEqual({ counter_1: [ticketA.ticketId], counter_2: [ticketB.ticketId] });
    // 到柜台：同一张票只占它叫号时那个工位
    h.host.confirmArrival('tk_a');
    expect(q.getTicket('bank', ticketA.ticketId)).toMatchObject({ status: 'serving', stationRef: 'counter_1' });
    // 第三张也去 1 号柜台：柜台被 tk_a 占着，叫不出来
    await h.host.startWorkOrder({ taskId: 'tk_c', serviceId: 'inquiry', customerId: 'c1' });
    h.tick(2200);
    const ticketC = q.listTickets('bank').find((t) => t.taskId === 'tk_c')!;
    expect(ticketC).toMatchObject({ status: 'waiting', counterNo: 1 });
    // tk_a 办完：下一位立刻叫（银行没有离场缓冲）
    await h.host.markReady('tk_a');
    await h.host.settleWorkOrder('tk_a');
    expect(q.getTicket('bank', ticketC.ticketId)!.status).toBe('called');
    expect(q.occupancy('bank')).toEqual({ counter_1: [ticketC.ticketId], counter_2: [ticketB.ticketId] });
  });
});

describe('59 号银行取号排队：可见时钟（补充 3）', () => {
  const setHidden = (h: Harness, hidden: boolean): void => {
    h.doc.visibilityState = hidden ? 'hidden' : 'visible';
    h.doc.hidden = hidden;
    h.doc.dispatchEvent(new Event('visibilitychange'));
  };

  it('页面隐藏 / 锁屏冻结：隐藏时不叫号也不过号，恢复后按可见累计各触发一次，不重复', async () => {
    const h = harness();
    await h.session.takeTicket('deposit');
    setHidden(h, true);
    // 隐藏 10 秒：可见时钟冻结，2200ms 的叫号不触发
    h.tick(10_000);
    expect(h.session.view().status).toBe('waiting');
    setHidden(h, false);
    h.tick(2200);
    expect(h.session.view().status).toBe('called');
    // 再推进也不重复叫号
    h.tick(500);
    expect(sig(h).filter((t) => t === 'called')).toHaveLength(1);
    // 隐藏 60 秒：不过号
    setHidden(h, true);
    h.tick(60_000);
    expect(h.session.view().status).toBe('called');
    // 恢复后按可见累计走完剩下的过号窗口（35000 − 已走的 2700）才过号，只过一次
    setHidden(h, false);
    h.tick(34_499);
    expect(h.session.view().status).toBe('called');
    h.tick(1);
    expect(h.session.view().status).toBe('missed');
    expect(sig(h)).toEqual(['issued', 'called', 'missed']);
  });

  it('大步跳变不跳过叫号：一次跳 100 秒叫号照常，过号窗口从叫号那一刻重新起算', async () => {
    const h = harness();
    await h.session.takeTicket('deposit');
    h.tick(100_000);
    expect(h.session.view().status).toBe('called');
    expect(h.session.view().arriveRemainingMs).toBe(35_000);
    expect(sig(h)).toEqual(['issued', 'called']);
    h.tick(34_999);
    expect(h.session.view().status).toBe('called');
    h.tick(1);
    expect(h.session.view().status).toBe('missed');
  });
});

describe('59 号银行取号排队：打烊与宿主关闭', () => {
  it('内核守卫：打烊后取号被挡（START_REFUSED），没有票也没有工单、不发起业务', async () => {
    const h = harness({ initialServerMs: CLOSED_AT });
    expect(await h.session.takeTicket('deposit')).toBeNull();
    expect(h.session.view().status).toBe('idle');
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ type: 'issueFailed', failure: { kind: 'local', code: 'START_REFUSED' } });
    expect(h.host.queueManager.listTickets('bank')).toEqual([]);
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.operations.calls).toEqual([]);
  });

  it('host.close(shop_closed)：票 / 租约 / 计时器全部清零，之后不能再取号', async () => {
    const h = harness();
    await h.session.takeTicket('deposit');
    h.tick(2200);
    expect(h.session.view().status).toBe('called');
    h.session.close('shop_closed');
    expect(sig(h)).toEqual(['issued', 'called', 'ended:shop_closed']);
    expect(h.host.closedReason).toBe('shop_closed');
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.host.resources.listOpenBundles()).toEqual([]);
    expect(h.host.queueManager.listTickets('bank').every((t) => !isOpenQueueTicketStatus(t.status))).toBe(true);
    expect(h.host.queueManager.pendingTimerCount()).toBe(0);
    expect(h.host.visibleClock.pendingCount()).toBe(0);
    expect(h.session.view().status).toBe('idle');
    // 关掉之后不能再取号
    expect(await h.session.takeTicket('exchange')).toBeNull();
    expect(h.events.at(-1)).toMatchObject({ type: 'issueFailed', failure: { kind: 'local', code: 'HOST_CLOSED' } });
  });
});

describe('59 号银行取号排队：进店恢复与离店收尾（补充 1）', () => {
  it('刷新后从服务端投影恢复：银行业务按 issued 重排票 → 2200ms 叫号 → 到位 → 办完', async () => {
    const h = harness();
    const visit = h.session.enrichVisit({ serverTimeMs: OPEN_AT + 60_000, activeTasks: [bankOperationProjection('op_9', 'deposit')] });
    // 服务端只有「已开始」：恢复出来的银行业务一律按 issued 重排票（叫号只是表现、不是授权）
    expect(visit.activeTasks![0]).toMatchObject({ stage: 'issued', taskId: 'op_9', serviceId: 'deposit' });
    const result = h.host.rehydrateFromVisit(visit);
    expect(result.clock).toEqual({ accepted: true, serverNowMs: OPEN_AT + 60_000 });
    expect(result.tasks.map((t) => t.ok)).toEqual([true]);
    expect(sig(h)).toEqual(['adopted']);
    expect(h.session.view()).toMatchObject({ status: 'waiting', code: 'B02', counterNo: 2, service: 'deposit' });
    expect(h.host.getWorkOrder('op_9')).toMatchObject({ rehydrated: true, authoritativeStage: 'issued', customerId: 'c1' });
    // 票重新排进队列：2200ms 后重新叫号，走到柜台接着办
    h.tick(2200);
    expect(h.session.view().status).toBe('called');
    h.session.confirmArrival();
    expect(h.host.getWorkOrder('op_9')!.authoritativeStage).toBe('active');
    await h.session.settleOnLeave();
    expect(sig(h)).toEqual(['adopted', 'called', 'serving', 'settled']);
    expect(h.host.listWorkOrders()).toEqual([]);
  });

  it('正常离店后干净开始：旧宿主随 scope 清场，再进店答复里没有银行业务 → 没有票、大屏回到 A01', async () => {
    const first = harness();
    await first.session.takeTicket('deposit');
    first.tick(2200);
    expect(first.session.view().status).toBe('called');
    // 场景卸载 = 离店：宿主随 scope 清场（服务端那边按原设计取消这家店未办完的业务记录）
    first.scope.dispose();
    expect(first.host.queueManager.pendingTimerCount()).toBe(0);
    expect(first.host.queueManager.listTickets('bank').every((t) => !isOpenQueueTicketStatus(t.status))).toBe(true);
    expect(first.host.resources.listOpenBundles()).toEqual([]);
    // 再进店：答复里没有银行业务（离店已取消）→ 干净的队列，绝不显示上一张票
    const second = harness();
    const result = second.host.rehydrateFromVisit(second.session.enrichVisit({ serverTimeMs: OPEN_AT + 120_000, activeTasks: [] }));
    expect(result.tasks).toEqual([]);
    expect(second.events).toEqual([]);
    expect(second.session.view()).toMatchObject({ status: 'idle', code: '', nowServingCode: 'A01', nowServingCounterNo: 1 });
    expect(second.host.listWorkOrders()).toEqual([]);
    expect(second.host.queueManager.listTickets('bank')).toEqual([]);
  });
});

describe('59 号银行取号排队：结果未知先查再办、不重复提交（§5.3）', () => {
  const OFFLINE: BankOperationStartResult = {
    ok: false,
    offline: true,
    code: 'OFFLINE',
    messageEn: 'This needs the internet. Please try again when you are back online.',
    messageZh: '需要联网办理，联网后再来哦',
  };

  it('开始业务结果未知（断网）：没有票没有工单；重试同一笔成功也只有一张票一张工单', async () => {
    const h = harness({ server: true, bindStart: true });
    h.operations.queue(OFFLINE);
    expect(await h.session.takeTicket('deposit')).toBeNull();
    expect(h.session.view().status).toBe('idle');
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ type: 'issueFailed', failure: { kind: 'unknown', code: 'OFFLINE', offline: true } });
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.host.queueManager.listTickets('bank')).toEqual([]);
    // 重试（营业会话层沿用同一个业务编号，不多开一笔）：成功也只落地一张票一张工单
    expect(await h.session.takeTicket('deposit')).toMatchObject({ status: 'waiting', code: 'B02', counterNo: 2 });
    expect(h.operations.calls).toEqual(['deposit', 'deposit']);
    expect(h.host.listWorkOrders().map((r) => r.taskId)).toEqual(['op_1']);
    expect(h.host.queueManager.listTickets('bank')).toHaveLength(1);
    expect(sig(h).filter((t) => t === 'issued')).toHaveLength(1);
  });

  it('开始业务的答复已经让宿主恢复过：takeTicket 不再签发（一条工单一张票），issued 只发一次', async () => {
    const h = harness({ server: true, bindStart: true });
    const view = await h.session.takeTicket('exchange');
    expect(view).toMatchObject({ status: 'waiting', code: 'A02', counterNo: 1 });
    // 答复先交给宿主恢复（bindStart 里的 rehydrateFromVisit），会话凭它落地：没有第二次签发
    expect(h.host.listWorkOrders().map((r) => r.taskId)).toEqual(['op_1']);
    expect(h.host.listWorkOrders()[0]).toMatchObject({ rehydrated: true, authoritativeStage: 'issued' });
    expect(h.host.queueManager.listTickets('bank')).toHaveLength(1);
    expect(sig(h)).toEqual(['issued']);
  });

  it('错号：不存在 / 不匹配的票号操作一律抛错或拒绝，状态不变', async () => {
    const h = harness();
    await h.session.takeTicket('deposit');
    const q = h.host.queueManager;
    expect(() => q.confirmArrival('bank', 'bank-q-999')).toThrow(/not found/);
    expect(() => q.recall('bank', 'bank-q-999')).toThrow(/not found/);
    expect(() => q.cancelTicket('bank', 'bank-q-999')).toThrow(/not found/);
    // 等候中的票不能重叫（只有过号的票能重叫）；会话在没有过号的票时拒绝且不改状态
    const ticket = q.listTickets('bank')[0]!;
    expect(() => q.recall('bank', ticket.ticketId)).toThrow(/Only missed tickets/);
    expect(h.session.recallMissed()).toBe(false);
    expect(h.session.view()).toMatchObject({ status: 'waiting', code: 'B02' });
    expect(sig(h)).toEqual(['issued']);
    expect(q.listTickets('bank')).toHaveLength(1);
  });
});

describe('59 号银行取号排队：连续 20 张票资源回基线', () => {
  it('取号 → 叫号 → 到位 → 办完连跑 20 张：展示号递增到 21，占用 / 计时器 / 工单 / 资源包全部回基线', async () => {
    const h = harness();
    for (let i = 0; i < 20; i += 1) {
      const view = await h.session.takeTicket('deposit');
      expect(view).toMatchObject({ status: 'waiting', displayNumber: i + 2, code: `B${String(i + 2).padStart(2, '0')}` });
      h.tick(2200);
      h.session.confirmArrival();
      await h.session.settleOnLeave();
      expect(h.session.view().status).toBe('idle');
      expect(h.host.resources.listOpenBundles()).toEqual([]);
    }
    const tickets = h.host.queueManager.listTickets('bank');
    expect(tickets).toHaveLength(20);
    expect(tickets.every((t) => t.status === 'completed')).toBe(true);
    expect(tickets.map((t) => t.ticketNumber)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(h.session.view()).toMatchObject({ status: 'idle', nowServingCode: 'B21', nowServingCounterNo: 2 });
    expect(h.host.queueManager.occupancy('bank')).toEqual({});
    expect(h.host.queueManager.pendingTimerCount()).toBe(0);
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.host.visibleClock.pendingCount()).toBe(0);
    expect(sig(h).filter((t) => t === 'issued')).toHaveLength(20);
    expect(sig(h).filter((t) => t === 'settled')).toHaveLength(20);
  });
});

describe('59 号银行取号排队：到位才服务（§5.1 arrived 行）', () => {
  it('未叫号 / 未到柜台不能推进：ready 与 active 都被内核拒绝，confirmArrival 之后才可以', async () => {
    const h = harness();
    await h.session.takeTicket('deposit');
    const taskId = h.session.taskId!;
    // 等候中：ready 与 active 都非法
    expect(() => h.host.markReady(taskId)).toThrow();
    expect(() => h.host.runtime.advanceStage(taskId, 'active')).toThrow(/has not arrived/);
    h.tick(2200);
    // 叫到了但人还没走到柜台：active 仍被「未到达不服务」挡下
    expect(h.session.view().status).toBe('called');
    expect(() => h.host.runtime.advanceStage(taskId, 'active')).toThrow(/has not arrived/);
    // 真的走到柜台：confirmArrival → serving + active，之后才就绪
    h.session.confirmArrival();
    expect(h.host.getWorkOrder(taskId)!.authoritativeStage).toBe('active');
    h.host.markReady(taskId);
    expect(h.host.getWorkOrder(taskId)!.authoritativeStage).toBe('ready');
  });
});

