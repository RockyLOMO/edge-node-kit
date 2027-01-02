import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { audioBlobBuffer, audioBlobPackFrames, audioBlobPackItems, audioManifestFor, cleanupSlotCheckout, prepare } from '../checkout.mjs';
import { ensureSharedAudio } from '../testagent/shared-audio.mjs';
import { createSocket } from '../socket.mjs';

const key = () => randomBytes(24).toString('hex');

function makeScope(t) {
  const dir = mkdtempSync(join(tmpdir(), 'th-shared-audio-'));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  });
  return dir;
}

test('物理机共享音频：按需增量下载、sha1 校验、hardlink 去重、junction 检出与清理不伤缓存', async (t) => {
  const dir = makeScope(t);
  const repoDir = join(dir, 'seed-repo');
  const audioDir = join(repoDir, 'game-client', 'public', 'assets', 'audio');
  mkdirSync(join(audioDir, 'sfx'), { recursive: true });
  mkdirSync(join(audioDir, 'voice'), { recursive: true });
  mkdirSync(join(repoDir, 'game-client', 'tests', 'unit'), { recursive: true });

  const aBytes = randomBytes(9000);
  const bBytes = randomBytes(12000);
  writeFileSync(join(audioDir, 'sfx', 'a.mp3'), aBytes);
  writeFileSync(join(audioDir, 'voice', 'b.mp3'), bBytes);
  writeFileSync(join(repoDir, 'game-client', 'tests', 'unit', 'demo.test.ts'), 'export const x = 1;\n');

  const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' }).toString().trim();
  git('init', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'c1');
  const sha1 = git('rev-parse', 'HEAD');

  const serverCfg = { repos: { xiaowang: { path: repoDir, profile: 'xiaowang' } } };

  // Hub 侧只读 git 树函数：精确白名单与越权保护
  const m1 = await audioManifestFor(serverCfg, 'xiaowang', sha1);
  assert.equal(m1.files.length, 2);
  assert.deepEqual(m1.files.map((f) => f.path).sort(), ['sfx/a.mp3', 'voice/b.mp3']);
  const blobA = await audioBlobBuffer(serverCfg, 'xiaowang', sha1, m1.files[0].sha1);
  assert.ok(blobA.equals(aBytes));

  // 非音频目录的 git blob（测试文件）绝不能通过音频接口读取
  const testOid = git('rev-parse', 'HEAD:game-client/tests/unit/demo.test.ts');
  assert.equal(await audioBlobBuffer(serverCfg, 'xiaowang', sha1, testOid), null);
  assert.equal(await audioBlobBuffer(serverCfg, 'xiaowang', sha1, '0'.repeat(40)), null);

  // 本地 HTTP 服务模拟 Hub 的两个音频接口，统计实际请求了哪些 oid
  const agentToken = key();
  const requestedOids = [];
  let corruptMode = false;
  const httpServer = createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== `Bearer ${agentToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"unauthorized"}');
        return;
      }
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/v1/assets/audio-manifest') {
        const m = await audioManifestFor(serverCfg, u.searchParams.get('repo'), u.searchParams.get('sha'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(m));
        return;
      }
      if (u.pathname === '/v1/assets/audio-blob') {
        const oid = u.searchParams.get('oid');
        requestedOids.push(oid);
        const buf = await audioBlobBuffer(serverCfg, u.searchParams.get('repo'), u.searchParams.get('sha'), oid);
        if (!buf) { res.writeHead(404); res.end(''); return; }
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(corruptMode ? Buffer.alloc(buf.length, 0x58) : buf);
        return;
      }
      res.writeHead(404);
      res.end('{}');
    } catch (err) {
      res.writeHead(500);
      res.end(String(err?.message || err));
    }
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => httpServer.close(r)));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  const agentCache = join(dir, 'agent-cache');
  mkdirSync(agentCache, { recursive: true });
  const clientCfg = {
    url: baseUrl, token: agentToken, dir: agentCache,
    repos: { xiaowang: { path: repoDir, profile: 'xiaowang' } },
  };

  // 首次同步：下载全部 2 个 blob
  const s1 = await ensureSharedAudio({ config: clientCfg, repo: 'xiaowang', sha: sha1 });
  assert.equal(s1.count, 2);
  assert.equal(s1.fetched, 2);
  assert.equal(requestedOids.length, 2);

  // prepare 走 seed 模式 + audioTreeDir：git 工作树通过 sparse 排除音频，audio 为指向共享缓存的 junction
  const offer1 = {
    ledgerUnitId: 'u-audio-1', epoch: 1, attempt: 1, token: key(),
    repo: 'xiaowang', branch: 'main', sha: sha1, delivery: 'seed',
    kind: 'game-unit', file: 'game-client/tests/unit/demo.test.ts', profile: 'xiaowang',
  };
  const cwd1 = await prepare({ config: clientCfg, offer: offer1, slotKey: 's1', audioTreeDir: s1.treeDir });
  const linkPath = join(cwd1, 'game-client', 'public', 'assets', 'audio');
  assert.ok(lstatSync(linkPath).isSymbolicLink(), '检出内 audio 必须是 junction/symlink');
  assert.ok(readFileSync(join(linkPath, 'sfx', 'a.mp3')).equals(aBytes));
  assert.ok(readFileSync(join(linkPath, 'voice', 'b.mp3')).equals(bBytes));
  assert.ok(existsSync(join(cwd1, 'game-client', 'tests', 'unit', 'demo.test.ts')), '非音频测试文件仍正常检出');
  assert.equal(statSync(join(s1.treeDir, 'sfx', 'a.mp3')).ino, statSync(join(linkPath, 'sfx', 'a.mp3')).ino, 'junction 内容即共享树');

  // 清理 slot 检出后共享缓存毫发无损
  const cleaned = cleanupSlotCheckout({ dir: agentCache, repo: 'xiaowang', sha: sha1, slotKey: 's1' });
  assert.equal(cleaned.removed, true);
  assert.equal(existsSync(cwd1), false);
  assert.ok(readFileSync(join(s1.treeDir, 'sfx', 'a.mp3')).equals(aBytes), '清理 slot 绝不删掉共享缓存文件');

  // 第二次 commit 只新增一个音频：只下载 1 个新 blob，旧文件走共享缓存零下载
  const cBytes = randomBytes(7777);
  writeFileSync(join(audioDir, 'sfx', 'c.mp3'), cBytes);
  writeFileSync(join(repoDir, 'game-client', 'tests', 'unit', 'demo.test.ts'), 'export const x = 2;\n');
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'c2');
  const sha2 = git('rev-parse', 'HEAD');

  const before2 = requestedOids.length;
  const s2 = await ensureSharedAudio({ config: clientCfg, repo: 'xiaowang', sha: sha2 });
  assert.equal(s2.count, 3);
  assert.equal(s2.fetched, 1, '只下载新增的 1 个音频 blob');
  assert.equal(requestedOids.length - before2, 1);

  const offer2 = { ...offer1, sha: sha2, ledgerUnitId: 'u-audio-2' };
  const cwd2 = await prepare({ config: clientCfg, offer: offer2, slotKey: 's1', audioTreeDir: s2.treeDir });
  assert.ok(readFileSync(join(cwd2, 'game-client', 'public', 'assets', 'audio', 'sfx', 'c.mp3')).equals(cBytes));
  cleanupSlotCheckout({ dir: agentCache, repo: 'xiaowang', sha: sha2, slotKey: 's1' });

  // 损坏内容校验失败：不会污染内容寻址缓存（用未缓存过的全新字节制造新 oid）
  const sha3 = (() => {
    writeFileSync(join(audioDir, 'sfx', 'd.mp3'), randomBytes(3333));
    git('add', '.');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'c3');
    return git('rev-parse', 'HEAD');
  })();
  corruptMode = true;
  await assert.rejects(ensureSharedAudio({ config: clientCfg, repo: 'xiaowang', sha: sha3 }), /sha1 mismatch/);
  const m3 = await audioManifestFor(serverCfg, 'xiaowang', sha3);
  const newOid = m3.files.find((f) => f.path === 'sfx/d.mp3').sha1;
  assert.equal(existsSync(join(dir, 'agent-cache', 'shared-assets', 'blobs', newOid)), false, '哈希不符的坏文件绝不进入 blobs 缓存');
});

test('共享音频接口在真实 Hub 上要求 agent 鉴权', async (t) => {
  const dir = makeScope(t);
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, 'a.test.mjs'), '1');
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'init');

  const { start } = await import('../server.mjs');
  const adminToken = key();
  const agentToken = key();
  const otherToken = key();
  const svc = await start({
    dir: join(dir, 'hub'), port: 0, adminToken,
    agents: { 'pc-audio': agentToken, 'pc-other': otherToken },
    repos: { xiaowang: { path: repoDir, profile: 'xiaowang' } },
  }, { fetchImpl: async () => new Response('{}', { status: 200 }) });
  t.after(() => svc.close());
  const base = `http://127.0.0.1:${svc.server.address().port}`;
  const sha = git('rev-parse', 'HEAD').toString().trim();

  const noAuth = await fetch(`${base}/v1/assets/audio-manifest?repo=xiaowang&sha=${sha}`);
  assert.equal(noAuth.status, 401);
  // admin 令牌也不是 agent 凭据：不能跨身份拉音频
  const adminAsAgent = await fetch(`${base}/v1/assets/audio-manifest?repo=xiaowang&sha=${sha}`, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(adminAsAgent.status, 401);

  // 批量音频包接口同样只认 agent 凭据、拒绝 GET、且要求已分配该 commit
  const packBody = JSON.stringify({ repo: 'xiaowang', sha, oids: ['0'.repeat(40)] });
  const packNoAuth = await fetch(`${base}/v1/assets/audio-pack`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: packBody,
  });
  assert.equal(packNoAuth.status, 401);
  const packAdmin = await fetch(`${base}/v1/assets/audio-pack`, {
    method: 'POST', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, body: packBody,
  });
  assert.equal(packAdmin.status, 401);
  const packGet = await fetch(`${base}/v1/assets/audio-pack`, {
    headers: { authorization: `Bearer ${agentToken}` },
  });
  assert.equal(packGet.status, 405);
  const packUnassigned = await fetch(`${base}/v1/assets/audio-pack`, {
    method: 'POST', headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' }, body: packBody,
  });
  assert.equal(packUnassigned.status, 403, '未分配该 commit 的 agent 不能批量拉音频');

  // agentHasAssignment 正向与边界：本机有该 (repo, sha) 的 running 单元才放行；其它机器、其它 sha、非 running 一律 403。
  const unitRel = 'game-client/tests/unit/demo.test.ts';
  mkdirSync(join(repoDir, 'game-client', 'tests', 'unit'), { recursive: true });
  writeFileSync(join(repoDir, unitRel), 'export const ok = true;\n');
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'add unit test');
  const assignedSha = git('rev-parse', 'HEAD').toString().trim();
  const otherSha = 'b'.repeat(40);

  const submitRes = await fetch(`${base}/v1/jobs`, {
    method: 'POST', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'xiaowang', branches: ['main'], tests: [unitRel] }),
  });
  assert.equal(submitRes.status, 200, await submitRes.text());

  const sock = createSocket({ baseUrl: base, token: agentToken });
  t.after(() => sock.close());
  const sessionId = randomUUID();
  assert.equal((await sock.call('health', { sessionId, cpuPercent: 20, busy: false, cpus: 8, freeMemMb: 4096 })).ok, true);
  let offer = null;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const r = await sock.call('pull', { sessionId });
    if (r.offer) { offer = r.offer; break; }
    await new Promise((r2) => setTimeout(r2, 50));
  }
  assert.ok(offer?.ledgerUnitId, 'pc-audio 应能领到分配的单元');
  assert.equal(offer.sha, assignedSha, 'offer 的 sha 与当前 main HEAD 一致');
  const grant = { sessionId, ledgerUnitId: offer.ledgerUnitId, epoch: offer.epoch, attempt: offer.attempt, token: offer.token };
  assert.equal((await sock.call('accept', grant)).ok, true);

  const manifestUrl = (s) => `${base}/v1/assets/audio-manifest?repo=xiaowang&sha=${s}`;
  const manifestAssigned = await fetch(manifestUrl(assignedSha), { headers: { authorization: `Bearer ${agentToken}` } });
  assert.equal(manifestAssigned.status, 200, '本机有该 sha 的 running 授权：audio-manifest 放行');
  const manifestOtherMachine = await fetch(manifestUrl(assignedSha), { headers: { authorization: `Bearer ${otherToken}` } });
  assert.equal(manifestOtherMachine.status, 403, '其它机器不能蹭本机的授权');
  const manifestOtherSha = await fetch(manifestUrl(otherSha), { headers: { authorization: `Bearer ${agentToken}` } });
  assert.equal(manifestOtherSha.status, 403, '同机其它未分配的 sha 不放行');

  const packAssigned = await fetch(`${base}/v1/assets/audio-pack`, {
    method: 'POST', headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'xiaowang', sha: assignedSha, oids: ['0'.repeat(40)] }),
  });
  assert.notEqual(packAssigned.status, 403, '已分配机器的 audio-pack 不被鉴权拦截');
  const packOtherMachine = await fetch(`${base}/v1/assets/audio-pack`, {
    method: 'POST', headers: { authorization: `Bearer ${otherToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'xiaowang', sha: assignedSha, oids: ['0'.repeat(40)] }),
  });
  assert.equal(packOtherMachine.status, 403);

  const blobOtherMachine = await fetch(`${base}/v1/assets/audio-blob?repo=xiaowang&sha=${assignedSha}&oid=${'0'.repeat(40)}`, {
    headers: { authorization: `Bearer ${otherToken}` },
  });
  assert.equal(blobOtherMachine.status, 403);
  const bundleOtherMachine = await fetch(`${base}/v1/bundle/xiaowang/${assignedSha}`, {
    headers: { authorization: `Bearer ${otherToken}` },
  });
  assert.equal(bundleOtherMachine.status, 403);
});

test('批量音频包：白名单校验、>256 多批切分、sha1 去重与零逐 blob 请求', async (t) => {
  const dir = makeScope(t);
  const repoDir = join(dir, 'repo');
  const audioDir = join(repoDir, 'game-client', 'public', 'assets', 'audio', 'voice');
  mkdirSync(audioDir, { recursive: true });
  mkdirSync(join(repoDir, 'game-client', 'tests', 'unit'), { recursive: true });
  writeFileSync(join(repoDir, 'game-client', 'tests', 'unit', 'demo.test.ts'), 'export const a = 1;\n');

  const expectedByPath = new Map();
  for (let i = 0; i < 600; i++) {
    const rel = `voice/f${String(i).padStart(4, '0')}.mp3`;
    const bytes = randomBytes(1500 + (i % 7) * 100);
    writeFileSync(join(audioDir, `f${String(i).padStart(4, '0')}.mp3`), bytes);
    expectedByPath.set(rel, bytes);
  }
  // 内容完全相同的重复路径：应按 oid 去重只下载 1 次，硬链接指向同一个 blob
  const dupDir = join(repoDir, 'game-client', 'public', 'assets', 'audio', 'dup');
  mkdirSync(dupDir, { recursive: true });
  writeFileSync(join(dupDir, 'copy.mp3'), expectedByPath.get('voice/f0000.mp3'));
  expectedByPath.set('dup/copy.mp3', expectedByPath.get('voice/f0000.mp3'));

  const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' }).toString().trim();
  git('init', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'init');
  const sha = git('rev-parse', 'HEAD');
  const serverCfg = { repos: { xiaowang: { path: repoDir, profile: 'xiaowang' } } };

  const testOid = git('rev-parse', 'HEAD:game-client/tests/unit/demo.test.ts');
  const allBlobOids = git('ls-tree', '-r', 'HEAD', '--', 'game-client/public/assets/audio').split('\n').map((l) => l.split(/\s+/)[2]);
  assert.equal(new Set(allBlobOids).size, 600, '测试数据应有 600 个唯一 blob');
  assert.equal(await audioBlobPackItems(serverCfg, 'xiaowang', sha, [testOid]), null, '非音频对象整批拒绝');
  assert.equal(await audioBlobPackItems(serverCfg, 'xiaowang', sha, ['0'.repeat(40)]), null);
  assert.equal(await audioBlobPackItems(serverCfg, 'xiaowang', sha, ['not-hex']), null);
  assert.equal(await audioBlobPackItems(serverCfg, 'xiaowang', sha, Array(257).fill(allBlobOids[0])), null, '超过 256 个 oid 拒绝');
  const deduped = await audioBlobPackItems(serverCfg, 'xiaowang', sha, [allBlobOids[0], allBlobOids[0].toUpperCase()]);
  assert.equal(deduped.length, 1, '大小写不同的同一 oid 去重');

  const agentToken = key();
  const packSizes = [];
  let blobCalls = 0;
  const httpServer = createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== `Bearer ${agentToken}`) { res.writeHead(401); res.end(); return; }
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/v1/assets/audio-manifest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(await audioManifestFor(serverCfg, u.searchParams.get('repo'), u.searchParams.get('sha'))));
        return;
      }
      if (u.pathname === '/v1/assets/audio-pack' && req.method === 'POST') {
        let raw = '';
        for await (const c of req) raw += c.toString('utf8');
        const body = JSON.parse(raw);
        const items = await audioBlobPackItems(serverCfg, body.repo, body.sha, body.oids);
        if (!items) { res.writeHead(400); res.end('{}'); return; }
        packSizes.push(items.length);
        const ac = new AbortController();
        res.once('close', () => { if (!res.writableEnded) ac.abort(); });
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        try {
          for await (const frame of audioBlobPackFrames(serverCfg, body.repo, body.sha, items, { signal: ac.signal })) {
            if (ac.signal.aborted) break;
            if (!res.write(frame)) await new Promise((r) => res.once('drain', r));
          }
          if (!res.destroyed && !res.writableEnded) res.end();
        } catch { try { res.destroy(); } catch { /* ignore */ } }
        return;
      }
      if (u.pathname === '/v1/assets/audio-blob') {
        blobCalls++;
        const buf = await audioBlobBuffer(serverCfg, u.searchParams.get('repo'), u.searchParams.get('sha'), u.searchParams.get('oid'));
        res.writeHead(buf ? 200 : 404);
        res.end(buf || '');
        return;
      }
      res.writeHead(404); res.end('{}');
    } catch (err) {
      res.writeHead(500); res.end(String(err?.message || err));
    }
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => httpServer.close(r)));
  const clientCfg = { url: `http://127.0.0.1:${httpServer.address().port}`, token: agentToken, dir: join(dir, 'agent') };

  const s = await ensureSharedAudio({ config: clientCfg, repo: 'xiaowang', sha });
  assert.equal(s.count, 601, '601 个清单路径全部物化');
  assert.equal(s.fetched, 600, '600 个唯一 blob 通过批量包下载');
  assert.deepEqual(packSizes.slice().sort((a, b) => a - b), [88, 256, 256], '600 个唯一 blob 自动切成 256+256+88 三批');
  assert.equal(blobCalls, 0, '批量包正常时绝不走逐 blob 请求');

  for (const [rel, bytes] of expectedByPath) {
    assert.ok(readFileSync(join(s.treeDir, rel)).equals(bytes), `内容一致: ${rel}`);
  }
  assert.equal(statSync(join(s.treeDir, 'voice/f0000.mp3')).ino, statSync(join(s.treeDir, 'dup/copy.mp3')).ino, '同内容路径硬链接到同一文件');

  const s2 = await ensureSharedAudio({ config: clientCfg, repo: 'xiaowang', sha });
  assert.equal(s2.fetched, 0, '第二次同步命中完整树零下载');
  assert.equal(packSizes.length, 3, '缓存命中后不再发批量请求');
});

test('批量音频包：中途断流与帧损坏自动回退逐 blob 补齐，坏数据不进 blobs', async (t) => {
  const dir = makeScope(t);
  const repoDir = join(dir, 'repo');
  const audioDir = join(repoDir, 'game-client', 'public', 'assets', 'audio');
  mkdirSync(audioDir, { recursive: true });
  for (let i = 0; i < 12; i++) writeFileSync(join(audioDir, `s${i}.mp3`), randomBytes(4000 + i * 50));
  const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' }).toString().trim();
  git('init', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'c1');
  const sha1 = git('rev-parse', 'HEAD');
  const serverCfg = { repos: { xiaowang: { path: repoDir, profile: 'xiaowang' } } };

  let mode = 'cut';
  let packCalls = 0;
  const blobCalls = [];
  const httpServer = createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/v1/assets/audio-manifest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(await audioManifestFor(serverCfg, u.searchParams.get('repo'), u.searchParams.get('sha'))));
        return;
      }
      if (u.pathname === '/v1/assets/audio-pack') {
        packCalls++;
        let raw = '';
        for await (const c of req) raw += c.toString('utf8');
        const body = JSON.parse(raw);
        const items = await audioBlobPackItems(serverCfg, body.repo, body.sha, body.oids);
        if (!items) { res.writeHead(400); res.end('{}'); return; }
        if (mode === 'cut') {
          // 只发前 3 帧后掐断连接，模拟传输中途断网
          const frames = [];
          for await (const f of audioBlobPackFrames(serverCfg, body.repo, body.sha, items.slice(0, 3))) frames.push(f);
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.write(Buffer.concat(frames), () => setTimeout(() => res.destroy(), 30));
          return;
        }
        // corrupt：帧内容全部替换成错字节
        const good = [];
        for await (const f of audioBlobPackFrames(serverCfg, body.repo, body.sha, items)) good.push(f);
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        for (let i = 0; i < items.length; i++) {
          const bad = Buffer.alloc(items[i].size, 0x59);
          const h = Buffer.from(JSON.stringify({ oid: items[i].oid, size: items[i].size }), 'utf8');
          const len = Buffer.alloc(4); len.writeUInt32LE(h.length, 0);
          res.write(Buffer.concat([len, h, bad]));
        }
        res.end();
        return;
      }
      if (u.pathname === '/v1/assets/audio-blob') {
        const oid = u.searchParams.get('oid');
        blobCalls.push(oid);
        const buf = await audioBlobBuffer(serverCfg, u.searchParams.get('repo'), u.searchParams.get('sha'), oid);
        res.writeHead(buf ? 200 : 404); res.end(buf || '');
        return;
      }
      res.writeHead(404); res.end('{}');
    } catch (err) { res.writeHead(500); res.end(String(err?.message || err)); }
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => httpServer.close(r)));
  const clientCfg = { url: `http://127.0.0.1:${httpServer.address().port}`, token: key(), dir: join(dir, 'agent') };

  const s1 = await ensureSharedAudio({ config: clientCfg, repo: 'xiaowang', sha: sha1 });
  assert.equal(s1.count, 12);
  assert.ok(blobCalls.length > 0 && blobCalls.length <= 12, '断流后缺失部分通过逐 blob 补齐');
  const m1 = await audioManifestFor(serverCfg, 'xiaowang', sha1);
  for (const f of m1.files) assert.ok(readFileSync(join(s1.treeDir, f.path)).length === f.size, `完整落盘 ${f.path}`);
  assert.equal(new Set(blobCalls).size, blobCalls.length, '兜底逐 blob 不重复下载断流前已完整落盘的 blob');

  // 第二 commit：新文件在 pack 帧里被篡改（sha1 必不符），客户端拒绝写入坏帧并经逐 blob 自愈拿到真实字节
  const honestNew = randomBytes(9999);
  writeFileSync(join(audioDir, 'brand-new.mp3'), honestNew);
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'c2');
  const sha2 = git('rev-parse', 'HEAD');
  const m2 = await audioManifestFor(serverCfg, 'xiaowang', sha2);
  const brandNew = m2.files.find((f) => f.path === 'brand-new.mp3');
  blobCalls.length = 0;
  mode = 'corrupt';
  const beforePackCalls = packCalls;
  const s2 = await ensureSharedAudio({ config: clientCfg, repo: 'xiaowang', sha: sha2 });
  assert.ok(packCalls > beforePackCalls, '确实先尝试了批量包');
  assert.ok(blobCalls.includes(brandNew.sha1), '坏帧被 sha1 拦截后由逐 blob 兜底补齐');
  assert.ok(readFileSync(join(s2.treeDir, 'brand-new.mp3')).equals(honestNew), '最终落盘的是真实音频字节，坏帧从未污染缓存');
});
