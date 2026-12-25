import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import * as timing from '../timing.mjs';
import * as aggregate from '../aggregate.mjs';
import * as capture from '../capture-merge.mjs';
import * as checkpoint from '../checkpoint.mjs';
import * as health from '../health.mjs';
import * as units from '../units.mjs';
import * as policy from '../scheduler-policy.mjs';
import * as replay from '../scheduler-replay.mjs';

const { canonicalJson } = policy;
const approx = (actual, expected, eps = 1e-6) => assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (±${eps})`);
let section = '';
const ok = () => {};

test('A-09 / A-15 runReplay deterministic over 100 runs, all gates pass, no absolute timestamps, read-only, CLI arg parsing', () => {
  const cwd = process.cwd();
  const before = readdirSync(cwd).length;
  const result = replay.runReplay({ fixture: 'four-machines', repeat: 100, policy: policy.DEFAULT_SCHEDULER_POLICY });
  assert.equal(readdirSync(cwd).length, before, 'replay must not write files into cwd');
  assert.equal(result.deterministic, true);
  assert.deepEqual(result.mismatches, []);
  assert.equal(result.runsCompared, 100);
  assert.match(result.decisionDigest, /^[0-9a-f]{64}$/);
  assert.equal(result.gates.ladderBestTier.passed, true); assert.equal(result.gates.ladderBestTier.observed, 4);
  assert.equal(result.gates.xsy8AllowedUnderUnsafe.passed, true); assert.deepEqual(result.gates.xsy8AllowedUnderUnsafe.observed.acquired, 0);
  assert.equal(result.gates.undeterminedNeverRaisesBestTier.passed, true);
  assert.equal(result.gates.gjPcEightWayRegresses.observed.bestLevel, 4);
  assert.equal(result.gates.xsyPcEightWayKeptByLadder.observed.bestLevel, 8);
  assert.equal(result.gates.microbenchmarkUsedAsMachineConfig.observed, false);
  assert.equal(result.gates.coldProbeAdmitsOnSixthSample.observed, 6);
  assert.equal(result.gates.admissionGatePassed.passed, true);
  const dispatchGates = ['dispatchModuleAvailable', 'fourMachinePrefersXsy', 'fourMachineColdOverheadPrefersGj', 'fairRotationServesStarvedRequest', 'stressAllUnitsCompleted', 'dispatchGatePassed'];
  const dispatchAvailable = result.gates.dispatchModuleAvailable.passed;
  console.log(`  .. dispatch module available: ${dispatchAvailable}${dispatchAvailable ? '' : ` (${result.dispatchUnavailableReason})`}`);
  for (const name of dispatchGates) assert.equal(result.gates[name].passed, dispatchAvailable, `${name}`);
  if (dispatchAvailable) assert.equal(result.allGatesPassed, true);
  else assert.equal(result.allGatesPassed, false, 'missing dispatch module must not pass silently');
  assert.equal(result.policyVersion, policy.DEFAULT_SCHEDULER_POLICY.policyVersion);
  assert.equal(JSON.stringify(result).includes('1700000000000'), false, 'no absolute timestamps in the result');
  const text = replay.formatReplayReport(result);
  assert.ok(text.some((line) => /确定性: 通过/.test(line)));
  assert.ok(text.some((line) => /门禁: /.test(line)));
  const quick = replay.runReplay({ fixture: 'four-machines', repeat: 5, policy: policy.DEFAULT_SCHEDULER_POLICY });
  assert.equal(quick.deterministic, true); assert.equal(quick.runsCompared, 5); assert.equal(quick.decisionDigest, result.decisionDigest);
  for (const fixture of ['microbench', 'admission-mix', 'throughput-ladder', 'all']) {
    const r = replay.runReplay({ fixture, repeat: 3, policy: policy.DEFAULT_SCHEDULER_POLICY });
    assert.equal(r.deterministic, true, fixture);
    assert.ok(Object.keys(r.gates).length > 0, fixture);
  }
  assert.deepEqual(Object.keys(replay.runReplay({ fixture: 'all', repeat: 1, policy: policy.DEFAULT_SCHEDULER_POLICY }).gates), Object.keys(result.gates));
  assert.throws(() => replay.runReplay({ fixture: 'nope' }), /Unknown replay fixture/);
  assert.throws(() => replay.runReplay({ repeat: 0 }), /positive integer/);
  assert.deepEqual(replay.parseReplayArgs([]), { fixture: 'four-machines', repeat: 100, json: false });
  assert.deepEqual(replay.parseReplayArgs(['--fixture', 'microbench', '--repeat=7', '--json']), { fixture: 'microbench', repeat: 7, json: true });
  assert.match(replay.parseReplayArgs(['--repeat', '0']).error, /positive integer/);
  assert.match(replay.parseReplayArgs(['--fixture', 'x']).error, /Unknown fixture/);
  assert.match(replay.parseReplayArgs(['--bogus']).error, /Unknown argument/);
  ok(`runReplay x100 + fixtures + parseReplayArgs (allGatesPassed=${result.allGatesPassed})`);

});

test('A-09 replay fixtures cover ladder 4-tier optimum and microbench gates explicitly', () => {
  const r = replay.runReplay({ fixture: 'four-machines', repeat: 20, policy: policy.DEFAULT_SCHEDULER_POLICY });
  assert.equal(r.allGatesPassed, true, 'all replay gates pass');
  assert.equal(r.deterministic, true);
  assert.equal(r.summary.microbench['gj-pc'].bestLevel, 4);
  assert.equal(r.summary.microbench['xsy-pc'].bestLevel, 8);
  assert.equal(r.summary.dispatch.plain.machineId, 'xsy-pc');
  assert.equal(r.summary.dispatch.cold.machineId, 'gj-pc');
  assert.equal(r.summary.dispatch.fair.requestId, 'req-1');
});
