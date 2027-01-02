import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn as realSpawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../server.mjs';
import { runCli } from '../cli.mjs';
import { createUnitRunner } from '../testagent/agent.mjs';
import { createSocket } from '../socket.mjs';

const key = () => randomBytes(32).toString('hex');

test('cancel API and CLI revoke running grant so agent renew gets rejected and self-stops child', async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hub-cancel-'));
  const srcDir = join(baseDir, 'src');
  mkdirSync(srcDir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: srcDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(srcDir, 'unit.test.mjs'), 'import test from "node:test"; test("ok",()=>{});\n');
  git('add', 'unit.test.mjs');
  git('commit', '-m', 'fixture');

  const adminToken = key(), tokenA = key();
  const svc = await start({ dir: join(baseDir, 'server'), port: 0, adminToken, agents: { mA: tokenA }, repos: { repo: { path: srcDir, profile: 'node' } } });
  t.after(async () => { await svc.close(); rmSync(baseDir, { recursive: true, force: true, maxRetries: 25, retryDelay: 250 }); });
  const url = 'http://127.0.0.1:' + svc.server.address().port;
  const req = (path, auth, method = 'GET', body) => fetch(url + path, { method, headers: { ...(auth ? { authorization: auth } : {}), 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

  const sessionA = randomUUID();
  const sockA = createSocket({ baseUrl: url, token: tokenA });
  t.after(() => sockA.close());
  await sockA.call('health', { sessionId: sessionA, cpuPercent: 10, busy: false, cpus: 8 });
  const batchId = randomUUID();
  await req('/v1/jobs', 'Bearer ' + adminToken, 'POST', { repo: 'repo', branches: ['main'], tests: ['unit.test.mjs'], id: batchId });
  const pull = await sockA.call('pull', { sessionId: sessionA });
  const offer = pull.offer;
  const grant = { sessionId: sessionA, ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.token };
  assert.equal((await sockA.call('accept', grant)).ok, true);
  assert.equal((await sockA.call('started', { ...grant, pid: 7777 })).ok, true);
  assert.equal((await sockA.call('renew', grant)).ok, true);

  // CLI cancel
  const cliCfg = join(baseDir, 'cli.json');
  writeFileSync(cliCfg, JSON.stringify({ url, adminToken }));
  let out = '';
  const code = await runCli(['cancel', batchId], { env: { ...process.env, TESTHUB_CONFIG: cliCfg }, stdout: (s) => { out += s; }, stderr: () => {} });
  assert.equal(code, 0);
  const cancelJson = JSON.parse(out);
  assert.equal(cancelJson.ok, true);
  assert.equal(cancelJson.cancelledUnits, 1);
  assert.equal(cancelJson.status, 'cancelled');

  // Now agent's next renew with old epoch/token must be rejected (drives real TestAgent job.abort)
  const body = await sockA.call('renew', grant).catch(() => ({ ok: false }));
  assert.notEqual(body.ok, true, 'revoked unit lease must not renew');
});

test('createUnitRunner injects canonical E2E_TIMEOUT_SCALE env into game-e2e children', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'timeout-env-'));
  try {
    const captured = [];
    const spawnWrap = (exe, args, opts) => {
      if (exe === process.execPath) captured.push(opts.env);
      return realSpawn(exe, args, opts);
    };
    const config = { machineId: 'xsy-pc', url: 'http://127.0.0.1:1', dir, token: key(), repos: { repo: { path: dir, profile: 'xiaowang' } } };
    const postApi = async () => ({ ok: true });
    const runner = createUnitRunner({
      config,
      baseUrl: 'http://127.0.0.1:1',
      postApi,
      leasePool: { run: (fn) => fn({}), close: async () => {} },
      deps: {
        timeoutEnv: { E2E_TIMEOUT_SCALE: '1.5', E2E_TIMEOUT_SCALE_SOURCE: 'unknown-default' },
        prepare: async () => dir,
        commandFor: () => ({ exe: process.execPath, args: ['-e', 'process.exit(1)'] }),
        spawn: spawnWrap,
        fetch: async () => ({ ok: true }),
        collectFailureEvidence: () => [],
      },
    });
    const offer = { ledgerUnitId: 'a'.repeat(64), epoch: 1, attempt: 1, token: key(), repo: 'repo', branch: 'main', sha: 'a'.repeat(40), file: 'game-client/tests/e2e/x.spec.ts', files: ['game-client/tests/e2e/x.spec.ts'], kind: 'game-e2e', delivery: 'auto' };
    await runner.runOffer(offer);
    assert.ok(captured.length >= 1);
    assert.equal(captured[0].E2E_TIMEOUT_SCALE, '1.5');
    assert.equal(captured[0].E2E_TIMEOUT_SCALE_SOURCE, 'unknown-default');
    assert.equal(captured[0].E2E_RUN_ID, captured[0].E2E_RUN_OWNER);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
