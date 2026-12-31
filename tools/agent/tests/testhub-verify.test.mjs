import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildCandidate } from '../integration.mjs';
import { verifyCandidateOnTestHub, defaultTesthubRunner } from '../testhub-verify.mjs';

const IMPACT_STUB = `
import { execFileSync } from 'node:child_process';
export async function createPlan({ root, base }) {
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
  return {
    schemaVersion: 1, policyVersion: 'stub', root, taskId: 't77', repoId: git('rev-parse', '--git-common-dir'),
    baseSha: git('rev-parse', base + '^{commit}'), headSha: git('rev-parse', 'HEAD'), historical: false, coverage: 'focused',
    changedFiles: [], blocked: globalThis.__PLAN_BLOCKED ?? [], level: 'T1',
    tests: globalThis.__PLAN_TESTS ?? [{ id: 'game-unit', kind: 'unit', files: ['game-client/tests/unit/a.test.ts'] }],
    ...(globalThis.__PLAN_REG ? { regression: globalThis.__PLAN_REG } : {}),
    ...(globalThis.__PLAN_DV ? { dynamicVisual: globalThis.__PLAN_DV } : {}),
    viewports: [], unmapped: [], deferred: [],
  };
}
`;

const EVIDENCE_STUB = `
export function dynamicVisualEvidenceProblems(plan, report) {
  return globalThis.__DV_CHECK ? globalThis.__DV_CHECK(report) : [];
}
`;

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function setupRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'tv-verify-'));
  t.after(() => {
    delete globalThis.__PLAN_TESTS;
    delete globalThis.__PLAN_BLOCKED;
    delete globalThis.__PLAN_REG;
    delete globalThis.__PLAN_DV;
    delete globalThis.__DV_CHECK;
    rmSync(root, { recursive: true, force: true, maxRetries: 25, retryDelay: 250 });
  });
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', remote]);
  mkdirSync(repo, { recursive: true });
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'T');
  git('config', 'user.email', 't@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const put = (rel, text) => {
    const p = join(repo, ...rel.split('/'));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  };
  put('game-client/src/x.ts', 'export const x = 1;\n');
  put('tools/testing/impact.mjs', IMPACT_STUB);
  put('tools/testing/evidence.mjs', EVIDENCE_STUB);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', remote);
  git('push', '-q', '-u', 'origin', 'main');

  const wt = join(root, 'src-wt');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'src-branch', wt, base], { cwd: repo });
  writeFileSync(join(wt, 'game-client/src/y.ts'), 'export const y = 1;\n');
  execFileSync('git', ['add', 'game-client/src/y.ts'], { cwd: wt });
  execFileSync('git', ['commit', '-q', '-m', 'src'], { cwd: wt });
  const srcSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf8' }).trim();

  const built = buildCandidate(repo, { ours: base, theirs: srcSha, base, parents: [base, srcSha], paragraphs: ['merge candidate'], source: srcSha });
  const candidateSha = built.sha;
  const candDir = join(root, 'cand-wt');
  execFileSync('git', ['worktree', 'add', '-q', '--detach', candDir, candidateSha], { cwd: repo });
  return { root, repo, candDir, candidateSha, base, srcSha, git };
}

function makeReader({ unitsByBatch, casePagesByUnit = {}, visualBundles = {} }) {
  return {
    async batchSummary(id) {
      return { id, status: 'passed', done: true, inputs: [] };
    },
    async batchUnitsPage(id, { after = null, limit = 1 } = {}) {
      // 非破坏性的真实游标分页（每次最多 1 条，不消费原数组，同一批次可被多次核验）
      const all = [...(unitsByBatch[id] ?? [])].sort((a, b) => (a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0));
      const list = after ? all.filter((u) => u.unitId > after) : all;
      const cap = Math.max(1, Math.min(Number(limit) || 1, 1));
      const page = list.slice(0, cap);
      return { status: 'passed', done: true, units: page, nextAfter: list.length > page.length && page.length ? page[page.length - 1].unitId : null };
    },
    async unitDetail(detailUrl, query = {}) {
      const key = detailUrl + '|' + (query.after ?? 0);
      return casePagesByUnit[key] ?? casePagesByUnit[detailUrl] ?? { detail: { available: true, unexpectedSkips: 0, cases: { items: [], total: 0, nextAfter: null } } };
    },
    async listEvidence(unitId) {
      const b = visualBundles[unitId];
      if (!b) return { files: [] };
      return { files: [...b.files.keys()].map((name) => ({ name, size: b.files.get(name).length })) };
    },
    async evidenceBytes(unitId, name) {
      const buf = visualBundles[unitId]?.files.get(name);
      if (!buf) throw new Error('not found ' + name);
      return buf;
    },
  };
}

test('verifyCandidateOnTestHub validates exact candidate SHA, selectors, shard completeness and paged cases', async (t) => {
  const { candDir, candidateSha, base } = setupRepo(t);
  const reqFile = 'game-client/tests/unit/a.test.ts';
  const baseUnit = {
    unitId: 'a'.repeat(64), kind: 'game-unit', file: reqFile, files: [reqFile], sha: candidateSha,
    state: 'passed', started: true, detailUrl: '/v1/units/' + 'a'.repeat(64) + '/result', caseSummary: { total: 2, passed: 2, failed: 0, skipped: 0 },
  };
  const okArgs = { taskId: 't77', kind: 'feat', baseSha: base, sourceBaseSha: base, headSha: candidateSha, sourceSha: 'src', phase: 'main', batchIds: ['b1'] };

  // 1) 正常通过：cases 分两页全部拉入 evidence.phases
  globalThis.__PLAN_TESTS = [{ id: 'game-unit', kind: 'unit', files: [reqFile] }];
  const casesUrl = baseUnit.detailUrl;
  const freshReader1 = makeReader({ unitsByBatch: { b1: [baseUnit] } });
  freshReader1.unitDetail = async (url, q = {}) => {
    const after = Number(q.after ?? 0);
    if (after === 0) return { detail: { available: true, unexpectedSkips: 0, casesTruncated: false, cases: { items: [{ id: reqFile + ' > c1', file: reqFile, status: 'passed' }], total: 2, nextAfter: 1 } } };
    return { detail: { available: true, unexpectedSkips: 0, casesTruncated: false, cases: { items: [{ id: reqFile + ' > c2', file: reqFile, status: 'passed' }], total: 2, nextAfter: null } } };
  };
  const proof = await verifyCandidateOnTestHub(candDir, { ...okArgs, testhubReader: freshReader1 });
  assert.equal(proof.evidence.key, 'testhub:b1');
  assert.equal(proof.phases, undefined);
  assert.equal(proof.evidence.phases[0].tests.length, 2);
  assert.equal(proof.gate.ok, true);
  assert.equal(proof.reused, true);

  // 2) SHA 不匹配 → exit 3 (stale)
  await assert.rejects(
    verifyCandidateOnTestHub(candDir, { ...okArgs, testhubReader: makeReader({ unitsByBatch: { b1: [{ ...baseUnit, sha: '0'.repeat(40) }] } }) }),
    (e) => e.exitCode === 3,
  );

  // 3) 缺少必需选择器 → exit 2 (blocked)
  await assert.rejects(
    verifyCandidateOnTestHub(candDir, { ...okArgs, testhubReader: makeReader({ unitsByBatch: { b1: [{ ...baseUnit, files: ['game-client/tests/unit/other.test.ts'] }] } }) }),
    (e) => e.exitCode === 2,
  );

  // 4) 单元失败 → exit 1
  await assert.rejects(
    verifyCandidateOnTestHub(candDir, { ...okArgs, testhubReader: makeReader({ unitsByBatch: { b1: [{ ...baseUnit, state: 'failed', error: 'boom' }] } }) }),
    (e) => e.exitCode === 1,
  );

  // 5) 批次未跑完 → exit 2
  const runningReader = makeReader({ unitsByBatch: { b1: [baseUnit] } });
  runningReader.batchSummary = async () => ({ id: 'b1', status: 'running', done: false });
  await assert.rejects(verifyCandidateOnTestHub(candDir, { ...okArgs, testhubReader: runningReader }), (e) => e.exitCode === 2);

  // 6) 视觉分片缺分片索引 → exit 2
  const vFile = 'game-client/tests/e2e/home/home.dynamic-visual-v.spec.ts';
  globalThis.__PLAN_TESTS = [{ id: 'game-e2e', kind: 'e2e', files: [vFile] }];
  globalThis.__PLAN_DV = { runners: [{ file: vFile, count: 1, cases: ['h1'] }] };
  const v0 = { ...baseUnit, unitId: 'b'.repeat(64), kind: 'game-e2e', file: vFile, files: [vFile], visual: { index: 0, count: 2 } };
  await assert.rejects(
    verifyCandidateOnTestHub(candDir, { ...okArgs, testhubReader: makeReader({ unitsByBatch: { b1: [v0] } }) }),
    (e) => e.exitCode === 2 && /visual shards incomplete/.test(e.message),
  );

  // 7) 视觉证据拉回、哈希核验与本地已签收文件不被重拉覆盖
  globalThis.__PLAN_TESTS = [{ id: 'game-e2e', kind: 'e2e', files: [vFile] }];
  globalThis.__PLAN_DV = { runners: [{ file: vFile, count: 1, cases: ['h1'] }] };
  const vu = { ...v0, visual: { index: 0, count: 1 } };
  const mBuf = Buffer.from(JSON.stringify({ runId: 'r1', head: candidateSha, cases: [] }));
  const fBuf = Buffer.from('pngbytes');
  const metaObj = {
    version: 1, status: 'finished', complete: true, unit: vu.unitId, missing: [],
    manifest: 'manifest.json', manifestSha256: sha256Hex(mBuf),
    files: [
      { name: 'manifest.json', uploaded: true, size: mBuf.length, sha256: sha256Hex(mBuf) },
      { name: 'c1/frames/000.png', uploaded: true, size: fBuf.length, sha256: sha256Hex(fBuf) },
    ],
  };
  const sBuf = Buffer.from(JSON.stringify({ runId: 'r1', reviewStatus: 'reviewPending' }));
  const kBuf = Buffer.from(JSON.stringify({ runId: 'r1', cases: [] }));
  metaObj.files.push(
    { name: 'summary.json', uploaded: true, size: sBuf.length, sha256: sha256Hex(sBuf) },
    { name: 'metrics.json', uploaded: true, size: kBuf.length, sha256: sha256Hex(kBuf) },
  );
  const metaBuf = Buffer.from(JSON.stringify(metaObj));
  const files = new Map([
    ['visual-evidence.json', metaBuf],
    ['visual/manifest.json', mBuf],
    ['visual/summary.json', sBuf],
    ['visual/metrics.json', kBuf],
    ['visual/c1/frames/000.png', fBuf],
  ]);
  const vReader = makeReader({ unitsByBatch: { b1: [vu] }, visualBundles: { [vu.unitId]: { files } } });
  vReader.unitDetail = async () => ({ detail: { available: false } });

  globalThis.__DV_CHECK = (report) => {
    const d = report.dynamicVisual.specs[0].dir;
    if (!readFileSync(join(d, 'c1/frames/000.png'), 'utf8').includes('pngbytes')) return ['missing pulled frame'];
    const m = JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8'));
    return m.localSigned === true ? [] : ['visual review pending'];
  };
  let capturedDirs = null;
  await assert.rejects(
    verifyCandidateOnTestHub(candDir, { ...okArgs, testhubReader: vReader }),
    (e) => {
      if (!(e.exitCode === 2 && Array.isArray(e.captureDirs) && e.captureDirs.length === 1)) return false;
      capturedDirs = e.captureDirs;
      return true;
    },
  );
  const localDir = capturedDirs[0];
  writeFileSync(join(localDir, 'reviews.json'), '{"records":{}}');
  writeFileSync(join(localDir, 'manifest.json'), JSON.stringify({ ...JSON.parse(mBuf.toString('utf8')), localSigned: true }));
  globalThis.__DV_CHECK = (report) => {
    const d = report.dynamicVisual.specs[0].dir;
    const m = JSON.parse(readFileSync(join(d, 'manifest.json'), 'utf8'));
    return m.localSigned === true ? [] : ['signed manifest was overwritten!'];
  };
  const okProof = await verifyCandidateOnTestHub(candDir, { ...okArgs, testhubReader: vReader });
  assert.equal(okProof.visualInspection, 'complete');

  // 采集端真实 manifest.head 是 rev-parse --short HEAD 短 SHA：前缀匹配候选即认可，真不同提交仍按过期拒绝
  const localManifestPath = join(localDir, 'manifest.json');
  const signedManifest = JSON.parse(readFileSync(localManifestPath, 'utf8'));
  writeFileSync(localManifestPath, JSON.stringify({ ...signedManifest, head: candidateSha.slice(0, 8) }));
  const shortOk = await verifyCandidateOnTestHub(candDir, { ...okArgs, testhubReader: vReader });
  assert.equal(shortOk.visualInspection, 'complete');
  writeFileSync(localManifestPath, JSON.stringify({ ...signedManifest, head: 'deadbeefdead' }));
  await assert.rejects(
    verifyCandidateOnTestHub(candDir, { ...okArgs, testhubReader: vReader }),
    (e) => e.exitCode === 3 && /manifest\.head/.test(e.message),
  );
});

test('defaultTesthubRunner uses real HTTP estimate, submit and long-poll and honors 30-minute confirmation gate', async (t) => {
  const { createServer } = await import('node:http');
  let needConfirm = false;
  let postCount = 0;
  let lastBody = null;
  const sha40 = 'c'.repeat(40);
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/v1/estimates') {
        res.end(JSON.stringify({ ok: true, requiresUserConfirmation: needConfirm, estimatedHubSeconds: needConfirm ? 2500 : 20 }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/jobs') {
        postCount++;
        lastBody = JSON.parse(body);
        res.end(JSON.stringify({ id: lastBody.id, status: 'queued', done: false, cursor: 'c1', counts: {}, units: [] }));
        return;
      }
      if (req.method === 'GET' && /\/v1\/jobs\/[^/]+\/wait/.test(req.url)) {
        const id = req.url.split('/')[4];
        res.end(JSON.stringify({
          id, status: 'passed', done: true, cursor: 'c2', repo: 'xiaowang',
          counts: { pending: 0, reserved: 0, running: 0, committing: 0, passed: 1, failed: 0, blocked: 0, cancelled: 0 },
          inputs: [{ branch: 'b', sha: sha40 }],
          units: [{ unitId: 'u'.repeat(64), state: 'passed', file: 'game-client/tests/unit/a.test.ts', files: ['game-client/tests/unit/a.test.ts'], sha: sha40, kind: 'game-unit' }],
        }));
        return;
      }
      if (req.method === 'GET' && /\/v1\/jobs\/[^/]+$/.test(req.url)) {
        const id = req.url.split('/')[4];
        res.end(JSON.stringify({ id, status: 'running', done: false, cursor: 'c1', counts: {}, units: [] }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const cfgPath = join(mkdtempSync(join(tmpdir(), 'tv-cli-cfg-')), 'cli.json');
  t.after(() => { try { rmSync(dirname(cfgPath), { recursive: true, force: true }); } catch { /* ignore */ } });
  writeFileSync(cfgPath, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, adminToken: 'tok_test_123456' }));
  const prevCfg = process.env.TESTHUB_CONFIG;
  process.env.TESTHUB_CONFIG = cfgPath;
  t.after(() => { if (prevCfg === undefined) delete process.env.TESTHUB_CONFIG; else process.env.TESTHUB_CONFIG = prevCfg; });

  const args = { branch: 'test/release-' + sha40, selectors: ['game-client/tests/unit/a.test.ts'], candidateSha: sha40, retainVisualEvidence: true };
  const ok = await defaultTesthubRunner(args);
  assert.equal(ok.code, 0, JSON.stringify(ok));
  assert.equal(ok.batchIds.length, 1);
  assert.equal(postCount, 1);
  assert.equal(lastBody.retainVisualEvidence, true);
  assert.deepEqual(lastBody.branches, [args.branch]);

  needConfirm = true;
  const gated = await defaultTesthubRunner(args);
  assert.equal(gated.code, 3, '30-minute estimate gate blocks submission without confirmYes');
  assert.equal(postCount, 1, 'no second POST /v1/jobs when confirmation required');
});

test('verifyCandidateOnTestHub runs local-only skills stage via localStageRunner and fails closed on unknown or failing stages', async (t) => {
  const { candDir, candidateSha, base } = setupRepo(t);
  const baseArgs = { taskId: 't77', kind: 'feat', baseSha: base, sourceBaseSha: base, headSha: candidateSha, sourceSha: 'src', phase: 'main' };

  // 1) skills 纯本地轻量阶段：无 TestHub 批次也放行，且不调用 TestHub runner
  globalThis.__PLAN_TESTS = [{ id: 'skills', kind: 'static' }];
  t.after(() => { delete globalThis.__PLAN_TESTS; });
  let localCalls = 0, thRunnerCalls = 0;
  const ok = await verifyCandidateOnTestHub(candDir, {
    ...baseArgs,
    testhubReader: {},
    testhubRunner: async () => { thRunnerCalls += 1; return { code: 0, batchIds: [] }; },
    localStageRunner: async (_path, stage) => { localCalls += 1; assert.equal(stage.id, 'skills'); },
  });
  assert.equal(localCalls, 1);
  assert.equal(thRunnerCalls, 0, 'local-only skills plan must not submit TestHub batch');
  assert.equal(ok.evidence.phases[0].id, 'skills');
  assert.equal(ok.evidence.phases[0].status, 'passed');

  // 2) 本地阶段执行失败 → exitCode 1 fail closed
  let failCode = 0;
  await verifyCandidateOnTestHub(candDir, {
    ...baseArgs,
    testhubReader: {},
    localStageRunner: async () => { throw new Error('skills mismatch'); },
  }).catch((e) => { failCode = e.exitCode ?? 0; });
  assert.equal(failCode, 1, 'failing local skills stage must fail with exit code 1');

  // 3) 未知无 token 阶段 → fail closed (blocked, exitCode 2)，不会拿空 selectors 去乱配 u.kind
  globalThis.__PLAN_TESTS = [{ id: 'unknown-custom-stage', kind: 'static' }];
  let unknownCode = 0;
  await verifyCandidateOnTestHub(candDir, { ...baseArgs, testhubReader: makeReader({ unitsByBatch: {} }), batchIds: ['b1'] }).catch((e) => { unknownCode = e.exitCode ?? 0; });
  assert.equal(unknownCode, 2, 'unknown TestHub-less stage without files must be blocked with code 2');
});
