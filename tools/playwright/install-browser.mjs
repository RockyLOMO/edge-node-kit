#!/usr/bin/env node
/**
 * Playwright 锁定浏览器（可选能力）的明确安装 / 只读检查入口。
 * 2026-12-18 V3 起默认浏览器是各台机器自己的系统 Chrome；只有设了 E2E_CHANNEL=bundled 的机器才需要这里装的锁定 Chromium。
 *
 *   npm run browser:install                安装根目录 Playwright 锁定版本的 Chromium（chromium + chromium-headless-shell）
 *   npm run browser:install -- --check     只读检查：缺什么、版本对不对、缓存路径在哪；不联网、不安装、不改系统
 *   npm run browser:install -- --json      机器可读输出（同样不输出任何凭据/密钥）
 *
 * 规则：
 * - 只用根目录锁定的依赖：三包版本与 lockfile 一致；缺失/不一致才跑 `npm ci`，已有正确依赖不重装。
 * - 只用根 CLI：`node node_modules/playwright/cli.js install chromium`；不调用 npx，不动系统 Chrome。
 * - 缓存用 Playwright 标准缓存或机器本地的 PLAYWRIGHT_BROWSERS_PATH（与运行/检查一致）；已有完整的锁定 revision
 *   直接复用，不联网下载；同一缓存的安装用锁文件串行，避免多个 worktree 同时重下。
 * - 不清理其它项目/其它版本的缓存；发现锁定 revision 的缓存损坏（有完成标记但缺可执行文件、或版本/revision 不符）时
 *   准确报错并指出目录，不自动删除。
 * - 失败信息包含机器、缺项、可复现命令和缓存路径，不输出凭据。
 */
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname, platform, release } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BUNDLED_BINARY_NAMES, BUNDLED_CHANNEL, browserCacheDirectory, executableVersion, probeBrowserIdentity, readPlaywrightLock,
} from './browser-policy.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALL_LOCK_NAME = '.xw-browser-install.lock';
const INSTALL_LOCK_STALE_MS = 30 * 60_000;
const INSTALL_CLI_ARGS = ['install', 'chromium'];

function machine() {
  return { host: hostname(), platform: platform(), release: release(), node: process.version };
}

function binaryDirectory(executable) {
  if (!executable) return null;
  const parts = String(executable).split(/[\\/]/);
  const index = parts.findIndex((part) => /^(?:chromium|chromium_headless_shell|chromium-tip-of-tree|chromium-tip-of-tree-headless-shell)-\d+$/.test(part));
  return index >= 0 ? parts.slice(0, index + 1).join(sep) : dirname(dirname(executable));
}

function markerState(root, lock, env, { resolveExecutable, versionReader } = {}) {
  const cache = browserCacheDirectory(root);
  const result = { cacheDirectory: cache, entries: {}, corrupt: [], missing: [], complete: true };
  const probe = probeBrowserIdentity(root, { env, lock, launchMode: 'headless', resolveExecutable, versionReader });
  for (const kind of BUNDLED_BINARY_NAMES) {
    const info = probe.binaries?.[kind] ?? null;
    const executable = info?.executable ?? null;
    const directory = binaryDirectory(executable);
    const marker = directory ? join(directory, 'INSTALLATION_COMPLETE') : null;
    const markerPresent = Boolean(marker && existsSync(marker));
    const present = Boolean(info?.present);
    const version = info?.version ?? null;
    const expectedVersion = info?.expectedVersion ?? lock.binaries?.[kind]?.browserVersion ?? null;
    const revision = info?.revision ?? null;
    const expectedRevision = info?.expectedRevision ?? lock.binaries?.[kind]?.revision ?? null;
    let state = 'missing';
    if (present && markerPresent) {
      if (expectedVersion && version && version !== expectedVersion) state = 'corrupt-version';
      else if (expectedRevision && revision && revision !== expectedRevision) state = 'corrupt-revision';
      else if (!version) state = 'corrupt-version-unknown';
      else state = 'present';
    } else if (present && !markerPresent) state = 'incomplete';
    else if (!present && markerPresent) state = 'corrupt-missing-executable';
    else state = 'missing';
    result.entries[kind] = {
      state, present, markerPresent, directory, executable, marker,
      version, expectedVersion, revision, expectedRevision,
    };
    if (state === 'present') continue;
    result.complete = false;
    if (state.startsWith('corrupt')) result.corrupt.push({ kind, ...result.entries[kind] });
    else result.missing.push({ kind, ...result.entries[kind] });
  }
  return { ...result, probe };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readLockFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** 串行化同一缓存目录的安装：官方 CLI 之外的一把本机锁，只保护我们这一轮，不删其它目录。 */
async function acquireInstallLock(cacheDirectory, { waitMs = 10 * 60_000, staleMs = INSTALL_LOCK_STALE_MS, now = () => Date.now(), pollMs = 500 } = {}) {
  mkdirSync(cacheDirectory, { recursive: true });
  const file = join(cacheDirectory, INSTALL_LOCK_NAME);
  const token = `${process.pid}-${now()}-${Math.random().toString(36).slice(2, 10)}`;
  const started = now();
  for (;;) {
    try {
      const fd = openSync(file, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({ token, pid: process.pid, host: hostname(), startedAt: new Date(now()).toISOString() }));
      } finally {
        closeSync(fd);
      }
      return {
        file,
        reusedWaitMs: now() - started,
        release() {
          const current = readLockFile(file);
          if (!current || current.token === token) {
            try { unlinkSync(file); } catch { /* 已经被清掉 */ }
          }
        },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const current = readLockFile(file);
    const age = (() => {
      try { return now() - statSync(file).mtimeMs; } catch { return 0; }
    })();
    const holderDead = current && Number.isInteger(current.pid) && !isPidAlive(current.pid);
    const stale = holderDead || age > staleMs;
    if (stale) {
      // 只删确认已退出或超时的这把安装锁；持锁进程还活着就等
      try { unlinkSync(file); } catch { /* 竞争时别人先删了 */ }
      continue;
    }
    if (now() - started >= waitMs) {
      throw new Error(`等待浏览器安装锁超时（${Math.round(waitMs / 1000)}s）：${file} 被 pid ${current?.pid ?? '?'}@${current?.host ?? '?'} 占用；确认它退出后重跑 npm run browser:install`);
    }
    await delay(pollMs);
  }
}

function defaultRunCli({ root, env, cliPath, args }) {
  return new Promise((resolveRun) => {
    // 用 spawnSync 收集完整输出（安装可能很久，但输出有限；maxBuffer 放大到 32 MiB）
    const result = spawnSync(process.execPath, [cliPath, ...args], {
      cwd: root, env, encoding: 'utf8', timeout: 30 * 60_000, windowsHide: true,
      maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
    resolveRun({
      status: result.error ? null : result.status,
      error: result.error ? result.error.message : null,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      command: `node node_modules/playwright/cli.js ${args.join(' ')}`,
    });
  });
}

function defaultRunNpmCi({ root, env, npmCli }) {
  return new Promise((resolveRun) => {
    const result = spawnSync(process.execPath, [npmCli, 'ci', '--no-audit', '--no-fund'], {
      cwd: root, env, encoding: 'utf8', timeout: 30 * 60_000, windowsHide: true,
      maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
    resolveRun({
      status: result.error ? null : result.status,
      error: result.error ? result.error.message : null,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      command: 'npm ci --no-audit --no-fund',
    });
  });
}

function tail(text, lines = 4) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-lines).map((line) => line.slice(0, 300));
}

function describeFailure({ action, error, root, cacheDirectory, missing, corrupt, command, output }) {
  const bits = [`浏览器安装/检查失败（${hostname()} · ${platform()} · Node ${process.version}）`];
  if (error) bits.push(error);
  if (missing?.length) bits.push('缺失：' + missing.map((item) => item.kind).join('、'));
  if (corrupt?.length) {
    bits.push('缓存损坏：' + corrupt.map((item) => `${item.kind}（${item.state}；目录 ${item.directory ?? '未知'}）`).join('、'));
  }
  bits.push('缓存目录：' + (cacheDirectory ?? '未知'));
  bits.push('仓库根目录：' + root);
  bits.push('命令：' + (command ?? 'npm run browser:install'));
  if (action) bits.push('动作：' + action);
  if (output?.length) bits.push('输出末尾：' + output.join(' | '));
  return bits.join('\n');
}

/**
 * 安装/检查锁定浏览器。返回 `{ ok, action, ... }`，不直接退出进程（便于测试注入）。
 * action: 'checked' | 'reused' | 'installed' | 'needs-npm-ci-blocked' | 'blocked' | 'corrupt' | 'install-failed' | 'verify-failed'
 */
export async function installBrowser({
  root = ROOT,
  env = process.env,
  check = false,
  json = false,
  cliPath = join(root, 'node_modules', 'playwright', 'cli.js'),
  npmCli = process.env.npm_execpath ?? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  runCli = defaultRunCli,
  runNpmCi = defaultRunNpmCi,
  resolveExecutable,
  versionReader = executableVersion,
  stderr = process.stderr,
  waitMs = 10 * 60_000,
  now = () => Date.now(),
} = {}) {
  const probeOptions = { resolveExecutable, versionReader };
  // 这里查的、装的永远是锁定 Chromium（bundled 可选能力），和这台机器当前默认用哪个浏览器无关
  const bundledEnv = { ...env, E2E_CHANNEL: BUNDLED_CHANNEL };
  const base = { machine: machine(), root, installs: BUNDLED_CHANNEL, environment: `E2E_CHANNEL=${env.E2E_CHANNEL?.trim() || '(unset → 系统 Chrome)'}` };
  let lock = readPlaywrightLock(root);
  // 根依赖不齐：只有明确安装模式才 npm ci；--check 只报告
  const depProblems = lock.problems.filter((problem) => /缺少已安装依赖|与 lockfile 锁定|无法读取 playwright-core\/browsers\.json|缺少根 package-lock/.test(problem));
  if (depProblems.length) {
    if (check) {
      return {
        ok: false, action: 'blocked', ...base, problems: lock.problems,
        cacheDirectory: browserCacheDirectory(root), command: 'npm ci',
        error: '根依赖未就绪：' + depProblems.join('；'),
      };
    }
    if (!existsSync(join(root, 'package.json')) || !existsSync(join(root, 'package-lock.json'))) {
      return {
        ok: false, action: 'blocked', ...base, problems: depProblems,
        cacheDirectory: browserCacheDirectory(root), command: 'npm ci',
        error: '根 package.json / package-lock.json 缺失，无法安装锁定浏览器：' + depProblems.join('；'),
      };
    }
    stderr.write(`[browser:install] 根依赖未就绪，先执行 npm ci（${depProblems.join('；')}）\n`);
    const ci = await runNpmCi({ root, env, npmCli });
    if (ci.status !== 0) {
      return {
        ok: false, action: 'install-failed', ...base, step: 'npm-ci', command: ci.command ?? 'npm ci',
        output: tail(ci.stderr || ci.stdout), error: `npm ci 失败（${ci.error ?? 'exit ' + ci.status}）`,
        cacheDirectory: browserCacheDirectory(root),
      };
    }
    lock = readPlaywrightLock(root);
    const stillBroken = lock.problems.filter((problem) => /缺少已安装依赖|与 lockfile 锁定|无法读取 playwright-core\/browsers\.json|缺少根 package-lock/.test(problem));
    if (stillBroken.length) {
      return {
        ok: false, action: 'verify-failed', ...base, step: 'npm-ci', command: 'npm ci',
        problems: lock.problems, error: 'npm ci 后根依赖仍未就绪：' + stillBroken.join('；'),
        cacheDirectory: browserCacheDirectory(root),
      };
    }
  }
  const lockMetadataProblems = lock.problems.filter((problem) => !depProblems.includes(problem));
  if (lockMetadataProblems.length) {
    return {
      ok: false, action: 'blocked', ...base, problems: lock.problems,
      error: 'Playwright 锁定元数据不完整：' + lockMetadataProblems.join('；'),
      cacheDirectory: browserCacheDirectory(root), command: 'npm ci',
    };
  }
  const initial = markerState(root, lock, bundledEnv, probeOptions);
  const cacheDirectory = initial.cacheDirectory;
  if (check) {
    const problems = [...lock.problems, ...initial.probe.problems];
    return {
      ok: problems.length === 0, action: 'checked', ...base, problems,
      cacheDirectory, command: 'npm run browser:install -- --check',
      identity: initial.probe, entries: initial.entries,
      ...(problems.length ? { error: problems.join('；') } : {}),
    };
  }
  if (initial.corrupt.length) {
    // 不自动删除/覆盖损坏的锁定 revision 目录：准确报错并给出可复现的修复命令
    return {
      ok: false, action: 'corrupt', ...base,
      cacheDirectory, command: 'npm run browser:install',
      corrupt: initial.corrupt, entries: initial.entries, identity: initial.probe,
      error: describeFailure({
        action: '锁定 revision 的缓存内容损坏，不自动删除（避免动到可能正在使用的缓存）',
        error: '检测到损坏的浏览器缓存目录：' + initial.corrupt.map((item) => `${item.kind} ${item.directory ?? '(未知路径)'} [${item.state}]`).join('；')
          + `。确认没有浏览器正在使用后，删除这些目录并重跑 npm run browser:install`,
        root, cacheDirectory, corrupt: initial.corrupt, command: 'npm run browser:install',
      }),
    };
  }
  if (initial.probe.problems.length === 0 && initial.complete) {
    return {
      ok: true, action: 'reused', ...base,
      cacheDirectory, entries: initial.entries, identity: initial.probe,
      binaries: initial.entries, downloaded: false,
    };
  }
  if (!existsSync(cliPath)) {
    return {
      ok: false, action: 'blocked', ...base,
      cacheDirectory, command: 'npm ci',
      error: describeFailure({
        error: `找不到根目录 Playwright CLI：${cliPath}`, root, cacheDirectory,
        missing: initial.missing, command: 'npm ci',
      }),
    };
  }
  let acquire;
  try {
    acquire = await acquireInstallLock(cacheDirectory, { waitMs, now });
  } catch (error) {
    return {
      ok: false, action: 'blocked', ...base,
      cacheDirectory, command: 'npm run browser:install',
      error: describeFailure({ action: '安装锁等待失败', error: error.message, root, cacheDirectory, missing: initial.missing }),
    };
  }
  try {
    // 拿到锁以后再检查一次：可能另一个安装刚刚完成
    const again = markerState(root, lock, bundledEnv, probeOptions);
    if (again.complete && again.probe.problems.length === 0 && !again.corrupt.length) {
      return {
        ok: true, action: 'reused', ...base,
        cacheDirectory, entries: again.entries, identity: again.probe,
        waitedForLockMs: acquire.reusedWaitMs, downloaded: false,
      };
    }
    if (again.corrupt.length) {
      return {
        ok: false, action: 'corrupt', ...base,
        cacheDirectory, entries: again.entries, identity: again.probe, corrupt: again.corrupt,
        error: describeFailure({ error: '检测到损坏的浏览器缓存目录', root, cacheDirectory, corrupt: again.corrupt, command: 'npm run browser:install' }),
      };
    }
    stderr.write(`[browser:install] ${hostname()} · ${platform()} · 安装锁定 Chromium 到 ${cacheDirectory}\n`);
    const cli = await runCli({ root, env, cliPath, args: INSTALL_CLI_ARGS, cacheDirectory });
    if (cli.status !== 0) {
      const missing = again.missing.map((item) => item.kind);
      return {
        ok: false, action: 'install-failed', ...base,
        cacheDirectory, command: cli.command ?? `node node_modules/playwright/cli.js ${INSTALL_CLI_ARGS.join(' ')}`,
        output: tail(cli.stderr || cli.stdout),
        missing: again.missing, corrupt: [],
        error: describeFailure({
          action: '官方 Playwright CLI 安装失败（检查网络/磁盘空间；不会修改系统 Chrome）',
          error: cli.error ?? `退出码 ${cli.status}`,
          root, cacheDirectory, missing: again.missing, command: cli.command,
          output: tail(cli.stderr || cli.stdout),
        }),
      };
    }
  } finally {
    acquire.release();
  }
  const verified = markerState(root, lock, bundledEnv, probeOptions);
  const identityProblems = [...new Set([...lock.problems, ...verified.probe.problems])];
  if (!verified.complete || identityProblems.length) {
    return {
      ok: false, action: 'verify-failed', ...base,
      cacheDirectory, entries: verified.entries, identity: verified.probe, problems: identityProblems,
      command: 'npm run browser:install',
      error: describeFailure({
        action: '安装后校验失败', root, cacheDirectory, missing: verified.missing, corrupt: verified.corrupt,
        command: 'npm run browser:install', output: identityProblems,
      }),
    };
  }
  return {
    ok: true, action: 'installed', ...base,
    cacheDirectory, entries: verified.entries, identity: verified.probe, downloaded: true,
    binaries: verified.entries,
  };
}

function summarize(result) {
  const lines = [];
  const id = result.identity;
  if (id) {
    lines.push(`浏览器：${id.channel} · ${id.kind ?? '未解析'} · ${id.version ?? '版本未知'}${id.expectedVersion ? `（期望 ${id.expectedVersion}）` : ''} · revision ${id.revision ?? '—'}${id.expectedRevision ? `（期望 ${id.expectedRevision}）` : ''} · ${id.launchMode}`);
  }
  if (result.entries) {
    for (const [kind, entry] of Object.entries(result.entries)) {
      lines.push(`  ${kind}: ${entry.state}${entry.version ? ' ' + entry.version : ''}${entry.revision ? ' rev ' + entry.revision : ''} ${entry.directory ?? ''}`);
    }
  }
  lines.push(`缓存目录：${result.cacheDirectory ?? '未知'}`);
  if (result.problems?.length) for (const problem of result.problems) lines.push('问题：' + problem);
  if (result.error) lines.push(result.error);
  if (result.ok) {
    const actionText = { checked: '检查通过', reused: '已有完整锁定浏览器，复用（未下载）', installed: '安装完成并校验通过' }[result.action] ?? result.action;
    lines.push(`结论：${actionText}`);
  } else {
    lines.push(`结论：失败（${result.action}）`);
  }
  return lines.join('\n');
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const check = args.includes('--check');
  const unknown = args.filter((arg) => !['--json', '--check'].includes(arg));
  if (unknown.length) {
    console.error(`未知参数：${unknown.join(' ')}；用法：npm run browser:install [-- --check] [-- --json]`);
    process.exitCode = 2;
  } else {
    const result = await installBrowser({ check, json });
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const line of summarize(result).split('\n')) (result.ok ? console.log : console.error)(line);
    }
    process.exitCode = result.ok ? 0 : result.action === 'blocked' || result.action === 'corrupt' ? 2 : 1;
  }
}
