import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { git } from '../state.mjs';
import { mergeReports, retryParts, retryWorkPlan, reusedParts } from '../../testing/aggregate.mjs';
import { readValidEvidence, retryMismatch } from '../../testing/evidence.mjs';
import { estimatePhases } from '../../testing/estimate.mjs';
import { createPlan } from '../../testing/impact.mjs';
import { mandatoryGaps } from '../../testing/run-spec.mjs';
import { assignPhases } from '../../testing/split.mjs';
import { discard } from '../../testing/tests/support/discard.mjs';

// --retry-failed（2026-12-14 五轮多机验证之后的四项改进之一）的能力自测：防混拼的核对、复用与合并。这一份是新能力，不记 RED；
// 修 bug 的那几项（跨机早退、过期的真实原因、死租约 / 死锁自动收回）在 agent.test.mjs，那个文件能在基线上加载。
// 临时仓库里只放两个要拿机器重任务租约的阶段：server-unit（一个 vitest 文件，替身）和 server-typecheck（tsc 替身），
// 哪个过、哪个不过由仓库外的一个状态文件决定，所以同一份工作区可以先失败再通过，指纹始终不变。
const parent = join(tmpdir(), 'ai', '20261215', 'verify-retry');
const runner = fileURLToPath(new URL('../../testing/runner.mjs', import.meta.url));
const distribute = fileURLToPath(new URL('../../testing/distribute.mjs', import.meta.url));

const fakeVitest = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const args = process.argv.slice(2);
const state = process.env.XW_FIXTURE_STATE ? JSON.parse(readFileSync(process.env.XW_FIXTURE_STATE, 'utf8')) : {};
// 只有测试文件算数（vitest 的 run 子命令不是文件）
const files = args.filter((arg) => !arg.startsWith('--') && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(arg));
if (process.env.XW_FIXTURE_LOG) appendFileSync(process.env.XW_FIXTURE_LOG, 'vitest ' + files.join(' ') + '\\n');
const out = args.find((arg) => arg.startsWith('--outputFile.json=')).slice('--outputFile.json='.length);
const fail = state['server-unit'] === 'fail';
writeFileSync(out, JSON.stringify({
  success: !fail, numTotalTests: files.length, numFailedTests: fail ? files.length : 0, numPassedTests: fail ? 0 : files.length,
  testResults: files.map((file) => ({
    name: resolve(file), status: fail ? 'failed' : 'passed', message: '', startTime: 1, endTime: 2,
    assertionResults: [{ ancestorTitles: [], fullName: 'admin fixture', title: 'admin fixture', status: fail ? 'failed' : 'passed', duration: 12, failureMessages: fail ? ['Error: fixture failure in ' + file] : [] }],
  })),
}));
console.log(fail ? 'FAIL fixture' : 'PASS fixture');
process.exitCode = fail ? 1 : 0;
`;

const fakeTsc = `
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const state = process.env.XW_FIXTURE_STATE ? JSON.parse(readFileSync(process.env.XW_FIXTURE_STATE, 'utf8')) : {};
if (process.env.XW_FIXTURE_LOG) appendFileSync(process.env.XW_FIXTURE_LOG, 'tsc ' + args.join(' ') + '\\n');
const fail = state['server-typecheck'] === 'fail';
if (fail) {
  console.error('error TS9999: fixture type error in src/admin.ts');
  process.exitCode = 2;
} else {
  console.log('fixture typecheck ok');
}
`;

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** 临时仓库：T1 的 server 改动（未提交）→ 计划 = server-unit + server-typecheck；agent 运行时目录和替身的状态都在仓库外，不进指纹 */
async function fixture(t) {
  await mkdir(parent, { recursive: true });
  const base = await mkdtemp(join(parent, 'case-'));
  t.after(() => {
    assert.equal(dirname(base), parent);
    discard(base);
  });
  const root = join(base, 'repo');
  const runtime = join(base, 'machine');
  const log = join(base, 'calls.log');
  const state = join(base, 'state.json');
  await mkdir(root);
  git(root, ['init', '-qb', 'main']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['config', 'user.email', 'fixture@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  const put = async (path, data) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), data);
  };
  await put('.gitignore', 'node_modules/\ndist/\n');
  await put('docs/说明.md', '# 基线\n');
  await put('game-server/src/admin.ts', 'export const admin = 1;\n');
  await put('game-server/tests/platform/admin.test.ts', "import { admin } from '../../src/admin';\nexport const check = admin;\n");
  await put('game-server/node_modules/vitest/vitest.mjs', fakeVitest);
  await put('game-server/node_modules/typescript/bin/tsc', fakeTsc);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'fixture baseline']);
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  await writeFile(join(root, 'game-server', 'src', 'admin.ts'), 'export const admin = 2;\n');
  await writeFile(state, '{}');
  // runner 用隔离的运行时目录排自己的队，也不继承外层 verify:selftest 的租约 / 受管任务环境（runId 会被当成固定报告名）
  const env = { ...process.env, XIAOWANG_AGENT_RUNTIME: runtime, XW_FIXTURE_LOG: log, XW_FIXTURE_STATE: state };
  delete env.XIAOWANG_HEAVY_LEASE;
  delete env.XIAOWANG_MANAGED_COMMAND;
  delete env.XW_VERIFY_RUN_ID;
  delete env.XW_JOBS_JOB_ID;
  delete env.XW_JOBS_VERIFY_ENTRY;
  const run = (args, extra = {}) => {
    const result = spawnSync(process.execPath, [runner, ...args], { cwd: root, env: { ...env, ...extra }, encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 32 * 1024 * 1024 });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr, json: parse(result.stdout) };
  };
  const plan = async () => createPlan({ root });
  return { base, root, runtime, log, state, env, run, plan, put };
}

const phaseStates = (report) => report.phases.map(({ id, status }) => [id, status]);

test('--retry-failed reruns only the failed parts, reuses the passed ones from the earlier run, and a green merged result saves evidence', { timeout: 180_000 }, async (t) => {
  const f = await fixture(t);
  await writeFile(f.state, JSON.stringify({ 'server-unit': 'fail' }));
  const first = f.run(['--json']);
  assert.equal(first.code, 1, first.stderr + first.stdout.slice(0, 2000));
  assert.equal(first.json.status, 'failed');
  assert.deepEqual(phaseStates(first.json), [['server-unit', 'failed'], ['server-typecheck', 'passed']]);
  const plan = await f.plan();
  assert.deepEqual(plan.tests.map(({ id }) => id), ['server-unit', 'server-typecheck']);
  assert.equal(readValidEvidence(f.root, plan), undefined, 'a failed run leaves no evidence');
  // 没过的阶段带着用例自己的原因和日志路径，不只是一个 failed
  assert.match(first.json.phases[0].tests.find(({ status }) => status === 'failed').error, /fixture failure/);
  assert.ok(existsSync(first.json.phases[0].log));

  await rm(f.log, { force: true });
  await writeFile(f.state, '{}');
  const retry = f.run(['--json', '--retry-failed', 'latest']);
  assert.equal(retry.code, 0, retry.stderr + retry.stdout.slice(0, 2000));
  const report = retry.json;
  assert.equal(report.status, 'passed');
  assert.equal(report.retryOf, first.json.runId);
  assert.equal(report.reused.from, first.json.runId);
  assert.deepEqual(report.reused.again, [{ id: 'server-unit', files: ['game-server/tests/platform/admin.test.ts'] }]);
  assert.deepEqual(report.reused.parts, [{ id: 'server-typecheck', machines: ['local'] }]);
  assert.deepEqual(phaseStates(report), [['server-unit', 'passed'], ['server-typecheck', 'passed']]);
  assert.ok(!report.phases[0].runs.some((run) => run.reused), 'the failed phase really ran again');
  assert.equal(report.phases[1].runs[0].reused, first.json.runId, 'the passed phase is marked as reused from the earlier run');
  assert.equal(report.phases[1].log, first.json.phases[1].log, 'the reused phase keeps the log path of the run that produced it');
  assert.equal(report.subset.label, 'retry-failed ' + first.json.runId);
  const calls = await readFile(f.log, 'utf8');
  assert.match(calls, /^vitest tests\/platform\/admin\.test\.ts/m);
  assert.doesNotMatch(calls, /tsc/, 'the passed typecheck did not run again');
  // 合成后的报告是整个计划的结论：全绿才留证据，之后同样的内容直接复用
  const saved = readValidEvidence(f.root, plan);
  assert.equal(saved?.reportPath, report.reportPath);
  const plain = f.run(['--json']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(plain.json.status, 'reused');
});

test('--retry-failed that still fails exits 1, reuses the passed parts and ran only the failed one', { timeout: 180_000 }, async (t) => {
  const f = await fixture(t);
  await writeFile(f.state, JSON.stringify({ 'server-unit': 'fail' }));
  const first = f.run(['--json']);
  assert.equal(first.code, 1, first.stderr);
  await rm(f.log, { force: true });
  const again = f.run(['--json', '--retry-failed', first.json.runId]);
  assert.equal(again.code, 1, again.stderr + again.stdout.slice(0, 2000));
  assert.equal(again.json.status, 'failed');
  assert.equal(again.json.reused.from, first.json.runId);
  assert.deepEqual(phaseStates(again.json), [['server-unit', 'failed'], ['server-typecheck', 'passed']]);
  assert.equal(again.json.phases[1].runs[0].reused, first.json.runId);
  assert.match(again.json.phases[0].tests.find(({ status }) => status === 'failed').error, /fixture failure/);
  const calls = await readFile(f.log, 'utf8');
  assert.match(calls, /vitest/);
  assert.doesNotMatch(calls, /tsc/);
  assert.equal(readValidEvidence(f.root, await f.plan()), undefined, 'still failing: no evidence');
  // 两个阶段都没过的一轮：没过的构建步骤把是哪一步、退出码、最后输出和日志路径带进报告；重跑时两个都再跑，没有可复用的
  await writeFile(f.state, JSON.stringify({ 'server-unit': 'fail', 'server-typecheck': 'fail' }));
  const both = f.run(['--json']);
  assert.equal(both.code, 1, both.stderr);
  assert.match(both.json.phases[1].error, /step `tsc --noEmit -p tsconfig\.json` exited with code 2; last output: error TS9999: fixture type error in src\/admin\.ts; full log: .*server-typecheck\.log/, 'a failed build step carries its step, exit code, last output and log path');
  await rm(f.log, { force: true });
  const worse = f.run(['--json', '--retry-failed', both.json.runId]);
  assert.equal(worse.code, 1, worse.stderr);
  assert.deepEqual(worse.json.reused.parts, []);
  assert.deepEqual(phaseStates(worse.json), [['server-unit', 'failed'], ['server-typecheck', 'failed']]);
  const againCalls = await readFile(f.log, 'utf8');
  assert.match(againCalls, /vitest/);
  assert.match(againCalls, /tsc/);
});

test('--retry-failed rejects different inputs and allows a changed HEAD when contents match', { timeout: 180_000 }, async (t) => {
  const f = await fixture(t);
  await writeFile(f.state, JSON.stringify({ 'server-unit': 'fail' }));
  const first = f.run(['--json']);
  const runId = first.json.runId;
  const refused = (result, key) => {
    assert.equal(result.code, 2, result.stderr + result.stdout.slice(0, 500));
    assert.equal(result.json.status, 'blocked');
    assert.match(result.json.error, new RegExp(`--retry-failed 不能复用 ${runId}：${key} 对不上——`));
    assert.match(result.json.error, /去掉 --retry-failed 直接重跑（默认 --reuse/);
    return result.json.error;
  };
  // 环境不是一类（多了一个会影响测试的环境变量）：点名是哪个变量
  assert.match(refused(f.run(['--json', '--retry-failed', runId], { E2E_CHANNEL: 'bundled' }), 'environment'), /环境变量：.*E2E_CHANNEL/);
  // 计划不同（--level 抬高了级别）
  refused(f.run(['--json', '--retry-failed', runId, '--level', '3']), 'tests');
  // 诊断范围不同
  refused(f.run(['--json', '--retry-failed', runId, '--include-quarantined']), 'diagnostic');
  // 工作区内容变了
  await writeFile(join(f.root, 'docs', '说明.md'), '# 改过了\n');
  assert.match(refused(f.run(['--json', '--retry-failed', runId]), 'workspaceFingerprint'), /工作区内容变了/);
  await writeFile(join(f.root, 'docs', '说明.md'), '# 基线\n');
  // 空提交不影响测试输入；预览应继续选出同一组未完成部分。
  git(f.root, ['commit', '-q', '--allow-empty', '-m', 'moved']);
  const sameContents = f.run(['--json', '--dry-run', '--retry-failed', runId]);
  assert.equal(sameContents.code, 0, sameContents.stderr);
  assert.equal(sameContents.json.retry.runId, runId);
  // 那一轮是 stale：它的结果已经作废
  const staleDir = join(dirname(first.json.reportPath), '..', 'stale-run');
  await mkdir(staleDir, { recursive: true });
  await writeFile(join(staleDir, 'report.json'), JSON.stringify({ ...first.json, runId: 'stale-run', status: 'stale', exitCode: 3, stale: '运行期间本机工作区有改动' }));
  const staleRefusal = f.run(['--json', '--retry-failed', 'stale-run']);
  assert.equal(staleRefusal.code, 2, staleRefusal.stderr);
  assert.match(staleRefusal.json.error, /--retry-failed 不能复用 stale-run：status 对不上——那一轮是 stale/);
  // 不存在的 runId；和 --run / --force 一起用：都拒绝
  const missing = f.run(['--json', '--retry-failed', 'no-such-run']);
  assert.equal(missing.code, 2, missing.stderr);
  assert.match(missing.json.error, /找不到那一轮的报告/);
  assert.equal(f.run(['--json', '--retry-failed', runId, '--force']).code, 2);
  assert.equal(f.run(['--json', '--run', 'whatever.json', '--retry-failed', runId]).code, 2);
  // 预览（不跑）：说清重跑什么、复用什么；分发入口的预览和拒绝也一样
  const preview = f.run(['--dry-run', '--retry-failed', runId]);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /Retry · 重跑 1 个部分，复用 1 个来自/);
  assert.match(preview.stdout, /复用  server-typecheck  ← .* · 本机/);
  const distributed = spawnSync(process.execPath, [distribute, '--dry-run', '--retry-failed', runId], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(distributed.status, 0, distributed.stderr);
  assert.match(distributed.stdout, /server-unit \(1 files\) · 重跑/);
  assert.match(distributed.stdout, /server-typecheck · 复用自/);
  assert.match(distributed.stdout, /Retry · 重跑 1 个部分.*复用 1 个通过的部分/);
  const blocked = spawnSync(process.execPath, [distribute, '--json', '--retry-failed', 'stale-run'], { cwd: f.root, env: f.env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.equal(parse(blocked.stdout).status, 'blocked');
  assert.match(parse(blocked.stdout).error, /status 对不上——那一轮是 stale/);
});

test('retry parts: cut segments and failed files are rerun, passed files reused, whole phases need a passing run, and an e2e retry carries game-build', () => {
  const plan = { tests: [
    { id: 'docs', kind: 'static' },
    { id: 'game-unit', kind: 'unit', files: ['game-client/tests/unit/a.test.ts', 'game-client/tests/unit/b.test.ts', 'game-client/tests/unit/c.test.ts'] },
    { id: 'game-build', kind: 'build' },
    { id: 'game-e2e', kind: 'e2e', files: ['game-client/tests/e2e/x.spec.ts', 'game-client/tests/e2e/y.spec.ts'] },
  ] };
  // 2026-12-14 那种合成报告：本机先出了用例失败，测试服1 的那几段被提前结束
  const earlier = { runId: 'r1', status: 'failed', context: { tools: {} }, phases: [
    { id: 'docs', status: 'failed', code: 1, tests: [{ id: 'docs（测试服1这一段提前结束，没跑）', status: 'notRun', machine: '测试服1' }], runs: [{ machine: '测试服1', status: 'aborted', earlyExit: true }] },
    { id: 'game-unit', status: 'failed', code: 1, runs: [{ machine: 'local', status: 'failed', files: 2, log: 'L' }, { machine: '测试服1', status: 'aborted', earlyExit: true, files: 1 }], tests: [
      { id: 'a > ok', file: 'D:/x/game-client/tests/unit/a.test.ts', status: 'passed', machine: 'local', durationMs: 3 },
      { id: 'b > boom', file: 'D:/x/game-client/tests/unit/b.test.ts', status: 'failed', machine: 'local', durationMs: 4, error: 'boom' },
      { id: 'game-unit（测试服1这一段提前结束，没跑）', status: 'notRun', machine: '测试服1' },
    ] },
    { id: 'game-build', status: 'failed', code: 1, runs: [{ machine: 'local', status: 'passed', durationMs: 5, log: 'LB' }, { machine: '测试服2', status: 'passed', durationMs: 9 }, { machine: '测试服1', status: 'aborted', earlyExit: true }] },
    { id: 'game-e2e', status: 'failed', code: 1, runs: [{ machine: 'local', status: 'failed', files: 1, log: 'LX' }, { machine: '测试服2', status: 'passed', files: 1, log: 'LY' }], tests: [
      { id: 'x.spec.ts > one', file: 'x.spec.ts', status: 'unexpected', machine: 'local', durationMs: 1 },
      { id: 'x.spec.ts > two', file: 'x.spec.ts', status: 'notRun', machine: 'local', durationMs: null },
      { id: 'y.spec.ts > one', file: 'y.spec.ts', status: 'expected', machine: '测试服2', durationMs: 2 },
      { id: 'y.spec.ts > legacy', file: 'y.spec.ts', status: 'notApplicable', machine: '测试服2', durationMs: 0 },
    ] },
  ] };
  const parts = retryParts(plan, earlier);
  assert.deepEqual(parts.again, [
    { id: 'docs' },
    { id: 'game-unit', files: ['game-client/tests/unit/b.test.ts', 'game-client/tests/unit/c.test.ts'] },
    { id: 'game-e2e', files: ['game-client/tests/e2e/x.spec.ts'] },
  ]);
  assert.deepEqual(parts.reused, [
    { id: 'game-unit', files: ['game-client/tests/unit/a.test.ts'], machines: ['local'] },
    { id: 'game-build', machines: ['local', '测试服2'] },
    { id: 'game-e2e', files: ['game-client/tests/e2e/y.spec.ts'], machines: ['测试服2'] },
  ]);
  // 工作计划只留重跑的，加上跑端到端要带的 game-build（标成 dependencyOnly，不算重跑项）
  const work = retryWorkPlan(plan, parts, ['game-build']);
  assert.deepEqual(work.tests.map(({ id, files, dependencyOnly }) => [id, files, !!dependencyOnly]), [
    ['docs', undefined, false],
    ['game-unit', ['game-client/tests/unit/b.test.ts', 'game-client/tests/unit/c.test.ts'], false],
    ['game-build', undefined, true],
    ['game-e2e', ['game-client/tests/e2e/x.spec.ts'], false],
  ]);
  // 分配时跑端到端的那台自动带上 game-build（依赖），不再单独算一份工作
  const estimates = estimatePhases(work.tests);
  const split = assignPhases(work.tests, { local: estimates, remote: estimates, remoteShare: 1, costs: {} });
  assert.deepEqual(split.runs.remote.map(({ id, dependency, files }) => [id, !!dependency, files]), [
    ['docs', false, undefined],
    ['game-unit', false, ['game-client/tests/unit/b.test.ts', 'game-client/tests/unit/c.test.ts']],
    ['game-build', true, undefined],
    ['game-e2e', false, ['game-client/tests/e2e/x.spec.ts']],
  ]);
  // 强制回归的门禁照常：复用的那部分算「派过一次」，和重跑的合起来每个强制文件恰好一次
  const mandatory = { ...plan, regression: { taskIds: ['t'], manifestDigest: 'd', mandatory: [{ phase: 'game-e2e', file: 'game-client/tests/e2e/y.spec.ts', case: 'one' }] } };
  assert.deepEqual(mandatoryGaps(mandatory, [parts.reused, split.runs.remote]), []);
  assert.match(mandatoryGaps(mandatory, [split.runs.remote])[0], /y\.spec\.ts :: one is dispatched 0 time\(s\)/);
  // 复用的部分写成合成用的 parts：按那一轮报告里的机器分组，带着原来的用例结果、耗时和日志路径，标着 reused
  const reused = reusedParts(earlier, parts.reused);
  assert.deepEqual(reused.map(({ machine, report }) => [machine, report.reused, report.phases.map((phase) => `${phase.id}:${phase.status}:${phase.tests.length}:${phase.log}`)]), [
    ['local', 'r1', ['game-unit:passed:1:L', 'game-build:passed:0:LB']],
    ['测试服2', 'r1', ['game-build:passed:0:undefined', 'game-e2e:passed:2:LY']],
  ]);
  const fresh = [{ machine: 'local', report: { phases: [
    { id: 'docs', kind: 'static', status: 'passed', code: 0, durationMs: 5, tests: [], unexpectedSkips: 0 },
    { id: 'game-unit', kind: 'unit', status: 'passed', code: 0, files: ['game-client/tests/unit/b.test.ts', 'game-client/tests/unit/c.test.ts'], durationMs: 9, unexpectedSkips: 0,
      tests: [{ id: 'b > ok', file: 'D:/x/game-client/tests/unit/b.test.ts', status: 'passed' }, { id: 'c > ok', file: 'D:/x/game-client/tests/unit/c.test.ts', status: 'passed' }] },
    { id: 'game-build', kind: 'build', status: 'passed', code: 0, durationMs: 3, tests: [], unexpectedSkips: 0 },
    { id: 'game-e2e', kind: 'e2e', status: 'passed', code: 0, files: ['game-client/tests/e2e/x.spec.ts'], durationMs: 4, unexpectedSkips: 0,
      tests: [{ id: 'x.spec.ts > one', file: 'x.spec.ts', status: 'expected' }, { id: 'x.spec.ts > two', file: 'x.spec.ts', status: 'expected' }] },
  ] } }];
  const merged = mergeReports(plan, [...fresh, ...reused]);
  assert.equal(merged.statusCode, 0);
  assert.ok(merged.phases.every((phase) => phase.status === 'passed'));
  const e2e = merged.phases.find(({ id }) => id === 'game-e2e');
  assert.equal(e2e.runs.find((run) => run.machine === '测试服2').reused, 'r1');
  assert.ok(!e2e.runs.find((run) => run.machine === 'local').reused, 'the rerun segment is not marked as reused');
  assert.deepEqual(e2e.tests.map(({ status, machine }) => [status, machine]), [['expected', 'local'], ['expected', 'local'], ['expected', '测试服2'], ['notApplicable', '测试服2']]);
  // 只并入复用的部分、重跑的还没跑：覆盖不全，是阻塞（退出码 2），不是通过
  assert.equal(mergeReports(plan, reused).statusCode, 2);
  // 没有报告的阶段整个重跑；单机报告（没有 runs）也认
  const single = retryParts(plan, { runId: 's', status: 'failed', phases: [{ id: 'docs', status: 'passed', code: 0, tests: [] }, { id: 'game-unit', status: 'failed', code: 1, tests: [{ id: 'a > ok', file: 'game-client/tests/unit/a.test.ts', status: 'passed' }, { id: 'b > boom', file: 'game-client/tests/unit/b.test.ts', status: 'failed' }] }] });
  assert.deepEqual(single.again.map(({ id }) => id), ['game-unit', 'game-build', 'game-e2e']);
  assert.deepEqual(single.reused, [{ id: 'docs', machines: ['local'] }, { id: 'game-unit', files: ['game-client/tests/unit/a.test.ts'], machines: ['local'] }]);
});

test('retryMismatch names the first key that differs and accepts an identical, non-stale run', () => {
  const plan = { schemaVersion: 1, policyVersion: 'p1', headSha: 'aaaa1111', workspaceFingerprint: 'ffff2222', tests: [{ id: 'docs', kind: 'static' }] };
  const context = { tools: { browser: null, playwright: '1.0', node: 'v24.1.1' }, environment: [['E2E_CLOCK', 'h']], lockfiles: 'l', operatingSystem: ['win32', '10', 'x64'] };
  const earlier = { runId: 'r', status: 'failed', context, plan, diagnostic: false };
  assert.equal(retryMismatch(plan, context, earlier), null);
  assert.equal(retryMismatch(plan, context, { ...earlier, status: 'passed' }), null);
  const key = (nextPlan, nextContext = context, nextEarlier = earlier, options) => retryMismatch(nextPlan, nextContext, nextEarlier, options)?.key;
  assert.equal(key({ ...plan, workspaceFingerprint: 'other' }), 'workspaceFingerprint');
  assert.equal(key({ ...plan, headSha: 'bbbb3333' }), undefined);
  assert.equal(key({ ...plan, policyVersion: 'p2' }), 'policyVersion');
  assert.equal(key({ ...plan, schemaVersion: 2 }), 'schemaVersion');
  assert.equal(key({ ...plan, regression: { taskIds: ['t'], manifestDigest: 'd', mandatory: [] } }), 'regression');
  assert.equal(key({ ...plan, tests: [{ id: 'docs', kind: 'static' }, { id: 'voice', kind: 'static' }] }), 'tests');
  assert.equal(key(plan, { ...context, tools: { ...context.tools, playwright: '1.1' } }), 'environment');
  assert.match(retryMismatch(plan, { ...context, environment: [['E2E_CLOCK', 'other']] }, earlier).message, /环境变量的值不一样：E2E_CLOCK/);
  assert.match(retryMismatch(plan, { ...context, tools: { ...context.tools, node: 'v22.0.0' } }, earlier).message, /Node 大版本/);
  assert.equal(key(plan, context, { ...earlier, status: 'stale', error: '工作区变了' }), 'status');
  assert.equal(key(plan, context, { ...earlier, environmentMismatches: [{ field: 'nodeMajor' }] }), 'environmentMismatches');
  assert.equal(key(plan, context, earlier, { diagnostic: true }), 'diagnostic');
  assert.equal(retryMismatch({ ...plan, headSha: 'bbbb3333' }, context, earlier), null);
});
