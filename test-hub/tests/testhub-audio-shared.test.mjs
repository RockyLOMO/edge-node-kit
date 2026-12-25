import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { audioBlobBuffer, audioManifestFor, cleanupSlotCheckout, prepare } from '../checkout.mjs';
import { ensureSharedAudio } from '../testagent/shared-audio.mjs';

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
  const svc = await start({
    dir: join(dir, 'hub'), port: 0, adminToken,
    agents: { 'pc-audio': key() },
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
});
