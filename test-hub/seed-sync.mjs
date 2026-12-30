/**
 * TestHub 专用种子刷新：共享纯规则、本地种子摘要与 TestAgent 侧安全执行器（Node 24 ESM，零第三方依赖）。
 *
 * 定位与边界（与 checkout.mjs 的 slot 检出明确区分）：
 * - slot 检出只读复用种子 node_modules；本模块只负责维护「专用种子仓库」自身的 git 工作树与 node_modules；
 * - 指令通过现有 /v1/agent/health ACK 的 seedSync 字段下发（不新增 Socket.IO 控制事件），文件经现有 /v1/bundle/ 下载；
 * - 执行只由 TestAgent 侧执行，本文件绝不 import Hub 专属模块（符合 testhub-architecture.test.mjs D4 约束）。
 *
 * 安全红线（在 TestAgent 本地强制执行，绝不信任远端文本绕过）：
 * 1. 只接受「分离 HEAD（detached）」的种子 checkout：凡处于具名分支（如 youfan-pc 活主检出 D:\projs\xiaowang 的 main）一律拒绝；
 * 2. 拒绝覆盖任何已跟踪文件本地修改（git status --porcelain --untracked-files=no 必须为空，git 异常时按 dirty 失败关闭）；
 * 3. 仅在 TestAgent 本机无在跑任务（isBusy() === false）时执行，git checkout 前二次确认仍空闲且仍干净；
 * 4. git checkout 不带 --force；git 对象经 Hub 下发授权的 bundle 拉取，绝不使用种子仓可能已失效的 origin 远端；
 * 5. 仅当某子工程 lockfile 哈希变化（CRLF 归一后）、node_modules 缺失或显式 npmCi='always' 时才在该子工程跑 npm ci；
 * 6. 所有结果有界、可 JSON 序列化，不回显 token。
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';
import { runGit, ensureSeedBundle, validateBundleRef } from './checkout.mjs';
import { toolchainEnv } from './toolchain.mjs';

export const SEED_SYNC_REPO_DEFAULT = 'xiaowang';
export const SEED_LOCK_PROJECTS = Object.freeze(['root', 'game-client', 'game-server']);
export const SEED_SYNC_BUNDLE_REF_PREFIX = 'refs/xw-seed-sync/';

const SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const REPO_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const MACHINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_SEED_SYNC_MS = 15 * 60_000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isValidSeedBranch(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 120) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9/_-]*$/.test(value)) return false;
  if (value.includes('..') || value.includes('//') || value.includes('@{') || value.endsWith('/') || value.endsWith('.')) return false;
  return value.split('/').every((seg) => seg && !seg.startsWith('.') && !seg.toLowerCase().endsWith('.lock'));
}

export function normalizeLockText(text) {
  return String(text).replace(/\r\n/g, '\n');
}

export function sha256LockContent(text) {
  return createHash('sha256').update(normalizeLockText(text), 'utf8').digest('hex');
}

/**
 * 计算种子工作区根 / game-client / game-server 的 package-lock.json 哈希（CRLF 归一），
 * 键为 'root'、'game-client'、'game-server'（必须为非空字符串键：Hub handleAgent 的 validateJsonTree 会以 400 拒绝空字符串键）。
 */
export function lockHashesOfDir(dir) {
  const out = {};
  for (const proj of SEED_LOCK_PROJECTS) {
    const rel = proj === 'root' ? '' : proj;
    const file = rel ? join(dir, rel, 'package-lock.json') : join(dir, 'package-lock.json');
    try {
      if (!statSync(file).isFile()) continue;
      out[proj] = sha256LockContent(readFileSync(file, 'utf8'));
    } catch { /* 缺失或不可读则不写该键，前端视为锁缺失 */ }
  }
  return out;
}

function cleanShaOrNull(value) {
  return typeof value === 'string' && SHA_RE.test(value) ? value : null;
}

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.split('').filter((ch) => {
    const c = ch.charCodeAt(0);
    return c >= 32 && c !== 127;
  }).join('').trim().slice(0, maxLen);
}

/** Hub 侧对 TestAgent 上报 seedState 的白名单清洗；非对象返回 null */
export function sanitizeSeedState(raw) {
  if (!isPlainObject(raw)) return null;
  const branch = typeof raw.branch === 'string' && raw.branch && isValidSeedBranch(raw.branch) ? raw.branch : null;
  const lockHashes = {};
  if (isPlainObject(raw.lockHashes)) {
    for (const proj of SEED_LOCK_PROJECTS) {
      const h = raw.lockHashes[proj];
      if (typeof h === 'string' && SHA256_RE.test(h)) lockHashes[proj] = h;
    }
  }
  return {
    head: cleanShaOrNull(raw.head),
    branch,
    detached: raw.detached === true,
    trackedDirty: raw.trackedDirty === true,
    lockHashes,
    inFlight: raw.inFlight === true,
    activeRequestId: typeof raw.activeRequestId === 'string' && REQUEST_ID_RE.test(raw.activeRequestId) ? raw.activeRequestId : null,
  };
}

/** Hub 侧对 TestAgent 上报 seedSyncResult 的白名单清洗；非对象或缺 requestId 返回 null */
export function sanitizeSeedSyncResult(raw) {
  if (!isPlainObject(raw) || typeof raw.requestId !== 'string' || !REQUEST_ID_RE.test(raw.requestId)) return null;
  const npmCiDirs = Array.isArray(raw.npmCiDirs)
    ? raw.npmCiDirs.filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 40).slice(0, 4)
    : [];
  return {
    requestId: raw.requestId,
    at: typeof raw.at === 'string' ? raw.at.slice(0, 40) : new Date().toISOString(),
    ok: raw.ok === true,
    skipped: raw.skipped === true,
    permanent: raw.permanent === true,
    reason: cleanText(raw.reason, 300),
    error: cleanText(raw.error, 600),
    headBefore: cleanShaOrNull(raw.headBefore),
    headAfter: cleanShaOrNull(raw.headAfter),
    npmCiDirs,
    durationMs: Number.isFinite(raw.durationMs) ? Math.max(0, Math.min(86_400_000, Math.round(raw.durationMs))) : 0,
  };
}

/** 校验并归一 Hub 下发的种子刷新指令；不合法抛 Error */
export function validateSeedSyncDirective(raw) {
  if (!isPlainObject(raw)) throw new Error('seedSync directive must be an object');
  if (typeof raw.requestId !== 'string' || !REQUEST_ID_RE.test(raw.requestId)) throw new Error('invalid seedSync requestId');
  const repo = raw.repo === undefined || raw.repo === null ? SEED_SYNC_REPO_DEFAULT : raw.repo;
  if (typeof repo !== 'string' || !REPO_ALIAS_RE.test(repo)) throw new Error('invalid seedSync repo');
  if (!isValidSeedBranch(raw.branch)) throw new Error('invalid seedSync branch');
  if (typeof raw.sha !== 'string' || !SHA_RE.test(raw.sha)) throw new Error('invalid seedSync sha');
  const npmCi = raw.npmCi === undefined ? 'auto' : raw.npmCi;
  if (npmCi !== 'auto' && npmCi !== 'always') throw new Error('invalid seedSync npmCi');
  const issuedAt = raw.issuedAt === undefined ? Date.now() : raw.issuedAt;
  if (!Number.isFinite(issuedAt)) throw new Error('invalid seedSync issuedAt');
  return {
    requestId: raw.requestId,
    repo,
    branch: raw.branch,
    sha: raw.sha,
    npmCi,
    force: raw.force === true,
    issuedAt: Math.round(issuedAt),
  };
}

/** 汇总本地种子仓库 git 状态与 lockfile 哈希（只读，不修改任何文件） */
export async function summarizeLocalSeed({ seedPath, runGitFn = runGit } = {}) {
  const base = {
    path: seedPath, isGit: false, head: null, branch: null, detached: false, trackedDirty: true, lockHashes: {},
  };
  try { if (!statSync(seedPath).isDirectory()) return base; } catch { return base; }
  const gitDir = await runGitFn(seedPath, ['rev-parse', '--git-dir'], { allowFailure: true, timeout: 20_000 });
  if (!gitDir || !gitDir.ok) return base;
  const headRes = await runGitFn(seedPath, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { allowFailure: true, timeout: 20_000 });
  const head = headRes && headRes.ok && SHA_RE.test(headRes.stdout.trim()) ? headRes.stdout.trim() : null;
  const symRes = await runGitFn(seedPath, ['symbolic-ref', '-q', '--short', 'HEAD'], { allowFailure: true, timeout: 20_000 });
  const branch = symRes && symRes.ok && symRes.stdout.trim() ? symRes.stdout.trim() : null;
  const detached = !branch;
  const dirtyRes = await runGitFn(seedPath, ['status', '--porcelain', '--untracked-files=no'], { allowFailure: true, timeout: 30_000 });
  const trackedDirty = !(dirtyRes && dirtyRes.ok) || dirtyRes.stdout.trim().length > 0;
  return { ...base, isGit: true, head, branch, detached, trackedDirty, lockHashes: lockHashesOfDir(seedPath) };
}

/**
 * 种子刷新前置安全门：纯函数判定是否允许触碰该种子目录。
 * - 非 git、处于具名分支（如活主检出）、路径过浅或与工作目录相同：permanent=true（Hub 自动策略将其加入 autoExcluded）；
 * - 已跟踪文件有本地改动：返回 retryable（永不覆盖），保持不动。
 */
export function preflightSeedSafety(summary, seedPath, workDir) {
  if (!summary || summary.isGit !== true) {
    return { ok: false, permanent: true, reason: 'seed-not-a-git-repository' };
  }
  const rSeed = resolve(seedPath);
  const rWork = workDir ? resolve(workDir) : null;
  const root = parse(rSeed).root;
  const segs = relative(root, rSeed).split(sep).filter(Boolean);
  if (segs.length < 2 || (rWork && rSeed.toLowerCase() === rWork.toLowerCase())) {
    return { ok: false, permanent: true, reason: 'unsafe-seed-directory-path' };
  }
  if (!summary.detached || summary.branch !== null) {
    return { ok: false, permanent: true, reason: `seed-is-attached-branch:${summary.branch || 'unknown'}（拒绝触碰非分离HEAD检出）` };
  }
  if (summary.trackedDirty) {
    return { ok: false, permanent: false, reason: 'seed-has-tracked-local-modifications' };
  }
  return { ok: true };
}

export function resolveNpmCliPath(env = process.env) {
  const candidates = [];
  if (typeof env.npm_execpath === 'string' && /npm-cli\.js$/i.test(env.npm_execpath)) candidates.push(env.npm_execpath);
  candidates.push(
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(dirname(process.execPath)), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  );
  const pathText = typeof env.PATH === 'string' ? env.PATH : (typeof env.Path === 'string' ? env.Path : '');
  for (const dir of pathText.split(/[;:]/).map((s) => s.trim()).filter(Boolean)) {
    if (dir.includes('"')) continue;
    candidates.push(
      join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      resolve(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    );
  }
  for (const c of candidates) {
    try { if (existsSync(c) && statSync(c).isFile()) return c; } catch { /* continue */ }
  }
  throw new Error('cannot locate npm-cli.js for npm ci');
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => {});
      killer.unref?.();
    } else {
      child.kill('SIGKILL');
    }
  } catch { /* ignore */ }
}

/**
 * 默认 npm ci 执行（异步 spawn，绝不阻塞 TestAgent 事件循环导致心跳/Socket.IO 掉线；经 node 直接跑 npm-cli.js，不经 shell/cmd）。
 * 超时 10 分钟杀进程树；支持外部 AbortSignal 取消；输出只保留末尾 32KB 用于报错摘要。
 */
export function defaultRunNpmCi(projectDir, { signal = null, timeoutMs = 10 * 60_000 } = {}) {
  const npmCli = resolveNpmCliPath(process.env);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [npmCli, 'ci', '--no-audit', '--no-fund'], {
      cwd: projectDir,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...toolchainEnv(process.env), NO_COLOR: '1' },
    });
    let settled = false;
    let timedOut = false;
    let stdoutTail = '';
    let stderrTail = '';
    const appendTail = (prev, chunk) => (prev + chunk.toString('utf8')).slice(-32768);
    child.stdout?.on('data', (chunk) => { stdoutTail = appendTail(stdoutTail, chunk); });
    child.stderr?.on('data', (chunk) => { stderrTail = appendTail(stderrTail, chunk); });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, Math.max(1000, Number(timeoutMs) || 600_000));
    timer.unref?.();
    const onAbort = () => killProcessTree(child);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new Error(`npm ci failed to start: ${error?.message || error}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) return rejectPromise(new Error('npm ci aborted'));
      if (timedOut) return rejectPromise(new Error(`npm ci timed out after ${Math.round(timeoutMs / 1000)}s`));
      if (code !== 0) {
        const tail = (stderrTail || stdoutTail).replace(/\s+/g, ' ').trim().slice(-360);
        return rejectPromise(new Error(`npm ci failed (exit ${code}): ${tail}`));
      }
      resolvePromise({ ok: true });
    });
  });
}

async function gitChecked(runGitFn, repoDir, args, opts = {}) {
  const r = await runGitFn(repoDir, args, { timeout: 60_000, ...opts, allowFailure: true });
  if (!r || !r.ok) {
    const reason = r?.timedOut ? 'timed out' : `exit ${r?.code ?? 'unknown'}`;
    const tail = String(r?.stderr || '').replace(/\s+/g, ' ').trim().slice(-300);
    throw new Error(`git ${args.find((a) => !a.startsWith('-') || a === 'fetch' || a === 'checkout') || args[0]} failed (${reason})${tail ? ': ' + tail : ''}`);
  }
  return r;
}

/** 结果对象公共字段构造（保证全部字段可 JSON 序列化且尺寸有界） */
function makeResultShell(requestId, startedAtMs) {
  return {
    requestId,
    at: new Date(startedAtMs).toISOString(),
    ok: false,
    skipped: false,
    permanent: false,
    reason: '',
    error: '',
    headBefore: null,
    headAfter: null,
    npmCiDirs: [],
    durationMs: 0,
  };
}

/**
 * TestAgent 侧安全执行一次专用种子刷新（所有预期失败均返回结果对象而不抛出；仅输入不合法时在内部也转为失败结果）。
 *
 * deps 可注入（单测/离线验证用）：git（签名同 runGit）、fetchBundle（签名同 ensureSeedBundle）、npmCi(projectDir, opts)、
 * existsSync、now（毫秒时间戳函数）。
 */
export async function executeSeedRefresh({ config, directive: rawDirective, isBusy = null, deps = {} } = {}) {
  const t0 = Date.now();
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const exists = typeof deps.existsSync === 'function' ? deps.existsSync : existsSync;
  const runGitFn = typeof deps.git === 'function' ? deps.git : runGit;
  const fetchBundle = typeof deps.fetchBundle === 'function' ? deps.fetchBundle : ensureSeedBundle;
  const npmCiFn = typeof deps.npmCi === 'function' ? deps.npmCi : defaultRunNpmCi;

  let directive;
  try {
    directive = validateSeedSyncDirective(rawDirective);
  } catch (error) {
    const shell = makeResultShell(isPlainObject(rawDirective) && typeof rawDirective.requestId === 'string' ? rawDirective.requestId.slice(0, 64) : 'invalid0', t0);
    shell.reason = 'invalid-directive';
    shell.error = String(error?.message || error).slice(0, 300);
    shell.durationMs = Math.max(0, now() - t0);
    return shell;
  }

  const ac = new AbortController();
  const budgetTimer = setTimeout(() => { try { ac.abort(); } catch { /* ignore */ } }, MAX_SEED_SYNC_MS);
  budgetTimer.unref?.();
  const res = makeResultShell(directive.requestId, t0);
  const finish = (patch) => {
    Object.assign(res, patch, { durationMs: Math.max(0, now() - t0) });
    return res;
  };

  try {
    const repo = directive.repo;
    if (!isPlainObject(config) || !isPlainObject(config.repos) || !isPlainObject(config.repos[repo]) || typeof config.repos[repo].path !== 'string') {
      return finish({ skipped: true, permanent: true, reason: 'repo-not-configured-on-agent', error: `agent has no repo config for ${repo}` });
    }
    const seedPath = resolve(config.repos[repo].path);
    const workDir = typeof config.dir === 'string' ? config.dir : null;
    const busyNow = () => {
      if (ac.signal.aborted) return true;
      if (shuttingOrBusy(isBusy)) return true;
      return false;
    };

    if (busyNow()) {
      return finish({ skipped: true, permanent: false, reason: 'agent-busy-or-aborted' });
    }

    const summaryBefore = await summarizeLocalSeed({ seedPath, runGitFn });
    res.headBefore = summaryBefore.head;
    res.headAfter = summaryBefore.head;
    const pre = preflightSeedSafety(summaryBefore, seedPath, workDir);
    if (!pre.ok) {
      return finish({ skipped: true, permanent: pre.permanent === true, reason: pre.reason });
    }

    // 1) 确保目标提交在种子对象库（缺失时从 Hub 下载经授权的 bundle 拉入独立命名空间，绝不使用 origin）
    const sha = directive.sha;
    let hasCommit = await runGitFn(seedPath, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { allowFailure: true, timeout: 20_000, signal: ac.signal });
    if (!hasCommit || !hasCommit.ok || hasCommit.stdout.trim() !== sha) {
      const bundleInfo = await fetchBundle({ config, repo, sha, base: summaryBefore.head, signal: ac.signal });
      if (!bundleInfo || typeof bundleInfo.path !== 'string' || !Array.isArray(bundleInfo.heads)) {
        throw new Error('bundle download returned invalid descriptor');
      }
      const matches = bundleInfo.heads.filter((h) => h && h.sha === sha);
      if (!matches.length) throw new Error('bundle does not contain requested commit');
      const chosen = matches.find((h) => h.ref !== 'HEAD') ?? matches[0];
      const ref = validateBundleRef(chosen.ref);
      await gitChecked(runGitFn, seedPath, [
        '-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance',
        bundleInfo.path, `${ref}:${SEED_SYNC_BUNDLE_REF_PREFIX}${sha}`,
      ], { timeout: 240_000, signal: ac.signal });
      const verify = await gitChecked(runGitFn, seedPath, ['rev-parse', '--verify', `${sha}^{commit}`], { timeout: 30_000, signal: ac.signal });
      if (verify.stdout.trim() !== sha) throw new Error('seed fetched commit mismatch');
    }

    // 2) checkout 前二次确认空闲与干净（防并发测试刚启动时被换种子）
    if (busyNow()) {
      return finish({ skipped: true, permanent: false, reason: 'agent-became-busy-before-checkout' });
    }
    const summaryMid = await summarizeLocalSeed({ seedPath, runGitFn });
    const preMid = preflightSeedSafety(summaryMid, seedPath, workDir);
    if (!preMid.ok) {
      return finish({ skipped: true, permanent: preMid.permanent === true, reason: preMid.reason });
    }

    const lockHashesBefore = { ...lockHashesOfDir(seedPath) };
    const headBefore = summaryMid.head;
    if (headBefore !== sha) {
      await gitChecked(runGitFn, seedPath, ['checkout', '--quiet', '--detach', sha], { timeout: 180_000, signal: ac.signal });
    }
    const headRes = await gitChecked(runGitFn, seedPath, ['rev-parse', 'HEAD'], { timeout: 20_000, signal: ac.signal });
    const headAfter = headRes.stdout.trim();
    if (headAfter !== sha) throw new Error('seed HEAD does not match target after checkout');

    // 3) 按子工程 lockfile 哈希变化 / node_modules 缺失决定 npm ci（不全量无谓重装）
    const lockHashesAfter = lockHashesOfDir(seedPath);
    const npmCiDirs = [];
    for (const proj of SEED_LOCK_PROJECTS) {
      const lockHash = lockHashesAfter[proj];
      if (!lockHash) continue; // 该子工程没有 package-lock.json 则跳过
      const projectDir = proj === 'root' ? seedPath : join(seedPath, proj);
      const modulesDir = join(projectDir, 'node_modules');
      const lockChanged = lockHashesBefore[proj] !== lockHash;
      const modulesMissing = !exists(modulesDir);
      if (directive.npmCi === 'always' || lockChanged || modulesMissing) {
        if (busyNow()) {
          return finish({
            ok: false, skipped: false, reason: 'agent-busy-before-npm-ci', headBefore, headAfter, npmCiDirs,
            error: 'agent became busy before npm ci; checkout already at target, retry next idle window',
          });
        }
        await npmCiFn(projectDir, { signal: ac.signal });
        npmCiDirs.push(proj === 'root' ? '.' : proj);
      }
    }

    return finish({
      ok: true, skipped: false, permanent: false,
      reason: headBefore === sha ? 'already-at-target' : (npmCiDirs.length ? 'updated-with-npm-ci' : 'updated-head-only'),
      headBefore, headAfter, npmCiDirs,
    });
  } catch (error) {
    let headAfter = res.headAfter;
    try {
      const cur = await runGitFn(resolve(config?.repos?.[directive?.repo]?.path || ''), ['rev-parse', 'HEAD'], { allowFailure: true, timeout: 10_000 });
      if (cur && cur.ok && SHA_RE.test(cur.stdout.trim())) headAfter = cur.stdout.trim();
    } catch { /* ignore */ }
    return finish({
      ok: false, skipped: false, permanent: false, reason: 'seed-sync-failed',
      error: cleanText(error?.message || String(error), 600), headAfter,
    });
  } finally {
    clearTimeout(budgetTimer);
  }
}

function shuttingOrBusy(fn) {
  if (typeof fn !== 'function') return false;
  try { return Boolean(fn()); } catch { return true; }
}

/** Hub 侧控制器用的 bundle 授权 key 规范化（小写 sha） */
export function bundleGrantKey(machineId, repo, sha) {
  if (typeof machineId !== 'string' || !MACHINE_ID_RE.test(machineId)) return null;
  if (typeof repo !== 'string' || !REPO_ALIAS_RE.test(repo)) return null;
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) return null;
  return `${machineId}\n${repo}\n${sha}`;
}

export function newSeedRequestId() {
  return `ss-${randomBytes(10).toString('hex')}`;
}
