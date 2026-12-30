// 纯 Node 基线生成器 tools/testing/update-baselines.mjs 测试（⑥）：
// - 纯逻辑契约（--check 一致/不一致/缺失、--out 不碰真实基线、problems 拒写、--list 与参数校验）全环境可跑（注入生成器桩）；
// - 真实 rolldown 打包执行 manifest-source.ts 生成动态视觉清单（不跑 vitest），与仓库提交的 manifest.json 一致，且不残留 DOM 全局变量。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { BASELINE_TARGETS, resolveRolldownEntry, runUpdateBaselines } from '../update-baselines.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function makeTmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'upd-base-test-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

const silentIo = { log() {}, error() {} };
const toLf = (s) => String(s).replace(/\r\n/g, '\n');

test('update-baselines 纯逻辑契约：--check 三分支、--out 隔离、problems 拒写、--list 与参数错误', async (t) => {
  const tmp = makeTmp(t);
  const outPath = join(tmp, 'manifest-out.json');
  const sample = '{\n  "schemaVersion": 1\n}\n';
  const sameGen = async () => ({ content: sample, problems: [] });

  assert.equal((await runUpdateBaselines(['dynamic-manifest', '--out', outPath], { io: silentIo, generateContent: sameGen })).code, 0);
  assert.equal(readFileSync(outPath, 'utf8'), sample);

  assert.equal((await runUpdateBaselines(['dynamic-manifest', '--check', '--out', outPath], { io: silentIo, generateContent: sameGen })).code, 0);
  // CRLF 换行也视为一致
  assert.equal((await runUpdateBaselines(['dynamic-manifest', '--check', '--out', outPath], { io: silentIo, generateContent: async () => ({ content: sample.replace(/\n/g, '\r\n'), problems: [] }) })).code, 0);

  // 内容漂移时 --check 返回 1 且不修改文件
  const driftGen = async () => ({ content: sample.replace('"schemaVersion": 1', '"schemaVersion": 2'), problems: [] });
  assert.equal((await runUpdateBaselines(['dynamic-manifest', '--check', '--out', outPath], { io: silentIo, generateContent: driftGen })).code, 1);
  assert.equal(readFileSync(outPath, 'utf8'), sample, '--check 不写文件');

  // 文件不存在时 --check 返回 1
  assert.equal((await runUpdateBaselines(['dynamic-manifest', '--check', '--out', join(tmp, 'missing.json')], { io: silentIo, generateContent: sameGen })).code, 1);

  // 生成 problems 非空时拒绝写盘
  const badGen = async () => ({ content: 'x', problems: ['case orphan has no runner'] });
  assert.equal((await runUpdateBaselines(['dynamic-manifest', '--out', join(tmp, 'bad.json')], { io: silentIo, generateContent: badGen })).code, 1);
  assert.equal(existsSync(join(tmp, 'bad.json')), false);

  // --list、未知 target、多余参数
  const lines = [];
  assert.equal((await runUpdateBaselines(['--list'], { io: { log: (m) => lines.push(m), error() {} } })).code, 0);
  assert.ok(lines.some((l) => l.startsWith('dynamic-manifest\t')));
  assert.ok(BASELINE_TARGETS['dynamic-manifest']);
  assert.equal((await runUpdateBaselines(['no-such-target'], { io: silentIo })).code, 2);
  assert.equal((await runUpdateBaselines([], { io: silentIo })).code, 2);
  assert.equal((await runUpdateBaselines(['dynamic-manifest', '--bogus'], { io: silentIo })).code, 2);
});

test('update-baselines 多文件目标（plan55-geometry-gate）：--check 与写盘同时覆盖 .json 与同名 .md，--out 不碰仓库基线', async (t) => {
  const tmp = makeTmp(t);
  const outPath = join(tmp, 'gate.json');
  const mdPath = join(tmp, 'gate.md');
  const gen = async () => ({ content: '{"v":1}\n', extraContent: '# report\n', problems: [] });

  assert.equal((await runUpdateBaselines(['plan55-geometry-gate', '--out', outPath], { io: silentIo, generateContent: gen })).code, 0);
  assert.equal(readFileSync(outPath, 'utf8'), '{"v":1}\n');
  assert.equal(readFileSync(mdPath, 'utf8'), '# report\n');
  assert.equal((await runUpdateBaselines(['plan55-geometry-gate', '--check', '--out', outPath], { io: silentIo, generateContent: gen })).code, 0);

  // .md 漂移也要判不一致且不写文件
  writeFileSync(mdPath, '# stale\n', 'utf8');
  assert.equal((await runUpdateBaselines(['plan55-geometry-gate', '--check', '--out', outPath], { io: silentIo, generateContent: gen })).code, 1);
  assert.equal(readFileSync(mdPath, 'utf8'), '# stale\n');
});

test('update-baselines dynamic-manifest 真实 rolldown 打包：纯 Node 生成与提交基线一致且不污染全局 DOM', { timeout: 120_000 }, async (t) => {
  if (!resolveRolldownEntry(REPO_ROOT)) {
    t.skip('rolldown 未安装（无前端依赖的纯 JS 环境跳过真实打包）');
    return;
  }
  const tmp = makeTmp(t);
  const outPath = join(tmp, 'manifest-real.json');
  const committedPath = join(REPO_ROOT, 'game-client', 'tests', 'dynamic-visual', 'manifest.json');
  const committed = readFileSync(committedPath, 'utf8');

  const hadDocBefore = Object.hasOwn(globalThis, 'document');
  const docBefore = globalThis.document;
  const r1 = await runUpdateBaselines(['dynamic-manifest', '--out', outPath], { io: silentIo });
  assert.equal(r1.code, 0);
  assert.equal(r1.written, true);
  assert.ok(existsSync(outPath));
  const generated = readFileSync(outPath, 'utf8');
  assert.equal(toLf(generated), toLf(committed), '纯 Node 生成器输出与提交的 manifest.json 一致');
  assert.equal(Object.hasOwn(globalThis, 'document'), hadDocBefore, '生成后未残留 document 全局变量');
  assert.equal(globalThis.document, docBefore);
  assert.equal(readFileSync(committedPath, 'utf8'), committed, '--out 不修改仓库内真实基线');
});
