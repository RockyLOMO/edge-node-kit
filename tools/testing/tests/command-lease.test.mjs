// command.mjs 受管执行契约自测（不经本机 heavy lease 单槽队列）：
// 覆盖：构建/类型检查/测试/tooling 走 runGuarded 子进程树守护而不获取本机租约、不排队；
// 并发 runCommandCli 不互相串行阻塞；TestAgent 多实例共享 CPU 组 XIAOWANG_CPU_GROUP 透传给子步骤；
// 退出码原样返回与失败短路；--list/--help/docs/skills 只读直通不触发执行链；真实 runGuarded/withCpuGroup 冒烟。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { queueStatus, withCpuGroup, withHeavyLease } from '../../agent/resources.mjs';
import { scratch } from '../../agent/tests/support/scratch.mjs';
import { jobCommands } from '../commands.mjs';
import { needsManagedExecution, runCommandCli } from '../command.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const BUILD_KINDS = ['game-build', 'game-public-build', 'game-lab-build', 'game-typecheck', 'server-build', 'server-typecheck'];
const silentIo = { log() {}, error() {} };

async function setup(t, tag, envExtra = {}) {
  const { root } = await scratch(t, { base: join(tmpdir(), 'ai', '20261228', 'command-lease') });
  const runtime = join(root, 'machine-' + tag);
  await mkdir(runtime, { recursive: true });
  const env = { ...process.env, XIAOWANG_AGENT_RUNTIME: runtime, ...envExtra };
  delete env.XIAOWANG_CPU_GROUP;
  if (!('XW_TESTHUB_CPU_GROUP' in envExtra)) delete env.XW_TESTHUB_CPU_GROUP;
  if (!('XIAOWANG_HEAVY_LEASE' in envExtra)) delete env.XIAOWANG_HEAVY_LEASE;
  const deps = (extra) => ({
    cwd: repoRoot,
    env,
    io: silentIo,
    gitFn: () => repoRoot,
    normalizeTempEnvFn: () => null,
    ...extra,
  });
  return { root, runtime, env, deps };
}

test('needsManagedExecution: builds/typechecks/tests/tooling use managed steps; previews and docs/skills run direct', () => {
  for (const kind of [...BUILD_KINDS, 'game-unit', 'server-unit', 'game-e2e', 'tooling', 'install', 'browser-check']) {
    assert.equal(needsManagedExecution(kind, []), true, `${kind} real execution uses managed steps`);
    assert.equal(needsManagedExecution(kind, ['--list']), false, `${kind} --list runs direct`);
    assert.equal(needsManagedExecution(kind, ['--help']), false, `${kind} --help runs direct`);
    assert.equal(needsManagedExecution(kind, ['x.spec.ts', '--help']), false);
  }
  assert.equal(needsManagedExecution('docs', []), false);
  assert.equal(needsManagedExecution('skills', []), false);
  assert.equal(needsManagedExecution('voice-generate', ['--dry-run']), false);
  assert.equal(needsManagedExecution('voice-generate', []), true);
});

test('all build/typecheck kinds run every step via runGuarded with exact cwd/args and never touch local heavy lease', async (t) => {
  const { deps, runtime } = await setup(t, 'steps');
  for (const kind of BUILD_KINDS) {
    const seen = [];
    let cancelDirSeen = null;
    const runGuardedFn = async (exe, args, options) => {
      assert.ok(options.cancelDir && existsSync(options.cancelDir), 'cancelDir exists while step runs');
      assert.ok(!existsSync(join(runtime, 'scheduler.json')) || options.env.XIAOWANG_AGENT_RUNTIME === runtime);
      cancelDirSeen = options.cancelDir;
      seen.push({ exe, args, cwd: options.cwd, groupName: options.groupName });
      return 0;
    };
    const spawnSyncFn = () => { throw new Error('managed steps must not use spawnSync'); };
    const code = await runCommandCli([kind], deps({ runGuardedFn, spawnSyncFn }));
    assert.equal(code, 0, `${kind} exit code`);
    const expected = jobCommands(repoRoot, kind);
    assert.equal(seen.length, expected.length, `${kind}: every sub-step went through runGuarded`);
    for (let i = 0; i < expected.length; i++) {
      assert.equal(seen[i].exe, process.execPath);
      assert.deepEqual(seen[i].args, expected[i].args, `${kind} step ${i} args`);
      assert.equal(seen[i].cwd, expected[i].cwd, `${kind} step ${i} cwd`);
      assert.equal(seen[i].groupName, null);
    }
    assert.ok(!existsSync(cancelDirSeen), 'temporary cancelDir removed after execution');
    assert.equal((await queueStatus()).lease, null, 'no scheduler.json lease was created');
    assert.deepEqual((await queueStatus()).queue, [], 'nothing entered the local lease queue');
  }
});

test('command.mjs runs even while a real heavy lease is held by another owner (no local slot queue)', { timeout: 60_000 }, async (t) => {
  const { deps, runtime } = await setup(t, 'holder-proof');
  await withHeavyLease(async ({ token }) => {
    const childEnv = { ...process.env, XIAOWANG_AGENT_RUNTIME: runtime };
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { runCommandCli } from ${JSON.stringify(new URL('../command.mjs', import.meta.url).href)};
      const code = await runCommandCli(['game-typecheck'], {
        cwd: ${JSON.stringify(repoRoot)},
        env: { ...process.env, XIAOWANG_HEAVY_LEASE: 'legacy-outer-token' },
        io: { log() {}, error() {} },
        normalizeTempEnvFn: () => null,
        runGuardedFn: async (_exe, _args, opts) => {
          if ('XIAOWANG_HEAVY_LEASE' in opts.env) return 91;
          return 0;
        },
      });
      process.exit(code);
    `], {
      cwd: repoRoot, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    });
    assert.equal(result.status, 0, `command.mjs must not queue behind another owner's lease: ${result.stdout}\n${result.stderr}`);
    assert.equal((await queueStatus()).lease?.token, token, 'outer holder lease untouched');
    assert.deepEqual((await queueStatus()).queue, [], 'no queue entries created');
  }, { taskId: 'outer-lease-holder' });
  assert.equal((await queueStatus()).lease, null);
  const inProcess = await runCommandCli(['server-typecheck'], deps({
    runGuardedFn: async (_exe, _args, opts) => ('XIAOWANG_HEAVY_LEASE' in opts.env ? 92 : 0),
  }));
  assert.equal(inProcess, 0);
});

test('concurrent runCommandCli calls overlap instead of serializing on a machine slot', async (t) => {
  const { deps } = await setup(t, 'concurrent');
  let inFlight = 0;
  let maxInFlight = 0;
  const runGuardedFn = async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await wait(80);
    inFlight -= 1;
    return 0;
  };
  const codes = await Promise.all(Array.from({ length: 4 }, () =>
    runCommandCli(['game-typecheck'], deps({ runGuardedFn }))));
  assert.deepEqual(codes, [0, 0, 0, 0]);
  assert.equal(maxInFlight, 4, 'all four commands ran concurrently without local lease serialization');
});

test('failing step short-circuits remaining steps, returns exact exit code and cleans cancelDir', async (t) => {
  const { deps } = await setup(t, 'fail-stop');
  const seen = [];
  let cancelDirSeen = null;
  const code = await runCommandCli(['game-build'], deps({
    runGuardedFn: async (_exe, args, options) => {
      seen.push(args);
      cancelDirSeen = options.cancelDir;
      return seen.length === 2 ? 9 : 0;
    },
  }));
  assert.equal(code, 9, 'non-zero step exit code is propagated');
  assert.equal(seen.length, 2, 'later steps do not run after a failed step');
  assert.ok(!existsSync(cancelDirSeen), 'cancelDir removed on failure path too');
});

test('XW_TESTHUB_CPU_GROUP is forwarded as runGuarded groupName while stale lease tokens are stripped', async (t) => {
  const { deps } = await setup(t, 'group-env', {
    XW_TESTHUB_CPU_GROUP: 'Local\\Xiaowang.Tests.fake-group',
    XIAOWANG_HEAVY_LEASE: 'stale-token-from-old-agent',
  });
  const seen = [];
  const code = await runCommandCli(['game-typecheck'], deps({
    runGuardedFn: async (_exe, _args, options) => {
      seen.push(options);
      return 0;
    },
  }));
  assert.equal(code, 0);
  assert.ok(seen.length >= 1);
  for (const options of seen) {
    assert.equal(options.groupName, 'Local\\Xiaowang.Tests.fake-group');
    assert.equal(options.env.XW_TESTHUB_CPU_GROUP, undefined, 'internal group env is not duplicated to grandchildren');
    assert.equal('XIAOWANG_HEAVY_LEASE' in options.env, false, 'stale lease token never forwarded to children');
  }
});

test('--list, --help, docs and skills never invoke runGuardedFn (direct read-only paths)', async (t) => {
  const { deps } = await setup(t, 'no-lease-spy');
  const runGuardedFn = () => { throw new Error('runGuardedFn must not be called for preview/read-only'); };
  let spawnCalls = [];
  const spawnSyncFn = (exe, args, options) => { spawnCalls.push({ exe, args, options }); return { status: 0 }; };
  let logs = [];
  const io = { log: line => logs.push(line), error: silentIo.error };
  const base = deps({ runGuardedFn, spawnSyncFn, io });

  for (const kind of [...BUILD_KINDS, 'tooling']) {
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

  // game-e2e --list / --help：直通 Playwright 预览参数，不含 game-build 四步
  for (const flag of ['--list', '--help']) {
    spawnCalls = [];
    assert.equal(await runCommandCli(['game-e2e', flag], base), 0);
    assert.equal(spawnCalls.length, 1, 'only the Playwright preview job runs');
    assert.ok(spawnCalls[0].args.includes(flag));
    assert.ok(!spawnCalls[0].args.some(arg => String(arg).includes('vite') || String(arg).includes('tsc')));
  }

  // docs / skills 只读检查：直接 spawnSync 跑；退出码原样透传
  for (const kind of ['docs', 'skills']) {
    spawnCalls = [];
    assert.equal(await runCommandCli([kind], base), 0);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].options.stdio, 'inherit');
  }
  const failingReadOnly = deps({ runGuardedFn, spawnSyncFn: () => ({ status: 3 }), io: silentIo });
  assert.equal(await runCommandCli(['docs'], failingReadOnly), 3);
});

test('game-e2e with XW_TESTHUB_SKIP_BUILD=1 runs only the Playwright step via runGuarded', async (t) => {
  const { deps } = await setup(t, 'skip-build');
  const seen = [];
  const code = await runCommandCli(['game-e2e', 'tests/e2e/home/camera-booth.spec.ts'], deps({
    env: { ...process.env, XW_TESTHUB_SKIP_BUILD: '1' },
    runGuardedFn: async (_exe, args) => { seen.push(args); return 0; },
  }));
  assert.equal(code, 0);
  assert.equal(seen.length, 1, 'only Playwright runs when build skipped');
  assert.ok(seen[0].some(arg => String(arg).endsWith('playwright') || String(arg).includes('cli.js')));
});

test('real runGuarded (no lease token) executes child and returns exact exit code', { timeout: 60_000 }, async (t) => {
  const { deps } = await setup(t, 'real-guard');
  const code = await runCommandCli(['server-build'], deps({
    jobCommandsFn: () => [{ cwd: repoRoot, args: ['-e', 'process.exit(7)'] }],
  }));
  assert.equal(code, 7, 'real runGuarded child exit code propagated without any heavy lease');
  assert.equal((await queueStatus()).lease, null);
  assert.deepEqual((await queueStatus()).queue, []);
});

test('real withCpuGroup + command.mjs runs in shared Job Object group without scheduler.json lease', { skip: process.platform !== 'win32', timeout: 60_000 }, async (t) => {
  const { env } = await setup(t, 'cpu-group');
  await withCpuGroup(async ({ groupName }) => {
    assert.ok(groupName && groupName.startsWith('Local\\Xiaowang.Tests.'));
    assert.equal((await queueStatus()).lease, null, 'withCpuGroup never acquires heavy lease in scheduler.json');
    const code = await runCommandCli(['server-build'], {
      cwd: repoRoot,
      env: { ...env, XW_TESTHUB_CPU_GROUP: groupName },
      io: silentIo,
      normalizeTempEnvFn: () => null,
      jobCommandsFn: () => [{ cwd: repoRoot, args: ['-e', 'process.exit(0)'] }],
    });
    assert.equal(code, 0, 'child attached to shared CPU group and exited cleanly');
    assert.equal((await queueStatus()).lease, null);
  }, { hardCapPercent: 60 });
});
