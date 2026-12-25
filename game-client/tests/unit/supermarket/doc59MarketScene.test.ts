import { registerSceneVenue } from '../../../src/core/service/fourVenuesAdapter';
/**
 * 59 号 M5 超市场景接入（Lane F part 1）：core/service/venues/supermarket.ts 的生产场所适配器 + 打工会话，
 * 跑在真实的四域目录与真实的 SceneServiceHost / 内核上，只有经济提交是假的（记录发出的命令、按脚本失败）。
 *
 * - 采购帮手 / 收银员 / 补货理货员各自签发 → 到位 → 就绪 → 交回：走的是场景原来那两条权威命令（issue_market_work_task /
 *   complete_market_work，payload 不变），队列策略按 §4.2（single_customer / none）；
 * - 没有顾客的补货工单不占队列位；
 * - 进店答复里 activeTasks 恢复：同一页面会话里接过的把顾客 / 进度补回，票、截止时刻、可见时钟接着走；刷新后恢复的没有内容；
 * - 打烊 / 被接管按逆序释放（动作锁 → 工位 → 顾客）；
 * - payCompletedWork 的未知结果分支：网关标 retryable / offline 的结果保留工单与句柄、同一 commandId 重试、不本地发薪；
 *   让真实网关接收不同 API 错误，验证返回分类及工单处理；
 * - 签发结果未知：同一张（同 commandId、同目标）重试；
 * - 工单顾客的参与者申请与 worldNpcs 的真实租约机制对接。
 * 全部时间注入，不等真实时间。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { EconomyCommandPayload } from '../../../../shared/protocol';
import type { Game } from '../../../src/game';
import { ApiError, NetworkError } from '../../../src/auth/api';
import { Rng } from '../../../src/core/rng';
import { anchorPoint } from '../../../src/core/scene/navigation/worldAnchors';
import { RESIDENT_SCHEDULES } from '../../../src/core/scene/actor/npcSchedules';
import { FOUR_CORE_VENUE_DEFINITIONS } from '../../../src/core/service/fourVenuesAdapter';
import { ServiceRegistry } from '../../../src/core/service/serviceRuntime';
import { returnStock } from '../../../src/core/interaction/stockTransfer';
import { MARKET_SHELF_CAPACITY } from '../../../src/core/scene/supermarket/marketNpcWork';
import { isUnknownCommandResult } from '../../../src/core/service/contracts';
import {
  MARKET_CUSTOMER_STOPS,
  MARKET_WORK_TERMINAL_REJECT_CODES,
  clearCancelledMarketWorkTaskIds,
  createMarketWorkSession,
  createSupermarketSettlementAdapter,
  forgetMarketWorkTask,
  isTerminalMarketWorkRejection,
  marketCustomerParticipantRequest,
  recallMarketWorkTask,
  type MarketEconomyOutcome,
  type MarketEconomySubmit,
  type MarketWorkNotice,
  type MarketWorkSession,
  type MarketWorkTask,
  type SupermarketSettlementAdapter,
} from '../../../src/core/service/venues/supermarket';
import { SceneScope } from '../../../src/ui/scope';
import { EconomyGateway } from '../../../src/storage/economyGateway';
import { createSceneServiceHost, type SceneServiceHost } from '../../../src/ui/scene/service/serviceRuntime';
import {
  DEFAULT_LEASE_OWNERS,
  WorldNpcService,
  registerLeaseOwner,
  resetLeaseOwners,
  type ParticipantResult,
} from '../../../src/ui/scene/actor/worldNpcs';

/** 小镇当地 2026-12-14（Asia/Shanghai）10:00 的 UTC 毫秒——超市营业中（08:00–21:00） */
const OPEN_AT = Date.UTC(2026, 11, 14, 2, 0, 0);

class FakeVisibilityDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible';
  hidden = false;
}

type MarketCommand = Extract<EconomyCommandPayload, { kind: 'issue_market_work_task' }> | Extract<EconomyCommandPayload, { kind: 'complete_market_work' }>;

interface SentCommand<C extends MarketCommand = MarketCommand> {
  readonly command: C;
  readonly commandId: string;
  readonly operationId: string | null | undefined;
}

type IssueCommand = Extract<EconomyCommandPayload, { kind: 'issue_market_work_task' }>;
type CompleteCommand = Extract<EconomyCommandPayload, { kind: 'complete_market_work' }>;
type ScriptedOutcome = (command: MarketCommand, commandId: string) => MarketEconomyOutcome | Promise<MarketEconomyOutcome> | undefined;

/** 脚本化的经济提交：记录每条命令；第 n 次提交（按 queue）可以按脚本失败或成功 */
class ScriptedEconomy {
  readonly sent: SentCommand[] = [];
  private nextTaskId = 1;
  /** 接下来这次提交的结局脚本：返回 undefined = 成功；否则是失败结果 */
  private readonly script: ScriptedOutcome[] = [];
  creditedAmount = 14;

  queue(outcome: ScriptedOutcome): void {
    this.script.push(outcome);
  }

  readonly submit: MarketEconomySubmit = async (command, opts) => {
    this.sent.push({ command, commandId: opts.commandId, operationId: opts.operationId });
    const scripted = this.script.shift();
    const outcome = scripted?.(command, opts.commandId);
    if (outcome !== undefined) return outcome;
    if (command.kind === 'issue_market_work_task') return { ok: true, detail: { taskId: `mwt_${this.nextTaskId++}` } };
    return { ok: true, detail: { taskId: command.taskId, creditedAmount: this.creditedAmount }, serverRevision: 7 };
  };

  issues(): SentCommand<IssueCommand>[] {
    return this.sent.filter((s): s is SentCommand<IssueCommand> => s.command.kind === 'issue_market_work_task');
  }

  completes(): SentCommand<CompleteCommand>[] {
    return this.sent.filter((s): s is SentCommand<CompleteCommand> => s.command.kind === 'complete_market_work');
  }
}

/** 与 economyGateway 的失败同形（commandId 就是这次提交的命令号） */
const gatewayFailure =
  (code: string, retryable: boolean, offline = false) =>
  (_command: MarketCommand, commandId: string): MarketEconomyOutcome => ({
    ok: false,
    commandId,
    code,
    retryable,
    offline,
    messageEn: `${code} (en)`,
    messageZh: `${code} 提示`,
  });

const failureFor = (code: string, retryable: boolean, offline = false) => ({
  ok: false as const,
  commandId: 'cmd_x',
  code,
  retryable,
  offline,
  messageEn: `${code} (en)`,
  messageZh: `${code} 提示`,
});

function rejectThroughGateway(error: Error, mode?: 'offline' | 'busy') {
  return async (command: MarketCommand, commandId: string) => {
    const gateway = new EconomyGateway();
    const game = {
      hasProfile: true,
      sessionGeneration: 1,
      repo: {},
      s: { profile: { characterId: 'c1' } },
      account: {
        ready: true,
        canSync: mode !== 'offline',
        user: { id: 'account-1' },
        api: { postEconomyCommand: async () => { throw error; } },
        checkSession: async () => {},
      },
      play: {
        current: true,
        online: mode !== 'offline',
        version: 1,
        pump: { frozen: false },
        transaction: <T>(_id: string, execute: () => Promise<T>) => execute(),
      },
    } as unknown as Game;
    const pending = mode === 'busy' ? gateway.submit(game, command, { commandId: 'other-command' }) : undefined;
    const result = await gateway.submit(game, command, { commandId });
    await pending;
    if (result.ok) throw new Error('Expected the economy gateway to reject the command');
    return result;
  };
}

interface Harness {
  readonly economy: ScriptedEconomy;
  readonly adapter: SupermarketSettlementAdapter;
  readonly host: SceneServiceHost;
  readonly session: MarketWorkSession;
  readonly releases: string[];
  readonly notices: MarketWorkNotice[];
  readonly customers: MarketWorkTask[];
  readonly stationCarried: ReadonlyMap<string, number>[];
  readonly scope: SceneScope;
}

const scopes: SceneScope[] = [];
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.dispose();
  resetLeaseOwners();
  clearCancelledMarketWorkTaskIds();
});

function harness(opts: { economy?: ScriptedEconomy; characterId?: string; levelOf?: (dimension: 'math_checkout' | 'math_restock') => 1 | 2 | 3; shelfStocks?: () => Readonly<Record<string, number>> } = {}): Harness {
  const economy = opts.economy ?? new ScriptedEconomy();
  const adapter = createSupermarketSettlementAdapter({ submit: economy.submit, nowMs: () => OPEN_AT + 60_000 });
  const registry = new ServiceRegistry('production');
  registerSceneVenue(registry, 'supermarket', adapter);
  const scope = new SceneScope();
  scopes.push(scope);
  const host = createSceneServiceHost({
    venueId: 'supermarket',
    scope,
    registry,
    actorId: opts.characterId ?? 'c1',
    initialServerMs: OPEN_AT,
    domainEventBus: { publish: () => true },
    documentTarget: new FakeVisibilityDocument(),
  });
  const releases: string[] = [];
  const notices: MarketWorkNotice[] = [];
  const customers: MarketWorkTask[] = [];
  const stationCarried: ReadonlyMap<string, number>[] = [];
  const session = createMarketWorkSession({
    host,
    adapter,
    characterId: opts.characterId ?? 'c1',
    rng: new Rng('doc59-market'),
    levelOf: opts.levelOf ?? (() => 1),
    shelfStocks: opts.shelfStocks ?? (() => ({ apple: 2, milk: 3 })),
    hooks: {
      customerEnter: (task) => customers.push(task),
      customerLeave: () => releases.push('customer'),
      stationRelease: (_taskId, carried) => {
        stationCarried.push(carried);
        releases.push('station');
      },
      actionLockRelease: () => releases.push('lock'),
      notify: (notice) => notices.push(notice),
    },
  });
  return { economy, adapter, host, session, releases, notices, customers, stationCarried, scope };
}

/** 采购帮手 / 收银员：顾客到位 */
const arrive = (h: Harness): void => h.session.confirmArrival();

/** 采购帮手把货单上的货全部拿齐 */
const pickAll = (h: Harness): void => {
  const task = h.session.task!;
  for (const line of task.order!.items) h.session.pick(line.item.id, line.qty);
};

/** 补货员把清单上每条货从仓库拿齐、全部上架 */
const restockAll = (h: Harness): void => {
  const task = h.session.task!;
  for (const line of task.restock!.lines) {
    h.session.addCarried(line.skuId, line.neededQty);
    h.session.placeCarried(line.skuId);
  }
};

describe('59 超市场景接入：三个岗位在运行层上签发 → 到位 → 就绪 → 交回', () => {
  it('登记超市场所：真实目录里的四个业务与结算适配器；重复登记拒绝；目录审计照跑', () => {
    const economy = new ScriptedEconomy();
    const adapter = createSupermarketSettlementAdapter({ submit: economy.submit });
    const registry = new ServiceRegistry('production');
    registerSceneVenue(registry, 'supermarket', adapter);
    expect(registry.getVenue('supermarket')).toBe(FOUR_CORE_VENUE_DEFINITIONS.supermarket);
    expect(registry.getVenue('supermarket')!.queuePolicy).toBe('single_customer');
    expect([...registry.getVenue('supermarket')!.serviceIds].sort()).toEqual(['cashier', 'checkout_purchase', 'shopping_assistant', 'stock_clerk']);
    expect(registry.getService('stock_clerk')!.queuePolicyId).toBe('none');
    expect(registry.getService('cashier')!.queuePolicyId).toBe('single_customer');
    expect(registry.getService('shopping_assistant')!.queuePolicyId).toBe('single_customer');
    expect(registry.getSettlementAdapter('supermarket')).toBe(adapter);
    expect(() => registerSceneVenue(registry, 'supermarket', adapter)).toThrow(/already registered/);
  });

  it('采购帮手：签发发 issue_market_work_task（目标 = 货单），single_customer 票随工单；未到位不服务、未拿齐不交回；交回发 complete_market_work，工资只认回执；释放逆序', async () => {
    const h = harness();
    expect(h.session.task).toBeNull();
    const task = await h.session.start('shopping_assistant');
    expect(task).not.toBeNull();
    if (!task?.order) return;
    // 签发：就是场景原来那条命令，payload 不变；commandId 稳定（由工单号派生，服务端要的格式）
    expect(h.economy.issues()).toEqual([
      {
        commandId: `issue_${task.taskId}`,
        operationId: null,
        command: { kind: 'issue_market_work_task', shiftId: task.shiftId, jobKind: 'shopping_assistant', difficultyTier: 1, targets: task.order.items.map((x) => ({ sku: x.item.id, qty: x.qty })) },
      },
    ]);
    expect(h.economy.issues()[0]!.commandId).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
    expect(task.serverTaskId).toBe('mwt_1');
    expect(h.adapter.serverTaskIdOf(task.taskId)).toBe('mwt_1');
    // 内核记录：岗位、顾客（货单上那位实名居民）、single_customer 票（单顾客没有叫号延迟：柜台空着，签发即叫号）
    const record = h.host.getWorkOrder(task.taskId)!;
    expect(record).toMatchObject({ authoritativeStage: 'issued', roleId: 'shopping_assistant', customerId: task.order.npcId, stationId: 'checkout_counter', anchorId: 'cart_rack', bundle: { acquiredOrder: ['participantLease', 'queueSlot', 'stationOccupancy', 'actionLock'] } });
    const ticket = h.host.queueManager.getTicket('supermarket', record.queueTicketId!)!;
    expect(ticket).toMatchObject({ policy: 'single_customer', status: 'called', actorRef: task.order.npcId, taskId: task.taskId, stationRef: 'checkout_counter' });
    expect(h.notices.map((n) => n.type)).toEqual(['issued']);
    expect(h.customers).toEqual([task]);
    expect(recallMarketWorkTask('c1')).toBe(task);

    // 未到位不服务：顾客还没走到排队位，拿齐了也不就绪、不能交回。
    const firstPick = task.order.items[0];
    expect(h.session.remainingPick(firstPick.item.id)).toBe(firstPick.qty);
    expect(h.session.pick(firstPick.item.id, firstPick.qty + 1)).toBe(false);
    expect(h.session.pick(firstPick.item.id, -1)).toBe(false);
    expect(h.session.pick('unlisted-sku', 1)).toBe(false);
    expect(h.session.pick(firstPick.item.id, 1, 'prior-work-task')).toBe(false);
    expect(task.picked.size).toBe(0);
    pickAll(h);
    expect(h.session.remainingPick(firstPick.item.id)).toBe(0);
    expect(h.session.pick(firstPick.item.id, 1)).toBe(false);
    expect(h.session.isComplete()).toBe(true);
    expect(h.session.stage()).toBe('issued');
    expect(h.session.progress()).toEqual({ done: task.order.items.reduce((s, x) => s + x.qty, 0), total: task.order.items.reduce((s, x) => s + x.qty, 0) });
    const early = await h.session.settle();
    expect(early).toMatchObject({ ok: false, failure: { kind: 'local', code: 'SETTLE_REFUSED' } });
    expect(h.economy.completes()).toEqual([]);

    // 到位（顾客真的走到排队位）：issued → active；之前拿齐的货这时就绪
    arrive(h);
    expect(h.session.stage()).toBe('ready');
    expect(h.host.queueManager.getTicket('supermarket', record.queueTicketId!)!.status).toBe('serving');
    expect(h.releases).toEqual([]);

    // 交回：complete_market_work，服务端工单号 / 工种 / 已完成目标 / 业务编号 = 工单号，commandId 由工单号派生
    const result = await h.session.settle();
    expect(result.ok).toBe(true);
    expect(h.economy.completes()).toEqual([
      {
        commandId: `complete_${task.taskId}`,
        operationId: 'mwt_1',
        command: { kind: 'complete_market_work', taskId: 'mwt_1', jobKind: 'shopping_assistant', completedTargets: task.order.items.map((x) => ({ sku: x.item.id, qty: x.qty })), independent: true, hintsUsed: 0 },
      },
    ]);
    expect(result.ok && result.receipt).toMatchObject({ taskId: task.taskId, authoritative: true, stage: 'settled', rewardCoins: 14, serverRevision: 7 });
    // 结算后：工单从内核与记忆里清掉，票办结；释放按逆序：动作锁 → 工位 → 顾客（队列位没有场景动作）
    expect(h.session.task).toBeNull();
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.host.queueManager.getTicket('supermarket', record.queueTicketId!)!.status).toBe('completed');
    expect(h.host.resources.listOpenBundles()).toEqual([]);
    expect(h.releases).toEqual(['lock', 'station', 'customer']);
    // 通知：签发 → （未到位那次被内核守卫挡下的交回）→ 结算
    expect(h.notices.map((n) => n.type)).toEqual(['issued', 'settleFailed', 'settled']);
    expect(h.notices[1]).toMatchObject({ type: 'settleFailed', failure: { kind: 'local', code: 'SETTLE_REFUSED' } });
    const settled = h.notices[2]!;
    expect(settled.type === 'settled' && settled.rewardCoins).toBe(14);
    expect(h.adapter.serverTaskIdOf(task.taskId)).toBeNull();
    expect(recallMarketWorkTask('c1')).toBeNull();
    // 交回只发一次 complete：同一条命令重放由服务端按 commandId 幂等（这里没有第二条）
    expect(h.economy.completes()).toHaveLength(1);
  });

  it('采购帮手：重听订单算用了一次提示，交回时如实带上（用过提示就没有独立完成的加奖）；手上没有工单时不记', async () => {
    const h = harness();
    h.session.noteHint();
    expect(h.session.hintsUsed()).toBe(0);
    const task = await h.session.start('shopping_assistant');
    if (!task?.order) return;
    pickAll(h);
    arrive(h);
    h.session.noteHint();
    h.session.noteHint();
    expect((await h.session.settle()).ok).toBe(true);
    expect(h.economy.completes()).toHaveLength(1);
    expect(h.economy.completes()[0]?.command).toMatchObject({
      kind: 'complete_market_work',
      independent: false,
      hintsUsed: 2,
    });
  });

  it('收银员：收银台的自定义提交就是运行层的 settle——independent / hintsUsed 随 payload，commandId 由收银台给、重试复用同一个', async () => {
    const h = harness();
    const task = await h.session.start('cashier');
    expect(task?.order).not.toBeNull();
    expect(h.host.getWorkOrder(task!.taskId)).toMatchObject({ roleId: 'cashier', customerId: task!.order!.npcId, stationId: 'checkout_counter' });
    expect(h.host.queueManager.getTicket('supermarket', h.host.getWorkOrder(task!.taskId)!.queueTicketId!)).toMatchObject({ policy: 'single_customer', status: 'called' });
    // 顾客还没到：交回被内核守卫挡住（未到达不服务），什么都没发
    const tooEarly = await h.session.settle({ commandId: 'cmd_counter_1', quiet: true });
    expect(tooEarly).toMatchObject({ ok: false, failure: { kind: 'local', code: 'SETTLE_REFUSED' } });
    expect(h.notices.map((n) => n.type)).toEqual(['issued']);
    arrive(h);
    h.session.markReady();
    expect(h.session.stage()).toBe('ready');
    const result = await h.session.settle({ commandId: 'cmd_counter_1', independent: false, hintsUsed: 2, quiet: true });
    expect(result.ok).toBe(true);
    expect(h.economy.completes()).toEqual([
      {
        commandId: 'cmd_counter_1',
        operationId: 'mwt_1',
        command: { kind: 'complete_market_work', taskId: 'mwt_1', jobKind: 'cashier', completedTargets: task!.order!.items.map((x) => ({ sku: x.item.id, qty: x.qty })), independent: false, hintsUsed: 2 },
      },
    ]);
    expect(h.releases).toEqual(['lock', 'station', 'customer']);
  });

  it('补货理货员：没有顾客、不排票、不占队列位；第一次从仓库架取货即到位；补齐就绪；交回按清单核对', async () => {
    const h = harness();
    const task = await h.session.start('stock_clerk');
    expect(task?.restock).not.toBeNull();
    expect(h.customers).toEqual([]);
    expect(h.economy.issues()[0]!.command).toMatchObject({ kind: 'issue_market_work_task', jobKind: 'stock_clerk', targets: task!.restock!.lines.map((l) => ({ sku: l.skuId, qty: l.neededQty })) });
    const record = h.host.getWorkOrder(task!.taskId)!;
    // none 策略：内核不发票、不占队列位，也没有顾客租约；只有工位（仓库架）与动作锁
    expect(record.queueTicketId).toBeUndefined();
    expect(record.customerId).toBeUndefined();
    // 接单那一步（走位）的工位是收银台（目录里三个岗位相同），补货真正做事的工位是仓库架
    expect(record).toMatchObject({ stationId: 'warehouse_rack', anchorId: 'checkout_counter' });
    expect(record.bundle.acquiredOrder).toEqual(['stationOccupancy', 'actionLock']);
    expect(record.bundle.queueSlot).toBeUndefined();
    expect(record.bundle.participantLease).toBeUndefined();
    expect(h.host.queueManager.listTickets('supermarket')).toEqual([]);
    expect(h.host.queueManager.occupancy('supermarket')).toEqual({});

    restockAll(h);
    // 还没「到位」（第一次取货时场景会调 confirmArrival）：补齐了也不能交回
    expect(h.session.isComplete()).toBe(true);
    expect(h.session.stage()).toBe('issued');
    h.session.confirmArrival();
    expect(h.session.stage()).toBe('ready');
    const result = await h.session.settle();
    expect(result.ok).toBe(true);
    expect(h.economy.completes()[0]!.command).toMatchObject({ kind: 'complete_market_work', taskId: 'mwt_1', jobKind: 'stock_clerk', completedTargets: task!.targets });
    // 没有顾客：释放只有动作锁 → 工位
    expect(h.releases).toEqual(['lock', 'station']);
  });

  it('换岗：先按逆序放掉手上的工单（不向服务端发取消——超市没有那条命令），再签发新的；同一位顾客连续两单也只借一次人', async () => {
    const h = harness();
    const first = await h.session.start('shopping_assistant');
    arrive(h);
    const second = await h.session.start('cashier');
    expect(second?.taskId).not.toBe(first?.taskId);
    expect(h.economy.sent.map((s) => s.command.kind)).toEqual(['issue_market_work_task', 'issue_market_work_task']);
    // 第一单被放掉：动作锁 → 工位 → 顾客
    expect(h.releases).toEqual(['lock', 'station', 'customer']);
    expect(h.notices.map((n) => n.type)).toEqual(['issued', 'ended', 'issued']);
    expect(h.host.listWorkOrders().map((r) => r.taskId)).toEqual([second!.taskId]);
    expect(h.session.task).toBe(second);
    expect(recallMarketWorkTask('c1')).toBe(second);
  });
});

describe('66 号补货上架 placeCarried：只按此刻真实货架缺口交付，放不下的留手里', () => {
  it('满架恢复：接单后货架被补满，placeCarried 不再把整批算完成；手里的货取消时由 stationRelease 整批退回，不发工资', async () => {
    const shelfStocks: Record<string, number> = { milk: 7 };
    const h = harness({ shelfStocks: () => shelfStocks });
    const task = (await h.session.start('stock_clerk'))!;
    expect(task.restock!.lines).toMatchObject([{ skuId: 'milk', currentShelf: 7, targetShelf: 10, neededQty: 3 }]);
    h.session.addCarried('milk', 3);
    h.session.confirmArrival();
    expect(h.session.stage()).toBe('active');

    // 恢复入场 / 别人补货把货架补到满架：此刻没有缺口，一件都放不下
    shelfStocks.milk = MARKET_SHELF_CAPACITY;
    expect(h.session.placeCarried('milk')).toBe(0);
    expect(task.delivered.get('milk') ?? 0).toBe(0);
    expect(h.session.carriedOf('milk')).toBe(3);
    expect(h.session.isComplete()).toBe(false);
    expect(h.session.stage()).toBe('active');
    expect(h.economy.completes()).toEqual([]);
    expect(h.notices.some((n) => n.type === 'settled')).toBe(false);

    await h.session.cancel('cancelled');
    expect(h.releases).toEqual(['lock', 'station']);
    expect(h.stationCarried).toEqual([new Map([['milk', 3]])]);
    expect(h.economy.completes()).toEqual([]);
    expect(h.notices.some((n) => n.type === 'settled')).toBe(false);
  });

  it('部分缺口与二次点击：只交付放得下的件数，其余留手里；货架满了二次点击不重复计数，取消把余货交回', async () => {
    const shelfStocks: Record<string, number> = { milk: 7 };
    const warehouseStocks: Record<string, number> = { milk: 0 };
    const h = harness({ shelfStocks: () => shelfStocks });
    const task = (await h.session.start('stock_clerk'))!;
    h.session.addCarried('milk', 3);
    h.session.confirmArrival();
    expect(h.session.stage()).toBe('active');

    // 别人已填了一部分缺口：货架 8，只剩 2 件位置
    shelfStocks.milk = 8;
    const placed = h.session.placeCarried('milk');
    expect(placed).toBe(2);
    expect(task.delivered.get('milk')).toBe(2);
    expect(h.session.carriedOf('milk')).toBe(1);
    expect(h.session.progress()).toEqual({ done: 2, total: 3 });
    expect(h.session.isComplete()).toBe(false);
    expect(h.session.stage()).toBe('active');
    // 场景在同一同步栈 returnStock(placed) 上架：正好放上 2 件到 10，不溢出回仓
    expect(returnStock(shelfStocks, warehouseStocks, 'milk', placed, MARKET_SHELF_CAPACITY)).toBe(2);
    expect(shelfStocks).toEqual({ milk: 10 });
    expect(warehouseStocks).toEqual({ milk: 0 });

    // 二次点击：货架已满，不再放行、不重复计 delivered、手里那 1 件原样留着
    expect(h.session.placeCarried('milk')).toBe(0);
    expect(task.delivered.get('milk')).toBe(2);
    expect(h.session.carriedOf('milk')).toBe(1);
    expect(h.session.isComplete()).toBe(false);
    expect(h.session.stage()).toBe('active');
    expect(h.economy.completes()).toEqual([]);

    await h.session.cancel('cancelled');
    expect(h.releases).toEqual(['lock', 'station']);
    expect(h.stationCarried).toEqual([new Map([['milk', 1]])]);
    expect(h.economy.completes()).toEqual([]);
    expect(h.notices.some((n) => n.type === 'settled')).toBe(false);
  });

  it('合法完成：缺口足够时按工单行剩余量与持有量交付，补齐就绪交回领工资；多带的货留手里随释放退回', async () => {
    const shelfStocks: Record<string, number> = { milk: 7 };
    const warehouseStocks: Record<string, number> = { milk: 0 };
    const h = harness({ shelfStocks: () => shelfStocks });
    const task = (await h.session.start('stock_clerk'))!;
    expect(task.restock!.lines).toMatchObject([{ skuId: 'milk', neededQty: 3 }]);
    // 手里拿了 5 件，工单该行只差 3 件
    h.session.addCarried('milk', 5);
    h.session.confirmArrival();
    expect(h.session.stage()).toBe('active');

    const placed = h.session.placeCarried('milk');
    expect(placed).toBe(3);
    expect(task.delivered.get('milk')).toBe(3);
    expect(h.session.carriedOf('milk')).toBe(2);
    expect(returnStock(shelfStocks, warehouseStocks, 'milk', placed, MARKET_SHELF_CAPACITY)).toBe(3);
    expect(shelfStocks).toEqual({ milk: 10 });
    expect(warehouseStocks).toEqual({ milk: 0 });
    expect(h.session.isComplete()).toBe(true);
    expect(h.session.stage()).toBe('ready');

    // 就绪后再点：行剩余为 0，不再交付
    expect(h.session.placeCarried('milk')).toBe(0);
    expect(task.delivered.get('milk')).toBe(3);
    expect(h.session.carriedOf('milk')).toBe(2);

    const res = await h.session.settle();
    expect(res.ok).toBe(true);
    expect(h.economy.completes()).toEqual([
      expect.objectContaining({
        commandId: `complete_${task.taskId}`,
        command: expect.objectContaining({ kind: 'complete_market_work', taskId: 'mwt_1', jobKind: 'stock_clerk', completedTargets: [{ sku: 'milk', qty: 3 }] }),
      }),
    ]);
    expect(h.notices.at(-1)).toMatchObject({ type: 'settled', rewardCoins: 14 });
    // 多带的 2 件在工位释放时交回场景（stationRelease），不丢货、不算进已上架
    expect(h.stationCarried).toEqual([new Map([['milk', 2]])]);
    expect(h.releases).toEqual(['lock', 'station']);
  });

  it('过期的 / 非补货工单不交付：手里的货原样留着，由取消释放交回', async () => {
    forgetMarketWorkTask('c1');
    const h = harness({ shelfStocks: () => ({ milk: 7 }) });
    const expiresAtMs = OPEN_AT + 5_000;
    h.host.rehydrateFromVisit(h.session.enrichVisit({
      serverTimeMs: OPEN_AT,
      activeTasks: [{
        taskId: 'mwt_exp_restock', venueId: 'supermarket', serviceId: 'stock_clerk',
        stage: 'active', source: 'market_work_tasks', rawStatus: 'active', roleId: 'stock_clerk',
        issuedAtMs: OPEN_AT, expiresAtMs, targets: [{ sku: 'milk', qty: 3 }], difficultyTier: 2,
      }],
    }));
    const stock = h.session.task!;
    expect(stock.job).toBe('stock_clerk');
    h.session.addCarried('milk', 3);
    h.host.serverClock.advanceWallMs(5_000);
    expect(h.session.placeCarried('milk')).toBe(0);
    expect(stock.delivered.size).toBe(0);
    expect(h.session.carriedOf('milk')).toBe(3);
    expect(h.session.isComplete()).toBe(false);
    await h.session.cancel('cancelled');
    expect(h.stationCarried).toEqual([new Map([['milk', 3]])]);

    // 非补货工单（采购帮手）即使 carried 里有货也不能算补货上架
    const shopper = (await h.session.start('shopping_assistant'))!;
    h.session.addCarried('apple', 1);
    expect(h.session.placeCarried('apple')).toBe(0);
    expect(shopper.delivered.size).toBe(0);
    expect(h.session.carriedOf('apple')).toBe(1);
    expect(h.economy.completes()).toEqual([]);
    await h.session.cancel('cancelled');
  });
});

describe('59 超市场景接入：进店恢复（补充 1）', () => {
  it('同一页面会话里接过的工单：enrichVisit 把顾客补回并按 issued 交给宿主；宿主恢复票（waiting → called）、截止时刻，可见时钟接着走；到位后拿齐即就绪，交回核对的是原来那份货单', async () => {
    const first = harness();
    const task = await first.session.start('shopping_assistant');
    arrive(first);
    // 拿了一部分就离开超市（切图：scope 销毁 → 宿主离场回滚，服务端任务保留）
    first.session.pick(task!.order!.items[0]!.item.id, 1);
    first.scope.dispose();
    expect(first.releases).toEqual(['lock', 'station', 'customer']);
    expect(recallMarketWorkTask('c1')).toBe(task);

    // 重新进店：新的场景 = 新的宿主 / 适配器 / 会话；记忆还在
    const second = harness();
    expect(second.session.task).toBeNull();
    const visit = second.session.enrichVisit({
      serverTimeMs: OPEN_AT + 90_000,
      activeTasks: [
        { taskId: 'op_shop_1', venueId: 'supermarket', serviceId: 'shopping', stage: 'active', source: 'shop_operations', rawStatus: 'started', issuedAtMs: OPEN_AT },
        { taskId: 'mwt_1', venueId: 'supermarket', serviceId: 'shopping_assistant', stage: 'active', source: 'market_work_tasks', rawStatus: 'active', roleId: 'shopping_assistant', issuedAtMs: OPEN_AT, expiresAtMs: OPEN_AT + 2 * 3600_000 },
        { taskId: 'mwt_older', venueId: 'supermarket', serviceId: 'cashier', stage: 'active', source: 'market_work_tasks', rawStatus: 'active', roleId: 'cashier', issuedAtMs: OPEN_AT - 60_000, expiresAtMs: OPEN_AT + 3600_000 },
      ],
    });
    // 本店只接最新的一张打工任务（之前本地放掉的那张等服务端到点过期）；顾客从记忆里补回；到位之前按 issued 交给宿主
    expect(visit.activeTasks).toEqual([
      expect.objectContaining({ taskId: 'op_shop_1' }),
      { taskId: 'mwt_1', venueId: 'supermarket', serviceId: 'shopping_assistant', stage: 'issued', source: 'market_work_tasks', rawStatus: 'active', roleId: 'shopping_assistant', issuedAtMs: OPEN_AT, expiresAtMs: OPEN_AT + 2 * 3600_000, customerId: task!.order!.npcId },
    ]);
    second.host.tick(300, 300);
    const result = second.host.rehydrateFromVisit(visit);
    expect(result.clock).toEqual({ accepted: true, serverNowMs: OPEN_AT + 90_000 });
    // 顾客那笔购物（shop_operations.shopping）不是登记过的业务：宿主只记在结果里，不恢复（购物车的恢复走原来的 onOperation）
    expect(result.tasks.map((t) => t.ok)).toEqual([false, true]);
    const restored = second.host.getWorkOrder('mwt_1')!;
    expect(restored).toMatchObject({ rehydrated: true, authoritativeStage: 'issued', roleId: 'shopping_assistant', customerId: task!.order!.npcId, expiresAtServerMs: OPEN_AT + 2 * 3600_000, stationId: 'checkout_counter' });
    // 水合出来的票按 taskId 挂在工单上（内核记录上没有 queueTicketId，宿主按 taskId 找）
    const ticket = second.host.queueManager.listTickets('supermarket').find((t) => t.taskId === 'mwt_1')!;
    // 单顾客策略没有叫号延迟：票排进去就被叫（柜台空着），等顾客真实到位才 serving
    expect(ticket).toMatchObject({ policy: 'single_customer', status: 'called', actorRef: task!.order!.npcId, taskId: 'mwt_1', ticketNumber: 1 });
    // 可见时钟接着走（恢复前已经走了 300ms）：倒计时 / 叫号计时都约在它上面
    second.host.tick(250, 550);
    expect(second.host.visibleClock.elapsedMs()).toBe(550);
    expect(second.host.serverClock.nowMs()).toBe(OPEN_AT + 90_000 + 250);
    // 会话接回：同一份货单 / 进度，内核工单号换成服务端工单号；顾客重新申请进场
    const adopted = second.session.task!;
    expect(adopted.taskId).toBe('mwt_1');
    expect(adopted.serverTaskId).toBe('mwt_1');
    expect(adopted.order).toBe(task!.order);
    expect(adopted.picked.get(task!.order!.items[0]!.item.id)).toBe(1);
    expect(adopted.expiresAtMs).toBe(OPEN_AT + 2 * 3600_000);
    expect(second.customers).toEqual([adopted]);
    expect(second.notices.map((n) => n.type)).toEqual(['adopted']);
    expect(recallMarketWorkTask('c1')).toBe(adopted);

    // 顾客到位 → active；剩下的货拿齐 → ready；交回核对的是原来那份货单与服务端工单号
    arrive(second);
    expect(second.session.stage()).toBe('active');
    for (const line of adopted.order!.items) second.session.pick(line.item.id, line.qty - (adopted.picked.get(line.item.id) ?? 0));
    expect(second.session.stage()).toBe('ready');
    const settled = await second.session.settle();
    expect(settled.ok).toBe(true);
    expect(second.economy.issues()).toEqual([]);
    expect(second.economy.completes()[0]!.command).toMatchObject({ kind: 'complete_market_work', taskId: 'mwt_1', jobKind: 'shopping_assistant', completedTargets: task!.targets });
  });

  it('刷新页面后恢复：投影只说明工单存在 / 岗位 / 截止时刻，货单内容已不在——按 active 恢复、没有票也没有顾客，只能放弃（不能交回）；过期的按服务端时钟被宿主跳过', async () => {
    forgetMarketWorkTask('c1');
    const h = harness();
    const visit = h.session.enrichVisit({
      serverTimeMs: OPEN_AT + 90_000,
      activeTasks: [{ taskId: 'mwt_9', venueId: 'supermarket', serviceId: 'stock_clerk', stage: 'active', source: 'market_work_tasks', rawStatus: 'active', roleId: 'stock_clerk', issuedAtMs: OPEN_AT, expiresAtMs: OPEN_AT + 2 * 3600_000 }],
    });
    expect(visit.activeTasks![0]).not.toHaveProperty('customerId');
    expect(visit.activeTasks![0]!.stage).toBe('active');
    h.host.rehydrateFromVisit(visit);
    const task = h.session.task!;
    expect(task).toMatchObject({ taskId: 'mwt_9', job: 'stock_clerk', contentLost: true, difficulty: null, targets: [], serverTaskId: 'mwt_9', expiresAtMs: OPEN_AT + 2 * 3600_000 });
    expect(h.host.getWorkOrder('mwt_9')).toMatchObject({ rehydrated: true, authoritativeStage: 'active', stationId: 'warehouse_rack' });
    expect(h.host.queueManager.listTickets('supermarket')).toEqual([]);
    expect(h.customers).toEqual([]);
    expect(h.notices).toEqual([{ type: 'adopted', task }]);
    // 没有内容：交回被挡住（不发命令），只能取消
    const res = await h.session.settle();
    expect(res).toMatchObject({ ok: false, failure: { kind: 'local', code: 'NO_CONTENT' } });
    expect(h.economy.sent).toEqual([]);
    await h.session.cancel('cancelled');
    expect(h.session.task).toBeNull();
    expect(h.releases).toEqual(['lock', 'station']);
    // 服务端时钟下已过期的：宿主跳过，会话不接
    const expired = h.host.rehydrateFromVisit({
      serverTimeMs: OPEN_AT + 3 * 3600_000,
      activeTasks: [{ taskId: 'mwt_old', venueId: 'supermarket', serviceId: 'cashier', stage: 'active', source: 'market_work_tasks', rawStatus: 'active', roleId: 'cashier', issuedAtMs: OPEN_AT, expiresAtMs: OPEN_AT + 2 * 3600_000 }],
    });
    expect(expired.tasks).toEqual([{ taskId: 'mwt_old', ok: false, reason: 'expired', message: expect.stringContaining('expired') }]);
    expect(h.session.task).toBeNull();
  });

  it('同号营业和打工投影只恢复一次，辞职后真实释放顾客，重复进店不会复活该单', async () => {
    forgetMarketWorkTask('c1');
    const h = harness();
    const op = {
      taskId: 'mwt_duplicate', venueId: 'supermarket', serviceId: 'shopping_assistant', roleId: 'shopping_assistant',
      source: 'shop_operations', stage: 'active', rawStatus: 'started', issuedAtMs: OPEN_AT,
    } as const;
    const work = {
      ...op, source: 'market_work_tasks', rawStatus: 'active', targets: [{ sku: 'milk', qty: 2 }], difficultyTier: 2,
      expiresAtMs: OPEN_AT + 2 * 3600_000,
    } as const;
    const visit = { serverTimeMs: OPEN_AT + 90_000, activeTasks: [op, work] };
    const enriched = h.session.enrichVisit(visit);
    expect(enriched.activeTasks).toHaveLength(1);
    expect(enriched.activeTasks![0]).toMatchObject({ source: 'market_work_tasks', stage: 'issued', customerId: expect.any(String) });
    h.host.rehydrateFromVisit(enriched);
    expect(h.releases).toEqual([]);
    expect(h.customers).toHaveLength(1);
    arrive(h);
    await h.session.cancel('cancelled');
    expect(h.releases).toEqual(['lock', 'station', 'customer']);
    expect(h.session.enrichVisit(visit).activeTasks).toEqual([]);
    expect(h.session.enrichVisit({ ...visit, activeTasks: [op] }).activeTasks).toEqual([]);
  });

  it('刷新页面后恢复：投影带工作目标与难度档（补充 1）——按它重建同一张货单（不是新随机的一张）；顾客重新走进店、票重新排；拿齐就绪后交回核对的就是投影里那几条', async () => {
    forgetMarketWorkTask('c1');
    const h = harness();
    const targets = [
      { sku: 'milk', qty: 2 },
      { sku: 'apple', qty: 1 },
    ];
    const visit = h.session.enrichVisit({
      serverTimeMs: OPEN_AT + 90_000,
      activeTasks: [
        {
          taskId: 'mwt_7',
          venueId: 'supermarket',
          serviceId: 'shopping_assistant',
          stage: 'active',
          source: 'market_work_tasks',
          rawStatus: 'active',
          roleId: 'shopping_assistant',
          issuedAtMs: OPEN_AT,
          expiresAtMs: OPEN_AT + 2 * 3600_000,
          targets,
          difficultyTier: 2,
        },
      ],
    });
    // 顾客要重新走进店：按 issued 交给宿主，顾客是重建时按名册挑的那位（服务端没记顾客）
    const enriched = visit.activeTasks![0]!;
    expect(enriched.stage).toBe('issued');
    expect(typeof enriched.customerId).toBe('string');
    h.host.rehydrateFromVisit(visit);
    const task = h.session.task!;
    expect(task).toMatchObject({ taskId: 'mwt_7', job: 'shopping_assistant', contentLost: false, difficulty: 2, serverTaskId: 'mwt_7', expiresAtMs: OPEN_AT + 2 * 3600_000 });
    // 货单条目就是投影里那几条（同商品、同数量），订单号 = 服务端工单号；请求句是权威句式（双语都有）
    expect(task.targets).toEqual(targets);
    expect(task.order!.orderId).toBe('mwt_7');
    expect(task.order!.items.map((x) => ({ sku: x.item.id, qty: x.qty }))).toEqual(targets);
    for (const line of task.order!.items) {
      expect(line.requestEn.length).toBeGreaterThan(0);
      expect(line.requestZh.length).toBeGreaterThan(0);
    }
    // 会话记忆里没有这位顾客：重建时挑了一位，她重新进场（customerEnter 通知）；票按 taskId 重新排（called）
    expect(h.customers).toEqual([task]);
    expect(h.notices.map((n) => n.type)).toEqual(['adopted']);
    const ticket = h.host.queueManager.listTickets('supermarket').find((t) => t.taskId === 'mwt_7')!;
    expect(ticket).toMatchObject({ policy: 'single_customer', status: 'called', actorRef: task.order!.npcId, taskId: 'mwt_7' });
    // 到位 → 拿齐 → 就绪 → 交回：complete_market_work 核对的就是投影里那几条，不重签发
    expect(h.session.stage()).toBe('issued');
    arrive(h);
    pickAll(h);
    expect(h.session.stage()).toBe('ready');
    const settled = await h.session.settle();
    expect(settled.ok).toBe(true);
    expect(h.economy.issues()).toEqual([]);
    expect(h.economy.completes()[0]!.command).toMatchObject({ kind: 'complete_market_work', taskId: 'mwt_7', jobKind: 'shopping_assistant', completedTargets: targets });
  });

  it('65 号拣货回调到达时钟边界后拒绝写入过期订单', () => {
    const h = harness();
    const expiresAtMs = OPEN_AT + 5_000;
    h.host.rehydrateFromVisit(h.session.enrichVisit({
      serverTimeMs: OPEN_AT,
      activeTasks: [{
        taskId: 'mwt_expiring_pick', venueId: 'supermarket', serviceId: 'shopping_assistant',
        stage: 'active', source: 'market_work_tasks', rawStatus: 'active', roleId: 'shopping_assistant',
        issuedAtMs: OPEN_AT, expiresAtMs, targets: [{ sku: 'apple', qty: 2 }], difficultyTier: 1,
      }],
    }));
    arrive(h);
    const taskId = h.session.task!.taskId;
    h.host.serverClock.advanceWallMs(4999);
    expect(h.session.remainingPick('apple', taskId)).toBe(2);
    h.host.serverClock.advanceWallMs(1);
    expect(h.session.stage()).toBe('active');
    expect(h.session.pick('apple', 1, taskId)).toBe(false);
    expect(h.session.task!.picked.size).toBe(0);
    expect(h.economy.completes()).toEqual([]);
  });

  it('刷新页面后恢复补货工单：清单按投影的目标重建（当前库存取此刻货架的），没有顾客不排票；补齐就绪交回；投影内容认不出仍按「没有内容」恢复', async () => {
    forgetMarketWorkTask('c1');
    const h = harness(); // 货架此刻：apple 2、milk 3（harness 的 shelfStocks）
    const targets = [{ sku: 'milk', qty: 3 }];
    const visit = h.session.enrichVisit({
      serverTimeMs: OPEN_AT + 90_000,
      activeTasks: [
        { taskId: 'mwt_8', venueId: 'supermarket', serviceId: 'stock_clerk', stage: 'active', source: 'market_work_tasks', rawStatus: 'active', roleId: 'stock_clerk', issuedAtMs: OPEN_AT, expiresAtMs: OPEN_AT + 2 * 3600_000, targets, difficultyTier: 2 },
      ],
    });
    // 没有顾客：阶段原样（active），不带 customerId
    expect(visit.activeTasks![0]!.stage).toBe('active');
    expect(visit.activeTasks![0]).not.toHaveProperty('customerId');
    h.host.rehydrateFromVisit(visit);
    const task = h.session.task!;
    expect(task).toMatchObject({ taskId: 'mwt_8', job: 'stock_clerk', contentLost: false, difficulty: 2, targets });
    // 清单条目：需补 3 盒牛奶；当前库存 = 此刻货架上的 3，目标 = 3 + 3 = 6；没有顾客、不排票
    expect(task.restock!.lines).toMatchObject([{ skuId: 'milk', currentShelf: 3, targetShelf: 6, neededQty: 3 }]);
    expect(task.restock!.totalNeeded).toBe(3);
    expect(h.customers).toEqual([]);
    expect(h.host.queueManager.listTickets('supermarket')).toEqual([]);
    // 补齐 → 就绪 → 交回按清单核对
    restockAll(h);
    expect(h.session.stage()).toBe('ready');
    const settled = await h.session.settle();
    expect(settled.ok).toBe(true);
    expect(h.economy.completes()[0]!.command).toMatchObject({ kind: 'complete_market_work', taskId: 'mwt_8', completedTargets: targets });

    // 投影内容认不出（陌生 sku / 缺难度档 / 缺目标）：不抛错，按「没有内容」恢复（只能放弃，不能交回）
    const corrupt = harness();
    for (const [badIdx, extra] of [
      { targets: [{ sku: 'no_such_sku', qty: 1 }], difficultyTier: 2 as const }, // 陌生 sku
      { targets }, // 缺难度档
      { difficultyTier: 2 as const }, // 缺目标
    ].entries()) {
      // 三个独立坏投影场景使用三个独立服务端工单号（真实服务端每单 taskId 唯一；显式取消过的 taskId 不应在同一页面会话里被当成新单复活）
      const badTaskId = `mwt_bad_${badIdx}`;
      corrupt.host.rehydrateFromVisit(
        corrupt.session.enrichVisit({
          serverTimeMs: OPEN_AT + 90_000,
          activeTasks: [
            { taskId: badTaskId, venueId: 'supermarket', serviceId: 'stock_clerk', stage: 'active', source: 'market_work_tasks', rawStatus: 'active', roleId: 'stock_clerk', issuedAtMs: OPEN_AT, expiresAtMs: OPEN_AT + 2 * 3600_000, ...extra },
          ],
        }),
      );
      expect(corrupt.session.task).toMatchObject({ taskId: badTaskId, contentLost: true, difficulty: null, targets: [] });
      await corrupt.session.cancel('cancelled');
      expect(corrupt.session.task).toBeNull();
    }
    expect(corrupt.economy.sent).toEqual([]);
  });
});

describe('59 超市场景接入：打烊 / 被接管 / 取消的逆序释放', () => {
  it('close（打烊 / 被接管）：本地按逆序释放全部未结工单（动作锁 → 工位 → 顾客，手里的货放回仓库），不向服务端发取消；之后不能再接单', async () => {
    const h = harness();
    const task = await h.session.start('shopping_assistant');
    arrive(h);
    const stock = await h.session.start('stock_clerk');
    h.session.addCarried(stock!.restock!.lines[0]!.skuId, 2);
    h.session.close('shop_closed');
    expect(h.releases).toEqual(['lock', 'station', 'customer', 'lock', 'station']);
    // 补货员手里 / 推车上的货随工位释放交回场景（场景放回仓库架）
    expect(h.stationCarried[1]).toEqual(new Map([[stock!.restock!.lines[0]!.skuId, 2]]));
    expect(h.notices.map((n) => (n.type === 'ended' ? `${n.type}:${n.reason}` : n.type))).toEqual(['issued', 'ended:cancelled', 'issued', 'ended:shop_closed']);
    expect(h.host.closedReason).toBe('shop_closed');
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.session.task).toBeNull();
    expect(recallMarketWorkTask('c1')).toBeNull();
    // 超市没有「取消打工任务」的命令：服务端那两张到截止时刻自己过期，这里一条取消都没发
    expect(h.economy.sent.map((s) => s.command.kind)).toEqual(['issue_market_work_task', 'issue_market_work_task']);
    // 关掉之后不能再接单
    expect(await h.session.start('cashier')).toBeNull();
    expect(h.notices.at(-1)).toMatchObject({ type: 'issueFailed', failure: { kind: 'local', code: 'HOST_CLOSED' } });
    expect(task!.taskId).toBeTruthy();
  });

  it('被接管（营业会话层调 close(takeover)）：同样的逆序释放；到期按服务端墙钟清扫（expired），句柄与记忆清掉', async () => {
    const h = harness();
    await h.session.start('cashier');
    h.session.close('takeover');
    expect(h.releases).toEqual(['lock', 'station', 'customer']);
    expect(h.host.closedReason).toBe('takeover');
    expect(h.notices.at(-1)).toMatchObject({ type: 'ended', reason: 'takeover' });

    const expiredHost = harness();
    forgetMarketWorkTask('c1');
    expiredHost.host.rehydrateFromVisit({
      serverTimeMs: OPEN_AT + 1000,
      activeTasks: [{ taskId: 'mwt_e', venueId: 'supermarket', serviceId: 'cashier', stage: 'active', source: 'market_work_tasks', rawStatus: 'active', roleId: 'cashier', issuedAtMs: OPEN_AT, expiresAtMs: OPEN_AT + 5000 }],
    });
    expect(expiredHost.session.task?.taskId).toBe('mwt_e');
    expiredHost.host.tick(6000, OPEN_AT + 7000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(expiredHost.session.task).toBeNull();
    expect(expiredHost.releases).toEqual(['lock', 'station']);
    expect(expiredHost.notices.at(-1)).toMatchObject({ type: 'ended', reason: 'expired' });
    expect(recallMarketWorkTask('c1')).toBeNull();
  });
});

describe('59 超市场景接入：payCompletedWork 的未知结果分支（§5.3）', () => {
  it('结果未知 = 网关标 retryable / offline 的失败：工单留在 ready、服务端工单号与目标保留、不本地发薪；同一 commandId 重试成功', async () => {
    const unknownCodes = [
      ['IN_FLIGHT', rejectThroughGateway(new NetworkError(), 'busy')],
      ['OFFLINE', rejectThroughGateway(new NetworkError(), 'offline')],
      ['NETWORK_TIMEOUT', rejectThroughGateway(new NetworkError())],
      ['UNKNOWN', rejectThroughGateway(new Error('unexpected API failure'))],
      ['SAVE_CONFLICT', rejectThroughGateway(new ApiError('SAVE_CONFLICT', 409, 'Save conflict'))],
      ['TEMPORARY_UNAVAILABLE', rejectThroughGateway(new ApiError('TEMPORARY_UNAVAILABLE', 503, 'Temporarily unavailable'))],
    ] as const;
    for (const [code, submit] of unknownCodes) {
      const h = harness();
      await h.session.start('shopping_assistant');
      arrive(h);
      pickAll(h);
      expect(h.session.stage()).toBe('ready');
      const retryable = true;
      const offline = code === 'OFFLINE';
      h.economy.queue(async (command, commandId) => {
        const failure = await submit(command, commandId);
        expect(isUnknownCommandResult(failure), code).toBe(true);
        return failure;
      });
      const first = await h.session.settle();
      expect(first, code).toMatchObject({ ok: false, failure: { kind: 'unknown', code, retryable, offline } });
      // 工单还在内核里、还在 ready：句柄（服务端工单号）与目标都没丢，可以同一 commandId 再试；没有本地发薪（假的提交是唯一出路，没有别的命令）
      expect(h.session.stage(), code).toBe('ready');
      expect(h.session.task!.serverTaskId, code).toBe('mwt_1');
      expect(h.host.getWorkOrder(h.session.task!.taskId)!.authoritativeStage, code).toBe('ready');
      expect(h.economy.sent.filter((s) => s.command.kind === 'complete_market_work'), code).toHaveLength(1);
      expect(h.notices.at(-1), code).toMatchObject({ type: 'settleFailed', failure: { kind: 'unknown' } });
      // 重试：同一 commandId（服务端按它幂等重放，不会双发）
      const second = await h.session.settle();
      expect(second.ok, code).toBe(true);
      const completes = h.economy.completes();
      expect(completes, code).toHaveLength(2);
      expect(completes[1]!.commandId, code).toBe(completes[0]!.commandId);
      expect(completes[1]!.command, code).toEqual(completes[0]!.command);
      expect(h.session.task, code).toBeNull();
      expect(h.notices.at(-1), code).toMatchObject({ type: 'settled', rewardCoins: 14 });
    }
  });

  it('终态拒绝（COMMAND_REJECTED 已结算过 / NOT_FOUND 凭据不存在 / CHARACTER_KICKED 被接管）：本地放掉、不重试、不本地发薪；逐个对照网关失败码与 economy.ts 的拒绝码', async () => {
    const economySrc = readFileSync(fileURLToPath(new URL('../../../../game-server/src/economy/economy.ts', import.meta.url)), 'utf8');
    const errorsSrc = readFileSync(fileURLToPath(new URL('../../../../game-server/src/errors.ts', import.meta.url)), 'utf8');
    expect([...MARKET_WORK_TERMINAL_REJECT_CODES]).toEqual(['COMMAND_REJECTED', 'NOT_FOUND', 'CHARACTER_KICKED']);
    // 三个码都是服务端真的会抛的：COMMAND_REJECTED / NOT_FOUND 在 economy.ts 的 complete_market_work 里，CHARACTER_KICKED 是 errors.ts 的会话代际守卫
    expect(errorsSrc).toContain("'CHARACTER_KICKED'");
    for (const code of ['COMMAND_REJECTED', 'NOT_FOUND']) {
      expect(economySrc, code).toContain(`'${code}'`);
    }
    for (const code of MARKET_WORK_TERMINAL_REJECT_CODES) {
      expect(isTerminalMarketWorkRejection(failureFor(code, false)), code).toBe(true);
      const h = harness();
      await h.session.start('cashier');
      arrive(h);
      h.session.markReady();
      h.economy.queue(rejectThroughGateway(new ApiError(code, code === 'NOT_FOUND' ? 404 : 409, 'Terminal rejection')));
      const res = await h.session.settle({ commandId: 'cmd_counter_9', quiet: true });
      expect(res, code).toMatchObject({ ok: false, failure: { kind: 'terminal', code, commandId: 'cmd_counter_9' } });
      // 服务端说这张工单不能再办：本地按逆序放掉（动作锁 → 工位 → 顾客），只发了那一条 complete，没有重试、没有本地发薪
      expect(h.session.task, code).toBeNull();
      expect(h.host.listWorkOrders(), code).toEqual([]);
      expect(h.releases, code).toEqual(['lock', 'station', 'customer']);
      expect(h.economy.completes(), code).toHaveLength(1);
      expect(recallMarketWorkTask('c1'), code).toBeNull();
      expect(h.adapter.serverTaskIdOf('mwt_1'), code).toBeNull();
    }
    // 其它明确拒绝（钱包装满等）：retryable=false 但工单还在服务端——留在 ready，整理钱包后可再试
    for (const code of ['WALLET_CAPACITY_EXCEEDED', 'REQUEST_ID_REUSED', 'OPERATION_MISMATCH']) {
      expect(isTerminalMarketWorkRejection(failureFor(code, false)), code).toBe(false);
      expect(economySrc, code).toContain(`'${code}'`);
    }
    // COMMAND_REJECTED 靠 HTTP 状态分两种（economyGateway 的失败结果带 status）：409「已结算过」是终态（本地放掉）；
    // 400「清单没完成 / 工种与凭据不一致」业务还在服务端——不是终态，留在 ready。economy.ts 里两条都在
    expect(economySrc).toContain(`new AppError('COMMAND_REJECTED', 409`);
    expect(economySrc).toContain(`new AppError('COMMAND_REJECTED', 400`);
    expect(isTerminalMarketWorkRejection({ ...failureFor('COMMAND_REJECTED', false), status: 409 })).toBe(true);
    expect(isTerminalMarketWorkRejection({ ...failureFor('COMMAND_REJECTED', false), status: 400 })).toBe(false);
    {
      const h = harness();
      await h.session.start('shopping_assistant');
      arrive(h);
      pickAll(h);
      h.economy.queue(rejectThroughGateway(new ApiError('COMMAND_REJECTED', 400, 'Work is incomplete')));
      const res = await h.session.settle();
      expect(res).toMatchObject({ ok: false, failure: { kind: 'rejected', code: 'COMMAND_REJECTED', status: 400 } });
      expect(h.session.stage()).toBe('ready');
      expect(h.session.task!.serverTaskId).toBe('mwt_1');
      expect(h.releases).toEqual([]);
    }
    const h = harness();
    await h.session.start('shopping_assistant');
    arrive(h);
    pickAll(h);
    h.economy.queue(gatewayFailure('WALLET_CAPACITY_EXCEEDED', false));
    const res = await h.session.settle();
    expect(res).toMatchObject({ ok: false, failure: { kind: 'rejected', code: 'WALLET_CAPACITY_EXCEEDED' } });
    expect(h.session.stage()).toBe('ready');
    expect(h.session.task!.serverTaskId).toBe('mwt_1');
    expect(h.releases).toEqual([]);
  });
});

describe('59 超市场景接入：签发结果未知与失败', () => {
  it('签发结果未知：什么都没占；下次点同一岗位原样重试（同 commandId、同班次、同目标），服务端按 commandId 重放拿回同一张工单；换岗位则另起一张', async () => {
    const h = harness();
    h.economy.queue(gatewayFailure('NETWORK_TIMEOUT', true));
    expect(await h.session.start('shopping_assistant')).toBeNull();
    expect(h.session.task).toBeNull();
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.customers).toEqual([]);
    expect(h.notices).toEqual([
      {
        type: 'issueFailed',
        job: 'shopping_assistant',
        failure: { kind: 'unknown', code: 'NETWORK_TIMEOUT', commandId: `issue_mwork_${h.economy.issues()[0]!.command.shiftId}`, retryable: true, offline: false, messageEn: 'NETWORK_TIMEOUT (en)', messageZh: 'NETWORK_TIMEOUT 提示' },
      },
    ]);
    const firstIssue = h.economy.issues()[0]!;
    // 重试同一岗位：同一张
    const task = await h.session.start('shopping_assistant');
    expect(task?.serverTaskId).toBe('mwt_1');
    expect(h.economy.issues()).toHaveLength(2);
    expect(h.economy.issues()[1]).toEqual(firstIssue);
    expect(h.customers).toEqual([task]);
    // 明确拒绝的签发（比如工单参数被拒）：不保留，下次是新的班次
    const other = harness();
    other.economy.queue(gatewayFailure('COMMAND_REJECTED', false));
    expect(await other.session.start('stock_clerk')).toBeNull();
    expect(other.notices[0]).toMatchObject({ type: 'issueFailed', failure: { kind: 'terminal', code: 'COMMAND_REJECTED' } });
    await other.session.start('stock_clerk');
    expect(other.economy.issues()[1]!.commandId).not.toBe(other.economy.issues()[0]!.commandId);
  });

  it('内核守卫（打烊后接单）：工单没签发出来，什么都没占，也不发命令', async () => {
    const h = harness();
    // 把宿主的服务端墙钟拨到打烊之后（22:00）
    h.host.syncFromVisit({ serverTimeMs: Date.UTC(2026, 11, 14, 14, 0, 0) });
    expect(await h.session.start('cashier')).toBeNull();
    expect(h.notices).toMatchObject([{ type: 'issueFailed', job: 'cashier', failure: { kind: 'local', code: 'START_REFUSED', messageZh: expect.stringContaining('closed') } }]);
    expect(h.notices[0]).toMatchObject({ failure: { retryable: false, offline: false } });
    expect(h.economy.sent).toEqual([]);
    expect(h.host.listWorkOrders()).toEqual([]);
  });
});

describe('59 超市场景接入：工单顾客的参与者申请（§4.1）与 worldNpcs 的真实租约', () => {
  it('申请就是货单上那位实名居民：种类 / 岗位 / 资格策略 / 过期记在租约上；与 MarketSimulation.spawnWorkCustomer 的同任务 startLease 幂等（同一个句柄）', async () => {
    const at = Date.UTC(2026, 11, 14, 2, 0, 0);
    const svc = new WorldNpcService();
    svc.prewarm(['claire']);
    const h = harness();
    const task = await h.session.start('shopping_assistant');
    // 让货单的顾客就是 claire（名册里的普通居民；银行职员不借）
    const venue = h.host.venue;
    const request = marketCustomerParticipantRequest({ ...task!, order: { ...task!.order!, npcId: 'claire' } }, venue);
    expect(request).toEqual({
      venueId: 'supermarket',
      taskId: 'market-customer:claire',
      kind: 'resident_customer',
      roleId: 'shopping_assistant',
      eligiblePolicyId: 'supermarket',
      candidates: ['claire'],
      stops: MARKET_CUSTOMER_STOPS,
      final: 'stay',
    });
    const res: ParticipantResult = svc.requestParticipant(request, at);
    expect(res).toMatchObject({ ok: true, handle: { npcId: 'claire', owner: 'supermarket', taskId: 'market-customer:claire', kind: 'resident_customer', roleId: 'shopping_assistant' } });
    if (!res.ok) return;
    expect(svc.leaseParticipant('claire', at)).toEqual(res.handle);
    // sim 随后的 startLease（marketSimulation.spawnWorkCustomer）：同 owner + 同任务幂等命中这笔，不换句柄、不报 BUSY
    const simLease = svc.startLease('claire', { owner: 'supermarket', taskId: 'market-customer:claire', final: 'stay', stops: [...MARKET_CUSTOMER_STOPS] }, at);
    expect(simLease).toMatchObject({ ok: true, handle: { serial: res.handle.serial } });
    expect(anchorPoint('supermarket', 'm_queue_2')).not.toBeNull();
    expect(RESIDENT_SCHEDULES.some((s) => s.npcId === 'claire')).toBe(true);
    // 同一位居民不能同时接两份：别的任务来借 BUSY
    expect(svc.requestParticipant({ ...request, taskId: 'market-customer:other', candidates: ['claire'] }, at)).toMatchObject({ ok: false, code: 'BUSY' });
    // 带过期时刻的申请：到期就 EXPIRED
    expect(svc.requestParticipant({ ...request, taskId: 'market-customer:late', expiresAtMs: at - 1 }, at)).toMatchObject({ ok: false, code: 'EXPIRED' });
    expect(svc.endLease('claire', res.handle)).toBe(true);
  });

  it('资格策略对不上不借人（POLICY_MISMATCH）；没有顾客的补货工单不申请', async () => {
    const at = Date.UTC(2026, 11, 14, 2, 0, 0);
    const market = DEFAULT_LEASE_OWNERS.find((o) => o.id === 'supermarket')!;
    registerLeaseOwner({ ...market, participantPolicyId: 'supermarket' });
    const svc = new WorldNpcService();
    svc.prewarm(['claire']);
    const h = harness();
    const task = await h.session.start('shopping_assistant');
    const request = marketCustomerParticipantRequest({ ...task!, order: { ...task!.order!, npcId: 'claire' } }, h.host.venue);
    expect(svc.requestParticipant({ ...request, eligiblePolicyId: 'bank' }, at)).toMatchObject({ ok: false, code: 'POLICY_MISMATCH' });
    expect(svc.requestParticipant(request, at)).toMatchObject({ ok: true });
    const stock = harness();
    await stock.session.start('stock_clerk');
    expect(() => marketCustomerParticipantRequest(stock.session.task!, stock.host.venue)).toThrow(/no customer/);
  });
});

describe('66 号员工点「下班」后显式取消的工单不再自动穿回制服（图2 联动）', () => {
  it('stock_clerk cancel(cancelled) 后切出再进店，enrichVisit 不再恢复该 serverTaskId、内核不重建孤儿工单、不发 adopted；未取消的另一张照常恢复', async () => {
    const first = harness({ characterId: 'c_quit_66_cancelled' });
    const task = await first.session.start('stock_clerk');
    expect(task).not.toBeNull();
    const serverTaskId = task!.serverTaskId!;
    expect(serverTaskId).toBeTruthy();
    await first.session.cancel('cancelled');
    expect(first.session.task).toBeNull();
    first.scope.dispose();

    // 重新进店（新场景 = 新宿主 / 适配器 / 会话）：服务端仍返回那张未过期工单（服务端无取消命令、按 expires_at 过期）
    const second = harness({ characterId: 'c_quit_66_cancelled' });
    const cancelledRow = { taskId: serverTaskId, venueId: 'supermarket' as const, serviceId: 'stock_clerk', stage: 'active' as const, source: 'market_work_tasks' as const, rawStatus: 'active', roleId: 'stock_clerk' as const, issuedAtMs: OPEN_AT, expiresAtMs: OPEN_AT + 2 * 3600_000 };
    const visit = second.session.enrichVisit({ serverTimeMs: OPEN_AT + 90_000, activeTasks: [cancelledRow] });
    expect(visit.activeTasks ?? []).toEqual([]);
    const res = second.host.rehydrateFromVisit(visit);
    expect(res.tasks).toEqual([]);
    expect(second.session.task).toBeNull();
    expect(second.host.getWorkOrder(serverTaskId)).toBeFalsy();
    expect(second.notices.filter(n => n.type === 'adopted')).toEqual([]);

    // 但从未被取消过的另一张工单（如刷新/掉线恢复场景）仍按原契约恢复，不破坏 59 号恢复能力
    const third = harness({ characterId: 'c_quit_66_other_active' });
    const otherRow = { taskId: 'mwt_other_uncancelled_66', venueId: 'supermarket' as const, serviceId: 'stock_clerk', stage: 'active' as const, source: 'market_work_tasks' as const, rawStatus: 'active', roleId: 'stock_clerk' as const, issuedAtMs: OPEN_AT, expiresAtMs: OPEN_AT + 2 * 3600_000 };
    const visit3 = third.session.enrichVisit({ serverTimeMs: OPEN_AT + 90_000, activeTasks: [otherRow] });
    expect(visit3.activeTasks?.length).toBe(1);
    third.host.rehydrateFromVisit(visit3);
    expect(third.session.task?.taskId).toBe('mwt_other_uncancelled_66');
    expect(third.notices.filter(n => n.type === 'adopted')).toHaveLength(1);
  });
});
