/**
 * TestHub 服务端统一调度策略（纯函数，零 IO、零外部网络依赖）。
 *
 * 所有“走哪个执行池（物理机 / GA 原生 CI）、派多少、怎么分组、GA 状态如何归一”的判断只收口在 Hub server 侧本模块；
 * 调用方只能给测试选择与可选的 prefer（'ga'|'physical'，physical 在物理池可用时全进物理池），不能指定机器或通道。
 */
import { createHash } from 'node:crypto';
import { PATH_PATTERNS, FIXED_TOKENS, groupPlan } from './domain.mjs';
import { isFpsGpuUnit } from './gpu-perf.mjs';
import { isCameraUnit } from './camera.mjs';
import { GA_MAX_PARALLEL_LIMIT } from './gh-ci-runs.mjs';

export const PREFER_VALUES = Object.freeze(['ga', 'physical']);
export const DEFAULT_GA_WEIGHT = 100;
export const DEFAULT_PHYSICAL_WEIGHT = 5;
export const PREFER_WEIGHT_FACTOR = 4;
export const GA_MAX_PARALLEL = 5; // 默认并发预算（1..GA_MAX_PARALLEL_LIMIT 可配，默认 5）；公开仓 test.yml max-parallel 硬顶为 20

const GA_SUITE_ORDER = Object.freeze(['game-unit', 'server-unit', 'test-hub', 'playwright']);
const SUITE_KIND = Object.freeze({
  'game-unit': 'game-unit',
  'server-unit': 'server-unit',
  'test-hub': 'tooling',
  playwright: 'game-e2e',
});

const MAX_WEIGHT = 100_000;

/** GA 原生 CI test.yml 能精确表达的套件；返回 null 表示该单元只能走物理机（固有规则或 GA workflow 不支持该形态）。 */
export function gaSuiteForItem(item, profile) {
  if (!item || typeof item !== 'object' || profile !== 'xiaowang') return null;
  // 固有红线：FPS / 渲染性能测试只走物理机，绝不派 GA。
  if (isFpsGpuUnit(item)) return null;
  // 固有规则：物理摄像头专项测试只走物理机（GA 云 runner 没有物理摄像头），Hub 再优先派到有摄像头的机器。
  if (isCameraUnit(item)) return null;
  // 动态视觉分片依赖 Hub 分片计划与 60 号视觉证据链，GA test.yml 无对应协议，走物理机。
  if (item.visual) return null;
  const files = Array.isArray(item.files) && item.files.length ? item.files : [item.file];
  if (!files.length || files.some((f) => typeof f !== 'string' || !f)) return null;
  if (item.kind === 'game-unit' && files.every((f) => PATH_PATTERNS['game-unit'].test(f))) return 'game-unit';
  if (item.kind === 'server-unit' && files.every((f) => PATH_PATTERNS['server-unit'].test(f))) return 'server-unit';
  if (item.kind === 'tooling' && files.every((f) => PATH_PATTERNS.tooling.test(f))) return 'test-hub';
  if (item.kind === 'game-e2e' && files.every((f) => PATH_PATTERNS['game-e2e'].test(f))) return 'playwright';
  // 其余（@docs/@game-build 等固定检查、非白名单路径）GA 无对应执行入口，固定走物理机。
  return null;
}

/** 在线且启用的物理机权重之和（单机权重默认 5）；用于与 GA 权重一起计算池间分配比例。 */
export function physicalWeightSumFromNodes(nodes) {
  if (!Array.isArray(nodes)) return 0;
  let sum = 0;
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    if (n.enabled === false || n.online !== true) continue;
    if (n.machineKind === 'ga' || n.machineId === 'ga-ci') continue;
    const raw = Number(n.weight);
    const w = Number.isFinite(raw) && raw >= 1 ? Math.min(MAX_WEIGHT, Math.floor(raw)) : DEFAULT_PHYSICAL_WEIGHT;
    sum += w;
  }
  return Math.min(10_000_000, sum);
}

/**
 * 按权重在 GA 与物理机两个执行池之间分配单元。
 * - prefer: 'physical' 表示物理机优先：物理池有在线权重时，GA 可执行单元也全部进入物理池排队（不把偏好物理的单分给 GA）；
 *   仅当物理池无在线权重（全离线）且 GA 可用时回退 GA。prefer: 'ga' 仍是权重倾向（GA 有效权重乘 PREFER_WEIGHT_FACTOR，非强制）。
 * - 偏好一侧不可用（GA 未配置 token / weight=0，或物理机全部离线）时该侧有效权重为 0，自动落到另一侧可用池，绝不卡死。
 * - FPS/性能与 GA 无法表达的单元恒入物理池；GA 可执行单元用平滑加权轮询（确定性、交错均匀、比例精确）分配。
 */
export function allocateExecutionTargets({
  items,
  profile,
  prefer,
  gaWeight = DEFAULT_GA_WEIGHT,
  physicalWeight = 0,
  gaAvailable = true,
} = {}) {
  const list = Array.isArray(items) ? items : [];
  const gaBase = gaAvailable && Number.isFinite(Number(gaWeight)) && Number(gaWeight) > 0
    ? Math.min(MAX_WEIGHT, Math.floor(Number(gaWeight))) : 0;
  const physBase = Number.isFinite(Number(physicalWeight)) && Number(physicalWeight) > 0
    ? Math.floor(Number(physicalWeight)) : 0;
  let wGa = gaBase;
  let wPhys = physBase;
  if (prefer === 'ga' && wGa > 0) wGa = Math.min(MAX_WEIGHT * PREFER_WEIGHT_FACTOR, wGa * PREFER_WEIGHT_FACTOR);
  // prefer physical：物理池可用则 GA 可执行项也排物理池，不再按 4x 权重把大头漏去 GA
  if (prefer === 'physical' && wPhys > 0) wGa = 0;

  const forcedPhysical = [];
  const eligible = [];
  list.forEach((item, index) => {
    if (gaSuiteForItem(item, profile)) eligible.push({ item, index });
    else forcedPhysical.push({ item, index });
  });

  const toGa = [];
  const toPhys = [];
  if (!eligible.length) {
    // 无需分配
  } else if (wGa <= 0) {
    toPhys.push(...eligible);
  } else if (wPhys <= 0) {
    toGa.push(...eligible);
  } else {
    let accGa = 0, accPhys = 0;
    const sum = wGa + wPhys;
    for (const entry of eligible) {
      accGa += wGa;
      accPhys += wPhys;
      if (accGa >= accPhys) {
        toGa.push(entry);
        accGa -= sum;
      } else {
        toPhys.push(entry);
        accPhys -= sum;
      }
    }
  }

  const physAll = [...forcedPhysical, ...toPhys].sort((a, b) => a.index - b.index).map((e) => e.item);
  const gaAll = toGa.sort((a, b) => a.index - b.index).map((e) => e.item);
  return { physical: physAll, ga: gaAll, weights: { ga: wGa, physical: wPhys } };
}

/**
 * 把分给 GA 的单元按 (suite, sha) 分组并切块成若干 workflow_dispatch 计划。
 * - 每个 workflow run 只含同一 suite 的显式文件列表（不混 E2E 进单测，避免单测被迫等 game-build）；
 * - 同一 sha 即使来自不同 branch 别名也合并（代码完全相同，避免重复跑）；
 * - 默认上限与单次提交 tests 上限（512）一致，使单批次同一 suite 尽量落在 1 个 workflow run 内，
 *   通过 matrix 分片数 shards = min(maxParallel, 文件数) 直接跑满预算并发（受 test.yml max-parallel 与 concurrency.group 双重约束，绝不超预算）。
 */
export function normalizeGaMaxParallel(maxParallel) {
  const n = Number(maxParallel);
  if (!Number.isFinite(n) || n < 1) return GA_MAX_PARALLEL;
  return Math.min(GA_MAX_PARALLEL_LIMIT, Math.max(1, Math.floor(n)));
}

export function planGaDispatches(gaItems, profile, { maxParallel = GA_MAX_PARALLEL, maxFilesPerRun = 512, maxFilesChars = 48_000 } = {}) {
  const parallel = normalizeGaMaxParallel(maxParallel);
  const groups = new Map();
  for (const item of Array.isArray(gaItems) ? gaItems : []) {
    const suite = gaSuiteForItem(item, profile);
    if (!suite) continue;
    const key = `${suite}\u0000${item.sha ?? ''}`;
    let g = groups.get(key);
    if (!g) {
      g = { suite, branch: item.branch ?? null, sha: item.sha ?? null, files: [], seen: new Set() };
      groups.set(key, g);
    }
    const files = Array.isArray(item.files) && item.files.length ? item.files : [item.file];
    for (const f of files) {
      if (typeof f === 'string' && f && !g.seen.has(f)) {
        g.seen.add(f);
        g.files.push(f);
      }
    }
  }

  const plans = [];
  for (const suite of GA_SUITE_ORDER) {
    for (const g of groups.values()) {
      if (g.suite !== suite || !g.files.length) continue;
      const chunks = [];
      let cur = [];
      let curChars = 0;
      for (const f of g.files) {
        const nextChars = curChars + (cur.length ? 1 : 0) + f.length;
        if (cur.length && (cur.length >= maxFilesPerRun || nextChars > maxFilesChars)) {
          chunks.push(cur);
          cur = [];
          curChars = 0;
        }
        cur.push(f);
        curChars += (cur.length > 1 ? 1 : 0) + f.length;
      }
      if (cur.length) chunks.push(cur);

      for (const files of chunks) {
        const shards = String(Math.min(parallel, Math.max(1, files.length)));
        plans.push({
          suite,
          kind: SUITE_KIND[suite],
          branch: g.branch,
          sha: g.sha,
          files,
          filesInput: files.join(' '),
          shards,
          maxParallel: parallel,
        });
      }
    }
  }
  return plans;
}

const RUN_TERMINAL = new Set(['passed', 'failed', 'blocked', 'cancelled']);

export const GA_MAX_PRESTART_REQUEUE = 2;

/**
 * 该 GA run 是否已占用 GitHub concurrency.group 并发锁（或已跑完不占锁）。
 * concurrency 组排队中的 run：jobs 为空或全部 job 仍 queued/pending，此时尚未拿到锁；
 * 一旦出现 in_progress / completed 的 job（如 prepare 开跑）或 run 已 completed，就拿到了锁或已释放锁。
 */
export function gaRunOccupiesConcurrencyLock(runEntry) {
  const run = runEntry?.run;
  if (!run) return false;
  if (run.status === 'completed') return true;
  const jobs = Array.isArray(runEntry?.jobs) ? runEntry.jobs : [];
  return jobs.some((j) => j && (j.status === 'in_progress' || j.status === 'completed'));
}

/**
 * 触发新 workflow_dispatch 前是否会被其它 dispatch 阻塞。
 * 实测 GitHub concurrency.group（cancel-in-progress=false）仍只保留 1 个 pending：新 run 进入 pending 时，
 * 会把还在 pending 等锁的上一个 run 直接 cancelled（0 个 job、4 秒即被取消）。
 * 因此只要还有其它已触发 dispatch 未进入「占用并发锁」状态，就先不触发下一个，3 秒后再试。
 */
export function isGaDispatchBlockingNewTrigger(other, runEntry, nowMs = Date.now()) {
  if (!other || other.cancelled === true) return false;
  if (other.state === 'dispatched' && !other.runId) {
    return nowMs - (Number(other.requestedAtMs) || 0) < 5 * 60_000;
  }
  if (other.state === 'linked' && other.runId) {
    // gh-ci-runs 会把已完成且日志已回收、掉出最近窗口的 run 从 runsById 清除（getRun 返回 null）：
    // 查不到 runEntry 代表它早已完成释放锁（或不在跟踪缓存里），绝不能当成“仍在排队占锁”永久死锁所有 GA 触发。
    if (!runEntry || !runEntry.run) return false;
    // 兜底上限：一条 run 排队超过 15 分钟仍未拿到并发锁（如外部 runner 故障），也不再阻塞后续触发。
    if (nowMs - (Number(other.requestedAtMs) || 0) >= 15 * 60_000) return false;
    return !gaRunOccupiesConcurrencyLock(runEntry);
  }
  return false;
}

/** run 被取消且没有任何测试 matrix job 真正开跑过（jobs 为空或 matrix job 未 startedAt 即 cancelled/skipped/未完成）。 */
export function isGaPreStartCancellation(runEntry, dispatch) {
  const run = runEntry?.run;
  if (!run || run.conclusion !== 'cancelled' || dispatch?.cancelled === true) return false;
  const jobs = Array.isArray(runEntry?.jobs) ? runEntry.jobs : [];
  const matrixJobs = jobs.filter((j) => j && j.name !== 'prepare' && j.name !== 'game-build');
  if (matrixJobs.length === 0) return true;
  return matrixJobs.every((j) => {
    if (j.conclusion === 'skipped' || j.status !== 'completed') return true;
    return j.conclusion === 'cancelled' && !j.startedAt;
  });
}

/** 非批次主动取消的 pre-start 取消：允许自动退回 planned 重派（限制次数防外部持续取消死循环）。 */
export function canRequeueGaPreStartCancellation(runEntry, dispatch) {
  return isGaPreStartCancellation(runEntry, dispatch) && (Number(dispatch.supersededRetries) || 0) < GA_MAX_PRESTART_REQUEUE;
}

/** GA run 整体已结束但部分 matrix 分片被跳过（无结果行且未开跑）时判为基础设施未执行，不当作产品测试失败。 */
export function isGaNoResultInfraBlockedUnit(u) {
  return u?.state === 'blocked' && u.started === false
    && String(u.error || '').includes('未回收到该文件的测试结果');
}

/**
 * 计算 GA dispatch 中“未执行（分片被跳过/无结果）”文件的重排拆分计划：
 * - 只在全部文件都已落终态（passed / 真实 failed / infra blocked 未执行）且没有任何 pending/running 文件时拆分，绝不碰正在跑的测试；
 * - 已执行的 passed / failed 保留在原 dispatch（d.runId 不变，成绩不受影响），仅把未执行文件拆到兄弟 dispatch 重跑；
 * - 达到自动重派上限后返回 null，由投影如实给出 blocked（避免外部持续跳过导致死循环）。
 */
export function planGaUnexecutedRequeue(d, projectedUnits) {
  if (!d || d.cancelled === true || !d.runId || d.state !== 'linked' || !Array.isArray(d.files) || d.files.length === 0) return null;
  const requeues = Number(d.infraRequeues) || 0;
  if (requeues >= GA_MAX_PRESTART_REQUEUE) return null;
  const list = Array.isArray(projectedUnits) ? projectedUnits : [];
  const unexecutedSet = new Set(
    list.filter((u) => isGaNoResultInfraBlockedUnit(u) && typeof u.file === 'string').map((u) => u.file),
  );
  if (unexecutedSet.size === 0) return null;
  for (const f of d.files) {
    if (unexecutedSet.has(f)) continue;
    const fileUnits = list.filter((u) => u?.file === f);
    if (!fileUnits.length || fileUnits.some((u) => u.state !== 'passed' && u.state !== 'failed')) return null;
  }
  const unexecuted = d.files.filter((f) => unexecutedSet.has(f));
  const kept = d.files.filter((f) => !unexecutedSet.has(f));
  return { kept, unexecuted };
}

/** 判断统一单元是否终态（供 server 汇总 counts/done/status 复用）。 */
export function isTerminalUnitState(state) {
  return RUN_TERMINAL.has(state);
}

/**
 * 把一次 GA dispatch 的所有文件映射成与物理单元完全同构的单元视图：
 * - machineId / machineKind 标识走哪个机器；cpuModel/cpus/memTotalMb/gpuModel 给执行硬件信息；
 * - state / error / durationMs / startedAt / finishedAt / progress 与物理单元同一语义；
 * - 不携带任何 GitHub runId、URL、连接信息或内部 dispatch 字段。
 */
/**
 * 矩阵 Job 全部在 GitHub 侧完成后，等待 Hub 日志回收落库的最长宽限：
 * MAX_LOG_FETCH_PER_CYCLE=6 串行温和拉日志，10+ 矩阵 Job 多批次并发时需多轮才能拉完（45s 曾把仍在正常回收的 15 个文件误判 blocked）。
 */
export const GA_MATRIX_LOG_HARVEST_GRACE_MS = 180_000;

export function projectGaDispatchUnits(dispatch, runEntry, runRows, options = {}) {
  const deferUnexecutedRequeue = options?.deferUnexecutedRequeue === true;
  const jobs = Array.isArray(runEntry?.jobs) ? runEntry.jobs : [];
  const jobsById = new Map(jobs.map((j) => [Number(j.id), j]));
  const rowsByFile = new Map();
  const prefix = dispatch.runId ? `ghci:${dispatch.runId}:` : null;
  for (const r of Array.isArray(runRows) ? runRows : []) {
    if (!prefix || !String(r?.runKey ?? '').startsWith(prefix)) continue;
    const file = String(r.file ?? '');
    if (!file) continue;
    let list = rowsByFile.get(file);
    if (!list) { list = []; rowsByFile.set(file, list); }
    list.push(r);
  }

  const fallbackHost = (() => {
    for (const j of jobs) if (j && j.host && (j.host.cpuModel || j.host.cpus || j.host.gpu)) return j.host;
    return null;
  })();

  const hwOf = (rows) => {
    let host = null;
    for (const r of rows) {
      const m = /^ghci:\d+:(\d+):/.exec(String(r.runKey ?? ''));
      const h = m ? jobsById.get(Number(m[1]))?.host : null;
      if (h && (h.cpuModel || h.cpus || h.gpu)) { host = h; break; }
    }
    host = host ?? fallbackHost;
    return {
      cpuModel: host?.cpuModel ?? null,
      cpus: host?.cpus ?? null,
      memTotalMb: host?.memTotalMb ?? null,
      gpuModel: host?.gpu?.model ?? null,
    };
  };

  const run = runEntry?.run ?? null;
  const runStatus = run ? String(run.status || '') : '';
  const runDone = runStatus === 'completed';
  const runUpdatedMs = run && run.updatedAt ? (Date.parse(run.updatedAt) || null) : null;
  const prepareJob = jobs.find((j) => j?.name === 'prepare');
  const buildJob = jobs.find((j) => j?.name === 'game-build');
  const matrixJobs = jobs.filter((j) => j && j.name !== 'prepare' && j.name !== 'game-build');
  // harvest/import 按 Job 整批落库：SQLite 中某文件已有结果行即说明产出它的 Job 已完整导入，
  // 绝不能再因 Hub 重启丢失的内存 harvested 标志（或无关的 prepare/game-build 日志未回收）退回 running。
  // matrixSettled 仅用于“该文件无结果行时”的兜底推断，并提供超时宽限避免 skipped/日志缺失永久卡 running。
  const matrixDone = runDone && matrixJobs.length > 0 && matrixJobs.every((j) => j && j.status === 'completed');
  const matrixHarvested = matrixDone && matrixJobs.every((j) => j.harvested === true);
  const matrixEndMs = Math.max(0, ...matrixJobs.map((j) => Date.parse(j?.completedAt || '') || 0));
  const allJobEndMs = Math.max(0, ...jobs.map((j) => Date.parse(j?.completedAt || '') || 0));
  // GA 结束时间兜底：Job completed_at → Run updated_at（GitHub 运行结束时会更新）；终态单元必须带出真实结束时间供已历时计算
  const gaEndMs = allJobEndMs || matrixEndMs || (runDone && runUpdatedMs ? runUpdatedMs : null);
  const matrixSettled = matrixHarvested || (matrixDone && matrixEndMs > 0 && Date.now() - matrixEndMs > GA_MATRIX_LOG_HARVEST_GRACE_MS);
  const failedMatrixNames = matrixJobs.filter((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out').map((j) => String(j.name));

  const units = (dispatch.files ?? []).map((file) => {
    const rows = rowsByFile.get(file) ?? [];
    const failedRows = rows.filter((r) => r.status === 'failed');
    const base = {
      unitId: createHash('sha256').update(`ga:${dispatch.id}:${file}`).digest('hex'),
      kind: dispatch.kind,
      file,
      files: [file],
      branch: dispatch.branch ?? null,
      sha: dispatch.sha ?? null,
      machineId: dispatch.runId ? 'ga-ci' : null,
      // 池归属从 Hub 决定派给 GA 起就是 'ga'（即使尚未关联 runId）：看板与调用方据此立即标出 GA，不必等 runner 开跑
      machineKind: 'ga',
      attempt: 1,
      ...hwOf(rows),
      prepareMs: null,
      executionMs: null,
    };

    if (dispatch.cancelled === true) {
      return { ...base, state: 'cancelled', error: '批次已取消', started: false, durationMs: null, startedAt: null, finishedAt: null };
    }
    if (dispatch.state === 'failed') {
      return { ...base, state: 'blocked', error: dispatch.lastError || 'GA 任务派发失败', started: false, durationMs: null, startedAt: null, finishedAt: null };
    }
    if (!dispatch.runId) {
      return { ...base, state: 'pending', error: null, started: false, durationMs: null, startedAt: null, finishedAt: null };
    }

    if (failedRows.length) {
      const err = [...new Set(failedRows.map((r) => String(r.error || 'test failed')))].join(' | ').slice(0, 2000);
      const dur = rows.reduce((s, r) => s + (Number.isFinite(Number(r.durationMs)) ? Number(r.durationMs) : 0), 0);
      const starts = rows.map((r) => Number(r.startedAt)).filter((v) => Number.isFinite(v) && v > 0);
      const t0 = starts.length ? Math.min(...starts) : null;
      const t1 = Math.max(...rows.map((r) => Number(r.finishedAt) || 0)) || null;
      const sumOrF = (key) => rows.some((r) => Number.isFinite(Number(r[key]))) ? rows.reduce((s, r) => s + (Number(r[key]) || 0), 0) : null;
      const totalF = sumOrF('totalCount');
      const prog = totalF !== null ? { total: totalF, passed: sumOrF('passedCount') ?? 0, failed: sumOrF('failedCount') ?? 0, skipped: 0 } : undefined;
      return { ...base, state: 'failed', error: err, started: true, durationMs: dur || null, startedAt: t0 ?? (toMsOrNull(rows[0].startedAt) ?? t1), finishedAt: t1, ...(prog ? { progress: prog } : {}) };
    }

    if (rows.length) {
      const dur = rows.reduce((s, r) => s + (Number.isFinite(Number(r.durationMs)) ? Number(r.durationMs) : 0), 0);
      const starts = rows.map((r) => Number(r.startedAt)).filter((n) => Number.isFinite(n) && n > 0);
      const ends = rows.map((r) => Number(r.finishedAt)).filter((n) => Number.isFinite(n) && n > 0);
      const t0 = starts.length ? Math.min(...starts) : null;
      const t1 = ends.length ? Math.max(...ends) : null;
      const sumOr = (key) => rows.every((r) => Number.isFinite(Number(r[key]))) ? rows.reduce((s, r) => s + Number(r[key]), 0) : null;
      const total = sumOr('totalCount');
      const out = {
        ...base,
        state: 'passed',
        error: null,
        started: true,
        durationMs: dur || (t0 && t1 ? Math.max(0, t1 - t0) : null),
        executionMs: dur || null,
        startedAt: t0,
        finishedAt: t1,
      };
      if (total !== null) {
        out.progress = { total, passed: sumOr('passedCount') ?? total, failed: sumOr('failedCount') ?? 0, skipped: 0 };
      }
      return out;
    }

    // 已关联 run 掉出 gh-ci-runs 内存缓存且该文件在 SQLite 中无结果行：保守回退 pending，绝不伪造 failed/blocked。
    // 放在 failedRows / rows.length 之后，保证 run 被挤出缓存时已落库的真实成绩仍照常投影（不再把已完成的批次永远卡在 queued）。
    if (!run) {
      return { ...base, state: 'pending', error: null, started: false, durationMs: null, startedAt: null, finishedAt: null };
    }

    if (run.conclusion === 'cancelled') {
      if (canRequeueGaPreStartCancellation(runEntry, dispatch)) {
        return { ...base, state: 'pending', error: null, started: false, durationMs: null, startedAt: null, finishedAt: null };
      }
      return { ...base, state: 'cancelled', error: 'GitHub Actions 运行已取消', started: false, durationMs: gaEndMs !== null && run ? Math.max(0, gaEndMs - (toMsOrNull(run.createdAt) ?? gaEndMs)) : null, startedAt: run ? toMsOrNull(run.createdAt) : null, finishedAt: gaEndMs };
    }
    // conclusion 为 null 表示 Job 仍在 queued/in_progress（GitHub 只在 completed 后写 conclusion）：
    // 绝不能用 conclusion !== 'success' 把正在跑的 prepare 误判 blocked，否则批次假死终态 blocked、提前唤醒 wait 调用方后又回退 running/passed。
    const prepareFailed = Boolean(prepareJob && prepareJob.conclusion != null && prepareJob.conclusion !== 'success');
    const buildFailed = Boolean(buildJob && ['failure', 'timed_out', 'cancelled', 'startup_failure'].includes(buildJob.conclusion));
    if (prepareFailed || buildFailed) {
      const stage = prepareFailed ? 'prepare' : 'game-build';
      const conclusion = prepareFailed ? prepareJob.conclusion : buildJob.conclusion;
      return { ...base, state: 'blocked', error: `GitHub Actions 前置任务 ${stage} 未通过（${conclusion ?? 'unknown'}），测试未执行`, started: false, durationMs: null, startedAt: null, finishedAt: gaEndMs };
    }
    if (!matrixSettled) {
      const st = runDone ? 'running' : (['queued', 'requested', 'waiting', 'pending'].includes(runStatus) ? 'pending' : 'running');
      return { ...base, state: st, error: null, started: st === 'running', durationMs: null, startedAt: null, finishedAt: null };
    }
    if (failedMatrixNames.length) {
      return { ...base, state: 'failed', error: `GitHub Actions 任务失败且未产出该文件结果：${failedMatrixNames.slice(0, 5).join(', ')}`.slice(0, 2000), started: true, durationMs: null, startedAt: null, finishedAt: gaEndMs };
    }
    return { ...base, state: 'blocked', error: 'GitHub Actions 未回收到该文件的测试结果（任务被跳过或无结果输出）', started: false, durationMs: null, startedAt: null, finishedAt: gaEndMs };
  });

  // 对外摘要投影（deferUnexecutedRequeue=true）：可被 Hub 内部补跑的未执行文件先折叠成 pending，
  // 避免在 runGaDispatchTick 拆批补跑之前 readSummary / /wait 先把批次暴露为 blocked 终态唤醒 Agent（与取消预重排同理）。
  // runGaDispatchTick 内部规划补跑时不传该选项，读取真实投影状态执行拆批。
  if (deferUnexecutedRequeue) {
    const plan = planGaUnexecutedRequeue(dispatch, units);
    if (plan) {
      const pendingFiles = new Set(plan.unexecuted);
      return units.map((u) => (pendingFiles.has(u.file) && isGaNoResultInfraBlockedUnit(u))
        ? { ...u, state: 'pending', error: null, started: false, finishedAt: null }
        : u);
    }
  }
  return units;
}

function toMsOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* ────────────────────────── 基于 Hub 历史数据的估时（只在 server 侧计算） ────────────────────────── */

export const LOCAL_TEST_MAX_SECONDS = 300;   // requiresTestHub 参考标记阈值（仅作参考信息字段，不作本地执行门禁；AI Agent 所有测试统一走 TestHub）
export const HUB_CONFIRM_SECONDS = 1800;     // TestHub 执行预估超过 30 分钟须先询问用户确认

const FALLBACK_KIND_SECONDS = Object.freeze({
  docs: 5, 'browser-check': 10, voice: 20, 'server-typecheck': 20, 'game-build': 90,
  tooling: 40, 'game-unit': 15, 'server-unit': 15, 'game-e2e': 75,
  maven: 30, gradle: 30, node: 15,
});

const GA_JOB_SETUP_SECONDS = 60;       // 单 Job 环境准备/依赖恢复开销经验值
const GA_E2E_BUILD_SECONDS = 180;      // 含 E2E 时 game-build 共享构建产物开销经验值

function medianOf(values) {
  if (!values || !values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 纯分类：把 selector 列表映射成与 plan/groupPlan 同构的单元项（不读 git、不跑子进程，供快速预估）。 */
export function classifySelectorsForEstimate(repoProfile, selectors) {
  const out = [];
  const fixedByToken = new Map(Object.entries(FIXED_TOKENS).map(([k, token]) => [token, k]));
  for (const raw of Array.isArray(selectors) ? selectors : []) {
    if (typeof raw !== 'string' || !raw) throw new Error('selector must be a non-empty string');
    const selector = raw.startsWith('./') ? raw.slice(2) : raw;
    let kind = null;
    if (repoProfile === 'xiaowang') {
      if (fixedByToken.has(selector)) kind = fixedByToken.get(selector);
      else {
        for (const k of ['tooling', 'game-unit', 'server-unit', 'game-e2e']) {
          if (PATH_PATTERNS[k].test(selector)) { kind = k; break; }
        }
      }
    } else if (repoProfile === 'node') {
      if (/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(selector) && !selector.startsWith('-')) kind = 'node';
    } else if (repoProfile === 'maven' || repoProfile === 'gradle') {
      kind = repoProfile;
    }
    if (!kind) throw new Error(`unsupported test selector for profile ${repoProfile}: ${selector.slice(0, 80)}`);
    // groupPlan 要求非空 branch/sha：这里仅用于把同 kind selector 归并成分组估算项，占位值不出服务端。
    out.push({ branch: '__estimate__', sha: 'e'.repeat(40), file: selector, kind, seconds: FALLBACK_KIND_SECONDS[kind] ?? 30, files: [selector] });
  }
  // 与真实提交一致按 kind 聚合小批（非 xiaowang 固定单文件）
  if (repoProfile === 'xiaowang') return groupPlan(out);
  return out;
}

/**
 * 用 Hub 历史耗时样本（fileMedians: Map<file, seconds>, kindMedians: Map<kind, seconds>）+ 权重分配结果估算：
 * - estimatedLocalSeconds：本地串行跑完这些文件的预估总耗时参考值（requiresTestHub 仅为其布尔参考标记，不作本地执行门禁；AI Agent 所有测试统一走 TestHub）；
 * - estimatedHubSeconds：按服务端权重分配后 TestHub 墙钟耗时预估（用于 >30 分钟询问确认门禁）；
 * - 计算过程完全在 Hub server 内完成，调用方只发请求拿结果。
 */
export function estimateExecutionDuration({
  items,
  profile,
  prefer,
  gaWeight = DEFAULT_GA_WEIGHT,
  physicalWeight = 0,
  gaAvailable = true,
  physicalParallelSlots = 1,
  fileMedians = new Map(),
  kindMedians = new Map(),
  gaMaxParallel = GA_MAX_PARALLEL,
} = {}) {
  const list = Array.isArray(items) ? items : [];
  const fileMedianMap = fileMedians instanceof Map ? fileMedians : new Map(Object.entries(fileMedians || {}));
  const kindMedianMap = kindMedians instanceof Map ? kindMedians : new Map(Object.entries(kindMedians || {}));

  const durOfFile = (file, kind) => {
    const m = fileMedianMap.get(file);
    if (Number.isFinite(m) && m > 0) return m;
    const km = kindMedianMap.get(kind);
    if (Number.isFinite(km) && km > 0) return km;
    return FALLBACK_KIND_SECONDS[kind] ?? 30;
  };
  const itemSeconds = (item) => {
    const files = Array.isArray(item.files) && item.files.length ? item.files : [item.file];
    return files.reduce((s, f) => s + durOfFile(f, item.kind), 0);
  };

  // 本地串行基准：按未分组的原始文件集合逐文件求和（同文件被多分支重复选择时按分支出现次数计）
  const localSerial = list.reduce((s, item) => s + itemSeconds(item), 0);

  const alloc = allocateExecutionTargets({
    items: list, profile, prefer, gaWeight, physicalWeight, gaAvailable,
  });
  const physSerial = alloc.physical.reduce((s, item) => s + itemSeconds(item), 0);
  const physSlots = Math.max(1, Number(physicalParallelSlots) || 1);
  const physWall = physSerial / physSlots;

  // GA 不同 workflow run 受公开仓 concurrency.group 同分支串行排队（保证跨批次总并发不超 maxParallel 预算）；
  // 同一 run 内 matrix 分片数 = min(maxParallel, 文件数)，受 max-parallel 约束。
  const gaParallel = normalizeGaMaxParallel(gaMaxParallel);
  const gaPlans = planGaDispatches(alloc.ga, profile, { maxParallel: gaParallel });
  let gaWall = 0;
  for (const p of gaPlans) {
    const perFile = p.files.map((f) => durOfFile(f, p.kind));
    const sumFiles = perFile.reduce((a, b) => a + b, 0);
    const shardCount = Math.min(gaParallel, Math.max(1, Number(p.shards) || 1), p.files.length);
    if (p.suite === 'playwright') {
      // 先一次共享构建，再并发跑分片；分片内测试数按文件均摊近似
      gaWall += GA_JOB_SETUP_SECONDS + GA_E2E_BUILD_SECONDS + sumFiles / Math.max(1, shardCount);
    } else {
      gaWall += GA_JOB_SETUP_SECONDS + sumFiles / Math.max(1, shardCount);
    }
  }

  const estimatedLocalSeconds = Math.max(1, Math.ceil(localSerial));
  const estimatedHubSeconds = Math.max(1, Math.ceil(Math.max(physWall, gaWall)));
  return {
    estimatedLocalSeconds,
    estimatedHubSeconds,
    requiresTestHub: estimatedLocalSeconds > LOCAL_TEST_MAX_SECONDS,
    requiresUserConfirmation: estimatedHubSeconds > HUB_CONFIRM_SECONDS,
    thresholds: { localMaxSeconds: LOCAL_TEST_MAX_SECONDS, confirmSeconds: HUB_CONFIRM_SECONDS },
    breakdown: {
      physicalSeconds: Math.ceil(physSerial),
      physicalParallelSlots: physSlots,
      physicalItems: alloc.physical.length,
      gaSerialSeconds: Math.ceil(alloc.ga.reduce((s, item) => s + itemSeconds(item), 0)),
      gaDispatches: gaPlans.length,
      gaMaxParallel: gaParallel,
      gaWallSeconds: Math.ceil(gaWall),
      effectiveWeights: alloc.weights,
    },
  };
}
