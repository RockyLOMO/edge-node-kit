import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { evidenceKey, readValidEvidence, reportRoot, saveEvidence, executionContext, writeReport } from '../evidence.mjs';
import { batchGitBlobs, git, fingerprint, workspaceFiles } from '../git.mjs';
import { createPlan, dynamicVisualPlan, restrictDynamicVisual } from '../impact.mjs';
import { earlyExitArgs, jobEnvironment, quarantineArgs, selectorArgs } from '../commands.mjs';
import { businessDomains, classify, frozenSpecs, isSafeGitignorePatterns, parseOnlyDomains, quarantine, scopeDomains, selectTests, testDomains } from '../registry.mjs';
import { validateVerificationOptions, verificationPlanLabel } from '../verify-options.mjs';
import { discard } from './support/discard.mjs';

const scenes = ['home', 'town', 'supermarket', 'bank', 'bus_company', 'hair_salon', 'boutique'];
const fixtureParent = resolve(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', 'ai', 'doc42-selector-fixtures');

function init(t) {
  mkdirSync(fixtureParent, { recursive: true });
  const root = mkdtempSync(join(fixtureParent, 'case-'));
  t.after(() => {
    assert.equal(dirname(root), fixtureParent);
    discard(root);
  });
  const put = (path, data = 'export {};') => {
    const to = join(root, path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, data);
  };
  git(root, ['init', '-qb', 'main']);
  git(root, ['config', 'user.name', 'Test Fixture']);
  git(root, ['config', 'user.email', 'fixture@example.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  for (const domain of scenes) {
    const scene = { bus_company: 'busCompany', hair_salon: 'hairSalon' }[domain] ?? domain;
    put(`game-client/src/scenes/${domain}/${scene}.ts`);
    put(`game-client/tests/e2e/${domain}/${domain}.spec.ts`);
  }
  put('game-client/src/main.ts', "export const bank = () => import('./scenes/bank/bank');");
  put('game-client/src/core/economy/currency.ts');
  put('game-client/tests/unit/bank/doc37M5M6Bank.test.ts');
  put('game-client/tests/e2e/20-pc-stage.spec.ts');
  put('game-client/tests/e2e/integration/41-doc37-unified-bank-town-phone.spec.ts');
  put('game-server/tests/economy/economy.test.ts');
  put('docs/说明.md', '# Baseline');
  put('.gitignore', 'dist/\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'fixture baseline']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  git(root, ['update-ref', 'refs/remotes/origin/main', base]);
  return { root, base, put };
}

test('documentation and ignored artifacts do not start a build or browser', async (t) => {
  const { root, put } = init(t);
  put('docs/说明.md', '# Documentation only');
  put('docs/game/22-ui-polish-playtest/metrics-1280x600.json', '{}');
  put('docs/game/archive/shot.webp', '');
  put('game-client/dist/file.js');
  const plan = await createPlan({ root });
  assert.equal(plan.level, 'T0');
  assert.deepEqual(plan.tests.map(({ id }) => id), ['docs']);
  assert.equal(plan.viewports.length, 0);
});

test('T0 runner records and reuses successful static evidence without acquiring the machine slot', async (t) => {
  const { root, put } = init(t);
  put('scripts/check-docs.mjs', "console.log('fixture docs check');");
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'add fixture checker']);
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  put('docs/说明.md', '# Changed');
  const cli = fileURLToPath(new URL('../runner.mjs', import.meta.url));
  const options = { cwd: root, encoding: 'utf8', timeout: 60_000, windowsHide: true };
  const call = () => {
    const run = spawnSync(process.execPath, [cli, '--json'], options);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return JSON.parse(run.stdout);
  };
  const first = call();
  assert.equal(first.status, 'passed');
  assert.deepEqual(first.phases.map(({ id }) => id), ['docs']);
  assert.match(readFileSync(first.phases[0].log, 'utf8'), /fixture docs check/);
  const second = call();
  assert.equal(second.status, 'reused');
  assert.equal(second.reportPath, first.reportPath);
});

test('runner accepts committing the files under test during verification and rejects actual source drift', (t) => {
  const { root, put } = init(t);
  put('scripts/check-docs.mjs', `
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
if (process.env.FIXTURE_DRIFT) writeFileSync('docs/说明.md', '# Actual change');
else {
  execFileSync('git', ['add', '-A']);
  execFileSync('git', ['commit', '-qm', 'current test contents']);
}
`);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'add fixture checker']);
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  put('docs/说明.md', '# Verified');
  const before = git(root, ['rev-parse', 'HEAD']).trim();
  const cli = fileURLToPath(new URL('../runner.mjs', import.meta.url));
  const args = [cli, '--json', '--force'];
  const parentEnv = {
    ...process.env, XW_VERIFY_RUN_ID: 'parent-managed-run', XW_VERIFY_WORKSPACE_FINGERPRINT: 'parent-content',
    XW_VERIFY_CAPTURE_HEAD: 'parent-head', XW_VERIFY_PREPARE: '1', XW_JOBS_JOB_ID: 'parent-job',
  };
  const env = jobEnvironment('tooling', parentEnv);
  assert.equal(env.XIAOWANG_HEAVY_LEASE, parentEnv.XIAOWANG_HEAVY_LEASE);
  assert.equal(jobEnvironment('game-unit', parentEnv), parentEnv);
  const options = { cwd: root, env, encoding: 'utf8', timeout: 60_000, windowsHide: true };
  const same = spawnSync(process.execPath, args, options);
  assert.equal(same.status, 0, same.stdout + same.stderr);
  assert.equal(JSON.parse(same.stdout).plan.headSha, before);
  assert.notEqual(git(root, ['rev-parse', 'HEAD']).trim(), before);
  const changed = spawnSync(process.execPath, args, { ...options, env: { ...env, FIXTURE_DRIFT: '1' } });
  assert.equal(changed.status, 3, changed.stdout + changed.stderr);
  assert.equal(JSON.parse(changed.stdout).status, 'stale');
  assert.notEqual(JSON.parse(changed.stdout).runId, JSON.parse(same.stdout).runId);
  assert.equal(parentEnv.XW_VERIFY_RUN_ID, 'parent-managed-run');
});

test('T37: a bank-only change runs the bank domain plus the unit tests its dependency hits reach; adding town expands the union', async (t) => {
  const { root, put } = init(t);
  put('game-client/tests/unit/bank/doc37M5M6Bank.test.ts', "import '../../../src/scenes/bank/bank';");
  put('game-client/src/scenes/bank/bank.ts', 'export const bank = 1;');
  const bank = await createPlan({ root, level: 'T0' });
  assert.equal(bank.level, 'T1', JSON.stringify(bank.impactReasons));
  assert.deepEqual(bank.domains, ['bank']);
  assert.deepEqual(bank.tests.find(({ id }) => id === 'game-e2e').files, ['game-client/tests/e2e/bank/bank.spec.ts']);
  // 依赖命中的只有按名字归到 bank 的单测和构建（含类型检查）：别的域、它们的单测和服务端都不跑
  assert.deepEqual(bank.tests.map(({ id }) => id), ['game-unit', 'game-build', 'game-e2e']);
  assert.deepEqual(bank.tests.find(({ id }) => id === 'game-unit').files, ['game-client/tests/unit/bank/doc37M5M6Bank.test.ts']);
  assert.deepEqual(bank.viewports, ['ipad-1180x820']);
  assert.deepEqual(bank.blocked, []);
  const cross = await createPlan({ root, scopes: ['town'] });
  assert.equal(cross.level, 'T2');
  assert.deepEqual(cross.domains, ['bank', 'town']);
});

test('shared code follows actual consumers; shell changes use a representative scene in focused and widen in domain', async (t) => {
  const { root, put } = init(t);
  // Callers of a core module: other scenes, the game shell and test helpers. None of them may raise the level.
  put('game-client/src/core/economy/currency.ts', 'export const shared = 1;');
  put('game-client/src/scenes/service/salon.ts', "import { shared } from '../../core/economy/currency'; export const salon = shared;");
  put('game-client/src/scenes/auth/auth.ts', "import { shared } from '../../core/economy/currency'; export const auth = shared;");
  put('game-client/src/game.ts', "import { shared } from './core/economy/currency'; export const game = shared;");
  put('game-client/tests/helpers.ts', "import { shared } from '../src/core/economy/currency'; export const helper = shared;");
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'callers of the core module']);
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  put('game-client/src/core/economy/currency.ts', 'export const shared = 2;');
  const common = await createPlan({ root });
  assert.equal(common.level, 'T2', JSON.stringify(common.impactReasons));
  assert.deepEqual(common.unmapped, []);
  assert.deepEqual(common.domains, ['core', 'integration', 'platform']);
  put('game-client/src/main.ts', 'export const changedWiring = 1;');
  const wiring = await createPlan({ root });
  const narrowBrowser = wiring.tests.find(({ id }) => id === 'game-e2e').files;
  assert(narrowBrowser.includes('game-client/tests/e2e/home/home.spec.ts'));
  assert(!narrowBrowser.includes('game-client/tests/e2e/supermarket/supermarket.spec.ts'));
  const wide = await createPlan({ root, coverage: 'domain' });
  assert.equal(wide.level, 'T3');
  const browser = wide.tests.find(({ id }) => id === 'game-e2e').files;
  for (const domain of scenes) assert(browser.includes(`game-client/tests/e2e/${domain}/${domain}.spec.ts`), domain);
  put('new-runtime.mjs');
  const incomplete = await createPlan({ root });
  assert.equal(incomplete.level, 'T3');
  assert(incomplete.blocked.some((reason) => reason.includes('new-runtime.mjs')));
  const full = await createPlan({ root, level: 'T4' });
  assert.equal(full.level, 'T4');
  assert(full.unmapped.includes('new-runtime.mjs'));
  assert(!full.tests.find(({ id }) => id === 'game-e2e').files.some((path) => path.includes('20-pc-stage')));
  assert(full.deferred.some(({ viewport }) => viewport === 'phone'));
});

test('Git changes handle committed, staged, working, untracked, deletion and Chinese rename', async (t) => {
  const { root, base, put } = init(t);
  put('game-client/src/scenes/bank/bank.ts', 'export const bank = 1;');
  git(root, ['add', 'game-client/src/scenes/bank/bank.ts']);
  git(root, ['commit', '-qm', 'bank']);
  let plan = await createPlan({ root, base });
  assert(plan.changedFiles.some(({ path }) => path === 'game-client/src/scenes/bank/bank.ts'));
  renameSync(join(root, 'docs/说明.md'), join(root, 'docs/新 说明.md'));
  git(root, ['add', '-A']);
  rmSync(join(root, 'game-client/src/scenes/home/home.ts'));
  put('game-client/src/scenes/town/town.ts', 'export const town = 2;');
  put('docs/未跟踪 文件.md', '# New');
  plan = await createPlan({ root, base });
  assert(plan.changedFiles.some(({ oldPath, path }) => oldPath === 'docs/说明.md' && path === 'docs/新 说明.md'));
  assert(plan.changedFiles.some(({ status, path }) => status === 'D' && path === 'game-client/src/scenes/home/home.ts'));
  assert(plan.changedFiles.some(({ status, path }) => status === '?' && path === 'docs/未跟踪 文件.md'));
  const snapshot = await createPlan({ root, base, head: base });
  assert(snapshot.historical);
  assert.deepEqual(snapshot.changedFiles, []);
});

test('reads Git source blobs in batch with UTF-8 paths, byte lengths, empty files and missing objects', (t) => {
  const { root, put } = init(t);
  const mixed = 'game-client/src/core/测试 片段.ts';
  const empty = 'game-client/src/core/empty.ts';
  const missing = 'game-client/src/core/不存在.ts';
  const contents = "export const title = '星语小镇 🌙';\r\n";
  put(mixed, contents);
  put(empty, '');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'batch sources']);
  put(mixed, 'export const title = "working copy";\n');
  const blobs = batchGitBlobs(root, 'HEAD', [missing, mixed, empty]);
  assert.deepEqual([...blobs.keys()], [mixed, empty]);
  assert.deepEqual(blobs.get(mixed), Buffer.from(contents));
  assert.equal(blobs.get(empty).length, 0);
});

test('moved entry and offline platform files select their focused browser coverage', async (t) => {
  const { root, put } = init(t);
  const entry = 'game-client/tests/e2e/auth/51-entry.spec.ts';
  const entryVoice = 'game-client/tests/e2e/voice/52-entry-voice.spec.ts';
  const shell = 'game-client/tests/e2e/platform/24-offline-shell.spec.ts';
  const preload = 'game-client/tests/e2e/voice/23-voice-preload.spec.ts';
  const play = 'game-client/tests/e2e/platform/33-offline-play.spec.ts';
  put('game-client/src/styles/platform/entry.css', 'body { color: red }');
  put('game-client/src/core/platform/entryShowcase.mjs', 'export const sample = 1;');
  for (const file of [entry, entryVoice, shell, preload, play]) put(file);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'entry paths and browser cases']);
  const boundary = git(root, ['rev-parse', 'HEAD']).trim();
  const selected = async () => (await createPlan({ root, base: boundary })).tests.find(({ id }) => id === 'game-e2e')?.files;
  put('game-client/src/styles/platform/entry.css', 'body { color: blue }');
  put('game-client/src/core/platform/entryShowcase.mjs', 'export const sample = 2;');
  assert.deepEqual(await selected(), [entry, entryVoice]);
  git(root, ['restore', '.']);
  put('game-client/src/ui/platform/preload.ts', 'export const ready = 1;');
  put('game-client/src/ui/platform/offline.ts', 'export const available = 1;');
  assert.deepEqual(await selected(), [shell, play, preload].sort());
});

test('follows exports and literal imports in reverse; unresolved dynamic imports widen the plan', async (t) => {
  const { root, put } = init(t);
  put('game-client/src/scenes/town/town.ts', "export { bank } from '../bank/bank';");
  put('game-client/src/scenes/bank/bank.ts', 'export const bank = 1;');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'initial dependencies']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  put('game-client/src/scenes/bank/bank.ts', 'export const bank = 2;');
  const plan = await createPlan({ root, base });
  assert.deepEqual(plan.domains, ['bank', 'town']);
  assert(plan.impactReasons.some(({ path, reason }) => path.endsWith('/town.ts') && reason.startsWith('Imports')));
  put('game-client/src/scenes/home/home.ts', 'export const choose = (n) => import(n);');
  const unknown = await createPlan({ root, base });
  assert.equal(unknown.level, 'T3');
  assert(unknown.unmapped.some((name) => name.includes('dynamic import')));
  assert(unknown.domains.includes('home'));
  assert.deepEqual(unknown.blocked, []);
});

test('evidence is invalidated by edited input, failed phases and policy or toolchain changes', async (t) => {
  const { root, put } = init(t);
  const plan = await createPlan({ root });
  const context = executionContext(root, plan);
  const reportPath = join(reportRoot(plan), randomUUID() + '.json');
  mkdirSync(dirname(reportPath), { recursive: true });
  const key = evidenceKey(plan, context);
  writeReport(reportPath, { status: 'passed', key, phases: [] });
  saveEvidence(plan, context, reportPath);
  assert.equal(readValidEvidence(root, plan)?.reportPath, reportPath);
  assert.notEqual(evidenceKey(plan, { ...context, operatingSystem: ['different'] }), key);
  assert.equal(readValidEvidence(root, { ...plan, policyVersion: 'different' }), undefined);
  writeReport(reportPath, { status: 'failed', key, phases: [] });
  assert.equal(readValidEvidence(root, plan), undefined);
  writeReport(reportPath, { status: 'passed', key, phases: [] });
  put('docs/说明.md', '# Edited during execution');
  assert.notEqual(fingerprint(root), plan.workspaceFingerprint);
  const changed = await createPlan({ root });
  assert.equal(readValidEvidence(root, changed), undefined);
  assert.equal(JSON.parse(readFileSync(reportPath, 'utf8')).status, 'passed');
});

test('focused selects legacy and platform E2E only when the change reaches their code; an explicit scope keeps the whole domain', async (t) => {
  const { root, put } = init(t);
  put('game-client/src/core/economy/currency.ts', 'export const shared = 1;');
  put('game-client/src/scenes/service/salon.ts', "import { shared } from '../../core/economy/currency'; export const salon = shared;");
  put('game-client/src/scenes/auth/auth.ts', "import { shared } from '../../core/economy/currency'; export const auth = shared;");
  put('game-client/tests/e2e/auth/04-profiles-data.spec.ts');
  put('game-client/tests/e2e/voice/23-voice-preload.spec.ts');
  put('game-client/tests/e2e/platform/35-https.spec.ts');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'callers of the core module']);
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  put('game-client/src/core/economy/currency.ts', 'export const shared = 2;');
  const browserFiles = (plan) => plan.tests.find(({ id }) => id === 'game-e2e').files;
  const plan = await createPlan({ root });
  assert.equal(plan.level, 'T2');
  assert(browserFiles(plan).includes('game-client/tests/e2e/auth/04-profiles-data.spec.ts'));
  assert(browserFiles(plan).includes('game-client/tests/e2e/platform/35-https.spec.ts'));
  assert(!browserFiles(plan).includes('game-client/tests/e2e/voice/23-voice-preload.spec.ts'), 'voice preload is not reached by a currency change');
  const forced = await createPlan({ root, scopes: ['platform'] });
  assert(browserFiles(forced).includes('game-client/tests/e2e/voice/23-voice-preload.spec.ts'));
});

test('quarantined E2E tests are deferred by default and excluded from the browser run', async (t) => {
  const { root, put } = init(t);
  // 2026-12-10（43 号）：01 号整份过时，已经移到 game-client/tests/e2e-archive/；隔离清单里现在还混在现行文件里的是 14、33、34 等号
  const file = 'game-client/tests/e2e/platform/34-resilience.spec.ts';
  put(file);
  const plan = await createPlan({ root, scopes: ['all'] });
  const files = plan.tests.find(({ id }) => id === 'game-e2e').files;
  assert(files.includes(file));
  const tags = quarantine.tests.filter((entry) => entry.file === file).map(({ tag }) => tag);
  assert.equal(tags.length, 7);
  const deferred = plan.deferred.filter((entry) => entry.test);
  assert.equal(deferred.length, 7);
  assert(deferred.every((entry) => /Quarantined/.test(entry.reason)));
  const [arg] = quarantineArgs(files);
  assert.match(arg, /^--grep-invert=@frozen-device\\b\|/);
  assert(tags.every((tag) => typeof tag === 'string' && arg.includes(tag)));
  const filter = new RegExp(arg.slice('--grep-invert='.length));
  assert(filter.test('suite ' + tags[0]));
  assert(!filter.test('suite ' + tags[0] + '-other'));
  assert(!filter.test(quarantine.tests.find((entry) => entry.file === file).title));
  assert.deepEqual(quarantineArgs(files, true), []);
});

test('quarantine tags are unique and each is attached to exactly one declared E2E case', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const tags = quarantine.tests.map(({ tag }) => tag);
  assert.equal(new Set(tags).size, tags.length);
  const files = workspaceFiles(root).filter(file => file.startsWith('game-client/tests/e2e/') && file.endsWith('.spec.ts') && existsSync(join(root, file)));
  const declarations = files.flatMap((file) =>
    [...readFileSync(join(root, file), 'utf8').matchAll(/\btag:\s*'(@q-[a-z0-9-]+)'/g)]
      .map(([, tag]) => [tag, file]));
  assert.deepEqual(declarations.sort(), quarantine.tests
    .map(({ tag, file }) => [tag, file]).sort());
});

test('E2E stops at the first failure only in gate mode; baseline and diagnostic runs keep going', () => {
  // 门禁：到第一条失败就停。2026-12-09 在测试机上实测时这里曾经写成恒真的判断，采基线也在第一条失败处停了，采样残缺
  assert.deepEqual(earlyExitArgs(), ['--max-failures=1']);
  assert.deepEqual(earlyExitArgs({ keepGoing: false, includeQuarantined: false }), ['--max-failures=1']);
  assert.deepEqual(earlyExitArgs({ keepGoing: true }), []);
  assert.deepEqual(earlyExitArgs({ includeQuarantined: true }), []);
  assert.deepEqual(earlyExitArgs({ keepGoing: true, includeQuarantined: true }), []);
});

test('Playwright path selectors are exact regular expressions on Windows and POSIX', () => {
  const [pattern] = selectorArgs({ kind: 'e2e', files: ['game-client/tests/e2e/domains/a+b (旧).spec.ts'] });
  const expression = new RegExp(pattern);
  assert(expression.test('C:\\p\\game-client\\tests\\e2e\\domains\\a+b (旧).spec.ts'));
  assert(expression.test('/a/game-client/tests/e2e/domains/a+b (旧).spec.ts'));
  assert(!expression.test('/a/game-client/tests/e2e/domains/ab (旧).spec.ts'));
});

test('46 号 §8.3 / §17.5: regression manifests never raise the impact level; the mandatory set is unioned only through regressionTaskId and is part of the evidence key', async (t) => {
  const { root, base, put } = init(t);
  const first = 'bug-20261210-a1b2c3d4';
  const second = 'bug-20261210-000000dd';
  const manifest = (taskId, entry) => JSON.stringify({ schemaVersion: 1, taskId, bugs: [{ id: 'guard', domain: 'bank', trigger: 't', expected: 'e', rootCause: 'r', tests: [entry] }] });
  // 清单只作审计追溯：自己不抬高影响级别（别的历史清单也一样）
  assert.equal(classify(`tools/testing/regressions/${first}.json`).level, 0);
  assert.equal(classify('tools/testing/regressions/legacy.json').level, 0);
  assert.equal(classify('tools/testing/quarantine.json').tooling, true);
  // 只动清单：不选任何阶段，计划里也没有 regression 这一段
  put(`tools/testing/regressions/${first}.json`, manifest(first, { runner: 'vitest', file: 'game-client/tests/unit/bank/doc37M5M6Bank.test.ts', case: '守卫', kind: 'strengthened' }));
  const alone = await createPlan({ root, base });
  assert.equal(alone.level, 'T0');
  assert.deepEqual(alone.tests, []);
  assert.equal('regression' in alone, false);
  // 带上这个任务：强制用例并进 game-unit（这个文件在 diff 里没有改动，影响图不会选它）
  const carried = await createPlan({ root, base, regressionTaskId: first });
  assert.deepEqual(carried.tests.map(({ id }) => id), ['game-unit']);
  assert.deepEqual(carried.tests[0].files, ['game-client/tests/unit/bank/doc37M5M6Bank.test.ts']);
  assert.deepEqual(carried.regression.mandatory.map(({ bugId, file, phase }) => [bugId, file, phase]), [['guard', 'game-client/tests/unit/bank/doc37M5M6Bank.test.ts', 'game-unit']]);
  assert.deepEqual([carried.regression.taskId, carried.regression.taskIds, carried.blocked], [first, [first], []]);
  // 强制的 selftest 用例让 tooling 逐条报告结果；没有强制用例时它照旧是不报告用例的静态阶段
  put('tools/testing/tests/plan46Guard.test.mjs', "import test from 'node:test';\ntest('守卫', () => {});\n");
  put(`tools/testing/regressions/${second}.json`, manifest(second, { runner: 'selftest', file: 'tools/testing/tests/plan46Guard.test.mjs', case: '守卫', kind: 'added' }));
  const plain = await createPlan({ root, base });
  assert.equal(plain.tests.find(({ id }) => id === 'tooling').kind, 'selftest');
  assert.equal('regression' in plain, false);
  const both = await createPlan({ root, base, regressionTaskId: [first, second] });
  assert.equal(both.tests.find(({ id }) => id === 'tooling').kind, 'selftest');
  assert.deepEqual(both.regression.taskIds, [first, second]);
  assert.deepEqual(both.regression.mandatory.map(({ taskId, phase }) => [taskId, phase]), [[first, 'game-unit'], [second, 'tooling']]);
  assert.deepEqual(both.blocked, []);
  // 证据键：没带回归集合的计划和以前的算法一字不差；带了就把强制集合和清单摘要算进去
  const oldFormula = (plan) => {
    const context = executionContext(root, plan);
    return [context, createHash('sha256').update(JSON.stringify([plan.schemaVersion, plan.policyVersion, plan.workspaceFingerprint, plan.tests, context])).digest('hex')];
  };
  for (const plan of [alone, plain]) {
    const [context, expected] = oldFormula(plan);
    assert.equal(evidenceKey(plan, context), expected, plan.level);
  }
  const context = executionContext(root, both);
  const key = evidenceKey(both, context);
  assert.notEqual(evidenceKey({ ...both, regression: undefined }, context), key, '同样的 tests，带不带强制集合是两份证据');
  assert.notEqual(evidenceKey({ ...both, regression: { ...both.regression, manifestDigest: 'changed' } }, context), key, '清单摘要变了证据就过期');
  const renamed = { ...both, regression: { ...both.regression, mandatory: both.regression.mandatory.map((entry) => ({ ...entry, case: '改名后的标题' })) } };
  assert.notEqual(evidenceKey(renamed, context), key, '用例标题变了证据就过期');
  assert.equal(evidenceKey({ ...both, regression: { ...both.regression, problems: [] } }, context), key);
  // 清单本身不合格：计划挡住并写明原因
  put('tools/testing/regressions/bug-20261210-000000ee.json', JSON.stringify({ schemaVersion: 1, taskId: 'bug-20261210-000000ee', bugs: [{ id: 'x', domain: 'bank', trigger: 't', expected: 'e', rootCause: 'r', tests: [] }] }));
  const invalid = await createPlan({ root, base, regressionTaskId: 'bug-20261210-000000ee' });
  assert.match(invalid.blocked.join('\n'), /tools\/testing\/regressions\/bug-20261210-000000ee\.json: bugs\[0\]\.tests needs at least one added or strengthened test/);
  assert.deepEqual(invalid.regression.mandatory, []);
  // 历史提交的计划（--head）按那个提交里的清单算，不看工作区现在的：提交之前基线里没有清单，提交之后的那个提交里有
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'fixture with manifests']);
  const later = git(root, ['rev-parse', 'HEAD']).trim();
  git(root, ['commit', '--allow-empty', '-qm', 'fixture after the manifests']);
  const before = await createPlan({ root, base, head: base, regressionTaskId: first });
  assert.equal(before.historical, true);
  assert.match(before.blocked.join('\n'), new RegExp(`Regression manifest not found for task ${first}: .* at ${base.slice(0, 12)}`));
  const committed = await createPlan({ root, base, head: later, regressionTaskId: second });
  assert.equal(committed.historical, true);
  assert.deepEqual(committed.blocked, []);
  assert.deepEqual(committed.regression.mandatory.map(({ file, phase }) => [file, phase]), [['tools/testing/tests/plan46Guard.test.mjs', 'tooling']]);
});

test('T04: host temp directories and non-impacting .gitignore patterns stay T0; impacting rules widen affected coverage', async (t) => {
  const { root, put } = init(t);
  // 1. 纯 .workbuddy/ 临时文件与生成产物目录 → T0（不升级、不开浏览器）
  put('.workbuddy/memory/2026-12-15.md', '# scratch');
  put('game-client/.tmp/probe.log', 'log');
  assert.equal(classify('.workbuddy/memory/2026-12-15.md').level, 0);
  const hostOnly = await createPlan({ root });
  assert.equal(hostOnly.level, 'T0');
  assert.deepEqual(hostOnly.tests, []);
  assert.equal(hostOnly.viewports.length, 0);

  // 2. 不影响测试/源码/资源的 .gitignore（仅新增 .tmp/ 或在已有 game-client/.gitignore 上追加 dist-lab/ 和 .tmp/）→ T0
  put('.gitignore', 'dist/\n.tmp/\n');
  put('game-client/.gitignore', 'dist-lab/\n.tmp/\n');
  const safeGi = await createPlan({ root });
  assert.equal(safeGi.level, 'T0');
  assert.deepEqual(safeGi.tests, []);

  // 影响测试发现或生产输入的 .gitignore 改动要扩大影响域。
  put('game-client/.gitignore', 'dist-lab/\n*.mp3\n');
  const badAudioGi = await createPlan({ root });
  assert.equal(badAudioGi.level, 'T3');
  assert.ok(badAudioGi.viewports.includes('ipad-1180x820'));

  put('game-client/.gitignore', 'dist-lab/\n!dist/keep\n');
  assert.equal((await createPlan({ root })).level, 'T3');

  // 嵌套源码目录里的忽略规则也扩大影响域。
  put('game-client/.gitignore', 'dist-lab/\n.tmp/\n');
  put('game-client/src/.gitignore', 'generated.ts\n');
  assert.equal((await createPlan({ root })).level, 'T3');
});

test('T26: all active repo unit/game-server/E2E/dynamic-visual tests are registered and properly classified in registry and manifest', async () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const files = await workspaceFiles(repoRoot);
  const selected = selectTests({
    level: 4,
    domains: ['home', 'town', 'supermarket', 'bank', 'bus_company', 'hair_salon', 'boutique', 'core', 'integration', 'platform', 'server', 'legacy'],
    files,
    changedTests: new Set(),
  });
  const allUnit = files.filter((p) => /^game-client\/tests\/unit\/.*\.test\.[cm]?[jt]s$/.test(p));
  const allSrv = files.filter((p) => /^game-server\/tests\/.*\.test\.[cm]?[jt]s$/.test(p));
  const allE2e = files.filter((p) => /^game-client\/tests\/e2e\/.*\.spec\.ts$/.test(p));

  const registeredUnit = new Set(selected.gameUnit);
  const registeredSrv = new Set(selected.serverUnit);
  const registeredE2e = new Set(selected.e2e);

  assert.deepEqual(allUnit.filter((p) => !registeredUnit.has(p)), [], 'unregistered game unit test files');
  assert.deepEqual(allSrv.filter((p) => !registeredSrv.has(p)), [], 'unregistered server unit test files');
  assert.deepEqual(allE2e.filter((p) => !registeredE2e.has(p) && !frozenSpecs.test(p)), [], 'unregistered non-frozen E2E specs');

  assert.deepEqual(testDomains('game-client/tests/unit/plan700NewRule.test.ts'), ['core']);
  assert.deepEqual(testDomains('game-client/tests/unit/home/doc700NewRule.test.ts'), ['home']);
  assert.deepEqual(testDomains('game-client/tests/e2e/kitchen/bakery.doc66-stock.spec.ts'), ['home']);

  const manifest = JSON.parse(readFileSync(join(repoRoot, 'game-client/tests/dynamic-visual/manifest.json'), 'utf8'));
  const runners = Array.isArray(manifest.runners) ? manifest.runners : [];
  assert(runners.length > 0, 'manifest runners cannot be empty');
  for (const runner of runners) {
    assert(existsSync(join(repoRoot, runner.file)), `missing manifest runner: ${runner.file}`);
    if (runner.kind === 'e2e') {
      assert(registeredE2e.has(runner.file) || frozenSpecs.test(runner.file), `manifest runner missing from verify e2e registry: ${runner.file}`);
    } else if (runner.kind === 'unit') {
      assert(registeredUnit.has(runner.file), `manifest runner missing from verify unit registry: ${runner.file}`);
    }
  }
});

test('focused verification checks changed module dependencies, domain coverage widens locally, and Full requires explicit selection', async (t) => {
  const { root, put } = init(t);
  put('game-client/tests/unit/bank/unrelated.test.ts');
  put('game-client/tests/unit/bank/bankModule.test.ts', "import '../../../src/scenes/bank/bank';");
  put('game-client/tests/e2e/bank/bank.unrelated.spec.ts');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'test module coverage fixture']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  put('game-client/src/scenes/bank/bank.ts', 'export const bank = 2;');

  const files = (plan, phase) => plan.tests.find(({ id }) => id === phase)?.files ?? [];
  const focused = await createPlan({ root, base });
  assert(focused.domains.includes('bank'));
  assert(files(focused, 'game-unit').includes('game-client/tests/unit/bank/bankModule.test.ts'));
  assert(!files(focused, 'game-unit').includes('game-client/tests/unit/bank/unrelated.test.ts'));
  assert(!files(focused, 'game-e2e').includes('game-client/tests/e2e/bank/bank.unrelated.spec.ts'));

  const domains = await createPlan({ root, base, coverage: 'domain' });
  assert(files(domains, 'game-unit').includes('game-client/tests/unit/bank/unrelated.test.ts'));
  assert(files(domains, 'game-e2e').includes('game-client/tests/e2e/bank/bank.unrelated.spec.ts'));
  assert(!files(domains, 'game-e2e').includes('game-client/tests/e2e/home/home.spec.ts'));

  put('unknown-runtime.mjs');
  const unknown = await createPlan({ root, base });
  assert.notEqual(unknown.level, 'T4');
  assert(unknown.unmapped.includes('unknown-runtime.mjs'));
  const full = await createPlan({ root, base, level: 'T4' });
  assert.equal(full.level, 'T4');
  assert(files(full, 'game-e2e').includes('game-client/tests/e2e/home/home.spec.ts'));
});

test('focused visual coverage samples broad garment changes and ordinary regression files do not select the visual matrix', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const character = { path: 'game-client/src/renderers/actor/character.ts', status: 'M' };
  const regression = { path: 'game-client/tests/unit/newHomeRegression.test.ts', status: 'A' };
  const domain = dynamicVisualPlan(root, { changedFiles: [character], coverage: 'domain' });
  const focused = dynamicVisualPlan(root, { changedFiles: [character, regression], coverage: 'focused' });
  assert.equal(focused.stale, false);
  assert.equal(focused.affectedCaseCount, domain.caseCount);
  assert(focused.sampled && focused.caseCount < domain.caseCount);
  assert(focused.caseIds.some((id) => id.includes('tee-shorts.boy.run')));
  assert(focused.caseIds.some((id) => id.includes('ballgown.girl.walk')));
  assert(focused.caseIds.some((id) => id.includes('lab.garment')));
  assert.equal(dynamicVisualPlan(root, { changedFiles: [regression], coverage: 'focused' }).caseCount, 0);
});

test('browser startup selects its two smoke specs in both coverage modes; T4 retains broad coverage', async (t) => {
  const { root, put } = init(t);
  const smoke = ['game-client/tests/e2e/platform/24-offline-shell.spec.ts', 'game-client/tests/e2e/platform/35-https.spec.ts'];
  const launcher = 'game-client/tests/e2e/start-server.mjs';
  const selftest = 'tools/testing/tests/dynamic-shards.test.mjs';
  const affected = ['game-client/playwright.config.ts', launcher, 'game-client/tests/e2e/start-server.d.mts', 'game-server/src/main.ts'];
  for (const path of [...affected, ...smoke, 'game-client/tests/e2e/auth/30-account-auth.spec.ts', selftest,
    'game-server/tests/platform/app.test.ts', 'game-server/tests/economy/economy.test.ts']) put(path);
  // This consumer uses the shared launcher, but startup validation has owned smoke specs.
  put('game-client/tests/e2e/home/home.spec.ts', "import '../start-server.mjs';");
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'startup test harness fixture']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  for (const path of affected) put(path, 'export const updated = true;');
  const files = (plan, id) => plan.tests.find((phase) => phase.id === id)?.files ?? [];
  const focused = await createPlan({ root, base });
  assert.deepEqual(focused.blocked, []);
  assert.deepEqual(files(focused, 'game-e2e'), smoke);
  assert.deepEqual(files(focused, 'tooling'), [selftest]);
  assert.deepEqual(files(focused, 'server-unit'), ['game-server/tests/platform/app.test.ts']);
  assert(focused.tests.some(({ id }) => id === 'server-typecheck'));
  assert(focused.tests.some(({ id }) => id === 'browser-check'));
  assert(focused.tests.some(({ id }) => id === 'game-build'));

  const domain = await createPlan({ root, base, coverage: 'domain' });
  assert.deepEqual(files(domain, 'game-e2e'), smoke);
  assert.deepEqual(files(domain, 'server-unit'), ['game-server/tests/platform/app.test.ts']);
  const full = await createPlan({ root, base, level: 'T4' });
  assert(files(full, 'game-e2e').includes('game-client/tests/e2e/home/home.spec.ts'));
  assert(files(full, 'game-e2e').includes('game-client/tests/e2e/auth/30-account-auth.spec.ts'));
  assert(files(full, 'server-unit').includes('game-server/tests/economy/economy.test.ts'));
});

test('focused Playwright config changes preserve real visual inputs in the same change', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const runner = { path: 'game-client/playwright.config.ts', status: 'M' };
  const renderer = { path: 'game-client/src/renderers/actor/character.ts', status: 'M' };
  const plan = (changedFiles, coverage, full = false) => dynamicVisualPlan(root, { changedFiles, coverage, full });
  assert.equal(plan([runner], 'focused').caseCount, 0);
  assert.equal(plan([runner], 'domain').caseCount, 0);
  assert(plan([runner], 'focused', true).caseCount > 0);
  const render = plan([renderer], 'focused');
  assert(render.caseCount > 0);
  assert.deepEqual(plan([runner, renderer], 'focused').caseIds, render.caseIds);
});

test('world time and the GM HTML entry do not select unrelated visual cases', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const npcProjection = 'game-client/src/ui/scene/actor/npcProjection.ts';
  const timing = ['game-client/src/core/scene/clock/worldClock.ts', 'game-client/src/core/gm/gmClock.ts',
    'game-client/src/core/service/serviceClocks.ts', 'game-client/gm/index.html', npcProjection].map((path) => ({ path, status: 'M' }));
  assert.deepEqual(classify(npcProjection).domains, classify('game-client/src/ui/scene/actor/worldNpcs.ts').domains);
  const renderer = { path: 'game-client/src/renderers/actor/character.ts', status: 'M' };
  for (const coverage of ['focused', 'domain']) {
    assert.equal(dynamicVisualPlan(root, { changedFiles: timing, coverage }).caseCount, 0);
    const actual = dynamicVisualPlan(root, { changedFiles: [...timing, renderer], coverage });
    assert.deepEqual(actual.caseIds, dynamicVisualPlan(root, { changedFiles: [renderer], coverage }).caseIds);
  }
});

test('test-only TS exclusions retain build checks and avoid dynamic fallback', async t => {
  const { root, put } = init(t);
  const { buildCaseManifest } = await import('../../../game-client/tests/dynamic-visual/selection.mjs');
  const code = 'game-client/src/renderers/actor/character.ts';
  const runner = 'game-client/tests/unit/rendering/singleVisual.test.ts';
  const config = 'game-client/tsconfig.json';
  const body = { compilerOptions: { strict: true }, include: ['src', 'tests'] };
  put(code);
  put(runner);
  put(config, JSON.stringify(body));
  const { manifest, problems } = buildCaseManifest({
    sources: [code], read: file => readFileSync(join(root, file), 'utf8'), generator: 'fixture',
    runners: [{ file: runner, kind: 'unit', runner: 'node', scenarios: ['draw'] }],
    entries: [{
      scenario: { id: 'draw', domain: 'home', dependencies: [code] },
      case: { id: 'draw.case', dependencies: [code], timeline: { kind: 'static', minFrames: 1 } },
      caseHash: 'a'.repeat(64),
    }],
  });
  assert.deepEqual(problems, []);
  put('game-client/tests/dynamic-visual/manifest.json', JSON.stringify(manifest));
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'typed visual fixture']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  const withExclude = { ...body, exclude: ['tests/e2e-archive'] };
  put(config, JSON.stringify(withExclude));
  const typed = await createPlan({ root, base });
  assert(typed.tests.some(({ id }) => id === 'game-build'));
  assert.equal(typed.dynamicVisual?.caseCount, 0);
  for (const content of [
    { ...withExclude, compilerOptions: { strict: false } },
    { ...body, exclude: ['src/renderers'] },
  ]) {
    put(config, JSON.stringify(content));
    const visual = await createPlan({ root, base });
    assert.equal(visual.dynamicVisual?.fullFallback, true);
    assert.equal(visual.dynamicVisual?.caseCount, 1);
  }
});

test('resident status uses the town lane without widening the dynamic visual matrix', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const status = { path: 'game-client/src/ui/scene/actor/residentStatus.ts', status: 'M' };
  const renderer = { path: 'game-client/src/renderers/actor/character.ts', status: 'M' };
  assert(classify(status.path, { coverage: 'focused' }).domains.includes('town'));
  for (const coverage of ['focused', 'domain']) {
    assert.equal(dynamicVisualPlan(root, { changedFiles: [status], coverage }).caseCount, 0);
    const visual = dynamicVisualPlan(root, { changedFiles: [renderer], coverage });
    assert(visual.caseCount > 0);
    assert.deepEqual(dynamicVisualPlan(root, { changedFiles: [status, renderer], coverage }).caseIds, visual.caseIds);
  }
});

test('business directories classify new and existing source and tests with the same names', () => {
  for (const [file, domain] of [
    ['game-client/src/core/scene/clock/advance.ts', 'clock'],
    ['game-client/src/core/scene/clock/worldClock.ts', 'clock'],
    ['game-client/src/core/service/serviceClocks.ts', 'clock'],
    ['game-client/src/core/service/venues/supermarket/shift.ts', 'supermarket'],
    ['game-client/src/core/service/venues/bank.ts', 'bank'],
    ['game-client/src/core/service/venues/boutique.ts', 'boutique'],
    ['game-client/src/activities/boutique/designStudio.ts', 'boutique'],
    ['game-server/tests/boutique/fashionAssets.test.ts', 'boutique'],
    ['game-client/src/core/service/venues/beauty.ts', 'hair_salon'],
    ['game-client/src/renderers/supermarket/checkout.ts', 'supermarket'],
    ['game-client/src/core/scene/supermarket/marketCatalog.ts', 'supermarket'],
    ['game-client/src/scenes/supermarket/entry.ts', 'supermarket'],
    ['game-client/tests/unit/clock/advance.test.ts', 'clock'],
    ['game-client/tests/e2e/supermarket/checkout.spec.ts', 'supermarket'],
    ['game-server/src/clock/advance.ts', 'clock'],
    ['game-server/tests/clock/boundaries.test.ts', 'clock'],
    ['game-client/src/ui/gm/gmMenu.ts', 'gm'],
    ['game-server/src/hair_salon/beauty.ts', 'hair_salon'],
    ['game-server/tests/service/task.test.ts', 'service'],
    ['shared/service/service-contracts.ts', 'service'],
    ['shared/clock/schedule.ts', 'clock'],
    ['shared/clock/worldSchedule.ts', 'clock'],
  ]) {
    assert.deepEqual(businessDomains(file), [domain], file);
    assert(classify(file, { coverage: 'focused' }), file);
  }
  for (const file of ['game-client/src/core/gm/gmClock.ts', 'game-server/src/gm/gmClock.ts', 'game-server/tests/gm/gmClock.test.ts', 'shared/gm/gmClock.ts']) {
    assert.deepEqual(businessDomains(file), ['clock', 'gm'], file);
  }
  for (const path of ['game-client/src/core/scene/transit/windowProjection.ts', 'game-client/src/ui/scene/transit/transitCabinView.ts']) {
    assert.deepEqual(businessDomains(path), ['transit']);
    const { domains } = classify(path, { coverage: 'focused' });
    assert(domains.includes('bus_company') && domains.includes('town'), path);
  }
  assert.deepEqual(businessDomains('game-server/src/bus_company/bus.ts'), ['bus_company', 'town']);
  assert(classify('shared/bus_company/bus.ts').domains.includes('town'));
  assert.deepEqual(scopeDomains('game-server/tests/clock/boundaries.test.ts'), ['server']);
  assert.deepEqual(businessDomains('game-client/tests/e2e/gm/gm-world-clock.spec.ts'), ['gm', 'clock']);
  assert.deepEqual(businessDomains('docs/game/TESTING.md'), []);
  assert.deepEqual(parseOnlyDomains(['clock', 'gm']), ['clock', 'gm']);
});

test('business directories narrow domain coverage and only filters the focused plan', async (t) => {
  const { root, put } = init(t);
  const clock = 'game-server/src/clock/advance.ts';
  const direct = 'game-server/tests/clock/direct.test.ts';
  const neighbour = 'game-server/tests/clock/boundaries.test.ts';
  const unrelated = 'game-server/tests/service/projection.test.ts';
  put(clock, 'export const advance = 1;');
  put(direct, "import { advance } from '../../src/clock/advance'; export const actual = advance;");
  put(neighbour);
  put(unrelated);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'grouped clock tests']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  put(clock, 'export const advance = 2;');
  const plan = async (opts) => (await createPlan({ root, base, ...opts })).tests.find(({ id }) => id === 'server-unit')?.files;
  assert.deepEqual(await plan({ coverage: 'focused' }), [direct]);
  assert.deepEqual(await plan({ coverage: 'focused', only: ['clock'] }), [direct]);
  assert.equal(await plan({ coverage: 'focused', only: ['service'] }), undefined);
  assert.deepEqual(await plan({ coverage: 'domain' }), [neighbour, direct]);
});

test('domain coverage uses the declared clock business for serviceClocks.ts', async (t) => {
  const { root, put } = init(t);
  const clock = 'game-client/src/core/service/serviceClocks.ts';
  const direct = 'game-client/tests/unit/clock/source.test.ts';
  const boundaries = 'game-client/tests/unit/clock/boundaries.test.ts';
  put(clock, 'export const now = 1;');
  put(direct, "import { now } from '../../../src/core/service/serviceClocks'; export const actual = now;");
  put(boundaries);
  put('game-client/tests/unit/service/projection.test.ts');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'clock below the service directory']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  put(clock, 'export const now = 2;');
  const units = async (coverage) => (await createPlan({ root, base, coverage })).tests.find(({ id }) => id === 'game-unit')?.files;
  assert.deepEqual(await units('focused'), [direct]);
  assert.deepEqual(await units('domain'), [boundaries, direct]);
});

test('clock coverage stays on direct consumers, explicit lighting, and service scenes in focused', async (t) => {
  const { root, put } = init(t);
  const clock = 'game-client/src/core/scene/clock/worldClock.ts';
  const direct = 'game-client/tests/unit/clock/source.test.ts';
  const indirect = 'game-client/tests/unit/movement/unrelated.test.ts';
  const lighting = 'game-client/tests/unit/clock/doc48BusLighting.test.ts';
  put(clock, 'export const time = 1;');
  put('game-client/src/core/scene/facade.ts', "import { time } from './clock/worldClock'; export const projected = time;");
  put('game-client/src/core/scene/barrel.ts', "export { time } from './clock/worldClock';");
  put('game-client/src/scenes/town/town.ts', "import { time } from '../../core/scene/barrel'; export const townTime = time;");
  put('game-client/src/scenes/auth/auth.ts', "import { projected } from '../../core/scene/facade'; export const login = projected;");
  put(direct, "import '../../../src/core/scene/clock/worldClock';");
  put(indirect, "import '../../../src/scenes/auth/auth';");
  put(lighting);
  const focusedE2e = 'game-client/tests/e2e/gm/gm-world-clock.spec.ts';
  const busE2e = 'game-client/tests/e2e/town/town.doc48.spec.ts';
  const busSource = 'game-client/src/core/scene/bus_company/busSim.ts';
  put(focusedE2e);
  put(busE2e);
  put(busSource);
  put('game-client/tests/e2e/auth/04-profiles-data.spec.ts');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'clock impact fixture']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  put(clock, 'export const time = 2;');
  const plan = await createPlan({ root, base });
  assert.deepEqual(plan.blocked, []);
  assert.deepEqual(plan.tests.find(({ id }) => id === 'game-unit').files, [lighting, direct]);
  assert.deepEqual(plan.tests.find(({ id }) => id === 'game-e2e').files, [focusedE2e, 'game-client/tests/e2e/town/town.spec.ts']);
  assert.equal(plan.needsWiderRegression, true);
  put(busSource, 'export const departure = 1;');
  const bus = await createPlan({ root, base });
  assert(bus.tests.find(({ id }) => id === 'game-e2e').files.includes(busE2e));
});

test('root npm script changes select tooling tests without product suites', async (t) => {
  const { root, put } = init(t);
  put('package.json', '{"scripts":{"verify":"node before.mjs"}}');
  put('tools/testing/tests/verify-options.test.mjs');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'root script fixture']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  put('package.json', '{"scripts":{"verify":"node after.mjs"}}');
  const plan = await createPlan({ root, base });
  assert.deepEqual(plan.tests, [{ id: 'tooling', kind: 'selftest', files: ['tools/testing/tests/verify-options.test.mjs'] }]);
  assert.deepEqual(plan.blocked, []);
});

test('local CLI changes exercise admin commands without starting game or unrelated server tests', async (t) => {
  const { root, put } = init(t);
  const cli = 'game-server/src/cli.ts';
  const admin = 'game-server/tests/platform/admin.test.ts';
  for (const file of [cli, admin, 'game-server/tests/economy/economy.test.ts',
    'game-client/tests/e2e/auth/30-account-auth.spec.ts', 'game-client/tests/e2e/platform/35-https.spec.ts']) put(file);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'CLI fixture']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  put(cli, 'console.log("new hint");');
  for (const coverage of ['focused', 'domain']) {
    const plan = await createPlan({ root, base, coverage });
    assert.deepEqual(plan.blocked, []);
    assert.deepEqual(plan.tests.map(({ id }) => id), ['server-unit', 'server-typecheck']);
    assert.deepEqual(plan.tests[0].files, [admin]);
  }
});

test('test support selects a real consumer per runner in focused and all consumers in domain', async (t) => {
  const { root, put } = init(t);
  const helper = 'game-client/tests/e2e/helpers.ts';
  const first = 'game-client/tests/e2e/platform/create.spec.ts';
  const second = 'game-client/tests/e2e/platform/save.spec.ts';
  put(helper, 'export const createFixture = 1;\nexport const saveFixture = 1;');
  put(first, "import { createFixture } from '../helpers'; export { createFixture };");
  put(second, "import { saveFixture } from '../helpers'; export { saveFixture };");
  put('tools/testing/tests/unrelated.test.mjs');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'test support fixture']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  put(helper, 'export const createFixture = 1;\nexport const saveFixture = 2;');
  for (const [coverage, expected] of [['focused', [second]], ['domain', [first, second]]]) {
    const plan = await createPlan({ root, base, coverage });
    assert.deepEqual(plan.blocked, []);
    assert.deepEqual(plan.tests.map(({ id }) => id), ['game-build', 'game-e2e']);
    assert.deepEqual(plan.tests[1].files, expected);
  }
});

test('child package dev scripts and the GM entry stay scoped to their projects', async (t) => {
  const { root, put } = init(t);
  put('game-client/package.json', '{"scripts":{"dev":"vite","build":"tsc"}}');
  put('game-client/gm/index.html', '<title>GM</title>');
  put('game-client/tests/e2e/gm/gm-admin.spec.ts');
  put('game-client/tests/e2e/auth/30-account-auth.spec.ts');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'GM fixture']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  put('game-client/package.json', '{"scripts":{"dev":"vite --port 4180","build":"tsc"}}');
  const plan = await createPlan({ root, base, coverage: 'domain' });
  assert.deepEqual(plan.blocked, []);
  assert.deepEqual(plan.tests.map(({ id }) => id), ['game-typecheck']);
  put('game-client/gm/index.html', '<title>World clock</title>');
  put('game-client/src/gm/main.ts', 'export const title = "World clock";');
  put('game-server/.env.example', 'PORT=4180');
  put('game-server/tests/platform/app.test.ts');
  const gm = await createPlan({ root, base, coverage: 'domain' });
  assert.deepEqual(gm.blocked, []);
  assert.deepEqual(gm.tests.find(({ id }) => id === 'game-e2e').files, ['game-client/tests/e2e/gm/gm-admin.spec.ts']);
  assert.deepEqual(gm.tests.find(({ id }) => id === 'server-unit').files, ['game-server/tests/platform/app.test.ts']);
  assert.deepEqual(testDomains('game-client/tests/unit/clock/settings.test.ts'), ['core']);
  assert.deepEqual(testDomains('game-client/tests/unit/home/anything.test.ts'), ['home']);
  assert.deepEqual(testDomains('game-client/tests/unit/gm/gmWorldClock.test.ts'), ['platform']);
});

test('evidence recordings under docs/ are documentation inputs and files under .worktrees/ are non-inputs; .worktrees/ is a safe gitignore line', async (t) => {
  // 文档目录里的录像和截图一样没有运行时影响：65 号提交的两段推车证据录像曾让整轮计划报「未映射的验证输入」
  assert.deepEqual(classify('docs/game/reports/plan65/horizontal/g1-cart-real-time.mp4'), { level: 0, docs: true });
  assert.deepEqual(classify('docs/game/reports/plan65/horizontal/g1-cart-half-speed.webm'), { level: 0, docs: true });
  assert.deepEqual(classify('docs/game/reports/plan65/horizontal/checkout-final.png'), { level: 0, docs: true });
  assert.equal(classify('game-client/public/clip.mp4')?.docs, undefined, 'runtime media outside docs/ is not reclassified');
  // 收口进主检出的任务工作区里的一切都不是这个检出的验证输入
  assert.deepEqual(classify('.worktrees/bug-20261221-abcd1234/tools/agent/state.mjs'), { level: 0, nonInput: true });
  assert.equal(isSafeGitignorePatterns(['dist/', '.worktrees/']), true);
  assert.equal(isSafeGitignorePatterns(['.worktrees/**']), false);
  assert.equal(isSafeGitignorePatterns(['!.worktrees/keep']), false);
  const { root, put } = init(t);
  put('docs/game/reports/plan65/horizontal/g1-cart-real-time.mp4', 'video');
  put('.gitignore', 'dist/\n.worktrees/\n');
  put('.worktrees/other/game-client/src/scenes/home/home.ts', 'export const nested = 1;');
  const plan = await createPlan({ root });
  assert.deepEqual(plan.blocked, []);
  assert.deepEqual(plan.unmapped, []);
  assert.equal(plan.level, 'T0', JSON.stringify(plan.impactReasons));
});

test('registry maps server test support files and top-level game modules that are reached as importers of changed code', async (t) => {
  // 66 号接力验证时，计划被「未映射的验证输入」挡住：这两类文件只在依赖遍历里作为调用方出现，登记表没有规则
  assert.deepEqual(classify('game-server/tests/helpers.ts'), { level: 1, domains: ['server'], test: true });
  assert.deepEqual(classify('game-client/src/weatherEnvironment.ts'), { level: 2, domains: ['core'] });
  assert.equal(classify('game-client/src/game.ts').broad, true, 'the shell modules keep their own classification');

  const { root, put } = init(t);
  put('game-server/src/kitchen.ts', 'export const kitchen = 1;');
  put('game-server/tests/helpers.ts', "import '../src/kitchen';\nexport const fresh = () => ({});");
  put('game-server/tests/kitchen/kitchen66.test.ts', "import '../helpers';");
  put('game-client/src/core/scene/wind.ts', 'export const wind = 1;');
  put('game-client/src/weatherEnvironment.ts', "export { wind } from './core/scene/wind';");
  put('game-client/src/activities/home/kitchenView.ts', "export { wind } from '../../weatherEnvironment';");
  put('game-client/tests/unit/homeKitchenView.test.ts', "import '../../src/activities/home/kitchenView';");
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'fixture importers']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  put('game-server/src/kitchen.ts', 'export const kitchen = 2;');
  put('game-client/src/core/scene/wind.ts', 'export const wind = 2;');
  const plan = await createPlan({ root, base });
  assert.deepEqual(plan.unmapped, []);
  assert.deepEqual(plan.blocked, []);
  // 它们只是调用方：按自己的规则记账，不因为被改动的源码变成「未映射」的 T3
  assert.deepEqual(
    ['game-server/tests/helpers.ts', 'game-client/src/weatherEnvironment.ts'].map((path) => plan.impactReasons.find((entry) => entry.path === path)),
    [
      { path: 'game-server/tests/helpers.ts', reason: 'Imports game-server/src/kitchen.ts', level: 'T1', domains: ['server'] },
      { path: 'game-client/src/weatherEnvironment.ts', reason: 'Imports game-client/src/core/scene/wind.ts', level: 'T2', domains: ['core'] },
    ],
  );
});

test('registry gives the home and supermarket tests that had no domain their module', () => {
  // 小屋 / 超市自己的规格和单测以前落到 legacy：按域选（--scope / --only）时漏掉
  for (const file of ['home/63-home-regressions.spec.ts', 'home/home-partition.spec.ts']) {
    assert(testDomains('game-client/tests/e2e/' + file).includes('home'), file);
  }
  assert(testDomains('game-client/tests/e2e/supermarket/market-spatial.spec.ts').includes('supermarket'));
  const unit = (file, domain) => assert(businessDomains('game-client/tests/unit/' + file).includes(domain), file + ' → ' + domain);
  unit('home/slidingPartition.test.ts', 'home');
  unit('supermarket/marketSpatial.test.ts', 'supermarket');
  unit('movement/runCadence.test.ts', 'movement');
  unit('inventory/doc66StockTransfer.test.ts', 'inventory');
  unit('voice/doc63Runtime.test.ts', 'voice');
  assert.deepEqual(businessDomains('game-client/tests/e2e/kitchen/bakery.doc66-stock.spec.ts'), ['kitchen']);
  // --only 用同一条归类：服务端单测归 server，其余按游戏两端的测试表
  assert.deepEqual(scopeDomains('game-server/tests/kitchen/kitchen66.test.ts'), ['server']);
  assert.deepEqual(scopeDomains('game-client/tests/unit/home/homeMenuAndSpeech.test.ts'), ['home']);
});

test('--only takes registered domains, expands active, refuses everything else before any work starts, and never forces the shared domains', async (t) => {
  assert.deepEqual(parseOnlyDomains('home, supermarket ,home'), ['home', 'supermarket']);
  assert.deepEqual(parseOnlyDomains(['supermarket', 'server', 'core']), ['supermarket', 'server', 'core']);
  assert.deepEqual(parseOnlyDomains(['active']), scenes);
  assert.deepEqual(parseOnlyDomains(), []);
  for (const bad of ['all', 'garden', 'Home']) {
    assert.throws(() => parseOnlyDomains([bad]), /--only/, bad);
    assert.throws(() => validateVerificationOptions({ only: [bad] }), /--only/, bad);
  }
  assert.equal(validateVerificationOptions({ only: ['home'] }), undefined);
  // core / integration / legacy / platform 只用来筛：写了也不算显式范围，纯文档的改动还是只跑文档检查
  const { root, put } = init(t);
  put('docs/说明.md', '# Changed\n');
  for (const domain of ['core', 'integration', 'legacy', 'platform']) {
    const plan = await createPlan({ root, only: [domain] });
    assert.equal(plan.level, 'T0', domain);
    assert.deepEqual(plan.tests.map(({ id }) => id), ['docs'], domain);
    assert.deepEqual(plan.only, [domain]);
  }
});

test('--scope core runs its shared tests without selecting active scene entries', async (t) => {
  const { root, put } = init(t);
  const unit = 'game-client/tests/unit/core/newRule.test.ts';
  put(unit);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'core test fixture']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  const core = await createPlan({ root, base, scopes: ['core'] });
  assert.deepEqual(core.domains, ['core']);
  assert.deepEqual(core.tests.find(({ id }) => id === 'game-unit').files, [unit]);
  assert(!core.tests.some(({ id }) => id === 'game-e2e'));
  const active = await createPlan({ root, base, scopes: ['active'] });
  assert(active.tests.find(({ id }) => id === 'game-e2e').files.includes('game-client/tests/e2e/town/town.spec.ts'));
});

test('--only keeps the named domains and the mandatory regression files, leaves the static and build phases alone, and lists what it left out', async (t) => {
  const { root, put } = init(t);
  put('game-client/src/activities/home/dining.ts');
  put('game-client/tests/unit/home/homeDining.test.ts', "import '../../../src/activities/home/dining';");
  put('game-client/src/core/scene/movement/gait.ts');
  put('game-client/tests/unit/movement/doc54Gait.test.ts', "import '../../../src/core/scene/movement/gait';");
  put('game-server/src/save/saves.ts');
  put('game-server/tests/save/saves.test.ts', "import '../../src/save/saves';");
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'module fixture']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  for (const file of ['game-client/src/activities/home/dining.ts', 'game-client/src/core/scene/movement/gait.ts', 'game-server/src/save/saves.ts', 'game-server/tests/save/saves.test.ts', 'game-client/src/scenes/bank/bank.ts']) {
    put(file, 'export const changed = 2;');
  }
  const taskId = 'bug-20261222-000000aa';
  put(`tools/testing/regressions/${taskId}.json`, JSON.stringify({
    schemaVersion: 1, taskId,
    bugs: [{ id: 'guard', domain: 'bank', trigger: 't', expected: 'e', rootCause: 'r', tests: [{ runner: 'vitest', file: 'game-client/tests/unit/bank/doc37M5M6Bank.test.ts', case: '守卫', kind: 'strengthened' }] }],
  }));
  const files = (plan, id) => plan.tests.find((phase) => phase.id === id)?.files ?? [];
  const mandatory = 'game-client/tests/unit/bank/doc37M5M6Bank.test.ts';
  const all = await createPlan({ root, base, regressionTaskId: taskId });
  assert.equal('only' in all, false, 'without --only the plan has no such field');
  assert(files(all, 'game-unit').includes('game-client/tests/unit/movement/doc54Gait.test.ts'));
  assert(files(all, 'game-e2e').includes('game-client/tests/e2e/bank/bank.spec.ts'));

  const modules = await createPlan({ root, base, regressionTaskId: taskId, only: 'home, server, supermarket ,home' });
  assert.deepEqual(modules.only, ['home', 'server', 'supermarket']);
  assert(files(modules, 'server-unit').includes('game-server/tests/save/saves.test.ts'));
  for (const id of ['game-unit', 'game-e2e']) {
    for (const file of files(modules, id)) assert(scopeDomains(file).some((domain) => modules.only.includes(domain)) || file === mandatory, file);
  }
  assert(files(modules, 'game-e2e').includes('game-client/tests/e2e/home/home.spec.ts'));
  assert(!files(modules, 'game-e2e').includes('game-client/tests/e2e/supermarket/supermarket.spec.ts'));
  const explicit = await createPlan({ root, base, scopes: ['supermarket'], only: ['supermarket'] });
  assert(files(explicit, 'game-e2e').includes('game-client/tests/e2e/supermarket/supermarket.spec.ts'));
  // 强制回归缩不掉；别的域的测试不跑
  assert(files(modules, 'game-unit').includes(mandatory));
  assert(!files(modules, 'game-unit').includes('game-client/tests/unit/movement/doc54Gait.test.ts'));
  assert(!files(modules, 'game-e2e').includes('game-client/tests/e2e/bank/bank.spec.ts'));
  assert.deepEqual(modules.blocked, [], 'the scene left out must not trip the standalone-entry check');
  // 类型检查和构建不筛：部署要过的是它们
  const gates = (plan) => plan.tests.filter((phase) => phase.kind === 'static' || phase.kind === 'build').map(({ id }) => id);
  assert.deepEqual(gates(modules), gates(all));
  // 被筛掉的如实列出来，并和隔离（Quarantined）分开
  const leftOut = modules.deferred.filter((entry) => entry.only);
  assert.deepEqual(leftOut.map(({ test }) => test), ['game-client/tests/e2e/bank/bank.spec.ts', 'game-client/tests/unit/movement/doc54Gait.test.ts']);
  assert(leftOut.every(({ reason, changed }) => reason.includes('--only home,server,supermarket') && changed === undefined));
  assert.deepEqual(modules.deferred.filter((entry) => entry.test && !entry.only), []);
  // 证据键和标签都带着这次的范围：--only 的证据不会被当成整份专项的证据
  const context = {};
  assert.notEqual(evidenceKey(modules, context), evidenceKey(all, context));
  assert.equal(verificationPlanLabel(modules), all.level + ' · focused · only home, server, supermarket');
  assert.equal(verificationPlanLabel(all), all.level + ' · focused · ' + all.domains.join(', '));

  // 服务端不在点名里：它的单测不跑，这次改过的服务端测试单独标出来；类型检查照跑
  const home = await createPlan({ root, base, regressionTaskId: taskId, only: ['home'] });
  assert.equal(home.tests.some(({ id }) => id === 'server-unit'), false, '服务端单测一个不剩时这个阶段整个不出现');
  assert(home.tests.some(({ id }) => id === 'server-typecheck'));
  assert.deepEqual(home.deferred.filter((entry) => entry.changed).map(({ test }) => test), ['game-server/tests/save/saves.test.ts']);
  assert.deepEqual(home.only, ['home']);
});

test('--only takes the dynamic visual runners of other domains out together with their cases and re-keys the selection', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const character = { path: 'game-client/src/renderers/actor/character.ts', status: 'M' };
  const plan = dynamicVisualPlan(root, { changedFiles: [character], coverage: 'domain' });
  // 服饰公共层改了：公共底层的服饰单测 runner（core）和小屋里的服饰规格（home）都被选中
  assert(plan.runners.some((runner) => runner.file === 'game-client/tests/unit/rendering/doc55Garments.test.ts' && runner.count > 0));
  assert(plan.runners.some((runner) => runner.file === 'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts' && runner.count > 0));
  const kept = restrictDynamicVisual(plan, (file) => scopeDomains(file).includes('home'));
  assert(kept.runners.length < plan.runners.length);
  assert(kept.runners.every((runner) => scopeDomains(runner.file).includes('home')));
  assert(kept.runners.some((runner) => runner.file === 'game-client/tests/e2e/home/home.dynamic-visual-garments.spec.ts' && runner.count > 0));
  const keptCases = new Set(kept.runners.flatMap((runner) => runner.caseIds ?? []));
  assert.deepEqual(kept.caseIds, plan.caseIds.filter((id) => keptCases.has(id) || plan.notApplicable.includes(id)));
  assert.equal(kept.caseCount, kept.caseIds.length);
  assert.equal(kept.affectedCaseCount, plan.affectedCaseCount, '这次改动实际影响多少 case 不因为筛掉而变');
  assert(kept.caseCount < plan.caseCount);
  assert.notEqual(kept.selectionKey, plan.selectionKey, '证据键的动态段按剩下的 runner 重算');
  assert.equal(restrictDynamicVisual(plan, () => true), plan, '一个都没筛掉时原样返回');
});
