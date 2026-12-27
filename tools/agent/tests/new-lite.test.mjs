// B⑦：agent:new 轻量 --name 快建、本地 main 优先基点、创建即自动装依赖（及 --no-deps / deps:false 跳过）的自测。
// 不跑测试套件本体；本文件由受管 tooling 入口（TestHub）执行。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalPath, git } from '../state.mjs';
import { adoptTask, cleanTask, listTasks, newTask, readTask } from '../tasks.mjs';
import { scratch } from './support/scratch.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const tempBase = join(tmpdir(), 'ai', '20261227', 'agent-new-lite');
const identity = (name, email) => `\n[user]\n\tname = ${name}\n\temail = ${email}\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n`;

async function fixture(t) {
  const { root } = await scratch(t, { base: tempBase });
  const runtime = join(root, 'machine');
  const previous = Object.fromEntries(
    ['XIAOWANG_AGENT_RUNTIME', 'XIAOWANG_HEAVY_LEASE', 'XIAOWANG_WORKTREE_ROOT'].map(key => [key, process.env[key]]),
  );
  process.env.XIAOWANG_AGENT_RUNTIME = runtime;
  delete process.env.XIAOWANG_HEAVY_LEASE;
  process.env.XIAOWANG_WORKTREE_ROOT = join(root, 'default-worktrees');
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const remote = join(root, 'remote.git');
  git(root, ['init', '--bare', '-q', '-b', 'main', remote]);
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'docs'), { recursive: true });
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  appendFileSync(join(repo, '.git', 'config'), identity('Fixture', 'fixture@example.invalid'));
  writeFileSync(join(repo, 'docs', '46-plan.md'), '# 46 plan\n');
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n.worktrees/\n');
  git(repo, ['add', '--', '.']);
  git(repo, ['commit', '-q', '-m', 'Base']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', '-u', 'origin', 'main']);
  return { root, repo, remote, runtime, base: git(repo, ['rev-parse', 'HEAD']).trim() };
}

function advanceRemote(root, remote, file, content) {
  const other = join(root, 'other-' + file.replace(/[^a-z0-9]/gi, '-'));
  git(root, ['clone', '-q', remote, other]);
  appendFileSync(join(other, '.git', 'config'), identity('Upstream', 'upstream@example.invalid'));
  writeFileSync(join(other, file), content);
  git(other, ['add', '--', file]);
  git(other, ['commit', '-q', '-m', 'Upstream ' + file]);
  git(other, ['push', '-q', 'origin', 'main']);
  return git(other, ['rev-parse', 'HEAD']).trim();
}

function cliRun(args, cwd, runtime) {
  const env = { ...process.env };
  if (runtime) env.XIAOWANG_AGENT_RUNTIME = runtime;
  delete env.XIAOWANG_HEAVY_LEASE;
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 120_000,
  });
  const text = result.stdout.trim();
  return { code: result.status, stderr: result.stderr.trim(), json: text.startsWith('{') ? JSON.parse(text) : undefined };
}

const worktreeCount = repo => git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter(line => line.startsWith('worktree ')).length;

test('mainBase prefers local main when ahead of or equal to origin/main (even after fetch), and origin/main when local is behind or missing', async t => {
  const f = await fixture(t);
  const may = new Date('2026-05-06T10:00:00+08:00');

  // 1. 本地 main 与 origin/main 相等：本地 main
  const equal = await newTask(f.repo, { kind: 'bug', title: 'equal', taskId: 'base-equal', worktreePath: join(f.root, 'wt-equal'), deps: false });
  assert.equal(equal.baseSource, 'local main');
  assert.equal(equal.baseSha, f.base);

  // 2. 本地 main 有未推送提交，origin/main 仍是旧提交：fetch 成功后仍用本地 main
  git(f.repo, ['commit', '--allow-empty', '-qm', 'Unpushed local main commit']);
  const localAhead = git(f.repo, ['rev-parse', 'refs/heads/main']).trim();
  assert.notEqual(localAhead, git(f.repo, ['rev-parse', 'refs/remotes/origin/main']).trim());
  const aheadLite = await newTask(f.repo, { name: 'ahead-base', worktreePath: join(f.root, 'wt-ahead'), deps: false, date: may });
  assert.equal(aheadLite.baseSource, 'local main');
  assert.equal(aheadLite.baseSha, localAhead);
  assert.equal(git(aheadLite.worktreePath, ['rev-parse', 'HEAD']).trim(), localAhead, 'worktree contains the unpushed local main commit');
  const aheadPlan = await newTask(f.repo, { plan: 'docs/46-plan.md', worktreePath: join(f.root, 'wt-plan'), deps: false, date: may });
  assert.equal(aheadPlan.baseSource, 'local main');
  assert.equal(aheadPlan.baseSha, localAhead, '--plan flow uses the same local-first base rule');

  // 3. 另一个干净克隆里本地 main 落后远端：fetch 后取 origin/main
  const g = await fixture(t);
  const upstream = advanceRemote(g.root, g.remote, 'src/upstream.ts', 'export const up = 1;\n');
  const behind = await newTask(g.repo, { name: 'behind-base', worktreePath: join(g.root, 'wt-behind'), deps: false });
  assert.equal(behind.baseSource, 'origin/main');
  assert.equal(behind.baseSha, upstream);
  assert.notEqual(behind.baseSha, git(g.repo, ['rev-parse', 'refs/heads/main']).trim());

  // 4. fetch 失败（远端地址失效）且本地 main 落后缓存的 origin/main：退回 cached origin/main
  git(g.repo, ['remote', 'set-url', 'origin', join(g.root, 'missing-remote.git')]);
  const cached = await newTask(g.repo, { name: 'cached-base', worktreePath: join(g.root, 'wt-cached'), deps: false });
  assert.equal(cached.baseSource, 'cached origin/main');
  assert.equal(cached.baseSha, upstream);

  // 5. 本地 refs/heads/main 不存在、origin/main 存在：退回 origin/main
  const h = await fixture(t);
  git(h.repo, ['update-ref', '-d', 'refs/heads/main']);
  const noLocal = await newTask(h.repo, { name: 'no-local-main', worktreePath: join(h.root, 'wt-nolocal'), deps: false, apply: true });
  assert.equal(noLocal.baseSha, h.base);
  assert.equal(noLocal.baseSource, 'origin/main');
});

test('--name creates a lightweight Feat without a plan document and runs real installDeps by default in-process', async t => {
  const f = await fixture(t);
  const task = await newTask(f.repo, { name: 'agent-lite', worktreePath: join(f.root, 'wt-lite') });
  assert.equal(task.kind, 'feat');
  assert.equal(task.status, 'running');
  assert.match(task.branch, /^feat\/[0-9]{6}-agent-lite$/);
  assert.equal(task.planNo, null);
  assert.equal(task.planPath, null);
  assert.equal(task.taskId, task.branch.replace('/', '-'));
  assert.equal(task.title, task.taskId);
  assert.equal(task.baseSha, f.base);
  assert.equal(task.baseSource, 'local main');
  assert.deepEqual(task.permissions, { main: false });
  assert.ok(existsSync(join(task.worktreePath, '.git')));
  assert.equal(git(task.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), task.branch);
  // 默认调用真实 installDeps（无锁文件的夹具不会触发 npm ci），结果写回返回 JSON 与任务记录
  assert.ok(task.deps && Array.isArray(task.deps.projects), 'auto deps result is returned in deps field');
  assert.deepEqual((await readTask(f.repo, task.taskId)).deps, task.deps);

  // 分支名不会被当成编号方案，也不与编号方案分支相互误配
  const plan = await newTask(f.repo, { plan: 'docs/46-plan.md', worktreePath: join(f.root, 'wt-plan'), deps: false });
  assert.notEqual(plan.branch, task.branch);
  assert.equal(plan.planNo, 46);
  assert.equal(worktreeCount(f.repo), 3);
});

test('newTask default calls injectable installDepsFn, skips it for deps:false (--no-deps) and dry-run', async t => {
  const f = await fixture(t);
  const calls = [];
  const installDepsFn = async (cwd, taskId, options) => {
    calls.push({ cwd, taskId, options });
    return { projects: ['.'], mocked: true, taskId };
  };
  const created = await newTask(f.repo, { name: 'auto-deps', worktreePath: join(f.root, 'wt-auto'), installDepsFn });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].taskId, created.taskId);
  assert.deepEqual(calls[0].options, { apply: true });
  assert.deepEqual(created.deps, { projects: ['.'], mocked: true, taskId: created.taskId });

  const skipped = await newTask(f.repo, { name: 'skip-deps', worktreePath: join(f.root, 'wt-skip'), installDepsFn, deps: false });
  assert.equal(calls.length, 1, 'deps:false (--no-deps) never calls installDepsFn');
  assert.equal(skipped.deps, undefined);
  assert.equal((await readTask(f.repo, skipped.taskId)).deps, undefined);

  const dry = await newTask(f.repo, { name: 'dry-deps', worktreePath: join(f.root, 'wt-dry'), installDepsFn, apply: false });
  assert.equal(dry.dryRun, true);
  assert.equal(calls.length, 1, 'dry-run (apply:false) never installs dependencies');
  assert.equal(existsSync(join(f.root, 'wt-dry')), false);

  const bug = await newTask(f.repo, { kind: 'bug', title: '自动依赖 Bug', worktreePath: join(f.root, 'wt-bug'), installDepsFn });
  assert.equal(calls.length, 2, 'Bug creation through newTask also defaults to installDeps');
  assert.equal(calls[1].taskId, bug.taskId);
});

test('newTask auto installDeps runs the real dependency setup without a second agent:deps invocation', async t => {
  const f = await fixture(t);
  writeFileSync(join(f.repo, 'package-lock.json'), '{"name":"fixture","lockfileVersion":3,"packages":{}}\n');
  git(f.repo, ['add', '--', 'package-lock.json']);
  git(f.repo, ['commit', '-qm', 'Add root lockfile']);
  git(f.repo, ['push', '-q', 'origin', 'main']);

  const log = join(f.root, 'npm.log');
  const fakeNpm = join(f.root, 'fake-npm.mjs');
  writeFileSync(fakeNpm, [
    "import { appendFileSync, mkdirSync } from 'node:fs';",
    "const [cmd, ...flags] = process.argv.slice(2);",
    "if (cmd !== 'ci' || !flags.includes('--offline') || process.env.XIAOWANG_HEAVY_LEASE) process.exit(5);",
    "mkdirSync('node_modules');",
    `appendFileSync(${JSON.stringify(log)}, process.cwd() + '\\n');`,
  ].join('\n'));
  const previousNpm = process.env.npm_execpath;
  process.env.npm_execpath = fakeNpm;
  t.after(() => {
    if (previousNpm === undefined) delete process.env.npm_execpath;
    else process.env.npm_execpath = previousNpm;
  });

  const task = await newTask(f.repo, { name: 'real-deps' });
  assert.equal(existsSync(join(task.worktreePath, 'node_modules')), true, 'node_modules installed without running agent:deps');
  assert.ok(task.deps.projects.includes('.'));
  const installedDirs = readFileSync(log, 'utf8').trim().split('\n').map(canonicalPath);
  assert.deepEqual(installedDirs, [canonicalPath(task.worktreePath)]);
});

test('--name is idempotent across months, concurrent claims, lost registry and cleaned reopen without branch clashes', async t => {
  const f = await fixture(t);
  const installDepsFn = async (_cwd, taskId) => ({ projects: [], taskId });
  const may = new Date('2026-05-06T10:00:00+08:00');
  const december = new Date('2026-12-11T10:00:00+08:00');
  const opts = { name: 'idem', worktreePath: join(f.root, 'wt-idem'), date: may, installDepsFn };

  const first = await newTask(f.repo, opts);
  assert.equal(first.branch, 'feat/202605-idem');
  assert.equal(first.taskId, 'feat-202605-idem');

  // 跨月同名重跑：幂等恢复同一活动工作区/分支/基线，不报错、不新建
  const again = await newTask(f.repo, { ...opts, worktreePath: join(f.root, 'wt-idem-again'), date: december, agent: 'another' });
  assert.equal(again.resumed, true);
  assert.equal(again.taskId, first.taskId);
  assert.equal(again.branch, first.branch);
  assert.equal(canonicalPath(again.worktreePath), canonicalPath(first.worktreePath));
  assert.equal(again.baseSha, first.baseSha);
  assert.equal(existsSync(join(f.root, 'wt-idem-again')), false);
  assert.equal(worktreeCount(f.repo), 2);

  // 并发同名领取：一个创建、一个恢复，注册表只有一条
  const race = await Promise.all([
    newTask(f.repo, { name: 'race-lite', worktreePath: join(f.root, 'wt-race'), installDepsFn }),
    newTask(f.repo, { name: 'race-lite', worktreePath: join(f.root, 'wt-race-2'), installDepsFn }),
  ]);
  assert.equal(race.filter(r => r.resumed).length, 1, 'one concurrent caller resumes the winner');
  assert.equal(race[0].taskId, race[1].taskId);
  assert.equal(worktreeCount(f.repo), 3);
  assert.equal((await listTasks(f.repo)).filter(x => x.branch === race[0].branch).length, 1);

  // 不同 --name 都是 planNo:null，但互不冲突（activePlanTask 不会把 null 互相匹配）
  const other = await newTask(f.repo, { name: 'other-lite', worktreePath: join(f.root, 'wt-other'), installDepsFn });
  assert.notEqual(other.branch, first.branch);
  assert.equal(other.planNo, null);
  assert.equal((await readTask(f.repo, first.taskId)).status, 'running');

  // 清理后同名重开：复用原分支名（含原月份），状态重新 running，基线取新 main
  await cleanTask(f.repo, first.taskId, true);
  assert.equal(existsSync(first.worktreePath), false);
  const reopened = await newTask(f.repo, { ...opts, worktreePath: join(f.root, 'wt-reopen'), installDepsFn });
  assert.equal(reopened.status, 'running');
  assert.equal(reopened.branch, first.branch);
  assert.equal(reopened.taskId, first.taskId);
  assert.ok(reopened.events.some(e => e.status === 'cleaned'));
  await cleanTask(f.repo, reopened.taskId, true);
});

test('--name recovers an existing local or remote-only branch and adoptTask keeps named branches as Feat', async t => {
  const f = await fixture(t);
  const installDepsFn = async () => ({ projects: [] });
  // 本地已有其它月份同名分支、未登记：直接沿用分支名（不 assertNewBranch 报错）
  git(f.repo, ['branch', 'feat/202501-legacy-slug']);
  const fromLocal = await newTask(f.repo, { name: 'legacy-slug', worktreePath: join(f.root, 'wt-legacy'), installDepsFn });
  assert.equal(fromLocal.branch, 'feat/202501-legacy-slug');
  assert.equal(fromLocal.taskId, 'feat-202501-legacy-slug');

  // 只在 origin 上有的同名分支：建跟踪分支复用原名
  git(f.repo, ['push', '-q', 'origin', 'HEAD:refs/heads/feat/202602-remote-slug']);
  git(f.repo, ['fetch', '-q', 'origin']);
  git(f.repo, ['update-ref', '-d', 'refs/heads/feat/202602-remote-slug']);
  const fromRemote = await newTask(f.repo, { name: 'remote-slug', worktreePath: join(f.root, 'wt-remote'), installDepsFn });
  assert.equal(fromRemote.branch, 'feat/202602-remote-slug');
  assert.equal(git(fromRemote.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'feat/202602-remote-slug');

  // 未登记的轻量分支被 adopt：按 Feat 登记，planNo/planPath 为 null，多个轻量任务可并存
  git(f.repo, ['worktree', 'add', '-q', '-b', 'feat/202603-handmade', join(f.root, 'wt-hand'), f.base]);
  const adopted = await adoptTask(f.repo, { worktreePath: join(f.root, 'wt-hand') });
  assert.equal(adopted.kind, 'feat');
  assert.equal(adopted.taskId, 'feat-202603-handmade');
  assert.equal(adopted.planNo, null);
  assert.equal(adopted.planPath, null);
  assert.equal((await listTasks(f.repo)).filter(x => x.kind === 'feat' && x.status === 'running').length, 3);
});

test('agent:new CLI supports --name and --no-deps with --apply, dry-run by default, and rejects bad or conflicting flags', async t => {
  const f = await fixture(t);
  const run = args => cliRun(args, f.repo, f.runtime);

  // 不带 --apply 只预演
  const dry = run(['new', '--name', 'cli-lite']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.json.dryRun, true);
  assert.equal(dry.json.kind, 'feat');
  assert.equal(dry.json.planPath, null);
  assert.equal(dry.json.planNo, null);
  assert.match(dry.json.branch, /^feat\/\d{6}-cli-lite$/);
  assert.ok(dry.json.testAdvice && Array.isArray(dry.json.testAdvice.domains), 'testAdvice attached');
  assert.equal(existsSync(dry.json.worktreePath), false);

  // --apply 默认自动准备依赖（无锁文件夹具走真实 installDeps，很快）
  const applied = run(['new', '--name', 'cli-deps', '--apply']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(applied.json.status, 'running');
  assert.ok(applied.json.deps && Array.isArray(applied.json.deps.projects));

  // --apply --no-deps 跳过依赖
  const noDeps = run(['new', '--name', 'cli-nodeps', '--apply', '--no-deps']);
  assert.equal(noDeps.code, 0, noDeps.stderr);
  assert.equal(noDeps.json.status, 'running');
  assert.equal('deps' in noDeps.json, false);
  assert.equal((await readTask(f.repo, noDeps.json.taskId)).deps, undefined);
  const resumed = run(['new', '--name', 'cli-nodeps', '--apply', '--no-deps']);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(resumed.json.resumed, true);
  assert.equal(resumed.json.taskId, noDeps.json.taskId);

  const refused = [
    ['new', '--name', 'Foo'],
    ['new', '--name', 'a'],
    ['new', '--name', '46'],
    ['new', '--name', 'x'.repeat(42)],
    ['new', '--name', '-bad'],
    ['new', '--name', 'ok-slug', '--plan', 'docs/46-plan.md'],
    ['new', '--name', 'ok-slug', '--bug', '--title', 'x'],
    ['new', 'explicit-id', '--name', 'ok-slug'],
    ['new', '--name', 'ok-slug', '--branch', 'feat/custom'],
  ];
  for (const args of refused) {
    const result = run(args);
    assert.equal(result.code, 2, args.join(' ') + ' -> ' + result.stderr);
    assert.equal(result.json.status, 'blocked');
    assert.equal(result.json.applied, false);
  }
  assert.equal((await listTasks(f.repo)).some(x => x.branch === 'feat/custom'), false);
});
