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

test('gh-runner machine gate uses NO_CAPACITY and never permanently blocks non-cloud or visual units', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-gate-'));
  const hub = new HubEngine({ dir });
  t.after(() => { hub.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });

  const specNonCloud = { branch: 'main', sha: 'a'.repeat(40), file: 'game-client/tests/e2e/home/home.spec.ts', files: ['game-client/tests/e2e/home/home.spec.ts'], kind: 'game-e2e', seconds: 60 };
  const specVisual = { branch: 'main', sha: 'a'.repeat(40), file: 'game-client/tests/e2e/home/home.dynamic-visual.spec.ts', files: ['game-client/tests/e2e/home/home.dynamic-visual.spec.ts'], kind: 'game-e2e', seconds: 60, visual: { index: 0, count: 1 } };
  const specCloudUnit = { branch: 'main', sha: 'a'.repeat(40), file: 'game-client/tests/unit/home/foo.test.ts', files: ['game-client/tests/unit/home/foo.test.ts'], kind: 'game-unit', seconds: 10, cloudEligible: true };

  // Non-cloud / visual units see NO_CAPACITY on gh-runner machine
  assert.equal(machineEligibility({ spec: specNonCloud }, { machineId: 'gh-01', available: true, labels: ['gh-runner'] }).code, 'NO_CAPACITY');
  assert.equal(machineEligibility({ spec: specVisual, visual: specVisual.visual }, { machineId: 'gh-01', available: true, labels: ['gh-runner'] }).code, 'NO_CAPACITY');
  assert.equal(machineEligibility({ spec: specCloudUnit }, { machineId: 'gh-01', available: true, labels: ['gh-runner'] }).ok, true);
  // requireLabels explicit gh-runner works even without cloudEligible flag
  assert.equal(machineEligibility({ spec: { ...specCloudUnit, cloudEligible: false, requireLabels: ['gh-runner'] } }, { machineId: 'gh-01', available: true, labels: ['gh-runner'] }).ok, true);

  // Submit non-cloud e2e unit and let ONLY gh-runner machine come online -> must NOT become permanently blocked
  const id = randomUUID();
  hub.submit({ id, repo: 'repo', items: [specNonCloud, specCloudUnit] });
  const sid = randomUUID();
  await hub.handle('gh-01', 'health', { sessionId: sid, cpuPercent: 10, busy: false, visualShards: true, labels: ['gh-runner'] });
  const pull = await hub.handle('gh-01', 'pull', { sessionId: sid });
  assert.equal(pull.offer?.file, specCloudUnit.file, 'cloud runner gets only the cloud-eligible unit');
  const offersState = hub.summary(id).units.map((u) => u.state);
  assert.ok(!hub.summary(id).units.some((u) => u.state === 'blocked'), 'non-cloud unit is NOT permanently blocked');
  assert.ok(offersState.includes('pending'));
  hub.close();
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

test('cli submit --warm-server and gh-status / gh-trigger build valid requests', async () => {
  const { buildRequest } = await import('../cli.mjs');
  const req = buildRequest({ command: 'submit', opts: { repo: 'xiaowang', branch: ['b'], test: ['game-client/tests/e2e/home/home.spec.ts'], 'warm-server': true }, positionals: [] });
  assert.equal(req.body.warmServer, true);
  assert.equal(buildRequest({ command: 'gh-status', opts: {}, positionals: [] }).route, '/v1/gh-dispatch/status');
  const trig = buildRequest({ command: 'gh-trigger', opts: { suite: 'playwright', ref: 'main' }, positionals: [] });
  assert.equal(trig.method, 'POST');
  assert.equal(trig.route, '/v1/gh-ci/runs');
  assert.deepEqual(trig.body, { suite: 'playwright', ref: 'main' });
});
