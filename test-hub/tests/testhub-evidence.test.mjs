import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_EVIDENCE_FILE_BYTES,
  collectFailureEvidence,
  sanitizeLogTail,
  validateEvidenceRel,
} from '../evidence.mjs';
import { start } from '../server.mjs';
import { createSocket } from '../socket.mjs';
import { runCli } from '../cli.mjs';

const key = () => randomBytes(32).toString('hex');

test('evidence collection picks error-context.md first, includes manifest.json and skips videos/symlinks', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ev-collect-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  mkdirSync(join(dir, 'pw', 'case1'), { recursive: true });
  mkdirSync(join(dir, 'deep'), { recursive: true });
  writeFileSync(join(dir, 'pw', 'case1', 'error-context.md'), '# 快照');
  writeFileSync(join(dir, 'deep', 'manifest.json'), JSON.stringify({ blockedReason: '镜头未停稳', autoVerdict: 'BLOCKED' }));
  writeFileSync(join(dir, 'trace.zip'), 'zipdata');
  writeFileSync(join(dir, 'video.webm'), 'webmdata');
  writeFileSync(join(dir, 'shot.png'), Buffer.alloc(32, 1));
  try { symlinkSync(join(dir, 'trace.zip'), join(dir, 'pw', 'linked.log')); } catch { /* symlink permission may be restricted */ }

  const found = collectFailureEvidence(dir);
  const names = found.map((f) => f.name);
  assert.equal(names[0], 'pw/case1/error-context.md');
  assert.ok(names.includes('deep/manifest.json'), 'manifest.json with blockedReason must be collected');
  assert.ok(!names.includes('trace.zip') && !names.includes('video.webm'));
  assert.ok(!names.some((n) => n.includes('linked.log')));
  for (const item of found) {
    assert.ok(typeof item.absPath === 'string' && item.absPath.length > 0);
    assert.doesNotThrow(() => validateEvidenceRel(item.name));
  }

  assert.throws(() => validateEvidenceRel('../x.md'));
  assert.throws(() => validateEvidenceRel('a\\b.md'));
  assert.throws(() => validateEvidenceRel('/abs.md'));
  assert.throws(() => validateEvidenceRel('a/b/c/d/e/f/g.txt'));

  const clean = sanitizeLogTail('line1\n\x1b[31mError\x1b[0m: token=mySecretToken123\nat C:\\Users\\bob\\file.js\n', { secrets: ['mySecretToken123'], maxChars: 500 });
  assert.ok(clean.includes('\n'), 'keeps newlines');
  assert.ok(!clean.includes('mySecretToken123') && clean.includes('[redacted]'));
  assert.ok(!clean.includes('bob\\file') || clean.includes('<user>') || !clean.includes('C:\\Users\\bob'));
  assert.doesNotMatch(clean, /\x1b/);
});

test('HTTP evidence upload/download, unit result outputTail, CLI logs/evidence/cpu-budget/labels and dashboard fields', async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hub-ev-http-'));
  const serverDir = join(baseDir, 'server');
  const srcDir = join(baseDir, 'src');
  mkdirSync(srcDir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: srcDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(srcDir, 'unit.test.mjs'), 'import test from "node:test"; test("ok",()=>{});\n');
  git('add', 'unit.test.mjs');
  git('commit', '-m', 'fixture');

  const adminToken = key(), tokenA = key(), tokenB = key();
  const viewer = 'Basic ' + Buffer.from('viewer:' + key()).toString('base64');
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(join(serverDir, 'viewer.sha256'), createHash('sha256').update(viewer).digest('hex'));

  let svc = await start({ dir: serverDir, port: 0, adminToken, agents: { mA: tokenA, mB: tokenB }, repos: { repo: { path: srcDir, profile: 'node' } } });
  let closing = false;
  t.after(async () => {
    if (!closing) { closing = true; await svc.close(); }
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 3 });
  });

  const url = 'http://127.0.0.1:' + svc.server.address().port;
  const req = (path, auth, method = 'GET', body, extraHeaders = {}) => fetch(url + path, {
    method,
    headers: { ...(auth ? { authorization: auth } : {}), ...(body !== undefined && !(body instanceof Buffer) ? { 'content-type': 'application/json' } : {}), ...extraHeaders },
    ...(body !== undefined ? { body: body instanceof Buffer ? body : JSON.stringify(body) } : {}),
  });
  const admin = (path, method = 'GET', body) => req(path, 'Bearer ' + adminToken, method, body);

  const sessionA = randomUUID();
  let sockA = createSocket({ baseUrl: url, token: tokenA });
  t.after(() => sockA.close());
  const health = (body) => sockA.call('health', { sessionId: sessionA, cpuPercent: 20, busy: false, cpus: 8, ...body });
  assert.equal((await health({ labels: ['worker-a'], freeMemMb: 4096, totalMemMb: 16384, diskFreeBytes: 50 * 1024 ** 3, diskTotalBytes: 200 * 1024 ** 3, diskDrive: 'D:' })).ok, true);

  const batchId = randomUUID();
  const submitRes = await admin('/v1/jobs', 'POST', { repo: 'repo', branches: ['main'], tests: ['unit.test.mjs'], id: batchId });
  assert.equal(submitRes.status, 200, await submitRes.text().then((t2) => t2));

  const pullData = await sockA.call('pull', { sessionId: sessionA });
  assert.ok(pullData.offer?.ledgerUnitId, JSON.stringify(pullData));
  const offer = pullData.offer;
  const grant = { sessionId: sessionA, ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.token };
  assert.equal((await sockA.call('accept', grant)).ok, true);
  assert.equal((await sockA.call('started', { ...grant, pid: 4242 })).ok, true);

  // Evidence upload + security boundaries
  const rel = 'playwright-artifacts/case/error-context.md';
  const content = Buffer.from('页面停在小镇地图\n');
  const upload = (auth, name, body = content) => req(`/v1/agent/evidence?unit=${offer.ledgerUnitId}&name=${encodeURIComponent(name)}`, auth, 'POST', body, { 'content-type': 'application/octet-stream' });
  const upOk = await upload('Bearer ' + tokenA, rel);
  assert.equal(upOk.status, 200, await upOk.text());
  assert.equal((await upload('Bearer ' + tokenB, 'other/error-context.md')).status, 403, 'peer agent cannot upload for another machine unit');
  assert.equal((await upload('', 'other/error-context.md')).status, 401);
  assert.equal((await upload('Bearer ' + tokenA, '../escape.md')).status, 400);
  assert.equal((await upload('Bearer ' + tokenA, 'a/b/c/d/e/f/g.txt')).status, 400, 'too deep');
  assert.equal((await upload('Bearer ' + tokenA, 'evil\\x.md')).status, 400);
  assert.equal((await upload('Bearer ' + tokenA, 'huge.md', Buffer.alloc(MAX_EVIDENCE_FILE_BYTES + 1))).status, 413, 'file size cap enforced');
  // unknown unit
  assert.equal((await req(`/v1/agent/evidence?unit=${'f'.repeat(64)}&name=a.md`, 'Bearer ' + tokenA, 'POST', Buffer.from('x'))).status, 403);

  const listUnauth = await req(`/v1/units/${offer.ledgerUnitId}/evidence`, 'Bearer ' + tokenA);
  assert.equal(listUnauth.status, 401, 'agent token cannot call admin evidence listing');
  const listed = await (await admin(`/v1/units/${offer.ledgerUnitId}/evidence`)).json();
  assert.equal(listed.files.length, 1);
  assert.equal(listed.files[0].name, rel);
  // traversal on admin download must fail safely
  assert.ok((await admin(`/v1/units/${offer.ledgerUnitId}/evidence/${encodeURIComponent('..')}/secret`)).status !== 200);

  // done with outputTail and long error
  const doneRes = await sockA.call('done', {
    ...grant,
    result: { code: 1, durationMs: 2000, error: 'E'.repeat(4500), outputTail: 'first line\nError: boom happened here\nlast line', failureKind: 'product' },
  });
  assert.equal(doneRes.ok, true);

  const unitResult = await (await admin(`/v1/units/${offer.ledgerUnitId}/result`)).json();
  assert.equal(unitResult.found, true);
  assert.ok(unitResult.full?.outputTail?.includes('boom happened here'), 'full persisted result keeps outputTail');
  assert.ok(unitResult.full.error.length <= 4000 && unitResult.full.error.length > 1600, 'error cap widened to 4000');

  // CLI runs
  const cliCfg = join(baseDir, 'cli.json');
  writeFileSync(cliCfg, JSON.stringify({ url, adminToken }));
  const env = { ...process.env, TESTHUB_CONFIG: cliCfg };
  const run = async (args) => {
    let out = '', err = '';
    const code = await runCli(args, { env, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } });
    return { code, out, err };
  };

  const logsOut = join(baseDir, 'logs');
  const logsRun = await run(['logs', batchId, '--out', logsOut]);
  assert.equal(logsRun.code, 0, logsRun.err);
  const logsJson = JSON.parse(logsRun.out);
  assert.equal(logsJson.count, 1);
  assert.ok(logsJson.units[0].outputTail.includes('boom happened here'));
  assert.ok(logsRun.out.includes('boom happened here'));
  assert.ok(readFileSync(join(logsOut, `${offer.ledgerUnitId}.log`), 'utf8').includes('boom happened here'));
  assert.ok(logsJson.units[0].evidenceFiles.some((f) => f.name === rel));

  const evOut = join(baseDir, 'ev-download');
  const evRun = await run(['evidence', batchId, '--out', evOut]);
  assert.equal(evRun.code, 0, evRun.err);
  const evJson = JSON.parse(evRun.out);
  assert.equal(evJson.files, 1);
  assert.equal(readFileSync(join(evOut, offer.ledgerUnitId, ...rel.split('/')), 'utf8'), content.toString('utf8'));

  // CPU budget API + CLI
  const b0 = await run(['cpu-budget']);
  assert.equal(b0.code, 0);
  assert.equal(JSON.parse(b0.out).targetPercent, 65);
  const b1 = await run(['cpu-budget', '--target-percent', '60', '--max-instances', '4']);
  assert.equal(b1.code, 0, b1.err);
  assert.equal(JSON.parse(b1.out).targetPercent, 60);
  assert.equal(JSON.parse(readFileSync(join(serverDir, 'cpu-budget.json'), 'utf8')).maxInstances, 4);
  assert.equal((await admin('/v1/cpu-budget', 'POST', { bogus: 1 })).status, 400);
  assert.equal((await admin('/v1/cpu-budget', 'POST', { enabled: 'yes' })).status, 400);

  // Labels API + CLI + persistence across restart
  const l1 = await run(['labels', 'mA', '--add', 'multi-instance', '--add', 'perf']);
  assert.equal(l1.code, 0, l1.err);
  const l1j = JSON.parse(l1.out);
  assert.ok(l1j.hubLabels.includes('multi-instance'));
  assert.ok(l1j.labels.includes('multi-instance'));
  // second health without labels in body still preserves agent's earlier reported labels + Hub labels
  await health({ cpuPercent: 30, busy: false, freeMemMb: 4096, totalMemMb: 16384, diskFreeBytes: 50 * 1024 ** 3, diskTotalBytes: 200 * 1024 ** 3, diskDrive: 'D:' });
  const lq = await run(['labels', 'mA']);
  const lqj = JSON.parse(lq.out);
  assert.ok(lqj.labels.includes('multi-instance') && lqj.labels.includes('worker-a'), JSON.stringify(lqj));
  assert.equal((await run(['labels', 'mA', '--add', 'bad label!'])).code, 2);
  assert.equal((await admin('/v1/nodes/unknown-node/labels', 'POST', { add: ['multi-instance'] })).status, 404);

  // Dashboard /api/status exposes display fields and dashboard.js bundle has new renderers
  const status = await (await req('/api/status', viewer)).json();
  const nodeA = status.nodes.find((n) => n.machineId === 'mA');
  assert.ok(nodeA, 'node in /api/status');
  assert.equal(nodeA.freeMemMb, 4096);
  assert.equal(nodeA.diskDrive, 'D:');
  assert.equal(nodeA.diskTotalBytes, 200 * 1024 ** 3);
  assert.ok(nodeA.labels.includes('multi-instance'));
  const dashJs = await (await req('/dashboard.js', viewer)).text();
  assert.ok(dashJs.includes('diskFreeBytes') && dashJs.includes('freeMemMb'));

  const l2 = await run(['labels', 'mA', '--remove', 'multi-instance']);
  assert.equal(l2.code, 0);
  assert.ok(!JSON.parse(l2.out).hubLabels.includes('multi-instance'));

  // Re-add and verify reload from disk on Hub restart
  await run(['labels', 'mA', '--add', 'multi-instance']);
  sockA.close();
  closing = true;
  await svc.close();
  closing = false;
  svc = await start({ dir: serverDir, port: 0, adminToken, agents: { mA: tokenA, mB: tokenB }, repos: { repo: { path: srcDir, profile: 'node' } } });
  const reUrl = 'http://127.0.0.1:' + svc.server.address().port;
  sockA = createSocket({ baseUrl: reUrl, token: tokenA });
  await sockA.call('health', { sessionId: sessionA, cpuPercent: 30, busy: false });
  const afterRestart = await (await fetch(reUrl + '/v1/nodes', { headers: { authorization: 'Bearer ' + adminToken } })).json();
  assert.ok(afterRestart.find((n) => n.machineId === 'mA')?.labels.includes('multi-instance'), 'hub labels survive restart');
  assert.equal(JSON.parse(readFileSync(join(serverDir, 'cpu-budget.json'), 'utf8')).targetPercent, 60);
});
