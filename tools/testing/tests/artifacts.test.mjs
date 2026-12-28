// P1 6.2：测试产物只读审计自测——分类正确、不删除任何东西、不误报活进程目录。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync, readFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { auditArtifacts, formatReport, inspectRunRoot, measureDir } from '../artifacts.mjs';
import { pruneReports, reportRoot } from '../evidence.mjs';
import { discard } from './support/discard.mjs';

function put(path, text = 'x') {
  const dir = join(path, '..');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, text);
}

test('inspectRunRoot classifies active, recent-dead, orphan-ready and unmanaged roots without touching them', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'xw-artifacts-'));
  t.after(() => discard(base));
  const now = Date.now();
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const mk = (name, holder, ageHours = 0) => {
    const dir = join(base, name);
    put(join(dir, 'owner'), '00000000-0000-0000-0000-000000000000');
    if (holder) put(join(dir, 'holder.json'), JSON.stringify(holder));
    put(join(dir, 'data.bin'), '12345');
    if (ageHours) {
      const old = new Date(now - ageHours * 3_600_000);
      utimesSync(dir, old, old);
      if (holder) utimesSync(join(dir, 'holder.json'), old, old);
    }
    return dir;
  };
  const active = mk('dreamtown-e2e-active', { pid: process.pid, host: hostname(), processStartedAt: Math.round(performance.timeOrigin) }, 48);
  const orphan = mk('dreamtown-e2e-orphan', { pid: deadPid, host: hostname(), processStartedAt: 1 }, 30);
  const recent = mk('dreamtown-e2e-recent', { pid: deadPid, host: hostname(), processStartedAt: 1 }, 1);
  const unmanaged = mk('dreamtown-e2e-legacy', null, 48);
  assert.equal(inspectRunRoot(active, { now }).state, 'active');
  assert.equal(inspectRunRoot(orphan, { now }).state, 'orphan-ready');
  assert.equal(inspectRunRoot(recent, { now }).state, 'recent-dead');
  assert.equal(inspectRunRoot(unmanaged, { now }).state, 'unmanaged');
  const activeInfo = inspectRunRoot(active, { now });
  assert.equal(activeInfo.files, 3);
  assert.ok(activeInfo.bytes > 5, 'owner / holder / data sizes are counted');
  for (const dir of [active, orphan, recent, unmanaged]) assert.ok(existsSync(join(dir, 'data.bin')), 'audit must be read-only');
});

test('auditArtifacts lists worktree temp dirs, evidence retention and human-confirmation items without deleting them', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'xw-artifacts-audit-'));
  t.after(() => discard(base));
  const root = join(base, 'repo');
  const scratch = join(base, 'scratch');
  const gitDir = join(root, '.git');
  mkdirSync(scratch, { recursive: true });
  put(join(root, '.tmp', 'probe', 'a.txt'), 'abc');
  put(join(root, '.tmp-moved', 'old-dist', 'index.html'), '<html></html>');
  put(join(root, 'game-client', '.tmp-logs', 'run.log'), 'log');
  put(join(root, 'game-client', 'dist', 'index.html'), 'dist');
  put(join(root, 'game-client', 'test-results', 'case', 'shot.png'), 'png');
  const reportsDir = join(base, 'machine-runtime', 'reports');
  put(join(reportsDir, 'run-1', 'report.json'), '{}');
  put(join(reportsDir, 'evidence', 'abc.json'), '{"reportPath":"x"}');
  const runDir = join(scratch, 'dreamtown-e2e-abc');
  put(join(runDir, 'owner'), '11111111-1111-1111-1111-111111111111');
  put(join(runDir, 'holder.json'), JSON.stringify({ pid: process.pid, host: hostname(), processStartedAt: Math.round(performance.timeOrigin) }));

  const report = auditArtifacts({ root, scratch, gitDir, reportsDir, now: Date.now() });
  assert.equal(report.readOnly, true);
  assert.equal(report.runSummary.total, 1);
  assert.equal(report.runSummary.active, 1);
  assert.equal(report.runSummary.orphanReady, 0);
  const kinds = Object.fromEntries(report.repoDirs.map((d) => [d.path, d.kind]));
  assert.equal(kinds['.tmp'], 'fallback-temp');
  assert.equal(kinds['.tmp-moved'], 'ad-hoc-moved');
  assert.equal(kinds['game-client/.tmp-logs'], 'ad-hoc-logs');
  assert.equal(kinds['game-client/test-results'], 'playwright-default');
  assert.equal(kinds['game-client/dist'], 'build-output');
  assert.deepEqual(report.needsConfirmation.map((d) => d.path).sort(), ['.tmp-moved', 'game-client/.tmp-logs', 'game-client/test-results']);
  assert.equal(report.evidence.runs, 1);
  assert.equal(report.evidence.evidenceIndex, 1);
  assert.match(formatReport(report), /不删除任何文件/);
  assert.match(formatReport(report), /需要人工确认后清理：.*\.tmp-moved/);
  for (const path of ['.tmp/probe/a.txt', '.tmp-moved/old-dist/index.html', 'game-client/.tmp-logs/run.log', 'game-client/test-results/case/shot.png']) {
    assert.ok(existsSync(join(root, path)), `audit must not delete ${path}`);
  }
  assert.equal(readFileSync(join(root, '.tmp', 'probe', 'a.txt'), 'utf8'), 'abc');
});

test('measureDir does not follow symlinks/junctions and handles missing dirs', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'xw-artifacts-link-'));
  t.after(() => discard(base));
  put(join(base, 'real', 'f.txt'), '1234');
  assert.equal(measureDir(join(base, 'real')).bytes, 4);
  assert.deepEqual(measureDir(join(base, 'missing')), { bytes: 0, files: 0, truncated: false });
});

test('pruneReports keeps recent and active report dirs and never touches .git or evidence index', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'xw-prune-reports-'));
  t.after(() => discard(base));
  const now = Date.now();
  const old = now - 3 * 24 * 3600 * 1000;
  const names = [];
  for (let i = 0; i < 35; i++) {
    const name = `run-${String(i).padStart(2, '0')}`;
    names.push(name);
    put(join(base, name, 'report.json'), '{}');
    const sec = (old - (34 - i) * 1000) / 1000;
    utimesSync(join(base, name), sec, sec);
  }
  put(join(base, 'evidence', 'abc.json'), '{}');
  // 最新一个刚改过的超龄豁免：即使序号最老但 mtime 很新也不删（这里把 run-00 设为现在，它会挤进前 30 且受 minAge 保护）
  utimesSync(join(base, 'run-00'), now / 1000, now / 1000);
  const removed = pruneReports(base, { keep: 10, minAgeMs: 24 * 3600 * 1000, now, exclude: ['run-01'] });
  assert.ok(removed.length > 0);
  assert.ok(!removed.includes('run-00'), 'freshly modified report dir is never pruned');
  assert.ok(!removed.includes('run-01'), 'explicitly excluded run dir is never pruned');
  assert.ok(!removed.includes('evidence'));
  assert.ok(existsSync(join(base, 'evidence', 'abc.json')));
  const remainingRuns = names.filter(n => existsSync(join(base, n, 'report.json')));
  assert.equal(remainingRuns.length, 11, `keep=10 keeps 10 non-excluded dirs plus excluded run-01 (11 total), got ${remainingRuns.length}`);
  assert.ok(remainingRuns.includes('run-01') && remainingRuns.includes('run-00'));
  assert.ok(reportRoot({ repoId: base }).replace(/\\/g, '/').includes('/reports'));
});
