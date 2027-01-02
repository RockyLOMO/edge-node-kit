import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import {
  MAX_EVIDENCE_FILE_BYTES,
  MAX_EVIDENCE_FILES_PER_UNIT,
  MAX_VISUAL_EVIDENCE_FILE_BYTES,
  VISUAL_EVIDENCE_INDEX_KIND,
  VISUAL_EVIDENCE_INDEX_NAME,
  collectFailureEvidence,
  collectVisualEvidence,
  isAllowedVisualEvidenceName,
  listEvidenceFiles,
  sanitizeLogTail,
  validateEvidenceRel,
  writeEvidenceStream,
} from '../evidence.mjs';
import { start } from '../server.mjs';
import { createSocket } from '../socket.mjs';
import { runCli } from '../cli.mjs';
import { createUnitRunner } from '../testagent/agent.mjs';
import { opForApiPath } from '../agent-protocol.mjs';
import { MANIFEST_PATH, buildCaseManifest, serializeCaseManifest } from '../../game-client/tests/dynamic-visual/selection.mjs';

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
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 25, retryDelay: 250 });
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

// ---------------------------------------------------------------------------
// 成功动态视觉证据恢复：纯收集安全边界、流式落盘、Hub scope=visual 鉴权/配额、端到端恢复与失败契约保持
// ---------------------------------------------------------------------------

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

function makeVisualCollectFixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'ev-vis-unit-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const runId = randomUUID();
  const specFile = 'game-client/tests/e2e/home/home.dynamic-visual-unit.spec.ts';
  const runDir = join(base, 'evidence', runId);
  const outRoot = join(runDir, 'dynamic-root', 'home', 'home.dynamic-visual-unit');
  const caseHash = 'c'.repeat(64);
  mkdirSync(join(outRoot, caseHash, 'frames'), { recursive: true });
  mkdirSync(join(outRoot, caseHash, 'clips'), { recursive: true });
  const frameBuf = Buffer.from('fake-png-bytes-000');
  const clipBuf = Buffer.alloc(4096, 5); // 4 KiB 视频夹具：大于 file-size-cap 用例的 2 KiB 上限、小于 manifest.json（957B）的两倍
  writeFileSync(join(outRoot, caseHash, 'frames/000.png'), frameBuf);
  writeFileSync(join(outRoot, caseHash, 'clips/walk@0.25x.webm'), clipBuf);
  const artifacts = [
    { id: 'frame:000000', kind: 'frame', path: `${caseHash}/frames/000.png`, sizeBytes: frameBuf.length, sha256: sha256Hex(frameBuf) },
    { id: 'clip:walk@0.25x', kind: 'video', path: `${caseHash}/clips/walk@0.25x.webm`, sizeBytes: clipBuf.length, sha256: sha256Hex(clipBuf), mime: 'video/webm' },
  ];
  const caseReport = { caseKey: 'case-key-1', caseHash, artifacts };
  writeFileSync(join(outRoot, caseHash, 'manifest.json'), JSON.stringify(caseReport));
  writeFileSync(join(outRoot, caseHash, 'metrics.json'), JSON.stringify({ caseHash, artifactCount: artifacts.length }));
  writeFileSync(join(outRoot, 'manifest.json'), JSON.stringify({ protocolVersion: '60.2.0', policyVersion: '60.2.0', runId, reviewStatus: 'reviewPending', cases: [caseReport] }, null, 2));
  writeFileSync(join(outRoot, 'metrics.json'), JSON.stringify({ runId, cases: [] }));
  writeFileSync(join(outRoot, 'summary.json'), JSON.stringify({ runId, reviewStatus: 'reviewPending' }));
  writeFileSync(join(outRoot, 'index.html'), '<html><body>report</body></html>');
  writeFileSync(join(runDir, 'plan.json'), JSON.stringify({ runId, head: 'a'.repeat(40) }));
  // 未在 manifest 声明、也不是 60 报告的文件：绝不能被收集
  writeFileSync(join(outRoot, 'untracked-secret.txt'), 'SECRET_SHOULD_NOT_BE_UPLOADED');
  writeFileSync(join(outRoot, caseHash, 'undeclared.png'), Buffer.alloc(32, 9));
  writeFileSync(join(outRoot, caseHash, 'evil.exe'), 'MZ');
  mkdirSync(join(runDir, 'playwright-artifacts'), { recursive: true });
  writeFileSync(join(runDir, 'playwright-artifacts/noise.log'), 'noise');
  return { base, runId, specFile, runDir, outRoot, caseHash, artifacts };
}

function rewriteFixtureManifest(f, mutate) {
  const manifestPath = join(f.outRoot, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  mutate(manifest);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

test('collectVisualEvidence only picks 60 manifest artifacts and reports with canonical containment, @ clips and caps', (t) => {
  const f = makeVisualCollectFixture(t);
  const res = collectVisualEvidence(f.runDir, { specFile: f.specFile, expectedRunId: f.runId, expectedCaseHashes: [f.caseHash] });
  assert.equal(res.ok, true, `expected clean collection, problems=${JSON.stringify(res.problems)} missing=${JSON.stringify(res.missing)}`);
  assert.equal(res.runId, f.runId);
  assert.equal(res.manifestRel, 'manifest.json');
  assert.equal(res.manifestSha256, sha256Hex(readFileSync(join(f.outRoot, 'manifest.json'))));
  const names = res.items.map((i) => i.name).sort();
  assert.deepEqual(names, [
    'index.html',
    'manifest.json',
    'metrics.json',
    'plan.json',
    'summary.json',
    `${f.caseHash}/clips/walk@0.25x.webm`,
    `${f.caseHash}/frames/000.png`,
    `${f.caseHash}/manifest.json`,
    `${f.caseHash}/metrics.json`,
  ].sort());
  for (const item of res.items) {
    assert.equal(validateEvidenceRel(item.name), item.name);
    assert.ok(isAllowedVisualEvidenceName(item.name), item.name);
    assert.ok(item.absPath.startsWith(f.runDir), 'collected absPath inside runDir');
  }
  assert.ok(validateEvidenceRel(`${f.caseHash}/clips/walk@0.25x.webm`).endsWith('walk@0.25x.webm'));
  assert.throws(() => validateEvidenceRel('../x.webm'));
  assert.throws(() => validateEvidenceRel('a b/c.webm'));
  assert.throws(() => validateEvidenceRel('a\\b.webm'));
  assert.throws(() => validateEvidenceRel('/abs.webm'));

  // 越界 / 非规范路径：即使目标文件真实存在也不收集，记入 missing 且 ok=false
  const badPaths = [
    '../outside-evil.png',
    '../../outside-run.png',
    'sub/../../escape.png',
    '/abs-escape.png',
    'sub\\win.png',
    './dot.png',
    `a//b.png`,
    'a/b/c/d/e/f/g.png',
  ];
  for (const bad of badPaths) {
    const fx = makeVisualCollectFixture(t);
    if (bad.startsWith('..') && !bad.includes('\\')) {
      const target = resolve(fx.outRoot, bad);
      assert.ok(target.startsWith(resolve(fx.base) + sep), 'fixture only writes traversal probe files inside its own temp base');
      writeFileSync(target, 'evil-bytes');
    }
    rewriteFixtureManifest(fx, (m) => {
      m.cases[0].artifacts.push({ id: 'bad', kind: 'frame', path: bad, sizeBytes: 10, sha256: 'd'.repeat(64) });
    });
    const r = collectVisualEvidence(fx.runDir, { specFile: fx.specFile, expectedRunId: fx.runId });
    assert.equal(r.ok, false, `bad path must fail completeness: ${bad}`);
    assert.ok(r.missing.some((x) => x.reason === 'noncanonical-or-traversal-path' || x.reason === 'invalid-evidence-rel'), `bad path recorded in missing: ${bad}`);
    assert.equal(r.items.length, 9, `only the 9 legitimate items are selected; bad path excluded: ${bad}`);
  }

  // 非白名单扩展名 / kind 不符：即使路径规范也不收集
  {
    const fx = makeVisualCollectFixture(t);
    const abs = join(fx.outRoot, fx.caseHash, 'evil.exe');
    writeFileSync(abs, 'MZ');
    rewriteFixtureManifest(fx, (m) => {
      m.cases[0].artifacts.push({ id: 'exe', kind: 'frame', path: `${fx.caseHash}/evil.exe`, sizeBytes: 2, sha256: sha256Hex(Buffer.from('MZ')) });
    });
    const r = collectVisualEvidence(fx.runDir, { specFile: fx.specFile, expectedRunId: fx.runId });
    assert.equal(r.ok, false);
    assert.ok(!r.items.some((i) => i.name.endsWith('.exe')));
    assert.ok(r.missing.some((m) => m.reason === 'artifact-kind-or-type-rejected'));
  }

  // 声明文件缺失 / 大小不符
  {
    const fx = makeVisualCollectFixture(t);
    rmSync(join(fx.outRoot, fx.caseHash, 'frames/000.png'));
    const r = collectVisualEvidence(fx.runDir, { specFile: fx.specFile, expectedRunId: fx.runId });
    assert.equal(r.ok, false);
    assert.ok(r.missing.some((m) => m.name === `${fx.caseHash}/frames/000.png` && m.reason === 'missing-file'));
  }
  {
    const fx = makeVisualCollectFixture(t);
    writeFileSync(join(fx.outRoot, fx.caseHash, 'frames/000.png'), 'changed-and-definitely-longer-bytes');
    const r = collectVisualEvidence(fx.runDir, { specFile: fx.specFile, expectedRunId: fx.runId });
    assert.equal(r.ok, false);
    assert.ok(r.missing.some((m) => m.name === `${fx.caseHash}/frames/000.png` && m.reason === 'size-mismatch'));
  }
  {
    // 同字节长度的内容篡改：尺寸检查通过，必须由实算 SHA-256 拦截
    const fx = makeVisualCollectFixture(t);
    writeFileSync(join(fx.outRoot, fx.caseHash, 'frames/000.png'), Buffer.alloc(fx.artifacts[0].sizeBytes, 7));
    const r = collectVisualEvidence(fx.runDir, { specFile: fx.specFile, expectedRunId: fx.runId });
    assert.equal(r.ok, false);
    assert.ok(r.missing.some((m) => m.name === `${fx.caseHash}/frames/000.png` && m.reason === 'sha256-mismatch'));
  }

  // junction / symlink 逃逸：目录指向 runDir 外部，声明其中文件也必须拒绝
  {
    const fx = makeVisualCollectFixture(t);
    const outside = mkdtempSync(join(tmpdir(), 'ev-vis-outside-'));
    t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 5 }));
    const secretBuf = Buffer.from('outside-secret-via-junction');
    writeFileSync(join(outside, 'secret.png'), secretBuf);
    let linked = false;
    try { symlinkSync(outside, join(fx.outRoot, fx.caseHash, 'linked'), 'junction'); linked = true; } catch { /* no symlink privilege */ }
    if (linked) {
      rewriteFixtureManifest(fx, (m) => {
        m.cases[0].artifacts.push({ id: 'junc', kind: 'frame', path: `${fx.caseHash}/linked/secret.png`, sizeBytes: secretBuf.length, sha256: sha256Hex(secretBuf) });
      });
      const r = collectVisualEvidence(fx.runDir, { specFile: fx.specFile, expectedRunId: fx.runId });
      assert.equal(r.ok, false);
      assert.ok(r.missing.some((m) => m.reason === 'symlink-not-allowed' && m.name === `${fx.caseHash}/linked/secret.png`));
      assert.ok(!r.items.some((i) => i.name.includes('linked')));
    }
  }

  // runId / 计划 caseHash 绑定
  {
    const r = collectVisualEvidence(f.runDir, { specFile: f.specFile, expectedRunId: randomUUID() });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('runId')));
  }
  {
    const r = collectVisualEvidence(f.runDir, { specFile: f.specFile, expectedRunId: f.runId, expectedCaseHashes: [f.caseHash, 'e'.repeat(64)] });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.includes('caseHash')));
  }

  // 数量上限、总量上限、单文件上限：全部如实记入 missing 且 ok=false
  {
    const r = collectVisualEvidence(f.runDir, { specFile: f.specFile, maxFiles: 3 });
    assert.equal(r.ok, false);
    assert.equal(r.items.length, 3);
    assert.equal(r.items[0].name, 'manifest.json', 'manifest.json prioritized first');
    assert.ok(r.missing.some((m) => m.reason === 'file-count-cap'));
  }
  {
    const r = collectVisualEvidence(f.runDir, { specFile: f.specFile, maxTotalBytes: 30 });
    assert.equal(r.ok, false);
    assert.ok(r.items.reduce((s, i) => s + i.size, 0) <= 30);
    assert.ok(r.missing.some((m) => m.reason === 'total-bytes-cap'));
  }
  {
    const r = collectVisualEvidence(f.runDir, { specFile: f.specFile, maxFileBytes: 2048 });
    assert.equal(r.ok, false);
    assert.ok(!r.items.some((i) => i.name.endsWith('.webm')));
    assert.ok(r.missing.some((m) => m.reason === 'file-size-cap' && m.name.endsWith('.webm')));
  }
});

test('writeEvidenceStream streams to disk without buffering whole body, enforces byte/digest caps and cleans temp files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ev-stream-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const unitId = 'a'.repeat(64);
  const body = Buffer.from('streaming visual evidence bytes');
  const sha = sha256Hex(body);
  const written = await writeEvidenceStream(dir, unitId, 'clips/walk@0.25x.webm', Readable.from([body.subarray(0, 7), body.subarray(7)]), {
    maxBytes: 1024,
    expectedSha256: sha,
  });
  assert.deepEqual(written, { size: body.length, sha256: sha });
  assert.deepEqual(readFileSync(join(dir, 'evidence', unitId, 'clips/walk@0.25x.webm')), body);
  assert.deepEqual(listEvidenceFiles(dir, unitId), [{ name: 'clips/walk@0.25x.webm', size: body.length }]);

  await assert.rejects(
    writeEvidenceStream(dir, unitId, 'clips/too-big.webm', Readable.from([Buffer.alloc(600), Buffer.alloc(600)]), { maxBytes: 1000 }),
    (err) => err.code === 'EVIDENCE_FILE_TOO_LARGE',
  );
  assert.equal(existsSync(join(dir, 'evidence', unitId, 'clips/too-big.webm')), false, 'oversize upload never lands');

  await assert.rejects(
    writeEvidenceStream(dir, unitId, 'clips/bad-sha.webm', Readable.from([body]), { maxBytes: 1000, expectedSha256: '0'.repeat(64) }),
    (err) => err.code === 'EVIDENCE_DIGEST_MISMATCH',
  );
  assert.equal(existsSync(join(dir, 'evidence', unitId, 'clips/bad-sha.webm')), false, 'digest-mismatched upload never lands');

  const clipDir = join(dir, 'evidence', unitId, 'clips');
  assert.deepEqual(readdirSync(clipDir).filter((n) => n.startsWith('.tmp-')), [], 'no leftover .tmp files after failures');
  await assert.rejects(
    writeEvidenceStream(dir, unitId, '../escape.webm', Readable.from([body]), { maxBytes: 1000 }),
    (err) => err.code === 'INVALID_EVIDENCE',
  );
});

const VIS_SPEC = 'game-client/tests/e2e/home/home.dynamic-visual-long.spec.ts';
const VIS_SCENARIO_SRC = 'game-client/tests/dynamic-visual/fixtureScenario.ts';
const VIS_UNIT_TS = 'game-client/tests/unit/core/evidence-sample.test.ts';

async function setupVisualHub(t) {
  const baseDir = mkdtempSync(join(tmpdir(), 'hub-vis-ev-'));
  const serverDir = join(baseDir, 'server');
  const srcDir = join(baseDir, 'src');
  mkdirSync(srcDir, { recursive: true });
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args,
  ], { cwd: srcDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  git('init', '--quiet', '-b', 'main');

  const scenario = { id: 'fixture.long', domain: 'home', dependencies: [VIS_SCENARIO_SRC] };
  const entries = Array.from({ length: 12 }, (_, index) => ({
    scenario,
    case: { id: `case-${index}`, dependencies: [VIS_SPEC], timeline: { kind: 'fixed-phase', minFrames: 1 } },
    caseKey: `case-${index}`,
  }));
  const manifestRunners = [{ file: VIS_SPEC, kind: 'e2e', runner: 'lab', scenarios: [scenario.id], shardCount: 4 }];
  const { manifest } = buildCaseManifest({
    runners: manifestRunners,
    entries,
    sources: [VIS_SCENARIO_SRC],
    read: (rel) => (rel === VIS_SCENARIO_SRC ? 'export const fixture = 1;\n' : ''),
    generator: 'testhub-evidence-fixture',
  });
  const writeRepoFile = (rel, content) => {
    const p = join(srcDir, ...rel.split('/'));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  writeRepoFile(MANIFEST_PATH, serializeCaseManifest(manifest));
  writeRepoFile(VIS_SCENARIO_SRC, 'export const fixture = 1;\n');
  writeRepoFile(VIS_SPEC, '// dynamic visual fixture spec\n');
  writeRepoFile(VIS_UNIT_TS, 'export const unit = 1;\n');
  git('add', '-A');
  git('commit', '--quiet', '--no-gpg-sign', '-m', 'visual fixture');

  const adminToken = key(), tokenA = key(), tokenB = key();
  mkdirSync(serverDir, { recursive: true });
  const svc = await start({
    dir: serverDir, port: 0, adminToken,
    agents: { mA: tokenA, mB: tokenB },
    repos: { xw: { path: srcDir, profile: 'xiaowang' } },
  });
  const url = 'http://127.0.0.1:' + svc.server.address().port;
  const sessionA = randomUUID(), sessionB = randomUUID();
  const sockA = createSocket({ baseUrl: url, token: tokenA });
  const sockB = createSocket({ baseUrl: url, token: tokenB });
  const runners = [];
  t.after(async () => {
    await Promise.allSettled(runners.map((r) => r.stopAll({ force: true })));
    try { sockA.close(); } catch { /* ignore */ }
    try { sockB.close(); } catch { /* ignore */ }
    try { await svc.close(); } catch { /* ignore */ }
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 25, retryDelay: 250 });
  });

  const healthBody = (sessionId) => ({
    sessionId, cpuPercent: 5, busy: false, cpus: 8, visualShards: true,
    gpu: { model: 'Test RTX GPU', kind: 'discrete' },
    freeMemMb: 8192, totalMemMb: 32768,
  });
  assert.equal((await sockA.call('health', healthBody(sessionA))).ok, true);
  assert.equal((await sockB.call('health', healthBody(sessionB))).ok, true);

  const req = (path, auth, method = 'GET', body, extraHeaders = {}) => fetch(url + path, {
    method,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(body !== undefined && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) } : {}),
  });
  const admin = (path, method = 'GET', body) => req(path, 'Bearer ' + adminToken, method, body);
  const adminJson = async (path) => {
    const r = await admin(path);
    assert.equal(r.status, 200, `admin GET ${path} failed with ${r.status}`);
    return r.json();
  };
  const adminBytes = async (path) => Buffer.from(await (await admin(path)).arrayBuffer());

  const submitJob = async (body) => {
    const r = await admin('/v1/jobs', 'POST', { repo: 'xw', branches: ['main'], warmServer: false, ...body });
    const text = await r.text();
    assert.equal(r.status, 200, `submit failed ${r.status}: ${text}`);
    return JSON.parse(text);
  };
  const submitVisualShard = async (shardIndex, retainVisualEvidence = true) => {
    const summary = await submitJob({ id: randomUUID(), tests: [VIS_SPEC], visualShards: { [VIS_SPEC]: [shardIndex] }, ...(retainVisualEvidence ? { retainVisualEvidence: true } : {}) });
    assert.equal(summary.units.length, 1, 'one visual shard unit per submission');
    assert.ok(summary.units[0].visual, 'ledger summary unit carries visual info');
    return summary.units[0].unitId;
  };

  const postApiFor = (sock) => async (path, body, opts = {}) => {
    const op = opForApiPath(path);
    assert.ok(op, `unexpected agent api path ${path}`);
    return sock.call(op, body, opts);
  };

  const makeRunner = ({ machineId, token, sock, sessionId, deps = {}, log = () => {} }) => {
    const agentDir = join(baseDir, `agent-${machineId}`);
    const runner = createUnitRunner({
      config: { url, token, machineId, dir: agentDir, sharedAudio: false, repos: { xw: { path: srcDir, profile: 'xiaowang' } } },
      baseUrl: url,
      postApi: postApiFor(sock),
      leasePool: { run: (fn) => fn({}), close: async () => {} },
      log,
      deps: {
        sessionId,
        timeoutEnv: {},
        renewIntervalMs: 1_000,
        renewRetryMs: 200,
        prepare: async () => {
          const cwd = join(agentDir, `cwd-${randomUUID().slice(0, 8)}`);
          mkdirSync(cwd, { recursive: true });
          return cwd;
        },
        warmManager: { ensure: async () => { throw new Error('warm server should not be used in evidence tests'); } },
        ...deps,
      },
    });
    runners.push(runner);
    return runner;
  };

  // 模拟真实 TestAgent 拉单前心跳保活（dispatchStaleMs=10s，高负载慢上传/子进程跑几十秒后未刷心跳会被判 snapshot-stale 派不到单）
  const pullFresh = (sock, sessionId) => sock.call('health', healthBody(sessionId)).then(() => sock.call('pull', { sessionId }));
  return {
    url, adminToken, tokenA, tokenB, admin, req, adminJson, adminBytes, submitJob, submitVisualShard,
    sockA, sockB, sessionA, sessionB, makeRunner, baseDir, pullFresh,
  };
}

const listUrlFor = (unitId) => `/v1/units/${encodeURIComponent(unitId)}/evidence`;
const fileUrlFor = (unitId, name) =>
  `${listUrlFor(unitId)}/${String(name).split('/').map(encodeURIComponent).join('/')}`;

test('POST /v1/agent/evidence scope=visual enforces verified dynamic unit, ownership, types, streaming digest and preserves legacy caps', { timeout: 120_000 }, async (t) => {
  const h = await setupVisualHub(t);
  const unitId = await h.submitVisualShard(0);
  const pull = await h.pullFresh(h.sockA, h.sessionA);
  const offer = pull.offer;
  assert.ok(offer?.ledgerUnitId && offer.visual, 'pulled dynamic visual offer');
  assert.equal(offer.ledgerUnitId, unitId);
  const grant = { sessionId: h.sessionA, ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.token };
  assert.equal((await h.sockA.call('accept', grant)).ok, true);
  assert.equal((await h.sockA.call('started', { ...grant, pid: process.pid })).ok, true);

  const visualUpload = (auth, name, body, extra = {}) =>
    h.req(`/v1/agent/evidence?unit=${offer.ledgerUnitId}&name=${encodeURIComponent(name)}&scope=visual`, auth, 'POST', body, {
      'content-type': 'application/octet-stream', ...extra,
    });
  const relVideo = `${'d'.repeat(64)}/clips/walk@0.25x.webm`;
  // 身份与归属边界
  assert.equal((await visualUpload('', relVideo, Buffer.from('x'))).status, 401, 'no auth rejected');
  assert.equal((await visualUpload('Bearer ' + h.tokenB, relVideo, Buffer.from('x'))).status, 403, 'peer machine rejected');
  assert.equal((await h.req(`/v1/agent/evidence?unit=${offer.ledgerUnitId}&name=${encodeURIComponent(relVideo)}&scope=visual&scope=visual`, 'Bearer ' + h.tokenA, 'POST', Buffer.from('x'))).status, 400, 'duplicate scope rejected');
  assert.equal((await visualUpload('Bearer ' + h.tokenA, relVideo, Buffer.from('x'), { 'x-evidence-sha256': 'not-hex' })).status, 400, 'bad sha256 header rejected');

  // 路径穿越与类型白名单
  for (const badName of ['../escape.webm', `a/b/c/d/e/f/g.webm`, 'evil\\x.webm', `${'d'.repeat(64)}/evil.exe`, `${'d'.repeat(64)}/archive.zip`, `${'d'.repeat(64)}/run.js`]) {
    assert.equal((await visualUpload('Bearer ' + h.tokenA, badName, Buffer.from('x'))).status, 400, `rejected name: ${badName}`);
  }
  assert.equal((await h.req(`/v1/agent/evidence?unit=${offer.ledgerUnitId}&name=a.png&scope=bogus`, 'Bearer ' + h.tokenA, 'POST', Buffer.from('x'))).status, 400, 'unknown scope rejected');

  // 旧失败证据上限对同一视觉单元仍然生效（不传 scope=visual）
  const legacyUpload = (name, body) =>
    h.req(`/v1/agent/evidence?unit=${offer.ledgerUnitId}&name=${encodeURIComponent(name)}`, 'Bearer ' + h.tokenA, 'POST', body, { 'content-type': 'application/octet-stream' });
  assert.equal((await legacyUpload('legacy/huge.png', Buffer.alloc(MAX_EVIDENCE_FILE_BYTES + 1))).status, 413, 'legacy 2 MiB cap preserved on visual unit');
  for (let i = 0; i < MAX_EVIDENCE_FILES_PER_UNIT; i += 1) {
    assert.equal((await legacyUpload(`legacy/f${i}.txt`, Buffer.from('x'))).status, 200);
  }
  const overCount = await legacyUpload('legacy/one-too-many.txt', Buffer.from('x'));
  assert.equal(overCount.status, 400, 'legacy 48-file count cap preserved on visual unit');
  assert.equal((await overCount.json()).code, 'EVIDENCE_LIMIT');

  // 非视觉单元（mB 真实账本持有的 game-unit）即使带 scope=visual 也不能用更大上限
  await h.submitJob({ id: randomUUID(), tests: [VIS_UNIT_TS] });
  const pullB = await h.pullFresh(h.sockB, h.sessionB);
  assert.ok(pullB.offer?.ledgerUnitId, 'mB pulled ordinary unit');
  assert.ok(!pullB.offer.visual, 'mB ordinary unit is not a visual shard');
  const unitB = pullB.offer.ledgerUnitId;
  const grantB = { sessionId: h.sessionB, ledgerUnitId: unitB, epoch: pullB.offer.epoch, attempt: pullB.offer.attempt, token: pullB.offer.token };
  assert.equal((await h.sockB.call('accept', grantB)).ok, true);
  const bigBody = Buffer.alloc(MAX_EVIDENCE_FILE_BYTES + 4096, 0x5a); // >2 MiB，旧上限会拒绝
  assert.equal((await h.req(`/v1/agent/evidence?unit=${unitB}&name=${encodeURIComponent(relVideo)}&scope=visual`, 'Bearer ' + h.tokenB, 'POST', bigBody, { 'content-type': 'application/octet-stream' })).status, 403, 'client cannot self-assert visual scope on non-visual unit');

  // scope=visual 在已核验视觉单元上允许 >2 MiB 视频与 @ 文件名，流式 sha256 复核后落盘，管理端可完整下载核验
  const shaBody = sha256Hex(bigBody);
  const upBig = await visualUpload('Bearer ' + h.tokenA, relVideo, bigBody, { 'x-evidence-sha256': shaBody });
  assert.equal(upBig.status, 200, await upBig.clone().text());
  const upBigJson = await upBig.json();
  assert.deepEqual(upBigJson, { ok: true, name: relVideo, size: bigBody.length, sha256: shaBody });
  const gotBig = await h.adminBytes(fileUrlFor(unitId, 'visual/' + relVideo));
  assert.equal(gotBig.length, bigBody.length);
  assert.equal(sha256Hex(gotBig), shaBody);

  // 覆盖同一 name：不占用新文件名额，otherBytes 正确扣掉旧大小；摘要不符拒绝且不落盘
  const big2 = Buffer.alloc(MAX_EVIDENCE_FILE_BYTES + 2048, 0x11);
  const sha2 = sha256Hex(big2);
  assert.equal((await visualUpload('Bearer ' + h.tokenA, relVideo, big2, { 'x-evidence-sha256': sha2 })).status, 200);
  assert.equal(sha256Hex(await h.adminBytes(fileUrlFor(unitId, 'visual/' + relVideo))), sha2);
  const badRel = `${'d'.repeat(64)}/clips/bad.webm`;
  assert.equal((await visualUpload('Bearer ' + h.tokenA, badRel, Buffer.from('corrupt'), { 'x-evidence-sha256': '1'.repeat(64) })).status, 400);
  assert.equal((await h.admin(fileUrlFor(unitId, 'visual/' + badRel))).status, 404, 'digest-mismatched body not stored');

  // 覆盖后列表里 relVideo 只有一个，@ 名称在列表和下载里完整往返
  const listed = await h.adminJson(listUrlFor(unitId));
  assert.equal(listed.files.filter((f) => f.name === 'visual/' + relVideo).length, 1);
  assert.ok(!listed.files.some((f) => f.name.startsWith('.tmp-') || f.name.includes('.tmp-')), 'no temp files exposed in listing');
});

function buildVisualChildSource(opts) {
  return `const OPTS = ${JSON.stringify(opts)};
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const plan = JSON.parse(fs.readFileSync(process.env.E2E_DYNAMIC_VISUAL_PLAN, 'utf8'));
const specFile = OPTS.specFile;
const shardIndex = Number(process.env.E2E_DYNAMIC_VISUAL_SHARD || '0');
const caseHashes = plan.runners[specFile].shards[shardIndex];
if (!Array.isArray(caseHashes) || !caseHashes.length) throw new Error('empty shard caseHashes');
const specKey = specFile.replace(/^game-client\\/tests\\/e2e\\//, '').replace(/\\.spec\\.ts$/, '');
const outRoot = path.join(process.env.E2E_DYNAMIC_VISUAL_ROOT, specKey);
fs.mkdirSync(outRoot, { recursive: true });
const pad = (n) => String(n).padStart(3, '0');
const caseReports = [];
for (const caseHash of caseHashes) {
  const caseDir = path.join(outRoot, caseHash);
  fs.mkdirSync(caseDir, { recursive: true });
  const artifacts = [];
  const put = (kind, rel, buf, extra) => {
    const abs = path.join(caseDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
    artifacts.push(Object.assign({ id: kind + ':' + rel, kind, path: caseHash + '/' + rel, sizeBytes: buf.length, sha256: sha(buf) }, extra || {}));
  };
  for (let i = 0; i < OPTS.frameCount; i++) put('frame', 'frames/' + pad(i) + '.png', Buffer.alloc(128, (i % 200) + 1));
  put('frame-detail', 'frames/000.detail-joints.png', Buffer.alloc(200, 7));
  put('video', 'clips/walk.webm', Buffer.alloc(98304, 3), { clipId: 'walk', speed: 1, mime: 'video/webm' });
  const slowSize = OPTS.bigClip && caseHash === caseHashes[0] ? (2 * 1024 * 1024 + 65536) : 32768;
  put('video', 'clips/walk@0.25x.webm', Buffer.alloc(slowSize, 5), { clipId: 'walk', speed: 0.25, mime: 'video/webm' });
  put('frame-timing', 'frame-timing/walk.json', Buffer.from(JSON.stringify({ clipId: 'walk', frameCount: OPTS.frameCount })));
  put('trajectory', 'trajectory.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
  const report = { caseKey: 'key-' + caseHash, caseHash, adapterId: 'fixture', adapterVersion: '1', frames: [], assertions: [], artifacts, autoVerdict: 'PASS', finalVerdict: 'BLOCKED', durationMs: 10 };
  fs.writeFileSync(path.join(caseDir, 'metrics.json'), JSON.stringify({ caseHash, artifactCount: artifacts.length }));
  caseReports.push(report);
}
if (OPTS.mode === 'incomplete-and-traversal') {
  const h0 = caseReports[0].caseHash;
  caseReports[0].artifacts.push({ id: 'missing-frame', kind: 'frame', path: h0 + '/frames/999.png', sizeBytes: 64, sha256: 'b'.repeat(64) });
  const evilBuf = Buffer.from('OUTSIDE-OF-OUTROOT-EVIL-BYTES');
  fs.writeFileSync(path.resolve(outRoot, '..', 'outside-evil.png'), evilBuf);
  caseReports[0].artifacts.push({ id: 'evil-traversal', kind: 'frame', path: '../outside-evil.png', sizeBytes: evilBuf.length, sha256: sha(evilBuf) });
}
for (const report of caseReports) {
  fs.writeFileSync(path.join(outRoot, report.caseHash, 'manifest.json'), JSON.stringify(report, null, 2));
}
const runManifest = { protocolVersion: '60.2.0', policyVersion: '60.2.0', runId: process.env.E2E_RUN_ID, generatedAt: new Date().toISOString(), reviewStatus: 'reviewPending', cases: caseReports };
fs.writeFileSync(path.join(outRoot, 'manifest.json'), JSON.stringify(runManifest, null, 2));
fs.writeFileSync(path.join(outRoot, 'metrics.json'), JSON.stringify({ runId: process.env.E2E_RUN_ID, cases: caseReports.map((c) => ({ caseHash: c.caseHash })) }));
fs.writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify({ runId: process.env.E2E_RUN_ID, reviewStatus: 'reviewPending' }));
fs.writeFileSync(path.join(outRoot, 'index.html'), '<html><body>fixture visual report</body></html>');
fs.writeFileSync(path.join(outRoot, 'untracked-secret.txt'), 'DO_NOT_UPLOAD_SECRET');
fs.writeFileSync(path.join(outRoot, caseHashes[0], 'undeclared.png'), Buffer.alloc(32, 9));
fs.mkdirSync(process.env.E2E_ARTIFACTS_DIR, { recursive: true });
// 模拟 command.mjs 在 XW_CASE_REPORT_DIR 下写出 raw-cases.json（真实链路里由 command.mjs 的 resultDetails 产出）
if (process.env.XW_CASE_REPORT_DIR) {
  fs.mkdirSync(process.env.XW_CASE_REPORT_DIR, { recursive: true });
  const ok = OPTS.mode !== 'failure';
  fs.writeFileSync(path.join(process.env.XW_CASE_REPORT_DIR, 'raw-cases.json'), JSON.stringify({
    version: 1, code: ok ? 0 : 1, unexpectedSkips: 0,
    tests: [{ id: specFile + ' > visual fixture case', file: specFile, status: ok ? 'passed' : 'failed' }],
  }));
}
if (OPTS.mode === 'failure') {
  fs.writeFileSync(path.join(process.env.E2E_ARTIFACTS_DIR, 'error-context.md'), '# Failure context\\nboom details');
  console.error('visual failure line1');
  console.error('visual failure line2');
  process.exit(1);
}
fs.writeFileSync(path.join(process.env.E2E_ARTIFACTS_DIR, 'playwright-noise.log'), 'unrelated log noise');
process.exit(0);
`;
}

test('successful dynamic visual unit recovers all declared artifacts + videos + reports via existing endpoints with verifiable digests', { timeout: 180_000 }, async (t) => {
  const h = await setupVisualHub(t);
  const unitId = await h.submitVisualShard(0);
  const pull = await h.pullFresh(h.sockA, h.sessionA);
  const offer = pull.offer;
  assert.ok(offer?.ledgerUnitId === unitId && offer.visual, 'pulled expected visual offer');

  const childOpts = { specFile: VIS_SPEC, frameCount: 72, bigClip: true, mode: 'ok' };
  const runner = h.makeRunner({
    machineId: 'mA', token: h.tokenA, sock: h.sockA, sessionId: h.sessionA,
    deps: {
      // 不传 fetch：真实走 globalThis.fetch 流式上传到真实 Hub /v1/agent/evidence
      commandFor: () => ({ exe: process.execPath, args: ['-e', buildVisualChildSource(childOpts)] }),
    },
  });
  await runner.runOffer(offer);
  await runner.stopAll();

  const resInfo = await h.adminJson(`/v1/units/${unitId}/result`);
  assert.equal(resInfo.found, true);

  // 1) 管理端列全量文件（超过旧 200 截断点也必须全部列出）
  const listed = await h.adminJson(listUrlFor(unitId));
  const listedMap = new Map(listed.files.map((f) => [f.name, f.size]));
  assert.ok(listed.files.length > 200, `expected >200 stored visual evidence files, got ${listed.files.length}`);
  assert.ok(listedMap.has(VISUAL_EVIDENCE_INDEX_NAME), 'visual-evidence.json uploaded');
  assert.ok(listedMap.has('visual/manifest.json'), '60 manifest.json uploaded under visual/ namespace');

  // 未声明的任意文件绝不出现
  for (const name of listedMap.keys()) {
    assert.ok(!name.includes('untracked-secret') && !name.includes('undeclared.png') && !name.includes('playwright-noise'), `unexpected file uploaded: ${name}`);
  }

  // 2) 下载完成度索引并核对字段与元数据语义
  const metaBytes = await h.adminBytes(fileUrlFor(unitId, VISUAL_EVIDENCE_INDEX_NAME));
  const meta = JSON.parse(metaBytes.toString('utf8'));
  assert.equal(meta.kind, VISUAL_EVIDENCE_INDEX_KIND);
  assert.equal(meta.unit, unitId);
  assert.equal(meta.complete, true, `meta.complete should be true: missing=${JSON.stringify(meta.missing)} problems=${JSON.stringify(meta.problems)}`);
  assert.equal(meta.status, 'finished');
  assert.deepEqual(meta.missing, []);
  assert.equal(meta.uploadedCount, meta.expectedCount);
  assert.equal(meta.uploadedBytes, meta.expectedBytes);
  assert.equal(listed.files.filter((f) => f.name.startsWith('visual/')).length, meta.expectedCount, 'Hub visual/ files match expectedCount');
  assert.equal(listed.files.length, meta.expectedCount + 2, 'visual/ files + visual-evidence.json index + test-results.json unit detail');
  assert.equal(meta.reviewStatus, 'reviewPending', 'recovery complete is distinct from D12 visual review sign-off');

  // 3) 下载 60 manifest.json，核对报告摘要与 runId 绑定
  const manifestBytes = await h.adminBytes(fileUrlFor(unitId, 'visual/manifest.json'));
  assert.equal(sha256Hex(manifestBytes), meta.manifestSha256, 'manifest.json sha256 matches index manifestSha256');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(manifest.runId, meta.runId, 'manifest runId matches index runId');

  // 4) manifest 声明的每个产物都能按 a.path 直接作为 evidence name 找到，并逐文件下载验证 size + sha256
  const byFile = new Map(meta.files.map((f) => [f.name, f]));
  assert.equal(meta.files.length, meta.expectedCount);
  const artifactEntries = manifest.cases.flatMap((c) => c.artifacts);
  assert.ok(artifactEntries.length > 200, 'expected many declared artifacts');
  let slowClipChecked = false;
  for (const a of artifactEntries) {
    const f = byFile.get(a.path);
    assert.ok(f && f.uploaded === true, `declared artifact present in uploaded files: ${a.path}`);
    assert.equal(f.size, a.sizeBytes, `size matches manifest for ${a.path}`);
    assert.equal(f.sha256, a.sha256, `sha256 matches manifest for ${a.path}`);
    assert.equal(listedMap.get('visual/' + a.path), a.sizeBytes, `listed size matches for ${a.path}`);
    if (a.path.endsWith('walk@0.25x.webm') && a.sizeBytes > MAX_EVIDENCE_FILE_BYTES) slowClipChecked = true;
  }
  assert.ok(slowClipChecked, '0.25x slow-motion video larger than legacy 2 MiB cap was recovered');

  const downloadRoot = join(h.baseDir, 'client-materialized', unitId);
  for (const f of meta.files) {
    assert.equal(f.uploaded, true);
    assert.equal(listedMap.get('visual/' + f.name), f.size, `listed size matches index for ${f.name}`);
    const res = await h.admin(fileUrlFor(unitId, 'visual/' + f.name));
    assert.equal(res.status, 200, `download ${f.name}`);
    assert.match(res.headers.get('content-disposition') || '', /attachment/);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.length, f.size);
    assert.equal(sha256Hex(bytes), f.sha256, `downloaded sha256 verified for ${f.name}`);
    const dest = resolve(downloadRoot, ...f.name.split('/'));
    assert.ok(dest.startsWith(resolve(downloadRoot) + sep), 'materialized path contained');
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
  }
  // 落盘后的目录即 60 outRoot 结构：manifest.json 声明的相对路径全部存在且哈希一致
  for (const a of artifactEntries) {
    const p = join(downloadRoot, ...a.path.split('/'));
    assert.equal(sha256Hex(readFileSync(p)), a.sha256);
  }
});

test('incomplete visual recovery (missing, traversal, upload rejection, budget) is never silently marked complete', { timeout: 180_000 }, async (t) => {
  const h = await setupVisualHub(t);

  // A) 本地缺声明产物 + manifest 里塞越界 ../ 声明（文件真实存在于 outRoot 外）：unit 仍按子进程退出码通过，但证据索引 complete=false
  const unitA = await h.submitVisualShard(0);
  const offerA = (await h.pullFresh(h.sockA, h.sessionA)).offer;
  assert.equal(offerA.ledgerUnitId, unitA);
  const runnerA = h.makeRunner({
    machineId: 'mA', token: h.tokenA, sock: h.sockA, sessionId: h.sessionA,
    deps: { commandFor: () => ({ exe: process.execPath, args: ['-e', buildVisualChildSource({ specFile: VIS_SPEC, frameCount: 2, bigClip: false, mode: 'incomplete-and-traversal' })] }) },
  });
  await runnerA.runOffer(offerA);
  const metaA = JSON.parse((await h.adminBytes(fileUrlFor(unitA, VISUAL_EVIDENCE_INDEX_NAME))).toString('utf8'));
  assert.equal(metaA.complete, false, 'missing/traversal items must never be reported complete');
  assert.ok(metaA.missing.some((m) => typeof m.name === 'string' && m.name.endsWith('/frames/999.png') && m.reason === 'missing-file'), `missing frame listed in ${JSON.stringify(metaA.missing)}`);
  assert.ok(metaA.missing.some((m) => m.reason === 'noncanonical-or-traversal-path'), 'traversal declaration listed in missing');
  const listA = await h.adminJson(listUrlFor(unitA));
  assert.ok(!listA.files.some((f) => f.name.includes('outside-evil') || f.name.includes('999.png')), 'missing/traversal targets were not uploaded');
  assert.ok(listA.files.some((f) => f.name === 'visual/manifest.json'), 'present items still recovered for diagnosis');

  // B) 上传被拒绝（某段录像 HTTP 413）：索引如实标记 complete=false，该录像 uploaded=false 并出现在 missing
  const unitB = await h.submitVisualShard(1);
  const offerB = (await h.pullFresh(h.sockA, h.sessionA)).offer;
  assert.equal(offerB.ledgerUnitId, unitB);
  const realFetch = globalThis.fetch;
  const rejectSlowClipFetch = async (input, init) => {
    const u = String(input?.url ?? input);
    if (u.includes('/v1/agent/evidence') && u.includes(encodeURIComponent('walk@0.25x.webm'))) {
      return new Response(JSON.stringify({ ok: false, code: 'EVIDENCE_LIMIT' }), { status: 413 });
    }
    return realFetch(input, init);
  };
  const runnerB = h.makeRunner({
    machineId: 'mA', token: h.tokenA, sock: h.sockA, sessionId: h.sessionA,
    deps: {
      fetch: rejectSlowClipFetch,
      commandFor: () => ({ exe: process.execPath, args: ['-e', buildVisualChildSource({ specFile: VIS_SPEC, frameCount: 1, bigClip: false, mode: 'ok' })] }),
    },
  });
  await runnerB.runOffer(offerB);
  const metaB = JSON.parse((await h.adminBytes(fileUrlFor(unitB, VISUAL_EVIDENCE_INDEX_NAME))).toString('utf8'));
  assert.equal(metaB.complete, false, 'unuploadable item must mark recovery incomplete');
  assert.ok(metaB.missing.some((m) => m.name?.endsWith('clips/walk@0.25x.webm') && m.reason === 'http-413'), `expected http-413 missing entry, got ${JSON.stringify(metaB.missing)}`);
  const recB = metaB.files.find((f) => f.name?.endsWith('clips/walk@0.25x.webm'));
  assert.ok(recB && recB.uploaded === false);
  const listB = await h.adminJson(listUrlFor(unitB));
  assert.ok(!listB.files.some((f) => f.name?.endsWith('clips/walk@0.25x.webm')), 'rejected clip not stored on Hub');

  // C) 收集器抛错：绝不影响子进程已通过的 done 上报，同时尽力上传 complete=false 的索引
  const unitC = await h.submitVisualShard(2);
  const offerC = (await h.pullFresh(h.sockA, h.sessionA)).offer;
  assert.equal(offerC.ledgerUnitId, unitC);
  let throwingCollectCalls = 0;
  const runnerC = h.makeRunner({
    machineId: 'mA', token: h.tokenA, sock: h.sockA, sessionId: h.sessionA,
    deps: {
      collectVisualEvidence: () => { throwingCollectCalls += 1; throw new Error('collector exploded'); },
      commandFor: () => ({ exe: process.execPath, args: ['-e', 'process.exit(0)'] }),
    },
  });
  await runnerC.runOffer(offerC);
  assert.equal(throwingCollectCalls, 1);
  const resInfoC = await h.adminJson(`/v1/units/${unitC}/result`);
  assert.equal(resInfoC.found && resInfoC.full.code === 0, true, 'done still reported success when evidence collector fails');
  const metaC = JSON.parse((await h.adminBytes(fileUrlFor(unitC, VISUAL_EVIDENCE_INDEX_NAME))).toString('utf8'));
  assert.equal(metaC.complete, false);
  assert.ok(metaC.problems.length > 0 && metaC.missing.length > 0);

  // D) 上传预算耗尽：未传的项如实记 missing，complete=false，done 不被挂死
  const unitD = await h.submitVisualShard(3);
  const offerD = (await h.pullFresh(h.sockA, h.sessionA)).offer;
  assert.equal(offerD.ledgerUnitId, unitD);
  const slowItemFetch = async (input, init) => {
    const u = String(input?.url ?? input);
    if (u.includes('/v1/agent/evidence') && !u.includes('name=visual-evidence.json')) {
      await new Promise((r) => setTimeout(r, 300));
    }
    return realFetch(input, init);
  };
  const runnerD = h.makeRunner({
    machineId: 'mA', token: h.tokenA, sock: h.sockA, sessionId: h.sessionA,
    deps: {
      fetch: slowItemFetch,
      visualEvidenceBudgetMs: 1000,
      commandFor: () => ({ exe: process.execPath, args: ['-e', buildVisualChildSource({ specFile: VIS_SPEC, frameCount: 12, bigClip: false, mode: 'ok' })] }),
    },
  });
  await runnerD.runOffer(offerD);
  const metaD = JSON.parse((await h.adminBytes(fileUrlFor(unitD, VISUAL_EVIDENCE_INDEX_NAME))).toString('utf8'));
  assert.equal(metaD.complete, false, 'budget-exhausted recovery is not complete');
  assert.ok(metaD.uploadedCount < metaD.expectedCount);
  assert.ok(metaD.missing.some((m) => m.reason === 'upload-budget-exhausted'));
});

test('visual evidence recovery uploads many small files concurrently and completes within budget', { timeout: 120_000 }, async (t) => {
  const h = await setupVisualHub(t);
  const unitId = await h.submitVisualShard(0);
  const offer = (await h.pullFresh(h.sockA, h.sessionA)).offer;
  assert.equal(offer.ledgerUnitId, unitId);
  const realFetch = globalThis.fetch;
  let inFlight = 0;
  let maxInFlight = 0;
  const slowItemFetch = async (input, init) => {
    const u = String(input?.url ?? input);
    if (u.includes('/v1/agent/evidence') && !u.includes('name=visual-evidence.json')) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 60));
      } finally {
        inFlight -= 1;
      }
    }
    return realFetch(input, init);
  };
  // ~140 个产物 × 60ms 若串行约 8.4s > 5.1s 有效上传窗口；并发 8 约 1.2s 内完成
  const runner = h.makeRunner({
    machineId: 'mA', token: h.tokenA, sock: h.sockA, sessionId: h.sessionA,
    deps: {
      fetch: slowItemFetch,
      visualEvidenceBudgetMs: 6000,
      commandFor: () => ({ exe: process.execPath, args: ['-e', buildVisualChildSource({ specFile: VIS_SPEC, frameCount: 40, bigClip: false, mode: 'ok' })] }),
    },
  });
  await runner.runOffer(offer);
  const meta = JSON.parse((await h.adminBytes(fileUrlFor(unitId, VISUAL_EVIDENCE_INDEX_NAME))).toString('utf8'));
  assert.equal(meta.complete, true, `concurrent recovery should finish within budget: ${JSON.stringify(meta.missing.slice(0, 3))}`);
  assert.equal(meta.status, 'finished');
  assert.equal(meta.uploadedCount, meta.expectedCount);
  assert.equal(meta.missing.length, 0);
  assert.ok(meta.expectedCount >= 60, `fixture should produce many files, got ${meta.expectedCount}`);
  assert.ok(maxInFlight >= 4, `uploads should actually overlap (maxInFlight=${maxInFlight})`);
});

test('failure evidence on visual units without retainVisualEvidence keeps legacy failure contract (no auto video upload)', { timeout: 120_000 }, async (t) => {
  const h = await setupVisualHub(t);
  const unitId = await h.submitVisualShard(3, false);
  const offer = (await h.pullFresh(h.sockA, h.sessionA)).offer;
  assert.equal(offer.ledgerUnitId, unitId);

  const uploadedUrls = [];
  const realFetch = globalThis.fetch;
  const recordingFetch = async (input, init) => {
    const u = String(input?.url ?? input);
    if (u.includes('/v1/agent/evidence')) uploadedUrls.push(u);
    return realFetch(input, init);
  };
  let failureCollectCalls = 0;
  let visualCollectCalls = 0;
  const runner = h.makeRunner({
    machineId: 'mA', token: h.tokenA, sock: h.sockA, sessionId: h.sessionA,
    deps: {
      fetch: recordingFetch,
      collectFailureEvidence: (dir) => { failureCollectCalls += 1; return collectFailureEvidence(dir); },
      collectVisualEvidence: () => { visualCollectCalls += 1; throw new Error('visual recovery must not run without retainVisualEvidence'); },
      commandFor: () => ({ exe: process.execPath, args: ['-e', buildVisualChildSource({ specFile: VIS_SPEC, frameCount: 1, bigClip: false, mode: 'failure' })] }),
    },
  });
  await runner.runOffer(offer);

  assert.equal(failureCollectCalls, 1, 'failure path used collectFailureEvidence');
  assert.equal(visualCollectCalls, 0, 'visual recovery collector never called on failure');
  assert.ok(uploadedUrls.length >= 1, 'failure evidence uploaded');
  assert.ok(uploadedUrls.every((u) => !u.includes('scope=visual')), 'failure uploads do not use visual scope params');

  const resInfo = await h.adminJson(`/v1/units/${unitId}/result`);
  assert.equal(resInfo.full.code, 1);
  assert.ok(resInfo.full.outputTail.includes('visual failure line'));

  const listed = await h.adminJson(listUrlFor(unitId));
  const names = listed.files.map((f) => f.name);
  assert.ok(names.includes('playwright-artifacts/error-context.md'), 'error-context.md uploaded as failure evidence');
  assert.ok(!names.some((n) => n.endsWith('.webm') || n.endsWith('.mp4')), 'videos still excluded from failure evidence');
  assert.ok(!names.includes(VISUAL_EVIDENCE_INDEX_NAME), 'no visual-evidence.json on failure path');
  assert.ok(!names.includes('manifest.json'), 'failure evidence manifest keeps runDir-relative name, not visual root layout');
});

test('retainVisualEvidence defaults off for passing visual units and turns on opt-in recovery', { timeout: 120_000 }, async (t) => {
  const h = await setupVisualHub(t);
  const unitId = await h.submitVisualShard(0, false);
  const offer = (await h.pullFresh(h.sockA, h.sessionA)).offer;
  assert.equal(offer.retainVisualEvidence, undefined, 'non-opt-in offer does not carry retainVisualEvidence');
  const runner = h.makeRunner({
    machineId: 'mA', token: h.tokenA, sock: h.sockA, sessionId: h.sessionA,
    deps: { commandFor: () => ({ exe: process.execPath, args: ['-e', buildVisualChildSource({ specFile: VIS_SPEC, frameCount: 1, bigClip: false, mode: 'ok' })] }) },
  });
  await runner.runOffer(offer);
  const listed = await h.adminJson(listUrlFor(unitId));
  assert.ok(!listed.files.some((f) => f.name.startsWith('visual/')), 'non-opt-in visual unit uploads zero media files to Hub');
  assert.ok(!listed.files.some((f) => f.name === VISUAL_EVIDENCE_INDEX_NAME), 'no visual-evidence.json on non-opt-in unit');
});
