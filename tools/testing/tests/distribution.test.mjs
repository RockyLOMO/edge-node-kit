import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dedupeParts, describeBrokenLocal, environmentMismatches, hasTestFailures, judgeRun, judgeRuns, mergeReports, recoverLocalLease, savesEvidence } from '../aggregate.mjs';
import { dispatchRequirements, evaluateDispatchCompatibility, inspectMachineEnvironment, lockfileDigest } from '../evidence.mjs';
import {
  costsFromHistory, defaultPhaseSeconds, defaultSeconds, dynamicCaseSeconds, estimatePhases, fileCosts, fileSamples, fileSamplesOfReport,
  managedPhaseTimeoutMs, MANAGED_COMMAND_DEFAULT_MS, planFileOf, readHistory, referenceCosts, subsetSeconds,
} from '../estimate.mjs';
import { missingMandatory } from '../regression-evidence.mjs';
import { buildRunSpec, selectRun } from '../run-spec.mjs';
import { bundleBase, snapshotCommit, worktreeDirty } from '../snapshot.mjs';
import { fingerprint } from '../git.mjs';
import { distributedCheckpoint } from '../checkpoint.mjs';
import { assignPhases, splitAmongMachines } from '../split.mjs';
import { discard } from './support/discard.mjs';

const files = (prefix, count) => Array.from({ length: count }, (_, index) => `${prefix}${index}.ts`);
const plan = (tests) => ({ tests });
const outcome = (phase, overrides = {}) => ({
  id: phase.id, kind: phase.kind, files: phase.files, status: 'passed', code: 0, durationMs: 1000, tests: [], unexpectedSkips: 0, ...overrides,
});
const covered = (runs) => runs.flatMap(({ files: list }) => list ?? []);

test('default estimates scale unit and browser phases by file count and stay flat for everything else', () => {
  assert.equal(defaultPhaseSeconds({ id: 'docs', kind: 'static' }), defaultSeconds.docs);
  const unit = { id: 'game-unit', kind: 'unit', files: files('u', 10) };
  const browser = { id: 'game-e2e', kind: 'e2e', files: files('e', 4) };
  const [unitEstimate, browserEstimate] = estimatePhases([unit, browser]);
  assert.equal(unitEstimate.whole, defaultSeconds.unitBase + defaultSeconds.unitFile * 10);
  assert.equal(browserEstimate.whole, defaultSeconds.e2eBase + defaultSeconds.e2eFile * 4);
  assert.equal(unitEstimate.source, 'default');
  assert.equal(subsetSeconds(unitEstimate, 4), defaultSeconds.unitBase + defaultSeconds.unitFile * 4);
});

test('history replaces defaults with the median of recent passing samples and scales by files', () => {
  const phase = { id: 'game-e2e', kind: 'e2e', files: files('e', 6) };
  const history = [
    { id: 'game-e2e', seconds: 100, files: 2 }, { id: 'game-e2e', seconds: 300, files: 4 }, { id: 'game-e2e', seconds: 900, files: 6 },
    { id: 'game-unit', seconds: 50, files: 1 },
  ];
  const [estimate] = estimatePhases([phase], history);
  assert.equal(estimate.source, 'history');
  assert.equal(estimate.samples, 3);
  // 单文件耗时取 (50, 75, 150) 的中位数 75；固定开销夹在 5 秒和实测总耗时 300 秒之间
  assert.equal(estimate.perFile, 75);
  assert.equal(estimate.whole, estimate.base + 75 * 6);
  assert.ok(estimate.base >= 5 && estimate.base <= 300);
});

test('readHistory keeps only passing phases from real runs', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xw-history-'));
  t.after(() => discard(root));
  const write = (name, report) => {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'report.json'), JSON.stringify(report));
  };
  write('a', {
    status: 'failed', finishedAt: '2026-12-09T00:00:02Z',
    phases: [{ id: 'game-unit', status: 'passed', durationMs: 4000, files: ['a'] }, { id: 'game-e2e', status: 'failed', durationMs: 1000, files: ['b'] }],
  });
  write('b', { status: 'passed', diagnostic: true, phases: [{ id: 'docs', status: 'passed', durationMs: 1000 }] });
  // 两台机器合成的报告不是单机的真实耗时：不当样本（单机自己的报告另算）
  write('c', { status: 'passed', distributed: { mode: 'split' }, phases: [{ id: 'game-unit', status: 'passed', durationMs: 9000, files: ['a'] }] });
  write('d', { status: 'passed', distributed: { mode: 'local' }, phases: [{ id: 'docs', status: 'passed', durationMs: 3000 }] });
  mkdirSync(join(root, 'evidence'));
  const samples = readHistory(root);
  assert.deepEqual(samples.map(({ id, seconds }) => id + ':' + seconds).sort(), ['docs:3', 'game-unit:4']);
});

test('split keeps the requested share, covers every phase and file once, and preserves plan order', () => {
  const phases = [
    { id: 'docs', kind: 'static' },
    { id: 'game-unit', kind: 'unit', files: files('game-client/tests/unit/u', 20) },
    { id: 'server-unit', kind: 'unit', files: files('game-server/tests/s', 6) },
    { id: 'game-build', kind: 'build' },
    { id: 'game-e2e', kind: 'e2e', files: files('game-client/tests/e2e/e', 10) },
  ];
  const estimates = estimatePhases(phases);
  const result = assignPhases(phases, { local: estimates, remote: estimates, remoteShare: 0.7 });
  assert.ok(Math.abs(result.share.remote - 0.7) < 0.08, 'remote share ' + result.share.remote);
  assert.ok(result.seconds.wall < result.seconds.sequential, 'parallel run should be shorter than one machine');
  for (const phase of phases.filter(({ id }) => id !== 'game-build')) {
    // 整个分配的阶段只出现一次；按文件拆的阶段可以在两台机器上各出现一次，文件合起来正好是计划里的那一份
    const runs = [...result.runs.local, ...result.runs.remote].filter(({ id }) => id === phase.id);
    if (!phase.files) {
      assert.equal(runs.length, 1, phase.id + ' runs exactly once');
      continue;
    }
    assert.ok(runs.length >= 1, phase.id + ' is run');
    const seen = covered(runs);
    assert.equal(new Set(seen).size, phase.files.length, phase.id + ' files are not repeated');
    assert.deepEqual([...seen].sort(), [...phase.files].sort(), phase.id + ' files are all covered');
  }
  for (const runs of Object.values(result.runs)) {
    const order = runs.map(({ id }) => phases.findIndex((phase) => phase.id === id));
    assert.deepEqual(order, [...order].sort((a, b) => a - b), 'plan order');
  }
});

test('split duplicates the build on every machine that runs browser tests', () => {
  const phases = [{ id: 'game-unit', kind: 'unit', files: files('u', 4) }, { id: 'game-build', kind: 'build' }, { id: 'game-e2e', kind: 'e2e', files: files('e', 8) }];
  const estimates = estimatePhases(phases);
  const both = assignPhases(phases, { local: estimates, remote: estimates, remoteShare: 0.5 });
  for (const runs of Object.values(both.runs)) {
    assert.ok(runs.some(({ id }) => id === 'game-e2e'), 'both machines run browser tests');
    assert.ok(runs.some(({ id, dependency }) => id === 'game-build' && dependency), 'and build first');
  }
  const only = assignPhases(phases, { local: estimates, remote: estimates, remoteShare: 0 });
  assert.equal(only.runs.remote.length, 0);
  assert.equal(only.runs.local.filter(({ id }) => id === 'game-build').length, 1);
  // 没有端到端时 game-build 是普通阶段，只在一台机器上跑
  const noBrowser = [{ id: 'game-unit', kind: 'unit', files: files('u', 4) }, { id: 'game-build', kind: 'build' }];
  const plain = estimatePhases(noBrowser);
  const split = assignPhases(noBrowser, { local: plain, remote: plain, remoteShare: 0.7 });
  assert.equal([...split.runs.local, ...split.runs.remote].filter(({ id }) => id === 'game-build').length, 1);
});

test('split keeps files the test machine cannot run and whole phases on the local machine', () => {
  const phases = [
    { id: 'game-unit', kind: 'unit', files: ['game-client/tests/unit/voice/voiceRun.test.ts', ...files('game-client/tests/unit/u', 30)] },
    { id: 'tooling', kind: 'static' },
    { id: 'game-e2e', kind: 'e2e', files: files('e', 10) },
  ];
  const estimates = estimatePhases(phases);
  const result = assignPhases(phases, { local: estimates, remote: estimates, remoteShare: 0.95, remoteAvoidFiles: ['voiceRun.test.ts'], forceLocal: ['tooling'] });
  assert.ok(result.runs.local.some(({ files: list }) => list?.includes('game-client/tests/unit/voice/voiceRun.test.ts')));
  assert.ok(!covered(result.runs.remote).includes('game-client/tests/unit/voice/voiceRun.test.ts'));
  assert.ok(result.runs.local.some(({ id }) => id === 'tooling'));
  assert.ok(!result.runs.remote.some(({ id }) => id === 'tooling'));
});

test('remote-only puts every phase on the test machine, including files that are normally kept local', () => {
  const phases = [
    { id: 'docs', kind: 'static' },
    { id: 'game-unit', kind: 'unit', files: ['game-client/tests/unit/voice/voiceRun.test.ts', ...files('u', 5)] },
    { id: 'game-build', kind: 'build' },
    { id: 'game-e2e', kind: 'e2e', files: files('e', 4) },
  ];
  const estimates = estimatePhases(phases);
  const only = assignPhases(phases, { local: estimates, remote: estimates, remoteShare: 1 });
  assert.equal(only.runs.local.length, 0);
  assert.deepEqual(only.runs.remote.map(({ id }) => id), ['docs', 'game-unit', 'game-build', 'game-e2e']);
  assert.equal(only.share.remote, 1);
  assert.equal(only.seconds.wall, only.seconds.remote);
  // 并行模式只给测试机 0% 时全部留在本机
  const none = assignPhases(phases, { local: estimates, remote: estimates, remoteShare: 0 });
  assert.equal(none.runs.remote.length, 0);
  assert.equal(covered(none.runs.local).length, 10);
});

/** 临时 Git 仓库：返回在该仓库里执行 git 的函数（不依赖本机的用户名和签名配置） */
function temporaryRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'xw-snapshot-'));
  t.after(() => discard(root));
  const config = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];
  const git = (args) => execFileSync('git', [...config, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '--quiet', '--initial-branch=main']);
  const commit = (name, text) => {
    writeFileSync(join(root, name), text);
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'add ' + name]);
    return git(['rev-parse', 'HEAD']);
  };
  return { root, git, commit };
}

test('a clean worktree is sent as HEAD; a dirty one becomes a snapshot commit that touches no branch, index or working tree', (t) => {
  const { root, git, commit } = temporaryRepo(t);
  const head = commit('.gitignore', 'ignored.txt\n');
  const clean = snapshotCommit(root, 'run-clean');
  assert.equal(clean.sha, head);
  assert.equal(clean.dirty, false);
  assert.equal(git(['rev-parse', clean.ref]), head);
  clean.release();
  assert.equal(worktreeDirty(root), false);

  // 改一个、加一个、再放一个被忽略的
  commit('tracked.txt', 'one\n');
  const base = git(['rev-parse', 'HEAD']);
  writeFileSync(join(root, 'tracked.txt'), 'two\n');
  writeFileSync(join(root, 'added.txt'), 'added\n');
  writeFileSync(join(root, 'ignored.txt'), 'ignored\n');
  assert.equal(worktreeDirty(root), true);
  const snap = snapshotCommit(root, 'run-dirty');
  assert.equal(snap.dirty, true);
  assert.equal(git(['rev-parse', '--verify', snap.ref]), snap.sha, 'the temporary ref points at the snapshot');
  assert.equal(git(['show', snap.sha + ':tracked.txt']), 'two');
  assert.equal(git(['show', snap.sha + ':added.txt']), 'added');
  assert.ok(!git(['ls-tree', '-r', '--name-only', snap.sha]).split('\n').includes('ignored.txt'), 'ignored files stay out');
  assert.equal(git(['rev-parse', snap.sha + '^']), base, 'the snapshot hangs off HEAD');
  assert.equal(git(['rev-parse', 'HEAD']), base, 'HEAD is untouched');
  assert.equal(git(['branch', '--show-current']), 'main');
  assert.deepEqual(git(['for-each-ref', '--format=%(refname)']).split('\n').filter((ref) => ref !== 'refs/heads/main'), [snap.ref], 'no branch is created');
  // 真正的索引和工作区原样保留：一个改动、一个未跟踪，被忽略的不出现
  assert.equal(git(['status', '--porcelain=v1', '--untracked-files=all']).split('\n').filter(Boolean).length, 2);
  snap.release();
  assert.throws(() => git(['rev-parse', '--verify', '--quiet', snap.ref]), 'release removes the temporary ref');
  snap.release();
});

test('verification content follows the development tree across staging, commit and independent main ref updates', (t) => {
  const { root, git, commit } = temporaryRepo(t);
  const head = commit('source.txt', 'base\n');
  commit('obsolete.txt', 'remove\n');
  git(['switch', '-c', 'development']);
  const baseline = fingerprint(root);
  git(['update-ref', 'refs/heads/main', head]);
  assert.equal(fingerprint(root), baseline, 'moving main changes no development inputs');
  const source = join(root, 'source.txt');
  writeFileSync(source, 'staged version\n');
  git(['add', 'source.txt']);
  writeFileSync(source, 'working version\n');
  writeFileSync(join(root, 'new.txt'), 'pending untracked\n');
  rmSync(join(root, 'obsolete.txt'));
  const inProgress = fingerprint(root);
  const indexPath = git(['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  const before = readFileSync(indexPath);
  const snap = snapshotCommit(root, 'content-drift');
  assert.deepEqual(readFileSync(indexPath), before, 'snapshot did not change the actual index');
  assert.notEqual(inProgress, baseline);
  assert.equal(snap.workspaceFingerprint, inProgress);
  assert.equal(git(['show', snap.sha + ':source.txt']), 'working version');
  assert.equal(git(['show', snap.sha + ':new.txt']), 'pending untracked');
  assert.ok(!git(['ls-tree', '-r', '--name-only', snap.sha]).includes('obsolete.txt'));
  git(['add', '-A']);
  assert.equal(fingerprint(root), inProgress, 'staging does not change tested bytes');
  git(['commit', '-m', 'commit the contents under test']);
  assert.equal(fingerprint(root), inProgress);
  assert.equal(git(['rev-parse', snap.ref]), snap.sha);
  writeFileSync(source, 'real source drift\n');
  assert.notEqual(fingerprint(root), inProgress);
  snap.release();
});

test('incremental bundles start from the newest commit the test machine already has', (t) => {
  const { root, git, commit } = temporaryRepo(t);
  const first = commit('a.txt', 'a');
  const second = commit('b.txt', 'b');
  const third = commit('c.txt', 'c');
  // 测试机已经有目标提交：不用传
  assert.equal(bundleBase(root, third, { head: first, hasSha: true }), false);
  // 测试机停在第二个提交：从它往后
  assert.equal(bundleBase(root, third, { head: second, hasSha: false }), second);
  // 测试机的 HEAD 是别处的快照（本机没有这个提交），靠它记下的基准找到起点，不用传全量
  const elsewhere = 'f'.repeat(40);
  assert.equal(bundleBase(root, third, { head: elsewhere, hasSha: false, bases: [first] }), first);
  assert.equal(bundleBase(root, third, { head: elsewhere, hasSha: false, bases: [first, second] }), second, 'the closest base wins');
  assert.equal(bundleBase(root, third, { head: elsewhere, hasSha: false, bases: [] }), null, 'nothing in common: full history');
  // 目标是工作区快照时一样成立：它的父提交就是本机 HEAD
  writeFileSync(join(root, 'c.txt'), 'changed');
  const snap = snapshotCommit(root, 'run-bundle');
  assert.equal(bundleBase(root, snap.sha, { head: second, hasSha: false }), second);
  // bundle 的正端必须是引用：从第二个提交打到快照引用，正好带最后一个提交和快照本身
  const bundle = join(root, 'sync.bundle');
  git(['bundle', 'create', '--quiet', bundle, second + '..' + snap.ref]);
  const listed = git(['bundle', 'list-heads', bundle]).split('\n');
  assert.deepEqual(listed.map((line) => line.split(' ')[0]), [snap.sha]);
  snap.release();
});

test('run spec is checked against the plan and keeps plan order', () => {
  const tests = [{ id: 'game-unit', kind: 'unit', files: ['a', 'b', 'c'] }, { id: 'game-build', kind: 'build' }, { id: 'game-e2e', kind: 'e2e', files: ['x', 'y'] }];
  const run = selectRun(plan(tests), { label: 'remote', phases: [{ id: 'game-e2e', files: ['y'] }, { id: 'game-build' }] });
  assert.equal(run.label, 'remote');
  assert.deepEqual(run.tests.map(({ id }) => id), ['game-build', 'game-e2e']);
  assert.deepEqual(run.tests[1].files, ['y']);
  assert.equal(run.tests[1].partial, true);
  assert.equal(run.tests[0].partial, undefined);
  assert.deepEqual(run.skipped, ['game-unit']);
  const whole = selectRun(plan(tests), { phases: [{ id: 'game-unit', files: ['c', 'a', 'b'] }] });
  assert.deepEqual(whole.tests[0].files, ['a', 'b', 'c'], 'files follow plan order');
  assert.equal(whole.tests[0].partial, undefined);
  assert.throws(() => selectRun(plan(tests), { phases: [] }), /non-empty/);
  assert.throws(() => selectRun(plan(tests), { phases: [{ id: 'voice' }] }), /outside the plan/);
  assert.throws(() => selectRun(plan(tests), { phases: [{ id: 'game-e2e', files: ['nope'] }] }), /outside the plan/);
  assert.throws(() => selectRun(plan(tests), { phases: [{ id: 'game-build', files: ['a'] }] }), /takes none/);
  assert.throws(() => selectRun(plan(tests), { phases: [{ id: 'docs' }, { id: 'docs' }] }), /outside the plan/);
});

test('judgeRuns treats a missing, blocked or stale remote report as unusable, and a failing test run as a result', () => {
  const report = (status) => JSON.stringify({ status });
  const local = { stdout: report('passed'), exitCode: 0 };
  const good = judgeRuns(local, { stdout: report('failed'), exitCode: 1 });
  assert.equal(good.localBroken, false);
  assert.equal(good.remoteBroken, false, 'a failing test run on the test machine is a result, not an outage');
  const outages = [
    undefined,
    { stdout: '', exitCode: 255 },
    { stdout: 'not json', exitCode: 0 },
    { stdout: report('blocked'), exitCode: 2 },
    { stdout: report('stale'), exitCode: 3 },
    { stdout: '', exitCode: 0, failed: true },
    // 测试机没同步成功（被别的验证占着、工作区不干净）同样没有可用的结果
    { stdout: JSON.stringify({ syncFailed: { reason: 'busy' } }), exitCode: 2 },
  ];
  for (const remote of outages) {
    assert.equal(judgeRuns(local, remote).remoteBroken, true, JSON.stringify(remote));
  }
  assert.equal(judgeRuns(null, { stdout: report('passed'), exitCode: 0 }).localBroken, false, 'no local phases is fine');
  assert.equal(judgeRuns({ stdout: '', exitCode: 2 }, null).localBroken, true);
});

test('reports from two machines merge into one report with file coverage checked', () => {
  const tests = [
    { id: 'game-unit', kind: 'unit', files: ['a', 'b'] },
    { id: 'game-build', kind: 'build' },
    { id: 'game-e2e', kind: 'e2e', files: ['x', 'y'] },
  ];
  const phases = plan(tests).tests;
  const local = { phases: [
    outcome(phases[0], { files: ['a'], tests: [{ id: 'a', status: 'passed', durationMs: 5 }] }),
    outcome(phases[1], { durationMs: 9000 }),
    outcome(phases[2], { files: ['x'], tests: [{ id: 'x', status: 'expected', durationMs: 7 }] }),
  ] };
  const remote = { phases: [
    outcome(phases[0], { files: ['b'], durationMs: 4000 }),
    outcome(phases[1], { durationMs: 3000 }),
    outcome(phases[2], { files: ['y'], status: 'failed', code: 1, error: '3 tests failed', tests: [{ id: 'y', status: 'unexpected', durationMs: 9 }] }),
  ] };
  const merged = mergeReports(plan(tests), [{ machine: 'local', report: local }, { machine: 'remote', report: remote }]);
  assert.deepEqual(merged.phases.map(({ id }) => id), ['game-unit', 'game-build', 'game-e2e']);
  assert.equal(merged.phases[0].status, 'passed');
  assert.equal(merged.phases[0].durationMs, 4000, 'wall time of the phase');
  assert.equal(merged.phases[0].partial, undefined);
  assert.deepEqual(merged.phases[0].runs.map(({ machine, files }) => [machine, files]), [['local', 1], ['remote', 1]]);
  assert.equal(merged.phases[1].status, 'passed', 'a build that ran on both machines passes when both pass');
  assert.equal(merged.phases[2].status, 'failed');
  assert.match(merged.phases[2].error, /测试机/);
  assert.deepEqual(merged.phases[2].tests.map(({ machine }) => machine), ['local', 'remote']);
  assert.equal(merged.statusCode, 1);
  assert.deepEqual(merged.notExecuted, []);
  // 测试机那份没跑全：文件没覆盖，算 blocked
  const partial = mergeReports(plan(tests), [{ machine: 'local', report: local }, { machine: 'remote', report: { phases: [outcome(phases[0], { files: ['b'] })] } }]);
  assert.equal(partial.statusCode, 2);
  assert.deepEqual(partial.notExecuted, []);
  assert.equal(partial.phases[2].status, 'failed');
  const missing = mergeReports(plan(tests), [{ machine: 'local', report: { phases: [outcome(phases[0], { files: ['a', 'b'] })] } }]);
  assert.deepEqual(missing.notExecuted, ['game-build', 'game-e2e']);
  assert.equal(missing.statusCode, 2);
});

test('only a complete, non-diagnostic passing run leaves reusable evidence', () => {
  // 门禁全过才留证据；诊断（--include-quarantined）和只跑一部分的运行不留——它们不能当完成证据
  assert.equal(savesEvidence(0), true);
  assert.equal(savesEvidence(1), false);
  assert.equal(savesEvidence(2), false);
  assert.equal(savesEvidence(3), false);
  assert.equal(savesEvidence(0, { includeQuarantined: true }), false);
  assert.equal(savesEvidence(0, { subset: true }), false);
  // 采基线（--keep-going）只改失败之后停不停：全过时和门禁一样留证据
  assert.equal(savesEvidence(0, { keepGoing: true }), true);
  assert.equal(savesEvidence(1, { keepGoing: true }), false);
});

test('work for the test-server side is split among servers by weight, and every file lands exactly once', () => {
  const phases = [
    { id: 'game-unit', kind: 'unit', files: files('game-client/tests/unit/u', 10) },
    { id: 'game-build', kind: 'build' },
    { id: 'game-e2e', kind: 'e2e', files: files('game-client/tests/e2e/e', 20) },
  ];
  const estimates = estimatePhases(phases);
  // 测试服这一侧拿到的清单：单测和端到端各一半文件、整段阶段一个，外加它带的那一份 game-build（dependency）
  const runs = [
    { id: 'game-unit', files: phases[0].files.slice(0, 5) },
    { id: 'tooling', dependency: false },
    { id: 'game-build', dependency: true },
    { id: 'game-e2e', files: phases[2].files.slice(0, 10) },
  ];
  const machines = [{ id: 'server-1', estimates, weight: 9 }, { id: 'server-2', estimates, weight: 1 }];
  const split = splitAmongMachines(runs, { machines });
  assert.deepEqual(Object.keys(split.runs).sort(), ['server-1', 'server-2']);
  // 每个阶段分出去的文件合起来正好是清单里的那些，一台都不多一台都不少
  for (const run of runs.filter(({ files }) => files)) {
    const handedOut = machines.flatMap(({ id }) => split.runs[id]).filter(({ id }) => id === run.id).flatMap(({ files: list }) => list ?? []);
    assert.deepEqual([...handedOut].sort(), [...run.files].sort(), run.id + ' 文件没有恰好各分一次');
  }
  // 整段阶段只给一台
  const whole = machines.filter(({ id }) => split.runs[id].some(({ id: phase }) => phase === 'tooling'));
  assert.equal(whole.length, 1);
  // 9 : 1 的权重：第二台拿到的比第一台少得多，但确实有（文件是整数，只能是大约）
  assert.ok(split.share['server-2'] > 0 && split.share['server-2'] < 0.25, 'second server share ' + split.share['server-2']);
  assert.ok(split.share['server-1'] > 0.75 && split.share['server-1'] < 1);
  assert.ok(Math.abs(split.share['server-1'] + split.share['server-2'] - 1) < 1e-9);
  // 哪台要跑端到端，哪台就带上它自己的 game-build；不跑端到端的那台不用构建
  for (const { id } of machines) {
    const mine = split.runs[id];
    const hasBrowser = mine.some(({ id: phase }) => phase === 'game-e2e');
    const build = mine.find(({ id: phase }) => phase === 'game-build');
    assert.equal(!!build, hasBrowser, id + ' 的 game-build 应该跟着端到端走');
    if (build) assert.equal(build.dependency, true);
    // 清单顺序照旧按计划顺序
    const orderOf = (phase) => mine.findIndex(({ id: entry }) => entry === phase);
    if (hasBrowser) assert.ok(orderOf('game-build') < orderOf('game-e2e'));
  }
  // 每台都有按它自己的耗时模型估出来的秒数
  for (const { id } of machines) assert.ok(split.seconds[id] > 0);
});

test('with a single test server the split hands back the same work', () => {
  const estimates = estimatePhases([{ id: 'game-e2e', kind: 'e2e', files: files('e', 4) }, { id: 'game-build', kind: 'build' }]);
  const runs = [{ id: 'game-build', dependency: true }, { id: 'game-e2e', files: files('e', 4) }];
  const split = splitAmongMachines(runs, { machines: [{ id: 'only', estimates, weight: 1 }] });
  assert.deepEqual(split.runs.only, runs);
  assert.equal(split.share.only, 1);
});

const browserOf = (overrides = {}) => ({
  schemaVersion: 2, channel: 'bundled', mode: 'bundled', launchMode: 'headless', kind: 'chromium-headless-shell',
  expectedKind: 'chromium-headless-shell', present: true, complete: true, fullPresent: true,
  version: '159.0.8154.6', major: '159', expectedVersion: '159.0.8154.6', revision: '1255', expectedRevision: '1255',
  executableFingerprint: 'machine-private', problems: [], ...overrides,
});
const contextOf = ({ browser = browserOf(), playwright = '1.65.1', node = 'v24.22.2', os = ['win32', '10.0.19045', 'x64'], lock = 'abc', environment = [] } = {}) => ({
  tools: { node, playwright, browser },
  environment, lockfiles: lock, operatingSystem: os, localConfig: [],
});

test('machines count as the same environment only when the full browser identity and whitelist match; paths stay private', () => {
  const one = { machine: '测试服1', report: { context: contextOf() } };
  // 机器私有：二进制路径指纹、系统补丁号、Node 补丁版本不影响合成（完整身份契约一致时）
  const two = { machine: '测试服2', report: { context: contextOf({ browser: browserOf({ executableFingerprint: 'other-machine' }), node: 'v24.22.0', os: ['win32', '10.0.19044', 'x64'] }) } };
  assert.deepEqual(environmentMismatches([one, two]), []);
  assert.deepEqual(environmentMismatches([{ machine: 'local', report: { context: contextOf() } }]), [], 'one machine is never compared');
  assert.deepEqual(environmentMismatches([{ machine: 'local', report: { phases: [] } }, { machine: 'old', report: { phases: [] } }]), [], 'reports without environment info are not compared');
  // 浏览器身份（完整版本、revision、kind、launch mode、channel）、Node 大版本、锁文件、平台架构、环境变量：必须全机一致
  const differs = (context) => environmentMismatches([one, { machine: '测试服2', report: { context } }]).map(({ field }) => field);
  assert.deepEqual(differs(contextOf({ browser: browserOf({ version: '159.0.8154.59' }) })), ['browser'], '同 major 不同完整版本不能合成');
  assert.deepEqual(differs(contextOf({ browser: browserOf({ revision: '1254' }) })), ['browser'], 'revision 不同不能合成');
  assert.deepEqual(differs(contextOf({ browser: browserOf({ kind: 'chromium' }) })), ['browser'], 'binary kind 不同不能合成');
  assert.deepEqual(differs(contextOf({ browser: browserOf({ launchMode: 'headed' }) })), ['browser'], 'launch mode 不同不能合成');
  assert.deepEqual(differs(contextOf({ browser: browserOf({ channel: 'chrome', mode: 'diagnostic', kind: 'chrome', expectedKind: null, expectedVersion: null, expectedRevision: null }) })), ['browser'], 'Chrome 诊断渠道不混入 bundled');
  assert.deepEqual(differs(contextOf({ node: 'v22.1.0' })), ['nodeMajor']);
  assert.deepEqual(differs(contextOf({ lock: 'other' })), ['lockfiles']);
  assert.deepEqual(differs(contextOf({ os: ['linux', '6.8', 'x64'] })), ['platform']);
  // 环境变量：名字不一样、或者同名变量在各台机器上的值不一样，都对不上，并且点名是哪个变量
  assert.deepEqual(differs(contextOf({ environment: [['E2E_FAST_VOICE_PACK', 'h']] })), ['environment', 'environmentValues']);
  const same = (machine) => ({ machine, report: { context: contextOf({ environment: [['E2E_FAST_VOICE_PACK', '0'], ['TZ', 'utc']] }) } });
  assert.deepEqual(environmentMismatches([same('测试服1'), same('测试服2')]), [], 'same names, same values');
  assert.deepEqual(environmentMismatches([{ machine: '测试服2', report: { context: contextOf({ environment: [['TZ', 'same']] }) } }, { machine: '测试服3', report: { context: contextOf({ environment: [['TZ', 'other']] }) } }]).map(({ field, variables }) => field + (variables ? ':' + variables.join(',') : '')), ['environmentValues:TZ']);
  assert.ok(environmentMismatches([one, { machine: 'x', report: { context: contextOf() } }, { machine: 'y', report: { phases: [] } }]).some(({ field }) => field === 'browser'), 'a machine with no environment info cannot be proven equal');
  // 旧 Chrome 报告（只有 channel+version，没有完整身份字段）仍可读，但不能和新契约误合成
  const legacy = { tools: { node: 'v24.22.2', playwright: '1.65.1', browser: { channel: 'chrome', version: '159.0.8154.59', executableFingerprint: 'old' } }, environment: [], lockfiles: 'abc', operatingSystem: ['win32', '10.0.19045', 'x64'] };
  assert.deepEqual(environmentMismatches([one, { machine: 'old', report: { context: legacy } }]).map(({ field }) => field), ['browser']);
});

test('reports whose environments differ do not merge into one verdict', () => {
  const phases = [{ id: 'game-unit', kind: 'unit', files: ['a', 'b'] }];
  const part = (machine, file, context) => ({ machine, report: { context, phases: [{ ...outcome(phases[0], { files: [file] }), unexpectedSkips: 0 }] } });
  const merged = mergeReports(plan(phases), [part('测试服1', 'a', contextOf()), part('测试服2', 'b', contextOf({ playwright: '1.64.0' }))]);
  assert.equal(merged.statusCode, 0, 'merging itself does not decide; the caller blocks on the mismatch');
  assert.deepEqual(mergeReports(plan(phases), [part('测试服1', 'a', contextOf()), part('测试服2', 'b', contextOf())]).environmentMismatches, []);
  assert.deepEqual(merged.environmentMismatches.map(({ field }) => field), ['playwright']);
});

test('gate mode: when one machine already has a failing test, segments cut short on the others are recorded as not run, not as missing', () => {
  const phases = [
    { id: 'game-unit', kind: 'unit', files: ['a', 'b', 'c'] },
    { id: 'game-e2e', kind: 'e2e', files: ['x', 'y'] },
    { id: 'docs', kind: 'static' },
  ];
  const reason = '测试服1 上已经有用例失败，这一段提前结束';
  // 测试服1：a、b 过了，x 失败；测试服2 那一段（c、y 和 docs）因为这次失败被提前结束
  const first = { machine: '测试服1', report: { phases: [
    outcome(phases[0], { files: ['a', 'b'], tests: [{ id: 'a', status: 'passed', durationMs: 1 }, { id: 'b', status: 'passed', durationMs: 1 }] }),
    outcome(phases[1], { files: ['x'], status: 'failed', code: 1, tests: [{ id: 'x', status: 'unexpected', durationMs: 9 }] }),
  ] } };
  const cut = [{ machine: '测试服2', reason, phases: [{ id: 'game-unit', files: ['c'] }, { id: 'game-e2e', files: ['y'] }, { id: 'docs', files: undefined }] }];
  const merged = mergeReports(plan(phases), [first], { earlyExit: cut });
  assert.equal(merged.statusCode, 1, 'failed because a test failed, not blocked');
  assert.deepEqual(merged.notExecuted, []);
  const unit = merged.phases.find(({ id }) => id === 'game-unit');
  assert.equal(unit.status, 'failed');
  assert.deepEqual(unit.tests.map(({ id, status, machine }) => [id, status, machine]), [['a', 'passed', '测试服1'], ['b', 'passed', '测试服1'], ['game-unit（测试服2这一段提前结束，没跑）', 'notRun', '测试服2']]);
  assert.deepEqual(unit.runs.map(({ machine, status, earlyExit }) => [machine, status, !!earlyExit]), [['测试服1', 'passed', false], ['测试服2', 'aborted', true]]);
  assert.equal(merged.unexpectedSkips, 0, 'an explained cut is not an unexpected skip');
  // 只在提前结束的那一台上安排过的阶段：记成没过 + 没跑，而不是「未执行」造成的阻塞
  const docs = merged.phases.find(({ id }) => id === 'docs');
  assert.equal(docs.status, 'failed');
  assert.match(docs.error, /提前结束/);
  assert.equal(docs.durationMs, null);
  // 没有提前结束的说明时，同样的缺口就是阻塞（和以前一样）
  const plain = mergeReports(plan(phases), [first]);
  assert.equal(plain.statusCode, 2);
});

test('judgeRun and hasTestFailures separate a failing test run from a broken machine', () => {
  const report = (status) => JSON.stringify({ status, phases: [] });
  assert.deepEqual(judgeRun({ stdout: report('failed'), exitCode: 1 }), { report: { status: 'failed', phases: [] }, broken: false });
  assert.equal(judgeRun({ stdout: report('blocked'), exitCode: 2 }).broken, true);
  assert.equal(judgeRun({ stdout: '', exitCode: 255, transportError: true }).broken, true);
  assert.equal(judgeRun(null, false).broken, false);
  assert.equal(hasTestFailures({ stdout: report('failed'), exitCode: 1 }), true);
  assert.equal(hasTestFailures({ stdout: report('passed'), exitCode: 0 }), false);
  // 工具、环境毛病不是「用例失败」，不触发跨机早退
  assert.equal(hasTestFailures({ stdout: '', exitCode: 255, transportError: true }), false);
  assert.equal(hasTestFailures({ stdout: report('blocked'), exitCode: 2 }), false);
});

test('lockfile digest ignores line endings: one commit can be checked out with CRLF on one machine and LF on another', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xw-lock-'));
  t.after(() => discard(root));
  mkdirSync(join(root, 'game-client'));
  // 开发机上就是这样：package-lock.json 是 LF，game-client/package-lock.json 是 CRLF；测试服上都是 LF
  const lock = '{\n  "name": "x",\n  "lockfileVersion": 3\n}\n';
  writeFileSync(join(root, 'package-lock.json'), lock);
  writeFileSync(join(root, 'game-client', 'package-lock.json'), lock.replace(/\n/g, '\r\n'));
  const mixed = lockfileDigest(root);
  writeFileSync(join(root, 'game-client', 'package-lock.json'), lock);
  assert.equal(lockfileDigest(root), mixed);
  // 内容真的变了才算不同；少一份锁文件也算不同
  writeFileSync(join(root, 'game-client', 'package-lock.json'), lock.replace('"x"', '"y"'));
  assert.notEqual(lockfileDigest(root), mixed);
  rmSync(join(root, 'game-client', 'package-lock.json'));
  assert.notEqual(lockfileDigest(root), mixed);
});

test('a heavy-task lease left on the local machine by a cut-short run is recovered only under the manual-recovery rule', async () => {
  const untouched = async () => assert.fail('不该回收');
  // 没有租约、持有者还活着、读不到队列状态：什么都不做，也不打断这一轮
  assert.equal(await recoverLocalLease({ status: async () => ({ lease: null, ownerStatus: null }), recover: untouched }), null);
  assert.equal(await recoverLocalLease({ status: async () => ({ lease: { token: 'live' }, ownerStatus: 'live-or-reused' }), recover: untouched }), null);
  assert.equal(await recoverLocalLease({ status: async () => { throw new Error('读不到 scheduler.json'); }, recover: untouched }), null);
  // 持有者已经退出、登记的进程都确认退出：收回（2026-12-10 第一轮多机验证被早退之后，本机连续三轮一启动就被挡住）
  const recovered = [];
  const said = await recoverLocalLease({ status: async () => ({ lease: { token: 'stale-1' }, ownerStatus: 'dead' }), recover: async (token) => recovered.push(token) });
  assert.deepEqual(recovered, ['stale-1']);
  assert.match(said, /recovered .*stale-1/);
  // 收不了（登记的进程还活着或确认不了）：不抛，写明原因和要运行的命令
  const blocked = await recoverLocalLease({
    status: async () => ({ lease: { token: 'stale-2' }, ownerStatus: 'dead' }),
    recover: async () => { throw new Error('Lease owner or managed process is still live or unconfirmed; recovery refused'); },
  });
  assert.match(blocked, /heavy-task lease is blocked: .*still live or unconfirmed/);
  assert.match(blocked, /node tools\/agent\/cli\.mjs queue --recover stale-2/);
});

test('a local runner that could not start says why instead of "gave no report"', () => {
  // runner 自己给了被挡住的原因（stdout 里的报告）：原样带出来
  const blocked = judgeRun({ stdout: JSON.stringify({ status: 'blocked', error: 'Lease x is blocked; managed command cleanup needs confirmation', phases: [] }), exitCode: 2 }, false);
  assert.equal(describeBrokenLocal(blocked, { stderr: '' }), '本机 runner 没有跑起来：Lease x is blocked; managed command cleanup needs confirmation');
  // 真的没有报告：附标准错误里的最后一行
  const silent = judgeRun({ stdout: '', exitCode: 1 }, false);
  assert.equal(describeBrokenLocal(silent, { stderr: 'Running tooling\nAssertionError: boom\n' }), '本机 runner 没有给出报告：AssertionError: boom');
  assert.equal(describeBrokenLocal(silent, { stderr: '' }), '本机 runner 没有给出报告：');
});

// ── 45 号 §4.1 / §5：按机器 × 文件的历史样本和按真实耗时的分配（T13） ──

test('per-file samples keep only tests that passed on the first try, one record per run and file, from real single-machine runs', () => {
  const test = (file, title, status, durationMs, extra = {}) => ({ id: `${file} > ${title}`, file, title, status, durationMs, ...extra });
  const report = {
    runId: 'run-1', status: 'failed', finishedAt: new Date().toISOString(), context: { lockfiles: 'lock', environment: [['E2E_FAST_VOICE_PACK', 'h']], tools: { browser: { channel: 'chrome', version: '158.0.1' } } }, timeoutPolicy: { scale: 1.5 },
    phases: [
      { id: 'game-e2e', status: 'passed', durationMs: 60_000, tests: [
        test('game-client/tests/e2e/a.spec.ts', 'one', 'expected', 10_000), test('game-client/tests/e2e/a.spec.ts', 'two', 'expected', 5_000),
        test('game-client/tests/e2e/b.spec.ts', 'flaky after retry', 'flaky', 8_000),
        test('game-client/tests/e2e/b.spec.ts', 'skipped one', 'skipped', 0),
        test('game-client/tests/e2e/c.spec.ts', 'passed', 'expected', 20_000),
      ] },
      // 门禁模式在第一条失败处停下：没过的阶段里只有排在前面、完整跑完的用例算数
      { id: 'game-unit', status: 'failed', durationMs: 9_000, tests: [test('game-client/tests/unit/u.test.ts', 'ok', 'passed', 3_000), test('game-client/tests/unit/u.test.ts', 'boom', 'unexpected', 2_000), test('game-client/tests/unit/v.test.ts', 'never', 'notRun', null)] },
    ],
  };
  const now = Date.now();
  const samples = fileSamplesOfReport(report, { machine: 'server-1', now });
  // 45 号 §4.1：一次通过的用例才算（重试后才过的 flaky 不算）。2026-12-18 起按文件看：没过的阶段里，用例都跑完而且都过了的文件照常算
  // （game-unit 里 u.test.ts 有一条没过、v.test.ts 没跑到，两个都不算）
  assert.deepEqual(samples.map(({ phaseId, file, ms, machine }) => `${machine}|${phaseId}|${file}|${ms}`).sort(), ['server-1|game-e2e|game-client/tests/e2e/a.spec.ts|15000', 'server-1|game-e2e|game-client/tests/e2e/c.spec.ts|20000']);
  // 没过的阶段里跑完的文件也算（2026-12-18）
  const partly = fileSamplesOfReport({ ...report, phases: [{ ...report.phases[1], tests: [test('game-client/tests/unit/w.test.ts', 'fine', 'passed', 7_000), test('game-client/tests/unit/u.test.ts', 'boom', 'unexpected', 2_000)] }] }, { now });
  assert.deepEqual(partly.map(({ file, ms }) => [file, ms]), [['game-client/tests/unit/w.test.ts', 7_000]]);
  assert.equal(samples[0].runId, 'run-1');
  assert.equal(samples[0].scale, 1.5);
  assert.equal(samples[0].signature.length, 16);
  // 可比签名：依赖、环境变量或浏览器大版本变了就不同——那样的样本不互相比较
  const sameSignature = fileSamplesOfReport({ ...report, phases: report.phases.slice(0, 1), status: 'passed' }, { now })[0].signature;
  assert.equal(samples[0].signature, sameSignature);
  const changed = fileSamplesOfReport({ ...report, context: { ...report.context, lockfiles: 'other' }, phases: report.phases.slice(0, 1) }, { now })[0].signature;
  assert.notEqual(samples[0].signature, changed);
  // 诊断运行、stale 的运行、超过 30 天的报告都不当样本
  assert.equal(fileSamplesOfReport({ ...report, diagnostic: true }).length, 0);
  assert.equal(fileSamplesOfReport({ ...report, status: 'stale' }).length, 0);
  // 多机合成的报告（2026-12-18 起也读）：只取这台机器自己的用例——这份报告里的用例没有机器标记，算本机的，别的机器一条也拿不到
  assert.equal(fileSamplesOfReport({ ...report, distributed: { mode: 'split' } }).length, 2);
  assert.equal(fileSamplesOfReport({ ...report, distributed: { mode: 'split' } }, { machine: 'server-1', now }).length, 0);
  // 用例都过了、只差视觉签收（blocked）的报告照样是样本
  assert.equal(fileSamplesOfReport({ ...report, status: 'blocked' }).length, 2);
  assert.equal(fileSamplesOfReport({ ...report, finishedAt: new Date(now - 31 * 86_400_000).toISOString() }, { now }).length, 0);
  // 旧报告没有 file 字段：从「文件 > 标题」的 id 里取
  const legacy = fileSamplesOfReport({ ...report, runId: undefined, phases: [{ id: 'game-e2e', status: 'passed', durationMs: 1, tests: [{ id: 'game-client/tests/e2e/old.spec.ts > legacy', status: 'expected', durationMs: 4_000 }] }] }, { now });
  assert.deepEqual(legacy.map(({ file, ms, runId }) => [file, ms, runId]), [['game-client/tests/e2e/old.spec.ts', 4_000, null]]);
});

test('file costs put half the weight on the newest sample and half on the median of the rest (the default when there is none), and are unknown without samples', () => {
  const history = Array.from({ length: 12 }, (_, index) => ({
    id: 'game-e2e', finishedAt: `2026-12-${String(index + 1).padStart(2, '0')}T00:00:00Z`,
    fileSeconds: { 'a.spec.ts': 10 + index, 'b.spec.ts': 40, ...(index < 2 ? { 'c.spec.ts': 100 } : {}) },
  }));
  const samples = fileSamples(history, { machine: 'local' });
  // 每个文件最多留最近的 10 条：12 份报告里 a.spec.ts 只剩最新的 10 份（第 3–12 天的 12–21 秒）
  assert.equal(samples.filter(({ file }) => file === 'a.spec.ts').length, 10);
  assert.ok(samples.filter(({ file }) => file === 'a.spec.ts').every(({ ms }) => ms >= 12_000), '留下的是最近的 10 条');
  assert.equal(samples.filter(({ file }) => file === 'c.spec.ts').length, 2);
  assert.ok(samples.every(({ machine }) => machine === 'local'));
  const costs = fileCosts(samples, { phaseId: 'game-e2e', fallbackPerFile: 60 });
  // 2026-12-18 起：最新的一个样本占一半（21 秒），其余 9 条的中位数占一半（16 秒）——spec 加了用例时下一轮就跟上，不用等旧样本被挤出去
  assert.equal(costs.get('game-e2e::a.spec.ts'), 18.5, '最新的 21 秒和其余 9 条的中位数 16 秒各占一半');
  assert.equal(costs.get('game-e2e::b.spec.ts'), 40);
  assert.equal(costs.get('game-e2e::c.spec.ts'), 100, '2 条都是 100 秒：最新的和另一条各占一半');
  assert.equal(costs.has('game-e2e::never.spec.ts'), false, '没有样本的文件不出现在结果里');
  // 只有 1 条：和默认单文件耗时各占一半（(100 + 60) / 2）
  assert.equal(fileCosts(fileSamples([{ id: 'game-e2e', finishedAt: '2026-12-01T00:00:00Z', fileSeconds: { 'c.spec.ts': 100 } }]), { phaseId: 'game-e2e', fallbackPerFile: 60 }).get('game-e2e::c.spec.ts'), 80);
  // 不属于这个阶段的样本不混进来
  assert.equal(fileCosts(samples, { phaseId: 'game-unit', fallbackPerFile: 3 }).size, 0);
});

test('2026-12-21：份额小的机器不因为「还没拿到过」就接下排在前面的重活——最重的几项先给份额大的，它拿到的是轻的', () => {
  const e2e = files('game-client/tests/e2e/e', 12);
  const estimates = estimatePhases([{ id: 'game-e2e', kind: 'e2e', files: e2e }]);
  const runs = [{ id: 'game-e2e', files: e2e }];
  // 仿照主力机份额最大的比例（这里取 gj-pc 4.25 : xsy-pc 3 : anzhi-pc 0.25）。gj-pc 是主力，最重的活先给它
  const machines = [{ id: 'gj-pc', estimates, weight: 4.25 }, { id: 'xsy-pc', estimates, weight: 3 }, { id: 'anzhi-pc', estimates, weight: 0.25 }];
  // 最重的一项 300 秒，往后一项比一项轻 25 秒，最轻 25 秒
  const costs = { reference: new Map(e2e.map((file, index) => [`game-e2e::${file}`, 300 - 25 * index])) };
  const split = splitAmongMachines(runs, { machines, costs });
  const own = (id) => split.runs[id][0].files;
  const costOf = (file) => costs.reference.get(`game-e2e::${file}`);
  assert.deepEqual(machines.flatMap(({ id }) => own(id)).sort(), [...e2e].sort(), '每个文件恰好分一次');
  assert.ok(own('gj-pc').includes(e2e[0]), '最重的一项给主力机');
  // 最重的十项全在份额大的两台；anzhi-pc 只有排在后面的轻活（2026-12-21 以前按装下之前的剩余份额选，第三重的 250 秒那项就归它）
  assert.deepEqual([...own('gj-pc'), ...own('xsy-pc')].map(costOf).sort((a, b) => b - a).slice(0, 10), [300, 275, 250, 225, 200, 175, 150, 125, 100, 75]);
  assert.ok(Math.max(...own('anzhi-pc').map(costOf)) <= 75, 'anzhi-pc 拿到的最重的一项：' + Math.max(...own('anzhi-pc').map(costOf)));
  // 份额仍然按权重：gj-pc 约 4.25/7.5、xsy-pc 约 3/7.5、anzhi-pc 远不到 5%（项是整数，只能接近）
  assert.ok(Math.abs(split.share['gj-pc'] - 4.25 / 7.5) < 0.03, 'gj-pc share ' + split.share['gj-pc']);
  assert.ok(Math.abs(split.share['xsy-pc'] - 3 / 7.5) < 0.03, 'xsy-pc share ' + split.share['xsy-pc']);
  assert.ok(split.share['anzhi-pc'] > 0 && split.share['anzhi-pc'] < 0.05, 'anzhi-pc share ' + split.share['anzhi-pc']);
  // 不知道耗时（每个文件一样重）时它一项也拿不到：它的份额不到一个文件，不去猜哪个文件轻
  const blind = splitAmongMachines(runs, { machines });
  assert.deepEqual(blind.runs['anzhi-pc'], []);
  assert.equal(blind.runs['gj-pc'][0].files.length + blind.runs['xsy-pc'][0].files.length, 12);
});

test('2026-12-21：算份额的参考成本每个键只取一台的样本——本机的优先，没有再依次取排第一的那台、其余各台', () => {
  const perMachine = {
    'gj-pc': new Map([['tooling::a', 10], ['tooling::b', 20]]),
    'xsy-pc': new Map([['tooling::b', 30], ['tooling::c', 40]]),
    'anzhi-pc': new Map([['tooling::c', 90], ['tooling::d', 5]]),
    local: new Map([['tooling::a', 8]]),
  };
  const servers = [{ id: 'gj-pc' }, { id: 'xsy-pc' }, { id: 'anzhi-pc' }];
  // a：本机的盖过主力机的；b：主力机的盖过别的机器的；c、d：本机和主力机都没跑过，取跑过的那台的
  // （以前这两个键是缺的，按平均耗时算：只在别的机器上跑过的重活，分派时看不出它重）
  assert.deepEqual(Object.fromEntries(referenceCosts(perMachine, servers)), { 'tooling::a': 8, 'tooling::b': 20, 'tooling::c': 40, 'tooling::d': 5 });
  // 只给主力机时和以前一样：只有本机和它的
  assert.deepEqual(Object.fromEntries(referenceCosts(perMachine, servers.slice(0, 1))), { 'tooling::a': 8, 'tooling::b': 20 });
  // 结果是新表，各台自己的那份不动
  assert.equal(perMachine['gj-pc'].get('tooling::a'), 10);
  assert.equal(perMachine.local.has('tooling::b'), false);
});

test('2026-12-21：某一项的耗时不是有限数字时分派直接报错，不再悄悄把所有活都给一边', () => {
  const e2e = files('game-client/tests/e2e/e', 4);
  // 耗时模型缺了 base：单个文件的耗时是 NaN（estimatePhases 的输出都带 base，这是手写模型时才会漏的）
  const broken = [{ id: 'game-e2e', whole: 20, fixed: 0, perFile: 5 }];
  assert.throws(
    () => assignPhases([{ id: 'game-e2e', kind: 'e2e', files: e2e }], { local: broken, remote: broken, remoteShare: 0.5 }),
    /file cost of game-e2e .*must be a finite non-negative number, got NaN/,
  );
  assert.throws(
    () => splitAmongMachines([{ id: 'game-e2e', files: e2e }], { machines: [{ id: 'server-1', estimates: broken, weight: 1 }, { id: 'server-2', estimates: broken, weight: 1 }] }),
    /must be a finite non-negative number/,
  );
  // 写全了就照常：两边各两个
  const whole = [{ id: 'game-e2e', whole: 20, base: 0, fixed: 0, perFile: 5 }];
  const runs = Object.values(assignPhases([{ id: 'game-e2e', kind: 'e2e', files: e2e }], { local: whole, remote: whole, remoteShare: 0.5 }).runs);
  assert.deepEqual(runs.map((side) => side[0].files.length), [2, 2]);
});

test('T13: uneven files are split by their real cost, not counted as equal time; the result is stable and every file lands once', () => {
  const e2e = files('game-client/tests/e2e/e', 10);
  const phases = [{ id: 'game-build', kind: 'build' }, { id: 'game-e2e', kind: 'e2e', files: e2e }];
  const estimates = estimatePhases(phases);
  const runs = [{ id: 'game-build', dependency: true }, { id: 'game-e2e', files: e2e }];
  const machines = [{ id: 'server-1', estimates, weight: 6 }, { id: 'server-2', estimates, weight: 1 }];
  // 一个 300 秒的长用例，其余各 10 秒
  const costs = { 'server-1': new Map(e2e.map((file, index) => [`game-e2e::${file}`, index === 0 ? 300 : 10])) };
  const split = splitAmongMachines(runs, { machines, costs });
  assert.deepEqual(splitAmongMachines(runs, { machines, costs }), split, '同样的输入给同样的分配');
  assert.deepEqual(split.runs['server-1'].find(({ id }) => id === 'game-e2e').files.concat(split.runs['server-2'].find(({ id }) => id === 'game-e2e').files).sort(), [...e2e].sort());
  // 长用例在最重的那台；另一台按参考工作量拿到约 1/7（文件是整数，只能接近）：300 秒之外 90 秒里它分到 50 秒（它的目标是 56 秒，再拿一条就超了）
  assert.ok(split.runs['server-1'].find(({ id }) => id === 'game-e2e').files.includes(e2e[0]));
  assert.ok(split.share['server-2'] > 0.12 && split.share['server-2'] < 0.18, 'second server share ' + split.share['server-2']);
  // 不看真实耗时时每个文件一样重：第二台按 1/7 的权重，目标是 1.43 条，分到 1 条（按「装下这一条之后」比，第 7 条才轮到它；
  // 2026-12-21 以前按装下之前比，它还没拿到过所以剩余一直是满的，第 2 条就归它）
  const blind = splitAmongMachines(runs, { machines });
  assert.equal(blind.runs['server-2'].find(({ id }) => id === 'game-e2e').files.length, 1);
  assert.equal(split.runs['server-2'].find(({ id }) => id === 'game-e2e').files.length, 5);
  // 秒数：启动成本每台只算一次，文件按各自的历史耗时；没有历史的（第二台）按参考机器的耗时
  const base = estimates.find(({ id }) => id === 'game-e2e').base;
  const build = estimates.find(({ id }) => id === 'game-build').whole;
  assert.equal(split.seconds['server-1'], build + base + 340);
  assert.equal(split.seconds['server-2'], build + base + 50);
  assert.equal(split.files['server-1'].filter(({ source }) => source === 'history').length, 5);
  assert.equal(split.files['server-2'].filter(({ source }) => source === 'default').length, 5, '没有这台机器自己的历史：如实标成 default');
});

test('T13: local versus remote uses one reference cost for the share and each side’s own cost for its seconds; fixed work stays put', () => {
  const fixed = 'game-client/tests/e2e/save/33-offline-play.spec.ts';
  const long = 'game-client/tests/e2e/e0.ts';
  const phases = [
    { id: 'tooling', kind: 'static' },
    { id: 'game-e2e', kind: 'e2e', files: [fixed, ...files('game-client/tests/e2e/e', 9)] },
  ];
  const estimates = estimatePhases(phases);
  const key = (file) => `game-e2e::${file}`;
  // 参考成本（算份额用）：一个 300 秒的长用例，其余各 10 秒。本机自己的历史 ×1，测试机自己的历史 ×2
  const reference = new Map([[key(fixed), 70], [key(long), 300], ...files('game-client/tests/e2e/e', 9).filter((file) => file !== long).map((file) => [key(file), 10])]);
  const costs = {
    reference,
    local: new Map([...reference].map(([file, seconds]) => [file, file === key(long) ? 10 : seconds])),
    remote: new Map([...reference].map(([file, seconds]) => [file, seconds * 2])),
  };
  const options = { local: estimates, remote: estimates, remoteShare: 0.7, forceLocal: ['tooling'], costs };
  const first = assignPhases(phases, options);
  assert.deepEqual(assignPhases(phases, options), first, '同样的输入给同样的分配');
  // 固定本机的阶段不动；remoteAvoidFiles 的文件不参与比例，但仍在它的清单里
  assert.deepEqual(first.runs.local.filter(({ id }) => id === 'tooling').length, 1);
  assert.equal(first.runs.remote.some(({ id }) => id === 'tooling'), false);
  const localRun = first.runs.local.find(({ id }) => id === 'game-e2e');
  const remoteRun = first.runs.remote.find(({ id }) => id === 'game-e2e');
  assert.deepEqual([...localRun.files, ...remoteRun.files].sort(), phases[1].files.slice().sort());
  // 份额按参考成本算：自由文件共 380 秒，测试机拿约 70%（长用例归它）
  assert.ok(remoteRun.files.includes(long), '最重的一项先分给份额大的那台');
  assert.ok(Math.abs(first.share.remote - 0.7) < 0.12, 'remote share ' + first.share.remote);
  // 秒数：启动成本每边每个阶段只算一次；本机按本机的历史，测试机按它自己的历史（这里是 2 倍）
  const base = estimates.find(({ id }) => id === 'game-e2e').base;
  const sum = (side, list) => list.reduce((total, file) => total + costs[side].get(key(file)), 0);
  assert.equal(first.seconds.local, estimates.find(({ id }) => id === 'tooling').whole + base + sum('local', localRun.files));
  assert.equal(first.seconds.remote, base + sum('remote', remoteRun.files));
  assert.ok(first.seconds.remote > first.seconds.local, '同样份额的活，慢的那台估得更久');
});

test('runner.mjs sharded subset checks only mandatory regression files assigned to that shard, and --dry-run exits cleanly', (t) => {
  const mandatory = { runner: 'vitest', file: 'game-client/tests/unit/movement/walkBiomechanics.test.ts', case: '自然站姿', bugId: 'b', kind: 'added', taskId: 't', phase: 'game-unit' };
  const plan = { regression: { taskIds: ['t'], manifestDigest: 'd', mandatory: [mandatory] } };
  // 远程分片只分到其它单测文件，未分到 walkBiomechanics.test.ts：subset 模式下不误报缺失
  const remoteShard = [{ id: 'game-unit', status: 'passed', files: ['game-client/tests/unit/other.test.ts'], tests: [{ id: 'other.test.ts > ok', file: 'game-client/tests/unit/other.test.ts', status: 'passed' }] }];
  assert.deepEqual(missingMandatory(plan, remoteShard, { subset: true }), []);
  // 非分片全量校验（或合并报告）仍要求必须出现该强制回归文件
  assert.deepEqual(missingMandatory(plan, remoteShard), ['game-unit has no test results for game-client/tests/unit/movement/walkBiomechanics.test.ts :: 自然站姿']);
  // 分给当前分片的强制回归文件若漏报结果，subset 模式仍会立即拦截
  const assignedButEmpty = [{ id: 'game-unit', status: 'passed', files: ['game-client/tests/unit/movement/walkBiomechanics.test.ts'], tests: [] }];
  assert.deepEqual(missingMandatory(plan, assignedButEmpty, { subset: true }), ['game-unit has no test results for game-client/tests/unit/movement/walkBiomechanics.test.ts :: 自然站姿']);
  // runner.mjs --dry-run 不因 subset 声明顺序报 TDZ 错（在独立空仓库里运行，不受当前工作区改动与任务基线影响）
  const dir = mkdtempSync(join(tmpdir(), 'xw-runner-dry-'));
  t.after(() => discard(dir));
  const cfg = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
  execFileSync('git', [...cfg, 'init', '-q', '-b', 'main'], { cwd: dir, windowsHide: true });
  execFileSync('git', [...cfg, 'commit', '-q', '--allow-empty', '-m', 'base'], { cwd: dir, windowsHide: true });
  const dry = spawnSync(process.execPath, [fileURLToPath(new URL('../runner.mjs', import.meta.url)), '--dry-run', '--base', 'HEAD'], {
    cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 60_000,
  });
  assert.equal(dry.status, 0, dry.stderr);
});

test('60 号：按 case 选中的动态视觉 e2e 文件按 case 数估，不再只按一个普通文件的 45 秒算（2026-12-16）', () => {
  const garments = 'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts';
  const plain = 'game-client/tests/e2e/home/39-home-v3-details.spec.ts';
  const dynamicVisual = {
    runners: [
      { kind: 'e2e', file: garments, count: 288, wholeFile: false },
      { kind: 'e2e', file: 'game-client/tests/e2e/home/home.dynamic-visual-accessories.spec.ts', count: 0, wholeFile: false },
      { kind: 'e2e', file: 'game-client/tests/e2e/home/home.dynamic-visual-base.spec.ts', count: 40, wholeFile: true },
      { kind: 'unit', file: 'game-client/tests/unit/rendering/dynamicVisualHost.test.ts', count: 12, wholeFile: false },
    ],
  };
  // 只有 kind 是 e2e、不是 wholeFile、count > 0 的才占时间
  assert.deepEqual([...dynamicCaseSeconds(dynamicVisual.runners)], [[garments, 288 * defaultSeconds.e2eDynamicCase]]);
  assert.equal(dynamicCaseSeconds(undefined).size, 0);
  assert.equal(dynamicCaseSeconds(dynamicVisual.runners, { ...defaultSeconds, e2eDynamicCase: 10 }).get(garments), 2880);

  const phase = { id: 'game-e2e', kind: 'e2e', files: [garments, plain] };
  const [estimate] = estimatePhases([phase], [], defaultSeconds, { dynamicVisual });
  assert.equal(estimate.dynamic, 288 * defaultSeconds.e2eDynamicCase);
  assert.equal(estimate.whole, defaultSeconds.e2eBase + defaultSeconds.e2eFile * 2 + estimate.dynamic, '估的整段 = 普通文件 + case 的时间');
  // base / perFile 还是普通文件的那一套：只跑一部分文件的分片不会把 case 的时间摊到别的文件上
  assert.equal(subsetSeconds(estimate, 1), defaultSeconds.e2eBase + defaultSeconds.e2eFile);
  // 不在计划里的 runner 文件不算；清单过期的计划也不算
  const [other] = estimatePhases([{ id: 'game-e2e', kind: 'e2e', files: [plain] }], [], defaultSeconds, { dynamicVisual });
  assert.equal(other.dynamic, undefined);
  assert.equal(other.whole, defaultSeconds.e2eBase + defaultSeconds.e2eFile, '没有动态视觉 case 的计划，模型和以前一字不差（不多字段）');
  assert.equal(estimatePhases([phase], [], defaultSeconds, { dynamicVisual: { stale: true, runners: dynamicVisual.runners } })[0].dynamic, undefined);
  // 这个文件有过按文件的样本（报告里的路径按后缀对得上）：样本里已经含它那次跑的 case，不再加
  const history = [{ id: 'game-e2e', seconds: 7000, files: 2, fileSeconds: { 'home/home.dynamic-visual-garments.spec.ts': 6900, '39-home-v3-details.spec.ts': 90 } }];
  const [sampled] = estimatePhases([phase], history, defaultSeconds, { dynamicVisual });
  assert.equal(sampled.dynamic, undefined);
});

test('受管命令的时间上限：端到端按文件数和动态视觉 case 估，不到 60 分钟的照旧 60 分钟；别的阶段夹在 20–60 分钟（2026-12-16 / 2026-12-18）', () => {
  const garments = 'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts';
  const dynamicVisual = { runners: [{ kind: 'e2e', file: garments, count: 288, wholeFile: false }] };
  // 2026-12-18：别的阶段也有上限（20–60 分钟）。单测 90 个文件按默认耗时估 282 秒，×3 加 10 分钟；构建不到 20 分钟的按 20 分钟
  assert.equal(managedPhaseTimeoutMs({ id: 'game-unit', kind: 'unit', files: files('u', 90) }), ((12 + 3 * 90) * 3 + 600) * 1000);
  assert.equal(managedPhaseTimeoutMs({ id: 'game-build', kind: 'build' }), 20 * 60_000, '估得少的夹到 20 分钟的下限');
  assert.equal(managedPhaseTimeoutMs({ id: 'tooling', kind: 'selftest' }, { scale: 1.5 }), 20 * 60_000);
  assert.equal(managedPhaseTimeoutMs({ id: 'game-unit', kind: 'unit', files: files('u', 400) }, { scale: 4 }), 60 * 60_000, '估得多的不超过 60 分钟');
  assert.equal(managedPhaseTimeoutMs({ id: 'nonsense' }), 20 * 60_000, '默认耗时表里没有的阶段按 30 秒估，也是 20 分钟的下限');
  assert.equal(managedPhaseTimeoutMs({ id: 'game-e2e', kind: 'e2e', files: files('e', 14) }), MANAGED_COMMAND_DEFAULT_MS, '14 个普通文件估 660 秒，×2 加 10 分钟也不到 60 分钟');
  const local = managedPhaseTimeoutMs({ id: 'game-e2e', kind: 'e2e', files: [garments, 'game-client/tests/e2e/home/39-home-v3-details.spec.ts'] }, { scale: 1, dynamicVisual });
  const expected = (defaultSeconds.e2eBase + defaultSeconds.e2eFile * 2 + 288 * defaultSeconds.e2eDynamicCase) * 2 + 600;
  assert.equal(local / 1000, expected);
  assert.ok(local > 3 * 3600_000, '服饰矩阵 288 个 case 在本机要三个多小时，不能再是一小时');
  assert.equal(managedPhaseTimeoutMs({ id: 'game-e2e', kind: 'e2e', files: [garments] }, { scale: 1.5, dynamicVisual }) / 1000, ((defaultSeconds.e2eBase + defaultSeconds.e2eFile + 288 * defaultSeconds.e2eDynamicCase) * 1.5) * 2 + 600, '慢机器按等待倍率放大');
});

test('按文件的耗时样本按路径后缀对到计划的文件上，键用计划里的仓库相对路径（以前两边永远对不上，2026-12-16）', () => {
  const e2e = { id: 'game-e2e', kind: 'e2e', files: ['game-client/tests/e2e/home/39-home-v3-details.spec.ts', 'game-client/tests/e2e/home/home.doc49.spec.ts', 'game-client/tests/e2e/other/home.doc49.spec.ts'] };
  const unit = { id: 'game-unit', kind: 'unit', files: ['game-client/tests/unit/a.test.ts', 'game-server/tests/a.test.ts'] };
  // 报告里的路径是运行器给的：Playwright 是 testDir 下的相对路径，vitest 是机器上的绝对路径；计划里是仓库相对路径
  const samples = fileSamples([{ id: 'game-e2e', fileSeconds: { '39-home-v3-details.spec.ts': 12, 'home/home.doc49.spec.ts': 6 } }]);
  assert.equal(planFileOf({ file: '39-home-v3-details.spec.ts' }, e2e.files, null), 'game-client/tests/e2e/home/39-home-v3-details.spec.ts');
  assert.equal(planFileOf({ file: 'home/home.doc49.spec.ts' }, e2e.files, null), 'game-client/tests/e2e/home/home.doc49.spec.ts');
  // 样本的路径同时是两个计划文件的后缀（…/home.doc49.spec.ts）：对不准的不算
  assert.equal(planFileOf({ file: 'home.doc49.spec.ts' }, e2e.files, null), null);
  assert.equal(planFileOf({ file: 'D:\\x\\game-client\\tests\\unit\\a.test.ts' }, unit.files, null), 'game-client/tests/unit/a.test.ts');
  // 不给计划文件清单时和以前一样：键是样本里的原样路径
  assert.deepEqual([...fileCosts(samples, { phaseId: 'game-e2e', fallbackPerFile: 45 }).keys()], ['game-e2e::39-home-v3-details.spec.ts', 'game-e2e::home/home.doc49.spec.ts']);
  // 给了清单：键是计划里的路径，split.mjs 查得到
  const keyed = fileCosts(samples, { phaseId: 'game-e2e', fallbackPerFile: 45, files: e2e.files });
  assert.deepEqual([...keyed.keys()], ['game-e2e::game-client/tests/e2e/home/39-home-v3-details.spec.ts', 'game-e2e::game-client/tests/e2e/home/home.doc49.spec.ts']);
  assert.equal(keyed.get('game-e2e::game-client/tests/e2e/home/39-home-v3-details.spec.ts'), 0.5 * 12 + 0.5 * 45, '1 个样本算低信心：和单文件耗时各占一半');
  // 整条链：一份真实的报告（vitest 的绝对路径、Playwright 的相对路径）→ 历史 → 按文件的参考成本，键都对得上计划
  const root = mkdtempSync(join(tmpdir(), 'xw-costs-'));
  try {
    mkdirSync(join(root, 'run'));
    writeFileSync(join(root, 'run', 'report.json'), JSON.stringify({
      status: 'passed', finishedAt: '2026-12-16T00:00:00Z', runId: 'r1',
      phases: [
        { id: 'game-e2e', status: 'passed', durationMs: 18_000, files: e2e.files, tests: [
          { id: '39-home-v3-details.spec.ts > a', file: '39-home-v3-details.spec.ts', status: 'expected', durationMs: 12_000 },
          { id: 'home/home.doc49.spec.ts > a', file: 'home/home.doc49.spec.ts', status: 'expected', durationMs: 6000 },
        ] },
        { id: 'game-unit', status: 'passed', durationMs: 3000, files: unit.files, tests: [
          { id: 'x > a', file: 'D:/x/game-client/tests/unit/a.test.ts', status: 'passed', durationMs: 2000 },
          { id: 'y > a', file: 'D:/x/game-server/tests/a.test.ts', status: 'passed', durationMs: 1000 },
        ] },
      ],
    }));
    const history = readHistory(root, 10);
    const costs = costsFromHistory([e2e, unit], history);
    assert.deepEqual([...costs.keys()].sort(), [
      'game-e2e::game-client/tests/e2e/home/39-home-v3-details.spec.ts', 'game-e2e::game-client/tests/e2e/home/home.doc49.spec.ts',
      'game-unit::game-client/tests/unit/a.test.ts', 'game-unit::game-server/tests/a.test.ts',
    ]);
    const [model] = estimatePhases([e2e], history);
    assert.equal(costs.get('game-e2e::game-client/tests/e2e/home/39-home-v3-details.spec.ts'), 0.5 * 12 + 0.5 * model.perFile);
  } finally {
    discard(root);
  }
});

test('按文件的参考成本：动态视觉文件没有样本时 = 单文件耗时 + case 的时间，分配时它就是最重的一项', () => {
  const garments = 'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts';
  const others = ['game-client/tests/e2e/home/39-home-v3-details.spec.ts', 'game-client/tests/e2e/home/home.doc49.spec.ts'];
  const phases = [{ id: 'game-e2e', kind: 'e2e', files: [garments, ...others] }, { id: 'game-build', kind: 'build' }];
  const dynamicVisual = { runners: [{ kind: 'e2e', file: garments, count: 288, wholeFile: false }] };
  const costs = costsFromHistory(phases, [], { dynamicVisual });
  assert.equal(costs.get('game-e2e::' + garments), defaultSeconds.e2eFile + 288 * defaultSeconds.e2eDynamicCase);
  assert.equal(costs.has('game-e2e::' + others[0]), false, '没有样本的普通文件不出现在结果里（split 按单文件默认耗时兜底）');
  // 有过样本的动态视觉文件用样本（样本里已经含它那次跑的 case）
  const withSamples = costsFromHistory(phases, [{ id: 'game-e2e', seconds: 6000, files: 1, fileSeconds: { 'home/home.dynamic-visual-garments.spec.ts': 6000 } }], { dynamicVisual });
  assert.equal(withSamples.get('game-e2e::' + garments), 6000);
  // 分配：以前服饰矩阵只按 45 秒算，和普通文件一样重；现在它一个文件就占九成多的工作量
  const estimates = estimatePhases(phases, [], defaultSeconds, { dynamicVisual });
  const assignment = assignPhases(phases, { local: estimates, remote: estimates, remoteShare: 0.5, costs: { reference: costs, local: costs, remote: costs } });
  const heavy = [...assignment.runs.local, ...assignment.runs.remote].find((run) => run.files?.includes(garments));
  assert.equal(heavy.files.length, 1, '最重的文件自己一段');
  assert.ok(Math.max(assignment.share.remote, assignment.share.local) > 0.9);
  assert.ok(assignment.seconds.local + assignment.seconds.remote >= 288 * defaultSeconds.e2eDynamicCase);
});

test('T03：三机分发前环境预检覆盖一致放行、浏览器完整身份不同阻断、缺浏览器报错及配置指纹细分字段', () => {
  const bundled = (overrides = {}) => ({
    schemaVersion: 2, channel: 'bundled', mode: 'bundled', launchMode: 'headless', kind: 'chromium-headless-shell',
    expectedKind: 'chromium-headless-shell', present: true, complete: true, fullPresent: true,
    version: '159.0.8154.6', major: '159', expectedVersion: '159.0.8154.6', revision: '1255', expectedRevision: '1255',
    executableFingerprint: 'fp-local', problems: [], ...overrides,
  });
  const mkProbe = (overrides = {}) => ({
    node: { version: 'v24.22.2', major: '24' },
    sqliteReady: true,
    packages: {
      playwright: '1.65.1',
      playwrightTest: '1.65.1',
      playwrightCore: '1.65.1',
      playwrightLocked: '1.65.1',
      playwrightAligned: true,
      matchesLock: true,
      gameVitest: '5.1.2',
      serverVitest: '5.1.2',
      vite: '8.4.0',
      typeScript: '5.8.2',
      depsReady: true,
      lockProblems: [],
    },
    browser: bundled(),
    viewport: 'ipad-1180x820',
    launchConfig: { channel: 'bundled', launchMode: 'headless', headless: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', cliConfigDigest: 'cfg-hash-1' },
    lockfiles: 'lock-hash-1',
    environment: [['E2E_FAST_VOICE_PACK', 'v1']],
    operatingSystem: ['win32', '10.0.19044', 'x64'],
    ...overrides,
  });

  // 1. 环境一致（允许机器私有路径指纹/系统补丁号/Node 补丁版本/等待倍率不同）：允许分发
  const localOk = mkProbe();
  const ok = evaluateDispatchCompatibility(localOk, [
    { id: 'server-1', name: '测试服1', preflight: { ok: true, envProbe: mkProbe({ browser: bundled({ executableFingerprint: 'fp-server-1' }) }) } },
    { id: 'server-2', name: '测试服2', preflight: { ok: true, envProbe: mkProbe({ operatingSystem: ['win32', '10.0.19045', 'x64'] }) } },
  ]);
  assert.equal(ok.compatible, true);
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.mismatches, []);

  // 1b. 默认的系统 Chrome（2026-12-18 V3）：三台版本不同（本机 159、两台测试服 158）也放行——各台自动更新有先有后，
  //     版本不要求一致；实际版本另记在探针里。一台系统 Chrome、一台 bundled 则不能合成
  const system = (version) => ({
    schemaVersion: 2, channel: 'chrome', mode: 'system', policySource: 'default', launchMode: 'headless', kind: 'chrome',
    expectedKind: null, present: true, complete: true, fullPresent: true, version, major: version.split('.')[0],
    expectedVersion: null, revision: null, expectedRevision: null, executableFingerprint: 'fp-' + version, problems: [],
  });
  const chromeLaunch = { ...localOk.launchConfig, channel: 'chrome' };
  const chromeOk = evaluateDispatchCompatibility(mkProbe({ browser: system('159.0.8154.59'), launchConfig: chromeLaunch }), [
    { id: 'server-1', name: '测试服1', preflight: { ok: true, envProbe: mkProbe({ browser: system('158.0.8127.108'), launchConfig: chromeLaunch }) } },
    { id: 'server-2', name: '测试服2', preflight: { ok: true, envProbe: mkProbe({ browser: system('158.0.8127.109'), launchConfig: chromeLaunch }) } },
  ]);
  assert.equal(chromeOk.compatible, true, chromeOk.problems.join('；'));
  assert.deepEqual(chromeOk.mismatches, []);
  const mixed = evaluateDispatchCompatibility(mkProbe({ browser: system('159.0.8154.59'), launchConfig: chromeLaunch }), [
    { id: 'server-1', name: '测试服1', preflight: { ok: true, envProbe: localOk } },
  ]);
  assert.equal(mixed.compatible, false, '系统 Chrome 和 bundled 的结果不能合成');
  assert.ok(mixed.mismatches.some((m) => m.field === 'browser'));
  // 系统 Chrome 缺失：按「默认浏览器缺失」报错并给出两条出路（装 Chrome，或统一设 bundled 后 browser:install）
  const missingChrome = evaluateDispatchCompatibility(mkProbe({
    browser: { ...system('159.0.8154.59'), present: false, complete: false, fullPresent: false, version: null, major: null, executableFingerprint: null, problems: ['缺少系统浏览器 channel=chrome（默认 End-to-End 用系统 Chrome；没有的机器可执行 npm run browser:install 后设 E2E_CHANNEL=bundled）'], missingReason: '缺少系统浏览器 channel=chrome（默认 End-to-End 用系统 Chrome；没有的机器可执行 npm run browser:install 后设 E2E_CHANNEL=bundled）' },
    launchConfig: chromeLaunch,
  }), []);
  assert.equal(missingChrome.compatible, false);
  assert.ok(missingChrome.problems.some((p) => p.includes('缺少系统浏览器 channel=chrome')));

  // 2. 浏览器完整版本不同（同 major 也算不同）：分发前明确 BLOCKED，建议统一用 npm run browser:install（不写死版本/revision）
  const versionDiff = evaluateDispatchCompatibility(localOk, [
    { id: 'server-1', name: '测试服1', preflight: { ok: true, envProbe: mkProbe({ browser: bundled({ version: '159.0.8154.59' }) }) } },
    { id: 'server-2', name: '测试服2', preflight: { ok: true, envProbe: mkProbe({ browser: bundled({ version: '159.0.8154.60' }) }) } },
  ]);
  assert.equal(versionDiff.compatible, false);
  assert.equal(versionDiff.mismatches.some((m) => m.field === 'browser'), true);
  assert.ok(versionDiff.problems.some((p) => p.includes('browser') && p.includes('159.0.8154.6')));
  assert.ok(versionDiff.approvalSuggestions.some((s) => s.includes('npm run browser:install')));
  assert.ok(versionDiff.approvalSuggestions.every((s) => !s.includes('1255') && !s.includes('159.0.8154.6')), '预检提示不写死版本/revision');

  // 2b. 同一完整版本但 revision / kind / launchMode 不同，或者 Chrome 混入：都不能合成
  for (const [label, changed] of [
    ['revision', { revision: '1254' }],
    ['kind', { kind: 'chromium' }],
    ['launchMode', { launchMode: 'headed' }],
    ['channel', { channel: 'chrome', mode: 'diagnostic', kind: 'chrome', expectedKind: null, expectedVersion: null, expectedRevision: null }],
  ]) {
    const diff = evaluateDispatchCompatibility(localOk, [{ id: 's1', name: '测试服1', preflight: { ok: true, envProbe: mkProbe({ browser: bundled(changed) }) } }]);
    assert.equal(diff.compatible, false, label + ' 不一致必须阻断');
    assert.ok(diff.mismatches.some((m) => m.field === 'browser'), label + ' 要报 browser 不一致');
  }

  // 3. 缺少浏览器：明确提示缺失版本/revision，并给出安装入口
  const missingBundled = evaluateDispatchCompatibility(
    mkProbe({
      browser: bundled({
        present: false, complete: false, fullPresent: false, executableFingerprint: null, version: null, major: null, revision: null,
        problems: ['缺少 Playwright 锁定浏览器 chromium-headless-shell-1255 (159.0.8154.6)（运行 npm run browser:install）'],
        missingReason: '缺少 Playwright 锁定浏览器 chromium-headless-shell-1255 (159.0.8154.6)（运行 npm run browser:install）',
      }),
    }),
    [],
    { requireBrowser: true },
  );
  assert.equal(missingBundled.compatible, false);
  assert.ok(missingBundled.problems.some((p) => p.includes('159.0.8154.6') && p.includes('1255') && p.includes('browser:install')));

  // 3b. 实际版本/期望版本不符、二进制未安装完整（只有 headless-shell 没 chromium）：BLOCKED
  const versionMismatch = evaluateDispatchCompatibility(mkProbe({ browser: bundled({ version: '159.0.8154.6', problems: ['浏览器完整版本不符（chromium-headless-shell）：实际 158.0.1.1，期望 159.0.8154.6'] }) }), []);
  assert.equal(versionMismatch.compatible, false);
  const incomplete = evaluateDispatchCompatibility(mkProbe({ browser: bundled({ complete: false, fullPresent: false, problems: ['缺少 Playwright 锁定浏览器 chromium-1255 (159.0.8154.6)（运行 npm run browser:install）'] }) }), []);
  assert.equal(incomplete.compatible, false);
  // 未知 E2E_CHANNEL 策略：BLOCKED
  const invalidPolicy = evaluateDispatchCompatibility(mkProbe({ browser: bundled({ channel: 'invalid', mode: 'invalid', present: false, policyError: 'Unknown E2E_CHANNEL "safari"' }) }), []);
  assert.equal(invalidPolicy.compatible, false);
  assert.ok(invalidPolicy.problems.some((p) => p.includes('Unknown E2E_CHANNEL')));

  // 4. 配置指纹不一致（launchConfig.locale、cliConfigDigest、lockfiles、playwright、viewport）：明确给出具体字段名
  const cfgDiff = evaluateDispatchCompatibility(localOk, [
    {
      id: 'server-1',
      name: '测试服1',
      preflight: {
        ok: true,
        envProbe: mkProbe({
          viewport: 'desktop-1280',
          packages: { ...localOk.packages, playwright: '1.64.0' },
          launchConfig: { channel: 'bundled', launchMode: 'headless', headless: true, locale: 'en-US', timezoneId: 'Asia/Shanghai', cliConfigDigest: 'cfg-hash-2' },
          lockfiles: 'lock-hash-2',
        }),
      },
    },
  ]);
  assert.equal(cfgDiff.compatible, false);
  const fields = cfgDiff.mismatches.map((m) => m.field);
  for (const expectedField of ['playwright', 'viewport', 'lockfiles', 'launchConfig.locale', 'launchConfig.cliConfigDigest']) {
    assert.ok(fields.includes(expectedField), `missing field ${expectedField} in ${fields.join(', ')}`);
  }

  // 5. 本机 waits 缩放环境变量（E2E_TIMEOUT_SCALE）绝不能触发环境不一致，也不能被误纳入环境指纹
  const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
  const prevScale = process.env.E2E_TIMEOUT_SCALE;
  process.env.E2E_TIMEOUT_SCALE = '1';
  const envA = inspectMachineEnvironment(repoRoot);
  process.env.E2E_TIMEOUT_SCALE = '2.5';
  const envB = inspectMachineEnvironment(repoRoot);
  if (prevScale === undefined) delete process.env.E2E_TIMEOUT_SCALE;
  else process.env.E2E_TIMEOUT_SCALE = prevScale;
  assert.deepEqual(envA.environment, envB.environment);
  const waitsA = mkProbe({ environment: envA.environment });
  const waitsB = mkProbe({ environment: envB.environment });
  assert.equal(evaluateDispatchCompatibility(waitsA, [{ id: 's1', name: '测试服1', preflight: { ok: true, envProbe: waitsB } }]).compatible, true);

  // 6. 原有报告合成安全校验 environmentMismatches：bundled 按完整身份比较，完整版本不同不合成；
  //    系统 Chrome（默认）版本不要求一致——两台 158 / 159 照样合成；只有 channel+version 的旧 Chrome 报告和新契约对不上，不合成
  const unitPlan = plan([{ id: 'game-unit', kind: 'unit', files: ['a', 'b'] }]);
  const legacyParts = (left, right) => [
    { machine: 'local', report: { context: { tools: { browser: left }, lockfiles: 'L' }, phases: [outcome({ id: 'game-unit', kind: 'unit' }, { files: ['a'] })] } },
    { machine: 'remote', report: { context: { tools: { browser: right }, lockfiles: 'L' }, phases: [outcome({ id: 'game-unit', kind: 'unit' }, { files: ['b'] })] } },
  ];
  const chromeId = (version) => ({ mode: 'system', channel: 'chrome', kind: 'chrome', launchMode: 'headless', version });
  const bundledId = (version) => ({ mode: 'bundled', channel: 'bundled', kind: 'chromium-headless-shell', launchMode: 'headless', version, revision: '1255' });
  assert.deepEqual(mergeReports(unitPlan, legacyParts(chromeId('159.0.8154.59'), chromeId('158.0.8127.108'))).environmentMismatches, [], '系统 Chrome 版本不同可以合成');
  assert.ok(mergeReports(unitPlan, legacyParts(bundledId('159.0.8154.6'), bundledId('159.0.8154.59'))).environmentMismatches.some((m) => m.field === 'browser'), 'bundled 完整版本不同不合成');
  assert.ok(mergeReports(unitPlan, legacyParts(chromeId('159.0.8154.59'), bundledId('159.0.8154.6'))).environmentMismatches.some((m) => m.field === 'browser'), '系统 Chrome 和 bundled 不合成');
  assert.ok(mergeReports(unitPlan, legacyParts({ channel: 'chrome', version: '159.0.1.0' }, chromeId('158.0.8127.108'))).environmentMismatches.some((m) => m.field === 'browser'), '旧报告没有 kind / launchMode，和新契约合成不了');
});

test('2026-12-18：清单可以带普通文件的批次；必须是普通文件的一种划分，整段的清单也可以只给批次', () => {
  const tests = [{ id: 'game-build', kind: 'build' }, { id: 'game-e2e', kind: 'e2e', files: ['a', 'b', 'c'] }];
  const spec = JSON.parse(JSON.stringify(buildRunSpec(plan(tests), '测试服1', [{ id: 'game-build' }, { id: 'game-e2e', files: ['a', 'b', 'c'], batches: [['a', 'b'], ['c']] }])));
  // 拿到的是整个阶段：files 不写，批次照带
  assert.deepEqual(spec.phases[1], { id: 'game-e2e', batches: [['a', 'b'], ['c']] });
  const run = selectRun(plan(tests), spec);
  assert.deepEqual([run.tests[1].files, run.tests[1].batches], [['a', 'b', 'c'], [['a', 'b'], ['c']]]);
  assert.equal(run.tests[1].partial, undefined);
  const whole = selectRun(plan(tests), { phases: [{ id: 'game-e2e', batches: [['a'], ['b', 'c']] }] });
  assert.deepEqual(whole.tests[0].batches, [['a'], ['b', 'c']]);
  // 不重、不漏
  assert.throws(() => selectRun(plan(tests), { phases: [{ id: 'game-e2e', files: ['a', 'b', 'c'], batches: [['a', 'b']] }] }), /cover exactly/);
  assert.throws(() => selectRun(plan(tests), { phases: [{ id: 'game-e2e', files: ['a', 'b', 'c'], batches: [['a'], ['a', 'b', 'c']] }] }), /cover exactly/);
  assert.throws(() => selectRun(plan(tests), { phases: [{ id: 'game-e2e', files: ['a', 'b', 'c'], batches: [['a'], []] }] }), /non-empty/);
  assert.throws(() => selectRun(plan(tests), { phases: [{ id: 'game-e2e', files: ['a', 'b', 'c'], batches: 'nope' }] }), /non-empty/);
  // 只有一批时不写 batches：runner 和以前一样一次到底
  assert.equal(selectRun(plan(tests), { phases: [{ id: 'game-e2e', files: ['a'], batches: [['a']] }] }).tests[0].batches, undefined);
});

test('2026-12-18：长尾再分配以后同一个单元两处都有结果时只留所有者那一份，两边结论不一样的事记下来', () => {
  const tests = [{ id: 'game-e2e', kind: 'e2e', files: ['a', 'b', 'c'] }];
  const local = {
    status: 'failed', context: {}, phases: [{
      id: 'game-e2e', kind: 'e2e', status: 'failed', code: 1, error: 'c 没过', durationMs: 3000, unexpectedSkips: 0,
      files: ['a', 'b', 'c'],
      batches: [{ index: 0, files: ['a', 'b'], status: 'passed', code: 0, durationMs: 2000 }, { index: 1, files: ['c'], status: 'failed', code: 1, durationMs: 1000, error: 'c 没过' }],
      units: [{ key: 'game-e2e#batch0', kind: 'batch', files: ['a', 'b'], status: 'passed', durationMs: 2000 }, { key: 'game-e2e#batch1', kind: 'batch', files: ['c'], status: 'failed', durationMs: 1000 }],
      tests: [{ id: 'a > 1', file: 'a', status: 'expected', durationMs: 1 }, { id: 'c > 1', file: 'c', status: 'unexpected', durationMs: 1 }],
    }],
  };
  const server = {
    status: 'passed', context: {}, phases: [{
      id: 'game-e2e', kind: 'e2e', status: 'passed', code: 0, durationMs: 1000, unexpectedSkips: 0, files: ['c'],
      batches: [{ index: 0, files: ['c'], status: 'passed', code: 0, durationMs: 1000 }],
      units: [{ key: 'game-e2e#batch0', kind: 'batch', files: ['c'], status: 'passed', durationMs: 1000 }],
      tests: [{ id: 'c > 1', file: 'c', status: 'expected', durationMs: 1 }],
    }],
  };
  const reassignments = [{ phase: 'game-e2e', kind: 'batch', files: ['c'], from: 'local', to: '测试服1' }];
  const { parts, duplicates } = dedupeParts(plan(tests), [{ machine: 'local', report: local }, { machine: '测试服1', report: server }], { reassignments });
  // R03：本机真实断言失败 c > 1 不得被测试服1的 passed 掩盖，去重时保留失败并标记 preservedAssertionFailure
  const keptLocal = parts[0].report.phases[0];
  assert.deepEqual([keptLocal.files, keptLocal.status, keptLocal.code], [['a', 'b', 'c'], 'failed', 1]);
  assert.equal(parts.length, 1, '测试服1仅有的重复 c 被去掉后整段移除');
  assert.deepEqual(duplicates, [{ phase: 'game-e2e', unit: 'c', kept: { machine: 'local', status: 'failed' }, dropped: { machine: '测试服1', status: 'passed' }, droppedDurationMs: 1000, conflict: true, preservedAssertionFailure: true }]);
  const merged = mergeReports(plan(tests), parts);
  assert.equal(merged.phases[0].status, 'failed');
  assert.equal(merged.phases[0].tests.filter((test) => test.id === 'c > 1').length, 1);
});

test('2026-12-18：去重时没有登记所有者的重复留先出现的那一份；所有者的结论就算没过也以它为准；删空的那一段整个去掉', () => {
  const tests = [{ id: 'game-e2e', kind: 'e2e', files: ['s', 'd'] }];
  const shard = { file: 's', shardIndex: 0, status: 'passed', code: 0, durationMs: 500 };
  const first = { status: 'passed', context: {}, phases: [{
    id: 'game-e2e', status: 'passed', code: 0, durationMs: 1500, unexpectedSkips: 0, files: ['s', 'd'], shards: [shard],
    tests: [{ id: 's > 1', file: 's.spec.ts', shardFile: 's', shardIndex: 0, status: 'expected' }, { id: 'd > 1', file: 'd', status: 'expected' }],
  }] };
  const second = { status: 'failed', context: {}, phases: [{
    id: 'game-e2e', status: 'failed', code: 1, error: 's 没过', durationMs: 1500, unexpectedSkips: 0, files: ['s', 'd'],
    shards: [{ ...shard, status: 'failed', code: 1, error: 's 没过' }],
    tests: [{ id: 's > 1', file: 's.spec.ts', shardFile: 's', shardIndex: 0, status: 'unexpected' }, { id: 'd > 1', file: 'd', status: 'unexpected' }],
  }] };
  // R03：d 挪给了第二台（所有者且失败）；s 虽未登记所有者但第二台真实断言失败，去重绝不以 local 的 passed 掩盖失败
  const { parts, duplicates } = dedupeParts(plan(tests), [{ machine: 'local', report: first }, { machine: '测试服1', report: second }],
    { reassignments: [{ phase: 'game-e2e', kind: 'batch', files: ['d'], to: '测试服1' }] });
  assert.deepEqual(parts.map(({ machine }) => machine), ['测试服1']);
  assert.equal(parts[0].report, second);
  assert.deepEqual(duplicates, [
    { phase: 'game-e2e', unit: 'd', kept: { machine: '测试服1', status: 'failed' }, dropped: { machine: 'local', status: 'passed' }, droppedDurationMs: 0, conflict: true },
    { phase: 'game-e2e', unit: 's#0', kept: { machine: '测试服1', status: 'failed' }, dropped: { machine: 'local', status: 'passed' }, droppedDurationMs: 500, conflict: true, preservedAssertionFailure: true },
  ]);
  // 两个都通过（无断言失败）且未登记所有者时，仍留先出现的那一份；部分去掉后的阶段结论按留下来的单元重算
  const firstPass = { status: 'passed', context: {}, phases: [{
    id: 'game-e2e', status: 'passed', code: 0, durationMs: 1500, unexpectedSkips: 0, files: ['s', 'd'], shards: [shard],
    tests: [{ id: 's > 1', file: 's.spec.ts', shardFile: 's', shardIndex: 0, status: 'expected' }, { id: 'd > 1', file: 'd', status: 'expected' }],
  }] };
  const secondPass = { status: 'passed', context: {}, phases: [{
    id: 'game-e2e', status: 'passed', code: 0, durationMs: 1500, unexpectedSkips: 0, files: ['s', 'd'], shards: [shard],
    tests: [{ id: 's > 1', file: 's.spec.ts', shardFile: 's', shardIndex: 0, status: 'expected' }, { id: 'd > 1', file: 'd', status: 'expected' }],
  }] };
  const tie = dedupeParts(plan(tests), [{ machine: 'local', report: firstPass }, { machine: '测试服1', report: secondPass }],
    { reassignments: [{ phase: 'game-e2e', kind: 'batch', files: ['d'], to: '测试服1' }] });
  assert.deepEqual(tie.parts.map(({ machine }) => machine), ['local', '测试服1']);
  assert.deepEqual(tie.parts[0].report.phases[0].files, ['s']);
  assert.deepEqual(tie.parts[1].report.phases[0].files, ['d']);
  // 所有者那一份没过、原机器那一份过了：以所有者为准，原机器那一份删空了就整段去掉，不藏在通过里
  const only = dedupeParts(plan(tests), [{ machine: 'local', report: first }, { machine: '测试服1', report: second }],
    { reassignments: [{ phase: 'game-e2e', kind: 'shard', file: 's', shardIndex: 0, to: '测试服1' }, { phase: 'game-e2e', kind: 'batch', files: ['d'], to: '测试服1' }] });
  assert.deepEqual(only.parts.map(({ machine }) => machine), ['测试服1']);
  assert.equal(only.parts[0].report, second);
  // 没有重复时原样返回
  const untouched = dedupeParts(plan(tests), [{ machine: 'local', report: first }]);
  assert.equal(untouched.parts[0].report, first);
  assert.deepEqual(untouched.duplicates, []);
});

test('按文件的耗时样本跟得上现状（2026-12-18）：没过的阶段里跑完的文件也算，多机合成的报告只取本机的用例，最新的样本占一半', (t) => {
  const specA = 'game-client/tests/e2e/a.spec.ts';
  const specB = 'game-client/tests/e2e/b.spec.ts';
  const e2e = { id: 'game-e2e', kind: 'e2e', files: [specA, specB] };
  const one = (file, status, durationMs, machine) => ({ id: file + ' > x', file, status, durationMs, ...(machine ? { machine } : {}) });
  const today = new Date().toISOString();
  // 阶段没过（b 没过）：a 的用例都过了，a 仍是样本；b 不是
  const failed = {
    status: 'failed', finishedAt: today, runId: 'r-failed',
    phases: [{ id: 'game-e2e', status: 'failed', durationMs: 9000, files: [specA, specB], tests: [one(specA, 'expected', 3000), one(specB, 'unexpected', 6000)] }],
  };
  assert.deepEqual(fileSamplesOfReport(failed).map(({ file, ms }) => [file, ms]), [[specA, 3000]]);
  // 门禁模式只跑到第一条失败：有没跑的用例（notRun）的文件不算
  const cut = { ...failed, phases: [{ ...failed.phases[0], tests: [one(specA, 'expected', 1000), one(specA, 'notRun', null), one(specB, 'unexpected', 6000)] }] };
  assert.deepEqual(fileSamplesOfReport(cut), []);
  // 有意不跑的（skipped / notApplicable）不算没过；整个文件都没有跑过的用例就没有样本
  const skipped = { ...failed, phases: [{ ...failed.phases[0], tests: [one(specA, 'expected', 3000), one(specA, 'notApplicable', null), one(specB, 'skipped', null)] }] };
  assert.deepEqual(fileSamplesOfReport(skipped).map(({ file, ms }) => [file, ms]), [[specA, 3000]]);
  // 多机合成的报告（用例都过了、只差视觉签收的 blocked 也算）：只取这台机器自己的用例
  const merged = {
    status: 'blocked', finishedAt: today, runId: 'r-merged', distributed: { mode: 'split' },
    phases: [{ id: 'game-e2e', status: 'passed', durationMs: 20_000, files: [specA, specB], tests: [one(specA, 'expected', 5000, 'local'), one(specB, 'expected', 9000, '测试服1')] }],
  };
  assert.deepEqual(fileSamplesOfReport(merged).map(({ file, ms }) => [file, ms]), [[specA, 5000]]);
  const root = mkdtempSync(join(tmpdir(), 'xw-history-fresh-'));
  t.after(() => discard(root));
  mkdirSync(join(root, 'merged'));
  writeFileSync(join(root, 'merged', 'report.json'), JSON.stringify(merged));
  const history = readHistory(root, 10);
  assert.equal(history.length, 1);
  assert.equal(history[0].seconds, null, '合成的报告没有单机的阶段耗时');
  assert.deepEqual(history[0].fileSeconds, { [specA]: 5 });
  // 估阶段总耗时不拿它：没有别的样本就是默认值；按文件的成本用得上
  assert.equal(estimatePhases([e2e], history)[0].source, 'default');
  assert.equal(costsFromHistory([e2e], history).get('game-e2e::' + specA), 0.5 * 5 + 0.5 * defaultSeconds.e2eFile);
  // 最新的样本占一半：上一次 10 秒、这一次 40 秒 → 25 秒（以前几个样本取中位数，spec 加了用例要好几轮才反映出来）
  const fresh = [
    { id: 'game-e2e', seconds: 10, files: 1, finishedAt: '2026-12-10T00:00:00Z', runId: 'old', fileSeconds: { 'a.spec.ts': 10 } },
    { id: 'game-e2e', seconds: 10, files: 1, finishedAt: '2026-12-11T00:00:00Z', runId: 'older', fileSeconds: { 'a.spec.ts': 10 } },
    { id: 'game-e2e', seconds: 40, files: 1, finishedAt: '2026-12-17T00:00:00Z', runId: 'new', fileSeconds: { 'a.spec.ts': 40 } },
  ];
  assert.equal(fileCosts(fileSamples(fresh), { phaseId: 'game-e2e', fallbackPerFile: 45 }).get('game-e2e::a.spec.ts'), 0.5 * 40 + 0.5 * 10);
});

test('preflight only requires dependencies used by the selected verification phases', () => {
  const probe = {
    node: { version: 'v24.22.2', major: '24' },
    sqliteReady: false,
    packages: { depsReady: false, matchesLock: false, lockProblems: ['Playwright unavailable'] },
  };
  const phases = (...ids) => dispatchRequirements({ tests: ids.map((id) => ({ id })) });
  assert.equal(evaluateDispatchCompatibility(probe, [], phases('docs', 'tooling')).compatible, true);
  const server = evaluateDispatchCompatibility(probe, [], phases('server-typecheck'));
  assert.match(server.problems.join(' '), /serverTypeScript/);
  assert.doesNotMatch(server.problems.join(' '), /Playwright|node:sqlite/);
  const game = evaluateDispatchCompatibility(probe, [], phases('game-build'));
  assert.match(game.problems.join(' '), /vite\/typeScript/);
  const e2e = evaluateDispatchCompatibility(probe, [], phases('game-e2e'));
  assert.match(e2e.problems.join(' '), /playwrightTest/);
  assert.match(e2e.problems.join(' '), /node:sqlite/);
});