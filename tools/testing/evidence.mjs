import { verificationCoverage } from './verify-options.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch, platform, release } from 'node:os';
import { dirname, join } from 'node:path';
import { repoRuntimeForGitDir } from '../agent/state.mjs';
import {
  DEFAULT_CHANNEL, browserIdentityClass, browserIdentityProblems, executableVersion as browserExecutableVersion,
  probeBrowserIdentity, readPlaywrightLock, resolveBrowserPolicy,
} from '../playwright/browser-policy.mjs';
import { ipadViewport } from './registry.mjs';

// 机器私有/运行私有：等待倍率和运行归属各台可以不同；PLAYWRIGHT_BROWSERS_PATH 是这台机器的浏览器缓存路径，
// 由身份契约（browserIdentityClass）表达，不进环境变量一致性比较。
// E2E_CHANNEL 单独归一（未设 / 空 / chrome 是同一个默认策略，不进快照；显式 bundled 是另一种浏览器，要进快照），
// 见 normalizedEnvironment；其它 PLAYWRIGHT_* 变量仍然算。
// E2E_SCRATCH_ROOT 也是机器私有的（远程验证把它指到仓库旁边的专用目录，避开会被外部程序清理的 %TEMP%）：不影响用例语义，不进快照
const EXCLUDED_ENV_KEYS = /^(?:E2E_PORT|E2E_RUN_ID|E2E_RUN_OWNER|E2E_REUSE_SERVER|E2E_ARTIFACTS_DIR|E2E_SCRATCH_ROOT|E2E_METRICS_FILE|E2E_TIMEOUT_SCALE|E2E_TIMEOUT_SCALE_SOURCE|E2E_TIMEOUT_MACHINE|E2E_TIMEOUT_POLICY|PLAYWRIGHT_JSON_OUTPUT_FILE|PLAYWRIGHT_BROWSERS_PATH)$/i;
const INCLUDED_ENV_KEYS = /^(?:E2E_|PLAYWRIGHT_|PW_TEST_|VITE_|TZ$|NODE_OPTIONS$|CI$)/i;

// 60 号 §8.3 / §8.4：审阅记录的逻辑只有一份（纯 .mjs，工具链不能 import .ts），命令（tools/visual-review.mjs）、
// TS 侧（report/review.ts）和这里的证据校验共用；这里只做只读核对（verifyReviews 的重算写回留给命令）。
// 按需加载：夹具仓库 / 老分支没有 dynamic-visual 目录（它们也不会出现 plan.dynamicVisual），不能因为模块解析失败把整个工具链带走
let dvStore = null;
try {
  dvStore = await import('../../game-client/tests/dynamic-visual/report/review-store.mjs');
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}

// 复用同一份指纹函数（visualInputFingerprint）与依赖展开（runnerDependencies）：避免两套实现
let dvSelection = null;
try {
  dvSelection = await import('../../game-client/tests/dynamic-visual/selection.mjs');
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function packageVersion(root, directory, name) {
  try {
    return JSON.parse(readFileSync(join(root, directory, 'node_modules', name, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

export function executableVersion(executable) {
  return browserExecutableVersion(executable);
}

export function readBrowsersLock(root) {
  try {
    const lock = readPlaywrightLock(root);
    const byName = {};
    for (const [name, meta] of Object.entries(lock.binaries ?? {})) {
      if (meta) byName[name] = { name, revision: meta.revision, browserVersion: meta.browserVersion, title: meta.title };
    }
    return byName;
  } catch {
    return {};
  }
}

/**
 * 几份锁文件的内容哈希：各台机器装出来的依赖是不是同一套，看这个。
 * 换行不算内容：同一份提交在 Windows 上按各台自己的 autocrlf 检出，工作区里可能这份是 CRLF、那份是 LF
 * （2026-12-10 三台全绿的一轮就因为这一项合不成一份报告），所以先统一成 LF 再算。
 */
export function lockfileDigest(root) {
  return digest(JSON.stringify(['package-lock.json', 'game-client/package-lock.json', 'game-server/package-lock.json']
    .map((name) => (existsSync(join(root, name)) ? digest(readFileSync(join(root, name), 'utf8').replace(/\r\n/g, '\n')) : null))));
}

export function cliConfigDigest(root) {
  const path = join(root, '.playwright', 'cli.config.json');
  if (!existsSync(path)) return null;
  return digest(readFileSync(path, 'utf8').replace(/\r\n/g, '\n'));
}

/**
 * 统一浏览器身份契约：默认用系统 Chrome（mode=system，各台机器版本不要求一致）；E2E_CHANNEL=bundled 用 Playwright 锁定
 * Chromium。
 * 保留 old callers 读的字段（channel/present/executable/version/major/expectedRevision/expectedVersion/
 * executableFingerprint/missingReason），并带完整契约：mode、launchMode、kind、expectedKind、revision、
 * complete、fullPresent、binaries、problems。
 */
export function detailedBrowserIdentity(root, env = process.env, { launchMode = 'headless' } = {}) {
  const lock = readPlaywrightLock(root);
  const identity = probeBrowserIdentity(root, { env, launchMode, lock });
  const problems = [...(identity.problems ?? [])];
  let missingReason;
  if (!identity.present) missingReason = identity.policyError ?? problems[0] ?? `缺少浏览器 channel=${identity.channel}`;
  else if (identity.mode === 'bundled' && !identity.complete) missingReason = problems[0] ?? '锁定浏览器安装不完整';
  return {
    ...identity,
    problems,
    ...(missingReason ? { missingReason } : {}),
  };
}

function browserIdentity(root) {
  const id = detailedBrowserIdentity(root);
  const binaries = id.binaries
    ? Object.fromEntries(Object.entries(id.binaries).map(([name, info]) => [name, {
      present: Boolean(info?.present),
      version: info?.version ?? null,
      revision: info?.revision ?? null,
      expectedRevision: info?.expectedRevision ?? null,
      expectedVersion: info?.expectedVersion ?? null,
    }]))
    : null;
  const identity = {
    schemaVersion: id.schemaVersion,
    channel: id.channel,
    mode: id.mode,
    launchMode: id.launchMode,
    kind: id.kind ?? null,
    expectedKind: id.expectedKind ?? null,
    version: id.version ?? null,
    major: id.major ?? null,
    expectedVersion: id.expectedVersion ?? null,
    revision: id.revision ?? null,
    expectedRevision: id.expectedRevision ?? null,
    ...(binaries ? { binaries } : {}),
    ...(id.mode === 'diagnostic' ? { diagnostic: true } : {}),
    ...(id.policyError ? { policyError: id.policyError } : {}),
    ...(id.executableFingerprint ? { executableFingerprint: id.executableFingerprint } : {}),
    ...(id.problems?.length ? { problems: id.problems } : {}),
  };
  return { identity, problems: browserIdentityProblems(id) };
}

/** 归一后的环境变量快照：排除机器私有/运行私有项；E2E_CHANNEL 未设 / 空与显式 chrome 是同一个默认策略（不进快照），显式 bundled 要进快照。 */
export function normalizedEnvironment(env = process.env) {
  let policy = null;
  try { policy = resolveBrowserPolicy(env); } catch { policy = null; }
  return Object.keys(env)
    .filter((key) => INCLUDED_ENV_KEYS.test(key))
    .filter((key) => !EXCLUDED_ENV_KEYS.test(key))
    .filter((key) => key !== 'E2E_CHANNEL' || (policy && policy.canonicalChannel !== DEFAULT_CHANNEL))
    .sort()
    .map((key) => [key, digest(key === 'E2E_CHANNEL' && policy ? policy.canonicalChannel : String(env[key]))]);
}

function sqliteAvailable(root) {
  try {
    const require = createRequire(join(root, 'package.json'));
    require('node:sqlite');
    return true;
  } catch {
    return false;
  }
}

export function inspectMachineEnvironment(root, { env = process.env } = {}) {
  const lock = readPlaywrightLock(root);
  const playwright = packageVersion(root, '.', 'playwright');
  const playwrightTest = packageVersion(root, '.', '@playwright/test');
  const playwrightCore = packageVersion(root, '.', 'playwright-core');
  const gameVitest = packageVersion(root, 'game-client', 'vitest');
  const serverVitest = packageVersion(root, 'game-server', 'vitest');
  const vite = packageVersion(root, 'game-client', 'vite');
  const typeScript = packageVersion(root, 'game-client', 'typescript');
  const serverTypeScript = packageVersion(root, 'game-server', 'typescript');
  const sqliteReady = sqliteAvailable(root);
  const playwrightAligned = Boolean(playwright && playwright === playwrightTest && playwright === playwrightCore) && lock.aligned;
  const packagesMatchLock = Boolean(lock.matchesLock);
  const depsReady = Boolean(playwrightAligned && packagesMatchLock && gameVitest && serverVitest && vite && typeScript && sqliteReady);
  let canonicalChannel = 'invalid';
  try {
    canonicalChannel = resolveBrowserPolicy(env).canonicalChannel;
  } catch {
    canonicalChannel = 'invalid';
  }

  return {
    node: {
      version: process.version,
      major: process.version.replace(/^v/, '').split('.')[0],
    },
    sqliteReady,
    packages: {
      playwright,
      playwrightTest,
      playwrightCore,
      playwrightLocked: lock.locked?.playwright ?? null,
      playwrightAligned,
      matchesLock: packagesMatchLock,
      gameVitest,
      serverVitest,
      vite,
      typeScript,
      serverTypeScript,
      depsReady,
      lockProblems: lock.problems,
    },
    browser: detailedBrowserIdentity(root, env),
    viewport: ipadViewport,
    launchConfig: {
      channel: canonicalChannel,
      launchMode: 'headless',
      headless: true,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      cliConfigDigest: cliConfigDigest(root),
    },
    lockfiles: lockfileDigest(root),
    environment: normalizedEnvironment(env),
    operatingSystem: [platform(), release(), arch()],
  };
}

function normalizeProbe(machineId, machineName, preflight) {
  if (preflight?.envProbe) {
    return { id: machineId, name: machineName, probe: preflight.envProbe, hasSha: preflight.hasSha ?? null, head: preflight.head ?? null };
  }
  const nodeStr = typeof preflight?.node === 'string' ? preflight.node.trim() : null;
  const chromeOk = Boolean(preflight?.chrome);
  const browser = preflight?.browser ?? {
    schemaVersion: 2,
    channel: DEFAULT_CHANNEL,
    mode: 'system',
    launchMode: 'headless',
    kind: DEFAULT_CHANNEL,
    present: false,
    complete: false,
    version: null,
    major: null,
    expectedRevision: null,
    expectedVersion: null,
    missingReason: '测试服没有返回浏览器身份探针（envProbe）',
  };
  return {
    id: machineId,
    name: machineName,
    hasSha: preflight?.hasSha ?? null,
    head: preflight?.head ?? null,
    probe: {
      node: nodeStr ? { version: nodeStr, major: nodeStr.replace(/^v/, '').split('.')[0] } : null,
      sqliteReady: preflight?.sqliteReady ?? null,
      packages: preflight?.packages ?? null,
      browser,
      ...(chromeOk ? {} : {}),
      viewport: preflight?.viewport ?? ipadViewport,
      launchConfig: preflight?.launchConfig ?? null,
      lockfiles: preflight?.lockfiles ?? null,
      environment: preflight?.environment ?? [],
      operatingSystem: preflight?.operatingSystem ?? null,
    },
  };
}

const playwrightPackages = ['playwright', 'playwrightTest', 'playwrightCore'];

/** Preflight only the dependencies used by the planned phases. */
export function dispatchRequirements(plan) {
  const phases = new Set(plan.tests.map(({ id }) => id));
  const requireBrowser = phases.has('game-e2e') || phases.has('browser-check');
  const requiredPackages = [
    ...(requireBrowser ? playwrightPackages : []),
    ...(phases.has('game-unit') ? ['gameVitest'] : []),
    ...(phases.has('game-build') ? ['vite'] : []),
    ...(phases.has('game-build') || phases.has('game-typecheck') ? ['typeScript'] : []),
    ...(phases.has('server-unit') ? ['serverVitest'] : []),
    ...(phases.has('server-build') || phases.has('server-typecheck') ? ['serverTypeScript'] : []),
  ];
  return { requireBrowser, requiredPackages, requireSqlite: phases.has('server-unit') || phases.has('game-e2e') };
}

export function evaluateDispatchCompatibility(localProbe, remoteMachines = [], {
  requireBrowser = true, requiredPackages = null, requireSqlite = true, snapshotSha = null,
} = {}) {
  const participants = [
    { id: 'local', name: '本机', probe: localProbe, head: snapshotSha },
    ...remoteMachines.map((m) => normalizeProbe(m.id, m.name ?? m.id, m.preflight ?? {})),
  ];

  const problems = [];
  const machineProblems = new Map();
  const mismatches = [];
  const addMachineProblem = (id, msg) => {
    const list = machineProblems.get(id) ?? [];
    list.push(msg);
    machineProblems.set(id, list);
    problems.push(msg);
  };

  for (const p of participants) {
    const probe = p.probe ?? {};
    if (!probe.node?.version) addMachineProblem(p.id, `${p.name} 缺少 Node`);
    if (requireSqlite && probe.sqliteReady === false) addMachineProblem(p.id, `${p.name} 缺少 node:sqlite`);
    if (requiredPackages !== null) {
      const missing = requiredPackages.filter((name) => !probe.packages?.[name]);
      if (missing.length) addMachineProblem(p.id, p.name + '：缺少依赖 ' + missing.join('/'));
      else if (probe.packages && requiredPackages.includes('playwright')) {
        if (!probe.packages.playwrightAligned) addMachineProblem(p.id, p.name + '：Playwright 三包版本不一致');
        else if (probe.packages.matchesLock === false) addMachineProblem(p.id, p.name + '：Playwright 三包与根 lockfile 不一致');
        else if (probe.packages.lockProblems?.length) addMachineProblem(p.id, p.name + '：' + probe.packages.lockProblems.join('；'));
      }
    } else if (probe.packages && !probe.packages.depsReady) {
      const missing = ['playwright', 'playwrightTest', 'playwrightCore', 'gameVitest', 'serverVitest', 'vite', 'typeScript']
        .filter((k) => !probe.packages[k]);
      let why;
      if (missing.length) why = `缺少依赖 ${missing.join('/')}`;
      else if (!probe.packages.playwrightAligned) why = 'Playwright 三包版本不一致';
      else if (probe.packages.matchesLock === false) why = 'Playwright 三包与根 lockfile 不一致';
      else if (Array.isArray(probe.packages.lockProblems) && probe.packages.lockProblems.length) why = probe.packages.lockProblems.join('；');
      else why = '构建依赖未就绪';
      addMachineProblem(p.id, `${p.name}：${why}`);
    } else if (probe.packages && probe.packages.matchesLock === false) {
      addMachineProblem(p.id, `${p.name}：Playwright 三包与根 lockfile 不一致`);
    } else if (probe.packages && Array.isArray(probe.packages.lockProblems) && probe.packages.lockProblems.length) {
      addMachineProblem(p.id, `${p.name}：${probe.packages.lockProblems.join('；')}`);
    }
    if (requireBrowser) {
      const br = probe.browser;
      if (br && (br.channel === 'invalid' || br.policyError)) {
        addMachineProblem(p.id, `${p.name}：${br.policyError ?? '浏览器渠道策略无效'}`);
      } else if (!br || !br.present) {
        const hint = br?.missingReason
          ?? (br?.expectedVersion ? `缺少浏览器 ${br?.channel ?? 'bundled'} (${br.expectedRevision ? br.expectedRevision + ' / ' : ''}${br.expectedVersion})` : `缺少浏览器 ${br?.channel ?? 'bundled'}`);
        addMachineProblem(p.id, `${p.name}：${hint}`);
      } else {
        const launchMode = probe.launchConfig?.launchMode === 'headed' || probe.launchConfig?.headless === false ? 'headed' : 'headless';
        const identityProblems = browserIdentityProblems(br, { requireComplete: true, expectedLaunchMode: launchMode });
        const seen = new Set();
        for (const problem of [...identityProblems, ...(br.problems ?? [])]) {
          if (seen.has(problem)) continue;
          seen.add(problem);
          addMachineProblem(p.id, `${p.name}：${problem}`);
        }
      }
    }
  }

  if (participants.length >= 2) {
    const compareScalar = (field, getter) => {
      const vals = participants.map((p) => getter(p.probe));
      if (vals.every((v) => v === null || v === undefined)) return;
      const serialized = vals.map((v) => (v === undefined ? null : v));
      if (new Set(serialized.map((v) => JSON.stringify(v))).size > 1) {
        const values = participants.map((p, i) => ({ machine: p.name, value: serialized[i] }));
        mismatches.push({ field, values });
        problems.push(`${field} 不一致：${values.map((v) => `${v.machine}=${JSON.stringify(v.value)}`).join('，')}`);
      }
    };

    compareScalar('nodeMajor', (probe) => probe.node?.major ?? null);
    if (requiredPackages === null || requiredPackages.includes('playwright')) {
      compareScalar('playwright', (probe) => probe.packages?.playwright ?? null);
      compareScalar('playwrightLocked', (probe) => probe.packages?.playwrightLocked ?? null);
    }
    compareScalar('viewport', (probe) => probe.viewport ?? null);
    compareScalar('lockfiles', (probe) => probe.lockfiles ?? null);
    compareScalar('platform', (probe) => probe.operatingSystem?.[0] ?? null);
    compareScalar('arch', (probe) => probe.operatingSystem?.[2] ?? null);

    if (requireBrowser) {
      // 身份比较键（browserIdentityClass）：bundled 比完整身份（canonical channel、实际完整版本、revision、二进制种类、launch mode）；
      // 系统 Chrome 只比渠道、种类和 launch mode——各台机器的 Chrome 版本不要求一致（自动更新有先有后）
      compareScalar('browser', (probe) => browserIdentityClass(probe.browser));
      compareScalar('browserLock', (probe) => {
        const br = probe.browser;
        if (!br) return null;
        return [br.mode ?? null, br.expectedRevision ?? null, br.expectedVersion ?? null];
      });
    }

    for (const subField of ['channel', 'launchMode', 'headless', 'locale', 'timezoneId', 'cliConfigDigest']) {
      const vals = participants.map((p) => p.probe?.launchConfig?.[subField] ?? null);
      // launchMode/headless 在老式合成探针里可能都没有：都为 null 时不报
      if (vals.every((v) => v === null || v === undefined)) continue;
      compareScalar(`launchConfig.${subField}`, (probe) => probe.launchConfig?.[subField] ?? null);
    }

    compareScalar('environment', (probe) => (probe.environment ?? []).map(([k]) => k).sort());
    const allEnvKeys = new Set(participants.flatMap((p) => (p.probe.environment ?? []).map(([k]) => k)));
    const diffEnvVars = [];
    for (const key of [...allEnvKeys].sort()) {
      const vals = participants.map((p) => p.probe.environment?.find(([k]) => k === key)?.[1] ?? null);
      if (new Set(vals).size > 1) diffEnvVars.push(key);
    }
    if (diffEnvVars.length) {
      mismatches.push({ field: 'environmentValues', variables: diffEnvVars });
      problems.push(`环境变量值不一致：${diffEnvVars.join('、')}`);
    }
  }

  const approvalSuggestions = [];
  if (mismatches.some((m) => m.field === 'browser' || m.field === 'browserLock' || m.field.startsWith('launchConfig.channel') || m.field.startsWith('launchConfig.launchMode'))) {
    approvalSuggestions.push(
      '默认用各台机器自己的系统 Chrome（E2E_CHANNEL 未设 / chrome）：参与合成的机器必须同一渠道，系统 Chrome 的版本不要求一致；缺少系统 Chrome 的机器装 Google Chrome，或在各台机器统一设 E2E_CHANNEL=bundled 并执行 npm run browser:install',
      'E2E_CHANNEL=bundled 的机器之间必须同一完整版本/revision/kind/launch mode；bundled 与 chrome 的结果不能合成同一份报告',
    );
  }

  return {
    compatible: problems.length === 0,
    problems,
    machineProblems,
    mismatches,
    approvalSuggestions,
  };
}

export function executionContext(root, plan) {
  let browser = null;
  let browserProblems = [];
  if (plan.viewports.length) {
    const resolved = browserIdentity(root);
    browser = resolved.identity;
    browserProblems = resolved.problems;
  }
  const tools = {
    node: process.version,
    npm: process.env.npm_config_user_agent?.split(' ')[0] ?? null,
    playwright: packageVersion(root, '.', 'playwright'),
    gameVitest: packageVersion(root, 'game-client', 'vitest'),
    serverVitest: packageVersion(root, 'game-server', 'vitest'),
    vite: packageVersion(root, 'game-client', 'vite'),
    typeScript: packageVersion(root, 'game-client', 'typescript'),
    browser,
  };
  const environment = normalizedEnvironment(process.env);
  const localConfig = ['.env', '.env.local', '.env.production', '.env.production.local'].flatMap((name) =>
    ['', 'game-client', 'game-server'].map((directory) => join(directory, name)))
    .filter((name) => existsSync(join(root, name)))
    .map((name) => [name, digest(readFileSync(join(root, name)))]);
  return {
    tools,
    environment,
    localConfig,
    lockfiles: lockfileDigest(root),
    operatingSystem: [platform(), release(), arch()],
    reusable: (!plan.viewports.length || (!!browser?.executableFingerprint && browserProblems.length === 0)),
  };
}

/**
 * 多机可合成等价白名单（44 号 §7.3；2026-12-18 V3 改为系统 Chrome 默认）：几台机器各自跑一部分的结果能不能合成同一份报告，
 * 只比这几项——浏览器的比较键（browserIdentityClass：系统 Chrome 只比渠道/种类/启动模式，版本不要求一致；bundled 比完整身份）、
 * Playwright 版本、Node 大版本、主平台和架构、锁文件哈希、会影响测试行为的那些环境变量。
 * Chrome 装在哪个目录、文件的修改时间、系统补丁号属于机器私有，不出现在这一层；系统 Chrome 的完整版本号另记在报告里。
 * 单机的证据键（evidenceKey）照旧整份 context 都算，不放宽。
 * 45 号 §3.1：等待倍率（E2E_TIMEOUT_SCALE 等）和运行归属（E2E_RUN_OWNER）也属于机器私有——各台可以不同，
 * 不进这一层（executionContext 的环境快照里已经排除），实际用的倍率另记在报告的 timeoutPolicy 里。
 */
export function environmentClass(context) {
  if (!context) return null;
  const tools = context.tools ?? {};
  const [platformName, , architecture] = context.operatingSystem ?? [];
  return {
    // 浏览器比较键：bundled 是完整身份（canonical channel、完整版本、revision、binary kind、launch mode），系统 Chrome 不含版本；机器私有路径/指纹不进这里
    browser: tools.browser ? browserIdentityClass(tools.browser) : null,
    playwright: tools.playwright ?? null,
    nodeMajor: typeof tools.node === 'string' ? tools.node.replace(/^v/, '').split('.')[0] : null,
    platform: platformName ?? null,
    arch: architecture ?? null,
    lockfiles: context.lockfiles ?? null,
    environment: (context.environment ?? []).map(([name]) => name).sort(),
  };
}

/** 白名单里 environment 这一项的差别：名字列表不一样、或者同名变量在各台机器上的值（哈希）不一样 */
export function environmentDifferences(contexts) {
  const names = new Set(contexts.flatMap((context) => (context?.environment ?? []).map(([name]) => name)));
  const differences = [];
  for (const name of [...names].sort()) {
    const values = contexts.map((context) => context?.environment?.find(([key]) => key === name)?.[1] ?? null);
    if (new Set(values).size > 1) differences.push(name);
  }
  return differences;
}

export function evidenceKey(plan, context) {
  const parts = [plan.schemaVersion, plan.policyVersion, plan.workspaceFingerprint, plan.tests];
  const coverage = verificationCoverage(plan);
  if (coverage !== 'focused') parts.push(['coverage', coverage]);
  // 46 号 §8.3：带强制回归集合的计划把集合和清单摘要也算进键（清单、用例标题变了证据就过期）；没带的计划和以前的键一字不差
  if (plan.regression?.mandatory.length) parts.push([plan.regression.taskIds, plan.regression.manifestDigest, plan.regression.mandatory]);
  // 60 号 §8.2 / §8.4：选中了动态视觉 case 的计划把「选中哪些 case、怎么分片、清单摘要」算进键——
  // 同一批测试文件里选了不同的 case 就是不同的证据；没选中（或没有清单）的计划和以前的键一字不差
  if (plan.dynamicVisual?.casesSelected) parts.push(['dynamicVisual', plan.dynamicVisual.selectionKey]);
  // --only home,supermarket 的计划把点名的域也算进键：它只验证了这几个模块，证据不能和整份专项的互换（没带 --only 的计划键不变）
  if (plan.only?.length) parts.push(['only', plan.only]);
  parts.push(context);
  return digest(JSON.stringify(parts));
}

export function reportRoot(plan) {
  return join(repoRuntimeForGitDir(plan.repoId), 'reports');
}

/** 本机 verify 报告保留策略：只清理超过 minAgeMs 且超出最近 keep 个名额的旧 run 目录；不动 evidence 索引与活跃/新目录 */
export function pruneReports(reportsDir, { keep = 30, minAgeMs = 24 * 3600 * 1000, now = Date.now(), exclude = [] } = {}) {
  let entries;
  try { entries = readdirSync(reportsDir, { withFileTypes: true }); } catch { return []; }
  const skip = new Set([...exclude, 'evidence']);
  const candidates = [];
  for (const e of entries) {
    if (!e.isDirectory() || skip.has(e.name)) continue;
    try {
      const st = statSync(join(reportsDir, e.name));
      candidates.push({ name: e.name, mtimeMs: st.mtimeMs });
    } catch { /* 被并发清理则跳过 */ }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const removed = [];
  for (const item of candidates.slice(Math.max(0, keep))) {
    if (now - item.mtimeMs < minAgeMs) continue;
    try {
      rmSync(join(reportsDir, item.name), { recursive: true, force: true });
      removed.push(item.name);
    } catch { /* 占用中目录不强删 */ }
  }
  return removed;
}

export function writeReport(path, document) {
  const file = path + '.' + randomUUID() + '.tmp';
  writeFileSync(file, JSON.stringify(document, null, 2) + '\n', { flag: 'wx' });
  renameSync(file, path);
}

export function saveEvidence(plan, context, reportPath) {
  if (!context.reusable) return;
  const directory = join(reportRoot(plan), 'evidence');
  mkdirSync(directory, { recursive: true });
  writeReport(join(directory, evidenceKey(plan, context) + '.json'), { reportPath });
}

// ---------------------------------------------------------------------------
// 60 号 §8.3 / §8.4（U60-07）：动态视觉证据的状态机与校验
//
// visualInspection（报告的字段）：notPerformed（没有动态阶段 / 没采集）→ capturePassed（采集自动全绿、无人签收）
// → reviewPending（签了一部分）→ complete（全部签收 PASS）；任何一档失败（产品缺陷或签收 FAIL）是 failed。
// 采集那一轮差签收时整体是 blocked（不是 passed），但把「采集证据」留下来；readEvidenceDetail 读它时重新核对
// 审阅记录：签全了才算有效证据（复用，不再重跑），没签全 / 对不上 / 被改过一律读不出——
// 未审阅或过期的运行永远不会被当成已通过的证据。
// ---------------------------------------------------------------------------

/** 审阅状态要不要挡住「通过」：capturePassed / reviewPending 都是「采集过了、审阅没签全」 */
export const REVIEW_PENDING_STATES = Object.freeze(['capturePassed', 'reviewPending']);
export const isReviewPending = (state) => REVIEW_PENDING_STATES.includes(state);

/**
 * 只读核对一个采集目录（<...>/<specKey>/，含 manifest.json / summary.json / metrics.json / reviews.json）。
 * 和 review-store.mjs 的 verifyReviews 同一套规则，但不写任何文件（证据校验不该改证据）。
 * 返回 { ok, dir, reviewStatus, caseHashes, problems }；读不出来时 reviewStatus 是 'unreadable'。
 * light = true 时不核对产物哈希（runner / distribute 只要状态显示；证据校验和 visual:review 照旧全量核对）。
 */
export function dynamicReviewState(specDir, { light = false } = {}) {
  if (!dvStore) return { ok: false, dir: specDir, reviewStatus: 'unreadable', caseHashes: [], problems: ['the dynamic visual framework is not present in this checkout'] };
  const { loadReviewRun, readReviewStore, caseDirName, computeReviewStatus, deepEqual, applyReview, validateReview, verifyCaseArtifacts } = dvStore;
  let run;
  try {
    run = loadReviewRun(specDir);
  } catch (error) {
    return { ok: false, dir: specDir, reviewStatus: 'unreadable', caseHashes: [], problems: [error.message] };
  }
  const { manifest, summary, rootDir } = run;
  let store;
  try {
    store = readReviewStore(rootDir);
  } catch (error) {
    return { ok: false, dir: specDir, reviewStatus: 'unreadable', caseHashes: [], problems: [error.message] };
  }
  const problems = [];
  const caseHashes = [];
  const seen = new Set();
  for (const c of manifest.cases) {
    caseHashes.push(c.caseHash);
    seen.add(c.caseHash);
    // 产物路径 / 大小 / SHA-256（缺帧、缺录像、改图、路径穿越都点名）
    if (!light) {
      const evidence = verifyCaseArtifacts(rootDir, caseDirName(c, summary), c);
      problems.push(...evidence.problems);
    }
    const rec = store.records[c.caseHash];
    if (!rec) {
      // manifest 里的 review 必须来自 reviews.json（手写一条不算签收）
      if (c.review) problems.push(`case ${c.caseHash}: manifest.json carries a review by "${c.review.reviewer}" that was never signed through visual:review`);
      continue;
    }
    // 签收时的绑定（提交 / 工作区指纹 / 输入指纹 / 协议 / 策略）必须和这一趟一致：依赖 / 协议 / 环境变了，旧签收失效
    for (const key of ['head', 'workspaceFingerprint', 'inputFingerprint', 'protocolVersion', 'policyVersion']) {
      if ((rec.binding[key] ?? null) !== (manifest[key] ?? null)) {
        problems.push(`case ${c.caseHash}: review by "${rec.record.reviewer}" was signed against ${key} "${rec.binding[key] ?? '<none>'}" but this report has "${manifest[key] ?? '<none>'}"`);
      }
    }
    if (!c.review || !deepEqual(c.review, rec.record)) {
      problems.push(`case ${c.caseHash}: the review in manifest.json differs from the signed record in reviews.json`);
    } else {
      const applied = applyReview(c, rec.record);
      if (c.finalVerdict !== applied.finalVerdict) {
        problems.push(`case ${c.caseHash}: finalVerdict "${c.finalVerdict}" was not derived from the signed review (${applied.finalVerdict})`);
      }
    }
    // 记录本身仍然成立（覆盖的帧 / 倍率 / 自动结论）：审阅后产物被重采成另一个样子，签收不作数
    const validation = validateReview(c, rec.record, { inputFingerprint: manifest.inputFingerprint });
    for (const p of validation.problems) problems.push(`case ${c.caseHash}: ${p.message}`);
  }
  // reviews.json 里不属于这一趟的记录（重复 / 外来签收）
  for (const hash of Object.keys(store.records)) {
    if (!seen.has(hash)) problems.push(`reviews.json has a record for case ${hash}, which is not part of this report`);
  }
  return {
    ok: problems.length === 0, dir: specDir, reviewStatus: computeReviewStatus(manifest.cases), caseHashes, problems,
    // 这一趟采集绑定的输入指纹（spec 把计划里 runner 的 inputFingerprint 交给 VisualRun.open；整份文件的冒烟规格没有计划指纹时是 undefined）
    ...(manifest.inputFingerprint !== undefined ? { inputFingerprint: manifest.inputFingerprint } : {}),
  };
}

/**
 * 扫一趟的稳定证据根（<runDir>/dynamic/）：每个含 manifest.json 的子目录是一个 spec 的采集。
 * 返回 [{ specKey, file, dir, reviewStatus, caseHashes, problems }]，按 specKey 排序。
 */
export function collectDynamicCaptures(artifactsRoot, { light = false } = {}) {
  if (!artifactsRoot || !existsSync(artifactsRoot)) return [];
  const specs = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const sub = join(dir, entry.name);
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (existsSync(join(sub, 'manifest.json'))) {
        const state = dynamicReviewState(sub, { light });
        specs.push({ specKey: key, file: `game-client/tests/e2e/${key}.spec.ts`, dir: sub, reviewStatus: state.reviewStatus, caseHashes: state.caseHashes, problems: state.problems });
      } else {
        walk(sub, key);
      }
    }
  };
  walk(artifactsRoot, '');
  return specs.sort((a, b) => a.specKey.localeCompare(b.specKey, 'en'));
}

/** 几份采集合成一个 visualInspection：失败 > 未签全 > 全签；没采集 = notPerformed（没有动态阶段的老报告也停在这） */
export function aggregateVisualInspection(specs) {
  if (!specs.length) return 'notPerformed';
  if (specs.some((spec) => spec.reviewStatus === 'failed' || spec.reviewStatus === 'unreadable')) return 'failed';
  if (specs.every((spec) => spec.reviewStatus === 'complete')) return 'complete';
  if (specs.some((spec) => spec.reviewStatus === 'partial')) return 'reviewPending';
  return 'capturePassed';
}

/**
 * 计划里被选中的动态视觉 e2e spec（2026-12-19 收口 T02）：按 case 选中的（count > 0）和整份文件的（wholeFile：它不按 case 选，
 * 在计划的端到端文件清单里就是被选中了）都算。以前只认前一种，整份选中的 spec 没有采集也过得了证据门禁（第 8 轮报告漏了
 * `home.dynamic-visual-base` 的 6 个 case，状态仍是 passed）。
 */
function selectedDynamicRunners(plan) {
  const dynamic = plan?.dynamicVisual;
  if (!dynamic || dynamic.stale) return [];
  const e2eFiles = new Set((plan.tests ?? []).filter((phase) => phase.kind === 'e2e').flatMap((phase) => phase.files ?? []));
  return (dynamic.runners ?? []).filter((runner) => runner.kind === 'e2e' && (runner.wholeFile ? e2eFiles.has(runner.file) : runner.count > 0));
}

/**
 * 采集覆盖（只看报告里的条目，不读盘）：每个被选中的动态视觉 spec 都要有采集条目，按 case 选中的并集要等于计划选中的 case
 * （缺 case / 多 case 都不行），整份文件的至少有一个 case。runner.mjs / distribute.mjs 收尾时用它挡住「选中了却没有采集」的报告，
 * dynamicVisualEvidenceProblems 在它之上再读目录逐份全量核对。specs 是 [{ file, caseHashes, reviewStatus }]。返回问题列表（空 = 齐全）。
 */
export function dynamicVisualCoverageProblems(plan, specs) {
  const problems = [];
  const byFile = new Map();
  for (const spec of Array.isArray(specs) ? specs : []) {
    if (!byFile.has(spec.file)) byFile.set(spec.file, []);
    byFile.get(spec.file).push(spec);
  }
  for (const runner of selectedDynamicRunners(plan)) {
    const entries = byFile.get(runner.file) ?? [];
    if (!entries.length) {
      problems.push(runner.wholeFile
        ? `dynamic visual spec ${runner.file} was selected (whole file) but the report has no capture for it`
        : `dynamic visual spec ${runner.file} was selected (${runner.count} case(s)) but the report has no capture for it`);
      continue;
    }
    const seen = new Set(entries.flatMap((spec) => spec.caseHashes ?? []));
    const describe = (hash) => String(hash).slice(0, 12);
    if (runner.wholeFile) {
      if (!seen.size) problems.push(`${runner.file}: the capture contains no case`);
      continue;
    }
    const outside = [...seen].filter((hash) => !runner.cases.includes(hash));
    if (outside.length) problems.push(`${runner.file}: ${outside.length} captured case(s) are not in this plan's selection (${outside.slice(0, 3).map(describe).join(', ')})`);
    const missing = runner.cases.filter((hash) => !seen.has(hash));
    if (missing.length) problems.push(`${runner.file}: ${missing.length} selected case(s) were never captured (${missing.slice(0, 3).map(describe).join(', ')})`);
  }
  return problems;
}

function resolveImportTs(fromFile, specifier) {
  const base = join(dirname(fromFile), specifier);
  const candidates = base.endsWith('.js')
    ? [base.slice(0, -3) + '.ts', base.slice(0, -3) + '.mts', base]
    : [base, base + '.ts', base + '.mts', base + '.js'];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function parseImportMap(source) {
  const map = new Map();
  for (const match of source.matchAll(/import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g)) {
    const spec = match[2];
    for (const part of match[1].split(',')) {
      const cleaned = part.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '').trim();
      if (!cleaned || /^type\s+/.test(cleaned)) continue;
      const asMatch = cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/);
      if (asMatch) map.set(asMatch[2] ?? asMatch[1], { exported: asMatch[1], specifier: spec });
    }
  }
  return map;
}

function expandDependencyArray(filePath, varName, seen = new Set()) {
  const key = `${filePath}#${varName}`;
  if (seen.has(key) || !existsSync(filePath)) return null;
  seen.add(key);
  const source = readFileSync(filePath, 'utf8');
  const decl = source.match(new RegExp(`(?:export\\s+)?const\\s+${varName}\\b[^=]*=\\s*\\[([\\s\\S]*?)\\];`));
  if (!decl) {
    const imported = parseImportMap(source).get(varName);
    if (!imported) return null;
    const target = resolveImportTs(filePath, imported.specifier);
    return target ? expandDependencyArray(target, imported.exported, seen) : null;
  }
  const body = decl[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const out = [];
  for (const rawItem of body.split(',')) {
    const item = rawItem.trim();
    if (!item) continue;
    const spread = item.match(/^\.\.\.([A-Za-z_$][A-Za-z0-9_$]*)$/);
    if (spread) {
      const nested = expandDependencyArray(filePath, spread[1], seen);
      if (!nested) return null;
      out.push(...nested);
      continue;
    }
    const literal = item.match(/^(['"])([^'"]+)\1$/);
    if (literal) {
      out.push(literal[2]);
      continue;
    }
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(item)) {
      const strDecl = source.match(new RegExp(`(?:export\\s+)?const\\s+${item}\\b[^=]*=\\s*(['"])([^'"]+)\\1`));
      if (!strDecl) return null;
      out.push(strDecl[2]);
      continue;
    }
    return null;
  }
  return out;
}

/**
 * 从真实 spec 源码追踪它传给 VisualRun.open 的 `visualInputFingerprint(<VAR>, repoRootOf())` 参数（纯只读静态展开，
 * 零硬编码哈希或文件名）。仅在采集的 inputFingerprint 与计划的 runner.inputFingerprint 不同时用于判定：
 * 是否严格来自「重复依赖条目」或「严格超集依赖列表」这一确定性的计算口径差异，且文件内容逐字节（LF 归一后）
 * 与当前仓库完全一致。无法静态展开时返回 null，调用方按不匹配拒绝。
 */
export function resolveSpecDeclaredDependencies(repoRoot, specFile) {
  if (!repoRoot || !specFile) return null;
  const fullPath = join(repoRoot, specFile);
  if (!existsSync(fullPath)) return null;
  const source = readFileSync(fullPath, 'utf8');
  const calls = [...source.matchAll(/visualInputFingerprint\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*,/g)];
  if (!calls.length) return null;
  const names = new Set(calls.map((match) => match[1]));
  if (names.size !== 1) return null;
  return expandDependencyArray(fullPath, [...names][0]);
}

/**
 * 校验动态视觉采集的 inputFingerprint 是否绑定了本轮计划声明的真实输入（绝不跳过校验、绝不使用哈希白名单）：
 * - 与 plan runner.inputFingerprint 完全相等 → { ok: true, matchedBy: 'plan' }
 * - 不相等时（2026-12-19 根因：selection.mjs 的 visualInputFingerprint 未去重，且 pets spec 硬编码的依赖列表是
 *   manifest 依赖的严格超集），若能从当前仓库的真实 spec/scenario 源码静态展开其依赖列表，且满足：
 *     1) manifest 中的计划依赖集合 ⊆ spec 声明依赖集合（一条不漏）；
 *     2) 用同一个 visualInputFingerprint(specDeps, repoRoot) 在当前文件内容上重算的结果严格等于采集清单中的指纹；
 *   才判 { ok: true, matchedBy: 'spec-duplicate-deps' | 'spec-superset-deps', duplicates, extraDeps }。
 *   任何文件内容变动、缺依赖、伪造指纹或无法静态展开，一律返回 { ok: false }。
 */
export function verifyDynamicCaptureFingerprint(repoRoot, runner, captureFingerprint) {
  if (!runner?.inputFingerprint) return { ok: true, matchedBy: 'none' };
  // R04：计划要求输入指纹时，采集指纹缺失（undefined / null / ''）必须拒绝，不得静默跳过校验
  if (typeof captureFingerprint !== 'string' || !captureFingerprint) {
    return { ok: false, reason: 'missing-capture-fingerprint', message: `the capture is missing inputFingerprint, but this plan requires ${runner.inputFingerprint.slice(0, 12)}` };
  }
  if (captureFingerprint === runner.inputFingerprint) return { ok: true, matchedBy: 'plan' };
  if (!repoRoot || !dvSelection) return { ok: false, reason: 'mismatch', message: `the capture was bound to input ${captureFingerprint.slice(0, 12)} but the declared dependencies are ${runner.inputFingerprint.slice(0, 12)}` };
  const specDeps = resolveSpecDeclaredDependencies(repoRoot, runner.file);
  if (!specDeps) {
    return { ok: false, reason: 'mismatch', message: `the capture was bound to input ${captureFingerprint.slice(0, 12)} but the declared dependencies are ${runner.inputFingerprint.slice(0, 12)}` };
  }
  let index;
  try {
    index = dvSelection.readCaseIndex(repoRoot);
  } catch {
    index = null;
  }
  if (!index || index.stale || !index.manifest) {
    return { ok: false, reason: 'manifest-unavailable', message: `cannot prove input equivalence for ${runner.file}: dynamic-visual manifest is missing or stale` };
  }
  const planDeps = dvSelection.runnerDependencies(runner, index.manifest);
  const specSet = new Set(specDeps);
  const planSet = new Set(planDeps);
  const missingFromSpec = planDeps.filter((dep) => !specSet.has(dep));
  if (missingFromSpec.length) {
    return { ok: false, reason: 'missing-plan-deps', missingFromSpec, message: `${runner.file}: spec dependency list omits ${missingFromSpec.length} plan dependency(ies) (${missingFromSpec.slice(0, 3).join(', ')})` };
  }
  let specDeclaredFp;
  let dedupSpecFp;
  try {
    specDeclaredFp = dvSelection.visualInputFingerprint(specDeps, repoRoot);
    dedupSpecFp = dvSelection.visualInputFingerprint([...specSet], repoRoot);
  } catch (error) {
    return { ok: false, reason: 'dep-error', message: `${runner.file}: cannot recompute spec input fingerprint: ${error.message}` };
  }
  if (captureFingerprint !== specDeclaredFp) {
    return { ok: false, reason: 'mismatch', specDeclaredFp, message: `the capture was bound to input ${captureFingerprint.slice(0, 12)} but the declared dependencies are ${runner.inputFingerprint.slice(0, 12)} (spec-declared ${specDeclaredFp.slice(0, 12)})` };
  }
  const seen = new Set();
  const duplicates = [];
  for (const dep of specDeps) {
    if (seen.has(dep) && !duplicates.includes(dep)) duplicates.push(dep);
    seen.add(dep);
  }
  const extraDeps = [...specSet].filter((dep) => !planSet.has(dep)).sort();
  if (extraDeps.length === 0 && duplicates.length > 0 && dedupSpecFp === runner.inputFingerprint) {
    return { ok: true, matchedBy: 'spec-duplicate-deps', specDeclaredFp, duplicates, extraDeps };
  }
  if (extraDeps.length > 0) {
    return { ok: true, matchedBy: 'spec-superset-deps', specDeclaredFp, duplicates, extraDeps };
  }
  return { ok: false, reason: 'mismatch', specDeclaredFp, message: `the capture was bound to input ${captureFingerprint.slice(0, 12)} but the declared dependencies are ${runner.inputFingerprint.slice(0, 12)}` };
}

/**
 * 动态视觉证据校验（U60-07；2026-12-19 收口 T02 把整份文件的 spec 也纳入）：计划选了 case 时，报告里每个被选中的 runner 都必须有采集目录，
 * 且采集的 caseHash 集合 = 计划选中的集合（缺 case / 多 case 都不行），按 case 选中的还要和这一趟的输入指纹一致（声明的依赖变了，旧采集不算数）；
 * 每份采集的产物哈希、审阅记录、绑定、最终结论现在（读证据的这一刻）全部重新核对，审阅必须 complete（全部签收 PASS）。
 * 返回问题列表（空 = 有效）。
 */
export function dynamicVisualEvidenceProblems(plan, report, { root = null } = {}) {
  const dynamic = plan.dynamicVisual;
  if (!dynamic || dynamic.stale) return [];
  const problems = [];
  const captured = Array.isArray(report.dynamicVisual?.specs) ? report.dynamicVisual.specs : [];
  const byFile = new Map();
  for (const spec of captured) {
    if (!byFile.has(spec.file)) byFile.set(spec.file, []);
    byFile.get(spec.file).push(spec);
  }
  const expected = selectedDynamicRunners(plan);
  for (const runner of expected) {
    if (!byFile.has(runner.file)) problems.push(runner.wholeFile
      ? `dynamic visual spec ${runner.file} was selected (whole file) but the report has no capture for it`
      : `dynamic visual spec ${runner.file} was selected (${runner.count} case(s)) but the report has no capture for it`);
  }
  const statesByFile = new Map();
  for (const spec of captured) {
    // 测试服上采集的：先拉回本地（visual:review --pull）才核对得到；报告里记着远端路径
    if (!existsSync(spec.dir)) {
      problems.push(spec.remoteDir
        ? `${spec.file}: the capture on ${spec.machine ?? 'the test server'} (${spec.remoteDir}) has not been pulled to ${spec.dir} — run npm run visual:review -- --pull --report "<runDir>" first`
        : `${spec.file}: the capture directory ${spec.dir} is missing`);
      continue;
    }
    // 报告写下来的采集目录，读证据的这一刻重新核对（签收是采集之后发生的，状态可能已经变了）
    const state = dynamicReviewState(spec.dir);
    problems.push(...state.problems.map((problem) => `${spec.file}: ${problem}`));
    if (!statesByFile.has(spec.file)) statesByFile.set(spec.file, []);
    statesByFile.get(spec.file).push({ spec, state });
    const planned = (dynamic.runners ?? []).find((runner) => runner.file === spec.file && !runner.wholeFile);
    if (planned && planned.count > 0) {
      const extra = state.caseHashes.filter((hash) => !planned.cases.includes(hash));
      if (extra.length) problems.push(`${spec.file}: ${extra.length} captured case(s) are not in this plan's selection (${extra.slice(0, 3).map((hash) => hash.slice(0, 12)).join(', ')})`);
      // 采集绑定的是那一趟声明的依赖；与计划指纹一致、或经真实 spec 源码展开严格重算证明为「重复条目 / 严格超集」等价口径才通过（缺失一律拒绝）
      if (planned.inputFingerprint) {
        const fpCheck = verifyDynamicCaptureFingerprint(root, planned, state.inputFingerprint);
        if (!fpCheck.ok) {
          problems.push(`${spec.file}: ${fpCheck.reason === 'mismatch'
            ? `the capture was bound to input ${state.inputFingerprint.slice(0, 12)} but this plan's declared dependencies are ${planned.inputFingerprint.slice(0, 12)}${fpCheck.specDeclaredFp ? ` (spec-declared ${fpCheck.specDeclaredFp.slice(0, 12)})` : ''}`
            : fpCheck.message}`);
        }
      }
    }
    if (state.reviewStatus !== 'complete') {
      problems.push(`${spec.file}: visual review is ${state.reviewStatus}, not complete — review and sign off, then verify again (npm run visual:review -- --report "${spec.dir}")`);
    }
  }
  // T28：同一个 spec 的 case 可以来自多份分片采集（或在 merge 前按机器采）；并集必须等于计划且没有重复
  for (const runner of expected) {
    const entries = statesByFile.get(runner.file) ?? [];
    if (!entries.length) continue;
    const seen = new Map();
    for (const { spec, state } of entries) {
      for (const hash of state.caseHashes) {
        if (seen.has(hash) && seen.get(hash) !== spec.dir) {
          problems.push(`${runner.file}: case ${hash.slice(0, 12)} was captured by more than one capture (${seen.get(hash)} and ${spec.dir})`);
        } else {
          seen.set(hash, spec.dir);
        }
      }
    }
    const missing = runner.cases.filter((hash) => !seen.has(hash));
    if (missing.length) problems.push(`${runner.file}: ${missing.length} selected case(s) were never captured (${missing.slice(0, 3).map((hash) => hash.slice(0, 12)).join(', ')})`);
    if (runner.wholeFile && !seen.size) problems.push(`${runner.file}: the capture contains no case`);
  }
  return problems;
}

/**
 * readValidEvidence 的诊断形态：{ evidence, problems }。evidence 是 null 时 problems 说明为什么
 * （集成 / 发布门禁把原因带给用户；调用方只关心有没有就继续用 readValidEvidence）。
 */
export function readEvidenceDetail(root, plan, { context = executionContext(root, plan) } = {}) {
  if (plan.blocked.length) return { evidence: undefined, problems: ['the plan itself is blocked: ' + plan.blocked.join('; ')] };
  if (plan.historical) return { evidence: undefined, problems: ['a historical plan leaves no reusable evidence'] };
  if (!context.reusable) return { evidence: undefined, problems: ['this environment leaves no reusable evidence'] };
  const key = evidenceKey(plan, context);
  try {
    const record = JSON.parse(readFileSync(join(reportRoot(plan), 'evidence', key + '.json'), 'utf8'));
    const report = JSON.parse(readFileSync(record.reportPath, 'utf8'));
    const phasesOk = report.phases.length === plan.tests.length
      && report.phases.every((phase, index) => phase.id === plan.tests[index].id && phase.status === 'passed')
      && !report.unexpectedSkips;
    // 60 号 §8.3：采集全绿、只差签收的那一轮（blocked + visualInspection 是 capturePassed / reviewPending）
    // 也留了证据；读它时下面的 dynamicVisualEvidenceProblems 会核对审阅已签全
    const reviewPendingSaved = plan.dynamicVisual != null && report.status === 'blocked' && isReviewPending(report.visualInspection) && phasesOk;
    if (report.key !== key) return { evidence: undefined, problems: ['the stored report belongs to a different evidence key'] };
    if (!(report.status === 'passed' || reviewPendingSaved) || !phasesOk) {
      return { evidence: undefined, problems: [`the stored run is ${report.status}${report.unexpectedSkips ? ' with unexpected skips' : ''}, not a complete passed run`] };
    }
    const dynamicProblems = dynamicVisualEvidenceProblems(plan, report, { root });
    if (dynamicProblems.length) return { evidence: undefined, problems: dynamicProblems };
    return { evidence: { ...record, key, finishedAt: report.finishedAt, phases: report.phases }, problems: [] };
  } catch {
    return { evidence: undefined, problems: ['no stored evidence for this evidence key'] };
  }
}

export function readValidEvidence(root, plan, options) {
  return readEvidenceDetail(root, plan, options).evidence;
}

/**
 * --retry-failed 要对照的那一份之前的报告：id 是 runId（报告目录名），latest 取最近的一份（按目录的修改时间，
 * 和 estimate.mjs 的 readHistory 同一口径）。找不到、读不出来、不是一份完整报告时抛错，调用方按阻塞（退出码 2）报。
 */
export function readEarlierReport(plan, id = 'latest') {
  const directory = reportRoot(plan);
  let runId = id;
  if (id === 'latest') {
    let entries = [];
    try {
      entries = readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== 'evidence');
    } catch {
      entries = [];
    }
    const latest = entries
      .filter((entry) => existsSync(join(directory, entry.name, 'report.json')))
      .map((entry) => ({ name: entry.name, mtimeMs: statSync(join(directory, entry.name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    if (!latest) throw new Error(`--retry-failed：${directory} 下没有之前的报告可以对照`);
    runId = latest.name;
  }
  const path = join(directory, runId, 'report.json');
  if (!existsSync(path)) throw new Error(`--retry-failed：找不到那一轮的报告 ${path}`);
  let report;
  try {
    report = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`--retry-failed：那一轮的报告读不出来（${path}）：${error.message}`);
  }
  if (!report || typeof report !== 'object' || !report.plan || !Array.isArray(report.phases) || typeof report.runId !== 'string') {
    throw new Error(`--retry-failed：${path} 不是一份完整的验证报告（没有 plan / phases / runId），不能对照`);
  }
  return { report, path, runId: report.runId };
}

/**
 * --retry-failed 的防混用规则：之前那一轮和现在的计划必须是同一份内容、同一套规则、同一类环境，否则不能把它的结果拿来合成。
 * 逐项比较，返回第一项对不上的 { key, message }；全部一致返回 null。
 *  - status：那一轮是 stale（运行期间工作区变了，结果已经作废）；
 *  - schemaVersion / policyVersion：报告结构或选测规则换了；
 *  - workspaceFingerprint：实际测试内容不同；HEAD 保留为来源记录；
 *  - regression：强制回归集合（任务、清单摘要、用例）不同；
 *  - tests：计划的阶段和文件清单不同（--scope / --level / 任务基线换了）；
 *  - environment：环境不是同一类（environmentClass 的白名单：浏览器比较键、Playwright、Node 大版本、平台架构、锁文件、环境变量）；
 *  - environmentMismatches：那一轮几台机器的环境就不是一类，它的「通过」不能拿来当证据；
 *  - diagnostic：那一轮是诊断运行（--include-quarantined）而这次不是，或者反过来：跑的用例范围不同。
 */
export function retryMismatch(plan, context, earlier, { diagnostic = false } = {}) {
  const before = earlier.plan ?? {};
  const dynamicOf = (value) => (value?.dynamicVisual ? { indexDigest: value.dynamicVisual.indexDigest ?? null, selectionKey: value.dynamicVisual.selectionKey ?? null, stale: !!value.dynamicVisual.stale } : null);
  const short = (value) => (value === undefined || value === null ? '没有' : String(value).slice(0, 12));
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  const regressionOf = (value) => (value?.regression ? { taskIds: value.regression.taskIds, manifestDigest: value.regression.manifestDigest, mandatory: value.regression.mandatory } : null);
  const now = environmentClass(context);
  const was = environmentClass(earlier.context);
  const labels = { browser: '浏览器渠道（bundled 还含完整版本/revision）', playwright: 'Playwright 版本', nodeMajor: 'Node 大版本', platform: '平台', arch: '架构', lockfiles: '锁文件内容', environment: '会影响测试的环境变量' };
  // 环境变量的值也按哈希比（和合成时的 environmentDifferences 同一个口径）
  const variables = environmentDifferences([earlier.context, context]);
  const environmentDetail = !now || !was ? '一边没有环境记录'
    : (() => {
      const field = Object.keys(now).find((name) => !same(now[name], was[name]));
      if (!field) return labels.environment + '的值不一样：' + variables.join('、');
      return labels[field] + (field === 'environment' ? '：' + variables.join('、') : '');
    })();
  const checks = [
    ['status', earlier.status !== 'stale', `那一轮是 stale（${earlier.error ?? earlier.stale ?? '运行期间工作区变了，结果已经作废'}）`],
    ['schemaVersion', plan.schemaVersion === before.schemaVersion, `${short(before.schemaVersion)} → ${short(plan.schemaVersion)}`],
    ['policyVersion', plan.policyVersion === before.policyVersion, `${short(before.policyVersion)} → ${short(plan.policyVersion)}`],
    ['workspaceFingerprint', !!plan.workspaceFingerprint && plan.workspaceFingerprint === before.workspaceFingerprint, `${short(before.workspaceFingerprint)} → ${short(plan.workspaceFingerprint)}（工作区内容变了或缺少指纹）`],
    ['regression', same(regressionOf(plan), regressionOf(before)), '强制回归集合（任务、清单摘要或用例）不一样'],
    ['coverage', verificationCoverage(plan) === verificationCoverage(before), '测试范围模式不一样'],
    ['tests', same(plan.tests, before.tests), '计划的阶段或文件清单不一样（--scope、--level 或任务基线变了）'],
    ['dynamicVisual', same(dynamicOf(plan), dynamicOf(before)), '动态视觉选中的 case / 分片清单不一样'],
    ['environment', same(now, was) && !variables.length, `环境不是同一类：${environmentDetail}`],
    ['environmentMismatches', !earlier.environmentMismatches?.length, '那一轮几台机器的环境就不是一类，它的结果不能当证据'],
    ['diagnostic', diagnostic === !!earlier.diagnostic, `那一轮${earlier.diagnostic ? '是' : '不是'}诊断运行（--include-quarantined），这次${diagnostic ? '是' : '不是'}：跑的用例范围不同`],
  ];
  const failed = checks.find(([, ok]) => !ok);
  return failed ? { key: failed[0], message: `--retry-failed 不能复用 ${earlier.runId}：${failed[0]} 对不上——${failed[2]}。不复用不同内容 / 规则 / 环境的结果；去掉 --retry-failed 直接重跑（默认 --reuse 按输入摘要复用已通过且输入没变的部分，只重跑改过的 spec 和没过 / 没跑的部分，不会整轮重跑）` } : null;
}
