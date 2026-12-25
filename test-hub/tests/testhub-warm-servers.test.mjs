import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStaticSnapshot, createWarmServerManager, normalizeWarmServerConfig, pipeEndpoint } from '../testagent/warm-servers.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

function makeFixture(t, warmServers = {}) {
  const baseDir = mkdtempSync(join(tmpdir(), 'warm-svr-'));
  t.after(() => rmSync(baseDir, { recursive: true, force: true, maxRetries: 3 }));

  const world = new Map(); // port -> { runId, runOwner, state, pid }
  let portSeq = 24100;
  const spawns = [];
  const stops = [];
  const kills = [];

  const fakeControl = async (port, runId, runOwner, command) => {
    const s = world.get(port);
    if (!s || s.runId !== runId || s.runOwner !== runOwner) return null;
    if (command === 'status') return s.state;
    if (command === 'stop') {
      s.state = 'stopping';
      stops.push(port);
      queueMicrotask(() => { world.delete(port); });
      return 'stopping';
    }
    return null;
  };
  const fakeFetch = async (url) => {
    const port = Number(new URL(url).port);
    return { ok: world.has(port) && world.get(port).state === 'ready' };
  };
  const fakeSpawn = (exe, args, opts) => {
    const child = new EventEmitter();
    child.pid = 30000 + spawns.length;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.exitCode = 0; };
    if (args.includes('--owned-process')) {
      const port = Number(opts.env.PORT);
      world.set(port, { runId: opts.env.E2E_RUN_ID, runOwner: opts.env.E2E_RUN_OWNER, state: 'ready', pid: child.pid });
      spawns.push({ kind: 'server', port, pid: child.pid, env: opts.env, cwd: opts.cwd });
    } else {
      spawns.push({ kind: 'build', args, cwd: opts.cwd, env: opts.env });
      queueMicrotask(() => {
        mkdirSync(join(opts.cwd, 'game-client', 'dist'), { recursive: true });
        mkdirSync(join(opts.cwd, 'game-client', 'dist-lab'), { recursive: true });
        writeFileSync(join(opts.cwd, 'game-client', 'dist', 'index.html'), '<html>dist</html>');
        writeFileSync(join(opts.cwd, 'game-client', 'dist-lab', 'index.html'), '<html>lab</html>');
        child.exitCode = 0;
        child.emit('close', 0);
      });
    }
    return child;
  };

  let worldNow = 1_000_000;
  const deps = {
    spawnImpl: fakeSpawn,
    controlImpl: fakeControl,
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
    nowImpl: () => worldNow,
    findPortImpl: () => ++portSeq,
    killTreeImpl: (child) => { kills.push(child?.pid); if (child) child.exitCode = -9; },
  };

  function makeCheckout(sha) {
    const dir = join(baseDir, 'checkouts', sha);
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), sha);
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, sha }));
    mkdirSync(join(dir, 'game-server'), { recursive: true });
    return dir;
  }

  const mkMgr = (extraWarm = {}) => createWarmServerManager({
    config: { dir: baseDir, token: 'secret-token', warmServers: { reapIntervalMs: 0, ...warmServers, ...extraWarm } },
    deps,
  });
  return { baseDir, mgr: mkMgr(), mkMgr, world, spawns, stops, kills, makeCheckout, deps, advance: (d) => { worldNow += d; } };
}

test('pipeEndpoint and warm config defaults / clamps', () => {
  const p = pipeEndpoint(12345, 'svr-1', '11111111-1111-1111-1111-111111111111', 'win32');
  assert.match(p, /^\\\\\.\\pipe\\dt-e2e-[0-9a-f]{16}-12345$/);
  const d = normalizeWarmServerConfig(undefined, {});
  assert.equal(d.maxServers, 4);
  assert.equal(d.idleTtlMs, 10 * 60_000);
  assert.equal(d.clockTtlMs, 40 * 60_000);
  assert.equal(normalizeWarmServerConfig({ maxServers: 99 }, {}).maxServers, 32);
  assert.equal(normalizeWarmServerConfig({}, { XW_TESTHUB_WARM_MAX_SERVERS: '6' }).maxServers, 6);
  assert.equal(normalizeWarmServerConfig({ maxServers: 0 }, {}).maxServers, 0);
});

test('buildStaticSnapshot produces real files with lab/ directory and survives source overwrite', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'snap-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const checkout = join(dir, 'checkout');
  mkdirSync(join(checkout, 'game-client', 'dist', 'assets'), { recursive: true });
  mkdirSync(join(checkout, 'game-client', 'dist-lab'), { recursive: true });
  writeFileSync(join(checkout, 'game-client', 'dist', 'index.html'), 'idx');
  writeFileSync(join(checkout, 'game-client', 'dist', 'assets', 'a.js'), 'v1');
  writeFileSync(join(checkout, 'game-client', 'dist-lab', 'index.html'), 'lab-idx');
  const snap = buildStaticSnapshot({ checkoutDir: checkout, sha: SHA_A, baseDir: dir });
  assert.ok(existsSync(join(snap, 'index.html')));
  assert.ok(existsSync(join(snap, 'lab', 'index.html')));
  assert.ok(!lstatSync(join(snap, 'lab')).isSymbolicLink(), 'lab must be a real directory, not a junction');
  rmSync(join(checkout, 'game-client', 'dist', 'assets', 'a.js'));
  writeFileSync(join(checkout, 'game-client', 'dist', 'assets', 'a.js'), 'v2');
  assert.equal(readFileSync(join(snap, 'assets', 'a.js'), 'utf8'), 'v1');
});

test('pool reuses idle matching server serially, isolates concurrent units, and only falls back when maxServers are all busy', async (t) => {
  const { mgr: m, world, spawns, makeCheckout } = makeFixture(t, { maxServers: 2 });
  const checkoutA = makeCheckout(SHA_A);
  await m.ensureBuilt({ checkoutDir: checkoutA, sha: SHA_A });

  const r1 = await m.ensure({ checkoutDir: checkoutA, sha: SHA_A });
  assert.equal(r1.fallback, false);
  assert.equal(r1.slotName, 'svr1');
  assert.equal(r1.reused, false);
  assert.ok(existsSync(join(m.baseDir, 'svr1', 'meta.json')));
  assert.ok(world.get(r1.port));
  r1.release();

  const r2 = await m.ensure({ checkoutDir: checkoutA, sha: SHA_A });
  assert.equal(r2.reused, true);
  assert.equal(r2.baseURL, r1.baseURL);
  assert.equal(spawns.filter((s) => s.kind === 'server').length, 1, 'serial same-sha reuse spawns no new server');

  const r3 = await m.ensure({ checkoutDir: checkoutA, sha: SHA_A });
  assert.equal(r3.fallback, false);
  assert.equal(r3.slotName, 'svr2');
  assert.notEqual(r3.baseURL, r2.baseURL, 'two concurrent units never share one warm server');
  assert.equal(world.size, 2);

  const r4 = await m.ensure({ checkoutDir: checkoutA, sha: SHA_A });
  assert.deepEqual({ fallback: r4.fallback, reason: r4.reason, maxServers: r4.maxServers }, { fallback: true, reason: 'pool-full', maxServers: 2 });
  assert.equal(spawns.filter((s) => s.kind === 'server').length, 2, 'never exceeds maxServers pool processes');
  assert.ok(!existsSync(join(m.baseDir, 'svr3')), 'no svr3 directory ever created');

  r2.release();
  r3.release();
  assert.equal(world.size, 2, 'released idle servers stay warm in pool until reaper TTL');
  await m.closeAll();
  assert.equal(world.size, 0, 'closeAll stops all pool processes');
});

test('pool rebinds an idle non-matching slot cleanly for a different SHA instead of touching local server or active slot', async (t) => {
  const { mgr: m, world, stops, makeCheckout } = makeFixture(t, { maxServers: 1 });
  const checkoutA = makeCheckout(SHA_A);
  const checkoutB = makeCheckout(SHA_B);
  const a = await m.ensure({ checkoutDir: checkoutA, sha: SHA_A });
  const whileBusy = await m.ensure({ checkoutDir: checkoutB, sha: SHA_B });
  assert.equal(whileBusy.fallback, true);
  assert.equal(stops.length, 0, 'never stopped active server to rebind');
  a.release();

  const b = await m.ensure({ checkoutDir: checkoutB, sha: SHA_B });
  assert.equal(b.fallback, false);
  assert.equal(b.reused, false);
  assert.equal(b.slotName, 'svr1');
  assert.equal(m._slots.get('svr1').sha, SHA_B);
  assert.equal(world.size, 1);
  assert.ok(stops.includes(a.port), 'old idle server stopped cleanly before rebinding');
  b.release();
  await m.closeAll();
});

test('pool-disabled (maxServers=0) always falls back and spawns zero pool servers', async (t) => {
  const { mgr: m, spawns, makeCheckout } = makeFixture(t, { maxServers: 0 });
  const checkoutA = makeCheckout(SHA_A);
  const r = await m.ensure({ checkoutDir: checkoutA, sha: SHA_A });
  assert.deepEqual(r, { fallback: true, reason: 'pool-disabled', activeServers: 0, maxServers: 0 });
  assert.equal(spawns.length, 0, 'disabled pool does not even build or spawn');
  await m.closeAll();
});

test('reaper recycles idle and clock-expired servers but never touches active ones, and cleans slot data/meta', async (t) => {
  const { mgr: m, world, advance, makeCheckout } = makeFixture(t, { maxServers: 2, idleTtlMs: 50_000, clockTtlMs: 300_000 });
  const checkoutA = makeCheckout(SHA_A);
  const first = await m.ensure({ checkoutDir: checkoutA, sha: SHA_A }); // 先占 svr1 再释放
  first.release();
  const held = await m.ensure({ checkoutDir: checkoutA, sha: SHA_A }); // 复用 svr1 并保持 activeRefs=1
  const idle = await m.ensure({ checkoutDir: checkoutA, sha: SHA_A }); // 进 svr2
  idle.release(); // svr2 空闲，svr1 仍被 held 占用

  advance(60_000);
  await m.reapNow();
  assert.equal(world.size, 1, 'idle svr2 reaped after idleTtlMs while active svr1 survives');
  assert.ok(!existsSync(join(m.baseDir, 'svr2', 'meta.json')));
  assert.ok(!existsSync(join(m.baseDir, 'svr2', 'data')));

  advance(400_000);
  await m.reapNow();
  assert.equal(world.size, 1, 'active server never reaped even past clockTtlMs');
  held.release();
  await m.reapNow();
  assert.equal(world.size, 0, 'after release, clock-expired idle server reaped');
  assert.ok(!existsSync(join(m.baseDir, 'svr1', 'meta.json')));
  await m.closeAll();
});

test('startup orphan sweep stops previous-process servers by persisted meta and removes dead build locks', async (t) => {
  const f = makeFixture(t, { maxServers: 2 });
  const { mgr: m1, baseDir, world, spawns, makeCheckout } = f;
  const checkoutA = makeCheckout(SHA_A);
  const first = await m1.ensure({ checkoutDir: checkoutA, sha: SHA_A });
  first.release(); // 进程仍活着、meta.json 在磁盘（模拟 TestAgent 异常退出遗留孤儿）

  const lockDir = join(baseDir, 'testhub', 'build-markers', SHA_C + '.lockdir');
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: 99999999, at: 1 }), 'utf8');
  const checkoutC = makeCheckout(SHA_C);

  const m2 = f.mkMgr();
  assert.equal(world.size, 1, 'orphan still alive before new manager sweep');
  await m2.reapNow();
  assert.equal(world.size, 0, 'orphan warm server from previous agent run reaped on startup');
  assert.ok(!existsSync(join(baseDir, 'testhub', 'svr1', 'meta.json')));

  const built = await m2.ensureBuilt({ checkoutDir: checkoutC, sha: SHA_C });
  assert.equal(built.built, true);
  assert.ok(spawns.some((s) => s.kind === 'build'));
  await m1.closeAll();
  await m2.closeAll();
  assert.equal(world.size, 0);
});
