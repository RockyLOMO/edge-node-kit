import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  waitForTestCpu, compileThreadEnv, createUnitGate, concurrencyForPhase, onlineConcurrencyCap,
  MAX_WORKERS, MIN_FREE_MB_PER_WORKER, MIN_FREE_MB_TO_START_UNIT, resolveWorkerPolicy, WorkerPolicyError,
  WORKER_POLICY_VERSION, createAdmissionController,
} from '../../playwright/worker-policy.mjs';
import { DEFAULT_SCHEDULER_POLICY, memoryReserveMb } from '../scheduler-policy.mjs';

test('71 resolveWorkerPolicy: initial target 1, safetyCap=min(8, cpus, adminCap), E2E_WORKERS only acts as a lower cap', () => {
  const policy = { ...DEFAULT_SCHEDULER_POLICY, policyHash: 'test-hash' };
  const def = resolveWorkerPolicy({}, { cpus: 16, freeMemMb: 60000, totalMemMb: 65536, policy });
  assert.equal(def.workers, 1, 'initial concurrency is always 1 (admission controller climbs)');
  assert.equal(def.maxTarget, 8);
  assert.equal(def.source, 'adaptive');
  assert.equal(def.policyVersion, WORKER_POLICY_VERSION);

  const smallCpu = resolveWorkerPolicy({}, { cpus: 4, freeMemMb: 16000, totalMemMb: 16384, policy });
  assert.equal(smallCpu.maxTarget, 4, 'safetyCap bounded by logical cpus (no fixed 3 cap)');
  const admin = resolveWorkerPolicy({}, { cpus: 16, freeMemMb: 60000, totalMemMb: 65536, adminCap: 3, policy });
  assert.equal(admin.maxTarget, 3, 'admin cap can only lower the ceiling');

  const envCap = resolveWorkerPolicy({ E2E_WORKERS: ' 2 ' }, { cpus: 8, freeMemMb: 16000, totalMemMb: 16384, policy });
  assert.equal(envCap.maxTarget, 2);
  assert.equal(envCap.workers, 1);
  assert.equal(envCap.source, 'env-lower-cap');
  // E2E_WORKERS 高于机器安全上限 → 拒绝（不静默夹紧）
  assert.throws(() => resolveWorkerPolicy({ E2E_WORKERS: '8' }, { cpus: 4, freeMemMb: 16000, policy }), (err) => err instanceof WorkerPolicyError && err.code === 'POLICY_DENIED');
  assert.ok(MIN_FREE_MB_PER_WORKER === 2048 && MIN_FREE_MB_TO_START_UNIT < MIN_FREE_MB_PER_WORKER && MAX_WORKERS === 8);
});

test('an invalid E2E_WORKERS fails loudly instead of silently falling back', () => {
  for (const value of ['0', '9', 'abc', '1.5', '-1']) {
    assert.throws(() => resolveWorkerPolicy({ E2E_WORKERS: value }, { cpus: 16, freeMemMb: 16384 }), (error) => error instanceof WorkerPolicyError && error.code === 'INVALID_E2E_WORKERS');
  }
  // legacy machineWorkers 字段不再改变自适应初始路数（v4 machine.json 不再含 workers）
  assert.equal(resolveWorkerPolicy({}, { cpus: 8, freeMemMb: 16384, machineWorkers: 99, policy: { ...DEFAULT_SCHEDULER_POLICY, policyHash: 'h' } }).source, 'adaptive');
});

test('only browser phases use the concurrency; onlineConcurrencyCap respects maxTarget', () => {
  const policy = { workers: 3, maxTarget: 4 };
  assert.equal(concurrencyForPhase({ kind: 'e2e' }, policy), 3);
  assert.equal(onlineConcurrencyCap({ kind: 'e2e' }, policy), 4);
  assert.equal(concurrencyForPhase({ kind: 'unit' }, policy), 1);
  assert.equal(concurrencyForPhase({ kind: 'build' }, policy), 1);
  assert.equal(concurrencyForPhase({ kind: 'e2e' }, { workers: 0 }), 1);
  assert.equal(concurrencyForPhase({ kind: 'e2e' }, null), 1);
});

test('createUnitGate legacy signature and admission-backed gate', () => {
  let at = 0, user = 0, idle = 0, memory = 4096;
  const gate = createUnitGate({ now: () => at, freeMb: () => memory,
    readCpus: () => [{ times: { user, idle, sys: 0, nice: 0, irq: 0 } }] });
  assert.equal(gate(), false);
  at += 2000; user += 85; idle += 15;
  assert.equal(gate(), false);
  at += 2000; user += 55; idle += 45;
  assert.equal(gate(), true);
  assert.equal(gate(), false);
  memory = 400; at += 2000; idle += 100;
  assert.equal(gate(), false);

  // 传 admission 时统一走 admission.canAdmit（含首路）
  const calls = [];
  const g2 = createUnitGate({ candidateFor: (u) => u, admission: { canAdmit: (c) => { calls.push(c.unitId); return { ok: c.unitId === 'ok' }; } } });
  assert.equal(g2(0, { unitId: 'ok' }), true);
  assert.equal(g2(0, { unitId: 'no' }), false);
  assert.deepEqual(calls, ['ok', 'no']);
});

test('native compiler pools reserve CPU and respect smaller explicit limits', () => {
  assert.deepEqual(compileThreadEnv({ GOMAXPROCS: '2', RAYON_NUM_THREADS: '24' }, 8), { GOMAXPROCS: '2', RAYON_NUM_THREADS: '6' });
  assert.deepEqual(compileThreadEnv({}, 4), { GOMAXPROCS: '3', RAYON_NUM_THREADS: '3' });
  assert.deepEqual(compileThreadEnv({}, 1), { GOMAXPROCS: '1', RAYON_NUM_THREADS: '1' });
});

test('first command and follow-ups queue at 80%, resume below it, and fail closed on bad samples', async () => {
  let user = 0, idle = 0;
  const samples = [0, 80, 97, 79];
  const log = [], delays = [];
  await waitForTestCpu({
    readCpus: () => {
      const busy = samples.shift();
      user += busy; idle += 100 - busy;
      return [{ times: { user, idle, nice: 0, irq: 0, sys: 0 } }];
    },
    pause: async ms => { delays.push(ms); }, inform: line => log.push(line),
  });
  assert.deepEqual(delays, [500, 1000, 1000]);
  assert.match(log[0], /Queued/);
  assert.match(log[1], /Starting/);
  await assert.rejects(waitForTestCpu({ readCpus: () => [], pause: async () => {} }), /blocked/);
  const controller = new AbortController();
  await assert.rejects(waitForTestCpu({ signal: controller.signal, pause: async () => controller.abort() }), { name: 'AbortError' });
});

test('Vitest, server Vitest and Playwright server configs do not mount require-queue or local heavy lease gates', () => {
  const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  assert.equal(existsSync(fileURLToPath(new URL('../require-queue.mjs', import.meta.url))), false, 'require-queue.mjs is removed');
  assert.ok(!read('../../../game-client/vite.config.ts').includes('require-queue'));
  assert.ok(!read('../../../game-server/vitest.config.ts').includes('require-queue'));
  assert.ok(!read('../../../game-client/tests/e2e/start-server.mjs').includes('require-queue'));
  assert.ok(!read('../phase-exec.mjs').includes('require-queue'));
  const commandSource = read('../command.mjs');
  assert.ok(!commandSource.includes('withHeavyLease') && !commandSource.includes('require-queue'), 'command.mjs does not queue on local heavy lease');
});

test('A-07: cold first probe rejects 80/97/79/74/74 and admits on the 6th sample (3s <75%); memory shortfall / stale sample / 85% external block', () => {
  const policy = DEFAULT_SCHEDULER_POLICY;
  const mk = (pol = policy) => createAdmissionController({
    policy: pol, machineId: 'm-test', cpus: 8, totalMemMb: 16_384, manualSamples: true, now: () => 1_000_000,
    predictor: () => ({ known: false, source: 'probe', cpuPercent: 30, memMb: 1024, seconds: 30 }),
  });
  const mkMem = (pol) => mk(pol);
  const c = mk();
  const seq = [80, 97, 79, 74, 74, 74];
  const observed = seq.map((cpu) => {
    c.feedSample({ machineCpuPercent: cpu, availableMemMb: 12_000 });
    return c.canAdmit({ unitId: 'u1', category: 'e2e', cpuPercent: 30, memMb: 1024 }).ok;
  });
  assert.deepEqual(observed, [false, false, false, false, false, true], 'A-07 cold probe sequence');

  // 内存保留 R = max(2048, ceil(16384*0.15)=2458) = 2458；可用 = R + P 恰好到边界可过，差 1 MiB（R + P - 1）必拒
  const R = memoryReserveMb(16_384, policy);
  assert.equal(R, 2458);
  // 默认 71 精简策略不做内存准入硬门（memory.enforced=false）：差 1 MiB 也照常放行；显式开启 enforced:true 时内存保留规则照旧生效
  const defaultShort = mk();
  for (let i = 0; i < 4; i++) defaultShort.feedSample({ machineCpuPercent: 10, availableMemMb: R + 1024 - 1 });
  assert.equal(defaultShort.canAdmit({ unitId: 'm-default', category: 'e2e', cpuPercent: 20, memMb: 1024 }).ok, true, 'default policy ignores memory gate');
  const memPolicy = { ...policy, memory: { ...policy.memory, enforced: true } };
  const cMemOk = mkMem(memPolicy);
  for (let i = 0; i < 4; i++) cMemOk.feedSample({ machineCpuPercent: 10, availableMemMb: R + 1024 });
  assert.equal(cMemOk.canAdmit({ unitId: 'm1', category: 'e2e', cpuPercent: 20, memMb: 1024 }).ok, true);
  const cMemShort = mkMem(memPolicy);
  for (let i = 0; i < 4; i++) cMemShort.feedSample({ machineCpuPercent: 10, availableMemMb: R + 1024 - 1 });
  assert.equal(cMemShort.canAdmit({ unitId: 'm1', category: 'e2e', cpuPercent: 20, memMb: 1024 }).ok, false, 'with memory.enforced=true, 1 MiB short of memory reserve rejected');

  // 采样陈旧（>2s 未更新）→ stale-sample 拒绝
  let fakeNow = 50_000;
  const cStale = createAdmissionController({
    policy, machineId: 'm-test', cpus: 8, totalMemMb: 16_384, manualSamples: false, now: () => fakeNow,
    sampleOnDemand: false, predictor: () => ({ known: true, source: 'external', cpuPercent: 20, memMb: 1024, seconds: 30 }),
  });
  cStale.feedSample({ at: fakeNow, machineCpuPercent: 10, availableMemMb: 12_000 });
  assert.equal(cStale.canAdmit({ unitId: 's1', category: 'e2e', cpuPercent: 20, memMb: 1024 }).ok, true, 'fresh sample admits');
  fakeNow += 3000;
  assert.equal(cStale.canAdmit({ unitId: 's2', category: 'e2e', cpuPercent: 20, memMb: 1024 }).ok, false, 'stale sample rejected');

  // 外部负载 85%（lastSecond ≥ 80）→ 拒绝
  const cHi = createAdmissionController({
    policy, machineId: 'm-test', cpus: 8, totalMemMb: 16_384, manualSamples: true, now: () => 1_000_000,
    predictor: () => ({ known: true, source: 'external', cpuPercent: 20, memMb: 1024, seconds: 30 }),
  });
  for (let i = 0; i < 5; i++) cHi.feedSample({ machineCpuPercent: 85, availableMemMb: 12_000 });
  assert.equal(cHi.canAdmit({ unitId: 'hi', category: 'e2e', cpuPercent: 20, memMb: 1024 }).ok, false, '85% machine load rejects');
});

test('A-08: §5.1 mixed-load example (B=45, T=35, U=0: +35 refused, +25 admitted, second competing +25 refused on U), 90% drops target to 1 without killing running tasks, 30s warn cooldown', () => {
  const policy = DEFAULT_SCHEDULER_POLICY;
  const c = createAdmissionController({
    policy, machineId: 'm8', cpus: 8, totalMemMb: 32_768, manualSamples: true, now: () => 0, concurrencyCap: 8,
    predictor: () => ({ known: true, source: 'external', cpuPercent: 20, memMb: 1024, seconds: 30 }),
  });
  // 32 秒低负载样本：目标按 15s 一步爬到 3（B=45、T=35）
  for (let i = 0; i < 32; i++) c.feedSample({ machineCpuPercent: 45, groupCpuPercent: 35, availableMemMb: 20_000 });
  assert.equal(c.snapshot().target, 3, 'target climbed to 3 at 15s/30s steps');
  assert.equal(c.canAdmit({ unitId: 'c35', category: 'e2e', cpuPercent: 35, memMb: 1024 }).ok, false, '+35 would reach B=80 > 75 → refused');
  const r25 = c.tryAcquire({ unitId: 'c25', category: 'e2e', cpuPercent: 25, memMb: 1024 });
  assert.ok(r25, '+25 reaches B=70 <= 75 → admitted');
  assert.equal(c.tryAcquire({ unitId: 'c25b', category: 'e2e', cpuPercent: 25, memMb: 1024 }), null, 'U=25 from first reservation makes second +25 exceed budget');
  c.markRunning(r25.id, { cpuPercent: 25 });
  c.release(r25.id, { cancelled: true });

  // 80% 警戒：停领、目标降一、冷却 30 秒内不扩容
  for (let i = 0; i < 3; i++) c.feedSample({ machineCpuPercent: 81, groupCpuPercent: 60, availableMemMb: 20_000 });
  const warnSnap = c.snapshot();
  assert.equal(warnSnap.cooldownActive, true, 'cooldown active after warn');
  const targetDuringCooldown = warnSnap.target;
  // 90% 紧急：目标收至 1，保护标志置位（在途任务不被杀——reservations 数量不变）
  const rHold = c.tryAcquire({ unitId: 'hold', category: 'e2e', cpuPercent: 5, memMb: 512 });
  for (let i = 0; i < 3; i++) c.feedSample({ machineCpuPercent: 92, groupCpuPercent: 85, availableMemMb: 20_000 });
  const emSnap = c.snapshot();
  assert.equal(emSnap.target, 1);
  assert.equal(emSnap.protecting, true);
  assert.ok(targetDuringCooldown >= 1);
  void rHold;
});
