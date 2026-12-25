// 调度锁 / 租约的 pid 复用判定补充自测（6.1）。
// agent.test.mjs 是 RED-bound 文件，这里只加新行为：快速复用（60 秒以内）也要能判死，
// 误差范围内（进程创建早于 Node 初始化）的活进程不能被误判，量不到启动时刻时活锁永不删除。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { ownerStatus, transaction } from '../state.mjs';
import { discard } from '../../testing/tests/support/discard.mjs';

async function eventually(check, timeout = 8_000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error('Timed out waiting for fixture');
    await wait(40);
  }
}

async function scratch(t) {
  const base = join(tmpdir(), 'ai', '20261216');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'lock-identity-'));
  t.after(() => discard(root));
  return root;
}

test('fast pid reuse within 60s is detected; measurement-error slack does not kill a live holder', async t => {
  const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => live.kill());
  await eventually(() => ownerStatus({ pid: live.pid, host: hostname() }) === 'live-or-reused');

  // 现在占着 pid 的进程约 10 秒前才启动：记录的持有者比它早启动 10 秒 = 快速复用（仍然在旧的 60 秒容忍期内）。
  assert.equal(
    ownerStatus({ pid: live.pid, host: hostname(), processStartedAt: Date.now() - 10_000 }),
    'dead',
    '60 秒以内被复用的 pid 仍被判成 live-or-reused，锁要等到人手删才收得回',
  );
  // 差值落在各平台测量误差以内（进程创建比 Node 初始化早几百毫秒）：保持 live-or-reused，不误杀活锁
  assert.equal(ownerStatus({ pid: live.pid, host: hostname(), processStartedAt: Date.now() - 500 }), 'live-or-reused');
  // 比自己进程的启动时刻早 10 秒（同号旧进程）：判死；只早 500 毫秒（测量误差）：不判死
  const mine = Math.round(performance.timeOrigin);
  assert.equal(ownerStatus({ pid: process.pid, host: hostname(), processStartedAt: mine - 10_000 }), 'dead');
  assert.equal(ownerStatus({ pid: process.pid, host: hostname(), processStartedAt: mine - 500 }), 'live-or-reused');
  // 记录缺失 / 没有意义 / 别的机器 / 查不到的 pid：确认不了，维持原语义
  assert.equal(ownerStatus({ pid: live.pid, host: hostname() }), 'live-or-reused');
  assert.equal(ownerStatus({ pid: live.pid, host: hostname(), processStartedAt: 0 }), 'live-or-reused');
  assert.equal(ownerStatus({ pid: live.pid, host: 'another-host', processStartedAt: 0 }), 'unknown');
  assert.equal(ownerStatus({ pid: 424242, host: hostname(), processStartedAt: 1 }), 'dead');
});

test('a lock left by a fast-reused pid is recovered once; a lock whose holder still matches the pid is never touched', async t => {
  const root = await scratch(t);
  const dir = join(root, 'locks');
  await mkdir(dir, { recursive: true });
  const lock = join(dir, 'probe.lock');
  const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => live.kill());
  await eventually(() => ownerStatus({ pid: live.pid, host: hostname() }) === 'live-or-reused');

  // 快速复用：记录里 10 秒前的启动时刻对不上现在这个 pid（约刚启动）→ 自动收回，不留 .recover
  const reused = {
    pid: live.pid,
    host: hostname(),
    processStartedAt: Date.now() - 10_000,
    token: 'fast-reuse',
    acquiredAt: new Date().toISOString(),
  };
  await writeFile(lock, JSON.stringify(reused));
  const seen = [];
  assert.equal(
    await transaction(dir, 'probe', () => 'done', { timeoutMs: 3_000, onRecovered: (info) => seen.push(info.holder.token) }),
    'done',
  );
  assert.deepEqual(seen, ['fast-reuse']);
  assert.deepEqual(await readdir(dir), [], 'neither the lock nor the recovery mutex is left behind');

  // 活着的持有者（启动时刻在误差范围内）永远不收：竞争者阻塞点名 pid，锁内容一个字节都不动，也不尝试建 .recover
  const active = {
    pid: live.pid,
    host: hostname(),
    processStartedAt: Date.now() - 500,
    token: 'still-active',
    acquiredAt: '2026-12-16T00:00:00.000Z',
  };
  await writeFile(lock, JSON.stringify(active));
  let recovered = 0;
  await assert.rejects(
    transaction(dir, 'probe', () => assert.fail('must not enter'), { timeoutMs: 250, onRecovered: () => recovered++ }),
    new RegExp(`Transaction lock is blocked: .*probe\\.lock; its holder is live or unconfirmed: pid ${live.pid}@${hostname()}，2026-12-16T00:00:00.000Z 起（live-or-reused）`),
  );
  assert.equal(recovered, 0);
  assert.equal(await readFile(lock, 'utf8'), JSON.stringify(active), 'an active lock is not touched');
  assert.ok(!existsSync(lock + '.recover'), 'no recovery mutex is created for an active lock');
});
