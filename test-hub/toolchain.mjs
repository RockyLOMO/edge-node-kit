/**
 * TestHub 统一 Git / Bash / GNU tar 工具链（Windows 物理机与 Hub 共用；Linux GA 使用固定镜像系统工具链）。
 *
 * 目标（用户 2026-12-26 授权）：统一 TestHub 管理的 git、bash、tar 等工具版本并分发到物理机，
 * 消除各机器 PATH 上 Git 路径不一、bash 缺失或指向 WSL、tar 为 bsdtar 造成的脚本兼容分叉。
 *
 * 安全与工程约束：
 * - 版本与 SHA256 钉死在代码常量（来自官方 git-for-windows/git Release 与 GitHub API digest），下载后先验长度+SHA256 再执行/解压；
 * - 优先从 Hub 内网 HTTPS `/v1/toolchain/windows-git` 拉取（agent Bearer 鉴权），不可达时回退 GitHub 官方 Release CDN；
 * - 解压后用本机进程真实验证 `git --version`、`GNU bash`、`GNU tar`，写标记文件并原子 rename 到版本目录；
 * - 单飞 Promise + 跨进程锁目录（防多进程并发下载/解压同一目录），非 Windows 平台为纯 no-op；
 * - 不修改用户机器的全局 PATH 或系统 Git 安装，只在 TestHub 自身子进程 env 中把统一工具链放到最前。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const GIT_TOOLCHAIN = Object.freeze({
  tag: 'v2.56.1.windows.2',
  gitVersion: '2.56.1.windows.2',
  bashMajor: 'GNU bash',
  assetName: 'PortableGit-2.56.1.2-64-bit.7z.exe',
  sha256: '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391',
  sizeBytes: 69576064,
  url: 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/PortableGit-2.56.1.2-64-bit.7z.exe',
});

const LOCK_STALE_MS = 30 * 60_000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function pathsForRoot(root) {
  return {
    enabled: true,
    root,
    tag: GIT_TOOLCHAIN.tag,
    gitVersion: GIT_TOOLCHAIN.gitVersion,
    git: join(root, 'cmd', 'git.exe'),
    bash: join(root, 'usr', 'bin', 'bash.exe'),
    tar: join(root, 'usr', 'bin', 'tar.exe'),
    pathPrefix: [join(root, 'cmd'), join(root, 'usr', 'bin')],
  };
}

function installedTargetDir(toolchainBaseDir, spec = GIT_TOOLCHAIN) {
  return join(resolve(toolchainBaseDir), `git-${spec.tag}`);
}

/** 已安装且通过校验的工具链目录存在时返回其路径对象，否则返回 null（纯本地磁盘判断，不联网）。 */
export function readInstalledToolchain(toolchainBaseDir, spec = GIT_TOOLCHAIN) {
  if (!toolchainBaseDir || typeof toolchainBaseDir !== 'string') return null;
  const root = installedTargetDir(toolchainBaseDir, spec);
  try {
    const marker = JSON.parse(readFileSync(join(root, '.toolchain-ok.json'), 'utf8'));
    if (marker?.sha256 !== spec.sha256 || marker?.tag !== spec.tag) return null;
  } catch { return null; }
  const p = pathsForRoot(root);
  if (!existsSync(p.git) || !existsSync(p.bash) || !existsSync(p.tar)) return null;
  return p;
}

let active = null;
const inflight = new Map();

export function getActiveToolchain() {
  return active;
}

/** 本地已安装则立即激活（进程启动即可同步使用，不等下载）；返回是否已激活。 */
export function activateInstalledToolchain(toolchainBaseDir, spec = GIT_TOOLCHAIN) {
  const p = readInstalledToolchain(toolchainBaseDir, spec);
  if (!p) return false;
  active = p;
  return true;
}

export function gitBinary() {
  return active ? active.git : 'git';
}

/**
 * 把统一工具链 bin 目录并入子进程 env（大小写不敏感处理 Windows Path/PATH 键，绝不产生重复 PATH 键）。
 * 未激活工具链时原样返回入参引用（零开销，兼容未启用平台与测试）。
 */
export function toolchainEnv(baseEnv) {
  if (!active) return baseEnv;
  const env = baseEnv || {};
  const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path');
  const pathKey = pathKeys[0] || (process.platform === 'win32' ? 'Path' : 'PATH');
  const seen = new Set();
  const parts = [];
  for (const k of pathKeys) {
    for (const entry of String(env[k] || '').split(delimiter).filter(Boolean)) {
      const low = entry.toLowerCase();
      if (!seen.has(low)) { seen.add(low); parts.push(entry); }
    }
  }
  for (const dir of active.pathPrefix.slice().reverse()) {
    if (!parts.some((p) => p.toLowerCase() === dir.toLowerCase())) parts.unshift(dir);
  }
  const next = { ...env, [pathKey]: parts.join(delimiter) };
  for (const k of Object.keys(next)) {
    if (k !== pathKey && k.toLowerCase() === 'path') delete next[k];
  }
  next.SHELL = active.bash;
  next.TESTHUB_GIT_BASH = active.bash;
  next.TESTHUB_GIT_BIN = active.git;
  return next;
}

/** 测试隔离用：清除当前进程已激活的工具链缓存（仅单测调用）。 */
export function resetActiveToolchainForTests() {
  active = null;
  inflight.clear();
}

/** dataDir（如 D:\.runtime\testhub\work）→ 同级 toolchain 目录（D:\.runtime\testhub\toolchain）。 */
export function defaultToolchainDir(dataDir) {
  return join(dirname(resolve(String(dataDir))), 'toolchain');
}

function runLocal(file, args, { timeoutMs = 300_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      rejectPromise(err);
      return;
    }
    let out = '', errOut = '', settled = false, timer = null, flush = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (flush) clearTimeout(flush);
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      if (code === 0) resolvePromise({ stdout: out, stderr: errOut });
      else rejectPromise(new Error(`${file} exit ${code}: ${(errOut || out).trim().slice(0, 300)}`));
    };
    child.stdout.on('data', (d) => { if (out.length < 64 * 1024) out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { if (errOut.length < 64 * 1024) errOut += d.toString('utf8'); });
    child.on('error', (e) => { if (!settled) { settled = true; if (timer) clearTimeout(timer); rejectPromise(e); } });
    child.on('exit', (c) => { flush = setTimeout(() => finish(typeof c === 'number' ? c : 1), 50); });
    child.on('close', (c) => finish(typeof c === 'number' ? c : 1));
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      setTimeout(() => finish(1), 1500).unref?.();
    }, timeoutMs);
    timer.unref?.();
  });
}

async function downloadVerifiedToFile(fetchImpl, url, destPath, { headers = {}, timeoutMs = 600_000, spec = GIT_TOOLCHAIN } = {}) {
  const res = await fetchImpl(url, {
    method: 'GET',
    headers,
    redirect: url.startsWith('https://github.com/') ? 'follow' : 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res || res.status !== 200 || !res.body) {
    throw new Error(`下载工具链失败 HTTP ${res ? res.status : 'no-response'}`);
  }
  const hash = createHash('sha256');
  let bytes = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(b);
      bytes += b.length;
      if (bytes > spec.sizeBytes + 1024 * 1024) cb(new Error('工具链下载体积超限'));
      else cb(null, b);
    },
  });
  const bodyStream = typeof res.body.getReader === 'function' ? Readable.fromWeb(res.body) : res.body;
  try {
    await pipeline(bodyStream, counter, createWriteStream(destPath, { flags: 'w' }));
  } catch (err) {
    try { rmSync(destPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  const digest = hash.digest('hex');
  if (bytes !== spec.sizeBytes || digest !== spec.sha256) {
    try { rmSync(destPath, { force: true }); } catch { /* ignore */ }
    throw new Error(`工具链 SHA256/大小校验不符（bytes=${bytes} sha256=${digest.slice(0, 16)}…），已拒绝使用`);
  }
  return destPath;
}

async function extractAndVerify(archivePath, stagingDir, spec = GIT_TOOLCHAIN) {
  mkdirSync(stagingDir, { recursive: true });
  try {
    await runLocal(archivePath, ['-y', `-o${stagingDir}`], { timeoutMs: 300_000 });
  } catch (sfxErr) {
    // 兜底：本机有 7z 时用 7z 解压同一已验哈希包
    try {
      await runLocal('7z', ['x', '-y', `-o${stagingDir}`, archivePath], { timeoutMs: 300_000 });
    } catch {
      throw sfxErr;
    }
  }
  const p = pathsForRoot(stagingDir);
  const g = await runLocal(p.git, ['--version'], { timeoutMs: 30_000 });
  if (!g.stdout.includes(`git version ${spec.gitVersion}`)) {
    throw new Error(`工具链 git 版本不符：${g.stdout.trim()}`);
  }
  const b = await runLocal(p.bash, ['--version'], { timeoutMs: 30_000 });
  if (!b.stdout.includes(spec.bashMajor || 'GNU bash')) throw new Error('工具链 bash 非 GNU bash');
  const t = await runLocal(p.tar, ['--version'], { timeoutMs: 30_000 });
  if (!t.stdout.includes('GNU tar')) throw new Error(`工具链 tar 非 GNU tar：${t.stdout.trim().slice(0, 80)}`);
  writeFileSync(join(stagingDir, '.toolchain-ok.json'), JSON.stringify({
    tag: spec.tag, gitVersion: spec.gitVersion, sha256: spec.sha256,
    verifiedAt: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8');
}

/**
 * 确保 Windows 统一 Git/Bash/tar 工具链可用并激活到当前进程（之后 gitBinary()/toolchainEnv() 生效）。
 * - 首次安装完成后缓存在内存与磁盘，后续调用零网络开销；
 * - 非 Windows 直接返回 enabled:false（Linux GA 使用钉住的 ubuntu-24.04 系统工具链）；
 * - 安装失败时抛错由调用方决定回退策略（TestAgent 回退本机 PATH，绝不卡死测试）。
 */
export async function ensureWindowsGitToolchain({
  dir,
  hubBaseUrl = null,
  hubToken = null,
  fetchImpl,
  log = () => {},
  platform = process.platform,
  spec = GIT_TOOLCHAIN,
  extractArchive = null, // 测试可注入解压器（生产默认官方 PortableGit 自解压 + 真实 --version 验证）
} = {}) {
  if (platform !== 'win32') return { enabled: false, git: 'git', bash: 'bash', tar: 'tar', pathPrefix: [] };
  const baseDir = resolve(String(dir || defaultToolchainDir(process.cwd())));
  mkdirSync(baseDir, { recursive: true });
  const target = join(baseDir, `git-${spec.tag}`);

  if (active && active.root.toLowerCase() === target.toLowerCase()) return active;
  const localHit = readInstalledToolchain(baseDir, spec);
  if (localHit) {
    active = localHit;
    return active;
  }
  if (inflight.has(target)) return inflight.get(target);

  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : (u, o) => globalThis.fetch(u, o);
  const job = (async () => {
    const lockDir = `${target}.lock`;
    const deadline = Date.now() + 15 * 60_000;
    let heldLock = false;
    while (Date.now() < deadline) {
      try {
        mkdirSync(lockDir);
        heldLock = true;
        break;
      } catch (e) {
        if (e?.code !== 'EEXIST') throw e;
        const existing = readInstalledToolchain(baseDir, spec);
        if (existing) { active = existing; return active; }
        try {
          if (Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS) {
            rmSync(lockDir, { recursive: true, force: true });
            continue;
          }
        } catch { /* lock dir 刚好被释放 */ continue; }
        await sleep(1000);
      }
    }
    if (!heldLock) throw new Error('等待统一工具链安装锁超时');

    try {
      const afterLock = readInstalledToolchain(baseDir, spec);
      if (afterLock) { active = afterLock; return active; }

      const archiveTmp = join(baseDir, `.download-${process.pid}-${Math.random().toString(36).slice(2, 8)}-${spec.assetName}`);
      let downloaded = false;
      try {
        if (hubBaseUrl && hubToken) {
          const hubUrl = `${String(hubBaseUrl).replace(/\/+$/, '')}/v1/toolchain/windows-git`;
          try {
            log(`正在从 TestHub 拉取统一 Git 工具链 ${spec.tag}…`);
            await downloadVerifiedToFile(doFetch, hubUrl, archiveTmp, {
              headers: { authorization: `Bearer ${hubToken}`, accept: 'application/octet-stream' },
              timeoutMs: 600_000, spec,
            });
            downloaded = true;
          } catch (hubErr) {
            log(`从 Hub 获取工具链未成功，回退官方 GitHub Release：${String(hubErr?.message || hubErr).slice(0, 120)}`);
          }
        }
        if (!downloaded) {
          log(`正在从 GitHub 官方 Release 下载统一 Git 工具链 ${spec.tag}…`);
          await downloadVerifiedToFile(doFetch, spec.url, archiveTmp, { timeoutMs: 900_000, spec });
        }

        const staging = join(baseDir, `.staging-git-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
        try {
          log(`校验通过，正在解压并验证 git/bash/GNU tar…`);
          if (extractArchive) {
            await extractArchive(archiveTmp, staging, spec);
            writeFileSync(join(staging, '.toolchain-ok.json'), JSON.stringify({ tag: spec.tag, gitVersion: spec.gitVersion, sha256: spec.sha256 }) + '\n', 'utf8');
          } else {
            await extractAndVerify(archiveTmp, staging, spec);
          }
          if (existsSync(target)) {
            renameSync(target, `${target}.old-${Date.now()}`);
          }
          // NTFS 同卷原子 rename；重试数次抵御杀毒瞬时占用
          let renamed = false;
          for (let attempt = 0; attempt < 5 && !renamed; attempt += 1) {
            try { renameSync(staging, target); renamed = true; }
            catch { await sleep(500); }
          }
          if (!renamed) throw new Error('工具链目录落盘重命名失败');
        } finally {
          try { if (existsSync(staging)) rmSync(staging, { recursive: true, force: true }); } catch { /* ignore */ }
        }

        const done = readInstalledToolchain(baseDir, spec);
        if (!done) throw new Error('工具链落盘后标记校验失败');
        active = done;
        log(`已启用统一工具链 ${GIT_TOOLCHAIN.tag}（git/bash/GNU tar 同源）：${target}`);
        return active;
      } finally {
        try { if (existsSync(archiveTmp)) rmSync(archiveTmp, { force: true }); } catch { /* ignore */ }
      }
    } finally {
      try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  })().finally(() => { inflight.delete(target); });

  inflight.set(target, job);
  return job;
}
