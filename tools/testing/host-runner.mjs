/**
 * 71 号 T-06 执行宿主：每台物理机一个常驻进程，从协调端增量领取工作单元（§3.1、§3.2、§3.3、§6）。
 *
 * 时序：ready → pull（带资源快照与续租）→ 本地最新采样复核预算 → accept → 收到 ack 才启动 → started → done（落盘后 ack）。
 * - 整个会话只持有本机一个重任务租约（withHeavyLease），全部子命令共享同一个 CPU 父组（resources.mjs / job-win.ps1 单写者调速）；
 * - 在线路数、CPU/内存准入、吞吐反馈由 worker-policy.mjs 的准入控制器闭环决定，协调端发来的 offer 还要过本地准入才启动；
 * - 运行授权每 heartbeatPushMs 续租、grantTtlMs 失效：宿主失去有效授权即停领并终止本授权树；协调端不可达超过授权期同样自停；
 * - 并发区间内失败且与其他单元真实重叠的单元，待其余单元排空后单独重跑一次（passed-alone / failed-alone），串行失败零追加；
 * - 动态视觉分片完成即增量合并到 <报告根>/<runId>/dynamic/<specKey>（与 visual:review --pull 的远端路径契约一致）；
 * - 选测范围、隔离清单与动态视觉契约模块按候选仓库根目录加载（repo-modules.mjs），调度运行时本身来自受控运行时。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus as osCpus, freemem, release as osRelease, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { runWithAdmissionTicket, withHeavyLease } from '../agent/resources.mjs';
import { compileThreadEnv, createAdmissionController, resolveWorkerPolicy } from '../playwright/worker-policy.mjs';
import { mergeCaptureWithRetry } from './capture-merge.mjs';
import { batchEnvOverrides, batchRunDirFor, shardEnvOverrides, shardRunDirFor } from './commands.mjs';
import { aggregateVisualInspection, collectDynamicCaptures, evidenceKey, executionContext, reportRoot, writeReport } from './evidence.mjs';
import { managedPhaseTimeoutMs } from './estimate.mjs';
import { fingerprint, git } from './git.mjs';
import { dvMergeForRoot, dvSelectionForRoot } from './repo-modules.mjs';
import { createResourceHistory } from './resource-history.mjs';
import { hardwareKeyOf, loadSchedulerPolicy, SCHEDULER_ERRORS, taskCategoryOf } from './scheduler-policy.mjs';
import { runPhase } from './phase-exec.mjs';
import { inputDigests } from './reuse.mjs';
import { batchUnitKey, shardUnitKey, specKeyOf as specKeyOfPath } from './units.mjs';
import { timeoutPolicy, timeoutReport, unitTimeoutArgs } from './timeout-policy.mjs';
import { timingSummary } from './timing.mjs';

const INLINE_RESULT_BYTES = 16 * 1024;
const ARTIFACT_CHUNK_BYTES = 36 * 1024; // 36 KiB 原始 → base64 48 KiB + 信封 < 64 KiB 帧上限
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const isCancelledCode = (code) => code === 130;

class ControlError extends Error {
  constructor(message, { status = null, code = null, body = null } = {}) {
    super(message);
    this.name = 'ControlError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/**
 * 协调端控制通道客户端：帧信封严格按 §3.2（version/runId/machineId/sessionId/seq/kind/payload），同一会话串行发送。
 * 网络层失败用同一 seq 重试（服务端按 seq 幂等，重复帧只重发确认）；缺号按服务端给的 expectedSeq 补发。
 */
export class ControlClient {
  constructor({ url, token, runId, machineId, sessionId, onContact = () => {} }) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') throw new Error('control channel must be a loopback http URL');
    this.base = parsed.origin;
    this.token = token;
    this.runId = runId;
    this.machineId = machineId;
    this.sessionId = sessionId;
    this.nextSeq = 1;
    this.lastContactAt = 0;
    this.onContact = onContact;
    this.chain = Promise.resolve();
  }

  enqueue(job) {
    const result = this.chain.then(job, job);
    this.chain = result.catch(() => {});
    return result;
  }

  async #post(path, frame, timeoutMs) {
    let response;
    try {
      response = await fetch(this.base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
        body: JSON.stringify(frame),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new ControlError(`control channel request failed: ${error.message}`);
    }
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    if (response.status >= 200 && response.status < 300) {
      this.lastContactAt = Date.now();
      this.onContact();
      this.nextSeq = Math.max(this.nextSeq, (Number.isInteger(body?.ackOfSeq) ? body.ackOfSeq : frame.seq) + 1);
      return body;
    }
    throw new ControlError(`control channel HTTP ${response.status}`, { status: response.status, code: body?.code ?? null, body });
  }

  send(kind, path, payload, { timeoutMs = 30_000 } = {}) {
    return this.enqueue(async () => {
      for (let attempt = 1; ; attempt++) {
        const seq = this.nextSeq;
        const frame = { version: 1, runId: this.runId, machineId: this.machineId, sessionId: this.sessionId, seq, kind, payload };
        try {
          return await this.#post(path, frame, timeoutMs);
        } catch (error) {
          if (error.status === 409 && error.code === 'SEQ_GAP') {
            this.nextSeq = Number.isInteger(error.body?.expectedSeq) ? error.body.expectedSeq : this.nextSeq;
            continue;
          }
          // 4xx（除 SEQ_GAP）是明确的协议/会话/权限拒绝，重试无意义且会放大故障：立即抛出由上层分类处理
          if (error.status >= 400 && error.status < 500) throw error;
          if (attempt >= 5) throw error;
          this.nextSeq = seq;
          await sleep(Math.min(8000, 400 * 2 ** attempt));
        }
      }
    });
  }
}

function safeName(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'x';
}

function mergeMetrics(metrics) {
  const out = { cpuUserMs: 0, cpuKernelMs: 0, coreSeconds: 0, peakCommittedBytes: 0, cpuSamples1s: [], machineBusySamples1s: [], commands: 0 };
  for (const item of metrics ?? []) {
    if (!item) continue;
    out.commands += 1;
    out.cpuUserMs += Number(item.cpuUserMs) || 0;
    out.cpuKernelMs += Number(item.cpuKernelMs) || 0;
    out.coreSeconds += Number(item.coreSeconds) || ((Number(item.cpuUserMs) || 0) + (Number(item.cpuKernelMs) || 0)) / 1000;
    out.peakCommittedBytes = Math.max(out.peakCommittedBytes, Number(item.peakCommittedBytes) || 0);
    if (Array.isArray(item.cpuSamples1s)) out.cpuSamples1s.push(...item.cpuSamples1s);
    if (Array.isArray(item.machineBusySamples1s)) out.machineBusySamples1s.push(...item.machineBusySamples1s);
  }
  return out.commands ? out : null;
}

/**
 * 宿主侧结论分类：产品断言/构建失败不跨机重跑；工具、通道、租约与超时类归基础设施。
 * - code 130：被取消（授权撤销、会话结束或协调端取消）；
 * - code 1（测试断言失败）或已执行出命令的构建/类型检查非零退出：产品失败；
 * - 其余非零（无法起命令、证据读不出、受管命令异常退出）：基础设施失败。
 */
export function classifyHostOutcome(outcome, { cancelled = false, phaseKind = '' } = {}) {
  if (cancelled || isCancelledCode(outcome?.code)) return { failureKind: 'cancelled', infraFailure: true };
  const code = Number(outcome?.code) || 0;
  if (!code) return { failureKind: null, infraFailure: false };
  const executed = (outcome.commands ?? []).some((command) => Number.isInteger(command.exitCode) && command.exitCode !== 0 && command.metrics);
  if (code === 1 || (executed && phaseKind === 'build')) return { failureKind: 'product', infraFailure: false };
  return { failureKind: 'infrastructure', infraFailure: true };
}

export class HostSession {
  constructor(config, { json = false, inform = (line) => console.error(line) } = {}) {
    this.config = config;
    this.json = json;
    this.inform = inform;
    this.policy = config.policyFull ?? loadSchedulerPolicy();
    this.plan = config.plan;
    this.runId = config.runId;
    this.hostRunId = config.hostRunId ?? config.runId;
    this.machineId = config.machineId;
    this.isLocal = this.machineId === 'local';
    this.sessionId = `${safeName(this.machineId)}-${randomBytes(6).toString('hex')}`;
    this.sessionAbort = new AbortController();
    this.activeUnits = new Map();     // ledgerUnitId -> unit record（done 上报完成前一直保留）
    this.completed = [];              // 已向协调端报告的最终单元结果
    this.mergeChain = Promise.resolve();
    this.captureSources = new Map();  // specKey -> Set<dir>
    this.mergeProblems = [];
    this.mergedAttempts = new Set();
    this.serialUntilMs = 0;
    this.isolatedRetried = new Set();
    this.isolatedRetryChain = Promise.resolve();  // 本机单独复测串行队列：多个并发失败复测依次执行，绝不互等
    this.isolatedRetryBusy = 0;                   // 排队或正在单独复测的数量；>0 时本机 freeSlots 报 0 不领新单
    this.concurrencyIssues = [];
    this.stopped = false;
    this.controlLost = false;
    this.dirty = true;
    this.reporting = 0;
    this.seq = 0;
    this.execSeq = 0;
    this.reportFailures = [];
    this.evidenceConflict = false;
    this.startedAt = new Date().toISOString();
  }

  runningCount() {
    let count = 0;
    for (const unit of this.activeUnits.values()) if (!unit.done) count++;
    return count;
  }

  async run() {
    const { plan, config } = this;
    if (!plan || typeof plan !== 'object') throw new Error('host config is missing the verification plan');
    if (!/^[0-9a-f]{64}$/.test(String(plan.workspaceFingerprint ?? ''))) throw new Error('host config plan has no workspace fingerprint');
    if (config.policy && (config.policy.policyHash !== this.policy.policyHash || config.policy.policyVersion !== this.policy.policyVersion)) {
      this.inform(`Blocked · scheduler policy version mismatch between coordinator and runtime (${config.policy.policyVersion} vs ${this.policy.policyVersion})`);
      return 2;
    }
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(String(this.hostRunId))) throw new Error('hostRunId must be a safe short id');
    const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
    this.root = root;
    this.inform(`Runner starting ${this.runId}`);
    try {
      return await withHeavyLease((lease) => this.runUnderLease(lease), {
        taskId: `host:${this.machineId}`, priority: 'normal', worktree: root,
        signal: this.sessionAbort.signal,
        onQueued: () => this.inform('Queued for the machine test slot'),
        onRecovered: ({ token, taskId, confirmedDead }) => this.inform(`recovered the heavy-task lease left by a stopped run (token ${token}${taskId ? ', task ' + taskId : ''}, pids ${confirmedDead.join(', ')})`),
      });
    } catch (error) {
      if (this.controlLost || /CONTROL_LEASE_LOST|aborted/i.test(String(error?.message))) {
        this.inform(`Host session ended without a valid control grant (${error?.message ?? error})`);
        return 130;
      }
      throw error;
    }
  }

  async runUnderLease({ env: leaseEnv, signal: leaseSignal }) {
    const { config } = this;
    const root = this.root;
    // 协调端 plan 的 root/repoId 指向协调端工作树：宿主必须换成本机检出路径，结果/证据目录才会落在本机（远端 <repo>/.git/agent-runtime/...）
    const localRepoId = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    const plan = { ...this.plan, root, repoId: localRepoId };
    this.localPlan = plan;
    const { policy } = this;
    const baseRunDir = join(reportRoot(plan), this.hostRunId);
    const workRoot = join(baseRunDir, this.isLocal ? 'host-local' : 'host');
    const artifactsRoot = join(baseRunDir, 'dynamic');
    this.baseRunDir = baseRunDir;
    this.workRoot = workRoot;
    this.artifactsRoot = artifactsRoot;
    mkdirSync(workRoot, { recursive: true });
    const signal = leaseSignal ? AbortSignal.any([leaseSignal, this.sessionAbort.signal]) : this.sessionAbort.signal;
    this.signal = signal;

    if (fingerprint(root) !== plan.workspaceFingerprint) {
      this.inform(`Blocked · 运行清单与当前工作区内容不一致（${plan.workspaceFingerprint.slice(0, 12)} ≠ ${fingerprint(root).slice(0, 12)}）`);
      return 3;
    }
    const context = executionContext(root, plan);
    this.context = context;
    const cpuList = osCpus();
    const logicalCpus = cpuList.length;
    const totalMemMb = Math.round(totalmem() / 1048576);
    this.logicalCpus = logicalCpus;
    this.totalMemMb = totalMemMb;
    // 资源历史的记录与预测共用同一个硬件指纹（记录和预测键一致才能命中）
    this.hardwareKey = hardwareKeyOf({ cpuModel: cpuList[0]?.model, logicalCpus, totalMemMb, platform: process.platform, osRelease: osRelease(), nodeMajor: process.versions.node.split('.')[0] });

    const controlUrl = process.env.XW_HOST_CONTROL_URL || this.config.controlUrl;
    if (!controlUrl) { this.inform('Blocked · host config has no control channel URL'); return 2; }
    this.client = new ControlClient({ url: controlUrl, token: this.config.controlToken, runId: this.runId, machineId: this.machineId, sessionId: this.sessionId });

    const bootId = this.bootId ?? (this.bootId = randomBytes(6).toString('hex'));
    const ready = await this.client.send('ready', '/v1/ready', {
      requestId: this.config.requestId, machineId: this.machineId, sessionId: this.sessionId, context, bootId,
      hardwareKey: this.hardwareKey, isLocal: this.isLocal, speedFactor: 1,
      hostInfo: { cpus: logicalCpus, totalMemMb, node: process.version, hostRunId: this.hostRunId, workRoot, artifactsRoot, bootId, selfStop: true },
    });
    if (ready?.payload?.ok !== true) { this.inform('Blocked · coordinator rejected the host session: ' + (ready?.payload?.code ?? 'no acknowledgement')); return 2; }
    if (ready.payload.policyHash && ready.payload.policyHash !== policy.policyHash) {
      this.inform(`Blocked · ${SCHEDULER_ERRORS.VERSION_MISMATCH}: coordinator policy ${String(ready.payload.policyHash).slice(0, 12)} differs from runtime ${policy.policyHash.slice(0, 12)}`);
      return 2;
    }
    this.inform(`Runner started ${this.runId}`);

    // 授权失约自停：协调端不可达超过授权期即停领并终止本授权树
    const watchdog = setInterval(() => {
      if (this.finishing || this.controlLost) return;
      if (Date.now() - this.client.lastContactAt > policy.lease.grantTtlMs - 2000) {
        this.controlLost = true;
        this.inform(`Host control grant lost: no coordinator contact for ${Math.round((Date.now() - this.client.lastContactAt) / 1000)}s; stopping all units on this machine`);
        for (const unit of this.activeUnits.values()) unit.abort?.abort(new Error('CONTROL_LEASE_LOST'));
        this.sessionAbort.abort(new Error('CONTROL_LEASE_LOST'));
        this.wake?.();
      }
    }, 1000);
    watchdog.unref?.();

    const workerPolicy = resolveWorkerPolicy(leaseEnv, { cpus: logicalCpus, totalMemMb, policy });
    this.workerPolicy = workerPolicy;
    const resourceHistory = createResourceHistory({ policy, machineId: this.machineId });
    this.resourceHistory = resourceHistory;
    const hardwareKey = this.hardwareKey;
    const admission = createAdmissionController({
      policy, machineId: this.machineId, cpus: logicalCpus, totalMemMb, concurrencyCap: workerPolicy.maxTarget,
      predictor: ({ category, unitSignature, concurrencyTier }) => resourceHistory.predict({ hardwareKey, category, unitSignature, concurrencyTier, machineId: this.machineId, fallbackSeconds: null }),
      recorder: (sample) => { void resourceHistory.record({ ...sample, hardwareKey, machineId: this.machineId }).catch(() => {}); },
      pendingWorkAvailable: () => !this.stopped,
    });
    this.admission = admission;
    admission.start();
    const sweeper = setInterval(() => {
      try { this.sweepGrants(); } catch { /* 下一拍重试 */ }
    }, 1000);
    sweeper.unref?.();

    try {
      return await this.pullLoop({ leaseEnv, signal });
    } finally {
      this.finishing = true;
      clearInterval(watchdog);
      clearInterval(sweeper);
      admission.stop();
    }
  }

  /** 运行授权续租与撤销：到期前未续上（或协调端撤销）的在途单元立即终止本授权树。 */
  sweepGrants() {
    const now = Date.now();
    for (const unit of this.activeUnits.values()) {
      if (unit.done || unit.abort.signal.aborted) continue;
      const expired = unit.grantExpiresAtMs && now >= unit.grantExpiresAtMs - 500;
      if (unit.cancelled || expired) {
        unit.cancelled = true;
        unit.cancelReason ??= expired ? 'grant expired without renewal' : 'cancelled by coordinator';
        this.inform(`Unit cancel ${unit.offer.unitId} (${unit.cancelReason})`);
        unit.abort.abort(new Error(unit.cancelReason));
      }
    }
  }

  effectiveSlots() {
    const snap = this.admission.snapshot();
    let slots = Math.max(1, Math.min(this.workerPolicy.maxTarget, snap.effectiveMaxTarget ?? snap.target ?? 1));
    if (Date.now() < this.serialUntilMs) slots = Math.min(slots, 1);
    return slots;
  }

  candidateFor(offer) {
    const item = offer.item ?? {};
    return {
      unitId: offer.unitId ?? offer.ledgerUnitId,
      category: item.category ?? taskCategoryOf({ phaseId: item.phaseId, kind: item.phaseKind, files: item.files, shard: item.shard }),
      unitSignature: item.unitSignature, seconds: item.standardSeconds, toolFilesCount: item.files?.length ?? 1,
      resources: item.resources ?? [], exclusiveResources: item.exclusiveResources ?? [], exclusive: item.exclusive === true, exclusiveKey: item.exclusiveKey ?? null,
    };
  }

  async pull() {
    const snap = this.admission.snapshot();
    const freeSlots = this.isolatedRetryBusy > 0 ? 0 : Math.max(0, this.effectiveSlots() - this.runningCount());
    const snapshot = {
      logicalCpus: this.logicalCpus, totalMemMb: this.totalMemMb, freeMemMb: Math.round(freemem() / 1048576),
      machineCpuPercent: Number.isFinite(snap.B) ? snap.B : null, groupCpuPercent: Number.isFinite(snap.T) ? snap.T : null,
      activeCount: this.runningCount(), reservedCount: 0, concurrencyTarget: snap.target ?? null, maxConcurrencyTarget: this.workerPolicy.maxTarget,
      serialOnly: snap.serialOnly === true, freeSlots, seq: ++this.seq, bootId: this.bootId ?? (this.bootId = randomBytes(6).toString('hex')),
    };
    const grants = [...this.activeUnits.values()].filter((unit) => !unit.done).map((unit) => ({ ledgerUnitId: unit.offer.ledgerUnitId, epoch: unit.offer.epoch, token: unit.offer.leaseToken }));
    const body = await this.client.send('pull', '/v1/pull', { freeSlots, maxOffers: freeSlots, prefetch: 0, grants, resourceSnapshot: snapshot, healthOk: true }, { timeoutMs: 45_000 });
    const payload = body?.payload ?? {};
    for (const grant of payload.grants ?? []) {
      const unit = this.activeUnits.get(grant.ledgerUnitId);
      if (!unit) continue;
      if (grant.cancelled || grant.stale) {
        unit.cancelled = true;
        unit.cancelReason ??= grant.stale ? 'STALE_LEASE' : 'cancelled by coordinator';
      } else if (Number.isFinite(grant.grantExpiresAt ?? grant.expiresAt)) {
        unit.grantExpiresAtMs = grant.grantExpiresAt ?? grant.expiresAt;
      }
    }
    for (const id of payload.cancelLedgerUnitIds ?? []) {
      const unit = this.activeUnits.get(id);
      if (unit && !unit.done) { unit.cancelled = true; unit.cancelReason ??= 'cancelled by coordinator'; }
    }
    this.sweepGrants();
    if (payload.stop) this.stopped = true;
    return payload;
  }

  /**
   * 直线式领取（71 精简路线）：协调端刚发出的 offer 当场做一次本地 CPU 准入复核。
   * - 过：accept 拿协调端 ack（账本转 running）后才启动进程；
   * - 不过：立刻 /v1/release（NACK）把预留还给全局池，绝不把预留压手里等 15 秒过期空转。
   */
  async acceptOrRelease(offer) {
    if (this.stopped || this.controlLost || this.signal?.aborted) return 'dropped';
    const candidate = this.candidateFor(offer);
    const reservation = this.admission.tryAcquire(candidate);
    if (!reservation) {
      const why = this.admission.canAdmit ? (this.admission.canAdmit(candidate)?.reason ?? 'cpu-budget') : 'cpu-budget';
      this.inform(`Unit skip ${offer.unitId} (local admission: ${why}; released to pool immediately)`);
      try {
        await this.client.send('release', '/v1/release', { ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, token: offer.leaseToken, reason: why }, { timeoutMs: 15_000 });
      } catch { /* 通道异常时服务端预留到期兜底回收 */ }
      return 'released';
    }
    this.inform(`Unit offer ${offer.unitId} (${offer.item?.category ?? 'unit'}, epoch ${offer.epoch}, attempt ${offer.attempt})`);
    const reply = await this.client.send('accept', '/v1/accept', {
      ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, token: offer.leaseToken,
      reservation: { cpuPercent: reservation.predictedCpu, memMb: reservation.predictedMemMb, predictedSeconds: reservation.predictedSeconds },
    });
    const accepted = reply?.payload ?? {};
    if (accepted.ok !== true || !accepted.ack) {
      this.admission.release(reservation.id, { cancelled: true, learnable: false });
      this.inform(`Unit skip ${offer.unitId} (coordinator refused accept: ${accepted.code ?? 'no ack'})`);
      return 'dropped';
    }
    const unit = {
      offer, reservation, abort: new AbortController(), startedAtMs: 0, grantExpiresAtMs: accepted.ack.grantExpiresAt,
      cancelled: false, cancelReason: null, retryPending: false, done: false, task: null,
    };
    this.activeUnits.set(offer.ledgerUnitId, unit);
    void this.client.send('started', '/v1/started', {
      ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, token: offer.leaseToken, pid: process.pid, processStartedAt: Math.round(performance.timeOrigin),
    }).catch(() => {});
    this.inform(`Unit start ${offer.unitId} (${offer.item?.kind ?? 'unit'}, ${this.runningCount()} running)`);
    unit.task = this.executeAndReport(unit).catch((error) => {
      unit.done = true;
      this.dirty = true;
      this.wake?.();
      this.inform(`Unit done ${offer.unitId} host-error (${error.message})`);
    });
    return 'started';
  }

  overlappedWithOthers(unit) {
    const start = unit.startedAtMs;
    const end = unit.finishedAtMs ?? Date.now();
    for (const other of this.activeUnits.values()) {
      if (other === unit || !other.startedAtMs) continue;
      if (other.startedAtMs < end && start < (other.finishedAtMs ?? Date.now())) return true;
    }
    return false;
  }

  specKeyOf(file) {
    return this.dvSelection?.specKey ? this.dvSelection.specKey(file) : specKeyOfPath(file);
  }

  attemptDirFor(item, attemptNo, alone) {
    const phaseId = item.phaseId ?? 'phase';
    const leaf = `${alone ? 'alone' : 'attempt'}-${attemptNo}`;
    if (item.kind === 'shard') return join(shardRunDirFor(this.workRoot, phaseId, this.specKeyOf(item.shard.file), item.shard.shardIndex), leaf);
    if (item.kind === 'batch') return join(batchRunDirFor(this.workRoot, phaseId, item.index ?? 0), leaf);
    return join(this.workRoot, 'units', safeName(phaseId), safeName(item.unitKey ?? item.unitId ?? 'unit').slice(0, 80), leaf);
  }

  /** 跑一次单元（一个工作单元 = 一次独立调用，独立目录/服务/端口/owner），返回可直接上报的 result。 */
  async executeOnce(unit, { alone }) {
    const { offer } = unit;
    const item = offer.item ?? {};
    const plan = this.localPlan ?? this.plan;
    const phaseBase = (plan.tests ?? []).find((phase) => phase.id === item.phaseId) ?? { id: item.phaseId, kind: item.phaseKind };
    const attemptNo = ++this.execSeq;
    const attemptDir = this.attemptDirFor(item, attemptNo, alone);
    const unitSignal = AbortSignal.any([this.signal, unit.abort.signal]);
    const admissionTicket = { id: unit.reservation.id, unitId: offer.unitId, release: () => {}, bindMetrics: () => {} };
    const startedAt = new Date().toISOString();
    const phase = { ...phaseBase, attemptNo: offer.attempt, unitId: offer.ledgerUnitId };
    delete phase.ordinaryFiles;
    delete phase.shards;
    delete phase.batches;
    let env = this.runEnv;
    const kind = item.kind ?? 'whole';
    let managedTimeoutMs;
    if (kind === 'shard') {
      const shard = item.shard;
      env = { ...this.runEnv, ...shardEnvOverrides(shard, { runDir: attemptDir, owner: randomUUID(), runId: this.runId }) };
      phase.files = [shard.file];
      managedTimeoutMs = managedPhaseTimeoutMs(phase, { scale: this.timeout.scale, dynamicVisual: { runners: [{ kind: 'e2e', file: shard.file, count: shard.caseHashes?.length ?? 1, wholeFile: false }] } });
    } else if (kind === 'batch') {
      env = { ...this.runEnv, ...batchEnvOverrides({ runDir: attemptDir, owner: randomUUID(), runId: this.runId }) };
      phase.files = [...(item.files ?? [])];
      managedTimeoutMs = managedPhaseTimeoutMs(phase, { scale: this.timeout.scale, dynamicVisual: plan.dynamicVisual });
    } else {
      if (Array.isArray(item.files)) phase.files = [...item.files];
      else if (Array.isArray(phaseBase.files)) phase.files = [...phaseBase.files];
      else delete phase.files;
      managedTimeoutMs = managedPhaseTimeoutMs(phase, { scale: this.timeout.scale, dynamicVisual: plan.dynamicVisual });
    }
    this.inform(`Unit budget ${offer.unitId} ${managedTimeoutMs}`);
    const outcome = await runPhase({
      root: this.root, phase, runDir: attemptDir, env, signal: unitSignal, inform: this.inform, managed: true,
      unitTimeouts: unitTimeoutArgs(this.timeout.scale), managedTimeoutMs, testConcurrency: 1,
      includeQuarantined: this.config.includeQuarantined === true, keepGoing: this.config.keepGoing === true, admissionTicket,
    });
    const finishedAt = new Date().toISOString();
    const result = {
      schemaVersion: 1, runId: this.runId, hostRunId: this.hostRunId, machineId: this.machineId, ledgerUnitId: offer.ledgerUnitId, unitId: offer.unitId,
      unitKey: item.unitKey ?? null, epoch: offer.epoch, attempt: offer.attempt, hostAttempt: attemptNo, kind, phaseId: phase.id, phaseKind: phase.kind ?? phaseBase.kind,
      status: outcome.status, code: outcome.code, error: outcome.error, category: outcome.category, durationMs: outcome.durationMs,
      log: outcome.log, startedAt, finishedAt, artifactsDir: join(attemptDir, 'playwright-artifacts'),
      tests: outcome.tests ?? [], unexpectedSkips: outcome.unexpectedSkips ?? 0, cleanupDeferred: outcome.cleanupDeferred ?? [],
      commands: outcome.commands ?? [], startup: outcome.startup ?? [], files: phase.files ?? null, index: item.index ?? null,
      metrics: mergeMetrics((outcome.commands ?? []).map((command) => command.metrics)), isolatedRetry: null, alone,
    };
    if (kind === 'shard') {
      const shard = item.shard;
      result.shard = { ...shard };
      result.tests = (outcome.tests ?? []).map((test) => ({ ...test, shardIndex: shard.shardIndex, shardFile: shard.file }));
      try {
        writeFileSync(join(attemptDir, 'shard-report.json'), JSON.stringify({ schemaVersion: 1, parentRunId: this.runId, phase: phase.id, shard, startedAt, finishedAt,
          status: outcome.status, code: outcome.code, error: outcome.error ?? null, durationMs: outcome.durationMs, tests: result.tests, commands: result.commands, cleanupDeferred: result.cleanupDeferred }, null, 2) + '\n');
      } catch { /* 目录不可写时由 done 通道带回结论 */ }
      const specKey = this.specKeyOf(shard.file);
      const captureDir = join(attemptDir, 'dynamic-root', specKey);
      if (existsSync(captureDir)) {
        if (!this.captureSources.has(specKey)) this.captureSources.set(specKey, new Set());
        this.captureSources.get(specKey).add(captureDir);
        result.captureDir = captureDir;
        // 完成即增量合并到稳定证据根：即使宿主随后失联，已提交分片的采集也在 --pull 约定的路径上
        this.mergeChain = this.mergeChain.then(async () => {
          if (this.mergedAttempts.has(captureDir)) return;
          this.mergedAttempts.add(captureDir);
          try {
            await mergeCaptureWithRetry(this.dvMerge.mergeCaptures, join(this.artifactsRoot, specKey), [captureDir]);
            result.captureMerged = true;
          } catch (error) {
            this.mergeProblems.push(`${specKey}: ${error.message}`);
          }
        });
        await this.mergeChain;
      }
    }
    return { result, outcome };
  }

  async executeAndReport(unit) {
    const { offer } = unit;
    const item = offer.item ?? {};
    let final = null;
    try {
      unit.startedAtMs = Date.now();
      this.admission.markRunning(unit.reservation.id, {});
      const first = await this.executeOnce(unit, { alone: false });
      unit.finishedAtMs = Date.now();
      const cancelled = unit.cancelled || unit.abort.signal.aborted || this.controlLost || isCancelledCode(first.result.code);
      const overlapped = this.overlappedWithOthers(unit);
      final = { ...first, kind: classifyHostOutcome(first.outcome, { cancelled, phaseKind: first.result.phaseKind }), overlapped };
      // 并发区间内失败：待本机非复测单元排空后单独重跑一次（passed-alone / failed-alone）。
      // 走宿主级串行 Promise 队列：多个并发失败复测依次执行（互不等待对方 unit.done，也不占用 admission serialOnly 标志，
      // 避免 failed-alone 分支漏清 serialOnly 或复测自身预留触发 serial-only-active 把整机永久锁死）。
      if (!cancelled && first.result.code && overlapped && !this.isolatedRetried.has(offer.ledgerUnitId) && !this.controlLost) {
        this.isolatedRetried.add(offer.ledgerUnitId);
        unit.retryPending = true;
        this.inform(`${this.machineId}: ${offer.unitId} did not pass while overlapping other units; it will run alone once after the others finish`);
        const attemptAlone = async () => {
          while ([...this.activeUnits.values()].some((other) => other !== unit && !other.done && !other.retryPending) && !this.controlLost && !this.signal?.aborted) await sleep(500);
          if (this.controlLost || this.signal?.aborted) return null;
          return this.executeOnce(unit, { alone: true });
        };
        // 先占位再入队：从入队到复测完全结束 isolatedRetryBusy 始终 >0，pull 报 freeSlots=0 不会插进任何普通新单
        this.isolatedRetryBusy++;
        const queued = this.isolatedRetryChain.then(attemptAlone, attemptAlone);
        this.isolatedRetryChain = queued.catch(() => null);
        let again = null;
        try {
          again = await queued;
        } finally {
          this.isolatedRetryBusy--;
          unit.retryPending = false;
        }
        if (again) {
          unit.finishedAtMs = Date.now();
          const againCancelled = unit.cancelled || unit.abort.signal.aborted || isCancelledCode(again.result.code);
          final = { ...again, kind: classifyHostOutcome(again.outcome, { cancelled: againCancelled, phaseKind: again.result.phaseKind }), overlapped: false };
          final.result.isolatedRetry = again.result.code ? 'failed-alone' : 'passed-alone';
          final.result.firstAttempt = {
            status: first.result.status, code: first.result.code, durationMs: first.result.durationMs, log: first.result.log, error: first.result.error,
            startedAt: first.result.startedAt, finishedAt: first.result.finishedAt, overlapped: true, hostAttemptDir: join(first.result.log, '..'),
          };
          if (!again.result.code) {
            // 并发问题坐实：冻结该类扩容并在冻结窗口内保持串行（effectiveSlots 按 serialUntilMs 限 1 路），之后才按正常规则重新探索
            this.admission.markConcurrencyRegression(again.result.phaseId);
            this.serialUntilMs = Date.now() + this.policy.throughput.freezeMs;
            this.concurrencyIssues.push(offer.unitId);
          }
          this.inform(`Unit done ${offer.unitId} ${again.result.status} (alone, ${again.result.durationMs} ms) → ${final.result.isolatedRetry}`);
        }
      }
    } catch (error) {
      unit.finishedAtMs ??= Date.now();
      const cancelled = unit.cancelled || unit.abort.signal.aborted || this.controlLost || /abort|cancel/i.test(String(error?.message));
      final = {
        overlapped: this.overlappedWithOthers(unit), kind: { failureKind: cancelled ? 'cancelled' : 'infrastructure', infraFailure: true },
        result: {
          schemaVersion: 1, runId: this.runId, hostRunId: this.hostRunId, machineId: this.machineId, ledgerUnitId: offer.ledgerUnitId, unitId: offer.unitId,
          unitKey: item.unitKey ?? null, epoch: offer.epoch, attempt: offer.attempt,
          phaseId: item.phaseId, phaseKind: item.phaseKind, kind: item.kind ?? 'whole', status: 'failed', code: cancelled ? 130 : 2,
          error: String(error?.message ?? error), tests: [], unexpectedSkips: 0, cleanupDeferred: [], commands: [], files: item.files ?? null, index: item.index ?? null,
          durationMs: Math.max(0, unit.finishedAtMs - (unit.startedAtMs || unit.finishedAtMs)),
          startedAt: new Date(unit.startedAtMs || unit.finishedAtMs).toISOString(), finishedAt: new Date(unit.finishedAtMs).toISOString(), isolatedRetry: null, metrics: null,
        },
      };
    }
    const result = final.result;
    const metrics = result.metrics ?? null;
    try {
      this.admission.release(unit.reservation.id, {
        durationMs: result.durationMs, wallMs: result.durationMs, cpuCoreSeconds: metrics?.coreSeconds, cpuUserMs: metrics?.cpuUserMs, cpuKernelMs: metrics?.cpuKernelMs,
        peakCommittedBytes: metrics?.peakCommittedBytes, cpuSamples1s: metrics?.cpuSamples1s, code: result.code, status: result.status,
        cancelled: final.kind.failureKind === 'cancelled', retry: result.isolatedRetry !== null, overlapped: final.overlapped === true,
        standardSeconds: item.standardSeconds, executedRunId: this.runId, attempt: offer.attempt, result: result.status,
      });
    } catch { /* 释放失败不影响结论上报 */ }
    result.failureKind = final.kind.failureKind;
    result.infraFailure = final.kind.infraFailure === true;
    result.overlapped = final.overlapped === true;
    result.standardSeconds = item.standardSeconds ?? null;
    this.completed.push(result);
    this.inform(`Unit done ${offer.unitId} ${result.status} (${result.durationMs} ms)`);
    this.reporting++;
    try {
      await this.reportDone(unit, result);
    } catch (error) {
      this.inform(`Unit report failed for ${offer.unitId}: ${error.message}`);
    } finally {
      this.reporting--;
      unit.done = true;
      this.activeUnits.delete(offer.ledgerUnitId);
      this.dirty = true;
      this.wake?.();
    }
  }

  async reportDone(unit, result) {
    const { offer } = unit;
    const text = JSON.stringify(result);
    const digest = sha256(text);
    const artifactId = digest.slice(0, 40);
    const bytes = Buffer.from(text);
    const total = Math.ceil(bytes.length / ARTIFACT_CHUNK_BYTES);
    let lastError = null;
    for (let round = 1; round <= 3; round++) {
      try {
        const payload = { ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.leaseToken };
        if (Buffer.byteLength(text) <= INLINE_RESULT_BYTES) {
          payload.result = result;
        } else {
          // 单帧 ≤64 KiB：大结果按 36 KiB 原始字节分片上传，done 帧只带引用；每片响应确认收妥才发 done
          for (let index = 0; index < total; index++) {
            const chunk = bytes.subarray(index * ARTIFACT_CHUNK_BYTES, (index + 1) * ARTIFACT_CHUNK_BYTES);
            const sent = await this.client.send('artifact', '/v1/artifact', {
              artifactId, index, total, sha256OfChunk: sha256(chunk), dataBase64: chunk.toString('base64'), finalSha256: digest, chunkBytes: chunk.length,
            }, { timeoutMs: 60_000 });
            if (sent?.payload?.ok === false) throw new Error(`artifact chunk ${index} rejected: ${sent.payload.code ?? 'unknown'}`);
          }
          payload.artifactId = artifactId;
          payload.resultSha256 = digest;
        }
        const reply = await this.client.send('done', '/v1/done', payload, { timeoutMs: 90_000 });
        const done = reply?.payload ?? {};
        if (done.ok === false && done.retryable) {
          lastError = new Error(done.code ?? 'result not ready yet');
        } else {
          if (done.outcome === 'blocked') this.inform(`Blocked · ${offer.unitId} (${done.reason ? String(done.reason).replace(/\s+/g, ' ').slice(0, 200) : (done.code ?? 'unit blocked by scheduler')})`);
          if (done.code === SCHEDULER_ERRORS.EVIDENCE_CONFLICT || done.blockRun) {
            this.evidenceConflict = true;
            this.inform(`Blocked · ${offer.unitId}: conflicting conclusions (EVIDENCE_CONFLICT)`);
          }
          return done;
        }
      } catch (error) {
        lastError = error;
        if (this.controlLost || this.signal?.aborted) break;
        if (error.status >= 400 && error.status < 500 && error.code !== SCHEDULER_ERRORS.INVALID_SAMPLE) {
          // 会话失效等 4xx 重试无益；INVALID_SAMPLE（分片未齐）仍整轮重传
          break;
        }
      }
      if (round < 3) await sleep(1000 * round);
    }
    this.reportFailures.push({ unitId: offer.unitId, ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, error: lastError?.message ?? 'unknown' });
    this.inform(`Unit report FAILED after 3 rounds for ${offer.unitId}: ${lastError?.message ?? 'unknown'}`);
    return null;
  }

  async pullLoop({ leaseEnv, signal }) {
    const { policy } = this;
    const plan = this.localPlan ?? this.plan;
    const timeout = timeoutPolicy({ spec: { timeout: this.config.timeoutBlock ?? null }, env: leaseEnv, machineId: this.machineId, policy, schedulerManaged: true });
    this.timeout = timeout;
    const dynamic = !plan.historical && plan.dynamicVisual && !plan.dynamicVisual.stale ? plan.dynamicVisual : null;
    this.dvSelection = await dvSelectionForRoot(this.root);
    this.dvMerge = await dvMergeForRoot(this.root);
    const runEnv = { ...leaseEnv, ...compileThreadEnv(leaseEnv), ...timeout.env, E2E_RUN_ID: this.runId };
    delete runEnv.E2E_REUSE_SERVER;
    if (dynamic) {
      if (!this.dvSelection) { this.inform('Blocked · dynamic visual plan requires game-client/tests/dynamic-visual/selection.mjs'); return 2; }
      const { PLAN_ENV, ROOT_ENV, buildDynamicVisualPlan } = this.dvSelection;
      const captureHead = this.config.captureHead ?? plan.headSha;
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(captureHead)) { this.inform('Blocked · invalid capture head in host config'); return 2; }
      const planFile = join(this.baseRunDir, 'dynamic-visual-plan.json');
      writeFileSync(planFile, JSON.stringify(buildDynamicVisualPlan({
        indexDigest: dynamic.indexDigest, runId: this.runId, head: captureHead, workspaceFingerprint: plan.workspaceFingerprint,
        artifactsRoot: this.artifactsRoot, runners: dynamic.runners,
      }), null, 2) + '\n');
      runEnv[PLAN_ENV] = planFile;
      runEnv[ROOT_ENV] = this.artifactsRoot;
    }
    this.runEnv = runEnv;
    this.inputs = inputDigests(this.root, plan);

    let lastPullAt = 0;
    let pulling = false;
    const heartbeatMs = policy.lease.heartbeatPushMs;
    while (!signal.aborted) {
      const free = this.isolatedRetryBusy > 0 ? 0 : Math.max(0, this.effectiveSlots() - this.runningCount());
      const due = Date.now() - lastPullAt >= heartbeatMs;
      if (!this.stopped && (due || (free > 0 && !pulling && this.dirty))) {
        pulling = true;
        this.dirty = false;
        lastPullAt = Date.now();
        try {
          const pulled = await this.pull();
          // 领到的 offer 当场处理（accept 或立即 NACK 释放），不在本地积压等待队列
          for (const offer of pulled?.offers ?? []) {
            if (this.stopped || this.controlLost || signal.aborted) break;
            try { await this.acceptOrRelease(offer); } catch (error) { this.inform(`Host accept failed for ${offer.unitId}: ${error.message}`); }
          }
        } catch (error) {
          if (this.controlLost || signal.aborted) break;
          if (error?.code && [SCHEDULER_ERRORS.STALE_LEASE, SCHEDULER_ERRORS.POLICY_DENIED, SCHEDULER_ERRORS.VERSION_MISMATCH].includes(error.code)) {
            // 会话被替换、协调端重启或版本分歧：停领并终止本机未完成单元，按失约自停路径收尾，绝不赖在旧会话上
            this.inform(`Host control session rejected (${error.code}): ${error.message}; stopping local work`);
            this.stopped = true;
            this.controlLost = true;
            for (const unit of this.activeUnits.values()) unit.abort?.abort(new Error(error.code));
            break;
          }
          this.inform(`Host pull failed: ${error.message}`);
          this.dirty = true;
        } finally { pulling = false; }
      }
      if (signal.aborted) break;
      if (this.stopped && this.runningCount() === 0 && this.reporting === 0) break;
      await new Promise((resolve) => {
        this.wake = resolve;
        // 主循环等待必须保持 ref'd：控制端每次响应 connection: close，若本地准入暂不放行（不发 HTTP），
        // 其余定时器又都 unref，一旦这里 unref 会让 Node 事件循环排空直接退出进程（不走 finish/bye）
        const timer = setTimeout(resolve, Math.min(1000, heartbeatMs));
        void timer;
      });
      this.wake = null;
    }

    // 收尾：收束在途单元（撤销授权的立即终止），合并剩余采集，写宿主报告
    if (signal.aborted) for (const unit of this.activeUnits.values()) { unit.cancelled = true; unit.abort.abort(new Error('HOST_SESSION_ENDED')); }
    const drainDeadline = Date.now() + this.policy.lease.grantTtlMs;
    while (this.activeUnits.size && Date.now() < drainDeadline) {
      const pending = [...this.activeUnits.values()].map((unit) => unit.task).filter(Boolean);
      if (!pending.length) break;
      await Promise.race([...pending, sleep(500)]);
    }
    await this.mergeChain;
    return this.finish();
  }

  async finish() {
    const plan = this.localPlan ?? this.plan;
    const phases = this.assemblePhases();
    const specs = collectDynamicCaptures(this.artifactsRoot, { light: true });
    const report = {
      schemaVersion: 1, runId: this.hostRunId, key: evidenceKey(plan, this.context), context: this.context, plan, startedAt: this.startedAt,
      inputs: this.inputs, machineId: this.machineId,
      hostSession: { sessionId: this.sessionId, machineId: this.machineId, workRoot: this.workRoot, policyHash: this.policy.policyHash, runtimeVersion: this.policy.policyVersion },
      status: 'running', phases, unexpectedSkips: 0, queueWaitMs: null,
      subset: { label: 'scheduler-host', skipped: (plan.tests ?? []).filter((phase) => !phases.some((entry) => entry.id === phase.id)).map((phase) => phase.id) },
      visualInspection: specs.length ? aggregateVisualInspection(specs) : 'notPerformed', diagnostic: this.config.includeQuarantined === true,
      timeoutPolicy: timeoutReport(this.timeout), concurrency: { ...this.workerPolicy, source: 'adaptive' }, testConcurrency: 1,
      hardware: { cpus: this.logicalCpus, totalMemMb: this.totalMemMb, freeMemMbAtStart: null },
      ...(specs.length ? { dynamicVisual: { selection: plan.dynamicVisual?.selection ?? null, indexDigest: plan.dynamicVisual?.indexDigest ?? null, artifactsRoot: this.artifactsRoot, specs } } : {}),
      concurrencyIssues: this.concurrencyIssues, controlLost: this.controlLost, mergeProblems: this.mergeProblems,
    };
    report.unexpectedSkips = phases.reduce((sum, phase) => sum + (phase.unexpectedSkips ?? 0), 0);
    report.cleanupDeferred = phases.flatMap((phase) => phase.cleanupDeferred ?? []);
    const failed = phases.filter((phase) => phase.status !== 'passed');
    const hostAbortedOrIncomplete = this.controlLost || this.signal?.aborted === true || this.activeUnits.size > 0;
    report.status = failed.length || report.unexpectedSkips || this.mergeProblems.length || this.reportFailures.length || this.evidenceConflict
      ? 'failed'
      : hostAbortedOrIncomplete ? 'blocked' : 'passed';
    if (hostAbortedOrIncomplete && report.status !== 'failed') report.error = `宿主会话提前中止或仍有 ${this.activeUnits.size} 个未结算在途单元（controlLost=${this.controlLost}, aborted=${this.signal?.aborted === true}），本机报告不作通过结论`;
    if (this.mergeProblems.length) report.error = '动态视觉采集合并失败：' + this.mergeProblems.join('；');
    if (this.reportFailures.length) report.error = ['以下单元结果上报协调端未获确认：' + this.reportFailures.map((f) => f.unitId).join('、'), report.error].filter(Boolean).join('；');
    if (this.evidenceConflict) report.error = ['检测到冲突结论（EVIDENCE_CONFLICT），已阻止验收', report.error].filter(Boolean).join('；');
    if (fingerprint(this.root) !== plan.workspaceFingerprint) {
      report.status = 'stale';
      report.stale = `运行期间本机受测工作区有改动（${plan.workspaceFingerprint.slice(0, 12)} → ${fingerprint(this.root).slice(0, 12)}），这一台的结果作废`;
    }
    report.exitCode = report.status === 'passed' ? 0 : report.status === 'failed' ? 1 : 2;    report.finishedAt = new Date().toISOString();
    report.durationMs = Date.parse(report.finishedAt) - Date.parse(this.startedAt);
    report.timing = timingSummary(report);
    report.resourceHistory = this.resourceHistory.summary();
    report.slowestTests = phases.flatMap((phase) => phase.tests).filter((test) => Number.isFinite(test.durationMs))
      .sort((a, b) => b.durationMs - a.durationMs).slice(0, 8).map(({ id, status, durationMs }) => ({ id, status, durationMs }));
    const reportPath = this.isLocal ? join(this.workRoot, 'host-report.json') : join(this.baseRunDir, 'report.json');
    try { writeReport(reportPath, report); } catch (error) { this.inform('Host report unavailable: ' + error.message); }
    // 远端报告落在远端磁盘、bye 帧又放不下全量 caseHashes：把含 specs 与 context 的宿主汇总经 /v1/artifact 分片传到协调端落盘
    // 失联/会话中止时协调端多半已不在：汇总上传最多 8 秒、bye 最多 5 秒，不长时间压住本机 heavy lease 不退
    const bounded = (work, ms, label) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      work.then((v) => { clearTimeout(timer); resolve(v); }, (err) => { clearTimeout(timer); reject(err); });
    });
    let summaryArtifactId = null;
    try {
      if (this.controlLost || this.signal?.aborted) throw new Error('session aborted; skip summary upload');
      summaryArtifactId = await bounded((async () => {
        const summaryText = JSON.stringify({
          machineId: this.machineId, hostRunId: this.hostRunId, runId: this.runId,
          context: this.context, visualInspection: report.visualInspection,
          concurrency: report.concurrency, testConcurrency: report.testConcurrency ?? 1, hardware: report.hardware,
          timeoutPolicy: report.timeoutPolicy,
          dynamicVisual: report.dynamicVisual ?? null,
          mergeProblems: this.mergeProblems, reportFailures: this.reportFailures, controlLost: this.controlLost,
        });
        const digest = sha256(summaryText);
        const bytes = Buffer.from(summaryText, 'utf8');
        const total = Math.max(1, Math.ceil(bytes.length / ARTIFACT_CHUNK_BYTES));
        const id = digest.slice(0, 40);
        for (let index = 0; index < total; index++) {
          const chunk = bytes.subarray(index * ARTIFACT_CHUNK_BYTES, (index + 1) * ARTIFACT_CHUNK_BYTES);
          const sent = await this.client.send('artifact', '/v1/artifact', {
            artifactId: id, index, total, sha256OfChunk: sha256(chunk), dataBase64: chunk.toString('base64'), finalSha256: digest, chunkBytes: chunk.length,
          }, { timeoutMs: 8_000 });
          if (sent?.payload?.ok !== true) throw new Error(`summary artifact chunk ${index} rejected: ${sent?.payload?.code ?? 'unknown'}`);
        }
        return id;
      })(), 8_000, 'host summary upload');
    } catch (error) {
      summaryArtifactId = null;
      this.inform('Host summary artifact upload skipped/failed: ' + String(error?.message ?? error));
    }
    await bounded(this.client.send('bye', '/v1/bye', { reportPath, status: report.status, exitCode: report.exitCode, summaryArtifactId }, { timeoutMs: 5_000 }), 6_000, 'host bye').catch(() => {});
    if (this.json) console.log(JSON.stringify({ ...report, reportPath }));
    return report.exitCode;
  }

  /** 把本机各单元的最终结论按阶段聚合成 runner 报告的阶段形态（mergeReports / dedupeParts 直接可用）。 */
  assemblePhases() {
    return assemblePhasesFromResults(this.localPlan ?? this.plan, this.completed);
  }
}

/** 按阶段聚合单元结果为 runner 报告阶段形态（宿主 finish 与协调端按账本最终结果组装 parts 共用同一份纯逻辑）。 */
export function assemblePhasesFromResults(plan, resultsInput) {
  const resultsList = Array.isArray(resultsInput) ? resultsInput : [];
  const phases = [];
  const byId = new Map();
  for (const result of resultsList) {
    if (!result?.phaseId) continue;
    if (!byId.has(result.phaseId)) byId.set(result.phaseId, []);
    byId.get(result.phaseId).push(result);
  }
  for (const planned of plan.tests ?? []) {
    const results = byId.get(planned.id);
    if (!results?.length) continue;
    const shardEntries = [];
    const batchEntries = [];
    const units = [];
    const stamps = [];
    for (const result of results) {
      const started = Date.parse(result.startedAt), finished = Date.parse(result.finishedAt);
      if (Number.isFinite(started)) stamps.push(started);
      if (Number.isFinite(finished)) stamps.push(finished);
      const unitEntry = {
        startedAt: result.startedAt, finishedAt: result.finishedAt, status: result.status, durationMs: result.durationMs,
        ...(result.isolatedRetry ? { isolatedRetry: result.isolatedRetry, firstAttempt: result.firstAttempt } : {}),
        overlapped: result.overlapped === true, attempt: result.attempt, epoch: result.epoch, metrics: result.metrics ?? null,
      };
      if (result.kind === 'shard' && result.shard) {
        shardEntries.push({
          ...result.shard, status: result.status, code: result.code, error: result.error ?? null, durationMs: result.durationMs, log: result.log,
          startedAt: result.startedAt, finishedAt: result.finishedAt, artifactsDir: result.artifactsDir,
          ...(result.log ? { dynamicRoot: join(dirname(result.log), 'dynamic-root'), reportPath: join(dirname(result.log), 'shard-report.json') } : {}),
          tests: result.tests, unexpectedSkips: result.unexpectedSkips ?? 0, ...(result.isolatedRetry ? { isolatedRetry: result.isolatedRetry } : {}),
        });
        units.push({ key: result.unitKey ?? shardUnitKey(planned.id, result.shard.file, result.shard.shardIndex), kind: 'shard', file: result.shard.file, shardIndex: result.shard.shardIndex, ...unitEntry });
      } else if (result.kind === 'batch') {
        batchEntries.push({
          index: result.index, files: result.files ?? [], status: result.status, code: result.code, error: result.error ?? null, durationMs: result.durationMs, log: result.log,
          startedAt: result.startedAt, finishedAt: result.finishedAt, artifactsDir: result.artifactsDir,
          ...(result.isolatedRetry ? { isolatedRetry: result.isolatedRetry, firstAttempt: result.firstAttempt } : {}),
        });
        units.push({ key: result.unitKey ?? batchUnitKey(planned.id, result.index ?? 0), kind: 'batch', files: result.files ?? [], ...unitEntry });
      } else {
        units.push({ key: result.unitKey ?? `${planned.id}#whole`, kind: 'whole', files: result.files ?? planned.files ?? null, ...unitEntry });
      }
    }
    const outcomes = results.map((result) => ({ status: result.status, code: result.code, error: result.error, log: result.log, tests: result.tests ?? [], commands: result.commands ?? [], startup: result.startup ?? [], unexpectedSkips: result.unexpectedSkips ?? 0, cleanupDeferred: result.cleanupDeferred ?? [], durationMs: result.durationMs, files: result.files, category: result.category }));
    const code = outcomes.some((outcome) => outcome.code === 2) ? 2 : outcomes.some((outcome) => outcome.code) ? 1 : 0;
    const errors = [...new Set(outcomes.map((outcome) => outcome.error).filter(Boolean))];
    const files = [...new Set(results.flatMap((result) => result.files ?? []))];
    const shardFiles = [...new Set(shardEntries.map((shard) => shard.file))];
    // 实际区间重叠算最大并发（不只填 1）
    const events = [];
    for (const result of results) {
      const a = Date.parse(result.startedAt), b = Date.parse(result.finishedAt);
      if (Number.isFinite(a) && Number.isFinite(b) && b > a) { events.push([a, 1]); events.push([b, -1]); }
    }
    events.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    let cur = 0, maxConc = 0;
    for (const [, d] of events) { cur += d; if (cur > maxConc) maxConc = cur; }
    phases.push({
      id: planned.id, kind: planned.kind, status: code === 0 ? 'passed' : 'failed', code, error: errors.length ? errors.join('；') : undefined,
      category: code ? outcomes.find((outcome) => outcome.code)?.category : undefined,
      log: outcomes.find((outcome) => outcome.log && outcome.code)?.log ?? outcomes.at(-1)?.log ?? null,
      commands: outcomes.flatMap((outcome) => outcome.commands ?? []), startup: outcomes.flatMap((outcome) => outcome.startup ?? []),
      durationMs: outcomes.reduce((sum, outcome) => sum + (outcome.durationMs ?? 0), 0), tests: outcomes.flatMap((outcome) => outcome.tests ?? []),
      unexpectedSkips: outcomes.reduce((sum, outcome) => sum + (outcome.unexpectedSkips ?? 0), 0),
      cleanupDeferred: outcomes.flatMap((outcome) => outcome.cleanupDeferred ?? []),
      ...(Array.isArray(planned.files) ? { files: planned.id === 'game-e2e' ? [...files.filter((file) => !shardFiles.includes(file)), ...shardFiles] : files } : {}),
      ...(shardEntries.length ? { shards: shardEntries } : {}), ...(batchEntries.length ? { batches: batchEntries } : {}),
      ...(units.length ? { units } : {}),
      timing: {
        startedAt: stamps.length ? new Date(Math.min(...stamps)).toISOString() : null, finishedAt: stamps.length ? new Date(Math.max(...stamps)).toISOString() : null,
        wallMs: stamps.length ? Math.max(...stamps) - Math.min(...stamps) : 0, maxConcurrency: maxConc,
        isolatedRetries: units.filter((unit) => unit.isolatedRetry).length, reassigned: 0,
      },
    });
  }
  return phases;
}

export async function runHostSessionCli(configPath, { json = false } = {}) {
  try {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!config || typeof config !== 'object') throw new Error('host config is empty');
    const session = new HostSession(config, { json });
    process.exitCode = await session.run();
    return process.exitCode;
  } catch (error) {
    // 未预期异常必须显式写 stderr 并给非零退出码，绝不靠 unhandled rejection 静默死掉
    console.error('[host-fatal] ' + String(error?.stack ?? error));
    process.exitCode = 2;
    return 2;
  }
}

/** 联调与演练可在进程内直接创建宿主会话（不经 CLI）。 */
export function createHostSession(config, options = {}) {
  return new HostSession(config, options);
}
