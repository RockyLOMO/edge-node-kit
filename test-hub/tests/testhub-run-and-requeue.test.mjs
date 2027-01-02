import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runCli, EXIT_OK, EXIT_FAILED, EXIT_CLI_ERROR, EXIT_WAIT_TIMEOUT, EXIT_NEED_CONFIRMATION,
  executeRunToTerminal, isTransientHttpError,
} from '../cli.mjs';
import { PATH_PATTERNS, domainCommand } from '../domain.mjs';
import { planGaUnexecutedRequeue, isGaNoResultInfraBlockedUnit, projectGaDispatchUnits, GA_MAX_PRESTART_REQUEUE } from '../dispatch-policy.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeCliConfig(t) {
  const dir = mkdtempSync(join(tmpdir(), 'th-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, 'cli.json');
  writeFileSync(cfgPath, JSON.stringify({
    url: 'http://127.0.0.1:17999/testhub',
    adminToken: 'tok_testhub_run_123456',
    mirrorRoots: { xiaowang: join(dir, 'nonexistent-mirror') },
  }), 'utf8');
  return { dir, cfgPath, env: { ...process.env, TESTHUB_CONFIG: cfgPath } };
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function relOf(uStr) {
  const u = new URL(String(uStr));
  const p = u.pathname.slice(u.pathname.indexOf('/v1/'));
  return { p, query: u.searchParams };
}

const INSTANT = async () => {};

test('tooling 选择器与 domainCommand 原生支持 test-hub/tests/*.test.mjs（TestHub 可自测自身测试）', () => {
  const f = 'test-hub/tests/testhub-run-and-requeue.test.mjs';
  assert.equal(PATH_PATTERNS.tooling.test(f), true);
  assert.equal(PATH_PATTERNS.tooling.test('test-hub/tests/../evil.test.mjs'), false);
  assert.equal(PATH_PATTERNS.tooling.test('tools/agent/tests/foo.test.mjs'), true);
  const cmd = domainCommand({ cwd: process.cwd(), offer: { kind: 'tooling', files: [f] } });
  assert.equal(cmd.exe, process.execPath);
  assert.equal(cmd.args[1], 'tooling');
  assert.ok(cmd.args.includes(f));
});

test('planGaUnexecutedRequeue 只拆未执行基础设施空结果，保留 passed/failed，运行中或超限不拆', () => {
  const infraErr = 'GitHub Actions 未回收到该文件的测试结果（任务被跳过或无结果输出）';
  assert.equal(isGaNoResultInfraBlockedUnit({ state: 'blocked', started: false, error: infraErr }), true);
  assert.equal(isGaNoResultInfraBlockedUnit({ state: 'blocked', started: false, error: 'GitHub Actions 前置任务 prepare 未通过（failure）' }), false);

  const d = { id: 'd1', state: 'linked', runId: 101, files: ['a.test.ts', 'b.test.ts', 'c.test.ts'] };
  const unitsMixed = [
    { file: 'a.test.ts', state: 'passed', started: true },
    { file: 'b.test.ts', state: 'blocked', started: false, error: infraErr },
    { file: 'c.test.ts', state: 'failed', started: true, error: 'AssertionError' },
  ];
  const plan = planGaUnexecutedRequeue(d, unitsMixed);
  assert.deepEqual(plan, { kept: ['a.test.ts', 'c.test.ts'], unexecuted: ['b.test.ts'] }, 'passed 与真实 failed 留在原 dispatch，仅拆未执行 b');

  // 还有 running/pending 文件时绝不拆
  assert.equal(planGaUnexecutedRequeue(d, [
    { file: 'a.test.ts', state: 'running', started: true },
    { file: 'b.test.ts', state: 'blocked', started: false, error: infraErr },
    { file: 'c.test.ts', state: 'passed', started: true },
  ]), null);

  // 超出自动重派上限返回 null
  assert.equal(planGaUnexecutedRequeue({ ...d, infraRequeues: GA_MAX_PRESTART_REQUEUE }, unitsMixed), null);

  // 非 infra 原因 blocked（prepare 失败）不拆
  assert.equal(planGaUnexecutedRequeue({ ...d, files: ['b.test.ts'] }, [
    { file: 'b.test.ts', state: 'blocked', started: false, error: 'GitHub Actions 前置任务 prepare 未通过（failure），测试未执行' },
  ]), null);
});

test('CLI 纯 HTTP：忽略本机 mirrorRoots、删除本地 sync 子命令；submit 幂等自动重试用同一 id，4xx 不重试', async (t) => {
  const { env } = makeCliConfig(t);
  const bodies = [];
  let call = 0;
  const fakeFetch = async (url, opts = {}) => {
    call += 1;
    const { p } = relOf(url);
    assert.equal(p, '/v1/jobs');
    bodies.push(opts.body);
    if (call <= 2) return jsonResponse({ ok: false, error: 'busy' }, 503);
    const b = JSON.parse(String(opts.body));
    return jsonResponse({ id: b.id, status: 'queued', total: 1, counts: { pending: 1 }, units: [], cursor: '1-aaaaaaaaaaaaaaaaaaaaaaaa' });
  };

  let out = '';
  const code = await runCli(['submit', '--repo', 'xiaowang', '--branch', 'test/legacy', '--test', 'game-client/tests/unit/home/a.test.ts'], {
    env, fetch: fakeFetch, sleep: INSTANT, stdout: (s) => { out += s; }, stderr: (s) => { out += s; },
  });
  assert.equal(code, EXIT_OK, out);
  assert.equal(call, 3, '503 自动重试到第 3 次成功');
  assert.equal(bodies[0], bodies[1]);
  assert.equal(bodies[1], bodies[2], '重试 body 完全相同（含同一幂等 id）');
  assert.match(JSON.parse(bodies[0]).id, UUID_RE);

  // 4xx 参数拒绝绝不重试
  let c400 = 0;
  const code400 = await runCli(['submit', '--repo', 'xiaowang', '--branch', 'test/legacy', '--test', 'game-client/tests/unit/home/a.test.ts'], {
    env,
    fetch: async () => { c400 += 1; return jsonResponse({ ok: false, error: 'bad branch' }, 400); },
    sleep: INSTANT, stdout: () => {}, stderr: () => {},
  });
  assert.equal(code400, EXIT_CLI_ERROR);
  assert.equal(c400, 1);

  const codeSync = await runCli(['sync', '--repo', 'xiaowang', '--branch', 'test/x'], {
    env, fetch: async () => { throw new Error('should not http'); }, stdout: () => {}, stderr: () => {},
  });
  assert.equal(codeSync, EXIT_CLI_ERROR);
});

test('run：Hub 预估 >30 分钟且未加 --yes 时返回退出码 3 不提交；--yes 提交', async (t) => {
  const { env } = makeCliConfig(t);
  let submitCalls = 0;
  const baseFetch = async (url, opts = {}) => {
    const { p } = relOf(url);
    if (p === '/v1/estimates') return jsonResponse({ ok: true, estimatedLocalSeconds: 900, estimatedHubSeconds: 1900, requiresTestHub: true, requiresUserConfirmation: true });
    if (p === '/v1/jobs' && opts.method === 'POST') {
      submitCalls += 1;
      const b = JSON.parse(String(opts.body));
      return jsonResponse({ id: b.id, status: 'passed', done: true, total: 1, counts: { passed: 1, failed: 0, blocked: 0, cancelled: 0, pending: 0, running: 0, reserved: 0, committing: 0 }, units: [{ file: 'a', state: 'passed' }], cursor: '2-pass' });
    }
    throw new Error('unexpected ' + p);
  };

  let out1 = '';
  const code1 = await runCli(['run', '--branch', 'feat/x', '--test', 'game-client/tests/unit/home/a.test.ts'], {
    env, fetch: baseFetch, sleep: INSTANT, stdout: (s) => { out1 += s; }, stderr: (s) => { out1 += s; },
  });
  assert.equal(code1, EXIT_NEED_CONFIRMATION);
  assert.equal(JSON.parse(out1).code, 'NEED_USER_CONFIRMATION');
  assert.equal(submitCalls, 0, '未确认前绝不提交批次');

  let out2 = '';
  const code2 = await runCli(['run', '--yes', '--branch', 'feat/x', '--test', 'game-client/tests/unit/home/a.test.ts'], {
    env, fetch: baseFetch, sleep: INSTANT, stdout: (s) => { out2 += s; }, stderr: (s) => { out2 += s; },
  });
  assert.equal(code2, EXIT_OK, out2);
  assert.equal(JSON.parse(out2).status, 'passed');
  assert.equal(submitCalls, 1);
});

test('run：内部自管 cursor 走 /wait 长轮询，瞬时断线不丢 cursor 也不打扰 Agent，最终只输出一行 JSON', async (t) => {
  const { env } = makeCliConfig(t);
  const waitsAfter = [];
  let waitCalls = 0;
  const fakeFetch = async (url, opts = {}) => {
    const { p, query } = relOf(url);
    if (p === '/v1/estimates') return jsonResponse({ ok: true, estimatedLocalSeconds: 100, estimatedHubSeconds: 50, requiresTestHub: false, requiresUserConfirmation: false });
    if (p === '/v1/jobs' && opts.method === 'POST') {
      return jsonResponse({ id: 'job-happy', status: 'queued', done: false, total: 1, counts: { pending: 1 }, cursor: 'c1' });
    }
    if (p === '/v1/jobs/job-happy/wait') {
      waitCalls += 1;
      waitsAfter.push(query.get('after'));
      if (waitCalls === 1) throw new Error('socket hang up');
      return jsonResponse({
        id: 'job-happy', status: 'passed', done: true, total: 1,
        counts: { passed: 1, failed: 0, blocked: 0, cancelled: 0, pending: 0, running: 0, reserved: 0, committing: 0 },
        units: [{ file: 'a', state: 'passed' }], cursor: 'c2',
      });
    }
    if (p === '/v1/jobs/job-happy') {
      return jsonResponse({ id: 'job-happy', status: 'queued', done: false, total: 1, counts: { pending: 1 }, cursor: 'c1' });
    }
    throw new Error('unexpected ' + p);
  };

  let out = '';
  const code = await runCli(['run', '--branch', 'feat/x', '--test', 'game-client/tests/unit/home/a.test.ts'], {
    env, fetch: fakeFetch, sleep: INSTANT, stdout: (s) => { out += s; }, stderr: (s) => { out += s; },
  });
  assert.equal(code, EXIT_OK, out);
  assert.deepEqual(waitsAfter, ['c1', 'c1'], '瞬时失败后仍用原游标 c1 重连 /wait');
  const parsed = JSON.parse(out.trim());
  assert.equal(out.trim().split('\n').length, 1, 'run 只向 stdout 输出一行最终结果 JSON');
  assert.equal(parsed.status, 'passed');
  assert.equal(parsed.cursor, undefined, '最终输出不带内部游标');
});

test('run：批次终态只剩未执行的 infra blocked（failed=0）时自动补跑到 passed', async (t) => {
  const { env } = makeCliConfig(t);
  const posts = [];
  let gets = 0;
  const infraErr = 'GitHub Actions 未回收到该文件的测试结果（任务被跳过或无结果输出）';
  const fakeFetch = async (url, opts = {}) => {
    const { p } = relOf(url);
    if (p === '/v1/estimates') return jsonResponse({ ok: true, estimatedLocalSeconds: 50, estimatedHubSeconds: 40, requiresTestHub: false, requiresUserConfirmation: false });
    if (p === '/v1/jobs' && opts.method === 'POST') {
      const b = JSON.parse(String(opts.body));
      posts.push(b);
      if (posts.length === 1) return jsonResponse({ id: 'job-orig', status: 'queued', done: false, total: 1, counts: { pending: 1 }, cursor: 'c1' });
      assert.equal(b.retryFailedFrom, 'job-orig');
      assert.equal(b.prefer, 'physical');
      assert.notEqual(b.id, posts[0].id);
      return jsonResponse({ id: 'job-retry', status: 'queued', done: false, total: 1, counts: { pending: 1 }, cursor: 'r1' });
    }
    if (p === '/v1/jobs/job-orig/wait' || p === '/v1/jobs/job-orig') {
      return jsonResponse({
        id: 'job-orig', status: 'blocked', done: true, total: 1,
        counts: { pending: 0, reserved: 0, running: 0, committing: 0, passed: 0, failed: 0, blocked: 1, cancelled: 0 },
        units: [{ file: 'game-server/tests/boutique/guide.test.ts', branch: 'feat/x', state: 'blocked', started: false, error: infraErr }],
        cursor: 'c2',
      });
    }
    if (p === '/v1/jobs/job-retry/wait' || p === '/v1/jobs/job-retry') {
      gets += 1;
      return jsonResponse({
        id: 'job-retry', status: 'passed', done: true, total: 1,
        counts: { pending: 0, reserved: 0, running: 0, committing: 0, passed: 1, failed: 0, blocked: 0, cancelled: 0 },
        units: [{ file: 'game-server/tests/boutique/guide.test.ts', branch: 'feat/x', state: 'passed' }],
        cursor: 'r2',
      });
    }
    throw new Error('unexpected ' + p);
  };

  let out = '';
  const code = await runCli(['run', '--branch', 'feat/x', '--test', 'game-server/tests/boutique/guide.test.ts'], {
    env, fetch: fakeFetch, sleep: INSTANT, stdout: (s) => { out += s; }, stderr: (s) => { out += s; },
  });
  assert.equal(code, EXIT_OK, out);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.status, 'passed');
  assert.equal(parsed.id, 'job-retry');
  assert.equal(parsed.autoInfraRetries, 1);
  assert.equal(posts.length, 2, '自动补跑只提交一次 retryFailedFrom');
  assert.ok(gets >= 1);
});

test('run：真实测试 failed 不自动重跑，原样返回退出码 1 与失败清单', async (t) => {
  const { env } = makeCliConfig(t);
  let posts = 0;
  const fakeFetch = async (url, opts = {}) => {
    const { p } = relOf(url);
    if (p === '/v1/estimates') return jsonResponse({ ok: true, estimatedLocalSeconds: 10, estimatedHubSeconds: 5, requiresTestHub: false, requiresUserConfirmation: false });
    if (p === '/v1/jobs' && opts.method === 'POST') {
      posts += 1;
      return jsonResponse({ id: 'job-fail', status: 'queued', done: false, counts: { pending: 1 }, cursor: 'c1' });
    }
    if (p === '/v1/jobs/job-fail/wait' || p === '/v1/jobs/job-fail') {
      return jsonResponse({
        id: 'job-fail', status: 'failed', done: true, total: 1,
        counts: { pending: 0, reserved: 0, running: 0, committing: 0, passed: 0, failed: 1, blocked: 0, cancelled: 0 },
        units: [{ file: 'game-client/tests/unit/x.test.ts', state: 'failed', started: true, error: 'expect 1 to be 2' }],
        cursor: 'c2',
      });
    }
    throw new Error('unexpected ' + p);
  };
  let out = '';
  const code = await runCli(['run', '--branch', 'feat/x', '--test', 'game-client/tests/unit/x.test.ts'], {
    env, fetch: fakeFetch, sleep: INSTANT, stdout: (s) => { out += s; }, stderr: (s) => { out += s; },
  });
  assert.equal(code, EXIT_FAILED, out);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.status, 'failed');
  assert.equal(parsed.failures[0].file, 'game-client/tests/unit/x.test.ts');
  assert.equal(posts, 1, '真实失败绝不自动重跑');
});

test('run --resume：不重新 estimate / 提交，直接用已有批次游标长轮询等待并返回 passed', async (t) => {
  const { env } = makeCliConfig(t);
  const calls = [];
  const fakeFetch = async (url, opts = {}) => {
    const { p, query } = relOf(url);
    calls.push(`${opts.method || 'GET'} ${p}`);
    if (p === '/v1/jobs/existing-job/wait') {
      assert.equal(query.get('after'), 'cur0');
      return jsonResponse({
        id: 'existing-job', status: 'passed', done: true, total: 1,
        counts: { pending: 0, reserved: 0, running: 0, committing: 0, passed: 1, failed: 0, blocked: 0, cancelled: 0 },
        units: [{ file: 'a', state: 'passed' }], cursor: 'cur1',
      });
    }
    if (p === '/v1/jobs/existing-job') {
      return jsonResponse({ id: 'existing-job', status: 'running', done: false, total: 1, counts: { running: 1 }, cursor: 'cur0' });
    }
    throw new Error('unexpected ' + p);
  };

  let out = '';
  const code = await runCli(['run', '--resume', 'existing-job'], {
    env, fetch: fakeFetch, sleep: INSTANT, stdout: (s) => { out += s; }, stderr: (s) => { out += s; },
  });
  assert.equal(code, EXIT_OK, out);
  assert.equal(JSON.parse(out.trim()).status, 'passed');
  assert.ok(!calls.some((c) => c.includes('/estimates') || c.startsWith('POST')), '--resume 不发 estimate 或新提交');
});

test('executeRunToTerminal：超过 --timeout 返回 124 并给出 --resume 续等提示', async () => {
  let now = 1_000_000;
  const nowFn = () => { now += 15_000; return now; };
  const fakeFetch = async (url) => {
    const { p } = relOf(url);
    if (p === '/v1/jobs/t-job') {
      return jsonResponse({ id: 't-job', status: 'running', done: false, total: 1, counts: { running: 1 }, cursor: 't0' });
    }
    if (p === '/v1/jobs/t-job/wait') {
      return jsonResponse({ id: 't-job', status: 'running', done: false, total: 1, counts: { running: 1 }, cursor: 't0' });
    }
    throw new Error('unexpected ' + p);
  };
  const res = await executeRunToTerminal({
    resume: 't-job', maxWaitSeconds: 10,
  }, { base: 'http://127.0.0.1:17999/testhub', origin: 'http://127.0.0.1:17999', token: 'tok_x' }, fakeFetch, INSTANT, nowFn);
  assert.equal(res.code, EXIT_WAIT_TIMEOUT);
  assert.equal(res.payload.reason, 'timeout');
  assert.ok(String(res.payload.resumeHint).includes('--resume t-job'));
});

test('isTransientHttpError 统一把 524 视为瞬时错误，4xx 参数/权限错误不视为瞬时', () => {
  assert.equal(isTransientHttpError({ status: 524 }), true);
  assert.equal(isTransientHttpError({ status: '524' }), true);
  for (const s of [408, 429, 500, 502, 503, 504]) assert.equal(isTransientHttpError({ status: s }), true);
  assert.equal(isTransientHttpError(new Error('socket reset')), false); // 非 CliError 无 transient 标记时不猜
  for (const s of [400, 401, 403, 404, 409, 422]) assert.equal(isTransientHttpError({ status: s }), false);
});

test('run：/wait 遇 HTTP 524（Cloudflare 长轮询切断）按原游标瞬时退避重试，不重复提交批次且最终 PASS', async () => {
  const { env } = makeCliConfig(t);
  const waitsAfter = [];
  const waitTimeouts = [];
  let submitCalls = 0;
  let waitCalls = 0;
  const fakeFetch = async (url, opts = {}) => {
    const { p, query } = relOf(url);
    if (p === '/v1/estimates') return jsonResponse({ ok: true, estimatedHubSeconds: 50, requiresUserConfirmation: false });
    if (p === '/v1/jobs' && opts.method === 'POST') {
      submitCalls += 1;
      return jsonResponse({ id: 'job-524', status: 'queued', done: false, total: 1, counts: { pending: 1 }, cursor: 'c1' });
    }
    if (p === '/v1/jobs/job-524/wait') {
      waitCalls += 1;
      waitsAfter.push(query.get('after'));
      waitTimeouts.push(Number(query.get('timeout')));
      if (waitCalls === 1) {
        return new Response(JSON.stringify({ type: 'https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-524/', title: 'Error 524: A timeout occurred', status: 524 }), { status: 524 });
      }
      if (waitCalls === 2) return new Response('error code: 524', { status: 524 });
      return jsonResponse({
        id: 'job-524', status: 'passed', done: true, total: 1,
        counts: { passed: 1, failed: 0, blocked: 0, cancelled: 0, pending: 0, running: 0, reserved: 0, committing: 0 },
        units: [{ file: 'a', state: 'passed' }], cursor: 'c2',
      });
    }
    if (p === '/v1/jobs/job-524') {
      return jsonResponse({ id: 'job-524', status: 'queued', done: false, total: 1, counts: { pending: 1 }, cursor: 'c1' });
    }
    throw new Error('unexpected ' + p);
  };

  let out = '';
  const code = await runCli(['run', '--branch', 'feat/x', '--test', 'game-client/tests/unit/home/a.test.ts'], {
    env, fetch: fakeFetch, sleep: INSTANT, stdout: (s) => { out += s; }, stderr: (s) => { out += s; },
  });
  assert.equal(code, EXIT_OK, out);
  assert.equal(submitCalls, 1, '524 重试绝不重新 POST /v1/jobs 提交批次');
  assert.equal(waitCalls, 3, '两次 524 后第三次长轮询拿到终态');
  assert.deepEqual(waitsAfter, ['c1', 'c1', 'c1'], '524 重试始终携带同一原游标');
  assert.ok(waitTimeouts.every((s) => s >= 1 && s <= 30), `单次 /wait 持有上限须 <=30s（规避代理 100s 524）：${JSON.stringify(waitTimeouts)}`);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.status, 'passed');
  assert.equal(parsed.id, 'job-524');
});

test('deferUnexecutedRequeue 投影折叠：可内部补跑的未执行文件对外呈 pending 不提前触发 blocked，超限后如实 blocked', () => {
  const f1 = 'game-server/tests/a.test.ts';
  const f2 = 'game-server/tests/b.test.ts';
  const past = new Date(Date.now() - 240_000).toISOString();
  const d = { id: 'd-fold-1', suite: 'test-hub', kind: 'server-unit', state: 'linked', runId: 9001, files: [f1, f2], infraRequeues: 0 };
  const runEntry = {
    run: { id: 9001, status: 'completed', conclusion: 'success', updatedAt: past },
    jobs: [
      { id: 10, name: 'prepare', status: 'completed', conclusion: 'success', completedAt: past, harvested: true },
      { id: 11, name: 'server-unit (0)', status: 'completed', conclusion: 'success', completedAt: past, harvested: true },
      { id: 12, name: 'server-unit (1)', status: 'completed', conclusion: 'success', completedAt: past, harvested: true },
    ],
  };
  const rows = [{ runKey: 'ghci:9001:11:0', file: f1, status: 'passed', durationMs: 1000 }];

  const raw = projectGaDispatchUnits(d, runEntry, rows);
  assert.deepEqual(raw.map((u) => u.state), ['passed', 'blocked']);

  const folded = projectGaDispatchUnits(d, runEntry, rows, { deferUnexecutedRequeue: true });
  assert.deepEqual(folded.map((u) => u.state), ['passed', 'pending']);
  assert.equal(folded[1].error, null);
  assert.equal(folded[1].started, false);

  const exhausted = { ...d, infraRequeues: GA_MAX_PRESTART_REQUEUE };
  const afterLimit = projectGaDispatchUnits(exhausted, runEntry, rows, { deferUnexecutedRequeue: true });
  assert.deepEqual(afterLimit.map((u) => u.state), ['passed', 'blocked'], '超过补跑上限后必须如实给出 blocked 终态');
});

test('isGaDispatchBlockingNewTrigger：run 掉出缓存（runEntry=null）不永久阻塞 GA 触发，排队超时也有硬上限', async () => {
  const { isGaDispatchBlockingNewTrigger } = await import('../dispatch-policy.mjs');
  const now = Date.now();
  const linked = { id: 'd-old', state: 'linked', runId: 52142962845, requestedAtMs: now - 60_000 };
  assert.equal(isGaDispatchBlockingNewTrigger(linked, null, now), false, 'runEntry=null（已回收并清出缓存）不得永久阻塞新触发');
  assert.equal(isGaDispatchBlockingNewTrigger({ ...linked, cancelled: true }, null, now), false);
  const queuedEntry = { run: { id: 52142962845, status: 'queued', conclusion: null }, jobs: [] };
  assert.equal(isGaDispatchBlockingNewTrigger(linked, queuedEntry, now), true, '刚触发且确实仍在排队未拿锁的 run 仍短期阻塞防顶号');
  assert.equal(isGaDispatchBlockingNewTrigger({ ...linked, requestedAtMs: now - 20 * 60_000 }, queuedEntry, now), false, '排队超过 15 分钟硬上限后不再阻塞');
  const runningEntry = { run: { id: 52142962845, status: 'in_progress', conclusion: null }, jobs: [{ name: 'prepare', status: 'in_progress' }] };
  assert.equal(isGaDispatchBlockingNewTrigger(linked, runningEntry, now), false, '已拿到并发锁开跑的 run 不阻塞新触发');
});

test('projectGaDispatchUnits：run 掉出 runsById 缓存（runEntry=null）时优先投影已落库 SQLite 成绩行', () => {
  const f1 = 'game-server/tests/one.test.ts';
  const f2 = 'game-server/tests/two.test.ts';
  const d = { id: 'd-aged', suite: 'test-hub', kind: 'server-unit', state: 'linked', runId: 8888, files: [f1, f2] };
  const rows = [
    { runKey: 'ghci:8888:101:0', file: f1, status: 'passed', durationMs: 800, startedAt: 1000, finishedAt: 1800 },
    { runKey: 'ghci:8888:102:0', file: f2, status: 'failed', durationMs: 900, startedAt: 1000, finishedAt: 1900, error: 'assert failed' },
  ];
  const projected = projectGaDispatchUnits(d, null, rows);
  assert.deepEqual(projected.map((u) => u.state), ['passed', 'failed'], '有落库成绩行的文件按真实成绩投影，不再永远 pending');
  const noRows = projectGaDispatchUnits(d, null, []);
  assert.deepEqual(noRows.map((u) => u.state), ['pending', 'pending'], '无成绩行且无缓存 run 时保守 pending');
});
