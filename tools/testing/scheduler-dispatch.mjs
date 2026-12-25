/**
 * 71 号 T-06 全局派发纯函数（§6）：稳定单元编码、槽位等待、预测完成秒数 F、全局选择与改派门槛。
 *
 * 纯函数：不读时钟、不连机器、不写账本；机器状态、估时与当前时间全部由调用方注入，
 * 所以正式分发、回放（scheduler-replay）和自测走的是同一份决策代码。
 *
 * 机器视图（调用方按账本与最近一次快照拼好）：
 *   { machineId, available, reason, freeSlots, offeredCount, runningRemainingSeconds[], isLocal,
 *     hasInputs, buildKeys:Set, warmed, freeMemMb, totalMemMb, exclusiveActive, exclusiveResourceKeys:Set,
 *     speedFactor }
 */
import { createHash } from 'node:crypto';
import { UNIT_STARTUP_OVERHEAD_SECONDS } from './estimate.mjs';
import { canonicalJson } from './scheduler-policy.mjs';

const sortedUnique = (list) => [...new Set((Array.isArray(list) ? list : []).map(String))].sort();
const finite = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);

/**
 * 工作项稳定编码（§3.2）：阶段、规范路径有序集、case/shard 集、环境要求、输入指纹、构建键、隔离键。
 * 不含 requestId：输入完全相同的单元在不同请求、不同工作树之间同键，才能只执行一次；不同任务的 batch-0 文件集不同，绝不同键。
 */
export function stableUnitId({
  phaseId, kind, files = [], shard = null, index = null, envRequirements = null, inputFingerprint = null, buildKey = null, isolationKey = null,
} = {}) {
  const descriptor = {
    phaseId: String(phaseId ?? ''),
    kind: String(kind ?? 'whole'),
    files: sortedUnique(files),
    shard: shard ? { file: String(shard.file), shardIndex: Number(shard.shardIndex), caseHashes: sortedUnique(shard.caseHashes ?? []) } : null,
    index: kind === 'batch' ? Number(index) : null,
    envRequirements: envRequirements ?? null,
    inputFingerprint: inputFingerprint ?? null,
    buildKey: buildKey ?? null,
    isolationKey: isolationKey ?? null,
  };
  return createHash('sha256').update(canonicalJson(descriptor)).digest('hex').slice(0, 40);
}

/** 依赖图上的关键路径剩余参考秒：自身参考秒 + 各直接下游的关键路径最大值（纯计算，按拓扑序）。 */
export function criticalSecondsMap(units) {
  const list = (Array.isArray(units) ? units : [...units.values()]).filter(Boolean);
  const dependents = new Map();
  const indegree = new Map();
  for (const unit of list) {
    if (!indegree.has(unit.unitId)) indegree.set(unit.unitId, 0);
    for (const dependency of unit.dependencies ?? []) {
      if (!dependents.has(dependency)) dependents.set(dependency, []);
      dependents.get(dependency).push(unit.unitId);
      indegree.set(unit.unitId, (indegree.get(unit.unitId) ?? 0) + 1);
    }
  }
  const remaining = new Map(list.map((unit) => [unit.unitId, finite(Number(unit.standardSeconds), 0)]));
  // 下游先算：反复消去入度为 0 的节点（依赖可能指向不在本集合里的单元，按已满足处理）
  const pendingDegree = new Map(indegree);
  const ready = [...pendingDegree].filter(([, degree]) => degree === 0).map(([id]) => id);
  const order = [];
  const seen = new Set();
  while (ready.length) {
    const id = ready.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    for (const child of dependents.get(id) ?? []) {
      pendingDegree.set(child, pendingDegree.get(child) - 1);
      if (pendingDegree.get(child) <= 0) ready.push(child);
    }
  }
  for (const id of order) {
    const tail = Math.max(0, ...(dependents.get(id) ?? []).map((child) => remaining.get(child) ?? 0));
    remaining.set(id, (remaining.get(id) ?? 0) + tail);
  }
  return remaining;
}

/** 槽位可用等待：有空槽为 0；否则取最早结束的在跑单元剩余时间（并行槽位不相加）。 */
export function slotAvailableInSeconds({ runningRemainingSeconds = [], freeSlots = 0, offeredCount = 0, busyFallbackSeconds = 30 } = {}) {
  const free = Math.max(0, Math.floor(freeSlots) - Math.max(0, Math.floor(offeredCount)));
  if (free > 0) return 0;
  const remaining = [...runningRemainingSeconds].filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  // 宿主自报 freeSlots=0（复测独占/排空/串行窗口等）但账本没有在跑单时不能当作空槽（wait=0）抢走 decisions：
  // 该机自己的 pull 会以 capacity=0 拒绝领取，导致真正有空槽的机器也分不到。给正等待秒数让其只进 predictions。
  if (!remaining.length) return Math.max(1, Number(busyFallbackSeconds) || 30);
  return Math.max(0, remaining[Math.min(free, remaining.length - 1)] ?? remaining[0]);
}

/** 在途单元的剩余估计：预算内用「估时 − 已运行」；超出预测仍运行的按 max(5 秒, 0.1 × 原估时)。 */
export function remainingEstimateSeconds({ predictedSeconds, elapsedSeconds, runningSeconds = null } = {}) {
  if (Number.isFinite(runningSeconds) && runningSeconds >= 0) return runningSeconds;
  const estimate = Math.max(0, finite(Number(predictedSeconds), 0));
  const elapsed = Math.max(0, finite(Number(elapsedSeconds), 0));
  if (estimate - elapsed > 0) return estimate - elapsed;
  return Math.max(5, 0.1 * estimate);
}

/**
 * 预测完成秒数 F（§6 第 3 条）= 槽可用等待 + 尚未支付的同步/依赖/构建/启动 + 该机该档任务估时 + 必需证据回传。
 * 一个构建键只收一次成本（machine.buildKeys 已含则为 0）；缓存命中项计 0。
 */
export function predictFinishSeconds({
  unit, machine, dependencyWaitSeconds = 0, estimateSeconds = null, syncSeconds = 0, buildSeconds = 0, policy,
}) {
  const p = policy ?? machine?.policy;
  const wait = slotAvailableInSeconds(machine);
  const unpaid = (machine.hasInputs ? 0 : finite(syncSeconds, 0)) + (unit.buildKey && !machine.buildKeys?.has(unit.buildKey) ? finite(buildSeconds, 0) : 0);
  const startup = unit.cached ? 0 : UNIT_STARTUP_OVERHEAD_SECONDS;
  const task = Math.max(0, finite(Number(estimateSeconds), finite(Number(unit.standardSeconds), 0) / (finite(machine.speedFactor, 1) || 1)));
  const evidence = unit.kind === 'shard' && !machine.isLocal ? p?.dispatch?.evidencePullRemoteSeconds ?? 5 : 0;
  const parts = { wait, unpaid: unpaid + finite(dependencyWaitSeconds, 0), startup, task, evidence };
  return { F: parts.wait + parts.unpaid + parts.startup + parts.task + parts.evidence, ...parts };
}

function arraysOverlap(a, b) {
  if (!a?.length || !b?.length) return false;
  const set = new Set(b);
  return a.some((item) => set.has(item));
}

/** 这台机器现在能不能接这个单元；不能时给出拒绝码（进决策日志）。 */
export function machineEligibility(unit, machine) {
  if (!machine || machine.available !== true) return { ok: false, code: 'machine-unavailable', reason: machine?.reason ?? 'machine is not dispatchable' };
  if (unit.forcedMachine && unit.forcedMachine !== machine.machineId) return { ok: false, code: 'machine-not-allowed', reason: `unit is fixed to ${unit.forcedMachine}` };
  if (unit.forcedMachines && !unit.forcedMachines.includes(machine.machineId)) return { ok: false, code: 'machine-not-allowed', reason: 'unit only runs on its allowed machines' };
  const requireLabels = unit?.requireLabels ?? unit?.spec?.requireLabels;
  if (Array.isArray(requireLabels) && requireLabels.length) {
    const labels = Array.isArray(machine.labels) ? machine.labels : [];
    const missing = requireLabels.filter((label) => !labels.includes(label));
    // 标签不满足属于「当前可用容量不满足」，用 NO_CAPACITY 排队等带标签的机器上线，而不是 machine-not-allowed 触发永久 blocked。
    if (missing.length) return { ok: false, code: 'NO_CAPACITY', reason: `machine lacks required labels: ${missing.join(',')}` };
  }
  // 云 runner（gh-runner 标签）只接显式标记为云端可跑的单测（或显式 requireLabels 点名 gh-runner 的单元），
  // 拒绝码一律用 NO_CAPACITY，绝不返回 machine-not-allowed 触发账本永久 blocked；视觉分片与 E2E 默认不上云。
  const mLabels = Array.isArray(machine.labels) ? machine.labels : [];
  if (mLabels.includes('gh-runner')) {
    const spec = unit?.spec && typeof unit.spec === 'object' ? unit.spec : {};
    const unitCloudEligible = unit?.cloudEligible === true || spec.cloudEligible === true
      || (Array.isArray(requireLabels) && requireLabels.includes('gh-runner'));
    const isVisual = Boolean(unit?.visual ?? spec.visual);
    if (!unitCloudEligible || isVisual) {
      return { ok: false, code: 'NO_CAPACITY', reason: 'gh-runner machine only runs cloud-eligible non-visual units' };
    }
  }
  if (unit.exclusive && (machine.activeCount ?? 0) > 0) return { ok: false, code: 'NO_CAPACITY', reason: 'exclusive unit needs an idle machine' };
  if (machine.exclusiveActive && !unit.exclusive) return { ok: false, code: 'NO_CAPACITY', reason: 'machine is reserved by an exclusive measurement' };
  const resources = [...(unit.resources ?? []), ...(unit.exclusiveResources ?? [])];
  if (arraysOverlap(resources, [...(machine.exclusiveResourceKeys ?? [])])) return { ok: false, code: 'NO_CAPACITY', reason: 'exclusive resource is busy' };
  // 每机每输入构建一次：这台机器还没拿到本次运行的构建产物时，依赖它的单元不能派过来
  if (unit.needsBuild && !machine.buildKeys?.has(unit.needsBuild)) {
    return machine.buildFailed?.has(unit.needsBuild)
      ? { ok: false, code: 'dependency-failed', reason: `${unit.needsBuild} did not pass on this machine` }
      : { ok: false, code: 'awaiting-build', reason: `${unit.needsBuild} has not finished on this machine` };
  }
  return { ok: true, code: null, reason: null };
}

function memoryPressure(machine) {
  const total = finite(Number(machine.totalMemMb), 0);
  if (!total) return 0.5;
  return 1 - Math.min(1, Math.max(0, finite(Number(machine.freeMemMb), total) / total));
}

/**
 * 多请求公平轮转（§6 第 2 条）：
 *   先服务「有候选且连续 fairnessWindow 未获服务」的请求；均处于饥饿组时按最近一次获得派发距今最久
 *   （waited 降序）优先，再按本轮已分配标准秒最少、入队序号；未达窗口的请求保持 allocated + 入队序号顺序；
 *   请求内按关键路径剩余参考秒降序，平手按 unitId；可选 unitOrder(unitA, unitB)
 *   仅在同一请求内、跨批公平之后与关键路径之前生效（默认 null 行为不变）；
 *   每个单元选 F 最小的合法机器，平手优先已预热、低内存压力、machineId 字典序。
 * 重项连续 starvationMs 无可用槽时，给它的最佳机器加保护：会延后它的轻任务留在全局 pending。
 *
 * 返回 { decisions, predictions, guards, blocked }：
 *   decisions   现在就该派出的 (unit, machine) 及成本分项与各候选机器的 F / 拒绝码；
 *   predictions 暂时派不出去的单元的最佳机器与预计可派时间（只记预测，仍在全局 pending）；
 *   guards      重项保护 { machineId, unitId, startsInSeconds }；
 *   blocked     没有任何合法机器的单元及原因。
 */
export function selectGlobalDispatch({
  units, machines, requests = [], now = 0, policy, estimateOf = null, dependencyWaitOf = null,
  machineCosts = new Map(), critical = null, unitMachineFilter = null, unitOrder = null,
}) {
  const machineList = [...(Array.isArray(machines) ? machines : [...machines.values()])].filter(Boolean);
  const unitList = [...(Array.isArray(units) ? units : [...units.values()])].filter(Boolean);
  const criticalOf = critical ?? criticalSecondsMap(unitList);
  const p = policy;
  const windowMs = p?.dispatch?.fairnessWindowMs ?? 120_000;
  const requestOrder = new Map();
  const orderedRequests = [...requests]
    .filter((request) => request && (request.cancelled !== true))
    .map((request) => ({
      request,
      starved: (request.pendingCount ?? 0) > 0 && now - finite(Number(request.lastServedAt ?? request.submittedAt ?? now), now) >= windowMs,
      waited: now - finite(Number(request.lastServedAt ?? request.submittedAt ?? now), now),
      allocated: finite(Number(request.allocatedSeconds), 0),
    }))
    .sort((a, b) => {
      const starvation = Number(b.starved) - Number(a.starved);
      if (starvation) return starvation;
      if (a.starved) {
        const wait = b.waited - a.waited;
        if (wait) return wait;
      }
      return (a.allocated - b.allocated) || (finite(a.request.submitSeq, 0) - finite(b.request.submitSeq, 0));
    });
  orderedRequests.forEach((entry, index) => requestOrder.set(entry.request.requestId, index));

  // Optional same-request hint, applied only inside one request after cross-batch fairness and before critical-path order.
  const sameRequestHint = (a, b) => {
    if (typeof unitOrder !== 'function' || a.unit.requestId !== b.unit.requestId) return 0;
    const hint = unitOrder(a.unit, b.unit);
    return Number.isFinite(hint) && hint !== 0 ? hint : 0;
  };
  const candidates = unitList
    .filter((unit) => unit.state === 'pending')
    .map((unit) => ({ unit, order: requestOrder.get(unit.requestId) ?? Number.MAX_SAFE_INTEGER, critical: criticalOf.get(unit.unitId) ?? finite(Number(unit.standardSeconds), 0) }))
    .sort((a, b) => (a.order - b.order) || sameRequestHint(a, b) || (b.critical - a.critical) || a.unit.unitId.localeCompare(b.unit.unitId));

  const byMachine = new Map(machineList.map((machine) => [machine.machineId, { ...machine, policy: p, offeredCount: 0, activeCount: machine.activeCount ?? 0 }]));
  const decisions = [];
  const predictions = [];
  const guards = new Map();
  const blocked = [];

  const evaluate = (unit) => {
    const rows = [];
    for (const base of byMachine.values()) {
      if (unitMachineFilter && !unitMachineFilter(unit, base.machineId)) {
        rows.push({ machineId: base.machineId, rejected: 'machine-not-allowed', reason: 'machine/ratio scope constraint' });
        continue;
      }
      const eligibility = machineEligibility(unit, base);
      if (!eligibility.ok) { rows.push({ machineId: base.machineId, rejected: eligibility.code, reason: eligibility.reason }); continue; }
      const costs = machineCosts.get(base.machineId) ?? {};
      const estimate = estimateOf ? estimateOf(unit, base) : null;
      const dependencyWait = dependencyWaitOf ? dependencyWaitOf(unit, base) : 0;
      const parts = predictFinishSeconds({ unit, machine: base, dependencyWaitSeconds: dependencyWait, estimateSeconds: estimate, policy: p,
        syncSeconds: costs.syncSeconds ?? p?.dispatch?.coldSyncSeconds ?? 90, buildSeconds: costs.buildSeconds ?? unit.buildSeconds ?? 0 });
      rows.push({ machineId: base.machineId, ...parts });
    }
    return rows;
  };

  const pick = (rows) => rows
    .filter((row) => !row.rejected)
    .sort((a, b) => (a.F - b.F) || (Number(byMachine.get(b.machineId).warmed) - Number(byMachine.get(a.machineId).warmed))
      || (memoryPressure(byMachine.get(a.machineId)) - memoryPressure(byMachine.get(b.machineId))) || a.machineId.localeCompare(b.machineId))[0] ?? null;

  for (const { unit } of candidates) {
    const rows = evaluate(unit);
    // Separate the earliest forecast from a real offer. A missing ETA or an
    // aging prediction must never strand runnable work on an idle peer.
    const forecast = pick(rows);
    const idle = forecast?.wait > 0 ? pick(rows.filter(row => row.wait <= 0)) : null;
    const canWait = forecast && byMachine.get(forecast.machineId).runningRemainingSeconds?.length
      && now - (unit.noSlotSinceMs ?? now) < (p?.lease?.starvationMs ?? 120_000);
    const best = idle && (!canWait || idle.F <= 2 * forecast.F) ? idle : forecast;
    if (!best) {
      blocked.push({ unitId: unit.unitId, requestId: unit.requestId, candidates: rows.map((row) => ({ machineId: row.machineId, rejected: row.rejected, reason: row.reason })) });
      continue;
    }
    const entry = { unitId: unit.unitId, requestId: unit.requestId, machineId: best.machineId, F: best.F, parts: { wait: best.wait, unpaid: best.unpaid, startup: best.startup, task: best.task, evidence: best.evidence },
      candidates: rows.map((row) => ({ machineId: row.machineId, ...(row.rejected ? { rejected: row.rejected, reason: row.reason } : { F: row.F, wait: row.wait }) })) };
    const machine = byMachine.get(best.machineId);
    const heavy = finite(Number(unit.standardSeconds), 0) >= (p?.dispatch?.heavyUnitSeconds ?? 300);
    const guard = guards.get(best.machineId);
    if (best.wait <= 0) {
      if (guard && !heavy && guard.unitId !== unit.unitId && best.task > guard.startsInSeconds) {
        // 会把受保护重项挤到更晚的轻任务：留在全局 pending，等别处有空槽或保护解除
        entry.held = 'starvation-guard';
        predictions.push(entry);
        continue;
      }
      machine.offeredCount += 1;
      machine.activeCount += 1;
      if (unit.exclusive) machine.exclusiveActive = true;
      for (const key of unit.exclusiveResources ?? []) machine.exclusiveResourceKeys.add(key);
      decisions.push(entry);
      continue;
    }
    // 没有空槽：只记预测，仍在全局 pending；当前空机可以领取别项
    predictions.push(entry);
    const waitingSince = finite(Number(unit.noSlotSinceMs), now);
    if (heavy && now - waitingSince >= (p?.lease?.starvationMs ?? 120_000) && !(unit.forcedMachine || unit.forcedMachines)) {
      guards.set(best.machineId, { machineId: best.machineId, unitId: unit.unitId, startsInSeconds: best.wait });
    }
  }
  return { decisions, predictions, guards: [...guards.values()], blocked };
}

/** 临近收尾改派已有预留：只在预计全局完工至少提前 max(5 秒, 剩余时间 × 5%) 时改派，每单元最多一次；已 running 的单元不迁移。 */
export function shouldReassignUnit({ unit, fromMachineId, toMachineId, gainSeconds = 0, remainingSeconds = 0, policy } = {}) {
  const p = policy;
  const deny = (reason) => ({ reassign: false, reason });
  if (!unit) return deny('unknown-unit');
  if (unit.state !== 'reserved') return deny('not-reserved');
  if (unit.accepted === true) return deny('already-accepted');
  if (fromMachineId === toMachineId) return deny('same-machine');
  const maxReassign = p?.lease?.maxReassignPerUnit ?? 1;
  if (finite(Number(unit.counts?.reassigned), 0) >= maxReassign) return deny('reassign-limit');
  const gain = finite(Number(gainSeconds), 0);
  const minGain = Math.max(p?.dispatch?.reassignMinGainSeconds ?? 5, finite(Number(remainingSeconds), 0) * (p?.dispatch?.reassignMinGainRatio ?? 0.05));
  if (gain < minGain) return deny('gain-too-small');
  return { reassign: true, reason: null, gainSeconds: gain, minGainSeconds: minGain };
}
