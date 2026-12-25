/**
 * 71 号 T-04：按机器硬件 × 任务类别 × 单元签名 × 并发档学习的资源历史（§3.2 样本契约、§4.1 归属与计量、A-05 / A-06）。
 *
 * 计量口径（§4.1）：
 * - 核秒 = (cpuUserMs + cpuKernelMs) / 1000；整机 CPU% = 100 × 核秒 / (墙钟秒 × 逻辑核数)。
 * - 分位统一为升序第 ceil(p × n) 项（1-based）；峰值取最大 1 秒区间平均；<1s 只报整段均值并标 shortSample。
 * - 父子 Job 指标严禁相加：调用方只把叶子/子 Job 指标传给 sumLeafCoreSeconds。
 * - cpuRatePercent 是组限额，不是实耗，只存档不参与学习或排行。
 * - 数据缺失一律 null，禁止填 0；无可靠 PID+启动时刻归属时 processBreakdown 各分项为 null。
 *
 * 隐私与安全：只持久化脱敏后的数值、类别、ID 与脱敏单元签名；绝不写完整命令行、token、环境变量全集或用户目录绝对路径。
 * 落盘统一走 tools/agent/state.mjs 的 transaction + writeJson 原子写。
 */
import { readFile, rename } from 'node:fs/promises';
import { readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { transaction, writeJson } from '../agent/state.mjs';
import {
  DEFAULT_SCHEDULER_POLICY,
  SchedulerPolicyError,
  SCHEDULER_ERRORS,
  TASK_CATEGORIES,
  canonicalJson,
  hardwareKeyOf,
  schedulerDir,
  sha256Hex,
} from './scheduler-policy.mjs';

const DAY_MS = 86_400_000;
const MB_BYTES = 1_048_576;
const MAX_EXCLUDED_LOG = 50;
const MAX_QUARANTINE_HISTORY = 50;

/** 浏览器类任务（无样本内存预留用 browserReserveMb=2048，其余用 otherReserveMb=1024，§4.1/§5.1）。 */
export const BROWSER_CATEGORIES = Object.freeze(['dynamic-frame', 'e2e', 'exclusive-performance']);
const BROWSER_SET = new Set(BROWSER_CATEGORIES);

const isNonNegativeFinite = (v) => Number.isFinite(v) && v >= 0;
const isPositiveFinite = (v) => Number.isFinite(v) && v > 0;
const finiteOrNull = (v) => (Number.isFinite(v) ? v : null);
const nonNegativeOrNull = (v) => (isNonNegativeFinite(v) ? v : null);

/**
 * 升序第 ceil(p × n) 项（1-based，最近秩分位，不做线性插值）。
 * - values 为空数组或不可迭代数组 -> null。
 * - p 非有限数 -> null；有限 p 夹到有效范围（p <= 0 取最小项，p >= 1 取最大项）。
 * 不修改入参数组。
 */
export function quantileSorted(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  if (!Number.isFinite(p)) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const rank = Math.max(1, Math.min(n, Math.ceil(p * n)));
  return sorted[rank - 1];
}

/** 核秒 = (cpuUserMs + cpuKernelMs) / 1000；非有限或负数抛 SchedulerPolicyError('INVALID_SAMPLE')。cpuKernelMs 省略时按 0。 */
export function coreSecondsOf({ cpuUserMs, cpuKernelMs = 0 } = {}) {
  if (!isNonNegativeFinite(cpuUserMs) || !isNonNegativeFinite(cpuKernelMs)) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.INVALID_SAMPLE, `cpuUserMs/cpuKernelMs must be finite >= 0, got ${JSON.stringify({ cpuUserMs, cpuKernelMs })}`);
  }
  return (cpuUserMs + cpuKernelMs) / 1000;
}

/**
 * 叶子/子 Job 核秒求和辅助：metricsList 内每一项必须是互不重叠的叶子（子 Job）指标！
 * 严禁把父 Job 与它的子 Job 同时放进这个数组（父子不能相加，§4.1）。
 */
export function sumLeafCoreSeconds(metricsList = []) {
  if (!Array.isArray(metricsList)) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.INVALID_SAMPLE, 'sumLeafCoreSeconds expects an array of leaf metrics');
  }
  let total = 0;
  for (const metrics of metricsList) {
    if (metrics === null || metrics === undefined) continue;
    total += coreSecondsOf(metrics);
  }
  return total;
}

/** 单元平均整机 CPU% = 100 × coreSeconds / (wallSeconds × logicalCpus)。非法输入抛 INVALID_SAMPLE。 */
export function avgCpuPercent({ coreSeconds, wallSeconds, logicalCpus }) {
  if (!isNonNegativeFinite(coreSeconds) || !isPositiveFinite(wallSeconds) || !isPositiveFinite(logicalCpus)) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.INVALID_SAMPLE, `invalid cpu average inputs: ${JSON.stringify({ coreSeconds, wallSeconds, logicalCpus })}`);
  }
  return (100 * coreSeconds) / (wallSeconds * logicalCpus);
}

/**
 * 区间 CPU 分布。intervalCpuCoreSeconds 是每段消耗的核秒数（默认每段 intervalMs=1000ms）。
 * wholeRun（可选）：{ coreSeconds, wallMs } 或 { coreSeconds, wallSeconds }，仅在没有区间或总时长 <1000ms 时用于整段均值回落。
 * - 每段整机百分点 = 100 × coreSeconds / ((intervalMs/1000) × logicalCpus)。
 * - 数组为空或区间总时长 <1000ms：shortSample=true、estimatedFromWholeRun=true，mean/peak/p90/p95/p99 全部回落为整段均值
 *   （若整段核秒/时长也未知，则保持 null，不填 0）。
 */
export function cpuDistributionFromIntervals(intervalCpuCoreSeconds = [], intervalMs = 1000, logicalCpus = 1, wholeRun = null) {
  const intervals = (Array.isArray(intervalCpuCoreSeconds) ? intervalCpuCoreSeconds : []).filter(isNonNegativeFinite);
  const stepMs = isPositiveFinite(intervalMs) ? intervalMs : 1000;
  const cpus = isPositiveFinite(logicalCpus) ? logicalCpus : 1;

  const wholeMean = () => {
    if (wholeRun && typeof wholeRun === 'object') {
      const coreSeconds = nonNegativeOrNull(wholeRun.coreSeconds);
      const wallMs = isPositiveFinite(wholeRun.wallMs) ? wholeRun.wallMs : (isPositiveFinite(wholeRun.wallSeconds) ? wholeRun.wallSeconds * 1000 : null);
      if (coreSeconds !== null && wallMs !== null && isPositiveFinite(logicalCpus)) {
        return avgCpuPercent({ coreSeconds, wallSeconds: wallMs / 1000, logicalCpus: cpus });
      }
    }
    if (intervals.length) {
      const totalCore = intervals.reduce((a, b) => a + b, 0);
      const totalSeconds = (intervals.length * stepMs) / 1000;
      return avgCpuPercent({ coreSeconds: totalCore, wallSeconds: totalSeconds, logicalCpus: cpus });
    }
    return null;
  };

  const totalMs = intervals.length * stepMs;
  if (!intervals.length || totalMs < 1000) {
    const mean = wholeMean();
    return {
      count: intervals.length,
      meanPercent: mean,
      peakPercent: mean,
      p90Percent: mean,
      p95Percent: mean,
      p99Percent: mean,
      shortSample: true,
      estimatedFromWholeRun: true,
    };
  }
  const percents = intervals.map((c) => (100 * c) / ((stepMs / 1000) * cpus));
  const mean = percents.reduce((a, b) => a + b, 0) / percents.length;
  return {
    count: percents.length,
    meanPercent: mean,
    peakPercent: Math.max(...percents),
    p90Percent: quantileSorted(percents, 0.9),
    p95Percent: quantileSorted(percents, 0.95),
    p99Percent: quantileSorted(percents, 0.99),
    shortSample: false,
    estimatedFromWholeRun: false,
  };
}

/** 进程名分类：chrome/chromium/msedge/headless_shell -> chrome；node -> node；未知/空/unknown/unattributed -> unattributed；其余非空 -> other。 */
export function classifyProcessName(name) {
  if (typeof name !== 'string') return 'unattributed';
  const trimmed = name.trim().toLowerCase();
  if (!trimmed || trimmed === 'unknown' || trimmed === 'unattributed' || trimmed === '?') return 'unattributed';
  const base = trimmed.split(/[\\/]/).pop();
  if (/chrome|chromium|msedge|headless_shell/.test(base)) return 'chrome';
  if (/node/.test(base)) return 'node';
  return 'other';
}

/**
 * 进程组核秒构成（buckets: { chromeCoreSeconds, nodeCoreSeconds, otherCoreSeconds, unattributedCoreSeconds } 或 null）。
 * 缺失分项保持 null（绝不填 0）；仅当四项全非 null 之外的非 null 分项存在且 totalCoreSeconds > 0 时给 coveragePercent。
 */
export function processBreakdownOf(buckets = null, totalCoreSeconds = null) {
  const source = buckets && typeof buckets === 'object' ? buckets : null;
  const chrome = source ? nonNegativeOrNull(source.chromeCoreSeconds ?? source.chrome) : null;
  const node = source ? nonNegativeOrNull(source.nodeCoreSeconds ?? source.node) : null;
  const other = source ? nonNegativeOrNull(source.otherCoreSeconds ?? source.other) : null;
  const unattributed = source ? nonNegativeOrNull(source.unattributedCoreSeconds ?? source.unattributed) : null;
  const values = [chrome, node, other, unattributed];
  const hasAny = values.some((v) => v !== null);
  const coveragePercent = hasAny && isPositiveFinite(totalCoreSeconds)
    ? (100 * values.reduce((sum, v) => sum + (v ?? 0), 0)) / totalCoreSeconds
    : null;
  return { chrome, node, other, unattributed, coveragePercent };
}

function parseEpochMs(value) {
  if (Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 只保留相对路径或文件名，去掉盘符/绝对前缀/.. 段，防止用户目录隐私路径入库。 */
function safeRelativeFile(file) {
  if (typeof file !== 'string' || !file.trim()) return null;
  const normalized = file.trim().replace(/\\/g, '/').replace(/\0/g, '');
  if (/^[a-zA-Z]:\//.test(normalized) || normalized.startsWith('//')) {
    // 绝对路径只保留文件名部分，不落盘机器用户目录
    const base = normalized.split('/').pop();
    return base || null;
  }
  const parts = normalized.replace(/^\.\//, '').split('/').filter((part) => part && part !== '.' && part !== '..');
  if (!parts.length) return null;
  // 常见 home 目录形态（/home/xxx/...、/Users/xxx/...）只保留文件名
  if (/^(home|Users)\//.test(parts.join('/'))) return parts[parts.length - 1];
  return parts.join('/');
}

function safeSignatureText(text) {
  if (typeof text !== 'string' || !text) return 'other';
  const normalized = text.replace(/\\/g, '/');
  if (/[a-zA-Z]:\//.test(normalized) || normalized.startsWith('/') || /\/(?:Users|home)\//.test(normalized)) {
    return `sig:${sha256Hex(normalized).slice(0, 24)}`;
  }
  return normalized.replace(/\0/g, '').slice(0, 240);
}

/**
 * 把 runManaged / 宿主 / worker-policy 的原始记录规整成 §3.2「样本」记录（纯函数，不读时钟、不写盘）。
 * 时间戳：startedAtMs / finishedAtMs 为 epoch ms（可由 startedAt/finishedAt ISO 字符串或 ms 数字解析，缺失为 null，由 record() 用注入 now() 补 finishedAtMs）。
 */
export function buildUnitSample(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const logicalCpus = isPositiveFinite(source.logicalCpus) ? source.logicalCpus : null;

  let wallMs = null;
  if (isPositiveFinite(source.wallMs)) wallMs = source.wallMs;
  else if (isPositiveFinite(source.durationMs)) wallMs = source.durationMs;
  else {
    const startMs = parseEpochMs(source.startedAtMs ?? source.startedAt);
    const endMs = parseEpochMs(source.finishedAtMs ?? source.finishedAt);
    if (startMs !== null && endMs !== null && endMs > startMs) wallMs = endMs - startMs;
  }

  const hasUserMs = isNonNegativeFinite(source.cpuUserMs);
  const hasKernelMs = isNonNegativeFinite(source.cpuKernelMs);
  let coreSeconds = null;
  if (hasUserMs && (hasKernelMs || source.cpuKernelMs === undefined || source.cpuKernelMs === null)) {
    // user/kernel 以毫秒给出，之和除以 1000 得核秒；内核态未单列时按已观测用户态计
    coreSeconds = coreSecondsOf({ cpuUserMs: source.cpuUserMs, cpuKernelMs: hasKernelMs ? source.cpuKernelMs : 0 });
  } else if (isNonNegativeFinite(source.cpuCoreSeconds)) {
    coreSeconds = source.cpuCoreSeconds;
  } else if (isNonNegativeFinite(source.coreSeconds)) {
    coreSeconds = source.coreSeconds;
  }

  const startedAtMs = parseEpochMs(source.startedAtMs ?? source.startedAt);
  const finishedAtMs = parseEpochMs(source.finishedAtMs ?? source.finishedAt);

  const sampleMissing = source.sampleMissing === true
    || coreSeconds === null
    || wallMs === null
    || !(wallMs > 0)
    || logicalCpus === null;

  const cpuAvg = !sampleMissing ? avgCpuPercent({ coreSeconds, wallSeconds: wallMs / 1000, logicalCpus }) : null;

  const intervalMs = isPositiveFinite(source.intervalMs) ? source.intervalMs : 1000;
  let distribution;
  const coreIntervals = source.cpuCoreSecondsIntervals ?? source.intervalCpuCoreSeconds;
  if (Array.isArray(coreIntervals) && coreIntervals.length > 0) {
    distribution = cpuDistributionFromIntervals(coreIntervals, intervalMs, logicalCpus ?? 1, { coreSeconds, wallMs });
  } else if (Array.isArray(source.cpuSamples1s) && source.cpuSamples1s.length > 0 && wallMs !== null && wallMs >= 1000) {
    // cpuSamples1s 约定为「每 1 秒区间的整机平均 CPU%」数组（若给核秒请用 cpuCoreSecondsIntervals + intervalMs）
    const values = source.cpuSamples1s.filter(isNonNegativeFinite);
    distribution = values.length
      ? {
        count: values.length,
        meanPercent: cpuAvg ?? (values.reduce((a, b) => a + b, 0) / values.length),
        peakPercent: Math.max(...values),
        p90Percent: quantileSorted(values, 0.9),
        p95Percent: quantileSorted(values, 0.95),
        p99Percent: quantileSorted(values, 0.99),
        shortSample: false,
        estimatedFromWholeRun: false,
      }
      : cpuDistributionFromIntervals([], intervalMs, logicalCpus ?? 1, { coreSeconds, wallMs });
  } else if (Array.isArray(source.cpuSamples1s) && source.cpuSamples1s.length > 0 && wallMs !== null) {
    // 运行本身 <1s：仅报整段均值并标短样本
    distribution = cpuDistributionFromIntervals([], intervalMs, logicalCpus ?? 1, { coreSeconds, wallMs });
  } else {
    distribution = cpuDistributionFromIntervals([], intervalMs, logicalCpus ?? 1, { coreSeconds, wallMs });
  }

  const memoryPeakCommitMb = isNonNegativeFinite(source.peakCommittedBytes)
    ? source.peakCommittedBytes / MB_BYTES
    : nonNegativeOrNull(source.memoryPeakCommitMb);
  const residentMemDeltaMb = nonNegativeOrNull(source.residentMemDeltaMb);
  const memMb = residentMemDeltaMb !== null ? residentMemDeltaMb : memoryPeakCommitMb;
  const memBasis = residentMemDeltaMb !== null ? 'resident' : (memoryPeakCommitMb !== null ? 'commit' : null);

  // 进程归属：必须来自可靠的 PID + 启动时刻归属（调用方保证）；未提供 buckets / 归属进程列表时全 null
  let buckets = source.processBuckets ?? source.buckets ?? null;
  if (!buckets && Array.isArray(source.processes) && source.processes.length > 0) {
    const attributed = { chromeCoreSeconds: null, nodeCoreSeconds: null, otherCoreSeconds: null, unattributedCoreSeconds: null };
    for (const proc of source.processes) {
      if (!proc || typeof proc !== 'object') continue;
      const cs = isNonNegativeFinite(proc.coreSeconds) ? proc.coreSeconds
        : (isNonNegativeFinite(proc.cpuUserMs) ? (proc.cpuUserMs + (isNonNegativeFinite(proc.cpuKernelMs) ? proc.cpuKernelMs : 0)) / 1000 : null);
      if (cs === null) continue;
      const kind = classifyProcessName(proc.name ?? proc.processName ?? proc.imageName);
      if (kind === 'chrome') attributed.chromeCoreSeconds = (attributed.chromeCoreSeconds ?? 0) + cs;
      else if (kind === 'node') attributed.nodeCoreSeconds = (attributed.nodeCoreSeconds ?? 0) + cs;
      else if (kind === 'other') attributed.otherCoreSeconds = (attributed.otherCoreSeconds ?? 0) + cs;
      else attributed.unattributedCoreSeconds = (attributed.unattributedCoreSeconds ?? 0) + cs;
    }
    buckets = attributed;
  } else if (!buckets && source.processBreakdown && typeof source.processBreakdown === 'object') {
    buckets = source.processBreakdown;
  }
  const processBreakdown = processBreakdownOf(buckets, coreSeconds);

  const files = Array.isArray(source.files) ? source.files.map(safeRelativeFile).filter(Boolean).slice(0, 64) : null;
  const rawFileCount = Array.isArray(source.files) ? source.files.length : 0;
  const scenarioCount = Array.isArray(source.scenarios) ? source.scenarios.length : (Number.isInteger(source.scenarioCount) ? source.scenarioCount : 0);
  const mixedBatch = source.mixedBatch === true || rawFileCount > 1 || scenarioCount > 1 || source.crossScenario === true;
  const boundariesComplete = wallMs !== null && wallMs > 0 && source.timeBoundaryComplete !== false && source.caseBoundariesComplete !== false;
  const allowCaseBreakdown = source.singleCase === true && !mixedBatch && boundariesComplete;
  const caseBreakdown = allowCaseBreakdown
    ? (source.caseBreakdown ?? { coreSeconds, wallMs, avgCpuPercent: cpuAvg })
    : null;

  const throttledSeconds = isNonNegativeFinite(source.throttledSeconds)
    ? source.throttledSeconds
    : (isNonNegativeFinite(source.throttledMs) ? source.throttledMs / 1000 : 0);
  const validSeconds = isNonNegativeFinite(source.validSeconds) ? source.validSeconds : (wallMs !== null ? wallMs / 1000 : 0);
  const throttledFraction = validSeconds > 0 ? Math.max(0, throttledSeconds / validSeconds) : 0;

  const concurrencyTier = source.concurrencyTier !== undefined && source.concurrencyTier !== null
    ? source.concurrencyTier
    : (source.concurrency !== undefined && source.concurrency !== null ? source.concurrency : null);

  const category = TASK_CATEGORIES.includes(source.category) ? source.category : (typeof source.category === 'string' && source.category ? source.category : 'other');
  const machineId = typeof source.machineId === 'string' && source.machineId ? source.machineId : 'local';
  const hardwareKey = typeof source.hardwareKey === 'string' && source.hardwareKey
    ? source.hardwareKey
    : hardwareKeyOf({
      cpuModel: source.cpuModel, logicalCpus: logicalCpus ?? 0, totalMemMb: source.totalMemMb ?? 0,
      platform: source.platform, osRelease: source.osRelease, nodeMajor: source.nodeMajor, executorVersion: source.executorVersion,
    });

  const result = source.result ?? source.status ?? (source.code === 0 ? 'passed' : (typeof source.code === 'number' ? 'failed' : null));

  return {
    executedRunId: source.executedRunId ?? source.runId ?? null,
    runId: source.runId ?? source.executedRunId ?? null,
    unitId: source.unitId ?? null,
    attempt: Number.isInteger(source.attempt) && source.attempt >= 0 ? source.attempt : 1,
    machineId,
    hardwareKey,
    cpuModel: source.cpuModel ?? null,
    logicalCpus,
    totalMemMb: nonNegativeOrNull(source.totalMemMb),
    category,
    unitSignature: safeSignatureText(source.unitSignature ?? category),
    inputCategory: source.inputCategory ?? null,
    concurrencyTier,
    concurrency: finiteOrNull(source.concurrency),
    startedAtMs,
    finishedAtMs,
    startedAt: source.startedAt ?? (startedAtMs !== null ? new Date(startedAtMs).toISOString() : null),
    finishedAt: source.finishedAt ?? (finishedAtMs !== null ? new Date(finishedAtMs).toISOString() : null),
    wallMs,
    durationMs: wallMs,
    coreSeconds,
    cpuUserMs: nonNegativeOrNull(source.cpuUserMs),
    cpuKernelMs: nonNegativeOrNull(source.cpuKernelMs),
    avgCpuPercent: cpuAvg,
    peakCpuPercent: distribution.peakPercent,
    cpuP90: distribution.p90Percent,
    cpuP95: distribution.p95Percent,
    cpuP99: distribution.p99Percent,
    shortSample: distribution.shortSample,
    estimatedFromWholeRun: distribution.estimatedFromWholeRun,
    // cpuRatePercent 是 Job 组限额（百分比上限），仅留档，绝不参与实耗排行或成本模型学习
    cpuRatePercent: finiteOrNull(source.cpuRatePercent),
    memoryPeakCommitMb,
    residentMemDeltaMb,
    memPeakMb: nonNegativeOrNull(source.memPeakMb) ?? memoryPeakCommitMb,
    memMb,
    memBasis,
    processBreakdown,
    mixedBatch,
    caseBreakdown,
    files,
    throttledSeconds,
    throttledMs: throttledSeconds * 1000,
    throttledFraction,
    validSeconds,
    waitingLoad: source.waitingLoad === false ? false : (source.waitingLoad === true ? true : undefined),
    result,
    status: source.status ?? result,
    code: Number.isInteger(source.code) ? source.code : null,
    overlapped: Boolean(source.overlapped),
    overlapIntervals: Array.isArray(source.overlapIntervals) ? source.overlapIntervals.filter((v) => v && typeof v === 'object').slice(0, 64) : [],
    reused: Boolean(source.reused),
    cancelled: Boolean(source.cancelled) || result === 'cancelled',
    retry: Boolean(source.retry),
    diagnostic: Boolean(source.diagnostic),
    timeout: Boolean(source.timeout),
    sampleMissing,
    hardwareChanged: Boolean(source.hardwareChanged),
    inputChanged: Boolean(source.inputChanged),
    abnormalOverlap: Boolean(source.abnormalOverlap),
    exclusiveKey: source.exclusiveKey ?? null,
    standardSeconds: isPositiveFinite(source.standardSeconds) ? source.standardSeconds : null,
  };
}

/**
 * 无竞争成本模型准入判定（§4.1）：
 * 复用、取消、重试（含隔离重试由调用方标 retry=true）、诊断、超时、采样缺失、硬件变化、异常重叠、输入变化、强限流一律排除。
 * 注意：一般运行区间重叠（overlapped）只记录供 A-13 并发问题判定，不等于异常重叠；异常重叠由 abnormalOverlap=true 或 concurrencyTier 非正整数触发。
 * 强限流：throttledFraction >= throttleBusyFraction（10%）且存在等待负载（waitingLoad !== false，缺省视为有负载）。
 */
export function evaluateLearnability(sample, policy = DEFAULT_SCHEDULER_POLICY) {
  const s = sample && typeof sample === 'object' ? sample : {};
  const reasons = [];
  if (s.reused === true) reasons.push('reused');
  if (s.cancelled === true || s.result === 'cancelled' || s.status === 'cancelled') reasons.push('cancelled');
  if (s.retry === true) reasons.push('retry');
  if (s.diagnostic === true) reasons.push('diagnostic');
  if (s.timeout === true) reasons.push('timeout');

  const wall = Number.isFinite(s.wallMs) ? s.wallMs : s.durationMs;
  const coreSeconds = s.coreSeconds !== undefined ? s.coreSeconds : s.cpuCoreSeconds;
  if (s.sampleMissing === true || !isNonNegativeFinite(coreSeconds) || !isPositiveFinite(wall) || !isPositiveFinite(s.logicalCpus)) {
    reasons.push('sampleMissing');
  }
  if (s.hardwareChanged === true) reasons.push('hardwareChanged');
  if (s.abnormalOverlap === true || !(Number.isInteger(s.concurrencyTier) && s.concurrencyTier >= 1)) reasons.push('abnormalOverlap');
  if (s.inputChanged === true) reasons.push('inputChanged');

  const validSeconds = Number.isFinite(s.validSeconds) && s.validSeconds >= 0 ? s.validSeconds : (isPositiveFinite(wall) ? wall / 1000 : 0);
  const throttledSeconds = Number.isFinite(s.throttledSeconds) && s.throttledSeconds >= 0 ? s.throttledSeconds : 0;
  const throttledFraction = Number.isFinite(s.throttledFraction) && s.throttledFraction >= 0
    ? s.throttledFraction
    : (validSeconds > 0 ? throttledSeconds / validSeconds : 0);
  const threshold = policy.learning?.throttleBusyFraction ?? 0.1;
  const throttled = throttledFraction >= threshold && s.waitingLoad !== false;
  if (throttled) reasons.push('throttled');

  return { learnable: reasons.length === 0, reasons, throttled };
}

/** 学习键：硬件指纹 + 类别 + 单元签名 + 并发档的稳定 canonicalJson 编码。 */
export function keyOf({ hardwareKey = null, category = 'other', unitSignature = null, concurrencyTier = 1 } = {}) {
  return canonicalJson({
    category: category ?? 'other',
    concurrencyTier,
    hardwareKey: hardwareKey ?? null,
    unitSignature: unitSignature ?? category ?? 'other',
  });
}

function sortSamples(samples) {
  return [...samples].sort((a, b) => {
    const ta = Number.isFinite(a.finishedAtMs) ? a.finishedAtMs : 0;
    const tb = Number.isFinite(b.finishedAtMs) ? b.finishedAtMs : 0;
    if (ta !== tb) return ta - tb;
    return String(a.id ?? '').localeCompare(String(b.id ?? ''));
  });
}

function metricValueOf(sample, kind) {
  if (kind === 'cpuPercent' || kind === 'cpu') return sample.cpuPercent;
  if (kind === 'memMb' || kind === 'mem') return sample.memMb;
  if (kind === 'durationSeconds' || kind === 'duration' || kind === 'seconds') {
    if (Number.isFinite(sample.durationSeconds)) return sample.durationSeconds;
    if (Number.isFinite(sample.wallMs)) return sample.wallMs / 1000;
    if (Number.isFinite(sample.durationMs)) return sample.durationMs / 1000;
  }
  return null;
}

function foldEma(samples, kind, policy) {
  const alpha = policy.learning?.emaAlpha ?? 0.3;
  let ema = null;
  for (const sample of sortSamples(samples)) {
    const v = metricValueOf(sample, kind);
    if (!Number.isFinite(v)) continue;
    ema = ema === null ? v : alpha * v + (1 - alpha) * ema;
  }
  return ema;
}

/**
 * 模型保守值（§4.1）：有效值 >=3 条取 max(P90, EMA)；1–2 条取 P90 与 EMA 的较大值（2 条时 P90 即样本最大值，等价 max(最大值, EMA)）。
 * kind: 'cpuPercent' | 'memMb' | 'durationSeconds'。无该指标有效样本返回 null。
 */
export function conservativeOf(model, kind = 'cpuPercent', policy = DEFAULT_SCHEDULER_POLICY) {
  const samples = Array.isArray(model) ? model : (Array.isArray(model?.samples) ? model.samples : []);
  const ordered = sortSamples(samples);
  const vals = [];
  for (const sample of ordered) {
    const v = metricValueOf(sample, kind);
    if (Number.isFinite(v)) vals.push(v);
  }
  if (!vals.length) return null;
  const p90 = quantileSorted(vals, 0.9);
  const ema = foldEma(ordered, kind, policy);
  return Math.max(p90, ema ?? p90);
}

function recomputeModelStats(model, policy) {
  model.samples = sortSamples(model.samples).slice(-(policy.learning?.maxSamplesPerKey ?? 30));
  model.durationEma = foldEma(model.samples, 'durationSeconds', policy);
  model.cpuEma = foldEma(model.samples, 'cpuPercent', policy);
  model.memEma = foldEma(model.samples, 'memMb', policy);
  return model;
}

export function emptyResourceStore(policy = DEFAULT_SCHEDULER_POLICY) {
  return {
    schemaVersion: 1,
    policyVersion: policy.policyVersion,
    entries: {},
    categoryModels: {},
    seenIds: {},
    quarantinedKeys: {},
    penalties: {},
    audit: {
      excludedCounts: {},
      totalRecorded: 0,
      totalDuplicates: 0,
      quarantineTotal: 0,
      quarantineHistory: [],
    },
    lastExcluded: [],
  };
}

function makeCompactSample(sample, id, finishedAtMs, sourceKey = null) {
  const wallMs = sample.wallMs;
  return {
    id,
    key: sourceKey,
    executedRunId: sample.executedRunId ?? null,
    unitId: sample.unitId ?? null,
    attempt: sample.attempt ?? 1,
    machineId: sample.machineId ?? 'local',
    hardwareKey: sample.hardwareKey ?? null,
    category: sample.category ?? 'other',
    concurrencyTier: sample.concurrencyTier ?? null,
    finishedAtMs,
    wallMs,
    durationSeconds: wallMs / 1000,
    coreSeconds: sample.coreSeconds,
    cpuPercent: sample.avgCpuPercent,
    peakCpuPercent: sample.peakCpuPercent,
    memMb: sample.memMb ?? null,
    memBasis: sample.memBasis ?? null,
    residentMemDeltaMb: sample.residentMemDeltaMb ?? null,
    memoryPeakCommitMb: sample.memoryPeakCommitMb ?? null,
    throttledFraction: sample.throttledFraction ?? 0,
  };
}

function sanitizeStoredSample(rawSample, fallbackKey = null) {
  if (!rawSample || typeof rawSample !== 'object' || Array.isArray(rawSample)) return null;
  const wallMs = isPositiveFinite(rawSample.wallMs) ? rawSample.wallMs
    : (isPositiveFinite(rawSample.durationSeconds) ? rawSample.durationSeconds * 1000 : null);
  const coreSeconds = nonNegativeOrNull(rawSample.coreSeconds);
  if (wallMs === null || coreSeconds === null) return null;
  if (rawSample.finishedAtMs !== undefined && rawSample.finishedAtMs !== null && !Number.isFinite(rawSample.finishedAtMs)) return null;
  if (rawSample.cpuPercent !== undefined && rawSample.cpuPercent !== null && !isNonNegativeFinite(rawSample.cpuPercent)) return null;
  if (rawSample.memMb !== undefined && rawSample.memMb !== null && !isNonNegativeFinite(rawSample.memMb)) return null;

  const cpuPercent = isNonNegativeFinite(rawSample.cpuPercent) ? rawSample.cpuPercent : null;
  const finishedAtMs = Number.isFinite(rawSample.finishedAtMs) ? rawSample.finishedAtMs : 0;
  const id = typeof rawSample.id === 'string' && rawSample.id
    ? rawSample.id
    : sha256Hex(canonicalJson([finishedAtMs, wallMs, coreSeconds, cpuPercent, rawSample.unitId ?? null]));
  return {
    id,
    key: typeof rawSample.key === 'string' ? rawSample.key : fallbackKey,
    executedRunId: rawSample.executedRunId ?? null,
    unitId: rawSample.unitId ?? null,
    attempt: Number.isInteger(rawSample.attempt) && rawSample.attempt >= 0 ? rawSample.attempt : 1,
    machineId: typeof rawSample.machineId === 'string' && rawSample.machineId ? rawSample.machineId : 'local',
    hardwareKey: typeof rawSample.hardwareKey === 'string' ? rawSample.hardwareKey : null,
    category: typeof rawSample.category === 'string' && rawSample.category ? rawSample.category : null,
    concurrencyTier: Number.isInteger(rawSample.concurrencyTier) ? rawSample.concurrencyTier : null,
    finishedAtMs,
    wallMs,
    durationSeconds: wallMs / 1000,
    coreSeconds,
    cpuPercent,
    peakCpuPercent: nonNegativeOrNull(rawSample.peakCpuPercent),
    memMb: nonNegativeOrNull(rawSample.memMb),
    memBasis: rawSample.memBasis === 'resident' || rawSample.memBasis === 'commit' ? rawSample.memBasis : null,
    residentMemDeltaMb: nonNegativeOrNull(rawSample.residentMemDeltaMb),
    memoryPeakCommitMb: nonNegativeOrNull(rawSample.memoryPeakCommitMb),
    throttledFraction: nonNegativeOrNull(rawSample.throttledFraction) ?? 0,
  };
}

function dedupeCompactSamples(list) {
  const seen = new Set();
  const out = [];
  for (const item of sortSamples(list)) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/**
 * 库结构清洗与局部隔离（纯函数，不改入参；不写盘）：
 * - raw 为 undefined/null（尚无文件）-> 空库，coldStarted=false；
 * - 根结构损坏（非对象 / schemaVersion != 1 / entries 容器非对象）-> 整库空库冷启动，coldStarted=true；
 * - 单个 entries[key] 结构损坏（samples 非数组、含 null 或非数值指标、负时长/核秒）-> 仅该键移入 quarantinedKeys 并从 entries 剔除，
 *   其他键与健康 categoryModels 全部保留；categoryModels 会剔除来自隔离键的样本并并入健康键样本后重算 EMA。
 *
 * 返回 { store, quarantinedKeys, newlyQuarantined, coldStarted }：
 * - quarantinedKeys 为 store.quarantinedKeys（{ [key]: { reason, at } }）；
 * - newlyQuarantined 为本次清洗新隔离的 key 字符串数组；
 * - coldStarted 表示是否发生了整库冷启动（局部单键隔离不置 true，由 newlyQuarantined / store.quarantinedKeys 体现）。
 */
export function sanitizeResourceStore(raw, policy = DEFAULT_SCHEDULER_POLICY, nowMs = 0) {
  if (raw === undefined || raw === null) {
    const store = emptyResourceStore(policy);
    return { store, quarantinedKeys: store.quarantinedKeys, newlyQuarantined: [], coldStarted: false };
  }
  const rootBad = typeof raw !== 'object' || Array.isArray(raw) || raw.schemaVersion !== 1
    || (raw.entries !== undefined && (typeof raw.entries !== 'object' || raw.entries === null || Array.isArray(raw.entries)));
  if (rootBad) {
    const store = emptyResourceStore(policy);
    const priorQuarantine = raw && typeof raw === 'object' && raw.quarantinedKeys && typeof raw.quarantinedKeys === 'object'
      ? raw.quarantinedKeys : {};
    for (const [k, v] of Object.entries(priorQuarantine)) {
      store.quarantinedKeys[k] = { reason: String(v?.reason ?? 'quarantined'), at: Number.isFinite(v?.at) ? v.at : 0 };
    }
    return { store, quarantinedKeys: store.quarantinedKeys, newlyQuarantined: [], coldStarted: true };
  }

  const store = emptyResourceStore(policy);
  store.policyVersion = typeof raw.policyVersion === 'string' ? raw.policyVersion : policy.policyVersion;

  if (raw.seenIds && typeof raw.seenIds === 'object' && !Array.isArray(raw.seenIds)) {
    for (const [id, at] of Object.entries(raw.seenIds)) {
      if (Number.isFinite(at) && at > 0) store.seenIds[id] = at;
    }
  }
  if (raw.quarantinedKeys && typeof raw.quarantinedKeys === 'object' && !Array.isArray(raw.quarantinedKeys)) {
    for (const [k, v] of Object.entries(raw.quarantinedKeys)) {
      store.quarantinedKeys[k] = { reason: String(v?.reason ?? 'quarantined'), at: Number.isFinite(v?.at) ? v.at : 0 };
    }
  }

  const maxPerKey = policy.learning?.maxSamplesPerKey ?? 30;
  const newlyQuarantined = [];
  const badSourceKeys = new Set();
  const badSampleIds = new Set();

  const quarantine = (key, reason, sampleIds = []) => {
    if (!store.quarantinedKeys[key]) {
      store.quarantinedKeys[key] = { reason, at: nowMs };
      newlyQuarantined.push(key);
      store.audit.quarantineTotal += 1;
      store.audit.quarantineHistory.push({ key, reason, at: nowMs });
    }
    badSourceKeys.add(key);
    for (const id of sampleIds) badSampleIds.add(id);
  };

  for (const [key, entry] of Object.entries(raw.entries ?? {})) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !Array.isArray(entry.samples)) {
      quarantine(key, 'corrupt-entry-samples');
      continue;
    }
    const rawIds = entry.samples.map((s) => s?.id).filter((id) => typeof id === 'string');
    const cleaned = entry.samples.map((s) => sanitizeStoredSample(s, key));
    if (cleaned.some((s) => s === null)) {
      quarantine(key, 'corrupt-entry-sample-values', rawIds);
      continue;
    }
    const samples = dedupeCompactSamples(cleaned).slice(-maxPerKey);
    const hardwareKey = typeof entry.hardwareKey === 'string' ? entry.hardwareKey : (samples[0]?.hardwareKey ?? null);
    const category = typeof entry.category === 'string' ? entry.category : (samples[0]?.category ?? 'other');
    const unitSignature = typeof entry.unitSignature === 'string' ? entry.unitSignature : null;
    const concurrencyTier = Number.isInteger(entry.concurrencyTier) ? entry.concurrencyTier : null;
    const machineId = typeof entry.machineId === 'string' ? entry.machineId : (samples[0]?.machineId ?? 'local');
    const model = {
      key,
      machineId,
      hardwareKey,
      category,
      unitSignature: unitSignature ?? category,
      concurrencyTier: concurrencyTier ?? samples[0]?.concurrencyTier ?? 1,
      samples,
      durationEma: null,
      cpuEma: null,
      memEma: null,
      updatedAtMs: Number.isFinite(entry.updatedAtMs) ? entry.updatedAtMs : (samples[samples.length - 1]?.finishedAtMs ?? 0),
      countTotal: Number.isInteger(entry.countTotal) && entry.countTotal >= samples.length ? entry.countTotal : samples.length,
    };
    recomputeModelStats(model, policy);
    store.entries[key] = model;
  }

  // categoryModels：先收健康键的样本，再并入原有健康样本（剔除隔离键与其样本 ID），统一排序去重、截断并重算 EMA
  const categoryBuckets = new Map();
  const ensureCategory = (catKey) => {
    if (!categoryBuckets.has(catKey)) categoryBuckets.set(catKey, []);
    return categoryBuckets.get(catKey);
  };
  for (const model of Object.values(store.entries)) {
    if (store.quarantinedKeys[model.key]) continue;
    const catKey = `${model.machineId}|${model.category}`;
    const bucket = ensureCategory(catKey);
    for (const s of model.samples) bucket.push({ ...s, key: model.key });
  }
  if (raw.categoryModels && typeof raw.categoryModels === 'object' && !Array.isArray(raw.categoryModels)) {
    for (const [catKey, model] of Object.entries(raw.categoryModels)) {
      if (!model || typeof model !== 'object' || !Array.isArray(model.samples)) continue;
      const list = categoryBuckets.get(catKey) ?? ensureCategory(catKey);
      for (const s of model.samples) {
        const cleaned = sanitizeStoredSample(s, null);
        if (!cleaned) continue;
        list.push(cleaned);
      }
    }
  }
  for (const [catKey, list] of categoryBuckets) {
    const filtered = list.filter((s) => !badSampleIds.has(s.id) && !(s.key && badSourceKeys.has(s.key)) && !(s.key && store.quarantinedKeys[s.key]));
    const samples = dedupeCompactSamples(filtered).slice(-maxPerKey);
    if (!samples.length && !raw.categoryModels?.[catKey]) continue;
    const sep = catKey.indexOf('|');
    const machineId = sep > 0 ? catKey.slice(0, sep) : 'local';
    const category = sep > 0 ? catKey.slice(sep + 1) : catKey;
    const prior = raw.categoryModels?.[catKey];
    const cm = {
      machineId: typeof prior?.machineId === 'string' ? prior.machineId : machineId,
      category: typeof prior?.category === 'string' ? prior.category : category,
      samples,
      durationEma: null,
      cpuEma: null,
      memEma: null,
      updatedAtMs: Number.isFinite(prior?.updatedAtMs) ? Math.max(prior.updatedAtMs, samples[samples.length - 1]?.finishedAtMs ?? 0) : (samples[samples.length - 1]?.finishedAtMs ?? 0),
      countTotal: Number.isInteger(prior?.countTotal) && prior.countTotal >= samples.length ? prior.countTotal : samples.length,
    };
    recomputeModelStats(cm, policy);
    store.categoryModels[catKey] = cm;
  }

  if (raw.penalties && typeof raw.penalties === 'object' && !Array.isArray(raw.penalties)) {
    for (const [key, p] of Object.entries(raw.penalties)) {
      if (!p || typeof p !== 'object') continue;
      store.penalties[key] = {
        count: Number.isInteger(p.count) && p.count >= 0 ? p.count : 0,
        totalWallMs: isNonNegativeFinite(p.totalWallMs) ? p.totalWallMs : 0,
        totalThrottledMs: isNonNegativeFinite(p.totalThrottledMs) ? p.totalThrottledMs : 0,
        lastAt: Number.isFinite(p.lastAt) ? p.lastAt : 0,
      };
    }
  }

  if (raw.audit && typeof raw.audit === 'object') {
    if (raw.audit.excludedCounts && typeof raw.audit.excludedCounts === 'object') {
      for (const [reason, count] of Object.entries(raw.audit.excludedCounts)) {
        if (Number.isInteger(count) && count >= 0) store.audit.excludedCounts[reason] = count;
      }
    }
    for (const field of ['totalRecorded', 'totalDuplicates']) {
      if (Number.isInteger(raw.audit[field]) && raw.audit[field] >= 0) store.audit[field] = raw.audit[field];
    }
    if (Array.isArray(raw.audit.quarantineHistory)) {
      store.audit.quarantineHistory = [
        ...raw.audit.quarantineHistory.filter((x) => x && typeof x.key === 'string').map((x) => ({ key: x.key, reason: String(x.reason ?? 'quarantined'), at: Number.isFinite(x.at) ? x.at : 0 })),
        ...store.audit.quarantineHistory,
      ].slice(-MAX_QUARANTINE_HISTORY);
    }
  }
  if (Array.isArray(raw.lastExcluded)) {
    store.lastExcluded = raw.lastExcluded
      .filter((x) => x && typeof x === 'object' && Array.isArray(x.reasons))
      .slice(-MAX_EXCLUDED_LOG)
      .map((x) => ({ category: String(x.category ?? 'other'), reasons: x.reasons.map(String).slice(0, 12), at: Number.isFinite(x.at) ? x.at : 0, idPrefix: String(x.idPrefix ?? '') }));
  }

  // store.quarantinedKeys 只保留当前仍处于隔离态的键（已被新健康样本重建的键不再视为隔离）
  store.audit.quarantineHistory = store.audit.quarantineHistory.slice(-MAX_QUARANTINE_HISTORY);
  return { store, quarantinedKeys: store.quarantinedKeys, newlyQuarantined, coldStarted: false };
}

function dedupeIdFor(sample, fallbackAtMs) {
  if (sample.executedRunId !== null && sample.executedRunId !== undefined && sample.unitId !== null && sample.unitId !== undefined) {
    return sha256Hex(canonicalJson([sample.executedRunId, sample.unitId, sample.attempt]));
  }
  return sha256Hex(canonicalJson(['unkeyed', sample.executedRunId ?? null, sample.unitId ?? null, sample.attempt, sample.finishedAtMs ?? fallbackAtMs, sample.wallMs, sample.coreSeconds]));
}

function defaultProbeMemMb(category, policy) {
  return BROWSER_SET.has(category) ? policy.memory.browserReserveMb : policy.memory.otherReserveMb;
}

function filterRetainedSamples(samples, nowMs, policy) {
  const cutoff = nowMs - (policy.learning?.retentionDays ?? 30) * DAY_MS;
  return (Array.isArray(samples) ? samples : []).filter((s) => s && (s.finishedAtMs ?? 0) >= cutoff);
}

function filterByHardware(samples, hardwareKey) {
  if (!hardwareKey) return samples;
  return samples.filter((s) => (s.hardwareKey ?? null) === hardwareKey);
}

function makeModelView(samples, policy) {
  return { samples, durationEma: foldEma(samples, 'durationSeconds', policy) };
}

/**
 * 创建持久化资源历史库。dir 默认 join(schedulerDir(), 'resource-history')（machineRuntimeBase()/scheduler-v1/resource-history）。
 * 创建实例本身不读写磁盘；predict/summary 同步读内存镜像（首次或磁盘 mtime 变化时同步读盘刷新），record 在事务内读盘合并并 writeJson 原子落盘。
 *
 * predict 返回：{ known, source, samples, cpuPercent, memMb, seconds, categorySeconds, policyVersion }
 * - seconds 单位是「秒」（同键 durationEma，缺失用同类 durationEma，再缺用 fallbackSeconds）。
 * - source: 'key' | 'key+category' | 'category' | 'probe'。
 */
export function createResourceHistory({
  dir = join(schedulerDir(), 'resource-history'),
  policy = DEFAULT_SCHEDULER_POLICY,
  now = () => Date.now(),
  machineId = 'local',
} = {}) {
  const file = join(dir, 'resource-history.json');
  const retentionMs = (policy.learning?.retentionDays ?? 30) * DAY_MS;
  const maxSamples = policy.learning?.maxSamplesPerKey ?? 30;

  let memoryStore = null;
  let memoryMtimeMs = -1;
  let everColdStarted = false;

  async function readDiskRawForUpdate(nowMs) {
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return { raw: undefined, fileCorrupt: false };
      throw error;
    }
    try {
      return { raw: JSON.parse(text), fileCorrupt: false };
    } catch {
      const quarantinePath = join(dir, `resource-history.corrupt.${nowMs}.${Math.floor(Math.random() * 1e6)}.json`);
      try { await rename(file, quarantinePath); } catch { /* best-effort rename，后续 writeJson 原子覆盖 */ }
      return { raw: undefined, fileCorrupt: true };
    }
  }

  function loadMemorySync({ refresh = false } = {}) {
    if (memoryStore && !refresh) return memoryStore;
    let mtime = -1;
    let text = null;
    try {
      const st = statSync(file);
      mtime = st.mtimeMs;
      if (memoryStore && memoryMtimeMs === mtime) return memoryStore;
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        if (!memoryStore) {
          memoryStore = emptyResourceStore(policy);
          memoryMtimeMs = -1;
        }
        return memoryStore;
      }
      return memoryStore ?? emptyResourceStore(policy);
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      // 磁盘文件损坏：内存读路径冷启动空库并隔离损坏文件（best-effort rename，不创建目录）
      everColdStarted = true;
      try { renameSync(file, join(dir, `resource-history.corrupt.${now()}.json`)); } catch { /* best-effort */ }
      memoryStore = emptyResourceStore(policy);
      memoryMtimeMs = -1;
      return memoryStore;
    }
    const nowMs = now();
    const sanitized = sanitizeResourceStore(raw, policy, nowMs);
    if (sanitized.coldStarted) everColdStarted = true;
    memoryStore = sanitized.store;
    memoryMtimeMs = mtime;
    return memoryStore;
  }

  function pruneForRetention(store, nowMs) {
    const cutoff = nowMs - retentionMs;
    for (const id of Object.keys(store.seenIds)) {
      if (!(store.seenIds[id] >= cutoff)) delete store.seenIds[id];
    }
    for (const [key, entry] of Object.entries(store.entries)) {
      entry.samples = dedupeCompactSamples(entry.samples.filter((s) => Number.isFinite(s.finishedAtMs) && s.finishedAtMs >= cutoff)).slice(-maxSamples);
      if (!entry.samples.length) delete store.entries[key];
      else {
        recomputeModelStats(entry, policy);
        entry.updatedAtMs = Math.max(entry.updatedAtMs ?? 0, nowMs);
      }
    }
    for (const [catKey, model] of Object.entries(store.categoryModels)) {
      model.samples = dedupeCompactSamples(model.samples.filter((s) => Number.isFinite(s.finishedAtMs) && s.finishedAtMs >= cutoff)).slice(-maxSamples);
      if (!model.samples.length) delete store.categoryModels[catKey];
      else recomputeModelStats(model, policy);
    }
    for (const [key, penalty] of Object.entries(store.penalties)) {
      if (!Number.isFinite(penalty.lastAt) || penalty.lastAt < cutoff) delete store.penalties[key];
    }
    store.lastExcluded = store.lastExcluded.filter((x) => (x.at ?? 0) >= cutoff).slice(-MAX_EXCLUDED_LOG);
    store.audit.quarantineHistory = store.audit.quarantineHistory.filter((x) => (x.at ?? 0) >= cutoff).slice(-MAX_QUARANTINE_HISTORY);
  }

  async function record(rawSample) {
    const sample = buildUnitSample(rawSample);
    const evalResult = evaluateLearnability(sample, policy);

    return transaction(dir, 'resource-history', async () => {
      const nowMs = now();
      const { raw, fileCorrupt } = await readDiskRawForUpdate(nowMs);
      const sanitized = sanitizeResourceStore(raw, policy, nowMs);
      const store = sanitized.store;
      const coldStarted = fileCorrupt || sanitized.coldStarted;
      if (coldStarted) everColdStarted = true;
      const newlyQuarantined = sanitized.newlyQuarantined;

      pruneForRetention(store, nowMs);

      const finishedAtMs = Number.isFinite(sample.finishedAtMs) ? sample.finishedAtMs : nowMs;
      sample.finishedAtMs = finishedAtMs;
      const dedupeId = dedupeIdFor(sample, nowMs);
      const entryKey = keyOf({
        hardwareKey: sample.hardwareKey, category: sample.category, unitSignature: sample.unitSignature, concurrencyTier: sample.concurrencyTier,
      });

      // 去重：同 executedRunId + unitId + attempt 已处理过，直接返回，绝不重复入样、不改 countTotal 与 EMA
      if (Object.prototype.hasOwnProperty.call(store.seenIds, dedupeId)) {
        store.audit.totalDuplicates = (store.audit.totalDuplicates ?? 0) + 1;
        await writeJson(file, store);
        memoryStore = store;
        try { memoryMtimeMs = statSync(file).mtimeMs; } catch { memoryMtimeMs = nowMs; }
        return {
          recorded: false,
          reason: 'duplicate',
          reasons: ['duplicate'],
          duplicateCountIncremented: true,
          throttled: evalResult.throttled,
          key: entryKey,
          coldStarted,
          quarantinedKeys: newlyQuarantined,
        };
      }

      // 所有首次见到的样本（含被排除样本）都登记 seenId，防同一坏样本重放放大审计计数
      store.seenIds[dedupeId] = finishedAtMs;

      if (!evalResult.learnable) {
        for (const reason of evalResult.reasons) {
          store.audit.excludedCounts[reason] = (store.audit.excludedCounts[reason] ?? 0) + 1;
        }
        store.lastExcluded.push({
          category: sample.category,
          reasons: [...evalResult.reasons],
          at: finishedAtMs,
          idPrefix: dedupeId.slice(0, 12),
        });
        store.lastExcluded = store.lastExcluded.slice(-MAX_EXCLUDED_LOG);

        // 强限流 / 吞吐试验失败样本计入吞吐回退统计 penalties（不污染无竞争 EMA / P90）
        const throughputFailure = rawSample && typeof rawSample === 'object'
          && (rawSample.throughputTrial === true || rawSample.recordPenalty === true);
        if (evalResult.throttled || throughputFailure) {
          const pKey = `${sample.machineId}|${sample.category}|${sample.concurrencyTier ?? 'unknown'}`;
          const prev = store.penalties[pKey] ?? { count: 0, totalWallMs: 0, totalThrottledMs: 0, lastAt: 0 };
          store.penalties[pKey] = {
            count: prev.count + 1,
            totalWallMs: prev.totalWallMs + (sample.wallMs ?? 0),
            totalThrottledMs: prev.totalThrottledMs + (sample.throttledSeconds ?? 0) * 1000,
            lastAt: finishedAtMs,
          };
        }

        await writeJson(file, store);
        memoryStore = store;
        try { memoryMtimeMs = statSync(file).mtimeMs; } catch { memoryMtimeMs = nowMs; }
        return {
          recorded: false,
          reason: evalResult.reasons[0] ?? 'excluded',
          reasons: [...evalResult.reasons],
          throttled: evalResult.throttled,
          key: entryKey,
          coldStarted,
          quarantinedKeys: newlyQuarantined,
        };
      }

      // 可学习样本：更新本键模型（键级局部冷启动后由新健康样本重建，并解除该键隔离标记）
      const existing = store.entries[entryKey];
      if (store.quarantinedKeys[entryKey]) delete store.quarantinedKeys[entryKey];
      const compact = makeCompactSample(sample, dedupeId, finishedAtMs, entryKey);
      const entry = existing ?? {
        key: entryKey,
        machineId: sample.machineId,
        hardwareKey: sample.hardwareKey,
        category: sample.category,
        unitSignature: sample.unitSignature,
        concurrencyTier: sample.concurrencyTier,
        samples: [],
        durationEma: null,
        cpuEma: null,
        memEma: null,
        updatedAtMs: nowMs,
        countTotal: 0,
      };
      entry.samples.push(compact);
      entry.samples = dedupeCompactSamples(entry.samples).slice(-maxSamples);
      recomputeModelStats(entry, policy);
      entry.updatedAtMs = nowMs;
      entry.countTotal = (Number.isInteger(entry.countTotal) ? entry.countTotal : 0) + 1;
      store.entries[entryKey] = entry;

      // 同机同类模型（同样 <=30 条，时间序 fold EMA）
      const catKey = `${sample.machineId}|${sample.category}`;
      const prevCat = store.categoryModels[catKey];
      const catModel = prevCat ?? {
        machineId: sample.machineId,
        category: sample.category,
        samples: [],
        durationEma: null,
        cpuEma: null,
        memEma: null,
        updatedAtMs: nowMs,
        countTotal: 0,
      };
      catModel.samples.push(compact);
      catModel.samples = dedupeCompactSamples(catModel.samples).slice(-maxSamples);
      recomputeModelStats(catModel, policy);
      catModel.updatedAtMs = nowMs;
      catModel.countTotal = (Number.isInteger(catModel.countTotal) ? catModel.countTotal : 0) + 1;
      store.categoryModels[catKey] = catModel;

      store.audit.totalRecorded = (store.audit.totalRecorded ?? 0) + 1;

      await writeJson(file, store);
      memoryStore = store;
      try { memoryMtimeMs = statSync(file).mtimeMs; } catch { memoryMtimeMs = nowMs; }
      return {
        recorded: true,
        reason: null,
        reasons: [],
        throttled: false,
        key: entryKey,
        categoryKey: catKey,
        samples: entry.samples.length,
        countTotal: entry.countTotal,
        coldStarted,
        quarantinedKeys: newlyQuarantined,
      };
    });
  }

  function predict({
    hardwareKey = null,
    category = 'other',
    unitSignature = null,
    concurrencyTier = 1,
    fallbackSeconds = null,
    machineId: mid = machineId,
  } = {}) {
    const nowMs = now();
    const store = loadMemorySync({ refresh: true });
    const cat = category ?? 'other';
    const sig = unitSignature ?? cat;
    const tier = concurrencyTier ?? 1;
    const minKey = policy.learning?.minKeySamples ?? 3;

    // 1. 本键查找：显式 hardwareKey 精确匹配；未传 hardwareKey 时按 (machineId, category, unitSignature, concurrencyTier) 匹配最新健康条目
    let entry = null;
    if (hardwareKey) {
      const k = keyOf({ hardwareKey, category: cat, unitSignature: sig, concurrencyTier: tier });
      if (!store.quarantinedKeys[k] && store.entries[k]) entry = store.entries[k];
    } else {
      const candidates = Object.values(store.entries).filter((e) => !store.quarantinedKeys[e.key]
        && e.category === cat && (e.unitSignature ?? e.category) === sig && e.concurrencyTier === tier);
      const sameMachine = candidates.filter((e) => e.machineId === mid);
      const pool = sameMachine.length ? sameMachine : candidates;
      pool.sort((a, b) => (b.updatedAtMs - a.updatedAtMs) || (b.samples.length - a.samples.length));
      entry = pool[0] ?? null;
    }

    const keySamples = entry ? filterRetainedSamples(entry.samples, nowMs, policy) : [];
    const n = keySamples.length;

    // 同类模型：同机 + 同类；给了 hardwareKey 时只借同硬件指纹的同类样本（换硬件绝不复用旧硬件样本）
    const rawCatModel = store.categoryModels[`${mid}|${cat}`] ?? null;
    const catSamples = rawCatModel
      ? filterByHardware(filterRetainedSamples(rawCatModel.samples, nowMs, policy), hardwareKey)
      : [];
    const keyView = makeModelView(keySamples, policy);
    const catView = makeModelView(catSamples, policy);

    const catDurationEma = catView.durationEma ?? (catSamples.length ? rawCatModel?.durationEma ?? null : null);
    const seconds = n >= 1 && keyView.durationEma !== null
      ? keyView.durationEma
      : (catDurationEma !== null && catDurationEma !== undefined ? catDurationEma : (fallbackSeconds ?? null));

    const keyCpu = n > 0 ? conservativeOf(keyView, 'cpuPercent', policy) : null;
    const catCpu = catSamples.length ? conservativeOf(catView, 'cpuPercent', policy) : null;
    const keyMem = n > 0 ? conservativeOf(keyView, 'memMb', policy) : null;
    const catMem = catSamples.length ? conservativeOf(catView, 'memMb', policy) : null;

    const probeCpu = policy.predict?.probeCpuPercent?.[cat] ?? 25;
    const probeMem = defaultProbeMemMb(cat, policy);
    const memReserve = (memRaw) => memRaw !== null && memRaw !== undefined
      ? Math.ceil(Math.max(memRaw * policy.memory.peakSafetyFactor, policy.memory.minStableReserveMb))
      : probeMem;
    const maxGiven = (a, b) => (a !== null && a !== undefined ? (b !== null && b !== undefined ? Math.max(a, b) : a) : (b ?? null));

    let known;
    let source;
    let cpuPercent;
    let memMb;

    if (n >= minKey && keyCpu !== null) {
      cpuPercent = keyCpu;
      // 本键内存样本缺失时保守借同类或探测预留
      memMb = memReserve(keyMem ?? catMem);
      source = 'key';
      known = true;
    } else if (n >= 1) {
      // 1–2 条：取本键与同机同类中更保守（更大）的资源值，source = key+category, known = true
      const cpu = maxGiven(keyCpu, catCpu);
      const mem = maxGiven(keyMem, catMem);
      cpuPercent = cpu ?? probeCpu;
      memMb = memReserve(mem);
      source = 'key+category';
      known = true;
    } else if (catSamples.length > 0 && (catCpu !== null || catMem !== null || catDurationEma !== null)) {
      // 零样本退到同机同类（hardwareKey 给定时已是同硬件同类）
      cpuPercent = catCpu ?? probeCpu;
      memMb = memReserve(catMem);
      source = 'category';
      known = true;
    } else {
      // 再退到单路探测
      cpuPercent = probeCpu;
      memMb = probeMem;
      source = 'probe';
      known = false;
    }

    return {
      known,
      source,
      samples: n,
      cpuPercent,
      memMb,
      seconds,
      categorySeconds: catDurationEma ?? null,
      policyVersion: policy.policyVersion,
    };
  }

  function summary() {
    const store = loadMemorySync({ refresh: true });
    const nowMs = now();
    const keys = Object.values(store.entries)
      .filter((e) => !store.quarantinedKeys[e.key])
      .sort((a, b) => String(a.key).localeCompare(String(b.key)))
      .map((e) => {
        const samples = filterRetainedSamples(e.samples, nowMs, policy);
        return {
          key: e.key,
          machineId: e.machineId,
          hardwareKey: e.hardwareKey,
          category: e.category,
          unitSignature: e.unitSignature,
          concurrencyTier: e.concurrencyTier,
          samples: samples.length,
          countTotal: e.countTotal,
          durationEma: foldEma(samples, 'durationSeconds', policy),
          cpuEma: foldEma(samples, 'cpuPercent', policy),
          memEma: foldEma(samples, 'memMb', policy),
          durationP90: quantileSorted(samples.map((s) => s.durationSeconds).filter(Number.isFinite), 0.9),
          cpuP90: quantileSorted(samples.map((s) => s.cpuPercent).filter(Number.isFinite), 0.9),
          memP90: quantileSorted(samples.map((s) => s.memMb).filter(Number.isFinite), 0.9),
          updatedAtMs: e.updatedAtMs,
        };
      });
    const categoryModels = Object.entries(store.categoryModels)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([categoryKey, m]) => ({
        categoryKey,
        machineId: m.machineId,
        category: m.category,
        samples: filterRetainedSamples(m.samples, nowMs, policy).length,
        countTotal: m.countTotal,
        durationEma: foldEma(filterRetainedSamples(m.samples, nowMs, policy), 'durationSeconds', policy),
        cpuEma: foldEma(filterRetainedSamples(m.samples, nowMs, policy), 'cpuPercent', policy),
        memEma: foldEma(filterRetainedSamples(m.samples, nowMs, policy), 'memMb', policy),
        updatedAtMs: m.updatedAtMs,
      }));
    return {
      schemaVersion: 1,
      policyVersion: policy.policyVersion,
      machineId,
      coldStarted: everColdStarted,
      entryCount: keys.length,
      keys,
      categoryModels,
      quarantinedKeys: Object.keys(store.quarantinedKeys).sort(),
      excludedCounts: { ...store.audit.excludedCounts },
      penalties: structuredClone(store.penalties),
      audit: {
        totalRecorded: store.audit.totalRecorded,
        totalDuplicates: store.audit.totalDuplicates,
        quarantineTotal: store.audit.quarantineTotal,
      },
    };
  }

  function auditSnapshot() {
    const store = loadMemorySync({ refresh: true });
    return {
      ...summary(),
      quarantined: structuredClone(store.quarantinedKeys),
      quarantineHistory: store.audit.quarantineHistory.map((x) => ({ ...x })),
      lastExcluded: store.lastExcluded.map((x) => ({ ...x, reasons: [...x.reasons] })),
      seenCount: Object.keys(store.seenIds).length,
    };
  }

  return {
    dir,
    file,
    machineId,
    record,
    predict,
    summary,
    auditSnapshot,
    get coldStarted() {
      return everColdStarted;
    },
  };
}
