import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import * as timing from '../timing.mjs';
import * as aggregate from '../aggregate.mjs';
import * as capture from '../capture-merge.mjs';
import * as checkpoint from '../checkpoint.mjs';
import * as health from '../health.mjs';
import * as units from '../units.mjs';
import * as policy from '../scheduler-policy.mjs';
import * as replay from '../scheduler-replay.mjs';

const { canonicalJson } = policy;
const approx = (actual, expected, eps = 1e-6) => assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (±${eps})`);
let section = '';
const ok = () => {};

test("A-12 health reclaim / attempt budgets / resource freshness", { timeout: 60000 }, async (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'xw-71-evidence-'));
  t.after(() => { try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {} });
  void tmpRoot;
  void section;
  assert.deepEqual(health.canReclaimInterruptedUnit({ state: 'reserved' }), { canReclaim: true, reason: 'not-started-return-to-pool' });
  assert.deepEqual(health.canReclaimInterruptedUnit({ state: 'running', confirmedStopped: true, nowMs: 1 }), { canReclaim: true, reason: 'confirmed-stopped' });
  assert.deepEqual(health.canReclaimInterruptedUnit({ state: 'running', grantExpiresAt: 100, nowMs: 100, selfStopGuaranteed: true }), { canReclaim: true, reason: 'lease-expired-with-self-stop' });
  assert.deepEqual(health.canReclaimInterruptedUnit({ state: 'running', grantExpiresAt: 100, nowMs: 150, selfStopGuaranteed: true, reclaimGraceMs: 60 }), { canReclaim: false, reason: 'awaiting-stop-confirmation-or-grant-expiry' });
  assert.deepEqual(health.canReclaimInterruptedUnit({ state: 'running', grantExpiresAt: 100, nowMs: 160, selfStopGuaranteed: true, reclaimGraceMs: 60 }), { canReclaim: true, reason: 'lease-expired-with-self-stop' });
  assert.deepEqual(health.canReclaimInterruptedUnit({ state: 'running', grantExpiresAt: 100, nowMs: 500 }), { canReclaim: false, reason: 'awaiting-stop-confirmation-or-grant-expiry' }, 'no self-stop guarantee → blocked');
  assert.equal(health.canReclaimInterruptedUnit({ state: 'running', selfStopGuaranteed: true, grantExpiresAt: 100, nowMs: 50 }).canReclaim, false, 'self-stop guaranteed but grant not expired → wait');
  assert.equal(health.canReclaimInterruptedUnit({ state: 'running', selfStopGuaranteed: true, nowMs: 500 }).canReclaim, false, 'no grant expiry known → blocked');
  ok('canReclaimInterruptedUnit');
  assert.deepEqual(health.attemptBudgetsAllowed({}), { infraAllowed: true, isolatedAllowed: true, reassignAllowed: true });
  assert.deepEqual(health.attemptBudgetsAllowed({ infraTakeovers: 1, isolatedRetries: 1, reassigns: 1 }), { infraAllowed: false, isolatedAllowed: false, reassignAllowed: false });
  assert.deepEqual(health.attemptBudgetsAllowed({ infraTakeovers: 1 }, { maxInfraTakeovers: 2 }), { infraAllowed: true, isolatedAllowed: true, reassignAllowed: true });
  assert.deepEqual(health.attemptBudgetsAllowed({ isolatedRetries: 1 }, { maxIsolatedRetries: 0 }), { infraAllowed: true, isolatedAllowed: false, reassignAllowed: true });
  ok('attemptBudgetsAllowed');
  let clock = 1_700_000_000_000;
  const tracker = health.createHealthTracker(['m1', 'm2'], { now: () => clock });
  assert.equal(tracker.resourceFreshnessMs, 10_000);
  assert.equal(tracker.resourceStatus('m1').canDispatch, false);
  assert.equal(tracker.resourceStatus('m1').ageMs, null);
  assert.equal(tracker.recordResourceSnapshot('m1', { machineCpuPercent: NaN, availableMemMb: 4000 }).accepted, false);
  assert.equal(tracker.recordResourceSnapshot('m1', { availableMemMb: 4000 }).accepted, false);
  assert.equal(tracker.invalidResourceSamples, 2);
  assert.equal(tracker.resourceStatus('m1').canDispatch, false, 'invalid samples do not make the machine dispatchable');
  assert.equal(tracker.recordResourceSnapshot('m1', { machineCpuPercent: 40, availableMemMb: 4000 }).accepted, true);
  assert.deepEqual(tracker.resourceStatus('m1'), { machineId: 'm1', ageMs: 0, fresh: true, canDispatch: true, lastValid: true, lastValidAt: clock, staleMs: 10_000 });
  clock += 9_000;
  assert.equal(tracker.recordResourceSnapshot('m1', { machineCpuPercent: 'x' }).accepted, false);
  assert.equal(tracker.resourceStatus('m1').ageMs, 9_000, 'age counts from the last VALID sample');
  assert.equal(tracker.resourceStatus('m1').fresh, true);
  clock += 1_000;
  assert.equal(tracker.resourceStatus('m1').fresh, true, '10s is still fresh (<=)');
  clock += 1;
  assert.equal(tracker.resourceStatus('m1').fresh, false);
  assert.equal(tracker.resourceStatus('m1').canDispatch, false);
  assert.equal(tracker.resourceStatus('m1', clock, { staleMs: 60_000 }).canDispatch, true);
  assert.equal(tracker.resourceSnapshots.get('m1').machineCpuPercent, 40);
  assert.equal(tracker.invalidResourceSamples, 3);
  assert.equal(tracker.snapshot().resourceSnapshots.length, 1);
  const custom = health.createHealthTracker(['m1'], { now: () => clock, resourceFreshnessMs: 500 });
  assert.equal(custom.resourceFreshnessMs, 500);
  assert.equal(health.resolveHealthPolicy({}).resourceFreshnessMs, 10_000);
  assert.equal(health.resolveHealthPolicy({ XW_HEALTH_RESOURCE_FRESH_MS: '2500' }).resourceFreshnessMs, 2500);
  // 旧行为不变
  tracker.markBusy('m2'); tracker.recordProbeFailure('m2'); tracker.recordProbeFailure('m2');
  assert.equal(tracker.get('m2').state, health.HEALTH_STATES.SUSPECT);
  tracker.recordProbeFailure('m2');
  assert.equal(tracker.get('m2').state, health.HEALTH_STATES.UNAVAILABLE);
  ok('resource snapshots + legacy behaviour');

});

test("A-13 validateCaseSet strict set equality", { timeout: 60000 }, async (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'xw-71-evidence-'));
  t.after(() => { try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {} });
  void tmpRoot;
  void section;
  const h = (i) => i.toString(16).padStart(64, '0');
  assert.deepEqual(capture.validateCaseSet({ plannedCaseHashes: [h(1), h(2)], capturedCaseHashes: [h(2), h(1)] }), { ok: true, missing: [], extra: [], duplicates: [], plannedDuplicates: [], shardKey: '' });
  const missingFrame = capture.validateCaseSet({ plannedCaseHashes: [h(1), h(2), h(3)], capturedCaseHashes: [h(1), h(3)] });
  assert.equal(missingFrame.ok, false); assert.deepEqual(missingFrame.missing, [h(2)]); assert.deepEqual(missingFrame.extra, []);
  const dup = capture.validateCaseSet({ plannedCaseHashes: [h(1)], capturedCaseHashes: [h(1), h(1)] });
  assert.equal(dup.ok, false); assert.deepEqual(dup.duplicates, [h(1)]);
  const extra = capture.validateCaseSet({ plannedCaseHashes: [h(1)], capturedCaseHashes: [h(1), h(9)] });
  assert.equal(extra.ok, false); assert.deepEqual(extra.extra, [h(9)]);
  const plannedDup = capture.validateCaseSet({ plannedCaseHashes: [h(1), h(1)], capturedCaseHashes: [h(1)] });
  assert.equal(plannedDup.ok, false); assert.deepEqual(plannedDup.plannedDuplicates, [h(1)]);
  assert.equal(capture.validateCaseSet().ok, true);
  ok('validateCaseSet');
  const planShards = [{ phase: 'game-e2e', file: 'dv.spec.ts', shardIndex: 0, caseHashes: [h(1), h(2)] }, { phase: 'game-e2e', file: 'dv.spec.ts', shardIndex: 1, caseHashes: [h(3)] }, { phase: 'game-e2e', file: 'other.spec.ts', shardIndex: 0, caseHashes: [h(4), h(5)] }];
  const good = capture.assertPlanCaseUnion(planShards, [{ file: 'dv.spec.ts', shardIndex: 0, caseHashes: [h(2), h(1)] }, { file: 'dv.spec.ts', shardIndex: 1, caseHashes: [h(3)] }, { file: 'other.spec.ts', shardIndex: 0, caseHashes: [h(4), h(5)] }]);
  assert.equal(good.ok, true); assert.deepEqual(good.problems, []); assert.equal(good.plannedShards, 3);
  const missingShard = capture.assertPlanCaseUnion(planShards, [{ file: 'dv.spec.ts', shardIndex: 0, caseHashes: [h(1), h(2)] }]);
  assert.equal(missingShard.ok, false); assert.deepEqual(missingShard.missing, [h(3), h(4), h(5)]); assert.ok(missingShard.problems.some((p) => /dv\.spec\.ts::1#1|shard game-e2e::dv\.spec\.ts#1 was not captured/.test(p)));
  const missingFrame2 = capture.assertPlanCaseUnion(planShards, [{ file: 'dv.spec.ts', shardIndex: 0, caseHashes: [h(1)] }, { file: 'dv.spec.ts', shardIndex: 1, caseHashes: [h(3)] }, { file: 'other.spec.ts', shardIndex: 0, caseHashes: [h(4), h(5)] }]);
  assert.equal(missingFrame2.ok, false); assert.deepEqual(missingFrame2.missing, [h(2)]); assert.ok(missingFrame2.problems.some((p) => /missing frame/.test(p)));
  const dupShard = capture.assertPlanCaseUnion(planShards, [{ file: 'dv.spec.ts', shardIndex: 0, caseHashes: [h(1), h(2)] }, { file: 'dv.spec.ts', shardIndex: 0, caseHashes: [h(1), h(2)] }, { file: 'dv.spec.ts', shardIndex: 1, caseHashes: [h(3)] }, { file: 'other.spec.ts', shardIndex: 0, caseHashes: [h(4), h(5)] }]);
  assert.equal(dupShard.ok, false); assert.ok(dupShard.problems.some((p) => /captured by 2 runs/.test(p)));
  const extraCase = capture.assertPlanCaseUnion(planShards, [{ file: 'dv.spec.ts', shardIndex: 0, caseHashes: [h(1), h(2), h(3)] }, { file: 'dv.spec.ts', shardIndex: 1, caseHashes: [h(3)] }, { file: 'other.spec.ts', shardIndex: 0, caseHashes: [h(4), h(5)] }]);
  assert.equal(extraCase.ok, false); assert.deepEqual(extraCase.extra, [h(3)]); assert.ok(extraCase.problems.some((p) => /captured by both shard/.test(p)));
  assert.equal(capture.assertPlanCaseUnion([], []).ok, true);
  ok('assertPlanCaseUnion');

});

test("A-04/A-13 validateUnitConclusions owner/dedup/conflict rules", { timeout: 60000 }, async (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'xw-71-evidence-'));
  t.after(() => { try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {} });
  void tmpRoot;
  void section;
  const plan = { tests: [{ id: 'game-e2e', files: ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'] }], regression: { mandatory: [{ phase: 'game-e2e', file: 'a.spec.ts', case: 't1' }] } };
  const part = (machine, files, status = 'passed', code = 0) => ({ machine, report: { runId: `run-${machine}`, context: {}, phases: [{ id: 'game-e2e', status, code, files, durationMs: 1000, batches: files.map((file) => ({ index: 0, files: [file], status, code, durationMs: 1000 })), tests: files.map((file) => ({ id: `${file} > t1`, file, status: status === 'passed' ? 'expected' : 'failed', durationMs: 500 })) }] } });
  const unique = aggregate.validateUnitConclusions({ plan, parts: [part('m1', ['a.spec.ts', 'b.spec.ts']), part('m2', ['c.spec.ts'])] });
  assert.equal(unique.ok, true); assert.deepEqual(unique.problems, []); assert.equal(unique.duplicatesCount, 0);
  const missingPart = aggregate.validateUnitConclusions({ plan, parts: [part('m1', ['a.spec.ts', 'b.spec.ts'])] });
  assert.equal(missingPart.ok, false); assert.ok(missingPart.problems.some((p) => p.code === 'uncovered-files' && p.files.includes('c.spec.ts')));
  const noMandatory = aggregate.validateUnitConclusions({ plan, parts: [{ machine: 'm1', report: { phases: [{ id: 'game-e2e', status: 'passed', code: 0, files: ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'], tests: [] }] } }] });
  assert.equal(noMandatory.ok, false); assert.ok(noMandatory.problems.some((p) => p.code === 'missing-mandatory'));
  const same = aggregate.validateUnitConclusions({ plan, parts: [part('m1', ['a.spec.ts', 'b.spec.ts', 'c.spec.ts']), part('m2', ['b.spec.ts'])] });
  assert.equal(same.ok, true); assert.equal(same.duplicatesCount, 1); assert.equal(same.audit.duplicates.length, 1);
  const conflict = aggregate.validateUnitConclusions({ plan, parts: [part('m1', ['a.spec.ts', 'b.spec.ts', 'c.spec.ts']), part('m2', ['b.spec.ts'], 'failed', 1)] });
  assert.equal(conflict.ok, false); assert.equal(conflict.problems[0].code, 'conflicting-conclusions'); assert.equal(conflict.problems[0].unit, 'b.spec.ts'); assert.deepEqual(conflict.problems[0].conclusions.map((c) => c.status), ['passed', 'failed']);
  // 所有者（接过去的 m2）真实失败、原机器 m1 通过：由 reassignments 解释，最终结论保守为失败 → 只审计
  const explained = aggregate.validateUnitConclusions({ plan, parts: [part('m1', ['a.spec.ts', 'b.spec.ts', 'c.spec.ts']), part('m2', ['b.spec.ts'], 'failed', 1)], reassignments: [{ phase: 'game-e2e', files: ['b.spec.ts'], from: 'm1', to: 'm2' }] });
  assert.equal(explained.ok, true); assert.equal(explained.audit.explained.length, 1); assert.equal(explained.duplicatesCount, 1);
  // 所有者通过、原机器真实断言失败：按 dedupeParts 保守规则披露，不静默通过
  const preserved = aggregate.validateUnitConclusions({ plan, parts: [part('m1', ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'], 'failed', 1), part('m2', ['b.spec.ts'])], reassignments: [{ phase: 'game-e2e', files: ['b.spec.ts'], from: 'm1', to: 'm2' }] });
  assert.equal(preserved.ok, false); assert.equal(preserved.problems[0].code, 'conflicting-conclusions'); assert.equal(preserved.problems[0].preservedAssertionFailure, true);
  const explainedInfra = aggregate.validateUnitConclusions({ plan, parts: [part('m1', ['a.spec.ts', 'b.spec.ts', 'c.spec.ts']), { machine: 'm2', report: { phases: [{ id: 'game-e2e', status: 'blocked', code: 2, files: ['b.spec.ts'], error: 'transport lost', tests: [] }] } }], reassignments: [{ phase: 'game-e2e', files: ['b.spec.ts'], from: 'm1', to: 'm2' }] });
  // 所有者 m2 是 blocked（基础设施）而 m1 通过：按 dedupeParts 口径所有者为准，只审计
  assert.equal(explainedInfra.ok, true); assert.equal(explainedInfra.audit.explained.length, 1);
  // 没有 reassignments 解释的同一组冲突 → 问题
  const unexplained = aggregate.validateUnitConclusions({ plan, parts: [part('m1', ['a.spec.ts', 'b.spec.ts', 'c.spec.ts']), { machine: 'm2', report: { phases: [{ id: 'game-e2e', status: 'blocked', code: 2, files: ['b.spec.ts'], error: 'transport lost', tests: [] }] } }] });
  assert.equal(unexplained.ok, false); assert.equal(unexplained.problems[0].code, 'conflicting-conclusions'); assert.equal(unexplained.problems[0].explained, false);
  // 与 dedupeParts 的结论一致：所有者通过、别处真实失败 → 保留失败
  const deduped = aggregate.dedupeParts(plan, [part('m1', ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'], 'failed', 1), part('m2', ['b.spec.ts'])], { reassignments: [{ phase: 'game-e2e', files: ['b.spec.ts'], from: 'm1', to: 'm2' }] });
  const merged = aggregate.mergeReports(plan, deduped.parts);
  assert.equal(merged.phases[0].status, 'failed'); assert.equal(deduped.duplicates[0].preservedAssertionFailure, true);
  ok('validateUnitConclusions');

});

test("A-04 checkpoint epoch/attempt stale writes never overwrite newer results", { timeout: 60000 }, async (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'xw-71-evidence-'));
  t.after(() => { try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {} });
  void tmpRoot;
  void section;
  const runDir = mkdtempSync(join(tmpRoot, 'ckpt-'));
  try {
    const report = { schemaVersion: 1, runId: 'run-1', key: 'k', context: {}, plan: { tests: [] }, inputs: {}, startedAt: 'x' };
    const record = checkpoint.verificationCheckpoint(runDir, report, (m) => assert.fail(m));
    const phase = { id: 'game-e2e', kind: 'e2e' };
    const outcome = (status) => ({ status, code: status === 'passed' ? 0 : 1, files: ['a.spec.ts'], tests: [{ id: 'a', status: 'expected' }] });
    assert.equal(record(phase, outcome('failed'), { unit: { key: 'game-e2e#batch0' }, epoch: 3, attempt: 1 }).applied, false, 'failed units are not checkpointed');
    const first = record(phase, outcome('passed'), { unit: { key: 'game-e2e#batch0' }, epoch: 2, attempt: 1 });
    assert.equal(first.applied, true); assert.deepEqual([first.epoch, first.attempt], [2, 1]);
    const doc1 = JSON.parse(readFileSync(join(runDir, 'checkpoint.json'), 'utf8'));
    assert.equal(doc1.phases[0].epoch, 2); assert.equal(doc1.phases[0].attempt, 1);
    const late = record(phase, { ...outcome('passed'), files: ['stale.spec.ts'] }, { unit: { key: 'game-e2e#batch0' }, epoch: 1, attempt: 5 });
    assert.equal(late.applied, false); assert.equal(late.reason, 'stale-epoch-or-attempt');
    const lateAttempt = record(phase, { ...outcome('passed'), files: ['stale2.spec.ts'] }, { unit: { key: 'game-e2e#batch0' }, epoch: 2, attempt: 1 });
    assert.equal(lateAttempt.applied, false); assert.equal(lateAttempt.reason, 'duplicate-attempt');
    const doc2 = JSON.parse(readFileSync(join(runDir, 'checkpoint.json'), 'utf8'));
    assert.deepEqual(doc2.phases[0].files, ['a.spec.ts'], 'stale writes did not overwrite');
    assert.equal(doc2.phases[0].epoch, 2);
    const newer = record(phase, { ...outcome('passed'), files: ['new.spec.ts'] }, { unit: { key: 'game-e2e#batch0' }, epoch: 3, attempt: 1 });
    assert.equal(newer.applied, true);
    const doc3 = JSON.parse(readFileSync(join(runDir, 'checkpoint.json'), 'utf8'));
    assert.deepEqual(doc3.phases[0].files, ['new.spec.ts']); assert.equal(doc3.phases[0].epoch, 3);
    // 不带版本：保持旧行为（后写覆盖）
    const plain = record(phase, { ...outcome('passed'), files: ['plain.spec.ts'] }, { unit: { key: 'game-e2e#batch1' } });
    assert.equal(plain.applied, true); assert.equal(plain.epoch, undefined);
    const plain2 = record(phase, { ...outcome('passed'), files: ['plain2.spec.ts'] }, { unit: { key: 'game-e2e#batch1' } });
    assert.equal(plain2.applied, true);
    const doc4 = JSON.parse(readFileSync(join(runDir, 'checkpoint.json'), 'utf8'));
    const b1 = doc4.phases.find((p) => p.files.includes('plain2.spec.ts'));
    assert.ok(b1); assert.equal(b1.epoch, undefined);
    // shard 条目带版本
    mkdirSync(join(runDir, 'shard'), { recursive: true });
    const shardRec = checkpoint.verificationCheckpoint(join(runDir, 'shard'), report, () => {});
    const sr = shardRec(phase, { ...outcome('passed'), files: ['dv.spec.ts'] }, { unit: { key: 'game-e2e#dv#0', shard: { file: 'dv.spec.ts', shardIndex: 0, caseHashes: ['a'.repeat(64)] } }, epoch: 1, attempt: 2 });
    assert.equal(sr.applied, true);
    const docS = JSON.parse(readFileSync(join(runDir, 'shard', 'checkpoint.json'), 'utf8'));
    assert.equal(docS.phases[0].shards[0].epoch, 1); assert.equal(docS.phases[0].shards[0].attempt, 2);
    ok('verificationCheckpoint epoch/attempt');
    // distributed：acceptedEpoch 过滤旧代次片段
    const dist = checkpoint.distributedCheckpoint({ runDir: join(runDir, 'dist'), runId: 'run-1', plan: { workspaceFingerprint: 'fp', tests: [{ id: 'game-e2e', files: ['a.spec.ts', 'b.spec.ts'] }] }, context: {}, inputs: {}, startedAt: 'x', moved: () => false, inform: () => {},
      acceptedEpoch: new Map([['game-e2e#batch0', 2]]) });
    const newEpoch = { runId: 'seg-new', context: {}, plan: { workspaceFingerprint: 'fp' }, status: 'passed', phases: [{ id: 'game-e2e', status: 'passed', code: 0, files: ['a.spec.ts'], durationMs: 1000, tests: [{ id: 'a', file: 'a.spec.ts', status: 'expected' }], units: [{ key: 'game-e2e#batch0', kind: 'batch', files: ['a.spec.ts'], epoch: 2, attempt: 1, status: 'passed' }] }] };
    const lateOld = { runId: 'seg-old', context: {}, plan: { workspaceFingerprint: 'fp' }, status: 'passed', phases: [{ id: 'game-e2e', status: 'passed', code: 0, files: ['a.spec.ts', 'b.spec.ts'], durationMs: 1000, tests: [{ id: 'a', file: 'a.spec.ts', status: 'expected' }, { id: 'b', file: 'b.spec.ts', status: 'failed' }], units: [{ key: 'game-e2e#batch0', kind: 'batch', files: ['a.spec.ts'], epoch: 1, attempt: 1, status: 'passed' }, { key: 'game-e2e#batch1', kind: 'batch', files: ['b.spec.ts'], epoch: 1, attempt: 1, status: 'failed' }] }] };
    assert.equal(dist('m1', newEpoch).applied, true);
    const dropped = dist('m2', lateOld);
    assert.equal(dropped.applied, true); assert.equal(dropped.droppedStaleUnits, 1);
    const docD = JSON.parse(readFileSync(join(runDir, 'dist', 'checkpoint.json'), 'utf8'));
    const phaseD = docD.phases.find((p) => p.id === 'game-e2e');
    assert.ok(phaseD.files.includes('a.spec.ts') && phaseD.files.includes('b.spec.ts'));
    assert.equal(phaseD.tests.filter((t) => t.file === 'a.spec.ts').length, 1, 'stale a.spec.ts result from epoch 1 dropped');
    assert.equal(phaseD.tests.filter((t) => t.file === 'b.spec.ts').length, 1);
    // 整份都是旧代次 → 忽略
    const allStale = checkpoint.distributedCheckpoint({ runDir: join(runDir, 'dist2'), runId: 'run-1', plan: { workspaceFingerprint: 'fp', tests: [{ id: 'game-e2e', files: ['a.spec.ts'] }] }, context: {}, inputs: {}, startedAt: 'x', moved: () => false, inform: () => {}, acceptedEpoch: new Map([['game-e2e#batch0', 2]]) });
    const ignored = allStale('m3', { runId: 'old', context: {}, plan: { workspaceFingerprint: 'fp' }, status: 'passed', phases: [{ id: 'game-e2e', status: 'passed', code: 0, files: ['a.spec.ts'], tests: [{ id: 'a', file: 'a.spec.ts', status: 'expected' }], units: [{ key: 'game-e2e#batch0', kind: 'batch', files: ['a.spec.ts'], epoch: 1, attempt: 1 }] }] });
    assert.equal(ignored.applied, false); assert.equal(ignored.reason, 'all-units-stale');
    assert.ok(!statSync(join(runDir, 'dist2', 'checkpoint.json'), { throwIfNoEntry: false }), 'all-stale part writes no checkpoint');
    // report.epoch 更低 → 整份忽略
    const byReport = checkpoint.distributedCheckpoint({ runDir: join(runDir, 'dist3'), runId: 'run-1', plan: { workspaceFingerprint: 'fp', tests: [{ id: 'game-e2e', files: ['a.spec.ts'] }] }, context: {}, inputs: {}, startedAt: 'x', moved: () => false, inform: () => {} });
    const r1 = { runId: 'same', epoch: 2, context: {}, plan: { workspaceFingerprint: 'fp' }, status: 'passed', phases: [{ id: 'game-e2e', status: 'passed', code: 0, files: ['a.spec.ts'], tests: [{ id: 'a', file: 'a.spec.ts', status: 'expected' }] }] };
    assert.equal(byReport('m1', r1).applied, true);
    const r0 = { ...r1, epoch: 1 };
    assert.equal(byReport('m1', r0).reason, 'stale-part-epoch');
    ok('distributedCheckpoint epoch filter');
    // 未传新参数：原样
    const plainDist = checkpoint.distributedCheckpoint({ runDir: join(runDir, 'dist4'), runId: 'run-1', plan: { workspaceFingerprint: 'fp', tests: [{ id: 'game-e2e', files: ['a.spec.ts'] }] }, context: {}, inputs: {}, startedAt: 'x', moved: () => false, inform: () => {} });
    assert.equal(plainDist('m1', r0).applied, true);
    assert.equal(plainDist('m2', { ...r0, runId: 'other' }).applied, true);
    const docP = JSON.parse(readFileSync(join(runDir, 'dist4', 'checkpoint.json'), 'utf8'));
    assert.equal(docP.phases[0].tests.length, 2);
    // dropStaleUnitResults 纯函数
    const stale = checkpoint.dropStaleUnitResults(lateOld, { acceptedEpoch: new Map([['file:game-e2e:a.spec.ts', 2]]) });
    assert.equal(stale.dropped.length, 1); assert.equal(stale.dropped[0].unit, 'game-e2e#batch0');
    assert.deepEqual(stale.report.phases[0].files, ['b.spec.ts']);
    assert.equal(stale.report.phases[0].status, 'failed');
    assert.equal(checkpoint.dropStaleUnitResults(lateOld, {}).report, lateOld);
    ok('distributedCheckpoint compat + dropStaleUnitResults');
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }

});

test("A-13 runUnitPool overlap isolated retry, serial no-retry, persisted budget", { timeout: 60000 }, async (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'xw-71-evidence-'));
  t.after(() => { try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {} });
  void tmpRoot;
  void section;
  const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
  const mkUnit = (key) => ({ key, kind: 'batch', phase: 'game-e2e', index: 0, files: [`${key}.spec.ts`] });
  const tick = () => new Promise((r) => setTimeout(r, 5));
  // A 先单独启动，B 随后重叠启动；A 在 B 在跑时失败 → A 单独复测一次 passed-alone；B 通过
  {
    const a = mkUnit('A'); const b = mkUnit('B');
    const aStarted = deferred(); const bStarted = deferred(); const releaseA = deferred();
    let target = 1;
    const runs = [];
    const pool = units.runUnitPool([a, b], {
      concurrency: () => target, pause: () => Promise.resolve(), pauseMs: 5, now: Date.now,
      run: async (unit, { alone, attempt }) => {
        runs.push(`${unit.key}:${attempt}:${alone ? 'alone' : 'first'}`);
        if (unit === a && !alone) { aStarted.resolve(); await bStarted.promise; await releaseA.promise; return { status: 'failed', code: 1, durationMs: 10 }; }
        if (unit === b) { bStarted.resolve(); await tick(); return { status: 'passed', code: 0, durationMs: 10 }; }
        return { status: 'passed', code: 0, durationMs: 10 };
      },
    });
    await aStarted.promise; await tick(); target = 2; await tick(); await tick(); releaseA.resolve();
    const result = await pool;
    assert.deepEqual(runs, ['A:1:first', 'B:1:first', 'A:2:alone']);
    assert.equal(result.results.get('A').outcome.status, 'passed');
    assert.equal(a.isolatedRetry, 'passed-alone');
    assert.equal(a.overlapped, true);
    assert.deepEqual(a.overlapKeys, ['B']);
    assert.equal(result.concurrencyIssues.length, 1);
    assert.equal(result.serialOnly, true);
    assert.equal(a.counters.isolatedRetries, 1);
    assert.equal(a.firstAttempt.status, 'failed');
    assert.equal(result.attemptRecords.filter((r) => r.unitKey === 'A').length, 2);
    ok('overlap failure → exactly one isolated retry (passed-alone)');
  }
  // 串行失败：零复测
  {
    const a = mkUnit('A'); const b = mkUnit('B');
    const result = await units.runUnitPool([a, b], { concurrency: 1, pause: () => Promise.resolve(), pauseMs: 5, run: async (unit) => ({ status: unit === a ? 'failed' : 'passed', code: unit === a ? 1 : 0, durationMs: 1 }) });
    assert.equal(a.isolatedRetry, undefined); assert.equal(a.overlapped, false); assert.equal(b.isolatedRetry, undefined);
    assert.equal(result.stats.isolatedRetries, 0);
    assert.equal(result.results.get('A').outcome.status, 'failed');
    ok('serial failure → no retry');
  }
  // 预算已用尽：不再复测
  {
    const a = mkUnit('A'); const b = mkUnit('B');
    const bStarted = deferred(); const releaseA = deferred();
    let target = 1;
    const runs = [];
    const pool = units.runUnitPool([a, b], {
      concurrency: () => target, pause: () => Promise.resolve(), pauseMs: 5,
      run: async (unit, { alone }) => {
        runs.push(`${unit.key}:${alone ? 'alone' : 'first'}`);
        if (unit === a && !alone) { await bStarted.promise; await releaseA.promise; return { status: 'failed', code: 1, durationMs: 5 }; }
        if (unit === b) { bStarted.resolve(); await tick(); return { status: 'passed', code: 0, durationMs: 5 }; }
        return { status: 'passed', code: 0, durationMs: 5 };
      },
    });
    await tick(); await tick(); a.counters = { isolatedRetries: 1 };
    target = 2; await tick(); await tick(); releaseA.resolve();
    const result = await pool;
    assert.deepEqual(runs, ['A:first', 'B:first']);
    assert.equal(result.results.get('A').outcome.status, 'failed');
    assert.equal(result.stats.isolatedRetries, 0);
    ok('budget already used (counters.isolatedRetries = 1) → no retry');
  }

});
