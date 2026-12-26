import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn as realSpawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { machineEligibility } from '../../tools/testing/scheduler-dispatch.mjs';
import { HubEngine } from '../engine.mjs';
import { createUnitRunner } from '../testagent/agent.mjs';
import { runCli } from '../cli.mjs';

const key = () => 'k' + randomUUID().replaceAll('-', '');

test('physical machine labels gate uses NO_CAPACITY without permanent block (no gh-runner special case)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'label-gate-'));
  const hub = new HubEngine({ dir });
  t.after(() => { hub.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });

  assert.equal(machineEligibility({ spec: { file: 'a.test.ts', requireLabels: ['perf-host'] } }, { machineId: 'plain', available: true, labels: ['gh-runner'] }).code, 'NO_CAPACITY');
  assert.equal(machineEligibility({ spec: { file: 'a.test.ts', requireLabels: ['perf-host'] } }, { machineId: 'perf', available: true, labels: ['perf-host'] }).ok, true);

  const specE2e = { branch: 'main', sha: 'a'.repeat(40), file: 'game-client/tests/e2e/home/home.spec.ts', files: ['game-client/tests/e2e/home/home.spec.ts'], kind: 'game-e2e', seconds: 60 };
  const id = randomUUID();
  hub.submit({ id, repo: 'repo', items: [specE2e] });
  const sid = randomUUID();
  await hub.handle('pc-1', 'health', { sessionId: sid, cpuPercent: 10, busy: false, visualShards: true, labels: ['gh-runner'] });
  const pull = await hub.handle('pc-1', 'pull', { sessionId: sid });
  assert.ok(pull.offer, '普通节点即便带历史标签字符串也不再被 WSS 规则特殊对待');
});

test('createUnitRunner uses warm server manager when offer.warmServer and cleans up afterwards', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'warm-agent-'));
  try {
    const calls = { ensure: 0, release: 0, closeAll: 0 };
    const warmManager = {
      async ensure(args) {
        calls.ensure++;
        assert.equal(args.sha, 'b'.repeat(40));
        return { baseURL: 'http://127.0.0.1:28881', slotName: 'svr1', port: 28881, reused: false, release: () => { calls.release++; } };
      },
      async closeAll() { calls.closeAll++; },
    };
    let childEnv = null;
    const config = { machineId: 'm-warm', url: 'http://127.0.0.1:1', dir, token: key(), repos: { repo: { path: dir, profile: 'xiaowang' } } };
    const runner = createUnitRunner({
      config,
      baseUrl: 'http://127.0.0.1:1',
      postApi: async () => ({ ok: true }),
      leasePool: { run: (fn) => fn({}), close: async () => {} },
      deps: {
        warmManager,
        timeoutEnv: {},
        prepare: async ({ slotKey }) => {
          assert.equal(slotKey, undefined, 'warm unit uses persistent <sha> checkout (slotKey undefined)');
          return dir;
        },
        commandFor: () => ({ exe: process.execPath, args: ['-e', 'process.exit(0)'] }),
        spawn: (exe, args, opts) => { childEnv = opts.env; return realSpawn(exe, args, opts); },
      },
    });
    await runner.runOffer({ ledgerUnitId: 'c'.repeat(64), epoch: 1, attempt: 1, token: key(), repo: 'repo', branch: 'main', sha: 'b'.repeat(40), file: 'game-client/tests/e2e/x.spec.ts', files: ['game-client/tests/e2e/x.spec.ts'], kind: 'game-e2e', delivery: 'auto', warmServer: true });
    assert.equal(calls.ensure, 1);
    assert.equal(calls.release, 1);
    assert.equal(childEnv.E2E_EXTERNAL_BASE_URL, 'http://127.0.0.1:28881');
    assert.equal(childEnv.XW_TESTHUB_SKIP_BUILD, '1');
    await runner.closeWarmServers();
    assert.equal(calls.closeAll, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('createUnitRunner falls back to local server env ONLY when warm manager reports fallback (pool full)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'warm-fallback-'));
  try {
    let childEnv = null;
    const warmManager = {
      async ensure() { return { fallback: true, reason: 'pool-full', activeServers: 4, maxServers: 4 }; },
      async closeAll() {},
    };
    const config = { machineId: 'm-fb', url: 'http://127.0.0.1:1', dir, token: key(), repos: { repo: { path: dir, profile: 'xiaowang' } } };
    const runner = createUnitRunner({
      config,
      baseUrl: 'http://127.0.0.1:1',
      postApi: async () => ({ ok: true }),
      leasePool: { run: (fn) => fn({}), close: async () => {} },
      deps: {
        warmManager,
        timeoutEnv: {},
        prepare: async () => dir,
        commandFor: () => ({ exe: process.execPath, args: ['-e', 'process.exit(0)'] }),
        spawn: (exe, args, opts) => { childEnv = opts.env; return realSpawn(exe, args, opts); },
      },
    });
    await runner.runOffer({ ledgerUnitId: 'd'.repeat(64), epoch: 1, attempt: 1, token: key(), repo: 'repo', branch: 'main', sha: 'b'.repeat(40), file: 'game-client/tests/e2e/x.spec.ts', files: ['game-client/tests/e2e/x.spec.ts'], kind: 'game-e2e', delivery: 'auto', warmServer: true });
    assert.equal(childEnv.E2E_EXTERNAL_BASE_URL, '', 'pool-full fallback clears external baseURL so Playwright starts local server');
    assert.equal(childEnv.XW_TESTHUB_SKIP_BUILD, '', 'pool-full fallback clears skip-build so local path builds as usual');
    await runner.closeWarmServers();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('cli submit --prefer, estimate and ga-config build requests; legacy GA trigger commands removed', async () => {
  const { buildRequest, parseCommand } = await import('../cli.mjs');
  const req = buildRequest({ command: 'submit', opts: { repo: 'xiaowang', branch: ['b'], test: ['game-client/tests/e2e/home/home.spec.ts'], 'warm-server': true, prefer: 'ga' }, positionals: [] });
  assert.equal(req.body.warmServer, true);
  assert.equal(req.body.prefer, 'ga');
  assert.equal(req.route, '/v1/jobs');

  const est = buildRequest({ command: 'estimate', opts: { test: ['game-client/tests/unit/a.test.ts'] }, positionals: [] });
  assert.equal(est.route, '/v1/estimates');
  assert.equal(est.body.repo, 'xiaowang');
  assert.deepEqual(est.body.tests, ['game-client/tests/unit/a.test.ts']);

  const ga = buildRequest({ command: 'ga-config', opts: { weight: '100' }, positionals: [] });
  assert.equal(ga.method, 'POST');
  assert.deepEqual(ga.body, { weight: 100 });

  assert.throws(() => buildRequest({ command: 'submit', opts: { repo: 'xiaowang', branch: ['b'], test: ['a.test.ts'], prefer: 'cloud' }, positionals: [] }), /--prefer/);
  assert.equal(await runCli(['submit', '--repo', 'xiaowang', '--branch', 'b', '--require-label', 'gpu'], { stdout() {}, stderr() {} }), 2, '--require-label 在 CLI 解析阶段即被拒绝');
  assert.equal(await runCli(['gh-status'], { stdout() {}, stderr() {} }), 2);
  assert.equal(await runCli(['gh-trigger'], { stdout() {}, stderr() {} }), 2);
  assert.throws(() => buildRequest({ command: 'gh-trigger', opts: {}, positionals: [] }), /未知子命令/);
});
