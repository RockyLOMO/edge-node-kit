import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isFpsGpuTestFile, isFpsGpuUnit, mergeMachineCpuBudget, validateMachineCpuBudgetPatch } from '../gpu-perf.mjs';
import { HubEngine } from '../engine.mjs';
import { HubHistory } from '../history.mjs';
import { createSocket } from '../socket.mjs';
import { start } from '../server.mjs';

const key = () => randomBytes(32).toString('hex');
const SHA = 'a'.repeat(40);

const makeScope = (t, prefix = 'th-ub-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const closers = [];
  t.after(async () => {
    for (const fn of [...closers].reverse()) { try { await fn(); } catch { /* ignore */ } }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  });
  return { dir, onClose: (fn) => closers.push(fn) };
};

test('FPS 测试文件识别与按机 CPU 预算补丁校验/合并', () => {
  assert.equal(isFpsGpuTestFile('game-client/tests/e2e/supermarket.drag-performance.spec.ts'), true);
  assert.equal(isFpsGpuTestFile('game-client\\tests\\e2e\\45-plan43-town-performance.spec.ts'), true);
  assert.equal(isFpsGpuTestFile('game-client/tests/e2e/foo-fps.spec.ts'), true);
  assert.equal(isFpsGpuTestFile('tests/fps-test.test.mjs'), true);
  assert.equal(isFpsGpuTestFile('game-client/tests/unit/core/doc43Performance.test.ts'), false, '纯 CPU 路线图基准单测不算 GPU 帧率测试');
  assert.equal(isFpsGpuTestFile('game-client/tests/e2e/gm-admin.spec.ts'), false);
  assert.equal(isFpsGpuUnit({ spec: { files: ['a/foo-fps.spec.ts'] } }), true);
  assert.equal(isFpsGpuUnit({ file: 'tests/unit/core/doc43Performance.test.ts' }), false);

  assert.equal(validateMachineCpuBudgetPatch(null), null);
  assert.deepEqual(validateMachineCpuBudgetPatch({ targetPercent: 50, maxInstances: 4 }), { targetPercent: 50, maxInstances: 4 });
  assert.deepEqual(validateMachineCpuBudgetPatch({ targetPercent: 100, hardCapPercent: 100, maxInstances: 16, minFreeMemMbPerInstance: 0 }), { targetPercent: 100, hardCapPercent: 100, maxInstances: 16, minFreeMemMbPerInstance: 0 });
  assert.throws(() => validateMachineCpuBudgetPatch({ targetPercent: 0 }));
  assert.throws(() => validateMachineCpuBudgetPatch({ hardCapPercent: 101 }));
  assert.throws(() => validateMachineCpuBudgetPatch({ maxInstances: 2.5 }));
  assert.throws(() => validateMachineCpuBudgetPatch({ unknownKey: 1 }));
  assert.throws(() => validateMachineCpuBudgetPatch([50]));

  const merged = mergeMachineCpuBudget({ targetPercent: 65, hardCapPercent: 70 }, { targetPercent: 45, maxInstances: 2 });
  assert.equal(merged.targetPercent, 45);
  assert.equal(merged.maxInstances, 2);
  assert.equal(merged.hardCapPercent, 70);
});

test('HubEngine：FPS 不派 GA/虚拟显卡节点、优先独显空闲物理机、独显忙时不饿死集显，且 cpuBudgetOf 按 machineId 生效', async (t) => {
  const { dir, onClose } = makeScope(t, 'th-fps-');
  const calls = [];
  const hub = new HubEngine({
    dir: join(dir, 'engine'),
    cpuBudgetOf: (mid) => {
      calls.push(mid);
      return { enabled: true, targetPercent: mid === 'pc-dgpu' ? 55 : 65, hardCapPercent: mid === 'pc-dgpu' ? 60 : 70, maxInstances: 3, deadbandPercent: 5, minExpandIntervalMs: 0, minFreeMemMbPerInstance: 1024 };
    },
  });
  onClose(() => hub.close());

  const health = async (mid, gpu, labels = []) => {
    const sid = randomUUID();
    await hub.handle(mid, 'health', { sessionId: sid, cpuPercent: 5, cpus: 16, busy: false, labels, ...(gpu ? { gpu } : {}) });
    sessions.set(mid, sid);
  };
  const sessions = new Map();
  await health('pc-dgpu', { model: 'NVIDIA GeForce RTX 4070', kind: 'discrete' }, ['multi-instance']);
  await health('pc-igpu', { model: 'Intel(R) UHD Graphics 770', kind: 'integrated' });
  await health('pc-virt', { model: 'Microsoft Basic Display Adapter', kind: 'virtual' });
  await health('gh-01', { model: 'Amazon.com, Inc. Device 1111', kind: 'virtual' }, ['gh-runner']);

  const fpsA = 'game-client/tests/e2e/supermarket.drag-performance.spec.ts';
  const fpsB = 'game-client/tests/e2e/45-plan43-town-performance.spec.ts';
  const fpsUnitStub = { spec: { files: [fpsA] } };
  assert.equal(hub.isFpsAllowedMachine(fpsUnitStub, 'pc-dgpu'), true);
  assert.equal(hub.isFpsAllowedMachine(fpsUnitStub, 'pc-igpu'), true);
  assert.equal(hub.isFpsAllowedMachine(fpsUnitStub, 'pc-virt'), false);
  assert.equal(hub.isFpsAllowedMachine(fpsUnitStub, 'gh-01'), false);
  assert.equal(hub.isFpsAllowedMachine(fpsUnitStub, 'ga-ci'), false);
  assert.equal(hub.isFpsAllowedMachine({ spec: { file: 'game-client/tests/unit/core/doc43Performance.test.ts' } }, 'gh-01'), true);

  // 1 个 FPS 任务：GA / 虚拟卡拉不到，空闲独显未被冷落前集显不抢
  hub.submit({ id: randomUUID(), repo: 'repo', items: [{ branch: 'main', sha: SHA, file: fpsA, kind: 'game-e2e', seconds: 30 }] });

  assert.equal((await hub.handle('gh-01', 'pull', { sessionId: sessions.get('gh-01') })).offer, null, 'FPS 不派 GA');
  assert.equal((await hub.handle('pc-virt', 'pull', { sessionId: sessions.get('pc-virt') })).offer, null, 'FPS 不派虚拟显卡机');
  assert.equal((await hub.handle('pc-igpu', 'pull', { sessionId: sessions.get('pc-igpu') })).offer, null, '独显空闲时集显不抢 FPS');
  const dOffer = await hub.handle('pc-dgpu', 'pull', { sessionId: sessions.get('pc-dgpu') });
  assert.ok(dOffer.offer, '独显物理机拉到 FPS');
  assert.ok(calls.includes('pc-dgpu'), 'pull/health 用 machineId 查询预算');

  // 独显高负载时，第二个 FPS 任务由空闲集显物理机兜底（不饿死）
  await hub.handle('pc-dgpu', 'health', { sessionId: sessions.get('pc-dgpu'), cpuPercent: 95, cpus: 16, busy: true, labels: ['multi-instance'], gpu: { model: 'NVIDIA GeForce RTX 4070', kind: 'discrete' } });
  hub.submit({ id: randomUUID(), repo: 'repo', items: [{ branch: 'main', sha: SHA, file: fpsB, kind: 'game-e2e', seconds: 30 }] });
  const iOffer = await hub.handle('pc-igpu', 'pull', { sessionId: sessions.get('pc-igpu') });
  assert.ok(iOffer.offer, '独显忙时集显物理机可兜底跑 FPS');
  assert.equal((await hub.handle('pc-virt', 'pull', { sessionId: sessions.get('pc-virt') })).offer, null);

  // 多实例机器的拉取单携带本机预算的 hardCapPercent（pc-dgpu 自定义 60，不是全局 70）
  const multiHub = new HubEngine({
    dir: join(dir, 'multi-engine'),
    cpuBudgetOf: (mid) => ({ enabled: true, targetPercent: 55, hardCapPercent: mid === 'pc-mi' ? 55 : 70, maxInstances: 3, deadbandPercent: 5, minExpandIntervalMs: 0, minFreeMemMbPerInstance: 1024 }),
  });
  onClose(() => multiHub.close());
  const sidMi = randomUUID();
  await multiHub.handle('pc-mi', 'health', { sessionId: sidMi, cpuPercent: 5, cpus: 16, busy: false, freeMemMb: 8192, labels: ['multi-instance'] });
  multiHub.submit({ id: randomUUID(), repo: 'repo', items: [
    { branch: 'main', sha: SHA, file: 'tests/a.test.mjs', kind: 'node', seconds: 10 },
    { branch: 'main', sha: SHA, file: 'tests/b.test.mjs', kind: 'node', seconds: 10 },
  ] });
  const p1 = await multiHub.handle('pc-mi', 'pull', { sessionId: sidMi });
  assert.equal(p1.offer?.sharedLease, true);
  assert.equal(p1.offer?.cpuHardCapPercent, 55, '多实例租约硬顶取该机 cpuBudgetOf 结果');
});

test('HubHistory：jobId 过滤、批次聚合与文件/错误关键字命中批次', (t) => {
  const { dir } = makeScope(t, 'th-hist-');
  const h = new HubHistory({ dir, ledger: { state: { units: {}, requests: {} }, closeRequest() {} } });
  t.after(() => h.close());
  h.recordUnitRuns([
    { runKey: 'r1', unitId: 'u1', jobId: 'b-phys-1', attempt: 1, machineId: 'pc-1', machineKind: 'physical', status: 'passed', kind: 'game-unit', file: 'a.test.ts', files: ['a.test.ts'], branch: 'main', sha: SHA, startedAt: 1000, finishedAt: 2000, durationMs: 900, externalUrl: null },
    { runKey: 'r2', unitId: 'u2', jobId: 'b-phys-1', attempt: 1, machineId: 'pc-1', machineKind: 'physical', status: 'failed', kind: 'game-unit', file: 'b.test.ts', files: ['b.test.ts'], branch: 'main', sha: SHA, startedAt: 1100, finishedAt: 2100, durationMs: 950, error: 'boom-special-xyz', externalUrl: null },
    { runKey: 'ghci:9001:101:a.test.ts', unitId: 'gh:a.test.ts', jobId: 'ghci:9001', attempt: 1, machineId: 'ga-ci', machineKind: 'ga', status: 'passed', kind: 'game-unit', file: 'a.test.ts', files: ['a.test.ts'], branch: 'main', sha: SHA, startedAt: 3000, finishedAt: 4000, durationMs: 900, externalUrl: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/9001/job/101' },
  ]);
  const byJob = h.queryUnitRuns({ jobId: 'b-phys-1', limit: 10, offset: 0 });
  assert.equal(byJob.total, 2);
  assert.equal(byJob.items.length, 2);
  const sums = h.queryUnitBatchSummaries().items;
  assert.equal(sums.length, 2);
  const ga = sums.find((s) => s.jobId === 'ghci:9001');
  assert.equal(ga.hasGa, 1);
  assert.equal(ga.total, 1);
  const phys = sums.find((s) => s.jobId === 'b-phys-1');
  assert.equal(phys.passed, 1);
  assert.equal(phys.failed, 1);
  assert.equal(phys.machines.length, 1);
  const hits = h.searchBatchIdsByKeyword('boom-special-xyz');
  assert.ok(hits.has('b-phys-1'));
  assert.ok(!hits.has('ghci:9001'));
});

test('Hub 端到端：按机器 cpuBudget 设置与隔离、workDir 上报、统一批次查询（物理+GA）与 viewer /api/batches 鉴权', async (t) => {
  const scope = makeScope(t);
  const { dir, onClose } = scope;
  const repoDir = join(dir, 'repo');
  mkdirSync(join(repoDir, 'tests'), { recursive: true });
  writeFileSync(join(repoDir, 'tests', 'a.test.mjs'), `console.log('a');\n`);
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' }).toString();
  git('init', '-b', 'main');
  git('add', 'tests/a.test.mjs');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'init');

  const adminToken = key(), token1 = key(), token2 = key();
  const viewerBasic = 'Basic ' + Buffer.from('viewer:' + key()).toString('base64');
  const svcDir = join(dir, 'svc');
  mkdirSync(svcDir, { recursive: true });
  writeFileSync(join(svcDir, 'viewer.sha256'), createHash('sha256').update(viewerBasic).digest('hex'));

  const svc = await start({
    dir: svcDir, port: 0, adminToken,
    agents: { 'pc-1': token1, 'pc-2': token2 },
    repos: { repo: { path: repoDir, profile: 'node' } },
    github: { weight: 0, owner: 'RockyLOMO', repo: 'edge-node-kit', token: 'ghp_' + key(), apiBase: 'https://api.github.test' },
  }, { fetchImpl: async () => new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 }) });

  const base = 'http://127.0.0.1:' + svc.server.address().port;
  const sock1 = createSocket({ baseUrl: base, token: token1 });
  const sock2 = createSocket({ baseUrl: base, token: token2 });
  onClose(async () => {
    sock1.close(); sock2.close();
    await svc.close();
  });

  const http = (method, path, token, body) => fetch(base + path, {
    method,
    headers: {
      ...(token ? { authorization: token.startsWith('Basic ') ? token : `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });

  await sock1.call('health', { sessionId: randomUUID(), cpuPercent: 5, cpus: 8, cpuModel: 'Intel(R) Core(TM) i7-1165G7', workDir: 'D:\\.runtime\\testhub\\work', busy: false });
  await sock2.call('health', { sessionId: randomUUID(), cpuPercent: 5, cpus: 16, cpuModel: 'AMD Ryzen 7 1700X', workDir: 'D:\\.runtime\\testhub\\work2', busy: false });

  const nodes0 = await (await http('GET', '/v1/nodes', adminToken)).json();
  const n1a = nodes0.find((n) => n.machineId === 'pc-1');
  const n2a = nodes0.find((n) => n.machineId === 'pc-2');
  assert.equal(n1a.workDir, 'D:\\.runtime\\testhub\\work');
  assert.equal(n2a.workDir, 'D:\\.runtime\\testhub\\work2');
  assert.equal(n1a.cpuBudget.targetPercent, 65);
  assert.equal(n1a.cpuBudgetCustom, null);

  // 按机器设置 CPU 预算：只影响 pc-1，不影响 pc-2
  const setR = await http('POST', '/v1/nodes/pc-1/policy', adminToken, { cpuBudget: { targetPercent: 48, maxInstances: 4 } });
  assert.equal(setR.status, 200);
  const nodes1 = await (await http('GET', '/v1/nodes', adminToken)).json();
  const n1b = nodes1.find((n) => n.machineId === 'pc-1');
  const n2b = nodes1.find((n) => n.machineId === 'pc-2');
  assert.equal(n1b.cpuBudget.targetPercent, 48);
  assert.equal(n1b.cpuBudget.maxInstances, 4);
  assert.equal(n1b.cpuBudget.hardCapPercent, 70);
  assert.deepEqual(n1b.cpuBudgetCustom, { targetPercent: 48, maxInstances: 4 });
  assert.equal(n2b.cpuBudget.targetPercent, 65);
  assert.equal(n2b.cpuBudget.maxInstances, 3);
  assert.equal(n2b.cpuBudgetCustom, null);

  // 增量补丁合并（只改 hardCapPercent，保留已存 targetPercent: 48）
  assert.equal((await http('POST', '/v1/nodes/pc-1/policy', adminToken, { cpuBudget: { hardCapPercent: 60 } })).status, 200);
  const n1c = (await (await http('GET', '/v1/nodes', adminToken)).json()).find((n) => n.machineId === 'pc-1');
  assert.equal(n1c.cpuBudget.targetPercent, 48);
  assert.equal(n1c.cpuBudget.hardCapPercent, 60);

  // 允许设置 CPU 100%、大实例数与 0 内存限制（无人工上限）
  assert.equal((await http('POST', '/v1/nodes/pc-1/policy', adminToken, { cpuBudget: { targetPercent: 100, hardCapPercent: 100, maxInstances: 16, minFreeMemMbPerInstance: 0 } })).status, 200);
  const n1Max = (await (await http('GET', '/v1/nodes', adminToken)).json()).find((n) => n.machineId === 'pc-1');
  assert.equal(n1Max.cpuBudget.targetPercent, 100);
  assert.equal(n1Max.cpuBudget.hardCapPercent, 100);
  assert.equal(n1Max.cpuBudget.maxInstances, 16);
  assert.equal(n1Max.cpuBudget.minFreeMemMbPerInstance, 0);

  // 非法预算拒绝且不清掉旧配置
  for (const bad of [
    { cpuBudget: { targetPercent: 0 } },
    { cpuBudget: { hardCapPercent: 101 } },
    { cpuBudget: { targetPercent: 65, hardCapPercent: 40 } },
    { cpuBudget: { bogus: 1 } },
    { cpuBudget: { maxInstances: 2.5 } },
  ]) {
    assert.equal((await http('POST', '/v1/nodes/pc-1/policy', adminToken, bad)).status, 400, `should reject ${JSON.stringify(bad)}`);
  }
  const n1Still = (await (await http('GET', '/v1/nodes', adminToken)).json()).find((n) => n.machineId === 'pc-1');
  assert.equal(n1Still.cpuBudget.targetPercent, 100);

  // 传 null 恢复默认
  assert.equal((await http('POST', '/v1/nodes/pc-1/policy', adminToken, { cpuBudget: null })).status, 200);
  const n1Reset = (await (await http('GET', '/v1/nodes', adminToken)).json()).find((n) => n.machineId === 'pc-1');
  assert.equal(n1Reset.cpuBudget.targetPercent, 65);
  assert.equal(n1Reset.cpuBudgetCustom, null);

  // 物理批次（含单任务）提交后立即进入统一批次
  const physJobId = randomUUID();
  const subR = await http('POST', '/v1/jobs', adminToken, { id: physJobId, repo: 'repo', branches: ['main'], tests: ['tests/a.test.mjs'] });
  assert.equal(subR.status, 200, JSON.stringify(await subR.clone().json()));

  // 往历史库种两条 GA 批次与一个历史物理批次（含唯一错误关键字，验证「测试执行记录搜索」并入批次搜索）
  const gaRunId = 99012345;
  const gaBatchId = `ghci:${gaRunId}`;
  const db = new DatabaseSync(join(svcDir, 'history.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const ins = db.prepare(`
      INSERT OR REPLACE INTO unit_runs
      (run_key, unit_id, job_id, attempt, machine_id, machine_kind, status, kind, file, files, branch, sha, started_at, finished_at, duration_ms, total_count, passed_count, failed_count, error, gpu_model, external_url)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'main', ?, ?, ?, 1500, ?, ?, ?, ?, NULL, ?)
    `);
    // 参数顺序：run_key, unit_id, job_id, machine_id, machine_kind, status, kind, file, files, sha, started_at, finished_at, total_count, passed_count, failed_count, error, external_url
    ins.run('ghci:ga1:501:a.test.ts', 'gh:a.test.ts', gaBatchId, 'ga-ci', 'ga', 'passed', 'game-unit', 'tests/unit/a.test.ts', JSON.stringify(['tests/unit/a.test.ts']), SHA, Date.now() - 60000, Date.now() - 30000, 3, 3, 0, null, `https://github.com/RockyLOMO/edge-node-kit/actions/runs/${gaRunId}/job/501`);
    ins.run('ghci:ga1:501:err.test.ts', 'gh:err.test.ts', gaBatchId, 'ga-ci', 'ga', 'failed', 'game-unit', 'tests/unit/unique-boom-case.test.ts', JSON.stringify(['tests/unit/unique-boom-case.test.ts']), SHA, Date.now() - 60000, Date.now() - 20000, 3, 1, 1, 'unique-boom-keyword-123 failed hard', `https://github.com/RockyLOMO/edge-node-kit/actions/runs/${gaRunId}/job/501`);
    ins.run('ghci:ga2:601:x.test.ts', 'gh:x.test.ts', 'ghci:99054321', 'ga-ci', 'ga', 'passed', 'game-unit', 'tests/unit/x.test.ts', JSON.stringify(['tests/unit/x.test.ts']), SHA, Date.now() - 120000, Date.now() - 90000, 3, 3, 0, null, 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/99054321/job/601');
    ins.run('hist-run-1', 'hist-u1', 'hist-batch-001', 'pc-1', 'physical', 'passed', 'game-unit', 'tests/hist.test.ts', JSON.stringify(['tests/hist.test.ts']), SHA, Date.now() - 3600000, Date.now() - 3500000, 2, 2, 0, null, null);
  } finally {
    db.close();
  }

  const batchesAdmin = await (await http('GET', '/v1/batches?limit=100', adminToken)).json();
  assert.equal(batchesAdmin.ok, true);
  const gaB = batchesAdmin.items.find((b) => b.id === gaBatchId);
  assert.ok(gaB, '统一批次列表包含 GA 批次');
  assert.equal(gaB.source, 'ga-ci');
  assert.equal(gaB.total, 2);
  assert.equal(gaB.counts.passed, 1);
  assert.equal(gaB.counts.failed, 1);
  assert.ok(gaB.machineIds.includes('ga-ci'));
  const physB = batchesAdmin.items.find((b) => b.id === physJobId);
  assert.ok(physB, '统一批次列表包含刚提交的物理批次');
  assert.equal(physB.source, 'testhub');
  assert.ok(Array.isArray(physB.units), '物理账本批次保留 units 供原有详情使用');
  const histB = batchesAdmin.items.find((b) => b.id === 'hist-batch-001');
  assert.ok(histB && histB.historyOnly === true, '历史物理批次也进入统一批次列表');

  // machineKind 过滤（按批次实际包含的物理 / GA 执行单元判定；纯物理或纯 GA 互不混入）
  const gaOnly = await (await http('GET', '/v1/batches?machineKind=ga&limit=100', adminToken)).json();
  assert.ok(gaOnly.items.some((b) => b.id === gaBatchId), 'machineKind=ga 命中 GA 批次');
  assert.ok(!gaOnly.items.some((b) => b.id === physJobId || b.id === 'hist-batch-001'), '纯物理批次不进 machineKind=ga');
  const physOnly = await (await http('GET', '/v1/batches?machineKind=physical&limit=100', adminToken)).json();
  assert.ok(physOnly.items.some((b) => b.id === physJobId) && physOnly.items.some((b) => b.id === 'hist-batch-001'));
  assert.ok(!physOnly.items.some((b) => b.source === 'ga-ci'), '纯 GA 批次不进 machineKind=physical');

  // 按文件/错误关键字搜批次（原「测试执行记录搜索」能力并入批次列表）
  const kwBatches = await (await http('GET', '/v1/batches?q=unique-boom-keyword-123', adminToken)).json();
  assert.equal(kwBatches.total, 1);
  assert.equal(kwBatches.items[0].id, gaBatchId);
  const fileKwBatches = await (await http('GET', '/v1/batches?q=unique-boom-case', adminToken)).json();
  assert.equal(fileKwBatches.total, 1);

  // 按 batch 查明细：GA 已落库 2 条 + 非 harvested 无关占位不影响本例；每条带执行机器硬件字段
  const gaRuns = await (await http('GET', `/v1/runs?batch=${encodeURIComponent(gaBatchId)}&limit=200`, adminToken)).json();
  assert.equal(gaRuns.total, 2);
  assert.ok(gaRuns.items.every((it) => it.jobId === gaBatchId && 'cpuModel' in it && 'memTotalMb' in it));
  const gaRunsAnon = await http('GET', '/v1/runs?batch=' + encodeURIComponent(gaBatchId), null);
  assert.equal(gaRunsAnon.status, 401);

  // viewer 侧 /api/batches 鉴权与数据一致，POST 405
  assert.equal((await http('GET', '/api/batches', null)).status, 401);
  assert.equal((await http('POST', '/api/batches', viewerBasic, {})).status, 405);
  const vBatches = await (await http('GET', '/api/batches?limit=100', viewerBasic)).json();
  assert.ok(vBatches.items.some((b) => b.id === gaBatchId));
  const vRuns = await (await http('GET', `/api/runs?batch=${encodeURIComponent(gaBatchId)}`, viewerBasic)).json();
  assert.equal(vRuns.total, 2);

  // 物理机默认权重 5；统一管理员 Basic 凭据可直接设置权重（无需 Bearer adminToken）
  assert.equal(n1a.weight, 5);
  assert.equal(n2a.weight, 5);
  assert.equal((await http('POST', '/v1/nodes/pc-1/policy', viewerBasic, { weight: 10 })).status, 200);
  const nodesWeighted = await (await http('GET', '/v1/nodes', viewerBasic)).json();
  assert.equal(nodesWeighted.find((n) => n.machineId === 'pc-1').weight, 10);
  assert.equal(nodesWeighted.find((n) => n.machineId === 'pc-2').weight, 5);
  for (const badW of [0, -1, 1.5, '10']) {
    assert.equal((await http('POST', '/v1/nodes/pc-1/policy', viewerBasic, { weight: badW })).status, 400);
  }
});

test('HubEngine：物理机调度权重默认 5，高权重节点优先接单', async (t) => {
  const { dir, onClose } = makeScope(t, 'th-weight-');
  const weights = { 'pc-hi': 10, 'pc-lo': 2 };
  const hub = new HubEngine({
    dir: join(dir, 'engine'),
    policyOf: (mid) => ({ enabled: true, delivery: 'auto', weight: weights[mid] ?? 5 }),
  });
  onClose(() => hub.close());

  const sidHi = randomUUID(), sidLo = randomUUID();
  await hub.handle('pc-hi', 'health', { sessionId: sidHi, cpuPercent: 10, cpus: 8, busy: false });
  await hub.handle('pc-lo', 'health', { sessionId: sidLo, cpuPercent: 10, cpus: 8, busy: false });
  assert.equal(hub.nodes().find((n) => n.machineId === 'pc-hi').weight, 10);
  assert.equal(hub.nodes().find((n) => n.machineId === 'pc-lo').weight, 2);

  hub.submit({ id: randomUUID(), repo: 'repo', items: [{ branch: 'main', sha: SHA, file: 'tests/w.test.mjs', kind: 'node', seconds: 30 }] });
  assert.equal((await hub.handle('pc-lo', 'pull', { sessionId: sidLo })).offer, null, '低权重空闲机不抢高权重空闲机的任务');
  const hiOffer = await hub.handle('pc-hi', 'pull', { sessionId: sidHi });
  assert.ok(hiOffer.offer, '高权重物理机优先拿到任务');
});

test('Hub 默认管理员凭据（无 viewer.sha256 时）：可登录读取并修改策略，错误凭据拒绝', async (t) => {
  const { dir, onClose } = makeScope(t, 'th-defauth-');
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const adminToken = key(), token1 = key();
  const svc = await start({
    dir: join(dir, 'svc'), port: 0, adminToken,
    agents: { 'pc-1': token1 },
    repos: { repo: { path: repoDir, profile: 'node' } },
  });
  onClose(() => svc.close());
  const base = 'http://127.0.0.1:' + svc.server.address().port;
  const defaultBasic = 'Basic ' + Buffer.from('viewer:0RlNWzG3loNRdMMJYT_UWhriuOLoaqtRSw').toString('base64');
  const wrongBasic = 'Basic ' + Buffer.from('viewer:wrong-pass').toString('base64');

  assert.equal((await fetch(base + '/api/status')).status, 401);
  assert.equal((await fetch(base + '/api/status', { headers: { authorization: wrongBasic } })).status, 401);
  assert.equal((await fetch(base + '/api/status', { headers: { authorization: defaultBasic } })).status, 200);
  const upd = await fetch(base + '/v1/nodes/pc-1/policy', {
    method: 'POST',
    headers: { authorization: defaultBasic, 'content-type': 'application/json' },
    body: JSON.stringify({ weight: 9 }),
  });
  assert.equal(upd.status, 200);
  assert.equal((await upd.json()).weight, 9);
  assert.equal((await fetch(base + '/v1/nodes/pc-1/policy', {
    method: 'POST',
    headers: { authorization: wrongBasic, 'content-type': 'application/json' },
    body: JSON.stringify({ weight: 3 }),
  })).status, 401);
});

test('看板状态接口短缓存：TTL 内复用，策略/标签/账本变化立即失效，TTL 到期后自动重算', async (t) => {
  const { dir, onClose } = makeScope(t, 'th-status-cache-');
  const repoDir = join(dir, 'repo');
  const svcDir = join(dir, 'svc');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(svcDir, { recursive: true });
  const adminToken = key(), token1 = key();
  const viewerBasic = 'Basic ' + Buffer.from('viewer:' + key()).toString('base64');
  writeFileSync(join(svcDir, 'viewer.sha256'), createHash('sha256').update(viewerBasic).digest('hex'));
  const svc = await start({
    dir: svcDir, port: 0, adminToken,
    agents: { 'pc-1': token1 },
    repos: { repo: { path: repoDir, profile: 'node' } },
  }, { statusCacheTtlMs: 150 });
  onClose(() => svc.close());
  const base = 'http://127.0.0.1:' + svc.server.address().port;
  // 先让 pc-1 上报心跳（nodes 列表来自账本已登记机器），否则尚未连接的机器不在 nodes 里
  const sock = createSocket({ baseUrl: base, token: token1 });
  t.after(() => sock.close());
  const sessionId = randomUUID();
  assert.equal((await sock.call('health', { sessionId, cpuPercent: 17, busy: false, cpus: 8 })).ok, true);
  const getStatus = async (auth = viewerBasic, path = '/api/status') => {
    const res = await fetch(base + path, { headers: { authorization: auth } });
    assert.equal(res.status, 200);
    return res.json();
  };
  const pc1 = (s) => s.nodes.find((n) => n.machineId === 'pc-1');

  const s1 = await getStatus();
  assert.ok(pc1(s1), 'pc-1 心跳后应在 nodes 里');
  assert.equal(pc1(s1).cpuPercent, 17);
  const s2 = await getStatus();
  assert.equal(s1.updatedAt, s2.updatedAt, '短 TTL 内第二次请求直接命中缓存（同一 payload）');
  const viewerStatus = await getStatus('Bearer ' + adminToken, '/v1/viewer-status');
  assert.equal(viewerStatus.updatedAt, s1.updatedAt, '/api/status 与 /v1/viewer-status 共用同一份缓存');

  // 策略写盘改变 policyText：TTL 内立即失效
  const upd = await fetch(base + '/v1/nodes/pc-1/policy', {
    method: 'POST', headers: { authorization: viewerBasic, 'content-type': 'application/json' }, body: JSON.stringify({ weight: 9 }),
  });
  assert.equal(upd.status, 200);
  assert.equal(pc1(await getStatus()).weight, 9, '策略修改后 TTL 内立即看到新权重');

  // Hub 侧标签（不写账本 seq）：labelsKey 变化立即失效
  const lbl = await fetch(base + '/v1/nodes/pc-1/labels', {
    method: 'POST', headers: { authorization: viewerBasic, 'content-type': 'application/json' }, body: JSON.stringify({ add: ['cache-check'] }),
  });
  assert.equal(lbl.status, 200);
  assert.ok(pc1(await getStatus()).labels.includes('cache-check'), '标签修改后 TTL 内立即可见');

  // 账本事件（agent health）改变 seq：TTL 内立即失效
  assert.equal((await sock.call('health', { sessionId, cpuPercent: 23, busy: false, cpus: 8 })).ok, true);
  assert.equal(pc1(await getStatus()).cpuPercent, 23, 'agent 心跳快照更新后 TTL 内立即可见');

  // 没有任何状态变更时，TTL 到期会重算（updatedAt 前进）
  const beforeExpiry = await getStatus();
  await new Promise((r) => setTimeout(r, 260));
  const afterExpiry = await getStatus();
  assert.notEqual(afterExpiry.updatedAt, beforeExpiry.updatedAt, 'TTL 到期后重新构建 payload');
});

test('runTick 非账本 GA 批次清理：保留规则不变，清理扫描低频执行而非每拍重算', async (t) => {
  const seed = (jobs) => {
    const { dir } = makeScope(t, 'th-jobs-ret-');
    const repoDir = join(dir, 'repo');
    const svcDir = join(dir, 'svc');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(svcDir, { recursive: true });
    writeFileSync(join(svcDir, 'testhub-server-state.json'), JSON.stringify({ schemaVersion: 1, jobs }));
    return { svcDir, repoDir };
  };
  const makeGaDispatch = (id, state) => ({
    id, suite: 'unit', kind: 'game-unit', branch: 'main', sha: SHA,
    files: [`tests/${id}.test.mjs`], filesInput: `tests/${id}.test.mjs`, shards: '1', ref: 'main',
    state, attempts: 1, nextAttemptAtMs: 0, requestedAtMs: null, runId: null, lastError: state === 'failed' ? 'dispatch failed' : null,
  });
  const adminToken = key();
  const listJobIds = async (svc) => {
    const base = 'http://127.0.0.1:' + svc.server.address().port;
    const res = await fetch(base + '/v1/jobs', { headers: { authorization: 'Bearer ' + adminToken } });
    assert.equal(res.status, 200);
    return (await res.json()).map((j) => j.id);
  };

  // 旧终态（>30 天、dispatch failed -> 单元 blocked -> 批次终态）在扫描执行后应被删除；新非终态保留。
  const oldId = randomUUID(), recentId = randomUUID(), now = Date.now();
  const fixture = {
    [oldId]: { submittedAt: now - 31 * 24 * 3600_000, repo: 'repo', ga: { dispatches: [makeGaDispatch('old', 'failed')] } },
    [recentId]: { submittedAt: now - 60_000, repo: 'repo', ga: { dispatches: [makeGaDispatch('recent', 'planned')] } },
  };
  {
    const { svcDir, repoDir } = seed(fixture);
    const svc = await start({ dir: svcDir, port: 0, adminToken, agents: { 'pc-1': key() }, repos: { repo: { path: repoDir, profile: 'node' } } },
      { tickMs: 20, jobsRetentionScanIntervalMs: 0 });
    t.after(() => svc.close());
    const deadline = Date.now() + 5_000;
    let ids = await listJobIds(svc);
    while (ids.includes(oldId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      ids = await listJobIds(svc);
    }
    assert.ok(!ids.includes(oldId), '低频间隔为 0 时清理逻辑照常删除超 30 天的终态非账本任务（保留规则未变）');
    assert.ok(ids.includes(recentId), '未到期的新 GA 批次不被误删');
  }

  // 低频间隔未到（如默认 5 分钟）时，即使 tick 每 20ms 跑一次，也不触发旧批次清理
  {
    const { svcDir, repoDir } = seed({ [oldId]: fixture[oldId] });
    const svc = await start({ dir: svcDir, port: 0, adminToken, agents: { 'pc-1': key() }, repos: { repo: { path: repoDir, profile: 'node' } } },
      { tickMs: 20, jobsRetentionScanIntervalMs: 60_000 });
    t.after(() => svc.close());
    await new Promise((r) => setTimeout(r, 300)); // 期间约 15 次 runTick
    const ids = await listJobIds(svc);
    assert.ok(ids.includes(oldId), '清理间隔未到时即使多次 runTick 也不重算/删除旧批次');
  }
});

test('Hub 物理机本机 workDir 覆盖优先于顶部全局默认目录（policy 持久化、health ACK 下发、清除覆盖恢复全局默认、非法值拒绝）', async (t) => {
  const scope = makeScope(t);
  const { dir, onClose } = scope;
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' }).toString();
  git('init', '-b', 'main');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-m', 'init');

  const adminToken = key(), token1 = key(), token2 = key();
  const viewerBasic = 'Basic ' + Buffer.from('viewer:' + key()).toString('base64');
  const svcDir = join(dir, 'svc');
  mkdirSync(svcDir, { recursive: true });
  writeFileSync(join(svcDir, 'viewer.sha256'), createHash('sha256').update(viewerBasic).digest('hex'));

  const svc = await start({
    dir: svcDir, port: 0, adminToken,
    agents: { 'pc-1': token1, 'pc-2': token2 },
    repos: { repo: { path: repoDir, profile: 'node' } },
    github: { weight: 0 },
  }, { fetchImpl: async () => new Response('{}', { status: 200 }) });

  const base = 'http://127.0.0.1:' + svc.server.address().port;
  const sock1 = createSocket({ baseUrl: base, token: token1 });
  const sock2 = createSocket({ baseUrl: base, token: token2 });
  onClose(async () => { sock1.close(); sock2.close(); await svc.close(); });

  const http = (method, path, token, body) => fetch(base + path, {
    method,
    headers: {
      ...(token ? { authorization: token.startsWith('Basic ') ? token : `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });

  const rootDefault = (await (await http('GET', '/v1/data-retention', adminToken)).json()).defaultWorkDir;
  const globalWd = join(dir, 'workroots', 'global-default');
  const globalWd2 = join(dir, 'workroots', 'global-default-2');
  const pc1Wd = join(dir, 'workroots', 'pc1-own');
  const session1 = randomUUID(), session2 = randomUUID();
  const healthBody = (sessionId, workDir) => ({ sessionId, cpuPercent: 5, cpus: 8, busy: false, workDir });

  // 初始：本机与全局都未设 → 下发 workDir=null（保持各机本地 agent.json dir），workDirDefault 为系统默认
  const hr0 = await sock1.call('health', healthBody(session1, 'D:\\local\\one'));
  assert.equal(hr0.dataRetention.workDir, null, '全局未设且无本机覆盖时下发 null 保持本机目录');
  const n0 = (await (await http('GET', '/v1/nodes', adminToken)).json()).find((n) => n.machineId === 'pc-1');
  assert.equal(n0.workDirCustom, null);
  assert.equal(n0.workDirDefault, rootDefault);

  // 顶部全局设置目录 → 只作为默认下发给没有本机覆盖的机器
  assert.equal((await http('POST', '/v1/data-retention', adminToken, { retentionDays: 3, workDir: globalWd })).status, 200);
  await sock2.call('health', healthBody(session2, 'D:\\local\\two'));
  assert.equal((await sock1.call('health', healthBody(session1, 'D:\\local\\one'))).dataRetention.workDir, globalWd);
  assert.equal((await sock2.call('health', healthBody(session2, 'D:\\local\\two'))).dataRetention.workDir, globalWd);

  // 本机设置覆盖 pc-1：只影响 pc-1，pc-2 继续跟随全局默认
  const setRes = await http('POST', '/v1/nodes/pc-1/policy', adminToken, { workDir: pc1Wd });
  assert.equal(setRes.status, 200, await setRes.clone().text());
  assert.equal((await setRes.json()).workDir, pc1Wd);

  const nodes1 = await (await http('GET', '/v1/nodes', adminToken)).json();
  const n1 = nodes1.find((n) => n.machineId === 'pc-1');
  const n2 = nodes1.find((n) => n.machineId === 'pc-2');
  assert.equal(n1.workDirCustom, pc1Wd);
  assert.equal(n1.workDirDefault, globalWd, 'workDirDefault 仍展示顶部全局默认供弹框提示');
  assert.equal(n2.workDirCustom, null);
  assert.equal(n2.workDirDefault, globalWd);

  // /api/status 也透出 workDirCustom / workDirDefault 给看板节点设置弹框
  const statusView = await (await http('GET', '/api/status', viewerBasic)).json();
  const sn1 = (statusView.nodes || []).find((n) => n.machineId === 'pc-1');
  assert.ok(sn1 && sn1.workDirCustom === pc1Wd && sn1.workDirDefault === globalWd, '/api/status nodes 带 workDirCustom 与 workDirDefault');

  // health ACK 按本机覆盖优先下发
  assert.equal((await sock1.call('health', healthBody(session1, pc1Wd))).dataRetention.workDir, pc1Wd, 'pc-1 收到本机覆盖目录');
  assert.equal((await sock2.call('health', healthBody(session2, globalWd))).dataRetention.workDir, globalWd, 'pc-2 仍收到全局默认目录');

  // 非法本机 workDir 拒绝且保留原覆盖
  for (const bad of [{ workDir: 'relative/work' }, { workDir: 'D:\\' }, { workDir: 123 }, { workDir: join(dir, '.git', 'wd') }, { bogus: 1 }]) {
    assert.equal((await http('POST', '/v1/nodes/pc-1/policy', adminToken, bad)).status, 400, `reject ${JSON.stringify(bad)}`);
  }
  assert.equal((await (await http('GET', '/v1/nodes', adminToken)).json()).find((n) => n.machineId === 'pc-1').workDirCustom, pc1Wd);

  // 清除本机覆盖（传 null 或空串）→ 恢复跟随全局默认
  assert.equal((await http('POST', '/v1/nodes/pc-1/policy', adminToken, { workDir: null })).status, 200);
  assert.equal((await sock1.call('health', healthBody(session1, pc1Wd))).dataRetention.workDir, globalWd, '清除本机覆盖后跟随当前全局默认');
  assert.equal((await (await http('GET', '/v1/nodes', adminToken)).json()).find((n) => n.machineId === 'pc-1').workDirCustom, null);

  // 顶部再改全局默认：未覆盖机器立即跟随，已覆盖机器不受影响
  assert.equal((await http('POST', '/v1/nodes/pc-1/policy', adminToken, { workDir: pc1Wd })).status, 200);
  assert.equal((await http('POST', '/v1/data-retention', adminToken, { retentionDays: 3, workDir: globalWd2 })).status, 200);
  assert.equal((await sock1.call('health', healthBody(session1, pc1Wd))).dataRetention.workDir, pc1Wd, '已本机覆盖的机器不随顶部全局默认变化');
  assert.equal((await sock2.call('health', healthBody(session2, globalWd))).dataRetention.workDir, globalWd2, '未本机覆盖的机器跟随新全局默认');

  // 顶部全局清空回 null：已覆盖机器仍保持本机目录，未覆盖机器回到 workDir=null
  assert.equal((await http('POST', '/v1/data-retention', adminToken, { retentionDays: 3, workDir: null })).status, 200);
  assert.equal((await sock1.call('health', healthBody(session1, pc1Wd))).dataRetention.workDir, pc1Wd);
  assert.equal((await sock2.call('health', healthBody(session2, globalWd2))).dataRetention.workDir, null);
});
