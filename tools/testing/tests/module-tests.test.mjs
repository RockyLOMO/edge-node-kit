import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { formatTestAdvice, moduleTests, newAdvicePaths, testAdvice } from '../module-tests.mjs';
import { presentWorkspaceFiles } from '../git.mjs';
import { frozenSpecs, placementIssues } from '../registry.mjs';
import { discard } from './support/discard.mjs';

const FILES = [
  'game-client/src/scenes/home/home.ts',
  'game-client/tests/unit/home/homeMenuAndSpeech.test.ts',
  'game-client/tests/unit/actor/doc55Rig.test.ts',
  'game-client/tests/unit/inventory/doc66StockTransfer.test.ts',
  'game-client/tests/e2e/home/home.spec.ts',
  'game-client/tests/e2e/supermarket/supermarket.spec.ts',
  'game-client/tests/e2e/bank/bank.spec.ts',
  'game-server/tests/save/saves.test.ts',
  'game-server/tests/helpers.ts',
];

test('module-tests lists the tests of the named domains by phase, classified the same way --only classifies them', () => {
  const manifest = { runners: [{ file: 'game-client/tests/e2e/home/home.spec.ts', kind: 'e2e' }] };
  assert.deepEqual(moduleTests(FILES, ['home'], manifest), {
    domains: ['home'],
    'game-unit': [{ file: 'game-client/tests/unit/home/homeMenuAndSpeech.test.ts', domains: ['home'] }],
    'game-e2e': [{ file: 'game-client/tests/e2e/home/home.spec.ts', domains: ['home'], dynamic: true }],
    'server-unit': [],
  });
  // 一个测试可以同时属于两个域；服务端单测归 server；测试辅助文件和源码不是测试
  assert.deepEqual(moduleTests(FILES, ['supermarket', 'server', 'core', 'inventory'], null), {
    domains: ['supermarket', 'server', 'core', 'inventory'],
    'game-unit': [
      { file: 'game-client/tests/unit/actor/doc55Rig.test.ts', domains: ['core'] },
      { file: 'game-client/tests/unit/inventory/doc66StockTransfer.test.ts', domains: ['inventory'] },
    ],
    'game-e2e': [{ file: 'game-client/tests/e2e/supermarket/supermarket.spec.ts', domains: ['supermarket'] }],
    'server-unit': [{ file: 'game-server/tests/save/saves.test.ts', domains: ['server'] }],
  });
  assert.deepEqual(moduleTests(FILES, ['bank'], null)['game-e2e'], [{ file: 'game-client/tests/e2e/bank/bank.spec.ts', domains: ['bank'] }]);
  for (const bad of [['garden'], ['all'], []]) assert.throws(() => moduleTests(FILES, bad, null), /--only|域/, JSON.stringify(bad));
});

test('module-tests prints the current test files of the home and supermarket modules from anywhere in the repo', () => {
  const cli = fileURLToPath(new URL('../module-tests.mjs', import.meta.url));
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const options = { cwd: root, encoding: 'utf8', timeout: 60_000, windowsHide: true };
  const text = spawnSync(process.execPath, [cli, 'home', 'supermarket'], options);
  assert.equal(text.status, 0, text.stderr);
  for (const file of ['game-client/tests/e2e/home/home.spec.ts', 'game-client/tests/e2e/supermarket/supermarket.spec.ts', 'game-client/tests/e2e/kitchen/home.dynamic-visual-kitchen.spec.ts', 'game-client/tests/e2e/supermarket/supermarket.doc66-flour.spec.ts']) {
    assert(text.stdout.includes(file), file);
  }
  assert(!text.stdout.includes('game-client/tests/e2e/bank/bank.spec.ts'), '别的模块的测试不列');
  assert.match(text.stdout, /home\.dynamic-visual-kitchen\.spec\.ts[^\n]*动态视觉/, '按 case 选择的动态视觉规格标出来');
  const json = spawnSync(process.execPath, [cli, 'home,supermarket,server', '--json'], options);
  assert.equal(json.status, 0, json.stderr);
  const listed = JSON.parse(json.stdout);
  assert.deepEqual(listed.domains, ['home', 'supermarket', 'server']);
  assert(listed['server-unit'].some((entry) => entry.file === 'game-server/tests/kitchen/kitchen66.test.ts'));
  assert.deepEqual(listed['game-e2e'].find((entry) => entry.file === 'game-client/tests/e2e/supermarket/supermarket.spec.ts').domains, ['supermarket']);
  const refused = spawnSync(process.execPath, [cli, 'garden'], options);
  assert.equal(refused.status, 2, refused.stderr);
});

test('active product tests live in registered business directories', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const historical = new Set(['game-client/tests/e2e/14-n0.spec.ts']);
  const active = presentWorkspaceFiles(root).filter(file =>
    /^(?:game-client\/tests\/(?:e2e|unit)|game-server\/tests)\/.*\.(?:spec|test)\.ts$/.test(file)
    && !frozenSpecs.test(file) && !historical.has(file));
  assert.deepEqual(placementIssues(active), []);
});

test('mapped placement only checks new paths and the destination of renames', () => {
  const changes = [
    { status: 'M', path: 'game-client/tests/unit/existing.test.ts' },
    { status: 'D', path: 'game-client/tests/unit/removed.test.ts' },
    { status: 'R100', oldPath: 'game-client/tests/unit/clock/renamed.test.ts', path: 'game-client/tests/unit/renamed.test.ts' },
    { status: '?', path: 'game-client/tests/unit/new.test.ts' },
    { status: 'A', path: 'game-client/tests/unit/clock/placed.test.ts' },
  ];
  assert.deepEqual(placementIssues(newAdvicePaths(changes)).map(({ path }) => path), [
    'game-client/tests/unit/renamed.test.ts', 'game-client/tests/unit/new.test.ts',
  ]);
});

test('test advice recommends real cases by domain and flags duplicate titles with locations', t => {
  const root = mkdtempSync(join(tmpdir(), 'xw-test-advice-'));
  t.after(() => discard(root));
  const clock = 'game-server/src/clock/clock.ts';
  const reuse = 'game-server/tests/clock/existing.test.ts';
  const added = 'game-server/tests/clock/new.test.ts';
  const unrelated = 'game-server/tests/inventory/existing.test.ts';
  const title = '世界时钟到期边界应解除覆盖';
  for (const [file, contents] of [
    [reuse, `import { at } from '../../src/clock/clock.ts';\n\nit('${title}', () => {});\nit.skip('skip', () => {});\nit('冻结 @frozen-device', () => {});`],
    [added, `it('${title}', () => {});`],
    [unrelated, `it('${title}', () => {});`],
  ]) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  const files = [clock, unrelated, reuse, added];
  const task = `修改 \`${clock}\`。\n|A01|R-01|世界时钟到期边界应解除覆盖。|\n|A02|R-02|另外一种操作。|\n|A04|R-04|开关门边界和班次。|\n|A11|延后关门并回滚。|`;
  const advice = testAdvice({ root, files, text: task, changedTests: [added] });
  const [result] = advice.domains;
  assert.equal(advice.foundBy, 'paths');
  assert.equal(result.domain, 'clock');
  assert.deepEqual(result.sourcePaths, [clock]);
  assert.deepEqual(result.suggestedDirectories, ['game-server/tests/clock/']);
  assert.deepEqual(result.acceptance.map(({ id }) => id), ['A01', 'A04', 'A11']);
  assert.deepEqual(advice.unassignedAcceptance.map(({ id }) => id), ['A02']);
  assert(result.checks.some(({ kind }) => kind === 'boundary'));
  assert.deepEqual(result.existingCases.find(({ file }) => file === reuse), { file: reuse, line: 3, title, reason: '直接导入改动源码' });
  assert(result.existingCases.every(({ title, file }) => file !== unrelated && !/skip|冻结/.test(title)));
  assert.deepEqual(result.duplicateCandidates, [{
    file: reuse, line: 3, title, reason: '本次改动与已有用例标题一致', matchedCase: { file: added, line: 1, title },
  }]);
  assert.match(formatTestAdvice(advice).join('\n'), /可能重复.*existing\.test\.ts:3/);
  assert.deepEqual(moduleTests(files, ['clock'])['server-unit'].map(({ file }) => file), [reuse, added]);
  const beforeEditing = testAdvice({ root, files: [clock, reuse], text: title });
  assert.equal(beforeEditing.foundBy, 'keywords');
  assert.equal(beforeEditing.domains[0].duplicateCandidates[0].matchedText, title);
  assert.equal(testAdvice({ root, files, text: '调整一下' }).foundBy, 'unknown');
});

test('title-only advice distinguishes service, clock, navigation and movement', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  for (const [text, domain] of [
    ['门店营业时无法新开工单', 'service'],
    ['世界时钟跨日后不更新', 'clock'],
    ['寻路路线碰撞后不绕开障碍', 'navigation'],
    ['步行时步态突然加速', 'movement'],
  ]) {
    const advice = testAdvice({ root, files: [], text });
    assert.deepEqual(advice.domains.map(entry => entry.domain), [domain], text);
  }
});

test('test advice ranks the reported behavior, leaves broad paths unresolved, and finds same-file duplicate literals', t => {
  const root = mkdtempSync(join(tmpdir(), 'xw-test-advice-'));
  t.after(() => discard(root));
  const market = 'game-client/src/core/service/venues/supermarket.ts';
  const existing = 'game-client/tests/unit/supermarket/closed.test.ts';
  const unrelated = 'game-client/tests/unit/supermarket/a-retry.test.ts';
  const crossDomain = 'game-server/tests/clock/shopHours.test.ts';
  const broad = ['game-client/src/main.ts', 'shared/protocol.ts', 'game-server/src/db.ts'];
  for (const [file, contents] of [
    [existing, "it('打烊后重复结算应拒绝', () => {});\nit('打烊后重复结算应拒绝', () => {});\nit.each([1, 2])('参数化测试 %s', () => {});\nit(`循环用例 ${n}`, () => {});\nit(`循环用例 ${n}`, () => {});"],
    [unrelated, "it('NPC 租约失败时重试', () => {});"],
    [crossDomain, "it('超市打烊后可以结账', () => {});"],
  ]) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  const advice = testAdvice({
    root, files: [market, existing, unrelated, crossDomain], paths: [market, ...broad], text: '超市打烊后重复结算', changedTests: [existing],
  });
  assert.deepEqual(advice.domains.map(({ domain }) => domain), ['supermarket']);
  assert.deepEqual(advice.unmappedPaths, broad.toSorted((a, b) => a.localeCompare(b, 'en')));
  const [domain] = advice.domains;
  assert.equal(domain.existingCases[0].file, existing);
  assert(domain.existingCases.some(({ file, reason }) => file === crossDomain && reason === '用例标题命中领域和行为'));
  assert.deepEqual(domain.checks.map(({ kind }) => kind), ['behavior', 'boundary', 'concurrency']);
  assert.equal(domain.duplicateCandidates.length, 1);
  assert.equal(domain.duplicateCandidates[0].line, 1);
  assert.equal(domain.duplicateCandidates[0].matchedCase.line, 2);
});
