import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeGithubConfig, planCloudDispatches, dispatchWorkflow } from '../gh-dispatch.mjs';
import { runCloudAgent } from '../testagent/run-cloud.mjs';

// 全部为伪造测试凭据，绝不出网访问 GitHub 或任何真实 Hub。
const GH_TOKEN = 'ghp_fake_test_token_0123456789abcdef';
const AGENT_TOKEN = 'fake-agent-token-for-gh-01-abcdef0123456789';

const testDir = dirname(fileURLToPath(import.meta.url));
const testhubRoot = resolve(testDir, '..');

function withoutGhEnvToken(fn) {
  const had = Object.hasOwn(process.env, 'TESTHUB_GH_TOKEN');
  const saved = process.env.TESTHUB_GH_TOKEN;
  delete process.env.TESTHUB_GH_TOKEN;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (had) process.env.TESTHUB_GH_TOKEN = saved;
      else delete process.env.TESTHUB_GH_TOKEN;
    });
}

function cloudUnits(count, extra = {}) {
  return Array.from({ length: count }, (_, i) => ({ unitId: `u-${i}`, state: 'pending', cloudEligible: true, ...extra }));
}

test('normalizeGithubConfig defaults, validation, clamping, env token and idempotence', () => {
  const expectedDefaults = {
    enabled: false,
    owner: '',
    repo: '',
    workflowId: 'test.yml',
    ref: 'main',
    apiBase: 'https://api.github.com',
    slots: ['gh-01', 'gh-02', 'gh-03', 'gh-04', 'gh-05'],
    maxConcurrentRuns: 5,
    maxConcurrentJobs: 5,
    windowMinutes: 300,
    runnerConcurrency: 2,
    minDispatchIntervalMs: 30_000,
    idleExitSeconds: 60,
    maxRunMinutes: 360,
    token: '',
  };
  assert.deepEqual(normalizeGithubConfig(undefined, {}), expectedDefaults);
  assert.deepEqual(normalizeGithubConfig(null, {}), expectedDefaults);
  assert.deepEqual(normalizeGithubConfig('not-an-object', {}), expectedDefaults);
  assert.deepEqual(normalizeGithubConfig([], {}), expectedDefaults);
  assert.deepEqual(normalizeGithubConfig(123, {}), expectedDefaults);

  // token 优先级与合法性（>=16 可见 ASCII 字符），env 仅在 raw.token 非法/缺失时兜底
  assert.equal(normalizeGithubConfig({}, { TESTHUB_GH_TOKEN: GH_TOKEN }).token, GH_TOKEN);
  assert.equal(normalizeGithubConfig({ token: 'too-short' }, { TESTHUB_GH_TOKEN: GH_TOKEN }).token, GH_TOKEN);
  assert.equal(normalizeGithubConfig({ token: 'has space in token 123456' }, { TESTHUB_GH_TOKEN: GH_TOKEN }).token, GH_TOKEN);
  assert.equal(normalizeGithubConfig({ token: 'custom-valid-token-987654321' }, { TESTHUB_GH_TOKEN: GH_TOKEN }).token, 'custom-valid-token-987654321');
  assert.equal(normalizeGithubConfig({ token: 'bad' }, { TESTHUB_GH_TOKEN: 'also-bad' }).token, '');

  const n = normalizeGithubConfig({
    enabled: 1, // 只有严格 === true 才开启
    owner: '-bad-owner',
    repo: 'a..b',
    workflowId: 'bad workflow name.yml',
    ref: 'feature/x/',
    apiBase: 'http://evil.example.com/',
    slots: [],
    maxConcurrentRuns: 99,
    minDispatchIntervalMs: -100,
    idleExitSeconds: 2,
    maxRunMinutes: 500,
  }, {});
  assert.equal(n.enabled, false);
  assert.equal(n.owner, '');
  assert.equal(n.repo, '');
  assert.equal(n.workflowId, 'test.yml');
  assert.equal(n.ref, 'main');
  assert.equal(n.apiBase, 'https://api.github.com');
  assert.deepEqual(n.slots, ['gh-01', 'gh-02', 'gh-03', 'gh-04', 'gh-05']);
  assert.equal(n.maxConcurrentRuns, 32);
  assert.equal(n.minDispatchIntervalMs, 0);
  assert.equal(n.idleExitSeconds, 10);
  assert.equal(n.maxRunMinutes, 360);

  assert.equal(normalizeGithubConfig({ enabled: true }, {}).enabled, true);
  assert.equal(normalizeGithubConfig({ owner: 'Octo-Org_1' }, {}).owner, ''); // owner 不允许下划线
  assert.equal(normalizeGithubConfig({ owner: 'Octo-Org' }, {}).owner, 'Octo-Org');
  assert.equal(normalizeGithubConfig({ repo: 'My.Repo_name-2' }, {}).repo, 'My.Repo_name-2');
  assert.equal(normalizeGithubConfig({ repo: 'a'.repeat(101) }, {}).repo, '');
  assert.equal(normalizeGithubConfig({ workflowId: 'ci.yaml' }, {}).workflowId, 'ci.yaml');
  assert.equal(normalizeGithubConfig({ workflowId: '123456' }, {}).workflowId, '123456');
  assert.equal(normalizeGithubConfig({ ref: 'a..b' }, {}).ref, 'main');
  assert.equal(normalizeGithubConfig({ ref: '.hidden' }, {}).ref, 'main');
  assert.equal(normalizeGithubConfig({ ref: 'release.lock' }, {}).ref, 'main');
  assert.equal(normalizeGithubConfig({ ref: 'feat/202612-71' }, {}).ref, 'feat/202612-71');
  assert.equal(normalizeGithubConfig({ apiBase: 'https://ghe.example.com/api/v3/' }, {}).apiBase, 'https://ghe.example.com/api/v3');
  assert.equal(normalizeGithubConfig({ apiBase: 'http://127.0.0.1:18080/' }, {}).apiBase, 'http://127.0.0.1:18080');

  assert.deepEqual(normalizeGithubConfig({ slots: ['gh-01', 'gh-01', 'bad slot', 'gh-02', 'gh-01.1'] }, {}).slots,
    ['gh-01', 'gh-02', 'gh-01.1']);
  assert.deepEqual(normalizeGithubConfig({ slots: ['!!!invalid'] }, {}).slots, ['gh-01', 'gh-02', 'gh-03', 'gh-04', 'gh-05']);
  assert.equal(normalizeGithubConfig({ slots: Array.from({ length: 50 }, (_, i) => `s-${i}`) }, {}).slots.length, 32);

  assert.equal(normalizeGithubConfig({ maxConcurrentRuns: 0 }, {}).maxConcurrentRuns, 1);
  assert.equal(normalizeGithubConfig({ maxConcurrentRuns: NaN }, {}).maxConcurrentRuns, 5);
  assert.equal(normalizeGithubConfig({ maxConcurrentRuns: null }, {}).maxConcurrentRuns, 5);
  assert.equal(normalizeGithubConfig({ maxConcurrentJobs: 0 }, {}).maxConcurrentJobs, 1);
  assert.equal(normalizeGithubConfig({ maxConcurrentJobs: 999 }, {}).maxConcurrentJobs, 256);
  assert.equal(normalizeGithubConfig({ maxConcurrentJobs: undefined }, {}).maxConcurrentJobs, 5);
  assert.equal(normalizeGithubConfig({ windowMinutes: 1 }, {}).windowMinutes, 15);
  assert.equal(normalizeGithubConfig({ windowMinutes: 999 }, {}).windowMinutes, 360);
  assert.equal(normalizeGithubConfig({ windowMinutes: undefined }, {}).windowMinutes, 300);
  assert.equal(normalizeGithubConfig({ minDispatchIntervalMs: 999_999 }, {}).minDispatchIntervalMs, 300_000);
  assert.equal(normalizeGithubConfig({ minDispatchIntervalMs: 0 }, {}).minDispatchIntervalMs, 0);
  assert.equal(normalizeGithubConfig({ minDispatchIntervalMs: undefined }, {}).minDispatchIntervalMs, 30_000);
  assert.equal(normalizeGithubConfig({ idleExitSeconds: 999 }, {}).idleExitSeconds, 600);
  assert.equal(normalizeGithubConfig({ maxRunMinutes: 1 }, {}).maxRunMinutes, 5);

  const once = normalizeGithubConfig({ enabled: true, token: GH_TOKEN, ref: 'feat/202612-71' }, {});
  assert.deepEqual(normalizeGithubConfig(once, {}), once, 'normalizeGithubConfig is idempotent and keeps token');
});

test('planCloudDispatches gates: disabled, no-token, interval-hold, no-cloud-pending', async () => {
  await withoutGhEnvToken(() => {
    const units = cloudUnits(3);
    assert.deepEqual(
      planCloudDispatches({ config: { enabled: false, token: GH_TOKEN }, units }),
      { toTrigger: [], reason: 'disabled' },
    );
    assert.deepEqual(
      planCloudDispatches({ config: { enabled: true, token: '' }, units }),
      { toTrigger: [], reason: 'no-token' },
    );

    const cfg = { enabled: true, token: GH_TOKEN, minDispatchIntervalMs: 30_000 };
    assert.deepEqual(
      planCloudDispatches({ config: cfg, units, nowMs: 10_000 + 29_999, lastDispatchAtMs: 10_000 }),
      { toTrigger: [], reason: 'interval-hold' },
    );
    // 到达间隔即放行；minDispatchIntervalMs: 0 在测试中不做间隔拦截
    assert.equal(planCloudDispatches({ config: cfg, units, nowMs: 40_000, lastDispatchAtMs: 10_000 }).reason, 'dispatch');
    assert.equal(planCloudDispatches({ config: { ...cfg, minDispatchIntervalMs: 0 }, units, nowMs: 10_000, lastDispatchAtMs: 10_000 }).reason, 'dispatch');

    assert.deepEqual(
      planCloudDispatches({ config: cfg, units: [], nowMs: 50_000 }),
      { toTrigger: [], reason: 'no-cloud-pending' },
    );
    assert.deepEqual(
      planCloudDispatches({
        config: cfg,
        units: [
          { state: 'running', cloudEligible: true },
          { state: 'pending', cloudEligible: false },
          { state: 'pending', spec: { cloudEligible: false, requireLabels: ['gpu'] } },
          { state: 'passed', spec: { cloudEligible: true } },
        ],
        nowMs: 50_000,
      }),
      { toTrigger: [], reason: 'no-cloud-pending' },
    );
    return undefined;
  });
});

test('planCloudDispatches slot occupancy, cloud eligibility matching and concurrency caps', () => {
  const cfg = { enabled: true, token: GH_TOKEN, minDispatchIntervalMs: 0 };

  // 三种云端可执行判定：u.cloudEligible / u.spec.cloudEligible / requireLabels 含 gh-runner
  const mixedUnits = [
    { unitId: 'a', state: 'pending', cloudEligible: true },
    { unitId: 'b', state: 'pending', spec: { cloudEligible: true } },
    { unitId: 'c', state: 'pending', requireLabels: ['gh-runner'] },
    { unitId: 'd', state: 'pending', spec: { requireLabels: ['gh-runner', 'linux'] } },
  ];
  assert.deepEqual(planCloudDispatches({ config: cfg, units: mixedUnits }), {
    toTrigger: ['gh-01', 'gh-02', 'gh-03', 'gh-04'],
    reason: 'dispatch',
  });

  // online=true 占用；offline 但 running/reserved（兼容数字与数组）仍占用绝不重派；online 即便 running=0 也占用
  const nodes = [
    { machineId: 'gh-01', online: true, running: 0, reserved: 0 },
    { machineId: 'gh-02', online: false, running: 2, reserved: 0 },
    { machineId: 'gh-03', online: false, running: 0, reserved: ['unit-x'] },
    { machineId: 'gh-04', online: false, running: [], reserved: 0 },
  ];
  // 5 个默认槽位下 gh-01..03 占用、gh-04 空闲，gh-05 未连接 → 派发 gh-04、gh-05
  assert.deepEqual(planCloudDispatches({ config: cfg, nodes, units: cloudUnits(20) }), {
    toTrigger: ['gh-04', 'gh-05'],
    reason: 'dispatch',
  });

  // 账号并发 Job 上限 maxConcurrentJobs 与 maxConcurrentRuns 共同限制可派发槽数
  assert.deepEqual(
    planCloudDispatches({ config: { ...cfg, maxConcurrentRuns: 5, maxConcurrentJobs: 3 }, nodes: [], units: cloudUnits(20) }),
    { toTrigger: ['gh-01', 'gh-02', 'gh-03'], reason: 'dispatch' },
  );

  // pendingCloud=1 时最多只补 1 个槽
  assert.deepEqual(planCloudDispatches({ config: cfg, nodes: [], units: cloudUnits(1) }), {
    toTrigger: ['gh-01'],
    reason: 'dispatch',
  });

  // maxConcurrentRuns 限制与 occupied 扣减
  assert.deepEqual(
    planCloudDispatches({ config: { ...cfg, maxConcurrentRuns: 2 }, nodes: [], units: cloudUnits(10) }),
    { toTrigger: ['gh-01', 'gh-02'], reason: 'dispatch' },
  );
  assert.deepEqual(
    planCloudDispatches({
      config: { ...cfg, maxConcurrentRuns: 4 },
      nodes: nodes.slice(0, 3),
      units: cloudUnits(10),
    }),
    { toTrigger: ['gh-04'], reason: 'dispatch' },
  );
  assert.deepEqual(
    planCloudDispatches({
      config: { ...cfg, maxConcurrentRuns: 4 },
      nodes: ['gh-01', 'gh-02', 'gh-03', 'gh-04'].map((machineId) => ({ machineId, online: true })),
      units: cloudUnits(10),
    }),
    { toTrigger: [], reason: 'at-cap-or-no-free-slot' },
  );

  // 单次最多补 8 个防抖（即便 maxConcurrentRuns 与 slots 更大；保证默认 5 槽可一轮补齐）
  const twelveSlots = Array.from({ length: 12 }, (_, i) => `gh-${String(i + 1).padStart(2, '0')}`);
  const capped = planCloudDispatches({
    config: { ...cfg, maxConcurrentRuns: 16, maxConcurrentJobs: 16, slots: twelveSlots },
    nodes: [],
    units: cloudUnits(30),
  });
  assert.equal(capped.toTrigger.length, 8);
  assert.equal(capped.reason, 'dispatch');

  // 传入已 normalize 的配置幂等可用
  const normalized = normalizeGithubConfig({ ...cfg, maxConcurrentRuns: 2 }, {});
  assert.deepEqual(planCloudDispatches({ config: normalized, nodes: [], units: cloudUnits(5) }), {
    toTrigger: ['gh-01', 'gh-02'],
    reason: 'dispatch',
  });
});

test('dispatchWorkflow success path builds exact URL, headers and string inputs without overriding slot', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { status: calls.length === 1 ? 204 : 201 };
  };
  const config = {
    owner: 'octo',
    repo: 'repo.x',
    workflowId: 'testhub-agent.yml',
    ref: 'feat/202612-71',
    apiBase: 'https://api.github.test/',
    idleExitSeconds: 45,
    maxRunMinutes: 30,
    slots: ['gh-01', 'gh-02'],
    token: GH_TOKEN,
  };
  const r1 = await dispatchWorkflow({
    config,
    slot: 'gh-02',
    inputs: { batch_hint: 123, flag: true, note: 'hi', slot: 'gh-99' },
    fetchImpl,
  });
  assert.deepEqual(r1, { ok: true, slot: 'gh-02' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.test/repos/octo/repo.x/actions/workflows/testhub-agent.yml/dispatches');
  const opts = calls[0].opts;
  assert.equal(opts.method, 'POST');
  assert.equal(opts.redirect, 'error');
  assert.ok(opts.signal instanceof AbortSignal);
  assert.deepEqual(opts.headers, {
    authorization: `Bearer ${GH_TOKEN}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'content-type': 'application/json',
  });
  assert.ok(!String(opts.body).includes(GH_TOKEN), 'token never appears in request body');
  const body = JSON.parse(opts.body);
  assert.equal(body.ref, 'feat/202612-71');
  assert.equal(body.inputs.slot, 'gh-02', 'caller inputs cannot override target slot');
  assert.equal(body.inputs.idle_seconds, '45');
  assert.equal(body.inputs.max_minutes, '30');
  assert.equal(body.inputs.batch_hint, '123');
  assert.equal(body.inputs.flag, 'true');
  assert.equal(body.inputs.note, 'hi');
  for (const v of Object.values(body.inputs)) assert.equal(typeof v, 'string');

  const r2 = await dispatchWorkflow({ config, slot: 'gh-01', ref: 'release-1', fetchImpl });
  assert.deepEqual(r2, { ok: true, slot: 'gh-01' });
  assert.equal(JSON.parse(calls[1].opts.body).ref, 'release-1');

  // 数字 workflowId 与 owner/repo 编码
  await dispatchWorkflow({
    config: { owner: 'o', repo: 'r', workflowId: '4242', apiBase: 'https://api.github.com', slots: ['s1'], token: GH_TOKEN },
    slot: 's1',
    fetchImpl,
  });
  assert.equal(calls[2].url, 'https://api.github.com/repos/o/r/actions/workflows/4242/dispatches');
});

test('dispatchWorkflow rejects INVALID_SLOT / NO_GH_TOKEN without calling fetch', async () => {
  await withoutGhEnvToken(async () => {
    let called = 0;
    const fetchImpl = async () => { called += 1; return { status: 204 }; };
    await assert.rejects(
      dispatchWorkflow({ config: { slots: ['gh-01'], token: GH_TOKEN }, slot: 'gh-99', fetchImpl }),
      (err) => err.code === 'INVALID_SLOT' && !err.message.includes(GH_TOKEN),
    );
    await assert.rejects(
      dispatchWorkflow({ config: { slots: ['gh-01'], token: GH_TOKEN }, slot: undefined, fetchImpl }),
      (err) => err.code === 'INVALID_SLOT',
    );
    await assert.rejects(
      dispatchWorkflow({ config: { slots: ['gh-01'], token: '' }, slot: 'gh-01', fetchImpl }),
      (err) => err.code === 'NO_GH_TOKEN' && !err.message.includes(GH_TOKEN),
    );
    assert.equal(called, 0, 'fetch must not be invoked on validation failure');
  });
});

test('dispatchWorkflow HTTP and network errors redact token and set transient/status correctly', async () => {
  const config = { owner: 'o', repo: 'r', slots: ['gh-01'], token: GH_TOKEN };

  const err422 = await dispatchWorkflow({
    config,
    slot: 'gh-01',
    fetchImpl: async () => ({
      status: 422,
      text: async () => JSON.stringify({ message: `bad token ${GH_TOKEN} repeated ${GH_TOKEN}` }),
    }),
  }).then(() => null, (e) => e);
  assert.ok(err422 instanceof Error);
  assert.equal(err422.status, 422);
  assert.equal(err422.transient, false);
  assert.ok(!err422.message.includes(GH_TOKEN), 'HTTP error message must not leak token');
  assert.ok(err422.message.includes('[redacted]'));

  for (const status of [500, 503, 429]) {
    const err = await dispatchWorkflow({
      config,
      slot: 'gh-01',
      fetchImpl: async () => ({ status, text: async () => `server echoed ${GH_TOKEN}` }),
    }).then(() => null, (e) => e);
    assert.ok(err instanceof Error);
    assert.equal(err.status, status);
    assert.equal(err.transient, true, `HTTP ${status} is transient`);
    assert.ok(!err.message.includes(GH_TOKEN));
  }

  const netErr = await dispatchWorkflow({
    config,
    slot: 'gh-01',
    fetchImpl: async () => { throw new TypeError(`connect ECONNREFUSED ${GH_TOKEN}`); },
  }).then(() => null, (e) => e);
  assert.ok(netErr instanceof Error);
  assert.equal(netErr.transient, true);
  assert.ok(!netErr.message.includes(GH_TOKEN));

  const abortErr = await dispatchWorkflow({
    config,
    slot: 'gh-01',
    fetchImpl: async () => { const e = new Error(`aborted ${GH_TOKEN}`); e.name = 'AbortError'; throw e; },
  }).then(() => null, (e) => e);
  assert.ok(abortErr instanceof Error);
  assert.equal(abortErr.transient, true);
  assert.ok(!abortErr.message.includes(GH_TOKEN));
});

function makeAgentConfig() {
  return {
    url: 'https://hub.example.invalid/testhub',
    token: AGENT_TOKEN,
    machineId: 'gh-01',
    dir: '/tmp/gh-runner-work-never-written',
    repos: { xiaowang: { path: '/tmp/gh-runner-seed-never-read', profile: 'xiaowang' } },
    labels: ['gh-runner'],
  };
}

function makeFakeTransport(handler) {
  const calls = [];
  let closeCount = 0;
  const fakeRpc = {
    async call(op, body = {}, options) {
      calls.push({ via: 'rpc', op, body });
      return handler(op, body, options);
    },
    close() { closeCount += 1; },
  };
  const fakePostApi = async (path, body = {}, options) => {
    const op = String(path).replace(/^\/v1\/agent\//, '');
    calls.push({ via: 'postApi', op, body });
    return handler(op, body, options);
  };
  return { deps: { rpc: fakeRpc, postApi: fakePostApi }, calls, get closeCount() { return closeCount; } };
}

function sleepRef(ms) {
  return new Promise((resolveSleep) => { setTimeout(resolveSleep, ms); });
}

function abortPromise(signal) {
  return new Promise((resolveAbort) => {
    if (signal.aborted) { resolveAbort('aborted'); return; }
    signal.addEventListener('abort', () => resolveAbort('aborted'), { once: true });
  });
}

test('runCloudAgent exits on idle after done and failed accept without leaking timers or listeners', async () => {
  const transport = makeFakeTransport((op, body) => {
    if (op === 'pull') return { ok: true, offer: { ledgerUnitId: 'u-1' } };
    if (op === 'accept') return { ok: body.ledgerUnitId !== 'u-reject' };
    return { ok: true };
  });

  const listenersBefore = {
    SIGINT: process.listenerCount('SIGINT'),
    SIGTERM: process.listenerCount('SIGTERM'),
    uncaughtException: process.listenerCount('uncaughtException'),
    unhandledRejection: process.listenerCount('unhandledRejection'),
    exit: process.listenerCount('exit'),
  };

  let observedSignal = null;
  const runAgentImpl = async (cfg, elevated, agentDeps) => {
    assert.equal(cfg.machineId, 'gh-01');
    assert.equal(typeof elevated, 'boolean');
    assert.ok(agentDeps.signal instanceof AbortSignal);
    observedSignal = agentDeps.signal;

    await agentDeps.postApi('/v1/agent/pull', { sessionId: 's1' });
    // accept 走 rpc.call 路径，done 走 postApi 路径，验证两条路共享同一套追踪
    const accepted = await agentDeps.rpc.call('accept', { ledgerUnitId: 'u-1' });
    assert.equal(accepted.ok, true);
    const rejected = await agentDeps.rpc.call('accept', { ledgerUnitId: 'u-reject' });
    assert.equal(rejected.ok, false);
    await agentDeps.postApi('/v1/agent/started', { ledgerUnitId: 'u-1' });
    await sleepRef(100);
    await agentDeps.postApi('/v1/agent/done', { ledgerUnitId: 'u-1', result: { code: 0 } });

    // 此后一直空转，只能靠空闲自退或硬超时 abort 结束
    return abortPromise(agentDeps.signal);
  };

  const start = Date.now();
  await runCloudAgent(makeAgentConfig(), {
    idleSeconds: 1,
    maxMinutes: 10,
    deps: transport.deps,
    runAgentImpl,
  });
  const elapsed = Date.now() - start;

  assert.ok(elapsed < 4_000, `runCloudAgent idle exit within 4s (actual ${elapsed}ms)`);
  assert.ok(elapsed >= 800, `runCloudAgent did not exit prematurely before idle window (actual ${elapsed}ms)`);
  assert.equal(observedSignal?.aborted, true, 'wrapper aborted runAgent signal on idle');
  assert.ok(transport.closeCount >= 1, 'underlying rpc closed on exit');
  assert.deepEqual({
    SIGINT: process.listenerCount('SIGINT'),
    SIGTERM: process.listenerCount('SIGTERM'),
    uncaughtException: process.listenerCount('uncaughtException'),
    unhandledRejection: process.listenerCount('unhandledRejection'),
    exit: process.listenerCount('exit'),
  }, listenersBefore, 'runCloudAgent adds no lingering process listeners');
});

test('runCloudAgent active lease blocks idle; renew rejection releases lease then idle exits', async () => {
  const transport = makeFakeTransport((op) => {
    if (op === 'accept') return { ok: true };
    if (op === 'renew') return { ok: false, code: 'LEASE_REJECTED' };
    return { ok: true };
  });

  let stillAliveWhileBusy = false;
  const runAgentImpl = async (cfg, elevated, agentDeps) => {
    await agentDeps.rpc.call('accept', { ledgerUnitId: 'u-busy' });
    // 距最后活动时间已 > 1s（远超 idleSeconds=0.5s），但 active 非空所以绝不能空闲退出
    await sleepRef(1_200);
    stillAliveWhileBusy = !agentDeps.signal.aborted;
    await agentDeps.postApi('/v1/agent/renew', { ledgerUnitId: 'u-busy' });
    return abortPromise(agentDeps.signal);
  };

  const start = Date.now();
  await runCloudAgent(makeAgentConfig(), {
    idleSeconds: 0.5,
    maxMinutes: 10,
    deps: transport.deps,
    runAgentImpl,
  });
  const elapsed = Date.now() - start;
  assert.equal(stillAliveWhileBusy, true, 'must not abort idle while a unit is still active');
  assert.ok(elapsed < 4_000, `exits after renew rejection clears active (${elapsed}ms)`);
  assert.ok(transport.closeCount >= 1);
});

test('runCloudAgent honors externalSignal abort and maxMinutes hard timeout with clean timer teardown', async () => {
  // 外部 signal 触发立即停止
  const external = new AbortController();
  const t1 = makeFakeTransport(() => ({ ok: true }));
  const p1 = runCloudAgent(makeAgentConfig(), {
    idleSeconds: 60,
    maxMinutes: 30,
    deps: { ...t1.deps, externalSignal: external.signal },
    runAgentImpl: (cfg, elevated, agentDeps) => abortPromise(agentDeps.signal),
  });
  const timer = setTimeout(() => external.abort(), 50);
  await p1;
  clearTimeout(timer);
  assert.equal(external.signal.aborted, true);
  assert.ok(t1.closeCount >= 1);

  // 硬超时独立于空闲退出（idleSeconds 很大，maxMinutes 传小数分钟仅用于测试）
  const t2 = makeFakeTransport(() => ({ ok: true }));
  const start = Date.now();
  await runCloudAgent(makeAgentConfig(), {
    idleSeconds: 60,
    maxMinutes: 0.02, // 1.2s
    deps: t2.deps,
    runAgentImpl: (cfg, elevated, agentDeps) => abortPromise(agentDeps.signal),
  });
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 1_000 && elapsed < 4_000, `hard timeout fired at ~1.2s (actual ${elapsed}ms)`);
  assert.ok(t2.closeCount >= 1);

  // 外部 signal 预先已 abort 时不启动 runAgent 直接返回
  const preAborted = new AbortController();
  preAborted.abort();
  let started = false;
  await runCloudAgent(makeAgentConfig(), {
    deps: { externalSignal: preAborted.signal },
    runAgentImpl: async () => { started = true; },
  });
  assert.equal(started, false);
});

test('packaging self-contained: literal relative imports and package.py regex reachability', () => {
  const ghDispatchPath = resolve(testhubRoot, 'gh-dispatch.mjs');
  const runCloudPath = resolve(testhubRoot, 'testagent', 'run-cloud.mjs');
  assert.ok(existsSync(ghDispatchPath), 'test-hub/gh-dispatch.mjs exists');
  assert.ok(existsSync(runCloudPath), 'test-hub/testagent/run-cloud.mjs exists');

  const runCloudSrc = readFileSync(runCloudPath, 'utf8');
  assert.match(runCloudSrc, /from\s+['"]\.\/agent\.mjs['"]/, "run-cloud.mjs imports './agent.mjs' via literal relative path");
  assert.match(runCloudSrc, /from\s+['"]\.\.\/socket\.mjs['"]/, "run-cloud.mjs imports '../socket.mjs' via literal relative path");

  const ghSrc = readFileSync(ghDispatchPath, 'utf8');
  assert.ok(!ghSrc.includes('server.mjs'), 'gh-dispatch.mjs must not depend on server.mjs internals');

  // 与 testhub/package.py 完全一致的 import 正则：从 run-cloud.mjs 与 gh-dispatch.mjs 出发可解析全部本地依赖
  const pattern = /(?:from\s+|import\s*\(\s*|new URL\(\s*)['"](\.{1,2}\/[^'"]+\.(?:mjs|json|ps1))['"]/g;
  const reached = new Set();
  const visit = (absPath) => {
    const p = resolve(absPath);
    if (reached.has(p)) return;
    assert.ok(existsSync(p), `bundled dependency exists: ${p}`);
    reached.add(p);
    if (!p.endsWith('.mjs')) return;
    for (const m of readFileSync(p, 'utf8').matchAll(pattern)) visit(resolve(dirname(p), m[1]));
  };
  visit(runCloudPath);
  visit(ghDispatchPath);
  assert.ok(reached.has(resolve(testhubRoot, 'testagent', 'agent.mjs')));
  assert.ok(reached.has(resolve(testhubRoot, 'socket.mjs')));
});

test('planCloudDispatches startup grace window prevents duplicate dispatch while VM is booting', () => {
  const cfg = { enabled: true, owner: 'RockyLOMO', repo: 'testhub-runner', token: 't'.repeat(32), slots: ['gh-01', 'gh-02'], maxConcurrentRuns: 2, minDispatchIntervalMs: 30_000 };
  const units = [{ state: 'pending', cloudEligible: true }, { state: 'pending', cloudEligible: true }];
  const now = 1_000_000;
  const p1 = planCloudDispatches({ config: cfg, nodes: [], units, nowMs: now, recentDispatches: [{ slot: 'gh-01', atMs: now - 60_000 }] });
  assert.deepEqual(p1, { toTrigger: ['gh-02'], reason: 'dispatch' });
  // Both slots starting recently -> no free slot, no duplicate trigger
  const p2 = planCloudDispatches({ config: cfg, nodes: [], units, nowMs: now, recentDispatches: [{ slot: 'gh-01', atMs: now - 60_000 }, { slot: 'gh-02', atMs: now - 10_000 }] });
  assert.deepEqual(p2, { toTrigger: [], reason: 'at-cap-or-no-free-slot' });
  // After startup grace expires (180s), slot eligible for retry again
  const p3 = planCloudDispatches({ config: cfg, nodes: [], units, nowMs: now, recentDispatches: [{ slot: 'gh-01', atMs: now - 200_000 }, { slot: 'gh-02', atMs: now - 10_000 }] });
  assert.deepEqual(p3, { toTrigger: ['gh-01'], reason: 'dispatch' });
});
