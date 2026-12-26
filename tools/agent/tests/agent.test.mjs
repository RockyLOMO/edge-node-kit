// 这一份是「修 bug」类的自测：文件要能在没有修复的基线上加载（npm run regression 在「基线 + 测试补丁」的工作区里跑，
// 清单里列的用例在基线上要以断言失败，不能是模块加载失败）。所以顶层只静态 import 基线上就有的导出；修复新加的导出
// （earlyExitReason、leaseLiveness、recoverDeadLease……）在用例体里 await import，拿不到就断言失败并说明缺什么。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, unlink, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { cleanup, makeScratch, scratch as scratchDir, startWorker } from './support/scratch.mjs';
import { queueStatus, recoverLease, runManaged, withHeavyLease } from '../resources.mjs';
import { canonicalPath, exists, git, ownerStatus, transaction, writeJson } from '../state.mjs';
import { describeBrokenLocal, judgeRun } from '../../testing/aggregate.mjs';
import { adoptTask, cleanTask, installDeps, listTasks, newTask, readTaskForWorkspace, syncTask, taskDetail, unregisteredWorktrees } from '../tasks.mjs';

const articleTemp = join(tmpdir(), 'ai', '20261208', 'doc42-agent-test');
const worker = fileURLToPath(new URL('./lease-worker.mjs', import.meta.url));
const resources = new URL('../resources.mjs', import.meta.url).href;

async function scratch(t) {
  // 临时目录和这条用例起的子进程由同一个收尾钩子收：先结束子进程再删目录（support/scratch.mjs 里写了为什么）
  const { root } = await scratchDir(t, { base: articleTemp });
  const runtime = join(root, 'machine');
  // The outer verify lease belongs to a different scheduler directory.
  const isolated = { XIAOWANG_AGENT_RUNTIME: runtime, XIAOWANG_HEAVY_LEASE: undefined };
  const previous = Object.fromEntries(Object.keys(isolated).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(isolated)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { root, runtime };
}

// 等夹具就绪，不是断言产品时限。2026-12-18 起从 8 秒放宽到 20 秒：测试服1 上几条调度事务争锁时，一个标记文件要 4–8 秒才出现
async function eventually(check, timeout = 20_000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error('Timed out waiting for fixture');
    await wait(40);
  }
}

function processWorker(t, cwd, runtime, ...args) {
  return startWorker(t, process.execPath, [worker, ...args], { cwd, env: { ...process.env, XIAOWANG_AGENT_RUNTIME: runtime } });
}

test('worktrees preserve separate indexes and task identity when adopting and editing', async t => {
  const { root } = await scratch(t);
  const repo = join(root, 'repo');
  await mkdir(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  await mkdir(join(repo, 'src'));
  await writeFile(join(repo, 'src', 'a.ts'), 'a\n');
  await writeFile(join(repo, 'src', 'b.ts'), 'b\n');
  git(repo, ['add', '--', '.']);
  git(repo, ['commit', '-m', 'Fixture']);
  const base = git(repo, ['rev-parse', 'HEAD']).trim();
  const remote = join(root, 'remote.git');
  git(root, ['init', '--bare', '-q', '-b', 'main', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', 'origin', 'main']);

  const first = await newTask(repo, { kind: 'bug', title: 'Fixture bug', taskId: 'first', worktreePath: join(root, 'first') });

  // An unrelated raw Git worktree stays visible until adopted and does not block another claim.
  git(repo, ['worktree', 'add', '-b', 'docs/stray', join(root, 'stray'), base]);
  const second = await newTask(repo, { kind: 'bug', title: 'Fixture bug', taskId: 'second', worktreePath: join(root, 'second') });
  assert.deepEqual((await unregisteredWorktrees(repo)).map(canonicalPath), [canonicalPath(join(root, 'stray'))]);
  const adoption = { taskId: 'stray', branch: 'docs/stray', worktreePath: join(root, 'stray') };
  await assert.rejects(adoptTask(repo, { ...adoption, branch: 'docs/other' }), /not on the declared/);
  let adopted;
  await assert.doesNotReject(async () => {
    adopted = await adoptTask(repo, adoption);
  });
  assert.equal(adopted.status, 'running');
  assert.equal(adopted.baseSha, base);
  assert.deepEqual(await unregisteredWorktrees(repo), []);
  assert.equal((await adoptTask(repo, { ...adoption, agent: 'another-session' })).resumed, true);

  assert.deepEqual(adopted.permissions, { main: false });
  assert.equal((await listTasks(repo)).length, 3);
  assert.equal((await readTaskForWorkspace(first.worktreePath)).taskId, 'first');
  assert.equal((await listTasks(second.worktreePath)).length, 3);

  await writeFile(join(first.worktreePath, 'src', 'a.ts'), 'changed\n');
  git(first.worktreePath, ['add', '--', 'src/a.ts']);
  assert.equal(git(second.worktreePath, ['diff', '--cached', '--name-only']), '');
  assert.equal(git(repo, ['status', '--porcelain']), '');
  assert.equal((await taskDetail(repo, 'first')).dirty, true);
  assert.equal((await syncTask(repo, 'first', false)).action, 'up-to-date');
  const firstHeadBefore = git(first.worktreePath, ['rev-parse', 'HEAD']).trim();
  const cleanPreview = await cleanTask(repo, 'first', false);
  assert.equal(cleanPreview.dirty, true);
  assert.equal(cleanPreview.cleanable, true, 'dirty worktree is cleanable once apply commits and pushes its branch');
  assert.equal(cleanPreview.applied, false);
  assert.equal(git(first.worktreePath, ['rev-parse', 'HEAD']).trim(), firstHeadBefore, 'dry run does not commit');
  assert.notEqual(git(first.worktreePath, ['status', '--porcelain']).trim(), '', 'dry run leaves staged changes untouched');
  assert.equal(git(repo, ['ls-remote', 'origin', `refs/heads/${first.branch}`]).trim(), '', 'dry run does not push');

  git(first.worktreePath, ['commit', '-m', 'First task']);
  const detail = await taskDetail(repo, 'first');
  assert.equal(detail.ahead, 1);
  await writeFile(join(first.worktreePath, 'src', 'b.ts'), 'second change\n');
  git(first.worktreePath, ['add', '--', 'src/b.ts']);
  git(first.worktreePath, ['commit', '-m', 'Second change']);
  assert.deepEqual((await taskDetail(repo, 'first')).paths, ['src/a.ts', 'src/b.ts']);
  await writeFile(join(adopted.worktreePath, 'package-lock.json'), '{}');
  const fakeNpm = join(root, 'npm-fixture.cjs');
  await writeFile(fakeNpm, "require('node:fs').mkdirSync('node_modules');");
  const npmEntry = process.env.npm_execpath;
  process.env.npm_execpath = fakeNpm;
  t.after(() => {
    if (npmEntry === undefined) delete process.env.npm_execpath;
    else process.env.npm_execpath = npmEntry;
  });
  await withHeavyLease(async () => {
    assert.equal((await cleanTask(repo, 'second', true)).applied, true);
    await installDeps(repo, adopted.taskId, true);
    assert.equal(existsSync(join(adopted.worktreePath, 'node_modules')), true);
    assert.equal((await queueStatus()).lease.taskId, 'first');
  }, { taskId: 'first', worktree: first.worktreePath });
  assert.equal((await listTasks(repo)).find(task => task.taskId === 'second').status, 'cleaned');
});

test('a cleaned plan reopens at main without inheriting permission or losing branch commits', async t => {
  const { root } = await scratch(t);
  const repo = join(root, 'repo');
  await mkdir(join(repo, 'docs'), { recursive: true });
  git(repo, ['init', '-qb', 'main']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  const plan = 'docs/68-fixture.md';
  await writeFile(join(repo, plan), '# 68 fixture\n');
  git(repo, ['add', '--', plan]);
  git(repo, ['commit', '-qm', 'Fixture']);
  const remote = join(root, 'remote.git');
  git(root, ['init', '--bare', '-qb', 'main', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', 'origin', 'main']);

  const options = { plan, worktreePath: join(root, 'plan') };
  const first = await newTask(repo, options);
  assert.equal((await newTask(repo, { ...options, agent: 'different' })).resumed, true);
  const { grantMain } = await import('../tasks.mjs');
  await grantMain(repo, first.taskId);
  await withHeavyLease(async () => {
    await assert.rejects(cleanTask(repo, first.taskId, true), /cleanup is blocked/);
  }, { taskId: first.taskId, worktree: first.worktreePath });
  await cleanTask(repo, first.taskId, true);
  assert.equal(existsSync(first.worktreePath), false);

  git(repo, ['commit', '--allow-empty', '-qm', 'Advance main']);
  git(repo, ['push', '-q', 'origin', 'main']);
  const reopened = await newTask(repo, { ...options, agent: 'next' });
  assert.equal(reopened.taskId, first.taskId);
  assert.equal(reopened.status, 'running');
  assert.equal(reopened.baseSha, git(repo, ['rev-parse', 'HEAD']).trim());
  assert.equal(git(reopened.worktreePath, ['rev-parse', 'HEAD']).trim(), reopened.baseSha);
  assert.deepEqual(reopened.permissions, { main: false });
  assert.ok(reopened.events.some(({ status }) => status === 'cleaned'));
  await cleanTask(repo, first.taskId, true);

  git(repo, ['worktree', 'add', '--', options.worktreePath, first.branch]);
  git(options.worktreePath, ['commit', '--allow-empty', '-qm', 'Independent follow-up']);
  const unique = git(options.worktreePath, ['rev-parse', 'HEAD']).trim();
  git(repo, ['worktree', 'remove', '--', options.worktreePath]);
  const followUp = await newTask(repo, options);
  assert.equal(git(followUp.worktreePath, ['rev-parse', 'HEAD']).trim(), unique);
  assert.equal(followUp.baseSha, reopened.baseSha);
});

test('separate Node processes serialize work and prioritize a queued urgent task', async t => {
  const { root, runtime } = await scratch(t);
  const others = join(root, 'different-checkout');
  await mkdir(others);
  const trace = join(root, 'events.log');
  const gate = join(root, 'release');
  const first = processWorker(t, root, runtime, 'first', trace, gate);
  await eventually(() => exists(trace));
  const second = processWorker(t, root, runtime, 'second', trace);
  await eventually(() => exists(trace + '.second.queued'));
  const urgent = processWorker(t, others, runtime, 'urgent', trace);
  await eventually(() => exists(trace + '.urgent.queued'));
  assert.equal((await queueStatus()).queue.length, 2);
  await writeFile(gate, '');
  for (const worker of [first, second, urgent]) assert.deepEqual(await worker.done, { code: 0, signal: null });
  assert.equal(await readFile(trace, 'utf8'), 'first:start\nfirst:end\nurgent:start\nurgent:end\nsecond:start\nsecond:end\n');
  assert.equal((await queueStatus()).lease, null);
});

test('managed process inherits the current lease and preserves a failing exit code', async t => {
  const { root } = await scratch(t);

  const nested = `import { withHeavyLease, runManaged } from ${JSON.stringify(resources)}; await withHeavyLease(async ({env,waitMs}) => { if (waitMs !== 0) throw Error('nested lock'); process.exitCode = await runManaged(process.execPath, ['-e','process.exitCode=7'], {env}); });`;
  let metrics;
  const code = await withHeavyLease(({ env }) => runManaged(process.execPath, ['--input-type=module', '-e', nested], {
    env, cwd: root, onMetrics: value => { metrics = value; },
  }));
  if (process.platform === 'win32') {
    assert.equal(metrics.source, 'windows-job-object');
    assert.ok(metrics.cpuRatePercent > 0 && metrics.cpuRatePercent <= 70, 'nested descendants share the Windows CPU hard cap');
    assert.ok(metrics.cpuKernelMs + metrics.cpuUserMs > 0);
    assert.ok(metrics.peakCommittedBytes > 0);
    assert.ok(metrics.totalProcesses >= 2);
  }
  assert.equal(code, 7);
  assert.equal((await queueStatus()).lease, null);

});

// 时限 2026-12-18 从 20 秒放宽到 60 秒：测试服1 上并行跑时这条要 13 秒（单跑 5.7 秒），20 秒太贴
test('killed lease owner leaves a supervised process tree until cleanup is confirmed', { timeout: 60_000 }, async t => {
  const { root, runtime } = await scratch(t);
  const pidFile = join(root, 'pids.json');
  const parent = processWorker(t, root, runtime, 'crash', pidFile);
  await eventually(() => exists(pidFile));
  const pids = JSON.parse(await readFile(pidFile, 'utf8'));
  assert.equal(pids.length, 2);
  assert.equal(Object.keys((await queueStatus()).lease.jobs).length, 1);
  parent.child.kill('SIGKILL');
  await parent.done;
  await withHeavyLease(() => {
    if (process.platform === 'win32') {
      for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }
  }, { waitLimitMs: 30_000 });
  assert.equal((await queueStatus()).lease, null);
});

test('manual recovery clears a lease only after its owner and managed processes are confirmed dead', async t => {
  const { runtime } = await scratch(t);
  const path = join(runtime, 'scheduler.json');
  // PIDs of processes that have already exited.
  const dead = [spawnSync(process.execPath, ['-e', '']).pid, spawnSync(process.execPath, ['-e', '']).pid]
    .map(pid => ({ pid, host: hostname(), processStartedAt: 0 }));
  const state = (job) => ({ schemaVersion: 1, queue: [], lease: { ...dead[0], token: 'lease-1', jobs: { job } } });
  await writeJson(path, state(dead[1]));
  // 2026-12-15 起行为变了：持有者和受管进程都确认退出的死租约，要租约的入口自己就收回并继续（基线上这里 withHeavyLease 报「blocked」，
  // 要人手运行 queue --recover）；收回时把 token 和确认退出的 pid 报给 onRecovered
  const recovered = [];
  await assert.doesNotReject(() => withHeavyLease(() => {}, { onRecovered: info => recovered.push(info) }), /is blocked|Timed out/, '持有者和受管进程都确认退出的死租约没有被要租约的入口自动收回');
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].token, 'lease-1');
  assert.deepEqual(recovered[0].confirmedDead, [dead[0].pid, dead[1].pid]);
  assert.equal((await queueStatus()).lease, null);
  await writeJson(path, state({ ...dead[1], host: 'another-host' }));
  await assert.rejects(recoverLease('lease-1'), /still live or unconfirmed/);
  await assert.rejects(recoverLease('lease-2'), /No matching/);
  await writeJson(path, state(dead[1]));
  assert.equal((await recoverLease('lease-1')).recovered, 'lease-1');
  assert.equal((await queueStatus()).lease, null);
});

test('every entry point recovers a dead lease on its own; live or unconfirmed owners are refused by name', async t => {
  // 修复新加的两个导出：基线上没有，在用例体里取；取不到就是这条用例失败（不是整个文件加载失败）
  const resources = await import('../resources.mjs');
  assert.ok(typeof resources.recoverDeadLease === 'function', 'resources.mjs 没有导出 recoverDeadLease：死租约的自动回收还没有做成所有入口共用的一条规则');
  assert.ok(typeof resources.leaseLiveness === 'function', 'resources.mjs 没有导出 leaseLiveness：租约上每个进程的存活状态还没有统一判断');
  const { recoverDeadLease, leaseLiveness } = resources;
  const { runtime } = await scratch(t);
  const path = join(runtime, 'scheduler.json');
  // Simulate a dead owner whose PID is now this worker. Windows can immediately reuse
  // a spawned-and-exited fixture PID, and a zero start time cannot distinguish its owner.
  const dead = () => ({ pid: process.pid, host: hostname(), processStartedAt: 1 });
  const state = (lease) => ({ schemaVersion: 1, queue: [], lease });
  const write = (lease) => writeJson(path, state(lease));
  const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => live.kill());
  // 持有者死了、没有受管进程：下一个要租约的入口直接收回并继续
  const seen = [];
  await write({ ...dead(), token: 'lease-empty', taskId: 'gone', jobs: {} });
  await withHeavyLease(async () => assert.notEqual((await queueStatus()).lease?.token, 'lease-empty'), { onRecovered: info => seen.push(info) });
  assert.deepEqual(seen.map(({ token }) => token), ['lease-empty']);
  assert.equal((await queueStatus()).lease, null);
  // 持有者和受管进程都死了（以前这种情况报「blocked」要人确认）：也收回，确认退出的 pid 一起报
  const job = dead();
  await write({ ...dead(), token: 'lease-dead-job', taskId: 'gone', jobs: { j1: job } });
  seen.length = 0;
  await withHeavyLease(() => {}, { onRecovered: info => seen.push(info) });
  assert.deepEqual(seen.map(({ token, taskId, confirmedDead }) => [token, taskId, confirmedDead.includes(job.pid)]), [['lease-dead-job', 'gone', true]]);
  // recoverDeadLease（verify 路径上 recoverLocalLease 用的那一条）对同样的状态说「recovered」，对活着的说 null
  await write({ ...dead(), token: 'lease-dead-2', jobs: {} });
  assert.match(await recoverDeadLease(), /recovered .*lease-dead-2/);
  assert.equal((await queueStatus()).lease, null);
  // 持有者还活着：自动回收不碰，排队的等不到就按原名超时并点名持有者；手动回收也拒绝并点名
  await write({ pid: process.pid, host: hostname(), processStartedAt: 0, token: 'lease-live', taskId: 'holder', acquiredAt: Date.now() });
  assert.equal(await recoverDeadLease(), null);
  await assert.rejects(withHeavyLease(() => assert.fail('不该拿到租约'), { waitLimitMs: 300 }), new RegExp(`Timed out waiting for heavy resource after 0s: held by holder（pid ${process.pid}`));
  await assert.rejects(recoverLease('lease-live'), new RegExp(`still live or unconfirmed; recovery refused: owner pid ${process.pid}@${hostname()}（live-or-reused）`));
  assert.equal((await queueStatus()).lease.token, 'lease-live', 'a live lease is never recovered');
  // 持有者死了但受管进程确认不了（别的机器的）：不收，排队和手动回收都拒绝并点名那个进程
  await write({ ...dead(), token: 'lease-unknown', jobs: { j1: { pid: 4242, host: 'another-host' } } });
  await assert.rejects(withHeavyLease(() => assert.fail('不该拿到租约'), { waitLimitMs: 0 }), /is blocked; managed command cleanup needs confirmation: .*pid 4242@another-host（unknown）/);
  assert.match(await recoverDeadLease(), /heavy-task lease is blocked: .*pid 4242@another-host（unknown）.*queue --recover lease-unknown/);
  assert.equal((await queueStatus()).lease.token, 'lease-unknown');
  // 持有者死了、受管进程还活着（它那棵进程树正在收尾）：等它退出，不收；它退出以后下一个入口收回
  await write({ ...dead(), token: 'lease-live-job', taskId: 'gone', jobs: { j1: { pid: live.pid, host: hostname() } } });
  await assert.rejects(withHeavyLease(() => assert.fail('不该拿到租约'), { waitLimitMs: 300 }), /Timed out waiting for heavy resource after 0s: held by gone/);
  assert.equal((await queueStatus()).lease.token, 'lease-live-job');
  assert.deepEqual((await queueStatus()).processes.map(({ role, status }) => [role, status]), [['owner', 'dead'], ['job', 'live-or-reused']]);
  live.kill();
  await eventually(() => ownerStatus({ pid: live.pid, host: hostname() }) === 'dead');
  seen.length = 0;
  await withHeavyLease(() => {}, { onRecovered: info => seen.push(info) });
  assert.deepEqual(seen.map(({ token }) => token), ['lease-live-job']);
  assert.equal((await queueStatus()).lease, null);
  assert.deepEqual(leaseLiveness({ ...dead(), token: 'x', jobs: { a: dead(), b: { pid: 1, host: 'elsewhere' } } }).unsettled.map(({ role, status }) => [role, status]), [['job', 'unknown']]);
});

test('multi-instance zombie lease with stale heartbeat and all dead job pids is reclaimed; live jobs or fresh heartbeat are never reclaimed', async t => {
  const { runtime } = await scratch(t);
  const path = join(runtime, 'scheduler.json');
  const { updateManagedJob } = await import('../resources.mjs');
  const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
  const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => live.kill());
  const baseOwner = { pid: process.pid, host: hostname(), processStartedAt: 0 };
  const write = (lease) => writeJson(path, { schemaVersion: 1, queue: [], lease });

  // 1) 共享租约持有者（TestAgent）还活着、心跳停跳 ≥60s、登记的 2 个受管子进程 PID 均已退出 → 自动回收并继续
  const dp1 = deadPid(), dp2 = deadPid();
  await write({
    ...baseOwner, token: 'lease-zombie-mi', taskId: 'testhub-multi-instance', acquiredAt: Date.now() - 300_000, heartbeatAt: Date.now() - 120_000,
    jobs: { j1: { pid: dp1, host: hostname(), processStartedAt: 0 }, j2: { pid: dp2, host: hostname(), processStartedAt: 0 } },
  });
  const seen = [];
  await withHeavyLease(async ({ env, token }) => {
    assert.equal((await queueStatus()).lease?.token, token, '进入回调后已是当前请求自己的新租约，不是僵尸租约');
    // 2) 模拟持有期间子进程被 taskkill 强杀、没来得及注销 jobs：收尾 finally 应识别子进程已 dead 并正常释放租约，而不是抛 cleanup unconfirmed
    await updateManagedJob(token, 'killed-job', { pid: deadPid(), host: hostname(), processStartedAt: 0, pending: true });
    assert.ok(env);
  }, { waitLimitMs: 5_000, onRecovered: (info) => seen.push(info) });
  assert.deepEqual(seen.map((x) => x.token), ['lease-zombie-mi']);
  assert.equal((await queueStatus()).lease, null, '回调正常结束后租约与被杀子进程残留均已清干净');

  // 3) 心跳停跳但还有活着的受管进程：绝不回收（避免杀掉/打断仍在收尾的真实子进程）
  await write({
    ...baseOwner, token: 'lease-stale-livejob', taskId: 'testhub-multi-instance', acquiredAt: Date.now() - 300_000, heartbeatAt: Date.now() - 120_000,
    jobs: { j1: { pid: live.pid, host: hostname(), processStartedAt: 0 } },
  });
  await assert.rejects(withHeavyLease(() => assert.fail('不应拿到有活子进程的僵尸租约'), { waitLimitMs: 300 }), /Timed out waiting for heavy resource/);
  assert.equal((await queueStatus()).lease?.token, 'lease-stale-livejob');

  // 4) 心跳停跳但 jobs 为空（可能正在启动首个受管命令）：不自动收；心跳新鲜的租约也绝不收
  await write({ ...baseOwner, token: 'lease-stale-nojobs', taskId: 'testhub-multi-instance', heartbeatAt: Date.now() - 120_000, jobs: {} });
  await assert.rejects(withHeavyLease(() => assert.fail('不应拿到 jobs 为空的停跳租约'), { waitLimitMs: 300 }), /Timed out waiting for heavy resource/);
  await write({ ...baseOwner, token: 'lease-fresh-deadjob', taskId: 'testhub-multi-instance', heartbeatAt: Date.now(), jobs: { j1: { pid: deadPid(), host: hostname(), processStartedAt: 0 } } });
  await assert.rejects(withHeavyLease(() => assert.fail('心跳新鲜的租约绝不可自动收'), { waitLimitMs: 300 }), /Timed out waiting for heavy resource/);
  assert.equal((await queueStatus()).lease?.token, 'lease-fresh-deadjob');
});

/** 隔离的锁目录 + 一个已经退出的 pid：锁 / 回收互斥锁的用例共用 */
async function lockFixture(t) {
  const { runtime } = await scratch(t);
  const dir = join(runtime, 'locks');
  await mkdir(dir, { recursive: true });
  const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
  const deadLock = (lock, token) => writeFile(lock, JSON.stringify({ pid: deadPid(), host: hostname(), processStartedAt: 0, token, acquiredAt: new Date().toISOString() }));
  return { dir, lock: join(dir, 'probe.lock'), deadPid, deadLock };
}

test('a transaction interrupted before publishing its owner does not leave an unreadable lock', async t => {
  const { dir, lock } = await lockFixture(t);
  let concurrent = 0;
  const interrupted = new Error('aborted before publication');
  await assert.rejects(transaction(dir, 'probe', () => assert.fail('interrupted grant must stop'), {
    hooks: {
      beforePublish: async () => {
        assert.ok(!existsSync(lock), 'the pending grant is invisible at the lock path');
        await transaction(dir, 'probe', () => concurrent++);
        throw interrupted;
      },
    },
  }), interrupted);
  assert.equal(concurrent, 1);
  assert.deepEqual(await readdir(dir), []);
});

test('a transaction lock left by a dead process is recovered exactly once under three concurrent clients, one critical section at a time', async t => {
  const { dir, lock, deadLock } = await lockFixture(t);
  // 被结束的 job 之后 agent:deps、候选验证、自测都报过「Transaction lock is blocked」：基线上死锁没人收，只能人手删
  await deadLock(lock, 'first');
  await assert.doesNotReject(() => transaction(dir, 'probe', () => 'done', { timeoutMs: 3_000 }), /Transaction lock is blocked/, '持有者已经退出的事务锁没有被自动收回');
  assert.deepEqual(await readdir(dir), [], 'nothing left behind: neither the lock nor a recovery mutex');
  // 三个客户端同时来收同一把死锁。收回的临界区里停一下（hooks 只给测试用），交错就是确定的：任意时刻只有一个客户端在临界区，
  // 每一轮恰好收回一次，事务体一个接一个都跑完。20 轮
  for (let round = 0; round < 20; round++) {
    const token = 'dead-' + round;
    await deadLock(lock, token);
    let inflight = 0;
    let peak = 0;
    const recovered = [];
    const bodies = [];
    const hooks = { beforeUnlink: () => wait(15) };
    const results = await Promise.all([1, 2, 3].map(index => transaction(dir, 'probe', async () => {
      inflight++;
      peak = Math.max(peak, inflight);
      assert.equal(inflight, 1, `round ${round}: two clients inside the critical section at once`);
      await wait(5);
      inflight--;
      bodies.push(index);
      return index;
    }, { onRecovered: info => recovered.push(info.holder.token), hooks, timeoutMs: 5_000 })));
    assert.deepEqual([...results].sort(), [1, 2, 3], `round ${round}`);
    assert.deepEqual([...bodies].sort(), [1, 2, 3], `round ${round}: every transaction ran`);
    assert.equal(peak, 1, `round ${round}`);
    assert.deepEqual(recovered, [token], `round ${round}: recovered exactly once`);
    assert.deepEqual(await readdir(dir), [], `round ${round}: no leftovers`);
  }
});

test('a recovery mutex left by a killed reaper is cleared by its own dead owner or age, and the next client proceeds', async t => {
  const { dir, lock, deadLock, deadPid } = await lockFixture(t);
  const gate = lock + '.recover';
  // 回收者拿到互斥锁以后被结束：互斥锁里写的持有者已经退出 → 清掉，事务照常推进，那把死锁也收回了
  await deadLock(lock, 'b1');
  await writeFile(gate, JSON.stringify({ pid: deadPid(), host: hostname(), processStartedAt: 0, token: 'gone-reaper', createdAt: new Date().toISOString() }));
  const seen = [];
  await assert.doesNotReject(() => transaction(dir, 'probe', () => 'done', { onRecovered: info => seen.push(info.holder.token), timeoutMs: 3_000 }), /Transaction lock is blocked/, '被结束的回收者留下的互斥锁没有被清掉');
  assert.deepEqual(seen, ['b1']);
  assert.ok(!existsSync(gate), 'the abandoned mutex is gone');
  // 互斥锁的持有者还活着、但早就超过了期限（临界区只有毫秒级）：按过期处理
  await deadLock(lock, 'b2');
  await writeFile(gate, JSON.stringify({ pid: process.pid, host: hostname(), processStartedAt: 0, token: 'slow-reaper', createdAt: new Date(Date.now() - 6_000).toISOString() }));
  assert.equal(await transaction(dir, 'probe', () => 'done', { timeoutMs: 3_000 }), 'done');
  // 建到一半被结束的互斥锁（读不出来）：新的不碰（等它写完），超过期限的清掉
  await deadLock(lock, 'b3');
  await writeFile(gate, '');
  const old = new Date(Date.now() - 6_000);
  await utimes(gate, old, old);
  assert.equal(await transaction(dir, 'probe', () => 'done', { timeoutMs: 3_000 }), 'done');
  assert.deepEqual(await readdir(dir), []);
});

test('a transaction lock held by a live process is never recovered: every contender is blocked with the pid named and the lock untouched', async t => {
  const { dir, lock, deadPid } = await lockFixture(t);
  const identity = { pid: process.pid, host: hostname(), processStartedAt: 0, token: 'live-token', acquiredAt: '2026-12-15T10:00:00.000Z' };
  await writeFile(lock, JSON.stringify(identity));
  let recovered = 0;
  let freshProbes = 0;
  const probe = { ownerStatus(holder, opts) {
    if (opts?.fresh) freshProbes++;
    return ownerStatus(holder, opts);
  } };
  const contenders = await Promise.allSettled([1, 2, 3].map(() => transaction(dir, 'probe', () => assert.fail('不该进去'), { probe, timeoutMs: 250, onRecovered: () => recovered++ })));
  const named = new RegExp(`Transaction lock is blocked: .*probe\\.lock; its holder is live or unconfirmed: pid ${process.pid}@${hostname()}，2026-12-15T10:00:00.000Z 起（live-or-reused）`);
  for (const contender of contenders) {
    assert.equal(contender.status, 'rejected', 'a contender must not get in');
    assert.match(contender.reason.message, named, 'the blocked error names the live pid');
  }
  assert.equal(recovered, 0);
  assert.equal(freshProbes, 0, 'routine contention must not trigger fresh process queries');
  assert.equal(await readFile(lock, 'utf8'), JSON.stringify(identity), 'a live lock is not touched, not one byte');
  assert.ok(!existsSync(lock + '.recover'), 'no recovery was even attempted');
  // 读不出来的锁（写了一半）、别的机器上的持有者：确认不了，同样不碰，超时照样报阻塞
  await writeFile(lock, '{ not json');
  await assert.rejects(transaction(dir, 'probe', () => assert.fail('不该进去'), { timeoutMs: 250 }), /Transaction lock is blocked: .*读不出持有者/);
  assert.equal(await readFile(lock, 'utf8'), '{ not json');
  await writeFile(lock, JSON.stringify({ pid: 4242, host: 'another-host', processStartedAt: 0, token: 'elsewhere' }));
  await assert.rejects(transaction(dir, 'probe', () => assert.fail('不该进去'), { timeoutMs: 250 }), /pid 4242@another-host（unknown）/);
  assert.equal(JSON.parse(await readFile(lock, 'utf8')).token, 'elsewhere');
  // 只动这一把锁：别的名字的死锁不受影响
  await unlink(lock);
  await writeFile(join(dir, 'other.lock'), JSON.stringify({ pid: deadPid(), host: hostname(), token: 'other-stale' }));
  await transaction(dir, 'probe', () => {});
  assert.ok(existsSync(join(dir, 'other.lock')));
});

test('a lock whose pid was reused by a later process is recovered; a holder whose start time still matches is never touched', async t => {
  // 2026-12-15：scheduler.lock 的持有者早已退出、pid 被 ApplicationFrameHost.exe 复用，旧规则只看 pid 还在不在，
  // 于是这把锁永远判成「还活着」，10 秒后一律报 Transaction lock is blocked，只能人手删。
  const { dir, lock } = await lockFixture(t);
  const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => live.kill());
  await eventually(() => ownerStatus({ pid: live.pid, host: hostname() }) === 'live-or-reused');
  const longAgo = Date.now() - 3_600_000;
  // 记录里没有 / 没有意义的启动时刻：确认不了是谁，一律按还活着处理（现状不变，不因为多了这个判断而乱收锁）
  assert.equal(ownerStatus({ pid: live.pid, host: hostname() }), 'live-or-reused');
  assert.equal(ownerStatus({ pid: live.pid, host: hostname(), processStartedAt: 0 }), 'live-or-reused');
  // 记录的持有者比现在占着这个 pid 的进程早启动一小时：原来的持有者已经退出，pid 被复用了
  assert.equal(ownerStatus({ pid: live.pid, host: hostname(), processStartedAt: longAgo }), 'dead', 'pid 被复用时仍然判成「还活着」：锁永远收不回，只能人手删');
  // 记录的启动时刻不比现在这个进程晚多少（就是同一个进程）：不判死
  assert.equal(ownerStatus({ pid: live.pid, host: hostname(), processStartedAt: Date.now() }), 'live-or-reused');
  // 自己的 pid：启动时刻对得上不判死；对不上（上一个同号进程写的）判死
  assert.equal(ownerStatus({ pid: process.pid, host: hostname(), processStartedAt: Math.round(performance.timeOrigin) }), 'live-or-reused');
  assert.equal(ownerStatus({ pid: process.pid, host: hostname(), processStartedAt: longAgo }), 'dead');

  // 端到端：pid 被复用的锁自动收回，事务照常跑完，不留残余
  await writeFile(lock, JSON.stringify({ pid: live.pid, host: hostname(), processStartedAt: longAgo, token: 'reused', acquiredAt: new Date().toISOString() }));
  const seen = [];
  assert.equal(await transaction(dir, 'probe', () => 'done', { onRecovered: info => seen.push(info.holder.token), timeoutMs: 3_000 }), 'done');
  assert.deepEqual(seen, ['reused']);
  assert.deepEqual(await readdir(dir), []);

  // 自己写的锁（启动时刻对得上）永远不收回：竞争者阻塞并点名，锁一个字节都不动
  const mine = { pid: process.pid, host: hostname(), processStartedAt: Math.round(performance.timeOrigin), token: 'mine', acquiredAt: new Date().toISOString() };
  await writeFile(lock, JSON.stringify(mine));
  await assert.rejects(transaction(dir, 'probe', () => assert.fail('不该进去'), { timeoutMs: 250 }), /Transaction lock is blocked/);
  assert.equal(await readFile(lock, 'utf8'), JSON.stringify(mine));
});

test('gate mode: stale, blocked or missing local reports stop remote runs; business failures do not', async () => {
  // 修复新加的导出：基线上没有，在用例体里取；取不到就是这条用例失败（不是整个文件加载失败）
  const aggregate = await import('../../testing/aggregate.mjs');
  assert.ok(typeof aggregate.earlyExitReason === 'function', 'aggregate.mjs 没有导出 earlyExitReason：本机 runner 过期 / 被挡 / 没报告时让测试服那几段提前结束的判断还没有实现（以前只有用例失败才早退，2026-12-14 两台测试服空跑了 37 分钟）');
  const { earlyExitReason } = aggregate;
  const report = (status, extra = {}) => JSON.stringify({ status, phases: [], ...extra });
  // 本机 runner 坏了：过期、被挡、没给出报告（退出码在 exitCode 或 code 里都认）都早退，原因里带着报告自己写的原因
  assert.match(earlyExitReason({ stdout: report('stale', { error: '排队等了 49 分钟之后工作区已经变了：指纹 a → b；HEAD 没动' }), exitCode: 3 }, 'local'),
    /本机 runner 没有跑完（stale：排队等了 49 分钟之后工作区已经变了：指纹 a → b；HEAD 没动），这一段提前结束/);
  assert.match(earlyExitReason({ stdout: report('blocked', { error: 'Lease x is blocked; managed command cleanup needs confirmation' }), exitCode: 2 }, 'local'), /没有跑完（blocked：Lease x is blocked/);
  assert.match(earlyExitReason({ stdout: report('blocked'), exitCode: 2 }, 'local'), /没有跑完（blocked（报告里没有写原因））/);
  assert.match(earlyExitReason({ stdout: '', stderr: 'SyntaxError: boom', code: 1 }, 'local'), /没有跑完（没有给出报告（退出码 1））/);
  assert.match(earlyExitReason({ stdout: '', code: null, signal: 'SIGTERM' }, 'local'), /没有给出报告（退出码 没有）/);
  assert.equal(earlyExitReason(null, 'local'), null);
  // 通过和用例失败都是已完成的结果。
  assert.equal(earlyExitReason({ stdout: report('passed'), exitCode: 0 }, 'local'), null);
  assert.equal(earlyExitReason({ stdout: report('failed'), exitCode: 1 }, 'local'), null);
  // 单台测试服故障改派未完成的工作，其他测试服照常完成。
  assert.equal(earlyExitReason({ stdout: report('stale'), exitCode: 3 }, '测试服1'), null);
  assert.equal(earlyExitReason({ stdout: report('failed'), exitCode: 1 }, '测试服1'), null);
  assert.equal(aggregate.isBrokenRun({ code: 3, stdout: report('stale') }), true);
  assert.equal(aggregate.isBrokenRun({ exitCode: 255, stdout: '', transportError: true }), true);
  assert.equal(aggregate.isBrokenRun({ code: 1, stdout: report('failed') }), false);
  assert.equal(aggregate.isBrokenRun({ exitCode: 0, stdout: report('passed') }), false);
});

test('describeBrokenLocal tells a report with a status from a runner that gave no report at all, instead of passing off stderr as the cause', () => {
  // 有报告、报告里写了原因：原样带出来
  const stale = judgeRun({ stdout: JSON.stringify({ status: 'stale', error: '排队等了 49 分钟之后工作区已经变了' }), exitCode: 3 }, false);
  assert.equal(describeBrokenLocal(stale, { stderr: 'Queued for the machine test slot\n' }), '本机 runner 没有跑起来：排队等了 49 分钟之后工作区已经变了');
  // 有报告、没写原因：说状态，指向报告（基线上退回去拿标准错误的最后一行当原因：「Queued for the machine test slot」就是这么来的）
  const silent = judgeRun({ stdout: JSON.stringify({ status: 'stale', reportPath: 'D:/r/report.json', phases: [] }), exitCode: 3 }, false);
  assert.equal(describeBrokenLocal(silent, { stderr: 'Queued for the machine test slot' }), '本机 runner 没有跑完：状态 stale，报告里没有写原因（报告：D:/r/report.json）');
  // 真的没有报告：退出码、信号、标准错误的最后几行和完整输出的日志路径
  const none = judgeRun({ stdout: '', stderr: 'Running tooling\nError: Cannot find module\n', code: 1, failed: false }, false);
  assert.equal(describeBrokenLocal(none, { stderr: 'Running tooling\nError: Cannot find module\n', code: 1 }, { log: 'D:/r/local-stderr.log' }),
    '本机 runner 没有给出报告：Error: Cannot find module（退出码 1；标准错误的最后几行：Running tooling；完整输出见 D:/r/local-stderr.log）');
  assert.equal(describeBrokenLocal(none, { stderr: '', code: null, signal: 'SIGTERM' }, { log: 'L' }), '本机 runner 没有给出报告：（退出码 没有，信号 SIGTERM；标准错误的最后几行：没有输出；完整输出见 L）');
});

/** 临时仓库 + 隔离的 agent 运行时：一份未提交的 server 改动让计划里有一个要拿租约的阶段（server-typecheck）。替身命令不需要：这里不会跑到阶段 */
async function queueFixture(t) {
  // 不登记收尾钩子：调用它的用例自己按顺序登记（先放开租约、恢复环境变量，最后才结束子进程、删目录）
  const { root: base, children } = await makeScratch(join(tmpdir(), 'ai', '20261215', 'verify-retry'));
  const root = join(base, 'repo');
  await mkdir(root);
  git(root, ['init', '-qb', 'main']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['config', 'user.email', 'fixture@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  const put = async (path, data) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), data);
  };
  await put('.gitignore', 'node_modules/\n');
  await put('docs/说明.md', '# 基线\n');
  await put('game-server/src/admin.ts', 'export const admin = 1;\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'fixture baseline']);
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  await writeFile(join(root, 'game-server', 'src', 'admin.ts'), 'export const admin = 2;\n');
  // runner 用隔离的运行时目录排自己的队，也不继承外层 verify:selftest 的租约
  const env = { ...process.env, XIAOWANG_AGENT_RUNTIME: join(base, 'machine') };
  delete env.XIAOWANG_HEAVY_LEASE;
  return { base, root, runtime: join(base, 'machine'), env, children, runner: fileURLToPath(new URL('../../testing/runner.mjs', import.meta.url)) };
}

test('a local runner that went stale while waiting in the machine queue reports the real cause instead of "gave no report: Queued for the machine test slot"', { timeout: 180_000 }, async t => {
  const f = await queueFixture(t);
  // 收尾顺序（2026-12-18）：先放开夹具占着的租约，再恢复环境变量，最后才结束 runner 子进程、删临时目录。
  // 以前「删目录」排在最前面：用例失败、runner 还活着时它删不掉（runner 的工作目录在里面），一抛错后面的钩子都不执行，
  // 租约没人放开，runner 在队列里一直等，测试进程跟着不退出
  let release;
  let held;
  t.after(async () => { release?.(); await held?.catch(() => {}); });
  // 测试进程自己占住隔离运行时里的重任务租约，让 runner 排队；排队期间改工作区，再放开租约（2026-12-14 本机排队 49 分钟后的情形）
  const previous = { runtime: process.env.XIAOWANG_AGENT_RUNTIME, lease: process.env.XIAOWANG_HEAVY_LEASE };
  process.env.XIAOWANG_AGENT_RUNTIME = f.runtime;
  delete process.env.XIAOWANG_HEAVY_LEASE;
  t.after(() => {
    for (const [name, value] of [['XIAOWANG_AGENT_RUNTIME', previous.runtime], ['XIAOWANG_HEAVY_LEASE', previous.lease]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  t.after(() => cleanup(f.base, f.children));
  held = withHeavyLease(() => new Promise(resolve => { release = resolve; }), { taskId: 'fixture-holder' });
  const child = spawn(process.execPath, [f.runner, '--json'], { cwd: f.root, env: f.env, windowsHide: true });
  f.children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  // 等它真的排上队（进度行到了再说：队列里有了条目和 stderr 收到那一行之间有一点时间差）
  const start = Date.now();
  while (!/Queued for the machine test slot/.test(stderr)) {
    // 防挂死的上限，不是产品时限：测试服1 上并行跑时 runner 排上队要十几秒，2026-12-18 从 20 秒放宽到 60 秒
    if (Date.now() - start > 60_000) throw new Error('Timed out waiting for the runner to queue: ' + stderr);
    await wait(40);
  }
  assert.equal((await queueStatus()).queue.length, 1);
  await writeFile(join(f.root, 'docs', '说明.md'), '# 验证运行期间被改了\n');
  release();
  await held;
  const code = await done;
  assert.equal(code, 3, stderr + stdout);
  const report = JSON.parse(stdout);
  assert.equal(report.status, 'stale');
  // 基线上过期不写原因（error 没有），分发脚本只好拿标准错误的最后一行「Queued for the machine test slot」冒充原因
  assert.ok(typeof report.error === 'string' && report.error.length > 20, 'a stale run must write its real cause into report.error');
  assert.match(report.error, /排队等了 \d+(?:\.\d+)? 秒之后工作区已经变了：指纹 [0-9a-f]{12} → [0-9a-f]{12}/);
  assert.match(report.error, /HEAD 没动（[0-9a-f]{8}）/);
  assert.match(report.error, /未提交的改动：[^；]*docs[\\/]说明\.md/);
  assert.match(report.error, /验证运行期间不要改工作区/);
  assert.ok(report.queueWaitMs > 0);
  assert.deepEqual(report.phases, [], 'nothing ran');
  assert.doesNotMatch(report.error, /Queued for the machine test slot/);
  // 有报告就用报告里的原因
  assert.equal(describeBrokenLocal(judgeRun({ stdout, exitCode: code }, false), { stderr }), '本机 runner 没有跑起来：' + report.error);
});

// 这是防挂死的上限，不是产品时限：测试服比开发机慢 3–5 倍（本机约 10 秒，测试服1 超过 30 秒），和 regression-gate 的用例取同一档
