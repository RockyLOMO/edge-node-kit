import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clearMergeTemps, isMergeTemp, mergeCaptureWithRetry } from '../capture-merge.mjs';

const held = () => Object.assign(new Error("EPERM: operation not permitted, rename 'D:\\run\\dynamic\\pets\\.a486.tmp' -> 'D:\\run\\dynamic\\pets\\a486'"), { code: 'EPERM' });

test('采集合并：rename 被占着（Windows 上偶发 EPERM）时等一会儿再合并，一次比一次等得久，成功为止', async () => {
  let calls = 0;
  const waits = [];
  const merge = () => {
    calls++;
    if (calls < 3) throw held();
    return { caseCount: 7 };
  };
  const merged = await mergeCaptureWithRetry(merge, 'D:\\nowhere', [], { wait: async (ms) => { waits.push(ms); } });
  assert.deepEqual(merged, { caseCount: 7 });
  assert.equal(calls, 3);
  assert.deepEqual(waits, [400, 800]);
  // 一次成功的不等
  assert.deepEqual(await mergeCaptureWithRetry(() => 1, 'D:\\nowhere', [], { wait: async () => { throw new Error('must not wait'); } }), 1);
});

test('采集合并：别的原因（同一个 case 出现在两片里）不重试，原样报出来', async () => {
  let calls = 0;
  const conflict = new Error('cannot merge captures: case abc appears in more than one capture');
  await assert.rejects(mergeCaptureWithRetry(() => { calls++; throw conflict; }, 'D:\\nowhere', [], { wait: async () => { throw new Error('must not wait'); } }), (error) => error === conflict);
  assert.equal(calls, 1);
});

test('采集合并：一直被占着时到次数为止，留下的是最后一次的错；目标目录里合并到一半的 .tmp 清掉，别的都不动', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'xw-capture-merge-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const target = join(root, 'pets');
  mkdirSync(target);
  writeFileSync(join(target, 'manifest.json'), '{}');
  mkdirSync(join(target, 'a486e7eea0336a060c836216a6c6da2eb3e9cdc087b88cfe0545daf65372759d'));
  mkdirSync(join(target, '.a486e7eea0336a060c836216a6c6da2eb3e9cdc087b88cfe0545daf65372759d.80b7b7b7-2cb0-4e56-b4b7-4830171e8e22.tmp', 'frames'), { recursive: true });
  writeFileSync(join(target, '.a486e7eea0336a060c836216a6c6da2eb3e9cdc087b88cfe0545daf65372759d.80b7b7b7-2cb0-4e56-b4b7-4830171e8e22.tmp', 'frames', '1.png'), 'x');
  let calls = 0;
  const merge = () => { calls++; throw held(); };
  await assert.rejects(mergeCaptureWithRetry(merge, target, [], { attempts: 3, wait: async () => {} }), /EPERM: operation not permitted, rename/);
  assert.equal(calls, 3);
  assert.deepEqual(readdirSync(target).sort(), ['a486e7eea0336a060c836216a6c6da2eb3e9cdc087b88cfe0545daf65372759d', 'manifest.json']);
  assert.equal(isMergeTemp('.a486.tmp'), true);
  assert.equal(isMergeTemp('a486.tmp'), false, '不以点开头的不是合并留下的临时目录');
  assert.equal(isMergeTemp('.a486'), false);
  assert.deepEqual(clearMergeTemps(join(root, 'missing')), []);
});

test('采集合并：attempts 不是正整数直接报错', async () => {
  for (const attempts of [0, -1, 1.5, NaN]) {
    await assert.rejects(mergeCaptureWithRetry(() => 1, 'D:\\nowhere', [], { attempts }), /attempts must be a positive integer/);
  }
});
