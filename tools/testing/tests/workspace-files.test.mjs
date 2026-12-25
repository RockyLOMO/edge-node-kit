/**
 * 工作区文件清单里「实际在磁盘上」的那一部分（2026-12-21）。
 *
 * 以前生成计划时对工作区的每个文件各调一次 existsSync，为的是剔掉「还被跟踪着、但磁盘上已经删了」的文件。
 * 两万多个文件逐个查，本机 1.1 秒；文件属性查询慢的机器（gj-pc）要 28 秒，测试服的就绪检查因此超时，那一台每一轮都被排除。
 * 现在问一次 git 哪些被跟踪的文件不在了。这里核对它在各种工作区状态下和逐个查的旧写法结果相同：没改动的、
 * 删了没暂存的、删了并暂存的、新建还没跟踪的、被忽略的、被目录顶掉的同名文件；并且不管工作区有多少文件，都不再逐个查。
 */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { git, presentWorkspaceFiles, workspaceFiles } from '../git.mjs';
import { discard } from './support/discard.mjs';

/** 一个临时 git 仓库，提交一次；返回仓库根目录。身份写在每条命令上，不读本机的 git 配置 */
function repository(t) {
  const root = mkdtempSync(join(tmpdir(), 'xw-workspace-files-'));
  t.after(() => discard(root));
  const run = (...args) => git(root, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args]);
  const put = (path, text = 'x') => {
    mkdirSync(join(root, join(path, '..')), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  run('init', '--quiet');
  put('.gitignore', 'ignored.log\n');
  put('kept.js');
  put('deleted-unstaged.js');
  put('deleted-staged.js');
  put('replaced-by-dir.js');
  put('src/nested.js');
  run('add', '.');
  run('commit', '--quiet', '-m', 'init');
  return { root, run, put };
}

/** 旧写法：逐个文件查是否存在。留着当对照 */
const byExistence = (root) => workspaceFiles(root).filter((path) => existsSync(join(root, path)));

test('workspace files: tracked files deleted from the working tree are left out and everything on disk is kept, exactly as checking each file did', (t) => {
  const { root, run, put } = repository(t);
  assert.deepEqual(presentWorkspaceFiles(root), ['.gitignore', 'deleted-staged.js', 'deleted-unstaged.js', 'kept.js', 'replaced-by-dir.js', 'src/nested.js'], '没改动时全部保留');

  rmSync(join(root, 'deleted-unstaged.js'));
  run('rm', '--quiet', '--cached', 'deleted-staged.js');
  rmSync(join(root, 'deleted-staged.js'));
  put('new-untracked.js');
  put('ignored.log');
  rmSync(join(root, 'replaced-by-dir.js'));
  mkdirSync(join(root, 'replaced-by-dir.js'));

  const expected = ['.gitignore', 'kept.js', 'new-untracked.js', 'replaced-by-dir.js', 'src/nested.js'];
  assert.deepEqual(presentWorkspaceFiles(root), expected);
  assert.deepEqual(byExistence(root), expected, '对照：逐个查的旧写法');
});

test('workspace files: a file restored after being deleted comes back, in the index and on disk alike', (t) => {
  const { root, run } = repository(t);
  rmSync(join(root, 'kept.js'));
  assert.equal(presentWorkspaceFiles(root).includes('kept.js'), false);
  run('checkout', '--quiet', '--', 'kept.js');
  assert.equal(presentWorkspaceFiles(root).includes('kept.js'), true);
  assert.deepEqual(presentWorkspaceFiles(root), byExistence(root));
});

test('workspace files: asks git which tracked files are gone, however many files the workspace has — never one existence check per file', (t) => {
  const { root, put, run } = repository(t);
  // 两百个文件。真仓库里是两万多个：逐个查在文件属性查询慢的机器（gj-pc）上要 28 秒，测试服的就绪检查因此超时
  for (let index = 0; index < 200; index += 1) put(`many/file-${index}.js`);
  run('add', '.');
  const calls = { existsSync: 0, git: 0 };
  const original = { existsSync: fs.existsSync, execFileSync: childProcess.execFileSync };
  fs.existsSync = (...args) => { calls.existsSync += 1; return original.existsSync(...args); };
  childProcess.execFileSync = (...args) => { calls.git += 1; return original.execFileSync(...args); };
  // git.mjs 用的是按名导入：改了内置模块的属性要同步一次，它那边拿到的才是这里数着数的这一个
  syncBuiltinESMExports();
  try {
    assert.equal(presentWorkspaceFiles(root).length, 206);
    assert.deepEqual(calls, { existsSync: 0, git: 2 }, '一次问哪些被跟踪的文件不在了，一次列出工作区文件');
  } finally {
    fs.existsSync = original.existsSync;
    childProcess.execFileSync = original.execFileSync;
    syncBuiltinESMExports();
  }
});
