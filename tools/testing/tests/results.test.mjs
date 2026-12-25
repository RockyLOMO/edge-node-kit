/**
 * 逐条用例结果的解析（regression-evidence.mjs 的 resultDetails）：默认跳过的「按需执行」用例怎么记。
 *
 * 门禁把没声明的 skip / todo 当成阶段失败（防的是用例被悄悄跳过）。57 / 60 号带来几条平时靠环境变量才跑的
 * 维护用例（重录夹具、重生成清单），默认是 skipped——第一次进多机 verify 就把 game-unit 判成了失败，可实际上
 * 2565 条全过。约定：这类用例的标题（或所在 describe 的标题）带 `@opt-in`，记成 deferred，和 `@frozen-device`
 * 一样既不算通过也不算意外跳过；没有标记的跳过照旧拦住门禁。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { resultDetails } from '../regression-evidence.mjs';
import { discard } from './support/discard.mjs';

const fixtureParent = join(tmpdir(), 'ai', 'results-fixtures');
const E2E_FILE = 'game-client/tests/e2e/home/home.spec.ts';

function reportFile(t, data) {
  mkdirSync(fixtureParent, { recursive: true });
  const dir = mkdtempSync(join(fixtureParent, 'case-'));
  t.after(() => {
    assert.equal(dirname(dir), fixtureParent);
    discard(dir);
  });
  const file = join(dir, 'report.json');
  writeFileSync(file, JSON.stringify(data));
  return file;
}

const unitReport = (file, tests) => ({
  testResults: [{
    name: 'D:/repo/game-client/tests/unit/' + file,
    assertionResults: tests.map(([fullName, status]) => ({ fullName, status, duration: 1, failureMessages: [] })),
  }],
});

const e2eSpec = (title, status, results) => ({ file: E2E_FILE, title, tests: [{ status, results }] });

test('a skipped @opt-in unit test is deferred with a reason, and is not an undeclared skip', (t) => {
  const file = reportFile(t, unitReport('a.test.ts', [
    ['suite 跑得了的用例', 'passed'],
    ['suite UPDATE_X=1：重录夹具 @opt-in', 'skipped'],
    ['suite 手机竖屏行 @frozen-device', 'pending'],
  ]));
  const details = resultDetails({ kind: 'unit' }, file, {});
  assert.deepEqual(details.tests.map(({ status }) => status), ['passed', 'deferred', 'deferred']);
  assert.equal(details.tests[1].reason, 'On demand (@opt-in): not selected by default');
  assert.equal(details.tests[2].reason, undefined, '@frozen-device 以前没有理由，照旧不写');
  assert.equal(details.unexpectedSkips, 0);
});

test('@opt-in on the describe title covers the suite children that the runner skipped', (t) => {
  const file = reportFile(t, unitReport('b.test.ts', [
    ['生产包 game-client/dist（存在时） @opt-in 读包里的清单', 'skipped'],
    ['生产包 game-client/dist（存在时） @opt-in 生产包里没有 Lab 入口', 'skipped'],
  ]));
  const details = resultDetails({ kind: 'unit' }, file, {});
  assert.deepEqual(details.tests.map(({ status }) => status), ['deferred', 'deferred']);
  assert.equal(details.unexpectedSkips, 0);
});

test('a skip or todo without the marker is still an undeclared skip that fails the phase', (t) => {
  const file = reportFile(t, unitReport('c.test.ts', [
    ['没有标记的跳过', 'skipped'],
    ['没有标记的 todo', 'todo'],
    ['@opt-in-x 不是标记：后面必须是非词字符', 'skipped'],
  ]));
  const details = resultDetails({ kind: 'unit' }, file, {});
  assert.deepEqual(details.tests.map(({ status }) => status), ['skipped', 'todo', 'skipped']);
  assert.equal(details.unexpectedSkips, 3);
  assert.ok(details.tests.every(({ reason }) => reason === undefined));
});

test('e2e: a skipped @opt-in spec is deferred and not counted; an unmarked skip, or any test that never ran, still is', (t) => {
  const skipped = [{ duration: 0, status: 'skipped' }];
  const file = reportFile(t, { suites: [{ specs: [
    e2eSpec('按需才跑的浏览器诊断 @opt-in', 'skipped', skipped),
    e2eSpec('普通用例', 'passed', [{ duration: 5, status: 'passed' }]),
    e2eSpec('没声明的跳过', 'skipped', skipped),
    e2eSpec('门禁 fail-fast 之后没轮到的用例', 'skipped', []),
    e2eSpec('没轮到的按需用例 @opt-in', 'skipped', []),
  ] }] });
  const details = resultDetails({ kind: 'e2e' }, file, {});
  assert.deepEqual(details.tests.map(({ status }) => status), ['deferred', 'passed', 'skipped', 'notRun', 'notRun']);
  assert.equal(details.tests[0].reason, 'On demand (@opt-in): not selected by default');
  assert.equal(details.tests[2].reason, undefined);
  assert.equal(details.unexpectedSkips, 3, '没声明的跳过和没跑到的才算意外；标记不能把没跑的说成按需');
});
