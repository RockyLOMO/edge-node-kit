import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  matchesSelectorDomains,
  validateDomains,
  validateRequireLabels,
  validateVisualCases,
  validateVisualShards,
} from '../../test-hub/scope.mjs';
import { splitVisualItems } from '../../test-hub/visual.mjs';
import { buildRequest, runCli } from '../../test-hub/cli.mjs';
import { selectIncrement } from '../../test-hub/increment.mjs';
import { start } from '../../test-hub/server.mjs';
import { createSocket } from '../../test-hub/socket.mjs';
import {
  MANIFEST_PATH,
  PROTOCOL_VERSION,
  buildCaseManifest,
  serializeCaseManifest,
  shardCoverage,
} from '../../game-client/tests/dynamic-visual/selection.mjs';

const git = (cwd, ...args) => execFileSync('git', [
  '-c', 'user.name=fixture', '-c', 'user.email=tests@example.invalid',
  '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args,
], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function initRepo(t) {
  const dir = tempDir(t, 'th-filter-git-');
  git(dir, 'init', '--quiet', '-b', 'main');
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

function commitAll(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', '--no-gpg-sign', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

test('scope domain filter maps home/kitchen/boutique correctly and keeps build/docs tokens', () => {
  const three = validateDomains(['home', 'supermarket', 'boutique']);
  assert.deepEqual(three, ['home', 'supermarket', 'boutique']);
  assert.deepEqual(validateDomains(['home', 'home']), ['home']);
  assert.throws(() => validateDomains(['not-a-domain']), /unknown domain/);
  assert.throws(() => validateDomains([]), /non-empty/);

  const keep = (file) => matchesSelectorDomains(file, three);
  assert.equal(keep('game-client/tests/unit/home/a.test.ts'), true);
  assert.equal(keep('game-client/tests/unit/kitchen/doc66Dining.test.ts'), true);
  assert.equal(keep('game-client/tests/e2e/kitchen/home.dynamic-visual-kitchen.spec.ts'), true);
  assert.equal(keep('game-client/tests/e2e/boutique/boutique.spec.ts'), true);
  assert.equal(keep('game-client/tests/e2e/boutique/boutique.studio.spec.ts'), true);
  assert.equal(keep('game-client/tests/unit/boutique/boutiqueMap.test.ts'), true);
  assert.equal(keep('game-client/tests/e2e/supermarket/supermarket.spec.ts'), true);
  assert.equal(keep('game-client/tests/unit/supermarket/doc65Doors.test.ts'), true);
  assert.equal(keep('game-client/tests/e2e/bank/bank.spec.ts'), false);
  assert.equal(keep('game-client/tests/e2e/bus_company/bus_company.spec.ts'), false);
  assert.equal(keep('game-client/tests/e2e/town/town.spec.ts'), false);
  assert.equal(keep('game-client/tests/e2e/platform/34-resilience.spec.ts'), false);
  assert.equal(keep('game-client/tests/unit/movement/doc57Footprints.test.ts'), false, 'core 归属的单测不被 --domains home 自动捞入，需显式 --test');
  assert.equal(keep('@game-build'), true);
  assert.equal(keep('@docs'), true);
  assert.equal(keep('@server-typecheck'), false);
  assert.equal(matchesSelectorDomains('@server-typecheck', ['server']), true);
  assert.equal(matchesSelectorDomains('game-client/tests/e2e/bank/bank.spec.ts', null), true);

  assert.deepEqual(validateVisualShards({ 'game-client/tests/e2e/a.spec.ts': [3, 1, 3] }), { 'game-client/tests/e2e/a.spec.ts': [1, 3] });
  assert.throws(() => validateVisualShards({ 'game-client/tests/e2e/a.spec.ts': [-1] }));
  assert.throws(() => validateVisualShards({ 'game-client/tests/e2e/a.spec.ts': [64] }));
  assert.throws(() => validateVisualCases({ 'game-client/tests/e2e/a.spec.ts': ['abc'] }));
  assert.deepEqual(validateRequireLabels(['perf', 'perf']), ['perf']);
  assert.throws(() => validateRequireLabels(['bad label!']));
});

function visualRepo(t, { caseCount = 24, shardCount = 4 } = {}) {
  const root = initRepo(t);
  const scenario = { id: 'fixture.subset', domain: 'home', dependencies: ['game-client/tests/dynamic-visual/fixtureScenario.ts'] };
  const entries = Array.from({ length: caseCount }, (_, index) => ({
    scenario,
    case: { id: `case-${index}`, dependencies: ['game-client/tests/e2e/kitchen/sample.dynamic-visual.spec.ts'], timeline: { kind: 'fixed-phase', minFrames: 1 } },
    caseKey: `case-${index}`,
  }));
  const specFile = 'game-client/tests/e2e/kitchen/sample.dynamic-visual.spec.ts';
  const runners = [{ file: specFile, kind: 'e2e', runner: 'lab', scenarios: [scenario.id], shardCount }];
  const { manifest } = buildCaseManifest({
    runners, entries, sources: [scenario.dependencies[0]],
    read: () => 'source-v1', generator: 'subset-fixture',
  });
  writeFiles(root, {
    [MANIFEST_PATH]: serializeCaseManifest(manifest),
    [scenario.dependencies[0]]: 'source-v1',
    [specFile]: '// dynamic spec fixture\n',
  });
  const sha = commitAll(root, 'visual fixture');
  return { root, sha, specFile, manifest };
}

test('splitVisualItems honors explicit shard index and caseHash subsets, rejecting silent misses', async (t) => {
  const { root, sha, specFile, manifest } = visualRepo(t);
  const item = { sha, branch: 'main', kind: 'game-e2e', file: specFile, seconds: 4200 };

  const full = await splitVisualItems({ root, items: [item] });
  assert.equal(full.length, 4);

  const some = await splitVisualItems({ root, items: [item], shardIndices: { [specFile]: [3, 1] } });
  assert.deepEqual(some.map((e) => e.visual.index), [1, 3]);
  assert.ok(some.every((e) => e.visual.count === 4));

  const wantedHashes = [...new Set(full.map((e) => e.visual.plan.runners[specFile].cases).flat())].slice(2, 7);
  const byCase = await splitVisualItems({ root, items: [item], caseHashes: { [specFile]: wantedHashes } });
  const flat = byCase.flatMap((e) => e.visual.plan.runners[specFile].cases);
  assert.deepEqual([...flat].sort(), [...wantedHashes].sort());
  for (const entry of byCase) {
    const r = entry.visual.plan.runners[specFile];
    assert.equal(entry.visual.count, 4);
    assert.equal(r.shards.length, 4);
    assert.deepEqual(r.shards[entry.visual.index], r.cases);
    assert.deepEqual(shardCoverage(r.cases, r.shards), []);
    assert.equal(entry.visual.plan.protocolVersion, PROTOCOL_VERSION);
  }

  await assert.rejects(splitVisualItems({ root, items: [item], shardIndices: { [specFile]: [9] } }), /does not exist or is empty/);
  await assert.rejects(splitVisualItems({ root, items: [item], caseHashes: { [specFile]: ['f'.repeat(64)] } }), /not in the selected shard subset/);
  assert.equal(manifest.cases.length, 24);
});

test('CLI buildRequest validates new submit/result flags and rejects bad input', () => {
  const submit = buildRequest({
    command: 'submit',
    positionals: [],
    opts: {
      repo: 'xiaowang', branch: ['test/a'], test: ['game-client/tests/e2e/a.spec.ts'],
      domains: ['home,supermarket'], 'visual-shard': ['game-client/tests/e2e/a.spec.ts=0,3'],
      prefer: 'physical',
    },
  });
  assert.deepEqual(submit.body.domains, ['home', 'supermarket']);
  assert.deepEqual(submit.body.visualShards, { 'game-client/tests/e2e/a.spec.ts': [0, 3] });
  assert.equal(submit.body.prefer, 'physical');

  const retryOnly = buildRequest({
    command: 'submit',
    positionals: [],
    opts: { repo: 'xiaowang', branch: ['test/a'], 'retry-failed-from': randomUUID() },
  });
  assert.deepEqual(retryOnly.body.tests, []);
  assert.ok(retryOnly.body.retryFailedFrom);

  assert.throws(() => buildRequest({ command: 'submit', positionals: [], opts: { repo: 'xiaowang', branch: ['test/a'] } }), /至少给一个 --test/);
  assert.throws(() => buildRequest({
    command: 'submit', positionals: [],
    opts: { repo: 'xiaowang', branch: ['test/a'], test: ['game-client/tests/e2e/a.spec.ts'], 'visual-shard': ['game-client/tests/e2e/a.spec.ts=abc'] },
  }), /index 非法/);

  const result = buildRequest({ command: 'result', positionals: [randomUUID()], opts: { 'dry-run': true, domains: ['home'] } });
  assert.deepEqual(result.body, { dryRun: true, domains: ['home'] });
  const plainResult = buildRequest({ command: 'result', positionals: [randomUUID()], opts: {} });
  assert.deepEqual(plainResult.body, {});
});

test('selectIncrement domains narrows node-profile selector list', async (t) => {
  const root = initRepo(t);
  const homeFile = 'game-client/tests/e2e/home/home.spec.ts';
  const bankFile = 'game-client/tests/e2e/bank/bank.spec.ts';
  writeFiles(root, { [homeFile]: 'v1\n', [bankFile]: 'v1\n' });
  const base = commitAll(root, 'base');
  writeFiles(root, { [homeFile]: 'v2\n', [bankFile]: 'v2\n' });
  const head = commitAll(root, 'head');

  const all = await selectIncrement({ path: root, profile: 'node', base, head, tests: [homeFile, bankFile] });
  assert.deepEqual([...all.tests].sort(), [homeFile, bankFile].sort());
  const homeOnly = await selectIncrement({ path: root, profile: 'node', base, head, tests: [homeFile, bankFile], domains: ['home'] });
  assert.deepEqual(homeOnly.tests, [homeFile]);
  assert.equal(homeOnly.changed, all.changed);
  await assert.rejects(selectIncrement({ path: root, profile: 'node', base, head, tests: [homeFile], domains: ['bogus'] }), /unknown domain/);
});

test('HTTP submit/result support domains, retry-failed-from (visual failed shards only), and dryRun preview', async (t) => {
  // 两个仓库配置：xiaowang profile（非动态视觉文件，测 domains + retryFailedFrom）与 node profile（测 result dryRun 幂等）。
  const baseTmp = tmpdir();
  const ownDirs = [];
  const mk = (sub) => {
    const d = join(baseTmp, `th-${sub}-${randomUUID().slice(0, 8)}`);
    mkdirSync(d, { recursive: true });
    ownDirs.push(d);
    return d;
  };
  const repoDir = join(mk('git'), 'repo'); mkdirSync(repoDir); git(repoDir, 'init', '--quiet', '-b', 'main');
  const homeSpec = 'game-client/tests/e2e/home/home.spec.ts';
  const kitchenSpec = 'game-client/tests/e2e/kitchen/kitchen.spec.ts';
  const bankSpec = 'game-client/tests/e2e/bank/bank.spec.ts';
  const unitHome = 'game-client/tests/unit/home/a.test.ts';
  const unitKitchen = 'game-client/tests/unit/kitchen/b.test.ts';
  const unitBank = 'game-client/tests/unit/bank/c.test.ts';
  writeFiles(repoDir, {
    [homeSpec]: '// home e2e\n', [kitchenSpec]: '// kitchen e2e\n', [bankSpec]: '// bank e2e\n',
    [unitHome]: '// home unit\n', [unitKitchen]: '// kitchen unit\n', [unitBank]: '// bank unit\n',
  });
  commitAll(repoDir, 'v1');

  const nodeDir = join(mk('nd'), 'repo'); mkdirSync(nodeDir); git(nodeDir, 'init', '--quiet', '-b', 'main');
  writeFiles(nodeDir, { 'tests/a.test.mjs': '// v1\n' });
  commitAll(nodeDir, 'v1');

  const adminToken = 'admin-' + randomUUID().replace(/-/g, '') + '-secret';
  const agentToken = 'agent-' + randomUUID().replace(/-/g, '') + '-secret';
  const svcDir = mk('svc');
  const svc = await start({
    dir: join(svcDir, 'service'),
    port: 0,
    adminToken,
    agents: { client: agentToken },
    repos: {
      xw: { path: repoDir, profile: 'xiaowang' },
      nd: { path: nodeDir, profile: 'node' },
    },
  });
  t.after(async () => {
    await svc.close();
    for (const d of ownDirs) {
      try { rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }); } catch { /* 临时夹具残留不阻塞结论 */ }
    }
  });
  const baseUrl = 'http://127.0.0.1:' + svc.server.address().port;
  const api = async (method, route, token, body) => {
    const res = await fetch(baseUrl + route, {
      method,
      headers: { authorization: 'Bearer ' + token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json();
    return { status: res.status, json };
  };
  const adminGet = (route) => api('GET', route, adminToken);
  const adminPost = (route, body) => api('POST', route, adminToken, body);

  // 1) --domains 过滤：服务端 400 拒绝非法域
  assert.equal((await adminPost('/v1/jobs', { repo: 'xw', branches: ['main'], tests: [homeSpec], domains: ['nope'] })).status, 400);

  const filtered = await adminPost('/v1/jobs', {
    repo: 'xw', branches: ['main'],
    tests: [homeSpec, kitchenSpec, bankSpec, unitHome, unitKitchen, unitBank, '@game-build', '@server-typecheck'],
    domains: ['home', 'boutique'],
  });
  assert.equal(filtered.status, 200, JSON.stringify(filtered.json));
  const unitFiles = filtered.json.units.flatMap((u) => (Array.isArray(u.files) && u.files.length ? u.files : [u.file]));
  assert.ok(unitFiles.includes(homeSpec) && unitFiles.includes(kitchenSpec));
  assert.ok(!unitFiles.includes(bankSpec) && !unitFiles.includes(unitBank));
  assert.ok(unitFiles.includes(unitHome) && unitFiles.includes(unitKitchen));
  assert.ok(unitFiles.includes('@game-build'));
  assert.ok(!unitFiles.includes('@server-typecheck'));

  // 2) 假 agent 跑完一个只含 2 条普通 E2E 的批，一条过一条败
  const sessionId = randomUUID();
  const sock = createSocket({ baseUrl, token: agentToken });
  t.after(() => sock.close());
  const agent = async (op, body = {}) => ({ status: 200, json: await sock.call(op, { sessionId, ...body }, { timeoutMs: 10000 }) });
  await agent('health', { cpuPercent: 5, busy: false, elevated: true, visualShards: true });

  const sourceBatch = await adminPost('/v1/jobs', { repo: 'xw', branches: ['main'], tests: [homeSpec, bankSpec] });
  assert.equal(sourceBatch.status, 200);
  const sourceId = sourceBatch.json.id;
  let guard = 0;
  for (;;) {
    const s = (await adminGet('/v1/jobs/' + sourceId)).json;
    if (['passed', 'failed'].includes(s.status) && s.counts.passed + s.counts.failed === s.total) break;
    assert.ok(guard++ < 40, 'batch did not settle');
    const pulled = await agent('pull');
    const offer = pulled.json.offer;
    if (!offer) { await new Promise((r) => setTimeout(r, 50)); continue; }
    const grant = { ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.token };
    assert.equal((await agent('accept', grant)).json.ok, true);
    await agent('started', { ...grant, pid: 4321 });
    const fail = offer.file === bankSpec;
    await agent('done', { ...grant, result: { code: fail ? 1 : 0, durationMs: 100, error: fail ? 'product fail' : null, failureKind: fail ? 'product' : null } });
  }
  const finishedSource = (await adminGet('/v1/jobs/' + sourceId)).json;
  assert.equal(finishedSource.status, 'failed');

  // retryFailedFrom 不带 domains：只重跑失败的 bankSpec
  const retryAll = await adminPost('/v1/jobs', { repo: 'xw', branches: ['main'], retryFailedFrom: sourceId });
  assert.equal(retryAll.status, 200, JSON.stringify(retryAll.json));
  const retryAllFiles = retryAll.json.units.flatMap((u) => u.files ?? [u.file]);
  assert.ok(retryAllFiles.includes(bankSpec) && !retryAllFiles.includes(homeSpec));

  // retryFailedFrom 带 --domains home：失败的是 bankSpec，不属于 home -> 400 不建空批
  const retryHome = await adminPost('/v1/jobs', { repo: 'xw', branches: ['main'], retryFailedFrom: sourceId, domains: ['home'] });
  assert.equal(retryHome.status, 400);

  // 全部通过批不可 retry -> 400
  const passingBatch = await adminPost('/v1/jobs', { repo: 'nd', branches: ['main'], tests: ['tests/a.test.mjs'] });
  const passingId = passingBatch.json.id;
  let passGuard = 0;
  for (;;) {
    const s = (await adminGet('/v1/jobs/' + passingId)).json;
    if (s.status === 'passed') break;
    assert.ok(passGuard++ < 40);
    const offer = (await agent('pull')).json.offer;
    if (!offer) { await new Promise((r) => setTimeout(r, 50)); continue; }
    const grant = { ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.token };
    await agent('accept', grant);
    await agent('started', { ...grant, pid: 4322 });
    await agent('done', { ...grant, result: { code: 0, durationMs: 60, error: null, failureKind: null } });
  }

  // 3) result dryRun 与 domains（node profile 用 selectOther，按改动文件筛选原选择器）
  writeFiles(nodeDir, { 'tests/a.test.mjs': '// v2\n' });
  commitAll(nodeDir, 'v2');
  const beforeList = (await adminGet('/v1/jobs')).json.length;

  const dry = await adminPost('/v1/jobs/' + passingId + '/result', { dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.json));
  assert.equal(dry.json.dryRun, true);
  assert.equal(dry.json.increments.length, 1);
  const dryRow = dry.json.increments[0];
  assert.equal(dryRow.jobId, null);
  assert.equal(dryRow.dryRun, true);
  assert.ok(dryRow.plannedJobId);
  assert.deepEqual(dryRow.tests, ['tests/a.test.mjs']);
  assert.equal((await adminGet('/v1/jobs')).json.length, beforeList, 'dryRun must not create any batch');

  // dryRun 多次调用结果一致且仍不建单；与真实 result 交错也互不干扰
  const dry2 = await adminPost('/v1/jobs/' + passingId + '/result', { dryRun: true });
  assert.equal(dry2.json.increments[0].plannedJobId, dryRow.plannedJobId);
  const real = await adminPost('/v1/jobs/' + passingId + '/result', {});
  assert.equal(real.status, 200);
  assert.equal(real.json.increments[0].jobId, dryRow.plannedJobId);
  assert.equal((await adminGet('/v1/jobs')).json.length, beforeList + 1);

  // dryRun 重复调用同一个已建增量：已有子批时不应报 id conflict
  const dryAfterReal = await adminPost('/v1/jobs/' + passingId + '/result', { dryRun: true });
  assert.equal(dryAfterReal.status, 200, JSON.stringify(dryAfterReal.json));
  assert.equal(dryAfterReal.json.increments[0].review, null, JSON.stringify(dryAfterReal.json.increments[0]));

  // result 的未知字段仍拒绝
  assert.equal((await adminPost('/v1/jobs/' + passingId + '/result', { foo: 1 })).status, 400);
});

test('HTTP POST /v1/jobs accepts visualShards keys for spec paths longer than 64 chars and caps keys at 512', async (t) => {
  const root = initRepo(t);
  const longSpec = 'game-client/tests/e2e/kitchen/home.dynamic-visual-kitchen.spec.ts';
  assert.ok(longSpec.length > 64, `fixture spec path must exceed 64 chars (got ${longSpec.length})`);
  const scenario = { id: 'fixture.longpath', domain: 'home', dependencies: ['game-client/tests/dynamic-visual/fixtureScenario.ts'] };
  const entries = Array.from({ length: 4 }, (_, index) => ({
    scenario,
    case: { id: `case-${index}`, dependencies: [longSpec], timeline: { kind: 'fixed-phase', minFrames: 1 } },
    caseKey: `case-${index}`,
  }));
  const runners = [{ file: longSpec, kind: 'e2e', runner: 'lab', scenarios: [scenario.id], shardCount: 2 }];
  const { manifest } = buildCaseManifest({
    runners, entries, sources: [scenario.dependencies[0]],
    read: () => 'source-v1', generator: 'longpath-fixture',
  });
  writeFiles(root, {
    [MANIFEST_PATH]: serializeCaseManifest(manifest),
    [scenario.dependencies[0]]: 'source-v1',
    [longSpec]: '// dynamic spec fixture\n',
  });
  commitAll(root, 'long visual spec fixture');

  const adminToken = 'admin-' + randomUUID().replace(/-/g, '') + '-secret';
  const agentToken = 'agent-' + randomUUID().replace(/-/g, '') + '-secret';
  const svc = await start({
    dir: join(tempDir(t, 'th-long-vis-svc-'), 'service'),
    port: 0,
    adminToken,
    agents: { client: agentToken },
    repos: { xw: { path: root, profile: 'xiaowang' } },
  });
  t.after(async () => { await svc.close(); });
  const baseUrl = 'http://127.0.0.1:' + svc.server.address().port;
  const post = async (body) => {
    const r = await fetch(baseUrl + '/v1/jobs', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'xw', branches: ['main'], warmServer: false, ...body }),
    });
    return { status: r.status, json: await r.json() };
  };
  const ok = await post({ tests: [longSpec], visualShards: { [longSpec]: [1] }, prefer: 'physical', retainVisualEvidence: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.units.length, 1);
  assert.equal(ok.json.units[0].visual?.index, 1);

  const tooLongKey = 'game-client/tests/e2e/' + 'a'.repeat(500) + '.spec.ts';
  assert.ok(tooLongKey.length > 512);
  const bad = await post({ tests: [longSpec], visualShards: { [tooLongKey]: [1] } });
  assert.equal(bad.status, 400);
});

test('runCli result --dry-run keeps increments in non-full output', async (t) => {
  const fakeSummary = { id: randomUUID(), status: 'failed', counts: { failed: 1 }, increments: [{ branch: 'b', base: 'a', head: 'c', changed: 1, jobId: null, review: null }] };
  let seenBody = null;
  const fetchImpl = async (_url, init) => {
    seenBody = JSON.parse(init.body);
    return new Response(JSON.stringify(fakeSummary), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const dir = tempDir(t, 'th-cli-dry-');
  const cfgPath = join(dir, 'cli.json');
  writeFiles(dir, { 'cli.json': JSON.stringify({ url: 'http://127.0.0.1:12345', adminToken: 'token-token-token' }) });
  let out = '', err = '';
  const code = await runCli(['result', fakeSummary.id, '--dry-run'], {
    env: { TESTHUB_CONFIG: cfgPath }, fetch: fetchImpl, stdout: (s) => { out += s; }, stderr: (s) => { err += s; },
  });
  assert.deepEqual(seenBody, { dryRun: true });
  assert.equal(code, 1, 'dryRun of failed source batch keeps source status exit code');
  assert.equal(err, '');
  const parsed = JSON.parse(out);
  assert.deepEqual(parsed.increments, fakeSummary.increments);
});

