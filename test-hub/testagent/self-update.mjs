/**
 * TestAgent 自更新准备与交接（纯编排逻辑，副作用经 deps 注入）：
 * 1. 后台从 Hub `GET /v1/agent-release/package` 拉取发布包并核验字节数 + SHA-256（不中断任何在跑测试）；
 * 2. 解包到隔离 stage 目录，核对 build-info.json 版本一致并做模块导入预检；
 * 3. 预检通过后通过 Task Scheduler 启动独立交接任务（self-update.ps1，独立 Job Object）；
 *    由调用方（agent.mjs）停止 pull 软排空在跑单元、走正常 finally 干净退出，交接脚本在旧进程退出后换文件重启。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
    cwd: realpathSync(rootDir), timeout: 60_000, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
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
  // Windows bsdtar 安全策略拒绝穿越祖先路径中的符号链接（Cannot extract through symlink）：
  // workDir 可能位于符号链接/junction 下（如 D:\.runtime -> E:\.runtime），先建父目录再用 realpathSync 取真实路径，统一在真实路径下建目录、写包、解包与预检
  const selfUpdateParent = join(resolve(workDir), 'self-update');
  mkdirSync(selfUpdateParent, { recursive: true });
  const rootDir = join(realpathSync(selfUpdateParent), version);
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
 * 通过 Windows Task Scheduler 启动独立交接任务（XW-TestHub-Agent-SelfUpdate-Handover）执行 self-update.ps1。
 *
 * 为什么不用 spawn 子进程：Windows Task Scheduler 与 OpenSSH 都会把主进程放进 KILL_ON_JOB_CLOSE 的 Job Object，
 * TestAgent 退出时任务 Job 被关闭，由它 spawn 的子进程会在初始化阶段被系统一起杀掉（实测子进程连第 1 行都跑不到）。
 * 由 Task Scheduler 服务拉起的独立任务属于另一个 Job Object，旧 Agent 退出不影响它执行。
 *
 * 本函数同步执行（spawnSync）：只有交接任务已确认进入 Running 状态才返回成功，随后调用方才让 TestAgent 干净退出；
 * 若注册/启动失败直接抛错，TestAgent 继续正常运行不退出。
 */
export function startSelfUpdateHandover({
  appRoot,
  stageDir,
  version,
  agentPid = process.pid,
  nodeExe = process.execPath,
  spawnSyncImpl = spawnSync,
  scriptPath = fileURLToPath(new URL('../self-update.ps1', import.meta.url)),
  powershellExe,
  taskName = 'XW-TestHub-Agent-SelfUpdate-Handover',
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
  const q = (s) => `'${String(s).replaceAll("'", "''")}'`;
  const code = [
    "$ErrorActionPreference = 'Stop'",
    `$tn = ${q(taskName)}`,
    `$existing = Get-ScheduledTask -TaskName $tn -ErrorAction SilentlyContinue`,
    `if ($existing -and $existing.State -eq 'Running') { Write-Output 'already-running'; exit 0 }`,
    `$orig = Get-ScheduledTask -TaskName 'XW-TestHub-Agent' -ErrorAction Stop`,
    `$logon = [string]$orig.Principal.LogonType`,
    `$rawXml = Export-ScheduledTask -TaskName 'XW-TestHub-Agent'`,
    String.raw`$m = [regex]::Match($rawXml, '<UserId>([^<]+)</UserId>')`,
    `$uid = $m.Groups[1].Value`,
    String.raw`$account = $null`,
    String.raw`try { if ($uid -match '^S-\d+-') { $account = (New-Object System.Security.Principal.SecurityIdentifier($uid)).Translate([System.Security.Principal.NTAccount]).Value } } catch { $account = $null }`,
    String.raw`if (-not $account) { if ($uid.Contains('\')) { $account = $uid } else { $account = $env:COMPUTERNAME + '\' + $uid } }`,
    `$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType $logon -RunLevel Highest`,
    `$action = New-ScheduledTaskAction -Execute ${q(psExe)} -Argument ('-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ${q(scriptPath)} + '" -ParamsFile "' + ${q(paramsFile)} + '"')`,
    `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew`,
    `$trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddYears(5))`,
    `Register-ScheduledTask -TaskName $tn -Action $action -Principal $principal -Settings $settings -Trigger $trigger -Force | Out-Null`,
    `Start-ScheduledTask -TaskName $tn -ErrorAction Stop`,
    `$ok = $false`,
    `for ($i = 0; $i -lt 25; $i++) { if ((Get-ScheduledTask -TaskName $tn).State -eq 'Running') { $ok = $true; break }; Start-Sleep -Milliseconds 200 }`,
    `if (-not $ok) { throw 'handover scheduled task did not enter Running state' }`,
    `Write-Output 'started'`,
  ].join('; ');

  const encoded = Buffer.from(code, 'utf16le').toString('base64');
  const r = spawnSyncImpl(psExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    cwd: versionDir, encoding: 'utf8', windowsHide: true, timeout: 30_000, maxBuffer: 2 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) {
    throw new Error(`failed to start self-update handover task: ${r.error ? r.error.message : 'exit ' + r.status} ${String(r.stderr || '').slice(-200)}`);
  }
  return { ok: true, taskName, paramsFile, alreadyRunning: String(r.stdout || '').includes('already-running') };
}
