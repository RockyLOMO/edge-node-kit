/**
 * 工作单元定义、分批与机器内执行池（71 号 T-05：在线目标路数、统一准入、真实区间重叠、单独复测）。
 *
 *   - batch：一批普通 spec（一次 Playwright 调用），键 `${phaseId}#batch${index}`；
 *   - shard：动态视觉的一个分片（shards.mjs 的工作单元），键 `${phaseId}#${specKeyOf(file)}#${shardIndex}`；
 *   - 普通文件分批目标 180 秒（正常 120–300 秒，末批可更短；单个长文件或 serialJourney 文件不强切）；
 *   - 并发由在线目标（admission 控制器或 concurrency 函数）决定，首路/追加/补位/重试统一经 admission 准入；
 *   - 失败时按「运行区间是否与其他单元真实重叠」判断（含先启动后遇竞争的单元）：
 *     重叠失败者待池排空后单独重跑一次（passed-alone / failed-alone），串行失败零追加。
 */

/** 目标批大小（秒）：71 §6.1 定为 180（旧版 300 导致长尾挪不动） */
export const TARGET_UNIT_SECONDS = 180;
export const MIN_UNIT_SECONDS = 120;
export const MAX_UNIT_SECONDS = 300;
/** 不再用固定 16 批把批撑大；限制的是就绪缓冲与预领数而非全程批数。保留导出仅为兼容旧 import。 */
export const MAX_BATCHES_PER_MACHINE = Number.MAX_SAFE_INTEGER;
export const FALLBACK_FILE_SECONDS = 45;

export const specKeyOf = (file) => String(file ?? '').replace(/^game-client\/tests\/e2e\//, '').replace(/\.spec\.ts$/, '');

export const batchUnitKey = (phaseId, index) => `${phaseId}#batch${index}`;
export const shardUnitKey = (phaseId, file, shardIndex) => `${phaseId}#${specKeyOf(file)}#${shardIndex}`;

export function unitKeyOf(unit) {
  return unit.shard ? shardUnitKey(unit.phase, unit.shard.file, unit.shard.shardIndex) : batchUnitKey(unit.phase, unit.index);
}

/** 两个闭/开时间区间 [a0, a1) 与 [b0, b1) 是否有正长度重叠 */
function intervalsOverlap(a0, a1, b0, b1) {
  return a0 < b1 && b0 < a1;
}

/**
 * 按预计耗时把文件分成批（纯函数、确定性）：
 * - 粒度为文件，绝不把一个文件切成两半；单文件 ≥ maxSeconds 或 serialFiles 中的旅程文件独立成批；
 * - 目标 targetSeconds（180），正常范围 120–300s；LPT 长批优先分配，平手按输入顺序。
 */
export function planBatches(files, {
  costOf = () => null,
  fallbackSeconds = FALLBACK_FILE_SECONDS,
  targetSeconds = TARGET_UNIT_SECONDS,
  minSeconds = MIN_UNIT_SECONDS,
  maxSeconds = MAX_UNIT_SECONDS,
  maxBatches = Number.MAX_SAFE_INTEGER,
  serialFiles = [],
} = {}) {
  const list = (Array.isArray(files) ? files : []).filter(Boolean);
  if (!list.length) return [];
  if (list.length === 1) return [[list[0]]];
  const serialSet = new Set(Array.isArray(serialFiles) ? serialFiles : []);
  const weightOf = (file) => {
    const raw = costOf(file);
    return Number.isFinite(raw) && raw > 0 ? raw : fallbackSeconds;
  };
  const fixed = [];
  const rest = [];
  list.forEach((file, position) => {
    const seconds = Math.max(0.001, weightOf(file));
    if (serialSet.has(file) || seconds >= maxSeconds || seconds >= minSeconds && seconds >= targetSeconds * 1.67) {
      fixed.push({ files: [file], seconds, position });
    } else {
      rest.push({ file, seconds, position });
    }
  });

  const target = Math.max(1, Number(targetSeconds) || TARGET_UNIT_SECONDS);
  const remainingTotal = rest.reduce((sum, item) => sum + item.seconds, 0);
  const desiredCount = Math.max(1, Math.ceil(remainingTotal / target));
  const cap = Math.max(1, Math.floor(Number(maxBatches) || list.length));
  const count = Math.max(1, Math.min(cap - fixed.length, rest.length, desiredCount));
  const bins = Array.from({ length: Math.max(0, count) }, () => ({ files: [], seconds: 0 }));

  for (const item of [...rest].sort((a, b) => b.seconds - a.seconds || a.position - b.position)) {
    if (!bins.length) { fixed.push({ files: [item.file], seconds: item.seconds, position: item.position }); continue; }
    // 优先选加入后不超过 maxSeconds 的最轻批；都超则选当前最轻批
    const under = bins.filter((b) => b.seconds + item.seconds <= maxSeconds || b.files.length === 0);
    const candidates = under.length ? under : bins;
    let best = candidates[0];
    for (const b of candidates) {
      if (b.seconds < best.seconds - 1e-9 || (Math.abs(b.seconds - best.seconds) <= 1e-9 && bins.indexOf(b) < bins.indexOf(best))) best = b;
    }
    best.files.push(item.file);
    best.seconds += item.seconds;
  }

  const order = new Map(list.map((file, index) => [file, index]));
  const all = [...fixed, ...bins.map((b) => ({ files: b.files, seconds: b.seconds, position: -1 }))].filter((b) => b.files.length);
  return all
    .sort((a, b) => b.seconds - a.seconds || a.position - b.position)
    .map((batch) => [...batch.files].sort((x, y) => order.get(x) - order.get(y)));
}

export function planRunBatches(runs, { costOf = () => null, fallbackSeconds = FALLBACK_FILE_SECONDS, targetSeconds = TARGET_UNIT_SECONDS } = {}) {
  return (Array.isArray(runs) ? runs : []).map((run) => {
    if (!run || run.dependency || !Array.isArray(run.files)) return run;
    const shardFiles = new Set((Array.isArray(run.shards) ? run.shards : []).map((shard) => shard.file));
    const ordinary = run.files.filter((file) => !shardFiles.has(file));
    if (ordinary.length < 2) return run;
    const batches = planBatches(ordinary, { costOf, fallbackSeconds, targetSeconds });
    return batches.length > 1 ? { ...run, batches } : run;
  });
}

/** 运行清单里的全部工作单元：普通文件按 batches（或 planBatches / 单批）+ 全部分片；不重复、不漏普通文件 */
export function unitsOfRun(run, { planOrdinaryBatches = true } = {}) {
  if (!run || run.dependency) return [];
  const out = [];
  const shardList = Array.isArray(run.shards) ? run.shards : [];
  const shardFiles = new Set(shardList.map((s) => s.file));
  const ordinary = Array.isArray(run.ordinaryFiles) ? run.ordinaryFiles : (Array.isArray(run.files) ? run.files.filter((f) => !shardFiles.has(f)) : []);
  if (Array.isArray(run.batches) && run.batches.length) {
    run.batches.forEach((files, index) => { if (files?.length) out.push({ key: batchUnitKey(run.id, index), kind: 'batch', phase: run.id, index, files: [...files] }); });
  } else if (ordinary.length) {
    if (planOrdinaryBatches && ordinary.length > 1) {
      const batches = planBatches(ordinary);
      batches.forEach((files, index) => out.push({ key: batchUnitKey(run.id, index), kind: 'batch', phase: run.id, index, files: [...files] }));
    } else {
      out.push({ key: batchUnitKey(run.id, 0), kind: 'batch', phase: run.id, index: 0, files: [...ordinary] });
    }
  }
  for (const shard of shardList) {
    out.push({ key: shardUnitKey(run.id, shard.file, shard.shardIndex), kind: 'shard', phase: run.id, shard: { file: shard.file, shardIndex: shard.shardIndex, ...shard } });
  }
  return out;
}

/**
 * 机器内工作单元并发池（单循环调度器，状态清晰、无多 worker 竞态）。
 *
 * 返回值保持 { results: Map<key, { outcome, unit } | { skipped }>, serialOnly }，并附：
 *   concurrencyIssues:  passed-alone 单元列表（并发相关，必须修且停用该类扩容）；
 *   attemptRecords:     每次尝试的区间与重叠记录（首轮证据保留与审计）；
 *   stats:              { executed, skipped, isolatedRetries, serialOnly }。
 */
export async function runUnitPool(units, {
  concurrency = 1,
  admission = null,
  candidateOf = null,
  run,
  isReassigned = () => false,
  abort = () => null,
  inform = () => {},
  label = 'phase',
  gate = null,
  pause = (ms = 250) => new Promise((done) => setTimeout(done, ms)),
  pauseMs = 500,
  now = () => Date.now(),
  maxIsolatedRetries = 1,
  onConcurrencyIssue = null,
} = {}) {
  const list = (Array.isArray(units) ? units : []).filter(Boolean);
  const results = new Map();
  const attemptRecords = [];
  const inFlight = new Map(); // unit.key -> { unit, promise, startedAtMs, attemptNo, alone, reservation }
  const completed = [];      // { key, outcome, error, finishedAtMs }
  const isolatedQueue = [];  // 待单独复测的 unit
  const isolatedQueuedKeys = new Set();
  let cursor = 0;
  let serialOnly = false;
  let wake = null;
  let fatalError = null;

  const notify = () => { const fn = wake; wake = null; fn?.(); };

  const currentTargetConcurrency = () => {
    const raw = typeof concurrency === 'function' ? Number(concurrency()) : Number(concurrency);
    if (serialOnly) return 1;
    return Math.max(1, Number.isFinite(raw) ? Math.floor(raw) : 1);
  };

  // 为每个单元的每次 attempt 记录区间，计算是否与别的单元任意一次执行区间有正交集
  const unitAttempts = new Map(); // key -> [{ startMs, endMs, alone, overlappedWith: Set }]
  const computeOverlap = (key, attemptIndex) => {
    const listForKey = unitAttempts.get(key) ?? [];
    const rec = listForKey[attemptIndex];
    if (!rec) return { overlapped: false, partners: new Set() };
    const a1 = rec.endMs ?? now();
    const partners = new Set();
    for (const [otherKey, otherList] of unitAttempts) {
      if (otherKey === key) continue; // 自己与自己上一次 attempt 不算并发（重试总在独占后跑，仍按区间排除自身）
      for (const other of otherList) {
        const b1 = other.endMs ?? now();
        if (intervalsOverlap(rec.startMs, a1, other.startMs, b1)) {
          partners.add(otherKey);
          rec.overlapWithSelfOther = true;
        }
      }
    }
    return { overlapped: partners.size > 0, partners };
  };

  const harvest = () => {
    while (completed.length) {
      const item = completed.shift();
      const entry = inFlight.get(item.key);
      if (!entry) continue;
      inFlight.delete(item.key);
      entry.unit.finishedAt = new Date(item.finishedAtMs).toISOString();
      const rec = unitAttempts.get(item.key)[entry.attemptIndex];
      rec.endMs = item.finishedAtMs;
      rec.status = item.outcome?.status ?? (item.error ? 'failed' : 'unknown');
      rec.code = item.outcome?.code ?? (item.error ? 2 : 0);
      rec.durationMs = item.outcome?.durationMs ?? (item.finishedAtMs - item.startedAtMs);

      if (admission && entry.reservation) {
        try {
          const o = item.outcome ?? {};
          admission.release(entry.reservation.id, {
            durationMs: o.durationMs ?? item.finishedAtMs - item.startedAtMs,
            wallMs: item.finishedAtMs - item.startedAtMs,
            cpuCoreSeconds: o.metrics?.coreSeconds ?? (Number.isFinite(o.metrics?.cpuUserMs) ? (o.metrics.cpuUserMs + (o.metrics.cpuKernelMs ?? 0)) / 1000 : o.cpuCoreSeconds),
            cpuUserMs: o.metrics?.cpuUserMs, cpuKernelMs: o.metrics?.cpuKernelMs,
            peakCommittedBytes: o.metrics?.peakCommittedBytes, memPeakMb: o.metrics?.peakCommittedBytes ? o.metrics.peakCommittedBytes / 1048576 : undefined,
            cpuSamples1s: o.metrics?.cpuSamples1s, code: o.code ?? (item.error ? 2 : 0), status: o.status ?? 'failed',
            cancelled: item.error || o.code === 130, retry: entry.attemptNo > 1 || entry.alone,
            overlapped: computeOverlap(item.key, entry.attemptIndex).overlapped,
            standardSeconds: entry.unit.standardSeconds ?? entry.unit.seconds ?? undefined,
            result: o.status ?? (o.code ? 'failed' : 'passed'),
          });
        } catch { /* 准入释放失败不吞结果 */ }
      }

      if (item.error) {
        fatalError ??= item.error;
        results.set(item.key, { outcome: { status: 'failed', code: 2, error: item.error.message, durationMs: item.finishedAtMs - entry.startedAtMs }, unit: entry.unit });
        continue;
      }

      const outcome = item.outcome ?? { status: 'failed', code: 2, error: 'run returned no outcome' };
      if (entry.alone) {
        // 单独重跑结论为最终结论
        entry.unit.isolatedRetry = outcome.code ? 'failed-alone' : 'passed-alone';
        results.set(item.key, { outcome, unit: entry.unit });
        inform(`${label}: ${item.key} finished alone -> ${entry.unit.isolatedRetry}`);
      } else {
        results.set(item.key, { outcome, unit: entry.unit });
      }
      inform(`Unit done ${item.key} ${outcome.status}${entry.alone ? ' (alone)' : ''} (${outcome.durationMs} ms)`);

      if (!entry.alone && (outcome.code || outcome.status === 'failed')) {
        const ov = computeOverlap(item.key, entry.attemptIndex);
        entry.unit.overlapped = ov.overlapped;
        entry.unit.overlapKeys = [...ov.partners];
        if (ov.overlapped) {
          if (!serialOnly) {
            serialOnly = true;
            inform(`${label}: ${item.key} did not pass while overlapping other units on this machine; later units run one at a time`);
            admission?.setSerialOnly?.(true, `unit-failed-overlap:${item.key}`);
          }
          const counters = entry.unit.counters ?? (entry.unit.counters = { isolatedRetries: 0 });
          if ((counters.isolatedRetries ?? 0) < maxIsolatedRetries && !isolatedQueuedKeys.has(item.key)) {
            isolatedQueuedKeys.add(item.key);
            isolatedQueue.push(entry.unit);
          }
        } else {
          // 串行失败：零追加
          entry.unit.overlapped = false;
        }
      } else if (!entry.alone) {
        const ov = computeOverlap(item.key, entry.attemptIndex);
        entry.unit.overlapped = ov.overlapped;
        entry.unit.overlapKeys = [...ov.partners];
      }
    }
  };

  const startUnit = (unit, { alone = false } = {}) => {
    const candidateFn = candidateOf
      ? () => candidateOf(unit)
      : () => unit.candidate ?? unit.admissionCandidate ?? {
        unitId: unit.unitId ?? unit.key, category: unit.category ?? (unit.kind === 'shard' ? 'dynamic-frame' : 'e2e'),
        unitSignature: unit.unitSignature, resources: unit.resources, exclusiveResources: unit.exclusiveResources,
      };
    let reservation = null;
    if (admission) {
      reservation = admission.tryAcquire(candidateFn());
      if (!reservation) return false;
      admission.markRunning?.(reservation.id, {});
    } else if (gate && inFlight.size > 0) {
      // 首路（inFlight.size === 0）不卡 gate：资源不足时在途单元全部结束后仍保证至少一路推进，不自锁；
      // 需要首路也受 CPU 准入约束的调用方传 admission 控制器（由控制器实现冷机首探规则）。
      const allowed = gate(inFlight.size, unit);
      if (allowed === false || (allowed && typeof allowed.then === 'function')) return false;
    }

    const startMs = now();
    unit.startedAt = new Date(startMs).toISOString();
    const concurrent = inFlight.size + 1;
    unit.concurrencyAtStart = concurrent;
    unit.maxOverlapConcurrency = Math.max(unit.maxOverlapConcurrency ?? 1, concurrent);

    const attemptNo = (unit.attemptNoDone ?? 0) + 1;
    unit.attemptNoDone = attemptNo;
    if (!unitAttempts.has(unit.key)) unitAttempts.set(unit.key, []);
    const listForKey = unitAttempts.get(unit.key);
    const attemptIndex = listForKey.length;
    listForKey.push({ startMs, endMs: null, alone, attemptNo });

    if (alone) {
      const counters = unit.counters ?? (unit.counters = { isolatedRetries: 0 });
      counters.isolatedRetries = (counters.isolatedRetries ?? 0) + 1;
      inform(`${label}: ${unit.key} did not pass while overlapping other units; running it alone once more`);
    }

    inform(`Unit start ${unit.key} (${alone ? 'alone' : unit.kind}, ${concurrent} running)`);
    const entry = { unit, startedAtMs: startMs, attemptIndex, attemptNo, alone, reservation, promise: null };
    const promise = Promise.resolve()
      .then(() => run(unit, { alone, attempt: attemptNo, reservation }))
      .then((outcome) => { completed.push({ key: unit.key, outcome, finishedAtMs: now() }); notify(); }, (error) => { completed.push({ key: unit.key, error, outcome: null, finishedAtMs: now() }); notify(); });
    entry.promise = promise;
    inFlight.set(unit.key, entry);
    return true;
  };

  const defaultPauseMs = Number.isFinite(pauseMs) ? pauseMs : 500;
  const defaultPause = () => pause(defaultPauseMs);

  const waitOneBeat = async () => {
    // 先 await 注入的 pause（保证背压计数/门控状态在下一轮判断前已更新），再等待「完成唤醒 或 ref'd 真实定时器」。
    // 不能只在 Promise.resolve() 微任务里循环：注入 pause 立即 resolve 时纯微任务自旋会饿死测试里的 setTimeout 与子进程回调。
    await Promise.resolve().then(defaultPause);
    let myResolve;
    const wakePromise = new Promise((resolve) => { myResolve = resolve; });
    wake = myResolve;
    let timer;
    const timerPromise = new Promise((resolve) => { timer = setTimeout(resolve, Math.max(5, Math.min(defaultPauseMs, 50))); });
    try { await Promise.race([wakePromise, timerPromise]); }
    finally { clearTimeout(timer); if (wake === myResolve) wake = null; }
  };

  try {
    for (;;) {
      const stopped = abort();
      if (stopped && !fatalError) throw stopped;
      harvest();
      if (fatalError) {
        if (inFlight.size) { await waitOneBeat(); continue; }
        throw fatalError;
      }

      const activeAlone = [...inFlight.values()].some((e) => e.alone);
      // 1) 启动常规未开始单元
      if (!fatalError && cursor < list.length && !activeAlone) {
        const targetCap = currentTargetConcurrency();
        while (cursor < list.length && inFlight.size < targetCap) {
          if (serialOnly && inFlight.size > 0) break;
          const next = list[cursor];
          if (isReassigned(next.key)) {
            cursor++;
            results.set(next.key, { skipped: 'reassigned' });
            inform(`Unit skip ${next.key} (reassigned to another machine)`);
            continue;
          }
          if (!startUnit(next)) {
            if (!next.waitingNoted) {
              next.waitingNoted = true;
              inform(`${label}: waiting for CPU/memory admission headroom before starting ${next.key} (${inFlight.size} running)`);
            }
            break; // 等待准入或槽位空出（pause 节拍唤醒重试，绝不永久自锁）
          }
          next.waitingNoted = false;
          cursor++;
        }
      }

      // 2) 队首常规工作已全部发出并跑完后，处理并发失败者的独立复测（严格独占）
      if (cursor >= list.length && inFlight.size === 0 && isolatedQueue.length) {
        const unit = isolatedQueue[0];
        const prevEntry = results.get(unit.key);
        if (prevEntry?.outcome && !unit.firstAttempt) {
          unit.firstAttempt = {
            status: prevEntry.outcome.status, code: prevEntry.outcome.code, durationMs: prevEntry.outcome.durationMs,
            log: prevEntry.outcome.log, error: prevEntry.outcome.error, concurrencyAtStart: unit.concurrencyAtStart ?? 2,
            startedAt: unit.startedAt, finishedAt: unit.finishedAt, overlapped: true, overlapKeys: unit.overlapKeys ?? [],
          };
        }
        const counters = unit.counters ?? (unit.counters = { isolatedRetries: 0 });
        if ((counters.isolatedRetries ?? 0) >= maxIsolatedRetries) {
          isolatedQueue.shift();
          isolatedQueuedKeys.delete(unit.key);
        } else if (startUnit(unit, { alone: true })) {
          isolatedQueue.shift();
          isolatedQueuedKeys.delete(unit.key);
          await waitOneBeat();
          continue;
        } else {
          // 准入暂不允许复测：保留在 isolatedQueue 队首（不丢单元），等下一拍
          if (!unit.retryWaitingNoted) {
            unit.retryWaitingNoted = true;
            inform(`${label}: waiting for admission headroom to rerun ${unit.key} alone`);
          }
          await waitOneBeat();
          continue;
        }
      }

      // 3) 结束判定
      if (cursor >= list.length && inFlight.size === 0 && !isolatedQueue.length) break;

      // 4) 等待：有单元完成立即唤醒，否则按 pause 节拍重试准入/补位
      await waitOneBeat();
    }
  } finally {
    harvest();
    for (const entry of inFlight.values()) {
      try { if (admission && entry.reservation) admission.release(entry.reservation.id, { cancelled: true, durationMs: now() - entry.startedAtMs }); } catch { /* best effort */ }
    }
  }

  // 汇总每次 attempt 的区间重叠信息供报告审计
  for (const [key, listForKey] of unitAttempts) {
    for (const rec of listForKey) {
      const ov = computeOverlap(key, listForKey.indexOf(rec));
      attemptRecords.push({ unitKey: key, attemptNo: rec.attemptNo, alone: rec.alone, startMs: rec.startMs, endMs: rec.endMs ?? rec.startMs, overlapped: ov.overlapped, overlapKeys: [...ov.partners], status: rec.status ?? null, code: rec.code ?? null, durationMs: rec.durationMs ?? null });
    }
  }
  const concurrencyIssues = list.filter((u) => u.isolatedRetry === 'passed-alone').map((u) => u.key);
  for (const issueKey of concurrencyIssues) onConcurrencyIssue?.(issueKey);
  return {
    results, serialOnly, concurrencyIssues, attemptRecords,
    stats: {
      executed: list.filter((u) => results.get(u.key)?.outcome).length,
      skipped: list.filter((u) => results.get(u.key)?.skipped).length,
      isolatedRetries: list.filter((u) => u.isolatedRetry).length,
      serialOnly,
    },
  };
}

/**
 * 兼容导出的长尾工具（默认调度已不再用平均再分配；主流程使用 scheduler-dispatch 的全局 F 评分与门槛判定）。
 */
export function rebalanceUnits({ busy = [], idle = [], minGainSeconds = 5 } = {}) {
  const working = busy.filter((machine) => machine && machine.id !== undefined);
  const free = idle.filter((machine) => machine && machine.id !== undefined && !working.some((entry) => entry.id === machine.id));
  if (!working.length || !free.length) return { moves: [], targets: {} };
  const remaining = new Map(working.map((machine) => [machine.id, Math.max(0, Number(machine.currentSeconds) || 0)
    + (machine.pending ?? []).reduce((sum, unit) => sum + (Number(unit.seconds) || 0), 0)]));
  const total = [...remaining.values()].reduce((sum, value) => sum + value, 0);
  if (!total) return { moves: [], targets: {} };
  const average = total / (working.length + free.length);
  const pool = [];
  for (const machine of working) {
    const pending = [...(machine.pending ?? [])];
    while (pending.length && remaining.get(machine.id) > average) {
      const unit = pending.pop();
      if ((Number(unit.seconds) || 0) < minGainSeconds) continue;
      pool.push({ ...unit, from: machine.id });
      remaining.set(machine.id, remaining.get(machine.id) - (Number(unit.seconds) || 0));
    }
  }
  const load = new Map(free.map((machine) => [machine.id, 0]));
  const moves = [];
  for (const unit of pool.sort((a, b) => (Number(b.seconds) || 0) - (Number(a.seconds) || 0))) {
    const to = free.reduce((best, machine) => ((load.get(machine.id) ?? 0) < (load.get(best.id) ?? 0) ? machine : best), free[0]);
    load.set(to.id, (load.get(to.id) ?? 0) + (Number(unit.seconds) || 0));
    moves.push({ key: unit.key, from: unit.from, to: to.id, seconds: Number(unit.seconds) || 0 });
  }
  return { moves, targets: Object.fromEntries([...remaining, ...load].map(([id, seconds]) => [id, Math.round(seconds)])) };
}
