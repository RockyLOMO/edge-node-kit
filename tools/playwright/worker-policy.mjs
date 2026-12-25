/**
 * 71 号 T-05：机器内并发与准入控制（§2.2、§5.1、§5.2）。
 *
 * 并发分两层：
 *   1. 硬保护在 Windows Job Object 父组（resources.mjs / job-win.ps1 单写者调速）与受管租约；
 *   2. 这里的慢速准入与吞吐反馈闭环决定「当前目标路数」与「能否再准入一个单元」：
 *      - 初值 1，安全上限 min(8, 逻辑核数, 管理员更低上限, E2E_WORKERS 更低上限)；
 *      - 首路、追加、补位、隔离重试全部走同一套事务（canAdmit / tryAcquire），没有首路绕过；
 *      - CPU 目标 B + U + C ≤ 75、父组 T + U + C ≤ 70、最近一秒 < 80、可用内存 − M − P ≥ R；
 *      - 目标路数 15 秒最多 +1，警戒 80% 停领降目标并冷却 30s，90% 或内存跌破 R 收至 1 且不杀健康任务；
 *      - 独占性能测量独占全机测试槽；并发失败后转串行（setSerialOnly）。
 */
import { availableParallelism, cpus as cpuTimes, freemem, totalmem } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  DEFAULT_SCHEDULER_POLICY,
  loadSchedulerPolicy,
  memoryReserveMb,
} from '../testing/scheduler-policy.mjs';

export const WORKER_POLICY_VERSION = '71-adaptive-v1';
export const MIN_FREE_MB_PER_WORKER = 2048;
export const MIN_FREE_MB_TO_START_UNIT = 1024;
/** 兼容旧 import 常量；71 在线并发不再以 3 为硬上限 */
export const AUTO_MAX_WORKERS = 3;
export const MAX_WORKERS = 8;
export const CPU_TARGET = 0.75;
export const CPU_QUEUE_PERCENT = 80;

export class WorkerPolicyError extends Error {
  constructor(message, code = 'INVALID_E2E_WORKERS') {
    super(message);
    this.name = 'WorkerPolicyError';
    this.code = code;
  }
}

/**
 * 解析这台机器的安全上限与初始路数（纯函数，可注入 cpus/freeMemMb/totalMemMb）。
 * E2E_WORKERS 只能作为更低上限：大于 safetyCap 直接抛错（POLICY_DENIED），不静默夹紧或兜底。
 */
export function resolveWorkerPolicy(env = process.env, {
  cpus, freeMemMb, totalMemMb, machineWorkers: _legacyMachineWorkers, policy = null, adminCap = null,
} = {}) {
  const p = policy ?? loadSchedulerPolicy();
  const logical = Number(cpus ?? defaultCpus());
  const total = Number(totalMemMb ?? Math.round(totalmem() / 1048576));
  const free = Number(freeMemMb ?? defaultFreeMemMb());
  const machineCap = Number.isInteger(adminCap) && adminCap >= 1 ? adminCap : p.concurrency.maxCap;
  const safetyCap = Math.max(1, Math.min(p.concurrency.maxCap, Math.floor(logical) || 1, machineCap));

  const explicit = typeof env?.E2E_WORKERS === 'string' ? env.E2E_WORKERS.trim() : '';
  let envCap = null;
  if (explicit) {
    if (!/^\d+$/.test(explicit) || Number(explicit) < 1 || Number(explicit) > MAX_WORKERS) {
      throw new WorkerPolicyError(`Invalid E2E_WORKERS "${explicit}": 要的是 1–${MAX_WORKERS} 的整数。`);
    }
    envCap = Number(explicit);
    if (envCap > safetyCap) {
      throw new WorkerPolicyError(`E2E_WORKERS ${envCap} exceeds machine/policy safety cap ${safetyCap}; E2E_WORKERS 只能作为更低上限。`, 'POLICY_DENIED');
    }
  }
  const maxTarget = Math.max(1, Math.min(safetyCap, envCap ?? safetyCap));
  const initialTarget = Math.max(1, Math.min(maxTarget, p.concurrency.initialTarget));
  return {
    workers: initialTarget,
    target: initialTarget,
    initialTarget,
    maxTarget,
    source: envCap !== null ? 'env-lower-cap' : 'adaptive',
    limits: {
      cpus: logical,
      totalMemMb: total,
      freeMemMb: Math.round(free),
      reserveMb: memoryReserveMb(total, p),
      byCpus: safetyCap,
      byMemory: Math.max(1, Math.floor((Number.isFinite(free) ? free : total) / MIN_FREE_MB_PER_WORKER)),
      max: p.concurrency.maxCap,
      cap: maxTarget,
      safetyCap,
    },
    policyVersion: p.policyVersion,
    policyHash: p.policyHash,
  };
}

function defaultCpus() {
  try { return availableParallelism(); } catch { return 1; }
}

function defaultFreeMemMb() {
  return freemem() / 1048576;
}

function sampleCpu(readCpus, now) {
  let idle = 0, total = 0;
  for (const { times } of readCpus()) {
    idle += times.idle;
    total += times.idle + times.user + times.sys + times.nice + times.irq;
  }
  return { at: now(), idle, total };
}

/** 启动排队门禁（保留现行语义）：整机 CPU ≥80% 排队，每秒复测，低于 80% 放行。 */
export async function waitForTestCpu({
  readCpus = cpuTimes, signal, pause = sleep, inform = console.error,
} = {}) {
  signal?.throwIfAborted();
  let previous = sampleCpu(readCpus, Date.now);
  let queued = false;
  for (;;) {
    await pause(queued ? 1000 : 500, undefined, { signal });
    signal?.throwIfAborted();
    const current = sampleCpu(readCpus, Date.now);
    const total = current.total - previous.total;
    const idle = current.idle - previous.idle;
    previous = current;
    if (!(total > 0 && idle >= 0 && idle <= total)) {
      throw new Error('No valid machine CPU sample. Test launch blocked.');
    }
    const usage = 100 * (total - idle) / total;
    if (usage < CPU_QUEUE_PERCENT) {
      if (queued) inform('Machine CPU ' + usage.toFixed(1) + '%. Starting queued command.');
      return;
    }
    if (!queued) inform('Machine CPU ' + usage.toFixed(1) + '%. Queued until below ' + CPU_QUEUE_PERCENT + '%.');
    queued = true;
  }
}

function cpuBudget(logical) {
  return Number.isFinite(logical) ? Math.max(1, Math.floor(logical * CPU_TARGET)) : 1;
}

export function compileThreadEnv(env, logical = defaultCpus()) {
  const budget = cpuBudget(logical);
  const limit = value => String(Number.isSafeInteger(+value) && +value > 0 ? Math.min(+value, budget) : budget);
  return { GOMAXPROCS: limit(env.GOMAXPROCS), RAYON_NUM_THREADS: limit(env.RAYON_NUM_THREADS) };
}

export function concurrencyForPhase(phase, policy) {
  return phase?.kind === 'e2e' && policy ? Math.max(1, Number(policy.workers) || 1) : 1;
}

export function onlineConcurrencyCap(phase, policy) {
  return phase?.kind === 'e2e' && policy ? Math.max(1, Number(policy.maxTarget ?? policy.workers) || 1) : 1;
}

/** 兼容旧 gate(running) 接口；传 admission 时首路、追加统一经 admission 判定，不再首路绕过。 */
export function createUnitGate({ readCpus = cpuTimes, freeMb = defaultFreeMemMb, now = Date.now, admission = null, candidateFor = null } = {}) {
  let previous = sampleCpu(readCpus, now);
  return (running = 0, unit = null) => {
    if (admission) {
      const candidate = candidateFor ? candidateFor(unit, running) : (unit?.candidate ?? {});
      return admission.canAdmit(candidate).ok;
    }
    if (now() - previous.at < 1000) return false;
    const current = sampleCpu(readCpus, now);
    const total = current.total - previous.total;
    const idle = current.idle - previous.idle;
    previous = current;
    return total > 0 && idle >= total * (1 - CPU_TARGET) && freeMb() >= MIN_FREE_MB_TO_START_UNIT;
  };
}

// ---------------------------------------------------------------------------
// 纯工具：分位数、EMA 与吞吐阶梯比较（§4.1、§5.2，供控制器与回放共用）
// ---------------------------------------------------------------------------

export function quantileSorted(values, p) {
  if (!Array.isArray(values) || !values.length) return null;
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length || !(p > 0) || p > 1) return null;
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function medianOf(values) {
  const q = quantileSorted(values, 0.5);
  return q;
}

/**
 * 相邻档吞吐比较：收益 ≥5% 保留高档；不足 5% 回低档；下降 ≥10% 回低档并冻结高档 10 分钟（连续两次退化本轮不再试）。
 */
export function compareAdjacentTiers(rateN, rateNext, policy = DEFAULT_SCHEDULER_POLICY) {
  const p = policy.throughput;
  if (!(rateN > 0) || !(rateNext > 0)) return { outcome: 'insufficient', keep: rateN ? 'lower' : 'higher' };
  const deltaRatio = (rateNext - rateN) / rateN;
  if (deltaRatio >= p.improvementKeepRatio) return { outcome: 'improved', keep: 'higher', deltaRatio };
  if (deltaRatio <= -p.regressionFreezeRatio) return { outcome: 'regression', keep: 'lower', deltaRatio, freezeHigher: true };
  return { outcome: 'below-threshold', keep: 'lower', deltaRatio };
}

/**
 * 纯吞吐阶梯求值（A-09 / A-15）：输入 { [tier]: rate }，返回最高被证明值得保留的档位。
 * 例：{ 1:10, 2:18, 3:25, 4:27, 5:24 } → 4 路较 3 路 +8% 保留，5 路较 4 路 −11.1% 回退 → bestTier = 4。
 */
export function evaluateThroughputLadder(ratesByTier, {
  policy = DEFAULT_SCHEDULER_POLICY, startTier = null, concurrencyCap = Infinity, frozenTiers = new Set(), regressionCounts = {},
} = {}) {
  const tiers = Object.keys(ratesByTier ?? {}).map(Number).filter((t) => Number.isInteger(t) && t >= 1).sort((a, b) => a - b);
  const decisions = [];
  if (!tiers.length) return { bestTier: startTier ?? 1, decisions, frozenTiers: [...frozenTiers], determined: false };
  let current = startTier !== null && tiers.includes(startTier) ? startTier : tiers[0];
  // 从最低可用档向上逐级比较（若给了 startTier，则比较它与相邻更高档，同时核对相邻低档）
  const ordered = [...tiers].sort((a, b) => a - b);
  const first = ordered[0];
  current = first;
  const frozenOut = new Set(frozenTiers);
  for (let i = 0; i < ordered.length - 1; i++) {
    const n = ordered[i];
    const next = ordered[i + 1];
    if (next !== n + 1) continue;
    if (frozenOut.has(next) || next > concurrencyCap) {
      decisions.push({ from: n, to: next, action: 'skip-frozen-or-capped' });
      continue;
    }
    const cmp = compareAdjacentTiers(ratesByTier[n], ratesByTier[next], policy);
    decisions.push({ from: n, to: next, ...cmp });
    if (cmp.keep === 'higher' && !frozenOut.has(next)) current = next;
    else if (cmp.outcome === 'regression') {
      frozenOut.add(next);
      regressionCounts[next] = (regressionCounts[next] ?? 0) + 1;
      if (regressionCounts[next] >= 2) decisions.push({ from: n, to: next, action: 'freeze-permanently-this-run' });
      break; // 出现回退后停在该低档，不继续往更高档跳
    }
  }
  return { bestTier: Math.min(current, concurrencyCap), decisions, frozenTiers: [...frozenOut], determined: true };
}

/** 可独立测试的吞吐窗口跟踪器（纯内存 + 注入时钟）。 */
export function createThroughputTracker({ policy = DEFAULT_SCHEDULER_POLICY, now = () => Date.now(), concurrencyCap = Infinity } = {}) {
  const tp = policy.throughput;
  const windows = [];
  const frozenUntil = new Map();
  const regressions = new Map();
  const seenUnitIds = new Set(); // 已完成计 W 的 unitId（跨窗去重，防止重试或重复上报计两次 W）
  let bestProvenTier = 1;
  let sessionBlockedTiers = new Set();
  let open = null;
  let currentExternalSum = 0;
  let currentExternalCount = 0;
  let lastExternal = null;
  let currentTierNow = 1;

  function ensureWindow(tier, nowMs, externalCpuPercent) {
    if (!open) {
      open = {
        tier, startedAtMs: nowMs, lastEventAtMs: nowMs, completions: 0, standardSum: 0, unitIds: new Set(),
        retryCount: 0, crossTier: false, externalSum: 0, externalCount: 0, extending: false, serialOnly: false,
      };
    } else if (open.tier !== tier) {
      // 档位切换：关闭旧窗；跨档完成的那条不进入旧窗对比
      closeWindow(nowMs, open.tier === tier ? 'tier-change' : 'tier-change-cross');
      open = {
        tier, startedAtMs: nowMs, lastEventAtMs: nowMs, completions: 0, standardSum: 0, unitIds: new Set(),
        retryCount: 0, crossTier: true, externalSum: 0, externalCount: 0, extending: false, serialOnly: false,
      };
    }
    if (Number.isFinite(externalCpuPercent)) {
      open.externalSum += externalCpuPercent;
      open.externalCount += 1;
      lastExternal = externalCpuPercent;
    }
    open.lastEventAtMs = nowMs;
  }

  function closeWindow(nowMs, reason = 'ready') {
    if (!open) return null;
    const wallSeconds = Math.max(0, (nowMs - open.startedAtMs) / 1000);
    const validDuration = open.lastEventAtMs >= open.startedAtMs ? Math.max(wallSeconds, (open.lastEventAtMs - open.startedAtMs) / 1000) : wallSeconds;
    const enough = wallSeconds >= tp.windowMinSeconds && open.completions >= tp.windowMinCompletions;
    const comparable = !open.crossTier && !open.serialOnly && enough && !open.undeterminedReason;
    const rate = comparable && wallSeconds > 0 ? (60 * open.standardSum) / wallSeconds : null;
    const summary = {
      tier: open.tier, startedAtMs: open.startedAtMs, finishedAtMs: nowMs, wallSeconds,
      completions: open.completions, standardSeconds: open.standardSum, retries: open.retryCount,
      throughput: rate, comparable, reason,
      externalCpuMean: open.externalCount ? open.externalSum / open.externalCount : null,
      undetermined: !comparable,
    };
    windows.push(summary);
    if (windows.length > 120) windows.shift();
    open = null;
    return summary;
  }

  function externalComparable(nowMs, externalCpuPercent) {
    if (!open || open.externalCount === 0 || !Number.isFinite(externalCpuPercent)) return true;
    const mean = open.externalSum / open.externalCount;
    return Math.abs(externalCpuPercent - mean) <= tp.maxExternalLoadDeltaPercent;
  }

  function recordCompletion({
    unitId, tier, nowMs = now(), wallMs = 0, durationMs = wallMs, standardSeconds = null, externalCpuPercent = null,
    retry = false, exclusivePerformance = false, serialOnly = false,
  } = {}) {
    if (exclusivePerformance) return { recorded: false, reason: 'exclusive-performance' };
    const t = Math.max(1, Math.round(Number(tier) || 1));
    if (open && !comparableExternal(externalCpuPercent)) {
      closeWindow(nowMs, 'external-load-changed');
    }
    ensureWindow(t, nowMs, externalCpuPercent);
    open.serialOnly ||= serialOnly;
    // 窗口计时算墙钟（排队与重试都占墙钟）：lastEventAt 反映真实结束时刻
    open.lastEventAtMs = Math.max(open.lastEventAtMs, nowMs);
    const wallSecondsElapsed = (open.lastEventAtMs - open.startedAtMs) / 1000;
    open.wallSecondsObserved = Math.max(open.wallSecondsObserved ?? 0, wallSecondsElapsed);
    if (retry || open.unitIds.has(unitId)) {
      open.retryCount += retry ? 1 : 0;
      return { recorded: false, reason: retry ? 'retry-cost-only' : 'duplicate-unit' };
    }
    open.unitIds.add(unitId);
    open.completions += 1;
    const w = Number.isFinite(standardSeconds) && standardSeconds > 0 ? standardSeconds : tp.defaultStandardSeconds;
    open.standardSum += w;
    maybeCloseReady(nowMs, false);
    return { recorded: true, windowOpen: !!open };
  }

  function comparableExternal(externalCpuPercent) {
    return externalComparable(0, externalCpuPercent);
  }

  function maybeCloseReady(nowMs, force) {
    if (!open) return null;
    // 窗口墙钟以从开窗到现在经过的墙钟为准（排队与在跑耗时都计入）
    const wallSeconds = Math.max(0, (nowMs - open.startedAtMs) / 1000);
    if (open.completions >= tp.windowMinCompletions && wallSeconds >= tp.windowMinSeconds) {
      return closeWindow(Math.max(nowMs, open.startedAtMs + tp.windowMinSeconds * 1000), 'ready');
    }
    if (wallSeconds >= tp.windowMinSeconds && open.completions < tp.windowMinCompletions) {
      // 长任务延伸窗口：持续有工作时等够 3 个完成单元，不在样本不足时判最优
      open.extending = true;
      if (force) return closeWindow(nowMs, 'undetermined-no-completions');
    }
    return null;
  }

  function tick({ nowMs = now(), currentTier = currentTierNow, pendingWorkAvailable = true, externalCpuPercent = null, serialOnly = false } = {}) {
    currentTierNow = currentTier;
    if (open) {
      const wallSeconds = (nowMs - open.startedAtMs) / 1000;
      if (!pendingWorkAvailable && open.completions >= 1 && wallSeconds >= tp.windowMinSeconds) {
        // 没有持续待办：不足 3 项的窗不能拿来抬高最优档
        const summary = closeWindow(nowMs, 'no-pending-work');
        if (summary) { summary.comparable = false; summary.undetermined = true; summary.throughput = null; windows[windows.length - 1] = summary; }
      } else if (wallSeconds >= tp.windowMinSeconds && open.completions >= tp.windowMinCompletions) {
        closeWindow(nowMs, 'ready');
      } else if (open.extending && !pendingWorkAvailable) {
        const summary = closeWindow(nowMs, 'undetermined-extended-insufficient');
        if (summary) windows[windows.length - 1] = summary;
      }
    }
    if (!open && currentTier >= 1) {
      // 空闲不预开窗口：等有完成或工作到来再按事件开（若需要持续窗由控制器在有待办时传 pendingWorkAvailable）
      open = {
        tier: currentTierNow, startedAtMs: nowMs, lastEventAtMs: nowMs, completions: 0, standardSum: 0, unitIds: new Set(),
        retryCount: 0, crossTier: false, externalSum: 0, externalCount: 0, extending: false, serialOnly,
      };
      if (Number.isFinite(externalCpuPercent)) { open.externalSum += externalCpuPercent; open.externalCount += 1; }
    }
    return ratesByTier(nowMs);
  }

  function ratesByTier(nowMs = now()) {
    const byTier = new Map();
    for (const w of windows) {
      if (!w.comparable || w.throughput === null) continue;
      if (!byTier.has(w.tier)) byTier.set(w.tier, []);
      byTier.get(w.tier).push(w);
    }
    const medians = {};
    for (const [tier, list] of byTier) {
      const recent = list.slice(-tp.compareWindows).map((w) => w.throughput);
      medians[tier] = medianOf(recent);
    }
    // 清掉已过期冻结
    for (const [tier, until] of [...frozenUntil]) if (nowMs >= until) frozenUntil.delete(tier);
    return medians;
  }

  function evaluate(nowMs = now()) {
    for (const [tier, until] of [...frozenUntil]) if (nowMs >= until) frozenUntil.delete(tier);
    const rates = ratesByTier(nowMs);
    if (!Object.keys(rates).length) {
      return { bestTier: Math.min(bestProvenTier, concurrencyCap), recommendedTier: null, frozenTiers: [...frozenUntil.keys(), ...sessionBlockedTiers], determined: false };
    }
    // 用阶梯比较得出最佳档
    const tiers = Object.keys(rates).map(Number).sort((a, b) => a - b);
    let best = tiers[0];
    for (let i = 0; i < tiers.length - 1; i++) {
      const n = tiers[i], next = tiers[i + 1];
      if (next !== n + 1) continue;
      if (frozenUntil.has(next) || sessionBlockedTiers.has(next) || next > concurrencyCap) continue;
      const cmp = compareAdjacentTiers(rates[n], rates[next], policy);
      if (cmp.keep === 'higher') best = next;
      else if (cmp.outcome === 'regression') {
        frozenUntil.set(next, nowMs + tp.freezeMs);
        regressions.set(next, (regressions.get(next) ?? 0) + 1);
        if (regressions.get(next) >= 2) sessionBlockedTiers.add(next);
        best = n;
        break;
      }
    }
    bestProvenTier = best;
    return {
      bestTier: best, recommendedTier: best, rates, frozenTiers: [...frozenUntil.keys(), ...sessionBlockedTiers],
      windows: windows.slice(-tp.compareWindows * 3), determined: true,
    };
  }

  function markConcurrencyFailure(tier, nowMs = now()) {
    if (Number.isInteger(tier) && tier > 1) {
      frozenUntil.set(tier, nowMs + tp.freezeMs);
      regressions.set(tier, (regressions.get(tier) ?? 0) + 1);
      if (regressions.get(tier) >= 2) sessionBlockedTiers.add(tier);
    }
  }

  function summary() {
    return {
      bestProvenTier, windows: windows.slice(-20), openWindow: open ? {
        tier: open.tier, startedAtMs: open.startedAtMs, completions: open.completions, standardSum: open.standardSum, extending: open.extending,
      } : null,
      frozenTiers: [...frozenUntil.keys()], sessionBlockedTiers: [...sessionBlockedTiers],
    };
  }

  return { recordCompletion, tick, ratesByTier, evaluate, markConcurrencyFailure, summary, windows, closeWindow: (t) => closeWindow(t ?? now(), 'manual') };
}

// ---------------------------------------------------------------------------
// 慢速准入控制器（§5.1 全规则 + §5.2 吞吐反馈联动）
// ---------------------------------------------------------------------------

const BROWSER_CATEGORIES = new Set(['e2e', 'dynamic-frame', 'exclusive-performance']);

function arraysOverlap(a, b) {
  if (!a || !b || !a.length || !b.length) return false;
  const set = new Set(a);
  return b.some((x) => set.has(x));
}

export function createAdmissionController(options = {}) {
  const policy = options.policy ?? loadSchedulerPolicy();
  const machineId = options.machineId ?? 'local';
  const logicalCpus = Number(options.cpus ?? defaultCpus()) || 1;
  const totalMemMb = Number(options.totalMemMb ?? Math.round(totalmem() / 1048576)) || 1024;
  const manualSamples = options.manualSamples === true;
  const readCpus = options.readCpus ?? cpuTimes;
  const freeMbFn = options.freeMb ?? defaultFreeMemMb;
  const groupCpuMs = options.groupCpuMs ?? null;
  const nowFn = options.now ?? (() => Date.now());
  const externalPredictor = options.predictor ?? null;
  const recorder = options.recorder ?? null;
  const concurrencyCap = options.concurrencyCap ?? null;
  const sampleIntervalMs = options.sampleIntervalMs ?? policy.cpu.samplePeriodMs;

  let manualClockMs = nowFn();
  const clockNow = () => (manualSamples ? manualClockMs : nowFn());

  const maxTarget = Math.max(1, Math.min(policy.concurrency.maxCap, Math.floor(logicalCpus), concurrencyCap ?? policy.concurrency.maxCap));
  let target = Math.max(1, Math.min(maxTarget, policy.concurrency.initialTarget));
  let serialOnly = false;
  let serialReason = null;
  let samples = []; // { at, cpuPercent, groupCpuPercent, availableMemMb }
  let lastValidSampleAt = null;
  let invalidCount = 0;
  let throttledByInvalid = false;
  let lastCpusSnapshot = null;
  let lastGroupCpuMsValue = null;

  const cooldown = { until: 0, baselineTarget: target };
  let protectingMemoryOrEmergency = false;
  let lastTargetIncreaseAt = null;
  let lastTargetDecreaseAt = null;
  let lastTargetChangeAt = null;
  let lastWarnAt = null;
  const alerts = [];
  let reservationSeq = 0;
  const reservations = new Map();
  let lastRejection = null;
  let lastCandidateContext = { category: 'e2e', unitSignature: 'e2e', candidate: {} };
  const throughput = createThroughputTracker({ policy, now: clockNow, concurrencyCap: maxTarget });
  const toolFiles = { value: policy.concurrency.initialToolFilesPerBatch };
  const disabledExpansionCategories = new Set();
  const timers = { interval: null };

  // 内置内存学习模型（未传外部 predictor/recorder 时也可独立工作；传了外部则以外部为准）
  const memModels = { keys: new Map(), categories: new Map() };

  function modelPush(list, item, maxN = policy.learning.maxSamplesPerKey) {
    list.push(item);
    list.sort((a, b) => a.at - b.at);
    if (list.length > maxN) list.splice(0, list.length - maxN);
  }

  function learnInMemory(entry, sample) {
    modelPush(entry.samples, sample);
    const a = policy.learning.emaAlpha;
    const update = (prev, v) => (prev === null || prev === undefined ? v : a * v + (1 - a) * prev);
    entry.durationEma = sample.durationMs != null ? update(entry.durationEma, sample.durationMs) : entry.durationEma;
    entry.cpuEma = sample.cpuPercent != null ? update(entry.cpuEma, sample.cpuPercent) : entry.cpuEma;
    entry.memEma = sample.memMb != null ? update(entry.memEma, sample.memMb) : entry.memEma;
  }

  function conservativeOfModel(model, field) {
    if (!model || !model.samples?.length) return null;
    const vals = model.samples.map((s) => s[field]).filter(Number.isFinite);
    if (!vals.length) return null;
    const p90 = quantileSorted(vals, 0.9);
    const emaField = field === 'cpuPercent' ? 'cpuEma' : field === 'memMb' ? 'memEma' : 'durationEma';
    const ema = model[emaField] ?? p90;
    return model.samples.length >= policy.learning.minKeySamples ? Math.max(p90, ema) : Math.max(...vals, ema ?? 0);
  }

  function defaultMemForCategory(category) {
    return BROWSER_CATEGORIES.has(category) ? policy.memory.browserReserveMb : policy.memory.otherReserveMb;
  }

  function internalPredict({ category = 'other', unitSignature = category }) {
    const tier = target;
    const key = `${machineId}|${category}|${unitSignature}|${tier}`;
    const entry = memModels.keys.get(key);
    const catModel = memModels.categories.get(`${machineId}|${category}`);
    const catSec = catModel?.durationEma ?? null;
    const n = entry?.samples?.length ?? 0;
    if (n >= policy.learning.minKeySamples) {
      const memVal = conservativeOfModel(entry, 'memMb');
      return {
        known: true, source: 'key', samples: n,
        cpuPercent: conservativeOfModel(entry, 'cpuPercent'),
        memMb: memVal != null ? Math.ceil(Math.max(memVal * policy.memory.peakSafetyFactor, policy.memory.minStableReserveMb)) : defaultMemForCategory(category),
        seconds: entry.durationEma ? entry.durationEma / 1000 : (catSec ? catSec / 1000 : null),
      };
    }
    if (n >= 1) {
      const cpu = Math.max(conservativeOfModel(entry, 'cpuPercent') ?? 0, conservativeOfModel(catModel, 'cpuPercent') ?? 0);
      const memRaw = Math.max(conservativeOfModel(entry, 'memMb') ?? 0, conservativeOfModel(catModel, 'memMb') ?? 0);
      return {
        known: true, source: 'key+category', samples: n,
        cpuPercent: cpu || policy.predict.probeCpuPercent[category] || 25,
        memMb: memRaw ? Math.ceil(Math.max(memRaw * policy.memory.peakSafetyFactor, policy.memory.minStableReserveMb)) : defaultMemForCategory(category),
        seconds: entry.durationEma ? entry.durationEma / 1000 : (catSec ? catSec / 1000 : null),
      };
    }
    const catCpu = conservativeOfModel(catModel, 'cpuPercent');
    if (catCpu != null) {
      const catMem = conservativeOfModel(catModel, 'memMb');
      return {
        known: true, source: 'category', samples: 0, cpuPercent: catCpu,
        memMb: catMem ? Math.ceil(Math.max(catMem * policy.memory.peakSafetyFactor, policy.memory.minStableReserveMb)) : defaultMemForCategory(category),
        seconds: catSec ? catSec / 1000 : null,
      };
    }
    return {
      known: false, source: 'probe', samples: 0,
      cpuPercent: policy.predict.probeCpuPercent[category] ?? 25,
      memMb: defaultMemForCategory(category), seconds: null,
    };
  }

  function predict(candidate) {
    const category = candidate.category ?? 'other';
    const unitSignature = candidate.unitSignature ?? category;
    const pred = externalPredictor
      ? (externalPredictor({ category, unitSignature, concurrencyTier: target }) ?? internalPredict({ category, unitSignature }))
      : internalPredict({ category, unitSignature });
    const cpuPercent = Number.isFinite(candidate.cpuPercent) && candidate.cpuPercent > 0 ? candidate.cpuPercent : (pred.cpuPercent ?? policy.predict.probeCpuPercent[category] ?? 25);
    const memMb = Number.isFinite(candidate.memMb) && candidate.memMb > 0 ? candidate.memMb : (pred.memMb ?? defaultMemForCategory(category));
    const seconds = Number.isFinite(candidate.seconds) && candidate.seconds > 0 ? candidate.seconds : (pred.seconds ?? null);
    return { known: candidate.known !== undefined ? candidate.known : !!pred.known, source: pred.source ?? 'external', samples: pred.samples ?? 0, cpuPercent, memMb, seconds };
  }

  function normalizeList(value) {
    if (!value) return [];
    return Array.isArray(value) ? value.filter(Boolean) : [value];
  }

  function normalizeCandidateResources(candidate) {
    const resources = new Set([...normalizeList(candidate.resources), ...normalizeList(candidate.isolationKey)]);
    const exclusiveResources = new Set([...normalizeList(candidate.exclusiveResources), ...normalizeList(candidate.exclusiveKey)]);
    return { resources: [...resources], exclusiveResources: [...exclusiveResources] };
  }

  function activeReservationsList() {
    return [...reservations.values()];
  }

  function computeWindows(nowMs) {
    const recent = samples.filter((s) => s.at <= nowMs && nowMs - s.at <= policy.cpu.windowSeconds * 1000);
    const short = samples.filter((s) => s.at <= nowMs && nowMs - s.at <= policy.cpu.shortWindowSeconds * 1000);
    const avg = (arr, field) => (arr.length ? arr.reduce((sum, s) => sum + (s[field] ?? 0), 0) / arr.length : null);
    const avg10 = avg(recent, 'cpuPercent');
    const avg3 = avg(short, 'cpuPercent');
    const groupRecent = recent.filter((s) => Number.isFinite(s.groupCpuPercent)).map((s) => s.groupCpuPercent);
    const groupShort = short.filter((s) => Number.isFinite(s.groupCpuPercent)).map((s) => s.groupCpuPercent);
    return { recent, short, avg10, avg3, groupAvg10: groupRecent.length ? avg(groupRecent.map((v) => ({ v })), 'v') : null, groupAvg3: groupShort.length ? groupShort.reduce((a, b) => a + b, 0) / groupShort.length : null };
  }

  function computeUMAvailableMem(nowMs, currentFreeMem) {
    let U = 0;
    for (const r of reservations.values()) {
      const ageMs = nowMs - (r.startedAt ?? r.acquiredAt);
      if (r.state === 'running' && ageMs >= policy.cpu.minExpandValidSeconds * 1000) {
        // 连续稳定 10 秒后改用实测（实测已在 B / T 中体现），预留差额归零
        continue;
      }
      const measured = Number.isFinite(r.measuredCpu) ? r.measuredCpu : 0;
      U += Math.max(0, r.predictedCpu - measured);
    }
    // M：仍未体现于可用内存的剩余预留——用可观测驻留增量（或可用内存下降量）抵扣，未知时保守全保留
    const freeNow = Number.isFinite(currentFreeMem) ? currentFreeMem : null;
    let M = 0;
    for (const r of reservations.values()) {
      const ageMs = nowMs - (r.startedAt ?? r.acquiredAt);
      if (r.state === 'running' && ageMs >= policy.cpu.minExpandValidSeconds * 1000) continue; // 已稳定运行项内存已反映在可用内存里，不重复扣 M
      let offset = 0;
      if (Number.isFinite(r.measuredResidentDeltaMb)) offset = r.measuredResidentDeltaMb;
      else if (freeNow !== null && Number.isFinite(r.initialFreeMemMb)) offset = Math.max(0, r.initialFreeMemMb - freeNow);
      else if (freeNow === null) offset = 0; // 内存读数未知：保守不抵扣
      M += Math.max(0, r.predictedMemDeltaMb - Math.min(r.predictedMemDeltaMb, offset));
    }
    const lastSample = samples[samples.length - 1];
    const avail = freeNow ?? (lastSample && Number.isFinite(lastSample.availableMemMb) ? lastSample.availableMemMb : null);
    return { U, M, availableMemMb: avail };
  }

  function snapshot() {
    const nowMs = clockNow();
    const w = computeWindows(nowMs);
    const freeNow = manualSamples ? (samples[samples.length - 1]?.availableMemMb ?? null) : freeMbFn();
    const { U, M, availableMemMb } = computeUMAvailableMem(nowMs, freeNow);
    const reserveMb = memoryReserveMb(totalMemMb, policy);
    const last = samples[samples.length - 1] ?? null;
    const stale = lastValidSampleAt === null || nowMs - lastValidSampleAt > policy.cpu.staleSampleMs;
    const B = w.avg10 !== null && w.avg3 !== null ? Math.max(w.avg10, w.avg3) : (w.avg10 ?? w.avg3 ?? 0);
    const T = w.groupAvg10 !== null && w.groupAvg3 !== null ? Math.max(w.groupAvg10, w.groupAvg3) : (w.groupAvg10 ?? w.groupAvg3 ?? B);
    return {
      now: nowMs, machineId,
      cpuAvg10s: w.avg10, cpuAvg3s: w.avg3, lastCpuPercent: last?.cpuPercent ?? null,
      groupCpuAvg10s: w.groupAvg10, groupCpuAvg3s: w.groupAvg3, B, T,
      availableMemMb, reserveMb, totalMemMb, logicalCpus,
      target, maxTarget, effectiveMaxTarget: effectiveTarget(nowMs),
      activeCount: activeReservationsList().filter((r) => r.state === 'running').length,
      reservedCount: activeReservationsList().filter((r) => r.state === 'reserved').length,
      totalReservedAndActive: reservations.size,
      warmingUpCpuSum: U, remainingMemReservation: M,
      cooldownUntil: cooldown.until, cooldownActive: nowMs < cooldown.until, cooldownBaselineTarget: cooldown.baselineTarget,
      protecting: protectingMemoryOrEmergency,
      serialOnly, serialReason,
      invalidSamples: invalidCount, throttledByInvalid, stale,
      validSampleCount: samples.length,
      lastValidSampleAt, sampleAgeMs: lastValidSampleAt === null ? null : nowMs - lastValidSampleAt,
      fastLayerHealthy: !stale && !throttledByInvalid,
      frozenTiers: throughput.evaluate(nowMs).frozenTiers,
      disabledExpansionCategories: [...disabledExpansionCategories],
      toolFilesPerBatch: toolFiles.value,
      lastRejection,
      throughput: throughput.summary(),
      lastExternalCpuPercent: last && Number.isFinite(last.machineExternalCpuPercent) ? last.machineExternalCpuPercent : null,
    };
  }

  function effectiveTarget(nowMs) {
    let cap = Math.min(target, maxTarget);
    if (serialOnly) cap = Math.min(cap, 1);
    if (nowMs < cooldown.until) cap = Math.min(cap, Math.max(1, cooldown.baselineTarget));
    if (protectingMemoryOrEmergency) cap = Math.min(cap, 1);
    return Math.max(1, cap);
  }

  function buildDecision(candidate = {}, nowMs, currentFreeMem) {
    const pred = predict(candidate);
    const w = computeWindows(nowMs);
    const s = computeUMAvailableMem(nowMs, currentFreeMem);
    const reserveMb = memoryReserveMb(totalMemMb, policy);
    const last = samples[samples.length - 1] ?? null;
    const stale = lastValidSampleAt === null || nowMs - lastValidSampleAt > policy.cpu.staleSampleMs;
    const B = w.avg10 !== null && w.avg3 !== null ? Math.max(w.avg10, w.avg3) : (w.avg10 ?? w.avg3 ?? 0);
    const T = w.groupAvg10 !== null && w.groupAvg3 !== null ? Math.max(w.groupAvg10, w.groupAvg3) : (w.groupAvg10 ?? w.groupAvg3 ?? B);
    const lastCpu = last?.cpuPercent ?? 100;

    const activeList = activeReservationsList();
    const activeCount = activeList.filter((r) => r.state === 'running').length;
    const inFlightCount = activeList.length; // reserved 已占预算与槽位（未启动也算占用预留）
    const effTarget = effectiveTarget(nowMs);
    const exclusiveActive = activeList.some((r) => r.candidate.exclusive);
    const exclusiveRequested = candidate.exclusive === true;

    const resources = normalizeCandidateResources(candidate);
    const isolationOk = !activeList.some((r) => {
      const other = normalizeCandidateResources(r.candidate);
      return arraysOverlap(resources.exclusiveResources, [...other.resources, ...other.exclusiveResources])
        || arraysOverlap(resources.resources, other.exclusiveResources)
        || (r.candidate.exclusiveKey && candidate.exclusiveKey && r.candidate.exclusiveKey === candidate.exclusiveKey)
        || (r.candidate.exclusive && true);
    });

    const memoryOk = policy.memory?.enforced === false ? true : (s.availableMemMb !== null ? (s.availableMemMb - s.M - pred.memMb >= reserveMb) : false);
    const lastSecondOk = lastCpu < policy.cpu.warnPercent;
    const cpuBudgetOk = B + s.U + pred.cpuPercent <= policy.cpu.targetPercent;
    const groupBudgetOk = T + s.U + pred.cpuPercent <= policy.cpu.hardCapPercent;
    const sampleFreshOk = !stale && !throttledByInvalid;

    const checks = {
      sampleFreshOk, cpuBudgetOk, groupBudgetOk, lastSecondOk, memoryOk, isolationOk,
      exclusiveOk: !(exclusiveActive && true) && !(exclusiveRequested && inFlightCount > 0),
      slotOk: false, bandOk: false, cooldownOk: true, stabilityOk: true,
    };

    const fail = (reason, code = 'NO_CAPACITY', extra = {}) => ({
      ok: false, reason, code, predictedCpu: pred.cpuPercent, predictedMemMb: pred.memMb, predictedSeconds: pred.seconds,
      firstProbe: false, source: pred.source, checks, ...extra,
    });

    if (!checks.sampleFreshOk) return fail(stale ? 'stale-sample' : 'invalid-samples');
    if (!checks.exclusiveOk) return fail(exclusiveActive ? 'exclusive-active' : 'exclusive-requires-idle');
    if (!checks.isolationOk) return fail('isolation-conflict');

    // 冷机首路探测：仅在机器真没有任何在途单元/预留（inFlightCount===0）且该项完全未知时要求连续 3 秒 <75%。
    // 一旦机器已有任务在跑，未知签名直接用类别默认 CPU 估值走常规 CPU 预算，不再把整机锁成单路空转。
    const needsColdProbe = !pred.known && pred.source === 'probe' && inFlightCount === 0;
    if (needsColdProbe) {
      const last3 = samples.filter((x) => x.at <= nowMs).slice(-3);
      const last3AllBelow75 = last3.length >= 3 && last3.every((x) => x.cpuPercent < policy.cpu.targetPercent)
        && (last3.reduce((sum, x) => sum + x.cpuPercent, 0) / 3) < policy.cpu.targetPercent;
      checks.stabilityOk = last3AllBelow75;
      checks.bandOk = last3AllBelow75;
      checks.slotOk = inFlightCount === 0;
      if (inFlightCount > 0) return fail('cold-probe-single-lane-only', 'NO_CAPACITY', { firstProbe: true });
      if (!checks.memoryOk) return fail('memory-below-reserve', 'NO_CAPACITY', { firstProbe: true });
      if (!checks.lastSecondOk) return fail('last-second-above-warn', 'NO_CAPACITY', { firstProbe: true });
      if (!checks.stabilityOk) return fail('cold-probe-waiting-3s-below-75', 'NO_CAPACITY', { firstProbe: true });
      checks.cpuBudgetOk = true; // 首路在硬限额（父组 70% Job）下单路测量，不用含冷启动尖峰的窗口均值卡死自己
      checks.groupBudgetOk = true;
      return { ok: true, reason: 'cold-probe-admitted', code: null, predictedCpu: pred.cpuPercent, predictedMemMb: pred.memMb, predictedSeconds: pred.seconds, firstProbe: true, source: pred.source, checks };
    }

    // 非探测路径：槽位与目标路数上限
    checks.slotOk = inFlightCount < effTarget;
    checks.cooldownOk = !(nowMs < cooldown.until && inFlightCount >= effTarget);

    // 常规硬预算门（对首路历史已知项同样适用；首路若预计超目标且无其他测试走下方首路兜底）
    if (!checks.memoryOk) return fail('memory-below-reserve');
    if (!checks.lastSecondOk) return fail('last-second-above-warn');
    if (serialOnly && inFlightCount > 0) { checks.slotOk = false; return fail('serial-only-active'); }
    if (!checks.slotOk) return fail(nowMs < cooldown.until ? 'cooldown-or-target-slot-limit' : 'target-slot-limit');

    // 档位（B 用窗口均值）：<65 逐项预测准入；65–75 保持目标只用轻项（C≤10）补空槽；75–80 暂停补充；≥80 停领
    let bandOk = true;
    let bandReason = null;
    if (B >= policy.cpu.warnPercent) { bandOk = false; bandReason = 'cpu-above-warn'; }
    else if (B >= policy.cpu.targetPercent) { bandOk = false; bandReason = 'band-pause'; }
    else if (B >= policy.concurrency.bandMidPercent && pred.cpuPercent > policy.concurrency.lightItemCpuCeilingPercent) {
      bandOk = false; bandReason = 'band-hold-heavy-item';
    }

    // 首路兜底：无其他在跑测试且已知项需单路测量时，连续 3 秒整机 <75% 允许硬限额下单路测量
    if ((!bandOk || !checks.cpuBudgetOk || !checks.groupBudgetOk) && inFlightCount === 0) {
      const last3 = samples.filter((x) => x.at <= nowMs).slice(-3);
      const threeOk = last3.length >= 3 && last3.every((x) => x.cpuPercent < policy.cpu.targetPercent);
      const firstRouteBudgetOk = threeOk && (w.avg3 ?? B) < policy.cpu.targetPercent && (policy.memory?.enforced === false || (s.availableMemMb !== null && s.availableMemMb - s.M - pred.memMb >= reserveMb));
      if (firstRouteBudgetOk && (pred.cpuPercent > policy.cpu.targetPercent - T || B >= policy.cpu.targetPercent || !bandOk)) {
        checks.cpuBudgetOk = true; checks.groupBudgetOk = true; checks.bandOk = true;
        return { ok: true, reason: 'first-route-probe-under-hardcap', code: null, predictedCpu: pred.cpuPercent, predictedMemMb: pred.memMb, predictedSeconds: pred.seconds, firstProbe: true, source: pred.source, checks };
      }
    }

    checks.bandOk = bandOk;
    checks.stabilityOk = true;
    if (!checks.cpuBudgetOk) return fail('cpu-target-budget');
    if (!checks.groupBudgetOk) return fail('group-budget');
    if (!bandOk) return fail(bandReason ?? 'band-reject');
    return { ok: true, reason: 'admitted', code: null, predictedCpu: pred.cpuPercent, predictedMemMb: pred.memMb, predictedSeconds: pred.seconds, firstProbe: false, source: pred.source, checks };
  }

  function evaluateSafetyBands(nowMs) {
    const w = computeWindows(nowMs);
    const last = samples[samples.length - 1];
    const B = w.avg10 !== null && w.avg3 !== null ? Math.max(w.avg10, w.avg3) : (w.avg10 ?? w.avg3 ?? 0);
    const lastCpu = last?.cpuPercent ?? B;
    const freeNow = last?.availableMemMb ?? freeMbFn();
    const reserveMb = memoryReserveMb(totalMemMb, policy);

    if (protectingMemoryOrEmergency) {
      if (B < policy.cpu.bandHoldPercent && (policy.memory?.enforced === false || freeNow - computeUMAvailableMem(nowMs, freeNow).M >= reserveMb)) {
        protectingMemoryOrEmergency = false;
        alerts.push({ at: nowMs, type: 'protect-cleared', B });
      } else {
        target = 1;
        cooldown.until = Math.max(cooldown.until, nowMs + policy.concurrency.cooldownAfterWarnMs);
        cooldown.baselineTarget = 1;
        return;
      }
    }

    if (policy.memory?.enforced !== false && (freeNow - computeUMAvailableMem(nowMs, freeNow).M < reserveMb)) {
      target = policy.concurrency.memoryDropTarget;
      protectingMemoryOrEmergency = true;
      cooldown.baselineTarget = 1;
      cooldown.until = Math.max(cooldown.until, nowMs + policy.concurrency.cooldownAfterWarnMs);
      lastWarnAt = nowMs;
      alerts.push({ at: nowMs, type: 'memory-below-reserve', B, target });
      return;
    }
    if (B >= policy.cpu.emergencyPercent || lastCpu >= policy.cpu.emergencyPercent) {
      target = policy.concurrency.memoryDropTarget;
      protectingMemoryOrEmergency = true;
      cooldown.baselineTarget = 1;
      cooldown.until = Math.max(cooldown.until, nowMs + policy.concurrency.cooldownAfterWarnMs);
      lastWarnAt = nowMs;
      alerts.push({ at: nowMs, type: B >= policy.cpu.emergencyPercent || lastCpu >= policy.cpu.emergencyPercent ? 'emergency-cpu' : 'memory-below-reserve', B, target });
      return;
    }

    if (B >= policy.cpu.warnPercent || lastCpu >= policy.cpu.warnPercent) {
      const before = target;
      if (lastTargetDecreaseAt === null || nowMs - lastTargetDecreaseAt >= policy.concurrency.adjustIntervalMs) {
        target = Math.max(1, target - 1);
        lastTargetDecreaseAt = nowMs;
        lastTargetChangeAt = nowMs;
      }
      // 冷却基线不允许膨胀：记录本轮冷却开始前的较高目标，冷却期绝不扩到它之上
      cooldown.baselineTarget = Math.max(cooldown.baselineTarget > 1 && nowMs < cooldown.until ? Math.min(cooldown.baselineTarget, before) : before, target);
      cooldown.until = Math.max(cooldown.until, nowMs + policy.concurrency.cooldownAfterWarnMs);
      lastWarnAt = nowMs;
      alerts.push({ at: nowMs, type: 'warn-cpu-throttle', B, before, target, cooldownUntil: cooldown.until });
      return;
    }

    // 正常区间目标路数爬升（+1 per 15s、至少 10 个有效秒、吞吐反馈允许）
    const canGrowByWindow = target === 1 || B < policy.concurrency.bandMidPercent;
    const sinceLastChange = lastTargetChangeAt === null ? 0 : nowMs - lastTargetChangeAt;
    if (!serialOnly && !protectingMemoryOrEmergency && nowMs >= cooldown.until && target < maxTarget && canGrowByWindow
        && samples.length >= policy.cpu.minExpandValidSeconds && sinceLastChange >= policy.concurrency.adjustIntervalMs) {
      const evalResult = throughput.evaluate(nowMs);
      if (!evalResult.determined || evalResult.bestTier >= target) {
        target += 1;
        lastTargetIncreaseAt = nowMs;
        lastTargetChangeAt = nowMs;
        alerts.push({ at: nowMs, type: 'target-increase', target, B });
      }
    }

    // 吞吐退化回退（已确定的窗口对比）
    const evalResult = throughput.evaluate(nowMs);
    if (evalResult.determined && evalResult.recommendedTier !== null && evalResult.bestTier < target) {
      const from = target;
      target = Math.max(1, evalResult.bestTier);
      lastTargetChangeAt = nowMs;
      alerts.push({ at: nowMs, type: 'throughput-fallback', from, to: target });
    }
  }

  function sampleNow() {
    const nowMs = clockNow();
    const freeNow = freeMbFn();
    let machineCpuPercent = null;
    try {
      const current = sampleCpu(readCpus, () => nowMs);
      if (lastCpusSnapshot && current.total - lastCpusSnapshot.total > 0) {
        machineCpuPercent = 100 * ((current.total - lastCpusSnapshot.total) - (current.idle - lastCpusSnapshot.idle)) / (current.total - lastCpusSnapshot.total);
      }
      lastCpusSnapshot = current;
    } catch { /* 下面统一按无效样本处理 */ }
    let groupCpuPercent = null;
    if (groupCpuMs) {
      try {
        const g = groupCpuMs();
        if (lastGroupCpuMsValue !== null && lastWallForGroup !== null && nowMs > lastWallForGroup && g >= lastGroupCpuMsValue) {
          groupCpuPercent = 100 * ((g - lastGroupCpuMsValue) / 1000) / (((nowMs - lastWallForGroup) / 1000) * logicalCpus);
        }
        lastGroupCpuMsValue = g;
        lastWallForGroup = nowMs;
      } catch { groupCpuPercent = null; }
    }
    if (machineCpuPercent !== null) {
      return feedSample({ at: nowMs, machineCpuPercent, groupCpuPercent, availableMemMb: freeNow });
    }
    invalidCount += 1;
    return null;
  }
  let lastWallForGroup = null;

  function feedSample(input = {}) {
    const obj = typeof input === 'number' ? { machineCpuPercent: input } : (input ?? {});
    const at = Number.isFinite(obj.at) ? obj.at : (manualSamples ? manualClockMs + sampleIntervalMs : nowFn());
    if (manualSamples) manualClockMs = Math.max(manualClockMs, at);
    const nowMs = clockNow();
    const cpu = obj.machineCpuPercent ?? obj.cpuPercent;
    if (!Number.isFinite(cpu) || cpu < 0 || cpu > 100 * Math.max(1, logicalCpus * 2) || !Number.isFinite(at)) {
      invalidCount += 1;
      if (invalidCount >= policy.cpu.invalidSamplesToMin) throttledByInvalid = true;
      return { accepted: false, reason: 'invalid-sample' };
    }
    invalidCount = 0;
    throttledByInvalid = false;
    if (lastTargetChangeAt === null) lastTargetChangeAt = at;
    samples.push({
      at,
      cpuPercent: Math.min(100, cpu),
      groupCpuPercent: Number.isFinite(obj.groupCpuPercent) ? Math.max(0, Math.min(100, obj.groupCpuPercent)) : null,
      availableMemMb: Number.isFinite(obj.availableMemMb) ? obj.availableMemMb : (manualSamples ? (samples[samples.length - 1]?.availableMemMb ?? totalMemMb - reserveMbGuess()) : freeMbFn()),
    });
    if (samples.length > 120) samples.shift();
    lastValidSampleAt = at;
    evaluateSafetyBands(nowMs);
    return { accepted: true, snapshot: snapshot() };
  }

  function reserveMbGuess() {
    return memoryReserveMb(totalMemMb, policy);
  }

  function canAdmit(candidate = {}) {
    const nowMs = clockNow();
    const freeNow = manualSamples ? (samples[samples.length - 1]?.availableMemMb ?? null) : freeMbFn();
    return buildDecision(candidate, nowMs, freeNow);
  }

  function tryAcquire(candidate = {}) {
    if (!manualSamples && options.sampleOnDemand !== false) {
      // 若距上次样本 ≥1s 则补采一条；首次调用也补一条（但冷机首探仍需 3 秒样本，由 rules 决定）
      const lastAt = samples[samples.length - 1]?.at ?? 0;
      if (clockNow() - lastAt >= sampleIntervalMs) sampleNow();
    }
    lastCandidateContext = { category: candidate.category ?? 'other', unitSignature: candidate.unitSignature ?? candidate.category ?? 'other', candidate };
    const decision = buildDecision(candidate, clockNow(), manualSamples ? (samples[samples.length - 1]?.availableMemMb ?? null) : freeMbFn());
    if (!decision.ok) {
      lastRejection = { at: clockNow(), reason: decision.reason, code: decision.code, unitId: candidate.unitId ?? null };
      return null;
    }
    const id = `res-${++reservationSeq}`;
    const reservation = {
      id, unitId: candidate.unitId ?? null,
      candidate: { ...candidate },
      category: candidate.category ?? 'other',
      unitSignature: candidate.unitSignature ?? candidate.category ?? 'other',
      predictedCpu: decision.predictedCpu, predictedMemMb: decision.predictedMemMb, predictedMemDeltaMb: decision.predictedMemMb, predictedSeconds: decision.predictedSeconds,
      cpuPercent: decision.predictedCpu, memMb: decision.predictedMemMb,
      tier: target, state: 'reserved', acquiredAt: clockNow(), startedAt: null,
      measuredCpu: null, measuredResidentDeltaMb: null, initialFreeMemMb: samples[samples.length - 1]?.availableMemMb ?? freeMbFn(),
      stableSinceMs: null,
    };
    reservations.set(id, reservation);
    return reservation;
  }

  function markRunning(reservationId, info = {}) {
    const r = reservations.get(reservationId);
    if (!r) return false;
    r.state = 'running';
    r.startedAt = clockNow();
    if (Number.isFinite(info.pid)) r.pid = info.pid;
    if (Number.isFinite(info.cpuPercent)) r.measuredCpu = info.cpuPercent;
    return true;
  }

  function noteSample(reservationId, { cpuPercent, memMb, residentDeltaMb } = {}) {
    const r = reservations.get(reservationId);
    if (!r) return false;
    if (Number.isFinite(cpuPercent)) r.measuredCpu = cpuPercent;
    if (Number.isFinite(residentDeltaMb)) r.measuredResidentDeltaMb = residentDeltaMb;
    else if (Number.isFinite(memMb)) r.measuredResidentDeltaMb = memMb;
    return true;
  }

  function release(reservationId, outcome = {}) {
    const r = reservations.get(reservationId);
    if (!r) return false;
    reservations.delete(reservationId);
    const nowMs = clockNow();
    const wallMs = Number.isFinite(outcome.durationMs) ? outcome.durationMs : Number.isFinite(outcome.wallMs) ? outcome.wallMs : (nowMs - (r.startedAt ?? r.acquiredAt));
    const standardSeconds = Number.isFinite(outcome.standardSeconds) && outcome.standardSeconds > 0 ? outcome.standardSeconds : (r.predictedSeconds ?? policy.throughput.defaultStandardSeconds);

    if (outcome.concurrencyIssue === true) {
      const cat = r.category;
      if (!disabledExpansionCategories.has(cat)) disabledExpansionCategories.add(cat);
      throughput.markConcurrencyFailure(r.tier, nowMs);
      setSerialOnly(true, `concurrency-issue:${r.unitId ?? reservationId}`);
    }

    // 是否可作为无竞争学习样本（外部 resource-history 还会再做一次严格判定）
    const clean = outcome.learnable !== false && !outcome.reused && !outcome.cancelled && !outcome.retry && !outcome.diagnostic
      && !outcome.timeout && !outcome.sampleMissing && !serialOnly && outcome.overlapped !== true && !(outcome.throttledFraction >= policy.learning.throttleBusyFraction);

    const cpuPercentFromCore = Number.isFinite(outcome.cpuCoreSeconds) && wallMs > 0
      ? (100 * outcome.cpuCoreSeconds) / ((wallMs / 1000) * logicalCpus)
      : (Number.isFinite(outcome.avgCpuPercent) ? outcome.avgCpuPercent : null);

    if (clean && wallMs > 0 && (cpuPercentFromCore !== null || outcome.memMb !== undefined)) {
      const cat = r.category;
      const sig = r.unitSignature;
      const key = `${machineId}|${cat}|${sig}|${r.tier}`;
      if (!memModels.keys.has(key)) memModels.keys.set(key, { samples: [], durationEma: null, cpuEma: null, memEma: null });
      if (!memModels.categories.has(`${machineId}|${cat}`)) memModels.categories.set(`${machineId}|${cat}`, { samples: [], durationEma: null, cpuEma: null, memEma: null });
      const point = { at: nowMs, durationMs: wallMs, cpuPercent: cpuPercentFromCore, memMb: Number.isFinite(outcome.residentMemDeltaMb) ? outcome.residentMemDeltaMb : (Number.isFinite(outcome.memPeakMb) ? outcome.memPeakMb : null) };
      learnInMemory(memModels.keys.get(key), point);
      learnInMemory(memModels.categories.get(`${machineId}|${cat}`), point);
    }

    if (recorder) {
      try {
        recorder({
          executedRunId: outcome.executedRunId ?? null, runId: outcome.runId ?? null, unitId: r.unitId, attempt: outcome.attempt ?? 1,
          machineId, logicalCpus, totalMemMb, category: r.category, unitSignature: r.unitSignature, concurrencyTier: r.tier,
          durationMs: wallMs, wallMs, cpuCoreSeconds: outcome.cpuCoreSeconds ?? null, cpuUserMs: outcome.cpuUserMs, cpuKernelMs: outcome.cpuKernelMs,
          peakCommittedBytes: outcome.peakCommittedBytes, residentMemDeltaMb: outcome.residentMemDeltaMb, memPeakMb: outcome.memPeakMb,
          cpuSamples1s: outcome.cpuSamples1s, throttledSeconds: outcome.throttledSeconds, validSeconds: outcome.validSeconds,
          overlapped: outcome.overlapped === true, reused: outcome.reused === true, cancelled: outcome.cancelled === true, retry: outcome.retry === true,
          diagnostic: outcome.diagnostic === true, timeout: outcome.timeout === true, sampleMissing: outcome.sampleMissing === true || (outcome.cpuCoreSeconds == null && outcome.cpuUserMs == null),
          hardwareChanged: outcome.hardwareChanged === true, inputChanged: outcome.inputChanged === true,
          result: outcome.result ?? (outcome.code === 0 ? 'passed' : 'failed'), code: outcome.code, status: outcome.status,
          standardSeconds,
        });
      } catch { /* 记录失败不影响槽位释放 */ }
    }

    if (r.candidate.exclusive !== true && !disabledExpansionCategories.has(r.category)) {
      throughput.recordCompletion({
        unitId: r.unitId ?? reservationId, tier: r.tier, nowMs, durationMs: wallMs, standardSeconds,
        externalCpuPercent: Number.isFinite(outcome.externalCpuPercent) ? outcome.externalCpuPercent : null,
        retry: outcome.retry === true || outcome.attempt > 1, exclusivePerformance: false, serialOnly: serialOnly,
      });
    }
    // 释放槽位后立即评估一次目标调整（增加仍受 15s 间隔约束）
    evaluateSafetyBands(nowMs);
    return true;
  }

  function setSerialOnly(flag = true, reason = 'manual') {
    const prevTier = target;
    serialOnly = !!flag;
    serialReason = serialOnly ? reason : null;
    if (serialOnly) {
      target = 1;
      throughput.markConcurrencyFailure(Math.max(2, prevTier), clockNow());
    }
  }

  function markConcurrencyRegression(category = null) {
    if (category) disabledExpansionCategories.add(category);
    throughput.markConcurrencyFailure(target, clockNow());
  }

  function tick() {
    const nowMs = clockNow();
    if (!manualSamples) sampleNow();
    else evaluateSafetyBands(nowMs);
    const snap = snapshot();
    const lastExternal = samples.length ? samples[samples.length - 1].cpuPercent : null;
    throughput.tick({
      nowMs, currentTier: target, pendingWorkAvailable: options.pendingWorkAvailable ? !!options.pendingWorkAvailable() : true,
      externalCpuPercent: lastExternal, serialOnly,
    });
    // 工具批内文件数 1..4 吞吐试探
    const ev = throughput.evaluate(nowMs);
    if (B_or_zero(snap) < policy.concurrency.bandLowPercent && ev.determined && ev.bestTier >= target && target >= 2) {
      toolFiles.value = Math.min(policy.concurrency.maxToolFilesPerBatch, toolFiles.value + 1);
    } else if (snap.B >= policy.concurrency.bandMidPercent || serialOnly) {
      toolFiles.value = policy.concurrency.initialToolFilesPerBatch;
    }
    return snapshot();
  }

  function B_or_zero(snap) { return Number.isFinite(snap.B) ? snap.B : 0; }

  function chooseToolFilesPerBatch() {
    if (serialOnly) return 1;
    return Math.max(1, Math.min(policy.concurrency.maxToolFilesPerBatch, toolFiles.value));
  }

  return {
    policy, machineId,
    start({ periodMs = policy.cpu.samplePeriodMs } = {}) {
      if (timers.interval) return;
      timers.interval = setInterval(() => { try { tick(); } catch { /* keep loop alive */ } }, periodMs);
      timers.interval.unref?.();
    },
    stop() { if (timers.interval) clearInterval(timers.interval); timers.interval = null; },
    snapshot, feedSample, sampleNow, tick, canAdmit, tryAcquire, markRunning, noteSample, release,
    setSerialOnly, markConcurrencyRegression, chooseToolFilesPerBatch,
    get target() { return target; },
    get maxTarget() { return maxTarget; },
    get serialOnly() { return serialOnly; },
    get reservations() { return activeReservationsList().map((r) => ({ ...r })); },
  };
}
