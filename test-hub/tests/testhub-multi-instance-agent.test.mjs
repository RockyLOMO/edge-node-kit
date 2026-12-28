import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createUnitRunner, runAgent } from '../testagent/agent.mjs';
import { createLeasePool } from '../testagent/lease.mjs';
import { cleanupSlotCheckout, prepare } from '../checkout.mjs';

const hexToken = (bytes = 16) => randomBytes(bytes).toString('hex');

function makeTempDir(t, prefix = 'th-agent-b-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best effort */ }
  });
  return dir;
}

function baseConfig(dir, overrides = {}) {
  return {
    url: 'http://127.0.0.1:9876/testhub',
    token: hexToken(),
    machineId: 'agent-b-test',
    dir,
    repos: { demo: { path: join(dir, 'seed'), profile: 'node' } },
    ...overrides,
  };
}

function makeOffer(overrides = {}) {
  return {
    ledgerUnitId: randomBytes(32).toString('hex'),
    epoch: 0,
    attempt: 1,
    token: hexToken(),
    repo: 'demo',
    branch: 'main',
    sha: 'a'.repeat(40),
    file: 'ok.test.mjs',
    kind: 'node',
    delivery: 'auto',
    ...overrides,
  };
}

function makeNoopLeasePool() {
  return { calls: 0, closed: false, run(fn) { this.calls += 1; return fn({}); }, async close() { this.closed = true; } };
}

test('createLeasePool shares one outer withCpuGroup across concurrent runs, honors idle grace and close()', async () => {
  let outerCalls = 0;
  let loadCalls = 0;
  let activeOuter = 0;
  let releasedOuter = 0;
  const optsSeen = [];
  const fakeLoad = () => {
    loadCalls += 1;
    return {
      withCpuGroup: async (cb, opts) => {
        outerCalls += 1;
        activeOuter += 1;
        optsSeen.push(opts);
        try {
          await cb({ groupName: 'Local\\Xiaowang.Tests.fake-123', env: { XIAOWANG_CPU_GROUP: 'Local\\Xiaowang.Tests.fake-123' } });
        } finally {
          activeOuter -= 1;
          releasedOuter += 1;
        }
      },
    };
  };

  const pool = createLeasePool({ loadResources: fakeLoad, idleMs: 20 });
  try {
    const results = await Promise.all([
      pool.run(async (env) => { await new Promise((r) => setTimeout(r, 30)); return env.XIAOWANG_CPU_GROUP + '-a'; }, { hardCapPercent: 65 }),
      pool.run(async (env) => { await new Promise((r) => setTimeout(r, 30)); return env.XIAOWANG_CPU_GROUP + '-b'; }),
      pool.run(async (env) => { await new Promise((r) => setTimeout(r, 30)); return env.XIAOWANG_CPU_GROUP + '-c'; }),
    ]);
    assert.deepEqual(results, ['Local\\Xiaowang.Tests.fake-123-a', 'Local\\Xiaowang.Tests.fake-123-b', 'Local\\Xiaowang.Tests.fake-123-c']);
    assert.equal(outerCalls, 1, 'concurrent runs share one CPU group session');
    assert.equal(loadCalls, 1, 'loadResources only loaded once');
    assert.equal(optsSeen[0].hardCapPercent, 65);
    assert.equal(optsSeen[0].taskId, undefined, 'withCpuGroup never passes scheduler queue taskId');
    assert.equal(activeOuter, 1, 'outer CPU group still held during idle grace window');

    // 宽限期内新任务复用同一会话，不新开 CPU 组。
    const again = await pool.run(async (env) => env.XIAOWANG_CPU_GROUP);
    assert.equal(again, 'Local\\Xiaowang.Tests.fake-123');
    assert.equal(outerCalls, 1, 'task arriving inside idleMs reuses session');

    // 宽限期结束后释放外层会话。
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(releasedOuter, 1, 'outer CPU group released after idleMs with no tasks');
    assert.equal(activeOuter, 0);

    // 下一次任务重建会话，close() 立即释放不等 idleMs。
    await pool.run(async (env) => env.XIAOWANG_CPU_GROUP, { hardCapPercent: 60 });
    assert.equal(outerCalls, 2);
    assert.equal(optsSeen[1].hardCapPercent, 60);
    assert.equal(releasedOuter, 1);
    await pool.close();
    assert.equal(releasedOuter, 2, 'close() releases outer session promptly');
    await assert.rejects(pool.run(async () => 1), /closed/);
  } finally {
    await pool.close();
  }

  // 外层抛错：等待会话就绪的 run 拒绝且不永久挂起，下一轮可重建会话。
  let attempt = 0;
  const flakyPool = createLeasePool({
    loadResources: () => ({
      withCpuGroup: async (cb) => {
        attempt += 1;
        if (attempt === 1) throw new Error('slot busy denied');
        await cb({ groupName: 'Local\\Xiaowang.Tests.recovered-token', env: { XIAOWANG_CPU_GROUP: 'Local\\Xiaowang.Tests.recovered-token' } });
      },
    }),
    idleMs: 10,
  });
  try {
    await assert.rejects(flakyPool.run(async () => 'never'), /slot busy denied/);
    const ok = await flakyPool.run(async (env) => env.XIAOWANG_CPU_GROUP);
    assert.equal(ok, 'Local\\Xiaowang.Tests.recovered-token');
    assert.equal(attempt, 2);
  } finally {
    await flakyPool.close();
  }
});

test('cleanupSlotCheckout removes slot junctions without touching seed modules and rejects escapes; prepare validates slotKey', async (t) => {
  const dir = makeTempDir(t);
  const seedRoot = join(dir, 'seed-modules');
  mkdirSync(join(seedRoot, 'pkg'), { recursive: true });
  writeFileSync(join(seedRoot, 'keep.txt'), 'seed-keep');
  writeFileSync(join(seedRoot, 'pkg', 'index.js'), 'module.exports = 1;');

  // 形态 A：node_modules 本身是 junction 指向种子目录。
  const slotA = join(dir, 'checkouts', 'repo', 'slot-abc');
  mkdirSync(slotA, { recursive: true });
  writeFileSync(join(slotA, 'file.txt'), 'x');
  symlinkSync(seedRoot, join(slotA, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

  assert.deepEqual(cleanupSlotCheckout({ dir, repo: 'repo', sha: 'sha1', slotKey: 'abc' }), { removed: true });
  assert.equal(existsSync(slotA), false);
  assert.equal(readFileSync(join(seedRoot, 'keep.txt'), 'utf8'), 'seed-keep');
  assert.equal(readFileSync(join(seedRoot, 'pkg', 'index.js'), 'utf8'), 'module.exports = 1;');
  assert.deepEqual(cleanupSlotCheckout({ dir, repo: 'repo', sha: 'sha1', slotKey: 'abc' }), { removed: false });

  // 形态 B：node_modules 是普通目录，下一级子目录为指向种子的 junction。
  const slotB = join(dir, 'checkouts', 'repo', 'slot-def');
  mkdirSync(join(slotB, 'node_modules'), { recursive: true });
  symlinkSync(join(seedRoot, 'pkg'), join(slotB, 'node_modules', 'dep'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(cleanupSlotCheckout({ dir, repo: 'repo', sha: 'sha1', slotKey: 'def' }), { removed: true });
  assert.equal(existsSync(slotB), false);
  assert.equal(readFileSync(join(seedRoot, 'pkg', 'index.js'), 'utf8'), 'module.exports = 1;');

  // 逃逸与非 slot 路径全部拒绝，已有目录不受影响。
  const shaDir = join(dir, 'checkouts', 'repo', 'sha1');
  mkdirSync(shaDir, { recursive: true });
  assert.ok(existsSync(shaDir));
  for (const badSlot of ['../evil', '..\\evil', 'a/b', '', 'a b', undefined]) {
    assert.throws(() => cleanupSlotCheckout({ dir, repo: 'repo', sha: 'sha1', slotKey: badSlot }), /invalid slotKey/);
  }
  for (const badRepo of ['../repo', 'repo/sub', 'r..e']) {
    assert.throws(() => cleanupSlotCheckout({ dir, repo: badRepo, sha: 'sha1', slotKey: 'abc' }), /invalid/);
  }
  assert.throws(() => cleanupSlotCheckout({ dir, repo: 'repo', sha: 's/h', slotKey: 'abc' }), /invalid/);
  assert.ok(existsSync(shaDir));

  // prepare 的 slotKey 白名单校验：非法在 git 执行前抛 invalid slotKey；合法配合已 abort signal 立即中止不跑 git。
  const offer = makeOffer();
  const cfg = baseConfig(dir);
  await assert.rejects(prepare({ config: cfg, offer, slotKey: '../evil' }), /invalid slotKey/);
  await assert.rejects(prepare({ config: cfg, offer, slotKey: 'bad slot' }), /invalid slotKey/);
  await assert.rejects(prepare({ config: cfg, offer, slotKey: 'x'.repeat(65) }), /invalid slotKey/);
  await assert.rejects(prepare({ config: cfg, offer, slotKey: 123 }), /invalid slotKey/);
  await assert.rejects(
    prepare({ config: cfg, offer, slotKey: 'slot_01-AbC', signal: AbortSignal.abort() }),
    (err) => err?.name === 'AbortError' && !/invalid slotKey/.test(err.message),
  );
});

test('createUnitRunner runs sharedLease units concurrently with outputTail and evidence upload before done', async (t) => {
  const dir = makeTempDir(t);
  const evidenceDir = join(dir, 'evidence-sample');
  mkdirSync(join(evidenceDir, 'a'), { recursive: true });
  const evidenceFile = join(evidenceDir, 'a', 'error-context.md');
  writeFileSync(evidenceFile, 'evidence-body-123');

  let seq = 0;
  const events = [];
  const uploads = [];
  const prepared = [];
  const leaseOpts = [];
  const runnerLogs = [];
  let leaseRunCalls = 0;

  const fakeLeasePool = {
    run(fn, opts) {
      leaseRunCalls += 1;
      leaseOpts.push(opts);
      return fn({ XIAOWANG_HEAVY_LEASE: 'T1' });
    },
    async close() {},
  };

  const config = baseConfig(dir);
  const runner = createUnitRunner({
    config,
    baseUrl: 'http://127.0.0.1:9876/testhub',
    postApi: async (path, body) => {
      seq += 1;
      events.push({ kind: 'api', path, body, seq, time: Date.now() });
      return { ok: true };
    },
    leasePool: fakeLeasePool,
    log: (m) => runnerLogs.push(String(m)),
    deps: {
      prepare: async ({ slotKey }) => {
        prepared.push(slotKey);
        const cwd = join(dir, 'cwd', String(prepared.length));
        mkdirSync(cwd, { recursive: true });
        return cwd;
      },
      commandFor: () => ({
        exe: process.execPath,
        args: ['-e', 'setTimeout(()=>{ console.error("boom-marker"); console.log("token-probe"); process.exit(1); }, 150)'],
      }),
      fetch: async (url, opts) => {
        seq += 1;
        uploads.push({ url, headers: opts.headers, body: opts.body, method: opts.method, seq, time: Date.now() });
        return { ok: true };
      },
      collectFailureEvidence: () => [{ absPath: evidenceFile, name: 'a/error-context.md', size: 17 }],
    },
  });

  const offerA = makeOffer({ kind: 'game-e2e', file: 'shop.spec.ts', sharedLease: true, cpuHardCapPercent: 65, ledgerUnitId: 'a'.repeat(64) });
  const offerB = makeOffer({ kind: 'game-e2e', file: 'shop.spec.ts', sharedLease: true, cpuHardCapPercent: 65, ledgerUnitId: 'b'.repeat(64) });

  const pA = runner.runOffer(offerA);
  const pB = runner.runOffer(offerB);
  assert.equal(runner.jobs.size, 2, 'jobs map is populated synchronously before first await');
  await Promise.all([pA, pB]);
  assert.equal(runner.jobs.size, 0);
  assert.equal(leaseRunCalls, 2);
  assert.equal(leaseOpts[0].hardCapPercent, 65);

  const dones = events.filter((e) => e.path === '/v1/agent/done');
  assert.equal(dones.length, 2);
  const evidenceUploads = uploads.filter((u) => u.url.includes('/v1/agent/evidence?'));
  assert.equal(evidenceUploads.length, 2);
  for (const u of uploads.filter((x) => !x.url.includes('/v1/agent/evidence?'))) {
    assert.ok(u.url.endsWith('/v1/agent/error-log'), '非证据上传只能是自动错误日志上报端点');
  }
  for (const offer of [offerA, offerB]) {
    const done = dones.find((d) => d.body.ledgerUnitId === offer.ledgerUnitId);
    assert.ok(done, `done reported for ${offer.ledgerUnitId}`);
    assert.equal(done.body.result.code, 1);
    assert.ok(done.body.result.outputTail.includes('boom-marker'), 'outputTail keeps failure stderr');
    assert.ok(!done.body.result.outputTail.includes(offer.token), 'outputTail redacts secrets');
    const up = evidenceUploads.find((u) => u.url.includes(`unit=${encodeURIComponent(offer.ledgerUnitId)}`));
    assert.ok(up, `evidence uploaded for unit; logs=${runnerLogs.join(' | ')}`);
    assert.ok(up.url.includes(`name=${encodeURIComponent('a/error-context.md')}`));
    assert.ok(up.url.startsWith('http://127.0.0.1:9876/testhub/v1/agent/evidence?'));
    assert.equal(up.headers.authorization, `Bearer ${config.token}`);
    assert.equal(up.headers['content-type'], 'application/octet-stream');
    assert.equal(up.method, 'POST');
    assert.equal(up.body.length, 17);
    assert.ok(up.seq < done.seq, 'evidence upload completes before done for the same unit');
  }
  assert.deepEqual([...prepared].sort(), [offerA.ledgerUnitId.slice(0, 16), offerB.ledgerUnitId.slice(0, 16)].sort());

  // 两个 started 均早于两个 done，证明 150ms 子进程真实并发重叠。
  const startedSeqs = events.filter((e) => e.path === '/v1/agent/started').map((e) => e.seq);
  assert.equal(startedSeqs.length, 2);
  assert.ok(Math.max(...startedSeqs) < Math.min(...dones.map((d) => d.seq)), 'units overlapped in time');

  // 单实例（未传 sharedLease）：不调 leasePool.run，slotKey 为 undefined。
  const beforeLeaseCalls = leaseRunCalls;
  const offerSingle = makeOffer();
  await runner.runOffer(offerSingle);
  assert.equal(leaseRunCalls, beforeLeaseCalls, 'single-instance offer does not touch shared leasePool');
  assert.equal(prepared[prepared.length - 1], undefined, 'single-instance prepare receives slotKey undefined');
});

test('createUnitRunner reports infra done when leasePool.run rejects and collects real game-e2e evidence by default', async (t) => {
  const dir = makeTempDir(t);
  const config = baseConfig(dir);

  // 1) leasePool.run 抛错仍上报 failureKind='infra' 的 done，不挂起。
  const events = [];
  const runnerFailLease = createUnitRunner({
    config,
    baseUrl: 'http://127.0.0.1:9876/testhub',
    postApi: async (path, body) => { events.push({ path, body }); return { ok: true }; },
    leasePool: { run: async () => { throw new Error('lease denied by host'); }, close: async () => {} },
    deps: {
      prepare: async () => { throw new Error('prepare should not run when lease fails'); },
    },
  });
  const offerLeaseFail = makeOffer({ sharedLease: true, cpuHardCapPercent: 50 });
  await runnerFailLease.runOffer(offerLeaseFail);
  assert.equal(runnerFailLease.jobs.size, 0);
  const infraDone = events.find((e) => e.path === '/v1/agent/done');
  assert.ok(infraDone, 'done still reported when leasePool.run rejects');
  assert.equal(infraDone.body.result.failureKind, 'infra');
  assert.match(infraDone.body.result.error, /shared lease failed: lease denied by host/);

  // 2) game-e2e 非视觉：默认 batchEnvOverrides 隔离 runDir，子进程写出的证据被 collectFailureEvidence 收到并上传。
  // 注：evidence.mjs 的 collectFailureEvidence 当前有 readdirSync 缺 withFileTypes 的 bug（归主会话修复），这里注入收集器验证 agent 接线与容错。
  const uploads = [];
  const dones = [];
  const e2eLogs = [];
  const collectedDirs = [];
  const childCode = [
    "const fs=require('node:fs'),p=require('node:path');",
    "const dir=process.env.E2E_ARTIFACTS_DIR;",
    "fs.mkdirSync(dir,{recursive:true});",
    "fs.writeFileSync(p.join(dir,'error-context.md'),'# Error Context\\nboom details');",
    "console.error('line1 secret=" + config.token + "');",
    "console.error('line2');",
    "process.exit(1);",
  ].join('');
  const runnerE2E = createUnitRunner({
    config,
    baseUrl: 'http://127.0.0.1:9876/testhub',
    postApi: async (path, body) => { if (path === '/v1/agent/done') dones.push(body); return { ok: true }; },
    leasePool: makeNoopLeasePool(),
    log: (m) => e2eLogs.push(String(m)),
    deps: {
      prepare: async () => { const cwd = join(dir, 'e2e-cwd'); mkdirSync(cwd, { recursive: true }); return cwd; },
      commandFor: () => ({ exe: process.execPath, args: ['-e', childCode] }),
      collectFailureEvidence: (runDir) => {
        collectedDirs.push(runDir);
        const file = join(runDir, 'playwright-artifacts', 'error-context.md');
        assert.ok(existsSync(file), 'child wrote error-context.md into batchEnvOverrides runDir');
        return [{ absPath: file, name: 'playwright-artifacts/error-context.md', size: 27 }];
      },
      fetch: async (url, opts) => { uploads.push({ url, opts }); return { ok: true }; },
    },
  });
  const offerE2E = makeOffer({ kind: 'game-e2e', file: 'game-client/tests/e2e/shop/shop.spec.ts', sharedLease: true });
  await runnerE2E.runOffer(offerE2E);
  assert.equal(dones.length, 1);
  assert.equal(dones[0].result.code, 1);
  assert.ok(dones[0].result.outputTail.includes('line1'), 'outputTail has line1');
  assert.ok(dones[0].result.outputTail.includes('\nline2'), 'outputTail preserves newlines');
  assert.ok(!dones[0].result.outputTail.includes(config.token), 'token redacted in outputTail');
  assert.equal(collectedDirs.length, 1);
  assert.ok(collectedDirs[0].startsWith(resolve(config.dir, 'evidence')));
  const evidenceUps = uploads.filter((u) => u.url.includes('/v1/agent/evidence?'));
  assert.equal(evidenceUps.length, 1);
  assert.ok(evidenceUps[0].url.includes(`name=${encodeURIComponent('playwright-artifacts/error-context.md')}`));
  assert.ok(evidenceUps[0].opts.body.toString('utf8').includes('boom details'));
  for (const u of uploads.filter((x) => !x.url.includes('/v1/agent/evidence?'))) {
    assert.ok(u.url.endsWith('/v1/agent/error-log'), '非证据上传只能是自动错误日志上报端点');
  }

  // 3) 即使 collectFailureEvidence 自身抛错（如 evidence.mjs 当前 bug），也绝不影响 done 上报。
  const resilientDones = [];
  const runnerResilient = createUnitRunner({
    config,
    baseUrl: 'http://127.0.0.1:9876/testhub',
    postApi: async (path, body) => { if (path === '/v1/agent/done') resilientDones.push(body); return { ok: true }; },
    leasePool: makeNoopLeasePool(),
    deps: {
      prepare: async () => { const cwd = join(dir, 'e2e-cwd2'); mkdirSync(cwd, { recursive: true }); return cwd; },
      commandFor: () => ({ exe: process.execPath, args: ['-e', childCode] }),
      collectFailureEvidence: () => { throw new Error('collector exploded'); },
      fetch: async () => { throw new Error('fetch should not run when collect fails'); },
    },
  });
  await runnerResilient.runOffer(makeOffer({ kind: 'game-e2e', file: 'shop.spec.ts', sharedLease: true }));
  assert.equal(resilientDones.length, 1);
  assert.equal(resilientDones[0].result.code, 1);
});

test('runAgent handles offers array concurrently, reports display health fields and exits cleanly on deps.signal', async (t) => {
  const dir = makeTempDir(t);
  const config = baseConfig(dir, { labels: ['multi-instance'] });
  const external = new AbortController();
  const calls = [];
  let pullCount = 0;
  let doneCount = 0;
  let poolRunCalls = 0;
  let poolClosed = false;
  let fetchCalls = 0;

  const rawO1 = makeOffer({ ledgerUnitId: '1'.repeat(64), file: 'one.test.mjs', sharedLease: true, cpuHardCapPercent: 60 });
  const rawO2 = makeOffer({ ledgerUnitId: '2'.repeat(64), file: 'two.test.mjs', sharedLease: true, cpuHardCapPercent: 60 });

  const fakeRpc = {
    async call(op, body) {
      calls.push({ op, body, time: Date.now() });
      if (op === 'pull') {
        pullCount += 1;
        if (pullCount === 1) return { ok: true, offers: [rawO1, rawO2] };
        return { ok: true, offer: null };
      }
      if (op === 'done') {
        doneCount += 1;
        if (doneCount === 2) setTimeout(() => external.abort(), 20);
      }
      return { ok: true };
    },
    close() { fakeRpc.closed = true; },
  };

  const pool = {
    run(fn) { poolRunCalls += 1; return fn({ XIAOWANG_HEAVY_LEASE: 'POOL-T' }); },
    async close() { poolClosed = true; },
  };

  const listenersBefore = {
    SIGINT: process.listenerCount('SIGINT'),
    SIGTERM: process.listenerCount('SIGTERM'),
    uncaughtException: process.listenerCount('uncaughtException'),
    unhandledRejection: process.listenerCount('unhandledRejection'),
    exit: process.listenerCount('exit'),
  };

  const start = Date.now();
  await runAgent(config, false, {
    rpc: fakeRpc,
    signal: external.signal,
    leasePool: pool,
    prepare: async ({ offer, slotKey }) => {
      assert.equal(slotKey, offer.ledgerUnitId.slice(0, 16));
      const cwd = join(dir, 'slot-cwd-' + slotKey);
      mkdirSync(cwd, { recursive: true });
      return cwd;
    },
    commandFor: () => ({ exe: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(0), 250)'] }),
    fetch: async () => { fetchCalls += 1; return { ok: true }; },
  });
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 5000, `runAgent stopped promptly (${elapsed}ms)`);

  assert.equal(fakeRpc.closed, true);
  assert.equal(poolClosed, true);
  assert.equal(poolRunCalls, 2);
  assert.equal(fetchCalls, 0, 'successful runs do not upload failure evidence');

  const started = calls.filter((c) => c.op === 'started');
  const dones = calls.filter((c) => c.op === 'done');
  assert.equal(dones.length, 2);
  assert.deepEqual(dones.map((d) => d.body.result.code), [0, 0]);
  assert.equal(started.length, 2);
  const maxStarted = Math.max(...started.map((c) => c.time));
  const minDone = Math.min(...dones.map((c) => c.time));
  assert.ok(maxStarted <= minDone, 'both units started before either finished (concurrent execution)');

  const healthCalls = calls.filter((c) => c.op === 'health');
  assert.ok(healthCalls.length >= 1, 'health was reported');
  const hb = healthCalls[0].body;
  assert.ok(Number.isFinite(hb.freeMemMb) && hb.freeMemMb >= 0, 'health has freeMemMb');
  assert.ok(Number.isFinite(hb.totalMemMb) && hb.totalMemMb > 0, 'health has totalMemMb');
  assert.ok(Number.isFinite(hb.diskFreeBytes) && hb.diskFreeBytes >= 0, 'health has diskFreeBytes');
  assert.ok(Number.isFinite(hb.diskTotalBytes) && hb.diskTotalBytes > 0, 'health has diskTotalBytes');
  if (process.platform === 'win32') assert.match(hb.diskDrive, /^[A-Za-z]:$/);
  else assert.equal(hb.diskDrive, '/', 'POSIX disk root reported as /');
  assert.deepEqual(hb.labels, ['multi-instance']);
  assert.equal(typeof hb.busy, 'boolean');

  assert.deepEqual({
    SIGINT: process.listenerCount('SIGINT'),
    SIGTERM: process.listenerCount('SIGTERM'),
    uncaughtException: process.listenerCount('uncaughtException'),
    unhandledRejection: process.listenerCount('unhandledRejection'),
    exit: process.listenerCount('exit'),
  }, listenersBefore, 'runAgent removes all process listeners after shutdown');
});

test('package.py import regex follows new agent modules without extra explicit includes', () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const testhubRoot = resolve(testDir, '..');
  const repoRoot = resolve(testhubRoot, '..');
  const pattern = /(?:from\s+|import\s*\(\s*|new URL\(\s*)['"](\.{1,2}\/[^'"]+\.(?:mjs|json|ps1))['"]/g;

  const included = new Set();
  const include = (absPath) => {
    const p = resolve(absPath);
    if (included.has(p)) return;
    included.add(p);
    if (!p.endsWith('.mjs')) return;
    const text = readFileSync(p, 'utf8');
    for (const m of text.matchAll(pattern)) include(resolve(dirname(p), m[1]));
  };
  include(join(testhubRoot, 'testagent', 'agent.mjs'));
  include(join(repoRoot, 'tools', 'agent', 'resources.mjs'));

  for (const expected of [
    join(testhubRoot, 'testagent', 'agent.mjs'),
    join(testhubRoot, 'testagent', 'lease.mjs'),
    join(testhubRoot, 'testagent', 'progress.mjs'),
    join(testhubRoot, 'checkout.mjs'),
    join(testhubRoot, 'evidence.mjs'),
    join(testhubRoot, 'socket.mjs'),
    join(repoRoot, 'tools', 'agent', 'resources.mjs'),
  ]) {
    assert.ok(included.has(resolve(expected)), `package.py regex reaches ${expected}`);
  }
});
