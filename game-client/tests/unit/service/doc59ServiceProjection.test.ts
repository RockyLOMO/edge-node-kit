/**
 * 59 号 F13 / M-PROJ / SUP-1 / SUP-3：服务运行状态的只读投影（ui/scene/serviceProjection.ts）。
 *
 * - 每个状态下的投影内容：岗位、票号 / 排队位置 / 叫号状态、当前步骤与进度、中英双语标签、付款 / 结算状态；
 * - 补充 3：可见倒计时只来自可见时钟（隐藏即冻结），服务端墙钟只决定有效性（营业 / 过期）；
 *   墙钟被拨快、迟到样本被拒，都不改孩子看到的倒计时；
 * - 补充 1：从带 activeTasks 的进店答复恢复后，投影里的工单、票、倒计时接着走；打烊 / 被接管按逆序释放；
 * - 渲染挂钩：投影进现有的 sceneStatusSlot（真实渲染一次）和 objectActionMenu（字幕 / 轻提醒），不新增组件。
 * 全部时间注入，不等真实时间。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActiveTaskProjection, ServiceSettlementAdapter } from '../../../src/core/service/contracts';
import { isOpenQueueTicketStatus } from '../../../src/core/service/contracts';
import { VISIBLE_TIMING_PRESETS } from '../../../src/core/service/serviceClocks';
import { ServiceRegistry } from '../../../src/core/service/serviceRuntime';
import { registerFourCoreVenues, type FourCoreVenueAdapters } from '../../../src/core/service/fourVenuesAdapter';
import { SceneScope } from '../../../src/ui/scope';
import { getActiveSceneStatus, renderSceneStatusSlot, type SceneStatus } from '../../../src/ui/scene/sceneStatusSlot';
import type { ObjectMenuConfig } from '../../../src/ui/scene/interaction/objectActionMenu';
import {
  SERVICE_LABELS,
  createServiceProjectionBinding,
  decorateServiceMenu,
  projectService,
  serviceMenuParts,
  serviceStatusOf,
} from '../../../src/ui/scene/service/serviceProjection';
import { createSceneServiceHost, type SceneServiceHost } from '../../../src/ui/scene/service/serviceRuntime';

/** 2026-12-14 10:00 北京时间（02:00 UTC）—— 四家店都在营业 */
const OPEN_AT = Date.UTC(2026, 11, 14, 2, 0, 0);
const CALL = VISIBLE_TIMING_PRESETS.BANK_CALL_DELAY_MS;
const MISS = VISIBLE_TIMING_PRESETS.BANK_MISS_TIMEOUT_MS;

function createRegistry(): ServiceRegistry {
  const registry = new ServiceRegistry('production');
  const make = (venueId: keyof FourCoreVenueAdapters): ServiceSettlementAdapter => ({
    adapterId: `auth:${venueId}`,
    venueId,
    isAuthoritative: true,
    async issue(input) {
      return { taskId: input.taskId, stage: 'issued' };
    },
    async settle(input) {
      return { taskId: input.taskId, authoritative: true, stage: 'settled', settledAtMs: OPEN_AT, rewardCoins: 20 };
    },
    async cancel(input) {
      return { taskId: input.taskId, stage: input.reason === 'expired' ? 'expired' : 'cancelled', cancelledAtMs: OPEN_AT, reason: input.reason };
    },
  });
  registerFourCoreVenues(registry, { supermarket: make('supermarket'), bank: make('bank'), hair_salon: make('hair_salon'), bus_company: make('bus_company'), boutique: make('boutique') });
  return registry;
}

class FakeVisibilityDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible';
  hidden = false;
  setHidden(nextHidden: boolean): void {
    this.hidden = nextHidden;
    this.visibilityState = nextHidden ? 'hidden' : 'visible';
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

const scopes: SceneScope[] = [];
function createHost(venueId: 'bank' | 'hair_salon', opts: { actorId?: string } = {}): { host: SceneServiceHost; doc: FakeVisibilityDocument } {
  const scope = new SceneScope();
  scopes.push(scope);
  const doc = new FakeVisibilityDocument();
  const host = createSceneServiceHost({
    venueId,
    scope,
    registry: createRegistry(),
    ...(opts.actorId !== undefined ? { actorId: opts.actorId } : {}),
    initialServerMs: OPEN_AT,
    domainEventBus: { publish: () => true },
    documentTarget: doc,
  });
  return { host, doc };
}

afterEach(() => {
  // 每个用例的宿主、绑定都挂在各自的 scope 上：销毁即注销状态槽与监听，不留给下一个用例
  for (const scope of scopes.splice(0)) scope.dispose();
  vi.unstubAllGlobals();
});

// ───────────────────── 最小 DOM 桩：只为真实渲染一次现有的状态槽 ─────────────────────

class StubNode {
  readonly childNodes: StubNode[] = [];
  parentNode: StubNode | null = null;
  value = '';
  get firstChild(): StubNode | null {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    this.childNodes.length = 0;
    this.appendChild(new StubText(value));
  }
  appendChild<T extends StubNode>(child: T): T {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild<T extends StubNode>(child: T): T {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    return child;
  }
  get hidden(): boolean {
    return this.attrs.get('hidden') === 'true';
  }
  set hidden(value: boolean) {
    if (value) this.setAttribute('hidden', 'true');
    else this.attrs.delete('hidden');
  }
  readonly attrs = new Map<string, string>();
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}
class StubText extends StubNode {
  constructor(public text: string) {
    super();
  }
  override get textContent(): string {
    return this.text;
  }
}
const NODE = StubNode;
function stubDocument(): void {
  vi.stubGlobal('document', {
    createElement: () => new StubNode(),
    createTextNode: (text: string) => new StubText(text),
    addEventListener() {},
    removeEventListener() {},
    visibilityState: 'visible',
  });
  vi.stubGlobal('Node', NODE);
}

const menuConfig = (targetId: string, over: Partial<ObjectMenuConfig> = {}): ObjectMenuConfig => ({
  targetId,
  titleEn: 'Counter',
  titleZh: '柜台',
  languageMode: 'en-zh',
  actions: [{ id: 'go', icon: '👉', en: 'Go', zh: '过去', onClick: () => undefined }],
  worldX: 100,
  worldY: 200,
  ...over,
});

describe('59 投影：每个状态下的内容与双语标签', () => {
  it('空闲的店：营业中、没有工单也没有票，状态槽为空；阶段 / 票 / 显示阶段的标签都是中英各一句', () => {
    const { host } = createHost('bank', { actorId: 'c1' });
    const projection = projectService(host);
    expect(projection).toEqual({ venueId: 'bank', venueNameZh: '星光银行', venueNameEn: 'Starlight Bank', open: true, closedReason: null, workOrders: [], tickets: [] });
    expect(serviceStatusOf(projection, 'c1')).toBeNull();
    expect(serviceStatusOf(projection, undefined)).toBeNull();
    for (const table of [SERVICE_LABELS.stage, SERVICE_LABELS.display, SERVICE_LABELS.ticket]) {
      for (const [key, label] of Object.entries(table)) {
        expect(label.zh, key).not.toBe('');
        expect(label.en, key).not.toBe('');
        expect(label.zh, key).not.toBe(label.en);
      }
    }
    expect(SERVICE_LABELS.ticket.called).toEqual({ zh: '请到柜台', en: 'Called' });
    expect(SERVICE_LABELS.stage.ready).toEqual({ zh: '可以结算', en: 'Ready to settle' });
  });

  it('银行的顾客业务：取号等待 → 叫号（带可见倒计时）→ 到柜台 → 可以办理 → 办结后离开投影', async () => {
    const { host } = createHost('bank', { actorId: 'c1' });
    const record = await host.startWorkOrder({ taskId: 'dep-1', serviceId: 'deposit', customerId: 'c1' });
    const waiting = projectService(host);
    expect(waiting.tickets).toEqual([
      expect.objectContaining({ ticketId: record.queueTicketId, ticketNumber: 1, status: 'waiting', policy: 'ticketed', actorRef: 'c1', taskId: 'dep-1', counterNo: 2, ahead: 0, labelZh: '等待叫号', labelEn: 'Waiting', visibleTimer: null }),
    ]);
    expect(waiting.workOrders).toHaveLength(1);
    expect(waiting.workOrders[0]).toMatchObject({
      taskId: 'dep-1',
      serviceId: 'deposit',
      serviceNameZh: '存钱生息',
      serviceNameEn: 'Save Money',
      kind: 'bank',
      role: null,
      customerId: 'c1',
      authoritativeStage: 'issued',
      clientDisplayStage: 'requested',
      stageLabelZh: '已签发',
      stageLabelEn: 'Issued',
      rehydrated: false,
      progress: { done: 0, total: 0 },
      currentStep: null,
      pay: { state: 'not_ready', canSettle: false, labelZh: '还没到这一步', labelEn: 'Not yet', stationId: 'counter_2' },
      stationId: 'counter_2',
      anchorId: 'bench_1',
      visibleTimer: null,
    });
    // 银行业务的步骤都是结算命令（付款类），不计入「到 ready 之前必须做完」的步骤
    expect(waiting.workOrders[0]!.steps.map((step) => [step.stepId, step.kind, step.required, step.done])).toEqual([
      ['bank_deposit', 'pay', true, false],
      ['bank_claim_interest', 'pay', false, false],
    ]);
    expect(waiting.workOrders[0]!.ticket).toMatchObject({ status: 'waiting', counterNo: 2, ahead: 0 });
    expect(serviceStatusOf(waiting, 'c1')).toEqual({ icon: '🎫', en: 'Ticket 1 · Waiting', zh: '号码 1 · 等待叫号' });

    // 第二位顾客取号：前面 1 位
    await host.startWorkOrder({ taskId: 'dep-2', serviceId: 'deposit', customerId: 'c2' });
    expect(projectService(host).tickets.map((ticket) => [ticket.actorRef, ticket.ahead])).toEqual([
      ['c1', 0],
      ['c2', 1],
    ]);

    // 2200ms 叫号：到柜台的倒计时 35 秒，只在可见时钟上走
    host.tick(CALL, CALL);
    const called = projectService(host);
    expect(called.tickets[0]).toMatchObject({ status: 'called', stationId: 'counter_2', labelZh: '请到柜台', labelEn: 'Called', ahead: 0 });
    expect(called.tickets[0]!.visibleTimer).toEqual({ kind: 'arrive', totalMs: MISS, remainingMs: MISS, remainingSeconds: 35, labelZh: '请到 2 号柜台', labelEn: 'Go to counter 2' });
    expect(called.workOrders[0]).toMatchObject({ ticket: { status: 'called' }, visibleTimer: { remainingMs: MISS, remainingSeconds: 35 } });
    expect(called.tickets[1]).toMatchObject({ status: 'waiting', visibleTimer: null });
    expect(serviceStatusOf(called, 'c1')).toEqual({ icon: '🔔', en: 'Ticket 1 · Go to counter 2', zh: '号码 1 · 请到 2 号柜台', detailEn: '35s', detailZh: '35 秒' });
    host.tick(1500, CALL + 1500);
    expect(projectService(host).workOrders[0]!.visibleTimer).toMatchObject({ remainingMs: MISS - 1500, remainingSeconds: 34 });
    expect(serviceStatusOf(projectService(host), 'c1')).toMatchObject({ detailEn: '34s', detailZh: '34 秒' });

    // 到柜台：开始服务，倒计时撤掉；办完就绪 → 可以办理
    host.confirmArrival('dep-1');
    const serving = projectService(host);
    expect(serving.workOrders[0]).toMatchObject({ authoritativeStage: 'active', clientDisplayStage: 'performing', ticket: { status: 'serving', stationId: 'counter_2' }, visibleTimer: null, pay: { state: 'not_ready', canSettle: false } });
    expect(serviceStatusOf(serving, 'c1')).toEqual({ icon: '🎫', en: 'Save Money · Serving', zh: '存钱生息 · 服务中' });
    host.markReady('dep-1');
    const ready = projectService(host);
    expect(ready.workOrders[0]!.pay).toEqual({ state: 'ready', canSettle: true, labelZh: '可以办理了', labelEn: 'Ready to transact', stationId: 'counter_2' });
    expect(ready.workOrders[0]).toMatchObject({ authoritativeStage: 'ready', stageLabelZh: '可以结算', stageLabelEn: 'Ready to settle', clientDisplayStage: 'ready_checkout' });
    expect(serviceStatusOf(ready, 'c1')).toEqual({ icon: '✅', en: 'Save Money · Ready to transact', zh: '存钱生息 · 可以办理了' });

    await host.settleWorkOrder('dep-1');
    const after = projectService(host);
    expect(after.workOrders.map((order) => order.taskId)).toEqual(['dep-2']);
    // 前一位办完，下一位立刻被叫（银行没有离场缓冲）
    expect(after.tickets.map((ticket) => [ticket.actorRef, ticket.status])).toEqual([['c2', 'called']]);
    // c1 的业务办完了：c2 的号不上她的状态槽
    expect(serviceStatusOf(after, 'c1')).toBeNull();
    expect(serviceStatusOf(after, 'c2')).toMatchObject({ en: 'Ticket 2 · Go to counter 2' });
  });

  it('美容院的打工工单：步骤进度、双语步骤标签、付款处在收银台；面板字幕按工位写当前这一步', async () => {
    const { host } = createHost('hair_salon', { actorId: 'c1' });
    await host.startWorkOrder({ taskId: 'svc-1', serviceId: 'hair_stylist', customerId: 'npc_mia' });
    const issued = projectService(host);
    expect(issued.workOrders[0]).toMatchObject({ kind: 'work', role: { roleId: 'hair_stylist', labelZh: '发型师', labelEn: 'Hair Stylist' }, serviceNameZh: '发型师', serviceNameEn: 'Hair Stylist', customerId: 'npc_mia',     // 单顾客策略没有叫号延迟：柜台空着，签发即叫号
    ticket: { status: 'called', policy: 'single_customer', ahead: 0 }, progress: { done: 0, total: 1 } });
    host.confirmArrival('svc-1');
    const active = projectService(host);
    const order = active.workOrders[0]!;
    // 接单是走位（不必做）、推进一步是核验（必做）、收银结算是结算：进度只数必做且不是结算的那一步
    expect(order.steps).toEqual([
      { stepId: 'issue_service_work', kind: 'move', labelZh: '领服务工单', labelEn: 'Take the work order', required: false, stationId: 'reception_desk', done: false, current: false },
      { stepId: 'advance_service_work', kind: 'verify', labelZh: '完成一步服务', labelEn: 'Do one service step', required: true, stationId: 'seat_style', done: false, current: true },
      { stepId: 'complete_service_work', kind: 'pay', labelZh: '收银结算', labelEn: 'Checkout and settle', required: true, stationId: 'checkout_counter', done: false, current: false },
    ]);
    expect(order.currentStep).toMatchObject({ stepId: 'advance_service_work', stationId: 'seat_style', labelZh: '完成一步服务', labelEn: 'Do one service step' });
    expect(order.clientDisplayStage).toBe('performing');
    expect(serviceStatusOf(active, 'c1')).toEqual({ icon: '💼', en: 'Hair Stylist · Step 1/1', zh: '发型师 · 第 1/1 步', detailEn: 'Do one service step', detailZh: '完成一步服务', progress: { done: 0, total: 1 } });
    // 互动面板：造型椅是此刻的工位 → 字幕写当前这一步；收银台是付款处 → 还没到这一步；前台与工单无关 → 没有字幕；
    // 顾客本人 → 她的票；没有叫号、店没关 → 没有提醒条
    expect(serviceMenuParts(active, 'seat_style')).toEqual({ subtitleEn: 'Step 1/1 · Do one service step', subtitleZh: '第 1/1 步 · 完成一步服务' });
    // 场景面板的 targetId 常带地图前缀（如 bus_company:ticket_counter）：按末段 ID 同样匹配工位与付款处
    expect(serviceMenuParts(active, 'hair_salon:seat_style')).toEqual({ subtitleEn: 'Step 1/1 · Do one service step', subtitleZh: '第 1/1 步 · 完成一步服务' });
    expect(serviceMenuParts(active, 'hair_salon:checkout_counter')).toEqual({ subtitleEn: 'Not yet', subtitleZh: '还没到这一步' });
    expect(serviceMenuParts(active, 'reception_desk')).toEqual({});
    expect(serviceMenuParts(active, 'checkout_counter')).toEqual({ subtitleEn: 'Not yet', subtitleZh: '还没到这一步' });
    expect(serviceMenuParts(active, 'npc_mia')).toEqual({ subtitleEn: 'Being served', subtitleZh: '服务中' });
    expect(serviceMenuParts(active, 'npc_mia').banner).toBeUndefined();

    host.completeStep('svc-1', 'advance_service_work');
    const verified = projectService(host);
    expect(verified.workOrders[0]).toMatchObject({ progress: { done: 1, total: 1 }, currentStep: null, clientDisplayStage: 'verifying' });
    expect(verified.workOrders[0]!.steps[1]).toMatchObject({ done: true, current: false });
    expect(serviceStatusOf(verified, 'c1')).toEqual({ icon: '💼', en: 'Hair Stylist · Checking', zh: '发型师 · 核验中', progress: { done: 1, total: 1 } });

    host.markReady('svc-1');
    const ready = projectService(host);
    expect(ready.workOrders[0]!.pay).toEqual({ state: 'ready', canSettle: true, labelZh: '可以结算了', labelEn: 'Ready to settle', stationId: 'checkout_counter' });
    expect(serviceStatusOf(ready, 'c1')).toEqual({ icon: '✅', en: 'Hair Stylist · Ready to settle', zh: '发型师 · 可以结算了', progress: { done: 1, total: 1 } });
    expect(serviceMenuParts(ready, 'checkout_counter')).toEqual({ subtitleEn: 'Ready to settle', subtitleZh: '可以结算了' });

    // 场景自己的面板配置：合进字幕 / 提醒条；场景已经写了的保留场景的
    const decorated = decorateServiceMenu(menuConfig('checkout_counter'), serviceMenuParts(ready, 'checkout_counter'));
    expect(decorated).toMatchObject({ targetId: 'checkout_counter', titleEn: 'Counter', subtitleEn: 'Ready to settle', subtitleZh: '可以结算了', actions: [expect.objectContaining({ id: 'go' })] });
    const own = decorateServiceMenu(menuConfig('seat_style', { subtitleEn: 'Scene subtitle', subtitleZh: '场景字幕' }), serviceMenuParts(active, 'seat_style'));
    expect(own).toMatchObject({ subtitleEn: 'Scene subtitle', subtitleZh: '场景字幕' });
    const untouched = decorateServiceMenu(menuConfig('exit_door'), serviceMenuParts(ready, 'exit_door'));
    expect(untouched.subtitleEn).toBeUndefined();
    expect(untouched.banner).toBeUndefined();
  });

  it('被叫到号的设施上有轻提醒；店关了是另一条', async () => {
    const { host } = createHost('bank', { actorId: 'c1' });
    await host.startWorkOrder({ taskId: 'wd-1', serviceId: 'withdraw', customerId: 'c1' });
    host.tick(CALL, CALL);
    expect(serviceMenuParts(projectService(host), 'counter_2')).toEqual({ subtitleEn: 'Called', subtitleZh: '请到柜台', banner: { tone: 'info', en: 'Ticket 1 called, go to the counter', zh: '号码 1 叫到了，请到柜台' } });
    expect(serviceMenuParts(projectService(host), 'c1')).toMatchObject({ banner: { tone: 'info' } });
    host.close('shop_closed');
    expect(serviceMenuParts(projectService(host), 'counter_2')).toEqual({ banner: { tone: 'warn', en: 'The shop is closed', zh: '店铺已经打烊了' } });
    host.scope.dispose();
    const { host: taken } = createHost('bank', { actorId: 'c1' });
    taken.close('takeover');
    expect(serviceMenuParts(projectService(taken), 'counter_1')).toEqual({ banner: { tone: 'warn', en: "This character's session has ended", zh: '这位角色的会话已经结束了' } });
    expect(projectService(taken)).toMatchObject({ closedReason: 'takeover', workOrders: [], tickets: [] });
  });
});

describe('59 投影：补充 3 —— 可见倒计时来自可见时钟，服务端墙钟只管有效性', () => {
  it('墙钟拨快 9 小时、迟到样本被拒、本机倒拨：孩子看到的倒计时秒数一个都不变；能变的只有营业状态与过期', async () => {
    const { host, doc } = createHost('bank', { actorId: 'c1' });
    await host.startWorkOrder({ taskId: 'dep-1', serviceId: 'deposit', customerId: 'c1' });
    host.tick(CALL, CALL);
    const before = serviceStatusOf(projectService(host), 'c1');
    expect(before).toMatchObject({ detailEn: '35s', detailZh: '35 秒' });

    // 墙钟被拨快 9 小时 10 分（10:00 → 19:10，银行 19:00 打烊）：倒计时不变，营业状态变了
    host.serverClock.advanceWallMs(9 * 3_600_000 + 10 * 60_000);
    const skewed = projectService(host);
    expect(skewed.open).toBe(false);
    expect(skewed.workOrders[0]!.visibleTimer).toEqual({ kind: 'arrive', totalMs: MISS, remainingMs: MISS, remainingSeconds: 35, labelZh: '请到 2 号柜台', labelEn: 'Go to counter 2' });
    expect(serviceStatusOf(skewed, 'c1')).toEqual(before);
    // 比上一次收下的服务端样本还早的样本（迟到的答复）不收：墙钟不倒退，倒计时照旧
    expect(host.syncFromVisit({ serverTimeMs: OPEN_AT + 1_000 })).toEqual({ accepted: true, serverNowMs: OPEN_AT + 1000 });
    expect(serviceStatusOf(projectService(host), 'c1')).toEqual(before);
    expect(host.syncFromVisit({ serverTimeMs: OPEN_AT + 500 })).toEqual({ accepted: false, reason: 'stale', serverNowMs: OPEN_AT + 1000 });
    // 本机把时间往回拨：墙钟不接受倒退
    host.serverClock.advanceWallMs(-60_000);
    expect(host.serverClock.nowMs()).toBe(OPEN_AT + 1000);
    expect(serviceStatusOf(projectService(host), 'c1')).toEqual(before);

    // 页面藏起来 1 分钟再回来：可见时钟冻结（倒计时还是 35 秒），墙钟照走
    doc.setHidden(true);
    host.tick(60_000, CALL + 60_000);
    expect(host.visibleClock.elapsedMs()).toBe(CALL);
    expect(host.serverClock.nowMs()).toBe(OPEN_AT + 61_000);
    expect(serviceStatusOf(projectService(host), 'c1')).toEqual(before);
    doc.setHidden(false);
    host.tick(1000, CALL + 61_000);
    expect(serviceStatusOf(projectService(host), 'c1')).toMatchObject({ detailEn: '34s', detailZh: '34 秒' });

    // 有效性的规则：服务端时钟过了截止时刻的工单按过期处理，清扫后从投影里消失；可见时钟不受影响
    const { host: salon } = createHost('hair_salon', { actorId: 'c1' });
    await salon.startWorkOrder({ taskId: 'svc-exp', serviceId: 'hair_stylist', customerId: 'npc_mia', expiresAtServerMs: OPEN_AT + 30 * 60_000 });
    expect(projectService(salon).workOrders[0]).toMatchObject({ taskId: 'svc-exp', expiresAtServerMs: OPEN_AT + 30 * 60_000 });
    salon.serverClock.advanceWallMs(30 * 60_000);
    salon.tick(16, 16);
    await vi.waitFor(() => expect(projectService(salon).workOrders).toEqual([]));
    expect(salon.visibleClock.elapsedMs()).toBe(16);
  });
});

describe('59 投影：补充 1 —— 从进店答复恢复；打烊 / 被接管按逆序释放', () => {
  const salonTask = (over: Partial<ActiveTaskProjection> = {}): ActiveTaskProjection => ({
    taskId: 'svc_live',
    venueId: 'hair_salon',
    serviceId: 'hair_stylist',
    stage: 'active',
    source: 'service_work_tasks',
    rawStatus: 'servicing',
    roleId: 'hair_stylist',
    customerId: 'npc_mia',
    issuedAtMs: OPEN_AT - 120_000,
    expiresAtMs: OPEN_AT + 600_000,
    completedStepIds: ['wash_bubble', 'wash_dry'],
    ...over,
  });

  it('美容院进行中的工单：恢复后是「已水合 · 进行中」、顾客的票在造型椅上；打烊 / 被接管时外观先还原、再逆序释放占用', async () => {
    const { host } = createHost('hair_salon', { actorId: 'c1' });
    const order: string[] = [];
    const result = host.rehydrateFromVisit(
      { serverTimeMs: OPEN_AT + 1000, activeTasks: [salonTask()] },
      {
        previewAppearanceKeys: ['hair_style_bob'],
        onReleaseLease: () => order.push('participantLease'),
        onReleaseQueueSlot: () => order.push('queueSlot'),
        onReleaseStation: () => order.push('stationOccupancy'),
        onReleaseActionLock: () => order.push('actionLock'),
        onRevertPreviewAppearance: () => order.push('previewAppearanceOverride'),
      },
    );
    expect(result.tasks[0]).toMatchObject({ ok: true, reused: false });
    expect(host.serverClock.nowMs()).toBe(OPEN_AT + 1000);
    const projection = projectService(host);
    expect(projection.workOrders).toHaveLength(1);
    expect(projection.workOrders[0]).toMatchObject({
      taskId: 'svc_live',
      rehydrated: true,
      authoritativeStage: 'active',
      clientDisplayStage: 'performing',
      role: { roleId: 'hair_stylist' },
      customerId: 'npc_mia',
      stationId: 'seat_style',
      progress: { done: 0, total: 1 },
      ticket: { status: 'serving', stationId: 'seat_style', taskId: 'svc_live' },
      expiresAtServerMs: OPEN_AT + 600_000,
    });
    // 服务端记的已完成步骤是服务目录里的服务 ID，不是内核的命令步骤：投影如实带出，不把核验步骤误标成已完成
    expect(projection.workOrders[0]!.steps.map((step) => step.done)).toEqual([false, false, false]);
    expect(serviceStatusOf(projection, 'c1')).toEqual({ icon: '💼', en: 'Hair Stylist · Step 1/1', zh: '发型师 · 第 1/1 步', detailEn: 'Do one service step', detailZh: '完成一步服务', progress: { done: 0, total: 1 } });
    // 同一份答复再来（重连补登记）：还是这一张，不重复
    expect(host.rehydrateFromVisit({ serverTimeMs: OPEN_AT + 2000, activeTasks: [salonTask()] }).tasks[0]).toMatchObject({ ok: true, reused: true });
    expect(projectService(host).workOrders).toHaveLength(1);

    host.close('shop_closed');
    expect(order).toEqual(['previewAppearanceOverride', 'actionLock', 'stationOccupancy', 'queueSlot', 'participantLease']);
    expect(projectService(host)).toMatchObject({ closedReason: 'shop_closed', workOrders: [], tickets: [] });
    expect(serviceStatusOf(projectService(host), 'c1')).toBeNull();
    expect(host.resources.getLogs().map((log) => `${log.action}:${log.kind}:${log.reason}`)).toEqual([
      'revert:previewAppearanceOverride:shop_closed',
      'release:actionLock:shop_closed',
      'release:stationOccupancy:shop_closed',
      'release:queueSlot:shop_closed',
      'release:participantLease:shop_closed',
    ]);
  });

  it('被接管（takeover）：同样逆序释放，原因记为 takeover；等候中的工单恢复后票回到队里、叫号后有可见倒计时', async () => {
    const { host } = createHost('hair_salon', { actorId: 'c1' });
    const order: string[] = [];
    await host.startWorkOrder({
      taskId: 'svc-local',
      serviceId: 'hair_stylist',
      customerId: 'npc_sam',
      onReleaseLease: () => order.push('participantLease'),
      onReleaseQueueSlot: () => order.push('queueSlot'),
      onReleaseStation: () => order.push('stationOccupancy'),
      onReleaseActionLock: () => order.push('actionLock'),
    });
    host.resources.acquirePreviewAppearanceOverride('svc-local', 'preview:npc_sam', 'npc_sam', ['hair_color_pink'], () => order.push('previewAppearanceOverride'));
    host.close('takeover');
    expect(order).toEqual(['previewAppearanceOverride', 'actionLock', 'stationOccupancy', 'queueSlot', 'participantLease']);
    expect(host.resources.getBundle('svc-local')).toMatchObject({ finalized: true, finalizedBy: 'takeover' });

    // 银行：重载前取的号（服务端 shop_operations 仍是 started）→ 等候中的票；叫号计时从可见时钟接着走
    const { host: bank } = createHost('bank', { actorId: 'c1' });
    const restored = bank.rehydrateFromVisit({
      serverTimeMs: OPEN_AT + 3000,
      activeTasks: [{ taskId: 'op_77', venueId: 'bank', serviceId: 'exchange', stage: 'issued', source: 'shop_operations', rawStatus: 'started', issuedAtMs: OPEN_AT - 60_000, serverRevision: 9 }],
    });
    expect(restored.tasks[0]).toMatchObject({ ok: true, record: { authoritativeStage: 'issued', rehydrated: true, anchorId: 'bench_1' } });
    expect(projectService(bank).workOrders[0]).toMatchObject({ taskId: 'op_77', rehydrated: true, ticket: { status: 'waiting', counterNo: 1, ahead: 0 } });
    expect(serviceStatusOf(projectService(bank), 'c1')).toEqual({ icon: '🎫', en: 'Ticket 1 · Waiting', zh: '号码 1 · 等待叫号' });
    bank.tick(CALL, CALL);
    expect(serviceStatusOf(projectService(bank), 'c1')).toEqual({ icon: '🔔', en: 'Ticket 1 · Go to counter 1', zh: '号码 1 · 请到 1 号柜台', detailEn: '35s', detailZh: '35 秒' });
    expect(bank.queueManager.listTickets('bank').filter((ticket) => isOpenQueueTicketStatus(ticket.status))).toHaveLength(1);
  });
});

describe('59 投影：渲染挂钩 —— 进现有的 sceneStatusSlot 与 objectActionMenu', () => {
  it('状态槽跟着宿主走（真实渲染一次现有的槽）：倒计时每秒只重画一次，办结 / 关店后清空；面板只在这些状态变化时就地刷新，tick 不重画', async () => {
    stubDocument();
    const { host } = createHost('bank', { actorId: 'c1' });
    const panel = { isOpen: true, targetId: 'counter_2' as string | null, update: vi.fn() };
    const binding = createServiceProjectionBinding(host, { panel });
    const slot = renderSceneStatusSlot(() => 'en-zh');
    expect(getActiveSceneStatus()).toBeNull();
    expect(slot.el.hidden).toBe(true);
    // 场景打开柜台的面板时先经 decorate 合一下：此刻没有工单，面板照旧，宿主也不会平白刷新它
    expect(binding.decorate(menuConfig('counter_2')).subtitleEn).toBeUndefined();
    expect(panel.update).not.toHaveBeenCalled();

    await host.startWorkOrder({ taskId: 'dep-1', serviceId: 'deposit', customerId: 'c1' });
    // 排票 + 签发两次状态变化：面板正开在柜台上 → 就地刷新。还没叫到号，柜台上是付款处的状态（还没到这一步）；状态槽显示票号
    expect(panel.update.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(panel.update.mock.lastCall![0]).toMatchObject({ targetId: 'counter_2', subtitleEn: 'Not yet', subtitleZh: '还没到这一步', actions: [expect.objectContaining({ id: 'go' })] });
    const waitingStatus: SceneStatus = { icon: '🎫', en: 'Ticket 1 · Waiting', zh: '号码 1 · 等待叫号' };
    expect(getActiveSceneStatus()).toEqual(waitingStatus);
    expect(binding.status()).toEqual(waitingStatus);
    expect(slot.el.hidden).toBe(false);
    expect(slot.el.getAttribute('aria-label')).toBe('Ticket 1 · Waiting (号码 1 · 等待叫号)');
    expect(slot.el.textContent).toBe('🎫Ticket 1 · Waiting号码 1 · 等待叫号');
    expect(binding.projection().workOrders[0]).toMatchObject({ taskId: 'dep-1', ticket: { status: 'waiting' } });

    // 叫号（队列事件，不是 tick）：状态槽与面板都刷新
    host.tick(CALL, CALL);
    expect(getActiveSceneStatus()).toEqual({ icon: '🔔', en: 'Ticket 1 · Go to counter 2', zh: '号码 1 · 请到 2 号柜台', detailEn: '35s', detailZh: '35 秒' });
    expect(panel.update.mock.lastCall![0]).toMatchObject({ subtitleEn: 'Called', subtitleZh: '请到柜台', banner: { tone: 'info', en: 'Ticket 1 called, go to the counter', zh: '号码 1 叫到了，请到柜台' } });
    const panelPaints = panel.update.mock.calls.length;

    // tick 里只有倒计时在变：整秒不变时状态槽不重画；变了只重画状态槽，面板不跟着每秒重画
    let ariaWrites = 0;
    const slotEl = slot.el;
    const originalSetAttribute = slotEl.setAttribute.bind(slotEl);
    slotEl.setAttribute = ((name: string, value: string) => {
      if (name === 'aria-label') ariaWrites += 1;
      originalSetAttribute(name, value);
    }) as typeof slotEl.setAttribute;
    host.tick(400, CALL + 400);
    expect(ariaWrites).toBe(0);
    host.tick(600, CALL + 1000);
    expect(ariaWrites).toBe(1);
    expect(getActiveSceneStatus()).toMatchObject({ detailEn: '34s', detailZh: '34 秒' });
    expect(slot.el.getAttribute('aria-label')).toBe('Ticket 1 · Go to counter 2 - 34s (号码 1 · 请到 2 号柜台)');
    expect(panel.update).toHaveBeenCalledTimes(panelPaints);
    expect(binding.projection().workOrders[0]!.visibleTimer!.remainingSeconds).toBe(34);

    // 到柜台 → 就绪 → 办结：状态槽先变「可以办理」，办结后清空
    host.confirmArrival('dep-1');
    expect(getActiveSceneStatus()).toEqual({ icon: '🎫', en: 'Save Money · Serving', zh: '存钱生息 · 服务中' });
    expect(panel.update.mock.lastCall![0]).toMatchObject({ subtitleEn: 'Being served', subtitleZh: '服务中' });
    host.markReady('dep-1');
    expect(getActiveSceneStatus()).toEqual({ icon: '✅', en: 'Save Money · Ready to transact', zh: '存钱生息 · 可以办理了' });
    await host.settleWorkOrder('dep-1');
    expect(getActiveSceneStatus()).toBeNull();
    expect(slot.el.hidden).toBe(true);
    // 队里没有别人了：柜台上的服务字幕撤掉，面板还是场景自己的那份配置
    expect(panel.update.mock.lastCall![0]).toMatchObject({ targetId: 'counter_2', titleEn: 'Counter', actions: [expect.objectContaining({ id: 'go' })] });
    expect(panel.update.mock.lastCall![0]).not.toHaveProperty('subtitleEn');

    // 注销：状态源撤掉，之后的工单不再进状态槽；重复注销无效
    binding.dispose();
    await host.startWorkOrder({ taskId: 'dep-2', serviceId: 'deposit', customerId: 'c1' });
    expect(getActiveSceneStatus()).toBeNull();
    expect(binding.dispose()).toBeUndefined();
  });

  it('面板没开、或开在别的目标上时不碰它；宿主随 scope 销毁后绑定自动注销', async () => {
    stubDocument();
    const { host } = createHost('bank', { actorId: 'c1' });
    const closed = { isOpen: false, targetId: null as string | null, update: vi.fn() };
    const other = { isOpen: true, targetId: 'ticket_kiosk' as string | null, update: vi.fn() };
    const binding = createServiceProjectionBinding(host, { panel: closed });
    binding.decorate(menuConfig('counter_2'));
    await host.startWorkOrder({ taskId: 'dep-9', serviceId: 'deposit', customerId: 'c1' });
    expect(closed.update).not.toHaveBeenCalled();
    binding.dispose();
    const second = createServiceProjectionBinding(host, { panel: other });
    second.decorate(menuConfig('counter_2'));
    expect(getActiveSceneStatus()).toMatchObject({ en: 'Ticket 1 · Waiting' });
    await host.cancelWorkOrder('dep-9');
    expect(other.update).not.toHaveBeenCalled();
    host.scope.dispose();
    expect(getActiveSceneStatus()).toBeNull();
  });
});

describe('59 投影：岗位投影字段扩展（H-05 / §5.1）', () => {
  it('美容院岗位：venueId / roleId / activeTaskRef / status / 制服只读投影 / 工作区权限 / 步骤进度；班次为 null', async () => {
    const { host } = createHost('hair_salon', { actorId: 'c1' });
    await host.startWorkOrder({ taskId: 'salon-1', serviceId: 'hair_stylist', roleId: 'hair_stylist', customerId: 'lily' });
    const order = projectService(host).workOrders[0]!;
    expect(order.role).toEqual({
      venueId: 'hair_salon',
      roleId: 'hair_stylist',
      labelZh: '发型师',
      labelEn: 'Hair Stylist',
      shiftKey: null,
      activeTaskRef: { taskId: 'salon-1' },
      status: 'issued',
      uniformRef: { id: 'uniform:hair_salon', uniform: 'hair_salon', labelZh: '美容院围裙', labelEn: 'Salon Apron', source: 'npc-uniform' },
      workZonePermissions: ['reception', 'wash', 'style', 'color', 'seat_style', 'seat_color', 'checkout'],
      stepProgress: { done: 0, total: 3, completedStepIds: [] },
    });
    // 顾客业务（非岗位）没有 role 投影
    const bankHost = createHost('bank', { actorId: 'c1' }).host;
    await bankHost.startWorkOrder({ taskId: 'dep-x', serviceId: 'deposit', customerId: 'c1' });
    expect(projectService(bankHost).workOrders[0]!.role).toBeNull();
  });

  it('公交售票员岗位：shiftKey 按 server 墙钟归班（与 shared 同一规则）；制服、工作区、步骤进度随阶段变化', async () => {
    // 直接建一个真实的公交公司宿主
    const scope = new SceneScope();
    scopes.push(scope);
    const busHost = createSceneServiceHost({ venueId: 'bus_company', scope, registry: createRegistry(), actorId: 'c1', initialServerMs: OPEN_AT, domainEventBus: { publish: () => true } });
    await busHost.startWorkOrder({ taskId: 'clerk-1', serviceId: 'clerk', roleId: 'clerk', customerId: 'participant:bus_company:clerk-1' });
    const issued = projectService(busHost).workOrders[0]!;
    expect(issued.role).toMatchObject({
      venueId: 'bus_company',
      roleId: 'clerk',
      activeTaskRef: { taskId: 'clerk-1' },
      status: 'issued',
      uniformRef: { id: 'uniform:bus_clerk', uniform: 'bus_clerk', labelZh: '售票员制服', labelEn: 'Clerk Uniform', source: 'npc-uniform' },
      workZonePermissions: ['counter', 'staff_area'],
      stepProgress: { done: 0, total: 2, completedStepIds: [] },
    });
    // 2026-12-15 10:00 Asia/Shanghai：上午班（shared/bus_company/bus.ts busClerkShiftKey(dateKey, minuteOfDay) 同一条规则）
    expect(issued.role!.shiftKey).toBe('2026-12-14#am');
    await busHost.confirmArrival('clerk-1');
    await busHost.markReady('clerk-1');
    const ready = projectService(busHost).workOrders[0]!;
    expect(ready.role).toMatchObject({ status: 'ready', stepProgress: { done: 0, total: 2, completedStepIds: [] } });
  });
});
