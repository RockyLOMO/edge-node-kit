import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { git } from '../git.mjs';
import { classifyOutcome, jobPaths, startJob, superviseJob, watchJobStartup } from '../jobs.mjs';
import { discard } from './support/discard.mjs';

function scratch(t) {
  const parent = join(tmpdir(), 'ai', 'startup-job-fixtures');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'fixture-'));
  t.after(() => {
    assert.equal(dirname(root), parent);
    discard(root);
  });
  return root;
}

function startupFixture(t, state = { status: 'RUNNING', mode: 'split' }) {
  const jobsRoot = scratch(t);
  const jobId = '4412a071-0b30-4697-86af-65a725a859a8';
  const paths = jobPaths(jobsRoot, jobId);
  mkdirSync(paths.dir);
  writeFileSync(paths.state, JSON.stringify(state));
  writeFileSync(paths.stderr, '');
  return { jobsRoot, jobId, paths };
}

test('startup persists per-machine failures and waits for worker acknowledgments, then replays without polling the job', async (t) => {
  const { jobsRoot, jobId, paths } = startupFixture(t);
  appendFileSync(paths.stderr, 'Startup remote-1 failed 找不到测试机\nStartup remote-2 launching\n');
  const seen = [];
  const result = await watchJobStartup({
    jobsRoot, jobId, timeoutMs: 3000, recoveryMs: 20,
    onUpdate: (update) => {
      seen.push(update.status);
      if (update.status === 'launching') {
        setTimeout(() => appendFileSync(paths.stderr, 'Startup remote-2 running 已确认\nStartup - complete\n'), 25);
      }
    },
  });
  assert.deepEqual(seen, ['failed', 'launching', 'running']);
  assert.deepEqual(result, { status: 'complete', jobId, machines: [
    { machine: 'remote-1', status: 'failed', reason: '找不到测试机' },
    { machine: 'remote-2', status: 'running', reason: '已确认' },
  ], detail: null });
  assert.deepEqual(await watchJobStartup({ jobsRoot, jobId, timeoutMs: 0 }), result);
});

test('startup handles fallback, all unavailable, timeout and jobs with no startup events', async (t) => {
  const fallback = startupFixture(t);
  appendFileSync(fallback.paths.stderr, 'Startup remote-1 failed unavailable\nStartup - local-only no eligible machines\n');
  assert.equal((await watchJobStartup({ ...fallback, timeoutMs: 0 })).detail, 'no eligible machines');
  const unavailable = startupFixture(t);
  appendFileSync(unavailable.paths.stderr, 'Startup remote-1 launch-failed timeout\nStartup - complete\n');
  assert.equal((await watchJobStartup({ ...unavailable, timeoutMs: 0 })).machines[0].status, 'launch-failed');
  const pending = startupFixture(t);
  assert.equal((await watchJobStartup({ ...pending, timeoutMs: 0 })).status, 'timed-out');
  const local = startupFixture(t, { status: 'QUEUED', mode: 'local' });
  assert.equal((await watchJobStartup({ ...local, timeoutMs: 0 })).status, 'local-only');
  const terminal = startupFixture(t, { status: 'BLOCKED', mode: 'split' });
  assert.equal((await watchJobStartup({ ...terminal, timeoutMs: 0 })).jobStatus, 'BLOCKED');
});

function jobRepo(t) {
  const root = scratch(t);
  git(root, ['init', '-qb', 'main']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['config', 'user.email', 'fixture@example.invalid']);
  writeFileSync(join(root, 'input.txt'), 'initial\n');
  git(root, ['add', 'input.txt']);
  git(root, ['commit', '-qm', 'initial']);
  return root;
}

test('job acceptance requires matching tested content when a job recorded a content fingerprint', () => {
  const state = { runId: 'run', headSha: 'before', workspaceFingerprint: 'verified-input' };
  const output = { status: 'passed' };
  const report = { runId: 'run', status: 'passed', exitCode: 0, phases: [{ id: 'game-unit' }] };
  const classify = (plan) => classifyOutcome({ exitCode: 0, state, output, report: { ...report, plan } }).status;
  assert.equal(classify({ headSha: 'commit-after', workspaceFingerprint: 'verified-input' }), 'PASS');
  assert.equal(classify({ headSha: 'before' }), 'ERROR');
  assert.equal(classify({ headSha: 'before', workspaceFingerprint: 'different-input' }), 'ERROR');
});
