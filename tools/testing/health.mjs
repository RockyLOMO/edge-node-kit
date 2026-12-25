/**
 * 机器健康状态机与故障回收台账（T04 / T05，2026-12-19 收口；71 号 T-07 扩展失联回收判定、尝试预算与资源快照新鲜度）：
 * 纯函数 / 内存状态机、零外部依赖、可注入时钟（供模拟演练测试）。
 *
 * 状态：AVAILABLE / BUSY / SUSPECT / UNAVAILABLE / RECOVERING
 * - 探测周期默认 15s（XW_HEALTH_PERIOD_MS）、单次探测超时 5s（XW_HEALTH_TIMEOUT_MS）、
 *   连续失败 3 次判 UNAVAILABLE（XW_HEALTH_FAILURES）、预算外宽限期 60s（XW_HEALTH_GRACE_MS）。
 * - 正常长耗时单元（仍在预算内：startedAt + budgetMs + graceMs）不会被误判失联；
 *   只有探测连续失败达到阈值，或「连接存在但单元进度超过自身预算 + 宽限期」才判 UNAVAILABLE。
 */
export const HEALTH_STATES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  BUSY: 'BUSY',
  SUSPECT: 'SUSPECT',
  UNAVAILABLE: 'UNAVAILABLE',
  RECOVERING: 'RECOVERING',
});

const intEnv = (env, key, fallback, min = 1) => {
  const raw = env?.[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= min ? parsed : fallback;
};

/** 资源快照超过这个时长没有更新就不派新活（§3.3：协调端按接收单调时间判断，超过 10 秒不派新活） */
export const RESOURCE_STALE_MS = 10_000;

export function resolveHealthPolicy(env = process.env) {
  return {
    periodMs: intEnv(env, 'XW_HEALTH_PERIOD_MS', 15_000, 100),
    timeoutMs: intEnv(env, 'XW_HEALTH_TIMEOUT_MS', 5_000, 100),
    maxFailures: intEnv(env, 'XW_HEALTH_FAILURES', 3, 1),
    graceMs: intEnv(env, 'XW_HEALTH_GRACE_MS', 60_000, 0),
    resourceFreshnessMs: intEnv(env, 'XW_HEALTH_RESOURCE_FRESH_MS', RESOURCE_STALE_MS, 100),
  };
}

/** 稳定工作单元身份（T05）：跨尝试、重分配与合成唯一识别一个工作单元 */
export function unitIdentity({ phase, kind, file = null, shardIndex = undefined, key = null }) {
  if (kind === 'shard' || (shardIndex !== undefined && file)) return `shard:${phase}:${file}#${shardIndex}`;
  if (file) return `file:${phase}:${file}`;
  if (key) return `unit:${phase}:${key}`;
  return `whole:${phase}`;
}

/**
 * 失联回收判定（71 号 §3.3 / A-12）：一个被中断的单元能不能立刻在别处新开 attempt。
 * - reserved（已领取未启动）：立即回队；
 * - 已确认停止：可以回收；
 * - 执行端具备失约自停保障且运行授权已到期（+ 宽限）：可以回收；
 * - 其余一律不可回收（须 blocked 等待停止确认或授权到期），禁止在另一台机直接并发重跑同一单元。
 */
export function canReclaimInterruptedUnit({
  state = 'running', startedAtMs, budgetMs, nowMs, grantExpiresAt = null, confirmedStopped = false, selfStopGuaranteed = false, reclaimGraceMs = 0,
} = {}) {
  if (state === 'reserved') return { canReclaim: true, reason: 'not-started-return-to-pool' };
  if (confirmedStopped === true) return { canReclaim: true, reason: 'confirmed-stopped' };
  const grace = Number.isFinite(reclaimGraceMs) && reclaimGraceMs > 0 ? reclaimGraceMs : 0;
  if (selfStopGuaranteed === true && grantExpiresAt !== null && Number.isFinite(grantExpiresAt) && Number.isFinite(nowMs) && nowMs >= grantExpiresAt + grace) {
    return { canReclaim: true, reason: 'lease-expired-with-self-stop' };
  }
  return { canReclaim: false, reason: 'awaiting-stop-confirmation-or-grant-expiry' };
}

/**
 * 每单元的尝试预算（§3.3：原始 1 次、基础设施接手 1 次、并发隔离 1 次、改派 1 次；计数跨重启不重置）。
 * counters 是账本持久化的 { infraTakeovers, isolatedRetries, reassigns }。
 */
export function attemptBudgetsAllowed(counters = {}, { maxInfraTakeovers = 1, maxIsolatedRetries = 1, maxReassigns = 1 } = {}) {
  const used = (key) => (Number.isFinite(counters?.[key]) ? counters[key] : 0);
  return {
    infraAllowed: used('infraTakeovers') < maxInfraTakeovers,
    isolatedAllowed: used('isolatedRetries') < maxIsolatedRetries,
    reassignAllowed: used('reassigns') < maxReassigns,
  };
}

/** 一条资源快照是否可用：整机 CPU 必须是有限数（≥0），否则按 INVALID_SAMPLE 处理、不更新最近有效时刻 */
function resourceSnapshotValid(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const cpu = snapshot.machineCpuPercent;
  if (!Number.isFinite(cpu) || cpu < 0) return false;
  if (snapshot.availableMemMb !== undefined && snapshot.availableMemMb !== null && !Number.isFinite(snapshot.availableMemMb)) return false;
  return true;
}

export function createHealthTracker(machineIds = [], { policy = resolveHealthPolicy(), now = () => Date.now(), resourceFreshnessMs = null } = {}) {
  const states = new Map();
  const orphans = [];
  const events = [];
  const resourceSnapshots = new Map();
  let invalidResourceSamples = 0;
  const freshnessMs = Number.isFinite(resourceFreshnessMs) && resourceFreshnessMs >= 0
    ? resourceFreshnessMs
    : (Number.isFinite(policy?.resourceFreshnessMs) ? policy.resourceFreshnessMs : RESOURCE_STALE_MS);

  const ensure = (id) => {
    if (!states.has(id)) {
      states.set(id, {
        id,
        state: HEALTH_STATES.AVAILABLE,
        consecutiveFailures: 0,
        lastProbeAt: null,
        lastSuccessAt: now(),
        lastProgressAt: now(),
        lastError: null,
        reason: null,
        unavailableAt: null,
      });
    }
    return states.get(id);
  };

  for (const id of machineIds) ensure(id);

  const transition = (entry, next, reason) => {
    if (entry.state === next && entry.reason === reason) return false;
    const prev = entry.state;
    entry.state = next;
    entry.reason = reason ?? null;
    if (next === HEALTH_STATES.UNAVAILABLE && entry.unavailableAt === null) entry.unavailableAt = now();
    if (next === HEALTH_STATES.AVAILABLE || next === HEALTH_STATES.BUSY) entry.unavailableAt = null;
    events.push({ at: new Date(now()).toISOString(), machineId: entry.id, from: prev, to: next, reason: reason ?? null });
    return true;
  };

  return {
    policy,
    ensure,
    get(id) {
      return ensure(id);
    },
    isAvailable(id) {
      const s = ensure(id).state;
      return s === HEALTH_STATES.AVAILABLE || s === HEALTH_STATES.BUSY;
    },
    markBusy(id, reason = 'running') {
      const entry = ensure(id);
      if (entry.state === HEALTH_STATES.UNAVAILABLE) return false;
      entry.lastProgressAt = now();
      return transition(entry, HEALTH_STATES.BUSY, reason);
    },
    markAvailable(id, reason = 'idle') {
      const entry = ensure(id);
      if (entry.state === HEALTH_STATES.UNAVAILABLE) return false;
      entry.consecutiveFailures = 0;
      entry.lastSuccessAt = now();
      return transition(entry, HEALTH_STATES.AVAILABLE, reason);
    },
    recordProgress(id) {
      const entry = ensure(id);
      const t = now();
      entry.lastProgressAt = t;
      entry.lastSuccessAt = t;
      entry.consecutiveFailures = 0;
      if (entry.state === HEALTH_STATES.SUSPECT) transition(entry, HEALTH_STATES.BUSY, 'progress-resumed');
      return entry;
    },
    recordProbeSuccess(id) {
      const entry = ensure(id);
      const t = now();
      entry.lastProbeAt = t;
      entry.lastSuccessAt = t;
      entry.consecutiveFailures = 0;
      entry.lastError = null;
      if (entry.state === HEALTH_STATES.SUSPECT) transition(entry, HEALTH_STATES.BUSY, 'probe-recovered');
      else if (entry.state === HEALTH_STATES.UNAVAILABLE) transition(entry, HEALTH_STATES.RECOVERING, 'probe-recovered');
      return entry;
    },
    recordProbeFailure(id, error = 'probe failed') {
      const entry = ensure(id);
      const t = now();
      entry.lastProbeAt = t;
      entry.consecutiveFailures += 1;
      entry.lastError = String(error);
      if (entry.state === HEALTH_STATES.UNAVAILABLE) return entry;
      if (entry.consecutiveFailures >= policy.maxFailures) {
        transition(entry, HEALTH_STATES.UNAVAILABLE, `probe-failed-${entry.consecutiveFailures}x: ${entry.lastError}`);
      } else {
        transition(entry, HEALTH_STATES.SUSPECT, `probe-failed-${entry.consecutiveFailures}/${policy.maxFailures}: ${entry.lastError}`);
      }
      return entry;
    },
    markUnavailable(id, reason = 'transport-lost') {
      const entry = ensure(id);
      entry.lastError = String(reason);
      return transition(entry, HEALTH_STATES.UNAVAILABLE, String(reason));
    },
    markRecovering(id, reason = 'reclaiming') {
      const entry = ensure(id);
      return transition(entry, HEALTH_STATES.RECOVERING, String(reason));
    },
    /**
     * 有界进度判定：连接存在但没有任何单元完成/心跳进展时，只在该单元超出「自身预算 + 宽限期」才判失联。
     * 仍在预算内的正常长耗时单元（如 30 分钟服饰分片）绝不会被误判为故障。
     */
    checkUnitStall(id, units = [], currentTime = now()) {
      const entry = ensure(id);
      if (entry.state === HEALTH_STATES.UNAVAILABLE) return { stalled: true, reason: entry.reason };
      const running = units.filter((u) => u.status === 'running' && u.startedAt);
      if (!running.length) return { stalled: false, reason: null };
      for (const unit of running) {
        const startedMs = typeof unit.startedAt === 'number' ? unit.startedAt : Date.parse(unit.startedAt);
        if (!Number.isFinite(startedMs)) continue;
        const budgetMs = Number.isFinite(unit.budgetMs)
          ? unit.budgetMs
          : Math.max(60_000, ((Number(unit.seconds) || 60) * 2 + 600) * 1000);
        const deadline = startedMs + budgetMs + policy.graceMs;
        if (currentTime > deadline) {
          const reason = `unit-stalled:${unit.key} (elapsed ${Math.round((currentTime - startedMs) / 1000)}s > budget ${Math.round(budgetMs / 1000)}s + grace ${Math.round(policy.graceMs / 1000)}s)`;
          transition(entry, HEALTH_STATES.UNAVAILABLE, reason);
          return { stalled: true, reason, unitKey: unit.key };
        }
      }
      return { stalled: false, reason: null };
    },
    recordOrphan({ machineId, runId, markers = [], reason = 'unavailable' }) {
      const item = {
        machineId,
        runId,
        markers: [...markers],
        reason,
        recordedAt: new Date(now()).toISOString(),
        status: 'pending-cleanup',
      };
      orphans.push(item);
      return item;
    },
    /** 资源快照新鲜度（毫秒）：超过它没有有效快照就不派新活 */
    resourceFreshnessMs: freshnessMs,
    /** machineId -> 最近一条有效快照（含 receivedAt / lastValidAt） */
    resourceSnapshots,
    /** 记一台机的资源快照（§3.3：每秒更新本机、每 5 秒推送；协调端按接收单调时间判新鲜）。非法样本只计数，不更新最近有效时刻。 */
    recordResourceSnapshot(id, snapshot, receivedAt = now()) {
      if (!resourceSnapshotValid(snapshot)) {
        invalidResourceSamples += 1;
        return { accepted: false, reason: 'INVALID_SAMPLE', machineId: id };
      }
      const entry = { ...snapshot, receivedAt, lastValidAt: receivedAt };
      resourceSnapshots.set(id, entry);
      return { accepted: true, machineId: id, entry };
    },
    /** 这台机现在的资源快照新不新鲜、能不能派新活。ageMs 按接收单调时间算；没有有效快照时不派。 */
    resourceStatus(id, currentTime = now(), { staleMs = freshnessMs } = {}) {
      const entry = resourceSnapshots.get(id);
      const limit = Number.isFinite(staleMs) ? staleMs : freshnessMs;
      if (!entry) return { machineId: id, ageMs: null, fresh: false, canDispatch: false, lastValid: false, lastValidAt: null, staleMs: limit };
      const ageMs = Math.max(0, currentTime - entry.lastValidAt);
      const fresh = ageMs <= limit;
      return { machineId: id, ageMs, fresh, canDispatch: fresh, lastValid: true, lastValidAt: entry.lastValidAt, staleMs: limit };
    },
    get invalidResourceSamples() { return invalidResourceSamples; },
    snapshot() {
      return {
        policy,
        machines: [...states.values()].map((s) => ({ ...s })),
        orphans: orphans.map((o) => ({ ...o })),
        events: events.map((e) => ({ ...e })),
        resourceSnapshots: [...resourceSnapshots.values()].map((s) => ({ ...s })),
        invalidResourceSamples,
      };
    },
    orphans,
    events,
  };
}
