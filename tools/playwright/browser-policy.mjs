/**
 * 共享浏览器策略（2026-12-18 快速收口 V3；此前是 50–60 号 WF01 / WF02 的锁定 Chromium 默认）：默认用各台机器自己的系统 Chrome。
 *
 * - 未设、空字符串或 `E2E_CHANNEL=chrome` 都是同一个 canonical 策略 `chrome`：Playwright 走系统 Chrome 的 channel。
 *   各台机器的系统 Chrome 版本不要求一致（自动更新有先有后）：跨机合成只比渠道、二进制种类和启动模式，
 *   实际完整版本另记在报告里。
 * - `E2E_CHANNEL=bundled` 是可选能力：用根目录 Playwright 锁定的自管理 Chromium（无头时即 Chromium Headless Shell），
 *   不传系统 channel，launch 时不依赖本机安装的 Chrome；两台 bundled 的机器仍要求同一完整版本 / revision。
 * - 未知值直接拒绝（抛 BrowserPolicyError），不做静默 fallback。
 * - 三包版本与两个 binary（chromium / chromium-headless-shell）的 revision、完整版本从根 package-lock.json 与
 *   实际 node_modules/playwright-core/browsers.json 读取，不写死 revision/版本。
 *
 * 纯 .mjs：Playwright 配置（TS）、CLI（node）、测试工具链和 PowerShell 体检脚本共同消费这一份。
 * 类型声明见 browser-policy.d.mts。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { platform } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BUNDLED_CHANNEL = 'bundled';
export const DEFAULT_CHANNEL = 'chrome';
export const PLAYWRIGHT_PACKAGES = Object.freeze(['@playwright/test', 'playwright', 'playwright-core']);
export const BUNDLED_BINARY_NAMES = Object.freeze(['chromium', 'chromium-headless-shell']);
export const BROWSER_IDENTITY_SCHEMA_VERSION = 2;

export class BrowserPolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BrowserPolicyError';
    this.code = 'INVALID_E2E_CHANNEL';
  }
}

/**
 * 解析 E2E_CHANNEL。返回值：
 *   mode: 'system'（默认，系统 Chrome）| 'bundled'（锁定 Chromium）
 *   channel: 'chrome' | undefined（bundled，交给 Playwright 用锁定 Chromium）
 *   canonicalChannel: 'chrome' | 'bundled'（写进报告、身份契约和比较的规范名）
 *   requested: 原始 trim 后的值（没设是空字符串）
 *   source: 'default' | 'env'
 */
export function resolveBrowserPolicy(env = process.env) {
  const raw = env.E2E_CHANNEL;
  const requested = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!requested || requested === DEFAULT_CHANNEL) {
    return {
      mode: 'system',
      channel: DEFAULT_CHANNEL,
      canonicalChannel: DEFAULT_CHANNEL,
      requested,
      source: requested ? 'env' : 'default',
    };
  }
  if (requested === BUNDLED_CHANNEL) {
    return {
      mode: 'bundled',
      channel: undefined,
      canonicalChannel: BUNDLED_CHANNEL,
      requested,
      source: 'env',
    };
  }
  throw new BrowserPolicyError(
    `Unknown E2E_CHANNEL "${typeof raw === 'string' ? raw.trim() : String(raw)}": ` +
    `默认（未设/空）用系统 Chrome；E2E_CHANNEL=bundled 用 Playwright 锁定 Chromium；未知值不做 fallback。`,
  );
}

/** 传给 Playwright 的 channel：默认是 'chrome'（系统 Chrome），bundled 返回 undefined。未知 E2E_CHANNEL 抛错。 */
export function resolveChannel(env = process.env) {
  return resolveBrowserPolicy(env).channel;
}

/** 解析机器/配置里的浏览器启动模式。目前 E2E 与 CLI 都用无头（headless），保留参数以便身份契约区分。 */
export function normalizeLaunchMode(value = 'headless') {
  const mode = String(value ?? '').trim().toLowerCase();
  if (mode === 'headless' || mode === 'headed') return mode;
  throw new Error(`Unknown launch mode "${value}": use headless or headed`);
}

/** chromium.launch / launchPersistentContext 的浏览器选择项（不含 headless 以外的其它选项）。 */
export function launchOptionsFor(env = process.env, { headless = true, ...rest } = {}) {
  const policy = resolveBrowserPolicy(env);
  return { ...(policy.channel ? { channel: policy.channel } : {}), headless, ...rest };
}

/** bundled 策略在某个启动模式下实际会启动的二进制种类（无头是 chromium-headless-shell，有头是 chromium）。 */
export function bundledBinaryName(launchMode = 'headless') {
  return normalizeLaunchMode(launchMode) === 'headless' ? 'chromium-headless-shell' : 'chromium';
}

/** 实际二进制种类：bundled 取决于 launch mode；系统渠道就是该渠道名（系统 Chrome/Edge 无 headless-shell）。 */
export function binaryKindFor(policy, launchMode = 'headless') {
  if (policy.mode === 'bundled') return bundledBinaryName(launchMode);
  return policy.canonicalChannel;
}

let coreBundleCache = null;
function loadCoreBundle(root) {
  const cacheKey = join(root, 'package.json');
  if (coreBundleCache?.key === cacheKey) return coreBundleCache.value;
  const require = createRequire(cacheKey);
  const packagePath = require.resolve('playwright-core/package.json');
  const { registry } = require(join(packagePath, '..', 'lib', 'coreBundle.js'));
  const value = { packagePath, registry: registry.registry, registryDirectory: registry.registryDirectory ?? null };
  coreBundleCache = { key: cacheKey, value };
  return value;
}

/** 这台机器上 Playwright 的标准浏览器缓存目录（honors PLAYWRIGHT_BROWSERS_PATH；非 RAMDISK 持久位置由安装方选择）。 */
export function browserCacheDirectory(root) {
  try {
    const directory = loadCoreBundle(root).registryDirectory;
    if (directory) return directory;
  } catch {
    // 依赖缺失时退回平台默认路径（只用于报错提示，不创建任何目录）
  }
  if (platform() === 'win32') return join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '.', 'AppData', 'Local'), 'ms-playwright');
  if (platform() === 'darwin') return join(process.env.HOME || '.', 'Library', 'Caches', 'ms-playwright');
  return join(process.env.XDG_CACHE_HOME || join(process.env.HOME || '.', '.cache'), 'ms-playwright');
}

/** 读根 package-lock、已安装三包版本和实际 playwright-core/browsers.json。失败/缺失都写进 problems。 */
export function readPlaywrightLock(root) {
  const require = createRequire(join(root, 'package.json'));
  const lockPath = join(root, 'package-lock.json');
  const problems = [];
  let lockPresent = false;
  let locked = { '@playwright/test': null, playwright: null, 'playwright-core': null };
  try {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    lockPresent = true;
    for (const name of PLAYWRIGHT_PACKAGES) {
      locked[name] = lock.packages?.[`node_modules/${name}`]?.version ?? null;
    }
  } catch {
    lockPresent = false;
  }
  const installed = {};
  const paths = {};
  for (const name of PLAYWRIGHT_PACKAGES) {
    try {
      const packagePath = require.resolve(`${name}/package.json`);
      installed[name] = JSON.parse(readFileSync(packagePath, 'utf8')).version;
      paths[name] = dirname(packagePath);
    } catch {
      installed[name] = null;
      paths[name] = null;
    }
  }
  const values = PLAYWRIGHT_PACKAGES.map((name) => installed[name]);
  const aligned = values.every((value) => typeof value === 'string' && value === values[0]);
  const matchesLock = lockPresent && locked['@playwright/test'] !== null
    && PLAYWRIGHT_PACKAGES.every((name) => installed[name] !== null && installed[name] === locked[name]);
  let browsersPath = null;
  let browsersPresent = false;
  const binaries = { chromium: null, 'chromium-headless-shell': null };
  if (paths['playwright-core']) {
    const browsersJson = join(paths['playwright-core'], 'browsers.json');
    browsersPath = browsersJson;
    try {
      const data = JSON.parse(readFileSync(browsersJson, 'utf8'));
      browsersPresent = true;
      for (const entry of data.browsers ?? []) {
        if (entry.name in binaries) {
          binaries[entry.name] = {
            name: entry.name,
            revision: entry.revision ?? null,
            browserVersion: entry.browserVersion ?? null,
            title: entry.title ?? null,
          };
        }
      }
    } catch {
      browsersPresent = false;
    }
  }
  if (!lockPresent) problems.push(`缺少根 package-lock.json（${lockPath}）`);
  else {
    for (const name of PLAYWRIGHT_PACKAGES) {
      if (!locked[name]) problems.push(`package-lock.json 没有锁定 ${name}`);
    }
  }
  for (const name of PLAYWRIGHT_PACKAGES) {
    if (!installed[name]) problems.push(`缺少已安装依赖 ${name}（在仓库根目录执行 npm ci）`);
    else if (locked[name] && installed[name] !== locked[name]) {
      problems.push(`已安装的 ${name} ${installed[name]} 与 lockfile 锁定的 ${locked[name]} 不一致（在仓库根目录执行 npm ci）`);
    }
  }
  if (!paths['playwright-core']) {
    // 上面的缺依赖已经报过
  } else if (!browsersPresent) {
    problems.push(`无法读取 playwright-core/browsers.json（${browsersPath}）`);
  } else {
    for (const name of BUNDLED_BINARY_NAMES) {
      const meta = binaries[name];
      if (!meta?.revision || !meta?.browserVersion) problems.push(`playwright-core/browsers.json 缺少 ${name} 的 revision/browserVersion`);
    }
  }
  return {
    root,
    lockPath,
    lockPresent,
    locked,
    installed,
    paths,
    aligned,
    matchesLock,
    browsersPath,
    browsersPresent,
    binaries,
    problems,
  };
}

/* Windows GUI 浏览器执行 --version 会弹窗。只允许无窗口的 headless shell 直接执行。 */
export function executableVersion(executable) {
  if (!executable) return null;
  const resource = platform() === 'win32' && !/(?:^|[\\/])(?:chrome[-_])?headless[-_]shell\.exe$/i.test(executable);
  try {
    const output = execFileSync(resource ? 'powershell.exe' : executable, resource
      ? ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item -LiteralPath '${String(executable).replaceAll("'", "''")}').VersionInfo.ProductVersion`]
      : ['--version'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    return output.match(/\b(\d+\.\d+\.\d+(?:\.\d+)?)\b/)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** 从二进制路径里的 revision 目录名（例如 chromium_headless_shell-1255）读实际 revision；读不到返回 null。 */
export function binaryRevisionFromPath(executable) {
  if (!executable) return null;
  for (const segment of String(executable).split(/[\\/]/).reverse()) {
    const match = /^(?:chromium|chromium_headless_shell|chromium-tip-of-tree|chromium-tip-of-tree-headless-shell)-(\d+)$/.exec(segment);
    if (match) return match[1];
  }
  return null;
}

/** 默认的 Playwright 注册表解析器：给出某个二进制名对应的可执行文件路径和元数据。 */
export function defaultExecutableResolver(root) {
  let loaded;
  try {
    loaded = loadCoreBundle(root).registry;
  } catch {
    loaded = null;
  }
  return (name) => {
    if (!loaded) return null;
    try {
      const entry = loaded.findExecutable(name);
      if (!entry) return null;
      return {
        executable: entry.executablePath() ?? null,
        revision: entry.revision ?? null,
        browserVersion: entry.browserVersion ?? null,
      };
    } catch {
      return null;
    }
  };
}

function statFingerprint(executable) {
  const stat = statSync(executable);
  // 只看路径、大小、修改时间：ctime 在文件只被改了属性时也会变（Chrome 的更新器在 2026-12-18 第 6 轮测试服2 跑了两个多小时
  // 全过以后就是只动了 chrome.exe 的 ctime，版本仍是 158.0.8127.109，单机证据键跟着变、整段被判 stale）。ctime 不进指纹。
  return createHash('sha256').update(JSON.stringify([executable, stat.size, stat.mtimeMs])).digest('hex');
}

/**
 * 探测一台机器上的实际浏览器身份（WF02 统一契约）。
 * 返回字段：
 *   schemaVersion: 2
 *   channel: 'bundled' | 'chrome' | 'invalid'   （canonical 渠道）
 *   mode: 'bundled' | 'system'
 *   launchMode: 'headless' | 'headed'
 *   kind: 实际启动的二进制种类（bundled 默认 chromium-headless-shell；诊断渠道为渠道名）
 *   expectedKind / expectedVersion / expectedRevision：来自锁定的 browsers.json（诊断渠道为空）
 *   present / complete / fullPresent
 *   executable / executableFingerprint（单机证据用；不进跨机等价白名单）
 *   version / major / revision：实际二进制版本、主版本、revision 目录
 *   binaries：chromium 与 chromium-headless-shell 各自的实际/期望元数据
 *   problems：缺失、版本未知、实际与期望不符等（空数组 = 身份有效）
 */
export function probeBrowserIdentity(root, {
  env = process.env,
  launchMode = 'headless',
  versionReader = executableVersion,
  lock = readPlaywrightLock(root),
  resolveExecutable = defaultExecutableResolver(root),
} = {}) {
  const normalizedMode = normalizeLaunchMode(launchMode);
  let policy;
  try {
    policy = resolveBrowserPolicy(env);
  } catch (error) {
    return {
      schemaVersion: BROWSER_IDENTITY_SCHEMA_VERSION,
      channel: 'invalid',
      mode: 'invalid',
      launchMode: normalizedMode,
      kind: null,
      expectedKind: null,
      present: false,
      complete: false,
      fullPresent: false,
      executable: null,
      version: null,
      major: null,
      expectedVersion: null,
      revision: null,
      expectedRevision: null,
      policyError: error.message,
      problems: [error.message],
    };
  }
  const kind = binaryKindFor(policy, normalizedMode);
  const problems = [];
  if (!lock.aligned) problems.push('Playwright 三包版本不一致');
  for (const problem of lock.problems ?? []) {
    if (!problems.includes(problem)) problems.push(problem);
  }
  if (policy.mode === 'bundled') {
    const expectedMeta = lock.binaries?.[kind] ?? null;
    const expectedVersion = expectedMeta?.browserVersion ?? null;
    const expectedRevision = expectedMeta?.revision ?? null;
    const resolved = resolveExecutable(kind);
    const executable = resolved?.executable ?? null;
    const present = Boolean(executable && existsSync(executable));
    const otherKind = kind === 'chromium' ? 'chromium-headless-shell' : 'chromium';
    const otherResolved = resolveExecutable(otherKind);
    const otherExecutable = otherResolved?.executable ?? null;
    const fullPresent = Boolean(otherExecutable && existsSync(otherExecutable));
    const version = present ? versionReader(executable) : null;
    const revision = present ? (binaryRevisionFromPath(executable) ?? resolved?.revision ?? null) : null;
    const otherVersion = fullPresent ? versionReader(otherExecutable) : null;
    const otherRevision = fullPresent ? (binaryRevisionFromPath(otherExecutable) ?? otherResolved?.revision ?? null) : null;
    const otherExpected = lock.binaries?.[otherKind] ?? null;
    if (!expectedMeta) problems.push(`browsers.json 缺少 ${kind} 的锁定元数据`);
    if (!present) problems.push(`缺少 Playwright 锁定浏览器 ${kind}-${expectedRevision ?? 'unknown'} (${expectedVersion ?? 'unknown'})（运行 npm run browser:install）`);
    if (!fullPresent) problems.push(`缺少 Playwright 锁定浏览器 ${otherKind}-${otherExpected?.revision ?? 'unknown'} (${otherExpected?.browserVersion ?? 'unknown'})（运行 npm run browser:install）`);
    if (present && !version) problems.push(`无法读取浏览器版本号（${kind} ${executable}）`);
    if (present && version && expectedVersion && version !== expectedVersion) {
      problems.push(`浏览器完整版本不符（${kind}）：实际 ${version}，期望 ${expectedVersion}（revision ${expectedRevision ?? 'unknown'}）`);
    }
    if (present && expectedRevision && revision && revision !== expectedRevision) {
      problems.push(`浏览器 revision 不符（${kind}）：实际 ${revision}，期望 ${expectedRevision}`);
    }
    if (fullPresent && !otherVersion) problems.push(`无法读取浏览器版本号（${otherKind} ${otherExecutable}）`);
    if (fullPresent && otherVersion && otherExpected?.browserVersion && otherVersion !== otherExpected.browserVersion) {
      problems.push(`浏览器完整版本不符（${otherKind}）：实际 ${otherVersion}，期望 ${otherExpected.browserVersion}（revision ${otherExpected.revision ?? 'unknown'}）`);
    }
    if (fullPresent && otherExpected?.revision && otherRevision && otherRevision !== otherExpected.revision) {
      problems.push(`浏览器 revision 不符（${otherKind}）：实际 ${otherRevision}，期望 ${otherExpected.revision}`);
    }
    return {
      schemaVersion: BROWSER_IDENTITY_SCHEMA_VERSION,
      channel: policy.canonicalChannel,
      mode: policy.mode,
      policySource: policy.source,
      requestedChannel: policy.requested || null,
      launchMode: normalizedMode,
      kind,
      expectedKind: kind,
      present,
      complete: present && fullPresent,
      fullPresent,
      executable,
      executableFingerprint: present ? statFingerprint(executable) : null,
      version,
      major: typeof version === 'string' ? version.split('.')[0] : null,
      expectedVersion,
      revision,
      expectedRevision,
      binaries: {
        chromium: {
          present: kind === 'chromium' ? present : fullPresent,
          executable: kind === 'chromium' ? executable : otherExecutable,
          version: kind === 'chromium' ? version : otherVersion,
          revision: kind === 'chromium' ? revision : otherRevision,
          expectedRevision: lock.binaries?.chromium?.revision ?? null,
          expectedVersion: lock.binaries?.chromium?.browserVersion ?? null,
        },
        'chromium-headless-shell': {
          present: kind === 'chromium-headless-shell' ? present : fullPresent,
          executable: kind === 'chromium-headless-shell' ? executable : otherExecutable,
          version: kind === 'chromium-headless-shell' ? version : otherVersion,
          revision: kind === 'chromium-headless-shell' ? revision : otherRevision,
          expectedRevision: lock.binaries?.['chromium-headless-shell']?.revision ?? null,
          expectedVersion: lock.binaries?.['chromium-headless-shell']?.browserVersion ?? null,
        },
      },
      problems,
    };
  }
  // 系统渠道（chrome）：系统浏览器，只要求能解析到、读得到实际版本；版本不设期望值
  const resolved = resolveExecutable(policy.canonicalChannel);
  const executable = resolved?.executable ?? null;
  const present = Boolean(executable && existsSync(executable));
  const version = present ? versionReader(executable) : null;
  if (!present) problems.push(`缺少系统浏览器 channel=${policy.canonicalChannel}（默认 End-to-End 用系统 Chrome；没有的机器可执行 npm run browser:install 后设 E2E_CHANNEL=bundled）`);
  if (present && !version) problems.push(`无法读取浏览器版本号（${policy.canonicalChannel} ${executable}）`);
  return {
    schemaVersion: BROWSER_IDENTITY_SCHEMA_VERSION,
    channel: policy.canonicalChannel,
    mode: policy.mode,
    policySource: policy.source,
    requestedChannel: policy.requested || null,
    launchMode: normalizedMode,
    kind,
    expectedKind: null,
    present,
    complete: present,
    fullPresent: present,
    executable,
    executableFingerprint: present ? statFingerprint(executable) : null,
    version,
    major: typeof version === 'string' ? version.split('.')[0] : null,
    expectedVersion: null,
    revision: null,
    expectedRevision: null,
    binaries: null,
    problems,
  };
}

/** 身份是否足以用于派发/执行（B02/B03/B08）：返回问题列表，空数组 = 通过。 */
export function browserIdentityProblems(identity, { requireComplete = true, expectedLaunchMode = 'headless' } = {}) {
  const problems = [...(identity?.problems ?? [])];
  if (!identity) return ['缺少浏览器身份记录'];
  if (identity.channel === 'invalid' || identity.policyError) return problems.length ? problems : ['浏览器渠道策略无效：' + (identity.policyError ?? 'unknown')];
  if (!identity.present) problems.push('浏览器不可用（present=false）');
  if (requireComplete && identity.mode === 'bundled' && !identity.complete) problems.push('锁定浏览器安装不完整（chromium 与 chromium-headless-shell 都要在）');
  if (!identity.version && !problems.some((p) => p.includes('版本'))) problems.push(`无法读取浏览器版本号（${identity.kind ?? identity.channel}）`);
  if (identity.mode === 'bundled') {
    if (!identity.expectedVersion) problems.push('没有锁定的浏览器完整版本');
    if (!identity.expectedRevision) problems.push('没有锁定的浏览器 revision');
    if (identity.expectedVersion && identity.version && identity.version !== identity.expectedVersion) problems.push(`浏览器完整版本不符：实际 ${identity.version}，期望 ${identity.expectedVersion}`);
    if (identity.expectedRevision && identity.revision && identity.revision !== identity.expectedRevision) problems.push(`浏览器 revision 不符：实际 ${identity.revision}，期望 ${identity.expectedRevision}`);
    if (identity.expectedKind && identity.kind && identity.expectedKind !== identity.kind) problems.push(`浏览器种类不符：实际 ${identity.kind}，期望 ${identity.expectedKind}`);
  }
  if (expectedLaunchMode && identity.launchMode && identity.launchMode !== expectedLaunchMode) {
    problems.push(`浏览器启动模式不符：实际 ${identity.launchMode}，期望 ${expectedLaunchMode}`);
  }
  return [...new Set(problems)];
}

/**
 * 身份的比较键：跨机合成与证据签名用（不含机器私有路径/指纹）。
 * - bundled：canonical channel + 实际完整版本 + revision + 二进制种类 + 启动模式，都要一致；
 * - 系统渠道（chrome）：只比渠道、二进制种类、启动模式——各台机器的系统 Chrome 版本不要求一致，
 *   实际完整版本另记在报告的 identity.version 里。
 */
export function browserIdentityClass(identity) {
  if (!identity) return null;
  if (identity.channel === 'invalid') return ['invalid', identity.policyError ?? null];
  if (identity.mode === 'bundled') {
    return [
      identity.channel ?? null,
      identity.version ?? null,
      identity.revision ?? null,
      identity.kind ?? null,
      identity.launchMode ?? null,
    ];
  }
  return [identity.channel ?? null, identity.kind ?? null, identity.launchMode ?? null];
}

/** 供 check-env.ps1 / browser:install --check 等只读体检用的纯 JSON 输出。 */
export function inspectBrowserPolicy(root, { env = process.env } = {}) {
  const lock = readPlaywrightLock(root);
  const identity = probeBrowserIdentity(root, { env, lock });
  return { lock, identity, problems: [...new Set([...lock.problems, ...browserIdentityProblems(identity)])] };
}

// 直接运行（node tools/playwright/browser-policy.mjs [--root <dir>] [--json]）：只读打印锁定信息与真实身份
function isMain() {
  try {
    return Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href.toLowerCase() === import.meta.url.toLowerCase();
  } catch {
    return false;
  }
}

if (isMain()) {
  const args = process.argv.slice(2);
  let root = process.cwd();
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--root' && args[index + 1]) { root = args[++index]; continue; }
    if (args[index].startsWith('--root=')) { root = args[index].slice('--root='.length); continue; }
  }
  const result = inspectBrowserPolicy(root);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.problems.length ? 1 : 0;
}
