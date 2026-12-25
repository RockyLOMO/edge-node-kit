import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { scratch } from '../../agent/tests/support/scratch.mjs';
import { queueStatus, runManaged, verifyManagedLeaseSync, withHeavyLease } from '../../agent/resources.mjs';
import { ownerStatus, readJson, writeJson } from '../../agent/state.mjs';
import requireTestQueue from '../require-queue.mjs';

const isWindows = process.platform === 'win32';
const jobScript = fileURLToPath(new URL('../../agent/job-win.ps1', import.meta.url));
const commandEntry = fileURLToPath(new URL('../command.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const powershellExe = process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  : 'powershell.exe';

const isStaleLease = (error) => error?.code === 'STALE_LEASE';

function quoteWindowsArg(arg) {
  return '"' + String(arg).replace(/(\\*)("|$)/g, (_, slashes, quote) =>
    slashes.repeat(2) + (quote ? '\\"' : '')) + '"';
}

async function eventually(check, { timeoutMs = 20_000, intervalMs = 50 } = {}) {
  const start = Date.now();
  let lastError = null;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() - start >= timeoutMs) {
      throw new Error(`Timed out waiting for fixture condition${lastError ? ': ' + lastError.message : ''}`);
    }
    await wait(intervalMs);
  }
}

function liveStatus(pid) {
  return ownerStatus({ pid, host: hostname() }, { fresh: true });
}

/** Per-test temporary runtime + automatic child/temp cleanup + environment restoration. */
async function isolatedRuntime(t) {
  const keys = ['XIAOWANG_AGENT_RUNTIME', 'XIAOWANG_HEAVY_LEASE', 'XIAOWANG_CPU_GROUP'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const { root, children } = await scratch(t, { base: join(tmpdir(), 'ai', '20261224', 'resource-guard') });
  const runtime = join(root, 'machine');
  await mkdir(runtime, { recursive: true });
  process.env.XIAOWANG_AGENT_RUNTIME = runtime;
  delete process.env.XIAOWANG_HEAVY_LEASE;
  delete process.env.XIAOWANG_CPU_GROUP;
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  return { root, runtime, children };
}

function spawnTracked(children, executable, args, options) {
  const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...options });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => { stdout += chunk.toString('utf8'); });
  child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const done = new Promise(resolve => {
    child.once('error', error => resolve({ code: null, signal: null, error }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const finish = async (timeoutMs = 40_000) => {
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      timer.unref?.();
    });
    const result = await Promise.race([done, timeout]);
    clearTimeout(timer);
    if (result === 'timeout') {
      if (isWindows && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else child.kill('SIGKILL');
      await Promise.race([done, wait(5000)]);
      throw new Error(`Fixture process timed out (pid ${child.pid}): ${stderr.slice(-500)}`);
    }
    return { ...result, stdout, stderr };
  };
  return { child, done: finish, get stderr() { return stderr; } };
}

test('A-02 real lease verification, forged tokens, stale leases and missing leases are all rejected', async (t) => {
  const { root, runtime } = await isolatedRuntime(t);
  const leaseFile = join(runtime, 'scheduler.json');

  // 1. Without any lease: require-queue and runManaged both refuse before spawning anything.
  assert.throws(() => requireTestQueue(), /Test CPU queue required/);
  const markerPath = join(root, 'unmanaged-marker.txt');
  const markerScript = join(root, 'write-marker.cjs');
  await writeFile(markerScript, "require('node:fs').writeFileSync(process.argv[1], String(process.pid));\n");
  await assert.rejects(
    runManaged(process.execPath, [markerScript, markerPath], { env: { ...process.env } }),
    /Acquire the heavy resource before starting a managed command/,
  );
  assert.equal(existsSync(markerPath), false, 'no child process may start without a lease');
  await assert.rejects(
    runManaged(process.execPath, [markerScript, markerPath], { env: { ...process.env, XIAOWANG_HEAVY_LEASE: 'forged-env-token' } }),
    (error) => isStaleLease(error),
  );
  assert.equal(existsSync(markerPath), false, 'forged env token must not start a child');

  // 2. Fake inherited heavy lease in process.env: withHeavyLease rejects with STALE_LEASE.
  process.env.XIAOWANG_HEAVY_LEASE = 'forged-inherited-token';
  let callbackRan = false;
  try {
    await assert.rejects(
      withHeavyLease(() => { callbackRan = true; }),
      (error) => isStaleLease(error),
    );
    assert.throws(() => requireTestQueue(), (error) => isStaleLease(error) && /Test CPU queue lease invalid \(STALE_LEASE\)/.test(error.message));
  } finally {
    delete process.env.XIAOWANG_HEAVY_LEASE;
  }
  assert.equal(callbackRan, false);

  // 3. Another worktree / another scheduler runtime with a live pid and stale heartbeat is refused.
  const otherRuntime = join(root, 'other-worktree-machine');
  const staleHeartbeatLease = {
    schemaVersion: 1,
    queue: [],
    lease: {
      pid: process.pid, host: hostname(), processStartedAt: Math.round(performance.timeOrigin),
      token: 'other-worktree-token', taskId: 'other', heartbeatAt: Date.now() - 120_000, acquiredAt: Date.now() - 120_000, jobs: {},
    },
  };
  await writeJson(join(otherRuntime, 'scheduler.json'), staleHeartbeatLease);
  assert.throws(
    () => verifyManagedLeaseSync('other-worktree-token', { env: { ...process.env, XIAOWANG_AGENT_RUNTIME: otherRuntime } }),
    (error) => isStaleLease(error),
  );

  // Dead owner pid also rejected even when heartbeat timestamp looks fresh and the pid is reused.
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  await writeJson(join(otherRuntime, 'scheduler.json'), {
    schemaVersion: 1,
    queue: [],
    lease: {
      pid: deadPid, host: hostname(), processStartedAt: Date.now() - 3_600_000, token: 'dead-owner-token',
      heartbeatAt: Date.now(), acquiredAt: Date.now(), jobs: {},
    },
  });
  assert.throws(
    () => verifyManagedLeaseSync('dead-owner-token', { env: { ...process.env, XIAOWANG_AGENT_RUNTIME: otherRuntime } }),
    (error) => isStaleLease(error),
  );

  // 4. A real lease verifies cleanly, require-queue accepts only that real token, and forgery next to it fails.
  await withHeavyLease(async ({ token }) => {
    const verified = verifyManagedLeaseSync(token);
    assert.equal(verified.ok, true);
    assert.equal(verified.lease.token, undefined, 'verification result never echoes the raw token');

    const savedToken = process.env.XIAOWANG_HEAVY_LEASE;
    try {
      process.env.XIAOWANG_HEAVY_LEASE = token;
      assert.doesNotThrow(() => requireTestQueue());

      process.env.XIAOWANG_HEAVY_LEASE = token + '-forged';
      assert.throws(() => requireTestQueue(), (error) => isStaleLease(error) && /Test CPU queue lease invalid \(STALE_LEASE\)/.test(error.message));
    } finally {
      if (savedToken === undefined) delete process.env.XIAOWANG_HEAVY_LEASE;
      else process.env.XIAOWANG_HEAVY_LEASE = savedToken;
    }

    // Token from another lease/worktree is invalid in this runtime.
    assert.throws(() => verifyManagedLeaseSync('00000000-0000-4000-8000-000000000000'), (error) => isStaleLease(error));
  }, { taskId: 'a02-verify' });
  assert.equal((await queueStatus()).lease, null);
  assert.throws(() => verifyManagedLeaseSync('any-token'), (error) => isStaleLease(error));
  const stateAfter = readJsonSync(leaseFile);
  assert.ok(!stateAfter || stateAfter.lease === null, 'lease file holds no active lease');
});

function readJsonSync(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

test('command.mjs rejects externally injected CPU group or policy hash overrides with exit code 2 before queueing', async (t) => {
  const { runtime } = await isolatedRuntime(t);
  for (const [key, value] of [['XIAOWANG_CPU_GROUP', 'Local\\Xiaowang.Tests.injected'], ['XW_SCHEDULER_POLICY_HASH', 'deadbeef']]) {
    const env = { ...process.env, XIAOWANG_AGENT_RUNTIME: runtime, [key]: value };
    delete env.XIAOWANG_HEAVY_LEASE;
    const result = spawnSync(process.execPath, [commandEntry, 'tooling', 'tools/testing/tests/worker-policy.test.mjs'], {
      cwd: repoRoot, env, encoding: 'utf8', timeout: 30_000, windowsHide: true,
    });
    assert.equal(result.status, 2, `expected exit 2 for ${key}: ${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /Attempt to override scheduler-controlled settings/);
    assert.equal((await queueStatus()).lease, null, 'rejected override never acquires a heavy lease');
  }
});

test('A-02 child mode never resumes a command when the parent CPU group is missing or forged', { skip: !isWindows, timeout: 90_000 }, async (t) => {
  const { root, children } = await isolatedRuntime(t);
  const markerPath = join(root, 'must-never-exist.txt');
  const script = join(root, 'marker-entry.cjs');
  await writeFile(script, "require('node:fs').writeFileSync(process.argv[1], 'ran');\n");

  for (const explicitMode of [true, false]) {
    const tag = explicitMode ? 'explicit-child' : 'default-mode';
    const cancelFile = join(root, `${tag}.cancel`);
    const doneFile = join(root, `${tag}.done`);
    const fakeGroup = 'Local\\Xiaowang.Tests.forged-' + createHash('sha256').update(tag + String(Date.now())).digest('hex').slice(0, 24);
    const env = {
      ...process.env,
      XIAOWANG_CPU_GROUP: fakeGroup,
      XIAOWANG_JOB_COMMAND: [process.execPath, script, markerPath].map(quoteWindowsArg).join(' '),
      XIAOWANG_JOB_CANCEL: cancelFile,
      XIAOWANG_JOB_DONE: doneFile,
      XIAOWANG_JOB_SAMPLE_INTERVAL_MS: '1000',
    };
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', jobScript, ...(explicitMode ? ['-Mode', 'Child'] : [])];
    const run = spawnTracked(children, powershellExe, args, { env });
    const result = await run.done(40_000);
    assert.notEqual(result.code, 0, `missing parent group must exit non-zero (${tag}): ${result.stderr}`);
    assert.equal(existsSync(markerPath), false, `marker must not exist: suspended child never reached ResumeThread (${tag})`);
    assert.ok(existsSync(doneFile), `pre-launch rejection reports zero-process accounting (${tag}): ${result.stderr}`);
    const metrics = JSON.parse(readFileSync(doneFile, 'utf8'));
    assert.equal(metrics.totalProcesses, 0, 'zero child processes started');
    assert.equal(metrics.activeProcesses, 0, 'zero active child processes');
    assert.equal(metrics.source, 'windows-job-object');
  }
});

test('A-02 group controller with an invalid hard cap fails closed and never protects/launches a child', { skip: !isWindows, timeout: 90_000 }, async (t) => {
  const { root, children } = await isolatedRuntime(t);
  for (const [index, badCap] of ['0', '150', 'not-a-number'].entries()) {
    const groupName = 'Local\\Xiaowang.Tests.badcap-' + createHash('sha256').update(`${index}:${Date.now()}`).digest('hex').slice(0, 24);
    const stateFile = join(root, `bad-controller-${index}.json`);
    const stopFile = join(root, `bad-controller-${index}.stop`);
    const env = {
      ...process.env,
      XIAOWANG_CPU_GROUP: groupName,
      XIAOWANG_GROUP_STATE: stateFile,
      XIAOWANG_GROUP_STOP: stopFile,
      XIAOWANG_GROUP_PARENT_PID: String(process.pid),
      XIAOWANG_GROUP_PARENT_START: String(Math.round(performance.timeOrigin)),
      XIAOWANG_GROUP_HARD_CAP: badCap,
    };
    const run = spawnTracked(children, powershellExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', jobScript, '-Mode', 'GroupController'], { env });
    const result = await run.done(40_000);
    assert.notEqual(result.code, 0, `hard cap ${badCap} must fail non-zero`);
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(state.ready, false);
    assert.equal(state.protectedFailure, true);

    // That broken/absent group must also refuse to launch any child process.
    const markerPath = join(root, `bad-cap-marker-${index}.txt`);
    const script = join(root, `bad-cap-entry-${index}.cjs`);
    await writeFile(script, "require('node:fs').writeFileSync(process.argv[1], 'ran');\n");
    const doneFile = join(root, `bad-cap-child-${index}.done`);
    const childRun = spawnTracked(children, powershellExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', jobScript, '-Mode', 'Child'], {
      env: {
        ...process.env,
        XIAOWANG_CPU_GROUP: groupName,
        XIAOWANG_JOB_COMMAND: [process.execPath, script, markerPath].map(quoteWindowsArg).join(' '),
        XIAOWANG_JOB_CANCEL: join(root, `bad-cap-child-${index}.cancel`),
        XIAOWANG_JOB_DONE: doneFile,
      },
    });
    const childResult = await childRun.done(40_000);
    assert.notEqual(childResult.code, 0);
    assert.equal(existsSync(markerPath), false, `child started 0 processes for invalid hard cap ${badCap}`);
    if (existsSync(doneFile)) {
      assert.equal(JSON.parse(readFileSync(doneFile, 'utf8')).totalProcesses, 0);
    }
  }
});

test('A-02 two sibling processes share one parent group and one writer without resetting cap to 1%', { skip: !isWindows, timeout: 180_000 }, async (t) => {
  const { root } = await isolatedRuntime(t);
  const siblingScript = join(root, 'sibling.cjs');
  await writeFile(siblingScript, [
    "const fs = require('node:fs');",
    'const [marker, holdMs] = process.argv.slice(2);',
    'fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, timeOrigin: Math.round(performance.timeOrigin) }));',
    'setTimeout(() => process.exit(0), Number(holdMs));',
    '',
  ].join('\n'));
  const markerA = join(root, 'a.pid.json');
  const markerB = join(root, 'b.pid.json');

  let controllerPid = null;
  let controllerStartedAt = null;
  let stateFilePath = null;

  await withHeavyLease(async ({ env, token }) => {
    const p1Promise = runManaged(process.execPath, [siblingScript, markerA, '7000'], {
      env, unitId: 'sibling-a', attempt: 1, category: 'tooling',
    });
    const p1Safe = p1Promise.then(code => ({ code }), error => ({ error }));

    const aInfo = await eventually(() => existsSync(markerA) ? JSON.parse(readFileSync(markerA, 'utf8')) : null);
    const queueAfterA = await queueStatus();
    assert.equal(queueAfterA.lease.token, token);
    assert.ok(queueAfterA.lease.group?.name, 'lease records a parent group');
    const groupName = queueAfterA.lease.group.name;
    controllerPid = queueAfterA.lease.group.controllerPid;
    stateFilePath = queueAfterA.lease.group.stateFile;

    const beforeB = await eventually(async () => {
      const s = await readJson(stateFilePath).catch(() => null);
      return s?.ready === true ? s : null;
    });
    assert.ok(beforeB.cpuRatePercent > 0 && beforeB.cpuRatePercent <= 70, 'rate healthy before sibling B');

    // Start B while A is still running (A holds for 7s; A's startup + checks take <3s).
    const p2Promise = runManaged(process.execPath, [siblingScript, markerB, '1500'], {
      env, unitId: 'sibling-b', attempt: 1, category: 'tooling',
    });
    const p2Safe = p2Promise.then(code => ({ code }), error => ({ error }));

    // Immediate read right after B is submitted, plus continuous samples during B's attach window.
    const samples = [];
    const immediate = await readJson(stateFilePath).catch(() => null);
    if (immediate) samples.push(immediate);

    const deadline = Date.now() + 900;
    while (Date.now() < deadline) {
      const s = await readJson(stateFilePath).catch(() => null);
      if (s) samples.push(s);
      await wait(40);
    }

    const queueDuringB = await queueStatus();
    assert.equal(queueDuringB.lease.group.name, groupName, 'both siblings share the same parent group');
    assert.equal(queueDuringB.lease.group.controllerPid, controllerPid, 'exactly one group controller PID for both siblings');

    assert.ok(samples.length >= 3, 'observed controller state samples while B started');
    let maxSeq = beforeB.seq - 1;
    for (const s of samples) {
      assert.ok(s.cpuRatePercent <= 70, `group rate ${s.cpuRatePercent} must be <= 70%`);
      assert.ok(s.hardCapPercent <= 70, `hard cap ${s.hardCapPercent} must be <= 70%`);
      assert.ok(s.seq >= maxSeq, `sample seq ${s.seq} is monotonic under a single writer (prev ${maxSeq})`);
      maxSeq = s.seq;
      // Distinguish the old SetRate(100) reset (pins 1% on an idle machine) from legitimate external-load throttling.
      if (s.otherCpuPercent < 60) {
        assert.ok(s.cpuRatePercent > 1, `sibling B start reset parent group to ${s.cpuRatePercent}% instead of preserving the limit`);
      }
    }

    const bInfo = await eventually(() => existsSync(markerB) ? JSON.parse(readFileSync(markerB, 'utf8')) : null);
    assert.notEqual(aInfo.pid, bInfo.pid);
    assert.ok(existsSync(markerA) && liveStatus(aInfo.pid) === 'live-or-reused', 'sibling A was still alive when B started');

    const [resA, resB] = await Promise.all([p1Safe, p2Safe]);
    assert.deepEqual([resA.code, resB.code], [0, 0], JSON.stringify([resA.error?.message, resB.error?.message]));
    assert.equal(Object.keys((await queueStatus()).lease.jobs).length, 0, 'lease.jobs cleaned after both siblings exit');
  }, { taskId: 'a02-sibling-group' });

  // Lease released and controller stopped after the lease scope ends.
  assert.equal((await queueStatus()).lease, null);
  assert.ok(controllerPid);
  assert.equal(liveStatus(controllerPid), 'dead', 'group controller exited after lease release');
  assert.ok(stateFilePath && existsSync(stateFilePath));
  const finalState = readJsonSync(stateFilePath);
  assert.equal(finalState.exited, true);
  assert.equal(finalState.ready, false);
});

test('A-02 lease cleanup confirms child job ActiveProcesses=0, empty lease.jobs and zero live managed PIDs', { skip: !isWindows, timeout: 120_000 }, async (t) => {
  const { root } = await isolatedRuntime(t);
  const pidsFile = join(root, 'managed-pids.json');
  const script = join(root, 'tree.cjs');
  await writeFile(script, [
    "const cp = require('node:child_process');",
    "const fs = require('node:fs');",
    "const gc = cp.spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 2500)'], { stdio: 'ignore' });",
    'fs.writeFileSync(process.argv[2], JSON.stringify({ main: process.pid, grandchild: gc.pid }));',
    'setTimeout(() => process.exit(0), 1200);',
    '',
  ].join('\n'));

  let captured = null;
  await withHeavyLease(async ({ env, token }) => {
    let metrics = null;
    const code = await runManaged(process.execPath, [script, pidsFile], {
      env, unitId: 'cleanup-unit', attempt: 2, category: 'other', onMetrics: value => { metrics = value; },
    });
    assert.equal(code, 0);
    assert.ok(metrics, 'metrics reported');
    assert.equal(metrics.source, 'windows-job-object');
    assert.equal(metrics.activeProcesses, 0, 'child job ActiveProcesses == 0');
    assert.ok(metrics.totalProcesses >= 2, 'main process and grandchild were tracked in child job');
    assert.ok(metrics.coreSeconds > 0 && metrics.cpuUserMs + metrics.cpuKernelMs > 0);
    assert.ok(metrics.peakCommittedBytes > 0);
    assert.ok(metrics.cpuRatePercent > 0 && metrics.cpuRatePercent <= 70);
    assert.ok(Array.isArray(metrics.cpuSamples1s) && metrics.cpuSamples1s.every(value => Number.isFinite(value) && value >= 0 && value <= 100));
    assert.ok(Array.isArray(metrics.machineBusySamples1s) && metrics.machineBusySamples1s.every(value => Number.isFinite(value) && value >= 0 && value <= 100));
    assert.ok(metrics.startedAtMs > 0 && metrics.finishedAtMs >= metrics.startedAtMs);

    const queue = await queueStatus();
    assert.deepEqual(Object.keys(queue.lease.jobs), [], 'lease.jobs empty after runManaged resolves');
    captured = { token, controllerPid: queue.lease.group.controllerPid, controllerStartedAt: queue.lease.group.controllerStartedAt, stateFile: queue.lease.group.stateFile };
  }, { taskId: 'a02-cleanup' });

  // Lease released normally and group state confirms zero active processes before controller exit.
  assert.equal((await queueStatus()).lease, null, 'withHeavyLease released scheduler.json lease');
  assert.equal(existsSync(captured.stateFile), true);
  const finalState = readJsonSync(captured.stateFile);
  assert.equal(finalState.ready, false);
  assert.equal(finalState.exited, true);
  assert.equal(finalState.activeProcesses, 0);
  await eventually(() => liveStatus(captured.controllerPid) === 'dead', { timeoutMs: 10_000 });
  assert.equal(ownerStatus({ pid: captured.controllerPid, host: hostname(), processStartedAt: captured.controllerStartedAt }, { fresh: true }), 'dead');

  const pids = JSON.parse(readFileSync(pidsFile, 'utf8'));
  for (const pid of [pids.main, pids.grandchild]) {
    await eventually(() => liveStatus(pid) === 'dead', { timeoutMs: 10_000 });
    assert.equal(liveStatus(pid), 'dead', `managed pid ${pid} is confirmed dead (0 live managed processes)`);
  }
  // Released token cannot be reused.
  assert.throws(() => verifyManagedLeaseSync(captured.token), (error) => isStaleLease(error));
});
