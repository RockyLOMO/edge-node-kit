// 71 号 TestHub 私有历史：可控时钟覆盖采样、30 天边界、活跃/共享保留、重启墓碑与每日样本清理。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { SchedulerLedger } from '../../tools/testing/scheduler-ledger.mjs';
import { DEFAULT_SCHEDULER_POLICY, policyHashOf } from '../../tools/testing/scheduler-policy.mjs';
import { HubHistory } from '../history.mjs';

const POLICY = { ...DEFAULT_SCHEDULER_POLICY, policyHash: policyHashOf(DEFAULT_SCHEDULER_POLICY) };
const T0 = 1_800_000_000_000; // 分钟对齐
const DAY = 86_400_000;
const MINUTE = 60_000;

function cleanupFor(t) {
  const steps = [];
  t.after(() => { for (const step of steps.reverse()) { try { step(); } catch { /* ignore */ } } });
  return {
    dir(prefix = 'xw-hub-hist-') {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      steps.push(() => rmSync(dir, { recursive: true, force: true }));
      return dir;
    },
    defer(fn) { steps.push(fn); },
  };
}

const unitOf = (unitId, extra = {}) => ({
  unitId, key: unitId, phaseId: 'p', phaseKind: 'unit', kind: 'whole', files: null, standardSeconds: 10, forcedMachine: 'm1', ...extra,
});

async function completeUnit(ledger, requestId, unitId) {
  ledger.submitRequest({ request: { requestId, runId: `run-${requestId}` }, units: [unitOf(unitId)] });
  const offer = ledger.offerUnits({ machineId: 'm1', sessionId: 's1', freeSlots: 1, maxOffers: 4 }).offers.find((o) => o.ledgerUnitId === unitId);
  assert.ok(offer, `${unitId} offered`);
  const accepted = ledger.acceptOffer({ machineId: 'm1', sessionId: 's1', ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, token: offer.leaseToken });
  assert.equal(accepted.ok, true);
  ledger.reportSample({ machineId: 'm1', ledgerUnitId: unitId, epoch: offer.epoch, sample: { cpuPercent: 10 } });
  const result = await ledger.completeUnit({
    machineId: 'm1', sessionId: 's1', ledgerUnitId: unitId, epoch: offer.epoch, attempt: offer.attempt,
    token: offer.leaseToken, result: { status: 'passed', code: 0, tests: [] },
  });
  assert.equal(result.outcome, 'passed');
}

test('HubHistory 采样：每机每分钟首条新鲜 CPU（cpuPercent/cpu）与在跑数，跳过过期与缺失，支持 sinceMs', (t) => {
  let clock = T0;
  const ctx = cleanupFor(t);
  const root = ctx.dir();
  const ledger = new SchedulerLedger({ dir: join(root, 'ledger'), policy: POLICY, now: () => clock }).load();
  const history = new HubHistory({ dir: join(root, 'history'), ledger, now: () => clock });
  ctx.defer(() => history.close());
  ledger.machineReady({ machineId: 'm1', sessionId: 's1', hostInfo: { selfStop: true } });
  ledger.machineSnapshot({ machineId: 'm1', sessionId: 's1', snapshot: { seq: 1, freeSlots: 2, machineCpuPercent: 1, cpuPercent: 42 } });
  ledger.submitRequest({ request: { requestId: 'req-s', runId: 'run-s' }, units: [unitOf('u-s')] });
  const offer = ledger.offerUnits({ machineId: 'm1', sessionId: 's1', freeSlots: 1, maxOffers: 1 }).offers[0];
  assert.ok(offer);
  assert.equal(ledger.acceptOffer({ machineId: 'm1', sessionId: 's1', ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, token: offer.leaseToken }).ok, true);

  history.tick();
  assert.deepEqual(history.samples('m1'), [{ at: T0, cpuPercent: 42, running: 1 }]);

  // 同分钟重复调用不覆盖、不重复写盘
  clock += 10_000;
  ledger.machineSnapshot({ machineId: 'm1', sessionId: 's1', snapshot: { seq: 2, freeSlots: 2, cpuPercent: 77 } });
  history.tick();
  assert.deepEqual(history.samples('m1'), [{ at: T0, cpuPercent: 42, running: 1 }]);

  // 跨分钟但快照过期：跳过
  clock = T0 + MINUTE;
  history.tick();
  assert.equal(history.samples('m1').length, 1);

  // 新快照走 cpu 字段；请求取消后在跑数归零
  ledger.cancelRequest('req-s');
  ledger.machineSnapshot({ machineId: 'm1', sessionId: 's1', snapshot: { seq: 3, freeSlots: 2, cpu: 55 } });
  history.tick();
  assert.deepEqual(history.samples('m1'), [
    { at: T0, cpuPercent: 42, running: 1 },
    { at: T0 + MINUTE, cpuPercent: 55, running: 0 },
  ]);
  assert.deepEqual(history.samples('m1', T0 + MINUTE), [{ at: T0 + MINUTE, cpuPercent: 55, running: 0 }]);

  // 新鲜但无 CPU 指标：跳过
  clock = T0 + 2 * MINUTE;
  ledger.machineSnapshot({ machineId: 'm1', sessionId: 's1', snapshot: { seq: 4, freeSlots: 2 } });
  history.tick();
  assert.equal(history.samples('m1').length, 2);
});

test('HubHistory samples 仅返回最新 1440 条（升序），重启可读，跨日清理 30 天前样本', (t) => {
  let clock = T0;
  const ctx = cleanupFor(t);
  const root = ctx.dir();
  const ledger = new SchedulerLedger({ dir: join(root, 'ledger'), policy: POLICY, now: () => clock }).load();
  const histDir = join(root, 'history');
  const init = new HubHistory({ dir: histDir, ledger, now: () => clock });
  init.close();
  const seed = new DatabaseSync(join(histDir, 'history.sqlite'));
  seed.exec('BEGIN');
  const insert = seed.prepare('INSERT INTO samples(machine_id, minute, cpu, running) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < 1450; i += 1) insert.run('m1', T0 + i * MINUTE, i % 100, i % 3);
  seed.exec('COMMIT');
  seed.close();
  const history = new HubHistory({ dir: histDir, ledger, now: () => clock });
  ctx.defer(() => history.close());

  // 首次 tick 触发当日清理但不删 30 天内样本；只返回最新 1440 条（升序）
  history.tick();
  const latest = history.samples('m1');
  assert.equal(latest.length, 1440);
  assert.deepEqual(latest[0], { at: T0 + 10 * MINUTE, cpuPercent: 10, running: 1 });
  assert.deepEqual(latest.at(-1), { at: T0 + 1449 * MINUTE, cpuPercent: 49, running: 0 });

  // 第 30 天跨日：按 30 天滚动窗口删除 cutoff 之前样本（保留 minute == cutoff）
  clock = T0 + 30 * DAY + 600 * MINUTE;
  history.tick();
  const kept = history.samples('m1');
  assert.equal(kept.length, 850);
  assert.deepEqual(kept[0], { at: T0 + 600 * MINUTE, cpuPercent: 0, running: 0 });
  assert.deepEqual(kept.at(-1), { at: T0 + 1449 * MINUTE, cpuPercent: 49, running: 0 });
});

test('HubHistory 终态首见满 30 天才 closeRequest 并清理无引用结果文件；执行中、共享任务与外部文件保留', async (t) => {
  let clock = T0;
  const ctx = cleanupFor(t);
  const root = ctx.dir();
  const ledger = new SchedulerLedger({ dir: join(root, 'ledger'), policy: POLICY, now: () => clock }).load();
  const history = new HubHistory({ dir: join(root, 'history'), ledger, now: () => clock });
  ctx.defer(() => history.close());
  ledger.machineReady({ machineId: 'm1', sessionId: 's1', hostInfo: { selfStop: true } });
  ledger.machineSnapshot({ machineId: 'm1', sessionId: 's1', snapshot: { seq: 1, freeSlots: 2, cpuPercent: 10 } });
  await completeUnit(ledger, 'r1', 'u-shared');
  const mainFile = join(ledger.resultsDir, 'u-shared.json');
  const samplesFile = join(ledger.resultsDir, 'u-shared.samples.json');
  assert.equal(existsSync(mainFile), true);
  assert.equal(existsSync(samplesFile), true);

  // 另一台机上持续运行中的请求（严格保护，永不因超 30 天被收口）
  ledger.machineReady({ machineId: 'm2', sessionId: 's2', hostInfo: { selfStop: true } });
  ledger.machineSnapshot({ machineId: 'm2', sessionId: 's2', snapshot: { seq: 1, freeSlots: 1, cpuPercent: 5 } });
  ledger.submitRequest({ request: { requestId: 'r3', runId: 'run3' }, units: [unitOf('u-active', { forcedMachine: 'm2' })] });
  const activeOffer = ledger.offerUnits({ machineId: 'm2', sessionId: 's2', freeSlots: 1, maxOffers: 1 }).offers[0];
  assert.equal(activeOffer.ledgerUnitId, 'u-active');
  assert.equal(ledger.acceptOffer({ machineId: 'm2', sessionId: 's2', ledgerUnitId: 'u-active', epoch: activeOffer.epoch, token: activeOffer.leaseToken }).ok, true);

  history.tick(); // r1 首次发现终态 T0；r3 仍在跑
  assert.ok(ledger.state.requests.r1);

  // r2 共享同一已通过单元，10 天后才被提交并首次发现终态
  clock += 10 * DAY;
  ledger.submitRequest({ request: { requestId: 'r2', runId: 'run2' }, units: [unitOf('u-shared')] });
  history.tick();
  const foreign = join(ledger.resultsDir, 'foreign.json');
  writeFileSync(foreign, JSON.stringify({ ledgerUnitId: 'someone-else' }));

  clock = T0 + 30 * DAY - 1;
  history.tick();
  assert.ok(ledger.state.requests.r1 && ledger.state.requests.r2);
  assert.equal(existsSync(mainFile), true);

  clock = T0 + 30 * DAY; // 满 30 天：r1 收口，但共享单元仍被 r2 引用
  history.tick();
  assert.equal(ledger.state.requests.r1, undefined);
  assert.ok(ledger.state.requests.r2 && ledger.state.requests.r3);
  assert.deepEqual(ledger.state.units['u-shared'].requests, ['r2']);
  assert.equal(existsSync(mainFile), true);
  assert.equal(existsSync(samplesFile), true);
  assert.equal(existsSync(foreign), true);
  assert.equal(ledger.state.units['u-active'].state, 'running');
  // 收口后 snapshot.prev 也已是干净状态，不再保留已关闭批次
  const cleanPrev = JSON.parse(readFileSync(join(ledger.dir, 'snapshot.prev.json'), 'utf8'));
  assert.equal(cleanPrev.requests.r1, undefined);

  clock = T0 + 40 * DAY - 1;
  history.tick();
  assert.ok(ledger.state.requests.r2);
  assert.equal(existsSync(mainFile), true);

  clock = T0 + 40 * DAY; // r2 满 30 天：单元无引用，精确清理两份结果文件
  history.tick();
  assert.equal(ledger.state.requests.r2, undefined);
  assert.equal(ledger.state.units['u-shared'], undefined);
  assert.equal(existsSync(mainFile), false);
  assert.equal(existsSync(samplesFile), false);
  assert.equal(existsSync(foreign), true);
  assert.equal(ledger.state.units['u-active'].state, 'running');
  assert.ok(ledger.state.requests.r3);
});

test('HubHistory 重启保留终态计时与收口墓碑；snapshot.prev 回退恢复的已清批次立即再次收口', async (t) => {
  let clock = T0;
  const ctx = cleanupFor(t);
  const root = ctx.dir();
  const ledgerDir = join(root, 'ledger');
  const histDir = join(root, 'history');
  const ledger1 = new SchedulerLedger({ dir: ledgerDir, policy: POLICY, now: () => clock }).load();
  const history1 = new HubHistory({ dir: histDir, ledger: ledger1, now: () => clock });
  ctx.defer(() => history1.close());
  ledger1.machineReady({ machineId: 'm1', sessionId: 's1', hostInfo: { selfStop: true } });
  ledger1.machineSnapshot({ machineId: 'm1', sessionId: 's1', snapshot: { seq: 1, freeSlots: 1, cpuPercent: 10 } });
  await completeUnit(ledger1, 'r-restart', 'u-restart');
  const resultFile = join(ledger1.resultsDir, 'u-restart.json');
  const samplesFile = join(ledger1.resultsDir, 'u-restart.samples.json');
  history1.tick(); // 终态首次发现于 T0
  assert.equal(existsSync(resultFile), true);
  history1.close();

  // 重启：20 天后终态计时仍从 T0 算，不得提前关闭
  clock = T0 + 20 * DAY;
  const ledger2 = new SchedulerLedger({ dir: ledgerDir, policy: POLICY, now: () => clock }).load();
  const history2 = new HubHistory({ dir: histDir, ledger: ledger2, now: () => clock });
  ctx.defer(() => history2.close());
  history2.tick();
  assert.ok(ledger2.state.requests['r-restart']);
  assert.equal(existsSync(resultFile), true);
  ledger2.snapshot();
  const staleSnapshot = readFileSync(join(ledgerDir, 'snapshot.json'), 'utf8');

  clock = T0 + 30 * DAY;
  history2.tick();
  assert.equal(ledger2.state.requests['r-restart'], undefined);
  assert.equal(existsSync(resultFile), false);
  assert.equal(existsSync(samplesFile), false);
  const cleanPrev = JSON.parse(readFileSync(join(ledgerDir, 'snapshot.prev.json'), 'utf8'));
  assert.equal(cleanPrev.requests['r-restart'], undefined);
  history2.close();

  // 模拟 snapshot.prev 旧状态回退（旧快照仍含已收口请求与单元）
  writeFileSync(join(ledgerDir, 'snapshot.prev.json'), staleSnapshot);
  rmSync(join(ledgerDir, 'snapshot.json'), { force: true });
  const ledger3 = new SchedulerLedger({ dir: ledgerDir, policy: POLICY, now: () => clock }).load();
  assert.ok(ledger3.state.requests['r-restart'], 'stale snapshot.prev resurrects request before history tick');
  writeFileSync(resultFile, JSON.stringify({ ledgerUnitId: 'u-restart', machineId: 'm1' }));
  writeFileSync(samplesFile, '[]');
  const history3 = new HubHistory({ dir: histDir, ledger: ledger3, now: () => clock });
  ctx.defer(() => history3.close());
  history3.tick();
  assert.equal(ledger3.state.requests['r-restart'], undefined);
  assert.equal(existsSync(resultFile), false);
  assert.equal(existsSync(samplesFile), false);

  // 再重启：收口结果保持幂等
  const ledger4 = new SchedulerLedger({ dir: ledgerDir, policy: POLICY, now: () => clock }).load();
  assert.equal(ledger4.state.requests['r-restart'], undefined);
});
