/**
 * 59 号 M5（§7.1 美容院四行 B-HS-CUST / B-HS-WASH / B-HS-STYLE / B-HS-MAKEUP、§7.2 FM-HS、§4.2 单顾客队列、
 * §5.1 工作流、补充 1 进店恢复与复用、补充 2 渐进外观回滚链）：星光美容院的生产场所适配器
 * （ServiceRegistry 里 hair_salon 那一家）与三个岗位的打工会话。
 *
 * 结算适配器就是场景原来发的那四条权威命令，payload 一个字段都没变：
 * - issue_service_work（领工单）：店铺、岗位、实名顾客、听力档、服务项、数学档；
 * - advance_service_work（推进一步）：服务端工单号、步骤序号、服务 ID（服务端按顺序逐步验收）；
 * - complete_service_work（收银结算）：服务端工单号、找零、是否独立完成 / 用了几次提示（工资只认回执的实发金额）；
 * - cancel_service_work（取消）：服务端工单号。美容院与超市不同，服务端有真实的取消命令。
 *
 * 「同一位角色一店只有一张活动工单」由服务端唯一索引守着：已有活动单时 issue_service_work 幂等返回原单（reused: true）。
 * 复用的那张 npcId / role / 步骤可能与本地刚生成的订单不同——会话检测 reused 后不再用本地订单，而是
 * 只清本地内存态（simulateSceneExit，不向服务端发取消：那张就是要接的），按服务端工单重新水合
 * （npcId / role / 已完成步骤全部照服务端），再让顾客重新走进店（59 号缺陷 3：以前场景无视 reused，
 * 继续驱动自己刚生成的本地订单，之后 advance 被拒或服务错人）。
 *
 * 进店恢复（补充 1）的内容来源：
 * - 同一次页面会话里接过的工单：会话记忆（rememberSalonWorkTask）里有完整订单（提示句 / 候选卡 / 渐进外观）；
 * - 刷新页面后：EconomyProjectionDto.serviceWork（ServiceWorkTaskDto 全量：步骤 / 总价 / 顾客付款袋 / 期望找零 / 工资档），
 *   提示句与候选卡用工单号派生的种子确定性重建（buildOrderPrompt / buildStepOptions 同一个生成器）；
 * - 两样都没有（投影拿不到 DTO）：这张工单没有内容可恢复，按「只能取消」处理（内容丢失的工单不推进、不结算）。
 *
 * 服务端原始状态 → 客户端内核阶段的映射：servicing（服务到一半）→ issued（顾客已经离场，重新走进店，到位再推进），
 * ready_checkout（服务全部做完）→ ready（收银台可以直接结算）；内核步骤完成表只在 ready 时补 advance_service_work
 * （就绪守卫认它），服务 ID 列表对内核只是信息（认不出的忽略，不会误判就绪）。
 *
 * 失败分类（§5.3「网络异常分清明确拒绝和结果未知」）：
 * - 结果未知 = retryable / offline（IN_FLIGHT / OFFLINE / NETWORK_TIMEOUT / UNKNOWN / SAVE_CONFLICT / TEMPORARY_UNAVAILABLE）：
 *   不清句柄、不重新签发、不本地发薪；同一 commandId 再试，服务端按 commandId 幂等重放；
 * - 服务端明确说这张工单不能再办：COMMAND_REJECTED 且不是 400（409 = 已结算 / 已取消 / 已超时；400 = 步骤顺序 / 找零不对，
 *   业务还在）、NOT_FOUND（凭据不存在）、CHARACTER_KICKED（被接管）：本地放掉，不重试；
 * - 其余明确拒绝（WALLET_CAPACITY_EXCEEDED 钱包装满、SHOP_CLOSED 打烊）：工单留在 ready，解决问题后再试。
 * 判定助手是本文件自带的纯函数（与 venues/supermarket.ts 的本地分类同一写法），不依赖其它车道的契约改动。
 *
 * 这里不碰 DOM、场景与 NPC 服务：宿主（ui/scene/serviceRuntime.ts 的 SceneServiceHost）和人员服务（worldNpcs）
 * 以接口注入，单测在 Node 里用真实四域目录 + 假的经济提交直接驱动。
 */
import type { EconomyCommandPayload, ServiceWorkTaskDto } from '../../../../../shared/protocol';
import { resolveBeautyService, type BeautyRoleId, type BeautyServiceEntry, type BeautyZone } from '../../../../../shared/actor/appearance';
import type { ActiveTaskProjection, CancelReceipt, ServiceSettlementAdapter, SettlementReceipt } from '../contracts';
import type { ActiveServiceTaskRecord, CancelOutcome, IssueTaskOptions, TaskGuardOptions } from '../serviceRuntime';
import type { VisibleScopeClock } from '../serviceClocks';
import { makeId, Rng } from '../../rng';
import type { AdaptiveLevel } from '../../education/difficulty';
import { buildOrderPrompt, buildStepOptions, type BeautyOptionCard, type GeneratedBeautyOrder } from '../serviceWorkOrder';
import {
  LearningTaskOrchestrator,
  generateSeededLearningTask,
  learningEvidenceId,
  type HintResult,
  type LearningVisibility,
} from '../education';

/** 一步服务验收通过后的可见动画时长（ms）：与旧场景 myScope.after(1450) 同值；页面隐藏时由可见时钟冻结，不提前完成 */
export const SALON_STEP_ANIMATION_MS = 1450;

// ───────────────────── 经济提交（经 economyGateway，这里只认接口） ─────────────────────

export type BeautyWorkCommand =
  | Extract<EconomyCommandPayload, { kind: 'issue_service_work' }>
  | Extract<EconomyCommandPayload, { kind: 'advance_service_work' }>
  | Extract<EconomyCommandPayload, { kind: 'complete_service_work' }>
  | Extract<EconomyCommandPayload, { kind: 'cancel_service_work' }>;

/** 一条权威命令提交后的结果：成功只带 detail（服务端回执里的 task / creditedAmount）与云端资产版本，失败与网关的失败同形 */
export type BeautyEconomyOutcome =
  | { readonly ok: true; readonly detail?: Record<string, unknown>; readonly serverRevision?: number }
  | {
      readonly ok: false;
      readonly commandId: string;
      readonly retryable: boolean;
      readonly offline: boolean;
      readonly code: string;
      /** 服务端拒绝时的 HTTP 状态（有的话）：COMMAND_REJECTED 的 409（已是终态）与 400（内容不对、业务还在）靠它分 */
      readonly status?: number;
      readonly messageEn: string;
      readonly messageZh: string;
    };

export type BeautyEconomySubmit = (
  command: BeautyWorkCommand,
  opts: { readonly commandId: string; readonly operationId?: string | null },
) => Promise<BeautyEconomyOutcome>;

export type BeautyEconomyFailure = Extract<BeautyEconomyOutcome, { ok: false }>;

/**
 * 结果未知：网关标了 retryable 或 offline。未知结果下服务端可能已经办了，所以不清句柄、不重新签发、不本地发薪，
 * 同一 commandId 再试由服务端幂等重放。
 */
export function isUnknownBeautyEconomyResult(failure: BeautyEconomyFailure): boolean {
  return failure.retryable || failure.offline;
}

/**
 * 服务端明确说「这张工单不能再由这位角色办」的终态码（逐个对照 game-server/src/hair_salon/beauty.ts 与 economyGateway 的失败码）：
 * - COMMAND_REJECTED：409 = 已结算 / 已取消 / 已超时 / 工资已发过（重发也不会变）；400 = 步骤顺序 / 找零 / 清单不对，
 *   业务还在服务端，改正后再试——所以 400 不算终态；
 * - NOT_FOUND：凭据不存在（404）；
 * - CHARACTER_KICKED：这位角色已被接管，会话结束。
 * 钱包装满 WALLET_CAPACITY_EXCEEDED、打烊 SHOP_CLOSED 虽然也是 retryable=false，但业务还在服务端，不在终态里。
 */
export const BEAUTY_WORK_TERMINAL_REJECT_CODES = ['COMMAND_REJECTED', 'NOT_FOUND', 'CHARACTER_KICKED'] as const;

export function isTerminalBeautyWorkRejection(failure: { readonly code: string; readonly status?: number }): boolean {
  if (!(BEAUTY_WORK_TERMINAL_REJECT_CODES as readonly string[]).includes(failure.code)) return false;
  return failure.code !== 'COMMAND_REJECTED' || failure.status !== 400;
}

/** 适配器向运行层抛的错误：带着网关的失败结果，会话据此分「未知 / 终态 / 其它拒绝」 */
export class BeautyEconomyCommandError extends Error {
  constructor(readonly failure: BeautyEconomyFailure) {
    super(`${failure.code}: ${failure.messageZh}`);
    this.name = 'BeautyEconomyCommandError';
  }
}

const localFailure = (commandId: string, code: string, messageZh: string, messageEn = messageZh): BeautyEconomyFailure => ({
  ok: false,
  commandId,
  code,
  retryable: false,
  offline: false,
  messageEn,
  messageZh,
});

// ───────────────────── 实名顾客候选池（59 号 F03：统一资格，不再由场景手写名单与在岗时间换算） ─────────────────────

/**
 * 美容院工单顾客的实名居民候选（按居民名册顺序）：
 * - 必须在服务端白名单里（game-server/src/hair_salon/beauty.ts 的 VALID_BEAUTY_NPC_IDS：issue_service_work 逐条校验，不在就 400）；
 * - 不能是别家店的在岗职员（59 号 §3.1「不能挪用另一店在岗员工」）：超市 leo / sam / mia / brown、银行 owen / grace / david
 *   按居民日程的 duty.mapId 排除——以前场景只在在岗时段排除（超市全天与美容院营业重叠；银行 19 点后 grace / david
 *   有两个小时能来），现在与超市「银行的在岗职员不借」同一条永久规则，行为差异只有 grace / david 那两个边缘时段；
 * - 安娜是美容院在岗店长（leaseRoleOf 判 staff），不在顾客池里；princess 不在服务端白名单里，也不在池里。
 * 申请参与者时场景把这个池交给 requestParticipant（按顺序找第一位合法且空闲的），资格本身由 worldNpcs 登记的
 * 租约 owner 数据判定（leaseRoleOf），这里不重复实现资格逻辑。
 */
export const SALON_CUSTOMER_CANDIDATES: readonly string[] = ['claire', 'ethan', 'lily', 'lin', 'lucas', 'chloe', 'timmy', 'nora'];

// ───────────────────── 签发内容与结算适配器 ─────────────────────

/** 内核的 issue 输入不带服务清单：场景在 startWorkOrder 之前把签发内容登记在这里 */
export interface SalonIssuePlan {
  /** 内核工单号（客户端起的稳定编号） */
  readonly clientTaskId: string;
  readonly role: BeautyRoleId;
  readonly npcId: string;
  /** 听力难度档（issue_service_work.level；服务端按它冻结工资档） */
  readonly level: 1 | 2 | 3;
  /** 收银数学档（issue_service_work.mathLevel；服务端按它生成顾客付款袋） */
  readonly mathLevel: 1 | 2 | 3;
  /** 订单服务项（服务端 quoteBeautyServices 重算步骤与总价） */
  readonly serviceIds: readonly string[];
}

/** 一次签发的结果：服务端工单号、是不是复用已开的那张、以及服务端工单全量（复用时的真实内容来源） */
export interface BeautyIssueOutcome {
  readonly serverTaskId: string;
  readonly reused: boolean;
  readonly task: ServiceWorkTaskDto;
}

export interface BeautySettlementAdapter extends ServiceSettlementAdapter {
  /** 场景在 startWorkOrder 之前登记这张工单的签发内容 */
  planIssue(plan: SalonIssuePlan): void;
  /** 签发结果（含 reused 与服务端工单全量）；还没签发 / 已遗忘为 null */
  issueOutcomeOf(clientTaskId: string): BeautyIssueOutcome | null;
  /** 服务端确认过的工单号（签发结果未知 / 还没签发为 null） */
  serverTaskIdOf(clientTaskId: string): string | null;
  /** 服务端工单全量（DTO）：收银台的顾客付款袋、期望找零、步骤完成状态都读它 */
  taskDtoOf(serverTaskId: string): ServiceWorkTaskDto | null;
  /** 重新进店 / 刷新后恢复的工单（内核工单号 = 服务端工单号）：登记服务端工单全量，之后推进 / 结算 / 取消按它核对 */
  bindRestored(dto: ServiceWorkTaskDto): void;
  /** 工单结束（结算 / 取消 / 放弃）后忘掉它 */
  forget(taskId: string): void;
  /**
   * 推进一步（advance_service_work）：服务端按顺序逐步验收（stepIndex 必须是第一张没做的、serviceId 必须对得上），
   * 返回更新后的服务端工单。失败抛 BeautyEconomyCommandError，由会话分类。
   */
  advanceStep(input: { readonly taskId: string; readonly stepIndex: number; readonly serviceId: string; readonly commandId: string }): Promise<ServiceWorkTaskDto>;
}

export interface BeautySettlementAdapterOptions {
  readonly submit: BeautyEconomySubmit;
  readonly nowMs?: () => number;
}

function readTaskDto(detail: Record<string, unknown> | undefined): ServiceWorkTaskDto | null {
  const task = detail?.task;
  return task && typeof task === 'object' && typeof (task as ServiceWorkTaskDto).taskId === 'string' ? (task as ServiceWorkTaskDto) : null;
}

export function createBeautySettlementAdapter(opts: BeautySettlementAdapterOptions): BeautySettlementAdapter {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const plans = new Map<string, SalonIssuePlan>();
  const outcomes = new Map<string, BeautyIssueOutcome>();
  const dtos = new Map<string, ServiceWorkTaskDto>();
  const clientToServer = new Map<string, string>();
  const adapter: BeautySettlementAdapter = {
    adapterId: 'hair_salon:economy',
    venueId: 'hair_salon',
    isAuthoritative: true,
    planIssue(plan) {
      plans.set(plan.clientTaskId, plan);
    },
    issueOutcomeOf(clientTaskId) {
      return outcomes.get(clientTaskId) ?? null;
    },
    serverTaskIdOf(clientTaskId) {
      return clientToServer.get(clientTaskId) ?? null;
    },
    taskDtoOf(serverTaskId) {
      return dtos.get(serverTaskId) ?? null;
    },
    bindRestored(dto) {
      dtos.set(dto.taskId, dto);
    },
    forget(taskId) {
      const serverTaskId = clientToServer.get(taskId) ?? taskId;
      dtos.delete(serverTaskId);
      clientToServer.delete(taskId);
      plans.delete(taskId);
      outcomes.delete(taskId);
    },
    async issue(input) {
      const plan = plans.get(input.taskId);
      if (!plan) throw new Error(`Beauty settlement adapter: no issue plan for task "${input.taskId}" (call planIssue first)`);
      plans.delete(input.taskId);
      const commandId = input.command.commandId;
      const outcome = await opts.submit(
        {
          kind: 'issue_service_work',
          shop: 'hair_salon',
          role: plan.role,
          npcId: plan.npcId,
          level: plan.level,
          serviceIds: [...plan.serviceIds],
          mathLevel: plan.mathLevel,
        },
        // 领工单是「新开一笔业务」：美容院的业务记在自己的任务表里（own_tasks），不带业务编号
        { commandId, operationId: null },
      );
      if (!outcome.ok) throw new BeautyEconomyCommandError(outcome);
      const task = readTaskDto(outcome.detail);
      if (!task) {
        throw new BeautyEconomyCommandError(localFailure(commandId, 'NO_TASK', '服务器没有返回美容院工单，请稍后再试。', 'The server did not return a service work task.'));
      }
      const reused = outcome.detail?.reused === true;
      dtos.set(task.taskId, task);
      clientToServer.set(input.taskId, task.taskId);
      outcomes.set(input.taskId, { serverTaskId: task.taskId, reused, task });
      // 服务端签发即「存在且未结」；顾客走到接待区 / 服务椅这步「到位」由运行层把关（59 号 §5.1 arrived 行）
      return { taskId: task.taskId, stage: 'issued' };
    },
    async advanceStep(input) {
      const serverTaskId = clientToServer.get(input.taskId) ?? input.taskId;
      const outcome = await opts.submit(
        { kind: 'advance_service_work', taskId: serverTaskId, stepIndex: input.stepIndex, serviceId: input.serviceId },
        { commandId: input.commandId, operationId: null },
      );
      if (!outcome.ok) throw new BeautyEconomyCommandError(outcome);
      const task = readTaskDto(outcome.detail);
      if (task) dtos.set(serverTaskId, task);
      return task ?? dtos.get(serverTaskId)!;
    },
    async settle(input) {
      const serverTaskId = clientToServer.get(input.taskId) ?? input.taskId;
      // 收银台的数学发生在收银台里：找零 / 是否独立完成 / 用了几次提示随 payload 带来（收银台算好的）
      const changeGiven = typeof input.payload?.changeGiven === 'number' ? input.payload.changeGiven : 0;
      const independent = typeof input.payload?.independent === 'boolean' ? input.payload.independent : true;
      const hintsUsed = typeof input.payload?.hintsUsed === 'number' ? input.payload.hintsUsed : 0;
      const outcome = await opts.submit(
        { kind: 'complete_service_work', taskId: serverTaskId, changeGiven, independent, hintsUsed },
        // 美容院业务记在 service_work_tasks 自己的表里（59 号共享规则：这类命令不绑定 shop_operations），
        // 服务端带 operationId 会按店铺业务记录校验而 409 OPERATION_MISMATCH；工单号在 command.taskId 里
        { commandId: input.command.commandId, operationId: null },
      );
      if (!outcome.ok) throw new BeautyEconomyCommandError(outcome);
      const credited = outcome.detail?.creditedAmount;
      adapter.forget(input.taskId);
      return {
        taskId: input.taskId,
        authoritative: true,
        stage: 'settled',
        settledAtMs: nowMs(),
        // 工资只认服务端回执的实发金额（complete_service_work 的 detail.creditedAmount；本地模式没有金额就不带）
        ...(typeof credited === 'number' ? { rewardCoins: credited } : {}),
        ...(typeof outcome.serverRevision === 'number' ? { serverRevision: outcome.serverRevision } : {}),
        commandId: input.command.commandId,
      } satisfies SettlementReceipt;
    },
    async cancel(input) {
      const serverTaskId = clientToServer.get(input.taskId) ?? input.taskId;
      // 美容院有真实的取消命令：服务端把这张工单置为 cancelled（已取消 / 已过期的幂等返回不算失败）
      const outcome = await opts.submit(
        { kind: 'cancel_service_work', taskId: serverTaskId },
        { commandId: input.command?.commandId ?? `cancel_${serverTaskId}`, operationId: null },
      );
      if (!outcome.ok) throw new BeautyEconomyCommandError(outcome);
      adapter.forget(input.taskId);
      return { taskId: input.taskId, stage: input.reason === 'expired' ? 'expired' : 'cancelled', cancelledAtMs: nowMs(), reason: input.reason } satisfies CancelReceipt;
    },
  };
  return adapter;
}



// ───────────────────── 订单的展示内容（提示句 / 候选卡 / 步骤完成状态） ─────────────────────

/** 工位上呈现给孩子的一步：服务、候选卡片（不含任何正确答案标记）、这一步是否已验收 */
export interface SalonOrderStepView {
  readonly index: number;
  readonly service: BeautyServiceEntry;
  readonly options: readonly BeautyOptionCard[];
  done: boolean;
}

/** 一张美容院工单给孩子看的全部内容（与 GeneratedBeautyOrder 对齐，外加每步的完成状态） */
export interface SalonOrderView {
  readonly role: BeautyRoleId;
  readonly level: 1 | 2 | 3;
  readonly npcId: string;
  readonly steps: readonly SalonOrderStepView[];
  readonly promptEn: string;
  readonly promptZh: string;
  readonly total: number;
  readonly customerPaidTotal: number;
  readonly expectedChange: number;
  /** L1 默认双语可见；L2 默认英文可见，中文按需；L3 默认仅听，逐级解锁（与提示策略同一条规则） */
  readonly initialTextVisible: boolean;
  readonly initialZhVisible: boolean;
}

/** 新鲜生成的订单 → 展示内容（生成器出来的就是这一步要的全部，步骤都还没做） */
export function salonOrderViewFromGenerated(order: GeneratedBeautyOrder): SalonOrderView {
  return {
    role: order.role,
    level: order.level,
    npcId: order.npcId,
    steps: order.steps.map((step) => ({ index: step.index, service: step.service, options: step.options, done: false })),
    promptEn: order.promptEn,
    promptZh: order.promptZh,
    total: order.total,
    customerPaidTotal: order.customerPaidTotal,
    expectedChange: order.expectedChange,
    initialTextVisible: order.initialTextVisible,
    initialZhVisible: order.initialZhVisible,
  };
}

/**
 * 服务端工单（DTO）→ 展示内容：刷新页面 / 复用已开工单时内容全部按服务端恢复——步骤、总价、期望找零是 DTO 原值；
 * 提示句与候选卡用工单号派生的种子确定性重建（buildOrderPrompt / buildStepOptions 同一个生成器，选项池规则不变）。
 */
export function salonOrderViewFromServerTask(dto: ServiceWorkTaskDto): SalonOrderView {
  const rng = new Rng(`salon-order:${dto.taskId}`);
  const services = dto.steps.map((step) => {
    const svc = resolveBeautyService(step.serviceId);
    if (!svc) throw new Error(`服务端工单 "${dto.taskId}" 的步骤 "${step.serviceId}" 不在美容服务目录里`);
    return svc;
  });
  const prompt = buildOrderPrompt(dto.role, services, rng);
  return {
    role: dto.role,
    level: dto.level,
    npcId: dto.npcId,
    steps: dto.steps.map((step, index) => ({
      index,
      service: services[index]!,
      options: buildStepOptions(services[index]!, dto.level, rng),
      done: step.done,
    })),
    promptEn: prompt.en,
    promptZh: prompt.zh,
    total: dto.total,
    customerPaidTotal: dto.customerPaidTotal,
    expectedChange: dto.expectedChange,
    initialTextVisible: dto.level <= 2,
    initialZhVisible: dto.level === 1,
  };
}

/** 内核步骤完成表：就绪守卫只认 advance_service_work——服务端 ready_checkout（全部做完）时补上它；服务 ID 列表只是信息 */
export function salonKernelCompletedStepIds(dto: ServiceWorkTaskDto): readonly string[] {
  const serviceIds = dto.steps.filter((step) => step.done).map((step) => step.serviceId);
  if (dto.status !== 'ready_checkout') return serviceIds;
  return [...serviceIds, 'issue_service_work', 'advance_service_work'];
}

/** 服务端工单 → 进店恢复用的只读投影（补充 1）：servicing 回到 issued（顾客重新走进店），ready_checkout 保持 ready */
export function salonProjectionOfServerTask(dto: ServiceWorkTaskDto): ActiveTaskProjection {
  const stage = dto.status === 'ready_checkout' ? 'ready' : 'issued';
  return {
    taskId: dto.taskId,
    venueId: 'hair_salon',
    serviceId: dto.role,
    stage,
    source: 'service_work_tasks',
    rawStatus: dto.status,
    roleId: dto.role,
    customerId: dto.npcId,
    issuedAtMs: Date.parse(dto.createdAt),
    expiresAtMs: Date.parse(dto.expiresAt),
    completedStepIds: salonKernelCompletedStepIds(dto),
  };
}

// ───────────────────── 打工任务（三个岗位共用的那份内容与进度） ─────────────────────

export interface SalonWorkTask {
  /** 内核工单号：签发时是客户端起的稳定编号（swork_…）；恢复 / 复用的就是服务端工单号（swt_…） */
  readonly taskId: string;
  readonly role: BeautyRoleId;
  readonly npcId: string;
  readonly level: 1 | 2 | 3;
  /** 服务端确认过的工单号（本地模式是 local_…；签发结果未知时为 null） */
  serverTaskId: string | null;
  /** 给孩子看的订单内容（提示句 / 候选卡 / 步骤完成状态） */
  readonly order: SalonOrderView;
  /** 服务端工单全量（收银台的顾客付款袋 / 期望找零读它）；本地模式为 null */
  serverTask: ServiceWorkTaskDto | null;
  /** 下一张要做的服务步骤序号（= 已验收的步骤数） */
  stepIndex: number;
  /** 渐进外观：已验收步骤改过的外观槽（取消 / 切图 / 打烊 / 被接管时由回滚链还原，结算才转正） */
  tempOverlay: Record<string, string>;
  /** 渐进外观已经申请进回滚链（预览效果一项工单只申请一次） */
  previewAcquired: boolean;
  /** 恢复时拿不到内容（记忆里没有、投影里也没有）：只能取消，不能服务 / 结算 */
  readonly contentLost: boolean;
  /** 服务端截止时刻（恢复时从投影 / DTO 带回） */
  readonly expiresAtMs?: number;
}

interface PendingSalonStep {
  readonly task: SalonWorkTask;
  readonly step: SalonOrderStepView;
  readonly stepIndex: number;
  readonly commandId: string;
}

/**
 * 这次页面会话里这位角色手上的美容院打工任务（订单内容 / 步骤进度 / 渐进外观）。服务端的 activeTasks 投影不带
 * 提示句与候选卡，重新进店（切到小镇再回来）时从这里接回；结算 / 取消 / 被接管时清掉。
 */
const rememberedTasks = new Map<string, SalonWorkTask>();

export function rememberSalonWorkTask(characterId: string, task: SalonWorkTask): void {
  rememberedTasks.set(characterId, task);
}

export function recallSalonWorkTask(characterId: string): SalonWorkTask | null {
  return rememberedTasks.get(characterId) ?? null;
}

export function forgetSalonWorkTask(characterId: string): void {
  rememberedTasks.delete(characterId);
}

// ───────────────────── 宿主端口（SceneServiceHost 结构上满足它） ─────────────────────

export interface SalonWorkHostEvent {
  readonly type: string;
  readonly taskId: string;
  readonly reason?: string;
  readonly error?: unknown;
}

export interface SalonWorkHost {
  startWorkOrder(options: Omit<IssueTaskOptions, 'venueId'>): Promise<ActiveServiceTaskRecord>;
  confirmArrival(taskId: string, opts?: TaskGuardOptions): ActiveServiceTaskRecord;
  markReady(taskId: string, opts?: TaskGuardOptions): ActiveServiceTaskRecord;
  settleWorkOrder(taskId: string, payload?: Readonly<Record<string, unknown>>, opts?: TaskGuardOptions): Promise<SettlementReceipt>;
  cancelWorkOrder(taskId: string, reason?: 'cancelled' | 'expired', opts?: TaskGuardOptions): Promise<CancelOutcome>;
  rehydrateFromServer(task: ActiveTaskProjection, opts?: { readonly previewAppearanceKeys?: readonly string[] }): ActiveServiceTaskRecord;
  close(reason: 'shop_closed' | 'takeover'): void;
  bindRelease(taskId: string, kind: 'participantLease' | 'stationOccupancy' | 'actionLock', release: () => void): void;
  on(listener: (event: SalonWorkHostEvent) => void): () => void;
  getWorkOrder(taskId: string): ActiveServiceTaskRecord | undefined;
  listWorkOrders(): readonly ActiveServiceTaskRecord[];
  readonly closedReason: 'shop_closed' | 'takeover' | null;
  /** 可见时钟（页面隐藏 / 锁屏冻结）：一步服务验收后的动画计时约在这里，隐藏时不走完、恢复后接着走 */
  readonly visibleClock: Pick<VisibleScopeClock, 'scheduleAfter'>;
  /** 复用的已开工单接回前，只清本地内存态（不向服务端发取消）：就是宿主切图时的那一个动作 */
  readonly runtime: { simulateSceneExit(venueId: string): void };
  /** 回滚协调器：渐进外观的预览效果申请在这里（补充 2） */
  readonly resources: {
    acquirePreviewAppearanceOverride(
      taskId: string,
      id: string,
      customerId: string,
      appliedKeys: readonly string[],
      revert: (reason: 'cancelled' | 'expired' | 'scene_exit' | 'shop_closed' | 'takeover') => void,
    ): unknown;
  };
}

/** 进店 / 重连答复里宿主用得到的两样（ShopVisitDto 满足它） */
export interface SalonVisitLike {
  readonly serverTimeMs: number;
  readonly activeTasks?: readonly ActiveTaskProjection[];
}

// ───────────────────── 反馈给场景的事件与钩子 ─────────────────────

/** 一次失败的签发 / 推进 / 结算：kind 见文件头「失败分类」；retryable / offline / code / 双语提示与网关的失败同形 */
export interface SalonWorkFailure {
  readonly kind: 'unknown' | 'terminal' | 'rejected' | 'local';
  readonly commandId: string;
  readonly code: string;
  readonly retryable: boolean;
  readonly offline: boolean;
  readonly messageEn: string;
  readonly messageZh: string;
}

export type SalonWorkNotice =
  | { readonly type: 'issued'; readonly task: SalonWorkTask }
  | { readonly type: 'issueFailed'; readonly role: BeautyRoleId; readonly failure: SalonWorkFailure }
  /** 现在镇上没一位邻居能来（候选池都忙 / 都不合法）：场景播 "No customers right now." */
  | { readonly type: 'noCustomer'; readonly role: BeautyRoleId }
  /** 重新进店 / 重连 / 复用后接回的服务端工单（contentLost 的那张只能取消） */
  | { readonly type: 'adopted'; readonly task: SalonWorkTask }
  /** 顾客坐稳、可以开始服务（内核已到 active） */
  | { readonly type: 'arrived'; readonly task: SalonWorkTask }
  /** 一步服务验收通过：渐进外观已更新；last = 全部做完（内核到 ready，顾客去收银台） */
  | { readonly type: 'stepAdvanced'; readonly task: SalonWorkTask; readonly stepIndex: number; readonly last: boolean }
  | { readonly type: 'advanceFailed'; readonly task: SalonWorkTask; readonly failure: SalonWorkFailure }
  | { readonly type: 'settled'; readonly task: SalonWorkTask; readonly rewardCoins: number | null }
  | { readonly type: 'settleFailed'; readonly task: SalonWorkTask; readonly failure: SalonWorkFailure }
  | { readonly type: 'ended'; readonly task: SalonWorkTask; readonly reason: 'cancelled' | 'expired' | 'shop_closed' | 'takeover' };

/** 顾客 / 工位 / 动作锁的真实动作：场景把 worldNpcs 租约与自己的状态接在这里，会话不 import ui */
export interface SalonWorkHooks {
  /** 现在能来店里的第一位合法顾客（SALON_CUSTOMER_CANDIDATES 顺序，跳过被借走 / 不合法的）；没有返回 null */
  pickCustomer(): string | null;
  /** 这位居民当前的外观快照（订单生成要跳过她已有的外观） */
  currentLookOf(npcId: string): Record<string, string>;
  /** 工单顾客进场（签发 / 恢复）：场景按 §4.1 申请参与者并开租约；返回 false = 没借到（会话取消这张工单） */
  customerEnter(task: SalonWorkTask): boolean;
  /** 顾客去当前步骤的服务椅坐好（座位租约续到对应工位） */
  customerSeat(taskId: string, zone: BeautyZone): void;
  /** 顾客去收银台（全部步骤验收后） */
  customerCheckout(taskId: string): void;
  /** 顾客离场（结算：从出口走出去，不瞬移） */
  customerDepart(taskId: string): void;
  /** 顾客立即离场（取消 / 过期 / 打烊 / 被接管 / 切图：结束租约，她回到自己的日程） */
  customerLeave(taskId: string): void;
  /** 工位释放（服务椅空了）：场景没有要收拾的实物，留给测试 / 音效 */
  stationRelease(taskId: string): void;
  /** 动作锁释放：岗位空出来（可以接下一单 / 下班） */
  actionLockRelease(taskId: string): void;
  /** 渐进外观被回滚链还原（取消 / 切图 / 打烊 / 被接管）：渲染逐帧拉取，清掉覆层那一帧她就恢复原样 */
  previewReverted(taskId: string, npcId: string): void;
  /** 给孩子看的反馈（toast / 音效 / 气泡）由场景按通知自己写 */
  notify(notice: SalonWorkNotice): void;
}

export interface BeautyWorkSessionOptions {
  readonly host: SalonWorkHost;
  readonly adapter: BeautySettlementAdapter;
  readonly characterId: string;
  /** 此刻的掌握度档位（adaptiveLevelOf）：听力看 english_listen，收银数学看 math_checkout */
  readonly levelOf: (dimension: 'english_listen' | 'math_checkout') => AdaptiveLevel;
  /** 学习编排（59 号 M4）：尝试 / 提示 / 证据只认它；与场景共享 game.s 的学习记录与掌握度对象 */
  readonly orchestrator: LearningTaskOrchestrator;
  readonly hooks: SalonWorkHooks;
}

export type SalonSettleResult = { readonly ok: true; readonly receipt: SettlementReceipt } | { readonly ok: false; readonly failure: SalonWorkFailure };

export interface SalonSettleOptions {
  /** 这次结算的稳定命令号（丢包重试、收银台的重试按钮都复用它，服务端按它幂等）；省略 = complete_<工单号> */
  readonly commandId?: string;
  /** 收银台算好的找零（服务端按期望找零校验）；省略 = 服务端工单上的期望找零 */
  readonly changeGiven?: number;
  /** 收银台的数学是否独立完成 / 用了几次提示（complete_service_work 的 independent / hintsUsed） */
  readonly independent?: boolean;
  readonly hintsUsed?: number;
  /** 结算失败由调用方自己展示（收银台有自己的重试条）：不再发 settleFailed 通知 */
  readonly quiet?: boolean;
}

/** 网关的失败 → 给场景的失败（kind 见文件头「失败分类」）；只带网关结果里那几个字段 */
const failureOf = (kind: SalonWorkFailure['kind'], failure: BeautyEconomyFailure): SalonWorkFailure => ({
  kind,
  commandId: failure.commandId,
  code: failure.code,
  retryable: failure.retryable,
  offline: failure.offline,
  messageEn: failure.messageEn,
  messageZh: failure.messageZh,
});

const classify = (failure: BeautyEconomyFailure): SalonWorkFailure =>
  failureOf(isUnknownBeautyEconomyResult(failure) ? 'unknown' : isTerminalBeautyWorkRejection(failure) ? 'terminal' : 'rejected', failure);

/**
 * 三个岗位在运行层上的打工会话（59 号 §5.1 的 enter/start → issued → arrived → step → ready → settling/settled → depart，
 * cancel/expire，unknown）。一位角色在美容院同时只有一张工单（场景原有约束、服务端唯一索引）：换岗 / 接新单先放掉手上的。
 * 学习编排（提示 / 尝试 / 证据）只认 LearningTaskOrchestrator：听力证据在全部步骤验收通过的那一刻记一次（稳定证据 ID，
 * 重复播放 / 刷新不重复计分）；收银数学仍由收银台自己的既有路径记录（不重复记）。
 */
export class BeautyWorkSession {
  private current: SalonWorkTask | null = null;
  /** 签发结果未知的那张：下次点同一岗位时原样重试（同 commandId、同顾客、同服务项），服务端按 commandId 幂等重放 */
  private pending: { readonly role: BeautyRoleId; readonly taskId: string; readonly npcId: string } | null = null;
  private starting = false;
  /** 恢复时等内容的工单投影：进店答复说服务端有这张工单，但提示句 / 候选卡还没拿到（等 applyServerTaskProjection） */
  private pendingContent: ActiveTaskProjection | null = null;
  /** 结算时顾客走出门、其余终态立即结束租约：回滚链的释放回调按它分（见 bindReleases） */
  private departOnRelease = false;
  /** 服务端已验收、可见动画还没走完的那一步（动画走完才更新渐进外观与步骤数；取消 / 切图 / 隐藏时不推进） */
  private pendingStep: PendingSalonStep | null = null;
  private stepTimer: { cancel(): void } | null = null;
  private readonly offHost: () => void;

  constructor(private readonly opts: BeautyWorkSessionOptions) {
    this.offHost = opts.host.on((event) => this.onHostEvent(event));
  }

  dispose(): void {
    this.cancelPendingStep();
    this.offHost();
  }

  private cancelPendingStep(): void {
    this.stepTimer?.cancel();
    this.stepTimer = null;
    this.pendingStep = null;
  }

  /** 此刻手上的打工任务（没有为 null） */
  get task(): SalonWorkTask | null {
    return this.current;
  }

  /** 学习编排器（提示按钮 / 可见性 / 尝试都从它走） */
  get education(): LearningTaskOrchestrator {
    return this.opts.orchestrator;
  }

  /** 刷新后恢复的工单在等经济投影的 serviceWork DTO 内容（applyServerTaskProjection 才水合） */
  get awaitingProjectionContent(): boolean {
    return this.pendingContent !== null;
  }

  /** 这张工单在内核里的阶段（已不在内核里为 null） */
  stage(task = this.current): 'issued' | 'active' | 'ready' | 'settling' | null {
    const stage = task ? this.opts.host.getWorkOrder(task.taskId)?.authoritativeStage : undefined;
    return stage === 'issued' || stage === 'active' || stage === 'ready' || stage === 'settling' ? stage : null;
  }

  /** 顶部状态槽的进度：已验收 / 服务总数（内核数的是命令步骤，服务到第几步是美容院自己的领域进度） */
  progress(): { done: number; total: number } | null {
    const task = this.current;
    return task ? { done: task.stepIndex, total: task.order.steps.length } : null;
  }

  /**
   * 接单（§5.1「enter/start」行）：挑顾客 → 按证据 ID 派生的种子生成订单（教育编排，避开最近 3 张同签名订单）→
   * 登记签发内容 → 宿主签发（营业守卫、按 commandId 幂等、资源按固定顺序申请）→ 绑定释放 → 顾客进场。
   * 服务端返回复用的已开工单（reused）：本地刚签的作废（只清内存态），按服务端工单水合后接回。
   */
  async start(role: BeautyRoleId): Promise<SalonWorkTask | null> {
    if (this.starting) return null;
    this.starting = true;
    try {
      if (this.opts.host.closedReason !== null) {
        this.opts.hooks.notify({ type: 'issueFailed', role, failure: failureOf('local', localFailure('', 'HOST_CLOSED', '店铺的营业会话已经结束了。', "The shop's business session has ended.")) });
        return null;
      }
      if (this.current) {
        this.opts.hooks.notify({ type: 'issueFailed', role, failure: failureOf('local', localFailure('', 'BUSY', '当前已经有一位顾客正在服务中哦！', 'A customer is already being served.')) });
        return null;
      }
      // 签发结果未知的那张原样重试：同一位顾客（换了人服务端会按 commandId 拒掉另一份 payload）
      const retry = this.pending && this.pending.role === role ? this.pending : null;
      const npcId = retry?.npcId ?? this.opts.hooks.pickCustomer();
      if (!npcId) {
        this.opts.hooks.notify({ type: 'noCustomer', role });
        return null;
      }
      const taskId = retry?.taskId ?? `swork_${makeId('task')}`;
      const level = this.opts.levelOf('english_listen');
      const mathLevel = this.opts.levelOf('math_checkout');
      const order = this.freshOrder(taskId, role, npcId, level, mathLevel);
      this.opts.adapter.planIssue({
        clientTaskId: taskId,
        role,
        npcId,
        level,
        mathLevel,
        serviceIds: order.steps.map((step) => step.service.id),
      });
      try {
        await this.opts.host.startWorkOrder({
          taskId,
          serviceId: role,
          roleId: role,
          customerId: npcId,
          commandId: `issue_${taskId}`,
        });
      } catch (error) {
        this.opts.adapter.forget(taskId);
        if (error instanceof BeautyEconomyCommandError) {
          const failure = classify(error.failure);
          if (failure.kind === 'unknown') this.pending = { role, taskId, npcId };
          this.opts.hooks.notify({ type: 'issueFailed', role, failure });
        } else {
          // 内核的守卫（打烊 / 过期 / 岗位不对）：工单没签发出来，什么都没占
          const messageZh = error instanceof Error ? error.message : String(error);
          this.opts.hooks.notify({ type: 'issueFailed', role, failure: failureOf('local', localFailure(`issue_${taskId}`, 'START_REFUSED', messageZh)) });
        }
        return null;
      }
      this.pending = null;
      const outcome = this.opts.adapter.issueOutcomeOf(taskId);
      if (outcome?.reused) {
        return this.adoptReused(outcome.task);
      }
      const task: SalonWorkTask = {
        taskId,
        role,
        npcId,
        level,
        serverTaskId: this.opts.adapter.serverTaskIdOf(taskId),
        order: salonOrderViewFromGenerated(order),
        serverTask: outcome?.task ?? null,
        stepIndex: 0,
        tempOverlay: {},
        previewAcquired: false,
        contentLost: false,
        ...(outcome ? { expiresAtMs: Date.parse(outcome.task.expiresAt) } : {}),
      };
      this.current = task;
      rememberSalonWorkTask(this.opts.characterId, task);
      this.bindReleases(task);
      this.offerLearning(task);
      if (!this.opts.hooks.customerEnter(task)) {
        // 没借到这位顾客（刚被别人借走 / 走不开）：取消刚签的工单，如实告诉场景
        await this.cancel('cancelled');
        this.opts.hooks.notify({ type: 'issueFailed', role, failure: failureOf('local', localFailure(`issue_${taskId}`, 'CUSTOMER_GONE', '这位顾客刚刚走开啦，再点一次接待下一位吧！', 'That customer just walked away. Please welcome the next one!')) });
        return null;
      }
      this.opts.hooks.notify({ type: 'issued', task });
      return task;
    } finally {
      this.starting = false;
    }
  }

  /** 打招呼（顾客走到接待区、孩子也走到接待台）：播点单英语，顾客去当前步骤的服务椅；学习尝试从这一刻计时 */
  greet(): void {
    const task = this.current;
    if (!task || task.contentLost) return;
    try {
      this.opts.orchestrator.startAttempt(task.taskId, 'advance_service_work');
    } catch {
      // 尝试已关闭（取消 / 过期扫过）：不重新开始计时
    }
    const zone = task.order.steps[task.stepIndex]?.service.zone;
    if (zone) this.opts.hooks.customerSeat(task.taskId, zone);
  }

  /**
   * 到位（§5.1「arrived」行）：顾客真的在服务椅坐稳了（场景用 worldNpcs.leaseSeated 核实后才调）——
   * 内核 issued → active（有票的先把票确认到工位：未到达不服务）。已到位 / 已就绪的不再推进。
   */
  confirmArrival(): boolean {
    const task = this.current;
    if (!task) return false;
    if (this.stage(task) !== 'issued') return this.stage(task) !== null;
    this.opts.host.confirmArrival(task.taskId);
    this.opts.hooks.notify({ type: 'arrived', task });
    return true;
  }

  /** 当前这一步的题干可见性（L1 双语 / L2 英文 + 一次中文提示 / L3 先听后两级提示；与提示策略同一条规则） */
  visibility(): LearningVisibility | null {
    const task = this.current;
    if (!task) return null;
    try {
      return this.opts.orchestrator.visibilityFor(task.taskId, 'advance_service_work');
    } catch {
      return null;
    }
  }

  /** 主动要一次提示（只有听力题有提示按钮：L1 不能要、L2 一次、L3 两次） */
  requestHint(): HintResult | null {
    const task = this.current;
    if (!task) return null;
    try {
      return this.opts.orchestrator.requestHint(task.taskId, 'advance_service_work');
    } catch {
      return null;
    }
  }

  /** 当前听力尝试的计数（提示次数 / 答错次数 / 已解锁提示级：收银结算的 independent / hintsUsed 要带上） */
  attemptCounts(): { hintsUsed: number; wrongCount: number; hintLevel: number } {
    const task = this.current;
    const attempt = task ? this.opts.orchestrator.attemptOf(task.taskId, 'advance_service_work') : undefined;
    return { hintsUsed: attempt?.hintsUsed ?? 0, wrongCount: attempt?.wrongCount ?? 0, hintLevel: attempt?.hintLevel ?? 0 };
  }

  /**
   * 孩子在工位上选了一张服务卡：选对才提交 advance_service_work（服务端按顺序逐步验收），选错记一次答错（不自动提示）。
   * 验收通过：渐进外观更新（申请进回滚链）、步骤数 +1；全部做完：听力证据记一次（内核核验步），内核到 ready，顾客去收银台。
   * 返回 false = 选错了（场景播 "Try again."）；提交失败返回 true 并发 advanceFailed 通知（由场景展示）。
   */
  async performStep(serviceId: string): Promise<boolean> {
    const task = this.current;
    if (!task || task.contentLost) return false;
    // 上一步的服务动画还没走完：不重复提交下一步，也不把点击记成答错
    if (this.pendingStep) return true;
    const step = task.order.steps[task.stepIndex];
    if (!step) return false;
    if (serviceId !== step.service.id) {
      this.opts.orchestrator.recordWrongAnswer(task.taskId, 'advance_service_work');
      return false;
    }
    if (this.stage(task) !== 'active') {
      // 未到达不服务（59 号 §5.1）：顾客还没坐稳、内核还没到位，什么都不提交
      this.opts.hooks.notify({
        type: 'advanceFailed',
        task,
        failure: failureOf('local', localFailure(`advance_${task.taskId}_${task.stepIndex}`, 'NOT_ARRIVED', '等顾客走到服务椅坐稳再开始操作哦～', 'Please wait for the customer to sit down.')),
      });
      return true;
    }
    const commandId = `advance_${task.taskId}_${task.stepIndex}`;
    try {
      task.serverTask = await this.opts.adapter.advanceStep({ taskId: task.taskId, stepIndex: task.stepIndex, serviceId, commandId });
    } catch (error) {
      if (error instanceof BeautyEconomyCommandError) {
        const failure = classify(error.failure);
        this.opts.hooks.notify({ type: 'advanceFailed', task, failure });
        if (failure.kind === 'terminal') await this.cancel('cancelled');
        return true;
      }
      throw error;
    }
    // 服务端已验收：可见动画（SALON_STEP_ANIMATION_MS，约在可见时钟上）走完才更新渐进外观与步骤；
    // 页面隐藏 / 锁屏时可见时钟冻结，动画不推进、这一步不完成；取消 / 切图 / 打烊时 pendingStep 随 finish 撤掉
    const pending: PendingSalonStep = { task, step, stepIndex: task.stepIndex, commandId };
    this.pendingStep = pending;
    this.stepTimer = this.opts.host.visibleClock.scheduleAfter(SALON_STEP_ANIMATION_MS, () => {
      if (this.pendingStep !== pending) return;
      this.pendingStep = null;
      this.stepTimer = null;
      this.applyAcceptedStep(pending);
    });
    return true;
  }

  /** 服务动画走完：应用已验收的一步（渐进外观 / 步骤 +1 / 全部完成时记听力证据、内核就绪、顾客去收银台） */
  private applyAcceptedStep(pending: PendingSalonStep): void {
    const { task, step, commandId } = pending;
    if (this.current !== task) return;
    step.done = true;
    task.stepIndex = pending.stepIndex + 1;
    const svc = step.service;
    if (svc.targetKind && svc.targetId) {
      task.tempOverlay = { ...task.tempOverlay, [svc.targetKind]: svc.targetId };
      this.acquirePreview(task);
    }
    const last = task.stepIndex >= task.order.steps.length;
    if (last) {
      try {
        // 听力证据：全部步骤验收通过才记一次（内核核验步 advance_service_work；稳定证据 ID，重复 / 刷新不重复计分）
        this.opts.orchestrator.completeLearningStep(task.taskId, 'advance_service_work');
        this.opts.host.markReady(task.taskId);
        this.opts.hooks.customerCheckout(task.taskId);
      } catch (error) {
        const messageZh = error instanceof Error ? error.message : String(error);
        this.opts.hooks.notify({ type: 'advanceFailed', task, failure: failureOf('local', localFailure(commandId, 'READY_REFUSED', messageZh)) });
        return;
      }
    } else {
      this.opts.hooks.customerSeat(task.taskId, task.order.steps[task.stepIndex]!.service.zone);
    }
    this.opts.hooks.notify({ type: 'stepAdvanced', task, stepIndex: task.stepIndex, last });
  }

  /**
   * 收银结算（§5.1「settling / settled」行）：只能从 ready；经 economyGateway 发 complete_service_work，工资只认回执。
   * 失败：结果未知 → 工单留在 ready、句柄保留，同一 commandId 可重试，不本地发薪；服务端明确说不能再办 → 本地放掉；
   * 其它明确拒绝（钱包装满等）→ 工单留在 ready，解决问题后再试。
   */
  async settle(opts: SalonSettleOptions = {}): Promise<SalonSettleResult> {
    const task = this.current;
    const commandId = opts.commandId ?? (task ? `complete_${task.taskId}` : '');
    if (!task) return { ok: false, failure: failureOf('local', localFailure(commandId, 'NO_TASK', '现在没有手上的服务工单。', 'There is no service work order to settle.')) };
    if (task.contentLost) {
      return { ok: false, failure: failureOf('local', localFailure(commandId, 'NO_CONTENT', '这张工单的内容没有记录下来，不能结算。', 'This work order has no recorded content.')) };
    }
    const counts = this.attemptCounts();
    // 与 59 号之前同一条结算口径：独立完成 = 收银台独立 && 听力没要提示没答错；提示次数 = 收银台数学提示 + 听力提示
    const independent = (opts.independent ?? true) && counts.hintsUsed === 0 && counts.wrongCount === 0;
    const hintsUsed = (opts.hintsUsed ?? 0) + counts.hintsUsed;
    const changeGiven = opts.changeGiven ?? task.serverTask?.expectedChange ?? task.order.expectedChange;
    this.departOnRelease = true;
    try {
      const receipt = await this.opts.host.settleWorkOrder(
        task.taskId,
        { changeGiven, independent, hintsUsed },
        { command: { commandId, expectedVersion: null } },
      );
      this.finish(task);
      this.opts.hooks.notify({ type: 'settled', task, rewardCoins: receipt.rewardCoins ?? null });
      return { ok: true, receipt };
    } catch (error) {
      if (!(error instanceof BeautyEconomyCommandError)) {
        // 内核守卫（还没 ready / 已过期 / 宿主已关）：工单原样留着，什么都没发出去
        const messageZh = error instanceof Error ? error.message : String(error);
        const failure = failureOf('local', localFailure(commandId, 'SETTLE_REFUSED', messageZh));
        if (!opts.quiet) this.opts.hooks.notify({ type: 'settleFailed', task, failure });
        return { ok: false, failure };
      }
      const failure = classify(error.failure);
      if (failure.kind === 'terminal') {
        // 服务端说这张工单不能再办（已结算过 / 不存在 / 被接管）：本地按逆序放掉，不重试、不本地发薪
        await this.cancel('cancelled');
      }
      if (!opts.quiet) this.opts.hooks.notify({ type: 'settleFailed', task, failure });
      return { ok: false, failure };
    } finally {
      this.departOnRelease = false;
    }
  }

  /** 取消 / 过期（§5.1「cancel / expire」行）：只能从未结阶段；美容院有真实的服务端取消命令 */
  async cancel(reason: 'cancelled' | 'expired' = 'cancelled'): Promise<void> {
    const task = this.current;
    if (!task) return;
    this.departOnRelease = false;
    try {
      await this.opts.host.cancelWorkOrder(task.taskId, reason);
    } catch {
      // 服务端那笔已经是终态（已结算 / 不存在）：宿主已经按逆序本地释放，取消确认不回来也不留悬挂
    }
    // 内核说没取消成（已在结算中）：以它为准，工单还留着
    if (this.current === task && this.stage(task) === null) this.finish(task);
  }

  /** 营业会话到此为止（被接管 / 打烊按场所政策）：宿主按逆序释放全部未结工单，这里只负责善后与通知 */
  close(reason: 'shop_closed' | 'takeover'): void {
    this.opts.host.close(reason);
  }

  /**
   * 进店 / 重连的答复先经过这里再交给宿主：本店的服务工单只接「内容还在」的那张——
   * 同一次页面会话里接过的（记忆里有订单内容）按「顾客重新走进店」交给宿主（issued：票 waiting → called，真实到位再推进）；
   * 内容要等经济投影（applyServerTaskProjection）的先搁置，答复里不带，拿到 DTO 再水合；
   * 手上已有工单时不接任何别的（服务端一角色一店只有一张，陌生的一定是旧设备留下的，按本地这张为准）。
   */
  enrichVisit(visit: SalonVisitLike): SalonVisitLike {
    const salon = (visit.activeTasks ?? []).filter((task) => task.venueId === 'hair_salon' && task.source === 'service_work_tasks');
    const rest = (visit.activeTasks ?? []).filter((task) => !salon.includes(task));
    const out = (activeTasks: readonly ActiveTaskProjection[]): SalonVisitLike => ({ serverTimeMs: visit.serverTimeMs, ...(activeTasks.length > 0 ? { activeTasks: [...activeTasks] } : {}) });
    if (salon.length === 0) return out(rest);
    if (this.current) return out(rest);
    // 服务端一角色一店只有一张：取最新的一张
    const newest = [...salon].sort((a, b) => b.issuedAtMs - a.issuedAtMs)[0]!;
    const remembered = recallSalonWorkTask(this.opts.characterId);
    if (remembered && remembered.serverTaskId === newest.taskId) {
      // 记忆里有内容：顾客重新走进店（servicing → issued；ready_checkout 保持 ready，可以直接结算）
      const stage = newest.rawStatus === 'ready_checkout' ? ('ready' as const) : ('issued' as const);
      const completedStepIds =
        newest.rawStatus === 'ready_checkout'
          ? [...(newest.completedStepIds ?? []).filter((id) => id !== 'advance_service_work' && id !== 'issue_service_work'), 'issue_service_work', 'advance_service_work']
          : (newest.completedStepIds ?? []);
      return out([...rest, { ...newest, stage, completedStepIds, customerId: remembered.npcId }]);
    }
    // 刷新后恢复：提示句 / 候选卡要等经济投影的 serviceWork DTO——先搁置，拿到了再水合（见 applyServerTaskProjection）
    this.pendingContent = newest;
    return out(rest);
  }

  /**
   * 经济投影里的美容院工单（EconomyProjectionDto.serviceWork）：进店答复说服务端有、但本地没有内容的工单，
   * 拿 DTO 恢复内容并水合（提示句 / 候选卡用工单号派生的种子确定性重建）；投影里没有这张（刚结算 / 刚过期）就放下不接。
   */
  applyServerTaskProjection(dto: ServiceWorkTaskDto | null): void {
    const pending = this.pendingContent;
    if (!pending) return;
    if (!dto || dto.taskId !== pending.taskId || dto.status === 'settled' || dto.status === 'cancelled' || dto.status === 'expired') {
      this.pendingContent = null;
      return;
    }
    this.pendingContent = null;
    this.opts.adapter.bindRestored(dto);
    // 提示句 / 候选卡确定性重建后按 DTO 水合；宿主发出 rehydrated，onHostEvent 接回内容与顾客
    this.opts.host.rehydrateFromServer(salonProjectionOfServerTask(dto));
  }

  /** 学习编排器最近做过的订单签名（生成下一张时避开最近 3 张；调用方负责存回存档） */
  recentOrderSignatures(): readonly string[] {
    return this.opts.orchestrator.recentOrderSignatures();
  }

  // ── 内部 ──

  /** 按证据 ID 派生的种子生成订单（同一种子、同一上下文 → 同一张订单；避开最近 3 张同签名订单） */
  private freshOrder(taskId: string, role: BeautyRoleId, npcId: string, level: AdaptiveLevel, mathLevel: 1 | 2 | 3): GeneratedBeautyOrder {
    const evidenceId = learningEvidenceId({ characterId: this.opts.characterId, taskId, stepId: 'advance_service_work', dimension: 'english_listen', attemptNo: 1 });
    const generated = generateSeededLearningTask(
      {
        dimension: 'english_listen',
        level,
        seed: evidenceId,
        recentSignatures: this.opts.orchestrator.recentOrderSignatures(),
      },
      { kind: 'salon', role, npcId, currentLook: this.opts.hooks.currentLookOf(npcId), mathLevel },
    );
    if (generated.payload.kind !== 'salon') throw new Error('salon learning task must produce a salon order');
    return generated.payload.order;
  }

  /** 出示学习尝试（签发 / 接回后），并把确定性重生的订单签名挂到尝试上（核验通过才进最近签名表） */
  private offerLearning(task: SalonWorkTask): void {
    const attempts = this.opts.orchestrator.offer(task.taskId);
    // 让编排器按同一个证据 ID 种子重生一次（确定性，内容与签发时同一张）：只为把签名挂到尝试上
    const attempt = attempts.find((a) => a.stepId === 'advance_service_work');
    if (attempt && attempt.state === 'offered') {
      this.opts.orchestrator.generateLearningTask(attempt, {
        kind: 'salon',
        role: task.role,
        npcId: task.npcId,
        currentLook: this.opts.hooks.currentLookOf(task.npcId),
        mathLevel: this.opts.levelOf('math_checkout'),
      });
    }
  }

  /** 渐进外观申请进回滚链（补充 2）：一项工单只申请一次；还原 = 清空临时覆层（渲染是逐帧拉取，清掉即恢复原样） */
  private acquirePreview(task: SalonWorkTask): void {
    if (task.previewAcquired) return;
    task.previewAcquired = true;
    this.opts.host.resources.acquirePreviewAppearanceOverride(task.taskId, `preview:${task.npcId}:${task.taskId}`, task.npcId, Object.keys(task.tempOverlay), () => {
      const current = this.current;
      if (current && current.taskId === task.taskId) {
        current.tempOverlay = {};
        current.previewAcquired = false;
        this.opts.hooks.previewReverted(task.taskId, task.npcId);
      }
    });
  }

  /** 按订单的已验收步骤重建渐进外观（接回 / 恢复时）：完成一步才有一槽，结算前的半成品妆发全部回来 */
  private rebuildOverlay(task: SalonWorkTask): void {
    const overlay: Record<string, string> = {};
    for (const step of task.order.steps) {
      if (!step.done) continue;
      if (step.service.targetKind && step.service.targetId) overlay[step.service.targetKind] = step.service.targetId;
    }
    task.tempOverlay = overlay;
  }

  private bindReleases(task: SalonWorkTask): void {
    const { host, hooks } = this.opts;
    // 顾客租约：结算后从出口走出去（不瞬移）；取消 / 过期 / 打烊 / 被接管 / 切图立即结束租约，她回到自己的日程
    host.bindRelease(task.taskId, 'participantLease', () => {
      if (this.departOnRelease) hooks.customerDepart(task.taskId);
      else hooks.customerLeave(task.taskId);
    });
    // 工位（服务椅）与动作锁：场景没有要收拾的实物，释放只作通知
    host.bindRelease(task.taskId, 'stationOccupancy', () => hooks.stationRelease(task.taskId));
    host.bindRelease(task.taskId, 'actionLock', () => hooks.actionLockRelease(task.taskId));
  }

  /**
   * 服务端返回了复用的已开工单（reused）：本地刚签的那张（另一位顾客 / 岗位的订单）只清本地内存态——
   * 不能走 cancelWorkOrder：那会向服务端发 cancel_service_work，把要接的这张取消掉。清完按服务端工单水合，
   * 宿主发出 rehydrated，onHostEvent 按 DTO 接回内容与顾客。
   */
  private adoptReused(dto: ServiceWorkTaskDto): SalonWorkTask | null {
    this.opts.host.runtime.simulateSceneExit('hair_salon');
    this.opts.adapter.bindRestored(dto);
    this.opts.host.rehydrateFromServer(salonProjectionOfServerTask(dto));
    return this.current;
  }

  /** 按服务端工单全量接回（复用 / 刷新后恢复共用）：内容从 DTO 恢复，进度按已完成步骤，渐进外观按已验收步骤重建 */
  private adoptFromDto(dto: ServiceWorkTaskDto): SalonWorkTask {
    const order = salonOrderViewFromServerTask(dto);
    const doneCount = dto.steps.filter((step) => step.done).length;
    const task: SalonWorkTask = {
      taskId: dto.taskId,
      role: dto.role,
      npcId: dto.npcId,
      level: dto.level,
      serverTaskId: dto.taskId,
      order,
      serverTask: dto,
      stepIndex: doneCount,
      tempOverlay: {},
      previewAcquired: false,
      contentLost: false,
      expiresAtMs: Date.parse(dto.expiresAt),
    };
    this.rebuildOverlay(task);
    this.current = task;
    rememberSalonWorkTask(this.opts.characterId, task);
    this.bindReleases(task);
    // 已验收的步骤顶着半成品妆发：申请进回滚链（取消 / 切图 / 打烊 / 被接管时还原，结算才转正）
    if (Object.keys(task.tempOverlay).length > 0) this.acquirePreview(task);
    this.offerLearning(task);
    return task;
  }

  /** 没有内容的接回（记忆里沒有、投影里也没有）：只能取消——不推进、不结算 */
  private adoptContentLost(record: ActiveServiceTaskRecord): SalonWorkTask {
    const role = (record.roleId as BeautyRoleId | undefined) ?? 'wash_assistant';
    const npcId = record.customerId ?? '';
    const lost: SalonWorkTask = {
      taskId: record.taskId,
      role,
      npcId,
      level: 1,
      serverTaskId: record.taskId,
      order: { role, level: 1, npcId, steps: [], promptEn: '', promptZh: '', total: 0, customerPaidTotal: 0, expectedChange: 0, initialTextVisible: true, initialZhVisible: true },
      serverTask: null,
      stepIndex: 0,
      tempOverlay: {},
      previewAcquired: false,
      contentLost: true,
      ...(record.expiresAtServerMs !== undefined ? { expiresAtMs: record.expiresAtServerMs } : {}),
    };
    this.current = lost;
    rememberSalonWorkTask(this.opts.characterId, lost);
    this.bindReleases(lost);
    this.opts.hooks.notify({ type: 'adopted', task: lost });
    return lost;
  }

  private finish(task: SalonWorkTask): void {
    if (this.pendingStep?.task.taskId === task.taskId) this.cancelPendingStep();
    if (this.pending?.taskId === task.taskId) this.pending = null;
    if (this.pendingContent?.taskId === task.taskId) this.pendingContent = null;
    if (recallSalonWorkTask(this.opts.characterId) === task) forgetSalonWorkTask(this.opts.characterId);
    this.opts.adapter.forget(task.taskId);
    if (this.current === task) this.current = null;
  }

  private onHostEvent(event: SalonWorkHostEvent): void {
    switch (event.type) {
      case 'rehydrated': {
        // 宿主从进店答复 / 经济投影里恢复了本店的一张服务工单
        if (this.current) return;
        const record = this.opts.host.getWorkOrder(event.taskId);
        if (!record || record.roleId === undefined) return;
        const remembered = recallSalonWorkTask(this.opts.characterId);
        if (remembered && remembered.serverTaskId === event.taskId) {
          // 同一次会话里接过它：订单内容 / 步骤进度原样接回，内核工单号换成服务端工单号；
          // 渐进外观在切图时已被回滚链还原，这里按已验收步骤重建并重新申请
          const task: SalonWorkTask = { ...remembered, taskId: event.taskId, previewAcquired: false, ...(record.expiresAtServerMs !== undefined ? { expiresAtMs: record.expiresAtServerMs } : {}) };
          this.rebuildOverlay(task);
          this.current = task;
          rememberSalonWorkTask(this.opts.characterId, task);
          this.bindReleases(task);
          if (Object.keys(task.tempOverlay).length > 0) this.acquirePreview(task);
          this.offerLearning(task);
          if (!this.opts.hooks.customerEnter(task)) {
            void this.cancel('cancelled');
            return;
          }
          this.opts.hooks.notify({ type: 'adopted', task });
          return;
        }
        // 刷新后靠 DTO 恢复（applyServerTaskProjection / adoptReused 已经 bindRestored 过）
        const dto = this.opts.adapter.taskDtoOf(event.taskId);
        if (dto) {
          let task: SalonWorkTask;
          try {
            task = this.adoptFromDto(dto);
          } catch {
            // DTO 内容恢复不出来（目录外的服务 ID）：只能取消
            task = this.adoptContentLost(record);
            return;
          }
          if (!this.opts.hooks.customerEnter(task)) {
            void this.cancel('cancelled');
            return;
          }
          this.opts.hooks.notify({ type: 'adopted', task });
          return;
        }
        this.adoptContentLost(record);
        return;
      }
      case 'cancelled':
      case 'expired':
      case 'released': {
        // 取消 / 过期 / 本地已释放（打烊、被接管、服务端取消没确认）：内核已经逆序放掉了占用，这里清掉会话状态
        const task = this.current;
        if (!task || task.taskId !== event.taskId) return;
        this.finish(task);
        const reason = event.reason === 'expired' || event.type === 'expired' ? 'expired' : event.reason === 'shop_closed' ? 'shop_closed' : event.reason === 'takeover' ? 'takeover' : 'cancelled';
        this.opts.hooks.notify({ type: 'ended', task, reason });
        return;
      }
      case 'closed':
        // 宿主关掉时手上还有工单（上面 released 已经通知过的不再通知）：只清状态
        if (this.current) this.finish(this.current);
        return;
      default:
    }
  }
}

export function createBeautyWorkSession(opts: BeautyWorkSessionOptions): BeautyWorkSession {
  return new BeautyWorkSession(opts);
}
