import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { main, processHooks } from '../distribute.mjs';
import { fingerprint, git } from '../git.mjs';
import { startJob } from '../jobs.mjs';
import { createPlan } from '../impact.mjs';
import { buildRunSpec } from '../run-spec.mjs';
import { estimateTaskBudget, pendingBatch, pendingRegressions } from '../task-budget.mjs';
import { repoContext } from '../../agent/state.mjs';
import { discard } from './support/discard.mjs';

function fixture(t, seconds) {
  const parent = join(tmpdir(), 'ai', 'task-budget-fixtures');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'case-'));
  const runtimeDir = mkdtempSync(join(parent, 'runtime-'));
  const previousMachineRuntime = process.env.XIAOWANG_AGENT_RUNTIME;
  t.after(() => {
    if (previousMachineRuntime === undefined) delete process.env.XIAOWANG_AGENT_RUNTIME; else process.env.XIAOWANG_AGENT_RUNTIME = previousMachineRuntime;
    discard(root);
    discard(runtimeDir);
  });
  process.env.XIAOWANG_AGENT_RUNTIME = runtimeDir;
  const docs = join(root, 'docs');
  git(root, ['init', '-qb', 'main']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['config', 'user.email', 'fixture@example.invalid']);
  mkdirSync(docs);
  writeFileSync(join(docs, 'README.md'), '# Before\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'initial']);
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const runtime = repoContext(root).runtime;
  assert.ok(!runtime.replace(/\\/g, '/').includes('/.git/'), 'task runtime state must not live inside .git');
  assert.ok(runtime.startsWith(runtimeDir), 'fixture runtime lives under isolated XIAOWANG_AGENT_RUNTIME outside the git worktree');
  const report = join(runtime, 'reports', 'sample');
  writeFileSync(join(docs, 'README.md'), '# After\n');
  mkdirSync(report, { recursive: true });
  writeFileSync(join(report, 'report.json'), JSON.stringify({ status: 'passed', phases: [{ id: 'docs', status: 'passed', durationMs: seconds * 1000 }] }));
  return { root, runtime };
}

test('task preflight defers long local and multi-machine plans before spawn or job allocation', async (t) => {
  const { root, runtime } = fixture(t, 1801);
  let spawns = 0;
  const forbidSpawn = () => { spawns++; throw new Error('verification must not spawn'); };
  processHooks.spawn = forbidSpawn;
  t.after(() => { processHooks.spawn = null; });
  const capture = async (args, preview = false) => {
    let payload;
    const code = await main({ args, cwd: root, onPreflight: (value) => { payload = value; } });
    assert.equal(payload.taskBudget.estimatedSeconds, 1801);
    assert.equal(code, preview ? 0 : 2);
    return payload;
  };
  const planned = await capture(['--dry-run', '--local-only'], true);
  assert.equal(planned.pendingRegression.count, 0);
  assert(!existsSync(join(runtime, 'pending-regressions.json')));
  for (const args of [['--local-only'], []]) {
    const result = await capture(args);
    assert.equal(result.status, 'deferred');
    assert.deepEqual(result.pendingRegression, { count: 1, currentSnapshotPending: true });
  }
  assert.equal(await main({ args: ['--local-only'], cwd: root }), 2);
  const job = await startJob({ root, argv: ['--local-only'], spawnImpl: forbidSpawn });
  assert.equal(job.preflight.status, 'deferred');
  assert(!existsSync(join(runtime, 'jobs')));
  assert.equal(spawns, 0);
  const manual = await capture(['--local-only', '--coverage', 'domain'], true);
  assert.equal(manual.taskBudget.deferred, false);
  assert.equal(manual.taskBudget.manual, true);
});

test('a managed job at the time limit may start using the preflight estimate', async (t) => {
  const { root } = fixture(t, 1800);
  let spawns = 0;
  const result = await startJob({ root, argv: ['--local-only'], spawnImpl: () => { spawns++; return {}; } });
  assert.equal(result.state.estimatedSeconds, 1800);
  assert.equal(result.state.status, 'QUEUED');
  assert.equal(spawns, 1);
});

test('the task budget uses compatible history for the selected browser files and keeps the visual floor', () => {
  const path = 'game-client/tests/e2e/slow.spec.ts';
  const work = { tests: [{ id: 'game-e2e', kind: 'e2e', files: [path] }] };
  const history = [
    { id: 'game-e2e', files: 100, seconds: 3000, fileSeconds: { 'slow.spec.ts': 3600 }, signature: 'current', runId: 'a' },
    { id: 'game-e2e', files: 100, seconds: 2000, fileSeconds: { 'slow.spec.ts': 1 }, signature: 'old', runId: 'b' },
  ];
  assert.equal(estimateTaskBudget(work, history, false, { signature: 'current' }).deferred, true);
  assert.equal(estimateTaskBudget(work, history, false, { signature: 'old' }).deferred, false);
  assert.equal(estimateTaskBudget(work, history, false, { signature: 'different' }).estimatedSeconds, 75);
  const dynamicVisual = { runners: [{ kind: 'e2e', file: path, count: 50 }] };
  const visual = estimateTaskBudget({ ...work, dynamicVisual }, history, false, { signature: 'old' });
  assert.equal(visual.estimatedSeconds, 2075);
  assert.equal(visual.deferred, true);
});

function commit(root, message) {
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', message]);
  return git(root, ['rev-parse', 'HEAD']).trim();
}

test('domain batches include landed tasks, deduplicate overlap, and exclude unregistered intervening changes', async (t) => {
  const { root, runtime } = fixture(t, 30);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  const write = (name, value) => writeFileSync(join(root, 'docs', name), value);
  const register = async (taskId, base) => {
    const plan = await createPlan({ root, taskId, base });
    await pendingRegressions(plan, { add: true });
    return plan;
  };
  const dirty = await register('one', base);
  commit(root, 'first task');
  write('unrelated.md', '# Unrelated\n');
  const secondBase = commit(root, 'unrelated intervening change');
  write('README.md', '# Later same-file change\n');
  write('second.md', '# Second task\n');
  commit(root, 'second task');
  await register('two', secondBase);
  git(root, ['checkout', '-qb', 'unmerged']);
  write('unmerged.md', '# Other branch\n');
  commit(root, 'unmerged task');
  await register('three', git(root, ['rev-parse', 'HEAD^']).trim());
  git(root, ['checkout', '-q', 'main']);
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

  const registry = join(runtime, 'pending-regressions.json');
  const before = readFileSync(registry, 'utf8');
  const firstRecord = JSON.parse(before)['task:one'];
  assert.equal(firstRecord.sourceSha, null);
  assert.equal(firstRecord.workspaceFingerprint, dirty.workspaceFingerprint);
  assert(!Object.hasOwn(firstRecord, 'items'));
  const batch = await pendingBatch(root);
  assert.deepEqual(batch.taskIds, ['one', 'two']);
  assert.deepEqual(batch.changePaths, ['docs/README.md', 'docs/second.md']);
  assert.equal(batch.base, base);
  assert.notEqual(batch.base, batch.incrementalBase);

  let preview;
  assert.equal(await main({ args: ['--dry-run', '--local-only', '--coverage', 'domain'], cwd: root, onPreflight: (result) => { preview = result; } }), 0);
  const plan = preview.fullPlan;
  assert.deepEqual(plan.changedFiles.map(({ path }) => path).sort(), batch.changePaths);
  assert.deepEqual(plan.tests.map(({ id }) => id), ['docs']);
  assert.equal(preview.pendingRegression.count, 3);
  assert.deepEqual(buildRunSpec(plan, 'local', plan.tests).batchChanges, {
    changePaths: batch.changePaths, incrementalBase: batch.incrementalBase,
  });
  for (const args of [['--allow-full'], ['--coverage', 'domain', '--only', 'server']]) {
    await main({ args: ['--dry-run', '--local-only', ...args], cwd: root, onPreflight: (result) => { preview = result; } });
    assert.equal(preview.fullPlan.batchChanges, undefined);
  }
  assert.equal(readFileSync(registry, 'utf8'), before);

  // A successful batch can only settle the records it selected.
  assert.equal((await pendingRegressions(plan, { batch })).count, 1);
  assert.equal(JSON.parse(readFileSync(registry, 'utf8'))['task:three'].pending, true);
  assert.equal(await pendingBatch(root), null);
});

test('batch revives a legacy snapshot only when its exact tree occurs in history', async (t) => {
  const { root, runtime } = fixture(t, 30);
  const before = await createPlan({ root });
  commit(root, 'adopted legacy snapshot');
  writeFileSync(join(root, 'docs', 'README.md'), '# Another edit\n');
  commit(root, 'later edit');
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const item = JSON.stringify(['docs']);
  const record = {
    taskId: null, workspaceFingerprint: before.workspaceFingerprint,
    baseSha: before.baseSha, sourceSha: null, changedPaths: ['docs/README.md'], items: [item],
  };
  writeFileSync(join(runtime, 'pending-regressions.json'), JSON.stringify({
    'worktree:matched': record,
    'worktree:unknown': { ...record, workspaceFingerprint: 'unknown' },
  }));
  const batch = await pendingBatch(root);
  assert.deepEqual(batch.selected.map(([key]) => key), ['worktree:matched']);
  assert.deepEqual(batch.changePaths, ['docs/README.md']);
});

test('a dirty task remains eligible when committed together with another change', async (t) => {
  const { root } = fixture(t, 30);
  const task = await createPlan({ root, taskId: 'dirty' });
  await pendingRegressions(task, { add: true });
  writeFileSync(join(root, 'docs', 'unregistered.md'), '# Other change\n');
  commit(root, 'combined commit');
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  assert.deepEqual((await pendingBatch(root)).changePaths, ['docs/README.md']);
});

test('a batch cannot settle a task record refreshed while it was running', async (t) => {
  const { root } = fixture(t, 30);
  const first = await createPlan({ root, taskId: 'same' });
  await pendingRegressions(first, { add: true });
  const batch = await pendingBatch(root);
  const revised = join(root, 'docs', 'other.md');
  writeFileSync(revised, '# New revision\n');
  const newer = await createPlan({ root, taskId: 'same' });
  await pendingRegressions(newer, { add: true });
  // The batch's original checkout is still current, as when a different worktree refreshes the task.
  unlinkSync(revised);
  assert.equal((await pendingRegressions(first, { batch })).count, 1);
  writeFileSync(revised, '# New revision\n');
  assert.deepEqual((await pendingBatch(root)).changePaths, ['docs/README.md', 'docs/other.md']);
});
