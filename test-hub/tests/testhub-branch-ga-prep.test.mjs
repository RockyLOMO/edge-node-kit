import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../server.mjs';
import { plan } from '../checkout.mjs';
import { createBranchSync } from '../branch-sync.mjs';
import { createGaWorkspaceSync } from '../ga-workspace-sync.mjs';
import { ensureAskpassScript } from '../git-auth.mjs';
import { computeAudioPackInfo } from '../scripts/sync-public-mirror.mjs';

const key = (n = 32) => randomBytes(n).toString('hex');

function gitOut(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tryGit(cwd, ...args) {
  try { return { ok: true, out: gitOut(cwd, ...args) }; } catch (e) { return { ok: false, out: String(e?.stderr || e?.message || '') }; }
}

function writeRel(root, rel, content) {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}

function initRepo(dir, files) {
  mkdirSync(dir, { recursive: true });
  gitOut(dir, 'init', '-b', 'main');
  gitOut(dir, 'config', 'user.name', 'Fixture');
  gitOut(dir, 'config', 'user.email', 'fixture@example.invalid');
  for (const [rel, body] of Object.entries(files)) writeRel(dir, rel, body);
  gitOut(dir, 'add', '-A');
  gitOut(dir, 'commit', '-m', 'fixture base');
  return gitOut(dir, 'rev-parse', 'HEAD');
}

function commitAll(dir, msg) {
  gitOut(dir, 'add', '-A');
  gitOut(dir, 'commit', '-m', msg);
  return gitOut(dir, 'rev-parse', 'HEAD');
}

/** 构造满足 buildPublicMirror 全部必需路径的最小私有仓目录 */
function basePrivateFiles() {
  const localTpl = new URL('../runner/test.yml', import.meta.url);
  const tplUrl = existsSync(localTpl) ? localTpl : new URL('../../.github/workflows/test.yml', import.meta.url);
  return {
    'package.json': '{"name":"fixture","version":"1.0.0"}\n',
    'package-lock.json': '{"name":"fixture","lockfileVersion":3}\n',
    '.node-version': '22\n',
    '.gitignore': 'node_modules/\n',
    'game-client/tests/unit/home/old.test.ts': '// base unit\n',
    'game-server/src/index.mjs': 'export const x = 1;\n',
    'shared/gm/keep.mjs': 'export const k = 1;\n',
    'tools/keep.mjs': 'export const t = 1;\n',
    'test-hub/keep.mjs': 'export const h = 1;\n',
    'test-hub/runner/test.yml': readFileSync(tplUrl, 'utf8'),
    'docs/game/reports/plan57-entity-audit.json': '{}\n',
    'docs/game/reports/assets/plan55-base-geometry-gate.json': '{}\n',
    'docs/game/reports/PLAN-55-BASE-GEOMETRY-GATE.md': '# gate\n',
    'docs/game/reports/PLAN-57-ENTITY-AUDIT.md': '# audit\n',
    'scripts/diagnostics.mjs': '// fixture\n',
    'game-client/public/assets/audio/voice/a.wav': Buffer.from('RIFF-audio-a-v1'),
    'game-client/public/assets/audio/sfx/sub/b.wav': Buffer.from('RIFF-audio-b-v1'),
  };
}

function makeScope(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ } });
  return dir;
}

async function waitFor(fn, timeoutMs = 12000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 400)}`);
}

test('Hub 服务端 branchSync：任意分支名（含 feat/*）自动拉入 seed 独立命名空间，plan 直接解析新文件，不改 refs/heads/*', async (t) => {
  const dir = makeScope(t, 'bsync-');
  const originWork = join(dir, 'origin-work');
  const baseSha = initRepo(originWork, {
    'game-client/tests/unit/home/old.test.ts': '// old\n',
  });
  // origin 裸仓 + 分支 feat/202612-74（模拟 agent git push origin feat/202612-74）
  const originBare = join(dir, 'origin.git');
  gitOut(dir, 'clone', '--bare', originWork, originBare);
  gitOut(originWork, 'checkout', '-b', 'feat/202612-74');
  writeRel(originWork, 'game-client/tests/unit/home/branchonly.test.ts', '// on branch only\n');
  const branchSha = commitAll(originWork, 'add branch test');
  gitOut(originWork, 'remote', 'add', 'origin', originBare);
  gitOut(originWork, 'push', 'origin', 'feat/202612-74');
  assert.notEqual(branchSha, baseSha);

  // seed 只 clone 了 main：确认没有 feat/202612-74 的 refs/heads 也没有对象（复刻生产现场）
  const seed = join(dir, 'seed');
  gitOut(dir, 'clone', '--no-local', '--single-branch', '--branch', 'main', originBare, seed);
  gitOut(seed, 'config', 'user.name', 'Fixture');
  gitOut(seed, 'config', 'user.email', 'fixture@example.invalid');
  assert.equal(tryGit(seed, 'show-ref', '--verify', '--quiet', 'refs/heads/feat/202612-74').ok, false);
  assert.equal(tryGit(seed, 'cat-file', '-e', `${branchSha}^{commit}`).ok, false);

  const checkoutConfig = { repos: { xiaowang: { path: seed, profile: 'xiaowang' } } };
  // 未配置 branchRemotes 时：旧逻辑直接 plan 找不到分支（复现根因）
  await assert.rejects(plan(checkoutConfig, { repo: 'xiaowang', branches: ['feat/202612-74'], tests: ['game-client/tests/unit/home/branchonly.test.ts'] }));

  const bs = createBranchSync({
    repoPathFor: (r) => checkoutConfig.repos[r]?.path || null,
    remoteUrlFor: () => originBare,
    token: () => '',
    askpassDir: join(dir, 'askpass'),
  });
  assert.equal(bs.enabledFor('xiaowang'), true);
  const got = await bs.ensureBranches('xiaowang', ['feat/202612-74']);
  assert.equal(got.get('feat/202612-74'), branchSha);
  assert.equal(tryGit(seed, 'cat-file', '-t', branchSha).out, 'commit', '对象已进 seed 对象库');
  assert.equal(tryGit(seed, 'show-ref', '--verify', '--quiet', 'refs/heads/feat/202612-74').ok, false, '不创建/修改本地 refs/heads/*');

  const scoped = bs.scopedCheckoutConfig(checkoutConfig, 'xiaowang');
  const planned = await plan(scoped, { repo: 'xiaowang', branches: ['feat/202612-74'], tests: ['game-client/tests/unit/home/branchonly.test.ts'] });
  assert.equal(planned.length, 1);
  assert.equal(planned[0].sha, branchSha);
  assert.equal(planned[0].kind, 'game-unit');

  // 远端不存在的分支给出明确错误（提示先 push），非法 ref 注入在本地直接拒绝
  await assert.rejects(bs.ensureBranches('xiaowang', ['feat/not-pushed']), (e) => /分支在远端不存在/.test(e.message));
  await assert.rejects(bs.ensureBranches('xiaowang', ['--upload-pack=touch /tmp/pwn']), (e) => e.permanent === true);
});

test('GA 工作区与音频准备 gaWorkspaceSync：精确 SHA 代码快照推 dispatch/<sha>、音频复用/按需上传、秘密扫描拦截、缓存与 token 隔离', async (t) => {
  const dir = makeScope(t, 'gaws-');
  const seedWork = join(dir, 'private-seed-work');
  const baseSha = initRepo(seedWork, basePrivateFiles());
  const baseAudio = computeAudioPackInfo(seedWork).info;

  // 公开远端本地裸仓 main（含 main 的 .ci-audio-pack.json 与 test.yml）
  const publicBare = join(dir, 'public-remote.git');
  const pubWork = join(dir, 'public-main-work');
  initRepo(pubWork, {
    '.ci-audio-pack.json': JSON.stringify(baseAudio, null, 2) + '\n',
    '.github/workflows/test.yml': readFileSync(existsSync(new URL('../runner/test.yml', import.meta.url)) ? new URL('../runner/test.yml', import.meta.url) : new URL('../../.github/workflows/test.yml', import.meta.url), 'utf8'),
  });
  gitOut(dir, 'clone', '--bare', pubWork, publicBare);
  const mainShaBefore = gitOut(publicBare, 'rev-parse', 'main');

  // GitHub REST API mock（ref 存在性/contents 直接读本地裸仓真实数据，assets 内存记录并留存上传字节）
  const token = 'hub-test-token-' + key(12);
  const assets = new Map();
  const uploadedTarballs = new Map();
  let uploadCount = 0;
  let nextAssetId = 1;

  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(String(url));
    const method = String(opts?.method || 'GET').toUpperCase();
    assert.equal(opts.headers?.authorization, `Bearer ${token}`, '所有 GitHub API 调用带鉴权头');

    if (u.pathname.includes('/git/ref/heads/') && method === 'GET') {
      const refName = u.pathname.split('/git/ref/heads/')[1].split('/').map(decodeURIComponent).join('/');
      const r = tryGit(publicBare, 'rev-parse', '--verify', `refs/heads/${refName}`);
      if (!r.ok) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      return new Response(JSON.stringify({ ref: 'refs/heads/' + refName, object: { sha: r.out } }), { status: 200 });
    }
    if (u.pathname.endsWith('/contents/.ci-audio-pack.json') && method === 'GET') {
      const ref = u.searchParams.get('ref') || 'main';
      const r = tryGit(publicBare, 'show', `${ref}:.ci-audio-pack.json`);
      if (!r.ok) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      return new Response(JSON.stringify({ content: Buffer.from(r.out + '\n').toString('base64'), encoding: 'base64' }), { status: 200 });
    }
    if (u.pathname.endsWith('/releases/tags/assets-audio') && method === 'GET') {
      return new Response(JSON.stringify({ id: 777, tag_name: 'assets-audio', uploads_url: 'https://api.github.test/repos/Owner/pub/releases/777/assets{?name,label}' }), { status: 200 });
    }
    if (u.pathname.endsWith('/releases/777/assets') && method === 'GET') {
      return new Response(JSON.stringify([...assets.values()].map((a) => ({ id: a.id, name: a.name, size: a.size, state: 'uploaded' }))), { status: 200 });
    }
    if (u.pathname.endsWith('/releases/777/assets') && method === 'POST') {
      const name = u.searchParams.get('name');
      const chunks = [];
      for await (const c of opts.body) chunks.push(Buffer.from(c));
      const buf = Buffer.concat(chunks);
      assert.ok(buf.length > 0, '上传的音频 tar.gz 非空');
      uploadCount += 1;
      uploadedTarballs.set(name, buf);
      const item = { id: nextAssetId++, name, size: buf.length };
      assets.set(name, item);
      return new Response(JSON.stringify({ id: item.id, name, size: item.size, state: 'uploaded' }), { status: 201 });
    }
    throw new Error(`unexpected mock fetch ${method} ${u.pathname}`);
  };

  const ws = createGaWorkspaceSync({
    repoPathFor: () => seedWork,
    config: () => ({
      token, owner: 'Owner', repo: 'pub', apiBase: 'https://api.github.test', ref: 'main',
      publicRepoUrl: publicBare,
    }),
    fetchImpl,
    workDir: join(dir, 'ws'),
  });

  // 1) 分支只改测试代码、不改音频 → 新测试文件进 dispatch/<sha>，音频复用 audio-pack.tar.gz、零上传、公开 main 不动
  gitOut(seedWork, 'checkout', '-b', 'feat/code-only');
  writeRel(seedWork, 'game-client/tests/unit/home/branchonly.test.ts', '// feature branch unique test code\n');
  const codeOnlySha = commitAll(seedWork, 'branch code only');

  const r1 = await ws.ensureReady({ repo: 'xiaowang', sha: codeOnlySha, baseRef: 'main' });
  assert.equal(r1.checkoutRef, `dispatch/${codeOnlySha}`);
  assert.equal(r1.packHash, baseAudio.packHash);
  assert.equal(r1.asset, 'audio-pack.tar.gz', '音频未变时复用 main 的 asset');
  assert.equal(uploadCount, 0, '音频未变时不上传音频包');

  assert.equal(gitOut(publicBare, 'show', `${r1.checkoutRef}:game-client/tests/unit/home/branchonly.test.ts`), '// feature branch unique test code');
  const ciPackOnBranch = JSON.parse(gitOut(publicBare, 'show', `${r1.checkoutRef}:.ci-audio-pack.json`));
  assert.equal(ciPackOnBranch.packHash, baseAudio.packHash);
  assert.equal(ciPackOnBranch.asset, 'audio-pack.tar.gz');
  assert.ok(gitOut(publicBare, 'show', `${r1.checkoutRef}:.github/workflows/test.yml`).includes('checkout_ref:'));
  assert.equal(gitOut(publicBare, 'rev-parse', 'main'), mainShaBefore, '公开 main 绝不被快照推送改动');

  // 2) 缓存命中：第二次 ensureReady 直接 cached:true 且远端 commit 不变
  const branchTip1 = gitOut(publicBare, 'rev-parse', `refs/heads/${r1.checkoutRef}`);
  const r1b = await ws.ensureReady({ repo: 'xiaowang', sha: codeOnlySha, baseRef: 'main' });
  assert.equal(r1b.cached, true);
  assert.equal(gitOut(publicBare, 'rev-parse', `refs/heads/${r1.checkoutRef}`), branchTip1);

  // 3) 分支改音频 → packHash 变化 → 自动打 audio-pack-<packHash>.tar.gz 上传并在分支记录 asset；同音频树后续提交零重复上传
  gitOut(seedWork, 'checkout', '-b', 'feat/audio-change', baseSha);
  writeRel(seedWork, 'game-client/public/assets/audio/voice/a.wav', Buffer.from('RIFF-audio-a-v2-CHANGED'));
  const audioSha1 = commitAll(seedWork, 'change audio');
  const r2 = await ws.ensureReady({ repo: 'xiaowang', sha: audioSha1, baseRef: 'main' });
  assert.notEqual(r2.packHash, baseAudio.packHash);
  assert.equal(r2.asset, `audio-pack-${r2.packHash}.tar.gz`);
  assert.equal(uploadCount, 1, '音频变化时自动上传一次新音频包');
  assert.ok(uploadedTarballs.has(r2.asset));
  const ciPack2 = JSON.parse(gitOut(publicBare, 'show', `${r2.checkoutRef}:.ci-audio-pack.json`));
  assert.equal(ciPack2.asset, r2.asset);

  // 用 tar 解开上传的 tar.gz，验证里面确实是修改后的音频字节
  const verifyDir = join(dir, 'verify-tar');
  mkdirSync(verifyDir, { recursive: true });
  const savedTar = join(verifyDir, 'pack.tar.gz');
  writeFileSync(savedTar, uploadedTarballs.get(r2.asset));
  execFileSync('tar', ['--force-local', '-xzf', savedTar.replace(/\\/g, '/'), '-C', verifyDir.replace(/\\/g, '/')]);
  assert.equal(readFileSync(join(verifyDir, 'voice', 'a.wav')).toString(), 'RIFF-audio-a-v2-CHANGED');
  assert.equal(readFileSync(join(verifyDir, 'sfx', 'sub', 'b.wav')).toString(), 'RIFF-audio-b-v1');

  writeRel(seedWork, 'game-client/tests/unit/home/another.test.ts', '// same audio tree, new code\n');
  const audioSha2 = commitAll(seedWork, 'code only on top of audio change');
  const r3 = await ws.ensureReady({ repo: 'xiaowang', sha: audioSha2, baseRef: 'main' });
  assert.equal(r3.packHash, r2.packHash);
  assert.equal(r3.asset, r2.asset, '音频未再变时复用已上传的 hash 资产');
  assert.equal(uploadCount, 1, '相同音频树不重复打包上传');

  // 4) 秘密泄漏拦截：分支含 GitHub token 形态字符串时 buildPublicMirror 扫描直接拒绝，绝不推上公开仓
  gitOut(seedWork, 'checkout', '-b', 'feat/leak-secret', baseSha);
  writeRel(seedWork, 'game-client/tests/unit/leak.test.ts', `const s = "ghp_${'A'.repeat(40)}";\n`);
  const leakSha = commitAll(seedWork, 'secret leak');
  await assert.rejects(ws.ensureReady({ repo: 'xiaowang', sha: leakSha, baseRef: 'main' }), /安全扫描未通过/);
  assert.equal(tryGit(publicBare, 'rev-parse', '--verify', `refs/heads/dispatch/${leakSha}`).ok, false, '秘密扫描失败的分支绝不推送');

  // 5) token 不出现在 mirror 仓 .git/config；GIT_ASKPASS 脚本经真实 git credential fill 能从 env 取到密码且脚本本身不含 token
  const mirrorGitConfig = readFileSync(join(dir, 'ws', 'mirror-work', '.git', 'config'), 'utf8');
  assert.ok(!mirrorGitConfig.includes(token), '.git/config 不含 token');
  assert.ok(!mirrorGitConfig.includes('insteadOf'));
  const askDir = join(dir, 'askpass-check');
  const askScript = ensureAskpassScript(askDir);
  assert.ok(!readFileSync(askScript, 'utf8').includes(token), 'askpass 脚本文件本身不含 token');
  const credOut = execFileSync('git', ['-c', 'credential.helper=', '-c', `core.askPass=${askScript}`, 'credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
    env: { ...process.env, TESTHUB_GIT_TOKEN: token, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });
  assert.ok(credOut.includes(`password=${token}`) && credOut.includes('username=x-access-token'), 'git credential fill 通过 GIT_ASKPASS 拿到 env token');
});

test('端到端收口：agent 只 git push feat/* 到 origin 并把分支名传给 TestHub（无需 mirrorRoots/test/* 前缀），Hub 服务端拉分支并派发 GA 分支快照', async (t) => {
  const dir = makeScope(t, 'hub-e2e-branch-');
  const baseFiles = {
    'game-client/tests/unit/home/old.test.ts': '// old\n',
  };
  const workDir = join(dir, 'dev-work');
  initRepo(workDir, baseFiles);

  const originBare = join(dir, 'origin.git');
  gitOut(dir, 'init', '--bare', originBare);
  gitOut(workDir, 'remote', 'add', 'origin', originBare);
  gitOut(workDir, 'push', 'origin', 'main');

  // seed 只含 main
  const seedDir = join(dir, 'hub-seed');
  gitOut(dir, 'clone', '--no-local', '--single-branch', '--branch', 'main', originBare, seedDir);

  // agent 本地建 feat/202612-74 并 git push origin feat/202612-74（完全不调用 syncMirror，也不叫 test/*）
  gitOut(workDir, 'checkout', '-b', 'feat/202612-74');
  const newTest = 'game-client/tests/unit/home/branchonly.test.ts';
  writeRel(workDir, newTest, '// branch new spec\n');
  const branchSha = commitAll(workDir, 'feat test');
  gitOut(workDir, 'push', '-u', 'origin', 'feat/202612-74');
  assert.equal(tryGit(seedDir, 'cat-file', '-e', `${branchSha}^{commit}`).ok, false, '提交前 seed 尚无该 commit（证明由服务端拉取）');

  const adminToken = key(), ghToken = 'ghp_' + key();
  const dispatchBodies = [];
  let nextRunId = 50001;
  const runs = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    const method = String(opts?.method || 'GET').toUpperCase();
    if (u.includes('/dispatches') && method === 'POST') {
      const body = JSON.parse(String(opts.body));
      dispatchBodies.push(body);
      const id = nextRunId++;
      runs.push({
        id, run_number: id, run_attempt: 1, status: 'queued', conclusion: null, event: 'workflow_dispatch',
        display_title: `Tests ${body.inputs.suite} [${body.inputs.tag}]`, head_branch: body.ref, head_sha: 'c'.repeat(40),
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      });
      return new Response(null, { status: 204 });
    }
    if (u.includes('/actions/workflows/') && u.includes('/runs')) {
      return new Response(JSON.stringify({ workflow_runs: runs.slice().reverse() }), { status: 200 });
    }
    return new Response(JSON.stringify({ workflow_runs: [], jobs: [] }), { status: 200 });
  };

  const prepared = [];
  const gaWorkspaceSync = {
    ensureReady: async ({ sha, baseRef }) => { prepared.push({ sha, baseRef }); return { checkoutRef: 'dispatch/' + sha, packHash: 'b'.repeat(64), asset: 'audio-pack.tar.gz' }; },
    maybeScheduleCleanup() {},
  };

  const svc = await start({
    dir: join(dir, 'hub'), port: 0, adminToken,
    agents: {},
    repos: { xiaowang: { path: seedDir, profile: 'xiaowang' } },
    branchRemotes: { xiaowang: originBare },
    github: { owner: 'RockyLOMO', repo: 'edge-node-kit', workflowId: 'test.yml', ref: 'main', weight: 100, token: ghToken, apiBase: 'https://api.github.test' },
  }, { fetchImpl, gaWorkspaceSync, tickMs: 50, runsTtlMs: 50, idleTtlMs: 50 });
  t.after(async () => { await svc.close(); });

  const base = `http://127.0.0.1:${svc.server.address().port}`;
  const postJob = (body) => fetch(base + '/v1/jobs', {
    method: 'POST', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json() }));

  const sub = await postJob({ repo: 'xiaowang', branches: ['feat/202612-74'], tests: [newTest], prefer: 'ga' });
  assert.equal(sub.status, 200, JSON.stringify(sub.json).slice(0, 400));
  assert.equal(sub.json.units.length, 1);
  assert.equal(sub.json.units[0].branch, 'feat/202612-74');
  assert.equal(sub.json.units[0].sha, branchSha, '服务端锁定 origin 上该分支最新 commit');
  assert.equal(tryGit(seedDir, 'cat-file', '-e', `${branchSha}^{commit}`).ok, true, 'Hub 服务端已把 commit 拉进 seed 供物理机 bundle 使用');

  const trig = await waitFor(() => dispatchBodies[0] || null, 10000, 'GA workflow_dispatch triggered');
  assert.equal(trig.ref, 'main', 'workflow_dispatch 仍固定在 ref=main 以共享 concurrency.group 预算上限');
  assert.equal(trig.inputs.checkout_ref, `dispatch/${branchSha}`, 'GA Job checkout 精确分支快照');
  assert.equal(trig.inputs.files, newTest, 'GA 只跑新分支上的指定测试文件');
  assert.equal(prepared.length >= 1 && prepared[0].sha, branchSha);

  // 关联后 runId 绑定到同一批次，不暴露外部 URL
  await waitFor(async () => {
    const s = await (await fetch(`${base}/v1/jobs/${sub.json.id}`, { headers: { authorization: `Bearer ${adminToken}` } })).json();
    return s.units.some((u) => u.machineKind === 'ga') ? s : null;
  }, 10000, 'GA run linked');
  const sAfter = await (await fetch(`${base}/v1/jobs/${sub.json.id}`, { headers: { authorization: `Bearer ${adminToken}` } })).json();
  assert.ok(!JSON.stringify(sAfter).includes('github.com'));

  // 未 push 到 origin 的分支返回明确错误提示（agent 一眼知道要先 git push），而不是含糊 PLAN_FAILED
  const missing = await postJob({ repo: 'xiaowang', branches: ['feat/not-pushed-xyz'], tests: [newTest] });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.code, 'PLAN_FAILED');
  assert.ok(missing.json.error.includes('feat/not-pushed-xyz'), missing.json.error);
});
