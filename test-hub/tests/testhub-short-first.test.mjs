// 71 号 TestHub 出结果效率专项：同批短任务优先、跨批饥饿优先、仅长任务照常派发、视觉分片估时隔离。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SchedulerLedger } from '../../tools/testing/scheduler-ledger.mjs';
import { DEFAULT_SCHEDULER_POLICY } from '../../tools/testing/scheduler-policy.mjs';
import { HubEngine } from '../engine.mjs';

const VISUAL_A = 'game-client/tests/e2e/home/home.dynamic-visual-long.spec.ts';
const VISUAL_B = 'game-client/tests/e2e/pet/pet.dynamic-visual-garments.spec.ts';
const NORMAL_E2E = 'game-client/tests/e2e/home/home.spec.ts';
const health = (cpuPercent = 8) => ({ sessionId: randomUUID(), cpuPercent, cpus: 4, busy: false });

function makeHub(t) {
  const dir = mkdtempSync(join(tmpdir(), 'xw-short-first-'));
  const clock = { now: 1_800_000_000_000 };
  const hub = new HubEngine({ dir, now: () => clock.now });
  t.after(() => {
    try { hub.close(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { hub, clock };
}

function makeLedger(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'xw-short-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const now = 1_800_000_000_000;
  return new SchedulerLedger({ dir, now: () => now, ...options }).load();
}

const unitOf = (unitId, kind, seconds) => ({
  unitId, key: unitId, phaseId: kind, phaseKind: kind === 'game-e2e' ? 'e2e' : 'unit', kind,
  files: [`game-client/tests/${unitId}.ts`], standardSeconds: seconds,
  spec: { kind, file: `game-client/tests/${unitId}.ts`, seconds },
});

test('SchedulerLedger forwards optional same-request unitOrder and keeps critical path by default', (t) => {
  const pull = (options) => {
    const ledger = makeLedger(t, options);
    ledger.machineReady({ machineId: 'm', sessionId: 's', hostInfo: { selfStop: true } });
    ledger.machineSnapshot({ machineId: 'm', sessionId: 's', snapshot: { seq: 1, freeSlots: 1, machineCpuPercent: 10 } });
    ledger.submitRequest({
      request: { requestId: 'r', runId: 'r' },
      units: [unitOf('e2e', 'game-e2e', 600), unitOf('short', 'game-unit', 10)],
    });
    return ledger.offerUnits({ machineId: 'm', sessionId: 's', freeSlots: 1, maxOffers: 1 }).offers[0];
  };
  assert.equal(pull({})?.ledgerUnitId, 'e2e', 'default ledger still orders by critical path seconds');
  const nonGameE2e = (unit) => Number((unit.spec?.kind ?? unit.kind) === 'game-e2e');
  assert.equal(pull({ unitOrder: (a, b) => nonGameE2e(a) - nonGameE2e(b) })?.ledgerUnitId, 'short', 'optional hint is passed through');
});

test('TestHub same batch runs non-game-e2e units before game-e2e and keeps same-class critical path', async (t) => {
  const { hub } = makeHub(t);
  const id = randomUUID();
  hub.submit({
    id, repo: 'repo', items: [
      { kind: 'game-e2e', file: 'game-client/tests/e2e/a.spec.ts', seconds: 600 },
      { kind: 'game-e2e', file: 'game-client/tests/e2e/b.spec.ts', seconds: 700 },
      { kind: 'game-unit', file: 'game-client/tests/unit/a.test.ts', seconds: 10 },
      { kind: 'game-unit', file: 'game-client/tests/unit/b.test.ts', seconds: 40 },
    ],
  });
  const h = health();
  await hub.handle('n', 'health', h);
  const { offer } = await hub.handle('n', 'pull', { sessionId: h.sessionId });
  assert.ok(offer);
  assert.equal(offer.kind, 'game-unit', 'short non-E2E unit goes ahead of long game-e2e');
  assert.equal(offer.file, 'game-client/tests/unit/b.test.ts', 'non-E2E units still follow critical path seconds');
});

test('TestHub cross-batch starvation priority still outranks same-batch short-first order', async (t) => {
  const { hub, clock } = makeHub(t);
  const oldId = randomUUID();
  const freshId = randomUUID();
  hub.submit({ id: oldId, repo: 'repo', items: [{ kind: 'game-e2e', file: 'game-client/tests/e2e/old.spec.ts', seconds: 600 }] });
  const oldRequest = hub.ledger.state.requests[oldId];
  oldRequest.allocatedSeconds = 9000;
  oldRequest.lastServedAt = clock.now - (DEFAULT_SCHEDULER_POLICY.dispatch.fairnessWindowMs + 60_000);
  hub.submit({ id: freshId, repo: 'repo', items: [{ kind: 'game-unit', file: 'game-client/tests/unit/fresh.test.ts', seconds: 10 }] });
  const h = health();
  await hub.handle('n', 'health', h);
  const { offer } = await hub.handle('n', 'pull', { sessionId: h.sessionId });
  assert.ok(offer);
  assert.equal(offer.kind, 'game-e2e', 'starved older request wins over fresh short unit');
  assert.equal(offer.file, 'game-client/tests/e2e/old.spec.ts');
});

test('TestHub dispatches long-only batches promptly without idle waiting', async (t) => {
  const { hub } = makeHub(t);
  const id = randomUUID();
  hub.submit({
    id, repo: 'repo', items: [
      { kind: 'game-e2e', file: 'game-client/tests/e2e/short.spec.ts', seconds: 300 },
      { kind: 'game-e2e', file: 'game-client/tests/e2e/long.spec.ts', seconds: 700 },
    ],
  });
  const h = health();
  await hub.handle('n', 'health', h);
  const { offer } = await hub.handle('n', 'pull', { sessionId: h.sessionId });
  assert.ok(offer, 'batch with only game-e2e units must still dispatch');
  assert.equal(offer.kind, 'game-e2e');
  assert.equal(offer.file, 'game-client/tests/e2e/long.spec.ts', 'game-e2e critical path order is preserved');
  assert.equal(hub.summary(id).counts.reserved, 1);
});

test('TestHub ETA isolates visual shards by runner file and samples only same-repo passed records', async (t) => {
  const { hub } = makeHub(t);
  const machineId = 'n';
  const sessionId = randomUUID();
  let snapshotSeq = 0;
  const seedNo = { value: 0 };
  hub.ledger.machineReady({ machineId, sessionId, hostInfo: { selfStop: true } });
  hub.ledger.machineSnapshot({ machineId, sessionId, snapshot: { seq: ++snapshotSeq, freeSlots: 1, visualShards: true, machineCpuPercent: 10 } });

  const seed = async ({ repo = 'repo-a', file, visual = null, durationMs, status = 'passed', code = 0, failureKind = null }) => {
    const index = ++seedNo.value;
    const requestId = `seed-${index}`;
    const unitId = `seed-unit-${index}`;
    const kind = 'game-e2e';
    const spec = { kind, file, seconds: 60, ...(visual ? { visual } : {}) };
    hub.ledger.submitRequest({
      request: { requestId, repo, runId: requestId },
      units: [{
        unitId, key: unitId, phaseId: kind, phaseKind: 'e2e', kind, files: [file], standardSeconds: 60,
        ...(visual ? { visual } : {}), spec,
      }],
    });
    const offer = hub.ledger.offerUnits({ machineId, sessionId, freeSlots: 1, maxOffers: 1 }).offers.find((entry) => entry.ledgerUnitId === unitId);
    assert.ok(offer, `seed ${index} offered`);
    assert.equal(hub.ledger.acceptOffer({ machineId, sessionId, ledgerUnitId: unitId, epoch: offer.epoch, token: offer.leaseToken }).ok, true);
    const result = await hub.ledger.completeUnit({
      machineId, sessionId, ledgerUnitId: unitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.leaseToken,
      result: { status, code, failureKind, durationMs, prepareMs: 0, tests: [] },
    });
    assert.equal(result.ok, true);
  };

  // 同仓库已通过：visual A 400s、普通 E2E 120s。
  for (const durationMs of [400_000, 400_000]) await seed({ file: VISUAL_A, visual: { index: 0, count: 2 }, durationMs });
  for (const durationMs of [120_000, 120_000]) await seed({ file: NORMAL_E2E, durationMs });
  // 其它仓库的同文件 visual 样本、同仓库失败/中断样本都不得混入。
  for (const durationMs of [9_000_000, 9_000_000]) await seed({ repo: 'repo-b', file: VISUAL_A, visual: { index: 0, count: 2 }, durationMs });
  for (const durationMs of [8_000_000, 8_000_000]) await seed({ file: VISUAL_A, visual: { index: 0, count: 2 }, durationMs, status: 'failed', code: 130, failureKind: 'product' });

  const activeVisualA = randomUUID();
  const activeVisualB = randomUUID();
  const activeNormal = randomUUID();
  const activeOtherRepo = randomUUID();
  hub.submit({ id: activeVisualA, repo: 'repo-a', items: [{ kind: 'game-e2e', file: VISUAL_A, files: [VISUAL_A], seconds: 75, visual: { index: 0, count: 2 } }] });
  hub.submit({ id: activeVisualB, repo: 'repo-a', items: [{ kind: 'game-e2e', file: VISUAL_B, files: [VISUAL_B], seconds: 75, visual: { index: 0, count: 2 } }] });
  hub.submit({ id: activeNormal, repo: 'repo-a', items: [{ kind: 'game-e2e', file: NORMAL_E2E, seconds: 75 }] });
  hub.submit({ id: activeOtherRepo, repo: 'repo-b', items: [{ kind: 'game-e2e', file: VISUAL_A, files: [VISUAL_A], seconds: 75, visual: { index: 1, count: 2 } }] });

  const h = health();
  await hub.handle('n', 'health', h);
  assert.equal(hub.summary(activeVisualA).etaSeconds, 400, 'visual runner file uses its own passed 400s samples only');
  assert.equal(hub.summary(activeNormal).etaSeconds, 120, 'ordinary E2E is not polluted by visual samples');
  assert.equal(hub.summary(activeVisualB).etaSeconds, 75, 'a different visual runner file does not borrow VISUAL_A samples');
  assert.equal(hub.summary(activeOtherRepo).etaSeconds, 9000, 'other repo uses its own samples, not repo-a');
});

test('in one batch an ordinary browser spec starts before a long visual shard', async t => {
  const { hub } = makeHub(t);
  hub.submit({ id: randomUUID(), repo: 'repo', items: [
    { kind: 'game-e2e', file: VISUAL_A, seconds: 1800, visual: { index: 0, count: 2 } },
    { kind: 'game-e2e', file: NORMAL_E2E, seconds: 75 },
  ] });
  const h = { ...health(), visualShards: true };
  await hub.handle('a', 'health', h);
  const { offer } = await hub.handle('a', 'pull', h);
  assert.equal(offer.file, NORMAL_E2E);
  const grant = { sessionId: h.sessionId, ...offer };
  assert.ok((await hub.handle('a', 'accept', grant)).ok);
  assert.ok((await hub.handle('a', 'started', { ...grant, pid: 123 })).ok);
  await hub.handle('a', 'health', { ...h, busy: true });
  const other = { ...health(), visualShards: true };
  await hub.handle('b', 'health', other);
  assert.equal((await hub.handle('b', 'pull', other)).offer.file, VISUAL_A);
});
