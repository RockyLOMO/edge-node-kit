import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { stageSelectors } from '../testhub-verify.mjs';
import { promoteTask, removePreviewTask } from '../release.mjs';
import { git, repoContext } from '../state.mjs';
import { featTaskIdFor } from '../task-policy.mjs';
import { grantMain, newTask, readTask } from '../tasks.mjs';

/**
 * 46 号 §6、§17.2、§17.1 的灰度和正式发布（T29–T32）：真实临时仓库 + bare 远端（带 preview 分支），真的记录和引用；
 * 候选验证统一走 TestHub：测试注入假 TestHub runner（产出模拟 Hub 批次并推进 origin/main 模拟并发）与 reader（提供分页单元与逐用例明细），门禁判定用真实 testhub-verify 代码。
 * 整个文件共用一个世界：两个显式依赖的 Feat 接力走完权限、依赖、目标移动、验收和撤回。
 */

const here = resolve(import.meta.dirname, '..', '..', '..');
const cli = resolve(here, 'tools', 'agent', 'cli.mjs');
const tempBase = join(tmpdir(), 'ai', '20261211', 'p46-release');

// 候选从它自己那份工具里加载门禁和证据：真的模块原样拷进测试仓库；计划这一份只问 git 和真的清单
const IMPACT = `
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { git } from './git.mjs';
import { mandatoryRegressionTests, phaseFor, readRegressionManifest } from './regression-gate.mjs';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const commonDir = root => {
  const dot = join(root, '.git');
  return statSync(dot).isDirectory() ? dot : resolve(dirname(readFileSync(dot, 'utf8').replace(/^gitdir:\\s*/, '').trim()), '..', '..');
};
export async function createPlan({ root, base, head, taskId = null, regressionTaskId = null, coverage = 'focused' }) {
  // 一次 status --porcelain=v2 --branch 同时给出 HEAD 和工作区有没有改动（指纹用）
  const status = git(root, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z']);
  const headSha = /# branch\.oid ([0-9a-f]+)/.exec(status)[1];
  const baseSha = git(root, ['rev-parse', '--verify', base + '^{commit}']).trim();
  const parts = git(root, ['diff', '--name-status', '--no-renames', '-z', baseSha, headSha, '--']).split('\\0').filter(Boolean);
  const changedFiles = [];
  for (let index = 0; index < parts.length;) {
    const status = parts[index++];
    if (status.startsWith('R') || status.startsWith('C')) index += 1;
    changedFiles.push({ status, path: parts[index++] });
  }
  let regression = null;
  if (regressionTaskId) {
    const { manifest, digest, problems } = readRegressionManifest(root, regressionTaskId);
    regression = { taskIds: [regressionTaskId], manifestDigest: digest, problems, mandatory: manifest ? mandatoryRegressionTests(manifest).map(entry => ({ ...entry, taskId: regressionTaskId, phase: phaseFor(entry.runner, entry.file) })) : [] };
  }
  return {
    schemaVersion: 1, policyVersion: 'p46-release-fixture', root, taskId, repoId: commonDir(root),
    baseSha, headSha, historical: false, coverage, changedFiles, blocked: regression ? regression.problems : [], viewports: [],
    tests: [...new Set((regression?.mandatory ?? []).map(entry => entry.phase)).add('server-unit')].map((id) => ({
      id,
      kind: id === 'tooling' ? 'selftest' : id === 'game-e2e' ? 'e2e' : 'unit',
      files: id === 'game-unit' ? ['game-client/tests/unit/release-smoke.test.ts']
        : id === 'tooling' ? ['tools/testing/tests/release-smoke.test.mjs']
        : id === 'game-e2e' ? ['game-client/tests/e2e/release-smoke.spec.ts']
        : ['game-server/tests/release-smoke.test.ts'],
    })),
    ...(regression ? { regression } : {}),
    workspaceFingerprint: sha256(git(root, ['rev-parse', headSha + '^{tree}']).trim()),
  };
}
`;

const put = (dir, file, text) => {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), text);
};
const head = cwd => git(cwd, ['rev-parse', 'HEAD']).trim();
const isAncestor = (ancestor, descendant) => spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd: w.repo, windowsHide: true }).status === 0;
const remoteTip = ref => git(w.repo, ['ls-remote', '--heads', 'origin', ref]).trim().split('\t')[0];
const onTarget = (ref, file) => spawnSync('git', ['show', `${ref}:${file}`], { cwd: w.repo, encoding: 'utf8', windowsHide: true }).stdout;
const source = name => `export function ${name}() { return '${name}'; }\n`;

/** 模拟 TestHub 批次的 runner + 只读 reader：记录每次候选提交，产出对应 SHA 的分页单元与逐用例结果。 */
function fakeHub({ during = null, failMatch = null, omitDetail = false } = {}) {
  const state = { calls: [] };
  const batches = new Map();
  const casesByUnit = new Map();
  const sha = (x) => createHash('sha256').update(x).digest('hex');
  const runner = async ({ branch, selectors, candidateSha, targetSha, stages = [], mandatory = [] }) => {
    state.calls.push({ base: targetSha, candidate: candidateSha, branch, options: { coverage: 'focused', selectors } });
    if (state.calls.length === 1 && during) await during();
    const id = 'batch-' + sha(candidateSha + ':' + state.calls.length).slice(0, 16);
    const units = [];
    let anyFail = false;
    stages.forEach((stage, si) => {
      const sels = stageSelectors(stage);
      const files = sels.length ? sels : [`kind:${stage.id}`];
      const uid = sha(`${id}:${stage.id}:${si}`).slice(0, 64);
      const failHere = typeof failMatch === 'function' && failMatch({ stage, files });
      if (failHere) anyFail = true;
      const u = {
        unitId: uid, kind: stage.id, file: files[0], files, sha: candidateSha, branch,
        state: failHere ? 'failed' : 'passed', started: true, durationMs: 1000,
        error: failHere ? 'assertion failed' : null, visual: null, detailUrl: `/v1/units/${uid}/result`,
      };
      units.push(u);
      const cs = [];
      for (const f of files) cs.push({ id: `${f} > fixture case`, file: f, status: failHere ? 'failed' : 'passed' });
      for (const m of mandatory) {
        if (m.phase === stage.id && files.includes(m.file)) {
          cs.push({ id: `${m.file} > ${m.case}`, file: m.file, status: failHere ? 'failed' : 'passed' });
        }
      }
      casesByUnit.set(uid, cs);
    });
    for (const m of mandatory) {
      const found = [...casesByUnit.values()].some((list) => list.some((t) => t.id === `${m.file} > ${m.case}`));
      if (!found) {
        const targetU = units.find((u) => u.kind === m.phase);
        if (targetU) casesByUnit.get(targetU.unitId).push({ id: `${m.file} > ${m.case}`, file: m.file, status: 'passed' });
      }
    }
    batches.set(id, { id, status: anyFail ? 'failed' : 'passed', done: true, units });
    return { batchIds: [id], code: anyFail ? 1 : 0 };
  };
  const reader = {
    async batchSummary(id) { return batches.get(id) ?? null; },
    async batchUnitsPage(id, { after = null, limit = 200 } = {}) {
      const b = batches.get(id);
      if (!b) return { status: 'failed', done: true, units: [], nextAfter: null };
      const sorted = [...b.units].sort((a, c) => (a.unitId < c.unitId ? -1 : 1));
      const list = after ? sorted.filter((u) => u.unitId > after) : sorted;
      const page = list.slice(0, limit);
      return { status: b.status, done: true, units: page, nextAfter: list.length > page.length ? page.at(-1).unitId : null };
    },
    async unitDetail(detailUrl, query = {}) {
      const m = /\/v1\/units\/([^/]+)\/result/.exec(String(detailUrl));
      const uid = m ? m[1] : '';
      if (omitDetail) return { detail: { available: false } };
      const all = casesByUnit.get(uid) ?? [];
      const after = Number(query.after ?? 0), limit = Number(query.limit ?? 1000);
      const slice = all.slice(after, after + limit);
      return {
        detail: {
          available: true, unexpectedSkips: 0, casesTruncated: false,
          counts: { total: all.length, passed: all.filter((t) => t.status === 'passed').length, failed: all.filter((t) => t.status === 'failed').length, skipped: 0 },
          cases: { items: slice, total: all.length, nextAfter: after + limit < all.length ? after + limit : null },
        },
      };
    },
    async listEvidence() { return { files: [] }; },
    async evidenceBytes() { throw new Error('no evidence in fake hub'); },
  };
  return { calls: state.calls, runner, reader, state };
}

function cliRun(args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: w.repo, env, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
  const text = result.stdout.trim();
  return { code: result.status, stderr: result.stderr.trim(), json: text.startsWith('{') ? JSON.parse(text) : undefined };
}

let w;
let previous;
before(async () => {
  await mkdir(tempBase, { recursive: true });
  const root = await mkdtemp(join(tempBase, 'run-'));
  // 机器级重任务租约换成临时目录；任务注册表在各临时仓库自己的 .git 里，天然隔离
  const isolated = { XIAOWANG_AGENT_RUNTIME: join(root, 'machine'), XIAOWANG_HEAVY_LEASE: undefined, NODE_TEST_CONTEXT: undefined };
  previous = Object.fromEntries(Object.keys(isolated).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(isolated)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  git(root, ['init', '--bare', '-q', '-b', 'main', remote]);
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  // 提交之后不让 git 自己跑维护；未跟踪缓存让反复的 status 快一点
  appendFileSync(join(repo, '.git', 'config'), '\n[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n\tuntrackedCache = true\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n[fetch]\n\tnegotiationAlgorithm = noop\n');
  for (const file of ['scheduler-policy.mjs', 'regression-gate.mjs', 'regression-evidence.mjs', 'git.mjs', 'registry.mjs', 'quarantine.json']) {
    mkdirSync(join(repo, 'tools', 'testing'), { recursive: true });
    copyFileSync(join(here, 'tools', 'testing', file), join(repo, 'tools', 'testing', file));
  }
  // 夹具仓只跑回归清单与断言比对，不跑本地证据库：给 regression-evidence.mjs 提供自足依赖（避免拉入 state/task-policy 重依赖链）
  put(repo, 'tools/testing/evidence.mjs', "import { mkdirSync, writeFileSync } from 'node:fs';\nimport { dirname } from 'node:path';\nexport function writeReport(p, data) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(data)); }\nexport function dynamicVisualEvidenceProblems() { return []; }\n");
  put(repo, 'tools/agent/state.mjs', "import { dirname, join } from 'node:path';\nexport function repoRuntimeForGitDir(gitDir) { return join(dirname(gitDir), 'xw-test-runtime'); }\n");
  mkdirSync(join(repo, 'tools', 'playwright'), { recursive: true });
  copyFileSync(join(here, 'tools', 'playwright', 'browser-policy.mjs'), join(repo, 'tools', 'playwright', 'browser-policy.mjs'));
  put(repo, 'tools/testing/impact.mjs', IMPACT);
  put(repo, '.gitignore', 'node_modules/\n.env.local\n');
  put(repo, 'docs/90-plan.md', '# 90\n');
  put(repo, 'docs/91-plan.md', '# 91\n');
  put(repo, 'docs/92-direct.md', '# 92\n');
  put(repo, 'docs/93-conflict.md', '# 93\n');
  put(repo, 'docs/94-concurrent.md', '# 94\n');
  put(repo, 'docs/95-concurrent.md', '# 95\n');
  put(repo, 'game-server/src/conflict.ts', source('baseline'));
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'Base']);
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', '-u', 'origin', 'main']);
  // preview 是远端固定的灰度分支，测试用的远端一开始就有
  git(repo, ['push', '-q', 'origin', 'main:refs/heads/preview']);
  w = { root, repo, remote, base: head(repo), candidates: join(root, 'c'), context: repoContext(repo) };
});
after(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (w) await rm(w.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
});

/** 一个已提交且留下验证证据的 Feat */
async function makeFeat(name, plan, { evidence = true, ...options } = {}) {
  const task = await newTask(w.repo, { kind: 'feat', plan, worktreePath: join(w.root, 'f-' + name), deps: false, ...options });
  const dir = task.worktreePath;
  put(dir, `game-server/src/${name}.ts`, source(name));
  git(dir, ['add', '--', '.']);
  git(dir, ['commit', '-q', '-m', `feat(server): ${name}`]);
  const commit = head(dir);
  void evidence;
  return { ...await readTask(w.repo, task.taskId, w.context), taskId: task.taskId, source: commit };
}

/** 临时 detached 工作区里替“别的机器”做事：做完就移除，不留未登记的工作区 */
function inWorktree(at, action) {
  const path = join(w.root, 'scratch');
  git(w.repo, ['worktree', 'add', '-q', '--detach', '--', path, at]);
  try {
    return action(path);
  } finally {
    git(w.repo, ['worktree', 'remove', '--', path]);
  }
}

const promote = (task, target, options = {}) => {
  const { hub, verify: _legacyVerify, ...rest } = options;
  const h = hub ?? fakeHub();
  return promoteTask(w.repo, task.taskId, target, { testhubRunner: h.runner, testhubReader: h.reader, worktreeRoot: w.candidates, ...rest });
};
const record = task => readTask(w.repo, task.taskId, w.context);
let feats;

// ── T32（上）：缺权限不提交、不推送、不发布 ──

test('T32 missing permission blocks promotion and an authorised task can plan main before preview', async () => {
  // 只有 A 获得了 main 授权。
  const first = await makeFeat('fa', 'docs/90-plan.md');
  await grantMain(w.repo, first.taskId);
  const second = await makeFeat('fd', 'docs/91-plan.md', { dependsOn: [first.taskId], evidence: false });
  assert.deepEqual([first.taskId, second.taskId], [featTaskIdFor(90), featTaskIdFor(91)]);
  feats = { a: first, d: second };

  const watch = fakeHub();
  await assert.rejects(promote(second, 'main', { apply: true, push: true, hub: watch }), error => error.exitCode === 2 && /Missing permission for .*: main\./.test(error.message));
  const viaCli = cliRun(['integrate', '--', second.taskId, '--target', 'main', '--apply', '--push']);
  assert.equal(viaCli.code, 2, viaCli.stderr);
  assert.deepEqual([viaCli.json.status, viaCli.json.applied, /Missing permission.*: main\./.test(viaCli.json.reason)], ['blocked', false, true], 'exit 2 with a JSON reason naming the permission');
  assert.deepEqual(watch.calls, [], 'nothing was even verified');
  assert.deepEqual([remoteTip('refs/heads/main'), remoteTip('refs/heads/preview')], [w.base, w.base], 'nothing was pushed anywhere');
  assert.equal((await record(second)).preview.status, 'pending');

  const direct = await promote(first, 'main');
  assert.deepEqual([direct.coverage, direct.sourceSha], ['focused', first.source]);
  assert.deepEqual(watch.calls, []);
  assert.equal(remoteTip('refs/heads/main'), w.base);
});

test('preview merges a named source without reports, permissions or target dependencies', async () => {
  const { a, d } = feats;
  const noVerify = async () => assert.fail('Preview must not invoke verification');
  put(d.worktreePath, 'local-notes.txt', 'uncommitted work');
  const followed = await promote(d, 'preview', { apply: true, push: true, verify: noVerify });
  assert.equal(followed.pushed, true);
  assert.equal(onTarget('origin/preview', 'game-server/src/fd.ts'), source('fd'));
  assert.equal(onTarget('origin/preview', 'local-notes.txt'), '');
  assert.equal(existsSync(join(d.worktreePath, 'local-notes.txt')), true);
  unlinkSync(join(d.worktreePath, 'local-notes.txt'));

  const viaCli = cliRun(['integrate', '--', d.taskId, '--target', 'preview']);
  assert.equal(viaCli.code, 0, viaCli.stderr);
  assert.deepEqual([viaCli.json.already, viaCli.json.applied, viaCli.json.mergedSha], [true, false, followed.mergedSha]);
  const next = await promote(a, 'preview', { apply: true, push: true, verify: noVerify });
  assert.deepEqual([next.pushed, next.sourceSha], [true, a.source]);
  git(w.repo, ['fetch', '-q', 'origin']);
  assert.equal(git(w.repo, ['rev-parse', 'origin/preview^2']).trim(), a.source);

  await assert.rejects(promote(d, 'main'), error => error.exitCode === 2 && /cannot enter main before .*: integrate them into main/.test(error.message));
});

// ── T32（下）：验收之后源提交又有新提交，旧验收作废（退出码 3），旧记录保留 ──

test('T32 a newer source commit after the acceptance makes the release exit 3 (stale acceptance) and keeps the old acceptance record; nothing reaches main', async () => {
  const { d } = feats;
  // 用户在灰度上看过之后授权：记下验收的是哪个源提交和它的灰度合并提交
  const granted = await grantMain(w.repo, d.taskId);
  assert.deepEqual([granted.accepted.sourceSha, granted.accepted.mergedSha, granted.status], [d.source, (await record(d)).preview.mergedSha, 'accepted']);
  // 之后任务又提交了一个版本
  put(d.worktreePath, 'game-server/src/fd.ts', "export function fd() { return 'second version'; }\n");
  git(d.worktreePath, ['add', '--', '.']);
  git(d.worktreePath, ['commit', '-q', '-m', 'feat(server): fd, second version']);
  assert.notEqual(head(d.worktreePath), d.source);
  const watch = fakeHub();
  await assert.rejects(promote(d, 'main', { apply: true, push: true, hub: watch }), error => error.exitCode === 3 && /stale acceptance/.test(error.message));
  assert.deepEqual(watch.calls, []);
  assert.equal((await record(d)).accepted.sourceSha, d.source, 'the old acceptance record is kept');
  assert.equal(remoteTip('refs/heads/main'), w.base);
});

// ── T29：preview 上有没验收的任务，main 只收选定的那一个 ──

test('T29 preview holds a task that was not accepted for its current source: main gets only the selected task, as one --no-ff merge, and the pushed SHA is the verified candidate', async () => {
  const { a, d } = feats;
  git(w.repo, ['fetch', '-q', 'origin']);
  assert.equal(onTarget('origin/preview', 'game-server/src/fd.ts'), source('fd'), 'the other task is on preview');
  // Source-only configuration forces isolated verification even when Git trees match.
  put(a.worktreePath, '.env.local', 'VITE_FIXTURE=source-only\n');
  const watch = fakeHub({
    during: () => inWorktree('origin/main', path => {
      put(path, 'game-server/src/other.ts', source('other'));
      git(path, ['add', '--', '.']);
      git(path, ['commit', '-q', '-m', 'feat(server): other machine']);
      git(path, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    }),
  });
  const released = await promote(a, 'main', { apply: true, push: true, hub: watch, probe: async ({ sha }) => sha });
  assert.deepEqual([released.pushed, released.status, released.target], [true, 'deployed', 'main']);
  assert.equal(watch.calls.length, 2);
  assert.equal(watch.calls[0].base, w.base);
  assert.notEqual(watch.calls[1].base, w.base);
  assert.equal(isAncestor(watch.calls[0].candidate, released.mergedSha), false, 'older candidate was discarded when the target moved');
  assert.ok(Array.isArray(watch.calls[1].options.selectors) && watch.calls[1].options.coverage === 'focused');
  git(w.repo, ['fetch', '-q', 'origin']);
  assert.equal(released.mergedSha, git(w.repo, ['rev-parse', 'origin/main']).trim());
  assert.equal(watch.calls[1].candidate, released.mergedSha);
  assert.equal(onTarget('origin/main', 'game-server/src/fa.ts'), source('fa'));
  assert.equal(onTarget('origin/main', 'game-server/src/fd.ts'), '');
  assert.equal(onTarget('origin/main', 'game-server/src/other.ts'), source('other'));
  assert.equal(git(w.repo, ['rev-list', '--merges', '--count', `${w.base}..origin/main`]).trim(), '1', 'one merge commit, plus the task\'s own source commit as its second parent');
  assert.equal(git(w.repo, ['rev-parse', 'origin/main^1']).trim(), watch.calls[1].base);
  assert.equal(git(w.repo, ['rev-parse', 'origin/main^2']).trim(), a.source);
  const trailers = Object.fromEntries(git(w.repo, ['log', '-1', '--format=%B', released.mergedSha]).trimEnd().split('\n').filter(line => line.startsWith('XW-')).map(line => line.split(': ')));
  assert.deepEqual(trailers, { 'XW-Task': a.taskId, 'XW-Source': a.source, 'XW-Target': 'main' });
  assert.equal(git(w.repo, ['log', '-1', '--format=%s', released.mergedSha]).trim(), `merge(main): ${a.title}`);
  const saved = await record(a);
  assert.deepEqual([saved.status, saved.main.status, saved.main.mergedSha, saved.main.sourceSha], ['main-deployed', 'deployed', released.mergedSha, a.source]);
  assert.ok(isAncestor(saved.preview.mergedSha, 'origin/preview'), 'the preview record is kept separately');
  // 没有变化的重试：已经在 main 上，返回已有记录，不再验证
  const again = await promote(a, 'main', { apply: true, push: true, hub: watch });
  assert.deepEqual([again.already, again.applied, again.mergedSha], [true, false, released.mergedSha]);
  assert.equal(watch.calls.length, 2);
  feats.mainSha = released.mergedSha;
});

// ── T31：撤回只追加 Git revert 提交。 ──

test('T31 withdrawing a task from preview is a revert commit fast-forwarded onto preview (never a force push); a dependent preview task does not block a withdrawal', async () => {
  const { a, d, mainSha } = feats;
  const before = remoteTip('refs/heads/preview');
  assert.equal((await removePreviewTask(w.repo, a.taskId)).dryRun, true);
  assert.equal(remoteTip('refs/heads/preview'), before);

  const dry = await removePreviewTask(w.repo, d.taskId);
  const viaCli = cliRun(['revert', '--', d.taskId, '--target', 'preview']);
  assert.equal(viaCli.code, 0, viaCli.stderr);
  assert.deepEqual([viaCli.json.dryRun, viaCli.json.applied, viaCli.json.mergedSha], [true, false, dry.mergedSha], 'npm run agent:revert is the thin entry to the same check');
  assert.deepEqual([dry.dryRun, dry.applied, dry.mergedSha, dry.targetSha], [true, false, (await record(d)).preview.mergedSha, before]);
  const reverted = await removePreviewTask(w.repo, d.taskId, { apply: true, push: true });
  assert.deepEqual([reverted.applied, reverted.pushed, reverted.status, reverted.revertSha], [true, true, 'reverted', remoteTip('refs/heads/preview')]);
  git(w.repo, ['fetch', '-q', 'origin']);
  assert.ok(isAncestor(before, 'origin/preview'), 'append-only: the old tip is an ancestor of the new one');
  assert.equal(git(w.repo, ['rev-parse', 'origin/preview^1']).trim(), before);
  assert.equal(onTarget('origin/preview', 'game-server/src/fd.ts'), '', 'the task is gone from preview');
  assert.equal(onTarget('origin/preview', 'game-server/src/fa.ts'), source('fa'), 'the task that stays is untouched');
  assert.match(git(w.repo, ['log', '-1', '--format=%s', 'origin/preview']).trim(), /^Revert "merge\(preview\): /);
  const saved = await record(d);
  assert.deepEqual([saved.preview.status, saved.status, saved.accepted.sourceSha], ['reverted', 'running', d.source], 'a withdrawn task is back in development; the acceptance record is history and stays');
  assert.equal(remoteTip('refs/heads/main'), mainSha, 'production is not touched by a preview withdrawal');
  const again = await removePreviewTask(w.repo, d.taskId, { apply: true, push: true });
  assert.deepEqual([again.already, again.revertSha], [true, reverted.revertSha]);
});

test('main integrates a focused candidate without preview or ready and requires fresh evidence and explicit SHA acceptance', async () => {
  const direct = await makeFeat('fx', 'docs/92-direct.md');
  const watch = fakeHub();
  // 没有 main 权限时阻塞。
  await assert.rejects(promote(direct, 'main', { apply: true, push: true, hub: watch }), error => error.exitCode === 2 && /Missing permission.*: main\./.test(error.message));
  assert.deepEqual(watch.calls, []);

  const initial = await promote(direct, 'main', { apply: true, hub: watch });
  assert.deepEqual([initial.status, initial.pushed, initial.reused, watch.calls.length], ['prepared', false, false, 1]);
  assert.deepEqual([(await record(direct)).status, (await record(direct)).main.mergedSha], ['running', null]);

  const granted = await grantMain(w.repo, direct.taskId);
  assert.deepEqual([granted.status, granted.accepted.sourceSha, granted.accepted.mergedSha], ['running', direct.source, null]);
  assert.equal(granted.preview.status, 'pending', 'never touched preview');

  // 新提交使之前的验收过期。
  put(direct.worktreePath, 'game-server/src/fx.ts', "export function fx() { return 'v2'; }\n");
  put(direct.worktreePath, 'game-server/package-lock.json', JSON.stringify({ packages: { 'node_modules/vitest': { version: '5.1.2' } } }));
  git(direct.worktreePath, ['add', '--', '.']);
  git(direct.worktreePath, ['commit', '-q', '-m', 'feat(server): fx v2']);
  await assert.rejects(promote(direct, 'main', { apply: true, push: true, hub: watch }), error => error.exitCode === 3 && /stale acceptance/.test(error.message));
  assert.equal(watch.calls.length, 1);

  const v2 = head(direct.worktreePath);
  const regranted = await grantMain(w.repo, direct.taskId);
  assert.equal(regranted.accepted.sourceSha, v2);

  const previewBefore = remoteTip('refs/heads/preview');
  const viaCli = cliRun(['integrate', '--', direct.taskId, '--target', 'main']);
  assert.equal(viaCli.code, 0, viaCli.stderr);
  assert.deepEqual([viaCli.json.dryRun, viaCli.json.coverage, viaCli.json.sourceSha], [true, 'focused', v2]);

  const mainBefore = remoteTip('refs/heads/main');
  // 目标前进后即使树不变也是新候选，必须跑该候选自己的 TestHub 验证；测试失败退出码 1、明细缺失阻塞退出码 2，均不推 main。
  inWorktree(mainBefore, path => {
    git(path, ['commit', '-q', '--allow-empty', '-m', 'Advance target without tree changes']);
    git(path, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
  });
  const movedBaseline = remoteTip('refs/heads/main');
  const failHub = fakeHub({ failMatch: () => true });
  await assert.rejects(promote(direct, 'main', { apply: true, push: true, hub: failHub }), error => error.exitCode === 1);
  assert.equal(remoteTip('refs/heads/main'), movedBaseline);
  const noDetailHub = fakeHub({ omitDetail: true });
  await assert.rejects(promote(direct, 'main', { apply: true, push: true, hub: noDetailHub }), error => error.exitCode === 2 && /lacks detailed test-results.json/.test(error.message));
  assert.equal(remoteTip('refs/heads/main'), movedBaseline);

  const callsBefore = watch.calls.length;
  const normal = await promote(direct, 'main', { apply: true, hub: watch });
  assert.deepEqual([normal.status, normal.pushed, normal.reused, watch.calls.length], ['prepared', false, false, callsBefore + 1]);
  // 已准备的候选记录了 TestHub 批号：随后 --push 重新向 reader 核对批号而不重跑 runner。
  const reuseOnlyHub = { runner: async () => assert.fail('the prepared candidate already has TestHub batches'), reader: watch.reader };
  const released = await promote(direct, 'main', { apply: true, push: true, hub: reuseOnlyHub });
  assert.deepEqual([released.pushed, released.status, released.target, released.candidateSha, released.reused], [true, 'integrated', 'main', normal.candidateSha, true]);
  assert.equal(watch.calls.length, callsBefore + 1);
  git(w.repo, ['fetch', '-q', 'origin']);
  assert.equal(remoteTip('refs/heads/main'), released.mergedSha);
  assert.equal(remoteTip('refs/heads/preview'), previewBefore, 'preview was never modified');
  assert.equal(onTarget('origin/main', 'game-server/src/fx.ts'), "export function fx() { return 'v2'; }\n");
  const saved = await record(direct);
  assert.deepEqual([saved.status, saved.main.status, saved.preview.status], ['main-integrated', 'integrated', 'pending']);
});

test('named Bug promotes its exact branch commit and blocks untested code fixes', async () => {
  const task = await newTask(w.repo, { kind: 'bug', title: 'Named Bug', worktreePath: join(w.root, 'named-bug'), deps: false });
  const dir = task.worktreePath;
  const watch = fakeHub();
  assert.match(task.branch, /^fix\//);

  put(dir, 'game-server/src/bug.ts', source('bug'));
  git(dir, ['add', 'game-server']);
  git(dir, ['commit', '-qm', 'Fix code without regression']);
  await grantMain(w.repo, task.taskId);
  const mainBefore = remoteTip('refs/heads/main');
  await assert.rejects(promote(task, 'main', { apply: true, push: true, hub: watch }),
    error => error.exitCode === 2 && /has no usable regression manifest/.test(error.message));
  assert.equal(remoteTip('refs/heads/main'), mainBefore);
  assert.equal(watch.calls.length, 0);

  git(dir, ['rm', 'game-server/src/bug.ts']);
  put(dir, 'game-client/public/resources/fixed.txt', 'corrected asset');
  git(dir, ['add', 'game-client']);
  git(dir, ['commit', '-qm', 'Fix asset instead']);
  const commit = head(dir);
  await grantMain(w.repo, task.taskId);
  const merged = await promote(task, 'main', { apply: true, push: true, hub: watch });
  assert.deepEqual([merged.sourceSha, merged.pushed], [commit, true]);
  assert.equal(merged.reused, false);
  assert.equal(watch.calls.length, 1);
  assert.equal(git(w.repo, ['rev-parse', merged.mergedSha + '^2']).trim(), commit);
});

test('a conflicting main candidate reports the path and leaves the target untouched', async () => {
  const name = 'game-server/src/conflict.ts';
  const task = await newTask(w.repo, { kind: 'feat', plan: 'docs/93-conflict.md', worktreePath: join(w.root, 'conflict'), deps: false });
  const dir = task.worktreePath;
  put(dir, name, source('proposed'));
  git(dir, ['add', name]);
  git(dir, ['commit', '-qm', 'Task edit']);
  await grantMain(w.repo, task.taskId);
  inWorktree(task.baseSha, path => {
    put(path, name, source('alreadyLanded'));
    git(path, ['add', name]);
    git(path, ['commit', '-qm', 'Conflicting target edit']);
    git(path, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
  });
  const mainBefore = remoteTip('refs/heads/main');
  const watch = fakeHub();
  await assert.rejects(promote(task, 'main', { apply: true, push: true, hub: watch }),
    error => error.exitCode === 2 && error.conflicts.includes(name));
  assert.equal(watch.calls.length, 0);
  assert.equal(remoteTip('refs/heads/main'), mainBefore);
});

test('independent tasks can prepare and push while another main candidate is being verified', async () => {
  const first = await makeFeat('concurrentA', 'docs/94-concurrent.md');
  const second = await makeFeat('concurrentB', 'docs/95-concurrent.md');
  for (const task of [first, second]) {
    put(task.worktreePath, '.env.local', 'VITE_FIXTURE=source-only\n');
    await grantMain(w.repo, task.taskId);
  }
  let landed;
  const watch = fakeHub({
    during: async () => {
      landed = await promote(second, 'main', { apply: true, push: true });
      assert.equal(landed.pushed, true);
    },
  });
  const result = await promote(first, 'main', { apply: true, push: true, hub: watch });
  assert.equal(result.pushed, true);
  assert.equal(watch.calls.length, 2);
  assert.equal(watch.calls[1].base, landed.mergedSha);
  assert.equal(remoteTip('refs/heads/main'), result.mergedSha);
  assert.equal(isAncestor(landed.mergedSha, result.mergedSha), true);
});
