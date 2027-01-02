import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubEngine } from '../engine.mjs';

const SHA = 'a'.repeat(40);
const makeItems = (n) => Array.from({ length: n }, (_, i) => ({
  branch: 'main', sha: SHA, file: `unit-${i}.test.mjs`, kind: 'node', seconds: 10,
}));
const budget = (over = {}) => ({
  enabled: true, targetPercent: 65, hardCapPercent: 70, maxInstances: 3,
  deadbandPercent: 10, minExpandIntervalMs: 0, minFreeMemMbPerInstance: 2048, ...over,
});
const grantOf = (sessionId, offer) => ({
  sessionId, ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.token,
});

function harness(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-multi-'));
  const engines = [];
  let now = 1_760_000_000_000;
  const make = (extra = {}) => {
    const engine = new HubEngine({ now: () => now, ...opts, ...extra, dir });
    engines.push(engine);
    return engine;
  };
  t.after(() => {
    for (const e of engines.splice(0).reverse()) {
      try { e.close(); } catch { /* best-effort close before removing temp dir */ }
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { make, advance: (ms) => { now += ms; }, now: () => now };
}

test('untagged machines stay strictly single-slot even when cpu budget is enabled', async (t) => {
  const { make } = harness(t, { cpuBudgetOf: () => budget() });
  const hub = make();
  hub.submit({ id: randomUUID(), repo: 'repo', items: makeItems(4) });

  const s1 = randomUUID();
  assert.deepEqual(await hub.handle('m1', 'health', { sessionId: s1, cpuPercent: 70, busy: false }), { ok: true });
  // Ledger policy targetPercent is 75 (not budget.targetPercent=65): cpu=70 still gives 1 single slot.
  let node = hub.nodes().find((n) => n.machineId === 'm1');
  assert.equal(node.freeSlots, 1);
  assert.equal(node.multiInstance, false);
  assert.equal(node.targetSlots, 1);

  const p1 = await hub.handle('m1', 'pull', { sessionId: s1 });
  assert.equal(p1.ok, true);
  assert.ok(p1.offer);
  assert.equal(Object.hasOwn(p1, 'offers'), false, 'single-instance pull must not carry offers key');
  assert.equal(Object.hasOwn(p1.offer, 'sharedLease'), false);

  const p2 = await hub.handle('m1', 'pull', { sessionId: s1 });
  assert.deepEqual(p2, { ok: true, offer: null }, 'reserved unit blocks a second single-slot offer');

  const s2 = randomUUID();
  await hub.handle('m2', 'health', { sessionId: s2, cpuPercent: 80, busy: false, labels: ['gpu-host'] });
  node = hub.nodes().find((n) => n.machineId === 'm2');
  assert.equal(node.freeSlots, 0, 'cpu=80 is >= policy targetPercent 75');
  assert.equal(node.multiInstance, false);
  assert.deepEqual(await hub.handle('m2', 'pull', { sessionId: s2 }), { ok: true, offer: null });

  await hub.handle('m2', 'health', { sessionId: s2, cpuPercent: 10, busy: true });
  assert.equal(hub.nodes().find((n) => n.machineId === 'm2').freeSlots, 0, 'busy=true blocks single-slot machine');
  await hub.handle('m2', 'health', { sessionId: s2, cpuPercent: 74.9, busy: false });
  assert.equal(hub.nodes().find((n) => n.machineId === 'm2').freeSlots, 1);
});

test('multi-instance labelled machine follows target band, hard cap, memory gate and pull contract', async (t) => {
  const { make } = harness(t, { cpuBudgetOf: () => budget() });
  const hub = make();
  hub.submit({ id: randomUUID(), repo: 'repo', items: makeItems(8) });
  const mid = 'multi-1';
  const sessionId = randomUUID();
  const call = (op, body = {}) => hub.handle(mid, op, { sessionId, ...body });

  await call('health', { cpuPercent: 10, busy: false, labels: ['multi-instance'] });
  let m = hub.ledger.getMachine(mid);
  assert.equal(m.snapshot.freeSlots, 1);
  assert.equal(m.snapshot.targetSlots, 1);
  assert.equal(m.snapshot.multiInstance, true);
  assert.equal(hub.nodes().find((n) => n.machineId === mid).multiInstance, true);

  const r1 = await call('pull');
  assert.equal(r1.ok, true);
  assert.ok(Array.isArray(r1.offers));
  assert.equal(r1.offers.length, 1);
  assert.equal(r1.offer, r1.offers[0]);
  assert.equal(r1.offer.sharedLease, true);
  assert.equal(r1.offer.cpuHardCapPercent, 70);
  assert.equal(hub.ledger.getMachine(mid).reserved.length, 1);

  // busy=true does not gate multi-instance slots; ledger activeCount drives expansion.
  await call('health', { cpuPercent: 10, busy: true });
  m = hub.ledger.getMachine(mid);
  assert.equal(m.snapshot.targetSlots, 2);
  assert.equal(m.snapshot.freeSlots, 1);

  const r2 = await call('pull');
  assert.equal(r2.offers.length, 1);
  assert.equal(r2.offer.sharedLease, true);
  assert.notEqual(r2.offer.ledgerUnitId, r1.offer.ledgerUnitId);
  assert.equal(hub.ledger.getMachine(mid).reserved.length, 2);

  // [55, 65] target band with targetSlots exhausted by active=2 -> no more offers.
  await call('health', { cpuPercent: 58, busy: true });
  assert.equal(hub.ledger.getMachine(mid).snapshot.freeSlots, 0);
  assert.equal((await call('pull')).offer, null);

  // Above target (65) but below hard cap (70): hold, do not expand.
  await call('health', { cpuPercent: 67, busy: true });
  assert.equal(hub.ledger.getMachine(mid).snapshot.freeSlots, 0);
  assert.deepEqual(await call('pull'), { ok: true, offer: null });

  // At/above hard cap (70): stop taking work.
  await call('health', { cpuPercent: 72, busy: true });
  assert.equal(hub.ledger.getMachine(mid).snapshot.freeSlots, 0);
  assert.deepEqual(await call('pull'), { ok: true, offer: null });

  // Low memory blocks expansion; low disk bytes NEVER blocks scheduling.
  const memSession = randomUUID();
  const memCall = (op, body = {}) => hub.handle('multi-mem', op, { sessionId: memSession, ...body });
  await memCall('health', { cpuPercent: 10, busy: false, labels: ['multi-instance'], freeMemMb: 1024 });
  assert.equal(hub.ledger.getMachine('multi-mem').snapshot.freeSlots, 0);
  assert.deepEqual(await memCall('pull'), { ok: true, offer: null });

  await memCall('health', {
    cpuPercent: 10, busy: false, labels: ['multi-instance'],
    freeMemMb: 4096, diskFreeBytes: 1024, diskTotalBytes: 10_000_000_000,
  });
  assert.equal(hub.ledger.getMachine('multi-mem').snapshot.freeSlots, 1, 'disk free bytes must not gate scheduling');
  const memPull = await memCall('pull');
  assert.ok(memPull.offer, 'memory sufficient + disk nearly full still dispatches');
});

test('multi-instance pull returns multiple offers when targetSlots exceeds active', async (t) => {
  const { make } = harness(t, { cpuBudgetOf: () => budget() });
  const hub = make();
  hub.submit({ id: randomUUID(), repo: 'repo', items: makeItems(10) });
  const mid = 'multi-multi-offer';
  const sessionId = randomUUID();
  const call = (op, body = {}) => hub.handle(mid, op, { sessionId, ...body });

  // Grow targetSlots to 3 with active reaching 2 (one running + one reserved).
  await call('health', { cpuPercent: 10, busy: false, labels: ['multi-instance'] });
  const first = (await call('pull')).offer;
  assert.ok(first);
  const g1 = grantOf(sessionId, first);
  assert.equal((await call('accept', g1)).ok, true);
  assert.equal((await call('started', { ...g1, pid: 4321 })).ok, true);

  await call('health', { cpuPercent: 10, busy: true });
  const second = (await call('pull')).offers[0];
  assert.ok(second);
  assert.equal(hub.ledger.getMachine(mid).reserved.length, 1);

  await call('health', { cpuPercent: 10, busy: true });
  assert.equal(hub.ledger.getMachine(mid).snapshot.targetSlots, 3);
  assert.equal(hub.ledger.getMachine(mid).running.length + hub.ledger.getMachine(mid).reserved.length, 2);

  // Finish running unit: active drops to 1 while snapshot.targetSlots remains 3 -> free = 2 in one pull.
  assert.equal((await call('done', { ...g1, result: { code: 0, durationMs: 1000 } })).ok, true);
  assert.equal(hub.ledger.getMachine(mid).running.length, 0);
  assert.equal(hub.ledger.getMachine(mid).reserved.length, 1);

  const res = await call('pull');
  assert.equal(res.ok, true);
  assert.ok(Array.isArray(res.offers));
  assert.equal(res.offers.length, 2);
  assert.equal(res.offer, res.offers[0]);
  const ids = new Set(res.offers.map((o) => o.ledgerUnitId));
  assert.equal(ids.size, 2);
  for (const o of res.offers) {
    assert.equal(o.sharedLease, true);
    assert.equal(o.cpuHardCapPercent, 70);
    assert.notEqual(o.ledgerUnitId, second.ledgerUnitId);
  }
});

test('minExpandIntervalMs throttles upward expansion via lastExpandAt bookkeeping', async (t) => {
  const { make, advance, now } = harness(t, { cpuBudgetOf: () => budget({ minExpandIntervalMs: 15000 }) });
  const hub = make();
  hub.submit({ id: randomUUID(), repo: 'repo', items: makeItems(6) });
  const mid = 'multi-interval';
  const sessionId = randomUUID();
  const call = (op, body = {}) => hub.handle(mid, op, { sessionId, ...body });

  await call('health', { cpuPercent: 10, busy: false, labels: ['multi-instance'] });
  assert.equal(hub.lastExpandAt.has(mid), false, 'cold-start first slot does not record expand timestamp');
  await call('pull');

  advance(1000);
  await call('health', { cpuPercent: 10, busy: true });
  assert.equal(hub.ledger.getMachine(mid).snapshot.targetSlots, 2);
  assert.equal(hub.lastExpandAt.get(mid), now());
  await call('pull');

  advance(1000);
  await call('health', { cpuPercent: 10, busy: true });
  assert.equal(hub.ledger.getMachine(mid).snapshot.freeSlots, 0, 'inside minExpandIntervalMs window holds expansion');
  assert.deepEqual(await call('pull'), { ok: true, offer: null });

  advance(14000); // 15000ms since recorded expand timestamp
  await call('health', { cpuPercent: 10, busy: true });
  assert.equal(hub.ledger.getMachine(mid).snapshot.targetSlots, 3);
  assert.equal(hub.ledger.getMachine(mid).snapshot.freeSlots, 1);
});

test('extraLabelsOf, syncMachineLabels and restart label persistence', async (t) => {
  let extra = ['multi-instance'];
  const { make } = harness(t, {
    cpuBudgetOf: () => budget(),
    extraLabelsOf: (mid) => (mid === 'extra-node' ? extra : []),
  });
  const hub = make();
  hub.submit({ id: randomUUID(), repo: 'repo', items: makeItems(4) });
  const mid = 'extra-node';
  const sessionId = randomUUID();

  // Agent does not report labels, admin extraLabelsOf supplies multi-instance.
  await hub.handle(mid, 'health', { sessionId, cpuPercent: 10, busy: false });
  assert.deepEqual(hub.labelsFor(mid), ['multi-instance']);
  assert.equal(hub.ledger.getMachine(mid).snapshot.multiInstance, true);
  assert.ok((await hub.handle(mid, 'pull', { sessionId })).offer.sharedLease);

  // Agent labels are filtered and deduplicated against extra labels.
  await hub.handle(mid, 'health', {
    sessionId, cpuPercent: 10, busy: true,
    labels: ['gpu', 'gpu', 'multi-instance', 'bad label', 'x'.repeat(50)],
  });
  assert.deepEqual(hub.labelsFor(mid), ['gpu', 'multi-instance']);

  // Omitting labels in later health keeps previously reported agentLabels.
  await hub.handle(mid, 'health', { sessionId, cpuPercent: 10, busy: true });
  assert.deepEqual(hub.labelsFor(mid), ['gpu', 'multi-instance']);

  // Admin updates labels -> syncMachineLabels reflects immediately in nodes().
  extra = ['admin-only', 'gpu'];
  hub.syncMachineLabels(mid);
  assert.deepEqual(hub.nodes().find((n) => n.machineId === mid).labels, ['gpu', 'multi-instance', 'admin-only']);
  // Unknown machine sync is a safe no-op.
  hub.syncMachineLabels('never-seen');

  // After restart, reconcileOnStartup clears snapshots, so extraLabelsOf applies immediately and
  // agent-reported labels are restored by the next health (machines are not pullable before health).
  hub.close();
  const restartHub = make({ extraLabelsOf: (m) => (m === mid ? ['multi-instance'] : []), cpuBudgetOf: undefined });
  assert.ok(restartHub.labelsFor(mid).includes('multi-instance'));
  const sRestart = randomUUID();
  await restartHub.handle(mid, 'health', { sessionId: sRestart, cpuPercent: 10, busy: false, labels: ['gpu'] });
  assert.ok(restartHub.labelsFor(mid).includes('gpu'));
  assert.ok(restartHub.labelsFor(mid).includes('multi-instance'));
  assert.equal(restartHub.ledger.getMachine(mid).snapshot.multiInstance, true);
});

test('health display-only fields and diskDrive validation on nodes()', async (t) => {
  const { make } = harness(t);
  const hub = make();
  const sessionId = randomUUID();
  const emptySession = randomUUID();

  await hub.handle('disp', 'health', { sessionId, cpuPercent: 10, busy: false });
  let node = hub.nodes().find((n) => n.machineId === 'disp');
  assert.equal(node.freeMemMb, null);
  assert.equal(node.totalMemMb, null);
  assert.equal(node.diskFreeBytes, null);
  assert.equal(node.diskTotalBytes, null);
  assert.equal(node.diskDrive, null);

  assert.deepEqual(await hub.handle('disp', 'health', {
    sessionId, cpuPercent: 10, busy: false,
    freeMemMb: 4096, totalMemMb: 16384,
    diskFreeBytes: 123456789, diskTotalBytes: 999999999, diskDrive: 'D:\\',
  }), { ok: true });
  node = hub.nodes().find((n) => n.machineId === 'disp');
  assert.equal(node.freeMemMb, 4096);
  assert.equal(node.totalMemMb, 16384);
  assert.equal(node.diskFreeBytes, 123456789);
  assert.equal(node.diskTotalBytes, 999999999);
  assert.equal(node.diskDrive, 'D:\\');
  assert.equal(node.targetSlots, 1);
  assert.equal(node.multiInstance, false);

  // Invalid drive strings and negative sizes are rejected (not written to snapshot) without throwing.
  assert.deepEqual(await hub.handle('disp', 'health', {
    sessionId, cpuPercent: 10, busy: false,
    freeMemMb: -1, totalMemMb: -5, diskFreeBytes: -2, diskTotalBytes: -9, diskDrive: 'E:/evil',
  }), { ok: true });
  node = hub.nodes().find((n) => n.machineId === 'disp');
  assert.equal(node.freeMemMb, null);
  assert.equal(node.totalMemMb, null);
  assert.equal(node.diskFreeBytes, null);
  assert.equal(node.diskTotalBytes, null);
  assert.equal(node.diskDrive, null);

  await hub.handle('disp2', 'health', { sessionId: emptySession, cpuPercent: 10, busy: false, diskDrive: 'E:/evil' });
  assert.equal(hub.nodes().find((n) => n.machineId === 'disp2').diskDrive, null);

  await hub.handle('disp2', 'health', { sessionId: emptySession, cpuPercent: 10, busy: false, diskDrive: '/' });
  assert.equal(hub.nodes().find((n) => n.machineId === 'disp2').diskDrive, '/');
});

test('health latencyMs averages last 10 samples, ignores invalid values and resets per session', async (t) => {
  const { make } = harness(t);
  const hub = make();
  const s1 = randomUUID();
  const send = (body = {}) => hub.handle('lat', 'health', { sessionId: s1, cpuPercent: 10, busy: false, ...body });
  const latencyOf = () => hub.nodes().find((n) => n.machineId === 'lat').latencyMs;

  await send();
  assert.equal(latencyOf(), null, 'no sample reported yet');
  await send({ latencyMs: 20 });
  assert.equal(latencyOf(), 20);
  await send({ latencyMs: 40 });
  assert.equal(latencyOf(), 30, 'simple average of reported samples');
  await send({ latencyMs: -5 });
  assert.equal(latencyOf(), 30, 'invalid sample keeps previous average');
  await send({ latencyMs: 30001 });
  assert.equal(latencyOf(), 30, 'out-of-range sample ignored');
  for (let i = 0; i < 12; i += 1) await send({ latencyMs: 100 });
  assert.equal(latencyOf(), 100, 'sliding window of last 10 samples');

  const s2 = randomUUID();
  await hub.handle('lat', 'health', { sessionId: s2, cpuPercent: 10, busy: false });
  assert.equal(latencyOf(), null, 'new session clears previous latency average');
});

test('estimateOf skips CPU discount on multi-instance machines', async (t) => {
  const { make } = harness(t, { cpuBudgetOf: () => budget() });
  const hub = make();
  const sMulti = randomUUID(), sSingle = randomUUID();
  await hub.handle('em', 'health', { sessionId: sMulti, cpuPercent: 60, busy: false, labels: ['multi-instance'] });
  await hub.handle('es', 'health', { sessionId: sSingle, cpuPercent: 60, busy: false });
  const unit = { spec: { kind: 'node', file: 'a.test.mjs' }, standardSeconds: 100 };
  assert.equal(hub.ledger.estimateOf(unit, { machineId: 'em' }), 100);
  assert.equal(hub.ledger.estimateOf(unit, { machineId: 'es' }), 250);
});

test('done stores outputTail and 4000-char error in full result only, not compact summary', async (t) => {
  const { make } = harness(t);
  const hub = make();
  const jobId = randomUUID();
  hub.submit({ id: jobId, repo: 'repo', items: makeItems(1) });
  const sessionId = randomUUID();
  await hub.handle('n1', 'health', { sessionId, cpuPercent: 10, busy: false });
  const offer = (await hub.handle('n1', 'pull', { sessionId })).offer;
  const grant = grantOf(sessionId, offer);
  assert.equal((await hub.handle('n1', 'accept', grant)).ok, true);
  assert.equal((await hub.handle('n1', 'started', { ...grant, pid: 4321 })).ok, true);

  const outputTail = Array.from({ length: 2000 }, (_, i) => `line${i}`).join('\n');
  assert.ok(outputTail.length > 12000);
  const done = await hub.handle('n1', 'done', {
    ...grant,
    result: { code: 1, durationMs: 1234, error: 'E'.repeat(5000), failureKind: 'product', outputTail },
  });
  assert.deepEqual(done, { ok: true });

  const full = hub.ledger.getUnitResult(offer.ledgerUnitId).full;
  assert.ok(full);
  assert.equal(full.error.length, 4000);
  assert.equal(typeof full.outputTail, 'string');
  assert.ok(full.outputTail.length > 0 && full.outputTail.length <= 12000);
  assert.ok(full.outputTail.endsWith('line1999'));

  const compact = hub.ledger.getUnit(offer.ledgerUnitId).result;
  assert.equal(Object.hasOwn(compact, 'outputTail'), false);
  assert.equal(compact.error.length, 4000);

  const summaryUnit = hub.summary(jobId).units.find((u) => u.unitId === offer.ledgerUnitId);
  assert.ok(summaryUnit);
  assert.equal(Object.hasOwn(summaryUnit, 'outputTail'), false);
});

test('summary DISPATCH_DELAY accounts for freeSlots even when machine has running units', async (t) => {
  const { make, advance } = harness(t, { cpuBudgetOf: () => budget() });
  const hub = make();
  const jobId = randomUUID();
  hub.submit({ id: jobId, repo: 'repo', items: makeItems(3) });
  const mid = 'multi-delay';
  const sessionId = randomUUID();
  const call = (op, body = {}) => hub.handle(mid, op, { sessionId, ...body });

  await call('health', { cpuPercent: 10, busy: false, labels: ['multi-instance'] });
  const first = (await call('pull')).offer;
  const grant = grantOf(sessionId, first);
  assert.equal((await call('accept', grant)).ok, true);
  assert.equal((await call('started', { ...grant, pid: 4321 })).ok, true);

  // Keep freeSlots = 1 (targetSlots 2 - active 1) while running.length = 1.
  await call('health', { cpuPercent: 10, busy: true });
  let s = hub.summary(jobId);
  assert.equal(s.counts.pending, 2);
  assert.equal(s.alerts.some((a) => a.code === 'DISPATCH_DELAY'), false);

  // Stay within grant TTL (60s) and snapshot staleness (10s) while exceeding 60s idle window.
  advance(55_000);
  assert.equal((await call('renew', grant)).ok, true);
  await call('health', { cpuPercent: 10, busy: true });
  hub.summary(jobId);

  advance(7_000);
  await call('health', { cpuPercent: 10, busy: true });
  s = hub.summary(jobId);
  assert.ok(hub.nodes().find((n) => n.machineId === mid).running >= 1);
  assert.ok(hub.nodes().find((n) => n.machineId === mid).freeSlots > 0);
  assert.ok(s.alerts.some((a) => a.code === 'DISPATCH_DELAY'), 'free capacity with pending work must surface DISPATCH_DELAY');
});

test('exclusive visual / FPS measurement units never share a physical machine in either direction', async (t) => {
  const { isExclusiveMeasurementUnit } = await import('../engine.mjs');
  assert.equal(isExclusiveMeasurementUnit({ spec: { visual: { index: 0 } } }), true);
  assert.equal(isExclusiveMeasurementUnit({ spec: { kind: 'game-e2e', file: 'game-client/tests/e2e/town/45-plan43-town-performance.spec.ts' } }), true);
  assert.equal(isExclusiveMeasurementUnit({ spec: { kind: 'game-unit', file: 'game-client/tests/unit/core/doc43Performance.test.ts' } }), false);

  const { make } = harness(t, { cpuBudgetOf: () => budget() });
  const hub = make();
  const visualFile = 'game-client/tests/e2e/town/town.dynamic-visual-actions.spec.ts';
  const visualItems = [0, 1, 2].map((i) => ({
    branch: 'main', sha: SHA, file: visualFile, kind: 'game-e2e', seconds: 600,
    visual: { file: visualFile, index: i, count: 3 },
  }));
  hub.submit({ id: randomUUID(), repo: 'repo', items: visualItems });

  const machines = ['excl-m1', 'excl-m2', 'excl-m3'].map((mid) => {
    const sessionId = randomUUID();
    const call = (op, body = {}) => hub.handle(mid, op, { sessionId, ...body });
    const health = (over = {}) => call('health', {
      cpuPercent: 10, busy: false, labels: ['multi-instance'], visualShards: true,
      gpu: { model: 'TestGPU', kind: 'discrete' }, ...over,
    });
    return { mid, sessionId, call, health };
  });
  for (const m of machines) await m.health();

  // 3 台多实例机各领走 1 个独占视觉分片；m2 先停留在 reserved 窗口（尚未 accept）。
  const grants = [];
  for (let i = 0; i < 3; i++) {
    const m = machines[i];
    const p = await m.call('pull');
    assert.equal(p.offers.length, 1, `${m.mid} first pull gets exactly one visual shard`);
    assert.ok(p.offer.visual);
    assert.equal(hub.ledger.getUnit(p.offer.ledgerUnitId).exclusive, true);
    const g = grantOf(m.sessionId, p.offer);
    if (i !== 1) {
      assert.equal((await m.call('accept', g)).ok, true);
      assert.equal((await m.call('started', { ...g, pid: 4000 + i })).ok, true);
    }
    grants.push({ m, g });
  }

  // 3 台机器均扩出第 2 个空槽（targetSlots=2、active=1、free=1），提交普通单测后都不能并入独占测量机。
  hub.submit({
    id: randomUUID(), repo: 'repo',
    items: Array.from({ length: 4 }, (_, i) => ({
      branch: 'main', sha: SHA, file: `game-client/tests/unit/town/u${i}.test.ts`, kind: 'game-unit', seconds: 10,
    })),
  });
  for (let i = 0; i < 3; i++) {
    const m = machines[i];
    await m.health({ cpuPercent: 10, busy: true });
    assert.equal(hub.ledger.getMachine(m.mid).snapshot.targetSlots, 2, `${m.mid} multi-instance has an expanded free slot`);
    const p = await m.call('pull');
    assert.equal(p.offers.length, 0, `${m.mid} must not pack ordinary work beside an exclusive unit (reserved or running)`);
    assert.equal(p.offer, null);
  }

  // m2 的 reserved 独占单元正式开跑；m1 完成视觉分片后空闲，领到 1 个普通单测（此时只剩普通单测可领）。
  {
    const m2 = machines[1], g2 = grants[1].g;
    assert.equal((await m2.call('accept', g2)).ok, true);
    assert.equal((await m2.call('started', { ...g2, pid: 4001 })).ok, true);
  }
  const m1 = machines[0];
  assert.equal((await m1.call('done', { ...grants[0].g, result: { code: 0, durationMs: 1000 } })).ok, true);
  await m1.health();
  const onM1 = (await m1.call('pull')).offers;
  assert.equal(onM1.length, 1);
  assert.notEqual(hub.ledger.getUnit(onM1[0].ledgerUnitId).exclusive, true, 'ordinary unit must not be exclusive');
  const ug = grantOf(m1.sessionId, onM1[0]);
  assert.equal((await m1.call('accept', ug)).ok, true);
  assert.equal((await m1.call('started', { ...ug, pid: 4020 })).ok, true);
  await m1.health({ cpuPercent: 10, busy: true });
  assert.equal(hub.ledger.getMachine(m1.mid).snapshot.targetSlots, 2, 'm1 has expanded free slot while running ordinary unit');

  // 反向对称：机器已在跑普通单元且有空余多实例槽时，独占视觉 / FPS 单元也不能并进来。
  hub.submit({
    id: randomUUID(), repo: 'repo',
    items: [
      { branch: 'main', sha: SHA, file: visualFile, kind: 'game-e2e', seconds: 600, visual: { file: visualFile, index: 0, count: 1 } },
      { branch: 'main', sha: SHA, file: 'game-client/tests/e2e/town/45-plan43-town-performance.spec.ts', kind: 'game-e2e', seconds: 200 },
    ],
  });
  const m1PullWhileOrdinary = (await m1.call('pull')).offers;
  assert.ok(m1PullWhileOrdinary.every((o) => hub.ledger.getUnit(o.ledgerUnitId).exclusive !== true),
    'no exclusive visual/FPS unit may join m1 while ordinary work is running (ordinary work itself may pack)');
  assert.equal((await m1.call('done', { ...ug, result: { code: 0, durationMs: 1000 } })).ok, true);
  await m1.health();
  const exclOffers = (await m1.call('pull')).offers;
  assert.equal(exclOffers.length, 1, 'once idle, machine runs one exclusive unit solo');
  assert.notEqual(hub.ledger.getUnit(exclOffers[0].ledgerUnitId).exclusive, false);
});

test('ordinary units still pack multi-instance slots when no exclusive measurement is present', async (t) => {
  const { make } = harness(t, { cpuBudgetOf: () => budget() });
  const hub = make();
  hub.submit({ id: randomUUID(), repo: 'repo', items: makeItems(4) });
  const mid = 'plain-multi';
  const sessionId = randomUUID();
  const call = (op, body = {}) => hub.handle(mid, op, { sessionId, ...body });
  await call('health', { cpuPercent: 10, busy: false, labels: ['multi-instance'] });
  const p1 = (await call('pull')).offers;
  assert.equal(p1.length, 1);
  assert.notEqual(hub.ledger.getUnit(p1[0].ledgerUnitId).exclusive, true);
  const g1 = grantOf(sessionId, p1[0]);
  assert.equal((await call('accept', g1)).ok, true);
  assert.equal((await call('started', { ...g1, pid: 4100 })).ok, true);
  await call('health', { cpuPercent: 10, busy: true });
  const p2 = (await call('pull')).offers;
  assert.equal(p2.length, 1, 'ordinary units still expand multi-instance slots');
  assert.notEqual(p2[0].ledgerUnitId, p1[0].ledgerUnitId);
  assert.equal(hub.ledger.getMachine(mid).reserved.length + hub.ledger.getMachine(mid).running.length, 2);
});
