// TestHub 一键分发 cli.json 配置测试（纯 node:test + 临时目录真实文件系统 + 真实 Hub/Socket.IO）：
// - 纯规则：url 规范化与 cli.mjs loadConfig 一致、token 域分隔指纹、无 BOM 文本、上报白名单绝不带 token；
// - TestAgent 本地写入器：固定写 <homedir>/.testhub/cli.json（不接受路径参数）、幂等不改写、防篡改自恢复、生成的文件被真实 cli.mjs loadConfig 接受；
// - Hub 控制器：仅 targets 机器收指令、状态机与打勾条件、取消托管不删本地文件、持久化文件零明文 token；
// - 真实 Hub 集成：路由鉴权与校验、health ACK 只发给目标机、apply 后上报非敏感状态 → /v1/nodes 与 /v1/viewer-status 返回 synced=true（✓）；
// - CLI buildRequest 与 dashboard/viewer 白名单正则。
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { start } from '../server.mjs';
import { createSocket } from '../socket.mjs';
import { loadConfig, buildRequest } from '../cli.mjs';
import {
  normalizeCliBaseUrl,
  tokenFingerprint,
  buildCliConfigText,
  sanitizeCliConfigState,
  validateCliConfigDirective,
  summarizeLocalCliConfigFile,
  applyCliConfigDirective,
} from '../cli-config-sync.mjs';
import { createCliConfigDistributor, CLI_CONFIG_STORE_FILE } from '../cli-config-hub.mjs';

const TEST_TOKEN = '0123456789abcdef0123456789abcdefADMIN';
const OTHER_TOKEN = 'fedcba9876543210fedcba9876543210OTHER';
const HUB_URL = 'https://ci.example.invalid:666/testhub';

function makeTemp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });
  return dir;
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

test('pure helpers: url normalize, fingerprint, text format, state sanitizer never leaks token', () => {
  assert.equal(normalizeCliBaseUrl('https://ci.example.invalid:666/testhub/'), 'https://ci.example.invalid:666/testhub');
  assert.equal(normalizeCliBaseUrl('http://127.0.0.1:17471/'), 'http://127.0.0.1:17471');
  assert.throws(() => normalizeCliBaseUrl('http://ci.example.invalid:666/testhub'), /loopback/);
  assert.throws(() => normalizeCliBaseUrl('https://user:pw@ci.example.invalid:666/testhub'), /credentials/);
  assert.throws(() => normalizeCliBaseUrl('https://ci.example.invalid:666/testhub?x=1'), /query/);

  const fp1 = tokenFingerprint(TEST_TOKEN);
  assert.match(fp1, /^[0-9a-f]{64}$/);
  assert.notEqual(fp1, tokenFingerprint(OTHER_TOKEN));
  assert.equal(tokenFingerprint('bad token with space'), null);

  const text = buildCliConfigText({ url: HUB_URL + '/', adminToken: TEST_TOKEN });
  assert.equal(text.charCodeAt(0) === 0xfeff, false, 'no BOM');
  assert.equal(text.includes('\r'), false, 'LF only');
  assert.deepEqual(JSON.parse(text), { url: HUB_URL, adminToken: TEST_TOKEN });

  const clean = sanitizeCliConfigState({
    ok: true, url: HUB_URL, path: 'C:\\Users\\Xsy\\.testhub\\cli.json',
    adminTokenSha256: fp1, sha256: 'a'.repeat(64), appliedEpoch: 3, appliedAt: '2026-12-30T00:00:00.000Z',
    adminToken: TEST_TOKEN, content: text, evil: 'drop',
  });
  assert.ok(clean);
  assert.equal('adminToken' in clean, false, 'sanitized state must never contain adminToken');
  assert.equal('content' in clean, false, 'sanitized state must never contain file content');
  assert.equal('evil' in clean, false);
  assert.equal(clean.adminTokenSha256, fp1);
  assert.equal(clean.appliedEpoch, 3);
  assert.equal(sanitizeCliConfigState('not-an-object'), null);

  assert.deepEqual(validateCliConfigDirective({ epoch: 1, adminToken: TEST_TOKEN }), { epoch: 1, adminToken: TEST_TOKEN });
  assert.throws(() => validateCliConfigDirective({ epoch: 0, adminToken: TEST_TOKEN }));
  assert.throws(() => validateCliConfigDirective({ epoch: 2, adminToken: 'bad\ntoken' }));
});

test('TestAgent applyCliConfigDirective: writes ~/.testhub/cli.json readable by real cli.mjs loadConfig, idempotent, path-escape proof, self-healing', async (t) => {
  const base = makeTemp(t, 'cli-cfg-agent-');
  const home = join(base, 'profile-home');
  mkdirSync(home, { recursive: true });
  const target = join(home, '.testhub', 'cli.json');
  const evilTarget = join(base, 'evil.txt');

  // Path field in raw directive is completely ignored: local homedir decides
  const res = applyCliConfigDirective({
    directive: { epoch: 1, adminToken: TEST_TOKEN, path: evilTarget },
    url: HUB_URL,
    homedir: home,
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(existsSync(evilTarget), false, 'never writes to any path supplied in directive');
  assert.equal(existsSync(target), true);
  const raw = readFileSync(target, 'utf8');
  assert.equal(raw.charCodeAt(0) === 0xfeff, false, 'file has no BOM');
  assert.equal(res.adminTokenSha256, tokenFingerprint(TEST_TOKEN));
  assert.ok(!JSON.stringify(res).includes(TEST_TOKEN), 'result never echoes token plaintext');

  // Real cli.mjs loadConfig must accept the generated file as-is
  const loaded = await loadConfig({ env: { TESTHUB_CONFIG: target }, homedir: () => join(base, 'nonexistent-home') });
  assert.equal(loaded.base, HUB_URL);
  assert.equal(loaded.token, TEST_TOKEN);

  // Idempotent: identical directive does not rewrite file
  const mtime1 = statSync(target).mtimeMs;
  const res2 = applyCliConfigDirective({ directive: { epoch: 1, adminToken: TEST_TOKEN }, url: HUB_URL, homedir: home });
  assert.equal(res2.ok, true);
  assert.equal(statSync(target).mtimeMs, mtime1, 'identical content must not rewrite file');

  // Tamper local file -> summarize detects drift -> re-apply heals
  writeJson(target, { url: HUB_URL, adminToken: OTHER_TOKEN });
  const drift = summarizeLocalCliConfigFile({ filePath: target });
  assert.equal(drift.ok, true);
  assert.equal(drift.adminTokenSha256, tokenFingerprint(OTHER_TOKEN));
  assert.notEqual(drift.sha256, res.sha256);
  const healed = applyCliConfigDirective({ directive: { epoch: 1, adminToken: TEST_TOKEN }, url: HUB_URL, homedir: home });
  assert.equal(healed.ok, true);
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).adminToken, TEST_TOKEN);

  // Invalid token is rejected without touching target file
  const beforeBad = readFileSync(target, 'utf8');
  const bad = applyCliConfigDirective({ directive: { epoch: 2, adminToken: 'bad token\n' }, url: HUB_URL, homedir: home });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid-directive');
  assert.equal(readFileSync(target, 'utf8'), beforeBad);
});

test('Hub distributor: target scoping, epoch, statusFor sync conditions, cancel keeps local file, no plaintext on disk', (t) => {
  const dir = makeTemp(t, 'cli-cfg-hub-unit-');
  const dist = createCliConfigDistributor({ dir, adminToken: TEST_TOKEN });
  assert.equal(dist.directiveFor('gj-pc'), null);
  assert.equal(dist.statusFor('gj-pc', null).state, 'not-distributed');

  const r1 = dist.requestDistribution('gj-pc');
  assert.equal(r1.epoch, 1);
  assert.equal(dist.directiveFor('xsy-pc'), null, 'untargeted machine never gets directive');
  assert.equal(dist.directiveFor('gj-pc').adminToken, TEST_TOKEN);
  assert.equal(dist.statusFor('gj-pc', null).state, 'pending');

  // Dispatching inFlight report -> not yet synced
  const inflightReport = { ok: false, inFlight: true, adminTokenSha256: tokenFingerprint(TEST_TOKEN), sha256: null, url: HUB_URL };
  assert.equal(dist.statusFor('gj-pc', inflightReport).synced, false);
  assert.equal(dist.statusFor('gj-pc', inflightReport).state, 'dispatching');

  // Agent applied report with matching token fingerprint -> synced
  const goodReport = { ok: true, inFlight: false, adminTokenSha256: tokenFingerprint(TEST_TOKEN), sha256: 'b'.repeat(64), url: HUB_URL, appliedEpoch: 1 };
  const stGood = dist.statusFor('gj-pc', goodReport);
  assert.equal(stGood.synced, true);
  assert.equal(stGood.state, 'synced');
  assert.equal(JSON.stringify(stGood).includes(TEST_TOKEN), false, 'statusFor never exposes token');

  // Report from another token -> not synced
  const wrongTokenReport = { ...goodReport, adminTokenSha256: tokenFingerprint(OTHER_TOKEN) };
  assert.equal(dist.statusFor('gj-pc', wrongTokenReport).synced, false);

  // Persistence reload restores targets & epoch without storing plaintext token
  dist.requestDistribution('xsy-pc');
  const diskRaw = readFileSync(join(dir, CLI_CONFIG_STORE_FILE), 'utf8');
  assert.equal(diskRaw.includes(TEST_TOKEN), false, 'persisted store never contains adminToken plaintext');
  const reloaded = createCliConfigDistributor({ dir, adminToken: TEST_TOKEN });
  assert.equal(reloaded.getEpoch(), 2);
  assert.ok(reloaded.directiveFor('gj-pc'));
  assert.ok(reloaded.directiveFor('xsy-pc'));

  // Cancel distribution stops future directives
  reloaded.cancelDistribution('gj-pc');
  assert.equal(reloaded.directiveFor('gj-pc'), null);
  assert.equal(reloaded.statusFor('gj-pc', goodReport).targeted, false);
});

test('Hub HTTP + Socket.IO: POST /v1/nodes/<id>/cli-config auth/validation, targeted ACK only, synced visible on /v1/nodes & /v1/viewer-status', async (t) => {
  const base = makeTemp(t, 'cli-cfg-int-');
  const adminToken = randomBytes(24).toString('hex');
  const tokA = randomBytes(24).toString('hex');
  const tokB = randomBytes(24).toString('hex');
  const svc = await start({
    dir: join(base, 'hub-data'), port: 0, adminToken,
    agents: { 'pc-a': tokA, 'pc-b': tokB },
    repos: { xiaowang: { path: base, profile: 'xiaowang' } },
  }, {
    autoProvisionToolchain: false,
    disableRetentionTimer: true,
    disableSeedSyncTimer: true,
    agentRelease: { version: 'dev' },
  });
  t.after(async () => { await svc.close(); });
  const baseUrl = `http://127.0.0.1:${svc.server.address().port}`;
  const adminH = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' };
  const sockA = createSocket({ baseUrl, token: tokA });
  const sockB = createSocket({ baseUrl, token: tokB });
  t.after(() => { sockA.close(); sockB.close(); });
  const sidA = randomUUID();
  const sidB = randomUUID();

  // Auth & validation
  assert.equal((await fetch(`${baseUrl}/v1/nodes/pc-a/cli-config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await fetch(`${baseUrl}/v1/nodes/pc-a/cli-config`, { method: 'POST', headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/json' }, body: '{}' })).status, 401, 'agent token cannot call admin distribute');
  assert.equal((await fetch(`${baseUrl}/v1/nodes/pc-a/cli-config`, { headers: adminH })).status, 405, 'GET not allowed');
  assert.equal((await fetch(`${baseUrl}/v1/nodes/nope-pc/cli-config`, { method: 'POST', headers: adminH, body: '{}' })).status, 404);
  assert.equal((await fetch(`${baseUrl}/v1/nodes/pc-a/cli-config`, { method: 'POST', headers: adminH, body: JSON.stringify({ path: 'D:\\evil.txt' }) })).status, 400, 'path field rejected');
  assert.equal((await fetch(`${baseUrl}/v1/nodes/pc-a/cli-config`, { method: 'POST', headers: adminH, body: JSON.stringify({ enabled: 'yes' }) })).status, 400);

  // Before click: no directive on ACK, cliConfig unsynced on /v1/nodes
  const h0 = await sockA.call('health', { sessionId: sidA, cpuPercent: 5, busy: false }, { timeoutMs: 10_000 });
  assert.equal(h0.cliConfig, undefined, 'no cliConfig directive before click');
  await sockB.call('health', { sessionId: sidB, cpuPercent: 5, busy: false }, { timeoutMs: 10_000 });
  const nodesBefore = await (await fetch(`${baseUrl}/v1/nodes`, { headers: adminH })).json();
  assert.equal(nodesBefore.find((n) => n.machineId === 'pc-a')?.cliConfig?.synced, false);

  // Admin clicks distribute for pc-a
  const trig = await fetch(`${baseUrl}/v1/nodes/pc-a/cli-config`, { method: 'POST', headers: adminH, body: '{}' });
  assert.equal(trig.status, 200);
  const trigJson = await trig.json();
  assert.equal(trigJson.ok, true);
  assert.equal(trigJson.enabled, true);

  const hA = await sockA.call('health', { sessionId: sidA, cpuPercent: 5, busy: false }, { timeoutMs: 10_000 });
  assert.ok(hA.cliConfig && typeof hA.cliConfig.adminToken === 'string', 'targeted pc-a receives cliConfig directive on health ACK');
  assert.equal(hA.cliConfig.adminToken, adminToken);
  const hB = await sockB.call('health', { sessionId: sidB, cpuPercent: 5, busy: false }, { timeoutMs: 10_000 });
  assert.equal(hB.cliConfig, undefined, 'pc-b never receives pc-a config directive');

  // Simulate real TestAgent local write (url from agent baseUrl) and report non-sensitive state
  const homeA = join(base, 'agent-home-a');
  const applied = applyCliConfigDirective({ directive: hA.cliConfig, url: baseUrl, homedir: homeA });
  assert.equal(applied.ok, true, applied.error);
  await sockA.call('health', { sessionId: sidA, cpuPercent: 5, busy: false, cliConfig: applied }, { timeoutMs: 10_000 });

  const rawNodesResp = await fetch(`${baseUrl}/v1/nodes`, { headers: adminH });
  const nodesText = await rawNodesResp.text();
  assert.equal(nodesText.includes(adminToken), false, '/v1/nodes never leaks adminToken');
  const nodesAfter = JSON.parse(nodesText);
  const rowA = nodesAfter.find((n) => n.machineId === 'pc-a');
  assert.equal(rowA?.cliConfig?.synced, true, 'card shows synced (✓ 已分发) after agent confirms');
  assert.equal(rowA?.cliConfig?.state, 'synced');
  assert.equal(rowA?.cliConfig?.url, baseUrl);
  assert.equal(nodesAfter.find((n) => n.machineId === 'pc-b')?.cliConfig?.synced, false, 'pc-b not marked synced');

  // Dashboard status endpoint (/v1/viewer-status) exposes cliConfig on nodes
  const statusRes = await fetch(`${baseUrl}/v1/viewer-status`, { headers: adminH });
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  assert.equal(statusJson.nodes.find((n) => n.machineId === 'pc-a')?.cliConfig?.synced, true);

  // Cancel hosting: stops directive, does NOT delete local cli.json
  const cancelRes = await fetch(`${baseUrl}/v1/nodes/pc-a/cli-config`, { method: 'POST', headers: adminH, body: JSON.stringify({ enabled: false }) });
  assert.equal(cancelRes.status, 200);
  const hAfterCancel = await sockA.call('health', { sessionId: sidA, cpuPercent: 5, busy: false }, { timeoutMs: 10_000 });
  assert.equal(hAfterCancel.cliConfig, undefined, 'cancelled machine no longer receives directive');
  assert.equal(existsSync(join(homeA, '.testhub', 'cli.json')), true, 'cancel does not delete local cli.json');
});

test('CLI buildRequest and dashboard/viewer write allowlists accept cli-config', () => {
  const r1 = buildRequest({ command: 'cli-config', positionals: [], opts: {} });
  assert.deepEqual([r1.kind, r1.method, r1.route], ['cli-config', 'GET', '/v1/nodes']);
  const r2 = buildRequest({ command: 'cli-config', positionals: [], opts: { machine: 'xsy-pc' } });
  assert.equal(r2.method, 'POST');
  assert.equal(r2.route, '/v1/nodes/xsy-pc/cli-config');
  assert.deepEqual(r2.body, { enabled: true });
  const r3 = buildRequest({ command: 'cli-config', positionals: [], opts: { machine: 'xsy-pc', enable: 'false' } });
  assert.deepEqual(r3.body, { enabled: false });
  assert.throws(() => buildRequest({ command: 'cli-config', positionals: [], opts: { machine: '../evil' } }));
  assert.throws(() => buildRequest({ command: 'cli-config', positionals: [], opts: { enable: 'bad' } }));

  const root = fileURLToPath(new URL('../../', import.meta.url));
  const dashJs = readFileSync(join(root, 'test-hub', 'dashboard.js'), 'utf8');
  const mDash = dashJs.match(/const SETTINGS_WRITE_PATH_RE = (\/\^[^\n]+\$\/);/);
  assert.ok(mDash, 'dashboard SETTINGS_WRITE_PATH_RE literal found');
  const dashRe = new RegExp(mDash[1].slice(1, -1));
  assert.equal(dashRe.test('./v1/nodes/gj-pc/cli-config'), true);
  assert.equal(dashRe.test('./v1/nodes/gj-pc/anything'), false, 'whitelist still blocks non-allowlisted paths');

  const viewerJs = readFileSync(join(root, 'test-hub', 'viewer.mjs'), 'utf8');
  const mView = viewerJs.match(/const WRITE_PATH_RE=(\/\^[^\n]+\$\/);/);
  assert.ok(mView, 'viewer WRITE_PATH_RE literal found');
  const viewRe = new RegExp(mView[1].slice(1, -1));
  assert.equal(viewRe.test('/v1/nodes/gj-pc/cli-config'), true);
  assert.equal(viewRe.test('/v1/nodes/gj-pc/cli-config/extra'), false);
});
