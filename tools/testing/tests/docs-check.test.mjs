// 文档检查不扫收口在主检出里的任务工作区（2026-12-21 用户定）。
// .worktrees/ 被 Git 忽略，里面各任务工作区的半成品文档不该影响主检出的 docs:check；
// 对照：同样的断链放在主检出自己的 docs/ 里必须被查出来。
// 这一份是「修 bug」类的自测：用例在基线上要以断言失败，不能是加载或运行失败（见 agent.test.mjs 开头的说明）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { discard } from './support/discard.mjs';

const script = fileURLToPath(new URL('../../../scripts/check-docs.mjs', import.meta.url));
const parent = resolve(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', 'ai', '20261221', 'docs-check');
const broken = '# 半成品\n\n[断链](./missing.md)\n';

/** 一个结构齐全的最小仓库：各入口文档都在，总索引链接到三个工程的 README，冻结工程写明冻结 */
function fixture(t) {
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'case-'));
  t.after(() => {
    assert.equal(dirname(root), parent);
    discard(root);
  });
  const put = (path, text = '# 标题\n') => {
    const to = join(root, path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, text);
  };
  put('AGENTS.md');
  put('CLAUDE.md');
  put('docs/README.md', '# 总索引\n\n- [原版](game/README.md)\n- [原型](prototypes/README.md)\n');
  put('docs/common/README.md');
  put('docs/common/archive/README.md');
  put('docs/game/README.md');
  put('docs/game/archive/README.md');
  put('docs/prototypes/README.md', '# 原型\n\n冻结保留。\n');
  put('docs/prototypes/archive/README.md');
  put('.gitignore', '.worktrees/\n');
  return { root, put };
}

function check(root) {
  const result = spawnSync(process.execPath, [script, '--json'], { cwd: root, encoding: 'utf8', windowsHide: true });
  assert.equal(result.error, undefined, `docs:check did not run: ${result.stderr}`);
  return { code: result.status, report: JSON.parse(result.stdout) };
}

test('docs:check ignores the git-ignored .worktrees/ directory of the primary checkout while still checking its own docs', t => {
  const { root, put } = fixture(t);
  // 对照：断链在主检出自己的 docs/ 里，必须被查出来
  put('docs/game/half-done.md', broken);
  const control = check(root);
  assert.equal(control.code, 1, JSON.stringify(control.report.problems));
  assert.ok(control.report.problems.some(problem => problem.file === 'docs/game/half-done.md'), JSON.stringify(control.report.problems));
  rmSync(join(root, 'docs/game/half-done.md'));
  // 同一份断链放进收口的任务工作区：主检出的文档检查既不数它，也不因它失败
  put('.worktrees/bug-20261221-abcd1234/docs/game/half-done.md', broken);
  const nested = check(root);
  assert.equal(nested.report.problems.some(problem => problem.file.startsWith('.worktrees/')), false, JSON.stringify(nested.report.problems));
  assert.equal(nested.report.ok, true, JSON.stringify(nested.report.problems));
  assert.equal(nested.code, 0);
  assert.equal(nested.report.markdownFiles, control.report.markdownFiles - 1);
});
