// CLI run 结果合并（④）与失败详情 outputTail/真实失败文件（⑤）+ CLI --suite full（⑧ 客户端部分）测试。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  EXIT_FAILED,
  EXIT_NEED_CONFIRMATION,
  EXIT_OK,
  buildRequest,
  compactSummary,
  mergeRetrySummaries,
  pickFailureFile,
  runCli,
} from '../cli.mjs';

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cli-merge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, 'cli.json');
  writeFileSync(cfgPath, JSON.stringify({ url: 'http://127.0.0.1:17999/testhub', adminToken: 'tok_cli_merge_123456' }), 'utf8');
  return { ...process.env, TESTHUB_CONFIG: cfgPath };
}

const jsonResponse = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const relOf = (uStr) => { const u = new URL(String(uStr)); return { p: u.pathname.slice(u.pathname.indexOf('/v1/')) }; };
const INSTANT = async () => {};
const infraErr = 'GitHub Actions 未回收到该文件的测试结果（任务被跳过或无结果输出）';

test('④ mergeRetrySummaries 按文件/分片覆盖原批未执行 blocked，保留原批 passed，重算 counts/status/total', () => {
  const orig = {
    id: 'job-1', status: 'blocked', total: 3,
    counts: { passed: 1, blocked: 2 },
    units: [
      { unitId: 'u-pass', file: 'a.test.ts', files: ['a.test.ts', 'b.test.ts'], state: 'passed' },
      { unitId: 'u-blk', file: 'c.test.ts', files: ['c.test.ts', 'd.test.ts'], state: 'blocked', started: false, error: infraErr },
    ],
  };
  // 补跑批重新分组：c 与 d 不再同组，c 通过，d 真实失败
  const retry = {
    id: 'job-2', status: 'failed', total: 2,
    units: [
      { unitId: 'r1', file: 'd.test.ts', files: ['d.test.ts'], state: 'failed', error: 'AssertionError' },
      { unitId: 'r2', file: 'c.test.ts', files: ['c.test.ts'], state: 'passed' },
    ],
  };
  const merged = mergeRetrySummaries([orig, retry]);
  assert.equal(merged.id, 'job-2');
  assert.equal(merged.status, 'failed');
  assert.equal(merged.total, 3);
  assert.equal(merged.counts.passed, 2);
  assert.equal(merged.counts.failed, 1);
  assert.equal(merged.counts.blocked, undefined);

  const allFiles = merged.units.flatMap((u) => u.files ?? [u.file]).sort();
  assert.deepEqual(allFiles, ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts'], '原批通过的 a/b 也包含在合并视图里且不重复计数');
  assert.ok(!merged.units.some((u) => u.unitId === 'u-blk'), '原 blocked 单元被补跑单元取代');

  const c = compactSummary(merged);
  assert.deepEqual(c.failures.map((f) => f.file), ['d.test.ts']);
});

test('⑤ pickFailureFile 与 compactSummary：多文件组从 outputTail 定位真实失败文件并附 outputTail/files', () => {
  const unit = {
    unitId: 'u-group', file: 'game-client/tests/unit/a.test.ts',
    files: ['game-client/tests/unit/a.test.ts', 'game-client/tests/unit/b.test.ts'],
    state: 'failed', error: 'vitest exited 1',
  };
  assert.equal(pickFailureFile(unit, 'FAIL game-client/tests/unit/b.test.ts > case X'), 'game-client/tests/unit/b.test.ts');
  assert.equal(pickFailureFile(unit, 'FAIL game-client/tests/unit/b\\.test\\.ts:3'), 'game-client/tests/unit/b.test.ts', '兼容 Playwright 正则转义输出');
  assert.equal(pickFailureFile(unit, 'timeout without filename'), unit.file, '找不到时回退组首');

  const cs = compactSummary({ id: 'j', status: 'failed', units: [unit] }, {
    fullResults: new Map([[unit.unitId, { outputTail: 'line0\nFAIL game-client/tests/unit/b.test.ts\nAssertionError: expected 1 to be 2' }]]),
  });
  assert.equal(cs.failures[0].file, 'game-client/tests/unit/b.test.ts');
  assert.deepEqual(cs.failures[0].files, unit.files);
  assert.ok(cs.failures[0].outputTail.includes('AssertionError'));
});

test('④⑤ run：infra-only 补跑输出合并全部通过结果与原批号信息；真实失败自动拉取 /result 的 outputTail 且 file 为真实失败文件', async (t) => {
  // 场景 A：原批 2 文件（1 passed + 1 blocked），补跑后全部 passed，最终 counts.passed = 2、total = 2（而不是只显示补跑子批的 1）
  {
    const env = makeEnv(t);
    const posts = [];
    const fakeFetch = async (url, opts = {}) => {
      const { p } = relOf(url);
      if (p === '/v1/estimates') return jsonResponse({ ok: true, estimatedHubSeconds: 20, requiresUserConfirmation: false });
      if (p === '/v1/jobs' && opts.method === 'POST') {
        const b = JSON.parse(String(opts.body));
        posts.push(b);
        return posts.length === 1
          ? jsonResponse({ id: 'orig', status: 'queued', done: false, cursor: 'c1' })
          : jsonResponse({ id: 'retry', status: 'queued', done: false, cursor: 'r1' });
      }
      if (p.startsWith('/v1/jobs/orig')) {
        return jsonResponse({
          id: 'orig', status: 'blocked', done: true, total: 2, counts: { passed: 1, blocked: 1 },
          units: [
            { unitId: 'u1', file: 'f1.test.ts', files: ['f1.test.ts'], state: 'passed' },
            { unitId: 'u2', file: 'f2.test.ts', files: ['f2.test.ts'], state: 'blocked', started: false, error: infraErr },
          ], cursor: 'c2',
        });
      }
      if (p.startsWith('/v1/jobs/retry')) {
        return jsonResponse({
          id: 'retry', status: 'passed', done: true, total: 1, counts: { passed: 1 },
          units: [{ unitId: 'r-u2', file: 'f2.test.ts', files: ['f2.test.ts'], state: 'passed' }], cursor: 'r2',
        });
      }
      throw new Error('unexpected ' + p);
    };
    let out = '';
    const code = await runCli(['run', '--branch', 'feat/x', '--test', 'f1.test.ts', '--test', 'f2.test.ts'], {
      env, fetch: fakeFetch, sleep: INSTANT, stdout: (s) => { out += s; }, stderr: (s) => { out += s; },
    });
    assert.equal(code, EXIT_OK, out);
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.status, 'passed');
    assert.equal(parsed.id, 'retry');
    assert.equal(parsed.originalJobId, 'orig');
    assert.deepEqual(parsed.batchChain, ['orig', 'retry']);
    assert.equal(parsed.total, 2);
    assert.equal(parsed.counts.passed, 2, '包含原批已通过的 f1 与补跑通过的 f2');
  }

  // 场景 B：真实失败（多文件组），run 自动取 /v1/units/<unitId>/result 的 full.outputTail 并定位真实失败文件
  {
    const env = makeEnv(t);
    const f1 = 'game-client/tests/unit/a.test.ts';
    const f2 = 'game-client/tests/unit/b.test.ts';
    const fakeFetch = async (url, opts = {}) => {
      const { p } = relOf(url);
      if (p === '/v1/estimates') return jsonResponse({ ok: true, estimatedHubSeconds: 5, requiresUserConfirmation: false });
      if (p === '/v1/jobs' && opts.method === 'POST') return jsonResponse({ id: 'job-f', status: 'queued', done: false, cursor: 'c1' });
      if (p.startsWith('/v1/jobs/job-f')) {
        return jsonResponse({
          id: 'job-f', status: 'failed', done: true, total: 1, counts: { failed: 1 },
          units: [{ unitId: 'u-fail', file: f1, files: [f1, f2], state: 'failed', started: true, error: 'exit 1' }], cursor: 'c2',
        });
      }
      if (p === '/v1/units/u-fail/result') {
        return jsonResponse({ ok: true, found: true, full: { error: 'exit 1 with long detail', outputTail: `running...\nFAIL ${f2}\nAssertionError: expected true` } });
      }
      throw new Error('unexpected ' + p);
    };
    let out = '';
    const code = await runCli(['run', '--branch', 'feat/x', '--test', f1], {
      env, fetch: fakeFetch, sleep: INSTANT, stdout: (s) => { out += s; }, stderr: (s) => { out += s; },
    });
    assert.equal(code, EXIT_FAILED, out);
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.failures[0].file, f2);
    assert.ok(parsed.failures[0].outputTail.includes('AssertionError'));
    assert.deepEqual(parsed.failures[0].files, [f1, f2]);
  }
});

test('⑧ CLI --suite full：参数构建、互斥校验、estimate 门禁携带 suite/branches 触发 >30min 确认', async (t) => {
  const runBody = buildRequest({ command: 'run', positionals: [], opts: { branch: ['main'], suite: 'full' } }).body;
  assert.equal(runBody.repo, 'xiaowang');
  assert.deepEqual(runBody.branches, ['main']);
  assert.deepEqual(runBody.tests, []);
  assert.equal(runBody.suite, 'full');
  assert.match(runBody.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  const est = buildRequest({ command: 'estimate', positionals: [], opts: { suite: 'full', branch: ['feat/a'] } });
  assert.deepEqual(est.body, { repo: 'xiaowang', suite: 'full', branches: ['feat/a'] });
  assert.throws(() => buildRequest({ command: 'run', positionals: [], opts: { branch: ['main'], suite: 'full', test: ['a.test.ts'] } }), /--suite full/);
  assert.throws(() => buildRequest({ command: 'submit', positionals: [], opts: { repo: 'xiaowang', branch: ['main'], suite: 'other' } }), /--suite/);
  assert.throws(() => buildRequest({ command: 'submit', positionals: [], opts: { repo: 'xiaowang', branch: ['main'], suite: 'full', 'retry-failed-from': '123e4567-e89b-12d3-a456-426614174000' } }), /--suite full/);

  const env = makeEnv(t);
  const calls = [];
  const fakeFetch = async (url, opts = {}) => {
    const { p } = relOf(url);
    calls.push(p);
    if (p === '/v1/estimates') {
      assert.deepEqual(JSON.parse(String(opts.body)), { repo: 'xiaowang', suite: 'full', branches: ['main'] });
      return jsonResponse({ ok: true, estimatedHubSeconds: 3600, requiresUserConfirmation: true, thresholds: { confirmSeconds: 1800 } });
    }
    throw new Error('must not submit before confirmation: ' + p);
  };
  let out = '';
  const code = await runCli(['run', '--branch', 'main', '--suite', 'full'], {
    env, fetch: fakeFetch, sleep: INSTANT, stdout: (s) => { out += s; }, stderr: (s) => { out += s; },
  });
  assert.equal(code, EXIT_NEED_CONFIRMATION, out);
  assert.deepEqual(calls, ['/v1/estimates']);
  assert.equal(JSON.parse(out.trim()).code, 'NEED_USER_CONFIRMATION');
});
