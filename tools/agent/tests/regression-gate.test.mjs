import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { executionContext, evidenceKey, readValidEvidence } from '../../testing/evidence.mjs';
import { fingerprint } from '../../testing/git.mjs';
import { createPlan } from '../../testing/impact.mjs';
import { mergeReports } from '../../testing/aggregate.mjs';
import { estimatePhases } from '../../testing/estimate.mjs';
import { assignPhases } from '../../testing/split.mjs';
import { buildRunSpec, mandatoryGaps } from '../../testing/run-spec.mjs';
import { isCase, readRegressionRecords } from '../../testing/regression-evidence.mjs';
import { repoRuntimeForGitDir } from '../state.mjs';
import { assertRegressionGate, mandatoryRegressionTests, manifestDigest, phaseFor, regressionManifestPath, regressionTaskFor, validateRegressionManifest } from '../../testing/regression-gate.mjs';
import { quarantine } from '../../testing/registry.mjs';
import { discard } from '../../testing/tests/support/discard.mjs';

/**
 * 强制回归门禁与强制用例分发。
 * 证据都是真的：临时 Git 仓库，RED 由 npm run regression 从真的 vitest / node:test 输出里写，
 * 验证报告由真的 runner.mjs 跑出来（服务端那一份用真仓库装好的 vitest 和 tsc，按包做目录联接，缓存落在临时仓库里）。
 */

const here = dirname(fileURLToPath(import.meta.url));
const checkout = resolve(here, '..', '..', '..');
const testing = join(checkout, 'tools', 'testing');
const runnerCli = join(testing, 'runner.mjs');
const regressionCli = join(testing, 'regression.mjs');
const scratch = join(tmpdir(), 'ai', '20261211', 'p46-gate');

// 整个文件的机器运行时都隔离开：子进程用的租约、端口、任务登记都落在临时目录，证据键里的环境变量在进程内外一致
mkdirSync(scratch, { recursive: true });
const home = mkdtempSync(join(scratch, 'p46-'));
const isolated = { XIAOWANG_AGENT_RUNTIME: join(home, 'machine'), E2E_SCRATCH_ROOT: join(home, 'scratch') };
const previous = Object.fromEntries([...Object.keys(isolated), 'XIAOWANG_HEAVY_LEASE'].map((key) => [key, process.env[key]]));
Object.assign(process.env, isolated);
delete process.env.XIAOWANG_HEAVY_LEASE; // 外层 verify 的租约属于另一个调度目录
after(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  discard(home);
});

const childEnv = () => {
  const env = { ...process.env };
  delete env.XIAOWANG_HEAVY_LEASE;
  delete env.NODE_TEST_CONTEXT; // 在 node --test 里再起 node --test：带着它，孙进程不会真的跑
  return env;
};
const node = (args, { cwd, timeout = 180_000 }) => {
  const run = spawnSync(process.execPath, args, { cwd, env: childEnv(), encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
};

/** 临时 Git 仓库：baseline 一个提交，origin/main 指向它 */
function repository(prefix) {
  const root = join(home, prefix);
  mkdirSync(root);
  const g = (args) => execFileSync('git', ['-c', 'core.safecrlf=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  g(['init', '-qb', 'main']);
  for (const [key, value] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) g(['config', key, value]);
  const put = (path, data) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n');
  };
  const commit = (message) => {
    g(['add', '-A']);
    g(['commit', '-qm', message]);
    const sha = g(['rev-parse', 'HEAD']);
    g(['update-ref', 'refs/remotes/origin/main', sha]);
    return sha;
  };
  return { root, g, put, commit };
}

const bug = (id, tests, extra = {}) => ({ id, domain: 'server', trigger: '触发步骤', expected: '预期行为', rootCause: '根因', tests, ...extra });
const manifestOf = (taskId, bugs) => ({ schemaVersion: 1, taskId, bugs });
const json = (run) => {
  try {
    return { ...JSON.parse(run.stdout), exitCode: run.code, stderr: run.stderr };
  } catch {
    return assert.fail(`子进程没有输出 JSON（退出码 ${run.code}）：\n${run.stderr.slice(-800)}`);
  }
};
const regression = (f, taskId, bugId) => json(node([regressionCli, '--task', taskId, '--bug', bugId, '--base', f.base], { cwd: f.root }));
const reasonsOf = (verdict) => (verdict.reasons ?? []).join('\n');
const gate = (world, taskId, extra = {}) => assertRegressionGate({
  root: world.root, taskId, kind: 'bug', changedPaths: world.plan.changedFiles, baseSha: world.base, headSha: world.head, evidence: world.evidence, ...extra,
});
/** 一份证据，其中清单里这一条用例的状态被改成 status（别的用例不动） */
const withStatus = (evidence, mandatory, status) => ({
  ...evidence,
  phases: evidence.phases.map((phase) => ({ ...phase, tests: (phase.tests ?? []).map((entry) => (isCase(entry, mandatory) ? { ...entry, status } : entry)) })),
});

// ── 夹具一：服务端 Bug，真的 vitest + 真的 tsc ──

const TASK = 'bug-20261210-000000aa';
const UNITS = { id: 'weather-units', file: 'game-server/tests/weather/weatherUnits.test.ts', case: '给客户端的是摄氏度', kind: 'added' };
const SHAPE = { id: 'weather-shape', file: 'game-server/tests/weather/weatherCity.test.ts', case: '只带粗城市和摄氏度', kind: 'strengthened' };
const weather = (celsius) => [
  'export interface Weather { city: string; temperatureC: number; }',
  '/** 第三方天气接口的结果换成我们自己的字段（37 号：只发粗城市） */',
  'export function normalizeWeather(raw: { name: string; main: { temp: number } }): Weather {',
  `  return { city: raw.name, temperatureC: ${celsius} };`,
  '}',
  '',
].join('\n');
const vitest = (title, body, name = '37 号天气代理') => [
  "import { describe, expect, it } from 'vitest';",
  "import { normalizeWeather } from '../../src/weather/weather.ts';",
  `describe('${name}', () => {`,
  `  it('${title}', () => { ${body} });`,
  '});',
  '',
].join('\n');

let serverWorldPromise = null;
/** 走完一遍完整的 RED → 修复并提交 → 真实 verify；所有门禁用例共用这一份 */
function serverWorld() {
  serverWorldPromise ??= (async () => {
    const deps = ['vitest', 'typescript', '@types/node'].map((name) => join(checkout, 'game-server', 'node_modules', name));
    const missing = deps.find((path) => !existsSync(path));
    if (missing) return { skipped: `这个工作区里没有 game-server/node_modules/${basename(missing)}（任务工作区先运行 npm run agent:deps -- <任务 ID> --apply，改到工具、脚本、工作流或各处配置时它会把 game-server/ 一起装上）；这一组用例要用真的 vitest 和 tsc，跳过不算通过` };
    const f = repository('server');
    const { put, commit } = f;
    put('.gitignore', 'node_modules/\n.vite/\n');
    put('game-server/package.json', { name: 'p46-fixture-server', private: true, type: 'module' });
    put('game-server/tsconfig.json', {
      compilerOptions: { target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext', lib: ['ES2023'], types: ['node'], strict: true, noEmit: true,
        allowImportingTsExtensions: true, rewriteRelativeImportExtensions: true, erasableSyntaxOnly: true, verbatimModuleSyntax: true, isolatedModules: true, skipLibCheck: true },
      include: ['src', 'tests'],
    });
    // 借真仓库装好的依赖：每个包一个目录联接。node_modules 本身是临时仓库里的真目录，工具的缓存和临时文件都落在这里，不写进真仓库
    for (const path of deps) {
      const link = join(f.root, 'game-server', 'node_modules', path.slice(join(checkout, 'game-server', 'node_modules').length + 1));
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(path, link, 'junction');
    }
    put('game-server/src/weather/weather.ts', weather('raw.main.temp'));
    put(SHAPE.file, vitest('只带粗城市', "expect(typeof normalizeWeather({ name: '杭州', main: { temp: 287.15 } }).city).toBe('string')"));
    put('game-server/tests/weather/legacy.test.ts', vitest('旧用例', 'expect(true).toBe(true)', '早就有的用例'));
    f.base = commit('fixture baseline');

    // RED 之前：只写测试和清单，修复还不存在
    const quarantined = quarantine.tests[0];
    put(regressionManifestPath(TASK), manifestOf(TASK, [
      bug(UNITS.id, [{ runner: 'vitest', file: UNITS.file, case: UNITS.case, kind: UNITS.kind }], { domain: 'server' }),
      bug(SHAPE.id, [{ runner: 'vitest', file: SHAPE.file, case: SHAPE.case, kind: SHAPE.kind }]),
    ]));
    put(regressionManifestPath('bug-20261210-000000b1'), manifestOf('bug-20261210-000000b1', [
      bug('no-test', [{ runner: 'vitest', file: 'game-server/tests/weather/legacy.test.ts', case: '旧用例', kind: 'added' }]),
    ]));
    put(regressionManifestPath('bug-20261210-000000c2'), manifestOf('bug-20261210-000000c2', [
      bug('quarantined', [{ runner: 'playwright', file: quarantined.file, case: quarantined.title, kind: 'added' }], { domain: 'supermarket' }),
      bug('frozen', [{ runner: 'playwright', file: 'game-client/tests/e2e/supermarket/supermarket.spec.ts', case: '入口未持车 @frozen-device', kind: 'added' }], { domain: 'supermarket' }),
    ]));
    put(regressionManifestPath('bug-20261210-000000d3'), manifestOf('bug-20261210-000000d3', [
      bug('declared-added', [{ runner: 'vitest', file: SHAPE.file, case: SHAPE.case, kind: 'added' }]),
    ]));
    put(UNITS.file, vitest(UNITS.case, "expect(normalizeWeather({ name: '杭州', main: { temp: 287.15 } }).temperatureC).toBe(14)"));
    put(SHAPE.file, vitest(SHAPE.case, "expect(normalizeWeather({ name: '杭州', main: { temp: 287.15 } })).toEqual({ city: '杭州', temperatureC: 14 })"));
    const red = Object.fromEntries([UNITS, SHAPE].map(({ id }) => [id, regression(f, TASK, id)]));
    assert.equal(red[UNITS.id].record?.status, 'red', red[UNITS.id].stderr);
    assert.equal(red[SHAPE.id].record?.status, 'red', red[SHAPE.id].stderr);

    // 修复、测试、清单一起提交，然后真的跑 npm run verify 的那个 runner
    put('game-server/src/weather/weather.ts', weather('Math.round(raw.main.temp - 273.15)'));
    f.head = commit('fix: weather proxy returns Celsius');
    const verify = json(node([runnerCli, '--json', '--base', f.base, '--regression-task', TASK], { cwd: f.root }));
    assert.equal(verify.status, 'passed', JSON.stringify([verify.phases?.map(({ id, status, error }) => ({ id, status, error })), verify.error, verify.stderr?.slice(-600)]));
    const plan = await createPlan({ root: f.root, base: f.base, taskId: TASK, regressionTaskId: TASK });
    const evidence = readValidEvidence(f.root, plan);
    assert.ok(evidence, '真实 verify 应当留下现在仍然有效的证据');
    const manifest = JSON.parse(readFileSync(join(f.root, regressionManifestPath(TASK)), 'utf8'));
    return { ...f, plan, evidence, manifest, verify, red };
  })();
  return serverWorldPromise;
}

// ── 夹具二：node:test 的 selftest，不需要任何依赖 ──

let selftestWorldPromise = null;
/** selftest 运行器的 RED（真跑），再加一次只改文档的真实 verify：影响图只选 docs，强制用例让 tooling 进计划 */
function selftestWorld() {
  selftestWorldPromise ??= (async () => {
    const f = repository('selftest');
    const { put, commit } = f;
    put('.gitignore', 'dist/\n');
    put('scripts/check-docs.mjs', "console.log('fixture docs check');\n");
    put('docs/说明.md', '# Baseline\n');
    put('docs/content/greeting.json', { hello: 'Hi' });
    put('tools/testing/tests/fixtureA.test.mjs', "import test from 'node:test';\ntest('fixture a ok', () => {});\n");
    put('tools/agent/tests/fixtureB.test.mjs', "import test from 'node:test';\ntest('fixture b ok', () => {});\n");
    f.base = commit('fixture baseline');

    const greeting = 'bug-20261210-000000dd';
    const greetingTest = 'tools/testing/tests/greeting.test.mjs';
    put(regressionManifestPath(greeting), manifestOf(greeting, [bug('greeting', [{ runner: 'selftest', file: greetingTest, case: '问候语是双语', kind: 'added' }], { domain: 'core' })]));
    put(greetingTest, [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import copy from '../../../docs/content/greeting.json' with { type: 'json' };",
      "test('问候语是双语', () => { assert.equal(copy.hello, 'Hi 你好', '问候语要双语'); });",
      '',
    ].join('\n'));
    const red = regression(f, greeting, 'greeting');
    rmSync(join(f.root, greetingTest));
    rmSync(join(f.root, regressionManifestPath(greeting)));

    f.taskId = 'bug-20261210-000000e5';
    f.mandatory = { runner: 'selftest', file: 'tools/testing/tests/fixtureA.test.mjs', case: 'fixture a ok', bugId: 'tooling-check', kind: 'strengthened' };
    const { bugId, ...entry } = f.mandatory;
    put(regressionManifestPath(f.taskId), manifestOf(f.taskId, [bug(bugId, [entry], { domain: 'core' })]));
    put('docs/说明.md', '# Changed\n');
    f.plan = await createPlan({ root: f.root, base: f.base, taskId: f.taskId, regressionTaskId: f.taskId });
    return { ...f, red, greeting };
  })();
  return selftestWorldPromise;
}

// ── 清单校验 ──

test('46 号 §8.3: a regression manifest is validated for schema, ids, executable test files, quarantine and machine paths', () => {
  const good = {
    schemaVersion: 1, taskId: 'bug-20261210-a1b2c3d4',
    bugs: [{ id: 'cart-at-entry', domain: 'supermarket', trigger: '正常进入超市，没有取购物车', expected: '玩家手里没有推车', rootCause: '入口数据把推车当成了随身物品',
      tests: [{ runner: 'playwright', file: 'game-client/tests/e2e/supermarket/supermarket.spec.ts', case: '入口未持车', kind: 'added' }] }],
  };
  assert.deepEqual(validateRegressionManifest(good, { root: checkout, taskId: good.taskId }), []);
  assert.deepEqual(mandatoryRegressionTests(good), [{ runner: 'playwright', file: 'game-client/tests/e2e/supermarket/supermarket.spec.ts', case: '入口未持车', bugId: 'cart-at-entry', kind: 'added' }]);
  const problems = (edit) => {
    const manifest = structuredClone(good);
    edit(manifest, manifest.bugs[0], manifest.bugs[0].tests[0]);
    return validateRegressionManifest(manifest, { root: checkout, taskId: good.taskId }).join('\n');
  };
  assert.match(problems((manifest) => { manifest.schemaVersion = 2; }), /schemaVersion must be 1/);
  assert.match(problems((manifest) => { manifest.taskId = 'bug-20261210-ffff'; }), /taskId must be a task id/);
  assert.match(problems((manifest) => { manifest.note = 'x'; }), /unknown fields: note/);
  assert.match(problems((manifest, bug) => { bug.id = 'Cart Entry'; }), /bugs\[0\]\.id must be/);
  assert.match(problems((manifest, bug) => { bug.expected = ''; }), /bugs\[0\]\.expected must be a non-empty string/);
  assert.match(problems((manifest, bug) => { bug.rootCause = '第一行\n第二行'; }), /single short line/);
  assert.match(problems((manifest, bug) => { bug.trigger = '见 C:\\Users\\someone\\log.txt'; }), /must not contain a machine path/);
  assert.match(problems((manifest, bug) => { bug.log = 'x'; }), /unknown fields: log/);
  assert.match(problems((manifest, bug) => { bug.tests = []; }), /needs at least one added or strengthened test/);
  assert.match(problems((manifest, bug) => { manifest.bugs.push({ ...structuredClone(bug) }); }), /duplicates bug cart-at-entry/);
  assert.match(problems((manifest, bug, entry) => { entry.runner = 'jest'; }), /tests\[0\]\.runner must be one of playwright, vitest, selftest/);
  assert.match(problems((manifest, bug, entry) => { entry.kind = 'new'; }), /tests\[0\]\.kind must be added or strengthened/);
  assert.match(problems((manifest, bug, entry) => { entry.file = '../game-client/tests/e2e/supermarket/supermarket.spec.ts'; }), /tests\[0\]\.file must be a repository-relative path/);
  assert.match(problems((manifest, bug, entry) => { entry.file = 'game-client/tests/e2e-archive/01-old.spec.ts'; entry.runner = 'selftest'; }), /selftest runner does not execute/);
  assert.match(problems((manifest, bug, entry) => { entry.file = 'game-server/tests/nope.test.ts'; entry.runner = 'vitest'; }), /does not exist in the repository/);
  assert.match(problems((manifest, bug, entry) => { entry.file = 'game-client/tests/e2e/20-pc-stage.spec.ts'; }), /playwright runner does not execute/);
  assert.match(problems((manifest, bug, entry) => { entry.file = quarantine.tests[0].file; entry.case = quarantine.tests[0].title; }), /is quarantined in tools\/testing\/quarantine\.json/);
  assert.match(problems((manifest, bug, entry) => { entry.case = '入口未持车 @frozen-device'; }), /frozen-device/);
  assert.match(problems((manifest, bug, entry) => { entry.case = '入口未持车 @opt-in'; }), /on-demand \(@opt-in\) case/);
  assert.match(problems((manifest, bug, entry) => { bug.tests.push({ ...entry }); }), /tests\[1\] repeats/);
  assert.match(problems((manifest, bug, entry) => { entry.title = 'x'; }), /unknown fields: title/);
  assert.match(problems((manifest) => { manifest.taskId = 'bug-20261210-a1b2c3d4'; delete manifest.bugs[0].domain; }), /bugs\[0\]\.domain must be a non-empty string/);
  assert.deepEqual(validateRegressionManifest({ schemaVersion: 1, taskId: 'bug-20261210-a1b2c3d4', bugs: [] }), ['bugs must be a non-empty array']);
});

// ── 替代验证白名单（46 号 §17.3）──

test('ordinary source, CSS and tooling bugs use the passing report; authoritative source requires RED', () => {
  const taskId = 'bug-20261210-000000cc';
  const entry = { runner: 'selftest', file: 'tools/agent/tests/fixture.test.mjs', case: 'targeted fixture', kind: 'added' };
  const f = repository('report-only');
  f.put('README.md', '# Baseline\n');
  const baseSha = f.commit('baseline');
  f.put(regressionManifestPath(taskId), manifestOf(taskId, [bug('fixture', [entry])]));
  f.put(entry.file, 'fixture\n');
  const headSha = f.commit('fixed');
  const evidence = { key: 'actual-report', phases: [{
    id: phaseFor(entry.runner, entry.file), status: 'passed',
    tests: [{ id: entry.file + ' > ' + entry.case, file: entry.file, status: 'passed' }],
  }] };
  const check = (path, report = evidence) => assertRegressionGate({
    root: f.root, taskId, kind: 'bug', changedPaths: [{ status: 'A', path: entry.file }, { status: 'M', path }],
    baseSha, headSha, evidence: report,
  });
  for (const path of ['game-client/src/styles/panel.css', 'game-client/src/scenes/home/home.ts', 'tools/testing/jobs.mjs', 'tools/testing/config.json']) {
    const result = check(path);
    assert.equal(result.ok, true, reasonsOf(result));
    assert.equal(result.redRequired, false);
  }
  assert.match(reasonsOf(check('tools/testing/jobs.mjs', {})), /needs a current passing focused verification report/);
  for (const path of ['shared/economy/economy.ts', 'game-client/src/storage/repository.ts', 'game-server/src/auth/auth.ts', 'game-server/src/auth/security.ts']) {
    assert.match(reasonsOf(check(path)), /bug fixture: no RED record/);
  }
});

// ── 门禁 ──

test('T15: a bug that changes code needs a regression manifest and a changed permanent test', { timeout: 180_000 }, async (t) => {
  const world = await serverWorld();
  if (world.skipped) return t.skip(world.skipped);
  const noManifest = gate(world, 'bug-20261210-0000009f');
  assert.match(reasonsOf(noManifest), /Bug task bug-20261210-0000009f changes code but has no usable regression manifest/);
  const noTest = gate(world, 'bug-20261210-000000b1');
  assert.match(reasonsOf(noTest), /bug no-test: game-server\/tests\/weather\/legacy\.test\.ts :: 旧用例 is not part of this change/);
  const mislabeled = gate(world, 'bug-20261210-000000d3');
  assert.match(reasonsOf(mislabeled), /is declared added but the file already existed \(status M\)/);
});

test('T16: a mandatory case that is skipped, todo or quarantined is rejected and never counted as a pass', { timeout: 180_000 }, async (t) => {
  const world = await serverWorld();
  if (world.skipped) return t.skip(world.skipped);
  // 报告里的 skip / todo / 没跑均不能通过门禁
  for (const status of ['skipped', 'todo', 'pending', 'notRun']) {
    const verdict = gate(world, TASK, { evidence: withStatus(world.evidence, UNITS, status) });
    assert.equal(verdict.ok, false, status);
    assert.match(reasonsOf(verdict), new RegExp(`mandatory ${UNITS.file} :: ${UNITS.case} is ${status} in the report; a skipped, todo, quarantined or failed case never counts as a pass`));
  }
  // 隔离清单里的用例、冻结设备的用例：清单本身就过不了
  const listed = gate(world, 'bug-20261210-000000c2');
  assert.equal(listed.ok, false);
  assert.match(reasonsOf(listed), /is quarantined in tools\/testing\/quarantine\.json/);
  assert.match(reasonsOf(listed), /frozen-device/);
});

test('T17: a baseline RED and the actual passing focused report satisfy high-risk regression', { timeout: 180_000 }, async (t) => {
  const world = await serverWorld();
  if (world.skipped) return t.skip(world.skipped);
  const red = readRegressionRecords(world.root, TASK, 'red').records[UNITS.id];
  assert.equal(red.phase, 'red');
  assert.equal(red.status, 'red');
  // 基线 = 任务基线 + 只有测试补丁的那个提交，不是修复后的提交
  assert.notEqual(red.baselineSha, world.head);
  assert.deepEqual(red.tests.map(({ status, category }) => [status, category]), [['failed', 'assertion']]);
  assert.equal(red.assertion.case, UNITS.case);
  assert.match(red.assertion.error, /^AssertionError: expected 287\.15 to be 14/);
  assert.match(red.testPatchDigest, /^[0-9a-f]{64}$/);
  assert.equal(red.approvedBy, undefined);
  assert.ok(world.verify.phases.find(({ id }) => id === 'server-unit').tests.some((entry) => isCase(entry, UNITS) && entry.status === 'passed'), '真实报告里有这条用例');
  const verdict = gate(world, TASK, { changedPaths: [...world.plan.changedFiles, 'game-server/src/economy/economy.ts'] });
  assert.equal(verdict.ok, true, reasonsOf(verdict));
  assert.equal(verdict.redRequired, true);
  assert.deepEqual(verdict.mandatory, mandatoryRegressionTests(world.manifest));
  assert.equal(verdict.manifestDigest, manifestDigest(world.manifest));
  assert.deepEqual(verdict.bugs, [UNITS.id, SHAPE.id]);
  // Feat 没有清单（计划内没发现缺陷）：不拦；只改文档的 Bug：不归门禁管；legacy：免检
  const feat = assertRegressionGate({ root: world.root, taskId: 'feat-202612-46', kind: 'feat', changedPaths: world.plan.changedFiles, headSha: world.head, evidence: null });
  assert.deepEqual([feat.ok, feat.mandatory], [true, []]);
  const docsOnly = assertRegressionGate({ root: world.root, taskId: TASK, kind: 'bug', changedPaths: [{ status: 'M', path: 'docs/说明.md' }], headSha: world.head, evidence: null });
  assert.deepEqual([docsOnly.ok, docsOnly.noCodePaths, docsOnly.mandatory], [true, true, []]);
  const legacy = assertRegressionGate({ root: world.root, taskId: 'old-task', kind: 'legacy', changedPaths: world.plan.changedFiles, headSha: world.head });
  assert.equal(legacy.ok, true);
  assert.throws(() => assertRegressionGate({ root: world.root, taskId: TASK, kind: 'fix', changedPaths: [], headSha: world.head }), /kind must be/);
});

test('T18: a timeout, a compile failure or a skipped case cannot satisfy high-risk RED', { timeout: 120_000 }, async (t) => {
  const f = repository('red-blocked');
  const { put, commit } = f;
  put('.gitignore', 'dist/\n');
  put('docs/说明.md', '# Baseline\n');
  put('tools/agent/tests/fixture.test.mjs', "import test from 'node:test';\ntest('fixture ok', () => {});\n");
  f.base = commit('fixture baseline');
  const taskId = 'bug-20261210-000000be';
  const cases = { timeout: ['reproTimeout', '复现用例超时'], broken: ['reproBroken', '编译不过'], skipped: ['reproSkipped', '被跳过的用例'] };
  put(regressionManifestPath(taskId), manifestOf(taskId, [bug('unstable', Object.values(cases).map(([file, title]) => ({ runner: 'selftest', file: `tools/testing/tests/${file}.test.mjs`, case: title, kind: 'added' })), { domain: 'permissions' })]));
  put('tools/testing/tests/reproTimeout.test.mjs', "import test from 'node:test';\ntest('复现用例超时', { timeout: 300 }, async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); });\n");
  put('tools/testing/tests/reproBroken.test.mjs', "import test from 'node:test';\ntest('编译不过', () => { const x = ; });\n");
  put('tools/testing/tests/reproSkipped.test.mjs', "import test from 'node:test';\ntest('被跳过的用例', { skip: true }, () => {});\n");
  const byCase = (record) => Object.fromEntries(record.tests.map((entry) => [entry.case, entry]));

  const first = regression(f, taskId, 'unstable');
  assert.equal(first.exitCode, 2, first.stderr);
  assert.equal(first.status, 'blocked');
  assert.match(first.record.blockedReason, /did not fail by an assertion on the baseline/);
  assert.deepEqual([byCase(first.record)[cases.timeout[1]].status, byCase(first.record)[cases.timeout[1]].category], ['failed', 'timeout']);
  assert.equal(byCase(first.record)[cases.broken[1]].status, 'missing', '整个文件没跑起来：没有这一条用例的结果');
  assert.match(byCase(first.record)[cases.broken[1]].error, /LoadError/);
  assert.equal(byCase(first.record)[cases.skipped[1]].status, 'skipped');

  // 带着修复进来的「基线」不收：非测试改动（连未跟踪的都算）必须为空
  put('game-server/src/fix.ts', 'export const fix = true;\n');
  const smuggled = regression(f, taskId, 'unstable');
  assert.equal(smuggled.exitCode, 2);
  assert.match(smuggled.problems.join('\n'), /not a RED baseline: changes against .* that are not tests: game-server\/src\/fix\.ts \(\?\)/);
  assert.equal(readRegressionRecords(f.root, taskId, 'red').records.unstable.reportId, first.record.reportId, '被拒绝的这一次不覆盖已有记录');
  rmSync(join(f.root, 'game-server/src/fix.ts'));

  const changed = [...Object.values(cases).map(([file]) => ({ status: '?', path: `tools/testing/tests/${file}.test.mjs` })), { status: '?', path: regressionManifestPath(taskId) }];
  const blocked = (extra) => assertRegressionGate({ root: f.root, taskId, kind: 'bug', changedPaths: changed, baseSha: f.base, headSha: f.base, evidence: null, ...extra });
  assert.match(reasonsOf(blocked()), /bug unstable: RED is blocked .*high-risk change needs a baseline assertion failure/);
});

test('T19: a strengthened case in an existing test file is accepted when the real report contains that case', { timeout: 180_000 }, async (t) => {
  const world = await serverWorld();
  if (world.skipped) return t.skip(world.skipped);
  assert.equal(world.plan.changedFiles.find(({ path }) => path === SHAPE.file)?.status, 'M', '强化的是基线里已有的文件');
  const red = readRegressionRecords(world.root, TASK, 'red').records[SHAPE.id];
  assert.equal(red.status, 'red');
  assert.deepEqual(red.tests.map(({ status, category }) => [status, category]), [['failed', 'assertion']]);
  assert.ok(world.verify.phases.find(({ id }) => id === 'server-unit').tests.some((entry) => isCase(entry, SHAPE) && entry.status === 'passed'), '真实报告里有强化后的这条用例');
  const verdict = gate(world, TASK);
  assert.equal(verdict.ok, true, reasonsOf(verdict));
  assert.deepEqual(verdict.mandatory.filter(({ kind }) => kind === 'strengthened').map(({ bugId, file, case: title }) => [bugId, file, title]), [[SHAPE.id, SHAPE.file, SHAPE.case]]);
});

test('T20: a diagnostic or narrowed run cannot supply missing cases; focused verification carries the mandatory set', { timeout: 180_000 }, async (t) => {
  const world = await serverWorld();
  if (world.skipped) return t.skip(world.skipped);
  // 没带回归任务的计划：和带了的不是同一份（证据键不同），也找不到有效证据——诊断运行、缩小过范围的运行本来就不留证据
  const plain = await createPlan({ root: world.root, base: world.base, taskId: TASK });
  assert.equal('regression' in plain, false);
  assert.notEqual(evidenceKey(plain, executionContext(world.root, plain)), world.evidence.key);
  assert.equal(readValidEvidence(world.root, plain), undefined);
  assert.match(reasonsOf(gate(world, TASK, { evidence: undefined })), /needs a current passing focused verification report/);
  // 证据里整个阶段没有了（诊断 scope 漏跑），或者报告里缺这一条
  const noPhase = { ...world.evidence, phases: world.evidence.phases.filter(({ id }) => id !== 'server-unit') };
  assert.match(reasonsOf(gate(world, TASK, { evidence: noPhase })), new RegExp(`mandatory ${UNITS.file} :: ${UNITS.case} was not run: the evidence has no passed server-unit phase`));
  const noCase = { ...world.evidence, phases: world.evidence.phases.map((phase) => (phase.id === 'server-unit' ? { ...phase, tests: phase.tests.filter((entry) => !isCase(entry, UNITS)) } : phase)) };
  assert.match(reasonsOf(gate(world, TASK, { evidence: noCase })), new RegExp(`the report is missing mandatory case ${UNITS.file} :: ${UNITS.case} \\(server-unit\\)`));

  // 这里登记的 Bug / Feat 任务：runner 不带参数，计划里也自己带上强制用例；legacy 任务和没有 kind 的旧记录不带
  assert.deepEqual([regressionTaskFor({ kind: 'bug', taskId: 'b' }), regressionTaskFor({ kind: 'feat', taskId: 'f' }), regressionTaskFor({ kind: 'legacy', taskId: 'l' }), regressionTaskFor({ taskId: 'old' }), regressionTaskFor(null)], ['b', 'f', null, null, null]);
  const other = await selftestWorld();
  const registry = join(repoRuntimeForGitDir(join(other.root, '.git')), 'tasks.json');
  const record = { schemaVersion: 2, taskId: other.taskId, kind: 'bug', status: 'running', baseSha: other.base, worktreePath: other.root, priority: 'normal' };
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify({ schemaVersion: 2, tasks: [record] }));
  let planned;
  try {
    planned = json(node([runnerCli, '--dry-run', '--json'], { cwd: other.root }));
  } finally {
    rmSync(registry);
  }
  assert.equal(planned.status, 'planned', planned.stderr);
  assert.deepEqual(planned.plan.regression.taskIds, [other.taskId]);
  assert.deepEqual(planned.plan.tests.map(({ id, kind }) => id + ':' + kind), ['docs:static', 'tooling:selftest']);
  assert.deepEqual(planned.plan.regression.mandatory.map(({ bugId, case: title }) => [bugId, title]), [['tooling-check', 'fixture a ok']]);
});

test('T21: changes to the test or manifest invalidate the previously passing focused report', { timeout: 180_000 }, async (t) => {
  const world = await serverWorld();
  if (world.skipped) return t.skip(world.skipped);
  const current = () => createPlan({ root: world.root, base: world.base, taskId: TASK, regressionTaskId: TASK });

  // 1) 测试文件在同一个任务里又改了（没有重新验证）：工作区指纹变了，没有任何有效证据
  const file = join(world.root, UNITS.file);
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, original.replace('toBe(14)', 'toBe(15)'));
  try {
    const moved = await current();
    assert.notEqual(moved.workspaceFingerprint, world.plan.workspaceFingerprint);
    assert.equal(fingerprint(world.root), moved.workspaceFingerprint);
    assert.equal(readValidEvidence(world.root, moved), undefined);
    assert.match(reasonsOf(gate(world, TASK, { evidence: undefined })), /needs a current passing focused verification report/);
  } finally {
    writeFileSync(file, original);
  }
  assert.equal(readValidEvidence(world.root, await current())?.key, world.evidence.key, '改回去之后证据又是有效的');

  // 2) 清单改了：强制集合的摘要进了证据键，旧报告对不上
  const manifestFile = join(world.root, regressionManifestPath(TASK));
  const manifestText = readFileSync(manifestFile, 'utf8');
  writeFileSync(manifestFile, manifestText.replace('触发步骤', '改过的触发步骤'));
  try {
    const edited = await current();
    assert.notEqual(edited.regression.manifestDigest, world.plan.regression.manifestDigest);
    const key = evidenceKey(edited, executionContext(world.root, edited));
    assert.notEqual(key, world.evidence.key, '清单摘要变了，证据键就变');
    assert.equal(readValidEvidence(world.root, edited), undefined);
    assert.match(reasonsOf(gate(world, TASK, { evidence: undefined })), /needs a current passing focused verification report/);
  } finally {
    writeFileSync(manifestFile, manifestText);
  }
  // 只有证据过期时才是 3；缺测试、缺记录这类是 2（阻塞）
  assert.equal(gate(world, 'bug-20261210-000000b1').code, 2);
  assert.equal(gate(world, TASK, { evidence: undefined }).code, 2);

  assert.equal(gate(world, TASK).ok, true);
});

test('unchanged content after a new commit can reuse the same passing report', { timeout: 180_000 }, async (t) => {
  const world = await serverWorld();
  if (world.skipped) return t.skip(world.skipped);
  world.g(['commit', '--allow-empty', '-qm', 'follow-up']);
  const moved = world.g(['rev-parse', 'HEAD']);
  t.after(() => world.g(['update-ref', 'HEAD', world.head]));
  assert.notEqual(moved, world.head);
  const plan = await createPlan({ root: world.root, base: world.base, taskId: TASK, regressionTaskId: TASK });
  const evidence = readValidEvidence(world.root, plan);
  assert.equal(evidence?.key, world.evidence.key);
  assert.equal(gate(world, TASK, { evidence, headSha: moved }).ok, true);
});

test('T39: changes of several tasks in one diff select the union of their scopes and of their mandatory sets', async () => {
  const f = repository('union');
  const { put } = f;
  for (const domain of ['home', 'town', 'supermarket', 'bank', 'bus_company']) {
    const scene = { bus_company: 'busCompany', hair_salon: 'hairSalon' }[domain] ?? domain;
    put(`game-client/src/scenes/${domain}/${scene}.ts`, 'export const scene = 1;\n');
    put(`game-client/tests/e2e/${domain}/${domain}.spec.ts`, 'export {};\n');
  }
  // 两个任务的强制用例：基线里就有、这次没动，文件名也不对应任何域——影响图自己不会选它们
  const first = { taskId: 'bug-20261210-00000001', file: 'game-client/tests/unit/plan46BankGuard.test.ts', case: '银行守卫' };
  const second = { taskId: 'bug-20261210-00000002', file: 'game-client/tests/e2e/99-plan46-market.spec.ts', case: '市场入口' };
  put(first.file, 'export {};\n');
  put(second.file, 'export {};\n');
  f.base = f.commit('fixture baseline');
  put('game-client/src/scenes/bank/bank.ts', 'export const bank = 1;\n');
  put('game-client/src/scenes/supermarket/supermarket.ts', 'export const market = 1;\n');
  put(regressionManifestPath(first.taskId), manifestOf(first.taskId, [bug('bank-guard', [{ runner: 'vitest', file: first.file, case: first.case, kind: 'added' }], { domain: 'bank' })]));
  put(regressionManifestPath(second.taskId), manifestOf(second.taskId, [bug('market-entry', [{ runner: 'playwright', file: second.file, case: second.case, kind: 'added' }], { domain: 'supermarket' })]));
  const browser = (plan) => plan.tests.find(({ id }) => id === 'game-e2e')?.files ?? [];
  const unit = (plan) => plan.tests.find(({ id }) => id === 'game-unit')?.files ?? [];
  const plain = await createPlan({ root: f.root, base: f.base });
  assert.deepEqual(plain.domains, ['bank', 'supermarket'], '两个任务的改动合在一个 diff 里：影响范围是并集');
  assert.equal(browser(plain).some((path) => path === second.file), false, '影响图不会选第二个任务的用例');
  assert.deepEqual(unit(plain), [], '也不会选第一个任务的用例');
  const one = await createPlan({ root: f.root, base: f.base, regressionTaskId: first.taskId });
  assert.deepEqual(unit(one), [first.file]);
  assert.equal(browser(one).some((path) => path === second.file), false, '只带了任务 1 就只并任务 1 的用例');
  const both = await createPlan({ root: f.root, base: f.base, regressionTaskId: [first.taskId, second.taskId, first.taskId] });
  assert.deepEqual(both.regression.taskIds, [first.taskId, second.taskId], '重复的任务 id 只算一次');
  assert.deepEqual(both.regression.mandatory.map(({ taskId, file, phase }) => [taskId, file, phase]), [[first.taskId, first.file, 'game-unit'], [second.taskId, second.file, 'game-e2e']]);
  assert.deepEqual(unit(both), [first.file]);
  assert.deepEqual(browser(both), [...browser(plain), second.file].sort());
  assert.deepEqual(both.domains, ['bank', 'supermarket']);
  assert.equal(new Set([plain, one, both].map((plan) => evidenceKey(plan, executionContext(f.root, plan)))).size, 3, '强制集合不同，证据键就不同');
  // 清单有问题（任务 id 对不上文件名）：计划直接挡住并说明原因
  put(regressionManifestPath('bug-20261210-00000003'), manifestOf('bug-20261210-00000099', [bug('wrong-id', [{ runner: 'vitest', file: first.file, case: first.case, kind: 'added' }], { domain: 'bank' })]));
  const broken = await createPlan({ root: f.root, base: f.base, regressionTaskId: ['bug-20261210-00000003', 'bug-20261210-00000004', second.taskId] });
  assert.match(broken.blocked.join('\n'), /bug-20261210-00000003\.json: taskId bug-20261210-00000099 does not match the file name bug-20261210-00000003/);
  assert.match(broken.blocked.join('\n'), /Regression manifest not found for task bug-20261210-00000004/);
  assert.deepEqual(broken.regression.taskIds, ['bug-20261210-00000003', 'bug-20261210-00000004', second.taskId]);
  assert.deepEqual(broken.regression.mandatory.map(({ file }) => file), [second.file], '过了校验的那一份照样并进来');
  // 没有给任务 id 的计划，形状和以前一样
  assert.equal('regression' in plain, false);
  assert.deepEqual(plain.blocked, []);
});

test('46 号 §8.3 / T13: a mandatory case the impact graph would not select is dispatched, accepted by the remote runner, executed and merged', { timeout: 120_000 }, async () => {
  const world = await selftestWorld();
  // selftest 运行器的 RED 是真的：基线 + 新写的测试，由业务断言失败
  assert.equal(world.red.status, 'red', world.red.stderr);
  assert.deepEqual(world.red.record.tests.map(({ status, category }) => [status, category]), [['failed', 'assertion']]);
  assert.deepEqual([world.red.record.assertion.case, world.red.record.assertion.expected, world.red.record.assertion.actual, world.red.record.assertion.error], ['问候语是双语', 'Hi 你好', 'Hi', 'AssertionError: 问候语要双语']);
  assert.match(world.red.record.baselineSha, /^[0-9a-f]{40}$/);

  // 影响图：只改了文档 → 只有 docs。带了回归任务 → 强制用例让 tooling 逐条报告结果
  const plain = await createPlan({ root: world.root, base: world.base });
  assert.deepEqual(plain.tests.map(({ id }) => id), ['docs']);
  assert.deepEqual(world.plan.tests.map(({ id, kind }) => id + ':' + kind), ['docs:static', 'tooling:selftest']);
  assert.deepEqual(world.plan.regression.mandatory.map(({ file, case: title, phase }) => [file, title, phase]), [[world.mandatory.file, world.mandatory.case, 'tooling']]);

  // 分发：docs 留本机，tooling 这一段派给测试服；清单由 buildRunSpec 写，强制集合恰好派发一次
  const estimates = estimatePhases(world.plan.tests);
  const assignment = assignPhases(world.plan.tests, { local: estimates, remote: estimates, remoteShare: 0.7 });
  assert.deepEqual(assignment.runs.local.map(({ id }) => id), ['docs']);
  assert.deepEqual(assignment.runs.remote.map(({ id }) => id), ['tooling']);
  assert.deepEqual(mandatoryGaps(world.plan, [assignment.runs.local, assignment.runs.remote]), []);
  assert.match(mandatoryGaps(world.plan, [assignment.runs.local, []]).join('\n'), /tooling for .* :: fixture a ok is dispatched 0 time\(s\)/, '漏派发能查出来');
  assert.match(mandatoryGaps(world.plan, [assignment.runs.local, assignment.runs.remote, assignment.runs.remote]).join('\n'), /is dispatched 2 time\(s\)/, '重复派发也能查出来');
  const spec = (label, runs) => {
    const file = join(world.root, '..', label + '.json');
    writeFileSync(file, JSON.stringify(buildRunSpec(world.plan, label, runs)));
    return file;
  };
  // 测试服上的 runner：没有任务登记，任务 id 只能随清单带过去（remote.ps1 的 -RegressionTask）
  const remoteArgs = (withTask) => [runnerCli, '--run', spec('remote-run-t46', assignment.runs.remote), '--json', '--base', world.base, ...(withTask ? ['--regression-task', world.taskId] : [])];
  const without = node(remoteArgs(false), { cwd: world.root });
  assert.equal(without.code, 2);
  assert.match(JSON.parse(without.stdout).error, /Run spec asks for a phase outside the plan: tooling/, '不带任务 id：测试机算出的计划里没有强制用例，清单里的文件被拒');
  const remote = json(node(remoteArgs(true), { cwd: world.root }));
  assert.equal(remote.status, 'passed', remote.stderr);
  assert.deepEqual(remote.plan.regression.mandatory.map(({ case: title }) => title), ['fixture a ok'], '测试机算出同一份强制集合');
  const tooling = remote.phases.find(({ id }) => id === 'tooling');
  assert.equal(tooling.status, 'passed');
  assert.ok(tooling.tests.some((entry) => isCase(entry, world.mandatory) && entry.status === 'passed'), '强制用例在测试服那一段的结果里');
  // 本机那一段 + 测试服那一段合成一份：强制用例在合成的报告里
  const local = json(node([runnerCli, '--run', spec('local-run-t46', assignment.runs.local), '--json', '--base', world.base, '--regression-task', world.taskId], { cwd: world.root }));
  assert.equal(local.status, 'passed', local.stderr);
  const merged = mergeReports(world.plan, [{ machine: 'local', report: local }, { machine: 'remote', report: remote }]);
  assert.equal(merged.statusCode, 0);
  assert.deepEqual(merged.missingMandatory, []);
  assert.deepEqual(merged.phases.map(({ id, status }) => [id, status]), [['docs', 'passed'], ['tooling', 'passed']]);
  assert.ok(merged.phases[1].tests.some((entry) => entry.machine === 'remote' && isCase(entry, world.mandatory) && entry.status === 'passed'));
  // 反例：测试服的报告里没有强制文件的结果（阶段却说自己通过了）：这一轮不算完整
  const hollow = structuredClone(remote);
  hollow.phases[0].tests = [];
  assert.equal(mergeReports(world.plan, [{ machine: 'remote', report: hollow }]).statusCode, 2);
  assert.match(mergeReports(world.plan, [{ machine: 'remote', report: hollow }]).missingMandatory.join('\n'), /tooling has no test results for .* :: fixture a ok/);
  const partial = mergeReports(world.plan, [{ machine: 'local', report: local }, { machine: 'remote', report: { ...hollow, phases: [] } }]);
  assert.equal(partial.statusCode, 2, '强制用例所在的阶段整段没跑：未执行');
  assert.deepEqual(partial.notExecuted, ['tooling']);
});
