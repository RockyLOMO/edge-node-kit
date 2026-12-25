import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CALIBRATION, SCALE_MAX, SCALE_MIN, TIMEOUT_KINDS, TIMEOUT_POLICY_VERSION, calibrateScale, describeBudgets, parseScale, readTimeoutScale, resolveScale, timeoutFor,
} from '../../playwright/timeouts.mjs';

test('UI_READY scales 10 s to 10 / 15 / 20 / 40 s at scale 1 / 1.5 / 2 / 4', () => {
  assert.deepEqual([1, 1.5, 2, 4].map((scale) => timeoutFor('UI_READY', { scale })), [10_000, 15_000, 20_000, 40_000]);
  assert.equal(timeoutFor('UI_READY'), 10_000);
});

test('every category stops at its cap, and the cap holds at the largest scale', () => {
  for (const [kind, { base, cap }] of Object.entries(TIMEOUT_KINDS)) {
    assert.equal(timeoutFor(kind, { scale: 1 }), base, kind);
    assert.ok(cap >= base, `${kind} 的 cap 不该小于 base`);
    assert.equal(timeoutFor(kind, { scale: SCALE_MAX }), Math.min(cap, Math.ceil(base * SCALE_MAX)), kind);
    assert.ok(timeoutFor(kind, { scale: SCALE_MAX }) <= cap, kind);
  }
  assert.equal(timeoutFor('RESOURCE_READY', { scale: 4 }), 1_200_000);
  // TEST_TOTAL 的 cap（3600 秒）比 4 倍默认值（960 秒）大：默认值放大后是 960 秒，显式 900 秒的才顶到 cap
  assert.equal(timeoutFor('TEST_TOTAL', { scale: 4 }), 960_000);
  assert.equal(timeoutFor('TEST_TOTAL', { scale: 4, base: 900_000 }), 3_600_000);
  assert.equal(timeoutFor('PROBE_REQUEST', { scale: 4 }), 8_000);
});

test('an explicit base is scaled once, rounded up to whole milliseconds', () => {
  assert.equal(timeoutFor('UI_READY', { scale: 2, base: 3_000 }), 6_000);
  assert.equal(timeoutFor('ACTOR_ARRIVED', { scale: 1.5, base: 30_001 }), 45_002);
});

test('illegal scales and bases are configuration errors, never a silent fallback', () => {
  for (const value of [0, -1, 5, 4.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 'abc', '', null, undefined, {}]) {
    assert.throws(() => parseScale(value), /有限数字/, JSON.stringify(value));
  }
  assert.throws(() => timeoutFor('UI_READY', { scale: 0 }), /有限数字/);
  assert.throws(() => timeoutFor('UI_READY', { scale: 5 }), /有限数字/);
  assert.throws(() => timeoutFor('NO_SUCH_KIND'), /未知的等待类别/);
  for (const base of [0, -5, Number.NaN, '1000']) assert.throws(() => timeoutFor('UI_READY', { base }), /base/, String(base));
});

test('readTimeoutScale reads the env once: unset is 1.0, invalid throws, source is kept', () => {
  assert.deepEqual(readTimeoutScale({}), { scale: 1, source: 'default' });
  assert.deepEqual(readTimeoutScale({ E2E_TIMEOUT_SCALE: '' }), { scale: 1, source: 'default' });
  assert.deepEqual(readTimeoutScale({ E2E_TIMEOUT_SCALE: '2' }), { scale: 2, source: 'explicit' });
  assert.deepEqual(readTimeoutScale({ E2E_TIMEOUT_SCALE: '1.5', E2E_TIMEOUT_SCALE_SOURCE: 'machine-default' }), { scale: 1.5, source: 'machine-default' });
  assert.deepEqual(readTimeoutScale({ E2E_TIMEOUT_SCALE: '3', E2E_TIMEOUT_SCALE_SOURCE: 'history' }), { scale: 3, source: 'history' });
  assert.deepEqual(readTimeoutScale({ E2E_TIMEOUT_SCALE: '3', E2E_TIMEOUT_SCALE_SOURCE: 'nonsense' }), { scale: 3, source: 'explicit' });
  assert.throws(() => readTimeoutScale({ E2E_TIMEOUT_SCALE: '0' }), /E2E_TIMEOUT_SCALE/);
  assert.throws(() => readTimeoutScale({ E2E_TIMEOUT_SCALE: '5' }), /E2E_TIMEOUT_SCALE/);
  assert.throws(() => readTimeoutScale({ E2E_TIMEOUT_SCALE: 'NaN' }), /E2E_TIMEOUT_SCALE/);
});

test('resolveScale prefers explicit over history over the machine default; the fixed value is only the fallback', () => {
  assert.deepEqual(resolveScale(), { scale: 1, source: 'default' });
  assert.deepEqual(resolveScale({ machineDefault: 2 }), { scale: 2, source: 'machine-default' });
  assert.deepEqual(resolveScale({ history: 1.75 }), { scale: 1.75, source: 'history' });
  // 45 号 §4.2：历史样本够了就用历史倍率，机器清单里的固定值只在不够时兜底
  assert.deepEqual(resolveScale({ machineDefault: 2, history: 1.75 }), { scale: 1.75, source: 'history' });
  assert.deepEqual(resolveScale({ explicit: '1.25', machineDefault: 2, history: 1.75 }), { scale: 1.25, source: 'explicit' });
  assert.deepEqual(resolveScale({ explicit: '', machineDefault: 2 }), { scale: 2, source: 'machine-default' });
  assert.throws(() => resolveScale({ machineDefault: 9 }), /timeoutScale/);
  assert.throws(() => resolveScale({ history: 9 }), /历史校准倍率/);
  assert.throws(() => resolveScale({ explicit: 'x' }), /E2E_TIMEOUT_SCALE/);
});

// ── T12：历史校准（45 号 §4.2） ──
const samples = (file, values) => values.map((ms) => ({ file, ms }));

test('T12: three comparable files at 1.4 / 1.6 / 1.8 give an automatic scale of 2.0 (median 1.6 × 1.2, rounded up to 0.25)', () => {
  const reference = [...samples('a.spec.ts', [10_000, 10_200, 9_800]), ...samples('b.spec.ts', [20_000, 20_000, 20_000]), ...samples('c.spec.ts', [50_000, 52_000, 48_000])];
  const target = [...samples('a.spec.ts', [14_000, 14_300, 13_700]), ...samples('b.spec.ts', [32_000, 32_000, 32_000]), ...samples('c.spec.ts', [90_000, 93_600, 86_400])];
  const result = calibrateScale({ reference, target });
  assert.equal(result.scale, 2);
  assert.ok(Math.abs(result.raw - 1.92) < 1e-9, String(result.raw));
  assert.deepEqual(result.files.map(({ file }) => file), ['a.spec.ts', 'b.spec.ts', 'c.spec.ts']);
  assert.equal(result.limitedBy, null);
  assert.equal(result.previous, null);
});

test('T12: a file needs enough samples on both sides and must not be too short; files that do not qualify are left out', () => {
  const reference = [
    ...samples('few-target.spec.ts', [10_000, 10_000, 10_000]),
    ...samples('too-short.spec.ts', [400, 420, 380]),
    ...samples('ok-1.spec.ts', [10_000, 10_000, 10_000]),
    ...samples('ok-2.spec.ts', [10_000, 10_000, 10_000]),
  ];
  const target = [
    ...samples('few-target.spec.ts', [20_000, 20_000]), // 目标机只有 2 条：不比
    ...samples('too-short.spec.ts', [700, 700, 700]), // 两边中位不到 1 秒：计时噪声大，不比
    ...samples('ok-1.spec.ts', [15_000, 15_000, 15_000]),
    ...samples('ok-2.spec.ts', [15_000, 15_000, 15_000]),
  ];
  const result = calibrateScale({ reference, target });
  assert.equal(calibrateScale({ reference, target }).scale, null, '可比文件只有 2 个，给不出倍率');
  assert.match(result.reason, /comparable files 2 < 3/);
  assert.equal(result.scale, null);
  assert.match(calibrateScale({ reference: [], target: [] }).reason, /no comparable file/);
  // 非法的样本（缺文件名、非正数）直接不计
  assert.equal(calibrateScale({ reference: [{ file: 'x', ms: Number.NaN }, { ms: 5 }, null], target: [] }).referenceSamples, 0);
});

test('T12: the result is clamped to [1, 4] and, once a history scale exists, moves at most 0.5 per completed run', () => {
  const slow = { reference: samples('a.spec.ts', [10_000, 10_000, 10_000]), target: samples('a.spec.ts', [60_000, 60_000, 60_000]) };
  assert.equal(calibrateScale({ reference: [...slow.reference, ...samples('b.spec.ts', [1_000, 1_000, 1_000]), ...samples('c.spec.ts', [1_000, 1_000, 1_000])], target: [...slow.target, ...samples('b.spec.ts', [6_000, 6_000, 6_000]), ...samples('c.spec.ts', [6_000, 6_000, 6_000])] }).scale, 4);
  const faster = (file) => ({ reference: samples(file, [10_000, 10_000, 10_000]), target: samples(file, [5_000, 5_000, 5_000]) });
  const low = calibrateScale({ reference: [...faster('a').reference, ...faster('b').reference, ...faster('c').reference], target: [...faster('a').target, ...faster('b').target, ...faster('c').target] });
  assert.equal(low.scale, 1, '不会因为目标机更快就把倍率降到 1 以下');
  assert.equal(low.limitedBy, 'range');

  const reference = [...samples('a.spec.ts', [10_000, 10_000, 10_000]), ...samples('b.spec.ts', [10_000, 10_000, 10_000]), ...samples('c.spec.ts', [10_000, 10_000, 10_000])];
  const target = [...samples('a.spec.ts', [20_000, 20_000, 20_000]), ...samples('b.spec.ts', [20_000, 20_000, 20_000]), ...samples('c.spec.ts', [20_000, 20_000, 20_000])];
  // 首个有效历史直接应用：比值 2 × 1.2 = 2.4 → 2.5
  assert.equal(calibrateScale({ reference, target }).scale, 2.5);
  // 上一轮是 1.0：一轮最多走到 1.5
  const stepped = calibrateScale({ reference, target, previous: 1 });
  assert.equal(stepped.scale, 1.5);
  assert.equal(stepped.limitedBy, 'step');
  assert.equal(stepped.previous, 1);
  // 上一轮是 2.25：差 0.25，没有超过一步，照算出来的用
  assert.equal(calibrateScale({ reference, target, previous: 2.25 }).scale, 2.5);
  assert.equal(calibrateScale({ reference, target, previous: 2.25 }).limitedBy, null);
  // 上一轮偏高：往回落也一步最多 0.5
  assert.equal(calibrateScale({ reference, target, previous: 3.5 }).scale, 3);
  assert.throws(() => calibrateScale({ reference, target, previous: 9 }), /上一轮的历史倍率/);
});

test('T12: the scale is computed once from existing samples — the same input always gives the same value, and it never touches a clock', () => {
  const reference = [...samples('a.spec.ts', [12_000, 11_000, 13_000]), ...samples('b.spec.ts', [30_000, 31_000, 29_000]), ...samples('c.spec.ts', [8_000, 8_000, 8_000])];
  const target = [...samples('a.spec.ts', [18_000, 17_500, 18_500]), ...samples('b.spec.ts', [46_000, 47_000, 45_000]), ...samples('c.spec.ts', [12_500, 12_000, 13_000])];
  const first = calibrateScale({ reference, target });
  assert.deepEqual(calibrateScale({ reference, target }), first);
  assert.deepEqual(CALIBRATION, { minSamples: 3, minFiles: 3, minFileMs: 1000, margin: 1.2, step: 0.25, maxChange: 0.5 });
});

test('describeBudgets lists every category with base, cap and the actual value for this run', () => {
  const budgets = describeBudgets(2);
  assert.equal(budgets.length, Object.keys(TIMEOUT_KINDS).length);
  const ui = budgets.find(({ kind }) => kind === 'UI_READY');
  assert.deepEqual(ui, { kind: 'UI_READY', base: 10_000, cap: 40_000, actual: 20_000 });
  for (const { base, cap, actual } of budgets) assert.equal(actual, Math.min(cap, Math.ceil(base * 2)));
  assert.match(TIMEOUT_POLICY_VERSION, /^\d+-/);
});
