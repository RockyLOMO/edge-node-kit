import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  MANIFEST_PATH,
  POLICY_VERSION,
  PROTOCOL_VERSION,
  buildCaseManifest,
  serializeCaseManifest,
  sha256,
  shardCases,
} from '../../game-client/tests/dynamic-visual/selection.mjs';
import { splitVisualItems } from '../visual.mjs';

const LONG = 'game-client/tests/e2e/home/home.dynamic-visual-long.spec.ts';
const WHOLE = 'game-client/tests/e2e/home/home.dynamic-visual-base.spec.ts';
const PLAIN = 'game-client/tests/e2e/bank/bank.spec.ts';
const UNLISTED = 'game-client/tests/e2e/home/home.dynamic-visual-unlisted.spec.ts';
const SCENARIO_SOURCE = 'game-client/tests/dynamic-visual/fixtureScenario.ts';

const git = (cwd, ...args) => execFileSync('git', [
  '-c', 'user.name=fixture',
  '-c', 'user.email=tests@example.invalid',
  '-c', 'commit.gpgsign=false',
  '-c', 'core.autocrlf=false',
  ...args,
], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function initRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'testhub-visual-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 150 }));
  git(root, 'init', '--quiet', '-b', 'main');
  return root;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

function commit(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', '--no-gpg-sign', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

function fixture({ caseCount, shardCount, source = 'source-v1', spec = '// spec fixture\n', duplicateHashes = false }) {
  const scenario = { id: 'fixture.long', domain: 'home', dependencies: [SCENARIO_SOURCE] };
  const entries = Array.from({ length: caseCount }, (_, index) => ({
    scenario,
    case: {
      id: `case-${index}`,
      dependencies: [LONG],
      timeline: { kind: 'fixed-phase', minFrames: 1 },
    },
    caseKey: duplicateHashes ? 'duplicate' : `case-${index}`,
  }));
  const runners = [
    { file: LONG, kind: 'e2e', runner: 'lab', scenarios: [scenario.id], shardCount },
    { file: WHOLE, kind: 'e2e', runner: 'lab', scenarios: [], wholeFile: true },
  ];
  const read = (rel) => (rel === SCENARIO_SOURCE ? source : '');
  const { manifest } = buildCaseManifest({
    runners,
    entries,
    sources: [SCENARIO_SOURCE],
    read,
    generator: 'testhub-visual-fixture',
  });
  return {
    manifest,
    files: {
      [MANIFEST_PATH]: serializeCaseManifest(manifest),
      [SCENARIO_SOURCE]: source,
      [LONG]: spec,
      [WHOLE]: '// whole file spec\n',
      [PLAIN]: '// ordinary spec\n',
    },
  };
}

function expectedFingerprint(contents) {
  const hash = createHash('sha256');
  for (const rel of Object.keys(contents).sort()) {
    hash.update(rel).update('\0').update(sha256(contents[rel])).update('\n');
  }
  return hash.digest('hex');
}

test('splitVisualItems splits one long dynamic e2e file from its target commit with full shard coverage', async (t) => {
  const root = initRepo(t);
  const target = fixture({ caseCount: 8, shardCount: 3, source: 'source-v1', spec: '// target spec\n' });
  writeFiles(root, target.files);
  const targetSha = commit(root, 'target');
  const head = fixture({ caseCount: 5, shardCount: 2, source: 'source-v2', spec: '// head spec\n' });
  writeFiles(root, head.files);
  const headSha = commit(root, 'different head');
  writeFileSync(join(root, MANIFEST_PATH), '{ broken working tree manifest');
  assert.notEqual(targetSha, headSha);

  const item = { sha: targetSha, branch: 'main', kind: 'game-e2e', file: LONG, seconds: 4200 };
  const out = await splitVisualItems({ root, items: [item] });
  const expectedHashes = target.manifest.cases.map((entry) => entry.caseHash);
  const expectedShards = shardCases(expectedHashes, 3);
  assert.equal(out.length, expectedShards.filter((shard) => shard.length).length);
  assert.deepEqual(out.map((entry) => entry.visual.index), [0, 1, 2]);

  for (const entry of out) {
    const index = entry.visual.index;
    assert.equal(entry.sha, targetSha);
    assert.equal(entry.branch, 'main');
    assert.equal(entry.kind, 'game-e2e');
    assert.equal(entry.file, LONG);
    assert.equal(entry.seconds, 4200);
    assert.deepEqual(entry.files, [LONG]);
    assert.equal(entry.visual.count, 3);
    const { plan } = entry.visual;
    assert.equal(plan.head, targetSha);
    assert.equal(plan.runId, '');
    assert.equal(plan.artifactsRoot, '');
    assert.equal(plan.protocolVersion, PROTOCOL_VERSION);
    assert.equal(plan.policyVersion, POLICY_VERSION);
    assert.deepEqual(Object.keys(plan.runners), [LONG]);
    const runner = plan.runners[LONG];
    assert.equal(runner.runner, 'lab');
    assert.deepEqual(runner.scenarios, ['fixture.long']);
    assert.equal(runner.shardCount, 3);
    assert.deepEqual(runner.cases, expectedShards[index]);
    assert.equal(runner.shards.length, 3);
    assert.deepEqual(runner.shards[index], expectedShards[index]);
    for (let other = 0; other < 3; other += 1) if (other !== index) assert.deepEqual(runner.shards[other], []);
    assert.equal(runner.inputFingerprint, expectedFingerprint({
      [SCENARIO_SOURCE]: 'source-v1',
      [LONG]: '// target spec\n',
    }));
    assert.ok(Buffer.byteLength(JSON.stringify(entry), 'utf8') < 64 * 1024);
  }

  const flat = out.flatMap((entry) => entry.visual.plan.runners[LONG].cases);
  assert.equal(flat.length, expectedHashes.length);
  assert.equal(new Set(flat).size, expectedHashes.length);
  assert.deepEqual([...flat].sort(), [...expectedHashes].sort());

  // 同一个镜像的另一提交有自己的清单：按 item.sha 读取，不受工作区或其它提交影响。
  const headOut = await splitVisualItems({ root, items: [{ ...item, sha: headSha }] });
  assert.equal(headOut.length, 2);
  assert.equal(headOut[0].visual.count, 2);
  assert.equal(headOut[0].visual.plan.head, headSha);
  assert.equal(headOut[0].visual.plan.runners[LONG].cases.length, 3);
  assert.equal(headOut[1].visual.plan.runners[LONG].cases.length, 2);
});

test('splitVisualItems leaves whole-file, ordinary, unlisted and non-e2e items untouched in a mixed batch', async (t) => {
  const root = initRepo(t);
  const data = fixture({ caseCount: 6, shardCount: 2, source: 'source-mixed' });
  writeFiles(root, data.files);
  const sha = commit(root, 'mixed fixture');

  const whole = { sha, branch: 'main', kind: 'game-e2e', file: WHOLE, seconds: 900 };
  const plain = { sha, branch: 'main', kind: 'game-e2e', file: PLAIN, seconds: 120 };
  const unlisted = { sha, branch: 'main', kind: 'game-e2e', file: UNLISTED, seconds: 100 };
  const long = { sha, branch: 'main', kind: 'game-e2e', file: LONG, seconds: 3600 };
  const unit = { sha, branch: 'main', kind: 'game-unit', file: 'game-client/tests/unit/home/demo.test.ts', seconds: 15 };

  const out = await splitVisualItems({ root, items: [whole, plain, unlisted, long, unit] });
  assert.equal(out.length, 3 + 2 + 1);
  assert.strictEqual(out[0], whole);
  assert.strictEqual(out[1], plain);
  assert.strictEqual(out[2], unlisted);
  assert.strictEqual(out[5], unit);
  const shards = out.slice(3, 5);
  assert.deepEqual(shards.map((entry) => entry.visual.index), [0, 1]);
  for (const entry of shards) {
    assert.deepEqual(entry.files, [LONG]);
    assert.equal(entry.visual.count, 2);
    assert.equal(entry.file, LONG);
  }
});

test('splitVisualItems keeps files original without a manifest or without a real multi-shard split', async (t) => {
  const root = initRepo(t);
  writeFiles(root, { [LONG]: '// spec\n', [PLAIN]: '// plain\n' });
  const noManifestSha = commit(root, 'no manifest');
  const single = fixture({ caseCount: 4, shardCount: 1, source: 'source-single' });
  writeFiles(root, single.files);
  const singleSha = commit(root, 'single shard');

  const noManifestItem = { sha: noManifestSha, branch: 'main', kind: 'game-e2e', file: LONG, seconds: 10 };
  const noManifestOut = await splitVisualItems({ root, items: [noManifestItem] });
  assert.equal(noManifestOut.length, 1);
  assert.strictEqual(noManifestOut[0], noManifestItem);

  const singleItem = { sha: singleSha, branch: 'main', kind: 'game-e2e', file: LONG, seconds: 10 };
  const singleOut = await splitVisualItems({ root, items: [singleItem] });
  assert.equal(singleOut.length, 1);
  assert.strictEqual(singleOut[0], singleItem);

  const wholeItem = { sha: singleSha, branch: 'main', kind: 'game-e2e', file: WHOLE, seconds: 10 };
  const wholeOut = await splitVisualItems({ root, items: [wholeItem] });
  assert.equal(wholeOut.length, 1);
  assert.strictEqual(wholeOut[0], wholeItem);
});

test('splitVisualItems rejects stale, malformed, inconsistent, oversized or untrusted-target inputs', async (t) => {
  const root = initRepo(t);
  const item = (sha) => ({ sha, branch: 'main', kind: 'game-e2e', file: LONG, seconds: 60 });

  const stale = fixture({ caseCount: 4, shardCount: 2, source: 'v1' });
  writeFiles(root, { ...stale.files, [SCENARIO_SOURCE]: 'v2' });
  const staleSha = commit(root, 'stale source');
  await assert.rejects(() => splitVisualItems({ root, items: [item(staleSha)] }), /untrusted|stale/i);

  writeFiles(root, { [MANIFEST_PATH]: '{ broken manifest' });
  const malformedSha = commit(root, 'malformed manifest');
  await assert.rejects(() => splitVisualItems({ root, items: [item(malformedSha)] }), /untrusted|stale/i);

  const duplicate = fixture({ caseCount: 4, shardCount: 2, source: 'dup', duplicateHashes: true });
  writeFiles(root, duplicate.files);
  const duplicateSha = commit(root, 'duplicate case hashes');
  await assert.rejects(() => splitVisualItems({ root, items: [item(duplicateSha)] }), /duplicate caseHash|coverage/i);

  const huge = fixture({ caseCount: 1000, shardCount: 2, source: 'huge' });
  writeFiles(root, huge.files);
  const hugeSha = commit(root, 'oversized shard plans');
  await assert.rejects(() => splitVisualItems({ root, items: [item(hugeSha)] }), /64 KiB/);

  await assert.rejects(() => splitVisualItems({ root, items: [item('f'.repeat(40))] }), /not available|trusted mirror/i);
  await assert.rejects(() => splitVisualItems({ root, items: [item('not-a-sha')] }), /invalid sha/i);
});
