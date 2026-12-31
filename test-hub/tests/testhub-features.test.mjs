import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { classifyGpuKind, normalizeGpuInfo, parseLspciGpuLine } from '../testagent/gpu-info.mjs';
import { HubEngine } from '../engine.mjs';
import { SchedulerLedger } from '../../tools/testing/scheduler-ledger.mjs';
import { runAgent } from '../testagent/agent.mjs';
import { createSocket } from '../socket.mjs';
import { start } from '../server.mjs';
import { createDeployStatusReader } from '../deploy-status.mjs';

const key = () => randomBytes(32).toString('hex');

const makeScope = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'th-features-'));
  const closers = [];
  t.after(async () => {
    for (const fn of [...closers].reverse()) { try { await fn(); } catch { /* ignore */ } }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  });
  return { dir, onClose: (fn) => closers.push(fn) };
};

async function waitFor(check, timeoutMs = 7000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await check();
    if (val) return val;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

test('GPU 型号分类（独显/集显/虚拟/未知）与清洗、Hub health 快照透传', async (t) => {
  assert.equal(classifyGpuKind('NVIDIA GeForce RTX 4070 SUPER'), 'discrete');
  assert.equal(classifyGpuKind('NVIDIA GeForce GTX 1660 Ti'), 'discrete');
  assert.equal(classifyGpuKind('Intel(R) UHD Graphics 770'), 'integrated');
  assert.equal(classifyGpuKind('Intel(R) Arc(TM) A770 Graphics'), 'discrete');
  assert.equal(classifyGpuKind('AMD Radeon RX 7900 XTX'), 'discrete');
  assert.equal(classifyGpuKind('AMD Radeon(TM) Graphics'), 'integrated');
  assert.equal(classifyGpuKind('Microsoft Basic Display Adapter'), 'virtual');
  assert.equal(classifyGpuKind('Red Hat Virtio 1.0 GPU'), 'virtual');
  assert.equal(classifyGpuKind('Unknown Vendor Display'), 'unknown');
  assert.equal(classifyGpuKind('OrayIddDriver Device'), 'virtual');
  assert.deepEqual(parseLspciGpuLine('00:03.0 VGA compatible controller: Amazon.com, Inc. Device 1111'), { model: 'Amazon.com, Inc. Device 1111', kind: 'virtual' });
  assert.deepEqual(parseLspciGpuLine('00:02.0 VGA compatible controller [0300]: Intel Corporation Alder Lake-P GT2 [UHD Graphics] [8086:46a6] (rev 0c)'), { model: 'Intel Corporation Alder Lake-P GT2 [UHD Graphics]', kind: 'integrated' });
  assert.deepEqual(parseLspciGpuLine('01:00.0 3D controller: NVIDIA Corporation GA102 [GeForce RTX 3090] [10de:2204] (rev a1)'), { model: 'NVIDIA Corporation GA102 [GeForce RTX 3090]', kind: 'discrete' });
  assert.equal(parseLspciGpuLine('00:00.0 Host bridge: Intel Corporation Device [8086:1234]'), null);

  const norm = normalizeGpuInfo({ model: '  NVIDIA\nGeForce\tRTX 4060  ', kind: 'bogus-kind' });
  assert.deepEqual(norm, { model: 'NVIDIA GeForce RTX 4060', kind: 'discrete' });
  assert.equal(normalizeGpuInfo({ model: '' }), null);
  assert.equal(normalizeGpuInfo(null), null);

  const { dir, onClose } = makeScope(t);
  const hub = new HubEngine({ dir });
  onClose(() => hub.close());
  const s1 = randomUUID();
  await hub.handle('pc-gpu', 'health', { sessionId: s1, cpuPercent: 12, cpus: 24, cpuModel: '  Intel(R)   Core(TM) i7-13700K  ', busy: false, gpu: { model: 'NVIDIA GeForce RTX 3080', kind: 'discrete' } });
  const n1 = hub.nodes().find((n) => n.machineId === 'pc-gpu');
  assert.equal(n1.cpus, 24);
  assert.equal(n1.cpuModel, 'Intel(R) Core(TM) i7-13700K');
  assert.deepEqual(n1.gpu, { model: 'NVIDIA GeForce RTX 3080', kind: 'discrete' });

  // 非法 gpu 结构不进入快照
  const s2 = randomUUID();
  await hub.handle('pc-bad', 'health', { sessionId: s2, cpuPercent: 5, cpus: 99999, busy: false, gpu: { model: 123 } });
  const n2 = hub.nodes().find((n) => n.machineId === 'pc-bad');
  assert.equal(n2.gpu, null);
  assert.equal(n2.cpus, null);
  assert.equal(n2.cpuModel, null);

  // pull 软窗口过滤：600s 长任务在 60s 窗口下不派发且不标 blocked，窗口放开后仍可正常派发
  // （独立 engine 避免同实例其他空闲机参与全局择优）
  const hubW = new HubEngine({ dir: join(dir, 'win-engine') });
  onClose(() => hubW.close());
  hubW.submit({ id: randomUUID(), repo: 'repo', items: [
    { branch: 'main', sha: 'a'.repeat(40), file: 'long.test.mjs', kind: 'node', seconds: 600 },
  ] });
  const s3 = randomUUID();
  await hubW.handle('pc-win', 'health', { sessionId: s3, cpuPercent: 5, cpus: 8, busy: false });
  const pSmall = await hubW.handle('pc-win', 'pull', { sessionId: s3, maxUnitSeconds: 60 });
  assert.equal(pSmall.offer, null, '窗口不够长任务时不派发');
  const longUnit = Object.values(hubW.ledger.state.units).find((u) => u.spec?.file === 'long.test.mjs');
  assert.equal(longUnit.state, 'pending', '被窗口跳过的任务仍为 pending，不标 blocked 也不预留');
  const pBig = await hubW.handle('pc-win', 'pull', { sessionId: s3 });
  assert.ok(pBig.offer, '不带窗口上限时可正常派发该长任务');
  assert.equal(pBig.offer.ledgerUnitId, longUnit.unitId);
});

test('runAgent 软分派窗口到期后不再拉取新任务并自行干净退出（无需外部 abort）', async (t) => {
  const { dir } = makeScope(t);
  let pullCount = 0;
  const rpc = {
    async call(op) {
      if (op === 'health') return { ok: true };
      if (op === 'pull') { pullCount += 1; return { ok: true, offers: [] }; }
      return { ok: true };
    },
    close() {},
  };
  const t0 = Date.now();
  await runAgent({ url: 'http://127.0.0.1:9876', token: key(), machineId: 'm-win', dir, repos: {} }, false, {
    rpc,
    scheduleWindowMs: 150,
    detectGpu: async () => null,
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 4000, `应在软窗口到期后几秒内干净退出（实际 ${elapsed}ms）`);
  const afterExpiry = pullCount;
  assert.ok(afterExpiry >= 1, '窗口内至少拉过一次');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(pullCount, afterExpiry, '退出后不再有任何 pull 调用');
});

test('Hub 端到端：备注写接口、GA 扩展参数校验、部署卡快照脱敏与 viewer /api/runs 鉴权', async (t) => {
  const scope = makeScope(t);
  const { dir, onClose } = scope;
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(repoDir, 'tests'), { recursive: true });
  for (const f of ['a.test.mjs', 'b.test.mjs', 'c.test.mjs']) writeFileSync(join(repoDir, f), `console.log('${f}');\n`);
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' }).toString();
  git('init', '-b', 'main');
  git('add', 'a.test.mjs', 'b.test.mjs', 'c.test.mjs');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'init');

  const adminToken = key(), physToken = key(), gaToken = key(), ghToken = 'ghp_' + key();
  const viewerBasic = 'Basic ' + Buffer.from('viewer:' + key()).toString('base64');
  mkdirSync(join(dir, 'svc'), { recursive: true });
  writeFileSync(join(dir, 'svc', 'viewer.sha256'), createHash('sha256').update(viewerBasic).digest('hex'));

  const deployCalls = [];
  const fakeFetch = async (url) => {
    deployCalls.push(String(url));
    if (String(url).includes('/actions/workflows/deploy-game.yml/runs')) {
      return new Response(JSON.stringify({
        workflow_runs: [{ id: 101, run_number: 7, status: 'completed', conclusion: 'success', created_at: '2026-12-25T10:00:00Z', updated_at: '2026-12-25T10:03:00Z', head_sha: 'a'.repeat(40), html_url: 'https://github.com/RockyLOMO/xiaowang/actions/runs/101' }],
      }), { status: 200, headers: { etag: '"dg1"' } });
    }
    if (String(url).includes('/actions/workflows/deploy-game-dev.yml/runs')) {
      return new Response(JSON.stringify({
        workflow_runs: [{ id: 102, run_number: 5, status: 'completed', conclusion: 'success', event: 'workflow_dispatch', head_branch: 'main', display_title: 'Deploy game dev (feat/test-target)', created_at: '2026-12-25T11:00:00Z', updated_at: '2026-12-25T11:04:00Z', head_sha: 'b'.repeat(40), html_url: 'https://github.com/RockyLOMO/xiaowang/actions/runs/102' }],
      }), { status: 200, headers: { etag: '"dgd1"' } });
    }
    if (String(url).includes('/actions/workflows/deploy-test-hub.yml/runs')) {
      return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200, headers: { etag: '"other"' } });
  };
  const releaseUrls = [];
  const fakeReleaseFetch = async (url) => {
    releaseUrls.push(String(url));
    if (String(url).includes('4181')) {
      return new Response(JSON.stringify({ version: 'c'.repeat(40), appVersion: 'app-dev-1' }), { status: 200 });
    }
    return new Response(JSON.stringify({ version: 'a'.repeat(40), appVersion: 'app-prod-1' }), { status: 200 });
  };

  const svc = await start({
    dir: join(dir, 'svc'), port: 0, adminToken,
    agents: { 'pc-1': physToken, 'pc-2': gaToken },
    repos: { repo: { path: repoDir, profile: 'node' } },
    github: { weight: 0, owner: 'RockyLOMO', repo: 'xiaowang', token: ghToken, apiBase: 'https://api.github.test' },
  }, { fetchImpl: fakeFetch, gameReleaseFetchImpl: fakeReleaseFetch, gameDevReleaseFetchImpl: fakeReleaseFetch, statusCacheTtlMs: 0 });

  const base = 'http://127.0.0.1:' + svc.server.address().port;
  const agentSockets = [
    createSocket({ baseUrl: base, token: physToken }),
    createSocket({ baseUrl: base, token: gaToken }),
  ];
  onClose(async () => {
    for (const s of agentSockets) s.close();
    await svc.close();
  });

  const http = (method, path, token, body, extraHeaders = {}) => fetch(base + path, {
    method,
    headers: {
      ...(token ? { authorization: token.startsWith('Basic ') ? token : `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });

  // 机器心跳注册后再查询 /v1/nodes
  const initSidPhys = randomUUID(), initSidGa = randomUUID();
  const sockPhys = agentSockets[0], sockGa = agentSockets[1];
  await sockPhys.call('health', { sessionId: initSidPhys, cpuPercent: 5, cpus: 16, busy: false });
  await sockGa.call('health', { sessionId: initSidGa, cpuPercent: 8, cpus: 4, busy: false });

  // 1) 备注写接口鉴权与落盘
  assert.equal((await http('POST', '/v1/nodes/pc-1/remark', null, { remark: 'x' })).status, 401);
  assert.equal((await http('POST', '/v1/nodes/pc-1/remark', physToken, { remark: 'x' })).status, 401);
  assert.equal((await http('POST', '/v1/nodes/no-such-node/remark', adminToken, { remark: 'x' })).status, 404);
  assert.equal((await http('POST', '/v1/nodes/pc-1/remark', adminToken, { remark: 123 })).status, 400);
  const rLong = await http('POST', '/v1/nodes/pc-1/remark', adminToken, { remark: '  主力机\nA  ' + '字'.repeat(40) });
  assert.equal(rLong.status, 200);
  const rLongBody = await rLong.json();
  assert.ok(rLongBody.remark.length <= 32 && !rLongBody.remark.includes('\n'));
  assert.ok(JSON.parse(readFileSync(join(dir, 'svc', 'machine-remarks.json'), 'utf8'))['pc-1']);
  const nodesAfterRemark = await (await http('GET', '/v1/nodes', adminToken)).json();
  assert.equal(nodesAfterRemark.find((n) => n.machineId === 'pc-1').remark, rLongBody.remark);
  // 清空备注
  const rClear = await (await http('POST', '/v1/nodes/pc-1/remark', adminToken, { remark: '' })).json();
  assert.equal(rClear.remark, null);

  // 2) GA 设置参数校验（只保留 weight + 公开仓目标字段，旧 WSS 字段一律拒绝）
  assert.equal((await http('POST', '/v1/ga-config', adminToken, { maxConcurrentJobs: 5 })).status, 400);
  assert.equal((await http('POST', '/v1/ga-config', adminToken, { slots: ['pc-2'] })).status, 400);
  assert.equal((await http('POST', '/v1/ga-config', adminToken, { enabled: true })).status, 400);
  assert.equal((await http('POST', '/v1/ga-config', adminToken, { weight: -1 })).status, 400);
  assert.equal((await http('POST', '/v1/ga-config', adminToken, { weight: 1.5 })).status, 400);
  assert.equal((await http('POST', '/v1/ga-config', adminToken, { repo: 'bad..name' })).status, 400);
  assert.equal((await http('POST', '/v1/ga-config', gaToken, { weight: 10 })).status, 401);

  const goodGa = await (await http('POST', '/v1/ga-config', adminToken, {
    weight: 80, repo: 'edge-node-kit', workflowId: 'test.yml', ref: 'main',
  })).json();
  assert.equal(goodGa.config.weight, 80);
  assert.equal(goodGa.config.repo, 'edge-node-kit');
  assert.equal(goodGa.config.workflowId, 'test.yml');
  assert.equal(goodGa.config.ref, 'main');
  assert.ok(!('slots' in goodGa.config) && !('enabled' in goodGa.config));
  assert.ok(!JSON.stringify(goodGa).includes(ghToken), 'ga-config 响应不回显 token');
  // 未传字段保持当前值

  // 3) 真实执行三个单元：pc-1 一个 passed + 一个仍在 running，pc-2（GA）一个 failed
  const sidPhys = initSidPhys, sidGa = initSidGa;
  await sockPhys.call('health', { sessionId: sidPhys, cpuPercent: 5, cpus: 16, busy: false, gpu: { model: 'Intel UHD Graphics 770', kind: 'integrated' } });
  await sockGa.call('health', { sessionId: sidGa, cpuPercent: 8, cpus: 4, busy: false, gpu: { model: 'Red Hat Virtio GPU', kind: 'virtual' } });

  const submitBatch = async (file) => {
    const r = await http('POST', '/v1/jobs', adminToken, { id: randomUUID(), repo: 'repo', branches: ['main'], tests: [file] });
    const data = await r.json();
    assert.equal(r.status, 200, `submit failed ${r.status}: ${JSON.stringify(data)}`);
    return data;
  };
  const setEnabled = async (id, enabled) => {
    assert.equal((await http('POST', `/v1/nodes/${id}/policy`, adminToken, { enabled })).status, 200);
  };
  // 初始只放行 pc-1，保证全局择优目标唯一
  await setEnabled('pc-2', false);
  await sockPhys.call('health', { sessionId: sidPhys, cpuPercent: 5, cpus: 16, busy: false, gpu: { model: 'Intel UHD Graphics 770', kind: 'integrated' } });

  await submitBatch('a.test.mjs');

  const pullAndAccept = async (sock, sid, healthBody) => {
    for (let i = 0; i < 25; i++) {
      await sock.call('health', healthBody);
      const { offer } = await sock.call('pull', { sessionId: sid });
      if (offer) {
        const grant = { sessionId: sid, ledgerUnitId: offer.ledgerUnitId, token: offer.token, attempt: offer.attempt, epoch: offer.epoch };
        await sock.call('accept', grant);
        await sock.call('started', { ...grant, pid: 4242 });
        return grant;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('no offer available');
  };

  const grantRunningA = await pullAndAccept(sockPhys, sidPhys, { sessionId: sidPhys, cpuPercent: 5, cpus: 16, busy: false, gpu: { model: 'Intel UHD Graphics 770', kind: 'integrated' } });

  // 切换为只放行 pc-2，pc-2 拉取单元 B 并跑成 failed（pc-1 已领 A 不受影响）
  await setEnabled('pc-2', true);
  await setEnabled('pc-1', false);
  await submitBatch('b.test.mjs');
  const grantFailed = await pullAndAccept(sockGa, sidGa, { sessionId: sidGa, cpuPercent: 8, cpus: 4, busy: false, gpu: { model: 'Red Hat Virtio GPU', kind: 'virtual' } });
  assert.notEqual(grantFailed.ledgerUnitId, grantRunningA.ledgerUnitId);
  await sockGa.call('done', { ...grantFailed, result: { code: 1, durationMs: 3400, error: 'assert-fail-boom-99', failureKind: 'product', progress: { total: 10, passed: 9, failed: 1, skipped: 0 } } });

  // 切回只放行 pc-1：pc-1 完成 A 为 passed，再领 C 保持在跑验证 live 合并
  await setEnabled('pc-1', true);
  await setEnabled('pc-2', false);
  await sockPhys.call('done', { ...grantRunningA, result: { code: 0, durationMs: 1250, error: null, progress: { total: 8, passed: 8, failed: 0, skipped: 0 } } });
  await sockPhys.call('health', { sessionId: sidPhys, cpuPercent: 5, cpus: 16, busy: false, gpu: { model: 'Intel UHD Graphics 770', kind: 'integrated' } });

  await submitBatch('c.test.mjs');
  const grantLive = await pullAndAccept(sockPhys, sidPhys, { sessionId: sidPhys, cpuPercent: 5, cpus: 16, busy: false, gpu: { model: 'Intel UHD Graphics 770', kind: 'integrated' } });
  assert.ok(grantLive.ledgerUnitId);

  const allRuns = await waitFor(async () => {
    const r = await (await http('GET', '/v1/runs?limit=50', adminToken)).json();
    const terminal = r.items.filter((it) => !it.live);
    return terminal.length >= 2 ? r : null;
  }, 8000, 'unit_runs recorded 2 terminal units');

  assert.ok(!JSON.stringify(allRuns).includes(ghToken));
  const byPc = allRuns.items.filter((it) => it.machineId === 'pc-1');
  assert.ok(byPc.some((it) => it.status === 'passed' && it.live === false && it.passedCount === 8));
  const gaItem = allRuns.items.find((it) => it.machineId === 'pc-2' && !it.live);
  assert.ok(gaItem, '第二台物理机结果同样进入统一结构');
  assert.equal(gaItem.machineKind, 'physical');
  assert.equal(gaItem.status, 'failed');
  assert.equal(gaItem.failedCount, 1);
  assert.ok(String(gaItem.error).includes('assert-fail-boom-99'));

  // 按机器、机器类别、状态、关键字组合过滤
  const qPcOnly = await (await http('GET', '/v1/runs?machine=pc-1&status=__active', adminToken)).json();
  assert.ok(qPcOnly.items.some((it) => it.live === true && it.unitId === grantLive.ledgerUnitId), '正在运行的单元可通过 __active 查到');

  const qGaKind = await (await http('GET', '/v1/runs?machineKind=ga', adminToken)).json();
  assert.ok(qGaKind.items.every((it) => it.machineKind === 'ga') && !qGaKind.items.some((it) => it.machineId === 'pc-2'));

  const qErr = await (await http('GET', '/v1/runs?q=assert-fail-boom', adminToken)).json();
  assert.equal(qErr.items.length, 1);
  assert.equal(qErr.items[0].machineId, 'pc-2');

  // viewer /api/runs 鉴权：Basic viewer 可用，匿名 401，POST 405
  const vRuns = await http('GET', '/api/runs?machine=pc-2', viewerBasic);
  assert.equal(vRuns.status, 200);
  const vRunsBody = await vRuns.json();
  assert.ok(vRunsBody.items.length >= 1 && vRunsBody.items.every((it) => it.machineId === 'pc-2'));
  assert.equal((await http('GET', '/api/runs', null)).status, 401);
  assert.equal((await http('POST', '/api/runs', viewerBasic, {})).status, 405);

  // /api/status 带 GPU、deployments、gameRelease、gameDevRelease、hubInfo，且不含 token
  // deploy/release 读取器均为懒刷新（首次 getSnapshot 同步返回旧快照并在后台拉取），测试关闭 /api/status 短缓存后按条件轮询等真实数据就绪
  let vStatus = null;
  await waitFor(async () => {
    vStatus = await (await http('GET', '/api/status', viewerBasic)).json();
    const gd = vStatus.deployments && Array.isArray(vStatus.deployments.items)
      ? vStatus.deployments.items.find((it) => it && it.key === 'game-server-dev')
      : null;
    return Boolean(
      gd && gd.conclusion === 'success'
      && vStatus.gameDevRelease && vStatus.gameDevRelease.version === 'c'.repeat(40)
      && vStatus.gameRelease && vStatus.gameRelease.version === 'a'.repeat(40),
    );
  }, 5000, 'deploy-status and release lazy snapshots refreshed');
  const pcStatus = vStatus.nodes.find((n) => n.machineId === 'pc-1');
  assert.equal(pcStatus.gpu.model, 'Intel UHD Graphics 770');
  const gaStatus = vStatus.nodes.find((n) => n.machineId === 'pc-2');
  assert.equal(gaStatus.gpu.kind, 'virtual');
  assert.ok(vStatus.deployments && Array.isArray(vStatus.deployments.items));
  const gItem = vStatus.deployments.items.find((it) => it.key === 'game-server');
  if (gItem && vStatus.deployments.configured) {
    // 后台拉取异步完成，等下一轮或校验字段结构合法
    assert.ok(['completed', 'in_progress', 'none', 'unknown'].includes(gItem.status));
  }
  const gdItem = vStatus.deployments.items.find((it) => it.key === 'game-server-dev');
  assert.ok(gdItem, 'deployments.items 必须包含 game-server-dev');
  assert.equal(gdItem.workflowId, 'deploy-game-dev.yml');
  if (vStatus.deployments.configured) {
    assert.equal(gdItem.conclusion, 'success');
    assert.equal(gdItem.runNumber, 5);
    assert.equal(gdItem.branch, 'feat/test-target');
    assert.equal(gdItem.headBranch, 'main');
    assert.equal(gdItem.event, 'workflow_dispatch');
    assert.ok(gdItem.lastSuccess && gdItem.lastSuccess.headSha === 'b'.repeat(40));
    assert.equal(gdItem.lastSuccess.branch, 'feat/test-target');
  }
  assert.equal(vStatus.gameDevRelease.version, 'c'.repeat(40));
  assert.equal(vStatus.gameDevRelease.appVersion, 'app-dev-1');
  assert.equal(vStatus.gameRelease.version, 'a'.repeat(40));
  assert.ok(releaseUrls.includes('http://127.0.0.1:4181/release.json'), 'gameDevRelease 默认探测 4181 release.json');
  assert.ok(releaseUrls.includes('http://127.0.0.1:4180/release.json'), 'gameRelease 默认探测 4180 release.json');
  assert.ok(vStatus.hubInfo && typeof vStatus.hubInfo.startedAt === 'string');
  assert.ok(!JSON.stringify(vStatus).includes(ghToken), '部署卡快照绝不包含 GitHub token');

  // 备注弹框改物理机策略与标签接口也可被 admin 正常调用（供弹框回归）
  const polR = await http('POST', '/v1/nodes/pc-1/policy', adminToken, { enabled: true, delivery: 'auto' });
  assert.equal(polR.status, 200);
  const labR = await http('POST', '/v1/nodes/pc-1/labels', adminToken, { add: ['gpu-test-lab'] });
  assert.equal(labR.status, 200);
});

test('deploy-status reader：TTL 缓存、304 ETag、错误退避与 token 脱敏', async () => {
  let calls = 0;
  let mode = 'ok';
  const token = 'gh-secret-' + key();
  const fetchImpl = async (url, opts) => {
    calls += 1;
    assert.equal(opts.headers.authorization, `Bearer ${token}`);
    if (mode === '401') return new Response('unauthorized', { status: 401 });
    if (opts.headers['if-none-match'] === '"v1"') return new Response(null, { status: 304 });
    return new Response(JSON.stringify({
      workflow_runs: [{
        id: 55, run_number: 3, status: 'completed', conclusion: 'success',
        created_at: '2026-12-25T08:00:00Z', updated_at: '2026-12-25T08:05:00Z', head_sha: 'b'.repeat(40),
        html_url: 'https://github.com/RockyLOMO/xiaowang/actions/runs/55', display_title: 'Deploy game',
      }],
    }), { status: 200, headers: { etag: '"v1"' } });
  };

  let now = 100_000;
  const reader = createDeployStatusReader({
    config: () => ({ token, owner: 'RockyLOMO', repo: 'xiaowang', apiBase: 'https://api.github.test' }),
    fetchImpl, ttlMs: 60_000, nowImpl: () => now,
  });
  await reader.refresh();
  assert.equal(calls, 3);
  let snap = reader.getSnapshot();
  assert.equal(snap.ok, true);
  assert.equal(snap.items.length, 3);
  assert.equal(snap.items.find((i) => i.key === 'game-server').conclusion, 'success');
  assert.equal(snap.items.find((i) => i.key === 'game-server-dev').status, 'completed');
  assert.equal(snap.items.find((i) => i.key === 'test-hub').status, 'completed');
  reader.getSnapshot();
  reader.getSnapshot();
  assert.equal(calls, 3, 'TTL 内重复 getSnapshot 不重复打 GitHub API');

  now += 61_000;
  reader.getSnapshot();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls, 6, 'TTL 到期懒刷新一次');
  // 304 也应推进 fetchedAt 且不丢 item
  assert.equal(reader.getSnapshot().items.find((i) => i.key === 'game-server').headSha, 'b'.repeat(40));

  now += 61_000;
  mode = '401';
  await reader.refresh();
  snap = reader.getSnapshot();
  assert.equal(snap.stale, true);
  assert.equal(snap.errorCode, 'HTTP_401');
  assert.ok(!JSON.stringify(snap).includes(token));
});
