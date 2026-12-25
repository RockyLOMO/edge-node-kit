/**
 * 时间统计（2026-12-18 快速收口 V3「性能统计」）：一份 runner 报告、一轮多机分发，时间到底花在哪。
 * 纯函数、零依赖：只读报告里已经记下的字段（phases[].timing / units、queueWaitMs、durationMs、startedAt / finishedAt），
 * 不自己采集。runner.mjs 把 timingSummary 写进自己的报告；distribute.mjs 用 machineTimings 合出各台机器的时间线，
 * 再用 timingLines 写成人能读的几行。71 号 T-08 在文件末尾新增 buildResourceUsageReport（§4.2 可复核的资源报告，同样纯函数）。
 */
import { DEFAULT_SCHEDULER_POLICY } from './scheduler-policy.mjs';

function mergeIntervals(intervals) {
  const sorted = intervals.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b >= a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

const sumIntervals = (intervals) => intervals.reduce((total, [a, b]) => total + (b - a), 0);

/** 一份 runner 报告的时间线：wall 含排队；busy 是各阶段区间的并集（并发的单元在同一段时间里，不相加）；idle = wall − queue − busy */
export function timingSummary(report) {
  // 从别的轮次复用来的阶段（--retry-failed / --reuse 的 reused）不是这一轮跑的，不进这一轮的时间线
  const phases = (Array.isArray(report?.phases) ? report.phases : [])
    .filter((phase) => !phase.reused && !(phase.runs ?? []).some((run) => run.reused));
  const intervals = phases.filter((phase) => phase.timing?.startedAt && phase.timing?.finishedAt)
    .map((phase) => [Date.parse(phase.timing.startedAt), Date.parse(phase.timing.finishedAt)]);
  const busyMs = sumIntervals(mergeIntervals(intervals));
  const firstStart = intervals.length ? Math.min(...intervals.map(([a]) => a)) : null;
  const lastEnd = intervals.length ? Math.max(...intervals.map(([, b]) => b)) : null;
  const queueWaitMs = Number.isFinite(report?.queueWaitMs) ? report.queueWaitMs : null;
  const wallMs = Number.isFinite(report?.durationMs) ? report.durationMs : (firstStart !== null ? lastEnd - firstStart : null);
  const spanMs = firstStart !== null ? lastEnd - firstStart : null;
  return {
    wallMs,
    queueWaitMs,
    busyMs,
    spanMs,
    idleMs: spanMs !== null ? Math.max(0, spanMs - busyMs) : null,
    firstStart: firstStart !== null ? new Date(firstStart).toISOString() : null,
    lastEnd: lastEnd !== null ? new Date(lastEnd).toISOString() : null,
    maxConcurrency: phases.reduce((most, phase) => Math.max(most, phase.timing?.maxConcurrency ?? 0), 0),
    isolatedRetries: phases.reduce((sum, phase) => sum + (phase.timing?.isolatedRetries ?? 0), 0),
    reassigned: phases.reduce((sum, phase) => sum + (phase.timing?.reassigned ?? 0), 0),
    concurrency: report?.concurrency ?? null,
    phases: phases.map((phase) => ({
      id: phase.id, status: phase.status,
      startedAt: phase.timing?.startedAt ?? null, finishedAt: phase.timing?.finishedAt ?? null,
      durationMs: Number.isFinite(phase.durationMs) ? phase.durationMs : null,
      wallMs: phase.timing?.wallMs ?? null,
      units: phase.units?.length ?? 0,
    })),
    units: phases.flatMap((phase) => (phase.units ?? []).map((unit) => ({ phase: phase.id, ...unit }))),
  };
}

/**
 * 一轮多机分发各处的时间线。parts 是 [{ machine, report }]（同一台机器可能有几段：被挪过来再跑的那一段也是一份报告）。
 * 返回 { wallMs, machines: [...], idleMs, idleWhileSlowestMs, slowest }：
 *   - 每台机器：排队、第一次开始 / 最后结束、忙 / 闲、并发数、单独重跑和被挪走的单元数；
 *   - idleMs：各台机器的空闲合计；idleWhileSlowestMs：其中「最慢的那台还在跑、这台已经没事干」的部分（长尾，调度要压的就是它）。
 */
export function machineTimings(parts, { startedAt, finishedAt } = {}) {
  const byMachine = new Map();
  for (const { machine, report } of parts ?? []) {
    if (!report) continue;
    const id = machine ?? 'local';
    if (!byMachine.has(id)) byMachine.set(id, []);
    byMachine.get(id).push(report);
  }
  const machines = [...byMachine].map(([machine, reports]) => {
    const summaries = reports.map(timingSummary);
    const intervals = summaries.flatMap((summary) => (summary.phases ?? [])
      .filter((phase) => phase.startedAt && phase.finishedAt)
      .map((phase) => [Date.parse(phase.startedAt), Date.parse(phase.finishedAt)]));
    const busyMs = sumIntervals(mergeIntervals(intervals));
    const firsts = summaries.map((summary) => summary.firstStart).filter(Boolean).map(Date.parse);
    const lasts = summaries.map((summary) => summary.lastEnd).filter(Boolean).map(Date.parse);
    const firstStart = firsts.length ? Math.min(...firsts) : null;
    const lastEnd = lasts.length ? Math.max(...lasts) : null;
    const concurrency = summaries.find((summary) => summary.concurrency)?.concurrency ?? null;
    return {
      machine,
      segments: reports.length,
      queueWaitMs: summaries.reduce((sum, summary) => sum + (summary.queueWaitMs ?? 0), 0) || null,
      firstStart: firstStart !== null ? new Date(firstStart).toISOString() : null,
      lastEnd: lastEnd !== null ? new Date(lastEnd).toISOString() : null,
      busyMs,
      spanMs: firstStart !== null ? lastEnd - firstStart : null,
      workers: concurrency?.workers ?? null,
      concurrencySource: concurrency?.source ?? null,
      maxConcurrency: Math.max(0, ...summaries.map((summary) => summary.maxConcurrency)),
      isolatedRetries: summaries.reduce((sum, summary) => sum + summary.isolatedRetries, 0),
      reassigned: summaries.reduce((sum, summary) => sum + summary.reassigned, 0),
      unitCount: summaries.reduce((sum, summary) => sum + summary.units.length, 0),
      units: summaries.flatMap((summary) => summary.units),
    };
  });
  const slowest = machines.reduce((worst, entry) => ((entry.lastEnd ?? '') > (worst?.lastEnd ?? '') ? entry : worst), null) ?? null;
  const slowestEnd = slowest?.lastEnd ? Date.parse(slowest.lastEnd) : null;
  for (const entry of machines) {
    const end = entry.lastEnd ? Date.parse(entry.lastEnd) : null;
    entry.idleMs = entry.spanMs !== null ? Math.max(0, entry.spanMs - entry.busyMs) : null;
    entry.idleWhileSlowestMs = end !== null && slowestEnd !== null ? Math.max(0, slowestEnd - end) : null;
  }
  const wallMs = startedAt && finishedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : null;
  return {
    wallMs,
    slowest: slowest?.machine ?? null,
    idleMs: machines.reduce((sum, entry) => sum + (entry.idleMs ?? 0), 0),
    idleWhileSlowestMs: machines.reduce((sum, entry) => sum + (entry.idleWhileSlowestMs ?? 0), 0),
    machineBusyMs: machines.reduce((sum, entry) => sum + entry.busyMs, 0),
    machines,
  };
}

export const seconds = (ms) => {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const value = ms / 1000;
  if (value >= 3600) return `${Math.floor(value / 3600)} 小时 ${Math.round((value % 3600) / 60)} 分`;
  if (value >= 60) return `${(value / 60).toFixed(1)} 分钟`;
  return `${Math.round(value)} 秒`;
};

/** 各台机器的时间线写成人能读的几行（报告末尾和控制台共用） */
export function timingLines(timing, { nameOf = (machine) => String(machine) } = {}) {
  if (!timing?.machines?.length) return [];
  const lines = [];
  for (const entry of timing.machines) {
    const concurrency = entry.workers ? `并发 ${entry.workers}${entry.maxConcurrency && entry.maxConcurrency !== entry.workers ? `（实际最多 ${entry.maxConcurrency}）` : ''}` : '';
    lines.push(`  ${nameOf(entry.machine)}  忙 ${seconds(entry.busyMs)} · 闲 ${seconds(entry.idleMs)}${entry.idleWhileSlowestMs ? `（其中 ${seconds(entry.idleWhileSlowestMs)} 是等最慢的那台）` : ''}`
      + `${entry.queueWaitMs ? ` · 排队 ${seconds(entry.queueWaitMs)}` : ''}${concurrency ? ` · ${concurrency}` : ''}`
      + `${entry.unitCount ? ` · ${entry.unitCount} 个单元` : ''}${entry.isolatedRetries ? ` · ${entry.isolatedRetries} 个单元单独重跑过` : ''}${entry.reassigned ? ` · ${entry.reassigned} 个单元挪给了别的机器` : ''}`);
  }
  return lines;
}

/**
 * T06：显式区分四类耗时（本轮实际执行 / 历史复用 / 故障重复执行 / 故障任务重新分配），
 * 不把历史复用样本或被去重抛弃的重复执行混入本轮执行耗时。
 */
export function timingBreakdown({ mergedPhases = [], timing = null, duplicates = [], recoveryReassignMs = 0 } = {}) {
  const actualExecutionMs = Number.isFinite(timing?.machineBusyMs) ? timing.machineBusyMs : 0;
  let reusedMs = 0;
  for (const phase of mergedPhases ?? []) {
    for (const test of phase.tests ?? []) {
      if ((test.reused || test.executedRunId) && Number.isFinite(test.durationMs) && test.durationMs > 0) {
        if (test.reused) reusedMs += test.durationMs;
      }
    }
  }
  const duplicateExecutionMs = (duplicates ?? []).reduce((sum, dup) => sum + (Number.isFinite(dup.droppedDurationMs) ? dup.droppedDurationMs : 0), 0);
  return {
    actualExecutionMs,
    reusedMs,
    duplicateExecutionMs,
    recoveryReassignMs: Number.isFinite(recoveryReassignMs) && recoveryReassignMs > 0 ? recoveryReassignMs : 0,
  };
}

// ---------------------------------------------------------------------------
// 71 号 T-08 / §4.2：一份可复核的资源报告（纯函数；输入由 host-orchestrator / runner 按下面的字段组装）
// ---------------------------------------------------------------------------

const RANKING_METRICS = Object.freeze([
  ['cpuPeakTop20', 'peakCpuPercent', 'percent'],
  ['cpuAverageTop20', 'avgCpuPercent', 'percent'],
  ['coreSecondsTop20', 'coreSeconds', 'coreSeconds'],
]);
const TOP_LIMIT = 20;
const BREAKDOWN_KEYS = ['chrome', 'node', 'other', 'unattributed'];

const finiteNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const firstFinite = (...values) => { for (const value of values) { const n = finiteNumber(value); if (n !== null) return n; } return null; };
const roundTo = (value, digits) => (Number.isFinite(value) ? Math.round(value * 10 ** digits) / 10 ** digits : null);
const byUnitIdThenAttempt = (a, b) => (String(a.unitId) < String(b.unitId) ? -1 : String(a.unitId) > String(b.unitId) ? 1 : 0) || a.attempt - b.attempt;

/** 三张排行榜之一：只收该项指标有限的行；value 降序，平手按 unitId 字典序，再平手按 attempt；不足 20 如实列出 */
function rankRows(rows, field, unit) {
  return rows.filter((row) => Number.isFinite(row[field]))
    .sort((a, b) => b[field] - a[field] || byUnitIdThenAttempt(a, b))
    .slice(0, TOP_LIMIT)
    .map((row) => ({ unitId: row.unitId, attempt: row.attempt, category: row.category, machineId: row.machineId, value: row[field], unit, durationMs: row.wallMs }));
}

function rankingsOf(rows) {
  const out = {};
  for (const [name, field, unit] of RANKING_METRICS) out[name] = rankRows(rows, field, unit);
  return out;
}

function missingOf(rows) {
  const missing = { cpuPeak: 0, cpuAverage: 0, coreSeconds: 0 };
  let rowsMissing = 0;
  for (const row of rows) {
    let any = false;
    if (!Number.isFinite(row.peakCpuPercent)) { missing.cpuPeak += 1; any = true; }
    if (!Number.isFinite(row.avgCpuPercent)) { missing.cpuAverage += 1; any = true; }
    if (!Number.isFinite(row.coreSeconds)) { missing.coreSeconds += 1; any = true; }
    if (any) rowsMissing += 1;
  }
  return { ...missing, rows: rowsMissing };
}

/** 从单元区间扫出实际并发阶梯：每个并发级停留多久、峰值并发、按时间加权的平均并发（同一时刻先结束再开始，不把首尾相接算成重叠） */
function concurrencyLadderOf(rows) {
  const events = [];
  for (const row of rows) {
    if (row.startMs !== null && row.endMs !== null && row.endMs > row.startMs) { events.push([row.startMs, 1]); events.push([row.endMs, -1]); }
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const byLevel = new Map();
  let level = 0;
  let previous = null;
  let peak = 0;
  for (const [at, delta] of events) {
    if (previous !== null && level > 0) byLevel.set(level, (byLevel.get(level) ?? 0) + (at - previous));
    level += delta;
    previous = at;
    peak = Math.max(peak, level);
  }
  let totalMs = 0;
  let weighted = 0;
  for (const [atLevel, ms] of byLevel) { totalMs += ms; weighted += atLevel * ms; }
  return {
    peakConcurrency: peak,
    timeWeightedAvgConcurrency: totalMs > 0 ? roundTo(weighted / totalMs, 3) : null,
    ladder: [...byLevel].sort((a, b) => a[0] - b[0]).map(([concurrency, ms]) => ({ concurrency, seconds: roundTo(ms / 1000, 3) })),
  };
}

function biasOf(rows) {
  const biases = rows.filter((row) => row.predictedSeconds !== null && row.wallMs !== null && row.wallMs >= 0).map((row) => row.wallMs / 1000 - row.predictedSeconds);
  if (!biases.length) return { samples: 0, meanSeconds: null, medianSeconds: null, minSeconds: null, maxSeconds: null };
  const sorted = [...biases].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return {
    samples: biases.length,
    meanSeconds: roundTo(biases.reduce((sum, value) => sum + value, 0) / biases.length, 3),
    medianSeconds: roundTo(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2, 3),
    minSeconds: roundTo(sorted[0], 3),
    maxSeconds: roundTo(sorted[sorted.length - 1], 3),
  };
}

const breakdownValue = (entry) => (typeof entry === 'number' ? (Number.isFinite(entry) ? entry : null) : (entry && typeof entry === 'object' && Number.isFinite(entry.coreSeconds) ? entry.coreSeconds : null));

/**
 * §4.2 资源报告。unitRecords 每项：
 *   { unitId, ledgerUnitId?, machineId, category, attempt = 1, epoch?, startedAtMs, finishedAtMs, wallMs | durationMs, status, code,
 *     reused?, skipped?, infraFailure?, isolatedRetry?, overlapped?, reassignCount?, isChildMetric?,
 *     coreSeconds? | cpuUserMs?/cpuKernelMs? | avgCpuPercent?（配 wallMs 与 logicalCpus 可反推核秒）, peakCpuPercent?（不从 cpuRatePercent 取）,
 *     metrics?: { 同上 }, resourceSample?: { 同上 }, processBreakdown?: { chrome, node, other, unattributed }（核秒）,
 *     predictedSeconds?, standardSeconds?, queueWaitMs?, buildSeconds? | buildMs?, cooldownMs?, throttleMs?, externalCpuPercent?, maxConcurrent? | concurrency? }
 * machineReports[machineId]：{ logicalCpus?, totalMemMb?, wallMs?, queueWaitMs?, buildSeconds?, syncSeconds?, throttleMs? }。
 *
 * 去重键 record.dedupeKey ?? [executedRunId ?? unitId@startedAtMs, ledgerUnitId ?? unitId, attempt].join('|')，再并上 machineId；
 * isChildMetric 的行不进报告（父子不相加）；reused 的行不进实耗与排行榜，只累计 reusedUnits / reusedDurationMs；
 * 重试（attempt > 1 或 isolatedRetry）计入成本并各占一行；缺指标保持 null、不填 0。
 */
export function buildResourceUsageReport({ machineReports = {}, unitRecords = [], decisionsSummary = null, policy = DEFAULT_SCHEDULER_POLICY, totalWallMs = null } = {}) {
  const records = Array.isArray(unitRecords) ? unitRecords.filter(Boolean) : [];
  const reports = machineReports && typeof machineReports === 'object' ? machineReports : {};
  const seen = new Set();
  const rows = [];
  let reusedUnits = 0;
  let reusedDurationMs = 0;
  let duplicateRecordsDropped = 0;
  let childMetricRows = 0;
  for (const record of records) {
    if (record.isChildMetric === true) { childMetricRows += 1; continue; }
    const unitId = record.unitId ?? record.key ?? record.unit ?? 'unknown';
    const ledgerUnitId = record.ledgerUnitId ?? null;
    const attempt = Number.isFinite(record.attempt) ? record.attempt : 1;
    const machineId = record.machineId ?? record.machine ?? 'local';
    const runKey = record.executedRunId ?? record.runId ?? `${unitId}@${record.startedAtMs ?? 'na'}`;
    const dedupeKey = record.dedupeKey ?? [runKey, ledgerUnitId ?? unitId, attempt].join('|');
    const frameKey = `${dedupeKey}|${machineId}`;
    if (seen.has(frameKey)) { duplicateRecordsDropped += 1; continue; }
    seen.add(frameKey);
    const metrics = record.metrics && typeof record.metrics === 'object' ? record.metrics : {};
    const sample = record.resourceSample && typeof record.resourceSample === 'object' ? record.resourceSample : {};
    const wallMs = firstFinite(record.wallMs, record.durationMs, metrics.durationMs,
      Number.isFinite(record.startedAtMs) && Number.isFinite(record.finishedAtMs) ? record.finishedAtMs - record.startedAtMs : null);
    if (record.reused === true || record.status === 'reused') { reusedUnits += 1; reusedDurationMs += wallMs ?? 0; continue; }
    const logicalCpus = firstFinite(record.logicalCpus, metrics.logicalCpus, reports[machineId]?.logicalCpus);
    const userMs = firstFinite(record.cpuUserMs, metrics.cpuUserMs);
    const kernelMs = firstFinite(record.cpuKernelMs, metrics.cpuKernelMs);
    const givenCoreSeconds = firstFinite(record.coreSeconds, metrics.coreSeconds, sample.coreSeconds);
    const givenAverage = firstFinite(record.avgCpuPercent, metrics.avgCpuPercent, sample.avgCpuPercent);
    let coreSeconds = givenCoreSeconds;
    if (coreSeconds === null && (userMs !== null || kernelMs !== null)) coreSeconds = ((userMs ?? 0) + (kernelMs ?? 0)) / 1000;
    let avgCpuPercent = givenAverage;
    if (avgCpuPercent === null && coreSeconds !== null && wallMs !== null && wallMs > 0 && logicalCpus !== null) avgCpuPercent = 100 * coreSeconds / ((wallMs / 1000) * logicalCpus);
    if (coreSeconds === null && givenAverage !== null && wallMs !== null && wallMs > 0 && logicalCpus !== null) coreSeconds = givenAverage / 100 * (wallMs / 1000) * logicalCpus;
    const peakCpuPercent = firstFinite(record.peakCpuPercent, metrics.peakCpuPercent, sample.peakCpuPercent); // cpuRatePercent 是限额，不参与实耗
    const startMs = finiteNumber(record.startedAtMs);
    const endMs = finiteNumber(record.finishedAtMs);
    const buildMs = firstFinite(record.buildMs, metrics.buildMs);
    const isolated = record.isolatedRetry === true || (typeof record.isolatedRetry === 'string' && record.isolatedRetry.length > 0);
    rows.push({
      unitId, ledgerUnitId, attempt, machineId,
      category: String(record.category ?? record.kind ?? 'other'),
      status: record.status ?? null, code: record.code ?? null,
      wallMs, startMs, endMs, coreSeconds, avgCpuPercent, peakCpuPercent, logicalCpus,
      queueWaitMs: firstFinite(record.queueWaitMs), throttleMs: firstFinite(record.throttleMs), cooldownMs: firstFinite(record.cooldownMs),
      buildSeconds: firstFinite(record.buildSeconds, buildMs !== null ? buildMs / 1000 : null),
      retry: record.retry === true || isolated || attempt > 1,
      isolated,
      reassignCount: firstFinite(record.reassignCount) ?? (record.reassigned === true ? 1 : 0),
      standardSeconds: firstFinite(record.standardSeconds, record.predictedSeconds, wallMs !== null ? wallMs / 1000 : null),
      predictedSeconds: firstFinite(record.predictedSeconds),
      processBreakdown: record.processBreakdown ?? metrics.processBreakdown ?? null,
      externalCpuPercent: firstFinite(record.externalCpuPercent),
      declaredConcurrency: firstFinite(record.maxConcurrent, record.concurrency),
      skipped: record.skipped === true || record.status === 'skipped',
      cancelled: record.status === 'cancelled',
      overlapped: record.overlapped === true,
    });
  }

  const executedRows = rows.filter((row) => !row.skipped);
  const effectiveRows = executedRows.filter((row) => !row.cancelled);
  const measured = executedRows.filter((row) => Number.isFinite(row.coreSeconds) || Number.isFinite(row.avgCpuPercent) || Number.isFinite(row.peakCpuPercent));
  const missing = missingOf(executedRows);
  let totalCoreSeconds = 0;
  const breakdown = { chrome: 0, node: 0, other: 0, unattributed: 0 };
  let breakdownRows = 0;
  let rowsWithCoreSeconds = 0;
  for (const row of executedRows) {
    if (Number.isFinite(row.coreSeconds)) { rowsWithCoreSeconds += 1; totalCoreSeconds += row.coreSeconds; }
    const parts = row.processBreakdown;
    if (parts && typeof parts === 'object') {
      breakdownRows += 1;
      for (const key of BREAKDOWN_KEYS) { const value = breakdownValue(parts[key]); if (value !== null) breakdown[key] += value; }
    } else if (Number.isFinite(row.coreSeconds)) breakdown.unattributed += row.coreSeconds;
  }
  const processBreakdown = breakdownRows
    ? { ...Object.fromEntries(BREAKDOWN_KEYS.map((key) => [key, roundTo(breakdown[key], 6)])), sampledUnits: breakdownRows, unitsWithCoreSeconds: rowsWithCoreSeconds, coveragePercent: rowsWithCoreSeconds ? roundTo(100 * breakdownRows / rowsWithCoreSeconds, 1) : 0 }
    : { chrome: null, node: null, other: null, unattributed: null, sampledUnits: 0, unitsWithCoreSeconds: rowsWithCoreSeconds, coveragePercent: 0 };

  const byMachine = new Map();
  for (const row of executedRows) { if (!byMachine.has(row.machineId)) byMachine.set(row.machineId, []); byMachine.get(row.machineId).push(row); }
  const machineIds = [...new Set([...Object.keys(reports), ...byMachine.keys()])].sort();
  const ends = executedRows.map((row) => row.endMs).filter((value) => value !== null);
  const starts = executedRows.map((row) => row.startMs).filter((value) => value !== null);
  const globalLastEnd = ends.length ? Math.max(...ends) : null;
  const globalFirstStart = starts.length ? Math.min(...starts) : null;
  const reusedByMachine = new Map();
  for (const record of records) {
    if (record.isChildMetric === true) continue;
    if (record.reused === true || record.status === 'reused') { const id = record.machineId ?? record.machine ?? 'local'; reusedByMachine.set(id, (reusedByMachine.get(id) ?? 0) + 1); }
  }

  const machines = {};
  const categoryTotals = new Map(); // category -> { standardSeconds, busyMs, completedUnits, executedUnits }
  for (const machineId of machineIds) {
    const info = reports[machineId] && typeof reports[machineId] === 'object' ? reports[machineId] : {};
    const machineRows = byMachine.get(machineId) ?? [];
    const intervals = machineRows.map((row) => [row.startMs, row.endMs]).filter(([a, b]) => a !== null && b !== null && b >= a);
    const busyWallMs = sumIntervals(mergeIntervals(intervals));
    const firstStart = intervals.length ? Math.min(...intervals.map(([a]) => a)) : null;
    const lastEnd = intervals.length ? Math.max(...intervals.map(([, b]) => b)) : null;
    const spanMs = firstFinite(info.wallMs) ?? (firstStart !== null ? lastEnd - firstStart : null);
    const sumOf = (field) => { let any = false; let total = 0; for (const row of machineRows) if (Number.isFinite(row[field])) { any = true; total += row[field]; } return any ? total : null; };
    const queueMs = sumOf('queueWaitMs');
    const throttleMs = sumOf('throttleMs');
    const cooldownMs = sumOf('cooldownMs');
    const buildSeconds = sumOf('buildSeconds');
    const reassignCount = sumOf('reassignCount');
    const retryRows = machineRows.filter((row) => row.retry);
    const coreSecondsTotal = sumOf('coreSeconds');
    const categories = {};
    const byCategory = new Map();
    for (const row of machineRows) { if (!byCategory.has(row.category)) byCategory.set(row.category, []); byCategory.get(row.category).push(row); }
    for (const category of [...byCategory.keys()].sort()) {
      const categoryRows = byCategory.get(category);
      const categoryIntervals = categoryRows.map((row) => [row.startMs, row.endMs]).filter(([a, b]) => a !== null && b !== null && b >= a);
      const categoryBusyMs = sumIntervals(mergeIntervals(categoryIntervals));
      const completed = categoryRows.filter((row) => row.status === 'passed').length;
      const standard = categoryRows.reduce((sum, row) => sum + (Number.isFinite(row.standardSeconds) ? row.standardSeconds : 0), 0);
      const total = categoryTotals.get(category) ?? { standardSeconds: 0, busyMs: 0, completedUnits: 0, executedUnits: 0 };
      total.standardSeconds += standard; total.busyMs += categoryBusyMs; total.completedUnits += completed; total.executedUnits += categoryRows.filter((row) => !row.cancelled).length;
      categoryTotals.set(category, total);
      categories[category] = {
        units: categoryRows.length,
        completedUnits: completed,
        coreSecondsTotal: roundTo(categoryRows.reduce((sum, row) => sum + (Number.isFinite(row.coreSeconds) ? row.coreSeconds : 0), 0), 6),
        busySeconds: roundTo(categoryBusyMs / 1000, 3),
        standardSecondsPerMinute: categoryBusyMs > 0 ? roundTo(standard / (categoryBusyMs / 60_000), 3) : null,
        ...rankingsOf(categoryRows),
        missingMetrics: missingOf(categoryRows),
      };
    }
    const ladder = concurrencyLadderOf(machineRows);
    const declared = machineRows.map((row) => row.declaredConcurrency).filter((value) => value !== null);
    const peaks = machineRows.map((row) => row.peakCpuPercent).filter((value) => Number.isFinite(value));
    machines[machineId] = {
      machineId,
      logicalCpus: firstFinite(info.logicalCpus) ?? null,
      totalMemMb: firstFinite(info.totalMemMb) ?? null,
      units: machineRows.length,
      reusedUnits: reusedByMachine.get(machineId) ?? 0,
      wallMs: spanMs,
      spanMs: firstStart !== null ? lastEnd - firstStart : null,
      firstStart: firstStart,
      lastEnd: lastEnd,
      busyWallMs,
      executionSeconds: roundTo(busyWallMs / 1000, 3),
      idleSeconds: spanMs !== null ? roundTo(Math.max(0, spanMs - busyWallMs) / 1000, 3) : null,
      queueSeconds: queueMs !== null ? roundTo((queueMs + (firstFinite(info.queueWaitMs) ?? 0)) / 1000, 3) : (Number.isFinite(info.queueWaitMs) ? roundTo(info.queueWaitMs / 1000, 3) : null),
      buildSeconds: buildSeconds !== null || Number.isFinite(info.buildSeconds) ? roundTo((buildSeconds ?? 0) + (firstFinite(info.buildSeconds) ?? 0), 3) : null,
      syncSeconds: firstFinite(info.syncSeconds) !== null ? roundTo(info.syncSeconds, 3) : null,
      throttleSeconds: throttleMs !== null || Number.isFinite(info.throttleMs) ? roundTo(((throttleMs ?? 0) + (firstFinite(info.throttleMs) ?? 0)) / 1000, 3) : null,
      cooldownSeconds: cooldownMs !== null ? roundTo(cooldownMs / 1000, 3) : null,
      retrySeconds: machineRows.length ? roundTo(retryRows.reduce((sum, row) => sum + (row.wallMs ?? 0), 0) / 1000, 3) : null,
      retryUnits: retryRows.length,
      reassignCount: reassignCount ?? 0,
      tailWaitSeconds: lastEnd !== null && globalLastEnd !== null ? roundTo(Math.max(0, globalLastEnd - lastEnd) / 1000, 3) : null,
      cpuCoreSecondsTotal: coreSecondsTotal !== null ? roundTo(coreSecondsTotal, 6) : null,
      cpuPeakPercent: peaks.length ? Math.max(...peaks) : null,
      cpuAveragePercent: Number.isFinite(coreSecondsTotal) && busyWallMs > 0 && Number.isFinite(info.logicalCpus) ? roundTo(100 * coreSecondsTotal / ((busyWallMs / 1000) * info.logicalCpus), 3) : null,
      actualConcurrencyLadder: { ...ladder, declaredMaxConcurrency: declared.length ? Math.max(...declared) : null },
      predictionBias: biasOf(machineRows),
      missingMetrics: missingOf(machineRows),
      categories,
      top20: rankingsOf(machineRows),
    };
  }

  const throughputByCategory = {};
  for (const category of [...categoryTotals.keys()].sort()) {
    const total = categoryTotals.get(category);
    throughputByCategory[category] = {
      standardSeconds: roundTo(total.standardSeconds, 3),
      busySeconds: roundTo(total.busyMs / 1000, 3),
      standardSecondsPerMinute: total.busyMs > 0 ? roundTo(total.standardSeconds / (total.busyMs / 60_000), 3) : null,
      completedUnits: total.completedUnits,
      executedUnits: total.executedUnits,
    };
  }
  const machinePeaks = Object.values(machines).map((entry) => entry.actualConcurrencyLadder.peakConcurrency);
  return {
    schemaVersion: 1,
    policyVersion: policy?.policyVersion ?? null,
    totalWallMs: firstFinite(totalWallMs) ?? (globalFirstStart !== null && globalLastEnd !== null ? globalLastEnd - globalFirstStart : null),
    totalCoreSeconds: roundTo(totalCoreSeconds, 6),
    cpuCoreSecondsByMachine: Object.fromEntries(Object.entries(machines).map(([id, entry]) => [id, entry.cpuCoreSecondsTotal])),
    cpuPeakPercent: null, // 百分比不跨机求和：只看分机明细
    cpuAveragePercent: null,
    processBreakdown,
    coverage: {
      totalRecords: records.length,
      duplicateRecordsDropped,
      childMetricRows,
      dedupedRecords: rows.length + reusedUnits,
      reusedRecords: reusedUnits,
      executedRecords: executedRows.length,
      effectiveRecords: effectiveRows.length,
      measuredRecords: measured.length,
      missingMetricsCount: missing.rows,
      missingMetrics: { cpuPeak: missing.cpuPeak, cpuAverage: missing.cpuAverage, coreSeconds: missing.coreSeconds },
      sampledRatio: executedRows.length ? roundTo(measured.length / executedRows.length, 4) : 0,
      coveragePercent: executedRows.length ? roundTo(100 * measured.length / executedRows.length, 1) : 0,
    },
    reusedUnits,
    reusedDurationMs,
    machineExecutionSeconds: roundTo(Object.values(machines).reduce((sum, entry) => sum + entry.busyWallMs, 0) / 1000, 3),
    peakConcurrency: machinePeaks.length ? Math.max(...machinePeaks) : 0,
    predictionBias: biasOf(executedRows),
    throughputByCategory,
    machines,
    decisionSummary: decisionsSummary ?? null,
    rollbackReasons: Array.isArray(decisionsSummary?.rollbackReasons) ? decisionsSummary.rollbackReasons : [],
  };
}
