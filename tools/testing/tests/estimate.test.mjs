import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultSeconds, estimatePhases } from '../estimate.mjs';

test('selected tooling selftests use the tooling default and relevant successful history', () => {
  const phase = { id: 'tooling', kind: 'selftest', files: ['a.test.mjs', 'b.test.mjs'] };
  const [cold] = estimatePhases([phase], [{ id: 'tooling', files: null, seconds: 80 }]);
  assert.equal(cold.whole, defaultSeconds.tooling);
  assert.equal(cold.source, 'default');

  const [warm] = estimatePhases([phase], [
    { id: 'tooling', files: 2, seconds: 10 },
    { id: 'tooling', files: null, seconds: 80 },
  ]);
  assert.equal(warm.source, 'history');
  assert.equal(warm.samples, 1);
});

test('phase estimates use the six newest successful timings, preserving newest-first order without timestamps', () => {
  const phase = { id: 'docs', kind: 'static' };
  const history = [1, 4, 3, 6, 5, 2, 8, 7].map((day) => ({
    id: 'docs', finishedAt: `2026-12-0${day}T00:00:00Z`, seconds: day <= 2 ? 100 : day,
  }));
  history.push({ id: 'docs', finishedAt: '2026-12-09T00:00:00Z', seconds: null });
  assert.equal(estimatePhases([phase], history)[0].whole, 5.5);

  const undated = [8, 7, 6, 5, 4, 3, 100, 100].map((seconds) => ({ id: 'docs', seconds }));
  assert.equal(estimatePhases([phase], undated)[0].whole, 5.5);
});

// ---------------------------------------------------------------------------
// 71 号 T-04 / A-06 追加用例（纯追加，上方旧断言未改）
// ---------------------------------------------------------------------------
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  UNIT_STARTUP_OVERHEAD_SECONDS,
  predictUnitSeconds,
  taskSignatureOfUnit,
  unitFileCountBucket,
  unitSignatureOf,
} from '../estimate.mjs';
import { createResourceHistory } from '../resource-history.mjs';
import { discard } from './support/discard.mjs';

test('unitSignatureOf: 按文件数档 / 分片 case 档 / 动静态归类，同类不同文件组合可借到样本', () => {
  assert.equal(unitFileCountBucket(0), '0');
  assert.equal(unitFileCountBucket(1), '1');
  assert.equal(unitFileCountBucket(2), '2-4');
  assert.equal(unitFileCountBucket(4), '2-4');
  assert.equal(unitFileCountBucket(5), '5-10');
  assert.equal(unitFileCountBucket(10), '5-10');
  assert.equal(unitFileCountBucket(11), '11-25');
  assert.equal(unitFileCountBucket(25), '11-25');
  assert.equal(unitFileCountBucket(26), '26+');

  assert.equal(unitSignatureOf({ phaseId: 'tooling', kind: 'selftest', files: ['tools/testing/tests/a.test.mjs'] }), 'tooling:n=1');
  const sigA = unitSignatureOf({ phaseId: 'tooling', kind: 'selftest', files: ['tools/testing/tests/a.test.mjs', 'tools/testing/tests/b.test.mjs'] });
  const sigB = unitSignatureOf({ phaseId: 'tooling', kind: 'selftest', files: ['tools/testing/tests/c.test.mjs', 'tools/testing/tests/d.test.mjs'] });
  assert.equal(sigA, 'tooling:n=2-4');
  assert.equal(sigA, sigB, '同为 2–4 文件档的工具测试批共享单元签名，换组合仍有样本');

  assert.equal(
    unitSignatureOf({ phaseId: 'game-e2e', kind: 'e2e', files: ['game-client/tests/e2e/a.spec.ts', 'game-client/tests/e2e/b.spec.ts'] }),
    'e2e-batch:n=2-4:static',
  );
  assert.equal(
    unitSignatureOf({ phaseId: 'game-e2e', kind: 'e2e', files: ['game-client/tests/e2e/pet.dynamic-visual.spec.ts'] }),
    'dynamic-frame:n=1',
  );

  const hashes = (count) => Array.from({ length: count }, (_, i) => String(i).padStart(64, '0'));
  const shard28 = { file: 'game-client/tests/e2e/pet.dynamic-visual.spec.ts', shardIndex: 0, caseHashes: hashes(28) };
  const shard28OtherSlice = { file: 'game-client/tests/e2e/pet.dynamic-visual.spec.ts', shardIndex: 3, caseHashes: hashes(28) };
  assert.equal(unitSignatureOf({ phaseId: 'game-e2e', kind: 'e2e', files: [shard28.file], shard: shard28 }), 'shard:game-client/tests/e2e/pet.dynamic-visual.spec.ts:30');
  assert.equal(unitSignatureOf({ phaseId: 'game-e2e', kind: 'e2e', shard: shard28OtherSlice }), 'shard:game-client/tests/e2e/pet.dynamic-visual.spec.ts:30');
  const shard24 = { ...shard28, caseHashes: hashes(24) };
  assert.equal(unitSignatureOf({ phaseId: 'game-e2e', kind: 'e2e', shard: shard24 }), 'shard:game-client/tests/e2e/pet.dynamic-visual.spec.ts:20');
  assert.equal(taskSignatureOfUnit({ phaseId: 'game-e2e', kind: 'e2e', shard: shard28 }), unitSignatureOf({ phaseId: 'game-e2e', kind: 'e2e', shard: shard28 }));
});

test('predictUnitSeconds: 无资源历史时沿用文件估时 + 启动开销', () => {
  const files = ['game-client/tests/e2e/a.spec.ts', 'game-client/tests/e2e/b.spec.ts'];
  assert.equal(UNIT_STARTUP_OVERHEAD_SECONDS, 15);
  const e2e = predictUnitSeconds({ phaseId: 'game-e2e', kind: 'e2e', files });
  assert.deepEqual(e2e, { seconds: 15 + 45 * 2, source: 'default', startupSeconds: 15 });

  const unit = predictUnitSeconds({ phaseId: 'game-unit', kind: 'unit', files: ['a.test.ts', 'b.test.ts'] });
  assert.deepEqual(unit, { seconds: defaultSeconds.unitBase + defaultSeconds.unitFile * 2, source: 'default', startupSeconds: defaultSeconds.unitBase });

  const build = predictUnitSeconds({ phaseId: 'game-build', kind: 'build' });
  assert.equal(build.seconds, defaultSeconds['game-build']);
  assert.equal(build.source, 'default');
});

test('A-06: 第五台机器仅登记 ID 和接入信息——0 条走单路/文件模型，2 条 key+category，3 条同键模型（EMA 28.1）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xw-estimate-a06-'));
  t.after(() => discard(dir));
  let clock = Date.UTC(2026, 11, 24, 13);
  const resourceHistory = createResourceHistory({ dir, machineId: 'fifth-pc', now: () => clock });

  const files = ['game-client/tests/e2e/a.spec.ts', 'game-client/tests/e2e/b.spec.ts'];
  const query = { phaseId: 'game-e2e', kind: 'e2e', files, machineId: 'fifth-pc', hardwareKey: 'hw-fifth', concurrencyTier: 1, resourceHistory };
  const signature = unitSignatureOf({ phaseId: 'game-e2e', kind: 'e2e', files });

  // 0 条样本：全新第五台机器（即便 hardwareKey 都没探到，只靠 machineId 也可回退）回退文件估时 15 + 2×45 = 105
  assert.deepEqual(predictUnitSeconds(query), { seconds: 105, source: 'default', startupSeconds: 15 });
  assert.deepEqual(predictUnitSeconds({ ...query, hardwareKey: null }), { seconds: 105, source: 'default', startupSeconds: 15 });

  // 录 2 条时长 20s、30s（EMA = 0.3×30 + 0.7×20 = 23s）
  for (const [index, wallSeconds] of [20, 30].entries()) {
    clock += 1000;
    const rec = await resourceHistory.record({
      executedRunId: `fifth-run-${index}`, unitId: 'fifth-unit', attempt: 1,
      machineId: 'fifth-pc', hardwareKey: 'hw-fifth', category: 'e2e', unitSignature: signature, concurrencyTier: 1,
      logicalCpus: 8, wallMs: wallSeconds * 1000, cpuCoreSeconds: 2 * wallSeconds, // 25% CPU（0.25×wall×8 = 2×wall 核秒）
      result: 'passed',
    });
    assert.equal(rec.recorded, true);
  }
  const atTwo = predictUnitSeconds(query);
  assert.equal(atTwo.source, 'resource-key+category');
  assert.ok(Math.abs(atTwo.seconds - 23) < 1e-9, `2 条样本预测时长应 23s，实际 ${atTwo.seconds}`);

  // 录第 3 条 40s（EMA = 0.3×40 + 0.7×23 = 28.1s）-> 转入同键模型
  clock += 1000;
  await resourceHistory.record({
    executedRunId: 'fifth-run-2', unitId: 'fifth-unit', attempt: 1,
    machineId: 'fifth-pc', hardwareKey: 'hw-fifth', category: 'e2e', unitSignature: signature, concurrencyTier: 1,
    logicalCpus: 8, wallMs: 40_000, cpuCoreSeconds: 80, result: 'passed',
  });
  const atThree = predictUnitSeconds(query);
  assert.equal(atThree.source, 'resource-key');
  assert.ok(Math.abs(atThree.seconds - 28.1) < 1e-9, `3 条样本预测时长应 28.1s，实际 ${atThree.seconds}`);
});
