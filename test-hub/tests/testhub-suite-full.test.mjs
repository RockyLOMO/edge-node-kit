// --suite full 服务端枚举与校验测试（⑧）：
// 外部 HTTP 只传小请求体 suite:'full'（不传 541 个 tests），由 Hub 服务端从分支 commit 文件列表枚举全部测试文件并走同一 plan/groupPlan 链路；
// /v1/estimates 同样支持 suite:'full'（可带 branch/branches），复用同一 allocateExecutionTargets / estimateExecutionDuration 估时。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { start } from '../server.mjs';
import { fullSuiteSelectorsFromFiles } from '../domain.mjs';
import { gitBinary } from '../toolchain.mjs';

function makeTmp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });
  return dir;
}

function gitOk(cwd, args) {
  const r = spawnSync(gitBinary(), args, { cwd, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

const EXPECTED_TESTS = [
  'game-client/tests/e2e/home/e.spec.ts',
  'game-client/tests/unit/home/a.test.ts',
  'game-client/tests/unit/home/sub/b.test.ts',
  'game-server/tests/s.test.ts',
  'tools/testing/tests/t.test.mjs',
];

function initXiaowangRepo(dir) {
  mkdirSync(dir, { recursive: true });
  gitOk(dir, ['init', '-b', 'main']);
  gitOk(dir, ['config', 'user.email', 't@example.com']);
  gitOk(dir, ['config', 'user.name', 'Test']);
  const all = [...EXPECTED_TESTS, 'README.md', 'game-client/src/foo.ts', 'docs/guide.md'];
  for (const rel of all) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), 'x\n');
  }
  gitOk(dir, ['add', '.']);
  gitOk(dir, ['commit', '-m', 'seed']);
}

test('fullSuiteSelectorsFromFiles 按 PATH_PATTERNS 单源筛选并去重排序', () => {
  const got = fullSuiteSelectorsFromFiles([...EXPECTED_TESTS, 'README.md', 'game-client/src/foo.ts', 'game-client/tests/unit/../evil.test.ts', EXPECTED_TESTS[0], 123]);
  assert.deepEqual(got, [...EXPECTED_TESTS].sort());
});

test('服务端 POST /v1/jobs 与 /v1/estimates 支持 suite:full（枚举分支全部测试文件、幂等与非法组合校验）', { timeout: 60_000 }, async (t) => {
  const baseDir = makeTmp(t, 'suite-full-hub-');
  const repoDir = join(baseDir, 'repo');
  initXiaowangRepo(repoDir);
  const adminToken = randomBytes(24).toString('hex');

  const svc = await start({
    dir: join(baseDir, 'hub'), port: 0, adminToken,
    agents: {},
    repos: { xiaowang: { path: repoDir, profile: 'xiaowang' } },
  }, {
    autoProvisionToolchain: false,
    disableRetentionTimer: true,
    agentRelease: { version: 'dev' },
  });
  t.after(async () => { await svc.close(); });
  const baseUrl = `http://127.0.0.1:${svc.server.address().port}`;
  const adminH = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' };

  // 非法组合全部 400
  for (const bad of [
    { repo: 'xiaowang', branches: ['main'], suite: 'bogus' },
    { repo: 'xiaowang', branches: ['main'], suite: 'full', tests: ['game-server/tests/s.test.ts'] },
    { repo: 'xiaowang', branches: ['main'], suite: 'full', retryFailedFrom: randomUUID() },
  ]) {
    const r = await fetch(`${baseUrl}/v1/jobs`, { method: 'POST', headers: adminH, body: JSON.stringify(bad) });
    assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(bad)}, got ${r.status}`);
  }

  // /v1/estimates：suite full 带 branch 枚举出 5 个测试文件（排除 README.md / foo.ts）
  const estRes = await fetch(`${baseUrl}/v1/estimates`, {
    method: 'POST', headers: adminH, body: JSON.stringify({ repo: 'xiaowang', suite: 'full', branch: 'main' }),
  });
  assert.equal(estRes.status, 200, await estRes.clone().text());
  const est = await estRes.json();
  assert.equal(est.selectorCount, EXPECTED_TESTS.length);
  assert.equal(est.filesCount, EXPECTED_TESTS.length);
  assert.ok(est.estimatedHubSeconds >= 1);

  // estimates 的未知分支与不带 suite 却传 branch 都拒绝
  assert.equal((await fetch(`${baseUrl}/v1/estimates`, {
    method: 'POST', headers: adminH, body: JSON.stringify({ repo: 'xiaowang', suite: 'full', branch: 'no-such-branch' }),
  })).status, 400);
  assert.equal((await fetch(`${baseUrl}/v1/estimates`, {
    method: 'POST', headers: adminH, body: JSON.stringify({ repo: 'xiaowang', branch: 'main', tests: EXPECTED_TESTS }),
  })).status, 400);

  // 提交 suite full（tests 省略），服务端枚举并分组规划
  const jobId = randomUUID();
  const jobBody = { repo: 'xiaowang', branches: ['main'], suite: 'full', id: jobId, prefer: 'physical' };
  const r1 = await fetch(`${baseUrl}/v1/jobs`, { method: 'POST', headers: adminH, body: JSON.stringify(jobBody) });
  assert.equal(r1.status, 200, await r1.clone().text());
  const s1 = await r1.json();
  assert.equal(s1.id, jobId);
  assert.ok(Array.isArray(s1.units) && s1.units.length > 0);
  const covered = s1.units.flatMap((u) => (Array.isArray(u.files) && u.files.length ? u.files : [u.file]));
  assert.deepEqual([...new Set(covered)].sort(), [...EXPECTED_TESTS].sort(), '枚举规划覆盖全部 5 个测试文件且不含 README/源码文件');
  assert.ok(s1.units.every((u) => !u.files?.some((f) => f === 'README.md')));

  // 同 id 同参数幂等返回同一批；同 id 不同参数 409
  const r2 = await fetch(`${baseUrl}/v1/jobs`, { method: 'POST', headers: adminH, body: JSON.stringify(jobBody) });
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).id, jobId);
  const r3 = await fetch(`${baseUrl}/v1/jobs`, {
    method: 'POST', headers: adminH,
    body: JSON.stringify({ repo: 'xiaowang', branches: ['main'], tests: EXPECTED_TESTS, id: jobId }),
  });
  assert.equal(r3.status, 409);
});
