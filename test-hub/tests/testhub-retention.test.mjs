// TestHub 工作目录与测试数据/临时文件保留清理测试：
// - 设置默认 3 天、工作目录默认 D:\.runtime\testhub\work（可修改并下发持久化）、保留天数与工作目录校验、epoch 语义；
// - 清理逻辑共用且两边都清：工作目录 evidence/checkouts 按保留天数，工作目录 tmp 与 <系统tmp>/testhub 与旧 dreamtown-e2e-* 按临时规则（holder 活进程保护 + 短保护期）；
// - 安全边界：拒绝根/.git/跨平台错误路径、不穿透 junction/symlink、保护 activePaths 与热备路径、绝不碰系统 tmp 其它目录；
// - Hub 接口鉴权/校验、health ACK dataRetention 下发、Hub 自身证据/bundle/临时清理、runAgent 端到端工作目录切换持久化与临时环境变量收口。
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { start } from '../server.mjs';
import { createSocket } from '../socket.mjs';
import {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_WORK_DIR_WIN,
  RETENTION_SWEEP_INTERVAL_MS,
  createRetentionStore,
  defaultAgentTempSweepTargets,
  resolveEffectiveWorkDir,
  shouldRunAgentSweep,
  sweepHubTestData,
  sweepTestDataRoots,
  sweepTestDataRootsAsync,
  testhubTempRoot,
  validateWorkDirInput,
} from '../retention.mjs';
import { runAgent } from '../testagent/agent.mjs';

function makeScope(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ } });
  return dir;
}

function writeAt(path, content, dateMs) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (dateMs !== undefined) {
    const sec = dateMs / 1000;
    utimesSync(path, sec, sec);
    utimesSync(dirname(path), sec, sec);
  }
}

async function eventually(check, timeoutMs = 6000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test('retention store defaults (3 days, default workDir), workDir update/reset, persistence and validation', (t) => {
  const dir = makeScope(t, 'ret-store-');
  const s1 = createRetentionStore({ dir });
  assert.equal(DEFAULT_RETENTION_DAYS, 3);
  assert.equal(DEFAULT_WORK_DIR_WIN, 'D:\\.runtime\\testhub\\work');
  assert.equal(s1.get().retentionDays, 3);
  assert.equal(s1.get().workDir, null);

  const customWd = join(dir, 'custom-work');
  const r1 = s1.update({ workDir: customWd });
  assert.equal(r1.workDir, resolve(customWd));
  assert.equal(r1.epoch, 2, 'workDir change bumps epoch');
  assert.equal(s1.directive().workDir, resolve(customWd));

  // 持久化跨实例恢复
  const s2 = createRetentionStore({ dir });
  assert.equal(s2.get().workDir, resolve(customWd));
  assert.equal(s2.get().retentionDays, 3);
  assert.equal(s2.get().epoch, 2);

  // 同值不增 epoch；重置默认 workDir=null 增 epoch
  assert.equal(s2.update({ workDir: customWd }).epoch, 2);
  const reset = s2.update({ workDir: null });
  assert.equal(reset.workDir, null);
  assert.equal(reset.epoch, 3);

  for (const bad of ['relative/dir', '   ', join(dir, '.git', 'work')]) {
    assert.throws(() => s2.update({ workDir: bad }));
  }
  if (process.platform === 'win32') assert.throws(() => validateWorkDirInput('D:\\'), /root/);
  else assert.throws(() => validateWorkDirInput('/'), /root|invalid workDir/);

  // testhubTempRoot 幂等：basename 为 testhub，二次调用不嵌套
  const baseEnv = { TMPDIR: join(dir, 'sys-tmp'), TEMP: join(dir, 'sys-tmp'), TMP: join(dir, 'sys-tmp') };
  const tr = testhubTempRoot(baseEnv);
  assert.equal(basename(tr).toLowerCase(), 'testhub');
  assert.equal(testhubTempRoot({ TMPDIR: tr, TEMP: tr, TMP: tr }), tr);
});

test('Hub /v1/data-retention settings (days + workDir), health ACK directive and agentCleanup on nodes', async (t) => {
  const baseDir = makeScope(t, 'ret-hub-');
  const repoDir = join(baseDir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const adminToken = randomBytes(24).toString('hex');
  const agentToken = randomBytes(24).toString('hex');
  const hubSweeps = [];
  const svc = await start({
    dir: join(baseDir, 'hub'), port: 0, adminToken,
    agents: { 'pc-ret': agentToken },
    repos: { repo: { path: repoDir, profile: 'node' } },
  }, {
    autoProvisionToolchain: false,
    disableRetentionTimer: true,
    agentRelease: { version: 'dev' },
    sweepHubTestDataImpl: async (args) => { hubSweeps.push(args); return { evidenceRemoved: 0 }; },
  });
  t.after(async () => { await svc.close(); });
  const baseUrl = `http://127.0.0.1:${svc.server.address().port}`;
  const adminH = { authorization: `Bearer ${adminToken}` };

  assert.equal((await fetch(`${baseUrl}/v1/data-retention`)).status, 401);
  const init = await (await fetch(`${baseUrl}/v1/data-retention`, { headers: adminH })).json();
  assert.equal(init.retentionDays, 3);

  const sock = createSocket({ baseUrl, token: agentToken });
  t.after(() => sock.close());
  const sessionId = randomUUID();
  const hr1 = await sock.call('health', {
    sessionId, cpuPercent: 10, busy: false,
    dataCleanup: { at: '2026-12-28T08:00:00.000Z', removedCount: 4, errors: 0 },
  }, { timeoutMs: 10_000 });
  assert.equal(hr1.dataRetention?.days, 3);
  assert.ok('workDir' in hr1.dataRetention, 'directive carries workDir field');

  const customWd = join(baseDir, 'new-agent-work');
  const p1 = await fetch(`${baseUrl}/v1/data-retention`, {
    method: 'POST', headers: { ...adminH, 'content-type': 'application/json' },
    body: JSON.stringify({ retentionDays: 6, workDir: customWd }),
  });
  assert.equal(p1.status, 200);
  const body1 = await p1.json();
  assert.equal(body1.retentionDays, 6);
  assert.equal(body1.workDir, resolve(customWd));
  assert.equal(body1.epoch, init.epoch + 1);
  await eventually(() => hubSweeps.length === 1, 3000, 'hub sweep triggered after settings change');

  const hr2 = await sock.call('health', { sessionId, cpuPercent: 11, busy: false, dataCleanup: { at: '2026-12-28T08:01:00.000Z', removedCount: 4, errors: 0 } }, { timeoutMs: 10_000 });
  assert.equal(hr2.dataRetention.days, 6);
  assert.equal(hr2.dataRetention.workDir, resolve(customWd));

  for (const bad of [{ retentionDays: 0 }, { workDir: 'not-absolute' }, { workDir: join(baseDir, '.git', 'x') }, { workDir: 123 }, { foo: 1 }]) {
    const r = await fetch(`${baseUrl}/v1/data-retention`, {
      method: 'POST', headers: { ...adminH, 'content-type': 'application/json' }, body: JSON.stringify(bad),
    });
    assert.equal(r.status, 400, `rejected ${JSON.stringify(bad)}`);
  }

  const nodes = await (await fetch(`${baseUrl}/v1/nodes`, { headers: adminH })).json();
  const node = (Array.isArray(nodes) ? nodes : []).find((n) => (n.machineId || n.id) === 'pc-ret');
  assert.equal(node?.agentCleanup?.removedCount, 4);
});

test('sweepTestDataRoots cleans BOTH current & default workDirs by days AND temp roots by temp rules with one shared engine', (t) => {
  const base = makeScope(t, 'ret-roots-');
  const w1 = join(base, 'cur-work');
  const w2 = join(base, 'default-work');
  const tempDir = join(base, 'sys-tmp', 'testhub'); // 名字必须是 testhub（临时专用目录约束）
  const sysTmp = join(base, 'sys-tmp');
  const outside = join(base, 'sentinel-outside');
  writeAt(join(outside, 'keep.txt'), 'ok', Date.now() - 10 * 86400_000);

  const now = Date.now();
  const dOld = now - 5 * 86400_000; // 5 天前（超 3 天保留期）
  const dFresh = now - 1 * 86400_000; // 1 天前（保留期内）
  const d3h = now - 3 * 3600_000; // 3 小时前（超临时 2h 短保护期，但未超 3 天）

  // 工作目录 1：旧证据删、新证据留、3h 的 tmp 子目录按临时规则删
  writeAt(join(w1, 'evidence', 'old-run', 'f.txt'), 'x', dOld);
  writeAt(join(w1, 'evidence', 'fresh-run', 'f.txt'), 'x', dFresh);
  writeAt(join(w1, 'evidence', 'active-run', 'f.txt'), 'x', dOld);
  writeAt(join(w1, 'tmp', 't-3h', 'f.txt'), 'x', d3h);
  writeAt(join(w1, 'tmp', 't-10min', 'f.txt'), 'x', now - 10 * 60_000);

  // 工作目录 2（默认/旧工作目录）：同样被清理（证明两边都扫）；带 junction 到外部哨兵不穿透
  writeAt(join(w2, 'evidence', 'old-w2', 'f.txt'), 'x', dOld);
  const oldSha = join(w2, 'checkouts', 'xiaowang', 'a'.repeat(40));
  writeAt(join(oldSha, '.git', 'HEAD'), 'ref: x\n', dOld);
  writeAt(join(oldSha, 'sub', 'b.txt'), 'x', dOld);
  symlinkSync(outside, join(oldSha, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  writeAt(join(w2, 'checkouts', 'xiaowang', 'slot-old', 'x.txt'), 'x', dOld);
  writeAt(join(w2, 'checkouts', 'xiaowang', 'b'.repeat(40), 'sub', 'x.txt'), 'x', dFresh);

  // <系统tmp>/testhub：holder 活着必留（即使很老）；holder 死 + 超 2h 即清（临时文件不等 3 天）
  writeAt(join(tempDir, 'live-holder', 'f.txt'), 'x', dOld);
  writeAt(join(tempDir, 'live-holder', 'holder.json'), JSON.stringify({ pid: process.pid }), dOld);
  writeAt(join(tempDir, 'dead-holder', 'f.txt'), 'x', d3h);
  writeAt(join(tempDir, 'dead-holder', 'holder.json'), JSON.stringify({ pid: 99999999 }), d3h);
  writeAt(join(tempDir, 'young-no-holder', 'f.txt'), 'x', now - 5 * 60_000);

  // 系统 tmp 根：只清 dreamtown-e2e-* 历史孤儿，绝不碰其它目录
  writeAt(join(sysTmp, 'dreamtown-e2e-dead01', 'f.txt'), 'x', d3h);
  writeAt(join(sysTmp, 'dreamtown-e2e-dead01', 'holder.json'), JSON.stringify({ pid: 99999999 }), d3h);
  writeAt(join(sysTmp, 'some-other-temp-dir', 'f.txt'), 'x', dOld);

  // 目录内新增文件/链接会把父目录 mtime 刷新为当前时间：清理按候选目录根 mtime 判龄，这里把所有候选根目录显式回拨
  const backdateRoot = (dirPath, ms) => { const sec = ms / 1000; utimesSync(dirPath, sec, sec); };
  for (const d of [
    join(w1, 'evidence', 'old-run'),
    join(w2, 'evidence', 'old-w2'),
    oldSha,
    join(w2, 'checkouts', 'xiaowang', 'slot-old'),
    join(tempDir, 'live-holder'),
  ]) backdateRoot(d, dOld);
  for (const d of [
    join(w1, 'tmp', 't-3h'),
    join(tempDir, 'dead-holder'),
    join(sysTmp, 'dreamtown-e2e-dead01'),
  ]) backdateRoot(d, d3h);
  backdateRoot(join(w1, 'tmp', 't-10min'), now - 10 * 60_000);
  backdateRoot(join(tempDir, 'young-no-holder'), now - 5 * 60_000);

  const r = sweepTestDataRoots({
    workDirs: [w1, w2], tempRoots: [tempDir], legacyTmpRoots: [sysTmp],
    retentionDays: 3, tempMinAgeMs: 2 * 3600_000,
    activePaths: [join(w1, 'evidence', 'active-run')],
    now,
  });
  assert.equal(r.errors, 0, `sweep errors: ${JSON.stringify(r)}`);

  assert.equal(existsSync(join(w1, 'evidence', 'old-run')), false);
  assert.equal(existsSync(join(w1, 'evidence', 'fresh-run')), true);
  assert.equal(existsSync(join(w1, 'evidence', 'active-run')), true);
  assert.equal(existsSync(join(w1, 'tmp', 't-3h')), false, 'work tmp/ follows temp rule (3h old removed)');
  assert.equal(existsSync(join(w1, 'tmp', 't-10min')), true, 'work tmp/ inside short guard kept');

  assert.equal(existsSync(join(w2, 'evidence', 'old-w2')), false, 'default/old workDir also cleaned');
  assert.equal(existsSync(oldSha), false);
  assert.equal(existsSync(join(w2, 'checkouts', 'xiaowang', 'slot-old')), false);
  assert.equal(existsSync(join(w2, 'checkouts', 'xiaowang', 'b'.repeat(40))), true);

  assert.equal(existsSync(join(tempDir, 'live-holder')), true, 'alive holder temp dir never removed');
  assert.equal(existsSync(join(tempDir, 'dead-holder')), false, 'dead holder temp dir cleaned by temp rule');
  assert.equal(existsSync(join(tempDir, 'young-no-holder')), true, 'temp dir inside 2h guard kept');
  assert.equal(existsSync(join(sysTmp, 'dreamtown-e2e-dead01')), false, 'legacy dreamtown orphan removed');
  assert.equal(existsSync(join(sysTmp, 'some-other-temp-dir')), true, 'unrelated system tmp dir untouched');
  assert.equal(existsSync(join(outside, 'keep.txt')), true, 'junction target outside untouched');
  assert.ok(r.workRemovedCount >= 3 && r.tempRemovedCount >= 3);
});

test('sweepHubTestData uses shared temp cleanup and cleans old evidence/bundles', (t) => {
  const dir = makeScope(t, 'ret-hubsweep-');
  const now = Date.now();
  const oldMs = now - 10 * 86400_000;
  const oldId = 'a'.repeat(64), activeId = 'b'.repeat(64);
  writeAt(join(dir, 'evidence', oldId, 'e.md'), 'x', oldMs);
  writeAt(join(dir, 'evidence', activeId, 'e.md'), 'x', oldMs);
  writeAt(join(dir, 'bundles', 'old.bundle'), 'b', oldMs);
  writeAt(join(dir, 'bundles', 'new.bundle'), 'b', now);

  const tempDir = join(dir, 'sys-tmp', 'testhub');
  writeAt(join(tempDir, 'stale-tmp', 'x'), 'x', now - 5 * 3600_000);

  const r = sweepHubTestData({
    dir, retentionDays: 3, now, isUnitActive: (id) => id === activeId,
    tempRoots: [tempDir], tempMinAgeMs: 2 * 3600_000,
  });
  assert.equal(r.evidenceRemoved, 1);
  assert.equal(r.bundlesRemoved, 1);
  assert.equal(r.tempRemoved, 1);
  assert.ok(!existsSync(join(tempDir, 'stale-tmp')));
});

test('runAgent applies Hub workDir setting (persisted to configFile) and sets TMP/TEMP/E2E_SCRATCH_ROOT to system tmp testhub', { timeout: 60000 }, async (t) => {
  const base = makeScope(t, 'ret-agent-v2-');
  const initialWork = join(base, 'initial-work');
  const newWork = join(base, 'hub-assigned-work');
  const checkoutDir = join(initialWork, 'checkouts', 'demo', 'co');
  mkdirSync(checkoutDir, { recursive: true });
  const configFile = join(base, 'agent.json');
  writeFileSync(configFile, JSON.stringify({ dir: initialWork, machineId: 'pc-v2' }), 'utf8');

  const sweepCalls = [];
  let directiveEpoch = 100;
  let healthCount = 0;
  let pullCount = 0;
  const childEnvFile = join(base, 'child-env.json');
  const external = new AbortController();
  t.after(() => external.abort());

  const offer = {
    ledgerUnitId: randomBytes(32).toString('hex'),
    epoch: 0, attempt: 1, token: randomBytes(24).toString('hex'),
    repo: 'demo', branch: 'main', sha: 'a'.repeat(40),
    file: 'e2e/probe.spec.ts', files: ['e2e/probe.spec.ts'], kind: 'game-e2e', delivery: 'auto',
  };
  const js = [
    'const fs=require("node:fs");',
    `fs.writeFileSync(${JSON.stringify(childEnvFile)}, JSON.stringify({tmp:process.env.TMP,temp:process.env.TEMP,scratch:process.env.E2E_SCRATCH_ROOT}));`,
  ].join('');

  await runAgent({
    url: 'http://127.0.0.1:1/testhub', token: 'tok', machineId: 'pc-v2', dir: initialWork,
    repos: { demo: { path: base, profile: 'node' } },
  }, false, {
    signal: external.signal,
    configFile,
    detectGpu: async () => null,
    detectCamera: async () => null,
    autoProvisionToolchain: false,
    rpc: { call: async () => ({ ok: true }), close() {} },
    leasePool: { run: (fn) => fn({}), close: async () => {} },
    prepare: async () => checkoutDir,
    commandFor: () => ({ exe: process.execPath, args: ['-e', js] }),
    sweepTestDataRoots: async (args) => {
      sweepCalls.push(args);
      return { removedCount: 2, errors: 0, at: new Date().toISOString() };
    },
    postApi: async (path, body) => {
      if (path === '/v1/agent/health') {
        healthCount += 1;
        // 第 2 次心跳起下发新工作目录，第 3 次心跳再变一次 epoch 触发第二轮清理
        const wd = healthCount >= 2 ? newWork : null;
        if (healthCount >= 3) directiveEpoch = 101;
        return { ok: true, dataRetention: { days: 5, workDir: wd, defaultWorkDir: DEFAULT_WORK_DIR_WIN, epoch: directiveEpoch, sweepEveryMs: 30 * 60_000 } };
      }
      if (path === '/v1/agent/pull') {
        pullCount += 1;
        if (healthCount >= 3 && sweepCalls.length >= 2 && existsSync(childEnvFile)) setTimeout(() => external.abort(), 20);
        return { ok: true, offer: pullCount === 1 ? offer : null };
      }
      return { ok: true };
    },
  });

  // 第一次心跳 epoch 100 触发一次；第三次心跳 epoch 101 + 新 workDir 再触发一次（第二次同 epoch 不重复）
  assert.equal(sweepCalls.length, 2, `expected 2 sweeps for 2 epochs, got ${sweepCalls.length}`);
  assert.equal(sweepCalls[0].retentionDays, 5);
  assert.ok(sweepCalls[1].workDirs.map((s) => resolve(s)).includes(resolve(newWork)), 'sweep workDirs includes new active workDir');
  assert.ok(sweepCalls[1].workDirs.map((s) => resolve(s)).includes(resolve(initialWork)), 'sweep workDirs also includes initial/default workDir (两边都清理)');

  // configFile 持久化已写入新工作目录
  const savedCfg = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.equal(resolve(savedCfg.dir), resolve(newWork));

  // 子进程 TMP/TEMP/E2E_SCRATCH_ROOT 全部等于 <系统tmp>/testhub，且不等于工作目录内
  const childEnv = JSON.parse(readFileSync(childEnvFile, 'utf8'));
  assert.equal(basename(childEnv.scratch).toLowerCase(), 'testhub');
  assert.equal(childEnv.tmp, childEnv.temp);
  assert.equal(childEnv.temp, childEnv.scratch);
  const relToInit = relative(resolve(initialWork), resolve(childEnv.scratch));
  assert.ok(relToInit.startsWith('..'), 'scratch is in system tmp testhub dir, not under work dir');

  const tmpEnvBase = process.platform === 'win32' ? 'D:\\tmp-base' : '/x/tmp';
  const targets = defaultAgentTempSweepTargets({ TMPDIR: tmpEnvBase, TEMP: tmpEnvBase, TMP: tmpEnvBase });
  assert.equal(basename(targets.tempRoots[0]).toLowerCase(), 'testhub');
  assert.equal(typeof shouldRunAgentSweep, 'function');
  assert.equal(shouldRunAgentSweep({ days: 3, epoch: 1 }, { lastEpoch: null, lastRunAt: 0, inFlight: false }), true);
});

test('retention periodic sweep runs once per day (24h) while epoch changes still sweep immediately', (t) => {
  const dir = makeScope(t, 'ret-interval-');
  assert.equal(RETENTION_SWEEP_INTERVAL_MS, 24 * 60 * 60_000);
  const s = createRetentionStore({ dir });
  assert.equal(s.directive().sweepEveryMs, 24 * 60 * 60_000);

  const t0 = 1_700_000_000_000;
  const st = { lastEpoch: 1, lastRunAt: t0, inFlight: false };
  const d = { days: 3, epoch: 1, sweepEveryMs: RETENTION_SWEEP_INTERVAL_MS };
  assert.equal(shouldRunAgentSweep(d, st, t0 + 30 * 60_000), false, '30 分钟时不触发周期清理');
  assert.equal(shouldRunAgentSweep(d, st, t0 + 23 * 3600_000 + 59 * 60_000), false, '未满 24 小时不触发周期清理');
  assert.equal(shouldRunAgentSweep(d, st, t0 + 24 * 3600_000), true, '满 24 小时触发一次周期清理');
  assert.equal(shouldRunAgentSweep({ ...d, epoch: 2 }, st, t0 + 60_000), true, '设置变更/runNow 使 epoch 递增仍立即清理');
});

test('dashboard exposes global settings entry with workDir and days controls whitelisted', async () => {
  const { fileURLToPath } = await import('node:url');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const html = readFileSync(join(root, 'test-hub', 'dashboard.html'), 'utf8');
  const js = readFileSync(join(root, 'test-hub', 'dashboard.js'), 'utf8');
  assert.ok(html.includes('id="btn-hub-settings"'));
  assert.ok(js.includes('workDirInput') && js.includes('./v1/data-retention'));
  assert.ok(html.includes('Game Server（正式服）') && !html.includes('Game Server（含前端）'), '部署标签显示 Game Server（正式服）');
  assert.ok(!js.includes('平时每 30 分钟') && js.includes('平时每 24 小时'), '看板清理频率说明与 24 小时周期一致');
  const m = /const SETTINGS_WRITE_PATH_RE = (\/[^\n]+\/);/.exec(js);
  assert.ok(m);
  const re = eval(m[1]);
  assert.equal(re.test('./v1/data-retention'), true);
  assert.equal(re.test('./v1/data-retention/evil'), false);
  assert.equal(re.test('./v1/nodes/pc-1/policy'), true, '本机 workDir 覆盖复用已白名单的 /policy 写入口');
  assert.ok(
    js.includes('全局默认跑测试目录') && js.includes('本机跑测试目录（本机覆盖，留空跟随全局默认）')
      && js.includes('policyBody.workDir') && js.includes('node.workDirCustom'),
    '顶部设置只标全局默认目录，物理机设置弹框提供本机覆盖编辑',
  );
});

test('resolveEffectiveWorkDir 优先级：本机覆盖 > 全局默认 > 兜底默认；空串/null 视为未设置', () => {
  assert.equal(resolveEffectiveWorkDir('E:\\own', 'D:\\global', 'D:\\def'), 'E:\\own');
  assert.equal(resolveEffectiveWorkDir(null, 'D:\\global', 'D:\\def'), 'D:\\global');
  assert.equal(resolveEffectiveWorkDir('', '  ', 'D:\\def'), 'D:\\def');
  assert.equal(resolveEffectiveWorkDir(null, null, null), null);
});

test('runAgent 接收单机 workDir 覆盖后切换并写回 agent.json；覆盖清除（workDir=null）恢复 directive.defaultWorkDir', { timeout: 30000 }, async (t) => {
  const base = makeScope(t, 'ret-wd-revert-');
  const defaultWd = join(base, 'workroots', 'default');
  const customWd = join(base, 'workroots', 'custom');
  const initialWd = join(base, 'workroots', 'initial');
  const configFile = join(base, 'agent.json');
  writeFileSync(configFile, JSON.stringify({ dir: initialWd, machineId: 'pc-wd' }), 'utf8');

  const external = new AbortController();
  t.after(() => external.abort());
  let phase = 0;
  let healthCount = 0;
  const workDirsSeen = [];
  const dirSeenAtHealth = [];

  await runAgent({
    url: 'http://127.0.0.1:1/testhub', token: 'tok', machineId: 'pc-wd', dir: initialWd,
    repos: { demo: { path: base, profile: 'node' } },
  }, false, {
    signal: external.signal,
    configFile,
    detectGpu: async () => null,
    detectCamera: async () => null,
    autoProvisionToolchain: false,
    leasePool: { run: (fn) => fn({}), close: async () => {} },
    prepare: async () => base,
    commandFor: () => ({ exe: process.execPath, args: ['-e', 'process.exit(0)'] }),
    sweepTestDataRoots: async (args) => { workDirsSeen.push(...(args.workDirs || [])); return { removedCount: 0, errors: 0, at: new Date().toISOString() }; },
    postApi: async (path, body) => {
      if (path === '/v1/agent/health') {
        healthCount += 1;
        dirSeenAtHealth.push(body.workDir);
        // 第 1 跳：本机覆盖 customWd；第 2 跳起：覆盖清除（workDir=null，回退 defaultWorkDir）
        const wd = phase === 0 ? customWd : null;
        if (healthCount >= 1) phase = 1;
        const epoch = healthCount === 1 ? 10 : 11;
        return { ok: true, dataRetention: { days: 3, workDir: wd, defaultWorkDir: defaultWd, epoch, sweepEveryMs: 30 * 60_000 } };
      }
      if (path === '/v1/agent/pull') {
        if (healthCount >= 2 && workDirsSeen.length >= 2 && resolve(JSON.parse(readFileSync(configFile, 'utf8')).dir) === resolve(defaultWd)) {
          setTimeout(() => external.abort(), 20);
        }
        return { ok: true, offer: null };
      }
      return { ok: true };
    },
  });

  assert.ok(dirSeenAtHealth[0] === initialWd || dirSeenAtHealth.includes(customWd), '心跳如实上报当前工作目录');
  assert.ok(dirSeenAtHealth.includes(customWd), `期间切到了本机覆盖目录 customWd：${JSON.stringify(dirSeenAtHealth)}`);
  const saved = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.equal(resolve(saved.dir), resolve(defaultWd), '覆盖清除后持久化恢复到 directive.defaultWorkDir（而非旧 customWd）');
  assert.ok(workDirsSeen.some((d) => resolve(d) === resolve(customWd)), '清理扫描覆盖过曾用过的自定义工作目录');
});


test('5 个漏点收口核对：work 与 Hub 的 bundles/<repo>/*.bundle 都按保留天数清理，legacy tmp 覆盖多 tmp 变量且去重', (t) => {
  const base = makeScope(t, 'ret-5leaks-');
  const now = Date.now();
  const oldMs = now - 10 * 24 * 3600 * 1000;
  const freshMs = now - 1 * 3600 * 1000;

  // 漏点 1+2：workDir 下 checkouts/<repo>/<sha 非 slot->、孤儿 slot- 与 evidence 都按保留天数清
  const wd = join(base, 'work');
  writeAt(join(wd, 'checkouts', 'xiaowang', 'b'.repeat(40), 'file.txt'), 'x', oldMs);
  writeAt(join(wd, 'checkouts', 'xiaowang', 'slot-abc123', 'file.txt'), 'x', oldMs);
  writeAt(join(wd, 'evidence', 'run-uuid-1', 'trace.zip'), 'x', oldMs);

  // 漏点 4：workDir/bundles/<repo>/*.bundle 与 Hub <dir>/bundles/<repo>/*.bundle（超期 .bundle 删、新 .bundle 与非 .bundle 保留）
  const workOldBundle = join(wd, 'bundles', 'xiaowang', 'old1.bundle');
  writeAt(workOldBundle, 'old', oldMs);
  const workNewBundle = join(wd, 'bundles', 'xiaowang', 'new1.bundle');
  writeAt(workNewBundle, 'new', freshMs);

  const hubDir = join(base, 'hub-state');
  const hubOldSub = join(hubDir, 'bundles', 'xiaowang', `${'c'.repeat(40)}--${'d'.repeat(40)}.bundle`);
  writeAt(hubOldSub, 'old-bundle', oldMs);
  const hubOldTop = join(hubDir, 'bundles', `${'e'.repeat(40)}.bundle`);
  writeAt(hubOldTop, 'old-top', oldMs);
  const hubKeepTxt = join(hubDir, 'bundles', 'xiaowang', 'notes.txt');
  writeAt(hubKeepTxt, 'keep', oldMs);
  const hubEvidenceOld = join(hubDir, 'evidence', 'f'.repeat(64), 'report.json');
  writeAt(hubEvidenceOld, '{}', oldMs);

  // 把目录本身 mtime 也改老（writeAt 改了父目录 mtime，确保外层目录 mtime 判定一致）
  const backdateDir = (d) => { const s = oldMs / 1000; utimesSync(d, s, s); };
  backdateDir(join(wd, 'checkouts', 'xiaowang', 'b'.repeat(40)));
  backdateDir(join(wd, 'checkouts', 'xiaowang', 'slot-abc123'));
  backdateDir(join(wd, 'evidence', 'run-uuid-1'));
  backdateDir(join(hubDir, 'evidence', 'f'.repeat(64)));

  const r = sweepTestDataRoots({ workDirs: [wd], retentionDays: 3, tempMinAgeMs: 2 * 3600_000, now });
  assert.ok(r.removedCount >= 3, `sweepTestDataRoots removed old sha/slot/evidence: ${JSON.stringify(r)}`);
  assert.equal(existsSync(workOldBundle), false, 'work 下超期 bundle 已清');
  assert.equal(existsSync(workNewBundle), true, 'work 下新 bundle 保留');

  const h = sweepHubTestData({ dir: hubDir, retentionDays: 3, isUnitActive: () => false, now });
  assert.equal(existsSync(hubOldSub), false, 'Hub bundles/<repo>/ 超期 bundle 已清');
  assert.equal(existsSync(hubOldTop), false, 'Hub bundles/ 顶层超期 bundle 已清');
  assert.equal(existsSync(hubKeepTxt), true, '非 .bundle 文件不动');
  assert.equal(existsSync(hubEvidenceOld), false, 'Hub 超期非活跃 evidence 已清');
  assert.ok(h.bundlesRemoved >= 2);

  // 漏点 3：legacyTmpRoots 同时覆盖 TMPDIR 与 TEMP/TMP 不同根，且不包含 testhub 自身
  const t1 = join(base, 'tmp-one');
  const t2 = join(base, 'tmp-two');
  const tg = defaultAgentTempSweepTargets({ TMPDIR: t1, TEMP: t2, TMP: t2 });
  const legacy = tg.legacyTmpRoots.map((x) => resolve(x));
  assert.ok(legacy.includes(resolve(t1)) && legacy.includes(resolve(t2)), `legacyTmpRoots covers TMPDIR and TEMP roots: ${JSON.stringify(legacy)}`);
  assert.equal(new Set(legacy).size, legacy.length, 'legacyTmpRoots deduplicated');
  assert.ok(!legacy.includes(resolve(tg.tempRoots[0])), 'legacyTmpRoots does not duplicate testhub temp root');
  assert.equal(tg.tempRoots.length, 1);
  assert.equal(basename(tg.tempRoots[0]).toLowerCase(), 'testhub');
});


test('sweepTestDataRoots 能清掉含只读 git pack/.idx 文件的旧检出与超龄 work/tmp 临时目录（Windows 只读 EPERM 回归）', async (t) => {
  const { chmodSync } = await import('node:fs');
  const base = makeScope(t, 'ret-readonly-');
  const now = Date.now();
  const dOld = now - 5 * 86400_000;
  const wd = join(base, 'work');

  const oldCo = join(wd, 'checkouts', 'xiaowang', '9'.repeat(40));
  const oldTmp = join(wd, 'tmp', 'xiaowang-deadbeef-fixture');
  for (const rootDir of [oldCo, oldTmp]) {
    const packDir = join(rootDir, '.git', 'objects', 'pack');
    writeAt(join(packDir, 'pack-a.idx'), 'idx', dOld);
    writeAt(join(packDir, 'pack-a.pack'), 'pack', dOld);
    for (const f of ['pack-a.idx', 'pack-a.pack']) {
      chmodSync(join(packDir, f), 0o444); // git 在 Windows 上给 pack 文件置只读位
    }
  }
  // 所有文件与目录写完后再回拨 mtime（避免写文件刷新父目录 mtime）
  for (const p of [join(oldCo, '.git', 'objects', 'pack'), join(oldCo, '.git', 'objects'), join(oldCo, '.git'), oldCo,
    join(oldTmp, '.git', 'objects', 'pack'), join(oldTmp, '.git', 'objects'), join(oldTmp, '.git'), oldTmp]) {
    const s = dOld / 1000;
    utimesSync(p, s, s);
  }

  const r = sweepTestDataRoots({ workDirs: [wd], retentionDays: 3, tempMinAgeMs: 2 * 3600_000, now });
  assert.equal(r.errors, 0, `read-only git pack files must be removed without errors: ${JSON.stringify(r)}`);
  assert.equal(existsSync(oldCo), false, 'old checkout with read-only pack removed');
  assert.equal(existsSync(oldTmp), false, 'old work/tmp dir with read-only pack removed');
  assert.ok(r.removedCount >= 2);
});

test('sweepTestDataRootsAsync 在 Worker 线程执行同一清理引擎清理超期目录并返回统计', async (t) => {
  const base = makeScope(t, 'ret-async-real-');
  const staleEvidence = join(base, 'evidence', 'a'.repeat(64));
  const staleTmp = join(base, 'tmp', 'stale-job-tmp');
  writeAt(join(staleEvidence, 'log.txt'), 'old evidence', Date.now() - 10 * 24 * 3600_000);
  writeAt(join(staleTmp, 'tmp.txt'), 'old tmp', Date.now() - 10 * 24 * 3600_000);

  const r = await sweepTestDataRootsAsync({
    workDirs: [base], tempRoots: [], legacyTmpRoots: [],
    retentionDays: 3, tempMinAgeMs: 0, activePaths: [],
  });
  assert.equal(r.errors, 0, `异步 Worker 清理无错误：${JSON.stringify(r)}`);
  assert.ok(r.removedCount >= 2, `超期 evidence 与 tmp 子目录都被清理：${JSON.stringify(r)}`);
  assert.equal(existsSync(staleEvidence), false);
  assert.equal(existsSync(staleTmp), false);
  assert.equal(typeof r.at, 'string');
});

test('sweepTestDataRootsAsync 在 Worker 内同步阻塞/Atomics.wait 期间不卡主事件循环心跳定时器', async () => {
  const { Worker } = await import('node:worker_threads');
  // 真实 Worker 线程同步阻塞 800ms：主线程定时器必须照常跳动（证明隔离生效）
  const blockingWorkerCode = [
    "const { parentPort } = require('node:worker_threads');",
    'const sab = new SharedArrayBuffer(4);',
    'Atomics.wait(new Int32Array(sab), 0, 0, 800);',
    "parentPort.postMessage({ ok: true, result: { removedCount: 0, errors: 0, at: new Date().toISOString() } });",
  ].join('\n');
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 25);
  try {
    const r = await sweepTestDataRootsAsync({}, {
      timeoutMs: 10_000,
      workerFactory: () => new Worker(blockingWorkerCode, { eval: true }),
    });
    assert.equal(r.removedCount, 0);
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks >= 5, `Worker 阻塞 800ms 期间主事件循环定时器应持续跳动（ticks=${ticks}）`);
});

function fakeWorkerHandle() {
  const listeners = new Map();
  const w = {
    terminated: false,
    unref() {},
    once(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
    removeAllListeners() { listeners.clear(); },
    terminate() { w.terminated = true; return Promise.resolve(0); },
  };
  return w;
}

test('sweepTestDataRootsAsync 超时与外部 signal abort 都会终止 Worker 且不永久挂起', async () => {
  const w1 = fakeWorkerHandle();
  await assert.rejects(
    sweepTestDataRootsAsync({}, { timeoutMs: 50, workerFactory: () => w1 }),
    /sweep timed out|timed out/,
  );
  assert.equal(w1.terminated, true, '超时后 Worker 已 terminate');

  const w2 = fakeWorkerHandle();
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(
    sweepTestDataRootsAsync({}, { timeoutMs: 10_000, signal: ac.signal, workerFactory: () => w2 }),
    (e) => e && e.code === 'ABORTED' && e.aborted === true,
  );
  assert.equal(w2.terminated, true, 'abort 后 Worker 已 terminate');

  const pre = new AbortController();
  pre.abort();
  let factoryCalled = false;
  await assert.rejects(
    sweepTestDataRootsAsync({}, { signal: pre.signal, workerFactory: () => { factoryCalled = true; return fakeWorkerHandle(); } }),
    (e) => e && e.code === 'ABORTED',
  );
  assert.equal(factoryCalled, false, '预先 abort 时不拉起 Worker');
});
