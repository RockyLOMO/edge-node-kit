#!/usr/bin/env node
/**
 * 根目录的 Playwright CLI 调度（26 号方案 §5.2）。
 *
 *   node tools/playwright/browser.mjs run --session <名字> <命令> [参数…]   在指定会话里执行一条 CLI 命令
 *   node tools/playwright/browser.mjs list                                  列出当前会话
 *   node tools/playwright/browser.mjs check                                 自检：版本、浏览器、Test、CLI 往返、网络约束、双会话、代理绕过
 *
 * 规则：
 * - 固定从仓库根目录那一份 Playwright 启动（node node_modules/playwright/cli.js），参数按数组原样传递；
 *   缺依赖时直接报错，不会让 npx 悄悄下载别的版本。
 * - 每次操作必须带会话名（按「工程-任务」命名，例如 game-ui-1204），不共用默认会话。
 * - 只允许本机回环地址；不允许 attach 用户的浏览器、持久化 profile 或改写浏览器存储。
 * - 只关闭自己指定的会话，不用 close-all / kill-all（那会关掉别的 Agent 或用户的会话）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withLoopbackNoProxy } from './no-proxy.mjs';
import { browserCacheDirectory, browserIdentityProblems, launchOptionsFor, probeBrowserIdentity, readPlaywrightLock, resolveBrowserPolicy } from './browser-policy.mjs';
import { VIEWPORTS } from './viewports.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = join(ROOT, 'node_modules', 'playwright', 'cli.js');
const CONFIG = join(ROOT, '.playwright', 'cli.config.json');
const require = createRequire(import.meta.url);

const SESSION_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LOOPBACK_URL = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?([/?#]|$)/i;
/** 允许的命令：页面操作、导航、键鼠、截图、日志、网络拦截和只读的存储查询 */
const ALLOWED = new Set([
  'open', 'goto', 'reload', 'go-back', 'go-forward',
  'snapshot', 'find', 'click', 'dblclick', 'fill', 'type', 'press', 'keydown', 'keyup', 'select', 'check', 'uncheck', 'hover', 'drag',
  'mousemove', 'mousedown', 'mouseup', 'mousewheel', 'resize',
  'screenshot', 'console', 'requests', 'eval', 'run-code', 'dialog-accept', 'dialog-dismiss',
  'route', 'route-list', 'unroute',
  'tab-list', 'tab-new', 'tab-select', 'tab-close',
  'localstorage-list', 'localstorage-get', 'cookie-list', 'cookie-get',
  'list', 'close',
]);
const FORBIDDEN_OPTIONS = new Set(['--persistent', '--profile', '--config', '--extension', '--cdp']);
/** CLI 的全局开关，必须写在命令前面：--raw 只留结果，--json 把回复包成 JSON */
const GLOBAL_OPTIONS = new Set(['--raw', '--json']);

function fail(message, code = 2) {
  console.error(message);
  process.exit(code);
}

function requireCli() {
  if (!existsSync(CLI)) fail(`找不到根目录的 Playwright：${CLI}\n先在仓库根目录执行 npm ci。`);
}

/**
 * 执行一条 CLI 命令并收集输出。
 * 用 exit 事件而不是 close：CLI 第一次 open 时会留下一个后台守护进程，它继承了输出管道，
 * close 要等管道关掉才触发（守护进程一直在，命令就永远不返回）。
 */
function openArgs(policy, ...args) {
  return ['open', ...args, `--config=${CONFIG}`, ...(policy.channel ? [`--browser=${policy.channel}`] : [])];
}

function runCli(session, args, options = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [CLI, 'cli', `-s=${session}`, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const done = (status) => {
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolveRun({ status, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill();
      done(null);
      stderr += '\n（超时）';
    }, options.timeout ?? 60_000);
    child.on('exit', (code) => done(code));
    child.on('error', (error) => {
      stderr += error.message;
      done(null);
    });
  });
}

function takeOption(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  argv.splice(index, 2);
  return value;
}

function commandRun(argv) {
  requireCli();
  const session = takeOption(argv, '--session');
  if (!session) fail('必须带 --session <名字>：会话按「工程-任务」命名，例如 game-ui-1204。');
  if (!SESSION_NAME.test(session)) fail(`会话名只能用小写字母、数字和连字符（40 个字符以内）：${session}`);
  const globals = [];
  while (argv.length && GLOBAL_OPTIONS.has(argv[0])) globals.push(argv.shift());
  const [command, ...rest] = argv;
  if (!command) fail('缺少命令。');
  if (!ALLOWED.has(command)) fail(`不允许的命令「${command}」。\n允许：${[...ALLOWED].join(' ')}`);
  for (const arg of rest) {
    if (/^https?:\/\//i.test(arg) && !LOOPBACK_URL.test(arg)) fail(`只允许访问本机回环地址（127.0.0.1 / localhost）：${arg}`);
    if (FORBIDDEN_OPTIONS.has(arg.split('=')[0])) fail(`不允许 ${arg}：不 attach 用户的浏览器，也不使用持久化 profile。`);
  }
  let policy;
  try {
    policy = resolveBrowserPolicy(process.env);
  } catch (error) {
    fail(error.message);
  }
  const args = command === 'open'
    ? openArgs(policy, ...rest)
    : [command, ...rest];
  const result = spawnSync(process.execPath, [CLI, 'cli', `-s=${session}`, ...globals, ...args], { cwd: ROOT, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

function commandList() {
  requireCli();
  const result = spawnSync(process.execPath, [CLI, 'cli', 'list'], { cwd: ROOT, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>browser-check</title>
<button id="b" onclick="document.querySelector('#out').textContent='clicked'">点我</button>
<p id="out">idle</p>
<div id="source" draggable="true" ondragstart="event.dataTransfer.setData('text/plain','x')">源</div>
<div id="target" ondragover="event.preventDefault()" ondrop="event.preventDefault();this.textContent='dropped'">目标</div>`;

const tail = (text, lines = 6) => (text ?? '').trim().split('\n').slice(-lines).join('\n');

function listen(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen(server.address().port));
  });
}

/**
 * 用 Node 自带的 fetch 访问本机服务：走环境变量里的代理（NODE_USE_ENV_PROXY=1），看 NO_PROXY 是否让回环地址绕过它。
 * 必须异步启动子进程：本进程同时在跑测试用的静态服务器，同步等待会把事件循环卡住，服务器就没法应答。
 */
function fetchThroughProxy(url, noProxy) {
  const script = "fetch(process.argv[1]).then((r) => r.text()).then((t) => { console.log('ok ' + t.length); }).catch((e) => { console.log('fail ' + e.message + ' ' + (e.cause?.code ?? '')); process.exit(1); })";
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', http_proxy: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9' };
  if (noProxy) {
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
  } else {
    delete env.NO_PROXY;
    delete env.no_proxy;
  }
  return new Promise((resolveFetch) => {
    const child = spawn(process.execPath, ['-e', script, url], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolveFetch({ status: code, output: output.trim() });
    });
  });
}

async function commandCheck() {
  requireCli();
  const outDir = join(ROOT, 'test-results', 'browser-check');
  mkdirSync(outDir, { recursive: true });
  const failures = [];
  const expect = (ok, label, detail = '') => {
    console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${detail ? `  ${detail}` : ''}`);
    if (!ok) failures.push(label);
  };

  // 1. 版本和真实路径：三个包必须同版本、都来自根目录，并与根 package-lock 锁定的版本一致
  console.log('版本和路径');
  const versions = {};
  for (const name of ['@playwright/test', 'playwright', 'playwright-core']) {
    const file = require.resolve(`${name}/package.json`);
    versions[name] = { version: JSON.parse(require('node:fs').readFileSync(file, 'utf8')).version, path: dirname(file) };
    console.log(`       ${name} ${versions[name].version}  ${versions[name].path}`);
  }
  const lock = readPlaywrightLock(ROOT);
  const distinct = new Set(Object.values(versions).map((entry) => entry.version));
  expect(distinct.size === 1 && lock.aligned && lock.matchesLock && Boolean(lock.locked.playwright),
    `三个包同版本且与根 lockfile 一致（锁定 ${lock.locked.playwright ?? '未知'}）`);
  for (const problem of lock.problems) expect(false, problem);
  for (const kind of ['chromium', 'chromium-headless-shell']) {
    const meta = lock.binaries?.[kind];
    console.log(`       ${kind}: revision ${meta?.revision ?? '缺失'} · ${meta?.browserVersion ?? '缺失'}${meta?.title ? ` · ${meta.title}` : ''}`);
  }

  // 2. 浏览器身份与真实启动：默认用系统 Chrome；E2E_CHANNEL=bundled 用 Playwright 锁定 Chromium
  console.log('浏览器');
  let cliPolicy;
  try {
    cliPolicy = resolveBrowserPolicy(process.env);
  } catch (error) {
    expect(false, error.message);
    cliPolicy = { channel: undefined, canonicalChannel: 'invalid', mode: 'invalid' };
  }
  const identity = probeBrowserIdentity(ROOT, { env: process.env, launchMode: 'headless', lock });
  const identityProblems = browserIdentityProblems(identity);
  console.log(`       策略 ${identity.mode ?? 'invalid'} · channel=${identity.channel} · kind=${identity.kind ?? '—'} · launchMode=${identity.launchMode ?? '—'}`);
  console.log(`       实际 ${identity.version ?? '版本未知'}${identity.revision ? `（revision ${identity.revision}）` : ''}${identity.expectedVersion ? ` · 期望 ${identity.expectedVersion}（revision ${identity.expectedRevision}）` : ''}`);
  if (identity.executable) console.log(`       路径 ${identity.executable}`);
  console.log(`       Playwright 浏览器缓存 ${browserCacheDirectory(ROOT)}（E2E_CHANNEL=bundled 可选能力用）`);
  for (const problem of identityProblems) expect(false, problem);
  const { chromium } = await import('@playwright/test');
  let browser = null;
  try {
    browser = await chromium.launch(launchOptionsFor(process.env, { headless: true }));
    const launchedVersion = browser.version();
    console.log(`       已启动 ${identity.channel} · ${identity.kind ?? 'chromium'} ${launchedVersion}（实际 launch browser.version()）`);
    expect(identity.present === true && Boolean(identity.version) && launchedVersion === identity.version && !identity.policyError,
      `${identity.channel} 实际 launch 版本 ${launchedVersion} 与二进制版本 ${identity.version ?? '未知'} 一致`);
    if (identity.mode === 'bundled') expect(launchedVersion === identity.expectedVersion, `实际启动版本 ${launchedVersion} 等于锁定版本 ${identity.expectedVersion}`);
  } catch (error) {
    console.log(`       启动失败：${error.message.split('\n')[0]}`);
    expect(false, `${identity.channel} 可以启动（${error.message.split('\n')[0]}）`);
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }

  // 3. Playwright Test 自检：公共设备表、代理合并、浏览器默认值
  console.log('Playwright Test 自检');
  const test = spawnSync(process.execPath, [CLI, 'test', '--config', join('tools', 'playwright', 'selfcheck.config.ts')], { cwd: ROOT, encoding: 'utf8', timeout: 180_000 });
  console.log(tail(test.stdout + test.stderr, 8));
  expect(test.status === 0, 'selfcheck.spec.ts 全部通过');

  // 4. CLI 往返：open / snapshot / click / drag / resize / screenshot / console / close
  console.log('CLI 往返');
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(PAGE);
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}/`;
  const session = `check-${process.pid}`;
  const ipad = VIEWPORTS.ipadLandscape.viewport;
  const device = '--device=iPad Pro 11 landscape';
  try {
    const steps = [
      ['open', openArgs(cliPolicy, base, device)],
      ['resize', ['resize', String(ipad.width), String(ipad.height)]],
      ['snapshot', ['snapshot', `--filename=${join(outDir, 'snapshot.yml')}`]],
      ['click', ['click', "getByRole('button', { name: '点我' })"]],
      ['点击结果', ['eval', "document.querySelector('#out').textContent"], 'clicked'],
      ['drag', ['drag', '#source', '#target']],
      ['拖拽结果', ['eval', "document.querySelector('#target').textContent"], 'dropped'],
      ['窗口尺寸', ['eval', 'innerWidth + "x" + innerHeight'], `${ipad.width}x${ipad.height}`],
      ['screenshot', ['screenshot', `--filename=${join(outDir, `check-${ipad.width}x${ipad.height}.png`)}`]],
      ['console', ['console']],
    ];
    for (const [label, args, contains] of steps) {
      const result = await runCli(session, args);
      const output = result.stdout + result.stderr;
      const ok = result.status === 0 && (!contains || output.includes(contains));
      expect(ok, label, ok ? '' : `退出码 ${result.status}：${tail(output, 3)}`);
    }
    // CLI 实际启动的浏览器版本：设备模拟会覆盖 UA，用 high-entropy fullVersionList 读真实 Chromium 完整版本；
    // bundled 必须就是锁定版本（证明 .playwright/cli.config.json 没有走系统 Chrome）
    const uaRun = await runCli(session, ['eval', 'navigator.userAgentData.getHighEntropyValues(["fullVersionList"]).then(v => JSON.stringify(v.fullVersionList))']);
    const uaOutput = `${uaRun.stdout}${uaRun.stderr}`;
    const resultLine = /### Result\r?\n([^\r\n]+)/.exec(uaOutput)?.[1]?.trim() ?? '';
    let brands = null;
    try {
      let value = resultLine;
      for (let depth = 0; depth < 2 && typeof value === 'string'; depth++) value = JSON.parse(value);
      if (Array.isArray(value)) brands = value;
    } catch {
      brands = null;
    }
    const uaVersion = brands?.find((entry) => /HeadlessChrome|Chromium|Chrome/i.test(String(entry?.brand)))?.version ?? null;
    console.log(`       CLI 浏览器完整版本 ${uaVersion ?? '未知'}${identity.mode === 'bundled' ? `（期望 ${identity.expectedVersion}）` : ''}`);
    expect(uaRun.status === 0 && Boolean(uaVersion), 'CLI 能读到浏览器 fullVersionList 版本', uaVersion ? '' : tail(uaOutput, 4));
    if (identity.mode === 'bundled') {
      expect(uaVersion === identity.expectedVersion, `CLI 实际版本 ${uaVersion} 等于锁定版本 ${identity.expectedVersion}`);
    }
    expect(existsSync(join(outDir, `check-${ipad.width}x${ipad.height}.png`)), '截图文件已生成', join(outDir, `check-${ipad.width}x${ipad.height}.png`));
    expect(existsSync(join(outDir, 'snapshot.yml')), '快照文件已生成');

    // 5. 网络约束：外网地址必须被拒绝。拒绝后这一页会停在 Chrome 的错误页上，所以再导航回本机地址确认会话还能用
    console.log('网络约束');
    const outside = await runCli(session, ['goto', 'https://example.com/']);
    const outsideText = outside.stdout + outside.stderr;
    expect(outside.status !== 0 && /ERR_BLOCKED_BY_CLIENT|not allowed|blocked/i.test(outsideText), '访问外网被拒绝', `退出码 ${outside.status}：${tail(outsideText, 2)}`);
    const back = await runCli(session, ['goto', base]);
    const title = await runCli(session, ['eval', 'document.title']);
    expect(back.status === 0 && title.status === 0 && (title.stdout + title.stderr).includes('browser-check'), '拒绝后还能导航回本机页面');
  } finally {
    await runCli(session, ['close']);
    server.close();
  }

  // 6. 双会话隔离：各自的数据互不可见，关掉一个不影响另一个
  console.log('双会话隔离');
  const server2 = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><meta charset="utf-8"><title>session-check</title>');
  });
  const port2 = await listen(server2);
  const base2 = `http://127.0.0.1:${port2}/`;
  const a = `check-a-${process.pid}`;
  const b = `check-b-${process.pid}`;
  try {
    expect((await runCli(a, openArgs(cliPolicy, base2, device))).status === 0, '会话 A 打开');
    expect((await runCli(b, openArgs(cliPolicy, base2, device))).status === 0, '会话 B 打开');
    const written = await runCli(a, ['eval', "(() => { localStorage.setItem('probe', 'A'); return localStorage.getItem('probe'); })()"]);
    expect(written.status === 0 && (written.stdout + written.stderr).includes('A'), '会话 A 写入自己的存储');
    const read = await runCli(b, ['eval', "String(localStorage.getItem('probe'))"]);
    expect(read.status === 0 && (read.stdout + read.stderr).includes('null'), '会话 B 看不到 A 的存储');
    expect((await runCli(a, ['close'])).status === 0, '关闭会话 A');
    const alive = await runCli(b, ['eval', 'document.title']);
    expect(alive.status === 0 && (alive.stdout + alive.stderr).includes('session-check'), '会话 B 没有被 A 的关闭连带关掉');
  } finally {
    await runCli(a, ['close']);
    await runCli(b, ['close']);
    server2.close();
  }

  // 7. 代理绕过：回环地址写进 NO_PROXY 之后不经过代理
  console.log('代理绕过');
  const server3 = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('local');
  });
  const port3 = await listen(server3);
  const base3 = `http://127.0.0.1:${port3}/`;
  try {
    const env = { ...process.env };
    env.NO_PROXY = 'example.com';
    delete env.no_proxy;
    const merged = withLoopbackNoProxy(env);
    const bypassed = await fetchThroughProxy(base3, merged);
    const proxied = await fetchThroughProxy(base3, '');
    expect(bypassed.status === 0, '写进 NO_PROXY 后直连本机', bypassed.output);
    expect(proxied.status !== 0, '不写 NO_PROXY 时请求被死代理拦住（说明这项检查有效）', proxied.output);
  } finally {
    server3.close();
  }

  console.log(failures.length ? `\n自检失败 ${failures.length} 项：${failures.join('、')}` : '\n自检全部通过');
  process.exit(failures.length ? 1 : 0);
}

const [command, ...argv] = process.argv.slice(2);
if (command === 'run') commandRun(argv);
else if (command === 'list') commandList();
else if (command === 'check') await commandCheck();
else fail('用法：node tools/playwright/browser.mjs run --session <名字> <命令> [参数…] | list | check');
