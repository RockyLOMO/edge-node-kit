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

test('看板交互约束：默认选中最新一条 + 物理/GA 共用通用详情组件（提交时间/耗时统一）+ 批次卡片带池标签与创建时间 + 个性化层在通用层之后', () => {
  const dash = readFileSync(new URL('../dashboard.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../dashboard.html', import.meta.url), 'utf8');
  assert.ok(dash.includes('const listTop = filteredJobsList(sortedJobs)[0] || null;'), '选中源为左侧列表当前可见的第一条');
  assert.ok(!dash.includes("sortedJobs.find((j) => j.status === 'running' || j.status === 'queued') || sortedJobs[0]"), '不再跳到下方 running/queued 批次');

  // 两层详情：通用层统一用 renderSelectedJob(viewJob) → #jobContent，个性化层在之后渲染到 #job-personalized
  assert.ok(dash.includes('function detailJobView(job, batchItems = []) {'), '有通用详情视图模型归一函数');
  assert.ok(dash.includes('renderSelectedJob(viewJob);'), 'GA 与历史批次也走同一套 renderSelectedJob 通用组件');
  assert.ok(dash.includes('renderPersonalizedDetail(chosen);'), '通用层之后渲染个性化层');
  assert.ok(dash.indexOf('renderSelectedJob(viewJob);') < dash.indexOf('renderPersonalizedDetail(chosen);'), '先通用层、后个性化层');
  assert.ok(!dash.includes('renderUnifiedBatchDetail'), '不再保留独立的 GA/历史批次详情组件');
  assert.ok(html.includes('id="job-personalized"'), 'HTML 含个性化层容器');
  assert.ok(
    html.indexOf('class="duo-grid"') < html.indexOf('id="job-personalized"') && html.indexOf('id="job-personalized"') < html.indexOf('id="units-card"'),
    '阅读顺序：通用概览/摘要 → 个性化层 → 单元明细长列表',
  );
  assert.ok(html.includes('<div class="kpi-label">提交时间</div>'), '详情 KPI 标签保持提交时间');
  assert.ok(!html.includes('kpi-label">创建时间'), '详情 KPI 不出现创建时间');
  assert.ok(!dash.includes('已历时') && !html.includes('已历时'), '看板不再出现「已历时」，统一称「耗时」');
  assert.ok(!dash.includes('执行耗时') && !html.includes('执行耗时'), '看板不再出现「执行耗时」，统一称「耗时」');
  assert.ok(dash.includes('setText(els.kpiSubmittedSub, batchElapsedText(job))'), '详情 KPI 副行与列表卡片共用耗时文案');

  const extractFn = (src, name) => {
    const idx = src.indexOf(`function ${name}(`);
    assert.ok(idx >= 0, `找到 ${name} 函数定义`);
    const b0 = src.indexOf('{', idx);
    let depth = 0;
    for (let i = b0; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(idx, i + 1);
      }
    }
    throw new Error(`unclosed ${name}`);
  };
  assert.ok(!extractFn(dash, 'renderBatchList').includes('scrollIntoView'), '批次列表自动刷新绝不触发 scrollIntoView 把页面拉回批次区');
  assert.ok(dash.includes('versionLine.append(versionText, cliCfgLine)') && !dash.includes('versionLine, cliCfgLine, cleanupLine'), '物理机卡片 cli.json 分发状态与版本同一行显示不换行');
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null));
  const str = (v) => (v === null || v === undefined ? '' : String(v));

  // 1) 已历时计算：终态按提交→完成跨度，运行中按提交→当前
  // eslint-disable-next-line no-new-func
  const elapsedFn = new Function('num', 'str', 'TERMINAL_JOB_STATES', 'Date', extractFn(dash, 'jobElapsedSpanMs') + '\nreturn jobElapsedSpanMs;')(
    num, str, new Set(['passed', 'failed', 'blocked', 'cancelled']), Date,
  );
  const t0 = 1_700_000_000_000;
  const unifiedDone = { status: 'failed', submittedAt: t0, finishedAt: null, units: [{ finishedAt: t0 + 60_000 }, { finishedAt: t0 + 100_000 }] };
  assert.equal(elapsedFn(unifiedDone, t0 + 999_000), 100_000, '统一批次终态已历时 = 最晚单元完成 − 提交时间');
  const gaDone = { status: 'failed', submittedAt: t0 - 10_000, ciJobs: [{ completedAt: new Date(t0 + 90_000).toISOString() }] };
  assert.equal(elapsedFn(gaDone, t0 + 999_000), 100_000, 'GA 批次终态已历时 = Job 完成 − 提交时间');
  assert.equal(elapsedFn({ status: 'running', submittedAt: t0 }, t0 + 59_000), 59_000, '运行中已历时 = 当前 − 提交时间');

  // 回归（批次 d145ee96）：账本终态单元旧数据 finishedAt 为 null、批次无 finishedAt、ciJobs 为空时，仍能算出真实已历时而不是「即将完成」
  const physDoneNullFin = {
    status: 'passed', submittedAt: t0, finishedAt: null, ciJobs: [],
    units: [{ finishedAt: null, startedAt: t0 + 3_000, durationMs: 264_939 }, { finishedAt: null }],
  };
  assert.equal(elapsedFn(physDoneNullFin, t0 + 999_000), 267_939, '单元缺 finishedAt 时用 startedAt+durationMs 兜底，批次终态已历时非 0');
  assert.ok(elapsedFn({ status: 'passed', submittedAt: t0, units: [{ finishedAt: null }], ciJobs: [] }, t0 + 123_000) >= 123_000, '终态完全无结束时间也不返回 0');
  // GA Job completed_at 缺失但 GA 已完成：退回 updatedAt 字段或批次 finishedAt
  assert.equal(
    elapsedFn({ status: 'passed', submittedAt: t0, finishedAt: t0 + 50_000, ciJobs: [{ status: 'completed', completedAt: null }] }, t0 + 999_000),
    50_000,
    'GA Job 未返回 completed_at 时用批次 finishedAt',
  );
  assert.equal(
    elapsedFn({ status: 'passed', submittedAt: t0, ciJobs: [{ status: 'completed', completedAt: null, updatedAt: new Date(t0 + 70_000).toISOString() }] }, t0 + 999_000),
    70_000,
    'GA Job 未返回 completed_at 但有 updatedAt 时用它 − 创建时间',
  );
  // fmtSpanMs 绝不输出「即将完成」
  const spanFn = new Function('num', 'Math', extractFn(dash, 'fmtSpanMs') + '\nreturn fmtSpanMs;')(num, Math);
  assert.equal(spanFn(0), '0 秒');
  assert.equal(spanFn(264_939), '4 分 24 秒');
  assert.ok(!dash.includes("return fmtEtaSeconds(ms / 1000)"), '已历时不再复用 ETA 即将完成格式');

  // 左侧批次列表（搜索框下方 #batch-list）卡片：先池标签（物理机 / GA / 物理机+GA），底部「创建时间 yyyy-MM-dd HH:mm:ss」紧跟「耗时：…」（终态与进行中统一称耗时）
  assert.ok(dash.includes("'batch-elapsed mono'"), '批次卡片创建耗时元素');
  assert.ok(dash.includes("'batch-pool"), '批次卡片创建执行池标签元素');
  assert.ok(dash.includes("topLeft.append(pool, short)"), '执行池标签排在批次卡片最前');
  assert.ok(dash.includes("created.appendChild(document.createTextNode('创建时间 '))"), '卡片时间前缀为创建时间');
  assert.ok(dash.includes('metaLeft.append(created, elapsed)') && dash.includes('bottom.append(metaLeft, fracWrap)'), '创建时间与耗时紧跟排列，右侧为完成计数');
  assert.ok(dash.includes('setText(item.time, fmtFullTime(num(j.submittedAt)))'), '卡片时间使用 yyyy-MM-dd HH:mm:ss 完整格式');
  assert.ok(dash.includes('${batchPoolInfo(b).key}|${b.finishedAt || 0}|'), '列表重绘签名包含池归属与完成时间，池变化立即刷新');
  // eslint-disable-next-line no-new-func
  const elapsedTextFn = new Function(
    'TERMINAL_JOB_STATES', 'str', 'jobElapsedSpanMs', 'fmtSpanMs',
    extractFn(dash, 'batchElapsedText') + '\nreturn batchElapsedText;',
  )(new Set(['passed', 'failed', 'blocked', 'cancelled']), str, elapsedFn, spanFn);
  assert.equal(elapsedTextFn({ status: 'passed', submittedAt: t0, finishedAt: t0 + 100_000 }, t0 + 999_000), '耗时：1 分 40 秒');
  assert.equal(elapsedTextFn({ status: 'failed', submittedAt: t0, units: [{ finishedAt: t0 + 60_000 }, { finishedAt: t0 + 265_000 }] }, t0 + 999_000), '耗时：4 分 25 秒');
  assert.equal(elapsedTextFn({ status: 'running', submittedAt: t0 }, t0 + 59_000), '耗时：59 秒');
  assert.equal(elapsedTextFn({ status: 'passed' }, t0 + 59_000), '耗时：—', '缺提交时间如实显示破折号不伪造 0');
  assert.ok(!elapsedTextFn({ status: 'passed', submittedAt: t0, finishedAt: t0 }, t0).includes('即将完成'));

  // 执行池判定：source=ga-ci → GA；统一批次按实际单元 machineKind / machineId（含未关联 runId 的 GA 单元 machineKind='ga'）与 nodes/ciJobs
  // eslint-disable-next-line no-new-func
  const poolInfoFn = new Function('str', extractFn(dash, 'batchPoolInfo') + '\nreturn batchPoolInfo;')(str);
  assert.deepEqual(poolInfoFn({ source: 'ga-ci' }), { key: 'ga', label: 'GA' });
  assert.deepEqual(poolInfoFn({ source: 'testhub', units: [{ machineKind: 'ga', machineId: null }] }), { key: 'ga', label: 'GA' }, 'GA 排队未关联 runId 也标 GA');
  assert.deepEqual(poolInfoFn({ source: 'testhub', units: [{ machineKind: 'ga', machineId: 'ga-ci' }] }), { key: 'ga', label: 'GA' });
  assert.deepEqual(poolInfoFn({ source: 'testhub', units: [{ machineKind: 'physical', machineId: 'gj-pc' }] }), { key: 'physical', label: '物理机' });
  assert.deepEqual(
    poolInfoFn({ source: 'testhub', units: [{ machineKind: 'ga', machineId: 'ga-ci' }, { machineKind: 'physical', machineId: 'xsy-pc' }] }),
    { key: 'mixed', label: '物理机+GA' },
    '混合批次标 物理机+GA',
  );
  assert.deepEqual(poolInfoFn({ source: 'testhub', prefer: 'ga', units: [{ machineKind: null, machineId: null }] }), { key: 'ga', label: 'GA' }, '未分配时回退 prefer');

  // fmtFullTime 输出 yyyy-MM-dd HH:mm:ss
  // eslint-disable-next-line no-new-func
  const fullTimeFn = new Function('num', 'pad2', 'fmtClock', extractFn(dash, 'fmtFullTime') + '\nreturn fmtFullTime;')(
    num, (n) => String(n).padStart(2, '0'), (ms) => {
      const d = new Date(ms);
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    },
  );
  assert.match(fullTimeFn(new Date(2026, 11, 27, 8, 5, 9).getTime()), /^2026-12-27 08:05:09$/, '时间格式严格为 yyyy-MM-dd HH:mm:ss');

  // 2) detailJobView：GA 卡（ciJobs + 入库文件行）规整为通用 units 视图，失败行带错误与用例进度，运行中未覆盖 Job 补充展示
  const U_STATES = { pending: 1, reserved: 1, running: 1, committing: 1, passed: 1, failed: 1, blocked: 1, cancelled: 1 };
  const inputsOfStub = (job) => (Array.isArray(job.inputs) ? job.inputs : []);
  // eslint-disable-next-line no-new-func
  const detailFn = new Function(
    'str', 'num', 'UNIT_STATE_META', 'inputsOf', 'Date',
    extractFn(dash, 'ubCiJobStatus') + '\n'
    + extractFn(dash, 'ciJobKind') + '\n'
    + extractFn(dash, 'runRowToUnit') + '\n'
    + extractFn(dash, 'jobUnitFromCiJob') + '\n'
    + extractFn(dash, 'detailJobView') + '\nreturn detailJobView;',
  )(str, num, U_STATES, inputsOfStub, Date);

  const gaCard = {
    id: 'ghci:555', source: 'ga-ci', status: 'running', submittedAt: t0,
    externalUrl: 'https://github.com/RockyLOMO/edge-node-kit/actions/runs/555',
    inputs: [{ branch: 'feat/1', sha: 'a'.repeat(40) }],
    ciJobs: [
      { id: 1, name: 'prepare', status: 'completed', conclusion: 'success', importedFiles: 0 },
      { id: 101, name: 'playwright-1-of-2', status: 'completed', conclusion: 'failure', startedAt: new Date(t0).toISOString(), completedAt: new Date(t0 + 50_000).toISOString(), importedFiles: 2 },
      { id: 102, name: 'playwright-2-of-2', status: 'in_progress', conclusion: null, startedAt: new Date(t0 + 50_000).toISOString(), importedFiles: 0 },
    ],
  };
  const batchItems = [
    { runKey: 'ghci:555:101:f1', githubJobId: 101, file: 'game-client/tests/e2e/f1.spec.ts', status: 'failed', kind: 'game-e2e', durationMs: 12000, error: 'expect visible failed', totalCount: 4, passedCount: 3, failedCount: 1 },
    { runKey: 'ghci:555:101:f2', githubJobId: 101, file: 'game-client/tests/e2e/f2.spec.ts', status: 'passed', kind: 'game-e2e', durationMs: 9000, totalCount: 2, passedCount: 2, failedCount: 0 },
  ];
  const view = detailFn(gaCard, batchItems);
  assert.equal(view.units.length, 3, '2 个文件单元 + 1 个未产出文件且仍在运行的 Job 单元（prepare 不计入）');
  assert.equal(view.total, 3);
  assert.equal(view.counts, null);
  assert.equal(view.repo, 'GitHub Actions');
  assert.equal(view.units[0].state, 'failed');
  assert.equal(view.units[0].error, 'expect visible failed');
  assert.deepEqual(view.units[0].progress, { total: 4, passed: 3, failed: 1, skipped: 0 });
  assert.equal(view.units[0].machineKind, 'ga');
  assert.equal(view.units[2].unitId, 'ci-job-102');
  assert.equal(view.units[2].state, 'running');

  const localTpl = new URL('../runner/test.yml', import.meta.url);
  const testYml = readFileSync(existsSync(localTpl) ? localTpl : new URL('../../.github/workflows/test.yml', import.meta.url), 'utf8');
  assert.equal((testYml.match(/runs-on: ubuntu-24\.04/g) || []).length, 3, 'GA 三个 job 固定 ubuntu-24.04 镜像基线');
  assert.ok(!testYml.includes('ubuntu-latest'), 'GA 不使用浮动 ubuntu-latest');
});

test('CLI 提效与收口：--tests-file（文本/JSON 数组）合并去重，纯 HTTP 提交（忽略本机 mirrorRoots、test/* 也不跑本地镜像）', async (t) => {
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

  // 即使分支叫 test/* 且本机配了 mirrorRoots，也只向 Hub 发 HTTP（Hub 服务端拉分支），本地不做任何镜像同步
  const beforeCount = seenBodies.length;
  let testBranchOut = '';
  const codeTestBranch = await runCli([
    'submit', '--repo', 'xiaowang', '--branch', 'test/legacy-branch', '--test', 'game-client/tests/unit/home/a.test.ts',
  ], {
    env, fetch: fakeFetch, sleep: async () => {}, stdout: (s) => { testBranchOut += s; }, stderr: (s) => { testBranchOut += s; },
  });
  assert.equal(codeTestBranch, EXIT_OK, testBranchOut);
  const newCalls = seenBodies.slice(beforeCount);
  assert.equal(newCalls.length, 1);
  assert.equal(newCalls[0].route, '/v1/jobs');
  assert.deepEqual(newCalls[0].body.branches, ['test/legacy-branch']);
  assert.match(newCalls[0].body.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'submit 自动生成幂等 UUID id');

  // 旧本地镜像 sync 子命令已删除
  const codeSync = await runCli(['sync', '--repo', 'xiaowang', '--branch', 'test/x'], {
    env, fetch: fakeFetch, stdout: () => {}, stderr: () => {},
  });
  assert.equal(codeSync, EXIT_CLI_ERROR);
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
  assert.ok(gitAuthSrc.includes('http.sslBackend=openssl') && checkoutSrc.includes('http.sslBackend=openssl'), 'Windows git HTTPS 用 OpenSSL 后端规避 schannel CRL 离线故障');
  assert.ok(!gitAuthSrc.includes('sslVerify=false') && !checkoutSrc.includes('sslVerify=false'), '绝不禁用 SSL 证书验证');
});

test('音频上传地址用 upload_url 与 uploads.github.com 默认域；watch 唤醒摘要含 blocked 错误详情', async () => {
  const { createGaWorkspaceSync } = await import('../ga-workspace-sync.mjs');
  const { runCli, EXIT_OK } = await import('../cli.mjs');
  const { execFileSync } = await import('node:child_process');
  const { computeAudioPackInfo } = await import('../scripts/sync-public-mirror.mjs');

  const dir = mkdtempSync(join(tmpdir(), 'upload-url-'));
  try {
    const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'T');
    git('config', 'user.email', 't@e');
    const write = (rel, body) => { const p = join(dir, ...rel.split('/')); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
    write('package.json', '{"name":"f","version":"1.0.0"}\n');
    write('package-lock.json', '{}\n');
    write('.node-version', '22\n');
    write('.gitignore', 'node_modules/\n');
    write('game-client/public/assets/audio/a.wav', Buffer.from('RIFF-audio-v2'));
    write('game-client/x.mjs', '1\n');
    write('game-server/x.mjs', '1\n');
    write('shared/x.mjs', '1\n');
    write('tools/x.mjs', '1\n');
    write('test-hub/x.mjs', '1\n');
    const tplPath = existsSync(new URL('../runner/test.yml', import.meta.url))
      ? new URL('../runner/test.yml', import.meta.url)
      : new URL('../../.github/workflows/test.yml', import.meta.url);
    write('test-hub/runner/test.yml', readFileSync(tplPath, 'utf8'));
    write('docs/game/reports/plan57-entity-audit.json', '{}\n');
    write('docs/game/reports/assets/plan55-base-geometry-gate.json', '{}\n');
    write('docs/game/reports/PLAN-55-BASE-GEOMETRY-GATE.md', '#\n');
    write('docs/game/reports/PLAN-57-ENTITY-AUDIT.md', '#\n');
    write('scripts/diagnostics.mjs', '//\n');
    git('add', '-A');
    git('commit', '-m', 'init');
    const sha = git('rev-parse', 'HEAD');

    const info = computeAudioPackInfo(dir).info;
    const assets = [];
    const uploadsOrigins = [];
    const methodOf = (o) => String(o?.method || 'GET').toUpperCase();
    const baseFetch = async (url, opts = {}) => {
      const u = String(url);
      const method = methodOf(opts);
      if (u.includes('/git/ref/heads/') && method === 'GET') return new Response('{}', { status: 200 });
      if (u.includes('/contents/.ci-audio-pack.json')) {
        return new Response(JSON.stringify({ content: Buffer.from(JSON.stringify({ version: 1, packHash: '0'.repeat(64) })).toString('base64') }), { status: 200 });
      }
      if (u.includes('/releases/tags/assets-audio')) {
        return new Response(JSON.stringify({ id: 99, tag_name: 'assets-audio', upload_url: 'https://uploads.github.com/repos/O/R/releases/99/assets{?name,label}' }), { status: 200 });
      }
      if (u.includes('/releases/99/assets') && method === 'GET') return new Response(JSON.stringify(assets), { status: 200 });
      if (u.startsWith('https://uploads.github.com/repos/O/R/releases/99/assets') && method === 'POST') {
        uploadsOrigins.push(new URL(u).origin);
        for await (const _c of opts.body) { /* drain stream */ }
        const name = new URL(u).searchParams.get('name');
        const item = { id: assets.length + 1, name, size: 1, state: 'uploaded' };
        assets.push(item);
        return new Response(JSON.stringify(item), { status: 201 });
      }
      throw new Error('unexpected fetch ' + method + ' ' + u);
    };

    const bareDir = mkdtempSync(join(tmpdir(), 'pub-bare-'));
    try {
      execFileSync('git', ['init', '--bare', '-b', 'main', bareDir]);
      execFileSync('git', ['remote', 'add', 'pub', bareDir], { cwd: dir });
      execFileSync('git', ['push', 'pub', 'main'], { cwd: dir });

      const ws = createGaWorkspaceSync({
        repoPathFor: () => dir,
        config: () => ({ token: 'test-token-1234567890', owner: 'O', repo: 'R', apiBase: 'https://api.github.com', ref: 'main', publicRepoUrl: bareDir }),
        fetchImpl: baseFetch,
        workDir: join(bareDir, 'ws'),
      });
      const r = await ws.ensureReady({ repo: 'xiaowang', sha, baseRef: 'main' });
      assert.ok(r.asset.startsWith('audio-pack-') && r.asset.endsWith('.tar.gz'));
      assert.deepEqual(uploadsOrigins, ['https://uploads.github.com'], '带 upload_url 时上传发往 uploads.github.com');
      assert.equal(info.packHash, r.packHash);

      // 无 upload_url 字段时也回退 uploads.github.com 而非 api.github.com
      write('game-client/public/assets/audio/a.wav', Buffer.from('RIFF-audio-v3'));
      git('add', '-A');
      git('commit', '-m', 'audio3');
      const sha2 = git('rev-parse', 'HEAD');
      let fallbackUploadUrl = '';
      const ws2 = createGaWorkspaceSync({
        repoPathFor: () => dir,
        config: () => ({ token: 'test-token-1234567890', owner: 'O', repo: 'R', apiBase: 'https://api.github.com', ref: 'main', publicRepoUrl: bareDir }),
        fetchImpl: async (url, opts = {}) => {
          const u = String(url);
          if (u.includes('/releases/tags/assets-audio')) return new Response(JSON.stringify({ id: 99 }), { status: 200 });
          if (u.includes('/releases/99/assets') && methodOf(opts) === 'GET') return new Response(JSON.stringify(assets), { status: 200 });
          if (u.startsWith('https://uploads.github.com/') && methodOf(opts) === 'POST') {
            fallbackUploadUrl = u;
            for await (const _c of opts.body) { /* drain */ }
            const name = new URL(u).searchParams.get('name');
            assets.push({ id: assets.length + 1, name, size: 1, state: 'uploaded' });
            return new Response(JSON.stringify({ id: 9, name }), { status: 201 });
          }
          return baseFetch(url, opts);
        },
        workDir: join(bareDir, 'ws2'),
      });
      await ws2.ensureReady({ repo: 'xiaowang', sha: sha2, baseRef: 'main' });
      assert.ok(fallbackUploadUrl.startsWith('https://uploads.github.com/repos/O/R/releases/99/assets?name='), '无 upload_url 时回退 uploads.github.com：' + fallbackUploadUrl);
    } finally {
      rmSync(bareDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  let out = '';
  const cfgDir = mkdtempSync(join(tmpdir(), 'watch-blocked-'));
  try {
    const cfgFile = join(cfgDir, 'cli.json');
    writeFileSync(cfgFile, JSON.stringify({ url: 'http://127.0.0.1:1', adminToken: 't'.repeat(20) }), 'utf8');
    let calls = 0;
    const code = await runCli(['watch', 'job-b1', '--after', 'c0'], {
      env: { TESTHUB_CONFIG: cfgFile }, stdout: (s) => { out += s; }, stderr: () => {}, sleep: async () => {},
      fetch: async () => {
        calls += 1;
        return Response.json({
          id: 'job-b1', status: 'running', cursor: calls === 1 ? 'c0' : 'c1', counts: { blocked: 1 }, safeToWait: true,
          units: [{ file: 'a.spec.ts', state: 'blocked', error: 'GA 分支/音频准备失败：HTTP 404' }],
        });
      },
    });
    assert.equal(code, EXIT_OK, '事件唤醒退出码保持 0（既有契约）');
    const parsed = JSON.parse(out);
    assert.equal(parsed.reason, 'event');
    assert.equal(parsed.failures.length, 1, 'blocked 单元必须出现在唤醒 failures 列表');
    assert.equal(parsed.failures[0].state, 'blocked');
    assert.ok(parsed.failures[0].error.includes('HTTP 404'));
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
  }
});
