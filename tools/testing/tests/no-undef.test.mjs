// 工具链源码里不能有没声明的名字（2026-12-18）。
//
// 现场：第三轮三机验证跑到 70 分钟，第一台机器空出来、长尾再分配真的要挪单元时，distribute.mjs 报
// `reassignments is not defined`。分发器把它当成「测试服不可用」，退回本机从头全量重跑，三台机器这一轮的结果全部作废。
// 那一行在只有真实多机运行才会走到的分支里，自测和 dry-run 都没经过。
//
// 这里用 game 工作区自带的 TypeScript（checkJs）把 tools/ 下全部 .mjs 过一遍，只看「找不到名字」（TS2304 / TS2552）。
// 别的类型提示不管：这些文件不按 TypeScript 写，没有 @types/node，Node 的全局会报成找不到（白名单里放行）。
// 2026-12-18 实测：拿修复前的 distribute.mjs 来查，正好报出那三处 reassignments；全量 tools/ 约 2 秒。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const MISSING_NAME = /error TS(?:2304|2552): Cannot find name '([^']+)'/g;
// 没有 @types/node 时 TypeScript 不认识的 Node 全局：是环境的缺口，不是代码里的错
const ENVIRONMENT_GLOBALS = new Set(['Buffer', 'require', '__dirname', '__filename', 'process', 'global', 'URLPattern']);

function sources(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(full));
    else if (entry.name.endsWith('.mjs')) out.push(relative(root, full).replaceAll('\\', '/'));
  }
  return out.sort();
}

test('tool sources never reference an undeclared name (TypeScript checkJs, TS2304 / TS2552 only)', { timeout: 180_000 }, (t) => {
  const tsc = join(root, 'game-client', 'node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(tsc)) {
    t.skip('typescript is not installed under game-client/node_modules (run npm ci first)');
    return;
  }
  const files = sources(join(root, 'tools'));
  assert.ok(files.length > 50, `expected the tool sources under tools/, found ${files.length} file(s)`);
  const result = spawnSync(process.execPath, [tsc, '--noEmit', '--allowJs', '--checkJs', '--target', 'es2023', '--module', 'nodenext',
    '--moduleResolution', 'nodenext', '--skipLibCheck', ...files], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  assert.equal(result.error, undefined, `tsc could not be started: ${result.error?.message}`);
  const output = String(result.stdout) + String(result.stderr);
  const undeclared = [...output.matchAll(MISSING_NAME)]
    .map((match) => ({ name: match[1], line: output.slice(output.lastIndexOf('\n', match.index) + 1, output.indexOf('\n', match.index)).trim() }))
    .filter(({ name }) => !ENVIRONMENT_GLOBALS.has(name));
  assert.deepEqual(undeclared.map(({ line }) => line), [], 'these names are used but never declared (the branch that uses them fails at run time)');
});
