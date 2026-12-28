import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatMarkerLines, parseMarkerChunks, sanitizeResultSummary } from '../ci-summary.mjs';
import { createGhCiReader } from '../gh-ci-runs.mjs';
import { start } from '../server.mjs';

const key = () => randomBytes(24).toString('hex');

function makeScope(t) {
  const dir = mkdtempSync(join(tmpdir(), 'th-ghci-'));
  t.after(async () => {
    await new Promise((r) => setTimeout(r, 20));
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  });
  return dir;
}

test('ci-summary 分块编解码（带时间戳/ANSI）与结果白名单清洗', () => {
  const obj = {
    v: 1, suite: 'playwright', kind: 'game-e2e', shard: '1/2',
    host: { cpuModel: 'AMD EPYC 7763', cpus: 4, memTotalMb: 16384, platform: 'linux', gpu: { model: 'Microsoft Basic Display Adapter', kind: 'virtual' } },
    items: [{ file: 'game-client/tests/e2e/demo.spec.ts', kind: 'game-e2e', status: 'passed', totalCount: 5, passedCount: 5, failedCount: 0, durationMs: 1234 }],
  };
  const chunkLines = formatMarkerLines('RESULT', obj, 64);
  assert.ok(chunkLines.split('\n').length > 2, '大 JSON 应拆成多个 chunk');
  // 模拟 GitHub 日志行：时间戳 + ANSI 颜色 + 行序打乱（不应乱序，乱序也能按 index 重组）
  const decorated = chunkLines.split('\n').reverse().map((l) => `2026-12-26T01:02:03.1234567Z \u001b[32m${l}\u001b[0m`).join('\n');
  const log = `some banner\n${formatMarkerLines('HOST', obj.host)}\n${decorated}\ntrailing line\n`;
  assert.deepEqual(parseMarkerChunks(log, 'HOST'), obj.host);
  assert.deepEqual(parseMarkerChunks(log, 'RESULT'), obj);

  // 缺块必须返回 null
  const lines = chunkLines.split('\n');
  const missing = lines.slice(0, -1).join('\n');
  assert.equal(parseMarkerChunks(missing, 'RESULT'), null);

  // 白名单清洗：越界路径、非测试文件、非允许根目录一律丢弃；计数由 items 重算，状态按 failedCount 归一
  const clean = sanitizeResultSummary({
    suite: 'unit',
    items: [
      { file: 'game-client/tests/unit/a.test.ts', kind: 'game-unit', status: 'passed', totalCount: 4, passedCount: 9, failedCount: 0 },
      { file: 'game-client/tests/unit/b.test.ts', kind: 'game-unit', status: 'passed', totalCount: 5, passedCount: 5, failedCount: 2, error: 'boom\nline2' },
      { file: '../../etc/passwd.test.ts', kind: 'game-unit', totalCount: 1 },
      { file: '/abs/path/c.test.ts', kind: 'game-unit', totalCount: 1 },
      { file: 'secrets/token.txt', kind: 'game-unit', totalCount: 1 },
      { file: 'docs/readme.test.md', kind: 'game-unit', totalCount: 1 },
    ],
  });
  assert.equal(clean.items.length, 2);
  assert.equal(clean.items[0].passedCount, 4, 'passedCount 不得超过 totalCount');
  assert.equal(clean.items[0].status, 'passed');
  assert.equal(clean.items[1].status, 'failed');
  assert.equal(clean.items[1].failedCount, 2);
  assert.equal(clean.items[1].error, 'boom line2');
  assert.equal(sanitizeResultSummary({ items: 'not-array' }), null);
});

test('dual-test-reporter：Playwright 文件级失败 error 汇总前 3 条失败用例名与原因且经白名单清洗不丢', async () => {
  const { default: DualTestReporter } = await import('../scripts/dual-test-reporter.mjs');
  const origWrite = process.stdout.write.bind(process.stdout);
  let captured = '';
  process.stdout.write = ((chunk, ...rest) => {
    if (typeof chunk === 'string' || chunk instanceof Uint8Array) captured += chunk.toString();
    const cb = typeof rest.find((a) => typeof a === 'function') === 'function' ? rest.find((a) => typeof a === 'function') : null;
    if (cb) cb();
    return true;
  });
  try {
    const rep = new DualTestReporter({ suite: 'game-e2e', shard: '1/5' });
    rep.onBegin();
    const fakeLoc = { file: join(process.cwd(), 'game-client', 'tests', 'e2e', 'bus_company', 'bus_company.spec.ts') };
    const mkTest = (title) => ({ location: fakeLoc, title, titlePath: () => ['e2e', 'bus_company.spec.ts', title] });
    rep.onTestEnd(mkTest('E56-A02 买卡、走到车门、夹卡上车只扣一次 @bus_company'), { status: 'passed', duration: 1200 });
    rep.onTestEnd(mkTest('E56-A02 接班、出车库门、驾驶座双手握轮 @bus_company'), { status: 'failed', duration: 8000, error: { message: 'Error: expect(received).toBe(true)\nExpected: true Received: false' } });
    rep.onTestEnd(mkTest('E56-A02 现金上车不扣卡 @bus_company'), { status: 'timedOut', duration: 9000, error: { message: 'Test timeout of 450000ms exceeded' } });
    rep.onEnd();
  } finally {
    process.stdout.write = origWrite;
  }
  const raw = parseMarkerChunks(captured, 'RESULT');
  assert.ok(raw && Array.isArray(raw.items), '应从 reporter stdout 解析出 XW_RESULT 摘要');
  const clean = sanitizeResultSummary(raw);
  assert.equal(clean.items.length, 1);
  const it = clean.items[0];
  assert.equal(it.status, 'failed');
  assert.equal(it.failedCount, 2);
  assert.equal(it.passedCount, 1);
  assert.ok(it.error.includes('接班、出车库门、驾驶座双手握轮'), 'error 带第一条失败用例名');
  assert.ok(it.error.includes('现金上车不扣卡'), 'error 同时带第二条失败用例名');
  assert.ok(!it.error.includes('买卡、走到车门'), '已通过用例不应作为失败写进 error');
  assert.ok(it.error.length <= 1200, 'error 长度不超 MAX_ITEM_ERROR(1200)');
});

test('gh-ci-runs：GitHub 触发与日志 302 回收硬件/结果、去 token、幂等入库与参数校验', async () => {
  const ghToken = 'ghp_' + key();
  const hostInfo = { cpuModel: 'AMD EPYC 9R14', cpus: 4, memTotalMb: 16384, platform: 'linux', gpu: { model: 'NVIDIA L4', kind: 'discrete' } };
  const resultSummary = {
    suite: 'playwright', kind: 'game-e2e', shard: '1/1', host: hostInfo, durationMs: 20000,
    items: [
      { file: 'game-client/tests/e2e/home.spec.ts', kind: 'game-e2e', status: 'passed', totalCount: 3, passedCount: 3, failedCount: 0, durationMs: 9000 },
      { file: 'game-client/tests/e2e/market.spec.ts', kind: 'game-e2e', status: 'failed', totalCount: 2, passedCount: 1, failedCount: 1, durationMs: 11000, error: 'expect failed' },
    ],
  };
  const logText = [
    formatMarkerLines('HOST', hostInfo),
    formatMarkerLines('RESULT', resultSummary),
  ].join('\n');

  const seenUrls = [];
  let etagServed = false;
  let dispatchCount = 0;
  let lastDispatchBody = null;

  const fetchImpl = async (url, opts = {}) => {
    seenUrls.push({ url: String(url), method: opts.method || 'GET', headers: opts.headers || {} });
    const u = String(url);
    if (u === 'https://objects.githubusercontent.test/signed-log-123') {
      // 关键安全断言：预签名地址跳转下载绝不携带 Authorization
      assert.equal(opts.headers?.authorization, undefined);
      assert.equal(opts.headers?.Authorization, undefined);
      return new Response(logText, { status: 200 });
    }
    // 其余 GitHub API 请求都必须带 Bearer token
    assert.equal(opts.headers?.authorization, `Bearer ${ghToken}`, `请求 ${u} 必须携带 Hub 侧 GitHub token`);

    if (u.includes('/actions/workflows/test.yml/runs')) {
      const etag = opts.headers?.['if-none-match'];
      if (etag === '"ci-v1"') return new Response(null, { status: 304 });
      etagServed = true;
      return new Response(JSON.stringify({
        workflow_runs: [{
          id: 9001, run_number: 12, run_attempt: 1, status: 'completed', conclusion: 'failure',
          event: 'workflow_dispatch', display_title: 'Tests playwright', head_branch: 'main',
          head_sha: 'a'.repeat(40), created_at: '2026-12-26T02:00:00Z', updated_at: '2026-12-26T02:05:00Z',
          html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/9001',
        }],
      }), { status: 200, headers: { etag: '"ci-v1"' } });
    }
    if (u.includes('/actions/runs/9001/jobs')) {
      return new Response(JSON.stringify({
        jobs: [{
          id: 7001, run_attempt: 1, name: 'playwright-1-of-1', status: 'completed', conclusion: 'failure',
          started_at: '2026-12-26T02:00:05Z', completed_at: '2026-12-26T02:04:00Z',
          html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/9001/job/7001',
          runner_name: 'GitHub Actions 2',
        }],
      }), { status: 200 });
    }
    if (u.includes('/actions/jobs/7001/logs')) {
      return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.test/signed-log-123' } });
    }
    if (u.includes('/actions/workflows/test.yml/dispatches') && opts.method === 'POST') {
      dispatchCount += 1;
      lastDispatchBody = JSON.parse(String(opts.body));
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch ${opts.method} ${u}`);
  };

  // 内存版 unit_runs 存储（按 runKey 幂等 upsert）
  const rowsByKey = new Map();
  let recordCalls = 0;
  const history = {
    recordUnitRuns(rows) {
      recordCalls += 1;
      for (const r of rows) rowsByKey.set(r.runKey, r);
    },
  };

  const reader = createGhCiReader({
    config: () => ({ token: ghToken, owner: 'RockyLOMO', repo: 'edge-node-kit', workflowId: 'test.yml', apiBase: 'https://api.github.test' }),
    fetchImpl,
    history: () => history,
    runsTtlMs: 0,
  });

  await reader.refresh();
  assert.equal(etagServed, true);
  const snap = reader.getSnapshot();
  assert.equal(snap.ok, true);
  assert.equal(snap.configured, true);
  assert.equal(snap.repo, 'RockyLOMO/edge-node-kit');
  assert.equal(snap.runs.length, 1);
  assert.equal(snap.runs[0].jobs.length, 1);
  const job0 = snap.runs[0].jobs[0];
  assert.equal(job0.harvested, true);
  assert.equal(job0.importedFiles, 2);
  assert.equal(job0.host.gpu.model, 'NVIDIA L4');
  assert.equal(job0.host.cpus, 4);
  assert.equal(snap.hostSummary.gpu.model, 'NVIDIA L4');
  assert.ok(!JSON.stringify(snap).includes(ghToken), '快照绝不包含 GitHub token');

  assert.equal(rowsByKey.size, 2);
  const allRows = [...rowsByKey.values()];
  for (const r of allRows) {
    assert.equal(r.machineId, 'ga-ci');
    assert.equal(r.machineKind, 'ga');
    assert.equal(r.gpuModel, 'NVIDIA L4');
    assert.ok(r.externalUrl.startsWith('https://github.com/'));
    assert.equal(r.branch, 'main');
  }
  const failedRow = allRows.find((r) => r.status === 'failed');
  assert.ok(failedRow);
  assert.equal(failedRow.failedCount, 1);
  assert.equal(failedRow.passedCount, 1);

  // 已完成且全部 job 已回收：再次 refresh 走 304，不再下载日志、不重复写库
  const beforeCalls = recordCalls;
  await reader.refresh();
  assert.equal(recordCalls, beforeCalls, '幂等：已回收完成的 job 不重复写 history');

  // 触发原生 CI
  const trig = await reader.trigger({ suite: 'playwright', shards: 2, ref: 'main' });
  assert.equal(trig.ok, true);
  assert.equal(dispatchCount, 1);
  assert.deepEqual(lastDispatchBody, { ref: 'main', inputs: { suite: 'playwright', files: '', shards: '2', checkout_ref: '', tag: '' } });

  const sha40 = 'a'.repeat(40);
  await reader.trigger({ suite: 'game-unit', shards: 3, ref: 'main', files: 'game-client/tests/unit/a.test.ts', checkoutRef: 'dispatch/' + sha40, tag: 'd1234567890abcdef12345678' });
  assert.equal(lastDispatchBody.inputs.checkout_ref, 'dispatch/' + sha40);
  assert.equal(lastDispatchBody.inputs.tag, 'd1234567890abcdef12345678');
  assert.equal(lastDispatchBody.ref, 'main', 'workflow_dispatch ref 固定公开仓 baseRef（保持 concurrency.group 预算约束）');
  await assert.rejects(reader.trigger({ checkoutRef: 'main' }), (e) => e.status === 400);
  await assert.rejects(reader.trigger({ checkoutRef: 'dispatch/NOTHEX' }), (e) => e.status === 400);
  await assert.rejects(reader.trigger({ tag: 'bad tag with spaces' }), (e) => e.status === 400);

  const dispatchBeforeInvalid = dispatchCount;
  await assert.rejects(reader.trigger({ suite: 'rm-rf' }), (e) => e.status === 400);
  await assert.rejects(reader.trigger({ suite: 'unit', shards: 999 }), (e) => e.status === 400);
  await assert.rejects(reader.trigger({ suite: 'unit', files: '../secret' }), (e) => e.status === 400);
  await assert.rejects(reader.trigger({ suite: 'unit', ref: 'main;rm' }), (e) => e.status === 400);
  assert.equal(dispatchCount, dispatchBeforeInvalid, '非法参数在本地直接拒绝，不发出网络请求');
});

test('GA 直连触发/状态旧路由全部下线（404），/v1/ga-config 仅暴露安全设置与 weight，不回显 token', async (t) => {
  const dir = makeScope(t);
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, 'dummy.txt'), 'x', { flag: 'w' });
  const adminToken = key(), agentToken = key();
  const ghToken = 'ghp_' + key();

  let dispatchCalled = 0;
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes('/dispatches')) { dispatchCalled += 1; return new Response(null, { status: 204 }); }
    return new Response(JSON.stringify({ workflow_runs: [], jobs: [] }), { status: 200 });
  };

  const svc = await start({
    dir: join(dir, 'hub'), port: 0, adminToken,
    agents: { 'pc-1': agentToken },
    repos: { repo: { path: repoDir, profile: 'node' } },
    github: { owner: 'RockyLOMO', repo: 'edge-node-kit', workflowId: 'test.yml', ref: 'main', weight: 100, token: ghToken, apiBase: 'https://api.github.test' },
  }, { fetchImpl: fakeFetch });
  t.after(async () => { await svc.close(); });
  const base = `http://127.0.0.1:${svc.server.address().port}`;
  const req = (method, path, auth, body) => fetch(base + path, {
    method,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const bearer = 'Bearer ' + adminToken;

  for (const auth of [null, bearer, 'Bearer ' + agentToken]) {
    assert.equal((await req('POST', '/v1/gh-ci/runs', auth, { suite: 'unit' })).status, 404);
    assert.equal((await req('GET', '/v1/gh-ci/status', auth)).status, 404);
    assert.equal((await req('GET', '/v1/gh-dispatch/status', auth)).status, 404);
  }
  assert.equal(dispatchCalled, 0, '外部无法直接触发 GA');

  const cfgR = await req('GET', '/v1/ga-config', bearer);
  assert.equal(cfgR.status, 200);
  const cfgBody = await cfgR.json();
  assert.equal(cfgBody.config.weight, 100);
  assert.ok(!JSON.stringify(cfgBody).includes(ghToken));

  const putR = await req('POST', '/v1/ga-config', bearer, { weight: 42 });
  assert.equal(putR.status, 200);
  assert.equal((await putR.json()).config.weight, 42);
  assert.equal((await req('POST', '/v1/ga-config', bearer, { weight: -5 })).status, 400);
  assert.equal(cfgBody.config.maxParallel, 5);
  const mpR = await req('POST', '/v1/ga-config', bearer, { maxParallel: 3 });
  assert.equal(mpR.status, 200);
  assert.equal((await mpR.json()).config.maxParallel, 3);
  const mp12 = await req('POST', '/v1/ga-config', bearer, { maxParallel: 12 });
  assert.equal(mp12.status, 200);
  assert.equal((await mp12.json()).config.maxParallel, 12);
  const mp20 = await req('POST', '/v1/ga-config', bearer, { maxParallel: 20 });
  assert.equal(mp20.status, 200);
  assert.equal((await mp20.json()).config.maxParallel, 20);
  assert.equal((await req('POST', '/v1/ga-config', bearer, { maxParallel: 0 })).status, 400);
  assert.equal((await req('POST', '/v1/ga-config', bearer, { maxParallel: 21 })).status, 400);
  assert.equal((await req('POST', '/v1/ga-config', bearer, { maxParallel: 2.5 })).status, 400);
  assert.equal((await req('POST', '/v1/ga-config', 'Bearer ' + agentToken, { weight: 1 })).status, 401);

  assert.equal((await req('POST', '/v1/gh-dispatch', bearer, {})).status, 404);
  assert.equal((await req('GET', '/v1/agent/bootstrap', 'Bearer ' + agentToken)).status, 404);
});

test('gh-ci-runs：Hub 钉住的 run 优先回收日志不被新 push 挤占，skipped job 不占下载配额', async () => {
  const ghToken = 'ghp_' + key();
  const runIds = Array.from({ length: 10 }, (_, i) => 9101 + i); // 9101 为 pinned 旧 run，9102..9110 为更新的无关 run
  const logJobIds = [];
  const recordedFiles = new Set();

  const mkRun = (id) => ({
    id, run_number: id - 9000, run_attempt: 1, status: 'completed', conclusion: 'success',
    event: 'push', display_title: 'Tests game-unit', head_branch: 'main', head_sha: 'b'.repeat(40),
    created_at: '2026-12-26T03:00:00Z', updated_at: '2026-12-26T03:05:00Z',
    html_url: `https://github.com/RockyLOMO/edge-node-kit/actions/runs/${id}`,
  });
  const mkJob = (id, conclusion = 'success') => ({
    id, run_attempt: 1, name: `game-unit-${id}`, status: 'completed', conclusion,
    started_at: '2026-12-26T03:00:05Z', completed_at: '2026-12-26T03:04:00Z',
    html_url: `https://github.com/RockyLOMO/edge-node-kit/actions/runs/1/job/${id}`,
    runner_name: 'GitHub Actions 1',
  });

  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://objects.githubusercontent.test/')) {
      const jobId = u.slice(u.lastIndexOf('/') + 1);
      const body = jobId === '91010'
        ? formatMarkerLines('RESULT', {
          suite: 'game-unit', kind: 'game-unit',
          items: [{ file: 'game-client/tests/unit/pinned.test.ts', kind: 'game-unit', status: 'passed', totalCount: 2, passedCount: 2, failedCount: 0, durationMs: 1000 }],
        })
        : 'plain log without marker';
      return new Response(body, { status: 200 });
    }
    assert.equal(opts.headers?.authorization, `Bearer ${ghToken}`);
    if (u.includes('/actions/workflows/test.yml/runs')) {
      return new Response(JSON.stringify({ workflow_runs: [...runIds].reverse().map(mkRun) }), { status: 200 });
    }
    const jobsMatch = /\/actions\/runs\/(\d+)\/jobs/.exec(u);
    if (jobsMatch) {
      const rid = Number(jobsMatch[1]);
      const jobs = rid === 9101 ? [mkJob(91010), mkJob(91011, 'skipped')] : [mkJob(rid * 10)];
      return new Response(JSON.stringify({ jobs }), { status: 200 });
    }
    const logMatch = /\/actions\/jobs\/(\d+)\/logs/.exec(u);
    if (logMatch) {
      logJobIds.push(logMatch[1]);
      return new Response(null, { status: 302, headers: { location: `https://objects.githubusercontent.test/log/${logMatch[1]}` } });
    }
    throw new Error(`unexpected fetch ${opts.method} ${u}`);
  };

  const reader = createGhCiReader({
    config: () => ({ token: ghToken, owner: 'RockyLOMO', repo: 'edge-node-kit', workflowId: 'test.yml', apiBase: 'https://api.github.test' }),
    fetchImpl,
    history: () => ({ recordUnitRuns: (rows) => { for (const r of rows) recordedFiles.add(r.file); } }),
    runsTtlMs: 0,
    pinnedRunIds: () => [9101],
  });
  await reader.refresh();

  assert.ok(logJobIds.length <= 6, `每轮最多下载 6 个日志，实际 ${logJobIds.length}`);
  assert.equal(logJobIds[0], '91010', 'pinned run 的 job 排在下载队列第一位');
  assert.ok(!logJobIds.includes('91011'), 'skipped job 不下载日志');
  assert.ok(recordedFiles.has('game-client/tests/unit/pinned.test.ts'), '第一轮即将 pinned run 的文件结果导入 SQLite');
  const snapRun = reader.getSnapshot().runs.find((r) => r.id === 9101);
  const skipped = snapRun.jobs.find((j) => j.id === 91011);
  assert.equal(skipped.harvested, true, 'skipped job 直接标记已处理');
});

test('GA 日志回收：已完成 Job 日志短暂 404 或空正文不置 harvested，下轮拿到真实归档后再入库', async () => {
  const ghToken = key();
  let logAttempts = 0;
  const recorded = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://objects.githubusercontent.test/')) {
      return new Response(formatMarkerLines('RESULT', {
        suite: 'game-unit', kind: 'game-unit',
        items: [{ file: 'game-client/tests/unit/retry404.test.ts', kind: 'game-unit', status: 'passed', totalCount: 3, passedCount: 3, failedCount: 0, durationMs: 1200 }],
      }), { status: 200 });
    }
    assert.equal(opts.headers?.authorization, `Bearer ${ghToken}`);
    if (u.includes('/actions/workflows/test.yml/runs')) {
      return new Response(JSON.stringify({
        workflow_runs: [{
          id: 9201, run_number: 1, run_attempt: 1, status: 'completed', conclusion: 'success',
          event: 'workflow_dispatch', display_title: 'Tests game-unit', head_branch: 'main',
          head_sha: 'a'.repeat(40), created_at: '2026-12-26T03:00:00Z', updated_at: '2026-12-26T03:04:00Z',
          html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/9201',
        }],
      }), { status: 200 });
    }
    if (u.includes('/actions/runs/9201/jobs')) {
      return new Response(JSON.stringify({
        jobs: [{
          id: 92010, run_attempt: 1, name: 'game-unit-1-of-1', status: 'completed', conclusion: 'success',
          started_at: '2026-12-26T03:00:05Z', completed_at: '2026-12-26T03:03:00Z',
          html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/9201/job/92010', runner_name: 'GitHub Actions 1',
        }],
      }), { status: 200 });
    }
    const logMatch = /\/actions\/jobs\/(\d+)\/logs/.exec(u);
    if (logMatch) {
      logAttempts += 1;
      // 第 1 次：GitHub 日志归档未就绪 transient 404；第 2 次：302 但正文为空；第 3 次：真实日志归档
      if (logAttempts === 1) return new Response('{"message":"Not Found"}', { status: 404 });
      if (logAttempts === 2) return new Response('', { status: 200 });
      return new Response(null, { status: 302, headers: { location: `https://objects.githubusercontent.test/log/${logMatch[1]}-${logAttempts}` } });
    }
    throw new Error(`unexpected fetch ${opts.method} ${u}`);
  };

  const reader = createGhCiReader({
    config: () => ({ token: ghToken, owner: 'RockyLOMO', repo: 'edge-node-kit', workflowId: 'test.yml', apiBase: 'https://api.github.test' }),
    fetchImpl,
    history: () => ({ recordUnitRuns: (rows) => { recorded.push(...rows); } }),
    runsTtlMs: 0,
    pinnedRunIds: () => [9201],
  });

  await reader.refresh();
  assert.equal(logAttempts, 1);
  assert.equal(reader.getSnapshot().runs[0].jobs[0].harvested, false, '404 后绝不置 harvested');
  assert.equal(recorded.length, 0);

  await reader.refresh();
  assert.equal(logAttempts, 2);
  assert.equal(reader.getSnapshot().runs[0].jobs[0].harvested, false, '空正文 200 同样不置 harvested');
  assert.equal(recorded.length, 0);

  await reader.refresh();
  assert.equal(logAttempts, 3);
  const job = reader.getSnapshot().runs[0].jobs[0];
  assert.equal(job.harvested, true, '拿到真实日志后正常置 harvested');
  assert.equal(job.importedFiles, 1);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].file, 'game-client/tests/unit/retry404.test.ts');
});

test('gh-ci-runs：已钉 run 掉出最近列表后未回收桶仍保留补拉；已完成 run 元数据只拉一次不每轮重复串行请求', async () => {
  const ghToken = key();
  let logAttempts = 0;
  let singleRunFetches = 0;
  let pinnedIds = [9401];
  const recorded = [];
  const otherRuns = Array.from({ length: 20 }, (_, i) => ({
    id: 9501 + i, run_number: 100 + i, run_attempt: 1, status: 'in_progress', conclusion: null,
    event: 'push', display_title: 'Tests unit', head_branch: 'main', head_sha: 'b'.repeat(40),
    created_at: '2026-12-26T03:00:00Z', updated_at: '2026-12-26T03:05:00Z',
    html_url: `https://github.com/RockyLOMO/edge-node-kit/actions/runs/${9501 + i}`,
  }));
  const mkOtherJobs = (id) => ([{
    id: id * 10, run_attempt: 1, name: 'prepare', status: 'completed', conclusion: 'skipped',
    started_at: null, completed_at: '2026-12-26T03:04:00Z',
    html_url: `https://github.com/RockyLOMO/edge-node-kit/actions/runs/${id}/job/${id * 10}`, runner_name: 'GitHub Actions 1',
  }]);

  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://objects.githubusercontent.test/')) {
      return new Response(formatMarkerLines('RESULT', {
        suite: 'game-unit', kind: 'game-unit',
        items: [{ file: 'game-client/tests/unit/pinned-old.test.ts', kind: 'game-unit', status: 'passed', totalCount: 2, passedCount: 2, failedCount: 0, durationMs: 800 }],
      }), { status: 200 });
    }
    assert.equal(opts.headers?.authorization, `Bearer ${ghToken}`);
    if (u.includes('/actions/workflows/test.yml/runs')) {
      return new Response(JSON.stringify({ workflow_runs: otherRuns }), { status: 200 });
    }
    if (/\/actions\/runs\/9401$/.test(u)) {
      singleRunFetches += 1;
      return new Response(JSON.stringify({
        id: 9401, run_number: 1, run_attempt: 1, status: 'completed', conclusion: 'success',
        event: 'workflow_dispatch', display_title: 'Tests game-unit', head_branch: 'main', head_sha: 'c'.repeat(40),
        created_at: '2026-12-26T02:00:00Z', updated_at: '2026-12-26T02:05:00Z',
        html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/9401',
      }), { status: 200 });
    }
    if (/\/actions\/runs\/9401\/jobs/.test(u)) {
      return new Response(JSON.stringify({
        jobs: [{
          id: 94010, run_attempt: 1, name: 'game-unit-1-of-1', status: 'completed', conclusion: 'success',
          started_at: '2026-12-26T02:00:05Z', completed_at: '2026-12-26T02:04:00Z',
          html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/9401/job/94010', runner_name: 'GitHub Actions 1',
        }],
      }), { status: 200 });
    }
    const otherJobs = /\/actions\/runs\/(\d+)\/jobs/.exec(u);
    if (otherJobs) return new Response(JSON.stringify({ jobs: mkOtherJobs(Number(otherJobs[1])) }), { status: 200 });
    if (/\/actions\/jobs\/\d+\/logs/.test(u)) {
      const jobMatch = /\/actions\/jobs\/(\d+)\/logs/.exec(u);
      if (jobMatch[1] === '94010') {
        logAttempts += 1;
        if (logAttempts === 1) return new Response('', { status: 404 });
      }
      return new Response(null, { status: 302, headers: { location: `https://objects.githubusercontent.test/log/${jobMatch[1]}` } });
    }
    throw new Error(`unexpected fetch ${opts.method} ${u}`);
  };

  const reader = createGhCiReader({
    config: () => ({ token: ghToken, owner: 'RockyLOMO', repo: 'edge-node-kit', workflowId: 'test.yml', apiBase: 'https://api.github.test' }),
    fetchImpl,
    history: () => ({ recordUnitRuns: (rows) => { recorded.push(...rows); } }),
    runsTtlMs: 0,
    pinnedRunIds: () => pinnedIds,
  });

  // Cycle 1：9401 不在最近 20 条 list 里，单独拉 1 次元数据；job 日志 404 未回收
  await reader.refresh();
  assert.equal(singleRunFetches, 1);
  assert.equal(logAttempts, 1);
  assert.equal(recorded.length, 0);

  // Cycle 2：批次已终态从 pinned 列表移除，但未回收桶必须保留并补拉成功
  pinnedIds = [];
  await reader.refresh();
  assert.equal(logAttempts, 2);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].file, 'game-client/tests/unit/pinned-old.test.ts');
  const r9401 = reader.getSnapshot().runs.find((r) => r.id === 9401);
  assert.ok(r9401, '补拉完成前桶不被清除');
  assert.equal(r9401.jobs.find((j) => j.id === 94010).harvested, true);

  // Cycle 3：再次 pinned 一个已知 completed 的 run，元数据缓存不重拉（避免每轮串行几十次 /runs/{id}）
  pinnedIds = [9401];
  await reader.refresh();
  assert.equal(singleRunFetches, 1, '已知 completed run 不重复请求 /runs/{id} 元数据');
});

test('gh-ci-runs：run 列表 304 Not Modified 时仍刷新 jobs 并补拉未回收日志，全部回收后才空转', async () => {
  const ghToken = 'ghp_' + key();
  const hostInfo = { cpuModel: 'AMD EPYC 7763', cpus: 4, memTotalMb: 16384, platform: 'linux', gpu: null };
  const summary = {
    suite: 'unit', kind: 'game-unit', shard: '1/1', host: hostInfo, durationMs: 10000,
    items: [{ file: 'game-client/tests/unit/steady304.test.ts', kind: 'game-unit', status: 'passed', totalCount: 5, passedCount: 5, failedCount: 0, durationMs: 8000 }],
  };
  const logText = [formatMarkerLines('HOST', hostInfo), formatMarkerLines('RESULT', summary)].join('\n');
  const runningLogText = formatMarkerLines('HOST', hostInfo);

  let jobStatus = 'in_progress';
  let logReady = false;
  let list200Count = 0;
  let list304Count = 0;
  let jobsFetchCount = 0;
  let logDownloadCount = 0;
  const recorded = [];
  const rowsByKey = new Map();

  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://objects.githubusercontent.test/')) {
      assert.equal(opts.headers?.authorization, undefined);
      return new Response(u.endsWith('running-log') ? runningLogText : logText, { status: 200 });
    }
    assert.equal(opts.headers?.authorization, `Bearer ${ghToken}`);
    if (u.includes('/actions/workflows/test.yml/runs')) {
      if (opts.headers?.['if-none-match'] === '"steady-304"') {
        list304Count += 1;
        return new Response(null, { status: 304 });
      }
      list200Count += 1;
      return new Response(JSON.stringify({
        workflow_runs: [{
          id: 9501, run_number: 5, run_attempt: 1, status: jobStatus, conclusion: jobStatus === 'completed' ? 'success' : null,
          event: 'workflow_dispatch', display_title: 'Tests game-unit', head_branch: 'feat/x',
          head_sha: 'd'.repeat(40), created_at: '2026-12-27T02:00:00Z', updated_at: '2026-12-27T02:05:00Z',
          html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/9501',
        }],
      }), { status: 200, headers: { etag: '"steady-304"' } });
    }
    if (u.includes('/actions/runs/9501/jobs')) {
      jobsFetchCount += 1;
      return new Response(JSON.stringify({
        jobs: [{
          id: 95010, run_attempt: 1, name: 'game-unit-1-of-1', status: jobStatus,
          conclusion: jobStatus === 'completed' ? 'success' : null,
          started_at: '2026-12-27T02:00:05Z', completed_at: jobStatus === 'completed' ? '2026-12-27T02:04:00Z' : null,
          html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/9501/job/95010', runner_name: 'GitHub Actions 1',
        }],
      }), { status: 200 });
    }
    if (u.includes('/actions/jobs/95010/logs')) {
      logDownloadCount += 1;
      return new Response(null, { status: 302, headers: { location: `https://objects.githubusercontent.test/${logReady ? 'steady-304-log' : 'running-log'}` } });
    }
    throw new Error(`unexpected fetch ${opts.method} ${u}`);
  };

  const reader = createGhCiReader({
    config: () => ({ token: ghToken, owner: 'RockyLOMO', repo: 'edge-node-kit', workflowId: 'test.yml', apiBase: 'https://api.github.test' }),
    fetchImpl,
    history: () => ({ recordUnitRuns: (rows) => { for (const r of rows) rowsByKey.set(r.runKey, r); recorded.push(...rows); } }),
    runsTtlMs: 0,
    nowImpl: (() => { let t = 1_000_000; return () => (t += 30_000); })(),
  });

  // Cycle 1（200 + etag）：job 仍在跑，仅为 HOST 硬件标记拉一次运行中日志，不写结果行、不置 harvested
  await reader.refresh();
  assert.equal(list200Count, 1);
  assert.equal(logDownloadCount, 1);
  assert.equal(recorded.length, 0);
  assert.equal(reader.getSnapshot().runs[0].jobs[0].harvested, false);

  // GitHub 侧 job 随后完成、日志就绪，但 run 列表内容未变（updated_at 不变 → ETag 不变 → 304）
  jobStatus = 'completed';
  logReady = true;

  // Cycle 2（304）：必须继续拉 jobs 并下载日志入库（304 提前 return 的回归点）
  await reader.refresh();
  assert.equal(list304Count, 1);
  assert.ok(jobsFetchCount >= 2, '304 时仍应刷新 jobs 状态');
  assert.equal(logDownloadCount, 2, '304 时仍应下载未回收 job 的终态日志');
  assert.equal(recorded.length, 1);
  assert.equal(rowsByKey.size, 1);
  const jobAfter = reader.getSnapshot().runs[0].jobs[0];
  assert.equal(jobAfter.harvested, true);
  assert.equal(jobAfter.importedFiles, 1);
  assert.equal(jobAfter.host.cpus, 4);
  assert.ok(jobAfter.completedAt);

  // Cycle 3（304）：全部回收完成后空转，不重复下载日志、不重复写 history
  await reader.refresh();
  assert.equal(list304Count, 2);
  assert.equal(logDownloadCount, 2);
  assert.equal(recorded.length, 1);
});
