import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { start } from '../server.mjs';
import { runCli } from '../cli.mjs';
import { HubHistory } from '../history.mjs';
import { formatMarkerLines } from '../ci-summary.mjs';
import { createSocket } from '../socket.mjs';
import { runWithTrace } from '../trace-context.mjs';
import {
  allocateExecutionTargets,
  planGaDispatches,
  projectGaDispatchUnits,
  GA_MATRIX_LOG_HARVEST_GRACE_MS,
  gaSuiteForItem,
  estimateExecutionDuration,
  classifySelectorsForEstimate,
  isGaDispatchBlockingNewTrigger,
  isGaPreStartCancellation,
  canRequeueGaPreStartCancellation,
  gaRunOccupiesConcurrencyLock,
} from '../dispatch-policy.mjs';
import { viewer } from '../viewer.mjs';
import { runDiagnostics } from '../../scripts/diagnostics.mjs';

const key = (n = 32) => randomBytes(n).toString('hex');
const SHA_A = 'a'.repeat(40);

function unitItem(file, extra = {}) {
  return { branch: 'main', sha: SHA_A, kind: 'game-unit', file, files: [file], seconds: 15, ...extra };
}

async function waitFor(fn, timeoutMs = 12000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 400)}`);
}

function makeTempScope(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ } });
  return dir;
}

function makeGitRepo(dir, files) {
  mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, ...rel.split('/'));
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  git('add', '.');
  git('commit', '-m', 'fixture');
  return git('rev-parse', 'HEAD');
}

test('权重调度纯策略：GA 默认权重 100 占优、prefer 只是倾向非必须、FPS 与固有项恒走物理、无容量/未配置自动兜底', () => {
  const files = Array.from({ length: 40 }, (_, i) => `game-client/tests/unit/home/u${i}.test.ts`);
  const items = [
    ...files.map((f) => unitItem(f)),
    unitItem('game-client/tests/e2e/home/town-performance.spec.ts', { kind: 'game-e2e', file: 'game-client/tests/e2e/home/town-performance.spec.ts', files: ['game-client/tests/e2e/home/town-performance.spec.ts'] }),
    unitItem('game-client/tests/e2e/home/v.spec.ts', { kind: 'game-e2e', file: 'game-client/tests/e2e/home/v.spec.ts', files: ['game-client/tests/e2e/home/v.spec.ts'], visual: { index: 0, count: 2 } }),
    { branch: 'main', sha: SHA_A, kind: 'game-build', file: '@game-build', files: ['@game-build'], seconds: 90 },
  ];
  assert.equal(gaSuiteForItem(items[40], 'xiaowang'), null);
  assert.equal(gaSuiteForItem(items[41], 'xiaowang'), null);
  assert.equal(gaSuiteForItem(items[42], 'xiaowang'), null);

  // 无 prefer：GA 100 vs 物理 15（3*5）→ 40 个可上 GA 项平滑加权分给 GA 35、物理 5
  const base = allocateExecutionTargets({ items, profile: 'xiaowang', gaWeight: 100, physicalWeight: 15, gaAvailable: true });
  assert.equal(base.ga.length + base.physical.length, items.length);
  assert.equal(base.ga.length, 35);
  assert.ok(base.physical.some((it) => it.file.includes('town-performance.spec.ts')), 'FPS 恒在物理池');
  assert.ok(base.physical.some((it) => it.visual), '动态视觉分片在物理池');
  assert.ok(base.physical.some((it) => it.kind === 'game-build'));

  // prefer=ga 提高 GA 占比；prefer=physical 为真物理优先：物理池在线时 GA 可执行项全部排物理池
  const prefGa = allocateExecutionTargets({ items, profile: 'xiaowang', prefer: 'ga', gaWeight: 100, physicalWeight: 15, gaAvailable: true });
  const prefPhys = allocateExecutionTargets({ items, profile: 'xiaowang', prefer: 'physical', gaWeight: 100, physicalWeight: 15, gaAvailable: true });
  assert.equal(prefGa.ga.length, 39);
  assert.equal(prefPhys.ga.length, 0, 'prefer=physical 物理池可用时 GA 分单为 0');
  assert.equal(prefPhys.physical.length, items.length, 'prefer=physical 全部进物理池');
  assert.ok(prefPhys.physical.length > base.physical.length);

  // GA 不可用（无 token 或 weight=0）时，即使 prefer=ga 也全部落物理（优先非必须）
  for (const opt of [{ gaAvailable: false, gaWeight: 100 }, { gaAvailable: true, gaWeight: 0 }]) {
    const off = allocateExecutionTargets({ items, profile: 'xiaowang', prefer: 'ga', physicalWeight: 5, ...opt });
    assert.equal(off.ga.length, 0);
    assert.equal(off.physical.length, items.length);
  }
  // 物理全离线（physicalWeight=0）且 GA 可用时，即便 prefer=physical 也把可上 GA 的单交给 GA（不死等离线池）
  const noPhys = allocateExecutionTargets({ items, profile: 'xiaowang', prefer: 'physical', gaWeight: 100, physicalWeight: 0, gaAvailable: true });
  assert.equal(noPhys.ga.length, 40);
  assert.equal(noPhys.physical.length, 3);

  // FPS 即使在 prefer=ga 且物理池权重为 0 时也绝不派给 GA（无物理在线 → 留物理 pending，不派 GA）
  const fpsOnly = allocateExecutionTargets({ items: [items[40]], profile: 'xiaowang', prefer: 'ga', gaWeight: 100, physicalWeight: 0, gaAvailable: true });
  assert.equal(fpsOnly.ga.length, 0);
  assert.equal(fpsOnly.physical.length, 1);

  // 非 xiaowang profile 不上 GA
  const nodeOnly = allocateExecutionTargets({ items: [{ branch: 'main', sha: SHA_A, kind: 'node', file: 'x.test.mjs', files: ['x.test.mjs'], seconds: 10 }], profile: 'node', prefer: 'ga', gaWeight: 100, physicalWeight: 5, gaAvailable: true });
  assert.equal(nodeOnly.ga.length, 0);
});

test('GA dispatch 分组切块不混 suite、默认 shards 不超文件数且 ≤5（可调 1..20），结果映射为统一单元结构（带硬件/错误、不含连接/URL信息）', () => {
  const items = [
    ...Array.from({ length: 6 }, (_, i) => unitItem(`game-client/tests/unit/a${i}.test.ts`)),
    ...Array.from({ length: 3 }, (_, i) => unitItem(`game-client/tests/e2e/a${i}.spec.ts`, { kind: 'game-e2e', file: `game-client/tests/e2e/a${i}.spec.ts`, files: [`game-client/tests/e2e/a${i}.spec.ts`] })),
  ];
  const plans = planGaDispatches(items, 'xiaowang');
  assert.equal(plans.length, 2);
  for (const p of plans) {
    assert.ok(['game-unit', 'playwright'].includes(p.suite));
    const n = Number(p.shards);
    assert.ok(n >= 1 && n <= 5 && n <= p.files.length);
    assert.ok(!p.filesInput.includes('..'));
  }
  // GA 预算并发收口：同一 suite 同一 sha 合并为一个 run 用 matrix 跑满预算并发；maxParallel 可调（1..20，默认 5）
  const budgetItems = Array.from({ length: 25 }, (_, i) => unitItem(`game-client/tests/unit/b${i}.test.ts`));
  const bDefault = planGaDispatches(budgetItems, 'xiaowang');
  assert.equal(bDefault.length, 1, '25 个同 suite 文件合成 1 个 GA workflow run');
  assert.equal(bDefault[0].shards, '5', '默认预算并发 5：matrix 直接切 5 片跑满');
  const bThree = planGaDispatches(budgetItems, 'xiaowang', { maxParallel: 3 });
  assert.equal(bThree[0].shards, '3');
  assert.equal(planGaDispatches(budgetItems, 'xiaowang', { maxParallel: 12 })[0].shards, '12', 'maxParallel=12 切 12 片');
  assert.equal(planGaDispatches(budgetItems, 'xiaowang', { maxParallel: 20 })[0].shards, '20', 'maxParallel=20 切 20 片');
  assert.equal(planGaDispatches([budgetItems[0]], 'xiaowang', { maxParallel: 5 })[0].shards, '1', '只有 1 个文件时 shards 不超文件数');
  assert.equal(planGaDispatches(budgetItems, 'xiaowang', { maxParallel: 99 })[0].shards, '20', 'maxParallel 硬顶不超过 GA_MAX_PARALLEL_LIMIT(20)');
  const shaB = 'd'.repeat(40);
  const twoSha = planGaDispatches([...budgetItems, ...budgetItems.map((it) => ({ ...it, branch: 'other', sha: shaB }))], 'xiaowang');
  assert.equal(twoSha.length, 2);
  const aliasItems = [...budgetItems.map((it) => ({ ...it, branch: 'feat/a' })), ...budgetItems.map((it) => ({ ...it, branch: 'feat/alias' }))];
  assert.equal(planGaDispatches(aliasItems, 'xiaowang').length, 1, '同 sha 不同分支别名不重复触发 GA');

  const d = {
    id: 'd1', kind: 'game-unit', files: ['game-client/tests/unit/a0.test.ts', 'game-client/tests/unit/a1.test.ts'],
    branch: 'main', sha: SHA_A, state: 'linked', runId: 9001, lastError: null,
  };
  const runEntry = {
    run: { id: 9001, status: 'in_progress', conclusion: null },
    jobs: [
      { id: 501, name: 'game-unit-1-of-2', status: 'completed', conclusion: 'failure', harvested: true, host: { cpuModel: 'AMD EPYC GA', cpus: 4, memTotalMb: 16000, gpu: { model: 'virtual-gpu', kind: 'virtual' } } },
      { id: 502, name: 'game-unit-2-of-2', status: 'in_progress', conclusion: null, harvested: false, host: null },
    ],
  };
  const rows = [
    { runKey: 'ghci:9001:501:game-client/tests/unit/a0.test.ts', file: 'game-client/tests/unit/a0.test.ts', status: 'failed', error: 'boom assert', durationMs: 1200, startedAt: 1000, finishedAt: 2200, totalCount: 5, passedCount: 4, failedCount: 1 },
  ];
  const liveUnits = projectGaDispatchUnits(d, runEntry, rows);
  assert.equal(liveUnits[0].state, 'failed');
  assert.equal(liveUnits[0].error, 'boom assert');
  assert.deepEqual(liveUnits[0].progress, { total: 5, passed: 4, failed: 1, skipped: 0 }, '失败 GA 单元也带测试计数 progress');
  assert.equal(liveUnits[1].state, 'running');
  assert.equal(liveUnits[0].machineId, 'ga-ci');
  assert.equal(liveUnits[0].machineKind, 'ga');
  assert.equal(liveUnits[0].cpuModel, 'AMD EPYC GA');
  assert.equal(liveUnits[0].cpus, 4);
  assert.equal(liveUnits[0].memTotalMb, 16000);
  assert.equal(liveUnits[0].gpuModel, 'virtual-gpu');
  // GA 单元自派发规划起池归属即为 'ga'（未关联 runId 时 machineId 为 null、machineKind 仍为 'ga'），供看板提前标出 GA
  const plannedGaUnits = projectGaDispatchUnits({ ...d, state: 'planned', runId: null }, null, []);
  assert.equal(plannedGaUnits[0].state, 'pending');
  assert.equal(plannedGaUnits[0].machineId, null);
  assert.equal(plannedGaUnits[0].machineKind, 'ga');
  for (const u of liveUnits) {
    assert.ok(!('externalUrl' in u) && !('htmlUrl' in u) && !('runId' in u), 'GA 单元不暴露外部 URL/runId');
  }

  const doneRows = [...rows, { runKey: 'ghci:9001:502:game-client/tests/unit/a1.test.ts', file: 'game-client/tests/unit/a1.test.ts', status: 'passed', error: null, durationMs: 900, startedAt: 1100, finishedAt: 2000, totalCount: 3, passedCount: 3, failedCount: 0 }];
  const doneJobs = runEntry.jobs.map((j) => ({ ...j, status: 'completed', harvested: true, conclusion: j.id === 501 ? 'failure' : 'success' }));
  const doneUnits = projectGaDispatchUnits(d, { run: { ...runEntry.run, status: 'completed', conclusion: 'failure' }, jobs: doneJobs }, doneRows);
  assert.equal(doneUnits[0].state, 'failed');
  assert.equal(doneUnits[1].state, 'passed');
  assert.deepEqual(doneUnits[1].progress, { total: 3, passed: 3, failed: 0, skipped: 0 });

  // prepare 失败导致未执行 → blocked 且错误说明阶段
  const prepFail = projectGaDispatchUnits(
    { ...d, files: ['game-client/tests/unit/a0.test.ts'] },
    { run: { id: 9001, status: 'completed', conclusion: 'failure' }, jobs: [{ id: 1, name: 'prepare', status: 'completed', conclusion: 'failure', harvested: true }, { id: 2, name: 'game-unit', status: 'completed', conclusion: 'skipped', harvested: true }] },
    [],
  );
  assert.equal(prepFail[0].state, 'blocked');
  assert.ok(prepFail[0].error.includes('prepare'));

  // 回归：prepare / game-build 仍 queued 或 in_progress（conclusion === null）时绝不提前判 blocked（否则批次假终态 blocked 后回退 running/passed 并误唤醒长轮询）
  for (const prepStatus of ['queued', 'in_progress']) {
    const prepRunning = projectGaDispatchUnits(
      { ...d, files: ['game-client/tests/unit/a0.test.ts'] },
      {
        run: { id: 9002, status: prepStatus === 'queued' ? 'queued' : 'in_progress', conclusion: null },
        jobs: [
          { id: 21, name: 'prepare', status: prepStatus, conclusion: null, harvested: false },
          { id: 22, name: 'game-unit-1-of-1', status: prepStatus, conclusion: null, harvested: false },
        ],
      },
      [],
    );
    assert.notEqual(prepRunning[0].state, 'blocked', `prepare ${prepStatus} 不得判 blocked`);
    assert.equal(prepRunning[0].error, null);
    assert.equal(prepRunning[0].state, prepStatus === 'queued' ? 'pending' : 'running');
  }
  const buildRunning = projectGaDispatchUnits(
    { ...d, files: ['game-client/tests/unit/a0.test.ts'] },
    {
      run: { id: 9003, status: 'in_progress', conclusion: null },
      jobs: [
        { id: 31, name: 'prepare', status: 'completed', conclusion: 'success', harvested: true },
        { id: 32, name: 'game-build', status: 'in_progress', conclusion: null, harvested: false },
      ],
    },
    [],
  );
  assert.equal(buildRunning[0].state, 'running');

  // GA 终态无结果行 / Job completed_at 缺失时：finishedAt 退回其它 Job completed_at 或 Run updated_at（供已历时 = 结束 − 创建）
  const gaRunEndIso = '2026-12-27T00:10:00.000Z';
  const gaEndFallback = projectGaDispatchUnits(
    { ...d, files: ['game-client/tests/unit/a0.test.ts'] },
    {
      run: { id: 9001, status: 'completed', conclusion: 'failure', updatedAt: gaRunEndIso },
      jobs: [
        { id: 1, name: 'prepare', status: 'completed', conclusion: 'failure', harvested: true, completedAt: '2026-12-27T00:08:00.000Z' },
        { id: 2, name: 'game-unit-1-of-1', status: 'completed', conclusion: 'skipped', harvested: true, completedAt: null },
      ],
    },
    [],
  );
  assert.equal(gaEndFallback[0].state, 'blocked');
  assert.equal(gaEndFallback[0].finishedAt, Date.parse('2026-12-27T00:08:00.000Z'), 'prepare 有 completed_at 时取真实 Job 完成时间');
  const gaCancelUnits = projectGaDispatchUnits(
    { ...d, files: ['game-client/tests/unit/a0.test.ts'] },
    {
      run: { id: 9001, status: 'completed', conclusion: 'cancelled', createdAt: '2026-12-27T00:00:00.000Z', updatedAt: gaRunEndIso },
      jobs: [{ id: 11, name: 'game-unit-1-of-1', status: 'completed', conclusion: 'cancelled', startedAt: '2026-12-27T00:05:00.000Z', completedAt: gaRunEndIso }],
    },
    [],
  );
  assert.equal(gaCancelUnits[0].state, 'cancelled');
  assert.equal(gaCancelUnits[0].finishedAt, Date.parse(gaRunEndIso), 'GA run 开跑后取消 finishedAt 取真实结束时间');
});

test('GA 单元投影：Hub 重启丢失内存 harvested 后，SQLite 已有结果立即落定（批次不再卡在运行中）', () => {
  const files = Array.from({ length: 8 }, (_, i) => `game-client/tests/e2e/r${i}.spec.ts`);
  const dispatch = { id: 'd-ga1', kind: 'game-e2e', files, branch: 'feat/202612-74', sha: SHA_A, state: 'linked', runId: 51946859032, lastError: null };
  const now = Date.now();
  const recentIso = new Date(now - 5000).toISOString();
  // 模拟 Hub 重启后 ghCiReader 从 GitHub 重新拉到 run：所有 job 已 completed，但内存 harvested 全为 false 且无 completedAt/刚过完成时间
  const jobs = [
    { id: 6001, name: 'prepare', status: 'completed', conclusion: 'success', harvested: false },
    { id: 6002, name: 'game-build', status: 'completed', conclusion: 'success', harvested: false },
    ...Array.from({ length: 5 }, (_, i) => ({
      id: 6010 + i, name: `playwright-${i + 1}-of-5`, status: 'completed',
      conclusion: i < 2 ? 'failure' : 'success', harvested: false, completedAt: recentIso,
    })),
  ];
  const runRows = files.map((file, i) => ({
    runKey: `ghci:51946859032:${6010 + (i % 5)}:${file}`,
    file, status: i < 5 ? 'passed' : 'failed',
    error: i < 5 ? null : `AssertionError r${i}`,
    durationMs: 50_000 + i * 1000, startedAt: now - 200_000, finishedAt: now - 150_000,
    totalCount: 3, passedCount: i < 5 ? 3 : 2, failedCount: i < 5 ? 0 : 1,
  }));
  const units = projectGaDispatchUnits(dispatch, { run: { id: 51946859032, status: 'completed', conclusion: 'failure' }, jobs }, runRows);
  const counts = { passed: 0, failed: 0, running: 0, pending: 0 };
  for (const u of units) counts[u.state] = (counts[u.state] || 0) + 1;
  assert.deepEqual(counts, { passed: 5, failed: 3, running: 0, pending: 0 }, '重启后库中 5 通过 3 失败直接落定，无 running 残留');
  for (const u of units.slice(0, 5)) assert.deepEqual(u.progress, { total: 3, passed: 3, failed: 0, skipped: 0 });
  assert.equal(units[5].error, 'AssertionError r5');

  // 矩阵 Job 完成但日志仍在正常回收（宽限内未超 GA_MATRIX_LOG_HARVEST_GRACE_MS）：未落库文件保持 running，绝不提前报 blocked/failed
  const oldIso = new Date(Date.now() - (GA_MATRIX_LOG_HARVEST_GRACE_MS + 20_000)).toISOString();
  const stillHarvestingJobs = jobs.map((j) => (j.name.startsWith('playwright') ? { ...j, completedAt: new Date(Date.now() - 60_000).toISOString() } : j));
  const earlyUnits = projectGaDispatchUnits({ ...dispatch, files: ['game-client/tests/e2e/missing.spec.ts'] }, { run: { id: 51946859032, status: 'completed', conclusion: 'success' }, jobs: stillHarvestingJobs.map((j) => ({ ...j, conclusion: j.name.startsWith('playwright') ? 'success' : j.conclusion })) }, []);
  assert.equal(earlyUnits[0].state, 'running', '完成 60s 但仍在日志回收宽限内时保持 running（防 15 文件提前 blocked 后又翻 passed）');

  // 超过宽限期后无行兜底也必须落定（failedMatrixNames → failed，不永久 running）
  const agedJobs = jobs.map((j) => (j.name.startsWith('playwright') ? { ...j, completedAt: oldIso } : j));
  const agedUnits = projectGaDispatchUnits({ ...dispatch, files: ['game-client/tests/e2e/missing.spec.ts'] }, { run: { id: 51946859032, status: 'completed', conclusion: 'failure' }, jobs: agedJobs }, []);
  assert.equal(agedUnits[0].state, 'failed');
  assert.ok(agedUnits[0].error.includes('GitHub Actions'));

  // run 已取消（测试 job 已开跑后被取消，带 startedAt）且内存 harvested=false 时立即 cancelled
  const cancelledUnits = projectGaDispatchUnits({ ...dispatch, files: [files[7]] }, { run: { id: 51946859032, status: 'completed', conclusion: 'cancelled' }, jobs: jobs.map((j) => ({ ...j, ...(j.name.startsWith('playwright') ? { startedAt: recentIso } : {}), conclusion: 'cancelled', harvested: false })) }, []);
  assert.equal(cancelledUnits[0].state, 'cancelled');

  // run 仍在执行但某文件结果已入库：该文件提前显示 passed，未产出的文件仍 running
  const livePartial = projectGaDispatchUnits(dispatch, { run: { id: 51946859032, status: 'in_progress', conclusion: null }, jobs: jobs.map((j) => ({ ...j, status: j.name.startsWith('playwright') ? 'in_progress' : j.status, harvested: false })) }, runRows);
  assert.equal(livePartial[0].state, 'passed', '运行中已落库的通过文件即时显示通过');
  assert.ok(livePartial.slice(5).every((u) => u.state === 'running' || u.state === 'failed'), '未落库文件保持 running，已落库失败文件保持 failed');
});

test('估时模型：基于历史中位数区分本地串行（5 分钟门禁）与 Hub 墙钟（30 分钟确认门禁）', () => {
  const items = classifySelectorsForEstimate('xiaowang', [
    'game-client/tests/unit/home/a.test.ts',
    'game-client/tests/unit/home/b.test.ts',
  ]);
  assert.ok(items.length >= 1, 'classifySelectorsForEstimate 对 xiaowang 正常返回分组项');
  const fileMedians = new Map([
    ['game-client/tests/unit/home/a.test.ts', 200],
    ['game-client/tests/unit/home/b.test.ts', 200],
  ]);
  const r1 = estimateExecutionDuration({
    items, profile: 'xiaowang', gaWeight: 100, physicalWeight: 5, gaAvailable: true, physicalParallelSlots: 1, fileMedians, kindMedians: new Map(),
  });
  assert.equal(r1.estimatedLocalSeconds, 400);
  assert.equal(r1.requiresTestHub, true);
  assert.equal(r1.requiresUserConfirmation, false);

  const ten = classifySelectorsForEstimate('xiaowang', Array.from({ length: 10 }, (_, i) => `game-client/tests/unit/home/s${i}.test.ts`));
  const med10 = new Map(ten.flatMap((it) => it.files.map((f) => [f, 300])));
  const r2 = estimateExecutionDuration({
    items: ten, profile: 'xiaowang', gaWeight: 0, physicalWeight: 5, gaAvailable: false, physicalParallelSlots: 1, fileMedians: med10, kindMedians: new Map(),
  });
  assert.ok(r2.estimatedLocalSeconds >= 3000);
  assert.ok(r2.estimatedHubSeconds >= 3000);
  assert.equal(r2.requiresUserConfirmation, true);
  assert.deepEqual(r2.thresholds, { localMaxSeconds: 300, confirmSeconds: 1800 });
});

test('runGit 底层按进程退出结算：孙进程持有 stdout/stderr 管道不关闭也不会假超时（复现 gj-pc bundle fetch 根因）', async (t) => {
  const dir = makeTempScope(t, 'git-exit-test-');
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const realNode = process.execPath;
  // Windows CreateProcess 不解析 .cmd：直接复制 node.exe 为 git.exe 并以 NODE_OPTIONS --require 注入脚本逻辑
  if (process.platform === 'win32') copyFileSync(realNode, join(binDir, 'git.exe'));
  else symlinkSync(realNode, join(binDir, 'git'));

  const preloadPath = join(dir, 'preload.cjs');
  const pidFile = join(dir, 'grandchildren.pids');
  const callsFile = join(dir, 'calls.log');
  const shaFile = join(dir, 'head.sha');
  writeFileSync(shaFile, SHA_A + '\n', 'utf8');

  writeFileSync(preloadPath, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { spawn } = require('node:child_process');",
    "const isFakeGit = process.platform === 'win32' ? path.basename(process.execPath).toLowerCase() === 'git.exe' : true;",
    "if (process.env.FAKE_GIT_PRELOAD === '1' && isFakeGit) {",
    "  // 派生一个继承 stdout/stderr 管道句柄并存活 10s 的孙进程（git.exe 本身立刻退出）",
    "  const gc = spawn(process.env.FAKE_GIT_REAL_NODE, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit', windowsHide: true, env: { ...process.env, FAKE_GIT_PRELOAD: '0' } });",
    "  fs.appendFileSync(process.env.FAKE_GIT_PIDS, String(gc.pid) + '\\n');",
    "  gc.unref();",
    "  const allArgs = process.argv.slice(1);",
    "  const subIdx = allArgs.findIndex((a) => ['rev-parse', 'ls-tree', 'fetch', 'clone', 'bundle'].includes(a));",
    "  const args = subIdx >= 0 ? allArgs.slice(subIdx) : allArgs;",
    "  fs.appendFileSync(process.env.FAKE_GIT_CALLS, JSON.stringify(args) + '\\n');",
    "  const sha = fs.readFileSync(process.env.FAKE_GIT_SHA_FILE, 'utf8').trim();",
    "  let out = '';",
    "  if (args[0] === 'rev-parse' && args.includes('--git-dir')) out = '.git\\n';",
    "  else if (args[0] === 'rev-parse') out = sha + '\\n';",
    "  else if (args[0] === 'ls-tree') out = JSON.parse(process.env.FAKE_GIT_FILES).join('\\0') + '\\0';",
    "  fs.writeSync(1, out);",
    "  process.exit(0);",
    "}",
  ].join('\n'), 'utf8');

  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const testFile = 'game-client/tests/unit/home/a.test.ts';
  const old = { PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS };
  process.env.PATH = binDir + delimiter + old.PATH;
  process.env.NODE_OPTIONS = `--require=${preloadPath}`;
  Object.assign(process.env, {
    FAKE_GIT_PRELOAD: '1',
    FAKE_GIT_REAL_NODE: realNode,
    FAKE_GIT_PIDS: pidFile,
    FAKE_GIT_CALLS: callsFile,
    FAKE_GIT_SHA_FILE: shaFile,
    FAKE_GIT_FILES: JSON.stringify([testFile]),
  });

  t.after(() => {
    process.env.PATH = old.PATH;
    if (old.NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = old.NODE_OPTIONS;
    for (const k of ['FAKE_GIT_PRELOAD', 'FAKE_GIT_REAL_NODE', 'FAKE_GIT_PIDS', 'FAKE_GIT_CALLS', 'FAKE_GIT_SHA_FILE', 'FAKE_GIT_FILES']) delete process.env[k];
    try {
      const pids = readFileSync(pidFile, 'utf8').split(/\r?\n/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      for (const pid of pids) {
        try {
          if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
          else process.kill(pid, 'SIGKILL');
        } catch { /* already exited */ }
      }
    } catch { /* ignore */ }
  });

  // 真实 plan() 内部会连续调 4 次 runGit（rev-parse --git-dir / rev-parse branch / rev-parse commit / ls-tree），
  // 每次 git 进程退出后 stdout/stderr 管道仍被孙进程占用 10s；若等 'close'/EOF 会 30s 超时，按 'exit' 结算应秒回成功。
  const { plan } = await import('../checkout.mjs');
  const t0 = Date.now();
  const items = await plan({ repos: { r: { path: repoDir, profile: 'xiaowang' } } }, { repo: 'r', branches: ['main'], tests: [testFile] });
  const elapsed = Date.now() - t0;
  assert.equal(items.length, 1);
  assert.equal(items[0].sha, SHA_A);
  assert.equal(items[0].file, testFile);
  const calls = readFileSync(callsFile, 'utf8').trim().split(/\r?\n/);
  assert.ok(calls.length >= 4, `plan 至少完成 4 次 git 调用，实际 ${calls.length}`);
  assert.ok(elapsed < 6000, `孙进程持有管道句柄时 plan 应立即按 exit 结算，实际耗时 ${elapsed}ms`);
});

test('Hub 端到端：统一入口按权重混排 GA 与物理、FPS 必走物理、长轮询新增失败即时唤醒、硬件与 traceId 返回、重跑跨通道归一', async (t) => {
  const baseDir = makeTempScope(t, 'hub-uni-');
  const repoDir = join(baseDir, 'repo');
  const uFiles = Array.from({ length: 8 }, (_, i) => `game-client/tests/unit/home/u${i}.test.ts`);
  const eFiles = ['game-client/tests/e2e/home/e0.spec.ts', 'game-client/tests/e2e/home/e1.spec.ts'];
  const fpsFile = 'game-client/tests/e2e/home/town-performance.spec.ts';
  const fixtures = {};
  for (const f of [...uFiles, ...eFiles, fpsFile]) fixtures[f] = '// test fixture\n';
  makeGitRepo(repoDir, fixtures);

  const adminToken = key(), physToken = key();
  const ghToken = 'ghp_' + key();
  let nextRunId = 91001, nextJobId = 70001;
  const ghRuns = new Map();
  const dispatchInputs = [];
  let completionMode = 'in-progress'; // 'in-progress' | 'fail-one'
  const failTargetFile = uFiles[0];

  const fakeFetch = async (url, opts = {}) => {
    const u = String(url);
    const method = String(opts?.method || 'GET').toUpperCase();
    if (u.includes('/dispatches') && method === 'POST') {
      assert.equal(opts.headers.authorization, `Bearer ${ghToken}`);
      const body = JSON.parse(String(opts.body));
      dispatchInputs.push(body);
      const id = nextRunId++;
      const createdAt = new Date(Date.now() + 50).toISOString();
      const r = { id, run_number: id, run_attempt: 1, status: 'in_progress', conclusion: null, event: 'workflow_dispatch', display_title: 'Tests ' + body.inputs.suite + (body.inputs.tag ? ' [' + body.inputs.tag + ']' : ''), head_branch: body.ref, head_sha: 'c'.repeat(40), created_at: createdAt, updated_at: createdAt, html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/' + id };
      const jobs = [{ id: nextJobId++, run_attempt: 1, name: 'prepare', status: 'completed', conclusion: 'success', started_at: createdAt, completed_at: createdAt, html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/' + id + '/job/1', runner_name: 'gh-prep' }];
      const filesArr = String(body.inputs.files || '').split(/\s+/).filter(Boolean);
      const n = Math.min(Number(body.inputs.shards || '1'), Math.max(1, filesArr.length));
      for (let i = 1; i <= n; i++) {
        const slice = filesArr.filter((_, idx) => idx % n === i - 1);
        jobs.push({ id: nextJobId++, run_attempt: 1, name: `${body.inputs.suite}-${i}-of-${n}`, status: 'queued', conclusion: null, started_at: null, completed_at: null, html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/' + id + '/job/' + i, runner_name: 'gh-runner', _files: slice, _kind: body.inputs.suite === 'playwright' ? 'game-e2e' : body.inputs.suite });
      }
      ghRuns.set(id, { rawRun: r, jobs, suite: body.inputs.suite });
      return new Response(null, { status: 204 });
    }

    if (u.includes('/actions/jobs/') && u.endsWith('/logs')) {
      const jobId = Number(/\/actions\/jobs\/(\d+)\/logs/.exec(u)[1]);
      const host = { cpuModel: 'FAKE GA CPU 9000', cpus: 4, memTotalMb: 16384, platform: 'linux', gpu: { model: 'none', kind: 'virtual' } };
      for (const bucket of ghRuns.values()) {
        const j = bucket.jobs.find((x) => x.id === jobId);
        if (!j) continue;
        if (j.name === 'prepare') return new Response(formatMarkerLines('HOST', host) + '\n', { status: 200 });
        const items = (j._files || []).map((file) => {
          const isFail = completionMode === 'fail-one' && file === failTargetFile;
          return {
            file, kind: j._kind, status: isFail ? 'failed' : 'passed',
            totalCount: 3, passedCount: isFail ? 2 : 3, failedCount: isFail ? 1 : 0,
            durationMs: 1000, error: isFail ? 'ga-assert-boom-77' : null,
          };
        });
        const summary = { v: 1, suite: bucket.suite, kind: j._kind, durationMs: 1200, host, items };
        return new Response(formatMarkerLines('HOST', host) + '\n' + formatMarkerLines('RESULT', summary) + '\n', { status: 200 });
      }
      return new Response('', { status: 404 });
    }

    const jobsMatch = /\/actions\/runs\/(\d+)\/jobs/.exec(u);
    if (jobsMatch) {
      const bucket = ghRuns.get(Number(jobsMatch[1]));
      const done = completionMode !== 'in-progress';
      const jobs = (bucket?.jobs ?? []).map((j) => {
        if (j.name === 'prepare') return j;
        return {
          ...j,
          status: done ? 'completed' : 'in_progress',
          conclusion: done ? (completionMode === 'fail-one' && (j._files || []).includes(failTargetFile) ? 'failure' : 'success') : null,
          started_at: j.started_at || new Date().toISOString(),
          completed_at: done ? new Date().toISOString() : null,
        };
      });
      return new Response(JSON.stringify({ jobs }), { status: 200 });
    }

    const singleRunMatch = /\/actions\/runs\/(\d+)$/.exec(u);
    if (singleRunMatch) {
      const bucket = ghRuns.get(Number(singleRunMatch[1]));
      return new Response(JSON.stringify(bucket.rawRun), { status: 200 });
    }

    if (u.includes('/actions/workflows/') && u.includes('/runs')) {
      const done = completionMode !== 'in-progress';
      const workflowRuns = [...ghRuns.values()].map((b) => {
        if (done) { b.rawRun.status = 'completed'; b.rawRun.conclusion = completionMode === 'fail-one' ? 'failure' : 'success'; }
        return b.rawRun;
      }).reverse();
      return new Response(JSON.stringify({ workflow_runs: workflowRuns }), { status: 200 });
    }
    return new Response(JSON.stringify({ workflow_runs: [], jobs: [] }), { status: 200 });
  };

  const preparedShas = [];
  const gaWorkspaceSync = {
    ensureReady: async ({ sha }) => { preparedShas.push(sha); return { checkoutRef: 'dispatch/' + sha, packHash: 'a'.repeat(64), asset: 'audio-pack.tar.gz' }; },
    maybeScheduleCleanup() {},
  };
  const svc = await start({
    dir: join(baseDir, 'hub'), port: 0, adminToken,
    agents: { 'pc-1': physToken },
    repos: { xiaowang: { path: repoDir, profile: 'xiaowang' } },
    github: { owner: 'RockyLOMO', repo: 'edge-node-kit', workflowId: 'test.yml', ref: 'main', weight: 100, token: ghToken, apiBase: 'https://api.github.test' },
  }, { fetchImpl: fakeFetch, gaWorkspaceSync, tickMs: 60, runsTtlMs: 80, idleTtlMs: 80 });
  t.after(async () => { await svc.close(); });

  const base = `http://127.0.0.1:${svc.server.address().port}`;
  const api = async (method, path, body, token = adminToken) => {
    const r = await fetch(base + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20000),
    });
    return { status: r.status, json: await r.json(), headers: r.headers };
  };

  // 外部直触 GA 路由与旧状态接口全部 404，不暴露触发 GA 的入口
  assert.equal((await api('POST', '/v1/gh-ci/runs', { suite: 'unit' })).status, 404);
  assert.equal((await api('GET', '/v1/gh-ci/status')).status, 404);
  assert.equal((await api('GET', '/v1/gh-dispatch/status')).status, 404);

  // 入参只收 prefer 倾向，拒绝 cloudEligible / requireLabels / 非法 prefer
  assert.equal((await api('POST', '/v1/jobs', { repo: 'xiaowang', branches: ['main'], tests: [uFiles[0]], cloudEligible: true })).status, 400);
  assert.equal((await api('POST', '/v1/jobs', { repo: 'xiaowang', branches: ['main'], tests: [uFiles[0]], requireLabels: ['x'] })).status, 400);
  assert.equal((await api('POST', '/v1/jobs', { repo: 'xiaowang', branches: ['main'], tests: [uFiles[0]], prefer: 'must-ga' })).status, 400);

  // 物理节点上线（独显），在线权重默认 5 vs GA 100
  const sock = createSocket({ baseUrl: base, token: physToken });
  t.after(() => sock.close());
  const sid = randomUUID();
  await sock.call('health', { sessionId: sid, cpuPercent: 5, cpus: 8, busy: false, gpu: { model: 'RTX-TEST', kind: 'discrete' } });

  const allTests = [...uFiles, ...eFiles, fpsFile];
  const sub = await api('POST', '/v1/jobs', { repo: 'xiaowang', branches: ['main'], tests: allTests });
  assert.equal(sub.status, 200, JSON.stringify(sub.json).slice(0, 400));
  assert.ok(sub.headers.get('x-b3-traceid'), 'HTTP 响应带 x-b3-traceid 头');
  const jobId = sub.json.id;
  assert.ok(!('ga' in sub.json) && !('dispatches' in sub.json), '批次摘要对外不暴露 GA 内部结构');

  // 等 Hub 后台自动触发 GA 并完成 run 关联
  await waitFor(async () => {
    const s = (await api('GET', `/v1/jobs/${jobId}`)).json;
    return s.units.some((u) => u.machineKind === 'ga' && u.machineId === 'ga-ci') && s.units.some((u) => u.file === fpsFile && u.machineKind !== 'ga') ? s : null;
  }, 12000, 'GA linked and FPS assigned to physical');
  // 门禁按 concurrency 队列流水触发：首个 run 开跑后才发下一个，两个 GA suite 都会自动发出
  await waitFor(() => (dispatchInputs.some((d) => d.inputs.suite === 'game-unit') && dispatchInputs.some((d) => d.inputs.suite === 'playwright') ? true : null), 12000, 'both game-unit and playwright GA dispatches triggered');

  assert.ok(dispatchInputs.some((d) => d.inputs.suite === 'game-unit'), 'Hub 服务端自动触发了 game-unit GA dispatch');
  assert.ok(dispatchInputs.some((d) => d.inputs.suite === 'playwright'), 'Hub 服务端自动触发了 playwright GA dispatch');
  for (const d of dispatchInputs) {
    assert.ok(!String(d.inputs.files).includes('town-performance'), 'FPS 文件绝不进入 GA dispatch files');
    assert.equal(d.ref, 'main');
    assert.match(d.inputs.checkout_ref, /^dispatch\/[a-f0-9]{40}$/, 'GA Job checkout 走服务端准备的分支快照 dispatch/<sha>');
    assert.match(d.inputs.tag, /^[0-9a-f]{24}$/, '触发带 dispatch id tag 供精确关联');
    assert.ok(preparedShas.includes(d.inputs.checkout_ref.slice('dispatch/'.length)));
  }

  // 挂起长轮询 wait：翻一个 GA 文件为失败时，服务端应立即唤醒（不用定时轮询）
  const curCursor = (await api('GET', `/v1/jobs/${jobId}`)).json.cursor;
  const waitStart = Date.now();
  const waitPromise = fetch(`${base}/v1/jobs/${jobId}/wait?after=${encodeURIComponent(curCursor)}&timeout=20`, {
    headers: { authorization: `Bearer ${adminToken}` }, signal: AbortSignal.timeout(25000),
  }).then(async (r) => ({ ms: Date.now() - waitStart, body: await r.json() }));

  await new Promise((r) => setTimeout(r, 300));
  completionMode = 'fail-one';
  const woke = await waitPromise;
  assert.ok(woke.ms < 8000, `新增失败应通过服务端长轮询立即唤醒，实际 ${woke.ms}ms`);
  const failedGaUnits = woke.body.units.filter((u) => u.state === 'failed' && u.machineKind === 'ga');
  assert.ok(failedGaUnits.length >= 1, 'GA 失败信息映射进统一 state/error');
  assert.ok(failedGaUnits.some((u) => u.file === failTargetFile && u.error.includes('ga-assert-boom-77')), 'GA 失败 error 详情透传');
  assert.equal(failedGaUnits[0].cpuModel, 'FAKE GA CPU 9000', 'GA 单元返回执行硬件信息');
  assert.equal(failedGaUnits[0].cpus, 4);
  assert.equal(failedGaUnits[0].memTotalMb, 16384);

  // 跑完物理侧剩余单元，令批次全部到达终态（unitTrace 通过 ALS + Socket.IO 透传）
  const unitTrace = 'a'.repeat(32);
  for (let i = 0; i < 60; i += 1) {
    const s = (await api('GET', `/v1/jobs/${jobId}`)).json;
    if (['passed', 'failed', 'blocked', 'cancelled'].includes(s.status)) break;
    const st = await sock.call('pull', { sessionId: sid });
    if (st.offer) {
      const g = { sessionId: sid, ledgerUnitId: st.offer.ledgerUnitId, token: st.offer.token, attempt: st.offer.attempt, epoch: st.offer.epoch };
      await runWithTrace(unitTrace, async () => {
        await sock.call('accept', g);
        await sock.call('started', { ...g, pid: 1234 });
        await sock.call('done', { ...g, result: { code: 0, durationMs: 3000, prepareMs: 500, progress: { total: 2, passed: 2, failed: 0, skipped: 0 } } });
      });
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  const finalSum = (await api('GET', `/v1/jobs/${jobId}`)).json;
  assert.equal(finalSum.status, 'failed', `物理全过 + GA 失败 → 整批 failed，实际 ${finalSum.status}: ${JSON.stringify(finalSum.counts)}`);
  assert.equal(finalSum.units.filter((u) => !['passed', 'failed', 'blocked', 'cancelled'].includes(u.state)).length, 0);
  const fpsDone = finalSum.units.find((u) => u.file === fpsFile);
  assert.equal(fpsDone.state, 'passed');
  assert.equal(fpsDone.machineKind, 'physical');
  assert.equal(fpsDone.traceId, unitTrace, '物理单元透传执行 traceId（与 TestAgent ALS 一致）');
  assert.ok(!JSON.stringify(finalSum).includes(ghToken), '批次摘要绝不包含 GitHub token');
  assert.ok(!JSON.stringify(finalSum).includes('github.com'), '统一状态接口不暴露 GitHub URL');

  // /v1/batches 对已关联 GA run 不重复生成 ghci: 卡，且合并硬件与 ciJobs
  const batches = (await api('GET', '/v1/batches?limit=100')).json;
  const myCards = batches.items.filter((b) => b.id === jobId);
  assert.equal(myCards.length, 1);
  assert.ok(!batches.items.some((b) => String(b.id).startsWith('ghci:')), '已归属统一批次的 run 绝不单独出现 ghci: 卡片');
  assert.ok(myCards[0].ciJobs.length > 0);
  assert.ok(myCards[0].nodes.some((n) => n.machineKind === 'ga' && n.cpuModel === 'FAKE GA CPU 9000'), '统一批次卡含 GA 硬件信息');

  // result / report 可读；retryFailedFrom 重跑 GA 失败项到新批次
  const res = await api('POST', `/v1/jobs/${jobId}/result`, {});
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.json.increments) && res.json.report);
  assert.ok(res.json.report.issues.some((x) => x.files.includes(failTargetFile)));
  const repGet = await api('GET', `/v1/jobs/${jobId}/report`);
  assert.equal(repGet.status, 200);
  assert.equal(repGet.json.final, true);

  const retry = await api('POST', '/v1/jobs', { repo: 'xiaowang', branches: ['main'], retryFailedFrom: jobId, prefer: 'physical' });
  assert.equal(retry.status, 200, JSON.stringify(retry.json).slice(0, 300));
  assert.ok(retry.json.units.some((u) => (u.files ?? [u.file]).includes(failTargetFile)), '重跑批次包含原 GA 失败文件');

  // CLI 轻量封装（estimate 走统一预估接口）
  const cfgPath = join(baseDir, 'cli.json');
  writeFileSync(cfgPath, JSON.stringify({ url: base, adminToken }), 'utf8');
  let out = '';
  const cliCode = await runCli(['estimate', '--repo', 'xiaowang', '--test', uFiles[0], '--test', uFiles[1]], {
    env: { ...process.env, TESTHUB_CONFIG: cfgPath },
    stdout: (s) => { out += s; },
    stderr: (s) => { out += s; },
  });
  assert.equal(cliCode, 0, out);
  const estOut = JSON.parse(out.trim());
  assert.equal(typeof estOut.estimatedLocalSeconds, 'number');
  assert.equal(typeof estOut.estimatedHubSeconds, 'number');
  assert.equal(typeof estOut.requiresTestHub, 'boolean');
  assert.equal(typeof estOut.requiresUserConfirmation, 'boolean');
});

test('POST /v1/estimates 用 Hub 历史样本预估（>5min 标 requiresTestHub、>30min 标 requiresUserConfirmation）且只读不建批', async (t) => {
  const baseDir = makeTempScope(t, 'est-api-');
  const repoDir = join(baseDir, 'repo');
  const slow = Array.from({ length: 8 }, (_, i) => `game-client/tests/unit/home/slow${i}.test.ts`);
  makeGitRepo(repoDir, Object.fromEntries(slow.map((f) => [f, '// slow test\n'])));

  const hubDir = join(baseDir, 'hub');
  mkdirSync(hubDir, { recursive: true });
  const hist = new HubHistory({ dir: hubDir, ledger: { state: {}, closeRequest() {} } });
  const now = Date.now();
  const rows = [];
  slow.forEach((f, idx) => {
    for (let k = 0; k < 5; k += 1) {
      rows.push({
        runKey: `seed:${f}:${k}`, unitId: `u-${idx}-${k}`, jobId: 'seed-job', attempt: 1, machineId: 'pc-hist', machineKind: 'physical',
        status: 'passed', kind: 'game-unit', file: f, files: [f], branch: 'main', sha: SHA_A,
        startedAt: now - 3600_000 + k, finishedAt: now - 3600_000 + k + 1, durationMs: 240_000, totalCount: 10, passedCount: 10, failedCount: 0,
      });
    }
  });
  hist.recordUnitRuns(rows);
  hist.close();

  const adminToken = key();
  const svc = await start({
    dir: hubDir, port: 0, adminToken,
    agents: {},
    repos: { xiaowang: { path: repoDir, profile: 'xiaowang' } },
    github: { weight: 0, token: '' },
  });
  t.after(async () => { await svc.close(); });
  const base = `http://127.0.0.1:${svc.server.address().port}`;
  const post = (body) => fetch(base + '/v1/estimates', { method: 'POST', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  const r1 = await (await post({ repo: 'xiaowang', tests: [slow[0]] })).json();
  assert.equal(r1.sampledFiles, 1);
  assert.ok(Math.abs(r1.estimatedLocalSeconds - 240) < 2, '文件级历史中位数应约为 240s，实际 ' + r1.estimatedLocalSeconds);
  assert.equal(r1.requiresTestHub, false);

  const r2 = await (await post({ repo: 'xiaowang', tests: [slow[0], slow[1]] })).json();
  assert.ok(r2.estimatedLocalSeconds >= 470);
  assert.equal(r2.requiresTestHub, true);
  assert.equal(r2.requiresUserConfirmation, false);

  const r3 = await (await post({ repo: 'xiaowang', tests: slow })).json();
  assert.equal(r3.requiresUserConfirmation, true, '8*240s=1920s 超过 30 分钟确认线');
  assert.deepEqual(r3.thresholds, { localMaxSeconds: 300, confirmSeconds: 1800 });

  const jobs = await (await fetch(base + '/v1/jobs', { headers: { authorization: `Bearer ${adminToken}` } })).json();
  assert.equal(jobs.length, 0);

  assert.equal((await fetch(base + '/v1/estimates', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await post({ repo: 'xiaowang', tests: [slow[0]], prefer: 'x' })).status, 400);
  assert.equal((await post({ repo: 'xiaowang', tests: [] })).status, 400);
});

test('TraceId + 错误日志自动上报（Agent/看板同源 JSONL，仅保留 24h）复用 game diagnostics.mjs 一条命令查询', async (t) => {
  const baseDir = makeTempScope(t, 'err-log-');
  const repoDir = join(baseDir, 'repo');
  makeGitRepo(repoDir, { 'a.test.mjs': 'import test from "node:test"; test("ok",()=>{});\n' });
  const hubDir = join(baseDir, 'hub');
  mkdirSync(join(hubDir, 'logs'), { recursive: true });

  // 超过 24h 的旧日志文件：第一次写入日志时会按小时窗口清理
  const oldHourDate = new Date(Date.now() - 30 * 3600_000);
  const oldHourKey = oldHourDate.toISOString().slice(0, 13).replace('T', '-');
  const oldFile = join(hubDir, 'logs', `testhub-error-${oldHourKey}.jsonl`);
  writeFileSync(oldFile, JSON.stringify({ time: oldHourDate.toISOString(), event: 'testhub_error', msg: 'old' }) + '\n', 'utf8');
  assert.ok(existsSync(oldFile));

  const adminToken = key(), agentToken = key();
  const svc = await start({
    dir: hubDir, port: 0, adminToken, agents: { 'pc-err': agentToken },
    repos: { repo: { path: repoDir, profile: 'node' } },
  });
  t.after(async () => { await svc.close(); });
  const base = `http://127.0.0.1:${svc.server.address().port}`;

  const agentTid = randomBytes(16).toString('hex');
  const webTid = randomBytes(16).toString('hex');

  assert.equal((await fetch(base + '/v1/agent/error-log', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).status, 401);
  const agR = await fetch(base + '/v1/agent/error-log', {
    method: 'POST',
    headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json', 'x-b3-traceid': agentTid },
    body: JSON.stringify({ entries: [{ traceId: agentTid, stage: 'prepare', machineId: 'spoof-other', code: 'ETIMEDOUT', err: { message: 'git fetch failed: timed out after 120000ms', stack: 'Error at checkout.mjs:400:5' } }] }),
  });
  assert.equal(agR.status, 200);
  assert.equal(agR.headers.get('x-b3-traceid'), agentTid);
  assert.equal(existsSync(oldFile), false, '超过 24h 的错误日志文件在写入时被自动清理');

  const webR = await fetch(base + '/v1/error-logs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ entries: [{ kind: 'error', traceId: webTid, message: 'TypeError: cannot read x at https://ci.example.invalid/x?secret=1', stack: 'Error at dashboard.js:10:5', frames: [{ file: 'dashboard.js', line: 10, column: 5 }] }] }),
  });
  assert.equal(webR.status, 200);
  assert.equal((await fetch(base + '/v1/error-logs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entries: [] }) })).status, 400);

  // 用 game 同款 scripts/diagnostics.mjs 按 traceId 直接查出（零重复查询器）
  for (const tid of [agentTid, webTid]) {
    const res = await runDiagnostics({ file: join(hubDir, 'logs'), since: 24, sinceHours: 24, event: '', release: '', scene: '', traceId: tid, fingerprint: '', json: true }, { nowMs: Date.now() });
    assert.ok(res.groups.some((g) => g.traceId === tid && g.event === 'server_error'), `diagnostics --trace-id 能查到 TestHub 错误日志 ${tid}: ${JSON.stringify(res).slice(0, 300)}`);
  }

  const filesText = readdirSync(join(hubDir, 'logs')).map((f) => readFileSync(join(hubDir, 'logs', f), 'utf8')).join('\n');
  assert.ok(!filesText.includes('spoof-other'), 'Agent 伪造的 machineId 被 Hub 用鉴权身份覆盖');
  assert.ok(!filesText.includes('secret=1'), 'URL query 被清洗不写入日志');
  assert.ok(filesText.includes('pc-err'), '写入真实 machineId');
});

test('本地 viewer 与 Hub 看板：错误上报无需 admin token、GA 设置写仍需 Bearer、补 /api/batches 代理、AnZhi 仅作纯展示字段', async (t) => {
  const baseDir = makeTempScope(t, 'viewer-err-');
  const repoDir = join(baseDir, 'repo');
  makeGitRepo(repoDir, { 'a.test.mjs': 'x\n' });
  const adminToken = key();
  const hubDir = join(baseDir, 'hub');
  mkdirSync(hubDir, { recursive: true });
  const { createHash } = await import('node:crypto');
  const viewerBasic = 'Basic ' + Buffer.from('viewer:viewer-pass').toString('base64');
  writeFileSync(join(hubDir, 'viewer.sha256'), createHash('sha256').update(viewerBasic).digest('hex'), 'utf8');

  const svc = await start({
    dir: hubDir, port: 0, adminToken, agents: {},
    repos: { repo: { path: repoDir, profile: 'node' } },
  });
  t.after(async () => { await svc.close(); });
  const base = `http://127.0.0.1:${svc.server.address().port}`;

  const local = viewer({ base, token: adminToken });
  await new Promise((r) => local.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => local.close(r)));
  const localBase = `http://127.0.0.1:${local.address().port}`;

  const rWeb = await fetch(localBase + '/v1/error-logs', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: localBase },
    body: JSON.stringify({ entries: [{ kind: 'error', message: 'local viewer web error' }] }),
  });
  assert.equal(rWeb.status, 200);

  assert.equal((await fetch(localBase + '/v1/ga-config', { method: 'POST', headers: { 'content-type': 'application/json', origin: localBase }, body: '{"weight":5}' })).status, 401);
  // 已删除的 gh-ci/runs 不再在 viewer 白名单中（405，且不会转发到 Hub）
  assert.equal((await fetch(localBase + '/v1/gh-ci/runs', { method: 'POST', headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json', origin: localBase }, body: '{}' })).status, 405);
  // viewer 新增的 /api/batches 代理
  const bRes = await fetch(localBase + '/api/batches?limit=5');
  assert.equal(bRes.status, 200);
  assert.ok(Array.isArray((await bRes.json()).items));

  const js = await (await fetch(localBase + '/client-error-core.mjs')).text();
  assert.ok(js.includes('export function extractStackFrames') && js.includes('export function createClientErrorLimiter'));

  // Hub 直接提供的 /api/status（Basic 登录）与静态模块都带 AnZhi 纯展示信息，且不进 nodes
  const hubStatus = await (await fetch(base + '/api/status', { headers: { authorization: viewerBasic } })).json();
  assert.ok(hubStatus.anzhiServer && hubStatus.anzhiServer.displayOnly === true && hubStatus.anzhiServer.label === 'AnZhi Server');
  assert.equal(hubStatus.anzhiServer.diskDrive, 'D:\\');
  assert.ok('diskFreeBytes' in hubStatus.anzhiServer && 'diskTotalBytes' in hubStatus.anzhiServer, 'AnZhi 卡返回 D 盘磁盘字段');
  if (process.platform === 'win32') {
    assert.ok(Number.isFinite(hubStatus.anzhiServer.diskTotalBytes) && hubStatus.anzhiServer.diskTotalBytes > 0, 'Windows 有 D 盘时 diskTotalBytes > 0');
    assert.ok(Number.isFinite(hubStatus.anzhiServer.diskFreeBytes) && hubStatus.anzhiServer.diskFreeBytes >= 0 && hubStatus.anzhiServer.diskFreeBytes <= hubStatus.anzhiServer.diskTotalBytes);
  }
  assert.ok(Array.isArray(hubStatus.nodes) && hubStatus.nodes.every((n) => n.displayOnly !== true));
  assert.equal(hubStatus.github.weight, 100);
  assert.ok(!('githubRuns' in hubStatus));

  const hubJsRes = await fetch(base + '/client-error-core.mjs', { headers: { authorization: viewerBasic } });
  assert.equal(hubJsRes.status, 200);
});

test('submit-plan 合并计划透传可选 prefer，默认行为不变', async () => {
  const { mergeSubmitPlans } = await import('../submit-plan.mjs');
  const plan = { coverage: 'focused', level: 'T1', blocked: [], tests: [{ id: 'game-unit', files: ['game-client/tests/unit/a.test.ts'] }] };
  const id = randomUUID();
  const plain = mergeSubmitPlans({ branch: 'test/a', id, plans: [plan] });
  assert.ok(!plain.cliArgv.includes('--prefer'));
  const withPref = mergeSubmitPlans({ branch: 'test/a', id, plans: [plan], prefer: 'ga' });
  const idx = withPref.cliArgv.indexOf('--prefer');
  assert.ok(idx > 0 && withPref.cliArgv[idx + 1] === 'ga');
});

test('GA concurrency 门禁与 pre-start 取消重排：纯函数与投影状态', () => {
  const pendingEntry = { run: { id: 1, status: 'queued', conclusion: null }, jobs: [] };
  const runningEntry = { run: { id: 1, status: 'in_progress', conclusion: null }, jobs: [{ name: 'prepare', status: 'in_progress', conclusion: null }] };
  const doneEntry = { run: { id: 1, status: 'completed', conclusion: 'success' }, jobs: [{ name: 'prepare', status: 'completed', conclusion: 'success' }] };
  assert.equal(gaRunOccupiesConcurrencyLock(pendingEntry), false);
  assert.equal(gaRunOccupiesConcurrencyLock(runningEntry), true);
  assert.equal(gaRunOccupiesConcurrencyLock(doneEntry), true);

  const linked = { id: 'd1', state: 'linked', runId: 1, cancelled: false };
  assert.equal(isGaDispatchBlockingNewTrigger(linked, pendingEntry, 1000), true, '已关联但仍在排队未开跑的 run 阻塞新触发');
  assert.equal(isGaDispatchBlockingNewTrigger(linked, runningEntry, 1000), false, '已在 runner 开跑的 run 不阻塞新触发');
  assert.equal(isGaDispatchBlockingNewTrigger(linked, doneEntry, 1000), false, '已完成的 run 不阻塞新触发');
  assert.equal(isGaDispatchBlockingNewTrigger({ id: 'd2', state: 'dispatched', runId: null, requestedAtMs: 900, cancelled: false }, null, 1000), true, '刚 POST 未关联 runId 的 dispatch 阻塞连发');

  // 0 个 job 的取消（GitHub 顶掉 pending 的典型形态）→ 可重排、投影保持 pending 不判终态
  const d0 = { id: 'd0', kind: 'game-unit', files: ['a.test.ts'], state: 'linked', runId: 99, supersededRetries: 0 };
  assert.equal(isGaPreStartCancellation({ run: { status: 'completed', conclusion: 'cancelled' }, jobs: [] }, d0), true);
  assert.equal(canRequeueGaPreStartCancellation({ run: { status: 'completed', conclusion: 'cancelled' }, jobs: [] }, d0), true);
  assert.equal(projectGaDispatchUnits(d0, { run: { status: 'completed', conclusion: 'cancelled' }, jobs: [] }, [])[0].state, 'pending');
  // 用户主动取消批次 → 绝不重排，直接 cancelled
  const dUserCancel = { ...d0, cancelled: true };
  assert.equal(canRequeueGaPreStartCancellation({ run: { status: 'completed', conclusion: 'cancelled' }, jobs: [] }, dUserCancel), false);
  assert.equal(projectGaDispatchUnits(dUserCancel, { run: { status: 'completed', conclusion: 'cancelled' }, jobs: [] }, [])[0].state, 'cancelled');
  // 重排次数耗尽 → 落终态 cancelled，绝不永久 pending
  const dExhausted = { ...d0, supersededRetries: 2 };
  assert.equal(canRequeueGaPreStartCancellation({ run: { status: 'completed', conclusion: 'cancelled' }, jobs: [] }, dExhausted), false);
  assert.equal(projectGaDispatchUnits(dExhausted, { run: { status: 'completed', conclusion: 'cancelled' }, jobs: [] }, [])[0].state, 'cancelled');
});

test('Hub GA 泵循环：不顶掉 concurrency 组排队中的 dispatch，且被外部顶掉的未开跑 run 自动重排到通过', { timeout: 120_000 }, async (t) => {
  const baseDir = makeTempScope(t, 'hub-ga-gate-');
  const repoDir = join(baseDir, 'repo');
  const uFiles = ['game-client/tests/unit/home/g0.test.ts', 'game-client/tests/unit/home/g1.test.ts'];
  const eFiles = ['game-client/tests/e2e/home/ge0.spec.ts', 'game-client/tests/e2e/home/ge1.spec.ts'];
  const sFiles = ['game-server/tests/save/gs0.test.ts'];
  makeGitRepo(repoDir, Object.fromEntries([...uFiles, ...eFiles, ...sFiles].map((f) => [f, '// fixture\n'])));

  const adminToken = key(), ghToken = 'ghp_' + key();
  let nextRunId = 92001, nextJobId = 80001;
  const ghRuns = new Map();
  const dispatchInputs = [];
  let githubSupersessions = 0;
  let pendingHolder = null; // 当前在 concurrency 组 pending 排队的 runId
  let runningHolder = null; // 当前在 concurrency 组持有锁的 runId

  const buildMatrixJobs = (bucket) => {
    const filesArr = bucket.files.slice();
    const n = Math.min(Number(bucket.shards) || 1, Math.max(1, filesArr.length));
    const jobs = [{ id: nextJobId++, run_attempt: 1, name: 'prepare', status: 'in_progress', conclusion: null, started_at: new Date().toISOString(), completed_at: null, html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/' + bucket.id + '/job/p', runner_name: 'gh' }];
    for (let i = 1; i <= n; i++) {
      jobs.push({ id: nextJobId++, run_attempt: 1, name: `${bucket.suite}-${i}-of-${n}`, status: 'queued', conclusion: null, started_at: null, completed_at: null, html_url: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/' + bucket.id + '/job/' + i, runner_name: 'gh', _files: filesArr.filter((_, idx) => idx % n === i - 1), _kind: bucket.suite === 'playwright' ? 'game-e2e' : bucket.suite });
    }
    return jobs;
  };
  const promotePending = () => {
    if (pendingHolder && ghRuns.get(pendingHolder)?.rawRun.conclusion !== 'cancelled') {
      const b = ghRuns.get(pendingHolder);
      b.rawRun.status = 'in_progress';
      b.rawRun.conclusion = null;
      b.jobs = buildMatrixJobs(b);
      runningHolder = pendingHolder;
      pendingHolder = null;
    }
  };
  const completeRun = (id) => {
    const b = ghRuns.get(id);
    if (!b || b.rawRun.conclusion === 'cancelled') return;
    b.rawRun.status = 'completed';
    b.rawRun.conclusion = 'success';
    if (!b.jobs.length) b.jobs = buildMatrixJobs(b);
    for (const j of b.jobs) {
      j.status = 'completed';
      j.conclusion = 'success';
      j.started_at = j.started_at || new Date().toISOString();
      j.completed_at = new Date().toISOString();
    }
    if (runningHolder === id) runningHolder = null;
    if (pendingHolder === id) pendingHolder = null;
  };
  const completeAll = () => { for (const id of [...ghRuns.keys()]) completeRun(id); };

  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    const method = String(opts?.method || 'GET').toUpperCase();
    if (u.includes('/dispatches') && method === 'POST') {
      const body = JSON.parse(String(opts.body));
      dispatchInputs.push(body);
      // 真实 GitHub concurrency.group 行为：只要组里已有未开跑的 pending run，新 run 进入就把旧 pending 取消
      if (pendingHolder !== null && ghRuns.get(pendingHolder)?.rawRun.conclusion !== 'cancelled') {
        const old = ghRuns.get(pendingHolder);
        old.rawRun.status = 'completed';
        old.rawRun.conclusion = 'cancelled';
        old.jobs = [];
        githubSupersessions += 1;
      }
      const id = nextRunId++;
      const nowIso = new Date().toISOString();
      const r = { id, run_number: id, run_attempt: 1, status: 'pending', conclusion: null, event: 'workflow_dispatch', display_title: 'Tests ' + body.inputs.suite + (body.inputs.tag ? ' [' + body.inputs.tag + ']' : ''), head_branch: body.ref, head_sha: 'c'.repeat(40), created_at: nowIso, updated_at: nowIso };
      const files = String(body.inputs.files || '').split(/\s+/).filter(Boolean);
      ghRuns.set(id, { rawRun: r, jobs: [], suite: body.inputs.suite, files, shards: body.inputs.shards });
      pendingHolder = id;
      // GitHub 若组内当前无 running，新 pending 会立刻拿到锁开跑；这里保留手动 promote 便于确定性地验证门禁窗口
      if (runningHolder === null) promotePending();
      return new Response(null, { status: 204 });
    }
    if (u.includes('/actions/jobs/') && u.endsWith('/logs')) {
      const jobId = Number(/\/actions\/jobs\/(\d+)\/logs/.exec(u)[1]);
      for (const bucket of ghRuns.values()) {
        const j = bucket.jobs.find((x) => x.id === jobId);
        if (!j || j.name === 'prepare') continue;
        const items = (j._files || []).map((file) => ({ file, kind: j._kind, status: 'passed', totalCount: 2, passedCount: 2, failedCount: 0, durationMs: 1000, error: null }));
        const summary = { v: 1, suite: bucket.suite, kind: bucket.suite === 'playwright' ? 'game-e2e' : bucket.suite, durationMs: 1200, items };
        return new Response(formatMarkerLines('RESULT', summary) + '\n', { status: 200 });
      }
      return new Response('', { status: 404 });
    }
    const jobsMatch = /\/actions\/runs\/(\d+)\/jobs/.exec(u);
    if (jobsMatch) {
      const bucket = ghRuns.get(Number(jobsMatch[1]));
      return new Response(JSON.stringify({ jobs: bucket?.jobs ?? [] }), { status: 200 });
    }
    const singleRunMatch = /\/actions\/runs\/(\d+)$/.exec(u);
    if (singleRunMatch) {
      const bucket = ghRuns.get(Number(singleRunMatch[1]));
      return new Response(JSON.stringify(bucket?.rawRun ?? {}), { status: bucket ? 200 : 404 });
    }
    if (u.includes('/actions/workflows/') && u.includes('/runs')) {
      return new Response(JSON.stringify({ workflow_runs: [...ghRuns.values()].map((b) => b.rawRun).reverse() }), { status: 200 });
    }
    return new Response(JSON.stringify({ workflow_runs: [], jobs: [] }), { status: 200 });
  };

  const gaWorkspaceSync = {
    ensureReady: async ({ sha }) => ({ checkoutRef: 'dispatch/' + sha, packHash: 'a'.repeat(64), asset: 'audio-pack.tar.gz' }),
    maybeScheduleCleanup() {},
  };
  const svc = await start({
    dir: join(baseDir, 'hub'), port: 0, adminToken,
    agents: {},
    repos: { xiaowang: { path: repoDir, profile: 'xiaowang' } },
    github: { owner: 'RockyLOMO', repo: 'edge-node-kit', workflowId: 'test.yml', ref: 'main', weight: 100, token: ghToken, apiBase: 'https://api.github.test' },
  }, { fetchImpl, gaWorkspaceSync, tickMs: 60, runsTtlMs: 50, idleTtlMs: 50 });
  t.after(async () => { await svc.close(); });

  const base = `http://127.0.0.1:${svc.server.address().port}`;
  const api = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${adminToken}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20000) });
    return { status: r.status, json: await r.json() };
  };

  const sub = await api('POST', '/v1/jobs', { repo: 'xiaowang', branches: ['main'], tests: [...uFiles, ...eFiles, ...sFiles], prefer: 'ga' });
  assert.equal(sub.status, 200, JSON.stringify(sub.json).slice(0, 300));
  const jobId = sub.json.id;

  // 统一摘要透出 prefer；GA 派生单元自创建起 machineKind='ga'（未关联 runId 时 machineId=null，绝不混物理机 id）；
  // /v1/batches 的 machineKind 过滤与实际池标签一致（混合批次在 physical 与 ga 筛选下都命中）。
  const sumEarly = (await api('GET', `/v1/jobs/${jobId}`)).json;
  assert.equal(sumEarly.prefer, 'ga');
  const gaUnitsEarly = sumEarly.units.filter((u) => u.machineKind === 'ga');
  assert.ok(gaUnitsEarly.length > 0, 'prefer=ga 批次包含 GA 池单元');
  assert.ok(gaUnitsEarly.every((u) => u.machineId === null || u.machineId === 'ga-ci'), 'GA 池单元 machineId 只会是 null 或 ga-ci');
  const bInGa = (await api('GET', `/v1/batches?machineKind=ga&limit=200`)).json;
  assert.ok(bInGa.items.some((b) => b.id === jobId), '含 GA 单元的统一批次在 machineKind=ga 下可搜到');
  if (sumEarly.units.some((u) => u.machineKind !== 'ga')) {
    const bInPhys = (await api('GET', `/v1/batches?machineKind=physical&limit=200`)).json;
    assert.ok(bInPhys.items.some((b) => b.id === jobId), '同时含物理单元的混合批次在 machineKind=physical 下也可搜到');
  }

  // 1. 共 3 个 suite（game-unit / playwright / server-unit）→ 3 个 GA dispatch。第 1 个自动开跑，第 2 个触发后停在
  //    concurrency pending 排队（jobs 为空）；门禁必须拦住第 3 个触发，绝不把第 2 个顶掉（githubSupersessions 恒 0）。
  await waitFor(() => (dispatchInputs.length >= 2 ? true : null), 30000, '前两个 GA dispatch 依次触发');
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(dispatchInputs.length, 2, '前一个 dispatch 仍在 pending 等锁时不得触发第 3 个');
  assert.equal(githubSupersessions, 0, '门禁保证没有任何排队 run 被新 run 顶掉');
  const pendingIds = [...ghRuns.keys()].filter((id) => ghRuns.get(id).rawRun.status === 'pending' && ghRuns.get(id).rawRun.conclusion !== 'cancelled');
  assert.equal(pendingIds.length, 1, '第 2 个 run 正在 pending 排队中');
  const victimId = pendingIds[0];
  const victimBucket = ghRuns.get(victimId);

  // 2. 模拟外部因素把仍在 pending 的 run 取消（0 个 job，测试未开跑）→ Hub 自动重排；全部跑完后被取消 suite 的文件也全部 passed
  victimBucket.rawRun.status = 'completed';
  victimBucket.rawRun.conclusion = 'cancelled';
  victimBucket.jobs = [];
  if (pendingHolder === victimId) pendingHolder = null;
  await waitFor(() => (dispatchInputs.length >= 3 ? true : null), 30000, '后续/重排的 GA dispatch 继续触发');
  completeAll();
  await waitFor(async () => {
    completeAll();
    const s = (await api('GET', `/v1/jobs/${jobId}`)).json;
    return s.status === 'passed' && s.units.every((u) => u.state === 'passed') ? s : null;
  }, 60000, '含被取消后自动重排套件在内的所有 GA 单元全部 passed');
});

test('Hub GA 泵循环：matrix 部分分片跳过未执行时，内部自动拆出未执行文件补跑，保留已过结果且批次直接到 passed（不产 blocked 终态）', { timeout: 120_000 }, async (t) => {
  const baseDir = makeTempScope(t, 'hub-ga-skip-');
  const repoDir = join(baseDir, 'repo');
  const sFiles = ['game-server/tests/save/gs0.test.ts', 'game-server/tests/save/gs1.test.ts'];
  makeGitRepo(repoDir, Object.fromEntries(sFiles.map((f) => [f, '// fixture\n'])));

  const adminToken = key(), ghToken = 'ghp_' + key();
  let nextRunId = 93001, nextJobId = 81001;
  const ghRuns = new Map();
  const dispatchInputs = [];
  let skipFirstRunGs1 = true;

  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    const method = String(opts?.method || 'GET').toUpperCase();
    if (u.includes('/dispatches') && method === 'POST') {
      const body = JSON.parse(String(opts.body));
      dispatchInputs.push(body);
      const id = nextRunId++;
      const nowIso = new Date().toISOString();
      const files = String(body.inputs.files || '').split(/\s+/).filter(Boolean);
      const r = {
        id, run_number: id, run_attempt: 1, status: 'in_progress', conclusion: null, event: 'workflow_dispatch',
        display_title: 'Tests ' + body.inputs.suite + (body.inputs.tag ? ' [' + body.inputs.tag + ']' : ''),
        head_branch: body.ref, head_sha: 'c'.repeat(40), created_at: nowIso, updated_at: nowIso,
      };
      const jobs = [{ id: nextJobId++, run_attempt: 1, name: 'prepare', status: 'completed', conclusion: 'success', started_at: nowIso, completed_at: nowIso, html_url: `https://github.com/RockyLOMO/edge-node-kit/actions/runs/${id}/job/p`, runner_name: 'gh' }];
      files.forEach((file, idx) => {
        const willSkip = skipFirstRunGs1 && file.endsWith('gs1.test.ts');
        jobs.push({
          id: nextJobId++, run_attempt: 1, name: `server-unit-${idx + 1}-of-${files.length}`,
          status: 'completed', conclusion: willSkip ? 'skipped' : 'success',
          started_at: nowIso,
          // completed_at 往前拨 4 分钟：立即满足 180s 日志回收宽限，测试无需真等 3 分钟
          completed_at: new Date(Date.now() - 240_000).toISOString(),
          html_url: `https://github.com/RockyLOMO/edge-node-kit/actions/runs/${id}/job/${idx + 1}`, runner_name: 'gh',
          _files: willSkip ? [] : [file], _kind: body.inputs.suite,
        });
      });
      r.status = 'completed';
      r.conclusion = 'success';
      r.updated_at = new Date(Date.now() - 240_000).toISOString();
      skipFirstRunGs1 = false;
      ghRuns.set(id, { rawRun: r, jobs, suite: body.inputs.suite, files });
      return new Response(null, { status: 204 });
    }
    if (u.includes('/actions/jobs/') && u.endsWith('/logs')) {
      const jobId = Number(/\/actions\/jobs\/(\d+)\/logs/.exec(u)[1]);
      for (const bucket of ghRuns.values()) {
        const j = bucket.jobs.find((x) => x.id === jobId);
        if (!j || j.name === 'prepare') continue;
        const items = (j._files || []).map((file) => ({ file, kind: j._kind, status: 'passed', totalCount: 2, passedCount: 2, failedCount: 0, durationMs: 1000, error: null }));
        const summary = { v: 1, suite: bucket.suite, kind: bucket.suite, durationMs: 1200, items };
        return new Response(formatMarkerLines('RESULT', summary) + '\n', { status: 200 });
      }
      return new Response('', { status: 404 });
    }
    const jobsMatch = /\/actions\/runs\/(\d+)\/jobs/.exec(u);
    if (jobsMatch) return new Response(JSON.stringify({ jobs: ghRuns.get(Number(jobsMatch[1]))?.jobs ?? [] }), { status: 200 });
    const singleRunMatch = /\/actions\/runs\/(\d+)$/.exec(u);
    if (singleRunMatch) {
      const bucket = ghRuns.get(Number(singleRunMatch[1]));
      return new Response(JSON.stringify(bucket?.rawRun ?? {}), { status: bucket ? 200 : 404 });
    }
    if (u.includes('/actions/workflows/') && u.includes('/runs')) {
      return new Response(JSON.stringify({ workflow_runs: [...ghRuns.values()].map((b) => b.rawRun).reverse() }), { status: 200 });
    }
    return new Response(JSON.stringify({ workflow_runs: [], jobs: [] }), { status: 200 });
  };

  const gaWorkspaceSync = {
    ensureReady: async ({ sha }) => ({ checkoutRef: 'dispatch/' + sha, packHash: 'a'.repeat(64), asset: 'audio-pack.tar.gz' }),
    maybeScheduleCleanup() {},
  };
  const svc = await start({
    dir: join(baseDir, 'hub'), port: 0, adminToken,
    agents: {},
    repos: { xiaowang: { path: repoDir, profile: 'xiaowang' } },
    github: { owner: 'RockyLOMO', repo: 'edge-node-kit', workflowId: 'test.yml', ref: 'main', weight: 100, token: ghToken, apiBase: 'https://api.github.test' },
  }, { fetchImpl, gaWorkspaceSync, tickMs: 60, runsTtlMs: 50, idleTtlMs: 50 });
  t.after(async () => { await svc.close(); });

  const base = `http://127.0.0.1:${svc.server.address().port}`;
  const api = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${adminToken}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(20000) });
    return { status: r.status, json: await r.json() };
  };

  const sub = await api('POST', '/v1/jobs', { repo: 'xiaowang', branches: ['main'], tests: sFiles, prefer: 'ga' });
  assert.equal(sub.status, 200, JSON.stringify(sub.json).slice(0, 300));
  const jobId = sub.json.id;

  const final = await waitFor(async () => {
    const s = (await api('GET', `/v1/jobs/${jobId}`)).json;
    if (['passed', 'failed', 'blocked', 'cancelled'].includes(s.status)) return s;
    assert.notEqual(s.status, 'blocked', '补跑未结束前不应落到 blocked 终态');
    return null;
  }, 60000, '批次最终到达终态');
  assert.equal(final.status, 'passed', `批次应直接到 passed 而不是停在 blocked：${JSON.stringify(final).slice(0, 600)}`);
  assert.equal(final.total, 2, '拆分补跑不重复、不丢失文件总数');
  assert.ok(final.units.every((u) => u.state === 'passed'), '两个文件最终都是 passed');

  // 第一次 run 跑了 gs0 和 gs1（gs1 被跳过）；第二次 dispatch 只应补跑 gs1，不重跑已过的 gs0
  assert.ok(dispatchInputs.length >= 2, '未执行文件触发了新的 GA dispatch');
  const secondFiles = String(dispatchInputs[1].inputs.files || '').split(/\s+/).filter(Boolean);
  assert.deepEqual(secondFiles, ['game-server/tests/save/gs1.test.ts'], '补跑只包含未执行的 gs1，不重跑已通过的 gs0');
});

test('GA workflow test.yml 模板防串池与防扩范围守卫（显式 files 不匹配不回退全量、E2E 不混进 Vitest、显式 files 按 shards 切片）', () => {
  const localTemplate = new URL('../runner/test.yml', import.meta.url);
  // 私仓源模板在 test-hub/runner/test.yml；公开镜像将其原样写入 .github/workflows/test.yml
  const yml = readFileSync(existsSync(localTemplate) ? localTemplate : new URL('../../.github/workflows/test.yml', import.meta.url), 'utf8');
  assert.ok(yml.includes('game-client/tests/unit/') && yml.includes('game-server/tests/'));
  assert.ok(yml.includes('if (hasExplicitFiles) continue;'), '显式 files 无匹配时跳过而非全量兜底');
  assert.ok(yml.includes('Math.min(pwShardCount, mapped.length)'), '显式 files 支持按 shards 分片');
  assert.ok(yml.includes('max-parallel: 20') && !yml.includes('cancel-in-progress: true'));
  assert.ok(yml.includes('checkout_ref:') && yml.includes('tag:'), 'workflow_dispatch 支持 checkout_ref 与 tag 输入');
  assert.equal((yml.match(/ref: \$\{\{ inputs\.checkout_ref \|\| github\.ref \}\}/g) || []).length, 3, 'prepare/game-build/run 三处 checkout 都使用 checkout_ref');
  assert.ok(yml.includes("format(' [{0}]', inputs.tag)"), 'run-name 带 [tag] 供 Hub 精确关联');
  assert.equal((yml.match(/\"asset\"\[\[:space:\]\]\*/g) || []).length, 2, '两处音频下载均读取 .ci-audio-pack.json 的 asset');
  assert.ok(!yml.includes('example.invalid') && !yml.includes('TESTHUB_TOKEN'));
});

test('shared/gm/client-error-core.mjs 纯模块被 game 客户端与服务端共同复用（单一实现检查）', () => {
  const clientSrc = readFileSync(new URL('../../game-client/src/ui/scene/platform/clientErrors.ts', import.meta.url), 'utf8');
  const serverSrc = readFileSync(new URL('../../game-server/src/gm/clientError.ts', import.meta.url), 'utf8');
  assert.ok(clientSrc.includes('shared/gm/client-error-core.mjs'));
  assert.ok(serverSrc.includes('shared/gm/client-error-core.mjs'));
});
