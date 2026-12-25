/**
 * 59 号 M5（§7.1 超市三行 B-SM-ASSIST / B-SM-STOCK / B-SM-CASH、§7.2 FM-SM、§4.2 队列、§5.1 工作流、补充 1 进店恢复）：
 * 星光超市的生产场所适配器（ServiceRegistry 里 supermarket 那一家）与三个岗位的打工会话。
 *
 * 结算适配器就是场景原来发的那两条权威命令，payload 一个字段都没变：
 * - issue_market_work_task（接单）：班次号、工种、难度档、工作目标；
 * - complete_market_work（交回）：服务端工单号、工种、已完成目标、是否独立完成 / 用了几次提示，业务编号 = 工单号（打烊后凭它办完）。
 * 服务端没有「取消超市打工任务」的命令（economy.ts 只认签发 / 交回；没交回的任务 2 小时后按 expires_at 过期），
 * 所以适配器的 cancel 只出本地回执：运行层据此逆序释放本地占用，服务端那行到点自己过期。
 *
 * 签发报 issued：服务端 market_work_tasks 没有「已签发未开始」的状态（签发即 active），但顾客走到排队位、玩家到工位这步「到位」
 * 要由运行层把关（59 号 §5.1 arrived 行：未到达不服务），所以 issued → active 仍由场景在真实到位时推进；服务端那行 active 是
 * 「这张工单存在且未结」的权威事实，不是「已经开始服务」。
 *
 * 工单号：内核那张工单用客户端起的稳定编号（mwork_<班次号>，签发命令的 commandId 由它派生，丢包重试幂等）；服务端签发的
 * mwt_… 记在适配器里，交回时换成它；重新进店恢复的工单直接以服务端工单号为内核工单号。
 *
 * 失败分类（§5.3「网络异常分清明确拒绝和结果未知」）——判定只有一份，在内核契约 contracts.ts（isUnknownCommandResult /
 * isSettledCommandRejection），economyGateway 再导出同一份，这里直接用：
 * - 结果未知 = retryable / offline（IN_FLIGHT、OFFLINE、NETWORK_TIMEOUT、UNKNOWN、SAVE_CONFLICT、TEMPORARY_UNAVAILABLE）：
 *   不清句柄、不本地发薪；签发结果未知时同一张（同 commandId、同目标）下次重试，服务端按 commandId 幂等重放；交回失败时工单留在 ready，同一 commandId 再试；
 * - 服务端明确说这张工单不能再办（NOT_FOUND 凭据不存在 / CHARACTER_KICKED 被接管 / COMMAND_REJECTED 的 409「已结算过」——
 *   网关的失败结果带 HTTP 状态，409 与 400 才分得开）：本地放掉，不重试；
 * - 其余明确拒绝（COMMAND_REJECTED 的 400 清单没完成 / 工种不一致、WALLET_CAPACITY_EXCEEDED 钱包装满、REQUEST_ID_REUSED…）：
 *   工单仍在服务端，留在 ready，解决问题后可再试。
 *
 * 重新进店恢复（补充 1）：服务端 activeTasks 里的超市工单投影带工作目标与难度档（targets / difficultyTier），刷新页面后据此
 * 重建货单 / 补货清单接着做；同一页面会话里接过的优先用会话记忆里的那份（顾客、已拿的进度都在）；两处都没有内容的只能放弃。
 *
 * 这里不碰 DOM、场景与 NPC 服务：宿主（ui/scene/serviceRuntime.ts 的 SceneServiceHost）和人员服务（worldNpcs）以接口注入，
 * 单测在 Node 里用真实四域目录 + 假的经济提交直接驱动。
 */
import type { EconomyCommandPayload } from '../../../../../shared/protocol';
import type { MarketRoleId } from '../../../../../shared/service/service-contracts';
import {
  isSettledCommandRejection,
  isUnknownCommandResult,
  type ActiveTaskProjection,
  type CancelReceipt,
  type CommandFailureLike,
  type ServiceSettlementAdapter,
  type SettlementReceipt,
  type VenueDefinition,
} from '../contracts';
import type { ActiveServiceTaskRecord, CancelOutcome, IssueTaskOptions, TaskGuardOptions } from '../serviceRuntime';
import { VISIBLE_TIMING_PRESETS } from '../serviceClocks';
import { makeId, type Rng } from '../../rng';
import { SUPERMARKET_ITEMS } from '../../inventory/shopCatalog';
import { formatSkuRequestVariants } from '../../scene/voice/speechGroups.mjs';
import { stockShortage } from '../../interaction/stockTransfer';
import { MARKET_SHELF_CAPACITY } from '../../scene/supermarket/marketNpcWork';
import {
  createRestockTask,
  createSupermarketWorkOrder,
  SUPERMARKET_CUSTOMERS,
  validateWorkOrderPicked,
  type RestockTaskLine,
  type SupermarketRestockTask,
  type SupermarketWorkOrder,
  type WorkOrderLine,
} from '../../scene/supermarket/marketCommerce';

// ───────────────────── 经济提交（经 economyGateway，这里只认接口） ─────────────────────

export type MarketWorkCommand = Extract<EconomyCommandPayload, { kind: 'issue_market_work_task' }> | Extract<EconomyCommandPayload, { kind: 'complete_market_work' }>;

/** 一条权威命令提交后的结果：成功只带 detail（服务端回执里的 taskId / creditedAmount）与云端资产版本，失败与网关的失败同形 */
export type MarketEconomyOutcome =
  | { readonly ok: true; readonly detail?: Record<string, unknown>; readonly serverRevision?: number }
  | { readonly ok: false; readonly commandId: string; readonly retryable: boolean; readonly offline: boolean; readonly code: string; readonly status?: number; readonly messageEn: string; readonly messageZh: string };

export type MarketEconomySubmit = (command: MarketWorkCommand, opts: { readonly commandId: string; readonly operationId?: string | null }) => Promise<MarketEconomyOutcome>;

/** 与 economyGateway 的失败同形（含服务端拒绝的 HTTP 状态 status）；满足内核契约的 CommandFailureLike，分类函数直接认 */
export type MarketEconomyFailure = Extract<MarketEconomyOutcome, { ok: false }>;

/**
 * 服务端明确说「这张工单不能再由这位角色办」的终态码（逐个对照 economy.ts 的 complete_market_work / executeCommand 与 economyGateway 的失败码）：
 * - COMMAND_REJECTED：这项工作已经结算过（409，工资已发过，比如超时那次其实办成了）；400 的「清单没完成 / 工种不一致」不是终态，
 *   工单还在服务端——由 isSettledCommandRejection 按 HTTP 状态分；
 * - NOT_FOUND：凭据不存在（404）；
 * - CHARACTER_KICKED：这位角色已被接管，会话结束。
 * 钱包装满 WALLET_CAPACITY_EXCEEDED 虽然也是 retryable=false，但工单还在服务端，整理钱包后可以再交：不在终态里。
 */
export const MARKET_WORK_TERMINAL_REJECT_CODES = ['COMMAND_REJECTED', 'NOT_FOUND', 'CHARACTER_KICKED'] as const;

/** 这次失败是不是终态拒绝（见上）：COMMAND_REJECTED 只认已结算的那种（409 / 没带状态），其余两个码不看状态 */
export function isTerminalMarketWorkRejection(failure: CommandFailureLike): boolean {
  if (!(MARKET_WORK_TERMINAL_REJECT_CODES as readonly string[]).includes(failure.code)) return false;
  return failure.code !== 'COMMAND_REJECTED' || isSettledCommandRejection(failure);
}

/** 适配器向运行层抛的错误：带着网关的失败结果，会话据此分「未知 / 终态 / 其它拒绝」 */
export class MarketEconomyCommandError extends Error {
  constructor(readonly failure: MarketEconomyFailure) {
    super(`${failure.code}: ${failure.messageZh}`);
    this.name = 'MarketEconomyCommandError';
  }
}

const localFailure = (commandId: string, code: string, messageZh: string, messageEn = messageZh): MarketEconomyFailure => ({
  ok: false,
  commandId,
  code,
  retryable: false,
  offline: false,
  messageEn,
  messageZh,
});

// ───────────────────── 签发内容与结算适配器 ─────────────────────

export interface MarketWorkTarget {
  readonly sku: string;
  readonly qty: number;
}

/** 内核的 issue 输入不带 payload：场景在 startWorkOrder 之前把签发内容登记在这里 */
export interface MarketIssuePlan {
  /** 内核工单号（客户端起的稳定编号） */
  readonly clientTaskId: string;
  readonly jobKind: MarketRoleId;
  readonly difficultyTier: 1 | 2 | 3;
  readonly targets: readonly MarketWorkTarget[];
  /** 班次号（issue_market_work_task.shiftId，服务端要 /^[A-Za-z0-9_-]{1,80}$/） */
  readonly shiftId: string;
}

interface MarketTaskBinding {
  readonly jobKind: MarketRoleId;
  readonly difficultyTier: 1 | 2 | 3;
  readonly targets: readonly MarketWorkTarget[];
}

export interface SupermarketSettlementAdapter extends ServiceSettlementAdapter {
  /** 场景在 startWorkOrder 之前登记这张工单的签发内容 */
  planIssue(plan: MarketIssuePlan): void;
  /** 服务端确认过的工单号（签发结果未知 / 还没签发为 null） */
  serverTaskIdOf(clientTaskId: string): string | null;
  /** 重新进店恢复的工单（内核工单号 = 服务端工单号）：登记交回时要核对的目标；没登记过的工单不能交回 */
  bindRestored(serverTaskId: string, jobKind: MarketRoleId, difficultyTier: 1 | 2 | 3, targets: readonly MarketWorkTarget[]): void;
  /** 工单结束（结算 / 取消）后忘掉它 */
  forget(taskId: string): void;
}

export interface SupermarketSettlementAdapterOptions {
  readonly submit: MarketEconomySubmit;
  readonly nowMs?: () => number;
}

export function createSupermarketSettlementAdapter(opts: SupermarketSettlementAdapterOptions): SupermarketSettlementAdapter {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const plans = new Map<string, MarketIssuePlan>();
  const bindings = new Map<string, MarketTaskBinding>();
  const clientToServer = new Map<string, string>();
  const adapter: SupermarketSettlementAdapter = {
    adapterId: 'supermarket:economy',
    venueId: 'supermarket',
    isAuthoritative: true,
    planIssue(plan) {
      plans.set(plan.clientTaskId, plan);
    },
    serverTaskIdOf(clientTaskId) {
      return clientToServer.get(clientTaskId) ?? null;
    },
    bindRestored(serverTaskId, jobKind, difficultyTier, targets) {
      bindings.set(serverTaskId, { jobKind, difficultyTier, targets });
    },
    forget(taskId) {
      const serverTaskId = clientToServer.get(taskId) ?? taskId;
      bindings.delete(serverTaskId);
      clientToServer.delete(taskId);
      plans.delete(taskId);
    },
    async issue(input) {
      const plan = plans.get(input.taskId);
      if (!plan) throw new Error(`Supermarket settlement adapter: no issue plan for task "${input.taskId}" (call planIssue first)`);
      plans.delete(input.taskId);
      const commandId = input.command.commandId;
      const outcome = await opts.submit(
        { kind: 'issue_market_work_task', shiftId: plan.shiftId, jobKind: plan.jobKind, difficultyTier: plan.difficultyTier, targets: plan.targets.map((t) => ({ sku: t.sku, qty: t.qty })) },
        // 接单是「新开一笔业务」：不带业务编号（43 号 §11.5 的业务编号是服务端签发后随交回带上的）
        { commandId, operationId: null },
      );
      if (!outcome.ok) throw new MarketEconomyCommandError(outcome);
      const serverTaskId = typeof outcome.detail?.taskId === 'string' ? outcome.detail.taskId : '';
      if (!serverTaskId) throw new MarketEconomyCommandError(localFailure(commandId, 'NO_TASK_ID', '服务器没有返回工作凭据，请稍后再试。', 'The server did not return a work task id.'));
      bindings.set(serverTaskId, { jobKind: plan.jobKind, difficultyTier: plan.difficultyTier, targets: plan.targets });
      clientToServer.set(input.taskId, serverTaskId);
      // 签发即 active 的是服务端那行；客户端的 issued → active 由真实到位推进（见文件头）
      return { taskId: serverTaskId, stage: 'issued' };
    },
    async settle(input) {
      const serverTaskId = clientToServer.get(input.taskId) ?? input.taskId;
      const binding = bindings.get(serverTaskId);
      if (!binding) {
        throw new MarketEconomyCommandError(
          localFailure(input.command.commandId, 'NO_BINDING', '这张工单的货单内容没有记录下来，不能交回。', 'This work task has no recorded targets.'),
        );
      }
      // 收银员的数学发生在收银台里：是否独立完成 / 用了几次提示由收银台随 payload 带来；其余岗位按独立完成交回
      const independent = typeof input.payload?.independent === 'boolean' ? input.payload.independent : true;
      const hintsUsed = typeof input.payload?.hintsUsed === 'number' ? input.payload.hintsUsed : 0;
      const outcome = await opts.submit(
        {
          kind: 'complete_market_work',
          taskId: serverTaskId,
          jobKind: binding.jobKind,
          completedTargets: binding.targets.map((t) => ({ sku: t.sku, qty: t.qty })),
          independent,
          hintsUsed,
        },
        { commandId: input.command.commandId, operationId: serverTaskId },
      );
      if (!outcome.ok) throw new MarketEconomyCommandError(outcome);
      const credited = outcome.detail?.creditedAmount;
      adapter.forget(input.taskId);
      return {
        taskId: input.taskId,
        authoritative: true,
        stage: 'settled',
        settledAtMs: nowMs(),
        // 工资只认服务端回执的实发金额（complete_market_work 的 detail.creditedAmount；本地模式没有金额就不带）
        ...(typeof credited === 'number' ? { rewardCoins: credited } : {}),
        ...(typeof outcome.serverRevision === 'number' ? { serverRevision: outcome.serverRevision } : {}),
        commandId: input.command.commandId,
      } satisfies SettlementReceipt;
    },
    async cancel(input) {
      // 服务端没有取消超市打工任务的命令：只出本地回执，运行层据此逆序释放本地占用；服务端那行按 expires_at 自己过期
      adapter.forget(input.taskId);
      return { taskId: input.taskId, stage: input.reason === 'expired' ? 'expired' : 'cancelled', cancelledAtMs: nowMs(), reason: input.reason } satisfies CancelReceipt;
    },
  };
  return adapter;
}



// ───────────────────── 打工任务（三个岗位共用的那份内容与进度） ─────────────────────

export interface MarketWorkTask {
  /** 内核工单号：签发时是客户端起的稳定编号（mwork_<班次号>）；重新进店恢复的就是服务端工单号（mwt_…） */
  readonly taskId: string;
  readonly job: MarketRoleId;
  /** 难度档（由掌握度定；恢复的工单取投影的 difficultyTier）；投影不带内容的恢复工单为 null */
  readonly difficulty: 1 | 2 | 3 | null;
  /** 服务端核对的工作目标（交回时原样带回）；投影不带内容的恢复工单为空 */
  readonly targets: readonly MarketWorkTarget[];
  /** 服务端确认过的工单号（本地模式是 local_…；签发结果未知时为 null） */
  serverTaskId: string | null;
  /** 采购帮手 / 收银员的顾客货单；补货员为 null */
  readonly order: SupermarketWorkOrder | null;
  /** 补货员的补货清单；其它岗位为 null */
  readonly restock: SupermarketRestockTask | null;
  /** 刷新页面后从服务端投影恢复、但货单 / 清单内容已不在：只能放弃，不能交回 */
  readonly contentLost: boolean;
  /** 服务端截止时刻（恢复时从投影带回；签发时服务端的答复不带） */
  readonly expiresAtMs?: number;
  /** 接单那次的班次号（issue_market_work_task.shiftId；签发结果未知时重试沿用同一个）；恢复出来的工单不再签发，不带 */
  readonly shiftId?: string;
  /** 采购帮手已拿到的货（sku → 数量） */
  picked: Map<string, number>;
  /** 补货员手里 / 推车上的货 */
  carried: Map<string, number>;
  /** 补货员已上架的货 */
  delivered: Map<string, number>;
  usingTrolley: boolean;
}

/**
 * 这次页面会话里这位角色手上的超市打工任务（货单 / 清单 / 进度）。服务端的 activeTasks 投影不带这些内容，重新进店（切到小镇再回来）
 * 时从这里接回；刷新页面后没有了，工单只能按投影恢复成「进行中但没有内容」。结算 / 取消 / 被接管时清掉。
 */
const rememberedTasks = new Map<string, MarketWorkTask>();

/**
 * 本页面会话里被玩家（或换岗前的放掉）显式 cancel('cancelled') 的超市工单 taskId（含服务端 taskId）。
 * 服务端没有取消超市工单的命令、行要等 expires_at 才过期；若不在会话内记下「已明确放弃」，玩家下班离店再进会被 enrichVisit 重新 adopt、
 * 强制穿回制服并触发员工禁推车（图2）。刷新/掉线等非取消场景不写这里，59 号原样恢复能力不受影响。
 */
const cancelledMarketWorkTaskIds = new Map<string, Set<string>>();

function markMarketWorkTaskCancelled(characterId: string, task: Pick<MarketWorkTask, 'taskId' | 'serverTaskId'>): void {
  const set = cancelledMarketWorkTaskIds.get(characterId) ?? new Set<string>();
  set.add(task.taskId);
  if (task.serverTaskId) set.add(task.serverTaskId);
  cancelledMarketWorkTaskIds.set(characterId, set);
}

export function rememberMarketWorkTask(characterId: string, task: MarketWorkTask): void {
  rememberedTasks.set(characterId, task);
}

export function recallMarketWorkTask(characterId: string): MarketWorkTask | null {
  return rememberedTasks.get(characterId) ?? null;
}

export function forgetMarketWorkTask(characterId: string): void {
  rememberedTasks.delete(characterId);
}

/** 单测隔离用：清空显式取消名单（或指定角色的名单） */
export function clearCancelledMarketWorkTaskIds(characterId?: string): void {
  if (characterId) cancelledMarketWorkTaskIds.delete(characterId);
  else cancelledMarketWorkTaskIds.clear();
}

// ───────────────────── 从服务端投影重建工单内容（补充 1：刷新页面后恢复） ─────────────────────

/** 投影里的目标对应哪个在架商品：服务端签发时按 resolveSupermarketSku 归一过，这里认不出就当投影没有内容 */
function targetItem(sku: string): (typeof SUPERMARKET_ITEMS)[number] | undefined {
  return SUPERMARKET_ITEMS.find((it) => it.id === sku);
}

/**
 * 采购帮手 / 收银员的货单：条目就是服务端核对的目标（sku / 数量），请求句按 speechGroups 的权威句式重建（与签发时同一种说法）；
 * 顾客服务端没记（market_work_tasks 没有顾客列，顾客是客户端签发时挑的），按名册重新挑一位；订单号 = 服务端工单号（稳定、唯一）。
 */
function workOrderFromTargets(taskId: string, targets: readonly MarketWorkTarget[], rng: Rng): SupermarketWorkOrder {
  const items: WorkOrderLine[] = targets.map((t, idx) => {
    const item = targetItem(t.sku);
    if (!item) throw new Error(`Supermarket work task "${taskId}" has an unknown target sku "${t.sku}"`);
    const variants = formatSkuRequestVariants(item.id, t.qty);
    const picked = variants[idx % variants.length] ?? variants[0];
    return { item, qty: t.qty, requestEn: picked.en, requestZh: picked.zh };
  });
  const customer = rng.pick([...SUPERMARKET_CUSTOMERS]);
  const total = items.reduce((sum, x) => sum + x.item.price * x.qty, 0);
  return {
    orderId: taskId,
    npcId: customer.npcId,
    customerEn: customer.en,
    customerZh: customer.zh,
    items,
    spokenLines: items.map((x) => x.requestEn),
    total,
  };
}

/**
 * 补货员的清单：条目就是服务端核对的目标（需补数量），当前库存取此刻货架上的（刷新后场景的货架是初始库存）；档位标签 / 手持与
 * 推车上限沿 createRestockTask 的那一份（不另抄一张档位表），只把随机生成的条目换成服务端那几条。
 */
function restockFromTargets(
  taskId: string,
  difficulty: 1 | 2 | 3,
  targets: readonly MarketWorkTarget[],
  shelfStocks: Readonly<Record<string, number>>,
  rng: Rng,
): SupermarketRestockTask {
  const tier = createRestockTask(difficulty, rng, shelfStocks, taskId);
  const lines: RestockTaskLine[] = targets.map((t) => {
    const item = targetItem(t.sku);
    if (!item) throw new Error(`Supermarket work task "${taskId}" has an unknown target sku "${t.sku}"`);
    const currentShelf = Math.max(0, shelfStocks[t.sku] ?? 0);
    return { skuId: item.id, en: item.en, zh: item.zh, icon: item.icon, currentShelf, targetShelf: currentShelf + t.qty, neededQty: t.qty };
  });
  const totalNeeded = lines.reduce((s, l) => s + l.neededQty, 0);
  return { ...tier, lines, totalNeeded, suggestTrolley: totalNeeded > tier.maxHandCarry };
}

// ───────────────────── 工单顾客的参与者申请（59 号 §4.1） ─────────────────────

/**
 * 工单顾客的两站：从入口进来，到收银台前的排队位。场景先按 §4.1 申请参与者（种类 / 岗位 / 资格策略 / 过期都记在租约上，
 * 这两站就是租约的 stops），再把参与者句柄交给 MarketSimulation.spawnWorkCustomer 接管走位——一个分配入口，sim 不再开第二笔
 * 租约（它已经走向出口、同一笔租约要续回排队位时用的也是这两站）。
 */
export const MARKET_CUSTOMER_STOPS = [
  { mapId: 'supermarket', anchorId: 'm_entry_in', activity: 'leave', facing: 'right' },
  { mapId: 'supermarket', anchorId: 'm_queue_2', activity: 'queue', facing: 'right' },
] as const;

/** 与 worldNpcs.ParticipantRequest 同形（结构兼容）：这里只写超市这一种申请，core 不 import ui */
export interface MarketCustomerParticipantRequest {
  readonly venueId: 'supermarket';
  readonly taskId: string;
  readonly kind: 'resident_customer';
  readonly roleId: MarketRoleId;
  readonly eligiblePolicyId: string;
  readonly candidates: readonly string[];
  readonly stops: typeof MARKET_CUSTOMER_STOPS;
  readonly final: 'stay';
  readonly expiresAtMs?: number;
}

/**
 * 工单顾客借不到人时还要不要再借（59 号 §4.1；50–60 集成验收 2026-12-16 修）：新一张单的顾客经常就是刚被服务过的同一位居民，
 * 她还走在上一单的离场路上（还车 → 出口），租约到走出出口才结束，这时申请得到 BUSY。以前只借一次，借不到只提示
 * 「现在过不来」，工单一直停在等待接待。规则：BUSY 每隔 intervalMs 再借一次，最多 maxAttempts 次（之后才提示）；
 * 其它失败（资格 / 路线 / 过期 / 策略）重借也不会成，直接交回场景提示。attemptsSoFar = 已经借过的次数（含这一次）。
 */
export const MARKET_CUSTOMER_LEASE_RETRY = { intervalMs: 1000, maxAttempts: 15 } as const;

/** 这一次借不到之后多久再借（毫秒）；null = 不再借 */
export function marketCustomerLeaseRetryMs(code: string, attemptsSoFar: number): number | null {
  if (code !== 'BUSY') return null;
  return attemptsSoFar < MARKET_CUSTOMER_LEASE_RETRY.maxAttempts ? MARKET_CUSTOMER_LEASE_RETRY.intervalMs : null;
}

/** 工单顾客的参与者申请：就是货单上的那位实名居民，资格策略 = 场所目录里的 participantPolicyId（supermarket） */
export function marketCustomerParticipantRequest(
  task: MarketWorkTask,
  venue: VenueDefinition,
  nowMs?: number,
): MarketCustomerParticipantRequest {
  const npcId = task.order?.npcId;
  if (!npcId) throw new Error(`Market work task "${task.taskId}" has no customer to request`);
  const effectiveExpiresAtMs =
    task.expiresAtMs !== undefined
      ? nowMs !== undefined && task.expiresAtMs <= nowMs
        ? nowMs + 120_000
        : task.expiresAtMs
      : undefined;
  return {
    venueId: 'supermarket',
    taskId: `market-customer:${npcId}`,
    kind: 'resident_customer',
    roleId: task.job,
    eligiblePolicyId: venue.participantPolicyId,
    candidates: [npcId],
    stops: MARKET_CUSTOMER_STOPS,
    final: 'stay',
    ...(effectiveExpiresAtMs !== undefined ? { expiresAtMs: effectiveExpiresAtMs } : {}),
  };
}

/**
 * 打工流程里属于服务流程的可见计时（ms）：入职后老板菜单重开的那一下。值只写一份——serviceClocks 的 VISIBLE_TIMING_PRESETS
 * （与银行叫号 / 过号、公交离场缓冲同一张表），场景经宿主的可见时钟用它（页面隐藏即冻结），不用裸 scope.after。
 */
export const MARKET_WORK_TIMING = {
  HIRE_MENU_REOPEN_MS: VISIBLE_TIMING_PRESETS.MARKET_HIRE_MENU_REOPEN_MS,
} as const;

// ───────────────────── 宿主端口（SceneServiceHost 结构上满足它） ─────────────────────

export interface MarketWorkHostEvent {
  readonly type: string;
  readonly taskId: string;
  readonly reason?: string;
  readonly error?: unknown;
}

export interface MarketWorkHost {
  startWorkOrder(options: Omit<IssueTaskOptions, 'venueId'>): Promise<ActiveServiceTaskRecord>;
  confirmArrival(taskId: string, opts?: TaskGuardOptions): ActiveServiceTaskRecord;
  markReady(taskId: string, opts?: TaskGuardOptions): ActiveServiceTaskRecord;
  settleWorkOrder(taskId: string, payload?: Readonly<Record<string, unknown>>, opts?: TaskGuardOptions): Promise<SettlementReceipt>;
  cancelWorkOrder(taskId: string, reason?: 'cancelled' | 'expired', opts?: TaskGuardOptions): Promise<CancelOutcome>;
  close(reason: 'shop_closed' | 'takeover'): void;
  bindRelease(taskId: string, kind: 'participantLease' | 'stationOccupancy' | 'actionLock', release: () => void): void;
  on(listener: (event: MarketWorkHostEvent) => void): () => void;
  getWorkOrder(taskId: string): ActiveServiceTaskRecord | undefined;
  listWorkOrders(): readonly ActiveServiceTaskRecord[];
  readonly closedReason: 'shop_closed' | 'takeover' | null;
  /** 宿主的可见时钟：服务流程里的短计时约在它上面 */
  readonly visibleClock: { scheduleAfter(delayMs: number, cb: () => void): { cancel(): void } };
  readonly serverClock: { isTaskExpired(expiresAtServerMs?: number): boolean };
}

/** 进店 / 重连答复里宿主用得到的两样（ShopVisitDto 满足它） */
export interface MarketVisitLike {
  readonly serverTimeMs: number;
  readonly activeTasks?: readonly ActiveTaskProjection[];
}

// ───────────────────── 反馈给场景的事件 ─────────────────────

/** 一次失败的结算 / 签发：kind 见文件头「失败分类」；retryable / offline / status / code / 双语提示与网关的失败同形 */
export interface MarketWorkFailure {
  readonly kind: 'unknown' | 'terminal' | 'rejected' | 'local';
  readonly commandId: string;
  readonly code: string;
  readonly retryable: boolean;
  readonly offline: boolean;
  /** 服务端拒绝时的 HTTP 状态（收银台重试条按网关的形状拿回去）；本地挡下的没有 */
  readonly status?: number;
  readonly messageEn: string;
  readonly messageZh: string;
}

export type MarketWorkNotice =
  | { readonly type: 'issued'; readonly task: MarketWorkTask }
  | { readonly type: 'issueFailed'; readonly job: MarketRoleId; readonly failure: MarketWorkFailure }
  /** 重新进店 / 重连后从服务端投影接回的未结打工任务（contentLost 的那张只能放弃） */
  | { readonly type: 'adopted'; readonly task: MarketWorkTask }
  | { readonly type: 'settled'; readonly task: MarketWorkTask; readonly rewardCoins: number | null }
  | { readonly type: 'settleFailed'; readonly task: MarketWorkTask; readonly failure: MarketWorkFailure }
  | { readonly type: 'ended'; readonly task: MarketWorkTask; readonly reason: 'cancelled' | 'expired' | 'shop_closed' | 'takeover' };

/** 工位 / 顾客 / 动作锁的真实释放动作：场景把自己的状态接在这里，回滚链按逆序调用 */
export interface MarketWorkHooks {
  /** 工单顾客进场（签发 / 重新进店恢复）：场景按 §4.1 申请参与者，再让 MarketSimulation 接管走位 */
  customerEnter(task: MarketWorkTask): void;
  /** 工单顾客离场（结算 / 取消 / 过期 / 打烊 / 被接管）：从出口走出去，不瞬移 */
  customerLeave(taskId: string): void;
  /** 工位释放：补货员手里 / 推车上的货（第二参数）放回仓库架、收银台扫描灯熄灭 */
  stationRelease(taskId: string, carried: ReadonlyMap<string, number>): void;
  /** 动作锁释放：岗位空出来（可以接下一单 / 下班） */
  actionLockRelease(taskId: string): void;
  /** 给孩子看的反馈（toast / 音效 / 气泡）由场景按通知自己写 */
  notify(notice: MarketWorkNotice): void;
}

export interface MarketWorkSessionOptions {
  readonly host: MarketWorkHost;
  readonly adapter: SupermarketSettlementAdapter;
  readonly characterId: string;
  readonly rng: Rng;
  /** 此刻的掌握度档位（adaptiveLevelOf）：补货员看 math_restock，其余岗位看 math_checkout */
  readonly levelOf: (dimension: 'math_checkout' | 'math_restock') => 1 | 2 | 3;
  /** 现在的货架库存（补货清单按它定当前库存与目标） */
  readonly shelfStocks: () => Readonly<Record<string, number>>;
  /**
   * 66 号：真实仓库库存（可选）。传入时补货清单按货架缺口与仓库真实可出量取小，不虚构拿不到的货；
   * 省略 = 只按货架缺口生成（旧契约 / 测试不提供仓库时保持原行为）。
   */
  readonly warehouseStocks?: () => Readonly<Record<string, number>>;
  readonly hooks: MarketWorkHooks;
}

export type MarketSettleResult = { readonly ok: true; readonly receipt: SettlementReceipt } | { readonly ok: false; readonly failure: MarketWorkFailure };

export interface MarketSettleOptions {
  /** 这次交回的稳定命令号（丢包重试、收银台的重试按钮都复用它，服务端按它幂等）；省略 = complete_<工单号> */
  readonly commandId?: string;
  /**
   * 收银员在收银台里是否独立完成、用了几次提示（complete_market_work 的 independent / hintsUsed）。
   * 省略时按这张工单用过的提示算（noteHint）：没用过 = 独立完成，用过就不算。
   */
  readonly independent?: boolean;
  readonly hintsUsed?: number;
  /** 交回失败由调用方自己展示（收银台有自己的重试条）：不再发 settleFailed 通知 */
  readonly quiet?: boolean;
}

/** 网关的失败 → 给场景的失败（kind 见文件头「失败分类」）；只带网关结果里那几个字段（含 HTTP 状态） */
const failureOf = (kind: MarketWorkFailure['kind'], failure: MarketEconomyFailure): MarketWorkFailure => ({
  kind,
  commandId: failure.commandId,
  code: failure.code,
  retryable: failure.retryable,
  offline: failure.offline,
  ...(failure.status !== undefined ? { status: failure.status } : {}),
  messageEn: failure.messageEn,
  messageZh: failure.messageZh,
});

/**
 * 三个岗位在运行层上的打工会话（59 号 §5.1 的 enter/start → issued → arrived → ready → settling/settled → depart，cancel/expire，unknown）。
 * 一位角色在一家店同时只有一张打工任务（场景原有约束）：换岗先放掉手上的，再接新的。
 */
export class MarketWorkSession {
  private current: MarketWorkTask | null = null;
  /** 签发结果未知的那张：下次点同一岗位时原样重试（同 commandId、同目标），服务端按 commandId 幂等重放 */
  private pending: MarketWorkTask | null = null;
  /** 手上这张工单到目前用过几次提示（采购帮手的「重听订单」）；换了一张工单从 0 重新计 */
  private hints = 0;
  /**
   * enrichVisit 按投影重建好的工单内容（服务端工单号 → 难度 / 目标 / 货单或清单）：宿主的 rehydrated 事件只带工单号，
   * 内容到那里接回。投影缺内容 / 内容认不出（陌生 sku、非法档位）的不登记——那张只能按「没有内容」恢复（给放弃）。
   */
  private readonly rebuiltContent = new Map<string, { difficulty: 1 | 2 | 3; targets: readonly MarketWorkTarget[]; order: SupermarketWorkOrder | null; restock: SupermarketRestockTask | null }>();
  private starting = false;
  private readonly offHost: () => void;

  constructor(private readonly opts: MarketWorkSessionOptions) {
    this.offHost = opts.host.on((event) => this.onHostEvent(event));
  }

  dispose(): void {
    this.offHost();
  }

  /** 此刻手上的打工任务（没有为 null） */
  get task(): MarketWorkTask | null {
    return this.current;
  }

  /** 这张工单在内核里的阶段（已不在内核里为 null） */
  stage(task = this.current): 'issued' | 'active' | 'ready' | 'settling' | null {
    const stage = task ? this.opts.host.getWorkOrder(task.taskId)?.authoritativeStage : undefined;
    return stage === 'issued' || stage === 'active' || stage === 'ready' || stage === 'settling' ? stage : null;
  }

  /**
   * 接单（§5.1「enter/start」行）：按掌握度生成货单 / 补货清单 → 登记签发内容 → 宿主签发（营业守卫、按 commandId 幂等、
   * 资源按固定顺序申请）→ 把工位 / 动作锁 / 顾客的释放绑进回滚链。采购帮手 / 收银员带一位居民顾客（single_customer），
   * 补货员没有顾客（none：内核不排票、不占队列位）。
   */
  async start(job: MarketRoleId): Promise<MarketWorkTask | null> {
    if (this.starting) return null;
    this.starting = true;
    try {
      if (this.opts.host.closedReason !== null) {
        this.opts.hooks.notify({ type: 'issueFailed', job, failure: failureOf('local', localFailure('', 'HOST_CLOSED', '店铺的营业会话已经结束了。', "The shop's business session has ended.")) });
        return null;
      }
      // 换岗：先放掉手上的工单（服务端任务不取消，按自己的截止时刻过期）
      if (this.current) await this.cancel('cancelled');
      // 签发结果未知的那张原样重试（同 commandId、同目标），否则按掌握度重新生成
      const task = this.pending && this.pending.job === job ? this.pending : this.freshTask(job);
      this.pending = null;
      if (!task) {
        // 66 号：真实货架全满 / 仓库无货 → 空单不签发、不提交（连 planIssue / startWorkOrder 都不调）
        this.opts.hooks.notify({
          type: 'issueFailed',
          job,
          failure: failureOf('local', localFailure('', 'NO_RESTOCK_NEEDED', '货架已经补满，现在不需要补货。', 'The shelves are full. No restock is needed right now.')),
        });
        return null;
      }
      if (!task.shiftId || task.difficulty === null) return null;
      this.opts.adapter.planIssue({ clientTaskId: task.taskId, jobKind: job, difficultyTier: task.difficulty, targets: task.targets, shiftId: task.shiftId });
      try {
        await this.opts.host.startWorkOrder({
          taskId: task.taskId,
          serviceId: job,
          roleId: job,
          ...(task.order ? { customerId: task.order.npcId } : {}),
          // 班次号 / 签发命令号都是稳定的：丢包重试、双击都是同一条命令
          commandId: `issue_${task.taskId}`,
        });
      } catch (error) {
        if (error instanceof MarketEconomyCommandError) {
          if (isUnknownCommandResult(error.failure)) this.pending = task;
          this.opts.hooks.notify({
            type: 'issueFailed',
            job,
            failure: failureOf(isUnknownCommandResult(error.failure) ? 'unknown' : isTerminalMarketWorkRejection(error.failure) ? 'terminal' : 'rejected', error.failure),
          });
        } else {
          // 内核的守卫（打烊 / 班次 / 过期）：工单没签发出来，什么都没占
          const messageZh = error instanceof Error ? error.message : String(error);
          this.opts.hooks.notify({ type: 'issueFailed', job, failure: failureOf('local', localFailure(`issue_${task.taskId}`, 'START_REFUSED', messageZh)) });
        }
        this.opts.adapter.forget(task.taskId);
        return null;
      }
      task.serverTaskId = this.opts.adapter.serverTaskIdOf(task.taskId);
      this.current = task;
      this.hints = 0;
      rememberMarketWorkTask(this.opts.characterId, task);
      this.bindReleases(task);
      // 采购 / 收银有顾客：签发之后才拿得到工单号去申请参与者（§4.1），场景按它借人、让 sim 接管走位
      if (task.order) this.opts.hooks.customerEnter(task);
      this.opts.hooks.notify({ type: 'issued', task });
      return task;
    } finally {
      this.starting = false;
    }
  }

  /** 到位（§5.1「arrived」行）：顾客真的走到了排队位（采购 / 收银），或补货员第一次从仓库架取货。已到位 / 已就绪的不再推进 */
  confirmArrival(): void {
    const task = this.current;
    if (!task || this.stage(task) !== 'issued') return;
    this.opts.host.confirmArrival(task.taskId);
    // 恢复出来的工单可能货已经拿齐了：到位即就绪
    if (this.isComplete()) this.markReady();
  }

  /** 就绪（§5.1「ready」行）：领域验证器说货拿齐 / 货架补齐后才允许交回；内核只认从 active 到 ready */
  markReady(): void {
    const task = this.current;
    if (!task || this.stage(task) !== 'active') return;
    this.opts.host.markReady(task.taskId);
  }

  /** 货拿齐（采购帮手：marketCommerce.validateWorkOrderPicked）/ 货架补齐（补货员：每条清单的目标数）；没有内容的工单永远不算完成 */
  isComplete(): boolean {
    const task = this.current;
    if (!task || task.contentLost) return false;
    if (task.order) return validateWorkOrderPicked(task.order, task.picked, false).complete;
    if (task.restock) return task.restock.lines.every((line) => (task.delivered.get(line.skuId) ?? 0) >= line.neededQty);
    return false;
  }

  /** 还差哪些货（采购帮手交付前给孩子看的）；不是采购帮手为空 */
  missingPicks(): readonly { skuId: string; en: string; zh: string; need: number; have: number }[] {
    const task = this.current;
    return task?.order ? validateWorkOrderPicked(task.order, task.picked, false).missing : [];
  }

  /** 顶部状态槽的进度：采购帮手 = 已拿 / 货单总数，补货员 = 已上架 / 需补总数；其它为 null */
  progress(): { done: number; total: number } | null {
    const task = this.current;
    if (!task) return null;
    if (task.order) {
      return { done: [...task.picked.values()].reduce((s, n) => s + n, 0), total: task.order.items.reduce((s, x) => s + x.qty, 0) };
    }
    if (task.restock) return { done: [...task.delivered.values()].reduce((s, n) => s + n, 0), total: task.restock.totalNeeded };
    return null;
  }

  // ── 领域进度（库存的增减在场景里做，这里只记工单上的进度） ──

  /** 可取数量来自当前活动工单。视图在移动前和实际拿取前复核。 */
  remainingPick(skuId: string, expectedTaskId?: string): number {
    const task = this.current;
    const record = task ? this.opts.host.getWorkOrder(task.taskId) : undefined;
    const stage = record?.authoritativeStage;
    if (!task?.order || task.job !== 'shopping_assistant' || task.contentLost ||
        (expectedTaskId !== undefined && task.taskId !== expectedTaskId) ||
        (stage !== 'issued' && stage !== 'active') ||
        this.opts.host.serverClock.isTaskExpired(record?.expiresAtServerMs ?? task.expiresAtMs)) return 0;
    const line = task.order.items.find(({ item }) => item.id === skuId);
    return line ? Math.max(0, line.qty - (task.picked.get(skuId) ?? 0)) : 0;
  }

  /** 采购帮手帮顾客拿了 qty 件；拿齐了就绪（ready） */
  pick(skuId: string, qty: number, expectedTaskId?: string): boolean {
    const task = this.current;
    if (!task || !Number.isSafeInteger(qty) || qty <= 0 || qty > this.remainingPick(skuId, expectedTaskId)) return false;
    task.picked.set(skuId, (task.picked.get(skuId) ?? 0) + qty);
    if (this.isComplete()) this.markReady();
    return true;
  }

  /** 补货员从仓库架拿了 amount 件（放回手里 / 推车上） */
  addCarried(skuId: string, amount: number): void {
    const task = this.current;
    if (!task) return;
    task.carried.set(skuId, (task.carried.get(skuId) ?? 0) + amount);
  }

  carriedOf(skuId: string): number {
    return this.current?.carried.get(skuId) ?? 0;
  }

  carriedTotal(): number {
    const task = this.current;
    return task ? [...task.carried.values()].reduce((s, n) => s + n, 0) : 0;
  }

  usingTrolley(): boolean {
    return this.current?.usingTrolley ?? false;
  }

  toggleTrolley(): void {
    if (this.current) this.current.usingTrolley = !this.current.usingTrolley;
  }

  /**
   * 补货员把手里这个 sku 放上货架（库存的增减由场景在同一同步栈 returnStock 做）：返回实际放得下的数量。
   * 66 号：交付量 = min(持有量, 工单该行剩余量, 此刻真实货架缺口（公共 stockShortage / MARKET_SHELF_CAPACITY）)；
   * 只从 carried 扣、只给 delivered 加实际放得上的部分。货架已满 / 已被别人补上时放不下的留在手里（取消 / 过期 /
   * 释放时由已有 stationRelease 退回仓库），不把整批算完成，也不会因此就绪交回发工资。
   * 过期的 / 非补货工单 / 内容丢失 / 非进行中阶段不交付（与 remainingPick 同一口径）。
   */
  placeCarried(skuId: string): number {
    const task = this.current;
    if (!task || task.job !== 'stock_clerk' || !task.restock || task.contentLost) return 0;
    const record = this.opts.host.getWorkOrder(task.taskId);
    const stage = record?.authoritativeStage;
    if (stage !== 'issued' && stage !== 'active') return 0;
    if (this.opts.host.serverClock.isTaskExpired(record?.expiresAtServerMs ?? task.expiresAtMs)) return 0;
    const held = task.carried.get(skuId) ?? 0;
    if (!Number.isSafeInteger(held) || held <= 0) return 0;
    const line = task.restock.lines.find((l) => l.skuId === skuId);
    if (!line) return 0;
    const remaining = Math.max(0, line.neededQty - (task.delivered.get(skuId) ?? 0));
    if (remaining <= 0) return 0;
    const shortage = stockShortage(this.opts.shelfStocks(), skuId, MARKET_SHELF_CAPACITY);
    const placed = Math.min(held, remaining, shortage);
    if (placed <= 0) return 0;
    if (placed === held) task.carried.delete(skuId);
    else task.carried.set(skuId, held - placed);
    task.delivered.set(skuId, (task.delivered.get(skuId) ?? 0) + placed);
    if (this.isComplete()) this.markReady();
    return placed;
  }

  /** 手上这张工单到目前用过几次提示 */
  hintsUsed(): number {
    return this.hints;
  }

  /** 用了一次提示（采购帮手点「重听订单」）：记在手上这张工单上，交回时如实报给服务端；手上没有工单就不记 */
  noteHint(): void {
    if (this.current) this.hints += 1;
  }

  /**
   * 交回（§5.1「settling / settled」行）：只能从 ready；经 economyGateway 发 complete_market_work，工资只认回执。
   * 失败：结果未知 → 工单留在 ready、句柄保留，同一 commandId 可重试，不本地发薪；服务端明确说不能再办 → 本地放掉；
   * 其它明确拒绝（钱包装满等）→ 工单留在 ready，解决问题后再试。
   */
  async settle(opts: MarketSettleOptions = {}): Promise<MarketSettleResult> {
    const task = this.current;
    const commandId = opts.commandId ?? (task ? `complete_${task.taskId}` : '');
    if (!task) return { ok: false, failure: failureOf('local', localFailure(commandId, 'NO_TASK', '现在没有手上的打工任务。', 'There is no work task to settle.')) };
    if (task.contentLost) {
      return { ok: false, failure: failureOf('local', localFailure(commandId, 'NO_CONTENT', '这张工单的货单内容没有记录下来，不能交回。', 'This work task has no recorded targets.')) };
    }
    try {
      const receipt = await this.opts.host.settleWorkOrder(
        task.taskId,
        // 收银台交回时给什么报什么；别的岗位（采购帮手直接交付）按这张工单用过几次提示报：用过提示就不算独立完成
        { independent: opts.independent ?? this.hints === 0, hintsUsed: opts.hintsUsed ?? this.hints },
        { command: { commandId, expectedVersion: null } },
      );
      this.finish(task);
      this.opts.hooks.notify({ type: 'settled', task, rewardCoins: receipt.rewardCoins ?? null });
      return { ok: true, receipt };
    } catch (error) {
      if (!(error instanceof MarketEconomyCommandError)) {
        // 内核守卫（还没 ready / 已过期 / 宿主已关）：工单原样留着，什么都没发出去
        const messageZh = error instanceof Error ? error.message : String(error);
        const failure = failureOf('local', localFailure(commandId, 'SETTLE_REFUSED', messageZh));
        if (!opts.quiet) this.opts.hooks.notify({ type: 'settleFailed', task, failure });
        return { ok: false, failure };
      }
      const unknown = isUnknownCommandResult(error.failure);
      const terminal = !unknown && isTerminalMarketWorkRejection(error.failure);
      const failure = failureOf(unknown ? 'unknown' : terminal ? 'terminal' : 'rejected', error.failure);
      if (terminal) {
        // 服务端说这张工单不能再办（已结算过 / 不存在 / 被接管）：本地按逆序放掉，不重试、不本地发薪
        await this.cancel('cancelled');
      }
      if (!opts.quiet) this.opts.hooks.notify({ type: 'settleFailed', task, failure });
      return { ok: false, failure };
    }
  }

  /** 取消 / 过期（§5.1「cancel / expire」行）：只能从未结阶段；本地逆序释放，服务端任务按自己的截止时刻过期 */
  async cancel(reason: 'cancelled' | 'expired' = 'cancelled'): Promise<void> {
    const task = this.current;
    if (!task) return;
    if (reason === 'cancelled') markMarketWorkTaskCancelled(this.opts.characterId, task);
    await this.opts.host.cancelWorkOrder(task.taskId, reason);
    // 内核说没取消成（已在结算中）：以它为准，工单还留着
    if (this.current === task && this.stage(task) === null) this.finish(task);
  }

  /** 营业会话到此为止（被接管 / 打烊按场所政策）：宿主按逆序释放全部未结工单，这里只负责善后与通知 */
  close(reason: 'shop_closed' | 'takeover'): void {
    this.opts.host.close(reason);
  }

  /**
   * 进店 / 重连的答复先经过这里再交给宿主：本店的打工任务只取最新的一张（之前在本地放掉的那些服务端要到截止时刻才过期，
   * 不再接回）。同一次页面会话里接过它的，货单 / 顾客 / 进度从会话记忆里补回；刷新页面后投影带工作目标与难度档的
   * （补充 1），按它重建同一张货单 / 补货清单（内容存进 rebuiltContent，rehydrated 事件只带工单号，到那儿接回）；
   * 两处都没有内容的只能按「进行中但没有内容」恢复（给放弃）。顾客要重新走进店，所以恢复的有顾客的工单按 issued
   * 交给宿主（票 waiting → called），真实到位再推进到 active，与签发时的路径一致。
   */
  enrichVisit(visit: MarketVisitLike): MarketVisitLike {
    // 上一次进店重建的内容到这会儿要么已经被 rehydrated 接走、要么对应的工单被宿主跳过：清掉，不留陈旧内容
    this.rebuiltContent.clear();
    const all = [...(visit.activeTasks ?? [])];
    const cancelledIds = cancelledMarketWorkTaskIds.get(this.opts.characterId);
    // 同一工单会同时出现在营业记录和打工记录中。宿主按 taskId 首次建资源包，
    // 先交无顾客信息的营业记录会漏掉排队票和离场回调。取消的工单也不能从另一份投影复活。
    const work = all.filter(task => task.venueId === 'supermarket' && task.source === 'market_work_tasks');
    const workIds = new Set(work.map(task => task.taskId));
    const newest = work
      .filter(task => !cancelledIds?.has(task.taskId))
      .sort((a, b) => b.issuedAtMs - a.issuedAtMs)[0];
    const rest = all.filter(task => task.venueId !== 'supermarket' || (
      task.source !== 'market_work_tasks' &&
      !(task.source === 'shop_operations' && (workIds.has(task.taskId) || cancelledIds?.has(task.taskId)))
    ));
    if (!newest) return { serverTimeMs: visit.serverTimeMs, activeTasks: rest };
    const remembered = this.rememberedFor(newest);
    if (remembered?.order) {
      // 服务端 market_work_tasks 没有 issued 态（签发即 active），rawStatus 原样是 active；但这位顾客要重新走进店，
      // 到位之前客户端按 issued 交给宿主（票 waiting → called），真实到位（onWorkCustomerArrived）再推进到 active——与签发时同一条路
      return {
        serverTimeMs: visit.serverTimeMs,
        activeTasks: [...rest, { ...newest, stage: 'issued', customerId: remembered.order.npcId }],
      };
    }
    // 刷新页面后：投影带内容就重建（重建出来的顾客是谁只有这里知道，顺手写进给宿主的投影，票才排得上）
    const rebuilt = this.rebuildFromProjection(newest);
    if (rebuilt) {
      this.rebuiltContent.set(newest.taskId, rebuilt);
      if (rebuilt.order) {
        return {
          serverTimeMs: visit.serverTimeMs,
          activeTasks: [...rest, { ...newest, stage: 'issued', customerId: rebuilt.order.npcId }],
        };
      }
    }
    return { serverTimeMs: visit.serverTimeMs, activeTasks: [...rest, newest] };
  }

  private rememberedFor(projection: ActiveTaskProjection): MarketWorkTask | null {
    const remembered = recallMarketWorkTask(this.opts.characterId);
    return remembered && remembered.serverTaskId === projection.taskId ? remembered : null;
  }

  /**
   * 投影带工作目标与难度档（补充 1：刷新页面后恢复）就按它重建工单内容——重进店接着做的是同一张单，不是新随机的一张。
   * 认不出（缺目标 / 缺档位 / 岗位不是超市三岗位 / 陌生 sku）返回 null：那张按「没有内容」恢复，不抛错（恢复不能把孩子卡在店外）。
   */
  private rebuildFromProjection(
    projection: ActiveTaskProjection,
  ): { difficulty: 1 | 2 | 3; targets: readonly MarketWorkTarget[]; order: SupermarketWorkOrder | null; restock: SupermarketRestockTask | null } | null {
    const targets = projection.targets;
    const tier = projection.difficultyTier;
    const job = projection.roleId;
    if (!targets?.length || tier === undefined || (job !== 'shopping_assistant' && job !== 'stock_clerk' && job !== 'cashier')) return null;
    try {
      if (job === 'stock_clerk') {
        return { difficulty: tier, targets, order: null, restock: restockFromTargets(projection.taskId, tier, targets, this.opts.shelfStocks(), this.opts.rng) };
      }
      return { difficulty: tier, targets, order: workOrderFromTargets(projection.taskId, targets, this.opts.rng), restock: null };
    } catch {
      return null;
    }
  }

  private freshTask(job: MarketRoleId): MarketWorkTask | null {
    const difficulty = this.opts.levelOf(job === 'stock_clerk' ? 'math_restock' : 'math_checkout');
    const shiftId = makeId('shift');
    const taskId = `mwork_${shiftId}`;
    const base = {
      taskId,
      job,
      difficulty,
      serverTaskId: null,
      contentLost: false,
      picked: new Map<string, number>(),
      carried: new Map<string, number>(),
      delivered: new Map<string, number>(),
      usingTrolley: false,
      shiftId,
    };
    if (job === 'stock_clerk') {
      // 有效真实货架 stocks 按缺口生成；传了真实仓库时按可出量封顶；空清单（全满 / 没货）返回 null → 不提交空单
      const restock = createRestockTask(
        difficulty,
        this.opts.rng,
        this.opts.shelfStocks(),
        undefined,
        this.opts.warehouseStocks?.(),
      );
      if (restock.lines.length === 0) return null;
      return { ...base, targets: restock.lines.map((line) => ({ sku: line.skuId, qty: line.neededQty })), order: null, restock };
    }
    const order = createSupermarketWorkOrder(difficulty, this.opts.rng);
    return { ...base, targets: order.items.map((x) => ({ sku: x.item.id, qty: x.qty })), order, restock: null };
  }

  private bindReleases(task: MarketWorkTask): void {
    const { host, hooks } = this.opts;
    // 顾客租约：结算后从出口走出去；取消 / 过期 / 打烊 / 被接管同样让她走出口（MarketSimulation.dismissWorkCustomer），不瞬移
    if (task.order) host.bindRelease(task.taskId, 'participantLease', () => hooks.customerLeave(task.taskId));
    // 工位：补货员手里 / 推车上的货放回仓库架（库存守恒），收银台扫描灯熄灭
    host.bindRelease(task.taskId, 'stationOccupancy', () => {
      const carried = new Map(task.carried);
      task.carried.clear();
      task.usingTrolley = false;
      hooks.stationRelease(task.taskId, carried);
    });
    host.bindRelease(task.taskId, 'actionLock', () => hooks.actionLockRelease(task.taskId));
  }

  /** 恢复出来的工单成为手上这张：记进会话记忆、绑上释放、让顾客重新进场 */
  private adopt(task: MarketWorkTask): void {
    this.current = task;
    this.hints = 0;
    rememberMarketWorkTask(this.opts.characterId, task);
    this.bindReleases(task);
    if (task.order) this.opts.hooks.customerEnter(task);
    this.opts.hooks.notify({ type: 'adopted', task });
  }

  private finish(task: MarketWorkTask): void {
    if (this.pending === task) this.pending = null;
    if (recallMarketWorkTask(this.opts.characterId) === task) forgetMarketWorkTask(this.opts.characterId);
    this.opts.adapter.forget(task.taskId);
    if (this.current === task) this.current = null;
  }

  private onHostEvent(event: MarketWorkHostEvent): void {
    switch (event.type) {
      case 'rehydrated': {
        // 宿主从进店答复里恢复了本店的一张打工任务（enrichVisit 只放最新的一张过来）
        const record = this.opts.host.getWorkOrder(event.taskId);
        if (!record || record.roleId === undefined) return;
        const remembered = recallMarketWorkTask(this.opts.characterId);
        const expiresAtMs = record.expiresAtServerMs;
        if (remembered && remembered.serverTaskId === event.taskId) {
          // 同一次会话里接过它：货单 / 顾客 / 进度原样接回，内核工单号换成服务端工单号；交回核对的目标按记忆登记
          const task: MarketWorkTask = { ...remembered, taskId: event.taskId, ...(expiresAtMs !== undefined ? { expiresAtMs } : {}) };
          if (task.difficulty !== null) this.opts.adapter.bindRestored(event.taskId, task.job, task.difficulty, task.targets);
          this.adopt(task);
          return;
        }
        const rebuilt = this.rebuiltContent.get(event.taskId);
        if (rebuilt) {
          // 刷新页面后、投影带内容（补充 1）：按 enrichVisit 重建好的同一张货单 / 清单接回；交回核对的目标按投影登记
          this.rebuiltContent.delete(event.taskId);
          this.opts.adapter.bindRestored(event.taskId, record.roleId as MarketRoleId, rebuilt.difficulty, rebuilt.targets);
          this.adopt({
            taskId: event.taskId,
            job: record.roleId as MarketRoleId,
            difficulty: rebuilt.difficulty,
            targets: rebuilt.targets,
            serverTaskId: event.taskId,
            order: rebuilt.order,
            restock: rebuilt.restock,
            contentLost: false,
            ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
            picked: new Map<string, number>(),
            carried: new Map<string, number>(),
            delivered: new Map<string, number>(),
            usingTrolley: false,
          });
          return;
        }
        // 投影没有内容（旧服务端 / 表里没有或写坏了）：只说明这张工单存在、是哪个岗位、到什么时候过期，只能放弃
        this.adopt({
          taskId: event.taskId,
          job: record.roleId as MarketRoleId,
          difficulty: null,
          targets: [],
          serverTaskId: event.taskId,
          order: null,
          restock: null,
          contentLost: true,
          ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
          picked: new Map<string, number>(),
          carried: new Map<string, number>(),
          delivered: new Map<string, number>(),
          usingTrolley: false,
        });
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

export function createMarketWorkSession(opts: MarketWorkSessionOptions): MarketWorkSession {
  return new MarketWorkSession(opts);
}
