// 60 号 §7 / §8.3、§11 U60-07：npm run visual:review 的每一条拒绝（文案逐字钉住）、有效签收路径、--verify 重算状态、
// 改图被检出（点名文件和两个哈希）、--replace 流程。全部写在一个临时目录里，不碰仓库和真实报告。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../../visual-review.mjs';
import { ReviewRefusal, parseReviewArgs, recordReview, reviewUsage, verifyReviews, inspectArtifact, applyReview, computeReviewStatus, classifyCase } from '../../../game-client/tests/dynamic-visual/report/review-store.mjs';
import { discard } from '../../testing/tests/support/discard.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const D12 = 'D12_VisualReviewCheck';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PENDING = 'visual review pending: human or vision-capable agent sign-off is required';

const tempRoots = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'xw-visual-review-'));
  tempRoots.push(dir);
  return dir;
}
test.after(() => {
  discard(tempRoots);
});

// ---------------------------------------------------------------------------
// 造一趟 run 目录（形状和 writeRunManifest 写出的一致：run 级产物路径带 case 目录前缀）
// ---------------------------------------------------------------------------

const WEBM = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 1, 2, 3]);

function artifact(kind, path, bytes, extra = {}) {
  return { id: `${kind === 'frame' ? 'frame' : kind === 'video' ? 'clip' : kind}:${path}`, kind, path, sizeBytes: bytes.byteLength, sha256: sha(bytes), mime: kind === 'frame' ? 'image/png' : 'video/webm', ...extra };
}

function makeCase(root, spec) {
  const caseKey = JSON.stringify({ id: spec.id, seed: 1 });
  const caseHash = sha(caseKey);
  const dir = join(root, caseHash);
  mkdirSync(join(dir, 'frames'), { recursive: true });
  mkdirSync(join(dir, 'clips'), { recursive: true });
  const artifacts = [];
  const frames = [];
  for (let i = 0; i < spec.frames; i++) {
    const bytes = Buffer.from(`png-frame-${i}`);
    writeFileSync(join(dir, 'frames', `${String(i).padStart(3, '0')}.png`), bytes);
    const id = `frame:${String(i).padStart(6, '0')}`;
    artifacts.push({ ...artifact('frame', `${caseHash}/frames/${String(i).padStart(3, '0')}.png`, bytes, { frame: i, tMs: i * 16, width: 8, height: 4 }), id });
    frames.push({
      frame: i,
      tMs: i * 16,
      events: [],
      anchors: [],
      root: { x: i, y: 0, space: 'world' },
      state: { ...(spec.keyFrames ? { keyFrames: spec.keyFrames } : {}) },
      artifactId: id,
      ...(spec.continuous ? { timing: { scheduledMs: i * 16, actualMs: i * 16, droppedBefore: 0 } } : {}),
    });
  }
  for (const speed of spec.clips ?? []) {
    const file = speed === 1 ? 'clips/walk.webm' : `clips/walk@${speed}x.webm`;
    writeFileSync(join(dir, file), WEBM);
    artifacts.push(artifact('video', `${caseHash}/${file}`, WEBM, { clipId: 'walk', tMs: 0, fps: 60, speed }));
  }
  const report = {
    caseKey,
    caseHash,
    caseDef: {
      id: spec.id,
      subject: { kind: 'animal', id: 'cat', geometryKey: 'cat-v1' },
      actionId: 'walk',
      view: { id: 'side', facing: 'left', zoom: 1 },
      timeline: { kind: 'cycle', minFrames: 4, sampleMode: spec.continuous ? 'continuous' : 'fixed-phase', ...(spec.speeds ? { speeds: spec.speeds } : {}), ...(spec.continuous ? { cycles: 3 } : { phases: 4 }) },
      seed: 1,
      adapterId: 'adapter-test',
      dependencies: [],
      assertionIds: spec.assertions.map((a) => a.id),
      parameters: {},
    },
    adapterId: 'adapter-test',
    adapterVersion: '1.0.0',
    frames,
    assertions: spec.assertions,
    artifacts,
    autoVerdict: spec.autoVerdict,
    finalVerdict: spec.autoVerdict === 'PASS' ? 'BLOCKED' : spec.autoVerdict,
    ...(spec.autoVerdict === 'PASS' ? { blockedReason: `visual review pending: ${PENDING}` } : { blockedReason: spec.blockedReason }),
    durationMs: 1,
    sampleMode: spec.continuous ? 'continuous' : 'fixed-phase',
  };
  return report;
}

const d12Pending = { id: D12, verdict: 'BLOCKED', frameIds: [], reason: PENDING };
const d01Pass = { id: 'D01_ConnectionCheck', verdict: 'PASS', metric: 'joint_gap', actual: 0.1, limit: 0.5, unit: 'svg', frameIds: [] };

/** 四种 case：固定相位（可签）、连续（两档倍率）、工具阻塞（签不了 PASS）、产品失败（可签 FAIL）；按场景挑着放
 *  computeReviewStatus 和 manifest.ts 同义：有任何 FAIL 的 case 整趟就是 failed，所以「partial → complete」要用没有 FAIL 的趟 */
function makeRun(root, ids = ['fixed', 'cont', 'tool', 'prod']) {
  const all = {};
  if (ids.includes('fixed')) all.fixed = makeCase(root, { id: 'fixed', frames: 4, assertions: [d01Pass, d12Pending], autoVerdict: 'PASS', clips: [1] });
  if (ids.includes('cont')) all.cont = makeCase(root, { id: 'cont', frames: 4, continuous: true, keyFrames: [0, 2], speeds: [1, 0.25], assertions: [d01Pass, d12Pending], autoVerdict: 'PASS', clips: [1, 0.25] });
  if (ids.includes('tool')) {
    all.tool = makeCase(root, {
      id: 'tool',
      frames: 2,
      assertions: [{ id: 'D03_TrajectoryCheck', verdict: 'BLOCKED', frameIds: [], reason: 'adapter has no trajectory probe' }, d12Pending],
      autoVerdict: 'BLOCKED',
      blockedReason: 'D03_TrajectoryCheck: adapter has no trajectory probe',
    });
  }
  if (ids.includes('prod')) {
    all.prod = makeCase(root, {
      id: 'prod',
      frames: 2,
      assertions: [{ id: 'D03_TrajectoryCheck', verdict: 'FAIL', metric: 'trajectory_error', actual: 3, limit: 2, unit: 'world', frameIds: [1], reason: 'deviation' }, d12Pending],
      autoVerdict: 'FAIL',
    });
  }
  const cases = Object.values(all);
  const manifest = { protocolVersion: '60.2.0', policyVersion: '60.2.0', runId: 'run-1', head: 'abc123', workspaceFingerprint: 'ws-1', inputFingerprint: 'in-1', generatedAt: '2026-12-15T00:00:00.000Z', cases, reviewStatus: 'reviewPending' };
  const byVerdict = { PASS: 0, FAIL: 0, BLOCKED: 0, NA: 0 };
  const byClassification = { pass: 0, 'product-fail': 0, 'tool-blocked': 0, 'review-pending': 0, na: 0, 'not-run': 0 };
  const summaryCases = cases.map((c) => {
    const classification = classifyCase(c);
    byVerdict[c.finalVerdict] += 1;
    byClassification[classification] += 1;
    return { caseKey: c.caseKey, caseHash: c.caseHash, dir: c.caseHash, finalVerdict: c.finalVerdict, autoVerdict: c.autoVerdict, classification, frameCount: c.frames.length };
  });
  const metrics = {
    runId: 'run-1',
    generatedAt: manifest.generatedAt,
    protocolVersion: '60.2.0',
    policyVersion: '60.2.0',
    cases: cases.map((c, i) => ({
      caseKey: c.caseKey,
      caseHash: c.caseHash,
      caseId: c.caseDef.id,
      adapterId: 'adapter-test',
      adapterVersion: '1.0.0',
      subject: { kind: 'animal', id: 'cat', geometryKey: 'cat-v1' },
      actionId: 'walk',
      view: { id: 'side', facing: 'left', zoom: 1 },
      timeline: { kind: 'cycle', minFrames: 4 },
      sampleMode: c.sampleMode,
      frameCount: c.frames.length,
      tMsFirst: 0,
      tMsLast: (c.frames.length - 1) * 16,
      durationMs: 1,
      verdicts: { auto: c.autoVerdict, final: c.finalVerdict },
      classification: summaryCases[i].classification,
      assertions: c.assertions.map((a) => ({ ...a, frameIds: [...a.frameIds] })),
      stepDistance: { min: 1, p50: 1, p95: 1, max: 1, unit: 'world', samples: c.frames.length - 1 },
      events: [],
      artifactCount: c.artifacts.length,
      artifactBytes: 100,
      measured: { marker: `case-${i}-untouched` },
    })),
  };
  const summary = {
    runId: 'run-1',
    protocolVersion: '60.2.0',
    policyVersion: '60.2.0',
    generatedAt: manifest.generatedAt,
    reviewStatus: 'reviewPending',
    totals: { cases: cases.length, frames: cases.reduce((n, c) => n + c.frames.length, 0), artifacts: cases.reduce((n, c) => n + c.artifacts.length, 0), artifactBytes: 600, byVerdict, byClassification },
    coverage: { kinds: ['animal'], subjects: ['cat'], actions: ['walk'], facings: ['left'], adapters: ['adapter-test'], modes: ['continuous', 'fixed-phase'] },
    cases: summaryCases,
  };
  writeFileSync(join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(root, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync(join(root, 'metrics.json'), `${JSON.stringify(metrics, null, 2)}\n`);
  return { ...all, manifest };
}

function cli(argv) {
  const out = [];
  const err = [];
  return { out, err, run: () => main(argv, { out: (line) => out.push(line), err: (line) => err.push(line) }) };
}

const sign = (report, caseHash, extra = []) => ['--report', report, '--case', caseHash, '--verdict', 'PASS', '--reviewer', 'alice', '--kind', 'human', ...extra];

/** 跑一次签收，断言被拒绝 + 文案逐字相等 + manifest.json 一个字节没动 */
async function expectRefusal(root, argv, expectedMessage, expectedCode = 2) {
  const before = readFileSync(join(root, 'manifest.json'), 'utf8');
  const c = cli(argv);
  const code = await c.run();
  assert.equal(code, expectedCode, `exit code for ${argv.join(' ')}\n${c.err.join('\n')}`);
  assert.deepEqual(c.out, []);
  assert.equal(c.err[0], `visual:review refused: ${expectedMessage}`);
  assert.equal(readFileSync(join(root, 'manifest.json'), 'utf8'), before, 'a refusal must not write the manifest');
  assert.equal(c.err.length, 1, 'no usage text after a refusal');
  return c;
}

// ---------------------------------------------------------------------------

test('usage errors are refused before anything is read', async () => {
  const c = cli([]);
  assert.equal(await c.run(), 2);
  assert.equal(c.err[0], 'visual:review: --report <dir> is required');
  assert.ok(c.err[1].includes('npm run visual:review -- --report <dir> --verify'));
  assert.equal(reviewUsage(), c.err[1]);
  const cases = [
    [['--report', 'x', '--case', 'y'], 'a sign-off needs --verdict, --reviewer, --kind (or use --verify)'],
    [['--report', 'x', '--case', 'y', '--verdict', 'MAYBE', '--reviewer', 'a', '--kind', 'human'], '--verdict must be PASS, FAIL or BLOCKED, got "MAYBE"'],
    [['--report', 'x', '--case', 'y', '--verdict', 'PASS', '--reviewer', 'a', '--kind', 'robot'], '--kind must be human or vision-agent, got "robot"'],
    [['--report', 'x', '--case', 'y', '--verdict', 'PASS', '--reviewer', '   ', '--kind', 'human'], '--reviewer must be a non-empty name'],
    [['--report', 'x', '--verify', '--case', 'y'], '--verify re-validates the whole report and takes no sign-off options (got --case)'],
    [['--report', 'x', '--bogus', '1'], 'unknown option "--bogus"'],
    [['--report', 'x', '--case', 'y', '--verdict', 'PASS', '--reviewer', 'a', '--kind', 'human', '--frames', '1,a'], '--frames must be "all" or a comma-separated list of non-negative frame numbers, got "1,a"'],
    [['--report', 'x', '--case', 'y', '--verdict', 'PASS', '--reviewer', 'a', '--kind', 'human', '--speeds', '0'], '--speeds must be a comma-separated list of positive playback rates such as 1,0.25, got "0"'],
    [['--report', 'x', '--case', 'y', '--verdict', 'PASS', '--reviewer', 'a', '--kind', 'human', '--frames'], 'option --frames needs a value'],
    [['report', '--case'], 'unexpected argument "report": options start with --'],
    [['--report', 'x', '--case', 'y', '--case', 'z', '--verdict', 'PASS', '--reviewer', 'a', '--kind', 'human'], 'option --case was given twice'],
  ];
  for (const [argv, message] of cases) {
    const r = cli(argv);
    assert.equal(await r.run(), 2, argv.join(' '));
    assert.equal(r.err[0], `visual:review: ${message}`);
  }
  // `--` 之后 npm 原样传入；--help 只打印用法
  assert.deepEqual(parseReviewArgs(['--', '--report', 'x', '--verify']), { mode: 'verify', report: 'x' });
  assert.deepEqual(parseReviewArgs(['--report', 'x', '--case', 'y', '--verdict', 'FAIL', '--reviewer', ' bob ', '--kind', 'vision-agent', '--frames', '3,1', '--defect-frames', '1', '--notes', ' odd ', '--replace', ' why ']), {
    mode: 'sign',
    report: 'x',
    caseHash: 'y',
    verdict: 'FAIL',
    reviewer: 'bob',
    kind: 'vision-agent',
    frames: [3, 1],
    speeds: undefined,
    defectFrames: [1],
    notes: 'odd',
    replace: 'why',
  });
  const help = cli(['--help']);
  assert.equal(await help.run(), 0);
  assert.equal(help.out[0], reviewUsage());
});

test('valid sign-off: PASS records the review, derives D12 PASS / finalVerdict PASS, binds the run and moves the status to partial, then complete', async () => {
  const root = tempDir();
  const { fixed, cont } = makeRun(root, ['fixed', 'cont']);
  const metricsBefore = JSON.parse(readFileSync(join(root, 'metrics.json'), 'utf8'));
  const c = cli(sign(root, fixed.caseHash, ['--frames', 'all', '--speeds', '1', '--notes', 'looks natural']));
  const code = await c.run();
  assert.equal(code, 0, c.err.join('\n'));
  assert.match(c.out[0], new RegExp(`^recorded: case ${fixed.caseHash} PASS by alice \\(human\\) → D12_VisualReviewCheck PASS, finalVerdict PASS$`));
  assert.equal(c.out[1], 'review status: partial');
  assert.match(c.out[2], /^written: .*manifest\.json, .*summary\.json, .*metrics\.json, .*reviews\.json$/);

  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  const caseAfter = manifest.cases.find((x) => x.caseHash === fixed.caseHash);
  assert.equal(caseAfter.finalVerdict, 'PASS');
  assert.equal(caseAfter.blockedReason, undefined);
  assert.equal(caseAfter.autoVerdict, 'PASS');
  assert.deepEqual(caseAfter.assertions.find((a) => a.id === D12), { id: D12, verdict: 'PASS', frameIds: [] });
  assert.deepEqual(caseAfter.assertions.find((a) => a.id === 'D01_ConnectionCheck'), d01Pass, 'automatic results untouched');
  assert.equal(caseAfter.review.reviewer, 'alice');
  assert.equal(caseAfter.review.reviewerKind, 'human');
  assert.equal(caseAfter.review.verdict, 'PASS');
  assert.deepEqual(caseAfter.review.observedFrames, [0, 1, 2, 3]);
  assert.deepEqual(caseAfter.review.observedClips, ['walk']);
  assert.deepEqual(caseAfter.review.observedSpeeds, [1]);
  assert.equal(caseAfter.review.notes, 'looks natural');
  assert.equal(caseAfter.review.inputFingerprint, 'in-1');
  assert.match(caseAfter.review.reviewedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(manifest.reviewStatus, 'partial');

  // reviews.json：记录 + 绑定（head / 指纹 / 协议 / 策略）
  const store = JSON.parse(readFileSync(join(root, 'reviews.json'), 'utf8'));
  assert.equal(store.schemaVersion, 1);
  assert.equal(store.runId, 'run-1');
  const rec = store.records[fixed.caseHash];
  assert.deepEqual(rec.binding, { head: 'abc123', workspaceFingerprint: 'ws-1', inputFingerprint: 'in-1', protocolVersion: '60.2.0', policyVersion: '60.2.0' });
  assert.deepEqual(rec.record, caseAfter.review);
  assert.deepEqual(rec.history, []);

  // summary.json / metrics.json：只同步审阅派生的字段，测量值原样
  const summary = JSON.parse(readFileSync(join(root, 'summary.json'), 'utf8'));
  assert.equal(summary.reviewStatus, 'partial');
  assert.deepEqual(summary.totals.byVerdict, { PASS: 1, FAIL: 0, BLOCKED: 1, NA: 0 });
  assert.deepEqual(summary.totals.byClassification, { pass: 1, 'product-fail': 0, 'tool-blocked': 0, 'review-pending': 1, na: 0, 'not-run': 0 });
  assert.deepEqual(summary.cases.find((x) => x.caseHash === fixed.caseHash), { caseKey: fixed.caseKey, caseHash: fixed.caseHash, dir: fixed.caseHash, finalVerdict: 'PASS', autoVerdict: 'PASS', classification: 'pass', frameCount: 4 });
  assert.deepEqual(summary.coverage, { kinds: ['animal'], subjects: ['cat'], actions: ['walk'], facings: ['left'], adapters: ['adapter-test'], modes: ['continuous', 'fixed-phase'] });
  const metrics = JSON.parse(readFileSync(join(root, 'metrics.json'), 'utf8'));
  const mFixed = metrics.cases.find((x) => x.caseHash === fixed.caseHash);
  assert.deepEqual(mFixed.verdicts, { auto: 'PASS', final: 'PASS' });
  assert.equal(mFixed.classification, 'pass');
  assert.deepEqual(mFixed.review, { reviewer: 'alice', verdict: 'PASS', observedFrames: 4, observedClips: 1, observedSpeeds: [1] });
  assert.deepEqual(mFixed.assertions.find((a) => a.id === D12), { id: D12, verdict: 'PASS', frameIds: [] });
  const strip = (m) => ({ ...m, verdicts: undefined, classification: undefined, review: undefined, assertions: undefined });
  assert.deepEqual(strip(mFixed), strip(metricsBefore.cases.find((x) => x.caseHash === fixed.caseHash)));
  assert.deepEqual(mFixed.assertions.filter((a) => a.id !== D12), metricsBefore.cases.find((x) => x.caseHash === fixed.caseHash).assertions.filter((a) => a.id !== D12));
  assert.deepEqual(metrics.cases[1], metricsBefore.cases[1], 'a case nobody signed is untouched');
  assert.equal(metrics.cases.length, 2);

  // 连续 case：关键帧 + 两档倍率都看了 → complete
  const c2 = cli(sign(root, cont.caseHash, ['--frames', '0,1,2,3', '--speeds', '1,0.25']));
  assert.equal(await c2.run(), 0, c2.err.join('\n'));
  assert.equal(c2.out[1], 'review status: complete');
  const manifest2 = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  const contAfter = manifest2.cases.find((x) => x.caseHash === cont.caseHash);
  assert.equal(contAfter.finalVerdict, 'PASS');
  assert.deepEqual(contAfter.review.observedSpeeds, [1, 0.25]);
  assert.deepEqual(contAfter.review.observedClips, ['walk']);
  assert.equal(manifest2.reviewStatus, 'complete');
  assert.equal(JSON.parse(readFileSync(join(root, 'summary.json'), 'utf8')).reviewStatus, 'complete');
  // --verify 在全部签收后：ok、不重写任何文件
  const v = cli(['--report', root, '--verify']);
  assert.equal(await v.run(), 0, v.err.join('\n'));
  assert.equal(v.out[0], 'review status: complete — 2 case(s): 2 signed, 0 pending, 0 not reviewable');
  assert.ok(v.out[1].startsWith(`  ${fixed.caseHash.slice(0, 12)}  auto PASS → final PASS  pass  signed PASS by alice`));
  assert.ok(!v.out.some((line) => line.startsWith('written:')));
});

test('every refusal names the exact reason and writes nothing', async () => {
  const root = tempDir();
  const { fixed, cont, tool, prod } = makeRun(root);
  const F = fixed.caseHash;
  const C = cont.caseHash;
  const range4 = 'this case has frames 0-3';
  await expectRefusal(root, sign(root, 'deadbeef'), 'unknown case "deadbeef": run run-1 has 4 case(s) and none has this caseHash');
  // 不在本案的帧 / 缺陷帧
  await expectRefusal(root, sign(root, F, ['--frames', '0,7,9']), `frame(s) 7, 9 are not frames of case ${F}: ${range4}; PASS review of case ${F} must observe every fixed phase: 1 of 4 observed (missing 1, 2, 3)`);
  await expectRefusal(root, ['--report', root, '--case', F, '--verdict', 'FAIL', '--reviewer', 'a', '--kind', 'human', '--defect-frames', '99'], `frame(s) 99 are not frames of case ${F}: ${range4}; defect frame(s) 99 are not frames of case ${F}: ${range4}`);
  // PASS 没看全：固定相位要全部帧，连续要全部关键帧；没给 --frames
  await expectRefusal(root, sign(root, F, ['--frames', '0,2']), `PASS review of case ${F} must observe every fixed phase: 2 of 4 observed (missing 1, 3)`);
  await expectRefusal(root, sign(root, F), 'a PASS review must state the observed frames (--frames all or a list covering every frame of the case)');
  await expectRefusal(root, sign(root, C, ['--frames', '0,1,3', '--speeds', '1,0.25']), `PASS review of continuous case ${C} must observe the key frames: 1 of 2 observed (missing 2)`);
  // 倍率：没声明 / 没看全 / 没有那一档的录像
  await expectRefusal(root, sign(root, C, ['--frames', 'all', '--speeds', '1,0.5']), `speed 0.5x is not declared by Timeline.speeds [1, 0.25] of case ${C}; continuous case ${C}: speed 0.25x is declared by the timeline but was not observed (--speeds must list 1, 0.25); continuous case ${C}: no recorded clip plays at 0.5x (Timeline.speeds)`);
  await expectRefusal(root, sign(root, C, ['--frames', 'all', '--speeds', '1']), `continuous case ${C}: speed 0.25x is declared by the timeline but was not observed (--speeds must list 1, 0.25)`);
  await expectRefusal(root, sign(root, F, ['--frames', 'all', '--speeds', '2']), `speed 2x is not declared by Timeline.speeds [1] of case ${F}`);
  // 自动结论不是 PASS 却签 PASS（工具阻塞 / 产品失败）
  await expectRefusal(root, sign(root, tool.caseHash, ['--frames', 'all']), `case ${tool.caseHash} cannot be signed PASS: its automatic verdict is BLOCKED (D03_TrajectoryCheck: adapter has no trajectory probe)`);
  await expectRefusal(root, sign(root, prod.caseHash, ['--frames', 'all']), `case ${prod.caseHash} cannot be signed PASS: its automatic verdict is FAIL (D03_TrajectoryCheck failed)`);
  // FAIL 要点名缺陷
  await expectRefusal(root, ['--report', root, '--case', prod.caseHash, '--verdict', 'FAIL', '--reviewer', 'a', '--kind', 'human', '--frames', '1'], 'a FAIL review must name the defect frames (--defect-frames) or describe the defect (--notes)');
  // --replace 用错
  await expectRefusal(root, sign(root, F, ['--frames', 'all', '--replace', 'changed my mind']), `--replace was given but case ${F} has no signed review to replace`);
  const first = await cli(sign(root, F, ['--frames', 'all']));
  assert.equal(await first.run(), 0, first.err.join('\n'));
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  const at = manifest.cases.find((x) => x.caseHash === F).review.reviewedAt;
  await expectRefusal(root, sign(root, F, ['--frames', 'all']), `case ${F} is already signed off (PASS by alice at ${at}): pass --replace "<reason>" to record another verdict`);
  await expectRefusal(root, ['--report', root, '--case', F, '--verdict', 'FAIL', '--reviewer', 'bob', '--kind', 'vision-agent', '--defect-frames', '2', '--notes', 'paw sinks'], `case ${F} is already signed off (PASS by alice at ${at}): pass --replace "<reason>" to record another verdict`);
  await expectRefusal(root, sign(root, F, ['--frames', 'all', '--replace', '   ']), '--replace needs a reason: --replace "<why the earlier verdict is superseded>"');
  // 空 reviewer 走用法错误（exit 2，前缀 visual:review:）
  const empty = cli(['--report', root, '--case', F, '--verdict', 'PASS', '--reviewer', ' ', '--kind', 'human', '--frames', 'all']);
  assert.equal(await empty.run(), 2);
  assert.equal(empty.err[0], 'visual:review: --reviewer must be a non-empty name');
  // 同一条记录在 store 层面也是同样的拒绝（TS 侧共用）
  assert.throws(() => recordReview(root, { mode: 'sign', report: root, caseHash: 'deadbeef', verdict: 'PASS', reviewer: 'a', kind: 'human', frames: 'all', speeds: undefined, defectFrames: [], notes: undefined, replace: undefined }), (err) => err instanceof ReviewRefusal && err.code === 'unknown-case');
  assert.equal(JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')).cases.find((x) => x.caseHash === F).review.reviewedAt, at);
});

test('a modified image is detected: the file and both hashes are named, and nothing is signed', async () => {
  const root = tempDir();
  const { fixed } = makeRun(root);
  const file = join(root, fixed.caseHash, 'frames', '001.png');
  const before = readFileSync(join(root, 'manifest.json'), 'utf8');
  const expected = fixed.artifacts.find((a) => a.path.endsWith('001.png'));
  // 同长度、不同内容：只有哈希对不上
  writeFileSync(file, Buffer.from('png-frame-X'));
  const tamperedSha = sha(Buffer.from('png-frame-X'));
  const inspection = inspectArtifact(root, fixed.caseHash, fixed.caseHash, expected);
  assert.equal(inspection.state, 'sha256');
  assert.equal(inspection.actualSha256, tamperedSha);
  assert.equal(inspection.expectedSha256, expected.sha256);
  await expectRefusal(root, sign(root, fixed.caseHash, ['--frames', 'all']), `case ${fixed.caseHash}: artifact "${expected.id}" sha256 ${tamperedSha} != manifest ${expected.sha256} (${expected.path})`);
  // 长度也变了：大小和哈希一起报
  writeFileSync(file, Buffer.from('short'));
  await expectRefusal(root, sign(root, fixed.caseHash, ['--frames', 'all']), `case ${fixed.caseHash}: artifact "${expected.id}" size 5 != manifest 11, sha256 ${sha(Buffer.from('short'))} != manifest ${expected.sha256} (${expected.path})`);
  // 删掉文件：点名缺失
  rmSync(file);
  await expectRefusal(root, sign(root, fixed.caseHash, ['--frames', 'all']), `case ${fixed.caseHash}: artifact "${expected.id}" file is missing: ${expected.path}`);
  // 路径跑到 case 目录外（先把删掉的文件放回去，只留路径这一个问题）
  writeFileSync(file, Buffer.from('png-frame-1'));
  const manifest = JSON.parse(before);
  manifest.cases[0].artifacts[0].path = `../${fixed.caseHash}/frames/000.png`;
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest));
  const c = cli(sign(root, fixed.caseHash, ['--frames', 'all']));
  assert.equal(await c.run(), 2);
  assert.equal(c.err[0], `visual:review refused: case ${fixed.caseHash}: artifact "${manifest.cases[0].artifacts[0].id}" path "../${fixed.caseHash}/frames/000.png" is not a safe relative path`);
  assert.equal(existsSync(join(root, 'reviews.json')), false, 'no store written');
});

test('--verify re-validates every record, recomputes the status into summary.json and reports forged / stale / tampered evidence', async () => {
  const root = tempDir();
  const { fixed, cont } = makeRun(root, ['fixed', 'cont', 'tool']);
  const F = fixed.caseHash;
  // 没人签过：reviewPending，不改任何文件
  const v0 = cli(['--report', root, '--verify']);
  assert.equal(await v0.run(), 0, v0.err.join('\n'));
  assert.equal(v0.out[0], 'review status: reviewPending — 3 case(s): 0 signed, 3 pending, 1 not reviewable');
  assert.ok(!v0.out.some((line) => line.startsWith('written:')));
  // 签一个，再把 summary.json 的状态改错 → --verify 重算并写回
  const first = await cli(sign(root, F, ['--frames', 'all']));
  assert.equal(await first.run(), 0, first.err.join('\n'));
  const summary = JSON.parse(readFileSync(join(root, 'summary.json'), 'utf8'));
  summary.reviewStatus = 'failed';
  summary.totals.byVerdict.PASS = 99;
  writeFileSync(join(root, 'summary.json'), JSON.stringify(summary));
  const v1 = cli(['--report', root, '--verify']);
  assert.equal(await v1.run(), 0, v1.err.join('\n'));
  assert.equal(v1.out[0], 'review status: partial — 3 case(s): 1 signed, 2 pending, 1 not reviewable');
  assert.ok(v1.out.at(-1).startsWith('written: ') && v1.out.at(-1).includes('summary.json'));
  const fixedSummary = JSON.parse(readFileSync(join(root, 'summary.json'), 'utf8'));
  assert.equal(fixedSummary.reviewStatus, 'partial');
  assert.deepEqual(fixedSummary.totals.byVerdict, { PASS: 1, FAIL: 0, BLOCKED: 2, NA: 0 });
  // 伪造：manifest 里手写一条 review，reviews.json 没有 → 问题 + exit 1
  const manifestPath = join(root, 'manifest.json');
  const forged = JSON.parse(readFileSync(manifestPath, 'utf8'));
  forged.cases.find((x) => x.caseHash === cont.caseHash).review = { ...forged.cases.find((x) => x.caseHash === F).review, reviewer: 'mallory' };
  writeFileSync(manifestPath, JSON.stringify(forged));
  const v2 = cli(['--report', root, '--verify']);
  assert.equal(await v2.run(), 1);
  assert.ok(v2.err.includes(`problem: case ${cont.caseHash}: manifest.json carries a review by "mallory" that was never signed through visual:review (no record in reviews.json)`));
  const cleaned = JSON.parse(readFileSync(manifestPath, 'utf8'));
  delete cleaned.cases.find((x) => x.caseHash === cont.caseHash).review;
  writeFileSync(manifestPath, JSON.stringify(cleaned));
  // 改了 manifest 的 head：签收时绑定的 head 不再一致 → 问题
  const stale = JSON.parse(readFileSync(manifestPath, 'utf8'));
  stale.head = 'def456';
  writeFileSync(manifestPath, JSON.stringify(stale));
  const v3 = cli(['--report', root, '--verify']);
  assert.equal(await v3.run(), 1);
  assert.ok(v3.err.includes(`problem: case ${F}: review by "alice" was signed against head "abc123" but this report now has "def456"`));
  stale.head = 'abc123';
  writeFileSync(manifestPath, JSON.stringify(stale));
  // 手改最终结论 → 和签收记录推导的不一致
  const edited = JSON.parse(readFileSync(manifestPath, 'utf8'));
  edited.cases.find((x) => x.caseHash === F).finalVerdict = 'FAIL';
  writeFileSync(manifestPath, JSON.stringify(edited));
  const v4 = cli(['--report', root, '--verify']);
  assert.equal(await v4.run(), 1);
  assert.ok(v4.err.includes(`problem: case ${F}: finalVerdict in manifest.json is FAIL but the signed review derives PASS`));
  assert.equal(JSON.parse(readFileSync(join(root, 'summary.json'), 'utf8')).reviewStatus, 'failed', 'status follows the cases as they are now');
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'summary.json'), 'utf8')).totals.byVerdict, { PASS: 0, FAIL: 1, BLOCKED: 2, NA: 0 });
  edited.cases.find((x) => x.caseHash === F).finalVerdict = 'PASS';
  writeFileSync(manifestPath, JSON.stringify(edited));
  // 改图 → 点名文件和两个哈希
  const bytes = Buffer.from('png-frame-Z');
  writeFileSync(join(root, F, 'frames', '002.png'), bytes);
  const expected = fixed.artifacts.find((a) => a.path.endsWith('002.png'));
  const v5 = cli(['--report', root, '--verify']);
  assert.equal(await v5.run(), 1);
  assert.ok(v5.err.includes(`problem: case ${F}: artifact "${expected.id}" sha256 ${sha(bytes)} != manifest ${expected.sha256} (${expected.path})`));
  assert.equal(v5.out[0], 'review status: partial — 3 case(s): 1 signed, 2 pending, 1 not reviewable');
  // 结构坏的 manifest：拒绝，不猜
  writeFileSync(manifestPath, '{oops');
  const v6 = cli(['--report', root, '--verify']);
  assert.equal(await v6.run(), 2);
  assert.match(v6.err[0], /^visual:review refused: manifest\.json is not valid JSON: /);
  const v7 = cli(['--report', join(root, 'nope'), '--verify']);
  assert.equal(await v7.run(), 2);
  assert.match(v7.err[0], /manifest\.json is missing: /);
});

test('--replace supersedes a signed record with the reason kept in history; FAIL then PASS again', async () => {
  const root = tempDir();
  const { fixed } = makeRun(root, ['fixed']);
  const F = fixed.caseHash;
  const now = () => '2026-12-15T10:00:00.000Z';
  const base = { mode: 'sign', report: root, caseHash: F, reviewer: 'alice', kind: 'human', frames: 'all', speeds: undefined, notes: undefined, replace: undefined };
  const first = recordReview(root, { ...base, verdict: 'PASS', defectFrames: [] }, { now });
  assert.equal(first.status, 'complete');
  assert.equal(first.replaced, null);
  // 不同结论，没有 --replace → 拒绝
  assert.throws(() => recordReview(root, { ...base, verdict: 'FAIL', defectFrames: [2], notes: 'paw sinks' }, { now: () => '2026-12-15T11:00:00.000Z' }), (err) => err instanceof ReviewRefusal && err.code === 'already-signed' && err.message === `case ${F} is already signed off (PASS by alice at 2026-12-15T10:00:00.000Z): pass --replace "<reason>" to record another verdict`);
  // 带理由替换：FAIL 落盘，history 里留着被替换的 PASS 和理由
  const second = recordReview(root, { ...base, verdict: 'FAIL', defectFrames: [2], notes: 'frame 2: paw sinks into the floor', replace: 're-watched at 0.25x and saw the paw sink' }, { now: () => '2026-12-15T11:00:00.000Z' });
  assert.equal(second.status, 'failed');
  assert.equal(second.finalVerdict, 'FAIL');
  assert.deepEqual(second.replaced, { reviewer: 'alice', verdict: 'PASS', reviewedAt: '2026-12-15T10:00:00.000Z' });
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  const c = manifest.cases.find((x) => x.caseHash === F);
  assert.equal(c.finalVerdict, 'FAIL');
  assert.deepEqual(c.assertions.find((a) => a.id === D12), { id: D12, verdict: 'FAIL', frameIds: [2], reason: 'frame 2: paw sinks into the floor' });
  assert.equal(c.autoVerdict, 'PASS');
  assert.deepEqual(c.review.defectFrames, [2]);
  const store = JSON.parse(readFileSync(join(root, 'reviews.json'), 'utf8'));
  assert.equal(store.records[F].history.length, 1);
  assert.deepEqual(store.records[F].history[0], { record: first.record, binding: store.records[F].binding, recordedAt: '2026-12-15T10:00:00.000Z', replacedReason: 're-watched at 0.25x and saw the paw sink', replacedAt: '2026-12-15T11:00:00.000Z' });
  assert.equal(JSON.parse(readFileSync(join(root, 'summary.json'), 'utf8')).reviewStatus, 'failed');
  assert.equal(JSON.parse(readFileSync(join(root, 'metrics.json'), 'utf8')).cases.find((x) => x.caseHash === F).classification, 'product-fail');
  // 空理由 → 拒绝
  assert.throws(() => recordReview(root, { ...base, verdict: 'PASS', defectFrames: [], replace: ' ' }, { now }), (err) => err instanceof ReviewRefusal && err.code === 'replace-reason' && err.message === '--replace needs a reason: --replace "<why the earlier verdict is superseded>"');
  // 再替换回 PASS：两段 history，状态 partial
  const third = recordReview(root, { ...base, verdict: 'PASS', defectFrames: [], replace: 'fixed in build 2' }, { now: () => '2026-12-15T12:00:00.000Z' });
  assert.equal(third.status, 'complete');
  assert.equal(third.finalVerdict, 'PASS');
  const store2 = JSON.parse(readFileSync(join(root, 'reviews.json'), 'utf8'));
  assert.deepEqual(store2.records[F].history.map((h) => [h.record.verdict, h.replacedReason]), [['PASS', 're-watched at 0.25x and saw the paw sink'], ['FAIL', 'fixed in build 2']]);
  const v = cli(['--report', root, '--verify']);
  assert.equal(await v.run(), 0, v.err.join('\n'));
  assert.equal(v.out[0], 'review status: complete — 1 case(s): 1 signed, 0 pending, 0 not reviewable');
  // 同一套纯函数：applyReview / computeReviewStatus 和命令的结论一致
  const applied = applyReview({ ...fixed, review: undefined }, store2.records[F].record);
  assert.equal(applied.finalVerdict, 'PASS');
  assert.equal(computeReviewStatus([applied, fixed]).toString(), 'partial');
});

test('the npm script entry point runs as a process with the documented exit codes', () => {
  const root = tempDir();
  const { fixed } = makeRun(root, ['fixed']);
  const run = (args) => spawnSync(process.execPath, ['tools/visual-review.mjs', ...args], { cwd: repoRoot, encoding: 'utf8' });
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.startsWith('npm run visual:review -- --report <dir> --case <caseHash>'));
  const refused = run(['--report', root, '--case', fixed.caseHash, '--verdict', 'PASS', '--reviewer', 'alice', '--kind', 'human']);
  assert.equal(refused.status, 2);
  assert.ok(refused.stderr.startsWith(`visual:review refused: a PASS review must state the observed frames`));
  const ok = run(['--report', root, '--case', fixed.caseHash, '--verdict', 'PASS', '--reviewer', 'alice', '--kind', 'human', '--frames', 'all', '--speeds', '1']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /review status: complete/);
  const verify = run(['--report', root, '--verify']);
  assert.equal(verify.status, 0, verify.stderr);
  assert.match(verify.stdout, /review status: complete — 1 case\(s\): 1 signed, 0 pending, 0 not reviewable/);
});
