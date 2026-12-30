// ⑦ command.mjs 与 phase-exec.mjs 测试参数收敛单源（commands.mjs）测试：
// - unitWorkerArgs 默认注入 --maxWorkers=2、显式参数不重复；
// - quarantineArgs(null, ...) 覆盖全部隔离条目（command.mjs 用），files 数组只覆盖本批文件（phase-exec.mjs 用）；
// - command.mjs 实际下发的 game-unit/game-e2e 子进程参数带默认 worker 上限与隔离清单过滤，--list 预览保持纯净。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { quarantineArgs, unitWorkerArgs } from '../commands.mjs';
import { runCommandCli } from '../command.mjs';
import { quarantine } from '../registry.mjs';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const silentIo = { log() {}, error() {} };

test('unitWorkerArgs 与 quarantineArgs(null) 单源规则', () => {
  assert.deepEqual(unitWorkerArgs(['--reporter=default']), ['--maxWorkers=2', '--reporter=default']);
  assert.deepEqual(unitWorkerArgs(['--maxWorkers=4']), ['--maxWorkers=4']);
  assert.deepEqual(unitWorkerArgs(['--max-workers=3']), ['--max-workers=3']);
  assert.deepEqual(unitWorkerArgs(['a.test.ts'], null), ['a.test.ts']);

  const all = quarantineArgs(null, false, quarantine);
  assert.equal(all.length, 1);
  assert.ok(all[0].startsWith('--grep-invert=@frozen-device\\b|'));
  for (const entry of quarantine.tests) assert.ok(all[0].includes(entry.tag), `all-tags filter includes ${entry.tag}`);
  assert.deepEqual(quarantineArgs(null, true, quarantine), []);

  const oneFile = quarantine.tests[0].file;
  const scoped = quarantineArgs([oneFile], false, quarantine);
  assert.ok(scoped[0].includes(quarantine.tests[0].tag));
});

test('command.mjs game-unit 默认带 --maxWorkers=2（显式传参时以显式为准），game-e2e 自动带隔离清单 --grep-invert', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'cmd-args-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const makeDeps = (seen, envExtra = {}) => ({
    cwd: repoRoot,
    env: { ...process.env, XIAOWANG_AGENT_RUNTIME: tmp, XW_TESTHUB_SKIP_BUILD: '1', ...envExtra },
    io: silentIo,
    gitFn: () => repoRoot,
    normalizeTempEnvFn: () => null,
    runGuardedFn: async (_exe, args, opts) => { seen.push({ args, cwd: opts.cwd, via: 'guard' }); return 0; },
    spawnSyncFn: (_exe, args) => { seen.push({ args, via: 'spawn' }); return { status: 0 }; },
  });

  {
    const seen = [];
    assert.equal(await runCommandCli(['game-unit'], makeDeps(seen)), 0);
    assert.equal(seen.length, 1);
    assert.ok(seen[0].args.includes('--maxWorkers=2'), `unit args include default maxWorkers: ${seen[0].args.join(' ')}`);
  }
  {
    const seen = [];
    assert.equal(await runCommandCli(['server-unit', '--maxWorkers=5'], makeDeps(seen)), 0);
    assert.ok(seen[0].args.includes('--maxWorkers=5'));
    assert.ok(!seen[0].args.includes('--maxWorkers=2'));
  }
  {
    const seen = [];
    assert.equal(await runCommandCli(['game-e2e', 'tests/e2e/home/camera-booth.spec.ts'], makeDeps(seen)), 0);
    assert.equal(seen.length, 1);
    const gi = seen[0].args.find((a) => String(a).startsWith('--grep-invert='));
    assert.ok(gi, `e2e args include --grep-invert: ${seen[0].args.join(' ')}`);
    assert.ok(gi.includes('@frozen-device'));
    for (const entry of quarantine.tests) assert.ok(gi.includes(entry.tag), `command.mjs e2e filter includes ${entry.tag}`);
  }
  {
    // --list 只读预览：直通 spawnSync，不加隔离参数也不含构建步骤
    const seen = [];
    assert.equal(await runCommandCli(['game-e2e', '--list'], makeDeps(seen)), 0);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].via, 'spawn');
    assert.ok(seen[0].args.includes('--list'));
    assert.ok(!seen[0].args.some((a) => String(a).startsWith('--grep-invert=')));
  }
});
