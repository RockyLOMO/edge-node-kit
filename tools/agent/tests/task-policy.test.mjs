import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CHINA_TZ, FEAT_BRANCH_RE, LIFECYCLE, PROTECT_REF_PREFIX, TASK_SCHEMA_VERSION,
  chinaDateKey, chinaMonthKey, classifyTask, featBranchFor, featTaskIdFor, grantedPermissions, isValidChinaDate,
  lifecycleAllows, migrateTaskRecord, namedBranchSlug, namedFeatBranchFor, namedFeatTaskIdFor, newBugTaskId,
  planIdentity, protectRefFor, validateRefName, validateTaskSlug,
} from '../task-policy.mjs';
import { validateRegressionManifest } from '../../testing/regression-gate.mjs';
import { discard } from '../../testing/tests/support/discard.mjs';

const policy = new URL('../task-policy.mjs', import.meta.url).href;

// 在指定时区的子进程里算同一组时刻：机器时区不该影响结果
function keysInZone(tz, instants) {
  const source = `import { chinaDateKey, chinaMonthKey, featBranchFor, featTaskIdFor, newBugTaskId } from ${JSON.stringify(policy)};
for (const iso of process.argv.slice(1)) { const d = new Date(iso); console.log([chinaDateKey(d), chinaMonthKey(d), featBranchFor(46, d), featTaskIdFor(46, d), newBugTaskId(d, 'a1b2c3d4')].join(' ')); }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source, ...instants], { encoding: 'utf8', env: { ...process.env, TZ: tz }, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split('\n');
}

test('T05 Beijing midnight and month end: date and plan month do not depend on the machine time zone', () => {
  // 北京时间 2026-12-10 23:58 → 12-11 00:05，以及 2026-12-31 23:58 → 2027-01-01 00:05（跨月）
  const instants = ['2026-12-10T15:58:00Z', '2026-12-10T16:05:00Z', '2026-12-31T15:58:00Z', '2026-12-31T16:05:00Z'];
  const expected = [
    '20261210 202612 feat/202612-46 feat-202612-46 bug-20261210-a1b2c3d4',
    '20261211 202612 feat/202612-46 feat-202612-46 bug-20261211-a1b2c3d4',
    '20261231 202612 feat/202612-46 feat-202612-46 bug-20261231-a1b2c3d4',
    '20270101 202701 feat/202701-46 feat-202701-46 bug-20270101-a1b2c3d4',
  ];
  assert.equal(CHINA_TZ, 'Asia/Shanghai');
  // 去掉 TZ 时用机器自己的时区；三个明确的时区加机器默认，结果必须一字不差
  const machine = spawnSync(process.execPath, ['--input-type=module', '-e', 'console.log(Intl.DateTimeFormat().resolvedOptions().timeZone)'], { encoding: 'utf8', windowsHide: true }).stdout.trim();
  const zones = ['America/Los_Angeles', 'Asia/Shanghai', 'UTC', machine === 'Asia/Shanghai' ? 'Europe/Berlin' : machine];
  for (const zone of zones) assert.deepEqual(keysInZone(zone, instants), expected, `TZ=${zone}`);
  assert.deepEqual(keysInZone('America/Los_Angeles', instants), keysInZone('Asia/Shanghai', instants));
});

test('T05 pure date helpers follow the real calendar', () => {
  assert.equal(chinaDateKey(new Date('2026-12-10T16:00:00Z')), '20261211');
  assert.equal(chinaMonthKey(new Date('2026-12-31T16:00:00Z')), '202701');
  assert.equal(isValidChinaDate(2024, 2, 29), true);
  assert.equal(isValidChinaDate(2023, 2, 29), false);
  assert.equal(isValidChinaDate(2000, 2, 29), true);
  assert.equal(isValidChinaDate(1900, 2, 29), false);
  assert.equal(isValidChinaDate(2026, '04', '30'), true);
  assert.equal(isValidChinaDate(2026, 4, 31), false);
  assert.equal(isValidChinaDate(2026, 13, 1), false);
  assert.equal(isValidChinaDate(2026, 0, 1), false);
  assert.equal(isValidChinaDate(2026, 1, 0), false);
  assert.throws(() => chinaDateKey(new Date('not a date')), /Invalid date/);
});

test('T06 plan ref names require a real calendar month', () => {
  assert.deepEqual(validateRefName('feat/202612-46'), { kind: 'feat', planNo: 46 });
  assert.deepEqual(validateRefName('feat/202701-7'), { kind: 'feat', planNo: 7 });
  assert.equal(FEAT_BRANCH_RE.test('feat/202613-46'), true, 'the regex alone would accept month 13');
  for (const bad of ['feat/202613-46', 'feat/202600-46']) {
    assert.throws(() => validateRefName(bad), /Invalid/, bad);
  }
  for (const bad of ['feat/202612-046', 'feat/202612-0', 'feat/202612-', 'feat/20261-46', 'feat/202612-4a', 'bug/20261', 'bug/2026121', 'bug/202612011', 'bugfix', 'main', '', undefined, 'feat/202612-46/x', 'bug/2026-12-10']) {
    assert.throws(() => validateRefName(bad), /Not a plan Feat branch/, String(bad));
  }
  assert.throws(() => featBranchFor('046'), /positive integer/);
  assert.throws(() => featBranchFor(0), /positive integer/);
  assert.throws(() => featTaskIdFor(1.5), /positive integer/);
  assert.throws(() => featBranchFor(46, new Date('nope')), /Invalid date/);
  assert.equal(featBranchFor(46, new Date('2026-05-06T02:00:00Z')), 'feat/202605-46');
  assert.equal(featTaskIdFor(46, new Date('2026-05-06T02:00:00Z')), 'feat-202605-46');
});

test('T06 bug task ids: 8–12 lower-case hex characters, nothing else', () => {
  assert.equal(newBugTaskId(new Date('2026-12-10T16:05:00Z'), 'a1b2c3d4'), 'bug-20261211-a1b2c3d4');
  assert.equal(newBugTaskId(new Date('2026-12-10T16:05:00Z'), '0123456789ab'), 'bug-20261211-0123456789ab');
  for (const bad of ['a1b2c3', 'A1B2C3D4', 'a1b2c3d4e5f6a', 'a1b2c3g4', '', undefined, 'a1b2c3d4 ', 'a1b2c3d4\n']) {
    assert.throws(() => newBugTaskId(new Date(), bad), /8–12 lower-case hex/, String(bad));
  }
});

test('T06 plan identity: number comes from a real numbered document under docs/', async t => {
  // 上级目录要先建：它不是天然存在的，以前靠别的测试文件碰巧先建过才过得去（2026-12-21 在临时目录是干净的 xsy-pc 上失败）
  await mkdir(join(tmpdir(), 'ai', '20261211'), { recursive: true });
  const root = await mkdtemp(join(tmpdir(), 'ai', '20261211', 'p46-policy-'));
  t.after(() => discard(root));
  await mkdir(join(root, 'docs', 'game'), { recursive: true });
  await mkdir(join(root, 'outside'));
  await writeFile(join(root, 'docs', '46-dual-mode.md'), '# 46');
  await writeFile(join(root, 'docs', 'game', '47-nested.md'), '# 47');
  await writeFile(join(root, 'outside', '50-not-docs.md'), '# 50');
  await writeFile(join(root, 'docs', 'notes.md'), '# no number');
  assert.deepEqual(planIdentity('docs/46-dual-mode.md', { repoRoot: root }), { planNo: 46, planPath: 'docs/46-dual-mode.md' });
  assert.deepEqual(planIdentity(join(root, 'docs', '46-dual-mode.md'), { repoRoot: root }), { planNo: 46, planPath: 'docs/46-dual-mode.md' });
  assert.deepEqual(planIdentity(join('docs', 'game', '47-nested.md'), { repoRoot: root }), { planNo: 47, planPath: 'docs/game/47-nested.md' });
  assert.deepEqual(planIdentity('./docs/46-dual-mode.md', { repoRoot: root }), { planNo: 46, planPath: 'docs/46-dual-mode.md' });
  for (const [arg, pattern] of [
    [undefined, /numbered plan/], ['', /numbered plan/], ['docs/99-missing.md', /not found/],
    ['outside/50-not-docs.md', /under docs/], ['../outside/50-not-docs.md', /under docs/], ['docs/notes.md', /Not a numbered plan/],
    ['docs/046-leading-zero.md', /Not a numbered plan/], ['docs/46-no-extension', /Not a numbered plan/], ['docs', /under docs|Not a numbered/],
  ]) {
    assert.throws(() => planIdentity(arg, { repoRoot: root }), pattern, String(arg));
  }
  assert.throws(() => planIdentity('docs/46-dual-mode.md', {}), /repository root/);
});

test('T03 classification table: numbered plan is a Feat, everything else that changes code is a Bug, nothing means no task', () => {
  assert.deepEqual(classifyTask({ plan: 'docs/46-x.md' }), { kind: 'feat', planPath: 'docs/46-x.md' });
  assert.deepEqual(classifyTask({ plan: 'docs/46-x.md', title: 'ignored' }), { kind: 'feat', planPath: 'docs/46-x.md' });
  assert.deepEqual(classifyTask({ bug: true, title: '  修复超市推车  ' }), { kind: 'bug', title: '修复超市推车' });
  assert.deepEqual(classifyTask({}), { kind: 'none' });
  assert.deepEqual(classifyTask({ title: '只是评审' }), { kind: 'none' });
  assert.throws(() => classifyTask({ plan: 'docs/46-x.md', bug: true, title: 'x' }), /mutually exclusive/);
  assert.throws(() => classifyTask({ bug: true }), /non-empty --title/);
  assert.throws(() => classifyTask({ bug: true, title: '   ' }), /non-empty --title/);
  assert.throws(() => classifyTask({ bug: true, title: 42 }), /non-empty --title/);
});

test('lightweight --name slugs form a Feat namespace disjoint from numbered plan branches and ids', () => {
  assert.equal(validateTaskSlug('agent-lite'), 'agent-lite');
  assert.equal(validateTaskSlug('ab'), 'ab');
  assert.equal(validateTaskSlug('0abc-1'), '0abc-1');
  assert.equal(validateTaskSlug('x'.repeat(41)), 'x'.repeat(41));
  for (const bad of ['', 'a', '46', '046', 'Foo', 'a_b', '-x1', 'x'.repeat(42), '../x', 'a b', null, undefined, 12]) {
    assert.throws(() => validateTaskSlug(bad), /Task name slug/, String(bad));
  }
  assert.equal(namedBranchSlug('feat/202612-agent-lite'), 'agent-lite');
  assert.equal(namedBranchSlug('feat/202612-46'), null, 'numbered plan branch is not a named branch');
  assert.equal(namedBranchSlug('feat/202612-046'), null, 'leading-zero numeric suffix is never a named slug');
  assert.equal(namedBranchSlug('feat/202613-agent-lite'), null, 'invalid month 13 is rejected');
  assert.equal(namedBranchSlug('feat/202612-a'), null, 'one-char suffix cannot be a slug');
  assert.equal(namedBranchSlug('fix/202612-agent-lite'), null);
  assert.equal(namedBranchSlug(null), null);
  const may = new Date('2026-05-06T02:00:00Z');
  assert.equal(namedFeatBranchFor('agent-lite', may), 'feat/202605-agent-lite');
  assert.equal(namedFeatTaskIdFor('agent-lite', may), 'feat-202605-agent-lite');
  assert.equal(FEAT_BRANCH_RE.test(namedFeatBranchFor('agent-lite', may)), false);
  assert.equal(namedFeatTaskIdFor('x'.repeat(41), may).length <= 64, true);

  assert.deepEqual(classifyTask({ name: 'agent-lite' }), { kind: 'feat', name: 'agent-lite' });
  assert.throws(() => classifyTask({ name: 'agent-lite', plan: 'docs/46-x.md' }), /mutually exclusive/);
  assert.throws(() => classifyTask({ name: 'agent-lite', bug: true, title: 'x' }), /mutually exclusive/);

  const manifest = {
    schemaVersion: 1, taskId: 'feat-202612-agent-lite',
    bugs: [{
      id: 'bug-lite', domain: 'core', trigger: 't', expected: 'e', rootCause: 'r',
      tests: [{ runner: 'selftest', file: 'tools/agent/tests/task-policy.test.mjs', case: 'lite case', kind: 'added' }],
    }],
  };
  assert.deepEqual(validateRegressionManifest(manifest, { taskId: manifest.taskId }), []);
  assert.match(validateRegressionManifest({ ...manifest, taskId: 'feat-202612-046' }).join('\n'), /taskId must be a task id/);
});

test('only explicit main authorization grants a permission', () => {
  assert.deepEqual(grantedPermissions(), { main: false });
  assert.deepEqual(grantedPermissions({ main: true }), { main: true });
  assert.deepEqual(grantedPermissions({ main: 'true', preview: true, commit: true }), { main: false });
});

test('T07 record migration v1 → v2 is idempotent, keeps the active task as it was and never widens old permissions', () => {
  const v1 = {
    schemaVersion: 1, taskId: 'xw-distribute', title: '测试分发', agent: 'local', branch: 'test/xw-distribute', target: 'main',
    baseSha: 'a'.repeat(40), worktreePath: 'C:\\ws\\xw', dependsOn: [],
    priority: 'normal', allowCommit: false, portReservationId: 'id', createdAt: '2026-12-09T02:37:03.815Z', createdBy: { pid: 1 },
    events: [{ status: 'registered', at: 'x' }], status: 'running', updatedAt: 'x', ports: { slot: 2 }, readyHead: null,
  };
  const snapshot = structuredClone(v1);
  const v2 = migrateTaskRecord(v1);
  assert.equal(v2.schemaVersion, TASK_SCHEMA_VERSION);
  assert.equal(v2.kind, 'legacy');
  // 活跃任务不改名、不换基线、不改状态
  for (const field of ['taskId', 'title', 'agent', 'branch', 'target', 'baseSha', 'worktreePath', 'dependsOn', 'priority', 'portReservationId', 'createdAt', 'createdBy', 'events', 'status', 'updatedAt', 'ports', 'readyHead']) {
    assert.deepEqual(v2[field], snapshot[field], field);
  }
  assert.deepEqual(v1, snapshot, 'the input record is not mutated');
  assert.equal(v2.protectRef, protectRefFor('xw-distribute'));
  assert.equal(PROTECT_REF_PREFIX + 'xw-distribute', 'refs/xiaowang/tasks/xw-distribute');
  assert.equal(v2.sourceHead, null);
  assert.equal(v2.planNo, null);
  assert.equal(v2.planPath, null);
  // 历史的提交字段不能授予正式发布权限
  assert.deepEqual(v2.permissions, { main: false });
  assert.deepEqual(v2.preview, { sourceSha: null, candidateSha: null, mergedSha: null, status: 'pending' });
  assert.deepEqual(v2.main, { sourceSha: null, candidateSha: null, mergedSha: null, status: 'pending' });
  const committed = migrateTaskRecord({ ...v1, allowCommit: true });
  assert.deepEqual(committed.permissions, { main: false });
  // 幂等：v2 进来原对象返回；缺 schemaVersion 按 v1 处理
  assert.equal(migrateTaskRecord(v2), v2);
  assert.equal(migrateTaskRecord(v2), migrateTaskRecord(v2));
  assert.equal(migrateTaskRecord({ ...v1, schemaVersion: undefined }).schemaVersion, 2);
  assert.throws(() => migrateTaskRecord({ ...v1, schemaVersion: 3 }), /Unknown task record schema version 3/);
  assert.throws(() => migrateTaskRecord({ ...v1, schemaVersion: 0 }), /Unknown task record schema version 0/);
  assert.throws(() => migrateTaskRecord({ schemaVersion: 1 }), /without a taskId/);
});

test('lifecycleAllows: ordered lifecycle with recoverable states', () => {
  assert.deepEqual(LIFECYCLE, ['registered', 'running', 'verifying', 'ready', 'preview-integrated', 'preview-deployed', 'accepted', 'main-integrated', 'main-deployed', 'cleaned']);
  assert.equal(lifecycleAllows('registered', 'running'), true);
  assert.equal(lifecycleAllows('running', 'verifying'), true);
  assert.equal(lifecycleAllows('verifying', 'ready'), true);
  assert.equal(lifecycleAllows('preview-integrated', 'preview-deployed'), true);
  assert.equal(lifecycleAllows('preview-deployed', 'accepted'), true);
  assert.equal(lifecycleAllows('accepted', 'main-integrated'), true);
  assert.equal(lifecycleAllows('main-integrated', 'main-deployed'), true);
  assert.equal(lifecycleAllows('main-deployed', 'cleaned'), true);
  // 按发布阶段判断后续状态
  assert.equal(lifecycleAllows('ready', 'preview-integrated'), true);
  assert.equal(lifecycleAllows('ready', 'cleaned'), false);
  assert.equal(lifecycleAllows('preview-deployed', 'cleaned'), false);
  // ready 后可直接进入 accepted
  assert.equal(lifecycleAllows('ready', 'accepted'), true);
  assert.equal(lifecycleAllows('preview-deployed', 'main-integrated'), false);
  assert.equal(lifecycleAllows('ready', 'main-integrated'), false);
  // 可恢复：blocked / conflict / failed 回到 running；新提交让 ready 及之后的验收过期
  for (const state of ['blocked', 'conflict', 'failed']) {
    assert.equal(lifecycleAllows(state, 'running'), true, state);
    assert.equal(lifecycleAllows(state, 'ready'), false, state);
    for (const from of ['registered', 'running', 'verifying', 'ready']) assert.equal(lifecycleAllows(from, state), true, `${from} → ${state}`);
  }
  for (const from of ['verifying', 'ready', 'preview-integrated', 'preview-deployed', 'accepted']) assert.equal(lifecycleAllows(from, 'running'), true, from);
  assert.equal(lifecycleAllows('main-integrated', 'running'), false);
  assert.equal(lifecycleAllows('registered', 'cancelled'), true);
  assert.equal(lifecycleAllows('running', 'cancelled'), false);
  // 终态和未知状态（同一状态重试不算迁移）
  for (const state of ['cleaned', 'cancelled']) {
    assert.equal(lifecycleAllows(state, state), true, `${state} → ${state}`);
    for (const to of ['running', 'ready', 'cleaned']) if (to !== state) assert.equal(lifecycleAllows(state, to), false, `${state} → ${to}`);
  }
  assert.equal(lifecycleAllows('ready', 'merged'), false);
  assert.equal(lifecycleAllows('running', 'integrating'), false);
  assert.equal(lifecycleAllows('unknown', 'running'), false);
  assert.equal(lifecycleAllows('ready', 'unknown'), false);
  assert.equal(lifecycleAllows(undefined, undefined), false);
  assert.equal(lifecycleAllows('running', 'running'), true, 're-asserting the same state is not a transition');
});
