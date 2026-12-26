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
