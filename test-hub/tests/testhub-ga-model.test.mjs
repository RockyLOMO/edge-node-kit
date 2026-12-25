import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../server.mjs';
import { createSocket } from '../socket.mjs';
import { viewer } from '../viewer.mjs';
import { runCli } from '../cli.mjs';

const key = () => randomBytes(24).toString('hex');

test('physical vs GA unified model, GA concurrency offers, policy/ga-config params and GA runs viewer payload', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ga-model-'));
  const repoDir = join(dir, 'repo');
  mkdirSync(join(repoDir, 'tests'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
  git('init', '-b', 'main');
  for (const name of ['a.test.mjs', 'b.test.mjs', 'c.test.mjs']) writeFileSync(join(repoDir, 'tests', name), `console.log('${name}');\n`);
  git('add', 'tests');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'init');

  const adminToken = key(), physToken = key(), gaToken = key(), ghApiToken = key();
  const viewerAuth = 'Basic ' + Buffer.from('viewer:' + key()).toString('base64');
  writeFileSync(join(dir, 'viewer.sha256'), createHash('sha256').update(viewerAuth).digest('hex'));
  writeFileSync(join(dir, 'machine-remarks.json'), JSON.stringify({ 'pc-1': '主力机一号' }));

  const fakeRunsPayload = {
    total_count: 2,
    workflow_runs: [
      {
        id: 7001, run_number: 1, run_attempt: 1, display_title: 'TestHub GA gh-01', name: 'TestHub Cloud Agent',
        status: 'in_progress', conclusion: null, event: 'workflow_dispatch', head_branch: 'main', head_sha: 'a'.repeat(40),
        created_at: new Date(Date.now() - 30_000).toISOString(), updated_at: new Date().toISOString(),
        html_url: 'https://github.com/RockyLOMO/testhub-runner/actions/runs/7001',
      },
      {
        id: 7000, run_number: 2, run_attempt: 1, display_title: 'TestHub GA gh-02', name: 'TestHub Cloud Agent',
        status: 'completed', conclusion: 'failure', event: 'workflow_dispatch', head_branch: 'main', head_sha: 'b'.repeat(40),
        created_at: new Date(Date.now() - 600_000).toISOString(), updated_at: new Date(Date.now() - 300_000).toISOString(),
        html_url: 'https://github.com/RockyLOMO/testhub-runner/actions/runs/7000',
      },
    ],
  };
  const seenFetchUrls = [];
  const fakeFetch = async (url, opts = {}) => {
    seenFetchUrls.push(String(url));
    assert.ok(!String(url).includes('status='), 'never pass unsupported status query to GitHub');
    assert.equal(opts.headers?.authorization, 'Bearer ' + ghApiToken);
    return new Response(JSON.stringify(fakeRunsPayload), { status: 200, headers: { etag: '"e1"' } });
  };

  const svc = await start({
    dir, port: 0, adminToken,
    agents: { 'pc-1': physToken, 'gh-01': gaToken },
    remarks: { 'pc-1': '不应盖过文件备注', 'gh-01': '云端一号槽' },
    repos: { repo: { path: repoDir, profile: 'node' } },
    github: {
      enabled: false, owner: 'RockyLOMO', repo: 'testhub-runner', workflowId: 'testhub-agent.yml', ref: 'main',
      slots: ['gh-01', 'gh-02', 'gh-03'], maxConcurrentRuns: 2, runnerConcurrency: 2, token: ghApiToken,
    },
  }, { fetchImpl: fakeFetch });
  t.after(async () => { await svc.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const baseUrl = 'http://127.0.0.1:' + svc.server.address().port;
  const adminGet = async (p) => { const r = await fetch(baseUrl + p, { headers: { authorization: 'Bearer ' + adminToken } }); assert.equal(r.status, 200); return r.json(); };
  const adminPost = async (p, body) => { const r = await fetch(baseUrl + p, { method: 'POST', headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return r; };

  const physSock = createSocket({ baseUrl, token: physToken });
  const gaSock = createSocket({ baseUrl, token: gaToken });
  t.after(() => { physSock.close(); gaSock.close(); });
  const sp = randomUUID(), sg = randomUUID();
  await physSock.call('health', { sessionId: sp, cpuPercent: 4, busy: false, labels: [] });
  await gaSock.call('health', { sessionId: sg, cpuPercent: 5, busy: false, labels: ['gh-runner'] });

  // 1) Unified kind / remark / transport / GA subtype slots
  const nodes = await adminGet('/v1/nodes');
  const nPhys = nodes.find((n) => n.machineId === 'pc-1');
  const nGa = nodes.find((n) => n.machineId === 'gh-01');
  assert.equal(nPhys.machineKind, 'physical');
  assert.equal(nPhys.remark, '主力机一号', 'machine-remarks.json takes precedence over server.json remarks');
  assert.equal(nPhys.transport, 'socket.io');
  assert.equal(nGa.machineKind, 'ga');
  assert.equal(nGa.remark, '云端一号槽');
  assert.equal(nGa.transport, 'socket.io');
  assert.equal(nGa.targetSlots, 2);
  assert.equal(nGa.runnerConcurrency, 2);

  // 2) Real submission of 3 node tests pinned to gh-runner label
  const jobId = randomUUID();
  const sub = await adminPost('/v1/jobs', {
    id: jobId, repo: 'repo', branches: ['main'], cloudEligible: true, requireLabels: ['gh-runner'],
    tests: ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs'],
  });
  assert.equal(sub.status, 200, await sub.text());

  // Physical machine must not receive labelled cloud units and units stay pending (never machine-not-allowed blocked)
  const physPull = await physSock.call('pull', { sessionId: sp });
  assert.equal(physPull.offer, null);

  // GA with runnerConcurrency=2 gets 2 offers with sharedLease:true in one pull
  const gaPull1 = await gaSock.call('pull', { sessionId: sg });
  assert.ok(Array.isArray(gaPull1.offers), 'offers array expected: ' + JSON.stringify(gaPull1));
  assert.equal(gaPull1.offers.length, 2);
  assert.ok(gaPull1.offers.every((o) => o.sharedLease === true));

  // Accept + started both -> ledger running=2 -> GA free slots 0
  for (const offer of gaPull1.offers) {
    const g = { sessionId: sg, ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.token };
    assert.equal((await gaSock.call('accept', g)).ok, true);
    assert.equal((await gaSock.call('started', { ...g, pid: 1000 + offer.ledgerUnitId.charCodeAt(0) })).ok, true);
  }
  await gaSock.call('health', { sessionId: sg, cpuPercent: 20, busy: true, labels: ['gh-runner'] });
  const gaPull2 = await gaSock.call('pull', { sessionId: sg });
  const countOffers = (d) => Array.isArray(d.offers) ? d.offers.length : (d.offer ? 1 : 0);
  assert.equal(countOffers(gaPull2), 0, 'no additional offer when GA running == runnerConcurrency (2)');

  // Per-node policy override raises GA concurrency to 4 -> 3rd pending unit gets offered
  const polRes = await adminPost('/v1/nodes/gh-01/policy', { runnerConcurrency: 4 });
  assert.equal(polRes.status, 200);
  const pol = await polRes.json();
  assert.equal(pol.runnerConcurrency, 4);
  await gaSock.call('health', { sessionId: sg, cpuPercent: 20, busy: true, labels: ['gh-runner'] });
  const gaPull3 = await gaSock.call('pull', { sessionId: sg });
  assert.equal(countOffers(gaPull3), 1, 'raising GA concurrency to 4 offers the remaining 3rd unit');

  const clearPol = await (await adminPost('/v1/nodes/gh-01/policy', { runnerConcurrency: null })).json();
  assert.ok(!Object.hasOwn(clearPol, 'runnerConcurrency'), 'clearing per-node override removes key from policy JSON');

  const summ = await adminGet('/v1/jobs/' + jobId);
  assert.ok(!summ.units.some((u) => u.state === 'blocked'), 'no permanently blocked units');

  // 3) ga-config API and CLI (read-only on dashboard, editable via admin CLI/API)
  const gc1 = await adminGet('/v1/ga-config');
  assert.equal(gc1.config.runnerConcurrency, 2);
  assert.ok(!JSON.stringify(gc1).includes(ghApiToken), 'never expose GitHub token');
  const cliCfgPath = join(dir, 'cli.json');
  writeFileSync(cliCfgPath, JSON.stringify({ url: baseUrl, adminToken }));
  let cliOut = '';
  const code = await runCli(['ga-config', '--runner-concurrency', '3', '--max-concurrent-runs', '4'], {
    env: { ...process.env, TESTHUB_CONFIG: cliCfgPath }, stdout: (s) => { cliOut += s; }, stderr: () => {},
  });
  assert.equal(code, 0);
  assert.ok(cliOut.includes('runnerConcurrency'));
  const gc2 = await adminGet('/v1/ga-config');
  assert.equal(gc2.config.runnerConcurrency, 3);
  assert.equal(gc2.config.maxConcurrentRuns, 4);

  const unauth = await fetch(baseUrl + '/v1/ga-config', { method: 'POST', headers: { authorization: 'Bearer ' + gaToken, 'content-type': 'application/json' }, body: '{"runnerConcurrency":2}' });
  assert.equal(unauth.status, 401);
  assert.equal((await fetch(baseUrl + '/api/status', { method: 'POST', headers: { authorization: viewerAuth } })).status, 405);

  // 4) GA runs read model + shared payload across admin /v1/viewer-status, public /api/status, and local viewer.mjs
  await adminGet('/v1/viewer-status'); // triggers lazy background refresh
  for (let i = 0; i < 40; i += 1) {
    const s = await adminGet('/v1/viewer-status');
    if (s.githubRuns?.fetchedAt) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const vs = await adminGet('/v1/viewer-status');
  assert.equal(vs.githubRuns.active.length, 1);
  assert.equal(vs.githubRuns.active[0].slot, 'gh-01');
  assert.equal(vs.githubRuns.active[0].status, 'in_progress');
  assert.equal(vs.githubRuns.completed.length, 1);
  assert.equal(vs.githubRuns.completed[0].conclusion, 'failure');
  assert.ok(!JSON.stringify(vs).includes(ghApiToken));
  assert.ok(seenFetchUrls.some((u) => u.includes('/actions/workflows/testhub-agent.yml/runs')));
  assert.ok(seenFetchUrls.every((u) => u.includes('/actions/workflows/')), 'GitHub 查询只走 actions/workflows 只读接口（GA runs 与部署卡 runs）');

  const pubStatus = await (await fetch(baseUrl + '/api/status', { headers: { authorization: viewerAuth } })).json();
  const stripVolatile = (arr) => arr.map(({ snapshotAgeMs, ...rest }) => rest);
  assert.deepEqual(stripVolatile(pubStatus.nodes), stripVolatile(vs.nodes));
  assert.deepEqual(pubStatus.githubRuns, vs.githubRuns);

  const localViewer = viewer({ base: baseUrl, token: adminToken });
  await new Promise((r) => localViewer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { localViewer.closeAllConnections?.(); localViewer.close(r); }));
  const lp = localViewer.address().port;
  const localRes = await fetch(`http://127.0.0.1:${lp}/api/status`, { headers: { Host: `127.0.0.1:${lp}` } });
  assert.equal(localRes.status, 200);
  const localBody = await localRes.json();
  assert.ok(localBody.githubRuns && localBody.github && Array.isArray(localBody.nodes));
  assert.equal(localBody.nodes.find((n) => n.machineId === 'gh-01').machineKind, 'ga');
});
