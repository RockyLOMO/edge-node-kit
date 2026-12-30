// TestHub 专用种子自动刷新功能测试（纯 node:test + 真实临时 git 仓/bundle + Hub HTTP/Socket.IO 集成）：
// - 共享纯函数：lockfile CRLF/LF 归一哈希一致、指令与上报白名单校验；
// - 安全红线：非分离 HEAD（活主检出分支）与已跟踪本地修改一律拒绝且原样不动；空闲二次检查；绝不触碰你主检出；
// - 真实 git bundle 拉取与 detached checkout、按 lockfile 变化子集跑 npm ci（含真实 npm ci 空依赖离线验证）；
// - Hub 控制器：指令去重/认领、bundle 授权 (machineId, repo, sha) 精确粒度与 TTL、autoExcluded 持久化与 autoTick 空闲过滤；
// - Hub HTTP/Socket.IO：/v1/seeds 鉴权与校验、POST /v1/seeds/refresh 经心跳下发指令、授权 bundle 可下载而未授权 SHA/他机仍 403；
// - CLI buildRequest 新命令参数构造。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { start } from '../server.mjs';
import { createSocket } from '../socket.mjs';
import {
  lockHashesOfDir,
  sha256LockContent,
  preflightSeedSafety,
  validateSeedSyncDirective,
  sanitizeSeedState,
  sanitizeSeedSyncResult,
  summarizeLocalSeed,
  executeSeedRefresh,
  defaultRunNpmCi,
  isValidSeedBranch,
} from '../seed-sync.mjs';
import { createSeedSyncController } from '../seed-sync-hub.mjs';
import { buildRequest } from '../cli.mjs';

const C1 = 'a'.repeat(40);
const C2 = 'b'.repeat(40);

function makeScope(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).trim();
}

function gitHead(cwd) {
  return git(cwd, ['rev-parse', 'HEAD']);
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function minimalLock(name, version = '1.0.0') {
  return { name, version, lockfileVersion: 3, requires: true, packages: { '': { name, version } } };
}

function writeProjectFiles(root, { lockVersion = '1.0.0', marker = 'one' } = {}) {
  writeJson(join(root, 'package.json'), { name: 'seed-root', version: '1.0.0', private: true });
  writeJson(join(root, 'package-lock.json'), minimalLock('seed-root'));
  writeJson(join(root, 'game-client/package.json'), { name: 'seed-client', version: '1.0.0', private: true });
  writeJson(join(root, 'game-client/package-lock.json'), minimalLock('seed-client', lockVersion));
  writeFileSync(join(root, 'game-client', 'marker.txt'), marker + '\n', 'utf8');
}

function commitAll(root, message) {
  git(root, ['add', '.']);
  git(root, ['commit', '--quiet', '-m', message]);
  return gitHead(root);
}

function initRepo(root) {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.name', 'Seed Sync Test']);
  git(root, ['config', 'user.email', 'seed-sync@example.invalid']);
  git(root, ['config', 'commit.gpgsign', 'false']);
}

test('pure helpers: lock CRLF/LF hash equivalence, directive validation, state/result sanitizers', (t) => {
  const dirA = mkdtempSync(join(tmpdir(), 'seed-lf-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'seed-crlf-b-'));
  try {
    writeFileSync(join(dirA, 'package-lock.json'), '{"name":"a","version":"1"}\n', 'utf8');
    writeFileSync(join(dirB, 'package-lock.json'), '{"name":"a","version":"1"}\r\n', 'utf8');
    assert.deepEqual(Object.keys(lockHashesOfDir(dirA)), ['root'], 'lockHashesOfDir computes root hash under non-empty key root');
    assert.deepEqual(lockHashesOfDir(dirA), lockHashesOfDir(dirB), 'CRLF and LF lockfiles hash identically');
    assert.notEqual(sha256LockContent('{"a":1}'), sha256LockContent('{"a":2}'), 'different lock content yields different hash');

    assert.equal(isValidSeedBranch('main'), true);
    assert.equal(isValidSeedBranch('feat/x-1'), true);
    assert.equal(isValidSeedBranch('../evil'), false);
    assert.equal(isValidSeedBranch('a..b'), false);
    assert.equal(isValidSeedBranch('a;rm -rf'), false);

    const good = validateSeedSyncDirective({ requestId: 'ss-12345678', branch: 'main', sha: C1, npmCi: 'auto' });
    assert.equal(good.repo, 'xiaowang');
    assert.equal(good.force, false);
    for (const bad of [
      { requestId: 'x', branch: 'main', sha: C1 },
      { requestId: 'ss-12345678', branch: '../x', sha: C1 },
      { requestId: 'ss-12345678', branch: 'main', sha: 'xyz' },
      { requestId: 'ss-12345678', branch: 'main', sha: C1, npmCi: 'nuke' },
    ]) {
      assert.throws(() => validateSeedSyncDirective(bad));
    }

    assert.equal(sanitizeSeedState('bad'), null);
    const st = sanitizeSeedState({ head: C1, branch: 'main', detached: false, trackedDirty: true, lockHashes: { '': 'd'.repeat(64), root: 'b'.repeat(64), 'game-client': 'c'.repeat(64), evil: 'x' }, inFlight: true, activeRequestId: 'ss-12345678', extra: 'drop' });
    assert.deepEqual(Object.keys(st).sort(), ['activeRequestId', 'branch', 'detached', 'head', 'inFlight', 'lockHashes', 'trackedDirty']);
    assert.equal(st.lockHashes.evil, undefined);
    assert.equal(st.lockHashes[''], undefined, 'empty lockHashes key never emitted (Hub validateJsonTree rejects !key with 400)');
    assert.ok(Object.keys(st.lockHashes).every((k) => k.length > 0));
    assert.equal(sanitizeSeedSyncResult({ ok: true }), null);
    const res = sanitizeSeedSyncResult({ requestId: 'ss-12345678', ok: true, skipped: false, permanent: false, reason: 'updated', headBefore: C1, headAfter: C2, npmCiDirs: ['game-client'], durationMs: 123.4 });
    assert.equal(res.ok, true);
    assert.equal(res.durationMs, 123);
    assert.equal(res.headAfter, C2);
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('preflightSeedSafety refuses attached branch (live checkout) and tracked dirty files', () => {
  const clean = { isGit: true, head: C1, branch: null, detached: true, trackedDirty: false, lockHashes: {} };
  assert.equal(preflightSeedSafety(clean, 'D:\\.runtime\\testhub\\seed', 'D:\\.runtime\\testhub\\work').ok, true);
  const onMain = { ...clean, branch: 'main', detached: false };
  const r1 = preflightSeedSafety(onMain, 'D:\\projs\\xiaowang', 'D:\\.runtime\\testhub\\work');
  assert.equal(r1.ok, false);
  assert.equal(r1.permanent, true, 'attached branch is a permanent auto-exclude');
  const dirty = preflightSeedSafety({ ...clean, trackedDirty: true }, 'D:\\.runtime\\testhub\\seed', 'D:\\.runtime\\testhub\\work');
  assert.equal(dirty.ok, false);
  assert.equal(dirty.permanent, false);
  assert.equal(preflightSeedSafety(clean, 'D:\\projs\\xiaowang', 'D:\\projs\\xiaowang').ok, false, 'workDir itself never treated as dedicated seed');
});

test('executeSeedRefresh: real git bundle fetch + detached checkout + per-lockfile npm ci subset', async (t) => {
  const base = makeScope(t, 'seed-exec-');
  const origin = join(base, 'origin');
  const seed = join(base, 'seed');
  initRepo(origin);
  writeProjectFiles(origin, { lockVersion: '1.0.0', marker: 'v1' });
  const c1 = commitAll(origin, 'c1');
  git(base, ['clone', '-q', origin, seed]);
  git(seed, ['checkout', '-q', '--detach', c1]);
  // Pre-create node_modules so the subset assertion isolates lockfile-hash changes (missing node_modules is separately covered)
  mkdirSync(join(seed, 'node_modules'), { recursive: true });
  mkdirSync(join(seed, 'game-client', 'node_modules'), { recursive: true });
  assert.ok(lockHashesOfDir(seed)['game-client'], 'seed has computed lock hashes before refresh');

  writeProjectFiles(origin, { lockVersion: '1.0.1', marker: 'v2' });
  const c2 = commitAll(origin, 'c2');
  const bundlePath = join(base, 'update.bundle');
  git(origin, ['bundle', 'create', bundlePath, 'refs/heads/main']);

  const npmCalls = [];
  const npmSpy = async (projectDir) => {
    npmCalls.push(projectDir);
    mkdirSync(join(projectDir, 'node_modules'), { recursive: true });
    return { ok: true };
  };
  const cfg = { url: 'http://127.0.0.1:1', token: 'tok', dir: join(base, 'work'), repos: { xiaowang: { path: seed, profile: 'xiaowang' } } };
  const res = await executeSeedRefresh({
    config: cfg,
    directive: { requestId: 'ss-aaaa0001', branch: 'main', sha: c2, npmCi: 'auto' },
    isBusy: () => false,
    deps: {
      fetchBundle: async ({ sha, base: b }) => {
        assert.equal(sha, c2);
        assert.equal(b, c1, 'passes current seed HEAD as incremental bundle base');
        return { path: bundlePath, heads: [{ sha: c2, ref: 'refs/heads/main' }] };
      },
      npmCi: npmSpy,
    },
  });
  assert.equal(res.ok, true, res.error || res.reason);
  assert.equal(res.headBefore, c1);
  assert.equal(res.headAfter, c2);
  assert.equal(gitHead(seed), c2);
  assert.equal(readFileSync(join(seed, 'game-client', 'marker.txt'), 'utf8').replace(/\r\n/g, '\n'), 'v2\n');
  assert.deepEqual(res.npmCiDirs, ['game-client'], 'only game-client lockfile changed so only game-client gets npm ci');
  assert.deepEqual(npmCalls, [join(seed, 'game-client')]);

  // Follow-up commit with unchanged lockfiles only moves HEAD without running npm ci
  writeProjectFiles(origin, { lockVersion: '1.0.1', marker: 'v3' });
  const c3 = commitAll(origin, 'c3');
  const bundle2 = join(base, 'update2.bundle');
  git(origin, ['bundle', 'create', bundle2, 'refs/heads/main']);
  const res2 = await executeSeedRefresh({
    config: cfg,
    directive: { requestId: 'ss-aaaa0002', branch: 'main', sha: c3, npmCi: 'auto' },
    isBusy: () => false,
    deps: {
      fetchBundle: async () => ({ path: bundle2, heads: [{ sha: c3, ref: 'refs/heads/main' }] }),
      npmCi: npmSpy,
    },
  });
  assert.equal(res2.ok, true, res2.error || res2.reason);
  assert.equal(res2.reason, 'updated-head-only');
  assert.deepEqual(res2.npmCiDirs, [], 'unchanged lockfiles with existing node_modules skip npm ci');
  assert.deepEqual(npmCalls.length, 1);
  assert.equal(summarizeLocalSeed ? (await summarizeLocalSeed({ seedPath: seed })).detached : true, true);

  // Real npm ci with an offline local file: dependency (zero registry access) materializes node_modules & .package-lock.json
  const realDir = join(base, 'real-npm-ci');
  writeJson(join(realDir, 'package.json'), { name: 'seed-client', version: '1.0.0', private: true, dependencies: { 'tiny-local-dep': 'file:tiny-local-dep' } });
  writeJson(join(realDir, 'package-lock.json'), {
    name: 'seed-client', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'seed-client', version: '1.0.0', dependencies: { 'tiny-local-dep': 'file:tiny-local-dep' } },
      'node_modules/tiny-local-dep': { resolved: 'tiny-local-dep', link: true },
      'tiny-local-dep': { name: 'tiny-local-dep', version: '1.0.0' },
    },
  });
  writeJson(join(realDir, 'tiny-local-dep', 'package.json'), { name: 'tiny-local-dep', version: '1.0.0', main: 'index.js' });
  writeFileSync(join(realDir, 'tiny-local-dep', 'index.js'), 'module.exports = 42;\n', 'utf8');
  await defaultRunNpmCi(realDir);
  assert.equal(existsSync(join(realDir, 'node_modules', '.package-lock.json')), true, 'real npm ci materializes node_modules/.package-lock.json');
  assert.equal(existsSync(join(realDir, 'node_modules', 'tiny-local-dep')), true, 'real npm ci links local dependency');
});

test('executeSeedRefresh safety: attached branch, tracked dirty, and busy never touch seed files', async (t) => {
  const base = makeScope(t, 'seed-safe-');
  const origin = join(base, 'origin');
  initRepo(origin);
  writeProjectFiles(origin, { lockVersion: '1.0.0', marker: 'keep' });
  const c1 = commitAll(origin, 'c1');
  writeProjectFiles(origin, { lockVersion: '1.0.1', marker: 'next' });
  const c2 = commitAll(origin, 'c2');

  let bundleCalls = 0;
  const deps = { fetchBundle: async () => { bundleCalls += 1; throw new Error('must not fetch'); } };

  // 1) Attached branch checkout (like youfan-pc live main checkout D:\projs\xiaowang)
  const attached = join(base, 'attached');
  git(base, ['clone', '-q', '--no-checkout', origin, attached]);
  git(attached, ['checkout', '-q', 'main']);
  git(attached, ['reset', '-q', '--hard', c1]); // fixture setup only on temp clone
  const r1 = await executeSeedRefresh({
    config: { url: 'http://127.0.0.1:1', token: 'tok', dir: join(base, 'work'), repos: { xiaowang: { path: attached } } },
    directive: { requestId: 'ss-bbbb0001', branch: 'main', sha: c2 }, isBusy: () => false, deps,
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.skipped, true);
  assert.equal(r1.permanent, true);
  assert.equal(gitHead(attached), c1);

  // 2) Detached seed with tracked local modification must not be overwritten
  const dirty = join(base, 'dirty');
  git(base, ['clone', '-q', origin, dirty]);
  git(dirty, ['checkout', '-q', '--detach', c1]);
  writeFileSync(join(dirty, 'game-client', 'marker.txt'), 'local-user-edit\n', 'utf8');
  const r2 = await executeSeedRefresh({
    config: { url: 'http://127.0.0.1:1', token: 'tok', dir: join(base, 'work'), repos: { xiaowang: { path: dirty } } },
    directive: { requestId: 'ss-bbbb0002', branch: 'main', sha: c2 }, isBusy: () => false, deps,
  });
  assert.equal(r2.skipped, true);
  assert.equal(r2.permanent, false);
  assert.equal(readFileSync(join(dirty, 'game-client', 'marker.txt'), 'utf8'), 'local-user-edit\n');
  assert.equal(gitHead(dirty), c1);

  // 3) Busy agent deferred without touching
  const r3 = await executeSeedRefresh({
    config: { url: 'http://127.0.0.1:1', token: 'tok', dir: join(base, 'work'), repos: { xiaowang: { path: dirty } } },
    directive: { requestId: 'ss-bbbb0003', branch: 'main', sha: c2 }, isBusy: () => true, deps,
  });
  assert.equal(r3.skipped, true);
  assert.equal(r3.permanent, false);
  assert.equal(bundleCalls, 0, 'never downloads bundle when unsafe or busy');
});

test('Hub controller: directives, scoped bundle grants, autoExcluded persistence, autoTick idle & physical filtering', (t) => {
  const dir = makeScope(t, 'seed-hub-ctrl-');
  let clock = 1_000_000;
  const ctrl = createSeedSyncController({
    dir, now: () => clock,
    directiveTtlMs: 60_000, bundleGrantTtlMs: 120_000, successCooldownMs: 10_000, failureCooldownMs: 30_000,
    resolveBranchHead: async () => C2,
  });
  const d1 = ctrl.enqueueRefresh({ sha: C2, branch: 'main', machineIds: ['gj-pc', 'xsy-pc'] });
  assert.equal(d1.length, 2);
  const dj = ctrl.directiveFor('gj-pc');
  assert.ok(dj && dj.sha === C2);
  assert.equal(ctrl.directiveFor('youfan-pc'), null);
  assert.equal(ctrl.isBundleAuthorized('gj-pc', 'xiaowang', C2), true);
  assert.equal(ctrl.isBundleAuthorized('xsy-pc', 'xiaowang', C2), true);
  assert.equal(ctrl.isBundleAuthorized('youfan-pc', 'xiaowang', C2), false, 'grant scoped per machine');
  assert.equal(ctrl.isBundleAuthorized('gj-pc', 'xiaowang', C1), false, 'grant scoped per commit');

  // Agent starts directive -> pending cleared once activeRequestId matches; bundle grant stays for download window
  ctrl.recordAgentReport('gj-pc', { head: C1, detached: true, branch: null, inFlight: true, activeRequestId: dj.requestId }, null);
  assert.equal(ctrl.directiveFor('gj-pc'), null);
  assert.equal(ctrl.isBundleAuthorized('gj-pc', 'xiaowang', C2), true);

  // Completion reported
  ctrl.recordAgentReport('gj-pc', { head: C2, detached: true, branch: null, inFlight: false }, { requestId: dj.requestId, ok: true, headBefore: C1, headAfter: C2 });
  assert.equal(ctrl.view([]).machines.find((m) => m.machineId === 'gj-pc')?.lastResult?.ok, true);

  // youfan-pc reports attached-branch permanent skip -> autoExcluded persisted on reload
  ctrl.recordAgentReport('youfan-pc', { head: C1, detached: false, branch: 'main', inFlight: false }, { requestId: 'ss-perm00001', ok: false, skipped: true, permanent: true, reason: 'seed-is-attached-branch:main' });
  assert.ok(ctrl.view([]).machines.find((m) => m.machineId === 'youfan-pc')?.autoExcluded);

  const reloaded = createSeedSyncController({ dir, now: () => clock });
  assert.ok(reloaded.view([]).machines.find((m) => m.machineId === 'youfan-pc')?.autoExcluded, 'autoExcluded survives controller restart');

  // autoTick: only idle online physical detached machine with drift head gets directive
  ctrl.recordAgentReport('xsy-pc', { head: C1, detached: true, branch: null, inFlight: false }, null);
  const machines = [
    { machineId: 'gj-pc', machineKind: 'physical', online: true, enabled: true, running: 0, reserved: 0 },
    { machineId: 'xsy-pc', machineKind: 'physical', online: true, enabled: true, running: 2, reserved: 0 },
    { machineId: 'youfan-pc', machineKind: 'physical', online: true, enabled: true, running: 0, reserved: 0 },
    { machineId: 'ga-ci', machineKind: 'ga', online: true, enabled: true, running: 0, reserved: 0 },
  ];
  const r = reloaded.autoTick({ machines, targetSha: C2, branch: 'main' });
  assert.deepEqual(r.enqueued.map((x) => x.machineId), [], 'xsy-pc busy, gj-pc in success cooldown, youfan-pc autoExcluded, ga excluded');

  // Fresh controller (no cooldown on xsy-pc): busy xsy-pc skipped first, then enqueued when running becomes 0; youfan-pc excluded even without autoExcluded memory
  const re2 = createSeedSyncController({ dir: join(dir, 'fresh'), now: () => clock });
  re2.recordAgentReport('xsy-pc', { head: C1, detached: true, branch: null, inFlight: false }, null);
  re2.recordAgentReport('youfan-pc', { head: C1, detached: false, branch: 'main', inFlight: false }, null);
  const rBusy = re2.autoTick({ machines, targetSha: C2, branch: 'main' });
  assert.deepEqual(rBusy.enqueued.map((x) => x.machineId), [], 'busy xsy-pc not dispatched while running=2; youfan-pc detached=false not eligible for auto seed push');
  const idleMachines = machines.map((m) => (m.machineId === 'xsy-pc' ? { ...m, running: 0 } : m));
  const rIdle = re2.autoTick({ machines: idleMachines, targetSha: C2, branch: 'main' });
  assert.deepEqual(rIdle.enqueued.map((x) => x.machineId), ['xsy-pc'], 'idle detached xsy-pc with drift head gets auto directive once');
});

test('Hub HTTP + Socket.IO: /v1/seeds auth & routes, directive via health ACK, bundle grant auth boundary', async (t) => {
  const base = makeScope(t, 'seed-hub-http-');
  const hubRepo = join(base, 'hub-repo');
  initRepo(hubRepo);
  writeProjectFiles(hubRepo, { lockVersion: '1.0.0', marker: 'one' });
  const c1 = commitAll(hubRepo, 'c1');
  writeProjectFiles(hubRepo, { lockVersion: '1.0.1', marker: 'two' });
  const c2 = commitAll(hubRepo, 'c2');

  const adminToken = randomBytes(24).toString('hex');
  const agentTokA = randomBytes(24).toString('hex');
  const agentTokB = randomBytes(24).toString('hex');
  const svc = await start({
    dir: join(base, 'hub-data'), port: 0, adminToken,
    agents: { 'pc-a': agentTokA, 'pc-b': agentTokB },
    repos: { xiaowang: { path: hubRepo, profile: 'xiaowang' } },
  }, {
    autoProvisionToolchain: false,
    disableRetentionTimer: true,
    disableSeedSyncTimer: true,
    agentRelease: { version: 'dev' },
  });
  t.after(async () => { await svc.close(); });
  const baseUrl = `http://127.0.0.1:${svc.server.address().port}`;
  const adminH = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' };
  const agentHA = { authorization: `Bearer ${agentTokA}` };

  assert.equal((await fetch(`${baseUrl}/v1/seeds`)).status, 401, 'no token -> 401');
  assert.equal((await fetch(`${baseUrl}/v1/seeds`, { headers: agentHA })).status, 401, 'agent token cannot read admin seed endpoint');
  assert.equal((await fetch(`${baseUrl}/v1/seeds`, { headers: adminH })).status, 200);
  assert.equal((await fetch(`${baseUrl}/v1/seeds/config`, { method: 'POST', headers: adminH, body: JSON.stringify({ branch: '../bad' }) })).status, 400);
  assert.equal((await fetch(`${baseUrl}/v1/seeds/refresh`, { method: 'POST', headers: adminH, body: JSON.stringify({ machineIds: ['unknown-pc'] }) })).status, 400);

  const sockA = createSocket({ baseUrl, token: agentTokA });
  const sockB = createSocket({ baseUrl, token: agentTokB });
  t.after(() => { sockA.close(); sockB.close(); });
  const sidA = randomUUID();
  const sidB = randomUUID();

  // pc-a reports detached seed at c1 via real socket health
  // Real non-empty lockHashes (root/game-client/game-server) go over real Socket.IO health through Hub validateJsonTree
  const lockA = lockHashesOfDir(hubRepo);
  assert.ok(lockA.root && lockA['game-client'], 'fixture lockHashes computed');
  const h0 = await sockA.call('health', { sessionId: sidA, cpuPercent: 5, busy: false, seedState: { head: c1, branch: null, detached: true, trackedDirty: false, lockHashes: lockA } }, { timeoutMs: 10_000 });
  assert.equal(h0.ok, true, 'health ACK ok with non-empty lockHashes');
  assert.ok(h0 && h0.dataRetention, 'health reply works');
  assert.equal(h0.seedSync, undefined, 'no directive before manual refresh');
  await sockB.call('health', { sessionId: sidB, cpuPercent: 5, busy: false, seedState: { head: c1, branch: null, detached: true, trackedDirty: false, lockHashes: lockA } }, { timeoutMs: 10_000 });

  // Manual refresh for pc-a -> directive appears on pc-a health ACK only, and pc-a can download bundle for target sha
  const trig = await fetch(`${baseUrl}/v1/seeds/refresh`, { method: 'POST', headers: adminH, body: JSON.stringify({ branch: 'main', machineIds: ['pc-a'] }) });
  assert.equal(trig.status, 200, await trig.clone().text());
  const trigJson = await trig.json();
  assert.equal(trigJson.target.sha, c2);

  const hA = await sockA.call('health', { sessionId: sidA, cpuPercent: 5, busy: false, seedState: { head: c1, branch: null, detached: true, trackedDirty: false, lockHashes: {} } }, { timeoutMs: 10_000 });
  assert.ok(hA.seedSync, 'directive delivered on health ACK');
  assert.equal(hA.seedSync.sha, c2);
  assert.equal(hA.seedSync.branch, 'main');
  const hB = await sockB.call('health', { sessionId: sidB, cpuPercent: 5, busy: false }, { timeoutMs: 10_000 });
  assert.equal(hB.seedSync, undefined, 'pc-b did not get pc-a directive');

  // Bundle download: granted sha for pc-a -> 200; ungranted sha for pc-a -> 403; granted sha for pc-b -> 403
  const bOk = await fetch(`${baseUrl}/v1/bundle/xiaowang/${c2}`, { headers: agentHA });
  assert.equal(bOk.status, 200, 'granted seed-sync bundle downloads');
  const bBuf = Buffer.from(await bOk.arrayBuffer());
  assert.ok(bBuf.subarray(0, 4).toString('utf8').startsWith('# v'), 'downloaded payload is a git bundle header');
  assert.equal((await fetch(`${baseUrl}/v1/bundle/xiaowang/${c1}`, { headers: agentHA })).status, 403, 'ungranted sha remains forbidden');
  assert.equal((await fetch(`${baseUrl}/v1/bundle/xiaowang/${c2}`, { headers: { authorization: `Bearer ${agentTokB}` } })).status, 403, 'other machine cannot use grant');

  // Report completion -> pending cleared and lastResult visible in /v1/seeds and /v1/nodes
  await sockA.call('health', {
    sessionId: sidA, cpuPercent: 5, busy: false,
    seedState: { head: c2, branch: null, detached: true, trackedDirty: false, lockHashes: lockA, inFlight: false },
    seedSyncResult: { requestId: hA.seedSync.requestId, ok: true, headBefore: c1, headAfter: c2, npmCiDirs: ['game-client'], reason: 'updated-with-npm-ci' },
  }, { timeoutMs: 10_000 });
  const hNext = await sockA.call('health', { sessionId: sidA, cpuPercent: 5, busy: false }, { timeoutMs: 10_000 });
  assert.equal(hNext.seedSync, undefined, 'directive not re-sent after completion reported');

  const view = await (await fetch(`${baseUrl}/v1/seeds`, { headers: adminH })).json();
  const rowA = view.machines.find((m) => m.machineId === 'pc-a');
  assert.equal(rowA?.pending, null);
  assert.equal(rowA?.lastResult?.ok, true);
  assert.equal(rowA?.seedState?.head, c2);
  assert.equal(rowA?.seedState?.lockHashes?.root, lockA.root, 'non-empty lockHashes.root round-trips through health validation and snapshot');

  const nodes = await (await fetch(`${baseUrl}/v1/nodes`, { headers: adminH })).json();
  const nA = (Array.isArray(nodes) ? nodes : []).find((n) => n.machineId === 'pc-a');
  assert.equal(nA?.seedState?.head, c2, 'seedState surfaced through engine snapshot to /v1/nodes');

  // Settings POST persists valid changes
  const sRes = await fetch(`${baseUrl}/v1/seeds/config`, { method: 'POST', headers: adminH, body: JSON.stringify({ auto: false, branch: 'main' }) });
  assert.equal(sRes.status, 200);
  const sJson = await sRes.json();
  assert.equal(sJson.settings.auto, false);
  assert.equal(typeof isValidSeedBranch('main'), 'boolean');
});

test('CLI buildRequest for seeds and seed-refresh commands', () => {
  const r1 = buildRequest({ command: 'seeds', opts: {}, positionals: [] });
  assert.deepEqual([r1.kind, r1.method, r1.route], ['seeds', 'GET', '/v1/seeds']);
  const r2 = buildRequest({ command: 'seeds', opts: { auto: 'false', branch: 'main' }, positionals: [] });
  assert.equal(r2.method, 'POST');
  assert.equal(r2.route, '/v1/seeds/config');
  assert.deepEqual(r2.body, { auto: false, branch: 'main' });
  const r3 = buildRequest({ command: 'seed-refresh', opts: { branch: 'main', machines: 'gj-pc, xsy-pc', reinstall: true }, positionals: [] });
  assert.equal(r3.route, '/v1/seeds/refresh');
  assert.deepEqual(r3.body, { branch: 'main', machineIds: ['gj-pc', 'xsy-pc'], npmCi: 'always' });
  assert.throws(() => buildRequest({ command: 'seed-refresh', opts: { branch: '../bad' }, positionals: [] }));
});
