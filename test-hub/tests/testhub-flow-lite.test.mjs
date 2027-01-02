// TestHub / TestAgent 流程精简优化回归测试（①②③）：
// ① prefer: 'physical' 物理池可用时全部进物理池（GA 分单为 0），物理池全离线才回退 GA；
// ② branch-sync 同 ref 串行互斥 + 真实 git ref lock 有界重试（并发 fetch 不再报 cannot lock ref）；
// ③ renew/done 不排在 healthGate 后（抖动时不被拖死导致 60s grant 过期）+ renew 瞬时失败后快速重试。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { allocateExecutionTargets } from '../dispatch-policy.mjs';
import { createBranchSync, enqueueKeyedSerial } from '../branch-sync.mjs';
import { gitBinary } from '../toolchain.mjs';
import { createUnitRunner, runAgent } from '../testagent/agent.mjs';

function makeTmp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });
  return dir;
}

function gitOk(cwd, args) {
  const r = spawnSync(gitBinary(), args, { cwd, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

test('① prefer physical 在物理池可用时不分 GA；物理池全离线且 GA 可用才回退 GA；prefer ga 保持权重倾向', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    branch: 'main', sha: 'a'.repeat(40), file: `game-client/tests/unit/a${i}.test.ts`, kind: 'game-unit', seconds: 15,
    files: [`game-client/tests/unit/a${i}.test.ts`],
  }));
  // 物理可用：prefer physical → 全部物理
  const physOn = allocateExecutionTargets({ items, profile: 'xiaowang', prefer: 'physical', gaWeight: 100, physicalWeight: 5, gaAvailable: true });
  assert.equal(physOn.ga.length, 0);
  assert.equal(physOn.physical.length, items.length);

  // 物理全离线：prefer physical 回退 GA（不卡死）
  const physOff = allocateExecutionTargets({ items, profile: 'xiaowang', prefer: 'physical', gaWeight: 100, physicalWeight: 0, gaAvailable: true });
  assert.equal(physOff.physical.length, 0);
  assert.equal(physOff.ga.length, items.length);

  // 物理全离线且 GA 不可用：仍全留物理池排队，绝不丢弃任务
  const bothOff = allocateExecutionTargets({ items, profile: 'xiaowang', prefer: 'physical', gaWeight: 100, physicalWeight: 0, gaAvailable: false });
  assert.equal(bothOff.physical.length, items.length);
  assert.equal(bothOff.ga.length, 0);

  // 无 prefer：仍按权重分配
  const neutral = allocateExecutionTargets({ items, profile: 'xiaowang', gaWeight: 100, physicalWeight: 20, gaAvailable: true });
  assert.ok(neutral.ga.length > 0 && neutral.physical.length > 0);
});

test('② enqueueKeyedSerial 同 key 严格串行、失败不污染后续任务、不同 key 可并发', async () => {
  const store = new Map();
  const order = [];
  let active = 0;
  let maxActive = 0;
  const makeTask = (label, ms, fail = false) => async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push(`start:${label}`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`end:${label}`);
    active -= 1;
    if (fail) throw new Error(`boom-${label}`);
    return label;
  };
  const results = await Promise.allSettled([
    enqueueKeyedSerial('k1', makeTask('a', 40, true), store),
    enqueueKeyedSerial('k1', makeTask('b', 10), store),
    enqueueKeyedSerial('k2', makeTask('c', 20), store),
  ]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].value, 'b');
  assert.equal(results[2].value, 'c');
  // k1 的 b 必须在 a 完全结束后才开始（同 key 不重叠）；k2 与 k1 有重叠（不同 key 并发）
  assert.ok(order.indexOf('start:b') > order.indexOf('end:a'), `order=${JSON.stringify(order)}`);
  assert.ok(maxActive >= 2, 'different keys ran concurrently');
  assert.equal(store.size, 0, 'completed lock entries cleaned up');
});

test('② 真实 git：并发 ensureBranches 拉同一批分支不撞 cannot lock ref，且残留 ref .lock 自动重试成功', { timeout: 60_000 }, async (t) => {
  const base = makeTmp(t, 'branch-sync-lock-');
  const remote = join(base, 'remote.git');
  const seed = join(base, 'seed');
  mkdirSync(seed, { recursive: true });
  gitOk(base, ['init', '--bare', '-b', 'main', remote]);
  gitOk(seed, ['init', '-b', 'main']);
  gitOk(seed, ['config', 'user.email', 't@example.com']);
  gitOk(seed, ['config', 'user.name', 'Test']);
  writeFileSync(join(seed, 'a.txt'), 'one\n');
  gitOk(seed, ['add', 'a.txt']);
  gitOk(seed, ['commit', '-m', 'init']);
  gitOk(seed, ['branch', 'feat/x']);
  gitOk(seed, ['remote', 'add', 'origin', remote]);
  gitOk(seed, ['push', 'origin', 'main', 'feat/x']);

  const sleeps = [];
  const bs = createBranchSync({
    repoPathFor: (repo) => (repo === 'xiaowang' ? seed : null),
    remoteUrlFor: () => remote,
    token: '',
    askpassDir: join(base, 'askpass'),
    maxConcurrency: 4,
    sleepImpl: async (ms) => { sleeps.push(ms); },
  });

  // 6 路并发同时拉相同两个分支
  const batches = await Promise.all(Array.from({ length: 6 }, () => bs.ensureBranches('xiaowang', ['feat/x', 'main'])));
  for (const m of batches) {
    assert.equal(m.get('main'), gitOk(seed, ['rev-parse', 'main']));
    assert.equal(m.get('feat/x'), gitOk(seed, ['rev-parse', 'feat/x']));
  }

  // 人为放置远端外进程残留的 ref lock 文件：第 1 次 fetch 必失败，sleepImpl 里清掉锁后第 2 次重试应成功
  const lockBranch = 'feat/locked';
  gitOk(seed, ['branch', lockBranch]);
  gitOk(seed, ['push', 'origin', lockBranch]);
  const dstRef = 'refs/xw-testhub/fetched/xiaowang/feat/locked';
  const lockPath = join(seed, '.git', ...`${dstRef}.lock`.split('/'));
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, 'stale lock from crashed git\n');

  const retrySleeps = [];
  const bsRetry = createBranchSync({
    repoPathFor: () => seed,
    remoteUrlFor: () => remote,
    token: '',
    askpassDir: join(base, 'askpass'),
    sleepImpl: async (ms) => {
      retrySleeps.push(ms);
      if (existsSync(lockPath)) unlinkSync(lockPath);
    },
  });
  const m = await bsRetry.ensureBranches('xiaowang', ['feat/locked']);
  assert.equal(m.get('feat/locked'), gitOk(seed, ['rev-parse', 'feat/locked']));
  assert.equal(retrySleeps.length, 1, `expected exactly 1 retry sleep, got ${JSON.stringify(retrySleeps)}`);
});

test('③ createUnitRunner：renew 瞬时失败后按短重试间隔恢复，不被正常 renew 间隔拖慢', { timeout: 30_000 }, async (t) => {
  const dir = makeTmp(t, 'unit-runner-renew-');
  const checkoutDir = join(dir, 'co');
  mkdirSync(checkoutDir, { recursive: true });
  const offer = {
    ledgerUnitId: 'c'.repeat(64), epoch: 1, attempt: 1, token: 'tok-renew-test',
    repo: 'demo', branch: 'main', sha: 'a'.repeat(40), profile: 'node',
    file: 'x.test.mjs', files: ['x.test.mjs'], kind: 'node', delivery: 'auto',
  };
  const renewTimes = [];
  const dones = [];
  const runner = createUnitRunner({
    config: { url: 'http://127.0.0.1:1/testhub', token: 'agent-tok', machineId: 'm-renew', dir, repos: { demo: { path: dir, profile: 'node' } } },
    baseUrl: 'http://127.0.0.1:1/testhub',
    postApi: async (path, body) => {
      if (path === '/v1/agent/renew') {
        renewTimes.push(Date.now());
        if (renewTimes.length <= 3) throw Object.assign(new Error('socket hang up'), { transient: true });
        return { ok: true };
      }
      if (path === '/v1/agent/done') { dones.push(body); return { ok: true }; }
      return { ok: true };
    },
    leasePool: { run: (fn) => fn({}), close: async () => {} },
    deps: {
      sessionId: 's-renew-test',
      prepare: async () => checkoutDir,
      commandFor: () => ({ exe: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(0), 900)'] }),
      collectFailureEvidence: async () => [],
      fetch: async () => ({ ok: true }),
      renewIntervalMs: 300,
      renewRetryMs: 15,
    },
    log: () => {},
  });
  t.after(async () => { await runner.stopAll(); });

  await runner.runOffer(offer);
  assert.equal(dones.length, 1, 'unit finished with done reported');
  assert.ok(renewTimes.length >= 4, `expected >=4 renew attempts (3 fail + success), got ${renewTimes.length}`);
  const spanMs = renewTimes[3] - renewTimes[0];
  assert.ok(spanMs < 450, `fast retry span should be << 3*300ms normal interval, got ${spanMs}ms`);
});

test('③ runAgent：renew 失败触发 linkEpoch 递增后，后续 renew/done 不触发也不等待 healthGate 补发', { timeout: 30_000 }, async (t) => {
  const base = makeTmp(t, 'agent-healthgate-');
  const checkoutDir = join(base, 'co');
  mkdirSync(checkoutDir, { recursive: true });
  const offer = {
    ledgerUnitId: randomHex32(), epoch: 0, attempt: 1, token: 'offer-tok-hg',
    repo: 'demo', branch: 'main', sha: 'a'.repeat(40), profile: 'node',
    file: 'e2e/probe.test.mjs', files: ['e2e/probe.test.mjs'], kind: 'node', delivery: 'auto',
  };
  function randomHex32() {
    return Array.from({ length: 64 }, (_, i) => ((i * 7 + 13) % 16).toString(16)).join('');
  }

  let healthCalls = 0;
  let renewCalls = 0;
  let doneSeen = false;
  let gateHealthTriggered = false;
  let gateHealthFinished = false;
  let releaseGateHealth;
  const gateHealthPromise = new Promise((resolve) => { releaseGateHealth = resolve; });

  const external = new AbortController();
  t.after(() => { external.abort(); releaseGateHealth(); });
  let pullCount = 0;
  function pullOnce() { pullCount += 1; return pullCount === 1; }

  await runAgent({
    url: 'http://127.0.0.1:1/testhub', token: 'agent-tok', machineId: 'pc-hg', dir: base,
    repos: { demo: { path: base, profile: 'node' } },
  }, false, {
    signal: external.signal,
    detectGpu: async () => null,
    detectCamera: async () => null,
    autoProvisionToolchain: false,
    selfUpdate: { enabled: false },
    renewIntervalMs: 40,
    renewRetryMs: 20,
    sweepTestDataRoots: async () => ({ removedCount: 0, errors: 0, at: new Date().toISOString() }),
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    leasePool: { run: (fn) => fn({}), close: async () => {} },
    prepare: async () => checkoutDir,
    commandFor: () => ({ exe: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(0), 700)'] }),
    rpc: {
      call: async (op, body) => {
        if (op === 'health') {
          healthCalls += 1;
          if (healthCalls === 1) return { ok: true, agentRelease: null };
          // 第 2 次及以后的 health（即 healthGate 补发）挂起不返回：若 renew/done 走 healthGate，它们会被永远卡住
          gateHealthTriggered = true;
          await gateHealthPromise;
          gateHealthFinished = true;
          return { ok: true };
        }
        if (op === 'pull') return { ok: true, offer: pullOnce() ? offer : null };
        if (op === 'renew') {
          renewCalls += 1;
          // 第一次 renew 用 NETWORK 错误失败：linkEpoch 自增且 confirmedHealthEpoch 不再等于 linkEpoch
          if (renewCalls === 1) throw Object.assign(new Error('simulated network drop'), { code: 'NETWORK' });
          return { ok: true };
        }
        if (op === 'done') {
          doneSeen = true;
          setTimeout(() => external.abort(), 10);
          return { ok: true };
        }
        return { ok: true };
      },
      close() {},
    },
  });
  assert.equal(doneSeen, true, 'done reached Hub RPC');
  assert.ok(renewCalls >= 2, `expected subsequent renew to succeed while healthGate health is hanging, renewCalls=${renewCalls}`);
  assert.equal(gateHealthTriggered, false, `healthGate must not be triggered by renew/done (healthCalls=${healthCalls}, renewCalls=${renewCalls}, doneSeen=${doneSeen})`);
  assert.equal(gateHealthFinished, false, 'gate health was never released before done');
  releaseGateHealth();
});

test('③ runAgent 首轮先发 health 并等其完成后再发 pull，health 超时预算覆盖公网冷启动建连', async (t) => {
  const dir = makeTmp(t, 'agent-first-health-');
  const external = new AbortController();
  t.after(() => external.abort());
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const ops = [];
  const healthTimeouts = [];
  let healthFinishedAt = 0;
  let firstPullAt = 0;
  let pullCount = 0;

  await runAgent({
    url: 'http://127.0.0.1:1/testhub', token: 'tok', machineId: 'pc-first-h', dir,
    repos: { demo: { path: dir, profile: 'node' } },
  }, false, {
    signal: external.signal,
    detectGpu: async () => { await delay(30); return null; },
    detectCamera: async () => { await delay(20); return null; },
    autoProvisionToolchain: false,
    selfUpdate: { enabled: false },
    leasePool: { run: (fn) => fn({}), close: async () => {} },
    sweepTestDataRoots: async () => ({ removedCount: 0, errors: 0, at: new Date().toISOString() }),
    rpc: {
      call(op, body, opts) {
        ops.push(op);
        if (op === 'health') {
          healthTimeouts.push(opts?.timeoutMs);
          return delay(40).then(() => { healthFinishedAt = Date.now(); return { ok: true }; });
        }
        if (op === 'pull') {
          if (!firstPullAt) firstPullAt = Date.now();
          pullCount += 1;
          if (pullCount >= 2) setTimeout(() => external.abort(), 10);
          return Promise.resolve({ ok: true, offer: null });
        }
        return Promise.resolve({ ok: true });
      },
      close() {},
    },
  });

  assert.equal(ops[0], 'health', `首个发出的 RPC 必须是 health（避免 pull 在会话未就绪时抢跑）：${JSON.stringify(ops)}`);
  assert.ok(firstPullAt >= healthFinishedAt && healthFinishedAt > 0, `首次 pull 必须在首次 health 完成后才发出：healthDone=${healthFinishedAt} firstPull=${firstPullAt}`);
  assert.ok(healthTimeouts[0] >= 5000, `health 超时预算须覆盖公网冷启动建连（>=5s），实际=${healthTimeouts[0]}`);
});

test('③ scheduleWindowMs 软分派窗口不被首轮慢 health 吞掉：窗口内至少拉一单、到期准时停拉干净退出', async (t) => {
  const dir = makeTmp(t, 'agent-soft-window-');
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let pullCount = 0;
  const t0 = Date.now();
  await runAgent({
    url: 'http://127.0.0.1:9876', token: 'tok', machineId: 'm-soft-win', dir, repos: {},
  }, false, {
    scheduleWindowMs: 150,
    detectGpu: async () => { await delay(400); return null; },
    detectCamera: async () => { await delay(400); return null; },
    autoProvisionToolchain: false,
    selfUpdate: { enabled: false },
    sweepTestDataRoots: async () => ({ removedCount: 0, errors: 0, at: new Date().toISOString() }),
    leasePool: { run: (fn) => fn({}), close: async () => {} },
    rpc: {
      async call(op) {
        if (op === 'health') { await delay(300); return { ok: true }; }
        if (op === 'pull') { pullCount += 1; return { ok: true, offers: [] }; }
        return { ok: true };
      },
      close() {},
    },
  });
  const elapsed = Date.now() - t0;
  const afterExpiry = pullCount;
  assert.ok(afterExpiry >= 1, `窗口内至少拉过一次（实际 pullCount=${afterExpiry}）`);
  assert.ok(elapsed < 4000, `应在软窗口到期后几秒内干净退出（实际 ${elapsed}ms）`);
  await delay(250);
  assert.equal(pullCount, afterExpiry, '退出后不再有任何 pull 调用');
});
