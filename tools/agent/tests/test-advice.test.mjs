import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { discard } from '../../testing/tests/support/discard.mjs';
import { git } from '../../testing/git.mjs';

const agent = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const verify = fileURLToPath(new URL('../../testing/distribute.mjs', import.meta.url));
const planPath = 'docs/68-示例.md';
const product = 'game-client/src/core/scene/clock/worldClock.ts';
const previous = 'game-client/tests/unit/clock/hours.test.ts';

function fixture(t) {
  const parent = join(tmpdir(), 'ai', 'advice-entry-fixtures');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'case-'));
  t.after(() => discard(root));
  const put = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  git(root, ['init', '-qb', 'main']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['config', 'user.email', 'fixture@example.invalid']);
  put('.gitignore', '.worktrees/\n');
  put(planPath, '# 验证营业时间\n\n调整 `game-client/src/core/scene/clock/worldClock.ts` 的营业边界。\n新增 `game-client/tests/unit/flatOpening.test.ts` 与 `game-client/tests/unit/clock/opening.test.ts`。\n\n正文标记 no-verbatim-plan-dump\n');
  put(product, 'export const cutoff = 19;\n');
  put(previous, "import { cutoff } from '../../../src/core/scene/clock/worldClock';\n"
    + "it('营业到点关店', () => expect(cutoff).toBe(19));\n");
  git(root, ['add', '--', '.']);
  git(root, ['commit', '-qm', 'Fixture']);
  git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  const run = (script, ...args) => execFileSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
  return { root, put, run };
}

test('task preview includes the same clock advice for the plan and a Bug file hint', (t) => {
  const { root, run } = fixture(t);
  const newTask = (...args) => JSON.parse(run(agent, 'new', '--path', join(root, '.worktrees', 'advice'), ...args));
  const plan = newTask('--plan', planPath);
  const bug = newTask('--bug', '--title', '超市营业到点不关门', '--file', product, '--file', previous);
  const titleOnly = newTask('--bug', '--title', '超市营业到点不关门');
  const badPath = newTask('--bug', '--title', '补营业时间测试', '--file', 'game-client/tests/unit/flatOpening.test.ts');
  for (const report of [plan, bug]) {
    assert.equal(report.dryRun, true);
    assert.equal(report.applied, false);
    assert.equal(existsSync(report.worktreePath), false);
    const clock = report.testAdvice.domains.find(({ domain }) => domain === 'clock');
    assert.ok(clock);
    assert.ok(clock.existingCases.some(({ file }) => file === previous));
  }
  assert.ok(titleOnly.testAdvice.domains.some(({ domain }) => domain === 'supermarket'));
  for (const report of [plan, badPath]) {
    assert.deepEqual(report.testAdvice.placementIssues.map(({ path }) => path), ['game-client/tests/unit/flatOpening.test.ts']);
  }
  assert.equal(git(root, ['status', '--porcelain']).trim(), '');
  assert.ok(!JSON.stringify(plan.testAdvice).includes('no-verbatim-plan-dump'));
  const applied = newTask('--plan', planPath, '--apply');
  assert.equal(applied.status, 'running');
  assert.equal(existsSync(applied.worktreePath), true);
  assert.deepEqual(applied.testAdvice, plan.testAdvice);
});

test('verify preview attaches advice outside the execution plan and prints a concise summary', (t) => {
  const { put, run } = fixture(t);
  put(product, 'export const cutoff = 20;\n');
  put('game-client/tests/unit/flatOpening.test.ts', "it('营业开放', () => {});\n");
  put('game-client/tests/unit/clock/opening.test.ts', "it('营业开放', () => {});\n");
  const result = JSON.parse(run(verify, '--dry-run', '--local-only', '--json'));
  assert.equal(result.status, 'planned');
  assert.ok(result.testAdvice.domains.some(({ domain }) => domain === 'clock'));
  assert.deepEqual(result.testAdvice.placementIssues.map(({ path }) => path), ['game-client/tests/unit/flatOpening.test.ts']);
  assert.ok(!Object.hasOwn(result.fullPlan, 'testAdvice'));
  const human = run(verify, '--dry-run', '--local-only');
  assert.match(human, /测试设计建议/);
  assert.match(human, /clock · /);
  assert.match(human, /目录建议 · game-client\/tests\/unit\/flatOpening\.test\.ts/);
});
