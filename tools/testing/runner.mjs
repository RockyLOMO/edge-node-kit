import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { queueStatus, runManaged, withHeavyLease } from '../agent/resources.mjs';
import { readTaskForWorkspace, unregisteredWorktrees } from '../agent/tasks.mjs';
import { CLEANUP_DEFERRED_MARK, scanOrphans } from '../playwright/run-resources.mjs';
import { machineName, mergeReports, recoverLocalLease, retryParts, retryWorkPlan, reusedParts, savesEvidence } from './aggregate.mjs';
import { builtArtifact, runBuildStepsWithCache } from './build-cache.mjs';
import { mergeCaptureWithRetry } from './capture-merge.mjs';
import { DEFAULT_TEST_CONCURRENCY, batchEnvOverrides, batchRunDirFor, earlyExitArgs, jobCommands, jobEnvironment, quarantineArgs, selectorArgs, shardEnvOverrides, shardRunDirFor } from './commands.mjs';
import { evidenceKey, executionContext, inspectMachineEnvironment, pruneReports, readEarlierReport, readValidEvidence, reportRoot, retryMismatch, saveEvidence, writeReport, aggregateVisualInspection, collectDynamicCaptures, dynamicVisualCoverageProblems, isReviewPending } from './evidence.mjs';
import { fingerprint, git, worktreeChanges } from './git.mjs';
import { createPlan } from './impact.mjs';
import { validateVerificationOptions, verificationPlanLabel } from './verify-options.mjs';
import { managedPhaseTimeoutMs } from './estimate.mjs';
import { inputDigests } from './reuse.mjs';
import { planVerificationReuse } from './resume.mjs';
import { verificationCheckpoint } from './checkpoint.mjs';

// 60 号 §8.2 / §8.3：动态视觉按 case 选择的合同（纯 .mjs；spec 侧经 E2E_DYNAMIC_VISUAL_PLAN / _ROOT 读同一份）。
// 按需加载：夹具仓库 / 老分支没有 dynamic-visual 目录（计划里也不会有 dynamicVisual 段，走不到使用它的分支）
let dvSelection = null;
try {
  dvSelection = await import('../../game-client/tests/dynamic-visual/selection.mjs');
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}
// T28 / WF05：分片采集合成（纯 Node；夹具仓库没有 dynamic-visual 目录时按需加载失败）
let dvMerge = null;
try {
  dvMerge = await import('../../game-client/tests/dynamic-visual/report/merge-captures.mjs');
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}
// 逐条用例结果的解析和失败分类在 regression-evidence.mjs（回归记录和这里共用一份）；这两个名字以前从这里导出，照旧可用
import { classifyFailure, missingMandatory, phaseCategory, resultDetails, selftestReporterArgs } from './regression-evidence.mjs';
import { regressionManifestPath, regressionTaskFor } from './regression-gate.mjs';
import { selectRun } from './run-spec.mjs';
import { REQUIRES } from './split.mjs';
import { phaseWorkUnits, publicShardDescriptor, validateShardAgainstPlan } from './shards.mjs';
import { timeoutPolicy, timeoutReport, unitTimeoutArgs } from './timeout-policy.mjs';
import { seconds as secondsText, timingSummary } from './timing.mjs';
import { batchUnitKey, FALLBACK_FILE_SECONDS, planBatches, runUnitPool, shardUnitKey, specKeyOf as specKeyOfPath, TARGET_UNIT_SECONDS } from './units.mjs';
import { compileThreadEnv, concurrencyForPhase, createUnitGate, resolveWorkerPolicy } from '../playwright/worker-policy.mjs';

export { classifyFailure, phaseCategory };

import { buildFingerprint, runPhase as runPhaseInRuntime } from './phase-exec.mjs';

export { buildFingerprint };

async function runPhase(options) {
  return runPhaseInRuntime({ includeQuarantined, keepGoing, ...options });
}

let machineOutput = false;
let includeQuarantined = false;
let keepGoing = false;

/**
 * 工作区为什么和计划时不一样了（只说查得到的事实）：等了多久、指纹从什么变成什么、HEAD 动没动、现在有哪些未提交的改动。
 * 2026-12-14 本机排队 49 分钟后报过期，报告里只有「没有给出报告：Queued for the machine test slot」——原因要从这里写清楚。
 */
function describeDrift(root, plan, { waitedMs = 0, stage = '各阶段跑完时', now } = {}) {
  const short = (value) => String(value ?? '').slice(0, 12);
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const fingerprintNow = now ?? fingerprint(root);
  const dirty = worktreeChanges(root, head).map(({ status, path }) => `${status === '?' ? '未跟踪' : status} ${path}`);
  const waited = !waitedMs ? stage
    : waitedMs < 60_000 ? `排队等了 ${(waitedMs / 1000).toFixed(1)} 秒之后` : `排队等了 ${Math.round(waitedMs / 60_000)} 分钟之后`;
  return [
    `${waited}工作区已经变了：指纹 ${short(plan.workspaceFingerprint)} → ${short(fingerprintNow)}`,
    head === plan.headSha ? `HEAD 没动（${head.slice(0, 8)}）` : `HEAD 从 ${plan.headSha.slice(0, 8)} 移到了 ${head.slice(0, 8)}`,
    dirty.length ? `相对 HEAD 现在有 ${dirty.length} 处未提交的改动：${dirty.slice(0, 10).join('、')}${dirty.length > 10 ? '…' : ''}` : '相对 HEAD 没有未提交的改动',
    '验证运行期间不要改工作区（提交、暂存、格式化、生成文件都算）；改完了重新跑 npm run verify',
  ].join('；');
}

async function main() {
  // --retry-failed 可以不带值（= latest）：parseArgs 的字符串选项必须带值，这里给它补上
  const argv = process.argv.slice(2);
  const retryAt = argv.indexOf('--retry-failed');
  if (retryAt >= 0 && (argv[retryAt + 1] === undefined || argv[retryAt + 1].startsWith('-'))) argv.splice(retryAt + 1, 0, 'latest');
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: 'string' }, head: { type: 'string' }, scope: { type: 'string', multiple: true },
      // --only home,supermarket：只验证点名的域（可以给多次，也可以逗号隔开）；计划参数原样带给测试机
      only: { type: 'string', multiple: true },
      level: { type: 'string' }, coverage: { type: 'string' }, 'allow-full': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, force: { type: 'boolean' }, json: { type: 'boolean' },
      'include-quarantined': { type: 'boolean' }, 'keep-going': { type: 'boolean' }, run: { type: 'string' },
      // 46 号 §8.3：这次验证要带上哪个任务的强制回归集合（候选工作区没有任务登记，只能显式给；可以给多个）
      'regression-task': { type: 'string', multiple: true },
      // 只重跑之前某一轮（runId，或 latest）没过 / 没跑的部分，通过的部分从那一轮复用
      'retry-failed': { type: 'string' },
      host: { type: 'string' },
    },
  });
  if (values.host) {
    machineOutput = !!values.json;
    const { runHostSessionCli } = await import('./host-runner.mjs');
    return await runHostSessionCli(values.host, { json: !!values.json });
  }
  machineOutput = !!values.json;
  includeQuarantined = !!values['include-quarantined'];
  keepGoing = !!values['keep-going'];
  validateVerificationOptions({
    level: values.level, scopes: values.scope, only: values.only, coverage: values.coverage,
    allowFull: values['allow-full'], dryRun: values['dry-run'],
  });
  const inform = (message) => console.error(message);
  if (values.run && values['retry-failed'] !== undefined) throw new Error('--retry-failed cannot be combined with --run: a retry decides its own subset');
  if (values.force && values['retry-failed'] !== undefined) throw new Error('--retry-failed and --force exclude each other: --force reruns the selected plan');
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  const spec = values.run ? JSON.parse(readFileSync(values.run, 'utf8')) : null;
  const batchInput = process.env.XW_VERIFY_BATCH_CHANGES;
  delete process.env.XW_VERIFY_BATCH_CHANGES;
  const batchChanges = spec?.batchChanges ?? (batchInput ? JSON.parse(readFileSync(batchInput, 'utf8')) : null);
  const task = await readTaskForWorkspace(root);
  const strayWorktrees = await unregisteredWorktrees(root);
  if (strayWorktrees.length) inform('Warning: unregistered worktree(s): ' + strayWorktrees.join(', '));
  if (task && values.base) {
    const explicit = git(root, ['rev-parse', '--verify', values.base + '^{commit}']).trim();
    if (explicit !== task.baseSha && batchChanges?.incrementalBase !== task.baseSha) throw new Error('Explicit base differs from the registered task base');
  }
  // 强制回归集合：显式给的 --regression-task，加上这里登记的 Bug / Feat 任务自己的（清单还没写时不算，Feat 可以没有）
  const own = regressionTaskFor(task);
  const regressionTaskId = [...new Set([...(values['regression-task'] ?? []), ...(own && existsSync(join(root, regressionManifestPath(own))) ? [own] : [])])];
  // 分发器等这一声确认 runner 起来了（默认 75 秒）。生成计划的时间随改动大小涨——2026-12-22 实测 66 号那次两千多个文件的改动，
  // 计划在快的机器上要 45 秒、在 gj-pc 上要 100 秒上下——所以放在算计划之前先报；真正开跑时的「Runner started」照旧
  if (values.run && process.env.XW_VERIFY_RUN_ID) inform('Runner starting ' + process.env.XW_VERIFY_RUN_ID);
  const plan = await createPlan({
    root, base: values.base ?? task?.baseSha, head: values.head, taskId: task?.taskId,
    level: values.level, scopes: values.scope ?? [], only: values.only ?? [], coverage: values.coverage, regressionTaskId,
    ...(batchChanges && { changePaths: batchChanges.changePaths, incrementalBase: batchChanges.incrementalBase }),
  });
  let subset = null;
  const emit = (payload) => {
    const enriched = { ...payload, unregisteredWorktrees: strayWorktrees };
    if (machineOutput) console.log(JSON.stringify(enriched));
    else {
      console.log(verificationPlanLabel(plan));
      if (subset) console.log('Subset ' + subset.label + ' · ' + subset.tests.length + ' of ' + plan.tests.length + ' phases');
      for (const test of plan.tests) console.log('  ' + test.id + (test.files ? ' (' + test.files.length + ' files)' : ''));
      // 60 号 §8.2：动态视觉的增量选择和它落在哪些 runner 上（详细清单和估时见 npm run visual:plan）
      if (plan.dynamicVisual && !plan.dynamicVisual.stale) {
        const d = plan.dynamicVisual;
        const picked = d.runners.filter((runner) => runner.count > 0).map((runner) => `${runner.file} ${runner.count}`);
        console.log(`动态视觉 · ${d.outcome}（${d.reason}）· ${d.sampled ? d.caseCount + '/' + d.affectedCaseCount + ' case（专项抽样）' : d.caseCount + ' case'}${picked.length ? '：' + picked.join('、') : ''}`);
      }
      const changedPaths = new Set(plan.changedFiles.map(({ path }) => path));
      const summary = plan.impactReasons.filter(({ path }) => !path || changedPaths.has(path));
      for (const reason of summary.slice(0, 8)) console.log('  ' + (reason.path ? reason.path + ' · ' : '') + reason.reason);
      if (summary.length > 8) console.log('  ' + (summary.length - 8) + ' more selection reasons in --json');
      for (const block of plan.blocked) console.log('Blocked · ' + block);
      const deferred = plan.deferred.filter((entry) => entry.test && !entry.only).length;
      if (deferred) console.log('Quarantined (deferred, not a pass) · ' + deferred + ' tests');
      // --only：说清楚这份计划只验证了点名的域，筛掉的有多少（逐个文件见 --json 的 deferred）
      if (plan.only) console.log('Restricted (--only ' + plan.only.join(', ') + ') · ' + plan.deferred.filter((entry) => entry.only).length + ' test files outside these domains are not run; this is not evidence for the whole change');
      if (plan.regression?.mandatory.length) console.log('Mandatory regression · ' + plan.regression.mandatory.length + ' test(s) from ' + plan.regression.taskIds.join(', '));
      console.log('PC/phone frozen · ' + (plan.viewports.join(', ') || 'no browser selected'));
      if (includeQuarantined) console.log('Diagnostic run: quarantined tests included; this is not a completion gate');
      if (keepGoing) console.log('Baseline run: e2e keeps going after failures (no fail-fast); this is for measuring, not a completion gate');
      // --retry-failed：哪些是重跑的、哪些是从哪一轮复用来的（预览时是 payload.retry，跑完是 payload.reused）
      const retryInfo = payload.retry ?? payload.reused;
      if (retryInfo) {
        const from = payload.retry?.runId ?? payload.reused.from;
        console.log(`Retry · 重跑 ${retryInfo.again.length} 个部分${retryInfo.dependencies?.length ? `（带上依赖 ${retryInfo.dependencies.join('、')}）` : ''}，复用 ${(retryInfo.reused ?? retryInfo.parts).length} 个来自 ${from}`);
        for (const part of retryInfo.again) console.log(`  重跑  ${part.id}${part.files ? ' (' + part.files.length + ' files)' : ''}`);
        for (const part of retryInfo.reused ?? retryInfo.parts) console.log(`  复用  ${part.id}${part.files ? ' (' + part.files.length + ' files)' : ''}  ← ${from} · ${(part.machines ?? ['local']).map(machineName).join('、')}`);
      }
      if (payload.error) console.log('错误 · ' + payload.error);
      const timing = payload.timing;
      if (timing) {
        const workers = payload.concurrency?.workers;
        console.log(`时间 · 全程 ${secondsText(timing.wallMs)}${timing.queueWaitMs ? `（排队 ${secondsText(timing.queueWaitMs)}）` : ''} · 忙 ${secondsText(timing.busyMs)} · 闲 ${secondsText(timing.idleMs)}`
          + `${workers ? ` · 端到端并发 ${workers}（${payload.concurrency.source}）` : ''}${timing.isolatedRetries ? ` · ${timing.isolatedRetries} 个单元并行时没过、单独重跑过` : ''}${timing.reassigned ? ` · ${timing.reassigned} 个单元挪给了别的机器` : ''}`);
        for (const unit of timing.units.filter((item) => item.durationMs).sort((a, b) => b.durationMs - a.durationMs).slice(0, 5)) {
          const label = unit.kind === 'shard' ? `${unit.phase} · ${unit.file}#${unit.shardIndex}` : `${unit.phase} · ${unit.key.split('#')[1]}（${unit.files.length} 个文件）`;
          console.log(`  最长 ${secondsText(unit.durationMs)}  ${label}${unit.isolatedRetry ? ` · ${unit.isolatedRetry === 'passed-alone' ? '并行时没过、单独跑通过' : '单独跑也没过'}` : ''}`);
        }
      }
      if (payload.reportPath) console.log(payload.status + ' · ' + payload.reportPath);
      else if (payload.status !== 'planned') console.log(payload.status);
    }
  };
  if (plan.historical) throw new Error('Historical --head is available for planning only');
  const context = executionContext(root, plan);
  const preparing = process.env.XW_VERIFY_PREPARE === '1';
  const allowReuse = !preparing && !values.force && !includeQuarantined && !values.run && values['retry-failed'] === undefined;
  const expectedFingerprint = process.env.XW_VERIFY_WORKSPACE_FINGERPRINT;
  if (expectedFingerprint && expectedFingerprint !== plan.workspaceFingerprint) {
    emit({ status: 'stale', exitCode: 3, plan, error: 'Queued verification plan differs from current worktree content' });
    return 3;
  }
  // --retry-failed [<runId>|latest]：对照之前那一轮的报告，只重跑没过 / 没跑的部分，通过的部分从那一轮复用。
  // 防混用：两轮必须是同一份内容、同一套规则（结构、选测版本、强制集合、计划）、同一类环境，而且那一轮不是 stale，
  // 否则拒绝（退出码 2）并说明是哪一项对不上（evidence.mjs 的 retryMismatch）。绝不把不同代码版本的结果合成一份
  let retry = null;
  if (values['retry-failed'] !== undefined) {
    const earlier = readEarlierReport(plan, values['retry-failed']);
    const mismatch = retryMismatch(plan, context, earlier.report, { diagnostic: includeQuarantined });
    if (mismatch) {
      emit({ status: 'blocked', plan, error: mismatch.message, retryOf: earlier.runId, reportPath: earlier.path });
      return 2;
    }
    const parts = retryParts(plan, earlier.report);
    if (!parts.again.length) {
      // 那一轮该跑的都过了却没有记成通过（被挡、几台机器环境不一致之类）：没有可重跑的，照那一轮的结论报
      emit({ status: earlier.report.status, plan, reportPath: earlier.path, error: earlier.report.error ?? `那一轮（${earlier.runId}）没有要重跑的部分，状态却是 ${earlier.report.status}`, reused: { from: earlier.runId, parts: parts.reused, again: [] } });
      return earlier.report.exitCode ?? (earlier.report.status === 'passed' ? 0 : 2);
    }
    // 重跑端到端时，被依赖的 game-build 不用重跑也得跟着在同一个 runner 里先跑（端到端要用本次运行构建出来的产物）
    const dependencies = Object.entries(REQUIRES)
      .filter(([dependent]) => parts.again.some(({ id }) => id === dependent))
      .map(([, required]) => required)
      .filter((id) => plan.tests.some((phase) => phase.id === id) && !parts.again.some(({ id }) => id === id));
    retry = { runId: earlier.runId, path: earlier.path, report: earlier.report, ...parts, dependencies, work: retryWorkPlan(plan, parts, dependencies) };
  }
  const resume = allowReuse && !plan.blocked.length ? planVerificationReuse({ root, plan, context, directory: reportRoot(plan) }) : null;
  if (values['dry-run'] || plan.blocked.length) {
    emit({ status: plan.blocked.length ? 'blocked' : 'planned', plan, work: resume?.work, reuse: resume?.summary, retry: retry && { runId: retry.runId, again: retry.again, reused: retry.reused, dependencies: retry.dependencies },
      ...(preparing ? { envProbe: inspectMachineEnvironment(root) } : {}),
    });
    return plan.blocked.length ? 2 : 0;
  }
  // --run 只跑清单里列出的阶段（分发时每台机器跑一部分）：不复用也不保存整份计划的证据
  if (spec?.workspaceFingerprint !== undefined && spec.workspaceFingerprint !== plan.workspaceFingerprint) {
    emit({ status: 'stale', exitCode: 3, plan, error: '运行清单与当前工作区内容不一致' });
    return 3;
  }
  const captureHead = spec?.captureHead ?? process.env.XW_VERIFY_CAPTURE_HEAD ?? plan.headSha;
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(captureHead)) throw new Error('Invalid capture head in run spec');
  subset = spec ? selectRun(plan, spec) : null;
  if (retry) {
    // 重跑的部分就是这个 runner 的子集；被依赖的阶段（game-build）排在它前面的计划顺序里一起跑
    subset = { label: 'retry-failed ' + retry.runId, tests: retry.work.tests, skipped: plan.tests.filter(({ id }) => !retry.work.tests.some((test) => test.id === id)).map(({ id }) => id) };
    inform(`Retry ${retry.runId}: running ${retry.again.map(({ id, files }) => id + (files ? ` (${files.length} files)` : '')).join(', ')}; reusing ${retry.reused.length} passed part(s)`);
  }
  const rawTests = subset ? subset.tests : resume?.work.tests ?? plan.tests;
  // T28：直接跑整份计划 / --retry-failed 时不经过 selectRun，这里也把动态视觉 e2e 文件展开成独立分片工作单元
  const tests = rawTests.map((phase) => {
    if (phase.kind !== 'e2e' || !Array.isArray(phase.files) || phase.ordinaryFiles !== undefined) return phase;
    const split = phaseWorkUnits(phase, plan.dynamicVisual);
    if (!split.shards.length) return phase;
    return { ...phase, files: [...phase.files], ordinaryFiles: split.ordinaryFiles, shards: split.shards.map(publicShardDescriptor) };
  });
  // 本机受管执行（不再读取 tools/xw-remote/machine.json）：倍率/并发只由显式环境变量与调度策略决定
  const timeout = timeoutPolicy({
    spec, env: process.env, machineId: 'local',
  });
  const workerPolicy = resolveWorkerPolicy(process.env);
  const testConcurrency = DEFAULT_TEST_CONCURRENCY;
  if (process.env.E2E_REUSE_SERVER === '1' && plan.viewports.length) throw new Error('verify requires an isolated E2E server');
  const reused = allowReuse && !keepGoing ? readValidEvidence(root, plan) : undefined;
  if (reused) {
    emit({ status: 'reused', plan, ...reused });
    return 0;
  }
  const runId = (() => {
    const supplied = process.env.XW_VERIFY_RUN_ID?.trim();
    if (!supplied) return randomUUID();
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(supplied)) throw new Error('XW_VERIFY_RUN_ID must be a safe short id');
    return supplied;
  })();
  const reportsDir = reportRoot(plan);
  pruneReports(reportsDir, { exclude: [runId] });
  const runDir = join(reportsDir, runId);
  mkdirSync(runDir, { recursive: true });
  const reportPath = join(runDir, 'report.json');
  const startedAt = new Date().toISOString();
  const report = {
    schemaVersion: 1, runId, key: evidenceKey(plan, context), context, plan, startedAt,
    inputs: resume?.inputs ?? inputDigests(root, plan),
    ...(resume ? { reuse: resume.summary } : {}),
    // 45 号 §4.1：这份报告是哪台机器跑的（分发时清单里带过来；直接跑就是本机）。历史按「机器 × 文件」攒，靠它区分
    machineId: timeout.machineId,
    status: 'running', phases: [], unexpectedSkips: 0, queueWaitMs: null,
    subset: subset ? { label: subset.label, skipped: subset.skipped } : undefined,
    visualInspection: 'notPerformed', diagnostic: includeQuarantined,
    timeoutPolicy: timeoutReport(timeout),
    // 这台机器同时跑几个端到端工作单元、按什么定的；硬件只记核数和内存（时间统计和并发策略要对照）
    concurrency: workerPolicy,
    // 一批工具测试（node --test）在这台机器上同时跑几个文件；gj-pc 配得比默认低（见 machine.json 的 testConcurrency）
    testConcurrency,
    hardware: { cpus: availableParallelism(), totalMemMb: Math.round(totalmem() / 1048576), freeMemMbAtStart: Math.round(freemem() / 1048576) },
    ...(retry ? { retryOf: retry.runId } : {}),
  };
  const keyNow = () => evidenceKey({ ...plan, workspaceFingerprint: fingerprint(root) }, executionContext(root, plan));
  // 指纹 / 环境为什么和开始时不一样了：分开说是工作区变了（排队时被改了）还是环境变了（锁文件、.env、工具版本），只说查得到的事实
  const drift = ({ waitedMs = 0, stage = '各阶段跑完时' } = {}) => {
    const fingerprintNow = fingerprint(root);
    if (fingerprintNow !== plan.workspaceFingerprint) return describeDrift(root, plan, { waitedMs, stage, now: fingerprintNow });
    const contextNow = executionContext(root, plan);
    if (evidenceKey(plan, contextNow) !== report.key) {
      const field = ['tools', 'environment', 'localConfig', 'lockfiles', 'operatingSystem'].find((name) => JSON.stringify(contextNow[name]) !== JSON.stringify(context[name])) ?? '证据键';
      return `${stage}环境变了（${field}）：锁文件、.env、工具版本或环境变量和开始时不一样；这次的结果作废`;
    }
    return `${stage}证据键变了，原因查不出来；这次的结果作废`;
  };
  const recordCheckpoint = verificationCheckpoint(runDir, report, inform);
  const checkpointDrift = phase => drift() || (phase.kind === 'e2e' && report.buildFingerprint !== buildFingerprint(root));
  const execute = async ({ env, waitMs = 0, signal, token }) => {
    report.queueWaitMs = waitMs;
    if (keyNow() !== report.key) {
      report.status = 'stale';
      report.error = drift({ waitedMs: waitMs, stage: '开始跑各阶段之前' });
      return 3;
    }
    if (process.env.XW_VERIFY_RUN_ID && tests.length) inform('Runner started ' + runId);
    // 45 号 §2：拿到机器重任务租约之后才做孤儿扫描——只回收超过 24 小时、持有者和登记进程都确认已退出的运行目录，
    // 活跃的、确认不了的留着并计数。扫描本身失败不挡这一轮
    if (tests.some(({ id }) => id !== 'docs' && id !== 'skills')) {
      try {
        const orphans = await scanOrphans();
        // 「还新」的运行目录是正常现象（今天跑过的、正在跑的）；超过 24 小时却没回收的才需要人看一眼，原因和路径一起记下来
        report.orphans = {
          removed: orphans.removed.length, deferred: orphans.deferred, kept: orphans.kept.length,
          attention: orphans.kept.filter((item) => item.reason !== 'recent'),
        };
        if (orphans.removed.length || orphans.deferred.length || report.orphans.attention.length) {
          inform(`Orphan scan: removed ${orphans.removed.length}, kept ${orphans.kept.length}, deferred ${orphans.deferred.length}, needs attention ${report.orphans.attention.length}`);
        }
      } catch (error) {
        inform('Orphan scan skipped: ' + error.message);
      }
    }
    const runEnv = { ...env, ...compileThreadEnv(env), ...timeout.env, E2E_RUN_ID: runId };
    delete runEnv.E2E_REUSE_SERVER;
    // 60 号 §8.2 / §8.3：计划里有动态视觉清单时，把按 case 的选择文件写进运行目录、把稳定证据根
    // （<runDir>/dynamic/，审阅记录和复用都指着它）经环境变量交给 e2e。选择文件只有「按 case 选中、
    // 选中数 > 0」的 e2e runner 有条目；wholeFile 的冒烟规格和域规则整份选中的 spec 跑它们的全部 case。
    const dynamic = !plan.historical && plan.dynamicVisual && !plan.dynamicVisual.stale ? plan.dynamicVisual : null;
    if (dynamic) {
      if (!dvSelection) throw new Error('dynamic visual plan requires game-client/tests/dynamic-visual/selection.mjs');
      const { PLAN_ENV, ROOT_ENV, buildDynamicVisualPlan } = dvSelection;
      const artifactsRoot = join(runDir, 'dynamic');
      const planFile = join(runDir, 'dynamic-visual-plan.json');
      writeFileSync(planFile, JSON.stringify(buildDynamicVisualPlan({
        indexDigest: dynamic.indexDigest, runId, head: captureHead, workspaceFingerprint: plan.workspaceFingerprint,
        artifactsRoot, runners: dynamic.runners,
      }), null, 2) + '\n');
      runEnv[PLAN_ENV] = planFile;
      runEnv[ROOT_ENV] = artifactsRoot;
      report.dynamicVisual = {
        selection: {
          outcome: dynamic.outcome, reason: dynamic.reason, caseCount: dynamic.caseCount,
          sampled: !!dynamic.sampled, affectedCaseCount: dynamic.affectedCaseCount ?? dynamic.caseCount,
        },
        indexDigest: dynamic.indexDigest, artifactsRoot, planFile, specs: [],
      };
    }
    const specKeyOf = (file) => (dvSelection?.specKey ? dvSelection.specKey(file) : specKeyOfPath(file));
    // ── 工作单元（units.mjs / worker-policy.mjs，2026-12-18 快速收口 V3） ──
    // 端到端阶段不是一个一次到底的调用，而是一串互相隔离的工作单元：普通 spec 分成几批（batch），动态视觉一个分片一个单元（shard）。
    // 每个单元有自己的子运行目录、报告、runOwner、端口（服务端数据目录也按端口 / 运行归属分开），所以同一台机器可以同时跑几个。
    // 并发数 = worker-policy（显式 E2E_WORKERS > machine.json 里这台机器的 workers > 按硬件自动算）；Playwright 自己仍是单 worker。
    // 进度行 `Unit start|done|skip <键>` 是给分发器看的：它据此知道哪台机器手里还有没开始的单元，空闲时把长尾挪过去（distribute.mjs）。
    const concurrency = runEnv.E2E_PORT === undefined ? concurrencyForPhase({ kind: 'e2e' }, workerPolicy) : 1;
    // 长尾再分配：分发器把这台机器还没开始的单元写进 <runDir>/reassign.json 的 skip 里、挪到空闲机器上跑。
    // 每个单元开始前看一眼；这份文件只在修改时间变了的时候才重读，没有就当空集
    const reassignFile = join(runDir, 'reassign.json');
    let reassignStamp = null;
    let reassignedKeys = new Set();
    const reassigned = (key) => {
      try {
        const stamp = statSync(reassignFile).mtimeMs;
        // 先读完、读对了才记修改时间：文件正写到一半（JSON 还不完整）时沿用上一次的名单，下个单元开始前再读
        if (stamp !== reassignStamp) {
          const doc = JSON.parse(readFileSync(reassignFile, 'utf8'));
          reassignedKeys = new Set(doc?.runId === runId && Array.isArray(doc.skip) ? doc.skip.map(String) : []);
          reassignStamp = stamp;
        }
      } catch {
        // 还没有这个文件：名单是空的
      }
      return reassignedKeys.has(key);
    };
    const unitEntry = (unit, extra = {}) => ({
      key: unit.key, kind: unit.kind,
      ...(unit.kind === 'batch' ? { files: [...unit.files] } : { file: unit.shard.file, shardIndex: unit.shard.shardIndex }),
      startedAt: unit.startedAt ?? null, finishedAt: unit.finishedAt ?? null,
      concurrencyAtStart: unit.concurrencyAtStart ?? null,
      ...(unit.firstAttempt ? { firstAttempt: unit.firstAttempt } : {}),
      ...(unit.freeMbAtStart !== undefined ? { freeMbAtStart: unit.freeMbAtStart } : {}),
      ...extra,
    });
    const executePhase = async (phase) => {
      const shards = Array.isArray(phase.shards) ? phase.shards.map(publicShardDescriptor) : [];
      const ordinaryFiles = Array.isArray(phase.ordinaryFiles) ? phase.ordinaryFiles : (Array.isArray(phase.files) ? phase.files : []);
      let batches = Array.isArray(phase.batches) && phase.batches.length ? phase.batches.map((files) => [...files]) : null;
      if (!batches && phase.kind === 'e2e' && ordinaryFiles.length > 1) {
        // 没有分发器给的批次时按文件成本分批，长批先开始。
        // 以前只按并发数轮流分（本机并发 2 时 53 个端到端文件分成 27 + 26 两批），每批撞上一小时托管上限——2026-12-19 第 6 轮本机兜底
        // 两批各跑满 3600 秒被杀。小清单按并发数保底分够批数（每批约 目标/并发 秒），照样并行
        const target = Math.min(TARGET_UNIT_SECONDS, Math.max(1, Math.ceil(ordinaryFiles.length * FALLBACK_FILE_SECONDS / Math.max(1, concurrency))));
        const planned = planBatches(ordinaryFiles, { targetSeconds: target });
        if (planned.length > 1) batches = planned;
      }
      const units = [
        ...(ordinaryFiles.length ? (batches ?? [ordinaryFiles]).map((files, index) => ({ key: batchUnitKey(phase.id, index), kind: 'batch', index, files })) : []),
        ...shards.map((shard) => ({ key: shardUnitKey(phase.id, shard.file, shard.shardIndex), kind: 'shard', shard })),
      ];
      // 没有文件的阶段（docs、game-build……）和只有一个批次的阶段：和以前一样直接跑（工具测试也会按预计耗时分成几批，几批同时跑），
      // 日志、结果文件的位置不变（单个批次在运行目录根下）
      if (!units.length || (units.length === 1 && units[0].kind === 'batch')) {
        const singleFiles = units.length ? [...units[0].files] : phase.files;
        const singlePhase = { ...phase, ...(Array.isArray(singleFiles) ? { files: [...singleFiles] } : {}) };
        delete singlePhase.ordinaryFiles;
        delete singlePhase.shards;
        delete singlePhase.batches;
        const startedAt = new Date().toISOString();
        const outcome = await runPhase({
          root, phase: singlePhase, runDir, env: runEnv, signal, inform, managed: !!token, unitTimeouts: unitTimeoutArgs(timeout.scale), testConcurrency,
          managedTimeoutMs: managedPhaseTimeoutMs(singlePhase, { scale: timeout.scale, dynamicVisual: plan.dynamicVisual }),
        });
        const finishedAt = new Date().toISOString();
        if (phase.kind === 'e2e') report.e2ePort = outcome.startup[0]?.port;
        return {
          ...outcome,
          timing: { startedAt, finishedAt, wallMs: Date.parse(finishedAt) - Date.parse(startedAt), maxConcurrency: 1, isolatedRetries: 0, reassigned: 0 },
          ...(units.length ? { units: [{ key: units[0].key, kind: 'batch', files: [...units[0].files], startedAt, finishedAt, status: outcome.status, durationMs: outcome.durationMs, concurrencyAtStart: 1 }] } : {}),
        };
      }
      let mergeError = null;
      const shardEntries = [];
      const batchEntries = [];
      const captureSources = new Map();
      // 一个单元 = 一次独立调用：子运行目录、端口、runOwner 都是它自己的；单独重跑之前，第一次的日志和结果先改名留住
      const runUnit = async (unit) => {
        const shard = unit.shard ?? null;
        const files = shard ? [shard.file] : unit.files;
        const dir = shard ? shardRunDirFor(runDir, phase.id, specKeyOf(shard.file), shard.shardIndex) : batchRunDirFor(runDir, phase.id, unit.index);
        for (const name of ['game-e2e.log', 'game-e2e.json']) {
          const from = join(dir, name);
          if (existsSync(from)) renameSync(from, join(dir, name.replace(/(\.[a-z]+)$/, '.attempt1$1')));
        }
        // 同一个单元在同一个目录里再跑（没过以后单独重跑）时，上一次的动态视觉采集也要先挪开：采集 sink 拒绝覆盖
        // 「已存在但内容不同」的帧，旧目录留着会把重跑变成一连串 overwrite 拒绝、报出假的 frameCount（2026-12-19 第 6 轮本机）
        const staleCapture = join(dir, 'dynamic-root');
        if (existsSync(staleCapture)) {
          const archived = join(dir, 'dynamic-root.attempt1');
          rmSync(archived, { recursive: true, force: true });
          renameSync(staleCapture, archived);
        }
        mkdirSync(dir, { recursive: true });
        const owner = randomUUID();
        const overrides = { runDir: dir, owner, runId };
        const unitEnv = shard ? { ...runEnv, ...shardEnvOverrides(shard, overrides) } : { ...runEnv, ...batchEnvOverrides(overrides) };
        const unitPhase = { ...phase, files };
        delete unitPhase.ordinaryFiles;
        delete unitPhase.shards;
        delete unitPhase.batches;
        const timeoutMs = managedPhaseTimeoutMs(unitPhase, {
          scale: timeout.scale,
          ...(shard
            ? { dynamicVisual: { runners: [{ kind: 'e2e', file: shard.file, count: shard.caseHashes.length, wholeFile: false }] } }
            : { dynamicVisual: plan.dynamicVisual }),
        });
        const startedAt = new Date().toISOString();
        inform(`Unit budget ${unit.key} ${timeoutMs}`);
        // 这个单元开始时机器还剩多少可用内存（校准并发阈值用）
        unit.freeMbAtStart = Math.round(freemem() / 1048576);
        const outcome = await runPhase({
          root, phase: unitPhase, runDir: dir, env: unitEnv, signal, inform, managed: !!token, unitTimeouts: unitTimeoutArgs(timeout.scale), testConcurrency,
          managedTimeoutMs: timeoutMs,
        });
        const shared = { status: outcome.status, code: outcome.code, error: outcome.error, category: outcome.category, durationMs: outcome.durationMs, log: outcome.log, startedAt, artifactsDir: join(dir, 'playwright-artifacts'), port: outcome.startup[0]?.port, runOwner: owner };
        if (shard) {
          const tests = (outcome.tests ?? []).map((test) => ({ ...test, shardIndex: shard.shardIndex, shardFile: shard.file }));
          const shardRunOutcome = { ...outcome, tests, files: [shard.file] };
          const reportPath = join(dir, 'shard-report.json');
          try {
            writeReport(reportPath, {
              schemaVersion: 1, parentRunId: runId, phase: phase.id, shard, startedAt,
              status: outcome.status, code: outcome.code, error: outcome.error ?? null, durationMs: outcome.durationMs,
              tests, commands: outcome.commands ?? [], cleanupDeferred: outcome.cleanupDeferred ?? [],
            });
          } catch (error) {
            mergeError ??= 'cannot write shard report: ' + error.message;
          }
          shardEntries.push({ ...shard, ...shared, reportPath, dynamicRoot: join(dir, 'dynamic-root') });
          const captureDir = join(dir, 'dynamic-root', specKeyOf(shard.file));
          if (existsSync(captureDir)) {
            if (!captureSources.has(specKeyOf(shard.file))) captureSources.set(specKeyOf(shard.file), []);
            captureSources.get(specKeyOf(shard.file)).push(captureDir);
          }
          recordCheckpoint(phase, shardRunOutcome, { unit, artifactsRoot: join(dir, 'dynamic-root'), drift: () => checkpointDrift(phase) });
          return { outcome: shardRunOutcome, unit };
        }
        const reportPath = join(dir, 'batch-report.json');
        try {
          writeReport(reportPath, {
            schemaVersion: 1, parentRunId: runId, phase: phase.id, batchIndex: unit.index, files, startedAt,
            status: outcome.status, code: outcome.code, error: outcome.error ?? null, durationMs: outcome.durationMs,
            tests: outcome.tests ?? [], commands: outcome.commands ?? [], cleanupDeferred: outcome.cleanupDeferred ?? [],
          });
        } catch (error) {
          mergeError ??= 'cannot write batch report: ' + error.message;
        }
        batchEntries.push({ index: unit.index, files, ...shared, reportPath });
        const batchOutcome = { ...outcome, files };
        recordCheckpoint(phase, batchOutcome, { unit, artifactsRoot: join(dir, 'dynamic-root'), drift: () => checkpointDrift(phase) });
        return { outcome: batchOutcome, unit };
      };
      // 机器内并发、挪走的单元不再开始、没过的单元单独再跑一次：都在 units.mjs 的 runUnitPool 里（有自测）。这里只管一个单元怎么跑
      const { results } = await runUnitPool(units, {
        concurrency, inform, isReassigned: reassigned, label: phase.id,
        abort: () => (signal?.aborted ? signal.reason ?? new Error('Cancelled') : null),
        gate: concurrency > 1 ? createUnitGate() : null,
        run: async (unit) => (await runUnit(unit)).outcome,
      });
      const ran = units.filter((unit) => results.get(unit.key) && !results.get(unit.key).skipped);
      const skipped = units.filter((unit) => results.get(unit.key)?.skipped);
      const outcomes = ran.map((unit) => results.get(unit.key).outcome);
      if (captureSources.size) {
        if (!dvMerge) mergeError ??= 'dynamic visual capture merge module is not present in this checkout';
        else {
          for (const [specKey, dirs] of captureSources) {
            try {
              // Windows 上收尾 rename 会被杀毒 / 索引占着（2026-12-18 第四轮本机撞过一次）：只对这一类错误等一会儿再合并
              await mergeCaptureWithRetry(dvMerge.mergeCaptures, join(runDir, 'dynamic', specKey), dirs);
            } catch (error) {
              mergeError ??= `cannot merge dynamic visual capture for ${specKey}: ${error.message}`;
            }
          }
        }
      }
      // 这台机器的单元全部挪给了别的机器：这一段什么都没跑，也不算没过（合并时按别的机器的结果算）
      const code = mergeError ? 2 : !outcomes.length ? 0 : outcomes.some((outcome) => outcome.code === 2) ? 2 : outcomes.some((outcome) => outcome.code) ? 1 : 0;
      const errors = [...outcomes.map((outcome) => outcome.error).filter(Boolean), ...(mergeError ? [mergeError] : [])];
      const first = outcomes[0] ?? { ...phase, tests: [] };
      const last = outcomes[outcomes.length - 1];
      const errorText = errors.length ? errors.join('；') : undefined;
      const cleanupDeferred = outcomes.flatMap((outcome) => outcome.cleanupDeferred ?? []);
      const runs = ran.map((unit) => results.get(unit.key));
      const timestamps = runs.flatMap((entry) => [Date.parse(entry.unit.startedAt), Date.parse(entry.unit.finishedAt)]).filter(Number.isFinite);
      return {
        ...first,
        id: phase.id, kind: phase.kind,
        status: code === 0 ? 'passed' : 'failed', code, error: errorText,
        category: phaseCategory({ status: code === 0 ? 'passed' : 'failed', code, error: errorText, cleanupDeferred }),
        log: outcomes.find((outcome) => outcome.log && outcome.code)?.log ?? last?.log ?? outcomes.find((outcome) => outcome.log)?.log ?? null,
        commands: outcomes.flatMap((outcome) => outcome.commands ?? []),
        startup: outcomes.flatMap((outcome) => outcome.startup ?? []),
        // durationMs 一直是「机器时间」（各单元耗时之和：估时、历史样本按它算）；实际占用这台机器多久看 timing.wallMs
        durationMs: outcomes.reduce((sum, outcome) => sum + (outcome.durationMs ?? 0), 0),
        tests: outcomes.flatMap((outcome) => outcome.tests ?? []),
        unexpectedSkips: outcomes.reduce((sum, outcome) => sum + (outcome.unexpectedSkips ?? 0), 0),
        cleanupDeferred,
        files: [...new Set(ran.flatMap((unit) => (unit.kind === 'batch' ? unit.files : [unit.shard.file])))],
        shards: shardEntries,
        batches: batchEntries,
        units: [...ran, ...skipped].map((unit) => unitEntry(unit, {
          status: results.get(unit.key).skipped ? 'reassigned' : results.get(unit.key).outcome.status,
          durationMs: results.get(unit.key).skipped ? 0 : results.get(unit.key).outcome.durationMs,
          ...(unit.isolatedRetry ? { isolatedRetry: unit.isolatedRetry } : {}),
        })),
        timing: {
          startedAt: new Date(Math.min(...timestamps, Date.now())).toISOString(),
          finishedAt: new Date(Math.max(...timestamps, Date.now())).toISOString(),
          wallMs: timestamps.length ? Math.max(...timestamps) - Math.min(...timestamps) : 0,
          maxConcurrency: runs.reduce((most, entry) => Math.max(most, entry.unit.concurrencyAtStart ?? 1), ran.length ? 1 : 0),
          isolatedRetries: runs.filter((entry) => entry.unit.isolatedRetry).length,
          reassigned: skipped.length,
        },
        ...(skipped.length && !ran.length ? { reassigned: 'all units moved to other machines' } : {}),
      };
    };
    let statusCode = 0;
    for (const phase of tests) {
      if (signal?.aborted) throw signal.reason ?? new Error('Cancelled');
      const outcome = await executePhase(phase);
      report.phases.push(outcome);
      report.unexpectedSkips += outcome.unexpectedSkips;
      statusCode ||= outcome.code === 2 ? 2 : outcome.code ? 1 : 0;
      if (outcome.code === 0 && phase.id === 'game-build') report.buildFingerprint = buildFingerprint(root);
      if (phase.kind === 'e2e' && report.buildFingerprint !== buildFingerprint(root)) {
        report.status = 'stale';
        report.error = `${phase.id} 之后 game-client/dist 的构建指纹变了（${String(report.buildFingerprint).slice(0, 12)} → ${buildFingerprint(root).slice(0, 12)}）：端到端跑的可能不是本次构建出来的产物，这次的结果作废；跑端到端期间不要动 game-client/dist`;
        return 3;
      }
      recordCheckpoint(phase, outcome, {
        artifactsRoot: phase.kind === 'e2e' && !outcome.shards?.length ? report.dynamicVisual?.artifactsRoot : null,
        drift: () => checkpointDrift(phase),
      });
      if (statusCode && phase.kind === 'build' && outcome.code) break;
    }
    if (keyNow() !== report.key) {
      report.status = 'stale';
      report.error = drift();
      return 3;
    }
    // 60 号 §8.3：采集阶段结束就核对证据根里实际落下了什么（只看状态，哈希留给证据校验和 visual:review）
    if (dynamic) {
      const inheritedCaptures = (resume?.parts ?? []).flatMap(part => part.report.dynamicVisual?.specs ?? []);
      report.dynamicVisual.specs = [...collectDynamicCaptures(report.dynamicVisual.artifactsRoot, { light: true }), ...inheritedCaptures];
      report.visualInspection = aggregateVisualInspection(report.dynamicVisual.specs);
      if (resume && !statusCode && !keepGoing) {
        const problems = dynamicVisualCoverageProblems(plan, report.dynamicVisual.specs);
        if (problems.length) {
          report.status = 'blocked';
          report.error = problems.join('; ');
          return 2;
        }
      }
    }
    // 自动采集过了但视觉审阅没签全：这一轮整体不是「通过」而是 blocked（退出码 2）；证据留下（只差签收），
    // 签收之后同一内容再 verify 直接复用本轮采集，不重跑。诊断（--include-quarantined）和采基线（--keep-going）不设这道门禁
    if (!statusCode && !includeQuarantined && !keepGoing && isReviewPending(report.visualInspection)) {
      const pending = report.dynamicVisual.specs.filter((spec) => spec.reviewStatus !== 'complete');
      report.status = 'blocked';
      report.error = `动态视觉采集已通过，但视觉审阅未签全（${report.visualInspection}）：${pending.map((spec) => `${spec.specKey} 是 ${spec.reviewStatus}`).join('；')}。`
        + `审阅并签收（${pending.map((spec) => `npm run visual:review -- --report "${spec.dir}"`).join('；')}）后重新 verify，复用本轮采集`;
      return 2;
    }
    if (!statusCode && !includeQuarantined && !keepGoing && report.visualInspection === 'failed') {
      const broken = report.dynamicVisual.specs.filter((spec) => spec.reviewStatus === 'failed' || spec.reviewStatus === 'unreadable');
      report.status = 'blocked';
      report.error = `动态视觉证据不完整：${broken.map((spec) => `${spec.specKey}（${spec.reviewStatus}${spec.problems.length ? '：' + spec.problems[0] : ''}）`).join('；')}`;
      return 2;
    }
    // 46 号 §8.3「报告缺该 case」：阶段说自己通过了，报告里却没有强制回归文件的任何一条结果，这一份就不完整，不能当证据；
    // 分布式分片（subset 非空）只检查分给本分片的强制回归文件，整份合并结果由 aggregate.mjs 再做全量核对
    const lacking = missingMandatory(plan, report.phases, { subset: !!subset || !!resume });
    if (!statusCode && lacking.length) {
      report.status = 'blocked';
      report.error = 'The report has no results for mandatory regression tests: ' + lacking.join('; ');
      return 2;
    }
    report.status = statusCode === 2 ? 'blocked' : statusCode ? 'failed' : 'passed';
    return statusCode;
  };

  let code;
  try {
    const heavy = tests.some(({ id }) => id !== 'docs' && id !== 'skills');
    // 上一轮被提前结束（中断、跨机早退）时留下的重任务租约：先按手动回收的同一条规则收回（recoverDeadLease），否则这一轮一启动就被挡住。
    // 登记的进程只要有一个还活着或确认不了，就收不回；withHeavyLease 排队时自己也会收回死租约（onRecovered），活的不碰并点名
    if (heavy) {
      const recovered = await recoverLocalLease({ status: queueStatus });
      if (recovered) inform(recovered);
    }
    code = heavy
      ? await withHeavyLease(execute, {
        taskId: task?.taskId, priority: task?.priority, onQueued: () => inform('Queued for the machine test slot'),
        onRecovered: ({ token, taskId: holder, confirmedDead }) => inform(`recovered the heavy-task lease left by a stopped run (token ${token}${holder ? ', task ' + holder : ''}, pids ${confirmedDead.join(', ')})`),
      })
      : await execute({ env: process.env });
  } catch (error) {
    report.status = 'blocked';
    report.error = error.message + (/Lease|heavy resource|Queue request/i.test(error.message) ? '；看谁占着：node tools/agent/cli.mjs queue' : '');
    code = 2;
  }
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.parse(report.finishedAt) - Date.parse(startedAt);
  if ((retry || resume) && code !== 3) {
    // 复用的部分并进来，合成整个计划的结论。门禁照常：强制用例齐不齐、有没有没跑的阶段（mergeReports），环境是不是一类（retryMismatch 已经核对过）
    const inherited = retry ? reusedParts(retry.report, retry.reused) : resume.parts;
    const merged = mergeReports(plan, [{ machine: 'local', report: { ...report, context } }, ...inherited]);
    report.phases = merged.phases;
    report.notExecuted = merged.notExecuted;
    report.unexpectedSkips = merged.unexpectedSkips;
    if (retry) report.reused = { from: retry.runId, parts: retry.reused, dependencies: retry.dependencies, again: retry.again };
    code = Math.max(code, merged.statusCode);
    report.status = code === 2 ? 'blocked' : code ? 'failed' : 'passed';
    if (code === 2 && !report.error) {
      report.error = merged.missingMandatory.length ? 'The report has no results for mandatory regression tests: ' + merged.missingMandatory.join('; ')
        : merged.notExecuted.length ? 'Phases not executed: ' + merged.notExecuted.join(', ') : 'The merged result is blocked';
    }
  }
  report.exitCode = code;
  const metrics = report.phases.flatMap((phase) => phase.commands.map((command) => command.metrics)).filter(Boolean);
  report.resourceUsage = metrics.length ? {
    cpuUserMs: metrics.reduce((total, item) => total + item.cpuUserMs, 0),
    cpuKernelMs: metrics.reduce((total, item) => total + item.cpuKernelMs, 0),
    peakCommittedBytes: Math.max(...metrics.map((item) => item.peakCommittedBytes)),
    measuredJobs: metrics.length,
  } : null;
  if (!retry && !resume) report.notExecuted = tests.filter(({ id }) => !report.phases.some((phase) => phase.id === id)).map(({ id }) => id);
  report.cleanupDeferred = report.phases.flatMap((phase) => phase.cleanupDeferred ?? []);
  report.slowestTests = report.phases.flatMap((phase) => phase.tests)
    .filter((test) => test.durationMs !== null)
    .sort((a, b) => b.durationMs - a.durationMs).slice(0, 8)
    .map(({ id, status, durationMs, machine }) => ({ id, status, durationMs, ...(machine ? { machine } : {}) }));
  // 时间线（timing.mjs）：这一段排队、忙、闲各多久，哪些单元最长，有没有单独重跑 / 被挪走的单元
  report.timing = timingSummary(report);
  writeReport(reportPath, report);
  // 诊断运行就算全过也不留证据；只跑清单里一部分的运行也不留（合成的那一份才留），见 aggregate.mjs 的 savesEvidence。
  // --retry-failed 合成后是整个计划的结论，全绿才留，之后同样的内容再 verify 直接复用。
  // 60 号 §8.3：采集全绿、只差视觉签收（blocked + visualInspection 是 capturePassed / reviewPending）也留证据——
  // 它不是「完整通过证据」：readEvidenceDetail 读它时会重新核对审阅已签全，没签全读不出
  if (savesEvidence(code, { includeQuarantined, subset: !!subset && !retry, reviewPending: isReviewPending(report.visualInspection) })) saveEvidence(plan, context, reportPath);
  emit({ ...report, reportPath });
  return code;
}

import { resolve } from 'node:path';
const invokedDirectly = process.argv[1] && resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (invokedDirectly) {
  try {
    process.exitCode = await main();
  } catch (error) {
    if (machineOutput) console.log(JSON.stringify({ status: 'blocked', error: error.message }));
    else console.error('Verification blocked: ' + error.message);
    process.exitCode = 2;
  }
}
