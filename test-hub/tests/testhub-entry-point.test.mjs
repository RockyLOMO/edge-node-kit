// TestHub 主入口判定（isMainModuleEntry）回归测试：
// - 统一经 realpath 穿透符号链接/junction 目录与 Windows 盘符大小写差异；
// - 真实子进程回归：argv[1] 经 junction 目录传入时，agent.mjs 与 cli.mjs 必须真正进入 main()，不得静默 exit 0。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainModuleEntry } from '../entry-point.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

function makeTemp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    // Node rmSync 按 lstat 处理 symlink/junction 本身，不穿透进入被链接目录
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  });
  return dir;
}

test('isMainModuleEntry 支持直接路径、Windows 大小写差异与 junction/符号链接父目录，拒绝不同脚本与无效入参', (t) => {
  const base = makeTemp(t, 'th-entry-unit-');
  const realDir = join(base, 'real-agent');
  mkdirSync(realDir, { recursive: true });
  const realScript = join(realDir, 'agent.mjs');
  writeFileSync(realScript, '// dummy entry\n', 'utf8');
  const linkDir = join(base, 'link-agent');
  symlinkSync(realDir, linkDir, LINK_TYPE);

  const moduleUrl = pathToFileURL(realScript).href;
  assert.equal(isMainModuleEntry(moduleUrl, realScript), true, '直接路径命中');
  if (process.platform === 'win32') {
    assert.equal(isMainModuleEntry(moduleUrl, realScript.toUpperCase()), true, 'Windows 盘符/路径大小写不同仍命中');
  }
  assert.equal(isMainModuleEntry(moduleUrl, join(linkDir, 'agent.mjs')), true, '经 junction/symlink 父目录的 argv[1] 必须穿透匹配真实路径');

  assert.equal(isMainModuleEntry(moduleUrl, join(linkDir, 'other.mjs')), false, '不同脚本名不匹配');
  assert.equal(isMainModuleEntry(moduleUrl, join(base, 'does-not-exist.mjs')), false, '不存在的路径不匹配');
  assert.equal(isMainModuleEntry(moduleUrl, ''), false, '空 entry 返回 false');
  assert.equal(isMainModuleEntry(moduleUrl, null), false, '非字符串 entry 返回 false');
});

test('真实子进程：agent.mjs 经 junction 路径作为 argv[1] 仍执行 main()（Xsy-PC D:\\.runtime->E:\\.runtime 回归）', (t) => {
  const base = makeTemp(t, 'th-entry-agent-sub-');
  const linkDir = join(base, 'link-testagent');
  symlinkSync(join(REPO_ROOT, 'test-hub', 'testagent'), linkDir, LINK_TYPE);
  const viaLink = join(linkDir, 'agent.mjs');

  const noArgs = spawnSync(process.execPath, [viaLink], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(noArgs.status, 2, `argv[1] 带 junction 路径时必须进入 main() 并报 usage(exit 2)，实际 status=${noArgs.status} stderr=${noArgs.stderr}`);
  assert.ok(noArgs.stderr.includes('usage: node agent.mjs <config.json>'), `stderr 应含 usage：${noArgs.stderr}`);

  const badCfg = spawnSync(process.execPath, [viaLink, join(base, 'missing-agent.json')], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(badCfg.status, 2, `传入不存在配置文件也应进入 main() 的配置读取分支：status=${badCfg.status} stderr=${badCfg.stderr}`);
  assert.ok(badCfg.stderr.includes('config error:'), `stderr 应含 config error：${badCfg.stderr}`);
});

test('真实子进程：cli.mjs 经 junction 路径作为 argv[1] 仍执行 CLI 入口', (t) => {
  const base = makeTemp(t, 'th-entry-cli-sub-');
  const linkDir = join(base, 'link-testhub');
  symlinkSync(join(REPO_ROOT, 'test-hub'), linkDir, LINK_TYPE);
  const viaLink = join(linkDir, 'cli.mjs');

  const r = spawnSync(process.execPath, [viaLink, 'help'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.equal(r.status, 0, `cli.mjs 经 junction 运行 help 应退出码 0：status=${r.status} stderr=${r.stderr}`);
  assert.ok(r.stdout.includes('cli-config') || r.stdout.includes('run'), `help 应输出用法正文：${r.stdout.slice(0, 200)}`);
});
