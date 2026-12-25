/**
 * 71 真实 HostSession 与账本交互测试（A-12 / A-15 补充）：
 * 1) 远端宿主尚未 ready（仍在 prepare）时，forcedMachine 指向远端的构建单元不得被提前判为 machine-not-allowed 永久阻断；
 * 2) 真实 runner.mjs --host 子进程（cwd=临时 git 仓库、继承受管租约）经 127.0.0.1 控制端领取 2 个 tooling 批、
 *    用 runManaged 跑真实 node --test 子进程、done 上报、汇总 artifact 上传、bye 干净退出（验证主循环不会被 unref 排空退出）。
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { SchedulerLedger } from '../scheduler-ledger.mjs';
import { createSchedulerControlServer } from '../scheduler-server.mjs';
import { DEFAULT_SCHEDULER_POLICY, policyHashOf } from '../scheduler-policy.mjs';
import { HostSession } from '../host-runner.mjs';
import { fingerprint } from '../git.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const RUNNER_MJS = resolve(here, '..', 'runner.mjs');
const POLICY = { ...DEFAULT_SCHEDULER_POLICY, policyHash: policyHashOf(DEFAULT_SCHEDULER_POLICY) };

test('ledger keeps forcedMachine units pending while their machine host is not yet ready (no premature machine-not-allowed block)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xw-ledger-notready-'));
  try {
    const ledger = new SchedulerLedger({ dir: join(dir, 'ledger'), policy: POLICY, estimateOf: (u) => u.standardSeconds ?? 10 }).load();
    const units = [
      { unitId: 'b-local', key: 'game-build@local', phaseId: 'game-build', phaseKind: 'build', kind: 'whole', forcedMachine: 'local', providesBuildKey: 'game-build', standardSeconds: 30, dependencies: [] },
      { unitId: 'b-remote', key: 'game-build@remote-b', phaseId: 'game-build', phaseKind: 'build', kind: 'whole', forcedMachine: 'remote-b', providesBuildKey: 'game-build', standardSeconds: 30, dependencies: [] },
      { unitId: 'u-remote-only', key: 'unit-remote-only', phaseId: 'game-unit', phaseKind: 'unit', kind: 'batch', forcedMachine: 'remote-b', files: ['game-client/tests/unit/x.test.ts'], standardSeconds: 20, dependencies: [] },
    ];
    ledger.submitRequest({
      request: { requestId: 'req-notready', runId: 'run-notready', machines: ['local', 'remote-b'], workspaceFingerprint: 'a'.repeat(64), planHash: 'a'.repeat(64) },
      units,
    });
    // 只有 local 宿主 ready 并 pull：remote-b 的强制单元必须仍 pending，不能因视图里只有 local 被拒而永久 blocked
    ledger.machineReady({ machineId: 'local', sessionId: 's-local', bootId: 'boot-l', hostInfo: { cpus: 8, totalMemMb: 16384, selfStop: true }, isLocal: true });
    ledger.machineSnapshot({ machineId: 'local', sessionId: 's-local', snapshot: { seq: 1, freeSlots: 4, totalMemMb: 16384, freeMemMb: 12000, machineCpuPercent: 10, bootId: 'boot-l' } });
    const first = ledger.offerUnits({ machineId: 'local', sessionId: 's-local', freeSlots: 4, maxOffers: 4 });
    assert.equal(first.offers.length, 1, 'only local build offered to local');
    assert.equal(first.offers[0].ledgerUnitId, 'b-local');
    assert.equal(ledger.getUnit('b-remote').state, 'pending', 'remote forced build stays pending before remote ready');
    assert.equal(ledger.getUnit('u-remote-only').state, 'pending', 'remote forced unit stays pending before remote ready');

    // 远端 ready 后能被自己领到
    ledger.machineReady({ machineId: 'remote-b', sessionId: 's-remote-b', bootId: 'boot-b', hostInfo: { cpus: 4, totalMemMb: 8192, selfStop: true }, isLocal: false });
    ledger.machineSnapshot({ machineId: 'remote-b', sessionId: 's-remote-b', snapshot: { seq: 1, freeSlots: 2, totalMemMb: 8192, freeMemMb: 6000, machineCpuPercent: 10, bootId: 'boot-b' } });
    const remoteOffers = ledger.offerUnits({ machineId: 'remote-b', sessionId: 's-remote-b', freeSlots: 2, maxOffers: 2 });
    assert.ok(remoteOffers.offers.some((o) => o.ledgerUnitId === 'b-remote'), 'remote build offered once remote host is ready');

    // 续租回归（真机曾因查 unit.grant.tokenDigest（不存在）而把所有在途授权标 stale 杀掉）：授权必须真续期、不 stale、done 仍有效
    const bLocalOffer = first.offers.find((o) => o.ledgerUnitId === 'b-local');
    const acc = ledger.acceptOffer({ machineId: 'local', sessionId: 's-local', ledgerUnitId: 'b-local', epoch: bLocalOffer.epoch, token: bLocalOffer.leaseToken, reservation: {} });
    assert.equal(acc.ok, true, 'b-local accepted');
    const oldExpiry = ledger.getUnit('b-local').grant.expiresAtMs;
    const renew1 = ledger.renewGrants({ machineId: 'local', sessionId: 's-local', grants: [{ ledgerUnitId: 'b-local', epoch: bLocalOffer.epoch, token: bLocalOffer.leaseToken }] });
    assert.equal(renew1.stale.length, 0, 'valid running grant must NOT be marked stale on renewal');
    assert.equal(renew1.renewed.length, 1, 'valid running grant renewed');
    assert.ok(renew1.renewed[0].grantExpiresAt >= oldExpiry, 'grant expiry extended by renewal');
    // 伪造 token 续租必须被拒为 stale
    const renewBad = ledger.renewGrants({ machineId: 'local', sessionId: 's-local', grants: [{ ledgerUnitId: 'b-local', epoch: bLocalOffer.epoch, token: 'wrong-token' }] });
    assert.equal(renewBad.stale.length, 1, 'wrong token renewal marked stale');
    ledger.noteStarted({ machineId: 'local', ledgerUnitId: 'b-local', epoch: bLocalOffer.epoch, token: bLocalOffer.leaseToken, pid: process.pid });
    const doneRes = await ledger.completeUnit({ machineId: 'local', sessionId: 's-local', ledgerUnitId: 'b-local', epoch: bLocalOffer.epoch, attempt: bLocalOffer.attempt, token: bLocalOffer.leaseToken, result: { code: 0, status: 'passed', failureKind: null, tests: [], durationMs: 10 } });
    assert.equal(doneRes.outcome, 'passed', 'unit done after renewals is accepted as passed');

    // NACK 立即释放（精简 ACK/NACK 闭环）：宿主当场 releaseOffer → 立即回 pending、epoch+1、旧 token 失效、同机 20s 软冷却、别机立即可领
    const localExtra = [
      { unitId: 'u-nack', key: 'unit-nack', phaseId: 'game-unit', phaseKind: 'unit', kind: 'batch', files: ['game-client/tests/unit/n.test.ts'], standardSeconds: 15, dependencies: [] },
    ];
    ledger.submitRequest({ request: { requestId: 'req-nack', runId: 'run-nack', machines: ['local', 'remote-b'], workspaceFingerprint: 'b'.repeat(64), planHash: 'b'.repeat(64) }, units: localExtra });
    const nackOffer = ledger.offerUnits({ machineId: 'local', sessionId: 's-local', freeSlots: 2, maxOffers: 2 }).offers.find((o) => o.ledgerUnitId === 'u-nack');
    assert.ok(nackOffer, 'u-nack offered to local');
    const beforeEpoch = ledger.getUnit('u-nack').epoch;
    const rel = ledger.releaseOffer({ machineId: 'local', sessionId: 's-local', ledgerUnitId: 'u-nack', epoch: nackOffer.epoch, token: nackOffer.leaseToken, reason: 'cpu budget test' });
    assert.equal(rel.ok, true, 'releaseOffer accepted');
    assert.equal(ledger.getUnit('u-nack').state, 'pending', 'released unit immediately back to pending');
    assert.equal(ledger.getUnit('u-nack').epoch, beforeEpoch + 1, 'release bumps epoch');
    const staleAcc = ledger.acceptOffer({ machineId: 'local', sessionId: 's-local', ledgerUnitId: 'u-nack', epoch: nackOffer.epoch, token: nackOffer.leaseToken, reservation: {} });
    assert.equal(staleAcc.ok, false, 'late accept after NACK rejected with stale lease');
    // 同机立即再 pull 不会马上拿回同一个被拒绝单元（20s 软冷却），但别机不受限（下面 remote-b 还有自己的 offer 证明机器池没卡死）
    const reOfferLocal = ledger.offerUnits({ machineId: 'local', sessionId: 's-local', freeSlots: 2, maxOffers: 2 }).offers;
    assert.ok(!reOfferLocal.some((o) => o.ledgerUnitId === 'u-nack'), 'soft cooldown prevents immediate re-offer of same unit to refusing machine');

    // 终态但未经宿主 done 的单元（如请求取消）也必须出现在 getRequestResults 里，不能被过滤丢成「0 未完成」
    ledger.cancelRequest('req-notready');
    const settled = ledger.getRequestResults('req-notready');
    assert.ok(settled.length >= 2, 'cancelled terminal units without result file are present in getRequestResults');
    assert.ok(settled.every((e) => e.unit.state === 'cancelled' || e.unit.state === 'passed' || e.unit.state === 'reserved' || e.unit.state === 'running'));
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('real HostSession child executes managed tooling units and drains cleanly with summary artifact over loopback HTTP', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'xw-host-int-'));
  const runId = 'hstest-' + Math.random().toString(36).slice(2, 10);
  const requestId = 'req-' + runId;
  const hostRunId = runId + '-local';
  const authToken = randomBytes(24).toString('hex');
  let controlServer = null;
  let child = null;
  t.after(async () => {
    if (child && child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    if (controlServer) { try { await controlServer.close(); } catch { /* ignore */ } }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const repoDir = join(dir, 'repo');
  mkdirSync(join(repoDir, 'tools', 'testing', 'tests'), { recursive: true });
  const files = ['tools/testing/tests/ha.test.mjs', 'tools/testing/tests/hb.test.mjs'];
  writeFileSync(join(repoDir, files[0]), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ha ok', async () => { await new Promise((r) => setTimeout(r, 1500)); assert.equal(1 + 1, 2); });\n");
  writeFileSync(join(repoDir, files[1]), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('hb ok', () => assert.equal(2 * 2, 4));\n");
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  execFileSync('git', ['init', '-q'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  const workspaceFingerprint = fingerprint(repoDir);

  const plan = {
    schemaVersion: 1, policyVersion: 'test-host', root: repoDir, repoId: join(dir, 'repo', '.git'),
    baseSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString().trim(),
    headSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString().trim(),
    workspaceFingerprint, tests: [{ id: 'tooling', kind: 'selftest', files }],
    dynamicVisual: null, viewports: [], blocked: [], deferred: [], changedFiles: [],
  };
  const units = [
    { unitId: 'ua', key: 'tooling#batch0', phaseId: 'tooling', phaseKind: 'selftest', kind: 'batch', files: [files[0]], index: 0, category: 'selftest', unitSignature: 'sig-a', standardSeconds: 8, dependencies: [] },
    { unitId: 'ub', key: 'tooling#batch1', phaseId: 'tooling', phaseKind: 'selftest', kind: 'batch', files: [files[1]], index: 1, category: 'selftest', unitSignature: 'sig-b', standardSeconds: 8, dependencies: [] },
  ];

  // 心跳/续租周期压到 600ms，让 ha 的 1.5s 在途执行至少跨 2 次 pull 续租（锁定 renewGrants 不误判 stale 的真 bug）
  const testPolicy = { ...POLICY, lease: { ...POLICY.lease, heartbeatPushMs: 600 } };
  testPolicy.policyHash = policyHashOf(testPolicy);

  const ledger = new SchedulerLedger({
    dir: join(dir, 'ledger'), policy: testPolicy, estimateOf: (u) => u.standardSeconds ?? 8,
    lease: undefined, machineCosts: new Map(),
  }).load();
  controlServer = await createSchedulerControlServer({
    ledger, authToken, requestId, runId, policy: testPolicy, logger: () => {}, artifactDir: join(dir, 'artifacts'),
  });
  ledger.submitRequest({
    request: { requestId, runId, machines: ['local'], workspaceFingerprint, planHash: workspaceFingerprint },
    units,
  });

  const cfgPath = join(dir, 'host-config.json');
  writeFileSync(cfgPath, JSON.stringify({
    runId, hostRunId, requestId, machineId: 'local', plan,
    policy: { policyVersion: testPolicy.policyVersion, policyHash: testPolicy.policyHash },
    policyFull: testPolicy, controlToken: authToken, controlUrl: controlServer.url,
    includeQuarantined: false, keepGoing: false, captureHead: plan.headSha,
  }, null, 2));

  const stdoutChunks = [];
  const stderrChunks = [];
  const exitPromise = new Promise((resolvePromise, rejectPromise) => {
    child = spawn(process.execPath, [RUNNER_MJS, '--host', cfgPath, '--json'], {
      cwd: repoDir, env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    child.stdout.on('data', (c) => stdoutChunks.push(c));
    child.stderr.on('data', (c) => stderrChunks.push(c));
    child.on('error', rejectPromise);
    child.on('close', (code, signal) => resolvePromise({ code, signal }));
  });

  const timeout = new Promise((_, rejectPromise) => {
    const timer = setTimeout(() => {
      try { child?.kill('SIGKILL'); } catch { /* ignore */ }
      rejectPromise(new Error('HostSession child did not drain within 90s; stderr tail:\n' + Buffer.concat(stderrChunks).toString('utf8').slice(-3000)));
    }, 90_000);
    timer.unref?.();
  });
  const outcome = await Promise.race([exitPromise, timeout]);
  const stderrText = Buffer.concat(stderrChunks).toString('utf8');
  const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');
  const unitDebug = ['ua', 'ub'].map((id) => {
    const got = ledger.getUnitResult(id);
    const f = got?.full;
    let logTail = '';
    try { const logPath = f?.log ?? (f?.logs ? null : null); if (logPath && existsSync(logPath)) logTail = readFileSync(logPath, 'utf8').slice(-2500); } catch { /* ignore */ }
    return `${id}: status=${f?.status} code=${f?.code} err=${f?.error}\nlogTail:\n${logTail}`;
  }).join('\n---\n');

  assert.equal(outcome.code, 0, `HostSession should exit 0 cleanly; got ${JSON.stringify(outcome)}\nstderr:\n${stderrText.slice(-3000)}\nunitDebug:\n${unitDebug}`);
  const reqStatus = ledger.getRequestStatus(requestId);
  assert.equal(reqStatus.byState.passed, 2, `both units passed in ledger: ${JSON.stringify(reqStatus.byState)}\nstderr:\n${stderrText.slice(-2000)}`);

  const machine = ledger.getMachine('local');
  assert.equal(machine.report?.status, 'passed');
  assert.ok(machine.report?.summaryArtifactId, 'bye carried summaryArtifactId');
  const summary = controlServer.getArtifact(machine.report.summaryArtifactId);
  assert.ok(summary && summary.context, 'summary artifact uploaded and retrievable via getArtifact');

  const parsed = JSON.parse(stdoutText.slice(stdoutText.indexOf('{')));
  assert.equal(parsed.status, 'passed');
  assert.equal(parsed.exitCode, 0);
  assert.ok(parsed.phases.some((p) => p.id === 'tooling' && p.status === 'passed'));
  assert.ok(stderrText.includes('Unit done'), 'host ran and reported units before draining');
});

test('offerUnits never lets a freeSlots=0 machine with empty ledger running list steal immediate decisions from a machine with free slots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xw-slots0-'));
  try {
    const ledger = new SchedulerLedger({ dir: join(dir, 'ledger'), policy: POLICY, estimateOf: (u) => u.standardSeconds ?? 10 }).load();
    // m-full 自报 freeSlots:0（例如隔离复测独占中），且内存压力更低（若 wait 错算成 0 会靠 tie-break 抢走全部 decisions）；
    // m-free 真正有空槽 freeSlots:2。服务端的 decisions 必须分给 m-free，而不是分给根本领不走单的 m-full。
    ledger.machineReady({ machineId: 'm-full', sessionId: 's-full', bootId: 'b-full', hostInfo: { cpus: 8, totalMemMb: 8192, selfStop: true }, isLocal: false });
    ledger.machineSnapshot({ machineId: 'm-full', sessionId: 's-full', snapshot: { seq: 1, freeSlots: 0, activeCount: 0, totalMemMb: 8192, freeMemMb: 7800, machineCpuPercent: 5, bootId: 'b-full' } });
    ledger.machineReady({ machineId: 'm-free', sessionId: 's-free', bootId: 'b-free', hostInfo: { cpus: 8, totalMemMb: 32768, selfStop: true }, isLocal: true });
    ledger.machineSnapshot({ machineId: 'm-free', sessionId: 's-free', snapshot: { seq: 1, freeSlots: 2, activeCount: 0, totalMemMb: 32768, freeMemMb: 2000, machineCpuPercent: 5, bootId: 'b-free' } });
    ledger.submitRequest({
      request: { requestId: 'req-slots', runId: 'run-slots', machines: ['m-full', 'm-free'], workspaceFingerprint: 'e'.repeat(64), planHash: 'e'.repeat(64) },
      units: [0, 1, 2, 3].map((i) => ({ unitId: 'us' + i, key: 'tooling#b' + i, phaseId: 'tooling', phaseKind: 'selftest', kind: 'batch', files: ['tools/testing/tests/x' + i + '.test.mjs'], standardSeconds: 10, dependencies: [] })),
    });
    const noneForFull = ledger.offerUnits({ machineId: 'm-full', sessionId: 's-full', freeSlots: 0, maxOffers: 0 });
    assert.equal(noneForFull.offers.length, 0, 'machine reporting freeSlots=0 cannot pull');
    const freeOffers = ledger.offerUnits({ machineId: 'm-free', sessionId: 's-free', freeSlots: 2, maxOffers: 2 });
    assert.equal(freeOffers.offers.length, 2, `free-slot machine must get its offers instead of losing them to a full machine (reason=${freeOffers.reason})`);
    assert.ok(freeOffers.offers.every((o) => o.item != null));
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('HostSession serializes overlapping-failure isolated retries without deadlock or leaked serialOnly, and resumes pulling afterwards', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xw-iso-retry-'));
  try {
    const lines = [];
    const session = new HostSession({
      runId: 'iso-test-' + Math.random().toString(36).slice(2, 8), hostRunId: 'iso-test-host', machineId: 'local',
      plan: { workspaceFingerprint: 'f'.repeat(64), tests: [{ id: 'tooling', kind: 'selftest' }] },
      policyFull: POLICY,
    }, { inform: (l) => lines.push(String(l)) });
    session.signal = session.sessionAbort.signal;
    session.logicalCpus = 8;
    session.totalMemMb = 16384;
    session.workerPolicy = { maxTarget: 4 };
    session.timeout = { scale: 1 };
    session.admission = {
      tryAcquire: (candidate) => ({ id: 'res-' + candidate.unitId + '-' + Math.random().toString(36).slice(2, 5), predictedCpu: 20, predictedMemMb: 256, predictedSeconds: 5 }),
      release: () => {}, markRunning: () => {},
      markConcurrencyRegression: () => {},
      snapshot: () => ({ B: 10, T: 10, target: 4, effectiveMaxTarget: 4, serialOnly: false }),
      setSerialOnly: () => { throw new Error('isolated retry must not use admission.setSerialOnly'); },
    };
    let lastPullBody = null;
    session.client = {
      send: async (_op, _route, body) => { lastPullBody = body; return { payload: { ok: true, offers: [], grants: [] } }; },
    };
    const reported = [];
    session.reportDone = async (unit, result) => { reported.push({ key: unit.offer.ledgerUnitId, result }); };

    // 受控的模拟执行：A、B 首跑 80ms 重叠失败（exit 1），C 普通首跑 260ms 成功；
    // A 单独复测通过（passed-alone），B 单独复测仍失败（failed-alone，旧代码漏清 serialOnly 的分支）。
    let executing = 0;
    const executingIds = new Set();
    let maxConcurrentDuringAlone = 0;
    const aloneLog = [];
    session.executeOnce = async (unit, { alone }) => {
      const id = unit.offer.ledgerUnitId;
      executing++;
      executingIds.add(id);
      if (alone) {
        const othersExecuting = executing - 1;
        maxConcurrentDuringAlone = Math.max(maxConcurrentDuringAlone, othersExecuting);
        aloneLog.push({ id, othersExecuting });
      }
      const isFirstFail = !alone && (id === 'uA' || id === 'uB');
      const delay = alone ? 120 : (isFirstFail ? 80 : (id === 'uC' ? 260 : 50));
      await new Promise((r) => setTimeout(r, delay));
      executing--;
      executingIds.delete(id);
      const failed = isFirstFail || (alone && id === 'uB');
      const code = failed ? 1 : 0;
      const outcome = { status: failed ? 'failed' : 'passed', code, commands: [], durationMs: delay };
      return {
        outcome,
        result: {
          schemaVersion: 1, unitId: unit.offer.unitId, ledgerUnitId: unit.offer.ledgerUnitId, unitKey: unit.offer.item.unitKey,
          phaseId: 'tooling', phaseKind: 'selftest', kind: 'batch', status: outcome.status, code, error: failed ? 'assertion failed' : null,
          durationMs: delay, log: join(dir, id + (alone ? '-alone.log' : '.log')), startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
          tests: [], unexpectedSkips: 0, commands: [], metrics: null, isolatedRetry: null, alone,
        },
      };
    };

    const makeUnit = (id, index) => ({
      offer: { ledgerUnitId: id, unitId: 'unit-' + id, epoch: 1, attempt: 1, leaseToken: 'tok-' + id, item: { phaseId: 'tooling', phaseKind: 'selftest', kind: 'batch', unitKey: 'tooling#b' + index, category: 'tooling', standardSeconds: 10, index, files: ['tools/testing/tests/t' + index + '.test.mjs'] } },
      reservation: { id: 'res-' + id, predictedCpu: 20, predictedMemMb: 256, predictedSeconds: 5 },
      abort: new AbortController(), startedAtMs: 0, cancelled: false, cancelReason: null, retryPending: false, done: false, task: null,
    });
    const uA = makeUnit('uA', 0), uB = makeUnit('uB', 1), uC = makeUnit('uC', 2);
    for (const u of [uA, uB, uC]) session.activeUnits.set(u.offer.ledgerUnitId, u);

    const allDone = Promise.all([
      session.executeAndReport(uA),
      session.executeAndReport(uB),
      session.executeAndReport(uC),
    ]);
    // 复测排队/执行期间拉一次 pull：本机必须把 freeSlots 报 0（把单留给其它机器，不插进复测）
    await new Promise((r) => setTimeout(r, 140));
    await session.pull();
    assert.equal(lastPullBody.freeSlots, 0, `host must report freeSlots=0 while isolated retry is queued/running, got ${lastPullBody.freeSlots}`);

    await allDone;

    assert.equal(maxConcurrentDuringAlone, 0, `each isolated retry must truly run alone (alone overlap = ${maxConcurrentDuringAlone}, log=${JSON.stringify(aloneLog)})`);
    assert.equal(aloneLog.length, 2, `both failed-overlap units retried once alone, got ${JSON.stringify(aloneLog)}`);
    assert.equal(new Set(aloneLog.map((x) => x.id)).size, 2, 'each failed unit retried at most once');
    assert.equal(session.isolatedRetryBusy, 0, 'isolatedRetryBusy counter returned to 0');
    assert.equal(session.activeUnits.size, 0, 'all active units removed');
    assert.equal(session.reporting, 0, 'all reports completed');

    const byId = Object.fromEntries(reported.map((r) => [r.key, r.result]));
    assert.equal(byId.uA.isolatedRetry, 'passed-alone');
    assert.equal(byId.uB.isolatedRetry, 'failed-alone');
    assert.equal(byId.uC.status, 'passed');
    assert.equal(byId.uC.isolatedRetry, null, 'normal passing unit is not retried');

    // 复测全部结束后恢复正常领取（清掉 passed-alone 触发的人工冻结窗口，验证机器没被永久锁死）
    session.serialUntilMs = 0;
    await session.pull();
    assert.ok(lastPullBody.freeSlots > 0, `host resumes pulling with free slots after retries finish, got freeSlots=${lastPullBody.freeSlots}`);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
