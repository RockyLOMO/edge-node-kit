// 任务工作区的默认位置：<主检出>/.worktrees/<任务 ID>（2026-12-21 用户定；可用 XIAOWANG_WORKTREE_ROOT 覆盖）。
// 这条用例只钉住默认根目录和默认工作区路径，不碰磁盘上的真实工作区。
// 这一份是「修 bug」类的自测：顶层只静态 import 基线上就有的导出（整份命名空间），修复新加的导出在用例体里取，拿不到就断言失败。
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import * as state from '../state.mjs';
import * as tasks from '../tasks.mjs';

const override = process.env.XIAOWANG_WORKTREE_ROOT;
// 本仓库自己的主检出：只读查询，不创建、不移动任何工作区
const primary = typeof state.primaryCheckout === 'function' ? state.primaryCheckout() : undefined;
const expectedRoot = override ? resolve(override) : (primary ? join(primary, '.worktrees') : undefined);

test('the default worktree root is <primary checkout>/.worktrees', () => {
  assert.equal(typeof state.defaultWorktreeRoot, 'function');
  if (!override) {
    assert.equal(typeof state.primaryCheckout, 'function', 'state.primaryCheckout is missing: the default root is still the fixed directory outside the repository');
    assert.ok(primary, 'the primary checkout is unknown');
  }
  assert.equal(state.defaultWorktreeRoot(), expectedRoot);
});

test('a task worktree defaults to <root>/<task id> with no repository-name level', () => {
  assert.equal(typeof tasks.defaultWorktreePath, 'function');
  if (!override) assert.ok(primary, 'the primary checkout is unknown');
  assert.equal(tasks.defaultWorktreePath('bug-20261212-abcd1234', primary ?? process.cwd()), join(expectedRoot, 'bug-20261212-abcd1234'));
});
