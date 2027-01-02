// TestAgent 自更新全链路测试：
// - Hub 发布源版本门禁（dev/null 版本绝不派发）、包哈希缓存与 HTTP/Socket.IO 鉴权分发（含 health ACK 附带 agentRelease 与 nodes agentVersion）；
// - TestAgent prepareAgentUpdate 真实下载 + SHA-256/字节数核验 + 真实 tar 解包 + build-info 校验 + 真实模块导入预检；
// - runAgent 编排：后台准备期间照常领单 → 预检通过后停止 pull 软排空在跑单元并等 done 上报后干净退出交接；同版本不触发；准备失败冷却且继续正常跑单；
// - self-update.ps1 / activate-remote.ps1 静态契约与 PowerShell 5.1 语法解析检查。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { start } from '../server.mjs';
import { createSocket } from '../socket.mjs';
import { createAgentReleaseStore, isReleaseVersion } from '../agent-release.mjs';
import {
  isValidReleaseInfo,
  readLocalAgentVersion,
  resolveInstalledAppRoot,
  prepareAgentUpdate,
  startSelfUpdateHandover,
} from '../testagent/self-update.mjs';
import { runAgent } from '../testagent/agent.mjs';

const sha256Of = (buf) => createHash('sha256').update(buf).digest('hex');
const hexSha = (seed) => createHash('sha1').update(String(seed)).digest('hex'); // git commit SHA 为 40 位十六进制

function makeScope(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });
  return dir;
}

function tarBinary() {
  if (process.platform === 'win32') {
    const sysTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(sysTar)) return sysTar;
  }
  return 'tar';
}

function buildFixtureTar(dir, version, { omitResource = false, biVersion = version, extraTag = 'v1' } = {}) {
  const srcDir = join(dir, `src-${extraTag}-${randomBytes(3).toString('hex')}`);
  const write = (rel, content) => {
    const p = join(srcDir, ...rel.split('/'));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  write('test-hub/testagent/agent.mjs', `export const agentMarker = ${JSON.stringify(extraTag)};\n`);
  write('test-hub/testagent/lease.mjs', 'export const leaseMarker = 1;\n');
  write('test-hub/server.mjs', `export const serverMarker = ${JSON.stringify(extraTag)};\n`);
  write('test-hub/activate.ps1', '# fixture activate\n');
  write('test-hub/register.ps1', '# fixture register\n');
  write('test-hub/build-info.json', JSON.stringify({ version: biVersion }) + '\n');
  if (!omitResource) {
    write('tools/agent/resources.mjs', 'export async function withCpuGroup(cb) { return cb({ groupName: null }); }\n');
  }
  const archive = join(dir, `pkg-${extraTag}-${randomBytes(3).toString('hex')}.tgz`);
  const relOut = relative(srcDir, archive).split(sep).join('/');
  const r = spawnSync(tarBinary(), ['-czf', relOut, '-C', srcDir, 'test-hub', ...(omitResource ? [] : ['tools'])], {
    cwd: srcDir, encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  assert.equal(r.status, 0, `fixture tar pack failed: ${r.stderr || r.error?.message}`);
  const bytes = readFileSync(archive);
  return { archive, bytes, sha256: sha256Of(bytes), sizeBytes: bytes.length };
}

async function startHubWithRelease(t, { version, archiveFile }) {
  const baseDir = makeScope(t, 'su-hub-');
  const repoDir = join(baseDir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const adminToken = randomBytes(24).toString('hex');
  const agentToken = randomBytes(24).toString('hex');
  const svc = await start({
    dir: join(baseDir, 'hub'), port: 0, adminToken,
    agents: { 'pc-su': agentToken },
    repos: { repo: { path: repoDir, profile: 'node' } },
  }, {
    autoProvisionToolchain: false,
    agentRelease: { version, ...(archiveFile !== undefined ? { archiveFile } : {}) },
  });
  t.after(async () => { await svc.close(); });
  const baseUrl = `http://127.0.0.1:${svc.server.address().port}`;
  return { baseUrl, adminToken, agentToken, machineId: 'pc-su' };
}

test('agent-release store and release descriptor gates reject non-SHA versions and bad shapes', async (t) => {
  const dir = makeScope(t, 'su-store-');
  const fixture = buildFixtureTar(dir, hexSha('rel-1'));
  assert.equal(isReleaseVersion(hexSha('x')), true);
  assert.equal(isReleaseVersion('dev'), false);
  assert.equal(isReleaseVersion(''), false);

  for (const badVersion of [null, 'dev', '3e4d5d89', 'A'.repeat(40)]) {
    const store = createAgentReleaseStore({ version: badVersion, archiveFile: fixture.archive });
    assert.equal(await store.manifest(), null, `version ${badVersion} must not be offered`);
    assert.equal(await store.resolveArchive(), null);
  }

  const okVersion = hexSha('rel-ok');
  const store = createAgentReleaseStore({ version: okVersion, archiveFile: fixture.archive });
  const m = await store.manifest();
  assert.deepEqual(m, { version: okVersion, sha256: fixture.sha256, sizeBytes: fixture.sizeBytes });
  assert.deepEqual(await store.manifest(), m, 'cached manifest is stable');
  const resolved = await store.resolveArchive();
  assert.equal(resolved.file, fixture.archive);

  const missingStore = createAgentReleaseStore({ version: okVersion, archiveFile: join(dir, 'nope.tgz') });
  assert.equal(await missingStore.manifest(), null);

  const validInfo = { version: okVersion, sha256: fixture.sha256, sizeBytes: fixture.sizeBytes };
  assert.equal(isValidReleaseInfo(validInfo), true);
  assert.equal(isValidReleaseInfo({ ...validInfo, sizeBytes: 0 }), false);
  assert.equal(isValidReleaseInfo({ ...validInfo, sizeBytes: 1.5 }), false);
  assert.equal(isValidReleaseInfo({ ...validInfo, sizeBytes: 300 * 1024 * 1024 }), false);
  assert.equal(isValidReleaseInfo({ ...validInfo, sha256: 'short' }), false);
  assert.equal(isValidReleaseInfo({ ...validInfo, version: 'dev' }), false);
});

test('local version reader and installed appRoot guard behave safely in a source checkout', (t) => {
  assert.equal(resolveInstalledAppRoot(), null, 'running from repo checkout must never be treated as dedicated install');
  const dir = makeScope(t, 'su-ver-');
  const fakeModuleUrl = pathToFileURL(join(dir, 'testagent', 'self-update.mjs')).href;
  assert.equal(readLocalAgentVersion(fakeModuleUrl), null, 'missing build-info.json returns null');
  writeFileSync(join(dir, 'build-info.json'), JSON.stringify({ version: 'abc123' }));
  assert.equal(readLocalAgentVersion(fakeModuleUrl), 'abc123');
  writeFileSync(join(dir, 'build-info.json'), JSON.stringify({ version: 'bad version with spaces' }));
  assert.equal(readLocalAgentVersion(fakeModuleUrl), null);
});

test('Hub release HTTP endpoints, Socket.IO health release hint and nodes agentVersion work together', async (t) => {
  const dir = makeScope(t, 'su-hub-e2e-');
  const targetVersion = hexSha('hub-target');
  const fixture = buildFixtureTar(dir, targetVersion);
  const { baseUrl, adminToken, agentToken, machineId } = await startHubWithRelease(t, {
    version: targetVersion, archiveFile: fixture.archive,
  });

  // 鉴权：无 token / 错 token 均 401
  for (const p of ['/v1/agent-release/manifest', '/v1/agent-release/package']) {
    assert.equal((await fetch(`${baseUrl}${p}`)).status, 401, `${p} without token must be 401`);
    assert.equal((await fetch(`${baseUrl}${p}`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  }

  const manRes = await fetch(`${baseUrl}/v1/agent-release/manifest`, { headers: { authorization: `Bearer ${agentToken}` } });
  assert.equal(manRes.status, 200);
  assert.deepEqual(await manRes.json(), { ok: true, version: targetVersion, sha256: fixture.sha256, sizeBytes: fixture.sizeBytes });

  const pkgRes = await fetch(`${baseUrl}/v1/agent-release/package`, { headers: { authorization: `Bearer ${agentToken}` } });
  assert.equal(pkgRes.status, 200);
  assert.equal(pkgRes.headers.get('x-agent-release-sha256'), fixture.sha256);
  assert.equal(pkgRes.headers.get('content-length'), String(fixture.sizeBytes));
  const downloaded = Buffer.from(await pkgRes.arrayBuffer());
  assert.ok(downloaded.equals(fixture.bytes), 'downloaded archive is byte-identical to Hub release archive');

  const headRes = await fetch(`${baseUrl}/v1/agent-release/package`, { method: 'HEAD', headers: { authorization: `Bearer ${agentToken}` } });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('content-length'), String(fixture.sizeBytes));

  // admin token 也可读 manifest
  assert.equal((await fetch(`${baseUrl}/v1/agent-release/manifest`, { headers: { authorization: `Bearer ${adminToken}` } })).status, 200);

  // Socket.IO health：回复携带 agentRelease，节点快照保存 agentVersion 并经 /v1/nodes 透出
  const sock = createSocket({ baseUrl, token: agentToken });
  t.after(() => sock.close());
  const hr = await sock.call('health', {
    sessionId: randomUUID(), cpuPercent: 12, busy: false, labels: ['multi-instance'], agentVersion: 'old-agent-ver',
  }, { timeoutMs: 10_000 });
  assert.ok(hr && hr.agentRelease, 'health ACK carries agentRelease');
  assert.deepEqual(hr.agentRelease, { version: targetVersion, sha256: fixture.sha256, sizeBytes: fixture.sizeBytes });

  const nodes = await (await fetch(`${baseUrl}/v1/nodes`, { headers: { authorization: `Bearer ${adminToken}` } })).json();
  const node = (Array.isArray(nodes) ? nodes : []).find((n) => (n.machineId || n.id) === machineId);
  assert.ok(node, 'agent node present in /v1/nodes');
  assert.equal(node.agentVersion, 'old-agent-ver');

  // 版本相同节点的自更新不应重下：prepareAgentUpdate 不需要跑，但完整下载链路已可跑通
  const workDir = join(dir, 'agent-work');
  mkdirSync(workDir, { recursive: true });
  const prepared = await prepareAgentUpdate({
    release: hr.agentRelease, baseUrl, token: agentToken, workDir,
  });
  assert.equal(prepared.version, targetVersion);
  assert.ok(existsSync(join(prepared.stageDir, 'test-hub', 'testagent', 'agent.mjs')));
  assert.equal(JSON.parse(readFileSync(join(prepared.stageDir, 'test-hub', 'build-info.json'), 'utf8')).version, targetVersion);
});

test('prepareAgentUpdate 在 workDir 位于符号链接/junction 下时经 realpath 解包成功（bsdtar Cannot extract through symlink 回归）', async (t) => {
  const dir = makeScope(t, 'su-symlink-work-');
  const targetVersion = hexSha('su-symlink-target');
  const fixture = buildFixtureTar(dir, targetVersion);
  const { baseUrl, agentToken } = await startHubWithRelease(t, { version: targetVersion, archiveFile: fixture.archive });

  const realParent = join(dir, 'real-work-parent');
  mkdirSync(realParent, { recursive: true });
  const linkParent = join(dir, 'link-work-parent');
  symlinkSync(realParent, linkParent, process.platform === 'win32' ? 'junction' : 'dir');
  const workDirViaLink = join(linkParent, 'work-via-link');

  const prepared = await prepareAgentUpdate({
    release: { version: targetVersion, sha256: fixture.sha256, sizeBytes: fixture.sizeBytes },
    baseUrl, token: agentToken, workDir: workDirViaLink,
  });
  assert.equal(prepared.version, targetVersion);
  assert.ok(!prepared.rootDir.includes('link-work-parent'), `rootDir 已规范化为不含链接名的真实路径：${prepared.rootDir}`);
  assert.ok(existsSync(join(prepared.stageDir, 'test-hub', 'testagent', 'agent.mjs')));
  assert.equal(
    existsSync(join(realParent, 'work-via-link', 'self-update', targetVersion, 'stage', 'test-hub', 'testagent', 'agent.mjs')),
    true,
    '解包产物落在链接指向的真实目录下',
  );
});

test('Hub with non-SHA version omits agentRelease from health and serves no package', async (t) => {
  const { baseUrl, agentToken } = await startHubWithRelease(t, { version: 'dev' });
  const sock = createSocket({ baseUrl, token: agentToken });
  t.after(() => sock.close());
  const hr = await sock.call('health', { sessionId: randomUUID(), cpuPercent: 10, busy: false }, { timeoutMs: 10_000 });
  assert.equal(hr.agentRelease, undefined, 'dev Hub must not advertise a self-update target');
  const man = await (await fetch(`${baseUrl}/v1/agent-release/manifest`, { headers: { authorization: `Bearer ${agentToken}` } })).json();
  assert.deepEqual(man, { ok: true, version: null });
  assert.equal((await fetch(`${baseUrl}/v1/agent-release/package`, { headers: { authorization: `Bearer ${agentToken}` } })).status, 404);
});

test('prepareAgentUpdate rejects sha256/size mismatch, build-info mismatch and missing files', async (t) => {
  const dir = makeScope(t, 'su-neg-');
  const goodVersion = hexSha('good');
  const good = buildFixtureTar(dir, goodVersion, { extraTag: 'good' });
  const { baseUrl, agentToken } = await startHubWithRelease(t, { version: goodVersion, archiveFile: good.archive });
  const workDir = join(dir, 'work');

  await assert.rejects(prepareAgentUpdate({
    release: { version: goodVersion, sha256: '0'.repeat(64), sizeBytes: good.sizeBytes },
    baseUrl, token: agentToken, workDir,
  }), /sha256 mismatch/);

  await assert.rejects(prepareAgentUpdate({
    release: { version: goodVersion, sha256: good.sha256, sizeBytes: good.sizeBytes + 1 },
    baseUrl, token: agentToken, workDir,
  }), /size mismatch/);

  // 内部 build-info.json 版本与目标不符
  const wrongBi = buildFixtureTar(dir, goodVersion, { biVersion: hexSha('other'), extraTag: 'wrongbi' });
  const hub2 = await startHubWithRelease(t, { version: goodVersion, archiveFile: wrongBi.archive });
  await assert.rejects(prepareAgentUpdate({
    release: { version: goodVersion, sha256: wrongBi.sha256, sizeBytes: wrongBi.sizeBytes },
    baseUrl: hub2.baseUrl, token: hub2.agentToken, workDir: join(dir, 'work2'),
  }), /build-info version mismatch/);

  // 缺少必需文件
  const missing = buildFixtureTar(dir, goodVersion, { omitResource: true, extraTag: 'miss' });
  const hub3 = await startHubWithRelease(t, { version: goodVersion, archiveFile: missing.archive });
  await assert.rejects(prepareAgentUpdate({
    release: { version: goodVersion, sha256: missing.sha256, sizeBytes: missing.sizeBytes },
    baseUrl: hub3.baseUrl, token: hub3.agentToken, workDir: join(dir, 'work3'),
  }), /missing tools\/agent\/resources\.mjs/);
});

function fakeOffer(ledgerUnitId, repo = 'repo') {
  return {
    ledgerUnitId,
    epoch: 1,
    attempt: 1,
    token: randomBytes(16).toString('hex'),
    repo,
    branch: 'main',
    sha: 'a'.repeat(40),
    file: 'tests/sample.test.mjs',
    kind: 'unit',
  };
}

async function eventually(check, timeoutMs = 15_000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 40));
  }
}

test('runAgent self-update: prepares in background while working, stops pull during drain, finishes running job and exits cleanly to handover', { timeout: 30_000 }, async (t) => {
  const dir = makeScope(t, 'su-agent-drain-');
  const oldVer = hexSha('old-agent');
  const newVer = hexSha('new-agent');
  let phase = 'serving';
  let pullCalls = 0;
  let pullCallsDuringDrain = 0;
  let doneCalls = 0;
  let handoverCalls = [];
  let releasePrepare;
  const prepareGate = new Promise((resolve) => { releasePrepare = resolve; });
  const external = new AbortController();
  t.after(() => external.abort());

  const offer = fakeOffer('a'.repeat(64));
  const running = runAgent({
    url: 'http://127.0.0.1:1/testhub', token: 'tok', machineId: 'pc-su', dir: join(dir, 'work'),
    repos: { repo: { path: dir, profile: 'node' } },
  }, false, {
    signal: external.signal,
    localAgentVersion: oldVer,
    detectGpu: async () => null,
    detectCamera: async () => null,
    rpc: { call: async () => ({ ok: true }), close() {} },
    leasePool: { run: (fn) => fn({}), close: async () => {} },
    prepare: async () => dir,
    commandFor: () => ({ exe: process.execPath, args: ['-e', 'setTimeout(()=>process.exit(0), 900)'] }),
    postApi: async (path, body) => {
      if (path === '/v1/agent/health') {
        if (phase === 'draining' || phase === 'done') {
          // health 在排空中照常发（busy 如实反映 jobs 是否非空）
          return { ok: true, agentRelease: { version: newVer, sha256: 'b'.repeat(64), sizeBytes: 1234 } };
        }
        return { ok: true, agentRelease: { version: newVer, sha256: 'b'.repeat(64), sizeBytes: 1234 } };
      }
      if (path === '/v1/agent/pull') {
        pullCalls += 1;
        if (phase === 'draining') pullCallsDuringDrain += 1;
        // 第一次 pull 派一个 900ms 的任务，之后 pull 返回空
        return { ok: true, offer: pullCalls === 1 ? offer : null };
      }
      if (path === '/v1/agent/accept') return { ok: true };
      if (path === '/v1/agent/started') return { ok: true };
      if (path === '/v1/agent/renew') return { ok: true };
      if (path === '/v1/agent/done') { doneCalls += 1; return { ok: true }; }
      return { ok: true };
    },
    selfUpdate: {
      enabled: true,
      appRoot: join(dir, 'app'),
      prepare: async (target) => {
        assert.equal(target.version, newVer);
        phase = 'preparing';
        await prepareGate; // 模拟后台下载解包耗时（此间 agent 可继续拉单，但本例先拉一单跑起来）
        return { version: newVer, stageDir: join(dir, 'stage') };
      },
      startHandover: (args) => {
        phase = 'done';
        handoverCalls.push(args);
      },
    },
  });

  // 等后台 prepare 开始且第一单在跑，然后放行 prepare 完成 → 进入软排空
  await eventually(() => phase === 'preparing', 5000);
  await new Promise((r) => setTimeout(r, 150));
  releasePrepare();

  // runAgent 必须在不外部 abort 的情况下自己干净返回（软排空后停机交接）
  await running;
  const snapshotPullDuringDrain = pullCallsDuringDrain;

  assert.equal(handoverCalls.length, 1, 'handover spawned exactly once');
  assert.equal(handoverCalls[0].version, newVer);
  assert.equal(handoverCalls[0].stageDir, join(dir, 'stage'));
  assert.equal(doneCalls, 1, 'in-flight job finished and reported done (never force-killed)');
  assert.equal(snapshotPullDuringDrain, 0, 'zero new pull requests were issued during soft drain');
  assert.ok(pullCalls >= 1, 'agent pulled normally before draining');
});

test('runAgent self-update: matching version never triggers update; failed prepare backs off without blocking normal work', { timeout: 20_000 }, async (t) => {
  const dir = makeScope(t, 'su-agent-cooldown-');
  const sameVer = hexSha('same');
  let prepareCalls = 0;
  let handoverCalls = 0;
  let pullCalls = 0;
  let healthCalls = 0;

  // A. local version === Hub release version → 永不下载、永不交接
  const externalA = new AbortController();
  t.after(() => externalA.abort());
  await runAgent({
    url: 'http://127.0.0.1:1/testhub', token: 'tok', machineId: 'pc-su', dir: join(dir, 'work-a'),
    repos: { repo: { path: dir, profile: 'node' } },
  }, false, {
    signal: externalA.signal,
    localAgentVersion: sameVer,
    detectGpu: async () => null,
    detectCamera: async () => null,
    rpc: { call: async () => ({ ok: true }), close() {} },
    leasePool: { run: (fn) => fn({}), close: async () => {} },
    postApi: async (path) => {
      if (path === '/v1/agent/pull') {
        pullCalls += 1;
        if (pullCalls >= 2) setTimeout(() => externalA.abort(), 10);
        return { ok: true, offer: null };
      }
      return { ok: true, agentRelease: { version: sameVer, sha256: 'c'.repeat(64), sizeBytes: 100 } };
    },
    selfUpdate: {
      enabled: true,
      appRoot: join(dir, 'app'),
      prepare: async () => { prepareCalls += 1; return { stageDir: join(dir, 's') }; },
      startHandover: () => { handoverCalls += 1; },
    },
  });
  assert.equal(prepareCalls, 0, 'same version never downloads package');
  assert.equal(handoverCalls, 0, 'same version never hands over');
  assert.ok(pullCalls >= 2, 'normal pull loop ran');

  // B. prepare 抛错 → 冷却期内后续 health 不再反复下载，且不影响正常 pull
  let failPrepareCalls = 0;
  let failPullAfterFailure = 0;
  let failedOnce = false;
  const externalB = new AbortController();
  t.after(() => externalB.abort());
  await runAgent({
    url: 'http://127.0.0.1:1/testhub', token: 'tok', machineId: 'pc-su', dir: join(dir, 'work-b'),
    repos: { repo: { path: dir, profile: 'node' } },
  }, false, {
    signal: externalB.signal,
    localAgentVersion: hexSha('older'),
    detectGpu: async () => null,
    detectCamera: async () => null,
    rpc: { call: async () => ({ ok: true }), close() {} },
    leasePool: { run: (fn) => fn({}), close: async () => {} },
    postApi: async (path) => {
      if (path === '/v1/agent/health') {
        healthCalls += 1;
        return { ok: true, agentRelease: { version: hexSha('bad-target'), sha256: 'd'.repeat(64), sizeBytes: 100 } };
      }
      if (path === '/v1/agent/pull') {
        pullCalls += 1;
        if (failedOnce) failPullAfterFailure += 1;
        if (failPullAfterFailure >= 3) setTimeout(() => externalB.abort(), 10);
        return { ok: true, offer: null };
      }
      return { ok: true };
    },
    selfUpdate: {
      enabled: true,
      appRoot: join(dir, 'app'),
      prepare: async () => {
        failPrepareCalls += 1;
        await new Promise((r) => setTimeout(r, 30));
        failedOnce = true;
        throw new Error('simulated download network failure');
      },
      startHandover: () => { handoverCalls += 1; },
    },
  });
  assert.equal(failPrepareCalls, 1, 'failed version is not retried within cooldown window');
  assert.equal(handoverCalls, 0, 'failed prepare never triggers handover');
  assert.ok(failPullAfterFailure >= 3, 'agent kept pulling new work normally after prepare failure');
  assert.ok(healthCalls >= 1);
});

test('startSelfUpdateHandover registers and starts a separate Task Scheduler handover task via EncodedCommand', (t) => {
  const dir = makeScope(t, 'su-spawn-');
  const stageDir = join(dir, 'updates', hexSha('spawn'), 'stage');
  mkdirSync(stageDir, { recursive: true });
  const calls = [];
  const version = hexSha('spawn');
  const spawnSyncImpl = (exe, args, opts) => { calls.push({ exe, args, opts }); return { status: 0, stdout: 'started', stderr: '' }; };
  const res = startSelfUpdateHandover({
    appRoot: join(dir, 'app'),
    stageDir,
    version,
    agentPid: 1234,
    nodeExe: process.execPath,
    spawnSyncImpl,
    scriptPath: join(dir, 'self-update.ps1'),
    powershellExe: 'powershell.exe',
  });
  assert.equal(res.ok, true);
  assert.equal(res.taskName, 'XW-TestHub-Agent-SelfUpdate-Handover');
  assert.equal(calls.length, 1);
  const encIdx = calls[0].args.indexOf('-EncodedCommand');
  assert.ok(encIdx >= 0, 'uses -EncodedCommand to avoid PowerShell -Command quoting bugs');
  const decoded = Buffer.from(calls[0].args[encIdx + 1], 'base64').toString('utf16le');
  assert.ok(decoded.includes('Register-ScheduledTask'), 'registers handover task');
  assert.ok(decoded.includes('Start-ScheduledTask'), 'starts handover task');
  assert.ok(decoded.includes('XW-TestHub-Agent-SelfUpdate-Handover'), 'uses dedicated handover task name');
  assert.ok(decoded.includes('IgnoreNew'), 'MultipleInstances IgnoreNew prevents concurrent handovers');
  assert.ok(decoded.includes('Translate([System.Security.Principal.NTAccount])') && decoded.includes('Export-ScheduledTask'), 'resolves task XML SID to qualified DOMAIN/USER or MACHINE\\User so bare username == computer name never causes 0x80070057');
  assert.ok(!decoded.includes('detached'), 'never relies on child-process detached flags');

  const params = JSON.parse(readFileSync(res.paramsFile, 'utf8'));
  assert.equal(params.version, version);
  assert.equal(params.agentPid, 1234);
  assert.equal(params.stageDir, stageDir);

  // 启动失败必须抛错（调用方 agent.mjs 会捕获并继续正常运行，不会无帮手退出）
  assert.throws(() => startSelfUpdateHandover({
    appRoot: join(dir, 'app'), stageDir, version, agentPid: 1,
    spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: 'denied' }),
    scriptPath: join(dir, 'self-update.ps1'), powershellExe: 'powershell.exe',
  }), /failed to start self-update handover task/);
});

test('Task Scheduler handover task survives immediate exit of the process that started it (Windows)', { skip: process.platform !== 'win32', timeout: 45_000 }, async (t) => {
  const dir = makeScope(t, 'su-tsk-real-');
  const version = hexSha('tsk-real');
  const versionDir = join(dir, 'updates', version);
  const stageDir = join(versionDir, 'stage');
  mkdirSync(stageDir, { recursive: true });
  const taskName = 'XW-TestHub-SU-Probe-' + randomBytes(4).toString('hex');
  t.after(() => {
    try {
      spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', `Unregister-ScheduledTask -TaskName '${taskName}' -Confirm:$false -ErrorAction SilentlyContinue`], { timeout: 15_000, windowsHide: true });
    } catch { /* ignore */ }
  });

  // 极简替身 ps1：模拟自更新脚本忙碌 1.5s 后写标记（若与父进程同 Job，父进程退出会把它立刻杀掉写不出标记）
  const markerPs1 = join(versionDir, 'marker-helper.ps1');
  writeFileSync(markerPs1, "param([string]$ParamsFile)\nStart-Sleep -Milliseconds 1500\n[IO.File]::WriteAllText($ParamsFile + '.ran', 'task-ran')\n", 'utf8');

  const suModulePath = fileURLToPath(new URL('../testagent/self-update.mjs', import.meta.url));
  const childScript = `
    import { startSelfUpdateHandover } from ${JSON.stringify(pathToFileURL(suModulePath).href)};
    startSelfUpdateHandover({
      appRoot: ${JSON.stringify(join(dir, 'app'))},
      stageDir: ${JSON.stringify(stageDir)},
      version: ${JSON.stringify(version)},
      agentPid: 999999,
      scriptPath: ${JSON.stringify(markerPs1)},
      taskName: ${JSON.stringify(taskName)},
    });
    process.exit(0);
  `;
  const spawnRes = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
    cwd: versionDir, encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
  assert.equal(spawnRes.status, 0, `spawner exited 0: ${spawnRes.stderr}`);

  const ranFile = join(versionDir, 'handover-params.json') + '.ran';
  await eventually(() => existsSync(ranFile), 30_000);
  assert.equal(readFileSync(ranFile, 'utf8'), 'task-ran', 'Task Scheduler handover ran to completion independent of caller exit');
});

test('self-update.ps1 and activate-remote.ps1 satisfy safety invariants and parse cleanly in Windows PowerShell 5.1', () => {
  const ps1Url = new URL('../self-update.ps1', import.meta.url);
  const text = readFileSync(ps1Url, 'utf8');
  assert.ok(text.includes("Get-ScheduledTask -TaskName 'XW-TestHub-Agent'"), 'checks scheduled task ownership');
  assert.ok(text.includes('.Contains($entry)'), 'validates task action points to target agent entry');
  assert.ok(!text.includes('Stop-Process') && !text.includes('taskkill'), 'handover never force-kills any process');
  assert.ok(text.includes("Start-ScheduledTask -TaskName 'XW-TestHub-Agent'"), 'starts existing scheduled task');
  assert.ok(!text.includes('register.ps1'), 'never re-registers task (preserves Principal/LogonType)');
  assert.ok(text.includes("@('test-hub', 'testhub')"), 'maps package test-hub dir to installed testhub dir');
  assert.ok(text.includes('Copy-PackageDirs $backupDir $appRoot'), 'has rollback from backup on failure');
  assert.ok(text.includes('System.Threading.Mutex'), 'uses kernel mutex that auto-releases on process death');
  assert.ok(!text.includes('??'), 'PS5.1 compatible: no null-coalescing operator');

  if (process.platform === 'win32') {
    const parserCheck = (file) => {
      const r = spawnSync('powershell.exe', [
        '-NoLogo', '-NoProfile', '-Command',
        `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file.replaceAll("'", "''")}', [ref]$null, [ref]$e); Write-Output $e.Count`,
      ], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
      assert.equal(r.status, 0, `parser invocation failed for ${file}: ${r.stderr}`);
      assert.equal(Number(String(r.stdout).trim()), 0, `PowerShell parse errors in ${file}`);
    };
    parserCheck(fileURLToPath(ps1Url));
    const arUrl = new URL('../../deploy/test-hub/activate-remote.ps1', import.meta.url);
    if (existsSync(arUrl)) parserCheck(fileURLToPath(arUrl));
  }
});
