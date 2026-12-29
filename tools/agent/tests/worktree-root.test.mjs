// 任务工作区收口到主检出的 .worktrees/（2026-12-21 用户定）：
// 主检出里只放行 <主检出>/.worktrees/ 这一个根目录，放行的前提是它已被 Git 忽略；新工作区不弄脏主检出的 status；
// main 和 preview 是常驻的分支工作区；其他未登记工作区仍出现在诊断中。
// 这一份是「修 bug」类的自测：顶层只静态 import 基线上就有的导出（整份命名空间），修复新加的导出在用例体里取，拿不到就断言失败。
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as state from '../state.mjs';
import * as tasks from '../tasks.mjs';

const tempBase = join(tmpdir(), 'ai', '20261221', 'worktree-root');
const { canonicalPath, exists, git } = state;

/** 重任务租约与任务注册表在隔离的 XIAOWANG_AGENT_RUNTIME 下；XIAOWANG_WORKTREE_ROOT 不参与，钉的是默认值 */
async function scratch(t) {
  await mkdir(tempBase, { recursive: true });
  const root = await mkdtemp(join(tempBase, 'run-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {}));
  const runtime = join(root, 'machine');
  const isolated = { XIAOWANG_AGENT_RUNTIME: runtime, XIAOWANG_HEAVY_LEASE: undefined, XIAOWANG_WORKTREE_ROOT: undefined };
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

/** 每个临时仓库自己的身份和关闭签名的配置，不动全局 git config */
const identity = (name, email) => `\n[user]\n\tname = ${name}\n\temail = ${email}\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n`;

/** 一个带 bare 远端的仓库：src/a.ts，origin/main 已建好；gitignore 是提交进去的 .gitignore 内容，不给就没有这个文件 */
async function remoteFixture(root, gitignore) {
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  git(root, ['init', '--bare', '-q', '-b', 'main', remote]);
  await mkdir(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  appendFileSync(join(repo, '.git', 'config'), identity('Fixture', 'fixture@example.invalid'));
  await mkdir(join(repo, 'src'));
  await writeFile(join(repo, 'src', 'a.ts'), 'a\n');
  if (gitignore) await writeFile(join(repo, '.gitignore'), gitignore);
  git(repo, ['add', '--', '.']);
  git(repo, ['commit', '-q', '-m', 'Base']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', '-u', 'origin', 'main']);
  return { repo, base: git(repo, ['rev-parse', 'HEAD']).trim() };
}

test('the default worktree root is <primary checkout>/.worktrees, also when asked from a linked worktree', async t => {
  const { root } = await scratch(t);
  const { repo, base } = await remoteFixture(root, '.worktrees/\n');
  assert.equal(typeof state.primaryCheckout, 'function', 'state.primaryCheckout is missing: the default root is still the fixed directory outside the repository');
  assert.equal(canonicalPath(state.primaryCheckout(repo)), canonicalPath(repo));
  assert.equal(canonicalPath(state.defaultWorktreeRoot(repo)), canonicalPath(join(repo, '.worktrees')));
  // 在 linked worktree 里问，得到的仍是主检出的 .worktrees
  git(repo, ['worktree', 'add', '-q', '--detach', join(root, 'linked'), base]);
  assert.equal(canonicalPath(state.primaryCheckout(join(root, 'linked'))), canonicalPath(repo));
  assert.equal(canonicalPath(state.defaultWorktreeRoot(join(root, 'linked'))), canonicalPath(join(repo, '.worktrees')));
  assert.equal(canonicalPath(tasks.defaultWorktreePath('bug-20261221-abcd1234', repo)), canonicalPath(join(repo, '.worktrees', 'bug-20261221-abcd1234')));
});

test('a named Bug in .worktrees is pushed to its own branch and cleaned without merging to main or deleting the branch', async t => {
  const { root } = await scratch(t);
  const { repo, base } = await remoteFixture(root, '.worktrees/\n');
  // 先只算路径：默认路径还在仓库之外时，这一步就断言失败，不会在真实的 D:\.worktrees 下建出东西
  assert.equal(canonicalPath(tasks.defaultWorktreePath('bug-20261221-abcd1234', repo)), canonicalPath(join(repo, '.worktrees', 'bug-20261221-abcd1234')));
  const task = await tasks.newTask(repo, { kind: 'bug', title: '收口' });
  assert.equal(canonicalPath(task.worktreePath), canonicalPath(join(repo, '.worktrees', task.taskId)));
  assert.equal(git(task.worktreePath, ['rev-parse', 'HEAD']).trim(), base);
  assert.equal(git(task.worktreePath, ['status', '--porcelain']).trim(), '');
  assert.equal(git(repo, ['status', '--porcelain']).trim(), '', '.worktrees/ is ignored, so the primary checkout stays clean');
  assert.equal(task.branch, `fix/${task.taskId}`);
  assert.equal(git(task.worktreePath, ['branch', '--show-current']).trim(), task.branch);
  await writeFile(join(task.worktreePath, 'src', 'a.ts'), 'fixed\n');
  git(task.worktreePath, ['commit', '-qam', 'Bug fix']);
  const sourceSha = git(task.worktreePath, ['rev-parse', 'HEAD']).trim();
  assert.equal((await tasks.cleanTask(repo, task.taskId, false)).cleanable, true, 'unmerged branch is cleanable once apply pushes it');
  assert.equal(git(repo, ['ls-remote', 'origin', `refs/heads/${task.branch}`]).trim(), '', 'dry-run does not push');

  const jobsRoot = join(state.repoContext(repo).runtime, 'jobs');
  const jobId = 'job-remote-only';
  const jobDirectory = join(jobsRoot, jobId);
  await mkdir(jobDirectory, { recursive: true });
  const jobState = join(jobDirectory, 'state.json');
  const job = { jobId, workspace: { root: task.worktreePath }, mode: 'remote', status: 'RUNNING', supervisor: state.owner() };
  await writeFile(jobState, JSON.stringify(job));
  const busy = await tasks.cleanTask(repo, task.taskId, false);
  assert.deepEqual(busy.jobs, [jobId]);
  assert.equal(busy.lease, null);
  assert.equal(busy.cleanable, false);
  await assert.rejects(tasks.cleanTask(repo, task.taskId, true), /cleanup is blocked/);
  assert.equal(git(repo, ['ls-remote', 'origin', `refs/heads/${task.branch}`]).trim(), '', 'cleanup blocked by active jobs never pushes');
  assert.equal(git(task.worktreePath, ['rev-parse', 'HEAD']).trim(), sourceSha, 'cleanup blocked by active jobs never commits');
  await writeFile(jobState, JSON.stringify({ ...job, status: 'PASS' }));

  const elsewhere = join(root, 'escaped');
  await rename(task.worktreePath, elsewhere);
  await symlink(elsewhere, task.worktreePath, 'junction');
  await assert.rejects(tasks.cleanTask(repo, task.taskId, true), /outside the managed primary checkout directory/);
  assert.equal(await exists(join(elsewhere, 'src', 'a.ts')), true);
  await unlink(task.worktreePath);
  await rename(elsewhere, task.worktreePath);
  await tasks.edit(repo, records => { records[0].worktreePath = repo; });
  await assert.rejects(tasks.cleanTask(repo, task.taskId, true), /without matching ownership/);
  await tasks.edit(repo, records => { records[0].worktreePath = task.worktreePath; });

  assert.equal((await tasks.cleanTask(repo, task.taskId, true)).applied, true);
  assert.equal(await exists(task.worktreePath), false);
  assert.equal(git(repo, ['rev-parse', task.branch]).trim(), sourceSha);
  assert.equal(git(repo, ['ls-remote', 'origin', `refs/heads/${task.branch}`]).split(/\s+/)[0], sourceSha, 'branch pushed to origin and kept');
});

test('inside the primary checkout a task worktree is only allowed under .worktrees/, and only once that directory is git-ignored', async t => {
  const { root } = await scratch(t);
  const { repo } = await remoteFixture(root);
  await assert.rejects(tasks.newTask(repo, { kind: 'bug', title: '甲', worktreePath: join(repo, 'elsewhere', 'a') }), /must be outside the primary checkout/);
  await assert.rejects(tasks.newTask(repo, { kind: 'bug', title: '乙', worktreePath: join(repo, '.worktrees', 'b') }), /must be git-ignored/);
  // 忽略以后根目录自己也不能当工作区
  await writeFile(join(repo, '.gitignore'), '.worktrees/\n');
  await assert.rejects(tasks.newTask(repo, { kind: 'bug', title: '丙', worktreePath: join(repo, '.worktrees') }), /must be outside the primary checkout/);
  assert.equal(await exists(join(repo, '.worktrees')), false);
  assert.equal(await exists(join(repo, 'elsewhere')), false);
});

test('linked main is a standing worktree while preview is an ordinary worktree after preview constraints were removed; unrelated worktrees remain visible and allow claims', async t => {
  const { root } = await scratch(t);
  const { repo, base } = await remoteFixture(root, '.worktrees/\n');
  assert.equal(typeof tasks.standingWorktrees, 'function', 'tasks.standingWorktrees is missing: every worktree that belongs to no task still counts as unregistered');
  git(repo, ['switch', '--detach', base]);
  git(repo, ['branch', 'preview', base]);
  const mainStanding = join(repo, '.worktrees', 'main');
  const previewPlain = join(repo, '.worktrees', 'preview');
  git(repo, ['worktree', 'add', '-q', mainStanding, 'main']);
  git(repo, ['worktree', 'add', '-q', previewPlain, 'preview']);
  assert.deepEqual(tasks.standingWorktrees(repo).map(canonicalPath).sort(), [canonicalPath(mainStanding)]);
  // preview 不再是特殊常驻分支：它算普通未登记工作区，且不再受特殊分支豁免
  assert.deepEqual((await tasks.unregisteredWorktrees(repo)).map(canonicalPath).sort(), [canonicalPath(previewPlain)]);
  const task = await tasks.newTask(repo, { kind: 'bug', title: '不受影响' });
  assert.equal(canonicalPath(task.worktreePath), canonicalPath(join(repo, '.worktrees', task.taskId)));
  git(repo, ['worktree', 'add', '-q', '-b', 'docs/other', join(repo, '.worktrees', 'other'), base]);
  assert.deepEqual((await tasks.unregisteredWorktrees(repo)).map(canonicalPath).sort(), [canonicalPath(join(repo, '.worktrees', 'other')), canonicalPath(previewPlain)].sort());
  const next = await tasks.newTask(repo, { kind: 'bug', title: '正常领取' });
  assert.equal(next.status, 'running');
  await assert.rejects(tasks.newTask(repo, { kind: 'bug', title: '路径冲突', worktreePath: join(repo, '.worktrees', 'other', 'child') }), /independent of linked worktrees/);
  git(repo, ['branch', 'fix/existing-bug', base]);
  await assert.rejects(tasks.newTask(repo, { kind: 'bug', title: '分支冲突', taskId: 'existing-bug', apply: false }), /Task branch already exists/);
});

test('repoContext runtime lives in machine runtime dir, never in .git, and is shared by worktrees of the same repo', async t => {
  const { root } = await scratch(t);
  const repo = join(root, 'repo');
  await mkdir(repo, { recursive: true });
  git(repo, ['init', '-qb', 'main']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  await writeFile(join(repo, 'README.md'), 'hi\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-qm', 'init']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', git(repo, ['rev-parse', 'HEAD']).trim()]);
  const ctx = state.repoContext(repo);
  assert.ok(typeof state.repoRuntimeForGitDir === 'function');
  assert.equal(canonicalPath(ctx.runtime), canonicalPath(state.repoRuntimeForGitDir(ctx.gitRoot)));
  assert.ok(!canonicalPath(ctx.runtime).includes('/.git'), `runtime must not be inside .git: ${ctx.runtime}`);
  assert.ok(canonicalPath(ctx.runtime).startsWith(canonicalPath(process.env.XIAOWANG_AGENT_RUNTIME)), 'runtime isolated under XIAOWANG_AGENT_RUNTIME');
  const wt = join(root, 'wt');
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/rt-test', wt, 'main']);
  assert.equal(canonicalPath(state.repoContext(wt).runtime), canonicalPath(ctx.runtime), 'all worktrees of same repo share one runtime root');
  const otherRepo = join(root, 'other-repo');
  await mkdir(otherRepo, { recursive: true });
  git(otherRepo, ['init', '-qb', 'main']);
  assert.notEqual(canonicalPath(state.repoContext(otherRepo).runtime), canonicalPath(ctx.runtime), 'different repos get different runtime dirs');
});
