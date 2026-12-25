import test from 'node:test';
import assert from 'node:assert/strict';
import { createGhRunsReader, parseGaSlotFromTitle } from '../gh-runs.mjs';

const TOKEN = 'ghp_SUPER_SECRET_TOKEN_9876543210abcdefXYZ';
const T0 = 1_700_003_000_000; // 整秒对齐的固定基准时间（ms）
const TTL_MS = 20_000;

const RUN_KEYS = [
  'conclusion',
  'createdAt',
  'event',
  'headBranch',
  'headSha',
  'htmlUrl',
  'id',
  'runAttempt',
  'runNumber',
  'slot',
  'status',
  'title',
  'updatedAt',
].sort();

function baseConfig(overrides = {}) {
  return {
    enabled: true,
    owner: 'octo-org',
    repo: 'xiaowang',
    workflowId: 'testhub-agent.yml',
    ref: 'main',
    apiBase: 'https://api.github.com',
    token: TOKEN,
    ...overrides,
  };
}

function rawRun(id, overrides = {}) {
  return {
    id,
    run_number: id * 10,
    run_attempt: 1,
    display_title: `run-${id}`,
    name: 'TestHub Agent',
    status: 'in_progress',
    conclusion: null,
    event: 'workflow_dispatch',
    head_branch: 'feat/test',
    head_sha: `sha-${id}`,
    created_at: new Date(T0 - id * 1_000).toISOString(),
    updated_at: new Date(T0).toISOString(),
    html_url: `https://github.com/octo-org/xiaowang/actions/runs/${id}`,
    ...overrides,
  };
}

function jsonResponse(status, body, headers = {}) {
  return {
    status,
    headers: headers instanceof Headers ? headers : new Headers(headers),
    async json() {
      return body;
    },
  };
}

function makeTracker(handler) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const entry = { url: String(url), opts };
    calls.push(entry);
    return handler(entry.url, opts, entry);
  };
  return {
    calls,
    fetchImpl,
    listCalls: () => calls.filter((c) => c.url.includes('/runs?')),
    jobsCalls: () => calls.filter((c) => c.url.includes('/jobs?')),
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('1. 未配置 token / owner / repo 时不发任何请求且 configured:false，config 支持函数动态求值', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new Error('network must not be called when unconfigured');
  };

  const missingToken = createGhRunsReader({ config: baseConfig({ token: '' }), fetchImpl, nowImpl: () => T0 });
  const s1 = missingToken.getSnapshot();
  assert.equal(typeof s1.then, 'undefined', 'getSnapshot 必须同步返回');
  assert.equal(s1.configured, false);
  assert.equal(s1.ok, false);
  assert.equal(s1.errorCode, null);
  assert.deepEqual(s1.active, []);
  assert.deepEqual(s1.completed, []);
  await missingToken.refresh();
  await missingToken.invalidate();
  assert.equal(calls, 0);

  const missingOwner = createGhRunsReader({ config: () => baseConfig({ owner: '' }), fetchImpl });
  assert.equal(missingOwner.getSnapshot().configured, false);
  await missingOwner.invalidate();
  assert.equal(calls, 0);

  const missingRepo = createGhRunsReader({ config: { token: TOKEN, owner: 'octo-org' }, fetchImpl });
  assert.equal(missingRepo.getSnapshot().configured, false);
  await missingRepo.refresh();
  assert.equal(calls, 0);

  // 函数 config 动态从未配置变为已配置，并按 apiBase/owner/repo/workflowId 编码发起请求
  let current = baseConfig({ token: '', apiBase: 'https://ghe.example.com/api/v3/' });
  const dynamic = createGhRunsReader({
    config: () => current,
    fetchImpl: async (url, opts) => {
      calls += 1;
      assert.equal(url, 'https://ghe.example.com/api/v3/repos/my%20org/repo%2Fone/actions/workflows/dir%2Ftest%20hub.yml/runs?per_page=30&page=1');
      assert.equal(opts.headers.authorization, `Bearer ${TOKEN}`);
      return jsonResponse(200, { workflow_runs: [] }, { 'x-ratelimit-remaining': '5000' });
    },
  });
  assert.equal(dynamic.getSnapshot().configured, false);
  current = baseConfig({ owner: 'my org', repo: 'repo/one', workflowId: 'dir/test hub.yml', apiBase: 'https://ghe.example.com/api/v3/' });
  assert.equal(dynamic.getSnapshot().configured, true);
  await dynamic.refresh();
  const s2 = dynamic.getSnapshot();
  assert.equal(s2.configured, true);
  assert.equal(s2.ok, true);
  assert.equal(calls, 1);
});

test('2. 200 白名单投影（无多余/恶意字段、标题截断、htmlUrl 校验）、两种标题 slot 解析与 active/completed 分桶', async () => {
  const longTitle = 'x'.repeat(500);
  const raw = [
    {
      ...rawRun(101, {
        run_number: 7,
        run_attempt: 2,
        display_title: 'TestHub GA gh-01',
        name: 'workflow fallback name',
        status: 'in_progress',
        conclusion: null,
        html_url: 'https://github.com/octo-org/xiaowang/actions/runs/101',
      }),
      token: TOKEN,
      authorization: `Bearer ${TOKEN}`,
      password: 'leak-me-password',
      node_id: 'MDEwOlJ1blBsdW5nZTEwMQ==',
      repository: { full_name: 'octo-org/xiaowang', owner: { token: TOKEN } },
      actor: { login: 'someone', token: TOKEN },
    },
    rawRun(102, {
      display_title: 'Cloud TestAgent (gh-02)',
      status: 'queued',
      html_url: 'https://evil.example.com/phish',
    }),
    rawRun(103, {
      display_title: '',
      name: 'legacy workflow run',
      status: 'completed',
      conclusion: 'success',
      run_number: undefined,
      run_attempt: undefined,
    }),
    rawRun(104, {
      display_title: longTitle,
      status: 'pending',
      html_url: 'http://github.com/insecure',
      head_branch: '',
      event: '',
    }),
    rawRun(105, { status: 'completed', conclusion: 'failure', conclusion_extra: 'leak-me-conclusion' }),
    rawRun(106, { status: 'completed', conclusion: 'cancelled' }),
    rawRun(107, { status: 'waiting', display_title: 'waiting run' }),
    rawRun(108, { status: 'requested', display_title: 'requested run' }),
    rawRun(109, { status: 'pending', display_title: 'pending-2' }),
  ];

  const tracker = makeTracker(async (url) => {
    assert.equal(url, 'https://api.github.com/repos/octo-org/xiaowang/actions/workflows/testhub-agent.yml/runs?per_page=30&page=1');
    assert.ok(!url.includes('status='), 'list URL 不得带 status query 参数');
    return jsonResponse(200, { workflow_runs: raw, total_count: raw.length }, {
      etag: '"v1"',
      'x-ratelimit-remaining': '150', // < 200，不应触发 jobs 请求
      'x-ratelimit-reset': '1700003600',
    });
  });

  const reader = createGhRunsReader({ config: baseConfig(), fetchImpl: tracker.fetchImpl, nowImpl: () => T0 });
  await reader.refresh();
  const snap = reader.getSnapshot();

  assert.equal(snap.ok, true);
  assert.equal(snap.configured, true);
  assert.equal(snap.stale, false);
  assert.equal(snap.errorCode, null);
  assert.equal(snap.fetchedAt, T0);
  assert.deepEqual(snap.rateLimit, { remaining: 150, resetAtMs: 1700003600 * 1000 });

  // active: 101(in_progress), 102(queued), 104(pending), 107(waiting), 108(requested), 109(pending)
  assert.deepEqual(snap.active.map((r) => r.id), [101, 102, 104, 107, 108, 109]);
  assert.deepEqual(snap.completed.map((r) => r.id), [103, 105, 106]);
  assert.deepEqual(snap.completed.map((r) => r.conclusion), ['success', 'failure', 'cancelled']);

  for (const run of [...snap.active, ...snap.completed]) {
    assert.deepEqual(Object.keys(run).sort(), RUN_KEYS, `run ${run.id} 字段必须严格为白名单`);
  }

  const byId = new Map([...snap.active, ...snap.completed].map((r) => [r.id, r]));
  assert.equal(byId.get(101).slot, 'gh-01');
  assert.equal(byId.get(101).runNumber, 7);
  assert.equal(byId.get(101).runAttempt, 2);
  assert.equal(byId.get(101).htmlUrl, 'https://github.com/octo-org/xiaowang/actions/runs/101');
  assert.equal(byId.get(102).slot, 'gh-02');
  assert.equal(byId.get(102).htmlUrl, null, '非 github.com 的 html_url 必须置 null');
  assert.equal(byId.get(103).title, 'legacy workflow run', 'display_title 为空时回退 name');
  assert.equal(byId.get(103).runNumber, 0);
  assert.equal(byId.get(103).runAttempt, 1);
  assert.equal(byId.get(104).title.length, 200);
  assert.equal(byId.get(104).htmlUrl, null);
  assert.equal(byId.get(104).headBranch, null);
  assert.equal(byId.get(104).event, null);
  assert.equal(byId.get(105).slot, null);

  const json = JSON.stringify(snap);
  assert.ok(!json.includes(TOKEN), '返回快照绝不能包含 token');
  assert.ok(!json.includes('leak-me'), '注入的多余字段绝不能泄露');
  assert.equal(tracker.jobsCalls().length, 0, 'rate limit remaining < 200 时不得调用 Jobs API');

  const req = tracker.listCalls()[0].opts;
  assert.equal(req.headers.accept, 'application/vnd.github+json');
  assert.equal(req.headers['x-github-api-version'], '2022-11-28');
  assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(req.redirect, 'error');
  assert.ok(req.signal instanceof AbortSignal);

  // workflow_runs 超过 30 条按原顺序截断
  const many = Array.from({ length: 35 }, (_, i) => rawRun(1000 + i));
  const tracker2 = makeTracker(async () => jsonResponse(200, { workflow_runs: many }, { 'x-ratelimit-remaining': '100' }));
  const reader2 = createGhRunsReader({ config: baseConfig(), fetchImpl: tracker2.fetchImpl, nowImpl: () => T0 });
  await reader2.refresh();
  const snap2 = reader2.getSnapshot();
  assert.equal(snap2.active.length, 30);
  assert.equal(snap2.active[0].id, 1000);
  assert.equal(snap2.active[29].id, 1029);
});

test('2b. parseGaSlotFromTitle 纯函数覆盖两种格式与异常输入', () => {
  assert.equal(parseGaSlotFromTitle('TestHub GA gh-01'), 'gh-01');
  assert.equal(parseGaSlotFromTitle('TestHub GA   gh-02.A_b-1'), 'gh-02.A_b-1');
  assert.equal(parseGaSlotFromTitle('Cloud TestAgent (gh-03)'), 'gh-03');
  assert.equal(parseGaSlotFromTitle('Cloud TestAgent (slot-9_x)'), 'slot-9_x');
  for (const bad of ['', 'TestHub GA', 'TestHub GA ', 'TestHub GA gh 01', 'Cloud TestAgent ()', 'prefix TestHub GA gh-01', 'Cloud TestAgent (a) tail', null, undefined, 123]) {
    assert.equal(parseGaSlotFromTitle(bad), null, `应返回 null: ${String(bad)}`);
  }
});

test('3. getSnapshot 同步返回并 lazy 后台刷新、single-flight 去重、TTL 内不重复请求、invalidate 强制刷新与快照防篡改', async () => {
  let now = T0;
  const pending = [];
  let fetchCounter = 0;
  const fetchImpl = (url) => {
    fetchCounter += 1;
    return new Promise((resolve) => {
      pending.push(() => resolve(jsonResponse(200, {
        workflow_runs: [rawRun(1, { display_title: `TestHub GA gh-0${fetchCounter}` })],
      }, { 'x-ratelimit-remaining': '5000' })));
    });
  };

  const reader = createGhRunsReader({ config: baseConfig(), fetchImpl, ttlMs: TTL_MS, nowImpl: () => now });

  // 首次 getSnapshot 同步返回空缓存对象，并触发后台刷新
  const first = reader.getSnapshot();
  assert.equal(typeof first.then, 'undefined');
  assert.deepEqual(first.active, []);
  assert.equal(first.fetchedAt, null);

  // 并发 10 个 refresh() + 多个 getSnapshot() 只产生 1 个上游 list 请求，且共享同一 inflight Promise
  const refreshes = Array.from({ length: 10 }, () => reader.refresh());
  assert.equal(refreshes[0], refreshes[9], '并发 refresh 应返回同一个 inflight Promise');
  for (let i = 0; i < 5; i++) reader.getSnapshot();
  await tick();
  assert.equal(fetchCounter, 1, 'single-flight 下只应发出 1 个 list 请求');

  pending.shift()();
  const settled = await Promise.all(refreshes);
  assert.equal(settled[0].ok, true);
  assert.equal(settled[0].active.length, 1);
  assert.equal(settled[0].active[0].slot, 'gh-01');

  // 外部篡改返回对象不影响内部缓存
  first.active.push({ id: 999 });
  const cached = reader.getSnapshot();
  cached.active[0].title = 'MUTATED';
  cached.active.length = 0;
  const clean = reader.getSnapshot();
  assert.equal(clean.active.length, 1);
  assert.equal(clean.active[0].title, 'TestHub GA gh-01');

  // TTL 内 getSnapshot 不触发新请求
  now += TTL_MS - 1;
  for (let i = 0; i < 5; i++) reader.getSnapshot();
  await tick();
  assert.equal(fetchCounter, 1, 'TTL 内不应重复请求');

  // TTL 到期：getSnapshot 立即同步返回旧缓存并后台发起新请求
  now += 2;
  const staleSnapshot = reader.getSnapshot();
  assert.equal(typeof staleSnapshot.then, 'undefined');
  assert.equal(staleSnapshot.active.length, 1, '后台刷新期间立即返回已有缓存');
  await tick();
  assert.equal(fetchCounter, 2, 'TTL 到期应触发一次后台刷新');
  // 后台刷新 inflight 期间再次 getSnapshot / refresh 不重复发请求
  reader.getSnapshot();
  const joined = reader.refresh();
  pending.shift()();
  await joined;
  assert.equal(fetchCounter, 2);
  assert.equal(reader.getSnapshot().active[0].title, 'TestHub GA gh-02');

  // TTL 内 invalidate() 立即强制刷新并返回 Promise
  now += 100;
  const invPromise = reader.invalidate();
  assert.equal(typeof invPromise.then, 'function');
  await tick();
  assert.equal(fetchCounter, 3, 'invalidate 应忽略 TTL 强制刷新');
  pending.shift()();
  const afterInv = await invPromise;
  assert.equal(afterInv.active[0].title, 'TestHub GA gh-03');
});

test('4. If-None-Match 发送与 304 保留缓存、更新 fetchedAt 与 rateLimit', async () => {
  let now = T0;
  let n = 0;
  const tracker = makeTracker(async (url, opts) => {
    n += 1;
    if (n === 1) {
      assert.equal(opts.headers['if-none-match'], undefined, '无 ETag 时不发送 If-None-Match');
      return jsonResponse(200, { workflow_runs: [rawRun(11, { display_title: 'TestHub GA gh-01' })] }, {
        etag: '"etag-v1"',
        'x-ratelimit-remaining': '4999',
        'x-ratelimit-reset': '1700003600',
      });
    }
    assert.equal(opts.headers['if-none-match'], '"etag-v1"', '有 ETag 时必须发送 If-None-Match');
    return {
      status: 304,
      headers: new Headers({ etag: '"etag-v1"', 'x-ratelimit-remaining': '4998' }),
      async json() { throw new Error('304 must not read json body'); },
    };
  });

  const reader = createGhRunsReader({ config: baseConfig(), fetchImpl: tracker.fetchImpl, nowImpl: () => now });
  await reader.refresh();
  const s1 = reader.getSnapshot();
  assert.equal(s1.fetchedAt, T0);
  assert.equal(s1.active[0].slot, 'gh-01');
  assert.deepEqual(s1.rateLimit, { remaining: 4999, resetAtMs: 1700003600 * 1000 });

  now = T0 + 25_000;
  await reader.refresh();
  const s2 = reader.getSnapshot();
  assert.equal(s2.ok, true);
  assert.equal(s2.stale, false);
  assert.equal(s2.errorCode, null);
  assert.equal(s2.fetchedAt, T0 + 25_000, '304 必须更新 fetchedAt');
  assert.equal(s2.active.length, 1);
  assert.equal(s2.active[0].id, 11);
  assert.equal(s2.active[0].slot, 'gh-01');
  assert.equal(s2.rateLimit.remaining, 4998);
  assert.equal(tracker.listCalls().length, 2);

  // 304 后 lastAttemptAt 更新，TTL 内不再发请求
  now += 10_000;
  reader.getSnapshot();
  await tick();
  assert.equal(tracker.listCalls().length, 2);
});

test('5. 403/429 rate limit 退避（x-ratelimit-reset / retry-after / 缺失兜底 60s）内 TTL 到期不重试，保留旧 runs 并 stale:true', async () => {
  let now = T0;
  let mode = 'ok';
  let resetSec = '';
  let retryAfter = '90';
  const tracker = makeTracker(async () => {
    if (mode === 'ok') {
      return jsonResponse(200, {
        workflow_runs: [
          rawRun(1, { display_title: 'TestHub GA gh-01', status: 'in_progress' }),
          rawRun(2, { display_title: 'Cloud TestAgent (gh-02)', status: 'completed', conclusion: 'success' }),
        ],
      }, { 'x-ratelimit-remaining': '1000' });
    }
    return jsonResponse(403, { message: 'rate limit exceeded' }, {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': resetSec,
      ...(retryAfter ? { 'retry-after': retryAfter } : {}),
    });
  });

  const reader = createGhRunsReader({ config: baseConfig(), fetchImpl: tracker.fetchImpl, ttlMs: TTL_MS, nowImpl: () => now });
  await reader.refresh();
  assert.equal(reader.getSnapshot().active.length, 1);

  now = T0 + 30_000; // TTL 到期
  const failAt = now;
  resetSec = String(Math.floor((failAt + 120_000) / 1000)); // failAt + 120s
  retryAfter = '90'; // max(now+90s, reset=now+120s) + 2s = now + 122s
  mode = 'limited';

  // getSnapshot 在 TTL 到期且未退避时自动触发后台刷新
  const before = reader.getSnapshot();
  assert.equal(before.stale, false);
  await reader.refresh(); // 汇合 inflight，确保后台 403 已完成

  const failed = reader.getSnapshot();
  assert.equal(tracker.listCalls().length, 2);
  assert.equal(failed.stale, true);
  assert.equal(failed.ok, false);
  assert.ok(['HTTP_403', 'RATE_LIMITED'].includes(failed.errorCode));
  assert.equal(typeof failed.errorCode, 'string');
  assert.equal(failed.active.length, 1, '403 后必须保留旧 active runs');
  assert.equal(failed.completed.length, 1, '403 后必须保留旧 completed runs');
  assert.equal(failed.active[0].slot, 'gh-01');

  // TTL 已到期但仍在退避期：多次 getSnapshot 均不得重试
  now = failAt + TTL_MS + 5_000;
  for (let i = 0; i < 5; i++) reader.getSnapshot();
  await tick();
  assert.equal(tracker.listCalls().length, 2, '退避期内即使 TTL 到期也不得提前重试');

  now = failAt + 121_999;
  reader.getSnapshot();
  await tick();
  assert.equal(tracker.listCalls().length, 2);

  // 退避结束后恢复请求
  mode = 'ok';
  now = failAt + 122_001;
  reader.getSnapshot();
  await reader.refresh();
  assert.equal(tracker.listCalls().length, 3, '退避结束后 getSnapshot 应恢复后台刷新');
  assert.equal(reader.getSnapshot().stale, false);
  assert.equal(reader.getSnapshot().ok, true);

  // 缺失退避头时兜底 60s；429 标识 RATE_LIMITED
  const tracker2 = makeTracker(async () => jsonResponse(429, {}, {}));
  let now2 = T0;
  const reader2 = createGhRunsReader({ config: baseConfig(), fetchImpl: tracker2.fetchImpl, ttlMs: TTL_MS, nowImpl: () => now2 });
  await reader2.refresh();
  const tFail2 = now2;
  assert.equal(reader2.getSnapshot().errorCode, 'RATE_LIMITED');
  now2 = tFail2 + 59_999;
  reader2.getSnapshot();
  await tick();
  assert.equal(tracker2.listCalls().length, 1, '缺失 retry-after/reset 时应退避 60s');
  now2 = tFail2 + 60_001;
  reader2.getSnapshot();
  await reader2.refresh();
  assert.equal(tracker2.listCalls().length, 2);
});

test('6. 网络失败/500/非法负载保留旧缓存，指数退避 5 次封顶 5 分钟，token 绝不出现在返回或 JSON 中', async () => {
  let now = T0;
  let behavior = 'ok';
  const tracker = makeTracker(async () => {
    if (behavior === 'ok') {
      return jsonResponse(200, {
        workflow_runs: [rawRun(50, { display_title: 'TestHub GA gh-01' })],
      }, { 'x-ratelimit-remaining': '5000' });
    }
    if (behavior === 'network') throw new Error(`connection reset by peer authorization=Bearer ${TOKEN}`);
    if (behavior === '500') {
      return {
        status: 500,
        headers: { 'x-ratelimit-remaining': '4990' }, // 纯对象 headers 兼容
        async text() { return `Internal Error token=${TOKEN}`; },
        async json() { throw new Error(TOKEN); },
      };
    }
    if (behavior === 'bad-json') return jsonResponse(200, { workflow_runs: 'not-an-array', token: TOKEN });
    throw new Error(`unexpected behavior ${behavior}`);
  });

  const reader = createGhRunsReader({ config: baseConfig(), fetchImpl: tracker.fetchImpl, ttlMs: TTL_MS, nowImpl: () => now });
  await reader.refresh();
  assert.equal(reader.getSnapshot().ok, true);
  assert.equal(reader.getSnapshot().active.length, 1);

  behavior = 'network';
  now += TTL_MS + 1_000;
  await reader.invalidate(); // failure 1: backoff 30s
  let s = reader.getSnapshot();
  assert.equal(s.stale, true);
  assert.equal(s.ok, false);
  assert.equal(s.errorCode, 'NETWORK');
  assert.equal(s.active.length, 1, '网络失败必须保留旧 runs');
  assert.ok(!JSON.stringify(s).includes(TOKEN));

  // 退避 30s 内 TTL 已过仍不重试
  const f1 = now;
  now = f1 + TTL_MS;
  reader.getSnapshot();
  await tick();
  assert.equal(tracker.listCalls().length, 2);

  now = f1 + 30_001;
  behavior = '500';
  await reader.invalidate(); // failure 2: backoff 60s
  s = reader.getSnapshot();
  assert.equal(s.errorCode, 'HTTP_500');
  assert.equal(s.stale, true);
  assert.equal(s.active.length, 1);
  assert.ok(!JSON.stringify(s).includes(TOKEN));

  const f2 = now;
  now = f2 + 59_999;
  reader.getSnapshot();
  await tick();
  assert.equal(tracker.listCalls().length, 3, 'failure 2 退避应为 60s');

  now = f2 + 60_001;
  await reader.invalidate(); // failure 3: backoff 120s
  assert.equal(reader.getSnapshot().errorCode, 'HTTP_500');
  const f3 = now;
  now = f3 + 20_000; // 仅过 TTL，未过 120s 退避
  reader.getSnapshot();
  await tick();
  assert.equal(tracker.listCalls().length, 4);

  now = f3 + 120_001;
  behavior = 'bad-json'; // workflow_runs 非数组视为错误
  await reader.invalidate(); // failure 4: backoff min(30*8, 300) = 240s
  s = reader.getSnapshot();
  assert.equal(s.stale, true);
  assert.equal(s.active.length, 1, '非法 workflow_runs 也必须保留旧缓存');
  assert.ok(!JSON.stringify(s).includes(TOKEN));
  const f4 = now;
  now = f4 + 239_999;
  reader.getSnapshot();
  await tick();
  assert.equal(tracker.listCalls().length, 5, 'failure 4 退避应为 240s');

  now = f4 + 240_001;
  behavior = '500';
  await reader.invalidate(); // failure 5: 未封顶为 480s，封顶应为 300s
  assert.equal(reader.getSnapshot().stale, true);
  const f5 = now;
  now = f5 + 299_000;
  reader.getSnapshot();
  await tick();
  assert.equal(tracker.listCalls().length, 6, 'failure 5 退避不应短于 5 分钟');

  // 若未封顶（480s）此处不会触发请求；封顶 300s 时此处必须已可重试
  now = f5 + 300_001;
  reader.getSnapshot();
  await reader.refresh(); // 汇合 inflight -> failure 6 也在 300_001 处完成
  assert.equal(tracker.listCalls().length, 7, 'failure 5 退避必须在 5 分钟封顶到期后放行');

  const f6 = now;
  now = f6 + 300_001;
  reader.getSnapshot();
  await reader.refresh();
  assert.equal(tracker.listCalls().length, 8, 'failure 6 退避仍须封顶在 5 分钟');

  // 从未成功过的 reader 失败时 active/completed 为空、fetchedAt 为 null 且不泄露 token
  const fresh = createGhRunsReader({
    config: baseConfig(),
    fetchImpl: async () => { throw new Error(TOKEN); },
    nowImpl: () => T0,
  });
  await fresh.refresh();
  const fs = fresh.getSnapshot();
  assert.equal(fs.ok, false);
  assert.equal(fs.fetchedAt, null);
  assert.deepEqual(fs.active, []);
  assert.deepEqual(fs.completed, []);
  assert.ok(!JSON.stringify(fs).includes(TOKEN));
});

test('7. Jobs API 回填 slot（仅活跃未知、最新至多 3 个、正缓存永久/负缓存 10s）与 recentDispatches 时间窗兜底', async () => {
  let now = T0;
  const iso = (ms) => new Date(ms).toISOString();

  const created = {
    203: T0 - 20 * 60_000,
    202: T0 - 40 * 60_000,
    201: T0 - 60 * 60_000,
    103: T0 - 80 * 60_000,
    102: T0 - 100 * 60_000,
    101: T0 - 120 * 60_000,
    302: T0 - 5 * 60_000,
  };

  // 各 run 的 created_at 间隔拉大，确保不同 run 的 5 分钟窗口互不重叠
  const listRuns = [
    rawRun(101, { display_title: 'legacy', created_at: iso(created[101]), status: 'in_progress' }),
    rawRun(201, { display_title: 'legacy', created_at: iso(created[201]), status: 'in_progress' }),
    rawRun(302, { display_title: 'legacy', created_at: iso(created[302]), status: 'completed', conclusion: 'success' }),
    rawRun(102, { display_title: 'legacy', created_at: iso(created[102]), status: 'queued' }),
    rawRun(203, { display_title: 'legacy', created_at: iso(created[203]), status: 'waiting' }),
    rawRun(301, { display_title: 'TestHub GA gh-01', created_at: iso(T0 - 60_000), status: 'in_progress' }),
    rawRun(103, { display_title: 'legacy', created_at: iso(created[103]), status: 'pending' }),
    rawRun(202, { display_title: 'legacy', created_at: iso(created[202]), status: 'in_progress' }),
  ];

  // recentDispatches 兜底测试数据：
  // - 101: 相差 30s -> 命中 gh-101-dispatch
  // - 102: 同时有相差 2min 的 gh-102-far 与相差 10s 的 gh-102-near -> 选最近的 gh-102-near
  // - 103: 恰好相差 5*60_000ms（不满足严格 <）-> 不匹配，slot 保持 null
  // - 202: Jobs 负结果后兜底命中 gh-202-dispatch；下一轮 Jobs 成功时 Jobs 优先于 dispatch
  // - 201: 首轮 Jobs 500（非负缓存），先走 dispatch；次轮 Jobs 重试成功得到 gh-99
  const dispatches = [
    { slot: 'gh-101-dispatch', atMs: created[101] + 30_000 },
    { slot: 'gh-102-far', atMs: created[102] - 2 * 60_000 },
    { slot: 'gh-102-near', atMs: created[102] + 10_000 },
    { slot: 'gh-103-boundary', atMs: created[103] - 5 * 60_000 },
    { slot: 'gh-201-dispatch', atMs: created[201] + 40_000 },
    { slot: 'gh-202-dispatch', atMs: created[202] - 60_000 },
    { slot: 'gh-302-dispatch', atMs: created[302] + 15_000 },
  ];

  let round = 1;
  const tracker = makeTracker(async (url) => {
    if (url.includes('/jobs?')) {
      if (url.includes('/runs/203/jobs')) {
        if (round === 1) return jsonResponse(200, { jobs: [{ name: 'Set up job' }, { name: 'Cloud TestAgent (gh-03)' }] });
        return jsonResponse(200, { jobs: [{ name: 'Cloud TestAgent (gh-XX)' }] });
      }
      if (url.includes('/runs/202/jobs')) {
        if (round === 1) return jsonResponse(200, { jobs: [{ name: 'build & test (ubuntu-latest)' }] });
        return jsonResponse(200, { jobs: [{ name: 'Cloud TestAgent (gh-08)' }] });
      }
      if (url.includes('/runs/201/jobs')) {
        if (round === 1) return jsonResponse(500, { message: 'boom' });
        return jsonResponse(200, { jobs: [{ name: 'Cloud TestAgent (gh-99)' }] });
      }
      return jsonResponse(200, { jobs: [{ name: 'generic build step (no slot label)' }] });
    }
    return jsonResponse(200, { workflow_runs: listRuns }, { 'x-ratelimit-remaining': '500' });
  });

  const reader = createGhRunsReader({
    config: baseConfig(),
    fetchImpl: tracker.fetchImpl,
    recentDispatches: () => dispatches,
    nowImpl: () => now,
  });

  await reader.refresh();
  const s1 = reader.getSnapshot();
  assert.equal(s1.ok, true, '单个 Jobs 查询失败不得导致整轮 list 失败');
  assert.equal(s1.stale, false);

  // 活跃分桶保持 workflow_runs 原相对顺序
  assert.deepEqual(s1.active.map((r) => r.id), [101, 201, 102, 203, 301, 103, 202]);
  assert.deepEqual(s1.completed.map((r) => r.id), [302]);

  const slotOf = (snap, id) => [...snap.active, ...snap.completed].find((r) => r.id === id)?.slot;
  assert.equal(slotOf(s1, 301), 'gh-01', '标题可解析 slot');
  assert.equal(slotOf(s1, 203), 'gh-03', '最新第 1 个未知活跃 run 经 Jobs 回填');
  assert.equal(slotOf(s1, 202), 'gh-202-dispatch', 'Jobs 负结果后走 recentDispatches 兜底');
  assert.equal(slotOf(s1, 201), 'gh-201-dispatch', 'Jobs 500 后走 recentDispatches 兜底');
  assert.equal(slotOf(s1, 103), null, '相差恰好 5 分钟不满足严格 <，且不查第 4 名之后的 Jobs');
  assert.equal(slotOf(s1, 102), 'gh-102-near', '选择时间差最近且在窗口内的 dispatch');
  assert.equal(slotOf(s1, 101), 'gh-101-dispatch');
  assert.equal(slotOf(s1, 302), 'gh-302-dispatch', 'completed run 不查 Jobs，但可通过 dispatch 时间窗兜底补 slot');

  const jobs1 = tracker.jobsCalls().map((c) => c.url);
  assert.equal(jobs1.length, 3, '每轮最多查 3 个未知活跃 run');
  assert.deepEqual(
    [...jobs1].sort(),
    [
      'https://api.github.com/repos/octo-org/xiaowang/actions/runs/201/jobs?per_page=10',
      'https://api.github.com/repos/octo-org/xiaowang/actions/runs/202/jobs?per_page=10',
      'https://api.github.com/repos/octo-org/xiaowang/actions/runs/203/jobs?per_page=10',
    ],
    '只查最新 3 个未知活跃 run，跳过 completed、标题已知与更老的 run',
  );

  // 第 2 轮（2s 后，负缓存 10s 未过期）：
  // - 203 正向永久缓存命中 -> 不再查 Jobs；202 负缓存未过期 -> 不再查 Jobs；
  // - 201 上轮是 500（不缓存负结果）-> 仍在候选前 3 中会被重查，拿到 gh-99。
  round = 2;
  now = T0 + 2_000;
  await reader.invalidate();
  const s2 = reader.getSnapshot();
  const jobs2 = tracker.jobsCalls().slice(jobs1.length).map((c) => c.url);
  assert.ok(jobs2.length <= 3, '第 2 轮 Jobs 查询同样不超过 3 个');
  assert.ok(!jobs2.some((u) => u.includes('/runs/203/jobs')), '正向 slotCache 命中的 run 不再查 Jobs');
  assert.ok(!jobs2.some((u) => u.includes('/runs/202/jobs')), '10s 负缓存内的 run 不重复查 Jobs');
  assert.ok(jobs2.includes('https://api.github.com/repos/octo-org/xiaowang/actions/runs/201/jobs?per_page=10'), 'Jobs 500 不记负缓存，下一轮可重试');
  assert.equal(slotOf(s2, 203), 'gh-03', 'Jobs 解析出的 slot 永久缓存，不随 Jobs 接口后续变化');
  assert.equal(slotOf(s2, 202), 'gh-202-dispatch', '10s 内负结果缓存生效且 dispatch 兜底仍保留');
  assert.equal(slotOf(s2, 201), 'gh-99', 'Jobs 重试成功后 Jobs 结果优先于 dispatch 兜底');
  assert.equal(slotOf(s2, 102), 'gh-102-near');
  assert.equal(slotOf(s2, 103), null);

  // 第 3 轮（15s 后，所有负缓存均已过期）：202 重新查 Jobs 并由 Jobs 结果覆盖 dispatch；201 已入永久缓存不再查
  round = 3;
  now = T0 + 15_000;
  await reader.invalidate();
  const s3 = reader.getSnapshot();
  const jobs3 = tracker.jobsCalls().slice(jobs1.length + jobs2.length).map((c) => c.url);
  assert.ok(jobs3.length <= 3);
  assert.ok(jobs3.includes('https://api.github.com/repos/octo-org/xiaowang/actions/runs/202/jobs?per_page=10'), '负缓存过期后重新查询 Jobs');
  assert.ok(!jobs3.some((u) => u.includes('/runs/201/jobs')), '201 已在第 2 轮经 Jobs 写入永久缓存');
  assert.ok(!jobs3.some((u) => u.includes('/runs/203/jobs')));
  assert.equal(slotOf(s3, 202), 'gh-08', '负缓存过期后 Jobs 结果覆盖 dispatch 兜底');
  assert.equal(slotOf(s3, 201), 'gh-99');
  assert.equal(slotOf(s3, 203), 'gh-03');
});

test('7b. 额外覆盖：slotCache 按 `${id}:${runAttempt}` 隔离，且 remaining 缺失时不查 Jobs', async () => {
  let n = 0;
  const tracker = makeTracker(async (url) => {
    if (url.includes('/jobs?')) throw new Error('jobs should not be called without rate limit remaining');
    n += 1;
    // 第一次 run_attempt=1 标题带 slot，第二次 run_attempt=2 同 id 标题不带 slot，证明缓存 key 包含 runAttempt
    const r = n === 1
      ? rawRun(77, { display_title: 'TestHub GA gh-05', run_attempt: 1 })
      : rawRun(77, { display_title: 'legacy retry', run_attempt: 2 });
    return jsonResponse(200, { workflow_runs: [r] }, {}); // 无 x-ratelimit-remaining
  });
  const reader = createGhRunsReader({ config: baseConfig(), fetchImpl: tracker.fetchImpl, nowImpl: () => T0 });
  await reader.refresh();
  assert.equal(reader.getSnapshot().active[0].slot, 'gh-05');
  await reader.invalidate();
  assert.equal(reader.getSnapshot().active[0].slot, null, '不同 run_attempt 不共享 slotCache key');
  assert.equal(tracker.jobsCalls().length, 0);
});
