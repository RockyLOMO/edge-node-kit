import type { EconomyProjectionDto } from '../../../../../shared/protocol';
import { isOpenFashionJobStage, type FashionCommand, type FashionJob } from '../../../../../shared/service/fashionWork';
import type { FashionRoleId } from '../../../../../shared/service/service-contracts';
import { makeId } from '../../rng';
import {
  isUnknownCommandResult, type CommandFailureLike, type ServiceSettlementAdapter,
  type SettlementReceipt, type RehydrateTaskSnapshot,
} from '../contracts';
import type { ServiceRegistry, CancelOutcome } from '../serviceRuntime';

type WorkCommand = Exclude<FashionCommand, { kind: 'fashion_finish' | 'fashion_pet' }>;
type Evidence = Extract<FashionCommand, { kind: 'advance_fashion_work' }>['evidence'];
type WorkResult = {
  ok: true;
  commandId: string;
  projection: EconomyProjectionDto;
  detail?: Record<string, unknown>;
} | (CommandFailureLike & { ok: false; messageZh: string });
type Submit = (command: WorkCommand, commandId: string) => Promise<WorkResult>;

/** 只依赖公共工单宿主的行为。核心不依赖 SceneScope、DOM 或网关。 */
interface WorkHost {
  runtime: { registry: ServiceRegistry };
  readonly releasedTaskIds: ReadonlySet<string>;
  rehydrateFromServer(snapshot: RehydrateTaskSnapshot): unknown;
  confirmArrival(taskId: string): unknown;
  completeStep(taskId: string, stepId: string): unknown;
  markReady(taskId: string): unknown;
  settleWorkOrder(taskId: string): Promise<SettlementReceipt>;
  cancelWorkOrder(taskId: string): Promise<CancelOutcome>;
}

class FashionSettlement implements ServiceSettlementAdapter {
  readonly venueId = 'boutique';
  readonly adapterId = this.venueId;
  readonly isAuthoritative = true;
  private pending?: { key: string; command: WorkCommand; commandId: string };
  private sending = false;
  private current: FashionJob | null = null;
  private host?: WorkHost;
  get job() {
    // 释放即从 HUD 和工位撤下。宿主重试取消仍需要内部记录和原 commandId。
    return this.current && !this.host?.releasedTaskIds.has(this.current.jobId) ? this.current : null;
  }
  get busy() { return this.sending; }
  constructor(private readonly submit: Submit) {}

  bind(host: WorkHost) {
    if (this.host && this.host !== host) throw new Error('Work session already belongs to another host');
    this.host = host;
    const self = this;
    return {
      get job() { return self.job; },
      get busy() { return self.busy; },
      issue: this.issueOrder.bind(this), recover: this.recover.bind(this),
      advance: this.advance.bind(this), settleCurrent: this.settleCurrent.bind(this),
      cancelCurrent: this.cancelCurrent.bind(this),
    };
  }

  /** 未知回执保留同一个请求和 ID。不能以更换岗位或答案的方式覆盖待确认交易。 */
  private async send(key: string, command: WorkCommand) {
    if (this.sending) throw new Error('Please wait / 正在确认');
    if (this.pending && this.pending.key !== key) throw new Error('Retry the last step / 请先重试上一步');
    const request = this.pending ??= { key, command, commandId: makeId('fashion') };
    this.sending = true;
    try {
      const result = await this.submit(request.command, request.commandId);
      if (!result.ok) {
        if (!isUnknownCommandResult(result)) this.pending = undefined;
        throw Object.assign(new Error(result.messageZh), { code: result.code, status: result.status });
      }
      this.pending = undefined;
      return result;
    } finally {
      this.sending = false;
    }
  }

  recover(job: FashionJob | null) {
    if (this.busy || !job || !isOpenFashionJobStage(job.stage) || this.current?.jobId === job.jobId) return;
    if (this.current || !this.host) throw new Error('Invalid work session');
    this.host.rehydrateFromServer({
      taskId: job.jobId, venueId: this.venueId, roleId: job.role, serviceId: job.role,
      customerId: job.customerId, authoritativeStage: job.stage,
      issuedAtServerMs: job.issuedAtMs, expiresAtServerMs: job.expiresAtMs,
      completedStepIds: job.stage === 'ready' ? ['issue_fashion_work', 'advance_fashion_work'] : ['issue_fashion_work'],
    });
    this.current = job;
  }

  async issueOrder(role: FashionRoleId) {
    if (this.current && !this.job) throw new Error('Checking the previous order / 正在确认上一笔，请稍后重试');
    if (this.current) throw new Error('Finish your order first / 先完成当前订单');
    const result = await this.send(role, { kind: 'issue_fashion_work', role, requestId: makeId('order') });
    const job = result.projection.fashionJob;
    if (!job) throw new Error('Missing active order / 订单已结束');
    this.recover(job);
    return job;
  }

  async advance(evidence: Evidence) {
    const job = this.job;
    if (!this.host || !job || job.stage === 'ready') throw new Error('No active step');
    const stepId = job.steps[job.sequence];
    if (!stepId) throw new Error('Unknown order step');
    const result = await this.send(job.jobId + '/' + job.sequence, {
      kind: 'advance_fashion_work', jobId: job.jobId, sequence: job.sequence + 1, stepId,
      fromStage: job.stage, evidence,
    });
    const updated = result.projection.fashionJob;
    if (!updated || updated.jobId !== job.jobId || updated.sequence !== job.sequence + 1) throw new Error('Order changed / 订单已更新');
    if (job.stage === 'issued') this.host.confirmArrival(job.jobId);
    if (updated.stage === 'ready') {
      this.host.completeStep(job.jobId, 'advance_fashion_work');
      this.host.markReady(job.jobId);
    }
    this.current = updated;
    return updated;
  }

  async settleCurrent() {
    if (!this.job || !this.host) throw new Error('No active order');
    return this.host.settleWorkOrder(this.job.jobId);
  }

  async settle({ taskId }: Parameters<ServiceSettlementAdapter['settle']>[0]): Promise<SettlementReceipt> {
    if (this.current?.jobId !== taskId || this.current.stage !== 'ready') throw new Error('Order is not ready');
    const result = await this.send('complete/' + taskId, { kind: 'complete_fashion_work', jobId: taskId });
    this.current = null;
    return {
      taskId, authoritative: true, stage: 'settled', settledAtMs: result.projection.serverTimeMs,
      commandId: result.commandId, serverRevision: result.projection.serverRevision, metadata: result.detail,
      rewardCoins: typeof result.detail?.creditedAmount === 'number' ? result.detail.creditedAmount : undefined,
    };
  }

  async cancelCurrent() {
    if (!this.current || !this.host) return;
    if ((this.pending && !this.pending.key.startsWith('cancel/')) || this.sending) throw new Error('Retry the last step / 请先重试上一步');
    await this.host.cancelWorkOrder(this.current.jobId);
  }

  async cancel({ taskId, reason }: Parameters<ServiceSettlementAdapter['cancel']>[0]) {
    if (this.current?.jobId !== taskId) throw new Error('Unknown order');
    const result = await this.send('cancel/' + taskId, { kind: 'cancel_fashion_work', jobId: taskId });
    this.current = null;
    return { taskId, stage: 'cancelled' as const, cancelledAtMs: result.projection.serverTimeMs, reason };
  }
}

export const createFashionSettlementAdapter = (submit: Submit) => new FashionSettlement(submit);
export function fashionSession(host: WorkHost) {
  const adapter = host.runtime.registry.getSettlementAdapter('boutique');
  if (!(adapter instanceof FashionSettlement)) throw new Error('Missing fashion settlement adapter');
  return adapter.bind(host);
}
