import { waitForTestCpu } from '../playwright/worker-policy.mjs';
import { fork, spawn, spawnSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { machineRuntime, owner, ownerStatus, readJson, transaction, writeJson } from './state.mjs';
import { SCHEDULER_ERRORS, SchedulerPolicyError, loadSchedulerPolicy } from '../testing/scheduler-policy.mjs';

const leaseVariable = 'XIAOWANG_HEAVY_LEASE';
const managedCommandVariable = 'XIAOWANG_MANAGED_COMMAND';
const heartbeatMs = 10_000;
const HEARTBEAT_STALE_MS = 60_000;
const leaseHeartbeatStaleMs = 60_000;
const groupStateFreshMs = 2_500;
const priorityRank = new Map([['urgent', 0], ['normal', 1]]);
const activeSignals = new Map();
const childGuard = fileURLToPath(new URL('./child-guard.mjs', import.meta.url));
const jobWinScript = fileURLToPath(new URL('./job-win.ps1', import.meta.url));
const admissionTicketStorage = new AsyncLocalStorage();
let managedAdmissionProvider = null;
const syncPause = new Int32Array(new SharedArrayBuffer(4));

const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');
const groupNameHashOf = (name) => sha256Hex(name).slice(0, 16);

function hardCapPolicyPercent() {
  try {
    const cap = Number(loadSchedulerPolicy().cpu?.hardCapPercent);
    return Number.isFinite(cap) && cap > 0 ? Math.min(70, cap) : 70;
  } catch {
    return 70;
  }
}

function samplePeriodPolicyMs() {
  try {
    return loadSchedulerPolicy().cpu?.samplePeriodMs ?? 1000;
  } catch {
    return 1000;
  }
}

// Short read-only retry for atomically replaced JSON files; never acquires the scheduler transaction lock.
function readJsonSyncStable(path) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (attempt === 9) {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
      Atomics.wait(syncPause, 0, 0, 5);
    }
  }
  return undefined;
}

/**
 * 同步只读核验受管 heavy lease（不拿 scheduler 事务锁，避免 runManaged 与持有者心跳互相等锁）。
 * 校验 token、owner 存活与启动时刻、心跳新鲜度；Windows 上还核验父组控制器状态、硬上限、CPU 限额与控制器进程身份。
 * 成功返回 { ok: true, lease }（lease.token 置为 undefined，避免误打印）。失败抛 code='STALE_LEASE' 的 SchedulerPolicyError。
 */
export function verifyManagedLeaseSync(token, { env = process.env, allowSupervisor = true, fresh = false } = {}) {
  const fail = (reason) => {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.STALE_LEASE, `Managed lease verification failed: ${reason}`);
  };
  if (typeof token !== 'string' || !token) fail('missing lease token');
  const runtime = env?.XIAOWANG_AGENT_RUNTIME ? resolve(env.XIAOWANG_AGENT_RUNTIME) : machineRuntime();
  let state;
  try {
    state = readJsonSyncStable(join(runtime, 'scheduler.json'));
  } catch {
    fail('scheduler state is unreadable');
  }
  const lease = state?.lease;
  if (!lease || typeof lease !== 'object') fail('no active heavy lease');
  if (lease.token !== token) fail('lease token does not match the active lease');
  if (ownerStatus(lease, { fresh }) !== 'live-or-reused') fail('lease owner process is not live');
  if (!Number.isFinite(lease.heartbeatAt) || Date.now() - lease.heartbeatAt >= leaseHeartbeatStaleMs) fail('lease heartbeat has expired');
  if (!lease.jobs || typeof lease.jobs !== 'object' || Array.isArray(lease.jobs)) fail('lease jobs registry is missing');

  if (process.platform === 'win32' || lease.group) {
    const group = lease.group;
    if (!group || typeof group.name !== 'string' || !group.name || typeof group.stateFile !== 'string' || !group.stateFile) {
      fail('CPU group protection is not registered on the lease');
    }
    let groupState;
    try {
      groupState = readJsonSyncStable(group.stateFile);
    } catch {
      fail('CPU group state is unreadable');
    }
    if (!groupState || typeof groupState !== 'object') fail('CPU group state is missing');
    if (groupState.ready !== true || groupState.exited === true) fail('CPU group controller is not ready');
    if (groupState.protectedFailure === true) fail('CPU group controller reported a protection failure');
    if (!Number.isFinite(groupState.at) || Date.now() - groupState.at > groupStateFreshMs) fail('CPU group state is stale');
    const policyHardCap = hardCapPolicyPercent();
    if (!(Number.isFinite(groupState.cpuRatePercent) && groupState.cpuRatePercent > 0 && groupState.cpuRatePercent <= policyHardCap)) {
      fail('CPU group rate is outside the hard cap');
    }
    if (!(Number.isFinite(groupState.hardCapPercent) && groupState.hardCapPercent > 0 && groupState.hardCapPercent <= policyHardCap)) {
      fail('CPU group hard cap exceeds policy');
    }
    if (groupState.groupNameHash && groupState.groupNameHash !== groupNameHashOf(group.name)) {
      fail('CPU group state does not belong to the registered group');
    }
    if (group.controllerPid && groupState.controllerPid && group.controllerPid !== groupState.controllerPid) {
      fail('CPU group controller pid does not match lease record');
    }
    const controllerRecord = {
      pid: groupState.controllerPid ?? group.controllerPid,
      host: hostname(),
      processStartedAt: groupState.controllerStartedAt ?? group.controllerStartedAt,
    };
    if (ownerStatus(controllerRecord, { fresh }) !== 'live-or-reused') fail('CPU group controller process is not live');
  }

  const grantEpoch = env?.XIAOWANG_UNIT_GRANT_EPOCH;
  if (grantEpoch !== undefined && grantEpoch !== '' && lease.units && typeof lease.units === 'object') {
    const unitId = env.XIAOWANG_UNIT_ID;
    const unit = unitId ? lease.units[unitId] : undefined;
    if (!unit || String(unit.epoch) !== String(grantEpoch) || !(unit.expiresAt > Date.now())) {
      fail('unit grant epoch or expiry is invalid');
    }
  }

  if (allowSupervisor === false) {
    const unitGrantOk = env?.XIAOWANG_UNIT_ID && lease.units?.[env.XIAOWANG_UNIT_ID];
    const registeredJob = Object.values(lease.jobs).some(job => job?.pid === process.pid && job?.host === hostname());
    if (!unitGrantOk && !registeredJob) fail('caller is not a registered managed process or granted unit');
  }

  return { ok: true, lease: { ...lease, token: undefined } };
}

/** Bind a host-reserved admission ticket to async descendants (runManaged uses it instead of reserving twice). */
export function runWithAdmissionTicket(ticket, fn) {
  if (typeof fn !== 'function') throw new TypeError('runWithAdmissionTicket requires a function');
  return admissionTicketStorage.run(ticket ?? null, fn);
}

/** Register (or clear with null) the host admission provider used by runManaged when no ALS ticket is bound. */
export function setManagedAdmissionProvider(provider) {
  if (provider !== null && provider !== undefined && typeof provider !== 'function') {
    throw new TypeError('Admission provider must be a function or null');
  }
  const previous = managedAdmissionProvider;
  managedAdmissionProvider = provider ?? null;
  return previous;
}

async function scheduler(action, signal) {
  const runtime = machineRuntime();
  return transaction(runtime, 'scheduler', async () => {
    const path = join(runtime, 'scheduler.json');
    const state = await readJson(path) ?? { schemaVersion: 1, queue: [], lease: null };
    const result = await action(state);
    if (result.changed) await writeJson(path, state);
    return result.value;
  }, { signal });
}

export function queueStatus() {
  return scheduler(state => ({
    value: {
      ...state,
      ownerStatus: state.lease && ownerStatus(state.lease),
      heartbeatStale: !!state.lease && Date.now() - state.lease.heartbeatAt >= 60_000,
      // 租约上登记的每个进程（持有者 + 受管命令）各自的状态，看队列时一眼知道是谁占着
      processes: state.lease ? leaseLiveness(state.lease).entries : [],
    },
  }));
}

/** Hold the scheduler transaction while checking and removing a workspace. */
export function withQueueState(action) {
  return scheduler(state => ({ value: action(state) }));
}

export function cancelQueued(token) {
  return scheduler(state => {
    const entry = state.queue.find(item => item.token === token);
    if (!entry || ownerStatus(entry) === 'unknown') throw new Error('Unknown local queue token');
    state.queue = state.queue.filter(item => item.token !== token);
    return { changed: true };
  });
}

/**
 * 租约上登记的进程（持有者 + 每个受管命令）逐个的存活状态（state.mjs 的 ownerStatus）：
 * dead = 确认退出；live-or-reused = 还活着（或 pid 被别的进程复用）；unknown = 确认不了（别的机器的、没有 pid、没权限问）。
 * 自动回收、手动回收、拒绝时的说明共用这一条规则：全部确认退出才算死租约，才收得回；有一个活着或确认不了就不收。
 */
export function leaseLiveness(lease) {
  const entries = [
    { role: 'owner', pid: lease?.pid, host: lease?.host, status: lease ? ownerStatus(lease) : 'unknown' },
    ...Object.entries(lease?.jobs ?? {}).map(([jobId, job]) => ({ role: 'job', jobId, pid: job.pid, host: job.host, status: ownerStatus(job) })),
  ];
  const byStatus = (status) => entries.filter((entry) => entry.status === status);
  return { entries, dead: entries.every((entry) => entry.status === 'dead'), live: byStatus('live-or-reused'), unknown: byStatus('unknown'), unsettled: entries.filter((entry) => entry.status !== 'dead') };
}

/** 一组进程写成一句（点名 pid）：拒绝回收时用，让人知道该去看谁 */
export const describeProcesses = (entries) => entries.map(({ role, jobId, pid, host, status }) =>
  `${role}${jobId ? ' ' + jobId : ''} pid ${pid ?? '?'}${host ? '@' + host : ''}（${status}）`).join('、');

/**
 * Manual recovery for a lease whose owner died without releasing it. The recorded owner and every
 * managed command process must be confirmed dead; a live or unconfirmed PID is never reclaimed.
 */
export function recoverLease(token) {
  return scheduler(state => {
    const lease = state.lease;
    if (!lease || lease.token !== token) throw new Error('No matching heavy resource lease to recover');
    const liveness = leaseLiveness(lease);
    if (!liveness.dead) {
      throw new Error(`Lease owner or managed process is still live or unconfirmed; recovery refused: ${describeProcesses(liveness.unsettled)}`);
    }
    state.lease = null;
    return { changed: true, value: { recovered: token, confirmedDead: liveness.entries.map(({ pid }) => pid) } };
  });
}

/**
 * 死租约的自动回收（所有入口共用这一条规则，verify 路径上的 recoverLocalLease 也是它）：
 * 队列状态说持有者已经退出（ownerStatus === 'dead'）才调回收；回收命令自己再逐个核对持有者和登记的受管进程，
 * 全部确认退出才收（leaseLiveness）。还活着、确认不了的不收，写明是哪些进程和要运行的手动命令。
 * 返回一句给调用方转出去的说明；没什么可收返回 null。status / recover 可以换成别的实现（测试、探针用）。
 */
export async function recoverDeadLease({ status = queueStatus, recover = recoverLease, inform } = {}) {
  let state;
  try {
    state = await status();
  } catch {
    return null; // 读不到队列状态：不打断这一轮，runner 自己会报
  }
  const lease = state?.lease;
  if (!lease?.token || state.ownerStatus !== 'dead') return null;
  try {
    const result = await recover(lease.token);
    const pids = Array.isArray(result?.confirmedDead) ? result.confirmedDead : lease.pid ? [lease.pid] : [];
    const said = `recovered the heavy-task lease left by a stopped run (token ${lease.token}${pids.length ? ', pids ' + pids.join(', ') : ''})`;
    inform?.(said);
    return said;
  } catch (error) {
    return `heavy-task lease is blocked: ${error.message}；确认登记的进程都退出了，再运行 node tools/agent/cli.mjs queue --recover ${lease.token}`;
  }
}

async function acquire({ taskId, priority, token, worktree, signal, onQueued, onRecovered, waitLimitMs }) {
  const enqueuedAt = Date.now();
  const request = { ...owner(), taskId, priority, token, worktree, enqueuedAt, resource: 'heavy' };
  await scheduler(state => {
    state.queue.push(request);
    return { changed: true };
  }, signal);
  try {
    let reported = false;
    let behind = null;
    for (;;) {
      const value = await scheduler(state => {
        let changed = false;
        const queue = state.queue.filter(item => ownerStatus(item) !== 'dead');
        if (queue.length !== state.queue.length) {
          state.queue = queue;
          changed = true;
        }
        if (!queue.some(item => item.token === token)) throw new Error('Queue request cancelled');
        const lease = state.lease;
        const now = Date.now();
        let recovered = null;
        let staleStopFile = null;
        if (lease && ownerStatus(lease) === 'dead') {
          const liveness = leaseLiveness(lease);
          if (liveness.unknown.length) {
            // 有确认不了的受管进程：不知道它的进程树收干净没有，不收，等人确认（和以前一样）
            throw new Error(`Lease ${lease.token} is blocked; managed command cleanup needs confirmation: ${describeProcesses(liveness.unsettled)}`);
          }
          if (!liveness.live.length) {
            // 持有者和登记的受管进程都确认退出：收回来接着用（以前这种情况要人手运行 queue --recover）
            state.lease = null;
            changed = true;
            recovered = { token: lease.token, taskId: lease.taskId, confirmedDead: liveness.entries.map(({ pid }) => pid) };
          }
          // 还有活着的受管进程（持有者已经没了、它那棵进程树正在收尾）：等它退出，下一轮再收
        } else if (lease && Number.isFinite(lease.heartbeatAt) && lease.heartbeatAt > 0 && now - lease.heartbeatAt >= HEARTBEAT_STALE_MS) {
          // 多实例/共享租约的持有者进程（如 TestAgent）还活着，但持有租约的异步帧已退出（心跳停跳 ≥60s）：
          // 只要登记的受管进程全部确认 dead（没有 1 个 live / unknown），就可以回收僵尸租约并停掉遗留组控制器。
          const jobs = Object.values(lease.jobs ?? {});
          if (jobs.length > 0 && jobs.every((j) => ownerStatus(j) === 'dead')) {
            staleStopFile = typeof lease.group?.stopFile === 'string' ? lease.group.stopFile : null;
            state.lease = null;
            changed = true;
            recovered = { token: lease.token, taskId: lease.taskId, confirmedDead: jobs.map((j) => j.pid) };
          }
        }
        const effectiveRank = item => now - item.enqueuedAt >= 60_000 ? 0 : priorityRank.get(item.priority);
        const next = [...queue].sort((a, b) => effectiveRank(a) - effectiveRank(b) || a.enqueuedAt - b.enqueuedAt)[0];
        if (state.lease || next.token !== token) return { changed, value: { acquired: false, owner: state.lease, recovered, staleStopFile } };
        state.lease = { ...request, acquiredAt: now, heartbeatAt: now, jobs: {}, group: null };
        state.queue = queue.filter(item => item.token !== token);
        return { changed: true, value: { acquired: true, waitMs: now - enqueuedAt, recovered, staleStopFile } };
      }, signal);
      if (value.staleStopFile) {
        try { await writeFile(value.staleStopFile, '', { flag: 'w' }); } catch { /* 组控制器兜底停止尽力而为 */ }
      }
      if (value.recovered) onRecovered?.(value.recovered);
      if (value.acquired) return value.waitMs;
      behind = value.owner;
      if (!reported) {
        onQueued?.({ owner: value.owner, taskId });
        reported = true;
      }
      if (Date.now() - enqueuedAt >= waitLimitMs) {
        const holder = behind ? `${behind.taskId ?? 'unknown task'}（pid ${behind.pid}，${new Date(behind.acquiredAt ?? enqueuedAt).toISOString()} 起）` : '另一个排队中的请求';
        throw new Error(`Timed out waiting for heavy resource after ${Math.round(waitLimitMs / 1000)}s: held by ${holder}; see node tools/agent/cli.mjs queue`);
      }
      await wait(250, undefined, { signal });
    }
  } finally {
    await scheduler(state => {
      const index = state.queue.findIndex(item => item.token === token);
      if (index < 0) return {};
      state.queue.splice(index, 1);
      return { changed: true };
    });
  }
}

function windowsPowerShellExe() {
  return process.env.SystemRoot ? join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe') : 'powershell.exe';
}

async function stopGroupControllerHandle(handle, graceMs = 5000) {
  if (!handle) return;
  const { child, stopFile, exited } = handle;
  try {
    await writeFile(stopFile, '', { flag: 'w' });
  } catch { /* best effort */ }
  const isExited = () => child.exitCode !== null || child.signalCode !== null;
  if (!isExited() && exited) {
    await Promise.race([exited, wait(graceMs)]);
  }
  if (!isExited() && child.pid) {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10_000 });
    } catch { /* best effort */ }
    try { child.kill('SIGKILL'); } catch { /* best effort */ }
    if (exited) await Promise.race([exited, wait(3000)]);
  }
}

/** Spawn the single-writer parent group controller for this lease and wait until it enforces HardCap <= 70%. */
async function startGroupController({ token, signal, hardCapPercent }) {
  const hash = sha256Hex(token);
  const groupName = 'Local\\Xiaowang.Tests.' + hash.slice(0, 32);
  const groupDir = join(machineRuntime(), 'group-state');
  await mkdir(groupDir, { recursive: true });
  const stateFile = join(groupDir, hash.slice(0, 16) + '.json');
  const stopFile = join(groupDir, hash.slice(0, 16) + '.stop');
  await Promise.all([
    unlink(stateFile).catch(() => {}),
    unlink(stopFile).catch(() => {}),
  ]);

  const child = spawn(windowsPowerShellExe(), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', jobWinScript, '-Mode', 'GroupController',
  ], {
    cwd: machineRuntime(),
    env: {
      ...process.env,
      XIAOWANG_CPU_GROUP: groupName,
      XIAOWANG_GROUP_STATE: stateFile,
      XIAOWANG_GROUP_STOP: stopFile,
      XIAOWANG_GROUP_PARENT_PID: String(process.pid),
      XIAOWANG_GROUP_PARENT_START: String(Math.round(performance.timeOrigin)),
      XIAOWANG_GROUP_HARD_CAP: String(hardCapPercent),
    },
    detached: false,
    windowsHide: true,
    stdio: 'ignore',
  });
  const handle = { child, controllerPid: child.pid, exited: null, stopFile, stateFile, groupName };
  handle.exited = new Promise(resolve => {
    child.once('exit', (code, sig) => resolve({ code, signal: sig }));
  });
  child.on('error', () => {});
  let spawnError = null;
  child.on('error', error => { spawnError = error; });

  const isExited = () => child.exitCode !== null || child.signalCode !== null;
  const deadline = Date.now() + 15_000;
  try {
    for (;;) {
      signal?.throwIfAborted();
      if (spawnError) throw spawnError;
      const state = await readJson(stateFile).catch(() => null);
      if (state?.ready === true && state.protectedFailure !== true
        && Number.isFinite(state.hardCapPercent) && state.hardCapPercent > 0 && state.hardCapPercent <= hardCapPercent
        && Number.isFinite(state.cpuRatePercent) && state.cpuRatePercent > 0 && state.cpuRatePercent <= hardCapPercent
        && !isExited()) {
        handle.name = groupName;
        handle.controllerStartedAt = state.controllerStartedAt;
        handle.startedAt = Date.now();
        return handle;
      }
      if (isExited()) {
        const detail = state?.error ? `: ${String(state.error).slice(0, 200)}` : '';
        throw new Error(`CPU group controller exited before becoming ready${detail}`);
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for the CPU group controller to become ready');
      }
      await wait(50, undefined, { signal });
    }
  } catch (error) {
    await stopGroupControllerHandle(handle, 2000);
    if (error instanceof SchedulerPolicyError || error?.name === 'AbortError') throw error;
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `CPU group protection unavailable; refusing managed execution (${error.message})`);
  }
}

function defaultSlotWaitLimitMs() {
  const raw = Number(process.env.XW_SLOT_WAIT_LIMIT_MS);
  return Number.isFinite(raw) && raw >= 60_000 && raw <= 7_200_000 ? raw : 30 * 60_000;
}

/**
 * 无排队的 Windows Job Object CPU 组会话（供 TestAgent 多实例共享 CPU 硬顶）：
 * 只创建并回收一个 GroupController 父组，不写 scheduler.json、不占本机槽位、不做 CPU 排队；
 * 槽位与预算排队全部由 TestHub Hub 决定。回调收到 { groupName, env: { XIAOWANG_CPU_GROUP } } 供子进程挂载。
 */
export async function withCpuGroup(callback, { hardCapPercent: requestedHardCapPercent, signal } = {}) {
  if (process.platform !== 'win32') return callback({ groupName: null, env: {} });
  const hardCapPercent = Number.isFinite(requestedHardCapPercent)
    ? Math.min(hardCapPolicyPercent(), Math.max(20, Math.round(requestedHardCapPercent)))
    : hardCapPolicyPercent();
  const controller = new AbortController();
  const runSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const groupHandle = await startGroupController({ token: randomUUID(), signal: runSignal, hardCapPercent });
  try {
    return await callback({ groupName: groupHandle.name, env: { XIAOWANG_CPU_GROUP: groupHandle.name } });
  } finally {
    await stopGroupControllerHandle(groupHandle, 5000);
  }
}

export async function withHeavyLease(callback, {
  taskId = 'manual', priority = 'normal', worktree = process.cwd(), signal,
  waitLimitMs = defaultSlotWaitLimitMs(), onQueued, onRecovered, hardCapPercent: requestedHardCapPercent,
} = {}) {
  if (!priorityRank.has(priority)) throw new Error(`Unknown priority: ${priority}`);
  const inherited = process.env[leaseVariable];
  if (inherited) {
    try {
      verifyManagedLeaseSync(inherited, { env: process.env });
    } catch (cause) {
      throw new SchedulerPolicyError(SCHEDULER_ERRORS.STALE_LEASE, `Inherited heavy resource token is invalid or expired (STALE_LEASE): ${cause.message}`);
    }
    return callback({ env: { ...process.env }, token: inherited, waitMs: 0, signal });
  }
  const token = randomUUID();
  const controller = new AbortController();
  const stop = () => controller.abort(new Error('Heavy operation cancelled by signal'));
  const runSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let acquired = false;
  let leaseReleased = false;
  let heartbeat;
  let groupHandle = null;
  try {
    const waitMs = await acquire({ taskId, priority, worktree, token, signal: runSignal, onQueued, onRecovered, waitLimitMs });
    acquired = true;
    activeSignals.set(token, runSignal);
    heartbeat = setInterval(() => {
      scheduler(state => {
        if (state.lease?.token !== token) throw new Error('Heavy resource lease ownership changed');
        state.lease.heartbeatAt = Date.now();
        return { changed: true };
      }).catch(error => controller.abort(error));
    }, heartbeatMs);
    heartbeat.unref();

    if (process.platform === 'win32') {
      try {
        const hardCapPercent = Number.isFinite(requestedHardCapPercent)
          ? Math.min(hardCapPolicyPercent(), Math.max(20, Math.round(requestedHardCapPercent)))
          : hardCapPolicyPercent();
        groupHandle = await startGroupController({ token, signal: runSignal, hardCapPercent });
        await scheduler(state => {
          if (state.lease?.token !== token) throw new Error('Heavy resource lease ownership changed');
          state.lease.group = {
            name: groupHandle.name,
            stateFile: groupHandle.stateFile,
            stopFile: groupHandle.stopFile,
            controllerPid: groupHandle.controllerPid ?? groupHandle.child.pid,
            controllerStartedAt: groupHandle.controllerStartedAt,
            startedAt: groupHandle.startedAt,
          };
          return { changed: true };
        }, runSignal);
      } catch (error) {
        // Fail closed before running any callback: stop our group controller and release the empty lease.
        await stopGroupControllerHandle(groupHandle, 2000);
        groupHandle = null;
        await scheduler(state => {
          if (state.lease?.token === token && Object.keys(state.lease.jobs ?? {}).length === 0) {
            state.lease = null;
            return { changed: true };
          }
          return {};
        }).catch(() => {});
        leaseReleased = true;
        throw error;
      }
    }

    // Never expose XIAOWANG_CPU_GROUP via env; runManaged resolves it from verified scheduler.json state.
    const result = await callback({ env: { ...process.env, [leaseVariable]: token }, token, waitMs, signal: runSignal });
    runSignal.throwIfAborted();
    return result;
  } finally {
    let canReleaseLease = false;
    let orphanedController = false;
    try {
      if (acquired && !leaseReleased) {
        await scheduler(state => {
          if (state.lease?.token !== token) {
            orphanedController = true;
            throw new Error('Heavy resource lease ownership changed');
          }
          const jobs = Object.values(state.lease.jobs ?? {});
          // 只有确认还没退出（live / unknown）的受管进程才阻止放租约；被 taskkill 强杀而来不及注销的子进程已确认 dead，允许正常收尾
          const unsettledJobs = leaseLiveness({ ...owner(), jobs: state.lease.jobs }).entries.filter((entry) => entry.role === 'job' && entry.status !== 'dead');
          if (unsettledJobs.length) {
            // 受管命令收尾未确认：不杀仍在服务活子进程的组控制器，也不放租约
            throw new Error(`Managed process cleanup is unconfirmed; heavy resource is blocked: ${describeProcesses(unsettledJobs)}`);
          }
          if (jobs.length) state.lease.jobs = {};
          return { changed: jobs.length > 0 };
        });
        canReleaseLease = true;
      }
    } finally {
      if (groupHandle && (canReleaseLease || orphanedController)) {
        await stopGroupControllerHandle(groupHandle, 5000);
        groupHandle = null;
      }
      clearInterval(heartbeat);
      activeSignals.delete(token);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      if (canReleaseLease) {
        await scheduler(state => {
          if (state.lease?.token !== token) throw new Error('Heavy resource lease ownership changed');
          const unsettledJobs = leaseLiveness({ ...owner(), jobs: state.lease.jobs }).entries.filter((entry) => entry.role === 'job' && entry.status !== 'dead');
          if (unsettledJobs.length) {
            throw new Error(`Managed process cleanup is unconfirmed; heavy resource is blocked: ${describeProcesses(unsettledJobs)}`);
          }
          state.lease = null;
          return { changed: true };
        });
      }
    }
  }
}

export function updateManagedJob(token, jobId, change) {
  return scheduler(state => {
    if (state.lease?.token !== token) throw new Error('Managed command has no corresponding heavy lease');
    const current = state.lease.jobs[jobId];
    if (!current && !change?.pending) throw new Error('Managed command registration was lost');
    if (change) state.lease.jobs[jobId] = { ...current, ...change };
    else delete state.lease.jobs[jobId];
    return { changed: true };
  });
}

export async function runManaged(command, args, {
  cwd = process.cwd(), env = process.env, timeoutMs = 60 * 60_000, signal, stdio = 'inherit', onMetrics,
  unitId = null, attempt = 1, category = 'other', sampleIntervalMs,
} = {}) {
  const token = env[leaseVariable];
  if (!token) throw new Error('Acquire the heavy resource before starting a managed command');
  const active = activeSignals.get(token);
  const runSignal = signal && active ? AbortSignal.any([signal, active]) : signal ?? active;
  runSignal?.throwIfAborted();

  // Synchronous read-only verification (no scheduler lock, so it cannot deadlock with our own heartbeat).
  const verified = verifyManagedLeaseSync(token, { env });
  const groupName = verified.lease.group?.name ?? null;
  if (process.platform === 'win32' && !groupName) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.STALE_LEASE, 'Managed lease has no verified Windows CPU group');
  }

  const jobId = randomUUID();
  const jobDir = join(machineRuntime(), 'jobs');
  await waitForTestCpu({ signal: runSignal });

  // Host-bound ALS ticket takes precedence; otherwise ask the global admission provider.
  let ticket = admissionTicketStorage.getStore() ?? null;
  const ownsTicket = !ticket;
  if (!ticket && managedAdmissionProvider) {
    ticket = await managedAdmissionProvider({
      unitId: unitId ?? jobId, attempt, category, token, command, args, signal: runSignal,
    });
  }
  runSignal?.throwIfAborted();

  const effectiveUnitId = unitId ?? ticket?.unitId ?? null;
  const sampleMs = sampleIntervalMs ?? samplePeriodPolicyMs();
  const started = performance.now();
  let code = null;
  let lastMetrics = null;
  let released = false;
  const releaseTicket = async () => {
    if (!ownsTicket || !ticket || released) return;
    released = true;
    const durationMs = Math.round(performance.now() - started);
    const cancelled = !!(signal?.aborted || runSignal?.aborted);
    const outcome = {
      code, metrics: lastMetrics, durationMs, wallMs: durationMs, cancelled, unitId: effectiveUnitId, attempt,
      result: code === 0 ? 'passed' : 'failed',
      cpuCoreSeconds: lastMetrics?.coreSeconds, cpuUserMs: lastMetrics?.cpuUserMs, cpuKernelMs: lastMetrics?.cpuKernelMs,
      peakCommittedBytes: lastMetrics?.peakCommittedBytes, cpuSamples1s: lastMetrics?.cpuSamples1s,
    };
    try {
      if (typeof ticket.release === 'function') await ticket.release(outcome);
      else if (ticket.controller && typeof ticket.controller.release === 'function') await ticket.controller.release(ticket.id, outcome);
    } catch {
      // Ticket accounting must never replace a verified command exit code or hide a cleanup error.
    }
  };

  try {
    await mkdir(jobDir, { recursive: true });
    await updateManagedJob(token, jobId, { ...owner(), pending: true, unitId: effectiveUnitId, attempt, category });
    // Once registered in lease.jobs, always hand off to runGuard so child-guard confirms cleanup and unregisters.
    return await runGuard({
      token, jobId, command, args, cwd, timeoutMs, cancelFile: join(jobDir, jobId),
      groupName, unitId: effectiveUnitId, attempt, sampleIntervalMs: sampleMs,
    }, {
      env: { ...env, [leaseVariable]: token }, signal: runSignal, stdio,
      onMetrics: (metrics) => {
        lastMetrics = metrics;
        try { ticket?.bindMetrics?.(metrics); } catch { /* metrics observer must not break command completion */ }
        onMetrics?.(metrics);
      },
    });
  } finally {
    await releaseTicket();
  }
}

/** Own a process tree for an orchestrator that does not itself run local heavy work. */
export function runGuarded(command, args, {
  cwd, env = process.env, timeoutMs = 60 * 60_000, signal, cancelDir, registerGuard, groupName = null, sampleIntervalMs,
}) {
  signal?.throwIfAborted();
  const effectiveGroup = groupName || (process.platform === 'win32' && env?.XIAOWANG_CPU_GROUP ? String(env.XIAOWANG_CPU_GROUP) : null);
  return runGuard({
    command, args, cwd, timeoutMs: timeoutMs ?? 60 * 60_000, cancelFile: join(cancelDir, randomUUID()),
    groupName: effectiveGroup || null, sampleIntervalMs: sampleIntervalMs ?? samplePeriodPolicyMs(),
  }, { env, signal, stdio: 'inherit', registerGuard });
}

async function runGuard(payload, { env, signal, stdio, onMetrics, registerGuard }) {
  const { cwd, token, jobId } = payload;
  const clearPending = async () => {
    if (token) await updateManagedJob(token, jobId, null);
  };
  const streams = Array.isArray(stdio) ? stdio.slice(1, 3) : [stdio, stdio];
  let child;
  try {
    child = fork(childGuard, [], {
      cwd, env: { ...env, [managedCommandVariable]: JSON.stringify(payload) },
      detached: true, windowsHide: true, execArgv: [], stdio: ['ignore', ...streams, 'ipc'],
    });
  } catch (error) {
    await clearPending();
    throw error;
  }
  return new Promise((resolve, reject) => {
    let message;
    let startupError;
    const cancel = () => {
      if (child.connected) child.send('cancel', () => {});
    };
    child.on('message', value => {
      if (value?.guardOwner) {
        void Promise.resolve().then(() => registerGuard?.(value.guardOwner)).then(() => {
          if (signal?.aborted) cancel();
          else if (child.connected) child.send('start', () => {});
        }).catch(error => { startupError = error; cancel(); });
      } else message = value;
    });
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    child.once('error', error => {
      signal?.removeEventListener('abort', cancel);
      clearPending().then(() => reject(error), reject);
    });
    child.once('exit', () => {
      signal?.removeEventListener('abort', cancel);
      if (startupError) reject(startupError);
      else if (message?.error) reject(new Error(message.error));
      else if (Number.isInteger(message?.code)) {
        try {
          if (message.metrics) onMetrics?.(message.metrics);
          resolve(message.code);
        } catch (error) {
          reject(error);
        }
      }
      else reject(new Error('Managed command supervisor exited without confirmation'));
    });
  });
}
