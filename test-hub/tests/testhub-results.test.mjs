import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  finalizeCaseDetail, filterCaseItems, summarizeCases, CASE_DETAIL_FILE, MAX_CASE_DETAIL_BYTES,
} from '../case-results.mjs';
import { runCommandCli } from '../../tools/testing/command.mjs';
import { start } from '../server.mjs';
import { createSocket } from '../socket.mjs';
import { runCli } from '../cli.mjs';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const key = () => randomBytes(24).toString('hex');

test('finalizeCaseDetail keeps raw statuses, redacts secrets, and truncates only cases with accurate summary', () => {
  const raw = {
    code: 1,
    unexpectedSkips: 1,
    tests: [
      { id: '/abs/a.test.ts > one', file: '/abs/a.test.ts', status: 'passed', durationMs: 12.4 },
      { id: '/abs/a.test.ts > two', file: '/abs/a.test.ts', status: 'failed', durationMs: 5, error: 'boom token-supersecret-999 ' + 'x'.repeat(5000), category: 'assertion' },
      { id: '/abs/b.test.ts > three', file: '/abs/b.test.ts', status: 'skipped' },
      { id: '/abs/b.test.ts > four', file: '/abs/b.test.ts', status: 'deferred' },
    ],
  };
  const r = finalizeCaseDetail({ raw, unitId: 'u'.repeat(64), sha: 'a'.repeat(40), secrets: ['token-supersecret-999'] });
  assert.equal(r.ok, true);
  const p = JSON.parse(r.buf.toString('utf8'));
  assert.deepEqual(p.summary, { total: 4, passed: 1, failed: 1, skipped: 2, unexpectedSkips: 1 });
  assert.equal(p.cases.length, 4);
  assert.equal(p.cases[1].status, 'failed');
  assert.ok(!p.cases[1].error.includes('token-supersecret-999'));
  assert.ok(p.cases[1].error.includes('[redacted]'));
  assert.ok(p.cases[1].error.length <= 1000);
  assert.equal(sha256(r.buf), r.sha256);

  assert.equal(filterCaseItems(p.cases, 'failed').length, 1);
  assert.equal(filterCaseItems(p.cases, 'passed').length, 1);
  assert.equal(filterCaseItems(p.cases, 'skipped').length, 2);
  assert.throws(() => filterCaseItems(p.cases, 'bogus'));

  // 很小的 maxBytes 强制触发截断：summary.total 仍反映全部用例，失败用例优先保留
  const many = finalizeCaseDetail({
    raw: { code: 1, tests: Array.from({ length: 80 }, (_, i) => ({ id: `t${i}`, file: 'f', status: i === 79 ? 'failed' : 'passed', error: 'e'.repeat(120) })) },
    unitId: 'u', sha: 's', maxBytes: 900,
  });
  const mp = JSON.parse(many.buf.toString('utf8'));
  assert.equal(mp.summary.total, 80);
  assert.equal(mp.casesTruncated, true);
  assert.ok(r.buf.length < 2 * 1024 * 1024 && many.size <= 900);
  assert.equal(mp.cases[0].status, 'failed', 'failed cases prioritized when truncating');
});

test('command.mjs emits raw-cases.json via resultDetails only when XW_CASE_REPORT_DIR is set', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cmd-case-detail-'));
  try {
    const runFake = async (name, args, withDir) => {
      const reportDir = join(root, name + (withDir ? '-on' : '-off'));
      let seenArgs = null;
      const code = await runCommandCli([name, ...args], {
        cwd: root,
        env: { ...process.env, ...(withDir ? { XW_CASE_REPORT_DIR: reportDir } : { XW_CASE_REPORT_DIR: '' }) },
        gitFn: () => root + '\n',
        jobCommandsFn: (r, job, extras) => [{ cwd: r, args: ['vitest', 'run', ...extras] }],
        gameE2eCommandsFn: () => [],
        runGuardedFn: async (_exe, cmdArgs) => {
          seenArgs = cmdArgs;
          const outArg = cmdArgs.find((a) => String(a).startsWith('--outputFile.json='));
          if (outArg) {
            const outFile = outArg.slice('--outputFile.json='.length);
            writeFileSync(outFile, JSON.stringify({
              testResults: [{ name: '/repo/game-client/tests/unit/a.test.ts', assertionResults: [{ fullName: 'works', status: 'passed', duration: 3 }] }],
            }));
          }
          return 0;
        },
      });
      return { code, seenArgs, reportDir };
    };
    const off = await runFake('game-unit', ['tests/unit/a.test.ts'], false);
    assert.equal(off.code, 0);
    assert.ok(!off.seenArgs.some((a) => String(a).includes('--reporter=json')), 'no reporter injection without XW_CASE_REPORT_DIR');

    const on = await runFake('game-unit', ['tests/unit/a.test.ts'], true);
    assert.equal(on.code, 0);
    assert.ok(on.seenArgs.includes('--reporter=json'));
    const rawOut = JSON.parse(readFileSync(join(on.reportDir, 'raw-cases.json'), 'utf8'));
    assert.equal(rawOut.tests.length, 1);
    assert.equal(rawOut.tests[0].status, 'passed');
    assert.match(rawOut.tests[0].id, /> works$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('TestHub returns detailed results for pass and fail with pagination, sha checks and CLI details --out', async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hub-detail-results-'));
  const serverDir = join(baseDir, 'server');
  const srcDir = join(baseDir, 'src');
  mkdirSync(srcDir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: srcDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  mkdirSync(join(srcDir, 'game-client/tests/unit'), { recursive: true });
  writeFileSync(join(srcDir, 'game-client/tests/unit/a.test.ts'), 'export {};\n');
  writeFileSync(join(srcDir, 'docs.md'), 'fixture\n');
  git('add', '-A');
  git('commit', '-m', 'fixture');

  const adminToken = key(), tokenA = key();
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(join(serverDir, 'viewer.sha256'), sha256(Buffer.from('viewer:' + key())));
  const svc = await start({
    dir: serverDir, port: 0, adminToken,
    agents: { mA: tokenA },
    repos: { xw: { path: srcDir, profile: 'xiaowang' } },
  });
  t.after(async () => {
    await svc.close();
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 5 });
  });

  const url = 'http://127.0.0.1:' + svc.server.address().port;
  const req = (path, auth, method = 'GET', body, headers = {}) => fetch(url + path, {
    method,
    headers: { ...(auth ? { authorization: auth } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: body instanceof Buffer || typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const admin = (p, method = 'GET', body) => req(p, 'Bearer ' + adminToken, method, body);

  const sessionId = randomUUID();
  const sock = createSocket({ baseUrl: url, token: tokenA });
  t.after(() => sock.close());
  await sock.call('health', { sessionId, cpuPercent: 10, busy: false, cpus: 8, freeMemMb: 4096, totalMemMb: 8192 });

  const batchId = randomUUID();
  const sub = await admin('/v1/jobs', 'POST', {
    repo: 'xw', branches: ['main'], tests: ['game-client/tests/unit/a.test.ts', '@docs'], id: batchId,
  });
  assert.equal(sub.status, 200, await sub.clone().text());

  const seenUnits = [];
  for (let n = 0; n < 2; n++) {
    const offer = (await sock.call('pull', { sessionId })).offer;
    assert.ok(offer, 'pulled offer ' + n);
    const grant = { sessionId, ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.token };
    assert.equal((await sock.call('accept', grant)).ok, true);
    assert.equal((await sock.call('started', { ...grant, pid: 1000 + n })).ok, true);

    const isDocs = offer.kind === 'docs';
    const code = isDocs ? 1 : 0;
    const raw = {
      code,
      tests: isDocs
        ? [{ id: 'docs > bad', file: 'docs.md', status: 'failed', error: 'docs failed' }]
        : [
          { id: 'a > ok1', file: 'a.test.ts', status: 'passed' },
          { id: 'a > ok2', file: 'a.test.ts', status: 'passed' },
          { id: 'a > ok3', file: 'a.test.ts', status: 'passed' },
        ],
      unexpectedSkips: 0,
    };
    const fin = finalizeCaseDetail({ raw, unitId: offer.ledgerUnitId, sha: offer.sha, secrets: [tokenA] });
    assert.equal(fin.ok, true);
    const up = await req(
      `/v1/agent/evidence?unit=${offer.ledgerUnitId}&name=${encodeURIComponent(CASE_DETAIL_FILE)}`,
      'Bearer ' + tokenA, 'POST', fin.buf,
      { 'content-type': 'application/octet-stream', 'x-evidence-sha256': fin.sha256 },
    );
    assert.equal(up.status, 200, await up.clone().text());
    // 非视觉单元不可用 scope=visual
    assert.equal((await req(`/v1/agent/evidence?unit=${offer.ledgerUnitId}&name=visual-evidence.json&scope=visual`, 'Bearer ' + tokenA, 'POST', Buffer.from('{}'))).status, 403);

    const doneRes = await sock.call('done', {
      ...grant,
      result: {
        code, durationMs: 123, error: isDocs ? 'docs failed' : null, failureKind: isDocs ? 'product' : null,
        outputTail: isDocs ? 'fail tail' : 'pass tail marker',
        caseSummary: { total: fin.summary.total, passed: fin.summary.passed, failed: fin.summary.failed, skipped: fin.summary.skipped },
        unexpectedSkips: fin.summary.unexpectedSkips,
        detail: { name: CASE_DETAIL_FILE, size: fin.size, sha256: fin.sha256 },
      },
    });
    assert.equal(doneRes.ok, true, JSON.stringify(doneRes));
    seenUnits.push({ unitId: offer.ledgerUnitId, kind: offer.kind, isDocs, code });
  }

  // 1) status 摘要带 caseSummary，且成功单元也有 outputTail（在单单元 /result 上）
  const st = await (await admin(`/v1/jobs/${batchId}`)).json();
  assert.equal(st.status, 'failed');
  const gameUnitSummary = st.units.find((u) => u.kind !== 'docs');
  assert.equal(gameUnitSummary.caseSummary.total, 3);
  assert.equal(gameUnitSummary.detail.name, CASE_DETAIL_FILE);

  // 2) 单单元明细：默认不内嵌 cases，outputTail 成功也有；cases 过滤与分页
  const passUnitId = seenUnits.find((u) => !u.isDocs).unitId;
  const uDef = await (await admin(`/v1/units/${passUnitId}/result`)).json();
  assert.equal(uDef.detail.available, true);
  assert.equal(uDef.detail.cases, undefined);
  assert.equal(uDef.detail.outputTail, 'pass tail marker');
  assert.equal(uDef.detail.counts.total, 3);

  const p1 = await (await admin(`/v1/units/${passUnitId}/result?cases=all&limit=2`)).json();
  assert.equal(p1.detail.cases.items.length, 2);
  assert.equal(p1.detail.cases.nextAfter, 2);
  const p2 = await (await admin(`/v1/units/${passUnitId}/result?cases=all&limit=2&after=2`)).json();
  assert.equal(p2.detail.cases.items.length, 1);
  assert.equal(p2.detail.cases.nextAfter, null);

  // 3) 批次分页 /results：limit=1 两页拉齐 2 个单元，state=failed 只返回失败单元
  const page1 = await (await admin(`/v1/jobs/${batchId}/results?limit=1`)).json();
  assert.equal(page1.units.length, 1);
  assert.equal(page1.nextAfter, page1.units[0].unitId);
  const page2 = await (await admin(`/v1/jobs/${batchId}/results?limit=1&after=${page1.nextAfter}`)).json();
  assert.equal(page2.units.length, 1);
  assert.equal(page2.nextAfter, null);
  assert.notEqual(page1.units[0].unitId, page2.units[0].unitId);

  const failedOnly = await (await admin(`/v1/jobs/${batchId}/results?state=failed`)).json();
  assert.equal(failedOnly.units.length, 1);
  assert.equal(failedOnly.units[0].state, 'failed');
  assert.ok(failedOnly.units[0].detailUrl.includes(failedOnly.units[0].unitId));
  assert.equal((await admin(`/v1/jobs/${batchId}/results?limit=999`)).status, 400);
  assert.equal((await admin(`/v1/jobs/${batchId}/results?bogus=1`)).status, 400);
  assert.equal((await admin(`/v1/jobs/${batchId}/results`, 'POST', {})).status, 405);
  // 只读接口不会触发 /result POST 增量：状态保持不变
  assert.equal((await (await admin(`/v1/jobs/${batchId}`)).json()).status, 'failed');

  // 4) CLI details 单页与 --out 全量拉取落盘 + sha256 校验索引
  const cliCfg = join(baseDir, 'cli.json');
  writeFileSync(cliCfg, JSON.stringify({ url, adminToken }));
  const env = { ...process.env, TESTHUB_CONFIG: cliCfg, NO_PROXY: '127.0.0.1,localhost' };
  const runCliLocal = async (args) => {
    let out = '', err = '';
    const code = await runCli(args, { env, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } });
    return { code, out, err };
  };
  const single = await runCliLocal(['details', batchId, '--limit', '1']);
  assert.equal(single.code, 0, single.err);
  assert.equal(JSON.parse(single.out).units.length, 1);

  const outDir = join(baseDir, 'pulled');
  const pulled = await runCliLocal(['details', batchId, '--out', outDir]);
  assert.equal(pulled.code, 0, pulled.err);
  const summaryPull = JSON.parse(pulled.out);
  assert.equal(summaryPull.unitCount, 2);
  const index = JSON.parse(readFileSync(join(outDir, 'index.json'), 'utf8'));
  assert.equal(index.units.length, 2);
  for (const u of index.units) {
    const bytes = readFileSync(join(outDir, ...u.detailFile.split('/')));
    assert.equal(sha256(bytes), u.detailSha256);
    const rec = JSON.parse(bytes.toString('utf8'));
    if (!rec.unit.kind.includes('docs')) assert.equal(rec.cases.length, 3);
    assert.ok(typeof rec.outputTail === 'string' && rec.outputTail.length > 0, 'outputTail saved for both pass and fail');
  }

  // 5) 篡改 Hub 磁盘上的 test-results.json 后拒绝提供未核哈希的用例
  const detailFile = join(serverDir, 'evidence', passUnitId, CASE_DETAIL_FILE);
  writeFileSync(detailFile, readFileSync(detailFile, 'utf8').replace('"passed"', '"failed"'));
  const tampered = await (await admin(`/v1/units/${passUnitId}/result?cases=all`)).json();
  assert.equal(tampered.detail.available, false);
  assert.equal(tampered.detail.reason, 'sha256-mismatch');
});
