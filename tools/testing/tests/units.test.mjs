import assert from 'node:assert/strict';
import test from 'node:test';
import { batchUnitKey, FALLBACK_FILE_SECONDS, MAX_BATCHES_PER_MACHINE, planBatches, planRunBatches, rebalanceUnits, runUnitPool, shardUnitKey, specKeyOf, unitsOfRun } from '../units.mjs';

const costOf = (table) => (file) => table[file];
const batchSeconds = (batch, table) => batch.reduce((sum, file) => sum + table[file], 0);

test('planBatches splits ordinary specs by estimated cost into ~target batches, LPT first, plan order inside a batch, every file exactly once', () => {
  const table = { a: 400, b: 150, c: 140, d: 130, e: 120, f: 110 };
  const files = Object.keys(table);
  const batches = planBatches(files, { costOf: costOf(table), targetSeconds: 300 });
  assert.deepEqual(batches.map((batch) => batchSeconds(batch, table)), [400, 250, 250, 150]);
  assert.deepEqual(batches.flat().sort(), [...files].sort());
  for (const batch of batches) assert.deepEqual(batch, [...batch].sort(), 'a batch keeps the plan order of its files');
});

test('planBatches 71 target 180s, no 16-batch cap (MAX_BATCHES_PER_MACHINE unlimited), serial/long files isolated', () => {
  // 10 × 40s = 400s，默认目标 180s → ceil(400/180)=3 批 → 4/3/3
  const ten40 = Array.from({ length: 10 }, (_, index) => 'f' + index);
  const b40 = planBatches(ten40, { costOf: () => 40 });
  assert.deepEqual(b40.map((b) => b.length), [4, 3, 3], '71 default target 180s gives 4/3/3');

  // 71 §6.1：移除全程只建 16 批造成的过长批次
  const many = Array.from({ length: 100 }, (_, index) => 'g' + index);
  const capped = planBatches(many, { targetSeconds: 200 });
  assert.equal(capped.length, 23, '100 × 45s / 200s = ceil(22.5) = 23 batches (no 16-batch cap)');
  assert.equal(MAX_BATCHES_PER_MACHINE, Number.MAX_SAFE_INTEGER);
  assert.equal(capped.flat().length, 100);
  assert.deepEqual(planBatches(['only']), [['only']]);
  assert.deepEqual(planBatches([]), []);
  assert.equal(FALLBACK_FILE_SECONDS, 45);

  // serialFiles 与单长文件独立成批
  const withSerial = planBatches(['s1', 'x', 'y'], { costOf: () => 30, serialFiles: ['s1'], targetSeconds: 100 });
  assert.ok(withSerial.some((b) => b.length === 1 && b[0] === 's1'));
});

test('planRunBatches attaches batches to multi-file e2e runs only; dependencies, single files and shard files are left alone', () => {
  const runs = [
    { id: 'game-build', dependency: true, files: ['x', 'y'] },
    { id: 'game-e2e', files: ['a', 'b', 'c', 'd'], shards: [{ file: 's', shardIndex: 0 }, { file: 's', shardIndex: 1 }] },
    { id: 'legacy-e2e', files: ['one'] },
    { id: 'docs' },
  ];
  const out = planRunBatches(runs, { costOf: costOf({ a: 400, b: 150, c: 140, d: 130 }), targetSeconds: 300 });
  assert.equal(out[0], runs[0], 'the build step is not a movable unit');
  assert.deepEqual(out[1].batches.map((batch) => [...batch].sort()), [['a'], ['c', 'd'], ['b']], 'only ordinary files are batched, shards stay shards');
  assert.deepEqual(out[1].shards, runs[1].shards);
  assert.equal(out[2], runs[2]);
  assert.equal(out[3], runs[3]);
  const small = planRunBatches([{ id: 'game-e2e', files: ['a', 'b'] }], { costOf: costOf({ a: 20, b: 20 }) });
  assert.equal(small[0].batches, undefined);
});

test('unit keys are shared by the runner, the run spec and the distributor', () => {
  assert.equal(specKeyOf('game-client/tests/e2e/domains/home.dynamic-visual.spec.ts'), 'domains/home.dynamic-visual');
  assert.equal(batchUnitKey('game-e2e', 3), 'game-e2e#batch3');
  assert.equal(shardUnitKey('game-e2e', 'game-client/tests/e2e/home/home.spec.ts', 2), 'game-e2e#home/home#2');
  const units = unitsOfRun({
    id: 'game-e2e', files: ['a', 'b', 's'], batches: [['a'], ['b']], shards: [{ file: 's', shardIndex: 1 }],
  });
  assert.deepEqual(units.map(({ key, kind }) => [key, kind]), [['game-e2e#batch0', 'batch'], ['game-e2e#batch1', 'batch'], ['game-e2e#s#1', 'shard']]);
  assert.deepEqual(units[0].files, ['a']);
  assert.deepEqual(units[2].shard, { file: 's', shardIndex: 1 });
  assert.deepEqual(unitsOfRun({ id: 'game-e2e', files: ['a', 'b'] }).map(({ key }) => key), ['game-e2e#batch0']);
  assert.deepEqual(unitsOfRun({ id: 'game-build', dependency: true, files: ['a'] }), []);
  assert.deepEqual(unitsOfRun({ id: 'game-e2e', files: ['s'], shards: [{ file: 's', shardIndex: 0 }] }).map(({ kind }) => kind), ['shard']);
});

test('rebalanceUnits legacy helper still returns consistent moves (compat export only; scheduler uses global F)', () => {
  const { moves } = rebalanceUnits({ busy: [{ id: 'm1', pending: [{ key: 'b1', seconds: 100 }] }], idle: [{ id: 'm2' }] });
  assert.ok(Array.isArray(moves));
});

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const ok = (unit, durationMs = 5) => ({ status: 'passed', code: 0, durationMs, log: null });
const unit = (key) => ({ key, kind: 'batch' });

test('runUnitPool respects online concurrency (number or function), starts in order, returns results map', async () => {
  const units = ['a', 'b', 'c', 'd', 'e'].map(unit);
  let active = 0, most = 0;
  const res = await runUnitPool(units, {
    concurrency: 2,
    run: async (entry) => { active++; most = Math.max(most, active); await sleep(10); active--; return ok(entry); },
  });
  assert.equal(most, 2);
  assert.equal(res.serialOnly, false);
  assert.equal(res.results.size, 5);
  const empty = await runUnitPool([], { concurrency: 3, run: async () => ok(unit('none')) });
  assert.equal(empty.results.size, 0);

  // 在线并发函数动态从 2 变 1：不杀在途，只不再超额启动
  let target = 2;
  let cur = 0, peakAfterSwitch = 0;
  const dynUnits = ['u0', 'u1', 'u2', 'u3', 'u4'].map(unit);
  await runUnitPool(dynUnits, {
    concurrency: () => target,
    run: async (entry) => {
      cur++;
      if (target === 1) peakAfterSwitch = Math.max(peakAfterSwitch, cur);
      await sleep(15);
      cur--;
      if (entry.key === 'u0') target = 1;
      return ok(entry);
    },
  });
  assert.ok(peakAfterSwitch <= 1, 'after target drops to 1 no new overlapping starts');
});

test('runUnitPool skips reassigned units without starting them', async () => {
  const lines = [], ran = [];
  const units = ['a', 'b', 'c'].map(unit);
  const { results } = await runUnitPool(units, {
    run: async (entry) => { ran.push(entry.key); return ok(entry); },
    isReassigned: (key) => key === 'b', inform: (line) => lines.push(line),
  });
  assert.deepEqual(ran, ['a', 'c']);
  assert.deepEqual(results.get('b'), { skipped: 'reassigned' });
  assert.equal(units[1].startedAt, undefined);
});

test('A-13: first-starter failure that actually overlapped a later unit is rerun alone ONCE (passed-alone); failed-alone keeps failure; serial failure zero retry; budget persisted on unit.counters', async () => {
  // 首个启动者 a 先发，随后 b 并发进入；a 的首轮区间与 b 有正交集 → a 必须单独复测一次（即使 a 先启动）
  const calls = [];
  const aUnit = unit('a'), bUnit = unit('b');
  const first = await runUnitPool([aUnit, bUnit], {
    concurrency: 2,
    run: async (entry, info) => {
      calls.push(`${entry.key}:${info.alone ? 'alone' : 'main'}`);
      await sleep(entry.key === 'a' ? (info.alone ? 15 : 60) : 25);
      if (entry.key === 'a' && !info.alone) return { status: 'failed', code: 1, durationMs: 60 };
      return ok(entry, 15);
    },
  });
  assert.equal(first.results.get('a').outcome.status, 'passed');
  assert.equal(aUnit.isolatedRetry, 'passed-alone');
  assert.equal(aUnit.overlapped, true, 'a overlapped with b even though a started first');
  assert.equal(aUnit.firstAttempt.code, 1, 'first attempt failure evidence preserved');
  assert.equal(first.concurrencyIssues.includes('a'), true);
  assert.deepEqual(calls.filter((c) => c.startsWith('a:')), ['a:main', 'a:alone'], 'exactly one isolated retry');

  // 单独复测仍失败 → failed-alone，总次数 2
  const failCalls = [];
  const bFail = unit('b');
  await runUnitPool([bFail, unit('c')], {
    concurrency: 2,
    run: async (entry) => {
      failCalls.push(entry.key);
      await sleep(15);
      return entry.key === 'b' ? { status: 'failed', code: 1, durationMs: 15 } : ok(entry, 5);
    },
  });
  assert.equal(bFail.isolatedRetry, 'failed-alone');
  assert.equal(failCalls.filter((k) => k === 'b').length, 2);

  // 串行失败零重试
  const serialCalls = [];
  await runUnitPool([unit('x'), unit('y')], {
    concurrency: 1,
    run: async (entry) => { serialCalls.push(entry.key); return entry.key === 'x' ? { status: 'failed', code: 1, durationMs: 2 } : ok(entry); },
  });
  assert.deepEqual(serialCalls, ['x', 'y']);

  // 跨调用计数：counters.isolatedRetries 已用 → 不再复测
  const budgetUnit = unit('B');
  budgetUnit.counters = { isolatedRetries: 1 };
  let budgetRuns = 0;
  await runUnitPool([budgetUnit, unit('C2')], {
    concurrency: 2,
    run: async (entry) => { if (entry.key === 'B') { budgetRuns++; await sleep(20); return { status: 'failed', code: 1, durationMs: 20 }; } await sleep(15); return ok(entry); },
  });
  assert.equal(budgetRuns, 1, 'isolated retry budget already consumed → no extra run');
});

test('runUnitPool abort and cancellation propagate cleanly without restarting failed units', async () => {
  const calls = [];
  let stopped = false;
  const cancelled = new Error('cancel before isolated retry');
  await assert.rejects(runUnitPool([unit('a'), unit('b')], {
    concurrency: 2,
    abort: () => (stopped ? cancelled : null),
    run: async (entry) => {
      calls.push(entry.key);
      if (entry.key === 'b') { stopped = true; return { status: 'failed', code: 1, durationMs: 5 }; }
      await sleep(20);
      return ok(entry);
    },
  }), (error) => error === cancelled);
  assert.equal(calls.filter((c) => c === 'b').length, 1);
});

test('runUnitPool gate / admission backpressure never deadlocks on first unit and uses injected pause without losing units', async () => {
  const order = [];
  let free = 900;
  const lines = [];
  const { results } = await runUnitPool(['a', 'b', 'c'].map(unit), {
    concurrency: 2,
    gate: (running) => running === 0 || free >= 1024,
    pause: async () => { order.push('pause'); free = 2000; await sleep(1); },
    inform: (line) => lines.push(line),
    run: async (entry) => { order.push('start:' + entry.key); await sleep(8); return ok(entry); },
  });
  assert.equal(results.size, 3);
  assert.deepEqual(order.filter((i) => i.startsWith('start:')), ['start:a', 'start:b', 'start:c']);

  // gate 永远 false：首路仍启动，后续一个一个跑完，绝不死锁（测试超时就是失败）
  const doneKeys = [];
  await runUnitPool(['x', 'y'].map(unit), {
    concurrency: 2, gate: () => false, pause: async () => sleep(2),
    run: async (entry) => { doneKeys.push(entry.key); await sleep(3); return ok(entry); },
  });
  assert.deepEqual(doneKeys, ['x', 'y']);

  // admission 在单独复测前暂拒（tryAcquire 返回 null）：单元留在 isolatedQueue 不丢，准入恢复后恰好复测一次并通过
  let blockAloneRetry = false;
  const ctrlUnits = [unit('p'), unit('q')];
  const res = await runUnitPool(ctrlUnits, {
    concurrency: 2, pauseMs: 5, pause: async () => { await sleep(5); },
    candidateOf: (u) => ({ unitId: u.key, retryCandidate: u.overlapped === true || blockAloneRetry }),
    admission: {
      tryAcquire: (cand) => {
        if (cand.retryCandidate && blockAloneRetry) return null;
        return { id: Math.random().toString(36).slice(2) };
      },
      markRunning() {}, release() {}, setSerialOnly() {},
    },
    run: async (entry, info) => {
      if (entry.key === 'p' && !info.alone) {
        blockAloneRetry = true;
        setTimeout(() => { blockAloneRetry = false; }, 25);
        await sleep(20);
        return { status: 'failed', code: 1, durationMs: 20 };
      }
      await sleep(5);
      return ok(entry, 5);
    },
  });
  assert.equal(res.results.get('p').outcome.status, 'passed');
  assert.equal(ctrlUnits[0].isolatedRetry, 'passed-alone');
  assert.equal(res.stats.isolatedRetries, 1);
});
