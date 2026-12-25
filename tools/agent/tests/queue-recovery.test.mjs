// 重任务队列的取消与异常退出恢复补充自测（6.1）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cancelQueued, queueStatus, withHeavyLease } from '../resources.mjs';
import { owner, writeJson } from '../state.mjs';
import { discard } from '../../testing/tests/support/discard.mjs';

async function scratch(t) {
  const base = join(tmpdir(), 'ai', '20261216');
  await mkdir(base, { recursive: true });
  const runtime = await mkdtemp(join(base, 'queue-recovery-'));
  t.after(() => discard(runtime));
  const isolated = { XIAOWANG_AGENT_RUNTIME: runtime, XIAOWANG_HEAVY_LEASE: undefined };
  const previous = Object.fromEntries(Object.keys(isolated).map((key) => [key, process.env[key]]));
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
  const file = join(runtime, 'scheduler.json');
  return { runtime, file };
}

test('cancelQueued removes exactly the queued token, keeps other entries and the active lease, and rejects unknown tokens', async t => {
  const { file } = await scratch(t);
  const me = owner();
  const live = { ...me, taskId: 'holder', token: 'lease-live', acquiredAt: 1, heartbeatAt: Date.now(), jobs: {} };
  const state = {
    schemaVersion: 1,
    lease: live,
    queue: [
      { ...me, taskId: 'cancel-me', token: 'q1', priority: 'normal', enqueuedAt: 1, worktree: 'w' },
      { ...me, taskId: 'keep-me', token: 'q2', priority: 'urgent', enqueuedAt: 2, worktree: 'w' },
    ],
  };
  await writeJson(file, state);
  await cancelQueued('q1');
  const after = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(after.queue.map((entry) => entry.token), ['q2'], 'only the cancelled token is removed');
  assert.equal(after.lease?.token, 'lease-live', 'cancelling a queued request never touches the active lease');
  await assert.rejects(cancelQueued('no-such-token'), /Unknown local queue token/);
  await assert.rejects(
    (async () => {
      await writeJson(file, { ...after, queue: [{ ...me, host: 'another-host', token: 'remote', worktree: 'w', enqueuedAt: 3 }] });
      await cancelQueued('remote');
    })(),
    /Unknown local queue token/,
    'a queue entry from another host cannot be cancelled locally',
  );
});

test('abnormal exit: dead queue entries are pruned and a dead lease with no jobs is recovered before the next lease runs', async t => {
  const { file, runtime } = await scratch(t);
  const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
  const deadHolder = { pid: deadPid(), host: hostname(), processStartedAt: 1, taskId: 'gone', token: 'lease-dead', acquiredAt: 1, heartbeatAt: 1, jobs: {} };
  await writeJson(file, {
    schemaVersion: 1,
    lease: deadHolder,
    queue: [{ pid: deadPid(), host: hostname(), processStartedAt: 1, taskId: 'gone-q', token: 'q-dead', priority: 'normal', enqueuedAt: 1, worktree: runtime }],
  });
  const recovered = [];
  let ran = false;
  await withHeavyLease(async () => {
    ran = true;
    const status = await queueStatus();
    assert.equal(status.lease?.taskId, 'manual');
    assert.deepEqual(status.queue, [], 'dead queue entries are pruned when the next requester acquires');
  }, { taskId: 'manual', onRecovered: (info) => recovered.push(info) });
  assert.equal(ran, true);
  assert.deepEqual(recovered.map((info) => info.token), ['lease-dead']);
  const end = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(end.lease, null, 'a normal callback exit releases the lease');
  assert.deepEqual(end.queue, []);
});
