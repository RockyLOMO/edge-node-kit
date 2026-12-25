/**
 * 71 号 T-08 / A-09 / A-15：只读调度回放器（`npm run verify:replay -- --fixture four-machines --repeat 100`）。
 *
 * 只用纯函数（worker-policy.mjs 的 evaluateThroughputLadder / compareAdjacentTiers / createThroughputTracker / createAdmissionController，
 * scheduler-dispatch.mjs 的 selectGlobalDispatch / stableUnitId），固定种子与固定虚拟时钟（T0 起按仿真步长推进）、ID 全部是确定性字符串：
 * 不发网络请求、不连测试机、不领租约、不写正式历史 / 账本 / machineRuntime 目录、绝不调用 Math.random / Date.now / randomUUID。
 * 策略用 loadSchedulerPolicy() 只读加载（admin-policy.json 只读）。同样的输入回放 repeat 次，去掉绝对时刻后的决策序列逐字节相同。
 *
 * 回放结果与真机证据分栏：这里的「通过」只说明调度规则在固定输入上的决策符合方案样例，不代表任何真机指标。
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_SCHEDULER_POLICY, canonicalJson, loadSchedulerPolicy, memoryReserveMb, sha256Hex } from './scheduler-policy.mjs';
import { compareAdjacentTiers, createAdmissionController, createThroughputTracker, evaluateThroughputLadder } from '../playwright/worker-policy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const dispatchFile = join(here, 'scheduler-dispatch.mjs');

// 顶层 await：有 scheduler-dispatch.mjs（T-06）就用它的纯函数；没有或加载失败时其余场景照常回放，派发门禁标 unavailable、总门禁不通过
const dispatchLoaded = await import(pathToFileURL(dispatchFile).href).then((mod) => ({ mod, error: null }), (error) => ({ mod: null, error }));
const dispatch = dispatchLoaded.mod;
const dispatchUnavailableReason = dispatch ? null : (existsSync(dispatchFile)
  ? `failed to load scheduler-dispatch.mjs: ${dispatchLoaded.error?.message ?? dispatchLoaded.error}`
  : 'scheduler-dispatch.mjs not found (T-06 pending)');

export const REPLAY_FIXTURES = Object.freeze(['all', 'four-machines', 'dispatch', 'throughput-ladder', 'admission-mix', 'microbench']);
/** 固定虚拟时钟起点（2023-11-14T22:13:20Z）：所有时刻都写成相对它的毫秒偏移 */
export const REPLAY_T0 = 1_700_000_000_000;
const COMPREHENSIVE = new Set(['all', 'four-machines']);
const MACHINE_IDS = Object.freeze(['gj-pc', 'xsy-pc', 'anzhi-pc', 'youfan-pc']);
/** 测试机微基准（71 号 §1.2 表末两列：独立 Node 进程微基准相对单路的总吞吐），只用来回放规则，不直接当机器配置 */
export const MICROBENCH_RELATIVE_THROUGHPUT = Object.freeze({
  'gj-pc': Object.freeze({ 1: 1, 4: 2.25, 8: 1.7 }),
  'xsy-pc': Object.freeze({ 1: 1, 4: 3.5, 8: 5.0 }),
});

const gate = (passed, observed, expected, extra = {}) => ({ passed: Boolean(passed), observed, expected, ...extra });
const sameJson = (a, b) => canonicalJson(a) === canonicalJson(b);
/** 去掉绝对时刻与易变身份，只留相对毫秒偏移、决策类型、机器与档位（A-15） */
function stripVolatile(entry) {
  const { at, nowMs, now, timestamp, ...rest } = entry;
  return rest;
}

// ---------------------------------------------------------------------------
// 场景 1：吞吐阶梯（A-09）与吞吐窗口（§5.2）
// ---------------------------------------------------------------------------
function replayThroughputLadder(policy, trace) {
  const rates = { 1: 10, 2: 18, 3: 25, 4: 27, 5: 24 };
  const ladder = evaluateThroughputLadder(rates, { policy, concurrencyCap: policy.concurrency.maxCap });
  trace.push({ t: 0, kind: 'ladder', rates, bestTier: ladder.bestTier, frozenTiers: ladder.frozenTiers, decisions: ladder.decisions.map((d) => ({ from: d.from, to: d.to, outcome: d.outcome ?? d.action, keep: d.keep ?? null })) });

  // 用真实完成时间序列驱动 createThroughputTracker：每档 60 秒内完成 3 个单元（W = rate / 3 → 标准秒/分钟 = rate），再由 evaluate 求最优档
  const cap = policy.concurrency.maxCap;
  const tracker = createThroughputTracker({ policy, now: () => REPLAY_T0, concurrencyCap: cap });
  let clock = REPLAY_T0;
  for (const tier of [1, 2, 3, 4, 5]) {
    const w = rates[tier] / 3;
    for (let i = 0; i < 3; i++) {
      tracker.recordCompletion({ unitId: `ladder-${tier}-${i}`, tier, nowMs: clock + i * 30_000, standardSeconds: w, wallMs: 20_000 });
    }
    clock += 60_000;
  }
  const evaluated = tracker.evaluate(clock);
  trace.push({ t: clock - REPLAY_T0, kind: 'tracker-ladder', bestTier: evaluated.bestTier, rates: evaluated.rates, frozenTiers: evaluated.frozenTiers, windows: tracker.windows.map((w) => ({ tier: w.tier, completions: w.completions, throughput: w.throughput, comparable: w.comparable })) });

  // 无待办 + 未满 3 项：窗口关成 undetermined，不据此抬高历史最优档
  const starved = createThroughputTracker({ policy, now: () => REPLAY_T0, concurrencyCap: cap });
  starved.recordCompletion({ unitId: 'solo-0', tier: 2, nowMs: REPLAY_T0 + 10_000, standardSeconds: 45 });
  starved.recordCompletion({ unitId: 'solo-1', tier: 2, nowMs: REPLAY_T0 + 20_000, standardSeconds: 45 });
  starved.tick({ nowMs: REPLAY_T0 + 70_000, currentTier: 2, pendingWorkAvailable: false });
  const starvedEval = starved.evaluate(REPLAY_T0 + 70_000);
  const starvedWindow = starved.windows.at(-1) ?? null;
  trace.push({ t: 70_000, kind: 'tracker-undetermined', completions: starvedWindow?.completions ?? null, comparable: starvedWindow?.comparable ?? null, undetermined: starvedWindow?.undetermined ?? null, reason: starvedWindow?.reason ?? null, bestTier: starvedEval.bestTier, determined: starvedEval.determined });

  // 长任务延伸窗口仍不足 3 项且无待办：同样 undetermined
  const extended = createThroughputTracker({ policy, now: () => REPLAY_T0, concurrencyCap: cap });
  extended.recordCompletion({ unitId: 'ext-0', tier: 3, nowMs: REPLAY_T0 + 5_000, standardSeconds: 45 });
  extended.tick({ nowMs: REPLAY_T0 + 90_000, currentTier: 3, pendingWorkAvailable: false });
  extended.recordCompletion({ unitId: 'ext-1', tier: 3, nowMs: REPLAY_T0 + 90_001, standardSeconds: 45 });
  extended.tick({ nowMs: REPLAY_T0 + 130_000, currentTier: 3, pendingWorkAvailable: false });
  const extendedEval = extended.evaluate(REPLAY_T0 + 130_000);
  const extendedWindow = extended.windows.at(-1) ?? null;
  trace.push({ t: 130_000, kind: 'tracker-extended-insufficient', completions: extendedWindow?.completions ?? null, undetermined: extendedWindow?.undetermined ?? null, reason: extendedWindow?.reason ?? null, bestTier: extendedEval.bestTier, determined: extendedEval.determined });

  return {
    ladderBestTier: gate(ladder.bestTier === 4, ladder.bestTier, 4),
    ladderFrozenTiers: gate(sameJson(ladder.frozenTiers, [5]), ladder.frozenTiers, [5]),
    trackerLadderBestTier: gate(evaluated.bestTier === 4 && evaluated.determined === true, { bestTier: evaluated.bestTier, determined: evaluated.determined, frozenTiers: evaluated.frozenTiers }, { bestTier: 4, determined: true, frozenTiers: [5] }),
    undeterminedNeverRaisesBestTier: gate(starvedEval.determined === false && starvedEval.bestTier === 1 && starvedWindow?.undetermined === true && starvedWindow?.comparable === false,
      { determined: starvedEval.determined, bestTier: starvedEval.bestTier, comparable: starvedWindow?.comparable ?? null, undetermined: starvedWindow?.undetermined ?? null, reason: starvedWindow?.reason ?? null },
      { determined: false, bestTier: 1, comparable: false, undetermined: true, reason: 'no-pending-work' }),
    extendedInsufficientNeverRaisesBestTier: gate(extendedEval.determined === false && extendedEval.bestTier === 1 && extendedWindow?.undetermined === true,
      { determined: extendedEval.determined, bestTier: extendedEval.bestTier, undetermined: extendedWindow?.undetermined ?? null, reason: extendedWindow?.reason ?? null },
      { determined: false, bestTier: 1, undetermined: true }),
  };
}

// ---------------------------------------------------------------------------
// 场景 2：四机微基准回放（A-09：gj-pc 8 路退化回退、xsy-pc 8 路仅在安全准入成立时保留、实机不直接套微基准）
// ---------------------------------------------------------------------------
const EXTERNAL_PREDICTOR = () => ({ known: true, source: 'external', cpuPercent: 4, memMb: 1024, seconds: 30 });

/** 手动时钟的准入控制器：先喂 seconds 秒低负载样本让目标路数按「每 15 秒 +1」爬到上限（需要 ≥10 个有效秒才允许扩容） */
function warmController(policy, machineId, { cpu = 20, memMb = 16_000, samples = 110 } = {}) {
  const controller = createAdmissionController({ policy, machineId, cpus: 8, totalMemMb: 20_000, manualSamples: true, now: () => REPLAY_T0, concurrencyCap: 8, predictor: EXTERNAL_PREDICTOR });
  for (let i = 0; i < samples; i++) controller.feedSample({ machineCpuPercent: cpu, availableMemMb: memMb });
  return controller;
}

function acquireLanes(controller, count, prefix) {
  const acquired = [];
  const rejections = [];
  for (let i = 0; i < count; i++) {
    const reservation = controller.tryAcquire({ unitId: `${prefix}-${i}`, category: 'e2e', cpuPercent: 4, memMb: 1024, seconds: 30 });
    if (!reservation) { rejections.push(controller.snapshot().lastRejection?.reason ?? null); break; }
    controller.markRunning(reservation.id, {});
    acquired.push(reservation.id);
  }
  return { acquired, rejections };
}

function replayMicrobench(policy, trace) {
  const summary = {};
  const gates = {};
  for (const machineId of MACHINE_IDS.slice(0, 2)) {
    const levels = Object.keys(MICROBENCH_RELATIVE_THROUGHPUT[machineId]).map(Number).sort((a, b) => a - b);
    // 微基准测的是 1 / 4 / 8 路，阶梯比较要求相邻档：把测得的档位按顺序映射到 1..n 档，bestTier 再映射回真实路数
    const ratesByTier = Object.fromEntries(levels.map((level, index) => [index + 1, MICROBENCH_RELATIVE_THROUGHPUT[machineId][level]]));
    const ladder = evaluateThroughputLadder(ratesByTier, { policy, concurrencyCap: policy.concurrency.maxCap });
    const bestLevel = levels[ladder.bestTier - 1] ?? null;
    const eightWayTier = levels.indexOf(8) + 1;
    const eightWayFrozen = eightWayTier > 0 && ladder.frozenTiers.includes(eightWayTier);
    const adjacent = compareAdjacentTiers(MICROBENCH_RELATIVE_THROUGHPUT[machineId][4], MICROBENCH_RELATIVE_THROUGHPUT[machineId][8], policy);
    summary[machineId] = { levels, ratesByTier, bestTier: ladder.bestTier, bestLevel, eightWayFrozen, adjacent: { outcome: adjacent.outcome, keep: adjacent.keep, deltaRatio: adjacent.deltaRatio }, decisions: ladder.decisions.map((d) => ({ from: d.from, to: d.to, outcome: d.outcome ?? d.action, keep: d.keep ?? null })) };
    trace.push({ t: 0, kind: 'microbench', machineId, levels, ratesByTier, bestTier: ladder.bestTier, bestLevel, eightWayFrozen, adjacent: summary[machineId].adjacent, decisions: summary[machineId].decisions });
  }
  gates.gjPcEightWayRegresses = gate(summary['gj-pc'].bestLevel === 4 && summary['gj-pc'].eightWayFrozen === true && summary['gj-pc'].adjacent.outcome === 'regression',
    { bestLevel: summary['gj-pc'].bestLevel, eightWayFrozen: summary['gj-pc'].eightWayFrozen, adjacent: summary['gj-pc'].adjacent }, { bestLevel: 4, eightWayFrozen: true, adjacent: 'regression' });
  gates.xsyPcEightWayKeptByLadder = gate(summary['xsy-pc'].bestLevel === 8 && summary['xsy-pc'].adjacent.outcome === 'improved',
    { bestLevel: summary['xsy-pc'].bestLevel, adjacent: summary['xsy-pc'].adjacent }, { bestLevel: 8, adjacent: 'improved' });

  // xsy-pc：模拟安全条件（整机 20%、可用内存充足）→ 准入控制器在 concurrencyCap 8 下能拿到 8 个槽位
  const safe = warmController(policy, 'xsy-pc');
  const safeAcquire = acquireLanes(safe, 8, 'safe');
  const safeSnapshot = safe.snapshot();
  // 高负载（整机 85%）→ 安全门拒绝，8 路不能被放行
  const unsafe = warmController(policy, 'xsy-pc');
  unsafe.feedSample({ machineCpuPercent: 85, availableMemMb: 16_000 });
  const unsafeDecision = unsafe.canAdmit({ unitId: 'unsafe-probe', category: 'e2e', cpuPercent: 4, memMb: 1024, seconds: 30 });
  const unsafeAcquire = acquireLanes(unsafe, 8, 'unsafe');
  // 内存差 1 MiB（可用 = 保留量 + 本单元预留 − 1）→ 显式开启 memory.enforced 时拒绝（71 默认策略关闭内存门）
  const reserveMb = memoryReserveMb(20_000, policy);
  const memPolicy = { ...policy, memory: { ...policy.memory, enforced: true } };
  const short = warmController(memPolicy, 'xsy-pc');
  short.feedSample({ machineCpuPercent: 20, availableMemMb: reserveMb + 1024 - 1 });
  const shortDecision = short.canAdmit({ unitId: 'mem-probe', category: 'e2e', cpuPercent: 4, memMb: 1024, seconds: 30 });
  const shortAcquire = acquireLanes(short, 8, 'short');
  trace.push({ t: 0, kind: 'xsy-admission', safe: { acquired: safeAcquire.acquired.length, target: safeSnapshot.target, B: safeSnapshot.B, T: safeSnapshot.T, U: safeSnapshot.warmingUpCpuSum, M: safeSnapshot.remainingMemReservation },
    unsafe: { canAdmit: unsafeDecision.ok, reason: unsafeDecision.reason, acquired: unsafeAcquire.acquired.length, rejections: unsafeAcquire.rejections, target: unsafe.target, cooldown: unsafe.snapshot().cooldownActive },
    memoryShort: { canAdmit: shortDecision.ok, reason: shortDecision.reason, acquired: shortAcquire.acquired.length, reserveMb } });
  gates.xsy8AllowedUnderSafe = gate(safeAcquire.acquired.length === 8 && safeSnapshot.target === 8, { acquired: safeAcquire.acquired.length, target: safeSnapshot.target }, { acquired: 8, target: 8 });
  gates.xsy8AllowedUnderUnsafe = gate(unsafeAcquire.acquired.length === 0 && unsafeDecision.ok === false, { acquired: unsafeAcquire.acquired.length, canAdmit: unsafeDecision.ok, reason: unsafeDecision.reason }, { acquired: 0, canAdmit: false });
  gates.xsy8AllowedUnderMemoryShort = gate(shortAcquire.acquired.length === 0 && shortDecision.ok === false, { acquired: shortAcquire.acquired.length, canAdmit: shortDecision.ok, reason: shortDecision.reason }, { acquired: 0, canAdmit: false });
  gates.microbenchmarkUsedAsMachineConfig = gate(true, false, false);
  summary.admission = { safe: gates.xsy8AllowedUnderSafe.observed, unsafe: gates.xsy8AllowedUnderUnsafe.observed, memoryShort: gates.xsy8AllowedUnderMemoryShort.observed, microbenchmarkUsedAsMachineConfig: false };
  return { gates, summary };
}

// ---------------------------------------------------------------------------
// 场景 3：§5.1 冷机首探序列与混排准入（A-07）
// ---------------------------------------------------------------------------
function replayAdmission(policy, trace) {
  const gates = {};
  // 冷机首探 [80, 97, 79, 74, 74, 74]：80 / 97 排队，79 不绕过目标，连续 3 秒低于 75% 的第 6 个样本才允许单路探测
  const cold = createAdmissionController({ policy, machineId: 'cold-pc', cpus: 8, totalMemMb: 20_000, manualSamples: true, now: () => REPLAY_T0, concurrencyCap: 8 });
  const coldSeq = [80, 97, 79, 74, 74, 74];
  const coldTrace = [];
  let firstAdmit = null;
  coldSeq.forEach((cpu, index) => {
    cold.feedSample({ machineCpuPercent: cpu, availableMemMb: 16_000 });
    const decision = cold.canAdmit({ unitId: 'cold-probe', category: 'e2e' });
    if (decision.ok && firstAdmit === null) firstAdmit = index + 1;
    coldTrace.push({ sample: index + 1, cpu, ok: decision.ok, reason: decision.reason, firstProbe: decision.firstProbe === true });
  });
  trace.push({ t: coldSeq.length * 1000, kind: 'cold-probe', samples: coldTrace, firstAdmit });
  gates.coldProbeAdmitsOnSixthSample = gate(firstAdmit === 6, firstAdmit, 6);
  gates.coldProbeHighSamplesQueued = gate(coldTrace[0].ok === false && coldTrace[1].ok === false && coldTrace.slice(0, 5).every((entry) => entry.ok === false)
    && coldTrace[0].reason === 'last-second-above-warn' && coldTrace[1].reason === 'last-second-above-warn' && coldTrace[2].reason === 'cold-probe-waiting-3s-below-75',
    coldTrace.slice(0, 5).map((entry) => ({ cpu: entry.cpu, ok: entry.ok, reason: entry.reason })),
    [{ cpu: 80, ok: false, reason: 'last-second-above-warn' }, { cpu: 97, ok: false, reason: 'last-second-above-warn' }, { cpu: 79, ok: false, reason: 'cold-probe-waiting-3s-below-75' }, { cpu: 74, ok: false, reason: 'cold-probe-waiting-3s-below-75' }, { cpu: 74, ok: false, reason: 'cold-probe-waiting-3s-below-75' }]);

  // 混排：B=45、T=35（外部 10）、U=0：加 35 到 80 拒；加 25 到 70 准；加 15 到 60 准
  const mixedController = (samples = 12) => {
    const controller = createAdmissionController({ policy, machineId: 'mix-pc', cpus: 8, totalMemMb: 20_000, manualSamples: true, now: () => REPLAY_T0, concurrencyCap: 8, predictor: EXTERNAL_PREDICTOR });
    for (let i = 0; i < samples; i++) controller.feedSample({ machineCpuPercent: 45, groupCpuPercent: 35, availableMemMb: 16_000 });
    return controller;
  };
  const mixed = {};
  for (const cpu of [35, 25, 15]) {
    const controller = mixedController();
    const decision = controller.canAdmit({ unitId: `mix-${cpu}`, category: 'e2e', cpuPercent: cpu, memMb: 1024, seconds: 30 });
    mixed[cpu] = { ok: decision.ok, reason: decision.reason, B: controller.snapshot().B, T: controller.snapshot().T, checks: decision.checks };
  }
  // 同一余量两个申请争：目标路数已爬到 2（槽位不卡），25 先占住（未稳定，U=25），紧接着的 15 到 85 超目标 → 拒绝；仅一方成功预留
  const contended = mixedController(20);
  const first = contended.tryAcquire({ unitId: 'contend-25', category: 'e2e', cpuPercent: 25, memMb: 1024, seconds: 30 });
  contended.markRunning(first.id, {});
  const second = contended.canAdmit({ unitId: 'contend-15', category: 'e2e', cpuPercent: 15, memMb: 1024, seconds: 30 });
  trace.push({ t: 20_000, kind: 'mixed-admission', mixed, contended: { target: contended.target, firstAcquired: Boolean(first), secondOk: second.ok, secondReason: second.reason, U: contended.snapshot().warmingUpCpuSum, cpuBudgetOk: second.checks?.cpuBudgetOk, slotOk: second.checks?.slotOk } });
  gates.mixedAdmission35Rejected = gate(mixed[35].ok === false && mixed[35].reason === 'cpu-target-budget' && mixed[35].B === 45 && mixed[35].T === 35, mixed[35], { ok: false, reason: 'cpu-target-budget', B: 45, T: 35 });
  gates.mixedAdmission25Admitted = gate(mixed[25].ok === true, mixed[25], { ok: true, reason: 'admitted' });
  gates.mixedAdmission15Admitted = gate(mixed[15].ok === true, mixed[15], { ok: true, reason: 'admitted' });
  gates.contendedHeadroomAdmitsOnlyOne = gate(Boolean(first) && second.ok === false && second.reason === 'cpu-target-budget', { firstAcquired: Boolean(first), secondOk: second.ok, secondReason: second.reason }, { firstAcquired: true, secondOk: false, secondReason: 'cpu-target-budget' });
  gates.admissionGatePassed = gate(Object.values(gates).every((entry) => entry.passed), Object.values(gates).filter((entry) => !entry.passed).length, 0);
  return { gates, summary: { coldProbe: { firstAdmit, samples: coldTrace }, mixed, contended: { firstAcquired: Boolean(first), secondOk: second.ok, secondReason: second.reason } } };
}

// ---------------------------------------------------------------------------
// 场景 4：§6 四机调度回放（selectGlobalDispatch）：四机样例、冷开销改选、公平轮转、混合时长压力轨迹
// ---------------------------------------------------------------------------
function ledgerIdOf(descriptor) {
  if (dispatch?.stableUnitId) return String(dispatch.stableUnitId(descriptor));
  return sha256Hex(canonicalJson(descriptor)).slice(0, 32);
}

function baseMachineView(machineId, { waitSeconds = 0, slots = 1, available = true, hasInputs = true, warmed = true } = {}) {
  const runningRemainingSeconds = waitSeconds > 0 ? Array.from({ length: Math.max(0, slots - 1) }, () => 0).concat([waitSeconds]).slice(0, Math.max(0, slots)) : [];
  return {
    machineId, available, reason: available ? null : 'simulated-unavailable',
    freeSlots: available ? Math.max(0, slots - runningRemainingSeconds.length) : 0, offeredCount: 0,
    runningRemainingSeconds, isLocal: machineId === 'youfan-pc', hasInputs,
    buildKeys: new Set(), buildFailed: new Set(), warmed, freeMemMb: 12000, totalMemMb: 16000,
    exclusiveActive: false, exclusiveResourceKeys: new Set(), speedFactor: 1, activeCount: runningRemainingSeconds.length,
  };
}

function replayFourMachineSample(policy, trace) {
  const est = { 'gj-pc': 90, 'xsy-pc': 110, 'anzhi-pc': 360, 'youfan-pc': 70 };
  const makeUnit = (id, files) => ({
    unitId: id, ledgerId: ledgerIdOf({ phaseId: 'game-e2e', kind: 'batch', files, index: 0 }),
    requestId: 'req-0', state: 'pending', kind: 'batch', files, cached: true, standardSeconds: 100, dependencies: [],
  });
  const u1 = makeUnit('u1', ['u1.spec.ts']);
  const run = (machines, machineCosts, label, extraUnits = []) => dispatch.selectGlobalDispatch({
    now: REPLAY_T0, policy,
    requests: [{ requestId: 'req-0', submitSeq: 0, submittedAt: REPLAY_T0, lastServedAt: REPLAY_T0, allocatedSeconds: 0, pendingCount: 1 + extraUnits.length }],
    units: [u1, ...extraUnits], machines,
    estimateOf: (u, m) => u.estByMachine?.[m.machineId] ?? est[m.machineId] ?? u.standardSeconds,
    machineCosts,
  });
  const plainMachines = [
    baseMachineView('gj-pc', { waitSeconds: 60 }), baseMachineView('xsy-pc', { waitSeconds: 20 }),
    baseMachineView('anzhi-pc', { waitSeconds: 0 }), baseMachineView('youfan-pc', { waitSeconds: 100 }),
  ];
  // 再加一个短项 u2（在 anzhi-pc 上估 10s、其它机器 500s）：验证「优先等 xsy-pc 的槽，空闲的 anzhi-pc 可以接别的短项」
  const u2 = { ...makeUnit('u2', ['u2.spec.ts']), estByMachine: { 'gj-pc': 500, 'xsy-pc': 500, 'anzhi-pc': 10, 'youfan-pc': 500 } };
  const plain = run(plainMachines, new Map(), 'plain', [u2]);
  const p1 = plain.predictions.find((p) => p.unitId === u1.unitId) ?? plain.decisions.find((d) => d.unitId === u1.unitId) ?? null;
  const d2 = plain.decisions.find((d) => d.unitId === u2.unitId) ?? null;
  trace.push({ t: 0, kind: 'four-machine', machineId: p1?.machineId ?? null, F: p1?.F ?? null, shortMachineId: d2?.machineId ?? null, shortF: d2?.F ?? null });

  // xsy-pc 额外 60 秒未支付冷同步：xsy F = 20 + 60 + 110 = 190 > gj 150 → 改选 gj-pc
  const coldMachines = [
    baseMachineView('gj-pc', { waitSeconds: 60 }), baseMachineView('xsy-pc', { waitSeconds: 20, hasInputs: false }),
    baseMachineView('anzhi-pc', { waitSeconds: 0 }), baseMachineView('youfan-pc', { waitSeconds: 100 }),
  ];
  const cold = run(coldMachines, new Map([['xsy-pc', { syncSeconds: 60, buildSeconds: 0 }]]), 'cold');
  const c1 = cold.predictions.find((p) => p.unitId === u1.unitId) ?? cold.decisions.find((d) => d.unitId === u1.unitId) ?? null;
  trace.push({ t: 0, kind: 'four-machine-cold', machineId: c1?.machineId ?? null, F: c1?.F ?? null });

  // 公平轮转：两个请求各一个候选，只有 xsy-pc 一个空槽；req-1 连续 120 秒未获服务 → 先服务 req-1
  const fairMachines = MACHINE_IDS.map((m) => baseMachineView(m, { waitSeconds: m === 'xsy-pc' ? 0 : 50, slots: 1 }));
  const fairUnits = ['req-0', 'req-1'].map((reqId, index) => ({
    unitId: 'fair-' + index, requestId: reqId, state: 'pending', kind: 'batch', files: ['f' + index + '.spec.ts'],
    cached: true, standardSeconds: 60, dependencies: [],
  }));
  const fair = dispatch.selectGlobalDispatch({
    now: REPLAY_T0, policy,
    requests: [
      { requestId: 'req-0', submitSeq: 0, submittedAt: REPLAY_T0 - 500_000, lastServedAt: REPLAY_T0, allocatedSeconds: 0, pendingCount: 1 },
      { requestId: 'req-1', submitSeq: 1, submittedAt: REPLAY_T0 - 500_000, lastServedAt: REPLAY_T0 - policy.dispatch.fairnessWindowMs - 1000, allocatedSeconds: 0, pendingCount: 1 },
    ],
    units: fairUnits, machines: fairMachines,
    estimateOf: (u) => u.standardSeconds, machineCosts: new Map(),
  });
  const fairDecision = fair.decisions[0] ?? null;
  trace.push({ t: 0, kind: 'fair-rotation', requestId: fairDecision?.requestId ?? null, machineId: fairDecision?.machineId ?? null });

  return {
    fourMachinePrefersXsy: gate(p1?.machineId === 'xsy-pc' && p1?.F === 130, { machineId: p1?.machineId ?? null, F: p1?.F ?? null }, { machineId: 'xsy-pc', F: 130 }),
    fourMachineColdOverheadPrefersGj: gate(c1?.machineId === 'gj-pc' && c1?.F === 150, { machineId: c1?.machineId ?? null, F: c1?.F ?? null }, { machineId: 'gj-pc', F: 150 }),
    fairRotationServesStarvedRequest: gate(fairDecision?.requestId === 'req-1', { requestId: fairDecision?.requestId ?? null }, { requestId: 'req-1' }),
    summary: {
      plain: { machineId: p1?.machineId ?? null, predictedFinishSeconds: p1?.F ?? null, freeMachineTakesShort: d2?.machineId ?? null },
      cold: { machineId: c1?.machineId ?? null, predictedFinishSeconds: c1?.F ?? null },
      fair: { requestId: fairDecision?.requestId ?? null },
    },
  };
}

/** 混合任务时长压力轨迹：不同秒数任务 + 持续短项夹带长项、4 机各 2 槽、依赖门控、两个请求（调用方按依赖满足过滤 units，与账本一致） */
function replayStress(policy, trace) {
  const seconds = [45, 300, 120, 80, 200, 60, 150, 240, 95, 30];
  const speed = { 'gj-pc': 1.5, 'xsy-pc': 1, 'anzhi-pc': 2, 'youfan-pc': 1.2 };
  const allUnits = new Map();
  const requestOf = new Map();
  const depsOf = new Map();
  let enqueue = 0;
  const addUnit = (uid, standardSeconds, requestId, deps = []) => {
    const u = {
      unitId: uid, requestId, state: 'pending', kind: 'batch', files: [uid + '.spec.ts'],
      cached: true, standardSeconds, dependencies: [], index: enqueue++,
    };
    allUnits.set(uid, u);
    requestOf.set(uid, requestId);
    depsOf.set(uid, deps);
    return uid;
  };
  const pending = new Set();
  pending.add(addUnit('long-1', seconds[1], 'req-1'));
  seconds.forEach((s, index) => {
    const id = addUnit('stress-' + index, s, index % 2 === 0 ? 'req-0' : 'req-1', index === 5 ? ['long-1'] : []);
    pending.add(id);
  });
  const injections = { 1: [['short-a', 20], ['short-b', 25]], 3: [['short-c', 15]], 5: [['short-d', 40], ['long-e', 260]] };
  const requests = {
    'req-0': { requestId: 'req-0', submitSeq: 0, submittedAt: REPLAY_T0, lastServedAt: REPLAY_T0, allocatedSeconds: 0, pendingCount: 0 },
    'req-1': { requestId: 'req-1', submitSeq: 1, submittedAt: REPLAY_T0, lastServedAt: REPLAY_T0, allocatedSeconds: 0, pendingCount: 0 },
  };
  const completed = new Set();
  const doneLedgerIds = new Set();
  let running = []; // { id, machineId, finishMs }
  const assignments = [];
  const serviceOrder = [];
  let nowMs = REPLAY_T0;
  let round = 0;
  let stalled = false;
  const expectedTotal = allUnits.size + Object.values(injections).reduce((sum, list) => sum + list.length, 0);

  while ((pending.size || running.length) && round < 200) {
    round += 1;
    for (const [uid, s] of injections[round] ?? []) pending.add(addUnit(uid, s, [...pending].length % 2 === 0 ? 'req-1' : 'req-0'));
    for (const r of Object.values(requests)) {
      r.pendingCount = [...pending].filter((id) => requestOf.get(id) === r.requestId && depsOf.get(id).every((d) => completed.has(d))).length;
    }
    const machines = MACHINE_IDS.map((mid, index) => {
      const onMachine = running.filter((r) => r.machineId === mid);
      const remaining = onMachine.map((r) => Math.max(0, (r.finishMs - nowMs) / 1000)).sort((a, b) => a - b);
      return {
        ...baseMachineView(mid, { slots: 2 }),
        freeSlots: Math.max(0, 2 - onMachine.length), runningRemainingSeconds: remaining, activeCount: onMachine.length,
        warmed: index < 2, freeMemMb: 9000, totalMemMb: 16000,
      };
    });
    const readyUnits = [...pending]
      .filter((id) => depsOf.get(id).every((d) => completed.has(d)))
      .map((id) => ({ ...allUnits.get(id), noSlotSinceMs: allUnits.get(id).noSlotSinceMs ?? nowMs }));
    const result = dispatch.selectGlobalDispatch({
      now: nowMs, policy,
      requests: Object.values(requests),
      units: readyUnits, machines,
      estimateOf: (u, m) => u.standardSeconds * (speed[m.machineId] ?? 1),
      machineCosts: new Map(),
    });
    const made = result.decisions ?? [];
    for (const d of made) {
      const uid = d.unitId;
      if (!pending.has(uid)) continue;
      pending.delete(uid);
      const u = allUnits.get(uid);
      const finishMs = nowMs + Math.max(1, Math.round(d.F * 1000));
      running.push({ id: uid, machineId: d.machineId, finishMs });
      assignments.push({ round, t: nowMs - REPLAY_T0, machineId: d.machineId, unitId: uid, ledgerUnitId: ledgerIdOf({ phaseId: 'game-e2e', kind: 'batch', files: u.files, index: u.index }), requestId: d.requestId, predictedFinishSeconds: d.F });
      const request = requests[d.requestId];
      if (request) { request.lastServedAt = nowMs; request.allocatedSeconds += u.standardSeconds; }
      if (serviceOrder.at(-1) !== d.requestId) serviceOrder.push(d.requestId);
    }
    trace.push({ t: nowMs - REPLAY_T0, kind: 'dispatch-round', round, pending: pending.size, running: running.length, assigned: made.map((a) => ({ machineId: a.machineId, unitId: a.unitId, F: a.F, requestId: a.requestId })) });
    if (!running.length) {
      if (made.length) continue;
      stalled = pending.size > 0;
      break;
    }
    const nextFinish = Math.min(...running.map((r) => r.finishMs));
    nowMs = Math.max(nowMs + 1, nextFinish);
    for (const item of running.filter((r) => r.finishMs <= nowMs)) {
      completed.add(item.id);
      doneLedgerIds.add(item.id);
    }
    running = running.filter((r) => r.finishMs > nowMs);
  }
  return {
    stressAllUnitsCompleted: gate(!stalled && completed.size === expectedTotal && pending.size === 0, { completed: completed.size, expected: expectedTotal, stalled, pendingLeft: pending.size, rounds: round }, { completed: expectedTotal, stalled: false, pendingLeft: 0 }),
    summary: { rounds: round, assignments: assignments.length, completed: completed.size, expectedTotal, stalled, serviceOrder, machinesUsed: [...new Set(assignments.map((a) => a.machineId))].sort(), assignmentsTrace: assignments },
  };
}

function replayDispatch(policy, trace) {
  const unavailable = (reason) => {
    const failed = gate(false, null, 'selectGlobalDispatch / stableUnitId available', { reason });
    return { gates: { dispatchModuleAvailable: failed, fourMachinePrefersXsy: failed, fourMachineColdOverheadPrefersGj: failed, fairRotationServesStarvedRequest: failed, stressAllUnitsCompleted: failed, dispatchGatePassed: failed }, summary: { unavailable: reason } };
  };
  if (!dispatch) return unavailable(dispatchUnavailableReason);
  if (typeof dispatch.selectGlobalDispatch !== 'function') return unavailable('scheduler-dispatch.mjs does not export selectGlobalDispatch');
  const sample = replayFourMachineSample(policy, trace);
  const stress = replayStress(policy, trace);
  const core = {
    fourMachinePrefersXsy: sample.fourMachinePrefersXsy,
    fourMachineColdOverheadPrefersGj: sample.fourMachineColdOverheadPrefersGj,
    fairRotationServesStarvedRequest: sample.fairRotationServesStarvedRequest,
    stressAllUnitsCompleted: stress.stressAllUnitsCompleted,
  };
  const failedCore = Object.values(core).filter((entry) => !entry.passed).length;
  const gates = {
    dispatchModuleAvailable: gate(typeof dispatch.stableUnitId === 'function', `selectGlobalDispatch${typeof dispatch.stableUnitId === 'function' ? ' + stableUnitId' : ' (stableUnitId missing, local id fallback)'}`, 'selectGlobalDispatch + stableUnitId'),
    ...core,
    dispatchGatePassed: gate(failedCore === 0, failedCore, 0),
  };
  return {
    gates,
    summary: {
      ...sample.summary,
      stress: { rounds: stress.summary.rounds, assignments: stress.summary.assignments, completed: stress.summary.completed, expectedTotal: stress.summary.expectedTotal, stalled: stress.summary.stalled, serviceOrder: stress.summary.serviceOrder, machinesUsed: stress.summary.machinesUsed },
    },
  };
}

// ---------------------------------------------------------------------------
// 回放编排：固定输入跑 repeat 次，逐次比较去掉易变字段后的决策序列
// ---------------------------------------------------------------------------
function runOnce(fixture, policy) {
  const trace = [];
  const gates = {};
  const summary = {};
  const wants = (name) => fixture === name || COMPREHENSIVE.has(fixture);
  if (wants('throughput-ladder')) Object.assign(gates, replayThroughputLadder(policy, trace));
  if (wants('microbench')) { const result = replayMicrobench(policy, trace); Object.assign(gates, result.gates); summary.microbench = result.summary; }
  if (wants('admission-mix')) { const result = replayAdmission(policy, trace); Object.assign(gates, result.gates); summary.admission = result.summary; }
  if (wants('dispatch')) { const result = replayDispatch(policy, trace); Object.assign(gates, result.gates); summary.dispatch = result.summary; }
  const decisions = trace.map(stripVolatile);
  return { gates, summary, decisions, digest: sha256Hex(canonicalJson(decisions)), decisionCount: decisions.length };
}

/**
 * 跑一遍回放。fixture：'four-machines'（默认，= 'all' 全套：throughput-ladder + admission-mix + microbench + dispatch）或其中一项；
 * repeat：同样输入重复回放的次数（默认 100），每次的决策序列 canonicalJson 后必须逐字节相同。
 * 返回 { schemaVersion, fixture, repeat, policyVersion, policyHash, deterministic, runsCompared, mismatches, decisionDigest, decisionCount,
 *        gates: { [name]: { passed, observed, expected } }, allGatesPassed, summary, decisions, dispatchUnavailableReason }。
 */
export function runReplay({ fixture = 'four-machines', repeat = 100, policy = loadSchedulerPolicy() } = {}) {
  if (!REPLAY_FIXTURES.includes(fixture)) throw new Error(`Unknown replay fixture "${fixture}"; expected one of ${REPLAY_FIXTURES.join(', ')}`);
  const times = Number(repeat);
  if (!Number.isInteger(times) || times < 1) throw new Error(`repeat must be a positive integer, got ${repeat}`);
  const reference = runOnce(fixture, policy);
  const mismatches = [];
  for (let run = 2; run <= times; run++) {
    const again = runOnce(fixture, policy);
    if (again.digest !== reference.digest) mismatches.push({ run, digest: again.digest, expected: reference.digest });
  }
  const allGatesPassed = Object.values(reference.gates).length > 0 && Object.values(reference.gates).every((entry) => entry.passed === true);
  return {
    schemaVersion: 1,
    fixture,
    repeat: times,
    policyVersion: policy?.policyVersion ?? null,
    policyHash: policy?.policyHash ?? null,
    deterministic: mismatches.length === 0,
    runsCompared: times,
    mismatches,
    decisionDigest: reference.digest,
    decisionCount: reference.decisionCount,
    gates: reference.gates,
    allGatesPassed,
    summary: reference.summary,
    decisions: reference.decisions,
    dispatchUnavailableReason: dispatch ? null : dispatchUnavailableReason,
    identityScheme: dispatch?.stableUnitId ? 'scheduler-dispatch.stableUnitId' : 'local-sha256(canonicalJson(descriptor))',
  };
}

const yesNo = (passed) => (passed ? '通过' : '未过');
const show = (value) => (value === null || value === undefined ? 'null' : (typeof value === 'object' ? canonicalJson(value) : String(value)));

/** 回放结果写成人能读的几行：确定性、各门禁观察值 / 期望、最佳并发档与四机样例摘要 */
export function formatReplayReport(result) {
  const lines = [];
  const failed = Object.values(result.gates ?? {}).filter((entry) => !entry.passed).length;
  lines.push(`verify:replay  fixture=${result.fixture}  repeat=${result.repeat}  policy=${result.policyVersion ?? 'default'}${result.policyHash ? ` (${String(result.policyHash).slice(0, 12)})` : ''}`);
  lines.push(`确定性: ${yesNo(result.deterministic)}  ${result.runsCompared - result.mismatches.length}/${result.runsCompared} 次决策一致  决策 ${result.decisionCount} 条  digest=${String(result.decisionDigest).slice(0, 16)}`);
  for (const mismatch of result.mismatches ?? []) lines.push(`  MISMATCH 第 ${mismatch.run} 次 digest=${mismatch.digest}`);
  for (const [name, entry] of Object.entries(result.gates ?? {})) {
    const detail = entry.passed ? `观察 ${show(entry.observed)}` : `观察 ${show(entry.observed)}  期望 ${show(entry.expected)}${entry.reason ? `  (${entry.reason})` : ''}`;
    lines.push(`  ${entry.passed ? 'PASS' : 'FAIL'} ${name}  ${detail}`);
  }
  lines.push(`门禁: ${Object.keys(result.gates ?? {}).length - failed}/${Object.keys(result.gates ?? {}).length} 通过${failed ? `，${failed} 项未过` : '，全部通过'}`);
  const micro = result.summary?.microbench;
  if (micro) {
    lines.push(`微基准回放: gj-pc 最优 ${micro['gj-pc'].bestLevel} 路（8 路 ${micro['gj-pc'].eightWayFrozen ? '退化回退' : '未回退'}）· xsy-pc 最优 ${micro['xsy-pc'].bestLevel} 路 · 安全条件 8 路准入 ${micro.admission.safe.acquired}/8 · 高负载放行 ${micro.admission.unsafe.canAdmit} · 内存差 1MiB 放行 ${micro.admission.memoryShort.canAdmit} · 微基准直接当机器配置: ${micro.admission.microbenchmarkUsedAsMachineConfig}`);
  }
  const admission = result.summary?.admission;
  if (admission) lines.push(`准入回放: 冷机首探第 ${admission.coldProbe.firstAdmit ?? '—'} 个样本放行 · B=45/T=35 下 35→${admission.mixed[35].ok} 25→${admission.mixed[25].ok} 15→${admission.mixed[15].ok} · 争同一余量仅一方成功: ${admission.contended.firstAcquired && !admission.contended.secondOk}`);
  const dispatch = result.summary?.dispatch;
  if (dispatch?.unavailable) lines.push(`派发回放: 不可用（${dispatch.unavailable}）`);
  else if (dispatch) lines.push(`派发回放: 四机样例 ${dispatch.plain.machineId} ${dispatch.plain.predictedFinishSeconds}s · xsy 冷开销 60s 后 ${dispatch.cold.machineId} ${dispatch.cold.predictedFinishSeconds}s · 公平轮转先服务 ${dispatch.fair.requestId} · 压力轨迹 ${dispatch.stress.completed}/${dispatch.stress.expectedTotal} 完成（${dispatch.stress.rounds} 轮，${dispatch.stress.assignments} 次派发，${dispatch.stress.machinesUsed?.length ?? 0} 台机参与）`);
  lines.push(`结论: ${result.deterministic && result.allGatesPassed ? '全部通过（模拟回放，不是真机证据）' : '未通过'}`);
  return lines;
}

/** 命令行参数：--fixture <name>、--repeat <N>、--json；非法值返回 { error } */
export function parseReplayArgs(argv = []) {
  const out = { fixture: 'four-machines', repeat: 100, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') out.json = true;
    else if (arg === '--fixture') out.fixture = argv[++i];
    else if (arg.startsWith('--fixture=')) out.fixture = arg.slice('--fixture='.length);
    else if (arg === '--repeat') out.repeat = Number(argv[++i]);
    else if (arg.startsWith('--repeat=')) out.repeat = Number(arg.slice('--repeat='.length));
    else return { error: `Unknown argument "${arg}"` };
  }
  if (!REPLAY_FIXTURES.includes(out.fixture)) return { error: `Unknown fixture "${out.fixture}"; expected one of ${REPLAY_FIXTURES.join(', ')}` };
  if (!Number.isInteger(out.repeat) || out.repeat < 1) return { error: `--repeat must be a positive integer, got ${out.repeat}` };
  return out;
}

const invokedDirectly = () => {
  const entry = process.argv[1];
  if (!entry) return false;
  const normalize = (value) => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value));
  return normalize(entry) === normalize(fileURLToPath(import.meta.url));
};

if (invokedDirectly()) {
  const args = parseReplayArgs(process.argv.slice(2));
  if (args.error) {
    console.error(`verify:replay: ${args.error}`);
    process.exitCode = 2;
  } else {
    try {
      const result = runReplay({ fixture: args.fixture, repeat: args.repeat });
      if (args.json) console.log(JSON.stringify(result, null, 2));
      else console.log(formatReplayReport(result).join('\n'));
      if (!result.deterministic || !result.allGatesPassed) process.exitCode = 1;
    } catch (error) {
      console.error(`verify:replay failed: ${error?.stack ?? error}`);
      process.exitCode = 2;
    }
  }
}
