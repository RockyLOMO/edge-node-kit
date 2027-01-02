/**
 * TestHub 测试数据与临时文件保留清理（Hub 与 TestAgent 共用同一份规则与同一份清理引擎）：
 *
 * 1. 工作目录（默认 D:\.runtime\testhub\work，可在 TestHub「设置」里修改并下发 TestAgent）：
 *    放「丢了会影响排查/复用」的数据：测试证据 evidence/<runId>、检出 checkouts/<repo>/<目录>；
 *    这些目录按保留天数 retentionDays（默认 3 天）保留。
 * 2. 临时文件（丢了不影响、随时可能被清理）：
 *    统一放系统临时目录下的 testhub 子目录 testhubTempRoot() = <系统tmp>/testhub（幂等不嵌套），
 *    TestAgent 子进程的 TMP/TEMP/TMPDIR/E2E_SCRATCH_ROOT 全部指向它，不散落在系统 tmp 根目录、不写工作目录 evidence。
 *    清理时：工作目录与 <系统tmp>/testhub（以及系统 tmp 根下历史遗留的 dreamtown-e2e-* 孤儿）两边都扫。
 *
 * 触发模型（Hub 触发 → TestAgent 清理，清理逻辑共用）：
 * - 设置持久化在 Hub `<cfg.dir>/data-retention.json`；TestHub 心跳 ACK 下发 `dataRetention`（days/workDir/epoch/sweepEveryMs）；
 * - retentionDays、workDir 变化或 runNow=true 都会递增 epoch，在线 TestAgent 下一次心跳立即应用工作目录并执行清理；
 *   平时每 24 小时（一天）周期自检一次，按最新策略滚动清理两边目录。Hub 自身证据/bundle 缓存与 Hub 机器临时目录也按同一核心清理。
 *
 * 安全边界：
 * - 只处理已知根下的普通子目录（工作目录的 evidence、checkouts/<repo>、tmp；<tmp>/testhub 的子目录；系统 tmp 根下严格 dreamtown-e2e-* 前缀），
 *   绝不删除根目录本身，拒绝盘符/文件系统根、过浅路径和 .git 路径，跨平台盘符不混用（POSIX 不解析 Windows D:\ 路径）；
 * - 软链接/junction 目录一律不进入清理候选（删除时也逐层 lstat 只 unlink 链接本身，绝不穿透到种子 node_modules）；
 * - 在跑任务、热备服务占用路径及父子包含路径全部跳过；holder.json 记录 pid 仍存活的临时目录绝不删除；
 * - 目录本身与直接子项的最新 mtime 在保护窗口内的一律保留。
 */

import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { removeTreeWithinRoot, unlinkWithRetry } from './checkout.mjs';

/** TestAgent 数据清理 Worker 默认超时：5 分钟（超时强杀 Worker，绝不永久挂起主进程状态机） */
export const SWEEP_WORKER_TIMEOUT_MS = 5 * 60_000;

export const DEFAULT_RETENTION_DAYS = 3;
export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 90;
export const RETENTION_SWEEP_INTERVAL_MS = 24 * 60 * 60_000;
export const DEFAULT_TEMP_MIN_AGE_MS = 2 * 3600_000; // 临时文件短保护期（默认 2 小时），holder 已死/无 holder 即可清
export const RETENTION_FILE = 'data-retention.json';
export const DEFAULT_WORK_DIR_WIN = 'D:\\.runtime\\testhub\\work';
const DAY_MS = 24 * 3600_000;
const UNIT_ID_RE = /^[0-9a-f]{64}$/;

export function isWindowsAbsPath(value) {
  return typeof value === 'string' && /^[A-Za-z]:[\\/]/.test(value);
}

export function isPlatformAbsPath(value) {
  if (typeof value !== 'string' || !value) return false;
  return process.platform === 'win32' ? isWindowsAbsPath(value) : value.startsWith('/');
}

/**
 * 系统临时目录下的 testhub 子目录（幂等：子进程 TEMP 已指向它时再次调用不会叠成 testhub/testhub）。
 */
export function testhubTempRoot(env = process.env) {
  const base = env.TMPDIR || env.TEMP || env.TMP || tmpdir();
  const rb = resolve(base);
  return basename(rb).toLowerCase() === 'testhub' ? rb : resolve(rb, 'testhub');
}

export function validateRetentionDays(value) {
  if (!Number.isInteger(value) || value < MIN_RETENTION_DAYS || value > MAX_RETENTION_DAYS) {
    throw new Error(`retentionDays must be an integer in ${MIN_RETENTION_DAYS}..${MAX_RETENTION_DAYS}`);
  }
  return value;
}

/** 校验工作目录：本平台绝对路径、非文件系统根、深度 >= 2、不含 .git、不在 Windows 系统目录下 */
/** 本机生效工作目录优先级：本机覆盖（machineOverride） > 全局默认设置（globalWorkDir） > fallbackDefault（纯函数，不触碰文件系统） */
export function resolveEffectiveWorkDir(machineOverride, globalWorkDir, fallbackDefault = null) {
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return pick(machineOverride) || pick(globalWorkDir) || pick(fallbackDefault);
}

export function validateWorkDirInput(value) {
  if (typeof value !== 'string') throw new Error('workDir must be a string');
  const v = value.trim();
  if (!v || v !== value || v.length < 3 || v.length > 240 || /[\x00-\x1f\x7f]/.test(v)) throw new Error('invalid workDir string');
  if (!isPlatformAbsPath(v)) throw new Error(`workDir must be an absolute path on this platform: ${v}`);
  const r = resolve(v);
  const rootFs = parse(r).root;
  if (r === rootFs) throw new Error(`workDir cannot be drive/filesystem root: ${v}`);
  const segs = relative(rootFs, r).split(sep).filter(Boolean);
  if (segs.length < 2) throw new Error(`workDir too shallow: ${v}`);
  if (segs.some((s) => s.toLowerCase() === '.git')) throw new Error(`workDir cannot contain .git: ${v}`);
  if (process.platform === 'win32') {
    const low = r.toLowerCase();
    for (const sys of ['c:\\windows', 'c:\\program files', 'c:\\program files (x86)', 'c:\\programdata']) {
      if (low === sys || low.startsWith(sys + '\\')) throw new Error(`workDir cannot be inside system directory: ${v}`);
    }
  }
  return r;
}

function writeJsonAtomicLocal(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}.json`);
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

function readStoredState(file) {
  try {
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch { return null; }
}

function normalizeOptionalWorkDir(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  return validateWorkDirInput(value);
}

export function createRetentionStore({ dir, nowImpl = () => Date.now() } = {}) {
  if (typeof dir !== 'string' || !dir) throw new Error('retention store requires dir');
  const file = join(resolve(dir), RETENTION_FILE);
  const saved = readStoredState(file) || {};
  let savedWorkDir = null;
  try { savedWorkDir = normalizeOptionalWorkDir(saved.workDir) ?? null; } catch { savedWorkDir = null; }
  let state = {
    retentionDays: Number.isInteger(saved.retentionDays) && saved.retentionDays >= MIN_RETENTION_DAYS && saved.retentionDays <= MAX_RETENTION_DAYS
      ? saved.retentionDays : DEFAULT_RETENTION_DAYS,
    workDir: savedWorkDir,
    epoch: Number.isInteger(saved.epoch) && saved.epoch >= 1 ? saved.epoch : 1,
    updatedAt: typeof saved.updatedAt === 'string' ? saved.updatedAt.slice(0, 40) : null,
  };

  function get() {
    return { retentionDays: state.retentionDays, workDir: state.workDir, defaultWorkDir: process.platform === 'win32' ? DEFAULT_WORK_DIR_WIN : null, epoch: state.epoch, updatedAt: state.updatedAt };
  }

  function directive() {
    return {
      days: state.retentionDays,
      workDir: state.workDir,
      defaultWorkDir: process.platform === 'win32' ? DEFAULT_WORK_DIR_WIN : null,
      epoch: state.epoch,
      sweepEveryMs: RETENTION_SWEEP_INTERVAL_MS,
    };
  }

  function update(patch = {}, atMs = nowImpl()) {
    const hasDays = Object.hasOwn(patch, 'retentionDays') && patch.retentionDays !== undefined;
    const hasWork = Object.hasOwn(patch, 'workDir') && patch.workDir !== undefined;
    const hasRunNow = Object.hasOwn(patch, 'runNow') && patch.runNow !== undefined;
    if (!hasDays && !hasWork && !hasRunNow) throw new Error('expected retentionDays, workDir and/or runNow');
    if (hasDays) validateRetentionDays(patch.retentionDays);
    const nextWorkDir = hasWork ? normalizeOptionalWorkDir(patch.workDir) : state.workDir;
    if (hasRunNow && typeof patch.runNow !== 'boolean') throw new Error('runNow must be boolean');
    const nextDays = hasDays ? patch.retentionDays : state.retentionDays;
    const shouldBump = nextDays !== state.retentionDays || nextWorkDir !== state.workDir || (hasRunNow && patch.runNow === true);
    if (shouldBump) {
      state = { retentionDays: nextDays, workDir: nextWorkDir, epoch: state.epoch + 1, updatedAt: new Date(atMs).toISOString() };
      writeJsonAtomicLocal(file, state);
    }
    return get();
  }

  return { get, directive, update, file };
}

/** TestAgent 心跳驱动判定：新 epoch（含首次）或超过周期间隔即触发一次清理；纯函数便于测试 */
export function shouldRunAgentSweep(directive, st, nowMs = Date.now()) {
  if (!directive || typeof directive !== 'object' || st?.inFlight) return false;
  if (!Number.isInteger(directive.days) || directive.days < MIN_RETENTION_DAYS || directive.days > MAX_RETENTION_DAYS) return false;
  if (!Number.isInteger(directive.epoch) || directive.epoch < 0) return false;
  if (st.lastEpoch !== directive.epoch) return true;
  if (!st.lastRunAt) return true;
  const interval = Number.isFinite(directive.sweepEveryMs) && directive.sweepEveryMs >= 60_000
    ? directive.sweepEveryMs : RETENTION_SWEEP_INTERVAL_MS;
  return nowMs - st.lastRunAt >= interval;
}

function makeProtector(activePaths) {
  const norm = (p) => {
    if (!isPlatformAbsPath(p) && !pathLooksAbsOnHost(p)) return null;
    const r = resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const list = (Array.isArray(activePaths) ? activePaths : [])
    .filter((p) => typeof p === 'string' && p.trim().length > 0)
    .map((p) => { try { return norm(p); } catch { return null; } })
    .filter(Boolean);
  return (target) => {
    const t = norm(target);
    if (!t) return true;
    for (const a of list) {
      const relTA = relative(a, t);
      if (relTA === '' || (!relTA.startsWith('..') && !isAbsolute(relTA))) return true;
      const relAT = relative(t, a);
      if (relAT === '' || (!relAT.startsWith('..') && !isAbsolute(relAT))) return true;
    }
    return false;
  };
}

function pathLooksAbsOnHost(p) {
  return process.platform === 'win32' ? isWindowsAbsPath(p) : p.startsWith('/');
}

/** 校验待扫根：存在、普通非链接目录、非文件系统根、深度达标、无 .git、是本平台的绝对路径；不存在/跨平台路径返回 null（视为正常跳过） */
function resolveSafeSweepRoot(rawRoot, { minSegments = 2, requireBasename = null } = {}) {
  if (typeof rawRoot !== 'string' || !rawRoot.trim()) return null;
  if (!pathLooksAbsOnHost(rawRoot.trim())) return null;
  const root = resolve(rawRoot.trim());
  const rootFs = parse(root).root;
  if (root === rootFs) return null;
  const segs = relative(rootFs, root).split(sep).filter(Boolean);
  if (segs.length < minSegments) return null;
  if (segs.some((s) => s.toLowerCase() === '.git')) return null;
  if (requireBasename && basename(root).toLowerCase() !== requireBasename.toLowerCase()) return null;
  try {
    const st = lstatSync(root);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
  } catch { return null; }
  return root;
}

function listChildDirs(dirPath) {
  let names;
  try { names = readdirSync(dirPath); } catch { return []; }
  const out = [];
  for (const name of names) {
    const full = join(dirPath, name);
    try {
      const st = lstatSync(full);
      if (st.isDirectory() && !st.isSymbolicLink()) out.push({ full, name, mtimeMs: st.mtimeMs });
    } catch { /* 并发删除忽略 */ }
  }
  return out;
}

function recentActivityMs(dirPath, baseMs) {
  let latest = baseMs;
  try {
    const entries = readdirSync(dirPath).slice(0, 500);
    for (const name of entries) {
      try {
        const st = lstatSync(join(dirPath, name));
        if (!st.isSymbolicLink() && st.mtimeMs > latest) latest = st.mtimeMs;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return latest;
}

function holderPidAlive(dirPath) {
  try {
    const raw = JSON.parse(readFileSync(join(dirPath, 'holder.json'), 'utf8'));
    const pid = Number(raw?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
  } catch { return false; }
}

/** 唯一的安全目录清理执行循环（工作目录、临时目录、Hub 目录共用这一份删除与保护判定逻辑） */
function runCleanupCandidates(root, candidates, { now, minAgeMs, isProtected, removeTree }) {
  let removed = 0, skippedProtected = 0, errors = 0;
  const removedSample = [];
  for (const c of candidates) {
    try {
      if (isProtected(c.full)) { skippedProtected += 1; continue; }
      if (c.skipIfHolderAlive !== false && holderPidAlive(c.full)) { skippedProtected += 1; continue; }
      if (recentActivityMs(c.full, c.mtimeMs) > now - minAgeMs) continue;
      if (!isSubdirStrict(root, c.full)) { errors += 1; continue; }
      if (removeTree(root, c.full) !== false) {
        removed += 1;
        if (removedSample.length < 20) removedSample.push(c.name);
      }
    } catch { errors += 1; }
  }
  return { removed, skippedProtected, errors, removedSample };
}

function isSubdirStrict(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * 共用临时文件清理规则：扫 <系统tmp>/testhub 下的子目录（临时文件随时可清：无活跃引用、holder 已死、过短保护期即删）。
 * 绝不扫 <系统tmp>/testhub 以外的内容，根目录名必须是 testhub。
 */
function sweepTempRoot(tempRoot, { tempMinAgeMs, isProtected, now, removeTree }) {
  const root = resolveSafeSweepRoot(tempRoot, { minSegments: 2, requireBasename: 'testhub' });
  if (!root) return { removed: 0, skippedProtected: 0, errors: 0, removedSample: [] };
  return runCleanupCandidates(root, listChildDirs(root), { now, minAgeMs: tempMinAgeMs, isProtected, removeTree });
}

/**
 * 清理系统 tmp 根本身时：严格只匹配历史遗留 dreamtown-e2e-* 前缀目录（holder 已死、超短保护期、无活跃引用），绝不碰其它任何目录。
 */
function sweepLegacyScratchInTmp(tmpRoot, { tempMinAgeMs, isProtected, now, removeTree }) {
  const root = resolveSafeSweepRoot(tmpRoot, { minSegments: 0 });
  if (!root || basename(root).toLowerCase() === 'testhub') return { removed: 0, skippedProtected: 0, errors: 0, removedSample: [] };
  const dirs = listChildDirs(root).filter((d) => d.name.startsWith('dreamtown-e2e-'));
  return runCleanupCandidates(root, dirs, { now, minAgeMs: tempMinAgeMs, isProtected, removeTree });
}

/**
 * 统一清扫入口（TestAgent 使用）：
 * - workDirs：当前工作目录与默认/旧工作目录（两边都清）。evidence、checkouts 按 retentionDays 天保留；workDir 下 tmp 子目录按临时规则；
 * - tempRoots：<系统tmp>/testhub 目录（临时规则）；
 * - legacyTmpRoots：系统 tmp 根（只清 dreamtown-e2e-* 历史孤儿）。
 * 全部走同一个 runCleanupCandidates 删除循环。
 */
export function sweepTestDataRoots({
  workDirs = [], tempRoots = [], legacyTmpRoots = [],
  retentionDays = DEFAULT_RETENTION_DAYS, tempMinAgeMs = DEFAULT_TEMP_MIN_AGE_MS,
  activePaths = [], now = Date.now(), removeTree = removeTreeWithinRoot,
} = {}) {
  validateRetentionDays(retentionDays);
  if (!Number.isFinite(tempMinAgeMs) || tempMinAgeMs < 0) throw new Error('tempMinAgeMs must be >= 0');
  const isProtected = makeProtector(activePaths);
  const merged = { removedCount: 0, skippedProtected: 0, errors: 0, workRemovedCount: 0, tempRemovedCount: 0, removedSample: [], at: new Date(now).toISOString(), retentionDays };
  const absorb = (part, bucket) => {
    merged.removedCount += part.removed;
    merged.skippedProtected += part.skippedProtected;
    merged.errors += part.errors;
    if (bucket === 'work') merged.workRemovedCount += part.removed; else merged.tempRemovedCount += part.removed;
    for (const n of part.removedSample) if (merged.removedSample.length < 20) merged.removedSample.push(n);
  };

  for (const wd of workDirs) {
    const root = resolveSafeSweepRoot(wd, { minSegments: 2 });
    if (!root) continue;
    const evidenceDirs = listChildDirs(join(root, 'evidence'));
    const checkoutDirs = [];
    for (const repoDir of listChildDirs(join(root, 'checkouts'))) checkoutDirs.push(...listChildDirs(repoDir.full));
    absorb(runCleanupCandidates(root, [...evidenceDirs, ...checkoutDirs], {
      now, minAgeMs: retentionDays * DAY_MS, isProtected, removeTree,
    }), 'work');
    // 工作目录内 tmp/ 子目录属于临时文件（可随时清理）
    absorb(runCleanupCandidates(root, listChildDirs(join(root, 'tmp')), {
      now, minAgeMs: tempMinAgeMs, isProtected, removeTree,
    }), 'temp');
    // 工作目录下的 git bundle 缓存也按保留天数清理（漏点 4 同源规则）
    const bRes = removeExpiredBundleFiles(join(root, 'bundles'), now - retentionDays * DAY_MS);
    merged.errors += bRes.errors;
  }

  for (const tr of tempRoots) absorb(sweepTempRoot(tr, { tempMinAgeMs, isProtected, now, removeTree }), 'temp');
  for (const lr of legacyTmpRoots) absorb(sweepLegacyScratchInTmp(lr, { tempMinAgeMs, isProtected, now, removeTree }), 'temp');
  return merged;
}

/**
 * sweepTestDataRoots 的非阻塞异步包装：把同一个同步清理函数放进独立 Worker 线程执行，主事件循环零阻塞。
 * - Worker 与超时定时器均 unref()，绝不拖住 TestAgent 进程退出；停机/外部 signal abort 立即 terminate Worker；
 * - 支持 workerFactory 注入（供超时/中止单元测试替换假 Worker，不改变生产路径）。
 */
export function sweepTestDataRootsAsync(options = {}, { timeoutMs = SWEEP_WORKER_TIMEOUT_MS, signal = null, workerFactory = null } = {}) {
  const makeAbortError = () => Object.assign(new Error('sweep aborted'), { code: 'ABORTED', aborted: true });
  if (signal?.aborted) return Promise.reject(makeAbortError());
  const workerData = {
    workDirs: Array.isArray(options?.workDirs) ? options.workDirs : [],
    tempRoots: Array.isArray(options?.tempRoots) ? options.tempRoots : [],
    legacyTmpRoots: Array.isArray(options?.legacyTmpRoots) ? options.legacyTmpRoots : [],
    activePaths: Array.isArray(options?.activePaths) ? options.activePaths : [],
  };
  if (options?.retentionDays !== undefined) workerData.retentionDays = options.retentionDays;
  if (options?.tempMinAgeMs !== undefined) workerData.tempMinAgeMs = options.tempMinAgeMs;

  return new Promise((resolvePromise, rejectPromise) => {
    let worker;
    try {
      worker = typeof workerFactory === 'function'
        ? workerFactory(workerData)
        : new Worker(new URL('./retention-worker.mjs', import.meta.url), { workerData });
    } catch (error) {
      rejectPromise(error);
      return;
    }
    worker.unref?.();
    let settled = false;
    const timer = setTimeout(() => {
      finish(new Error('data retention sweep timed out'));
    }, Math.max(1, Number(timeoutMs) || SWEEP_WORKER_TIMEOUT_MS));
    timer.unref?.();

    function cleanupWorker() {
      try { worker.removeAllListeners?.(); } catch { /* ignore */ }
      try { Promise.resolve(worker.terminate?.()).catch(() => {}); } catch { /* ignore */ }
    }
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      cleanupWorker();
      if (error) rejectPromise(error);
      else resolvePromise(value);
    }
    function onAbort() {
      finish(makeAbortError());
    }

    signal?.addEventListener?.('abort', onAbort, { once: true });
    worker.once('message', (msg) => {
      if (msg && msg.ok === true) finish(null, msg.result);
      else finish(new Error(String(msg?.error || 'sweep worker failed')));
    });
    worker.once('error', (error) => {
      finish(error instanceof Error ? error : new Error(String(error)));
    });
    worker.once('exit', (code) => {
      finish(new Error(`sweep worker exited before result (code=${code})`));
    });
  });
}

/** 默认传给 TestAgent 临时清理的根列表：覆盖进程 TEMP/TMP/TMPDIR 与 os.tmpdir()（兼容 T:\TEMP 与 C: 临时目录），只匹配 dreamtown-e2e-* 孤儿 */
export function defaultAgentTempSweepTargets(env = process.env) {
  const tempRoot = testhubTempRoot(env);
  const bases = [...new Set([env.TMPDIR, env.TEMP, env.TMP, tmpdir()].filter((x) => typeof x === 'string' && x).map((x) => resolve(x)))];
  return { tempRoots: [tempRoot], legacyTmpRoots: bases };
}

/** 共用的 bundle 纯缓存过期文件清理（Hub 与 TestAgent 共用：只删超期非链接 .bundle 普通文件） */
function removeExpiredBundleFilesInDir(dirPath, cutoff) {
  let names = [];
  try { names = readdirSync(dirPath); } catch { return { removed: 0, bytes: 0, errors: 0 }; }
  let removed = 0, bytes = 0, errors = 0;
  for (const name of names) {
    if (!name.endsWith('.bundle')) continue;
    const full = join(dirPath, name);
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink() || st.mtimeMs > cutoff) continue;
      unlinkWithRetry(full);
      removed += 1; bytes += st.size;
    } catch { errors += 1; }
  }
  return { removed, bytes, errors };
}

/** 清理 <dir>/bundles 下（含 <repo>/ 子目录一层，checkout.mjs bundleCacheDir 结构）超期 .bundle 缓存文件 */
function removeExpiredBundleFiles(bundlesDir, cutoff) {
  const total = removeExpiredBundleFilesInDir(bundlesDir, cutoff);
  let entries = [];
  try { entries = readdirSync(bundlesDir, { withFileTypes: true }); } catch { return total; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue; // Dirent.isDirectory() 对 symlink 为 false，不进链接目录
    const sub = removeExpiredBundleFilesInDir(join(bundlesDir, ent.name), cutoff);
    total.removed += sub.removed; total.bytes += sub.bytes; total.errors += sub.errors;
  }
  return total;
}

function walkStatsBounded(dirPath, maxFiles = 8000) {
  let bytes = 0, files = 0, lastMs = 0;
  const stack = [dirPath];
  while (stack.length && files < maxFiles) {
    const cur = stack.pop();
    let names;
    try { names = readdirSync(cur); } catch { continue; }
    for (const name of names) {
      try {
        const full = join(cur, name);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.mtimeMs > lastMs) lastMs = st.mtimeMs;
        if (st.isDirectory()) stack.push(full);
        else if (st.isFile()) { bytes += st.size; files += 1; }
        if (files >= maxFiles) break;
      } catch { /* ignore */ }
    }
  }
  return { bytes, lastMs, files };
}

/**
 * Hub 自身清理（与 TestAgent 共用同一个临时目录清理函数 sweepTempRoot / runCleanupCandidates）：
 * - <dir>/evidence/<unitId>：非在跑且超保留天数；<dir>/bundles/*.bundle：超保留天数纯缓存文件；<系统tmp>/testhub 临时目录按临时规则清。
 */
export function sweepHubTestData({ dir, retentionDays, isUnitActive = () => false, activePaths = [], tempRoots = [], tempMinAgeMs = DEFAULT_TEMP_MIN_AGE_MS, now = Date.now(), removeTree = removeTreeWithinRoot } = {}) {
  validateRetentionDays(retentionDays);
  const root = resolveSafeSweepRoot(dir, { minSegments: 1 });
  if (!root) throw new Error(`unsafe hub dir for sweep: ${dir}`);
  const cutoff = now - retentionDays * DAY_MS;
  let evidenceRemoved = 0, evidenceBytes = 0, bundlesRemoved = 0, bundleBytes = 0, errors = 0;

  for (const c of listChildDirs(join(root, 'evidence'))) {
    if (!UNIT_ID_RE.test(c.name)) continue;
    try {
      let active = true;
      try { active = Boolean(isUnitActive(c.name)); } catch { active = true; }
      if (active) continue;
      const st = walkStatsBounded(c.full, 8000);
      if (Math.max(st.lastMs, c.mtimeMs) > cutoff) continue;
      if (removeTree(root, c.full) !== false) { evidenceRemoved += 1; evidenceBytes += st.bytes; }
    } catch { errors += 1; }
  }

  const bRes = removeExpiredBundleFiles(join(root, 'bundles'), cutoff);
  bundlesRemoved = bRes.removed; bundleBytes = bRes.bytes; errors += bRes.errors;

  // Hub 机器上的临时目录也走同一个临时清理函数
  const isProtected = makeProtector(activePaths);
  let tempRemoved = 0;
  for (const tr of tempRoots) {
    const r = sweepTempRoot(tr, { tempMinAgeMs, isProtected, now, removeTree });
    tempRemoved += r.removed;
    errors += r.errors;
  }

  return { evidenceRemoved, evidenceBytes, bundlesRemoved, bundleBytes, tempRemoved, errors, retentionDays, at: new Date(now).toISOString() };
}
