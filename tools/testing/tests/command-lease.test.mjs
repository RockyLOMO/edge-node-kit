// B⑧：构建 / typecheck 与测试共用同一把机器 heavy lease 队列的自测。
// 覆盖：六个重型构建/typecheck 在实际执行路径获取/释放真实租约并通过 require-queue.mjs 守卫；
// --list / --help 与 docs / skills 不占租约；CI / 已持租约子进程（继承 XIAOWANG_HEAVY_LEASE）防重入不自锁；
// 未继承租约的子进程在同一把机器租约上排队而不是并行抢 CPU。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { queueStatus, withHeavyLease } from '../../agent/resources.mjs';
import { git } from '../../agent/state.mjs';
import { scratch } from '../../agent/tests/support/scratch.mjs';
import { jobCommands } from '../commands.mjs';
import { needsHeavyLease, runCommandCli } from '../command.mjs';
import requireTestQueue from '../require-queue.mjs';

const commandEntry = fileURLToPath(new URL('../command.mjs', import.meta.url));
const resourcesUrl = pathToFileURL(fileURLToPath(new URL('../../agent/resources.mjs', import.meta.url))).href;
const commandModuleUrl = pathToFileURL(commandEntry).href;
const BUILD_KINDS = ['game-build', 'game-public-build', 'game-lab-build', 'game-typecheck', 'server-build', 'server-typecheck'];
const silentIo = { log() {}, error() {} };

async function setup(t, tag) {
  const { root, children } = await scratch(t, { base: join(tmpdir(), 'ai', '20261227', 'command-lease') });
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const runtime = join(root, 'machine-' + tag);
  const keys = ['XIAOWANG_AGENT_RUNTIME', 'XIAOWANG_HEAVY_LEASE', 'CI', 'GITHUB_ACTIONS', 'XIAOWANG_CPU_GROUP'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.XIAOWANG_AGENT_RUNTIME = runtime;
  delete process.env.XIAOWANG_HEAVY_LEASE;
  delete process.env.XIAOWANG_CPU_GROUP;
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const deps = extra => ({
    cwd: repo,
    env: process.env,
    io: silentIo,
    normalizeTempEnvFn: () => null,
    readTaskForWorkspaceFn: async () => undefined,
    ...extra,
  });
  return { root, repo, runtime, children, deps };
}

async function eventually(check, timeoutMs = 30_000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
    await wait(50);
  }
}

function childExit(child, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`Child process ${child.pid} timed out (possible lease self-deadlock)`));
    }, timeoutMs);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

test('needsHeavyLease: all heavy builds/typechecks and tests hold lease on real run; previews and docs/skills do not', () => {
  for (const kind of [...BUILD_KINDS, 'game-unit', 'server-unit', 'game-e2e', 'tooling', 'install', 'browser-check']) {
    assert.equal(needsHeavyLease(kind, []), true, `${kind} execution must hold heavy lease`);
    assert.equal(needsHeavyLease(kind, ['--list']), false, `${kind} --list must not hold lease`);
    assert.equal(needsHeavyLease(kind, ['--help']), false, `${kind} --help must not hold lease`);
    assert.equal(needsHeavyLease(kind, ['x.spec.ts', '--help']), false);
  }
  assert.equal(needsHeavyLease('docs', []), false);
  assert.equal(needsHeavyLease('skills', []), false);
  assert.equal(needsHeavyLease('voice-generate', ['--dry-run']), false);
  assert.equal(needsHeavyLease('voice-generate', []), true);
});

test('all six build/typecheck kinds acquire and release the real machine heavy lease on execution and satisfy require-queue guard', { timeout: 120_000 }, async t => {
  const { repo, deps } = await setup(t, 'acquire');
  for (const kind of BUILD_KINDS) {
    const seen = [];
    const runManagedFn = async (exe, args, options) => {
      const token = options.env.XIAOWANG_HEAVY_LEASE;
      assert.ok(token, `${kind}: runManaged must receive a lease token via env`);
      const active = (await queueStatus()).lease;
      assert.equal(active?.token, token, `${kind}: heavy lease is actively held during step execution`);
      // 满足 Vitest / Playwright 共用的 require-queue.mjs 租约守卫
      const previousToken = process.env.XIAOWANG_HEAVY_LEASE;
      process.env.XIAOWANG_HEAVY_LEASE = token;
      try {
        assert.doesNotThrow(() => requireTestQueue(), `${kind}: step satisfies require-queue.mjs lease guard`);
      } finally {
        if (previousToken === undefined) delete process.env.XIAOWANG_HEAVY_LEASE;
        else process.env.XIAOWANG_HEAVY_LEASE = previousToken;
      }
      seen.push({ exe, args, cwd: options.cwd });
      return 0;
    };
    const code = await runCommandCli([kind], deps({ runManagedFn }));
    assert.equal(code, 0, `${kind} exit code`);
    const expected = jobCommands(repo, kind);
    assert.equal(seen.length, expected.length, `${kind}: every build/typecheck sub-step went through runManaged under the lease`);
    for (let i = 0; i < expected.length; i++) {
      assert.deepEqual(seen[i].args, expected[i].args, `${kind} step ${i} args`);
      assert.equal(seen[i].cwd, expected[i].cwd, `${kind} step ${i} cwd`);
    }
    assert.equal((await queueStatus()).lease, null, `${kind}: lease released after completion`);
    assert.deepEqual((await queueStatus()).queue, []);
  }
});

test('failing build step stops later steps and still releases the heavy lease', async t => {
  const { deps } = await setup(t, 'fail-release');
  const seen = [];
  const code = await runCommandCli(['game-build'], deps({
    runManagedFn: async (_exe, args) => { seen.push(args); return seen.length === 1 ? 9 : 0; },
  }));
  assert.equal(code, 9, 'non-zero step exit code is propagated');
  assert.equal(seen.length, 1, 'later build steps do not run after a failed step');
  assert.equal((await queueStatus()).lease, null, 'lease is released even when a step fails');
});

test('--list, --help, docs and skills never touch heavy lease (spies never called)', async t => {
  const { deps } = await setup(t, 'no-lease-spy');
  const forbiddenLease = () => { throw new Error('withHeavyLease must not be called'); };
  const forbiddenManaged = () => { throw new Error('runManaged must not be called for preview/read-only'); };
  let spawnCalls = [];
  const spawnSyncFn = (exe, args, options) => { spawnCalls.push({ exe, args, options }); return { status: 0 }; };
  let logs = [];
  const io = { log: line => logs.push(line), error: silentIo.error };
  const base = deps({ withHeavyLeaseFn: forbiddenLease, runManagedFn: forbiddenManaged, spawnSyncFn, io });

  for (const kind of [...BUILD_KINDS, 'game-typecheck', 'server-typecheck', 'tooling']) {
    for (const flag of ['--list', '--help']) {
      spawnCalls = [];
      logs = [];
      const code = await runCommandCli([kind, flag], base);
      assert.equal(code, 0, `${kind} ${flag} exits 0`);
      assert.equal(spawnCalls.length, 0, `${kind} ${flag} spawns no build steps`);
      const preview = JSON.parse(logs.join('\n'));
      assert.equal(preview.preview, true);
      assert.equal(preview.lease, false);
      assert.equal(preview.commands.length, kind === 'game-build' ? 4 : 1);
    }
  }

  // game-e2e --list / --help：直通 Playwright 预览参数，不含 game-build 四步，不占租约
  for (const flag of ['--list', '--help']) {
    spawnCalls = [];
    assert.equal(await runCommandCli(['game-e2e', flag], base), 0);
    assert.equal(spawnCalls.length, 1, 'only the Playwright preview job runs');
    assert.ok(spawnCalls[0].args.includes(flag));
    assert.ok(!spawnCalls[0].args.some(arg => String(arg).includes('vite') || String(arg).includes('tsc')));
  }

  // docs / skills 只读检查：直接 spawnSync 跑，不占租约也不走 runManaged；退出码原样透传
  for (const kind of ['docs', 'skills']) {
    spawnCalls = [];
    assert.equal(await runCommandCli([kind], base), 0);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].options.stdio, 'inherit');
  }
  const failingReadOnly = deps({
    withHeavyLeaseFn: forbiddenLease, runManagedFn: forbiddenManaged,
    spawnSyncFn: () => ({ status: 3 }), io: silentIo,
  });
  assert.equal(await runCommandCli(['docs'], failingReadOnly), 3);
});

test('real command.mjs child --list/--help exits immediately without queueing while heavy lease is held by another owner', { timeout: 120_000 }, async t => {
  const { repo, runtime } = await setup(t, 'child-preview');
  await withHeavyLease(async ({ token }) => {
    const childEnv = { ...process.env, XIAOWANG_AGENT_RUNTIME: runtime, CI: 'true' };
    delete childEnv.XIAOWANG_HEAVY_LEASE; // 不允许子进程靠继承令牌直通：它若去抢租约就必须排队（测试即超时失败）
    for (const [kind, flag] of [
      ['game-typecheck', '--help'], ['game-typecheck', '--list'], ['game-build', '--list'], ['game-build', '--help'],
      ['game-public-build', '--help'], ['game-lab-build', '--list'], ['server-build', '--help'], ['server-typecheck', '--list'],
      ['tooling', '--help'],
    ]) {
      const result = spawnSync(process.execPath, [commandEntry, kind, flag], {
        cwd: repo, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
      });
      assert.equal(result.error, undefined, `${kind} ${flag} must not block on lease: ${result.error?.message}`);
      assert.equal(result.status, 0, `${kind} ${flag} exited ${result.status}: ${result.stderr}`);
      const parsed = JSON.parse(result.stdout.trim());
      assert.equal(parsed.lease, false);
    }
    assert.equal((await queueStatus()).lease?.token, token, 'outer holder lease untouched');
    assert.deepEqual((await queueStatus()).queue, [], 'preview children never entered the heavy lease queue');
  }, { taskId: 'preview-holder' });
  assert.equal((await queueStatus()).lease, null);
});

test('CI / GITHUB_ACTIONS env without an inherited lease still acquires the machine heavy lease (GA require-queue stays valid)', async t => {
  const { deps } = await setup(t, 'ci-env');
  process.env.CI = 'true';
  process.env.GITHUB_ACTIONS = 'true';
  let ran = false;
  const code = await runCommandCli(['game-typecheck'], deps({
    env: process.env,
    runManagedFn: async (_exe, _args, options) => {
      ran = true;
      assert.ok(options.env.XIAOWANG_HEAVY_LEASE);
      assert.equal((await queueStatus()).lease?.token, options.env.XIAOWANG_HEAVY_LEASE);
      return 0;
    },
  }));
  assert.equal(code, 0);
  assert.equal(ran, true);
  assert.equal((await queueStatus()).lease, null);
});

test('nested run inside a held lease (in-process and TestAgent sharedLease child with CI) reuses token without self-deadlock', { timeout: 90_000 }, async t => {
  const { repo, runtime, children, deps } = await setup(t, 'reentrant');
  await withHeavyLease(async ({ env: leaseEnv, token }) => {
    // A. 同进程嵌套（例如 game-public-build 内部 npm run typecheck -> command.mjs game-typecheck）
    const previousToken = process.env.XIAOWANG_HEAVY_LEASE;
    process.env.XIAOWANG_HEAVY_LEASE = token;
    try {
      let called = 0;
      const code = await runCommandCli(['game-typecheck'], deps({
        env: { ...process.env, CI: 'true' },
        runManagedFn: async (_exe, _args, options) => {
          called++;
          assert.equal(options.env.XIAOWANG_HEAVY_LEASE, token, 'inner command reuses the outer lease token');
          assert.equal((await queueStatus()).lease?.token, token);
          return 0;
        },
      }));
      assert.equal(code, 0);
      assert.equal(called, 1);
      assert.deepEqual((await queueStatus()).queue, [], 'nested call never queued behind its own lease');
    } finally {
      if (previousToken === undefined) delete process.env.XIAOWANG_HEAVY_LEASE;
      else process.env.XIAOWANG_HEAVY_LEASE = previousToken;
    }

    // B. TestAgent sharedLease 子进程：继承外层 lease.env（含 XIAOWANG_HEAVY_LEASE），且带 CI=true
    const script = `
      import { runCommandCli } from ${JSON.stringify(commandModuleUrl)};
      import { queueStatus } from ${JSON.stringify(resourcesUrl)};
      const token = process.env.XIAOWANG_HEAVY_LEASE;
      let seenToken = null;
      const code = await runCommandCli(['game-public-build'], {
        cwd: ${JSON.stringify(repo)},
        io: { log() {}, error() {} },
        normalizeTempEnvFn: () => null,
        readTaskForWorkspaceFn: async () => null,
        runManagedFn: async (_exe, _args, opts) => { seenToken = opts.env.XIAOWANG_HEAVY_LEASE; return 0; },
      });
      const q = await queueStatus();
      console.log('RESULT:' + JSON.stringify({ code, seenToken, stillHeld: q.lease?.token === token, queueLen: q.queue.length }));
    `;
    const childEnv = { ...leaseEnv, XIAOWANG_AGENT_RUNTIME: runtime, CI: 'true', GITHUB_ACTIONS: 'true' };
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: repo, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const exit = await childExit(child, 60_000);
    assert.deepEqual(exit, { code: 0, signal: null }, `inherited-lease child must exit cleanly (no self-lock): ${stderr}\n${stdout}`);
    const line = stdout.split('\n').find(l => l.startsWith('RESULT:'));
    assert.ok(line, 'child printed RESULT line: ' + stdout);
    const result = JSON.parse(line.slice('RESULT:'.length));
    assert.deepEqual(result, { code: 0, seenToken: token, stillHeld: true, queueLen: 0 });
    assert.equal((await queueStatus()).lease?.token, token, 'outer lease remains held by outer owner');
  }, { taskId: 'outer-shared-lease' });
  assert.equal((await queueStatus()).lease, null, 'outer owner release clears the lease');
});

test('child without inherited lease token queues on the SAME machine lease rather than running concurrently', { timeout: 90_000 }, async t => {
  const { repo, runtime, children } = await setup(t, 'non-inherited-queue');
  const script = `
    import { runCommandCli } from ${JSON.stringify(commandModuleUrl)};
    import { queueStatus } from ${JSON.stringify(resourcesUrl)};
    let heldToken = null;
    const code = await runCommandCli(['server-build'], {
      cwd: ${JSON.stringify(repo)},
      io: { log() {}, error() {} },
      normalizeTempEnvFn: () => null,
      readTaskForWorkspaceFn: async () => null,
      runManagedFn: async (_exe, _args, opts) => { heldToken = opts.env.XIAOWANG_HEAVY_LEASE; return 0; },
    });
    const q = await queueStatus();
    console.log('RESULT:' + JSON.stringify({ code, hadToken: Boolean(heldToken), leaseAfter: q.lease }));
    process.exitCode = code;
  `;
  const childEnv = { ...process.env, XIAOWANG_AGENT_RUNTIME: runtime, CI: 'true' };
  delete childEnv.XIAOWANG_HEAVY_LEASE;

  let releaseOuter;
  const gate = new Promise(resolve => { releaseOuter = resolve; });
  const outerDone = withHeavyLease(() => gate, { taskId: 'non-shared-outer-holder' });
  try {
    await eventually(async () => (await queueStatus()).lease !== null, 30_000);
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: repo, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const done = childExit(child, 60_000);

    // 子进程必须在同一把机器租约上排队，而不是在父进程持租约时并行构建
    await eventually(async () => (await queueStatus()).queue.length === 1, 30_000);
    assert.equal(child.exitCode, null, 'child is still waiting in queue while outer lease is held');
    const queued = (await queueStatus()).queue;
    assert.equal(queued.length, 1);

    releaseOuter();
    await outerDone;
    const exit = await done;
    assert.deepEqual(exit, { code: 0, signal: null }, `queued child finished after lease released: ${stderr}\n${stdout}`);
    const line = stdout.split('\n').find(l => l.startsWith('RESULT:'));
    assert.ok(line, stdout + stderr);
    const result = JSON.parse(line.slice('RESULT:'.length));
    assert.equal(result.code, 0);
    assert.equal(result.hadToken, true, 'child ran its build step under its own acquired lease token');
    assert.equal(result.leaseAfter, null, 'child released lease afterwards');
  } finally {
    releaseOuter();
    await outerDone.catch(() => {});
  }
  assert.equal((await queueStatus()).lease, null);
});
