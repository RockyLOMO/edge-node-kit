// 夹具收尾顺序的回归（2026-12-18）：用例失败、worker 还活着的时候，收尾必须先结束 worker 再删目录，而且两个都做到。
// 以前删目录排在前面，一失败后面的「结束 worker」就不执行，测试进程被活着的 worker 拖着不退出。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cleanup, scratch, startWorker } from './support/scratch.mjs';

const exited = (child) => child.exitCode !== null || child.signalCode !== null;

test('cleanup ends the workers first and then removes the directory a worker was sitting in', { timeout: 60_000 }, async () => {
  const hooks = [];
  const t = { after: (fn) => hooks.push(fn) };
  const { root } = await scratch(t);
  // 和 agent.test.mjs 的租约用例同一个现场：一个 worker 占着「租约」不放，另一个的工作目录在临时目录的子目录里
  const sitting = join(root, 'different-checkout');
  await mkdir(sitting);
  const holding = startWorker(t, process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: root, stdio: 'ignore' });
  const inside = startWorker(t, process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: sitting, stdio: 'ignore' });
  assert.equal(hooks.length, 1, '收尾只登记一个钩子');
  assert.ok(!exited(holding.child) && !exited(inside.child), '两个 worker 都还活着');
  // 像用例失败以后那样，按登记顺序跑钩子
  for (const hook of hooks) await hook();
  const first = await holding.done;
  const second = await inside.done;
  assert.ok(first.signal === 'SIGKILL' || typeof first.code === 'number', '占着不放的 worker 被结束了');
  assert.ok(second.signal === 'SIGKILL' || typeof second.code === 'number', '工作目录在临时目录里的 worker 被结束了');
  assert.equal(existsSync(sitting), false, 'worker 坐过的子目录删掉了');
  assert.equal(existsSync(root), false, '临时目录删掉了');
});

test('cleanup never throws: a child that already exited and a directory that is already gone are fine', async () => {
  const gone = { exitCode: 0, signalCode: null, kill() { throw new Error('an exited child must not be signalled'); } };
  await cleanup(join(tmpdir(), 'xw-scratch-cleanup-' + process.pid), new Set([gone]));
});

test('a worker started without scratch still gets its own end-of-test hook', { timeout: 30_000 }, async () => {
  const hooks = [];
  const t = { after: (fn) => hooks.push(fn) };
  const { child, done } = startWorker(t, process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  assert.equal(hooks.length, 1);
  await hooks[0]();
  assert.deepEqual(await done, { code: null, signal: 'SIGKILL' });
  assert.equal(exited(child), true);
});
