/**
 * 本机验证入口：`npm run verify` 与 `npm run verify:plan` 走这里。
 *
 * 2026-12-26 收口（用户硬约束）：测试只保留两类——「本机受管测试」与「TestHub 多机测试」。
 * - 本入口只做本机验证：计划（createPlan）→ 30 分钟任务预算与待回归登记 → 测试建议 testAdvice → 直接委托本机 runner.mjs 执行。
 * - 不再做任何 SSH/远端测试服分发（tools/xw-remote、rsh.py、remote.ps1、host-orchestrator 等已删除）。
 * - 多机测试统一走 TestHub：node test-hub/cli.mjs submit --repo xiaowang --branch <已推送分支> --test <用例路径或@token>。
 *
 * 导出 main({ args, cwd, onPreflight }) 与 processHooks 供 jobs.mjs 预检与工具测试使用。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readTaskForWorkspace, unregisteredWorktrees } from '../agent/tasks.mjs';
import { retryParts, retryWorkPlan } from './aggregate.mjs';
import { executionContext, readEarlierReport, readValidEvidence, reportRoot, retryMismatch } from './evidence.mjs';
import { defaultSeconds, estimatePhases, readHistory, sampleSignature } from './estimate.mjs';
import { fingerprint, git, presentWorkspaceFiles } from './git.mjs';
import { planVerificationReuse } from './resume.mjs';
import { createPlan } from './impact.mjs';
import { formatTestAdvice, newAdvicePaths, testAdvice } from './module-tests.mjs';
import { validateVerificationOptions, verificationPlanLabel } from './verify-options.mjs';
import { REQUIRES } from './split.mjs';
import { estimateTaskBudget, pendingBatch, pendingRegressions } from './task-budget.mjs';
import { regressionManifestPath, regressionTaskFor } from './regression-gate.mjs';
import { normalizeVerifyRequest } from './scheduler-policy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const runnerEntry = join(here, 'runner.mjs');
const secondsText = (s) => `${Math.round(Number(s) || 0)}s`;

/** 测试替换子进程起点的钩子（preflight/deferred 分支绝不会触发子进程）。 */
export const processHooks = { spawn: null };

function spawnRunner(childArgs, { cwd, env }) {
  if (processHooks.spawn) {
    return Promise.resolve(processHooks.spawn(process.execPath, childArgs, { cwd, env, onLine: null }))
      .then((res) => (res && typeof res.then === 'function' ? res : res?.promise ?? res));
  }
  return new Promise((done) => {
    let child = null;
    let settled = false;
    let stdout = '';
    let stderrTail = '';
    try {
      child = spawn(process.execPath, childArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      done({ code: 2, stdout: '', stderr: String(error?.message ?? error) });
      return;
    }
    const finish = (value) => {
      if (settled) return;
      settled = true;
      done(value);
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => {
      // 实时透传到本入口 stderr：verify:job supervisor 的进度轮询读取本入口 stderr
      process.stderr.write(chunk);
      stderrTail = (stderrTail + chunk).slice(-4000);
    });
    child.on('error', (error) => finish({ code: 2, stdout, stderr: String(error?.message ?? error) }));
    child.on('close', (code) => finish({ code, stdout, stderr: stderrTail }));
  });
}

function parseRunnerJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { /* 尝试最后一个对象块 */ }
  const start = raw.lastIndexOf('\n{');
  if (start >= 0) {
    try { return JSON.parse(raw.slice(start + 1)); } catch { /* ignore */ }
  }
  return null;
}

export async function main({ args = process.argv.slice(2), cwd = process.cwd(), onPreflight = null } = {}) {
  const argv = [...args];
  const retryAt = argv.indexOf('--retry-failed');
  if (retryAt >= 0 && (argv[retryAt + 1] === undefined || argv[retryAt + 1].startsWith('-'))) argv.splice(retryAt + 1, 0, 'latest');
  // 只声明本机参数：--remote-only / --ratio / --machines / --check-machine / --inject / --remote-idle 一律按未知选项拒绝（退出码 2）。
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: 'string' }, head: { type: 'string' }, scope: { type: 'string', multiple: true },
      only: { type: 'string', multiple: true },
      level: { type: 'string' }, coverage: { type: 'string' }, 'allow-full': { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      force: { type: 'boolean' }, json: { type: 'boolean' },
      'include-quarantined': { type: 'boolean' }, 'keep-going': { type: 'boolean' }, 'local-only': { type: 'boolean' },
      'regression-task': { type: 'string', multiple: true },
      'retry-failed': { type: 'string' },
      reuse: { type: 'boolean' },
    },
  });
  const machineOutput = !!values.json;
  const includeQuarantined = !!values['include-quarantined'];
  const keepGoing = !!values['keep-going'];
  validateVerificationOptions({
    level: values.level, scopes: values.scope, only: values.only, coverage: values.coverage,
    allowFull: values['allow-full'], dryRun: values['dry-run'],
  });
  normalizeVerifyRequest({ argv: args, dryRun: !!values['dry-run'], allowExtraFlags: ['--json', '--dry-run'] });
  if (values['retry-failed'] !== undefined && values.force) {
    throw new Error('--retry-failed and --force exclude each other: --force reruns the selected plan');
  }
  const allowReuse = !values.force && !includeQuarantined && values['retry-failed'] === undefined;
  if (values.reuse && !allowReuse) throw new Error('--reuse 不能和 --force / --include-quarantined / --retry-failed 同时用');

  const mode = 'local';
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  const task = await readTaskForWorkspace(root);
  const strayWorktrees = await unregisteredWorktrees(root);
  if (strayWorktrees.length) console.error('Warning: unregistered worktree(s): ' + strayWorktrees.join(', '));
  if (task && values.base) {
    const explicit = git(root, ['rev-parse', '--verify', values.base + '^{commit}']).trim();
    if (explicit !== task.baseSha) throw new Error('Explicit base differs from the registered task base');
  }

  const own = regressionTaskFor(task);
  const candidateTaskId = process.env.XW_VERIFY_CANDIDATE_TASK;
  const diagnostic = !!(values.base || values.head || values.only?.length || values.scope?.some((scope) => scope !== 'all')
    || includeQuarantined || keepGoing || values['regression-task']?.length);
  const full = !!values['allow-full'] && (Number(String(values.level).replace(/^T/i, '')) === 4 || values.scope?.includes('all'));
  const batch = !candidateTaskId && !diagnostic && (values.coverage === 'domain' || full)
    ? await pendingBatch(root, task?.baseSha) : null;
  const regressionTaskId = [...new Set([...(values['regression-task'] ?? []), ...[own, ...(batch?.taskIds ?? [])]
    .filter((id) => id && existsSync(join(root, regressionManifestPath(id))))])];
  const planInput = {
    root, base: batch?.base ?? values.base ?? task?.baseSha, head: values.head, taskId: task?.taskId,
    level: values.level, scopes: values.scope ?? [], only: values.only ?? [], coverage: values.coverage, regressionTaskId,
    ...(batch && { changePaths: batch.changePaths, incrementalBase: batch.incrementalBase }),
  };
  const plan = await createPlan(planInput);
  if (batch?.fingerprint && plan.workspaceFingerprint !== batch.fingerprint) throw new Error('Worktree contents changed while planning pending regression');
  if (batch) plan.batchChanges = { changePaths: batch.changePaths, incrementalBase: batch.incrementalBase };
  const manual = values.coverage === 'domain' || (plan.level === 'T4' && !!values['allow-full']);
  let budget = null;
  let pending = await pendingRegressions(plan);
  const planArgs = [
    ...(values.scope ?? []).flatMap((scope) => ['--scope', scope]), ...(values.level === undefined ? [] : ['--level', values.level]),
    ...(values.only ?? []).flatMap((domain) => ['--only', domain]),
    ...(values.coverage === undefined ? [] : ['--coverage', values.coverage]),
    ...(values['allow-full'] ? ['--allow-full'] : []),
    ...regressionTaskId.flatMap((id) => ['--regression-task', id]),
  ];

  let retry = null;
  let work = plan;
  const reportsDir = reportRoot(plan);

  const hints = [];
  const emit = (payload) => {
    const budgetFields = { taskBudget: budget ?? null, pendingRegression: pending };
    if (onPreflight) {
      onPreflight({ ...payload, ...budgetFields });
      return;
    }
    if (machineOutput) {
      console.log(JSON.stringify({ ...payload, ...budgetFields, unregisteredWorktrees: strayWorktrees }));
      return;
    }
    console.log(verificationPlanLabel(plan));
    if (budget) console.log(`单机参考耗时 ≈ ${secondsText(budget.estimatedSeconds)}${budget.manual ? '（手动回归）' : '（任务上限 30 分钟）'}`);
    console.log(`待回归 · ${pending.count} 批${pending.currentSnapshotPending ? '（含当前快照）' : ''}`);
    for (const test of plan.tests) {
      const again = payload.retry?.again.find(({ id }) => id === test.id);
      const mark = !payload.retry ? '' : again ? ` · 重跑${test.files && again.files?.length !== test.files.length ? `（${again.files.length} 个文件）` : ''}` : ` · 复用自 ${payload.retry.runId.slice(0, 8)}`;
      console.log('  ' + test.id + (test.files ? ' (' + test.files.length + ' files)' : '') + mark);
    }
    if (payload.testAdvice?.unavailable) console.log('测试建议 · ' + payload.testAdvice.unavailable);
    else if (payload.testAdvice) for (const line of formatTestAdvice(payload.testAdvice)) console.log(line);
    for (const block of plan.blocked ?? []) console.log('Blocked · ' + block);
    if (payload.error) console.log('错误 · ' + payload.error);
    if (payload.status === 'planned') for (const hint of hints) console.log('注意 · ' + hint);
    if (payload.status === 'planned') {
      console.log('执行方式 · 本机受管运行（runner.mjs · 多机测试请走 TestHub：node test-hub/cli.mjs submit）');
      if (payload.retry) {
        console.log(`Retry · 重跑 ${payload.retry.again.length} 个部分${payload.retry.dependencies.length ? `（先带上依赖 ${payload.retry.dependencies.join('、')}）` : ''}，复用 ${payload.retry.reused.length} 个通过的部分，来自 ${payload.retry.runId}`);
        for (const part of payload.retry.reused) console.log(`  复用  ${part.id}${part.files ? ' (' + part.files.length + ' files)' : ''}  ← ${payload.retry.runId.slice(0, 8)}`);
      }
      if (payload.reuse) {
        const sources = payload.reuse.sources ?? [];
        console.log(`复用 · 端到端 ${payload.reuse.files} 个文件、${payload.reuse.shards} 个分片不重跑（输入和之前通过了的那一轮相同）：`
          + sources.map((source) => `${source.runId.slice(0, 8)}（${source.status}，${source.files} 个文件 / ${source.shards} 个分片）`).join('、'));
      }
    } else {
      console.log(payload.status + (payload.reportPath ? ' · ' + payload.reportPath : ''));
    }
  };

  const expectedFingerprint = process.env.XW_VERIFY_WORKSPACE_FINGERPRINT;
  if (expectedFingerprint && expectedFingerprint !== plan.workspaceFingerprint) {
    emit({ status: 'stale', exitCode: 3, plan, error: 'Queued verification plan differs from current worktree content' });
    return 3;
  }

  let initialContext;
  const preflightContext = () => initialContext ??= executionContext(root, plan);
  if (values['retry-failed'] !== undefined) {
    let earlier;
    try {
      earlier = readEarlierReport(plan, values['retry-failed']);
    } catch (error) {
      emit({ status: 'blocked', plan, error: error.message });
      return 2;
    }
    const mismatch = retryMismatch(plan, preflightContext(), earlier.report, { diagnostic: includeQuarantined });
    if (mismatch) {
      emit({ status: 'blocked', plan, error: mismatch.message, retryOf: earlier.runId, reportPath: earlier.path });
      return 2;
    }
    const parts = retryParts(plan, earlier.report);
    if (!parts.again.length) {
      emit({ status: earlier.report.status, plan, reportPath: earlier.path, error: earlier.report.error ?? `那一轮（${earlier.runId}）没有要重跑的部分，状态却是 ${earlier.report.status}`, reused: { from: earlier.runId, parts: parts.reused, again: [] } });
      return earlier.report.exitCode ?? (earlier.report.status === 'passed' ? 0 : 2);
    }
    const dependencies = Object.entries(REQUIRES)
      .filter(([dependent]) => parts.again.some(({ id }) => id === dependent))
      .map(([, required]) => required)
      .filter((id) => plan.tests.some((phase) => phase.id === id) && !parts.again.some(({ id }) => id === id));
    retry = { runId: earlier.runId, path: earlier.path, report: earlier.report, ...parts, dependencies, work: retryWorkPlan(plan, parts, dependencies) };
    work = retry.work;
  }

  const localHistory = readHistory(reportsDir, 10);
  let reuse = null;
  if (allowReuse && !plan.historical && !plan.blocked.length) {
    reuse = planVerificationReuse({ root, plan, context: preflightContext(), directory: reportsDir });
    if (reuse) work = reuse.work;
  }
  const e2eIds = new Set(work.tests.filter(({ kind }) => kind === 'e2e').map(({ id }) => id));
  const signature = localHistory.some((sample) => sample.signature && e2eIds.has(sample.id))
    ? sampleSignature({ context: preflightContext() }) : null;
  budget = estimateTaskBudget(work, localHistory, manual, { signature });
  if (!values['dry-run'] && plan.historical) throw new Error('Historical --head is available for planning only');
  const reusedBeforeDispatch = budget.deferred && allowReuse && !keepGoing && !plan.blocked.length
    ? readValidEvidence(root, plan) : null;
  if (reusedBeforeDispatch) budget = { ...budget, estimatedSeconds: 0, deferred: false };
  const canRegister = !values['dry-run'] && !manual && (!diagnostic || candidateTaskId) && !plan.blocked.length && plan.changedFiles.length;
  const registerAfterPass = canRegister && !candidateTaskId && plan.needsWiderRegression;
  const updateAfterPass = async () => {
    if (batch) pending = await pendingRegressions(plan, { batch });
    else if (registerAfterPass) pending = await pendingRegressions(plan, { add: true });
  };
  if (canRegister && budget.deferred) {
    const pendingPlan = candidateTaskId ? { ...plan, taskId: candidateTaskId } : plan;
    pending = await pendingRegressions(pendingPlan, { add: true });
  }
  if (reusedBeforeDispatch && !values['dry-run'] && !onPreflight) {
    await updateAfterPass();
    emit({ status: 'reused', plan, ...reusedBeforeDispatch });
    return 0;
  }
  if (onPreflight || (!values['dry-run'] && !plan.blocked.length && budget.deferred)) {
    const status = plan.blocked.length ? 'blocked' : !values['dry-run'] && budget.deferred ? 'deferred' : 'planned';
    const error = plan.blocked.length ? plan.blocked.join('；') : status === 'deferred'
      ? `预计 ${budget.estimatedSeconds} 秒，超过任务验证上限 30 分钟。${canRegister ? '已登记待回归，' : ''}未启动测试。手动回归可显式使用 --coverage domain。`
      : undefined;
    emit({ status, plan: work, fullPlan: plan, error });
    return status === 'planned' ? 0 : 2;
  }

  // 本机长测试/E2E 自动转入本机受管 supervisor（jobs.mjs），supervisor 内部子进程带 XW_VERIFY_MANAGED_CHILD 防递归
  if (!values['dry-run'] && !onPreflight && !machineOutput && !plan.blocked.length
    && !process.env.XW_VERIFY_MANAGED_CHILD && !process.env.XW_JOBS_JOB_ID) {
    const heavyByEstimate = Number(budget?.estimatedSeconds) >= 120;
    const heavyByShape = work.tests.some((p) => p.kind === 'e2e') || (plan.dynamicVisual?.runners ?? []).some((r) => Number(r.count) > 0);
    if (heavyByEstimate || heavyByShape) {
      const { startJob } = await import('./jobs.mjs');
      const started = await startJob({ root, argv });
      if (started.preflight) {
        emit({ status: started.preflight.status, plan: started.preflight.plan, error: started.preflight.error });
        return started.exitCode ?? 2;
      }
      const st = started.state;
      console.log('已提交到本机受管测试任务 · ' + (started.deduplicated ? '接管同输入进行中的任务' : '新建任务'));
      console.log('jobId · ' + st.jobId + '  runId · ' + st.runId);
      console.log('状态 · ' + st.status + (st.reason ? '（' + st.reason + '）' : ''));
      console.log('报告位置 · ' + st.reportPath);
      console.log('等待命令 · node tools/testing/jobs.mjs wait ' + st.jobId);
      return 0;
    }
  }

  if (retry) {
    hints.push(`--retry-failed：只重跑 ${retry.again.map(({ id, files, shards }) => id + (files ? `（${files.length} 个文件）` : '') + (shards ? `（${shards.length} 个分片）` : '')).join('、')}，通过的部分从 ${retry.runId} 复用`);
  }

  if (values['dry-run'] || plan.blocked.length) {
    const localEstimates = estimatePhases(work.tests, localHistory, defaultSeconds, { dynamicVisual: work.dynamicVisual });
    void localEstimates;
    if (budget.deferred) hints.push('超过 30 分钟。任务验证会登记待回归，不会直接分配执行。');
    else if (Number(budget?.estimatedSeconds) >= 120 || work.tests.some((t) => t.kind === 'e2e')) {
      hints.push(`预估约 ${Math.round(Number(budget?.estimatedSeconds) || 0)} 秒：长测试/E2E 默认转本机持久化受管任务 npm run verify:job -- start -- <原参数>；多机回归请提交 TestHub`);
    }
    let advice;
    if (values['dry-run']) {
      if (plan.historical) advice = { domains: [], unmappedPaths: [], unavailable: '历史版本预演不读取当前工作区的测试源码' };
      else {
        try {
          advice = testAdvice({
            root,
            files: presentWorkspaceFiles(root),
            paths: plan.changedFiles.flatMap(({ path, oldPath }) => oldPath ? [oldPath, path] : [path]),
            newPaths: newAdvicePaths(plan.changedFiles),
            checkPlannedPaths: false,
            selectedFiles: plan.tests.flatMap(({ files = [] }) => files),
            changedTests: plan.changedFiles.map(({ path }) => path),
          });
        } catch {
          advice = { domains: [], unmappedPaths: [], unavailable: '暂时无法读取测试建议' };
        }
      }
    }
    emit({
      status: plan.blocked.length ? 'blocked' : 'planned',
      plan: work, fullPlan: plan,
      retry: retry && { runId: retry.runId, again: retry.again, reused: retry.reused, dependencies: retry.dependencies },
      reuse: reuse && reuse.summary,
      hints, ...(advice && { testAdvice: advice }),
    });
    return plan.blocked.length ? 2 : 0;
  }

  if (process.env.E2E_REUSE_SERVER === '1' && plan.viewports.length) throw new Error('verify requires an isolated E2E server');
  const runId = (() => {
    const supplied = process.env.XW_VERIFY_RUN_ID?.trim();
    if (!supplied) return randomUUID();
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(supplied)) throw new Error('XW_VERIFY_RUN_ID must be a safe short id');
    return supplied;
  })();
  const expectedReportPath = join(reportsDir, runId, 'report.json');

  const runnerArgs = [
    runnerEntry, '--json',
    ...(planInput.base !== undefined && planInput.base !== null ? ['--base', String(planInput.base)] : []),
    ...planArgs,
    ...(includeQuarantined ? ['--include-quarantined'] : []),
    ...(keepGoing ? ['--keep-going'] : []),
    ...(values.force ? ['--force'] : []),
    ...(values['retry-failed'] !== undefined ? ['--retry-failed', String(values['retry-failed'])] : []),
  ];
  const childEnv = {
    ...process.env,
    XW_VERIFY_RUN_ID: runId,
    XW_VERIFY_WORKSPACE_FINGERPRINT: plan.workspaceFingerprint,
  };
  delete childEnv.XW_VERIFY_BATCH_CHANGES;
  let batchDir = null;
  if (batch) {
    batchDir = mkdtempSync(join(tmpdir(), 'xw-verify-batch-'));
    const batchFile = join(batchDir, 'batch.json');
    writeFileSync(batchFile, JSON.stringify({ changePaths: batch.changePaths, incrementalBase: batch.incrementalBase }), 'utf8');
    childEnv.XW_VERIFY_BATCH_CHANGES = batchFile;
  }

  let res;
  try {
    res = await spawnRunner(runnerArgs, { cwd: root, env: childEnv });
  } finally {
    if (batchDir) { try { rmSync(batchDir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }

  let report = parseRunnerJson(res?.stdout);
  if (!report && existsSync(expectedReportPath)) {
    try { report = JSON.parse(readFileSync(expectedReportPath, 'utf8')); } catch { /* ignore */ }
  }
  if (!report) {
    report = {
      status: res?.code === 0 ? 'blocked' : 'blocked',
      exitCode: res?.code || 2,
      plan, error: `runner.mjs 未输出有效报告（exit=${res?.code ?? 'unknown'}）：${String(res?.stderr || '').slice(-600)}`,
    };
    emit({ ...report });
    return report.exitCode;
  }
  if (!report.reportPath && existsSync(expectedReportPath)) report.reportPath = expectedReportPath;
  if (!includeQuarantined && report.status === 'passed' && !report.unexpectedSkips && !report.notExecuted?.length
    && report.plan?.workspaceFingerprint === plan.workspaceFingerprint
    && fingerprint(root) === plan.workspaceFingerprint) {
    await updateAfterPass();
  }
  emit({ ...report, reportPath: report.reportPath ?? (existsSync(expectedReportPath) ? expectedReportPath : undefined) });
  return Number.isInteger(report.exitCode) ? report.exitCode : (Number.isInteger(res?.code) ? res.code : 2);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (invokedDirectly) {
  try {
    process.exitCode = await main();
  } catch (error) {
    if (process.argv.includes('--json')) console.log(JSON.stringify({ status: 'blocked', error: String(error?.message ?? error) }));
    else console.error('Verification blocked: ' + String(error?.message ?? error));
    process.exitCode = 2;
  }
}
