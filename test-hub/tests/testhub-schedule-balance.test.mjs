import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { balanceShards, medianOf, weightsFromDurations } from '../shard-balance.mjs';
import { readCaseDurations, recordCaseDurations } from '../case-durations.mjs';
import Reporter, { progressReader } from '../testagent/progress.mjs';
import { normalizeProgress } from '../../tools/testing/scheduler-ledger.mjs';
import { machineEligibility } from '../../tools/testing/scheduler-dispatch.mjs';
import { HubEngine } from '../engine.mjs';
import { validateConfig } from '../testagent/agent.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'th-b2-'));
  const state = { hub: null };
  t.after(async () => {
    try { if (state.hub) state.hub.close(); } catch { /* close best effort */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { dir, state };
}

test('balanceShards LPT balances unequal weights deterministically and falls back to round-robin for equal weights', () => {
  const hashes = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const weights = { a: 270, b: 260, c: 250, d: 240, e: 20, f: 20, g: 20, h: 20 };
  const out = balanceShards(hashes, 2, weights);
  assert.equal(out.length, 2);
  assert.deepEqual([...out[0], ...out[1]].sort(), [...hashes].sort());
  const sum = (arr) => arr.reduce((acc, h) => acc + weights[h], 0);
  const diff = Math.abs(sum(out[0]) - sum(out[1]));
  assert.ok(diff <= 20, `buckets should be close in weight, got sums ${sum(out[0])}, ${sum(out[1])}`);
  assert.deepEqual(balanceShards(hashes, 2, weights), out, 'deterministic');

  const equal = balanceShards(['h0', 'h1', 'h2', 'h3', 'h4'], 3, {});
  assert.deepEqual(equal, [['h0', 'h3'], ['h1', 'h4'], ['h2']], 'equal weights produce classic round-robin order');

  assert.equal(medianOf([3, 1, 2]), 2);
  assert.equal(medianOf([1, 2, 3, 4]), 2.5);
  assert.deepEqual(weightsFromDurations({ aaa: [100, 300, 200] }), { aaa: 1 });
  const rel = weightsFromDurations({ slow: [400], mid: [200], fast: [100] });
  assert.deepEqual(rel, { slow: 2, mid: 1, fast: 0.5 }, 'weights normalized to baseline median so unsampled default 1 is on the same scale');
  const partialLpt = balanceShards(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'], 2, { h1: rel.slow, h2: rel.fast });
  assert.deepEqual([...partialLpt[0], ...partialLpt[1]].sort(), ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
  assert.ok(Math.abs(partialLpt[0].length - partialLpt[1].length) <= 1, 'partial samples must never collapse all unsampled items into one bucket');
});

test('progress reporter/reader and normalizeProgress carry anonymous index and durations without titles', () => {
  const f = 'shard.spec.ts';
  const report = new Reporter();
  report.publish = () => {};
  const t1 = { id: 't1', expectedStatus: 'passed', location: { file: f } };
  const t2 = { id: 't2', expectedStatus: 'passed', location: { file: f } };
  report.onBegin({}, { allTests: () => [t1, t2] });
  report.onTestBegin(t2); // 故意不按数组顺序执行，也按 allTests 序号对应
  report.onTestEnd(t2, { status: 'passed', duration: 1234 });
  report.onTestBegin(t1);
  report.onTestEnd(t1, { status: 'passed', duration: 4567 });

  const payload = report.payload();
  assert.equal(payload.caseIndex, 1);
  assert.deepEqual(payload.caseDurations, [{ i: 2, ms: 1234 }, { i: 1, ms: 4567 }]);
  assert.ok(!JSON.stringify(payload).includes('t1') || JSON.stringify(payload).includes('shard.spec.ts'));

  const read = progressReader(['game-client/tests/e2e/' + f]);
  const parsed = read('@@testhub-case@@' + JSON.stringify(payload) + '\n');
  assert.deepEqual(parsed.caseDurations, [{ i: 2, ms: 1234 }, { i: 1, ms: 4567 }]);
  assert.equal(read('@@testhub-case@@' + JSON.stringify({ ...payload, caseIndex: 0 }) + '\n'), undefined);
  assert.equal(read('@@testhub-case@@' + JSON.stringify({ ...payload, caseDurations: [{ i: 1, ms: -5 }] }) + '\n'), undefined);

  const norm = normalizeProgress(parsed);
  assert.deepEqual(norm.caseDurations, [{ i: 2, ms: 1234 }, { i: 1, ms: 4567 }]);
  // 白名单拒绝带标题或任意额外键的条目
  assert.equal(normalizeProgress({ ...parsed, caseDurations: [{ i: 1, ms: 10, title: 'leak' }] }), null);
  assert.equal(normalizeProgress({ ...parsed, caseIndex: 3 }), null);
});

test('case-durations records samples mapped to shard-ordered caseHash and reads back', (t) => {
  const { dir } = tempDir(t);
  const hashA = 'a'.repeat(64), hashB = 'b'.repeat(64), hashC = 'c'.repeat(64);
  // 注意：visual.shards 取 visual.index 槽；构造 shards 与 index 对齐
  const visual = { index: 1, plan: { runners: { 'x.spec.ts': { cases: [hashB, hashC, hashA], shards: [[hashA], [hashB, hashC]] } } } };
  // 部分条目（3 条对应 2 个 hash）或聚合单条绝不写入（防止把整片聚合耗时错记给第一个 case）
  assert.equal(recordCaseDurations(dir, 'x.spec.ts', visual, [{ i: 1, ms: 111 }, { i: 2, ms: 222 }, { i: 3, ms: 999 }]), 0);
  assert.equal(recordCaseDurations(dir, 'x.spec.ts', visual, [{ i: 1, ms: 5000 }]), 0);
  assert.equal(readCaseDurations(dir) && Object.keys(readCaseDurations(dir)).length, 0);
  // 完整 1:1 对齐时写入
  assert.equal(recordCaseDurations(dir, 'x.spec.ts', visual, [{ i: 1, ms: 111 }, { i: 2, ms: 222 }]), 2);
  const stored = readCaseDurations(dir);
  assert.deepEqual(stored[hashB], [111]);
  assert.deepEqual(stored[hashC], [222]);
  assert.equal(stored[hashA], undefined);
});

test('machine labels: requireLabels waits with NO_CAPACITY instead of blocking forever', async (t) => {
  assert.equal(
    machineEligibility({ spec: { requireLabels: ['perf-host'] } }, { machineId: 'plain', available: true, labels: [] }).code,
    'NO_CAPACITY',
  );
  assert.equal(
    machineEligibility({ spec: { requireLabels: ['perf-host'] } }, { machineId: 'perf', available: true, labels: ['perf-host'] }).ok,
    true,
  );

  const { dir, state } = tempDir(t);
  let now = 1_000_000;
  const hub = new HubEngine({ dir, now: () => now, policyOf: () => ({ enabled: true, delivery: 'auto' }) });
  state.hub = hub;
  hub.submit({
    id: randomUUID(), repo: 'r',
    items: [{ branch: 'main', sha: 'a'.repeat(40), file: 'perf.spec.ts', kind: 'game-e2e', seconds: 75, files: ['perf.spec.ts'], requireLabels: ['perf-host'] }],
  });
  const plainHealth = (machineId, sessionId, labels) => hub.handle(machineId, 'health', {
    sessionId, cpuPercent: 10, busy: false, elevated: true, ...(labels ? { labels } : {}),
  });
  const plainSession = randomUUID();
  await plainHealth('plain-node', plainSession, undefined);
  const pulled = await hub.handle('plain-node', 'pull', { sessionId: plainSession });
  assert.equal(pulled.offer, null);
  const midCheck = hub.list().flatMap((s) => s.units)[0];
  assert.equal(midCheck.state, 'pending', 'no machine with label yet must stay pending, never permanent blocked');

  const perfSession = randomUUID();
  await plainHealth('perf-node', perfSession, ['perf-host']);
  const got = await hub.handle('perf-node', 'pull', { sessionId: perfSession });
  assert.ok(got.offer, 'labelled machine receives the unit');
  const nodes = hub.nodes();
  assert.deepEqual(nodes.find((n) => n.machineId === 'perf-node')?.labels, ['perf-host']);

  const cfgBase = { url: 'http://127.0.0.1:12345', token: 'tok', machineId: 'm', dir: '/tmp/x', repos: { r: { path: '/tmp/r', profile: 'node' } } };
  assert.deepEqual(validateConfig(cfgBase).labels, undefined);
  assert.deepEqual(validateConfig({ ...cfgBase, labels: ['perf-host'] }).labels, ['perf-host']);
  assert.throws(() => validateConfig({ ...cfgBase, labels: ['bad label'] }));
});

test('dispatch estimate uses historical median duration for visual units instead of 75s standardSeconds', async (t) => {
  const { dir, state } = tempDir(t);
  let now = 1_000_000;
  const hub = new HubEngine({ dir, now: () => now, policyOf: () => ({ enabled: true, delivery: 'auto' }) });
  state.hub = hub;

  const visualFile = 'game-client/tests/e2e/home/sample.dynamic-visual.spec.ts';
  const plan = { runners: { [visualFile]: { shardCount: 12, cases: ['h1'], shards: [['h1']] } } };
  const makeItem = (tag) => ({
    branch: 'main', sha: 'b'.repeat(40), file: visualFile, kind: 'game-e2e', seconds: 75, files: [visualFile],
    visual: { index: tag, count: 12, plan },
  });
  const id1 = randomUUID();
  hub.submit({ id: id1, repo: 'r', items: [makeItem(0)] });
  const sessionId = randomUUID();
  const health = () => hub.handle('node1', 'health', { sessionId, cpuPercent: 0, busy: false, elevated: true, visualShards: true });
  await health();
  const pulled = await hub.handle('node1', 'pull', { sessionId });
  assert.ok(pulled.offer);
  const grant = { sessionId, ledgerUnitId: pulled.offer.ledgerUnitId, epoch: pulled.offer.epoch, attempt: pulled.offer.attempt, token: pulled.offer.token };
  await hub.handle('node1', 'accept', grant);
  now += 2000;
  await hub.handle('node1', 'started', { ...grant, pid: 12345 });
  // 模拟 30 分钟执行期间按 10s 周期续约（与真实 agent 续约一致，否则租约过期 done 被拒）
  for (let t = 0; t < 180; t++) {
    now += 10_000;
    await hub.handle('node1', 'renew', { ...grant, silentMs: 0 });
  }
  const done = await hub.handle('node1', 'done', {
    ...grant,
    result: {
      code: 0, durationMs: 1802_000, error: null, failureKind: null,
      progress: { total: 1, passed: 1, failed: 0, skipped: 0, current: visualFile.split('/').pop(), caseDurations: [{ i: 1, ms: 1800_000 }] },
    },
  });
  assert.equal(done.ok, true, JSON.stringify(done));

  const id2 = randomUUID();
  hub.submit({ id: id2, repo: 'r', items: [makeItem(1)] });
  const realUnits = Object.values(hub.ledger.state.units).filter((u) => u.requests?.includes(id2));
  assert.equal(realUnits.length, 1);
  const estimateSeconds = hub.ledger.estimateOf(realUnits[0], { machineId: 'node1' });
  assert.ok(Math.abs(estimateSeconds - 1800) < 2, `expected ~1800s estimate from history, got ${estimateSeconds}`);
  // 对照：该机器 CPU 0% 时 standardSeconds=75 的旧公式给 75/1=75s，现在被历史中位数替换
  const plainUnit = { spec: { kind: 'game-unit', seconds: 15, files: ['a.test.ts'] }, files: ['a.test.ts'] };
  assert.equal(hub.ledger.estimateOf(plainUnit, { machineId: 'node1' }), 15, 'non-visual without samples falls back to standardSeconds');
});

test('visual.mjs default split uses LPT balance only when weights supplied, and balanceVisual:false keeps manifest order', async (t) => {
  // 通过 testhub-visual.test.mjs 同款夹具简单核对权重分流与默认行为
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { MANIFEST_PATH, serializeCaseManifest, buildCaseManifest, shardCases } = await import('../../game-client/tests/dynamic-visual/selection.mjs');
  const { splitVisualItems } = await import('../visual.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'th-b2-vsplit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@x.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
  git('init', '--quiet', '-b', 'main');
  const spec = 'game-client/tests/e2e/home/bal.dynamic-visual.spec.ts';
  const scenario = { id: 'bal', domain: 'home', dependencies: ['game-client/tests/dynamic-visual/balScenario.ts'] };
  const entries = Array.from({ length: 8 }, (_, i) => ({ scenario, case: { id: `c${i}`, dependencies: [spec], timeline: { kind: 'fixed-phase', minFrames: 1 } }, caseKey: `c${i}` }));
  const { manifest } = buildCaseManifest({ runners: [{ file: spec, kind: 'e2e', runner: 'lab', scenarios: ['bal'], shardCount: 2 }], entries, sources: scenario.dependencies, read: () => 'v1', generator: 'b2' });
  mkdirSync(join(dir, 'game-client/tests/dynamic-visual'), { recursive: true });
  mkdirSync(join(dir, 'game-client/tests/e2e/home'), { recursive: true });
  writeFileSync(join(dir, MANIFEST_PATH), serializeCaseManifest(manifest));
  writeFileSync(join(dir, 'game-client/tests/dynamic-visual/balScenario.ts'), 'v1');
  writeFileSync(join(dir, spec), '// s\n');  git('add', '-A'); git('commit', '--quiet', '--no-gpg-sign', '-m', 'm');
  const sha = git('rev-parse', 'HEAD').toString().trim();
  const hashes = manifest.cases.map((c) => c.caseHash);

  const original = await splitVisualItems({ root: dir, items: [{ sha, branch: 'main', kind: 'game-e2e', file: spec, seconds: 75 }], balanceVisual: false });
  const originalSlots = original.map((e) => e.visual.plan.runners[spec].cases);
  assert.deepEqual(originalSlots, shardCases(hashes, 2));

  const weights = { [hashes[0]]: 1000, [hashes[1]]: 1000, [hashes[2]]: 10, [hashes[3]]: 10, [hashes[4]]: 10, [hashes[5]]: 10, [hashes[6]]: 10, [hashes[7]]: 10 };
  const balanced = await splitVisualItems({ root: dir, items: [{ sha, branch: 'main', kind: 'game-e2e', file: spec, seconds: 75 }], weights });
  const bSlots = balanced.map((e) => e.visual.plan.runners[spec].cases);
  assert.equal(bSlots.length, 2);
  assert.equal(bSlots[0].reduce((s, h) => s + weights[h], 0), 1030);
  assert.equal(bSlots[1].reduce((s, h) => s + weights[h], 0), 1030);
  assert.deepEqual([...bSlots[0], ...bSlots[1]].sort(), [...hashes].sort());

  // 显式请求分片下标时，即使给了不均衡 weights 也绝不 LPT 跨片重排：返回的必须是 manifest 原始分片内容
  const onlyShard1 = await splitVisualItems({
    root: dir,
    items: [{ sha, branch: 'main', kind: 'game-e2e', file: spec, seconds: 75 }],
    shardIndices: { [spec]: [1] },
    weights,
    balanceVisual: true,
  });
  assert.equal(onlyShard1.length, 1);
  assert.equal(onlyShard1[0].visual.index, 1);
  assert.deepEqual(onlyShard1[0].visual.plan.runners[spec].cases, shardCases(hashes, 2)[1]);
  assert.deepEqual(onlyShard1[0].visual.plan.runners[spec].shards[1], shardCases(hashes, 2)[1]);
});
