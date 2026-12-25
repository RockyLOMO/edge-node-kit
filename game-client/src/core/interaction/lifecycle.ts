/**
 * 57 号 R3 / R4：统一交互生命周期（纯逻辑，零 DOM / 存储 / 网络依赖）。
 *
 * 一条管线，所有场景共用（不再每张图各写一套「走近 → 执行」）：
 *   实体 ref →（可用动作由 resolveActivation 分型）→ 最近可达站位 → 预约（OccupancyManager）
 *   → 到达 / 姿态 → commit → 反馈 → 取消释放（ActionTransactionController）
 *
 * 硬规则（单测逐条钉住）：
 * 1. 走不到、走过去途中被取消、被新意图抢占、预约失败、离场（isCurrent 变 false）——**一律不执行 perform**，
 *    也**一律不读动作语句**；只按终态给不可达 / 取消反馈。
 * 2. 动作语句只在「真的到达 + perform 报告成功」之后读一次；名词只在激活时读一次（统一激活只读一次）。
 * 3. 不可达 / 被门禁拦下 / 预约失败时事务如实 fail（reason 分别是 unreachable / locked / busy），
 *    绝不出现「事务永远停在 approaching」或「走不到却把动作执行了」。
 * 4. 同一 token 最多提交一次：perform 成功即 commit + settle；取消、失败、抢占都会释放预约。
 *
 * 这里只管生命周期，不碰 DOM、不自己寻路：走位由注入的 walk 端口完成（各场景现有的 PlayerWalker 封装），
 * 语音由注入的 voice 端口完成（各场景现有的 SceneVoiceQueue）。
 */
import type { ActionFailureReason, ActionIntent, SceneEntityRef, TypedActionResult } from '../scene/contracts';
import type { ActionTransactionController } from '../scene/interaction/actionTransaction';
import { occupancySlotKey, type OccupancyManager, type OccupancyPriority } from '../scene/navigation/spatialAnchors';
import type { Vec2 } from '../home/roomNav';

/** 走不到时的统一英文反馈（场景可以自己再补气泡 / 中文） */
export const INTERACTION_UNREACHABLE_MESSAGE_EN = "I can't reach it.";
/** 站位已被别人占用时的统一英文反馈 */
export const INTERACTION_BUSY_MESSAGE_EN = 'Someone is already there.';
/** 被门禁 / 策略边界拦下时的统一英文反馈 */
export const INTERACTION_BLOCKED_MESSAGE_EN = 'I am not allowed to go there.';

/** 走位端口的派发结果（与 core/scene/actorMovement 的 WalkDispatchStatus 同义，避免 core 反向依赖实现细节） */
export type InteractionWalkStatus = 'already_in_range' | 'walking' | 'blocked' | 'unreachable';

export interface InteractionWalkRequest {
  /** 目标站位（走「走到某个点」的端口时必填；走「走到某件家具旁」的端口时可省略） */
  readonly stand?: Vec2;
  /** 到达后朝向的目标 x（面朝对象） */
  readonly faceX?: number;
  readonly alternates?: readonly Vec2[];
  readonly reachTolerance?: number;
  readonly destRingAt?: Vec2;
  readonly onArrive: () => void;
  readonly onCancel?: () => void;
  /** 走位层给不给落点都行：生命周期只用「走不到」这个结论 */
  readonly onUnreachable?: (pt?: Vec2) => void;
}

export type InteractionWalkPort = (req: InteractionWalkRequest) => InteractionWalkStatus;

/** R4：绑定在 definition / action 能力上的语音与音效引用 */
export interface InteractionVoiceRefs {
  /** 对象名词：激活时读一次 */
  readonly noun?: { readonly en: string; readonly zh?: string };
  /** 动作语句组 id：只有到达并成功提交后才读；没绑定就不读 */
  readonly actionGroupId?: string;
  /** 绑定在 definition / action 上的音效 id（由场景映射到自己的 audio 能力） */
  readonly soundId?: string;
}

export interface InteractionVoicePort {
  /** 激活时读一次对象名词（不消耗动作句轮换游标） */
  noun?(refs: InteractionVoiceRefs): void;
  /** 到达并成功提交后读动作语句 */
  action?(refs: InteractionVoiceRefs): void;
  /** 走不到（场景自己的不可达反馈；走位层已经给过反馈时可以不实现） */
  unreachable?(messageEn: string): void;
  /** 途中被取消 */
  cancelled?(): void;
}

export interface InteractionReserveSpec {
  readonly owner: SceneEntityRef;
  readonly anchorId: string;
  readonly priority?: OccupancyPriority;
}

export type InteractionPerformResult =
  | void
  | boolean
  | TypedActionResult<unknown>
  | Promise<void | boolean | TypedActionResult<unknown>>;

export interface InteractionRequest {
  readonly actorId: string;
  readonly target: SceneEntityRef;
  readonly actionId: string;
  readonly stand?: Vec2;
  readonly faceX?: number;
  readonly alternates?: readonly Vec2[];
  readonly reachTolerance?: number;
  /** 需要排他的站位 / 座位 / 取货点：先预约，走到再占用，取消 / 失败自动释放 */
  readonly reserve?: InteractionReserveSpec;
  readonly voice?: InteractionVoiceRefs;
  /** 场景自己的「这一程还算数吗」（离场、换目标、组件卸载）；返回 false 就不执行 perform */
  readonly isCurrent?: () => boolean;
  /** 到达后的姿态 + 业务提交；返回 false / { ok: false } / 抛错 = 没有提交成功 → 不读动作语句 */
  readonly perform: (ctx: { readonly token: number }) => InteractionPerformResult;
  /** 终态回调：每个 token 恰好一次 */
  readonly onSettled?: (outcome: InteractionOutcome) => void;
}

export type InteractionStatus =
  | 'pending'
  | 'committed'
  | 'rejected'
  | 'unreachable'
  | 'blocked'
  | 'cancelled'
  | 'failed';

export interface InteractionOutcome {
  readonly status: InteractionStatus;
  readonly token: number;
  readonly actionId: string;
  readonly target: SceneEntityRef;
  readonly messageEn?: string;
}

export interface InteractionLifecyclePorts {
  readonly actions: ActionTransactionController;
  readonly occupancy?: OccupancyManager | null;
  /** 没有走位端口 = 已经在位，直接执行（测试与「已在座位上」的原地动作用） */
  readonly walk?: InteractionWalkPort | null;
  readonly voice?: InteractionVoicePort | null;
}

function isThenable(value: unknown): value is Promise<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

function isActionResult(value: unknown): value is TypedActionResult<unknown> {
  return typeof value === 'object' && value !== null && 'ok' in (value as Record<string, unknown>);
}

export class InteractionLifecycle {
  constructor(private readonly ports: InteractionLifecyclePorts) {}

  /**
   * 发起一次交互意图。返回同步可判定的终态；仍在路上时返回 pending，终态通过 onSettled 送达。
   */
  run(req: InteractionRequest): InteractionOutcome {
    const { actions, occupancy, voice } = this.ports;
    const intent: ActionIntent = { actorId: req.actorId, actionId: req.actionId, target: req.target };
    const exec = actions.begin(intent);
    const token = exec.token;
    const base = { token, actionId: req.actionId, target: req.target } as const;

    let settled = false;
    let last: InteractionOutcome = { ...base, status: 'pending' };
    const finish = (status: InteractionStatus, messageEn?: string): InteractionOutcome => {
      const outcome: InteractionOutcome = messageEn ? { ...base, status, messageEn } : { ...base, status };
      if (settled) return last;
      settled = true;
      last = outcome;
      req.onSettled?.(outcome);
      return outcome;
    };

    if (token <= 0) return finish('cancelled');

    // R4：统一激活只读一次名词（走不走得过去都只读这一次）
    if (req.voice) voice?.noun?.(req.voice);

    let slotKey: string | null = null;
    const priority: OccupancyPriority = req.reserve?.priority ?? 3;
    if (req.reserve && occupancy) {
      slotKey = occupancySlotKey(req.reserve.owner, req.reserve.anchorId);
      const reserved = occupancy.reserve(slotKey, req.actorId, token, priority);
      if (!reserved.ok) {
        if (actions.isCurrent(req.actorId, token)) actions.fail(req.actorId, token, 'busy', INTERACTION_BUSY_MESSAGE_EN);
        return finish('rejected', INTERACTION_BUSY_MESSAGE_EN);
      }
      // 释放交给事务本身：fail / cancelActor 都会 occupancy.releaseToken(token)。
      // 这里不能再挂「结束时释放」的 cleanup——settle 也会跑 cleanup，那样人坐下去站位就被放掉了。
      actions.markStage(req.actorId, token, 'reserved');
    }

    const succeed = (): InteractionOutcome => {
      // perform 已经报告成功：业务写入不可回滚，事务记账尽力而为（被抢占时不再补记），但动作语句照读——它是「到达并做成」的如实反馈
      const committed = actions.commit(req.actorId, token, () => ({ ok: true as const }));
      if (committed.ok) actions.settle(req.actorId, token);
      if (req.voice) voice?.action?.(req.voice);
      return finish('committed');
    };

    const reject = (reason: ActionFailureReason, messageEn?: string): InteractionOutcome => {
      if (actions.isCurrent(req.actorId, token)) actions.fail(req.actorId, token, reason, messageEn);
      return finish(reason === 'cancelled' ? 'cancelled' : 'rejected', messageEn);
    };

    const applyResult = (value: void | boolean | TypedActionResult<unknown>): void => {
      if (settled) return;
      if (value === false) {
        reject('invalid');
        return;
      }
      if (isActionResult(value)) {
        if (value.ok) succeed();
        else reject(value.reason, value.messageEn);
        return;
      }
      succeed();
    };

    const arrive = (): void => {
      if (settled) return;
      if (!actions.isCurrent(req.actorId, token) || (req.isCurrent && !req.isCurrent())) {
        if (actions.isCurrent(req.actorId, token)) actions.cancelActor(req.actorId, 'superseded');
        finish('cancelled');
        return;
      }
      if (!actions.markStage(req.actorId, token, 'performing')) {
        finish('cancelled');
        return;
      }
      if (slotKey && occupancy) occupancy.occupy(slotKey, req.actorId, token, priority);
      let result: InteractionPerformResult;
      try {
        result = req.perform({ token });
      } catch {
        reject('invalid');
        return;
      }
      if (isThenable(result)) {
        void result.then(
          (value) => applyResult(value as void | boolean | TypedActionResult<unknown>),
          () => {
            if (!settled) reject('invalid');
          },
        );
        return;
      }
      applyResult(result);
    };

    const cancel = (): void => {
      if (settled) return;
      if (actions.isCurrent(req.actorId, token)) actions.cancelActor(req.actorId, 'walk_cancelled');
      voice?.cancelled?.();
      finish('cancelled');
    };

    const unreachable = (): void => {
      if (settled) return;
      if (actions.isCurrent(req.actorId, token)) {
        actions.fail(req.actorId, token, 'unreachable', INTERACTION_UNREACHABLE_MESSAGE_EN);
      }
      voice?.unreachable?.(INTERACTION_UNREACHABLE_MESSAGE_EN);
      finish('unreachable', INTERACTION_UNREACHABLE_MESSAGE_EN);
    };

    const blocked = (): void => {
      if (settled) return;
      if (actions.isCurrent(req.actorId, token)) {
        actions.fail(req.actorId, token, 'locked', INTERACTION_BLOCKED_MESSAGE_EN);
      }
      finish('blocked', INTERACTION_BLOCKED_MESSAGE_EN);
    };

    const walk = this.ports.walk;
    if (!walk) {
      arrive();
      return last;
    }

    actions.markStage(req.actorId, token, 'approaching');
    let status: InteractionWalkStatus;
    try {
      status = walk({
        stand: req.stand,
        faceX: req.faceX,
        alternates: req.alternates,
        reachTolerance: req.reachTolerance,
        destRingAt: req.stand,
        onArrive: arrive,
        onCancel: cancel,
        onUnreachable: () => unreachable(),
      });
    } catch {
      unreachable();
      return last;
    }
    // 走位层同步给过结论（已在范围内 / 同步不可达 / 同步被拦）：以它为准，绝不重复结算
    if (settled) return last;
    if (status === 'unreachable') {
      unreachable();
      return last;
    }
    if (status === 'blocked') {
      blocked();
      return last;
    }
    if (status === 'already_in_range') {
      arrive();
      return last;
    }
    return last;
  }
}
