import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { promoteTask, removePreviewTask } from './release.mjs';
import { cancelQueued, queueStatus, recoverLease } from './resources.mjs';
import { canonicalPath, exists, git, repoContext } from './state.mjs';
import { PROTECT_REF_PREFIX, classifyTask } from './task-policy.mjs';
import { adoptTask, cleanTask, grantMain, installDeps, listTasks, newTask, syncTask, taskDetail, standingWorktrees, unregisteredWorktrees, worktreeEntries } from './tasks.mjs';
import { presentWorkspaceFiles, worktreeChanges } from '../testing/git.mjs';

const [command, ...args] = process.argv.slice(2);
// npm run agent:grant -- -- <id> --main：npm 吃掉第一个 --，后面的原样传来，只是把任务 ID 和选项隔开
while (args[0] === '--') args.shift();
const repeated = { type: 'string', multiple: true };
const flag = { type: 'boolean' };
// agent:new 用法：--plan <docs/NN-…md> 执行编号计划；--name <slug> 免方案短名建轻量 Feat（feat/yyyyMM-<slug>）；
// --bug --title <标题> 建 Bug；不带 --apply 只预演；--apply 默认自动装依赖（--no-deps 跳过）。
const options = {
  plan: { type: 'string' },
  name: { type: 'string' },
  bug: flag,
  'no-deps': flag,
  detached: flag,
  title: { type: 'string' },
  agent: { type: 'string' },
  branch: { type: 'string' },
  target: { type: 'string' },
  path: { type: 'string' },
  file: repeated,
  depends: repeated,
  priority: { type: 'string' },
  main: flag,
  apply: flag,
  push: flag,
  'testhub-batch': repeated,
  'testhub-prepare': flag,
  cancel: { type: 'string' },
  recover: { type: 'string' },
};
const cwd = process.cwd();

// 改状态的命令默认只是预演（46 号 §2.3）：不带 --apply 只输出将要发生什么
const applying = values => values.apply === true;

const claim = (values, id) => ({
  taskId: id, title: values.title, agent: values.agent, branch: values.branch, worktreePath: values.path,
  dependsOn: values.depends, priority: values.priority,
  apply: applying(values),
});

function readPlanText(root, planPath) {
  if (!planPath) return '';
  const realRoot = realpathSync(root);
  const plan = realpathSync(resolve(root, planPath));
  const local = relative(realRoot, plan);
  if (isAbsolute(local) || !local.startsWith('docs' + sep)) return '';
  const stat = statSync(plan);
  if (!stat.isFile()) return '';
  const fd = openSync(plan, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(stat.size, 128 * 1024));
    return buffer.toString('utf8', 0, readSync(fd, buffer));
  } finally {
    closeSync(fd);
  }
}

async function adviseNewTask(task, values) {
  try {
    const currentRoot = git(cwd, ['rev-parse', '--show-toplevel']).trim();
    const checkout = worktreeEntries(currentRoot).find(
      (entry) => canonicalPath(entry.path) === canonicalPath(task.worktreePath),
    );
    const root = checkout?.path ?? currentRoot;
    const files = presentWorkspaceFiles(root);
    const changes = checkout ? worktreeChanges(root, task.baseSha) : [];
    const hints = (values.file ?? []).map((path) => relative(currentRoot, resolve(currentRoot, path)).replaceAll('\\', '/'))
      .filter((path) => path && path !== '..' && !path.startsWith('../') && !isAbsolute(path));
    let planText = '';
    for (const directory of new Set([root, currentRoot])) {
      try { planText = readPlanText(directory, task.planPath); }
      catch { /* The task title and file hints are usable without the plan text. */ }
      if (planText) break;
    }
    const { newAdvicePaths, testAdvice } = await import('../testing/module-tests.mjs');
    return testAdvice({
      root,
      files,
      knownPaths: git(root, ['ls-files', '--cached', '-z']).split('\0'),
      newPaths: newAdvicePaths(changes),
      paths: [...hints, ...changes.flatMap(({ path, oldPath }) => oldPath ? [oldPath, path] : [path])],
      text: [values.title ?? values.name, task.planPath, planText].filter(Boolean).join('\n'),
      changedTests: changes.map(({ path }) => path),
    });
  } catch {
    return { domains: [], unmappedPaths: [], unavailable: '暂时无法读取测试建议' };
  }
}

async function doctor() {
  const repo = repoContext(cwd);
  const [tasks, resources] = await Promise.all([listTasks(cwd), queueStatus()]);
  const worktrees = worktreeEntries(cwd);
  const checkouts = worktrees.map(entry => canonicalPath(entry.path));
  const checks = await Promise.all(tasks.filter(task => !['archived', 'cancelled', 'cleaned'].includes(task.status)).map(async task => ({
    id: task.taskId,
    registered: checkouts.includes(canonicalPath(task.worktreePath)),
    checkoutExists: await exists(task.worktreePath),
  })));
  // 保护引用对账：Worktree 的 HEAD 和引用不一致的只报告、保留现场；没有任务也没有工作区的引用是无主的
  const protectRefs = { ok: [], lagging: [], withoutWorktree: [], orphan: [] };
  const refs = git(cwd, ['for-each-ref', '--format=%(refname)%00%(objectname)', PROTECT_REF_PREFIX], { optional: true }).trim();
  for (const line of refs ? refs.split('\n') : []) {
    const [ref, refSha] = line.split('\0');
    const task = tasks.find(entry => entry.protectRef === ref);
    const worktree = task && worktrees.find(entry => canonicalPath(entry.path) === canonicalPath(task.worktreePath));
    const item = { ref, refSha, taskId: task?.taskId ?? null };
    if (!task && !worktree) protectRefs.orphan.push(item);
    else if (!worktree) protectRefs.withoutWorktree.push(item);
    else if (worktree.head !== refSha) protectRefs.lagging.push({ ...item, head: worktree.head });
    else protectRefs.ok.push(task.taskId);
  }
  return {
    repo, gitVersion: git(cwd, ['--version']).trimEnd(), node: process.version, checks,
    unregisteredWorktrees: await unregisteredWorktrees(cwd), standingWorktrees: standingWorktrees(cwd), resources, protectRefs,
  };
}

let id;
try {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  [id] = positionals;
  if (positionals.length > 1) throw new Error('Expected at most one task ID');
  let result;
  switch (command) {
    case 'new': {
      if (id || values.branch) throw new Error('New task IDs and branches are generated from --plan, --name or --bug');
      if (values.name && (values.plan || values.bug)) throw new Error('--name is mutually exclusive with --plan and --bug');
      if (!values.plan && !values.bug && !values.name) {
        result = { kind: 'none', taskId: null, created: false, applied: false, note: 'Discussion, review and docs-only work need no task worktree' };
        break;
      }
      const { kind } = classifyTask({ plan: values.plan, bug: values.bug, name: values.name, title: values.title });
      result = await newTask(cwd, {
        ...claim(values, id), kind, plan: values.plan, bug: values.bug, name: values.name,
        deps: values['no-deps'] !== true,
      });
      result = { ...result, testAdvice: await adviseNewTask(result, values) };
      break;
    }
    case 'adopt':
      if (values.detached) {
        if (id || values.branch || values.plan) throw new Error('agent:adopt --detached takes --path and --title; the Bug task ID is derived');
        result = await adoptTask(cwd, { ...claim(values), detached: true });
      } else result = await adoptTask(cwd, { ...claim(values, id), plan: values.plan });
      break;
    case 'list': result = await listTasks(cwd); break;
    case 'status': result = await taskDetail(cwd, id); break;
    case 'grant': {
      if (!values.main) throw new Error('Use agent:grant -- <task> --main --apply');
      result = await grantMain(cwd, id, { apply: applying(values) });
      break;
    }
    case 'sync': result = await syncTask(cwd, id, applying(values)); break;
    // 按实际变更装这个任务工作区的依赖（46 号 §17.4）：不带 --apply 只报哪些工程要装
    case 'deps': result = await installDeps(cwd, id, { apply: applying(values) }); break;
    case 'integrate':
      result = await promoteTask(cwd, id, values.target ?? 'main', {
        apply: values.apply, push: values.push,
        testhubBatch: values['testhub-batch'] ?? [], testhubPrepare: values['testhub-prepare'] === true,
      });
      break;
    case 'revert':
      if (values.target && values.target !== 'preview') throw new Error('agent:revert withdraws a task from preview: --target preview');
      result = await removePreviewTask(cwd, id, { apply: values.apply, push: values.push });
      break;
    case 'clean': result = await cleanTask(cwd, id, applying(values)); break;
    case 'doctor': result = await doctor(); break;
    case 'queue':
      if (values.recover) result = await recoverLease(values.recover);
      else {
        if (values.cancel) await cancelQueued(values.cancel);
        result = await queueStatus();
      }
      break;
    default: throw new Error('Use new, adopt, list, status, grant, sync, deps, integrate, revert, clean, doctor or queue');
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  // 退出码（46 号 §4.2）：1 候选验证里用例没过，2 阻塞（资源 / 权限 / 冲突），3 证据过期、验收过期、重试后目标仍在动
  const code = [1, 2, 3].includes(error.exitCode) ? error.exitCode : /stale/i.test(error.message) ? 3 : 2;
  console.log(JSON.stringify({
    command, taskId: id ?? null, status: ['failed', 'blocked', 'stale'][code - 1], reason: error.message,
    applied: error.applied === true,
    ...(Array.isArray(error.reasons) ? { reasons: error.reasons.slice(0, 40) } : {}),
    ...(Array.isArray(error.captureDirs) ? { captureDirs: error.captureDirs } : {}),
  }, null, 2));
  console.error(error.message);
  process.exitCode = code;
}
