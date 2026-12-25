import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { mergeReports } from '../aggregate.mjs';
import { aggregateVisualInspection, dynamicVisualCoverageProblems, dynamicVisualEvidenceProblems, resolveSpecDeclaredDependencies, verifyDynamicCaptureFingerprint } from '../evidence.mjs';
import { git } from '../git.mjs';
import { INPUTS_POLICY_VERSION, LEGACY_INPUTS_POLICY, findReuseSources, inputDigests, inputEntries, legacyInputDigests, migrateLegacyInputs, planReuse, reusableUnits, reuseMismatch } from '../reuse.mjs';
import { assignPhases } from '../split.mjs';
import { estimatePhases } from '../estimate.mjs';
import { expectedPhaseShards } from '../shards.mjs';
import { snapshotCommit } from '../snapshot.mjs';
import { makeCapture } from './capture-fixture.mjs';
import { discard } from './support/discard.mjs';

const A = 'game-client/tests/e2e/a.spec.ts';
const B = 'game-client/tests/e2e/b.spec.ts';
const DV = 'game-client/tests/e2e/dv.spec.ts';
const DVB = 'game-client/tests/e2e/dvb.spec.ts';
const FINGERPRINT = 'a'.repeat(64);
const contextOf = (extra = {}) => ({
  tools: { node: 'v24.22.2', playwright: '1.65.1', browser: { channel: 'chrome', mode: 'system', kind: 'chrome', launchMode: 'headless', version: '159.0.0.0', executableFingerprint: 'machine-private' } },
  environment: [], lockfiles: 'lock-digest', operatingSystem: ['win32', '10.0.19044', 'x64'], ...extra,
});
const commitAll = (root, message) => {
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', message]);
};

function repo(t) {
  const parent = join(tmpdir(), 'ai', 'reuse-fixtures');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'case-'));
  t.after(() => {
    assert.equal(dirname(root), parent);
    discard(root);
  });
  const put = (path, data) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), data);
  };
  git(root, ['init', '-qb', 'main']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['config', 'user.email', 'fixture@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'true']);
  put('game-client/src/a.ts', 'export const a = 1;\n');
  put('game-client/tests/e2e/helpers.ts', 'export const helper = 1;\n');
  put('game-client/tests/unit/x.test.ts', 'unit test\n');
  put(A, 'test a\n');
  put(B, 'test b\n');
  put(DV, 'test dv\n');
  put(DVB, 'test dvb\n');
  put('game-server/src/index.ts', 'server\n');
  put('game-server/tests/api.test.ts', 'server test\n');
  put('shared/actor/appearance.ts', 'export const shared = 1;\n');
  put('package.json', '{}\n');
  put('package-lock.json', '{}\n');
  put('docs/x.md', '# doc\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  return { root, put };
}

// 同一台机器换一个系统 Chrome 版本 / 换成 Playwright 锁定的浏览器
const withBrowser = (patch) => contextOf({ tools: { ...contextOf().tools, browser: { ...contextOf().tools.browser, ...patch } } });

/** 一份真实落盘的采集（capture-fixture）：case 的哈希是确定的，所以计划可以先按它写 */
const captureIn = (directory, runId, key, { cases, inputFingerprint = FINGERPRINT } = {}) =>
  makeCapture(join(directory, runId, 'dynamic', key), { runId, cases: cases.map((id) => ({ id })), inputFingerprint });
const dirOf = (directory, runId, key) => join(directory, runId, 'dynamic', key);

/** DV 按 case 选中两个 case、切两片；DVB 是整份文件的冒烟规格 */
function dynamicVisualOf(caseHashes, { fingerprint = FINGERPRINT, selectionKey = 'sel-1' } = {}) {
  return {
    stale: false, indexDigest: 'idx-1', selectionKey,
    runners: [{ file: DV, kind: 'e2e', runner: 'lab', scenarios: [], wholeFile: false, count: caseHashes.length, cases: [...caseHashes], shardCount: 2, shards: [[caseHashes[0]], [caseHashes[1]]], inputFingerprint: fingerprint }],
  };
}
const planOf = (tests, dynamicVisual) => ({ schemaVersion: 1, policyVersion: 'p1', tests, dynamicVisual });
const E2E = (files) => [{ id: 'game-e2e', kind: 'e2e', files }, { id: 'game-build', kind: 'build' }, { id: 'game-unit', kind: 'unit', files: ['game-client/tests/unit/x.test.ts'] }];
// 两个 case 的哈希（makeCapture 的规则：sha256('fixture:<id>:')）
const HASH = ['c0', 'c1'].map((id) => createHash('sha256').update('fixture:' + id + ':').digest('hex'));
const DV_PLAN = dynamicVisualOf(HASH);
const shard0 = 'game-e2e::' + DV + '#0';
const shard1 = 'game-e2e::' + DV + '#1';

test('inputDigests: shared inputs cover everything the e2e results depend on and each e2e spec is its own input; docs, unit, manual and server tests are outside — committed or not', (t) => {
  const { root, put } = repo(t);
  const plan = planOf(E2E([A, B, DV]), DV_PLAN);
  const base = inputDigests(root, plan);
  assert.equal(base.policyVersion, INPUTS_POLICY_VERSION);
  assert.deepEqual(Object.keys(base.files).sort(), [A, B, DVB, DV].sort(), 'only the e2e specs are per-file inputs');
  assert.match(base.shared, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(base.shards).sort(), [shard0, shard1].sort(), 'one digest per dynamic visual shard');
  // HEAD 的文件和工作区的改动是同一条规则：输入范围内的每个文件都在（各个 spec 也在，只是另算成 files；单测、服务端测试不在）
  assert.deepEqual([...inputEntries(root, 'HEAD').keys()].sort(), [
    A, B, DVB, DV, 'game-client/src/a.ts', 'game-client/tests/e2e/helpers.ts', 'package-lock.json', 'package.json', 'game-server/src/index.ts', 'shared/actor/appearance.ts',
  ].sort());
  // 改文档、改单测、改服务端测试、改手工测试：端到端的输入没变
  put('docs/x.md', '# changed\n');
  put('game-client/tests/unit/x.test.ts', 'unit test\n');
  put('game-server/tests/api.test.ts', 'server test\n');
  put('game-client/tests/manual/try.spec.ts', 'manual only\n');
  assert.deepEqual(inputDigests(root, plan), base);
  // 提交以后也一样（v1：HEAD 里的文件不过滤，只改测试的提交一落盘，全部端到端结果就作废）
  commitAll(root, 'tests and docs only');
  assert.deepEqual(inputDigests(root, plan), base);
  // 改端到端共用的东西（被 spec 引用的 helper、游戏源码、服务端源码、前后端共用的 shared/）：shared 变
  put('game-client/tests/e2e/helpers.ts', 'export const helper = 2;\n');
  assert.notEqual(inputDigests(root, plan).shared, base.shared);
  put('game-client/tests/e2e/helpers.ts', 'export const helper = 1;\n');
  put('game-client/src/a.ts', 'export const a = 2;\n');
  assert.notEqual(inputDigests(root, plan).shared, base.shared);
  put('game-client/src/a.ts', 'export const a = 1;\n');
  put('game-server/src/index.ts', 'server changed\n');
  assert.notEqual(inputDigests(root, plan).shared, base.shared);
  put('game-server/src/index.ts', 'server\n');
  assert.deepEqual(inputDigests(root, plan), base);
  // shared/：前后端共用的线上类型和纯校验，游戏和服务端都 import 它（v1 里根本不算输入）
  put('shared/actor/appearance.ts', 'export const shared = 2;\n');
  assert.notEqual(inputDigests(root, plan).shared, base.shared, 'a change under shared/ invalidates e2e results');
  put('shared/actor/appearance.ts', 'export const shared = 1;\n');
  put('shared/economy/economy.ts', 'export const economy = 1;\n');
  assert.notEqual(inputDigests(root, plan).shared, base.shared, 'a new file under shared/ is an input too');
  rmSync(join(root, 'shared', 'economy', 'economy.ts'));
  assert.deepEqual(inputDigests(root, plan), base);
  // 只改一个 spec：只有它自己的 id 变，别的照旧
  put(A, 'test a changed\n');
  const one = inputDigests(root, plan);
  assert.equal(one.shared, base.shared);
  assert.notEqual(one.files[A], base.files[A]);
  assert.equal(one.files[B], base.files[B]);
  // 换行符不同（CRLF 检出 / LF 检出）不算内容不同：和快照提交是同一份内容
  put(A, 'test a\r\n');
  put('game-client/src/a.ts', 'export const a = 1;\r\n');
  assert.deepEqual(inputDigests(root, plan), base);
});

test('inputDigests: an added, modified, deleted or renamed input changes the digest, and committing the same content does not', (t) => {
  const { root, put } = repo(t);
  const plan = planOf(E2E([A, B, DV]), DV_PLAN);
  const digest = () => inputDigests(root, plan);
  const base = digest();
  // 新增（未跟踪）
  put('game-client/src/new.ts', 'export const n = 1;\n');
  const added = digest();
  assert.notEqual(added.shared, base.shared);
  commitAll(root, 'add');
  assert.equal(digest().shared, added.shared, 'the digest follows content, not whether it is committed');
  // 修改
  put('game-client/src/new.ts', 'export const n = 2;\n');
  const modified = digest();
  assert.notEqual(modified.shared, added.shared);
  commitAll(root, 'modify');
  assert.equal(digest().shared, modified.shared);
  // 删除：工作区里删掉、还没提交时就算（v1 还按 HEAD 的内容算，摘要不变）
  rmSync(join(root, 'game-client/src/new.ts'));
  const deleted = digest();
  assert.notEqual(deleted.shared, modified.shared, 'deleting a game source file is a change of the e2e inputs');
  commitAll(root, 'delete');
  assert.equal(digest().shared, deleted.shared);
  // 改名（没暂存：旧文件删掉、新文件未跟踪）
  put('game-client/src/renamed.ts', 'export const a = 1;\n');
  rmSync(join(root, 'game-client/src/a.ts'));
  const renamed = digest();
  assert.notEqual(renamed.shared, deleted.shared, 'the path is part of the digest');
  commitAll(root, 'rename unstaged');
  assert.equal(digest().shared, renamed.shared);
  // 改名（git mv，已暂存）
  git(root, ['mv', 'game-client/src/renamed.ts', 'game-client/src/staged.ts']);
  const staged = digest();
  assert.notEqual(staged.shared, renamed.shared);
  commitAll(root, 'rename staged');
  assert.equal(digest().shared, staged.shared);
  // 改到输入范围之外（游戏源码 → 文档）：等于删了一个输入
  put('game-client/src/extra.ts', 'export const extra = 1;\n');
  commitAll(root, 'extra');
  const withExtra = digest();
  assert.notEqual(withExtra.shared, staged.shared);
  git(root, ['mv', 'game-client/src/extra.ts', 'docs/staged.md']);
  const outside = digest();
  assert.equal(outside.shared, staged.shared, 'the file is no longer an input, whatever it is called now');
  commitAll(root, 'rename outside');
  assert.equal(digest().shared, outside.shared);
  git(root, ['mv', 'docs/staged.md', 'game-client/src/back.ts']);
  const back = digest();
  assert.notEqual(back.shared, outside.shared);
  commitAll(root, 'rename back');
  assert.equal(digest().shared, back.shared);
  // 非输入的新增、删除、改名照旧不算
  put('game-client/tests/unit/y.test.ts', 'unit\n');
  git(root, ['mv', 'game-client/tests/unit/x.test.ts', 'game-client/tests/unit/z.test.ts']);
  rmSync(join(root, 'game-server/tests/api.test.ts'));
  assert.equal(digest().shared, back.shared);
  commitAll(root, 'tests only');
  assert.equal(digest().shared, back.shared);
});

test('inputDigests: the shard digest follows the selected cases, the selection key, the spec itself and the declared dependency fingerprint', (t) => {
  const { root, put } = repo(t);
  const plan = planOf(E2E([A, B, DV]), DV_PLAN);
  const base = inputDigests(root, plan);
  assert.deepEqual(expectedPhaseShards(plan.tests[0], plan.dynamicVisual).map((unit) => unit.shardIndex), [0, 1]);
  const withDynamic = (dynamicVisual) => inputDigests(root, { ...plan, dynamicVisual });
  const reselected = withDynamic({ ...DV_PLAN, selectionKey: 'sel-2' });
  assert.notEqual(reselected.shards[shard0], base.shards[shard0], 'the same shard index with another selection is another unit');
  assert.equal(reselected.shared, base.shared);
  const reshuffled = withDynamic(dynamicVisualOf([HASH[1], HASH[0]]));
  assert.equal(reshuffled.shards[shard0], base.shards[shard1], 'a shard is identified by its cases, not only by its index');
  // spec 自己改了：它的分片不再是同一个单元（v1 只比 case 和 selection key，spec 改了分片照旧复用）
  put(DV, 'test dv changed\n');
  const edited = inputDigests(root, plan);
  assert.notEqual(edited.shards[shard0], base.shards[shard0]);
  assert.notEqual(edited.shards[shard1], base.shards[shard1]);
  assert.equal(edited.shared, base.shared, 'the spec itself is not a shared input');
  put(DV, 'test dv\n');
  // 它声明的依赖换了内容（指纹变了）：也不是同一个分片
  const redep = withDynamic(dynamicVisualOf(HASH, { fingerprint: 'b'.repeat(64) }));
  assert.notEqual(redep.shards[shard0], base.shards[shard0]);
  assert.equal(redep.shared, base.shared);
});

// 上一轮：a 在本机过了；b 在测试服1 没过；dv 的两片都在测试服1 过了，采集已经拉回、合并进那一轮自己的目录（captureDir）
function earlierOf(inputs, { captureDir, ...overrides } = {}) {
  return {
    runId: 'run-earlier', status: 'failed', plan: { ...planOf(E2E([A, B, DV]), DV_PLAN) }, context: contextOf(), inputs,
    phases: [{
      id: 'game-e2e', status: 'failed', code: 1, files: [A, B, DV],
      runs: [{ machine: 'local', status: 'passed', durationMs: 5 }, { machine: '测试服1', status: 'failed', durationMs: 9, log: 'e2e.log' }],
      shards: [
        { file: DV, shardIndex: 0, status: 'passed', code: 0, machine: '测试服1', caseHashes: [HASH[0]], selectionKey: 'sel-1' },
        { file: DV, shardIndex: 1, status: 'passed', code: 0, machine: '测试服1', caseHashes: [HASH[1]], selectionKey: 'sel-1' },
      ],
      tests: [
        { id: 'a > 1', file: 'a.spec.ts', status: 'expected', machine: 'local' },
        { id: 'b > 1', file: 'b.spec.ts', status: 'unexpected', machine: '测试服1' },
        { id: 'dv > 0', file: 'dv.spec.ts', shardFile: DV, shardIndex: 0, status: 'expected', machine: '测试服1' },
        { id: 'dv > 1', file: 'dv.spec.ts', shardFile: DV, shardIndex: 1, status: 'expected', machine: '测试服1' },
      ],
    }],
    dynamicVisual: { specs: [{ specKey: 'dv', file: DV, machine: '测试服1', reviewStatus: 'capturePassed', caseCount: 2, caseHashes: [...HASH], dir: captureDir, artifactsRoot: dirname(captureDir) }] },
    ...overrides,
  };
}

/** 一轮的夹具：仓库（HEAD 干净）、计划、输入摘要、落盘的 dv 采集（在 <root>/reports/run-earlier/dynamic/dv） */
function world(t) {
  const { root, put } = repo(t);
  const directory = join(root, 'reports');
  const plan = planOf(E2E([A, B, DV]), DV_PLAN);
  captureIn(directory, 'run-earlier', 'dv', { cases: ['c0', 'c1'] });
  return { root, put, directory, plan, inputs: inputDigests(root, plan), captureDir: dirOf(directory, 'run-earlier', 'dv') };
}

// 采集还没拉回的样子：每台机器各一条，测试服上那条带着远端路径、本地的目录是暂存目录
const unpulled = () => ({ specs: [
  { specKey: 'dv', file: DV, machine: 'local', reviewStatus: 'capturePassed', caseCount: 1, caseHashes: [HASH[0]], dir: 'D:/old/run-earlier/dynamic/dv' },
  { specKey: 'dv', file: DV, machine: '测试服1', reviewStatus: 'capturePassed', caseCount: 1, caseHashes: [HASH[1]], dir: 'D:/old/run-earlier/.visual-pull/server-1/dv', remoteDir: 'D:/remote/run-earlier/dynamic/dv' },
] });

test('reusableUnits: only files and shards whose inputs are identical and that really passed last time are reused; dynamic visual shards go by file and need a capture that is still valid evidence', (t) => {
  const { root, put, directory, plan, inputs, captureDir } = world(t);
  const runDir = join(directory, 'run-earlier');
  const earlier = earlierOf(inputs, { captureDir });
  const units = reusableUnits(plan, earlier, inputs, { directory: runDir });
  // a 这个文件通过了；b 没过；dv 的两片都通过了、采集也合并好了：整个文件的分片一起复用
  assert.deepEqual([...units.keys()], ['game-e2e']);
  assert.deepEqual(units.get('game-e2e').files, [A]);
  assert.deepEqual(units.get('game-e2e').shards.map((shard) => [shard.file, shard.shardIndex, shard.caseHashes]), [[DV, 0, [HASH[0]]], [DV, 1, [HASH[1]]]]);
  assert.deepEqual([units.get('game-e2e').needsPull, units.get('game-e2e').invalid], [[], []]);
  assert.deepEqual([...units.get('game-e2e').machines].sort(), ['local', '测试服1'].sort());
  const shardUnits = (report, digests = inputs) => reusableUnits(plan, report, digests, { directory: runDir }).get('game-e2e');
  // b 的 spec 改过了：就算上一轮它通过了也不复用（这里它本来就没过）；a 的 spec 改过了：不复用
  assert.deepEqual(reusableUnits(plan, earlier, { ...inputs, files: { ...inputs.files, [A]: 'changed' } }, { directory }).get('game-e2e').files, []);
  // 共用的输入变了（游戏源码、helper……包括 shared/）：这一轮报告里的东西都不复用
  assert.equal(reusableUnits(plan, earlier, { ...inputs, shared: 'moved' }, { directory }).size, 0);
  put('shared/actor/appearance.ts', 'export const shared = 2;\n');
  assert.equal(reusableUnits(plan, earlier, inputDigests(root, plan), { directory }).size, 0, 'a change under shared/ invalidates every earlier result');
  put('shared/actor/appearance.ts', 'export const shared = 1;\n');
  // 意外跳过不算通过；没有逐条结果的文件也不复用
  const skipped = earlierOf(inputs, { captureDir });
  skipped.phases[0].tests[0].status = 'skipped';
  assert.deepEqual(shardUnits(skipped).files, []);
  const silent = earlierOf(inputs, { captureDir });
  silent.phases[0].tests = silent.phases[0].tests.filter((test) => test.file !== 'a.spec.ts');
  assert.deepEqual(shardUnits(silent).files, []);
  // 这个文件里有一片没过：整个文件的分片都重跑（同一个 spec 的 case 是几片合并成一份证据的，新旧混在一起对不上）
  const failed = earlierOf(inputs, { captureDir });
  failed.phases[0].shards[1].status = 'failed';
  assert.deepEqual(shardUnits(failed).shards, []);
  // dv 的 spec 自己改了（case 和 selection key 没变）：它的分片不再复用
  put(DV, 'test dv changed\n');
  const edited = inputDigests(root, plan);
  assert.deepEqual(shardUnits(earlier, edited).shards, [], 'the spec itself is part of a shard identity');
  assert.deepEqual(shardUnits(earlier, edited).files, [A], 'the ordinary file is untouched by it');
  put(DV, 'test dv\n');
  assert.deepEqual(inputDigests(root, plan), inputs);
  // 采集坏了：采集就是证据，不复用，也不用拉
  const broken = earlierOf(inputs, { captureDir, dynamicVisual: { specs: [{ specKey: 'dv', file: DV, machine: '测试服1', reviewStatus: 'unreadable', caseCount: 2, dir: captureDir }] } });
  assert.deepEqual([shardUnits(broken).shards, shardUnits(broken).needsPull], [[], []]);
  // 采集还在测试服上（没拉回）：分片不复用，点名要先 visual:review --pull；普通文件照常复用
  const remote = earlierOf(inputs, { captureDir, dynamicVisual: unpulled() });
  assert.deepEqual([shardUnits(remote).files, shardUnits(remote).shards, shardUnits(remote).needsPull], [[A], [], [DV]]);
  // 采集目录必须属于记录的来源运行，其他运行的目录不认。
  assert.deepEqual(reusableUnits(plan, earlier, inputs).get('game-e2e').shards.map((shard) => shard.shardIndex), [0, 1]);
  assert.deepEqual(reusableUnits(plan, earlier, inputs, { directory: 'D:/old/another-run' }).get('game-e2e').needsPull, [DV]);
  // 分片的 case 换了：不是同一个单元
  assert.deepEqual(shardUnits(earlier, { ...inputs, shards: { ...inputs.shards, [shard0]: 'other' } }).shards, []);
  // 同一片被两处都报了：不认
  const twice = earlierOf(inputs, { captureDir });
  twice.phases[0].shards.push({ ...twice.phases[0].shards[0], machine: 'local' });
  assert.deepEqual(shardUnits(twice).shards, []);

  // 报告里记着采集通过了，不等于它现在还是一份有效证据：真读目录核对（2026-12-19 T02）
  const say = (label, report) => {
    const unit = shardUnits(report);
    assert.deepEqual(unit.shards, [], label);
    assert.deepEqual(unit.needsPull, [], label + '：不用拉，也拉不回来');
    assert.equal(unit.invalid.length, 1, label);
    assert.equal(unit.invalid[0].file, DV);
    return unit.invalid[0].reason;
  };
  // 目录没了
  rmSync(captureDir, { recursive: true, force: true });
  assert.match(say('目录没了', earlier), /capture directory .* is missing/);
  const again = (cases, inputFingerprint) => {
    rmSync(captureDir, { recursive: true, force: true });
    captureIn(directory, 'run-earlier', 'dv', { cases, ...(inputFingerprint ? { inputFingerprint } : {}) });
  };
  again(['c0', 'c1']);
  // 清单坏了
  writeFileSync(join(captureDir, 'manifest.json'), '{ not json');
  assert.match(say('清单坏了', earlier), /not valid evidence/);
  again(['c0', 'c1']);
  // 产物被改过（帧文件的内容和清单里的哈希对不上）
  appendFileSync(join(captureDir, HASH[0], 'frames', '000.png'), 'x');
  assert.match(say('产物对不上', earlier), /not valid evidence/);
  // case 缺了：采集里只有一个 case，计划选了两个
  again(['c0']);
  assert.match(say('case 缺了', earlier), /has 1 case\(s\), the plan selected 2 \(1 missing\)/);
  // 输入不匹配：采集是按另一份依赖的指纹采的
  again(['c0', 'c1'], 'b'.repeat(64));
  assert.match(say('输入不匹配', earlier), /bound to input b{12} but the declared dependencies are now a{12}/);
  // 恢复成一份好采集：又可以复用
  again(['c0', 'c1']);
  assert.deepEqual(shardUnits(earlier).shards.map((shard) => shard.shardIndex), [0, 1]);
});

test('reuseMismatch: stale runs, mixed-environment runs, diagnostic runs and reports from another policy are not sources', (t) => {
  const { plan, inputs, captureDir } = world(t);
  const context = contextOf();
  assert.equal(reuseMismatch(plan, context, earlierOf(inputs, { captureDir })), null);
  // HEAD 动了、工作区变了、计划的文件清单变了：都不妨碍按内容复用
  assert.equal(reuseMismatch({ ...plan, headSha: 'new' }, context, earlierOf(inputs, { captureDir, plan: { policyVersion: 'p1', headSha: 'old' } })), null);
  assert.equal(reuseMismatch(plan, context, earlierOf(inputs, { captureDir, status: 'stale' })).key, 'status');
  assert.equal(reuseMismatch(plan, context, earlierOf(inputs, { captureDir, inputs: undefined })).key, 'inputs');
  // v1 的摘要不能直接拿来对
  assert.equal(reuseMismatch(plan, context, earlierOf({ ...inputs, policyVersion: LEGACY_INPUTS_POLICY }, { captureDir })).key, 'inputs');
  assert.equal(reuseMismatch(plan, context, earlierOf(inputs, { captureDir, plan: { policyVersion: 'p0' } })).key, 'policyVersion');
  assert.equal(reuseMismatch(plan, context, earlierOf(inputs, { captureDir, environmentMismatches: [{ field: 'browser' }] })).key, 'environmentMismatches');
  assert.equal(reuseMismatch(plan, context, earlierOf(inputs, { captureDir, diagnostic: true }), { diagnostic: false }).key, 'diagnostic');
  assert.equal(reuseMismatch(plan, context, earlierOf(inputs, { captureDir, context: contextOf({ tools: { node: 'v22.1.0' } }) })).key, 'environment');
  assert.equal(reuseMismatch(plan, context, earlierOf(inputs, { captureDir, context: contextOf({ environment: [['E2E_FAST_VOICE_PACK', 'other']] }) })).key, 'environment');
  // 系统 Chrome：各台机器版本不同也算同一类；换成 Playwright 锁定的浏览器就不算
  assert.equal(reuseMismatch(plan, context, earlierOf(inputs, { captureDir, context: withBrowser({ version: '150.0.0.0' }) })), null, 'system Chrome: another version is still the same class');
  assert.equal(reuseMismatch(plan, context, earlierOf(inputs, { captureDir, context: withBrowser({ mode: 'bundled' }) })).key, 'environment', 'the bundled Chromium is another class');
});

test('planReuse recovers a verified staged shard from a failed run after an unrelated selection change', (t) => {
  const { root, directory, plan, inputs, captureDir } = world(t);
  const report = earlierOf(inputs, { captureDir, finishedAt: new Date().toISOString() });
  report.phases[0].shards[1].status = 'failed';
  report.phases[0].shards[1].code = 1;
  report.phases[0].tests.at(-1).status = 'unexpected';
  const staged = join(directory, report.runId, '.visual-pull', 'server-1', 'dv');
  const source = makeCapture(staged, { runId: report.runId, head: '01234567', cases: [{ id: 'c0' }], inputFingerprint: FINGERPRINT });
  report.dynamicVisual.specs[0] = { ...report.dynamicVisual.specs[0], dir: staged, caseHashes: source.caseHashes };
  writeFileSync(join(directory, report.runId, 'report.json'), JSON.stringify(report));
  const changed = { ...plan, headSha: '9876543210'.repeat(4), dynamicVisual: { ...plan.dynamicVisual, selectionKey: 'sel-next' } };
  const result = planReuse({ root, plan: changed, context: contextOf(), directory });
  assert.equal(result.summary.files, 1);
  assert.equal(result.summary.shards, 1);
  assert.deepEqual(result.entries.flatMap((entry) => entry.shards ?? []).map((shard) => shard.shardIndex), [0]);
  const oldPart = result.parts.find(({ machine }) => machine === '测试服1');
  assert.equal(oldPart.report.phases[0].shards[0].selectionKey, 'sel-next');
  assert.deepEqual(oldPart.report.dynamicVisual.specs[0], {
    specKey: 'dv', file: DV, dir: staged, artifactsRoot: dirname(staged), machine: '测试服1',
    caseHashes: source.caseHashes, caseCount: 1, reviewStatus: 'reviewPending', shardIndexes: [0],
    partialReuse: true, merged: true, reused: report.runId,
  });
  appendFileSync(join(staged, HASH[0], 'frames', '000.png'), 'tampered');
  assert.equal(planReuse({ root, plan: changed, context: contextOf(), directory }).summary.shards, 0);
});

test('recovery uses a dead owner checkpoint and gives the final report priority', (t) => {
  const { directory, plan, inputs, captureDir } = world(t);
  const report = earlierOf(inputs, { captureDir, status: 'blocked', checkpoint: true });
  const dir = join(directory, report.runId);
  const writeCheckpoint = (owner) => writeFileSync(join(dir, 'checkpoint.json'), JSON.stringify({ ...report, owner }));
  writeCheckpoint({ host: hostname(), pid: process.pid });
  assert.deepEqual(findReuseSources(plan, contextOf(), directory), []);
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.equal(child.status, 0);
  writeCheckpoint({ host: hostname(), pid: child.pid });
  assert.equal(findReuseSources(plan, contextOf(), directory)[0].path, join(dir, 'checkpoint.json'));
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ ...report, status: 'stale' }));
  assert.deepEqual(findReuseSources(plan, contextOf(), directory), []);
});

test('planReuse: the run plan shrinks to what is left, the reused parts merge back into one complete report, and the visual gate survives', (t) => {
  const { root, directory, plan, inputs, captureDir } = world(t);
  const context = contextOf();
  // 上一轮之后 b.spec.ts 改过了（修它自己）；别的都没动。dv 的采集已经拉回、合并在那一轮自己的目录里
  const earlier = earlierOf({ ...inputs, files: { ...inputs.files, [B]: 'before-the-fix' } }, { captureDir });
  mkdirSync(join(directory, 'run-earlier'), { recursive: true });
  writeFileSync(join(directory, 'run-earlier', 'report.json'), JSON.stringify(earlier));
  mkdirSync(join(directory, 'run-stale'));
  writeFileSync(join(directory, 'run-stale', 'report.json'), JSON.stringify({ ...earlier, runId: 'run-stale', status: 'stale' }));
  mkdirSync(join(directory, 'run-now'));
  writeFileSync(join(directory, 'run-now', 'report.json'), JSON.stringify({ ...earlier, runId: 'run-now' }));

  const reuse = planReuse({ root, plan, context, directory, exclude: 'run-now' });
  assert.ok(reuse, 'something can be reused');
  const descriptor = (shardIndex) => ({ phase: 'game-e2e', file: DV, runnerId: DV, shardIndex, caseHashes: [HASH[shardIndex]], selectionKey: 'sel-1' });
  assert.equal(reuse.entries.length, 2, 'one entry per machine the reused results came from');
  assert.deepEqual(reuse.entries[0], { id: 'game-e2e', files: [A], machines: ['local'] });
  assert.equal(reuse.entries[1].machines[0], '测试服1');
  assert.deepEqual({ ...reuse.entries[1], machines: ['测试服1'] }, { id: 'game-e2e', shards: [descriptor(0), descriptor(1)], machines: ['测试服1'] });
  assert.deepEqual([reuse.summary.files, reuse.summary.shards], [1, 2]);
  assert.equal(reuse.summary.needsPull, undefined);
  assert.equal(reuse.summary.invalidCaptures, undefined);
  assert.equal(reuse.summary.unmigratable, undefined);
  assert.deepEqual(reuse.summary.sources.map(({ runId, status }) => [runId, status]), [['run-earlier', 'failed']], 'a failed run is still a source for the parts that passed');
  assert.equal(reuse.summary.sources[0].inputsMigrated, undefined, 'a v2 report is used as it is');
  // 工作计划：端到端只剩 b（普通文件）；被依赖的 game-build 留着；别的阶段照常
  const e2e = reuse.work.tests.find(({ id }) => id === 'game-e2e');
  assert.deepEqual([e2e.id, e2e.files, e2e.shards ?? []], ['game-e2e', [B], []]);
  assert.deepEqual(reuse.work.tests.map(({ id }) => id), ['game-e2e', 'game-build', 'game-unit']);
  assert.equal(reuse.work.tests[2].files, plan.tests[2].files);
  // 复用来的 parts：按机器分组、标着来源；复用的那一片连采集一起带着
  assert.deepEqual(reuse.parts.map(({ machine }) => machine), ['local', '测试服1']);
  assert.equal(reuse.parts[0].report.reused, 'run-earlier');
  assert.deepEqual(reuse.parts[0].report.phases[0].tests.map((test) => test.id), ['a > 1']);
  assert.deepEqual(reuse.parts[1].report.phases[0].shards.map((shard) => [shard.file, shard.shardIndex, shard.reused]), [[DV, 0, 'run-earlier'], [DV, 1, 'run-earlier']]);
  // 那一轮合并好的采集按文件只带一份：目录还是那一轮的，标着 reused（新报告引用它，不拷贝）
  assert.deepEqual(reuse.parts[1].report.dynamicVisual.specs.map((spec) => [spec.machine, spec.merged, spec.reused, spec.reviewStatus, spec.dir]),
    [['测试服1', true, 'run-earlier', 'capturePassed', captureDir]]);
  assert.equal(reuse.parts[0].report.dynamicVisual, undefined);
  // 和这一轮新跑的部分合成：覆盖完整、是通过；runs 里写明哪一段是复用来的
  const fresh = { machine: 'local', report: { context, phases: [{
    id: 'game-e2e', status: 'passed', code: 0, files: [B], unexpectedSkips: 0,
    tests: [{ id: 'b > 1', file: 'b.spec.ts', status: 'expected' }],
  }] } };
  // 这里只合成端到端这一个阶段（别的阶段这一轮照常新跑，不在上面的 fresh 里）
  const merged = mergeReports(planOf([E2E([A, B, DV])[0]], DV_PLAN), [fresh, ...reuse.parts]);
  assert.equal(merged.phases[0].status, 'passed');
  assert.equal(merged.statusCode, 0);
  assert.deepEqual(merged.phases[0].tests.map((test) => test.id).sort(), ['a > 1', 'b > 1', 'dv > 0', 'dv > 1'].sort());
  assert.deepEqual(merged.phases[0].runs.map(({ machine, reused }) => [machine, reused ?? null]), [['local', null], ['local', 'run-earlier'], ['测试服1', 'run-earlier']]);
  // 只差视觉签收的那种 blocked：复用以后这道门禁还在（采集状态被带过来了）
  const pending = planReuse({ root, plan, context, directory, exclude: 'run-now' });
  pending.parts[1].report.dynamicVisual.specs[0].reviewStatus = 'partial';
  assert.equal(aggregateVisualInspection(pending.parts.flatMap(({ report }) => report.dynamicVisual?.specs ?? [])), 'reviewPending');
  // 没有可复用的来源：返回 null，调用方照常完整跑
  assert.equal(planReuse({ root, plan: { ...plan, policyVersion: 'p2' }, context, directory, exclude: 'run-now' }), null);
  assert.deepEqual(findReuseSources(plan, context, directory, { exclude: 'run-now' }).map(({ report }) => report.runId), ['run-earlier']);
  // 那一轮的采集还没拉回：普通文件照常复用，dv 的分片都重跑，summary.needsPull 里点名
  writeFileSync(join(directory, 'run-earlier', 'report.json'), JSON.stringify({ ...earlier, dynamicVisual: unpulled() }));
  const notPulled = planReuse({ root, plan, context, directory, exclude: 'run-now' });
  assert.deepEqual(notPulled.summary.needsPull, [DV]);
  assert.deepEqual([notPulled.summary.files, notPulled.summary.shards], [1, 0]);
  const left = notPulled.work.tests.find(({ id }) => id === 'game-e2e');
  // 分片的文件 DV 和它的两片一起在工作计划里（分配靠 files 找到分片），普通文件只有 b
  assert.deepEqual([left.id, left.files, left.shards], ['game-e2e', [B, DV], [descriptor(0), descriptor(1)]]);
  assert.equal(notPulled.parts.length, 1, 'only the local part (file a) is reused');
  // 采集目录没了：分片照常跑，原因写在 summary.invalidCaptures 里
  rmSync(captureDir, { recursive: true, force: true });
  writeFileSync(join(directory, 'run-earlier', 'report.json'), JSON.stringify(earlier));
  const gone = planReuse({ root, plan, context, directory, exclude: 'run-now' });
  assert.deepEqual([gone.summary.files, gone.summary.shards], [1, 0]);
  assert.deepEqual(gone.summary.invalidCaptures, [{ file: DV, reason: `dv: the capture directory ${captureDir} is missing` }]);
  assert.equal(gone.summary.needsPull, undefined);
});

test('planReuse: when every e2e file and shard is reusable only the e2e phase leaves the work plan; several sources are merged', (t) => {
  const { root, directory, plan, inputs } = world(t);
  const context = contextOf();
  const allPass = earlierOf(inputs, { captureDir: dirOf(directory, 'run-earlier', 'dv') });
  Object.assign(allPass.phases[0], {
    status: 'passed', code: 0,
    shards: allPass.phases[0].shards.map((shard) => ({ ...shard, status: 'passed', code: 0 })),
    tests: allPass.phases[0].tests.map((test) => ({ ...test, status: 'expected' })),
  });
  // 两处各报了一部分：a 在本机过了，b 和两片在测试服1 过了；采集合并在这一轮自己的目录里
  const withCapture = (report, runId, finishedAt) => ({
    ...report, runId, finishedAt,
    dynamicVisual: { specs: [{ specKey: 'dv', file: DV, machine: '测试服1', reviewStatus: 'capturePassed', caseCount: 2, caseHashes: [...HASH], dir: dirOf(directory, runId, 'dv') }] },
  });
  captureIn(directory, 'run-a', 'dv', { cases: ['c0', 'c1'] });
  captureIn(directory, 'run-b', 'dv', { cases: ['c0', 'c1'] });
  mkdirSync(join(directory, 'run-a'), { recursive: true });
  writeFileSync(join(directory, 'run-a', 'report.json'), JSON.stringify(withCapture(allPass, 'run-a', '2026-12-17T00:00:00.000Z')));
  const reuse = planReuse({ root, plan, context, directory });
  assert.deepEqual(reuse.work.tests.map(({ id }) => id), ['game-build', 'game-unit'], 'no browser test is left to run; the build and the unit tests still run because they are cheap and part of the plan');
  assert.deepEqual([reuse.summary.files, reuse.summary.shards], [2, 2]);
  // 同一个文件不能被两处各复用一次：第二个来源里已经被拿走的不再拿
  mkdirSync(join(directory, 'run-b'), { recursive: true });
  writeFileSync(join(directory, 'run-b', 'report.json'), JSON.stringify(withCapture(allPass, 'run-b', '2026-12-18T00:00:00.000Z')));
  const twice = planReuse({ root, plan, context, directory });
  assert.deepEqual([twice.summary.files, twice.summary.shards], [2, 2]);
  assert.deepEqual(twice.summary.sources.map(({ runId }) => runId), ['run-b'], 'the newest source already covers everything');
  // 最新那一轮的采集还没拉回：文件从它复用，分片从更早、已经拉回的那一轮复用；都有人给，就不用点名
  writeFileSync(join(directory, 'run-b', 'report.json'), JSON.stringify({ ...withCapture(allPass, 'run-b', '2026-12-18T00:00:00.000Z'), dynamicVisual: unpulled() }));
  const mixed = planReuse({ root, plan, context, directory });
  assert.deepEqual([mixed.summary.files, mixed.summary.shards, mixed.summary.needsPull], [2, 2, undefined]);
  assert.deepEqual(mixed.summary.sources.map(({ runId, files, shards }) => [runId, files, shards]), [['run-b', 2, 0], ['run-a', 0, 2]]);
  assert.deepEqual(mixed.parts.flatMap(({ report }) => (report.dynamicVisual?.specs ?? []).map((spec) => spec.reused)), ['run-a'], 'the merged capture comes from the run whose shards were taken');
});

test('planReuse: a whole-file dynamic visual spec carries its merged capture (from the source where it is settled) and is not reused without a valid capture', (t) => {
  const { root } = repo(t);
  const directory = join(root, 'reports');
  captureIn(directory, 'run-7', 'dv', { cases: ['c0', 'c1'] });
  captureIn(directory, 'run-7', 'dvb', { cases: ['w0', 'w1', 'w2'] });
  const dynamicVisual = { ...DV_PLAN, runners: [...DV_PLAN.runners, { file: DVB, kind: 'e2e', runner: 'whole-file', scenarios: [], wholeFile: true, count: 0, cases: [] }] };
  const plan = planOf([{ id: 'game-e2e', kind: 'e2e', files: [A, B, DV, DVB] }, { id: 'game-build', kind: 'build' }], dynamicVisual);
  const context = contextOf();
  const inputs = inputDigests(root, plan);
  const passed = earlierOf(inputs, { captureDir: dirOf(directory, 'run-7', 'dv') });
  Object.assign(passed.phases[0], {
    status: 'passed', code: 0, files: [A, B, DV, DVB], runs: [{ machine: 'local', status: 'passed', durationMs: 5 }],
    shards: passed.phases[0].shards.map((shard) => ({ ...shard, status: 'passed', code: 0, machine: 'local' })),
    tests: [
      { id: 'a > 1', file: 'a.spec.ts', status: 'expected', machine: 'local' },
      { id: 'b > 1', file: 'b.spec.ts', status: 'expected', machine: 'local' },
      { id: 'dvb > 0', file: 'dvb.spec.ts', status: 'expected', machine: 'local' },
      { id: 'dv > 0', file: 'dv.spec.ts', shardFile: DV, shardIndex: 0, status: 'expected', machine: 'local' },
      { id: 'dv > 1', file: 'dv.spec.ts', shardFile: DV, shardIndex: 1, status: 'expected', machine: 'local' },
    ],
  });
  // 第七轮：整份选中的 dvb 走普通文件的路，它的采集合并好了也一起被认出来
  const run7 = {
    ...passed, runId: 'run-7', finishedAt: '2026-12-18T20:00:00.000Z',
    dynamicVisual: { specs: [
      { specKey: 'dv', file: DV, machine: 'local', reviewStatus: 'capturePassed', caseCount: 2, caseHashes: [...HASH], dir: dirOf(directory, 'run-7', 'dv') },
      { specKey: 'dvb', file: DVB, machine: 'local', reviewStatus: 'capturePassed', caseCount: 3, dir: dirOf(directory, 'run-7', 'dvb') },
    ] },
  };
  const seven = reusableUnits(plan, run7, inputs, { directory: join(directory, 'run-7') }).get('game-e2e');
  assert.deepEqual(seven.files, [A, B, DVB]);
  assert.equal(seven.captures.get(DVB)?.dir, dirOf(directory, 'run-7', 'dvb'));
  // 整份选中的 spec 在第七轮的报告里没有采集这一条：它的普通结果先算「能复用」，但要别的来源有一份核对过的采集才真的复用；
  // 那一轮自己的采集坏了 / 目录没了的，直接不算
  const noCapture = { ...run7, dynamicVisual: { specs: [run7.dynamicVisual.specs[0]] } };
  const provisional = reusableUnits(plan, noCapture, inputs, { directory: join(directory, 'run-7') }).get('game-e2e');
  assert.deepEqual(provisional.files, [A, B, DVB]);
  assert.deepEqual(provisional.unsettled, [DVB]);
  const brokenWhole = { ...run7, dynamicVisual: { specs: [run7.dynamicVisual.specs[0], { ...run7.dynamicVisual.specs[1], reviewStatus: 'failed' }] } };
  const refused = reusableUnits(plan, brokenWhole, inputs, { directory: join(directory, 'run-7') }).get('game-e2e');
  assert.deepEqual(refused.files, [A, B]);
  assert.deepEqual(refused.unsettled, []);
  assert.deepEqual(refused.invalid.map(({ file }) => file), [DVB]);
  mkdirSync(join(directory, 'run-7'), { recursive: true });
  writeFileSync(join(directory, 'run-7', 'report.json'), JSON.stringify(run7));
  // 第八轮：复用了 dvb 的普通结果和 dv 的分片，但报告里只带着分片的采集（目录指向第七轮），没有 dvb 的采集
  const run8 = {
    ...passed, runId: 'run-8', finishedAt: '2026-12-18T22:00:00.000Z',
    dynamicVisual: { specs: [{ specKey: 'dv', file: DV, machine: 'local', reviewStatus: 'capturePassed', caseCount: 2, caseHashes: [...HASH], dir: dirOf(directory, 'run-7', 'dv'), merged: true, reused: 'run-7' }] },
  };
  mkdirSync(join(directory, 'run-8'));
  writeFileSync(join(directory, 'run-8', 'report.json'), JSON.stringify(run8));
  // 来源按目录修改时间排（新的在前）：显式定好次序，不靠两次建目录的先后
  utimesSync(join(directory, 'run-7'), new Date('2026-12-18T20:00:00.000Z'), new Date('2026-12-18T20:00:00.000Z'));
  utimesSync(join(directory, 'run-8'), new Date('2026-12-18T22:00:00.000Z'), new Date('2026-12-18T22:00:00.000Z'));
  const reuse = planReuse({ root, plan, context, directory });
  assert.deepEqual(reuse.summary.sources.map(({ runId, files, shards }) => [runId, files, shards]), [['run-8', 3, 0], ['run-7', 0, 2]]);
  assert.deepEqual([reuse.summary.files, reuse.summary.shards, reuse.summary.needsPull], [3, 2, undefined]);
  assert.deepEqual(reuse.work.tests.map(({ id }) => id), ['game-build'], 'the two sources together cover every e2e file and shard');
  const specs = reuse.parts.flatMap(({ report }) => report.dynamicVisual?.specs ?? []).map((spec) => [spec.file, spec.reused, spec.merged, spec.dir]);
  assert.deepEqual(specs.sort(), [
    [DVB, 'run-7', true, dirOf(directory, 'run-7', 'dvb')],
    [DV, 'run-7', true, dirOf(directory, 'run-7', 'dv')],
  ].sort());
  // 那一份更早的采集没有了（第七轮过了回看的窗口）：第八轮带着 dvb 的普通结果也不复用——没有核对得了的采集就不算，这一轮照常跑
  const stale = new Date('2026-11-01T00:00:00.000Z');
  utimesSync(join(directory, 'run-7'), stale, stale);
  writeFileSync(join(directory, 'run-8', 'report.json'), JSON.stringify({ ...run8, dynamicVisual: { specs: [...run8.dynamicVisual.specs,
    { specKey: 'dvb', file: DVB, machine: 'local', reviewStatus: 'capturePassed', caseCount: 3, dir: dirOf(directory, 'run-7', 'dvb'), merged: true, reused: 'run-7' }] } }));
  const orphaned = planReuse({ root, plan, context, directory });
  const localEstimates = estimatePhases(orphaned.work.tests);
  assert.deepEqual([orphaned.summary.files, orphaned.summary.shards, orphaned.summary.needsPull], [2, 0, [DV]]);
  assert.deepEqual(orphaned.summary.invalidCaptures.map(({ file }) => file), [DVB]);
  assert.match(orphaned.summary.invalidCaptures[0].reason, /no source has a merged capture/);
  const e2eAgain = orphaned.work.tests.find(({ id }) => id === 'game-e2e');
  // 普通文件和分片都有要重跑的：分片的文件也要在工作计划的清单里，否则分配时这些分片没人跑
  assert.deepEqual([e2eAgain.id, e2eAgain.files, e2eAgain.shards.map((shard) => shard.shardIndex)], ['game-e2e', [DVB, DV], [0, 1]]);
  const assigned = assignPhases(orphaned.work.tests, { local: localEstimates, remote: localEstimates, remoteShare: 0.5, dynamicVisual: plan.dynamicVisual });
  assert.deepEqual([...assigned.runs.local, ...assigned.runs.remote].flatMap((run) => run.shards ?? []).map((shard) => shard.shardIndex).sort(), [0, 1], 'both shards are dispatched');
  assert.ok([...assigned.runs.local, ...assigned.runs.remote].flatMap((run) => run.files ?? []).includes(DVB), 'and so is the whole-file spec');
});

test('the evidence gate: a selected whole-file dynamic visual spec without a capture is not valid evidence (coverage and the full check)', (t) => {
  const { root } = repo(t);
  const directory = join(root, 'reports');
  const dynamicVisual = { ...DV_PLAN, runners: [...DV_PLAN.runners, { file: DVB, kind: 'e2e', runner: 'whole-file', scenarios: [], wholeFile: true, count: 0, cases: [] }] };
  const plan = planOf([{ id: 'game-e2e', kind: 'e2e', files: [DVB, DV] }], dynamicVisual);
  const capture = captureIn(directory, 'run-x', 'dvb', { cases: ['w0'] });
  const dvCapture = captureIn(directory, 'run-x', 'dv', { cases: ['c0', 'c1'] });
  const entry = (file, key, caseHashes) => ({ specKey: key, file, machine: 'local', reviewStatus: 'capturePassed', caseHashes, dir: dirOf(directory, 'run-x', key) });
  // 整份文件的 spec 在计划的端到端清单里就是被选中了：没有采集不行（以前只认按 case 选中的）
  const none = dynamicVisualCoverageProblems(plan, []);
  assert.equal(none.length, 2);
  assert.match(none.join('\n'), new RegExp(`dynamic visual spec ${DVB} was selected \\(whole file\\) but the report has no capture for it`));
  assert.match(none.join('\n'), new RegExp(`dynamic visual spec ${DV} was selected \\(2 case\\(s\\)\\) but the report has no capture for it`));
  assert.ok(dynamicVisualEvidenceProblems(plan, { dynamicVisual: { specs: [] } }).some((line) => line.includes(`${DVB} was selected (whole file) but the report has no capture for it`)));
  // 只有 dv 的采集：dvb 还是没有
  assert.deepEqual(dynamicVisualCoverageProblems(plan, [entry(DV, 'dv', dvCapture.caseHashes)]), [none[1]]);
  // 采集里一个 case 都没有也不算
  assert.deepEqual(dynamicVisualCoverageProblems(plan, [entry(DV, 'dv', dvCapture.caseHashes), entry(DVB, 'dvb', [])]), [`${DVB}: the capture contains no case`]);
  // 按case 选中的缺 case / 多 case
  assert.deepEqual(dynamicVisualCoverageProblems(plan, [entry(DV, 'dv', [dvCapture.caseHashes[0]]), entry(DVB, 'dvb', capture.caseHashes)]),
    [`${DV}: 1 selected case(s) were never captured (${dvCapture.caseHashes[1].slice(0, 12)})`]);
  assert.deepEqual(dynamicVisualCoverageProblems(plan, [entry(DV, 'dv', [...dvCapture.caseHashes, 'f'.repeat(64)]), entry(DVB, 'dvb', capture.caseHashes)]),
    [`${DV}: 1 captured case(s) are not in this plan's selection (${'f'.repeat(12)})`]);
  // 齐全：覆盖没有问题；全量核对只剩「视觉审阅没签全」这一条（自动采集通过不等于审阅通过）
  assert.deepEqual(dynamicVisualCoverageProblems(plan, [entry(DV, 'dv', dvCapture.caseHashes), entry(DVB, 'dvb', capture.caseHashes)]), []);
  const full = dynamicVisualEvidenceProblems(plan, { dynamicVisual: { specs: [entry(DV, 'dv', dvCapture.caseHashes), entry(DVB, 'dvb', capture.caseHashes)] } });
  assert.equal(full.length, 2);
  assert.ok(full.every((line) => /visual review is reviewPending/.test(line)), full.join('\n'));
  // 没选中 dvb（不在计划的端到端清单里）：不要求它的采集
  const notSelected = { ...plan, tests: [{ id: 'game-e2e', kind: 'e2e', files: [DV] }] };
  assert.deepEqual(dynamicVisualCoverageProblems(notSelected, [entry(DV, 'dv', dvCapture.caseHashes)]), []);
  // 采集绑定的输入和这一趟声明的依赖不一样：不是这些输入的证据
  captureIn(directory, 'run-x', 'dv', { cases: ['c0', 'c1'], inputFingerprint: 'b'.repeat(64) });
  const rebound = dynamicVisualEvidenceProblems(plan, { dynamicVisual: { specs: [entry(DV, 'dv', dvCapture.caseHashes), entry(DVB, 'dvb', capture.caseHashes)] } });
  assert.ok(rebound.some((line) => /the capture was bound to input b{12} but this plan's declared dependencies are a{12}/.test(line)), rebound.join('\n'));
});

/** 一轮全过、采集齐全的报告（迁移用：把 inputs / plan.headSha / distributed 换成那一轮的） */
function passedReport(inputs, { captureDir, runId = 'run-v1', head, snapshot = null, finishedAt } = {}) {
  const report = earlierOf(inputs, { captureDir, runId, finishedAt, status: 'passed' });
  report.phases[0] = {
    ...report.phases[0], status: 'passed', code: 0,
    runs: [{ machine: 'local', status: 'passed', durationMs: 5 }],
    shards: report.phases[0].shards.map((shard) => ({ ...shard, status: 'passed', code: 0, machine: 'local' })),
    tests: report.phases[0].tests.map((test) => ({ ...test, status: 'expected', machine: 'local' })),
  };
  report.dynamicVisual.specs[0] = { ...report.dynamicVisual.specs[0], machine: 'local', caseHashes: [...HASH] };
  return { ...report, plan: { ...report.plan, headSha: head }, distributed: { mode: 'split', snapshot: !!snapshot, remoteHead: snapshot ?? head } };
}

test('migrateLegacyInputs: a v1 report is migrated only when replaying the legacy algorithm on the commit it ran reproduces the digest it recorded', (t) => {
  const { root, put } = repo(t);
  const directory = join(root, 'reports');
  const plan = planOf(E2E([A, B, DV]), DV_PLAN);
  captureIn(directory, 'run-v1', 'dv', { cases: ['c0', 'c1'] });
  const captureDir = dirOf(directory, 'run-v1', 'dv');
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  // 干净的一轮：各处跑的就是 HEAD。v1 的摘要 = 拿 HEAD 重放旧算法
  const legacy = legacyInputDigests(root, plan, { head, tree: head });
  assert.equal(legacy.policyVersion, LEGACY_INPUTS_POLICY);
  const report = passedReport(legacy, { captureDir, head });
  const migrated = migrateLegacyInputs(root, report);
  assert.ok(migrated.inputs, migrated.reason);
  assert.equal(migrated.tree, head);
  assert.equal(migrated.inputs.policyVersion, INPUTS_POLICY_VERSION);
  // v2 的摘要按那个提交重算，等于工作区就是那个提交时的摘要；各 spec 自己的内容 id 和 v1 一样（同一份内容）
  assert.deepEqual(migrated.inputs, inputDigests(root, plan, { revision: head, worktree: false }));
  assert.deepEqual(migrated.inputs.files, legacy.files);
  assert.notEqual(migrated.inputs.shards[shard0], legacy.shards[shard0], 'the shard digest now also covers the spec itself and the dependency fingerprint');
  assert.notEqual(migrated.inputs.shared, legacy.shared, 'the shared digest no longer swallows unit tests and now covers shared/');
  // 报告里记的摘要被改过一个字：证明不了那个提交就是那一轮跑的内容，不迁移
  for (const tamper of [
    (copy) => { copy.inputs.shared = '0'.repeat(64); },
    (copy) => { copy.inputs.files[A] = '0'.repeat(40); },
    (copy) => { copy.inputs.shards[shard0] = '0'.repeat(64); },
  ]) {
    const copy = passedReport(legacy, { captureDir, head });
    tamper(copy);
    const refused = migrateLegacyInputs(root, copy);
    assert.deepEqual([refused.inputs, refused.reason], [null, '按旧算法重放的摘要和报告里记的对不上，证明不了那个提交就是这一轮跑的内容']);
  }
  // 「各处跑的提交」换成另一个内容不同的提交：重放出来的摘要和报告里记的对不上
  put('game-client/src/a.ts', 'export const a = 2;\n');
  commitAll(root, 'other content');
  const other = git(root, ['rev-parse', 'HEAD']).trim();
  const swapped = migrateLegacyInputs(root, passedReport(legacy, { captureDir, head, snapshot: other }));
  assert.match(swapped.reason, /按旧算法重放的摘要和报告里记的对不上/);
  // 快照的一轮：报告里记的是快照提交（父提交是当时的 HEAD），按它重放、按它重算
  put('game-client/src/new.ts', 'export const n = 1;\n');
  const snap = snapshotCommit(root, 'run-snap');
  assert.equal(snap.dirty, true);
  const legacySnap = legacyInputDigests(root, plan, { head: other, tree: snap.sha });
  assert.notEqual(legacySnap.shared, legacy.shared);
  const snapshotReport = passedReport(legacySnap, { captureDir, head: other, snapshot: snap.sha });
  const migratedSnap = migrateLegacyInputs(root, snapshotReport);
  assert.ok(migratedSnap.inputs, migratedSnap.reason);
  assert.deepEqual(migratedSnap.inputs, inputDigests(root, plan, { revision: snap.sha, worktree: false }));
  assert.equal(migratedSnap.inputs.files[A], legacySnap.files[A]);
  // 快照的父提交不是报告里的 HEAD：对不上这一轮跑的内容
  const wrongParent = migrateLegacyInputs(root, passedReport(legacySnap, { captureDir, head, snapshot: snap.sha }));
  assert.match(wrongParent.reason, /快照提交 .* 的父提交不是报告里的 HEAD/);
  // 提交本机已经没有了（被 Git 回收）：重算不了
  const gone = migrateLegacyInputs(root, passedReport(legacySnap, { captureDir, head: other, snapshot: 'f'.repeat(40) }));
  assert.match(gone.reason, /提交 ffffffff 本机已经没有了/);
  // v1 的毛病在重放里原样留着，不然对不上当时记的摘要：工作区里删掉的文件 v1 还按 HEAD 算。
  // 迁移以后的 v2 摘要按快照提交算，看得出这个删除
  rmSync(join(root, 'game-client/src/new.ts'));
  rmSync(join(root, 'game-client/src/a.ts'));
  const snapDeleted = snapshotCommit(root, 'run-snap-deleted');
  const legacyDeleted = legacyInputDigests(root, plan, { head: other, tree: snapDeleted.sha });
  assert.equal(legacyDeleted.shared, legacyInputDigests(root, plan, { head: other, tree: other }).shared, 'the v1 digest does not see a deleted file');
  const v2Deleted = inputDigests(root, plan, { revision: snapDeleted.sha, worktree: false });
  assert.notEqual(v2Deleted.shared, inputDigests(root, plan, { revision: other, worktree: false }).shared, 'v2 does');
  const migratedDeleted = migrateLegacyInputs(root, passedReport(legacyDeleted, { captureDir, head: other, snapshot: snapDeleted.sha }));
  assert.ok(migratedDeleted.inputs, migratedDeleted.reason);
  assert.deepEqual(migratedDeleted.inputs, v2Deleted);
  snapDeleted.release();
  snap.release();
});

test('verifyDynamicCaptureFingerprint: proves exact equivalence for duplicate-entry and strict-superset spec dependency lists without ignoring real drift', async (t) => {
  const { root, put } = repo(t);
  const { visualInputFingerprint, buildCaseManifest } = await import('../../../game-client/tests/dynamic-visual/selection.mjs');
  const sharedDep = 'game-client/src/depA.ts';
  const extraDep = 'game-client/src/depExtra.ts';
  const prodFile = 'game-client/tests/dynamic-visual/scenarios/synthProd.ts';
  const dupLabFile = 'game-client/tests/dynamic-visual/scenarios/synthDupLab.ts';
  const dupSpec = 'game-client/tests/e2e/domains/home.dynamic-visual-dup.spec.ts';
  const supSpec = 'game-client/tests/e2e/domains/home.dynamic-visual-sup.spec.ts';
  const missingSpec = 'game-client/tests/e2e/domains/home.dynamic-visual-miss.spec.ts';

  put(sharedDep, 'export const depA = 1;\n');
  put(extraDep, 'export const depExtra = 1;\n');
  put(prodFile, `export const PROD_DEPS: readonly string[] = [\n  '${sharedDep}',\n  '${prodFile}',\n];\n`);
  // Root cause 1 (garments / pet-actions): spreads PROD_DEPS and lists prodFile a second time
  put(dupLabFile, `import { PROD_DEPS } from './synthProd.js';\nexport const LAB_DEPS: readonly string[] = [\n  ...PROD_DEPS,\n  '${prodFile}',\n  '${dupSpec}',\n];\n`);
  put(dupSpec, `import { LAB_DEPS } from '../../dynamic-visual/scenarios/synthDupLab.js';\nawait visualInputFingerprint(LAB_DEPS, repoRootOf());\n`);
  // Root cause 2 (pets): hardcoded array is a strict superset of manifest dependencies
  put(supSpec, `const SPEC_PATH = '${supSpec}';\nconst DEPENDENCIES: readonly string[] = [\n  '${sharedDep}',\n  '${prodFile}',\n  '${extraDep}',\n  SPEC_PATH,\n];\nawait visualInputFingerprint(DEPENDENCIES, repoRootOf());\n`);
  // Negative case: omits a manifest dependency
  put(missingSpec, `const DEPENDENCIES: readonly string[] = [\n  '${extraDep}',\n  '${missingSpec}',\n];\nawait visualInputFingerprint(DEPENDENCIES, repoRootOf());\n`);

  const sources = [prodFile, dupLabFile];
  const { manifest, problems: buildProblems } = buildCaseManifest({
    runners: [
      { runner: 'lab', kind: 'e2e', file: dupSpec, scenarios: ['s.dup'] },
      { runner: 'lab', kind: 'e2e', file: supSpec, scenarios: ['s.sup'] },
      { runner: 'lab', kind: 'e2e', file: missingSpec, scenarios: ['s.miss'] },
    ],
    entries: [
      { scenario: { id: 's.dup', domain: 'd', dependencies: [] }, case: { id: 'dup.1', dependencies: [sharedDep, prodFile, dupSpec], actionId: 'walk', subject: { kind: 'human', id: 'h' }, adapterId: 'a', assertionIds: [], view: {}, timeline: { kind: 'cycle', phases: 4 }, seed: 1 }, caseKey: 'k-dup-1' },
      { scenario: { id: 's.sup', domain: 'd', dependencies: [] }, case: { id: 'sup.1', dependencies: [sharedDep, prodFile, supSpec], actionId: 'walk', subject: { kind: 'animal', id: 'cat' }, adapterId: 'a', assertionIds: [], view: {}, timeline: { kind: 'cycle', phases: 4 }, seed: 2 }, caseKey: 'k-sup-1' },
      { scenario: { id: 's.miss', domain: 'd', dependencies: [] }, case: { id: 'miss.1', dependencies: [sharedDep, prodFile, missingSpec], actionId: 'walk', subject: { kind: 'animal', id: 'dog' }, adapterId: 'a', assertionIds: [], view: {}, timeline: { kind: 'cycle', phases: 4 }, seed: 3 }, caseKey: 'k-miss-1' },
    ],
    sources,
    read: (rel) => readFileSync(join(root, rel), 'utf8'),
    generator: 'reuse.test.mjs',
  });
  assert.deepEqual(buildProblems, []);
  put('game-client/tests/dynamic-visual/manifest.json', JSON.stringify(manifest));

  const caseIdsOf = (file) => manifest.cases.filter((c) => c.spec === file).map((c) => c.caseId);
  const dupRunner = { file: dupSpec, caseIds: caseIdsOf(dupSpec), inputFingerprint: visualInputFingerprint([sharedDep, prodFile, dupSpec], root) };
  const supRunner = { file: supSpec, caseIds: caseIdsOf(supSpec), inputFingerprint: visualInputFingerprint([sharedDep, prodFile, supSpec], root) };
  const missRunner = { file: missingSpec, caseIds: caseIdsOf(missingSpec), inputFingerprint: visualInputFingerprint([sharedDep, prodFile, missingSpec], root) };

  // Confirm static dependency expansion reproduces exact arrays (including duplicate)
  assert.deepEqual(resolveSpecDeclaredDependencies(root, dupSpec), [sharedDep, prodFile, prodFile, dupSpec]);
  assert.deepEqual(resolveSpecDeclaredDependencies(root, supSpec), [sharedDep, prodFile, extraDep, supSpec]);

  // Duplicate entry: plan fingerprint passes directly; non-deduped spec fingerprint passes via spec-duplicate-deps
  const dupCaptureFp = visualInputFingerprint([sharedDep, prodFile, prodFile, dupSpec], root);
  assert.notEqual(dupCaptureFp, dupRunner.inputFingerprint);
  assert.equal(verifyDynamicCaptureFingerprint(root, dupRunner, dupRunner.inputFingerprint).matchedBy, 'plan');
  const dupMatch = verifyDynamicCaptureFingerprint(root, dupRunner, dupCaptureFp);
  assert.equal(dupMatch.ok, true);
  assert.equal(dupMatch.matchedBy, 'spec-duplicate-deps');
  assert.deepEqual(dupMatch.duplicates, [prodFile]);

  // Strict superset: passes via spec-superset-deps
  const supCaptureFp = visualInputFingerprint([sharedDep, prodFile, extraDep, supSpec], root);
  assert.notEqual(supCaptureFp, supRunner.inputFingerprint);
  const supMatch = verifyDynamicCaptureFingerprint(root, supRunner, supCaptureFp);
  assert.equal(supMatch.ok, true);
  assert.equal(supMatch.matchedBy, 'spec-superset-deps');
  assert.deepEqual(supMatch.extraDeps, [extraDep]);

  // Negative: forged hash is rejected
  assert.equal(verifyDynamicCaptureFingerprint(root, dupRunner, '0'.repeat(64)).ok, false);
  // Negative: spec omitting a plan dependency is rejected
  const missCaptureFp = visualInputFingerprint([extraDep, missingSpec], root);
  const missRes = verifyDynamicCaptureFingerprint(root, missRunner, missCaptureFp);
  assert.equal(missRes.ok, false);
  assert.equal(missRes.reason, 'missing-plan-deps');
  // Negative: changing an extra file in the superset invalidates the capture fingerprint
  put(extraDep, 'export const depExtra = 2;\n');
  assert.equal(verifyDynamicCaptureFingerprint(root, supRunner, supCaptureFp).ok, false);
  // Negative: changing a shared dependency invalidates the duplicate-entry capture fingerprint
  put(sharedDep, 'export const depA = 2;\n');
  assert.equal(verifyDynamicCaptureFingerprint(root, dupRunner, dupCaptureFp).ok, false);
});

test('planReuse: a v1 report whose digest can be reproduced is used with recomputed inputs; one that cannot be proved is listed and nothing is taken from it', (t) => {
  const { root, put } = repo(t);
  const directory = join(root, 'reports');
  const plan = planOf(E2E([A, B, DV]), DV_PLAN);
  captureIn(directory, 'run-old', 'dv', { cases: ['c0', 'c1'] });
  const captureDir = dirOf(directory, 'run-old', 'dv');
  const context = contextOf();
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const legacy = legacyInputDigests(root, plan, { head, tree: head });
  const write = (runId, report) => {
    mkdirSync(join(directory, runId), { recursive: true });
    writeFileSync(join(directory, runId, 'report.json'), JSON.stringify(report));
  };
  // 能证明的一轮：按 HEAD 重放的 v1 摘要和报告里记的一样 → 迁移，结果按内容复用
  write('run-old', passedReport(legacy, { captureDir, runId: 'run-old', head, finishedAt: '2026-12-18T10:00:00.000Z' }));
  const reuse = planReuse({ root, plan, context, directory });
  assert.deepEqual([reuse.summary.files, reuse.summary.shards], [2, 2]);
  assert.deepEqual(reuse.summary.sources.map(({ runId, inputsMigrated }) => [runId, inputsMigrated?.from, inputsMigrated?.tree]), [['run-old', LEGACY_INPUTS_POLICY, head]]);
  assert.equal(reuse.summary.unmigratable, undefined);
  assert.deepEqual(reuse.parts[0].report.phases[0].tests.map((test) => test.id), ['a > 1', 'b > 1', 'dv > 0', 'dv > 1']);
  // 工作区此后改了游戏源码：迁移过来的摘要和现在的不一样，照常不复用（不是无脑沿用旧结果）
  put('game-client/src/a.ts', 'export const a = 3;\n');
  assert.equal(planReuse({ root, plan, context, directory }), null);
  put('game-client/src/a.ts', 'export const a = 1;\n');
  // 证明不了的一轮：摘要被改过。不复用它的任何东西，报告的 summary.unmigratable 里点名
  const tampered = passedReport(legacy, { captureDir, runId: 'run-tampered', head, finishedAt: '2026-12-18T11:00:00.000Z' });
  tampered.inputs.shared = '0'.repeat(64);
  write('run-tampered', tampered);
  utimesSync(join(directory, 'run-old'), new Date('2026-12-18T10:00:00.000Z'), new Date('2026-12-18T10:00:00.000Z'));
  utimesSync(join(directory, 'run-tampered'), new Date('2026-12-18T11:00:00.000Z'), new Date('2026-12-18T11:00:00.000Z'));
  const mixed = planReuse({ root, plan, context, directory });
  assert.deepEqual(mixed.summary.sources.map(({ runId }) => runId), ['run-old']);
  assert.equal(mixed.summary.unmigratable.length, 1);
  assert.equal(mixed.summary.unmigratable[0].runId, 'run-tampered');
  assert.match(mixed.summary.unmigratable[0].message, /迁移不了：按旧算法重放的摘要和报告里记的对不上/);
  // 只剩证明不了的那一轮：没有东西可复用，但把它点名出来（不返回 null）；工作计划照常是全部
  rmSync(join(directory, 'run-old'), { recursive: true, force: true });
  const onlyBad = planReuse({ root, plan, context, directory });
  assert.deepEqual([onlyBad.entries.length, onlyBad.parts.length, onlyBad.summary.files, onlyBad.summary.shards], [0, 0, 0, 0]);
  assert.deepEqual(onlyBad.work.tests.map(({ id }) => id), plan.tests.map(({ id }) => id));
  assert.equal(onlyBad.summary.unmigratable[0].runId, 'run-tampered');
  // 不给 root（只读报告目录的调用方）：v1 的报告一律不当来源
  assert.deepEqual(findReuseSources(plan, context, directory).map(({ report }) => report.runId), []);
  assert.equal(findReuseSources(plan, context, directory, { root }).length, 0);
});
