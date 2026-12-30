// 71 号 T-03 账本与 HTTP 控制端验收：A-03 订阅共享/取消、A-04 代次与持久化接手计数、A-12 失联/授权过期、A-16 混版拒绝。
// 只使用临时目录与 127.0.0.1 随机端口，绝不触碰真实 machineRuntime()。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { SchedulerLedger, acquireCoordinator, classifyUnitResult } from '../scheduler-ledger.mjs';
import { createSchedulerControlServer } from '../scheduler-server.mjs';
import { DEFAULT_SCHEDULER_POLICY, SCHEDULER_ERRORS, policyHashOf } from '../scheduler-policy.mjs';
import { ControlClient } from '../host-runner.mjs';

const POLICY = { ...DEFAULT_SCHEDULER_POLICY, policyHash: policyHashOf(DEFAULT_SCHEDULER_POLICY) };
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

const tempDir = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
};

test('A-04 classifyUnitResult: product never retried cross-machine, infra retried once then blocked, passed-alone ok, cancel respected', () => {
  const u0 = { counts: { infraTakeovers: 0 } };
  assert.equal(classifyUnitResult(u0, { code: 1, failureKind: 'product' }).outcome, 'failed');
  assert.equal(classifyUnitResult(u0, { code: 2, failureKind: 'product' }).outcome, 'failed');
  assert.equal(classifyUnitResult(u0, { code: 1 }).outcome, 'failed', 'code 1 treated as product assertion failure');
  assert.equal(classifyUnitResult(u0, { code: 0, status: 'passed', isolatedRetry: 'passed-alone' }).outcome, 'passed');
  assert.equal(classifyUnitResult(u0, { code: 1, isolatedRetry: 'failed-alone' }).outcome, 'failed');
  assert.equal(classifyUnitResult(u0, { code: 2, failureKind: 'infrastructure' }).outcome, 'requeued');
  assert.equal(classifyUnitResult({ counts: { infraTakeovers: 1 } }, { code: 2, failureKind: 'infrastructure' }).outcome, 'blocked');
  assert.equal(classifyUnitResult(u0, { code: 2 }, { requestCancelled: true }).outcome, 'cancelled');
  assert.equal(classifyUnitResult(u0, { code: 130, failureKind: 'cancelled' }).outcome, 'requeued', 'self-stop code 130 without user cancel is infra');
});

test('A-03 subscription sharing executes unit once and delivers same result to all subscribers; cancel semantics', (t) => {
  const dir = tempDir(t, 'xw-led-a03-');
  const l = new SchedulerLedger({ dir, policy: POLICY }).load();
  const u = { unitId: 'share-1', key: 'game-e2e#b0', phaseId: 'game-e2e', phaseKind: 'e2e', kind: 'batch', files: ['game-client/tests/e2e/s.spec.ts'], category: 'e2e', standardSeconds: 10 };
  l.submitRequest({ request: { requestId: 'r1', runId: 'run1' }, units: [u] });
  l.submitRequest({ request: { requestId: 'r2', runId: 'run2' }, units: [u] });
  // 不同快照 / 机器限制的单元 unitId 不会相同（stableUnitId 由调用方按输入生成），这里模拟同 unitId 不同请求订阅
  assert.deepEqual(l.getUnit('share-1').requests.sort(), ['r1', 'r2']);

  // r1 取消：共享单元仍然为 r2 保留 pending
  l.cancelRequest('r1');
  assert.equal(l.getRequestStatus('r1').status, 'cancelled');
  assert.equal(l.getUnit('share-1').state, 'pending');

  // 再来一个 r3 与 r2 共享、r2 取消后 r3 还在
  l.submitRequest({ request: { requestId: 'r3', runId: 'run3' }, units: [u] });
  l.cancelRequest('r2');
  assert.equal(l.getUnit('share-1').state, 'pending');
  l.cancelRequest('r3');
  assert.equal(l.getUnit('share-1').state, 'cancelled');

  // 两个请求对同一已 passed 单元共享结果，不重跑
  l.submitRequest({ request: { requestId: 'p1', runId: 'run-p1' }, units: [{ ...u, unitId: 'share-passed' }] });
  l.machineReady({ machineId: 'm1', sessionId: 's1', hostInfo: { selfStop: true } });
  l.machineSnapshot({ machineId: 'm1', sessionId: 's1', snapshot: { seq: 1, freeSlots: 1, freeMemMb: 8000, machineCpuPercent: 10 } });
  const offers = l.offerUnits({ machineId: 'm1', sessionId: 's1', freeSlots: 1, maxOffers: 1 }).offers.filter((o) => o.ledgerUnitId === 'share-passed');
  assert.equal(offers.length, 1);
  const o = offers[0];
  l.acceptOffer({ machineId: 'm1', sessionId: 's1', ledgerUnitId: o.ledgerUnitId, epoch: o.epoch, token: o.leaseToken });
  l.submitRequest({ request: { requestId: 'p2', runId: 'run-p2' }, units: [{ ...u, unitId: 'share-passed' }] });
  return l.completeUnit({ machineId: 'm1', sessionId: 's1', ledgerUnitId: o.ledgerUnitId, epoch: o.epoch, attempt: o.attempt, token: o.leaseToken, result: { status: 'passed', code: 0, tests: [{ id: 't', status: 'passed' }] } }).then((res) => {
    assert.equal(res.outcome, 'passed');
    assert.equal(l.getRequestStatus('p2').done, true, 'second subscriber immediately sees shared result');
    assert.equal(l.getUnit('share-passed').counts.attempts, 1, 'executed only once');
  });
});

test('#unitsOf 索引缓存：跨订阅/取消/closeRequest 直接改写/快照重载后与全量扫描口径完全一致', (t) => {
  const dir = tempDir(t, 'xw-led-idx-');
  const l = new SchedulerLedger({ dir, policy: POLICY }).load();
  const mkUnit = (unitId) => ({ unitId, key: `game-e2e#${unitId}`, phaseId: 'game-e2e', phaseKind: 'e2e', kind: 'batch', files: [`t/${unitId}.spec.ts`], category: 'e2e', standardSeconds: 10 });
  const shared = mkUnit('u-share'), onlyA = mkUnit('u-a'), onlyB = mkUnit('u-b'), onlyC = mkUnit('u-c');
  l.submitRequest({ request: { requestId: 'rA', runId: 'runA' }, units: [shared, onlyA] });
  l.submitRequest({ request: { requestId: 'rB', runId: 'runB' }, units: [shared, onlyB] });
  l.submitRequest({ request: { requestId: 'rC', runId: 'runC' }, units: [onlyC] });

  // 与实现无关的全量参照：直接读 ledger.state 计算期望归属。
  const checkConsistent = (label) => {
    const snapshot = l.getQueueSnapshot();
    const byId = new Map(snapshot.requests.map((r) => [r.requestId, r]));
    for (const requestId of Object.keys(l.state.requests)) {
      const bruteMine = Object.values(l.state.units).filter((u) => (u.requests ?? []).includes(requestId));
      const byState = {};
      for (const u of bruteMine) byState[u.state] = (byState[u.state] ?? 0) + 1;
      const got = l.getRequestStatus(requestId);
      assert.equal(got.total, bruteMine.length, `${label}: ${requestId} total`);
      assert.deepEqual(got.byState, byState, `${label}: ${requestId} byState`);
      assert.equal(got.active, bruteMine.filter((u) => u.state !== 'passed' && u.state !== 'failed' && u.state !== 'blocked' && u.state !== 'cancelled').length, `${label}: ${requestId} active`);
      const fromQueue = byId.get(requestId);
      assert.ok(fromQueue, `${label}: queue snapshot contains ${requestId}`);
      assert.equal(fromQueue.total, bruteMine.length, `${label}: queue total for ${requestId}`);
      const expectedResults = bruteMine.filter((u) => ['passed', 'failed', 'blocked', 'cancelled'].includes(u.state)).map((u) => u.unitId).sort();
      assert.deepEqual(l.getRequestResults(requestId).map((r) => r.unit.unitId).sort(), expectedResults, `${label}: getRequestResults for ${requestId}`);
    }
    assert.equal(byId.size, Object.keys(l.state.requests).length, `${label}: queue snapshot request count`);
  };

  checkConsistent('after submit');
  l.cancelRequest('rA');
  checkConsistent('after cancel rA');
  l.closeRequest('rA');
  assert.equal(l.state.units['u-a'], undefined, 'closeRequest 删除已无订阅者的 u-a');
  assert.ok(l.state.units['u-share'], 'u-share 仍被 rB 订阅而保留');
  checkConsistent('after closeRequest rA (index must be invalidated outside #apply)');
  l.closeRequest('rB');
  assert.equal(l.state.units['u-share'], undefined, 'rA 关闭后 rB 是 u-share 最后订阅者');
  assert.equal(l.state.units['u-b'], undefined, 'u-b 唯一的订阅者 rB 已关闭');
  assert.ok(l.state.units['u-c'], 'u-c 仍被 rC 订阅');
  checkConsistent('after closeRequest rB');
  const reloaded = new SchedulerLedger({ dir, policy: POLICY }).load();
  for (const requestId of Object.keys(reloaded.state.requests)) {
    const brute = Object.values(reloaded.state.units).filter((u) => (u.requests ?? []).includes(requestId));
    assert.equal(reloaded.getRequestStatus(requestId).total, brute.length, `reloaded ${requestId} total`);
    const byId = new Map(reloaded.getQueueSnapshot().requests.map((r) => [r.requestId, r]));
    assert.equal(byId.get(requestId)?.total, brute.length, `reloaded queue snapshot ${requestId} total`);
  }
});

test('A-12 health probe: 2 failures still not lost, 3rd marks lost; recovery clears lost; reservation expiry bumps epoch', (t) => {
  let clock = 1_000_000;
  const l = new SchedulerLedger({ dir: tempDir(t, 'xw-led-h-'), policy: POLICY, now: () => clock }).load();
  l.machineReady({ machineId: 'm9', sessionId: 's9', hostInfo: { selfStop: true } });
  l.machineSnapshot({ machineId: 'm9', sessionId: 's9', snapshot: { seq: 1, freeSlots: 1, freeMemMb: 8000, machineCpuPercent: 10 } });
  assert.equal(l.recordMachineProbeResult({ machineId: 'm9', ok: false }).lost, false);
  clock += 15_000;
  assert.equal(l.recordMachineProbeResult({ machineId: 'm9', ok: false }).lost, false, '2 failures not marked lost');
  clock += 15_000;
  const third = l.recordMachineProbeResult({ machineId: 'm9', ok: false });
  assert.equal(third.lost, true, '3 failures marked lost');
  assert.equal(l.recordMachineProbeResult({ machineId: 'm9', ok: true }).lost, false, 'probe ok again clears lost');
  clock += 1000;
  l.machineSnapshot({ machineId: 'm9', sessionId: 's9', snapshot: { seq: 2, freeSlots: 1, freeMemMb: 8000, machineCpuPercent: 10 } });

  l.submitRequest({ request: { requestId: 'r-exp', runId: 'run-e' }, units: [{ unitId: 'ue', key: 'ue', phaseId: 'p', kind: 'whole', files: null, forcedMachine: 'm9' }] });
  const o = l.offerUnits({ machineId: 'm9', sessionId: 's9', freeSlots: 1, maxOffers: 1 }).offers[0];
  assert.ok(o);
  clock += POLICY.lease.reservationTtlMs + 100;
  l.sweep(clock);
  const after = l.getUnit('ue');
  assert.equal(after.state, 'pending', 'expired reservation returns to pending');
  assert.ok(after.epoch > o.epoch, 'epoch bumped on expiry');
});

test('A-04/A-16 restart reconcile, infraTakeovers persisted across restart, mixed policy version refused, coordinator lock single owner', async (t) => {
  const baseDir = tempDir(t, 'xw-led-rs-');
  let clock = 1_000_000;
  const dir = join(baseDir, 'ledger');
  const l1 = new SchedulerLedger({ dir, policy: POLICY, now: () => clock }).load();
  l1.machineReady({ machineId: 'm1', sessionId: 's1', isLocal: true, hostInfo: { selfStop: true } });
  l1.machineSnapshot({ machineId: 'm1', sessionId: 's1', snapshot: { seq: 1, freeSlots: 2, freeMemMb: 8000, machineCpuPercent: 10 } });
  l1.submitRequest({
    request: { requestId: 'r-rs', runId: 'run-rs' },
    units: [
      { unitId: 'ru-a', key: 'ra', phaseId: 'p', phaseKind: 'unit', kind: 'batch', files: ['a.test.ts'], standardSeconds: 20, forcedMachine: 'm1' },
      { unitId: 'ru-b', key: 'rb', phaseId: 'p', phaseKind: 'unit', kind: 'batch', files: ['b.test.ts'], standardSeconds: 20, forcedMachine: 'm1' },
      { unitId: 'ru-c', key: 'rc', phaseId: 'p', phaseKind: 'unit', kind: 'batch', files: ['c.test.ts'], standardSeconds: 20, forcedMachine: 'm1', dependencies: ['ru-a'] },
    ],
  });
  const allInit = l1.offerUnits({ machineId: 'm1', sessionId: 's1', freeSlots: 2, maxOffers: 2 }).offers;
  const o1 = allInit.find((o) => o.ledgerUnitId === 'ru-a');
  const o2 = allInit.find((o) => o.ledgerUnitId === 'ru-b');
  assert.ok(o1 && o2, 'ru-a and ru-b both offered');
  const acc = l1.acceptOffer({ machineId: 'm1', sessionId: 's1', ledgerUnitId: o1.ledgerUnitId, epoch: o1.epoch, token: o1.leaseToken });
  assert.equal(acc.ok, true);

  // 协调端重启：模拟接管前第一次 infra 失败后的重启 —— 先用第一次完成结算触发 requeued
  const r1 = await l1.completeUnit({ machineId: 'm1', sessionId: 's1', ledgerUnitId: o1.ledgerUnitId, epoch: o1.epoch, attempt: o1.attempt, token: o1.leaseToken, result: { status: 'failed', code: 2, failureKind: 'infrastructure', error: 'infra crash 1' } });
  assert.equal(r1.outcome, 'requeued');
  assert.equal(l1.getUnit(o1.ledgerUnitId).counts.infraTakeovers, 1);

  // 重启加载新实例：infraTakeovers=1 已持久化；reserved 的 o2 回 pending 升代次
  clock += 5000;
  const l2 = new SchedulerLedger({ dir, policy: POLICY, now: () => clock }).load();
  assert.equal(l2.getUnit(o2.ledgerUnitId).state, 'pending');
  assert.ok(l2.getUnit(o2.ledgerUnitId).epoch > o2.epoch);
  assert.equal(l2.getUnit(o1.ledgerUnitId).counts.infraTakeovers, 1, 'infraTakeovers count survives restart');

  // 再次基础设施失败 → 已达接手上限 → blocked（跨重启计数有效）。协调端重启后旧会话作废，宿主重新 ready + 推快照再领
  l2.machineReady({ machineId: 'm1', sessionId: 's1-reconnect', isLocal: true, hostInfo: { selfStop: true } });
  l2.machineSnapshot({ machineId: 'm1', sessionId: 's1-reconnect', snapshot: { seq: 10, freeSlots: 2, freeMemMb: 8000, machineCpuPercent: 10 } });
  const l2off = l2.offerUnits({ machineId: 'm1', sessionId: 's1-reconnect', freeSlots: 1, maxOffers: 1 }).offers.find((x) => x.ledgerUnitId === o1.ledgerUnitId);
  assert.ok(l2off, 'unit offered again after restart');
  l2.acceptOffer({ machineId: 'm1', sessionId: 's1-reconnect', ledgerUnitId: l2off.ledgerUnitId, epoch: l2off.epoch, token: l2off.leaseToken });
  const r2 = await l2.completeUnit({ machineId: 'm1', sessionId: 's1-reconnect', ledgerUnitId: l2off.ledgerUnitId, epoch: l2off.epoch, attempt: l2off.attempt, token: l2off.leaseToken, result: { status: 'failed', code: 2, failureKind: 'infrastructure', error: 'infra crash 2' } });
  assert.equal(r2.outcome, 'blocked');
  assert.equal(l2.getUnit(o1.ledgerUnitId).state, 'blocked');
  // 依赖该单元的下游被递归阻断，不会永远 pending 卡住 active
  assert.equal(l2.getUnit('ru-c').state, 'blocked', 'dependent unit ru-c recursively blocked when dependency ru-a blocked');
  assert.equal(l2.getUnit(o2.ledgerUnitId).state, 'pending', 'independent unit ru-b stays pending (reservation revoked on restart)');

  // 混版 policyVersion 拒绝 load
  l2.snapshot();
  assert.throws(() => new SchedulerLedger({ dir, policy: { ...POLICY, policyVersion: '71-other-version' } }).load(), (err) => err.code === SCHEDULER_ERRORS.VERSION_MISMATCH);

  // 协调者锁：同一目录只允许一个协调端，第二个拒绝；release 后可再获取
  const lockDir = join(baseDir, 'lock');
  const c1 = await acquireCoordinator({ dir: lockDir, waitMs: 0 });
  await assert.rejects(acquireCoordinator({ dir: lockDir, waitMs: 0 }), (err) => err.code === SCHEDULER_ERRORS.POLICY_DENIED);
  c1.release();
  const c2 = await acquireCoordinator({ dir: lockDir, waitMs: 0 });
  c2.release();
});

test('HTTP end-to-end: auth, seq idempotency, SEQ_GAP, build-key gating, inline + chunked artifact, duplicate done, exact-once execution, bye', async (t) => {
  const dir = tempDir(t, 'xw-led-http-');
  const ledger = new SchedulerLedger({ dir, policy: POLICY }).load();
  const runId = 'http-run-71';
  const requestId = 'req-http-71';
  const authToken = 'test-token-0123456789abcdef0123456789';
  const units = [
    { unitId: 'b-local', key: 'game-build@local', phaseId: 'game-build', phaseKind: 'build', kind: 'whole', files: null, category: 'build-typecheck', standardSeconds: 5, forcedMachine: 'local', providesBuildKey: 'game-build', dependency: true },
    { unitId: 'b-xs', key: 'game-build@xsy-pc', phaseId: 'game-build', phaseKind: 'build', kind: 'whole', files: null, category: 'build-typecheck', standardSeconds: 5, forcedMachine: 'xsy-pc', providesBuildKey: 'game-build', dependency: true },
    { unitId: 'e-1', key: 'game-e2e#b0', phaseId: 'game-e2e', phaseKind: 'e2e', kind: 'batch', files: ['game-client/tests/e2e/a.spec.ts'], index: 0, category: 'e2e', standardSeconds: 10, needsBuild: 'game-build' },
    { unitId: 'e-2', key: 'game-e2e#b1', phaseId: 'game-e2e', phaseKind: 'e2e', kind: 'batch', files: ['game-client/tests/e2e/b.spec.ts'], index: 1, category: 'e2e', standardSeconds: 10, needsBuild: 'game-build' },
  ];
  ledger.submitRequest({ request: { requestId, runId }, units });
  const server = await createSchedulerControlServer({ ledger, authToken, requestId, runId, policy: POLICY });
  t.after(() => server.close());

  const rawFetch = (path, body, token = authToken) => fetch(server.url + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
  });
  assert.equal((await rawFetch('/v1/ready', {}, 'wrong-token')).status, 401);
  const wrongVer = await rawFetch('/v1/ready', { version: 2, runId, machineId: 'local', sessionId: 'x', seq: 1, kind: 'ready', payload: {} });
  assert.equal(wrongVer.status, 409);
  assert.equal((await wrongVer.json()).code, SCHEDULER_ERRORS.VERSION_MISMATCH);
  const unknownSess = await rawFetch('/v1/pull', { version: 1, runId, machineId: 'local', sessionId: 'never-ready', seq: 1, kind: 'pull', payload: { freeSlots: 1 } });
  assert.equal(unknownSess.status, 409);

  const cLocal = new ControlClient({ url: server.url, token: authToken, runId, machineId: 'local', sessionId: 'sess-l' });
  const cXs = new ControlClient({ url: server.url, token: authToken, runId, machineId: 'xsy-pc', sessionId: 'sess-x' });

  // SEQ_GAP：在 ready 之前先用 seq=5 发 ready → 会话未建立会 STALE_LEASE；建好后手动发跳号帧测 SEQ_GAP
  const rLocal = await cLocal.send('ready', '/v1/ready', { isLocal: true, bootId: 'b-local', hardwareKey: 'hw-l', hostInfo: { cpus: 8, totalMemMb: 16384, selfStop: true, hostRunId: runId + '-local' } });
  assert.equal(rLocal.payload.ok, true);
  const gapRes = await rawFetch('/v1/pull', { version: 1, runId, machineId: 'local', sessionId: 'sess-l', seq: 99, kind: 'pull', payload: { freeSlots: 1 } });
  assert.equal(gapRes.status, 409);
  const gapBody = await gapRes.json();
  assert.equal(gapBody.code, 'SEQ_GAP');
  assert.equal(gapBody.expectedSeq, 2);

  await cXs.send('ready', '/v1/ready', { isLocal: false, bootId: 'b-xs', hardwareKey: 'hw-x', hostInfo: { cpus: 8, totalMemMb: 16384, selfStop: true, hostRunId: runId + '-xsy-pc' } });

  let execTotal = 0;
  const hostLoop = async (client, machineId) => {
    let snapSeq = 0;
    const grants = [];
    for (let round = 0; round < 60; round++) {
      const snapshot = { seq: ++snapSeq, freeSlots: 2, totalMemMb: 16384, freeMemMb: 12000, machineCpuPercent: 10, bootId: 'b-' + machineId };
      const pull = await client.send('pull', '/v1/pull', { freeSlots: 2, maxOffers: 2, prefetch: 0, resourceSnapshot: snapshot, grants: grants.splice(0) });
      assert.equal(pull.payload.ok, true);
      for (const g of pull.payload.grants ?? []) if (!g.stale) grants.push(g);
      if (pull.payload.stop) return true;
      for (const offer of pull.payload.offers ?? []) {
        if (offer.item.needsBuild) assert.ok(ledger.getMachine(machineId).buildKeys.includes('game-build'), 'build key gate enforced');
        const acc = await client.send('accept', '/v1/accept', { ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, token: offer.leaseToken, reservation: { cpuPercent: 15, memMb: 1024, predictedSeconds: 10 } });
        assert.equal(acc.payload.ok, true);
        execTotal += 1;
        const big = offer.ledgerUnitId === 'e-2';
        const result = { status: 'passed', code: 0, phaseId: offer.item.phaseId, kind: offer.item.kind, files: offer.item.files, tests: [{ id: 't1', status: 'passed' }], durationMs: 50, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), machineId, hostRunId: `${runId}-${machineId}`, epoch: offer.epoch, attempt: offer.attempt, ledgerUnitId: offer.ledgerUnitId, unitKey: offer.item.unitKey, ...(big ? { blob: 'y'.repeat(80_000) } : {}) };
        let body;
        if (big) {
          const text = JSON.stringify(result);
          const digest = sha256(text);
          const bytes = Buffer.from(text);
          const total = Math.ceil(bytes.length / 36_864);
          for (let i = 0; i < total; i++) {
            const chunk = bytes.subarray(i * 36_864, (i + 1) * 36_864);
            const a = await client.send('artifact', '/v1/artifact', { artifactId: digest.slice(0, 40), index: i, total, sha256OfChunk: sha256(chunk), dataBase64: chunk.toString('base64'), finalSha256: digest });
            assert.equal(a.payload.ok, true);
          }
          body = { ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.leaseToken, artifactId: digest.slice(0, 40), resultSha256: digest };
        } else {
          body = { ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.leaseToken, result };
        }
        const d = await client.send('done', '/v1/done', body);
        assert.equal(d.payload.outcome, 'passed');
        const d2 = await client.send('done', '/v1/done', body);
        assert.equal(d2.payload.duplicate, true);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    return ledger.getRequestStatus(requestId).done;
  };
  assert.equal(await Promise.all([hostLoop(cLocal, 'local'), hostLoop(cXs, 'xsy-pc')]).then((r) => r.every(Boolean)), true);
  assert.equal(execTotal, 4, '4 units each executed exactly once');
  assert.equal(ledger.getRequestStatus(requestId).status, 'done');
  await cLocal.send('bye', '/v1/bye', { status: 'passed', exitCode: 0 });
  await cXs.send('bye', '/v1/bye', { status: 'passed', exitCode: 0 });
  assert.ok(ledger.getRequestResults(requestId).every((r) => r.full));
});
