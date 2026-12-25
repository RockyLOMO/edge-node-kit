import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from './support/discard.mjs';
import { dedupeParts, mergeReports, reusedParts } from '../aggregate.mjs';
import { verifyDynamicCaptureFingerprint } from '../evidence.mjs';
import { fileSamplesOfReport } from '../estimate.mjs';
import { HEALTH_STATES, createHealthTracker, resolveHealthPolicy, unitIdentity } from '../health.mjs';
import { timingBreakdown } from '../timing.mjs';

const approx = (actual, expected, eps = 0.002) => assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (±${eps})`);

test('T03b: 工具测试并发默认策略边界保持在 1..4 闭环（无 machine.json 手配份额）', async () => {
  const { DEFAULT_SCHEDULER_POLICY } = await import('../scheduler-policy.mjs');
  assert.equal(DEFAULT_SCHEDULER_POLICY.concurrency.initialToolFilesPerBatch, 1);
  assert.equal(DEFAULT_SCHEDULER_POLICY.concurrency.maxToolFilesPerBatch, 4);
  assert.equal(DEFAULT_SCHEDULER_POLICY.cpu.hardCapPercent, 70);
  assert.equal(DEFAULT_SCHEDULER_POLICY.cpu.targetPercent, 75);
});

test('T04: health state machine transitions, respects long-unit budgets, detects bounded stalls, and registers orphans', () => {
  let clock = Date.parse('2026-12-19T05:00:00.000Z');
  const policy = resolveHealthPolicy({ XW_HEALTH_PERIOD_MS: '15000', XW_HEALTH_TIMEOUT_MS: '5000', XW_HEALTH_FAILURES: '3', XW_HEALTH_GRACE_MS: '60000' });
  const health = createHealthTracker(['server-1', 'server-2'], { policy, now: () => clock });

  assert.equal(health.get('server-1').state, HEALTH_STATES.AVAILABLE);
  health.markBusy('server-1', 'running');
  assert.equal(health.get('server-1').state, HEALTH_STATES.BUSY);

  // 1st and 2nd probe failures → SUSPECT (still not UNAVAILABLE)
  health.recordProbeFailure('server-1', 'timeout 1');
  assert.equal(health.get('server-1').state, HEALTH_STATES.SUSPECT);
  health.recordProbeFailure('server-1', 'timeout 2');
  assert.equal(health.get('server-1').state, HEALTH_STATES.SUSPECT);
  // 3rd failure → UNAVAILABLE (stops receiving new work)
  health.recordProbeFailure('server-1', 'timeout 3');
  assert.equal(health.get('server-1').state, HEALTH_STATES.UNAVAILABLE);
  assert.equal(health.isAvailable('server-1'), false);

  // Orphan registered for cleanup upon recovery
  const orphan = health.recordOrphan({ machineId: 'server-1', runId: 'run-abc', markers: ['remote-run-abc.json'], reason: 'probe-failed-3x' });
  assert.equal(orphan.status, 'pending-cleanup');
  assert.equal(health.orphans.length, 1);

  // Probe recovers → RECOVERING (not prematurely AVAILABLE)
  health.recordProbeSuccess('server-1');
  assert.equal(health.get('server-1').state, HEALTH_STATES.RECOVERING);
  assert.equal(health.isAvailable('server-1'), false);

  // Bounded stall detection: long-running unit within budget is NOT falsely marked unavailable
  health.markBusy('server-2', 'running');
  const longUnit = [{ key: 'game-e2e#s0', status: 'running', startedAt: clock, seconds: 1500 }]; // budget = 1500*2+600 = 3600s
  clock += 30 * 60_000; // 30 min elapsed — still inside 60 min budget + 60s grace
  assert.equal(health.checkUnitStall('server-2', longUnit, clock).stalled, false);
  assert.equal(health.get('server-2').state, HEALTH_STATES.BUSY);

  // Exceeding budget + grace IS detected as stalled (UNAVAILABLE)
  clock += 32 * 60_000; // 62 min elapsed > 3660s deadline
  const stalled = health.checkUnitStall('server-2', longUnit, clock);
  assert.equal(stalled.stalled, true);
  assert.match(stalled.reason, /unit-stalled:game-e2e#s0/);
  assert.equal(health.get('server-2').state, HEALTH_STATES.UNAVAILABLE);
});

test('T05: stable unitIdentity, late-result owner precedence, and explicit conflict detection in dedupeParts', () => {
  assert.equal(unitIdentity({ phase: 'game-e2e', kind: 'file', file: 'game-client/tests/e2e/a.spec.ts' }), 'file:game-e2e:game-client/tests/e2e/a.spec.ts');
  assert.equal(unitIdentity({ phase: 'game-e2e', kind: 'shard', file: 'game-client/tests/e2e/dv.spec.ts', shardIndex: 2 }), 'shard:game-e2e:game-client/tests/e2e/dv.spec.ts#2');
  assert.equal(unitIdentity({ phase: 'docs', kind: 'whole' }), 'whole:docs');

  const plan = { tests: [{ id: 'game-e2e', files: ['a.spec.ts'] }] };
  // Old machine late result says passed, replacement machine (reassigned owner) found a real failure
  const lateOld = { phases: [{ id: 'game-e2e', status: 'passed', code: 0, files: ['a.spec.ts'], durationMs: 5000, tests: [{ id: 'a.spec.ts > t1', file: 'a.spec.ts', status: 'expected', durationMs: 5000 }] }] };
  const replacement = { phases: [{ id: 'game-e2e', status: 'failed', code: 1, files: ['a.spec.ts'], durationMs: 7000, tests: [{ id: 'a.spec.ts > t1', file: 'a.spec.ts', status: 'unexpected', durationMs: 7000 }] }] };
  const res = dedupeParts(plan, [{ machine: '测试服1', report: lateOld }, { machine: '测试服2', report: replacement }], {
    reassignments: [{ phase: 'game-e2e', kind: 'batch', files: ['a.spec.ts'], from: '测试服1', to: '测试服2', reason: 'machine-failure' }],
  });
  assert.equal(res.parts.length, 1);
  assert.equal(res.parts[0].machine, '测试服2');
  assert.equal(res.parts[0].report.phases[0].status, 'failed', 'real business failure on replacement owner must not be masked by late old result');
  assert.equal(res.duplicates.length, 1);
  assert.equal(res.duplicates[0].conflict, true);
  assert.equal(res.duplicates[0].droppedDurationMs, 5000);
});

test('T06: reused results carry executedRunId across chains, are excluded from fileSamplesOfReport, and timingBreakdown separates 4 durations', () => {
  const r7 = {
    runId: 'run-r7',
    status: 'passed',
    finishedAt: '2026-12-19T04:00:00.000Z',
    context: { tools: { node: 'v24.22.2', playwright: '1.65.1', browser: null }, environment: [], lockfiles: 'k', operatingSystem: ['win32', '10', 'x64'] },
    phases: [{
      id: 'game-e2e', status: 'passed', durationMs: 12000, files: ['a.spec.ts'],
      tests: [{ id: 'a.spec.ts > t1', file: 'a.spec.ts', status: 'expected', durationMs: 12000, machine: 'local' }],
      runs: [{ machine: 'local', status: 'passed', durationMs: 12000, files: 1 }],
    }],
  };
  const r8Parts = reusedParts(r7, [{ id: 'game-e2e', files: ['a.spec.ts'], machines: ['local'] }]);
  assert.equal(r8Parts[0].report.phases[0].tests[0].executedRunId, 'run-r7');
  assert.equal(r8Parts[0].report.phases[0].tests[0].reused, 'run-r7');

  // Chained reuse R8 -> R9 keeps original executedRunId = run-r7
  const r8 = { ...r7, runId: 'run-r8', phases: r8Parts[0].report.phases };
  const r9Parts = reusedParts(r8, [{ id: 'game-e2e', files: ['a.spec.ts'], machines: ['local'] }]);
  assert.equal(r9Parts[0].report.phases[0].tests[0].executedRunId, 'run-r7');
  assert.equal(r9Parts[0].report.phases[0].tests[0].reused, 'run-r8');

  // fileSamplesOfReport records R7's native sample, skips R8/R9 reused samples
  const now = Date.parse('2026-12-19T05:00:00.000Z');
  assert.equal(fileSamplesOfReport(r7, { machine: 'local', now }).length, 1);
  assert.equal(fileSamplesOfReport(r8, { machine: 'local', now }).length, 0);
  const mixed = {
    runId: 'run-r9',
    status: 'passed',
    finishedAt: '2026-12-19T04:30:00.000Z',
    context: r7.context,
    phases: [{
      id: 'game-e2e', status: 'passed', durationMs: 17000, files: ['a.spec.ts', 'b.spec.ts'],
      tests: [
        { id: 'a.spec.ts > t1', file: 'a.spec.ts', status: 'expected', durationMs: 12000, machine: 'local', reused: 'run-r7', executedRunId: 'run-r7' },
        { id: 'b.spec.ts > t2', file: 'b.spec.ts', status: 'expected', durationMs: 5000, machine: 'local', executedRunId: 'run-r9' },
      ],
    }],
  };
  const mixedSamples = fileSamplesOfReport(mixed, { machine: 'local', now });
  assert.deepEqual(mixedSamples.map((s) => s.file), ['b.spec.ts']);

  const breakdown = timingBreakdown({
    mergedPhases: mixed.phases,
    timing: { machineBusyMs: 5000 },
    duplicates: [{ droppedDurationMs: 3200 }],
    recoveryReassignMs: 1400,
  });
  assert.deepEqual(breakdown, {
    actualExecutionMs: 5000,
    reusedMs: 12000,
    duplicateExecutionMs: 3200,
    recoveryReassignMs: 1400,
  });
});

test('R03: dedupeParts preserves real assertion failure on original owner even when new owner passes, while letting new owner override infra failures', () => {
  const plan = { tests: [{ id: 'game-e2e', files: ['a.spec.ts'] }] };
  const origFail = {
    status: 'failed', context: {},
    phases: [{ id: 'game-e2e', status: 'failed', code: 1, files: ['a.spec.ts'], durationMs: 4000, batches: [{ index: 0, files: ['a.spec.ts'], status: 'failed', code: 1, durationMs: 4000 }], tests: [{ id: 'a.spec.ts > t1', file: 'a.spec.ts', status: 'unexpected', durationMs: 4000 }] }],
  };
  const newPass = {
    status: 'passed', context: {},
    phases: [{ id: 'game-e2e', status: 'passed', code: 0, files: ['a.spec.ts'], durationMs: 3500, batches: [{ index: 0, files: ['a.spec.ts'], status: 'passed', code: 0, durationMs: 3500 }], tests: [{ id: 'a.spec.ts > t1', file: 'a.spec.ts', status: 'expected', durationMs: 3500 }] }],
  };
  const resFail = dedupeParts(plan, [{ machine: '测试服1', report: origFail }, { machine: '测试服2', report: newPass }], {
    reassignments: [{ phase: 'game-e2e', kind: 'batch', files: ['a.spec.ts'], from: '测试服1', to: '测试服2', reason: 'reassign' }],
  });
  assert.equal(resFail.parts.length, 1);
  assert.equal(resFail.parts[0].machine, '测试服1');
  assert.equal(resFail.duplicates[0].conflict, true);
  assert.equal(resFail.duplicates[0].preservedAssertionFailure, true);
  assert.equal(mergeReports(plan, resFail.parts).phases[0].status, 'failed');

  // Infrastructure failure (code: 2 / blocked) is NOT a business assertion failure: new owner pass wins
  const infraBroken = {
    status: 'blocked', context: {},
    phases: [{ id: 'game-e2e', status: 'failed', code: 2, files: ['a.spec.ts'], durationMs: 1000, batches: [{ index: 0, files: ['a.spec.ts'], status: 'blocked', code: 2, durationMs: 1000 }], tests: [] }],
  };
  const resInfra = dedupeParts(plan, [{ machine: '测试服1', report: infraBroken }, { machine: '测试服2', report: newPass }], {
    reassignments: [{ phase: 'game-e2e', kind: 'batch', files: ['a.spec.ts'], from: '测试服1', to: '测试服2', reason: 'machine-failure' }],
  });
  assert.equal(resInfra.parts[0].machine, '测试服2');
  assert.equal(resInfra.duplicates[0].preservedAssertionFailure, undefined);
  assert.equal(mergeReports(plan, resInfra.parts).phases[0].status, 'passed');
});

test('R04: verifyDynamicCaptureFingerprint rejects missing capture fingerprint when plan requires one', () => {
  const runner = { file: 'game-client/tests/e2e/dv.spec.ts', inputFingerprint: 'a'.repeat(64) };
  for (const bad of [undefined, null, '']) {
    const res = verifyDynamicCaptureFingerprint(process.cwd(), runner, bad);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'missing-capture-fingerprint');
  }
  assert.equal(verifyDynamicCaptureFingerprint(process.cwd(), { file: 'game-client/tests/e2e/base.spec.ts' }, undefined).ok, true);
});

test('R06: mixed reused+live runs keep fresh timing samples and multi-file dropped batches count droppedDurationMs once', () => {
  const mixedReport = {
    runId: 'run-mix',
    status: 'passed',
    finishedAt: '2026-12-19T05:00:00.000Z',
    context: { tools: { node: 'v24.22.2', playwright: '1.65.1', browser: null }, environment: [], lockfiles: 'k', operatingSystem: ['win32', '10', 'x64'] },
    phases: [{
      id: 'game-e2e', status: 'passed', durationMs: 15000, files: ['old.spec.ts', 'new.spec.ts'],
      runs: [
        { machine: 'local', status: 'passed', durationMs: 10000, files: 1, reused: 'run-prev' },
        { machine: 'local', status: 'passed', durationMs: 5000, files: 1 },
      ],
      tests: [
        { id: 'old.spec.ts > t1', file: 'old.spec.ts', status: 'expected', durationMs: 10000, machine: 'local', reused: 'run-prev', executedRunId: 'run-prev' },
        { id: 'new.spec.ts > t2', file: 'new.spec.ts', status: 'expected', durationMs: 5000, machine: 'local' },
      ],
    }],
  };
  const samples = fileSamplesOfReport(mixedReport, { machine: 'local', now: Date.parse('2026-12-19T05:10:00.000Z') });
  assert.deepEqual(samples.map((s) => s.file), ['new.spec.ts']);

  // Multi-file dropped batch without per-test durationMs: batch.durationMs (10000) counted ONCE, not 20000
  const plan = { tests: [{ id: 'game-e2e', files: ['a.spec.ts', 'b.spec.ts'] }] };
  const dropped = {
    status: 'passed', context: {},
    phases: [{ id: 'game-e2e', status: 'passed', code: 0, files: ['a.spec.ts', 'b.spec.ts'], durationMs: 10000, batches: [{ index: 0, files: ['a.spec.ts', 'b.spec.ts'], status: 'passed', code: 0, durationMs: 10000 }], tests: [] }],
  };
  const kept = {
    status: 'passed', context: {},
    phases: [{ id: 'game-e2e', status: 'passed', code: 0, files: ['a.spec.ts', 'b.spec.ts'], durationMs: 8000, batches: [{ index: 0, files: ['a.spec.ts', 'b.spec.ts'], status: 'passed', code: 0, durationMs: 8000 }], tests: [] }],
  };
  const res = dedupeParts(plan, [{ machine: '测试服1', report: dropped }, { machine: '测试服2', report: kept }], {
    reassignments: [{ phase: 'game-e2e', kind: 'batch', files: ['a.spec.ts', 'b.spec.ts'], from: '测试服1', to: '测试服2' }],
  });
  const totalDropped = res.duplicates.reduce((sum, d) => sum + d.droppedDurationMs, 0);
  assert.equal(totalDropped, 10000);
});

test('R06 补漏：同批次部分文件有精确用例耗时、部分无精确耗时时不重复累计（10s 批次不得算成 15s）', () => {
  for (const files of [['a.spec.ts', 'b.spec.ts'], ['b.spec.ts', 'a.spec.ts']]) {
    const plan = { tests: [{ id: 'game-e2e', files }] };
    const dropped = {
      status: 'passed', context: {},
      phases: [{
        id: 'game-e2e', status: 'passed', code: 0, files, durationMs: 10000,
        batches: [{ index: 0, files, status: 'passed', code: 0, durationMs: 10000 }],
        // Only a.spec.ts has exact per-test duration (5s); b.spec.ts has no durationMs
        tests: [{ id: 'a.spec.ts > t1', file: 'a.spec.ts', status: 'expected', durationMs: 5000 }],
      }],
    };
    const kept = {
      status: 'passed', context: {},
      phases: [{
        id: 'game-e2e', status: 'passed', code: 0, files, durationMs: 8000,
        batches: [{ index: 0, files, status: 'passed', code: 0, durationMs: 8000 }],
        tests: [],
      }],
    };
    const res = dedupeParts(plan, [{ machine: '测试服1', report: dropped }, { machine: '测试服2', report: kept }], {
      reassignments: [{ phase: 'game-e2e', kind: 'batch', files, from: '测试服1', to: '测试服2' }],
    });
    const totalDropped = res.duplicates.reduce((sum, d) => sum + d.droppedDurationMs, 0);
    assert.equal(totalDropped, 10000, `order ${files.join(',')} must count 10000ms once, not 15000ms`);
  }
});
