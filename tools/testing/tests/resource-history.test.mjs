// 71 号 T-04 验收 A-05（测量归属、混合批、空指标、重复结果、多子进程）与 A-06 资源部分（0/2/3 条样本、EMA 28.1 / P90 40、换硬件、过期、损坏局部冷启动）。
// 运行方式由 tooling 自测统一入口发现（tools/testing/tests/*.test.mjs）；本文件只使用临时目录与注入时钟，绝不碰真实 machineRuntime()。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  avgCpuPercent,
  buildUnitSample,
  classifyProcessName,
  conservativeOf,
  coreSecondsOf,
  cpuDistributionFromIntervals,
  createResourceHistory,
  evaluateLearnability,
  keyOf,
  processBreakdownOf,
  quantileSorted,
  sanitizeResourceStore,
  sumLeafCoreSeconds,
} from '../resource-history.mjs';
import { DEFAULT_SCHEDULER_POLICY } from '../scheduler-policy.mjs';
import { discard } from './support/discard.mjs';

const tempDir = (t, prefix = 'xw-res-history-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => discard(dir));
  return dir;
};

const baseRaw = (patch = {}) => ({
  executedRunId: 'run-1',
  unitId: 'unit-1',
  attempt: 1,
  machineId: 'm1',
  hardwareKey: 'hw-A',
  category: 'e2e',
  unitSignature: 'e2e-batch:n=1:static',
  concurrencyTier: 1,
  logicalCpus: 8,
  totalMemMb: 16_384,
  wallMs: 60_000,
  cpuUserMs: 80_000,
  cpuKernelMs: 10_000,
  result: 'passed',
  ...patch,
});

test('A-05: 核秒、平均 CPU、最近秩分位与短样本回落（8 线程 60 秒 144 核秒 = 30%）', () => {
  // 核秒 = (90000 + 54000) / 1000 = 144；8 线程 60 秒平均 = 100 × 144 / (60 × 8) = 30%
  assert.equal(coreSecondsOf({ cpuUserMs: 90_000, cpuKernelMs: 54_000 }), 144);
  assert.equal(avgCpuPercent({ coreSeconds: 144, wallSeconds: 60, logicalCpus: 8 }), 30);

  for (const bad of [
    () => coreSecondsOf({ cpuUserMs: -1, cpuKernelMs: 0 }),
    () => coreSecondsOf({ cpuUserMs: Number.NaN, cpuKernelMs: 0 }),
    () => coreSecondsOf({ cpuUserMs: '90000', cpuKernelMs: 0 }),
    () => avgCpuPercent({ coreSeconds: 10, wallSeconds: 0, logicalCpus: 8 }),
    () => avgCpuPercent({ coreSeconds: 10, wallSeconds: 60, logicalCpus: 0 }),
  ]) {
    assert.throws(bad, (error) => error?.code === 'INVALID_SAMPLE');
  }

  // 分位定义：升序第 ceil(p×n) 项（1-based），非线性插值
  assert.equal(quantileSorted([20, 30, 40], 0.9), 40);
  assert.equal(quantileSorted([10, 9, 8, 7, 6, 5, 4, 3, 2, 1], 0.9), 9);
  assert.equal(quantileSorted([5, 1], 0.5), 1); // ceil(0.5×2)=1 -> 第 1 项
  assert.equal(quantileSorted([], 0.9), null);
  assert.equal(quantileSorted([3, 1, 2], Number.NaN), null);

  // 60 个 1 秒区间：54 个 2 核秒（每个 25%）+ 6 个 6 核秒（每个 75%）；总核秒 = 54×2 + 6×6 = 108 + 36 = 144。
  // 故意把 6 个高负载放最前面，验证先按数值升序再取秩：
  // 升序后第 1..54 项为 25，第 55..60 项为 75。
  // P90: ceil(0.9×60)=54 -> 25；P95: ceil(0.95×60)=57 -> 75；P99: ceil(0.99×60)=60 -> 75；峰值 = 75。
  const intervals = [...Array(6).fill(6), ...Array(54).fill(2)];
  const dist = cpuDistributionFromIntervals(intervals, 1000, 8);
  assert.deepEqual(dist, {
    count: 60,
    meanPercent: 30,
    peakPercent: 75,
    p90Percent: 25,
    p95Percent: 75,
    p99Percent: 75,
    shortSample: false,
    estimatedFromWholeRun: false,
  });

  const sample = buildUnitSample(baseRaw({ cpuUserMs: 90_000, cpuKernelMs: 54_000, cpuCoreSecondsIntervals: intervals }));
  assert.equal(sample.coreSeconds, 144);
  assert.equal(sample.avgCpuPercent, 30);
  assert.equal(sample.peakCpuPercent, 75);
  assert.equal(sample.cpuP90, 25);
  assert.equal(sample.cpuP95, 75);
  assert.equal(sample.cpuP99, 75);
  assert.equal(sample.shortSample, false);
  assert.equal(sample.throttledFraction, 0);

  // <1 秒：总时长 400ms < 1000ms -> shortSample，峰值/分位全部回落整段均值，不取区间峰值 31.25
  // 整段均值 = 100 × 0.75 核秒 / (0.4 秒 × 8 核) = 23.4375
  const shortDist = cpuDistributionFromIntervals([0.5, 0.25], 200, 8, { coreSeconds: 0.75, wallMs: 400 });
  assert.equal(shortDist.shortSample, true);
  assert.equal(shortDist.estimatedFromWholeRun, true);
  assert.equal(shortDist.count, 2);
  for (const key of ['meanPercent', 'peakPercent', 'p90Percent', 'p95Percent', 'p99Percent']) {
    assert.ok(Math.abs(shortDist[key] - 23.4375) < 1e-9, `${key}=${shortDist[key]}`);
  }

  const shortUnit = buildUnitSample(baseRaw({ wallMs: 400, cpuUserMs: 700, cpuKernelMs: 50 }));
  assert.equal(shortUnit.coreSeconds, 0.75);
  assert.equal(shortUnit.shortSample, true);
  assert.ok(Math.abs(shortUnit.avgCpuPercent - 23.4375) < 1e-9);
  assert.ok(Math.abs(shortUnit.peakCpuPercent - 23.4375) < 1e-9);

  // 只有整段起止读数（无 1 秒区间）：短样本回落整段均值 30
  const noIntervals = cpuDistributionFromIntervals([], 1000, 8, { coreSeconds: 144, wallMs: 60_000 });
  assert.equal(noIntervals.shortSample, true);
  assert.equal(noIntervals.peakPercent, 30);

  // cpuRatePercent 是组限额（70%），不是实耗（30%）：存档但不改实耗
  const withCap = buildUnitSample(baseRaw({ cpuRatePercent: 70 }));
  assert.equal(withCap.cpuRatePercent, 70);
  assert.ok(Math.abs(withCap.avgCpuPercent - 18.75) < 1e-9); // (80+10)/1000 = 90 核秒 -> 90/(60*8)*100 = 18.75
});

test('A-05: 父子不双计、进程归属与缺失保持 null、混合批不摊伪单例 CPU', () => {
  // 三个叶子命令：30 + 20 + 100 = 150 核秒（父 Job 整组 CPU 绝不放进这个数组，否则就双计了）
  const leafSum = sumLeafCoreSeconds([
    { cpuUserMs: 20_000, cpuKernelMs: 10_000 }, // 30
    { cpuUserMs: 15_000, cpuKernelMs: 5_000 }, // 20
    { cpuUserMs: 60_000, cpuKernelMs: 40_000 }, // 100
  ]);
  assert.equal(leafSum, 150);

  assert.equal(classifyProcessName('chrome.exe'), 'chrome');
  assert.equal(classifyProcessName('C:\\Tools\\headless_shell.exe'), 'chrome');
  assert.equal(classifyProcessName('msedge.exe'), 'chrome');
  assert.equal(classifyProcessName('Chromium'), 'chrome');
  assert.equal(classifyProcessName('node.exe'), 'node');
  assert.equal(classifyProcessName('/usr/local/bin/node'), 'node');
  assert.equal(classifyProcessName('git.exe'), 'other');
  assert.equal(classifyProcessName(''), 'unattributed');
  assert.equal(classifyProcessName(null), 'unattributed');
  assert.equal(classifyProcessName('unknown'), 'unattributed');

  assert.deepEqual(processBreakdownOf({ chromeCoreSeconds: 10, nodeCoreSeconds: 5 }, 20), {
    chrome: 10, node: 5, other: null, unattributed: null, coveragePercent: 75,
  });
  const nullBreakdown = { chrome: null, node: null, other: null, unattributed: null, coveragePercent: null };
  assert.deepEqual(processBreakdownOf(null, 20), nullBreakdown);
  assert.deepEqual(processBreakdownOf({ chromeCoreSeconds: 10 }, null), {
    chrome: 10, node: null, other: null, unattributed: null, coveragePercent: null,
  });

  // 可靠归属后的进程列表：Chrome 30 + Node 10 + 未归属 5 = 45 / 总 60 -> 覆盖率 75%，other 缺失为 null 而非 0
  const attributed = buildUnitSample(baseRaw({
    cpuUserMs: undefined, cpuKernelMs: undefined, cpuCoreSeconds: 60,
    processes: [
      { name: 'chrome.exe', coreSeconds: 30 },
      { name: 'node.exe', coreSeconds: 10 },
      { name: null, coreSeconds: 5 },
    ],
  }));
  assert.deepEqual(attributed.processBreakdown, { chrome: 30, node: 10, other: null, unattributed: 5, coveragePercent: 75 });

  // 未提供可靠 PID+启动时刻归属 -> 全 null
  const noAttribution = buildUnitSample(baseRaw({ cpuUserMs: undefined, cpuKernelMs: undefined }));
  assert.equal(noAttribution.coreSeconds, null);
  assert.equal(noAttribution.sampleMissing, true);
  assert.deepEqual(noAttribution.processBreakdown, nullBreakdown);

  // 混合批：即便传了 singleCase 或 caseBreakdown 也不允许摊出伪案例 CPU
  const mixedByFiles = buildUnitSample(baseRaw({
    files: ['game-client/tests/e2e/a.spec.ts', 'game-client/tests/e2e/b.spec.ts'],
    singleCase: true,
    caseBreakdown: [{ id: 'fake', avgCpuPercent: 99 }],
  }));
  assert.equal(mixedByFiles.mixedBatch, true);
  assert.equal(mixedByFiles.caseBreakdown, null);
  assert.equal(mixedByFiles.files.length, 2); // 只保留成员相对路径清单

  const mixedFlag = buildUnitSample(baseRaw({ mixedBatch: true, singleCase: true, scenarios: ['home', 'supermarket'] }));
  assert.equal(mixedFlag.mixedBatch, true);
  assert.equal(mixedFlag.caseBreakdown, null);

  // 独占单案例且时间边界完整才允许 caseBreakdown
  const singleOk = buildUnitSample(baseRaw({ files: ['game-client/tests/e2e/a.spec.ts'], singleCase: true }));
  assert.equal(singleOk.mixedBatch, false);
  assert.notEqual(singleOk.caseBreakdown, null);
  const singleIncomplete = buildUnitSample(baseRaw({ files: ['game-client/tests/e2e/a.spec.ts'], singleCase: true, timeBoundaryComplete: false }));
  assert.equal(singleIncomplete.caseBreakdown, null);

  // 缺失核心指标：coreSeconds 为 null、sampleMissing=true、不可学习且原因为 sampleMissing
  const missing = buildUnitSample(baseRaw({ cpuUserMs: undefined, cpuKernelMs: undefined }));
  assert.equal(missing.coreSeconds, null);
  assert.equal(missing.avgCpuPercent, null);
  assert.equal(missing.peakCpuPercent, null);
  assert.equal(missing.sampleMissing, true);
  assert.deepEqual(missing.processBreakdown, nullBreakdown);
  const verdict = evaluateLearnability(missing);
  assert.equal(verdict.learnable, false);
  assert.ok(verdict.reasons.includes('sampleMissing'));
});

test('A-05: 排除规则逐项（复用/取消/重试/诊断/超时/缺样/硬件变/异常重叠/输入变/强限流）与吞吐回退统计', async (t) => {
  const cases = [
    [{ reused: true }, 'reused'],
    [{ cancelled: true }, 'cancelled'],
    [{ result: 'cancelled' }, 'cancelled'],
    [{ status: 'cancelled' }, 'cancelled'],
    [{ retry: true }, 'retry'],
    [{ diagnostic: true }, 'diagnostic'],
    [{ timeout: true }, 'timeout'],
    [{ sampleMissing: true }, 'sampleMissing'],
    [{ cpuUserMs: undefined, cpuKernelMs: undefined, wallMs: 0 }, 'sampleMissing'],
    [{ logicalCpus: 0 }, 'sampleMissing'],
    [{ hardwareChanged: true }, 'hardwareChanged'],
    [{ abnormalOverlap: true }, 'abnormalOverlap'],
    [{ concurrencyTier: 0 }, 'abnormalOverlap'],
    [{ concurrencyTier: undefined, concurrency: undefined }, 'abnormalOverlap'],
    [{ concurrencyTier: 2.5 }, 'abnormalOverlap'],
    [{ inputChanged: true }, 'inputChanged'],
    [{ throttledSeconds: 12, validSeconds: 100, waitingLoad: undefined }, 'throttled'],
  ];
  for (const [patch, reason] of cases) {
    const sample = buildUnitSample(baseRaw(patch));
    const verdict = evaluateLearnability(sample);
    assert.equal(verdict.learnable, false, `${reason} 应被排除`);
    assert.ok(verdict.reasons.includes(reason), `${reason} 不在 reasons: ${verdict.reasons.join(',')}`);
  }

  const clean = evaluateLearnability(buildUnitSample(baseRaw()));
  assert.deepEqual(clean, { learnable: true, reasons: [], throttled: false });

  // 强限流边界：>=10% 且 waitingLoad !== false 才算强限流；无等待负载不算
  assert.equal(evaluateLearnability(buildUnitSample(baseRaw({ throttledSeconds: 10, validSeconds: 100 }))).throttled, true);
  const noWait = evaluateLearnability(buildUnitSample(baseRaw({ throttledSeconds: 30, validSeconds: 100, waitingLoad: false })));
  assert.equal(noWait.throttled, false);
  assert.equal(noWait.learnable, true);

  // 持久化：被排除样本不进 EMA；强限流进 penalties；重复回放同一排除样本不重复加审计/penalties
  const dir = tempDir(t);
  let clock = Date.UTC(2026, 11, 24, 8);
  const history = createResourceHistory({ dir, now: () => clock });
  const keyInput = { hardwareKey: 'hw-A', category: 'e2e', unitSignature: 'e2e-batch:n=1:static', concurrencyTier: 1 };
  const k = keyOf(keyInput);

  const first = await history.record(baseRaw({ wallMs: 20_000, cpuUserMs: 30_000, cpuKernelMs: 2_000 })); // 20s、32 核秒 -> 20%
  assert.equal(first.recorded, true);
  assert.equal(first.coldStarted, false);

  // 非强限流的排除样本走 excludedCounts 审计但不进 penalties；强限流单独由下方 throttleRaw 入 penalties（避免重复计数）
  const nonThrottleCases = cases.filter(([, reason]) => reason !== 'throttled');
  for (let i = 0; i < nonThrottleCases.length; i++) {
    clock += 1000;
    const res = await history.record(baseRaw({ ...nonThrottleCases[i][0], executedRunId: `bad-${i}`, unitId: `bad-unit-${i}` }));
    assert.equal(res.recorded, false);
    assert.ok(res.reasons.length >= 1);
  }

  clock += 1000;
  const throttleRaw = baseRaw({
    executedRunId: 'run-throttled', unitId: 'unit-throttled', wallMs: 60_000,
    throttledSeconds: 20, validSeconds: 100, waitingLoad: true,
  });
  const throttledRes = await history.record(throttleRaw);
  assert.equal(throttledRes.recorded, false);
  assert.equal(throttledRes.reason, 'throttled');
  assert.equal(throttledRes.throttled, true);

  // 重放同一条强限流样本：duplicate，penalties 与 excludedCounts 都不再涨（seenIds 生效）
  const replay = await history.record(throttleRaw);
  assert.equal(replay.recorded, false);
  assert.equal(replay.reason, 'duplicate');

  const summary = history.summary();
  const row = summary.keys.find((item) => item.key === k);
  assert.equal(row.countTotal, 1);
  assert.equal(row.samples, 1);
  assert.equal(row.durationEma, 20);
  assert.equal(row.cpuEma, 20);
  assert.equal(summary.penalties['m1|e2e|1'].count, 1);
  assert.equal(summary.penalties['m1|e2e|1'].totalThrottledMs, 20_000);
  assert.equal(summary.penalties['m1|e2e|1'].totalWallMs, 60_000);
  assert.equal(summary.excludedCounts.throttled, 1);
  assert.equal(history.auditSnapshot().seenCount, nonThrottleCases.length + 2); // 1 健康 + 15 非限流排除 + 1 强限流（重放不加）
});

test('A-05: 多子进程聚合 + 重复 executedRunId+unitId+attempt 入样为 0（countTotal 与 EMA 不变）', async (t) => {
  const dir = tempDir(t);
  let clock = Date.UTC(2026, 11, 24, 9);
  const history = createResourceHistory({ dir, now: () => clock });
  const keyInput = { hardwareKey: 'hw-A', category: 'tooling', unitSignature: 'tooling:n=5-10', concurrencyTier: 1 };
  const k = keyOf(keyInput);

  // 父 Job 整组 400 核秒不取，只取 3 个叶子命令合计 114 核秒
  const leafCore = sumLeafCoreSeconds([
    { cpuUserMs: 20_000, cpuKernelMs: 10_000 }, // 30
    { cpuUserMs: 30_000, cpuKernelMs: 10_000 }, // 40
    { cpuUserMs: 40_000, cpuKernelMs: 4_000 }, // 44
  ]);
  assert.equal(leafCore, 114);

  const raw = baseRaw({
    executedRunId: 'run-dedupe', unitId: 'unit-dedupe', attempt: 1,
    category: 'tooling', unitSignature: 'tooling:n=5-10',
    cpuUserMs: undefined, cpuKernelMs: undefined, cpuCoreSeconds: leafCore,
    wallMs: 60_000, logicalCpus: 8,
  });
  const r1 = await history.record(raw);
  assert.equal(r1.recorded, true);
  assert.equal(r1.countTotal, 1);
  // avgCpuPercent = 100 × 114 / (60 × 8) = 23.75
  assert.ok(Math.abs(history.predict({ ...keyInput }).cpuPercent - 23.75) < 1e-9);

  clock += 1000;
  const dup2 = await history.record(raw);
  assert.equal(dup2.recorded, false);
  assert.equal(dup2.reason, 'duplicate');
  assert.equal(dup2.duplicateCountIncremented, true);

  // 即便第二次带了完全不同的耗时与核秒，只要三元组相同就不入样
  const dup3 = await history.record({ ...raw, wallMs: 999_000, cpuCoreSeconds: 999 });
  assert.equal(dup3.recorded, false);

  const row = history.summary().keys.find((item) => item.key === k);
  assert.equal(row.samples, 1);
  assert.equal(row.countTotal, 1);
  assert.equal(row.durationEma, 60); // 仍是 60 秒（没被 999 秒污染）
  assert.ok(Math.abs(row.cpuEma - 23.75) < 1e-9);
  assert.equal(history.auditSnapshot().seenCount, 1);
});

test('A-06: 0 / 1–2 / ≥3 条样本来源切换、EMA(20,30,40)=28.1、P90=40 与持久化重载', async (t) => {
  const dir = tempDir(t);
  let clock = Date.UTC(2026, 11, 24, 10);
  const history = createResourceHistory({ dir, machineId: 'fifth-pc', now: () => clock });
  const probe = { hardwareKey: 'hw-fifth', category: 'game-unit', unitSignature: 'game-unit:n=2-4', concurrencyTier: 1 };
  const k = keyOf(probe);

  // 0 条样本（全新机器全新类别，连同类也没有）-> 单路探测 probe
  const cold = history.predict({ ...probe, fallbackSeconds: 33 });
  assert.equal(cold.known, false);
  assert.equal(cold.source, 'probe');
  assert.equal(cold.samples, 0);
  assert.equal(cold.seconds, 33); // 时间缺样用 fallbackSeconds
  assert.equal(cold.cpuPercent, DEFAULT_SCHEDULER_POLICY.predict.probeCpuPercent['game-unit']); // 30
  assert.equal(cold.memMb, DEFAULT_SCHEDULER_POLICY.memory.otherReserveMb); // 1024（非浏览器类）
  assert.equal(history.predict({ ...probe, category: 'e2e' }).memMb, 2048); // 浏览器类 2048

  // 第 1 条：20 秒、CPU 20%（32 核秒 / (20s×8) = 20%）、驻留 100 MiB
  const r1 = await history.record(baseRaw({
    executedRunId: 'ema-1', unitId: 'ema-unit', category: 'game-unit', unitSignature: probe.unitSignature, hardwareKey: probe.hardwareKey,
    machineId: 'fifth-pc', wallMs: 20_000, cpuUserMs: 30_000, cpuKernelMs: 2_000, residentMemDeltaMb: 100,
  }));
  assert.equal(r1.recorded, true);
  const p1 = history.predict({ ...probe, fallbackSeconds: 33 });
  assert.equal(p1.source, 'key+category');
  assert.equal(p1.known, true);
  assert.equal(p1.samples, 1);
  assert.equal(p1.seconds, 20); // 首样本初始化 EMA = 20
  assert.equal(p1.cpuPercent, 20);
  assert.equal(p1.memMb, 512); // max(100×1.2, 512) = 512 下限

  // 第 2 条：30 秒、CPU 40%（96 核秒 / (30s×8)）、驻留 500 MiB -> EMA = 0.3×30 + 0.7×20 = 23
  clock += 1000;
  await history.record(baseRaw({
    executedRunId: 'ema-2', unitId: 'ema-unit', category: 'game-unit', unitSignature: probe.unitSignature, hardwareKey: probe.hardwareKey,
    machineId: 'fifth-pc', wallMs: 30_000, cpuUserMs: 90_000, cpuKernelMs: 6_000, residentMemDeltaMb: 500,
  }));
  const p2 = history.predict({ ...probe, fallbackSeconds: 33 });
  assert.equal(p2.source, 'key+category');
  assert.equal(p2.samples, 2);
  assert.ok(Math.abs(p2.seconds - 23) < 1e-9, `2 条 EMA 应 23，实际 ${p2.seconds}`);
  assert.equal(p2.cpuPercent, 40); // 2 条 CPU [20,40] -> P90=40, EMA=26 -> max=40
  assert.equal(p2.memMb, 600); // max(P90=500 与 EMA=220 的较大者=500 × 1.2, 512) = 600

  // 第 3 条：40 秒、CPU 60%（192 核秒 / (40s×8)）-> EMA = 0.3×40 + 0.7×23 = 28.1，时长 P90 = 40
  clock += 1000;
  await history.record(baseRaw({
    executedRunId: 'ema-3', unitId: 'ema-unit', category: 'game-unit', unitSignature: probe.unitSignature, hardwareKey: probe.hardwareKey,
    machineId: 'fifth-pc', wallMs: 40_000, cpuUserMs: 180_000, cpuKernelMs: 12_000, residentMemDeltaMb: 200,
  }));
  const p3 = history.predict({ ...probe, fallbackSeconds: 33 });
  assert.equal(p3.source, 'key');
  assert.equal(p3.known, true);
  assert.equal(p3.samples, 3);
  assert.ok(Math.abs(p3.seconds - 28.1) < 1e-9, `3 条时长 EMA 应 28.1，实际 ${p3.seconds}`);
  assert.equal(p3.cpuPercent, 60); // max(P90=60, EMA=36.2) = 60

  const row = history.summary().keys.find((item) => item.key === k);
  assert.ok(Math.abs(row.durationEma - 28.1) < 1e-9);
  assert.equal(row.durationP90, 40);
  assert.equal(row.countTotal, 3);

  // 重新打开同目录实例：历史已原子落盘，新实例直接读到 3 条同键样本
  const reopened = createResourceHistory({ dir, machineId: 'fifth-pc', now: () => clock });
  const rePred = reopened.predict({ ...probe, fallbackSeconds: 33 });
  assert.equal(rePred.source, 'key');
  assert.ok(Math.abs(rePred.seconds - 28.1) < 1e-9);

  // max(P90, EMA) 验证：10 个样本前 9 个是 10，第 10 个是 100 -> P90 第 9 项 = 10，EMA 被尾部拉高到 37 -> 取 max = 37
  const skewModel = { samples: [...Array(9).fill(10), 100].map((cpuPercent, i) => ({ cpuPercent, finishedAtMs: i + 1, durationSeconds: 1, coreSeconds: 1, wallMs: 1000 })) };
  assert.equal(quantileSorted(skewModel.samples.map((s) => s.cpuPercent), 0.9), 10);
  assert.ok(Math.abs(conservativeOf(skewModel, 'cpuPercent') - 37) < 1e-9);
});

test('A-06: 1–2 条取本键与同类更保守资源值（时长仍取本键 EMA）、零样本借同类、换硬件与过期不复用旧档', async (t) => {
  const dir2 = tempDir(t, 'xw-res-history-cat-');
  let clock = Date.UTC(2026, 11, 24, 11);
  const h = createResourceHistory({ dir: dir2, machineId: 'm1', now: () => clock });

  for (const [i, cpu] of [50, 60, 70].entries()) {
    clock += 1000;
    // coreSeconds = (cpuPercent/100) × wallSeconds(50) × logicalCpus(8) = cpu × 4 核秒
    await h.record(baseRaw({
      executedRunId: `heavy-${i}`, unitId: `heavy-${i}`, unitSignature: 'sig-heavy',
      wallMs: 50_000, cpuUserMs: undefined, cpuKernelMs: undefined, cpuCoreSeconds: cpu * 4,
    }));
  }

  // 目标轻键 1 条：CPU 10%（10s × 8 核 × 10% = 8 核秒），时长 10 秒
  clock += 1000;
  await h.record(baseRaw({
    executedRunId: 'light-0', unitId: 'light-0', unitSignature: 'sig-light',
    wallMs: 10_000, cpuUserMs: undefined, cpuKernelMs: undefined, cpuCoreSeconds: 8, residentMemDeltaMb: 100,
  }));

  const light = h.predict({ hardwareKey: 'hw-A', category: 'e2e', unitSignature: 'sig-light', concurrencyTier: 1, fallbackSeconds: 99 });
  assert.equal(light.source, 'key+category');
  assert.equal(light.samples, 1);
  // 本键 CPU 10，同类 4 条 [50,60,70,10] P90=70、EMA≈43.67 -> 更保守取 70
  assert.equal(light.cpuPercent, 70);
  // 时长取本键 EMA（10 秒），不取同类 50 秒
  assert.equal(light.seconds, 10);

  // 零本键样本退到同机同类
  const unseen = h.predict({ hardwareKey: 'hw-A', category: 'e2e', unitSignature: 'sig-unseen', concurrencyTier: 1 });
  assert.equal(unseen.source, 'category');
  assert.equal(unseen.known, true);
  assert.equal(unseen.samples, 0);
  assert.equal(unseen.cpuPercent, 70);

  // 换硬件指纹 hw-B：键与同类（均 hw-A）都不复用 -> 单路探测
  const newHw = h.predict({ hardwareKey: 'hw-B', category: 'e2e', unitSignature: 'sig-light', concurrencyTier: 1 });
  assert.equal(newHw.source, 'probe');
  assert.equal(newHw.known, false);
  assert.equal(newHw.samples, 0);

  // 30 天保留期：clock 前进 31 天后旧样本过期，predict 立即不再复用（无需先写入）
  clock += 31 * 86_400_000;
  const expired = h.predict({ hardwareKey: 'hw-A', category: 'e2e', unitSignature: 'sig-light', concurrencyTier: 1 });
  assert.equal(expired.source, 'probe');
  assert.equal(expired.samples, 0);

  // 写入新样本触发物理清理：只保留新样本
  const afterPrune = await h.record(baseRaw({
    executedRunId: 'after-expiry', unitId: 'after-expiry', unitSignature: 'sig-light', hardwareKey: 'hw-A',
    wallMs: 12_000, cpuUserMs: 12_000, cpuKernelMs: 0,
  }));
  assert.equal(afterPrune.recorded, true);
  assert.equal(afterPrune.samples, 1);
  assert.equal(afterPrune.countTotal, 1); // 旧条目已随保留期清空并冷启动新条目
});

test('A-06: 单键损坏局部冷启动（sanitizeResourceStore 纯函数 + 磁盘恢复）与整文件损坏冷启动', async (t) => {
  const dir = tempDir(t);
  let clock = Date.UTC(2026, 11, 24, 12);
  const history = createResourceHistory({ dir, machineId: 'm1', now: () => clock });
  const base = { machineId: 'm1', hardwareKey: 'hw-A', category: 'server-unit', concurrencyTier: 1 };
  const keyA = keyOf({ ...base, unitSignature: 'server-unit:n=1' });
  const keyB = keyOf({ ...base, unitSignature: 'server-unit:n=2-4' });

  for (let i = 0; i < 2; i++) {
    clock += 1000;
    await history.record(baseRaw({
      ...base, executedRunId: `a-${i}`, unitId: 'ua', unitSignature: 'server-unit:n=1',
      wallMs: 10_000, cpuUserMs: 10_000, cpuKernelMs: 0,
    }));
    clock += 1000;
    await history.record(baseRaw({
      ...base, executedRunId: `b-${i}`, unitId: 'ub', unitSignature: 'server-unit:n=2-4',
      wallMs: 30_000, cpuUserMs: 30_000, cpuKernelMs: 0,
    }));
  }

  const onDisk = JSON.parse(readFileSync(join(dir, 'resource-history.json'), 'utf8'));

  // 1) samples 非数组 -> 只隔离 keyA
  const bad1 = structuredClone(onDisk);
  bad1.entries[keyA].samples = 'not-an-array';
  const s1 = sanitizeResourceStore(bad1, DEFAULT_SCHEDULER_POLICY);
  assert.equal(s1.coldStarted, false);
  assert.equal(s1.store.entries[keyA], undefined);
  assert.ok(s1.store.quarantinedKeys[keyA]?.reason);
  assert.ok(s1.quarantinedKeys[keyA]);
  assert.deepEqual(s1.newlyQuarantined, [keyA]);
  assert.equal(s1.store.entries[keyB].samples.length, 2);
  const catModel = s1.store.categoryModels[`m1|server-unit`];
  assert.ok(catModel.samples.length > 0);
  assert.ok(catModel.samples.every((s) => s.key !== keyA), '损坏键样本不得残留在同类模型');
  assert.ok(catModel.samples.some((s) => s.key === keyB), '健康键同类样本保留');

  // 2) 含非法数值（负 wallMs / 字符串核秒 / null 元素）-> 局部隔离该键，不波及其他键
  for (const brokenSamples of [
    [{ id: 'x', wallMs: -1, coreSeconds: 2, finishedAtMs: clock }],
    [{ id: 'x', wallMs: 1000, coreSeconds: 'bad', finishedAtMs: clock }],
    [null],
  ]) {
    const bad = structuredClone(onDisk);
    bad.entries[keyB].samples = brokenSamples;
    const res = sanitizeResourceStore(bad, DEFAULT_SCHEDULER_POLICY);
    assert.equal(res.coldStarted, false);
    assert.equal(res.store.entries[keyB], undefined);
    assert.ok(res.store.quarantinedKeys[keyB]);
    assert.equal(res.store.entries[keyA].samples.length, 2);
  }

  // 3) 根结构损坏 -> 整库冷启动 coldStarted=true
  assert.equal(sanitizeResourceStore({ schemaVersion: 99, entries: {} }).coldStarted, true);
  assert.equal(sanitizeResourceStore({ entries: 'broken' }).coldStarted, true);
  assert.equal(sanitizeResourceStore(undefined).coldStarted, false);

  // 4) 磁盘上损坏单个键后再 record：坏键局部冷启动重建并解除隔离，好键原样保留
  const corruptOne = structuredClone(onDisk);
  corruptOne.entries[keyA].samples = [{ wallMs: null, coreSeconds: -3 }];
  writeFileSync(join(dir, 'resource-history.json'), JSON.stringify(corruptOne), 'utf8');
  clock += 1000;
  const recA = await history.record(baseRaw({
    ...base, executedRunId: 'a-new', unitId: 'ua-new', unitSignature: 'server-unit:n=1', wallMs: 12_000, cpuUserMs: 12_000, cpuKernelMs: 0,
  }));
  assert.equal(recA.recorded, true);
  assert.equal(recA.coldStarted, false); // 整库未冷启动，只有 keyA 局部冷启动
  assert.deepEqual(recA.quarantinedKeys, [keyA]);
  assert.deepEqual(history.summary().quarantinedKeys, []); // 新健康样本落盘后该键恢复学习
  assert.ok(Math.abs(history.predict({ ...base, unitSignature: 'server-unit:n=1' }).seconds - 12) < 1e-9);
  assert.equal(history.predict({ ...base, unitSignature: 'server-unit:n=2-4' }).samples, 2);

  // 5) 整文件 JSON 语法损坏 -> 隔离损坏文件并整库冷启动，不抛崩调用方
  writeFileSync(join(dir, 'resource-history.json'), '{ broken json !!!', 'utf8');
  clock += 1000;
  const afterCorrupt = await history.record(baseRaw({
    ...base, executedRunId: 'fresh-after-json-corrupt', unitId: 'u-fresh', unitSignature: 'server-unit:n=1',
  }));
  assert.equal(afterCorrupt.recorded, true);
  assert.equal(afterCorrupt.coldStarted, true);
  assert.equal(history.coldStarted, true);
  const corruptFiles = readdirSync(dir).filter((name) => name.startsWith('resource-history.corrupt.'));
  assert.ok(corruptFiles.length >= 1, '损坏原文件应改名保留供审查');
  const newStore = JSON.parse(readFileSync(join(dir, 'resource-history.json'), 'utf8'));
  assert.equal(newStore.schemaVersion, 1);
  assert.equal(Object.keys(newStore.entries).length, 1);
});

test('A-05/A-06 安全：样本签名与文件清单不落用户绝对目录或原始命令行', () => {
  const sample = buildUnitSample(baseRaw({
    unitSignature: 'C:\\Users\\SecretPerson\\proj\\x.spec.ts',
    files: ['C:\\Users\\SecretPerson\\proj\\a.spec.ts', '/home/SecretPerson/x/b.spec.ts'],
    commandLine: 'node secret-token-abc --token=super-secret',
    token: 'super-secret',
  }));
  const serialized = JSON.stringify(sample);
  assert.ok(!serialized.includes('SecretPerson'), serialized);
  assert.ok(!serialized.includes('super-secret'), serialized);
  assert.ok(!('commandLine' in sample) && !('token' in sample));
});
