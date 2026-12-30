/**
 * 71 号 T-03 共享账本：请求订阅、原子领取、代次、持久化与取消（§3.1–§3.3）。
 *
 * - 事件溯源：所有持久状态变化先写带单调 seq 的事件到 events.ndjson，再应用到内存 reducer；
 *   每隔 snapshotEvery 条事件写一次完整快照（临时文件 + fsync + 同目录原子替换，写前记录单调 seq）。
 *   重启按最近完整快照 + 后续完整事件回放，重放完成先 reconcileOnStartup 再允许派发。
 * - 单元状态：pending → reserved → running → committing → passed / failed；取消为 cancelled，依赖未满足或安全状态不明为 blocked。
 *   每次领取仅允许 pending 在同一同步事务里转为 reserved 并升代次（epoch）；预留 reservationTtlMs 内未 accept 则撤回并再升代次。
 * - 运行授权：accept 后建立 grant（只存 token 摘要，原 token 只经 offer 发给宿主），靠宿主 pull 续租；
 *   超过 grantTtlMs 未续租、或超过 deadlineAt 且宿主具备失约自停（selfStop）时，账本才接手回收；无自停保障时等停止确认，不盲目并跑。
 * - 结算：完整结果先 fsync + 原子落盘再结算再 ack；重复 done 只结算一次；旧代次迟到结果只进审计，结论冲突阻止验收（EVIDENCE_CONFLICT）。
 *   产品失败不跨机重跑；基础设施失败每单元最多接手一次，再次失败报阻塞；计数随单元持久化，跨重启不重置。
 */
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { owner, ownerStatus } from '../agent/state.mjs';
import { DEFAULT_SCHEDULER_POLICY, SCHEDULER_ERRORS, SchedulerPolicyError, schedulerDir, sha256Hex } from './scheduler-policy.mjs';
import { criticalSecondsMap, remainingEstimateSeconds, selectGlobalDispatch, shouldReassignUnit } from './scheduler-dispatch.mjs';

export const LEDGER_SCHEMA_VERSION = 1;
export const TERMINAL_UNIT_STATES = Object.freeze(['passed', 'failed', 'blocked', 'cancelled']);
const TERMINAL = new Set(TERMINAL_UNIT_STATES);
const ACTIVE = new Set(['pending', 'reserved', 'running', 'committing']);
const digestOf = (token) => sha256Hex(String(token ?? ''));
const MAX_HISTORY = 12;
const MAX_DECISIONS = 8000;
const finite = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
const PROGRESS_FIELDS = new Set(['total', 'passed', 'failed', 'skipped', 'current', 'caseIndex', 'caseElapsedMs', 'caseDurations']);
const MAX_PROGRESS_TOTAL = 1_000_000;
const MAX_PROGRESS_NAME = 512;
const SAFE_PROGRESS_NAME = /^[A-Za-z0-9_@./+-]+$/;

function safeProgressName(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_PROGRESS_NAME || !SAFE_PROGRESS_NAME.test(value)) return false;
  if (value.startsWith('/') || value.startsWith('-')) return false;
  return value.split('/').every((part) => part && part !== '.' && part !== '..');
}

/** 续约/完成里 progress 的唯一白名单校验；仅返回全新对象，未知字段或非法值整体拒绝。 */
export function caseSummaryOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { total, passed, failed, skipped } = value;
  for (const n of [total, passed, failed, skipped]) if (!Number.isSafeInteger(n) || n < 0 || n > 1_000_000) return null;
  if (passed + failed + skipped > total) return null;
  return { total, passed, failed, skipped };
}

export function detailMetaOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { name, size, sha256 } = value;
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,80}\.json$/.test(name)) return null;
  if (!Number.isSafeInteger(size) || size < 0 || size > 2 * 1024 * 1024) return null;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  return { name, size, sha256 };
}

export function normalizeProgress(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const keys = Object.keys(value);
  if (!keys.length || keys.some((key) => !PROGRESS_FIELDS.has(key))) return null;
  for (const key of ['total', 'passed', 'failed', 'skipped']) if (!Object.hasOwn(value, key)) return null;
  const { total, passed, failed, skipped } = value;
  for (const count of [total, passed, failed, skipped]) {
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_PROGRESS_TOTAL) return null;
  }
  if (total <= 0 || passed + failed + skipped > total) return null;
  let current;
  if (Object.hasOwn(value, 'current')) {
    if (!safeProgressName(value.current)) return null;
    current = value.current;
  }
  const out = { total, passed, failed, skipped, ...(current === undefined ? {} : { current }) };
  // 可选匿名用例序号与耗时（不含标题）：caseIndex 为 1..total；caseDurations 元素形如 {i, ms}。
  if (Object.hasOwn(value, 'caseIndex')) {
    const idx = value.caseIndex;
    if (!Number.isSafeInteger(idx) || idx < 1 || idx > total) return null;
    out.caseIndex = idx;
    if (Object.hasOwn(value, 'caseElapsedMs')) {
      const elapsed = value.caseElapsedMs;
      if (!Number.isSafeInteger(elapsed) || elapsed < 0 || elapsed > 3_600_000) return null;
      out.caseElapsedMs = elapsed;
    }
  }
  if (Object.hasOwn(value, 'caseDurations')) {
    const list = value.caseDurations;
    if (!Array.isArray(list) || list.length > 2048) return null;
    const clean = [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const itemKeys = Object.keys(item);
      if (itemKeys.some((k) => k !== 'i' && k !== 'ms') || !itemKeys.includes('i') || !itemKeys.includes('ms')) return null;
      const { i, ms } = item;
      if (!Number.isSafeInteger(i) || i < 1 || i > total || !Number.isSafeInteger(ms) || ms < 0 || ms > 3_600_000) return null;
      clean.push({ i, ms });
    }
    out.caseDurations = clean;
  }
  return out;
}

const emptyState = (policy) => ({
  schemaVersion: LEDGER_SCHEMA_VERSION,
  policyVersion: policy.policyVersion,
  policyHash: policy.policyHash,
  seq: 0,
  snapshotSeq: 0,
  createdAt: null,
  requests: {},
  units: {},
  machines: {},
  conflicts: [],
});

function newMachine(machineId) {
  return {
    machineId, ready: false, sessionId: null, bootId: null, isLocal: false, selfStop: false,
    snapshot: null, snapshotAt: null, snapshotSeq: 0, available: false, reason: 'not-ready', lost: false,
    health: { ok: null, failures: 0, lastOkAt: null, lastFailureAt: null },
    reserved: [], running: [], unconfirmed: [], buildKeys: [], buildFailed: [], warmed: false,
    hostInfo: null, hardwareKey: null, speedFactor: 1, report: null, endedAt: null, context: null,
  };
}

/**
 * 单元结论分类（§3.3）：
 * - 通过（含 passed-alone 并发隔离通过）→ passed；
 * - 请求本身被取消 → cancelled（不重跑）；
 * - 产品失败（failureKind==='product'、code===1、isolatedRetry==='failed-alone'）→ failed，绝不跨机重跑；
 * - 其余非零（宿主失联自停、通道/环境/租约故障等 failureKind!=='product'）→ 基础设施，接手一次后再次失败报 blocked。
 */
export function classifyUnitResult(unit, result = {}, { requestCancelled = false, policy = DEFAULT_SCHEDULER_POLICY } = {}) {
  const code = Number(result.code) || 0;
  const kind = result.failureKind ?? null;
  if (requestCancelled) return { outcome: 'cancelled', failureKind: 'cancelled', code: null };
  if (result.isolatedRetry === 'passed-alone' || (code === 0 && result.status !== 'failed' && kind !== 'cancelled' && kind !== 'product')) {
    return { outcome: 'passed', failureKind: null, code: null };
  }
  if (kind === 'product' || code === 1 || result.isolatedRetry === 'failed-alone') {
    return { outcome: 'failed', failureKind: 'product', code: null };
  }
  const takeovers = Number(unit?.counts?.infraTakeovers) || 0;
  if (takeovers < (policy.lease?.maxInfraTakeovers ?? 1)) return { outcome: 'requeued', failureKind: 'infrastructure', code: null };
  return { outcome: 'blocked', failureKind: 'infrastructure', code: SCHEDULER_ERRORS.NO_CAPACITY };
}

/** 原子写 JSON 并 fsync（目录项由 rename 同目录替换保证）。 */
function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w');
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

function appendLineFsync(file, line) {
  const fd = openSync(file, 'a');
  try {
    writeFileSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class SchedulerLedger {
  constructor({
    dir = join(schedulerDir(), 'ledger'), policy = DEFAULT_SCHEDULER_POLICY, now = () => Date.now(),
    inform = () => {}, estimateOf = null, machineCosts = new Map(), snapshotEvery = 200, persist = true, unitMachineFilter = null, unitOrder = null, requestPaused = null,
  } = {}) {
    this.dir = dir;
    this.snapshotFile = join(dir, 'snapshot.json');
    this.eventsFile = join(dir, 'events.ndjson');
    this.resultsDir = join(dir, 'results');
    this.policy = policy;
    this.now = now;
    this.inform = inform;
    this.estimateOf = estimateOf;
    this.requestPaused = requestPaused;
    this.unitMachineFilter = unitMachineFilter ?? null;
    if (unitOrder !== null && unitOrder !== undefined && typeof unitOrder !== 'function') {
      throw new TypeError('unitOrder must be a function or null');
    }
    this.unitOrder = unitOrder ?? null;
    this.machineCosts = machineCosts;
    this.snapshotEvery = Math.max(1, Number(snapshotEvery) || 200);
    this.persist = persist !== false;
    this.state = emptyState(policy);
    this.unitsByRequestIndex = null; // requestId → 订阅该请求的单元数组缓存；units/unit.requests 任一变化即置 null 惰性重建
    this.decisions = [];
    this.softRejects = new Map(); // `${unitId}|${machineId}` -> 冷却截止 ms（内存态即可：宿主 NACK 后 20 秒内不再把同一单元塞回这台机器，其它机器立即可领）
    this.eventsSinceSnapshot = 0;
    this.fault = null;
    this.restoredFrom = null;
    if (this.persist) {
      mkdirSync(dir, { recursive: true });
      mkdirSync(this.resultsDir, { recursive: true });
    }
  }

  #readJson(path) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
  }

  // ───────────────────────── 事件 reducer ─────────────────────────

  #apply(event) {
    this.unitsByRequestIndex = null;
    const { type, data, at } = event;
    const { units, machines, requests } = this.state;
    const unit = data.unitId ? units[data.unitId] : null;
    const machine = data.machineId && machines[data.machineId] ? machines[data.machineId] : null;
    const drop = (list, value) => { const index = list.indexOf(value); if (index >= 0) list.splice(index, 1); };
    const dropUnitFromMachine = (m, id) => { if (!m) return; drop(m.reserved, id); drop(m.running, id); drop(m.unconfirmed, id); };
    const pushHistory = (entry) => { if (!unit) return; unit.history.push({ at, ...entry }); if (unit.history.length > MAX_HISTORY) unit.history.splice(0, unit.history.length - MAX_HISTORY); };
    switch (type) {
      case 'request-submitted':
        if (!requests[data.request.requestId]) requests[data.request.requestId] = { cancelled: false, lastServedAt: null, allocatedSeconds: 0, ...data.request };
        break;
      case 'request-served': {
        const request = requests[data.requestId];
        if (!request) break;
        request.lastServedAt = at;
        request.allocatedSeconds = (Number(request.allocatedSeconds) || 0) + (Number(data.seconds) || 0);
        break;
      }
      case 'request-cancelled': {
        const request = requests[data.requestId];
        if (!request) break;
        request.cancelled = true;
        request.cancelledAt = at;
        break;
      }
      case 'request-closed':
        delete requests[data.requestId];
        break;
      case 'unit-registered':
        if (!units[data.unit.unitId]) units[data.unit.unitId] = structuredClone(data.unit);
        else if (!units[data.unit.unitId].requests.includes(data.requestId)) units[data.unit.unitId].requests.push(data.requestId);
        break;
      case 'unit-offered':
        if (!unit) break;
        Object.assign(unit, {
          state: 'reserved', owner: data.machineId, epoch: data.epoch, tokenDigest: data.tokenDigest, accepted: false, grant: null,
          reservationExpiresAt: data.reservationExpiresAt, attempt: data.attempt, noSlotSinceMs: null, blockedReason: null,
          ...(data.counts ? { counts: data.counts } : {}),
        });
        dropUnitFromMachine(machine, unit.unitId);
        if (machine) machine.reserved.push(unit.unitId);
        pushHistory({ event: 'offered', epoch: data.epoch, attempt: data.attempt, machineId: data.machineId, reason: data.reason ?? 'dispatch' });
        break;
      case 'unit-accepted':
        if (!unit) break;
        Object.assign(unit, { state: 'running', accepted: true, attempt: data.attempt, grant: data.grant, deadlineAt: data.deadlineAt, budgetMs: data.budgetMs ?? null, reservationExpiresAt: null });
        unit.counts.attempts = (Number(unit.counts.attempts) || 0) + 1;
        dropUnitFromMachine(machine, unit.unitId);
        if (machine) { drop(machine.unconfirmed, unit.unitId); machine.running.push(unit.unitId); }
        pushHistory({ event: 'accepted', epoch: data.epoch, attempt: data.attempt, machineId: data.machineId });
        break;
      case 'unit-started': {
        const grant = unit?.grant;
        if (!grant || grant.epoch !== data.epoch || (grant.pid !== null && grant.pid !== undefined)) break;
        const pid = data.pid ?? null;
        if (pid !== null && (!Number.isInteger(pid) || pid <= 0)) break;
        Object.assign(grant, { pid, processStartedAt: data.processStartedAt ?? null, startedAt: at, startedAtMs: at });
        break;
      }
      case 'unit-revoked':
        if (!unit) break;
        Object.assign(unit, { state: data.nextState, epoch: data.epoch, owner: null, grant: null, accepted: false, reservationExpiresAt: null, blockedReason: data.blockedReason ?? null, budgetMs: null });
        if (data.counts) unit.counts = data.counts;
        dropUnitFromMachine(machine, unit.unitId);
        if (machine && data.otherMachineId) dropUnitFromMachine(machines[data.otherMachineId], unit.unitId);
        pushHistory({ event: 'revoked', epoch: data.epoch, reason: data.reason, nextState: data.nextState });
        break;
      case 'grants-renewed': {
        const m = machines[data.machineId];
        for (const entry of data.renewed ?? []) {
          const u = m && this.state.units[entry.unitId];
          if (u?.state === 'running' && u.grant && u.epoch === entry.epoch) {
            u.grant.expiresAtMs = entry.expiresAtMs;
            if (u.grant.startedAtMs === null) u.grant.startedAtMs = at;
          }
        }
        break;
      }
      case 'unit-completed':
        if (!unit) break;
        Object.assign(unit, { state: data.nextState, owner: data.keepOwner ? data.machineId : null, grant: null, accepted: false, result: data.nextState === 'pending' ? null : data.result, deadlineAt: null, budgetMs: null, reservationExpiresAt: null, blockedReason: data.blockedReason ?? null });
        if (data.lastCompleted) unit.lastCompleted = data.lastCompleted;
        if (data.counts) unit.counts = data.counts;
        dropUnitFromMachine(machine, unit.unitId);
        if (data.otherMachineId) dropUnitFromMachine(machines[data.otherMachineId], unit.unitId);
        if (data.buildEffect && machine) {
          if (data.buildEffect.ok) {
            if (!machine.buildKeys.includes(data.buildEffect.key)) machine.buildKeys.push(data.buildEffect.key);
            machine.buildFailed = machine.buildFailed.filter((key) => key !== data.buildEffect.key);
            machine.warmed = true;
          } else if (!machine.buildFailed.includes(data.buildEffect.key)) machine.buildFailed.push(data.buildEffect.key);
        }
        pushHistory({ event: 'completed', epoch: data.epoch, attempt: data.attempt, outcome: data.outcome, machineId: data.machineId, status: data.result?.status ?? null, code: data.result?.code ?? null });
        break;
      case 'unit-late-result':
        if (!unit) break;
        pushHistory({ event: 'late-result', epoch: data.epoch, attempt: data.attempt, status: data.status, code: data.code, conflict: data.conflict === true });
        if (data.conflict === true) {
          this.state.conflicts.push({ at, unitId: unit.unitId, settled: data.settled, late: data.late });
        }
        break;
      case 'unit-blocked':
        if (!unit) break;
        Object.assign(unit, { state: data.nextState ?? 'blocked', epoch: data.epoch, owner: null, grant: null, accepted: false, deadlineAt: null, budgetMs: null, reservationExpiresAt: null, blockedReason: data.reason });
        dropUnitFromMachine(machine, unit.unitId);
        if (data.otherMachineId) dropUnitFromMachine(machines[data.otherMachineId], unit.unitId);
        pushHistory({ event: 'blocked', epoch: data.epoch, reason: data.reason, nextState: data.nextState ?? 'blocked' });
        break;
      case 'machine-ready': {
        const prev = machines[data.machine.machineId] ?? newMachine(data.machine.machineId);
        machines[data.machine.machineId] = { ...newMachine(data.machine.machineId), ...prev, ...data.machine,
          health: { ...prev.health, ...data.machine.health }, reserved: data.machine.reserved ?? prev.reserved,
          running: data.machine.running ?? prev.running, unconfirmed: data.machine.unconfirmed ?? prev.unconfirmed,
          buildKeys: data.machine.buildKeys ?? prev.buildKeys, buildFailed: data.machine.buildFailed ?? prev.buildFailed };
        break;
      }
      case 'machine-session-ended':
        if (machine) Object.assign(machine, { sessionId: null, endedAt: at, ready: false, available: false, reason: 'session-ended' });
        break;
      case 'machine-health':
        if (machine) machine.health = { ...machine.health, ...data.health };
        break;
      case 'machine-unavailable':
        if (machine) Object.assign(machine, { lost: data.lost === true, available: false, reason: data.reason });
        break;
      case 'machine-available':
        if (machine) Object.assign(machine, { lost: false, reason: machine.reason === 'health probe failed' ? null : machine.reason });
        break;
      default:
        throw new Error(`Unknown scheduler ledger event: ${type}`);
    }
  }

  #commit(type, data, { at = this.now() } = {}) {
    if (this.fault) throw this.fault;
    const event = { seq: this.state.seq + 1, at: new Date(at).toISOString(), atMs: at, type, data };
    if (this.persist) {
      try {
        appendLineFsync(this.eventsFile, JSON.stringify(event) + '\n');
      } catch (error) {
        this.fault = new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `scheduler ledger could not persist "${type}"; dispatch stopped for reconciliation: ${error.message}`);
        throw this.fault;
      }
    }
    // reducer 里的时间统一用 atMs（毫秒），便于模拟时钟与测试断言
    this.#apply({ ...event, at: atMsOf(event) });
    this.state.seq = event.seq;
    if (this.persist && ++this.eventsSinceSnapshot >= this.snapshotEvery) this.snapshot();
    return event.seq;
  }

  snapshot() {
    if (!this.persist) return;
    this.state.snapshotSeq = this.state.seq;
    const previous = this.#readJson(this.snapshotFile);
    if (previous) {
      try { writeJsonAtomic(join(this.dir, 'snapshot.prev.json'), previous); } catch { /* 上一份备份失败不阻塞 */ }
    }
    writeJsonAtomic(this.snapshotFile, this.state);
    writeFileSync(this.eventsFile, '');
    this.eventsSinceSnapshot = 0;
  }

  /** 启动加载：回放快照 + 完整事件，然后先对账（reconcileOnStartup）再允许任何领取。 */
  load({ resumeGrants = false } = {}) {
    for (const name of ['snapshot.json', 'snapshot.prev.json']) {
      const parsed = this.#readJson(join(this.dir, name));
      if (!parsed || parsed.schemaVersion !== LEDGER_SCHEMA_VERSION) continue;
      if (parsed.policyVersion !== this.policy.policyVersion) {
        throw new SchedulerPolicyError(SCHEDULER_ERRORS.VERSION_MISMATCH, `scheduler ledger ${name} was written by policy ${parsed.policyVersion}, this runtime is ${this.policy.policyVersion}; mixed-version writes are refused`);
      }
      this.state = { ...emptyState(this.policy), ...structuredClone(parsed) };
      this.unitsByRequestIndex = null;
      this.state.requests ??= {};
      this.state.units ??= {};
      this.state.machines ??= {};
      this.state.conflicts ??= [];
      this.state.createdAt ??= null;
      this.restoredFrom = name;
      break;
    }
    let text = '';
    if (this.persist) {
      try { text = readFileSync(this.eventsFile, 'utf8'); } catch { /* 没有事件文件 */ }
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { break; } // 尾部撕裂半行不认
      if (!Number.isInteger(event.seq) || event.seq <= this.state.seq) continue;
      if (event.seq !== this.state.seq + 1) {
        throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `scheduler ledger event gap at seq ${event.seq} (expected ${this.state.seq + 1}); refusing to start without reconciliation`);
      }
      this.#apply({ ...event, at: atMsOf(event) });
      this.state.seq = event.seq;
    }
    this.reconcileOnStartup({resumeGrants});
    return this;
  }

  /** 协调端重启对账：旧会话全部作废、未 accept 的预留立即回池并升代次；在途项等停止确认或授权到期（且 selfStop）后再接手。 */
  reconcileOnStartup({resumeGrants = false} = {}) {
    const now = this.now();
    for (const machine of Object.values(this.state.machines)) {
      // A reconnecting TestHub client must still present the same per-session and per-grant tokens.
      // The default coordinator invalidates sessions. Neither mode admits work on stale snapshots.
      if (resumeGrants && machine.ready && machine.sessionId && machine.running.some(id => {
        const grant = this.state.units[id]?.grant;
        return grant?.sessionId === machine.sessionId && grant.expiresAtMs > now;
      })) {
        Object.assign(machine, { available:false, snapshot:null, snapshotAt:null, reason:'awaiting-snapshot' });
        continue;
      }
      if (machine.ready || machine.sessionId) {
        this.#commit('machine-session-ended', { machineId: machine.machineId }, { at: now });
        machine.reason = 'coordinator-restarted';
      }
      machine.sessionId = null;
      machine.ready = false;
      machine.available = false;
      machine.reason = 'coordinator-restarted';
      machine.snapshot = null;
      machine.snapshotAt = null;
    }
    for (const unit of Object.values(this.state.units)) {
      if (unit.state === 'reserved') {
        const next = this.#activeSubscribers(unit).length ? 'pending' : 'cancelled';
        this.#commit('unit-revoked', { unitId: unit.unitId, machineId: unit.owner, epoch: unit.epoch + 1, nextState: next, reason: 'reservation revoked: coordinator restarted before the unit was accepted' }, { at: now });
      }
    }
    // 注意：machine-session-ended 的 reducer 会把旧 running 推进 unconfirmed；重启后由 grant 到期 + selfStop 或确认停止再接手
    this.sweep(now);
    return this;
  }

  // ───────────────────────── 决策日志 ─────────────────────────

  #note(decision) {
    this.decisions.push({ seq: this.state.seq, at: new Date(this.now()).toISOString(), policyVersion: this.policy.policyVersion, policyHash: this.policy.policyHash, ...decision });
    if (this.decisions.length > MAX_DECISIONS) this.decisions.splice(0, this.decisions.length - MAX_DECISIONS);
  }

  drainDecisions() {
    const taken = this.decisions;
    this.decisions = [];
    return taken;
  }

  // ───────────────────────── 请求与订阅 ─────────────────────────

  #activeSubscribers(unit) {
    return (unit.requests ?? []).filter((id) => !this.requestCancelled(id));
  }

  submitRequest({ request, units = [] }) {
    if (!request?.requestId) throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'request needs a requestId');
    if (!this.state.requests[request.requestId]) {
      this.#commit('request-submitted', { request: { ...request, submittedAt: request.submittedAt ?? this.now(), unitCount: units.length } });
    }
    for (const unit of units) {
      if (!unit?.unitId) throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'unit needs a unitId');
      if (!this.state.units[unit.unitId]) {
        const record = {
          ...unit,
          files: unit.files ? [...unit.files] : null,
          history: [], noSlotSinceMs: null, noEligibleSinceMs: null,
          requests: [request.requestId],
          state: 'pending', owner: null, epoch: 0, attempt: 0, accepted: false, grant: null, deadlineAt: null,
          reservationExpiresAt: null, result: null, blockedReason: null, samples: [],
          counts: { attempts: 0, infraTakeovers: 0, isolatedRetries: 0, reassigned: 0 },
        };
        this.#commit('unit-registered', { unitId: unit.unitId, requestId: request.requestId, unit: record });
      } else {
        const existing = this.state.units[unit.unitId];
        // 已在其它请求里终态结算（passed/failed/blocked/cancelled）的相同输入单元：新订阅直接共享结论，不重跑
        this.#commit('unit-registered', { unitId: unit.unitId, requestId: request.requestId, unit: existing });
      }
    }
    this.#note({ type: 'request-submitted', runId: request.runId, requestId: request.requestId, units: units.length, planHash: request.planHash });
    return {
      request: this.state.requests[request.requestId],
      units: this.#unitsOf(request.requestId),
    };
  }

  requestCancelled(requestId) {
    return this.state.requests[requestId]?.cancelled === true;
  }

  /** 取消一个订阅：只撤销没有任何其它活跃订阅者的单元（在途且无人等的立即撤销授权让宿主自停）。 */
  cancelRequest(requestId) {
    const request = this.state.requests[requestId];
    if (!request) return { cancelled: 0, already: true };
    if (!request.cancelled) this.#commit('request-cancelled', { requestId });
    let cancelled = 0;
    for (const unit of Object.values(this.state.units)) {
      if (!unit.requests.includes(requestId) || TERMINAL.has(unit.state)) continue;
      if (this.#activeSubscribers(unit).length > 0) continue; // 还有别的订阅者在等：继续跑
      if (unit.state === 'running' || unit.state === 'committing') {
        const ownerId = unit.owner;
        this.#commit('unit-revoked', { unitId: unit.unitId, machineId: ownerId, epoch: unit.epoch + 1, nextState: 'cancelled', reason: 'all subscribers cancelled' });
        this.#note({ type: 'cancelled', unitId: unit.unitId, machineId: ownerId, reason: 'all subscribers cancelled' });
        cancelled++;
      } else {
        this.#commit('unit-blocked', { unitId: unit.unitId, machineId: unit.owner, epoch: unit.epoch + 1, nextState: 'cancelled', reason: 'request cancelled' });
        this.#note({ type: 'cancelled', unitId: unit.unitId, machineId: unit.owner, reason: 'request cancelled' });
        cancelled++;
      }
    }
    this.#blockUnsatisfiableDependents();
    return { cancelled, already: false };
  }

  /** requestId → 单元列表索引：一次 O(总单元数) 构建供所有请求共用，替代原先每次查询都 O(总单元数) 全扫导致的 O(请求数×单元数)。 */
  #unitsByRequest() {
    if (this.unitsByRequestIndex) return this.unitsByRequestIndex;
    const index = new Map();
    for (const unit of Object.values(this.state.units)) {
      for (const requestId of unit.requests ?? []) {
        let list = index.get(requestId);
        if (!list) { list = []; index.set(requestId, list); }
        list.push(unit);
      }
    }
    this.unitsByRequestIndex = index;
    return index;
  }

  #unitsOf(requestId) {
    return [...(this.#unitsByRequest().get(requestId) ?? [])];
  }

  getRequestStatus(requestId) {
    const request = this.state.requests[requestId];
    const mine = this.#unitsOf(requestId);
    const byState = {};
    for (const unit of mine) byState[unit.state] = (byState[unit.state] ?? 0) + 1;
    const active = mine.filter((unit) => ACTIVE.has(unit.state)).length;
    const cancelled = request?.cancelled === true;
    return {
      requestId,
      status: !request ? 'unknown' : cancelled ? 'cancelled' : active ? 'running' : 'done',
      total: mine.length, byState, active, done: !request || cancelled || active === 0,
      conflicts: this.state.conflicts.length, cancelled,
    };
  }

  /** 某台机器退出本次运行池（prepare 失败或宿主启动即死且不再拉起）：把它专属的 forcedMachine 未开始单元结清为 cancelled，避免请求永远 active。 */
  cancelUnrunnableMachineUnits(machineId, reason) {
    let count = 0;
    for (const unit of Object.values(this.state.units)) {
      if (unit.forcedMachine !== machineId || TERMINAL.has(unit.state)) continue;
      if (unit.state === 'running') continue; // 在途的由撤授权/失约到期路径处理
      this.#commit('unit-blocked', { unitId: unit.unitId, machineId: unit.owner, epoch: unit.epoch + 1, nextState: 'cancelled', reason });
      count++;
    }
    this.sweep(this.now());
    return { cancelled: count };
  }

  getQueueSnapshot() {
    const now = this.now();
    return {
      seq: this.state.seq, fault: this.fault ? this.fault.message : null, conflicts: this.state.conflicts.length,
      requests: Object.keys(this.state.requests).map((id) => this.getRequestStatus(id)),
      units: Object.values(this.state.units).reduce((acc, unit) => { acc[unit.state] = (acc[unit.state] ?? 0) + 1; return acc; }, {}),
      machines: Object.values(this.state.machines).map((machine) => ({
        machineId: machine.machineId, ready: machine.ready, available: machine.available, reason: machine.reason, lost: machine.lost,
        running: machine.running.length, reserved: machine.reserved.length, unconfirmed: machine.unconfirmed.length,
        buildKeys: [...machine.buildKeys], buildFailed: [...machine.buildFailed],
        freeSlots: machine.snapshot?.freeSlots ?? null, snapshotAgeMs: machine.snapshotAt === null ? null : now - machine.snapshotAt,
        health: { ...machine.health },
      })),
    };
  }

  getUnit(unitId) {
    return this.state.units[unitId] ?? null;
  }

  getMachine(machineId) {
    return this.state.machines[machineId] ?? null;
  }

  listMachines() {
    return Object.values(this.state.machines);
  }

  /** 已结算单元的完整结果（结果文件由 completeUnit 在结算前原子落盘）。 */
  getUnitResult(unitId) {
    const unit = this.state.units[unitId];
    // 终态但没有宿主结果文件的单元（如直接取消/依赖阻断/预留取消）同样要能被取到，否则合成与未完结统计会把它们漏掉
    if (!unit || (!unit.result && !TERMINAL.has(unit.state))) return null;
    let full = null;
    if (unit.result) {
      try { full = JSON.parse(readFileSync(join(this.resultsDir, `${unitId}.json`), 'utf8')); } catch { full = null; }
    }
    return {
      unit: {
        unitId, key: unit.key, phaseId: unit.phaseId, phaseKind: unit.phaseKind, kind: unit.kind,
        files: unit.files ? [...unit.files] : null, shard: unit.shard ?? null, index: unit.index ?? null,
        state: unit.state, requests: [...unit.requests], counts: { ...unit.counts }, history: [...unit.history], blockedReason: unit.blockedReason ?? null,
      },
      result: unit.result ?? null, full,
    };
  }

  getRequestResults(requestId) {
    return this.#unitsOf(requestId)
      .filter((unit) => TERMINAL.has(unit.state))
      .sort((a, b) => a.unitId.localeCompare(b.unitId))
      .map((unit) => this.getUnitResult(unit.unitId))
      .filter(Boolean);
  }

  closeRequest(requestId) {
    if (!this.state.requests[requestId]) return { closed: false };
    this.#commit('request-closed', { requestId });
    for (const [unitId, unit] of Object.entries(this.state.units)) {
      unit.requests = unit.requests.filter((id) => id !== requestId);
      if (!unit.requests.length) {
        if (unit.state === 'reserved') this.#commit('unit-revoked', { unitId, machineId: unit.owner, epoch: unit.epoch + 1, nextState: 'cancelled', reason: 'last request closed' });
        delete this.state.units[unitId];
      }
    }
    this.unitsByRequestIndex = null;
    for (const machine of Object.values(this.state.machines)) {
      machine.reserved = machine.reserved.filter((id) => this.state.units[id]);
      machine.running = machine.running.filter((id) => this.state.units[id]);
      machine.unconfirmed = machine.unconfirmed.filter((id) => this.state.units[id]);
    }
    this.snapshot();
    return { closed: true };
  }

  // ───────────────────────── 机器会话、快照、健康 ─────────────────────────

  #machine(machineId, sessionId) {
    const machine = this.state.machines[machineId];
    if (!machine || !machine.ready) throw new SchedulerPolicyError(SCHEDULER_ERRORS.STALE_LEASE, `machine ${machineId} has no ready host session`);
    if (sessionId && machine.sessionId !== sessionId) throw new SchedulerPolicyError(SCHEDULER_ERRORS.STALE_LEASE, `machine ${machineId} session changed`);
    return machine;
  }

  machineReady({ machineId, sessionId, bootId = null, hostInfo = {}, isLocal = false, speedFactor = 1, hardwareKey = null, context = null }) {
    if (!machineId || !sessionId) throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'machineId and sessionId are required');
    const previous = this.state.machines[machineId];
    if (previous?.sessionId && previous.sessionId !== sessionId && previous.ready) {
      this.#note({ type: 'session-replaced', machineId, from: previous.sessionId, to: sessionId });
      for (const unitId of [...previous.reserved]) {
        const u = this.state.units[unitId];
        if (u?.state === 'reserved' && u.owner === machineId) this.#revoke(u, 'session replaced by a new host before the unit was accepted', 'pending');
      }
      // 旧会话的在途单元：撤销它们的 grant（不再续租），并放进 unconfirmed；授权到期后由 sweep 接手
      for (const unitId of [...previous.running]) {
        const u = this.state.units[unitId];
        if (u?.state === 'running' && u.grant) {
          if (!previous.hostInfo?.retainGrantOnRestart) u.grant.expiresAtMs = Math.min(u.grant.expiresAtMs, this.now() + 1000);
          if (!previous.unconfirmed.includes(unitId)) previous.unconfirmed.push(unitId);
        }
      }
    }
    const prevBuild = { buildKeys: [...(previous?.buildKeys ?? [])], buildFailed: [...(previous?.buildFailed ?? [])] };
    const record = {
      ...prevBuild,
      machineId, ready: true, sessionId, bootId: bootId ?? previous?.bootId ?? null, isLocal: isLocal === true,
      selfStop: hostInfo.selfStop !== false,
      hardwareKey: hardwareKey ?? previous?.hardwareKey ?? null,
      speedFactor: Number.isFinite(Number(speedFactor)) && Number(speedFactor) > 0 ? Number(speedFactor) : 1,
      context: context ?? previous?.context ?? null,
      hostInfo: {
        retainGrantOnRestart: hostInfo.retainGrantOnRestart === true, cpus: hostInfo.cpus ?? null, totalMemMb: hostInfo.totalMemMb ?? null, node: hostInfo.node ?? null,
        hostRunId: hostInfo.hostRunId ?? null, workRoot: hostInfo.workRoot ?? null, artifactsRoot: hostInfo.artifactsRoot ?? null,
      },
      lost: false, available: false, reason: 'awaiting-snapshot', endedAt: null, report: null,
    };
    this.#commit('machine-ready', { machine: record });
    this.#note({ type: 'machine-ready', machineId, isLocal: record.isLocal, selfStop: record.selfStop });
    return this.state.machines[machineId];
  }

  machineSessionEnded({ machineId, sessionId, report = null }) {
    const machine = this.state.machines[machineId];
    if (!machine || (sessionId && machine.sessionId && machine.sessionId !== sessionId)) return { ok: false };
    this.#commit('machine-session-ended', { machineId });
    machine.report = report;
    for (const unitId of [...machine.reserved]) {
      const unit = this.state.units[unitId];
      if (unit && unit.state === 'reserved' && unit.owner === machineId) this.#revoke(unit, 'host session ended before the unit was accepted', 'pending');
    }
    for (const unitId of [...machine.running]) {
      const unit = this.state.units[unitId];
      if (unit?.state === 'running' && unit.grant && unit.grant.sessionId === sessionId) {
        // 宿主已结束（bye）却在 running 列表里：它已经完成收尾不会再报新结果（或已报过 done），缩短授权等待接手
        unit.grant.expiresAtMs = Math.min(unit.grant.expiresAtMs, this.now() + 1000);
        if (!machine.unconfirmed.includes(unitId)) machine.unconfirmed.push(unitId);
      }
    }
    this.#note({ type: 'machine-session-ended', machineId, status: report?.status ?? null });
    return { ok: true };
  }

  machineSnapshot({ machineId, sessionId, snapshot, receivedAt = this.now() }) {
    const machine = this.#machine(machineId, sessionId);
    const seq = Number(snapshot?.seq);
    const valid = Number.isInteger(seq) && seq > (machine.snapshotSeq ?? 0) && Number.isFinite(Number(snapshot?.freeSlots)) && Number(snapshot.freeSlots) >= 0
      && (snapshot.machineCpuPercent === null || snapshot.machineCpuPercent === undefined || Number.isFinite(Number(snapshot.machineCpuPercent)));
    if (!valid) {
      if (machine.snapshotAt === null || receivedAt - machine.snapshotAt > this.policy.lease.dispatchStaleMs) {
        machine.available = false;
        machine.reason = SCHEDULER_ERRORS.INVALID_SAMPLE;
      }
      this.#note({ type: 'invalid-resource-snapshot', machineId, seq: snapshot?.seq ?? null });
      return { ok: false, code: SCHEDULER_ERRORS.INVALID_SAMPLE };
    }
    machine.snapshotSeq = seq;
    machine.snapshot = { ...snapshot, receivedAt };
    machine.snapshotAt = receivedAt;
    if (snapshot.bootId && machine.bootId && snapshot.bootId !== machine.bootId) {
      // 机器重启过：旧进程都不存在了
      this.#note({ type: 'machine-rebooted', machineId, from: machine.bootId, to: snapshot.bootId });
      for (const unitId of [...machine.running]) {
        const u = this.state.units[unitId];
        if (u?.state === 'running') this.#takeover(u, 'machine rebooted while unit was running');
      }
      machine.unconfirmed = [];
      machine.bootId = snapshot.bootId;
    } else if (snapshot.bootId) {
      machine.bootId = snapshot.bootId;
    }
    machine.available = !machine.lost;
    machine.reason = machine.lost ? machine.reason : null;
    return { ok: true };
  }

  recordMachineProbeResult({ machineId, ok, at = this.now() }) {
    const machine = this.state.machines[machineId];
    if (!machine) return { lost: false, failures: 0 };
    const health = { ...machine.health };
    if (ok) Object.assign(health, { ok: true, failures: 0, lastOkAt: at });
    else Object.assign(health, { ok: false, failures: (health.failures ?? 0) + 1, lastFailureAt: at });
    if (health.failures >= (this.policy.lease.healthMaxFailures ?? 3) && !machine.lost) {
      this.#commit('machine-health', { machineId, health });
      this.handleMachineUnavailable({ machineId, reason: 'health probe failed 3 times', at });
      return { lost: true, failures: health.failures, reason: 'health probe failed 3 times' };
    }
    this.#commit('machine-health', { machineId, health });
    if (ok && machine.lost) this.machineAvailable({ machineId });
    return { lost: this.state.machines[machineId].lost, failures: health.failures, reason: this.state.machines[machineId].reason };
  }

  handleMachineUnavailable({ machineId, reason, at = this.now() }) {
    const machine = this.state.machines[machineId];
    if (!machine) return;
    this.#commit('machine-unavailable', { machineId, reason, lost: true }, { at });
    for (const unitId of [...machine.reserved]) {
      const unit = this.state.units[unitId];
      if (unit && unit.state === 'reserved' && unit.owner === machineId) this.#revoke(unit, `machine unavailable: ${reason}`, 'pending');
    }
    for (const unitId of [...machine.running]) {
      const unit = this.state.units[unitId];
      if (unit?.state === 'running' && unit.grant) {
        // 立即停发；有自停保障的等 grant 到期（见 #sweep），无法确认停止的阻塞等待确认
        if (!machine.unconfirmed.includes(unitId)) machine.unconfirmed.push(unitId);
        if (unit.deadlineAt !== null) unit.deadlineAt = Math.min(unit.deadlineAt, nowOr(at));
      }
    }
    this.#note({ type: 'machine-unavailable', machineId, reason, unconfirmed: [...machine.unconfirmed] });
  }

  machineAvailable({ machineId }) {
    const machine = this.state.machines[machineId];
    if (!machine || !machine.lost) return;
    this.#commit('machine-available', { machineId });
    this.#note({ type: 'machine-available', machineId });
  }

  /** 明确确认某代次已停止执行：立即回收接手，无需等 grant 到期。 */
  confirmUnitStopped({ machineId, ledgerUnitId, epoch }) {
    const unit = this.state.units[ledgerUnitId];
    const machine = this.state.machines[machineId];
    if (!unit || !machine) return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE };
    machine.unconfirmed = machine.unconfirmed.filter((id) => id !== ledgerUnitId);
    if (unit.state !== 'running' || unit.epoch !== epoch) return { ok: true, settled: true };
    this.#takeover(unit, 'execution confirmed stopped before reporting a result');
    return { ok: true, settled: false };
  }

  // ───────────────────────── 派发视图与领取 ─────────────────────────

  #dependencyStatus(unit) {
    for (const id of unit.dependencies ?? []) {
      const dep = this.state.units[id];
      if (!dep) return 'missing';
      if (dep.state === 'failed' || dep.state === 'blocked' || dep.state === 'cancelled') return 'failed';
      if (dep.state !== 'passed') return 'waiting';
    }
    return 'ready';
  }

  #dispatchable(unit) {
    if (unit.state !== 'pending') return false;
    if (this.#activeSubscribers(unit).length === 0) return false;
    return this.#dependencyStatus(unit) === 'ready';
  }

  #machineViews(now) {
    const units = this.state.units;
    const out = [];
    const present = new Set();
    for (const machine of Object.values(this.state.machines)) {
      if (!machine.ready) continue;
      present.add(machine.machineId);
      const snapshot = machine.snapshot ?? {};
      const running = machine.running.map((id) => units[id]).filter((u) => u?.grant && u.state === 'running');
      const reserved = machine.reserved.map((id) => units[id]).filter((u) => u?.state === 'reserved');
      const fresh = machine.snapshotAt !== null && now - machine.snapshotAt <= this.policy.lease.dispatchStaleMs;
      const freeSlots = Number.isFinite(Number(snapshot.freeSlots)) ? Math.max(0, Number(snapshot.freeSlots)) : 0;
      out.push({
        machineId: machine.machineId,
        available: machine.available === true && fresh && !machine.lost,
        reason: machine.lost ? (machine.reason ?? 'machine-unavailable') : !fresh ? 'snapshot-stale' : machine.available !== true ? (machine.reason ?? 'not-available') : null,
        freeSlots,
        offeredCount: 0,
        runningRemainingSeconds: running.map((u) => remainingEstimateSeconds({
          predictedSeconds: u.grant.reservation?.predictedSeconds ?? u.standardSeconds,
          elapsedSeconds: (now - (u.grant.startedAtMs ?? u.grant.grantedAtMs)) / 1000,
        })),
        isLocal: machine.isLocal === true,
        hasInputs: true,
        buildKeys: new Set(machine.buildKeys ?? []),
        buildFailed: new Set(machine.buildFailed ?? []),
        warmed: machine.warmed === true || (machine.buildKeys?.length ?? 0) > 0,
        freeMemMb: Number.isFinite(Number(snapshot.freeMemMb)) ? Number(snapshot.freeMemMb) : machine.hostInfo?.totalMemMb ?? 0,
        totalMemMb: Number.isFinite(Number(snapshot.totalMemMb)) ? Number(snapshot.totalMemMb) : machine.hostInfo?.totalMemMb ?? 0,
        exclusiveActive: [...running, ...reserved].some((u) => u.exclusive === true),
        exclusiveResourceKeys: new Set([...running, ...reserved].flatMap((u) => [...(u.exclusiveResources ?? []), ...(u.exclusiveKey ? [u.exclusiveKey] : [])])),
        activeCount: running.length + reserved.length,
        speedFactor: machine.speedFactor ?? 1,
        labels: Array.isArray(snapshot.labels) ? snapshot.labels : [],
        syncSeconds: this.machineCosts.get(machine.machineId)?.syncSeconds,
        buildSeconds: this.machineCosts.get(machine.machineId)?.buildSeconds,
      });
    }
    // 请求声明参与、但宿主尚未 ready（例如还在远端 prepare）的机器也必须出现在候选视图里（available=false → machine-unavailable），
    // 否则 forcedMachine 单元在首台机器 pull 时会因视图里只剩自己而误判「全池 machine-not-allowed」提前永久阻断
    const expectedIds = new Set(Object.values(this.state.requests).filter((r) => !r.cancelled).flatMap((r) => r.machines ?? []));
    for (const mid of expectedIds) {
      if (present.has(mid)) continue;
      const known = this.state.machines[mid];
      out.push({
        machineId: mid, available: false, reason: known?.lost ? (known.reason ?? 'machine-unavailable') : 'host-not-ready',
        freeSlots: 0, offeredCount: 0, runningRemainingSeconds: [], isLocal: mid === 'local' || known?.isLocal === true, hasInputs: false,
        buildKeys: new Set(known?.buildKeys ?? []), buildFailed: new Set(known?.buildFailed ?? []), warmed: false,
        freeMemMb: known?.hostInfo?.totalMemMb ?? 0, totalMemMb: known?.hostInfo?.totalMemMb ?? 0,
        exclusiveActive: false, exclusiveResourceKeys: new Set(), activeCount: 0, speedFactor: known?.speedFactor ?? 1,
        syncSeconds: this.machineCosts.get(mid)?.syncSeconds, buildSeconds: this.machineCosts.get(mid)?.buildSeconds,
      });
    }
    return out;
  }

  #publicItem(unit) {
    return {
      unitKey: unit.key ?? null,
      phaseId: unit.phaseId, phaseKind: unit.phaseKind, kind: unit.kind,
      files: unit.files ? [...unit.files] : null, shard: unit.shard ?? null, index: unit.index ?? null,
      category: unit.category, unitSignature: unit.unitSignature ?? null, standardSeconds: unit.standardSeconds ?? null,
      resources: unit.resources ?? [], exclusiveResources: unit.exclusiveResources ?? [], exclusive: unit.exclusive === true, exclusiveKey: unit.exclusiveKey ?? null,
      dependencies: unit.dependencies ?? [], buildKey: unit.buildKey ?? null, needsBuild: unit.needsBuild ?? null, providesBuildKey: unit.providesBuildKey ?? null,
      machine: unit.forcedMachine ?? null,
    };
  }

  /** 原子领取：pending → reserved 并升代次；只把全局 selectGlobalDispatch 判给这台机器的单元发给这台机器。 */
  offerUnits({ machineId, sessionId, freeSlots = 0, maxOffers = 1, prefetch = null, maxUnitSeconds = null }) {
    const now = this.now();
    const machine = this.#machine(machineId, sessionId);
    this.sweep(now);
    if (this.fault || machine.lost) return { offers: [], reason: machine.lost ? 'machine-lost' : 'ledger-fault', serverTime: now };
    const prefetchCount = Math.max(0, Math.min(this.policy.lease.prefetchMax, Number.isInteger(prefetch) ? prefetch : 0));
    const requestedFree = Math.max(0, Math.floor(freeSlots));
    const capBySlots = Math.min(requestedFree, Math.max(0, Math.floor(maxOffers)));
    const capacity = Math.max(0, Math.min(requestedFree + prefetchCount, capBySlots + prefetchCount));
    if (capacity <= 0) return { offers: [], reason: 'no-free-slot', serverTime: now };

    const views = this.#machineViews(now);
    // Request barriers wait for completion, including unsuccessful verdicts. A missing parent never releases work.
    const waiting = new Set(Object.values(this.state.requests)
      .filter(r => this.requestPaused?.(r.requestId) || (r.afterJob && (!this.state.requests[r.afterJob] || !this.getRequestStatus(r.afterJob).done)))
      .map(r => r.requestId));
    const requests = Object.values(this.state.requests)
      .filter((request) => !request.cancelled && !waiting.has(request.requestId))
      .map((request) => ({
        requestId: request.requestId, submitSeq: request.submitSeq ?? 0, submittedAt: request.submittedAt ?? now,
        lastServedAt: request.lastServedAt ?? request.submittedAt ?? now, allocatedSeconds: request.allocatedSeconds ?? 0,
        cancelled: false, pendingCount: this.#unitsOf(request.requestId).filter((u) => this.#dispatchable(u)).length,
      }));
    const dispatchable = [];
    for (const unit of Object.values(this.state.units)) {
      if (!this.#dispatchable(unit)) continue;
      // A shared unit is runnable for any active subscriber, including when the original batch is paused.
      const requestId = unit.requests.find(id => !waiting.has(id) && !this.state.requests[id]?.cancelled);
      if (requestId) dispatchable.push(requestId === unit.requestId ? unit : { ...unit, requestId });
    }
    // 云端软时长窗口（GA windowMinutes）：只挑出预估耗时可放进剩余窗口的任务；不预留、不标阻塞，长任务留给窗口充裕的机器
    const windowCapSec = Number.isFinite(maxUnitSeconds) && maxUnitSeconds > 0 ? maxUnitSeconds : null;
    const candidateDispatchable = windowCapSec === null
      ? dispatchable
      : dispatchable.filter((u) => Math.max(0, Number(u.standardSeconds) || 0) <= windowCapSec);
    const critical = criticalSecondsMap(Object.values(this.state.units));
    const selection = selectGlobalDispatch({
      units: candidateDispatchable, machines: views, requests, now, policy: this.policy,
      estimateOf: this.estimateOf, machineCosts: this.machineCosts, critical, unitMachineFilter: this.unitMachineFilter,
      unitOrder: this.unitOrder,
    });

    for (const blocked of selection.blocked) {
      const unit = this.state.units[blocked.unitId];
      if (!unit || unit.state !== 'pending') continue;
      const reason = blocked.candidates.map((row) => `${row.machineId}: ${row.rejected}`).join(', ') || 'no machine';
      unit.noEligibleSinceMs ??= now;
      unit.lastNoMachineReason = reason;
      const permanentlyUnfit = blocked.candidates.length > 0
        && blocked.candidates.every((row) => row.rejected === 'machine-not-allowed' || row.rejected === 'dependency-failed');
      if (permanentlyUnfit) {
        this.#commit('unit-blocked', { unitId: unit.unitId, machineId: unit.owner, epoch: unit.epoch + 1, nextState: 'blocked', reason: `no machine can run this unit (${reason})` });
        this.#note({ type: 'unit-blocked', unitId: unit.unitId, key: unit.key, requestId: unit.requests[0] ?? null, reason });
        this.#blockUnsatisfiableDependents();
      } else if (!unit.starvationNoted || now - unit.starvationNoted >= this.policy.lease.starvationMs) {
        unit.starvationNoted = now;
        this.#note({ type: 'no-eligible-machine', unitId: unit.unitId, requestId: unit.requests[0] ?? null, reason, waitedMs: now - unit.noEligibleSinceMs });
      }
    }
    for (const prediction of selection.predictions) {
      const unit = this.state.units[prediction.unitId];
      if (!unit) continue;
      unit.noSlotSinceMs ??= now;
      unit.predictedMachineId = prediction.machineId;
      unit.predictedF = prediction.F;
    }
    for (const guard of selection.guards) this.#note({ type: 'starvation-guard', ...guard });

    const mine = selection.decisions
      .filter((decision) => decision.machineId === machineId && !this.#softRejected(decision.unitId, machineId, now))
      .slice(0, capacity);
    const offers = mine.map((decision) => this.#offer(this.state.units[decision.unitId], machine, decision, now));
    for (const [requestId, seconds] of Object.entries(mine.reduce((acc, decision) => {
      const u = this.state.units[decision.unitId];
      acc[decision.requestId] = (acc[decision.requestId] ?? 0) + (Number(u?.standardSeconds) || 0);
      return acc;
    }, {}))) {
      this.#commit('request-served', { requestId, seconds });
    }
    const reason = offers.length ? null
      : selection.decisions.length ? 'assigned-elsewhere'
        : selection.predictions.length ? 'waiting-for-better-slot'
          : selection.blocked.length ? 'no-eligible-machine' : 'no-work';
    return { offers, reason, serverTime: now, predictions: selection.predictions.length, guards: selection.guards.length };
  }

  #softRejected(unitId, machineId, now) {
    const key = `${unitId}|${machineId}`;
    const until = this.softRejects.get(key) ?? 0;
    if (until <= now) { if (until) this.softRejects.delete(key); return false; }
    return true;
  }

  /**
   * 宿主 NACK（本地准入当场不接）：立即撤销预留回 pending 并升 epoch（旧 token 立即失效），
   * 只给这台机器 20 秒软冷却避免下一拍又原样塞回；其它机器同一毫秒就能领走。不做 15 秒压槽空转。
   */
  releaseOffer({ machineId, sessionId, ledgerUnitId, epoch, token, reason = 'host declined reservation' }) {
    this.#machine(machineId, sessionId);
    const unit = this.state.units[ledgerUnitId];
    if (!unit || unit.state !== 'reserved' || unit.owner !== machineId || unit.epoch !== epoch || unit.tokenDigest !== digestOf(token)) {
      return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE };
    }
    this.softRejects.set(`${ledgerUnitId}|${machineId}`, this.now() + 20_000);
    this.#revoke(unit, `host declined: ${String(reason).slice(0, 140)}`, 'pending');
    this.#note({ type: 'release', unitId: ledgerUnitId, key: unit.key, machineId, epoch, reason: String(reason).slice(0, 140) });
    return { ok: true };
  }

  #offer(unit, machine, decision, now) {
    const epoch = unit.epoch + 1;
    const token = randomBytes(24).toString('hex');
    const reservationExpiresAt = now + this.policy.lease.reservationTtlMs;
    const attempt = (Number(unit.counts?.attempts) || 0) + 1;
    this.#commit('unit-offered', {
      unitId: unit.unitId, machineId: machine.machineId, sessionId: machine.sessionId, epoch, tokenDigest: digestOf(token),
      reservationExpiresAt, attempt, reason: unit.counts.attempts > 0 || unit.counts.infraTakeovers > 0 ? 'takeover' : 'dispatch',
    });
    this.#note({ type: 'offer', unitId: unit.unitId, key: unit.key, requestId: decision.requestId, machineId: machine.machineId, epoch, attempt, F: decision.F, parts: decision.parts, candidates: decision.candidates });
    return {
      ledgerUnitId: unit.unitId, unitId: unit.key ?? unit.unitId, key: unit.key ?? unit.unitId, requestId: decision.requestId,
      epoch, leaseToken: token, attempt, machineId: machine.machineId,
      reservation: { expiresAtMs: reservationExpiresAt, ttlMs: this.policy.lease.reservationTtlMs, predictedSeconds: unit.standardSeconds ?? null },
      item: this.#publicItem(unit),
    };
  }

  /** 宿主本地准入复核通过后确认领取：建立运行授权并持久化，返回 ack（宿主收到 ack 才启动）。同 token 重复 accept 幂等。 */
  acceptOffer({ machineId, sessionId, ledgerUnitId, epoch, token, reservation = {}, timeoutMs = null }) {
    const now = this.now();
    const machine = this.#machine(machineId, sessionId);
    const unit = this.state.units[ledgerUnitId];
    if (!unit) return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE, ack: null };
    const digest = digestOf(token);
    if (unit.state === 'running' && unit.epoch === epoch && unit.owner === machineId && unit.tokenDigest === digest && unit.grant?.sessionId === sessionId) {
      if (now >= unit.grant.expiresAtMs) return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE, ack: null };
      return { ok: true, code: null, duplicate: true, ack: { grantExpiresAt: unit.grant.expiresAtMs, deadlineAt: unit.deadlineAt, attempt: unit.attempt } };
    }
    if (unit.state !== 'reserved' || unit.owner !== machineId || unit.epoch !== epoch || unit.tokenDigest !== digest) {
      return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE, ack: null };
    }
    if (now >= unit.reservationExpiresAt) {
      this.#revoke(unit, 'reservation expired before the host accepted it', 'pending');
      return { ok: false, code: SCHEDULER_ERRORS.NO_CAPACITY, ack: null };
    }
    if (this.requestCancelledFor(unit)) {
      this.#commit('unit-blocked', { unitId: unit.unitId, machineId, epoch: unit.epoch + 1, nextState: 'cancelled', reason: 'request cancelled before accept' });
      return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE, ack: null };
    }
    const grantTtlMs = this.policy.lease.grantTtlMs;
    const requestedTimeoutMs = Number(timeoutMs);
    const budgetMs = Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
      ? Math.max(20 * 60_000, requestedTimeoutMs)
      : Math.max(20 * 60_000, (Number(unit.standardSeconds) || 60) * 1000 * 3);
    const grant = {
      machineId, epoch, attempt: unit.attempt, sessionId, slotId: `${machineId}#slot${(machine.running.length % 64) + 1}`,
      grantedAtMs: now, heartbeatAtMs: now, expiresAtMs: now + grantTtlMs, startedAtMs: null,
      reservation: { cpuPercent: reservation.cpuPercent ?? null, memMb: reservation.memMb ?? null, predictedSeconds: reservation.predictedSeconds ?? unit.standardSeconds ?? null },
      pid: null, processStartedAt: null, retryReason: unit.counts.attempts > 0 ? 'takeover' : null,
    };
    this.#commit('unit-accepted', { unitId: unit.unitId, machineId, epoch, attempt: unit.attempt, grant, deadlineAt: now + budgetMs * 2 + this.policy.lease.graceMs, budgetMs });
    this.#note({ type: 'accepted', unitId: unit.unitId, key: unit.key, machineId, epoch, attempt: unit.attempt, reservation: grant.reservation, budgetMs });
    return { ok: true, code: null, ack: { grantExpiresAt: grant.expiresAtMs, deadlineAt: this.state.units[ledgerUnitId].deadlineAt, attempt: unit.attempt } };
  }

  requestCancelledFor(unit) {
    return (unit.requests ?? []).some((id) => !this.requestCancelled(id)) ? false : true;
  }

  noteStarted({ machineId, ledgerUnitId, epoch, token, pid, processStartedAt }) {
    const unit = this.state.units[ledgerUnitId];
    if (!unit || unit.state !== 'running' || unit.epoch !== epoch || unit.tokenDigest !== digestOf(token)
      || (unit.owner && unit.owner !== machineId)) return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE };
    if (!Number.isInteger(pid) || pid <= 0) return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE };
    if (!unit.grant || unit.grant.epoch !== epoch) return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE };
    if (unit.grant.pid !== null && unit.grant.pid !== undefined) {
      if (unit.grant.pid === pid) return { ok: true };
      return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE };
    }
    this.#commit('unit-started', { unitId: ledgerUnitId, machineId, epoch, pid, processStartedAt: processStartedAt ?? null });
    return { ok: true };
  }

  /** 运行授权续租（宿主每次 pull 带在途 grants）：每次续 grantTtlMs，返回续上的与已失效的。内存更新定期随其它事件/快照落盘。 */
  renewGrants({ machineId, sessionId, grants = [] }) {
    const now = this.now();
    const machine = this.#machine(machineId, sessionId);
    const renewed = [];
    const stale = [];
    let dirty = false;
    for (const grant of grants) {
      const unit = this.state.units[grant.ledgerUnitId];
      const live = unit && unit.state === 'running' && unit.owner === machineId && unit.epoch === grant.epoch
        && unit.grant && unit.grant.sessionId === sessionId && unit.tokenDigest === digestOf(grant.token);
      if (!live || now >= unit.grant.expiresAtMs || this.requestCancelledFor(unit)) {
        stale.push({ ledgerUnitId: grant.ledgerUnitId, epoch: grant.epoch, stale: true, code: SCHEDULER_ERRORS.STALE_LEASE });
        continue;
      }
      unit.grant.heartbeatAtMs = now;
      unit.grant.expiresAtMs = now + this.policy.lease.grantTtlMs;
      if (unit.grant.startedAtMs === null) unit.grant.startedAtMs = unit.grant.grantedAtMs;
      dirty = true;
      renewed.push({ ledgerUnitId: grant.ledgerUnitId, epoch: grant.epoch, grantExpiresAt: unit.grant.expiresAtMs });
    }
    if (dirty) {
      // 续租心跳也要能扛协调端崩溃：定期写一个轻量 grant-renewed 事件（每条 pull 至多一条，不必逐个 grant 写盘）
      this.#commit('grants-renewed', { machineId, renewed: renewed.map((r) => ({ unitId: r.ledgerUnitId, epoch: r.epoch, expiresAtMs: r.grantExpiresAt })) }, { at: now });
    }
    return { renewed, stale };
  }

  reportSample({ machineId, ledgerUnitId, epoch, sample }) {
    const unit = this.state.units[ledgerUnitId];
    if (!unit || unit.epoch !== epoch) return { ok: false, code: SCHEDULER_ERRORS.INVALID_SAMPLE };
    unit.samples = [...(unit.samples ?? []), { at: this.now(), machineId, ...sample }].slice(-120);
    return { ok: true };
  }

  // ───────────────────────── 撤销、接手、结算 ─────────────────────────

  #revoke(unit, reason, nextState = 'pending') {
    const prevOwner = unit.owner;
    this.#commit('unit-revoked', { unitId: unit.unitId, machineId: prevOwner, epoch: unit.epoch + 1, nextState, reason });
    this.#note({ type: 'revoked', unitId: unit.unitId, key: unit.key, machineId: prevOwner, reason, nextState, epoch: unit.epoch });
  }

  /** 基础设施接手：每单元最多一次（跨重启持久化），再失败报阻塞。 */
  #takeover(unit, reason) {
    if (unit.state !== 'running' && unit.state !== 'committing') return;
    if (this.requestCancelledFor(unit)) {
      const counts = { ...unit.counts };
      this.#commit('unit-revoked', { unitId: unit.unitId, machineId: unit.owner, epoch: unit.epoch + 1, nextState: 'cancelled', reason, counts });
      this.#note({ type: 'cancelled', unitId: unit.unitId, key: unit.key, machineId: unit.owner, reason });
      return;
    }
    const verdict = classifyUnitResult(unit, { code: 2, failureKind: 'infrastructure' }, { policy: this.policy, requestCancelled: false });
    if (verdict.outcome === 'blocked') {
      const counts = { ...unit.counts };
      this.#commit('unit-completed', {
        unitId: unit.unitId, machineId: unit.owner, epoch: unit.epoch, attempt: unit.attempt, outcome: 'blocked', nextState: 'blocked', counts,
        blockedReason: `${reason}; infrastructure takeover limit reached`,
        result: { outcome: 'blocked', status: 'failed', code: 2, failureKind: 'infrastructure', error: `${reason}; infrastructure takeover limit reached`, durationMs: null, tests: 0, failedTests: 0, machineId: unit.owner, epoch: unit.epoch, attempt: unit.attempt, at: new Date(this.now()).toISOString() },
      });
      this.#note({ type: 'completed', unitId: unit.unitId, key: unit.key, outcome: 'blocked', reason });
      this.#blockUnsatisfiableDependents();
      return;
    }
    const counts = { ...unit.counts, infraTakeovers: (unit.counts.infraTakeovers ?? 0) + 1 };
    const prevOwner = unit.owner;
    this.#commit('unit-revoked', { unitId: unit.unitId, machineId: prevOwner, epoch: unit.epoch + 1, nextState: 'pending', reason, counts });
    this.#note({ type: 'takeover', unitId: unit.unitId, key: unit.key, machineId: prevOwner, reason, infraTakeovers: counts.infraTakeovers });
  }

  #blockUnsatisfiableDependents() {
    let changed = true;
    while (changed) {
      changed = false;
      for (const other of Object.values(this.state.units)) {
        if (TERMINAL.has(other.state)) continue;
        if (this.#dependencyStatus(other) !== 'failed') continue;
        const failedDep = (other.dependencies ?? []).map((id) => this.state.units[id]).find((dep) => dep && (dep.state === 'failed' || dep.state === 'blocked' || dep.state === 'cancelled'));
        const reason = `dependency ${failedDep?.phaseId ?? ''} did not pass (${failedDep?.state ?? 'missing'})`;
        this.#commit('unit-blocked', { unitId: other.unitId, machineId: other.owner, epoch: other.epoch + 1, nextState: 'blocked', reason });
        this.#note({ type: 'unit-blocked', unitId: other.unitId, key: other.key, reason });
        changed = true;
      }
    }
  }

  /**
   * 结算一次执行：完整结果先 fsync 原子落盘，再结算并持久化，最后才由 server 返回 ack。
   * - 重复 done（同 epoch 同 attempt 同 token）只结算一次，返回 duplicate；
   * - 旧代次/迟到结果只进审计（ignored），与已结算结论冲突时 blockRun = true（EVIDENCE_CONFLICT）；
   * - token 不匹配返回 STALE_LEASE（但落审计，不覆盖既有结论）。
   */
  async completeUnit({ machineId, sessionId, ledgerUnitId, epoch, attempt, token, result = {} }) {
    const machine = this.state.machines[machineId];
    const unit = this.state.units[ledgerUnitId];
    if (!unit || !machine) return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE, outcome: 'ignored', ignored: true };
    if (sessionId && unit.grant && unit.grant.sessionId && unit.state === 'running' && unit.grant.sessionId !== sessionId) {
      return { ok: false, code: SCHEDULER_ERRORS.STALE_LEASE, outcome: 'ignored', ignored: true };
    }
    const digest = digestOf(token);
    const terminalOrPending = TERMINAL.has(unit.state) || unit.state === 'pending';
    const sameDone = unit.lastCompleted
      && unit.lastCompleted.epoch === epoch && unit.lastCompleted.attempt === attempt
      && unit.lastCompleted.machineId === machineId && unit.lastCompleted.tokenDigest === digest;
    if (sameDone) {
      return { ok: true, outcome: unit.lastCompleted.outcome, unitState: unit.state, duplicate: true };
    }
    if (terminalOrPending || unit.epoch !== epoch || unit.state !== 'running' || unit.tokenDigest !== digest) {
      const knownEpochSeen = (unit.history ?? []).some((entry) => entry.epoch === epoch && (entry.machineId === machineId || entry.event === 'offered' || entry.event === 'accepted'));
      const conflict = unit.result ? ((Number(result.code) || 0) === 0) !== (unit.result.outcome === 'passed') : false;
      this.#commit('unit-late-result', { unitId: ledgerUnitId, epoch, attempt, status: result.status ?? null, code: result.code ?? null, conflict, settled: unit.result ? `${unit.result.outcome}@${unit.lastCompleted?.epoch ?? unit.epoch}` : null, late: `${result.status ?? 'unknown'}@${epoch}` });
      return {
        ok: knownEpochSeen, code: conflict ? SCHEDULER_ERRORS.EVIDENCE_CONFLICT : knownEpochSeen ? null : SCHEDULER_ERRORS.STALE_LEASE,
        outcome: 'ignored', ignored: true, unitState: unit.state, blockRun: conflict,
      };
    }

    // 1) 完整结果先落盘（fsync + 原子改名）；progress 只落白名单字段
    const progress = normalizeProgress(result.progress);
    const persisted = { ...result };
    if (Object.hasOwn(persisted, 'progress')) {
      if (progress) persisted.progress = progress;
      else delete persisted.progress;
    }
    const resultFile = join(this.resultsDir, `${ledgerUnitId}.json`);
    if (this.persist) {
      writeJsonAtomic(resultFile, { ...persisted, machineId, epoch, attempt, ledgerUnitId });
      if (unit.samples?.length) writeJsonAtomic(join(this.resultsDir, `${ledgerUnitId}.samples.json`), unit.samples);
    }
    // 2) 分类与计数（计数写进同一条 unit-completed 事件，原子持久化）
    const verdict = classifyUnitResult(unit, result, { requestCancelled: this.requestCancelledFor(unit), policy: this.policy });
    const counts = { ...unit.counts };
    if (verdict.outcome === 'requeued') counts.infraTakeovers = (counts.infraTakeovers ?? 0) + 1;
    if (result.isolatedRetry) counts.isolatedRetries = Math.min(this.policy.lease.maxIsolatedRetries ?? 1, (counts.isolatedRetries ?? 0) + 1);
    const tests = Array.isArray(result.tests) ? result.tests : [];
    const compact = {
      outcome: verdict.outcome, status: result.status ?? (verdict.outcome === 'passed' ? 'passed' : 'failed'), code: result.code ?? null,
      failureKind: verdict.failureKind ?? result.failureKind ?? null, error: result.error ?? null, category: result.category ?? null,
      durationMs: result.durationMs ?? null, ...(Number.isFinite(result.prepareMs) ? { prepareMs: result.prepareMs } : {}), isolatedRetry: result.isolatedRetry ?? null, overlapped: result.overlapped === true,
      ...(progress ? { progress } : {}),
      machineId, epoch, attempt, ledgerUnitId, unitKey: unit.key ?? null, phaseId: unit.phaseId, kind: unit.kind,
      tests: tests.length,
      failedTests: tests.filter((test) => !['passed', 'expected', 'skipped', 'pending', 'todo', 'deferred'].includes(test.status)).length,
      unexpectedSkips: result.unexpectedSkips ?? 0, log: result.log ?? null,
      ...(caseSummaryOf(result.caseSummary) ? { caseSummary: caseSummaryOf(result.caseSummary) } : {}),
      ...(detailMetaOf(result.detail) ? { detail: detailMetaOf(result.detail) } : {}),
      firstAttempt: result.firstAttempt ?? null,
      startedAt: result.startedAt ?? null, finishedAt: result.finishedAt ?? null,
      at: new Date(this.now()).toISOString(),
    };
    const nextState = verdict.outcome === 'requeued' ? 'pending' : verdict.outcome;
    const buildEffect = unit.providesBuildKey
      ? { key: unit.providesBuildKey, ok: nextState === 'passed' }
      : null;
    // unit-last-completed 幂等标记通过 'unit-completed' 的 lastCompleted 字段落到 reducer
    unit.lastCompleted = { epoch, attempt, machineId, tokenDigest: digest, outcome: verdict.outcome };
    this.#commitUnitCompleted(unit, {
      unitId: unit.unitId, machineId, epoch, attempt, outcome: verdict.outcome, nextState, result: compact, counts,
      blockedReason: nextState === 'blocked' ? (compact.error ?? 'unit blocked') : null,
      buildEffect, lastCompleted: unit.lastCompleted,
      otherMachineId: null,
    });
    this.#note({ type: 'completed', unitId: unit.unitId, key: unit.key, requestId: unit.requests[0] ?? null, machineId, epoch, attempt, outcome: verdict.outcome, status: compact.status, code: compact.code, failureKind: compact.failureKind, durationMs: compact.durationMs, isolatedRetry: compact.isolatedRetry, overlapped: compact.overlapped });
    if (nextState !== 'passed' && nextState !== 'pending') this.#blockUnsatisfiableDependents();
    return { ok: true, outcome: verdict.outcome, unitState: nextState, code: verdict.code ?? null, reason: nextState === 'blocked' ? (compact.error ?? 'unit blocked') : (nextState === 'failed' ? compact.error ?? null : null), result: compact, blockRun: false };
  }

  #commitUnitCompleted(unit, data) {
    this.#commit('unit-completed', data);
  }

  // ───────────────────────── 定时收束与改派 ─────────────────────────

  sweep(at = this.now()) {
    const now = at;
    const { lease } = this.policy;
    for (const machine of Object.values(this.state.machines)) {
      if (machine.snapshotAt !== null && now - machine.snapshotAt > lease.dispatchStaleMs && machine.available) {
        machine.available = false;
        machine.reason = 'snapshot-stale';
      }
      for (const unitId of [...machine.reserved]) {
        const unit = this.state.units[unitId];
        if (unit && unit.state === 'reserved' && unit.reservationExpiresAt !== null && now >= unit.reservationExpiresAt) {
          this.#revoke(unit, 'reservation expired without a running confirmation', 'pending');
        }
      }
      for (const unitId of [...machine.running]) {
        const unit = this.state.units[unitId];
        if (!unit || unit.state !== 'running' || !unit.grant) continue;
        const grantExpired = now >= unit.grant.expiresAtMs;
        const overrun = unit.deadlineAt !== null && now >= unit.deadlineAt;
        if (this.requestCancelledFor(unit)) {
          this.#takeover(unit, 'request cancelled');
          continue;
        }
        if (!overrun && !grantExpired) continue;
        // 有自停保障：授权到期后宿主必定已停本授权树；超预算但授权仍有效：先撤授权（升代次），宿主下一拍 pull 或 60s 内失约自停
        if (!machine.selfStop) {
          if (!unit.blockNoted) {
            unit.blockNoted = true;
            this.#note({ type: 'unconfirmed-stop', unitId, machineId: machine.machineId, reason: 'no fail-self-stop guarantee; waiting for stop confirmation' });
          }
          continue;
        }
        delete unit.blockNoted;
        this.#takeover(unit, overrun && !grantExpired ? 'unit exceeded its time budget; grant revoked (host self-stops stale grants)' : 'run grant expired without renewal; host self-stop window elapsed');
      }
      machine.unconfirmed = machine.unconfirmed.filter((id) => this.state.units[id]?.state === 'running');
    }
    this.#blockUnsatisfiableDependents();
  }

  /** 临近收尾改派未启动的预留（state==='reserved' 且未被 accept）：撤回旧预留（升代次）回 pending，按 F 重派，计数持久化最多一次。 */
  reassignReserved({ unitId, toMachineId, gainSeconds, remainingSeconds }) {
    const unit = this.state.units[unitId];
    const from = unit?.owner ?? null;
    const verdict = shouldReassignUnit({ unit, fromMachineId: from, toMachineId, gainSeconds, remainingSeconds, policy: this.policy });
    if (!verdict.reassign) return { ok: false, reason: verdict.reason };
    const counts = { ...unit.counts, reassigned: (unit.counts.reassigned ?? 0) + 1 };
    this.#commit('unit-revoked', { unitId, machineId: from, epoch: unit.epoch + 1, nextState: 'pending', reason: `reassigned from ${from} to ${toMachineId}`, counts });
    this.#note({ type: 'reassigned', unitId, key: unit.key, from, to: toMachineId, gainSeconds, remainingSeconds });
    return { ok: true, from, to: toMachineId, epoch: unit.epoch };
  }
}

function atMsOf(event) {
  return Number.isFinite(event.atMs) ? event.atMs : Date.parse(event.at);
}
const nowOr = (at) => (Number.isFinite(at) ? at : Date.now());

/**
 * 协调者锁：同一台调度主机同时只允许一个协调端。持有者活着（或确认不了）就拒绝接管；
 * 仅当确认持有者进程已退出（PID + 启动时刻 + token 核对）才回收锁文件。
 */
export async function acquireCoordinator({ dir = schedulerDir(), waitMs = 0, signal = null, pollMs = 1000, now = Date.now } = {}) {
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'coordinator.lock');
  const token = randomBytes(16).toString('hex');
  const startedAt = now();
  const tryUnlinkIfDead = () => {
    let raw;
    try { raw = readFileSync(lock, 'utf8'); } catch (error) { return error.code === 'ENOENT'; }
    let holder = null;
    try { holder = JSON.parse(raw); } catch { holder = null; }
    if (!holder || typeof holder !== 'object') return false; // 读不出持有者的锁不乱删
    const status = ownerStatus(holder, { fresh: true });
    if (status !== 'dead') return false;
    try { unlinkSync(lock); return true; } catch { return false; }
  };
  for (;;) {
    signal?.throwIfAborted();
    try {
      writeFileSync(lock, JSON.stringify({ ...owner(), host: hostname(), token, acquiredAt: new Date(now()).toISOString() }), { flag: 'wx' });
      return {
        token,
        dir,
        release: () => {
          try {
            const current = JSON.parse(readFileSync(lock, 'utf8'));
            if (current?.token === token) unlinkSync(lock);
          } catch { /* 已删除或读不出时不强行删 */ }
        },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (tryUnlinkIfDead()) continue;
      if (now() - startedAt >= waitMs) {
        let pid = '?';
        try { pid = JSON.parse(readFileSync(lock, 'utf8')).pid ?? '?'; } catch { /* ignore */ }
        throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `another scheduler coordinator is already running on this host (pid ${pid}); refusing to start a second one`);
      }
      await sleep(pollMs, undefined, signal ? { signal } : {});
    }
  }
}

export { ACTIVE as SCHEDULER_ACTIVE_STATES, TERMINAL as SCHEDULER_TERMINAL_STATES };
export const createSchedulerLedger = (options) => new SchedulerLedger(options).load();
