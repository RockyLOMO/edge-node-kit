#!/usr/bin/env node
/**
 * WF03/WF04：持久化受管测试任务控制器。
 *
 * 复现 `npm run verify` 的现有参数和退出语义，但把长时间执行交给独立、持久的 supervisor：
 * - 状态与日志落在本机机器运行时 repos/<hash>/jobs/<jobId>/（`%LOCALAPPDATA%\xiaowang-agent` 下，持久、不在 `.git` 内、不在 RAMDISK）；
 * - supervisor 是 detached 子进程，使用进程树守护运行 verify（Windows Job Object 收尾）；仅测试服调度不占本机重任务租约；
 * - 观察者（CLI `wait` / 宿主后台任务）退出不会取消测试；重新打开 CLI 用同一个 jobId 可查状态、等待或读结果；
 * - 事件先持久化到 `events.jsonl` 再提供消费，终态只写一次；最终报告仍是权威。
 *
 * 命令（入口：npm run verify:job -- ...）：
 *   start [--json] [-- <verify 参数>]   start 只接受 whitelisted verify 参数，不接受任意 shell 字符串
 *   status <jobId> [--json]             只读一次状态
 *   startup <jobId> [--timeout-ms N] [--json]  观察各机器的启动确认，不等测试完成
 *   wait <jobId> [--timeout-ms N] [--json]  一次等待终态（程序侧 fs.watch + 30s 低频恢复）；超时/断开不取消 job
 *   result <jobId> [--json]             读取终态摘要/报告（非终态退出 2；终态退出码跟随 job）
 *   list [--json]                       列出当前仓库的 jobs（最新在前）
 *   cancel <jobId> [--timeout-ms N]     显式取消所属 job（幂等；只写取消请求，由 supervisor 安全收尾）
 *
 * 退出码：0 pass；1 failed；2 blocked/error/用法或输入错误；3 stale；130 cancelled；wait 超时 124。
 * status/list 只表示查询成功，不代表测试通过。
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, statSync, watch, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { StringDecoder } from 'node:string_decoder';
import { leaseLiveness, queueStatus, recoverLease, runManaged, withHeavyLease } from '../agent/resources.mjs';
import { canonicalPath, owner, ownerStatus, readJson, repoContext, transaction, writeJson } from '../agent/state.mjs';
import { readTaskForWorkspace } from '../agent/tasks.mjs';
import { fingerprint, git } from './git.mjs';
import { normalizeVerifyRequest, normalizeOnlySyntax } from './scheduler-policy.mjs';
import { validateVerificationOptions } from './verify-options.mjs';
import { main as verify } from './distribute.mjs';

export const JOB_SCHEMA_VERSION = 1;
export const JOB_STATUSES = Object.freeze(['QUEUED', 'RUNNING', 'PASS', 'FAIL', 'BLOCKED', 'STALE', 'CANCELLED', 'ERROR']);
export const TERMINAL_STATUSES = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'STALE', 'CANCELLED', 'ERROR']);
export const EVENT_TYPES = Object.freeze(['queued', 'started', 'phase_finished', 'shard_finished', 'failure_detected', 'action_required', 'completed']);
export const HEARTBEAT_MS = 10_000;
export const STALE_MS = 60_000;
export const WAIT_RECOVERY_MS = 30_000;
export const SUMMARY_MAX_LINES = 40;
export const SUMMARY_MAX_BYTES = 8192;
export const MANAGED_JOB_THRESHOLD_SECONDS = 120;
export const VERIFY_ENTRY_ENV = 'XW_JOBS_VERIFY_ENTRY';
export const RUN_ID_ENV = 'XW_VERIFY_RUN_ID';

/** 集中阈值：预计 >=120s 或明显重型的 verify/E2E/性能/视觉采集默认走持久化受管任务；短测试仍直接跑。 */
export function shouldUseManagedJob({ estimatedSeconds = null, phaseIds = [], dynamicVisual = false, heavy = false } = {}) {
  if (heavy || dynamicVisual) return true;
  if (Array.isArray(phaseIds) && phaseIds.some((id) => id === 'game-e2e' || /performance|dynamic-visual|vision/i.test(String(id)))) return true;
  return Number.isFinite(estimatedSeconds) && estimatedSeconds >= MANAGED_JOB_THRESHOLD_SECONDS;
}

const here = dirname(fileURLToPath(import.meta.url));
const defaultVerifyEntry = join(here, 'distribute.mjs');
const CLI_PATH = join(here, 'jobs.mjs');

const isTerminal = (status) => TERMINAL_STATUSES.includes(status);
const iso = (value) => new Date(value).toISOString();
const short = (text, max = 300) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
};

/** 当前仓库的 jobs 根目录：本机机器运行时 repos/<hash>/jobs（持久、非 RAMDISK、不写 .git）。 */
export function jobsRootFor(root = process.cwd()) {
  const ctx = repoContext(root);
  return join(ctx.runtime, 'jobs');
}

export function jobPaths(jobsRoot, jobId) {
  const dir = join(jobsRoot, jobId);
  return {
    dir,
    state: join(dir, 'state.json'),
    events: join(dir, 'events.jsonl'),
    stdout: join(dir, 'stdout.log'),
    stderr: join(dir, 'stderr.log'),
    summary: join(dir, 'summary.json'),
    cancel: join(dir, 'cancel.request'),
  };
}

function validJobId(jobId) {
  return typeof jobId === 'string' && /^[A-Za-z0-9._-]{1,96}$/.test(jobId) && jobId !== '.' && jobId !== '..';
}

function newJobId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `job-${stamp}-${randomBytes(4).toString('hex')}`;
}

function readStateSync(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export async function readJobState(jobsRoot, jobId) {
  if (!validJobId(jobId)) return null;
  return (await readJson(jobPaths(jobsRoot, jobId).state)) ?? null;
}

export async function withJobRegistry(jobsRoot, action) {
  mkdirSync(jobsRoot, { recursive: true });
  return transaction(jobsRoot, 'jobs', action, { onRecovered: () => {} });
}

function eventLine(event) {
  return JSON.stringify(event) + '\n';
}

/** 往 events.jsonl 追加一行并 fsync（先持久化再通知）。忽略 JSONL 末尾可能存在的残行。 */
export function readEventsSync(file) {
  if (!existsSync(file)) return [];
  const raw = readFileSync(file, 'utf8');
  const lines = raw.split('\n');
  const out = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && Number.isInteger(parsed.seq) && typeof parsed.type === 'string') out.push(parsed);
    } catch {
      // 末尾半行（进程崩溃/并发写入）：跳过；后面的有效行照常读
    }
  }
  return out;
}

export function readEvents(jobsRoot, jobId, { afterSeq = 0 } = {}) {
  if (!validJobId(jobId)) return [];
  return readEventsSync(jobPaths(jobsRoot, jobId).events).filter((event) => event.jobId === jobId && event.seq > afterSeq).sort((a, b) => a.seq - b.seq);
}

function appendLineDurable(file, line) {
  try {
    const size = statSync(file).size;
    if (size > 0) {
      const fd = openSync(file, 'r');
      let last = 0;
      try {
        const buffer = Buffer.alloc(1);
        readSync(fd, buffer, 0, 1, size - 1);
        last = buffer[0];
      } finally { closeSync(fd); }
      // 上一次崩溃留下的 JSONL 残行没有换行：补一个换行，让残行作为无效行被忽略，新事件仍可解析
      if (last !== 0x0a) {
        const fix = openSync(file, 'a');
        try { writeFileSync(fix, '\n'); fsyncSync(fix); } finally { closeSync(fix); }
      }
    }
  } catch {
    // 文件还不存在：交给下面的 append 创建
  }
  const fd = openSync(file, 'a');
  try {
    writeFileSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** 在 jobs 事务锁内追加事件、递增 seq 并更新 state.lastEventSeq；state 原子写。 */
export async function emitJobEvent(jobsRoot, jobId, payload, { now = () => new Date(), syncState } = {}) {
  return withJobRegistry(jobsRoot, async () => {
    const paths = jobPaths(jobsRoot, jobId);
    const state = readStateSync(paths.state);
    if (!state) throw new Error(`Unknown job: ${jobId}`);
    const existing = readEventsSync(paths.events);
    const seq = Math.max(state.lastEventSeq ?? 0, ...existing.map((event) => event.seq ?? 0)) + 1;
    const at = iso(now());
    const event = {
      schemaVersion: JOB_SCHEMA_VERSION, seq, jobId, runId: state.runId, at,
      type: payload.type, status: payload.status ?? state.status,
      ...(payload.phase ? { phase: payload.phase } : {}),
      ...(payload.machine ? { machine: payload.machine } : {}),
      ...(payload.shard ? { shard: payload.shard } : {}),
      ...(payload.reason ? { reason: short(payload.reason, 500) } : {}),
      ...(payload.reportPath ? { reportPath: payload.reportPath } : {}),
      ...(payload.exitCode !== undefined && payload.exitCode !== null ? { exitCode: payload.exitCode } : {}),
      ...(payload.counts ? { counts: payload.counts } : {}),
      ...(payload.nextStep ? { nextStep: short(payload.nextStep, 300) } : {}),
    };
    if (!EVENT_TYPES.includes(event.type)) throw new Error(`Unknown job event type: ${event.type}`);
    appendLineDurable(paths.events, eventLine(event));
    state.lastEventSeq = seq;
    state.updatedAt = at;
    if (syncState) state.status = syncState;
    await writeJson(paths.state, state);
    return event;
  });
}

/**
 * 幂等消费事件：按 jobId + seq > 已记录游标调用 handler；handler 成功后才前移 cursor。
 * 断线后从 cursor 续读；JSONL 残尾由 readEventsSync 忽略。跨崩溃不承诺恰好一次。
 */
export async function consumeJobEvents({ jobsRoot, jobId, subscriber, handler, now = () => new Date() }) {
  if (typeof subscriber !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(subscriber)) throw new Error('subscriber must be a safe short name');
  const paths = jobPaths(jobsRoot, jobId);
  const cursorFile = join(paths.dir, 'subscribers', `${subscriber}.json`);
  const cursor = readStateSync(cursorFile) ?? { subscriber, jobId, lastEventSeq: 0 };
  const events = readEvents(jobsRoot, jobId, { afterSeq: cursor.lastEventSeq ?? 0 });
  const handled = [];
  for (const event of events) {
    await handler(event);
    cursor.lastEventSeq = event.seq;
    cursor.updatedAt = iso(now());
    await writeJson(cursorFile, cursor);
    handled.push(event.seq);
  }
  return { handled, lastEventSeq: cursor.lastEventSeq };
}

/** 摘要默认最多 40 行 / 8 KiB（完整日志仍在 stdout.log / stderr.log 与报告里）。 */
export function boundedSummary(input, { maxLines = SUMMARY_MAX_LINES, maxBytes = SUMMARY_MAX_BYTES } = {}) {
  const lines = Array.isArray(input) ? input.map(String) : String(input ?? '').split('\n');
  let out = lines.length > maxLines ? [...lines.slice(0, maxLines - 1), `…（省略 ${lines.length - maxLines + 1} 行）`] : [...lines];
  const suffix = '\n…（摘要已按 8 KiB 截断）';
  let text = out.join('\n');
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  while (out.length > 0) {
    const candidate = out.join('\n') + suffix;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) return candidate;
    out.pop();
  }
  const chars = [...suffix.trimStart()];
  while (chars.length && Buffer.byteLength(chars.join(''), 'utf8') > maxBytes) chars.pop();
  return chars.join('');
}

function reportCounts(report) {
  const tests = (report?.phases ?? []).flatMap((phase) => phase.tests ?? []);
  const count = (...statuses) => tests.filter((test) => statuses.includes(test.status)).length;
  return {
    passed: count('passed', 'expected'),
    failed: count('failed', 'unexpected', 'timedOut', 'interrupted', 'flaky'),
    skipped: Math.max(Number(report?.unexpectedSkips ?? 0), count('skipped', 'todo')),
    blocked: report?.status === 'blocked' ? 1 : 0,
    notRun: count('notRun'),
  };
}

/** 从终态 state + 报告摘要生成有界文本与结构化 summary。 */
export function buildJobSummary(state, report = null) {
  const counts = report ? reportCounts(report) : null;
  const lines = [
    `job ${state.jobId} · ${state.status}${state.substatus ? ` (${state.substatus})` : ''}`,
    `runId ${state.reportRunId ?? state.runId}`,
    `exitCode ${state.exitCode ?? 'null'} · status ${state.status}`,
    state.reportPath ? `report ${state.reportPath}` : 'report —',
    state.reason ? `reason ${short(state.reason, 400)}` : null,
    counts ? `counts passed=${counts.passed} failed=${counts.failed} skipped=${counts.skipped} blocked=${counts.blocked}` : null,
    state.pendingRegression ? `待回归 · ${state.pendingRegression.count} 批` : null,
  ].filter(Boolean);
  for (const phase of report?.phases ?? []) {
    lines.push(`phase ${phase.id} · ${phase.status}${phase.durationMs != null ? ` · ${Math.round(phase.durationMs)} ms` : ''}`);
  }
  const failedTests = (report?.phases ?? []).flatMap((phase) => phase.tests ?? []).filter((test) => ['failed', 'unexpected', 'timedOut', 'interrupted'].includes(test.status));
  for (const test of failedTests.slice(0, 5)) {
    lines.push(`failed [${test.machine ?? 'local'}] ${short(test.id, 180)}${test.error ? ' · ' + short(test.error, 180) : ''}`);
  }
  if (failedTests.length > 5) lines.push(`…另有 ${failedTests.length - 5} 条失败用例（见报告）`);
  if (state.nextStep) lines.push(`next ${short(state.nextStep, 300)}`);
  const text = boundedSummary(lines);
  return {
    schemaVersion: JOB_SCHEMA_VERSION,
    jobId: state.jobId,
    runId: state.runId,
    reportRunId: state.reportRunId ?? null,
    status: state.status,
    substatus: state.substatus ?? null,
    exitCode: state.exitCode ?? null,
    reason: state.reason ?? null,
    reportPath: state.reportPath ?? null,
    counts,
    pendingRegression: state.pendingRegression ?? null,
    nextStep: state.nextStep ?? null,
    startedAt: state.startedAt ?? null,
    finishedAt: state.finishedAt ?? null,
    lines: text.split('\n'),
    text,
  };
}

/** 终态写入：只允许一次；先持久化事件再写 state（state 是权威终态）。 */
async function finalizeJob(jobsRoot, jobId, updates, { now = () => new Date(), events = [] } = {}) {
  return withJobRegistry(jobsRoot, async () => {
    const paths = jobPaths(jobsRoot, jobId);
    const state = readStateSync(paths.state);
    if (!state) throw new Error(`Unknown job: ${jobId}`);
    if (isTerminal(state.status)) return { state, already: true, events: [] };
    const at = iso(now());
    const existing = readEventsSync(paths.events);
    let seq = Math.max(state.lastEventSeq ?? 0, ...existing.map((event) => event.seq ?? 0));
    const written = [];
    const nextState = { ...state, ...updates, status: updates.status, finishedAt: updates.finishedAt ?? at, updatedAt: at };
    for (const payload of events) {
      seq += 1;
      const event = {
        schemaVersion: JOB_SCHEMA_VERSION, seq, jobId, runId: state.runId, at, type: payload.type,
        status: payload.status ?? nextState.status,
        ...(payload.phase ? { phase: payload.phase } : {}),
        ...(payload.machine ? { machine: payload.machine } : {}),
        ...(payload.shard ? { shard: payload.shard } : {}),
        ...(payload.reason ? { reason: short(payload.reason, 500) } : {}),
        ...(payload.reportPath ? { reportPath: payload.reportPath } : {}),
        ...(payload.exitCode !== undefined && payload.exitCode !== null ? { exitCode: payload.exitCode } : {}),
        ...(payload.counts ? { counts: payload.counts } : {}),
        ...(payload.nextStep ? { nextStep: short(payload.nextStep, 300) } : {}),
      };
      if (!EVENT_TYPES.includes(event.type)) throw new Error(`Unknown job event type: ${event.type}`);
      appendLineDurable(paths.events, eventLine(event));
      written.push(event);
    }
    nextState.lastEventSeq = seq;
    await writeJson(paths.state, nextState);
    return { state: nextState, already: false, events: written };
  });
}

// ---------------------------------------------------------------------------
// CLI 参数白名单与规范化
// ---------------------------------------------------------------------------

const VERIFY_ARG_SPECS = {
  '--scope': { takesValue: true, multiple: true },
  // --only home,supermarket：只验证点名的域（范围随计划参数带给每台测试机）
  '--only': { takesValue: true, multiple: true },
  '--level': { takesValue: true },
  '--coverage': { takesValue: true },
  '--allow-full': { takesValue: false },
  '--keep-going': { takesValue: false },
  '--force': { takesValue: false },
  '--include-quarantined': { takesValue: false },
  '--local-only': { takesValue: false },
  '--base': { takesValue: true },
  '--head': { takesValue: true },
  '--regression-task': { takesValue: true, multiple: true },
  '--retry-failed': { takesValue: 'optional' },
  '--reuse': { takesValue: false },
};
const FORBIDDEN_VERIFY_ARGS = new Set(['--json', '--dry-run', '--check-machine', '--inject']);

/** 只接受 verify 的白名单参数；返回规范化 argv（不执行 shell，全部作为数组传给 node）。 */
export function parseVerifyArgs(input = []) {
  const argv = [...input];
  if (argv[0] === '--') argv.shift();
  const out = [];
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (typeof token !== 'string' || !token.startsWith('--')) throw new Error(`verify:job start 不接受位置参数或任意命令：${String(token)}`);
    if (FORBIDDEN_VERIFY_ARGS.has(token)) throw new Error(`verify:job start 不接受 ${token}`);
    if (/[\r\n\0]/.test(token)) throw new Error('verify:job arguments must be single-line');
    const spec = VERIFY_ARG_SPECS[token];
    if (!spec) throw new Error(`Unknown verify:job start option: ${token}`);
    if (!spec.takesValue) { out.push(token); continue; }
    if (spec.takesValue === 'optional') {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) { out.push(token, 'latest'); continue; }
      if (/[\r\n\0]/.test(next)) throw new Error('verify:job arguments must be single-line');
      out.push(token, next);
      index += 1;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
    if (/[\r\n\0]/.test(value)) throw new Error('verify:job arguments must be single-line');
    out.push(token, value);
    index += 1;
  }
  const level = out.lastIndexOf('--level');
  const coverage = out.lastIndexOf('--coverage');
  validateVerificationOptions({
    level: level === -1 ? undefined : out[level + 1],
    scopes: out.flatMap((arg, index) => arg === '--scope' ? [out[index + 1]] : []),
    only: out.flatMap((arg, index) => arg === '--only' ? [out[index + 1]] : []),
    coverage: coverage === -1 ? undefined : out[coverage + 1],
    allowFull: out.includes('--allow-full'),
  });
  // 71 号统一策略/组合/环境边界复核（起 supervisor 进程前拒绝无授权 T4、冲突模式/机器参数、越权环境变量等）
  normalizeVerifyRequest({ argv: out, dryRun: false });
  return out;
}

// 2026-12-26 收口：verify:job 只跑本机受管任务；多机回归统一走 TestHub。
function parseMode() {
  return 'local';
}

function valueAfter(argv, flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : null;
}

// ---------------------------------------------------------------------------
// 状态查询 / 终态判定
// ---------------------------------------------------------------------------

const exitCodeForStatus = (status, state) => {
  if (Number.isInteger(state?.exitCode) && status !== 'ERROR' && status !== 'CANCELLED') return state.exitCode;
  if (status === 'PASS') return 0;
  if (status === 'FAIL') return 1;
  if (status === 'STALE') return 3;
  if (status === 'CANCELLED') return 130;
  return 2; // BLOCKED / ERROR
};

function publicState(state, jobsRoot) {
  if (!state) return null;
  const paths = state.paths?.dir ? state.paths : jobPaths(jobsRoot, state.jobId);
  const supervisorStatus = state.supervisor ? ownerStatus(state.supervisor) : null;
  const effectiveStatus = isTerminal(state.status) ? state.status
    : supervisorStatus === 'dead' ? 'ERROR' : state.status;
  return {
    ...state,
    paths,
    supervisorStatus,
    effectiveStatus,
    effectiveReason: effectiveStatus === 'ERROR' && !isTerminal(state.status) ? 'supervisor 已退出但没有写入终态；可由 wait/result 触发安全回收' : state.reason ?? null,
  };
}

/** 把已退出 supervisor 留下的非终态 job 安全收尾：确认 owner/受管进程/租约状态后才写 ERROR，不误杀活进程。 */
export async function reconcileJob(jobsRoot, jobId, { now = () => new Date() } = {}) {
  const paths = jobPaths(jobsRoot, jobId);
  let state = readStateSync(paths.state);
  if (!state) return { state: null, pending: false, reason: 'unknown job' };
  if (isTerminal(state.status)) return { state, pending: false };
  // 极端情况下事件已写但 state 终态未写：按 completed 事件恢复
  const completed = readEventsSync(paths.events).find((event) => event.type === 'completed');
  if (completed) {
    const finished = await finalizeJob(jobsRoot, jobId, {
      status: completed.status, exitCode: completed.exitCode ?? exitCodeForStatus(completed.status, null),
      reason: completed.reason ?? state.reason ?? null, reportPath: completed.reportPath ?? state.reportPath ?? null,
      counts: completed.counts ?? null, nextStep: completed.nextStep ?? null,
    }, { now });
    return { state: finished.state, pending: false };
  }
  if (!state.supervisor) {
    const age = now().getTime() - Date.parse(state.createdAt ?? 0);
    if (age >= 30_000 && state.owner && ownerStatus(state.owner) === 'dead') {
      const result = await finalizeJob(jobsRoot, jobId, {
        status: 'ERROR', exitCode: 2, reason: 'supervisor 没有启动（starter 已退出）',
        nextStep: `重新运行 node tools/testing/jobs.mjs start -- ${state.argv.join(' ')}`,
      }, { now, events: [{ type: 'action_required', status: 'ERROR', reason: 'supervisor 没有启动，需要重新提交任务' }, { type: 'completed', status: 'ERROR', exitCode: 2, counts: null }] });
      return { state: result.state, pending: false };
    }
    return { state, pending: true, reason: 'waiting for supervisor to start' };
  }
  const live = ownerStatus(state.supervisor);
  if (live !== 'dead') return { state, pending: live === 'live-or-reused' || live === 'unknown', reason: `supervisor ${live}` };
  // The supervisor may have registered a guard after our first read and before exiting.
  state = readStateSync(paths.state) ?? state;
  if (isTerminal(state.status)) return { state, pending: false };
  if (state.guardOwner && ownerStatus(state.guardOwner) !== 'dead') {
    return { state, pending: true, reason: 'supervisor 已退出，正在等待受管进程清理' };
  }
  // supervisor 确认退出：若它登记的租约还在，必须先确认持有者与受管进程全部退出才回收，活/确认不了的不动
  const lease = state.heavyLeaseToken ? (await queueStatus()).lease : null;
  if (lease?.token && lease.token === state.heavyLeaseToken) {
    const liveness = leaseLiveness(lease);
    if (!liveness.dead) {
      return { state, pending: true, reason: 'supervisor 已退出但受管进程/租约尚未确认清理，不回收' };
    }
    try {
      await recoverLease(state.heavyLeaseToken);
    } catch (error) {
      if (!/No matching heavy resource lease/.test(error.message)) return { state, pending: true, reason: error.message };
    }
  }
  const reason = 'supervisor 已退出但没有写入终态（PID/启动时刻确认已退出）';
  const result = await finalizeJob(jobsRoot, jobId, {
    status: 'ERROR', exitCode: 2, reason,
    nextStep: `查看 ${paths.stderr} 后重新运行 node tools/testing/jobs.mjs start -- ${state.argv.join(' ')}`,
  }, { now, events: [{ type: 'action_required', status: 'ERROR', reason }, { type: 'completed', status: 'ERROR', exitCode: 2, counts: null, nextStep: '重新提交任务' }] });
  return { state: result.state, pending: false };
}

// ---------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------

async function activeJobs(jobsRoot) {
  if (!existsSync(jobsRoot)) return [];
  const out = [];
  for (const name of readdirSync(jobsRoot)) {
    if (!validJobId(name)) continue;
    const state = readStateSync(jobPaths(jobsRoot, name).state);
    if (state) out.push(state);
  }
  return out;
}

export async function activeWorkspaceJobIds(jobsRoot, workspace) {
  const path = canonicalPath(workspace);
  const jobs = await activeJobs(jobsRoot);
  return jobs.filter(state => {
    if (isTerminal(state.status) || !state.workspace?.root || canonicalPath(state.workspace.root) !== path) return false;
    if (!state.supervisor) {
      const age = Date.now() - Date.parse(state.createdAt);
      return !state.owner || !(age >= 30_000) || ownerStatus(state.owner) !== 'dead';
    }
    if (ownerStatus(state.supervisor) !== 'dead') return true;
    // The supervisor may have registered the guard since the initial read.
    const current = readStateSync(jobPaths(jobsRoot, state.jobId).state) ?? state;
    return !isTerminal(current.status) && !!current.guardOwner && ownerStatus(current.guardOwner) !== 'dead';
  }).map(state => state.jobId);
}

export async function startJob({
  root = process.cwd(), argv = [], now = () => new Date(), spawnImpl = spawn, env = process.env,
  verifyEntry = env[VERIFY_ENTRY_ENV] || defaultVerifyEntry,
  preflight = verifyEntry === defaultVerifyEntry ? verify : null,
} = {}) {
  const normalized = parseVerifyArgs(argv);
  const mode = parseMode(normalized);
  const ctx = repoContext(root);
  const jobsRoot = join(ctx.runtime, 'jobs');
  const headSha = git(root, ['rev-parse', 'HEAD']).trim();
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const workspaceFingerprint = fingerprint(root);
  const task = await readTaskForWorkspace(root).catch(() => null);
  let preview = null;
  if (preflight) {
    const code = await preflight({ args: normalized, cwd: ctx.root, onPreflight: (payload) => { preview = payload; } });
    if (code !== 0 || preview.status !== 'planned') return { preflight: preview, exitCode: code };
    if (preview.fullPlan.workspaceFingerprint !== workspaceFingerprint) {
      return { preflight: { ...preview, status: 'stale', error: 'Workspace contents changed during verification preflight' }, exitCode: 3 };
    }
  }
  const dedupeKey = JSON.stringify({
    workspace: ctx.root.replaceAll('\\', '/').toLowerCase(), workspaceFingerprint, argv: normalized, mode,
  });

  return withJobRegistry(jobsRoot, async () => {
    if (!existsSync(ctx.root)) throw new Error('The verification worktree was removed during preflight');
    const existingJobs = await activeJobs(jobsRoot);
    for (const existing of existingJobs) {
      if (existing.dedupeKey !== dedupeKey || isTerminal(existing.status)) continue;
      if (!existing.supervisor) {
        // starter 刚建完 state、detached supervisor 还没来得及登记的短暂窗口，也视为活跃以免并发重复执行
        const age = now().getTime() - Date.parse(existing.createdAt ?? 0);
        if (Number.isFinite(age) && age < 30_000) {
          return { deduplicated: true, state: existing, paths: existing.paths ?? jobPaths(jobsRoot, existing.jobId), resumeCommand: `node tools/testing/jobs.mjs wait ${existing.jobId}` };
        }
        continue;
      }
      const live = ownerStatus(existing.supervisor);
      if (live === 'live-or-reused' || (existing.guardOwner && ownerStatus(existing.guardOwner) !== 'dead')) {
        return {
          deduplicated: true,
          state: existing,
          paths: existing.paths ?? jobPaths(jobsRoot, existing.jobId),
          resumeCommand: `node tools/testing/jobs.mjs wait ${existing.jobId}`,
        };
      }
      if (live === 'dead') continue; // 旧 supervisor 已退出；新任务可以继续，旧 job 由 reconcile 收尾
    }
    const jobId = newJobId(now());
    const runId = randomUUID();
    const paths = jobPaths(jobsRoot, jobId);
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.stdout, '', { flag: 'w' });
    writeFileSync(paths.stderr, '', { flag: 'w' });
    const createdAt = iso(now());
    const state = {
      schemaVersion: JOB_SCHEMA_VERSION,
      jobId, runId,
      workspace: { root: ctx.root, gitCommonDir: ctx.gitRoot, jobsRoot },
      taskId: task?.taskId ?? null,
      branch, headSha, snapshotSha: null, workspaceFingerprint,
      planKey: null, evidenceKey: null,
      argv: normalized, mode,
      scope: normalized.flatMap((token, index) => token === '--scope' ? [normalized[index + 1]] : []),
      // --only 记展开后的域列表（active 展开、去重），和计划里的 only 一致
      only: normalizeOnlySyntax(normalized.flatMap((token, index) => token === '--only' ? [normalized[index + 1]] : [])),
      machines: valueAfter(normalized, '--machines'),
      keepGoing: normalized.includes('--keep-going'),
      retryOf: null,
      priority: 'normal',
      supervisor: null,
      heavyLeaseToken: null,
      owner: owner(),
      status: 'QUEUED',
      phase: 'queued', shard: null,
      reason: null, substatus: null, exitCode: null,
      reportPath: join(ctx.runtime, 'reports', runId, 'report.json'),
      reportRunId: null, counts: null, nextStep: null,
      dedupeKey,
      createdAt, updatedAt: createdAt, startedAt: null, finishedAt: null, heartbeatAt: null,
      cancelRequestedAt: null, lastEventSeq: 0,
      paths,
      estimatedSeconds: preview?.taskBudget.estimatedSeconds ?? null,
      pendingRegression: preview?.pendingRegression ?? null,
    };
    await writeJson(paths.state, state);
    appendLineDurable(paths.events, eventLine({
      schemaVersion: JOB_SCHEMA_VERSION, seq: 1, jobId, runId, at: createdAt, type: 'queued',
      status: 'QUEUED', reason: 'job created', ...(state.argv.length ? { nextStep: `node tools/testing/jobs.mjs wait ${jobId}` } : {}),
    }));
    state.lastEventSeq = 1;
    await writeJson(paths.state, state);
    // detached supervisor：stdin 关闭，stdout/stderr 落到日志文件；父 CLI 退出不影响它
    const outFd = openSync(paths.stdout, 'a');
    const errFd = openSync(paths.stderr, 'a');
    let child;
    try {
      const childEnv = {
        ...process.env, ...env, [RUN_ID_ENV]: runId, XW_JOBS_JOB_ID: jobId, [VERIFY_ENTRY_ENV]: verifyEntry,
      };
      // supervisor owns its process tree and cannot inherit a caller's heavy lease.
      delete childEnv.XIAOWANG_HEAVY_LEASE;
      delete childEnv.XIAOWANG_MANAGED_COMMAND;
      child = spawnImpl(process.execPath, [CLI_PATH, '__supervise', jobId, '--root', ctx.root], {
        cwd: ctx.root,
        env: childEnv,
        detached: true, windowsHide: true, stdio: ['ignore', outFd, errFd],
      });
      child.unref?.();
    } catch (error) {
      state.status = 'ERROR'; state.exitCode = 2; state.reason = '无法启动 supervisor: ' + error.message; state.finishedAt = iso(now());
      await writeJson(paths.state, state);
      throw error;
    } finally {
      closeSync(outFd);
      closeSync(errFd);
    }
    return { deduplicated: false, state, paths, resumeCommand: `node tools/testing/jobs.mjs wait ${jobId}` };
  });
}

// ---------------------------------------------------------------------------
// supervisor
// ---------------------------------------------------------------------------

function tailNewLines(path, state) {
  if (!existsSync(path)) return [];
  const size = statSync(path).size;
  if (size <= state.offset) return [];
  const length = Math.min(size - state.offset, 256 * 1024);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  let read = 0;
  try { read = readSync(fd, buffer, 0, length, state.offset); } finally { closeSync(fd); }
  state.offset += read;
  const bytes = buffer.subarray(0, read);
  const text = state.partial + (state.decoder ? state.decoder.write(bytes) : bytes.toString('utf8'));
  const lines = text.split(/\r?\n/);
  state.partial = lines.pop() ?? '';
  return lines;
}

function parseProgressLine(line, onPhase) {
  const clean = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
  let match = /^Running (\S+)$/.exec(clean);
  if (match) return { kind: 'phase', phase: match[1] };
  match = /^(?:Local\s+|Remote\s+|测试服\d+\s+)?([A-Za-z0-9_-]+)\s+(passed|failed|aborted)\s+\((\d+)\s*ms\)/.exec(clean);
  if (match) return { kind: 'phase_finished', phase: match[1], phaseStatus: match[2], durationMs: Number(match[3]) };
  match = /shard\s+([0-9]+)\s+(passed|failed)/i.exec(clean);
  if (match) return { kind: 'shard_finished', shard: match[1], phaseStatus: match[2] };
  return null;
}

function summarizeOutputError(output, fallback) {
  if (output?.error) return short(output.error, 500);
  if (output?.status === 'blocked') return short(output.error ?? 'blocked', 500);
  return fallback;
}

function validReportProblems(report, state, output) {
  const problems = [];
  if (!report || typeof report !== 'object') return ['report missing or unreadable'];
  if (report.status !== 'passed') problems.push(`report.status=${String(report.status)}`);
  if (report.exitCode !== 0) problems.push(`report.exitCode=${String(report.exitCode)}`);
  if (Array.isArray(report.notExecuted) && report.notExecuted.length) problems.push(`report.notExecuted=${report.notExecuted.length}`);
  if (Array.isArray(report.phases) && report.phases.length === 0) problems.push('report has no phases');
  if (state.workspaceFingerprint) {
    if (report.plan?.workspaceFingerprint !== state.workspaceFingerprint) problems.push('report workspaceFingerprint is missing or differs from job start');
  } else if (report.plan?.headSha !== state.headSha) {
    problems.push('report headSha differs from job start');
  }
  if (output?.status === 'reused') {
    if (!report.reportPath && !state.reportPath) problems.push('reused report path missing');
  } else if (report.runId && state.runId && report.runId !== state.runId) {
    problems.push(`report.runId=${report.runId} != job runId=${state.runId}`);
  }
  return problems;
}

/** 计算终态（纯函数，便于测试）：从退出码、stdout JSON 与加载后的报告判定 state/events。 */
export function classifyOutcome({ exitCode, output, report, reportError, state, cancelled = false, now = () => new Date() }) {
  const at = iso(now());
  if (cancelled || exitCode === 130) {
    return { status: 'CANCELLED', exitCode: 130, reason: 'cancelled by user request', substatus: null, nextStep: `重新运行 node tools/testing/jobs.mjs start -- ${state.argv.join(' ')}` };
  }
  if (exitCode === 3 || report?.status === 'stale' || output?.status === 'stale') {
    return { status: 'STALE', exitCode: 3, reason: short(report?.error ?? output?.error ?? 'workspace or environment changed during run (stale)', 500), substatus: null, nextStep: '工作区稳定后重跑' };
  }
  if (exitCode === 0) {
    if (!output || output.status === 'planned' || output.status === 'blocked') {
      return { status: 'ERROR', exitCode: 2, reason: 'exit 0 without a completed report: ' + summarizeOutputError(output, 'no output'), substatus: null, nextStep: '查看 stderr.log 后重跑' };
    }
    const problems = reportError ? [reportError] : validReportProblems(report, state, output);
    if (problems.length) {
      return { status: 'ERROR', exitCode: 2, reason: 'exit 0 but report is not valid: ' + problems.join('; '), substatus: null, nextStep: `检查 ${state.reportPath ?? '报告'} 后重跑` };
    }
    return { status: 'PASS', exitCode: 0, reason: null, substatus: null, nextStep: '无（通过）' };
  }
  if (exitCode === 1) {
    return { status: 'FAIL', exitCode: 1, reason: short(report?.error ?? output?.error ?? 'tests failed (exit 1)', 500), substatus: null, nextStep: `查看报告/日志：${state.reportPath ?? '报告'}` };
  }
  if (exitCode === 2 || report?.status === 'blocked' || output?.status === 'blocked') {
    const reasonRaw = report?.error ?? output?.error ?? 'blocked (exit 2)';
    const pendingReview = report?.visualInspection === 'reviewPending' || /视觉审阅未签全|reviewPending/.test(String(reasonRaw));
    return {
      status: 'BLOCKED', exitCode: 2, reason: short(reasonRaw, 500),
      substatus: pendingReview ? 'reviewPending' : null,
      nextStep: pendingReview ? '完成视觉审阅并签收后重跑' : '按原因处理环境/预检/阻塞项后重跑',
    };
  }
  return { status: 'ERROR', exitCode: 2, reason: report ? summarizeOutputError(output, `unexpected exit ${exitCode}`) : summarizeOutputError(output, `unexpected exit ${exitCode} without report`), substatus: null, nextStep: '查看 stderr.log 后重跑' };
}

/**
 * supervisor 主体。CLI 的 `__supervise` 用默认选项运行真实 verify；测试可注入 runVerify/now 驱动假时钟与假进程。
 */
export async function superviseJob(jobId, {
  root = process.cwd(), now = () => new Date(), heartbeatMs = HEARTBEAT_MS, cancelPollMs = 250,
  verifyEntry = process.env[VERIFY_ENTRY_ENV] || defaultVerifyEntry,
  runVerify = null, skipLease = false, env = process.env,
} = {}) {
  const ctx = repoContext(root);
  const jobsRoot = join(ctx.runtime, 'jobs');
  const paths = jobPaths(jobsRoot, jobId);
  const initial = readStateSync(paths.state);
  if (!initial) throw new Error(`Unknown job: ${jobId}`);
  if (isTerminal(initial.status)) return initial;
  const cancelAbort = new AbortController();
  let cancelRequested = false;
  const tail = { offset: 0, partial: '' };
  let heartbeatTimer = null;
  let pollTimer = null;

  const updateState = async (mutate) => withJobRegistry(jobsRoot, async () => {
    const state = readStateSync(paths.state);
    if (!state || isTerminal(state.status)) return state;
    const result = mutate(state);
    if (result && typeof result.then === 'function') await result;
    state.updatedAt = iso(now());
    await writeJson(paths.state, state);
    return state;
  });

  const emit = async (payload) => {
    try { await emitJobEvent(jobsRoot, jobId, payload, { now }); } catch { /* 事件失败不改变测试结果 */ }
  };

  const checkCancel = () => {
    if (cancelRequested) return;
    if (existsSync(paths.cancel)) {
      cancelRequested = true;
      try { cancelAbort.abort(new Error('cancelled by user request')); } catch { /* ignore */ }
    }
  };

  const pollProgress = async () => {
    let lines;
    try { lines = tailNewLines(paths.stderr, tail); } catch { return; }
    if (!lines.length) return;
    let phaseChanged = null;
    for (const line of lines) {
      const parsed = parseProgressLine(line);
      if (!parsed) continue;
      if (parsed.kind === 'phase') {
        phaseChanged = parsed.phase;
        await updateState((state) => { state.phase = parsed.phase; });
      } else if (parsed.kind === 'phase_finished') {
        await updateState((state) => { state.phase = parsed.phase; });
        await emit({ type: 'phase_finished', phase: parsed.phase, status: 'RUNNING', reason: parsed.phaseStatus, ...(parsed.durationMs != null ? {} : {}) });
      } else if (parsed.kind === 'shard_finished') {
        await emit({ type: 'shard_finished', shard: parsed.shard, status: 'RUNNING', reason: parsed.phaseStatus });
      }
    }
    if (phaseChanged) await updateState((state) => { state.phase = phaseChanged; });
  };

  // Claim the job before a guard can register or launch.
  let ownsJob = false;
  const claimed = await updateState((state) => {
    if (state.supervisor) return;
    ownsJob = true;
    state.supervisor = owner();
    state.heartbeatAt = iso(now());
    state.reason = skipLease ? 'starting verification' : 'waiting for heavy test slot';
  });
  if (!ownsJob) return claimed;
  checkCancel();
  pollTimer = setInterval(() => { checkCancel(); void pollProgress().catch(() => {}); }, cancelPollMs);
  pollTimer.unref?.();
  heartbeatTimer = setInterval(() => { void updateState((state) => { state.heartbeatAt = iso(now()); }).catch(() => {}); }, heartbeatMs);
  heartbeatTimer.unref?.();

  let exitCode = null;
  let cancelled = false;
  let failure = null;
  try {
    const run = async ({ env: leaseEnv = process.env, signal = cancelAbort.signal, token = null } = {}) => {
      await updateState((state) => {
        state.status = 'RUNNING';
        state.startedAt = state.startedAt ?? iso(now());
        state.phase = 'starting';
        state.heavyLeaseToken = token;
        state.reason = null;
      });
      const reason = token ? 'acquired heavy lease' : 'direct run (test mode)';
      await emit({ type: 'started', status: 'RUNNING', reason });
      checkCancel();
      if (signal.aborted) return 130;
      const runEnv = { ...leaseEnv, ...env, [RUN_ID_ENV]: initial.runId, XW_JOBS_JOB_ID: jobId, XW_VERIFY_MANAGED_CHILD: '1',
        XW_VERIFY_WORKSPACE_FINGERPRINT: initial.workspaceFingerprint };
      if (token) runEnv.XIAOWANG_HEAVY_LEASE = token;
      else delete runEnv.XIAOWANG_HEAVY_LEASE;
      if (runVerify) return runVerify({ jobId, argv: initial.argv, env: runEnv, signal, root, now });
      // 多机自适应 domain 回归单批可远超 6 小时：受管上限放宽到 12 小时（unit 级预算仍由调度器与 phase-exec 各自约束）
      const options = { cwd: root, env: runEnv, signal, timeoutMs: 12 * 60 * 60_000, unitId: `job:${jobId}`, attempt: 1, category: 'other' };
      const argv = [verifyEntry, ...initial.argv, '--json'];
      return runManaged(process.execPath, argv, options);
    };
    if (skipLease) exitCode = await run();
    else {
      const onQueued = () => { void updateState((state) => { if (state.status === 'QUEUED') state.reason = 'waiting for heavy test slot'; }); };
      exitCode = await withHeavyLease(run, {
        taskId: initial.taskId ?? `job:${jobId}`,
        priority: initial.priority ?? 'normal',
        worktree: root,
        signal: cancelAbort.signal,
        onQueued,
      });
    }
    cancelled = cancelAbort.signal.aborted;
  } catch (error) {
    if (cancelRequested || cancelAbort.signal.aborted || error?.name === 'AbortError' || /cancelled|abort/i.test(String(error?.message))) {
      cancelled = true;
      exitCode = 130;
    } else {
      failure = error;
      exitCode = 2;
    }
  } finally {
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
  }
  await pollProgress().catch(() => {});

  // 读 stdout.log（distribute --json 的唯一 JSON 输出）和对应报告；日志已落盘
  let output = null;
  let outputError = null;
  try {
    const raw = readFileSync(paths.stdout, 'utf8').trim();
    if (raw) {
      try { output = JSON.parse(raw); } catch (error) {
        // 容错：日志前面若混入非 JSON 行，取最后一个以 { 开头的块（不常见；仍要求完整 JSON）
        const start = raw.lastIndexOf('\n{');
        if (start >= 0) {
          try { output = JSON.parse(raw.slice(start + 1)); } catch (inner) { outputError = `stdout JSON 解析失败: ${inner.message}`; }
        } else outputError = `stdout JSON 解析失败: ${error.message}`;
      }
    } else outputError = 'stdout 为空（没有报告）';
  } catch (error) {
    outputError = '读取 stdout.log 失败: ' + error.message;
  }
  let report = null;
  let reportError = null;
  const reportPath = output?.reportPath ?? initial.reportPath ?? null;
  if (reportPath && existsSync(reportPath)) {
    try { report = JSON.parse(readFileSync(reportPath, 'utf8')); } catch (error) { reportError = `报告 JSON 读取失败: ${error.message}`; }
  } else if (!cancelled && !failure) {
    reportError = `报告不存在: ${reportPath ?? '(unknown)'}`;
  }
  const stateNow = readStateSync(paths.state) ?? initial;
  const outcome = failure
    ? { status: 'ERROR', exitCode: 2, reason: short(failure.message, 500), substatus: null, nextStep: '查看 stderr.log 后重跑' }
    : classifyOutcome({ exitCode, output, report, reportError, state: stateNow, cancelled, now });
  const counts = report ? reportCounts(report) : null;
  const persistedReportPath = reportPath ?? null;
  const pendingRegression = output?.pendingRegression ?? null;
  const summaryState = { ...stateNow, ...outcome, reportPath: persistedReportPath, counts, pendingRegression, reportRunId: report?.runId ?? null, nextStep: outcome.nextStep };
  const summary = buildJobSummary(summaryState, report);
  try { await writeJson(paths.summary, summary); } catch { /* 摘要写失败不回滚终态 */ }

  const events = [];  if (!cancelled && outcome.status === 'FAIL' && !stateNow.keepGoing) {
    events.push({ type: 'failure_detected', status: outcome.status, reason: outcome.reason, reportPath: persistedReportPath, exitCode: outcome.exitCode });
  }
  if (outcome.status === 'BLOCKED' || outcome.status === 'ERROR') {
    events.push({ type: 'action_required', status: outcome.status, reason: outcome.reason, reportPath: persistedReportPath, exitCode: outcome.exitCode });
  }
  events.push({
    type: 'completed', status: outcome.status, reason: outcome.reason, reportPath: persistedReportPath, exitCode: outcome.exitCode,
    counts, nextStep: outcome.nextStep,
  });
  const finalized = await finalizeJob(jobsRoot, jobId, {
    status: outcome.status, exitCode: outcome.exitCode, reason: outcome.reason, substatus: outcome.substatus ?? null,
    reportPath: persistedReportPath, reportRunId: report?.runId ?? null, counts, pendingRegression, nextStep: outcome.nextStep,
    planKey: report?.plan ? report.key ?? null : null, evidenceKey: report?.key ?? null,
    snapshotSha: report?.distributed?.remoteHead ?? stateNow.snapshotSha ?? null,
    phase: outcome.status === 'PASS' ? 'done' : stateNow.phase,
    ...(outcome.status === 'CANCELLED' ? { cancelRequestedAt: stateNow.cancelRequestedAt ?? iso(now()) } : {}),
  }, { now, events });
  const finalSummary = buildJobSummary(finalized.state, report);
  try { await writeJson(paths.summary, finalSummary); } catch { /* 摘要写失败不回滚终态 */ }
  return finalized.state;
}

// ---------------------------------------------------------------------------
// wait / cancel / result / list / status
// ---------------------------------------------------------------------------

/**
 * 一次等待终态：先建立 fs.watch 再读状态避免竞态；默认 30s 低频恢复；观察超时/断开不取消 job。
 * 返回 { state, timedOut }；state 可能仍非终态（timeout 或未完成）。
 */
export async function waitForJob({
  jobsRoot, jobId, timeoutMs = 0, recoveryMs = WAIT_RECOVERY_MS, now = () => new Date(), useWatch = true, onRecovery,
} = {}) {
  const paths = jobPaths(jobsRoot, jobId);
  if (!validJobId(jobId) || !existsSync(paths.state)) return { state: null, timedOut: false, unknown: true };
  let watcher = null;
  let wake = null;
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : null;
  try {
    if (useWatch) {
      try { watcher = watch(paths.dir, () => { wake?.(); }); } catch { watcher = null; }
    }
    for (;;) {
      const state = readStateSync(paths.state);
      if (state && isTerminal(state.status)) return { state, timedOut: false };
      let reconciled = null;
      try { reconciled = await reconcileJob(jobsRoot, jobId, { now }); } catch { reconciled = null; }
      if (reconciled?.state && isTerminal(reconciled.state.status)) return { state: reconciled.state, timedOut: false };
      onRecovery?.(reconciled);
      const remaining = deadline === null ? recoveryMs : Math.max(0, Math.min(recoveryMs, deadline - Date.now()));
      if (remaining <= 0) return { state: readStateSync(paths.state), timedOut: true };
      await new Promise((done) => {
        let finished = false;
        const finish = () => { if (finished) return; finished = true; clearTimeout(timer); wake = null; done(); };
        const timer = setTimeout(finish, Math.max(1, remaining));
        wake = finish;
      });
    }
  } finally {
    try { watcher?.close(); } catch { /* ignore */ }
  }
}

/** Read live startup acknowledgments from the durable stderr log without taking a job lease. */
export async function watchJobStartup({
  jobsRoot, jobId, timeoutMs = 60_000, recoveryMs = 2_000, onUpdate = () => {}, useWatch = true,
} = {}) {
  if (!validJobId(jobId)) return { status: 'unknown', machines: [] };
  const paths = jobPaths(jobsRoot, jobId);
  if (!existsSync(paths.state)) return { status: 'unknown', machines: [] };
  const machines = new Map();
  const tail = { offset: 0, partial: '', decoder: new StringDecoder('utf8') };
  const deadline = Date.now() + timeoutMs;
  const snapshot = (status, extras = {}) => ({ status, jobId, machines: [...machines.values()], ...extras });
  let watcher;
  let wake;
  try {
    if (useWatch) {
      try { watcher = watch(paths.dir, (_type, file) => { if (!file || file === 'stderr.log' || file === 'state.json') wake?.(); }); } catch { /* bounded recovery checks below */ }
    }
    for (;;) {
      const state = readStateSync(paths.state);
      let eventStatus = null;
      let detail = null;
      let previousOffset;
      do {
        previousOffset = tail.offset;
        for (const line of tailNewLines(paths.stderr, tail)) {
          const marker = /^Startup - (complete|local-only)(?: (.*))?$/.exec(line);
          if (marker) {
            [, eventStatus, detail] = marker;
            break;
          }
          const match = /^Startup (\S+) (checking|failed|prepared|launching|running|launch-failed|unassigned)(?: (.*))?$/.exec(line);
          if (!match || match[1] === '-') continue;
          const [, machine, status, reason = ''] = match;
          const previous = machines.get(machine);
          if (previous?.status === status && previous.reason === reason) continue;
          const update = { machine, status, reason };
          machines.set(machine, update);
          onUpdate(update);
        }
      } while (!eventStatus && tail.offset !== previousOffset);
      if (eventStatus) return snapshot(eventStatus, { detail: detail ?? null });
      if (state?.mode === 'local') return snapshot('local-only');
      if (isTerminal(state?.status) || (state?.supervisor && ownerStatus(state.supervisor) === 'dead')) {
        return snapshot('job-finished', { jobStatus: isTerminal(state.status) ? state.status : 'ERROR' });
      }
      const remaining = Math.min(recoveryMs, deadline - Date.now());
      if (remaining <= 0) return snapshot('timed-out');
      await new Promise((done) => {
        const finish = () => { clearTimeout(timer); wake = null; done(); };
        const timer = setTimeout(finish, remaining);
        wake = finish;
      });
    }
  } finally {
    watcher?.close();
  }
}

export async function cancelJob(jobsRoot, jobId, { now = () => new Date(), timeoutMs = 15_000, useWatch = true } = {}) {
  const paths = jobPaths(jobsRoot, jobId);
  if (!validJobId(jobId) || !existsSync(paths.state)) throw new Error(`Unknown job: ${jobId}`);
  const state = readStateSync(paths.state);
  if (!state) throw new Error(`Unknown job: ${jobId}`);
  if (isTerminal(state.status)) return { state, already: true };
  if (!existsSync(paths.cancel)) {
    await withJobRegistry(jobsRoot, async () => {
      const current = readStateSync(paths.state);
      if (!current || isTerminal(current.status)) return;
      writeFileSync(paths.cancel, JSON.stringify({ requestedAt: iso(now()), requestedBy: owner() }) + '\n', { flag: 'wx' });
      current.cancelRequestedAt = iso(now());
      current.updatedAt = iso(now());
      await writeJson(paths.state, current);
    });
  }
  const waited = await waitForJob({ jobsRoot, jobId, timeoutMs, recoveryMs: Math.min(1000, timeoutMs || 1000), now, useWatch });
  return { state: waited.state, already: false, timedOut: waited.timedOut };
}

export async function listJobs(jobsRoot, { now = () => new Date() } = {}) {
  const jobs = [];
  for (const state of await activeJobs(jobsRoot)) {
    const current = publicState(state, jobsRoot);
    if (!isTerminal(current.status) && current.supervisorStatus === 'dead') {
      try {
        const reconciled = await reconcileJob(jobsRoot, state.jobId, { now });
        if (reconciled.state) Object.assign(current, publicState(reconciled.state, jobsRoot));
      } catch { /* 只读列表不让单个 job 失败 */ }
    }
    jobs.push({
      jobId: current.jobId, runId: current.runId, status: current.status, effectiveStatus: current.effectiveStatus,
      substatus: current.substatus ?? null, exitCode: current.exitCode ?? null, phase: current.phase ?? null,
      createdAt: current.createdAt, startedAt: current.startedAt ?? null, finishedAt: current.finishedAt ?? null,
      argv: current.argv, branch: current.branch, taskId: current.taskId ?? null,
      reportPath: current.reportPath ?? null, dir: current.paths.dir,
      reason: current.reason ?? current.effectiveReason ?? null,
    });
  }
  return jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const JOB_USAGE = `用法（在仓库根目录）：
  npm run verify:job -- start [--json] [-- <verify 参数>]
  npm run verify:job -- status <jobId> [--json]
  npm run verify:job -- startup <jobId> [--timeout-ms N] [--json]
  npm run verify:job -- wait <jobId> [--timeout-ms N] [--json]
  npm run verify:job -- result <jobId> [--json]
  npm run verify:job -- list [--json]
  npm run verify:job -- cancel <jobId> [--timeout-ms N]

说明：start 只接受本机 verify 的白名单参数（scope/only/level/keep-going/force/include-quarantined/local-only/base/head/regression-task/retry-failed/reuse），不接受任意 shell 字符串。
startup 观察各机器的准备和实际启动确认，默认等待 60 秒；wait 等待整轮结束。观察者超时/断开不会取消测试。start 默认返回 jobId/runId、状态、日志/事件/报告路径与恢复命令。
退出码：0 pass / status、list 查询成功；1 fail；2 blocked/error/用法或输入错误；3 stale；130 cancelled；wait 超时 124。`;

function printJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function formatStart(result) {
  if (result.deduplicated) {
    return [
      `已存在活跃任务，复用 ${result.state.jobId}`,
      `runId ${result.state.runId}`,
      `status ${result.state.status}`,
      `startup: node tools/testing/jobs.mjs startup ${result.state.jobId}`,
      `resume ${result.resumeCommand}`,
    ].join('\n');
  }
  const { state, paths, resumeCommand } = result;
  return [
    `job ${state.jobId} queued`,
    `runId ${state.runId}`,
    `status ${state.status}`,
    `logs ${paths.stdout} | ${paths.stderr}`,
    `events ${paths.events}`,
    `state ${paths.state}`,
    `report ${state.reportPath}`,
    `estimatedSeconds ${state.estimatedSeconds ?? 'unknown（以 supervisor 实际计划/报告为准）'}`,
    ...(state.pendingRegression ? [`待回归 · ${state.pendingRegression.count} 批`] : []),
    `resume ${resumeCommand}`,
    `startup: node tools/testing/jobs.mjs startup ${state.jobId}`,
    `status: node tools/testing/jobs.mjs status ${state.jobId}`,
    `result: node tools/testing/jobs.mjs result ${state.jobId}`,
  ].join('\n');
}

function printSummary(summary) {
  process.stdout.write(summary.text + '\n');
}

async function runCli(argv, { cwd = process.cwd(), io = { out: console.log, err: console.error }, env = process.env } = {}) {
  const args = [...argv];
  if (args[0] === '--') args.shift();
  const command = args.shift();
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    io.out(JOB_USAGE);
    return 0;
  }
  const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
  const ctx = repoContext(root);
  const jobsRoot = join(ctx.runtime, 'jobs');
  const json = args.includes('--json');
  const withoutJson = args.filter((token) => token !== '--json');
  const timeoutIndex = withoutJson.indexOf('--timeout-ms');
  let timeoutMs = null;
  if (timeoutIndex >= 0) {
    const raw = withoutJson[timeoutIndex + 1];
    timeoutMs = Number(raw);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new Error('--timeout-ms needs a non-negative number');
    withoutJson.splice(timeoutIndex, 2);
  }

  if (command === 'start') {
    const started = await startJob({ root, argv: withoutJson, env });
    if (started.preflight) {
      const { status, error, taskBudget, pendingRegression } = started.preflight;
      if (json) printJson({ status, error, taskBudget, pendingRegression });
      else io.out(`${status}${error ? ' · ' + error : ''}${pendingRegression ? `\n待回归 · ${pendingRegression.count} 批` : ''}`);
      return started.exitCode;
    }
    if (json) {
      const state = publicState(started.state, jobsRoot);
      printJson({
        deduplicated: started.deduplicated, jobId: state.jobId, runId: state.runId, status: state.status,
        substatus: state.substatus ?? null, estimatedSeconds: state.estimatedSeconds ?? null,
        pendingRegression: state.pendingRegression ?? null,
        paths: started.paths, reportPath: state.reportPath, resumeCommand: started.resumeCommand,
        startupCommand: `node tools/testing/jobs.mjs startup ${state.jobId}`,
        argv: state.argv, workspaceFingerprint: state.workspaceFingerprint, headSha: state.headSha,
      });
    } else io.out(formatStart(started));
    return 0;
  }
  if (command === '__supervise') {
    const jobId = withoutJson[0];
    const rootIndex = withoutJson.indexOf('--root');
    const superviseRoot = rootIndex >= 0 ? resolve(withoutJson[rootIndex + 1]) : root;
    if (!jobId) throw new Error('__supervise needs a jobId');
    await superviseJob(jobId, { root: superviseRoot, env });
    return 0;
  }
  if (command === 'status') {
    const jobId = withoutJson[0];
    if (!jobId) throw new Error('status needs a jobId');
    const state = await readJobState(jobsRoot, jobId);
    if (!state) { io.err(`verify:job: unknown job ${jobId}`); return 2; }
    const view = publicState(state, jobsRoot);
    if (json) printJson(view);
    else {
      io.out(`job ${view.jobId}`);
      io.out(`status ${view.effectiveStatus}${view.substatus ? ` (${view.substatus})` : ''} · exitCode ${view.exitCode ?? 'null'}`);
      io.out(`runId ${view.runId}`);
      if (view.supervisor) io.out(`supervisor pid ${view.supervisor.pid}@${view.supervisor.host} (${view.supervisorStatus})`);
      io.out(`phase ${view.phase ?? '—'} · ${view.reason ?? view.effectiveReason ?? '—'}`);
      if (view.reportPath) io.out(`report ${view.reportPath}`);
      io.out(`logs ${view.paths.stdout} | ${view.paths.stderr}`);
    }
    return 0;
  }
  if (command === 'startup') {
    const jobId = withoutJson[0];
    if (!jobId) throw new Error('startup needs a jobId');
    const result = await watchJobStartup({
      jobsRoot, jobId, timeoutMs: timeoutMs ?? undefined,
      onUpdate: json ? undefined : ({ machine, status, reason }) => io.out([machine, status, reason].filter(Boolean).join(' · ')),
    });
    if (json) printJson(result);
    else io.out([`startup ${result.status}`, result.detail, result.jobStatus].filter(Boolean).join(' · '));
    return result.status === 'timed-out' ? 124 : result.status === 'unknown' ? 2 : 0;
  }
  if (command === 'wait') {
    const jobId = withoutJson[0];
    if (!jobId) throw new Error('wait needs a jobId');
    const waited = await waitForJob({ jobsRoot, jobId, timeoutMs: timeoutMs ?? 0 });
    if (waited.unknown) { io.err(`verify:job: unknown job ${jobId}`); return 2; }
    if (waited.timedOut) {
      const view = publicState(waited.state, jobsRoot);
      if (json) printJson({ timedOut: true, state: view });
      else io.err(`verify:job: wait timed out after ${timeoutMs} ms; job ${jobId} is still ${view?.effectiveStatus ?? 'unknown'} (not cancelled)`);
      return 124;
    }
    const state = publicState(waited.state, jobsRoot);
    let summary = null;
    try { summary = JSON.parse(readFileSync(jobPaths(jobsRoot, jobId).summary, 'utf8')); } catch { summary = buildJobSummary(state, null); }
    if (json) printJson({ timedOut: false, state, summary });
    else printSummary(summary);
    return exitCodeForStatus(state.status, state);
  }
  if (command === 'result') {
    const jobId = withoutJson[0];
    if (!jobId) throw new Error('result needs a jobId');
    const reconciled = await reconcileJob(jobsRoot, jobId);
    const state = reconciled.state;
    if (!state) { io.err(`verify:job: unknown job ${jobId}`); return 2; }
    if (!isTerminal(state.status)) {
      const view = publicState(state, jobsRoot);
      if (json) printJson({ ready: false, state: view });
      else io.err(`verify:job: job ${jobId} is not finished yet (${view.effectiveStatus})`);
      return 2;
    }
    const view = publicState(state, jobsRoot);
    let summary = null;
    try { summary = JSON.parse(readFileSync(jobPaths(jobsRoot, jobId).summary, 'utf8')); } catch { summary = buildJobSummary(view, null); }
    if (json) printJson({ ready: true, state: view, summary });
    else printSummary(summary);
    return exitCodeForStatus(view.status, view);
  }
  if (command === 'list') {
    const jobs = await listJobs(jobsRoot);
    if (json) printJson(jobs);
    else if (!jobs.length) io.out('（当前仓库还没有 verify:job 任务）');
    else for (const job of jobs) io.out(`${job.jobId}  ${job.effectiveStatus}${job.substatus ? `(${job.substatus})` : ''}  ${job.argv.join(' ') || '(default)'}  ${job.reportPath ?? ''}`);
    return 0;
  }
  if (command === 'cancel') {
    const jobId = withoutJson[0];
    if (!jobId) throw new Error('cancel needs a jobId');
    const state = await readJobState(jobsRoot, jobId);
    if (!state) { io.err(`verify:job: unknown job ${jobId}`); return 2; }
    const result = await cancelJob(jobsRoot, jobId, { timeoutMs: timeoutMs ?? 15_000 });
    const view = publicState(result.state, jobsRoot);
    if (json) printJson({ jobId, status: view.effectiveStatus, already: result.already, timedOut: result.timedOut, state: view });
    else io.out(`job ${jobId} ${result.timedOut ? `cancel requested (still ${view.effectiveStatus})` : `is ${view.effectiveStatus}`}${result.already ? ' (already terminal)' : ''}`);
    return 0;
  }
  throw new Error(`Unknown verify:job command: ${command}`);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    console.error('verify:job: ' + (error?.message ?? String(error)));
    if (/用法|Unknown verify:job command|needs|option/i.test(String(error?.message))) console.error(JOB_USAGE);
    process.exitCode = 2;
  });
}

export { runCli };
