// 45 号 §2：一次端到端运行独占的临时目录——目录、归属、资源登记、有界清理和孤儿扫描。
// 只管目录和登记，不启动服务、不碰浏览器；start-server.mjs、helpers.ts 的持久化 profile、
// playwright.config.ts 的运行入口和 tools/testing/runner.mjs 的单机入口都走这一份，不另起第二个 run root。
//
// 目录结构：
//   <scratch>/dreamtown-e2e-<hash16(runId:owner)>/
//     owner                       本次运行的归属令牌（E2E_RUN_OWNER）
//     holder.json                 持有者进程（pid / host / 启动时刻）：建目录的进程一开始就写下，孤儿扫描用它判断持有者是否已退出
//     <port>/                     各端口的服务端数据（保持原有路径）
//     profiles/<name>/            同一条用例、同一次 attempt 独占的持久化 profile（路径长度有上限，见 resourceDir）
//     voice-packs/                本次运行的声音整包（fast-voice-pack.ts）
//     resources/<kind>-<id>.json  每个资源一个文件（不并发写同一个 JSON）
//
// 收尾：先关服务，再删目录里的东西，最后才删 holder.json 和 owner——删到一半停住时这两个记录还在，孤儿扫描之后还认得它。
// 孤儿扫描（拿到机器重任务租约之后才做，见 tools/testing/runner.mjs）：超过 24 小时、持有者和登记的进程都确认已退出的才回收；
// 45 号之前留下的、没有持有者记录的目录，归属令牌对得上、也过期的才回收；别的一律保留并写明原因。
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { owner as processOwner, ownerStatus } from '../agent/state.mjs';

export const RUN_PREFIX = 'dreamtown-e2e-';
/** 清理未完成的项在日志里的样子：一行一条、后面跟 JSON（路径 + 错误类别）。runner 从日志里收集它们写进报告 */
export const CLEANUP_DEFERRED_MARK = 'E2E_CLEANUP_DEFERRED ';
export const formatDeferred = (item) => CLEANUP_DEFERRED_MARK + JSON.stringify(item);
const OWNER_FILE = 'owner';
const HOLDER_FILE = 'holder.json';
const REGISTRY_DIR = 'resources';
const PROFILES = 'profiles';
/** 归属令牌的样子（和 runIdentity 校验的格式一致）：45 号之前留下的目录靠它确认「这是我们建的」 */
const OWNER_PATTERN = /^[0-9a-f-]{36}$/i;
export const DEFAULT_ORPHAN_AGE_MS = 24 * 3_600_000;
/** 删除重试的总预算：先按 rmSync 自带的 5 次 × 150 毫秒，Windows 上顽固的 EBUSY / EPERM 再在 3 秒内继续试 */
const CLEANUP_BUDGET_MS = 3_000;
const STUBBORN = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

/**
 * 持久化 profile 的路径不能太长（Windows）。
 * Chrome 的 Cache Storage 和 Service Worker 数据建在 profile 目录下面，最长的一条路径比 profile 目录本身多 139 个字符
 * （`\Default\Service Worker\CacheStorage\<40 位哈希>\<36 位 UUID>\index-dir\the-real-index`，2026-12-10 在 Chrome 158 上量出来的），
 * 而 Windows 的路径到 260 个字符为止。超过了，Chrome 建不出这些文件：Service Worker 一直卡在 installing、声音缓存写不进去，
 * 页面看着正常，其实断网重开不了。2026-12-10 在测试服1 上就是这个现象（临时目录根有 43 个字符）。
 * 所以运行目录的哈希取 16 位、profile 名取 23 个字符，再留 5 个字符的余量；仍然超了就直接报错，让人把 E2E_SCRATCH_ROOT 换短一点。
 */
export const WINDOWS_PATH_LIMIT = 260;
export const CHROME_CACHE_STORAGE_OVERHEAD = 139;
export const MAX_PROFILE_DIR_LENGTH = WINDOWS_PATH_LIMIT - CHROME_CACHE_STORAGE_OVERHEAD - 5;

// 按真实路径比较：符号链接 / junction 解析到别处就骗不过去。
// （Windows 上 realpathSync.native 对目录会报 EISDIR，所以用 Node 自己的实现）
const canonical = (path) => {
  const resolved = realpathSync(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 测试专用根：显式配置了 E2E_SCRATCH_ROOT 就用它（不存在时递归创建），否则用系统临时目录 */
export function scratchRoot(env = process.env) {
  const configured = env.E2E_SCRATCH_ROOT;
  return configured ? resolve(configured) : tmpdir();
}

/** 本次运行的身份和它独占的目录。身份不合法直接报错，不退回某个默认目录 */
export function runIdentity(env = process.env) {
  const { E2E_RUN_ID: id, E2E_RUN_OWNER: owner } = env;
  if (!id || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id) || !owner || !/^[0-9a-f-]{36}$/i.test(owner)) {
    throw new Error('E2E run identity is missing or invalid');
  }
  // 16 位十六进制：不同运行撞到同一个目录的概率可以忽略；取短是为了给 profile 留出路径长度（见 MAX_PROFILE_DIR_LENGTH）
  const key = createHash('sha256').update(id + ':' + owner).digest('hex').slice(0, 16);
  const scratch = scratchRoot(env);
  return { id, owner, key, scratch, root: join(scratch, RUN_PREFIX + key) };
}

/** 路径必须在 scratch 根里面（按解析后的真实路径比，符号链接 / junction 骗不过去） */
export function assertContained(scratch, path) {
  const base = canonical(scratch);
  const target = canonical(path);
  if (target !== base && !target.startsWith(base.endsWith(sep) ? base : base + sep)) {
    throw new Error('E2E resource path escapes the scratch root: ' + path);
  }
}

function readOwner(identity) {
  const file = join(identity.root, OWNER_FILE);
  for (let attempt = 0; ; attempt++) {
    try {
      return readFileSync(file, 'utf8');
    } catch (error) {
      // 另一个进程刚建好目录、还没写完归属文件：等它一小会儿；仍然没有就是来历不明的目录
      if (error.code !== 'ENOENT' || attempt >= 20) throw error;
      sleepSync(50);
    }
  }
}

/** 记下持有者进程（占位写入：已经有一份就不覆盖）。新建目录的进程自己就是持有者。 */
function writeHolder(identity) {
  try {
    writeFileSync(join(identity.root, HOLDER_FILE), JSON.stringify({ ...processOwner(), createdAt: Date.now() }), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

/**
 * 建好（或认领）本次运行的目录。同一个身份可以反复进（Playwright 的主进程、各 worker、服务进程都进同一个目录）；
 * 目录已经存在但归属令牌对不上就报错，绝不接管别人的目录。
 * 建目录的进程同时写下持有者记录：目录一出现就带着「谁拿着它」，孤儿扫描不用猜。
 */
export function ensureRunRoot(identity) {
  mkdirSync(identity.scratch, { recursive: true });
  let created = false;
  try {
    mkdirSync(identity.root);
    created = true;
    writeFileSync(join(identity.root, OWNER_FILE), identity.owner, { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(identity.root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('E2E run directory must be a real directory: ' + identity.root);
  assertContained(identity.scratch, identity.root);
  let recorded;
  try {
    recorded = readOwner(identity);
  } catch (error) {
    // 目录在、归属文件没了：多半是别的程序把运行目录里的文件清掉了（2026-12-18 测试服1 的 %TEMP% 每 8 小时被外部程序清一次，
    // 正在跑的那一轮从此每个用例都报 ENOENT）。把原因和查法写出来，别只剩一句 ENOENT
    if (error.code === 'ENOENT' && !created) {
      throw new Error(`ENOENT: the E2E run directory exists but has no owner record (${join(identity.root, OWNER_FILE)}). Either it was never created by a test run (it is never taken over), or another program removed files under the run directory while it was in use (2026-12-18: %TEMP% on a test machine was swept every 8 hours and one batch lost 24 tests). Check whether ${identity.scratch} is cleaned periodically and point E2E_SCRATCH_ROOT at a directory nothing else touches`, { cause: error });
    }
    throw error;
  }
  if (recorded !== identity.owner) throw new Error('E2E run directory has a different owner: ' + identity.root);
  if (created) writeHolder(identity);
  return identity;
}

/** 运行入口（Playwright 主进程 / 单机启动脚本）认领目录：目录里还没有持有者记录时记下自己。孤儿扫描只回收确认已退出的目录 */
export function claimRun(identity) {
  ensureRunRoot(identity);
  writeHolder(identity);
  return identity;
}

/** 运行目录里属于本次运行的子目录（名字必须是纯字母数字和短横线，不能拿它拼出目录外的路径） */
export function resourceDir(identity, kind, name) {
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(name)) throw new Error('Invalid E2E resource name: ' + name);
  ensureRunRoot(identity);
  const dir = join(identity.root, kind, name);
  if (basename(dir) !== name || !dir.startsWith(identity.root + sep)) throw new Error('E2E resource directory escapes the run root: ' + dir);
  if (process.platform === 'win32' && kind === PROFILES && dir.length > MAX_PROFILE_DIR_LENGTH) {
    throw new Error(
      `E2E profile path is too long for Chrome on Windows: ${dir.length} characters, the limit is ${MAX_PROFILE_DIR_LENGTH} (${dir}). `
      + `Chrome needs ${CHROME_CACHE_STORAGE_OVERHEAD} more characters for its Cache Storage and Windows paths stop at ${WINDOWS_PATH_LIMIT}; `
      + 'set E2E_SCRATCH_ROOT to a shorter directory.',
    );
  }
  assertContained(identity.scratch, identity.root);
  mkdirSync(dir, { recursive: true });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('E2E resource directory must be a real directory: ' + dir);
  return dir;
}

function registryFile(identity, kind, id) {
  const safe = String(id).replace(/[^a-z0-9_.-]/gi, '_').slice(0, 80);
  return join(identity.root, REGISTRY_DIR, `${kind}-${safe}.json`);
}

/** 登记一个属于本次运行的资源（服务、持久化 profile）。每个资源一个文件，占位写入，并发登记互不覆盖 */
export function registerResource(identity, kind, id, detail = {}) {
  ensureRunRoot(identity);
  const dir = join(identity.root, REGISTRY_DIR);
  mkdirSync(dir, { recursive: true });
  const file = registryFile(identity, kind, id);
  writeFileSync(file, JSON.stringify({ kind, id: String(id), ...processOwner(), createdAt: Date.now(), ...detail }), { flag: 'wx' });
  return file;
}

export function releaseResource(identity, kind, id) {
  try {
    unlinkSync(registryFile(identity, kind, id));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/** 登记在案的资源；读不到的文件（写了一半）跳过 */
export function listResources(root) {
  let entries = [];
  try {
    entries = readdirSync(join(root, REGISTRY_DIR));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const out = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      out.push(JSON.parse(readFileSync(join(root, REGISTRY_DIR, name), 'utf8')));
    } catch {
      /* 登记文件不完整：按没有这条登记处理 */
    }
  }
  return out;
}

/** 有界删除：成功返回 null；删不掉返回 { path, code }，不无限等 */
export async function removeBounded(path) {
  const deadline = performance.now() + CLEANUP_BUDGET_MS;
  let lastError;
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      return null;
    } catch (error) {
      lastError = error;
      const remaining = deadline - performance.now();
      if (!STUBBORN.has(error.code) || remaining <= 0) break;
      await delay(Math.min(150 * (attempt + 1), remaining));
    }
  }
  return { path, code: lastError?.code ?? 'UNKNOWN' };
}

/**
 * 删掉一个运行目录：先删里面的东西，最后才删持有者记录、归属记录和目录本身。
 * 中途有东西删不动时，持有者记录和归属记录都还在，孤儿扫描之后还认得它、收得回它；
 * 不会像「一把全删」那样删到一半停住、留下一个说不清归属的半截目录。
 */
async function removeRunRoot(root) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const stuck = [];
  for (const entry of entries) {
    if (entry.name === HOLDER_FILE || entry.name === OWNER_FILE) continue;
    const failure = await removeBounded(join(root, entry.name));
    if (failure) stuck.push(failure);
  }
  if (stuck.length) {
    return { path: root, code: stuck[0].code, detail: `${stuck.length} 项没删掉：${stuck.map((item) => basename(item.path)).join('、')}` };
  }
  for (const name of [HOLDER_FILE, OWNER_FILE]) {
    try {
      unlinkSync(join(root, name));
    } catch (error) {
      if (error.code !== 'ENOENT') return { path: root, code: error.code ?? 'UNKNOWN' };
    }
  }
  try {
    rmdirSync(root);
  } catch (error) {
    return { path: root, code: error.code ?? 'UNKNOWN' };
  }
  return null;
}

/**
 * 收尾本次运行：先让 close 把登记的服务 / 上下文都关掉，再删整个运行目录。
 * 关不掉或删不掉的如实记进 deferred（路径 + 错误类别），不吞掉、也不把它算成「没有残留」。
 */
export async function cleanupRun(identity, { close } = {}) {
  const report = { removed: false, deferred: [] };
  try {
    lstatSync(identity.root);
  } catch (error) {
    if (error.code === 'ENOENT') return report;
    throw error;
  }
  try {
    if (readOwner(identity) !== identity.owner) throw Object.assign(new Error('owner mismatch'), { code: 'OTHER_OWNER' });
  } catch (error) {
    // 目录在、归属记录读不到或对不上：不是本次运行的东西，不删
    report.deferred.push({ path: identity.root, code: error.code === 'ENOENT' ? 'NO_OWNER' : 'OTHER_OWNER' });
    return report;
  }
  if (close) {
    try {
      await close(identity);
    } catch (error) {
      // 还有服务在跑：删掉它的数据目录只会把正在用的库弄坏，留在原地如实报告
      report.deferred.push({ path: identity.root, code: 'CLOSE_FAILED', detail: error.code ?? error.message });
      return report;
    }
  }
  const failure = await removeRunRoot(identity.root);
  if (failure) report.deferred.push(failure);
  else report.removed = true;
  return report;
}

function readRunRecord(root) {
  const record = { owner: null, holder: null, resources: [] };
  try {
    record.owner = readFileSync(join(root, OWNER_FILE), 'utf8');
  } catch {
    return record;
  }
  try {
    record.holder = JSON.parse(readFileSync(join(root, HOLDER_FILE), 'utf8'));
  } catch {
    /* 没有持有者记录 */
  }
  record.resources = listResources(root);
  return record;
}

/** 一个登记记录涉及的进程：登记它的进程，以及它拉起的子进程（childPid） */
function processesOf(record) {
  const list = [record];
  if (Number.isInteger(record.childPid)) list.push({ host: record.host, pid: record.childPid, processStartedAt: record.processStartedAt });
  return list;
}

/**
 * 孤儿扫描：scratch 根下超过 24 小时、持有者和登记的进程都确认已退出的运行目录才删。
 * 活跃的、进程归属确认不了的、读不到归属记录的、权限不够的，一律保留并说明原因。
 * 45 号之前留下的目录没有持有者记录：归属令牌的格式对得上、超过 24 小时、登记在案的进程都已退出，才回收。
 * 只在拿到机器重任务租约之后调用（见 tools/testing/runner.mjs）。
 */
export async function scanOrphans({ scratch = scratchRoot(), olderThanMs = DEFAULT_ORPHAN_AGE_MS, now = Date.now() } = {}) {
  const report = { removed: [], deferred: [], kept: [] };
  let entries = [];
  try {
    entries = readdirSync(scratch, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return report;
  }
  for (const entry of entries) {
    if (!entry.name.startsWith(RUN_PREFIX)) continue;
    const root = join(scratch, entry.name);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      report.kept.push({ path: root, reason: 'not a real directory' });
      continue;
    }
    const record = readRunRecord(root);
    if (!record.owner) {
      report.kept.push({ path: root, reason: 'no owner record' });
      continue;
    }
    if (record.holder && !Number.isInteger(record.holder.pid)) {
      report.kept.push({ path: root, reason: 'no holder record' });
      continue;
    }
    // 没有持有者记录的目录按它自己的修改时间算年龄（里面最后一次有变动到现在）
    const stat = lstatSync(root);
    const since = record.holder?.createdAt ?? Math.max(stat.mtimeMs, stat.birthtimeMs || 0);
    if (!Number.isFinite(since) || now - since < olderThanMs) {
      report.kept.push({ path: root, reason: 'recent' });
      continue;
    }
    if (!record.holder && !OWNER_PATTERN.test(record.owner)) {
      report.kept.push({ path: root, reason: 'no holder record' });
      continue;
    }
    const statuses = [record.holder, ...record.resources.flatMap(processesOf)].filter(Boolean).map(ownerStatus);
    const alive = statuses.find((status) => status !== 'dead');
    if (alive) {
      report.kept.push({ path: root, reason: `process ${alive}` });
      continue;
    }
    try {
      assertContained(scratch, root);
    } catch (error) {
      report.kept.push({ path: root, reason: 'outside the scratch root' });
      continue;
    }
    const failure = await removeRunRoot(root);
    if (failure) report.deferred.push(failure);
    else report.removed.push(root);
  }
  return report;
}
