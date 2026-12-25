import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executionContext } from '../evidence.mjs';
import { buildRunSpec, selectRun } from '../run-spec.mjs';
import { checkScaleField, localScaleFromMachineFile, timeoutPolicy, timeoutReport, timeoutSpecBlock, unitTimeoutArgs } from '../timeout-policy.mjs';
import { TIMEOUT_KINDS } from '../../playwright/timeouts.mjs';
import { discard } from './support/discard.mjs';

const plan = { tests: [
  { id: 'game-build', kind: 'build' },
  { id: 'game-e2e', kind: 'e2e', files: ['game-client/tests/e2e/a.spec.ts', 'game-client/tests/e2e/b.spec.ts'] },
] };

test('the run spec carries the timeout block and the plan check ignores it', () => {
  const block = { machineId: 'server-1', scale: 1.5, source: 'machine-default', policyVersion: '45-classified-v1' };
  const spec = buildRunSpec(plan, '测试服1', [{ id: 'game-e2e', files: ['game-client/tests/e2e/a.spec.ts'] }], block);
  assert.deepEqual(spec.timeout, block);
  assert.deepEqual(spec.phases, [{ id: 'game-e2e', files: ['game-client/tests/e2e/a.spec.ts'] }]);
  const picked = selectRun(plan, spec);
  assert.equal(picked.label, '测试服1');
  assert.deepEqual(picked.tests.map(({ id }) => id), ['game-e2e']);
  assert.deepEqual(picked.skipped, ['game-build']);
  // 没有倍率时清单和以前一样
  assert.equal('timeout' in buildRunSpec(plan, 'local', [{ id: 'game-build' }]), false);
});

test('without a spec the scale is explicit env > history calibration > machine default > 1.0', () => {
  assert.deepEqual(timeoutPolicy({ env: {} }).scale, 1);
  assert.equal(timeoutPolicy({ env: {} }).source, 'default');
  assert.equal(timeoutPolicy({ env: {}, machineId: 'server-2' }).machineId, 'server-2');
  assert.deepEqual(timeoutPolicy({ env: {}, localDefault: 1.5 }).source, 'machine-default');
  assert.equal(timeoutPolicy({ env: {}, localDefault: 1.5 }).scale, 1.5);
  // 历史样本够时用历史倍率，机器清单里的固定值只是兜底；显式环境变量永远优先
  assert.equal(timeoutPolicy({ env: {}, localDefault: 2, history: 1.75 }).scale, 1.75);
  assert.equal(timeoutPolicy({ env: {}, localDefault: 2, history: 1.75 }).source, 'history');
  assert.equal(timeoutPolicy({ env: {}, localDefault: 2, history: null }).scale, 2);
  assert.deepEqual(timeoutPolicy({ env: { E2E_TIMEOUT_SCALE: '2' }, localDefault: 1.5 }), {
    ...timeoutPolicy({ env: { E2E_TIMEOUT_SCALE: '2' }, localDefault: 1.5 }),
    scale: 2, source: 'explicit', machineId: 'local',
  });
  assert.equal(timeoutPolicy({ env: { E2E_TIMEOUT_SCALE: '2' }, localDefault: 1.5, history: 3 }).scale, 2);
  assert.throws(() => timeoutPolicy({ env: { E2E_TIMEOUT_SCALE: '0' } }), /E2E_TIMEOUT_SCALE/);
  assert.throws(() => timeoutPolicy({ env: {}, localDefault: 9 }), /timeoutScale|有限数字/);
  assert.throws(() => timeoutPolicy({ env: {}, history: 9 }), /历史校准倍率|有限数字/);
});

test('a spec that already decided the scale and its source is honoured as written', () => {
  for (const [source, scale] of [['explicit', 1.25], ['machine-default', 2], ['history', 3]]) {
    const policy = timeoutPolicy({ spec: { timeout: { machineId: 'server-1', scale, source } }, env: { E2E_TIMEOUT_SCALE: '4' } });
    assert.equal(policy.scale, scale, source);
    assert.equal(policy.source, source);
    assert.equal(policy.machineId, 'server-1');
  }
  assert.throws(() => timeoutPolicy({ spec: { timeout: { scale: 7, source: 'machine-default' } }, env: {} }), /有限数字/);
});

test('the policy freezes scale, source and budgets into the env and the report', () => {
  const policy = timeoutPolicy({ env: {}, machineId: 'server-2', localDefault: 2 });
  assert.deepEqual(policy.env, {
    E2E_TIMEOUT_SCALE: '2', E2E_TIMEOUT_SCALE_SOURCE: 'machine-default', E2E_TIMEOUT_MACHINE: 'server-2', E2E_TIMEOUT_POLICY: policy.policyVersion,
  });
  const report = timeoutReport(policy);
  assert.equal('env' in report, false);
  assert.equal(report.scale, 2);
  assert.equal(report.budgets.length, Object.keys(TIMEOUT_KINDS).length);
  assert.deepEqual(report.budgets.find(({ kind }) => kind === 'UI_READY'), { kind: 'UI_READY', base: 10_000, cap: 40_000, actual: 20_000 });
  assert.deepEqual(timeoutSpecBlock(policy), { machineId: 'server-2', scale: 2, source: 'machine-default', policyVersion: policy.policyVersion });
  assert.equal(timeoutSpecBlock(null), undefined);
});

test('unit execution limits scale with the machine (performance assertions are not touched)', () => {
  assert.deepEqual(unitTimeoutArgs(1), ['--testTimeout=5000', '--hookTimeout=10000']);
  assert.deepEqual(unitTimeoutArgs(2), ['--testTimeout=10000', '--hookTimeout=20000']);
  assert.deepEqual(unitTimeoutArgs(4), ['--testTimeout=20000', '--hookTimeout=40000']);
});

test('machine.json scale fields are checked before anything is dispatched', () => {
  assert.equal(checkScaleField(undefined, 'x'), null);
  assert.equal(checkScaleField('', 'x'), null);
  assert.equal(checkScaleField(2, 'x'), null);
  assert.match(checkScaleField(9, 'machine.json 里「测试服1」的 timeoutScale'), /测试服1.*有限数字/);
  assert.match(checkScaleField('abc', 'machine.json 的 localTimeoutScale'), /localTimeoutScale.*有限数字/);
});

test('the local default scale is read from machine.json, and a missing file is simply no default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xw-scale-'));
  try {
    const file = join(dir, 'machine.json');
    writeFileSync(file, JSON.stringify({ localTimeoutScale: 1.5 }));
    assert.equal(localScaleFromMachineFile(file), 1.5);
    writeFileSync(file, JSON.stringify({ remoteShare: 0.7 }));
    assert.equal(localScaleFromMachineFile(file), undefined);
    assert.equal(localScaleFromMachineFile(join(dir, 'nope.json')), undefined);
  } finally {
    discard(dir);
  }
});

test('the timeout scale is machine-private: it never enters the environment snapshot that must match across machines', () => {
  const before = { ...process.env };
  try {
    process.env.E2E_TIMEOUT_SCALE = '2';
    process.env.E2E_TIMEOUT_SCALE_SOURCE = 'machine-default';
    process.env.E2E_TIMEOUT_MACHINE = 'server-2';
    process.env.E2E_TIMEOUT_POLICY = '45-classified-v1';
    process.env.E2E_RUN_OWNER = '11111111-2222-3333-4444-555555555555';
    const names = executionContext(process.cwd(), { viewports: [] }).environment.map(([name]) => name);
    for (const name of ['E2E_TIMEOUT_SCALE', 'E2E_TIMEOUT_SCALE_SOURCE', 'E2E_TIMEOUT_MACHINE', 'E2E_TIMEOUT_POLICY', 'E2E_RUN_OWNER']) {
      assert.equal(names.includes(name), false, name);
    }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
});

// ---------------------------------------------------------------------------
// 71 号 T-04（§2.2、§4.1 末段、A-01 / A-06）追加用例：仅传 schedulerManaged/policy 时的行为；上方旧断言未改
// ---------------------------------------------------------------------------
import { DEFAULT_SCHEDULER_POLICY } from '../scheduler-policy.mjs';

test('71 schedulerManaged: v4 machine.json 无 timeoutScale，无历史远端取 1.5、本机参考取 1、切换基线可给', () => {
  // v4 machine.json 不再含 localTimeoutScale -> localScaleFromMachineFile 返回 undefined
  assert.equal(timeoutPolicy({ env: {}, machineId: 'local', schedulerManaged: true }).scale, 1);
  assert.equal(timeoutPolicy({ env: {}, machineId: 'local', schedulerManaged: true }).source, 'local-reference');
  assert.equal(timeoutPolicy({ env: {}, machineId: 'youfan-pc', localName: 'youfan-pc', schedulerManaged: true }).scale, 1);

  const fifth = timeoutPolicy({ env: {}, machineId: 'fifth-pc', schedulerManaged: true });
  assert.equal(fifth.scale, 1.5);
  assert.equal(fifth.source, 'unknown-default');
  assert.equal(fifth.env.E2E_TIMEOUT_SCALE, '1.5');

  const withBaseline = timeoutPolicy({ env: {}, machineId: 'fifth-pc', schedulerManaged: true, switchoverBaseline: 1.25 });
  assert.equal(withBaseline.scale, 1.25);
  assert.equal(withBaseline.source, 'switchover-baseline');

  // 有历史倍率（E2E_TIMEOUT_AUTO 未关）走历史；E2E_TIMEOUT_AUTO=0 关闭后走未知默认 1.5
  assert.equal(timeoutPolicy({ env: {}, machineId: 'fifth-pc', schedulerManaged: true, history: 1.75 }).scale, 1.75);
  assert.equal(timeoutPolicy({ env: { E2E_TIMEOUT_AUTO: '0' }, machineId: 'fifth-pc', schedulerManaged: true, history: 1.75 }).source, 'unknown-default');

  // 仅传 policy（不传 schedulerManaged）也只启用 v4 无历史兜底，保留旧显式环境变量优先
  assert.equal(timeoutPolicy({ env: {}, machineId: 'fifth-pc', policy: DEFAULT_SCHEDULER_POLICY }).scale, 1.5);
  assert.equal(timeoutPolicy({ env: { E2E_TIMEOUT_SCALE: '2' }, machineId: 'fifth-pc', policy: DEFAULT_SCHEDULER_POLICY }).scale, 2);
});

test('71 schedulerManaged: E2E_TIMEOUT_SCALE 未放行不越权覆盖、超范围起进程前抛 POLICY_DENIED、放行才生效', () => {
  // 合法范围但未传 allowExplicitScale：不覆盖调度器倍率（远端无历史仍 1.5）
  const ignored = timeoutPolicy({ env: { E2E_TIMEOUT_SCALE: '3.5' }, machineId: 'fifth-pc', schedulerManaged: true });
  assert.equal(ignored.scale, 1.5);
  assert.equal(ignored.source, 'unknown-default');

  // 调用方显式放行后生效
  const allowed = timeoutPolicy({ env: { E2E_TIMEOUT_SCALE: '3.5' }, machineId: 'fifth-pc', schedulerManaged: true, allowExplicitScale: true });
  assert.equal(allowed.scale, 3.5);
  assert.equal(allowed.source, 'explicit');

  // 超范围或非法值：抛 POLICY_DENIED（A-01 起进程前失败）
  for (const bad of ['0', '5', '-1', 'abc', 'NaN']) {
    assert.throws(
      () => timeoutPolicy({ env: { E2E_TIMEOUT_SCALE: bad }, machineId: 'fifth-pc', schedulerManaged: true, allowExplicitScale: true }),
      (error) => error?.code === 'POLICY_DENIED' && /E2E_TIMEOUT_SCALE/.test(error.message),
    );
  }

  // coordinator 写进 spec.timeout 的来源原样遵守（即便 schedulerManaged 且环境变量想覆盖）
  const fromSpec = timeoutPolicy({
    spec: { timeout: { machineId: 'srv-1', scale: 2.25, source: 'history' } },
    env: { E2E_TIMEOUT_SCALE: '4' },
    machineId: 'local',
    schedulerManaged: true,
  });
  assert.equal(fromSpec.scale, 2.25);
  assert.equal(fromSpec.source, 'history');
  assert.equal(fromSpec.machineId, 'srv-1');
});
