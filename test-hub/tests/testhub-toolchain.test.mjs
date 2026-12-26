import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { start } from '../server.mjs';
import {
  GIT_TOOLCHAIN,
  ensureWindowsGitToolchain,
  readInstalledToolchain,
  activateInstalledToolchain,
  resetActiveToolchainForTests,
  getActiveToolchain,
  gitBinary,
  toolchainEnv,
} from '../toolchain.mjs';

const key = (n = 24) => randomBytes(n).toString('hex');

function makeScope(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ } });
  return dir;
}

const sha256Of = (buf) => createHash('sha256').update(buf).digest('hex');

async function fakeExtract(archivePath, stagingDir) {
  // 模拟解压出 cmd/git.exe、usr/bin/bash.exe、usr/bin/tar.exe（内容只是占位文本，不会被执行）
  for (const rel of ['cmd/git.exe', 'usr/bin/bash.exe', 'usr/bin/tar.exe']) {
    const abs = join(stagingDir, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, 'fixture-binary');
  }
  assert.ok(existsSync(archivePath), '解压器收到已落盘校验通过的包路径');
}

test('统一工具链常量钉死官方 PortableGit 版本与 SHA256', () => {
  assert.equal(GIT_TOOLCHAIN.gitVersion, '2.56.1.windows.2');
  assert.equal(GIT_TOOLCHAIN.tag, 'v2.56.1.windows.2');
  assert.match(GIT_TOOLCHAIN.sha256, /^[a-f0-9]{64}$/);
  assert.ok(GIT_TOOLCHAIN.sizeBytes > 50 * 1024 * 1024);
  assert.ok(GIT_TOOLCHAIN.url.startsWith('https://github.com/git-for-windows/git/releases/download/'));
  assert.ok(GIT_TOOLCHAIN.assetName.endsWith('.7z.exe'));
});

test('Hub 分发接口 + TestAgent ensureWindowsGitToolchain：agent Bearer 鉴权、SHA256 校验、单飞/缓存、PATH 合并与磁盘复用', async (t) => {
  resetActiveToolchainForTests();
  t.after(() => resetActiveToolchainForTests());

  const baseDir = makeScope(t, 'tc-hub-');
  const tinyBytes = Buffer.from('FAKE-PORTABLE-GIT-ARCHIVE-' + key(16));
  const tinySpec = {
    tag: 'v9.99.0-test', gitVersion: '9.99.0-test', assetName: 'PortableGit-test-64-bit.7z.exe',
    sha256: sha256Of(tinyBytes), sizeBytes: tinyBytes.length,
    url: 'https://mock-upstream.invalid/PortableGit-test.exe',
  };

  let upstreamHits = 0;
  const toolchainFetchImpl = async (url) => {
    assert.equal(String(url), tinySpec.url);
    upstreamHits += 1;
    return new Response(tinyBytes, { status: 200 });
  };

  const adminToken = key(), agentToken = key();
  const repoDir = join(baseDir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const svc = await start({
    dir: join(baseDir, 'hub'), port: 0, adminToken,
    agents: { 'pc-tc': agentToken },
    repos: { repo: { path: repoDir, profile: 'node' } },
    toolchain: tinySpec,
    toolchainDir: join(baseDir, 'hub-toolchain'),
  }, { toolchainFetchImpl, autoProvisionToolchain: false });
  t.after(async () => { await svc.close(); });

  const hubBase = `http://127.0.0.1:${svc.server.address().port}`;

  // 鉴权：无 token / 错 token 401；agent token 与 admin token 均可读 manifest
  assert.equal((await fetch(`${hubBase}/v1/toolchain/manifest`)).status, 401);
  assert.equal((await fetch(`${hubBase}/v1/toolchain/manifest`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(`${hubBase}/v1/toolchain/windows-git`)).status, 401);
  const man = await (await fetch(`${hubBase}/v1/toolchain/manifest`, { headers: { authorization: `Bearer ${agentToken}` } })).json();
  assert.equal(man.sha256, tinySpec.sha256);
  assert.equal(man.sizeBytes, tinyBytes.length);
  assert.equal(man.tag, tinySpec.tag);

  // 两个并发 agent 安装请求：Hub 只向上游下载一次并本地缓存
  const agentToolchainDir = join(baseDir, 'agent-toolchain');
  const [r1, r2] = await Promise.all([
    ensureWindowsGitToolchain({ dir: agentToolchainDir, hubBaseUrl: hubBase, hubToken: agentToken, spec: tinySpec, extractArchive: fakeExtract, platform: 'win32' }),
    ensureWindowsGitToolchain({ dir: agentToolchainDir, hubBaseUrl: hubBase, hubToken: agentToken, spec: tinySpec, extractArchive: fakeExtract, platform: 'win32' }),
  ]);
  assert.equal(upstreamHits, 1, '并发请求经单飞与 Hub 本地缓存只回源一次');
  assert.equal(r1.root, r2.root);
  assert.ok(r1.git.endsWith(join('cmd', 'git.exe')) && r1.bash.endsWith(join('usr', 'bin', 'bash.exe')) && r1.tar.endsWith(join('usr', 'bin', 'tar.exe')));

  // 激活状态与 env 合并：gitBinary() 指向统一 git，PATH 里只有单一键且统一 bin 在最前，原系统 PATH 保留
  assert.equal(getActiveToolchain().root, r1.root);
  assert.equal(gitBinary(), r1.git);
  const merged = toolchainEnv({ Path: '/sys-root-dir', PATH: '/extra-tools-dir' });
  const pathKeys = Object.keys(merged).filter((k) => k.toLowerCase() === 'path');
  assert.equal(pathKeys.length, 1, '不产生重复 Path/PATH 键');
  const pathEntries = merged[pathKeys[0]].split(delimiter);
  assert.ok(pathEntries.includes('/sys-root-dir') && pathEntries.includes('/extra-tools-dir'), '原 PATH 条目保留');
  assert.ok(pathEntries.slice(0, 2).some((s) => s.toLowerCase() === join(r1.root, 'cmd').toLowerCase()), '统一工具链 cmd 目录在 PATH 最前');
  assert.ok(pathEntries.slice(0, 2).some((s) => s.toLowerCase() === join(r1.root, 'usr', 'bin').toLowerCase()), '统一工具链 usr/bin 在 PATH 最前');
  assert.equal(merged.SHELL, r1.bash);

  // 磁盘缓存跨进程重启复用：reset 内存后从 marker 恢复，绝不发任何网络请求
  resetActiveToolchainForTests();
  assert.equal(gitBinary(), 'git');
  let networkAfterReset = 0;
  const noNetFetch = async () => { networkAfterReset += 1; throw new Error('should not fetch'); };
  const fromDisk = await ensureWindowsGitToolchain({
    dir: agentToolchainDir, hubBaseUrl: hubBase, hubToken: agentToken, spec: tinySpec,
    extractArchive: fakeExtract, fetchImpl: noNetFetch, platform: 'win32',
  });
  assert.equal(fromDisk.root, r1.root);
  assert.equal(networkAfterReset, 0, '已安装工具链命中磁盘标记零网络请求');
  resetActiveToolchainForTests();
  assert.equal(activateInstalledToolchain(agentToolchainDir, tinySpec), true, '启动时同步激活已装工具链');

  // 非 Windows 平台纯 no-op
  resetActiveToolchainForTests();
  const posix = await ensureWindowsGitToolchain({ dir: agentToolchainDir, fetchImpl: noNetFetch, platform: 'linux', spec: tinySpec });
  assert.equal(posix.enabled, false);
  assert.equal(toolchainEnv({ PATH: '/usr/bin' }).PATH, '/usr/bin');
});

test('工具链下载安全门禁：Hub 包损坏/失败时回退 GitHub 官方源；两处均 SHA256 不符则拒绝落盘且不残留临时文件', async (t) => {
  resetActiveToolchainForTests();
  t.after(() => resetActiveToolchainForTests());

  const baseDir = makeScope(t, 'tc-sec-');
  const goodBytes = Buffer.from('GOOD-PACK-' + key(8));
  const badBytes = Buffer.from('TAMPERED-PACK-WRONG');
  const tinySpec = {
    tag: 'v8.8.8-test', gitVersion: '8.8.8-test', assetName: 'PortableGit-sec.7z.exe',
    sha256: sha256Of(goodBytes), sizeBytes: goodBytes.length, url: 'https://github.com/git-for-windows/git/releases/download/mock/PortableGit-sec.7z.exe',
  };

  // 1) Hub 返回被篡改内容 → 拒绝并回退官方 GitHub 源成功
  const calls = [];
  const fetchHubTampered = async (url) => {
    const u = String(url);
    if (u.includes('/v1/toolchain/windows-git')) { calls.push('hub'); return new Response(badBytes, { status: 200 }); }
    if (u === tinySpec.url) { calls.push('github'); return new Response(goodBytes, { status: 200 }); }
    throw new Error('unexpected ' + u);
  };
  const okRes = await ensureWindowsGitToolchain({
    dir: join(baseDir, 'case1'), hubBaseUrl: 'https://hub.example.test', hubToken: 'tok',
    spec: tinySpec, extractArchive: fakeExtract, fetchImpl: fetchHubTampered, platform: 'win32', log: () => {},
  });
  assert.ok(okRes.enabled);
  assert.deepEqual(calls, ['hub', 'github'], '先 Hub 后 GitHub 官方源回退顺序正确');

  // 2) 两处都返回篡改字节 → 抛错、标记文件不存在、.download-* 临时文件被清理
  resetActiveToolchainForTests();
  const dir2 = join(baseDir, 'case2');
  await assert.rejects(
    ensureWindowsGitToolchain({
      dir: dir2, hubBaseUrl: 'https://hub.example.test', hubToken: 'tok',
      spec: tinySpec, extractArchive: fakeExtract, fetchImpl: async () => new Response(badBytes, { status: 200 }), platform: 'win32', log: () => {},
    }),
    /校验不符/,
  );
  assert.equal(readInstalledToolchain(dir2, tinySpec), null, '校验失败的包绝不标记为已安装');
  assert.equal(getActiveToolchain(), null, '校验失败不污染进程激活状态');
  assert.equal(readdirSync(dir2).some((n) => n.startsWith('.download-')), false, '临时下载文件已清理');
});

test('看板两处交互约束：默认选中左侧列表最新第一条 + 详情含执行耗时且计算函数真实可用', () => {
  const dash = readFileSync(new URL('../dashboard.js', import.meta.url), 'utf8');
  assert.ok(dash.includes('const listTop = filteredJobsList(sortedJobs)[0] || null;'), '选中源为左侧列表当前可见的第一条');
  assert.ok(!dash.includes("sortedJobs.find((j) => j.status === 'running' || j.status === 'queued') || sortedJobs[0]"), '不再跳到下方 running/queued 批次');
  assert.ok(dash.includes('执行耗时：${batchExecDurationText(job)}'), '详情头部展示执行耗时');

  // 抽出真实 batchExecDurationText 函数体运行验证
  const m = /function batchExecDurationText\(job, nowMs = Date\.now\(\)\) \{[\s\S]*?\r?\n  \}\r?\n/.exec(dash);
  assert.ok(m, '找到 batchExecDurationText 函数定义');
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null));
  const str = (v) => (v === null || v === undefined ? '' : String(v));
  const fmtDurMs = (ms) => {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const totalSec = Math.floor(ms / 1000);
    if (totalSec < 60) return `${Math.round(ms / 1000)}s`;
    return `${Math.floor(totalSec / 60)}m${String(totalSec % 60).padStart(2, '0')}s`;
  };
  // eslint-disable-next-line no-new-func
  const fn = new Function('num', 'str', 'fmtDurMs', 'Date', m[0] + '\nreturn batchExecDurationText;')(num, str, fmtDurMs, Date);

  const t0 = 1_700_000_000_000;
  const completedJob = {
    status: 'passed', submittedAt: t0 - 10_000, finishedAt: t0 + 90_000,
    ciJobs: [
      { name: 'prepare', startedAt: new Date(t0).toISOString(), completedAt: new Date(t0 + 10_000).toISOString() },
      { name: 'u1', startedAt: new Date(t0 + 5_000).toISOString(), completedAt: new Date(t0 + 90_000).toISOString() },
    ],
  };
  assert.equal(fn(completedJob, t0 + 999_000), '1m30s', '已完成批次取最早 Job 开始到最晚 Job 结束（含 prepare）耗时');

  const runningJob = { ...completedJob, status: 'running', finishedAt: null };
  assert.ok(fn(runningJob, t0 + 59_000).includes('（进行中）') && fn(runningJob, t0 + 59_000).includes('59s'), '运行中显示已执行时长并标注进行中');

  const localTpl = new URL('../runner/test.yml', import.meta.url);
  const testYml = readFileSync(existsSync(localTpl) ? localTpl : new URL('../../.github/workflows/test.yml', import.meta.url), 'utf8');
  assert.equal((testYml.match(/runs-on: ubuntu-24\.04/g) || []).length, 3, 'GA 三个 job 固定 ubuntu-24.04 镜像基线');
  assert.ok(!testYml.includes('ubuntu-latest'), 'GA 不使用浮动 ubuntu-latest');
});

test('CLI 提效与收口：--tests-file（文本/JSON 数组）合并去重，配了 mirrorRoots 也不再拦截 feat/* 分支', async (t) => {
  const { runCli, EXIT_OK, EXIT_CLI_ERROR } = await import('../cli.mjs');
  const baseDir = makeScope(t, 'cli-tf-');
  const cfgPath = join(baseDir, 'cli.json');
  // 本机故意配置了 mirrorRoots：旧逻辑会对 feat/* 调 syncMirror 本地失败
  writeFileSync(cfgPath, JSON.stringify({ url: 'http://127.0.0.1:17999/testhub', adminToken: key(), mirrorRoots: { xiaowang: baseDir } }), 'utf8');

  const txtFile = join(baseDir, 'tests.txt');
  writeFileSync(txtFile, '# 测试列表注释\n\ngame-client/tests/unit/home/b.test.ts\ngame-client/tests/unit/home/c.test.ts\n', 'utf8');
  const jsonFile = join(baseDir, 'tests.json');
  writeFileSync(jsonFile, JSON.stringify(['game-client/tests/unit/home/c.test.ts', 'game-client/tests/e2e/home/a.spec.ts']), 'utf8');

  const seenBodies = [];
  const fakeFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/v1/jobs') && opts.method === 'POST') {
      const body = JSON.parse(String(opts.body));
      seenBodies.push({ route: '/v1/jobs', body });
      return new Response(JSON.stringify({
        id: body.id || 'job-cli-1', status: 'queued', total: body.tests.length,
        counts: { pending: body.tests.length }, units: body.tests.map((f) => ({ file: f, state: 'pending' })),
        cursor: '1-0123456789abcdef01234567', safeToWait: true,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.endsWith('/v1/estimates') && opts.method === 'POST') {
      const body = JSON.parse(String(opts.body));
      seenBodies.push({ route: '/v1/estimates', body });
      return new Response(JSON.stringify({ ok: true, estimatedLocalSeconds: 100, estimatedHubSeconds: 50, requiresTestHub: false, requiresUserConfirmation: false }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${opts.method} ${u}（不应触碰其它接口或本地 mirror）`);
  };

  const env = { ...process.env, TESTHUB_CONFIG: cfgPath };
  let out = '';
  const codeOk = await runCli([
    'submit', '--repo', 'xiaowang', '--branch', 'feat/202612-74',
    '--test', 'game-client/tests/unit/home/a.test.ts', '--test', 'game-client/tests/unit/home/b.test.ts',
    '--tests-file', txtFile,
  ], {
    env, fetch: fakeFetch, stdout: (s) => { out += s; }, stderr: (s) => { out += s; },
  });
  assert.equal(codeOk, EXIT_OK, out);
  assert.equal(seenBodies.length, 1);
  assert.deepEqual(seenBodies[0].body.branches, ['feat/202612-74']);
  assert.deepEqual(seenBodies[0].body.tests, [
    'game-client/tests/unit/home/a.test.ts',
    'game-client/tests/unit/home/b.test.ts',
    'game-client/tests/unit/home/c.test.ts',
  ], '--test 与文本 tests-file 合并去重且非 test/* 分支不触发本地 mirror 同步');

  const codeEst = await runCli(['estimate', '--repo', 'xiaowang', '--tests-file', jsonFile], {
    env, fetch: fakeFetch, stdout: () => {}, stderr: (s) => { out += s; },
  });
  assert.equal(codeEst, EXIT_OK);
  assert.deepEqual(seenBodies[1].body.tests, ['game-client/tests/unit/home/c.test.ts', 'game-client/tests/e2e/home/a.spec.ts']);

  const codeBad = await runCli(['estimate', '--tests-file', join(baseDir, 'missing.txt')], {
    env, fetch: fakeFetch, stdout: () => {}, stderr: () => {},
  });
  assert.equal(codeBad, EXIT_CLI_ERROR);
  let calledHttp = 0;
  const codeTooManyBranches = await runCli([
    'submit', '--repo', 'xiaowang',
    ...Array.from({ length: 9 }, (_, i) => ['--branch', 'b' + i]).flat(),
    '--test', 'game-client/tests/unit/home/a.test.ts',
  ], { env, fetch: async () => { calledHttp += 1; throw new Error('no http'); }, stdout: () => {}, stderr: () => {} });
  assert.equal(codeTooManyBranches, EXIT_CLI_ERROR, '超过 8 个分支在本地直接报错，不发网络请求');
  assert.equal(calledHttp, 0);
});

test('GA hostSummaries 保留最近 ≤10 组不同硬件配置且去重按时间倒序；git 子进程禁用离线 CRL 吊销检查但保留 SSL 验证', async (t) => {
  const { createGhCiReader } = await import('../gh-ci-runs.mjs');
  const { formatMarkerLines } = await import('../ci-summary.mjs');
  const ghToken = 'ghp_' + key(20);
  const jobCount = 13;
  const jobs = Array.from({ length: jobCount }, (_, i) => ({
    id: 8000 + i, run_attempt: 1, name: `j-${i}`, status: 'completed', conclusion: 'success',
    started_at: new Date(1700000000000 + i * 60000).toISOString(),
    completed_at: new Date(1700000060000 + i * 60000).toISOString(),
    html_url: `https://github.com/O/R/actions/runs/777/job/${8000 + i}`, runner_name: `r-${i}`,
    _cpu: `CPU-Model-${i % 10}`, // i 和 i+10 硬件重复，验证去重；最新完成的是 i=12
  }));
  jobs[12]._cpu = 'CPU-MostRecent';
  jobs[2]._cpu = 'CPU-MostRecent'; // 与 i=2 同硬件但时间更早 → 去重为一条且取最新时间

  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/dispatches')) return new Response(null, { status: 204 });
    if (u.includes('/actions/jobs/') && u.endsWith('/logs')) {
      const id = Number(/\/actions\/jobs\/(\d+)\/logs/.exec(u)[1]);
      const j = jobs.find((x) => x.id === id);
      const host = { cpuModel: j._cpu, cpus: 4, memTotalMb: 16384, gpu: { model: 'Virtual GPU', kind: 'virtual' } };
      const summary = { v: 1, suite: 'unit', kind: 'game-unit', durationMs: 1000, host, items: [{ file: `f${id}.test.ts`, kind: 'game-unit', status: 'passed', totalCount: 1, passedCount: 1, failedCount: 0, durationMs: 1000 }] };
      return new Response(formatMarkerLines('HOST', host) + '\n' + formatMarkerLines('RESULT', summary) + '\n', { status: 200 });
    }
    if (u.includes('/actions/runs/777/jobs')) return new Response(JSON.stringify({ jobs }), { status: 200 });
    if (u.includes('/actions/workflows/')) {
      return new Response(JSON.stringify({
        workflow_runs: [{ id: 777, run_number: 1, run_attempt: 1, status: 'completed', conclusion: 'success', event: 'workflow_dispatch', display_title: 'T', head_branch: 'main', head_sha: 'a'.repeat(40), created_at: new Date(1700000000000).toISOString(), updated_at: new Date(1700001000000).toISOString(), html_url: 'https://github.com/O/R/actions/runs/777' }],
      }), { status: 200, headers: { etag: '"etag1"' } });
    }
    throw new Error('unexpected fetch ' + u);
  };

  const reader = createGhCiReader({
    config: () => ({ token: ghToken, owner: 'O', repo: 'R', workflowId: 'test.yml', apiBase: 'https://api.github.test' }),
    fetchImpl,
    history: () => ({ recordUnitRuns() {} }),
    runsTtlMs: 0,
  });
  for (let k = 0; k < 5; k += 1) await reader.refresh();
  const snap = reader.getSnapshot();
  assert.equal(snap.hostSummary.cpuModel, 'CPU-MostRecent', '旧 hostSummary 字段保留最新一条兼容');
  assert.ok(snap.hostSummaries.length <= 10, 'hostSummaries 最多 10 组');
  assert.equal(snap.hostSummaries.length, 10, '13 个 job 去重后恰为 10 种不同硬件');
  const models = snap.hostSummaries.map((h) => h.cpuModel);
  assert.equal(new Set(models).size, models.length, '硬件配置无重复');
  assert.equal(models[0], 'CPU-MostRecent', '最新观测到的硬件排第一');
  for (let i = 1; i < snap.hostSummaries.length; i += 1) {
    assert.ok(Date.parse(snap.hostSummaries[i - 1].at) >= Date.parse(snap.hostSummaries[i].at), '按最近观测时间倒序');
  }

  const gitAuthSrc = readFileSync(new URL('../git-auth.mjs', import.meta.url), 'utf8');
  const checkoutSrc = readFileSync(new URL('../checkout.mjs', import.meta.url), 'utf8');
  assert.ok(gitAuthSrc.includes('http.schannelCheckRevoke=false') && checkoutSrc.includes('http.schannelCheckRevoke=false'));
  assert.ok(!gitAuthSrc.includes('sslVerify=false') && !checkoutSrc.includes('sslVerify=false'), '绝不禁用 SSL 证书验证');
});
