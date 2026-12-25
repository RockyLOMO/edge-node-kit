import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  MAX_UNIQUE_TESTS,
  REPO,
  mergeSubmitPlans,
  parsePlanJson,
  parseSubmitArgs,
  runSubmitPlan,
} from '../submit-plan.mjs';

const BOM = String.fromCharCode(0xfeff);
const UUID = '123e4567-e89b-42d3-a456-426614174000';
const UUID_MIXED_CASE = '123E4567-E89B-42D3-A456-426614174000';
const BRANCH = 'test/merge-71-candidate';

const unitStage = (files) => ({ id: 'game-unit', kind: 'unit', files });
const planOf = (tests, extra = {}) => ({ coverage: 'domain', level: 'T3', blocked: [], tests, ...extra });
const wrapped = (plan, extra = {}) => ({ status: 'planned', plan, ...extra });

function makeIo(extra = {}) {
  const io = {
    out: '',
    err: '',
    stdout(text) { io.out += text; },
    stderr(text) { io.err += text; },
    ...extra,
  };
  return io;
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'testhub-submit-plan-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  return dir;
}

const cliTests = (argv) => argv.filter((_, index) => argv[index - 1] === '--test');

test('mergeSubmitPlans：合并重叠的包装/直接计划，映射固定 token 与白名单路径并稳定去重、计数自洽', () => {
  const doc1 = planOf([
    { id: 'docs', kind: 'static' },
    { id: 'tooling', kind: 'selftest', files: ['tools/testing/tests/a.test.mjs', 'tools/agent/tests/b.test.mjs'] },
    unitStage(['game-client/tests/unit/home/x.test.ts', 'game-client/tests/unit/home/y.test.ts']),
    { id: 'game-build', kind: 'build' },
  ]);
  const doc2 = wrapped(planOf([
    { id: 'docs', kind: 'static' },
    unitStage(['game-client/tests/unit/home/x.test.ts', 'game-client/tests/unit/home/z.test.ts']),
    { id: 'server-unit', kind: 'unit', files: ['game-server/tests/save/s.test.ts'] },
    { id: 'server-typecheck', kind: 'build' },
    { id: 'browser-check', kind: 'static' },
    { id: 'voice', kind: 'static' },
    { id: 'game-e2e', kind: 'e2e', files: ['game-client/tests/e2e/home/e.spec.ts'] },
  ], { coverage: 'focused', level: 'T2' }));
  const snapshot = JSON.stringify([doc1, doc2]);

  const merged = mergeSubmitPlans({ branch: BRANCH, id: UUID, plans: [doc1, doc2] });
  const expectedTests = [
    '@docs',
    'tools/testing/tests/a.test.mjs',
    'tools/agent/tests/b.test.mjs',
    'game-client/tests/unit/home/x.test.ts',
    'game-client/tests/unit/home/y.test.ts',
    '@game-build',
    'game-client/tests/unit/home/z.test.ts',
    'game-server/tests/save/s.test.ts',
    '@server-typecheck',
    '@browser-check',
    '@voice',
    'game-client/tests/e2e/home/e.spec.ts',
  ];

  assert.equal(JSON.stringify([doc1, doc2]), snapshot, '纯函数不得修改输入对象');
  assert.equal(merged.repo, REPO);
  assert.equal(merged.repo, 'xiaowang');
  assert.equal(merged.branch, BRANCH);
  assert.equal(merged.id, UUID);
  assert.deepEqual(merged.tests, expectedTests);
  assert.equal(merged.uniqueTotal, 12);
  assert.equal(merged.occurrences, 14);
  assert.equal(merged.duplicateCount, 2);
  assert.equal(merged.planCount, 2);
  assert.deepEqual(merged.stageCounts, {
    docs: 1,
    tooling: 2,
    'game-unit': 3,
    'game-build': 1,
    'server-unit': 1,
    'server-typecheck': 1,
    'browser-check': 1,
    voice: 1,
    'game-e2e': 1,
  });
  assert.equal(Object.values(merged.stageCounts).reduce((a, b) => a + b, 0), merged.uniqueTotal);
  assert.equal(merged.occurrences, merged.uniqueTotal + merged.duplicateCount);

  assert.ok(Array.isArray(merged.cliArgv), '传给 runCli 的必须是数组参数');
  assert.deepEqual(merged.cliArgv.slice(0, 8), ['submit', '--repo', 'xiaowang', '--branch', BRANCH, '--id', UUID, '--test']);
  assert.deepEqual(cliTests(merged.cliArgv), expectedTests);
});

test('512 上限按唯一 selector 计算：重复计数超 512 但唯一不超可过，唯一 513 拒绝且不截断', () => {
  const all = Array.from({ length: 513 }, (_, i) => `game-client/tests/unit/d/u${i}.test.ts`);
  const ok = mergeSubmitPlans({
    branch: BRANCH,
    id: UUID,
    plans: [planOf([unitStage(all.slice(0, 300))]), planOf([unitStage(all.slice(200, 500))])],
  });
  assert.equal(ok.uniqueTotal, 500);
  assert.equal(ok.occurrences, 600);
  assert.equal(ok.duplicateCount, 100);

  const exact = mergeSubmitPlans({
    branch: BRANCH,
    id: UUID,
    plans: [planOf([unitStage([...all.slice(0, 512), ...all.slice(0, 100)])])],
  });
  assert.equal(exact.uniqueTotal, MAX_UNIQUE_TESTS);
  assert.equal(exact.uniqueTotal, 512);

  assert.throws(() => mergeSubmitPlans({
    branch: BRANCH,
    id: UUID,
    plans: [planOf([unitStage(all.slice(0, 500))]), planOf([unitStage(all.slice(480, 513))])],
  }), /512/);
});

test('parsePlanJson 支持 UTF-8 带/不带 BOM 的 {plan} 包装与直接 plan，拒绝坏 JSON 与坏包装', () => {
  const direct = planOf([{ id: 'docs' }]);
  assert.deepEqual(parsePlanJson(JSON.stringify(direct)), direct);
  assert.deepEqual(parsePlanJson(BOM + JSON.stringify(wrapped(direct))), direct);
  assert.deepEqual(parsePlanJson(BOM + JSON.stringify(direct)), direct);

  for (const text of ['', '{', 'null', '[]', '"text"', JSON.stringify({ plan: null }), JSON.stringify(wrapped(direct, { status: 'blocked' }))]) {
    assert.throws(() => parsePlanJson(text, 'fixture.json'), undefined, text.slice(0, 40));
  }
});

test('mergeSubmitPlans 拒绝 T4、非 T0–T3 level、非法 coverage、blocked、historical、unmapped 与 tooling 漏测', () => {
  const baseStage = { id: 'docs', kind: 'static' };
  const badPlans = [
    planOf([baseStage], { level: 'T4' }),
    planOf([baseStage], { level: 't4' }),
    planOf([baseStage], { level: 4 }),
    planOf([baseStage], { level: '4' }),
    planOf([baseStage], { level: 'T5' }),
    planOf([baseStage], { level: 'T4 ' }),
    { coverage: 'domain', blocked: [], tests: [baseStage] },
    planOf([baseStage], { coverage: 'full' }),
    { level: 'T3', blocked: [], tests: [baseStage] },
    planOf([baseStage], { blocked: ['A selected scene lacks its standalone iPad entry'] }),
    planOf([baseStage], { blocked: 'not-an-array' }),
    { coverage: 'domain', level: 'T3', tests: [baseStage] },
    planOf([baseStage], { historical: true }),
    planOf([baseStage], { coverage:'focused', unmapped: ['unknown/path.ts'] }),
    planOf([baseStage], { deferred: [{ phase: 'tooling', reason: 'No targeted tooling test matches the changed path' }] }),
    planOf([]),
    wrapped(planOf([baseStage], { level: 'T4' })),
    null,
    [],
    'bad',
  ];
  for (const bad of badPlans) {
    assert.throws(() => mergeSubmitPlans({ branch: BRANCH, id: UUID, plans: [bad] }), JSON.stringify(bad)?.slice(0, 120));
  }
});

test('mergeSubmitPlans 拒绝不支持/原型键/空测试阶段/跨阶段或非法 selector', () => {
  const badStages = [
    { id: 'skills', kind: 'static' },
    { id: 'game-typecheck', kind: 'build' },
    { id: 'server-build', kind: 'build' },
    { id: 'game-lab-build', kind: 'build' },
    { id: 'old-device', kind: 'static' },
    { id: 'maven', files: ['com.example.FooTest'] },
    { id: 'constructor', files: ['game-client/tests/unit/home/a.test.ts'] },
    { id: '__proto__', files: ['game-client/tests/unit/home/a.test.ts'] },
    { id: 'toString', files: ['game-client/tests/unit/home/a.test.ts'] },
    { id: '' },
    { id: 123 },
    {},
    null,
    { id: 'tooling', kind: 'static' },
    { id: 'tooling', kind: 'selftest', files: [] },
    { id: 'game-unit', kind: 'unit', files: [] },
    { id: 'game-unit', kind: 'unit', files: 'game-client/tests/unit/home/a.test.ts' },
    { id: 'server-unit', kind: 'unit' },
    { id: 'game-e2e', kind: 'e2e', files: null },
  ];
  for (const stage of badStages) {
    assert.throws(() => mergeSubmitPlans({ branch: BRANCH, id: UUID, plans: [planOf([stage])] }), JSON.stringify(stage));
  }

  const badSelectorsByStage = {
    tooling: [
      'tools/agent/a.test.mjs',
      'tools/testing/tests/../secret.test.mjs',
      'tools/testing/tests/a.test.ts',
      './tools/testing/tests/a.test.mjs',
      '/tools/testing/tests/a.test.mjs',
      'tools\\testing\\tests\\a.test.mjs',
      'tools/testing/tests/.hidden/a.test.mjs',
    ],
    'game-unit': [
      '',
      123,
      null,
      'game-client/tests/unit/../unit/a.test.ts',
      'game-client/tests/unit/a.test.js',
      'game-client/tests/unit/a.spec.ts',
      'game-client/tests/e2e/home/a.spec.ts',
      'game-server/tests/save/a.test.ts',
      'tools/testing/tests/a.test.mjs',
      'game-client/tests/unit/a.test.ts --grep=x',
      'game-client/tests/unit/a.test.ts;id',
      'game-client/tests/unit/a+b.test.ts',
      'game-client/tests/unit/中文.test.ts',
      'game-client/tests/unit/a.ts',
      `game-client/tests/unit/${'a'.repeat(490)}.test.ts`,
    ],
    'server-unit': ['game-server/tests/save/a.test.mjs', 'game-client/tests/unit/home/a.test.ts'],
    'game-e2e': ['game-client/tests/e2e/home/a.test.ts', 'game-client/tests/unit/home/a.test.ts'],
  };
  for (const [id, files] of Object.entries(badSelectorsByStage)) {
    for (const file of files) {
      assert.throws(
        () => mergeSubmitPlans({ branch: BRANCH, id: UUID, plans: [planOf([{ id, files: [file] }])] }),
        `${id}: ${String(file).slice(0, 40)}`,
      );
    }
  }

  // 长度边界：总长 ≤500 的深层合法路径可通过，超过 500 拒绝
  const deep = 'game-client/tests/unit/' + 'a/'.repeat(100) + 'b.test.ts';
  assert.ok(deep.length <= 500);
  assert.equal(mergeSubmitPlans({ branch: BRANCH, id: UUID, plans: [planOf([unitStage([deep])])] }).uniqueTotal, 1);
  const tooLong = 'game-client/tests/unit/' + 'a/'.repeat(260) + 'b.test.ts';
  assert.ok(tooLong.length > 500);
  assert.throws(() => mergeSubmitPlans({ branch: BRANCH, id: UUID, plans: [planOf([unitStage([tooLong])])] }), /selector/);
});

test('mergeSubmitPlans 拒绝非 test/* 分支与缺失/非法 UUID', () => {
  const good = planOf([{ id: 'docs' }]);
  for (const branch of ['main', 'master', 'preview', 'test', 'test/', 'test//x', 'test/../x', 'test/a b', 'test/.x/y', undefined]) {
    assert.throws(() => mergeSubmitPlans({ branch, id: UUID, plans: [good] }), String(branch));
  }
  for (const id of [undefined, '', 'not-a-uuid', '123e4567-e89b-42d3-a456', '../../etc']) {
    assert.throws(() => mergeSubmitPlans({ branch: BRANCH, id, plans: [good] }), String(id));
  }
});

test('parseSubmitArgs 严格校验开关、重复项、缺值与外部命令注入', () => {
  const parsed = parseSubmitArgs(['--branch=' + BRANCH, '--id', UUID, '--plan', 'a.json', '--plan=b.json', '--dry-run']);
  assert.deepEqual(parsed, { help: false, branch: BRANCH, id: UUID, plans: ['a.json', 'b.json'], dryRun: true });

  const badArgv = [
    [],
    ['--id', UUID, '--plan', 'a.json'],
    ['--branch', BRANCH, '--plan', 'a.json'],
    ['--branch', BRANCH, '--id', UUID],
    ['--branch', '--dry-run', '--id', UUID, '--plan', 'a.json'],
    ['--branch', BRANCH, '--branch', 'test/other', '--id', UUID, '--plan', 'a.json'],
    ['--branch', BRANCH, '--id', UUID, '--id', UUID, '--plan', 'a.json'],
    ['--branch', BRANCH, '--id', UUID, '--plan', 'a.json', '--dry-run', '--dry-run'],
    ['--branch', BRANCH, '--id', UUID, '--plan', 'a.json', '--dry-run=true'],
    ['--branch', BRANCH, '--id', UUID, '--plan', ''],
    ['--branch', BRANCH, '--id', UUID, '--plan', 'a.json', '--plan'],
    ['--branch', BRANCH, '--id', UUID, '--plan', 'a.json', '--repo', 'other'],
    ['--branch', BRANCH, '--id', UUID, '--plan', 'a.json', '--allow-full'],
    ['--branch', BRANCH, '--id', UUID, '--plan', 'a.json', '--cmd', 'whoami'],
    ['--branch', BRANCH, '--id', UUID, '--plan', 'a.json', '--', 'whoami'],
    ['--branch', BRANCH, '--id', UUID, '--plan', 'a.json', 'positional'],
    ['--branch', BRANCH, '--id', UUID, '--plan', 'a.json', '-x'],
    ['--branch', BRANCH, '--id', UUID, '--plan', 'a\0b'],
  ];
  for (const argv of badArgv) assert.throws(() => parseSubmitArgs(argv), JSON.stringify(argv));
});

test('runSubmitPlan --dry-run 不读配置、不联网、不调 runCli，输出唯一/重复/各阶段计数，兼容 BOM 与 Buffer', async () => {
  const doc1 = planOf([
    { id: 'docs' },
    { id: 'browser-check' },
    unitStage(['game-client/tests/unit/home/a.test.ts', 'game-client/tests/unit/home/b.test.ts']),
  ]);
  const doc2 = wrapped(planOf([
    unitStage(['game-client/tests/unit/home/b.test.ts', 'game-client/tests/unit/home/c.test.ts']),
    { id: 'voice' },
  ]));
  const reads = [];
  const io = makeIo({
    readFile: async (file) => {
      reads.push(file);
      if (file === 'one.json') return BOM + JSON.stringify(wrapped(doc1));
      return Buffer.from(JSON.stringify(doc2), 'utf8');
    },
    runCli: async () => { throw new Error('dry-run 不得调用 runCli'); },
    fetch: async () => { throw new Error('dry-run 不得联网'); },
    env: { TESTHUB_CONFIG: 'Z:\\definitely\\missing\\cli.json' },
  });

  const code = await runSubmitPlan(['--branch', BRANCH, '--id', UUID, '--plan', 'one.json', '--plan', 'two.json', '--dry-run'], io);
  assert.equal(code, 0);
  assert.equal(io.err, '');
  assert.deepEqual(reads, ['one.json', 'two.json']);
  const report = JSON.parse(io.out);
  assert.deepEqual(report, {
    dryRun: true,
    repo: 'xiaowang',
    branch: BRANCH,
    id: UUID,
    planCount: 2,
    uniqueTotal: 6,
    duplicateCount: 1,
    occurrences: 7,
    stageCounts: { docs: 1, 'browser-check': 1, 'game-unit': 3, voice: 1 },
  });
});

test('runSubmitPlan 默认 readFile 读取真实临时文件（UTF-8 带 BOM / 不带 BOM）', async (t) => {
  const dir = tempDir(t);
  const p1 = join(dir, 'with-bom.json');
  const p2 = join(dir, 'no-bom.json');
  writeFileSync(p1, BOM + JSON.stringify(wrapped(planOf([{ id: 'docs' }, unitStage(['game-client/tests/unit/home/a.test.ts'])]))), 'utf8');
  writeFileSync(p2, JSON.stringify(planOf([{ id: 'docs' }, { id: 'game-build' }])), 'utf8');

  const io = makeIo();
  const code = await runSubmitPlan(['--branch', BRANCH, '--id', UUID, '--plan', p1, '--plan', p2, '--dry-run'], io);
  assert.equal(code, 0);
  assert.equal(io.err, '');
  const report = JSON.parse(io.out);
  assert.equal(report.uniqueTotal, 3);
  assert.equal(report.duplicateCount, 1);
  assert.deepEqual(report.stageCounts, { docs: 1, 'game-unit': 1, 'game-build': 1 });
});

test('runSubmitPlan 参数/计划非法时退出码 2、stderr 输出错误 JSON，正式模式也不触发 runCli', async () => {
  const cases = [
    { argv: ['--branch', 'main', '--id', UUID, '--plan', 'ok.json'], readFile: async () => JSON.stringify(planOf([{ id: 'docs' }])) },
    { argv: ['--branch', BRANCH, '--id', 'bad-id', '--plan', 'ok.json'], readFile: async () => JSON.stringify(planOf([{ id: 'docs' }])) },
    { argv: ['--branch', BRANCH, '--id', UUID, '--plan', 'bad.json'], readFile: async () => '{bad json' },
    { argv: ['--branch', BRANCH, '--id', UUID, '--plan', 't4.json'], readFile: async () => JSON.stringify(planOf([{ id: 'docs' }], { level: 'T4' })) },
    { argv: ['--branch', BRANCH, '--id', UUID, '--plan', 'missing.json'], readFile: async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } },
  ];
  for (const { argv, readFile } of cases) {
    for (const extra of [[], ['--dry-run']]) {
      const io = makeIo({ readFile, runCli: async () => { throw new Error('非法输入不得调用 runCli'); } });
      const code = await runSubmitPlan([...argv, ...extra], io);
      assert.equal(code, 2);
      assert.equal(io.out, '');
      const err = JSON.parse(io.err);
      assert.equal(err.ok, false);
      assert.equal(typeof err.error, 'string');
      assert.ok(err.error.length > 0);
    }
  }
});

test('正式模式 mock runCli：进程内传数组、原样透传 stdout/stderr 与退出码、不改 UUID 不重试', async () => {
  const doc = planOf([
    unitStage(['game-client/tests/unit/home/a.test.ts', 'game-client/tests/unit/home/b.test.ts', 'game-client/tests/unit/home/a.test.ts']),
    { id: 'docs' },
  ]);
  const expectedTests = ['game-client/tests/unit/home/a.test.ts', 'game-client/tests/unit/home/b.test.ts', '@docs'];

  const calls = [];
  const okIo = makeIo({
    readFile: async () => JSON.stringify(wrapped(doc)),
    runCli: async (argv, passedIo) => {
      calls.push(argv);
      passedIo.stdout(JSON.stringify({ id: UUID_MIXED_CASE, submitted: true, status: 'pending' }) + '\n');
      return 0;
    },
  });
  const okCode = await runSubmitPlan(['--branch', BRANCH, '--id', UUID_MIXED_CASE, '--plan', 'a.json'], okIo);
  assert.equal(okCode, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [
    'submit', '--repo', 'xiaowang', '--branch', BRANCH, '--id', UUID_MIXED_CASE,
    '--test', expectedTests[0], '--test', expectedTests[1], '--test', expectedTests[2],
  ]);
  assert.equal(cliTests(calls[0]).length, 3);
  assert.deepEqual(JSON.parse(okIo.out), { id: UUID_MIXED_CASE, submitted: true, status: 'pending' });
  assert.equal(okIo.err, '');

  for (const exitCode of [1, 2, 124]) {
    let count = 0;
    const io = makeIo({
      readFile: async () => JSON.stringify(doc),
      runCli: async (argv, passedIo) => {
        count += 1;
        assert.ok(Array.isArray(argv));
        passedIo.stdout(`{"mockOut":${exitCode}}\n`);
        passedIo.stderr(`{"mockErr":${exitCode}}\n`);
        return exitCode;
      },
    });
    const code = await runSubmitPlan(['--branch', BRANCH, '--id', UUID, '--plan', 'a.json'], io);
    assert.equal(code, exitCode, '退出码必须原样透传，不做映射');
    assert.equal(count, 1, '不得重试');
    assert.equal(io.out, `{"mockOut":${exitCode}}\n`);
    assert.equal(io.err, `{"mockErr":${exitCode}}\n`);
  }
});

test('正式模式接入真实 cli.mjs runCli（mock fetch + 隔离临时配置）：POST /v1/jobs 请求体精确、失败原样返回 2 且不重试', async (t) => {
  const dir = tempDir(t);
  const token = 'test-admin-token-0123456789abcdef';
  const configPath = join(dir, 'cli.json');
  writeFileSync(configPath, JSON.stringify({ url: 'http://127.0.0.1:39123', adminToken: token }), 'utf8');
  const env = { ...process.env, TESTHUB_CONFIG: configPath };

  const doc = planOf([
    { id: 'docs' },
    unitStage(['game-client/tests/unit/home/a.test.ts', 'game-client/tests/unit/home/b.test.ts']),
  ], { level: 'T3' });
  const readFile = async () => JSON.stringify({ status: 'planned', plan: doc });

  const requests = [];
  let mode = 'ok';
  const fetchMock = async (url, init) => {
    requests.push({ url, init });
    if (mode === 'conflict') {
      return new Response(JSON.stringify({ code: 'ID_CONFLICT', error: 'job id already used with a different request' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ id: UUID_MIXED_CASE, repo: 'xiaowang', status: 'pending', total: 3, units: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const okIo = makeIo({ readFile, fetch: fetchMock, env });
  const okCode = await runSubmitPlan(['--branch', BRANCH, '--id', UUID_MIXED_CASE, '--plan', 'p.json'], okIo);
  assert.equal(okCode, 0);
  assert.equal(requests.length, 1, '只发一次提交请求');
  assert.equal(requests[0].url, 'http://127.0.0.1:39123/v1/jobs');
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers.authorization, `Bearer ${token}`);
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    repo: 'xiaowang',
    branches: [BRANCH],
    tests: ['@docs', 'game-client/tests/unit/home/a.test.ts', 'game-client/tests/unit/home/b.test.ts'],
    id: UUID_MIXED_CASE,
  });
  assert.ok(!okIo.out.includes(token), '输出不得泄露 adminToken');
  assert.equal(JSON.parse(okIo.out).id, UUID_MIXED_CASE);
  assert.equal(JSON.parse(okIo.out).submitted, true);
  assert.equal(okIo.err, '');

  mode = 'conflict';
  const failIo = makeIo({ readFile, fetch: fetchMock, env: { ...env } });
  const failCode = await runSubmitPlan(['--branch', BRANCH, '--id', UUID_MIXED_CASE, '--plan', 'p.json'], failIo);
  assert.equal(failCode, 2, 'HTTP 409 等 CLI 错误退出码原样透传');
  assert.equal(requests.length, 2, '失败不得偷偷重试');
  assert.equal(failIo.out, '');
  const errBody = JSON.parse(failIo.err);
  assert.equal(errBody.ok, false);
  assert.equal(errBody.status, 409);
  assert.ok(!failIo.err.includes(token));
});
