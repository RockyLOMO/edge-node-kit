/**
 * 71 号 T-01：统一测试调度策略（版本、默认值、边界、交叉校验、错误码与请求归一）。
 * 纯模块（只读环境变量与受保护管理员配置文件，不连测试机、不领租约、不写账本）。
 * 策略取自调度主机受控安装目录；普通任务只能提交范围，不能覆盖 CPU 组、运行根、租约、倍率或超时。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const SCHEDULER_POLICY_VERSION = '71-adaptive-v1';
export const SCHEDULER_PROTOCOL_VERSION = 1;
export const MACHINE_SCHEMA_VERSION = 4;
export const SCHEDULER_DIR_NAME = 'scheduler-v1';
export const FRAME_SCHEMA_VERSION = 1;

export const SCHEDULER_ERRORS = Object.freeze({
  POLICY_DENIED: 'POLICY_DENIED',
  STALE_LEASE: 'STALE_LEASE',
  NO_CAPACITY: 'NO_CAPACITY',
  INVALID_SAMPLE: 'INVALID_SAMPLE',
  VERSION_MISMATCH: 'VERSION_MISMATCH',
  EVIDENCE_CONFLICT: 'EVIDENCE_CONFLICT',
});
export const SCHEDULER_ERROR_CODES = Object.freeze(Object.values(SCHEDULER_ERRORS));

export class SchedulerPolicyError extends Error {
  constructor(code, message, details = undefined) {
    if (!SCHEDULER_ERROR_CODES.includes(code)) throw new Error(`Unknown scheduler error code: ${code}`);
    super(message);
    this.name = 'SchedulerPolicyError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export const TASK_CATEGORIES = Object.freeze([
  'exclusive-performance', // 独占性能测量
  'dynamic-frame', // 动态逐帧
  'e2e', // 普通 E2E
  'tooling', // 工具自测
  'game-unit', // 游戏单测
  'server-unit', // 服务端单测
  'build-typecheck', // 构建 / 类型检查
  'other', // 其他受管命令
]);

const PERF_EXCLUSIVE = /(?:[._/-](?:perf|performance)[._/-]|performance\.spec\.|\.perf\.spec\.|bench(?:mark)?\.spec\.)/i;

/** 任务类别按固定优先级识别，只有同类可以互借资源样本（§4.1）。 */
export function taskCategoryOf(descriptor = {}) {
  const { phaseId = '', kind = '', files = [], shard = null, exclusivePerformance = false } = descriptor;
  if (exclusivePerformance === true || phaseId === 'exclusive-performance') return 'exclusive-performance';
  if (shard || (phaseId === 'game-e2e' && Array.isArray(files) && files.some((file) => /\.dynamic-visual[^/]*\.spec\.ts$/.test(file) && !exclusivePerformance))) {
    // 带非空分片的动态视觉文件按逐帧类；普通 spec 即使在同一阶段也不混入逐帧类
    if (shard) return 'dynamic-frame';
  }
  const list = Array.isArray(files) ? files : [];
  if (phaseId === 'game-e2e' && list.length && list.every((file) => /\.dynamic-visual[^/]*\.spec\.ts$/.test(file))) return 'dynamic-frame';
  if (PERF_EXCLUSIVE.test(String(phaseId)) || (list.length > 0 && list.every((file) => PERF_EXCLUSIVE.test(file)) && kind === 'e2e' && exclusivePerformance)) {
    return 'exclusive-performance';
  }
  if (phaseId === 'game-e2e' || kind === 'e2e') return 'e2e';
  if (phaseId === 'tooling' || kind === 'selftest') return 'tooling';
  if (phaseId === 'game-unit') return 'game-unit';
  if (phaseId === 'server-unit') return 'server-unit';
  if (/^(?:game|server)-(?:build|typecheck)$/.test(phaseId) || kind === 'build') return 'build-typecheck';
  return 'other';
}

const freeze = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
};

/** §4.1 / §5.1 / §5.2 / §3.3 / §6 的拟定默认值（管理员只可下调资源上限或停用机器）。 */
export const DEFAULT_SCHEDULER_POLICY = freeze({
  schemaVersion: 1,
  policyVersion: SCHEDULER_POLICY_VERSION,
  protocolVersion: SCHEDULER_PROTOCOL_VERSION,
  machineSchemaVersion: MACHINE_SCHEMA_VERSION,
  cpu: {
    hardCapPercent: 70,
    targetPercent: 75,
    warnPercent: 80,
    emergencyPercent: 90,
    fastPeriodMs: 300,
    fastMaxRisePercentPerStep: 5,
    samplePeriodMs: 1000,
    queueSampleMs: 500,
    windowSeconds: 10,
    shortWindowSeconds: 3,
    staleSampleMs: 2000,
    invalidSamplesToMin: 3,
    minExpandValidSeconds: 10,
    maxCooldownMs: 30_000,
  },
  concurrency: {
    initialTarget: 1,
    maxCap: 8,
    maxToolFilesPerBatch: 4,
    initialToolFilesPerBatch: 1,
    vitestMaxWorkers: 2,
    playwrightWorkers: 1,
    adjustIntervalMs: 15_000,
    cooldownAfterWarnMs: 30_000,
    bandLowPercent: 50,
    bandMidPercent: 65,
    bandHoldPercent: 75,
    bandPausePercent: 80,
    lightItemCpuCeilingPercent: 10,
    memoryDropTarget: 1,
  },
  memory: {
    // 71 精简路线（用户 2026-12-24 明确）：默认不做内存准入硬门（内存只观测入报告），准入只看 CPU；内存规则仍保留，enforced:true 可启用
    enforced: false,
    minReserveMb: 2048,
    reserveRatio: 0.15,
    browserReserveMb: 2048,
    otherReserveMb: 1024,
    peakSafetyFactor: 1.2,
    minStableReserveMb: 512,
  },
  predict: {
    // 冷启动首次单路探测前的保守预留（仅作首个探测预留，探测完成后改用实测历史）
    probeCpuPercent: Object.freeze({
      'exclusive-performance': 80, 'dynamic-frame': 35, e2e: 30, tooling: 15,
      'game-unit': 30, 'server-unit': 25, 'build-typecheck': 35, other: 25,
    }),
  },
  learning: {
    retentionDays: 30,
    maxSamplesPerKey: 30,
    emaAlpha: 0.3,
    minKeySamples: 3,
    pQuantiles: Object.freeze([0.9, 0.95, 0.99]),
    throttleBusyFraction: 0.1,
    throttleCapRatio: 0.9,
  },
  throughput: {
    windowMinSeconds: 60,
    windowMinCompletions: 3,
    extendToCompletions: 3,
    improvementKeepRatio: 0.05,
    regressionFreezeRatio: 0.1,
    freezeMs: 10 * 60_000,
    compareWindows: 3,
    maxExternalLoadDeltaPercent: 5,
    defaultStandardSeconds: 45,
  },
  lease: {
    reservationTtlMs: 15_000,
    prefetchDefault: 1,
    prefetchMax: 2,
    localSnapshotMs: 1000,
    heartbeatPushMs: 5000,
    dispatchStaleMs: 10_000,
    renewMs: 5000,
    grantTtlMs: 60_000,
    healthPeriodMs: 15_000,
    healthTimeoutMs: 5000,
    healthMaxFailures: 3,
    graceMs: 60_000,
    coordinatorIdleExitMs: 120_000,
    starvationMs: 120_000,
    maxInfraTakeovers: 1,
    maxIsolatedRetries: 1,
    maxReassignPerUnit: 1,
  },
  dispatch: {
    batchTargetSeconds: 180,
    batchMinSeconds: 120,
    batchMaxSeconds: 300,
    heavyUnitSeconds: 300,
    overrunMinExtraSeconds: 5,
    overrunRatio: 0.1,
    reassignMinGainSeconds: 5,
    reassignMinGainRatio: 0.05,
    fairnessWindowMs: 120_000,
    hotReserveWindowMs: 120_000,
    frameMaxBytes: 64 * 1024,
    // 冷同步（快照 + 依赖）与远端证据回传的拟定秒数；运行时由协调端近 10 次中位秒数替换
    coldSyncSeconds: 90,
    evidencePullRemoteSeconds: 5,
    decisionRetentionDays: 30,
    legacyWeightHintTtlMs: 24 * 60 * 60_000,
  },
  timeouts: {
    minSamplesPerMachine: 3,
    minComparableFiles: 3,
    minMedianSeconds: 1,
    factor: 1.2,
    scaleMin: 1,
    scaleMax: 4,
    maxStep: 0.5,
    quantum: 0.25,
    unknownScale: 1.5,
    localReferenceScale: 1,
  },
  // 切换当次且无历史/同类样本时的临时排序提示（不写进 machine.json，首次有效样本或 24h 后失效）
  legacyWeightHints: freeze({ 'gj-pc': 3.75, 'xsy-pc': 3.5, 'anzhi-pc': 0.25, local: 2.5, 'youfan-pc': 2.5 }),
});

export function deepMerge(base, patch) {
  if (patch === undefined) return structuredClone(base);
  if (Array.isArray(base) || Array.isArray(patch) || typeof base !== 'object' || base === null || typeof patch !== 'object') {
    return structuredClone(patch);
  }
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = key in base ? deepMerge(base[key], value) : structuredClone(value);
  }
  return out;
}

/** 交叉校验：硬边界、范围、时序先后与协议版本（§5.1、§2.2）。 */
export function validateSchedulerPolicy(policy) {
  if (!policy || typeof policy !== 'object') throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'Scheduler policy must be an object');
  if (policy.policyVersion !== SCHEDULER_POLICY_VERSION) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.VERSION_MISMATCH, `policyVersion ${policy.policyVersion} != ${SCHEDULER_POLICY_VERSION}`);
  }
  if (policy.protocolVersion !== SCHEDULER_PROTOCOL_VERSION) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.VERSION_MISMATCH, `protocolVersion ${policy.protocolVersion} != ${SCHEDULER_PROTOCOL_VERSION}`);
  }
  const c = policy.cpu ?? {};
  const ordered = ['hardCapPercent', 'targetPercent', 'warnPercent', 'emergencyPercent'].map((k) => c[k]);
  if (ordered.some((v) => !Number.isFinite(v)) || !(0 < c.hardCapPercent && c.hardCapPercent <= c.targetPercent && c.targetPercent < c.warnPercent && c.warnPercent < c.emergencyPercent && c.emergencyPercent <= 100)) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'CPU thresholds must satisfy 0 < hardCap <= target < warn < emergency <= 100');
  }
  const conc = policy.concurrency ?? {};
  if (!(Number.isInteger(conc.initialTarget) && conc.initialTarget >= 1 && Number.isInteger(conc.maxCap) && conc.maxCap >= conc.initialTarget && conc.maxCap <= 8)) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'Concurrency targets must satisfy 1 <= initialTarget <= maxCap <= 8');
  }
  if (!(Number.isInteger(conc.maxToolFilesPerBatch) && conc.maxToolFilesPerBatch >= 1 && conc.maxToolFilesPerBatch <= 4
    && Number.isInteger(conc.initialToolFilesPerBatch) && conc.initialToolFilesPerBatch >= 1 && conc.initialToolFilesPerBatch <= conc.maxToolFilesPerBatch)) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'Tool files per batch must be integers in 1..4 with initial <= max');
  }
  if (conc.vitestMaxWorkers > 2 || conc.playwrightWorkers !== 1) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'Vitest maxWorkers must be <= 2 and Playwright workers must be 1');
  }
  const m = policy.memory ?? {};
  if (!(m.minReserveMb >= 1024 && m.reserveRatio > 0 && m.reserveRatio <= 0.5 && m.peakSafetyFactor >= 1)) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'Invalid memory reserve policy');
  }
  const l = policy.lease ?? {};
  if (!(l.reservationTtlMs > 0 && l.grantTtlMs > l.renewMs && l.grantTtlMs > l.dispatchStaleMs && l.heartbeatPushMs >= 1000 && l.prefetchDefault >= 1 && l.prefetchMax >= l.prefetchDefault && l.prefetchMax <= 2)) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'Invalid lease TTL / renewal / prefetch bounds');
  }
  const t = policy.timeouts ?? {};
  if (!(t.scaleMin >= 1 && t.scaleMax <= 4 && t.scaleMin <= t.scaleMax && t.maxStep <= 0.5 && t.unknownScale >= t.scaleMin && t.unknownScale <= t.scaleMax)) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'Invalid timeout scale bounds (must stay within 1..4, step <= 0.5)');
  }
  return policy;
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function policyHashOf(policy) {
  const copy = { ...policy };
  delete copy.legacyWeightHints; // 临时排序提示不参与策略指纹
  return sha256Hex(canonicalJson(copy));
}

export function hardwareKeyOf(info = {}) {
  const payload = {
    cpuModel: String(info.cpuModel ?? 'unknown'),
    logicalCpus: Number(info.logicalCpus ?? 0),
    totalMemMb: Math.round(Number(info.totalMemMb ?? 0)),
    platform: String(info.platform ?? process.platform),
    osRelease: String(info.osRelease ?? 'unknown'),
    nodeMajor: String(info.nodeMajor ?? String(process.versions.node).split('.')[0]),
    executorVersion: String(info.executorVersion ?? SCHEDULER_POLICY_VERSION),
  };
  return sha256Hex(canonicalJson(payload));
}

export function memoryReserveMb(totalMemMb, policy = DEFAULT_SCHEDULER_POLICY) {
  const total = Number(totalMemMb);
  if (!Number.isFinite(total) || total <= 0) return policy.memory.minReserveMb;
  return Math.max(policy.memory.minReserveMb, Math.ceil(total * policy.memory.reserveRatio));
}

export function machineRuntimeBase(env = process.env) {
  const localApp = env.LOCALAPPDATA || env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return resolve(env.XIAOWANG_AGENT_RUNTIME || join(localApp, 'xiaowang-agent'));
}

export function schedulerDir(env = process.env) {
  return join(machineRuntimeBase(env), SCHEDULER_DIR_NAME);
}

const ADMIN_OVERRIDE_LIMITS = [
  ['cpu', 'hardCapPercent'],
  ['cpu', 'targetPercent'],
  ['cpu', 'warnPercent'],
  ['cpu', 'emergencyPercent'],
  ['concurrency', 'maxCap'],
  ['concurrency', 'maxToolFilesPerBatch'],
];

/** 读取受保护管理员策略：只能降低资源上限或停用机器，不能放宽默认上限。 */
export function readAdminPolicy({ dir = schedulerDir(), now = Date.now() } = {}) {
  const file = join(dir, 'admin-policy.json');
  if (!existsSync(file)) return { version: 0, policy: null, disabledMachines: [], machineCaps: {}, reason: null };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `Unreadable admin-policy.json: ${error.message}`);
  }
  if (raw?.schemaVersion !== 1 || !Number.isInteger(raw.version) || raw.version < 1 || typeof raw.reason !== 'string' || !raw.reason.trim()) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'admin-policy.json requires schemaVersion=1, integer version>=1 and non-empty reason');
  }
  const base = DEFAULT_SCHEDULER_POLICY;
  const patch = raw.policy ?? {};
  const allowedSections = new Set(['cpu', 'concurrency', 'memory']);
  for (const section of Object.keys(patch)) {
    if (!allowedSections.has(section) || !patch[section] || typeof patch[section] !== 'object') {
      throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `admin-policy.json cannot override section "${section}"`);
    }
    for (const [key, value] of Object.entries(patch[section])) {
      if (!(key in base[section]) || !Number.isFinite(value) || value > base[section][key] || value <= 0) {
        throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `admin-policy.json may only lower numeric ceiling ${section}.${key} (max ${base[section][key]}, got ${value})`);
      }
    }
  }
  const effectiveAtMs = raw.effectiveAt ? Date.parse(raw.effectiveAt) : NaN;
  if (Number.isFinite(effectiveAtMs) && effectiveAtMs > now + 60_000) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'admin-policy.json effectiveAt is in the future');
  }
  const disabledMachines = Array.isArray(raw.machines?.disabledIds) ? raw.machines.disabledIds.map(String) : [];
  const machineCaps = raw.machines?.caps && typeof raw.machines.caps === 'object' ? raw.machines.caps : {};
  for (const [id, cap] of Object.entries(machineCaps)) {
    if (!Number.isInteger(cap?.maxWorkers) || cap.maxWorkers < 1 || cap.maxWorkers > base.concurrency.maxCap) {
      throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `admin-policy.json invalid maxWorkers cap for machine ${id}`);
    }
  }
  return { version: raw.version, policy: patch, disabledMachines, machineCaps, reason: raw.reason, effectiveAt: raw.effectiveAt ?? null };
}

/** 加载策略（冻结对象 + policyHash）。进程内按管理员文件 mtime 缓存，收紧立即生效。 */
let cachedPolicy = null;
export function loadSchedulerPolicy({ dir = schedulerDir(), now = Date.now(), fresh = false } = {}) {
  const admin = readAdminPolicy({ dir, now });
  const merged = deepMerge(DEFAULT_SCHEDULER_POLICY, admin.policy ?? {});
  // 即便管理员调低 targetPercent，也必须维持硬上限排序约束（admin 校验已限制 <= 默认，这里再兜底夹紧顺序）
  if (merged.cpu.targetPercent < merged.cpu.hardCapPercent) merged.cpu.targetPercent = merged.cpu.hardCapPercent;
  if (merged.cpu.warnPercent <= merged.cpu.targetPercent) merged.cpu.warnPercent = Math.min(100, merged.cpu.targetPercent + 1);
  if (merged.cpu.emergencyPercent <= merged.cpu.warnPercent) merged.cpu.emergencyPercent = Math.min(100, merged.cpu.warnPercent + 1);
  validateSchedulerPolicy(merged);
  if (fresh || !cachedPolicy || cachedPolicy.adminVersion !== admin.version || cachedPolicy.dir !== dir) {
    const result = freeze({
      ...merged,
      policyHash: policyHashOf(merged),
      adminVersion: admin.version,
      adminReason: admin.reason ?? null,
      disabledMachines: admin.disabledMachines,
      machineCaps: admin.machineCaps,
      dir,
    });
    if (!fresh) cachedPolicy = result;
    return result;
  }
  return cachedPolicy;
}

/** 旧权重只作切换当次、无历史且无同类样本时的临时排序提示；首次有效样本或 24 小时后失效。 */
export function legacyWeightHint(machineId, { hasSamples = false, switchoverAt = null, now = Date.now(), policy = DEFAULT_SCHEDULER_POLICY } = {}) {
  if (hasSamples) return null;
  const hints = policy.legacyWeightHints ?? {};
  const key = machineId === 'local' ? 'local' : machineId;
  if (!(key in hints)) return null;
  if (switchoverAt !== null && Number.isFinite(switchoverAt) && now - switchoverAt > policy.dispatch.legacyWeightHintTtlMs) return null;
  return hints[key];
}

/** 允许进入请求的 verify 参数表（jobs / distribute / command 共用）。 */
export const VERIFY_PARAMETER_SPECS = freeze({
  '--scope': { takesValue: true, multiple: true, key: 'scope' },
  '--only': { takesValue: true, multiple: true, key: 'only' },
  '--level': { takesValue: true, key: 'level' },
  '--coverage': { takesValue: true, key: 'coverage' },
  '--allow-full': { takesValue: false, key: 'allowFull' },
  '--keep-going': { takesValue: false, key: 'keepGoing' },
  '--force': { takesValue: false, key: 'force' },
  '--include-quarantined': { takesValue: false, key: 'includeQuarantined' },
  '--local-only': { takesValue: false, key: 'localOnly' },
  '--remote-only': { takesValue: false, key: 'remoteOnly' },
  '--ratio': { takesValue: true, key: 'ratio' },
  '--machines': { takesValue: true, key: 'machines' },
  '--remote-idle': { takesValue: true, key: 'remoteIdle' },
  '--base': { takesValue: true, key: 'base' },
  '--head': { takesValue: true, key: 'head' },
  '--regression-task': { takesValue: true, multiple: true, key: 'regressionTask' },
  '--retry-failed': { takesValue: 'optional', key: 'retryFailed' },
  '--reuse': { takesValue: false, key: 'reuse' },
});

/**
 * 三种入口（verify / verify:job start / command）共用同一套参数归一与授权检查（A-01）：
 * - 非法 --only / --coverage / 无 --allow-full 的 T4 或 --scope all 直接抛错；
 * - 普通请求禁止覆盖 CPU 组、运行根、租约、倍率、超时等调度环境；
 * - --machines 解析成机器 id 列表，机器限制先过滤再在允许集合内择优。
 */
/** --only 只做逗号拆分与去重的语法归一；具体域是否存在由 createPlan 按候选 root 的 registry.mjs 校验（候选可新增域）。 */
export function normalizeOnlySyntax(only = []) {
  const out = [];
  for (const item of Array.isArray(only) ? only : [only]) {
    for (const part of String(item ?? '').split(',')) {
      const value = part.trim();
      if (!value) continue;
      if (value === 'all') throw new Error('--only does not accept "all" (it does not narrow the scope; use --coverage domain or --scope all with --allow-full)');
      if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(value)) throw new Error(`Unknown --only domain syntax: ${value}`);
      if (!out.includes(value)) out.push(value);
    }
  }
  return out;
}

export function normalizeVerifyRequest({ argv = [], env = process.env, dryRun = false, allowExtraFlags = [] } = {}) {
  const args = [];
  const parsed = {};
  const input = [...argv];
  if (input[0] === '--') input.shift();
  const extra = new Set(allowExtraFlags);
  for (let i = 0; i < input.length; i++) {
    const token = input[i];
    if (typeof token !== 'string' || !token.startsWith('--')) {
      throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `verify only accepts whitelisted --options, got: ${String(token)}`);
    }
    const eq = token.indexOf('=');
    const flag = eq > 0 ? token.slice(0, eq) : token;
    const inlineValue = eq > 0 ? token.slice(eq + 1) : undefined;
    const spec = VERIFY_PARAMETER_SPECS[flag];
    if (!spec) {
      if (extra.has(flag)) { args.push(token); continue; }
      throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `Unknown verify option: ${flag}`);
    }
    const key = spec.key;
    if (!spec.takesValue) {
      if (inlineValue !== undefined) throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `${flag} does not take a value`);
      parsed[key] = true;
      args.push(flag);
      continue;
    }
    let value = inlineValue;
    if (value === undefined) {
      const next = input[i + 1];
      if (next === undefined || (next.startsWith('--') && spec.takesValue !== 'optional')) {
        throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `${flag} needs a value`);
      }
      if (spec.takesValue === 'optional' && (next === undefined || next.startsWith('--'))) value = 'latest';
      else { value = next; i++; }
    }
    if (typeof value !== 'string' || /[\r\n\0]/.test(value) || !value.length) {
      throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `${flag} value must be non-empty single-line text`);
    }
    if (spec.multiple) {
      if (!parsed[key]) parsed[key] = [];
      parsed[key].push(value);
    } else {
      if (parsed[key] !== undefined) throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `Duplicate option ${flag}`);
      parsed[key] = value;
    }
    args.push(flag, value);
  }

  const scopes = parsed.scope ?? [];
  const only = normalizeOnlySyntax(parsed.only ?? []);
  const coverage = parsed.coverage;
  if (coverage !== undefined && coverage !== 'focused' && coverage !== 'domain') {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, '--coverage must be focused or domain');
  }
  const levelNum = parsed.level === undefined ? 0 : Number(String(parsed.level).replace(/^T/i, ''));
  const full = levelNum === 4 || scopes.includes('all');
  const allowFull = !!parsed.allowFull;
  if (full && !dryRun && !allowFull) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, 'Full verification requires user authorization and --allow-full');
  }
  const policy = loadSchedulerPolicy({ fresh: true });
  // 禁止普通请求通过环境变量重设 CPU 组、租约、倍率或调度运行根（E2E_WORKERS 仅允许更低上限由 worker-policy 校验）
  const forbiddenEnv = [];
  for (const name of ['XIAOWANG_CPU_GROUP', 'XW_SCHEDULER_POLICY_HASH', 'XW_SCHEDULER_FORGED', 'XIAOWANG_CPU_GROUP_OVERRIDE']) {
    if (env[name] !== undefined && env[name] !== '') forbiddenEnv.push(name);
  }
  if (env.E2E_TIMEOUT_SCALE !== undefined && env.E2E_TIMEOUT_SCALE !== '') {
    const scale = Number(env.E2E_TIMEOUT_SCALE);
    if (!Number.isFinite(scale) || scale < policy.timeouts.scaleMin || scale > policy.timeouts.scaleMax) {
      throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `E2E_TIMEOUT_SCALE ${env.E2E_TIMEOUT_SCALE} outside ${policy.timeouts.scaleMin}..${policy.timeouts.scaleMax}`);
    }
  }
  if (forbiddenEnv.length) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, `Attempt to override scheduler-controlled settings: ${forbiddenEnv.join(', ')}`);
  }

  const localOnly = !!parsed.localOnly;
  const remoteOnly = !!parsed.remoteOnly;
  if (localOnly && remoteOnly) throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, '--local-only and --remote-only exclude each other');
  let machines = null;
  if (parsed.machines !== undefined) {
    if (localOnly) throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, '--machines only applies when test servers are used');
    machines = String(parsed.machines).split(',').map((item) => item.trim()).filter(Boolean);
    if (!machines.length) throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, '--machines needs at least one machine id');
  }
  let ratio = null;
  let mode = localOnly ? 'local' : remoteOnly ? 'remote' : 'split';
  if (parsed.ratio !== undefined) {
    if (localOnly || remoteOnly) throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, '--ratio only applies in parallel (split) mode');
    ratio = Number(parsed.ratio);
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 100) throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, '--ratio must be a percentage between 0 and 100');
    if (ratio === 0) mode = 'local';
    else if (ratio === 100) mode = 'remote';
  }
  const force = !!parsed.force;
  const includeQuarantined = !!parsed.includeQuarantined;
  const retryFailed = parsed.retryFailed;
  const reuse = !!parsed.reuse;
  const allowReuse = !force && !includeQuarantined && retryFailed === undefined;
  if (reuse && !allowReuse) {
    throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, '--reuse cannot be combined with --force / --include-quarantined / --retry-failed');
  }
  if (retryFailed !== undefined && force) throw new SchedulerPolicyError(SCHEDULER_ERRORS.POLICY_DENIED, '--retry-failed and --force exclude each other');

  return freeze({
    args: freeze(args),
    scopes: freeze([...scopes]),
    only: freeze(only),
    level: parsed.level ?? null,
    coverage: coverage ?? 'focused',
    allowFull,
    full,
    dryRun: !!dryRun,
    force,
    keepGoing: !!parsed.keepGoing,
    includeQuarantined,
    reuse,
    allowReuse,
    retryFailed: retryFailed ?? null,
    mode,
    ratio,
    machines: machines ? freeze(machines) : null,
    remoteIdle: parsed.remoteIdle !== undefined ? Number(parsed.remoteIdle) : 6,
    base: parsed.base ?? null,
    head: parsed.head ?? null,
    regressionTask: freeze([...(parsed.regressionTask ?? [])]),
    policyVersion: policy.policyVersion,
    policyHash: policy.policyHash,
    protocolVersion: policy.protocolVersion,
    configSchemaVersion: MACHINE_SCHEMA_VERSION,
  });
}
