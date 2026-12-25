import assert from 'node:assert/strict';
import test from 'node:test';
import { machineTimings, seconds, timingLines, timingSummary } from '../timing.mjs';

const T0 = Date.parse('2026-12-18T02:00:00.000Z');
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString();
const phase = (id, start, end, extra = {}) => ({ id, status: 'passed', durationMs: (end - start) * 60_000, units: [], timing: { startedAt: at(start), finishedAt: at(end), wallMs: (end - start) * 60_000, maxConcurrency: 1, isolatedRetries: 0, reassigned: 0 }, ...extra });

test('timingSummary unions overlapping phases instead of adding them and separates queue, busy and idle time', () => {
  const report = {
    durationMs: 30 * 60_000, queueWaitMs: 2 * 60_000, concurrency: { workers: 2, source: 'auto' },
    phases: [
      phase('game-unit', 0, 2),
      // 两个单元同时跑（0–10 分、5–15 分）：占机器的是 15 分钟，不是 20
      phase('game-e2e', 0, 15, { units: [{ key: 'game-e2e#batch0', kind: 'batch', files: ['a'], startedAt: at(0), finishedAt: at(10), durationMs: 600_000 },
        { key: 'game-e2e#batch1', kind: 'batch', files: ['b'], startedAt: at(5), finishedAt: at(15), durationMs: 600_000 }], timing: { startedAt: at(0), finishedAt: at(15), wallMs: 15 * 60_000, maxConcurrency: 2, isolatedRetries: 1, reassigned: 0 } }),
      phase('game-e2e-2', 20, 25),
    ],
  };
  const summary = timingSummary(report);
  assert.deepEqual([summary.wallMs, summary.queueWaitMs, summary.busyMs, summary.spanMs, summary.idleMs], [30, 2, 20, 25, 5].map((minutes) => minutes * 60_000));
  assert.equal(summary.maxConcurrency, 2);
  assert.equal(summary.isolatedRetries, 1);
  assert.equal(summary.units.length, 2, 'units are listed once, across phases');
  assert.equal(summary.phases.length, 3);
});

test('timingSummary leaves out phases that were reused from an earlier run and copes with reports without timing', () => {
  const reused = { durationMs: 60_000, phases: [{ id: 'game-e2e', reused: 'earlier', status: 'passed', timing: { startedAt: at(0), finishedAt: at(50) } }] };
  const summary = timingSummary(reused);
  assert.deepEqual([summary.busyMs, summary.spanMs, summary.idleMs, summary.lastEnd], [0, null, null, null]);
  assert.equal(summary.wallMs, 60_000, 'wall still comes from the report');
  assert.deepEqual(timingSummary(null).phases, []);
  assert.equal(timingSummary({}).wallMs, null);
});

test('machineTimings shows how long each machine waited for the slowest one', () => {
  const local = { durationMs: 30 * 60_000, queueWaitMs: 0, concurrency: { workers: 2, source: 'auto' }, phases: [phase('a', 0, 10), phase('b', 15, 25)] };
  const server = { durationMs: 62 * 60_000, queueWaitMs: 2 * 60_000, concurrency: { workers: 1, source: 'machine-config' }, phases: [phase('a', 4, 60, { timing: { startedAt: at(4), finishedAt: at(60), maxConcurrency: 1, reassigned: 2 } })] };
  const timing = machineTimings([{ machine: 'local', report: local }, { machine: '测试服1', report: server }], { startedAt: at(0), finishedAt: at(61) });
  assert.equal(timing.slowest, '测试服1');
  assert.equal(timing.wallMs, 61 * 60_000);
  assert.equal(timing.machineBusyMs, (20 + 56) * 60_000);
  assert.equal(timing.idleMs, 5 * 60_000, 'local idles 5 min between phases; the server has no gap (its 2 min queue wait is reported separately)');
  assert.equal(timing.idleWhileSlowestMs, 35 * 60_000, 'only the time after a machine finished and before the slowest one did');
  const [localRow, serverRow] = timing.machines;
  assert.deepEqual([localRow.busyMs, localRow.idleMs, localRow.idleWhileSlowestMs, localRow.workers, localRow.segments], [20, 5, 35].map((minutes) => minutes * 60_000).concat([2, 1]));
  assert.deepEqual([serverRow.queueWaitMs, serverRow.idleMs, serverRow.idleWhileSlowestMs, serverRow.concurrencySource, serverRow.reassigned], [2 * 60_000, 0, 0, 'machine-config', 2]);
  // 同一台机器的两段（挪过来再跑的那一段也是一份报告）合成一行
  const twice = machineTimings([{ machine: 'local', report: { phases: [phase('a', 0, 10)] } }, { machine: 'local', report: { phases: [phase('b', 12, 20)] } }]);
  assert.equal(twice.machines.length, 1);
  assert.deepEqual([twice.machines[0].segments, twice.machines[0].busyMs, twice.machines[0].idleMs], [2, 18 * 60_000, 2 * 60_000]);
});

test('timingLines and seconds render the numbers a person reads at the end of a run', () => {
  assert.equal(seconds(null), '—');
  assert.equal(seconds(45_000), '45 秒');
  assert.equal(seconds(12.5 * 60_000), '12.5 分钟');
  assert.equal(seconds(3 * 3_600_000 + 4 * 60_000), '3 小时 4 分');
  const timing = machineTimings([{ machine: 'local', report: { durationMs: 30 * 60_000, concurrency: { workers: 2 }, phases: [phase('a', 0, 10), phase('b', 15, 25)] } },
    { machine: '测试服1', report: { durationMs: 62 * 60_000, phases: [phase('a', 4, 60)] } }]);
  const lines = timingLines(timing, { nameOf: (machine) => (machine === 'local' ? '本机' : machine) });
  assert.equal(lines.length, 2);
  assert.match(lines[0], /本机\s+忙 20\.0 分钟 · 闲 5\.0 分钟（其中 35\.0 分钟 是等最慢的那台） · 并发 2/);
  assert.match(lines[1], /测试服1\s+忙 56\.0 分钟 · 闲 0 秒/);
  assert.doesNotMatch(lines[1], /等最慢的那台/, 'the slowest machine did not wait for itself');
  assert.deepEqual(timingLines(null), []);
});


import { buildResourceUsageReport } from '../timing.mjs';
import { DEFAULT_SCHEDULER_POLICY as A14_POLICY, canonicalJson as a14Canonical } from '../scheduler-policy.mjs';

test('A-14 buildResourceUsageReport: 20-item rankings, tie order, null metrics coverage, reused/child/duplicate excluded, retry kept', () => {
  const approx = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, a + ' ≈ ' + b);
  const ok = () => {};
  const canonicalJson = a14Canonical;
  const policy = { DEFAULT_SCHEDULER_POLICY: A14_POLICY };
  const timing = { buildResourceUsageReport };

  const T0 = 1_700_000_000_000;
  const core = [150, 120, 120, 95.5, 88, 80, 80, 74, 70, 66, 60, 55, 50, 48, 45, 40, 36, 33, 30, 27, 24, 21];
  const peak = [95, 92, 88, 88, 85, 80, 78, 76, 74, 72, 70, 68, 66, 64, 62, 60, 58, 56, 54, 52, 50, 48];
  const avg = [70, 65, 63, 60, 58, 56, 54, 52, 50, 48, 46, 44, 42, 40, 38, 36, 34, 32, 30, 28, 26, 24];
  const records = [];
  core.forEach((coreSeconds, i) => records.push({
    unitId: `gj-${String(i).padStart(2, '0')}`, machineId: 'gj-pc', category: 'e2e', status: 'passed', attempt: i === 3 || i === 7 ? 2 : 1,
    startedAtMs: T0 + Math.floor(i / 2) * 60_000, finishedAtMs: T0 + Math.floor(i / 2) * 60_000 + 60_000, wallMs: 60_000,
    coreSeconds, avgCpuPercent: avg[i], peakCpuPercent: peak[i], queueWaitMs: 1000 + i * 100, predictedSeconds: 55,
  }));
  records.push({ unitId: 'gj-null-a', machineId: 'gj-pc', category: 'e2e', status: 'passed', wallMs: 60_000, coreSeconds: 40, avgCpuPercent: 20, peakCpuPercent: null });
  records.push({ unitId: 'gj-null-b', machineId: 'gj-pc', category: 'e2e', status: 'failed', code: 1, wallMs: 30_000, coreSeconds: null, avgCpuPercent: null, peakCpuPercent: null });
  records.push({ unitId: 'gj-reused-a', machineId: 'gj-pc', category: 'e2e', status: 'passed', reused: true, wallMs: 60_000, coreSeconds: 999, avgCpuPercent: 50, peakCpuPercent: 99 });
  records.push({ unitId: 'gj-reused-b', machineId: 'gj-pc', category: 'e2e', status: 'reused', wallMs: 30_000, coreSeconds: 999 });
  records.push({ ...records[0] }); // 同帧重复：去重
  records.push({ unitId: 'gj-child', machineId: 'gj-pc', category: 'e2e', isChildMetric: true, wallMs: 60_000, coreSeconds: 500, peakCpuPercent: 99, avgCpuPercent: 99 });
  records.push({ unitId: 'xsy-0', machineId: 'xsy-pc', category: 'e2e', status: 'passed', wallMs: 60_000, coreSeconds: 100, avgCpuPercent: 50, peakCpuPercent: 90 });
  records.push({ unitId: 'xsy-1', machineId: 'xsy-pc', category: 'e2e', status: 'passed', wallMs: 60_000, coreSeconds: 90, avgCpuPercent: 45, peakCpuPercent: 85 });
  records.push({ unitId: 'xsy-2', machineId: 'xsy-pc', category: 'e2e', status: 'passed', wallMs: 60_000, avgCpuPercent: 30, peakCpuPercent: 60 }); // 反推核秒 = 0.3*60*8 = 144
  records.push({ unitId: 'xsy-3', machineId: 'xsy-pc', category: 'e2e', status: 'failed', code: 1, wallMs: 40_000, cpuUserMs: 30_000, cpuKernelMs: 18_000, peakCpuPercent: 70 }); // 48 核秒
  records.push({ unitId: 'xsy-4', machineId: 'xsy-pc', category: 'dynamic-frame', status: 'passed', wallMs: 120_000, coreSeconds: 70, avgCpuPercent: 40, peakCpuPercent: 80, throttleMs: 5000, retry: true });
  records.push({ unitId: 'anz-0', machineId: 'anzhi-pc', category: 'dynamic-frame', status: 'passed', startedAtMs: T0, finishedAtMs: T0 + 60_000, wallMs: 60_000, coreSeconds: 30, avgCpuPercent: 12, peakCpuPercent: 50 });
  records.push({ unitId: 'anz-1', machineId: 'anzhi-pc', category: 'dynamic-frame', status: 'passed', startedAtMs: T0 + 20_000, finishedAtMs: T0 + 80_000, wallMs: 60_000, coreSeconds: 40, avgCpuPercent: 15, peakCpuPercent: 55 });
  const machineReports = { 'gj-pc': { logicalCpus: 8, totalMemMb: 16_000 }, 'xsy-pc': { logicalCpus: 8, totalMemMb: 20_000 }, 'anzhi-pc': { logicalCpus: 4 } };
  const report = timing.buildResourceUsageReport({ machineReports, unitRecords: records, decisionsSummary: { rollbackReasons: ['throughput-fallback'] } });
  const again = timing.buildResourceUsageReport({ machineReports, unitRecords: records, decisionsSummary: { rollbackReasons: ['throughput-fallback'] } });
  assert.equal(canonicalJson(report), canonicalJson(again));
  ok('deterministic');
  // 三榜
  const gj = report.machines['gj-pc'];
  for (const [list, field] of [['cpuPeakTop20', 'peakCpuPercent'], ['cpuAverageTop20', 'avgCpuPercent'], ['coreSecondsTop20', 'coreSeconds']]) {
    const cat = gj.categories.e2e[list];
    assert.equal(cat.length, 20, `${list} 20 rows`);
    assert.equal(gj.top20[list].length, 20, `${list} machine-level 20 rows`);
    for (let i = 1; i < cat.length; i++) {
      assert.ok(cat[i - 1].value >= cat[i].value, `${list} descending`);
      if (cat[i - 1].value === cat[i].value) assert.ok(String(cat[i - 1].unitId) < String(cat[i].unitId) || (cat[i - 1].unitId === cat[i].unitId && cat[i - 1].attempt <= cat[i].attempt), `${list} tie order`);
    }
    assert.ok(cat.every((row) => row.machineId === 'gj-pc' && row.category === 'e2e' && Number.isFinite(row.value) && row.durationMs === 60_000));
  }
  assert.deepEqual(gj.categories.e2e.cpuPeakTop20.slice(0, 4).map((row) => [row.unitId, row.attempt, row.value]), [['gj-00', 1, 95], ['gj-01', 1, 92], ['gj-02', 1, 88], ['gj-03', 2, 88]]);
  assert.deepEqual(gj.categories.e2e.coreSecondsTop20.slice(0, 7).map((row) => [row.unitId, row.value]), [['gj-00', 150], ['gj-01', 120], ['gj-02', 120], ['gj-03', 95.5], ['gj-04', 88], ['gj-05', 80], ['gj-06', 80]]);
  assert.equal(gj.categories.e2e.cpuPeakTop20.at(-1).value, 52);
  assert.ok(!gj.categories.e2e.cpuPeakTop20.some((row) => row.unitId === 'gj-20' || row.unitId === 'gj-21'), 'beyond 20 cut');
  ok('rankings');
  // 缺指标与 reused
  assert.ok(!gj.categories.e2e.cpuPeakTop20.some((row) => row.unitId === 'gj-null-a' || row.unitId === 'gj-null-b'), 'null peak not ranked');
  assert.equal(report.coverage.missingMetrics.cpuPeak, 2);
  assert.equal(report.coverage.missingMetricsCount, 2);
  assert.equal(report.coverage.reusedRecords, 2);
  assert.equal(report.coverage.duplicateRecordsDropped, 1);
  assert.equal(report.coverage.childMetricRows, 1);
  assert.equal(report.coverage.executedRecords, 31);
  assert.equal(report.coverage.measuredRecords, 30);
  approx(report.coverage.sampledRatio, 30 / 31, 1e-4);
  assert.equal(report.coverage.coveragePercent, 96.8);
  assert.equal(report.reusedUnits, 2);
  // 核秒累计：重试计入、复用不计入、子指标不计入、重复帧不计入
  const expected = [...core, 40].reduce((s, v) => s + v, 0) + 100 + 90 + 144 + 48 + 70 + 30 + 40;
  approx(report.totalCoreSeconds, expected);
  assert.ok(Math.abs(report.totalCoreSeconds - expected) < 1e-6, 'reused (999 x2) and child (500) core seconds excluded');
  assert.ok(gj.categories.e2e.coreSecondsTop20.some((row) => row.unitId === 'gj-03' && row.attempt === 2));
  approx(report.cpuCoreSecondsByMachine['xsy-pc'], 100 + 90 + 144 + 48 + 70);
  ok('core seconds / coverage');
  // 重叠区间并集 80s、并发阶梯、尾部等待
  const anz = report.machines['anzhi-pc'];
  assert.equal(anz.busyWallMs, 80_000);
  assert.equal(anz.executionSeconds, 80);
  assert.equal(anz.actualConcurrencyLadder.peakConcurrency, 2);
  assert.equal(anz.actualConcurrencyLadder.ladder.length, 2);
  assert.equal(anz.actualConcurrencyLadder.ladder[0].concurrency, 1);
  assert.equal(anz.actualConcurrencyLadder.ladder[0].seconds, 40);
  assert.equal(anz.actualConcurrencyLadder.ladder[1].concurrency, 2);
  assert.equal(anz.actualConcurrencyLadder.ladder[1].seconds, 40);
  assert.equal(anz.tailWaitSeconds, 580);
  assert.equal(gj.actualConcurrencyLadder.peakConcurrency, 2);
  assert.equal(gj.actualConcurrencyLadder.timeWeightedAvgConcurrency, 2);
  approx(anz.cpuAveragePercent, 100 * 70 / (80 * 4));
  assert.equal(report.cpuPeakPercent, null);
  ok('overlap union / ladder / tail');
  // 吞吐与偏差
  const e2e = report.throughputByCategory.e2e;
  assert.equal(e2e.completedUnits, 22 + 1 + 3);
  assert.ok(e2e.standardSecondsPerMinute > 0);
  const bias = report.predictionBias;
  assert.equal(bias.samples, 22);
  approx(bias.meanSeconds, 5);
  approx(bias.medianSeconds, 5);
  assert.equal(report.machines['xsy-pc'].throttleSeconds, 5);
  assert.equal(report.machines['xsy-pc'].retrySeconds, 120);
  assert.equal(report.machines['xsy-pc'].retryUnits, 1);
  approx(gj.queueSeconds, (22 * 1000 + 100 * (0 + 21) * 22 / 2) / 1000);
  assert.deepEqual(report.rollbackReasons, ['throughput-fallback']);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.policyVersion, policy.DEFAULT_SCHEDULER_POLICY.policyVersion);
  ok('throughput / bias / misc');

});
