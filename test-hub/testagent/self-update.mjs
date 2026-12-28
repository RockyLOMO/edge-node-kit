/**
 * TestAgent 自更新准备与交接（纯编排逻辑，副作用经 deps 注入）：
 * 1. 后台从 Hub `GET /v1/agent-release/package` 拉取发布包并核验字节数 + SHA-256（不中断任何在跑测试）；
 * 2. 解包到隔离 stage 目录，核对 build-info.json 版本一致并做模块导入预检；
 * 3. 预检通过后 spawn 独立 PowerShell 帮手（self-update.ps1，detached + unref）并返回；
 *    由调用方（agent.mjs）停止 pull 软排空在跑单元、走正常 finally 干净退出，帮手在确认旧进程退出后才换文件重启。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isReleaseVersion } from '../agent-release.mjs';

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const LOCAL_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 读取本地安装的 test-hub/build-info.json 版本（无文件或非字符串时返回 null）。 */
export function readLocalAgentVersion(moduleUrl = import.meta.url) {
  try {
    const raw = JSON.parse(readFileSync(new URL('../build-info.json', moduleUrl), 'utf8'));
    return typeof raw?.version === 'string' && LOCAL_VERSION_RE.test(raw.version) ? raw.version : null;
  } catch {
    return null;
  }
}

/** 校验 Hub 下发的发布目标形状（版本 40 位 SHA、sha256 64 位、大小有界）。 */
export function isValidReleaseInfo(info) {
  return isPlainObject(info)
    && isReleaseVersion(info.version)
    && typeof info.sha256 === 'string'
    && /^[a-f0-9]{64}$/.test(info.sha256)
    && Number.isSafeInteger(info.sizeBytes)
    && info.sizeBytes > 0
    && info.sizeBytes <= MAX_ARCHIVE_BYTES;
}

/**
 * 判定当前进程是否运行在专用 TestAgent 安装目录（而非仓库 checkout / 测试进程）：
 * 运行文件路径为 `<appRoot>/testhub/testagent/self-update.mjs`（安装目录内目录名为 `testhub`），
 * 且 `<appRoot>` 不是带 `.git` 或根 `package.json` 的源码仓库根目录。
 */
export function resolveInstalledAppRoot(moduleUrl = import.meta.url) {
  try {
    const appRoot = resolve(fileURLToPath(new URL('../../', moduleUrl)));
    const normModule = resolve(fileURLToPath(moduleUrl)).toLowerCase();
    const expectedModule = resolve(appRoot, 'testhub', 'testagent', 'self-update.mjs').toLowerCase();
    if (normModule !== expectedModule) return null;
    const installDir = resolve(appRoot, 'testhub');
    if (!existsSync(join(installDir, 'testagent', 'agent.mjs')) || !existsSync(join(installDir, 'activate.ps1'))) return null;
    if (existsSync(join(appRoot, '.git')) || existsSync(join(appRoot, 'package.json'))) return null;
    return appRoot;
  } catch {
    return null;
  }
}

function defaultExtract(pkgFileName, rootDir, spawnSyncImpl) {
  const systemTar = process.env.SystemRoot
    ? join(process.env.SystemRoot, 'System32', 'tar.exe')
    : null;
  const tarExe = process.platform === 'win32' && systemTar && existsSync(systemTar) ? systemTar : 'tar';
  // 使用 cwd + 相对路径，避免 Windows 盘符冒号被 tar 解析成远端主机
  const r = spawnSyncImpl(tarExe, ['-xzf', pkgFileName, '-C', 'stage'], {
    cwd: rootDir, timeout: 60_000, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) {
    throw new Error(`release extract failed (${r.error ? r.error.message : 'exit ' + r.status}): ${String(r.stderr || '').slice(-200)}`);
  }
}

function defaultModuleCheck(stageDir, spawnSyncImpl) {
  // 注意：不要在本文件字符串里写字面量 import('./相对路径')，package.py 的静态正则会把字符串内路径也当成模块依赖收集。
  // 这里在子进程内以 stageDir 为 cwd 拼绝对路径后转 file URL 导入，与运行环境解耦。
  const code = [
    "const path = await import('node:path');",
    "const { pathToFileURL } = await import('node:url');",
    "const base = process.cwd();",
    "await import(pathToFileURL(path.join(base, 'test-hub', 'testagent', 'agent.mjs')).href);",
    "await import(pathToFileURL(path.join(base, 'test-hub', 'server.mjs')).href);",
  ].join(' ');
  const r = spawnSyncImpl(process.execPath, ['--input-type=module', '-e', code], {
    cwd: stageDir, timeout: 30_000, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) {
    throw new Error(`release module check failed (${r.error ? r.error.message : 'exit ' + r.status}): ${String(r.stderr || '').slice(-200)}`);
  }
}

/**
 * 下载 + SHA-256 校验 + 解包到隔离目录 + 结构/版本/模块预检。
 * 全部成功才返回 { version, rootDir, stageDir }；任一步失败抛错且不影响当前运行的 TestAgent。
 */
export async function prepareAgentUpdate({
  release,
  baseUrl,
  token,
  workDir,
  fetchImpl = globalThis.fetch,
  spawnSyncImpl = spawnSync,
  extractImpl,
  moduleCheckImpl,
}) {
  if (!isValidReleaseInfo(release)) throw new Error('invalid release descriptor');
  if (typeof baseUrl !== 'string' || !baseUrl || typeof token !== 'string' || !token || typeof workDir !== 'string' || !workDir) {
    throw new Error('missing self-update context');
  }
  const version = release.version;
  const rootDir = join(resolve(workDir), 'self-update', version);
  const stageDir = join(rootDir, 'stage');
  rmSync(rootDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  const res = await fetchImpl(`${baseUrl}/v1/agent-release/package`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res || !res.ok) throw new Error(`release download failed: HTTP ${res ? res.status : 0}`);
  const headerSha = res.headers && typeof res.headers.get === 'function' ? res.headers.get('x-agent-release-sha256') : null;
  if (headerSha && headerSha.toLowerCase() !== release.sha256) throw new Error('release header sha256 mismatch');

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length !== release.sizeBytes) throw new Error(`release size mismatch: got ${buf.length}, expected ${release.sizeBytes}`);
  const digest = createHash('sha256').update(buf).digest('hex');
  if (digest !== release.sha256) throw new Error('release sha256 mismatch');

  const pkgPath = join(rootDir, 'pkg.tgz');
  const tmpPkg = join(rootDir, 'pkg.tgz.tmp');
  writeFileSync(tmpPkg, buf);
  renameSync(tmpPkg, pkgPath);

  if (extractImpl) await extractImpl(pkgPath, stageDir);
  else defaultExtract('pkg.tgz', rootDir, spawnSyncImpl);

  const required = [
    'test-hub/testagent/agent.mjs',
    'test-hub/testagent/lease.mjs',
    'test-hub/activate.ps1',
    'test-hub/register.ps1',
    'test-hub/build-info.json',
    'tools/agent/resources.mjs',
  ];
  for (const rel of required) {
    if (!existsSync(join(stageDir, ...rel.split('/')))) throw new Error(`release package missing ${rel}`);
  }
  let biVersion = null;
  try {
    biVersion = JSON.parse(readFileSync(join(stageDir, 'test-hub', 'build-info.json'), 'utf8'))?.version ?? null;
  } catch { biVersion = null; }
  if (biVersion !== version) throw new Error(`release build-info version mismatch: ${String(biVersion)}`);

  if (moduleCheckImpl) await moduleCheckImpl(stageDir);
  else defaultModuleCheck(stageDir, spawnSyncImpl);

  return { version, rootDir, stageDir };
}

/**
 * spawn 独立的换文件重启帮手（PowerShell self-update.ps1）。
 * 关键契约：Windows 必须用 detached:false——Node 在 Windows detached:true 下会经 cmd.exe + DETACHED_PROCESS
 * 包装 powershell.exe，导致 PowerShell 无控制台直接以退出码 0 静默退出、脚本一行不跑（已实测复现）。
 * Windows 下父进程退出不会连带杀子进程，配合 unref + 独立 stdio 日志文件句柄即可在 TestAgent 退出后独立运行。
 * 帮手 stdout/stderr 落盘到 versionDir 下的 handover.out.log / handover.err.log，便于事后排查，绝不静默丢错。
 */
export function startSelfUpdateHandover({
  appRoot,
  stageDir,
  version,
  agentPid = process.pid,
  nodeExe = process.execPath,
  spawnImpl = spawn,
  scriptPath = fileURLToPath(new URL('../self-update.ps1', import.meta.url)),
  powershellExe,
}) {
  if (typeof appRoot !== 'string' || !appRoot || typeof stageDir !== 'string' || !stageDir || !isReleaseVersion(version)) {
    throw new Error('invalid handover arguments');
  }
  const versionDir = dirname(resolve(stageDir));
  const params = {
    appRoot: resolve(appRoot),
    stageDir: resolve(stageDir),
    version,
    agentPid,
    nodeExe,
    updatesRoot: dirname(versionDir),
  };
  const paramsFile = join(versionDir, 'handover-params.json');
  writeFileSync(paramsFile, JSON.stringify(params, null, 2), 'utf8');

  const psExe = powershellExe || (process.env.SystemRoot
    ? join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    : 'powershell.exe');
  const outLog = join(versionDir, 'handover.out.log');
  const errLog = join(versionDir, 'handover.err.log');
  const outFd = openSync(outLog, 'a');
  const errFd = openSync(errLog, 'a');
  const env = { ...process.env };
  delete env.XIAOWANG_HEAVY_LEASE;
  delete env.XW_TESTHUB_CPU_GROUP;
  let child;
  try {
    child = spawnImpl(psExe, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', scriptPath, '-ParamsFile', paramsFile,
    ], {
      cwd: versionDir,
      detached: process.platform !== 'win32',
      stdio: ['ignore', outFd, errFd],
      windowsHide: true,
      env,
    });
  } finally {
    closeSync(outFd);
    closeSync(errFd);
  }
  child.on?.('error', () => {});
  child.unref?.();
  return { pid: child.pid || null, paramsFile, outLog, errLog };
}
