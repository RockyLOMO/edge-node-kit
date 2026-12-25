// 端到端服务运行正式入口。每次运行的测试数据库和本地控制通道均独立。
// 运行目录（归属、登记、清理）走 tools/playwright/run-resources.mjs，和持久化 profile、声音包共用同一份。
import requireTestQueue from '../../../tools/testing/require-queue.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { readTimeoutScale, timeoutFor } from '../../../tools/playwright/timeouts.mjs';
import { claimRun, cleanupRun as cleanupRunRoot, ensureRunRoot, formatDeferred, registerResource, releaseResource, runIdentity } from '../../../tools/playwright/run-resources.mjs';

const script = fileURLToPath(import.meta.url);
export const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
export const defaultDist = join(repoRoot, 'game-client', 'dist');
/** 60 号 §6：动作实验室测试宿主的构建产物（npm run build 的最后一步 game-lab-build） */
export const defaultLabDist = join(repoRoot, 'game-client', 'dist-lab');

// 45 号 §3：这一轮的技术等待倍率（显式 E2E_TIMEOUT_SCALE > 分发工具按机器设的默认值 > 1.0），模块加载时读一次
const scale = readTimeoutScale(process.env).scale;

function validatePort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid E2E port: ' + port);
  return port;
}

const autoPortFile = (port) => 'port-' + validatePort(port);

export function dataDirFor(port) {
  const { root } = runIdentity();
  const portFile = join(root, autoPortFile(port));
  try {
    const name = readFileSync(portFile, 'utf8');
    if (!/^auto-[0-9a-f-]{36}$/.test(name)) throw new Error('Invalid E2E data directory mapping: ' + portFile);
    return join(root, name);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return join(root, String(port));
  }
}

/** 本次运行自己的临时目录（各端口的数据目录、profile、声音包都放在它下面）。测试要落一次性文件时放这里：整套结束由 globalTeardown 统一删掉 */
export function runRoot() {
  return ensureRunRoot(runIdentity()).root;
}

export function prepareDataDir(port) {
  runRoot();
  const dataDir = dataDirFor(port);
  mkdirSync(dataDir, { recursive: true });
  if (!lstatSync(dataDir).isDirectory()) throw new Error('E2E data directory must be owned by the run');
  return dataDir;
}

function endpoint(port) {
  const name = 'dt-e2e-' + runIdentity().key + '-' + validatePort(port);
  if (process.platform === 'win32') return '\\\\.\\pipe\\' + name;
  if (process.platform === 'linux') return '\0' + name;
  return join(tmpdir(), name);
}

const STATIC_ROOT_NAME = 'static';

/**
 * 60 号 §6：把 game-client/dist 和 game-client/dist-lab 拼成一份静态根交给正式服务端（game-server/src/app.ts 只认一个 STATIC_DIR，
 * 生产代码不动）。<runRoot>/static/ 里：dist 顶层的目录做成链接（Windows junction / POSIX symlink——一万七千段语音不拷贝），
 * 顶层的文件原样拷贝（index.html、sw.js 这些小文件），再加一条 lab → dist-lab。
 * 服务端透过链接读文件，/lab/ 由此和 / 挂在同一个根下（子路径部署 /xiaowang/lab/ 同理，服务端对两份前缀用同一个根）。
 * dist-lab/index.html 不存在（没跑 build:lab）→ 原样返回 dist，一切照旧，/lab/ 是 404。
 * 幂等：34 号会停掉服务再拉起来，链接已经在就复用。
 */
export function staticRootFor(dist = defaultDist, labDist = defaultLabDist, root = runRoot()) {
  const distDir = resolve(dist);
  if (!existsSync(join(resolve(labDist), 'index.html'))) return distDir;
  const staticRoot = join(root, STATIC_ROOT_NAME);
  mkdirSync(staticRoot, { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const isLink = (path) => {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch {
      return false;
    }
  };
  for (const entry of readdirSync(distDir, { withFileTypes: true })) {
    if (entry.name === STATIC_ROOT_NAME || entry.name === 'lab') continue;
    const source = join(distDir, entry.name);
    const target = join(staticRoot, entry.name);
    if (entry.isDirectory()) {
      if (isLink(target)) continue;
      rmSync(target, { recursive: true, force: true });
      symlinkSync(source, target, linkType);
    } else if (entry.isFile()) {
      copyFileSync(source, target);
    }
  }
  const lab = join(staticRoot, 'lab');
  if (!isLink(lab)) {
    rmSync(lab, { recursive: true, force: true });
    symlinkSync(resolve(labDist), lab, linkType);
  }
  return staticRoot;
}

/**
 * 收尾时先把 static/ 里的链接拆掉（unlink 只删链接本身，不碰 game-client/dist、game-client/dist-lab），再让 cleanupRun 删运行目录：
 * 不依赖「递归删除会不会跟进 junction」——Node 的 rmSync 确实只拆链接，但这里是明确的不变量，孤儿扫描删旧目录时也一样安全。
 */
export function removeStaticRootLinks(root = runRoot()) {
  const staticRoot = join(root, STATIC_ROOT_NAME);
  let entries;
  try {
    entries = readdirSync(staticRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(staticRoot, entry.name);
    try {
      if (lstatSync(path).isSymbolicLink()) unlinkSync(path);
    } catch {
      // 拆不掉的留孤儿扫描处理（目录删除会如实报 deferred）
    }
  }
}

/**
 * 用例重启时复用本次运行的数据，其他运行即使同端口也拿不到这份数据。
 * `stdio` 传 'ignore' 时服务不再挂在用例进程的输出管道上：用例所在的 worker 退出后它照样活着，
 * 直到整套运行收尾（globalTeardown）按控制通道把它停掉。
 */
export function startServer(port, dist = defaultDist, extraEnv = {}, stdio = 'inherit') {
  const dataDir = port === 0 ? join(runRoot(), 'auto-' + randomUUID()) : prepareDataDir(port);
  const child = spawn(process.execPath, [script, '--owned-process', String(port)], {
    cwd: join(repoRoot, 'game-server'),
    stdio: stdio === 'ignore' ? stdio : ['inherit', 'inherit', 'inherit', 'ipc'],
    env: {
      ...process.env,
      ...extraEnv,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      DB_FILE: join(dataDir, 'dreamtown.sqlite'),
      // 60 号 §6：有 game-client/dist-lab 时给它拼一份带 lab → dist-lab 的静态根（staticRootFor），没有就是 dist 本身
      STATIC_DIR: staticRootFor(dist),
      // 限流由服务端单测覆盖，E2E 需每条业务测试注册独立账号。
      REGISTER_PER_HOUR: '10000',
      LOGIN_PER_QUARTER_HOUR: '10000',
      LOGIN_FAILURES_PER_QUARTER_HOUR: '10000',
      TAKEOVER_PER_QUARTER_HOUR: '10000',
      LOG_LEVEL: 'warn',
      // 普通端到端不连外网：天气上游关掉，接口如实返回 503（要连真实上游时显式设 E2E_WEATHER_UPSTREAM=on）
      WEATHER_UPSTREAM: process.env.E2E_WEATHER_UPSTREAM === 'on' ? 'on' : 'off',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      E2E_RUN_ID: process.env.E2E_RUN_ID,
      E2E_RUN_OWNER: process.env.E2E_RUN_OWNER,
    },
  });
  // 登记这个服务进程（每个进程一条，同一端口重启多次互不覆盖）：孤儿扫描据此判断它是否还在
  const run = runIdentity();
  const id = `${port}-${child.pid}`;
  if (child.pid !== undefined) registerResource(run, 'server', id, { port, childPid: child.pid });
  child.once('close', () => {
    try {
      releaseResource(run, 'server', id);
    } catch {
      // 撤销登记失败只影响孤儿扫描的判断（它会多等一轮），不影响运行
    }
  });
  return child;
}

function control(port, command) {
  const { owner } = runIdentity();
  return new Promise((resolveResponse, reject) => {
    let response = '';
    const socket = createConnection(endpoint(port));
    // 机器忙的时候（同时在跑单测、构建）控制通道可能几秒不回：按 CONTROL_CHANNEL 类别等（20 秒 × 倍率）
    socket.setTimeout(timeoutFor('CONTROL_CHANNEL', { scale }), () => socket.destroy(new Error('E2E server control timed out')));
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(command + ' ' + owner + '\n'));
    socket.on('data', (data) => { response += data; });
    socket.once('end', () => {
      if (response !== 'ready' && response !== 'starting' && response !== 'stopping') {
        reject(new Error('E2E server did not verify its run owner'));
        return;
      }
      resolveResponse(response);
    });
    socket.once('error', (error) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolveResponse(null);
      else reject(error);
    });
  });
}

/** 仅通过当前运行的受认证控制通道请求停止，不读取或杀死磁盘上的 PID。 */
export async function killServer(port) {
  const response = await control(port, 'stop');
  if (!response) return false;
  const deadline = performance.now() + timeoutFor('SERVICE_READY', { scale, base: 10_000 });
  do {
    await delay(100);
    if (!(await control(port, 'status'))) return true;
  } while (performance.now() < deadline);
  throw new Error('E2E server is still running on port ' + port);
}

export async function waitForHealth(port, timeoutMs = timeoutFor('SERVICE_READY', { scale })) {
  const deadline = performance.now() + timeoutMs;
  do {
    if (await control(port, 'status') === 'ready') {
      try {
        const res = await fetch('http://127.0.0.1:' + port + '/healthz', { signal: AbortSignal.timeout(timeoutFor('PROBE_REQUEST', { scale })) });
        if (res.ok) return;
      } catch {
        // 正式 HTTP 服务尚未就绪。
      }
    }
    await delay(200);
  } while (performance.now() < deadline);
  throw new Error('E2E server on port ' + port + ' did not become healthy');
}

/**
 * Playwright 在整个 run 收尾时关闭各场景专用服务，再删除当前运行的临时数据（run-resources.mjs 的 cleanupRun）。
 * 返回清理报告：停不掉、删不掉、来历不明的目录都记在 deferred 里（路径 + 错误类别），由 teardown 如实打印。
 */
export async function cleanupRun() {
  return cleanupRunRoot(runIdentity(), {
    close: async (run) => {
      for (const entry of readdirSync(run.root, { withFileTypes: true })) {
        if (entry.isDirectory() && /^\d+$/.test(entry.name)) await killServer(Number(entry.name));
        const autoPort = entry.isFile() && /^port-(\d+)$/.exec(entry.name);
        if (autoPort) await killServer(Number(autoPort[1]));
      }
      // 服务都停了再拆静态根里的链接：之后删运行目录时不会经过链接碰到 game-client/dist
      removeStaticRootLinks(run.root);
    },
  });
}

/**
 * 端到端的时间基准。41 号 V3 起店铺按真实时间营业、居民按真实时间作息，43 号 A2 起借车 / 取号要服务端按营业时间确认：
 * 半夜跑端到端时店铺全是关的、居民全在家，用例里「任何时刻都能进店、街上有人」的隐含假设就不成立——这是用例的缺陷，不是产品缺陷。
 * E2E_CLOCK（HH:mm，小镇时区 Asia/Shanghai，默认 10:30；写 off 则按真实时间）把本服务进程的时钟拨到「下一个」这一刻：
 * 客户端的统一现实时钟以服务器时间校准（worldClock.calibrate），于是营业、居民作息、灯光在两端一起走。
 * 只改测试用的这个服务进程，不改产品代码；永远向前拨，客户端「时钟不倒退」的下界才收得住。
 */
function applyTestClock() {
  const raw = process.env.E2E_CLOCK ?? '10:30';
  const match = raw === 'off' ? null : /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!match) {
    if (raw !== 'off') console.error(`E2E_CLOCK 不是 HH:mm 也不是 off，按真实时间运行：${raw}`);
    return;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return;
  const RealDate = Date;
  const now = RealDate.now();
  // Asia/Shanghai 固定 UTC+08:00、没有夏令时：把 UTC 字段当当地字段用
  const local = new RealDate(now + 8 * 3_600_000);
  let target = RealDate.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour, minute, 0, 0) - 8 * 3_600_000;
  if (target <= now) target += 24 * 3_600_000;
  const offset = target - now;
  class ShiftedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...args);
    }
    static now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = ShiftedDate;
}

async function launchOwnedProcess(port) {
  applyTestClock();
  const { owner } = runIdentity();
  let ready = false;
  let stopping = false;
  const shutdown = () => {
    stopping = true;
    if (ready) process.emit('SIGTERM', 'SIGTERM');
  };
  process.once('disconnect', shutdown);
  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    let command = '';
    socket.on('data', (data) => {
      command += data;
      if (command === 'stop ' + owner + '\n') {
        socket.end('stopping', shutdown);
      } else if (command === 'status ' + owner + '\n') {
        socket.end(stopping ? 'stopping' : ready ? 'ready' : 'starting');
      } else if (command.length > 48 || command.includes('\n')) {
        socket.destroy();
      }
    });
  });
  const bindControl = () => new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(endpoint(port), resolveListen);
  });
  // 重启同一端口前先独占控制端点；初次自动分配由应用直接绑定端口 0。
  if (port !== 0) await bindControl();
  const started = performance.now();
  const { listeningAddress } = await import('../../../game-server/src/main.ts');
  if (port === 0) {
    port = validatePort(Number(new URL(listeningAddress).port));
    await bindControl();
    const dataName = basename(process.env.DATA_DIR);
    writeFileSync(join(runRoot(), autoPortFile(port)), dataName, { flag: 'wx' });
  }
  ready = true;
  if (process.env.E2E_METRICS_FILE) {
    appendFileSync(process.env.E2E_METRICS_FILE, JSON.stringify({
      phase: 'server-startup', port, durationMs: Math.round(performance.now() - started),
    }) + '\n');
  }
  if (stopping) shutdown();
  else if (process.connected) process.send({ port });
}

// IPC carries readiness only for the owned child. Worker restarts use waitForHealth.
export function waitForServerPort(child) {
  return new Promise((resolvePort, reject) => {
    child.once('message', ({ port }) => resolvePort(validatePort(port)));
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error('E2E server exited before startup (' + (code ?? signal) + ')')));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--owned-process') {
    await launchOwnedProcess(Number(process.argv[3]));
  } else {
    process.env.E2E_RUN_ID ??= randomUUID();
    process.env.E2E_RUN_OWNER ??= randomUUID();
    const rawPort = process.argv[2] ?? process.env.E2E_PORT;
    const port = rawPort === undefined ? 0 : validatePort(Number(rawPort));
    const byPlaywright = process.env.E2E_BY_PLAYWRIGHT === '1';
    if (byPlaywright) requireTestQueue();
    claimRun(runIdentity());
    let started = false;
    let child;
    try {
      if (byPlaywright && !existsSync(join(defaultDist, 'index.html'))) {
        throw new Error('Build game-client/dist before running Playwright');
      }
      child = startServer(port, process.argv[3]);
      process.once('SIGINT', () => child.kill());
      process.once('SIGTERM', () => child.kill());
      const done = new Promise((resolveExit) => {
        child.once('error', () => resolveExit(1));
        child.once('exit', (code) => resolveExit(code ?? 0));
      });
      const actualPort = await waitForServerPort(child);
      started = true;
      console.log('E2E_SERVER_READY http://127.0.0.1:' + actualPort);
      process.exitCode = await done;
    } catch (error) {
      const target = port === 0 ? 'an automatic loopback port' : '127.0.0.1:' + port;
      console.error('E2E server failed to start on ' + target + ': ' + error.message);
      process.exitCode = 1;
    } finally {
      // 初次启动失败时 Playwright 尚未登记 globalTeardown。
      if (!byPlaywright || !started) {
        const report = await cleanupRun().catch((error) => ({ deferred: [{ path: '', code: 'ERROR', detail: error.message }] }));
        for (const item of report.deferred) console.error(formatDeferred(item));
      }
    }
  }
}
