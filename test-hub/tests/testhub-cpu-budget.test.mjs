import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  MULTI_INSTANCE_LABEL, normalizeCpuBudget, effectiveMaxInstances, computeMachineSlots,
  readCpuBudgetFile, writeJsonAtomic,
} from '../cpu-budget.mjs';

const tag = MULTI_INSTANCE_LABEL;

test('multi-instance requires BOTH label and enabled config; otherwise strict 1 slot', () => {
  const budget = normalizeCpuBudget({ enabled: true, targetPercent: 65, hardCapPercent: 70, maxInstances: 4, deadbandPercent: 10 });
  assert.equal(effectiveMaxInstances([], budget), 1);
  assert.equal(effectiveMaxInstances(['other'], budget), 1);
  assert.equal(effectiveMaxInstances([tag], { ...budget, enabled: false }), 1);
  assert.equal(effectiveMaxInstances([tag], budget), 4);

  const noLabel = computeMachineSlots({ labels: [], budget, cpuPercent: 10, activeCount: 0 });
  assert.equal(noLabel.multiInstance, false);
  assert.equal(noLabel.freeSlots, 1);
  assert.equal(computeMachineSlots({ labels: [], budget, cpuPercent: 10, activeCount: 1 }).freeSlots, 0);
  assert.equal(computeMachineSlots({ labels: [], budget, cpuPercent: 80, activeCount: 0 }).freeSlots, 0, 'single-instance keeps original cpu<target gate');
  assert.equal(computeMachineSlots({ labels: [], budget, cpuPercent: 10, activeCount: 0, coolingDown: true }).freeSlots, 0);
});

test('multi-instance CPU target loop: expands below band, holds in band, holds above target, stops at hard cap and maxInstances', () => {
  const budget = normalizeCpuBudget({ enabled: true, targetPercent: 65, hardCapPercent: 70, maxInstances: 3, deadbandPercent: 10, minExpandIntervalMs: 15000 });
  // cold start at 0 active and cpu 10 -> 1 slot immediately
  const cold = computeMachineSlots({ labels: [tag], budget, cpuPercent: 10, activeCount: 0, nowMs: 1000 });
  assert.equal(cold.freeSlots, 1);
  assert.equal(cold.targetSlots, 1);
  assert.equal(cold.shouldRecordExpand, false);

  // cpu 20 below low band (55), active=1, expand interval not elapsed -> hold at active=1
  const early = computeMachineSlots({ labels: [tag], budget, cpuPercent: 20, activeCount: 1, lastExpandAtMs: 1000, nowMs: 5000 });
  assert.equal(early.freeSlots, 0);
  assert.equal(early.reason, 'expand-interval-hold');

  // after interval elapsed -> expand to active+1 = 2
  const grow = computeMachineSlots({ labels: [tag], budget, cpuPercent: 20, activeCount: 1, lastExpandAtMs: 1000, nowMs: 20000 });
  assert.equal(grow.freeSlots, 1);
  assert.equal(grow.targetSlots, 2);
  assert.equal(grow.shouldRecordExpand, true);

  // inside target band [55,65] -> maintain current concurrency (not below budget, not above)
  const band = computeMachineSlots({ labels: [tag], budget, cpuPercent: 58, activeCount: 2, lastExpandAtMs: 1000, nowMs: 90000 });
  assert.equal(band.freeSlots, 0);
  assert.equal(band.targetSlots, 2);
  assert.equal(band.reason, 'within-target-band');

  // above target (66..69) -> hold, 0 new
  assert.equal(computeMachineSlots({ labels: [tag], budget, cpuPercent: 67, activeCount: 2 }).freeSlots, 0);
  // hard cap (>=70) -> 0 new even at active=0
  assert.equal(computeMachineSlots({ labels: [tag], budget, cpuPercent: 72, activeCount: 0 }).freeSlots, 0);
  // maxInstances cap -> 0 new even if cpu low
  assert.equal(computeMachineSlots({ labels: [tag], budget, cpuPercent: 10, activeCount: 3 }).freeSlots, 0);
  // freeMem below threshold blocks expansion (memory admission retained)
  const memHold = computeMachineSlots({ labels: [tag], budget, cpuPercent: 10, activeCount: 1, freeMemMb: 1024, nowMs: 90000 });
  assert.equal(memHold.freeSlots, 0);
  assert.equal(memHold.reason, 'low-memory-hold');
  // unknown freeMemMb does not block
  assert.equal(computeMachineSlots({ labels: [tag], budget, cpuPercent: 10, activeCount: 1, freeMemMb: null, nowMs: 90000 }).freeSlots, 1);
});

test('normalize keeps defaults (65/70) while allowing unconstrained values up to 100%, and file roundtrip works', (t) => {
  const d = normalizeCpuBudget(null);
  assert.equal(d.targetPercent, 65);
  assert.equal(d.hardCapPercent, 70);
  assert.equal(d.maxInstances, 3);
  const n = normalizeCpuBudget({ targetPercent: 100, hardCapPercent: 100, maxInstances: 16, deadbandPercent: 0, minExpandIntervalMs: 0, minFreeMemMbPerInstance: 0, enabled: true });
  assert.equal(n.hardCapPercent, 100);
  assert.equal(n.targetPercent, 100);
  assert.equal(n.maxInstances, 16);
  assert.equal(n.minFreeMemMbPerInstance, 0);
  const clamped = normalizeCpuBudget({ targetPercent: 150, hardCapPercent: 120, deadbandPercent: 150, maxInstances: 0, minExpandIntervalMs: -5, minFreeMemMbPerInstance: -10 });
  assert.equal(clamped.hardCapPercent, 100);
  assert.equal(clamped.targetPercent, 100);
  assert.equal(clamped.deadbandPercent, 100);
  assert.equal(clamped.maxInstances, 1);
  assert.equal(clamped.minExpandIntervalMs, 0);
  assert.equal(clamped.minFreeMemMbPerInstance, 0);
  const dir = mkdtempSync(join(tmpdir(), 'xw-cpubudget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = join(dir, 'cpu-budget.json');
  assert.equal(readCpuBudgetFile(file).targetPercent, 65);
  writeJsonAtomic(file, { enabled: true, targetPercent: 60, hardCapPercent: 100, maxInstances: 12 });
  const loaded = readCpuBudgetFile(file);
  assert.equal(loaded.targetPercent, 60);
  assert.equal(loaded.hardCapPercent, 100);
  assert.equal(loaded.maxInstances, 12);
});
