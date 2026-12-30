/**
 * WF03/WF04：持久化受管测试任务（verify:job）与事件通知的自测（J01–J11；J12 宿主能力另见 docs/game/reports/PLAN-50-60-DS-EVIDENCE.md）。
 * 先纯函数/假进程自测，再加一个真实 detached Windows 任务；不运行 803 case 动态视觉矩阵。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JOB_SCHEMA_VERSION, MANAGED_JOB_THRESHOLD_SECONDS, SUMMARY_MAX_BYTES, SUMMARY_MAX_LINES, boundedSummary, buildJobSummary, cancelJob, classifyOutcome,
  consumeJobEvents, emitJobEvent, jobPaths, jobsRootFor, listJobs, parseVerifyArgs, readEvents, readJobState, reconcileJob,
  shouldUseManagedJob, startJob, superviseJob, waitForJob,
} from '../jobs.mjs';
import { withHeavyLease } from '../../agent/resources.mjs';
import { owner, readJson, writeJson } from '../../agent/state.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const jobsCli = resolve(here, '..', 'jobs.mjs');
const repoRoot = resolve(here, '..', '..', '..');

const stateModuleUrl = new URL('../../agent/state.mjs', import.meta.url).href;

const FIXTURE = `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoContext } from ${JSON.stringify(stateModuleUrl)};
const root = process.cwd();
const runtimeRoot = repoContext(root).runtime;
const runId = process.env.XW_VERIFY_RUN_ID;
const jobId = process.env.XW_JOBS_JOB_ID;
const scenario = process.env.XW_TEST_SCENARIO || 'pass';
const jobDir = join(runtimeRoot, 'jobs', jobId);
const state = JSON.parse(readFileSync(join(jobDir, 'state.json'), 'utf8'));
const argv = process.argv.slice(2);
const scopeIndex = argv.indexOf('--scope');
const scope = scopeIndex >= 0 ? argv[scopeIndex + 1] : '';
const trace = process.env.XW_TEST_TRACE;
const traceLine = (kind) => { if (trace) appendFileSync(trace, JSON.stringify({ jobId, runId, scope, pid: process.pid, kind, at: Date.now() }) + '\\n'); };
if (process.env.XW_TEST_ARGV_FILE) writeFileSync(process.env.XW_TEST_ARGV_FILE, JSON.stringify(argv));
if (process.env.XW_TEST_MARKER) writeFileSync(process.env.XW_TEST_MARKER, JSON.stringify({ pid: process.pid, argv, runId, jobId }));
traceLine('start');
process.stderr.write('Running docs\\n');
if (scenario === 'stream') {
  process.stderr.write('docs passed (5 ms)\\n');
  process.stderr.write('Running game-unit\\n');
  process.stderr.write('game-unit passed (7 ms)\\n');
  process.stderr.write('Running game-e2e\\n');
  process.stderr.write('game-e2e failed (9 ms)\\n');
}
const sleepMs = Number(process.env.XW_TEST_SLEEP_MS || 0);
if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
const slowRelease = process.env.XW_TEST_SLOW_RELEASE;
if (scope === 'slow' && slowRelease) {
  const deadline = Date.now() + 45_000;
  while (existsSync(root) && !existsSync(slowRelease) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  if (!existsSync(slowRelease)) throw new Error('slow fixture was never released');
}
const reportDir = join(runtimeRoot, 'reports', runId);
mkdirSync(reportDir, { recursive: true });
const reportPath = join(reportDir, 'report.json');
const baseReport = {
  schemaVersion: 1, runId, key: 'fixture-key',
  plan: { headSha: state.headSha, workspaceFingerprint: state.workspaceFingerprint, tests: [] },
  status: 'passed', exitCode: 0,
  phases: [{ id: 'docs', status: 'passed', code: 0, durationMs: 5, tests: [{ id: 'docs > case', status: 'passed', durationMs: 5 }], runs: [{ machine: 'local', status: 'passed', durationMs: 5 }] }],
  unexpectedSkips: 0, notExecuted: [],
};
if (scenario === 'pass' || scenario === 'stream') {
  if (!process.env.XW_TEST_SKIP_PROGRESS) process.stderr.write('docs passed (5 ms)\\n');
  writeFileSync(reportPath, JSON.stringify(baseReport, null, 2));
  process.stdout.write(JSON.stringify({ ...baseReport, reportPath }));
  traceLine('end');
  process.exit(0);
}
if (scenario === 'fail' || scenario === 'maybe-fail') {
  const failed = scenario === 'fail' || process.env.XW_TEST_FAIL === '1';
  const report = { ...baseReport, status: failed ? 'failed' : 'passed', exitCode: failed ? 1 : 0, phases: [{ id: 'docs', status: failed ? 'failed' : 'passed', code: failed ? 1 : 0, durationMs: 5, tests: [{ id: 'docs > case', status: failed ? 'failed' : 'passed', error: failed ? 'boom' : undefined, durationMs: 5 }], runs: [{ machine: 'local', status: failed ? 'failed' : 'passed', durationMs: 5 }] }] };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  process.stdout.write(JSON.stringify({ ...report, reportPath }));
  traceLine('end');
  process.exit(failed ? 1 : 0);
}
if (scenario === 'blocked' || scenario === 'reviewPending') {
  const report = { ...baseReport, status: 'blocked', exitCode: 2, error: scenario === 'reviewPending' ? '动态视觉采集已通过，但视觉审阅未签全（reviewPending）' : '环境预检阻塞', visualInspection: scenario === 'reviewPending' ? 'reviewPending' : 'notPerformed', phases: [{ id: 'docs', status: 'blocked', code: 2, durationMs: 5, tests: [], runs: [{ machine: 'local', status: 'blocked', durationMs: 5 }] }] };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  process.stdout.write(JSON.stringify({ ...report, reportPath }));
  traceLine('end');
  process.exit(2);
}
if (scenario === 'stale') {
  process.stdout.write(JSON.stringify({ status: 'stale', exitCode: 3, error: 'workspace changed during run' }));
  traceLine('end');
  process.exit(3);
}
if (scenario === 'noreport') {
  process.stdout.write(JSON.stringify({ ...baseReport, reportPath: join(reportDir, 'missing.json') }));
  traceLine('end');
  process.exit(0);
}
if (scenario === 'malformed') {
  writeFileSync(reportPath, JSON.stringify({ ...baseReport, status: 'failed', exitCode: 1 }));
  process.stdout.write(JSON.stringify({ ...baseReport, reportPath }));
  traceLine('end');
  process.exit(0);
}
if (scenario === 'reused') {
  const earlier = process.env.XW_TEST_REUSED_REPORT;
  process.stdout.write(JSON.stringify({ status: 'reused', reportPath: earlier }));
  traceLine('end');
  process.exit(0);
}
traceLine('end');
process.exit(0);
`;

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.XIAOWANG_HEAVY_LEASE;
  delete env.XIAOWANG_MANAGED_COMMAND;
  delete env.XW_VERIFY_RUN_ID;
  delete env.XW_JOBS_JOB_ID;
  return env;
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function makeFixture(t, extra = {}) {
  const base = mkdtempSync(join(tmpdir(), 'ai-jobs-'));
  const repo = join(base, 'repo');
  const runtime = join(base, 'runtime');
  const fixture = join(base, 'fake-distribute.mjs');
  mkdirSync(repo, { recursive: true });
  mkdirSync(runtime, { recursive: true });
  writeFileSync(fixture, FIXTURE);
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  writeFileSync(join(repo, 'README.md'), 'fixture\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-qm', 'base']);
  const env = cleanEnv({
    XIAOWANG_AGENT_RUNTIME: runtime,
    XW_JOBS_VERIFY_ENTRY: fixture,
    ...extra,
  });
  const savedRuntime = process.env.XIAOWANG_AGENT_RUNTIME;
  const savedLease = process.env.XIAOWANG_HEAVY_LEASE;
  process.env.XIAOWANG_AGENT_RUNTIME = runtime;
  const jobsRoot = jobsRootFor(repo);
  delete process.env.XIAOWANG_HEAVY_LEASE;
  t.after(() => {
    if (savedRuntime === undefined) delete process.env.XIAOWANG_AGENT_RUNTIME; else process.env.XIAOWANG_AGENT_RUNTIME = savedRuntime;
    if (savedLease !== undefined) process.env.XIAOWANG_HEAVY_LEASE = savedLease;
    try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows 句柄迟放 */ }
  });
  return { base, repo, runtime, fixture, env, jobsRoot };
}

function runCli(args, { cwd, env, timeout = 30_000 }) {
  const result = spawnSync(process.execPath, [jobsCli, ...args], { cwd, env, encoding: 'utf8', timeout, windowsHide: true });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error };
}

async function waitForCondition(fn, { timeoutMs = 30_000, intervalMs = 50, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started >= timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function startViaCli(fx, args = ['--scope', 'fast'], extraEnv = {}) {
  const started = Date.now();
  // 多实例并发测试时机器负载高，start 的 preflight 可能超过默认 30s；外层 CLI 守护给到 120s，内部超时/取消契约不变
  const result = runCli(['start', '--json', '--', ...args], { cwd: fx.repo, env: { ...fx.env, ...extraEnv }, timeout: 120_000 });
  const elapsedMs = Date.now() - started;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const info = JSON.parse(result.stdout);
  assert.ok(info.jobId);
  assert.ok(info.runId);
  return { info, elapsedMs };
}

async function waitViaCli(fx, jobId, timeoutMs = 30_000) {
  return runCli(['wait', jobId, '--json', '--timeout-ms', String(timeoutMs)], { cwd: fx.repo, env: fx.env, timeout: timeoutMs + 10_000 });
}

async function terminalState(fx, jobId, timeoutMs = 20_000) {
  const waited = await waitForJob({ jobsRoot: fx.jobsRoot, jobId, timeoutMs, recoveryMs: 300, useWatch: true });
  assert.equal(waited.timedOut, false, `job ${jobId} did not finish`);
  return waited.state;
}

test('J01 start 快速返回（<5s），真实报告与退出码一致，事件有 queued/started/completed', async (t) => {
  const fx = makeFixture(t, { XW_TEST_SCENARIO: 'pass', XW_TEST_SLEEP_MS: '150' });
  const { info, elapsedMs } = await startViaCli(fx, ['--scope', 'fast']);
  assert.ok(elapsedMs < 5000, `start took ${elapsedMs} ms`);
  assert.equal(info.status, 'QUEUED');
  assert.ok(info.paths.state.startsWith(fx.jobsRoot), `job state must live under isolated jobsRoot: ${info.paths.state}`);
  assert.ok(!info.paths.state.includes(`${fx.repo}\\.git`), 'job state must not be written inside .git');
  assert.ok(existsSync(info.paths.stdout));
  assert.ok(existsSync(info.paths.events));
  const result = runCli(['result', info.jobId, '--json'], { cwd: fx.repo, env: fx.env });
  // 终态未到前 result 不能当 PASS（可能已经很快完成，两种都接受，但退出码必须与实际状态一致）
  const waited = await waitViaCli(fx, info.jobId);
  assert.equal(waited.status, 0, waited.stderr);
  const payload = JSON.parse(waited.stdout);
  assert.equal(payload.summary.status, 'PASS');
  assert.equal(payload.summary.exitCode, 0);
  assert.equal(payload.state.runId, info.runId);
  const report = JSON.parse(readFileSync(info.reportPath, 'utf8'));
  assert.equal(report.status, 'passed');
  assert.equal(report.runId, info.runId);
  assert.equal(payload.summary.reportRunId, info.runId);
  const events = readEvents(fx.jobsRoot, info.jobId);
  assert.equal(events[0].seq, 1);
  assert.equal(events[0].type, 'queued');
  assert.ok(events.some((e) => e.type === 'started'));
  assert.equal(events.filter((e) => e.type === 'completed').length, 1);
  assert.equal(events.at(-1).type, 'completed');
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1));
  const state = JSON.parse(readFileSync(info.paths.state, 'utf8'));
  assert.equal(state.status, 'PASS');
  assert.equal(state.lastEventSeq, events.at(-1).seq);
  assert.ok(state.finishedAt);
  const summary = JSON.parse(readFileSync(info.paths.summary, 'utf8'));
  assert.ok(summary.finishedAt);
  assert.ok(Buffer.byteLength(summary.text, 'utf8') <= SUMMARY_MAX_BYTES);
  if (result.status === 2) assert.equal(JSON.parse(result.stdout).ready, false);
});

test('J02 并发重复 start 不重复执行/租约；不同参数的其他任务按机器队列排队', async (t) => {
  const fx = makeFixture(t, { XW_TEST_SCENARIO: 'pass' });
  const trace = join(fx.base, 'trace.jsonl');
  const marker = join(fx.base, 'marker-slow.json');
  const release = join(fx.base, 'release-slow');
  const env = { ...fx.env, XW_TEST_TRACE: trace, XW_TEST_MARKER: marker, XW_TEST_SLOW_RELEASE: release };
  const start = (scope) => startJob({ root: fx.repo, argv: ['--scope', scope], env });
  let first, other;
  try {
    const concurrent = await Promise.all([start('slow'), start('slow')]);
    [first] = concurrent;
    const second = concurrent[1];
    assert.equal(first.deduplicated || second.deduplicated, true, 'one concurrent start must dedupe');
    assert.equal(first.state.jobId, second.state.jobId, 'both starts must return the same active job');
    await waitForCondition(() => existsSync(marker), { label: 'slow job child started' });
    const duplicate = await start('slow');
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.state.jobId, first.state.jobId);
    // 等到已确认后加入的任务排队，再释放持有租约的夹具。
    other = await start('fast');
    const queued = await waitForJob({ jobsRoot: fx.jobsRoot, jobId: other.state.jobId, timeoutMs: 250, recoveryMs: 100, useWatch: true });
    assert.equal(queued.timedOut, true, 'other job must wait behind the active heavy lease');
    assert.equal(queued.state.status, 'QUEUED');
  } finally {
    writeFileSync(release, '');
  }
  const [a, b] = await Promise.all([terminalState(fx, first.state.jobId), terminalState(fx, other.state.jobId)]);
  assert.equal(a.status, 'PASS');
  assert.equal(b.status, 'PASS');
  const lines = readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const starts = lines.filter((line) => line.kind === 'start');
  assert.equal(starts.length, 2, 'only one execution per job, no duplicate run');
  assert.equal(new Set(lines.map((line) => line.jobId)).size, 2);
  const spans = lines.reduce((acc, line) => {
    acc[line.jobId] ??= {};
    acc[line.jobId][line.kind] = line.at;
    return acc;
  }, {});
  const slowSpan = spans[first.state.jobId];
  const fastSpan = spans[other.state.jobId];
  assert.ok(fastSpan.start >= slowSpan.end - 50, 'second job must start after the first releases the heavy lease');
});

test('J03 100 分钟等效 mock clock 事件跨度和摘要上限；短时真实任务只需 start + 一次 wait', async (t) => {
  assert.equal(MANAGED_JOB_THRESHOLD_SECONDS, 120);
  assert.equal(shouldUseManagedJob({ estimatedSeconds: 119 }), false);
  assert.equal(shouldUseManagedJob({ estimatedSeconds: 120 }), true);
  assert.equal(shouldUseManagedJob({ phaseIds: ['game-e2e'] }), true);
  assert.equal(shouldUseManagedJob({ dynamicVisual: true }), true);
  assert.equal(shouldUseManagedJob({ estimatedSeconds: 5, phaseIds: ['docs', 'game-unit'] }), false);
  // mock clock：用假时钟把 queued/started/phase_finished/completed 拉开 100 分钟
  const fx = makeFixture(t, { XW_TEST_SCENARIO: 'pass' });
  const jobId = 'job-mock-100min';
  const paths = jobPaths(fx.jobsRoot, jobId);
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.events, '');
  const baseTime = Date.UTC(2026, 11, 18, 0, 0, 0);
  const state = {
    schemaVersion: JOB_SCHEMA_VERSION, jobId, runId: 'mock-run', workspace: { root: fx.repo, gitCommonDir: join(fx.repo, '.git'), jobsRoot: fx.jobsRoot },
    branch: 'main', headSha: '0'.repeat(40), workspaceFingerprint: 'f', argv: [], mode: 'local', keepGoing: false, priority: 'normal',
    owner: owner(), supervisor: null, status: 'QUEUED', phase: 'queued', createdAt: new Date(baseTime).toISOString(), updatedAt: new Date(baseTime).toISOString(),
    lastEventSeq: 0, paths, reportPath: null,
  };
  await writeJson(paths.state, state);
  const at = (minutes) => () => new Date(baseTime + minutes * 60_000);
  const e1 = await emitJobEvent(fx.jobsRoot, jobId, { type: 'queued', status: 'QUEUED' }, { now: at(0) });
  const e2 = await emitJobEvent(fx.jobsRoot, jobId, { type: 'started', status: 'RUNNING' }, { now: at(1) });
  const e3 = await emitJobEvent(fx.jobsRoot, jobId, { type: 'phase_finished', status: 'RUNNING', phase: 'docs', reason: 'passed' }, { now: at(50) });
  const e4 = await emitJobEvent(fx.jobsRoot, jobId, { type: 'completed', status: 'PASS', exitCode: 0, counts: { passed: 1, failed: 0, skipped: 0, blocked: 0 } }, { now: at(100) });
  assert.deepEqual([e1.seq, e2.seq, e3.seq, e4.seq], [1, 2, 3, 4]);
  assert.equal(Date.parse(e4.at) - Date.parse(e1.at), 100 * 60_000);
  assert.equal(readEvents(fx.jobsRoot, jobId).filter((e) => e.type === 'completed').length, 1);
  const summary = buildJobSummary({ ...state, status: 'PASS', exitCode: 0, finishedAt: e4.at, nextStep: '无' }, {
    phases: [{ id: 'docs', status: 'passed', code: 0, durationMs: 5, tests: Array.from({ length: 150 }, (_, i) => ({ id: 'docs > failing-case-' + i + '-' + 'x'.repeat(120), status: i < 100 ? 'failed' : 'passed', error: 'boom '.repeat(40), machine: 'local', durationMs: 5 })) }],
  });
  assert.ok(summary.lines.length <= SUMMARY_MAX_LINES, `summary lines ${summary.lines.length}`);
  assert.ok(Buffer.byteLength(summary.text, 'utf8') <= SUMMARY_MAX_BYTES, `summary bytes ${Buffer.byteLength(summary.text, 'utf8')}`);
  const bounded = boundedSummary(Array.from({ length: 100 }, () => 'y'.repeat(500)));
  assert.ok(bounded.split('\n').length <= SUMMARY_MAX_LINES);
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= SUMMARY_MAX_BYTES);

  // 短时真实任务：一次 start + 一次 wait，不反复 status/tail
  const fx2 = makeFixture(t, { XW_TEST_SCENARIO: 'pass', XW_TEST_SLEEP_MS: '150' });
  const { info } = await startViaCli(fx2);
  const waited = await waitViaCli(fx2, info.jobId);
  assert.equal(waited.status, 0);
  const events = readEvents(fx2.jobsRoot, info.jobId);
  assert.ok(events.length <= 8, `short job emitted ${events.length} events`);
  const sum = JSON.parse(readFileSync(info.paths.summary, 'utf8'));
  assert.ok(sum.lines.length <= SUMMARY_MAX_LINES);
  assert.ok(Buffer.byteLength(sum.text, 'utf8') <= SUMMARY_MAX_BYTES);
});

test('J04 观察者/等待进程退出后任务继续；重开 CLI 取同一 run（Windows 真实 detached 任务）', async (t) => {
  const fx = makeFixture(t, { XW_TEST_SCENARIO: 'pass', XW_TEST_SLEEP_MS: '1200' });
  const { info } = await startViaCli(fx);
  // 启动一个独立观察者 wait，然后在完成前结束它
  const observer = spawn(process.execPath, [jobsCli, 'wait', info.jobId, '--json'], { cwd: fx.repo, env: fx.env, stdio: 'ignore', windowsHide: true });
  await new Promise((r) => setTimeout(r, 250));
  try { observer.kill('SIGTERM'); } catch { /* 已经退出 */ }
  await new Promise((r) => observer.once('exit', r));
  const mid = await readJobState(fx.jobsRoot, info.jobId);
  assert.ok(['QUEUED', 'RUNNING'].includes(mid.status), `observer exit must not cancel job (status ${mid.status})`);
  // 重新打开 CLI 等待同一个 job
  const waited = await waitViaCli(fx, info.jobId, 30_000);
  assert.equal(waited.status, 0, waited.stderr);
  const payload = JSON.parse(waited.stdout);
  assert.equal(payload.state.jobId, info.jobId);
  assert.equal(payload.state.runId, info.runId);
  assert.equal(payload.summary.status, 'PASS');
  const result = runCli(['result', info.jobId, '--json'], { cwd: fx.repo, env: fx.env });
  assert.equal(result.status, 0);
  const again = JSON.parse(result.stdout);
  assert.equal(again.state.runId, info.runId);
  assert.equal(again.summary.status, 'PASS');
});

test('J05 完成前/期间/完成后订阅事件，断线重接按 seq 续读且消费幂等', async (t) => {
  const fx = makeFixture(t, { XW_TEST_SCENARIO: 'pass', XW_TEST_SLEEP_MS: '500' });
  const { info } = await startViaCli(fx);
  // 等 supervisor 发出 started（seq 2）后，订阅者 A 在完成前开始消费，并故意在第二个事件上失败
  await waitForCondition(() => readEvents(fx.jobsRoot, info.jobId).length >= 2, { label: 'started event persisted' });
  const seenA = [];
  let failOnce = true;
  await assert.rejects(() => consumeJobEvents({
    jobsRoot: fx.jobsRoot, jobId: info.jobId, subscriber: 'sub-a',
    handler: (event) => {
      if (failOnce && event.seq === 2) { failOnce = false; throw new Error('subscriber disconnected'); }
      seenA.push(event.seq);
    },
  }), /subscriber disconnected/);
  await terminalState(fx, info.jobId);
  // 断线重接：从上次成功的 seq 继续，不重复 seq 1，也不丢终态
  const seenA2 = [];
  await consumeJobEvents({ jobsRoot: fx.jobsRoot, jobId: info.jobId, subscriber: 'sub-a', handler: (event) => { seenA2.push(event.seq); } });
  const all = readEvents(fx.jobsRoot, info.jobId);
  const combined = [...seenA, ...seenA2];
  assert.equal(new Set(combined).size, combined.length, 'no duplicate seq delivered to same subscriber');
  assert.deepEqual(combined.sort((a, b) => a - b), all.map((e) => e.seq));
  assert.equal(combined.includes(all.at(-1).seq), true, 'subscriber receives terminal event after reconnect');
  // 幂等：再消费一次没有新事件
  const none = await consumeJobEvents({ jobsRoot: fx.jobsRoot, jobId: info.jobId, subscriber: 'sub-a', handler: () => { throw new Error('should not fire'); } });
  assert.deepEqual(none.handled, []);
  // 完成后才订阅的 B 也能收到完整历史一次
  const seenB = [];
  await consumeJobEvents({ jobsRoot: fx.jobsRoot, jobId: info.jobId, subscriber: 'sub-b', handler: (e) => { seenB.push(e.seq); } });
  assert.deepEqual(seenB, all.map((e) => e.seq));
  const noneB = await consumeJobEvents({ jobsRoot: fx.jobsRoot, jobId: info.jobId, subscriber: 'sub-b', handler: () => {} });
  assert.deepEqual(noneB.handled, []);
});

test('J06 非零/缺损报告/待审/超时分类：FAIL / ERROR / BLOCKED(reviewPending) / STALE', async (t) => {
  // fail -> FAIL exit 1；keep-going 时默认只留 completed，不发 failure_detected
  const fxFail = makeFixture(t, { XW_TEST_SCENARIO: 'fail' });
  const failStart = await startViaCli(fxFail);
  const failWait = await waitViaCli(fxFail, failStart.info.jobId);
  assert.equal(failWait.status, 1);
  const failEvents = readEvents(fxFail.jobsRoot, failStart.info.jobId);
  assert.equal(failEvents.filter((e) => e.type === 'failure_detected').length, 1);
  assert.equal(failEvents.filter((e) => e.type === 'completed').length, 1);
  assert.equal(JSON.parse(failWait.stdout).summary.status, 'FAIL');

  const fxKeep = makeFixture(t, { XW_TEST_SCENARIO: 'fail' });
  const keepStart = await startViaCli(fxKeep, ['--keep-going']);
  const keepWait = await waitViaCli(fxKeep, keepStart.info.jobId);
  assert.equal(keepWait.status, 1);
  const keepEvents = readEvents(fxKeep.jobsRoot, keepStart.info.jobId);
  assert.equal(keepEvents.filter((e) => e.type === 'failure_detected').length, 0, 'keep-going defaults to final summary only');
  assert.equal(keepEvents.filter((e) => e.type === 'completed').length, 1);

  const fxNo = makeFixture(t, { XW_TEST_SCENARIO: 'noreport' });
  const noStart = await startViaCli(fxNo);
  const noWait = await waitViaCli(fxNo, noStart.info.jobId);
  assert.equal(noWait.status, 2, 'exit 0 without report must not PASS');
  assert.equal(JSON.parse(noWait.stdout).summary.status, 'ERROR');
  assert.match(JSON.parse(noWait.stdout).summary.reason, /报告|report/i);

  const fxBad = makeFixture(t, { XW_TEST_SCENARIO: 'malformed' });
  const badStart = await startViaCli(fxBad);
  const badWait = await waitViaCli(fxBad, badStart.info.jobId);
  assert.equal(badWait.status, 2);
  assert.equal(JSON.parse(badWait.stdout).summary.status, 'ERROR');

  const fxReview = makeFixture(t, { XW_TEST_SCENARIO: 'reviewPending' });
  const reviewStart = await startViaCli(fxReview);
  const reviewWait = await waitViaCli(fxReview, reviewStart.info.jobId);
  assert.equal(reviewWait.status, 2);
  const reviewPayload = JSON.parse(reviewWait.stdout);
  assert.equal(reviewPayload.summary.status, 'BLOCKED');
  assert.equal(reviewPayload.summary.substatus, 'reviewPending');
  const reviewEvents = readEvents(fxReview.jobsRoot, reviewStart.info.jobId);
  assert.equal(reviewEvents.filter((e) => e.type === 'action_required').length, 1);
  assert.equal(reviewEvents.filter((e) => e.type === 'completed').length, 1);

  const fxStale = makeFixture(t, { XW_TEST_SCENARIO: 'stale' });
  const staleStart = await startViaCli(fxStale);
  const staleWait = await waitViaCli(fxStale, staleStart.info.jobId);
  assert.equal(staleWait.status, 3);
  assert.equal(JSON.parse(staleWait.stdout).summary.status, 'STALE');

  // 超时/非正常退出没有有效报告时归 ERROR（不是 PASS）
  const timeout = classifyOutcome({ exitCode: 124, output: null, report: null, reportError: 'timeout', state: { argv: [], workspaceFingerprint: 'x', headSha: 'x' } });
  assert.equal(timeout.status, 'ERROR');
  assert.equal(timeout.exitCode, 2);
});

test('J07 崩溃/PID 复用/锁竞争安全恢复；不按进程名误杀活进程', async (t) => {
  // (a) PID 复用：记录的 supervisor 启动时刻比现在占着该 PID 的进程早很多 -> 判死并可安全收尾，绝不杀活进程
  const fx = makeFixture(t);
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { sleeper.kill(); } catch { /* gone */ } });
  const fakeId = 'job-reused-pid';
  const paths = jobPaths(fx.jobsRoot, fakeId);
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.events, '');
  const fakeState = {
    schemaVersion: JOB_SCHEMA_VERSION, jobId: fakeId, runId: 'run-reused', workspace: { root: fx.repo, gitCommonDir: join(fx.repo, '.git'), jobsRoot: fx.jobsRoot },
    branch: 'main', headSha: 'a'.repeat(40), workspaceFingerprint: 'f', argv: [], mode: 'local', keepGoing: false, priority: 'normal',
    owner: owner(), supervisor: { pid: sleeper.pid, host: hostname(), processStartedAt: Date.now() - 120_000 }, status: 'RUNNING', phase: 'running',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastEventSeq: 0, paths, reportPath: null, reason: null,
  };
  await writeJson(paths.state, fakeState);
  const reconciled = await reconcileJob(fx.jobsRoot, fakeId);
  assert.equal(reconciled.state.status, 'ERROR');
  assert.equal(reconciled.state.exitCode, 2);
  assert.equal(ownerStatusAlive(sleeper.pid), true, 'live unrelated process must not be killed');
  assert.equal(readEvents(fx.jobsRoot, fakeId).filter((e) => e.type === 'completed').length, 1);

  const leaseId = 'job-stale-lease';
  const leasePaths = jobPaths(fx.jobsRoot, leaseId);
  const token = 'lease-stale-job';
  const schedulerPath = join(fx.runtime, 'scheduler.json');
  const lease = { ...fakeState.supervisor, token, jobs: { live: owner() } };
  await writeJson(schedulerPath, { schemaVersion: 1, queue: [], lease });
  await writeJson(leasePaths.state, { ...fakeState, jobId: leaseId, paths: leasePaths, heavyLeaseToken: token });
  assert.equal((await reconcileJob(fx.jobsRoot, leaseId)).pending, true, 'a recorded managed process is still alive');
  assert.equal((await readJson(schedulerPath)).lease.token, token);
  await writeJson(schedulerPath, { schemaVersion: 1, queue: [], lease: { ...lease, jobs: {} } });
  assert.equal((await reconcileJob(fx.jobsRoot, leaseId)).state.status, 'ERROR');
  assert.equal((await readJson(schedulerPath)).lease, null, 'reconciliation releases the confirmed dead lease before returning');

  // (b) 活着的持有者（当前测试进程）绝不被误判或改写
  const liveId = 'job-live-owner';
  const livePaths = jobPaths(fx.jobsRoot, liveId);
  mkdirSync(livePaths.dir, { recursive: true });
  writeFileSync(livePaths.events, '');
  await writeJson(livePaths.state, { ...fakeState, jobId: liveId, runId: 'run-live', supervisor: owner(), paths: livePaths });
  const pending = await reconcileJob(fx.jobsRoot, liveId);
  assert.equal(pending.pending, true);
  assert.equal(pending.state.status, 'RUNNING');

  // (c) 真实 supervisor 被结束后：受管进程树被收尾，job 经 wait/reconcile 收成 ERROR，租约安全释放
  const fx2 = makeFixture(t, { XW_TEST_SCENARIO: 'pass', XW_TEST_SLEEP_MS: '10000', XW_TEST_MARKER: '' });
  const marker = join(fx2.base, 'marker.json');
  const { info } = await startViaCli(fx2, ['--scope', 'fast'], { XW_TEST_MARKER: marker });
  const markerInfo = await waitForCondition(() => existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : null, { label: 'managed child started' });
  const supervisorPid = (await readJobState(fx2.jobsRoot, info.jobId)).supervisor.pid;
  process.kill(supervisorPid, 'SIGTERM');
  const waited = await waitForJob({ jobsRoot: fx2.jobsRoot, jobId: info.jobId, timeoutMs: 20_000, recoveryMs: 250, useWatch: true });
  assert.equal(waited.timedOut, false);
  assert.ok(['ERROR', 'CANCELLED'].includes(waited.state.status), `status ${waited.state.status}`);
  await waitForCondition(() => !ownerStatusAlive(markerInfo.pid), { label: 'managed child exited after supervisor death' });
  assert.equal(ownerStatusAlive(markerInfo.pid), false);
});

function ownerStatusAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

test('J08 queued/running cancel 幂等且安全；观察超时不影响任务继续与其他任务', async (t) => {
  // queued cancel：先由测试进程占住重任务租约
  const fx = makeFixture(t, { XW_TEST_SCENARIO: 'pass', XW_TEST_SLEEP_MS: '100' });
  const savedEnv = { runtime: process.env.XIAOWANG_AGENT_RUNTIME, lease: process.env.XIAOWANG_HEAVY_LEASE };
  delete process.env.XIAOWANG_HEAVY_LEASE;
  process.env.XIAOWANG_AGENT_RUNTIME = fx.runtime;
  let release;
  const gate = new Promise((r) => { release = r; });
  let holdPromise;
  const leaseReady = new Promise((resolveLease) => {
    holdPromise = withHeavyLease(async () => {
      resolveLease();
      await gate;
    }, { taskId: 'test-hold', priority: 'normal' });
  });
  try {
    await leaseReady;
    const queuedStart = await startViaCli(fx);
    await waitForCondition(async () => {
      const state = await readJobState(fx.jobsRoot, queuedStart.info.jobId);
      return state?.supervisor && state.status === 'QUEUED';
    }, { label: 'job queued behind lease' });
    const cancel1 = runCli(['cancel', queuedStart.info.jobId], { cwd: fx.repo, env: fx.env, timeout: 20_000 });
    assert.equal(cancel1.status, 0, cancel1.stderr);
    const afterCancel = await readJobState(fx.jobsRoot, queuedStart.info.jobId);
    assert.equal(afterCancel.status, 'CANCELLED');
    assert.equal(afterCancel.exitCode, 130);
    const cancel2 = runCli(['cancel', queuedStart.info.jobId], { cwd: fx.repo, env: fx.env });
    assert.equal(cancel2.status, 0);
    assert.match(cancel2.stdout, /already terminal/);
    release();
    await holdPromise;
  } finally {
    release?.();
    if (holdPromise) await holdPromise.catch(() => {});
    if (savedEnv.runtime === undefined) delete process.env.XIAOWANG_AGENT_RUNTIME; else process.env.XIAOWANG_AGENT_RUNTIME = savedEnv.runtime;
    if (savedEnv.lease !== undefined) process.env.XIAOWANG_HEAVY_LEASE = savedEnv.lease;
  }

  // running cancel：子进程正在跑时取消，真实进程树被杀掉但测试文件保留，重复 cancel 幂等
  const fx2 = makeFixture(t, { XW_TEST_SCENARIO: 'pass', XW_TEST_SLEEP_MS: '10000' });
  const marker = join(fx2.base, 'running.json');
  const { info } = await startViaCli(fx2, ['--scope', 'fast'], { XW_TEST_MARKER: marker });
  const markerInfo = await waitForCondition(() => existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : null, { label: 'running child marker' });
  const cancel = runCli(['cancel', info.jobId], { cwd: fx2.repo, env: fx2.env, timeout: 20_000 });
  assert.equal(cancel.status, 0, cancel.stderr);
  const final = await readJobState(fx2.jobsRoot, info.jobId);
  assert.equal(final.status, 'CANCELLED');
  await waitForCondition(() => !ownerStatusAlive(markerInfo.pid), { label: 'cancelled child process exited' });
  assert.ok(existsSync(info.paths.state) && existsSync(info.paths.events));
  const again = runCli(['cancel', info.jobId], { cwd: fx2.repo, env: fx2.env });
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already terminal/);

  // 观察者超时不取消任务；后续可正常完成
  const fx3 = makeFixture(t, { XW_TEST_SCENARIO: 'pass', XW_TEST_SLEEP_MS: '1000' });
  const { info: info3 } = await startViaCli(fx3);
  const timed = runCli(['wait', info3.jobId, '--timeout-ms', '100'], { cwd: fx3.repo, env: fx3.env });
  assert.equal(timed.status, 124);
  const still = await readJobState(fx3.jobsRoot, info3.jobId);
  assert.ok(['QUEUED', 'RUNNING'].includes(still.status));
  const done = await waitViaCli(fx3, info3.jobId, 20_000);
  assert.equal(done.status, 0);
  assert.equal(JSON.parse(done.stdout).summary.status, 'PASS');
});

test('J09 工作区变化/不可变快照检测为 STALE，报告 SHA 不匹配不得 PASS', async (t) => {
  const fx = makeFixture(t, { XW_TEST_SCENARIO: 'stale' });
  const { info } = await startViaCli(fx);
  const waited = await waitViaCli(fx, info.jobId);
  assert.equal(waited.status, 3);
  assert.equal(JSON.parse(waited.stdout).summary.status, 'STALE');
  // 报告 SHA/指纹与 start 时不符 -> exit 0 也不能 PASS
  const state = await readJobState(fx.jobsRoot, info.jobId);
  const badReport = {
    status: 'passed', exitCode: 0, runId: state.runId, phases: [{ id: 'docs', status: 'passed', code: 0, tests: [] }],
    plan: { headSha: '0'.repeat(40), workspaceFingerprint: 'different' },
  };
  const outcome = classifyOutcome({ exitCode: 0, output: { status: 'passed', reportPath: '/x' }, report: badReport, state, now: () => new Date() });
  assert.equal(outcome.status, 'ERROR');
  assert.match(outcome.reason, /workspaceFingerprint|headSha/);
});

test('J10 原子 state/事件 seq/JSONL 残尾/通知失败恢复/不泄露环境变量', async (t) => {
  // 并发事件追加：seq 严格递增且唯一，state.lastEventSeq = 最大 seq
  const fx = makeFixture(t, { XW_TEST_SCENARIO: 'pass', XW_TEST_SLEEP_MS: '80' });
  const jobId = 'job-atomic-events';
  const paths = jobPaths(fx.jobsRoot, jobId);
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.events, '');
  const baseState = {
    schemaVersion: JOB_SCHEMA_VERSION, jobId, runId: 'atomic-run', workspace: { root: fx.repo, gitCommonDir: join(fx.repo, '.git'), jobsRoot: fx.jobsRoot },
    branch: 'main', headSha: 'b'.repeat(40), workspaceFingerprint: 'f', argv: [], mode: 'local', keepGoing: false, priority: 'normal',
    owner: owner(), supervisor: null, status: 'RUNNING', phase: 'running', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    lastEventSeq: 0, paths, reportPath: null,
  };
  await writeJson(paths.state, baseState);
  await Promise.all(Array.from({ length: 12 }, (_, i) => emitJobEvent(fx.jobsRoot, jobId, { type: 'phase_finished', phase: 'p' + i, status: 'RUNNING', reason: 'passed' })));
  const events = readEvents(fx.jobsRoot, jobId);
  assert.deepEqual(events.map((e) => e.seq), Array.from({ length: 12 }, (_, i) => i + 1));
  const stateAfter = await readJobState(fx.jobsRoot, jobId);
  assert.equal(stateAfter.lastEventSeq, 12);
  // JSONL 残尾：追加半行后再写新事件，新事件仍能解析且 seq 连续
  appendFileSync(paths.events, '{"schemaVersion":1,"seq":999,"type":"completed"');
  const next = await emitJobEvent(fx.jobsRoot, jobId, { type: 'action_required', status: 'RUNNING', reason: 'need decision' });
  assert.equal(next.seq, 13);
  const afterPartial = readEvents(fx.jobsRoot, jobId);
  assert.equal(afterPartial.at(-1).seq, 13);
  assert.equal(afterPartial.at(-1).type, 'action_required');

  // 通知/消费失败不改变测试结果；游标不前移，重试后补上
  let calls = 0;
  await assert.rejects(() => consumeJobEvents({
    jobsRoot: fx.jobsRoot, jobId, subscriber: 'retry-sub',
    handler: () => { calls += 1; if (calls === 3) throw new Error('notify failed'); },
  }), /notify failed/);
  const cursorAfterFail = JSON.parse(readFileSync(join(paths.dir, 'subscribers', 'retry-sub.json'), 'utf8'));
  assert.equal(cursorAfterFail.lastEventSeq, 2);
  const resumed = await consumeJobEvents({ jobsRoot: fx.jobsRoot, jobId, subscriber: 'retry-sub', handler: () => {} });
  assert.equal(resumed.handled.length, events.length + 1 - 2);
  assert.ok((await readJobState(fx.jobsRoot, jobId)).status === 'RUNNING');

  // 不泄露环境变量/密钥：start 的 env 有 secret，落盘 state/events/summary/stdout/stderr 都不含它
  const secret = 'super-secret-token-' + 'z'.repeat(20);
  const fx2 = makeFixture(t, { XW_TEST_SCENARIO: 'pass', XW_TEST_SLEEP_MS: '50', XW_TEST_SECRET: secret });
  const { info } = await startViaCli(fx2, ['--scope', 'fast'], { XW_TEST_SECRET: secret });
  await waitViaCli(fx2, info.jobId);
  for (const file of [info.paths.state, info.paths.events, info.paths.summary, info.paths.stdout, info.paths.stderr]) {
    if (existsSync(file)) assert.equal(readFileSync(file, 'utf8').includes(secret), false, `${file} leaked secret`);
  }
});

test('J11 原有 verify 标志原样透传；keep-going/retry-failed/remote/local 语义不被 job 层破坏', async (t) => {
  const fx = makeFixture(t, { XW_TEST_SCENARIO: 'maybe-fail', XW_TEST_FAIL: '0' });
  const argvFile = join(fx.base, 'argv.json');
  const args = ['--local-only', '--scope', 'home', '--scope', 'town', '--only', 'home,supermarket,server', '--keep-going', '--retry-failed', 'latest', '--regression-task', 'feat-test'];
  // 合法的参数组合原样保存和透传；已下线的 --machines、以及 --force 与 --retry-failed 互斥组合在 job 层入队前即拒绝
  const { info } = await startViaCli(fx, args, { XW_TEST_ARGV_FILE: argvFile });
  const waited = await waitViaCli(fx, info.jobId);
  assert.equal(waited.status, 0);
  const passed = JSON.parse(readFileSync(argvFile, 'utf8'));
  assert.deepEqual(passed.slice(0, -1), args);
  assert.equal(passed.at(-1), '--json');
  const state = await readJobState(fx.jobsRoot, info.jobId);
  assert.equal(state.keepGoing, true);
  assert.equal(state.mode, 'local');
  assert.deepEqual(state.scope, ['home', 'town']);
  assert.deepEqual(state.only, ['home', 'supermarket', 'server'], '只验证哪几个域记在 job 状态里');
  assert.deepEqual(state.argv, args);
  // 参数白名单：未知选项/位置参数/任意 shell 字符串全部拒绝
  assert.throws(() => parseVerifyArgs(['--shell', 'rm -rf']), /Unknown|位置参数/);
  assert.throws(() => parseVerifyArgs(['echo hi']), /位置参数|任意命令/);
  assert.throws(() => parseVerifyArgs(['--json']), /不接受 --json/);
  assert.throws(() => parseVerifyArgs(['--scope']), /needs a value/);
  assert.deepEqual(parseVerifyArgs(['--retry-failed']), ['--retry-failed', 'latest']);
  assert.throws(() => parseVerifyArgs(['--local-only', '--machines', 'server-1']), /--machines|POLICY_DENIED/);
  assert.throws(() => parseVerifyArgs(['--force', '--retry-failed', 'latest']), /force|retry-failed|POLICY_DENIED/);
  assert.throws(() => parseVerifyArgs(['--level', 'T4']), /allow-full|Full verification/);
  // list/status 查询成功退出 0（即使 job 失败），result 才跟随 job 退出码
  const list = runCli(['list', '--json'], { cwd: fx.repo, env: fx.env });
  assert.equal(list.status, 0);
  assert.ok(JSON.parse(list.stdout).some((job) => job.jobId === info.jobId));
  const status = runCli(['status', info.jobId, '--json'], { cwd: fx.repo, env: fx.env });
  assert.equal(status.status, 0);
  assert.equal(JSON.parse(status.stdout).status, 'PASS');
});

test('J12 宿主能力探测：不伪造自动唤醒；Claude Code 本机验证后台任务完成通知与人工恢复入口', async (t) => {
  // 本测试只验证持久化恢复入口（新进程 result/status）真实可用；宿主通知能力在 EVIDENCE 中按实测记录。
  const fx = makeFixture(t, { XW_TEST_SCENARIO: 'pass', XW_TEST_SLEEP_MS: '80' });
  const { info } = await startViaCli(fx);
  await terminalState(fx, info.jobId);
  const fresh = spawnSync(process.execPath, [jobsCli, 'result', info.jobId, '--json'], {
    cwd: fx.repo, env: cleanEnv({ ...fx.env }), encoding: 'utf8', windowsHide: true,
  });
  assert.equal(fresh.status, 0);
  const payload = JSON.parse(fresh.stdout);
  assert.equal(payload.state.status, 'PASS');
  assert.equal(payload.summary.status, 'PASS');
});
