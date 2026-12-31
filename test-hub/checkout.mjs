/**
 * TestHub 仓库分发与执行策略（服务端 / 客户端共用，Node 24 ESM，无第三方依赖）。
 *
 * 服务端：plan() 把配置别名仓库的固定提交 + 确切测试文件/Java 类名展开成扁平工作项；
 *         makeBundle() 为固定 SHA 生成可离线拉取的完整/增量 git bundle 并缓存。
 * 客户端：prepare() 按 offer.delivery（auto 默认 / hub / seed）复用本机种子或经回环 HTTP(S)
 *         流式下载并校验 bundle，在 dir 内建立自有隔离检出，绝不改动原工作区；commandFor() 只输出固定安全映射。
 *
 * 任何来自 API 的字符串都不能成为任意命令、选项、路径、git URL 或 shell 文本。
 */
import { execFile, spawn } from 'node:child_process';
import { gitBinary, toolchainEnv } from './toolchain.mjs';
import { randomBytes } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, realpathSync, renameSync,
  rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { mkdir, mkdtemp, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, delimiter } from 'node:path';
import { PATH_PATTERNS as XW_TEST_PATTERNS, FIXED_TOKENS, domainCommand } from './domain.mjs';
import { withLoopbackNoProxy } from '../tools/playwright/no-proxy.mjs';

const PROFILES = new Set(['xiaowang', 'maven', 'gradle', 'node']);
const DELIVERY_MODES = new Set(['auto', 'hub', 'seed']);
const KINDS = new Set([...Object.keys(FIXED_TOKENS), 'tooling', 'game-unit', 'server-unit', 'game-e2e', 'maven', 'gradle', 'node']);
const PROFILE_KINDS = Object.freeze({
  xiaowang: new Set([...Object.keys(FIXED_TOKENS), 'tooling', 'game-unit', 'server-unit', 'game-e2e']),
  maven: new Set(['maven']),
  gradle: new Set(['gradle']),
  node: new Set(['node']),
});
const KIND_SECONDS = Object.freeze({
  docs: 5, 'browser-check': 10, voice: 20, 'server-typecheck': 20, 'game-build': 90,
  tooling: 40,
  'game-unit': 15,
  'server-unit': 15,
  'game-e2e': 75,
  maven: 30,
  gradle: 30,
  node: 15,
});

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TOKEN_RE = /^[\x21-\x7e]{1,4096}$/;
const SAFE_WORD_RE = /^[\x21-\x7e]{1,256}$/;
const JAVA_CLASS_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;
const SAFE_SEGMENT = '[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*';
const SAFE_FILE_PATH_RE = new RegExp(`^${SAFE_SEGMENT}(?:/${SAFE_SEGMENT})*$`);
// 与 game-server/domain 使用同一组星语小镇测试路径形状，避免规划与执行互相漂移。
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 120_000;
const FETCH_TIMEOUT_MS = 300_000;
const HTTP_ERROR_LIMIT = 8 * 1024;
const MAX_BUNDLE_BYTES = 4 * 1024 * 1024 * 1024;
const LOCK_FILE_NAMES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']);
const LOCK_FILE_MAX_BYTES = 64 * 1024 * 1024;
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

class BundleHttpError extends Error {
  constructor(status, detail = '') {
    super(`TestHub bundle HTTP ${status}${detail ? `: ${detail}` : ''}`);
    this.name = 'BundleHttpError';
    this.status = status;
  }
}

class BundleHeadError extends Error {
  constructor(type, { bytes = null, exitCode = null, signal = null, sha = null, invalidContent = false } = {}) {
    const safeType = /^[a-z][a-z0-9-]{0,31}$/.test(type) ? type : 'failed';
    const parts = ['stage=list-heads', `type=${safeType}`];
    if (Number.isSafeInteger(bytes) && bytes >= 0) parts.push(`bytes=${bytes}`);
    if (typeof exitCode === 'number' && Number.isFinite(exitCode)) parts.push(`exit=${exitCode}`);
    else if (typeof exitCode === 'string' && /^[A-Z0-9_]{1,32}$/i.test(exitCode)) parts.push(`exit=${exitCode.toUpperCase()}`);
    if (typeof signal === 'string' && /^[A-Z0-9_]{1,32}$/i.test(signal)) parts.push(`signal=${signal.toUpperCase()}`);
    if (typeof sha === 'string' && SHA_RE.test(sha)) parts.push(`sha=${sha}`);
    const suffix = safeType === 'missing-commit' ? ': bundle does not contain requested commit' : '';
    super(`${invalidContent ? 'invalid git bundle' : 'git bundle list-heads failed'} (${parts.join(', ')})${suffix}`);
    this.name = 'BundleHeadError';
    this.type = safeType;
    this.invalidContent = invalidContent === true;
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const hasControl = (text) => /[\x00-\x1f\x7f]/.test(text);

function abortError() {
  const error = new Error('operation aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function validateSignal(signal) {
  if (signal === undefined || signal === null) return null;
  if (typeof signal !== 'object' || typeof signal.aborted !== 'boolean'
    || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function') {
    throw new Error('signal must be an AbortSignal');
  }
  return signal;
}

function validatePathString(value, label, max = 4096) {
  if (typeof value !== 'string' || !value || value.length > max || hasControl(value)) {
    throw new Error(`invalid ${label}`);
  }
  return value;
}

function validateProfile(value) {
  if (typeof value !== 'string' || !PROFILES.has(value)) throw new Error('invalid repository profile');
  return value;
}

export function isValidBranch(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 256) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(value)) return false;
  if (value.startsWith('-') || value.startsWith('/') || value.endsWith('/') || value.endsWith('.')) return false;
  if (value.includes('//') || value.includes('..') || value.includes('@{')) return false;
  return value.split('/').every((part) => part && !part.startsWith('.') && !part.toLowerCase().endsWith('.lock'));
}

function normalizeRefPrefix(value) {
  if (typeof value !== 'string' || !value || value.length > 300 || hasControl(value)) throw new Error('invalid refPrefix');
  const text = value.endsWith('/') ? value : `${value}/`;
  if (!text.startsWith('refs/') || text === 'refs/') throw new Error('invalid refPrefix');
  const parts = text.slice(5, -1).split('/');
  if (!parts.length) throw new Error('invalid refPrefix');
  for (const part of parts) {
    if (!part || !/^[A-Za-z0-9._-]+$/.test(part) || part === '.' || part === '..'
      || part.startsWith('.') || part.toLowerCase().endsWith('.lock')) {
      throw new Error('invalid refPrefix');
    }
  }
  return text;
}

export function validateRemote(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || hasControl(value)) throw new Error('invalid trusted remote');
  if (value.startsWith('-')) throw new Error('invalid trusted remote');
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(value)) throw new Error('invalid trusted remote');
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) return value; // 已配置的 remote 名
  if (isAbsolute(value)) return value; // 受信本地路径
  let parsed = null;
  try { parsed = new URL(value); } catch { /* 继续检查其它受信形式 */ }
  if (parsed) {
    if (!['https:', 'http:', 'ssh:', 'git:', 'file:'].includes(parsed.protocol) || parsed.password) {
      throw new Error('invalid trusted remote');
    }
    return value;
  }
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._/~-]+$/.test(value)) return value;
  if (/^[A-Za-z0-9._/\\-]+$/.test(value) && (value.includes('/') || value.includes('\\'))) return value;
  throw new Error('invalid trusted remote');
}

function validateRepoAlias(repo) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) throw new Error('invalid repo alias');
  return repo;
}

function parseServerRepo(config, repo) {
  if (!isRecord(config) || !isRecord(config.repos)) throw new Error('config.repos must be an object');
  validateRepoAlias(repo);
  if (!hasOwn(config.repos, repo)) throw new Error('unknown repo');
  const entry = config.repos[repo];
  if (!isRecord(entry)) throw new Error('invalid repo config');
  const path = resolve(validatePathString(entry.path, 'repository path'));
  const profile = validateProfile(entry.profile);
  const refPrefix = entry.refPrefix === undefined || entry.refPrefix === null ? 'refs/heads/' : normalizeRefPrefix(entry.refPrefix);
  const remote = entry.remote === undefined || entry.remote === null ? null : validateRemote(entry.remote);
  return { repo, path, profile, refPrefix, remote };
}

function parseRepoEntryForClient(config, repo) {
  if (!isRecord(config) || !isRecord(config.repos)) throw new Error('config.repos must be an object');
  validateRepoAlias(repo);
  if (!hasOwn(config.repos, repo)) throw new Error('unknown repo');
  const entry = config.repos[repo];
  if (!isRecord(entry)) throw new Error('invalid repo config');
  const path = resolve(validatePathString(entry.path, 'repository path'));
  const profile = validateProfile(entry.profile);
  return { path, profile };
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === 'localhost' || host === '[::1]' || host === '::1') return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match || match.slice(1).some((part) => Number(part) > 255)) return false;
  return Number(match[1]) === 127;
}

function parseServerUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || hasControl(value)) throw new Error('invalid url');
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('invalid url'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('url must use http or https');
  if (parsed.username || parsed.password) throw new Error('url must not contain credentials');
  if (parsed.search || parsed.hash) throw new Error('url must not contain query or hash');
  if (parsed.protocol !== "https:" && !isLoopbackHostname(parsed.hostname)) throw new Error('url must target a loopback host');
  const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  return { base, origin: parsed.origin };
}

function parseClientConfig(raw) {
  if (!isRecord(raw)) throw new Error('config must be an object');
  const urlInfo = parseServerUrl(raw.url);
  if (typeof raw.token !== 'string' || !TOKEN_RE.test(raw.token)) throw new Error('invalid token');
  const dir = resolve(validatePathString(raw.dir, 'dir'));
  if (!isRecord(raw.repos)) throw new Error('config.repos must be an object');
  const repos = {};
  for (const alias of Object.keys(raw.repos)) {
    validateRepoAlias(alias);
    const entry = raw.repos[alias];
    if (!isRecord(entry)) throw new Error('invalid repo config');
    repos[alias] = {
      path: resolve(validatePathString(entry.path, 'repository path')),
      profile: validateProfile(entry.profile),
    };
  }
  return { urlInfo, token: raw.token, dir, repos };
}

function validateTestSelector(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512 || hasControl(value)) {
    throw new Error('invalid test selector');
  }
  return value;
}

function classifyTest(profile, rawFile) {
  const file = validateTestSelector(rawFile);
  if (profile === 'xiaowang') {
    for (const [kind, name] of Object.entries(FIXED_TOKENS)) if (name === file) return kind;
    for (const [kind, pattern] of Object.entries(XW_TEST_PATTERNS)) {
      if (pattern.test(file)) return kind;
    }
    throw new Error('unsupported test file');
  }
  if (profile === 'maven' || profile === 'gradle') {
    if (!JAVA_CLASS_RE.test(file)) throw new Error('invalid Java test class name');
    return profile;
  }
  if (!SAFE_FILE_PATH_RE.test(file) || file.startsWith('-')) throw new Error('invalid test file path');
  return 'node';
}

function fileMatchesKind(profile, kind, rawFile) {
  const file = validateTestSelector(rawFile);
  if (!KINDS.has(kind) || !PROFILE_KINDS[profile]?.has(kind)) return false;
  if (profile === 'xiaowang') return FIXED_TOKENS[kind] === file || Boolean(XW_TEST_PATTERNS[kind]?.test(file));
  if (profile === 'maven' || profile === 'gradle') return JAVA_CLASS_RE.test(file);
  return SAFE_FILE_PATH_RE.test(file) && !file.startsWith('-');
}

function validateOffer(config, raw, { requireIdentity = true } = {}) {
  if (!isRecord(raw)) throw new Error('offer must be an object');
  const repoEntry = parseRepoEntryForClient(config, raw.repo);
  for (const field of ['ledgerUnitId', 'epoch', 'attempt', 'token']) {
    if (requireIdentity && !hasOwn(raw, field)) throw new Error(`offer.${field} is required`);
  }
  if (hasOwn(raw, 'ledgerUnitId')) {
    if (typeof raw.ledgerUnitId !== 'string' || !SAFE_WORD_RE.test(raw.ledgerUnitId)) throw new Error('invalid offer.ledgerUnitId');
  }
  if (hasOwn(raw, 'epoch')) {
    if (!Number.isSafeInteger(raw.epoch) || raw.epoch < 0) throw new Error('invalid offer.epoch');
  }
  if (hasOwn(raw, 'attempt')) {
    if (!Number.isSafeInteger(raw.attempt) || raw.attempt < 1) throw new Error('invalid offer.attempt');
  }
  if (hasOwn(raw, 'token')) {
    if (typeof raw.token !== 'string' || !TOKEN_RE.test(raw.token)) throw new Error('invalid offer.token');
  }
  if (typeof raw.branch !== 'string' || !isValidBranch(raw.branch)) throw new Error('invalid offer.branch');
  if (typeof raw.sha !== 'string' || !SHA_RE.test(raw.sha)) throw new Error('invalid offer.sha');
  const delivery = raw.delivery === undefined ? 'auto' : raw.delivery;
  if (typeof delivery !== 'string' || !DELIVERY_MODES.has(delivery)) throw new Error('invalid offer.delivery');
  if (typeof raw.kind !== 'string' || !KINDS.has(raw.kind)) throw new Error('invalid offer.kind');
  const file = validateTestSelector(raw.file);
  if (!fileMatchesKind(repoEntry.profile, raw.kind, file)) throw new Error('offer file/kind does not match repository profile');
  return {
    ledgerUnitId: raw.ledgerUnitId,
    epoch: raw.epoch,
    attempt: raw.attempt,
    token: raw.token,
    repo: raw.repo,
    branch: raw.branch,
    sha: raw.sha,
    delivery,
    file,
    kind: raw.kind,
    profile: repoEntry.profile,
    repoPath: repoEntry.path,
  };
}

function isWithin(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function isInsideOrEqual(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/* ────────────────────────── git helpers ────────────────────────── */

function gitEnv({ isolated = false } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX|SUPER_PREFIX|CEILING_DIRECTORIES)$/i.test(key)) continue;
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/i.test(key)) continue;
    if (isolated && /^GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)$/i.test(key)) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_PAGER = 'cat';
  env.PAGER = 'cat';
  env.LC_ALL = 'C';
  env.LANG = 'C';
  if (isolated) {
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = NULL_DEVICE;
    env.GIT_ATTR_NOSYSTEM = '1';
  }
  return toolchainEnv(env);
}

/**
 * 统一的 git 子进程执行底层（runGit 与 runGitBuffer 共用，避免复制进程管理代码）：
 * - 在子进程 'exit' 事件即结算（'close' 仅作快速通道），不无限等待孙进程/外部句柄持有的 stdio 管道 EOF；
 *   这样 git 已完成（pack/ref 已写入）但有子进程句柄未关时，绝不会出现 120s 假超时。
 * - 超时或外部取消时杀掉整棵进程树（Windows 用 taskkill /T /F），避免孤儿 index-pack 锁住 staging 目录删不掉。
 * - 二进制安全：按 Buffer 收集并按 maxBuffer 限界，settle 时一次性解码或返回 Buffer。
 */
function runGitProcess(fullArgs, { timeout = GIT_TIMEOUT_MS, signal = null, isolated = false, maxBuffer = GIT_MAX_BUFFER, binary = false } = {}) {
  throwIfAborted(signal);
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(gitBinary(), ['-c', 'http.schannelCheckRevoke=false', ...(process.platform === 'win32' ? ['-c', 'http.sslBackend=openssl'] : []), ...fullArgs], {
        windowsHide: true,
        env: gitEnv({ isolated }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      rejectPromise(error);
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outBytes = 0, errBytes = 0, overBuffer = false;
    let settled = false, timedOut = false, aborted = false, spawnError = null;
    let timer = null, hardTimer = null, flushTimer = null;
    let exitCode = null, exitSignal = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      if (aborted || signal?.aborted) {
        rejectPromise(abortError());
        return;
      }
      const outBuf = Buffer.concat(outChunks);
      const errBuf = Buffer.concat(errChunks);
      resolvePromise({
        ok: !timedOut && !overBuffer && !spawnError && exitCode === 0,
        stdout: binary ? outBuf : outBuf.toString('utf8'),
        stderr: errBuf.toString('utf8'),
        bytes: outBuf.length,
        code: timedOut ? 'ETIMEDOUT' : (overBuffer ? 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' : (spawnError ? (spawnError.code || 'ENOENT') : exitCode)),
        exitCode,
        signal: exitSignal,
        timedOut,
        killed: timedOut || overBuffer,
      });
    };

    const killTree = () => {
      const pid = child.pid;
      if (process.platform === 'win32' && Number.isInteger(pid) && pid > 0) {
        try { execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {}); } catch { /* ignore */ }
      }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      killTree();
      hardTimer = setTimeout(finish, 2000);
      hardTimer.unref?.();
    };

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killTree();
      hardTimer = setTimeout(finish, 3000);
      hardTimer.unref?.();
    }, timeout);
    timer.unref?.();

    child.on('error', (err) => {
      spawnError = err;
      finish();
    });
    child.stdout.on('data', (chunk) => {
      if (settled || overBuffer) return;
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outBytes += b.length;
      if (outBytes > maxBuffer) {
        overBuffer = true;
        killTree();
        finish();
        return;
      }
      outChunks.push(b);
    });
    child.stderr.on('data', (chunk) => {
      if (settled) return;
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      errBytes += b.length;
      // stderr 只保留尾部 maxBuffer（错误详情在末尾），避免长日志撑爆内存
      if (errBytes > maxBuffer) {
        const merged = Buffer.concat(errChunks);
        errChunks.length = 0;
        errChunks.push(merged.subarray(Math.max(0, merged.length - (maxBuffer >> 1))));
        errBytes = errChunks[0].length;
      }
      errChunks.push(b);
    });
    child.on('exit', (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      if (settled) return;
      // 给已退出进程的管道缓冲 50ms 落盘窗口；此后无论孙进程是否仍持有句柄都立即结算
      flushTimer = setTimeout(finish, 50);
      flushTimer.unref?.();
    });
    child.on('close', (code, sig) => {
      if (settled) return;
      exitCode = code;
      exitSignal = sig;
      finish();
    });

    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try { child.stdin?.end(); } catch { /* ignore */ }
    child.stdin?.on?.('error', () => {});
  });
}

export async function runGit(repoDir, args, {
  signal = null, timeout = GIT_TIMEOUT_MS, allowFailure = false, isolated = false,
} = {}) {
  throwIfAborted(signal);
  const fullArgs = [];
  if (repoDir) fullArgs.push('-C', repoDir);
  if (isolated) {
    fullArgs.push(
      '-c', 'core.autocrlf=false',
      '-c', 'core.safecrlf=false',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=.git/xw-no-hooks',
    );
  }
  fullArgs.push(...args);
  const res = await runGitProcess(fullArgs, { timeout, signal, isolated, maxBuffer: GIT_MAX_BUFFER, binary: false });
  if (res.ok || allowFailure) {
    return {
      ok: res.ok,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      code: res.code,
      killed: Boolean(res.killed),
      signal: typeof res.signal === 'string' ? res.signal : null,
      timedOut: Boolean(res.timedOut),
    };
  }
  // 错误摘要永远以失败原因（超时/信号/退出码）开头，再接 stderr 尾部；绝不把 500 字预算耗在命令行路径上。
  const cmdLabel = args[0] === '-c' && typeof args[2] === 'string' ? args[2] : String(args[0] ?? 'command');
  const reason = res.timedOut
    ? `timed out after ${timeout}ms (process tree terminated)`
    : (res.signal ? `signal ${res.signal}` : (res.code !== null && res.code !== undefined ? `exit ${res.code}` : 'spawn error'));
  const stderrTail = String(res.stderr || '').trim().replace(/\s+/g, ' ').slice(-360);
  const failure = new Error(`git ${cmdLabel} failed: ${reason}${stderrTail ? ` | ${stderrTail}` : ''}`);
  if (res.timedOut) failure.code = 'ETIMEDOUT';
  else if (typeof res.code === 'number') failure.code = res.code;
  throw failure;
}

async function ensureGitRepo(repoPath) {
  let st;
  try { st = statSync(repoPath); } catch { throw new Error('repository path does not exist'); }
  if (!st.isDirectory()) throw new Error('repository path is not a directory');
  const res = await runGit(repoPath, ['rev-parse', '--git-dir'], { allowFailure: true, timeout: 30_000 });
  if (!res.ok) throw new Error('repository path is not a git repository');
}

async function requireCommit(repoPath, sha) {
  const res = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { allowFailure: true, timeout: 30_000 });
  if (!res.ok || res.stdout.trim() !== sha) throw new Error('commit not found in repository');
  return sha;
}

async function listCommitFiles(repoPath, sha) {
  await requireCommit(repoPath, sha);
  const res = await runGit(repoPath, ['ls-tree', '-r', '-z', '--name-only', sha]);
  return new Set(res.stdout.split('\0').filter(Boolean));
}

async function resolveBranchSha(info, branch) {
  let ref;
  if (info.remote) {
    const privateRef = `refs/xw-testhub/fetched/${info.repo}/${branch}`;
    await runGit(info.path, [
      'fetch', '--quiet', '--no-tags', '--no-write-fetch-head',
      info.remote, `+refs/heads/${branch}:${privateRef}`,
    ], { timeout: FETCH_TIMEOUT_MS });
    ref = privateRef;
  } else {
    ref = `${info.refPrefix}${branch}`;
  }
  const res = await runGit(info.path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFailure: true, timeout: 30_000 });
  if (!res.ok) throw new Error(`branch not found: ${branch}`);
  const sha = res.stdout.trim();
  if (!SHA_RE.test(sha)) throw new Error(`branch did not resolve to a commit: ${branch}`);
  return sha;
}

export function branchHead(config, repo, branch) {
  if (!isValidBranch(branch)) throw new Error('invalid branch');
  return resolveBranchSha(parseServerRepo(config, repo), branch);
}

/** 列出指定分支提交的全部仓库相对文件路径（排序数组；供服务端 --suite full 枚举） */
export async function listFilesForBranch(config, repo, branch) {
  if (typeof branch !== 'string' || !isValidBranch(branch)) throw new Error('invalid branch');
  const info = parseServerRepo(config, repo);
  await ensureGitRepo(info.path);
  const sha = await resolveBranchSha(info, branch);
  const files = await listCommitFiles(info.path, sha);
  return [...files].sort();
}

/* ────────────────────────── server: plan ────────────────────────── */

export async function plan(config, { repo, branches, tests } = {}) {
  const info = parseServerRepo(config, repo);
  if (!Array.isArray(branches) || branches.length < 1 || branches.length > 8) {
    throw new Error('branches must contain 1 to 8 branch names');
  }
  const branchList = [];
  const seenBranches = new Set();
  for (const branch of branches) {
    if (typeof branch !== 'string' || !isValidBranch(branch)) throw new Error('invalid branch name');
    if (seenBranches.has(branch)) throw new Error('duplicate branch name');
    seenBranches.add(branch);
    branchList.push(branch);
  }
  if (!Array.isArray(tests) || tests.length < 1 || tests.length > 4096) {
    throw new Error('tests must contain 1 to 4096 test selectors');
  }
  const testEntries = [];
  const seenTests = new Set();
  for (const rawTest of tests) {
    const file = validateTestSelector(rawTest);
    const kind = classifyTest(info.profile, file);
    if (seenTests.has(file)) throw new Error('duplicate test selector');
    seenTests.add(file);
    testEntries.push({ file, kind });
  }

  await ensureGitRepo(info.path);
  const fileCache = new Map();
  const results = [];
  for (const branch of branchList) {
    const sha = await resolveBranchSha(info, branch);
    let files = null;
    if (info.profile === 'xiaowang' || info.profile === 'node') {
      if (!fileCache.has(sha)) fileCache.set(sha, await listCommitFiles(info.path, sha));
      files = fileCache.get(sha);
    }
    for (const test of testEntries) {
      if (files && FIXED_TOKENS[test.kind] !== test.file && !files.has(test.file)) throw new Error(`test file not found in ${branch}: ${test.file}`);
      results.push({ branch, sha, file: test.file, kind: test.kind, seconds: KIND_SECONDS[test.kind] });
    }
  }
  return results;
}

/* ────────────────────────── bundle generation ────────────────────────── */

function bundleCacheRoot(config) {
  if (config.dir === undefined || config.dir === null) return join(tmpdir(), 'xw-testhub-bundles');
  const dir = validatePathString(config.dir, 'cache dir');
  return join(resolve(dir), 'bundles');
}

function bundleCacheDir(config, repo) {
  return join(bundleCacheRoot(config), repo);
}

function bundleFileName(sha, base) {
  return `${sha}${base ? `--${base}` : ''}.bundle`;
}

function bundleFileSize(bundlePath) {
  try {
    const st = statSync(bundlePath);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

function classifyListHeadsFailure(res, bytes) {
  if (res.killed || res.code === 'ETIMEDOUT') {
    return new BundleHeadError('timeout', { bytes, exitCode: res.code ?? 'ETIMEDOUT', signal: res.signal, invalidContent: false });
  }
  if (typeof res.code === 'string') {
    const type = res.code === 'EACCES' || res.code === 'EPERM' ? 'permission-denied' : 'spawn-failed';
    return new BundleHeadError(type, { bytes, exitCode: res.code, invalidContent: false });
  }
  if (res.signal) return new BundleHeadError('signal', { bytes, exitCode: res.code, signal: res.signal, invalidContent: false });
  const stderr = String(res.stderr ?? '').toLowerCase();
  if (/permission denied|access is denied|operation not permitted|eacces|eperm/.test(stderr)) {
    return new BundleHeadError('permission-denied', { bytes, exitCode: res.code, invalidContent: false });
  }
  if (/usage:|unknown option|not a git command|unknown command/.test(stderr)) {
    return new BundleHeadError('command-failed', { bytes, exitCode: res.code, invalidContent: false });
  }
  if (/invalid argument|input\/output error|could not open|cannot open|error reading|no such file|is a directory|not a directory|too many open files|out of memory|cannot allocate/.test(stderr)) {
    return new BundleHeadError('io-error', { bytes, exitCode: res.code, invalidContent: false });
  }
  if (/does not look like|not a (?:valid )?bundle|unrecognized (?:header|line|bundle)|invalid\b|empty (?:file|bundle)|could not read bundle|failed to read bundle|truncated|unexpected end|early eof|corrupt/.test(stderr)) {
    return new BundleHeadError('invalid-header', { bytes, exitCode: res.code, invalidContent: true });
  }
  return new BundleHeadError('git-exit', { bytes, exitCode: res.code, invalidContent: false });
}

function missingCommitError(sha, bytes, exitCode = 0) {
  return new BundleHeadError('missing-commit', { bytes, exitCode, sha, invalidContent: true });
}

// Hub publishes one private ref. Read only this bounded, unambiguous header locally.
// Other formats use Git. The Hub verifies the bundle and the client verifies fetched objects and the exact SHA.
async function hubBundleHead(path, repo, sha, signal) {
  throwIfAborted(signal);
  const file = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await file.read({ length: 8192 });
    throwIfAborted(signal);
    const prefix = buffer.toString('utf8', 0, bytesRead);
    const end = prefix.indexOf('\n\nPACK');
    if (end < 0) return null;
    const lines = prefix.slice(0, end).split('\n');
    if (!/^# v[23] git bundle$/.test(lines.shift())) return null;
    const ref = 'refs/xw-testhub/bundles/' + repo + '/' + sha;
    if (lines.pop() !== sha + ' ' + ref || !lines.every(line => /^[-@]/.test(line))) return null;
    return [{ sha, ref }];
  } finally {
    await file.close();
  }
}

async function listBundleHeads(bundlePath, { signal = null, bytes = null } = {}) {
  const size = Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : bundleFileSize(bundlePath);
  const res = await runGit(null, ['bundle', 'list-heads', bundlePath], { allowFailure: true, isolated: true, signal });
  if (!res.ok) throw classifyListHeadsFailure(res, size);
  const entries = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([0-9a-fA-F]{40,64})\s+(\S+)$/.exec(trimmed);
    if (!match) throw new BundleHeadError('malformed-head', { bytes: size, exitCode: 0, invalidContent: true });
    entries.push({ sha: match[1].toLowerCase(), ref: match[2] });
  }
  if (!entries.length) throw new BundleHeadError('empty', { bytes: size, exitCode: 0, invalidContent: true });
  return entries;
}

export function validateBundleRef(ref) {
  if (ref === 'HEAD') return ref;
  if (typeof ref !== 'string' || !/^refs\/[A-Za-z0-9._/-]+$/.test(ref) || ref.includes('..')
    || ref.includes('//') || ref.endsWith('/') || ref.endsWith('.') || ref.includes('@{')) {
    throw new Error('invalid ref in git bundle');
  }
  if (ref.split('/').some((part) => !part || part.startsWith('.') || part.toLowerCase().endsWith('.lock'))) {
    throw new Error('invalid ref in git bundle');
  }
  return ref;
}

export async function makeBundle(config, repo, sha, base = null) {
  const info = parseServerRepo(config, repo);
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new Error('invalid commit sha');
  let baseSha = null;
  if (base !== undefined && base !== null) {
    if (typeof base !== 'string' || !SHA_RE.test(base)) throw new Error('invalid base sha');
    baseSha = base;
  }
  await ensureGitRepo(info.path);
  await requireCommit(info.path, sha);
  if (baseSha) {
    if (baseSha === sha) throw new Error('base must be a strict ancestor of sha');
    await requireCommit(info.path, baseSha);
    const ancestry = await runGit(info.path, ['merge-base', baseSha, sha], { allowFailure: true });
    if (!ancestry.ok || !SHA_RE.test(ancestry.stdout.trim())) throw new Error('base has no common history');
    baseSha = ancestry.stdout.trim();
  }

  const cacheDir = bundleCacheDir(config, repo);
  mkdirSync(cacheDir, { recursive: true });
  const finalPath = resolve(cacheDir, bundleFileName(sha, baseSha));
  if (existsSync(finalPath)) {
    try {
      const heads = await listBundleHeads(finalPath);
      if (heads.some((head) => head.sha === sha)) return finalPath;
    } catch { /* 损坏缓存重建 */ }
    try { unlinkSync(finalPath); } catch { throw new Error('cannot replace invalid cached bundle'); }
  }

  // 独立命名空间，绝不创建/改写用户现有分支；固定 SHA 也作为增量包基准对象保持可达。
  const privateRef = `refs/xw-testhub/bundles/${repo}/${sha}`;
  await runGit(info.path, ['update-ref', privateRef, sha]);
  const tmpPath = join(cacheDir, `.tmp-${sha}-${baseSha ? `${baseSha.slice(0, 12)}-` : ''}${process.pid}-${randomBytes(6).toString('hex')}.bundle`);
  try {
    await runGit(info.path, [
      'bundle', 'create', '--quiet', tmpPath,
      baseSha ? `${baseSha}..${privateRef}` : privateRef,
    ], { timeout: FETCH_TIMEOUT_MS });
    const heads = await listBundleHeads(tmpPath);
    if (!heads.some((head) => head.sha === sha)) throw new Error('generated bundle does not contain requested commit');
    await runGit(info.path, ['bundle', 'verify', '--quiet', tmpPath]);
    try {
      renameSync(tmpPath, finalPath);
    } catch (error) {
      if (existsSync(finalPath)) { try { unlinkSync(tmpPath); } catch { /* 并发完成 */ } }
      else { try { unlinkSync(tmpPath); } catch { /* ignore */ } throw error; }
    }
    return finalPath;
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw error;
  }
}

/* ────────────────────────── 物理机共享音频：Hub 只读清单与 blob ────────────────────────── */

const AUDIO_ASSETS_REL = 'game-client/public/assets/audio';
const AUDIO_FILE_MAX_BYTES = 32 * 1024 * 1024;
const AUDIO_MANIFEST_MAX_FILES = 200_000;
const audioTreeCache = new Map();
const audioTreeInflight = new Map();

async function runGitBuffer(repoDir, args, { signal = null, timeout = GIT_TIMEOUT_MS, maxBuffer = 40 * 1024 * 1024 } = {}) {
  throwIfAborted(signal);
  const fullArgs = repoDir ? ['-C', repoDir, ...args] : [...args];
  try {
    const res = await runGitProcess(fullArgs, { timeout, signal, isolated: false, maxBuffer, binary: true });
    if (!res.ok) throw new Error('git cat-file failed');
    return Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? '');
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw abortError();
    throw new Error('git cat-file failed');
  }
}

function safeAudioRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 300 || rel.includes('\\') || rel.startsWith('/')) return false;
  for (let i = 0; i < rel.length; i++) {
    const c = rel.charCodeAt(i);
    if (c < 32 || c === 127) return false;
  }
  return rel.split('/').every((part) => part && part !== '.' && part !== '..');
}

async function loadAudioTree(config, repo, sha) {
  if (!REPO_RE.test(repo) || !SHA_RE.test(sha)) throw new Error('invalid audio revision');
  const info = parseServerRepo(config, repo);
  const key = `${repo}:${sha}`;
  const hit = audioTreeCache.get(key);
  if (hit) return hit;
  if (audioTreeInflight.has(key)) return audioTreeInflight.get(key);
  const job = (async () => {
    const res = await runGit(info.path, ['ls-tree', '-r', '-l', '-z', '--full-tree', sha, '--', AUDIO_ASSETS_REL], { signal: null });
    const files = [];
    const oidSizes = new Map();
    let totalBytes = 0;
    for (const rec of String(res.stdout || '').split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      if (tab < 0) continue;
      // git ls-tree -l 的 size 列固定宽度空格填充，必须用空白正则解析而不是 split(' ')
      const m = /^(\d{6})\s+(\w+)\s+([0-9a-f]{40})\s+(\d+|-)\s*$/.exec(rec.slice(0, tab));
      if (!m || m[2] !== 'blob' || m[4] === '-') continue;
      const oid = m[3].toLowerCase();
      const size = Number(m[4]);
      const full = rec.slice(tab + 1);
      if (!/^[0-9a-f]{40}$/.test(oid) || !Number.isSafeInteger(size) || size < 0 || size > AUDIO_FILE_MAX_BYTES) continue;
      if (!full.startsWith(`${AUDIO_ASSETS_REL}/`)) continue;
      const rel = full.slice(AUDIO_ASSETS_REL.length + 1);
      if (!safeAudioRelPath(rel)) continue;
      if (files.length >= AUDIO_MANIFEST_MAX_FILES) throw new Error('audio manifest exceeds file cap');
      files.push({ path: rel, size, sha1: oid });
      totalBytes += size;
      if (!oidSizes.has(oid)) oidSizes.set(oid, size);
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const entry = { manifest: { sha, totalBytes, files }, oidSizes };
    if (audioTreeCache.size >= 8) audioTreeCache.delete(audioTreeCache.keys().next().value);
    audioTreeCache.set(key, entry);
    return entry;
  })().finally(() => { audioTreeInflight.delete(key); });
  audioTreeInflight.set(key, job);
  return job;
}

export async function audioManifestFor(config, repo, sha) {
  const entry = await loadAudioTree(config, repo, sha.toLowerCase());
  return entry.manifest;
}

export async function audioBlobBuffer(config, repo, sha, oid, { signal = null } = {}) {
  const cleanOid = String(oid || '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(cleanOid) || !SHA_RE.test(String(sha || ''))) return null;
  const info = parseServerRepo(config, repo);
  const entry = await loadAudioTree(config, repo, String(sha).toLowerCase());
  const expectedSize = entry.oidSizes.get(cleanOid);
  if (expectedSize === undefined) return null; // 只放行该 commit 音频目录内出现过的 blob，绝不任意读 git 对象
  const buf = await runGitBuffer(info.path, ['cat-file', 'blob', cleanOid], { signal });
  if (buf.length !== expectedSize) throw new Error('audio blob size mismatch');
  return buf;
}

export const AUDIO_PACK_MAX_OIDS = 256;
const AUDIO_PACK_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

/**
 * 批量音频包白名单校验：所有 oid 必须属于该 commit 音频目录树；去重后返回 [{ oid, size }]。
 * 任一 oid 不在音频树内、超数量或超单批总字节上限时返回 null（路由层据此返回 400，绝不启动 git 子进程）。
 */
export async function audioBlobPackItems(config, repo, sha, oids) {
  const cleanSha = String(sha || '').toLowerCase();
  if (!REPO_RE.test(String(repo || '')) || !SHA_RE.test(cleanSha)) return null;
  if (!Array.isArray(oids) || oids.length < 1 || oids.length > AUDIO_PACK_MAX_OIDS) return null;
  const entry = await loadAudioTree(config, repo, cleanSha);
  const seen = new Set();
  const items = [];
  let total = 0;
  for (const raw of oids) {
    if (typeof raw !== 'string' || !/^[0-9a-fA-F]{40}$/.test(raw)) return null;
    const oid = raw.toLowerCase();
    if (seen.has(oid)) continue;
    const size = entry.oidSizes.get(oid);
    if (size === undefined) return null; // 白名单外对象（例如源码或非音频 blob）直接整批拒绝
    seen.add(oid);
    items.push({ oid, size });
    total += size;
    if (total > AUDIO_PACK_MAX_TOTAL_BYTES) return null;
  }
  return items.length ? items : null;
}

/**
 * 单批一次 `git cat-file --batch` 持久进程流式读取多个 blob，产出紧凑二进制帧序列：
 *   [4 字节 LE JSON 头长度][JSON {"oid","size"}][size 字节原始内容]
 * 严格按 stdin->stdout 一问一答推进（无管道写满死锁），退出/报错/中止时在 finally 里杀掉子进程，绝不残留孤儿 git。
 */
export async function* audioBlobPackFrames(config, repo, sha, items, { signal = null } = {}) {
  throwIfAborted(signal);
  if (!Array.isArray(items) || !items.length || items.length > AUDIO_PACK_MAX_OIDS) throw new Error('invalid audio pack items');
  const info = parseServerRepo(config, repo);
  const child = spawn(gitBinary(), ['-C', info.path, 'cat-file', '--batch'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: gitEnv({ isolated: false }),
  });
  child.stderr.on('data', () => {}); // 持续排空 stderr，防止管道缓冲写满
  child.on('error', (err) => {
    try { child.stdout.destroy(err); } catch { /* ignore */ }
    try { child.stdin.destroy(); } catch { /* ignore */ }
  });
  const onAbort = () => {
    try { child.stdin.destroy(); } catch { /* ignore */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  const it = child.stdout[Symbol.asyncIterator]();
  let buf = Buffer.alloc(0);
  let pos = 0;

  const ensure = async (n) => {
    while (buf.length - pos < n) {
      throwIfAborted(signal);
      const { value, done } = await it.next();
      if (done) throw new Error('audio pack git cat-file closed early');
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      if (!chunk.length) continue;
      buf = pos >= buf.length ? chunk : Buffer.concat([buf.subarray(pos), chunk]);
      pos = 0;
    }
  };
  const readLine = async () => {
    for (;;) {
      const nl = buf.indexOf(10, pos);
      if (nl >= 0) {
        if (nl - pos > 256) throw new Error('audio pack cat-file header too long');
        const line = buf.toString('utf8', pos, nl).replace(/\r$/, '');
        pos = nl + 1;
        return line;
      }
      await ensure((buf.length - pos) + 1);
    }
  };
  const readExact = async (n) => {
    await ensure(n);
    const out = Buffer.from(buf.subarray(pos, pos + n));
    pos += n;
    if (pos >= buf.length) { buf = Buffer.alloc(0); pos = 0; }
    return out;
  };

  try {
    for (const item of items) {
      throwIfAborted(signal);
      if (!child.stdin.write(item.oid + '\n')) {
        await new Promise((resolve, reject) => {
          const cleanup = () => { child.stdin.off('drain', onDrain); child.stdin.off('error', onErr); };
          const onDrain = () => { cleanup(); resolve(); };
          const onErr = (e) => { cleanup(); reject(e); };
          child.stdin.once('drain', onDrain);
          child.stdin.once('error', onErr);
        });
      }
      const line = await readLine();
      const m = /^([0-9a-f]{40}) blob (\d+)$/.exec(line);
      if (!m || m[1] !== item.oid || Number(m[2]) !== item.size || item.size > AUDIO_FILE_MAX_BYTES) {
        throw new Error('audio pack cat-file header mismatch');
      }
      const data = await readExact(item.size);
      const lf = await readExact(1);
      if (lf[0] !== 10) throw new Error('audio pack cat-file missing frame separator');
      const header = Buffer.from(JSON.stringify({ oid: item.oid, size: item.size }), 'utf8');
      const frame = Buffer.allocUnsafe(4 + header.length + data.length);
      frame.writeUInt32LE(header.length, 0);
      header.copy(frame, 4);
      data.copy(frame, 4 + header.length);
      yield frame;
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    try { child.stdin.end(); } catch { /* ignore */ }
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    try { child.stdout.destroy(); } catch { /* ignore */ }
    try { child.stderr.destroy(); } catch { /* ignore */ }
  }
}

function ensureAudioLink(checkoutDir, audioTreeDir) {
  if (!audioTreeDir || typeof audioTreeDir !== 'string' || !isAbsolute(audioTreeDir) || hasControl(audioTreeDir)) return;
  const assetsDir = join(checkoutDir, 'game-client', 'public', 'assets');
  mkdirSync(assetsDir, { recursive: true });
  const linkPath = join(assetsDir, 'audio');
  let st = null;
  try { st = lstatSync(linkPath); } catch { st = null; }
  if (st) {
    if (st.isSymbolicLink()) {
      try { if (resolve(readlinkSync(linkPath)) === resolve(audioTreeDir)) return; } catch { /* 重建 */ }
      unlinkLink(linkPath);
    } else if (st.isDirectory()) {
      removeOwnedTree(linkPath, checkoutDir);
    } else {
      unlinkSync(linkPath);
    }
  }
  symlinkSync(audioTreeDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

async function checkoutHasAudioTree(staging, sha, signal) {
  const res = await runGit(staging, ['ls-tree', sha, '--', AUDIO_ASSETS_REL], { isolated: true, allowFailure: true, signal });
  return res.ok && /^040000 tree [0-9a-f]{40}\t/.test(String(res.stdout || '').trim());
}

/* ────────────────────────── client: bundle/prepare ────────────────────────── */

function redact(text, token) {
  let value = String(text ?? '');
  if (token) value = value.split(token).join('[redacted]');
  return value.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]').replace(/\s+/g, ' ').trim();
}

function errorDetail(text, token) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  let detail = '';
  try {
    const parsed = JSON.parse(raw);
    if (isRecord(parsed)) {
      const code = typeof parsed.code === 'string' || typeof parsed.code === 'number' ? String(parsed.code) : '';
      const message = typeof parsed.error === 'string' ? parsed.error : (isRecord(parsed.error) && typeof parsed.error.message === 'string' ? parsed.error.message : '');
      detail = [code, message].filter(Boolean).join(' ');
    }
  } catch { detail = raw; }
  return redact(detail, token).slice(0, 200);
}

async function readLimitedBody(response, maxBytes) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function downloadBundleToFile({ urlInfo, token, repo, sha, base, destPath, signal }) {
  await mkdir(dirname(destPath), { recursive: true });
  const tmpPath = join(dirname(destPath), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}.bundle`);
  const encodedRepo = encodeURIComponent(repo);
  const query = base ? `?base=${base}` : '';
  const target = `${urlInfo.base}/v1/bundle/${encodedRepo}/${sha}${query}`;
  const parsed = new URL(target);
  if (parsed.origin !== urlInfo.origin) throw new Error('bundle request origin mismatch');
  throwIfAborted(signal);
  withLoopbackNoProxy(process.env);

  let response;
  try {
    response = await fetch(parsed, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/octet-stream' },
      redirect: 'manual',
      signal: signal ?? undefined,
    });
  } catch (error) {
    if (signal?.aborted) throw abortError();
    const rawCode = String(error?.cause?.code ?? error?.code ?? error?.name ?? 'NETWORK_ERROR');
    const code = rawCode.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64) || 'NETWORK_ERROR';
    throw new Error(`bundle request failed (type=network, code=${code})`);
  }
  if (response.status >= 300 && response.status < 400) {
    try { await response.body?.cancel(); } catch { /* ignore */ }
    throw new BundleHttpError(response.status, 'redirect refused');
  }
  if (response.status !== 200) {
    let detail = '';
    try { detail = errorDetail(await readLimitedBody(response, HTTP_ERROR_LIMIT), token); } catch { /* ignore */ }
    throw new BundleHttpError(response.status, detail);
  }
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_BUNDLE_BYTES) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      throw new Error('bundle response too large or invalid content length');
    }
  }
  if (!response.body) throw new Error('bundle response has no body');

  let handle = null;
  let handleClosed = false;
  const closeHandle = async () => {
    if (handleClosed || !handle) return;
    handleClosed = true;
    try { await handle.close(); } catch { /* ignore */ }
  };
  try {
    handle = await open(tmpPath, 'wx');
    const reader = response.body.getReader();
    let total = 0;
    try {
      for (;;) {
        throwIfAborted(signal);
        let chunk;
        try {
          chunk = await reader.read();
        } catch (error) {
          if (signal?.aborted) throw abortError();
          const rawCode = String(error?.cause?.code ?? error?.code ?? error?.name ?? 'NETWORK_ERROR');
          const code = rawCode.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64) || 'NETWORK_ERROR';
          throw new Error(`bundle download failed (stage=body, type=network, bytes=${total}, code=${code})`);
        }
        if (chunk.done) break;
        const value = chunk.value;
        if (!value?.byteLength) continue;
        total += value.byteLength;
        if (total > MAX_BUNDLE_BYTES) throw new Error('bundle too large');
        const buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
          if (!bytesWritten) throw new Error('bundle write failed');
          offset += bytesWritten;
        }
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    await closeHandle();
    throwIfAborted(signal);
    let heads = await hubBundleHead(tmpPath, repo, sha, signal) ?? await listBundleHeads(tmpPath, { signal, bytes: total });
    if (!heads.some((head) => head.sha === sha)) throw missingCommitError(sha, total, 0);
    throwIfAborted(signal);
    try {
      renameSync(tmpPath, destPath);
    } catch (error) {
      if (existsSync(destPath)) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
        const existing = await listBundleHeads(destPath, { signal }).catch(() => []);
        if (!existing.some((head) => head.sha === sha)) throw error;
        heads = existing;
      } else {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
        throw error;
      }
    }
    return { path: destPath, heads };
  } catch (error) {
    await closeHandle();
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw abortError();
    throw error;
  }
}

async function cachedBundle(path, repo, sha, signal) {
  if (!existsSync(path)) return null;
  try {
    const heads = await hubBundleHead(path, repo, sha, signal) ?? await listBundleHeads(path, { signal });
    if (heads.some(head => head.sha === sha)) return { path, heads };
  } catch (error) {
    if (signal?.aborted) throw abortError();
    // Slow disks and transient access errors do not invalidate a known cache file.
    if (!(error instanceof BundleHeadError && error.invalidContent)) throw error;
  }
  try { unlinkSync(path); } catch { /* A concurrent checkout may have replaced it. */ }
  return null;
}

async function ensureBundle({ cfg, repo, sha, base, signal }) {
  const dir = bundleCacheDir(cfg, repo);
  await mkdir(dir, { recursive: true });
  const fullPath = join(dir, bundleFileName(sha, null));
  const fullBundle = await cachedBundle(fullPath, repo, sha, signal);
  if (fullBundle) return fullBundle;
  if (base) {
    const basePath = join(dir, bundleFileName(sha, base));
    const baseBundle = await cachedBundle(basePath, repo, sha, signal);
    if (baseBundle) return baseBundle;
    try {
      return await downloadBundleToFile({ urlInfo: cfg.urlInfo, token: cfg.token, repo, sha, base, destPath: basePath, signal });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw abortError();
      // 种子仓库 HEAD 可能不是目标分支祖先后端会拒绝增量基准（服务端统一映射为 500）；改取完整包。
      // HTTP 200 但包头无效或缺少目标提交属于确定的坏包，同样只回退一次完整包；取消/超时/权限/网络异常直接抛出。
      const fallbackHttp = error instanceof BundleHttpError && [400, 409, 422, 500].includes(error.status);
      const fallbackContent = error instanceof BundleHeadError && error.invalidContent;
      if (!fallbackHttp && !fallbackContent) throw error;
    }
  }
  return downloadBundleToFile({ urlInfo: cfg.urlInfo, token: cfg.token, repo, sha, base: null, destPath: fullPath, signal });
}

async function inspectSeed(seedPath, signal) {
  throwIfAborted(signal);
  let st;
  try { st = statSync(seedPath); } catch { return { isGit: false, objectsDir: null }; }
  if (!st.isDirectory()) throw new Error('seed repository path is not a directory');
  const gitDir = await runGit(seedPath, ['rev-parse', '--git-dir'], { allowFailure: true, signal, timeout: 30_000 });
  if (!gitDir.ok) return { isGit: false, objectsDir: null };
  const objects = await runGit(seedPath, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], { allowFailure: true, signal, timeout: 30_000 });
  if (!objects.ok) return { isGit: false, objectsDir: null };
  let objectsDir = objects.stdout.trim();
  if (!objectsDir) return { isGit: false, objectsDir: null };
  if (!isAbsolute(objectsDir)) objectsDir = resolve(seedPath, objectsDir);
  try { if (!statSync(objectsDir).isDirectory()) return { isGit: false, objectsDir: null }; } catch { return { isGit: false, objectsDir: null }; }
  return { isGit: true, objectsDir };
}

async function seedHasCommit(seedPath, sha, signal) {
  const res = await runGit(seedPath, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { allowFailure: true, signal, timeout: 30_000 });
  return res.ok && res.stdout.trim() === sha;
}

async function seedHeadCommit(seedPath, signal) {
  const res = await runGit(seedPath, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFailure: true, signal, timeout: 30_000 });
  if (!res.ok) return null;
  const sha = res.stdout.trim();
  return SHA_RE.test(sha) ? sha : null;
}

function verifyOfferFile(cwd, offer) {
  if (FIXED_TOKENS[offer.kind] === offer.file) return;
  if (offer.profile !== 'xiaowang' && offer.profile !== 'node') return;
  const root = resolve(cwd);
  const target = resolve(root, offer.file);
  if (!isWithin(root, target)) throw new Error('test file escapes checkout');
  let st;
  try { st = lstatSync(target); } catch { throw new Error('test file missing from checkout'); }
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('test file is not a regular file');
  let realRoot;
  let realTarget;
  try { realRoot = realpathSync(root); realTarget = realpathSync(target); } catch { throw new Error('test file missing from checkout'); }
  const rel = relative(realRoot, realTarget);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('test file escapes checkout');
}

async function checkoutMatches(checkoutDir, offer, signal) {
  throwIfAborted(signal);
  let st;
  try { st = lstatSync(checkoutDir); } catch { return false; }
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  try { if (!lstatSync(join(checkoutDir, '.git')).isDirectory()) return false; } catch { return false; }
  // TestHub only creates detached checkouts. Check the exact HEAD without spawning Git per group.
  try {
    const head = join(checkoutDir, '.git', 'HEAD');
    if (!lstatSync(head).isFile() || readFileSync(head, 'utf8').trim() !== offer.sha) return false;
  } catch { return false; }
  try { verifyOfferFile(checkoutDir, offer); } catch { return false; }
  return true;
}

function unlinkLink(path) {
  try { unlinkSync(path); } catch (error) {
    if (error?.code === 'ENOENT') return;
    try { rmdirSync(path); } catch (fallbackError) {
      if (fallbackError?.code !== 'ENOENT') throw fallbackError;
    }
  }
}

const waitDeleteRetryMs = (ms) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 忽略退避异常 */ }
};

/**
 * 删除普通文件（调用方须已确认非符号链接/非目录）：Windows 上 git pack/.idx 常带只读位，裸 unlinkSync 会抛 EPERM；
 * 遇 EPERM/EACCES 先 chmod 0o666 去只读位，并对瞬时句柄占用（EPERM/EACCES/EBUSY）做有限短退避重试。
 */
export function unlinkWithRetry(target, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try { unlinkSync(target); return true; } catch (error) {
      if (error?.code === 'ENOENT') return false;
      const code = error?.code;
      const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!retryable || i === attempts - 1) throw error;
      if (code === 'EPERM' || code === 'EACCES') {
        try { chmodSync(target, 0o666); } catch { /* 被占用时下一轮再试 */ }
      }
      waitDeleteRetryMs(40 * (i + 1));
    }
  }
  return false;
}

/** rmdir 有限短退避重试（Windows 子项句柄延迟释放导致目录短暂 EPERM/EBUSY/ENOTEMPTY） */
function rmdirWithRetry(target, attempts = 6) {
  for (let i = 0; i < attempts; i += 1) {
    try { rmdirSync(target); return; } catch (error) {
      if (error?.code === 'ENOENT') return;
      const code = error?.code;
      const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'ENOTEMPTY';
      if (!retryable || i === attempts - 1) throw error;
      waitDeleteRetryMs(50 * (i + 1));
    }
  }
}

function removeOwnedTree(target, root) {
  if (!isWithin(root, target)) throw new Error('refusing to remove path outside cache dir');
  let st;
  try { st = lstatSync(target); } catch (error) { if (error?.code === 'ENOENT') return; throw error; }
  if (st.isSymbolicLink()) { unlinkLink(target); return; }
  if (!st.isDirectory()) {
    unlinkWithRetry(target);
    return;
  }
  for (const name of readdirSync(target)) {
    const child = join(target, name);
    let childStat;
    try { childStat = lstatSync(child); } catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
    if (childStat.isSymbolicLink()) unlinkLink(child);
    else if (childStat.isDirectory()) removeOwnedTree(child, root);
    else unlinkWithRetry(child);
  }
  rmdirWithRetry(target);
}

function lockEntriesOf(dir) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const names = [];
  for (const entry of entries) {
    if (!LOCK_FILE_NAMES.has(entry.name) || !entry.isFile()) continue;
    names.push(entry.name);
  }
  return names.sort();
}

function lockFilesEqual(checkoutDir, seedDir) {
  const left = lockEntriesOf(checkoutDir);
  const right = lockEntriesOf(seedDir);
  if (!left || !right || left.length === 0 || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
    const a = join(checkoutDir, left[index]);
    const b = join(seedDir, right[index]);
    let sa;
    let sb;
    try { sa = statSync(a); sb = statSync(b); } catch { return false; }
    if (!sa.isFile() || !sb.isFile() || sb.size > LOCK_FILE_MAX_BYTES || sa.size > LOCK_FILE_MAX_BYTES) return false;
    let ba;
    let bb;
    try { ba = readFileSync(a); bb = readFileSync(b); } catch { return false; }
    if (!ba.equals(bb) && (left[index] === 'bun.lockb' ||
        ba.toString('utf8').replace(/\r\n/g, '\n') !== bb.toString('utf8').replace(/\r\n/g, '\n'))) return false;
  }
  return true;
}

// Cache the directory list for immutable SHA checkouts. Recheck the locks before linking.
const lockDirs = new Map();
function findLockDirs(root) {
  if (lockDirs.has(root)) return lockDirs.get(root);
  const result = [];
  const queue = [{ rel: '', depth: 0 }];
  while (queue.length) {
    const { rel, depth } = queue.shift();
    const dir = rel ? join(root, rel) : root;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    if (entries.some((entry) => LOCK_FILE_NAMES.has(entry.name))) result.push(rel);
    if (depth >= 2) continue;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.')) continue;
      queue.push({ rel: rel ? join(rel, entry.name) : entry.name, depth: depth + 1 });
    }
  }
  if (lockDirs.size >= 16) lockDirs.delete(lockDirs.keys().next().value);
  lockDirs.set(root, result);
  return result;
}

async function linkNodeModules({ checkoutDir, seedPath, signal }) {
  if (!seedPath) return;
  let seedStat;
  try { seedStat = statSync(seedPath); } catch { return; }
  if (!seedStat.isDirectory()) return;
  for (const rel of findLockDirs(checkoutDir)) {
    throwIfAborted(signal);
    const targetDir = rel ? join(checkoutDir, rel) : checkoutDir;
    const sourceDir = rel ? join(seedPath, rel) : seedPath;
    if (resolve(sourceDir) === resolve(targetDir)) continue;
    let sourceStat;
    try { sourceStat = statSync(sourceDir); } catch { continue; }
    if (!sourceStat.isDirectory()) continue;
    if (!lockFilesEqual(targetDir, sourceDir)) continue;
    const sourceModules = join(sourceDir, 'node_modules');
    let modulesStat;
    try { modulesStat = statSync(sourceModules); } catch { continue; }
    if (!modulesStat.isDirectory()) continue;
    const linkPath = join(targetDir, 'node_modules');
    try { lstatSync(linkPath); continue; } catch (error) { if (error?.code !== 'ENOENT') continue; }
    try {
      symlinkSync(sourceModules, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      throw new Error(`cannot reuse node_modules (${String(error?.code ?? 'link failed')})`);
    }
  }
}

async function materializeCheckout({ cfg, offer, seedPath, seed, bundle, finalPath, signal, audioTreeDir = null }) {
  const dir = cfg.dir;
  const tmpRoot = join(dir, 'tmp');
  mkdirSync(tmpRoot, { recursive: true });
  const staging = await mkdtemp(join(tmpRoot, `${offer.repo}-${offer.sha.slice(0, 12)}-`));
  let stagingMoved = false;
  try {
    throwIfAborted(signal);
    await runGit(staging, ['init', '--quiet'], { isolated: true, signal });
    if (seed.isGit) {
      const infoDir = join(staging, '.git', 'objects', 'info');
      mkdirSync(infoDir, { recursive: true });
      writeFileSync(join(infoDir, 'alternates'), `${seed.objectsDir.replaceAll('\\', '/')}\n`, 'utf8');
    }
    if (bundle) {
      // Reuse the heads already read during acquisition. Git still checks the pack and pinned SHA below.
      const { path: bundlePath, heads } = bundle;
      const matches = heads.filter((head) => head.sha === offer.sha);
      if (!matches.length) throw missingCommitError(offer.sha, bundleFileSize(bundlePath), 0);
      const chosen = matches.find((head) => head.ref !== 'HEAD') ?? matches[0];
      const ref = validateBundleRef(chosen.ref);
      // The bundle transport checks prerequisites when fetching. Check the incoming objects
      // in that same Git process instead of reopening the file in a separate verify process.
      await runGit(staging, [
        '-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head',
        '--no-auto-maintenance', bundlePath, `${ref}:refs/xw-testhub/checkout`,
      ], { isolated: true, signal });
      const fetched = await runGit(staging, ['rev-parse', '--verify', '--quiet', `${offer.sha}^{commit}`], { isolated: true, allowFailure: true, signal });
      if (!fetched.ok || fetched.stdout.trim() !== offer.sha) throw new Error('bundle did not provide requested commit');
    } else {
      const present = await runGit(staging, ['rev-parse', '--verify', '--quiet', `${offer.sha}^{commit}`], { isolated: true, allowFailure: true, signal });
      if (!present.ok || present.stdout.trim() !== offer.sha) throw new Error('seed repository does not contain requested commit');
    }
    throwIfAborted(signal);
    let linkAudio = false;
    if (audioTreeDir && offer.repo === 'xiaowang' && (await checkoutHasAudioTree(staging, offer.sha, signal))) {
      // sparse 非 cone 模式排除音频目录：git checkout 不再把 2 万+ 音频文件逐个写盘，稍后由 junction 指向整机共享缓存
      const infoDir = join(staging, '.git', 'info');
      mkdirSync(infoDir, { recursive: true });
      writeFileSync(join(infoDir, 'sparse-checkout'), `/*\n!/${AUDIO_ASSETS_REL}/\n`, 'utf8');
      await runGit(staging, ['config', 'core.sparseCheckout', 'true'], { isolated: true, signal });
      await runGit(staging, ['config', 'core.sparseCheckoutCone', 'false'], { isolated: true, signal });
      linkAudio = true;
    }
    await runGit(staging, ['checkout', '--quiet', '--detach', '--force', offer.sha], { isolated: true, signal });
    if (linkAudio) ensureAudioLink(staging, audioTreeDir);
    const head = (await runGit(staging, ['rev-parse', 'HEAD'], { isolated: true, signal })).stdout.trim();
    if (head !== offer.sha) throw new Error('checkout HEAD does not match requested commit');
    verifyOfferFile(staging, offer);
    await linkNodeModules({ checkoutDir: staging, seedPath, signal });
    throwIfAborted(signal);
    mkdirSync(dirname(finalPath), { recursive: true });
    if (existsSync(finalPath)) {
      if (!(await checkoutMatches(finalPath, offer, signal))) {
        throwIfAborted(signal);
        throw new Error('unexpected checkout state, preserve for inspection');
      }
    }
    if (!existsSync(finalPath)) {
      try {
        renameSync(staging, finalPath);
        stagingMoved = true;
        if (lockDirs.has(staging)) { lockDirs.set(finalPath,lockDirs.get(staging)); lockDirs.delete(staging); }
      } catch (error) {
        if (!(existsSync(finalPath) && await checkoutMatches(finalPath, offer, signal))) throw error;
      }
    }
    throwIfAborted(signal);
    return finalPath;
  } finally {
    if (!stagingMoved) {
      try { removeOwnedTree(staging, dir); } catch { /* 清理失败不掩盖主错误 */ }
    }
  }
}

/** 专用种子刷新经 Hub 下载 git bundle（与 slot 检出同一 parseClientConfig + ensureBundle 通道，含增量失败回退完整包） */
export async function ensureSeedBundle({ config, repo, sha, base = null, signal = null } = {}) {
  const cfg = parseClientConfig(config);
  return ensureBundle({ cfg, repo, sha: String(sha || '').toLowerCase(), base: base || null, signal });
}

export async function prepare({ config, offer, signal, slotKey, audioTreeDir = null } = {}) {
  const checkedSignal = validateSignal(signal);
  const cfg = parseClientConfig(config);
  if (!isRecord(offer)) throw new Error('offer must be an object');
  if (slotKey !== undefined && (typeof slotKey !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(slotKey))) {
    throw new Error('invalid slotKey');
  }
  const validated = validateOffer(cfg, offer, { requireIdentity: true });
  throwIfAborted(checkedSignal);

  const dir = cfg.dir;
  const finalPath = slotKey
    ? join(dir, 'checkouts', validated.repo, 'slot-' + slotKey)
    : join(dir, 'checkouts', validated.repo, validated.sha);
  if (!isWithin(dir, finalPath)) throw new Error('checkout path escapes cache dir');

  if (existsSync(finalPath)) {
    if (await checkoutMatches(finalPath, validated, checkedSignal)) {
      throwIfAborted(checkedSignal);
      if (audioTreeDir && validated.repo === 'xiaowang') ensureAudioLink(finalPath, audioTreeDir);
      await linkNodeModules({checkoutDir:finalPath,seedPath:cfg.repos[validated.repo].path,signal:checkedSignal});
      return finalPath;
    }
    throwIfAborted(checkedSignal);
    throw new Error('unexpected checkout state, preserve for inspection');
  }

  const seedPath = cfg.repos[validated.repo].path;
  const seed = await inspectSeed(seedPath, checkedSignal);
  let bundle = null;
  if (validated.delivery === 'seed') {
    if (!(seed.isGit && await seedHasCommit(seedPath, validated.sha, checkedSignal))) {
      throw new Error('seed repository does not contain requested commit (delivery=seed)');
    }
  } else if (validated.delivery === 'hub') {
    const base = seed.isGit ? await seedHeadCommit(seedPath, checkedSignal) : null;
    if (base !== validated.sha) {
      bundle = await ensureBundle({ cfg, repo: validated.repo, sha: validated.sha, base, signal: checkedSignal });
    }
  } else if (!(seed.isGit && await seedHasCommit(seedPath, validated.sha, checkedSignal))) {
    const base = seed.isGit ? await seedHeadCommit(seedPath, checkedSignal) : null;
    bundle = await ensureBundle({ cfg, repo: validated.repo, sha: validated.sha, base, signal: checkedSignal });
  }
  return materializeCheckout({
    cfg, offer: validated, seedPath, seed, bundle, finalPath, signal: checkedSignal, audioTreeDir,
  });
}

/**
 * 在 root 内部删除 target（要求 target 严格位于 root 内且不是 root 本身）：
 * 复用 removeOwnedTree 逐层 lstat，只 unlink 符号链接/junction 本身、绝不穿透到目标目录（如种子 node_modules）。
 * 不存在返回 false；删除成功返回 true。
 */
export function removeTreeWithinRoot(root, target) {
  if (typeof root !== 'string' || typeof target !== 'string' || !root || !target) throw new Error('invalid root/target');
  const r = resolve(root), t = resolve(target);
  if (t === r || !isWithin(r, t)) throw new Error('refusing to remove root itself or path outside root');
  try { lstatSync(t); } catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
  removeOwnedTree(t, r);
  return true;
}

/** 删除共享租约下的单个槽位检出目录；先解除 symlink/junction 再递归删除，绝不穿透到种子 node_modules。 */
export function cleanupSlotCheckout({ dir, repo, sha, slotKey } = {}) {
  if (typeof slotKey !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(slotKey)) {
    throw new Error('invalid slotKey');
  }
  const safePart = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256
    && value !== '.' && !value.includes('..') && !/[\\/]/.test(value) && !hasControl(value);
  if (!safePart(repo) || !safePart(sha) || typeof dir !== 'string' || !dir || hasControl(dir)) {
    throw new Error('invalid slot checkout path');
  }
  const checkoutsRoot = resolve(dir, 'checkouts');
  const target = resolve(checkoutsRoot, repo, 'slot-' + slotKey);
  if (basename(target) !== 'slot-' + slotKey || !isWithin(resolve(checkoutsRoot, repo), target)) {
    throw new Error('slot checkout path escapes cache dir');
  }
  let st;
  try { st = lstatSync(target); } catch (error) {
    if (error?.code === 'ENOENT') return { removed: false };
    throw error;
  }
  if (st.isSymbolicLink()) throw new Error('refusing to remove symlink slot checkout');

  const unlinkIfLink = (p) => {
    let entryStat;
    try { entryStat = lstatSync(p); } catch { return; }
    if (entryStat.isSymbolicLink()) unlinkLink(p);
  };
  try {
    for (const name of readdirSync(target)) unlinkIfLink(join(target, name));
  } catch { /* 目录可能已被并发清理 */ }
  const modulesDir = join(target, 'node_modules');
  let modulesStat = null;
  try { modulesStat = lstatSync(modulesDir); } catch { /* 不存在 */ }
  if (modulesStat) {
    if (modulesStat.isSymbolicLink()) {
      unlinkLink(modulesDir);
    } else if (modulesStat.isDirectory()) {
      try {
        for (const name of readdirSync(modulesDir)) unlinkIfLink(join(modulesDir, name));
      } catch { /* 尽力解除链接 */ }
    }
  }
  try { unlinkIfLink(join(target, 'game-client', 'public', 'assets', 'audio')); } catch { /* ignore */ }
  rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  return { removed: true };
}

/* ────────────────────────── client: command policy ────────────────────────── */

function windowsCmdInvocation(exePath, args) {
  if (typeof exePath !== 'string' || !exePath || /[\x00-\x1f\x7f"%!]/.test(exePath)) {
    throw new Error('unsupported Maven/Gradle executable path');
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || !/^[A-Za-z0-9_.$=+:/\\-]+$/.test(arg)) {
      throw new Error('unsupported Maven/Gradle argument');
    }
  }
  const candidates = [process.env.ComSpec, process.env.COMSPEC];
  const comspec = candidates.find((value) => typeof value === 'string' && value && !hasControl(value)) ?? 'cmd.exe';
  const line = `"${exePath}"${args.length ? ` ${args.join(' ')}` : ''}`;
  return { exe: comspec, args: ['/d', '/s', '/c', `"${line}"`] };
}

function findTrustedTool(kind, cwd, config) {
  const names = process.platform === 'win32'
    ? (kind === 'maven' ? ['mvn.cmd', 'mvn.bat'] : ['gradle.bat', 'gradle.cmd'])
    : (kind === 'maven' ? ['mvn'] : ['gradle']);
  const forbiddenRoots = [];
  if (typeof cwd === 'string' && cwd) forbiddenRoots.push(resolve(cwd));
  if (isRecord(config) && isRecord(config.repos)) {
    for (const entry of Object.values(config.repos)) {
      if (isRecord(entry) && typeof entry.path === 'string' && entry.path && !hasControl(entry.path)) {
        try { forbiddenRoots.push(resolve(entry.path)); } catch { /* ignore invalid unused entry */ }
      }
    }
  }
  const pathValue = process.env.PATH ?? process.env.Path ?? process.env.path ?? '';
  for (const rawDir of String(pathValue).split(delimiter)) {
    if (!rawDir || !isAbsolute(rawDir)) continue;
    let dir;
    try { dir = resolve(rawDir); } catch { continue; }
    if (forbiddenRoots.some((root) => isInsideOrEqual(root, dir))) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      let st;
      try { st = statSync(candidate); } catch { continue; }
      if (!st.isFile()) continue;
      let real;
      try { real = realpathSync(candidate); } catch { real = resolve(candidate); }
      if (forbiddenRoots.some((root) => isInsideOrEqual(root, real))) continue;
      return real;
    }
  }
  throw new Error(`${kind === 'maven' ? 'Maven' : 'Gradle'} executable not found on trusted PATH`);
}

export function commandFor({ config, offer, cwd } = {}) {
  if (!isRecord(config)) throw new Error('config must be an object');
  if (typeof cwd !== 'string' || !cwd || cwd.length > 4096 || hasControl(cwd)) throw new Error('invalid cwd');
  const validated = validateOffer(config, offer, { requireIdentity: false });
  const root = resolve(cwd);

  if (validated.profile === 'xiaowang') {
    return domainCommand({cwd:root,offer:{kind:validated.kind,files:offer.files ?? [validated.file]}});
  }
  if (validated.profile === 'node') {
    return { exe: process.execPath, args: ['--test', validated.file] };
  }

  const javaKind = validated.profile;
  const toolPath = findTrustedTool(javaKind, root, config);
  const args = javaKind === 'maven'
    ? ['-B', '-ntp', `-Dtest=${validated.file}`, 'test']
    : ['test', '--tests', validated.file];
  if (process.platform === 'win32') return windowsCmdInvocation(toolPath, args);
  return { exe: toolPath, args };
}
