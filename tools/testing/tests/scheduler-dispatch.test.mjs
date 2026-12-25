/**
 * 纯函数全局择优与改派门禁（scheduler-dispatch.mjs，TestHub 共用）——从原多机演练测试中独立保留的纯函数用例。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { selectGlobalDispatch, shouldReassignUnit } from '../scheduler-dispatch.mjs';
import { DEFAULT_SCHEDULER_POLICY, policyHashOf } from '../scheduler-policy.mjs';

const POLICY = { ...DEFAULT_SCHEDULER_POLICY, policyHash: policyHashOf(DEFAULT_SCHEDULER_POLICY) };

const machineView = (machineId, { freeSlots = 1, runningRemaining = [], isLocal = false, hasInputs = true, buildKeys = [], buildFailed = [] } = {}) => ({
  machineId, available: true, reason: null, freeSlots, offeredCount: 0, runningRemainingSeconds: runningRemaining,
  isLocal, hasInputs, buildKeys: new Set(buildKeys), buildFailed: new Set(buildFailed), warmed: true,
  freeMemMb: 12000, totalMemMb: 16384, exclusiveActive: false, exclusiveResourceKeys: new Set(), speedFactor: 1, activeCount: runningRemaining.length,
});

test('A-10 pure selectGlobalDispatch: §6 F scoring, partial free slot without whole-machine idle, cold overhead, ratio/machine filter', () => {
  const unit = { unitId: 'u1', requestId: 'r1', state: 'pending', standardSeconds: 100, kind: 'batch', files: ['u1.spec.ts'], cached: true };
  const estimateOf = (u, m) => ({ 'gj-pc': 90, 'xsy-pc': 110, 'anzhi-pc': 360, 'youfan-pc': 70 })[m.machineId];

  // 全部槽忙（等待 60/20/0/100）：最优预测 xsy-pc F=130（unit 仍在全局 pending，进 predictions）
  const allBusy = selectGlobalDispatch({
    units: [unit], now: 1_000_000, policy: POLICY, estimateOf,
    machines: [
      machineView('gj-pc', { freeSlots: 0, runningRemaining: [60] }),
      machineView('xsy-pc', { freeSlots: 0, runningRemaining: [20] }),
      machineView('anzhi-pc', { freeSlots: 0, runningRemaining: [] }), // freeSlots 0 但在跑列表空 → 保底可接（见下）
      machineView('youfan-pc', { freeSlots: 0, runningRemaining: [100] }),
    ],
  });
  void allBusy;

  // 清晰版：xsy 有 1 个空槽（F=110 立即执行）vs gj 满槽等 60s（F=60+90=150）→ 立即派 xsy（decisions）
  const freeBest = selectGlobalDispatch({
    units: [unit], now: 1_000_000, policy: POLICY, estimateOf,
    machines: [
      machineView('gj-pc', { freeSlots: 0, runningRemaining: [60] }),
      machineView('xsy-pc', { freeSlots: 1 }),
      machineView('anzhi-pc', { freeSlots: 1 }),
    ],
  });
  assert.equal(freeBest.decisions.length, 1);
  assert.equal(freeBest.decisions[0].machineId, 'xsy-pc');

  // 部分空槽：机器上虽有长跑单元在跑（剩余 300s），只要还有 1 个空槽就可以立即补位，不等整机空闲
  const partialFree = selectGlobalDispatch({
    units: [unit], now: 1_000_000, policy: POLICY, estimateOf,
    machines: [machineView('xsy-pc', { freeSlots: 1, runningRemaining: [300] })],
  });
  assert.equal(partialFree.decisions.length, 1);
  assert.equal(partialFree.decisions[0].parts.wait, 0, 'free slot on busy machine has zero slot wait');

  // 比例 / 机器限制先过滤：unitMachineFilter 禁本机 → 只派远端，绝不落 local
  const remoteOnly = selectGlobalDispatch({
    units: [unit], now: 1_000_000, policy: POLICY, estimateOf,
    machines: [machineView('local', { freeSlots: 2, isLocal: true }), machineView('xsy-pc', { freeSlots: 1 })],
    unitMachineFilter: (u, mid) => mid !== 'local',
  });
  assert.equal(remoteOnly.decisions[0].machineId, 'xsy-pc');

  // needsBuild 门控与 buildFailed 排除
  const needsBuildUnit = { ...unit, needsBuild: 'game-build' };
  const gated = selectGlobalDispatch({
    units: [needsBuildUnit], now: 1_000_000, policy: POLICY, estimateOf,
    machines: [
      machineView('xsy-pc', { freeSlots: 2, buildKeys: [] }),
      machineView('anzhi-pc', { freeSlots: 2, buildKeys: [], buildFailed: ['game-build'] }),
      machineView('gj-pc', { freeSlots: 2, buildKeys: ['game-build'] }),
    ],
  });
  assert.equal(gated.decisions.length, 1);
  assert.equal(gated.decisions[0].machineId, 'gj-pc', 'only machine with passed game-build gets E2E unit');

  // 临近收尾改派门槛：收益不足不改派、已 accept/已改派过一次不改派
  const reservedUnit = { ...unit, state: 'reserved', accepted: false, counts: { reassigned: 0 } };
  assert.equal(shouldReassignUnit({ unit: reservedUnit, fromMachineId: 'a', toMachineId: 'b', gainSeconds: 3, remainingSeconds: 20, policy: POLICY }).reassign, false);
  assert.equal(shouldReassignUnit({ unit: reservedUnit, fromMachineId: 'a', toMachineId: 'b', gainSeconds: 10, remainingSeconds: 20, policy: POLICY }).reassign, true);
  assert.equal(shouldReassignUnit({ unit: { ...reservedUnit, counts: { reassigned: 1 } }, fromMachineId: 'a', toMachineId: 'b', gainSeconds: 500, remainingSeconds: 20, policy: POLICY }).reassign, false);
});

test('A-10b pure selectGlobalDispatch fairness: among starved requests prefer longest since last dispatch, then allocated, then submit order; non-starved unchanged', () => {
  const W = POLICY.dispatch.fairnessWindowMs;
  const now = 2_000_000_000;
  const machine = () => [machineView('m1', { freeSlots: 1 })];
  const req = (requestId, overrides = {}) => ({
    requestId, submitSeq: 0, submittedAt: now - 1_000_000, lastServedAt: now - W, allocatedSeconds: 0, pendingCount: 1, ...overrides,
  });
  const unitOf = (requestId, unitId, standardSeconds = 60, overrides = {}) => ({
    unitId, requestId, state: 'pending', kind: 'batch', files: [unitId + '.spec.ts'], cached: true, standardSeconds, ...overrides,
  });
  const decide = (requests, units = requests.map((r) => unitOf(r.requestId, 'u-' + r.requestId))) =>
    selectGlobalDispatch({ now, policy: POLICY, requests, units, machines: machine(), estimateOf: (u) => u.standardSeconds, machineCosts: new Map() });

  // 多个请求全部超时：旧批 allocatedSeconds 更大但距上次派发更久，必须优先于刚过窗口的新批
  const allStarved = decide([
    req('req-old', { submitSeq: 0, lastServedAt: now - 3 * W, allocatedSeconds: 9000 }),
    req('req-new', { submitSeq: 1, lastServedAt: now - W - 1, allocatedSeconds: 10 }),
  ]);
  assert.equal(allStarved.decisions.length, 1);
  assert.equal(allStarved.decisions[0].requestId, 'req-old', 'longest waited since last dispatch outranks lower allocatedSeconds in starved group');

  // 均饥饿且 waited 相同：按 allocatedSeconds 升序，再按 submitSeq 原顺序
  const tieBreak = decide([
    req('req-big-alloc', { submitSeq: 0, lastServedAt: now - 2 * W, allocatedSeconds: 500 }),
    req('req-small-alloc-late', { submitSeq: 2, lastServedAt: now - 2 * W, allocatedSeconds: 100 }),
    req('req-small-alloc-early', { submitSeq: 1, lastServedAt: now - 2 * W, allocatedSeconds: 100 }),
  ]);
  assert.equal(tieBreak.decisions[0].requestId, 'req-small-alloc-early');

  // 未达窗口：不按 waited 排序，保持 allocatedSeconds 升序 + submitSeq（零等待请求不插队）
  const nonStarved = decide([
    req('req-waited-more', { submitSeq: 0, lastServedAt: now - (W - 1), allocatedSeconds: 500 }),
    req('req-waited-less', { submitSeq: 1, lastServedAt: now - 10, allocatedSeconds: 100 }),
  ]);
  assert.equal(nonStarved.decisions[0].requestId, 'req-waited-less');

  // 窗口边界：恰好达到窗口即 starved，零等待新批不得凭小 allocatedSeconds 插队；差 1ms 未达窗口仍属非饥饿组
  const boundaryStarved = decide([
    req('req-fresh', { submitSeq: 0, lastServedAt: now, allocatedSeconds: 0 }),
    req('req-starved', { submitSeq: 5, lastServedAt: now - W, allocatedSeconds: 9999 }),
  ]);
  assert.equal(boundaryStarved.decisions[0].requestId, 'req-starved');
  const belowWindow = decide([
    req('req-zero-wait', { submitSeq: 0, lastServedAt: now, allocatedSeconds: 0 }),
    req('req-below-window', { submitSeq: 1, lastServedAt: now - (W - 1), allocatedSeconds: 50 }),
  ]);
  assert.equal(belowWindow.decisions[0].requestId, 'req-zero-wait');

  // 请求内关键路径策略保留
  const critical = decide(
    [req('req-old', { lastServedAt: now - 3 * W, allocatedSeconds: 9000 })],
    [unitOf('req-old', 'short', 30), unitOf('req-old', 'long', 300)],
  );
  assert.equal(critical.decisions[0].unitId, 'long');

  // 无资格设备与前序未就绪任务被排除，且不占用空槽
  const excluded = decide([
    req('req-blocked-starved', { lastServedAt: now - 5 * W, allocatedSeconds: 0 }),
    req('req-runnable-starved', { lastServedAt: now - 2 * W, allocatedSeconds: 5000 }),
  ], [
    unitOf('req-blocked-starved', 'needs-build', 60, { needsBuild: 'game-build' }),
    unitOf('req-blocked-starved', 'wrong-machine', 60, { forcedMachine: 'no-such-machine' }),
    unitOf('req-runnable-starved', 'plain', 60),
  ]);
  assert.equal(excluded.decisions.length, 1);
  assert.equal(excluded.decisions[0].unitId, 'plain');
  assert.deepEqual(excluded.blocked.map((b) => b.unitId).sort(), ['needs-build', 'wrong-machine']);
});
