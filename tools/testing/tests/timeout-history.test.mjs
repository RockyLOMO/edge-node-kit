// 45 号 §4.2：历史校准倍率的记录与计算（T12）。
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  autoCalibration, calibrationFile, calibrationSummary, emptyCalibration, historyScaleFor, readCalibration, updateCalibration, writeCalibration,
} from '../timeout-history.mjs';
import { discard } from './support/discard.mjs';

const contextOf = (lockfiles = 'lock') => ({ lockfiles, environment: [['E2E_FAST_VOICE_PACK', 'h']], tools: { browser: { channel: 'chrome', version: '158.0.1' } } });
const passing = (file, ms, status = 'expected') => ({ id: `${file} > case`, file, status, durationMs: ms });
const day = 86_400_000;

/** 一份报告：三个文件、各一条通过用例；ratio 是目标机相对参考机的倍数；run 给出 runId 和完成时间 */
function report({ run, ratio = 1, lockfiles = 'lock', status = 'passed', extra = [] }) {
  return {
    runId: run.id, status, finishedAt: new Date(run.at).toISOString(), context: contextOf(lockfiles), timeoutPolicy: { scale: 1 },
    phases: [{
      id: 'game-e2e', status: 'passed', durationMs: 60_000,
      tests: ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'].map((file) => passing(file, 10_000 * ratio)).concat(extra),
    }],
  };
};
const run = (index) => ({ id: `run-${index}`, at: Date.UTC(2026, 11, 1 + index) });

test('auto calibration is on unless E2E_TIMEOUT_AUTO=0', () => {
  assert.equal(autoCalibration({}), true);
  assert.equal(autoCalibration({ E2E_TIMEOUT_AUTO: '1' }), true);
  assert.equal(autoCalibration({ E2E_TIMEOUT_AUTO: '0' }), false);
});

test('the record lives in the runtime directory; a missing or damaged file reads as an empty record', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xw-timeout-history-'));
  t.after(() => discard(dir));
  const file = calibrationFile(dir);
  assert.match(file, /timeout-calibration\.json$/);
  assert.deepEqual(await readCalibration(file), emptyCalibration());
  const store = updateCalibration(emptyCalibration(), { reference: report({ run: run(0) }), targets: [{ id: 'server-1', report: report({ run: run(0), ratio: 1.6 }) }], now: run(0).at });
  await writeCalibration(store, file);
  assert.deepEqual(await readCalibration(file), store);
  assert.equal(historyScaleFor(await readCalibration(file), 'server-1'), undefined, '一轮的样本还不够');
  writeFileSync(file, '{ not json');
  assert.deepEqual(await readCalibration(file), emptyCalibration());
});

test('T12: three completed runs with ratios 1.4 / 1.6 / 1.8 give an automatic scale of 2.0; before that the fixed value stays', () => {
  let store = emptyCalibration();
  const ratios = [1.4, 1.6, 1.8];
  ratios.forEach((ratio, index) => {
    store = updateCalibration(store, { reference: report({ run: run(index) }), targets: [{ id: 'server-1', report: report({ run: run(index), ratio }) }], now: run(index).at });
  });
  assert.equal(historyScaleFor(store, 'server-1'), 2, '中位 1.6 × 1.2 = 1.92，向上取到 0.25 → 2.0');
  assert.equal(store.machines['server-1'].raw, 1.92);
  assert.equal(store.machines['server-1'].limitedBy, null);
  assert.equal(store.machines['server-1'].files.length, 3);
  assert.equal(store.machines['server-1'].samples.length, 9);
  // 头两轮之后还只有 2 条样本：给不出倍率，沿机器固定值
  let early = emptyCalibration();
  [1.4, 1.6].forEach((ratio, index) => {
    early = updateCalibration(early, { reference: report({ run: run(index) }), targets: [{ id: 'server-1', report: report({ run: run(index), ratio }) }], now: run(index).at });
  });
  assert.equal(historyScaleFor(early, 'server-1'), undefined);
  assert.match(early.machines['server-1'].reason, /no comparable file/);
  assert.deepEqual(calibrationSummary(early), { 'server-1': { scale: null, source: 'fallback', raw: null, limitedBy: null, files: 0, reason: 'no comparable file', computedAt: new Date(run(1).at).toISOString() } });
});

test('T12: once a history scale exists it moves at most 0.5 per completed run, in either direction', () => {
  const calibrated = () => {
    let store = emptyCalibration();
    [1.4, 1.6, 1.8].forEach((ratio, index) => {
      store = updateCalibration(store, { reference: report({ run: run(index) }), targets: [{ id: 'server-1', report: report({ run: run(index), ratio }) }], now: run(index).at });
    });
    return store;
  };
  const runOnce = (previous, index, ratio) => updateCalibration(previous, { reference: report({ run: run(index) }), targets: [{ id: 'server-1', report: report({ run: run(index), ratio }) }], now: run(index).at });
  const machine = (store) => store.machines['server-1'];
  // 渐变（中位数不跟着单个离群样本走）：每一轮都相对上一轮算，变化都在 0.5 以内时照算出来的用
  let store = calibrated();
  assert.equal(machine(store).scale, 2);
  assert.equal(machine(runOnce(store, 3, 0.3)).scale, 2, '只快了一轮：倍率不动（偶发的快慢都不会立刻放大或缩小倍率）');
  assert.equal(machine(runOnce(runOnce(store, 3, 0.3), 4, 0.3)).scale, 1.75);
  store = runOnce(runOnce(runOnce(store, 3, 0.3), 4, 0.3), 5, 0.3);
  assert.equal(machine(store).scale, 1.25, '1.75 → 1.25 正好一步');
  assert.equal(machine(store).previous, 1.75);
  assert.equal(machine(store).limitedBy, null);
  assert.deepEqual([6, 7, 8, 9].map((index) => { store = runOnce(store, index, 9); return machine(store).scale; }), [1.75, 2, 2, 2.25]);
  assert.ok(machine(store).limitedBy === null);
  // 突变：倍率已经算到 2.0 之后，机器一下子慢了 9 倍。前两轮中位数还只动了一点（2.25），第三轮中位数跳到 5.4 倍、
  // 算出来是 4（上限），但一轮最多升 0.5：2.25 → 2.75；下一轮中位数 9 倍，仍然是 4 → 3.25
  store = calibrated();
  [3, 4, 5].forEach((index) => { store = runOnce(store, index, 9); });
  assert.equal(machine(store).scale, 2.75);
  assert.equal(machine(store).limitedBy, 'step');
  assert.equal(machine(store).previous, 2.25);
  assert.ok(machine(store).raw > 4, '算出来的倍率超过了上限，是一步 0.5 的限制把它压在这里');
  store = runOnce(store, 6, 9);
  assert.equal(machine(store).scale, 3.25);
  assert.equal(machine(store).limitedBy, 'step');
  assert.equal(machine(store).previous, 2.75);
});

test('samples must match the reference mode and dependencies; failed, flaky, skipped, stale, diagnostic or merged runs never add samples', () => {
  let store = emptyCalibration();
  // 两边依赖锁文件不同（另一套模式）：目标机的样本签名不同，不比
  store = updateCalibration(store, { reference: report({ run: run(0) }), targets: [{ id: 'server-1', report: report({ run: run(0), ratio: 3, lockfiles: 'other-lock' }) }], now: run(0).at });
  assert.equal(store.machines['server-1'].samples.length, 3, '样本照攒，只是现在不比');
  assert.match(store.machines['server-1'].reason, /no comparable file/);
  // 三轮同模式之后算得出来；失败的用例（哪怕很慢）从不进样本
  [1, 2, 3].forEach((index) => {
    store = updateCalibration(store, {
      reference: report({ run: run(index), extra: [passing('x.spec.ts', 900_000, 'unexpected')] }),
      targets: [{ id: 'server-1', report: report({ run: run(index), ratio: 2, extra: [passing('x.spec.ts', 900_000, 'unexpected'), passing('y.spec.ts', 900_000, 'flaky'), passing('z.spec.ts', 900_000, 'skipped')] }) }],
      now: run(index).at,
    });
  });
  assert.equal(historyScaleFor(store, 'server-1'), 2.5, '比值 2 × 1.2 = 2.4 → 2.5；失败的重试样本没有把倍率抬高');
  assert.deepEqual(store.machines['server-1'].files, ['a.spec.ts', 'b.spec.ts', 'c.spec.ts']);
  assert.equal(store.machines['server-1'].samples.length, 12);
  // 过期 / 诊断 / 多机合成的报告：一条样本都不加（合成的报告里只认这台机器自己的用例，这里的用例没有机器标记）
  for (const status of ['stale']) {
    store = updateCalibration(store, { reference: report({ run: run(9) }), targets: [{ id: 'server-1', report: report({ run: run(9), ratio: 9, status }) }], now: run(9).at });
  }
  for (const bad of [{ diagnostic: true }, { distributed: { mode: 'split' } }]) {
    store = updateCalibration(store, { reference: report({ run: run(9) }), targets: [{ id: 'server-1', report: { ...report({ run: run(9), ratio: 9 }), ...bad } }], now: run(9).at });
  }
  assert.equal(store.machines['server-1'].samples.length, 12);
  // 用例都过了、只差视觉签收（blocked）的报告是样本（2026-12-18 起）
  store = updateCalibration(store, { reference: report({ run: run(9) }), targets: [{ id: 'server-1', report: report({ run: run(9), ratio: 9, status: 'blocked' }) }], now: run(9).at });
  assert.equal(store.machines['server-1'].samples.length, 15);
  // 同一轮重复并进来不会重复计数
  store = updateCalibration(store, { reference: report({ run: run(2) }), targets: [{ id: 'server-1', report: report({ run: run(2), ratio: 2 }) }], now: run(2).at });
  assert.equal(store.machines['server-1'].samples.length, 15);
  // 每个文件最多留 10 条，超过 30 天的丢掉
  let many = emptyCalibration();
  for (let index = 0; index < 14; index++) many = updateCalibration(many, { reference: report({ run: run(index) }), targets: [{ id: 'server-1', report: report({ run: run(index), ratio: 1.5 }) }], now: run(13).at });
  assert.equal(many.machines['server-1'].samples.filter(({ file }) => file === 'a.spec.ts').length, 10);
  const aged = updateCalibration(many, { reference: report({ run: { id: 'late', at: run(13).at + 40 * day } }), targets: [{ id: 'server-1', report: report({ run: { id: 'late', at: run(13).at + 40 * day }, ratio: 1.5 }) }], now: run(13).at + 40 * day });
  assert.equal(aged.machines['server-1'].samples.length, 3, '只剩这一轮的 3 条');
});

// ---------------------------------------------------------------------------
// 71 号 T-04 / A-06 追加用例（纯追加，上方旧断言未改）
// ---------------------------------------------------------------------------
import { fallbackTimeoutScale } from '../timeout-history.mjs';
import { DEFAULT_SCHEDULER_POLICY } from '../scheduler-policy.mjs';

test('A-06: 第五台机器仅给 ID 时初始无记录倍率（远端 1.5 / 本机参考 1 / 切换基线），校准后回到历史倍率', () => {
  const unknownRemote = fallbackTimeoutScale({ machineId: 'fifth-pc' });
  assert.equal(unknownRemote.scale, 1.5);
  assert.equal(unknownRemote.source, 'unknown-default');
  assert.ok(typeof unknownRemote.reason === 'string' && unknownRemote.reason.length > 0);

  assert.deepEqual(fallbackTimeoutScale({ machineId: 'local' }), { scale: 1, source: 'local-reference', reason: 'local reference machine without calibration samples' });
  assert.equal(fallbackTimeoutScale({ machineId: 'youfan-pc', localName: 'youfan-pc' }).scale, 1);
  assert.equal(fallbackTimeoutScale({ machineId: 'youfan-pc', localName: 'youfan-pc' }).source, 'local-reference');

  const baseline = fallbackTimeoutScale({ machineId: 'fifth-pc', switchoverBaseline: 1.25 });
  assert.equal(baseline.scale, 1.25);
  assert.equal(baseline.source, 'switchover-baseline');
  // 越出 1..4 的切换基线不采用，回落到未知默认 1.5
  assert.equal(fallbackTimeoutScale({ machineId: 'fifth-pc', switchoverBaseline: 9 }).source, 'unknown-default');

  // 即便策略里把 unknownScale 写成 9，输出也夹紧在 1..4
  const widePolicy = { ...DEFAULT_SCHEDULER_POLICY, timeouts: { ...DEFAULT_SCHEDULER_POLICY.timeouts, unknownScale: 9 } };
  const clamped = fallbackTimeoutScale({ machineId: 'fifth-pc', policy: widePolicy });
  assert.ok(clamped.scale >= 1 && clamped.scale <= 4);

  // 第五台机器有了 3 轮校准样本后，fallback 直接返回历史校准倍率
  let store = emptyCalibration();
  [1.4, 1.6, 1.8].forEach((ratio, index) => {
    store = updateCalibration(store, { reference: report({ run: run(index) }), targets: [{ id: 'fifth-pc', report: report({ run: run(index), ratio }) }], now: run(index).at });
  });
  assert.equal(historyScaleFor(store, 'fifth-pc'), 2);
  assert.deepEqual(fallbackTimeoutScale({ machineId: 'fifth-pc', store }), { scale: 2, source: 'history', reason: null });
});

test('A-06: 技术倍率校准始终保持 1–4 且单轮变动 ≤0.5（极慢/极快冲击序列）', () => {
  let store = emptyCalibration();
  [1.4, 1.6, 1.8].forEach((ratio, index) => {
    store = updateCalibration(store, { reference: report({ run: run(index) }), targets: [{ id: 'fifth-pc', report: report({ run: run(index), ratio }) }], now: run(index).at });
  });
  let previous = historyScaleFor(store, 'fifth-pc');
  assert.ok(previous >= 1 && previous <= 4);

  const shocks = [20, 20, 20, 20, 20, 0.05, 0.05, 0.05, 0.05, 0.05, 30, 0.01, 8, 0.2, 0.2];
  shocks.forEach((ratio, offset) => {
    const r = run(10 + offset * 2);
    store = updateCalibration(store, {
      reference: report({ run: r }),
      targets: [{ id: 'fifth-pc', report: report({ run: r, ratio }) }],
      now: r.at,
    });
    const current = historyScaleFor(store, 'fifth-pc');
    assert.ok(Number.isFinite(current) && current >= 1 && current <= 4, `倍率 ${current} 越界`);
    assert.ok(Math.abs(current - previous) <= 0.5 + 1e-9, `单轮变动 ${Math.abs(current - previous)} 超过 0.5（${previous} -> ${current}）`);
    previous = current;
  });
});
