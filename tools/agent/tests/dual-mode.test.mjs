import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { claimRun, resourceDir, runIdentity } from '../../playwright/run-resources.mjs';
import { queueStatus, withHeavyLease } from '../resources.mjs';
import { canonicalPath, git, owner, readJson, readRegistry, repoRuntimeForGitDir, writeJson, writeRegistry } from '../state.mjs';
import {
  adoptTask, cleanTask, dependencyProjects, dependencyRangesFor, edit, grantMain, installDeps, listTasks, newTask,
  readTask, readTaskForWorkspace, syncTask, taskDetail, unregisteredWorktrees,
} from '../tasks.mjs';
import { discard } from '../../testing/tests/support/discard.mjs';

const tempBase = join(tmpdir(), 'ai', '20261211', 'p46-policy');
const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const resources = new URL('../resources.mjs', import.meta.url).href;
const PLAN = 'docs/46-dual-mode.md';
/** 重任务租约与任务注册表都放在各测试隔离的 XIAOWANG_AGENT_RUNTIME 机器运行时目录里，不写 .git */
async function scratch(t) {
  await mkdir(tempBase, { recursive: true });
  const root = await mkdtemp(join(tempBase, 'run-'));
  // 环境变量要还原回去，所以这一条不能因为目录一时删不掉（例如还有进程占着）而中断后面的收尾
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {}));
  const runtime = join(root, 'machine');
  // 外层 verify 的租约属于另一个调度目录，这里不认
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

/** 每个临时仓库自己的身份和关闭签名的配置，不动全局 git config */
const identity = (name, email) => `\n[user]\n\tname = ${name}\n\temail = ${email}\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n`;

function initRepo(path) {
  mkdirSync(path, { recursive: true });
  git(path, ['init', '-q', '-b', 'main']);
  appendFileSync(join(path, '.git', 'config'), identity('Fixture', 'fixture@example.invalid'));
}

/** 一个带 bare 远端的克隆：docs/46-dual-mode.md、src/a.ts、src/b.ts，origin/main 已建好 */
async function remoteFixture(root) {
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  git(root, ['init', '--bare', '-q', '-b', 'main', remote]);
  await mkdir(repo);
  initRepo(repo);
  await mkdir(join(repo, 'docs'));
  await mkdir(join(repo, 'src'));
  await writeFile(join(repo, PLAN), '# 46 Feat / Bug dual mode\n');
  await writeFile(join(repo, 'src', 'a.ts'), 'a\n');
  await writeFile(join(repo, 'src', 'b.ts'), 'b\n');
  git(repo, ['add', '--', '.']);
  git(repo, ['commit', '-q', '-m', 'Base']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', '-u', 'origin', 'main']);
  return { repo, remote, base: git(repo, ['rev-parse', 'HEAD']).trim() };
}

/** 在另一个克隆里提交一个文件并推到远端 main，返回新的远端 main */
function advanceRemote(root, remote, file, content) {
  const other = join(root, 'other');
  git(root, ['clone', '-q', remote, other]);
  appendFileSync(join(other, '.git', 'config'), identity('Upstream', 'upstream@example.invalid'));
  writeFileSync(join(other, file), content);
  git(other, ['add', '--', file]);
  git(other, ['commit', '-q', '-m', 'Upstream']);
  git(other, ['push', '-q', 'origin', 'main']);
  return git(other, ['rev-parse', 'HEAD']).trim();
}

function cliRun(args, cwd) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  const text = result.stdout.trim();
  return { code: result.status, stderr: result.stderr.trim(), json: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : undefined };
}

const heads = repo => git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/']).trim().split('\n').filter(Boolean);
const protectRefs = repo => git(repo, ['for-each-ref', '--format=%(refname)=%(objectname)', 'refs/xiaowang/tasks/']).trim().split('\n').filter(Boolean);
const worktrees = repo => git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
const registryPath = repo => join(repoRuntimeForGitDir(join(repo, '.git')), 'tasks.json');
const refMap = lines => Object.fromEntries(lines.map(line => { const [ref, sha] = line.split('='); return [ref, sha]; }));
const content = (path, file) => readFile(join(path, file), 'utf8');

async function eventually(check, timeout = 20_000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error('Timed out waiting for fixture');
    await wait(40);
  }
}

function probe(port) {
  return new Promise(resolve => {
    const socket = connect(port, '127.0.0.1');
    let data = '';
    // 回环地址上没人监听时应当立刻被拒；万一被丢包也不要让自测挂住
    socket.setTimeout(3_000, () => socket.destroy(new Error('timeout')));
    socket.on('data', chunk => { data += chunk; });
    socket.on('end', () => resolve({ data }));
    socket.on('error', error => resolve({ error: error.code ?? error.message }));
  });
}

/** 主工作区的现场：HEAD、分支、状态、暂存和未暂存的差异、index、给定文件的内容 */
async function scene(path, files) {
  return {
    head: git(path, ['rev-parse', 'HEAD']).trim(),
    branch: git(path, ['branch', '--show-current']).trim(),
    status: git(path, ['status', '--porcelain=v1', '--untracked-files=all']),
    staged: git(path, ['diff', '--cached']),
    unstaged: git(path, ['diff']),
    index: git(path, ['ls-files', '-s']),
    contents: await Promise.all(files.map(file => content(path, file))),
  };
}

test('T01 executing a numbered plan is a Feat: feat/yyyyMM-<planNo>, base = origin/main after a real fetch, resume instead of a second worktree', async t => {
  const { root } = await scratch(t);
  const { repo, remote, base } = await remoteFixture(root);
  // 远端 main 前进了，本地的 origin/main 还是旧的
  const upstream = advanceRemote(root, remote, 'src/c.ts', 'c\n');
  assert.notEqual(git(repo, ['rev-parse', 'refs/remotes/origin/main']).trim(), upstream);

  const date = new Date('2026-05-06T10:00:00+08:00');
  const options = { kind: 'feat', plan: PLAN, worktreePath: join(root, 'feat'), date };
  const dry = await newTask(repo, { ...options, apply: false });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.applied, false);
  assert.equal(dry.taskId, 'feat-202605-46');
  assert.equal(existsSync(join(root, 'feat')), false);
  assert.deepEqual(heads(repo), ['refs/heads/main']);
  assert.equal(existsSync(registryPath(repo)), false);
  assert.deepEqual(protectRefs(repo), []);

  const feat = await newTask(repo, options);
  assert.equal(feat.kind, 'feat');
  assert.equal(feat.status, 'running');
  assert.equal(feat.branch, 'feat/202605-46');
  assert.equal(feat.taskId, 'feat-202605-46');
  assert.equal(feat.planNo, 46);
  assert.equal(feat.planPath, PLAN);
  assert.equal(feat.baseSha, upstream, 'the base is origin/main as fetched, not the stale tracking ref');
  assert.equal(git(feat.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'feat/202605-46');
  assert.equal(git(feat.worktreePath, ['rev-parse', 'HEAD']).trim(), upstream);
  assert.equal(feat.protectRef, 'refs/xiaowang/tasks/feat-202605-46');
  assert.equal(feat.sourceHead, upstream);
  assert.deepEqual(refMap(protectRefs(repo)), { [feat.protectRef]: upstream });
  assert.deepEqual(feat.permissions, { main: false });

  // 恢复：同一计划在任何月份再领取，都原样返回——不开第二个工作区，不改名，不挪基线
  const again = await newTask(repo, { ...options, worktreePath: join(root, 'feat-again'), date: new Date('2026-12-11T10:00:00+08:00') });
  assert.equal(again.resumed, true);
  assert.equal(again.taskId, feat.taskId);
  assert.equal(again.branch, 'feat/202605-46');
  assert.equal(again.baseSha, upstream);
  assert.equal(existsSync(join(root, 'feat-again')), false);
  assert.equal(worktrees(repo).length, 2);
  assert.deepEqual((await listTasks(repo)).map(task => task.taskId), ['feat-202605-46']);
  assert.deepEqual(heads(repo), ['refs/heads/feat/202605-46', 'refs/heads/main']);

  // 不同计划可各自建立工作区。
  await writeFile(join(repo, 'docs', '47-other.md'), '# 47\n');
  let parallel;
  await assert.doesNotReject(async () => {
    parallel = await newTask(repo, { ...options, plan: 'docs/47-other.md', worktreePath: join(root, 'feat-parallel') });
  });
  assert.equal(parallel.status, 'running');
  assert.notEqual(parallel.taskId, feat.taskId);
  assert.notEqual(parallel.branch, feat.branch);

  // 离线时继续从本机已知的主线开发，并明确标记基线。
  const offline = join(root, 'offline');
  await mkdir(offline);
  initRepo(offline);
  await mkdir(join(offline, 'docs'));
  await mkdir(join(offline, 'src'));
  await writeFile(join(offline, PLAN), '# 46\n');
  git(offline, ['add', '--', '.']);
  git(offline, ['commit', '-q', '-m', 'Base']);
  git(offline, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const offlineOpts = { kind: 'feat', plan: PLAN, worktreePath: join(root, 'offline-feat'), date };
  const offlineFeat = await newTask(offline, offlineOpts);
  assert.equal(offlineFeat.baseSource, 'local main');
  assert.equal(offlineFeat.baseSha, git(offline, ['rev-parse', 'HEAD']).trim());
  assert.equal(existsSync(offlineFeat.worktreePath), true);
  git(offline, ['commit', '--allow-empty', '-qm', 'Local main ahead of cache']);
  const offlineBug = await newTask(offline, { kind: 'bug', title: '修复', worktreePath: join(root, 'offline-bug') });
  assert.equal(offlineBug.baseSource, 'local main');
  assert.equal(offlineBug.baseSha, git(offline, ['rev-parse', 'HEAD']).trim());

  // 命令行：不带 --apply 只是预演，带上才建；同一计划仍然只有一条
  const preview = cliRun(['new', '--plan', PLAN, '--path', join(root, 'cli-feat')], repo);
  assert.equal(preview.code, 0);
  assert.equal(preview.json.resumed, true);
  assert.equal(existsSync(join(root, 'cli-feat')), false);
  const created = cliRun(['new', '--plan', PLAN, '--path', join(root, 'cli-feat'), '--apply'], repo);
  assert.equal(created.code, 0);
  assert.equal(created.json.taskId, 'feat-202605-46');
  assert.equal(created.json.resumed, true);
  assert.equal(existsSync(join(root, 'cli-feat')), false);
});

test('T04 a later session resumes the same plan without changing its name or base', async t => {
  const { root } = await scratch(t);
  const { repo } = await remoteFixture(root);
  const may = new Date('2026-05-06T10:00:00+08:00');
  const december = new Date('2026-12-11T10:00:00+08:00');
  const claim = { kind: 'feat', plan: PLAN, worktreePath: join(root, 'feat'), date: may };
  const claims = await Promise.all([newTask(repo, claim), newTask(repo, { ...claim, agent: 'parallel-session' })]);
  const feat = claims.find(result => result.applied !== false && !result.resumed);
  assert.equal(claims.filter(result => result.resumed).length, 1);
  assert.equal(feat.branch, 'feat/202605-46');
  const resumed = await newTask(repo, { kind: 'feat', plan: PLAN, agent: 'another-session', date: december });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.worktreePath, feat.worktreePath);
  assert.equal(resumed.baseSha, feat.baseSha);
  assert.equal(worktrees(repo).length, 2);
  assert.equal((await listTasks(repo)).length, 1);

  // 登记丢了、分支还检出着：按计划号找回，月份和名字都保持原样，不开第二个工作区
  await rm(registryPath(repo));
  const found = await newTask(repo, { kind: 'feat', plan: PLAN, worktreePath: join(root, 'feat-2'), date: december });
  assert.equal(found.taskId, 'feat-202605-46');
  assert.equal(found.branch, 'feat/202605-46');
  assert.equal(found.baseSha, feat.baseSha);
  assert.equal(canonicalPath(found.worktreePath), canonicalPath(feat.worktreePath));
  assert.equal(existsSync(join(root, 'feat-2')), false);

  // 登记和工作区都没了、本地分支还在：在原分支上重新检出
  await rm(registryPath(repo));
  git(repo, ['worktree', 'remove', '--', feat.worktreePath]);
  const rechecked = await newTask(repo, { kind: 'feat', plan: PLAN, worktreePath: join(root, 'feat-3'), date: december });
  assert.equal(rechecked.branch, 'feat/202605-46');
  assert.equal(rechecked.taskId, 'feat-202605-46');
  assert.equal(git(rechecked.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'feat/202605-46');

  // 分支可以带已有提交，随后验证仅远端存在时会新建跟踪工作区。
  await writeFile(join(rechecked.worktreePath, 'src', 'b.ts'), 'existing change\n');
  git(rechecked.worktreePath, ['add', '--', 'src/b.ts']);
  git(rechecked.worktreePath, ['commit', '-q', '-m', 'Existing change']);
  await rm(registryPath(repo));
  git(repo, ['worktree', 'remove', '--', rechecked.worktreePath]);
  // 只在远端有这条分支：新建跟踪分支，名字仍然是原来的
  git(repo, ['push', '-q', 'origin', 'feat/202605-46']);
  git(repo, ['branch', '-q', '-D', 'feat/202605-46']);
  const tracked = await newTask(repo, { kind: 'feat', plan: PLAN, worktreePath: join(root, 'feat-4'), date: december });
  assert.equal(tracked.branch, 'feat/202605-46');
  assert.equal(await content(tracked.worktreePath, 'src/b.ts'), 'existing change\n');
  assert.equal(git(tracked.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(), 'feat/202605-46');
  assert.equal(tracked.baseSha, feat.baseSha, 'the base stays the merge-base with origin/main');
  // 同一计划从头到尾只有一条 feat 分支
  assert.deepEqual(heads(repo).filter(ref => ref.includes('/feat/')), ['refs/heads/feat/202605-46']);
});

test('T02 a new Bug uses a named branch and CAS protection, and a detached worktree is adopted on a new branch', async t => {
  const { root } = await scratch(t);
  const { repo, base } = await remoteFixture(root);
  const before = heads(repo);
  const date = new Date('2026-12-10T15:58:00Z'); // 北京时间 23:58
  const options = { kind: 'bug', title: '修复推车', worktreePath: join(root, 'bug-a'), date };
  const dry = await newTask(repo, { ...options, apply: false });
  assert.equal(dry.dryRun, true);
  assert.match(dry.taskId, /^bug-20261210-[0-9a-f]{8,12}$/);
  assert.equal(existsSync(join(root, 'bug-a')), false);
  assert.deepEqual(heads(repo), before);

  const bug = await newTask(repo, options);
  assert.equal(bug.kind, 'bug');
  assert.equal(bug.branch, `fix/${bug.taskId}`);
  assert.equal(bug.title, '修复推车');
  assert.deepEqual(bug.permissions, { main: false });
  assert.equal(bug.baseSha, base);
  assert.equal(git(bug.worktreePath, ['branch', '--show-current']).trim(), bug.branch);
  assert.equal(git(bug.worktreePath, ['rev-parse', 'HEAD']).trim(), base);
  assert.deepEqual(heads(repo), [...before, `refs/heads/${bug.branch}`].sort());
  assert.deepEqual(refMap(protectRefs(repo)), { [bug.protectRef]: base });
  // 第二个 Bug 使用另一个 ID、分支和工作区，创建时也没有正式发布授权
  const second = await newTask(repo, { kind: 'bug', title: '另一个', worktreePath: join(root, 'bug-b'), date });
  assert.notEqual(second.taskId, bug.taskId);
  assert.deepEqual(second.permissions, { main: false });
  const named = [...before, `refs/heads/${bug.branch}`, `refs/heads/${second.branch}`].sort();
  assert.deepEqual(heads(repo), named);

  // 提交之后 status 把保护引用推进到 HEAD，记录里的 sourceHead 跟着走
  await writeFile(join(bug.worktreePath, 'src', 'a.ts'), 'fixed\n');
  git(bug.worktreePath, ['add', '--', 'src/a.ts']);
  git(bug.worktreePath, ['commit', '-q', '-m', 'fix cart']);
  const fixed = git(bug.worktreePath, ['rev-parse', 'HEAD']).trim();
  const detail = await taskDetail(repo, bug.taskId);
  assert.equal(detail.ahead, 1);
  assert.equal(detail.behind, 0);
  assert.equal(detail.protectRef, bug.protectRef, 'protectRef stays the ref name');
  assert.equal(detail.protectRefSha, fixed);
  assert.equal(detail.protectRefMatchesHead, true);
  assert.equal((await readTask(repo, bug.taskId)).sourceHead, fixed);
  assert.equal(detail.lifecycle.state, 'running');
  assert.ok(detail.lifecycle.next.includes('ready'));
  assert.deepEqual(refMap(protectRefs(repo)), { [second.protectRef]: base, [bug.protectRef]: fixed });

  // 保护引用不后退：工作区被挪回旧提交时不再认它
  git(bug.worktreePath, ['checkout', '-q', '--detach', base]);
  await assert.rejects(taskDetail(repo, bug.taskId), /does not descend from|no longer matches/);
  assert.deepEqual(refMap(protectRefs(repo)), { [second.protectRef]: base, [bug.protectRef]: fixed });
  git(bug.worktreePath, ['switch', '-q', bug.branch]);

  // 收编已有的 detached 工作区时保留提交，预演不创建分支
  await assert.rejects(adoptTask(repo, { detached: true, worktreePath: repo, title: '接手' }), /existing linked worktree/);
  const hand = join(root, 'hand');
  git(repo, ['worktree', 'add', '-q', '--detach', '--', hand, base]);
  await writeFile(join(hand, 'src', 'b.ts'), 'hand made\n');
  git(hand, ['add', '--', 'src/b.ts']);
  git(hand, ['commit', '-q', '-m', 'hand work']);
  const handHead = git(hand, ['rev-parse', 'HEAD']).trim();
  await assert.rejects(adoptTask(repo, { detached: true, worktreePath: hand, title: '' }), /non-empty --title/);
  assert.equal((await listTasks(repo)).length, 2);
  assert.deepEqual(refMap(protectRefs(repo)), { [second.protectRef]: base, [bug.protectRef]: fixed });
  const dryAdopt = await adoptTask(repo, { detached: true, worktreePath: hand, title: '接手', apply: false });
  assert.equal(dryAdopt.dryRun, true);
  assert.deepEqual(heads(repo), named);
  const adopted = await adoptTask(repo, { detached: true, worktreePath: hand, title: '接手' });
  assert.equal(adopted.branch, `fix/${adopted.taskId}`);
  assert.equal(git(hand, ['branch', '--show-current']).trim(), adopted.branch);
  assert.equal(adopted.kind, 'bug');
  assert.equal(adopted.status, 'running');
  assert.equal(adopted.baseSha, base);
  assert.equal(adopted.sourceHead, handHead);
  assert.equal(canonicalPath(adopted.worktreePath), canonicalPath(hand));
  assert.deepEqual(refMap(protectRefs(repo)), { [adopted.protectRef]: handHead, [second.protectRef]: base, [bug.protectRef]: fixed });
  // 再收编一次：沿用这个路径上已有的 Bug，不另起 ID
  const twice = await adoptTask(repo, { worktreePath: hand, branch: adopted.branch });
  assert.equal(twice.taskId, adopted.taskId);
  assert.equal(twice.resumed, true);
  assert.equal((await listTasks(repo)).length, 3);
  // 这个工作区的 HEAD 被挪回旧提交：不再是保护引用的后代，拒绝
  git(hand, ['reset', '--keep', base]);
  await assert.rejects(adoptTask(repo, { worktreePath: hand, branch: adopted.branch }), /does not descend from/);
  assert.deepEqual(heads(repo), [...named, `refs/heads/${adopted.branch}`].sort());
});

test('T08 Bugs can edit the same file in separate worktrees with independent files, indexes and HEADs', async t => {
  const { root } = await scratch(t);
  const { repo, base } = await remoteFixture(root);
  const a = await newTask(repo, { kind: 'bug', title: 'A', worktreePath: join(root, 'bug-a') });
  let b;
  await assert.doesNotReject(async () => {
    b = await newTask(repo, { kind: 'bug', title: 'B', worktreePath: join(root, 'bug-b') });
  });
  assert.notEqual(a.taskId, b.taskId);

  await writeFile(join(a.worktreePath, 'src', 'a.ts'), 'from A\n');
  git(a.worktreePath, ['add', '--', 'src/a.ts']);
  await writeFile(join(b.worktreePath, 'src', 'a.ts'), 'from B\n');
  assert.equal(git(a.worktreePath, ['status', '--porcelain=v1']), 'M  src/a.ts\n');
  assert.equal(git(b.worktreePath, ['status', '--porcelain=v1']), ' M src/a.ts\n');
  assert.equal(await content(a.worktreePath, 'src/a.ts'), 'from A\n');
  assert.equal(await content(b.worktreePath, 'src/a.ts'), 'from B\n');
  assert.equal(await content(repo, 'src/a.ts'), 'a\n');
  assert.equal(git(repo, ['status', '--porcelain']).trim(), '');
  assert.equal(git(a.worktreePath, ['diff', '--cached', '--name-only']).trim(), 'src/a.ts');
  assert.equal(git(b.worktreePath, ['diff', '--cached', '--name-only']).trim(), '');
  git(a.worktreePath, ['commit', '-q', '-m', 'A change']);
  const headA = git(a.worktreePath, ['rev-parse', 'HEAD']).trim();
  assert.notEqual(headA, base);
  assert.equal(git(b.worktreePath, ['rev-parse', 'HEAD']).trim(), base);
  assert.equal(git(b.worktreePath, ['diff', '--cached', '--name-only']).trim(), '');
  assert.equal(git(a.worktreePath, ['rev-parse', 'HEAD']).trim(), headA);
  assert.equal((await taskDetail(repo, a.taskId)).dirty, false);
  assert.equal((await taskDetail(repo, b.taskId)).dirty, true);
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), base);

  const c = await newTask(repo, { kind: 'bug', title: 'C', worktreePath: join(root, 'bug-c') });
  assert.equal(c.status, 'running');
  const d = await newTask(repo, { kind: 'bug', title: 'D', worktreePath: join(root, 'bug-d') });
  assert.equal(d.status, 'running');
  assert.equal((await listTasks(repo)).filter(task => task.status === 'running').length, 4);
});

test('T09 a Feat and a Bug run in parallel: different branch and directory, uncommitted changes never leak; a registered dependency is merged by sync', async t => {
  const { root } = await scratch(t);
  const { repo, base } = await remoteFixture(root);
  const feat = await newTask(repo, { kind: 'feat', plan: PLAN, worktreePath: join(root, 'feat') });
  const bug = await newTask(repo, { kind: 'bug', title: 'B', worktreePath: join(root, 'bug'), dependsOn: [feat.taskId, 'planned-but-unregistered'] });
  assert.equal(feat.branch, 'feat/202612-46');
  assert.equal(bug.branch, `fix/${bug.taskId}`);
  assert.notEqual(feat.worktreePath, bug.worktreePath);
  assert.equal((await readTaskForWorkspace(feat.worktreePath)).taskId, feat.taskId);
  assert.equal((await readTaskForWorkspace(bug.worktreePath)).taskId, bug.taskId);

  await writeFile(join(feat.worktreePath, 'src', 'a.ts'), 'feat wip\n');
  await writeFile(join(bug.worktreePath, 'src', 'b.ts'), 'bug wip\n');
  git(bug.worktreePath, ['add', '--', 'src/b.ts']);
  assert.equal(await content(bug.worktreePath, 'src/a.ts'), 'a\n');
  assert.equal(await content(feat.worktreePath, 'src/b.ts'), 'b\n');
  assert.equal(git(feat.worktreePath, ['diff', '--cached', '--name-only']).trim(), '');
  assert.equal(git(bug.worktreePath, ['diff', '--cached', '--name-only']).trim(), 'src/b.ts');
  assert.equal(git(repo, ['status', '--porcelain']).trim(), '');
  assert.equal(await content(repo, 'src/a.ts'), 'a\n');
  await writeFile(join(feat.worktreePath, 'src', 'a.ts'), 'a\n');
  git(bug.worktreePath, ['checkout', '-q', 'HEAD', '--', 'src/b.ts']);

  // 依赖（46 号 §17.2）：前置 Feat 提交之后，后置任务 sync 把它的头合进来
  await writeFile(join(feat.worktreePath, 'src', 'a.ts'), 'from feat\n');
  git(feat.worktreePath, ['add', '--', 'src/a.ts']);
  git(feat.worktreePath, ['commit', '-q', '-m', 'Feat change']);
  const featHead = git(feat.worktreePath, ['rev-parse', 'HEAD']).trim();
  assert.deepEqual(await dependencyRangesFor(repo, await readTask(repo, bug.taskId)), [{ taskId: feat.taskId, base: feat.baseSha, head: featHead }]);
  const synced = await syncTask(repo, bug.taskId, false);
  assert.equal(synced.action, 'merge');
  assert.deepEqual(synced.dependencies, [feat.taskId]);
  assert.equal(synced.applied, false);
  assert.equal(git(bug.worktreePath, ['rev-parse', 'HEAD']).trim(), base);
  const applied = await syncTask(repo, bug.taskId, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.behind, 0);
  assert.equal(await content(bug.worktreePath, 'src/a.ts'), 'from feat\n');
  assert.deepEqual((await taskDetail(repo, bug.taskId)).paths, ['src/a.ts']);
  assert.equal(applied.protectRefMatchesHead, true);
  assert.equal((await syncTask(repo, bug.taskId, false)).action, 'up-to-date');
  assert.deepEqual(await unregisteredWorktrees(repo), []);
  assert.equal(git(repo, ['status', '--porcelain']).trim(), '');
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), base);
});

test('T07 the registry file migrates v1 → v2 with a backup, is idempotent, never widens old permissions and refuses to write a newer schema', async t => {
  const { root } = await scratch(t);
  const repo = join(root, 'repo');
  await mkdir(repo);
  initRepo(repo);
  await writeFile(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', '.']);
  git(repo, ['commit', '-q', '-m', 'Base']);
  const base = git(repo, ['rev-parse', 'HEAD']).trim();
  git(repo, ['update-ref', 'refs/remotes/origin/main', base]);
  const directory = repoRuntimeForGitDir(join(repo, '.git'));
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'tasks.json');
  const active = {
    schemaVersion: 1, taskId: 'xw-distribute', title: '测试分发', agent: 'local', branch: 'test/xw-distribute', target: 'main', baseSha: base,
    worktreePath: join(root, 'legacy'), dependsOn: [], priority: 'normal', allowCommit: false,
    portReservationId: 'legacy-ports', createdAt: '2026-12-09T02:37:03.815Z', createdBy: { pid: 1 }, events: [{ status: 'registered', at: 'x' }],
    status: 'running', updatedAt: 'x', ports: { slot: 2, vite: 5202, api: 5302, e2e: 5402 }, readyHead: null,
  };
  const closed = { ...active, taskId: 'old', title: '旧任务', branch: 'test/old', allowCommit: true, status: 'archived', events: [] };
  const v1 = JSON.stringify({ schemaVersion: 1, tasks: [active, closed] }, null, 2) + '\n';
  await writeFile(path, v1);
  git(repo, ['worktree', 'add', '-q', '-b', 'test/xw-distribute', '--', join(root, 'legacy'), base]);
  const backups = async () => (await readdir(directory)).filter(file => /^tasks\.v1\..+\.json$/.test(file)).sort();

  const migrated = await readRegistry(repo);
  assert.equal(migrated.schemaVersion, 2);
  assert.equal(migrated.tasks.length, 2);
  const [kept, old] = migrated.tasks;
  assert.equal(kept.kind, 'legacy');
  // 活跃任务不改名、不换基线、不改状态
  for (const field of ['taskId', 'title', 'agent', 'branch', 'target', 'baseSha', 'worktreePath', 'priority', 'portReservationId', 'createdAt', 'createdBy', 'events', 'status', 'updatedAt', 'ports', 'readyHead']) {
    assert.deepEqual(kept[field], active[field], field);
  }
  assert.equal(kept.schemaVersion, 2);
  assert.equal(kept.protectRef, 'refs/xiaowang/tasks/xw-distribute');
  assert.deepEqual(kept.permissions, { main: false });
  assert.deepEqual(old.permissions, { main: false });
  const first = await backups();
  assert.equal(first.length, 1);
  assert.ok(!first[0].includes(':'), 'the ISO timestamp in the backup name has its colons replaced');
  assert.equal(await readFile(join(directory, first[0]), 'utf8'), v1, 'the backup is a byte-exact copy of the v1 file');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).schemaVersion, 2);

  // 幂等：再读不写文件，也不再多出备份
  const written = await readFile(path, 'utf8');
  assert.deepEqual(await readRegistry(repo), migrated);
  assert.equal(await readFile(path, 'utf8'), written);
  assert.deepEqual(await backups(), first);

  // v2 注册表里混进一条 v1 记录：按一次迁移处理，再留一份备份
  await writeFile(path, JSON.stringify({ schemaVersion: 2, tasks: [active] }, null, 2) + '\n');
  const repaired = await readRegistry(repo);
  assert.equal(repaired.tasks[0].schemaVersion, 2);
  assert.equal(repaired.tasks[0].kind, 'legacy');
  assert.equal((await backups()).length, 2);

  // 比本工具新的版本：读得到，写拒绝，也不当作要迁移
  await writeFile(path, JSON.stringify({ schemaVersion: 3, tasks: [] }));
  assert.deepEqual(await readRegistry(repo), { schemaVersion: 3, tasks: [] });
  assert.equal((await backups()).length, 2);
  await assert.rejects(writeRegistry(repo, { schemaVersion: 3, tasks: [] }), /Refusing to write a task registry with schema 3/);
  await assert.rejects(writeRegistry(repo, { schemaVersion: 1, tasks: [] }), /Refusing to write/);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).schemaVersion, 3, 'nothing was written');

  // 迁移之后旧的入口照常工作：活跃的 legacy 任务还在，新任务追加进同一份 v2 注册表
  await writeFile(path, v1);
  assert.equal((await readTaskForWorkspace(join(root, 'legacy'))).taskId, 'xw-distribute');
  assert.deepEqual(protectRefs(repo), [], 'migration creates no ref');
  const remote = join(root, 'remote.git');
  git(root, ['init', '--bare', '-q', '-b', 'main', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', 'origin', 'main']);
  const added = await newTask(repo, { kind: 'bug', title: 'New fix', taskId: 'later', worktreePath: join(root, 'later') });
  assert.equal(added.schemaVersion, 2);
  assert.equal(added.kind, 'bug');
  const all = await listTasks(repo);
  assert.deepEqual(all.map(entry => entry.taskId), ['xw-distribute', 'old', 'later']);
  assert.equal(all[0].branch, 'test/xw-distribute');
  assert.equal((await readRegistry(repo)).tasks[0].kind, 'legacy');
});

test('tasks omit port reservations and cleanup leaves a listener recorded by an older task untouched', async t => {
  const { root, runtime } = await scratch(t);
  const { repo } = await remoteFixture(root);
  const task = await newTask(repo, { kind: 'bug', title: 'Cleanup', worktreePath: join(root, 'cleanup') });
  const portsPath = join(runtime, 'ports.json');
  assert.equal(task.ports, undefined);
  assert.equal(task.portReservationId, undefined);
  assert.equal(existsSync(portsPath), false);

  const foreign = createServer(socket => socket.end('stranger'));
  await new Promise(resolve => foreign.listen(0, '127.0.0.1', resolve));
  t.after(() => foreign.close());
  const port = foreign.address().port;
  const ports = { slot: 1, vite: port, api: port, e2e: port };
  const portReservationId = 'legacy-reservation';
  const legacy = { schemaVersion: 1, reservations: { [portReservationId]: { ...ports, worktree: task.worktreePath } } };
  await edit(repo, tasks => Object.assign(tasks[0], { ports, portReservationId }));
  await writeJson(portsPath, legacy);

  assert.equal((await cleanTask(repo, task.taskId, false)).cleanable, true);
  assert.equal((await cleanTask(repo, task.taskId, true)).applied, true);
  assert.equal((await probe(port)).data, 'stranger');
  assert.deepEqual(await readJson(portsPath), legacy);
});

test('T11 SQLite / profile / report isolation: B cannot read A’s test data and reports go to different places', async t => {
  // 运行目录按 runId + 归属令牌划分（45 号的 run-resources）：B 进不了 A 的目录。
  // 根直接放在系统临时目录下、名字要短：Chrome 的 profile 路径上限是 116 个字符，测试服1 的临时目录本身就有 40 多个字符，
  // 再接本文件这个 ai\20261211\… 的前缀就超了（那是对真实路径的正确拒绝，不是这条用例要测的东西；见 run-resources.test.mjs）
  const scratchRoot = join(tmpdir(), `p46e2e-${process.pid}`);
  t.after(() => discard(scratchRoot));
  const identity = (id, ownerToken) => runIdentity({ E2E_RUN_ID: id, E2E_RUN_OWNER: ownerToken, E2E_SCRATCH_ROOT: scratchRoot });
  const runA = identity('task-a', randomUUID());
  const runB = identity('task-b', randomUUID());
  assert.notEqual(runA.root, runB.root);
  const dataA = resourceDir(runA, 'data', 'sqlite');
  await writeFile(join(dataA, 'save.sqlite'), 'A test data\n');
  const dataB = resourceDir(runB, 'data', 'sqlite');
  assert.notEqual(dataB, dataA);
  assert.equal(existsSync(join(dataB, 'save.sqlite')), false);
  assert.throws(() => claimRun({ ...runA, owner: runB.owner }), /different owner/);
  assert.equal(existsSync(join(dataA, 'save.sqlite')), true);
  claimRun(runA);
  assert.notEqual(resourceDir(runA, 'profiles', 'visit'), resourceDir(runB, 'profiles', 'visit'));
  assert.notEqual(resourceDir(runA, 'reports', 'run'), resourceDir(runB, 'reports', 'run'));
});

test('T12 two agents running heavy tests on one machine: at most one managed heavy task, cancelling A leaves B and strangers alive', { timeout: 30_000 }, async t => {
  const { root } = await scratch(t);
  const trace = join(root, 'trace.log');
  const pidFile = join(root, 'a-child.pid');
  const lines = async () => (await readFile(trace, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
  const source = body => `import { appendFileSync } from 'node:fs'; import { runManaged, withHeavyLease } from ${JSON.stringify(resources)};
const log = line => appendFileSync(process.argv[1], line + '\\n');
${body}`;
  // A：拿到租约后跑一个受管的长任务；收到 cancel 就按用户中断处理
  const agentA = spawn(process.execPath, ['--input-type=module', '-e', source(`
const controller = new AbortController();
process.on('message', message => { if (message === 'cancel') controller.abort(new Error('cancelled by the user')); });
log('A:start');
try {
  await withHeavyLease(async ({ env }) => {
    log('A:managed:' + await runManaged(process.execPath, ['-e', "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", process.argv[2]], { env, timeoutMs: 60_000 }));
  }, { taskId: 'A', signal: controller.signal });
} catch { log('A:cancelled'); process.exitCode = 1; }
process.disconnect();
`), trace, pidFile], { cwd: root, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  // 后面的钩子要还原环境变量、删临时目录，所以自己起的进程在测试体里就收干净，不留到钩子里
  const exited = child => new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code));
  });
  let agentB;
  try {
    await eventually(async () => (await lines()).includes('A:start') && existsSync(pidFile));
    assert.equal((await queueStatus()).lease.taskId, 'A');
    // A 持有租约时第三个请求只能排队，拿不到
    await assert.rejects(withHeavyLease(() => {}, { waitLimitMs: 10 }), /Timed out waiting for heavy resource/);
    // B 等到 A 确实拿着租约再启动，排在 A 后面
    agentB = spawn(process.execPath, ['--input-type=module', '-e', source(`
await withHeavyLease(async ({ env }) => {
  log('B:start');
  log('B:done:' + await runManaged(process.execPath, ['-e', 'setTimeout(() => {}, 1200)'], { env }));
}, { taskId: 'B', waitLimitMs: 20_000, onQueued: () => log('B:queued') });
`), trace], { cwd: root, stdio: 'ignore', windowsHide: true });
    await eventually(async () => (await lines()).includes('B:queued'));
    await wait(400);
    assert.equal((await lines()).includes('B:start'), false, 'B waits while A runs');
    assert.equal((await queueStatus()).queue.length, 1);

    // 取消 A：只结束 A 自己的受管进程；B 和无关进程都还活着
    const aChild = Number(await readFile(pidFile, 'utf8'));
    agentA.send('cancel');
    assert.equal(await exited(agentA), 1);
    const doneB = exited(agentB);
    await eventually(async () => (await lines()).some(line => line.startsWith('B:done:')));
    assert.equal(await doneB, 0);
    assert.deepEqual(await lines(), ['A:start', 'B:queued', 'A:managed:130', 'A:cancelled', 'B:start', 'B:done:0']);
    if (process.platform === 'win32') assert.throws(() => process.kill(aChild, 0), { code: 'ESRCH' });
    assert.doesNotThrow(() => process.kill(stranger.pid, 0));
    const queue = await queueStatus();
    assert.equal(queue.lease, null);
    assert.deepEqual(queue.queue, []);
    for (const child of [agentA, agentB, stranger]) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  } finally {
    const alive = [agentA, agentB, stranger].filter(Boolean).filter(child => child.exitCode === null && child.signalCode === null);
    for (const child of alive) child.kill('SIGKILL');
    await Promise.all(alive.map(exited));
  }
});

test('T36 cleanup commits and pushes the task branch without deleting it and requires quiet resources', async t => {
  const { root, runtime } = await scratch(t);
  const { repo, base } = await remoteFixture(root);
  const x = await newTask(repo, { kind: 'bug', title: 'X', worktreePath: join(root, 'x') });
  const y = await newTask(repo, { kind: 'bug', title: 'Y', worktreePath: join(root, 'y') });
  const z = await newTask(repo, { kind: 'feat', plan: PLAN, worktreePath: join(root, 'z') });
  // 陌生目录和用户自己的未跟踪文件
  await mkdir(join(root, 'stranger'));
  await writeFile(join(root, 'stranger', 'keep.txt'), 'keep\n');
  await writeFile(join(repo, 'user-notes.txt'), 'mine\n');

  // 脏工作区：预演报告可清理（apply 会先 commit & push），但预演本身不改文件、不提交
  await writeFile(join(x.worktreePath, 'src', 'a.ts'), 'dirty\n');
  const dirty = await cleanTask(repo, x.taskId, false);
  assert.equal(dirty.dirty, true);
  assert.equal(dirty.cleanable, true);
  assert.equal(dirty.applied, false);
  assert.equal(await readFile(join(x.worktreePath, 'src', 'a.ts'), 'utf8'), 'dirty\n');
  await writeFile(join(x.worktreePath, 'src', 'a.ts'), 'a\n');

  // 没进 main 的本地提交：预演 cleanable，apply 时先推到 origin 的任务分支再清 Worktree
  await writeFile(join(x.worktreePath, 'src', 'a.ts'), 'fixed locally\n');
  git(x.worktreePath, ['commit', '-qam', 'Local fix']);
  const headX = git(x.worktreePath, ['rev-parse', 'HEAD']).trim();
  const unmerged = await cleanTask(repo, x.taskId, false);
  assert.equal(unmerged.merged, false);
  assert.equal(unmerged.cleanable, true);
  assert.ok(existsSync(x.worktreePath));

  // 没进 main 的 Feat 同样可清（预演保留现场）；没登记的任务 ID 没有什么可清
  await writeFile(join(z.worktreePath, PLAN), '# 46 approved\n');
  git(z.worktreePath, ['add', '--', PLAN]);
  git(z.worktreePath, ['commit', '-q', '-m', 'Feat change']);
  const headZ = git(z.worktreePath, ['rev-parse', 'HEAD']).trim();
  const kept = await cleanTask(repo, z.taskId, false);
  assert.equal(kept.merged, false);
  assert.equal(kept.cleanable, true);
  assert.equal(kept.applied, false);
  await assert.rejects(cleanTask(repo, 'not-registered', true), /Task not registered/);
  assert.ok(existsSync(z.worktreePath));

  // 队列：自己的排队请求先放开；别人的请求既不取消也不插队
  const scheduler = join(runtime, 'scheduler.json');
  const entry = (task, token) => ({ ...owner(), taskId: task.taskId, priority: 'normal', token, worktree: task.worktreePath, enqueuedAt: Date.now(), resource: 'heavy' });
  const tokens = async () => (await readJson(scheduler)).queue.map(item => item.token);
  await writeJson(scheduler, { schemaVersion: 1, queue: [entry(x, 'x-queued'), entry(y, 'y-queued')], lease: null });
  const queued = await cleanTask(repo, x.taskId, false);
  assert.deepEqual(queued.queued, ['x-queued']);
  assert.equal(queued.scheduled, true);
  assert.equal(queued.cleanable, false);
  assert.deepEqual(await tokens(), ['x-queued', 'y-queued'], 'a dry run cancels nothing');
  // 工作树清理只处理自己的排队请求。别的工作树仍在等待，不持有 X 的资源。
  const cleaned = await cleanTask(repo, x.taskId, true);
  assert.deepEqual(await tokens(), ['y-queued'], 'only X’s own request was released');
  assert.equal(cleaned.applied, true);
  assert.equal(cleaned.status, 'cleaned');
  assert.equal(cleaned.merged, false, 'branch commits are pushed to the task branch, not required in main');
  assert.equal(cleaned.pushedSha, headX);
  assert.equal(existsSync(x.worktreePath), false);
  assert.deepEqual(protectRefs(repo).filter(line => line.startsWith(`${x.protectRef}=`)), []);
  assert.ok(heads(repo).includes(`refs/heads/${x.branch}`), 'local task branch kept');
  assert.equal(git(repo, ['ls-remote', 'origin', `refs/heads/${x.branch}`]).split(/\s+/)[0], headX, 'branch pushed to origin');
  assert.equal(git(repo, ['show', `${headX}:src/a.ts`]).trim(), 'fixed locally');
  assert.ok(existsSync(y.worktreePath));
  assert.ok(existsSync(z.worktreePath));
  for (const task of [y, z]) assert.ok(protectRefs(repo).some(line => line.startsWith(`${task.protectRef}=`)));
  const queue = await readJson(scheduler);
  assert.deepEqual(queue.queue.map(item => item.token), ['y-queued']);
  assert.equal(queue.lease, null);
  await writeJson(scheduler, { schemaVersion: 1, queue: [], lease: null });
  assert.equal(await readFile(join(root, 'stranger', 'keep.txt'), 'utf8'), 'keep\n');
  assert.equal(await readFile(join(repo, 'user-notes.txt'), 'utf8'), 'mine\n');
  assert.equal((await listTasks(repo)).find(task => task.taskId === x.taskId).status, 'cleaned');

  // 有未提交改动的 Feat：--apply 自动 commit & push 到任务分支后清理 Worktree，分支保留
  await syncTask(repo, z.taskId, true);
  await writeFile(join(z.worktreePath, PLAN), '# 46 uncommitted cleanup\n');
  const released = await cleanTask(repo, z.taskId, false);
  assert.equal(released.merged, false);
  assert.equal(released.dirty, true);
  assert.equal(released.cleanable, true);
  const cleanedZ = await cleanTask(repo, z.taskId, true);
  assert.equal(cleanedZ.status, 'cleaned');
  assert.equal(cleanedZ.committed, true);
  assert.equal(existsSync(z.worktreePath), false);
  assert.ok(git(repo, ['merge-base', '--is-ancestor', headZ, cleanedZ.pushedSha], { optional: true }) !== undefined);
  assert.ok(heads(repo).includes(`refs/heads/${z.branch}`), 'local task branch kept');
  assert.equal(git(repo, ['rev-parse', `refs/heads/${z.branch}`]).trim(), cleanedZ.pushedSha);
  assert.equal(git(repo, ['ls-remote', 'origin', `refs/heads/${z.branch}`]).split(/\s+/)[0], cleanedZ.pushedSha, 'branch pushed to origin');
  assert.equal(git(repo, ['show', `${cleanedZ.pushedSha}:${PLAN}`]).trim(), '# 46 uncommitted cleanup', 'uncommitted content was committed before removal');

  // doctor：保护引用落后于工作区 HEAD 的只报告、工作区保留；没有任务也没有工作区的引用单列
  await writeFile(join(y.worktreePath, 'src', 'b.ts'), 'y wip\n');
  git(y.worktreePath, ['add', '--', 'src/b.ts']);
  git(y.worktreePath, ['commit', '-q', '-m', 'Y change']);
  git(repo, ['update-ref', 'refs/xiaowang/tasks/ghost', base]);
  const report = cliRun(['doctor'], repo).json;
  assert.deepEqual(report.protectRefs.ok, []);
  assert.deepEqual(report.protectRefs.lagging.map(item => item.taskId), [y.taskId]);
  assert.deepEqual(report.protectRefs.orphan.map(item => item.ref), ['refs/xiaowang/tasks/ghost']);
  assert.ok(existsSync(y.worktreePath));
  const status = cliRun(['status', '--', y.taskId], repo);
  assert.equal(status.code, 0, JSON.stringify(status.json) + status.stderr);
  assert.equal(status.json.protectRefMatchesHead, true, 'status brings a lagging protect ref up to HEAD');
  assert.equal(status.json.ahead, 1);
});

test('T41 a dirty primary checkout is never touched by claiming, adopting, syncing or cleaning another task', async t => {
  const { root } = await scratch(t);
  const { repo, remote } = await remoteFixture(root);
  const files = ['src/a.ts', 'src/b.ts', PLAN, 'user-draft.txt'];
  // 用户的主工作区是脏的：已暂存、未暂存、未跟踪各一种
  await writeFile(join(repo, 'src', 'a.ts'), 'staged\n');
  git(repo, ['add', '--', 'src/a.ts']);
  await writeFile(join(repo, 'src', 'b.ts'), 'unstaged\n');
  await writeFile(join(repo, 'user-draft.txt'), 'draft\n');
  const before = await scene(repo, files);
  assert.equal(before.status, 'M  src/a.ts\n M src/b.ts\n?? user-draft.txt\n');

  const feat = await newTask(repo, { kind: 'feat', plan: PLAN, worktreePath: join(root, 'feat') });
  const bug = await newTask(repo, { kind: 'bug', title: 'B', worktreePath: join(root, 'bug') });
  const hand = join(root, 'hand');
  git(repo, ['worktree', 'add', '-q', '--detach', '--', hand, bug.baseSha]);
  const adopted = await adoptTask(repo, { detached: true, worktreePath: hand, title: '接手' });
  assert.equal(adopted.branch, `fix/${adopted.taskId}`);
  assert.equal(git(hand, ['branch', '--show-current']).trim(), adopted.branch);
  await assert.rejects(adoptTask(repo, { detached: true, worktreePath: repo, title: '主工作区' }), /existing linked worktree/);

  await writeFile(join(bug.worktreePath, 'src', 'b.ts'), 'bug fix\n');
  git(bug.worktreePath, ['add', '--', 'src/b.ts']);
  git(bug.worktreePath, ['commit', '-q', '-m', 'fix']);
  advanceRemote(root, remote, 'src/c.ts', 'c\n');
  // 只读预演使用本地跟踪引用。模拟调用方先刷新，再核对预演与实操一致。
  assert.equal((await syncTask(repo, bug.taskId, false)).action, 'up-to-date');
  git(bug.worktreePath, ['fetch', '-q', 'origin', 'main']);
  assert.equal((await syncTask(repo, bug.taskId, false)).action, 'merge');
  assert.equal((await syncTask(repo, bug.taskId, true)).action, 'merge');
  assert.equal((await syncTask(repo, feat.taskId, true)).action, 'merge');
  assert.equal((await cleanTask(repo, adopted.taskId, true)).applied, true);
  assert.equal((await cleanTask(repo, bug.taskId, true)).applied, true, 'unmerged bug branch is pushed and cleaned');
  assert.ok(heads(repo).includes(`refs/heads/${bug.branch}`), 'bug branch kept');
  assert.equal((await cleanTask(repo, feat.taskId, true)).applied, true);

  // 主工作区的文件、index、HEAD 和脏状态一样没变
  assert.deepEqual(await scene(repo, files), before);
  assert.equal(canonicalPath(worktrees(repo)[0]), canonicalPath(repo));
  assert.equal(await content(repo, 'src/a.ts'), 'staged\n');
});

test('a main grant binds the clean source SHA and can be renewed after a new commit', async t => {
  const { root } = await scratch(t);
  const { repo } = await remoteFixture(root);
  const bug = await newTask(repo, { kind: 'bug', title: 'B', worktreePath: join(root, 'bug') });
  const dry = await grantMain(repo, bug.taskId, { apply: false });
  assert.equal(dry.sourceSha, bug.baseSha);
  assert.equal((await readTask(repo, bug.taskId)).permissions.main, false);
  const initial = await grantMain(repo, bug.taskId);
  assert.deepEqual(initial.permissions, { main: true });
  assert.equal(initial.accepted.sourceSha, bug.baseSha);
  const repeated = await grantMain(repo, bug.taskId);
  assert.equal(repeated.events.length, initial.events.length);
  await writeFile(join(bug.worktreePath, 'src', 'a.ts'), 'bug source\n');
  await assert.rejects(grantMain(repo, bug.taskId), /requires a clean worktree/);
  git(bug.worktreePath, ['commit', '-qam', 'New source for approval']);
  const head = git(bug.worktreePath, ['rev-parse', 'HEAD']).trim();
  const refreshed = await grantMain(repo, bug.taskId);
  assert.equal(refreshed.accepted.sourceSha, head);
  assert.equal(refreshed.events.at(-1).reacceptance, true);
});

test('T03 / T06 claiming with nothing to do or with invalid input blocks cleanly: no task, no worktree, no branch, no protect ref, no half registration', async t => {
  const { root } = await scratch(t);
  const { repo } = await remoteFixture(root);
  // 只做评审或写文档：不建任务、不建分支、不建工作区
  for (const args of [['new'], ['new', '--title', '只做评审'], ['new', '--apply']]) {
    const result = cliRun(args, repo);
    assert.equal(result.code, 0, args.join(' '));
    assert.equal(result.json.kind, 'none', args.join(' '));
    assert.equal(result.json.taskId, null);
    assert.equal(result.json.applied, false);
  }
  const refused = [
    ['new', '--plan', PLAN, '--bug', '--title', 'x'],
    ['new', '--bug'], ['new', '--plan', 'docs/99-missing.md'],
    ['new', '--plan', PLAN, '--branch', 'feat/202612-46'], ['scope', 'x'],
    ['new', 'x', '--branch', 'feat/202612-46'], ['new', 'x', '--branch', 'bug/202612'], ['new', 'x', '--branch', 'bug/20261210'],
    ['new', 'x', '--branch', 'test/x', '--allow-main'], ['adopt', '--detached', '--path', repo, '--title', 'x'],
    ['grant', 'x', '--force'], ['unknown-command'], ['status', 'a', 'b'], ['new', '--plan', PLAN, '--no-such-flag'],
    ['new', '--plan', PLAN, '--no-default-permissions'], ['new', 'x', '--branch', 'test/x', '--no-default-permissions'],
  ];
  for (const args of refused) {
    const result = cliRun(args, repo);
    assert.equal(result.code, 2, args.join(' ') + ' → ' + (result.json && result.json.reason));
    assert.equal(result.json.status, 'blocked');
    assert.ok(result.json.reason.length > 5, args.join(' '));
    assert.equal(result.json.applied, false);
    assert.ok(result.stderr.includes(result.json.reason), 'the reason also goes to stderr');
  }
  for (const option of ['--exclusive', '--write']) {
    const removed = cliRun(['new', '--plan', PLAN, '--path', join(root, 'removed-option'), option, 'src'], repo);
    assert.equal(removed.code, 2);
    assert.ok(removed.json.reason.includes("Unknown option '" + option + "'"));
  }
  // 显式 ID 冲突：拒绝
  const bug = await newTask(repo, { kind: 'bug', title: 'B', worktreePath: join(root, 'bug') });
  await assert.rejects(newTask(repo, { kind: 'bug', title: 'again', taskId: bug.taskId, worktreePath: join(root, 'bug-again') }), /Task already exists/);
  // 现场干净：只有那一个任务、它的工作区和一个保护引用
  assert.deepEqual((await listTasks(repo)).map(task => task.taskId), [bug.taskId]);
  assert.equal(worktrees(repo).length, 2);
  assert.deepEqual(heads(repo), [`refs/heads/${bug.branch}`, 'refs/heads/main']);
  assert.deepEqual(protectRefs(repo), [`${bug.protectRef}=${bug.baseSha}`]);
  assert.equal(git(repo, ['status', '--porcelain']).trim(), '');
  assert.deepEqual(await unregisteredWorktrees(repo), []);
});

test('46 §17.4 installDeps prepares an untouched worktree and selects projects from actual changes, without taking a test lease', async t => {
  const { root } = await scratch(t);
  const { repo } = await remoteFixture(root);
  assert.deepEqual(dependencyProjects(['docs/a.md', 'tools/agent/x.mjs']), ['.', 'server'], 'a change that makes verify run the tooling self-test needs the vitest and tsc of game-server/');
  assert.deepEqual(dependencyProjects(['.github/workflows/x.yml', 'scripts/x.ps1', 'package.json']), ['.', 'server']);
  assert.deepEqual(dependencyProjects(['game-client/src/a.ts']), ['.', 'game', 'server'], 'a change under game-client/ also installs game-server/: candidate verification runs game e2e against the real server and T4 runs server-unit (57)');
  assert.deepEqual(dependencyProjects(['game-server/src/x.ts']), ['.', 'server']);
  assert.deepEqual(dependencyProjects(['shared/types.ts']), ['.', 'game', 'server']);
  assert.deepEqual(dependencyProjects(['game-client', 'game-server/data']), ['.', 'game', 'server']);

  // 三个子工程各放一份锁文件；npm 换成一个只记录调用的替身——真正装依赖要联网和缓存，不在这份自测里跑
  for (const project of ['.', 'game-client', 'game-server']) {
    await mkdir(join(repo, project), { recursive: true });
    await writeFile(join(repo, project, 'package-lock.json'), '{}\n');
  }
  git(repo, ['add', '--', 'package-lock.json', 'game-client/package-lock.json', 'game-server/package-lock.json']);
  git(repo, ['commit', '-q', '-m', 'Package lock fixtures']);
  git(repo, ['push', '-q', 'origin', 'main']);
  const bug = await newTask(repo, { kind: 'bug', title: '装依赖', worktreePath: join(root, 'bug'), deps: false });
  const log = join(root, 'npm.log');
  const mockNpm = join(root, 'npm-fixture.mjs');
  await writeFile(mockNpm, `
import { appendFileSync, mkdirSync } from 'node:fs';
const [command, ...flags] = process.argv.slice(2);
if (command !== 'ci' || !flags.includes('--offline') || process.env.XIAOWANG_HEAVY_LEASE) process.exit(5);
mkdirSync('node_modules');
appendFileSync(process.env.P46_NPM_LOG, process.cwd() + '\\n');
`);
  const previous = { npm_execpath: process.env.npm_execpath, P46_NPM_LOG: process.env.P46_NPM_LOG };
  process.env.npm_execpath = mockNpm;
  process.env.P46_NPM_LOG = log;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // 不带 apply 只看：哪些工程要装、哪些已经有了。不占租约、不调 npm、不改记录
  const planned = await installDeps(repo, bug.taskId, { apply: false });
  assert.deepEqual([planned.applied, planned.projects, planned.pending, planned.installed, planned.deps], [false, ['.', 'game', 'server'], ['.', 'game', 'server'], [], null]);
  assert.equal(existsSync(log), false);
  assert.equal((await readTask(repo, bug.taskId)).deps, undefined);

  const deps = await installDeps(repo, bug.taskId);
  assert.deepEqual(deps.projects, ['.', 'game', 'server']);
  assert.equal(typeof deps.coldStartMs, 'number');
  // npm 的替身按 cwd 记账：只数落在这个任务工作区里的那几次安装
  const installedIn = (worktree) => async () => (await readFile(log, 'utf8')).trim().split('\n')
    .filter((directory) => !relative(worktree, directory).startsWith('..'))
    .map((directory) => relative(worktree, directory) || '.');
  const installed = installedIn(bug.worktreePath);
  assert.deepEqual(await installed(), ['.', 'game-client', 'game-server'], '57: a change under game-client/ installs game-server/ as well, because candidate verification starts the real server for game e2e and T4 runs server-unit');
  assert.ok(existsSync(join(bug.worktreePath, 'game-server', 'package-lock.json')));
  assert.equal(existsSync(join(bug.worktreePath, 'game-server', 'node_modules')), true);
  assert.deepEqual((await readTask(repo, bug.taskId)).deps, deps);
  // 命令行入口：npm run agent:deps -- <id> 不带 --apply 只报，装过的不再装
  const viaCli = cliRun(['deps', '--', bug.taskId], repo);
  assert.equal(viaCli.code, 0, viaCli.stderr);
  assert.deepEqual([viaCli.json.applied, viaCli.json.pending, viaCli.json.installed, viaCli.json.deps.coldStartMs], [false, [], ['.', 'game', 'server'], deps.coldStartMs]);
  // 没有待装工程时也无须进入机器租约。过期的令牌会让进入租约的代码立即失败。
  process.env.XIAOWANG_HEAVY_LEASE = 'expired-fixture-lease';
  try {
    await installDeps(repo, bug.taskId);
  } finally {
    delete process.env.XIAOWANG_HEAVY_LEASE;
  }
  assert.deepEqual(await installed(), ['.', 'game-client', 'game-server']);

  // 只改文档的 Bug 还是只装仓库根：game-server/ 只在改到它、改到 shared/、改到工具自检涉及的路径，或者这次改到 game-client/ 时才装
  const docs = await newTask(repo, { kind: 'bug', title: '只改文档', worktreePath: join(root, 'bug-docs'), deps: false });
  await writeFile(join(docs.worktreePath, 'docs', 'a.md'), '# Local change\n');
  assert.deepEqual((await installDeps(repo, docs.taskId, { apply: false })).projects, ['.']);
  await installDeps(repo, docs.taskId);
  assert.deepEqual(await installedIn(docs.worktreePath)(), ['.'], 'game-server/node_modules is not installed when nothing touches game-server/');
  assert.ok(existsSync(join(docs.worktreePath, 'game-server', 'package-lock.json')));
  assert.equal(existsSync(join(docs.worktreePath, 'game-server', 'node_modules')), false);
  assert.equal(existsSync(join(docs.worktreePath, 'game-client', 'node_modules')), false);
  // 前面那个任务的安装记录没有被动到
  assert.deepEqual(await installed(), ['.', 'game-client', 'game-server']);
  const queue = await queueStatus();
  assert.equal(queue.lease, null);
  assert.deepEqual(queue.queue, []);
});

test('game-only changes also install server dependencies because game e2e and T4 run the real server', async t => {
  const { root } = await scratch(t);
  const { repo } = await remoteFixture(root);
  // game-client/ 下的实际变更（源码、单测、素材、配置）都要连 game-server/ 一起装：
  // agent:release 的候选验证里 game-e2e 由 game-client/tests/e2e/start-server.mjs 起真的服务端（直接 import game-server/src/main.ts），T4 还会跑 server-unit；
  // 候选工作区是新建的，没有 game-server/node_modules 时这两段只会 MODULE_NOT_FOUND。
  for (const path of ['game-client/src/a.ts', 'game-client/tests/unit/a.test.ts', 'game-client/public/a.png', 'game-client/vite.config.ts', 'game-client']) {
    assert.deepEqual(dependencyProjects([path]), ['.', 'game', 'server'], path);
  }
  // 反过来不成立：只改 game-server/ 不装 game-client/；只改文档只装仓库根
  assert.deepEqual(dependencyProjects(['game-server/src/x.ts']), ['.', 'server']);
  assert.deepEqual(dependencyProjects(['docs/a.md']), ['.']);

  // 真装一遍（npm 仍是只记账的替身）：一个只改 game-client/ 的 Bug 工作区里三个子工程都装上，game-server/node_modules 真的在
  for (const project of ['.', 'game-client', 'game-server']) {
    await mkdir(join(repo, project), { recursive: true });
    await writeFile(join(repo, project, 'package-lock.json'), '{}\n');
  }
  git(repo, ['add', '--', 'package-lock.json', 'game-client/package-lock.json', 'game-server/package-lock.json']);
  git(repo, ['commit', '-q', '-m', 'Package lock fixtures']);
  git(repo, ['push', '-q', 'origin', 'main']);
  const bug = await newTask(repo, { kind: 'bug', title: '只改游戏', worktreePath: join(root, 'bug'), deps: false });
  await mkdir(join(bug.worktreePath, 'game-client', 'tests'));
  await writeFile(join(bug.worktreePath, 'game-client', 'tests', 'a.test.ts'), '// game change\n');
  git(bug.worktreePath, ['add', '--', 'game-client/tests/a.test.ts']);
  git(bug.worktreePath, ['commit', '-q', '-m', 'Game change']);
  const log = join(root, 'npm.log');
  const mockNpm = join(root, 'npm-fixture.mjs');
  await writeFile(mockNpm, `
import { appendFileSync, mkdirSync } from 'node:fs';
const [command, ...flags] = process.argv.slice(2);
if (command !== 'ci' || !flags.includes('--offline') || process.env.XIAOWANG_HEAVY_LEASE) process.exit(5);
mkdirSync('node_modules');
appendFileSync(process.env.P57_NPM_LOG, process.cwd() + '\\n');
`);
  const previous = { npm_execpath: process.env.npm_execpath, P57_NPM_LOG: process.env.P57_NPM_LOG };
  process.env.npm_execpath = mockNpm;
  process.env.P57_NPM_LOG = log;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const planned = await installDeps(repo, bug.taskId, { apply: false });
  assert.deepEqual([planned.projects, planned.pending, planned.installed], [['.', 'game', 'server'], ['.', 'game', 'server'], []]);
  assert.equal(existsSync(log), false, 'planning does not call npm');
  const deps = await installDeps(repo, bug.taskId);
  assert.deepEqual(deps.projects, ['.', 'game', 'server']);
  const installed = (await readFile(log, 'utf8')).trim().split('\n').map((directory) => relative(bug.worktreePath, directory) || '.');
  assert.deepEqual(installed, ['.', 'game-client', 'game-server'], 'the game-only worktree gets game-server/node_modules like the other two');
  for (const project of ['.', 'game-client', 'game-server']) assert.equal(existsSync(join(bug.worktreePath, project, 'node_modules')), true, project);
  // 没给 --apply 的命令行入口照旧只报，而且报的是三个都已经有
  const viaCli = cliRun(['deps', '--', bug.taskId], repo);
  assert.equal(viaCli.code, 0, viaCli.stderr);
  assert.deepEqual([viaCli.json.applied, viaCli.json.pending, viaCli.json.installed], [false, [], ['.', 'game', 'server']]);
});
