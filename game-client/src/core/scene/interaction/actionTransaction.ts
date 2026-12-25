/**
 * 统一动作事务生命周期管理器（纯逻辑，零 DOM 依赖）。
 *
 * 管线（§4.1 & §18.5）：
 *   prepare/validate -> reserve -> approach -> perform -> commit -> settle -> release
 *
 * 保证：
 * - 同一角色发起新意图时自动取消其尚未提交（committed === false）的旧执行，释放预约并跑清理回调；
 * - 一旦进入 committed，取消/离场不能撤销已成功的业务写入，仅停止后续 UI 呈现；
 * - 同一 token 最多 commit 一次，防止连点/双击重复发币、重复扣库存或重复播放动画；
 * - 每次状态跃迁发有限枚举 SceneEvent，携带 sceneId + sessionId + token，杜绝跨场景串音/迟到回调。
 */
import type {
  ActionFailureReason,
  ActionIntent,
  SceneEvent,
  SceneEventListener,
  SceneEventType,
  TypedActionResult,
} from '../contracts';
import type { OccupancyManager } from '../navigation/spatialAnchors';

export type ActionStage =
  | 'preparing'
  | 'reserved'
  | 'approaching'
  | 'performing'
  | 'submitting'
  | 'committed'
  | 'settled'
  | 'cancelled'
  | 'failed';

export interface ActionExecution {
  readonly token: number;
  readonly sceneId: string;
  readonly sessionId: string;
  readonly intent: ActionIntent;
  stage: ActionStage;
  committed: boolean;
  /** 关联的幂等权威命令编号（进入 submitting 后不允许普通取消直接当作失败重发新 ID） */
  commandId?: string;
  failureReason?: ActionFailureReason;
  readonly cleanups: Array<() => void>;
}

export class ActionTransactionController {
  private nextToken = 1;
  private readonly activeByActor = new Map<string, ActionExecution>();
  private readonly listeners = new Set<SceneEventListener>();
  private disposed = false;

  constructor(
    readonly sceneId: string,
    readonly sessionId: string,
    private readonly occupancy?: OccupancyManager,
  ) {}

  onEvent(listener: SceneEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(
    type: SceneEventType,
    token: number,
    actorId?: string,
    target?: ActionIntent['target'],
    detail?: Readonly<Record<string, unknown>>,
  ): void {
    if (this.disposed) return;
    const ev: SceneEvent = {
      sceneId: this.sceneId,
      sessionId: this.sessionId,
      token,
      type,
      actorId,
      target,
      detail,
    };
    for (const fn of [...this.listeners]) {
      fn(ev);
    }
  }

  /** 开启新的动作意图，取消该角色之前尚未提交的旧事务 */
  begin(intent: ActionIntent): ActionExecution {
    if (this.disposed) {
      return {
        token: 0,
        sceneId: this.sceneId,
        sessionId: this.sessionId,
        intent,
        stage: 'cancelled',
        committed: false,
        cleanups: [],
      };
    }
    const prev = this.activeByActor.get(intent.actorId);
    if (prev && prev.stage !== 'settled' && prev.stage !== 'cancelled' && prev.stage !== 'failed') {
      this.cancelActor(intent.actorId, 'superseded');
    }
    const token = this.nextToken++;
    const exec: ActionExecution = {
      token,
      sceneId: this.sceneId,
      sessionId: this.sessionId,
      intent,
      stage: 'preparing',
      committed: false,
      cleanups: [],
    };
    this.activeByActor.set(intent.actorId, exec);
    this.emit('action.started', token, intent.actorId, intent.target, { actionId: intent.actionId });
    return exec;
  }

  /** 核验 token 是否仍为该角色当前有效且未终止的事务 */
  isCurrent(actorId: string, token: number): boolean {
    if (this.disposed || token <= 0) return false;
    const cur = this.activeByActor.get(actorId);
    if (!cur || cur.token !== token) return false;
    return cur.stage !== 'cancelled' && cur.stage !== 'failed';
  }

  currentOf(actorId: string): ActionExecution | null {
    return this.activeByActor.get(actorId) ?? null;
  }

  /** 注册取消/结束时的局部清理回调（如清理目的地圈、飞行代理、临时定时） */
  addCleanup(actorId: string, token: number, fn: () => void): void {
    const cur = this.activeByActor.get(actorId);
    if (!cur || cur.token !== token) return;
    cur.cleanups.push(fn);
  }

  markStage(actorId: string, token: number, stage: 'reserved' | 'approaching' | 'performing' | 'submitting', commandId?: string): boolean {
    if (!this.isCurrent(actorId, token)) return false;
    const cur = this.activeByActor.get(actorId)!;
    if (cur.committed) return false;
    cur.stage = stage;
    if (commandId) cur.commandId = commandId;
    return true;
  }

  /** 异步权威事务提交：保留 commandId，超时/切图不把提交中误判为取消 */
  async commitAsync<T = void>(
    actorId: string,
    token: number,
    commandId: string,
    fn: () => Promise<TypedActionResult<T>>,
  ): Promise<TypedActionResult<T>> {
    if (!this.isCurrent(actorId, token)) {
      return { ok: false, reason: 'cancelled' };
    }
    const cur = this.activeByActor.get(actorId)!;
    if (cur.committed) {
      return { ok: false, reason: 'already_committed' };
    }
    cur.stage = 'submitting';
    cur.commandId = commandId;
    const res = await fn();
    if (!res.ok) {
      if (!this.disposed && this.activeByActor.get(actorId)?.token === token) {
        this.fail(actorId, token, res.reason, res.messageEn);
      }
      return res;
    }
    cur.committed = true;
    cur.stage = 'committed';
    return res;
  }

  /** 原子提交守卫：同一 token 只能成功提交一次 */
  commit<T = void>(actorId: string, token: number, fn: () => TypedActionResult<T>): TypedActionResult<T> {
    if (!this.isCurrent(actorId, token)) {
      return { ok: false, reason: 'cancelled' };
    }
    const cur = this.activeByActor.get(actorId)!;
    if (cur.committed) {
      return { ok: false, reason: 'already_committed' };
    }
    const res = fn();
    if (!res.ok) {
      this.fail(actorId, token, res.reason, res.messageEn);
      return res;
    }
    cur.committed = true;
    cur.stage = 'committed';
    return res;
  }

  settle(actorId: string, token: number, detail?: Readonly<Record<string, unknown>>): void {
    const cur = this.activeByActor.get(actorId);
    if (!cur || cur.token !== token) return;
    cur.stage = 'settled';
    this.runCleanups(cur);
    this.emit('action.completed', token, actorId, cur.intent.target, {
      actionId: cur.intent.actionId,
      ...detail,
    });
  }

  fail(actorId: string, token: number, reason: ActionFailureReason, messageEn?: string): void {
    const cur = this.activeByActor.get(actorId);
    if (!cur || cur.token !== token) return;
    if (cur.committed) return;
    cur.stage = 'failed';
    cur.failureReason = reason;
    this.occupancy?.releaseToken(token);
    this.runCleanups(cur);
    this.emit('action.failed', token, actorId, cur.intent.target, {
      actionId: cur.intent.actionId,
      reason,
      ...(messageEn ? { messageEn } : {}),
    });
  }

  cancelActor(actorId: string, reason = 'cancelled'): boolean {
    const cur = this.activeByActor.get(actorId);
    if (!cur) return false;
    if (cur.stage === 'settled' || cur.stage === 'cancelled' || cur.stage === 'failed') return false;
    // 已提交或正在等待服务器确认的权威事务不可回滚，只清理本地视觉表现
    if (cur.committed || cur.stage === 'submitting') {
      this.runCleanups(cur);
      return false;
    }
    cur.stage = 'cancelled';
    cur.failureReason = 'cancelled';
    this.occupancy?.releaseToken(cur.token);
    this.runCleanups(cur);
    this.emit('action.cancelled', cur.token, actorId, cur.intent.target, {
      actionId: cur.intent.actionId,
      reason,
    });
    return true;
  }

  cancelAll(reason = 'scene_reset'): void {
    for (const actorId of [...this.activeByActor.keys()]) {
      this.cancelActor(actorId, reason);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.cancelAll('scene_disposed');
    this.disposed = true;
    this.activeByActor.clear();
    this.listeners.clear();
  }

  private runCleanups(exec: ActionExecution): void {
    while (exec.cleanups.length > 0) {
      const fn = exec.cleanups.pop()!;
      try {
        fn();
      } catch {
        /* 清理阶段不阻断后续释放 */
      }
    }
  }
}
