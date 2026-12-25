import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BROWSER_IDENTITY_SCHEMA_VERSION, BUNDLED_BINARY_NAMES, browserIdentityClass, browserIdentityProblems, browserCacheDirectory,
  inspectBrowserPolicy, launchOptionsFor, probeBrowserIdentity, readPlaywrightLock, resolveBrowserPolicy, resolveChannel,
} from '../../playwright/browser-policy.mjs';
import { installBrowser } from '../../playwright/install-browser.mjs';
import { defineSharedConfig, resolveChannel as sharedResolveChannel } from '../../playwright/shared-config.ts';
import { environmentMismatches } from '../aggregate.mjs';
import { environmentClass, inspectMachineEnvironment, normalizedEnvironment } from '../evidence.mjs';
import { sampleSignature } from '../estimate.mjs';
import { discard } from './support/discard.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

// ── B01：统一浏览器策略（默认系统 Chrome，bundled 可选，未知拒绝；2026-12-18 V3） ──

test('B01: 未设/空/chrome 得到同一个 canonical chrome 策略；bundled 是可选的锁定 Chromium；msedge 禁用；未知值拒绝', () => {
  const chrome = resolveBrowserPolicy({});
  assert.equal(chrome.mode, 'system');
  assert.equal(chrome.canonicalChannel, 'chrome');
  assert.equal(chrome.channel, 'chrome');
  assert.equal(chrome.source, 'default');
  for (const raw of ['', '   ', 'chrome', 'CHROME']) {
    const policy = resolveBrowserPolicy({ E2E_CHANNEL: raw });
    assert.equal(policy.mode, chrome.mode, JSON.stringify(raw));
    assert.equal(policy.canonicalChannel, chrome.canonicalChannel, JSON.stringify(raw));
    assert.equal(policy.channel, chrome.channel, JSON.stringify(raw));
  }
  assert.equal(resolveBrowserPolicy({ E2E_CHANNEL: 'chrome' }).source, 'env');
  for (const raw of ['bundled', 'BUNDLED']) {
    const policy = resolveBrowserPolicy({ E2E_CHANNEL: raw });
    assert.equal(policy.mode, 'bundled', JSON.stringify(raw));
    assert.equal(policy.canonicalChannel, 'bundled', JSON.stringify(raw));
    assert.equal(policy.channel, undefined, JSON.stringify(raw));
    assert.equal(policy.source, 'env', JSON.stringify(raw));
  }
  assert.deepEqual(launchOptionsFor({}, { headless: true }), { channel: 'chrome', headless: true });
  assert.deepEqual(launchOptionsFor({ E2E_CHANNEL: 'bundled' }, { headless: false }), { headless: false });
  assert.deepEqual(launchOptionsFor({ E2E_CHANNEL: ' CHROME ' }, { headless: true }), { channel: 'chrome', headless: true });
  for (const bad of ['msedge', 'safari', 'chromium', 'webkit', 'chrome-beta', 'unknown', 'headless-shell', 'chromium-headless-shell']) {
    assert.throws(() => resolveBrowserPolicy({ E2E_CHANNEL: bad }), /Unknown E2E_CHANNEL/, bad);
    assert.throws(() => resolveChannel({ E2E_CHANNEL: bad }), /Unknown E2E_CHANNEL/, bad);
  }
  // shared-config（Playwright Test 配置）消费同一策略：默认传系统 Chrome 的 channel；bundled 不传 channel
  assert.equal(sharedResolveChannel({}), 'chrome');
  assert.equal(sharedResolveChannel({ E2E_CHANNEL: '' }), 'chrome');
  assert.equal(sharedResolveChannel({ E2E_CHANNEL: 'bundled' }), undefined);
  assert.throws(() => sharedResolveChannel({ E2E_CHANNEL: 'msedge' }), /Unknown E2E_CHANNEL/);
  // defineSharedConfig 读的是进程环境（这里没设 E2E_CHANNEL）：和策略对得上
  assert.equal(defineSharedConfig({}).use?.channel, resolveChannel(process.env));
  assert.equal(defineSharedConfig({ testDir: './x' }).use?.channel, resolveChannel(process.env));
  // CLI 配置不写死系统 Chrome channel，只允许本机地址
  const cliConfig = JSON.parse(readFileSync(join(REPO_ROOT, '.playwright', 'cli.config.json'), 'utf8'));
  assert.equal(cliConfig.browser?.browserName, 'chromium');
  assert.equal(cliConfig.browser?.launchOptions?.channel, undefined, '.playwright/cli.config.json 不应写死系统 channel');
  assert.deepEqual(cliConfig.network?.allowedOrigins, ['http://127.0.0.1:*', 'http://localhost:*']);
});

// ── B02：锁三包版本与两个 binary 元数据；缺失/实际不符 BLOCKED ──

function writePackageSkeleton(root) {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', private: true, devDependencies: { '@playwright/test': '1.65.1' } }));
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      'node_modules/@playwright/test': { version: '1.65.1' },
      'node_modules/playwright': { version: '1.65.1' },
      'node_modules/playwright-core': { version: '1.65.1' },
    },
  }));
}

function writeInstalledDeps(root, cache, { versions = { '@playwright/test': '1.65.1', playwright: '1.65.1', 'playwright-core': '1.65.1' }, binaries } = {}) {
  for (const name of ['@playwright/test', 'playwright', 'playwright-core']) {
    const dir = join(root, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: versions[name] }));
  }
  mkdirSync(join(root, 'node_modules', 'playwright', 'bin'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'playwright', 'cli.js'), '// fixture cli\n');
  const core = join(root, 'node_modules', 'playwright-core');
  writeFileSync(join(core, 'browsers.json'), JSON.stringify({ browsers: binaries ?? [
    { name: 'chromium', revision: '1255', browserVersion: '159.0.8154.6', title: 'Chrome for Testing' },
    { name: 'chromium-headless-shell', revision: '1255', browserVersion: '159.0.8154.6', title: 'Chrome Headless Shell' },
    { name: 'firefox', revision: '1572', browserVersion: '159.0' },
  ] }));
  mkdirSync(join(core, 'lib'), { recursive: true });
  const rev = (binaries ?? []).find((b) => b.name === 'chromium')?.revision ?? '1255';
  const version = (binaries ?? []).find((b) => b.name === 'chromium')?.browserVersion ?? '159.0.8154.6';
  writeFileSync(join(core, 'lib', 'coreBundle.js'), `
const path = require('path');
const cache = ${JSON.stringify(cache)};
const rev = ${JSON.stringify(rev)};
const version = ${JSON.stringify(version)};
const map = {
  chromium: { dir: 'chromium-' + rev, exe: path.join('chrome-win64', 'chrome.exe') },
  'chromium-headless-shell': { dir: 'chromium_headless_shell-' + rev, exe: path.join('chrome-headless-shell-win64', 'chrome-headless-shell.exe') },
};
exports.registry = {
  registryDirectory: cache,
  registry: {
    findExecutable(name) {
      const entry = map[name];
      if (!entry) return null;
      const exe = path.join(cache, entry.dir, entry.exe);
      return { executablePath: () => exe, revision: rev, browserVersion: version };
    },
  },
};
`);
}

function makeFixture(t, { cacheName = 'cache', env = {}, deps = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'xw-pw-fixture-'));
  t.after(() => discard(root));
  const cache = join(root, cacheName);
  writePackageSkeleton(root);
  if (deps) writeInstalledDeps(root, cache);
  return { root, cache, env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: cache, ...env } };
}

function createBinary(root, cache, kind, revision, version, { marker = true, executable = true } = {}) {
  const dirName = kind === 'chromium' ? `chromium-${revision}` : `chromium_headless_shell-${revision}`;
  const exeRel = kind === 'chromium' ? join('chrome-win64', 'chrome.exe') : join('chrome-headless-shell-win64', 'chrome-headless-shell.exe');
  const dir = join(cache, dirName);
  const exe = join(dir, exeRel);
  if (executable) {
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, 'stub');
  }
  if (marker) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'INSTALLATION_COMPLETE'), '');
  }
  return { dir, exe };
}

test('B02: 根锁文件与真实 browsers.json 锁定三包及两个 binary 的 revision/完整版本，不写死', () => {
  const lock = readPlaywrightLock(REPO_ROOT);
  assert.equal(lock.lockPresent, true);
  assert.equal(lock.aligned, true);
  assert.equal(lock.matchesLock, true);
  assert.deepEqual(lock.problems, []);
  for (const name of ['@playwright/test', 'playwright', 'playwright-core']) {
    assert.ok(lock.locked[name], name + ' 应有 lockfile 版本');
    assert.equal(lock.installed[name], lock.locked[name], name + ' 安装版本应等于锁定版本');
  }
  assert.equal(lock.locked.playwright, lock.locked['@playwright/test']);
  assert.equal(lock.locked.playwright, lock.locked['playwright-core']);
  // 与磁盘上实际 browsers.json 对照（不写死 revision/版本）
  const actual = JSON.parse(readFileSync(lock.browsersPath, 'utf8'));
  for (const name of ['chromium', 'chromium-headless-shell']) {
    const meta = actual.browsers.find((entry) => entry.name === name);
    assert.ok(meta, 'browsers.json 应有 ' + name);
    assert.deepEqual(lock.binaries[name], { name, revision: meta.revision, browserVersion: meta.browserVersion, title: meta.title ?? null });
  }
  assert.ok(lock.binaries.chromium.revision);
  assert.ok(lock.binaries['chromium-headless-shell'].revision);
  // 两个 binary 的元数据各自从 browsers.json 读取（即使未来 revision/版本不同也能分别校验）
  assert.equal(BUNDLED_BINARY_NAMES.includes('chromium'), true);
  assert.equal(BUNDLED_BINARY_NAMES.includes('chromium-headless-shell'), true);
});

test('B02: 缺失/实际版本不符/revision 不符/未装全/版本未知/未知渠道都 BLOCKED', (t) => {
  const { root, cache, env } = makeFixture(t, { env: { E2E_CHANNEL: 'bundled' } });
  const lock = readPlaywrightLock(root);
  assert.deepEqual(lock.problems, []);
  const versionReader = (exe) => {
    if (exe.includes('chrome-headless-shell')) return '159.0.8154.6';
    return '159.0.8154.6';
  };
  const resolveExecutable = (name) => {
    if (name === 'chromium') return { executable: join(cache, 'chromium-1255', 'chrome-win64', 'chrome.exe'), revision: '1255', browserVersion: '159.0.8154.6' };
    if (name === 'chromium-headless-shell') return { executable: join(cache, 'chromium_headless_shell-1255', 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'), revision: '1255', browserVersion: '159.0.8154.6' };
    return null;
  };
  // 初始缺失
  let id = probeBrowserIdentity(root, { env, lock, versionReader, resolveExecutable });
  assert.equal(id.schemaVersion, BROWSER_IDENTITY_SCHEMA_VERSION);
  assert.equal(id.channel, 'bundled');
  assert.equal(id.kind, 'chromium-headless-shell');
  assert.equal(id.launchMode, 'headless');
  assert.equal(id.present, false);
  assert.equal(id.complete, false);
  assert.ok(id.problems.some((p) => p.includes('chromium-headless-shell-1255') && p.includes('159.0.8154.6')));
  assert.ok(id.problems.some((p) => p.includes('chromium-1255')));
  assert.ok(browserIdentityProblems(id).length >= 2);
  // 只装 headless shell，没装完整 chromium：不完整，仍 BLOCKED
  createBinary(root, cache, 'chromium-headless-shell', '1255', '159.0.8154.6');
  id = probeBrowserIdentity(root, { env, lock, versionReader, resolveExecutable });
  assert.equal(id.present, true);
  assert.equal(id.fullPresent, false);
  assert.equal(id.complete, false);
  assert.ok(id.problems.some((p) => p.includes('chromium-1255')));
  assert.ok(browserIdentityProblems(id).some((p) => p.includes('不完整')));
  // 两个都在且版本一致：有效
  createBinary(root, cache, 'chromium', '1255', '159.0.8154.6');
  id = probeBrowserIdentity(root, { env, lock, versionReader, resolveExecutable });
  assert.equal(id.complete, true);
  assert.equal(id.version, '159.0.8154.6');
  assert.equal(id.revision, '1255');
  assert.equal(id.expectedRevision, '1255');
  assert.equal(id.expectedVersion, '159.0.8154.6');
  assert.deepEqual(id.problems, []);
  assert.deepEqual(browserIdentityProblems(id), []);
  // 实际完整版本不符（同 major 159 也不行）
  const wrongVersion = probeBrowserIdentity(root, { env, lock, versionReader: () => '159.0.8154.59', resolveExecutable });
  assert.ok(wrongVersion.problems.some((p) => p.includes('完整版本不符') && p.includes('159.0.8154.59') && p.includes('159.0.8154.6')));
  assert.ok(browserIdentityProblems(wrongVersion).some((p) => p.includes('完整版本不符')));
  // 版本读不到
  const unknown = probeBrowserIdentity(root, { env, lock, versionReader: () => null, resolveExecutable });
  assert.ok(unknown.problems.some((p) => p.includes('无法读取浏览器版本号')));
  assert.ok(browserIdentityProblems(unknown).some((p) => p.includes('无法读取浏览器版本号')));
  // 实际 revision 不符（目录 chromium-1254）
  const wrongRev = join(cache, 'chromium-1254', 'chrome-win64', 'chrome.exe');
  mkdirSync(dirname(wrongRev), { recursive: true });
  writeFileSync(wrongRev, 'stub');
  const revMismatch = probeBrowserIdentity(root, {
    env, lock, versionReader,
    resolveExecutable: (name) => (name === 'chromium' ? { executable: wrongRev, revision: '1254', browserVersion: '159.0.8154.6' } : resolveExecutable(name)),
  });
  assert.ok(revMismatch.problems.some((p) => p.includes('revision 不符') && p.includes('1254') && p.includes('1255')));
  // 未知 E2E_CHANNEL
  const invalid = probeBrowserIdentity(root, { env: { ...env, E2E_CHANNEL: 'safari' }, lock, versionReader, resolveExecutable });
  assert.equal(invalid.channel, 'invalid');
  assert.match(invalid.policyError, /Unknown E2E_CHANNEL/);
  assert.ok(browserIdentityProblems(invalid).some((p) => p.includes('Unknown E2E_CHANNEL')));
  // 显式诊断渠道（系统浏览器）：不要求 bundled 完整版本，只要求解析到且版本可读
  const chromeId = probeBrowserIdentity(root, {
    env: { ...env, E2E_CHANNEL: 'chrome' }, lock, versionReader: () => '159.0.8154.59',
    resolveExecutable: (name) => (name === 'chrome' ? { executable: join(cache, 'fake-chrome.exe'), revision: null, browserVersion: null } : null),
  });
  // fake-chrome.exe 未创建 → present=false
  assert.equal(chromeId.channel, 'chrome');
  assert.equal(chromeId.mode, 'system');
  assert.equal(chromeId.present, false);
  writeFileSync(join(cache, 'fake-chrome.exe'), 'stub');
  const chromePresent = probeBrowserIdentity(root, {
    env: { ...env, E2E_CHANNEL: 'chrome' }, lock, versionReader: () => '159.0.8154.59',
    resolveExecutable: (name) => (name === 'chrome' ? { executable: join(cache, 'fake-chrome.exe'), revision: null, browserVersion: null } : null),
  });
  assert.equal(chromePresent.present, true);
  assert.equal(chromePresent.expectedVersion, null);
  assert.equal(chromePresent.kind, 'chrome');
  assert.deepEqual(chromePresent.problems, []);
});

// ── B03/B04/B05：完整身份比较、私有路径归一、旧 Chrome 报告/耗时隔离 ──

test('B03/B04: 同 major 不同完整版本/revision/kind/mode 不合成；私有缓存路径不同可合成；行为环境/锁变化失效', () => {
  const identity = (overrides = {}) => ({
    mode: 'bundled', channel: 'bundled', version: '159.0.8154.6', revision: '1255', kind: 'chromium-headless-shell', launchMode: 'headless', ...overrides,
  });
  const base = browserIdentityClass(identity());
  assert.deepEqual(browserIdentityClass(identity({ executable: 'C:/a/chrome.exe', executableFingerprint: 'fp-a' })), base, '私有路径/指纹不进比较键');
  assert.notDeepEqual(browserIdentityClass(identity({ version: '159.0.8154.59' })), base);
  assert.notDeepEqual(browserIdentityClass(identity({ revision: '1254' })), base);
  assert.notDeepEqual(browserIdentityClass(identity({ kind: 'chromium' })), base);
  assert.notDeepEqual(browserIdentityClass(identity({ launchMode: 'headed' })), base);
  assert.notDeepEqual(browserIdentityClass(identity({ channel: 'chrome' })), base);

  // 系统渠道（默认 chrome，V3）：各台机器的系统 Chrome 版本不要求一致——版本 / revision 不进比较键，渠道 / 种类 / 启动模式要一致
  const system = (overrides = {}) => ({ mode: 'system', channel: 'chrome', version: '158.0.8127.108', revision: null, kind: 'chrome', launchMode: 'headless', ...overrides });
  const chromeClass = browserIdentityClass(system());
  assert.deepEqual(chromeClass, ['chrome', 'chrome', 'headless']);
  assert.deepEqual(browserIdentityClass(system({ version: '159.0.8154.59', executable: 'C:/x/chrome.exe', executableFingerprint: 'fp-c' })), chromeClass, '版本不同 / 私有路径不同仍可合成');
  assert.notDeepEqual(browserIdentityClass(system({ channel: 'msedge', kind: 'msedge', mode: 'diagnostic' })), chromeClass);
  assert.notDeepEqual(browserIdentityClass(system({ launchMode: 'headed' })), chromeClass);
  assert.notDeepEqual(browserIdentityClass(system({ kind: 'chromium-headless-shell' })), chromeClass);
  assert.notDeepEqual(chromeClass, base, '系统 Chrome 和 bundled 不能合成同一份报告');

  // 归一后的环境变量：未设 / 空 / 显式 chrome 是同一个默认策略（E2E_CHANNEL 不进快照）；显式 bundled 是另一种浏览器，要进快照；
  // PLAYWRIGHT_BROWSERS_PATH 等机器私有项排除；其它 PLAYWRIGHT_* 仍保留
  const baseEnv = { E2E_FAST_VOICE_PACK: '0', PLAYWRIGHT_BROWSERS_PATH: 'C:/cache-a', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '0', E2E_TIMEOUT_SCALE: '1', E2E_RUN_ID: 'r1' };
  const a = normalizedEnvironment(baseEnv);
  assert.deepEqual(a, normalizedEnvironment({ ...baseEnv, PLAYWRIGHT_BROWSERS_PATH: 'D:/other-cache', E2E_TIMEOUT_SCALE: '2.5', E2E_RUN_ID: 'r2', E2E_CHANNEL: 'chrome' }));
  assert.deepEqual(a, normalizedEnvironment({ ...baseEnv, E2E_CHANNEL: '' }));
  assert.ok(a.some(([key]) => key === 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD'), '不得排除全部 PLAYWRIGHT_*');
  assert.ok(!a.some(([key]) => key === 'PLAYWRIGHT_BROWSERS_PATH'));
  assert.ok(!a.some(([key]) => key === 'E2E_CHANNEL'));
  const bundledEnv = normalizedEnvironment({ ...baseEnv, E2E_CHANNEL: 'bundled' });
  assert.ok(bundledEnv.some(([key]) => key === 'E2E_CHANNEL'), '显式 bundled 是另一种浏览器，要保留在环境快照里');
  assert.notDeepEqual(bundledEnv, a, '默认的系统 Chrome 和显式 bundled 不能当同一类环境');

  // environmentMismatches：私有路径/指纹不同可合成；行为环境变量/锁文件变化不合成
  const ctx = (browser, extra = {}) => ({
    tools: { node: 'v24.22.2', playwright: '1.65.1', browser },
    operatingSystem: ['win32', '10.0.19045', 'x64'], lockfiles: 'L', environment: [['E2E_FAST_VOICE_PACK', '0']], ...extra,
  });
  const c1 = ctx({ ...identity(), executableFingerprint: 'fp-a' });
  const c2 = ctx({ ...identity(), executableFingerprint: 'fp-b' });
  assert.deepEqual(environmentMismatches([{ machine: 'a', report: { context: c1 } }, { machine: 'b', report: { context: c2 } }]), []);
  assert.ok(environmentMismatches([{ machine: 'a', report: { context: c1 } }, { machine: 'b', report: { context: ctx(identity({ version: '159.0.8154.59' })) } }]).some((m) => m.field === 'browser'));
  assert.ok(environmentMismatches([{ machine: 'a', report: { context: c1 } }, { machine: 'b', report: { context: ctx(identity(), { lockfiles: 'L2' }) } }]).some((m) => m.field === 'lockfiles'));
  // 两台机器的系统 Chrome 版本不同（158 / 159）照样合成；系统 Chrome 和 bundled 不能合成
  const sysCtx = (version) => ctx({ ...system({ version }), executableFingerprint: 'fp-' + version });
  assert.deepEqual(environmentMismatches([{ machine: 'a', report: { context: sysCtx('158.0.8127.108') } }, { machine: 'b', report: { context: sysCtx('159.0.8154.59') } }]), []);
  assert.ok(environmentMismatches([{ machine: 'a', report: { context: sysCtx('158.0.8127.108') } }, { machine: 'b', report: { context: c1 } }]).some((m) => m.field === 'browser'));
  assert.ok(environmentMismatches([{ machine: 'a', report: { context: c1 } }, { machine: 'b', report: { context: ctx(identity(), { environment: [['E2E_FAST_VOICE_PACK', '1']] }) } }]).some((m) => m.field === 'environmentValues'));
  // 旧 Chrome 报告仍可读（environmentClass 不抛错），但和新 bundled/新 diagnostics 都不等价
  const legacy = { tools: { node: 'v24.22.2', playwright: '1.65.1', browser: { channel: 'chrome', version: '159.0.8154.59' } }, operatingSystem: ['win32', '10.0.19045', 'x64'], lockfiles: 'L', environment: [] };
  assert.ok(Array.isArray(environmentClass(legacy).browser));
  assert.ok(environmentMismatches([{ machine: 'old', report: { context: legacy } }, { machine: 'new', report: { context: c1 } }]).some((m) => m.field === 'browser'));
});

test('B05: 旧 Chrome 报告的耗时签名与 bundled / 新诊断契约隔离', () => {
  const oldChrome = { context: { lockfiles: 'L', environment: [], tools: { browser: { channel: 'chrome', version: '159.0.8154.59' } } } };
  const newBundled = { context: { lockfiles: 'L', environment: [], tools: { browser: { channel: 'bundled', version: '159.0.8154.59', revision: '1255', kind: 'chromium-headless-shell', launchMode: 'headless' } } } };
  const newChrome = { context: { lockfiles: 'L', environment: [], tools: { browser: { mode: 'system', channel: 'chrome', version: '159.0.8154.59', revision: null, kind: 'chrome', launchMode: 'headless' } } } };
  assert.notEqual(sampleSignature(oldChrome), sampleSignature(newBundled));
  assert.notEqual(sampleSignature(oldChrome), sampleSignature(newChrome), '旧报告缺少 kind/launchMode，不能混入新耗时样本');
  assert.notEqual(sampleSignature({ context: { ...newBundled.context, tools: { browser: { ...newBundled.context.tools.browser, expectedRevision: '1255' } } } }), sampleSignature(newBundled));
  // 系统 Chrome 自动更新后版本变了（158 → 159）：还是同一类浏览器，这台机器的耗时历史要留着；bundled 的完整版本变了就是另一代
  const chrome158 = { context: { ...newChrome.context, tools: { browser: { ...newChrome.context.tools.browser, version: '158.0.8127.108', major: '158' } } } };
  assert.equal(sampleSignature(chrome158), sampleSignature(newChrome));
  const bundled158 = { context: { ...newBundled.context, tools: { browser: { ...newBundled.context.tools.browser, version: '158.0.8154.6', major: '158', revision: '1250' } } } };
  assert.notEqual(sampleSignature(bundled158), sampleSignature(newBundled));
  assert.notEqual(sampleSignature(chrome158), sampleSignature(oldChrome), '旧报告没有 kind / launchMode，不能混入新耗时样本');
  // 同目录读取真实环境可用（本地已安装锁定浏览器时）
  const inspected = inspectMachineEnvironment(REPO_ROOT);
  assert.equal(inspected.browser.channel, 'chrome');
  assert.equal(inspected.browser.mode, 'system');
  assert.equal(inspected.launchConfig.channel, 'chrome');
  assert.equal(inspected.browser.expectedVersion, null, '系统 Chrome 不设期望版本');
  assert.equal(inspected.packages.matchesLock, true);
  assert.ok(Array.isArray(inspected.environment));
  assert.ok(!inspected.environment.some(([key]) => key === 'PLAYWRIGHT_BROWSERS_PATH'));
  // inspectBrowserPolicy CLI 结果结构
  const policy = inspectBrowserPolicy(REPO_ROOT);
  assert.equal(policy.lock.aligned, true);
  assert.equal(policy.identity.channel, 'chrome');
  assert.equal(policy.identity.mode, 'system');
  assert.ok(Array.isArray(policy.problems));
});

// ── B06：安装入口（首次成功、二次复用、断网/磁盘/损坏准确报错、不改系统） ──

function makeInstallFixture(t, { deps = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'xw-pw-install-'));
  t.after(() => discard(root));
  const cache = join(root, 'pw-cache');
  writePackageSkeleton(root);
  if (deps) writeInstalledDeps(root, cache);
  const env = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: cache };
  return { root, cache, env };
}

test('B06: 首次安装调用根 CLI install chromium；二次执行复用不下载；--check 只读', async (t) => {
  const { root, cache, env } = makeInstallFixture(t);
  const calls = [];
  const runCli = async ({ args, cacheDirectory }) => {
    calls.push({ args, cacheDirectory });
    createBinary(root, cache, 'chromium', '1255', '159.0.8154.6');
    createBinary(root, cache, 'chromium-headless-shell', '1255', '159.0.8154.6');
    return { status: 0, stdout: 'downloaded', stderr: '', command: 'node node_modules/playwright/cli.js ' + args.join(' ') };
  };
  const versionReader = () => '159.0.8154.6';
  // --check 缺失：只读，不调用 CLI，不下载
  const checkedMissing = await installBrowser({ root, env, check: true, cliPath: join(root, 'node_modules', 'playwright', 'cli.js'), runCli, versionReader });
  assert.equal(checkedMissing.ok, false);
  assert.equal(checkedMissing.action, 'checked');
  assert.equal(calls.length, 0);
  assert.equal(existsSync(join(cache, 'chromium-1255')), false);
  // 首次安装
  const first = await installBrowser({ root, env, cliPath: join(root, 'node_modules', 'playwright', 'cli.js'), runCli, versionReader });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.action, 'installed');
  assert.equal(first.downloaded, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['install', 'chromium']);
  assert.equal(calls[0].cacheDirectory, cache);
  assert.equal(first.identity.version, '159.0.8154.6');
  assert.equal(first.identity.revision, '1255');
  // 二次执行：复用（不调用 CLI）
  const second = await installBrowser({ root, env, cliPath: join(root, 'node_modules', 'playwright', 'cli.js'), runCli, versionReader });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.action, 'reused');
  assert.equal(second.downloaded, false);
  assert.equal(calls.length, 1, '已有完整 revision 不应再次调用安装 CLI');
  // --check 成功
  const checkedOk = await installBrowser({ root, env, check: true, cliPath: join(root, 'node_modules', 'playwright', 'cli.js'), runCli, versionReader });
  assert.equal(checkedOk.ok, true);
  assert.equal(checkedOk.action, 'checked');
  assert.equal(calls.length, 1);
});

test('B06: 断网/磁盘错误准确报机器、缺项、命令；不泄露凭据', async (t) => {
  for (const [label, stderr, unexpected] of [
    ['offline', 'Error: getaddrinfo ENOTFOUND cdn.playwright.dev', /ENOTFOUND/],
    ['disk', 'Error: ENOSPC: no space left on device, write', /ENOSPC/],
  ]) {
    const { root, cache, env } = makeInstallFixture(t);
    const runCli = async ({ args }) => ({ status: 1, stdout: '', stderr, command: 'node node_modules/playwright/cli.js ' + args.join(' ') });
    const result = await installBrowser({
      root, env, cliPath: join(root, 'node_modules', 'playwright', 'cli.js'), runCli, versionReader: () => '159.0.8154.6',
      env: { ...env, SECRET_TOKEN: 'super-secret-value' },
    });
    assert.equal(result.ok, false, label);
    assert.equal(result.action, 'install-failed', label);
    assert.match(result.error, new RegExp(hostname().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), label + ' 报机器名');
    assert.match(result.error, /chromium-headless-shell/, label + ' 报缺项');
    assert.match(result.error, /node node_modules\/playwright\/cli\.js install chromium/, label + ' 报可复现命令');
    assert.ok(result.error.includes(cache), label + ' 报缓存路径');
    assert.match(result.error, unexpected, label + ' 保留根因');
    assert.ok(!result.error.includes('super-secret-value'), label + ' 不泄露环境里的密钥');
  }
});

test('B06: 缓存损坏（有完成标记缺可执行文件/版本不符）准确报错，不自动删除或调用安装', async (t) => {
  {
    const { root, cache, env } = makeInstallFixture(t);
    // 有 marker 但没有可执行文件
    createBinary(root, cache, 'chromium', '1255', '159.0.8154.6');
    createBinary(root, cache, 'chromium-headless-shell', '1255', '159.0.8154.6', { executable: false });
    const marker = join(cache, 'chromium_headless_shell-1255', 'INSTALLATION_COMPLETE');
    assert.equal(existsSync(marker), true);
    let called = 0;
    const result = await installBrowser({
      root, env, cliPath: join(root, 'node_modules', 'playwright', 'cli.js'),
      runCli: async () => { called++; return { status: 0, stdout: '', stderr: '' }; }, versionReader: () => '159.0.8154.6',
    });
    assert.equal(result.ok, false);
    assert.equal(result.action, 'corrupt');
    assert.equal(called, 0, '损坏时不应悄悄重装/覆盖缓存');
    assert.match(result.error, /损坏|corrupt-missing-executable/);
    assert.ok(result.error.includes(cache), '报出损坏目录');
    assert.equal(existsSync(marker), true, '不自动删除用户缓存');
  }
  {
    const { root, cache, env } = makeInstallFixture(t);
    createBinary(root, cache, 'chromium', '1255', '159.0.8154.6');
    createBinary(root, cache, 'chromium-headless-shell', '1255', '159.0.8154.6');
    let called = 0;
    const result = await installBrowser({
      root, env, cliPath: join(root, 'node_modules', 'playwright', 'cli.js'),
      runCli: async () => { called++; return { status: 0, stdout: '', stderr: '' }; },
      versionReader: (exe) => (exe.includes('chrome-headless-shell') ? '158.0.1.1' : '159.0.8154.6'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.action, 'corrupt');
    assert.equal(called, 0);
    assert.match(result.error, /corrupt-version|版本/);
    assert.ok(result.error.includes('chromium_headless_shell-1255'));
  }
});

test('B06: 根依赖缺失/与 lockfile 不一致才 npm ci；已有正确依赖不重装', async (t) => {
  const { root, cache, env } = makeInstallFixture(t, { deps: false });
  let ciCalls = 0;
  const runNpmCi = async ({ root: ciRoot }) => {
    ciCalls++;
    writeInstalledDeps(ciRoot, cache);
    return { status: 0, stdout: 'installed', stderr: '', command: 'npm ci --no-audit --no-fund' };
  };
  const runCli = async () => {
    createBinary(root, cache, 'chromium', '1255', '159.0.8154.6');
    createBinary(root, cache, 'chromium-headless-shell', '1255', '159.0.8154.6');
    return { status: 0, stdout: '', stderr: '', command: 'node node_modules/playwright/cli.js install chromium' };
  };
  const result = await installBrowser({
    root, env, cliPath: join(root, 'node_modules', 'playwright', 'cli.js'), runCli, runNpmCi, versionReader: () => '159.0.8154.6',
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(ciCalls, 1, '根依赖缺失时执行一次 npm ci');
  assert.equal(result.action, 'installed');
  // 已有正确依赖时二次调用不再 npm ci
  const second = await installBrowser({
    root, env, cliPath: join(root, 'node_modules', 'playwright', 'cli.js'), runCli, runNpmCi, versionReader: () => '159.0.8154.6',
  });
  assert.equal(second.ok, true);
  assert.equal(second.action, 'reused');
  assert.equal(ciCalls, 1, '已有正确依赖不重装');
  // --check 在根依赖缺失时只读报告，不 npm ci、不安装
  const missing = makeInstallFixture(t, { deps: false });
  const check = await installBrowser({
    root: missing.root, env: missing.env, check: true, cliPath: join(missing.root, 'node_modules', 'playwright', 'cli.js'),
    runCli: async () => { throw new Error('should not run'); }, runNpmCi: async () => { throw new Error('should not run'); },
  });
  assert.equal(check.ok, false);
  assert.equal(check.action, 'blocked');
  assert.match(check.error, /npm ci/);
});

test('B06: 缓存目录与 PLAYWRIGHT_BROWSERS_PATH 一致，不同路径可不同但契约相同', (t) => {
  const { root, cache, env } = makeFixture(t, { env: { E2E_CHANNEL: 'bundled' } });
  assert.equal(browserCacheDirectory(root), cache);
  const lock = readPlaywrightLock(root);
  const id = probeBrowserIdentity(root, { env, lock });
  assert.equal(id.mode, 'bundled');
  assert.equal(id.expectedRevision, lock.binaries.chromium.revision);
  assert.equal(id.expectedVersion, lock.binaries.chromium.browserVersion);
});
