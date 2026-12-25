// 进程启动时刻缓存的有界性、读取失败恢复与回收前的身份复核（独立 Review 项 1）。
// 原有 lock-identity.test.mjs 覆盖快速复用与测量误差；这里补缓存过期、失败恢复、系统时间变化和 fresh 复核。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createOwnerIdentityProbe, transaction } from '../state.mjs';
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
  const root = await mkdtemp(join(base, 'lock-cache-'));
  t.after(() => discard(root));
  return root;
}

async function liveChild(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => child.kill());
  return child;
}

test('process exit is dead immediately; cached start time never keeps an exited pid alive', async t => {
  const child = await liveChild(t);
  let measured = Date.now();
  let mono = 0;
  let calls = 0;
  const probe = createOwnerIdentityProbe({
    measure: () => {
      calls++;
      return measured;
    },
    monotonicNow: () => mono,
  });
  const record = { pid: child.pid, host: hostname(), processStartedAt: measured };
  assert.equal(probe.ownerStatus(record), 'live-or-reused');
  assert.equal(calls, 1, 'first call measures once');
  assert.equal(probe.ownerStatus(record), 'live-or-reused');
  assert.equal(calls, 1, 'within TTL the measurement is reused');
  child.kill();
  await eventually(async () => {
    try {
      process.kill(child.pid, 0);
      return false;
    } catch (error) {
      return error.code === 'ESRCH';
    }
  });
  assert.equal(probe.ownerStatus(record), 'dead');
});

test('pid reuse after the cache TTL expires is detected; an expired cache re-measures', async t => {
  const child = await liveChild(t);
  const oldStart = Date.now() - 60_000;
  let measured = oldStart;
  let mono = 0;
  let calls = 0;
  const probe = createOwnerIdentityProbe({
    measure: () => {
      calls++;
      return measured;
    },
    monotonicNow: () => mono,
    ttlMs: 5_000,
  });
  const record = { pid: child.pid, host: hostname(), processStartedAt: oldStart };
  // 缓存里先存着「还是原来那个进程」的测量：判定为活着
  assert.equal(probe.ownerStatus(record), 'live-or-reused');
  assert.equal(calls, 1);
  // pid 被新进程复用（新进程明显晚于记录）：但缓存未过期时仍读旧值（有界，不会永久）
  measured = Date.now();
  mono = 4_999;
  assert.equal(probe.ownerStatus(record), 'live-or-reused');
  assert.equal(calls, 1);
  // 缓存过期后重新测量，发现 pid 已被复用 → dead，锁可以收回
  mono = 5_000;
  assert.equal(probe.ownerStatus(record), 'dead');
  assert.equal(calls, 2, 'expired cache must re-measure');
});

test('read failure is only cached briefly and recovers once measurement succeeds', async t => {
  const child = await liveChild(t);
  const start = Date.now() - 60_000;
  let measured;
  let mono = 0;
  let calls = 0;
  const probe = createOwnerIdentityProbe({
    measure: () => {
      calls++;
      return measured;
    },
    monotonicNow: () => mono,
    ttlMs: 5_000,
    failureTtlMs: 1_000,
  });
  const reusedRecord = { pid: child.pid, host: hostname(), processStartedAt: start };
  // 读取失败：不能判死（确认不了），但也不能长时间缓存失败
  measured = undefined;
  assert.equal(probe.ownerStatus(reusedRecord), 'live-or-reused');
  assert.equal(calls, 1);
  mono = 500;
  assert.equal(probe.ownerStatus(reusedRecord), 'live-or-reused');
  assert.equal(calls, 1, 'failure is cached only for the short failure TTL');
  // 失败缓存过期后重试，这次测量成功并发现 pid 已被复用
  mono = 1_000;
  measured = Date.now();
  assert.equal(probe.ownerStatus(reusedRecord), 'dead');
  assert.equal(calls, 2, 'read failure must not be cached long-term');
  // 成功值按正常 TTL 缓存：同一个 pid、新的启动时刻被缓存下来，过期前不重复测量
  mono = 2_000;
  measured = Date.now();
  const current = { pid: child.pid, host: hostname(), processStartedAt: measured };
  assert.equal(probe.ownerStatus(current), 'live-or-reused');
  assert.equal(calls, 2, 'the successful measurement replaced the failure entry and is cached');
  mono = 5_999;
  assert.equal(probe.ownerStatus(current), 'live-or-reused');
  assert.equal(calls, 2);
  mono = 6_000;
  assert.equal(probe.ownerStatus(current), 'live-or-reused');
  assert.equal(calls, 3, 'a successful measurement also expires at the normal TTL');
});

test('system clock changes: a clock rollback never kills a live holder, and cache age uses the monotonic clock', async t => {
  const child = await liveChild(t);
  const recorded = Date.now();
  let wallOffset = 0;
  let mono = 0;
  let measured = recorded;
  let calls = 0;
  const probe = createOwnerIdentityProbe({
    measure: () => {
      calls++;
      // 系统时间被往前/往后调后，新启动的进程读到的启动时刻也会整体平移
      return measured;
    },
    monotonicNow: () => mono,
    ttlMs: 5_000,
  });
  const record = { pid: child.pid, host: hostname(), processStartedAt: recorded };
  assert.equal(probe.ownerStatus(record), 'live-or-reused');
  // 系统时间往后调一小时（Date.now 变了）：单调时钟不受影响，缓存不因墙钟跳变而提前过期或永不过期
  wallOffset = -3_600_000;
  mono = 4_000;
  assert.equal(probe.ownerStatus(record), 'live-or-reused');
  assert.equal(calls, 1);
  // 时钟回退后占着 pid 的进程（或测量值）比记录更早：只能按确认不了处理，绝不能误杀还活着的持有者
  measured = recorded - 3_600_000 + wallOffset;
  mono = 5_000;
  assert.equal(probe.ownerStatus(record), 'live-or-reused');
  assert.equal(calls, 2);
  // 时钟恢复正确且 pid 确实被更晚的进程复用：仍能判死
  measured = recorded + 10_000;
  mono = 10_000;
  assert.equal(probe.ownerStatus(record), 'dead');
});

test('lock recovery re-confirms process identity fresh before unlinking; a failed fresh read leaves the lock untouched', async t => {
  const root = await scratch(t);
  const dir = join(root, 'locks');
  await mkdir(dir, { recursive: true });
  const lock = join(dir, 'probe.lock');
  const child = await liveChild(t);
  const recorded = Date.now() - 60_000;

  // 第一次测量（准备缓存）与记录对得上 → 缓存说 live；之后的 fresh 测量发现 pid 已被复用 → 回收必须重新测量并收回
  let calls = 0;
  let freshValue = recorded;
  const probe = createOwnerIdentityProbe({
    measure: () => {
      calls++;
      return freshValue;
    },
    monotonicNow: () => 0,
    ttlMs: 60_000,
  });
  // 预热缓存：这一条记录用 old 启动时刻，量到的也是 old（同一时刻）→ live
  assert.equal(probe.ownerStatus({ pid: child.pid, host: hostname(), processStartedAt: recorded }), 'live-or-reused');
  assert.equal(calls, 1);
  // 现在锁里记录的是同一 pid 更早的持有者；缓存里还是「匹配」的旧值，未过期
  await writeFile(lock, JSON.stringify({ pid: child.pid, host: hostname(), processStartedAt: recorded, token: 'cached-live', acquiredAt: new Date().toISOString() }));
  freshValue = Date.now();
  const seen = [];
  assert.equal(
    await transaction(dir, 'probe', () => 'done', { timeoutMs: 3_000, probe, onRecovered: (info) => seen.push(info.holder.token) }),
    'done',
    '回收临界区必须绕过缓存重新确认身份，否则未过期的旧缓存会永久挡住已复用 pid 的锁回收',
  );
  assert.deepEqual(seen, ['cached-live']);
  assert.equal(calls, 2, 'the recovery recheck calls the measurement fresh');
  assert.deepEqual(await readdir(dir), []);

  // fresh 测量读取失败：确认不了身份 → 不删锁，阻塞超时，锁原样保留
  const lock2 = join(dir, 'probe2.lock');
  const good = { pid: child.pid, host: hostname(), processStartedAt: recorded, token: 'must-survive', acquiredAt: new Date().toISOString() };
  await writeFile(lock2, JSON.stringify(good));
  let n = 0;
  const failingProbe = createOwnerIdentityProbe({
    measure: () => {
      n++;
      return n === 1 ? recorded : undefined;
    },
    monotonicNow: () => 0,
    ttlMs: 60_000,
  });
  await assert.rejects(
    transaction(dir, 'probe2', () => assert.fail('must not enter'), { timeoutMs: 250, probe: failingProbe }),
    /Transaction lock is blocked/,
  );
  assert.equal(await readFile(lock2, 'utf8'), JSON.stringify(good), 'a failed fresh identity read must not reclaim the lock');
  assert.ok(!existsSync(lock2 + '.recover'), 'no recovery mutex is left behind');
});
