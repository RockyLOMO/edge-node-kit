import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { assignPhases } from '../split.mjs';

import { retryParts, retryWorkPlan } from '../aggregate.mjs';
import { gameE2eCommands, jobCommands } from '../commands.mjs';
import { evidenceKey } from '../evidence.mjs';
import { parseVerifyArgs } from '../jobs.mjs';
import { buildRunSpec, mandatoryGaps, selectRun } from '../run-spec.mjs';

test('tooling command runs only explicitly selected files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xw-tooling-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const init = spawnSync('git', ['init', '-q'], { cwd: root, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  mkdirSync(join(root, 'tools/testing/tests'), { recursive: true });
  const wanted = 'tools/testing/tests/wanted.test.mjs';
  writeFileSync(join(root, wanted), "import { test } from 'node:test'; test('explicit tooling test', () => {});\n");
  writeFileSync(join(root, 'tools/testing/tests/unrelated.test.mjs'), "throw new Error('unrelated tooling test ran');\n");
  const command = fileURLToPath(new URL('../command.mjs', import.meta.url));
  const env = { ...process.env, XIAOWANG_AGENT_RUNTIME: join(root, '.git', 'test-machine') };
  delete env.NODE_TEST_CONTEXT;
  delete env.XIAOWANG_HEAVY_LEASE;
  const run = (path) => spawnSync(process.execPath, [command, 'tooling', path], { cwd: root, env, encoding: 'utf8' });
  const selected = run(wanted);
  assert.equal(selected.status, 0, selected.stdout + selected.stderr);
  assert.match(selected.stdout, /explicit tooling test/);
  const missing = run('tools/testing/tests/missing.test.mjs');
  assert.equal(missing.status, 2, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /Unknown tooling test file/);
});

test('GM public E2E runs one deployable build and exact named specs without the Lab', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xw-gm-e2e-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'game-client/tests/e2e/gm'), { recursive: true });
  const admin = 'tests/e2e/gm/gm-admin.spec.ts';
  const world = 'tests/e2e/gm/gm-world-clock.spec.ts';
  for (const file of [admin, world]) writeFileSync(join(root, 'game-client', file), '');
  const jobs = gameE2eCommands(root, ['--public-build', admin, world, '--grep', 'clock']);
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs[0], jobCommands(root, 'game-public-build')[0]);
  assert.equal(jobs[1].args[3], '--grep=clock');
  const selectedNames = names => jobs[1].args.slice(4).some(pattern => new RegExp(pattern).test(names));
  assert(selectedNames(world));
  assert(selectedNames(admin));
  assert(!selectedNames('tests/e2e/gm/gm-admin/spec/ts'));
  assert(!selectedNames('tests/e2e/town/town.doc48.spec.ts'));
  assert.throws(() => gameE2eCommands(root, ['--public-build']), /explicit standalone GM spec/);
  assert.throws(() => gameE2eCommands(root, ['--public-build', 'tests/e2e/home/home.spec.ts']), /explicit standalone GM spec/);
  assert.throws(() => gameE2eCommands(root, ['--public-build', admin, '--config=x']), /config/);
  assert.equal(gameE2eCommands(root, ['--public-build', admin, '--list']).length, 1);
  assert.deepEqual(gameE2eCommands(root, ['--list']), jobCommands(root, 'game-e2e', ['--list']));
  assert.deepEqual(gameE2eCommands(root, [world]), [...jobCommands(root, 'game-build'), ...jobCommands(root, 'game-e2e', [world])]);
});

test('--only reaches the managed job and the remote runner unchanged, both entrypoints refuse unknown domains before any work, and a run spec carries its restriction', () => {
  assert.deepEqual(parseVerifyArgs(['--only', 'home,supermarket', '--scope', 'home']), ['--only', 'home,supermarket', '--scope', 'home']);
  assert.throws(() => parseVerifyArgs(['--only']), /needs a value/);
  assert.throws(() => parseVerifyArgs(['--only', 'all']), /--only/);

  const plan = { coverage: 'focused', only: ['home', 'supermarket'], tests: [{ id: 'docs' }] };
  const spec = buildRunSpec(plan, 'remote', plan.tests);
  assert.deepEqual(spec.only, ['home', 'supermarket']);
  assert.deepEqual(selectRun(plan, spec).tests, plan.tests);
  // 清单是按带 --only 的计划写的：拿去对一份范围不同的计划（筛的域不一样，或者根本没筛）就拒绝
  assert.throws(() => selectRun({ ...plan, only: ['home'] }, spec), /different --only/);
  assert.throws(() => selectRun({ ...plan, only: undefined }, spec), /different --only/);
  const open = { coverage: 'focused', tests: plan.tests };
  assert.equal('only' in buildRunSpec(open, 'remote', plan.tests), false, '没筛的计划写出来的清单和以前一字不差');
  assert.deepEqual(selectRun(open, buildRunSpec(open, 'remote', plan.tests)).tests, plan.tests);

  for (const entry of ['runner', 'distribute']) {
    const file = fileURLToPath(new URL('../' + entry + '.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [file, '--json', '--base', 'invalid-only-guard-base', '--only', 'garden'], { encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /--only/, entry);
  }
});

test('ready evidence keys keep focused, domain and Full plans separate', () => {
  const base = { schemaVersion: 1, policyVersion: 'test', workspaceFingerprint: 'same', tests: [] };
  const key = (coverage, level) => evidenceKey({ ...base, coverage, level }, {});
  assert.notEqual(key('focused', 'T3'), key('domain', 'T3'));
  assert.notEqual(key('domain', 'T3'), key('domain', 'T4'));
});

test('selected tooling tests use exact root-relative paths without expanding the tool test suite', () => {
  const file = 'tools/testing/tests/verify-options.test.mjs';
  const [{ args }] = jobCommands('local-fixture', 'tooling', [], { testFiles: [file] });
  assert.deepEqual(args, ['--test', '--test-concurrency=4', file]);
  const [all] = jobCommands('local-fixture', 'tooling');
  assert.ok(all.args.includes('tools/testing/tests/*.test.mjs'));
  assert.ok(all.args.includes('tools/agent/tests/*.test.mjs'));
});

test('2026-12-21：一批工具测试同时跑几个文件跟着机器配置走（testConcurrency），没配时是默认的 4', () => {
  const file = 'tools/testing/tests/verify-options.test.mjs';
  // gj-pc 的终端安全软件让并发多了反而更慢：machine.json 给它配 2，命令行里就是 --test-concurrency=2
  const [{ args }] = jobCommands('local-fixture', 'tooling', [], { testFiles: [file], testConcurrency: 2 });
  assert.deepEqual(args, ['--test', '--test-concurrency=2', file]);
  assert.deepEqual(jobCommands('local-fixture', 'tooling', [], { testFiles: [file], testConcurrency: 1 })[0].args, ['--test', '--test-concurrency=1', file]);
  assert.deepEqual(jobCommands('local-fixture', 'tooling')[0].args.slice(0, 2), ['--test', '--test-concurrency=4'], '不给就是默认值，整套工具测试的入口不变');
  // 写错了直接报错，不悄悄退回默认值
  for (const bad of [0, 9, 2.5, '2']) {
    assert.throws(() => jobCommands('local-fixture', 'tooling', [], { testFiles: [file], testConcurrency: bad }), /testConcurrency/, `got ${JSON.stringify(bad)}`);
  }
});

test('a distributed run spec rejects a different coverage even with the same phases', () => {
  const plan = { coverage: 'domain', tests: [{ id: 'docs' }] };
  const spec = buildRunSpec(plan, 'remote', plan.tests);
  assert.deepEqual(selectRun(plan, spec).tests, plan.tests);
  assert.throws(() => selectRun({ ...plan, coverage: 'focused' }, spec), /different coverage/);
});

test('test:full requires explicit authorization before starting any suite', () => {
  const file = fileURLToPath(new URL('../test-full.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [file], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--allow-full/);
  assert.equal(result.stdout, '');
});

test('tooling assignments and retries contain exactly the selected tests', async () => {
  const { verificationPlanLabel } = await import('../verify-options.mjs');
  const files = ['tools/testing/tests/one.test.mjs', 'tools/testing/tests/two.test.mjs'];
  const phase = { id: 'tooling', kind: 'selftest', files };
  const plan = {
    level: 'T1',
    coverage: 'focused',
    domains: [],
    tests: [phase],
    regression: { mandatory: files.map((file) => ({ phase: 'tooling', file, case: 'fixture' })) },
  };
  assert.equal(verificationPlanLabel(plan), 'T1 · focused · tooling');
  // 耗时模型要写全（estimatePhases 的输出都带 base）：单个文件的权重按「base + perFile × 文件数」折算，缺了 base 权重就是 NaN，
  // 两个文件谁重谁轻比不出来，以前靠平手规则碰巧一边一个
  const estimate = [{ id: 'tooling', whole: 10, base: 0, fixed: 0, perFile: 5 }];
  const distribute = (tests) => Object.values(assignPhases(tests, { local: estimate, remote: estimate, remoteShare: 0.5 }).runs);
  const assigned = distribute(plan.tests);
  assert.deepEqual(mandatoryGaps(plan, assigned), []);
  assert.equal(assigned.filter((runs) => runs.length).length, 2);
  for (const runs of assigned) {
    const [selected] = selectRun(plan, buildRunSpec(plan, 'subset', runs)).tests;
    assert.equal(selected.files.length, 1);
    const [{ args }] = jobCommands('local-fixture', 'tooling', [], { testFiles: selected.files });
    assert.deepEqual(args.slice(2), selected.files);
  }

  const parts = retryParts(plan, {
    phases: [{
      id: 'tooling',
      tests: [{ file: files[0], status: 'passed' }, { file: files[1], status: 'failed' }],
    }],
  });
  const retry = retryWorkPlan(plan, parts, []);
  assert.deepEqual(retry.tests[0].files, [files[1]]);
  const retryRuns = distribute(retry.tests).find((runs) => runs.length);
  const [selected] = selectRun(plan, buildRunSpec(plan, 'retry', retryRuns)).tests;
  assert.deepEqual(selected.files, [files[1]]);
  assert.deepEqual(mandatoryGaps(plan, [parts.reused, retryRuns]), []);
  assert.match(mandatoryGaps(plan, [retryRuns])[0], /one\.test\.mjs.*dispatched 0 time/);
});
