import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertRegressionGate } from '../testing/regression-gate.mjs';
import { runManaged, withHeavyLease } from './resources.mjs';
import { canonicalPath, exists, git, repoContext } from './state.mjs';
import { checkedWorktree, committedChangedPaths, dependencyProjects, edit, projectDir } from './tasks.mjs';

async function verificationModule(path, module) {
  return import(pathToFileURL(join(path, 'tools', 'testing', module)).href);
}

export const rev = (path, revision) => git(path, ['rev-parse', '--verify', '--quiet', revision], { optional: true })?.trim();
export const isAncestor = (path, ancestor, descendant) => !!ancestor && !!descendant && git(path, ['merge-base', '--is-ancestor', ancestor, descendant], { optional: true }) !== undefined;

// 一个目录属于哪个仓库在一次进程里不会变；候选工作区的路径每次都是新的。重复问 git 只是浪费（每次一个进程）
const contexts = new Map();
export function repoOf(cwd) {
  const key = canonicalPath(cwd);
  if (!contexts.has(key)) contexts.set(key, repoContext(cwd));
  return contexts.get(key);
}

/** 远端分支现在指向哪：只问一句 ls-remote，不动本地的远端跟踪引用。远端没有这个分支时为 null */
export function remoteTip(path, ref) {
  try {
    return git(path, ['ls-remote', '--heads', 'origin', ref], { env: { GIT_TERMINAL_PROMPT: '0' } }).trim().split('\t')[0] || null;
  } catch (error) {
    throw blocked(`Cannot reach origin: ${error.message}; integration is blocked until the remote is reachable`);
  }
}

// 需要用户处理的阻塞（资源 / 权限 / 冲突）是退出码 2；证据过期、验收过期、重试后目标仍在动是 3（46 号 §4.2）
export const blocked = (message, fields) => Object.assign(new Error(message), { exitCode: 2 }, fields);
export const stale = (message, fields) => Object.assign(new Error(message), { exitCode: 3 }, fields);

/** fetch 失败即阻塞：不拿过时的远端引用做归档、集成或发布 */
export function fetchOrigin(path) {
  try {
    git(path, ['fetch', '--quiet', '--prune', 'origin'], { env: { GIT_TERMINAL_PROMPT: '0' } });
  } catch (error) {
    throw blocked(`Cannot fetch origin: ${error.message}; integration is blocked until the remote is reachable`);
  }
}

/** fetch 之后的远端分支；远端没有这个分支时为 null */
export function fetchedRef(path, ref) {
  fetchOrigin(path);
  return rev(path, ref) ?? null;
}

/** 这个任务已经进了哪个目标：旧任务记在 mergedSha，Feat / Bug 记在各自的 preview / main 块里 */
export const integratedSha = (task, target) => task?.[target]?.mergedSha ?? (target === 'main' ? task?.mergedSha : null) ?? null;

/** 改一条任务记录（短事务，不跨验证）：expected 限定当前状态，改动连同事件一起记下来 */
export function updateTask(cwd, id, change, { expected, repo = repoContext(cwd) } = {}) {
  return edit(cwd, tasks => {
    const task = tasks.find(entry => entry.taskId === id);
    if (!task) throw new Error(`Task not registered: ${id}`);
    if (expected && !expected.includes(task.status)) throw new Error(`Task ${id} is ${task.status}; expected ${expected.join(', ')}`);
    const at = new Date().toISOString();
    const event = { at, ...change(task, at) };
    task.updatedAt = at;
    task.events.push(event);
    return task;
  }, repo);
}

/** 候选工作区没有任务登记：强制回归集合只在清单真的存在时才带上（没有清单的 Feat 不带，和 runner.mjs 一致） */
const manifestOf = (root, taskId) => join(root, 'tools', 'testing', 'regressions', taskId + '.json');
export const regressionId = (root, taskId) => existsSync(manifestOf(root, taskId)) ? taskId : null;

export async function verificationPlan(path, taskId, base, coverage, dependencyRoot) {
  const { createPlan } = await verificationModule(path, 'impact.mjs');
  return createPlan({ root: path, base, taskId, regressionTaskId: regressionId(path, taskId), coverage, dependencyRoot });
}

function readReport(evidence) {
  try {
    return JSON.parse(readFileSync(evidence.reportPath, 'utf8'));
  } catch {
    return null;
  }
}

const reportMatchesCommits = (report, plan) => report?.plan?.baseSha === plan.baseSha && report.plan.headSha === plan.headSha;

/**
 * 门禁用当前的回归规则核对候选工作区里的清单、代码和验证报告。
 */
function regressionGate(root, { taskId, kind, plan, baseSha, headSha, sourceSha = headSha, evidence, phase }) {
  const gate = assertRegressionGate({
    root, taskId, kind, changedPaths: plan.changedFiles ?? [], baseSha: baseSha ?? plan.baseSha, headSha, sourceSha, evidence,
  });
  if (!gate.ok) throw Object.assign(new Error(`Regression gate blocked at ${phase}: ${gate.reasons.join('; ')}`), { exitCode: gate.code, reasons: gate.reasons });
  return gate;
}

/**
 * 候选的门禁：候选自己的计划、这次验证留下的证据、回归门禁。
 * 验证报告对应目标基线上的候选提交。回归基线仍取任务登记的源基线。
 */
export async function candidateGate(path, { taskId, kind, baseSha, sourceBaseSha, headSha, sourceSha, phase, coverage }) {
  const { readValidEvidence } = await verificationModule(path, 'evidence.mjs');
  const plan = await verificationPlan(path, taskId, baseSha, coverage);
  if (plan.blocked?.length) throw blocked(`Verification plan is blocked: ${plan.blocked.join('; ')}`);
  const evidence = await readValidEvidence(path, plan);
  if (!evidence || !reportMatchesCommits(readReport(evidence), plan)) throw stale('The verification of the candidate left no currently valid evidence for its own plan');
  return candidateProof(path, { taskId, kind, sourceBaseSha, headSha, sourceSha, phase }, plan, evidence);
}

export function candidateProof(path, { taskId, kind, sourceBaseSha, headSha, sourceSha, phase }, plan, evidence) {
  const state = checkoutState(path);
  if (state.dirty || plan.headSha !== headSha || state.head !== headSha) throw new Error('Candidate changed during verification');
  const gate = regressionGate(path, { taskId, kind, plan, baseSha: sourceBaseSha, headSha, sourceSha, evidence, phase });
  return { plan, evidence, gate };
}

export function assertSourceCommit(cwd, task) {
  const path = checkedWorktree(task);
  if (canonicalPath(repoOf(path).gitRoot) !== canonicalPath(repoOf(cwd).gitRoot)) {
    throw blocked('Task checkout belongs to a different repository');
  }
  const { head, dirty: hasChanges } = checkoutState(path);
  if (hasChanges) throw blocked('Task requires a clean worktree with committed changes');
  if (!committedChangedPaths(path, task.baseSha, head).length) throw blocked('Task has no committed changes');
  return { path, head };
}

export async function assertSourceEvidence(task, { path, head }) {
  const { createPlan } = await verificationModule(path, 'impact.mjs');
  const { readValidEvidence } = await verificationModule(path, 'evidence.mjs');
  const plan = await createPlan({
    root: path, base: task.baseSha, taskId: task.taskId,
    regressionTaskId: regressionId(path, task.taskId), coverage: 'focused',
  });
  if (plan.headSha !== head) throw stale('Task changed while planning its verification');
  if (plan.blocked?.length) throw blocked(`Verification plan is blocked: ${plan.blocked.join('; ')}`);
  const evidence = await readValidEvidence(path, plan);
  if (!evidence) throw stale('No current successful verification evidence; run npm run verify in the task worktree');
  const after = checkoutState(path);
  if (after.dirty || after.head !== head) throw stale('Task changed while checking evidence');
  const gate = regressionGate(path, { taskId: task.taskId, kind: task.kind, plan, baseSha: task.baseSha, headSha: head, evidence, phase: 'source' });
  return { plan, evidence, gate };
}

const contextPackages = {
  playwright: ['.', 'playwright'], gameVitest: ['game', 'vitest'], serverVitest: ['server', 'vitest'],
  vite: ['game', 'vite'], typeScript: ['game', 'typescript'],
};

/** Compare against the versions that the isolated verifier would install from the candidate's locks. */
function candidateContext(path, plan, projects, sourceContext, executionContext) {
  const context = executionContext(path, { ...plan, viewports: [] });
  for (const [field, [project, name]] of Object.entries(contextPackages)) {
    if (context.tools[field] !== null) return null;
    const lock = join(path, projectDir(project), 'package-lock.json');
    if (!projects.includes(project) || !existsSync(lock)) continue;
    const packages = JSON.parse(readFileSync(lock, 'utf8')).packages;
    if (!packages) return null;
    context.tools[field] = packages[`node_modules/${name}`]?.version ?? null;
  }
  // This checkout shares the source browser and machine. The source probe has already
  // matched Playwright's installed packages and browser identity against the same lock.
  if (plan.viewports.length) {
    const browserPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
    if ((browserPath && !isAbsolute(browserPath)) || !sourceContext.reusable ||
        !context.tools.playwright || context.tools.playwright !== sourceContext.tools.playwright ||
        !sourceContext.tools.browser?.executableFingerprint) return null;
    context.tools.browser = sourceContext.tools.browser;
  }
  return context;
}

/** Equivalent source proof is usable only for the exact target baseline and candidate tree. */
export async function reuseSourceEvidence(path, source, proof, inputs) {
  const { taskId, kind, baseSha, sourceBaseSha, headSha, sourceSha, phase, coverage } = inputs;
  if (baseSha !== sourceBaseSha || baseSha !== proof.plan.baseSha ||
      rev(path, `${sourceSha}^{tree}`) !== rev(path, `${headSha}^{tree}`)) return null;

  const { evidenceKey, executionContext, readValidEvidence } = await verificationModule(source.path, 'evidence.mjs');
  const plan = await verificationPlan(path, taskId, baseSha, coverage, source.path);
  if (plan.blocked.length || plan.coverage !== proof.plan.coverage || plan.baseSha !== baseSha || plan.headSha !== headSha ||
      JSON.stringify(plan.viewports) !== JSON.stringify(proof.plan.viewports) ||
      JSON.stringify(plan.changedFiles) !== JSON.stringify(proof.plan.changedFiles)) return null;

  const evidence = await readValidEvidence(source.path, proof.plan);
  const report = evidence && readReport(evidence);
  if (!reportMatchesCommits(report, proof.plan) || !report.context || !report.plan.tests) return null;
  const sourceContext = executionContext(source.path, proof.plan);
  const projects = dependencyProjects(committedChangedPaths(path, baseSha, headSha));
  const context = candidateContext(path, plan, projects, sourceContext, executionContext);
  if (!context || !sourceContext.reusable ||
      evidence.key !== evidenceKey(report.plan, report.context) ||
      evidence.key !== evidenceKey(plan, context)) return null;

  const state = checkoutState(path);
  const sourceState = checkoutState(source.path);
  if (state.head !== headSha || state.dirty || sourceState.head !== sourceSha || sourceState.dirty) {
    throw stale('Source or candidate changed while checking equivalent verification evidence');
  }
  const gate = regressionGate(path, { taskId, kind, plan, baseSha: sourceBaseSha, headSha, sourceSha, evidence, phase });
  return { plan, evidence, gate, reused: true };
}

/** 核对已准备候选的实跑证据，再决定是否需要进入依赖安装与重测试队列。 */
export async function reuseCandidateEvidence(path, source, inputs) {
  const { taskId, baseSha, headSha, coverage } = inputs;
  const plan = await verificationPlan(path, taskId, baseSha, coverage, source.path);
  if (plan.blocked.length || plan.headSha !== headSha) return null;
  const { evidenceKey, executionContext, readValidEvidence } = await verificationModule(path, 'evidence.mjs');
  const projects = dependencyProjects(committedChangedPaths(path, baseSha, headSha));
  const context = candidateContext(path, plan, projects, executionContext(source.path, plan), executionContext);
  if (!context) return null;
  const evidence = await readValidEvidence(path, plan, { context });
  const report = evidence && readReport(evidence);
  if (!reportMatchesCommits(report, plan) || !report.context ||
      evidence.key !== evidenceKey(plan, context) || evidence.key !== evidenceKey(report.plan, report.context)) return null;
  return { ...candidateProof(path, inputs, plan, evidence), reused: true };
}

/**
 * 候选验证：按锁文件装依赖（按候选实际改动选择子工程），再跑 npm run verify -- --base <目标提交>。
 * 候选工作区没有任务登记，强制回归集合靠 --regression-task 显式带上。返回 verify 的退出码：0 通过，1 用例失败，2 阻塞，3 过期。
 */
export async function candidateVerify(path, id, base, { projects = ['.', 'game', 'server'], regressionTask = null, coverage } = {}) {
  const npm = process.env.npm_execpath ?? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!(await exists(npm))) throw new Error('Run agent:integrate from the npm entry point');
  return withHeavyLease(async ({ env }) => {
    for (const project of projects) {
      const projectPath = join(path, projectDir(project));
      if (!(await exists(join(projectPath, 'package-lock.json')))) continue;
      if (await exists(join(projectPath, 'node_modules'))) {
        throw new Error(`Candidate requires fresh dependencies: ${projectPath}`);
      }
      const code = await runManaged(process.execPath, [npm, 'ci', '--offline', '--no-audit', '--no-fund'], { cwd: projectPath, env });
      if (code !== 0) throw new Error(`Candidate dependency setup exited ${code}: ${project}`);
    }
    const plan = await verificationPlan(path, id, base, coverage);
    const { readValidEvidence } = await verificationModule(path, 'evidence.mjs');
    const cached = readValidEvidence(path, plan);
    // A complete key can collide across commits with the same tree/tests. Bind the formal report
    // to this candidate before letting the normal verify cache skip execution.
    const force = cached && !reportMatchesCommits(readReport(cached), plan);
    return runManaged(process.execPath, [npm, 'run', 'verify', '--', '--base', base, ...(force ? ['--force'] : []),
      ...(coverage ? ['--coverage', coverage] : []), ...(regressionTask ? ['--regression-task', ...regressionTask] : [])], {
      cwd: path,
      env: { ...env, XW_VERIFY_CANDIDATE_TASK: id },
    });
  }, { taskId: id, worktree: path });
}

/** 注入的 verifier 返回退出码；默认的 candidateVerify 失败时自己抛错。用例没过是退出码 1，阻塞和过期照 verify 的 2 / 3 */
export async function verifyCandidate(verify, path, taskId, base, options) {
  const projects = dependencyProjects(committedChangedPaths(path, base, options.candidateSha));
  const code = await verify(path, taskId, base, { ...options, projects });
  if (code) throw Object.assign(new Error(`Candidate verification exited ${code}`), { exitCode: code >= 2 ? code : 1 });
}

/** 三方合并只算树，不动工作区和索引：conflict 时退出码 1，第一行仍是带冲突标记的树，后面列出冲突的文件 */
export function mergeTree(repo, base, ours, theirs) {
  const result = spawnSync('git', ['merge-tree', '--write-tree', ...(base ? ['--merge-base=' + base] : []), ours, theirs], { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr.trim() || `git merge-tree exited ${result.status}`);
  const [tree, ...lines] = result.stdout.split('\n');
  const conflicts = [...new Set(lines.filter(line => /^\d{6} [0-9a-f]+ [123]\t/.test(line)).map(line => line.slice(line.indexOf('\t') + 1)))];
  return { conflicts, tree: tree.trim() };
}

/** 用 plumbing 造提交：不经过 index、工作区和钩子；作者是源提交的作者，提交者是它的提交者，提交时间是现在 */
export function commitTree(repo, tree, parents, paragraphs, source) {
  const [authorName, authorEmail, authorDate, committerName, committerEmail, committerDate] = git(repo, ['log', '-1', '--format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI', source]).trimEnd().split('\0');
  // 提交者日期固定取源提交日期：同一 (targetSha, source.head) 建出的候选合并提交 SHA 恒定，prepare 与 integrate 可精确对上 TestHub 证据
  return git(repo, ['commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), ...paragraphs.filter(Boolean).flatMap(text => ['-m', text])], {
    env: { GIT_AUTHOR_NAME: authorName, GIT_AUTHOR_EMAIL: authorEmail, GIT_AUTHOR_DATE: authorDate, GIT_COMMITTER_NAME: committerName, GIT_COMMITTER_EMAIL: committerEmail, GIT_COMMITTER_DATE: committerDate },
  }).trim();
}

/** 工作区现状一次问清：HEAD 和有没有改动（status --porcelain=v2 --branch） */
export function checkoutState(path) {
  const out = git(path, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z']);
  return { head: /# branch.oid ([0-9a-f]+)/.exec(out)?.[1] ?? null, dirty: out.split('\0').some(record => record && !record.startsWith('#')) };
}

/** 造候选提交，不动工作区和索引。冲突或变更为空时由调用方处理。 */
export function buildCandidate(repo, { ours, theirs, base = null, parents = [ours], paragraphs, source = theirs }) {
  const { tree, conflicts } = mergeTree(repo, base, ours, theirs);
  if (conflicts.length) return { conflicts };
  if (tree === git(repo, ['rev-parse', ours + '^{tree}']).trim()) return { empty: true, tree };
  return { tree, sha: commitTree(repo, tree, parents, paragraphs, source) };
}

/** 普通快进推送，绝不 force：推上去返回 true；远端被别人推进了（非快进被拒，或推送那一刻远端引用已经变了）返回 false，由调用方重建；别的失败抛阻塞 */
export function pushFastForward(repo, sha, ref) {
  const result = spawnSync('git', ['push', '--quiet', 'origin', `${sha}:${ref}`], { cwd: repo, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (result.status === 0) return true;
  const text = (result.stderr || '').trim();
  if (/\[(?:remote )?rejected\]/.test(text) && /non-fast-forward|fetch first|incorrect old value|cannot lock ref/.test(text)) return false;
  throw blocked(`Push of ${sha.slice(0, 12)} to ${ref} failed: ${text.split('\n').filter(line => !/^(?:hint:|To )/.test(line)).join(' ').slice(0, 400) || `git push exited ${result.status}`}`);
}

export function requireMainPermission(task, acceptance) {
  if (!task.permissions.main || !acceptance?.sourceSha) {
    throw blocked(`Missing permission for ${task.taskId}: main. The user grants it with agent:grant -- ${task.taskId} --main --apply`);
  }
}

/** 候选提交在验证、等待推送期间靠这个引用保住：不是分支，不推送，推到目标或放弃后删除 */
export const candidateRef = (taskId, phase) => `refs/xiaowang/candidates/${taskId}/${phase}`;

/** 在独立候选工作区里做事：完事就移除（不带 --force）；移除不了只留下路径，不挡结果 */
export async function withCandidateWorktree(repo, sha, worktreeRoot, action) {
  const path = join(worktreeRoot, `xw-${randomUUID().slice(0, 8)}`);
  git(repo.root, ['worktree', 'add', '--detach', '--quiet', '--', path, sha]);
  let result;
  try {
    result = await action(path);
  } finally {
    try {
      git(repo.root, ['worktree', 'remove', '--', path]);
    } catch {
      result = { ...(result ?? {}), candidateWorktreeKept: path };
    }
  }
  return result;
}
