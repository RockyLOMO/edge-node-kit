import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { worktreeChanges } from '../testing/git.mjs';
import { cancelQueued, queueStatus, recoverLease, runGuarded, withQueueState } from './resources.mjs';
import { canonicalPath, defaultWorktreeRoot, exists, git, owner, ownerStatus, readRegistry, repoContext, transaction, writeRegistry } from './state.mjs';
import {
  FEAT_BRANCH_RE, LIFECYCLE, TASK_SCHEMA_VERSION, classifyTask, featBranchFor, featTaskIdFor,
  grantedPermissions, lifecycleAllows, namedBranchSlug, namedFeatBranchFor, namedFeatTaskIdFor,
  newBugTaskId, planIdentity, protectRefFor, validateRefName, validateTaskSlug,
} from './task-policy.mjs';

const releasedCheckout = new Set(['archived', 'cancelled', 'cleaned']);
const ownsCheckout = task => !task.cleanedAt && !releasedCheckout.has(task.status);
const writableBranch = /^(feat|fix|refactor|test|docs)\/[a-z0-9][a-z0-9-]{0,63}$/;
const taskName = /^[a-z0-9][a-z0-9-]{0,63}$/;

// 资源、权限或冲突导致的阻塞返回退出码 2。
const blocked = (message, fields) => Object.assign(new Error(message), { exitCode: 2 }, fields);

function name(value) {
  if (typeof value !== 'string' || !taskName.test(value)) throw new Error('Task ID must be 1–64 lowercase letters, numbers or hyphens');
  return value;
}

function scopeKey(path) {
  return path.replaceAll('\\', '/').toLowerCase();
}

function contains(parent, path) {
  const left = scopeKey(parent);
  const right = scopeKey(path);
  return left === right || right.startsWith(left + '/');
}

export async function listTasks(cwd = process.cwd(), repo) {
  return (await readRegistry(repo ?? cwd)).tasks;
}

export async function readTaskForWorkspace(cwd = process.cwd()) {
  const repo = repoContext(cwd);
  return (await listTasks(repo.root, repo)).find(task => ownsCheckout(task) && canonicalPath(task.worktreePath) === canonicalPath(repo.root));
}

/** 依赖任务的提交范围用于同步，现算现用，不落盘（46 号 §17.2） */
export async function dependencyRangesFor(cwd, task, tasks = listTasks(cwd)) {
  if (task.kind === 'legacy' || !task.dependsOn?.length) return [];
  const registered = await tasks;
  return task.dependsOn.flatMap(id => {
    const dependency = registered.find(entry => entry.taskId === id);
    const head = dependency && dependencyHead(cwd, dependency);
    return dependency && head ? [{ taskId: id, base: dependency.baseSha, head }] : [];
  });
}

function dependencyHead(cwd, task) {
  const ref = task.branch ? `refs/heads/${task.branch}` : task.protectRef;
  const sha = git(cwd, ['rev-parse', '--verify', '--quiet', ref], { optional: true })?.trim();
  return sha ?? task.main?.sourceSha ?? task.mergedSha ?? null;
}

export async function readTask(cwd, taskId, repo) {
  const tasks = await listTasks(cwd, repo);
  const task = tasks.find(entry => entry.taskId === name(taskId));
  if (!task) throw new Error(`Task not registered: ${taskId}`);
  task.dependencyRanges = await dependencyRangesFor(cwd, task, tasks);
  return task;
}

/** 改任务注册表的一笔短事务：归档、灰度、正式发布往记录里写状态也走这里（不另起一份平行的写法） */
export async function edit(cwd, action, repo = repoContext(cwd)) {
  return transaction(repo.runtime, 'tasks', async () => {
    const state = await readRegistry(repo, { noLock: true });
    const result = action(state.tasks);
    await writeRegistry(repo, state);
    return result;
  });
}

function event(task, status, extras = {}) {
  const date = new Date().toISOString();
  Object.assign(task, extras, { status, updatedAt: date });
  task.events.push({ status, at: date });
  return task;
}

export async function setTaskStatus(cwd, id, status, extras = {}, expected, repo) {
  return edit(cwd, tasks => {
    const task = tasks.find(entry => entry.taskId === id);
    if (!task) throw new Error(`Task not registered: ${id}`);
    if (expected && !expected.includes(task.status)) throw new Error(`Task ${id} is ${task.status}; expected ${expected.join(', ')}`);
    return event(task, status, extras);
  }, repo);
}

/**
 * main 授权绑定当前干净分支的提交。如果同一提交已有灰度回执，保留回执。
 */
export async function grantMain(cwd, id, { apply = true } = {}) {
  const grant = tasks => {
    const task = tasks.find(entry => entry.taskId === name(id));
    if (!task) throw new Error(`Task not registered: ${id}`);
    if (!task.branch || task.kind === 'legacy' || CLOSED.includes(task.status)) throw blocked(`Task ${id} needs an active named task branch`);
    if (task.main.mergedSha) return { ...task, applied: false };
    const state = worktreeState(task.worktreePath);
    if (state.dirty) throw blocked('Granting main requires a clean worktree');
    checkedWorktree(task, state);
    const sourceSha = state.head;
    if (!apply) return { taskId: task.taskId, status: task.status, permissions: grantedPermissions(task.permissions), sourceSha, dryRun: true, applied: false };

    const previous = task.accepted;
    const mergedSha = task.preview.sourceSha === sourceSha ? task.preview.mergedSha : null;
    const alreadyGranted = task.permissions.main === true;
    if (alreadyGranted && previous?.sourceSha === sourceSha && (!mergedSha || previous.mergedSha === mergedSha)) return task;
    const accepted = { sourceSha, mergedSha, at: new Date().toISOString() };
    task.permissions.main = true;
    task.events.push({ type: 'grant', permission: 'main', reacceptance: alreadyGranted, at: accepted.at, by: owner(), sourceSha });
    if (lifecycleAllows(task.status, 'accepted')) event(task, 'accepted', { accepted });
    else Object.assign(task, { accepted, updatedAt: accepted.at });
    return task;
  };
  return apply ? edit(cwd, grant) : grant(await listTasks(cwd));
}

/** worktree list --porcelain 的一条：路径、HEAD、所在的分支（detached 时为 null） */
export function worktreeEntries(cwd) {
  const entries = [];
  for (const field of git(cwd, ['worktree', 'list', '--porcelain', '-z']).split('\0')) {
    if (field.startsWith('worktree ')) entries.push({ path: field.slice(9), head: null, branch: null });
    else if (entries.length && field.startsWith('HEAD ')) entries.at(-1).head = field.slice(5);
    else if (entries.length && field.startsWith('branch refs/heads/')) entries.at(-1).branch = field.slice('branch refs/heads/'.length);
  }
  return entries;
}

/**
 * main 是集成分支。它的常驻 Worktree 不属于任务，也不算未登记。
 * preview 不再是特殊/常驻分支（用户 2026-12-29：preview 约束全部删除，灰度改用 dev 分支）。
 * 其他未登记的工作区（包括 checkout 在 preview 分支上的工作区）由 doctor 报告。
 */
export const STANDING_WORKTREE_BRANCHES = ['main'];

/** 当前实际存在的常驻分支工作区（主检出不算） */
export function standingWorktrees(cwd = process.cwd(), entries = worktreeEntries(cwd)) {
  const main = canonicalPath(entries[0].path);
  return entries
    .filter(entry => canonicalPath(entry.path) !== main && STANDING_WORKTREE_BRANCHES.includes(entry.branch))
    .map(entry => entry.path);
}

/** Linked worktrees that no task owns and that are not a standing branch worktree. One task uses exactly one worktree; a superseded task keeps its worktree until it is cleaned. */
export async function unregisteredWorktrees(cwd = process.cwd(), tasks = listTasks(cwd), entries = worktreeEntries(cwd)) {
  // worktree list 的第一项是主工作区
  const main = canonicalPath(entries[0].path);
  const owned = new Set((await tasks).filter(ownsCheckout).map(task => canonicalPath(task.worktreePath)));
  const standing = new Set(standingWorktrees(cwd, entries).map(canonicalPath));
  return entries.filter(entry => {
    const key = canonicalPath(entry.path);
    return key !== main && !owned.has(key) && !standing.has(key);
  }).map(entry => entry.path);
}

const releaseState = () => ({ sourceSha: null, candidateSha: null, mergedSha: null, status: 'pending' });

function taskRecord({ kind, taskId, title, agent, planNo, planPath, branch, baseSha, worktreePath, dependsOn, priority }) {
  name(taskId);
  if (!['normal', 'urgent'].includes(priority)) throw new Error('Priority must be normal or urgent');
  return {
    schemaVersion: TASK_SCHEMA_VERSION, taskId, kind, title, agent, planNo, planPath, branch, target: 'main', baseSha, worktreePath,
    protectRef: protectRefFor(taskId), sourceHead: null,
    dependsOn: [...new Set(dependsOn.map(name))], priority, permissions: grantedPermissions(),
    preview: releaseState(), main: releaseState(),
    createdAt: new Date().toISOString(), createdBy: owner(), events: [],
  };
}

async function register(cwd, task, key, { apply = true, repo = repoContext(cwd) } = {}) {
  const reserve = tasks => {
    if (task.kind === 'feat') {
      const slug = namedBranchSlug(task.branch);
      const active = slug ? activeNamedTask(tasks, slug) : activePlanTask(tasks, task.planNo);
      if (active) return active;
    }
    const duplicate = tasks.findIndex(entry => entry.taskId === task.taskId);
    const previous = tasks[duplicate];
    if (previous && !(task.kind === 'feat' && !ownsCheckout(previous))) throw new Error(`Task already exists: ${task.taskId}`);
    const conflict = tasks.find(entry => ownsCheckout(entry) &&
      ((task.branch && entry.branch === task.branch) ||
      contains(canonicalPath(entry.worktreePath), key) || contains(key, canonicalPath(entry.worktreePath))));
    if (conflict) throw new Error(`Task conflicts with a reserved branch or worktree path of ${conflict.taskId}`);
    if (apply) {
      if (previous) {
        task.events = [...previous.events];
        tasks.splice(duplicate, 1);
      }
      tasks.push(event(task, 'registered'));
    }
  };
  if (!apply) return reserve(await listTasks(cwd, repo));
  return transaction(repo.runtime, 'tasks', async () => {
    const state = await readRegistry(repo, { noLock: true });
    const result = reserve(state.tasks);
    if (!result) await writeRegistry(repo, state);
    return result;
  });
}

function activePlanTask(tasks, planNo) {
  if (planNo == null) return undefined;
  return tasks.find(entry => entry.kind === 'feat' && entry.planNo === planNo && ownsCheckout(entry));
}

function activeNamedTask(tasks, slug) {
  return tasks.find(entry => entry.kind === 'feat' && namedBranchSlug(entry.branch) === slug && ownsCheckout(entry));
}

const rev = (path, revision) => git(path, ['rev-parse', '--verify', '--quiet', revision], { optional: true })?.trim();
const isAncestor = (path, ancestor, descendant) => git(path, ['merge-base', '--is-ancestor', ancestor, descendant], { optional: true }) !== undefined;
const remoteMain = path => rev(path, 'refs/remotes/origin/main');

/** 本地 main 未落后远端（origin/main 是其祖先或相等，或远端不存在）时优先本地 main，保留未推送提交；本地落后或缺失才退回 origin/main */
function mainBase(path, { fetch = false } = {}) {
  const fetched = fetch && git(path, ['fetch', '--quiet', 'origin'], {
    optional: true, env: { GIT_TERMINAL_PROMPT: '0' },
  }) !== undefined;
  const remote = remoteMain(path);
  const local = rev(path, 'refs/heads/main');
  if (local && (!remote || isAncestor(path, remote, local))) {
    return { sha: local, baseSource: 'local main' };
  }
  if (remote) return { sha: remote, baseSource: fetched ? 'origin/main' : 'cached origin/main' };
  if (local) return { sha: local, baseSource: 'local main' };
  throw blocked('Cannot determine a main baseline from local or remote refs');
}

function freshBugId(tasks, date) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const id = newBugTaskId(date, randomBytes(6).toString('hex'));
    if (!tasks.some(entry => entry.taskId === id)) return id;
  }
  throw new Error('Could not generate an unused Bug task id');
}

function existingFeatBranch(cwd, label, matches) {
  const found = new Map();
  for (const ref of git(cwd, ['for-each-ref', '--format=%(refname)', 'refs/heads/feat/', 'refs/remotes/origin/feat/']).trim().split('\n').filter(Boolean)) {
    const branch = ref.replace(/^refs\/(?:heads|remotes\/origin)\//, '');
    if (matches(branch)) found.set(branch, found.get(branch) || ref.startsWith('refs/heads/'));
  }
  if (found.size > 1) throw blocked(`${label} has more than one Feat branch: ${[...found.keys()].join(', ')}`);
  return found.size ? { branch: [...found.keys()][0], local: found.values().next().value } : null;
}

/** 仓库里（本地或 origin 上）叫 feat/yyyyMM-<planNo> 的分支；计划号相同、月份不同的只能有一个 */
const featBranches = (cwd, planNo) =>
  existingFeatBranch(cwd, `Plan ${planNo}`, branch => FEAT_BRANCH_RE.test(branch) && branch.endsWith(`-${planNo}`));

/** 同一轻量短名的已有分支（跨月份找回，如 feat/202605-foo 对 slug foo） */
const namedBranches = (cwd, slug) =>
  existingFeatBranch(cwd, `Named task ${slug}`, branch => namedBranchSlug(branch) === slug);

/** 一个任务工作区的默认位置：<根目录>/<任务 ID>（领取时 --path 可以换掉） */
export function defaultWorktreePath(taskId, main) {
  return join(defaultWorktreeRoot(main), taskId);
}

/** 主检出里唯一允许放工作区的位置：<主检出>/.worktrees/ 之下（不含根目录自己；2026-12-21 用户定，任务工作区和独立副本都收口在这里） */
export function insideRepositoryWorktreeRoot(main, checkout) {
  const worktreeRoot = join(main, '.worktrees');
  return canonicalPath(worktreeRoot) !== canonicalPath(checkout) && contains(worktreeRoot, checkout);
}

function checkedCheckoutLocation(main, checkout) {
  const key = canonicalPath(checkout);
  const primary = canonicalPath(main);
  const nested = contains(primary, key);
  if (nested && !insideRepositoryWorktreeRoot(main, checkout)) {
    throw new Error('Task worktree must be outside the primary checkout or under .worktrees/');
  }
  let existing = checkout;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  const realCheckout = canonicalPath(resolve(realpathSync(existing), relative(existing, checkout)));
  const realMain = realpathSync(main);
  const expected = nested ? canonicalPath(resolve(realMain, relative(main, checkout))) : key;
  if (realCheckout !== expected || (!nested && contains(canonicalPath(realMain), realCheckout))) {
    throw new Error('Task worktree resolves outside the managed primary checkout directory or through a symlink alias');
  }
}

/** .worktrees/ 在主检出里有没有被 Git 忽略（.gitignore 或 .git/info/exclude 都算） */
function worktreeRootIgnored(main) {
  return git(main, ['check-ignore', '-q', '--', '.worktrees/probe'], { optional: true }) !== undefined;
}

function checkoutPath(cwd, main, taskId, worktreePath, entries = worktreeEntries(cwd)) {
  const requestedPath = worktreePath ?? defaultWorktreePath(taskId, main);
  const checkout = resolve(cwd, requestedPath);
  checkedCheckoutLocation(main, checkout);
  if (insideRepositoryWorktreeRoot(main, checkout) && !worktreeRootIgnored(main)) {
    throw new Error('Task worktrees inside the primary checkout live under .worktrees/, which must be git-ignored first: add a .worktrees/ line to .gitignore');
  }
  const key = canonicalPath(checkout);
  // 第 0 项是主检出本身：工作区收口进主检出以后，它不算「别的 linked worktree」
  if (entries.slice(1).map(entry => canonicalPath(entry.path)).some(path => contains(path, key) || contains(key, path))) {
    throw new Error('Task worktree must be independent of linked worktrees');
  }
  return { checkout, key };
}

function assertNewBranch(cwd, branch) {
  if (rev(cwd, `refs/heads/${branch}`) || rev(cwd, `refs/remotes/origin/${branch}`)) {
    throw new Error(`Task branch already exists: ${branch}`);
  }
}

/**
 * 保护引用只前进：HEAD 领先时 CAS 推进到 HEAD；HEAD 不包含引用当前的提交（被回退或改写）时不动，
 * strict 直接报错。
 */
function advanceProtectRef(path, ref, head, { strict = false, previous = rev(path, ref) } = {}) {
  if (previous === head) return head;
  // 对象 ID 的长度就是该仓库哈希的长度：新引用的 CAS 旧值是同样长度的全零 OID
  if (previous === undefined) git(path, ['update-ref', ref, head, '0'.repeat(head.length)]);
  else if (isAncestor(path, previous, head)) git(path, ['update-ref', ref, head, previous]);
  else if (strict) throw new Error(`Worktree HEAD ${head.slice(0, 12)} does not descend from ${ref} (${previous.slice(0, 12)})`);
  else return previous;
  return head;
}

/**
 * Feat / Bug 工作区第一次登记保护引用：引用必须还不存在（CAS 的旧值是同长度的全零 OID）；HEAD 是刚才检出的那个提交。
 * 计划任务的 ID 是定死的：上一次登记留下的引用还在时，只允许把它前进到现在的 HEAD。
 */
function pinProtectRef(task, head) {
  try {
    git(task.worktreePath, ['update-ref', task.protectRef, head, '0'.repeat(head.length)]);
  } catch (error) {
    if (!/reference already exists|cannot lock ref/.test(error.message)) throw error;
    advanceProtectRef(task.worktreePath, task.protectRef, head, { strict: true });
  }
  return head;
}

const started = (cwd, task, extra, repo) => setTaskStatus(cwd, task.taskId, 'running', extra, ['registered'], repo);

/** 登记、准备 Worktree、登记保护引用；失败时保留已有内容 */
async function registerAndOpen(cwd, claim, repo, apply) {
  const { task, key, add, switchBranch } = claim;
  const existing = await register(cwd, task, key, { apply, repo });
  if (existing) return { ...existing, resumed: true };
  if (!apply) return { ...task, dryRun: true, applied: false, would: { worktree: add ? ['git', ...add] : switchBranch ? ['git', 'switch', '-c', task.branch] : 'register the existing worktree', protectRef: task.protectRef } };
  try {
    if (add) git(repo.root, add);
    if (switchBranch) git(task.worktreePath, ['switch', '-c', task.branch]);
    if (claim.fastForward) git(task.worktreePath, ['merge', '--ff-only', claim.fastForward]);
    const head = claim.fastForward ?? claim.head;
    if (rev(task.worktreePath, 'HEAD') !== head) throw new Error('Task branch moved while opening the worktree');
    return await started(cwd, task, { sourceHead: pinProtectRef(task, head) }, repo);
  } catch (error) {
    // Preserve potentially partial checkout content.
    if (!(await exists(task.worktreePath))) {
      await setTaskStatus(cwd, task.taskId, 'cancelled', { failure: error.message }, ['registered'], repo);
    } else {
      await setTaskStatus(cwd, task.taskId, 'failed', { failure: error.message }, ['registered'], repo);
    }
    throw error;
  }
}

/** apply 且未 --no-deps 时，在已落地的任务工作区里进程内准备依赖（installDeps 幂等：已有 node_modules 的工程不动） */
async function withAutoDeps(cwd, result, { apply, deps, installDepsFn }) {
  if (!apply || deps === false || result.dryRun || !result.taskId || !result.worktreePath) return result;
  if (!existsSync(join(result.worktreePath, '.git'))) return result;
  const installed = await installDepsFn(cwd, result.taskId, { apply: true });
  return { ...result, deps: installed };
}

export async function newTask(cwd, {
  kind, plan, bug, name: slugArg, title, taskId, agent = 'local', worktreePath,
  dependsOn = [], priority = 'normal', apply = true, date = new Date(),
  deps = true, installDepsFn = installDeps,
} = {}) {
  kind ??= classifyTask({ plan, bug, name: slugArg, title }).kind;
  if (kind === 'none') throw new Error('Discussion, review and docs-only work need no task');
  if (!['feat', 'bug'].includes(kind)) throw new Error(`Unknown task kind: ${kind}`);
  if (slugArg && (plan || bug)) throw new Error('--name is mutually exclusive with --plan and --bug');
  if (kind === 'bug') title = classifyTask({ bug: true, title }).title;
  const autoDeps = result => withAutoDeps(cwd, result, { apply, deps, installDepsFn });
  const repo = repoContext(cwd);
  // worktree list 的第一项是主工作区；这一次列出的结果整段复用，省掉重复的 git 进程
  const entries = worktreeEntries(repo.root);
  const main = entries[0].path;
  const tasks = (await readRegistry(repo)).tasks;
  const common = { kind, title: title ?? taskId, agent, dependsOn, priority };
  if (kind === 'feat') {
    const slug = slugArg ? validateTaskSlug(slugArg) : null;
    const { planNo, planPath } = slug ? { planNo: null, planPath: null } : planIdentity(plan, { repoRoot: repo.root });
    // 同一计划或同一短名的活动工作区可由后续会话接手，沿用分支和基线。
    const existing = slug ? activeNamedTask(tasks, slug) : activePlanTask(tasks, planNo);
    if (existing) return autoDeps({ ...existing, resumed: true });
    const { sha: mainSha, baseSource } = mainBase(repo.root, { fetch: apply });
    // 分支已经存在但没有登记：本地分支直接检出，只在远端的新建跟踪分支；名字（月份）保持原样
    const found = slug ? namedBranches(repo.root, slug) : featBranches(repo.root, planNo);
    const branchName = found?.branch ?? (slug ? namedFeatBranchFor(slug, date) : featBranchFor(planNo, date));
    const source = found ? (found.local ? `refs/heads/${branchName}` : `refs/remotes/origin/${branchName}`) : null;
    const tip = source && rev(repo.root, source);
    const checkedOut = found?.local && entries.find(entry => entry.branch === branchName);
    const reopening = tasks.some(entry => entry.kind === 'feat' && entry.status === 'cleaned' &&
      (slug ? namedBranchSlug(entry.branch) === slug : entry.planNo === planNo));
    const fastForward = reopening && !checkedOut && tip && tip !== mainSha && isAncestor(repo.root, tip, mainSha) ? mainSha : null;
    const baseSha = tip ? git(repo.root, ['merge-base', mainSha, tip]).trim() : mainSha;
    const id = found ? branchName.replace('/', '-') : (slug ? namedFeatTaskIdFor(slug, date) : featTaskIdFor(planNo, date));
    const task = taskRecord({ ...common, title: title ?? id, taskId: id, planNo, planPath, branch: branchName, baseSha: fastForward ?? baseSha, worktreePath });
    task.baseSource = baseSource;
    if (checkedOut) {
      // 分支已经检出在某个 Worktree 里：登记它，不新建
      if (canonicalPath(checkedOut.path) === canonicalPath(main)) throw new Error('The plan branch is checked out in the primary checkout; move it to a linked worktree first');
      checkedCheckoutLocation(main, checkedOut.path);
      return autoDeps(await registerAndOpen(cwd, { task: { ...task, worktreePath: checkedOut.path }, key: canonicalPath(checkedOut.path), head: checkedOut.head, add: null }, repo, apply));
    }
    const { checkout: path, key } = checkoutPath(cwd, main, id, worktreePath, entries);
    if (await exists(path)) throw new Error(`Worktree path already exists: ${path}`);
    const add = !source ? ['worktree', 'add', '-b', branchName, '--', path, baseSha]
      : found.local ? ['worktree', 'add', '--', path, branchName]
        : ['worktree', 'add', '--track', '-b', branchName, '--', path, source];
    return autoDeps(await registerAndOpen(cwd, { task: { ...task, worktreePath: path }, key, head: tip ?? baseSha, add, fastForward }, repo, apply));
  }
  // Bug 的 ID 带随机段：撞上已有任务就重新生成；显式给的 ID 冲突则拒绝
  const id = taskId ?? freshBugId(tasks, date);
  name(id);
  if (tasks.some(entry => entry.taskId === id)) throw new Error(`Task already exists: ${id}`);
  const { sha: baseSha, baseSource } = mainBase(repo.root, { fetch: apply });
  const branchName = `fix/${id}`;
  assertNewBranch(repo.root, branchName);
  const { checkout: path, key } = checkoutPath(cwd, main, id, worktreePath, entries);
  if (await exists(path)) throw new Error(`Worktree path already exists: ${path}`);
  const task = { ...taskRecord({ ...common, title, taskId: id, planNo: null, planPath: null, branch: branchName, baseSha, worktreePath: path }), baseSource };
  return autoDeps(await registerAndOpen(cwd, { task, key, head: baseSha, add: ['worktree', 'add', '-b', branchName, '--', path, baseSha] }, repo, apply));
}

/** 登记已有的 linked Worktree。接手未登记的 detached Worktree 时，从当前 HEAD 创建任务分支。 */
export async function adoptTask(cwd, {
  taskId, title, agent = 'local', branch, worktreePath, dependsOn = [],
  priority = 'normal',
  detached = false, plan, apply = true, date = new Date(),
} = {}) {
  const repo = repoContext(cwd);
  // worktree list 的第一项是主工作区
  const entries = worktreeEntries(repo.root);
  const key = canonicalPath(resolve(cwd, worktreePath ?? ''));
  const checkout = worktreePath && entries.slice(1).find(entry => canonicalPath(entry.path) === key);
  if (!checkout) {
    throw new Error('Adopt requires an existing linked worktree of this repository');
  }
  worktreePath = checkout.path;
  checkedCheckoutLocation(entries[0].path, worktreePath);
  const tasks = (await readRegistry(repo)).tasks;
  if (detached && (taskId || branch || plan)) throw new Error('Detached adoption derives the Bug task ID and branch');
  if (detached && checkout.branch) throw new Error('The worktree is not detached');
  if (!detached && (!checkout.branch || (branch && checkout.branch !== branch))) {
    throw new Error('The worktree is not on the declared --branch');
  }
  const holder = tasks.find(entry => ownsCheckout(entry) && canonicalPath(entry.worktreePath) === key);
  if (holder) {
    if (taskId && holder.taskId !== taskId) throw blocked(`The worktree is registered as ${holder.taskId}`);
    checkedWorktree(holder);
    if (apply) await bumpProtectRef(cwd, holder.taskId, repo);
    return { ...await readTask(cwd, holder.taskId, repo), resumed: true, ...(!apply ? { dryRun: true, applied: false } : {}) };
  }
  branch = checkout.branch;
  const namedSlug = namedBranchSlug(branch);
  const feat = FEAT_BRANCH_RE.test(branch ?? '') || namedSlug !== null;
  const kind = feat ? 'feat' : 'bug';
  let identity = { planNo: null, planPath: null };
  if (feat) {
    const derived = branch.replace('/', '-');
    if (taskId && taskId !== derived) throw new Error(`The task ID of ${branch} must be ${derived}`);
    taskId = derived;
    if (namedSlug !== null) {
      if (plan) throw new Error(`Named Feat branch ${branch} does not belong to a numbered plan document`);
    } else {
      identity.planNo = validateRefName(branch).planNo;
      if (plan) {
        const document = planIdentity(plan, { repoRoot: repo.root });
        if (document.planNo !== identity.planNo) throw new Error(`Plan document ${plan} belongs to a different plan than branch ${branch}`);
        identity = document;
      }
    }
  } else if (detached) {
    title = classifyTask({ bug: true, title }).title;
    taskId = freshBugId(tasks, date);
    branch = `fix/${taskId}`;
    assertNewBranch(repo.root, branch);
  } else {
    if (plan || !writableBranch.test(branch)) throw new Error('Adopt a plan branch or an existing feat/, fix/, refactor/, test/ or docs/ branch');
    taskId ??= branch.startsWith('fix/') ? branch.slice(4) : freshBugId(tasks, date);
  }
  const { sha: mainSha, baseSource } = mainBase(repo.root);
  const baseSha = git(repo.root, ['merge-base', mainSha, checkout.head]).trim();
  const task = taskRecord({
    kind, taskId, title: title ?? taskId, agent, ...identity, branch, baseSha, worktreePath, dependsOn, priority,
  });
  task.baseSource = baseSource;
  return registerAndOpen(cwd, { task, key, head: checkout.head, switchBranch: detached }, repo, apply);
}

/** git status --porcelain=v2 --branch 一次给出 HEAD、所在的分支（detached 时为空串）和脏不脏 */
function worktreeState(path) {
  const records = git(path, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z']).split('\0');
  const header = name => records.find(record => record.startsWith(`# branch.${name} `))?.slice(`# branch.${name} `.length);
  const branch = header('head');
  return { head: header('oid'), branch: branch === '(detached)' ? '' : branch, dirty: records.some(record => record && !record.startsWith('#')) };
}

export function checkedWorktree(task, state = worktreeState(task.worktreePath)) {
  const path = task.worktreePath;
  // 工作区根目录才有 .git（链接工作区是一个 .git 文件）；目录被挪走或只剩子目录时对不上
  if (!existsSync(join(path, '.git')) || state.branch !== (task.branch ?? '')) {
    throw new Error(`Worktree or branch no longer matches task ${task.taskId}`);
  }
  const protectedHead = task.kind !== 'legacy' && (state.refSha ?? rev(path, task.protectRef));
  if (protectedHead && !isAncestor(path, protectedHead, state.head)) {
    throw new Error(`Worktree HEAD ${state.head.slice(0, 12)} does not descend from ${task.protectRef} (${protectedHead.slice(0, 12)})`);
  }
  return path;
}

export function committedChangedPaths(path, from, to = 'HEAD') {
  return git(path, ['diff', '--name-only', '--no-renames', '-z', from, to, '--']).split('\0').filter(Boolean);
}

function changesAgainst(path, targetSha) {
  const base = git(path, ['merge-base', targetSha, 'HEAD']).trim();
  const paths = [...new Set(worktreeChanges(path, base).flatMap(change => change.oldPath
    ? [change.oldPath, change.path]
    : [change.path]))];
  return { base, paths };
}

/** 把保护引用推进到工作区 HEAD，记录里的 sourceHead 跟着更新。legacy 任务没有受管的保护引用。 */
async function bumpProtectRef(cwd, taskId, repo) {
  const task = await readTask(cwd, taskId, repo);
  if (task.kind === 'legacy' || !(await exists(task.worktreePath))) return null;
  return advance(cwd, task, repo, worktreeState(task.worktreePath));
}

async function advance(cwd, task, repo = repoContext(cwd), state) {
  const path = task.worktreePath;
  // 46 号之前的旧任务没有受管的保护引用：查看、同步、清理都不给它建引用，也不改它的记录（分支本身就保着提交）
  if (task.kind === 'legacy') return null;
  // 工作区已经不在任务名下（切到了别的分支）：引用不动，由调用方的检查去报
  if (!existsSync(join(path, '.git')) || state.branch !== (task.branch ?? '')) return null;
  const sha = advanceProtectRef(path, task.protectRef, state.head);
  state.refSha = sha;
  if (task.sourceHead !== sha) {
    task.sourceHead = sha;
    await edit(cwd, tasks => {
      const entry = tasks.find(entry => entry.taskId === task.taskId);
      if (entry) Object.assign(entry, { sourceHead: sha, updatedAt: new Date().toISOString() });
    }, repo);
  }
  return { name: task.protectRef, sha, matchesHead: sha === state.head, diverged: sha !== state.head };
}

const CLOSED = ['archived', 'cleaned', 'superseded'];

export async function taskDetail(cwd, id) {
  const repo = repoContext(cwd);
  const task = await readTask(cwd, id, repo);
  if (CLOSED.includes(task.status)) return task;
  if (!(await exists(task.worktreePath))) return { ...task, checkoutMissing: true };
  const path = task.worktreePath;
  const state = worktreeState(path);
  const protectRef = await advance(cwd, task, repo, state);
  checkedWorktree(task, state);
  const targetSha = remoteMain(path) ?? task.baseSha;
  const [behind, ahead] = git(path, ['rev-list', '--left-right', '--count', targetSha + '...HEAD']).trim().split(/\s+/).map(Number);
  const changes = changesAgainst(path, targetSha);
  return {
    ...task, head: state.head, targetSha, behind, ahead, dirty: state.dirty, ...changes,
    evidenceStale: task.readyHead ? task.readyHead !== state.head || state.dirty : null,
    // protectRef 仍是引用名（记录字段）；它现在指向哪里、是否等于 HEAD 另列
    protectRefSha: protectRef?.sha ?? null,
    protectRefMatchesHead: protectRef ? protectRef.matchesHead : null,
    lifecycle: task.kind === 'legacy' ? undefined : { state: task.status, next: LIFECYCLE.filter(to => lifecycleAllows(task.status, to)) },
  };
}

/** 同步合入最新 origin/main 和显式登记的依赖，保留工作分支的提交历史。 */
export async function syncTask(cwd, id, apply) {
  const detail = await taskDetail(cwd, id);
  const path = detail.worktreePath;
  if (!detail.branch || !(await exists(detail.worktreePath))) throw blocked(`Task ${id} needs its named worktree before syncing`);
  const { sha: source, baseSource } = mainBase(path, { fetch: apply });
  const ranges = detail.dependencyRanges ?? [];
  const [behind] = git(path, ['rev-list', '--left-right', '--count', source + '...HEAD']).trim().split(/\s+/).map(Number);
  const missing = ranges.filter(range => !isAncestor(path, range.head, 'HEAD')).map(range => range.taskId);
  if (!behind && !missing.length) return { ...detail, sourceSha: source, baseSource, action: 'up-to-date', applied: false };
  if (detail.dirty) throw new Error('Commit or preserve worktree changes before syncing');
  const action = 'merge';
  if (!apply) return { ...detail, sourceSha: source, baseSource, action, dependencies: missing, applied: false };
  const canReturnToRunning = detail.status === 'running' || lifecycleAllows(detail.status, 'running');
  if (canReturnToRunning) await setTaskStatus(cwd, id, 'running', { readyHead: null }, [detail.status]);
  try {
    if (behind) git(path, ['merge', '--no-edit', source]);
    for (const taskId of missing) git(path, ['merge', '--no-edit', ranges.find(range => range.taskId === taskId).head]);
  } catch (error) {
    if (canReturnToRunning) await setTaskStatus(cwd, id, 'conflict', { failure: error.message }, ['running']);
    throw error;
  }
  return { ...await taskDetail(cwd, id), sourceSha: source, baseSource, action, dependencies: missing, applied: true };
}

/** 只放开本任务自己的东西：还在排队的请求取消，持有者已死、受管进程都已确认退出的租约收回。不结束任何进程。 */
async function releaseTaskResources(taskId, path) {
  const own = item => !!item && (item.taskId === taskId || canonicalPath(item.worktree) === canonicalPath(path));
  const released = [];
  for (const item of (await queueStatus()).queue.filter(own)) {
    await cancelQueued(item.token);
    released.push({ cancelled: item.token });
  }
  const lease = (await queueStatus()).lease;
  if (lease && own(lease) && ownerStatus(lease) === 'dead') {
    await recoverLease(lease.token);
    released.push({ recovered: lease.token });
  }
  return released;
}

// 会让 verify 跑工具自检的路径：tools/、scripts/、.github/ 和各处的依赖、TypeScript、Vite、Vitest、Playwright 配置（tools/testing/registry.mjs 把它们定为第四级）
const TOOLING_PATH = /^(?:tools|scripts|\.github)\/?|(?:^|\/)(?:package(?:-lock)?\.json|tsconfig(?:\.[\w-]+)?\.json|(?:vite|vitest|playwright)\.config\.[^/]+)$|^(?:\.|game-client|game-server)$/;

/** 逻辑项目 key（'game'/'server'/'.'）到磁盘目录名的唯一映射（顶层目录 2026-12-25 改名为 game-client/game-server） */
export const projectDir = project => (project === 'game' ? 'game-client' : project === 'server' ? 'game-server' : project);

/**
 * 变更涉及哪些子工程（46 号 §17.4）：仓库根总要有（各工程从根解析 Playwright），shared/ 两边都用。
 * 会让 verify 跑工具自检的改动也要装 server：自检里的回归门禁用例跑的是真的 vitest 和 tsc，用的是 game-server/node_modules 里那一份，
 * 少了它们这几条用例只能跳过，证据也就不成立。
 * 碰到 game-client/ 的同样要装 server：候选的 game-e2e 起的是真服务端（game-client/tests/e2e/start-server.mjs
 * 直接 import game-server/src/main.ts），T4 还会跑 server-unit。新的候选工作区里没有 game-server/node_modules 就是 MODULE_NOT_FOUND，发布直接失败。
 * 只改 docs/ 的任务不受影响：还是只装仓库根。
 */
export function dependencyProjects(paths) {
  const touches = prefix => paths.some(path => contains(prefix, path));
  const tooling = paths.some(path => TOOLING_PATH.test(path));
  const needsServer = touches('game-server') || touches('shared') || tooling || touches('game-client');
  return ['.', ...['game', 'server'].filter(project => (project === 'server' ? needsServer : touches(projectDir(project)) || touches('shared')))];
}

/**
 * 按工作区实际变更装依赖；没有变更时准备现有工程。使用 npm 本地缓存（--offline）。
 * 已经有 node_modules 的工程不动（npm ci 会先把它删掉），没有锁文件的工程不装；结果记在任务记录的 deps 里。
 * 不带 apply 只报哪些工程要装（不占租约、不改记录）。
 */
export async function installDeps(cwd, taskId, { apply = true } = {}) {
  const repo = repoContext(cwd);
  const task = await readTask(cwd, taskId, repo);
  const path = checkedWorktree(task);
  const targetSha = remoteMain(path) ?? task.baseSha;
  const { paths } = changesAgainst(path, targetSha);
  const projects = paths.length ? dependencyProjects(paths) : [];
  if (!paths.length) {
    for (const project of ['.', 'game', 'server']) {
      if (await exists(join(path, projectDir(project), 'package-lock.json'))) projects.push(project);
    }
  }
  const pending = [];
  for (const project of projects) {
    const directory = join(path, projectDir(project));
    if (!(await exists(join(directory, 'node_modules'))) && (await exists(join(directory, 'package-lock.json')))) pending.push(project);
  }
  if (!apply) return { taskId, path, projects, pending, installed: projects.filter(project => !pending.includes(project)), deps: task.deps ?? null, applied: false };
  const startedAt = performance.now();
  if (pending.length) {
    const npm = process.env.npm_execpath ?? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const cancelDir = join(repo.runtime, 'jobs');
    await mkdir(cancelDir, { recursive: true });
    for (const project of pending) {
      const directory = join(path, projectDir(project));
      if (await exists(join(directory, 'node_modules'))) continue;
      const code = await runGuarded(process.execPath, [npm, 'ci', '--offline', '--no-audit', '--no-fund'], {
        cwd: directory, cancelDir, timeoutMs: 60 * 60_000,
      });
      if (code !== 0) throw blocked(`Dependency setup for ${project} exited ${code}`, { project });
    }
  }
  const deps = { projects, coldStartMs: Math.round(performance.now() - startedAt), at: new Date().toISOString() };
  await edit(cwd, tasks => {
    const entry = tasks.find(entry => entry.taskId === task.taskId);
    if (entry) Object.assign(entry, { deps, updatedAt: deps.at });
  }, repo);
  return deps;
}

function mergedInMain(cwd, head) {
  const main = git(cwd, ['ls-remote', '--exit-code', 'origin', 'refs/heads/main'], {
    optional: true, env: { GIT_TERMINAL_PROMPT: '0' },
  })?.split('\t')[0];
  return { merged: !!main && isAncestor(cwd, head, main), mergedSha: main ?? null };
}

function cleanupCheckout(cwd, task, tasks) {
  const [primary, ...linked] = worktreeEntries(cwd);
  const key = canonicalPath(task.worktreePath);
  const entry = linked.find(item => canonicalPath(item.path) === key);
  const owners = tasks.filter(item => ownsCheckout(item) && canonicalPath(item.worktreePath) === key);
  if (!entry || (entry.branch ?? null) !== (task.branch ?? null) || owners.length !== 1 || owners[0].taskId !== task.taskId) {
    throw new Error(`Refusing to remove a worktree without matching ownership for task ${task.taskId}`);
  }
  checkedCheckoutLocation(primary.path, entry.path);
  if (canonicalPath(repoContext(entry.path).gitRoot) !== canonicalPath(repoContext(cwd).gitRoot)) {
    throw new Error(`Refusing to remove a worktree without matching ownership for task ${task.taskId}`);
  }
  return primary.path;
}

const CLEAN_PROTECTED_BRANCHES = new Set(['main', 'master']);

export async function cleanTask(cwd, taskId, apply) {
  if (!apply) return inspectCleanup(cwd, taskId, false);
  const repo = repoContext(cwd);
  const task = await readTask(cwd, taskId, repo);
  cleanupCheckout(cwd, task, await listTasks(cwd, repo));
  const { withJobRegistry } = await import('../testing/jobs.mjs');
  await releaseTaskResources(taskId, task.worktreePath);
  // 有活动资源或分支不可清理时在任何 commit/push 之前拒绝，不产生远端副作用
  const pre = await inspectCleanup(repo.root, taskId, false, repo);
  if (!pre.cleanable) throw blocked('Worktree cleanup is blocked by active resources or a protected/detached branch');
  const path = pre.path;
  const branch = pre.branch;
  const committed = pre.dirty;
  if (committed) {
    git(path, ['add', '-A'], { env: { GIT_TERMINAL_PROMPT: '0' } });
    git(path, ['commit', '--quiet', '-m', `chore(worktree): save ${task.taskId} worktree before cleanup`], { env: { GIT_TERMINAL_PROMPT: '0' } });
  }
  const state = worktreeState(path);
  if (state.dirty) throw blocked(`Worktree ${path} still has uncommitted changes after commit`);
  const { pushFastForward } = await import('./integration.mjs');
  if (!pushFastForward(path, state.head, `refs/heads/${branch}`)) {
    throw blocked(`Push of branch ${branch} (${state.head.slice(0, 12)}) to origin is not a fast-forward; sync the branch manually before cleanup`);
  }
  return transaction(repo.runtime, 'task-' + task.taskId, () =>
    withJobRegistry(join(repo.runtime, 'jobs'), () => inspectCleanup(repo.root, taskId, true, repo, { committed, pushedSha: state.head })));
}

async function inspectCleanup(cwd, taskId, apply, repo = repoContext(cwd), prepared = null) {
  const task = await readTask(cwd, taskId, repo);
  const primary = cleanupCheckout(cwd, task, await listTasks(cwd, repo));
  const state = worktreeState(task.worktreePath);
  const path = checkedWorktree(task, state);
  const { merged, mergedSha } = mergedInMain(cwd, state.head);
  const branch = state.branch || task.branch || null;
  const own = item => !!item && (item.taskId === taskId || canonicalPath(item.worktree) === canonicalPath(path));
  const queue = await queueStatus();
  const queued = queue.queue.filter(own).map(item => item.token);
  const lease = queue.lease && own(queue.lease) ? { token: queue.lease.token, owner: ownerStatus(queue.lease) } : null;
  const { activeWorkspaceJobIds } = await import('../testing/jobs.mjs');
  const jobs = await activeWorkspaceJobIds(join(repo.runtime, 'jobs'), path);
  const report = {
    taskId, path, branch, merged, mergedSha, dirty: state.dirty, queued, lease, jobs,
    scheduled: queued.length > 0 || !!lease || jobs.length > 0,
  };
  // 清理本地 worktree 的前提：代码已 commit 并 push 到 origin；只移除 worktree，分支保留由用户手动处理。
  const cleanable = !report.scheduled && !!branch && !CLEAN_PROTECTED_BRANCHES.has(branch);
  if (!apply) return { ...report, cleanable, applied: false };
  if (!cleanable) throw blocked('Worktree cleanup is blocked by active resources or a protected/detached branch');
  if (report.dirty) throw blocked('Worktree cleanup is blocked by uncommitted changes');
  const protectedHead = task.kind !== 'legacy' && rev(primary, task.protectRef);
  await withQueueState(queue => {
    if (queue.queue.some(own) || own(queue.lease)) throw new Error('Worktree cleanup is blocked by active resources');
    git(primary, ['worktree', 'remove', '--', path]);
  });
  if (protectedHead && isAncestor(primary, protectedHead, state.head)) git(primary, ['update-ref', '-d', task.protectRef, protectedHead]);
  const pushedSha = prepared?.pushedSha ?? state.head;
  const closed = await setTaskStatus(primary, taskId, 'cleaned', {
    mergedSha, pushedSha, remoteBranch: branch, cleanedAt: new Date().toISOString(),
  });
  return { ...report, cleanable, committed: prepared?.committed ?? false, pushedSha, applied: true, status: closed.status };
}
