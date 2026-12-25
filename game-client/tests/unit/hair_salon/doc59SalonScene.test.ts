import { registerSceneVenue } from '../../../src/core/service/fourVenuesAdapter';
/**
 * 59 号 M5 美容院场景接入（Lane H）：core/service/venues/beauty.ts 的生产场所适配器 + 三岗位打工会话，
 * 跑在真实的四域目录与真实的 SceneServiceHost / 内核上，只有经济提交是假的（记录发出的命令、按脚本失败）。
 *
 * 覆盖（对应 59 号 §10 T-E59-04 的单测半与需求行）：
 * - 登记美容院场所：真实目录里的四个业务（顾客服务 + 三岗位）与结算适配器；重复登记拒绝（B-HS-CUST / WASH / STYLE / MAKEUP）；
 * - 签发 → 到位 → 逐步验收 → 就绪 → 收银结算走场景原来那四条权威命令（payload 不变），队列策略 single_customer（F07 / Q-SINGLE）；
 * - 未坐稳不服务（内核 arrival 守卫）、最后一步验收前不能结算（就绪守卫）、取消走真实的 cancel_service_work（L-GUARD）；
 * - 复用的服务端工单（reused）：按服务端的 npcId / role / 步骤接回，不驱动本地刚生成的订单（SUP-1，59 号缺陷 3）；
 * - 进店恢复：同一会话记忆接回、刷新后按 projection.serviceWork 的 DTO 确定性重建内容、拿不到内容只能取消（SUP-1）；
 * - 渐进外观绑在回滚链上：取消 / 切图 / 打烊 / 被接管还原，结算转正（SUP-2）；
 * - 听力证据经教育编排只记一次（稳定证据 ID，重放 / 刷新不重复计分；ED-ORCH），提示级别与今天一致（ED-HINT）；
 * - 后一位顾客只在前一位离场后进场（Q-SINGLE）；20 轮连续接待后资源计数回到基线（T-U59-03 / §10.1）；
 * - 服务动画计时在可见时钟上，页面隐藏即冻结（SUP-3）；
 * - 实名顾客候选池 = 服务端白名单 ∩ 居民名册 ∩ 非别家职员（F03），参与者申请与 worldNpcs 的真实租约对接；
 * - 只读投影：岗位 / 步骤进度 / 双语 / 支付入口（FM-UI）。
 * 全部时间注入，不等真实时间。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { EconomyCommandPayload, ServiceWorkTaskDto } from '../../../../shared/protocol';
import { quoteBeautyServices, type BeautyRoleId, type BeautyZone } from '../../../../shared/actor/appearance';
import { portalReturnTargetOf } from '../../../src/core/scene/mapRegistry';
import { townBuildingById, buildingBaseY } from '../../../src/core/scene/town/townSceneDef';
import { BEAUTY_PORTALS } from '../../../src/core/scene/hair_salon/beautyMap';
import { RESIDENT_SCHEDULES } from '../../../src/core/scene/actor/npcSchedules';
import { minutesUntilNextOpen, venueMinuteOfDay, VENUE_HOURS } from '../../../../shared/clock/worldSchedule';
import { defaultMastery, type MasteryState } from '../../../src/core/education/difficulty';
import type { LearningRecord } from '../../../src/core/types';
import { FOUR_CORE_VENUE_DEFINITIONS } from '../../../src/core/service/fourVenuesAdapter';
import { ServiceRegistry } from '../../../src/core/service/serviceRuntime';
import { LearningTaskOrchestrator, learningEvidenceId } from '../../../src/core/service/education';
import {
  BEAUTY_WORK_TERMINAL_REJECT_CODES,
  SALON_CUSTOMER_CANDIDATES,
  createBeautySettlementAdapter,
  createBeautyWorkSession,
  forgetSalonWorkTask,
  isTerminalBeautyWorkRejection,
  isUnknownBeautyEconomyResult,
  recallSalonWorkTask,
  salonOrderViewFromServerTask,
  type BeautyEconomyOutcome,
  type BeautyEconomySubmit,
  type BeautySettlementAdapter,
  type BeautyWorkSession,
  type SalonWorkNotice,
} from '../../../src/core/service/venues/beauty';
import { SceneScope } from '../../../src/ui/scope';
import { createSceneServiceHost, type SceneServiceHost } from '../../../src/ui/scene/service/serviceRuntime';
import { projectService, serviceStatusOf } from '../../../src/ui/scene/service/serviceProjection';
import { DEFAULT_LEASE_OWNERS, WorldNpcService, leaseRoleOf, registerLeaseOwner, resetLeaseOwners } from '../../../src/ui/scene/actor/worldNpcs';

/** 小镇当地 2026-12-14（Asia/Shanghai）10:00 的 UTC 毫秒——美容院营业中（08:00–21:00） */
const OPEN_AT = Date.UTC(2026, 11, 14, 2, 0, 0);
/** 同一天 22:00——美容院已打烊 */
const CLOSED_AT = Date.UTC(2026, 11, 14, 14, 0, 0);
const SERVER_BEAUTY_SRC = fileURLToPath(new URL('../../../../game-server/src/hair_salon/beauty.ts', import.meta.url));

class FakeVisibilityDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible';
  hidden = false;
}

type BeautyCommand = Parameters<BeautyEconomySubmit>[0];

interface SentCommand<C extends BeautyCommand = BeautyCommand> {
  readonly command: C;
  readonly commandId: string;
  readonly operationId: string | null | undefined;
}

type IssueCommand = Extract<EconomyCommandPayload, { kind: 'issue_service_work' }>;
type AdvanceCommand = Extract<EconomyCommandPayload, { kind: 'advance_service_work' }>;
type CompleteCommand = Extract<EconomyCommandPayload, { kind: 'complete_service_work' }>;
type CancelCommand = Extract<EconomyCommandPayload, { kind: 'cancel_service_work' }>;

/** 测试夹具的服务端工单：步骤与总价用真实的 quoteBeautyServices（与服务端同一条规则），付款袋按总价简单凑整（夹具镜像） */
export function makeSalonDto(input: {
  readonly taskId?: string;
  readonly role: BeautyRoleId;
  readonly npcId: string;
  readonly level?: 1 | 2 | 3;
  readonly serviceIds: readonly string[];
  readonly doneCount?: number;
  readonly status?: ServiceWorkTaskDto['status'];
}): ServiceWorkTaskDto {
  const level = input.level ?? 1;
  const quote = quoteBeautyServices([...input.serviceIds], null, { allowSameLook: true, mathCheckoutLevel: 1 });
  if (!quote.ok) throw new Error(`夹具工单服务清单不合法：${input.serviceIds.join(',')}`);
  const paid = quote.total <= 10 ? 10 : quote.total <= 20 ? 20 : 50;
  const doneCount = input.doneCount ?? 0;
  return {
    taskId: input.taskId ?? 'swt_fixture',
    shop: 'hair_salon',
    role: input.role,
    npcId: input.npcId,
    level,
    status: input.status ?? (doneCount >= quote.services.length ? 'ready_checkout' : doneCount > 0 ? 'servicing' : 'issued'),
    steps: quote.services.map((svc, index) => ({ index, serviceId: svc.id, zone: svc.zone, actionKind: svc.actionKind, price: svc.price, done: index < doneCount })),
    total: quote.total,
    customerPaidTotal: paid,
    customerPaidBag: paid === 10 ? { bill_10: 1 } : paid === 20 ? { bill_20: 1 } : { bill_50: 1 },
    expectedChange: paid - quote.total,
    salary: 12,
    createdAt: new Date(OPEN_AT).toISOString(),
    expiresAt: new Date(OPEN_AT + 20 * 60_000).toISOString(),
    completedAt: null,
  };
}

/** 脚本化的经济提交：记录每条命令；按 queue 的脚本失败 / 成功；默认按服务端规则推进工单 */
class ScriptedBeautyEconomy {
  readonly sent: SentCommand[] = [];
  private nextTaskSeq = 1;
  private readonly script: Array<(command: BeautyCommand, commandId: string) => BeautyEconomyOutcome | undefined> = [];
  private readonly tasks = new Map<string, ServiceWorkTaskDto>();
  /** 下一张签发的工单（服务端的真实规则：服务项 → 步骤 / 总价 / 付款袋） */
  nextIssue: { readonly role: BeautyRoleId; readonly npcId: string; readonly serviceIds: readonly string[]; readonly level?: 1 | 2 | 3 } | null = null;
  /** issue 返回复用的已开工单（模拟「服务端还有一张没结」） */
  reuseTask: ServiceWorkTaskDto | null = null;
  creditedAmount = 12;

  /** 恢复 / 重进店场景：服务端本来就有这张工单（测试夹具的假服务端先把它放进台账，advance 才查得到） */
  seedTask(task: ServiceWorkTaskDto): void {
    this.tasks.set(task.taskId, task);
  }

  queue(outcome: (command: BeautyCommand, commandId: string) => BeautyEconomyOutcome | undefined): void {
    this.script.push(outcome);
  }

  readonly submit: BeautyEconomySubmit = async (command, opts) => {
    this.sent.push({ command, commandId: opts.commandId, operationId: opts.operationId });
    const scripted = this.script.shift();
    const outcome = scripted?.(command, opts.commandId);
    if (outcome !== undefined) return outcome;
    if (command.kind === 'issue_service_work') {
      if (this.reuseTask) {
        // 服务端已有一张没结的工单：复用它，同时它本来就在服务端台账里（后续 advance / complete 按它的 taskId 查）
        this.tasks.set(this.reuseTask.taskId, this.reuseTask);
        return { ok: true, detail: { task: this.reuseTask, reused: true } };
      }
      const plan = this.nextIssue ?? { role: command.role, npcId: command.npcId, serviceIds: command.serviceIds, level: command.level };
      const task = makeSalonDto({ taskId: `swt_${this.nextTaskSeq++}`, role: command.role, npcId: command.npcId, level: command.level, serviceIds: plan.serviceIds });
      this.tasks.set(task.taskId, task);
      return { ok: true, detail: { task, reused: false } };
    }
    if (command.kind === 'advance_service_work') {
      const task = this.tasks.get(command.taskId)!;
      const steps = task.steps.map((step, index) => (index === command.stepIndex ? { ...step, done: true } : step));
      const allDone = steps.every((step) => step.done);
      const next: ServiceWorkTaskDto = { ...task, steps, status: allDone ? 'ready_checkout' : 'servicing' };
      this.tasks.set(task.taskId, next);
      return { ok: true, detail: { task: next } };
    }
    if (command.kind === 'complete_service_work') {
      this.tasks.delete(command.taskId);
      return { ok: true, detail: { taskId: command.taskId, creditedAmount: this.creditedAmount }, serverRevision: 7 };
    }
    return { ok: true, detail: { taskId: command.taskId, status: 'cancelled', reused: false } };
  };

  issues(): SentCommand<IssueCommand>[] {
    return this.sent.filter((s): s is SentCommand<IssueCommand> => s.command.kind === 'issue_service_work');
  }

  advances(): SentCommand<AdvanceCommand>[] {
    return this.sent.filter((s): s is SentCommand<AdvanceCommand> => s.command.kind === 'advance_service_work');
  }

  completes(): SentCommand<CompleteCommand>[] {
    return this.sent.filter((s): s is SentCommand<CompleteCommand> => s.command.kind === 'complete_service_work');
  }

  cancels(): SentCommand<CancelCommand>[] {
    return this.sent.filter((s): s is SentCommand<CancelCommand> => s.command.kind === 'cancel_service_work');
  }
}

/** 与 economyGateway 的失败同形（commandId 就是这次提交的命令号） */
const gatewayFailure =
  (code: string, retryable: boolean, offline = false, status?: number) =>
  (_command: BeautyCommand, commandId: string): BeautyEconomyOutcome => ({
    ok: false,
    commandId,
    code,
    retryable,
    offline,
    ...(status !== undefined ? { status } : {}),
    messageEn: `${code} (en)`,
    messageZh: `${code} 提示`,
  });

const failureFor = (code: string, retryable: boolean, offline = false, status?: number) => ({
  ok: false as const,
  commandId: 'cmd_x',
  code,
  retryable,
  offline,
  ...(status !== undefined ? { status } : {}),
  messageEn: `${code} (en)`,
  messageZh: `${code} 提示`,
});

interface HookLog {
  readonly enters: string[];
  readonly seats: string[];
  readonly checkouts: string[];
  readonly departs: string[];
  readonly leaves: string[];
  readonly stations: string[];
  readonly locks: string[];
  readonly previews: string[];
  readonly notices: SalonWorkNotice[];
  enterResult: boolean;
}

interface Harness {
  readonly economy: ScriptedBeautyEconomy;
  readonly adapter: BeautySettlementAdapter;
  readonly host: SceneServiceHost;
  readonly session: BeautyWorkSession;
  readonly orchestrator: LearningTaskOrchestrator;
  readonly learning: LearningRecord;
  readonly mastery: MasteryState;
  readonly log: HookLog;
  readonly scope: SceneScope;
  readonly doc: FakeVisibilityDocument;
  readonly pool: string[];
}

const scopes: SceneScope[] = [];
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.dispose();
  forgetSalonWorkTask('c1');
  resetLeaseOwners();
});

function harness(opts: {
  economy?: ScriptedBeautyEconomy;
  characterId?: string;
  levelOf?: (dimension: 'english_listen' | 'math_checkout') => 1 | 2 | 3;
  pool?: string[];
  enterResult?: boolean;
} = {}): Harness {
  const characterId = opts.characterId ?? 'c1';
  const economy = opts.economy ?? new ScriptedBeautyEconomy();
  const adapter = createBeautySettlementAdapter({ submit: economy.submit, nowMs: () => OPEN_AT + 60_000 });
  const registry = new ServiceRegistry('production');
  registerSceneVenue(registry, 'hair_salon', adapter);
  const scope = new SceneScope();
  scopes.push(scope);
  const doc = new FakeVisibilityDocument();
  const host = createSceneServiceHost({
    venueId: 'hair_salon',
    scope,
    registry,
    actorId: characterId,
    initialServerMs: OPEN_AT,
    domainEventBus: { publish: () => true },
    documentTarget: doc,
  });
  const learning: LearningRecord = { characterId, skills: {}, levels: {}, streaks: {}, recent: [] };
  const mastery: MasteryState = defaultMastery();
  // 测试给的档位就是「此刻的掌握度」：与真实游戏里 levelOf 读 adaptiveLevelOf(game mastery) 同一条，学习编排按它出题 / 提示
  const levelOf = opts.levelOf ?? (() => 1 as const);
  mastery.english_listen = { ...mastery.english_listen, level: levelOf('english_listen') };
  mastery.math_checkout = { ...mastery.math_checkout, level: levelOf('math_checkout') };
  const orchestrator = new LearningTaskOrchestrator({ characterId, runtime: host.runtime, learning, mastery, domainEventBus: { publish: () => true } });
  const pool = [...(opts.pool ?? SALON_CUSTOMER_CANDIDATES)];
  const log: HookLog = { enters: [], seats: [], checkouts: [], departs: [], leaves: [], stations: [], locks: [], previews: [], notices: [], enterResult: opts.enterResult ?? true };
  const session = createBeautyWorkSession({
    host,
    adapter,
    characterId,
    levelOf,
    orchestrator,
    hooks: {
      pickCustomer: () => pool[0] ?? null,
      currentLookOf: () => ({}),
      customerEnter: (task) => {
        log.enters.push(`${task.npcId}:${task.taskId}`);
        return log.enterResult;
      },
      customerSeat: (taskId, zone: BeautyZone) => log.seats.push(`${taskId}:${zone}`),
      customerCheckout: (taskId) => log.checkouts.push(taskId),
      customerDepart: (taskId) => log.departs.push(taskId),
      customerLeave: (taskId) => log.leaves.push(taskId),
      stationRelease: (taskId) => log.stations.push(taskId),
      actionLockRelease: (taskId) => log.locks.push(taskId),
      previewReverted: (taskId, npcId) => log.previews.push(`${npcId}:${taskId}`),
      notify: (notice) => log.notices.push(notice),
    },
  });
  return { economy, adapter, host, session, orchestrator, learning, mastery, log, scope, doc, pool };
}

/** 服务动画的真实流逝：推进宿主（可见时钟 + 墙钟） */
const tick = (h: Harness, ms: number): void => {
  h.host.tick(ms, OPEN_AT + 3_600_000 + ms);
};

/** 到位并做完当前这一步（动画走完） */
const doCurrentStep = async (h: Harness): Promise<void> => {
  const task = h.session.task!;
  const serviceId = task.order.steps[task.stepIndex]!.service.id;
  expect(await h.session.performStep(serviceId)).toBe(true);
  tick(h, 1500);
};

const noticeTypes = (log: HookLog): string[] => log.notices.map((n) => n.type);

describe('59 美容院场景接入：场所登记与目录一致（B-HS-CUST / WASH / STYLE / MAKEUP）', () => {
  it('登记美容院场所：真实目录里的顾客业务 + 三个岗位与结算适配器；重复登记拒绝；目录审计照跑', () => {
    const economy = new ScriptedBeautyEconomy();
    const adapter = createBeautySettlementAdapter({ submit: economy.submit });
    const registry = new ServiceRegistry('production');
    registerSceneVenue(registry, 'hair_salon', adapter);
    expect(registry.getVenue('hair_salon')).toBe(FOUR_CORE_VENUE_DEFINITIONS.hair_salon);
    expect(registry.getVenue('hair_salon')!.queuePolicy).toBe('single_customer');
    expect([...registry.getVenue('hair_salon')!.serviceIds].sort()).toEqual(['beauty_service_purchase', 'hair_stylist', 'makeup_artist', 'wash_assistant']);
    expect(registry.getVenue('hair_salon')!.supportsPreviewAppearance).toBe(true);
    // 顾客业务：全部 BEAUTY_SERVICE_CATALOG 的服务 ID 都在 metadata 里；三个岗位的步骤是真实命令
    expect(registry.getService('beauty_service_purchase')!.kind).toBe('purchase');
    for (const role of ['wash_assistant', 'hair_stylist', 'makeup_artist'] as const) {
      const service = registry.getService(role)!;
      expect(service.kind).toBe('work');
      expect(service.actorRequirements).toEqual([role]);
      expect(service.queuePolicyId).toBe('single_customer');
      expect(service.steps.map((s) => [s.stepId, s.kind, s.stationKind])).toEqual([
        ['issue_service_work', 'move', 'reception_desk'],
        ['advance_service_work', 'verify', role === 'wash_assistant' ? 'seat_wash' : role === 'hair_stylist' ? 'seat_style' : 'seat_makeup'],
        ['complete_service_work', 'pay', 'checkout_counter'],
      ]);
      expect(service.steps.map((s) => s.verificationId)).toEqual(['issue_service_work', 'advance_service_work', 'complete_service_work']);
    }
    expect(registry.getSettlementAdapter('hair_salon')).toBe(adapter);
    expect(() => registerSceneVenue(registry, 'hair_salon', adapter)).toThrow(/already registered/);
  });

  it('实名顾客候选池：服务端白名单 ∩ 居民名册 ∩ 非别家职员（F03，59 号 §3.1 不挪用别店在岗员工）', () => {
    // 服务端白名单是权威：issue_service_work 逐条校验，不在就 400——池子里每一位都必须在内
    const serverSrc = readFileSync(SERVER_BEAUTY_SRC, 'utf8');
    const whitelistBlock = /VALID_BEAUTY_NPC_IDS = new Set\(\[([\s\S]*?)\]\)/.exec(serverSrc)![1]!;
    const whitelist = [...whitelistBlock.matchAll(/'([a-z]+)'/g)].map((m) => m[1]!);
    expect(whitelist.length).toBeGreaterThanOrEqual(16);
    for (const id of SALON_CUSTOMER_CANDIDATES) {
      expect(whitelist, id).toContain(id);
      expect(RESIDENT_SCHEDULES.some((s) => s.npcId === id), id).toBe(true);
      // 资格本身由 worldNpcs 登记的租约 owner 数据判定（leaseRoleOf），场景不再手写名单与在岗时间换算
      expect(leaseRoleOf('hair_salon', id, RESIDENT_SCHEDULES), id).toBe('customer');
    }
    // 名册顺序（与 RESIDENT_SCHEDULES 同序）：申请参与者时按顺序找第一位合法且空闲的
    const rosterOrder = RESIDENT_SCHEDULES.map((s) => s.npcId).filter((id) => SALON_CUSTOMER_CANDIDATES.includes(id));
    expect([...SALON_CUSTOMER_CANDIDATES]).toEqual(rosterOrder);
    // 别家店的在岗职员（超市 / 银行）与店长安娜、服务端不认识的 princess 都不在池里
    const staff = RESIDENT_SCHEDULES.filter((s) => s.duty && s.duty.mapId !== 'hair_salon').map((s) => s.npcId);
    for (const id of staff) expect(SALON_CUSTOMER_CANDIDATES, id).not.toContain(id);
    expect(SALON_CUSTOMER_CANDIDATES).not.toContain('anna');
    expect(SALON_CUSTOMER_CANDIDATES).not.toContain('princess');
    expect(whitelist).not.toContain('princess');
  });
});

describe('59 美容院场景接入：三岗位签发 → 到位 → 验收 → 结算（F07 / Q-SINGLE / L-GUARD）', () => {
  it('洗护助理：签发发 issue_service_work（payload 不变）；未坐稳不服务、不结算；坐稳后逐步验收；最后一步就绪；结算发 complete_service_work，工资只认回执；释放逆序', async () => {
    const h = harness();
    const task = await h.session.start('wash_assistant');
    expect(task).not.toBeNull();
    if (!task) return;
    // 签发：就是场景原来那条命令，payload 不变；commandId 稳定（由工单号派生）
    expect(h.economy.issues()).toEqual([
      {
        commandId: `issue_${task.taskId}`,
        operationId: null,
        command: { kind: 'issue_service_work', shop: 'hair_salon', role: 'wash_assistant', npcId: task.npcId, level: 1, serviceIds: task.order.steps.map((s) => s.service.id), mathLevel: 1 },
      },
    ]);
    expect(h.economy.issues()[0]!.commandId).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
    expect(task.serverTaskId).toBe('swt_1');
    expect(task.npcId).toBe(SALON_CUSTOMER_CANDIDATES[0]);
    // 内核记录：岗位、顾客、single_customer 票（没有叫号延迟：服务椅空着，签发即叫号）；工位 = 洗发椅
    const record = h.host.getWorkOrder(task.taskId)!;
    expect(record).toMatchObject({ authoritativeStage: 'issued', roleId: 'wash_assistant', customerId: task.npcId, stationId: 'seat_wash', bundle: { acquiredOrder: ['participantLease', 'queueSlot', 'stationOccupancy', 'actionLock'] } });
    const ticket = h.host.queueManager.getTicket('hair_salon', record.queueTicketId!)!;
    expect(ticket).toMatchObject({ policy: 'single_customer', status: 'called', actorRef: task.npcId, taskId: task.taskId });
    expect(noticeTypes(h.log)).toEqual(['issued']);
    expect(h.log.enters).toEqual([`${task.npcId}:${task.taskId}`]);

    // 未坐稳不服务（59 号 §5.1 未到达不服务）：选对了也不提交 advance；结算被内核守卫挡住
    expect(await h.session.performStep(task.order.steps[0]!.service.id)).toBe(true);
    expect(h.economy.advances()).toEqual([]);
    expect(h.log.notices.at(-1)).toMatchObject({ type: 'advanceFailed', failure: { kind: 'local', code: 'NOT_ARRIVED' } });
    const early = await h.session.settle({ quiet: true });
    expect(early).toMatchObject({ ok: false, failure: { kind: 'local', code: 'SETTLE_REFUSED' } });
    expect(h.economy.completes()).toEqual([]);

    // 坐稳（场景用 leaseSeated 核实后调 confirmArrival）：issued → active，票到工位
    expect(h.session.confirmArrival()).toBe(true);
    expect(h.session.stage()).toBe('active');
    expect(h.host.queueManager.getTicket('hair_salon', record.queueTicketId!)!.status).toBe('serving');

    // 选错卡片：记一次答错（不自动提示），不提交 advance
    const wrongId = task.order.steps[0]!.options.find((o) => o.serviceId !== task.order.steps[0]!.service.id)!.serviceId;
    expect(await h.session.performStep(wrongId)).toBe(false);
    expect(h.session.attemptCounts().wrongCount).toBe(1);
    expect(h.economy.advances()).toEqual([]);

    // 选对：提交 advance_service_work（步骤序号与服务 ID 服务端逐步验收）；动画走完才更新渐进外观与步骤
    expect(await h.session.performStep(task.order.steps[0]!.service.id)).toBe(true);
    expect(h.economy.advances()).toEqual([{ commandId: `advance_${task.taskId}_0`, operationId: null, command: { kind: 'advance_service_work', taskId: 'swt_1', stepIndex: 0, serviceId: task.order.steps[0]!.service.id } }]);
    expect(h.session.task!.stepIndex).toBe(0);
    tick(h, 1500);
    expect(h.session.task!.stepIndex).toBe(1);
    expect(h.session.stage()).toBe('ready');
    expect(h.log.checkouts).toEqual([task.taskId]);
    expect(noticeTypes(h.log)).toEqual(['issued', 'advanceFailed', 'arrived', 'stepAdvanced']);

    // 结算：complete_service_work，找零 / independent / hintsUsed 随 payload（听力答错一次 → 不算独立完成）
    const result = await h.session.settle({ commandId: 'cmd_counter_1' });
    expect(result.ok).toBe(true);
    // 美容院业务记在 service_work_tasks 自己的表里：不绑定 shop_operations，operationId 必须为 null
    // （否则真实服务端按业务记录校验会 409 OPERATION_MISMATCH「没有找到这笔业务」；工单号在 command.taskId）
    expect(h.economy.completes()).toEqual([
      {
        commandId: 'cmd_counter_1',
        operationId: null,
        command: { kind: 'complete_service_work', taskId: 'swt_1', changeGiven: task.serverTask!.expectedChange, independent: false, hintsUsed: 0 },
      },
    ]);
    expect(result.ok && result.receipt).toMatchObject({ taskId: task.taskId, authoritative: true, stage: 'settled', rewardCoins: 12, serverRevision: 7 });
    // 结算后：工单从内核与记忆里清掉，票办结；释放按逆序：动作锁 → 工位 → 顾客（走出门口，不瞬移）
    expect(h.session.task).toBeNull();
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.host.queueManager.getTicket('hair_salon', record.queueTicketId!)!.status).toBe('completed');
    expect(h.host.resources.listOpenBundles()).toEqual([]);
    expect([...h.log.locks, ...h.log.stations, ...h.log.departs]).toEqual([task.taskId, task.taskId, task.taskId]);
    expect(h.log.locks[0]).toBe(task.taskId);
    expect(h.log.stations[0]).toBe(task.taskId);
    expect(h.log.departs).toEqual([task.taskId]);
    expect(h.log.leaves).toEqual([]);
    expect(noticeTypes(h.log).at(-1)).toBe('settled');
    expect(recallSalonWorkTask('c1')).toBeNull();
    expect(h.economy.completes()).toHaveLength(1);
  });

  it('三个岗位：各自的工位 / 目录 / 订单服务区（发型师在理发椅、美容师在美容椅；服务区不越岗）', async () => {
    for (const [role, seat] of [
      ['wash_assistant', 'seat_wash'],
      ['hair_stylist', 'seat_style'],
      ['makeup_artist', 'seat_makeup'],
    ] as const) {
      const h = harness();
      const task = await h.session.start(role);
      expect(task).not.toBeNull();
      expect(h.host.getWorkOrder(task!.taskId)).toMatchObject({ roleId: role, stationId: seat });
      expect(h.economy.issues()[0]!.command).toMatchObject({ kind: 'issue_service_work', role, npcId: task!.npcId });
      // 订单的每一步都在这个岗位能做主的服务区里（与服务端 roleAllowsService 同一条规则）
      const zones = new Set(task!.order.steps.map((s) => s.service.zone));
      if (role === 'wash_assistant') expect([...zones]).toEqual(['wash']);
      if (role === 'hair_stylist') for (const z of zones) expect(['wash', 'style', 'color']).toContain(z);
      if (role === 'makeup_artist') expect([...zones]).toEqual(['makeup']);
      h.scope.dispose();
    }
  });

  it('两步订单：最后一步验收前不能结算；第二步验收后就绪、顾客去收银台、结算只发一次 complete', async () => {
    const h = harness({ levelOf: () => 2 });
    const task = await h.session.start('wash_assistant');
    expect(task).not.toBeNull();
    if (!task) return;
    expect(task.order.steps.length).toBeGreaterThanOrEqual(2);
    h.session.greet();
    expect(h.log.seats).toEqual([`${task.taskId}:${task.order.steps[0]!.service.zone}`]);
    h.session.confirmArrival();
    await doCurrentStep(h);
    expect(h.session.stage()).toBe('active');
    // 还没到就绪：结算被内核挡住，什么都没发
    const early = await h.session.settle({ quiet: true });
    expect(early).toMatchObject({ ok: false, failure: { kind: 'local', code: 'SETTLE_REFUSED' } });
    expect(h.economy.completes()).toEqual([]);
    // 第一步验收后顾客去下一步的服务椅
    expect(h.log.seats.length).toBe(2);
    await doCurrentStep(h);
    expect(h.session.stage()).toBe('ready');
    expect(h.log.checkouts).toEqual([task.taskId]);
    const result = await h.session.settle({ commandId: 'cmd_two_step' });
    expect(result.ok).toBe(true);
    expect(h.economy.completes()).toHaveLength(1);
    expect(h.economy.advances()).toHaveLength(2);
    expect(h.session.task).toBeNull();
  });

  it('取消路径：取消当前工单发真实的 cancel_service_work（服务端工单号）；渐进外观还原；顾客立即离场；释放逆序', async () => {
    const h = harness({ levelOf: () => 2 });
    const task = await h.session.start('hair_stylist');
    expect(task).not.toBeNull();
    if (!task) return;
    h.session.confirmArrival();
    await doCurrentStep(h);
    // 已经验收一步：渐进外观顶着她（半成品妆发）
    const overlayKeys = Object.keys(task.tempOverlay);
    expect(overlayKeys.length).toBeGreaterThan(0);
    expect(h.host.resources.getBundle(task.taskId)?.previewAppearanceOverride?.appliedKeys).toEqual(overlayKeys);
    await h.session.cancel('cancelled');
    expect(h.economy.cancels()).toEqual([{ commandId: `cancel_swt_1`, operationId: null, command: { kind: 'cancel_service_work', taskId: 'swt_1' } }]);
    expect(h.session.task).toBeNull();
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.host.resources.listOpenBundles()).toEqual([]);
    // 渐进外观被回滚链还原（先还原预览，再逆序释放占用）
    expect(h.log.previews).toEqual([`${task.npcId}:${task.taskId}`]);
    expect([h.log.locks[0], h.log.stations[0], h.log.leaves[0]]).toEqual([task.taskId, task.taskId, task.taskId]);
    expect(h.log.departs).toEqual([]);
    expect(noticeTypes(h.log).at(-1)).toBe('ended');
    expect(h.log.notices.at(-1)).toMatchObject({ type: 'ended', reason: 'cancelled' });
  });

  it('没有顾客能来时：noCustomer 通知（场景播 "No customers right now."），什么都不签发', async () => {
    const h = harness({ pool: [] });
    expect(await h.session.start('wash_assistant')).toBeNull();
    expect(h.log.notices).toEqual([{ type: 'noCustomer', role: 'wash_assistant' }]);
    expect(h.economy.sent).toEqual([]);
    expect(h.host.listWorkOrders()).toEqual([]);
  });

  it('顾客没借到（进场失败）：取消刚签的工单（发 cancel_service_work），不留下手上的任务', async () => {
    const h = harness({ enterResult: false });
    expect(await h.session.start('wash_assistant')).toBeNull();
    expect(h.economy.issues()).toHaveLength(1);
    expect(h.economy.cancels()).toEqual([{ commandId: 'cancel_swt_1', operationId: null, command: { kind: 'cancel_service_work', taskId: 'swt_1' } }]);
    expect(h.log.notices.map((n) => n.type)).toEqual(['ended', 'issueFailed']);
    expect(h.log.notices.at(-1)).toMatchObject({ type: 'issueFailed', failure: { kind: 'local', code: 'CUSTOMER_GONE' } });
    expect(h.session.task).toBeNull();
    expect(h.host.listWorkOrders()).toEqual([]);
  });

  it('内核守卫（打烊后接单）：工单没签发出来，什么都不发', async () => {
    const h = harness();
    h.host.syncFromVisit({ serverTimeMs: CLOSED_AT });
    expect(await h.session.start('wash_assistant')).toBeNull();
    expect(h.log.notices).toMatchObject([{ type: 'issueFailed', role: 'wash_assistant', failure: { kind: 'local', code: 'START_REFUSED', messageZh: expect.stringContaining('closed') } }]);
    expect(h.economy.sent).toEqual([]);
    expect(h.host.listWorkOrders()).toEqual([]);
  });
});

describe('59 美容院场景接入：复用的服务端工单（SUP-1，59 号缺陷 3）', () => {
  it('issue 返回 reused：本地刚生成的订单作废，按服务端工单的 npcId / role / 步骤接回；只剩一张内核工单', async () => {
    const h = harness();
    // 服务端已有另一张：lily 的发型师工单，15 款发型里的波波头已验收、发色没做
    const serverTask = makeSalonDto({ taskId: 'swt_reused', role: 'hair_stylist', npcId: 'lily', serviceIds: ['svc:hair_bob', 'svc:hairc_strawberry'], doneCount: 1 });
    h.economy.reuseTask = serverTask;
    // 本地本想为 claire 签一张洗护工单
    const task = await h.session.start('wash_assistant');
    expect(task).not.toBeNull();
    if (!task) return;
    expect(h.economy.issues()).toHaveLength(1);
    // 接回的是服务端那张：npcId / role / 步骤 / 进度全部照服务端
    expect(task).toMatchObject({ taskId: 'swt_reused', role: 'hair_stylist', npcId: 'lily', stepIndex: 1, serverTaskId: 'swt_reused' });
    expect(task.order.steps.map((s) => [s.service.id, s.done])).toEqual([
      ['svc:hair_bob', true],
      ['svc:hairc_strawberry', false],
    ]);
    // 渐进外观按已验收的那步重建
    expect(task.tempOverlay).toEqual({ hairStyle: 'hair_bob' });
    // 本地刚签的那张（claire / 洗护）只清了内存态：没有第二张内核工单、没有第二张票，也不向服务端发取消
    expect(h.host.listWorkOrders().map((r) => r.taskId)).toEqual(['swt_reused']);
    expect(h.host.getWorkOrder('swt_reused')).toMatchObject({ customerId: 'lily', roleId: 'hair_stylist', authoritativeStage: 'issued' });
    expect(h.host.queueManager.listTickets('hair_salon').filter((t) => t.status !== 'cancelled')).toHaveLength(1);
    expect(h.economy.cancels()).toEqual([]);
    expect(noticeTypes(h.log)).toEqual(['adopted']);
    expect(h.log.enters).toEqual(['lily:swt_reused']);
    // 接着把剩下的做完：advance 按服务端的步骤序号继续，结算用服务端工单号
    h.session.confirmArrival();
    expect(await h.session.performStep('svc:hairc_strawberry')).toBe(true);
    tick(h, 1500);
    expect(h.session.stage()).toBe('ready');
    const settled = await h.session.settle({ commandId: 'cmd_reused' });
    expect(settled.ok).toBe(true);
    expect(h.economy.advances()).toEqual([{ commandId: 'advance_swt_reused_1', operationId: null, command: { kind: 'advance_service_work', taskId: 'swt_reused', stepIndex: 1, serviceId: 'svc:hairc_strawberry' } }]);
    expect(h.economy.completes()[0]!.command).toMatchObject({ kind: 'complete_service_work', taskId: 'swt_reused' });
  });
});

describe('59 美容院场景接入：进店恢复（补充 1）', () => {
  const PROJECTION_STATUS = { source: 'service_work_tasks' as const };

  it('同一次页面会话里接过的工单：切图后重进店按「顾客重新走进店」恢复（issued），订单内容 / 步骤进度原样接回，渐进外观按已验收步骤重建', async () => {
    const first = harness({ levelOf: () => 2 });
    const task = await first.session.start('hair_stylist');
    expect(task).not.toBeNull();
    if (!task) return;
    first.session.confirmArrival();
    await doCurrentStep(first);
    expect(task.stepIndex).toBe(1);
    const overlayBefore = { ...task.tempOverlay };
    expect(Object.keys(overlayBefore).length).toBeGreaterThan(0);
    // 离开美容院（切图：scope 销毁 → 宿主离场回滚，服务端任务保留）：渐进外观还原、顾客立即结束租约
    first.scope.dispose();
    expect(first.log.previews).toEqual([`${task.npcId}:${task.taskId}`]);
    expect(first.log.leaves).toEqual([task.taskId]);
    expect(recallSalonWorkTask('c1')?.taskId).toBe(task.taskId);

    // 重新进店：新的场景 = 新的宿主 / 适配器 / 会话；记忆还在
    const second = harness();
    // 服务端台账里本来就有这张工单（恢复时不再 issue，后续 advance 直接按服务端工单号推进）
    second.economy.seedTask(
      makeSalonDto({
        taskId: 'swt_1',
        role: 'hair_stylist',
        npcId: task.npcId,
        level: 2,
        serviceIds: task.order.steps.map((s) => s.service.id),
        doneCount: 1,
      }),
    );
    const visit = second.session.enrichVisit({
      serverTimeMs: OPEN_AT + 90_000,
      activeTasks: [
        {
          taskId: 'swt_1',
          venueId: 'hair_salon',
          serviceId: 'hair_stylist',
          stage: 'active',
          ...PROJECTION_STATUS,
          rawStatus: 'servicing',
          roleId: 'hair_stylist',
          customerId: task.npcId,
          issuedAtMs: OPEN_AT,
          expiresAtMs: OPEN_AT + 20 * 60_000,
          completedStepIds: [task.order.steps[0]!.service.id],
        },
      ],
    });
    // servicing → issued（顾客重新走进店，到位再推进）；票 waiting → called
    expect(visit.activeTasks).toEqual([expect.objectContaining({ taskId: 'swt_1', stage: 'issued', customerId: task.npcId })]);
    const result = second.host.rehydrateFromVisit(visit);
    expect(result.clock).toEqual({ accepted: true, serverNowMs: OPEN_AT + 90_000 });
    expect(result.tasks).toEqual([expect.objectContaining({ taskId: 'swt_1', ok: true })]);
    const record = second.host.getWorkOrder('swt_1')!;
    expect(record).toMatchObject({ rehydrated: true, authoritativeStage: 'issued', roleId: 'hair_stylist', customerId: task.npcId, stationId: 'seat_style' });
    // 会话接回：同一位顾客、同一份订单、步骤进度与渐进外观都在
    const adopted = second.session.task!;
    expect(adopted).not.toBe(task);
    expect(adopted).toMatchObject({ taskId: 'swt_1', role: 'hair_stylist', npcId: task.npcId, stepIndex: 1, serverTaskId: 'swt_1', contentLost: false });
    expect(adopted.order).toBe(task.order);
    expect(adopted.tempOverlay).toEqual(overlayBefore);
    expect(noticeTypes(second.log)).toEqual(['adopted']);
    expect(second.log.enters).toEqual([`${task.npcId}:swt_1`]);
    // 到位后继续剩下的步骤，结算用服务端工单号；这次的渐进外观同样挂回滚链
    second.session.confirmArrival();
    expect(second.session.stage()).toBe('active');
    await doCurrentStep(second);
    expect(second.session.stage()).toBe('ready');
    const settled = await second.session.settle({ commandId: 'cmd_reentry' });
    expect(settled.ok).toBe(true);
    expect(second.economy.completes()[0]!.command).toMatchObject({ kind: 'complete_service_work', taskId: 'swt_1' });
    expect(second.economy.issues()).toEqual([]);
  });

  it('服务端 ready_checkout 的工单恢复成 ready：顾客直接去收银台，可以结算；听力证据按已完成对待（不重复记）', async () => {
    const first = harness({ levelOf: () => 1 });
    const task = await first.session.start('wash_assistant');
    expect(task).not.toBeNull();
    if (!task) return;
    first.session.confirmArrival();
    await doCurrentStep(first);
    expect(first.session.stage()).toBe('ready');
    // 全部做完还没结算就离开
    first.scope.dispose();
    const evidenceCount = first.learning.evidence?.length ?? 0;
    expect(evidenceCount).toBe(1);

    const second = harness();
    const visit = second.session.enrichVisit({
      serverTimeMs: OPEN_AT + 90_000,
      activeTasks: [
        {
          taskId: 'swt_1',
          venueId: 'hair_salon',
          serviceId: 'wash_assistant',
          stage: 'ready',
          ...PROJECTION_STATUS,
          rawStatus: 'ready_checkout',
          roleId: 'wash_assistant',
          customerId: task.npcId,
          issuedAtMs: OPEN_AT,
          expiresAtMs: OPEN_AT + 20 * 60_000,
          completedStepIds: [task.order.steps[0]!.service.id, 'issue_service_work', 'advance_service_work'],
        },
      ],
    });
    expect(visit.activeTasks).toEqual([expect.objectContaining({ taskId: 'swt_1', stage: 'ready' })]);
    second.host.rehydrateFromVisit(visit);
    const record = second.host.getWorkOrder('swt_1')!;
    expect(record.authoritativeStage).toBe('ready');
    expect(record.completedStepIds).toContain('advance_service_work');
    const adopted = second.session.task!;
    expect(adopted).toMatchObject({ taskId: 'swt_1', stepIndex: task.order.steps.length, contentLost: false });
    // 听力证据已经在上一段记过（同一个稳定证据 ID）：恢复的编排器不会重记
    expect(second.learning.evidence?.length ?? 0).toBe(0);
    const settled = await second.session.settle({ commandId: 'cmd_ready_reentry' });
    expect(settled.ok).toBe(true);
    expect(second.economy.advances()).toEqual([]);
    expect(second.economy.completes()).toHaveLength(1);
  });

  it('刷新页面后恢复：提示句 / 候选卡等经济投影的 DTO 到了再水合（serviceWork 的内容来源）；投影里没有这张就放下不接', async () => {
    forgetSalonWorkTask('c1');
    const h = harness();
    const projection = {
      taskId: 'swt_reload',
      venueId: 'hair_salon' as const,
      serviceId: 'hair_stylist',
      stage: 'active' as const,
      ...PROJECTION_STATUS,
      rawStatus: 'servicing',
      roleId: 'hair_stylist' as const,
      customerId: 'lily',
      issuedAtMs: OPEN_AT,
      expiresAtMs: OPEN_AT + 20 * 60_000,
      completedStepIds: ['svc:hair_bob'],
    };
    const visit = h.session.enrichVisit({ serverTimeMs: OPEN_AT + 90_000, activeTasks: [projection] });
    // 内容要等 DTO：答复里不带这张，宿主先不水合
    expect(visit.activeTasks ?? []).toEqual([]);
    const pending = h.host.rehydrateFromVisit(visit);
    expect(pending.tasks).toEqual([]);
    expect(h.session.task).toBeNull();
    // 投影里没有这张（刚结算 / 刚过期）：放下不接
    h.session.applyServerTaskProjection(null);
    expect(h.session.task).toBeNull();
    expect(h.host.listWorkOrders()).toEqual([]);

    // 再来一次：这次 DTO 到了——提示句 / 候选卡用工单号派生的种子确定性重建，步骤 / 总价 / 付款袋是 DTO 原值
    const dto = makeSalonDto({ taskId: 'swt_reload', role: 'hair_stylist', npcId: 'lily', serviceIds: ['svc:hair_bob', 'svc:hairc_strawberry'], doneCount: 1 });
    h.economy.seedTask(dto); // 服务端台账里本来就有这张工单（刷新后从投影拿到 DTO）
    const visit2 = h.session.enrichVisit({ serverTimeMs: OPEN_AT + 100_000, activeTasks: [projection] });
    expect(visit2.activeTasks ?? []).toEqual([]);
    h.session.applyServerTaskProjection(dto);
    const adopted = h.session.task!;
    expect(adopted).toMatchObject({ taskId: 'swt_reload', role: 'hair_stylist', npcId: 'lily', stepIndex: 1, contentLost: false, serverTaskId: 'swt_reload' });
    expect(adopted.order).toEqual(salonOrderViewFromServerTask(dto));
    expect(adopted.order.promptEn.length).toBeGreaterThan(0);
    expect(adopted.order.total).toBe(dto.total);
    expect(adopted.order.expectedChange).toBe(dto.expectedChange);
    expect(adopted.tempOverlay).toEqual({ hairStyle: 'hair_bob' });
    expect(noticeTypes(h.log)).toEqual(['adopted']);
    // 到位后接着做剩下的，结算用服务端工单号
    h.session.confirmArrival();
    await doCurrentStep(h);
    const settled = await h.session.settle({ commandId: 'cmd_reload' });
    expect(settled.ok).toBe(true);
    expect(h.economy.completes()[0]!.command).toMatchObject({ kind: 'complete_service_work', taskId: 'swt_reload', changeGiven: dto.expectedChange });
  });

  it('内容拿不回来（DTO 里的服务 ID 不在目录里）：按「只能取消」接回——不推进、不结算，取消发 cancel_service_work', async () => {
    forgetSalonWorkTask('c1');
    const h = harness();
    const dto = makeSalonDto({ taskId: 'swt_broken', role: 'wash_assistant', npcId: 'lily', serviceIds: ['wash_bubble'] });
    const broken: ServiceWorkTaskDto = { ...dto, steps: [{ index: 0, serviceId: 'svc:does_not_exist', zone: 'wash', actionKind: 'brush', price: 4, done: false }] };
    h.session.enrichVisit({
      serverTimeMs: OPEN_AT + 90_000,
      activeTasks: [{ taskId: 'swt_broken', venueId: 'hair_salon' as const, serviceId: 'wash_assistant', stage: 'active', ...PROJECTION_STATUS, rawStatus: 'servicing', roleId: 'wash_assistant', customerId: 'lily', issuedAtMs: OPEN_AT, expiresAtMs: OPEN_AT + 20 * 60_000 }],
    });
    h.session.applyServerTaskProjection(broken);
    const lost = h.session.task!;
    expect(lost).toMatchObject({ taskId: 'swt_broken', contentLost: true });
    expect(h.log.notices).toEqual([{ type: 'adopted', task: lost }]);
    expect(await h.session.performStep('wash_bubble')).toBe(false);
    const settled = await h.session.settle({ quiet: true });
    expect(settled).toMatchObject({ ok: false, failure: { kind: 'local', code: 'NO_CONTENT' } });
    await h.session.cancel('cancelled');
    expect(h.economy.cancels()).toEqual([{ commandId: 'cancel_swt_broken', operationId: null, command: { kind: 'cancel_service_work', taskId: 'swt_broken' } }]);
    expect(h.session.task).toBeNull();
  });

  it('过期的工单按服务端时钟被宿主跳过，不接回', async () => {
    forgetSalonWorkTask('c1');
    const h = harness();
    const result = h.host.rehydrateFromVisit({
      serverTimeMs: OPEN_AT + 30 * 60_000,
      activeTasks: [
        { taskId: 'swt_old', venueId: 'hair_salon' as const, serviceId: 'wash_assistant', stage: 'active', ...PROJECTION_STATUS, rawStatus: 'servicing', roleId: 'wash_assistant', customerId: 'lily', issuedAtMs: OPEN_AT, expiresAtMs: OPEN_AT + 20 * 60_000 },
      ],
    });
    expect(result.tasks).toEqual([{ taskId: 'swt_old', ok: false, reason: 'expired', message: expect.stringContaining('expired') }]);
    expect(h.session.task).toBeNull();
  });
});

describe('59 美容院场景接入：渐进外观绑在回滚链上（SUP-2）', () => {
  it('取消 / 切图 / 打烊 / 被接管：渐进外观都按逆序还原（她不会顶着半成品妆发回小镇）；结算才转正', async () => {
    // 取消
    const byCancel = harness({ levelOf: () => 2 });
    const t1 = await byCancel.session.start('hair_stylist');
    byCancel.session.confirmArrival();
    await doCurrentStep(byCancel);
    const keys = Object.keys(t1!.tempOverlay);
    expect(keys.length).toBeGreaterThan(0);
    await byCancel.session.cancel('cancelled');
    expect(t1!.tempOverlay).toEqual({});
    expect(byCancel.log.previews).toEqual([`${t1!.npcId}:${t1!.taskId}`]);

    // 切图（scope 销毁 → 宿主离场回滚 scene_exit）
    const byExit = harness({ levelOf: () => 2 });
    const t2 = await byExit.session.start('hair_stylist');
    byExit.session.confirmArrival();
    await doCurrentStep(byExit);
    byExit.scope.dispose();
    expect(t2!.tempOverlay).toEqual({});
    expect(byExit.log.previews).toEqual([`${t2!.npcId}:${t2!.taskId}`]);
    expect(byExit.log.leaves).toEqual([t2!.taskId]);

    // 被接管（营业会话层调 close('takeover')）
    const byTakeover = harness({ levelOf: () => 2 });
    const t3 = await byTakeover.session.start('hair_stylist');
    byTakeover.session.confirmArrival();
    await doCurrentStep(byTakeover);
    byTakeover.session.close('takeover');
    expect(t3!.tempOverlay).toEqual({});
    expect(byTakeover.log.previews).toEqual([`${t3!.npcId}:${t3!.taskId}`]);
    expect(byTakeover.host.closedReason).toBe('takeover');
    expect(byTakeover.log.notices.at(-1)).toMatchObject({ type: 'ended', reason: 'takeover' });

    // 结算：预览转正（不还原），已验收的外观留下（服务端在 complete_service_work 里持久化 NPC 覆盖）
    const bySettle = harness({ levelOf: () => 1 });
    const t4 = await bySettle.session.start('hair_stylist');
    bySettle.session.confirmArrival();
    await doCurrentStep(bySettle);
    const settled = await bySettle.session.settle({ commandId: 'cmd_keep_look' });
    expect(settled.ok).toBe(true);
    expect(Object.keys(t4!.tempOverlay).length).toBeGreaterThan(0);
    expect(bySettle.log.previews).toEqual([]);
    // 转正后的释放按逆序：动作锁 → 工位 → 顾客（预览效果在占用之前结案，不回滚）
    expect(bySettle.log.locks.length + bySettle.log.stations.length + bySettle.log.departs.length).toBe(3);
  });
});

describe('59 美容院场景接入：听力证据只记一次（ED-ORCH）与提示级别（ED-HINT）', () => {
  it('听力证据在全部步骤验收通过时记一次：稳定证据 ID（角色 / 任务 / 步骤 / 维度 / 尝试序号），重复提交与重放都不重记', async () => {
    const h = harness({ levelOf: () => 1 });
    const task = await h.session.start('wash_assistant');
    expect(task).not.toBeNull();
    if (!task) return;
    h.session.confirmArrival();
    await doCurrentStep(h);
    const evidenceId = learningEvidenceId({ characterId: 'c1', taskId: task.taskId, stepId: 'advance_service_work', dimension: 'english_listen', attemptNo: 1 });
    expect(h.learning.evidence ?? []).toHaveLength(1);
    expect(h.learning.evidence![0]).toMatchObject({ instanceId: evidenceId, activityId: 'english', firstAttempt: true });
    expect(h.learning.skills['en.service']).toMatchObject({ independent: 1, hinted: 0, skipped: 0 });
    const masteryAfter = structuredClone(h.mastery);
    // 同一学习事件再交十次：内核幂等（一步只记一次），编排器返回 duplicate，证据仍是一条
    for (let i = 0; i < 10; i += 1) {
      const again = h.orchestrator.completeLearningStep(task.taskId, 'advance_service_work');
      expect(again).toMatchObject({ committed: false, duplicate: true, evidenceId });
    }
    expect(h.learning.evidence ?? []).toHaveLength(1);
    expect(h.mastery).toEqual(masteryAfter);

    // 刷新（新编排器读同一份学习记录）：offer 看到内核已完成 → 证据已记过，标 deduped，不重记
    const replay = harness();
    const orchestrator2 = new LearningTaskOrchestrator({ characterId: 'c1', runtime: replay.host.runtime, learning: h.learning, mastery: h.mastery, domainEventBus: { publish: () => true } });
    replay.host.rehydrateFromServer({
      taskId: task.taskId,
      venueId: 'hair_salon',
      serviceId: 'wash_assistant',
      stage: 'ready',
      source: 'service_work_tasks',
      rawStatus: 'ready_checkout',
      roleId: 'wash_assistant',
      customerId: task.npcId,
      issuedAtMs: OPEN_AT,
      completedStepIds: ['advance_service_work'],
    });
    const attempts = orchestrator2.offer(task.taskId);
    const english = attempts.find((a) => a.stepId === 'advance_service_work')!;
    expect(english).toMatchObject({ state: 'evidenced', deduped: true });
    const dup = orchestrator2.completeLearningStep(task.taskId, 'advance_service_work');
    expect(dup).toMatchObject({ committed: false, duplicate: true });
    expect(h.learning.evidence ?? []).toHaveLength(1);
  });

  it('提示级别与今天一致：L1 双语可见不能要提示；L2 英文可见 + 一次中文提示；L3 先听，两次提示逐级解锁英文 / 中文；答错不自动提示', async () => {
    const l1 = harness({ levelOf: (d) => (d === 'english_listen' ? 1 : 1) });
    const t1 = await l1.session.start('wash_assistant');
    expect(l1.session.visibility()).toEqual({ textVisible: true, zhVisible: true });
    expect(l1.session.requestHint()).toMatchObject({ ok: false, reason: 'not-allowed' });
    void t1;

    const l2 = harness({ levelOf: (d) => (d === 'english_listen' ? 2 : 1) });
    await l2.session.start('wash_assistant');
    expect(l2.session.visibility()).toEqual({ textVisible: true, zhVisible: false });
    expect(l2.session.requestHint()).toMatchObject({ ok: true, hintLevel: 1, unlocked: 'zh' });
    expect(l2.session.visibility()).toEqual({ textVisible: true, zhVisible: true });
    expect(l2.session.requestHint()).toMatchObject({ ok: false, reason: 'exhausted' });

    const l3 = harness({ levelOf: (d) => (d === 'english_listen' ? 3 : 1) });
    const t3 = await l3.session.start('wash_assistant');
    expect(l3.session.visibility()).toEqual({ textVisible: false, zhVisible: false });
    expect(l3.session.requestHint()).toMatchObject({ ok: true, hintLevel: 1, unlocked: 'en' });
    expect(l3.session.visibility()).toEqual({ textVisible: true, zhVisible: false });
    expect(l3.session.requestHint()).toMatchObject({ ok: true, hintLevel: 2, unlocked: 'zh' });
    expect(l3.session.visibility()).toEqual({ textVisible: true, zhVisible: true });
    expect(l3.session.requestHint()).toMatchObject({ ok: false, reason: 'exhausted' });
    // 答错只记次数，不自动给提示（L3 零答案泄漏）
    l3.session.confirmArrival();
    const wrongId = t3!.order.steps[0]!.options.find((o) => o.serviceId !== t3!.order.steps[0]!.service.id)!.serviceId;
    expect(await l3.session.performStep(wrongId)).toBe(false);
    expect(l3.session.attemptCounts()).toMatchObject({ wrongCount: 1, hintsUsed: 2, hintLevel: 2 });

    // 候选卡片不含任何正确答案标记（防读屏 / DOM 泄露）：字段白名单、目标恰好在其中且只出现一次
    for (const step of t3!.order.steps) {
      for (const opt of step.options) {
        expect(Object.keys(opt).sort()).toEqual(['en', 'icon', 'serviceId', 'targetId', 'targetKind', 'zh', 'zone'].sort());
      }
      expect(step.options.filter((o) => o.serviceId === step.service.id)).toHaveLength(1);
    }
  });
});

describe('59 美容院场景接入：单顾客队列与 20 轮连续接待（Q-SINGLE / T-U59-03）', () => {
  it('单顾客：前一位没离场，后一位只在队里等着（不被叫号）；前一位办结才轮到后一位', async () => {
    const h = harness();
    const taskA = await h.session.start('wash_assistant');
    expect(taskA).not.toBeNull();
    if (!taskA) return;
    // 手动再排一张（场景单任务槽不会真这么干，这里钉队列策略本身）
    const ticketB = h.host.queueManager.enqueue({ venueId: 'hair_salon', actorRef: 'lily', serviceId: 'wash_assistant', policy: 'single_customer' });
    expect(ticketB.status).toBe('waiting');
    h.session.confirmArrival();
    tick(h, 3000);
    expect(h.host.queueManager.getTicket('hair_salon', ticketB.ticketId)!.status).toBe('waiting');
    await doCurrentStep(h);
    const settled = await h.session.settle({ commandId: 'cmd_queue_a' });
    expect(settled.ok).toBe(true);
    // 前一位办结离场后，后一位立即被叫
    expect(h.host.queueManager.getTicket('hair_salon', ticketB.ticketId)!.status).toBe('called');
    // 被叫到的后一位占着场所的服务站位（与 doc59Queue 的单顾客契约同一条）；前一位的站位已释放
    expect(h.host.queueManager.occupancy('hair_salon')).toEqual({ seat_style: [ticketB.ticketId] });
    expect(h.host.queueManager.occupancy('hair_salon').seat_style).not.toContain(taskA.taskId);
  });

  it('20 轮连续接待：每轮签发 → 到位 → 验收 → 结算；顾客一位一位来；资源计数回到基线', async () => {
    const h = harness({ pool: ['claire', 'lily', 'ethan', 'lin', 'lucas', 'chloe', 'timmy', 'nora'] });
    const events: string[] = [];
    for (let round = 0; round < 20; round += 1) {
      const npc = ['claire', 'lily', 'ethan', 'lin'][round % 4]!;
      h.pool.splice(0, h.pool.length, npc);
      const task = await h.session.start('wash_assistant');
      expect(task, `round ${round}`).not.toBeNull();
      if (!task) return;
      expect(task.npcId).toBe(npc);
      events.push(`enter:${npc}`);
      h.session.confirmArrival();
      await doCurrentStep(h);
      const settled = await h.session.settle();
      expect(settled.ok, `round ${round}`).toBe(true);
      events.push(`depart:${npc}`);
      // 每一轮结束：没有未结的资源包、没有占着的工位、没有挂着的计时器
      expect(h.host.resources.listOpenBundles(), `round ${round}`).toEqual([]);
      expect(h.host.queueManager.occupancy('hair_salon'), `round ${round}`).toEqual({});
      expect(h.host.queueManager.pendingTimerCount(), `round ${round}`).toBe(0);
      expect(h.host.listWorkOrders(), `round ${round}`).toEqual([]);
    }
    // 顾客严格一位一位来：enter 与 depart 交替（同一位居民连续两单也是先离场再进场）
    expect(events).toEqual(Array.from({ length: 20 }, (_, i) => [`enter:${['claire', 'lily', 'ethan', 'lin'][i % 4]}`, `depart:${['claire', 'lily', 'ethan', 'lin'][i % 4]}`]).flat());
    expect(h.economy.issues()).toHaveLength(20);
    expect(h.economy.completes()).toHaveLength(20);
    expect(h.economy.advances()).toHaveLength(20);
    expect(h.log.enters).toHaveLength(20);
    expect(h.log.departs).toHaveLength(20);
    expect(h.log.leaves).toEqual([]);
    expect(h.log.locks).toHaveLength(20);
    expect(h.log.stations).toHaveLength(20);
    expect(h.learning.evidence ?? []).toHaveLength(20);
    expect(new Set((h.learning.evidence ?? []).map((e) => e.instanceId)).size).toBe(20);
  });
});

describe('59 美容院场景接入：可见时钟与服务动画计时（SUP-3 / H-TIME）', () => {
  it('页面隐藏时服务动画冻结：隐藏中 tick 不推进可见时钟、不完成这一步；恢复可见后才走完', async () => {
    const h = harness();
    const task = await h.session.start('wash_assistant');
    expect(task).not.toBeNull();
    h.session.confirmArrival();
    expect(await h.session.performStep(task!.order.steps[0]!.service.id)).toBe(true);
    const visibleBefore = h.host.visibleClock.elapsedMs();
    // 藏起来：可见时钟冻结，动画不走、这一步不完成；墙钟照走
    h.doc.visibilityState = 'hidden';
    h.doc.hidden = true;
    h.doc.dispatchEvent(new Event('visibilitychange'));
    h.host.tick(3000, OPEN_AT + 3_600_000 + 3000);
    expect(h.session.task!.stepIndex).toBe(0);
    expect(h.host.visibleClock.elapsedMs()).toBe(visibleBefore);
    expect(noticeTypes(h.log)).not.toContain('stepAdvanced');
    // 恢复可见：动画接着走完
    h.doc.visibilityState = 'visible';
    h.doc.hidden = false;
    h.doc.dispatchEvent(new Event('visibilitychange'));
    h.host.tick(1500, OPEN_AT + 3_600_000 + 4500);
    expect(h.session.task!.stepIndex).toBe(1);
    expect(noticeTypes(h.log)).toContain('stepAdvanced');
  });

  it('打烊文案的分钟数：给 minutesUntilNextOpen 的是当日分钟（venueMinuteOfDay），不是 epoch 毫秒（59 号缺陷 1 的回归钉）', () => {
    // 22:00 已打烊：距明早 08:00 开门 600 分钟；旧写法传 epoch 毫秒会得到一个巨大的负数
    expect(venueMinuteOfDay(CLOSED_AT)).toBe(22 * 60);
    expect(minutesUntilNextOpen('hair_salon', venueMinuteOfDay(CLOSED_AT))).toBe(600);
    expect(minutesUntilNextOpen('hair_salon', CLOSED_AT)).not.toBe(600);
    // 营业表中只有这一份营业时间（H-SOURCE：不手抄 08:00–21:00）
    expect(VENUE_HOURS.hair_salon).toEqual({ openMinute: 480, closeMinute: 1260 });
  });

  it('回小镇的返回目标是门口（成对门户的落点），不是立面左下角（59 号缺陷 2 的回归钉）', () => {
    const salon = townBuildingById('hair_salon')!;
    expect(portalReturnTargetOf('hair_salon', BEAUTY_PORTALS.entry.id)).toEqual({
      returnScene: 'town',
      buildingId: 'hair_salon',
      x: salon.door.x,
      y: buildingBaseY(salon) + 62,
      zoneId: 'home_lane',
    });
  });
});

describe('59 美容院场景接入：失败分类（§5.3）', () => {
  it('结果未知 = retryable / offline：工单留在 ready、句柄保留、不本地发薪；同一 commandId 重试成功，服务端按 commandId 幂等重放', async () => {
    const unknownCodes: Array<[string, boolean, boolean]> = [
      ['IN_FLIGHT', true, false],
      ['OFFLINE', true, true],
      ['NETWORK_TIMEOUT', true, false],
      ['UNKNOWN', true, false],
      ['SAVE_CONFLICT', true, false],
      ['TEMPORARY_UNAVAILABLE', true, false],
    ];
    for (const [code, retryable, offline] of unknownCodes) {
      expect(isUnknownBeautyEconomyResult(failureFor(code, retryable, offline)), code).toBe(true);
      const h = harness();
      await h.session.start('wash_assistant');
      h.session.confirmArrival();
      await doCurrentStep(h);
      expect(h.session.stage()).toBe('ready');
      h.economy.queue(gatewayFailure(code, retryable, offline));
      const first = await h.session.settle({ commandId: 'cmd_retry_1' });
      expect(first, code).toMatchObject({ ok: false, failure: { kind: 'unknown', code, retryable, offline } });
      // 工单还在 ready：句柄（服务端工单号）没丢，同一 commandId 再试；没有本地发薪
      expect(h.session.stage(), code).toBe('ready');
      expect(h.session.task!.serverTaskId, code).toBe('swt_1');
      expect(h.economy.completes(), code).toHaveLength(1);
      const second = await h.session.settle({ commandId: 'cmd_retry_1' });
      expect(second.ok, code).toBe(true);
      expect(h.economy.completes(), code).toHaveLength(2);
      expect(h.economy.completes()[1]!.commandId, code).toBe('cmd_retry_1');
      expect(h.session.task, code).toBeNull();
    }
  });

  it('终态拒绝（COMMAND_REJECTED 409 已结算 / NOT_FOUND 不存在 / CHARACTER_KICKED 被接管）：本地放掉、不重试；400 的 COMMAND_REJECTED（找零不对）不算终态', async () => {
    expect([...BEAUTY_WORK_TERMINAL_REJECT_CODES]).toEqual(['COMMAND_REJECTED', 'NOT_FOUND', 'CHARACTER_KICKED']);
    // 逐个对照 game-server/src/hair_salon/beauty.ts 真实会抛的拒绝码与 HTTP 状态
    const serverSrc = readFileSync(SERVER_BEAUTY_SRC, 'utf8');
    // CHARACTER_KICKED 由角色占锁守卫在 game-server/src/errors.ts 里抛出（economy 路由在进入美容命令前校验）
    const serverErrorsSrc = readFileSync(fileURLToPath(new URL('../../../../game-server/src/errors.ts', import.meta.url)), 'utf8');
    for (const code of BEAUTY_WORK_TERMINAL_REJECT_CODES) expect(serverSrc + serverErrorsSrc, code).toContain(`'${code}'`);
    expect(serverErrorsSrc).toContain("AppError('CHARACTER_KICKED', 409");
    expect(serverSrc).toContain("AppError('COMMAND_REJECTED', 409");
    expect(serverSrc).toContain("AppError('COMMAND_REJECTED', 400");
    for (const [code, status] of [
      ['COMMAND_REJECTED', 409],
      ['NOT_FOUND', 404],
      ['CHARACTER_KICKED', 409],
    ] as const) {
      expect(isTerminalBeautyWorkRejection({ code, status }), code).toBe(true);
      const h = harness();
      await h.session.start('wash_assistant');
      h.session.confirmArrival();
      await doCurrentStep(h);
      h.economy.queue(gatewayFailure(code, false, false, status));
      const res = await h.session.settle({ commandId: 'cmd_terminal', quiet: true });
      expect(res, code).toMatchObject({ ok: false, failure: { kind: 'terminal', code } });
      // 本地按逆序放掉（动作锁 → 工位 → 顾客立即离场），只发了那一条 complete，没有重试
      expect(h.session.task, code).toBeNull();
      expect(h.host.listWorkOrders(), code).toEqual([]);
      expect(h.economy.completes(), code).toHaveLength(1);
    }
    // 400 的 COMMAND_REJECTED（找零 / 步骤不对，业务还在）与其它明确拒绝：工单留在 ready，解决问题后再试
    expect(isTerminalBeautyWorkRejection({ code: 'COMMAND_REJECTED', status: 400 })).toBe(false);
    // 68 号起打烊准入收口到经济事务入口 game-server/src/economy/economy.ts，钱包容量仍在 beauty.ts 结算时校验
    const serverEconomySrc = readFileSync(fileURLToPath(new URL('../../../../game-server/src/economy/economy.ts', import.meta.url)), 'utf8');
    expect(serverSrc).toContain("'WALLET_CAPACITY_EXCEEDED'");
    expect(serverEconomySrc).toContain("AppError('SHOP_CLOSED', 409");
    for (const code of ['WALLET_CAPACITY_EXCEEDED', 'SHOP_CLOSED']) {
      expect(isTerminalBeautyWorkRejection({ code }), code).toBe(false);
    }
    const h = harness();
    await h.session.start('wash_assistant');
    h.session.confirmArrival();
    await doCurrentStep(h);
    h.economy.queue(gatewayFailure('COMMAND_REJECTED', false, false, 400));
    const res = await h.session.settle({ commandId: 'cmd_wrong_change', quiet: true });
    expect(res).toMatchObject({ ok: false, failure: { kind: 'rejected', code: 'COMMAND_REJECTED' } });
    expect(h.session.stage()).toBe('ready');
    expect(h.session.task!.serverTaskId).toBe('swt_1');
  });

  it('签发结果未知：什么都没占；下次点同一岗位原样重试（同 commandId、同顾客、同服务项）', async () => {
    const h = harness({ pool: ['lily', 'claire'] });
    h.economy.queue(gatewayFailure('NETWORK_TIMEOUT', true));
    expect(await h.session.start('wash_assistant')).toBeNull();
    expect(h.session.task).toBeNull();
    expect(h.host.listWorkOrders()).toEqual([]);
    expect(h.log.notices).toMatchObject([{ type: 'issueFailed', failure: { kind: 'unknown', code: 'NETWORK_TIMEOUT' } }]);
    const firstIssue = h.economy.issues()[0]!;
    // 重试同一岗位：同一张（同 commandId、同顾客、同服务项——即使候选池第一位已经换了人）
    h.pool.splice(0, h.pool.length, 'claire');
    const task = await h.session.start('wash_assistant');
    expect(task).not.toBeNull();
    expect(h.economy.issues()).toHaveLength(2);
    expect(h.economy.issues()[1]).toEqual(firstIssue);
    expect(task!.npcId).toBe('lily');
  });
});

describe('59 美容院场景接入：参与者申请与 worldNpcs 的真实租约（F03 / §4.1）', () => {
  it('按候选池顺序申请居民顾客：种类 / 岗位 / 资格策略记在句柄上；被借走的跳过；都不行 → NO_CANDIDATE', () => {
    const at = OPEN_AT;
    const svc = new WorldNpcService();
    svc.prewarm(['claire', 'lily']);
    const stops = [
      { mapId: 'hair_salon', anchorId: 'hs_entry_in', activity: 'leave' as const, facing: 'right' as const },
      { mapId: 'hair_salon', anchorId: 'hs_reception_customer', activity: 'queue' as const, facing: 'up' as const },
    ];
    const request = (taskId: string, candidates: readonly string[]) => ({
      venueId: 'hair_salon' as const,
      taskId,
      kind: 'resident_customer' as const,
      roleId: 'wash_assistant',
      eligiblePolicyId: 'hair_salon',
      candidates,
      stops,
      final: 'stay' as const,
    });
    // claire 被别的任务借走了：跳过她借 lily
    const first = svc.requestParticipant(request('swt_a', ['claire', 'lily']), at);
    expect(first).toMatchObject({ ok: true, handle: { npcId: 'claire', owner: 'hair_salon', taskId: 'swt_a', kind: 'resident_customer', roleId: 'wash_assistant' } });
    const second = svc.requestParticipant(request('swt_b', ['claire', 'lily']), at);
    expect(second).toMatchObject({ ok: true, handle: { npcId: 'lily', taskId: 'swt_b' } });
    // 都被借走了：NO_CANDIDATE（不复制同一NPC）
    expect(svc.requestParticipant(request('swt_c', ['claire', 'lily']), at)).toMatchObject({ ok: false, code: 'NO_CANDIDATE' });
    // 同任务重复申请幂等返回同一个句柄
    expect(svc.requestParticipant(request('swt_a', ['claire', 'lily']), at)).toMatchObject({ ok: true, handle: { npcId: 'claire', taskId: 'swt_a' } });
    // 员工不能当顾客：安娜是美容院在岗（leaseRoleOf 判 staff）
    expect(svc.requestParticipant(request('swt_d', ['anna']), at)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('资格策略对不上不借人（POLICY_MISMATCH）：地点登记了 participantPolicyId 后按它核对', () => {
    const salon = DEFAULT_LEASE_OWNERS.find((o) => o.id === 'hair_salon')!;
    // 场景接入时负责把美容院的人员资格策略登记上（与超市同一条）；这里先显式登记核对行为
    registerLeaseOwner({ ...salon, participantPolicyId: 'hair_salon' });
    const svc = new WorldNpcService();
    svc.prewarm(['claire']);
    const stops = [{ mapId: 'hair_salon', anchorId: 'hs_reception_customer', activity: 'queue' as const, facing: 'up' as const }];
    const base = { venueId: 'hair_salon' as const, kind: 'resident_customer' as const, roleId: 'wash_assistant', stops, final: 'stay' as const };
    expect(svc.requestParticipant({ ...base, taskId: 'swt_x', candidates: ['claire'], eligiblePolicyId: 'supermarket' }, OPEN_AT)).toMatchObject({ ok: false, code: 'POLICY_MISMATCH' });
    expect(svc.requestParticipant({ ...base, taskId: 'swt_x', candidates: ['claire'], eligiblePolicyId: 'hair_salon' }, OPEN_AT)).toMatchObject({ ok: true });
  });
});

describe('59 美容院场景接入：只读投影（FM-UI / F13）', () => {
  it('投影出岗位 / 顾客 / 步骤进度 / 双语 / 支付入口：状态槽先「等待接待」，到位后当前步骤，就绪后「可以结算」', async () => {
    const h = harness();
    const task = await h.session.start('wash_assistant');
    expect(task).not.toBeNull();
    if (!task) return;
    const read = () => projectService(h.host);
    const status = () => serviceStatusOf(read(), 'c1');
    // 刚签发：工单在投影里（岗位 / 顾客 / 阶段双语），票已叫号
    const p0 = read();
    expect(p0.venueId).toBe('hair_salon');
    expect(p0.open).toBe(true);
    expect(p0.workOrders).toHaveLength(1);
    expect(p0.workOrders[0]).toMatchObject({ taskId: task.taskId, role: { roleId: 'wash_assistant' }, customerId: task.npcId, authoritativeStage: 'issued', pay: { state: 'not_ready', canSettle: false } });
    expect(p0.workOrders[0]!.steps.map((s) => [s.stepId, s.done])).toEqual([
      ['issue_service_work', false],
      ['advance_service_work', false],
      ['complete_service_work', false],
    ]);
    expect(p0.workOrders[0]!.ticket).toMatchObject({ status: 'called', actorRef: task.npcId });
    expect(status()).not.toBeNull();
    h.session.confirmArrival();
    const p1 = read();
    expect(p1.workOrders[0]).toMatchObject({ authoritativeStage: 'active', currentStep: { stepId: 'advance_service_work' } });
    expect(status()!.en).toContain('Hair Assistant');
    expect(status()!.detailEn).toBe('Do one service step');
    await doCurrentStep(h);
    const p2 = read();
    expect(p2.workOrders[0]).toMatchObject({ authoritativeStage: 'ready', pay: { state: 'ready', canSettle: true, stationId: 'checkout_counter' } });
    expect(status()!.en).toContain('Ready to settle');
    await h.session.settle({ commandId: 'cmd_proj' });
    expect(read().workOrders).toEqual([]);
    expect(status()).toBeNull();
  });
});
