/**
 * TestHub 本地常驻温 server 池（<config.dir>/testhub/svr1、svr2 ...）的纯执行管理器。
 *
 * 用户确认的池化契约：
 * 1. server 当池子复用：池内常驻 server 总数严格不超过 maxServers（默认 4，可在 agent.json warmServers.maxServers 配置；
 *    maxServers=0 表示完全禁用池、全部走本地起服兜底）。槽位固定命名 svr1..svr{maxServers}，不无限新建目录或进程。
 * 2. 池内专属复用：只有 activeRefs===0 且 sha/clock/TTL 匹配的健康 server 才被原子认领复用；绝不在同一 server 上
 *    并发跑两个用例单元，绝不强杀 activeRefs>0 的在跑 server 换库。同 SHA/时钟/TTL 且串行到达的单元零重启复用。
 * 3. 进程回收防膨胀：
 *    - 空闲超过 idleTtlMs（默认 10 分钟）或时钟超过 clockTtlMs（默认 40 分钟）的闲置 server 由周期回收器停掉并清理 data/meta；
 *    - TestAgent 重启/崩溃恢复时扫描 svr* 目录 meta.json，用持久化的 runId/runOwner 认证停止残留孤儿 server 并清理数据目录；
 *    - 构建锁目录记录 owner pid，pid 已死或超时的死锁自动破除；静态快照与构建标记按 keepSnapshots（默认 3）GC。
 * 4. 只有池子满（所有池槽都在忙或正在启动，无可复用/可重建空闲槽）或池被显式禁用（maxServers=0）时，才返回
 *    { fallback: true, reason }，由 TestAgent 走本地 Playwright 自起 server 兜底。
 * 5. 常驻 server 由 TestAgent 直接 spawn（--owned-process 显式非零端口），脱离单次 command.mjs/runManaged 的 Job Object，
 *    DATA_DIR/DB_FILE 在任何 Playwright runRoot 之外；不同 SHA 或时钟重建前先停旧服并重建全新 SQLite（绝不跨 SHA 共库）。
 */
import { spawn as defaultSpawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer as createNetServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as defaultSleep } from 'node:timers/promises';

const SLOT_NAME_RE = /^svr([1-9][0-9]*)$/;
const SHA_RE = /^[a-f0-9]{40}$/i;
const PIPE_RESPONSES = new Set(['ready', 'starting', 'stopping']);

export const DEFAULT_WARM_SERVER_CONFIG = Object.freeze({
  maxServers: 4,
  clockTtlMs: 40 * 60_000,
  idleTtlMs: 10 * 60_000,
  reapIntervalMs: 30_000,
  keepSnapshots: 3,
  staleLockMs: 15 * 60_000,
  gcMinAgeMs: 10 * 60_000,
});

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function normalizeWarmServerConfig(raw, env = process.env) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const envMax = env.XW_TESTHUB_WARM_MAX_SERVERS !== undefined && env.XW_TESTHUB_WARM_MAX_SERVERS !== ''
    ? Number(env.XW_TESTHUB_WARM_MAX_SERVERS) : undefined;
  return {
    maxServers: clampInt(envMax ?? r.maxServers, DEFAULT_WARM_SERVER_CONFIG.maxServers, 0, 32),
    clockTtlMs: clampInt(r.clockTtlMs ?? r.ttlMs, DEFAULT_WARM_SERVER_CONFIG.clockTtlMs, 10_000, 24 * 3600_000),
    idleTtlMs: clampInt(r.idleTtlMs, DEFAULT_WARM_SERVER_CONFIG.idleTtlMs, 10_000, 24 * 3600_000),
    reapIntervalMs: r.reapIntervalMs === 0 ? 0 : clampInt(r.reapIntervalMs, DEFAULT_WARM_SERVER_CONFIG.reapIntervalMs, 1000, 600_000),
    keepSnapshots: clampInt(r.keepSnapshots, DEFAULT_WARM_SERVER_CONFIG.keepSnapshots, 1, 50),
    staleLockMs: clampInt(r.staleLockMs, DEFAULT_WARM_SERVER_CONFIG.staleLockMs, 30_000, 2 * 3600_000),
    gcMinAgeMs: clampInt(r.gcMinAgeMs, DEFAULT_WARM_SERVER_CONFIG.gcMinAgeMs, 60_000, 24 * 3600_000),
  };
}

export function pipeEndpoint(port, runId, runOwner, platform = process.platform) {
  const key = createHash('sha256').update(runId + ':' + runOwner).digest('hex').slice(0, 16);
  const name = 'dt-e2e-' + key + '-' + Number(port);
  if (platform === 'win32') return '\\\\.\\pipe\\' + name;
  if (platform === 'linux') return '\0' + name;
  return join('/tmp', name);
}

/** 带 owner 认证的本地控制管道命令：返回 'ready'|'starting'|'stopping'，连接失败返回 null，owner 不符抛错。 */
export function controlCommand(port, runId, runOwner, command, { connectImpl = createConnection, timeoutMs = 4000, platform = process.platform } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let response = '';
    let settled = false;
    const socket = connectImpl(pipeEndpoint(port, runId, runOwner, platform));
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      if (err) rejectPromise(err); else resolvePromise(val);
    };
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => done(new Error('E2E server control timed out')));
    socket.once('connect', () => socket.write(command + ' ' + runOwner + '\n'));
    socket.on('data', (data) => { response += data; });
    socket.once('end', () => {
      if (!PIPE_RESPONSES.has(response)) {
        if (response === '' && command !== 'status') return done(null, null);
        return done(new Error('E2E server control response did not verify owner'));
      }
      done(null, response);
    });
    socket.once('error', (error) => {
      if (error?.code === 'ECONNREFUSED' || error?.code === 'ENOENT') return done(null, null);
      done(error);
    });
  });
}

function defaultKillTree(child) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch { /* ignore */ }
  try { child.kill?.('SIGKILL'); } catch { /* ignore */ }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/** 停止一台常驻 server：走认证控制管道优雅停服，确认管道消失；超时才强杀持有的 child（或其 pid）。 */
export async function stopOwnedServer({ port, runId, runOwner, child = null } = {}, deps = {}) {
  const control = deps.controlImpl ?? controlCommand;
  const sleep = deps.sleepImpl ?? defaultSleep;
  const killTree = deps.killTreeImpl ?? defaultKillTree;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  let response;
  try { response = await control(port, runId, runOwner, 'stop', deps); }
  catch { response = null; }
  if (response === null) {
    const httpUp = await httpHealthy(port, fetchImpl, 1500);
    if (!httpUp) return { stopped: true, alreadyGone: true };
  }
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await sleep(150);
    let st = null;
    try { st = await control(port, runId, runOwner, 'status', deps); } catch { st = null; }
    if (st === null && !(await httpHealthy(port, fetchImpl, 800))) return { stopped: true, alreadyGone: false };
  }
  killTree(child);
  await sleep(500);
  let stAfter = null;
  try { stAfter = await control(port, runId, runOwner, 'status', deps); } catch { stAfter = null; }
  if (stAfter !== null || await httpHealthy(port, fetchImpl, 1000)) {
    throw new Error(`Unable to stop resident E2E server on port ${port}`);
  }
  return { stopped: true, alreadyGone: false, forceKilled: true };
}

async function httpHealthy(port, fetchImpl, timeoutMs = 2000) {
  try {
    const r = await fetchImpl(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    return Boolean(r && r.ok);
  } catch { return false; }
}

function findFreePort(deps = {}) {
  if (deps.findPortImpl) return deps.findPortImpl();
  return new Promise((resolvePromise, rejectPromise) => {
    const srv = createNetServer();
    srv.once('error', rejectPromise);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (p > 0 ? resolvePromise(p) : rejectPromise(new Error('no free port'))));
    });
  });
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  renameSync(tmp, file);
}

/**
 * 递归做硬链接副本（同卷 NTFS/Linux 零额外磁盘占用，几千段语音也无需逐字节拷贝）：
 * vite 重建 dist 时会先 unlink 旧文件再写新文件，因此快照里的硬链接仍指向旧 inode 内容、不随后续构建改变。
 * 跨卷或不支持硬链接时回退 copyFileSync；绝不建指向 checkout 内部目录的 junction/symlink（防构建清空穿透与外部误改）。
 */
export function linkTreeSnapshot(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const from = join(srcDir, entry.name);
    const to = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      linkTreeSnapshot(from, to);
    } else if (entry.isFile()) {
      try { linkSync(from, to); } catch { copyFileSync(from, to); }
    } else if (entry.isSymbolicLink()) {
      try { symlinkSync(lstatSync(from).isDirectory() ? resolve(from) : readlinkTarget(from), to, process.platform === 'win32' ? 'junction' : 'file'); } catch { /* ignore broken link */ }
    }
  }
}

function readlinkTarget(p) {
  try { return readlinkSync(p); } catch { return p; }
}

/** 把 checkout 的 game-client/dist 与 dist-lab 做成按 SHA 冻结的硬链接快照（lab/ 为独立实体目录，不用指向 dist-lab 的 junction）。 */
export function buildStaticSnapshot({ checkoutDir, sha, baseDir }) {
  const snapRoot = join(baseDir, 'static-snapshots');
  const finalDir = join(snapRoot, sha.toLowerCase());
  if (existsSync(join(finalDir, '.complete')) && existsSync(join(finalDir, 'index.html'))) return finalDir;
  const distDir = join(checkoutDir, 'game-client', 'dist');
  if (!existsSync(join(distDir, 'index.html'))) throw new Error(`game-client/dist/index.html missing in ${checkoutDir}`);
  mkdirSync(snapRoot, { recursive: true });
  const stage = join(snapRoot, `.stage-${sha.slice(0, 12)}-${randomBytes(4).toString('hex')}`);
  try {
    linkTreeSnapshot(distDir, stage);
    const labSrc = join(checkoutDir, 'game-client', 'dist-lab');
    if (existsSync(join(labSrc, 'index.html'))) {
      linkTreeSnapshot(labSrc, join(stage, 'lab'));
    }
    writeFileSync(join(stage, '.complete'), JSON.stringify({ sha: sha.toLowerCase() }), 'utf8');
    try {
      renameSync(stage, finalDir);
    } catch (error) {
      if (existsSync(join(finalDir, '.complete'))) {
        rmSync(stage, { recursive: true, force: true });
      } else throw error;
    }
  } catch (error) {
    try { rmSync(stage, { recursive: true, force: true }); } catch { /* ignore */ }
    throw error;
  }
  return finalDir;
}

export function createWarmServerManager({ config, deps = {} } = {}) {
  const cfg = normalizeWarmServerConfig(config?.warmServers, deps.env ?? process.env);
  const baseDir = join(config.dir, 'testhub');
  const now = deps.nowImpl ?? (() => Date.now());
  const spawnImpl = deps.spawnImpl ?? defaultSpawn;
  const control = deps.controlImpl ?? controlCommand;
  const sleepImpl = deps.sleepImpl ?? defaultSleep;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const log = deps.log ?? (() => {});
  const slots = new Map(); // slotName -> runtime record
  const buildInflight = new Map(); // checkout key -> Promise
  const lastOrphanMetaCheck = new Map();
  let closed = false;
  let reaping = false;
  let timer = null;

  mkdirSync(baseDir, { recursive: true });

  function metaPath(slotDir) { return join(slotDir, 'meta.json'); }

  function readMeta(slotDir) {
    try {
      const m = JSON.parse(readFileSync(metaPath(slotDir), 'utf8'));
      if (Number.isInteger(m?.port) && m.port > 0 && typeof m.runId === 'string' && typeof m.runOwner === 'string') return m;
    } catch { /* missing or invalid */ }
    return null;
  }

  function removeSlotDiskData(slotDir) {
    try { rmSync(join(slotDir, 'data'), { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
    try { rmSync(metaPath(slotDir), { force: true }); } catch { /* ignore */ }
  }

  function makeRelease(slot) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      slot.activeRefs = Math.max(0, slot.activeRefs - 1);
      slot.lastUsedAtMs = now();
    };
  }

  function makeHandle(slot, reused) {
    return {
      fallback: false,
      baseURL: `http://127.0.0.1:${slot.port}`,
      slotName: slot.name,
      port: slot.port,
      reused,
      release: makeRelease(slot),
    };
  }

  function markerPath(sha) {
    return join(baseDir, 'build-markers', sha.toLowerCase() + '.json');
  }

  function checkoutBuiltMarkerOk(checkoutDir, sha) {
    try {
      const head = readFileSync(join(checkoutDir, '.git', 'HEAD'), 'utf8').trim();
      if (head.toLowerCase() !== sha.toLowerCase()) return false;
    } catch { return false; }
    if (!existsSync(join(checkoutDir, 'game-client', 'dist', 'index.html'))) return false;
    if (!existsSync(join(checkoutDir, 'game-client', 'dist-lab', 'index.html'))) return false;
    const markerFile = markerPath(sha);
    try {
      const m = JSON.parse(readFileSync(markerFile, 'utf8'));
      if (m?.sha !== sha.toLowerCase()) return false;
      const lockFile = join(checkoutDir, 'package-lock.json');
      if (existsSync(lockFile) && m.lockHash !== sha256File(lockFile)) return false;
      return true;
    } catch { return false; }
  }

  async function runBuildOnce(checkoutDir, sha, { signal = null, leaseEnv = {} } = {}) {
    const entry = join(checkoutDir, 'tools', 'testing', 'command.mjs');
    const child = spawnImpl(process.execPath, [entry, 'game-build'], {
      cwd: checkoutDir,
      env: { ...process.env, ...leaseEnv, XW_CI_SHARED_AUDIO: '1' },
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let tail = '';
    const append = (chunk) => { tail = (tail + String(chunk)).slice(-6000); };
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on?.('data', append);
    child.stderr?.on?.('data', append);
    const onAbort = () => { try { (deps.killTreeImpl ?? defaultKillTree)(child); } catch { /* ignore */ } };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      const code = await new Promise((resolveExit, rejectExit) => {
        child.once('error', rejectExit);
        child.once('close', (c) => resolveExit(c ?? 1));
      });
      if (signal?.aborted) throw new Error('warm build aborted');
      if (code !== 0) throw new Error(`warm game-build failed (exit ${code}): ${tail.split(config.token ?? ' ').join('[redacted]').slice(-1200)}`);
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  function clearStaleBuildLock(lockDir) {
    try {
      const st = statSync(lockDir);
      const age = now() - st.mtimeMs;
      let ownerPid = null;
      try { ownerPid = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8'))?.pid; } catch { /* legacy lock */ }
      if ((ownerPid !== null && !pidAlive(Number(ownerPid))) || age > cfg.staleLockMs * 2) {
        rmSync(lockDir, { recursive: true, force: true });
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  async function ensureBuilt({ checkoutDir, sha, signal = null, leaseEnv = {} }) {
    if (checkoutBuiltMarkerOk(checkoutDir, sha)) return { built: false, ready: true };
    const key = process.platform === 'win32' ? resolve(checkoutDir).toLowerCase() : resolve(checkoutDir);
    if (buildInflight.has(key)) return buildInflight.get(key);
    const task = (async () => {
      const lockDir = join(baseDir, 'build-markers', sha.toLowerCase() + '.lockdir');
      mkdirSync(dirname(lockDir), { recursive: true });
      const lockDeadline = Date.now() + 10 * 60_000;
      let held = false;
      while (Date.now() < lockDeadline) {
        if (signal?.aborted) throw new Error('warm build wait aborted');
        if (checkoutBuiltMarkerOk(checkoutDir, sha)) return { built: false, ready: true };
        try {
          mkdirSync(lockDir);
          try { writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, at: now() }), 'utf8'); } catch { /* ignore */ }
          held = true;
          break;
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error;
          clearStaleBuildLock(lockDir);
          await sleepImpl(800);
        }
      }
      if (!held) throw new Error(`Timed out waiting for warm build lock for ${sha}`);
      try {
        if (checkoutBuiltMarkerOk(checkoutDir, sha)) return { built: false, ready: true };
        await runBuildOnce(checkoutDir, sha, { signal, leaseEnv });
        if (!existsSync(join(checkoutDir, 'game-client', 'dist', 'index.html')) || !existsSync(join(checkoutDir, 'game-client', 'dist-lab', 'index.html'))) {
          throw new Error(`warm game-build finished without expected dist/dist-lab outputs`);
        }
        const lockFile = join(checkoutDir, 'package-lock.json');
        writeJsonAtomic(markerPath(sha), { sha: sha.toLowerCase(), builtAt: now(), lockHash: existsSync(lockFile) ? sha256File(lockFile) : null });
        return { built: true, ready: true };
      } finally {
        try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    })();
    buildInflight.set(key, task);
    try { return await task; } finally { buildInflight.delete(key); }
  }

  async function startServerForSlot(slot, { checkoutDir, staticDir, clock, sha }) {
    const svrDir = join(checkoutDir, 'game-client', 'tests', 'e2e', 'start-server.mjs');
    const dataDir = join(slot.dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const env = {
      ...process.env,
      E2E_RUN_ID: slot.runId,
      E2E_RUN_OWNER: slot.runOwner,
      E2E_CLOCK: clock,
      E2E_PORT: String(slot.port),
      PORT: String(slot.port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      DB_FILE: join(dataDir, 'dreamtown.sqlite'),
      STATIC_DIR: staticDir,
      BASE_PATH: '/xiaowang',
      WEATHER_UPSTREAM: 'off',
      REGISTER_PER_HOUR: '10000',
      LOGIN_PER_QUARTER_HOUR: '10000',
      LOGIN_FAILURES_PER_QUARTER_HOUR: '10000',
      TAKEOVER_PER_QUARTER_HOUR: '10000',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      LOG_LEVEL: 'warn',
      SESSION_TTL_HOURS: '720',
      GM_VIEWER_IDS: '',
      GM_OPERATOR_IDS: '',
      GM_ADMIN_IDS: '',
      E2E_SCRATCH_ROOT: join(baseDir, 'scratch'),
      E2E_BY_PLAYWRIGHT: '',
    };
    delete env.XIAOWANG_HEAVY_LEASE;
    delete env.E2E_EXTERNAL_BASE_URL;
    delete env.XW_PREWARM_ACCOUNTS_JSON;
    const child = spawnImpl(process.execPath, [svrDir, '--owned-process', String(slot.port)], {
      cwd: join(checkoutDir, 'game-server'),
      env,
      shell: false,
      windowsHide: true,
      detached: false,
      stdio: 'ignore',
    });
    slot.child = child;
    let exited = false;
    child.once?.('exit', () => { exited = true; slot.running = false; });
    child.once?.('error', () => { exited = true; slot.running = false; });
    const deadline = Date.now() + 90_000;
    try {
      while (Date.now() < deadline) {
        if (exited || child.exitCode !== null) throw new Error(`resident E2E server on port ${slot.port} exited before becoming healthy`);
        let st = null;
        try { st = await control(slot.port, slot.runId, slot.runOwner, 'status', deps); } catch { st = null; }
        if (st === 'ready' && await httpHealthy(slot.port, fetchImpl, 2500)) {
          slot.sha = sha;
          slot.clock = clock;
          slot.staticDir = staticDir;
          slot.checkoutDir = checkoutDir;
          slot.startedAtMs = now();
          slot.lastUsedAtMs = slot.startedAtMs;
          slot.running = true;
          writeJsonAtomic(metaPath(slot.dir), {
            port: slot.port, pid: child.pid ?? null, runId: slot.runId, runOwner: slot.runOwner,
            sha, clock, staticDir, startedAtMs: slot.startedAtMs,
          });
          return;
        }
        await sleepImpl(300);
      }
      throw new Error(`resident E2E server on port ${slot.port} did not become ready within 90s`);
    } catch (error) {
      (deps.killTreeImpl ?? defaultKillTree)(child);
      slot.running = false;
      slot.child = null;
      removeSlotDiskData(slot.dir);
      throw error;
    }
  }

  function getOrInitSlot(slotName) {
    const m = SLOT_NAME_RE.exec(slotName);
    if (!m) throw new Error('invalid warm slot name');
    let slot = slots.get(slotName);
    if (slot) return slot;
    const dir = join(baseDir, slotName); // 即 <config.dir>/testhub/svr1、svr2 ...
    mkdirSync(dir, { recursive: true });
    slot = {
      name: slotName,
      index: Number(m[1]),
      dir,
      port: null,
      runId: `svr-${slotName}-${randomBytes(4).toString('hex')}`.slice(0, 63),
      runOwner: randomUUID(),
      sha: null,
      clock: null,
      staticDir: null,
      checkoutDir: null,
      startedAtMs: 0,
      lastUsedAtMs: 0,
      running: false,
      activeRefs: 0,
      starting: false,
      child: null,
    };
    slots.set(slotName, slot);
    return slot;
  }

  async function isSlotServing(slot) {
    if (!slot.port || !slot.runId || !slot.runOwner) return false;
    let st = null;
    try { st = await control(slot.port, slot.runId, slot.runOwner, 'status', deps); } catch { st = null; }
    if (st !== 'ready') return false;
    return httpHealthy(slot.port, fetchImpl, 2500);
  }

  function orderedPoolNames(preferredSlots) {
    const pool = [];
    for (let i = 1; i <= cfg.maxServers; i += 1) pool.push(`svr${i}`);
    const out = [];
    for (const n of Array.isArray(preferredSlots) ? preferredSlots : []) {
      if (pool.includes(n) && !out.includes(n)) out.push(n);
    }
    for (const n of pool) if (!out.includes(n)) out.push(n);
    return out;
  }

  /** 停止并回收一个槽位上的 server（调用方须已确保 activeRefs===0 或在 closeAll 中）。 */
  async function recycleSlot(slot, { dropRecord = false } = {}) {
    const prevStarting = slot.starting;
    slot.starting = true;
    try {
      if (slot.port && (slot.running || await isSlotServing(slot))) {
        await stopOwnedServer({ port: slot.port, runId: slot.runId, runOwner: slot.runOwner, child: slot.child }, deps).catch(() => {});
      } else if (slot.child && slot.child.exitCode === null && slot.child.signalCode === null) {
        (deps.killTreeImpl ?? defaultKillTree)(slot.child);
      }
      slot.running = false;
      slot.child = null;
      slot.sha = null;
      slot.clock = null;
      slot.staticDir = null;
      slot.startedAtMs = 0;
      removeSlotDiskData(slot.dir);
      if (dropRecord) {
        try { rmSync(slot.dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
        slots.delete(slot.name);
      }
    } finally {
      slot.starting = prevStarting;
    }
  }

  /** 清理上一轮 TestAgent 崩溃/重启遗留的孤儿 server（只处理当前不在本进程活动管理中的槽目录）。 */
  async function sweepOrphans() {
    let entries = [];
    try { entries = readdirSync(baseDir, { withFileTypes: true }); } catch { return; }
    const nowMs = now();
    for (const e of entries) {
      if (!e.isDirectory() || !SLOT_NAME_RE.test(e.name)) continue;
      const slotDir = join(baseDir, e.name);
      const tracked = slots.get(e.name);
      if (tracked && (tracked.activeRefs > 0 || tracked.starting || tracked.running)) continue;
      const lastCheck = lastOrphanMetaCheck.get(e.name) ?? 0;
      if (tracked && !tracked.running && nowMs - lastCheck < 120_000) continue;
      lastOrphanMetaCheck.set(e.name, nowMs);
      const meta = readMeta(slotDir);
      if (!meta) continue;
      let alive = false;
      try { alive = (await control(meta.port, meta.runId, meta.runOwner, 'status', deps)) !== null; } catch { alive = false; }
      if (alive) {
        log(`reaping orphan warm server ${e.name} on port ${meta.port} from previous run`);
        await stopOwnedServer({ port: meta.port, runId: meta.runId, runOwner: meta.runOwner, child: meta.pid ? { pid: meta.pid } : null }, deps).catch((err) => {
          log(`orphan warm server ${e.name} stop warning: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      if (!tracked || (!tracked.running && tracked.activeRefs === 0)) {
        removeSlotDiskData(slotDir);
        const num = Number(SLOT_NAME_RE.exec(e.name)[1]);
        if (num > cfg.maxServers) {
          try { rmSync(slotDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
          if (tracked) slots.delete(e.name);
        }
      }
    }
  }

  /** 快照与构建标记 GC：保留最新 keepSnapshots 个且未被任何在跑槽引用的 SHA。 */
  function gcSnapshotsAndMarkers() {
    try {
      const inUse = new Set([...slots.values()].filter((s) => s.running && s.staticDir).map((s) => resolve(s.staticDir)));
      const snapRoot = join(baseDir, 'static-snapshots');
      const markerDir = join(baseDir, 'build-markers');
      const items = [];
      if (existsSync(snapRoot)) {
        for (const e of readdirSync(snapRoot, { withFileTypes: true })) {
          const full = join(snapRoot, e.name);
          let mtime = 0;
          try { mtime = statSync(full).mtimeMs; } catch { continue; }
          if (e.name.startsWith('.stage-')) {
            if (now() - mtime > cfg.staleLockMs * 2) { try { rmSync(full, { recursive: true, force: true }); } catch { /* ignore */ } }
            continue;
          }
          if (!/^[a-f0-9]{40}$/i.test(e.name)) continue;
          items.push({ sha: e.name, full, mtime });
        }
      }
      items.sort((a, b) => b.mtime - a.mtime);
      const toRemove = items.filter((it, idx) => idx >= cfg.keepSnapshots && !inUse.has(resolve(it.full)) && now() - it.mtime > cfg.gcMinAgeMs);
      for (const it of toRemove) {
        try { rmSync(it.full, { recursive: true, force: true, maxRetries: 2 }); } catch { /* ignore */ }
        try { rmSync(markerPath(it.sha), { force: true }); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  async function reapNow() {
    if (closed || reaping) return;
    reaping = true;
    try {
      await sweepOrphans();
      const nowMs = now();
      for (const s of [...slots.values()]) {
        if (s.activeRefs > 0 || s.starting || !s.running) continue;
        const idleExpired = nowMs - s.lastUsedAtMs >= cfg.idleTtlMs;
        const clockExpired = nowMs - s.startedAtMs >= cfg.clockTtlMs;
        const beyondCap = s.index > cfg.maxServers;
        if (idleExpired || clockExpired || beyondCap) {
          await recycleSlot(s, { dropRecord: beyondCap });
          log(`reclaimed warm server ${s.name} (idleExpired=${idleExpired}, clockExpired=${clockExpired}, beyondCap=${beyondCap})`);
        }
      }
      gcSnapshotsAndMarkers();
    } finally {
      reaping = false;
    }
  }

  /**
   * 从池里申请一台 server。
   * 返回：
   *   { fallback: false, baseURL, slotName, port, reused, release }
   *   { fallback: true, reason: 'pool-disabled'|'pool-full', activeServers, maxServers }
   */
  async function ensure({ checkoutDir, sha, clock = '10:30', ttlMs = null, preferredSlots = null, signal = null, leaseEnv = {} } = {}) {
    if (typeof checkoutDir !== 'string' || !checkoutDir || !SHA_RE.test(String(sha ?? ''))) {
      throw new Error('warm server ensure requires checkoutDir and 40-hex sha');
    }
    if (closed) throw new Error('warm server manager is closed');
    if (cfg.maxServers <= 0) return { fallback: true, reason: 'pool-disabled', activeServers: 0, maxServers: 0 };
    await reapNow();
    if (signal?.aborted) throw new Error('warm server ensure aborted');
    const normalizedSha = sha.toLowerCase();
    await ensureBuilt({ checkoutDir, sha: normalizedSha, signal, leaseEnv });
    const staticDir = buildStaticSnapshot({ checkoutDir, sha: normalizedSha, baseDir });
    if (signal?.aborted) throw new Error('warm server ensure aborted');
    const effectiveClockTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : cfg.clockTtlMs;
    const names = orderedPoolNames(preferredSlots);
    const candidates = names.map((n) => getOrInitSlot(n));

    // 1. 复用已健康在跑、参数一致且未过 TTL 的空闲槽（先原子加 activeRefs 再 await 健康检查，杜绝回收器竞态停服）
    for (const s of candidates) {
      if (s.activeRefs > 0 || s.starting || !s.running) continue;
      if (s.sha !== normalizedSha || s.clock !== clock || (now() - s.startedAtMs) >= effectiveClockTtl) continue;
      s.activeRefs += 1;
      s.lastUsedAtMs = now();
      if (await isSlotServing(s)) {
        return makeHandle(s, true);
      }
      s.activeRefs = Math.max(0, s.activeRefs - 1);
      await recycleSlot(s).catch(() => {});
    }

    // 2. 选承载槽：优先池内未在跑的槽；若池槽都有进程在跑但有空闲（activeRefs===0）的非匹配槽，则干净换库重起；
    //    若所有池槽都在忙（activeRefs>0 或 starting）→ 达到池阈值，返回 fallback 让 TestAgent 本地起服兜底。
    let chosen = candidates.find((s) => s.activeRefs === 0 && !s.starting && !s.running) ?? null;
    if (!chosen) chosen = candidates.find((s) => s.activeRefs === 0 && !s.starting) ?? null;
    if (!chosen) {
      const activeServers = candidates.filter((s) => s.running || s.starting).length;
      return { fallback: true, reason: 'pool-full', activeServers: Math.max(activeServers, candidates.length), maxServers: cfg.maxServers };
    }

    chosen.starting = true;
    try {
      await recycleSlot(chosen);
      chosen.starting = true; // recycleSlot 恢复 prevStarting，保持占用直到起服完成
      chosen.runId = `svr-${chosen.name}-${randomBytes(4).toString('hex')}`.slice(0, 63);
      chosen.runOwner = randomUUID();
      chosen.port = await findFreePort(deps);
      if (!chosen.port || chosen.port < 1024 || chosen.port > 65535) throw new Error('invalid port allocated for warm server');
      await startServerForSlot(chosen, { checkoutDir, staticDir, clock, sha: normalizedSha });
      chosen.activeRefs = 1;
      chosen.lastUsedAtMs = now();
      log(`warm server ${chosen.name} started for sha=${normalizedSha.slice(0, 12)} clock=${clock} port=${chosen.port}`);
      return makeHandle(chosen, false);
    } finally {
      chosen.starting = false;
    }
  }

  async function closeAll() {
    closed = true;
    if (timer) { clearInterval(timer); timer = null; }
    const all = [...slots.values()];
    await Promise.allSettled(all.map(async (s) => {
      s.starting = true;
      await recycleSlot(s).catch(() => {});
      s.starting = false;
    }));
    slots.clear();
  }

  if (cfg.reapIntervalMs > 0) {
    timer = setInterval(() => { reapNow().catch(() => {}); }, cfg.reapIntervalMs);
    timer.unref?.();
    const bootTimer = setTimeout(() => { reapNow().catch(() => {}); }, 1000);
    bootTimer.unref?.();
  }

  return {
    ensure,
    ensureBuilt,
    reapNow,
    closeAll,
    baseDir,
    config: cfg,
    buildStaticSnapshot: (checkoutDir, sha) => buildStaticSnapshot({ checkoutDir, sha, baseDir }),
    /** 数据清理保护名单：在跑/启动中热备槽位的运行目录、静态快照目录与检出目录（含 server 进程 cwd 所在检出） */
    protectedPaths() {
      const out = [];
      for (const s of slots.values()) {
        if (!s.running && !s.starting) continue;
        for (const p of [s.dir, s.staticDir, s.checkoutDir]) if (typeof p === 'string' && p) out.push(p);
      }
      return out;
    },
    _slots: slots,
  };
}
