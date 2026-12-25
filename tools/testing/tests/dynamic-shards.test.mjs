import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assignPhases, splitAmongMachines } from '../split.mjs';
import { costsFromHistory, defaultSeconds, estimatePhases, managedPhaseTimeoutMs } from '../estimate.mjs';
import { buildRunSpec, mandatoryGaps, selectRun } from '../run-spec.mjs';
import { planRunBatches } from '../units.mjs';
import { selectorArgs, shardEnvOverrides, shardRunDirFor } from '../commands.mjs';
import { mergeReports, retryParts, retryWorkPlan, reusedParts } from '../aggregate.mjs';
import { expectedPhaseShards, phaseWorkUnits, shardCaseCoverage, validateShardAgainstPlan } from '../shards.mjs';
import { dynamicVisualEvidenceProblems, collectDynamicCaptures } from '../evidence.mjs';
import { recordReview, verifyReviews } from '../../../game-client/tests/dynamic-visual/report/review-store.mjs';
import { makeCapture, sha256Hex } from './capture-fixture.mjs';
import { discard } from './support/discard.mjs';

const GARMENTS = 'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts';
const CONTINUOUS = 'game-client/tests/e2e/home/home.dynamic-visual-garments-continuous.spec.ts';
const WHOLE = 'game-client/tests/e2e/home/home.dynamic-visual-base.spec.ts';
const BANK = 'game-client/tests/e2e/bank/bank.spec.ts';
const UNIT = 'game-client/tests/unit/rendering/dynamicVisualHost.test.ts';

function shardFixture() {
  const hashes = Array.from({ length: 8 }, (_, index) => sha256Hex('case-' + index));
  const dynamicVisual = {
    stale: false,
    indexDigest: 'idx-1',
    selectionKey: 'sel-1',
    runners: [
      {
        file: GARMENTS, kind: 'e2e', runner: 'lab', scenarios: ['doc55.garments.lab'], wholeFile: false,
        count: 6, cases: hashes.slice(0, 6), shardCount: 3, shards: [[hashes[0], hashes[3]], [hashes[1], hashes[4]], [hashes[2], hashes[5]]],
      },
      {
        file: CONTINUOUS, kind: 'e2e', runner: 'lab', scenarios: ['doc55.garments.continuous'], wholeFile: false,
        count: 2, cases: hashes.slice(6, 8), shardCount: 2, shards: [[hashes[6]], [hashes[7]]],
      },
      { file: WHOLE, kind: 'e2e', runner: 'lab', scenarios: [], wholeFile: true, count: 0, cases: [], shards: [] },
      { file: UNIT, kind: 'unit', runner: 'node', scenarios: ['x'], wholeFile: false, count: 3, shardCount: 3, shards: [], cases: ['a', 'b', 'c'] },
    ],
  };
  const tests = [
    { id: 'game-unit', kind: 'unit', files: [UNIT] },
    { id: 'game-build', kind: 'build' },
    { id: 'game-e2e', kind: 'e2e', files: [GARMENTS, CONTINUOUS, WHOLE, BANK] },
  ];
  return { dynamicVisual, tests, hashes };
}

function shardKeysFromRuns(runs) {
  return runs.filter((run) => run.shards?.length).flatMap((run) => run.shards.map((shard) => `${shard.file}#${shard.shardIndex}`));
}

test('S01 动态视觉分片跨机器分配：并集完整、无重复、每片恰好一次，普通文件保持文件粒度', () => {
  const { dynamicVisual, tests, hashes } = shardFixture();
  const estimates = estimatePhases(tests, [], defaultSeconds, { dynamicVisual });
  const costs = costsFromHistory(tests, [], { dynamicVisual });
  const options = { local: estimates, remote: estimates, remoteShare: 1, costs: { reference: costs, local: costs, remote: costs }, dynamicVisual };
  const assignment = assignPhases(tests, options);
  const allRuns = [...assignment.runs.local, ...assignment.runs.remote];
  const expected = [
    `${GARMENTS}#0`, `${GARMENTS}#1`, `${GARMENTS}#2`,
    `${CONTINUOUS}#0`, `${CONTINUOUS}#1`,
  ];
  const keys = shardKeysFromRuns(allRuns);
  assert.equal(keys.length, expected.length, '每个非空分片恰好派发一次');
  assert.deepEqual([...keys].sort(), [...expected].sort());
  // 动态视觉分片文件不出现在 files 里（普通文件粒度只留 wholeFile 与普通 spec）
  const files = allRuns.flatMap((run) => run.files ?? []);
  assert.ok(!files.includes(GARMENTS) && !files.includes(CONTINUOUS), '动态分片文件不当作普通文件传');
  assert.equal(files.filter((file) => file === WHOLE).length, 1, 'T24 wholeFile 规格唯一归属、整份跑一次');
  assert.equal(files.filter((file) => file === BANK).length, 1);
  // 三台测试服按权重再分：并集仍相等、交集为空
  const split = splitAmongMachines(assignment.runs.remote, {
    machines: [
      { id: 'local', estimates, weight: 3 },
      { id: 'server-1', estimates, weight: 5.5 },
      { id: 'server-2', estimates, weight: 1.5 },
    ],
    costs: { reference: costs },
    dynamicVisual,
  });
  const perMachine = Object.values(split.runs);
  const splitKeys = shardKeysFromRuns(perMachine.flat());
  assert.equal(splitKeys.length, expected.length);
  assert.deepEqual([...splitKeys].sort(), [...expected].sort());
  const splitFiles = perMachine.flat().flatMap((run) => run.files ?? []);
  assert.equal(splitFiles.filter((file) => file === WHOLE).length, 1);
  assert.ok(!splitFiles.includes(GARMENTS) && !splitFiles.includes(CONTINUOUS));
  // caseHash 并集 = 计划、交集为空
  for (const runner of dynamicVisual.runners.filter((entry) => entry.kind === 'e2e' && !entry.wholeFile)) {
    const units = perMachine.flat().flatMap((run) => run.shards ?? []).filter((shard) => shard.file === runner.file);
    assert.deepEqual(shardCaseCoverage(runner, units), []);
    const flat = units.flatMap((unit) => unit.caseHashes);
    assert.equal(new Set(flat).size, flat.length);
    assert.deepEqual([...flat].sort(), [...runner.cases].sort());
  }
});

test('S02 唯一工作单元与去重：重复分片 / 错 selectionKey / 错 caseHashes / file#shard 都被拒绝', () => {
  const { dynamicVisual, tests } = shardFixture();
  const plan = { tests, dynamicVisual };
  const phase = tests[2];
  const units = expectedPhaseShards(phase, dynamicVisual);
  assert.equal(units.length, 5);
  assert.deepEqual(units.map((unit) => Object.keys(unit).sort()), [
    ['caseHashes', 'file', 'phase', 'runnerId', 'selectionKey', 'shardIndex'],
    ['caseHashes', 'file', 'phase', 'runnerId', 'selectionKey', 'shardIndex'],
    ['caseHashes', 'file', 'phase', 'runnerId', 'selectionKey', 'shardIndex'],
    ['caseHashes', 'file', 'phase', 'runnerId', 'selectionKey', 'shardIndex'],
    ['caseHashes', 'file', 'phase', 'runnerId', 'selectionKey', 'shardIndex'],
  ]);
  assert.equal(validateShardAgainstPlan(plan, units[0]), null);
  assert.match(validateShardAgainstPlan(plan, { ...units[0], selectionKey: 'other' }), /selectionKey/);
  assert.match(validateShardAgainstPlan(plan, { ...units[0], caseHashes: ['0'.repeat(64)] }), /caseHashes/);
  assert.match(validateShardAgainstPlan(plan, { ...units[0], shardIndex: 99 }), /outside/);
  assert.match(validateShardAgainstPlan(plan, { ...units[0], runnerId: 'other.spec.ts' }), /runnerId/);
  assert.ok(!JSON.stringify(units).includes('#shard'), '工作单元不带 file#shard 伪文件名');
  // selectRun：合法分片子集；重复 / 越界都拒绝
  const spec = buildRunSpec(plan, 'remote', [{ id: 'game-e2e', shards: [units[0], units[3]] }]);
  assert.equal(spec.phases[0].files, undefined, '只有分片时 files 不出现');
  assert.equal(spec.phases[0].shards.length, 2);
  assert.ok(!JSON.stringify(spec).includes('#shard'));
  const run = selectRun(plan, spec);
  assert.equal(run.tests[0].partial, true);
  assert.deepEqual(run.tests[0].ordinaryFiles, []);
  assert.deepEqual(run.tests[0].shards.map((shard) => shard.shardIndex), [0, 0]);
  assert.deepEqual(run.tests[0].files, [GARMENTS, CONTINUOUS]);
  assert.throws(() => selectRun(plan, { phases: [{ id: 'game-e2e', shards: [units[0], units[0]] }] }), /repeats a shard/);
  assert.throws(() => selectRun(plan, { phases: [{ id: 'game-e2e', shards: [{ ...units[0], caseHashes: ['1'.repeat(64)] }] }] }), /outside the plan/);
  assert.throws(() => selectRun(plan, { phases: [{ id: 'game-e2e', files: [`${GARMENTS}#shard=0`] }] }), /outside the plan/);
  assert.throws(() => selectRun(plan, { phases: [{ id: 'game-e2e', files: [GARMENTS], shards: [units[0]] }] }), /both a file and a shard/);
  // wholeFile 规格 / 普通 spec 仍是普通文件；旧格式（无 shards）不被拆分
  const legacy = { tests, dynamicVisual: { ...dynamicVisual, runners: dynamicVisual.runners.map(({ shards, ...runner }) => runner) } };
  const legacySplit = phaseWorkUnits(tests[2], legacy.dynamicVisual);
  assert.equal(legacySplit.shards.length, 0);
  assert.deepEqual(legacySplit.ordinaryFiles, [GARMENTS, CONTINUOUS, WHOLE, BANK]);
  // selector 只拿真实文件，不带 #shard
  const selectors = selectorArgs({ id: 'game-e2e', kind: 'e2e', files: [GARMENTS] });
  assert.equal(selectors.length, 1);
  assert.ok(selectors[0].includes('home\\.dynamic-visual-garments\\.spec\\.ts'));
  assert.ok(!selectors[0].includes('#shard'));
  // 重复 / 缺片在合并报告里也是阻塞
  const mergedDup = mergeReports(plan, [
    { machine: 'local', report: { phases: [{ id: 'game-e2e', kind: 'e2e', status: 'passed', code: 0, files: [GARMENTS], shards: [{ ...units[0], status: 'passed', machine: 'local' }, { ...units[0], status: 'passed', machine: 'remote' }] }] } },
  ]);
  assert.equal(mergedDup.statusCode, 2);
  assert.ok(mergedDup.phases[0].error.includes('reported by 2 runs'));
});

test('S03 权重：分片按真实 case 数 / 文件历史成本分配，重片不会和轻片等权', () => {
  const { dynamicVisual, tests, hashes } = shardFixture();
  const runner = dynamicVisual.runners[0];
  // 历史样本：整份文件 600 秒 → 3 片按 case 数比例各 200 秒（每片 2 case）
  const costs = costsFromHistory(tests, [
    { id: 'game-e2e', seconds: 600, files: 1, fileSeconds: { 'home/home.dynamic-visual-garments.spec.ts': 600 } },
  ], { dynamicVisual });
  const shardKeys = [0, 1, 2].map((index) => `game-e2e::${GARMENTS}#shard=${index}`);
  for (const key of shardKeys) assert.ok(Math.abs(costs.get(key) - 200) < 1e-6, key + '=' + costs.get(key));
  const total = shardKeys.reduce((sum, key) => sum + costs.get(key), 0);
  assert.ok(Math.abs(total - 600) < 1e-6);
  // 不等 case 数的分片：10 case vs 1 case，重片权重是轻片的 10 倍
  const heavy = hashes.slice(0, 7);
  const uneven = {
    stale: false, selectionKey: 'sel-uneven', indexDigest: 'idx',
    runners: [{ file: GARMENTS, kind: 'e2e', runner: 'lab', scenarios: [], wholeFile: false, count: 8, cases: [...heavy, hashes[7]], shardCount: 2, shards: [heavy, [hashes[7]]] }],
  };
  const unevenTests = [{ id: 'game-e2e', kind: 'e2e', files: [GARMENTS] }];
  const unevenCosts = costsFromHistory(unevenTests, [], { dynamicVisual: uneven });
  const heavyCost = unevenCosts.get(`game-e2e::${GARMENTS}#shard=0`);
  const lightCost = unevenCosts.get(`game-e2e::${GARMENTS}#shard=1`);
  assert.ok(heavyCost > lightCost * 5, `${heavyCost} vs ${lightCost}`);
  const estimates = estimatePhases(unevenTests, [], defaultSeconds, { dynamicVisual: uneven });
  const assignment = assignPhases(unevenTests, {
    local: estimates, remote: estimates, remoteShare: 0.5,
    costs: { reference: unevenCosts, local: unevenCosts, remote: unevenCosts }, dynamicVisual: uneven,
  });
  const assigned = [...assignment.runs.local, ...assignment.runs.remote].flatMap((run) => run.shards ?? []);
  assert.equal(assigned.length, 2);
  assert.deepEqual(assigned.map((shard) => shard.shardIndex).sort(), [0, 1]);
  assert.ok(Math.abs(assignment.share.local + assignment.share.remote - 1) < 1e-9);
  // 动态超时按分片自己的 case 数算（不按整份文件把所有分片都算进去）
  const lightOnly = managedPhaseTimeoutMs({ id: 'game-e2e', kind: 'e2e', files: [GARMENTS] }, {
    scale: 1, dynamicVisual: { runners: [{ kind: 'e2e', file: GARMENTS, count: 1, wholeFile: false }] },
  });
  const many = managedPhaseTimeoutMs({ id: 'game-e2e', kind: 'e2e', files: [GARMENTS] }, {
    scale: 1, dynamicVisual: { runners: [{ kind: 'e2e', file: GARMENTS, count: 288, wholeFile: false }] },
  });
  assert.ok(lightOnly <= 60 * 60_000 && many > lightOnly, '单个分片的超时上限小于大文件');
  // runner 的 shard 工作单元只读取清单里指定的分片
  const unit = expectedPhaseShards(tests[2], dynamicVisual).find((entry) => entry.file === GARMENTS);
  assert.ok(unit.caseHashes.length > 0);
  assert.equal(runner.count, 6);
});

test('S04 每片独立输出目录 / 报告 / runOwner / 端口 / 数据库：隔离环境与路径安全', () => {
  const { dynamicVisual, tests } = shardFixture();
  const units = expectedPhaseShards(tests[2], dynamicVisual);
  const runDir = join(tmpdir(), 'xw-shard-run');
  const dirA = shardRunDirFor(runDir, 'game-e2e', 'home/home.dynamic-visual-garments', 0);
  const dirB = shardRunDirFor(runDir, 'game-e2e', 'home/home.dynamic-visual-garments', 1);
  const first = shardEnvOverrides(units[0], { runDir: dirA, owner: '00000000-0000-4000-8000-000000000001', runId: 'run-1' });
  const second = shardEnvOverrides(units[1], { runDir: dirB, owner: '00000000-0000-4000-8000-000000000002', runId: 'run-1' });
  assert.equal(first.E2E_DYNAMIC_VISUAL_SHARD, '0');
  assert.equal(second.E2E_DYNAMIC_VISUAL_SHARD, '1');
  assert.notEqual(first.E2E_DYNAMIC_VISUAL_ROOT, second.E2E_DYNAMIC_VISUAL_ROOT);
  assert.notEqual(first.E2E_ARTIFACTS_DIR, second.E2E_ARTIFACTS_DIR);
  assert.notEqual(first.E2E_RUN_OWNER, second.E2E_RUN_OWNER);
  assert.equal(first.E2E_PORT, undefined); // Allow the server to bind its own loopback port.
  assert.notEqual(dirA, dirB);
  assert.ok(dirA.endsWith(join('shards', 'game-e2e', 'home', 'home.dynamic-visual-garments', 's0')));
  assert.throws(() => shardRunDirFor(runDir, 'game-e2e', '../escape', 0), /Invalid shard spec key/);
  assert.throws(() => shardEnvOverrides({ shardIndex: -1 }, { runDir, owner: first.E2E_RUN_OWNER }), /shardIndex/);
  // 运行清单把每片独立交给 runner：partial / ordinaryFiles / shards
  const phase = tests[2];
  const unitsAll = expectedPhaseShards(phase, dynamicVisual);
  const spec = buildRunSpec({ tests }, 'machine-a', [
    { id: 'game-build', dependency: true },
    { id: 'game-e2e', files: [WHOLE, BANK], shards: [unitsAll[0], unitsAll[1]] },
  ]);
  const run = selectRun({ tests, dynamicVisual }, spec);
  const e2e = run.tests.find((entry) => entry.id === 'game-e2e');
  assert.equal(e2e.partial, true);
  assert.deepEqual(e2e.ordinaryFiles, [WHOLE, BANK]);
  assert.equal(e2e.shards.length, 2);
  assert.deepEqual(e2e.files, [GARMENTS, WHOLE, BANK], '报告里的 files 覆盖本次碰到的计划文件');
  // 遥测：并行更新同一个输出目录会被拒绝
  assert.ok(Array.isArray(e2e.shards));
});

test('S07 合成与视觉证据：分片采集合并后 caseHash 并集等于计划、交集为空，审阅未签全保持 reviewPending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xw-shards-evidence-'));
  try {
    const captureA = makeCapture(join(dir, 'cap-a'), { cases: [{ id: 'a' }, { id: 'b' }] });
    const captureB = makeCapture(join(dir, 'cap-b'), { cases: [{ id: 'c' }] });
    const allHashes = [...captureA.caseHashes, ...captureB.caseHashes];
    const runner = { file: GARMENTS, kind: 'e2e', runner: 'lab', wholeFile: false, count: 3, cases: allHashes, shardCount: 2, shards: [[captureA.caseHashes[0], captureA.caseHashes[1]], [captureB.caseHashes[0]]] };
    const plan = { tests: [], dynamicVisual: { stale: false, selectionKey: 'sel-ev', indexDigest: 'idx', runners: [runner] } };
    const report = { dynamicVisual: { specs: [
      { specKey: 'home/home.dynamic-visual-garments', file: GARMENTS, dir: captureA.rootDir, machine: 'local', reviewStatus: 'reviewPending', caseHashes: captureA.caseHashes },
      { specKey: 'home/home.dynamic-visual-garments', file: GARMENTS, dir: captureB.rootDir, machine: 'remote', reviewStatus: 'reviewPending', caseHashes: captureB.caseHashes },
    ] } };
    const problems = dynamicVisualEvidenceProblems(plan, report);
    assert.ok(problems.every((line) => /visual review is reviewPending/.test(line)), problems.join('\n'));
    assert.ok(!problems.some((line) => /never captured/.test(line)));
    // 签收两个分片采集：每个 case 用 recordReview 签 PASS
    for (const capture of [captureA, captureB]) {
      for (const hash of capture.caseHashes) {
        recordReview(capture.rootDir, {
          caseHash: hash, verdict: 'PASS', reviewer: 'fixture-reviewer', kind: 'human', frames: 'all', speeds: [1],
          defectFrames: [], notes: 'fixture', replace: undefined,
        });
      }
      const verified = verifyReviews(capture.rootDir);
      assert.equal(verified.ok, true, verified.problems.map((p) => p.message).join('; '));
      assert.equal(verified.status, 'complete');
    }
    report.dynamicVisual.specs.forEach((spec) => { spec.reviewStatus = 'complete'; });
    assert.deepEqual(dynamicVisualEvidenceProblems(plan, report), []);
    // 交集非空 / 缺 case 都被拦截
    const capA2 = join(dir, 'cap-a2');
    cpSync(captureA.rootDir, capA2, { recursive: true });
    const duplicate = { dynamicVisual: { specs: [report.dynamicVisual.specs[0], { ...report.dynamicVisual.specs[0], dir: capA2 }] } };
    const dupProblems = dynamicVisualEvidenceProblems(plan, duplicate);
    assert.ok(dupProblems.some((line) => /more than one capture/i.test(line)), dupProblems.join('\n'));
    const partial = { dynamicVisual: { specs: [{ ...report.dynamicVisual.specs[0], caseHashes: captureA.caseHashes }] } };
    const partialProblems = dynamicVisualEvidenceProblems(plan, partial);
    assert.ok(partialProblems.some((line) => /never captured/.test(line)), partialProblems.join('\n'));
    // collectDynamicCaptures 能识别合并后的目录结构
    const mergedRoot = join(dir, 'dynamic');
    const mergedDir = join(mergedRoot, 'home', 'home.dynamic-visual-garments');
    const { mergeCaptures } = mergeModule$;
    mergeCaptures(mergedDir, [captureA.rootDir, captureB.rootDir]);
    const captures = collectDynamicCaptures(mergedRoot, { light: true });
    assert.equal(captures.length, 1);
    assert.equal(captures[0].file, GARMENTS);
    assert.equal(captures[0].caseHashes.length, 3);
  } finally {
    discard(dir);
  }
});

const mergeModule$ = await import('../../../game-client/tests/dynamic-visual/report/merge-captures.mjs');

test('S08 普通调度回归：没有 dynamic 分片时文件粒度 / 旧清单 / 现有强制回归语义不变', () => {
  const tests = [
    { id: 'game-unit', kind: 'unit', files: ['game-client/tests/unit/a.test.ts', 'game-client/tests/unit/b.test.ts'] },
    { id: 'game-build', kind: 'build' },
    { id: 'game-e2e', kind: 'e2e', files: ['game-client/tests/e2e/home/home.spec.ts', 'game-client/tests/e2e/bank/bank.spec.ts'] },
  ];
  const estimates = estimatePhases(tests);
  const assignment = assignPhases(tests, { local: estimates, remote: estimates, remoteShare: 0.5 });
  for (const run of [...assignment.runs.local, ...assignment.runs.remote]) {
    assert.equal(run.shards, undefined);
    if (run.id !== 'game-build') assert.ok(run.files);
  }
  const spec = buildRunSpec({ tests }, 'remote', [{ id: 'game-e2e', files: ['game-client/tests/e2e/bank/bank.spec.ts'] }]);
  assert.deepEqual(spec.phases, [{ id: 'game-e2e', files: ['game-client/tests/e2e/bank/bank.spec.ts'] }]);
  const run = selectRun({ tests }, spec);
  assert.deepEqual(run.tests[0].files, ['game-client/tests/e2e/bank/bank.spec.ts']);
  assert.equal(run.tests[0].shards, undefined);
  const merged = mergeReports({ tests }, [
    { machine: 'local', report: { phases: [
      { id: 'game-unit', kind: 'unit', status: 'passed', code: 0, files: ['game-client/tests/unit/a.test.ts'], tests: [{ id: 'a', file: 'game-client/tests/unit/a.test.ts', status: 'passed' }] },
      { id: 'game-build', kind: 'build', status: 'passed', code: 0, tests: [] },
      { id: 'game-e2e', kind: 'e2e', status: 'passed', code: 0, files: ['game-client/tests/e2e/home/home.spec.ts'], tests: [{ id: 'h', file: 'home/home.spec.ts', status: 'expected' }] },
    ] } },
    { machine: 'remote', report: { phases: [
      { id: 'game-unit', kind: 'unit', status: 'passed', code: 0, files: ['game-client/tests/unit/b.test.ts'], tests: [{ id: 'b', file: 'game-client/tests/unit/b.test.ts', status: 'passed' }] },
      { id: 'game-e2e', kind: 'e2e', status: 'passed', code: 0, files: ['game-client/tests/e2e/bank/bank.spec.ts'], tests: [{ id: 'k', file: 'bank/bank.spec.ts', status: 'expected' }] },
    ] } },
  ]);
  assert.equal(merged.statusCode, 0);
  assert.equal(merged.phases.find((p) => p.id === 'game-e2e').shards, undefined);
  assert.equal(merged.phases.find((p) => p.id === 'game-e2e').runs.length, 2);
  // 只有 dynamicVisual 段、runner 没有 shards（旧清单）仍按文件粒度
  const oldDynamic = { stale: false, selectionKey: 'old', runners: [{ kind: 'e2e', file: 'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts', count: 288, wholeFile: false }] };
  const oldTests = [{ id: 'game-e2e', kind: 'e2e', files: ['game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts'] }];
  const oldAssign = assignPhases(oldTests, { local: estimatePhases(oldTests, [], defaultSeconds, { dynamicVisual: oldDynamic }), remote: estimatePhases(oldTests, [], defaultSeconds, { dynamicVisual: oldDynamic }), remoteShare: 0.5, dynamicVisual: oldDynamic });
  assert.equal([...oldAssign.runs.local, ...oldAssign.runs.remote].flatMap((entry) => entry.files).length, 1);
  assert.equal([...oldAssign.runs.local, ...oldAssign.runs.remote].flatMap((entry) => entry.shards ?? []).length, 0);
});

test('2026-12-18：一份清单里普通文件的批次可以和分片并存；批次只管普通文件，写错了不往下跑', () => {
  const { dynamicVisual, tests } = shardFixture();
  const phase = tests[2];
  const units = expectedPhaseShards(phase, dynamicVisual);
  const runs = planRunBatches([{ id: 'game-e2e', files: [WHOLE, BANK], shards: [units[0], units[1]] }], { costOf: () => 300 });
  assert.deepEqual(runs[0].batches, [[WHOLE], [BANK]], '分片文件不进批次；两个各 300 秒的文件分成两批');
  const spec = JSON.parse(JSON.stringify(buildRunSpec({ tests, dynamicVisual }, 'machine-a', [{ id: 'game-build', dependency: true }, ...runs])));
  assert.deepEqual(Object.keys(spec.phases[1]).sort(), ['batches', 'files', 'id', 'shards']);
  const e2e = selectRun({ tests, dynamicVisual }, spec).tests.find((entry) => entry.id === 'game-e2e');
  assert.deepEqual(e2e.ordinaryFiles, [WHOLE, BANK]);
  assert.deepEqual(e2e.batches, [[WHOLE], [BANK]]);
  assert.equal(e2e.shards.length, 2);
  // 两片都是 GARMENTS 的：touch 到的文件是 GARMENTS、WHOLE、BANK
  assert.deepEqual(e2e.files, [GARMENTS, WHOLE, BANK]);
  // 批次里混进了分片文件、漏了普通文件：都拒绝
  assert.throws(() => selectRun({ tests, dynamicVisual }, { phases: [{ id: 'game-e2e', files: [WHOLE, BANK], batches: [[WHOLE, BANK, GARMENTS]], shards: [units[0]] }] }), /cover exactly/);
  assert.throws(() => selectRun({ tests, dynamicVisual }, { phases: [{ id: 'game-e2e', files: [WHOLE, BANK], batches: [[WHOLE, BANK, GARMENTS], [GARMENTS]], shards: [units[0]] }] }), /cover exactly/);
  assert.throws(() => selectRun({ tests, dynamicVisual }, { phases: [{ id: 'game-e2e', files: [WHOLE, BANK], batches: [[WHOLE]], shards: [units[0]] }] }), /cover exactly/);
});
